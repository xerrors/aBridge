import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const tools = ["computer_observe", "computer_act"];
const pi = resolve(dirname(fileURLToPath(import.meta.url)), "../run.mjs");

export async function save(path, document) {
  await writeFile(path, JSON.stringify(document, null, 2) + "\n", { mode: 0o600 });
}

export async function rpc(url, token, method, params, id = 1) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    signal: AbortSignal.timeout(35_000),
    redirect: "error",
  });
  return { status: response.status, body: await response.json() };
}

export async function mcpTool(url, token, name, args) {
  const response = await rpc(url, token, "tools/call", { name, arguments: args });
  const { body, status } = response;
  const raw = body.result?.content?.find((part) => part.type === "text")?.text;
  if (status !== 200 || body.error || !raw || body.result.isError) {
    const error = Error(`${name} failed: ${body.error?.message ?? raw ?? status}`);
    if (raw) {
      try {
        error.code = JSON.parse(raw).error?.code;
      } catch {
        /* The upstream body remains in the error message. */
      }
    }
    throw error;
  }
  return {
    value: JSON.parse(raw),
    images: body.result.content.filter((part) => part.type === "image"),
  };
}

async function gatewayFor(createAgentGateway, options) {
  return createAgentGateway({
    ...options,
    tools,
    toolCost: (tool, args) =>
      tool === "computer_act" && args.action?.type === "click_refs" && Array.isArray(args.action.element_refs)
        ? Math.max(1, args.action.element_refs.length)
        : 1,
  });
}

function collect(actor, timeoutMs, abort) {
  return new Promise((done, fail) => {
    let stdout = "";
    let stderr = "";
    let killTimer;
    const kill = (signal) => {
      if (!actor.pid) return;
      try {
        process.kill(-actor.pid, signal);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    };
    const interrupt = () => {
      kill("SIGTERM");
      killTimer = setTimeout(() => kill("SIGKILL"), 750);
    };
    const end = setTimeout(() => abort.abort("timeout"), timeoutMs);
    const finish = () => {
      clearTimeout(end);
      clearTimeout(killTimer);
      abort.signal.removeEventListener("abort", interrupt);
    };
    actor.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
    });
    actor.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    actor.once("error", (error) => {
      finish();
      fail(error);
    });
    actor.once("close", (exitCode, signal) => {
      finish();
      done({ stdout, stderr, exitCode, signal });
    });
    abort.signal.addEventListener("abort", interrupt, { once: true });
    if (abort.signal.aborted) interrupt();
  });
}

export function emptyResult(error = null) {
  return {
    final_response: "",
    status: "environment_error",
    actions: 0,
    elapsed: 0,
    usage: null,
    error,
    toolCalls: 0,
    budgetExceeded: false,
    cleanup: false,
    model: null,
    requestedModel: "deepseek-flash",
    requests: null,
  };
}

export async function runEpisode({
  request,
  logDir,
  startSession,
  endSession,
  gatewayOptions,
  createAgentGateway,
  deviceFailure,
  signal,
}) {
  const result = emptyResult();
  const abort = new AbortController();
  const abortRequest = () => abort.abort("controller_disconnected");
  signal.addEventListener("abort", abortRequest, { once: true });
  if (signal.aborted) abortRequest();
  let gateway;
  let session;
  let raw;
  let outcome;
  await mkdir(logDir, { recursive: true, mode: 0o700 });
  const taskPath = resolve(logDir, "task.txt");
  await writeFile(taskPath, request.goal + "\n", { mode: 0o600 });
  try {
    session = await startSession();
    gateway = await gatewayFor(createAgentGateway, {
      ...gatewayOptions,
      sessionId: session,
      maxToolCalls: request.max_operations,
      onBudgetExceeded: () => abort.abort("budget_exceeded"),
    });
    const timeoutMs = request.max_seconds * 1000;
    const start = performance.now();
    try {
      raw = await collect(
        spawn(
          process.execPath,
          [pi, "--mcp-url", gateway.url, "--timeout-ms", String(timeoutMs), "--task-file", taskPath],
          {
            cwd: dirname(pi),
            detached: true,
            stdio: ["ignore", "pipe", "pipe"],
            env: {
              DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
              ABRIDGE_BENCH_MCP_TOKEN: gateway.token,
              ABRIDGE_BENCH_SESSION_ID: session,
            },
          },
        ),
        timeoutMs,
        abort,
      );
    } finally {
      result.elapsed = (performance.now() - start) / 1000;
    }
    const apiKey = process.env.DEEPSEEK_API_KEY;
    if (apiKey) {
      raw.stdout = raw.stdout.replaceAll(apiKey, "[redacted]");
      raw.stderr = raw.stderr.replaceAll(apiKey, "[redacted]");
    }
    await writeFile(resolve(logDir, "pi.stdout.json"), raw.stdout, { mode: 0o600 });
    await writeFile(resolve(logDir, "pi.stderr.log"), raw.stderr, { mode: 0o600 });
    try {
      outcome = JSON.parse(raw.stdout);
    } catch {
      /* The deadline or budget can interrupt output. */
    }
    result.final_response = typeof outcome?.answer === "string" ? outcome.answer : "";
    result.usage = outcome?.usage ?? null;
    result.model = outcome?.model ?? null;
    result.requestedModel = outcome?.requestedModel ?? result.requestedModel;
    result.requests = outcome?.requests ?? null;
    result.status = "completed";
    if (abort.signal.aborted) {
      result.status = abort.signal.reason === "controller_disconnected" ? "actor_error" : abort.signal.reason;
      result.error = abort.signal.reason;
    } else if (!outcome || outcome.error || raw.exitCode !== 0 || outcome.exitCode !== 0) {
      const message = outcome?.error ?? `Pi process exit ${raw.exitCode ?? raw.signal}`;
      const timedOut = typeof message === "string" && /timed?\s*out|timeout/i.test(message);
      result.status = timedOut ? "timeout" : "actor_error";
      result.error = typeof message === "string" ? message : JSON.stringify(message);
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : "Failed to run actor";
  } finally {
    signal.removeEventListener("abort", abortRequest);
    if (gateway) {
      result.actions = gateway.actionUnits;
      result.toolCalls = gateway.calls.length;
      result.budgetExceeded = gateway.budgetExceeded;
      await gateway.close();
    }
    if (session) {
      try {
        await endSession(session);
        result.cleanup = true;
      } catch (error) {
        result.error = [result.error, error instanceof Error ? error.message : "Session cleanup failed"]
          .filter(Boolean)
          .join("; ");
        if (result.status === "completed") result.status = "environment_error";
      }
    }
  }
  const failure = deviceFailure();
  if (failure) {
    result.status = "environment_error";
    result.error = [result.error, `Android session lost before a follow-up observation: ${failure}`]
      .filter(Boolean)
      .join("; ");
  }
  await save(resolve(logDir, "actor.json"), {
    result,
    calls: gateway?.calls ?? [],
    violations: gateway?.violations ?? [],
  });
  return result;
}
