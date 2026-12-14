import { test } from "node:test";
import { runInNewContext } from "node:vm";
import assert from "node:assert/strict";
import { BrowserBridge } from "../src/bridge.ts";
import {
  captureContent,
  capturePageEvidence,
  hitsInputTarget,
  prepareInput,
  validateInput,
  validateSelect,
  selectValues,
  scrollElement,
} from "../src/page-tools.ts";
function fixture(foregroundTabs) {
  const event = () => ({
    listeners: [],
    addListener(fn) {
      this.listeners.push(fn);
    },
    removeListener(fn) {
      this.listeners = this.listeners.filter((item) => item !== fn);
    },
    emit(...args) {
      for (const fn of this.listeners) fn(...args);
    },
  });
  const tabs = new Map([[1, { id: 1, url: "https://personal.example/", title: "Personal" }]]),
    calls = [],
    removed = [];
  let next = 2,
    sequence = 0,
    now = 1000,
    rejectWrite = false;
  const chrome = {
    webNavigation: { onCreatedNavigationTarget: event() },
    tabs: {
      onUpdated: event(),
      onRemoved: event(),
      async create(params) {
        calls.push(["create", params]);
        const tab = { id: next++, url: params.url, title: "Task" };
        tabs.set(tab.id, tab);
        return tab;
      },
      async get(id) {
        if (!tabs.has(id)) throw Error("Missing tab");
        return tabs.get(id);
      },
      async update(id, params) {
        calls.push(["update", id, params]);
        tabs.get(id).url = params.url;
        chrome.tabs.onUpdated.emit(id, { status: "loading" });
        return tabs.get(id);
      },
      async remove(id) {
        removed.push(id);
        tabs.delete(id);
        chrome.tabs.onRemoved.emit(id);
      },
    },
    debugger: {
      onDetach: event(),
      onEvent: event(),
      async attach(target) {
        calls.push(["attach", target]);
      },
      async sendCommand(target, method, params) {
        calls.push([method, target, params]);
        if (method === "Accessibility.getFullAXTree")
          return {
            nodes: [
              { backendDOMNodeId: 99, role: { value: "button" }, name: { value: "Save" }, ignored: false },
              { backendDOMNodeId: 100, role: { value: "textbox" }, name: { value: "Name" } },
            ],
          };
        if (method === "Runtime.evaluate")
          return {
            result: { value: { text: "Save\nName", truncated: false, base_uri: "https://example.com/" } },
          };
        if (method === "DOM.resolveNode") return { object: { objectId: "internal-node-99" } };
        if (method === "Input.dispatchMouseEvent" && rejectWrite) throw Error("Transport lost");
        if (
          method === "Runtime.callFunctionOn" &&
          params.functionDeclaration.includes("captureReferenceGuard")
        )
          return { result: { value: null } };
        if (method === "Runtime.callFunctionOn" && params.functionDeclaration.includes("canReadValue"))
          return { result: { value: true } };
        if (method === "Runtime.callFunctionOn" && params.functionDeclaration.includes("pointerStillHits"))
          return { result: { value: true } };
        if (method === "Runtime.callFunctionOn") return { result: { value: { x: 10, y: 10 } } };
        if (method === "Page.captureScreenshot") return { data: "YWJj" };
        return {};
      },
    },
  };
  const bridge = new BrowserBridge(chrome, { now: () => now, foregroundTabs });
  const request = (method, session_id = "s1", params = {}, allowLargeEvaluationReceipt = false) =>
    bridge.dispatch({
      id: `request-${++sequence}`,
      method,
      session_id,
      params: method === "act" ? { wait_after_ms: 0, ...params } : params,
      allowLargeEvaluationReceipt,
    });
  return {
    bridge,
    chrome,
    calls,
    removed,
    tabs,
    request,
    advance: (milliseconds = 60000) => {
      now += milliseconds;
    },
    rejectWrite: () => {
      rejectWrite = true;
    },
  };
}
test("owns background task tabs, reuses only that tab, closes only task resources", async () => {
  const f = fixture();
  const first = await f.request("open", "s1", { url: "https://work.example/" });
  assert.equal(first.result.tab_id, 2);
  assert.equal(f.calls[0][1].active, false);
  await f.request("open", "s1", { url: "https://work.example/next" });
  assert.deepEqual(
    f.calls.find(([method]) => method === "update"),
    ["update", 2, { url: "https://work.example/next" }],
  );
  assert.equal(f.tabs.size, 2);
  await f.request("open", "s2", { url: "https://other.example/" });
  await f.request("close");
  assert.deepEqual(f.removed, [2]);
  await f.request("stop");
  assert.deepEqual(f.removed, [2, 3]);
  assert.equal(f.tabs.get(1).url, "https://personal.example/");
});
test("foreground navigation activates the same owned tab across sessions", async () => {
  const f = fixture(true);
  await f.request("open", "s1", { url: "https://work.example/" });
  await f.request("open", "s2", { url: "https://other.example/" });
  await f.request("open", "s1", { url: "https://work.example/next" });
  assert.deepEqual(
    f.calls.filter(([method]) => method === "create" || method === "update"),
    [
      ["create", { url: "https://work.example/", active: true }],
      ["create", { url: "https://other.example/", active: true }],
      ["update", 2, { url: "https://work.example/next", active: true }],
    ],
  );
  assert.equal(f.tabs.get(3).url, "https://other.example/");
  await f.request("stop");
});
test("refs resolve backend node handles and click uses native CDP input", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const obs = (await f.request("observe")).result;
  const act = await f.request("act", "s1", {
    observation_id: obs.observation_id,
    action: { type: "click", element_ref: "e1" },
  });
  assert.equal(act.result.route, "cdp_input");
  assert.notEqual(act.result.observation.observation_id, obs.observation_id);
  assert.equal(act.result.invalidated_observation_id, undefined);
  assert.equal(f.calls.find((c) => c[0] === "DOM.resolveNode")[2].backendNodeId, 99);
  const write = f.calls.find((c) => c[0] === "Runtime.callFunctionOn")[2];
  assert.equal(write.objectId, "internal-node-99");
  assert.match(write.functionDeclaration, /elementFromPoint/);
  assert.equal(
    f.calls.filter((c) => c[0] === "Input.dispatchMouseEvent" && c[2].type === "mousePressed").length,
    1,
  );
  const replay = await f.request("act", "s1", {
    observation_id: obs.observation_id,
    action: { type: "click", element_ref: "e1" },
  });
  assert.equal(replay.error.code, "stale_observation");
});
test("a condition timeout preserves the dispatched input receipt", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  let matched = false;
  f.chrome.debugger.sendCommand = async (target, method, params) =>
    method === "Runtime.evaluate" && params.expression.includes("checkCondition")
      ? { result: { value: matched } }
      : send(target, method, params);
  for (matched of [false, true]) {
    const obs = (await f.request("observe")).result;
    const result = await f.request("act", "s1", {
      observation_id: obs.observation_id,
      action: { type: "click", element_ref: "e1" },
      observe_after: false,
      verify: { selector: "#variant input", state: "value", value: "3", timeout_ms: 10 },
    });
    assert.equal(result.status, "executed");
    assert.equal(result.result.input_dispatched, true);
    assert.equal(result.result.observation, undefined);
    assert.equal(result.result.invalidated_observation_id, obs.observation_id);
    assert.equal(result.result.verification.matched, matched);
    if (!matched) assert.equal(result.result.verification.error.code, "wait_timeout");
  }
  assert.equal(
    f.calls.filter((c) => c[0] === "Input.dispatchMouseEvent" && c[2].type === "mousePressed").length,
    2,
  );
});
test("value verification rejects ambiguous fields without losing the input receipt", async () => {
  const f = fixture();
  const opened = await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Runtime.evaluate" && params.expression.includes("checkCondition")) {
      const document = { querySelectorAll: () => [{ value: "1" }, { value: "3" }] };
      return { result: { value: runInNewContext(params.expression, { document }) } };
    }
    return send(target, method, params);
  };
  const response = await f.request("act", "s1", {
    observation_id: opened.result.observation.observation_id,
    action: { type: "click", element_ref: "e1" },
    observe_after: false,
    verify: { selector: ".quantity", state: "value", value: "3" },
  });
  assert.equal(response.status, "executed");
  assert.equal(response.result.input_dispatched, true);
  assert.equal(response.result.verification.matched, false);
  assert.equal(response.result.verification.error.code, "target_not_unique");
});

test("cross-session, expired and navigation-invalidated references never write", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  await f.request("open", "s2", { url: "https://example.com/" });
  const one = (await f.request("observe")).result;
  const two = (await f.request("observe", "s2")).result;
  assert.match(one.observation_id, /^obs_[A-Za-z0-9_-]{8}$/);
  assert.notEqual(one.observation_id, two.observation_id);
  assert.equal(
    (
      await f.request("act", "s2", {
        observation_id: one.observation_id,
        action: { type: "click", element_ref: "e1" },
      })
    ).error.code,
    "stale_observation",
  );
  const replacement = (await f.request("observe")).result;
  assert.notEqual(replacement.observation_id, one.observation_id);
  assert.equal(
    (
      await f.request("act", "s1", {
        observation_id: one.observation_id,
        action: { type: "click", element_ref: "e1" },
      })
    ).error.code,
    "stale_observation",
  );
  f.advance();
  assert.equal(
    (
      await f.request("act", "s1", {
        observation_id: replacement.observation_id,
        action: { type: "click", element_ref: "e1" },
      })
    ).error.code,
    "stale_observation",
  );
  const fresh = (await f.request("observe")).result;
  f.chrome.tabs.onUpdated.emit(2, { status: "loading" });
  assert.equal(
    (
      await f.request("act", "s1", {
        observation_id: fresh.observation_id,
        action: { type: "click", element_ref: "e1" },
      })
    ).error.code,
    "stale_observation",
  );
  assert.equal(f.calls.filter((c) => c[0] === "Runtime.callFunctionOn").length, 0);
  assert.ok(two);
});
test("fill replaces values and passes text as a CDP argument, never source", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const obs = (await f.request("observe")).result;
  const text = '\"; alert(1); //';
  await f.request("act", "s1", {
    observation_id: obs.observation_id,
    action: { type: "fill", element_ref: "e2", text },
  });
  const write = f.calls.find((c) => c[0] === "Input.insertText")[2];
  assert.deepEqual(write, { text });
  const selection = f.calls.filter((c) => c[0] === "Runtime.callFunctionOn").at(-1)[2];
  assert.ok(!selection.functionDeclaration.includes(text));
  assert.match(selection.functionDeclaration, /select/);
});
test("privileged URLs and redirects reject, uncertain writes keep the task tab without retry", async () => {
  const f = fixture();
  assert.equal((await f.request("open", "s1", { url: "chrome://settings" })).error.code, "invalid_url");
  assert.equal(f.tabs.size, 1);
  await f.request("open", "s1", { url: "https://example.com/" });
  f.chrome.tabs.onUpdated.emit(2, { url: "chrome://settings" });
  assert.equal((await f.request("observe")).error.code, "invalid_url");
  await f.request("open", "s1", { url: "https://example.com/" });
  const obs = (await f.request("observe")).result;
  f.rejectWrite();
  const result = await f.request("act", "s1", {
    observation_id: obs.observation_id,
    action: { type: "click", element_ref: "e1" },
  });
  // The pointer move may already have reached the page, so the tab stays for a follow-up observe.
  assert.equal(result.status, "outcome_unknown");
  assert.equal(result.error.code, "outcome_unknown");
  assert.equal(result.error.cause.code, "browser_error");
  assert.equal(result.error.recovery.action, "browser_observe");
  assert.equal(result.error.recovery.task_tab, "open");
  assert.deepEqual(f.removed, []);
  assert.equal(f.tabs.has(2), true);
  assert.equal(f.bridge.tabs.tasks.size, 1);
  assert.equal(
    f.calls.filter((c) => c[0] === "Input.dispatchMouseEvent" && c[2].type === "mouseMoved").length,
    1,
  );
  assert.equal(
    f.calls.filter((c) => c[0] === "Input.dispatchMouseEvent" && c[2].type === "mousePressed").length,
    0,
    "The write is never replayed",
  );
});
test("duplicate request IDs do not replay; detach and stop invalidate state", async () => {
  const f = fixture();
  const request = { id: "fixed", method: "open", session_id: "s1", params: { url: "https://example.com/" } };
  await f.bridge.dispatch(request);
  assert.equal((await f.bridge.dispatch(request)).error.code, "duplicate_request");
  await f.request("observe");
  f.chrome.debugger.onDetach.emit({ tabId: 2 });
  assert.equal(f.bridge.tabs.tasks.get("s1").observation, null);
  await f.bridge.stop();
  assert.equal(f.bridge.tabs.tasks.size, 0);
  assert.equal(f.tabs.size, 1);
});
test("oversized screenshots reject without storing an observation", async () => {
  const f = fixture();
  const original = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (...args) =>
    args[1] === "Page.captureScreenshot"
      ? { data: Buffer.alloc(4 * 1024 * 1024 + 1).toString("base64") }
      : original(...args);
  await f.request("open", "s1", { url: "https://example.com/" });
  const result = await f.request("observe", "s1", { screenshot: true });
  assert.equal(result.error.code, "screenshot_too_large");
  assert.equal(f.bridge.tabs.tasks.get("s1").observation, null);
});

function deferScreenshots(f) {
  const original = f.chrome.debugger.sendCommand;
  const captures = [];
  f.chrome.debugger.sendCommand = (target, method, params) => {
    if (method !== "Page.captureScreenshot") return original(target, method, params);
    const receipt = Promise.withResolvers();
    captures.push({ target, params, ...receipt });
    return receipt.promise;
  };
  return captures;
}

test("viewport screenshots return the debugger reply or error", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const captures = deferScreenshots(f);
  for (const [index, error] of [undefined, Error("Cannot capture")].entries()) {
    const pending = f.request("observe", "s1", { screenshot: true });
    await new Promise(setImmediate);
    assert.equal(captures.length, index + 1);
    if (error) captures[index].reject(error);
    else captures[index].resolve({ data: "YWJj" });
    const reply = await pending;
    if (error) assert.equal(reply.error.message, error.message);
    else assert.equal(reply.result.image_base64, "YWJj");
  }
});

test("a screenshot error preserves a confirmed click receipt", async () => {
  const f = fixture();
  const { result } = await f.request("open", "s1", { url: "https://example.com/" });
  const captures = deferScreenshots(f);
  const pending = f.request("act", "s1", {
    observation_id: result.observation.observation_id,
    action: { type: "click", element_ref: "e1" },
    screenshot: true,
  });
  await new Promise(setImmediate);
  assert.equal(captures.length, 1);
  captures[0].reject(Error("Capture failed"));
  const { result: receipt } = await pending;
  assert.equal(receipt.input_dispatched, true);
  assert.equal(receipt.observation, undefined);
  assert.match(receipt.observation_error.message, /Capture failed/);
  assert.deepEqual(
    f.calls.filter(([method]) => method === "Input.dispatchMouseEvent").map(([, , p]) => p.type),
    ["mouseMoved", "mousePressed", "mouseReleased"],
  );
});

for (const change of ["navigation", "dialog", "cancel"])
  test(`a pending screenshot cannot publish an observation after ${change}`, async () => {
    const f = fixture();
    await f.request("open", "s1", { url: "https://example.com/" });
    const captures = deferScreenshots(f);
    const pending = f.bridge.dispatch({
      id: "capture",
      session_id: "s1",
      method: "observe",
      params: { screenshot: true },
    });
    await new Promise(setImmediate);
    assert.equal(captures.length, 1);
    if (change === "navigation") f.chrome.tabs.onUpdated.emit(2, { status: "loading" });
    else if (change === "dialog")
      f.chrome.debugger.onEvent.emit({ tabId: 2 }, "Page.javascriptDialogOpening", { type: "confirm" });
    else await f.bridge.cancel("s1", "capture");
    captures[0].resolve({ data: "YWJj" });
    const reply = await pending;
    assert.equal(reply.error.code, change === "cancel" ? "session_closed" : "stale_observation");
    assert.equal(reply.result, undefined);
    assert.ok(!f.bridge.tabs.tasks.get("s1")?.observation);
  });

test("a screenshot timeout leaves no observation and a clipped screenshot uses the requested region", async (t) => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const captures = deferScreenshots(f);
  f.bridge.tabs.navigationTimeout = 300;
  const short = f.request("observe", "s1", { screenshot: true });
  await new Promise(setImmediate);
  assert.equal(captures.length, 1);
  t.mock.timers.tick(300);
  assert.equal((await short).error.code, "observation_timeout");
  captures[0].resolve({ data: "YWJj" });
  await new Promise(setImmediate);
  assert.equal(f.bridge.tabs.tasks.get("s1").observation, null);

  f.bridge.tabs.navigationTimeout = 1000;
  const clip = { x: 0, y: 0, width: 10, height: 10 };
  const cropped = api(f, "screenshot", { clip });
  await new Promise(setImmediate);
  assert.equal(captures.length, 2);
  assert.deepEqual(captures[1].params.clip, { ...clip, scale: 1 });
  captures[1].resolve({ data: "YWJj" });
  assert.equal((await cropped).result.image_base64, "YWJj");
});

