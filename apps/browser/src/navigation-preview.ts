import type { NavigationNetworkEvent } from "./cdp.js";
import type { TaskTab, TaskTabs } from "./task-tabs.js";

const MAX_SETTLE_MS = 2500;
const OBSERVATION_RESERVE_MS = 800;
const QUIET_MS = 275;
const POLL_MS = 75;
const COMMAND_MS = 250;
const MAX_TRACKED_REQUESTS = 64;
const CONTENT_REQUESTS = new Set(["Script", "XHR", "Fetch"]);

// A completed document can still be fetching its first controls and data. Admit a
// short wait only when the document declares busy or has recent post-parse activity.
function captureNavigationActivity(recentMs: number) {
  const busy = Array.from(document.querySelectorAll('[aria-busy="true"]'))
    .slice(0, 8)
    .some((node) => node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
  const resources = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
  let latest = 0;
  for (const resource of resources.slice(-64)) {
    if (resource.responseEnd <= latest) continue;
    if (!["script", "fetch", "xmlhttprequest"].includes(resource.initiatorType)) continue;
    if (new URL(resource.name, location.href).origin === location.origin) latest = resource.responseEnd;
  }
  return { busy, recent: latest > 0 && performance.now() - latest <= recentMs, latest };
}

function documentAddress(raw: unknown): string | undefined {
  if (typeof raw !== "string") return;
  try {
    const url = new URL(raw);
    url.hash = "";
    return url.href;
  } catch {}
}

/** Best-effort settling before the direct navigation preview, never a claim about app success. */
export async function waitForNavigationContent(
  tabs: TaskTabs,
  session: TaskTab,
  url: string,
  deadline: number,
  isCancelled: () => boolean,
  pause: (ms: number, deadline: number) => Promise<void>,
): Promise<void> {
  const until = Math.min(deadline - OBSERVATION_RESERVE_MS, performance.now() + MAX_SETTLE_MS);
  if (until - performance.now() < QUIET_MS || isCancelled()) return;
  const revision = session.revision;
  const current = () => !isCancelled() && session.attached && session.revision === revision;
  const commandDeadline = () => Math.min(until, performance.now() + COMMAND_MS);
  async function activity() {
    const reply = await tabs.command(
      session,
      "Runtime.evaluate",
      { expression: `(${captureNavigationActivity.toString()})(${QUIET_MS})`, returnByValue: true },
      commandDeadline(),
    );
    return reply.result?.value as { busy?: unknown; recent?: unknown; latest?: unknown } | undefined;
  }

  if (!current()) return;
  const initial = await activity();
  let busy = initial?.busy === true;
  if (!current() || (!busy && initial?.recent !== true)) return;
  let latest = typeof initial?.latest === "number" ? initial.latest : 0;

  const address = documentAddress(url);
  const origin = new URL(url).origin;
  const pending = new Set<string>();
  let overflow = false;
  let lastActivity = performance.now();
  function track(event: NavigationNetworkEvent) {
    const request = event.request;
    if (
      request &&
      typeof request.type === "string" &&
      CONTENT_REQUESTS.has(request.type) &&
      documentAddress(request.documentURL) === address &&
      documentAddress(request.url)?.startsWith(`${origin}/`)
    ) {
      if (pending.size < MAX_TRACKED_REQUESTS) pending.add(event.requestId);
      else overflow = true;
      lastActivity = performance.now();
    } else if (pending.delete(event.requestId)) {
      // Includes a redirect out of the admitted request scope.
      lastActivity = performance.now();
    }
  }

  const release = await tabs.cdp.watchNavigationNetwork(session, track, (page, name, params) =>
    tabs.command(page, name, params, Math.min(deadline, performance.now() + COMMAND_MS)),
  );
  try {
    while (current() && performance.now() < until) {
      const now = performance.now();
      if (!busy && !overflow && pending.size === 0 && now - lastActivity >= QUIET_MS) break;
      await pause(Math.min(POLL_MS, until - now), until + 1);
      if ((busy || pending.size === 0) && current() && performance.now() < until) {
        const observed = await activity();
        busy = observed?.busy === true;
        // Resource Timing can see requests that were already in flight when CDP Network was enabled.
        if (typeof observed?.latest === "number" && observed.latest > latest) {
          latest = observed.latest;
          lastActivity = performance.now();
        }
      }
    }
  } finally {
    await release().catch(() => {});
  }
}
