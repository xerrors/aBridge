import { test } from "node:test";
import assert from "node:assert/strict";
import { BrowserCdp } from "../src/cdp.ts";
import { sendInput } from "../src/native-input.ts";

function fixture() {
  const calls = [];
  const page = { tabId: 5, pageId: "shop" };
  const cdp = new BrowserCdp(async (page, name, params) => {
    calls.push([page.tabId, name, params]);
    return { ok: true };
  });
  const run = (method, params) => cdp.run("one", page, method, params);
  const watch = (url) => run("subscribe", { name: "Network.responseReceived", params: { url } });
  return { calls, page, cdp, run, watch };
}

test("network consumers share one domain and drain independent filtered queues", async () => {
  const { calls, cdp, run, watch } = fixture();
  const all = await watch();
  const filtered = await watch("**/api/*?v=1");
  assert.deepEqual(calls, [[5, "Network.enable", {}]]);
  for (const path of ["/api/data?v=1", "/resources"]) {
    cdp.event(5, "Network.responseReceived", {
      response: { url: "https://example.test" + path, status: 200, headers: { secret: "hidden" } },
    });
  }
  const batch = await run("events", filtered);
  assert.equal(batch.events.length, 1);
  assert.equal(batch.events[0].status, 200);
  assert.doesNotMatch(JSON.stringify(batch), /secret|hidden/);
  assert.deepEqual(await run("events", filtered), { events: [], dropped: 0 });
  await run("unsubscribe", filtered);
  assert.equal(calls.length, 1);
  assert.deepEqual(await cdp.reset("one"), { unread_events_discarded: 2 });
  assert.deepEqual(calls.at(-1), [5, "Network.disable", {}]);
  await assert.rejects(run("events", all), { code: "subscription_closed" });
});

test("queue loss is visible, and a page watch cannot detach internal listeners or cross sessions", async () => {
  const { calls, cdp, page, run } = fixture();
  const handle = await run("subscribe", { name: "Page.loadEventFired" });
  for (let i = 0; i < 66; i++) cdp.event(page.tabId, "Page.loadEventFired", { timestamp: i });
  await assert.rejects(cdp.run("two", page, "events", handle), { code: "subscription_closed" });
  await assert.rejects(cdp.run("one", { tabId: 6 }, "events", handle), { code: "subscription_closed" });
  const batch = await run("events", handle);
  assert.equal(batch.events.length, 64);
  assert.equal(batch.events[0].timestamp, 2);
  assert.equal(batch.dropped, 2);
  assert.deepEqual(cdp.subscriptions("two"), []);
  assert.deepEqual(cdp.subscriptions("one"), [
    { id: handle.subscription_id, name: "Page.loadEventFired", page_id: "shop" },
  ]);
  cdp.forget(page.tabId);
  assert.deepEqual(cdp.subscriptions("one"), []);
  await assert.rejects(run("events", handle), { code: "subscription_closed" });
  assert.deepEqual(calls, []);
});

test("CDP relays query parameters and keeps control of targets and domain switches", async () => {
  const { run, calls } = fixture();
  for (const name of [
    "Network.disable",
    "Target.attachToTarget",
    "Runtime.evaluate",
    "Input.dispatchKeyEvent",
  ])
    await assert.rejects(run("cdp", { name }), { code: "unsupported_method" });
  const params = { nodeId: 12, fetchRelatives: false };
  assert.deepEqual(await run("cdp", { name: "Accessibility.getPartialAXTree", params }), { ok: true });
  assert.deepEqual(calls, [[5, "Accessibility.getPartialAXTree", params]]);
});

test("invalid inputs leave the observation intact, uncertain downs still attempt a release", async () => {
  for (const [method, params, release] of [
    ["mouse", { action: "click", x: 1, y: 2 }, "mouseReleased"],
    ["keyboard", { action: "press", text: "Enter" }, "keyUp"],
  ]) {
    const page = { observation: { id: "before" } };
    const calls = [];
    const send = async (_page, _name, params) => {
      calls.push(params.type);
      if (calls.length === 1) throw Error("lost receipt");
    };
    await assert.rejects(sendInput(send, page, method, {}), { code: "invalid_params" });
    assert.equal(page.observation.id, "before");
    await assert.rejects(sendInput(send, page, method, params), { status: "outcome_unknown" });
    assert.equal(page.observation, null);
    assert.equal(page.capturingTabs, false);
    assert.equal(calls.length, 2);
    assert.equal(calls[1], release);
  }
});

test("reset counts discarded events when one debugger disconnects during cleanup", async () => {
  const page = { tabId: 1, attached: true };
  const cdp = new BrowserCdp(async (target, name) => {
    if (name === "Network.disable") {
      if (target === page) target.attached = false;
      throw Error("lost debugger receipt");
    }
  });
  for (const target of [page, { tabId: 2, attached: true }]) {
    await cdp.run("one", target, "subscribe", { name: "Network.responseReceived" });
    cdp.event(target.tabId, "Network.responseReceived", { requestId: "id" });
  }
  assert.deepEqual(await cdp.reset("one"), { unread_events_discarded: 2, network_disable_failures: 1 });
  assert.deepEqual(cdp.subscriptions("one"), []);
});
