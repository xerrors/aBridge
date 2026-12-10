import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  VERSION,
  MAX_IMAGE_BYTES,
  capabilitySchema,
  computerAppsSchema,
  computerWindowsSchema,
  computerOpenSchema,
  computerObserveSchema,
  computerActSchema,
  browserOpenSchema,
  browserObserveSchema,
  browserActSchema,
  browserReadSchema,
  browserWaitSchema,
  browserExecSchema,
  browserStateSchema,
  commandExecuteSchema,
  filesListSchema,
  fileReadSchema,
  fileWriteSchema,
  requiredCapabilities,
  type DeviceTool,
} from "@abridge/protocol";
import { ControlService } from "./control.js";
import { commandOutputPage } from "./command-output.js";
import { BridgeError, object, type AgentConnection, type ControlSession, type JsonObject } from "./types.js";

const id = z.string().min(1).max(100);
const base = {
  session_id: id.describe("Use the session ID returned by session_open for the current task."),
  operation_id: id
    .optional()
    .describe(
      "Usually omit; never invent one. To retry the same request in the same session, reuse the original key or the returned operation_id, which also queries or cancels it. Never replay an unknown side effect in a new session.",
    ),
};
const wait = z.number().finite().min(0).max(30).default(15);
const outputLimit = z.number().int().min(1024).max(12000).default(6000);
const offset = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0);
interface TextContent {
  type: "text";
  text: string;
}
interface ImageContent {
  type: "image";
  data: string;
  mimeType: string;
}
function prioritize(container: JsonObject, keys: readonly string[]): JsonObject {
  const ordered: JsonObject = {};
  for (const key of keys) {
    if (Object.hasOwn(container, key)) ordered[key] = container[key];
  }
  return { ...ordered, ...container };
}

const desktopObservationFields = [
  "observation_id",
  "available_actions",
  "keyboard_focus",
  "hint",
  "window",
  "app_name",
  "window_title",
  "desktop",
  "focus_status",
  "pixel_actions",
  "coordinate_space",
  "geometry",
] as const;

/** Native MCP images are separate content blocks, never duplicated in JSON text. */
export function contentResponse(
  value: unknown,
  desktop = false,
): { content: (TextContent | ImageContent)[] } {
  let copy = structuredClone(value);
  const images: ImageContent[] = [];
  const extract = (container: JsonObject): void => {
    if (typeof container.image_base64 !== "string") return;
    const data = container.image_base64;
    delete container.image_base64;
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data) || Buffer.byteLength(data, "base64") > MAX_IMAGE_BYTES)
      throw new BridgeError("invalid_image", "Device image is invalid or exceeds the limit", 422);
    images.push({
      type: "image",
      data,
      mimeType: typeof container.mime_type === "string" ? container.mime_type : "image/png",
    });
  };
  if (object(copy) && object(copy.result)) {
    extract(copy.result);
    if (object(copy.result.observation)) extract(copy.result.observation);
    desktop ||=
      Array.isArray(copy.result.available_actions) ||
      (object(copy.result.observation) && Array.isArray(copy.result.observation.available_actions));
  }
  if (desktop && object(copy)) {
    if (object(copy.result)) {
      if (object(copy.result.observation))
        copy.result.observation = prioritize(copy.result.observation, desktopObservationFields);
      copy.result = prioritize(copy.result, [
        ...desktopObservationFields,
        "observation_error",
        "window_candidates",
        "effect",
        "delivery",
        "observation",
      ]);
    }
    if (object(copy.error)) copy.error = prioritize(copy.error, ["code", "hint", "desktop", "message"]);
    copy = prioritize(copy, ["status", "error", "operation_id", "result"]);
  }
  return { content: [{ type: "text", text: JSON.stringify(copy) }, ...images] };
}

