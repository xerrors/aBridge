import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    request: { type: "string" },
    result: { type: "string" },
    config: { type: "string" },
  },
});
const configPath = values.config ?? process.env.ABRIDGE_BENCH_GATEWAY_CONFIG;
if (!configPath || !values.result || !values.request) {
  throw Error("Use --config PATH --request PATH --result PATH");
}
const request = JSON.parse(await readFile(values.request, "utf8"));
const started = performance.now();
let result;
try {
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const url = new URL(config.url);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username || url.password) {
    throw Error("Gateway controller must be on host loopback");
  }
  url.pathname = "/run";
  const timeoutMs = (Number(request.max_seconds) || 600) * 1000 + 65_000;
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error",
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.error ?? `Actor controller HTTP ${response.status}`);
  result = data;
} catch (error) {
  result = {
    final_response: "",
    status: "environment_error",
    actions: 0,
    toolCalls: 0,
    elapsed: (performance.now() - started) / 1000,
    usage: null,
    error: error instanceof Error ? error.message : "Gateway request failed",
    cleanup: false,
    budgetExceeded: false,
    requests: null,
    model: null,
    requestedModel: "deepseek-flash",
  };
}
await writeFile(values.result, JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
