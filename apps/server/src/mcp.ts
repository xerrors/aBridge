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
    if (Array.isArray(copy.result.images)) {
      for (const image of copy.result.images) if (object(image)) extract(image);
    }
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

export const browserExecDescription = [
  'help() lists calls. Example: help("page.read"). Run JavaScript through the browser SDK on the task tab. Return a result with return await page.info().',
  "QuickJS globalThis survives calls and navigation. Save original rows with globalThis.raw = sdk.keep(rows). DOM and fetch run inside page.evaluate(fn, arg). Pass data as one JSON argument.",
  "Wait with await page.wait({selector:'#ready'}). For a delay use await page.sleep(ms) (0–10000), since QuickJS has no setTimeout.",
  "timeout_ms is the execution budget (default 20000, max 120000). Page evaluation inherits the remaining time and can set a shorter timeout.",
  "wait_seconds limits this wait only. Use operation_status for pending work. Check failed_step or last_completed_step and inspect the page before repeating input.",
].join(" ");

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
    "Navigate the main task tab and return a preview with usable refs. Use element.region and regions to distinguish similar controls. For more, use browser_observe. Wait for late content with browser_wait.",
    browserOpenSchema.safeExtend(base),
    (a, signal) => exec("browser_open", a, signal),
  );
  register(
    "browser_observe",
    "Get a fresh snapshot of text, regions and controls in the current tab or selector. query matches any supplied substring. Follow element.region through regions[].parent for context. If next_element_offset is present, pass it as element_offset with the same selector and query. Refs expire after 60s or action/navigation. text_truncated covers the excerpt, scan.text_limited the scan. Access opened_tabs via browser.page(id).",
    browserObserveSchema.safeExtend(base),
    (a, signal) => exec("browser_observe", a, signal),
  );
  register(
    "browser_act",
    'Act on a current element_ref. Always use the latest observation_id and refs. Changes omit body text and may show only some controls. Before submitting check task-relevant fields. value="" means blank, omitted value is unknown. Use browser_read mode=fields or browser_observe as needed. input_dispatched and form.event report delivery and validation. Confirm a saved result outside the draft. observe_after=false skips the preview.',
    browserActSchema.safeExtend(base),
    (a, signal) => exec("browser_act", a, signal),
  );
  register(
    "browser_read",
    "Read text or loaded table rows within selector. Continue text or tables with snapshot_id and offset=next_offset. mode=fields reads live form values within a unique selector and preserves observation refs. Check coverage and truncated.",
    browserReadSchema.safeExtend(base),
    (a, signal) => exec("browser_read", a, signal),
  );
  register(
    "browser_wait",
    "Requires selector or text. With both, text must match inside that element. timeout_ms limits the wait. For a fixed delay use browser_exec with await page.sleep(ms) (0–10000).",
    browserWaitSchema.safeExtend(base),
    (a, signal) => exec("browser_wait", a, signal),
  );
  register(
    "browser_state",
    "Read URL, title, navigation state, revision, dialog and remaining ref lifetime. Safe during browser_exec. Preserves current refs.",
    browserStateSchema.safeExtend(base),
    (a, signal) => exec("browser_state", a, signal),
  );
  register(
    "browser_exec",
    browserExecDescription,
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
    async (a) => {
      const { tool, receipt } = await control.waitOperationWithTool(
        agentConnection,
        a.operation_id,
        a.wait_seconds,
      );
      return tool.startsWith("browser_")
        ? receipt
        : commandOutputPage(receipt, a.output_limit_chars, a.stdout_offset, a.stderr_offset);
    },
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
