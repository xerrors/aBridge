import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { openSync, closeSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { emptyResult, mcpTool, runEpisode, save, tools } from "./episode.mjs";

const { values } = parseArgs({
  options: Object.fromEntries(["adb", "serial", "avd", "dir"].map((name) => [name, { type: "string" }])),
});
if (
  !values.adb ||
  !/^emulator-\d+$/.test(values.serial ?? "") ||
  !/^AndroidWorldAvd[A-Za-z0-9_-]*$/.test(values.avd ?? "") ||
  !values.dir
) {
  throw Error("Use --adb PATH --serial emulator-N --avd AVD_NAME --dir PRIVATE_SLOT_PATH");
}
if (!process.env.DEEPSEEK_API_KEY?.trim()) throw Error("Set DEEPSEEK_API_KEY for the Pi subprocess");
const root = await realpath(fileURLToPath(new URL("../../../../", import.meta.url)));
const adb = (args, input) =>
  execFileSync(values.adb, ["-s", values.serial, ...args], {
    input,
    timeout: 20_000,
    stdio: ["pipe", "pipe", "pipe"],
    encoding: "utf8",
  });
const property = (name) => adb(["shell", "getprop", name]).trim();
function checkEmulator() {
  if (property("ro.kernel.qemu") !== "1") throw Error("ADB target does not identify as an emulator");
  if (
    property("ro.build.version.sdk") !== "33" ||
    property("ro.product.cpu.abi") !== "arm64-v8a" ||
    !adb(["emu", "avd", "name"]).split(/\r?\n/).includes(values.avd)
  ) {
    throw Error("ADB target is not the supplied API 33 ARM64 AndroidWorld emulator");
  }
}
checkEmulator();
const profile = {
  serial: values.serial,
  avd: values.avd,
  api: "33",
  abi: "arm64-v8a",
  fingerprint: property("ro.build.fingerprint"),
};
const { createServer } = await import(pathToFileURL(resolve(root, "apps/server/src/server.ts")).href);
const { createAgentGateway } = await import(
  pathToFileURL(resolve(root, "evaluations/shared/gateway.ts")).href
);
process.umask(0o077);
const dir = resolve(values.dir);
await mkdir(dir, { mode: 0o700 });
const lockPath = resolve("/tmp", `abridge-android-world-gateway-${process.getuid()}-${values.serial}.lock`);
function lockGateway() {
  let lock;
  try {
    lock = openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw Error(`An AndroidWorld gateway already holds ${lockPath}`);
  }
  process.once("exit", () => {
    try {
      unlinkSync(lockPath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  });
  try {
    writeFileSync(lock, `${process.pid}\n`);
  } finally {
    closeSync(lock);
  }
}
lockGateway();
const runtime = await mkdtemp(resolve(dir, "runtime-"));
const state = await mkdtemp(resolve(dir, "state-"));
const configPath = resolve(dir, "controller.json");
const pkg = "dev.abridge.android";
const deviceService = `${pkg}/.DeviceService`;
const enabledServices = ["shell", "settings", "put", "secure", "enabled_accessibility_services"];
const capabilities = ["screen", "input"];
const emulatorHost = "10.0.2.2";
const app = await createServer({
  dbPath: resolve(state, "server.db"),
  host: "127.0.0.1",
  port: 0,
  allowedHosts: [emulatorHost],
});
const owner = await app.store.createUser("android-world-owner", randomUUID());
const { device, key: deviceKey } = app.store.createDevice(
  owner.id,
  "AndroidWorld " + values.serial,
  capabilities,
  "computer",
);
const { key: agentKey } = app.store.createAgentConnection(owner.id, "AndroidWorld gateway", {
  mode: "selected",
  devices: [{ device_id: device.id, capabilities }],
});
const controlToken = randomBytes(32).toString("hex");
const appUrl = (await app.start()) + "/mcp";

function accessibilityServices() {
  const enabled = adb(["shell", "settings", "get", "secure", "enabled_accessibility_services"]).trim();
  return enabled === "null" ? [] : enabled.split(":").filter(Boolean);
}

function enableDeviceService() {
  const services = accessibilityServices();
  const restored = !services.includes(deviceService);
  if (restored) adb([...enabledServices, [...services, deviceService].join(":")]);
  const enabled = adb(["shell", "settings", "get", "secure", "accessibility_enabled"]).trim() === "1";
  if (!enabled) adb(["shell", "settings", "put", "secure", "accessibility_enabled", "1"]);
  const activeServices = restored ? accessibilityServices() : services;
  if (![...services, deviceService].every((service) => activeServices.includes(service))) {
    throw Error("Android accessibility services did not retain both controller and device access");
  }
  return { restored, services: activeServices };
}

function configureDevice() {
  const address = new URL(appUrl);
  address.hostname = emulatorHost;
  const xml = (value) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const preserved = accessibilityServices().filter((item) => item !== deviceService);
  adb([...enabledServices, preserved.length ? preserved.join(":") : "null"]);
  adb(["shell", "am", "force-stop", pkg]);
  adb(["shell", "run-as", pkg, "mkdir", "-p", "shared_prefs"]);
  adb(
    [
      "shell",
      "-T",
      `run-as ${pkg} sh -c 'umask 077; rm -f shared_prefs/device.xml.bak; cat > shared_prefs/device.xml'`,
    ],
    `<map><string name="url">${xml(address.origin)}</string><string name="confirmed_http_url">${xml(address.origin)}</string><string name="key">${xml(deviceKey)}</string><boolean name="screen" value="true"/><boolean name="input" value="true"/><boolean name="paused" value="false"/></map>\n`,
  );
  adb(["shell", "am", "start", "-n", `${pkg}/.SettingsActivity`]);
  enableDeviceService();
}

async function startSession() {
  const { value } = await mcpTool(appUrl, agentKey, "session_open", { device_id: device.id, capabilities });
  if (typeof value.id !== "string") throw Error("MCP session did not return a session ID");
  if (!tools.every((tool) => value.available_tools?.includes(tool))) {
    await endSession(value.id);
    throw Error("MCP session did not grant both Android tools");
  }
  return value.id;
}

async function endSession(session) {
  try {
    const { value } = await mcpTool(appUrl, agentKey, "session_close", { session_id: session });
    if (value.status !== "stopped") throw Error("MCP session cleanup was not confirmed");
  } catch (error) {
    const ended = [
      "session_expired",
      "session_connection_lost",
      "session_connection_replaced",
      "session_server_restarted",
      "session_revoked",
      "session_stopped",
    ];
    if (!ended.includes(error.code)) throw error;
  }
}

async function waitForSession(timeoutMs = 35_000) {
  const deadline = performance.now() + timeoutMs;
  let lastError;
  do {
    lifetime.signal.throwIfAborted();
    try {
      return await startSession();
    } catch (error) {
      if (error.code !== "device_offline") throw error;
      lastError = error;
    }
    await delay(500);
  } while (performance.now() < deadline);
  throw Error("Android screen/input readiness failed: " + lastError?.message);
}

async function payload(request) {
  const buffers = [];
  let length = 0;
  for await (const part of request) {
    length += part.length;
    if (length > 2 * 1024 * 1024) throw Error("Controller request exceeds 2 MiB");
    buffers.push(part);
  }
  return JSON.parse(Buffer.concat(buffers).toString("utf8"));
}

function validate(request) {
  if (
    !request ||
    typeof request.case_id !== "string" ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(request.case_id) ||
    typeof request.task !== "string" ||
    typeof request.goal !== "string" ||
    !request.goal.trim() ||
    !Number.isSafeInteger(request.max_operations) ||
    request.max_operations < 1 ||
    !Number.isSafeInteger(request.max_seconds) ||
    request.max_seconds < 1 ||
    request.max_seconds > 600 ||
    typeof request.need_answer !== "boolean"
  )
    throw Error("Invalid AndroidWorld actor request");
}

async function forwardToMcp(body, session, signal) {
  if (session)
    body = {
      ...body,
      params: { ...body.params, arguments: { ...body.params.arguments, session_id: session } },
    };
  const upstream = await fetch(appUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${agentKey}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(38_000)]),
    redirect: "error",
  });
  return { status: upstream.status, bytes: Buffer.from(await upstream.arrayBuffer()) };
}

