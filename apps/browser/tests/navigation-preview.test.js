import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BrowserBridge } from "../src/bridge.ts";

const url = (path) => `https://preview.fixture/${path}`;

function event() {
  const listeners = new Set();
  return {
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
    emit: (...args) => listeners.forEach((listener) => listener(...args)),
  };
}

function fixture(navigationTimeout) {
  const tab = { id: 3, url: "", status: "complete" };
  const calls = [];
  const timers = [];
  let text = "Document shell";
  let network = false;
  let latest = 0;
  const scopeStarted = Promise.withResolvers();
  const removed = event();
  const detached = event();
  const debuggerEvent = event();
  function begin(path) {
    tab.url = path;
    text = "Document shell";
    if (path.endsWith("/early")) {
      // This request started before the preview could enable the Network domain.
      request("already-running", "Script", "entrypoint.js");
      timers.push(
        setTimeout(() => {
          complete("already-running");
          latest++;
          timers.push(setTimeout(startData, 150));
        }, 175),
      );
    }
    if (network) startTraffic();
    return tab;
  }
  function request(id, type, resource) {
    debuggerEvent.emit({ tabId: tab.id }, "Network.requestWillBeSent", {
      requestId: id,
      type,
      documentURL: tab.url,
      request: { url: url(resource) },
    });
  }
  function complete(id) {
    debuggerEvent.emit({ tabId: tab.id }, "Network.loadingFinished", { requestId: id });
  }
  function startTraffic() {
    if (tab.url.endsWith("/static") || tab.url.endsWith("/early")) return;
    scopeStarted.resolve();
    request("bootstrap", "Script", "bootstrap.js");
    timers.push(
      setTimeout(() => {
        complete("bootstrap");
        timers.push(setTimeout(startData, 150));
      }, 25),
    );
  }
  function startData() {
    request("data", "Fetch", "data.json");
    if (tab.url.endsWith("/ongoing")) return;
    timers.push(
      setTimeout(() => {
        complete("data");
        text = "Data inserted";
      }, 180),
    );
  }
  const chrome = {
    tabs: {
      onUpdated: event(),
      onRemoved: removed,
      create: async (options) => begin(options.url),
      get: async () => tab,
      update: async (_id, options) => begin(options.url),
      remove: async () => removed.emit(tab.id),
    },
    debugger: {
      onDetach: detached,
      onEvent: debuggerEvent,
      attach: async () => calls.push("debugger.attach"),
      detach: async () => detached.emit({ tabId: tab.id }),
      async sendCommand(_target, method, params) {
        calls.push(method);
        if (method === "Network.enable") {
          network = true;
          startTraffic();
        }
        if (method === "Network.disable") network = false;
        if (method === "Runtime.evaluate" && params.expression.includes("captureNavigationActivity"))
          return { result: { value: { busy: false, recent: !tab.url.endsWith("/static"), latest } } };
        if (method === "Runtime.evaluate") return { result: { value: { text, base_uri: tab.url } } };
        return {};
      },
    },
  };
  const bridge = new BrowserBridge(chrome, { navigationTimeout });
  let sequence = 0;
  return {
    bridge,
    calls,
    scopeStarted: scopeStarted.promise,
    open: (path) =>
      bridge.dispatch({
        id: `navigate-${++sequence}`,
        session_id: "task",
        method: "open",
        params: { url: url(path) },
      }),
    async close() {
      for (const timer of timers) clearTimeout(timer);
      await bridge.dispose();
    },
  };
}

test("static navigation issues no network observation or settling delay", async (t) => {
  const f = fixture();
  t.after(f.close);
  const result = (await f.open("static")).result;
  assert.equal(result.navigation_state, "ready");
  assert.equal(result.observation.text, "Document shell");
  assert.equal(f.calls.includes("Network.enable"), false);
  assert.equal(f.calls.filter((name) => name === "debugger.attach").length, 1);
});

test("SDK navigation can observe without enabling the direct navigation wait", async (t) => {
  const f = fixture();
  t.after(f.close);
  const opened = await f.bridge.dispatch({
    id: "sdk-open",
    session_id: "task",
    method: "api",
    params: { method: "open", params: { url: url("late"), observe_after: true } },
  });
  assert.equal(opened.result.navigation_state, "ready");
  assert.equal(opened.result.observation.text, "Document shell");
  assert.equal(
    f.calls.some((name) => name.startsWith("Network.")),
    false,
  );
});

test("navigation captures data from a fetch that starts after the bootstrap request", async (t) => {
  const f = fixture();
  t.after(f.close);
  const result = (await f.open("late")).result;
  assert.equal(result.observation.text, "Data inserted");
  assert.deepEqual(
    f.calls.filter((name) => name.startsWith("Network.")),
    ["Network.enable", "Network.disable"],
  );
});

test("resource timing follows bootstrap begun before CDP Network was enabled", async (t) => {
  const f = fixture();
  t.after(f.close);
  assert.equal((await f.open("early")).result.observation.text, "Data inserted");
});

test("a sustained fetch gives a normal partial preview with time left to observe", async (t) => {
  const f = fixture(1700);
  t.after(f.close);
  const started = performance.now();
  const result = (await f.open("ongoing")).result;
  assert.ok(performance.now() - started < 1600);
  assert.equal(result.navigation_state, "ready");
  assert.equal(result.observation.text, "Document shell");
  assert.equal(f.calls.filter((name) => name === "Network.disable").length, 1);
});

test("cancelling navigation interrupts settling and closes the owned task tab", async (t) => {
  const f = fixture();
  t.after(f.close);
  const pending = f.open("ongoing");
  await f.scopeStarted;
  await delay(20);
  await f.bridge.cancel("task", "navigate-1");
  const receipt = await pending;
  assert.equal(receipt.result?.observation, undefined);
  assert.equal(f.bridge.tabs.tasks.has("task"), false);
});

test("settling preserves an existing SDK network subscription", async (t) => {
  const f = fixture();
  t.after(f.close);
  await f.open("static");
  const page = f.bridge.tabs.tasks.get("task");
  const cdp = f.bridge.tabs.cdp;
  const { subscription_id } = await cdp.run("task", page, "subscribe", {
    name: "Network.loadingFinished",
  });
  const result = (await f.open("late")).result;
  assert.equal(result.observation.text, "Data inserted");
  assert.equal(f.calls.filter((name) => name === "Network.disable").length, 0);
  const { events } = await cdp.run("task", page, "events", { subscription_id });
  assert.deepEqual(
    events.map((item) => item.requestId),
    ["bootstrap", "data"],
  );
  await cdp.run("task", page, "unsubscribe", { subscription_id });
  assert.equal(f.calls.filter((name) => name === "Network.enable").length, 1);
  assert.equal(f.calls.filter((name) => name === "Network.disable").length, 1);
});