test("stop during tab creation removes the late task tab and cannot resurrect a session", async () => {
  const f = fixture();
  const original = f.chrome.tabs.create;
  let release, entered;
  const started = new Promise((resolve) => (entered = resolve));
  f.chrome.tabs.create = async (params) => {
    entered();
    await new Promise((resolve) => {
      release = resolve;
    });
    return original(params);
  };
  const opening = f.request("open", "s1", { url: "https://example.com/" });
  await started;
  const stopping = f.bridge.stop();
  release();
  await stopping;
  const result = await opening;
  assert.equal(result.error.code, "session_closed");
  assert.equal(f.bridge.tabs.tasks.size, 0);
  assert.equal(f.tabs.size, 1);
});
test("concurrent same-session operations reject instead of racing tab ownership", async () => {
  const f = fixture();
  const original = f.chrome.tabs.create;
  let release;
  f.chrome.tabs.create = async (params) => {
    await new Promise((resolve) => {
      release = resolve;
    });
    return original(params);
  };
  const opening = f.request("open", "s1", { url: "https://example.com/" });
  assert.equal((await f.request("open", "s1", { url: "https://other.example/" })).error.code, "session_busy");
  release();
  await opening;
  assert.equal(f.calls.filter((c) => c[0] === "create").length, 1);
});
test("open waits for pending URL and completed navigation, including navigation reuse", async () => {
  const f = fixture();
  const create = f.chrome.tabs.create;
  f.chrome.tabs.create = async (params) => {
    const tab = await create(params);
    tab.pendingUrl = params.url;
    tab.url = "about:blank";
    tab.status = "loading";
    return tab;
  };
  const opening = f.request("open", "s1", { url: "https://example.com/" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const tab = f.tabs.get(2);
  tab.url = "https://example.com/";
  delete tab.pendingUrl;
  tab.status = "complete";
  f.chrome.tabs.onUpdated.emit(2, { url: tab.url, status: "complete" });
  assert.equal((await opening).result.url, "https://example.com/");
  const update = f.chrome.tabs.update;
  f.chrome.tabs.update = async (id, params) => {
    await update(id, params);
    tab.status = "loading";
    tab.pendingUrl = params.url;
    return tab;
  };
  const navigating = f.request("open", "s1", { url: "https://example.com/next" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  tab.status = "complete";
  delete tab.pendingUrl;
  f.chrome.tabs.onUpdated.emit(2, { status: "complete" });
  assert.equal((await navigating).result.url, "https://example.com/next");
});
test("denied redirect removes the tab while navigation wait retains a recoverable task", async () => {
  const f = fixture();
  f.bridge.tabs.navigationTimeout = 15;
  const create = f.chrome.tabs.create;
  f.chrome.tabs.create = async (params) => {
    const tab = await create(params);
    tab.status = "loading";
    return tab;
  };
  const opening = f.request("open", "s1", { url: "https://example.com/" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  f.tabs.get(2).url = "chrome://settings";
  f.chrome.tabs.onUpdated.emit(2, { url: "chrome://settings", status: "complete" });
  assert.equal((await opening).error.code, "invalid_url");
  assert.deepEqual(f.removed, [2]);
  const pending = await f.request("open", "s2", { url: "https://example.com/" });
  assert.equal(pending.result.navigation_state, "loading");
  assert.deepEqual(f.removed, [2]);
  assert.equal(f.tabs.has(3), true);
});
test("stop concurrent with debugger attach leaves no usable session or late observation", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  f.chrome.debugger.onDetach.emit({ tabId: 2 });
  f.calls.length = 0;
  let release;
  f.chrome.debugger.attach = async () =>
    new Promise((resolve) => {
      release = resolve;
    });
  let detached = 0;
  f.chrome.debugger.detach = async () => {
    detached++;
  };
  const observing = f.request("observe");
  await new Promise((resolve) => setTimeout(resolve, 0));
  await f.bridge.stop();
  release();
  assert.equal((await observing).error.code, "session_closed");
  assert.equal(detached, 1);
  assert.equal(f.bridge.tabs.tasks.size, 0);
  assert.equal(f.calls.filter((c) => c[0] === "Accessibility.getFullAXTree").length, 0);
});
test("stop during in-flight DOM action reports unknown and never replays", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const obs = (await f.request("observe")).result;
  const command = f.chrome.debugger.sendCommand;
  let release,
    writes = 0;
  f.chrome.debugger.sendCommand = async (...args) => {
    if (args[1] === "Input.dispatchMouseEvent" && args[2].type === "mousePressed") {
      writes++;
      await new Promise((resolve) => {
        release = resolve;
      });
      return {};
    }
    return command(...args);
  };
  const acting = f.request("act", "s1", {
    observation_id: obs.observation_id,
    action: { type: "click", element_ref: "e1" },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await f.bridge.stop();
  release();
  assert.equal((await acting).error.code, "outcome_unknown");
  assert.equal(writes, 1);
  assert.equal(f.bridge.tabs.tasks.size, 0);
});
test("screenshots use MCP top-level image fields and raw-byte limit", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const command = f.chrome.debugger.sendCommand;
  const data = Buffer.alloc(4 * 1024 * 1024).toString("base64");
  f.chrome.debugger.sendCommand = async (...args) =>
    args[1] === "Page.captureScreenshot" ? { data } : command(...args);
  const result = await f.request("observe", "s1", { screenshot: true });
  assert.equal(result.result.image_base64, data);
  assert.equal(result.result.mime_type, "image/png");
  assert.equal(result.result.screenshot, undefined);
});
test("failed tab cleanup remains tracked, blocks new tasks and can be retried by stop", async () => {
  const f = fixture();
  const stored = {};
  f.chrome.storage = {
    session: {
      async set(value) {
        Object.assign(stored, value);
      },
    },
  };
  await f.request("open", "s1", { url: "https://example.com/" });
  const remove = f.chrome.tabs.remove;
  f.chrome.tabs.remove = async () => {
    throw Error("temporary removal failure");
  };
  assert.equal((await f.request("close")).error.code, "cleanup_failed");
  assert.equal((await f.request("close")).error.code, "cleanup_failed");
  assert.deepEqual(stored.owned_task_tabs, [2]);
  assert.equal(f.bridge.tabs.ownedTabs.has(2), true);
  assert.equal((await f.request("open", "s2", { url: "https://example.com/" })).error.code, "cleanup_failed");
  f.chrome.tabs.remove = remove;
  assert.equal((await f.request("stop")).result.closed, true);
  assert.deepEqual(stored.owned_task_tabs, []);
  assert.ok(f.tabs.has(1));
});
test("pending URL on a complete old document still waits for new commit", async () => {
  const f = fixture();
  const create = f.chrome.tabs.create;
  f.chrome.tabs.create = async (params) => {
    const tab = await create(params);
    tab.url = "https://old.example/";
    tab.pendingUrl = params.url;
    tab.status = "complete";
    return tab;
  };
  let settled = false;
  const opening = f.request("open", "s1", { url: "https://example.com/" }).then((result) => {
    settled = true;
    return result;
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(settled, false);
  const tab = f.tabs.get(2);
  tab.url = "https://example.com/";
  delete tab.pendingUrl;
  f.chrome.tabs.onUpdated.emit(2, { url: tab.url, status: "complete" });
  assert.equal((await opening).result.url, "https://example.com/");
});
test("observation keeps visible text once, actionable refs, link destinations and filter state", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://github.example/notifications" });
  const original = f.chrome.debugger.sendCommand;
  const duplicate = Array.from({ length: 600 }, (_, i) => ({
    backendDOMNodeId: i + 1000,
    role: { value: i % 2 ? "InlineTextBox" : "StaticText" },
    name: { value: "Notification title" },
  }));
  const actionable = [
    {
      backendDOMNodeId: 7,
      role: { value: "link" },
      name: { value: "Unread" },
      properties: [{ name: "selected", value: { value: true } }],
    },
    {
      backendDOMNodeId: 8,
      role: { value: "checkbox" },
      name: { value: "Select notification" },
      properties: [
        { name: "checked", value: { value: "mixed" } },
        { name: "disabled", value: { value: false } },
      ],
    },
    {
      backendDOMNodeId: 9,
      role: { value: "button" },
      name: { value: "More filters" },
      properties: [{ name: "expanded", value: { value: false } }],
    },
    { backendDOMNodeId: 10, role: { value: "link" }, name: { value: "Unsafe link" } },
  ];
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree") return { nodes: [...duplicate, ...actionable] };
    if (method === "Runtime.evaluate")
      return {
        result: {
          value: {
            text: "Unread\nNotification title",
            truncated: false,
            base_uri: "https://github.example/base/",
          },
        },
      };
    if (method === "DOM.describeNode")
      return {
        node: {
          attributes: [
            "href",
            params.backendNodeId === 7 ? "../notifications?query=is%3Aunread" : "javascript:alert(1)",
          ],
        },
      };
    return original(target, method, params);
  };
  const { result } = await f.request("observe");
  assert.equal(result.text, "Unread\nNotification title");
  assert.ok(result.elements.length > 4);
  assert.equal(result.truncated, true);
  assert.equal(result.elements[4].role, "statictext");
  assert.equal(result.elements[0].url, "https://github.example/notifications?query=is%3Aunread");
  assert.equal(result.elements[0].selected, true);
  assert.equal(result.elements[1].checked, "mixed");
  assert.equal(result.elements[1].disabled, undefined);
  assert.equal(result.elements[2].expanded, false);
  assert.equal(result.elements[3].url, undefined);
  assert.equal(f.bridge.tabs.tasks.get("s1").observation.refs.get("e1").backendNodeId, 7);
});
test("observation reports text and interactive-list truncation explicitly", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const original = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree")
      return {
        nodes: Array.from({ length: 700 }, (_, i) => ({
          backendDOMNodeId: i + 1,
          role: { value: "button" },
          name: { value: `Button ${i}` },
        })),
      };
    if (method === "Runtime.evaluate")
      return {
        result: { value: { text: "x".repeat(12001), truncated: true, base_uri: "https://example.com/" } },
      };
    return original(target, method, params);
  };
  const { result } = await f.request("observe");
  assert.equal(result.truncated, true);
  assert.ok(result.text.length <= 4000);
  assert.ok(JSON.stringify(result).length < 7500);
  assert.ok(result.elements.length < 700);
  assert.equal(result.scan.ax_nodes, 700);
  assert.equal(result.elements_returned, result.elements.length);
  const names = result.elements.map((element) => element.name);
  let offset = result.next_element_offset;
  while (offset !== undefined) {
    assert.equal(offset, names.length);
    const next = (await f.request("observe", "s1", { element_offset: offset })).result;
    names.push(...next.elements.map((element) => element.name));
    offset = next.next_element_offset;
  }
  assert.deepEqual(
    names,
    Array.from({ length: 700 }, (_, i) => `Button ${i}`),
  );
  const empty = (await f.request("observe", "s1", { query: "missing" })).result;
  assert.ok(empty.page_summary);
  assert.equal(empty.elements_total, 0);
});

test("navigation previews keep usable refs and allow the rest of a page to be read on demand", async () => {
  const f = fixture();
  const send = f.chrome.debugger.sendCommand;
  const text = "a".repeat(2200) + " end of document";
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree")
      return {
        nodes: Array.from({ length: 80 }, (_, i) => ({
          backendDOMNodeId: i + 1,
          role: { value: "button" },
          name: { value: "Button " + i },
        })),
      };
    if (method === "Runtime.evaluate" && params.expression.includes("document.body?.innerText"))
      return { result: { value: { text, truncated: false } } };
    return send(target, method, params);
  };
  const opened = await f.request("open", "s1", { url: "https://example.com/" });
  const preview = opened.result.observation;
  assert.ok(JSON.stringify(preview).length <= 3200);
  assert.equal(preview.text_truncated, true);
  assert.equal(preview.scan.text_limited, false);
  assert.ok(preview.elements[0].element_ref);
  assert.equal(preview.elements_returned, preview.next_element_offset);
  const next = (await f.request("observe", "s1", { element_offset: preview.next_element_offset })).result;
  assert.equal(next.elements[0].name, "Button " + preview.elements_returned);
  assert.equal(next.text, text);
  assert.equal(next.text_truncated, false);
});

test("observe preserves a full-size excerpt when the controls and URL fit", async () => {
  const f = fixture(),
    url = "https://example.com/" + "a".repeat(1600),
    text = "x".repeat(3997);
  await f.request("open", "s1", { url });
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) =>
    method === "Runtime.evaluate" && params.expression.includes("document.body?.innerText")
      ? { result: { value: { text, truncated: false, base_uri: url } } }
      : send(target, method, params);
  const obs = (await f.request("observe")).result;
  assert.equal(obs.text, text);
  assert.ok(obs.elements.length > 0);
  assert.ok(JSON.stringify(obs).length <= 7000);
});

test("closed-loop open and actions return fresh observations and keep successful action on read failure", async () => {
  const f = fixture();
  const opened = await f.request("open", "s1", { url: "https://example.com/" });
  assert.ok(opened.result.observation?.observation_id);
  const acted = await f.request("act", "s1", {
    observation_id: opened.result.observation.observation_id,
    action: { type: "click", element_ref: "e1" },
  });
  assert.equal(acted.result.executed, true);
  assert.notEqual(acted.result.observation.observation_id, opened.result.observation.observation_id);
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (...args) => {
    if (args[1] === "Accessibility.getFullAXTree") throw Error("read unavailable");
    return send(...args);
  };
  const result = await f.request("act", "s1", {
    observation_id: acted.result.observation.observation_id,
    action: { type: "click", element_ref: "e1" },
  });
  assert.equal(result.result.executed, true);
  assert.equal(result.result.observation_error.code, "browser_error");
  assert.equal(
    f.calls.filter((c) => c[0] === "Input.dispatchMouseEvent" && c[2].type === "mousePressed").length,
    2,
  );
  assert.ok(f.tabs.has(2));
});

test("parameter errors preserve observation and are rejected before opening or dispatching", async () => {
  const f = fixture();
  const invalid = await f.request("open", "s1", { url: "https://example.com/", observe_after: "yes" });
  assert.equal(invalid.error.code, "invalid_params");
  assert.equal(f.tabs.size, 1);
  await f.request("open", "s1", { url: "https://example.com/" });
  const obs = (await f.request("observe")).result;
  const invalidAct = await f.request("act", "s1", {
    observation_id: obs.observation_id,
    action: { type: "fill", element_ref: "e2", text: 42 },
  });
  assert.equal(invalidAct.error.code, "invalid_action");
  assert.equal(f.bridge.tabs.tasks.get("s1").observation.id, obs.observation_id);
  assert.equal((await f.request("observe", "s1", { query: 42 })).error.code, "invalid_params");
  assert.equal(f.bridge.tabs.tasks.get("s1").observation.id, obs.observation_id);
  const acted = await f.request("act", "s1", {
    observation_id: obs.observation_id,
    action: { type: "click", element_ref: "e1" },
    observe_after: false,
  });
  assert.equal(acted.result.executed, true);
  assert.equal(acted.result.observation, undefined);
});

test("bounded observations preserve late query matches without sending the full page", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree")
      return {
        nodes: Array.from({ length: 500 }, (_, i) => ({
          backendDOMNodeId: i + 1,
          role: { value: "button" },
          name: { value: i === 499 ? "Person Zebra" : `Person ${i}` },
        })),
      };
    if (method === "Runtime.evaluate")
      return {
        result: {
          value: {
            text: "Header\n".repeat(1500) + "Person Zebra\nLocation: Shanghai",
            truncated: false,
            base_uri: "https://example.com/",
          },
        },
      };
    return send(target, method, params);
  };
  const normal = (await f.request("observe")).result;
  assert.ok(JSON.stringify(normal).length < 7500);
  assert.equal(normal.truncated, true);
  const queried = (await f.request("observe", "s1", { query: "Person Zebra" })).result;
  assert.ok(JSON.stringify(queried).length < 7500);
  assert.match(queried.text, /Person Zebra/);
  assert.equal(queried.elements.length, 1);
  assert.equal(queried.elements[0].name, "Person Zebra");
  assert.equal(
    f.bridge.tabs.tasks.get("s1").observation.refs.get(queried.elements[0].element_ref).backendNodeId,
    500,
  );
});

test("link metadata collection uses bounded concurrency instead of serial round trips", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  let active = 0,
    peak = 0;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree")
      return {
        nodes: Array.from({ length: 12 }, (_, i) => ({
          backendDOMNodeId: i + 1,
          role: { value: "link" },
          name: { value: `Person ${i}` },
        })),
      };
    if (method === "DOM.describeNode") {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
      return { node: { attributes: ["href", `/person-${params.backendNodeId}`] } };
    }
    return send(target, method, params);
  };
  const result = (await f.request("observe")).result;
  assert.ok(peak > 1);
  assert.ok(peak <= 4);
  assert.equal(result.elements.length, 12);
  assert.equal(result.elements[0].url, "https://example.com/person-1");
});

test("navigation wait yields pending state and preserves the same task tab for later observation", async () => {
  const f = fixture();
  f.bridge.tabs.navigationTimeout = 10;
  const create = f.chrome.tabs.create;
  f.chrome.tabs.create = async (params) => {
    const tab = await create(params);
    tab.pendingUrl = params.url;
    tab.url = "about:blank";
    tab.status = "loading";
    return tab;
  };
  const opening = await f.request("open", "s1", { url: "https://example.com/" });
  assert.equal(opening.error, undefined);
  assert.equal(opening.result.navigation_state, "loading");
  assert.equal(opening.result.observation_error.code, "navigation_pending");
  assert.equal(f.tabs.size, 2);
  assert.deepEqual(f.removed, []);
  const stillPending = await f.request("observe");
  assert.equal(stillPending.result.navigation_state, "loading");
  assert.equal(stillPending.result.observation_id, undefined);
  const tab = f.tabs.get(2);
  tab.url = "https://example.com/";
  tab.status = "complete";
  delete tab.pendingUrl;
  f.chrome.tabs.onUpdated.emit(2, { status: "complete" });
  assert.ok((await f.request("observe")).result.observation_id);
  assert.equal(f.calls.filter((c) => c[0] === "create").length, 1);
});

test("action cleanup waits at most 500ms and isolates a late debugger rejection", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(performance, "now", () => 1000);
  const f = fixture();
  const opened = await f.request("open", "s1", { url: "https://example.com/form" });
  const send = f.chrome.debugger.sendCommand;
  const firstRelease = Promise.withResolvers();
  const secondRelease = Promise.withResolvers();
  const resolvedGroups = [];
  const witnessedGroups = [];
  const releasedGroups = [];
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "DOM.resolveNode" && params.objectGroup?.startsWith("abridge-action"))
      resolvedGroups.push(params.objectGroup);
    if (method === "Runtime.callFunctionOn") {
      if (params.functionDeclaration.includes("prepareInput"))
        return { result: { value: { x: 5, y: 5, form: true } } };
      if (params.functionDeclaration.includes("watchForm")) {
        witnessedGroups.push(params.objectGroup);
        return { result: { objectId: "witness" } };
      }
      if (params.objectId === "witness") return { result: { value: { event: "submit" } } };
    }
    if (method === "Runtime.releaseObjectGroup" && params.objectGroup.startsWith("abridge-action")) {
      releasedGroups.push(params.objectGroup);
      return releasedGroups.length === 1 ? firstRelease.promise : secondRelease.promise;
    }
    return send(target, method, params);
  };
  const click = (observation) =>
    f.request("act", "s1", {
      observation_id: observation.observation_id,
      action: { type: "click", element_ref: "e1" },
      observe_after: false,
    });
  let first;
  void click(opened.result.observation).then((response) => (first = response));
  await new Promise(setImmediate);
  assert.equal(releasedGroups.length, 1);
  t.mock.timers.tick(499);
  await new Promise(setImmediate);
  assert.equal(first, undefined, "The receipt should wait for a prompt cleanup reply");
  t.mock.timers.tick(1);
  await new Promise(setImmediate);
  assert.equal(first?.status, "executed");
  assert.equal(first.result.executed, true);
  assert.equal(first.result.input_dispatched, true);
  assert.deepEqual(first.result.form, { event: "submit" });
  assert.equal(first.result.observation, undefined);

  const observed = await f.request("observe");
  assert.equal(observed.status, "executed");
  assert.equal((await f.request("state")).result.tab_id, opened.result.tab_id);
  let second;
  void click(observed.result).then((response) => (second = response));
  await new Promise(setImmediate);
  assert.equal(releasedGroups.length, 2);
  assert.match(releasedGroups[0], /^abridge-action-obs_/);
  assert.match(releasedGroups[1], /^abridge-action-obs_/);
  assert.notEqual(releasedGroups[0], releasedGroups[1]);
  assert.deepEqual(resolvedGroups, releasedGroups);
  assert.deepEqual(witnessedGroups, releasedGroups);

  firstRelease.reject(new Error("Late debugger release rejection"));
  await new Promise(setImmediate);
  assert.equal(second, undefined);
  secondRelease.resolve({});
  await new Promise(setImmediate);
  assert.equal(second?.status, "executed");
  assert.equal(second.result.input_dispatched, true);
  assert.deepEqual(second.result.form, { event: "submit" });
  assert.equal(
    f.calls.filter((call) => call[0] === "Input.dispatchMouseEvent" && call[2].type === "mouseReleased")
      .length,
    2,
  );
  assert.deepEqual(f.removed, []);
});

test("pointer cleanup waits for its debugger reply beyond 500ms", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(performance, "now", () => 1000);
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  const release = Promise.withResolvers();
  let pointerReleases = 0;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Runtime.releaseObjectGroup" && params.objectGroup.startsWith("abridge-pointer-")) {
      pointerReleases++;
      return release.promise;
    }
    return send(target, method, params);
  };
  let observed;
  void f.request("observe").then((response) => (observed = response));
  await new Promise(setImmediate);
  assert.equal(pointerReleases, 1);
  t.mock.timers.tick(501);
  await new Promise(setImmediate);
  assert.equal(observed, undefined);
  release.resolve({});
  await new Promise(setImmediate);
  assert.equal(observed?.status, "executed");
  assert.ok(observed.result.observation_id);
});

test("post-action navigation wait reports loading without losing or repeating the completed action", async () => {
  const f = fixture();
  f.bridge.tabs.navigationTimeout = 10;
  const opened = await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    const result = await send(target, method, params);
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
      f.tabs.get(2).status = "loading";
      f.chrome.tabs.onUpdated.emit(2, { status: "loading" });
    }
    return result;
  };
  const acted = await f.request("act", "s1", {
    observation_id: opened.result.observation.observation_id,
    action: { type: "click", element_ref: "e1" },
  });
  assert.equal(acted.result.executed, true);
  assert.equal(acted.result.navigation_state, "loading");
  assert.equal(acted.result.observation_error.code, "navigation_pending");
  assert.equal(acted.result.observation, undefined);
  assert.equal(
    f.calls.filter((c) => c[0] === "Input.dispatchMouseEvent" && c[2].type === "mousePressed").length,
    1,
  );
  assert.equal(f.tabs.has(2), true);
  assert.deepEqual(f.removed, []);
  f.tabs.get(2).status = "complete";
  f.chrome.tabs.onUpdated.emit(2, { status: "complete" });
  assert.ok((await f.request("observe")).result.observation_id);
});

test("bounded default output preserves the first ten profile cards before unrelated footer content", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  const cards = Array.from(
    { length: 10 },
    (_, i) => `Person ${i}\nLocation ${i}\nOrganization ${i}\n${"Profile biography. ".repeat(8)}`,
  ).join("\n");
  f.chrome.debugger.sendCommand = async (target, method, params) =>
    method === "Runtime.evaluate"
      ? {
          result: {
            value: {
              text: "Navigation\n".repeat(50) + cards + "\nFooter\n".repeat(1500),
              truncated: false,
              base_uri: "https://example.com/",
            },
          },
        }
      : send(target, method, params);
  const { result } = await f.request("observe");
  assert.match(result.text, /Person 9/);
  assert.match(result.text, /Organization 9/);
  assert.ok(JSON.stringify(result).length < 7500);
  assert.equal(result.truncated, true);
});

test("pending navigation refuses old observation before any DOM input", async () => {
  const f = fixture();
  const opened = await f.request("open", "s1", { url: "https://example.com/" });
  f.tabs.get(2).pendingUrl = "https://example.com/next";
  f.tabs.get(2).status = "complete";
  const result = await f.request("act", "s1", {
    observation_id: opened.result.observation.observation_id,
    action: { type: "click", element_ref: "e1" },
  });
  assert.equal(result.error.code, "stale_observation");
  assert.equal(f.calls.filter((c) => c[0] === "Runtime.callFunctionOn").length, 0);
});

for (const stage of ["Accessibility.getFullAXTree", "Page.captureScreenshot"])
  test(`post-observation recovers one navigation race during ${stage} without reopening`, async () => {
    const f = fixture(),
      send = f.chrome.debugger.sendCommand;
    let races = 0,
      reads = 0;
    f.chrome.debugger.sendCommand = async (target, method, params) => {
      if (method === "Accessibility.getFullAXTree") reads++;
      if (method === stage && races++ === 0) {
        const tab = f.tabs.get(2);
        tab.url = "https://example.com/settled";
        tab.status = "complete";
        f.chrome.tabs.onUpdated.emit(2, { url: tab.url, status: "complete" });
      }
      return send(target, method, params);
    };
    const result = await f.request("open", "s1", {
      url: "https://example.com/",
      screenshot: stage === "Page.captureScreenshot",
    });
    assert.equal(result.result.observation_error, undefined);
    assert.ok(result.result.observation.observation_id);
    assert.equal(result.result.observation.url, "https://example.com/settled");
    assert.equal(reads, 2);
    assert.equal(f.calls.filter((c) => c[0] === "create").length, 1);
    assert.equal(f.calls.filter((c) => c[0] === "update").length, 0);
    assert.equal(f.calls.filter((c) => c[0] === "Runtime.callFunctionOn").length, 0);
  });

test("post-observation retry stops after bounded repeated navigation and honors session closure", async () => {
  const f = fixture(),
    send = f.chrome.debugger.sendCommand;
  let reads = 0;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree") {
      reads++;
      f.chrome.tabs.onUpdated.emit(2, { url: "https://example.com/", status: "complete" });
    }
    return send(target, method, params);
  };
  const result = await f.request("open", "s1", { url: "https://example.com/" });
  assert.equal(result.result.observation, undefined);
  assert.equal(result.result.observation_error.code, "stale_observation");
  assert.equal(reads, 3);
  assert.equal(f.calls.filter((c) => c[0] === "create").length, 1);
  reads = 0;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree") {
      reads++;
      await f.bridge.close("s1");
    }
    return send(target, method, params);
  };
  const closed = await f.request("open", "s1", { url: "https://example.com/next" });
  assert.equal(closed.result.observation_error.code, "session_closed");
  assert.equal(reads, 1);
  assert.equal(f.bridge.tabs.tasks.size, 0);
});

test("retry shares the original readiness budget and never reattaches after debugger detach", async () => {
  const f = fixture();
  f.bridge.tabs.navigationTimeout = 20;
  const send = f.chrome.debugger.sendCommand;
  let reads = 0;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree") {
      reads++;
      f.tabs.get(2).status = "loading";
      f.chrome.tabs.onUpdated.emit(2, { status: "loading" });
    }
    return send(target, method, params);
  };
  const result = await f.request("open", "s1", { url: "https://example.com/" });
  assert.equal(result.result.navigation_state, "loading");
  assert.equal(result.result.observation_error.code, "navigation_pending");
  assert.equal(reads, 1);
  f.tabs.get(2).status = "complete";
  reads = 0;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree") {
      reads++;
      f.chrome.debugger.onDetach.emit({ tabId: 2 });
    }
    return send(target, method, params);
  };
  const detached = await f.request("open", "s1", { url: "https://example.com/next" });
  assert.equal(detached.result.observation_error.code, "stale_observation");
  assert.equal(reads, 1);
  assert.equal(f.calls.filter((c) => c[0] === "attach").length, 1);
});

test("timed-out read retry cannot publish a late observation", async () => {
  const f = fixture(),
    send = f.chrome.debugger.sendCommand;
  let reads = 0,
    release;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree") {
      reads++;
      if (reads === 1) f.chrome.tabs.onUpdated.emit(2, { url: "https://example.com/", status: "complete" });
      else
        return new Promise((resolve) => {
          release = resolve;
        });
    }
    return send(target, method, params);
  };
  const result = await f.request("open", "s1", { url: "https://example.com/" });
  assert.equal(result.result.observation_error.code, "observation_timeout");
  assert.equal(reads, 2);
  assert.equal(f.bridge.tabs.tasks.get("s1").observation, null);
  release({ nodes: [] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(f.bridge.tabs.tasks.get("s1").observation, null);
  assert.equal(f.calls.filter((c) => c[0] === "create").length, 1);
});

test("attach and setup obey observation deadline and late cleanup precedes a later attach", async () => {
  const f = fixture();
  f.bridge.tabs.navigationTimeout = 20;
  let release,
    attaches = 0,
    detaches = 0;
  f.chrome.debugger.attach = async () => {
    attaches++;
    if (attaches === 1)
      await new Promise((resolve) => {
        release = resolve;
      });
  };
  f.chrome.debugger.detach = async () => {
    detaches++;
  };
  const result = await f.request("open", "s1", { url: "https://example.com/" });
  assert.equal(result.result.observation_error.code, "observation_timeout");
  assert.equal(attaches, 1);
  assert.equal(detaches, 0);
  assert.equal(f.bridge.tabs.tasks.get("s1").observation, null);
  const later = f.request("observe");
  release();
  const observed = await later;
  assert.ok(observed.result.observation_id);
  assert.equal(attaches, 2);
  assert.equal(detaches, 1);
  assert.equal(f.bridge.tabs.tasks.get("s1").attached, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(detaches, 1);
});

test("Page.enable obeys observation deadline and its late result cannot detach a new session", async () => {
  const f = fixture();
  f.bridge.tabs.navigationTimeout = 20;
  const send = f.chrome.debugger.sendCommand;
  let release,
    detaches = 0,
    setups = 0;
  f.chrome.debugger.detach = async () => {
    detaches++;
  };
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Page.enable" && setups++ === 0)
      return new Promise((resolve) => {
        release = resolve;
      });
    return send(target, method, params);
  };
  const result = await f.request("open", "s1", { url: "https://example.com/" });
  assert.equal(result.result.observation_error.code, "observation_timeout");
  assert.equal(f.bridge.tabs.tasks.get("s1").observation, null);
  await f.bridge.close("s1");
  const next = await f.request("open", "s2", { url: "https://other.example/" });
  assert.ok(next.result.observation.observation_id);
  const before = detaches;
  release({});
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(detaches, before);
  assert.equal(f.bridge.tabs.tasks.get("s2").attached, true);
});

test("late attach cleanup never detaches a replacement session that owns the same tab id", async () => {
  const f = fixture();
  f.bridge.tabs.navigationTimeout = 20;
  let release,
    attaches = 0,
    detaches = 0;
  f.chrome.debugger.attach = async () => {
    if (++attaches === 1)
      await new Promise((resolve) => {
        release = resolve;
      });
  };
  f.chrome.debugger.detach = async () => {
    detaches++;
  };
  const expired = await f.request("open", "s1", { url: "https://example.com/" });
  assert.equal(expired.result.observation_error.code, "observation_timeout");
  await f.bridge.close("s1");
  const create = f.chrome.tabs.create;
  f.chrome.tabs.create = async (params) => {
    const tab = await create(params);
    f.tabs.delete(tab.id);
    tab.id = 2;
    f.tabs.set(2, tab);
    return tab;
  };
  const replacement = await f.request("open", "s2", { url: "https://other.example/" });
  assert.ok(replacement.result.observation.observation_id);
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(detaches, 0);
  assert.equal(f.bridge.tabs.tasks.get("s2").attached, true);
});

