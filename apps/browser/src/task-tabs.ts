/** Owns task tabs, debugger connections and cleanup across asynchronous browser events. */
import { BrowserCdp } from "./cdp.js";
import type { OperationError } from "@abridge/protocol";
import type { SemanticBaseline } from "./semantic.js";
import { fail, errorDetails } from "./types.js";
interface AXValue {
  relatedNodes?: { backendDOMNodeId?: number }[];
  sources?: {
    attribute?: string;
    nativeSource?: string;
    superseded?: boolean;
    value?: AXValue;
    nativeSourceValue?: AXValue;
    attributeValue?: AXValue;
  }[];
  value?: unknown;
}
export interface AXNode {
  childIds?: string[];
  nodeId?: string;
  parentId?: string;
  ignored?: boolean;
  backendDOMNodeId?: number;
  role?: AXValue;
  name?: AXValue;
  description?: AXValue;
  value?: AXValue;
  properties?: { name: string; value?: AXValue }[];
}
export interface CdpResults {
  "Accessibility.getPartialAXTree": { nodes?: AXNode[] };
  "Accessibility.getFullAXTree": { nodes?: AXNode[] };
  "Runtime.getProperties": { result?: { name: string; value?: { value?: unknown; objectId?: string } }[] };
  "Runtime.evaluate": {
    result?: { value?: unknown; objectId?: string };
    exceptionDetails?: unknown;
  };
  "DOM.describeNode": {
    node?: {
      attributes?: string[];
      backendNodeId?: number;
      frameId?: string;
      localName?: string;
      nodeName?: string;
      nodeType?: number;
    };
  };
  "DOM.getDocument": { root: { nodeId: number } };
  "DOM.querySelectorAll": { nodeIds: number[] };
  "DOM.resolveNode": { object?: { objectId?: string } };
  "Runtime.callFunctionOn": { result?: { value?: unknown; objectId?: string }; exceptionDetails?: unknown };
  "Input.dispatchMouseEvent": object;
  "Input.dispatchKeyEvent": object;
  "Input.insertText": object;
  "Runtime.terminateExecution": object;
  "Page.captureScreenshot": { data?: unknown };
  "Page.enable": object;
  "Runtime.enable": object;
  // Sent only while attaching an owned task tab. Not a page.cdp command.
  "Emulation.setFocusEmulationEnabled": object;
  "Runtime.releaseObjectGroup": object;
}
interface Observation {
  id: string;
  refs: Map<string, ObservedTarget>;
  revision: number;
  expires: number;
  url: string;
}
export interface ObservedTarget {
  backendNodeId: number;
  signature?: string | null;
}
interface AttachAttempt {
  promise: Promise<void>;
  cleanup?: Promise<void>;
}
interface OpenedTab {
  id: string;
  tab_id: number;
  url_omitted?: boolean;
  title?: string;
  url?: string;
  recovery?: { action: "browser_open" };
}
function captureOpenedTab(
  entry: OpenedTab,
  tab: Pick<chrome.tabs.Tab, "url" | "pendingUrl" | "title" | "status">,
) {
  const url = tab.url && tab.url !== "about:blank" ? tab.url : tab.pendingUrl;
  if (!url || !/^https?:\/\//i.test(url) || (entry.url && url !== entry.url)) return;
  if (url.length > 2000) {
    entry.url_omitted = true;
    return;
  }
  delete entry.url_omitted;
  entry.url = url;
  entry.recovery = { action: "browser_open" };
  if (tab.url === url && tab.status !== "loading" && tab.title) entry.title = tab.title.slice(0, 160);
}
export interface TaskTab {
  openedTabs?: OpenedTab[];
  capturingTabs?: boolean;
  childUrlDeadline?: number;
  invalidatedObservation?: { id: string; reason: string };
  // The main page keeps its session key. Other pages get an internal key of their own.
  id: string;
  sessionId: string;
  pageId: string;
  openerId?: string;
  blank?: boolean;
  tabId: number | null;
  observation: Observation | null;
  attached: boolean;
  revision: number;
  busy: boolean;
  lastOperationId?: string;
  snapshot?: {
    id: string;
    format: string;
    value: string | unknown[];
    url: string;
    truncated: boolean;
    coverage: string;
    selector?: string;
    frameSelector?: string;
  };
  denied?: boolean;
  dialog?: { type: string; message: string; defaultPrompt?: string };
  observationBaseline?: {
    state: SemanticBaseline;
    revision: number;
    url: string;
    expires: number;
  };
  creation?: Promise<void>;
  closing?: Promise<void>;
  attachAttempt?: AttachAttempt | null;
  waitCancel?: (() => void) | null;
  pendingCommands: Set<(error: Error) => void>;
}
export async function readBudget<T>(operation: () => Promise<T>, deadline?: number): Promise<T> {
  if (deadline === undefined) return operation();
  const remaining = deadline - performance.now();
  if (remaining <= 0) throw fail("observation_timeout", "观察未在时间预算内稳定；请再次观察，不要重复动作");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(fail("observation_timeout", "观察未在时间预算内稳定；请再次观察，不要重复动作")),
          remaining,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
export function missingTaskTab() {
  return Object.assign(fail("task_tab_missing", "当前任务页已不存在；使用 browser_open 创建任务页"), {
    recovery: { action: "browser_open" as const, task_tab: "missing" as const },
  });
}
export function diagnostic(error: ReturnType<typeof errorDetails>) {
  return { code: (error.code || "browser_error").slice(0, 100), message: error.message.slice(0, 2000) };
}
export function webURL(value: unknown) {
  let url;
  try {
    url = new URL(value as string);
  } catch {
    throw fail("invalid_url", "需要完整的 HTTP 或 HTTPS 地址");
  }
  if (!["http:", "https:"].includes(url.protocol)) throw fail("invalid_url", "仅支持 HTTP 和 HTTPS 页面");
  return url.href;
}
/** A failure after input may have reached the page: keep the task tab and let the caller observe. */
export function uncertainOutcome(caught: unknown) {
  const cause = diagnostic(errorDetails(caught));
  return Object.assign(fail("outcome_unknown", cause.message), {
    status: "outcome_unknown" as const,
    cause,
    recovery: { action: "browser_observe" as const, task_tab: "open" as const },
  });
}
export interface TaskTabOptions {
  navigationTimeout?: number;
  ownedTabs?: readonly number[];
  foregroundTabs?: boolean;
}

export class TaskTabs {
  readonly chrome: typeof chrome;
  readonly cdp: BrowserCdp;
  readonly navigationTimeout: number;
  private readonly foregroundTabs: boolean;
  private readonly taskRecords = new Map<string, TaskTab>();
  private generation = 0;
  private disposed = false;
  private readonly releaseListeners: (() => void)[] = [];
  private ownershipWrites = Promise.resolve();
  private readonly ownedTabIds = new Set<number>();
  private readonly closingTasks = new Map<string, TaskTab>();
  private readonly pendingOpens = new Map<string, { sessionId: string; cancelled: boolean }>();
  private readonly removingTabs = new Map<number, Promise<void>>();
  private readonly contexts = new Map<number, Map<string, number>>();
  get tasks(): ReadonlyMap<string, TaskTab> {
    return this.taskRecords;
  }
  get ownedTabs(): ReadonlySet<number> {
    return this.ownedTabIds;
  }
  get frameContexts(): ReadonlyMap<number, ReadonlyMap<string, number>> {
    return this.contexts;
  }
  constructor(
    chrome: typeof globalThis.chrome,
    { navigationTimeout = 15000, ownedTabs = [], foregroundTabs = false }: TaskTabOptions = {},
  ) {
    this.chrome = chrome;
    this.cdp = new BrowserCdp((page, method, params) =>
      this.command(page, method, params, performance.now() + this.navigationTimeout),
    );
    this.navigationTimeout = navigationTimeout;
    this.foregroundTabs = foregroundTabs;
    for (const tabId of ownedTabs) this.ownedTabIds.add(tabId);
    // The source navigation event also identifies target=_blank links with implicit noopener.
    const targetCreated = chrome.webNavigation?.onCreatedNavigationTarget;
    const onTargetCreated: Parameters<
      typeof chrome.webNavigation.onCreatedNavigationTarget.addListener
    >[0] = ({ sourceTabId, tabId, url }) => {
      for (const session of this.taskRecords.values()) {
        if (session.tabId !== sourceTabId) continue;
        // Chrome supplies the source even for noopener. A delayed popup belongs to the
        // task but is not attributed to an input that has already returned.
        if (this.ownedTabIds.has(tabId)) return;
        const child = this.reserve(session.sessionId, this.childKey());
        child.tabId = tabId;
        child.openerId = session.pageId;
        child.busy = false;
        this.ownedTabIds.add(tabId);
        void this.persistOwnership().catch(() => this.close(child.id, child).catch(() => {}));
        if (session.capturingTabs) {
          const entries = (session.openedTabs ??= []);
          if (entries.length >= 3) return;
          const entry: OpenedTab = { id: child.pageId, tab_id: tabId };
          captureOpenedTab(entry, { url });
          entries.push(entry);
        }
        return;
      }
    };
    targetCreated?.addListener(onTargetCreated);
    this.releaseListeners.push(() => targetCreated?.removeListener(onTargetCreated));
    const onUpdated: Parameters<typeof chrome.tabs.onUpdated.addListener>[0] = (id, change, tab) => {
      for (const session of this.taskRecords.values()) {
        const child = session.openedTabs?.find((entry) => entry.tab_id === id);
        if (!child || !tab || child.url_omitted) continue;
        // A new target may still be about:blank when the input receipt returns.
        const awaitingMetadata = performance.now() < (session.childUrlDeadline ?? 0);
        if (session.capturingTabs || awaitingMetadata) captureOpenedTab(child, tab);
      }
      for (const session of this.taskRecords.values())
        if (session.tabId === id && (change.status === "loading" || change.url)) {
          if (session.observation)
            session.invalidatedObservation = {
              id: session.observation.id,
              reason: change.url ? "页面地址已变化" : "页面开始重新加载",
            };
          session.observation = null;
          delete session.observationBaseline;
          session.revision++;
          if (change.url && change.url !== "about:blank") {
            try {
              webURL(change.url);
            } catch {
              session.denied = true;
            }
          }
        }
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    this.releaseListeners.push(() => chrome.tabs.onUpdated.removeListener(onUpdated));
    const onRemoved: Parameters<typeof chrome.tabs.onRemoved.addListener>[0] = (id) => {
      for (const session of this.taskRecords.values())
        if (session.openedTabs)
          session.openedTabs = session.openedTabs.filter((entry) => entry.tab_id !== id);
      this.cdp.forget(id);
      this.contexts.delete(id);
      this.ownedTabIds.delete(id);
      void this.persistOwnership().catch(() => {});
      for (const [key, session] of this.taskRecords)
        if (session.tabId === id) {
          this.taskRecords.delete(key);
          delete session.observationBaseline;
          this.interrupt(session, fail("session_closed", "任务页已关闭"));
        }
    };
    chrome.tabs.onRemoved.addListener(onRemoved);
    this.releaseListeners.push(() => chrome.tabs.onRemoved.removeListener(onRemoved));
    const onDetach: Parameters<typeof chrome.debugger.onDetach.addListener>[0] = (source) => {
      if (source.tabId !== undefined) {
        this.cdp.forget(source.tabId);
        this.contexts.delete(source.tabId);
      }
      for (const session of this.taskRecords.values())
        if (source.tabId === session.tabId!) {
          session.attached = false;
          delete session.dialog;
          session.observation = null;
          delete session.observationBaseline;
          session.revision++;
          this.interrupt(session, fail("stale_observation", "调试连接已断开，请重新观察"));
        }
    };
    chrome.debugger.onDetach.addListener(onDetach);
    this.releaseListeners.push(() => chrome.debugger.onDetach.removeListener(onDetach));
    const onEvent: Parameters<typeof chrome.debugger.onEvent.addListener>[0] = (source, method, params) => {
      if (source.tabId === undefined || !this.ownedTabIds.has(source.tabId)) return;
      this.cdp.event(source.tabId, method, params);
      const data = params as
        | {
            context?: { id?: number; auxData?: { frameId?: string; isDefault?: boolean } };
            executionContextId?: number;
          }
        | undefined;
      if (method === "Page.frameNavigated" || method === "Runtime.executionContextsCleared") {
        if (method === "Runtime.executionContextsCleared") this.contexts.delete(source.tabId);
        for (const session of this.taskRecords.values()) {
          if (session.tabId !== source.tabId) continue;
          if (session.observation)
            session.invalidatedObservation = { id: session.observation.id, reason: "文档版本已变化" };
          session.observation = null;
          delete session.observationBaseline;
          session.revision++;
        }
      } else if (method === "Runtime.executionContextCreated") {
        const context = data?.context;
        if (context?.auxData?.isDefault && context.auxData.frameId && typeof context.id === "number") {
          let contexts = this.contexts.get(source.tabId);
          if (!contexts) this.contexts.set(source.tabId, (contexts = new Map()));
          contexts.set(context.auxData.frameId, context.id);
        }
      } else if (method === "Runtime.executionContextDestroyed") {
        const contexts = this.contexts.get(source.tabId);
        for (const [frameId, contextId] of contexts ?? [])
          if (contextId === data?.executionContextId) contexts!.delete(frameId);
      } else if (method === "Page.javascriptDialogOpening") {
        const opened = params as { type?: unknown; message?: unknown; defaultPrompt?: unknown } | undefined;
        for (const session of this.taskRecords.values()) {
          if (session.tabId !== source.tabId) continue;
          session.dialog = {
            type: typeof opened?.type === "string" ? opened.type.slice(0, 40) : "",
            message: typeof opened?.message === "string" ? opened.message.slice(0, 2000) : "",
            ...(typeof opened?.defaultPrompt === "string"
              ? { defaultPrompt: opened.defaultPrompt.slice(0, 2000) }
              : {}),
          };
          // A modal dialog means the document is no longer what the model observed.
          session.observation = null;
          delete session.observationBaseline;
          session.revision++;
        }
      } else if (method === "Page.javascriptDialogClosed") {
        for (const session of this.taskRecords.values())
          if (session.tabId === source.tabId) delete session.dialog;
      }
    };
    chrome.debugger.onEvent?.addListener(onEvent);
    this.releaseListeners.push(() => chrome.debugger.onEvent?.removeListener(onEvent));
  }
  private interrupt(page: TaskTab, error: Error) {
    page.waitCancel?.();
    for (const reject of page.pendingCommands) reject(error);
  }
  private reserve(sessionId: string, id: string): TaskTab {
    const page: TaskTab = {
      id,
      sessionId,
      pageId: "pg_" + crypto.randomUUID(),
      tabId: null,
      observation: null,
      attached: false,
      revision: 0,
      busy: true,
      pendingCommands: new Set(),
    };
    this.taskRecords.set(id, page);
    return page;
  }
  private childKey() {
    return "\0" + crypto.randomUUID();
  }
  pages(sessionId: string) {
    return [...this.taskRecords.values()].filter((page) => page.sessionId === sessionId);
  }
  page(sessionId: string, pageId?: string) {
    if (pageId === undefined) return this.taskRecords.get(sessionId);
    const page = this.pages(sessionId).find((item) => item.pageId === pageId);
    if (!page) throw fail("page_closed", "该页面已关闭或不属于当前任务，请重新列出任务页");
    return page;
  }
  newPage(
    sessionId: string,
    url: string | undefined,
    isCancelled = () => false,
    onExecutionStart: (page: TaskTab) => void = () => {},
  ) {
    return this.open(
      this.childKey(),
      url === undefined ? "about:blank" : webURL(url),
      isCancelled,
      onExecutionStart,
      async (page, cancelled) => {
        if (url !== undefined) {
          try {
            await this.waitReady(page);
          } catch (error) {
            const code = errorDetails(error).code;
            if (code !== "navigation_pending")
              throw await this.uncertainFailure(page, error, code === "invalid_url");
          }
        }
        if (cancelled() || this.taskRecords.get(page.id) !== page)
          throw await this.uncertainFailure(page, fail("session_closed", "创建页面期间任务已结束"));
        return { id: page.pageId };
      },
      sessionId,
    );
  }
  private async persistOwnership() {
    if (!this.chrome.storage?.session) return;
    const ids = [...this.ownedTabIds];
    this.ownershipWrites = this.ownershipWrites
      .catch(() => {})
      .then(() => this.chrome.storage.session.set({ owned_task_tabs: ids }));
    await this.ownershipWrites;
  }
  command<M extends keyof CdpResults>(
    session: TaskTab,
    method: M,
    params?: Record<string, unknown>,
    deadline?: number,
    onSubmit?: () => void,
  ): Promise<CdpResults[M]>;
  command(
    session: TaskTab,
    method: string,
    params: Record<string, unknown>,
    deadline?: number,
  ): Promise<object | undefined>;
  async command(
    session: TaskTab,
    method: string,
    params: Record<string, unknown> = {},
    deadline?: number,
    onSubmit?: () => void,
  ): Promise<object | undefined> {
    if (this.taskRecords.get(session.id) !== session) throw fail("session_closed", "任务已结束");
    // A renderer blocked in synchronous JS may never return a command receipt.
    // Reject only this page's outstanding work when it closes or detaches.
    let interrupt: ((error: Error) => void) | undefined;
    let result: object | undefined;
    try {
      result = await readBudget(
        () =>
          new Promise<object | undefined>((resolve, reject) => {
            interrupt = reject;
            session.pendingCommands.add(reject);
            onSubmit?.();
            this.chrome.debugger.sendCommand({ tabId: session.tabId! }, method, params).then(resolve, reject);
          }),
        deadline,
      );
    } finally {
      if (interrupt) session.pendingCommands.delete(interrupt);
    }
    if (this.taskRecords.get(session.id) !== session) throw fail("session_closed", "任务已结束");
    return result;
  }
  async valid(session: TaskTab, deadline?: number) {
    if (!session || this.taskRecords.get(session.id) !== session) throw missingTaskTab();
    let tab: chrome.tabs.Tab;
    try {
      tab = await readBudget(() => this.chrome.tabs.get(session.tabId!), deadline);
    } catch (error) {
      if (errorDetails(error).code === "observation_timeout") throw error;
      throw missingTaskTab();
    }
    if (this.taskRecords.get(session.id) !== session) throw fail("session_closed", "任务已结束");
    if (session.denied) throw fail("invalid_url", "任务重定向到了禁止访问的页面");
    if (!session.blank || tab.url !== "about:blank") webURL(tab.url);
    return tab;
  }
  private cleanupAttach(session: TaskTab, attempt: AttachAttempt) {
    if (attempt.cleanup) return attempt.cleanup;
    // Keep the attempt reserved through cleanup. A later same-session setup
    // waits for it, so a late detach cannot race a newly established debugger.
    attempt.cleanup = attempt.promise
      .then(
        async () => {
          if (
            session.attachAttempt !== attempt ||
            [...this.taskRecords.values()].some((item) => item !== session && item.tabId === session.tabId!)
          )
            return;
          try {
            await this.chrome.debugger.detach?.({ tabId: session.tabId! });
          } catch {}
        },
        () => {},
      )
      .finally(() => {
        if (session.attachAttempt === attempt) session.attachAttempt = null;
      });
    return attempt.cleanup;
  }
  private focusCommandMissing(caught: unknown): boolean {
    const details = errorDetails(caught);
    // Timeout, cancellation and a dropped debugger session still fail this attach.
    if (
      details.code === "observation_timeout" ||
      details.code === "session_closed" ||
      details.code === "operation_cancelled" ||
      details.code === "stale_observation"
    )
      return false;
    let protocolCode: number | undefined;
    let message = details.message;
    if (caught && typeof caught === "object") {
      const raw = caught as { code?: unknown; message?: unknown };
      if (typeof raw.code === "number") protocolCode = raw.code;
      if (typeof raw.message === "string") message = raw.message;
    }
    if (message.startsWith("{")) {
      try {
        const body = JSON.parse(message) as { code?: unknown; message?: unknown };
        if (typeof body.code === "number") protocolCode = body.code;
        if (typeof body.message === "string") message = body.message;
      } catch {
        // The debugger returned a sentence rather than a JSON error.
      }
    }
    // -32601 is the JSON-RPC code for "Method not found".
    if (protocolCode === -32601) return true;
    return /wasn't found|\bmethod not found\b|\bnot supported\b|\bunsupported\b/i.test(message);
  }
  private async enableTaskPageFocus(session: TaskTab, deadline?: number): Promise<void> {
    // The task tab stays inactive. This only changes the visibility and focus
    // that this debugged page reports to its own scripts.
    try {
      await this.command(session, "Emulation.setFocusEmulationEnabled", { enabled: true }, deadline);
    } catch (caught) {
      if (!this.focusCommandMissing(caught)) throw caught;
    }
  }
  async attach(session: TaskTab, deadline?: number): Promise<void> {
    if (session.attached) return;
    let attempt = session.attachAttempt;
    if (attempt?.cleanup) {
      await readBudget(() => attempt!.cleanup!, deadline);
      if (this.taskRecords.get(session.id) !== session)
        throw fail("session_closed", "连接调试器期间任务已结束");
      return this.attach(session, deadline);
    }
    if (!attempt) {
      attempt = {
        promise: Promise.resolve().then(() => {
          if (this.taskRecords.get(session.id) !== session)
            throw fail("session_closed", "连接调试器期间任务已结束");
          return this.chrome.debugger.attach({ tabId: session.tabId! }, "1.3");
        }),
      };
      session.attachAttempt = attempt;
    }
    try {
      await readBudget(() => attempt.promise, deadline);
      if (this.taskRecords.get(session.id) !== session)
        throw fail("session_closed", "连接调试器期间任务已结束");
      await this.command(session, "Page.enable", {}, deadline);
      await this.command(session, "Runtime.enable", {}, deadline);
      await this.enableTaskPageFocus(session, deadline);
      session.attached = true;
      if (session.attachAttempt === attempt) session.attachAttempt = null;
    } catch (caught) {
      const error = errorDetails(caught);
      void this.cleanupAttach(session, attempt);
      throw error;
    }
  }
  async waitReady(session: TaskTab, timeoutMilliseconds = this.navigationTimeout): Promise<chrome.tabs.Tab> {
    return new Promise<chrome.tabs.Tab>((resolve, reject) => {
      let settled = false,
        checking = false;
      const finish = (error?: unknown, tab?: chrome.tabs.Tab) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        clearInterval(poll);
        this.chrome.tabs.onUpdated.removeListener(updated);
        if (session.waitCancel === cancel) session.waitCancel = null;
        if (error) reject(error);
        else resolve(tab!);
      };
      const cancel = () => finish(fail("session_closed", "导航期间任务已结束"));
      const check = async () => {
        if (checking || settled) return;
        checking = true;
        try {
          if (this.taskRecords.get(session.id) !== session) return cancel();
          const tab = await this.chrome.tabs.get(session.tabId!);
          if (this.taskRecords.get(session.id) !== session) return cancel();
          if (session.denied) throw fail("invalid_url", "任务重定向到了禁止访问的页面");
          if (tab.pendingUrl) {
            webURL(tab.pendingUrl);
            return;
          }
          if (tab.status === "loading") return;
          webURL(tab.url);
          finish(null, tab);
        } catch (caught) {
          const error = errorDetails(caught);
          finish(error);
        } finally {
          checking = false;
        }
      };
      const updated = (tabId: number) => {
        if (tabId === session.tabId!) void check();
      };
      const timeout = setTimeout(
        () =>
          finish(
            fail("navigation_pending", "页面仍在加载；继续 browser_observe 检查同一任务页，不要重新打开"),
          ),
        Math.max(1, Math.min(this.navigationTimeout, timeoutMilliseconds)),
      );
      const poll = setInterval(() => {
        void check();
      }, 100);
      session.waitCancel = cancel;
      this.chrome.tabs.onUpdated.addListener(updated);
      void check(); // Read after subscribing to cover completion before listener registration.
    });
  }
  async open<T>(
    id: string,
    url: string,
    isCancelled: () => boolean,
    onExecutionStart: (page: TaskTab) => void,
    run: (session: TaskTab, cancelled: () => boolean) => Promise<T>,
    sessionId = this.taskRecords.get(id)?.sessionId ?? id,
  ): Promise<T> {
    if (this.disposed) throw fail("session_closed", "浏览器运行时已关闭");
    const generation = this.generation;
    if (this.taskRecords.get(id)?.busy || this.pendingOpens.has(id))
      throw fail("session_busy", "同一会话操作仍在进行");
    const opening = { sessionId, cancelled: false };
    this.pendingOpens.set(id, opening);
    const cancelled = () => opening.cancelled || isCancelled();
    try {
      const closing = this.closingTasks.get(id);
      if (closing?.closing) await closing.closing;
      if (!this.taskRecords.has(id)) {
        await Promise.all([...this.closingTasks.values()].map((item) => item.closing));
        if (
          [...this.ownedTabIds].some(
            (tabId) => ![...this.taskRecords.values()].some((item) => item.tabId === tabId),
          )
        )
          throw fail("cleanup_failed", "仍有任务标签待清理，请先停止任务");
      }
      if (generation !== this.generation || cancelled()) throw fail("session_closed", "任务已停止");
      if (this.taskRecords.get(id)?.busy) throw fail("session_busy", "同一会话操作仍在进行");
      const session = await this.navigate(sessionId, id, url, cancelled, onExecutionStart);
      try {
        return await run(session, cancelled);
      } finally {
        session.busy = false;
      }
    } finally {
      if (this.pendingOpens.get(id) === opening) this.pendingOpens.delete(id);
    }
  }
  private async navigate(
    sessionId: string,
    id: string,
    url: string,
    isCancelled: () => boolean,
    onExecutionStart: (page: TaskTab) => void,
  ): Promise<TaskTab> {
    const generation = this.generation;
    let session = this.taskRecords.get(id);
    if (!session) {
      // Reserve before the await so simultaneous opens cannot create two tabs.
      session = this.reserve(sessionId, id);
      session.blank = url === "about:blank";
      try {
        const reserved = session;
        onExecutionStart(session);
        session.creation = this.chrome.tabs.create({ url, active: this.foregroundTabs }).then((tab) => {
          if (tab.id === undefined) throw fail("invalid_tab", "浏览器未返回任务标签标识");
          reserved.tabId = tab.id;
          this.ownedTabIds.add(tab.id);
        });
        await session.creation;
        if (generation !== this.generation || this.taskRecords.get(id) !== session || isCancelled()) {
          throw Object.assign(fail("session_closed", "创建期间任务已结束；不要重放"), {
            status: "outcome_unknown" as const,
          });
        }
        await this.persistOwnership();
        if (isCancelled())
          throw Object.assign(fail("operation_cancelled", "创建期间任务已取消；不要重放"), {
            status: "outcome_unknown" as const,
          });
      } catch (caught) {
        const error = errorDetails(caught);
        try {
          await this.close(id, session);
        } catch (cleanup) {
          throw await this.uncertainFailure(
            session,
            Object.assign(error, { cleanup_error: diagnostic(errorDetails(cleanup)) }),
          );
        }
        if (error.status === "outcome_unknown")
          error.recovery = { action: "browser_open", task_tab: "closed" };
        throw error;
      }
    } else {
      session.busy = true;
      if (session.observation)
        session.invalidatedObservation = {
          id: session.observation.id,
          reason: "页面已开始导航",
        };
      session.observation = null;
      delete session.observationBaseline;
      session.revision++;
      session.denied = false;
      session.blank = false;
      session.openedTabs = undefined;
      try {
        onExecutionStart(session);
        await this.chrome.tabs.update(session.tabId!, this.foregroundTabs ? { url, active: true } : { url });
        if (isCancelled()) throw fail("operation_cancelled", "导航期间任务已取消；不要重放");
      } catch (caught) {
        session.busy = false;
        throw uncertainOutcome(caught);
      }
    }
    return session;
  }
  /** Best-effort current page identity for error bodies; never throws. */
  async pageState(
    session: TaskTab,
    deadline?: number,
  ): Promise<{ url?: string; title?: string } | undefined> {
    if (session.tabId === null) return undefined;
    try {
      const tab = await readBudget(() => this.chrome.tabs.get(session.tabId!), deadline);
      if (this.taskRecords.get(session.id) !== session || session.denied) return undefined;
      if (tab.url !== "about:blank") webURL(tab.url);
      return { url: tab.url?.slice(0, 2000), title: tab.title?.slice(0, 200) };
    } catch {
      return undefined;
    }
  }
  async uncertainFailure(session: TaskTab, caught: unknown, definite = false) {
    const cause = diagnostic(errorDetails(caught));
    let cleanupError: OperationError["cleanup_error"];
    try {
      await this.close(session.id, session);
    } catch (error) {
      cleanupError = diagnostic(errorDetails(error));
    }
    return Object.assign(fail(definite ? cause.code : "outcome_unknown", cause.message), {
      status: definite ? ("failed" as const) : ("outcome_unknown" as const),
      cause,
      ...(cleanupError ? { cleanup_error: cleanupError } : {}),
      recovery: {
        action: cleanupError ? ("stop" as const) : ("browser_open" as const),
        task_tab: cleanupError ? ("cleanup_failed" as const) : ("closed" as const),
      },
    });
  }
  private removeOwned(tabId: number): Promise<void> {
    const existing = this.removingTabs.get(tabId);
    if (existing) return existing;
    const removing = Promise.resolve()
      .then(async () => {
        if (!this.ownedTabIds.has(tabId)) return;
        this.contexts.delete(tabId);
        try {
          await this.chrome.tabs.remove(tabId);
        } catch {
          let exists = true;
          try {
            await this.chrome.tabs.get(tabId);
          } catch (caught) {
            exists =
              this.ownedTabIds.has(tabId) &&
              !/No tab with id|Missing tab|Invalid tab ID/i.test(errorDetails(caught).message);
          }
          if (exists) {
            await this.persistOwnership();
            throw fail("cleanup_failed", "任务标签关闭失败，已保留待清理记录");
          }
        }
        this.ownedTabIds.delete(tabId);
        await this.persistOwnership();
      })
      .finally(() => {
        this.removingTabs.delete(tabId);
      });
    this.removingTabs.set(tabId, removing);
    return removing;
  }
  close(id: string, expected?: TaskTab): Promise<void> {
    if (!expected) {
      for (const opening of this.pendingOpens.values())
        if (opening.sessionId === id) opening.cancelled = true;
      const all = [
        ...this.pages(id),
        ...[...this.closingTasks.values()].filter((page) => page.sessionId === id),
      ];
      return Promise.allSettled(all.map((page) => this.close(page.id, page))).then((results) => {
        const failed = results.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
      });
    }
    const session = expected;
    if (session.closing) return session.closing;
    if (this.taskRecords.get(id) !== expected) return Promise.resolve();
    this.taskRecords.delete(id);
    if (session.tabId !== null) this.cdp.forget(session.tabId);
    session.observation = null;
    delete session.observationBaseline;
    this.interrupt(session, fail("session_closed", "任务页已关闭"));
    this.closingTasks.set(id, session);
    session.closing = Promise.resolve()
      .then(async () => {
        // Creation may still be in flight when stop/cancel retires the session.
        await session.creation?.catch(() => {});
        if (session.tabId !== null) await this.removeOwned(session.tabId);
      })
      .then(() => {
        if (this.closingTasks.get(id) === session) this.closingTasks.delete(id);
      });
    return session.closing;
  }
  async stop() {
    this.generation++;
    for (const opening of this.pendingOpens.values()) opening.cancelled = true;
    const closing = [...this.taskRecords.values()].map((session) => this.close(session.id, session));
    closing.push(...[...this.closingTasks.values()].map((session) => session.closing!));
    await Promise.allSettled([...closing, ...[...this.ownedTabIds].map((id) => this.removeOwned(id))]);
    // A prior failed close remains observable until stop explicitly retries it.
    await this.persistOwnership();
    if (this.ownedTabIds.size) throw fail("cleanup_failed", "部分任务标签仍待清理，已保留记录");
    this.closingTasks.clear();
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    try {
      await this.stop();
    } finally {
      for (const release of this.releaseListeners.splice(0)) release();
    }
  }
}