function toolReply({ status, bytes }) {
  if (status !== 200 || !bytes.length) return;
  const reply = JSON.parse(bytes.toString("utf8"));
  const text = reply.result?.content?.find((part) => part.type === "text")?.text;
  return text ? JSON.parse(text) : undefined;
}

async function recoverSession(binding, logDir, code) {
  let error;
  try {
    // The previous session is terminal. The actor keeps its original scoped session handle.
    binding.active = await waitForSession(8_000);
  } catch (cause) {
    error = cause instanceof Error ? cause.message : "Failed to reopen the Android session";
  }
  await save(resolve(logDir, "session-recovery.json"), {
    trigger: "computer_observe",
    code,
    recovered: !error,
    error,
  });
}

let configured = false;
let audit;
let upstreamUrl;
let busy = false;
let stopping;
const lifetime = new AbortController();
const controller = httpServer((request, response) => {
  const send = (status, value) => {
    if (!response.destroyed)
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
  };
  void (async () => {
    if (request.method !== "POST") return send(404, { error: "Controller endpoint unavailable" });
    if (request.url === "/upstream") {
      if (request.headers.authorization !== `Bearer ${agentKey}`)
        return send(401, { error: "Unauthorized upstream" });
      const body = await payload(request);
      const currentAudit = audit;
      const tool = body.method === "tools/call" ? body.params?.name : undefined;
      const binding = tool ? currentAudit?.binding : undefined;
      if (
        body.method === "tools/call" &&
        (!tools.includes(tool) || !binding?.pinned || body.params?.arguments?.session_id !== binding.pinned)
      )
        return send(403, { error: "Session unavailable" });
      const connection = new AbortController();
      response.once("close", () => {
        if (!response.writableFinished) connection.abort();
      });
      const forward = async (session) => {
        const receipt =
          tool && currentAudit ? { path: currentAudit.dir, index: ++currentAudit.sequence, tool } : undefined;
        const result = await forwardToMcp(body, session, connection.signal);
        if (receipt && result.bytes.length) await archive(receipt, result.bytes);
        return result;
      };
      const usedSession = binding?.active;
      let result = await forward(usedSession);
      if (binding && usedSession) {
        const reply = toolReply(result);
        const code = reply?.error?.code;
        const ended = code === "session_connection_replaced" || code === "session_connection_lost";
        if (ended || (reply?.status === "outcome_unknown" && code === "connection_lost"))
          binding.failure = code;
        if (ended && tool === "computer_observe" && !connection.signal.aborted) {
          binding.recovery ??= recoverSession(binding, currentAudit.dir, code);
          await binding.recovery;
          if (binding.active !== usedSession && !connection.signal.aborted)
            result = await forward(binding.active);
        }
        if (tool === "computer_observe" && toolReply(result)?.status === "executed")
          binding.failure = undefined;
      }
      if (!response.destroyed)
        response.writeHead(result.status, { "content-type": "application/json" }).end(result.bytes);
      return;
    }
    if (request.url !== "/run" || lifetime.signal.aborted)
      return send(404, { error: "Controller endpoint unavailable" });
    if (request.headers.authorization !== `Bearer ${controlToken}`)
      return send(401, { error: "Unauthorized controller" });
    if (busy) return send(409, { error: "This emulator already has an active episode" });
    busy = true;
    const connection = new AbortController();
    response.once("close", () => {
      if (!response.writableFinished) connection.abort();
    });
    try {
      const body = await payload(request);
      validate(body);
      const logDir = await mkdtemp(resolve(runtime, `${body.case_id}-`));
      const binding = { pinned: undefined, active: undefined, recovery: undefined, failure: undefined };
      audit = { dir: logDir, sequence: 0, binding };
      // AndroidEnv's accessibility forwarder replaces the secure service list during initialization.
      checkEmulator();
      await save(resolve(logDir, "device-service.json"), enableDeviceService());
      const result = await runEpisode({
        createAgentGateway,
        request: body,
        logDir,
        gatewayOptions: gatewayOptions(),
        startSession: async () => {
          binding.pinned = binding.active = await waitForSession();
          return binding.pinned;
        },
        endSession: async () => {
          try {
            await binding.recovery;
          } finally {
            await endSession(binding.active);
          }
        },
        deviceFailure: () => binding.failure,
        signal: AbortSignal.any([connection.signal, lifetime.signal]),
      });
      send(200, { ...result, evidence: logDir });
    } catch (error) {
      send(200, emptyResult(error instanceof Error ? error.message : "Controller failed"));
    } finally {
      audit = undefined;
      busy = false;
    }
  })().catch((error) => {
    console.error(error instanceof Error ? error.message : "Controller error");
    send(500, { error: "Controller request failed" });
  });
});