test("task attach enables focus emulation once and leaves the user's tab alone", async () => {
  const focus = (calls) => calls.filter((call) => call[0] === "Emulation.setFocusEmulationEnabled");
  const f = fixture();
  const opened = await f.request("open", "s1", { url: "https://example.com/" });
  assert.ok(opened.result.observation.observation_id);
  assert.deepEqual(focus(f.calls), [["Emulation.setFocusEmulationEnabled", { tabId: 2 }, { enabled: true }]]);
  assert.equal(f.calls[0][1].active, false);
  await f.request("observe");
  assert.equal(focus(f.calls).length, 1);
  assert.equal(
    f.calls.some((call) => call[0] === "update" && call[2] && call[2].active === true),
    false,
  );
  assert.equal(f.tabs.get(1).url, "https://personal.example/");
  for (const message of [
    JSON.stringify({ code: -32601, message: "'Emulation.setFocusEmulationEnabled' wasn't found" }),
    "Emulation.setFocusEmulationEnabled is not supported",
  ]) {
    const missing = fixture();
    let detaches = 0;
    missing.chrome.debugger.detach = async () => {
      detaches++;
    };
    const send = missing.chrome.debugger.sendCommand;
    missing.chrome.debugger.sendCommand = async (target, method, params) => {
      if (method !== "Emulation.setFocusEmulationEnabled") return send(target, method, params);
      missing.calls.push([method, target, params]);
      throw new Error(message);
    };
    const result = await missing.request("open", "s1", { url: "https://example.com/" });
    assert.ok(result.result.observation.observation_id, message);
    assert.equal(missing.bridge.tabs.tasks.get("s1").attached, true, message);
    assert.equal(detaches, 0, message);
    await missing.request("observe");
    assert.equal(focus(missing.calls).length, 1, message);
  }
  const timed = fixture();
  timed.bridge.tabs.navigationTimeout = 20;
  let timedDetaches = 0;
  timed.chrome.debugger.detach = async () => {
    timedDetaches++;
  };
  const timedSend = timed.chrome.debugger.sendCommand;
  timed.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method !== "Emulation.setFocusEmulationEnabled") return timedSend(target, method, params);
    timed.calls.push([method, target, params]);
    return new Promise(() => {});
  };
  const timeout = await timed.request("open", "s1", { url: "https://example.com/" });
  assert.equal(timeout.result.observation_error.code, "observation_timeout");
  assert.equal(focus(timed.calls).length, 1);
  assert.equal(timed.bridge.tabs.tasks.get("s1").attached, false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(timedDetaches, 1);
  const dropped = fixture();
  let droppedDetaches = 0;
  dropped.chrome.debugger.detach = async () => {
    droppedDetaches++;
  };
  const droppedSend = dropped.chrome.debugger.sendCommand;
  dropped.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method !== "Emulation.setFocusEmulationEnabled") return droppedSend(target, method, params);
    dropped.calls.push([method, target, params]);
    dropped.chrome.debugger.onDetach.emit({ tabId: target.tabId });
    return new Promise(() => {});
  };
  const disconnected = await dropped.request("open", "s1", { url: "https://example.com/" });
  assert.equal(disconnected.result.observation_error.code, "stale_observation");
  assert.equal(dropped.bridge.tabs.tasks.get("s1").attached, false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(droppedDetaches, 1);
});

test("protected field values never affect query matches, truncation or returned metadata", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree")
      return {
        nodes: [
          {
            backendDOMNodeId: 99,
            role: { value: "textbox" },
            name: { value: "Password" },
            value: { value: "secret-needle".repeat(100) },
            properties: [{ name: "protected", value: { value: true } }],
          },
        ],
      };
    if (method === "Runtime.evaluate")
      return { result: { value: { text: "Password", truncated: false, base_uri: "https://example.com/" } } };
    return send(target, method, params);
  };
  const hidden = (await f.request("observe", "s1", { query: "secret-needle" })).result;
  assert.equal(hidden.elements_total, 0);
  assert.equal(hidden.elements.length, 0);
  assert.equal(hidden.truncated, false);
  const visible = (await f.request("observe", "s1", { query: "Password" })).result;
  assert.equal(visible.elements.length, 1);
  assert.equal(visible.truncated, false);
  assert.equal(visible.elements[0].value, undefined);
  assert.ok(!JSON.stringify(visible).includes("secret-needle"));
});

test("saved text snapshots page without recapturing changed content and isolate sessions", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  let reads = 0;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Runtime.evaluate" && params.expression.includes("captureContent")) {
      reads++;
      return { result: { value: "0123456789" } };
    }
    return send(target, method, params);
  };
  const first = (await f.request("read", "s1", { mode: "text", limit: 4 })).result;
  assert.match(first.snapshot_id, /^snap_[A-Za-z0-9_-]{8}$/);
  assert.equal(first.text, "0123");
  assert.equal(first.next_offset, 4);
  const next = (
    await f.request("read", "s1", { mode: "text", snapshot_id: first.snapshot_id, offset: 4, limit: 6 })
  ).result;
  assert.equal(next.text, "456789");
  assert.equal(next.next_offset, null);
  assert.equal(next.cached, true);
  assert.equal(reads, 1);
  await f.request("open", "s2", { url: "https://example.com/" });
  const other = (await f.request("read", "s2")).result;
  assert.notEqual(other.snapshot_id, first.snapshot_id);
  assert.equal(
    (await f.request("read", "s2", { snapshot_id: first.snapshot_id })).error.code,
    "snapshot_missing",
  );
  const replacement = (await f.request("read", "s1")).result;
  assert.notEqual(replacement.snapshot_id, first.snapshot_id);
  assert.equal(
    (await f.request("read", "s1", { snapshot_id: first.snapshot_id })).error.code,
    "snapshot_missing",
  );
});

test("escaped observation previews fit the envelope while retaining a usable ref on each page", async () => {
  const f = fixture();
  const url = "https://example.com/" + "u".repeat(1930);
  await f.request("open", "s1", { url });
  const send = f.chrome.debugger.sendCommand;
  const escaped = (code) => String.fromCharCode(code).repeat(240);
  f.tabs.get(2).title = escaped(3);
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree")
      return {
        nodes: [1, 2].map((i) => ({
          backendDOMNodeId: i,
          role: { value: "textbox" },
          name: { value: "Find" + escaped(1) },
          description: { value: escaped(2) },
          value: { value: escaped(4) },
        })),
      };
    if (method === "Runtime.evaluate" && params.returnByValue)
      return { result: { value: { text: escaped(5) + "Find", base_uri: url } } };
    if (method === "DOM.describeNode") return { node: { attributes: ["type", escaped(6)] } };
    return send(target, method, params);
  };
  const request = { query: "Find" };
  const first = (await f.request("observe", "s1", request)).result;
  assert.equal(first.elements.length, 1);
  assert.equal(first.next_element_offset, 1);
  assert.equal(first.truncated, true);
  assert.ok(JSON.stringify(first).length <= 7000);
  assert.equal(
    f.bridge.tabs.tasks.get("s1").observation.refs.get(first.elements[0].element_ref).backendNodeId,
    1,
  );
  const second = (await f.request("observe", "s1", { ...request, element_offset: first.next_element_offset }))
    .result;
  assert.equal(second.elements.length, 1);
  assert.ok(JSON.stringify(second).length <= 7000);
  assert.equal(second.next_element_offset, undefined);
  assert.equal(
    f.bridge.tabs.tasks.get("s1").observation.refs.get(second.elements[0].element_ref).backendNodeId,
    2,
  );
});

test("escaped snapshot text continues at the encoded page budget without losing characters", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  const content = "\u0001".repeat(12000);
  f.chrome.debugger.sendCommand = async (target, method, params) =>
    method === "Runtime.evaluate" && params.expression.includes("captureContent")
      ? { result: { value: content } }
      : send(target, method, params);
  let page = (await f.request("read")).result;
  let text = page.text;
  assert.equal(page.next_offset, 3999);
  while (page.next_offset !== null) {
    page = (await f.request("read", "s1", { snapshot_id: page.snapshot_id, offset: page.next_offset }))
      .result;
    assert.ok(JSON.stringify(page.text).length <= 24000);
    text += page.text;
  }
  assert.equal(text, content);
});

test("nested table rows and cells retain their owning table", () => {
  class Table {
    constructor(rows) {
      this.rows = rows;
    }
  }
  const cell = (innerText) => ({ innerText, rowSpan: 1, colSpan: 1 });
  const inner = new Table([{ cells: [cell("SKU")] }]);
  const outer = new Table([{ cells: [cell("Product SKU")] }]);
  const body = { querySelectorAll: () => [outer, inner] };
  const read = new Function(
    "document",
    "HTMLTableElement",
    "selector",
    "return (" + captureContent.toString() + ")(selector, 'table', () => undefined)",
  );
  const document = { body, querySelector: () => outer, querySelectorAll: () => [outer] };
  const all = read(document, Table, undefined);
  assert.deepEqual(
    all.map(({ table, row, cells }) => [table, row, cells.map((c) => c.text)]),
    [
      [0, 0, ["Product SKU"]],
      [1, 0, ["SKU"]],
    ],
  );
  assert.deepEqual(read(document, Table, "#outer"), all.slice(0, 1));
});

test("explicit table selector reports every match instead of reading the first table", async () => {
  const secret = "ledger-cell-secret";
  class Table {
    constructor(id, cellText) {
      this.localName = "table";
      this.id = id;
      this.innerText = "visible-" + id;
      this.rows = [{ cells: [{ innerText: cellText, rowSpan: 1, colSpan: 1 }] }];
    }
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
  }
  const orders = new Table("orders", secret);
  const draft = new Table("draft", "other-cell-secret");
  const box = (id, table) => ({
    localName: "div",
    id,
    querySelector: (selector) => (selector === "table" ? table : null),
    querySelectorAll: (selector) => (selector === "table" ? [table] : []),
  });
  const panel = box("panel", orders);
  const other = box("other", draft);
  const bare = {
    localName: "section",
    id: "",
    parentElement: { id: "region-9" },
    querySelector: () => null,
  };
  const bareNext = {
    localName: "section",
    id: "",
    parentElement: { id: "region-8" },
    querySelector: () => null,
  };
  const document = {
    body: { querySelectorAll: (selector) => (selector === "table" ? [orders, draft] : []) },
    querySelector: (selector) => (selector === ".card" || selector === "#orders" ? orders : null),
    querySelectorAll: (selector) => {
      if (selector === ".card") return [panel, other];
      if (selector === "#orders") return [orders];
      if (selector === "#panel") return [panel];
      if (selector === ".bare") return [bare, bareNext];
      if (selector === ".missing") return [];
      return [];
    },
  };
  const read = new Function(
    "document",
    "HTMLTableElement",
    "selector",
    "format",
    "return (" + captureContent.toString() + ")(selector, format, () => undefined)",
  );
  const ambiguous = read(document, Table, ".card", "table");
  assert.equal(ambiguous.ambiguous, 2);
  assert.deepEqual(ambiguous.targets, []);
  assert.equal(JSON.stringify(ambiguous).includes(secret), false);
  assert.deepEqual(read(document, Table, ".bare", "table").targets, []);
  assert.equal(read(document, Table, ".card", "text"), "visible-orders");
  assert.throws(() => read(document, Table, ".missing", "table"), /Read target missing/);
  const all = read(document, Table, undefined, "table");
  assert.equal(all.length, 2);
  assert.equal(all[0].cells[0].text, secret);
  assert.equal(read(document, Table, "#panel", "table")[0].cells[0].text, secret);
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) =>
    method === "Runtime.evaluate" && params.expression.includes("captureContent")
      ? { result: { value: ambiguous } }
      : send(target, method, params);
  const refused = await f.request("read", "s1", { mode: "tables", selector: ".card" });
  assert.equal(refused.status, "refused");
  assert.equal(refused.error.code, "target_not_unique");
  assert.match(refused.error.message, /命中 2 个元素/);
  assert.doesNotMatch(refused.error.message, /可缩小范围|仅列出部分/);
  assert.equal(refused.error.message.includes(secret), false);
  assert.equal(f.bridge.tabs.tasks.get("s1").snapshot, undefined);
  f.chrome.debugger.sendCommand = async (target, method, params) =>
    method === "Runtime.evaluate" && params.expression.includes("captureContent")
      ? { result: { value: read(document, Table, "#orders", "table") } }
      : send(target, method, params);
  const chosen = (await f.request("read", "s1", { mode: "tables", selector: "#orders" })).result;
  assert.equal(chosen.rows[0].cells[0].text, secret);
  assert.equal(chosen.rows.length, 1);
});

test("observed table selectors resolve ID-less tables and preserve long table IDs", async () => {
  class Table {
    localName = "table";
    id = "";
    constructor(values) {
      this.rows = values.map((innerText) => ({ cells: [{ innerText, rowSpan: 1, colSpan: 1 }] }));
    }
  }
  const first = new Table(["Choose a filter"]);
  const second = new Table(["Apples", "Pears"]);
  const third = new Table(["Oranges"]);
  third.id = "catalog-report-table-" + "x".repeat(22);
  third.getAttribute = (name) => (name === "aria-busy" ? "true" : null);
  const longSelector = "#" + third.id;
  const tables = new Map([
    ["table", [first, second, third]],
    ["table:nth-of-type(1)", [first]],
    ["table:nth-of-type(2)", [second]],
    [longSelector, [third]],
    ["[aria-current],[aria-sort],[aria-busy]", [third]],
  ]);
  const document = {
    baseURI: "https://example.com/",
    body: {
      localName: "body",
      innerText: "Product list",
      children: [first, second, third],
      querySelectorAll: (selector) => tables.get(selector) ?? [],
    },
    querySelectorAll: (selector) => tables.get(selector) ?? [],
  };
  for (const table of [first, second, third]) {
    table.ownerDocument = document;
    table.parentElement = document.body;
  }
  const f = fixture();
  await f.request("open", "s1", { url: document.baseURI });
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Runtime.evaluate" && /capturePageEvidence|captureContent/.test(params.expression)) {
      return {
        result: {
          value: runInNewContext(params.expression, {
            document,
            HTMLTableElement: Table,
            CSS: { escape: (s) => s },
          }),
        },
      };
    }
    return send(target, method, params);
  };
  const observation = (await f.request("observe")).result;
  const selector = "table:nth-of-type(2)";
  assert.ok(observation.structure.includes('table rows=2 selector="' + selector + '"'));
  assert.ok(observation.structure.includes('table rows=1 selector="' + longSelector + '"'));
  assert.ok(observation.structure.includes("table aria-busy=true"));
  assert.ok(!observation.structure.includes("table" + longSelector.slice(0, 33)));
  const ambiguous = await f.request("read", "s1", { mode: "tables", selector: "table" });
  assert.equal(ambiguous.status, "refused");
  assert.ok(ambiguous.error.message.includes('"' + selector + '" rows=2'));
  assert.equal(ambiguous.error.message.includes("Apples"), false);
  const scoped = await f.request("read", "s1", { mode: "tables", selector });
  assert.equal(scoped.status, "executed");
  assert.deepEqual(
    Array.from(scoped.result.rows, (row) => row.cells[0].text),
    ["Apples", "Pears"],
  );
  const byLongId = await f.request("read", "s1", { mode: "tables", selector: longSelector });
  assert.equal(byLongId.status, "executed");
  assert.equal(byLongId.result.rows[0].cells[0].text, "Oranges");
});

test("observe attaches a bounded structural note from the same page read", async () => {
  const secret = "form-secret-value";
  const header = { tagName: "TH", innerText: "Item Name", querySelector: () => null };
  const hidden = {
    tagName: "TH",
    innerText: secret,
    querySelector: () => ({ tagName: "INPUT" }),
  };
  const table = {
    localName: "table",
    id: "stock",
    rows: { length: 5 },
    tHead: { rows: { 0: { cells: [header, hidden] }, length: 1 } },
    getAttribute: (name) => (name === "aria-busy" ? "true" : null),
    querySelectorAll: () => [],
  };
  const current = {
    localName: "a",
    id: "today",
    innerText: "Today",
    getAttribute: (name) => (name === "aria-current" ? "page" : null),
  };
  const sorted = {
    localName: "th",
    id: "price",
    innerText: "Price",
    getAttribute: (name) => (name === "aria-sort" ? "ascending" : null),
  };
  const button = {
    localName: "button",
    id: "save",
    innerText: "Save",
    getAttribute: (name) => (name === "aria-busy" ? "true" : null),
  };
  const field = {
    localName: "input",
    id: "qty",
    value: secret,
    innerText: secret,
    getAttribute: (name) => (name === "aria-busy" ? "true" : null),
  };
  const body = {
    localName: "body",
    innerText: "Catalog\nItem Name",
    getAttribute: () => null,
    querySelectorAll: (selector) => {
      if (selector === "table") return [table];
      if (selector.includes("aria-current")) return [current, sorted, button, field, table];
      return [];
    },
  };
  const scan = new Function(
    "document",
    "return function(limit){return (" +
      capturePageEvidence.toString() +
      ").call(this,limit,() => undefined)}",
  )({
    body,
    baseURI: "https://fixture.example/catalog",
  });
  const page = scan(120000);
  assert.equal(page.text, "Catalog\nItem Name");
  assert.equal(page.truncated, false);
  assert.equal(page.base_uri, "https://fixture.example/catalog");
  assert.match(page.hint, /a#today aria-current=page Today/);
  assert.match(page.hint, /th#price aria-sort=ascending Price/);
  assert.match(page.hint, /button#save aria-busy=true Save/);
  assert.match(page.hint, /input#qty aria-busy=true/);
  assert.match(page.hint, /table aria-busy=true/);
  assert.match(page.hint, /table rows=5 cols=Item Name/);
  assert.equal(page.hint.includes(secret), false);
  assert.equal(page.hint.includes("truncated"), false);
  assert.ok(page.hint.length <= 400);
  assert.deepEqual(
    new Function(
      "document",
      "return function(limit){return (" +
        capturePageEvidence.toString() +
        ").call(this,limit,() => undefined)}",
    )({
      body: {
        innerText: "Catalog",
        querySelectorAll() {
          throw new Error("selector");
        },
      },
      baseURI: "https://fixture.example/catalog",
    })(120000),
    { text: "Catalog", truncated: false, base_uri: "https://fixture.example/catalog" },
  );
  const scoped = scan.call(
    {
      isConnected: true,
      innerText: "Only the card",
      localName: "section",
      id: "card",
      getAttribute: () => null,
      querySelectorAll: () => [],
    },
    5,
  );
  assert.equal(scoped.text, "Only ");
  assert.equal(scoped.truncated, true);
  assert.equal(scoped.hint, undefined);
  const many = [];
  for (let index = 0; index < 12; index++)
    many.push({
      localName: "a",
      id: "n" + index + "x".repeat(40),
      getAttribute: (name) => (name === "aria-current" ? "page" : null),
    });
  const limited = new Function(
    "document",
    "return function(limit){return (" +
      capturePageEvidence.toString() +
      ").call(this,limit,() => undefined)}",
  )({
    body: {
      localName: "body",
      innerText: "x",
      getAttribute: () => null,
      querySelectorAll: (selector) => (selector.includes("aria") ? many : []),
    },
    baseURI: "https://fixture.example/",
  })(100);
  assert.ok(limited.hint.length <= 400);
  assert.match(limited.hint, /truncated/);
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  let capturePageEvidenceCalls = 0;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Runtime.evaluate" && params.expression.includes("document.body?.innerText")) {
      assert.match(params.expression, /capturePageEvidence/);
      capturePageEvidenceCalls += 1;
      return {
        result: {
          value: { text: "Catalog", truncated: false, base_uri: "https://example.com/", hint: page.hint },
        },
      };
    }
    return send(target, method, params);
  };
  const obs = (await f.request("observe")).result;
  assert.equal(obs.structure, page.hint);
  assert.equal(obs.text, "Catalog");
  assert.equal(capturePageEvidenceCalls, 1);
  f.chrome.debugger.sendCommand = async (target, method, params) =>
    method === "Runtime.evaluate" && params.expression.includes("document.body?.innerText")
      ? {
          result: {
            value: {
              text: "Catalog",
              truncated: false,
              base_uri: "https://example.com/",
              hint: "x".repeat(401),
            },
          },
        }
      : send(target, method, params);
  assert.equal((await f.request("observe")).result.structure, undefined);
  f.chrome.debugger.sendCommand = async (target, method, params) =>
    method === "Runtime.evaluate" && params.expression.includes("document.body?.innerText")
      ? {
          result: {
            value: {
              text: "Catalog",
              truncated: false,
              base_uri: "https://example.com/",
              hint: { id: "stock" },
            },
          },
        }
      : send(target, method, params);
  assert.equal((await f.request("observe")).result.structure, undefined);
  const text = "\u0001".repeat(3500);
  const observeFilled = async (hint) => {
    const filled = fixture();
    await filled.request("open", "s1", { url: "https://example.com/" });
    const forward = filled.chrome.debugger.sendCommand;
    filled.chrome.debugger.sendCommand = async (target, method, params) =>
      method === "Runtime.evaluate" && params.expression.includes("document.body?.innerText")
        ? {
            result: {
              value: {
                text,
                truncated: false,
                base_uri: "https://example.com/",
                ...(hint === undefined ? {} : { hint }),
              },
            },
          }
        : forward(target, method, params);
    return (await filled.request("observe")).result;
  };
  const plain = await observeFilled(undefined);
  const noted = await observeFilled(page.hint);
  assert.equal(noted.text, plain.text);
  assert.equal(noted.text_truncated, plain.text_truncated);
  assert.ok(
    JSON.stringify(noted).length <= JSON.stringify(plain).length + JSON.stringify(page.hint).length + 20,
  );
  if (noted.structure !== undefined) assert.equal(noted.structure, page.hint);
});

test("table snapshots preserve row and merged-cell metadata with pagination", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  const rows = Array.from({ length: 205 }, (_, i) => ({
    table: 0,
    row: i,
    cells: [{ text: String(i), row_span: 2, col_span: 1 }],
  }));
  f.chrome.debugger.sendCommand = async (target, method, params) =>
    method === "Runtime.evaluate" && params.expression.includes("captureContent")
      ? { result: { value: rows } }
      : send(target, method, params);
  const first = (await f.request("read", "s1", { mode: "tables", limit: 12000 })).result;
  assert.equal(first.rows.length, 200);
  assert.equal(first.rows[0].cells[0].row_span, 2);
  assert.equal(first.next_offset, 200);
  assert.equal(first.coverage, "loaded_main_document");
  const continuation = { snapshot_id: first.snapshot_id, offset: first.next_offset };
  const last = (await f.request("read", "s1", continuation)).result;
  assert.equal(last.cached, true);
  assert.equal(last.mode, "tables");
  assert.deepEqual(last.rows, rows.slice(200));
  assert.equal(last.next_offset, null);
  for (const changedScope of [{ selector: "#other" }, { frame_selector: "#other-frame" }]) {
    const refused = await f.request("read", "s1", { ...continuation, ...changedScope });
    assert.equal(refused.error.code, "invalid_params");
  }
  const pastEnd = (await f.request("read", "s1", { ...continuation, offset: 999 })).result;
  assert.deepEqual(pastEnd.rows, []);
  assert.equal(pastEnd.offset, rows.length);
  assert.equal(pastEnd.next_offset, null);
  assert.equal(
    (await f.request("read", "s1", { ...continuation, mode: "text" })).error.code,
    "snapshot_missing",
  );
});

test("wait allows the target iframe to mount before the condition matches", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  let polls = 0;
  f.bridge.pageValue = async (_session, _expression, _timeout, frame) => {
    assert.equal(frame, "#editor");
    if (++polls === 1) throw Object.assign(new Error("Frame has not mounted"), { code: "target_missing" });
    return true;
  };
  const receipt = await f.request("wait", "s1", {
    frame_selector: "#editor",
    selector: "#ready",
    timeout_ms: 1000,
  });
  assert.equal(receipt.result.matched, true);
  assert.equal(polls, 2);
});

test("condition waits poll without input, time out, and stop promptly when task closes", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  let checks = 0;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Runtime.evaluate" && params.expression.includes("checkCondition"))
      return { result: { value: ++checks > 1 } };
    return send(target, method, params);
  };
  assert.equal((await f.request("wait", "s1", { selector: "#ready", timeout_ms: 500 })).result.matched, true);
  checks = -100;
  assert.equal(
    (await f.request("wait", "s1", { selector: "#missing", timeout_ms: 0 })).error.code,
    "wait_timeout",
  );
  const waiting = f.request("wait", "s1", { selector: "#missing", timeout_ms: 20000 });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await f.request("close");
  assert.equal((await waiting).error.code, "session_closed");
  assert.equal(f.calls.filter((call) => call[0].startsWith("Input.")).length, 0);
});

