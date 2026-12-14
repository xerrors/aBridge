import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const prompt = readFileSync(new URL("../pi-system-prompt.txt", import.meta.url), "utf8");
const observedContract = {
  model: "deepseek-flash",
  thinking: "enabled",
  tool_structure_sha256: "ed844ee2de94ad18c697225371539100ed8f268e41dd302a532998fa4a77962c",
  system_prompt_sha256: "5d87fd2da65e33b835579977ded652b3244b5e35fcfebcce6c45851b96ac065d",
  tool_description_sha256: {
    computer_observe: "9cd2132ae899fc1be1fac0afcf92c009ffb477066874ebd61a48959bc945d77a",
    computer_act: "4a5eb58bdd072ffac3dd5cc4bee01f2090c40e2659116eb9fab5b494bf112f2b",
  },
};

function installMockFetch({ mode, prompt, tools }) {
  let providerCalls = 0;
  const check = (condition, message) => {
    if (!condition) throw Error(message);
  };
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    check(mode !== "missing-key", "Unexpected network request");
    check(request.redirect === "error", "Network requests must reject redirects");
    const body = await request.json();
    if (request.url === "http://127.0.0.1:33333/mcp") {
      check(request.headers.get("authorization") === "Bearer fake-mcp-key", "Invalid MCP auth");
      const reply = (result, headers) => Response.json({ jsonrpc: "2.0", id: body.id, result }, { headers });
      if (body.method === "initialize") {
        return reply({ protocolVersion: "2025-03-26" }, { "mcp-session-id": "mock-mcp" });
      }
      check(request.headers.get("mcp-session-id") === "mock-mcp", "MCP transport session was lost");
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (body.method === "tools/list") return reply({ tools });
      check(body.method === "tools/call", "Unexpected MCP request");
      check(body.params.name === "computer_observe", "Wrong tool called");
      check(body.params.arguments.desktop === true, "The tool input was changed");
      check(body.params.arguments.session_id === "test-session", "Device session was not injected");
      if (mode === "budget") return new Response(null, { status: 429 });
      return reply({
        content: [
          { type: "text", text: '{"result":{"observation_id":"one"}}' },
          { type: "image", mimeType: "image/png", data: "AA==" },
        ],
      });
    }
    check(request.url === "https://api.deepseek.com/chat/completions", "Unexpected provider endpoint");
    check(request.headers.get("authorization") === "Bearer fake-provider-key", "Invalid provider auth");
    check(body.model === "deepseek-flash" && body.thinking?.type === "enabled", "Provider settings changed");
    check(body.max_tokens === 8192, "Provider budget changed");
    check(body.messages[0].content === prompt, "System prompt changed");
    const task = body.messages[1].content;
    check((typeof task === "string" ? task : task[0]?.text) === "Example task", "Task text changed");
    check(
      body.tools.map((tool) => tool.function.name).join(",") === "computer_observe,computer_act",
      "Unexpected tool list",
    );
    for (const { function: tool } of body.tools) {
      check(!Object.hasOwn(tool.parameters.properties, "session_id"), "Device session exposed to model");
    }
    const first = providerCalls++ === 0;
    if (!first) {
      check(
        body.messages.some((item) => item.role === "tool" && item.content.includes('"one"')),
        "Tool text was dropped",
      );
      check(
        body.messages.some(
          (item) =>
            Array.isArray(item.content) &&
            item.content.some((part) => part.type === "image_url" && part.image_url.url.endsWith("AA==")),
        ),
        "Tool image was dropped",
      );
    }
    const delta = first
      ? {
          tool_calls: [
            {
              index: 0,
              id: "tool-one",
              type: "function",
              function: { name: "computer_observe", arguments: '{"desktop":true}' },
            },
          ],
        }
      : { content: "Example answer" };
    const chunk = {
      id: "mock-completion",
      model: "deepseek-flash",
      choices: [{ delta, finish_reason: first ? "tool_calls" : "stop" }],
      usage: {
        prompt_cache_miss_tokens: 7,
        prompt_cache_hit_tokens: 1,
        completion_tokens: 3,
        total_tokens: 11,
      },
    };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  };
}

function runCase(t, mode) {
  const directory = mkdtempSync(join(process.env.ABRIDGE_PI_TEST_DIR ?? tmpdir(), "android-world-pi-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const taskFile = join(directory, "task.txt");
  writeFileSync(taskFile, "Example task\n");
  const schemaPath = process.env.ABRIDGE_PI_TEST_CONTRACT;
  const tools = schemaPath
    ? JSON.parse(readFileSync(schemaPath, "utf8")).tools.map(({ name, description, parameters }) => ({
        name,
        description,
        inputSchema: parameters,
      }))
    : ["computer_observe", "computer_act"].map((name) => ({
        name,
        description: "A different gateway can change its published descriptions.",
        inputSchema: {
          type: "object",
          properties: { desktop: { type: "boolean" }, session_id: { type: "string" } },
          required: ["session_id"],
        },
      }));
  const mock = `(${installMockFetch})(${JSON.stringify({ mode, prompt, tools })});`;
  const actor = fileURLToPath(new URL("run.mjs", import.meta.url));
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      `data:text/javascript;base64,${Buffer.from(mock).toString("base64")}`,
      actor,
      "--mcp-url",
      "http://127.0.0.1:33333/mcp",
      "--timeout-ms",
      "10000",
      "--task-file",
      taskFile,
    ],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        DEEPSEEK_API_KEY: mode === "missing-key" ? "" : "fake-provider-key",
        ABRIDGE_BENCH_MCP_TOKEN: "fake-mcp-key",
        ABRIDGE_BENCH_SESSION_ID: "test-session",
      },
      timeout: 15_000,
    },
  );
  assert.ifError(result.error);
  assert.doesNotMatch(result.stdout + result.stderr, /fake-(mcp|provider)-key/);
  return { result, response: JSON.parse(result.stdout), directory, schemaPath };
}

test("Pi sends the benchmark prompt and both tool descriptions through the pinned DeepSeek SDK", (t) => {
  const { result, response, directory, schemaPath } = runCase(t, "success");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(response.answer, "Example answer");
  assert.equal(response.piVersion, "1.9.0");
  assert.equal(response.model, "deepseek-flash");
  assert.equal(response.requests.length, 2);

  const contract = JSON.parse(readFileSync(join(directory, "pi-first-payload-contract.json"), "utf8"));
  if (schemaPath) {
    assert.deepEqual(contract, observedContract);
    assert.equal(result.stderr, "");
  } else {
    assert.deepEqual(contract, {
      ...observedContract,
      tool_structure_sha256: contract.tool_structure_sha256,
    });
    assert.notEqual(contract.tool_structure_sha256, observedContract.tool_structure_sha256);
    assert.match(result.stderr, /Gateway tool schema differs from the C benchmark/);
  }
});

test("Pi stops after the gateway rejects a tool call for exhausting the action budget", (t) => {
  const { result, response } = runCase(t, "budget");
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.equal(response.error, "MCP action budget exceeded");
  assert.equal(response.requests.length, 1);
});

test("Pi requires an explicit DeepSeek key before any network request", (t) => {
  const { result, response } = runCase(t, "missing-key");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(response.error, /Set DEEPSEEK_API_KEY/);
  assert.deepEqual(response.requests, []);
});
