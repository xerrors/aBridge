import { cdpCommandSchema, cdpHandleSchema, cdpSubscriptionSchema } from "@abridge/protocol";
import type { TaskTab } from "./task-tabs.js";
import { fail } from "./types.js";

type Fields = Record<string, unknown>;
export type SendCommand = (page: TaskTab, name: string, params: Fields) => Promise<object | undefined>;
export type NavigationNetworkEvent = {
  requestId: string;
  request?: { type: unknown; documentURL: unknown; url: unknown };
};
interface Watch {
  session: string;
  page: TaskTab;
  name: string;
  matches: (url: string) => boolean;
  events: Fields[];
  dropped: number;
}

// Only '*' is special. A glob is not a user-supplied regular expression.
function urlFilter(pattern?: string) {
  if (!pattern) return () => true;
  const parts = pattern.split(/\*+/);
  const first = parts.shift()!;
  const last = parts.pop();
  if (last === undefined) return (url: string) => url === first;
  return (url: string) => {
    if (!url.startsWith(first) || !url.endsWith(last)) return false;
    let offset = first.length;
    for (const part of parts) {
      const index = url.indexOf(part, offset);
      if (index < 0) return false;
      offset = index + part.length;
    }
    return offset <= url.length - last.length;
  };
}

function metadata(name: string, params: Fields): Fields {
  if (!name.startsWith("Network.")) return params;
  // Network events can contain cookies, headers and request bodies. Collect metadata only.
  const request = params.request as Fields | undefined;
  const response = params.response as Fields | undefined;
  return {
    requestId: params.requestId,
    type: params.type,
    timestamp: params.timestamp,
    url: response?.url ?? request?.url,
    method: request?.method,
    status: response?.status,
    mimeType: response?.mimeType,
    errorText: params.errorText,
  };
}

/** A consumer owns a queue, never the debugger connection. Page events are already enabled by TaskTabs. */
export class BrowserCdp {
  private readonly watches = new Map<string, Watch>();
  private readonly navigationWatches = new Map<
    number,
    { page: TaskTab; receive: (event: NavigationNetworkEvent) => void }
  >();
  constructor(private readonly send: SendCommand) {}

  async run(session: string, page: TaskTab, method: string, params: Fields): Promise<Fields> {
    if (method === "cdp") {
      const command = cdpCommandSchema.safeParse(params);
      if (!command.success) throw fail("unsupported_method", "Use help('page.cdp') for supported commands");
      const result = await this.send(page, command.data.name, command.data.params);
      if (result && JSON.stringify(result).length > 24000)
        throw fail("result_too_large", "CDP result exceeds 24,000 characters. Request a smaller scope.");
      return { ...result };
    }
    if (method === "subscribe") {
      const input = cdpSubscriptionSchema.safeParse(params);
      if (!input.success) throw fail("unsupported_method", "Use help('page.cdp') for supported events");
      const {
        name,
        params: { url },
      } = input.data;
      if (url && !["Network.responseReceived", "Network.requestWillBeSent"].includes(name))
        throw fail("invalid_params", "URL filters require a request or response event");
      if (this.watches.size >= 64) throw fail("request_limit", "Close an unused subscription");
      const id = crypto.randomUUID();
      const enable = name.startsWith("Network.") && !this.hasNetwork(page);
      this.watches.set(id, { session, page, name, matches: urlFilter(url), events: [], dropped: 0 });
      try {
        if (enable) await this.send(page, "Network.enable", {});
        if (!this.watches.has(id)) throw fail("subscription_closed", "Debugger detached");
        return { subscription_id: id };
      } catch (error) {
        this.watches.delete(id);
        throw error;
      }
    }
    const handle = cdpHandleSchema.safeParse(params);
    if (!handle.success) throw fail("invalid_params", "Missing subscription ID");
    const id = handle.data.subscription_id;
    const watch = this.watches.get(id);
    if (!watch && method === "unsubscribe") return { closed: true };
    if (!watch || watch.page !== page || watch.session !== session)
      throw fail("subscription_closed", "Subscription does not belong to this page or has ended");
    if (method === "unsubscribe") {
      await this.close(id, watch);
      return { closed: true };
    }
    if (method !== "events") throw fail("unsupported_method", "Unknown browser method");
    const { events, dropped } = watch;
    watch.events = [];
    watch.dropped = 0;
    return { events, dropped };
  }