test("evaluate returns bounded serializable values and never replays failed scripts", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  let runs = 0;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Runtime.evaluate" && params.expression === "test-script") {
      runs++;
      return { result: { value: { saved: 3 } } };
    }
    if (method === "Runtime.evaluate" && params.expression === "failed-script") {
      runs++;
      throw Error("lost");
    }
    if (method === "Runtime.evaluate" && params.expression === "exception-script") {
      runs++;
      return { exceptionDetails: { text: "Script threw after starting" } };
    }
    return send(target, method, params);
  };
  assert.deepEqual((await f.request("evaluate", "s1", { expression: "test-script" })).result.value, {
    saved: 3,
  });
  const failed = await f.request("evaluate", "s1", { expression: "failed-script" });
  // The script was submitted before it failed, so the task tab stays for a follow-up observe.
  assert.equal(failed.status, "outcome_unknown");
  assert.equal(failed.error.code, "outcome_unknown");
  assert.equal(failed.error.recovery.action, "browser_observe");
  assert.equal(failed.error.recovery.task_tab, "open");
  const exception = await f.request("evaluate", "s1", { expression: "exception-script" });
  assert.equal(exception.status, "outcome_unknown");
  assert.equal(exception.error.cause.code, "page_script_failed");
  assert.equal(runs, 3);
  assert.equal(f.bridge.tabs.tasks.size, 1);
  assert.deepEqual(f.removed, []);
  assert.equal(f.tabs.has(2), true);
});

test("css count reads matches without dropping or renewing the observation", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const observed = (await f.request("observe")).result;
  const observation = f.bridge.tabs.tasks.get("s1").observation;
  assert.equal(observation.id, observed.observation_id);
  const { result: child } = await api(f, "new_page", { url: "https://child.example/" });
  const childObserved = (await api(f, "observe", {}, child.id)).result;
  const childPage = [...f.bridge.tabs.tasks.values()].find((page) => page.pageId === child.id);
  const childObservation = childPage.observation;
  assert.equal(childObservation.id, childObserved.observation_id);
  assert.notEqual(childObservation, observation);
  f.chrome.debugger.onEvent.emit({ tabId: 2 }, "Runtime.executionContextCreated", {
    context: { id: 73, auxData: { frameId: "child-frame", isDefault: true } },
  });
  f.chrome.debugger.onEvent.emit({ tabId: childPage.tabId }, "Runtime.executionContextCreated", {
    context: { id: 81, auxData: { frameId: "child-frame", isDefault: true } },
  });
  const send = f.chrome.debugger.sendCommand;
  const selectors = [];
  const countedIn = [];
  let mutated = false;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Runtime.evaluate" && params.objectGroup === "abridge-frame") {
      if (params.expression.includes(JSON.stringify("["))) return { result: { value: "invalid_selector" } };
      return { result: { objectId: "frame-element" } };
    }
    if (method === "DOM.describeNode" && params.objectId === "frame-element")
      return { node: { frameId: "child-frame" } };
    if (
      method === "Runtime.evaluate" &&
      typeof params.expression === "string" &&
      params.expression.includes("document.querySelectorAll(")
    ) {
      countedIn.push({ tabId: target.tabId, contextId: params.contextId, expression: params.expression });
      if (params.expression.includes(JSON.stringify("#empty-result"))) return { result: {} };
      const document = {
        querySelectorAll(selector) {
          selectors.push(selector);
          if (selector === "[") throw new DOMException("invalid selector", "SyntaxError");
          if (selector === ".none") return [];
          if (selector === ".row") return [{}, {}];
          if (selector === '.row[data-id="x"]') return [{}];
          if (selector === '"];mutated=true;//') return [];
          throw new Error("unexpected");
        },
      };
      try {
        return { result: { value: Function("document", `return ${params.expression}`)(document) } };
      } catch (error) {
        return { exceptionDetails: { text: error.message, exception: { description: error.message } } };
      }
    }
    return send(target, method, params);
  };
  const main = await api(f, "count", { selector: ".row" });
  assert.equal(main.status, "executed");
  assert.equal(main.result.value, 2);
  assert.equal(
    countedIn.at(-1).expression,
    '(()=>{try{return document.querySelectorAll(".row").length}catch(error){if(error&&error.name==="SyntaxError")return "invalid_selector";throw error}})()',
  );
  assert.equal(countedIn.at(-1).contextId, undefined);
  assert.equal(countedIn.at(-1).tabId, 2);
  assert.equal(selectors.at(-1), ".row");
  assert.equal(f.bridge.tabs.tasks.get("s1").observation, observation);
  const none = await api(f, "count", { selector: ".none" });
  assert.equal(none.result.value, 0);
  assert.equal(f.bridge.tabs.tasks.get("s1").observation, observation);
  const quoted = '.row[data-id="x"]';
  assert.equal((await api(f, "count", { selector: quoted })).result.value, 1);
  assert.equal(selectors.at(-1), quoted);
  const sneaky = '"];mutated=true;//';
  assert.equal((await api(f, "count", { selector: sneaky })).result.value, 0);
  assert.equal(selectors.at(-1), sneaky);
  assert.equal(mutated, false);
  const invalid = await api(f, "count", { selector: "[" });
  assert.equal(invalid.status, "refused");
  assert.equal(invalid.error.code, "invalid_selector");
  assert.notEqual(invalid.status, "outcome_unknown");
  assert.equal(f.bridge.tabs.tasks.get("s1").observation, observation);
  const exploded = await api(f, "count", { selector: ".explode" });
  assert.equal(exploded.status, "failed");
  assert.equal(exploded.error.code, "page_script_failed");
  assert.equal(exploded.result, undefined);
  assert.notEqual(exploded.status, "outcome_unknown");
  assert.equal(f.bridge.tabs.tasks.get("s1").observation, observation);
  const empty = await api(f, "count", { selector: "#empty-result" });
  assert.equal(empty.status, "failed");
  assert.equal(empty.error.code, "read_failed");
  assert.equal(empty.result, undefined);
  assert.equal(f.bridge.tabs.tasks.get("s1").observation, observation);
  const before = f.calls.length;
  const injected = await api(f, "count", { selector: ".row", expression: "window.hacked=1" });
  assert.equal(injected.status, "refused");
  assert.equal(injected.error.code, "invalid_params");
  assert.equal(f.calls.length, before);
  assert.equal(f.bridge.tabs.tasks.get("s1").observation, observation);
  const framed = await api(f, "count", { selector: ".row", frame_selector: "#box" });
  assert.equal(framed.result.value, 2);
  assert.equal(countedIn.at(-1).contextId, 73);
  assert.equal(countedIn.at(-1).tabId, 2);
  const badFrame = await api(f, "count", { selector: ".row", frame_selector: "[" });
  assert.equal(badFrame.status, "refused");
  assert.equal(badFrame.error.code, "invalid_selector");
  assert.equal(f.bridge.tabs.tasks.get("s1").observation, observation);
  const childCount = await api(f, "count", { selector: ".row" }, child.id);
  assert.equal(childCount.result.value, 2);
  assert.equal(countedIn.at(-1).tabId, childPage.tabId);
  assert.equal(countedIn.at(-1).contextId, undefined);
  assert.equal(childPage.observation, childObservation);
  const childFrame = await api(f, "count", { selector: ".none", frame_selector: "#box" }, child.id);
  assert.equal(childFrame.result.value, 0);
  assert.equal(countedIn.at(-1).tabId, childPage.tabId);
  assert.equal(countedIn.at(-1).contextId, 81);
  assert.equal(childPage.observation, childObservation);
  assert.equal(f.bridge.tabs.tasks.get("s1").observation, observation);
  const expires = observation.expires;
  const childExpires = childObservation.expires;
  f.advance(70000);
  const again = await api(f, "count", { selector: ".row" });
  assert.equal(again.result.value, 2);
  assert.equal(f.bridge.tabs.tasks.get("s1").observation, observation);
  assert.equal(observation.id, observed.observation_id);
  assert.equal(observation.expires, expires);
  assert.equal(childPage.observation, childObservation);
  assert.equal(childObservation.id, childObserved.observation_id);
  assert.equal(childObservation.expires, childExpires);
  assert.ok(observation.expires <= f.bridge.now());
  const stale = await f.request("act", "s1", {
    observation_id: observation.id,
    action: { type: "click", element_ref: "e1" },
    observe_after: false,
  });
  assert.equal(stale.error.code, "stale_observation");
  assert.equal(f.bridge.tabs.tasks.get("s1").observation, observation);
  const written = await f.request("evaluate", "s1", { expression: "1+1" });
  assert.equal(written.status, "executed");
  assert.equal(f.bridge.tabs.tasks.get("s1").observation, null);
  assert.equal(childPage.observation, childObservation);
});

test("locator actions resolve each target anew and reject ambiguous selectors", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  let ambiguous = false;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree") {
      const ax = { role: { value: "StaticText" }, name: { value: "Add" } };
      return {
        nodes: [
          { ...ax, backendDOMNodeId: 101 },
          { ...ax, backendDOMNodeId: 102 },
          { ...ax, ignored: true, backendDOMNodeId: 103 },
          { role: ax.role, description: ax.name, backendDOMNodeId: 104 },
        ],
      };
    }
    if (method === "DOM.resolveNode" && params.objectGroup === "abridge-locator-scope")
      return { object: { objectId: String(params.backendNodeId) } };
    if (method === "Runtime.callFunctionOn" && params.objectId === "100") {
      assert.deepEqual(params.arguments, [{ objectId: "101" }, { objectId: "102" }]);
      const doc = {};
      const scope = { ownerDocument: doc, isConnected: true };
      const host = { parentNode: scope };
      const slot = { parentNode: { nodeType: 11, host } };
      const slotted = { ownerDocument: doc, isConnected: true, assignedSlot: slot };
      const other = { ownerDocument: {}, isConnected: true, parentNode: scope };
      const check = Function("return (" + params.functionDeclaration + ")")();
      return { result: { value: check.call(scope, slotted, other) } };
    }
    if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
    if (method === "DOM.querySelectorAll") return { nodeIds: ambiguous ? [3, 4] : [3] };
    if (method === "DOM.describeNode") return { node: { backendNodeId: 100 } };
    return send(target, method, params);
  };
  for (const text of ["one", "two", "three"])
    assert.equal(
      (await f.request("locate_act", "s1", { selector: "#name", action: { type: "fill", text } })).result
        .executed,
      true,
    );
  const semantic = await f.request("locate_act", "s1", {
    selector: { within: "#row", role: "statictext", name: "Add" },
    action: { type: "click" },
  });
  assert.equal(semantic.result.input_dispatched, true);
  ambiguous = true;
  assert.equal(
    (await f.request("locate_act", "s1", { selector: "button", action: { type: "click" } })).error.code,
    "target_not_unique",
  );
});

test("scoped semantic locator checks later batches for duplicates before dispatch", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  const sizes = [];
  let released = 0;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
    if (method === "DOM.querySelectorAll") return { nodeIds: [5] };
    if (method === "DOM.describeNode") return { node: { backendNodeId: 5 } };
    if (method === "Accessibility.getFullAXTree")
      return {
        nodes: Array.from({ length: 23 }, (_, i) => ({
          role: { value: "button" },
          name: { value: "Add" },
          backendDOMNodeId: i + 100,
        })),
      };
    if (method === "DOM.resolveNode" && params.objectGroup === "abridge-locator-scope")
      return { object: { objectId: String(params.backendNodeId) } };
    if (method === "Runtime.callFunctionOn" && params.objectId === "5") {
      sizes.push(params.arguments.length);
      return { result: { value: params.arguments.map(({ objectId }) => ["100", "122"].includes(objectId)) } };
    }
    if (method === "Runtime.releaseObjectGroup" && params.objectGroup === "abridge-locator-scope") released++;
    return send(target, method, params);
  };
  const response = await f.request("locate_act", "s1", {
    selector: { within: "#sku", role: "button", name: "Add" },
    action: { type: "click" },
  });
  assert.equal(response.error.code, "target_not_unique");
  assert.deepEqual(sizes, [16, 7]);
  assert.equal(released, 2);
  assert.equal(
    f.calls.some(([method]) => method.startsWith("Input.")),
    false,
  );
});

test("locator refusal distinguishes missing, invalid, ambiguous and transport failures before input", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const original = f.bridge.tabs.tasks.get("s1").observation;
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
    if (method === "DOM.querySelectorAll") {
      if (["[", "#broken"].includes(params.selector)) throw Error("CDP lookup error");
      return {
        nodeIds: params.selector === "#missing" ? [] : params.selector === ".duplicate" ? [1, 2] : [1],
      };
    }
    if (method === "DOM.describeNode") return { node: { backendNodeId: 100, frameId: "frame" } };
    if (method === "Accessibility.getFullAXTree") return { nodes: [] };
    if (method === "Runtime.evaluate") {
      if (params.objectGroup === "abridge-frame") return { result: { objectId: "frame" } };
      return { result: { value: params.expression.includes('document.querySelector("[")') } };
    }
    if (method === "Runtime.callFunctionOn" && params.objectId === "frame")
      return { result: { value: params.arguments[0].value === "[" ? "invalid_selector" : 0 } };
    return send(target, method, params);
  };
  for (const [selector, frame_selector, status, code] of [
    ["#missing", undefined, "refused", "target_missing"],
    [{ role: "button", name: "Absent" }, undefined, "refused", "target_missing"],
    [".duplicate", undefined, "refused", "target_not_unique"],
    ["[", undefined, "refused", "invalid_selector"],
    ["[", "#frame", "refused", "invalid_selector"],
    ["#missing", "#frame", "refused", "target_missing"],
    ["#broken", undefined, "failed", "browser_error"],
  ]) {
    const response = await f.request("locate_act", "s1", {
      selector,
      frame_selector,
      action: { type: "click" },
    });
    assert.equal(response.status, status);
    assert.equal(response.error.code, code);
  }
  assert.equal(f.bridge.tabs.tasks.get("s1").observation, original);
  assert.equal(
    f.calls.some(([method]) => method.startsWith("Input.")),
    false,
  );
});

test("press, select, scroll and hover expose distinct native or semantic routes", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  for (const action of [
    { type: "press", key: "Enter" },
    { type: "select", values: ["a"] },
    { type: "scroll", delta_y: 300 },
    { type: "hover" },
  ]) {
    const observation = (await f.request("observe")).result;
    assert.equal(
      (
        await f.request("act", "s1", {
          observation_id: observation.observation_id,
          action: { ...action, element_ref: "e1" },
        })
      ).result.executed,
      true,
    );
  }
  assert.deepEqual(
    f.calls.filter((call) => call[0] === "Input.dispatchKeyEvent").map((call) => call[2].type),
    ["keyDown", "keyUp"],
  );
  assert.equal(
    f.calls.filter((call) => call[0] === "Input.dispatchMouseEvent" && call[2].type === "mouseWheel").length,
    0,
  );
});

test("same-origin frames evaluate in their default context and unsupported frames never fall back", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  let unsupported = false;
  const evaluations = [];
  f.chrome.debugger.onEvent.emit({ tabId: 2 }, "Runtime.executionContextCreated", {
    context: { id: 73, auxData: { frameId: "child-frame", isDefault: true } },
  });
  // An extension isolated world must never replace the site's default world.
  f.chrome.debugger.onEvent.emit({ tabId: 2 }, "Runtime.executionContextCreated", {
    context: { id: 74, auxData: { frameId: "child-frame", isDefault: false } },
  });
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Runtime.evaluate" && params.objectGroup === "abridge-frame")
      return { result: unsupported ? { value: "unsupported_frame" } : { objectId: "frame-element" } };
    if (method === "DOM.describeNode" && params.objectId === "frame-element")
      return { node: { frameId: "child-frame" } };
    if (method === "Runtime.evaluate" && params.contextId !== undefined) {
      assert.equal(params.contextId, 73);
      evaluations.push(params);
      return {
        result: {
          value: params.expression.includes("checkCondition")
            ? true
            : params.expression.includes("captureContent")
              ? "frame contents"
              : 42,
        },
      };
    }
    if (method === "Runtime.callFunctionOn" && params.objectId === "frame-element") {
      assert.match(params.functionDeclaration, /this.contentDocument.querySelectorAll/);
      return { result: { objectId: "frame-node" } };
    }
    if (method === "DOM.describeNode" && params.objectId === "frame-node")
      return { node: { backendNodeId: 100 } };
    return send(target, method, params);
  };
  const args = { frame_selector: "#embedded" };
  const snapshot = (await f.request("read", "s1", args)).result;
  assert.equal(snapshot.text, "frame contents");
  assert.equal(
    (await f.request("read", "s1", { snapshot_id: snapshot.snapshot_id, offset: 1 })).result.coverage,
    "loaded_same_origin_frame",
  );
  assert.equal((await f.request("wait", "s1", { ...args, selector: "#ready" })).result.matched, true);
  assert.equal(
    (await f.request("evaluate", "s1", { ...args, expression: "window.answer=42; window.answer" })).result
      .value,
    42,
  );
  assert.equal(evaluations.length, 3);
  assert.equal(evaluations[2].expression, "window.answer=42; window.answer");
  assert.equal(
    (
      await f.request("locate_act", "s1", {
        ...args,
        selector: "#name",
        action: { type: "fill", text: "framed" },
        verify: { selector: "#name", state: "value", value: "framed" },
      })
    ).result.verification.matched,
    true,
  );
  f.chrome.debugger.onEvent.emit({ tabId: 2 }, "Runtime.executionContextDestroyed", {
    executionContextId: 73,
  });
  assert.equal(
    (await f.request("evaluate", "s1", { ...args, expression: "6*7" })).error.code,
    "unsupported_frame",
  );
  assert.equal(evaluations.length, 4, "Destroyed contexts cannot run in the main document");
  unsupported = true;
  const before = f.calls.length;
  for (const method of ["read", "wait", "evaluate", "locate_act", "count"]) {
    const params = {
      read: { ...args, selector: "#name" },
      wait: { ...args, selector: "#name" },
      evaluate: { ...args, expression: "6*7" },
      locate_act: { ...args, selector: "#name", action: { type: "fill", text: "wrong document" } },
      count: { ...args, selector: ".row" },
    };
    const result =
      method === "count"
        ? await api(f, "count", params.count)
        : await f.request(method, "s1", params[method]);
    assert.equal(result.error.code, "unsupported_frame");
  }
  assert.equal(f.calls.slice(before).filter((call) => call[0].startsWith("Input.")).length, 0);
});

test("frame selector reports syntax, count and unsupported document before running page code", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  class Frame {
    contentDocument = null;
  }
  const send = f.chrome.debugger.sendCommand;
  let submitted = false;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Runtime.evaluate" && params.objectGroup === "abridge-frame") {
      const document = {
        querySelectorAll(selector) {
          switch (selector) {
            case "[":
              throw new DOMException("invalid selector", "SyntaxError");
            case ".missing":
              return [];
            case ".duplicate":
              return [new Frame(), new Frame()];
            case "#not-frame":
              return [{}];
            case "#cross-origin":
              return [new Frame()];
            default:
              throw Error("document unavailable");
          }
        },
      };
      try {
        return {
          result: {
            value: Function("document", "HTMLIFrameElement", `return ${params.expression}`)(document, Frame),
          },
        };
      } catch (error) {
        return { exceptionDetails: { text: error.message } };
      }
    }
    if (method === "Runtime.evaluate") submitted = true;
    return send(target, method, params);
  };
  for (const [selector, code, status] of [
    ["[", "invalid_selector", "refused"],
    [".missing", "target_missing", "refused"],
    [".duplicate", "target_not_unique", "refused"],
    ["#not-frame", "unsupported_frame", "refused"],
    ["#cross-origin", "unsupported_frame", "refused"],
    ["#unavailable", "locator_failed", "failed"],
  ]) {
    const result = await f.request("evaluate", "s1", {
      frame_selector: selector,
      expression: "window.executed=true",
    });
    assert.equal(result.status, status);
    assert.equal(result.error.code, code);
  }
  assert.equal(submitted, false);
});
test("frame context tracking clears on context reset, detach and tab release", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const created = () =>
    f.chrome.debugger.onEvent.emit({ tabId: 2 }, "Runtime.executionContextCreated", {
      context: { id: 9, auxData: { frameId: "child", isDefault: true } },
    });
  created();
  assert.equal(f.bridge.tabs.frameContexts.get(2).get("child"), 9);
  f.chrome.debugger.onEvent.emit({ tabId: 2 }, "Runtime.executionContextsCleared", {});
  assert.equal(f.bridge.tabs.frameContexts.has(2), false);
  created();
  f.chrome.debugger.onDetach.emit({ tabId: 2 });
  assert.equal(f.bridge.tabs.frameContexts.has(2), false);
  created();
  await f.request("close");
  assert.equal(f.bridge.tabs.frameContexts.has(2), false);
  created();
  assert.equal(f.bridge.tabs.frameContexts.has(2), false);
});

test("first read uses the document reported during debugger attachment", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://a.example/" });
  f.chrome.debugger.onDetach.emit({ tabId: 2 });
  const send = f.chrome.debugger.sendCommand;
  let attached = false;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Page.enable") {
      attached = true;
      f.chrome.debugger.onEvent.emit(target, "Page.frameNavigated", { frame: { id: "main" } });
    }
    if (method === "Runtime.evaluate" && params.expression.includes("captureContent"))
      return { result: { value: "Current document" } };
    return send(target, method, params);
  };
  assert.equal((await f.request("read")).result.text, "Current document");
  assert.equal(attached, true);
});

test("read refuses navigation races without publishing misattributed snapshots", async () => {
  for (const changedURL of [true, false]) {
    const f = fixture();
    await f.request("open", "s1", { url: "https://a.example/" });
    const send = f.chrome.debugger.sendCommand;
    f.chrome.debugger.sendCommand = async (target, method, params) => {
      if (method === "Runtime.evaluate" && params.expression.includes("captureContent")) {
        if (changedURL) f.tabs.get(2).url = "https://b.example/";
        f.chrome.tabs.onUpdated.emit(2, {
          status: "loading",
          ...(changedURL ? { url: "https://b.example/" } : {}),
        });
        return { result: { value: "Document A text" } };
      }
      return send(target, method, params);
    };
    assert.equal((await f.request("read")).error.code, "stale_observation");
    assert.equal(f.bridge.tabs.tasks.get("s1").snapshot, undefined);
  }
});

test("navigation before the commit point refuses, navigation after it is unknown, and neither types or clicks", async () => {
  // hover moves the pointer after the commit point, so the outcome is unknown.
  // fill's navigation comes from the read-only validateInput preflight, which runs before it,
  // so the refusal is definite and safe to retry after a fresh observe.
  for (const [kind, code, status] of [
    ["hover", "outcome_unknown", "outcome_unknown"],
    ["fill", "stale_observation", "refused"],
  ]) {
    const f = fixture();
    const opened = await f.request("open", "s1", { url: "https://example.com/" });
    const send = f.chrome.debugger.sendCommand;
    f.chrome.debugger.sendCommand = async (target, method, params) => {
      const result = await send(target, method, params);
      if (
        (kind === "hover" && method === "Input.dispatchMouseEvent" && params.type === "mouseMoved") ||
        (kind === "fill" &&
          method === "Runtime.callFunctionOn" &&
          params.functionDeclaration.includes("selectNodeContents"))
      ) {
        f.tabs.get(2).url = "https://example.com/new";
        f.chrome.tabs.onUpdated.emit(2, { status: "loading" });
      }
      return result;
    };
    const action =
      kind === "hover"
        ? { type: "click", element_ref: "e1" }
        : { type: "fill", element_ref: "e2", text: "do not type" };
    const result = await f.request("act", "s1", {
      observation_id: opened.result.observation.observation_id,
      action,
    });
    assert.equal(result.error.code, code, kind);
    assert.equal(result.status, status, kind);
    assert.equal(
      f.calls.filter(
        (call) =>
          call[0] === "Input.insertText" ||
          (call[0] === "Input.dispatchMouseEvent" && call[2].type === "mousePressed"),
      ).length,
      0,
    );
    assert.deepEqual(f.removed, []);
    if (kind === "fill") {
      assert.equal(result.error.recovery, undefined);
      assert.equal(result.error.page.url, "https://example.com/new");
    } else {
      assert.equal(result.error.recovery.action, "browser_observe");
      assert.equal(result.error.recovery.task_tab, "open");
    }
  }
});

