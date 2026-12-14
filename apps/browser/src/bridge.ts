import {
  TaskTabs,
  readBudget,
  missingTaskTab,
  diagnostic,
  uncertainOutcome,
  webURL,
  type TaskTab,
  type ObservedTarget,
  type CdpResults,
} from "./task-tabs.js";
import { waitForNavigationContent } from "./navigation-preview.js";
import {
  composedMembership,
  describeLocatorMatches,
  capturePointerTargets,
  pointerTargetDetails,
  scrollElement,
  DOCUMENT_INPUT_ACTIONS,
  hitsInputTarget,
  pointerStillHits,
  validateInput,
  validateSelect,
  prepareInput,
  prepareFill,
  selectValues,
  captureContent,
  captureFields,
  capturePageEvidence,
  observedSelector,
  resolveReadScope,
  checkCondition,
} from "./page-tools.js";
// Direct tools and the SDK share the same task pages and debugger connections.
import {
  OBSERVATION_SECONDS,
  MAX_IMAGE_BYTES,
  OPERATION_JOURNAL_LIMIT,
  BROWSER_MAX_ELEMENTS,
  BROWSER_EVALUATE_DEFAULT_MS,
  BROWSER_EVALUATE_RESULT_BYTES,
  BROWSER_EXEC_VALUE_PREVIEW_CHARS,
  BROWSER_EXEC_MAX_MS,
  browserActSchema,
  browserObserveSchema,
  browserReadSchema,
  browserWaitSchema,
  browserEvaluateSchema,
  browserCountSchema,
  browserLocateActSchema,
  browserOpenSchema,
  browserNavigateSchema,
  browserApiSchema,
  browserNewPageSchema,
  browserScreenshotSchema,
  browserStateSchema,
  operationErrorSchema,
  referenceId,
  type OperationError,
  type BrowserStepFailure,
  type DeviceToolArguments,
  type BrowserElement,
  type BrowserObservation,
  type BrowserRegion,
} from "@abridge/protocol";
import { z } from "zod";
import { submitForm, watchForm } from "./form-feedback.js";
import { isEmptyFormField, requiresValueMask, scopedAX } from "./accessibility.js";
import { captureReferenceGuard } from "./reference-guard.js";
import {
  collectSemantic,
  createSemanticBaseline,
  matchesSemantic,
  selectSemantic,
  type SemanticCandidate,
} from "./semantic.js";
import { keyPayload, pressKey, sendInput } from "./native-input.js";
import { fail, errorDetails } from "./types.js";
// Page functions are serialized without module scope. Pass the shared hit test explicitly.
const validateInputDeclaration = `function(action){return (${validateInput.toString()}).call(this,action,(${hitsInputTarget.toString()}),${JSON.stringify(DOCUMENT_INPUT_ACTIONS)})}`;
const prepareInputDeclaration = `function(action,key){
  const point=(${prepareInput.toString()}).call(this,action,(${hitsInputTarget.toString()}));
  if ((action==="click" || action==="press") && (${submitForm.toString()}).call(this,action,key)) point.form=true;
  return point;
}`;
type PointerTarget = NonNullable<ReturnType<typeof pointerTargetDetails>>;
function pointerTarget(value: unknown): PointerTarget | undefined {
  if (
    !value ||
    typeof value !== "object" ||
    !("name" in value) ||
    typeof value.name !== "string" ||
    !("bounds" in value)
  )
    return;
  if (!value.bounds || typeof value.bounds !== "object") return;
  const bounds = value.bounds as Record<string, unknown>;
  const { x, y, width, height } = bounds;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    ![x, y, width, height].every(Number.isFinite) ||
    x < 0 ||
    y < 0 ||
    width < 2 ||
    height < 2 ||
    [x, y, width, height].some((n) => n > 1e6)
  )
    return;
  return { name: value.name.slice(0, 240), bounds: { x, y, width, height } };
}
interface BridgeParams extends Record<string, unknown> {
  url?: unknown;
  screenshot?: unknown;
  observe_after?: unknown;
  query?: unknown;
  observation_id?: unknown;
  action?: unknown;
}
type InputAction = DeviceToolArguments<"browser_locate_act">["action"];
interface InputTarget extends ObservedTarget {
  revision: number;
  url: string;
}
type FollowUpOptions = Pick<
  DeviceToolArguments<"browser_act">,
  "observe_after" | "screenshot" | "wait_after_ms" | "verify"
>;
interface Result {
  [key: string]: unknown;
  observation_id?: string;
  navigation_state?: string;
  observation_error?: OperationError;
  observation?: Result;
  elements?: BrowserElement[];
}
interface DispatchRequest {
  id?: string;
  method?: string;
  session_id?: string;
  params?: BridgeParams;
  allowLargeEvaluationReceipt?: boolean;
  receivedAt?: number;
  isCancelled?: () => boolean;
  onExecutionStart?: () => void;
}
export interface DispatchResponse {
  id?: string;
  status: "executed" | BrowserStepFailure["status"];
  result?: Result;
  error?: OperationError;
}

const MAX_ELEMENTS = BROWSER_MAX_ELEMENTS,
  MAX_PAGE_SCAN = 120000,
  MAX_SCREENSHOT = MAX_IMAGE_BYTES;
// Navigation and input return a preview. An explicit observe gets the larger budget.
const observationLimits = { jsonChars: 7000, textChars: 4000, mainScope: false, view: "snapshot" as const };
const previewLimits = { jsonChars: 3200, textChars: 1400, mainScope: false, view: "preview" as const };
const navigationPreviewLimits = { ...previewLimits, mainScope: true };
type ObservationOptions = {
  afterScroll?: boolean;
  limits: typeof observationLimits | typeof previewLimits;
  targetBackendNodeId?: number;
  isCancelled?: () => boolean;
};
type FollowUpObservation = {
  deadline: number;
  limits?: typeof previewLimits;
  beforeObserve?: () => Promise<void>;
  targetBackendNodeId?: number;
  isCancelled?: () => boolean;
};
const LINK_CONCURRENCY = 4;
const MAX_OBSERVATION_BASELINES = 16;
const READ_RETRY_MILLISECONDS = 2000,
  MAX_READ_RETRIES = 2;