/** Stateless HTTP requests get isolated MCP transport state; control sessions remain domain state. */
export function createMcpServer(control: ControlService, agentConnection: AgentConnection): McpServer {
  const server = new McpServer({ name: "aBridge", version: VERSION });
  function register<S extends z.ZodRawShape>(
    name: string,
    description: string,
    schema: z.ZodObject<S>,
    run: (args: z.infer<z.ZodObject<S>>, signal: AbortSignal) => Promise<unknown> | unknown,
  ): void {
    const desktop = name.startsWith("computer_");
    server.registerTool(
      name,
      { description: "aBridge: " + description, inputSchema: z.object(schema.shape).strict() },
      async (args, context) => {
        try {
          // Cross-field contract errors use the same structured result as domain refusals.
          // MCP still exposes the shared fields, defaults and scalar bounds.
          const parsed = schema.safeParse(args);
          if (!parsed.success)
            throw new BridgeError("invalid_arguments", parsed.error.issues[0]!.message, 422);
          const value = await run(parsed.data, context.mcpReq.signal),
            response = contentResponse(value, desktop);
          if (
            object(value) &&
            (value.status === "failed" || value.status === "refused" || value.status === "outcome_unknown")
          )
            return { ...response, isError: true };
          return response;
        } catch (error) {
          if (error instanceof BridgeError)
            return {
              ...contentResponse(
                { error: { code: error.code, message: error.message, ...error.details } },
                desktop,
              ),
              isError: true,
            };
          throw error;
        }
      },
    );
  }
  const exec = (
    tool: DeviceTool,
    args: { session_id: string; operation_id?: string } & JsonObject,
    signal: AbortSignal,
  ): Promise<unknown> => {
    const { session_id, operation_id, ...arguments_ } = args;
    return control.execute(
      agentConnection,
      session_id,
      tool,
      arguments_,
      operation_id,
      true,
      undefined,
      signal,
    );
  };
  /** session_open and session_update report the same session, device and tool scope. */
  const sessionResponse = (session: ControlSession) => {
    const device = control.deviceView(
      control.authorizedDevice(agentConnection, session.device_id),
      agentConnection,
    );
    return {
      ...session,
      server_time: control.sessionInfo(session).server_time,
      device,
      available_tools: device.available_tools?.filter((tool) =>
        [...requiredCapabilities(tool as DeviceTool, {})].every((cap) => session.capabilities.includes(cap)),
      ),
    };
  };
  register(
    "devices_list",
    "List granted devices, available capabilities, available_tools and desktop input occupancy. Select only tools available on the chosen device. Discovery does not renew sessions.",
    z.object({}).strict(),
    () => ({
      connection: control.connectionInfo(agentConnection),
      devices: control.devices(agentConnection),
    }),
  );
  register(
    "device_get",
    "Read one granted device, its reported system details and whether an active session holds desktop input. Discovery does not renew leases.",
    z.object({ device_id: id }).strict(),
    (a) => control.deviceView(control.authorizedDevice(agentConnection, a.device_id), agentConnection, true),
  );
  register(
    "session_open",
    "Open a capability-scoped session on an explicit device. A browser may reconnect within 15 seconds. Use available_tools for this session and obtain a new observation after opening it. Idle lease is 300 seconds, renewed by authorized operations and result queries. Read current session metadata in responses, not the initial deadline. On desktop_busy, wait for input to be released or close your existing session if you have its ID. Close your session when finished.",
    z.object({ device_id: id, capabilities: z.array(capabilitySchema).min(1).max(5) }).strict(),
    async (a, signal) =>
      sessionResponse(await control.openSession(agentConnection, a.device_id, a.capabilities, signal)),
  );
  register(
    "session_update",
    "Add capabilities to your current session; it never replaces the ones already granted and never removes one. The session ID stays the same, names already present only renew the idle lease, and available_tools reflects the resulting capabilities. Shrinking still requires session_close and a new session_open. Adding input while another session holds desktop input returns desktop_busy with input_occupied.",
    z.object({ session_id: id, capabilities: z.array(capabilitySchema).min(1).max(5) }).strict(),
    (a) => sessionResponse(control.updateSession(agentConnection, a.session_id, a.capabilities)),
  );
  register(
    "session_close",
    "Close the specified session. Releases its desktop input or removes its browser task tab.",
    z.object({ session_id: id }).strict(),
    (a) => control.closeSession(agentConnection, a.session_id),
  );
  register(
    "computer_apps",
    "Find running apps; query also finds installed apps. Pass a returned bundle_id to computer_open.",
    computerAppsSchema.safeExtend(base),
    (a, signal) => exec("computer_apps", a, signal),
  );
  register(
    "computer_windows",
    "List windows for an explicit PID. Observe the returned window before acting.",
    computerWindowsSchema.safeExtend(base),
    (a, signal) => exec("computer_windows", a, signal),
  );
  register(
    "computer_open",
    "Launch or activate an app by exact bundle_id, or pass both pid and window_id to activate that exact window without launching it. Continue from result.observation, or choose a window from result.window_candidates with computer_observe. Never relaunch to refresh.",
    computerOpenSchema.safeExtend(base),
    (a, signal) => exec("computer_open", a, signal),
  );
  register(
    "computer_observe",
    "On macOS, omit pid and window_id or pass the selected window's pid alone to refresh it. For a new target, pass pid for an app with one window or choose pid and window_id from computer_windows. Read available_actions and keyboard_focus. Use desktop=true for an explicit whole-desktop task. On Android use desktop=true and read supported_actions, supported_keys, and focus_status. An unconfirmed screen is read-only. References expire after 120 seconds or an action.",
    computerObserveSchema.safeExtend(base),
    (a, signal) => exec("computer_observe", a, signal),
  );
  register(
    "computer_act",
    "Act once with an observation_id from this session. Check available_actions on macOS or supported_actions and supported_keys on Android. Prefer a supported element_ref action. On a refused action with recovery.action=observe_again, observe once, verify the intended target and retry using the new reference. On user_handoff, stop sending input and ask the user to switch away from the protected screen. If execution is unknown, verify the effect before continuing. On macOS, middle and double clicks require screenshot coordinates. Window screenshot clicks default to background and need an unchanged window image. Use explicit action.delivery_mode=foreground for a screenshot click only when the intended target has verified focus; whole-desktop and modified clicks require it. A covering window can be reported in error.desktop. Use result.observation directly, including any new window target. Set screenshot=true for visual follow-up. wait_after_ms defaults to 2000. On Windows, type with element_ref writes a writable control and is refused as unsupported_element_action when that control cannot be written, while type without element_ref sends Unicode characters to the current foreground; the receipt reports text_delivery as element_value or unicode_input, and an executed receipt does not prove the target contains the text, so observe the target before treating it as present.",
    computerActSchema.safeExtend(base),
    (a, signal) => exec("computer_act", a, signal),
  );
  register(
    "browser_open",
    "Navigate the current task tab using the existing Profile/login and return its observation. To visit a link whose URL was observed, navigate to that URL here. Do not reopen to wait for loading.",
    browserOpenSchema.safeExtend(base),
    (a, signal) => exec("browser_open", a, signal),
  );
  register(
    "browser_observe",
    "Refresh the current task tab. query is one case-insensitive substring or an array matching any substring in scanned loaded text/controls; zero matches do not establish that the page has no content. Link target is the declared attribute. opened_tabs reports observed child tabs; use browser_open with the returned URL to navigate the task tab. References expire after 60s and actions/navigation. truncated means something was cut: text_truncated means the returned text excerpt was cut, and scan.text_limited means the page scan itself hit its cap.",
    browserObserveSchema.safeExtend(base),
    (a, signal) => exec("browser_observe", a, signal),
  );
  register(
    "browser_act",
    "Click, fill, press, select, hover or scroll a reference from the current task page observation. Native pointer actions already scroll and check the target. Scroll changes DOM offsets and reports actual delta; it does not dispatch wheel events. A successful click is not navigation confirmation; links may open another tab, which is not automatically adopted. For a native long press use click with hold_ms (0-10000); omitted means a normal click. Waits 2000ms by default before the follow-up observation; configure wait_after_ms for the expected UI response time. Optionally pass verify with a browser_wait condition scoped to the expected row/variant. A verification timeout preserves the input receipt; read that container before another write. Continue from the returned observation. Observation errors never justify repeating an executed action.",
    browserActSchema.safeExtend(base),
    (a, signal) => exec("browser_act", a, signal),
  );
  register(
    "browser_read",
    "Read current page text or loaded table rows, or page a saved snapshot without capturing again. Offsets count text characters or table rows. Read coverage and truncation before drawing conclusions.",
    browserReadSchema.safeExtend(base),
    (a, signal) => exec("browser_read", a, signal),
  );
  register(
    "browser_wait",
    "Wait for a selector or page text condition in the existing task tab. This is read-only; a timeout never justifies repeating an executed action.",
    browserWaitSchema.safeExtend(base),
    (a, signal) => exec("browser_wait", a, signal),
  );
  register(
    "browser_state",
    "Read the current task tab's url, title, navigation_state, revision and any open JavaScript dialog, without scanning the page. It is safe to call while browser_exec is in progress. If an open dialog blocks the page, use session_close to end the session. It does not return text or elements, and it does not create or refresh an observation, so element references from an earlier browser_observe are unaffected. When observation_id is present, its expires_in tells you how many seconds the current references remain usable.",
    browserStateSchema.safeExtend(base),
    (a, signal) => exec("browser_state", a, signal),
  );
  register(
    "browser_exec",
    'Run an async JavaScript function body for batch actions or custom extraction. Copy session_id from session_open. wait_seconds accepts 0–30 (default 15). Use await and return a JSON value. page always addresses the current task tab; a clicked link\'s new tab is not automatically adopted. Native locator actions already scroll and check their target. For native actions use page.locator({within: css,role: role,name: exactAccessibleName}) to target a control within one container (within is optional). Locator actions accept a final options object with a browser_wait condition in verify, e.g. fill(text,{verify:{selector,state:"value",value}}). Inspect executed and verification.matched before another write. CSS locators also support read and waitFor. Available: page.goto(url), page.observe(options), page.locator(css).click({hold_ms:1500})/fill(text)/press(key)/select(values)/hover()/scroll(deltaY,deltaX), page.read({selector,mode: text or tables,snapshot_id,offset,limit}), page.wait({selector,text,state,timeout_ms}), page.evaluate(functionOrExpression,arg,{timeout_ms}), and page.frameLocator(css) for a single same-origin iframe. Each page.evaluate timeout is 1–20,000ms (default 10,000); allow enough time in the outer browser_exec timeout_ms for all steps. Keep each page.evaluate result within 24,000 JSON characters: project fields, paginate, or use page.read with a snapshot. result_too_large means that evaluation ran but its result could not be returned. For outcome_unknown or result_too_large, inspect browser_state or browser_observe before continuing. IMPORTANT: window/document exist ONLY inside page.evaluate, e.g. return await page.evaluate(() => document.title). This code runs in isolated QuickJS, not in the page or Node. No setTimeout/setInterval in this outer runtime: prefer page.wait or locator.waitFor for conditions; use await page.sleep(ms) for a cancellable 0-10000 ms delay. click() is a normal native click; click({hold_ms:1500}) holds the native mouse button before release. DOM dispatchEvent is synthetic input, not a native gesture. An unsupported tool gesture does not prove the website lacks that gesture. Only JSON state persists across calls; local variables/functions do not. Await every browser call. Stable operation_id recovers without replay. After yielding use operation_status for that same operation; operation_cancel stops it. Failed code may have completed steps: inspect the page and steps_completed before continuing, never replay the whole batch blindly. Session close clears state.',
    browserExecSchema.safeExtend({ ...base, wait_seconds: wait }),
    async (a, signal) => {
      const { session_id, operation_id, wait_seconds, ...args } = a;
      const started = await control.execute(
        agentConnection,
        session_id,
        "browser_exec",
        args,
        operation_id,
        false,
        undefined,
        signal,
      );
      return control.waitOperation(agentConnection, started.operation_id, wait_seconds);
    },
  );
  register(
    "command_execute",
    "Run a user shell command. Short commands return output and exit code directly; wait_seconds defaults to 15s. Yielding does not cancel. Page retained output using next_output_offsets and operation_status, never rerun.",
    commandExecuteSchema.safeExtend({ ...base, wait_seconds: wait, output_limit_chars: outputLimit }),
    async (a, signal) => {
      const { wait_seconds, output_limit_chars, session_id, operation_id, ...args } = a;
      const started = await control.execute(
        agentConnection,
        session_id,
        "command_execute",
        args,
        operation_id,
        false,
        undefined,
        signal,
      );
      return commandOutputPage(
        await control.waitOperation(agentConnection, started.operation_id, wait_seconds),
        output_limit_chars,
      );
    },
  );
  register(
    "operation_status",
    "Wait for an existing operation or page retained stdout/stderr, without executing it again. wait_seconds accepts 0–30 (default 15). Copy next_output_offsets. Offsets count Unicode characters. Results expire after ten minutes.",
    z
      .object({
        operation_id: id,
        wait_seconds: wait,
        output_limit_chars: outputLimit,
        stdout_offset: offset,
        stderr_offset: offset,
      })
      .strict(),
    async (a) =>
      commandOutputPage(
        await control.waitOperation(agentConnection, a.operation_id, a.wait_seconds),
        a.output_limit_chars,
        a.stdout_offset,
        a.stderr_offset,
      ),
  );
  register(
    "operation_cancel",
    "Request cancellation and wait for the terminal receipt. An unknown outcome must be inspected before retrying.",
    z.object({ operation_id: id }).strict(),
    (a) => control.cancelOperation(agentConnection, a.operation_id),
  );
  register(
    "files_list",
    "List directory entries on the device. macOS and Linux expand ~/ to the device user's home (e.g. ~/Downloads). Android uses /workspace for its granted directory.",
    filesListSchema.safeExtend(base),
    (a, signal) => exec("files_list", a, signal),
  );
  register(
    "file_read",
    "Read a UTF-8 file, bounded to one MiB.",
    fileReadSchema.safeExtend(base),
    (a, signal) => exec("file_read", a, signal),
  );
  register(
    "file_write",
    "Write a UTF-8 file. Content is bounded to one MiB.",
    fileWriteSchema.safeExtend(base),
    (a, signal) => exec("file_write", a, signal),
  );
  return server;
}