test("native frame coordinates reject transformed frame ancestors", () => {
  const top = {
    getComputedStyle: () => ({ transform: "matrix(2,0,0,2,0,0)", perspective: "none", zoom: "1" }),
  };
  const frame = { ownerDocument: { defaultView: top }, parentElement: null };
  const win = {
    innerWidth: 100,
    innerHeight: 100,
    top,
    frameElement: frame,
    getComputedStyle: () => ({ visibility: "visible", display: "block" }),
  };
  const target = {
    isConnected: true,
    scrollIntoView() {},
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 10, height: 10 }),
    matches: () => false,
    closest: () => null,
    contains: () => false,
  };
  target.ownerDocument = { defaultView: win, elementFromPoint: () => target };
  assert.throws(() => prepareInput.call(target), /Transformed frames are unsupported/);
});

test("a click checks its original point after mousemove and never waits for a screenshot", async () => {
  for (const hit of [true, false]) {
    const f = fixture();
    const opened = await f.request("open", "s1", { url: "https://example.com/" });
    const command = f.chrome.debugger.sendCommand;
    const stages = [];
    f.chrome.debugger.sendCommand = async (target, method, params) => {
      if (method === "Page.captureScreenshot") throw Error("Unexpected screenshot");
      if (method === "Input.dispatchMouseEvent") stages.push(params.type);
      if (method === "Runtime.callFunctionOn" && params.functionDeclaration.includes("pointerStillHits")) {
        stages.push("hit-test");
        return { result: { value: hit } };
      }
      return command(target, method, params);
    };
    const result = await f.request("act", "s1", {
      observation_id: opened.result.observation.observation_id,
      action: { type: "click", element_ref: "e1" },
      observe_after: false,
    });
    assert.deepEqual(stages, ["mouseMoved", "hit-test", ...(hit ? ["mousePressed", "mouseReleased"] : [])]);
    if (hit) assert.equal(result.result.input_dispatched, true);
    else {
      assert.equal(result.error.code, "pointer_target_changed");
      assert.equal(result.error.input_dispatched, false);
    }
  }
});

test("fill and press deliver native input when the compositor warmup capture fails", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const command = f.chrome.debugger.sendCommand;
  let captures = 0;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Page.captureScreenshot" && params.clip?.width === 1) {
      captures++;
      throw Error("Compositor unavailable");
    }
    return command(target, method, params);
  };
  let observation_id = (await f.request("observe")).result.observation_id;
  for (const action of [
    { type: "fill", element_ref: "e2", text: "typed" },
    { type: "press", element_ref: "e1", key: "Enter" },
  ]) {
    const result = await f.request("act", "s1", { observation_id, action });
    assert.equal(result.result?.executed, true, action.type);
    observation_id = result.result.observation.observation_id;
  }
  assert.equal(captures, 0);
  assert.equal(f.calls.find((call) => call[0] === "Input.insertText")[2].text, "typed");
  assert.deepEqual(
    f.calls.filter((call) => call[0] === "Input.dispatchKeyEvent").map((call) => call[2].type),
    ["keyDown", "keyUp"],
  );
});

test("native click holds before releasing and rejects invalid durations before input", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const observation = (await f.request("observe")).result;
  for (const hold_ms of [-1, 10001, 1.5, "10"]) {
    const result = await f.request("act", "s1", {
      observation_id: observation.observation_id,
      action: { type: "click", element_ref: "e1", hold_ms },
      observe_after: false,
    });
    assert.equal(result.error?.code, "invalid_action");
  }
  assert.equal(
    f.calls.some((c) => c[0] === "Input.dispatchMouseEvent"),
    false,
  );
  const command = f.chrome.debugger.sendCommand;
  let pressed, released;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") pressed = performance.now();
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased")
      released = performance.now();
    return command(target, method, params);
  };
  const result = await f.request("act", "s1", {
    observation_id: observation.observation_id,
    action: { type: "click", element_ref: "e1", hold_ms: 60 },
    observe_after: false,
  });
  assert.equal(result.result?.executed, true);
  assert.ok(released - pressed >= 50);
});

test("observations include explicitly labelled generic controls", async () => {
  const f = fixture();
  const command = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) =>
    method === "Accessibility.getFullAXTree"
      ? {
          nodes: [
            {
              backendDOMNodeId: 101,
              role: { value: "generic" },
              name: { value: "" },
              description: { value: "点赞（Q）" },
            },
          ],
        }
      : command(target, method, params);
  await f.request("open", "s1", { url: "https://example.com/" });
  const result = await f.request("observe", "s1", { query: "点赞" });
  assert.equal(result.result.elements.length, 1);
  assert.equal(result.result.elements[0].name, "点赞（Q）");
  assert.equal(result.result.elements[0].accessible_name, "");
});

test("closing during a held click cancels promptly without replaying input", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const observation = (await f.request("observe")).result;
  const command = f.chrome.debugger.sendCommand;
  let pressed;
  const ready = new Promise((resolve) => {
    pressed = resolve;
  });
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    const result = await command(target, method, params);
    if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") pressed();
    return result;
  };
  const pending = f.request("act", "s1", {
    observation_id: observation.observation_id,
    action: { type: "click", element_ref: "e1", hold_ms: 10000 },
    observe_after: false,
  });
  await ready;
  await f.request("close");
  const result = await pending;
  assert.ok(result.error);
  assert.deepEqual(f.removed, [2]);
  assert.equal(
    f.calls.filter((c) => c[0] === "Input.dispatchMouseEvent" && c[2].type === "mousePressed").length,
    1,
  );
});

test("concurrent cleanup waits for the same removal before a new task starts", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const remove = f.chrome.tabs.remove;
  let release, entered;
  const started = new Promise((resolve) => (entered = resolve));
  let calls = 0;
  f.chrome.tabs.remove = async (id) => {
    calls++;
    entered();
    await new Promise((resolve) => (release = resolve));
    await remove(id);
  };
  let secondDone = false;
  const first = f.bridge.close("s1");
  await started;
  const second = f.bridge.close("s1").then(() => (secondDone = true));
  const opening = f.request("open", "s2", { url: "https://example.com/new" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(secondDone, false);
  assert.equal(f.calls.filter((entry) => entry[0] === "create").length, 1);
  release();
  await Promise.all([first, second]);
  assert.equal((await opening).result.tab_id, 3);
  assert.equal(calls, 1);
});

test("field reads keep the same refs and expiry while evaluation invalidates those refs", async () => {
  const f = fixture();
  const opened = await f.request("open", "s1", { url: "https://example.com/" });
  const session = f.bridge.tabs.tasks.get("s1");
  const observation = session.observation;
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (...args) => {
    if (args[1] === "Runtime.evaluate" && args[2].expression.includes("function captureFields"))
      return { result: { value: { fields: [{ type: "text", value: "draft" }], truncated: false } } };
    return send(...args);
  };
  const status = await f.request("read", "s1", { mode: "fields", selector: "#form" });
  assert.equal(status.status, "executed");
  assert.deepEqual(status.result.fields, [{ type: "text", value: "draft" }]);
  assert.equal(session.observation, observation);
  const params = {
    observation_id: opened.result.observation.observation_id,
    action: { type: "click", element_ref: "e1" },
    observe_after: false,
  };
  assert.equal((await f.request("act", "s1", params)).status, "executed");
  const next = (await f.request("observe", "s1")).result;
  assert.equal((await f.request("evaluate", "s1", { expression: "1" })).status, "executed");
  const stale = await f.request("act", "s1", { ...params, observation_id: next.observation_id });
  assert.equal(stale.error.input_dispatched, false);
  assert.match(stale.error.message, /页面求值已提交/);
});

test("evaluate setup timeout does not submit a script or consume the observation", async () => {
  const f = fixture();
  const opened = await f.request("open", "s1", { url: "https://example.com/" });
  const get = f.chrome.tabs.get;
  f.chrome.tabs.get = () => new Promise(() => {});
  const before = f.calls.length;
  const result = await f.request("evaluate", "s1", { expression: "1", timeout_ms: 10 });
  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "evaluation_setup_timeout");
  assert.equal(f.calls.length, before);
  f.chrome.tabs.get = get;
  assert.equal((await f.request("state")).result.observation_id, opened.result.observation.observation_id);
});

test("evaluate timeout keeps the task tab, keeps the original cause and never replays", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  let runs = 0;
  f.chrome.debugger.sendCommand = async (...args) => {
    if (args[1] === "Runtime.evaluate" && args[2].expression === "pending-script") {
      runs++;
      return new Promise(() => {});
    }
    return send(...args);
  };
  let removals = 0;
  f.chrome.tabs.remove = async () => {
    removals++;
  };
  const result = await f.request("evaluate", "s1", { expression: "pending-script", timeout_ms: 10 });
  // The script was submitted, so the outcome is unknown: the tab stays for a follow-up observe.
  assert.equal(result.status, "outcome_unknown");
  assert.equal(result.error.code, "outcome_unknown");
  assert.equal(result.error.recovery.action, "browser_observe");
  assert.equal(result.error.recovery.task_tab, "open");
  assert.equal(result.error.cause.code, "evaluation_timeout");
  assert.match(JSON.stringify(result.error), /超时/);
  assert.equal(result.error.cleanup_error, undefined);
  assert.equal(removals, 0);
  assert.deepEqual(f.removed, []);
  assert.equal(f.bridge.tabs.ownedTabs.has(2), true);
  assert.equal(f.bridge.tabs.tasks.size, 1);
  assert.equal(runs, 1, "A timed-out script is never replayed");
});

test("missing task tab requires reopening and never replays an old action", async () => {
  const f = fixture();
  const opened = await f.request("open", "s1", { url: "https://example.com/" });
  await f.chrome.tabs.remove(2);
  const missing = await f.request("act", "s1", {
    observation_id: opened.result.observation.observation_id,
    action: { type: "click", element_ref: "e1" },
  });
  assert.equal(missing.error.code, "task_tab_missing");
  const reopened = await f.request("open", "s1", { url: "https://example.com/new" });
  assert.equal(reopened.result.tab_id, 3);
  assert.equal(f.calls.filter((entry) => entry[0] === "Input.dispatchMouseEvent").length, 0);
});

test("query arrays reject empty, blank and oversized terms before changing observations", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const original = f.bridge.tabs.tasks.get("s1").observation;
  for (const query of ["", " ", [], [""], ["valid", " "], ["x".repeat(201)], Array(21).fill("x")]) {
    assert.equal((await f.request("observe", "s1", { query })).error.code, "invalid_params");
    assert.equal(f.bridge.tabs.tasks.get("s1").observation, original);
  }
});

test("stop or close while a new open waits for old cleanup prevents the new tab", async () => {
  for (const ending of ["stop", "close"]) {
    const f = fixture();
    await f.request("open", "s1", { url: "https://example.com/" });
    const remove = f.chrome.tabs.remove;
    let release, entered;
    const started = new Promise((resolve) => (entered = resolve));
    f.chrome.tabs.remove = async (id) => {
      entered();
      await new Promise((resolve) => (release = resolve));
      await remove(id);
    };
    const closing = f.bridge.close("s1");
    await started;
    const opening = f.request("open", "s2", { url: "https://example.com/new" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const endingTask = ending === "stop" ? f.bridge.stop() : f.bridge.close("s2");
    release();
    await Promise.all([closing, endingTask]);
    const result = await opening;
    assert.equal(result.error.code, "session_closed", ending);
    assert.equal(f.calls.filter((entry) => entry[0] === "create").length, 1, ending);
  }
});

test("cancelled open during tab creation removes the late tab and does not navigate or observe", async () => {
  const f = fixture();
  const create = f.chrome.tabs.create;
  let release,
    entered,
    cancelled = false;
  const started = new Promise((resolve) => (entered = resolve));
  f.chrome.tabs.create = async (params) => {
    entered();
    await new Promise((resolve) => (release = resolve));
    return create(params);
  };
  const opening = f.bridge.dispatch({
    id: "cancel-pending-open",
    method: "open",
    session_id: "s1",
    params: { url: "https://example.com/" },
    isCancelled: () => cancelled,
  });
  await started;
  cancelled = true;
  release();
  const result = await opening;
  assert.ok(result.error, JSON.stringify(result));
  assert.deepEqual(f.removed, [2]);
  assert.equal(f.bridge.tabs.tasks.size, 0);
  assert.equal(f.calls.filter((entry) => entry[0] === "Accessibility.getFullAXTree").length, 0);
});

test("shared action validation rejects malformed input before CDP preparation and keeps the observation", async () => {
  const f = fixture();
  const opened = await f.request("open", "s1", { url: "https://example.com/" });
  const observation = opened.result.observation;
  const before = f.calls.length;
  for (const action of [
    { type: "press", element_ref: "e1", key: "k".repeat(33) },
    { type: "select", element_ref: "e1", values: Array.from({ length: 101 }, () => "x") },
  ]) {
    const response = await f.request("act", "s1", {
      observation_id: observation.observation_id,
      action,
      observe_after: false,
    });
    assert.equal(response.status, "refused");
    assert.equal(response.error.code, "invalid_action");
  }
  assert.equal(f.calls.length, before, "Rejected input must not scroll, focus or dispatch native input");
  assert.equal(f.bridge.tabs.tasks.get("s1").observation.id, observation.observation_id);
});

test("locator resolution preserves the prior observation when the resolved node disappears", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const previous = f.bridge.tabs.tasks.get("s1").observation;
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
    if (method === "DOM.querySelectorAll") return { nodeIds: [3] };
    if (method === "DOM.describeNode") return { node: { backendNodeId: 100 } };
    if (method === "DOM.resolveNode") return {};
    return send(target, method, params);
  };
  const before = f.calls.length;
  const response = await f.request("locate_act", "s1", {
    selector: "#missing-after-lookup",
    action: { type: "click" },
  });
  assert.equal(response.status, "refused");
  assert.equal(response.error.code, "stale_observation");
  assert.equal(f.bridge.tabs.tasks.get("s1").observation, previous);
  assert.equal(
    f.calls
      .slice(before)
      .some(([method]) => method.startsWith("Input.") || method === "Runtime.callFunctionOn"),
    false,
  );
});

test("disposing the browser runtime releases task resources and event subscriptions", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const events = [
    f.chrome.tabs.onUpdated,
    f.chrome.tabs.onRemoved,
    f.chrome.debugger.onDetach,
    f.chrome.debugger.onEvent,
  ];
  assert.equal(
    events.every((event) => event.listeners.length > 0),
    true,
  );
  await f.bridge.dispose();
  assert.equal(f.bridge.sessionCount, 0);
  assert.deepEqual([...f.bridge.sessionIds], []);
  assert.equal(f.tabs.size, 1);
  assert.equal(
    events.every((event) => event.listeners.length === 0),
    true,
  );
  const result = await f.request("open", "s1", { url: "https://example.com/" });
  assert.equal(result.error.code, "session_closed");
  assert.equal(f.tabs.size, 1);
  await f.bridge.dispose();
});

test("visible non-semantic text has a reference and query can focus its click target", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree")
      return {
        nodes: [
          { backendDOMNodeId: 401, role: { value: "StaticText" }, name: { value: "Open detail" } },
          { backendDOMNodeId: 402, role: { value: "InlineTextBox" }, name: { value: "Open detail" } },
        ],
      };
    return send(target, method, params);
  };
  const observation = (await f.request("observe", "s1", { query: "Open detail" })).result;
  assert.equal(observation.elements.length, 1);
  assert.equal(observation.elements[0].name, "Open detail");
  const action = await f.request("act", "s1", {
    observation_id: observation.observation_id,
    action: { type: "click", element_ref: observation.elements[0].element_ref },
  });
  assert.equal(action.result.executed, true);
  assert.equal(f.calls.find((c) => c[0] === "DOM.resolveNode")[2].backendNodeId, 401);
});

test("readonly validation refuses before focus or input and keeps the session available", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const observation = (await f.request("observe")).result;
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Runtime.callFunctionOn" && params.functionDeclaration.includes("validateInput"))
      return { result: { value: "Readonly: use the page picker" } };
    return send(target, method, params);
  };
  const before = f.calls.length;
  const result = await f.request("act", "s1", {
    observation_id: observation.observation_id,
    action: { type: "fill", element_ref: "e2", text: "2020-01-01" },
  });
  assert.equal(result.error.code, "invalid_action");
  assert.equal(f.removed.length, 0);
  assert.equal(f.calls.slice(before).filter((c) => c[0].startsWith("Input.")).length, 0);
  assert.ok((await f.request("observe")).result.observation_id);
});

test("pure validation accepts root keyboard actions and rejects readonly without focusing", () => {
  assert.equal(validateInput.call({ nodeType: 9 }, "press"), null);
  assert.match(validateInput.call({ nodeType: 9 }, "click"), /根节点/);
  assert.match(validateInput.call({ nodeType: 1, readOnly: true }, "fill"), /只读/);
});

test("document refs advertise the actions accepted by browser input validation", async () => {
  const f = fixture();
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree")
      return {
        nodes: [
          {
            backendDOMNodeId: 400,
            role: { value: "RootWebArea" },
            name: { value: "Dashboard" },
            properties: [{ name: "focusable", value: { value: true } }],
          },
          { backendDOMNodeId: 401, role: { value: "button" }, name: { value: "Filters" } },
        ],
      };
    if (method === "Runtime.callFunctionOn" && params.functionDeclaration.includes("validateInput"))
      return {
        result: {
          value: runInNewContext(`(${params.functionDeclaration}).call({nodeType:9}, action)`, {
            action: params.arguments[0].value,
          }),
        },
      };
    return send(target, method, params);
  };
  const { observation } = (await f.request("open", "s1", { url: "https://example.com/" })).result;
  const [document, button] = observation.elements;
  assert.deepEqual(document.available_actions, ["press", "scroll"]);
  assert.equal(button.available_actions, undefined);
  const act = (type, options) =>
    f.request("act", "s1", {
      observation_id: observation.observation_id,
      action: { type, element_ref: document.element_ref, ...options },
      observe_after: false,
    });
  const rejected = await act("click");
  assert.equal(rejected.status, "refused");
  assert.match(rejected.error.message, /根节点/);
  assert.equal((await act("press", { key: "Escape" })).status, "executed");
});

test("text references target glyph bounds rather than a mixed container's center", () => {
  const win = {
    innerWidth: 1000,
    innerHeight: 1000,
    getComputedStyle: () => ({ visibility: "visible", display: "block" }),
  };
  win.top = win;
  const parent = {
    isConnected: true,
    scrollIntoView() {},
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 400, height: 100 }),
    matches: () => false,
    closest: () => null,
    contains: () => true,
    focus() {},
  };
  const text = { nodeType: 3, parentElement: parent };
  parent.ownerDocument = {
    defaultView: win,
    elementFromPoint: () => parent,
    createRange: () => ({
      selectNodeContents(node) {
        assert.equal(node, text);
      },
      getBoundingClientRect: () => ({ x: 10, y: 20, width: 30, height: 10 }),
    }),
  };
  assert.deepEqual(prepareInput.call(text, "click"), { x: 25, y: 25 });
  assert.match(
    validateInput.call({ nodeType: 3, parentElement: { isContentEditable: true } }, "fill"),
    /文本引用/,
  );
});

test("references tolerate model latency within 60s while expiry still refuses before writing", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  let obs = (await f.request("observe")).result;
  assert.equal(obs.expires_in, 60);
  f.advance(30000);
  assert.equal(
    (
      await f.request("act", "s1", {
        observation_id: obs.observation_id,
        action: { type: "click", element_ref: "e1" },
      })
    ).result.executed,
    true,
  );
  obs = (await f.request("observe")).result;
  f.advance(61000);
  const before = f.calls.length;
  assert.equal(
    (
      await f.request("act", "s1", {
        observation_id: obs.observation_id,
        action: { type: "click", element_ref: "e1" },
      })
    ).error.code,
    "stale_observation",
  );
  assert.equal(f.calls.slice(before).filter((c) => c[0].startsWith("Input.")).length, 0);
});

test("pointer preparation preserves native focus ordering; targeted key input still focuses", () => {
  let focused = 0;
  const win = {
    innerWidth: 100,
    innerHeight: 100,
    getComputedStyle: () => ({ visibility: "visible", display: "block" }),
  };
  win.top = win;
  const target = {
    isConnected: true,
    scrollIntoView() {},
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 10, height: 10 }),
    matches: () => false,
    closest: () => null,
    contains: () => false,
    focus() {
      focused++;
    },
  };
  target.ownerDocument = { defaultView: win, elementFromPoint: () => target };
  for (const action of ["click", "hover", "scroll", "fill"]) prepareInput.call(target, action);
  assert.equal(focused, 0);
  prepareInput.call(target, "press");
  assert.equal(focused, 1);
});

test("neutral visual targets keep original DOM identity and reject malformed geometry", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree") {
      const { nodes } = await send(target, method, params);
      // Enough text to fill the snapshot before the fallback icons would be appended.
      return {
        nodes: [
          ...nodes,
          ...Array.from({ length: 300 }, (_, i) => ({
            backendDOMNodeId: 200 + i,
            role: { value: "StaticText" },
            name: { value: `Row ${i}` },
          })),
        ],
      };
    }
    if (method === "Runtime.evaluate" && params.expression.includes("capturePointerTargets"))
      return { result: { objectId: "pointer-root" } };
    if (method === "Runtime.getProperties")
      return params.objectId === "pointer-root"
        ? { result: [{ name: "targets", value: { objectId: "pointer-array" } }] }
        : {
            result: [
              { name: "0", value: { objectId: "original-icon" } },
              { name: "1", value: { objectId: "bad-icon" } },
              { name: "2", value: { objectId: "duplicate-icon" } },
            ],
          };
    if (method === "Runtime.callFunctionOn" && params.functionDeclaration.includes("pointerTargetDetails"))
      return {
        result: {
          value:
            params.objectId === "bad-icon"
              ? { name: "invalid", bounds: { x: -1, y: 0, width: 0, height: 10 } }
              : { name: "Unlabelled clickable target", bounds: { x: 10, y: 20, width: 24, height: 24 } },
        },
      };
    if (method === "DOM.describeNode" && params.objectId) return { node: { backendNodeId: 701 } };
    if (method === "DOM.getNodeForLocation") throw Error("Must never rebind by coordinates");
    return send(target, method, params);
  };
  const obs = (await f.request("observe")).result;
  assert.equal(obs.elements[0].role, "button");
  const visual = obs.elements.filter((e) => e.role === "visualtarget");
  assert.equal(visual.length, 1);
  assert.deepEqual(visual[0].bounds, { x: 10, y: 20, width: 24, height: 24 });
  assert.equal(f.bridge.tabs.tasks.get("s1").observation.refs.get(visual[0].element_ref).backendNodeId, 701);
  assert.equal(
    (
      await f.request("act", "s1", {
        observation_id: obs.observation_id,
        action: { type: "click", element_ref: visual[0].element_ref },
      })
    ).result.executed,
    true,
  );
  assert.equal(f.calls.filter((c) => c[0] === "DOM.resolveNode").at(-1)[2].backendNodeId, 701);
  assert.ok(
    f.calls.some(
      (c) => c[0] === "Runtime.releaseObjectGroup" && c[2].objectGroup.startsWith("abridge-pointer-"),
    ),
  );
});

test("native hit tests validate the target and every retargeted shadow host", async () => {
  const f = fixture();
  const opened = await f.request("open", "s1", { url: "https://example.com/" });
  await f.request("act", "s1", {
    observation_id: opened.result.observation.observation_id,
    action: { type: "click", element_ref: "e1" },
    observe_after: false,
  });
  const sources = f.calls
    .filter(
      ([method, , params]) => method === "Runtime.callFunctionOn" && params.arguments?.[0]?.value === "click",
    )
    .map(([, , params]) => params.functionDeclaration);
  const [validate, prepare] = sources.map((source) => Function("return (" + source + ")")());
  const win = {
    innerWidth: 200,
    innerHeight: 200,
    getComputedStyle: () => ({ visibility: "visible", display: "block" }),
  };
  win.top = win;
  const doc = { defaultView: win };
  const outerHost = { ownerDocument: doc, getRootNode: () => doc };
  const outerRoot = { host: outerHost };
  const innerHost = { ownerDocument: doc, getRootNode: () => outerRoot };
  const innerRoot = { host: innerHost };
  const target = {
    nodeType: 1,
    isConnected: true,
    ownerDocument: doc,
    getRootNode: () => innerRoot,
    contains: () => false,
    closest: () => null,
    matches: () => false,
    scrollIntoView() {},
    getBoundingClientRect: () => ({ x: 10, y: 10, width: 20, height: 20 }),
  };
  for (const occluded of [null, innerRoot, outerRoot, doc]) {
    innerRoot.elementFromPoint = () => (occluded === innerRoot ? {} : target);
    outerRoot.elementFromPoint = () => (occluded === outerRoot ? {} : innerHost);
    doc.elementFromPoint = () => (occluded === doc ? {} : outerHost);
    if (occluded) {
      assert.match(validate.call(target, "click"), /覆盖/);
      assert.throws(() => prepare.call(target, "click"), /obscured/);
    } else {
      assert.equal(validate.call(target, "click"), null);
      assert.deepEqual(prepare.call(target, "click"), { x: 20, y: 20 });
    }
  }
});

