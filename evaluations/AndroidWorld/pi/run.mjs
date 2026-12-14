import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { getModel, streamSimpleOpenAICompletions } from "@earendil-works/pi-ai/compat";
import { episodeTools } from "./mcp.mjs";

const requestedModel = "deepseek-flash";
const piVersion = "1.9.0";
const providerBase = "https://api.deepseek.com";
const frozenSchemaSha = "ed844ee2de94ad18c697225371539100ed8f268e41dd302a532998fa4a77962c";
const systemPrompt = readFileSync(new URL("../pi-system-prompt.txt", import.meta.url), "utf8");
// The C run prepended its Chinese instructions to the tool text from the original server.
// Keep that complete wording so other server versions cannot change the benchmark prompt.
const descriptions = {
  computer_act:
    "在 Android 上，使用最新观察的 observation_id 和同次返回的元素引用或截图坐标，" +
    "根据 supported_actions 和 supported_keys 选择操作。切换应用时可用 Home 键返回启动器，再选择应用。" +
    "输入时可直接使用可编辑元素的引用，省略引用时先确认目标输入框已聚焦。保留 observe_after=true，界面响应快时可选 wait_after_ms=500。" +
    "优先使用 result.observation 核对结果。若回执带有 result.effect，changed 表示观察到界面变化，changes 列出变化属性，" +
    "文本变化仅标记属性，no_change_observed 表示未观察到变化，unknown 表示缺少可比较证据。未观察到变化不代表动作未执行，需根据目标核对业务结果。" +
    "如果观察或引用已失效，重新观察并确认目标后再操作。写入结果未知时，先核实是否生效，确认前不要重复写入。 " +
    "aBridge: Act with the latest observation_id from this session. On Android, choose from its " +
    "supported_actions and supported_keys. Prefer a suitable element_ref from that observation. Use " +
    "set_progress for a control with range.writable=true. Coordinate actions use pixels from the same " +
    "observation and require pixel_actions=true. An executed receipt confirms device execution. Check " +
    "result.observation for the effect in the app and use its new observation_id and window target. For one " +
    "Android input, verify optionally checks an exact visible label and filters the follow-up observation. A " +
    "match in result.verification can come from a preexisting or transient label. Confirm completed changes in " +
    "the app. If verification is inconclusive or execution is unknown, observe before sending more input. Set " +
    "screenshot=true when the next step needs a screenshot. After a refusal, use result.observation if " +
    "supplied. With error.recovery.action=observe_again, observe once if needed, verify the intended target, " +
    "and retry with the new reference. For screenshot_required, obtain a fresh screenshot before coordinate " +
    "input. On user_handoff, stop sending input and ask the user to switch away from the protected screen. On " +
    "macOS, check available_actions. Middle and double clicks require screenshot coordinates. Window " +
    "screenshot clicks default to background and need an unchanged window image. Set " +
    "action.delivery_mode=foreground only when the intended screenshot target has verified focus. " +
    "Whole-desktop and modified clicks require foreground. A covering window can be reported in error.desktop.",
  computer_observe:
    "在 Android 上，首次操作前用 desktop=true、screenshot=true 观察，结合界面树和截图识别目标。" +
    "优先使用界面树中能明确识别目标的 element_ref。若目标有歧义、树被截断或需要坐标，重新观察并核对截图。observation_id、" +
    "元素引用和截图坐标必须来自同一次观察。 " +
    "aBridge: On Android, use desktop=true to observe the current screen. Read result.observation_id, " +
    "supported_actions, supported_keys and focus_status. Elements with the same group_ref or with that " +
    "element_ref share one native click or long press target. When a label has action_owner_ref, use that " +
    "separate element_ref and its advertised capabilities to act on the containing collection item. Elements " +
    "with the same collection_item_ref share a native Android collection item. Optional collection_row_index " +
    "and collection_column_index are zero-based platform values. Elements with the same collection_child_ref " +
    "share a direct subtree of a declared collection. Compare these references only within one observation. " +
    "Use element_ref for actions. Query matches case-insensitive substrings of visible accessibility labels. " +
    "query_match=false marks context from an associated collection subtree or action group, or a linked action " +
    "owner. When elements_truncated is true, inspect the screenshot or narrow the query. Coordinate input " +
    "requires pixel_actions=true and uses pixels from the screenshot attached to that observation. An " +
    "unconfirmed screen is read-only. On macOS, omit pid and window_id or pass the selected window's pid alone " +
    "to refresh it. For a new target, pass pid for an app with one window or choose pid and window_id from " +
    "computer_windows. Read available_actions and keyboard_focus. Use desktop=true for an explicit " +
    "whole-desktop task. References expire after 120 seconds or an action.",
};