function gatewayOptions() {
  return { targetUrl: upstreamUrl, targetToken: agentKey };
}

async function archive(receipt, bytes) {
  const body = JSON.parse(bytes.toString("utf8"));
  const stem = resolve(receipt.path, `tool-${String(receipt.index).padStart(3, "0")}`);
  const content = [];
  for (const part of body.result?.content ?? []) {
    if (part.type !== "image") {
      content.push(part);
      continue;
    }
    const data = Buffer.from(part.data, "base64");
    const extension = part.mimeType === "image/png" ? "png" : part.mimeType === "image/jpeg" ? "jpg" : "bin";
    const image = `${stem}-${content.length}.${extension}`;
    await writeFile(image, data, { mode: 0o600 });
    content.push({
      type: "image",
      mimeType: part.mimeType,
      bytes: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
      image,
    });
  }
  await save(`${stem}.json`, {
    tool: receipt.tool,
    at: new Date().toISOString(),
    error: body.error,
    isError: body.result?.isError === true,
    content,
  });
}

function shutdown() {
  if (!stopping) {
    stopping = (async () => {
      lifetime.abort();
      await rm(configPath, { force: true });
      const closed = new Promise((done) => controller.close(done));
      controller.closeAllConnections();
      while (busy) await delay(50);
      try {
        await Promise.all([closed, app.close()]);
      } finally {
        try {
          if (configured) {
            checkEmulator();
            const preserved = accessibilityServices().filter((item) => item !== deviceService);
            adb([...enabledServices, preserved.length ? preserved.join(":") : "null"]);
            adb(["shell", "am", "force-stop", pkg]);
            adb([
              "shell",
              "run-as",
              pkg,
              "rm",
              "-f",
              "shared_prefs/device.xml",
              "shared_prefs/device.xml.bak",
            ]);
          }
        } finally {
          await rm(state, { recursive: true, force: true });
        }
      }
    })();
  }
  return stopping;
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    void shutdown().catch(() => {
      console.error("AndroidWorld gateway cleanup failed");
      process.exitCode = 1;
    });
  });
}
try {
  configured = true;
  configureDevice();
  await endSession(await waitForSession());
  lifetime.signal.throwIfAborted();
  await new Promise((done, fail) => {
    controller.once("error", fail);
    controller.listen(0, "127.0.0.1", done);
  });
  const url = `http://127.0.0.1:${controller.address().port}`;
  upstreamUrl = url + "/upstream";
  await save(configPath, { url, token: controlToken, ...profile });
  await save(resolve(runtime, "ready.json"), {
    profile,
    serverUrl: new URL(appUrl).origin,
    controllerUrl: url,
  });
  console.log(
    JSON.stringify({ ready: true, profile, serverUrl: new URL(appUrl).origin, configPath, runtime }),
  );
} catch (error) {
  await shutdown();
  throw error;
}