  event(tabId: number, name: string, params?: object) {
    const navigationWatch = this.navigationWatches.get(tabId);
    const data = params as Fields | undefined;
    if (navigationWatch && typeof data?.requestId === "string") {
      if (name === "Network.requestWillBeSent")
        navigationWatch.receive({
          requestId: data.requestId,
          request: {
            type: data.type,
            documentURL: data.documentURL,
            url: (data.request as Fields | undefined)?.url,
          },
        });
      else if (name === "Network.loadingFinished" || name === "Network.loadingFailed")
        navigationWatch.receive({ requestId: data.requestId });
    }
    for (const watch of this.watches.values()) {
      if (watch.page.tabId !== tabId || watch.name !== name) continue;
      const data = metadata(name, (params ?? {}) as Fields);
      if (!watch.matches(String(data.url ?? ""))) continue;
      if (JSON.stringify(data).length > 8192) {
        watch.dropped++;
        continue;
      }
      if (watch.events.length === 64) {
        watch.events.shift();
        watch.dropped++;
      }
      watch.events.push(data);
    }
  }
  subscriptions(session: string) {
    return [...this.watches]
      .filter(([, watch]) => watch.session === session)
      .map(([id, watch]) => ({ id, name: watch.name, page_id: watch.page.pageId }));
  }

  private hasNetwork(page: TaskTab) {
    return (
      this.navigationWatches.get(page.tabId!)?.page === page ||
      [...this.watches.values()].some((w) => w.page === page && w.name.startsWith("Network."))
    );
  }

  /** A navigation preview shares the page's existing Network domain with SDK subscribers. */
  async watchNavigationNetwork(
    page: TaskTab,
    receive: (event: NavigationNetworkEvent) => void,
    send: SendCommand,
  ): Promise<() => Promise<void>> {
    const tabId = page.tabId!;
    if (this.navigationWatches.has(tabId)) throw fail("session_busy", "页面导航预览尚未结束");
    const enable = !this.hasNetwork(page);
    const watch = { page, receive };
    this.navigationWatches.set(tabId, watch);
    const release = async () => {
      if (this.navigationWatches.get(tabId) !== watch) return;
      this.navigationWatches.delete(tabId);
      if (page.attached && !this.hasNetwork(page)) await send(page, "Network.disable", {});
    };
    try {
      if (enable) await send(page, "Network.enable", {});
      return release;
    } catch (error) {
      await release().catch(() => {});
      throw error;
    }
  }
  private async close(id: string, watch: Watch) {
    this.watches.delete(id);
    if (!watch.name.startsWith("Network.") || this.hasNetwork(watch.page)) return;
    try {
      await this.send(watch.page, "Network.disable", {});
    } catch (error) {
      // A detached debugger has already released the domain.
      if (watch.page.attached) throw error;
    }
  }
  async reset(session: string) {
    let discarded = 0;
    const closing: Promise<void>[] = [];
    for (const [id, watch] of this.watches) {
      if (watch.session !== session) continue;
      discarded += watch.events.length;
      closing.push(this.close(id, watch));
    }
    // Drop all queues even when one page has already lost its debugger.
    const results = await Promise.allSettled(closing);
    const failures = results.filter((result) => result.status === "rejected").length;
    return {
      unread_events_discarded: discarded,
      ...(failures ? { network_disable_failures: failures } : {}),
    };
  }
  forget(tabId: number) {
    this.navigationWatches.delete(tabId);
    for (const [id, watch] of this.watches) if (watch.page.tabId === tabId) this.watches.delete(id);
  }
}