test("current visible occlusion is rejected without scroll, focus or native input", () => {
  let mutations = 0;
  const el = {
    nodeType: 1,
    isConnected: true,
    tagName: "INPUT",
    type: "text",
    closest: () => null,
    getBoundingClientRect: () => ({ x: 5, y: 5, width: 20, height: 20 }),
    contains: () => false,
    focus() {
      mutations++;
    },
    scrollIntoView() {
      mutations++;
    },
    ownerDocument: { defaultView: { innerWidth: 100, innerHeight: 100 }, elementFromPoint: () => ({}) },
  };
  assert.match(validateInput.call(el, "fill"), /覆盖/);
  assert.equal(mutations, 0);
});

test("a fixed page header refusal keeps the reference for upward scroll and fill", async () => {
  const f = fixture();
  const page = {
    clientWidth: 1265,
    scrollTop: 304,
    scrollLeft: 0,
    contains: () => true,
    scrollBy({ top }) {
      this.scrollTop += top;
    },
  };
  const headerParent = { parentElement: page };
  let headerParentStyle = {};
  let headerHeight = 48;
  const header = {
    parentElement: headerParent,
    matches: (selector) => selector.startsWith("header"),
    contains: (el) => el === header || el === child,
    closest: () => null,
    getBoundingClientRect() {
      const top = Object.keys(headerParentStyle).length ? 304 - page.scrollTop : 0;
      return { left: 0, right: 1265, top, bottom: top + headerHeight, height: headerHeight };
    },
  };
  const child = { matches: () => false, closest: () => null };
  const container = {
    parentElement: page,
    clientHeight: 900,
    scrollHeight: 1200,
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
  };
  let overflowY = "visible";
  const win = {
    innerWidth: 1280,
    innerHeight: 900,
    getComputedStyle: (el) => ({
      position: el === header ? "fixed" : "static",
      overflowY: el === container ? overflowY : "visible",
      ...(el === headerParent ? headerParentStyle : {}),
    }),
  };
  win.top = win;
  const field = {
    nodeType: 1,
    isConnected: true,
    tagName: "INPUT",
    type: "text",
    parentElement: container,
    getRootNode: () => doc,
    matches: () => false,
    closest: () => null,
    contains: () => false,
    getBoundingClientRect: () => ({ x: 348, y: 323 - page.scrollTop, width: 320, height: 32 }),
  };
  let covering = [child, header, field];
  const doc = {
    defaultView: win,
    scrollingElement: page,
    documentElement: page,
    elementFromPoint: (x, y) => doc.elementsFromPoint(x, y)[0],
    elementsFromPoint(_x, y) {
      const { top, bottom } = header.getBoundingClientRect();
      return y >= top && y < bottom ? covering : [field];
    },
  };
  field.ownerDocument = doc;
  const generic = "目标被覆盖，未执行输入；请先处理覆盖层并重新观察";
  assert.equal(validateInput.call(field, "click"), generic);
  overflowY = "auto";
  assert.equal(validateInput.call(field, "fill"), generic, "The ref scrolls its nested container");
  overflowY = "visible";
  child.closest = () => child;
  assert.equal(validateInput.call(field, "fill"), generic, "The header descendant is an overlay");
  child.closest = () => null;
  covering = [child, header];
  assert.equal(validateInput.call(field, "fill"), generic, "The original field is absent from the hit stack");
  covering = [child, header, field];
  for (const style of [
    { transform: "matrix(1, 0, 0, 1, 0, 0)" },
    { contain: "layout paint" },
    { willChange: "filter" },
  ]) {
    headerParentStyle = style;
    assert.equal(validateInput.call(field, "fill"), generic, "The header follows its containing block");
  }
  headerParentStyle = {};
  headerHeight = 96;
  page.scrollTop = 312;
  assert.equal(validateInput.call(field, "fill"), generic, "The field stays under the header after -64");
  page.scrollTop -= 64;
  assert.equal(doc.elementFromPoint(508, field.getBoundingClientRect().y + 16), child);
  headerHeight = 48;
  page.scrollTop = 304;

  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    const source = params?.functionDeclaration;
    if (method === "Runtime.callFunctionOn" && /validateInput|scrollElement/.test(source)) {
      f.calls.push([method, target, params]);
      const args = params.arguments.map(({ value }) => value);
      return { result: { value: runInNewContext(`(${source}).apply(field, args)`, { field, args }) } };
    }
    return send(target, method, params);
  };
  const { observation } = (await f.request("open", "s1", { url: "https://example.com/" })).result;
  const act = ({ observation_id, elements }, action) =>
    f.request("act", "s1", {
      observation_id,
      action: { ...action, element_ref: elements.find((el) => el.name === "Name").element_ref },
    });
  const before = f.calls.length;
  const refused = await act(observation, { type: "fill", text: "New name" });
  assert.equal(refused.status, "refused");
  assert.equal(refused.error.code, "invalid_action");
  assert.equal(refused.error.input_dispatched, false);
  assert.match(
    refused.error.message,
    /原引用.*browser_act scroll（delta_y: -64）.*回执的新引用.*browser_observe/,
  );
  assert.equal(f.bridge.tabs.tasks.get("s1").observation.id, observation.observation_id);
  assert.equal(page.scrollTop, 304);
  assert.ok(
    !f.calls
      .slice(before)
      .some(
        ([method, , params]) =>
          method.startsWith("Input.") ||
          /prepareInput|prepareFill|scrollElement/.test(params?.functionDeclaration),
      ),
  );
  const scrolled = await act(observation, { type: "scroll", delta_y: -64 });
  assert.equal(scrolled.result.scroll.delta.y, -64);
  const fresh = scrolled.result.observation;
  assert.notEqual(fresh.observation_id, observation.observation_id);
  assert.equal((await act(fresh, { type: "fill", text: "New name" })).result.input_dispatched, true);
});

test("DOM scroll chooses the nearest scroll container, reports actual delta and does not center the page", () => {
  const calls = [];
  const page = {
    scrollTop: 0,
    scrollLeft: 0,
    scrollBy(options) {
      calls.push([this, options]);
      this.scrollTop += options.top;
      this.scrollLeft += options.left;
    },
  };
  const box = {
    parentElement: page,
    scrollHeight: 2000,
    clientHeight: 160,
    scrollWidth: 300,
    clientWidth: 300,
    scrollTop: 0,
    scrollLeft: 0,
    scrollBy: page.scrollBy,
  };
  const doc = {
    scrollingElement: page,
    documentElement: page,
    defaultView: {
      getComputedStyle: (el) =>
        el === box
          ? { overflowY: "auto", overflowX: "hidden" }
          : { overflowY: "visible", overflowX: "visible" },
    },
  };
  const leaf = { nodeType: 1, ownerDocument: doc, parentElement: box, scrollHeight: 20, clientHeight: 20 };
  const result = scrollElement.call(leaf, 0, 650);
  assert.deepEqual(result, {
    target: "element",
    before: { x: 0, y: 0 },
    after: { x: 0, y: 650 },
    delta: { x: 0, y: 650 },
  });
  assert.equal(page.scrollTop, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].behavior, "instant");
  assert.equal(scrollElement.call({ ...doc, nodeType: 9 }, 0, 100).delta.y, 100);
  assert.equal(page.scrollTop, 100);
});

test("a semantic scroll failure is unknown and never falls back to a second wheel or scroll", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const obs = (await f.request("observe")).result;
  const send = f.chrome.debugger.sendCommand;
  let attempts = 0;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Runtime.callFunctionOn" && params.functionDeclaration.includes("scrollElement")) {
      attempts++;
      return { exceptionDetails: { text: "execution interrupted" } };
    }
    return send(target, method, params);
  };
  const result = await f.request("act", "s1", {
    observation_id: obs.observation_id,
    action: { type: "scroll", element_ref: "e1", delta_y: 650 },
  });
  assert.equal(result.error.code, "outcome_unknown");
  assert.equal(attempts, 1);
  assert.equal(
    f.calls.filter((c) => c[0] === "Input.dispatchMouseEvent" && c[2].type === "mouseWheel").length,
    0,
  );
});

test("nested scrollport clipping is allowed to reveal, while a real overlay stays a pure refusal", () => {
  const port = {
    clientLeft: 0,
    clientTop: 0,
    clientWidth: 100,
    clientHeight: 100,
    parentElement: null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
  };
  const win = {
    innerWidth: 500,
    innerHeight: 500,
    getComputedStyle: () => ({ overflowX: "hidden", overflowY: "auto", transform: "none" }),
  };
  const target = {
    nodeType: 1,
    isConnected: true,
    parentElement: port,
    contains: () => false,
    getBoundingClientRect: () => ({ x: 10, y: 150, width: 20, height: 20 }),
    ownerDocument: { defaultView: win, elementFromPoint: () => ({}) },
  };
  assert.equal(validateInput.call(target, "click"), null);
  assert.match(validateInput.call(target, "select"), /覆盖/);
  target.getBoundingClientRect = () => ({ x: 10, y: 20, width: 20, height: 20 });
  assert.match(validateInput.call(target, "click"), /覆盖/);
  assert.equal(validateInput.call(target, "scroll"), null);
});

test("observation exposes current readonly and input type metadata without exposing protected values", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  let readonly = true;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree")
      return {
        nodes: [
          { backendDOMNodeId: 801, role: { value: "textbox" }, name: { value: "Choose date" } },
          {
            backendDOMNodeId: 802,
            role: { value: "textbox" },
            name: { value: "Secret" },
            value: { value: "private-value" },
            properties: [{ name: "protected", value: { value: true } }],
          },
        ],
      };
    if (method === "DOM.describeNode")
      return {
        node: {
          attributes:
            params.backendNodeId === 801
              ? [...(readonly ? ["readonly", ""] : []), "type", "date"]
              : ["type", "password"],
        },
      };
    return send(target, method, params);
  };
  const first = (await f.request("observe")).result;
  assert.equal(first.elements[0].read_only, true);
  assert.equal(first.elements[0].input_type, "date");
  assert.equal(first.elements[1].read_only, false);
  assert.equal(first.elements[1].input_type, "password");
  assert.equal(first.elements[1].value, undefined);
  assert.equal(JSON.stringify(first).includes("private-value"), false);
  readonly = false;
  const second = (await f.request("observe")).result;
  assert.equal(second.elements[0].read_only, false);
  assert.match(second.observation_id, /^obs_/);
});

test("observation distinguishes native and custom comboboxes by DOM element name", async () => {
  const f = fixture();
  const controls = [
    ["Native", { nodeType: 1, nodeName: "SELECT" }, true, undefined],
    ["Custom", { nodeType: 1, nodeName: "DIV" }, false, undefined],
    ["DOM readonly", { nodeType: 1, nodeName: "INPUT", attributes: ["readonly", ""] }, false, true],
    ["AX readonly", { nodeType: 1, nodeName: "select" }, false, true],
    ["Unknown name", { nodeType: 1, nodeName: "" }, undefined, false],
    ["Unknown node type", { nodeName: "SELECT" }, undefined, false],
  ];
  let describeCount = 0;
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree")
      return {
        nodes: controls.map(([name], index) => ({
          backendDOMNodeId: 801 + index,
          role: { value: "combobox" },
          name: { value: name },
          ...(name === "AX readonly" ? { properties: [{ name: "readonly", value: { value: true } }] } : {}),
        })),
      };
    if (method === "DOM.describeNode") {
      describeCount++;
      return { node: controls[params.backendNodeId - 801]?.[1] };
    }
    return send(target, method, params);
  };
  const { result } = await f.request("open", "s1", { url: "https://example.com/" });
  assert.deepEqual(
    result.observation.elements.map(({ name, native_select, read_only }) => [name, native_select, read_only]),
    controls.map(([name, , nativeSelect, readOnly]) => [name, nativeSelect, readOnly]),
  );
  assert.equal(describeCount, controls.length);
  for (const [index, element] of result.observation.elements.entries()) {
    assert.equal(Object.hasOwn(element, "native_select"), controls[index][2] !== undefined);
    assert.equal(Object.hasOwn(element, "read_only"), controls[index][3] !== undefined);
  }
});

test("select validation rejects wrong kinds and invalid options before mutation, with final revalidation", () => {
  let events = 0;
  const options = [
    { value: "a", selected: true, matches: () => false },
    { value: "b", label: "Specified", selected: false, matches: () => false },
    { value: "disabled", label: "Blocked", selected: false, matches: () => true },
  ];
  const select = {
    nodeType: 1,
    tagName: "SELECT",
    isConnected: true,
    multiple: false,
    matches: () => false,
    closest: () => null,
    options,
    ownerDocument: { defaultView: { Event: class {} } },
    dispatchEvent() {
      events++;
    },
    get selectedOptions() {
      return options.filter((o) => o.selected);
    },
  };
  assert.match(validateSelect.call({ nodeType: 1, tagName: "DIV" }, ["a"]), /原生 SELECT/);
  assert.match(selectValues.call(select, ["specified"]), /Specified.*value="b"/);
  assert.doesNotMatch(validateSelect.call(select, ["Blocked"]), /value=/);
  options[0].label = "Specified";
  assert.doesNotMatch(validateSelect.call(select, ["Specified"]), /value=/);
  for (const values of [["missing"], ["disabled"], [], ["a", "b"]]) {
    assert.equal(typeof selectValues.call(select, values), "string");
    assert.deepEqual(
      options.map((o) => o.selected),
      [true, false, false],
    );
    assert.equal(events, 0);
  }
  for (const changed of [{ isConnected: false }, { matches: () => true }, { closest: () => ({}) }])
    assert.equal(typeof validateSelect.call({ ...select, ...changed }, ["b"]), "string");
  assert.equal(validateSelect.call(select, ["b"]), null);
  select.matches = () => true; // Became disabled after preflight.
  assert.equal(typeof selectValues.call(select, ["b"]), "string");
  assert.equal(events, 0);
  select.matches = () => false;
  assert.deepEqual(selectValues.call(select, ["b"]), ["b"]);
  assert.equal(events, 2);
  select.multiple = true;
  assert.deepEqual(selectValues.call(select, ["a", "b"]), ["a", "b"]);
});

test("select final known refusal preserves the task and permits same-page recovery", async () => {
  const f = fixture();
  const opened = await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  let refuse = true;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (
      method === "Runtime.callFunctionOn" &&
      params.functionDeclaration.includes("return (function selectValues")
    )
      return { result: { value: refuse ? "Option became disabled" : ["a"] } };
    return send(target, method, params);
  };
  const invoke = (observation_id) =>
    f.request("act", "s1", {
      observation_id,
      action: { type: "select", element_ref: "e1", values: ["a"] },
      observe_after: false,
    });
  const refused = await invoke(opened.result.observation.observation_id);
  assert.equal(refused.error.code, "invalid_action");
  assert.equal(f.removed.length, 0);
  assert.equal(f.calls.filter((c) => c[0].startsWith("Input.")).length, 0);
  refuse = false;
  const observation = (await f.request("observe")).result;
  assert.equal((await invoke(observation.observation_id)).result.executed, true);
  assert.equal(f.calls.filter((c) => c[0] === "create").length, 1);
});

test("serialized select write embeds its shared validator without extension-scope captures", async () => {
  const f = fixture();
  const opened = await f.request("open", "s1", { url: "https://example.com/" });
  await f.request("act", "s1", {
    observation_id: opened.result.observation.observation_id,
    action: { type: "select", element_ref: "e1", values: ["a"] },
    observe_after: false,
  });
  const declaration = f.calls.find(
    (c) =>
      c[0] === "Runtime.callFunctionOn" &&
      c[2].functionDeclaration.startsWith("function(values){const validateSelect="),
  )[2].functionDeclaration;
  const pageFunction = Function(`return (${declaration})`)();
  assert.match(pageFunction.call({ nodeType: 1, tagName: "DIV" }, ["a"]), /原生 SELECT/);
  let events = 0;
  const option = { value: "a", selected: false, matches: () => false };
  const select = {
    nodeType: 1,
    tagName: "SELECT",
    isConnected: true,
    matches: () => false,
    closest: () => null,
    options: [option],
    multiple: false,
    ownerDocument: { defaultView: { Event: class {} } },
    dispatchEvent() {
      events++;
    },
    get selectedOptions() {
      return option.selected ? [option] : [];
    },
  };
  assert.deepEqual(pageFunction.call(select, ["a"]), ["a"]);
  assert.equal(events, 2);
});

test("select exception with a string result remains unknown after the write and never replays", async () => {
  const f = fixture();
  const opened = await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  let writes = 0;
  let selected = "a";
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (
      method === "Runtime.callFunctionOn" &&
      params.functionDeclaration.startsWith("function(values){const validateSelect=")
    ) {
      writes++;
      selected = "b";
      return {
        result: { type: "string", value: "dispatch failed after selection" },
        exceptionDetails: {
          text: "Uncaught",
          exception: { type: "string", value: "dispatch failed after selection" },
        },
      };
    }
    return send(target, method, params);
  };
  const request = {
    id: "select-write-throws",
    method: "act",
    session_id: "s1",
    params: {
      observation_id: opened.result.observation.observation_id,
      action: { type: "select", element_ref: "e1", values: ["b"] },
      observe_after: false,
    },
  };
  const failed = await f.bridge.dispatch(request);
  assert.equal(selected, "b");
  assert.equal(failed.status, "outcome_unknown");
  assert.equal(failed.error.code, "outcome_unknown");
  assert.equal(failed.error.cause.code, "action_failed");
  assert.match(failed.error.cause.message, /dispatch failed after selection/);
  // The option was already mutated, so the tab stays open for a follow-up observe.
  assert.equal(failed.error.recovery.action, "browser_observe");
  assert.equal(failed.error.recovery.task_tab, "open");
  assert.deepEqual(f.removed, []);
  assert.equal(f.bridge.sessionCount, 1);
  assert.equal((await f.bridge.dispatch(request)).error.code, "duplicate_request");
  const before = f.calls.length;
  assert.equal((await f.request("act", "s1", request.params)).error.code, "stale_observation");
  assert.equal(f.calls.slice(before).filter((call) => call[0].startsWith("Input.")).length, 0);
  assert.equal(writes, 1);
});

test("input reports only observed direct child tabs and keeps the task on its own tab", async () => {
  const f = fixture();
  const opened = await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
      f.chrome.webNavigation.onCreatedNavigationTarget.emit({
        tabId: 20,
        sourceTabId: 1,
        url: "https://private.example/",
      });
      f.chrome.webNavigation.onCreatedNavigationTarget.emit({
        tabId: 21,
        sourceTabId: 2,
        url: "https://example.com/details",
      });
      f.chrome.tabs.onUpdated.emit(
        21,
        { url: "https://example.com/details" },
        {
          id: 21,
          title: "Details",
          url: "https://example.com/details",
        },
      );
    }
    return send(target, method, params);
  };
  const action = await f.request("act", "s1", {
    observation_id: opened.result.observation.observation_id,
    action: { type: "click", element_ref: "e1" },
  });
  const childId = action.result.opened_tabs[0].id;
  assert.equal(typeof childId, "string");
  assert.deepEqual(action.result.opened_tabs, [
    {
      id: childId,
      tab_id: 21,
      url: "https://example.com/details",
      title: "Details",
      recovery: { action: "browser_open" },
    },
  ]);
  assert.equal((await f.request("observe")).result.opened_tabs[0].tab_id, 21);
  f.chrome.tabs.onRemoved.emit(21);
  assert.equal((await f.request("observe")).result.opened_tabs, undefined);
  await f.request("close");
  assert.deepEqual(f.removed, [2]);
});

test("a registered blank child can report its first URL after input returns", async () => {
  const f = fixture();
  const opened = await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased")
      f.chrome.webNavigation.onCreatedNavigationTarget.emit({
        tabId: 21,
        sourceTabId: 2,
        url: "about:blank",
      });
    if (method === "Runtime.evaluate" && params.expression.includes("checkCondition")) {
      f.chrome.webNavigation.onCreatedNavigationTarget.emit({
        tabId: 22,
        sourceTabId: 2,
        url: "https://example.com/unrelated-timer",
      });
      return { result: { value: true } };
    }
    return send(target, method, params);
  };
  const action = await f.request("act", "s1", {
    observation_id: opened.result.observation.observation_id,
    action: { type: "click", element_ref: "e1" },
    observe_after: false,
    verify: { selector: "#status" },
  });
  const childId = action.result.opened_tabs[0].id;
  assert.equal(typeof childId, "string");
  assert.deepEqual(action.result.opened_tabs, [{ id: childId, tab_id: 21 }]);
  const url = "https://example.com/details";
  f.chrome.tabs.onUpdated.emit(
    21,
    { status: "loading" },
    { id: 21, url: "about:blank", pendingUrl: url, title: "Please wait", status: "loading" },
  );
  assert.equal((await f.request("observe")).result.opened_tabs[0].title, undefined);
  f.chrome.tabs.onUpdated.emit(
    21,
    { title: "Details" },
    { id: 21, url, title: "Details", status: "complete" },
  );
  f.chrome.tabs.onUpdated.emit(
    21,
    { url: "https://example.com/unrelated" },
    { id: 21, url: "https://example.com/unrelated", title: "Unrelated" },
  );
  assert.deepEqual((await f.request("observe")).result.opened_tabs[0], {
    id: childId,
    tab_id: 21,
    url,
    title: "Details",
    recovery: { action: "browser_open" },
  });
});

test("child tab URLs respect observation budget and preserve element pagination", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const original = f.chrome.debugger.sendCommand;
  const urls = [1, 2, 3].map((id) => "https://example.com/" + String(id).repeat(1900));
  const session = f.bridge.tabs.tasks.get("s1");
  session.openedTabs = urls.map((url, tab_id) => ({ tab_id, url, recovery: { action: "browser_open" } }));
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree")
      return {
        nodes: Array.from({ length: 300 }, (_, i) => ({
          backendDOMNodeId: i + 1,
          role: { value: "button" },
          name: { value: "Button " + i },
        })),
      };
    return original(target, method, params);
  };
  const first = (await f.request("observe")).result;
  assert.ok(JSON.stringify(first).length <= 7000);
  assert.deepEqual(
    first.opened_tabs.map((tab) => tab.tab_id),
    [0, 1, 2],
  );
  assert.ok(first.opened_tabs.some((tab) => tab.url_omitted));
  for (const tab of first.opened_tabs) {
    if (tab.url_omitted) assert.equal(tab.recovery, undefined);
    else assert.equal(tab.url, urls[tab.tab_id]);
  }
  assert.equal(session.observation.refs.size, first.elements.length);
  const next = (await f.request("observe", "s1", { element_offset: first.next_element_offset })).result;
  assert.equal(next.elements[0].name, "Button " + first.elements.length);
});

test("browser_state reports page identity without scanning and still answers while a dialog is open", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const observed = (await f.request("observe")).result;
  const session = f.bridge.tabs.tasks.get("s1");
  const before = f.calls.length;
  const state = (await f.request("state")).result;
  assert.equal(state.tab_id, 2);
  assert.equal(state.url, "https://example.com/");
  assert.equal(state.title, "Task");
  assert.equal(state.navigation_state, "ready");
  assert.equal(state.revision, session.revision);
  assert.equal(state.attached, true);
  assert.equal(state.observation_id, observed.observation_id);
  assert.equal(state.expires_in, 60);
  assert.equal(state.dialog, undefined);
  // Identity only: no page text, no controls and no page scan.
  for (const key of ["text", "elements", "elements_total", "elements_returned", "scan", "page_summary"])
    assert.equal(state[key], undefined, key);
  assert.equal(f.calls.slice(before).length, 0, "state must not issue any CDP command");
  assert.equal(session.observation.id, observed.observation_id, "state never invalidates references");
  assert.equal((await f.request("state", "s1", { selector: "#x" })).error.code, "invalid_params");
  f.chrome.debugger.onEvent.emit({ tabId: 2 }, "Page.javascriptDialogOpening", {
    type: "confirm",
    message: "Delete this file?",
  });
  const blocked = await f.request("state");
  assert.equal(blocked.error, undefined);
  assert.deepEqual(blocked.result.dialog, { type: "confirm", message: "Delete this file?" });
  assert.equal(blocked.result.observation_id, undefined, "A dialog invalidates the observation");
  assert.equal(blocked.result.revision, session.revision);
});