const token = process.env.ABRIDGE_BENCH_MCP_TOKEN;
const requests = [];
const controller = new AbortController();
let apiKey;
let agent;
let timer;
let aborted;
let answer = "";
let error = null;
let exitCode = 0;
let activeRequest;
const stop = (reason) => {
  if (aborted) return;
  aborted = reason;
  controller.abort();
  agent?.abort();
};
const interrupt = () => stop("Pi runner interrupted");
process.once("SIGTERM", interrupt);
process.once("SIGINT", interrupt);

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function fetchDeepSeek(input, init) {
  controller.signal.throwIfAborted();
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href !== `${providerBase}/chat/completions`) {
    throw Error("Expected the official DeepSeek chat completions endpoint");
  }
  return fetch(input, { ...init, redirect: "error" });
}

function sanitize(value) {
  let message = value instanceof Error ? value.message : String(value);
  for (const secret of [token, apiKey]) if (secret) message = message.replaceAll(secret, "[redacted]");
  return message;
}

try {
  const { values } = parseArgs({
    options: {
      "mcp-url": { type: "string" },
      "session-id": { type: "string" },
      "timeout-ms": { type: "string" },
      "task-file": { type: "string" },
    },
  });
  const sessionId = values["session-id"] ?? process.env.ABRIDGE_BENCH_SESSION_ID;
  const timeoutMs = Number(values["timeout-ms"]);
  const url = new URL(values["mcp-url"]);
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw Error("Expected an HTTP URL for the loopback episode gateway");
  }
  if (!token || !sessionId || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
    throw Error("Expected MCP token, episode session ID and positive timeout");
  }
  const task = readFileSync(values["task-file"] ?? 0, "utf8").trim();
  if (!task) throw Error("Task instruction is empty");
  apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey || !/^[!-~]+$/.test(apiKey)) {
    throw Error("Set DEEPSEEK_API_KEY to a valid DeepSeek API key");
  }
  const model = getModel("deepseek", requestedModel);
  if (!model?.input.includes("image") || !model.reasoning || model.baseUrl !== providerBase) {
    throw Error("Pi model catalog does not match the official DeepSeek Flash vision and thinking profile");
  }

  timer = setTimeout(() => stop("Pi run timed out"), timeoutMs);
  const tools = await episodeTools({
    url,
    token,
    sessionId,
    signal: controller.signal,
    onBudgetExceeded: () => stop("MCP action budget exceeded"),
  });
  for (const tool of tools) {
    tool.description = descriptions[tool.name];
  }
  agent = new Agent({
    initialState: { model, systemPrompt, thinkingLevel: "high", tools },
    toolExecution: "sequential",
    getApiKey: () => apiKey,
    streamFn: (selectedModel, context, options) => {
      controller.signal.throwIfAborted();
      const request = {
        startedAt: new Date().toISOString(),
        completedAt: null,
        model: null,
        httpStatus: null,
        usage: null,
        thinking: null,
        thinkingObserved: false,
        imageCount: 0,
        stopReason: null,
      };
      requests.push(request);
      activeRequest = request;
      return streamSimpleOpenAICompletions(selectedModel, context, {
        ...options,
        fetch: fetchDeepSeek,
        maxRetries: 0,
        maxTokens: 8192,
        onPayload: (payload) => {
          request.thinking = payload.thinking?.type ?? null;
          request.toolEffects = [];
          for (const message of payload.messages) {
            if (
              message.role !== "tool" ||
              typeof message.content !== "string" ||
              typeof message.tool_call_id !== "string"
            )
              continue;
            let output;
            try {
              output = JSON.parse(message.content);
            } catch {
              continue;
            }
            const effect = output?.result?.effect;
            if (
              !effect ||
              !["changed", "no_change_observed", "unknown"].includes(effect.status) ||
              !Array.isArray(effect.changes)
            )
              continue;
            request.toolEffects.push({
              toolCallId: message.tool_call_id,
              effect: { status: effect.status, changes: effect.changes },
              contentSha256: sha256(message.content),
            });
          }
          request.imageCount = payload.messages
            .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
            .filter((item) => item.type === "image_url").length;
          if (request.thinking !== "enabled") throw Error("Pi request did not enable thinking");
          const exposed = payload.tools
            ?.map((entry) => entry.function?.name)
            .sort()
            .join(",");
          if (exposed !== "computer_act,computer_observe")
            throw Error("Pi request has an unexpected tool list");
          if (requests.length === 1) {
            const schemaSha = sha256(
              JSON.stringify(
                payload.tools.map(({ function: { description, ...tool }, ...entry }) => ({
                  ...entry,
                  function: tool,
                })),
              ),
            );
            if (schemaSha !== frozenSchemaSha) {
              console.error(`Gateway tool schema differs from the C benchmark (${schemaSha})`);
            }
            if (values["task-file"]) {
              writeFileSync(
                join(dirname(values["task-file"]), "pi-first-payload-contract.json"),
                JSON.stringify(
                  {
                    model: payload.model,
                    thinking: payload.thinking.type,
                    tool_structure_sha256: schemaSha,
                    system_prompt_sha256: sha256(payload.messages[0].content),
                    tool_description_sha256: Object.fromEntries(
                      payload.tools.map(({ function: tool }) => [tool.name, sha256(tool.description)]),
                    ),
                  },
                  null,
                  2,
                ) + "\n",
                { mode: 0o600, flag: "wx" },
              );
            }
          }
        },
        onResponse: (response) => {
          request.httpStatus = response.status;
        },
        onProviderStreamEvent: (chunk) => {
          if (typeof chunk.model === "string" && chunk.model) request.model = chunk.model;
          const usage = chunk.usage;
          if (!usage) return;
          const input = usage.prompt_cache_miss_tokens;
          const cacheRead = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens;
          const output = usage.completion_tokens;
          if (![input, cacheRead, output].every(Number.isSafeInteger)) return;
          request.usage = {
            input,
            cacheRead,
            output,
            reasoning: usage.completion_tokens_details?.reasoning_tokens ?? null,
            totalTokens: usage.total_tokens ?? input + cacheRead + output,
          };
        },
      });
    },
  });
  agent.subscribe((event) => {
    if (event.type !== "message_end" || event.message.role !== "assistant" || !activeRequest) return;
    activeRequest.completedAt = new Date().toISOString();
    activeRequest.stopReason = event.message.stopReason;
    activeRequest.thinkingObserved = event.message.content.some(
      (part) => part.type === "thinking" && part.thinking,
    );
  });
  if (aborted) throw Error(aborted);
  await agent.prompt(task);
  if (aborted) throw Error(aborted);
  const final = agent.state.messages.findLast((message) => message.role === "assistant");
  if (!final || final.stopReason !== "stop") {
    throw Error(
      final?.errorMessage ||
        agent.state.errorMessage ||
        `Pi stopped with ${final?.stopReason ?? "no assistant response"}`,
    );
  }
  answer = final.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
  if (!answer) throw Error("Pi returned no final text");
} catch (failure) {
  error = sanitize(aborted ?? failure);
  exitCode =
    aborted === "Pi run timed out" ? 124 : aborted === "MCP action budget exceeded" ? 2 : aborted ? 130 : 1;
} finally {
  clearTimeout(timer);
  process.removeListener("SIGTERM", interrupt);
  process.removeListener("SIGINT", interrupt);
}

const usage = requests.reduce(
  (sum, { usage: u }) => {
    if (!u) sum.unknownRequests++;
    else {
      sum.input += u.input;
      sum.cacheRead += u.cacheRead;
      sum.output += u.output;
      sum.reasoning += u.reasoning ?? 0;
      sum.totalTokens += u.totalTokens;
    }
    return sum;
  },
  { input: 0, cacheRead: 0, output: 0, reasoning: 0, totalTokens: 0, unknownRequests: 0 },
);
const response = {
  answer,
  usage,
  model: requests.findLast(({ model }) => model)?.model ?? null,
  requestedModel,
  piVersion,
  thinking: "enabled",
  requests,
  error,
  exitCode,
};
console.log(JSON.stringify(response));
process.exitCode = exitCode;
