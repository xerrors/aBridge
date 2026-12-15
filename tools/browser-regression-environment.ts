/** Starts an isolated Server and real Chrome extension for browser regressions. */
import { createHash, randomUUID } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "../apps/server/src/server.js";
import { launchRegressionChrome } from "./browser-regression-chrome.js";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface BrowserRegressionEnvironment {
  deviceId: string;
  runDirectory: string;
  call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  runCode(session: string, code: string): Promise<Record<string, unknown>>;
  activeTabUrl(): Promise<string>;
  targetUrls(): Promise<string[]>;
  close(): Promise<void>;
}

export async function createBrowserRegressionEnvironment(
  options: { foregroundTabs?: boolean } = {},
): Promise<BrowserRegressionEnvironment> {
  const root = resolve(import.meta.dirname, "..");
  const runs = join(root, ".local/browser-reliability");
  await mkdir(runs, { recursive: true });
  const runDirectory = await mkdtemp(join(runs, "run-"));
  await chmod(runDirectory, 0o700);
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  let browser: Awaited<ReturnType<typeof launchRegressionChrome>> | undefined;
  let closing: Promise<void> | undefined;
  let mcpCalls = 0;
  function close(): Promise<void> {
    closing ??= (async () => {
      const results = await Promise.allSettled([browser?.close(), server?.close()]);
      const failed = results.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    })();
    return closing;
  }
  try {
    server = await createServer({ dbPath: join(runDirectory, "server.db"), port: 0 });
    const url = await server.start();
    const user = await server.store.createUser("regression-owner", randomUUID());
    const device = server.store.createDevice(user.id, "Isolated regression browser", ["browser"], "browser");
    const { key } = server.store.createAgentConnection(user.id, "Regression MCP", {
      mode: "selected",
      devices: [{ device_id: device.device.id, capabilities: ["browser"] }],
    });
    const extensionPath = join(runDirectory, "extension");
    await cp(join(root, "dist/browser"), extensionPath, { recursive: true });
    if (options.foregroundTabs)
      await writeFile(join(extensionPath, "installation.json"), JSON.stringify({ foreground_tabs: true }));
    const manifest = JSON.parse(await readFile(join(extensionPath, "manifest.json"), "utf8")) as Record<
      string,
      unknown
    >;
    // Bootstrap only: pregrant the disposable local Server origin, not real account/site permissions.
    manifest.host_permissions = [url + "/*"];
    if (typeof manifest.key !== "string")
      throw Error("Development extension must contain its pinned public key");
    const extensionId = createHash("sha256")
      .update(Buffer.from(manifest.key, "base64"))
      .digest("hex")
      .slice(0, 32)
      .replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
    await writeFile(join(extensionPath, "manifest.json"), JSON.stringify(manifest, null, 2));
    browser = await launchRegressionChrome({
      extensionPath,
      profilePath: join(runDirectory, "profile"),
      logPath: join(runDirectory, "chrome.log"),
    });
    const first = (await browser.targets()).find((target) => target.type === "page");
    if (!first) throw Error("Chrome did not create its bootstrap page");
    const bootstrap = await browser.connectTarget(first.id);
    let worker;
    for (let i = 0; i < 100; i++) {
      worker = (await browser.targets()).find(
        (target) =>
          target.type === "service_worker" && target.url === `chrome-extension://${extensionId}/worker.js`,
      );
      if (worker) break;
      await delay(100);
    }
    if (!worker)
      throw Error("Extension worker not found; use Chrome for Testing/Chromium supporting --load-extension");
    // URL.origin is "null" for chrome-extension in Node; preserve the actual extension host.
    const popupUrl = `chrome-extension://${new URL(worker.url).host}/popup.html`;
    const popupTarget = await bootstrap.send<{ targetId: string }>("Target.createTarget", { url: popupUrl });
    await bootstrap.close();
    const popup = await browser.connectTarget(popupTarget.targetId);
    let ready = false;
    for (let i = 0; i < 100; i++) {
      ready = await popup
        .evaluate<boolean>("typeof chrome !== 'undefined' && !!chrome.runtime?.id")
        .catch(() => false);
      if (ready) break;
      await delay(100);
    }
    if (!ready) {
      await writeFile(
        join(runDirectory, "bootstrap-failure.json"),
        JSON.stringify(
          {
            worker,
            targets: await browser.targets(),
            page: await popup
              .evaluate(
                "({url:location.href,title:document.title,body:document.body?.innerText,keys:typeof chrome === 'undefined'?[]:Object.keys(chrome)})",
              )
              .catch(String),
          },
          null,
          2,
        ),
      );
      throw Error("Extension popup not ready");
    }
    const bind = await popup.evaluate<unknown>(
      `chrome.runtime.sendMessage(${JSON.stringify({ type: "bind_token", server: url, device_key: device.key })})`,
    );
    if (!record(bind) || bind.ok !== true) throw Error("Disposable extension binding rejected");
    let connectionStatus: unknown;
    for (let i = 0; i < 150; i++) {
      const status = await popup.evaluate<unknown>("chrome.runtime.sendMessage({type:'status'})");
      connectionStatus = status;
      if (record(status) && status.connected === true) {
        ready = true;
        break;
      }
      ready = false;
      await delay(100);
    }
    await popup.close();
    if (!ready) {
      await writeFile(
        join(runDirectory, "connection-failure.json"),
        JSON.stringify(connectionStatus, null, 2),
      );
      throw Error("Extension did not connect to the isolated Server");
    }
    async function call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
      if (closing) throw Error("Browser regression environment is closed");
      mcpCalls++;
      const response = await fetch(url + "/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: mcpCalls,
          method: "tools/call",
          params: { name, arguments: args },
        }),
        signal: AbortSignal.timeout(40_000),
      });
      if (!response.ok) throw Error(`MCP HTTP ${response.status}`);
      const envelope: unknown = await response.json();
      if (!record(envelope) || !record(envelope.result) || !Array.isArray(envelope.result.content))
        throw Error("Invalid MCP response");
      const text = envelope.result.content.find(
        (item: unknown) => record(item) && item.type === "text" && typeof item.text === "string",
      ) as { text: string } | undefined;
      const value: unknown = text ? JSON.parse(text.text) : undefined;
      if (!record(value)) throw Error("Missing MCP text response");
      if (envelope.result.isError) throw Error(`MCP ${name}: ${JSON.stringify(value.error ?? value)}`);
      return value;
    }
    async function runCode(session: string, code: string) {
      let response = await call("browser_exec", {
        session_id: session,
        operation_id: randomUUID(),
        code,
        wait_seconds: 15,
        timeout_ms: 20_000,
      });
      const deadline = performance.now() + 25_000;
      while (response.status !== "executed") {
        if (
          !["accepted", "dispatched", "executing", "cancel_requested"].includes(String(response.status)) ||
          performance.now() > deadline
        )
          throw Error(`Browser operation ended: ${JSON.stringify(response)}`);
        response = await call("operation_status", { operation_id: response.operation_id, wait_seconds: 1 });
      }
      if (!record(response.result)) throw Error("Browser execution returned no result");
      return response.result;
    }
    const chrome = browser;
    return {
      deviceId: device.device.id,
      runDirectory,
      call,
      runCode,
      async activeTabUrl() {
        const extension = await chrome.connectTarget(popupTarget.targetId);
        try {
          return await extension.evaluate<string>(
            "chrome.tabs.query({active:true,currentWindow:true}).then(([tab]) => tab.url)",
          );
        } finally {
          await extension.close();
        }
      },
      async targetUrls() {
        return (await chrome.targets())
          .filter((target) => target.type === "page")
          .map((target) => target.url);
      },
      close,
    };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}