test("an open dialog refuses every page method, including open, without touching the page", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const observed = (await f.request("observe")).result;
  f.chrome.debugger.onEvent.emit({ tabId: 2 }, "Page.javascriptDialogOpening", {
    type: "confirm",
    message: "Go?",
  });
  const before = f.calls.length;
  for (const [method, params] of [
    ["open", { url: "https://example.com/next" }],
    ["observe", {}],
    ["act", { observation_id: observed.observation_id, action: { type: "click", element_ref: "e1" } }],
    ["read", {}],
    ["wait", { selector: "#ready" }],
    ["evaluate", { expression: "1" }],
    ["locate_act", { selector: "#x", action: { type: "click" } }],
  ]) {
    const response = await f.request(method, "s1", params);
    assert.equal(response.error.code, "dialog_open", method);
    assert.equal(response.status, "refused", method);
    assert.equal(response.error.recovery.action, "session_close", method);
    assert.equal(response.error.recovery.task_tab, "open", method);
  }
  assert.equal(f.calls.length, before, "A refused method must not reach the page");
  assert.equal(f.calls.filter((call) => call[0] === "create").length, 1);
  assert.equal(f.tabs.has(2), true);
  assert.equal(f.bridge.tabs.tasks.size, 1);
  // The advised escape hatch must work while the dialog is still open.
  assert.equal((await f.request("close", "s1", {})).result.closed, true);
  assert.equal(f.bridge.tabs.tasks.has("s1"), false);
  assert.equal(f.tabs.has(2), false, "Closing the session removes the task tab");
  // A session without a dialog is unaffected.
  assert.ok((await f.request("open", "s2", { url: "https://other.example/" })).result.tab_id);
});

test("browser_state stays reachable while an operation is blocked", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const observed = (await f.request("observe")).result;
  const send = f.chrome.debugger.sendCommand;
  let release;
  const blocked = new Promise((resolve) => (release = resolve));
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
      await blocked;
      return {};
    }
    return send(target, method, params);
  };
  const acting = f.request("act", "s1", {
    observation_id: observed.observation_id,
    action: { type: "click", element_ref: "e1", hold_ms: 1 },
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(f.bridge.tabs.tasks.get("s1").busy, true);
  f.chrome.debugger.onEvent.emit({ tabId: 2 }, "Page.javascriptDialogOpening", {
    type: "confirm",
    message: "Go?",
  });
  // The escape hatch must not answer session_busy, or the dialog deadlock is permanent.
  const state = await f.request("state", "s1", {});
  assert.equal(state.result.tab_id, 2);
  assert.equal(state.result.dialog.type, "confirm");
  assert.equal(state.result.dialog.message, "Go?");
  assert.equal(f.bridge.tabs.tasks.get("s1").busy, true, "The blocked operation is still in flight");
  f.chrome.debugger.onEvent.emit({ tabId: 2 }, "Page.javascriptDialogClosed", { result: false });
  assert.equal(
    f.bridge.tabs.tasks.get("s1").dialog,
    undefined,
    "A dialog closed by the page clears the guard",
  );
  release();
  assert.equal((await acting).error.code, "outcome_unknown");
  assert.equal(f.tabs.has(2), true);
});

test("an unsupported press key is refused before any preparation or input", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const observed = (await f.request("observe")).result;
  const press = (key) =>
    f.request("act", "s1", {
      observation_id: observed.observation_id,
      action: { type: "press", element_ref: "e1", key },
      observe_after: false,
    });
  for (const key of ["F5", "Ctrl+F", "Ctrl+h", "Control+Shift+Home", "Meta+a", "Ctrl+End", "Ctrl+a\n"]) {
    const result = await press(key);
    assert.equal(result.status, "refused", key);
    assert.equal(result.error.code, "invalid_action", key);
    assert.equal(result.error.input_dispatched, false, key);
  }
  assert.equal(f.calls.filter((call) => call[0] === "Input.dispatchKeyEvent").length, 0);
  assert.equal(
    f.calls.filter(
      (call) =>
        call[0] === "Runtime.callFunctionOn" && call[2].functionDeclaration.includes("scrollIntoView"),
    ).length,
    0,
    "The key must be validated before the target is scrolled or focused",
  );
  assert.equal(f.tabs.has(2), true);
  assert.equal((await f.request("state")).result.observation_id, observed.observation_id);
  assert.equal((await press("Enter")).result.input_dispatched, true);
});

test("press routes send the same editing chords and preserve ordinary key events", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
    if (method === "DOM.querySelectorAll") return { nodeIds: [3] };
    if (method === "DOM.describeNode") return { node: { backendNodeId: 100 } };
    return send(target, method, params);
  };
  const routes = {
    act: async (key) => {
      const { observation_id } = (await f.request("observe")).result;
      return f.request("act", "s1", {
        observation_id,
        action: { type: "press", element_ref: "e2", key },
        observe_after: false,
      });
    },
    locator: (key) => api(f, "locate_act", { selector: "#editor", action: { type: "press", key } }),
    keyboard: (key) => api(f, "keyboard", { action: "press", text: key }),
  };
  const keys = [
    {
      spellings: ["Control+a", "cTrL+A"],
      event: { key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 },
      down: { type: "rawKeyDown", commands: ["selectAll"] },
    },
    {
      spellings: ["Control+Home", "CTRL+home"],
      event: { key: "Home", code: "Home", windowsVirtualKeyCode: 36, modifiers: 2 },
      down: { type: "rawKeyDown", commands: ["moveToBeginningOfDocument"] },
    },
    {
      spellings: ["shift+HOME"],
      event: { key: "Home", code: "Home", windowsVirtualKeyCode: 36, modifiers: 8 },
      down: { type: "rawKeyDown" },
    },
    {
      spellings: ["Shift+End"],
      event: { key: "End", code: "End", windowsVirtualKeyCode: 35, modifiers: 8 },
      down: { type: "rawKeyDown" },
    },
    { spellings: ["Enter"], event: { key: "Enter", windowsVirtualKeyCode: 13 }, down: { type: "keyDown" } },
    {
      spellings: ["x"],
      event: { key: "x", windowsVirtualKeyCode: 88 },
      down: { type: "keyDown", text: "x" },
    },
    {
      spellings: ["Space"],
      event: { key: " ", windowsVirtualKeyCode: 32 },
      down: { type: "keyDown", text: " " },
    },
  ];
  for (const [route, press] of Object.entries(routes)) {
    for (const { spellings, event, down } of keys) {
      for (const key of spellings) {
        const start = f.calls.length;
        const result = await press(key);
        assert.equal(result.result?.input_dispatched, true, `${route}: ${key}`);
        assert.deepEqual(
          f.calls.slice(start).filter(([method]) => method === "Input.dispatchKeyEvent"),
          [
            ["Input.dispatchKeyEvent", { tabId: 2 }, { ...event, ...down }],
            ["Input.dispatchKeyEvent", { tabId: 2 }, { ...event, type: "keyUp" }],
          ],
          `${route}: ${key}`,
        );
      }
    }
  }
});

test("a lost chord key-down receipt still releases the key", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    const result = await send(target, method, params);
    if (method === "Input.dispatchKeyEvent" && params.type === "rawKeyDown")
      throw Error("Key-down receipt lost");
    return result;
  };
  const result = await api(f, "keyboard", { action: "press", text: "Ctrl+a" });
  assert.equal(result.status, "outcome_unknown");
  assert.deepEqual(
    f.calls.filter(([method]) => method === "Input.dispatchKeyEvent").map(([, , params]) => params.type),
    ["rawKeyDown", "keyUp"],
  );
});

test("a lost press preparation receipt leaves the page open and invalidates the observation", async () => {
  const f = fixture();
  const opened = await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = (target, method, params) => {
    if (method === "Runtime.callFunctionOn" && params.functionDeclaration.includes("prepareInput"))
      return Promise.reject(new Error("Preparation receipt lost"));
    return send(target, method, params);
  };
  const result = await f.request("act", "s1", {
    observation_id: opened.result.observation.observation_id,
    action: { type: "press", element_ref: "e1", key: "Enter" },
  });
  assert.equal(result.status, "outcome_unknown");
  assert.equal(result.error.input_dispatched, false);
  assert.equal(result.error.recovery.action, "browser_observe");
  assert.equal((await f.request("state")).result.observation_id, undefined);
  assert.ok(f.tabs.has(2));
  assert.ok(!f.calls.some(([method]) => method.startsWith("Input.")));
});

test("an offset past the end reports elements_exhausted", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) =>
    method === "Accessibility.getFullAXTree"
      ? {
          nodes: Array.from({ length: 700 }, (_, i) => ({
            backendDOMNodeId: i + 1,
            role: { value: "button" },
            name: { value: `Button ${i}` },
          })),
        }
      : send(target, method, params);
  const first = (await f.request("observe")).result;
  assert.equal(first.truncated, true);
  assert.equal(first.next_element_offset, first.elements.length);
  assert.equal(first.elements_exhausted, undefined);
  const next = (await f.request("observe", "s1", { element_offset: first.next_element_offset })).result;
  assert.equal(next.element_offset, first.next_element_offset);
  assert.equal(next.elements[0].name, `Button ${first.elements.length}`);
  const session = f.bridge.tabs.tasks.get("s1");
  const observation = session.observation;
  assert.equal(
    (await f.request("observe", "s1", { next_element_offset: 4 })).error.code,
    "invalid_params",
    "Only element_offset is accepted",
  );
  assert.equal(session.observation, observation, "A rejected offset leaves the observation intact");
  const exhausted = (await f.request("observe", "s1", { element_offset: 700 })).result;
  assert.deepEqual(exhausted.elements, []);
  assert.equal(exhausted.elements_total, 700);
  assert.equal(exhausted.truncated, true);
  assert.equal(exhausted.elements_exhausted, true);
  assert.equal(exhausted.next_element_offset, undefined);
  assert.match(exhausted.next_step, /past the last matching control/);
});

test("active observations are standalone, while same-document actions can report unchanged", async () => {
  const f = fixture();
  const opened = await f.request("open", "s1", { url: "https://example.com/" });
  assert.equal(opened.result.observation.view, "preview");
  const repeated = (await f.request("observe")).result;
  assert.equal(repeated.view, "snapshot");
  assert.equal(repeated.text, "Save\nName");
  assert.equal(repeated.text_truncated, false);
  const click = async (observed) =>
    (
      await f.request("act", "s1", {
        observation_id: observed.observation_id,
        action: {
          type: "click",
          element_ref: observed.elements.find((element) => element.name === "Save").element_ref,
        },
      })
    ).result.observation;
  const repeatedAfterAct = await click(repeated);
  assert.equal(repeatedAfterAct.view, "unchanged");
  assert.equal(repeatedAfterAct.unchanged, undefined);
  assert.equal(repeatedAfterAct.text, "");
  assert.notEqual(repeatedAfterAct.observation_id, repeated.observation_id);

  const send = f.chrome.debugger.sendCommand;
  let reload = false;
  f.chrome.debugger.sendCommand = async (target, method, params) =>
    method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && reload
      ? (f.chrome.debugger.onEvent.emit(target, "Page.frameNavigated", { frame: { id: "main" } }), {})
      : method === "Runtime.evaluate" && params.expression.includes("document.body?.innerText")
        ? {
            result: {
              value: {
                text: "Save\nName\n" + "x".repeat(5000),
                truncated: false,
                base_uri: "https://example.com/",
              },
            },
          }
        : send(target, method, params);
  const changed = (await f.request("observe")).result;
  assert.equal(changed.view, "snapshot");
  assert.equal(changed.text_truncated, true);
  assert.equal(changed.truncated, true);
  reload = true;
  const reloaded = await click(changed);
  assert.equal(reloaded.url, changed.url);
  assert.equal(reloaded.view, "preview");
  assert.notEqual(reloaded.observation_id, changed.observation_id);
});

test("a full navigation menu leaves room for the main sort control in an automatic preview", async () => {
  const f = fixture();
  const send = f.chrome.debugger.sendCommand;
  const node = (id, role, name, children) => ({
    nodeId: String(id),
    backendDOMNodeId: id,
    role: { value: role },
    name: { value: name },
    ...(children && { childIds: children.map(String) }),
  });
  const destinations = Array.from({ length: 40 }, (_, i) =>
    node(100 + i, "menuitem", `Department ${i} in the shop catalog`),
  );
  const nodes = [
    node(1, "navigation", "Departments", [2]),
    node(
      2,
      "menu",
      "Shop catalog",
      destinations.map(({ backendDOMNodeId }) => backendDOMNodeId),
    ),
    ...destinations,
    node(3, "banner", "Shop", [4]),
    node(4, "form", "Search products", [5, 6]),
    node(5, "searchbox", "Search products"),
    node(6, "button", "Search"),
    node(7, "main", "Products", [8]),
    node(8, "combobox", "Sort By"),
  ];
  f.chrome.debugger.sendCommand = async (target, method, params) =>
    method === "Accessibility.getFullAXTree" ? { nodes } : send(target, method, params);

  const open = await f.request("open", "s1", { url: "https://example.com/products" });
  assert.equal(open.status, "executed");
  const { observation } = open.result;
  assert.equal(observation.view, "preview");
  assert.equal(observation.truncated, true);
  assert.ok(JSON.stringify(observation).length <= 3200);
  assert.equal(observation.elements[0].name, "Sort By");

  const { result: snapshot } = await f.request("observe");
  assert.equal(snapshot.view, "snapshot");
  assert.equal(snapshot.elements[0].name, "Department 0 in the shop catalog");
});

test("form previews prioritize usable controls and scoped queries preserve the whole-page comparison", async () => {
  const f = fixture();
  const send = f.chrome.debugger.sendCommand;
  let filled = false;
  const node = (id, role, name, extra = {}) => ({
    nodeId: "" + id,
    backendDOMNodeId: id,
    role: { value: role },
    name: { value: name },
    ...extra,
  });
  const links = Array.from({ length: 70 }, (_, i) => node(100 + i, "link", "Navigation " + i));
  const fieldState = (name, value) => ({ name, value: { value } });
  const nodes = () => [
    node(10, "navigation", "Dashboard", { childIds: links.map((link) => link.nodeId) }),
    ...links,
    node(20, "main", "New project", { childIds: ["21"] }),
    node(21, "form", "Create blank project", { childIds: ["22", "23", "24"] }),
    node(22, "textbox", "Project name", {
      properties: [fieldState("required", true), fieldState("focused", filled)],
      value: { value: filled ? "chatgpt_plugin" : "" },
      childIds: filled ? ["25"] : [],
    }),
    ...(filled
      ? [node(25, "StaticText", "chatgpt_plugin", { properties: [fieldState("editable", "plaintext")] })]
      : []),
    node(23, "textbox", "Project slug", { value: { value: filled ? "chatgpt_plugin" : "" } }),
    node(24, "button", "Create project", { properties: [fieldState("disabled", !filled)] }),
  ];
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree") return { nodes: nodes() };
    if (method === "DOM.resolveNode" && params.backendNodeId === 25) throw Error("text has no style");
    if (method === "Input.insertText") filled = true;
    return send(target, method, params);
  };

  const preview = (await f.request("open", "s1", { url: "https://git.example/projects/new" })).result
    .observation;
  const project = preview.elements.find((element) => element.name === "Project name");
  assert.equal(preview.view, "preview");
  assert.equal(preview.elements[0], project);
  assert.equal(project.required, true);
  assert.equal(preview.regions.find((region) => region.id === project.region).name, "Create blank project");
  assert.equal(preview.next_element_offset, undefined);
  assert.match(preview.next_step, /selector or query/);
  assert.ok(JSON.stringify(preview).length <= 3200);

  const query = (await f.request("observe", "s1", { query: "Project name" })).result;
  assert.equal(query.view, "snapshot");
  assert.deepEqual(
    query.elements.map(({ name }) => name),
    ["Project name"],
  );
  assert.deepEqual(
    query.regions.map(({ name }) => name),
    ["New project", "Create blank project"],
  );
  const input = await f.request("act", "s1", {
    observation_id: query.observation_id,
    action: { type: "fill", element_ref: query.elements[0].element_ref, text: "chatgpt_plugin" },
  });
  assert.equal(input.result.input_dispatched, true);
  const feedback = input.result.observation;
  assert.equal(feedback.view, "changes");
  assert.deepEqual(feedback.elements.map(({ name }) => name).sort(), [
    "Create project",
    "Project name",
    "Project slug",
  ]);
  assert.equal(feedback.elements.find(({ name }) => name === "Project slug").value, "chatgpt_plugin");
  assert.equal(feedback.elements.find(({ name }) => name === "Create project").disabled, false);
  assert.equal(feedback.elements.find(({ name }) => name === "Project name").focused, true);
  assert.ok(feedback.elements.every(({ change, region }) => change === "updated" && region));
  assert.equal(feedback.next_element_offset, undefined);
  assert.ok(JSON.stringify(feedback).length <= 3200);
});

test("expired, unobserved and incomplete page state cannot yield an unchanged action view", async () => {
  const f = fixture();
  const open = async () =>
    (await f.request("open", "s1", { url: "https://example.com/" })).result.observation;
  const query = async () => (await f.request("observe", "s1", { query: "Save" })).result;
  const click = async (observation, options = {}) =>
    (
      await f.request("act", "s1", {
        observation_id: observation.observation_id,
        action: { type: "click", element_ref: observation.elements[0].element_ref },
        ...options,
      })
    ).result;
  await open();
  f.advance();
  assert.equal((await click(await query())).observation.view, "preview");

  const current = await open();
  assert.equal(
    (await click(current, { observe_after: false })).invalidated_observation_id,
    current.observation_id,
  );
  assert.equal((await click(await query())).observation.view, "preview");

  const incomplete = await open();
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) =>
    method === "Runtime.evaluate" && params.expression.includes("capturePageEvidence")
      ? { result: { value: { text: "Save\nName", truncated: true } } }
      : send(target, method, params);
  const feedback = (await click(incomplete)).observation;
  assert.equal(feedback.view, "preview");
  assert.equal(feedback.scan.text_limited, true);
  assert.equal(feedback.removed_count, undefined);

  f.chrome.debugger.sendCommand = async (target, method, params) =>
    method === "Runtime.evaluate" && params.expression.includes("capturePageEvidence")
      ? { result: { value: { text: "Save", masked_fields: true } } }
      : send(target, method, params);
  const masked = await open();
  assert.equal(masked.scan.values_limited, true);
  assert.equal((await click(masked)).observation.view, "preview");
});

test("a styled checkbox accepts only its own label at the hit point", () => {
  let hit;
  const input = {
    ownerDocument: { elementFromPoint: () => hit },
    matches: (selector) => selector.includes('type="checkbox"'),
    contains: () => false,
  };
  const label = { localName: "label", control: input };
  hit = label;
  assert.equal(hitsInputTarget(input, 8, 8, false), true);
  assert.equal(hitsInputTarget(input, 8, 8, true), false);
  hit = { ...label, control: {} };
  assert.equal(hitsInputTarget(input, 8, 8, false), false);
  hit = { localName: "a", parentElement: label };
  assert.equal(hitsInputTarget(input, 8, 8, false), false);
});

test("reused row references refuse input before click and freshly observed refs remain usable", async () => {
  const f = fixture();
  const send = f.chrome.debugger.sendCommand;
  let record = "Alpha";
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree")
      return {
        nodes: [
          { nodeId: "row", role: { value: "row" }, name: { value: record }, childIds: ["button"] },
          { nodeId: "button", role: { value: "button" }, name: { value: "Buy" }, backendDOMNodeId: 99 },
        ],
      };
    if (method === "Runtime.callFunctionOn" && params.functionDeclaration.includes("captureReferenceGuard"))
      return { result: { value: record === "Alpha" ? "aaaaaaaaaaaaaaaa" : "bbbbbbbbbbbbbbbb" } };
    return send(target, method, params);
  };
  const click = (observation) =>
    f.request("act", "s1", {
      observation_id: observation.observation_id,
      action: { type: "click", element_ref: observation.elements[0].element_ref },
      observe_after: false,
    });
  const original = (await f.request("open", "s1", { url: "https://shop.example/" })).result.observation;
  assert.equal(original.regions[0].name, "Alpha");
  record = "Beta";
  const stale = await click(original);
  assert.equal(stale.error.code, "stale_observation");
  assert.equal(stale.error.input_dispatched, false);
  assert.ok(!f.calls.some(([method]) => method.startsWith("Input.")));
  const current = (await f.request("observe")).result;
  assert.equal(current.regions[0].name, "Beta");
  assert.equal((await click(current)).result.input_dispatched, true);
});

test("observe marks text shortened to fit the JSON response budget", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  const text = "\u0001".repeat(3500);
  f.chrome.debugger.sendCommand = async (target, method, params) =>
    method === "Runtime.evaluate" && params.expression.includes("document.body?.innerText")
      ? { result: { value: { text, truncated: false } } }
      : send(target, method, params);
  const { result } = await f.request("observe");
  assert.ok(result.text.length < text.length);
  assert.equal(result.scan.text_limited, false);
  assert.equal(result.text_truncated, true);
  assert.equal(result.truncated, true);
});

test("a zero-delta DOM scroll is refused as scroll_no_effect and keeps the task tab", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const observed = (await f.request("observe")).result;
  const send = f.chrome.debugger.sendCommand;
  let scrolls = 0;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Runtime.callFunctionOn" && params.functionDeclaration.includes("scrollElement")) {
      scrolls++;
      return {
        result: {
          value: { target: "element", before: { x: 0, y: 0 }, after: { x: 0, y: 0 }, delta: { x: 0, y: 0 } },
        },
      };
    }
    return send(target, method, params);
  };
  const result = await f.request("act", "s1", {
    observation_id: observed.observation_id,
    action: { type: "scroll", element_ref: "e1", delta_y: 300 },
    observe_after: false,
  });
  assert.equal(result.status, "refused");
  assert.equal(result.error.code, "scroll_no_effect");
  assert.equal(result.error.recovery.action, "browser_observe");
  assert.equal(result.error.recovery.task_tab, "open");
  assert.equal(result.error.cause, undefined, "A known zero-delta refusal is not an uncertain outcome");
  assert.equal(scrolls, 1);
  assert.deepEqual(f.removed, []);
  assert.equal(f.bridge.tabs.tasks.size, 1);
  assert.equal(f.calls.filter((call) => call[0].startsWith("Input.")).length, 0);
  assert.ok((await f.request("observe")).result.observation_id);
});

test("evaluate accepts a bounded UTF-8 result and keeps the page open on excess bytes", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  let runs = 0;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Runtime.evaluate" && params.expression === "huge") {
      runs++;
      return { result: { value: "界".repeat(180000) } };
    }
    if (method === "Runtime.evaluate" && params.expression === "bounded") {
      runs++;
      return { result: { value: "界".repeat(30000) } };
    }
    if (method === "Runtime.evaluate" && params.expression === "small") {
      runs++;
      return { result: { value: "x".repeat(100) } };
    }
    return send(target, method, params);
  };
  assert.equal((await f.request("evaluate", "s1", { expression: "small" })).result.value.length, 100);
  const legacy = await f.request("evaluate", "s1", { expression: "bounded" });
  assert.equal(legacy.status, "failed");
  assert.equal(legacy.error.code, "result_too_large");
  assert.match(legacy.error.message, /24000 个 JSON 字符/);
  const bounded = await f.request("evaluate", "s1", { expression: "bounded" }, true);
  assert.equal(bounded.status, "executed");
  assert.equal(bounded.result.value, "界".repeat(30000));
  const huge = await f.request("evaluate", "s1", { expression: "huge" }, true);
  assert.equal(huge.status, "failed");
  assert.equal(huge.error.code, "result_too_large");
  assert.match(huge.error.message, /524288 字节.*page\.read.*不要重放写操作/);
  assert.equal(huge.error.recovery.action, "browser_observe");
  assert.equal(huge.error.recovery.task_tab, "open");
  assert.equal(huge.error.cause, undefined, "The size check runs outside the uncertain-outcome conversion");
  assert.deepEqual(f.removed, []);
  assert.equal(f.tabs.has(2), true);
  assert.equal(f.bridge.tabs.tasks.size, 1);
  assert.equal(runs, 4, "An oversized result never replays the script");
  assert.ok((await f.request("observe")).result.observation_id);
});