function readScopeExpression(selector: string) {
  return `(${resolveReadScope.toString()})(${JSON.stringify(selector)},(${observedSelector.toString()}))`;
}
function checkReadScope(value: unknown) {
  if (value === "invalid_selector") throw fail("invalid_selector", "需要有效的 CSS 选择器");
  if (value === 0) throw fail("target_missing", "找不到指定的容器");
  if (typeof value === "string") throw fail("target_not_unique", value);
}
function parseArguments<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw fail(
      issue?.path[0] === "action" ? "invalid_action" : "invalid_params",
      issue?.message ?? "参数无效",
    );
  }
  return parsed.data;
}
function excerpt(text: string, terms: string[], limit: number) {
  if (!terms.length) return { text: text.slice(0, limit), truncated: text.length > limit };
  const lower = text.toLowerCase(),
    snippets: string[] = [];
  let from = 0,
    lastEnd = 0;
  while (snippets.length < 12) {
    const hits = terms
      .map((term) => ({ index: lower.indexOf(term, from), length: term.length }))
      .filter((hit) => hit.index >= 0)
      .sort((a, b) => a.index - b.index);
    const hit = hits[0];
    if (!hit) break;
    const start = Math.max(lastEnd, hit.index - 160),
      end = Math.min(text.length, hit.index + hit.length + 320);
    if (start < end) snippets.push(text.slice(start, end));
    lastEnd = end;
    from = end;
  }
  const selected = snippets.join("\n…\n");
  return {
    text: selected.slice(0, limit),
    truncated: selected.length > limit || terms.some((term) => lower.indexOf(term, from) >= 0),
  };
}
// Use encoded lengths: one character in a DOM label can occupy six JSON characters.
function fitObservationPreviews(result: Result & BrowserObservation, budget: number, item?: BrowserElement) {
  if (JSON.stringify(result).length <= budget) return;
  result.truncated = true;
  let excess = JSON.stringify(result).length - budget;
  function shorten(value: string) {
    if (excess <= 0) return value;
    const original = JSON.stringify(value).length;
    const target = original - excess;
    let low = 0,
      high = value.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (JSON.stringify(value.slice(0, mid)).length <= target) low = mid;
      else high = mid - 1;
    }
    const preview = value.slice(0, low);
    excess -= original - JSON.stringify(preview).length;
    return preview;
  }
  if (typeof result.text === "string") {
    const preview = shorten(result.text);
    if (preview.length < result.text.length) result.text_truncated = true;
    result.text = preview;
  }
  if (item) {
    for (const key of ["value", "description", "input_type", "target", "name"] as const) {
      const value = item[key];
      if (typeof value === "string") {
        const preview = shorten(value);
        if (key === "value" && value && !preview) delete item.value;
        else item[key] = preview;
      }
    }
  }
  for (const region of result.regions ?? []) region.name = shorten(region.name);
  for (const key of ["title", "page_summary", "url_preview"]) {
    const value = result[key];
    if (typeof value === "string") result[key] = shorten(value);
  }
  if (excess > 0 && typeof result.url === "string") {
    result.url_preview = result.url;
    delete result.url;
    result.url_truncated = true;
    excess = JSON.stringify(result).length - budget;
    result.url_preview = shorten(result.url_preview as string);
  }
}
// Serialized into the task's main document to resolve the frame boundary once.
function resolveFrameElement(selector: string) {
  let matches: NodeListOf<Element>;
  try {
    matches = document.querySelectorAll(selector);
  } catch (error) {
    if (error instanceof DOMException && error.name === "SyntaxError") return "invalid_selector";
    throw error;
  }
  if (matches.length !== 1) return matches.length;
  const frame = matches[0];
  return frame instanceof HTMLIFrameElement && frame.contentDocument ? frame : "unsupported_frame";
}
function appendOpenedTabs(result: Result, tabs: NonNullable<TaskTab["openedTabs"]>) {
  // Keep the IDs and mark omitted URLs explicitly. Never expose a partial navigation target.
  const entries: typeof tabs = tabs.map((tab) => ({
    id: tab.id,
    tab_id: tab.tab_id,
    ...(tab.url || tab.url_omitted ? { url_omitted: true } : {}),
  }));
  result.opened_tabs = entries;
  let remaining =
    observationLimits.jsonChars -
    JSON.stringify(result, (key, value) => (key === "image_base64" ? undefined : value)).length;
  for (const [index, tab] of tabs.entries()) {
    const cost = JSON.stringify(tab).length - JSON.stringify(entries[index]).length;
    if (cost <= remaining) {
      entries[index] = { ...tab };
      remaining -= cost;
    }
  }
}
function pageException(value: unknown, fallback: string) {
  if (!value || typeof value !== "object") return fallback;
  const details = value as { text?: unknown; exception?: { description?: unknown; value?: unknown } };
  const message = details.exception?.description ?? details.exception?.value ?? details.text;
  return typeof message === "string" ? message.slice(0, 2000) : fallback;
}
export class BrowserBridge {
  readonly tabs: TaskTabs;
  private readonly seen = new Set<string>();
  readonly now: () => number;
  constructor(
    readonly chrome: typeof globalThis.chrome,
    {
      now = () => Date.now(),
      navigationTimeout = 15000,
      ownedTabs = [],
    }: { now?: () => number; navigationTimeout?: number; ownedTabs?: readonly number[] } = {},
  ) {
    this.now = now;
    this.tabs = new TaskTabs(chrome, { navigationTimeout, ownedTabs });
  }
  get sessionIds(): IterableIterator<string> {
    return new Set([...this.tabs.tasks.values()].map((page) => page.sessionId)).values();
  }
  get sessionCount(): number {
    return [...this.sessionIds].length;
  }
  resetRequests(): void {
    this.seen.clear();
  }
  close(id: string): Promise<void> {
    return this.tabs.close(id);
  }
  cancel(sessionId: string, operationId: string): Promise<void> {
    // The device may still be saving the receipt. A newer action takes ownership;
    // metadata reads and activity in a sibling tab never redirect cancellation.
    const page = this.tabs.pages(sessionId).find((page) => page.lastOperationId === operationId);
    return page ? this.tabs.close(page.id, page) : Promise.resolve();
  }
  stop(): Promise<void> {
    return this.tabs.stop();
  }
  dispose(): Promise<void> {
    return this.tabs.dispose();
  }
  async dispatch(request: DispatchRequest): Promise<DispatchResponse> {
    const { id, session_id: sessionId } = request || {};
    let { method, params = {} } = request || {};
    try {
      if (typeof id !== "string" || !id || this.seen.has(id))
        throw fail("duplicate_request", "请求标识缺失或已经处理；不会重放");
      this.seen.add(id);
      // A transport lifetime is bounded by the native connection. Reject excess IDs, never evict and replay.
      if (this.seen.size > OPERATION_JOURNAL_LIMIT)
        throw fail("request_limit", "连接请求数量达到上限，请重新连接");
      if (
        ![
          "api",
          "open",
          "observe",
          "state",
          "act",
          "read",
          "wait",
          "evaluate",
          "locate_act",
          "close",
          "stop",
        ].includes(method || "")
      )
        throw fail("unsupported_method", "不支持的浏览器方法");
      if (method === "stop") {
        await this.stop();
        return { id, status: "executed", result: { closed: true } };
      }
      if (typeof sessionId !== "string" || !sessionId || sessionId.includes("\0") || sessionId.length > 256)
        throw fail("invalid_session", "缺少有效任务会话");
      if (method === "close") {
        await this.close(sessionId);
        return { id, status: "executed", result: { closed: true } };
      }
      const onStart = (page: TaskTab) => {
        page.lastOperationId = id;
        request.onExecutionStart?.();
      };
      const api = method === "api" ? parseArguments(browserApiSchema, params) : undefined;
      if (api) {
        method = api.method;
        params = api.params;
        if (method === "pages" || method === "new_page" || method === "reset") {
          if (api.page_id !== undefined) throw fail("invalid_params", "此操作属于整个会话，不接受页面标识");
          if (method === "new_page") {
            const { url } = parseArguments(browserNewPageSchema, params);
            return {
              id,
              status: "executed",
              result: await this.tabs.newPage(sessionId, url, request.isCancelled, onStart),
            };
          }
          parseArguments(browserStateSchema, params);
          request.onExecutionStart?.();
          if (method === "reset")
            return { id, status: "executed", result: await this.tabs.cdp.reset(sessionId) };
          const pages = await Promise.all(
            this.tabs.pages(sessionId).map(async (page) => {
              const meta = await this.tabs.pageState(page);
              return {
                id: page.pageId,
                main: page.id === sessionId,
                ...(page.openerId ? { opener_id: page.openerId } : {}),
                ...meta,
              };
            }),
          );
          return {
            id,
            status: "executed",
            result: { pages, subscriptions: this.tabs.cdp.subscriptions(sessionId) },
          };
        }
      }
      const session = this.tabs.page(sessionId, api?.page_id);
      if (method === "close") {
        if (!session) throw missingTaskTab();
        parseArguments(browserStateSchema, params);
        request.onExecutionStart?.();
        await this.tabs.close(session.id, session);
        return { id, status: "executed", result: { closed: true } };
      }
      // An open dialog blocks the renderer, so an operation already in flight can hang forever.
      // Reading state is the only escape hatch, so it must stay reachable while `busy` is set.
      if (method === "state" || method === "info") {
        if (!session) throw missingTaskTab();
        request.onExecutionStart?.();
        const result = await this.state(session, params);
        if (api) result.id = session.pageId;
        return { id, status: "executed", result };
      }
      // A dialog must not prevent reading the event that announced it.
      if (method === "events") {
        if (!session) throw missingTaskTab();
        request.onExecutionStart?.();
        return {
          id,
          status: "executed",
          result: await this.tabs.cdp.run(sessionId, session, method, params),
        };
      }
      // Every remaining method is CDP-backed and would block on the dialog. Refuse up front.
      if (session?.dialog)
        throw Object.assign(
          fail(
            "dialog_open",
            "页面有未处理的 JavaScript 对话框。可关闭此任务页，或用 session_close 结束会话",
          ),
          { recovery: { action: "session_close" as const, task_tab: "open" as const } },
        );
      if (session?.busy) throw fail("session_busy", "同一会话操作仍在进行");
      if (method === "open") {
        return {
          id,
          status: "executed",
          result: await this.open(session?.id ?? sessionId, params, request.isCancelled, onStart, !!api),
        };
      }
      if (!session) throw missingTaskTab();
      onStart(session);
      session.busy = true;
      try {
        let result: Result;
        switch (method) {
          case "observe":
            result = await this.observe(session, params, undefined, {
              limits: observationLimits,
              isCancelled: request.isCancelled,
            });
            break;
          case "read":
            result = await this.read(session, params);
            break;
          case "wait":
            result = await this.wait(session, params);
            break;
          case "evaluate":
            result = await this.evaluate(
              session,
              params,
              request.receivedAt,
              request.allowLargeEvaluationReceipt,
            );
            break;
          case "count":
            result = await this.count(session, params);
            break;
          case "locate_act":
            result = await this.locateAct(session, params);
            break;
          case "act":
            result = await this.act(session, params, request.isCancelled);
            break;
          case "screenshot":
            result = await this.screenshot(session, params);
            break;
          case "cdp":
          case "subscribe":
          case "unsubscribe":
            await this.tabs.valid(session);
            await this.tabs.attach(session);
            result = await this.tabs.cdp.run(sessionId, session, method, params);
            break;
          case "mouse":
          case "keyboard":
            await this.tabs.valid(session);
            await this.tabs.attach(session);
            result = await sendInput(this.tabs.command.bind(this.tabs), session, method, params);
            break;
          default:
            throw fail("unsupported_method", "不支持的浏览器方法");
        }
        if (
          ["observe", "act", "locate_act", "mouse", "keyboard"].includes(method) &&
          session.openedTabs?.length
        )
          appendOpenedTabs(result, session.openedTabs);
        return { id, status: "executed", result };
      } finally {
        session.busy = false;
      }
    } catch (caught) {
      const error = errorDetails(caught);
      const page = (error as { page?: OperationError["page"] }).page;
      return {
        id,
        status:
          error.status ??
          (error.code === "outcome_unknown"
            ? "outcome_unknown"
            : [
                  "invalid_params",
                  "invalid_url",
                  "invalid_session",
                  "session_closed",
                  "task_tab_missing",
                  "page_closed",
                  "session_busy",
                  "stale_observation",
                  "invalid_action",
                  "dialog_open",
                  "duplicate_request",
                  "request_limit",
                  "unsupported_method",
                  "unsupported_frame",
                  "cleanup_failed",
                  "target_missing",
                  "invalid_selector",
                  "target_not_unique",
                ].includes(error.code || "")
              ? "refused"
              : "failed"),
        error: {
          ...diagnostic(error),
          ...(error.input_dispatched !== undefined ? { input_dispatched: error.input_dispatched } : {}),
          ...(operationErrorSchema.shape.cause.safeParse(error.cause).success && error.cause
            ? { cause: operationErrorSchema.shape.cause.parse(error.cause) }
            : {}),
          ...(error.cleanup_error ? { cleanup_error: error.cleanup_error } : {}),
          ...(error.recovery ? { recovery: error.recovery } : {}),
          ...(page ? { page } : {}),
        },
      };
    }
  }
  async open(
    id: string,
    input: BridgeParams,
    isCancelled: () => boolean = () => false,
    onExecutionStart: (page: TaskTab) => void = () => {},
    sdk = false,
  ): Promise<Result> {
    const params = sdk
      ? { observe_after: false, ...parseArguments(browserNavigateSchema, input) }
      : parseArguments(browserOpenSchema, input);
    const url = webURL(params.url);
    return this.tabs.open(id, url, isCancelled, onExecutionStart, async (session, isCancelled) => {
      try {
        const deadline = performance.now() + this.tabs.navigationTimeout;
        const tab = await this.tabs.waitReady(session);
        const documentURL = tab.url;
        const beforeObserve =
          !sdk && typeof documentURL === "string"
            ? async () => {
                await this.tabs.attach(session, deadline);
                // Settling supplements an observation. Keep the navigation receipt if it fails.
                await waitForNavigationContent(
                  this.tabs,
                  session,
                  documentURL,
                  deadline,
                  isCancelled,
                  (ms, until) => this.waitOnTaskPage(session, ms, until),
                ).catch(() => {});
              }
            : undefined;
        const result = await this.afterObservation(
          session,
          params,
          {
            executed: true,
            ...(sdk ? { id: session.pageId } : {}),
            url: tab.url,
            title: tab.title || "",
            tab_id: tab.id,
            navigation_state: "ready",
          },
          { deadline, limits: sdk ? previewLimits : navigationPreviewLimits, beforeObserve, isCancelled },
        );
        if (isCancelled()) {
          const interrupted = await this.tabs.uncertainFailure(
            session,
            fail("operation_cancelled", "导航已完成，后观察期间任务已取消；不要重放"),
          );
          result.observation_error = {
            ...(result.observation_error ?? { code: "operation_cancelled", message: interrupted.message }),
            ...(interrupted.cleanup_error ? { cleanup_error: interrupted.cleanup_error } : {}),
            recovery: interrupted.recovery,
          };
        }
        return result;
      } catch (caught) {
        const error = errorDetails(caught);
        if (error.code === "navigation_pending" && !isCancelled()) {
          const result = await this.loading(session, url);
          if (sdk) result.id = session.pageId;
          if (!isCancelled()) return result;
        }
        throw await this.tabs.uncertainFailure(session, error, error.code === "invalid_url");
      }
    });
  }
  async loading(session: TaskTab, requestedURL?: string): Promise<Result> {
    if (this.tabs.tasks.get(session.id) !== session) throw fail("session_closed", "任务已结束");
    const tab = await this.chrome.tabs.get(session.tabId!);
    if (this.tabs.tasks.get(session.id) !== session) throw fail("session_closed", "任务已结束");
    return {
      navigation_state: "loading",
      url: tab.url,
      tab_id: tab.id,
      pending_url: tab.pendingUrl || requestedURL || null,
      observation_error: {
        code: "navigation_pending",
        message: "页面仍在加载；继续 browser_observe 检查同一任务页，不要重新打开",
      },
    };
  }
  async afterObservation(
    session: TaskTab,
    params: BridgeParams,
    result: Result,
    {
      deadline,
      limits = previewLimits,
      beforeObserve,
      targetBackendNodeId,
      isCancelled,
    }: FollowUpObservation,
  ): Promise<Result> {
    if (params.observe_after === false) {
      delete session.observationBaseline;
      return result;
    }
    try {
      await beforeObserve?.();
      if (isCancelled?.()) throw fail("operation_cancelled", "后续观察已取消；不要重复动作");
      const observed = await this.stableObservation(
        session,
        { screenshot: params.screenshot === true },
        deadline,
        { limits, targetBackendNodeId, isCancelled, afterScroll: !!result.scroll },
      );
      if (observed.observation_id) result.observation = observed;
      else {
        result.navigation_state = observed.navigation_state;
        result.observation_error = observed.observation_error;
      }
    } catch (caught) {
      const error = errorDetails(caught);
      session.observation = null;
      delete session.observationBaseline;
      result.observation_error = {
        code: error.code || "browser_error",
        message: error.message?.includes("不要重复动作")
          ? error.message
          : `${error.message || "后续观察失败"}；只重新观察，不要重复动作`,
      };
      if (error.code === "navigation_pending") result.navigation_state = "loading";
    }
    return result;
  }
  private async waitOnTaskPage(session: TaskTab, milliseconds: number, deadline: number): Promise<void> {
    if (milliseconds === 0) return;
    if (this.tabs.tasks.get(session.id) !== session) throw fail("session_closed", "任务已结束");
    if (!session.attached) throw fail("debugger_detached", "动作已执行，调试连接已断开；请重新观察");
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw fail("observation_timeout", "后续观察等待已超时；不要重复动作");
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (session.waitCancel === cancel) session.waitCancel = null;
        if (error) reject(error);
        else resolve();
      };
      const cancel = () => finish(fail("session_closed", "动作已执行；等待期间任务或调试连接已结束"));
      const timer = setTimeout(
        () =>
          finish(
            milliseconds >= remaining
              ? fail("observation_timeout", "后续观察等待已超时；不要重复动作")
              : undefined,
          ),
        Math.min(milliseconds, remaining),
      );
      session.waitCancel = cancel;
    });
  }
  async stableObservation(
    session: TaskTab,
    params: BridgeParams,
    deadline: number,
    options: ObservationOptions,
  ): Promise<Result> {
    let retryDeadline: number | undefined;
    for (let attempt = 0; attempt <= MAX_READ_RETRIES; attempt++) {
      try {
        if (attempt) await this.tabs.waitReady(session, retryDeadline! - performance.now());
        return await this.observe(session, params, attempt ? retryDeadline! : deadline, options);
      } catch (caught) {
        const error = errorDetails(caught);
        if (error.code !== "stale_observation" || attempt === MAX_READ_RETRIES || !session.attached)
          throw error;
        retryDeadline ??= Math.min(deadline, performance.now() + READ_RETRY_MILLISECONDS);
        if (performance.now() >= retryDeadline) throw error;
      }
    }
    throw fail("observation_failed", "无法稳定读取页面");
  }
  /** Pin one DOM node so a rerender cannot silently switch the scope midway through an observation. */
  private async withElement<T>(
    session: TaskTab,
    selector: string,
    deadline: number,
    run: (objectId: string) => Promise<T>,
  ): Promise<T> {
    const objectGroup = "abridge-scope-" + referenceId("obs");
    try {
      const scope = await this.tabs.command(
        session,
        "Runtime.evaluate",
        {
          expression: readScopeExpression(selector),
          returnByValue: false,
          objectGroup,
        },
        deadline,
      );
      checkReadScope(scope.result?.value);
      if (scope.exceptionDetails || !scope.result?.objectId)
        throw fail("locator_failed", "无法获取指定的容器");
      return await run(scope.result.objectId);
    } finally {
      await this.tabs
        .command(session, "Runtime.releaseObjectGroup", { objectGroup }, performance.now() + 500)
        .catch(() => {});
    }
  }
  async observe(
    session: TaskTab,
    input: BridgeParams,
    deadline = performance.now() + this.tabs.navigationTimeout,
    options: ObservationOptions = { limits: observationLimits },
  ): Promise<Result> {
    const params = parseArguments(browserObserveSchema, input);
    session.observation = null;
    try {
      const initial = await readBudget(() => this.chrome.tabs.get(session.tabId!), deadline).catch(
        (caught: unknown) => {
          if (errorDetails(caught).code === "observation_timeout") throw caught;
          throw missingTaskTab();
        },
      );
      if (initial.status === "loading" || initial.pendingUrl) {
        delete session.observationBaseline;
        try {
          await this.tabs.waitReady(session, deadline - performance.now());
        } catch (caught) {
          if (errorDetails(caught).code === "navigation_pending") return this.loading(session);
          throw caught;
        }
      }
      const tab = await this.tabs.valid(session, deadline);
      const previous = session.observationBaseline;
      if (previous && (previous.url !== tab.url || previous.expires <= this.now()))
        delete session.observationBaseline;
      const document = { url: tab.url, title: tab.title };
      if (!session.attached) await this.tabs.attach(session, deadline);
      const revision = session.revision;
      const collect = (scope?: string) =>
        this.collectObservation(session, params, document, revision, deadline, options, scope);
      const observed = await (params.selector
        ? this.withElement(session, params.selector, deadline, collect)
        : collect());
      if (options.isCancelled?.()) throw fail("operation_cancelled", "观察已取消；请重新观察");
      return observed;
    } catch (caught) {
      session.observation = null;
      delete session.observationBaseline;
      throw caught;
    }
  }
  private async collectObservation(
    session: TaskTab,
    params: z.output<typeof browserObserveSchema>,
    tab: Pick<chrome.tabs.Tab, "url" | "title">,
    revision: number,
    deadline: number,
    { limits, isCancelled, targetBackendNodeId, afterScroll }: ObservationOptions,
    scope?: string,
  ): Promise<Result> {
    const query = params.query;
    const elementOffset = params.element_offset ?? 0;
    const terms = [
      ...new Set(
        (query === undefined ? [] : typeof query === "string" ? [query] : query).map((term) =>
          term.toLowerCase(),
        ),
      ),
    ];
    const scoped = scope ? await scopedAX(this.tabs, session, scope, deadline) : undefined;
    const nodes =
      scoped?.nodes ??
      (await this.tabs.command(session, "Accessibility.getFullAXTree", {}, deadline)).nodes ??
      [];
    // Visible page text supplies context once. AX labels alone repeat every
    // StaticText/InlineTextBox and may exhaust the limit before real controls.
    // One serializable read covers visible text and the optional structural note. No second CDP call.
    const readPage = capturePageEvidence.toString();
    const locate = observedSelector.toString();
    const suggestMainScope = limits.mainScope && !terms.length;
    const visible = scope
      ? await this.tabs.command(
          session,
          "Runtime.callFunctionOn",
          {
            objectId: scope,
            returnByValue: true,
            functionDeclaration: `function(){const evidence=(${readPage}).call(this,${MAX_PAGE_SCAN},(${locate}));return evidence && {...evidence,guard_scope:(${captureReferenceGuard.toString()}).call(this)!==null}}`,
          },
          deadline,
        )
      : await this.tabs.command(
          session,
          "Runtime.evaluate",
          {
            expression: `(${readPage})(${MAX_PAGE_SCAN},(${locate}),${suggestMainScope})`,
            returnByValue: true,
          },
          deadline,
        );
    const page = visible.result?.value as
      | {
          text?: unknown;
          truncated?: boolean;
          base_uri?: string;
          hint?: unknown;
          document_http_error?: { url: string; status: number };
          main_selector?: unknown;
          masked_fields?: boolean;
          guard_scope?: boolean;
        }
      | undefined;
    if (visible.exceptionDetails || !page || typeof page.text !== "string")
      throw fail("observation_failed", "无法读取页面可见内容，请重新观察");
    const maskValues =
      page.masked_fields === true || (await requiresValueMask(this.tabs, session, nodes, deadline));
    const semanticPage = collectSemantic(nodes, { maskValues });
    const seenNodes = new Set(semanticPage.candidates.map((candidate) => candidate.backendNodeId));
    const textLimited = page.truncated === true || page.text.length > MAX_PAGE_SCAN;
    let pointerLimited = false;
    const viewport = new Set<number>();
    const pointerGroup = `abridge-pointer-${referenceId("obs")}`;
    // Keep real DOM handles throughout discovery: coordinate re-hit-testing could silently
    // bind an old screenshot target to an unrelated replacement in a dynamic document.
    try {
      const discovery = scope
        ? await this.tabs.command(
            session,
            "Runtime.callFunctionOn",
            {
              objectId: scope,
              functionDeclaration: `function(){return (${capturePointerTargets.toString()})(this)}`,
              returnByValue: false,
              objectGroup: pointerGroup,
            },
            deadline,
          )
        : await this.tabs.command(
            session,
            "Runtime.evaluate",
            {
              expression: `(${capturePointerTargets.toString()})(undefined,${!!afterScroll})`,
              returnByValue: false,
              objectGroup: pointerGroup,
            },
            deadline,
          );
      if (discovery.exceptionDetails) pointerLimited = true;
      if (discovery.result?.objectId) {
        const root = await this.tabs.command(
          session,
          "Runtime.getProperties",
          { objectId: discovery.result.objectId, ownProperties: true },
          deadline,
        );
        if (root.result?.find((p) => p.name === "truncated")?.value?.value === true) pointerLimited = true;
        const visibleId = root.result?.find((p) => p.name === "visible")?.value?.objectId;
        if (afterScroll && visibleId) {
          const visible = await this.tabs.command(
            session,
            "Runtime.getProperties",
            { objectId: visibleId, ownProperties: true },
            deadline,
          );
          const handles =
            visible.result?.filter((p) => /^\d+$/.test(p.name) && p.value?.objectId).slice(0, 12) ?? [];
          await Promise.all(
            handles.map(async (p) => {
              const { node } = await this.tabs.command(
                session,
                "DOM.describeNode",
                { objectId: p.value!.objectId, depth: 0 },
                deadline,
              );
              if (node?.backendNodeId) viewport.add(node.backendNodeId);
            }),
          );
        }
        const arrayId = root.result?.find((p) => p.name === "targets")?.value?.objectId;
        if (arrayId) {
          const array = await this.tabs.command(
            session,
            "Runtime.getProperties",
            { objectId: arrayId, ownProperties: true },
            deadline,
          );
          const elements = (array.result || []).filter((p) => /^\d+$/.test(p.name) && p.value?.objectId);
          if (elements.length > 16) pointerLimited = true;
          const icons: SemanticCandidate[] = [];
          for (const property of elements.slice(0, 16)) {
            const objectId = property.value!.objectId!;
            const details = await this.tabs.command(
              session,
              "Runtime.callFunctionOn",
              { objectId, functionDeclaration: pointerTargetDetails.toString(), returnByValue: true },
              deadline,
            );
            const target = pointerTarget(details.result?.value);
            if (!target) continue;
            const { node } = await this.tabs.command(
              session,
              "DOM.describeNode",
              { objectId, depth: 0 },
              deadline,
            );
            if (!node?.backendNodeId || seenNodes.has(node.backendNodeId)) continue;
            seenNodes.add(node.backendNodeId);
            icons.push({
              backendNodeId: node.backendNodeId,
              item: { element_ref: "", role: "visualtarget", name: target.name, bounds: target.bounds },
            });
          }
          // Include visible icons before long text lists consume the snapshot budget.
          // Merge once before filtering and pagination so offsets stay stable.
          if (icons.length) {
            const items = semanticPage.candidates;
            const text = items.findIndex(({ item }) => item.role === "statictext");
            items.splice(text < 0 ? items.length : text, 0, ...icons);
          }
        }
      }
    } finally {
      await this.tabs
        .command(session, "Runtime.releaseObjectGroup", {
          objectGroup: pointerGroup,
        })
        .catch(() => {});
    }
    const wholePage = !scope && query === undefined && params.element_offset === undefined;
    const axLimited = scoped ? scoped.limited : !nodes.length || !semanticPage.comparable;
    const currentBaseline =
      wholePage && !axLimited && !pointerLimited && !textLimited && !maskValues
        ? createSemanticBaseline(semanticPage, {
            text: typeof page.hint === "string" ? page.text + "\n" + page.hint : page.text,
            title: tab.title,
          })
        : undefined;
    const previous = session.observationBaseline;
    const selection = selectSemantic(semanticPage, {
      view: limits.view,
      current: currentBaseline,
      viewport: afterScroll ? viewport : undefined,
      baseline:
        previous &&
        previous.revision === revision &&
        previous.url === tab.url &&
        previous.expires > this.now()
          ? previous.state
          : undefined,
      targetBackendNodeId,
    });
    const matching = semanticPage.candidates.filter((candidate) => matchesSemantic(candidate, terms));
    const selectable = selection.view === "snapshot" ? matching.slice(elementOffset) : selection.candidates;
    const selectedText =
      selection.view === "changes" || selection.view === "unchanged"
        ? { text: "", truncated: false }
        : excerpt(page.text.slice(0, MAX_PAGE_SCAN), terms, limits.textChars);
    const httpError = page.document_http_error;
    const result: Result & BrowserObservation = {
      observation_id: referenceId("obs"),
      view: selection.view,
      expires_in: OBSERVATION_SECONDS,
      url: tab.url,
      title: (tab.title || "").slice(0, 200),
      ...(httpError && httpError.url === tab.url ? { document_http_status: httpError.status } : {}),
      ...(selection.removed ? { removed_count: selection.removed } : {}),
      text: selection.view === "preview" ? selectedText.text.slice(0, 480) : selectedText.text,
      elements: [],
      elements_total: matching.length,
      elements_returned: 0,
      element_offset: elementOffset,
      scan: {
        text_chars: Math.min(page.text.length, MAX_PAGE_SCAN),
        text_limited: textLimited,
        ax_nodes: nodes.length,
        ...(axLimited ? { ax_limited: true } : {}),
        ...(pointerLimited ? { pointer_limited: true } : {}),
        ...(maskValues ? { values_limited: true } : {}),
      },
      text_truncated: selectedText.truncated,
      truncated:
        axLimited || textLimited || pointerLimited || semanticPage.truncated || selectedText.truncated,
    };
    if (tab.url!.length > 2000) {
      delete result.url;
      result.url_preview = tab.url!.slice(0, 2000);
      result.url_truncated = true;
      result.truncated = true;
    }
    if (query !== undefined) {
      result.page_summary = page.text.slice(0, 240);
      result.query = query;
      if (!selectedText.text && !matching.length)
        result.query_note =
          "No matches in this observation's scanned loaded text and controls; this does not establish that the page has no content.";
    }
    const budget = limits.jsonChars - (session.openedTabs?.length ? 400 : 0);
    const shown = await this.packObservation(
      session,
      result,
      selectable,
      selection.regions,
      query === undefined && !scope,
      page.base_uri,
      budget - 300,
      deadline,
    );
    if (selection.view === "preview" && result.text !== selectedText.text) {
      result.text = selectedText.text;
      fitObservationPreviews(result, budget - 300);
    }
    result.elements_returned = shown.length;
    const nextOffset = elementOffset + shown.length;
    if (selection.view === "snapshot" && elementOffset > 0 && !shown.length && matching.length) {
      result.truncated = true;
      result.elements_exhausted = true;
    } else if (
      (selection.view === "snapshot" || selection.view === "preview") &&
      shown.length < (selection.view === "snapshot" ? selectable.length : matching.length)
    ) {
      result.truncated = true;
      if (
        shown.length &&
        (selection.view === "snapshot" ||
          shown.every((candidate, index) => candidate.backendNodeId === matching[index].backendNodeId))
      )
        result.next_element_offset = nextOffset;
    } else if (shown.length < selectable.length) result.truncated = true;

    if (result.truncated || selection.view === "unchanged") {
      result.next_step =
        result.next_element_offset !== undefined
          ? "Repeat browser_observe with the same " +
            (scope ? "selector and " : "") +
            "query and element_offset=next_element_offset. Each call scans the current page."
          : result.elements_exhausted
            ? "element_offset is past the last matching control; use browser_read for paged text or browser_observe with a narrower query."
            : selection.view === "unchanged"
              ? "Use browser_wait to check a condition or browser_observe to inspect the current page."
              : "Use browser_observe with a selector or query, or browser_read for paged text.";
      if (limits.mainScope && result.truncated && typeof page.main_selector === "string") {
        const hint =
          " For the main content, call browser_observe with selector=" +
          JSON.stringify(page.main_selector) +
          ".";
        if (JSON.stringify(result).length + JSON.stringify(hint).length - 2 <= budget)
          result.next_step += hint;
      }
    }
    if (
      (selection.view === "snapshot" || selection.view === "preview") &&
      typeof page.hint === "string" &&
      page.hint.length > 0 &&
      page.hint.length <= 400
    ) {
      result.structure = page.hint;
      if (JSON.stringify(result).length > budget) delete result.structure;
    }
    const refs = await this.captureObservationRefs(
      session,
      shown,
      result.elements,
      semanticPage.regions,
      page.guard_scope === true,
      deadline,
    );
    if (params.screenshot) Object.assign(result, await this.captureScreenshot(session, deadline));
    const current = await this.tabs.valid(session, deadline);
    if (
      revision !== session.revision ||
      current.url !== tab.url ||
      current.status === "loading" ||
      current.pendingUrl
    )
      throw fail("stale_observation", "观察期间页面已导航");
    if (isCancelled?.()) throw fail("operation_cancelled", "观察已取消；请重新观察");
    if (wholePage) {
      delete session.observationBaseline;
      if (currentBaseline) this.rememberBaseline(session, currentBaseline, revision, tab.url!);
    }
    session.observation = {
      id: result.observation_id!,
      refs,
      revision,
      expires: this.now() + OBSERVATION_SECONDS * 1000,
      url: tab.url!,
    };
    return result;
  }
  private rememberBaseline(
    session: TaskTab,
    state: NonNullable<TaskTab["observationBaseline"]>["state"],
    revision: number,
    url: string,
  ) {
    const now = this.now();
    const retained = [...this.tabs.tasks.values()].filter((page) => {
      const baseline = page.observationBaseline;
      if (!baseline) return false;
      if (baseline.expires <= now) {
        delete page.observationBaseline;
        return false;
      }
      return true;
    });
    if (retained.length >= MAX_OBSERVATION_BASELINES) {
      const oldest = retained.sort(
        (a, b) => a.observationBaseline!.expires - b.observationBaseline!.expires,
      )[0];
      delete oldest.observationBaseline;
    }
    session.observationBaseline = { state, revision, url, expires: now + OBSERVATION_SECONDS * 1000 };
  }
  private async packObservation(
    session: TaskTab,
    result: Result & BrowserObservation,
    candidates: readonly SemanticCandidate[],
    regions: readonly BrowserRegion[],
    includeOverviewRegions: boolean,
    baseURI: string | undefined,
    budget: number,
    deadline: number,
  ) {
    const shown: SemanticCandidate[] = [];
    const chosenRegions = new Map<string, BrowserRegion>();
    const byId = new Map(regions.map((region) => [region.id, region]));
    const regionOrder = new Map(regions.map((region, index) => [region.id, index]));
    const setRegions = (next: readonly BrowserRegion[]) => {
      if (next.length)
        result.regions = [...next]
          .sort((a, b) => regionOrder.get(a.id)! - regionOrder.get(b.id)!)
          .map((region) => ({ ...region }));
      else delete result.regions;
    };
    const withParents = (id?: string) => {
      const additions: BrowserRegion[] = [];
      while (id && !chosenRegions.has(id) && additions.length < 8) {
        const region = byId.get(id);
        if (!region) break;
        additions.push({ ...region });
        id = region.parent;
      }
      if (id && additions.length && !chosenRegions.has(id)) {
        delete additions[additions.length - 1].parent;
        result.truncated = true;
      }
      return [...chosenRegions.values(), ...additions];
    };
    if (JSON.stringify(result).length > budget) {
      delete result.query;
      fitObservationPreviews(result, budget);
    }
    const queue = candidates.slice(0, MAX_ELEMENTS);
    const fieldGroup = "abridge-fields-" + referenceId("obs");
    let remainingChecks = 6;
    const checkEmpty = async (backendNodeId: number) => {
      if (!remainingChecks) return false;
      remainingChecks--;
      const until = Math.min(deadline, performance.now() + 650);
      try {
        const { object } = await this.tabs.command(
          session,
          "DOM.resolveNode",
          { backendNodeId, objectGroup: fieldGroup },
          until,
        );
        if (!object?.objectId) return false;
        const reply = await this.tabs.command(
          session,
          "Runtime.callFunctionOn",
          {
            objectId: object.objectId,
            functionDeclaration: isEmptyFormField.toString(),
            returnByValue: true,
          },
          until,
        );
        return !reply.exceptionDetails && reply.result?.value === true;
      } catch {
        return false;
      }
    };
    try {
      packing: for (let offset = 0; offset < queue.length; offset += LINK_CONCURRENCY) {
        const batch = queue.slice(offset, offset + LINK_CONCURRENCY);
        const items = await Promise.all(
          batch.map((candidate, index) =>
            this.enrichElement(session, candidate, baseURI, "e" + (offset + index + 1), deadline, checkEmpty),
          ),
        );
        for (const [index, item] of items.entries()) {
          const candidate = batch[index];
          const nextRegions = withParents(candidate.item.region);
          if (item.url_truncated) result.truncated = true;
          result.elements.push(item);
          setRegions(nextRegions);
          if (!shown.length && JSON.stringify(result).length > budget) {
            if (item.url) {
              delete item.url;
              item.url_truncated = true;
            }
            fitObservationPreviews(result, budget, item);
          }
          if (shown.length && JSON.stringify(result).length > budget) {
            result.elements.pop();
            setRegions([...chosenRegions.values()]);
            break packing;
          }
          for (const region of result.regions ?? []) chosenRegions.set(region.id, region);
          shown.push(candidate);
        }
      }
    } finally {
      if (remainingChecks < 6) {
        await this.tabs
          .command(
            session,
            "Runtime.releaseObjectGroup",
            { objectGroup: fieldGroup },
            Math.min(deadline, performance.now() + 250),
          )
          .catch(() => {});
      }
    }
    for (const region of regions) {
      if (chosenRegions.has(region.id) || !region.name) continue;
      if (
        !region.change &&
        !(
          includeOverviewRegions && ["alert", "alertdialog", "dialog", "status", "main"].includes(region.role)
        )
      )
        continue;
      setRegions(withParents(region.id));
      if (JSON.stringify(result).length > budget) {
        result.truncated = true;
        setRegions([...chosenRegions.values()]);
        break;
      }
      for (const item of result.regions ?? []) chosenRegions.set(item.id, item);
    }
    return shown;
  }
  private async enrichElement(
    session: TaskTab,
    { backendNodeId, item: candidate }: SemanticCandidate,
    baseURI: string | undefined,
    element_ref: string,
    deadline: number,
    checkEmpty: (backendNodeId: number) => Promise<boolean>,
  ) {
    const item: BrowserElement = { ...candidate, element_ref };
    if (!["link", "textbox", "searchbox", "combobox", "spinbutton"].includes(item.role)) return item;
    const { node } = await this.tabs.command(
      session,
      "DOM.describeNode",
      { backendNodeId, depth: 0 },
      deadline,
    );
    const attributes = new Map<string, string>();
    const pairs = node?.attributes ?? [];
    for (let i = 0; i + 1 < pairs.length; i += 2) attributes.set(pairs[i], pairs[i + 1]);
    if (item.role !== "link") {
      item.read_only = attributes.has("readonly") || item.read_only === true;
      if (item.role === "combobox" && node?.nodeType === 1 && node.nodeName) {
        item.native_select = node.nodeName === "SELECT";
        if (!item.read_only) delete item.read_only;
      }
      const type = attributes.get("type");
      if (!item.name && attributes.has("name")) item.field_name = attributes.get("name")!.slice(0, 100);
      if (type) item.input_type = type.slice(0, 240);
      if (type && ["password", "hidden"].includes(type.toLowerCase())) delete item.value;
      if (
        item.role === "textbox" &&
        item.value === undefined &&
        !item.read_only &&
        attributes.has("name") &&
        ["input", "textarea"].includes(node?.localName ?? "") &&
        (await checkEmpty(backendNodeId))
      ) {
        item.value = "";
        delete item.read_only;
      }
      return item;
    }
    const target = attributes.get("target");
    if (target) item.target = target.slice(0, 200);
    const href = attributes.get("href");
    if (href !== undefined) {
      delete item.url;
      try {
        const url = webURL(new URL(href, baseURI).href);
        if (url.length <= 2000) item.url = url;
        else item.url_truncated = true;
      } catch {}
    }
    return item;
  }
  private async captureObservationRefs(
    session: TaskTab,
    shown: readonly SemanticCandidate[],
    elements: readonly BrowserElement[],
    pageRegions: readonly BrowserRegion[],
    guardedScope: boolean,
    deadline: number,
  ) {
    const refs = new Map<string, ObservedTarget>();
    const regions = new Map(pageRegions.map((region) => [region.id, region]));
    const objectGroup = "abridge-refs-" + referenceId("obs");
    let resolved = false;
    try {
      for (let offset = 0; offset < shown.length; offset += LINK_CONCURRENCY) {
        const sampled = await Promise.allSettled(
          shown.slice(offset, offset + LINK_CONCURRENCY).map(async (candidate, index) => {
            const { backendNodeId, item } = candidate;
            let region = item.region ? regions.get(item.region) : undefined;
            let guarded = guardedScope || ["visualtarget", "treeitem", "option"].includes(item.role);
            while (region && !guarded) {
              guarded = ["article", "listitem", "row"].includes(region.role);
              region = region.parent ? regions.get(region.parent) : undefined;
            }
            const target: ObservedTarget = { backendNodeId };
            if (guarded) {
              resolved = true;
              const { object } = await this.tabs.command(
                session,
                "DOM.resolveNode",
                { backendNodeId, objectGroup },
                deadline,
              );
              if (!object?.objectId) throw fail("stale_observation", "观察期间页面目标已移除，请重新观察");
              const guard = await this.tabs.command(
                session,
                "Runtime.callFunctionOn",
                {
                  objectId: object.objectId,
                  functionDeclaration: captureReferenceGuard.toString(),
                  returnByValue: true,
                },
                deadline,
              );
              const signature = guard.result?.value;
              if (guard.exceptionDetails || (signature !== null && typeof signature !== "string"))
                throw fail("stale_observation", "无法确认页面条目，请重新观察");
              target.signature = signature;
            }
            refs.set(elements[offset + index].element_ref, target);
          }),
        );
        const failed = sampled.find((entry) => entry.status === "rejected");
        if (failed) {
          const error = errorDetails(failed.reason);
          if (
            !error.code &&
            /no node with given id|could not find (?:node|object)|cannot find (?:context|object)|node is detached/i.test(
              error.message,
            )
          )
            throw fail("stale_observation", "观察期间页面条目已变化，请重新观察");
          throw error;
        }
      }
    } finally {
      if (resolved)
        await this.tabs
          .command(session, "Runtime.releaseObjectGroup", { objectGroup }, performance.now() + 500)
          .catch(() => {});
    }
    return refs;
  }
  private async captureScreenshot(
    session: TaskTab,
    deadline: number,
    clip?: { x: number; y: number; width: number; height: number },
  ) {
    const screenshot = await this.tabs.command(
      session,
      "Page.captureScreenshot",
      { format: "png", captureBeyondViewport: !!clip, ...(clip ? { clip: { ...clip, scale: 1 } } : {}) },
      deadline,
    );
    const data = screenshot.data;
    if (typeof data !== "string" || !data.length || data.length % 4 !== 0)
      throw fail("invalid_screenshot", "截图不是有效 base64");
    const bytes = (data.length / 4) * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
    if (bytes > MAX_SCREENSHOT) throw fail("screenshot_too_large", "截图原始数据超过 4 MiB 上限");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw fail("invalid_screenshot", "截图不是有效 base64");
    return { image_base64: data, mime_type: "image/png" };
  }
  private async screenshot(session: TaskTab, input: BridgeParams) {
    const params = parseArguments(browserScreenshotSchema, input);
    const deadline = performance.now() + this.tabs.navigationTimeout;
    const tab = await this.tabs.valid(session, deadline);
    await this.tabs.attach(session, deadline);
    const revision = session.revision;
    let clip = params.clip;
    if (params.selector) {
      const box = await this.withElement(session, params.selector, deadline, async (objectId) => {
        const rect = await this.tabs.command(
          session,
          "Runtime.callFunctionOn",
          {
            objectId,
            returnByValue: true,
            functionDeclaration:
              "function(){if(!this.isConnected)return null;const r=this.getBoundingClientRect();return {x:r.left+scrollX,y:r.top+scrollY,width:r.width,height:r.height}}",
          },
          deadline,
        );
        return rect.result?.value;
      });
      const parsed = browserScreenshotSchema.safeParse({ clip: box });
      if (!parsed.success || !parsed.data.clip) throw fail("target_missing", "无法获取可截图区域");
      clip = parsed.data.clip;
    }
    const image = await this.captureScreenshot(session, deadline, clip);
    const current = await this.tabs.valid(session, deadline);
    if (session.revision !== revision || current.url !== tab.url || current.pendingUrl)
      throw fail("stale_observation", "截图期间页面已导航，请重新截图");
    return image;
  }
  async state(session: TaskTab, input: BridgeParams): Promise<Result> {
    parseArguments(browserStateSchema, input);
    const tab = await this.tabs.valid(session);
    const observation = session.observation;
    const result: Result = {
      tab_id: tab.id,
      url: tab.url?.slice(0, 2000),
      title: (tab.title || "").slice(0, 200),
      navigation_state: tab.status === "loading" || tab.pendingUrl ? "loading" : "ready",
      revision: session.revision,
      attached: session.attached,
      ...(observation
        ? {
            observation_id: observation.id,
            expires_in: Math.max(0, Math.round((observation.expires - this.now()) / 1000)),
          }
        : {}),
      ...(session.dialog ? { dialog: session.dialog } : {}),
    };
    if (session.openedTabs?.length) appendOpenedTabs(result, session.openedTabs);
    return result;
  }
  async locateAct(session: TaskTab, input: BridgeParams): Promise<Result> {
    return this.withPage(session, () => this.locateActOnTarget(session, input));
  }
  private async locateActOnTarget(session: TaskTab, input: BridgeParams): Promise<Result> {
    const params = parseArguments(browserLocateActSchema, input);
    const tab = await this.tabs.valid(session);
    const revision = session.revision;
    await this.tabs.attach(session);
    const semantic = typeof params.selector === "object" ? params.selector : undefined;
    const selector =
      typeof params.selector === "string" ? params.selector : (params.selector.within ?? ":root");
    const invalidSelector = () =>
      fail(
        "invalid_selector",
        "locator 的字符串参数和 within 都使用 CSS 选择器。按可访问名称定位可用 page.locator({within, role, name})。",
      );
    const matchCountError = async (count: number) => {
      if (!count)
        return fail(
          "target_missing",
          "CSS 选择器匹配 0 个元素。请重新观察目标、检查容器，或用 page.wait 等待其出现。",
        );
      const details = await this.pageValue(
        session,
        `(${describeLocatorMatches.toString()})(${JSON.stringify(selector)})`,
        1500,
        params.frame_selector,
      ).catch(() => null);
      return fail(
        "target_not_unique",
        `CSS 匹配 ${count} 个元素；请使用更精确的 CSS，或 page.locator({within, role, name})。${details ? "候选 " + JSON.stringify(details).slice(0, 1500) : ""}`,
      );
    };
    let backendNodeId: number | undefined;
    let frameId: string | undefined;
    if (params.frame_selector !== undefined) {
      const frame = await this.frameTarget(session, params.frame_selector);
      frameId = frame.frameId;
      try {
        const resolved = await this.tabs.command(session, "Runtime.callFunctionOn", {
          objectId: frame.objectId,
          functionDeclaration:
            "function(selector){try{const nodes=this.contentDocument.querySelectorAll(selector);return nodes.length===1?nodes[0]:nodes.length}catch(error){if(error.name==='SyntaxError')return 'invalid_selector';throw error}}",
          arguments: [{ value: selector }],
          returnByValue: false,
        });
        if (resolved.result?.value === "invalid_selector") throw invalidSelector();
        if (typeof resolved.result?.value === "number") throw await matchCountError(resolved.result.value);
        if (resolved.exceptionDetails)
          throw fail("locator_failed", pageException(resolved.exceptionDetails, "无法读取 iframe 中的目标"));
        if (!resolved.result?.objectId) throw fail("target_missing", "iframe 中的定位目标已不可用");
        const { node } = await this.tabs.command(session, "DOM.describeNode", {
          objectId: resolved.result.objectId,
        });
        backendNodeId = node?.backendNodeId;
      } finally {
        await this.tabs
          .command(session, "Runtime.releaseObjectGroup", { objectGroup: "abridge-frame" })
          .catch(() => {});
      }
    } else {
      const { root } = await this.tabs.command(session, "DOM.getDocument", {});
      const { nodeIds } = await this.tabs
        .command(session, "DOM.querySelectorAll", { nodeId: root.nodeId, selector })
        .catch(async (caught) => {
          // CDP can report a generic DOM error for malformed CSS. Confirm syntax
          // separately so a debugger or transport failure keeps its original status.
          if (!errorDetails(caught).code) {
            const invalid = await this.pageValue(
              session,
              `(()=>{try{document.querySelector(${JSON.stringify(selector)});return false}catch(error){return error.name==='SyntaxError'}})()`,
              1000,
            ).catch(() => false);
            if (invalid === true) throw invalidSelector();
          }
          throw caught;
        });
      if (nodeIds.length !== 1) throw await matchCountError(nodeIds.length);
      const { node } = await this.tabs.command(session, "DOM.describeNode", { nodeId: nodeIds[0] });
      backendNodeId = node?.backendNodeId;
    }
    if (!backendNodeId) throw fail("target_missing", "目标元素不存在");
    if (semantic) {
      // queryAXTree may wait indefinitely for an animation frame in a background tab.
      // getFullAXTree is also used by observe and returns Chrome's computed roles and names.
      const deadline = performance.now() + 5000;
      const { nodes = [] } = await this.tabs.command(
        session,
        "Accessibility.getFullAXTree",
        frameId ? { frameId } : {},
        deadline,
      );
      let targets = [
        ...new Set(
          nodes.flatMap((node) =>
            !node.ignored &&
            node.backendDOMNodeId &&
            String(node.role?.value ?? "").toLowerCase() === semantic.role.toLowerCase() &&
            String(node.name?.value ?? "") === semantic.name
              ? [node.backendDOMNodeId]
              : [],
          ),
        ),
      ];
      if (semantic.within && targets.length)
        targets = await this.targetsInContainer(session, backendNodeId, targets, deadline);
      if (!targets.length)
        throw fail(
          "target_missing",
          "容器内没有匹配此 role 和精确可访问名称 name 的目标。请调用 page.observe 检查当前角色、名称及容器。",
        );
      if (targets.length !== 1)
        throw fail(
          "target_not_unique",
          `容器内有 ${targets.length} 个可访问目标匹配该角色与名称；请缩小 within 容器。`,
        );
      backendNodeId = targets[0];
    }
    return this.executeInput(session, { backendNodeId, revision, url: tab.url! }, params.action, {
      verify: params.verify && { frame_selector: params.frame_selector, ...params.verify },
      observe_after: false,
      screenshot: false,
      wait_after_ms: 0,
    });
  }

  private async targetsInContainer(session: TaskTab, container: number, targets: number[], deadline: number) {
    const inside: number[] = [];
    const objectGroup = "abridge-locator-scope";
    // Bound concurrent CDP requests and live remote handles, even on large catalogs.
    for (let offset = 0; offset < targets.length; offset += 16) {
      const batch = targets.slice(offset, offset + 16);
      try {
        const resolved = await Promise.allSettled(
          [container, ...batch].map((backendNodeId) =>
            this.tabs.command(session, "DOM.resolveNode", { backendNodeId, objectGroup }, deadline),
          ),
        );
        const handles = resolved.map((result) => {
          if (result.status === "rejected") throw result.reason;
          const { object } = result.value;
          if (!object?.objectId) throw fail("target_missing", "定位期间元素已从页面移除，请重新观察");
          return { objectId: object.objectId };
        });
        const lookup = await this.tabs.command(
          session,
          "Runtime.callFunctionOn",
          {
            ...handles[0],
            functionDeclaration: composedMembership.toString(),
            arguments: handles.slice(1),
            returnByValue: true,
          },
          deadline,
        );
        const matched = lookup.result?.value;
        if (
          lookup.exceptionDetails ||
          !Array.isArray(matched) ||
          matched.length !== batch.length ||
          matched.some((value) => typeof value !== "boolean")
        )
          throw fail(
            "locator_failed",
            pageException(lookup.exceptionDetails, "无法核对目标所属容器，请重新观察"),
          );
        inside.push(...batch.filter((_, index) => matched[index]));
      } finally {
        await this.tabs
          .command(session, "Runtime.releaseObjectGroup", { objectGroup }, performance.now() + 500)
          .catch(() => {});
      }
    }
    return inside;
  }

  async frameTarget(
    session: TaskTab,
    selector: unknown,
    deadline?: number,
  ): Promise<{ objectId: string; frameId: string }> {
    if (typeof selector !== "string" || !selector || selector.length > 2000)
      throw fail("invalid_params", "frame_selector 无效");
    await this.tabs.valid(session, deadline);
    await this.tabs.attach(session, deadline);
    try {
      const frame = await this.tabs.command(
        session,
        "Runtime.evaluate",
        {
          expression: `(${resolveFrameElement.toString()})(${JSON.stringify(selector)})`,
          returnByValue: false,
          objectGroup: "abridge-frame",
        },
        deadline,
      );
      if (frame.exceptionDetails)
        throw fail("locator_failed", pageException(frame.exceptionDetails, "读取 frame_selector 时发生错误"));
      const match = frame.result?.value;
      if (match === "invalid_selector")
        throw fail("invalid_selector", "frame_selector 需要有效的 CSS 选择器");
      if (match === 0)
        throw fail("target_missing", "frame_selector 匹配 0 个元素，请检查选择器或等待 iframe 加载");
      if (typeof match === "number")
        throw fail("target_not_unique", `frame_selector 匹配 ${match} 个元素，请指定唯一 iframe`);
      if (match === "unsupported_frame")
        throw fail("unsupported_frame", "frame_selector 的目标必须为已加载的同源 iframe");
      if (!frame.result?.objectId) throw fail("locator_failed", "无法读取 frame_selector 的目标");
      const { node } = await this.tabs.command(
        session,
        "DOM.describeNode",
        { objectId: frame.result.objectId },
        deadline,
      );
      if (!node?.frameId) throw fail("unsupported_frame", "无法确定 iframe 文档；不会转投主文档");
      return { objectId: frame.result.objectId, frameId: node.frameId };
    } catch (error) {
      this.releaseFrame(session);
      throw error;
    }
  }
  private releaseFrame(session: TaskTab): void {
    void this.tabs
      .command(
        session,
        "Runtime.releaseObjectGroup",
        { objectGroup: "abridge-frame" },
        performance.now() + 500,
      )
      .catch(() => {});
  }
  async pageValue(
    session: TaskTab,
    expression: string,
    timeout = 10000,
    frameSelector?: unknown,
    submitted?: () => void,
  ): Promise<unknown> {
    const deadline = performance.now() + timeout;
    await this.tabs.valid(session, deadline);
    await this.tabs.attach(session, deadline);
    const frame =
      frameSelector === undefined ? undefined : await this.frameTarget(session, frameSelector, deadline);
    let result: CdpResults["Runtime.evaluate"];
    try {
      const contextId = frame && this.tabs.frameContexts.get(session.tabId!)?.get(frame.frameId);
      if (frame && contextId === undefined)
        throw fail("unsupported_frame", "iframe 执行上下文不可用；不会转投主文档");
      result = await this.tabs.command(
        session,
        "Runtime.evaluate",
        {
          expression,
          awaitPromise: true,
          returnByValue: true,
          timeout: Math.max(1, Math.ceil(deadline - performance.now())),
          ...(frame ? { contextId } : {}),
        },
        deadline,
        submitted,
      );
    } finally {
      if (frame) this.releaseFrame(session);
    }
    if (result.exceptionDetails)
      throw fail("page_script_failed", pageException(result.exceptionDetails, "页面脚本执行失败"));
    return result.result?.value ?? null;
  }
  async evaluate(
    session: TaskTab,
    input: BridgeParams,
    receivedAt = performance.now(),
    allowLargeReceipt = false,
  ): Promise<Result> {
    const params = parseArguments(browserEvaluateSchema, input);
    const timeout = Math.min(params.timeout_ms ?? BROWSER_EVALUATE_DEFAULT_MS, BROWSER_EXEC_MAX_MS);
    let submitted = false;
    let invalidatedObservationId: string | undefined;
    let value: unknown;
    try {
      value = await this.pageValue(
        session,
        params.expression,
        receivedAt + timeout - performance.now(),
        params.frame_selector,
        () => {
          invalidatedObservationId = session.observation?.id;
          if (invalidatedObservationId)
            session.invalidatedObservation = {
              id: invalidatedObservationId,
              reason: "上次页面求值已提交，原观察引用失效",
            };
          session.observation = null;
          delete session.observationBaseline;
          submitted = true;
        },
      );
    } catch (caught) {
      const error = errorDetails(caught);
      if (error.code === "observation_timeout") {
        if (!submitted) throw fail("evaluation_setup_timeout", "页面脚本提交前已超时，未执行脚本");
        throw uncertainOutcome(
          fail("evaluation_timeout", "页面脚本已提交，等待回执超时。先检查页面是否已变化，避免重放写操作。"),
        );
      }
      if (submitted) throw uncertainOutcome(error);
      throw error;
    }
    const receipt = {
      value,
      executed: true,
      ...(invalidatedObservationId ? { invalidated_observation_id: invalidatedObservationId } : {}),
    };
    const limit = allowLargeReceipt ? BROWSER_EVALUATE_RESULT_BYTES : BROWSER_EXEC_VALUE_PREVIEW_CHARS;
    const json = JSON.stringify(allowLargeReceipt ? receipt : value);
    if (json.length > limit || (allowLargeReceipt && new TextEncoder().encode(json).byteLength > limit))
      throw Object.assign(
        fail(
          "result_too_large",
          allowLargeReceipt
            ? `脚本已执行完成，返回结果超过 ${limit} 字节。请在网页回调内提取所需字段或分批读取。正文或表格可用 page.read 分页。不要重放写操作。`
            : `脚本已执行完成，返回值超过 ${limit} 个 JSON 字符。请在网页回调内提取所需字段或分批读取。不要重放写操作。`,
        ),
        {
          status: "failed" as const,
          recovery: { action: "browser_observe" as const, task_tab: "open" as const },
        },
      );
    return receipt;
  }
  /**
   * Read-only CSS count. There is no caller expression and no onSubmit callback, so a
   * selector error stays a definite refusal and the current observation is left untouched.
   */
  async count(session: TaskTab, input: BridgeParams): Promise<Result> {
    const params = parseArguments(browserCountSchema, input);
    const value = await this.pageValue(
      session,
      `(()=>{try{return document.querySelectorAll(${JSON.stringify(params.selector)}).length}catch(error){if(error&&error.name==="SyntaxError")return "invalid_selector";throw error}})()`,
      10000,
      params.frame_selector,
    );
    if (value === "invalid_selector") throw fail("invalid_selector", "需要有效的 CSS 选择器");
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
      throw fail("read_failed", "匹配数量无效");
    return { value };
  }
  async read(session: TaskTab, input: BridgeParams): Promise<Result> {
    const params = parseArguments(browserReadSchema, input);
    const { offset, limit } = params;
    const mode = params.mode ?? (params.snapshot_id ? session.snapshot?.format : undefined) ?? "text";
    const initial = await this.tabs.valid(session);
    const sourceURL = initial.url;
    const readCurrent = async (expression: string) => {
      // Page.enable can deliver the new tab's initial navigation before the first read starts.
      let revision = session.revision;
      const value = await this.pageValue(
        session,
        expression,
        BROWSER_EVALUATE_DEFAULT_MS,
        params.frame_selector,
        () => {
          revision = session.revision;
        },
      );
      const current = await this.tabs.valid(session);
      if (
        session.revision !== revision ||
        current.url !== sourceURL ||
        current.status === "loading" ||
        current.pendingUrl
      )
        throw fail("stale_observation", "读取期间页面已导航；请重新读取");
      return value;
    };
    if (mode === "fields") {
      const value = await readCurrent(
        `(${captureFields.toString()})(${readScopeExpression(params.selector!)},${Math.min(limit, 50)})`,
      );
      checkReadScope(value);
      if (!value || typeof value !== "object" || !("fields" in value) || !Array.isArray(value.fields))
        throw fail("read_failed", "表单字段读取失败");
      return {
        mode: "fields",
        fields: value.fields,
        truncated: "truncated" in value && value.truncated === true,
        source_url: sourceURL,
        coverage: params.frame_selector ? "loaded_same_origin_frame" : "loaded_main_document",
      };
    }
    if (params.snapshot_id !== undefined) {
      if (!session.snapshot || session.snapshot.id !== params.snapshot_id || session.snapshot.format !== mode)
        throw fail("snapshot_missing", "快照不存在或格式不同");
      if (
        (params.selector !== undefined && params.selector !== session.snapshot.selector) ||
        (params.frame_selector !== undefined && params.frame_selector !== session.snapshot.frameSelector)
      )
        throw fail(
          "invalid_params",
          "快照的容器和 frame 已固定。续读使用 snapshot_id 和 offset；读取其他目标请创建新快照。",
        );
    } else {
      const value = await readCurrent(
        `(${captureContent.toString()})(${JSON.stringify(params.selector)},${JSON.stringify(mode === "tables" ? "table" : "text")},(${observedSelector.toString()}))`,
      );
      const count =
        mode === "tables" &&
        params.selector &&
        value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        typeof (value as { ambiguous?: unknown }).ambiguous === "number"
          ? (value as { ambiguous: number }).ambiguous
          : 0;
      if (Number.isInteger(count) && count > 1) {
        const found = value as { targets?: unknown };
        const targets: string[] = [];
        if (Array.isArray(found.targets)) {
          for (const item of found.targets) {
            if (typeof item === "string" && item && item.length <= 80) targets.push(item);
            if (targets.length === 4) break;
          }
        }
        let message = `表格选择器命中 ${count} 个元素，请缩小到唯一容器。`;
        if (targets.length) {
          message += `可缩小范围：${targets.join("；")}`;
          if (targets.length < count) message += "（仅列出部分）";
        }
        throw fail("target_not_unique", message);
      }
      if (typeof value !== "string" && !Array.isArray(value)) throw fail("read_failed", "页面内容无效");
      let truncated = false;
      let saved = value;
      if (typeof saved === "string" && saved.length > 1000000) {
        saved = saved.slice(0, 1000000);
        truncated = true;
      }
      if (Array.isArray(saved)) {
        const rows: unknown[] = [];
        let size = 0;
        for (const row of saved) {
          size += JSON.stringify(row).length;
          if (size > 1000000) {
            truncated = true;
            break;
          }
          rows.push(row);
        }
        saved = rows;
      }
      session.snapshot = {
        id: referenceId("snap"),
        format: mode,
        value: saved,
        url: sourceURL!,
        truncated,
        coverage: params.frame_selector ? "loaded_same_origin_frame" : "loaded_main_document",
        selector: params.selector,
        frameSelector: params.frame_selector,
      };
    }
    const snapshot = session.snapshot!;
    const start = Math.min(offset, snapshot.value.length);
    let end = Math.min(snapshot.value.length, start + Math.min(limit, mode === "text" ? 24000 : 200));
    let page = snapshot.value.slice(start, end);
    if (JSON.stringify(page).length > 24000) {
      let low = start;
      let high = end;
      while (low + 1 < high) {
        const middle = Math.floor((low + high) / 2);
        if (JSON.stringify(snapshot.value.slice(start, middle)).length <= 24000) low = middle;
        else high = middle;
      }
      if (low === start) throw fail("result_too_large", "单行数据超过返回预算，请用脚本提取较小字段");
      end = low;
      page = snapshot.value.slice(start, end);
    }
    return {
      snapshot_id: snapshot.id,
      mode,
      ...(mode === "text" ? { text: page } : { rows: page }),
      offset: start,
      total: snapshot.value.length,
      next_offset: end < snapshot.value.length ? end : null,
      truncated: snapshot.truncated,
      source_url: snapshot.url,
      coverage: snapshot.coverage,
      cached: params.snapshot_id !== undefined,
    };
  }
  async wait(session: TaskTab, input: BridgeParams, verify = false): Promise<Result> {
    const params = parseArguments(browserWaitSchema, input);
    const state = params.state;
    const timeout = params.timeout_ms;
    const deadline = performance.now() + timeout;
    const expression = `(${checkCondition.toString()})(${JSON.stringify(params.selector)},${JSON.stringify(params.text)},${JSON.stringify(state)},${JSON.stringify(params.value)},${verify})`;
    do {
      try {
        const matched = await this.pageValue(
          session,
          expression,
          Math.max(1, Math.ceil(deadline - performance.now())),
          params.frame_selector,
        );
        if (typeof matched === "number")
          throw fail("target_not_unique", `核验条件命中 ${matched} 个元素；请将选择器限定到目标容器`);
        if (matched === true) return { matched: true, state };
      } catch (caught) {
        const code = errorDetails(caught).code;
        if (code === "observation_timeout") break;
        // The action may create the verification frame asynchronously.
        if (params.frame_selector === undefined || code !== "target_missing") throw caught;
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await this.waitOnTaskPage(session, Math.min(100, Math.max(1, remaining - 1)), deadline + 1);
    } while (performance.now() < deadline);
    throw fail(
      "wait_timeout",
      `等待 ${timeout} ms 后仍未满足条件。请检查选择器、页面状态和当前标签，不要重复提交已执行的操作。`,
    );
  }
  async act(session: TaskTab, input: BridgeParams, isCancelled?: () => boolean): Promise<Result> {
    return this.withPage(session, () => this.actOnObservation(session, input, isCancelled));
  }
  /** A refusal names where the page ended up, so the model can recover without an extra observe. */
  private async withPage(session: TaskTab, run: () => Promise<Result>): Promise<Result> {
    try {
      return await run();
    } catch (caught) {
      const error = errorDetails(caught);
      if (error.input_dispatched === undefined && error.status !== "outcome_unknown")
        error.input_dispatched = false;
      if (
        (error as { page?: unknown }).page ||
        !["stale_observation", "invalid_action"].includes(error.code || "")
      )
        throw error;
      const page = await this.tabs.pageState(session);
      if (!page) throw error;
      throw Object.assign(error, { page });
    }
  }
  private async actOnObservation(
    session: TaskTab,
    input: BridgeParams,
    isCancelled?: () => boolean,
  ): Promise<Result> {
    const params = parseArguments(browserActSchema, input);
    const observation = session.observation;
    const action = params.action;
    if (session.invalidatedObservation?.id === params.observation_id)
      throw fail(
        "stale_observation",
        `未投递输入：${session.invalidatedObservation.reason}；待页面稳定后使用 browser_observe`,
      );
    if (!observation || observation.id !== params.observation_id)
      throw fail(
        "stale_observation",
        "未投递输入：引用不属于当前观察或已失效；请用 browser_observe 重新定位",
      );
    if (observation.expires <= this.now())
      throw fail("stale_observation", "未投递输入：观察已过期；请用 browser_observe 重新定位");
    if (observation.revision !== session.revision)
      throw fail("stale_observation", "未投递输入：文档版本已变化；请用 browser_observe 重新定位");
    const target = observation.refs.get(action.element_ref);
    if (!target) throw fail("invalid_action", "需要当前观察中的精确元素和支持的动作");
    return this.executeInput(
      session,
      {
        ...target,
        revision: observation.revision,
        url: observation.url,
      },
      action,
      params,
      isCancelled,
    );
  }
  // Collect browser form events without changing form behavior or exposing field values.
  private async formWitness(session: TaskTab, objectId: string, action: InputAction, objectGroup: string) {
    const watch = await this.tabs
      .command(
        session,
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration: `function(action,key){const form=(${submitForm.toString()}).call(this,action,key);return form && (${watchForm.toString()}).call(form)}`,
          arguments: [{ value: action.type }, { value: action.type === "press" ? action.key : "" }],
          objectGroup,
        },
        performance.now() + 500,
      )
      .catch(() => undefined);
    const witness = watch?.result?.objectId;
    if (!witness) return;
    return async () => {
      const reply = await this.tabs
        .command(
          session,
          "Runtime.callFunctionOn",
          {
            objectId: witness,
            functionDeclaration: "function(){return this()}",
            returnByValue: true,
          },
          performance.now() + 500,
        )
        .catch(() => undefined);
      return reply?.result?.value ?? { event: "unconfirmed" };
    };
  }
  private async executeInput(
    session: TaskTab,
    target: InputTarget,
    action: InputAction,
    params: FollowUpOptions,
    isCancelled?: () => boolean,
  ): Promise<Result> {
    const tab = await this.tabs.valid(session);
    if (tab.status === "loading" || tab.pendingUrl)
      throw fail("stale_observation", "未投递输入：页面正在加载；待加载完成后使用 browser_observe");
    if (tab.url !== target.url)
      throw fail("stale_observation", "未投递输入：页面地址已变化；请使用 browser_observe 检查新页面");
    if (session.revision !== target.revision)
      throw fail("stale_observation", "未投递输入：文档版本已变化；请用 browser_observe 重新定位");
    const objectGroup = "abridge-action-" + referenceId("obs");
    const { object } = await this.tabs.command(session, "DOM.resolveNode", {
      backendNodeId: target.backendNodeId,
      objectGroup,
    });
    if (!object?.objectId)
      throw fail("stale_observation", "未投递输入：元素已不存在；请用 browser_observe 重新定位");
    try {
      if (session.revision !== target.revision)
        throw fail("stale_observation", "未投递输入：页面已导航；请使用 browser_observe 检查新页面");
      const assertObservedTarget = async () => {
        if (target.signature === undefined) return;
        const guard = await this.tabs.command(session, "Runtime.callFunctionOn", {
          objectId: object.objectId,
          functionDeclaration: captureReferenceGuard.toString(),
          returnByValue: true,
        });
        if (!guard.exceptionDetails && guard.result?.value === target.signature) return;
        session.observation = null;
        delete session.observationBaseline;
        throw fail(
          "observation_target_changed",
          "未投递目标输入：页面条目已变化；请用 browser_observe 重新定位",
        );
      };
      await assertObservedTarget().catch((error) => {
        if (errorDetails(error).code === "observation_target_changed")
          throw fail("stale_observation", errorDetails(error).message);
        throw error;
      });
      const invalidatedObservationId = session.observation?.id;
      let response: CdpResults["Runtime.callFunctionOn"] = {};
      const native = ["click", "fill", "hover", "press"].includes(action.type!);
      let point: { x: number; y: number } | undefined;
      let submitting = false;
      let preparedSideEffects = false;
      let inputCommandStarted = false;
      let readForm: (() => Promise<unknown>) | undefined;
      let form: unknown;
      if (action.type === "select") {
        const validation = await this.tabs.command(session, "Runtime.callFunctionOn", {
          objectId: object.objectId,
          functionDeclaration: validateSelect.toString(),
          arguments: [{ value: action.values }],
          returnByValue: true,
        });
        if (validation.exceptionDetails) throw fail("invalid_action", "无法验证下拉控件，请重新观察");
        if (typeof validation.result?.value === "string")
          throw fail("invalid_action", validation.result.value);
      }
      // A pure preflight can reject a readonly/wrong-kind target without losing the task.
      const validation = await this.tabs.command(session, "Runtime.callFunctionOn", {
        objectId: object.objectId,
        functionDeclaration: validateInputDeclaration,
        arguments: [{ value: action.type }],
        returnByValue: true,
      });
      if (validation.exceptionDetails) throw fail("invalid_action", "无法验证目标，请重新观察");
      if (typeof validation.result?.value === "string") throw fail("invalid_action", validation.result.value);
      // A refusal must be known before any preparation, or a pure validation failure would be
      // reported as an unknown outcome after the page has already been scrolled or focused.
      const key = action.type === "press" ? action.key || "" : "";
      if (action.type === "press") keyPayload(key);
      try {
        if (native) {
          // The first preparation can focus the target before its receipt arrives.
          if (action.type === "press") {
            session.observation = null;
            preparedSideEffects = true;
          }
          const prepared = await this.tabs.command(session, "Runtime.callFunctionOn", {
            objectId: object.objectId,
            functionDeclaration: prepareInputDeclaration,
            arguments: [{ value: action.type }, { value: key }],
            returnByValue: true,
          });
          if (prepared.exceptionDetails)
            throw fail(
              "action_failed",
              pageException(prepared.exceptionDetails, "元素不可见、被遮挡或不可用"),
            );
          const location = prepared.result?.value as { x: number; y: number; form?: boolean } | undefined;
          submitting = location?.form === true;
          point = location && { x: location.x, y: location.y };
          if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y))
            throw fail("action_failed", "无法确定输入位置");
        }
        const assertCurrentDocument = async (stage = "目标输入尚未投递") => {
          const currentTab = await this.tabs.valid(session);
          if (
            session.revision !== target.revision ||
            currentTab.url !== target.url ||
            currentTab.status === "loading" ||
            currentTab.pendingUrl
          )
            throw fail("stale_observation", `页面正在加载或文档已变化（${stage}）；请检查状态，避免重复操作`);
        };
        if (submitting) {
          form = { event: "unconfirmed" };
          readForm = await this.formWitness(session, object.objectId, action, objectGroup);
        }
        await assertObservedTarget();
        await assertCurrentDocument();
        session.observation = null;
        session.openedTabs = undefined;
        session.capturingTabs = true;
        preparedSideEffects = true;
        if (action.type === "scroll") {
          response = await this.tabs.command(session, "Runtime.callFunctionOn", {
            objectId: object.objectId,
            functionDeclaration: scrollElement.toString(),
            arguments: [{ value: action.delta_x || 0 }, { value: action.delta_y || 0 }],
            returnByValue: true,
          });
        } else if (action.type === "click" || action.type === "hover") {
          inputCommandStarted = action.type === "hover";
          await this.tabs.command(session, "Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
          await assertCurrentDocument("已投递指针移动");
          if (action.type === "click") {
            const hit = await this.tabs.command(session, "Runtime.callFunctionOn", {
              objectId: object.objectId,
              functionDeclaration: `function(x,y){return (${pointerStillHits.toString()}).call(this,x,y,(${hitsInputTarget.toString()}))}`,
              arguments: [{ value: point!.x }, { value: point!.y }],
              returnByValue: true,
            });
            if (hit.result?.value !== true || hit.exceptionDetails)
              throw fail(
                "pointer_target_changed",
                "指针移动后原坐标已无法确认命中目标；未发送鼠标按下或释放，请重新定位",
              );
            await assertObservedTarget();
            await assertCurrentDocument("仅已移动指针，尚未点击");
            inputCommandStarted = true;
            try {
              await this.tabs.command(session, "Input.dispatchMouseEvent", {
                type: "mousePressed",
                ...point,
                button: "left",
                clickCount: 1,
              });
              if (action.hold_ms) {
                await this.waitOnTaskPage(session, action.hold_ms, performance.now() + action.hold_ms + 1000);
                await assertCurrentDocument("已投递鼠标按下");
              }
            } finally {
              await this.tabs.command(session, "Input.dispatchMouseEvent", {
                type: "mouseReleased",
                ...point,
                button: "left",
                clickCount: 1,
              });
            }
          }
        } else if (action.type === "press") {
          inputCommandStarted = true;
          await pressKey(this.tabs.command.bind(this.tabs), session, key);
        } else if (action.type === "fill") {
          const prepared = await this.tabs.command(session, "Runtime.callFunctionOn", {
            objectId: object.objectId,
            functionDeclaration: prepareFill.toString(),
            returnByValue: true,
          });
          if (prepared.exceptionDetails) throw fail("action_failed", "字段不可编辑");
          await assertObservedTarget();
          await assertCurrentDocument();
          inputCommandStarted = true;
          if ((prepared.result?.value as { select_all?: boolean } | undefined)?.select_all) {
            try {
              await this.tabs.command(session, "Input.dispatchKeyEvent", {
                type: "rawKeyDown",
                key: "a",
                code: "KeyA",
                windowsVirtualKeyCode: 65,
                modifiers: 2,
                commands: ["selectAll"],
              });
            } finally {
              await this.tabs.command(session, "Input.dispatchKeyEvent", {
                type: "keyUp",
                key: "a",
                code: "KeyA",
                windowsVirtualKeyCode: 65,
                modifiers: 2,
              });
            }
          }
          await assertObservedTarget();
          await assertCurrentDocument("已完成字段准备");
          if (action.text === "") {
            try {
              await this.tabs.command(session, "Input.dispatchKeyEvent", {
                type: "rawKeyDown",
                key: "Backspace",
                windowsVirtualKeyCode: 8,
              });
            } finally {
              await this.tabs.command(session, "Input.dispatchKeyEvent", {
                type: "keyUp",
                key: "Backspace",
                windowsVirtualKeyCode: 8,
              });
            }
          } else await this.tabs.command(session, "Input.insertText", { text: action.text });
        } else {
          response = await this.tabs.command(session, "Runtime.callFunctionOn", {
            objectId: object.objectId,
            functionDeclaration: `function(values){const validateSelect=${validateSelect.toString()};return (${selectValues.toString()}).call(this,values)}`,
            arguments: [{ value: action.values }],
            returnByValue: true,
          });
        }
        if (
          action.type === "select" &&
          !response.exceptionDetails &&
          typeof response.result?.value === "string"
        ) {
          // The final shared validation rejected before mutation or events.
          preparedSideEffects = false;
          throw fail("invalid_action", response.result.value);
        }
        if (action.type === "scroll") {
          const moved = (response.result?.value as { delta?: { x?: number; y?: number } } | undefined)?.delta;
          if (moved && moved.x === 0 && moved.y === 0) {
            preparedSideEffects = false;
            throw Object.assign(
              fail("scroll_no_effect", "滚动未产生任何位移；该容器可能已到边界，请改用其他元素或重新观察"),
              {
                status: "refused" as const,
                recovery: { action: "browser_observe" as const, task_tab: "open" as const },
              },
            );
          }
        }
        if (response.exceptionDetails)
          throw fail(
            "action_failed",
            pageException(response.exceptionDetails, "网页拒绝了 DOM 操作，请重新观察"),
          );
      } catch (caught) {
        delete session.observationBaseline;
        if (errorDetails(caught).code === "observation_target_changed")
          throw fail("stale_observation", errorDetails(caught).message);
        if (errorDetails(caught).code === "pointer_target_changed")
          throw Object.assign(errorDetails(caught), {
            status: "refused" as const,
            input_dispatched: false as const,
          });
        if (preparedSideEffects) {
          const error = uncertainOutcome(caught);
          if (native) Object.assign(error, { input_dispatched: inputCommandStarted ? "unknown" : false });
          throw error;
        }
        throw caught;
      } finally {
        if (readForm) form = await readForm();
        if (session.capturingTabs) session.childUrlDeadline = performance.now() + 5000;
        session.capturingTabs = false;
      }
      let verification: Result | undefined;
      if (params.verify) {
        try {
          verification = await this.wait(session, params.verify, true);
        } catch (caught) {
          verification = { matched: false, error: diagnostic(errorDetails(caught)) };
        }
      }
      const deadline = performance.now() + this.tabs.navigationTimeout;
      const receipt = await this.afterObservation(
        session,
        params,
        {
          executed: true,
          ...(native ? { input_dispatched: true } : {}),
          ...(form ? { form } : {}),
          ...(verification ? { verification } : {}),
          ...(verification
            ? { effect_verified: verification.matched === true }
            : submitting
              ? { effect_verified: null }
              : {}),
          route:
            action.type === "scroll"
              ? "dom_scroll"
              : native
                ? "cdp_input"
                : action.type === "select"
                  ? "select_value"
                  : "replace_value",
          ...(action.type === "scroll" ? { scroll: response.result?.value } : {}),
        },
        {
          deadline,
          targetBackendNodeId: target.backendNodeId,
          isCancelled,
          beforeObserve: async () => {
            await this.waitOnTaskPage(session, params.wait_after_ms ?? 0, deadline);
            await this.tabs.waitReady(session, deadline - performance.now());
          },
        },
      );
      if (!receipt.observation && invalidatedObservationId)
        receipt.invalidated_observation_id = invalidatedObservationId;
      return receipt;
    } finally {
      try {
        await this.tabs.command(
          session,
          "Runtime.releaseObjectGroup",
          { objectGroup },
          performance.now() + 500,
        );
      } catch {}
    }
  }
}