test("open reports readiness for fragment navigations and redirects", async () => {
  const f = fixture();
  const create = f.chrome.tabs.create;
  f.chrome.tabs.create = async (params) => {
    const tab = await create(params);
    tab.url = "https://example.com/form#landing";
    return tab;
  };
  const first = await f.request("open", "s1", { url: "https://example.com/form#start" });
  assert.equal(first.result.navigation_state, "ready");
  assert.equal(first.result.url, "https://example.com/form#landing");
  const next = await f.request("open", "s1", { url: "https://example.com/form#next" });
  assert.equal(next.result.navigation_state, "ready");
  assert.equal(next.result.url, "https://example.com/form#next");
  assert.equal(f.calls.filter((call) => call[0] === "create").length, 1);
});

test("a stale observation before the commit point is definite, carries page identity and never dispatches", async () => {
  const f = fixture();
  const opened = await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  let preparations = 0;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    const result = await send(target, method, params);
    // Navigation races with preparation, before any native input.
    if (method === "Runtime.callFunctionOn" && params.functionDeclaration.includes("prepareInput")) {
      if (++preparations === 1) {
        const tab = f.tabs.get(2);
        tab.url = "https://example.com/after";
        tab.title = "After";
        f.chrome.tabs.onUpdated.emit(2, { status: "loading" });
      }
    }
    return result;
  };
  const result = await f.request("act", "s1", {
    observation_id: opened.result.observation.observation_id,
    action: { type: "click", element_ref: "e1" },
  });
  assert.equal(preparations, 1);
  assert.equal(result.error.input_dispatched, false);
  assert.equal(result.status, "refused");
  assert.equal(result.error.code, "stale_observation");
  assert.equal(result.error.recovery, undefined, "A definite refusal carries no uncertain recovery");
  assert.deepEqual(result.error.page, { url: "https://example.com/after", title: "After" });
  assert.equal(f.calls.filter((call) => call[0].startsWith("Input.")).length, 0);
  assert.deepEqual(f.removed, []);
  assert.equal(f.bridge.tabs.tasks.size, 1);
  assert.equal(f.tabs.has(2), true);
});

test("post-action verification reports effect_verified alongside the receipt", async () => {
  for (const matched of [true, false]) {
    const f = fixture();
    await f.request("open", "s1", { url: "https://example.com/" });
    const send = f.chrome.debugger.sendCommand;
    f.chrome.debugger.sendCommand = async (target, method, params) =>
      method === "Runtime.evaluate" && params.expression.includes("checkCondition")
        ? { result: { value: matched } }
        : send(target, method, params);
    const observed = (await f.request("observe")).result;
    const result = await f.request("act", "s1", {
      observation_id: observed.observation_id,
      action: { type: "click", element_ref: "e1" },
      observe_after: false,
      verify: { selector: "#status", timeout_ms: 10 },
    });
    assert.equal(result.result.verification.matched, matched);
    assert.equal(result.result.effect_verified, matched);
  }
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const observed = (await f.request("observe")).result;
  const plain = await f.request("act", "s1", {
    observation_id: observed.observation_id,
    action: { type: "click", element_ref: "e1" },
    observe_after: false,
  });
  assert.equal(plain.result.effect_verified, undefined);
  assert.equal(plain.result.verification, undefined);
});

test("form receipt survives an unreadable document and stays separate from a success condition", async () => {
  for (const event of ["invalid", "submit", "unconfirmed"]) {
    const f = fixture();
    const opened = await f.request("open", "s1", { url: "https://example.com/form" });
    const send = f.chrome.debugger.sendCommand;
    const observed = { event, ...(event === "invalid" ? { field: "Email", message: "Required" } : {}) };
    f.chrome.debugger.sendCommand = async (target, method, params) => {
      if (method === "Runtime.callFunctionOn") {
        if (params.functionDeclaration.includes("prepareInput"))
          return { result: { value: { x: 5, y: 5, form: true } } };
        if (params.functionDeclaration.includes("watchForm")) return { result: { objectId: "witness" } };
        if (params.objectId === "witness") {
          if (event === "unconfirmed") throw Error("Document replaced");
          return { result: { value: observed } };
        }
      }
      return send(target, method, params);
    };
    const response = await f.request("act", "s1", {
      observation_id: opened.result.observation.observation_id,
      action: { type: "click", element_ref: "e1" },
      observe_after: false,
    });
    assert.equal(response.result.input_dispatched, true);
    assert.deepEqual(response.result.form, observed);
    assert.equal(response.result.effect_verified, null);
  }
});

function api(f, method, params = {}, page_id, session = "s1") {
  return f.request("api", session, { method, params, page_id });
}

test("SDK navigation skips snapshots and page.close releases only its current page", async () => {
  const f = fixture();
  const { result: main } = await api(f, "open", { url: "https://a.example/", observe_after: false });
  assert.ok(main.id);
  assert.equal(main.observation, undefined);
  assert.deepEqual(
    f.calls.map(([method]) => method),
    ["create"],
  );
  assert.equal(
    (await f.request("open", "s1", { url: "https://x.example/", observe_after: false })).error.code,
    "invalid_params",
  );
  const { result: child } = await api(f, "new_page");
  assert.notEqual(main.id, child.id);
  assert.equal((await api(f, "info", {}, child.id)).result.url, "about:blank");
  const dest = "https://child.example/";
  assert.equal((await api(f, "open", { url: dest }, child.id)).result.id, child.id);
  assert.equal((await f.request("state")).result.url, main.url);
  assert.equal((await api(f, "info", {}, child.id)).result.url, dest);
  assert.equal(f.bridge.sessionCount, 1);
  assert.deepEqual([...f.bridge.sessionIds], ["s1"]);
  assert.deepEqual(
    (await api(f, "pages")).result.pages.map((p) => [p.id, p.main]),
    [
      [main.id, true],
      [child.id, false],
    ],
  );
  assert.equal((await api(f, "info", {}, child.id, "s2")).error.code, "page_closed");
  assert.equal((await api(f, "close", {}, child.id, "s2")).error.code, "page_closed");
  assert.equal((await api(f, "close")).result.closed, true);
  assert.deepEqual(f.removed, [2]);
  assert.equal((await api(f, "info")).error.code, "task_tab_missing");
  assert.equal((await api(f, "info", {}, child.id)).result.url, dest);
  const replacement = (await f.request("open", "s1", { url: main.url })).result;
  assert.ok(replacement.observation.observation_id);
  assert.equal((await api(f, "open", { url: dest }, main.id)).error.code, "page_closed");
  assert.equal((await api(f, "info")).result.tab_id, replacement.tab_id);
  await f.bridge.close("s1");
  assert.deepEqual(f.removed.sort(), [2, 3, 4]);
  assert.deepEqual([...f.tabs.keys()], [1]);
});

test("delayed child targets keep their original document and session, including after the parent closes", async () => {
  const f = fixture();
  const { result: main } = await api(f, "open", { url: "https://shop.example/" });
  const url = "https://shop.example/invoice";
  f.tabs.set(44, { id: 44, title: "POST result", url });
  f.chrome.webNavigation.onCreatedNavigationTarget.emit({ sourceTabId: 1, tabId: 55, url });
  f.chrome.webNavigation.onCreatedNavigationTarget.emit({ sourceTabId: main.tab_id, tabId: 44, url });
  const pages = (await api(f, "pages")).result.pages;
  assert.equal(pages.length, 2);
  const child = pages[1];
  assert.equal(child.opener_id, main.id);
  assert.equal(child.title, "POST result");
  await f.chrome.tabs.remove(main.tab_id);
  const out = await api(f, "evaluate", { expression: "document.title" }, child.id);
  assert.equal(out.status, "executed");
  assert.equal(f.calls.find(([method]) => method === "Runtime.evaluate")[1].tabId, 44);
  assert.equal(f.calls.filter(([method]) => method === "update").length, 0);
  await f.request("close");
  assert.deepEqual(f.removed, [main.tab_id, 44]);
  assert.deepEqual([...f.bridge.tabs.ownedTabs], []);
});

test("popup subscriptions survive separate calls and are forgotten on detach and close", async () => {
  const f = fixture();
  await api(f, "open", { url: "https://a.example/" });
  const {
    result: { id },
  } = await api(f, "new_page", { url: "https://b.example/" });
  const target = { tabId: 3 };
  const name = "Page.javascriptDialogOpening";
  const watch = (await api(f, "subscribe", { name }, id)).result;
  f.chrome.debugger.onEvent.emit(target, name, { type: "alert", message: "Ready" });
  assert.equal((await api(f, "info", {}, id)).result.dialog.message, "Ready");
  assert.equal((await api(f, "events", watch, id)).result.events[0].message, "Ready");
  f.chrome.debugger.onDetach.emit(target, "canceled_by_user");
  assert.equal((await api(f, "events", watch, id)).error.code, "subscription_closed");
  assert.equal((await api(f, "info", {}, id)).result.attached, false);
  assert.equal(f.calls.filter(([method]) => method === "attach").length, 1);
  const second = (await api(f, "subscribe", { name }, id)).result;
  assert.notEqual(second.subscription_id, watch.subscription_id);
  f.chrome.debugger.onEvent.emit(target, name, { type: "alert", message: "Again" });
  assert.equal((await api(f, "close", {}, id)).result.closed, true);
  assert.equal((await api(f, "reset")).result.unread_events_discarded, 0);
  assert.equal((await api(f, "events", second, id)).error.code, "page_closed");
  assert.deepEqual(f.removed, [3]);
});

test("closing a session retires pending creation and all its pages, without closing a second session", async () => {
  const f = fixture();
  await api(f, "open", { url: "https://a.example/" });
  await api(f, "open", { url: "https://b.example/" }, undefined, "s2");
  const create = f.chrome.tabs.create;
  let release, notify;
  const started = new Promise((resolve) => {
    notify = resolve;
  });
  f.chrome.tabs.create = async (p) => {
    notify();
    await new Promise((resolve) => {
      release = resolve;
    });
    return create(p);
  };
  const pending = api(f, "new_page", { url: "https://late.example/" });
  await started;
  const closing = f.bridge.close("s1");
  release();
  await closing;
  assert.equal((await pending).status, "outcome_unknown");
  assert.deepEqual([...f.tabs.keys()], [1, 3]);
  assert.deepEqual([...f.bridge.sessionIds], ["s2"]);
});

test("scoped observations share a unique DOM handle across text, AX and pointer discovery", async () => {
  const f = fixture();
  await api(f, "open", { url: "https://a.example/" });
  const send = f.chrome.debugger.sendCommand;
  const scopes = [];
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Runtime.evaluate" && params.objectGroup?.startsWith("abridge-scope-")) {
      const node = { isConnected: true, innerText: "Pay", localName: "section", id: "checkout" };
      const document = {
        querySelectorAll: (selector) =>
          selector === "#checkout" ? [node] : selector === ".row" ? [node, other] : [],
      };
      node.ownerDocument = document;
      const other = { ...node, id: "" };
      const value = runInNewContext(params.expression, {
        document,
        CSS: { escape: (s) => s },
      });
      return { result: typeof value === "object" ? { objectId: "scope" } : { value } };
    }
    if (method === "DOM.describeNode" && params.objectId === "scope") return { node: { backendNodeId: 899 } };
    if (method === "Accessibility.getPartialAXTree") {
      const panel = { nodeId: "panel", backendDOMNodeId: 900, childIds: ["pay"] };
      if (params.backendNodeId === 900)
        return {
          nodes: [
            panel,
            { nodeId: "pay", backendDOMNodeId: 901, role: { value: "button" }, name: { value: "Pay" } },
          ],
        };
      scopes.push(params.objectId);
      return {
        nodes: [
          { nodeId: "ancestor", childIds: ["selected", "outside"] },
          { nodeId: "selected", backendDOMNodeId: 899, childIds: ["panel"] },
          panel,
          { nodeId: "outside", backendDOMNodeId: 999, role: { value: "button" }, name: { value: "Outside" } },
        ],
      };
    }
    if (method === "Runtime.callFunctionOn" && params.objectId === "scope") {
      scopes.push(params.objectId);
      if (!params.returnByValue) return { result: {} };
      const read = runInNewContext("(" + params.functionDeclaration + ")", {
        document: { baseURI: "https://a.example/" },
      });
      return { result: { value: read.call({ isConnected: true, innerText: "Pay" }) } };
    }
    return send(target, method, params);
  };
  const ambiguous = await api(f, "observe", { selector: ".row" });
  assert.equal(ambiguous.error.code, "target_not_unique");
  assert.match(ambiguous.error.message, /2 .*"#checkout"/);
  assert.doesNotMatch(ambiguous.error.message, /Pay/);
  assert.equal((await api(f, "observe", { selector: ".gone" })).error.code, "target_missing");
  const obs = (await f.request("observe", "s1", { selector: "#checkout" })).result;
  assert.equal(obs.text, "Pay");
  assert.deepEqual(
    obs.elements.map((item) => item.name),
    ["Pay"],
  );
  assert.equal(f.bridge.tabs.tasks.get("s1").observation.refs.get("e1").backendNodeId, 901);
  assert.deepEqual(scopes, ["scope", "scope", "scope"]);
  assert.equal(
    f.calls.some(([method]) => method === "Accessibility.getFullAXTree"),
    false,
  );
  assert.equal(
    f.calls.filter(
      ([m, , p]) => m === "Runtime.releaseObjectGroup" && p.objectGroup.startsWith("abridge-scope-"),
    ).length,
    3,
  );
});

test("screenshots use a document clip or one selector without a new observation", async () => {
  const f = fixture();
  const {
    result: { observation },
  } = await f.request("open", "s1", { url: "https://a.example/" });
  const clip = { x: 14, y: 127, width: 320, height: 140 };
  const before = f.calls.length;
  assert.equal((await api(f, "screenshot", { selector: "#chart", clip })).error.code, "invalid_params");
  assert.equal((await api(f, "screenshot", { clip })).result.image_base64, "YWJj");
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Runtime.evaluate" && params.objectGroup?.startsWith("abridge-scope-"))
      return { result: { objectId: "chart" } };
    if (method === "Runtime.callFunctionOn" && params.objectId === "chart") {
      const locate = runInNewContext("(" + params.functionDeclaration + ")", { scrollX: 4, scrollY: 107 });
      return {
        result: {
          value: locate.call({
            isConnected: true,
            getBoundingClientRect: () => ({ left: 10, top: 20, width: 320, height: 140 }),
          }),
        },
      };
    }
    return send(target, method, params);
  };
  assert.equal((await api(f, "screenshot", { selector: "#chart" })).result.mime_type, "image/png");
  const calls = f.calls.slice(before);
  const clips = calls.filter(([method]) => method === "Page.captureScreenshot").map(([, , p]) => p.clip);
  assert.deepEqual(clips, [
    { ...clip, scale: 1 },
    { ...clip, scale: 1 },
  ]);
  assert.equal(
    calls.some(([method]) => method === "Accessibility.getFullAXTree"),
    false,
  );
  assert.equal((await api(f, "info")).result.observation_id, observation.observation_id);
});

test("cancelling an in-flight child script stops only that page, even if the renderer never replies", async () => {
  const f = fixture();
  await api(f, "open", { url: "https://parent.example/" });
  const child = (await api(f, "new_page", { url: "https://child.example/" })).result;
  const send = f.chrome.debugger.sendCommand;
  const started = Promise.withResolvers();
  let submissions = 0;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Runtime.evaluate" && params.expression === "blocked()") {
      submissions++;
      started.resolve();
      return new Promise(() => {});
    }
    return send(target, method, params);
  };
  const operationId = "cancel-child";
  const pending = f.bridge.dispatch({
    id: operationId,
    session_id: "s1",
    method: "api",
    params: { method: "evaluate", page_id: child.id, params: { expression: "blocked()" } },
  });
  await started.promise;
  await f.bridge.cancel("s2", operationId);
  assert.deepEqual(f.removed, []);
  await f.bridge.cancel("s1", operationId);
  const out = await pending;
  assert.equal(out.status, "outcome_unknown");
  assert.equal(submissions, 1);
  assert.deepEqual(f.removed, [3]);
  assert.equal((await f.request("state")).result.url, "https://parent.example/");
  await f.request("close");
});

test("only truncated direct navigation previews suggest one available main scope", async () => {
  const f = fixture();
  const send = f.chrome.debugger.sendCommand;
  let uncovered = true;
  let barrier;
  let mode = "unique";
  let linkCount = 48;
  let navigation;
  const main = {
    localName: "main",
    checkVisibility: () => uncovered,
    closest: () => barrier,
    contains: () => false,
  };
  const secondMain = { ...main };
  const dialog = { checkVisibility: () => true, matches: () => true };
  const document = {
    URL: "https://example.com/",
    baseURI: "https://example.com/",
    querySelectorAll: (selector) => (selector === "main" ? [main] : []),
    body: {
      innerText: "Short navigation and content",
      querySelectorAll(selector) {
        if (selector === 'main,[role="main"]') return mode === "multiple" ? [main, secondMain] : [main];
        if (selector.startsWith("dialog:modal")) return mode === "modal" ? [dialog] : [];
        return [];
      },
    },
  };
  main.ownerDocument = document;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree")
      return {
        nodes: Array.from({ length: linkCount }, (_, index) => ({
          backendDOMNodeId: index + 1,
          role: { value: "link" },
          name: { value: "Navigation link " + index },
        })),
      };
    if (method === "Runtime.evaluate" && params.expression.includes("capturePageEvidence")) {
      const value = runInNewContext(params.expression, {
        document,
        CSS: { escape: String },
        performance: {
          getEntriesByType: (type) => (type === "navigation" && navigation ? [navigation] : []),
        },
      });
      return { result: { value } };
    }
    return send(target, method, params);
  };
  const open = async () =>
    (await f.request("open", "s1", { url: "https://example.com/" })).result.observation;
  const hinted = await open();
  assert.equal(hinted.text, "Short navigation and content");
  assert.equal(hinted.text_truncated, false);
  assert.equal(hinted.elements_total, 48);
  assert.equal(hinted.next_element_offset, hinted.elements_returned);
  assert.match(hinted.next_step, /browser_observe with selector="main"/);
  assert.ok(JSON.stringify(hinted).length <= 3200);
  const plain = (await f.request("observe", "s1")).result;
  assert.doesNotMatch(plain.next_step ?? "", /For the main content/);
  for (const unavailable of ["multiple", "modal", "aria-hidden", "inert", "hidden"]) {
    mode = unavailable;
    barrier = ["inert", "aria-hidden"].includes(unavailable) ? main : null;
    uncovered = unavailable !== "hidden";
    const blocked = await open();
    assert.equal(blocked.text, hinted.text);
    assert.equal(blocked.next_element_offset, hinted.next_element_offset);
    assert.deepEqual(blocked.elements, hinted.elements);
    assert.doesNotMatch(blocked.next_step, /For the main content/);
  }
  uncovered = true;
  mode = "unique";
  linkCount = 2;
  const complete = await open();
  assert.equal(complete.next_element_offset, undefined);
  assert.equal(complete.next_step, undefined);

  linkCount = 48;
  document.URL = "https://example.com/#details";
  navigation = { name: "https://example.com/", responseStatus: 404 };
  const error = await f.request("open", "s1", { url: document.URL });
  assert.equal(error.result.navigation_state, "ready");
  const errorPage = error.result.observation;
  assert.equal(errorPage.document_http_status, 404);
  assert.equal(errorPage.text, hinted.text);
  assert.equal(errorPage.next_element_offset, hinted.next_element_offset);
  assert.deepEqual(errorPage.elements, hinted.elements);
  assert.match(errorPage.next_step, /element_offset=next_element_offset/);
  assert.doesNotMatch(errorPage.next_step, /selector="main"/);
  assert.ok(JSON.stringify(errorPage).length <= 3200);

  navigation.responseStatus = 410;
  const changed = (await f.request("open", "s1", { url: document.URL })).result.observation;
  assert.equal(changed.document_http_status, 410);
  assert.equal(changed.view, "preview");
  assert.equal((await f.request("observe", "s1")).result.document_http_status, undefined);

  document.URL = "https://example.com/";
  navigation = { name: "https://example.com/?old-route=1", responseStatus: 503 };
  const previousRoute = await open();
  assert.equal(previousRoute.document_http_status, undefined);
  assert.match(previousRoute.next_step, /browser_observe with selector="main"/);

  document.URL = "https://example.com/?stale-renderer=1";
  navigation = { name: document.URL, responseStatus: 503 };
  assert.equal((await open()).document_http_status, undefined);

  document.URL = "https://example.com/";
  navigation = { name: "https://example.com/", responseStatus: 200 };
  const ok = await open();
  assert.equal(ok.document_http_status, undefined);
  assert.match(ok.next_step, /browser_observe with selector="main"/);
});

test("scoped observation pagination tells the caller to reuse its selector", async () => {
  const f = fixture();
  await f.request("open", "s1", { url: "https://example.com/" });
  const send = f.chrome.debugger.sendCommand;
  const links = Array.from({ length: 90 }, (_, index) => ({
    nodeId: "link-" + index,
    backendDOMNodeId: index + 500,
    role: { value: "link" },
    name: { value: "Local link " + index },
  }));
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Runtime.evaluate" && params.objectGroup?.startsWith("abridge-scope-"))
      return { result: { objectId: "main" } };
    if (method === "DOM.describeNode" && params.objectId === "main") return { node: { backendNodeId: 499 } };
    if (method === "DOM.describeNode" && params.backendNodeId >= 500)
      return { node: { attributes: ["href", "https://example.com/items/" + params.backendNodeId] } };
    if (method === "Accessibility.getPartialAXTree")
      return {
        nodes: [
          { nodeId: "main", backendDOMNodeId: 499, childIds: links.map((link) => link.nodeId) },
          ...links,
        ],
      };
    if (method === "Runtime.callFunctionOn" && params.objectId === "main")
      return { result: params.returnByValue ? { value: { text: "Main content" } } : {} };
    return send(target, method, params);
  };
  const { result } = await f.request("observe", "s1", { selector: "main" });
  assert.equal(result.elements_total, 90);
  assert.equal(result.next_element_offset, result.elements_returned);
  assert.match(result.next_step, /same selector and query and element_offset=next_element_offset/);
});

test("a field outside the DOM scan cannot expose a masked value via AX or query", async () => {
  const f = fixture();
  const send = f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree")
      return {
        nodes: [
          {
            backendDOMNodeId: 100,
            role: { value: "textbox" },
            name: { value: "PIN" },
            value: { value: "hidden-phrase" },
          },
        ],
      };
    if (method === "Runtime.callFunctionOn" && params.functionDeclaration.includes("canReadValue"))
      return { result: { value: false } };
    return send(target, method, params);
  };
  const preview = (await f.request("open", "s1", { url: "https://example.com/" })).result.observation;
  assert.equal(preview.scan.values_limited, true);
  assert.equal(preview.elements[0].name, "PIN");
  assert.ok(!JSON.stringify(preview).includes("hidden-phrase"));
  const matches = (await f.request("observe", "s1", { query: "hidden-phrase" })).result;
  assert.equal(matches.elements_total, 0);
});

test("a disappearing row retries the observation without clicking twice", async () => {
  const f = fixture();
  const open = (await f.request("open", "s1", { url: "https://example.com/" })).result.observation;
  const send = f.chrome.debugger.sendCommand;
  let captures = 0;
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Accessibility.getFullAXTree")
      return {
        nodes: [
          { nodeId: "1", role: { value: "row" }, name: { value: "New" }, childIds: ["2"] },
          { nodeId: "2", role: { value: "button" }, name: { value: "Edit" }, backendDOMNodeId: 102 },
        ],
      };
    if (method === "DOM.resolveNode" && params.backendNodeId === 102 && ++captures === 1)
      throw Error("No node with given id found");
    return send(target, method, params);
  };
  const acted = (
    await f.request("act", "s1", {
      observation_id: open.observation_id,
      action: { type: "click", element_ref: open.elements[0].element_ref },
    })
  ).result;
  assert.equal(captures, 2);
  assert.equal(acted.observation.elements[0].name, "Edit");
  assert.equal(
    f.calls.filter(
      ([method, , params]) => method === "Input.dispatchMouseEvent" && params.type === "mousePressed",
    ).length,
    1,
  );
});
