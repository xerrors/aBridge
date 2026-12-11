import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { browserApiSchema, browserCdpCommands, browserCdpEvents } from "@abridge/protocol";
import { BrowserRuntime } from "../src/browser-runtime.js";
import { browserExecDescription } from "../src/mcp.js";

type Fields = Record<string, unknown>;
function session(t: TestContext, reply: (method: string, args: Fields) => unknown) {
  const runtime = new BrowserRuntime();
  t.after(() => runtime.closeAll());
  const calls: { method: string; args: Fields }[] = [];
  const run = (code: string) =>
    runtime.run(
      "sdk",
      code,
      async (method, args) => {
        if (method === "api") browserApiSchema.parse(args);
        calls.push({ method, args });
        return reply(method, args);
      },
      new AbortController().signal,
    );
  return { calls, run };
}

test("inspect samples matching DOM nodes and requests a scoped observation only for AX", async (t) => {
  const product = {
    localName: "article",
    innerText: "Widget",
    attributes: [{ name: "data-price", value: "5.49" }],
    matches: () => false,
    querySelectorAll: () => [{ localName: "button", innerText: "Buy", getAttribute: () => null }],
  };
  const { run, calls } = session(t, (method, args) => {
    if (method === "observe") return { elements: [{ role: "button", name: "Buy" }] };
    assert.equal(method, "evaluate");
    const document = {
      querySelectorAll: (selector: string) => (selector === ".product" ? [product, product] : [product]),
    };
    return { value: runInNewContext(String(args.expression), { document }) };
  });
  const sample = await run(
    `return await sdk.inspect(page, {selector: ".product", limit: 1, include: ["text","attributes","controls"]})`,
  );
  assert.deepEqual(sample.value, {
    total: 2,
    truncated: true,
    items: [
      {
        tag: "article",
        text: "Widget",
        attributes: { "data-price": "5.49" },
        controls: [{ tag: "button", role: null, label: "Buy" }],
      },
    ],
  });
  assert.equal(calls.length, 1);
  const ax = await run(`return (await sdk.inspect(page, {selector:"#item",include:["ax"]})).observation`);
  assert.deepEqual(ax.value, { elements: [{ role: "button", name: "Buy" }] });
  assert.deepEqual(calls.at(-1), { method: "observe", args: { selector: "#item" } });
});

test("table extraction keeps one snapshot, handles merged cells across chunks, and reports truncation", async (t) => {
  const cell = (text: string, row_span = 1, col_span = 1) => ({ text, row_span, col_span });
  const first = {
    snapshot_id: "snap_12345678",
    coverage: "loaded_main_document",
    source_url: "https://fixture.test/orders",
    truncated: true,
    next_offset: 2,
    rows: [
      { table: 0, cells: [cell("region"), cell("status"), cell("value", 1, 2)] },
      { table: 0, cells: [cell("CN", 2), cell("逾期"), cell("10"), cell("20")] },
    ],
  };
  const { run, calls } = session(t, (_, args) =>
    args.snapshot_id
      ? { ...first, rows: [{ table: 0, cells: [cell("已支付"), cell("30"), cell("40")] }], next_offset: null }
      : first,
  );
  const data = await run(`globalThis.orders = await sdk.extractTable(page, {selector:"#orders"})
    return {
      overdue: orders.rows.filter(row => row.status === "逾期").length,
      data_rows: orders.rows.length,
      captured_rows: orders.captured_rows,
      truncated: orders.truncated,
      coverage: orders.coverage,
      source_url: orders.source_url,
      snapshot_id: orders.snapshot_id,
      has_complete: "complete" in orders,
      has_empty: "empty" in orders,
      has_scope: "snapshot_scope" in orders,
    }`);
  assert.deepEqual(data.value, {
    overdue: 1,
    data_rows: 2,
    captured_rows: 3,
    truncated: true,
    coverage: "loaded_main_document",
    source_url: "https://fixture.test/orders",
    snapshot_id: "snap_12345678",
    has_complete: false,
    has_empty: false,
    has_scope: false,
  });
  assert.deepEqual(calls, [
    { method: "read", args: { mode: "tables", selector: "#orders" } },
    { method: "read", args: { snapshot_id: first.snapshot_id, offset: 2 } },
  ]);
  const saved = await run("return orders.rows[1]");
  assert.deepEqual(saved.value, { region: "CN", status: "已支付", value: "30", value_2: "40" });
  assert.equal(saved.steps_completed, 0);
});

test("page handles target owned tabs and keep frame and verification fields in one action", async (t) => {
  const { run, calls } = session(t, (_, args) => {
    if (args.method === "pages") return { pages: [{ id: "primary", main: true }] };
    if (args.method === "new_page") return { id: "child" };
    if (args.method === "read") return { text: "123" };
    if (args.method === "evaluate") return { value: "Invoice" };
    return { executed: true };
  });
  const setup = await run(`await page.goto("https://example.test")
    globalThis.invoice = await browser.newPage("https://example.test/invoice")
    return await browser.pages()`);
  assert.deepEqual(setup.value, [{ id: "primary", main: true }]);
  const result = await run(`const selected = browser.page(invoice.id)
    await selected.frameLocator("#form").locator({role:"button",name:"OK"}).click({verify:{selector:"#saved"}})
    const title = await selected.evaluate(() => document.title)
    const amount = await selected.read({selector:"#total"})
    await selected.close()
    return [title,amount.text]`);
  assert.deepEqual(result.value, ["Invoice", "123"]);
  assert.deepEqual(calls[0], {
    method: "api",
    args: { method: "open", params: { url: "https://example.test", observe_after: false } },
  });
  assert.deepEqual(calls[3].args, {
    method: "locate_act",
    page_id: "child",
    params: {
      selector: { role: "button", name: "OK" },
      action: { type: "click" },
      frame_selector: "#form",
      verify: { selector: "#saved", frame_selector: "#form" },
    },
  });
  assert.deepEqual(
    calls.slice(3).map(({ args }) => [args.method, args.page_id]),
    ["locate_act", "evaluate", "read", "close"].map((name) => [name, "child"]),
  );
  await assert.rejects(run("return browser.page(undefined).read()"), /page id/);
  assert.equal(calls.length, 7);
});

test("CDP and network handles share page identity and remain readable between calls", async (t) => {
  const { run, calls } = session(t, (_, args) => {
    if (args.method === "subscribe") return { subscription_id: "sub_1" };
    if (args.method === "events") return { events: [{ url: "https://example.test/products" }], dropped: 2 };
    if (args.method === "cdp") return { root: { nodeId: 42 } };
    if (args.method === "pages")
      return {
        pages: [{ id: "shop" }],
        subscriptions: [{ id: "sub_1", name: "Network.responseReceived", page_id: "shop" }],
      };
    return {};
  });
  const started = await run(`globalThis.shop = browser.page("shop")
    globalThis.watch = await shop.network.watch({url:"**/products*"})
    return (await shop.cdp.send("DOM.getDocument",{depth:0})).root.nodeId`);
  assert.equal(started.value, 42);
  assert.deepEqual(calls[0].args, {
    method: "subscribe",
    page_id: "shop",
    params: { name: "Network.responseReceived", params: { url: "**/products*" } },
  });
  assert.deepEqual(calls[1].args, {
    method: "cdp",
    page_id: "shop",
    params: { name: "DOM.getDocument", params: { depth: 0 } },
  });
  const summary = await run('return await help("session")');
  assert.deepEqual(summary.value, {
    globals: [
      { name: "shop", type: "object" },
      { name: "watch", type: "object" },
    ],
    pages: [{ id: "shop" }],
    subscriptions: [{ id: "sub_1", name: "Network.responseReceived", page_id: "shop" }],
  });
  const read = await run(
    "try { return await watch.read() } finally { await watch.close(); await watch.close() }",
  );
  assert.deepEqual(read.value, { events: [{ url: "https://example.test/products" }], dropped: 2 });
  assert.deepEqual(
    calls.slice(-2).map(({ args }) => args),
    ["events", "unsubscribe"].map((method) => ({
      method,
      page_id: "shop",
      params: { subscription_id: "sub_1" },
    })),
  );
  assert.equal(read.steps_completed, 2);
  const help = await run('help("page.cdp")');
  for (const name of [...browserCdpCommands, ...browserCdpEvents])
    assert.ok(String(help.output).includes(name));
  assert.equal(help.steps_completed, 0);
});

test("display sends a separate image and coordinate input uses page RPC", async (t) => {
  const image = { image_base64: "AQID", mime_type: "image/png" };
  const { run, calls } = session(t, (_, args) => (args.method === "screenshot" ? image : { executed: true }));
  const result = await run(`
    await page.mouse.move(5,6)
    await page.mouse.click(5,6)
    await page.mouse.wheel(0,100,5,6)
    await page.keyboard.type("你好")
    await page.keyboard.press("Enter")
    display(await page.locator("#chart").screenshot())
    return "ok"`);
  assert.deepEqual(result.images, [image]);
  assert.equal(result.value, "ok");
  assert.deepEqual(result.output, []);
  assert.deepEqual(
    calls.map((c) => c.args),
    [
      { method: "mouse", params: { action: "move", x: 5, y: 6 } },
      { method: "mouse", params: { action: "click", x: 5, y: 6 } },
      { method: "mouse", params: { action: "wheel", x: 5, y: 6, delta_x: 0, delta_y: 100 } },
      { method: "keyboard", params: { action: "type", text: "你好" } },
      { method: "keyboard", params: { action: "press", text: "Enter" } },
      { method: "screenshot", params: { selector: "#chart" } },
    ],
  );
});

test("the price example reuses a saved function on a new document then computes without RPC", async (t) => {
  let prices = ["5.49", "29.90", "68"];
  const { run } = session(t, (method, args) => {
    if (method === "locate_act") prices = ["129", "375.19"];
    if (method === "evaluate") {
      const document = { querySelectorAll: () => prices.map((price) => ({ dataset: { price } })) };
      return { value: runInNewContext(String(args.expression), { document }) };
    }
    return { executed: true };
  });
  const first =
    await run(`globalThis.readPrices=()=>page.evaluate(()=>[...document.querySelectorAll("[data-price]")].map(el=>Number(el.dataset.price)))
    globalThis.prices=await readPrices()
    return prices.length`);
  assert.equal(first.value, 3);
  const second = await run(`await page.locator("#next").click()
    await page.wait({selector:'[data-page="2"][data-ready="true"]'})
    prices.push(...await readPrices())
    return prices.length`);
  assert.equal(second.value, 5);
  assert.equal(second.steps_completed, 3);
  const third = await run("return {min:Math.min(...prices),max:Math.max(...prices)}");
  assert.deepEqual(third.value, { min: 5.49, max: 375.19 });
  assert.equal(third.steps_completed, 0);
});

test("observation actions address the returned popup without navigating away from the main page", async (t) => {
  const { run, calls } = session(t, (method, args) => {
    if (method === "observe") return { observation_id: "obs_12345678", elements: [{ element_ref: "e9" }] };
    if (args.method === "act") return { executed: true, opened_tabs: [{ id: "bill" }] };
    if (args.method === "read") return { text: "125.00" };
    if (args.method === "info") return { id: "main", title: "Orders" };
    assert.fail("Unexpected browser operation");
  });
  const data = await run(`
    const snapshot = await page.observe({selector:"#orders"})
    const receipt = await page.act({observation_id:snapshot.observation_id,
      action:{type:"click",element_ref:snapshot.elements[0].element_ref}})
    const bill = browser.page(receipt.opened_tabs[0].id)
    return [(await bill.read({selector:"#total"})).text, (await page.info()).title]`);
  assert.deepEqual(data.value, ["125.00", "Orders"]);
  assert.deepEqual(calls[1].args, {
    method: "act",
    params: {
      observe_after: false,
      observation_id: "obs_12345678",
      action: { type: "click", element_ref: "e9" },
    },
  });
  assert.equal(calls[2].args.page_id, "bill");
  assert.equal(calls[3].args.page_id, undefined);
});

test("wait and web API mistakes explain the correction without replaying prior work", async (t) => {
  const { run, calls } = session(t, () => ({ matched: true }));
  await assert.rejects(
    run("await page.locator('button').click(); await page.wait(3000)"),
    /page\.wait.*page\.sleep\(ms\)/,
  );
  assert.deepEqual(
    calls.map((call) => call.method),
    ["locate_act"],
  );
  for (const code of ["await fetch('/data')", "return document.title", "return window.location"])
    await assert.rejects(run(code), /QuickJS.*page\.evaluate\(fn, arg\)/);
  assert.equal(calls.length, 1);
  const result = await run(
    "await page.sleep(0); return await page.wait({selector:'#ready',timeout_ms:5000})",
  );
  assert.deepEqual(result.value, { matched: true });
  assert.equal(result.steps_completed, 1);
  assert.deepEqual(calls[1], { method: "wait", args: { selector: "#ready", timeout_ms: 5000 } });
});

test("extractTable counts stored rows when the snapshot has no data", async (t) => {
  const cell = (text: string) => ({ text, row_span: 1, col_span: 1 });
  const snapshots: Record<string, Fields> = {
    "#none": {
      snapshot_id: "snap_none0001",
      coverage: "loaded_main_document",
      source_url: "https://fixture.test/none",
      truncated: false,
      next_offset: null,
      rows: [],
    },
    "#head": {
      snapshot_id: "snap_head0001",
      coverage: "loaded_same_origin_frame",
      source_url: "https://fixture.test/head",
      truncated: false,
      next_offset: null,
      rows: [{ table: 0, cells: [cell("status")] }],
    },
    "#cuthead": {
      snapshot_id: "snap_cuthead1",
      coverage: "loaded_main_document",
      source_url: "https://fixture.test/cut-head",
      truncated: true,
      next_offset: null,
      rows: [{ table: 0, cells: [cell("status")] }],
    },
  };
  const { run, calls } = session(t, (method, args) => {
    assert.equal(method, "read");
    const found = snapshots[String(args.selector)];
    assert.ok(found);
    return found;
  });
  const readTable = (selector: string) =>
    run(`const table = await sdk.extractTable(page, {selector:${JSON.stringify(selector)}})
      return {
        columns: table.columns,
        data_rows: table.rows.length,
        captured_rows: table.captured_rows,
        truncated: table.truncated,
        coverage: table.coverage,
        source_url: table.source_url,
        snapshot_id: table.snapshot_id,
      }`);
  const none = await readTable("#none");
  assert.deepEqual(none.value, {
    columns: [],
    data_rows: 0,
    captured_rows: 0,
    truncated: false,
    coverage: "loaded_main_document",
    source_url: "https://fixture.test/none",
    snapshot_id: "snap_none0001",
  });
  const head = await readTable("#head");
  assert.equal((head.value as Fields).captured_rows, 1);
  assert.equal((head.value as Fields).data_rows, 0);
  assert.equal((head.value as Fields).truncated, false);
  assert.deepEqual((head.value as Fields).columns, ["status"]);
  assert.equal((head.value as Fields).coverage, "loaded_same_origin_frame");
  const cutHead = await readTable("#cuthead");
  assert.equal((cutHead.value as Fields).captured_rows, 1);
  assert.equal((cutHead.value as Fields).data_rows, 0);
  assert.equal((cutHead.value as Fields).truncated, true);
  assert.equal((cutHead.value as Fields).snapshot_id, "snap_cuthead1");
  assert.deepEqual(
    calls.map((call) => call.args),
    ["#none", "#head", "#cuthead"].map((selector) => ({ mode: "tables", selector })),
  );
});

test("$$eval keeps each container's fields together and reuses evaluate", async (t) => {
  const seen: string[] = [];
  function fixtureCard(name: string, href: string, status: string) {
    const nodes: Record<string, { textContent: string; getAttribute: (key: string) => string | null }> = {
      ".name": { textContent: name, getAttribute: () => null },
      a: { textContent: "", getAttribute: (key) => (key === "href" ? href : null) },
      ".status": { textContent: status, getAttribute: () => null },
    };
    return {
      querySelector(selector: string) {
        return nodes[selector] ?? null;
      },
    };
  }
  const cards = [
    fixtureCard(" Alpha ", "/a", "open"),
    fixtureCard("Beta", "/b", "closed"),
    fixtureCard("Gamma", "/g", "open"),
  ];
  const project = `(nodes, status) => nodes.map((node) => {
    const name = node.querySelector(".name");
    const link = node.querySelector("a");
    const state = node.querySelector(".status");
    return {
      text: name ? (name.textContent || "").trim() : "",
      href: link ? link.getAttribute("href") || "" : "",
      status: state ? (state.textContent || "").trim() : "",
    };
  }).filter((item) => item.status === status)`;
  const { run, calls } = session(t, (method, args) => {
    assert.equal(method, "evaluate");
    const document = {
      querySelectorAll(selector: string) {
        seen.push(selector);
        return selector === ".card" ? cards : [];
      },
    };
    return { value: runInNewContext(String(args.expression), { document }) };
  });
  const open = await run(`return await page.$$eval(".card", ${project}, "open")`);
  assert.deepEqual(open.value, [
    { text: "Alpha", href: "/a", status: "open" },
    { text: "Gamma", href: "/g", status: "open" },
  ]);
  assert.equal(calls[0]?.method, "evaluate");
  assert.equal(calls[0]?.args.frame_selector, undefined);
  assert.match(String(calls[0]?.args.expression), /Array\.from\(document\.querySelectorAll\("\.card"\)\)/);
  const closed = await run(`return await page.frameLocator("#shop").$$eval(".card", ${project}, "closed")`);
  assert.deepEqual(closed.value, [{ text: "Beta", href: "/b", status: "closed" }]);
  assert.equal(calls[1]?.args.frame_selector, "#shop");
  const quotedSelector = '.card[data-kind="fixture"]';
  const quoted = await run(
    `return await page.$$eval(${JSON.stringify(quotedSelector)}, (nodes) => nodes.length, null)`,
  );
  assert.equal(quoted.value, 0);
  assert.equal(seen.at(-1), quotedSelector);
  const missing = await run(
    `return await page.$$eval(".missing", (nodes, arg) => ({ count: nodes.length, arg: arg }), "keep")`,
  );
  assert.deepEqual(missing.value, { count: 0, arg: "keep" });
  const timed = await run(
    `return await page.$$eval(".missing", (nodes) => nodes.length, null, {timeout_ms: 50})`,
  );
  assert.equal(timed.value, 0);
  assert.equal(calls.at(-1)?.args.timeout_ms, 50);
  assert.ok(calls.every((call) => call.method === "evaluate"));
  const before = calls.length;
  await assert.rejects(run(`return await page.$$eval(".card", "nodes")`), /function/);
  await assert.rejects(run(`return await page.$$eval("", (nodes) => nodes.length)`), /CSS selector/);
  assert.equal(calls.length, before);
});

test("$eval passes the first match, count reads every match, and frame args stay in their fields", async (t) => {
  const seen: { kind: "first" | "all"; selector: string }[] = [];
  const rows = [{ textContent: "Alpha" }, { textContent: "Beta" }];
  const nodes: Record<string, { textContent: string }[]> = {
    ".blank": [{ textContent: "" }],
    ".row": rows,
    '.row[data-id="x"]': rows,
  };
  const document = {
    querySelector(selector: string) {
      seen.push({ kind: "first", selector });
      return nodes[selector]?.[0] ?? null;
    },
    querySelectorAll(selector: string) {
      seen.push({ kind: "all", selector });
      return nodes[selector] ?? [];
    },
  };
  const { run, calls } = session(t, async (method, args) => {
    const params = method === "api" ? (args.params as Fields) : args;
    const called = method === "api" ? args.method : method;
    if (called === "count" && typeof params.selector === "string") {
      seen.push({ kind: "all", selector: params.selector });
      if (params.selector === ".text") return { value: "0" };
      return { value: (nodes[params.selector] ?? []).length };
    }
    if ((method === "evaluate" || args.method === "evaluate") && typeof params.expression === "string")
      return { value: await Function("document", "return " + params.expression)(document) };
    return { executed: true };
  });
  const frameSelector = '#box[name="a"]';
  const rowSelector = '.row[data-id="x"]';

  // An empty element is a match. A miss is an error. Two matches stay ambiguous for actions.
  const blank = await run(`return await page.$eval(".blank", (el, arg) => ({ text: el.textContent, arg }))`);
  assert.deepEqual(blank.value, { text: "", arg: null });
  assert.equal(seen.at(-1)?.kind, "first");
  assert.equal(seen.at(-1)?.selector, ".blank");
  const first = await run(`return await page.$eval(".row", (el) => el.textContent)`);
  assert.equal(first.value, "Alpha");
  const asyncText = await run(`return await page.$eval(".row", async (el) => el.textContent)`);
  assert.equal(asyncText.value, "Alpha");
  assert.match(String(calls.at(-1)?.args.expression), /^\(async\(\)=>\{/);
  assert.match(String(calls.at(-1)?.args.expression), /return \{found:false\}/);
  assert.match(String(calls.at(-1)?.args.expression), /value:await /);
  const asyncFalse = await run(`return await page.$eval(".row", async () => false)`);
  assert.equal(asyncFalse.value, false);
  const asyncNull = await run(`return await page.$eval(".blank", async () => null)`);
  assert.equal(asyncNull.value, null);
  const counted = await run(`return await page.locator(".row").count()`);
  assert.equal(counted.value, 2);
  assert.equal(calls.at(-1)?.method, "api");
  assert.equal(calls.at(-1)?.args.method, "count");
  const countedParams = calls.at(-1)?.args.params as Fields;
  assert.equal(countedParams.selector, ".row");
  assert.equal(countedParams.expression, undefined);
  assert.equal(seen.at(-1)?.kind, "all");
  const tricky = '"); alert(1);//';
  const injected = await run(`return await page.locator(${JSON.stringify(tricky)}).count()`);
  assert.equal(injected.value, 0);
  assert.equal(calls.at(-1)?.method, "api");
  assert.equal(calls.at(-1)?.args.method, "count");
  const injectedParams = calls.at(-1)?.args.params as Fields;
  assert.equal(injectedParams.selector, tricky);
  assert.equal(injectedParams.expression, undefined);
  const missing = await run(`return await page.locator(".missing").count()`);
  assert.equal(missing.value, 0);
  const notANumber = await run(`return await page.locator(".text").count()`).catch((error: Error) => error);
  assert.match(String(notANumber), /did not return a number/);
  const emptyList = await run(`return await page.$$eval(".missing", (els) => els.length)`);
  assert.equal(emptyList.value, 0);
  assert.deepEqual(
    calls.map((call) => call.method),
    ["evaluate", "evaluate", "evaluate", "evaluate", "evaluate", "api", "api", "api", "api", "evaluate"],
  );
  for (const call of calls.slice(5, 9)) {
    assert.equal(call.method, "api");
    assert.equal(call.args.method, "count");
    assert.equal(typeof (call.args.params as Fields).selector, "string");
  }
  assert.ok(calls.every((call) => call.args.frame_selector === undefined));

  const mainFrame = await run(
    `return await page.frameLocator(${JSON.stringify(frameSelector)}).locator(${JSON.stringify(rowSelector)}).count()`,
  );
  assert.equal(mainFrame.value, 2);
  const mainFrameCall = calls.at(-1);
  assert.equal(mainFrameCall?.method, "api");
  assert.equal(mainFrameCall?.args.method, "count");
  assert.equal(mainFrameCall?.args.page_id, undefined);
  const mainFrameParams = mainFrameCall?.args.params as Fields;
  assert.equal(mainFrameParams.selector, rowSelector);
  assert.equal(mainFrameParams.frame_selector, frameSelector);
  assert.equal(mainFrameParams.expression, undefined);

  const framed = await run(
    `return await page.frameLocator(${JSON.stringify(frameSelector)}).$eval(${JSON.stringify(rowSelector)}, (el, arg) => ({ text: el.textContent, label: arg.label }), { label: "say \\"hi\\"" }, { timeout_ms: 40 })`,
  );
  assert.deepEqual(framed.value, { text: "Alpha", label: 'say "hi"' });
  const frameCall = calls.at(-1);
  assert.equal(frameCall?.method, "evaluate");
  assert.equal(frameCall?.args.frame_selector, frameSelector);
  assert.equal(frameCall?.args.timeout_ms, 40);
  assert.deepEqual(seen.at(-1), { kind: "first", selector: rowSelector });
  const frameExpression = String(frameCall?.args.expression);
  assert.match(frameExpression, /document\.querySelector\(/);
  assert.doesNotMatch(frameExpression, /frame_selector/);
  assert.match(frameExpression, /element===null/);
  assert.match(frameExpression, /^\(async\(\)=>\{/);
  assert.match(frameExpression, /value:await /);

  const child = await run(`const pop = browser.page("pop")
    const frame = pop.frameLocator(${JSON.stringify(frameSelector)})
    return {
      count: await frame.locator(${JSON.stringify(rowSelector)}).count(),
      blank: await frame.$eval(".blank", (el, arg) => ({ text: el.textContent, n: arg.n }), { n: 0 }),
    }`);
  assert.deepEqual(child.value, { count: 2, blank: { text: "", n: 0 } });
  const childCalls = calls.slice(-2);
  assert.deepEqual(
    childCalls.map((call) => [call.method, call.args.method, call.args.page_id]),
    [
      ["api", "count", "pop"],
      ["api", "evaluate", "pop"],
    ],
  );
  const countParams = childCalls[0]?.args.params as Fields;
  const blankParams = childCalls[1]?.args.params as Fields;
  assert.equal(countParams.frame_selector, frameSelector);
  assert.equal(countParams.selector, rowSelector);
  assert.equal(countParams.expression, undefined);
  assert.equal(blankParams.frame_selector, frameSelector);
  assert.match(String(blankParams.expression), /document\.querySelector\("\.blank"\)/);
  assert.doesNotMatch(String(blankParams.expression), /frame_selector/);
  assert.deepEqual(seen.at(-1), { kind: "first", selector: ".blank" });

  await run(`await page.frameLocator(${JSON.stringify(frameSelector)}).locator(".row").click()`);
  assert.deepEqual(calls.at(-1), {
    method: "locate_act",
    args: {
      selector: ".row",
      action: { type: "click" },
      frame_selector: frameSelector,
    },
  });

  const before = calls.length;
  await assert.rejects(run(`return await page.$eval("", (el) => el.textContent)`), /CSS selector/);
  await assert.rejects(run(`return await page.$eval(".row", "el")`), /function/);
  assert.equal(calls.length, before);
  await assert.rejects(
    run(`return await page.$eval(".missing", () => { throw new Error("fn called"); })`),
    (error: Error) => {
      assert.match(error.message, /No element matches selector \.missing/);
      assert.doesNotMatch(error.message, /fn called/);
      return true;
    },
  );
  assert.equal(calls.length, before + 1);
  assert.match(String(calls.at(-1)?.args.expression), /querySelector\("\.missing"\)/);
  assert.doesNotMatch(String(calls.at(-1)?.args.expression), /querySelectorAll/);
});

test("page.url and page.title await info, and body text stays on read", async (t) => {
  const { run, calls } = session(t, (method, args) => {
    if (method === "read") return { text: "Fixture body" };
    if (method === "api" && args.method === "info") {
      const child = args.page_id === "bill";
      return {
        url: child ? "https://fixture.test/bill" : "https://fixture.test/orders",
        title: child ? "Bill" : "Orders",
      };
    }
    return {};
  });
  const main = await run(
    `return { url: await page.url(), title: await page.title(), text: (await page.read()).text }`,
  );
  assert.deepEqual(main.value, {
    url: "https://fixture.test/orders",
    title: "Orders",
    text: "Fixture body",
  });
  const bill = await run(`const bill = browser.page("bill"); return [await bill.url(), await bill.title()]`);
  assert.deepEqual(bill.value, ["https://fixture.test/bill", "Bill"]);
  assert.deepEqual(
    calls.map((call) => (call.method === "api" ? call.args.method : call.method)),
    ["info", "info", "read", "info", "info"],
  );
  assert.equal(calls[0]?.args.page_id, undefined);
  assert.equal(calls[3]?.args.page_id, "bill");
  assert.equal(calls[4]?.args.page_id, "bill");
});

test("help names awaited url, title, body text, and $$eval", async (t) => {
  const { run, calls } = session(t, () => {
    assert.fail("help text does not call the browser");
  });
  const pageHelp = String((await run('return help("page")')).value);
  assert.match(pageHelp, /await page\.url\(\)/);
  assert.match(pageHelp, /await page\.title\(\)/);
  assert.match(pageHelp, /\(await page\.read\(\)\)\.text/);
  const many = String((await run('return help("page.$$eval")')).value);
  assert.match(many, /querySelectorAll/);
  const one = String((await run('return help("page.$eval")')).value);
  assert.match(one, /document\.querySelector\(/);
  assert.match(one, /No element matches selector/);
  assert.match(one, /first/);
  const locatorHelp = String((await run('return help("page.locator")')).value);
  assert.match(locatorHelp, /count\(\)/);
  assert.match(locatorHelp, /including 0/);
  assert.match(locatorHelp, /invalid_selector/);
  assert.match(locatorHelp, /does not extend the lifetime of references/);
  assert.doesNotMatch(locatorHelp, /already expired/);
  assert.match(locatorHelp, /observation/);
  const evaluateHelp = String((await run('return help("page.evaluate")')).value);
  assert.match(evaluateHelp, /Page replies allow 512 KiB of UTF-8 JSON\./);
  assert.match(evaluateHelp, /drop observation references/);
  assert.match(evaluateHelp, /page\.locator\(css\)\.count\(\)/);
  const intro = String((await run("return help()")).value);
  assert.match(intro, /page\.info\(\)/);
  assert.doesNotMatch(intro, /\.card/);
  const sdkHelp = String((await run('return help("sdk")')).value);
  assert.match(sdkHelp, /captured_rows/);
  assert.match(sdkHelp, /truncated/);
  assert.doesNotMatch(sdkHelp, /\bcomplete\b/);
  const sleepHelp = String((await run('return help("page.sleep")')).value);
  assert.match(sleepHelp, /page\.wait/);
  const keptHelp = String((await run('return help("sdk.keep")')).value);
  assert.match(keptHelp, /within the 512 KiB UTF-8 JSON transfer limit\./);
  assert.match(keptHelp, /globalThis/);
  assert.match(keptHelp, /400000/);
  assert.doesNotMatch(keptHelp, /\bcomplete\b/);
  assert.match(browserExecDescription, /^help\(\) lists calls\. Example: help\("page\.read"\)/);
  assert.doesNotMatch(browserExecDescription, /return help\(/);
  assert.equal(calls.length, 0);
});

test("help matches implemented methods and names unknown ones", async (t) => {
  const { run, calls } = session(t, () => {
    assert.fail("help text does not call the browser");
  });
  const found = await run(`
    function names(object) {
      return Object.getOwnPropertyNames(object).filter((key) => typeof object[key] === "function");
    }
    const paths = ["display", "help"];
    for (const name of names(browser)) paths.push("browser." + name);
    for (const name of names(page)) paths.push("page." + name);
    for (const name of names(page.cdp)) paths.push("page.cdp." + name);
    for (const name of names(page.network)) paths.push("page.network." + name);
    for (const name of names(page.mouse)) paths.push("page.mouse." + name);
    for (const name of names(page.keyboard)) paths.push("page.keyboard." + name);
    for (const name of names(page.locator("a"))) paths.push("page.locator." + name);
    for (const name of names(page.locator({role:"button", name:"OK"}))) paths.push("page.locator." + name);
    for (const name of names(page.frameLocator("iframe"))) paths.push("page.frameLocator." + name);
    for (const name of names(page.frameLocator("iframe").locator("a"))) paths.push("page.frameLocator.locator." + name);
    for (const name of names(sdk)) paths.push("sdk." + name);
    for (const name of names(sdk.keep([{n:1}]))) if (name !== "toJSON") paths.push("sdk.keep." + name);
    const failures = [];
    for (const path of paths) {
      const text = String(help(path));
      if (/\\bunknown\\b/i.test(text)) failures.push(path + " unknown");
      if (/no manual entry/.test(text)) failures.push(path + " undocumented");
      if (!text.includes("(")) failures.push(path + " no-signature");
    }
    return {
      failures,
      paths: paths.length,
      dollar: help("page.$"),
      typo: help("page.evaulate"),
      nested: help("page.locator.clik"),
      top: help("click"),
      click: help("page.locator.click"),
      frame: help("page.frameLocator.$eval"),
      command: help("page.cdp.Page.getLayoutMetrics"),
      option: help("page.read.text"),
      hold: help("page.locator.click.hold_ms"),
      property: help("page.id"),
      undocumented: help("sdk.keep.toJSON"),
      missing: help("page.notARealMethod"),
      shot: help("page.frameLocator.locator.screenshot"),
      constructor: help("constructor"),
      proto: help("__proto__"),
      nestedProto: help("page.__proto__"),
      nestedConstructor: help("sdk.keep.constructor"),
      lookup: { type: typeof page.$, dollar: "$" in page, locator: "locator" in page },
    };
  `);
  const value = found.value as {
    failures: string[];
    paths: number;
    dollar: string;
    typo: string;
    nested: string;
    top: string;
    click: string;
    frame: string;
    command: string;
    option: string;
    hold: string;
    property: string;
    undocumented: string;
    missing: string;
    shot: string;
    constructor: string;
    proto: string;
    nestedProto: string;
    nestedConstructor: string;
    lookup: { type: string; dollar: boolean; locator: boolean };
  };
  assert.deepEqual(value.failures, []);
  assert.ok(value.paths > 40);
  assert.match(value.dollar, /unknown/);
  assert.match(value.dollar, /page\.\$eval/);
  assert.match(value.dollar, /page\.locator/);
  assert.match(value.typo, /unknown/);
  assert.match(value.typo, /page\.evaluate/);
  assert.match(value.nested, /unknown/);
  assert.match(value.nested, /page\.locator\.click/);
  assert.match(value.top, /unknown/);
  assert.match(value.top, /page\.locator\.click/);
  assert.match(value.click, /hold_ms/);
  assert.doesNotMatch(value.click, /\bunknown\b/);
  assert.match(value.frame, /frameLocator/);
  assert.doesNotMatch(value.frame, /\bunknown\b/);
  assert.match(value.command, /Page\.getLayoutMetrics/);
  assert.doesNotMatch(value.command, /\bunknown\b/);
  assert.match(value.option, /unknown/);
  assert.match(value.option, /help\("page\.read"\)/);
  assert.match(value.hold, /unknown/);
  assert.match(value.hold, /help\("page\.locator\.click"\)/);
  assert.match(value.property, /real property/);
  assert.doesNotMatch(value.property, /\bunknown\b/);
  assert.match(value.undocumented, /real method/);
  assert.match(value.undocumented, /no manual entry/);
  assert.doesNotMatch(value.undocumented, /\bunknown\b/);
  assert.match(value.missing, /unknown/);
  assert.match(value.shot, /unknown/);
  assert.match(value.shot, /page\.locator\.screenshot/);
  for (const text of [value.constructor, value.proto, value.nestedProto, value.nestedConstructor]) {
    assert.match(text, /unknown/);
    assert.doesNotMatch(text, /\[native code\]|\[object Object\]/);
    assert.doesNotMatch(text, /return help\(/);
  }
  assert.match(value.missing, /help\(/);
  assert.doesNotMatch(value.typo, /return help\(/);
  assert.deepEqual(value.lookup, { type: "undefined", dollar: false, locator: true });
  await assert.rejects(run("return page.$('.title')"), (error: Error) => {
    assert.match(error.message, /^not a function/);
    assert.match(error.message, /Look up with help\(\)/);
    assert.doesNotMatch(error.message, /return help\(/);
    return true;
  });
  assert.equal(calls.length, 0);
});

test("sdk.keep copies original rows for a later call", async (t) => {
  const cell = (text: string, row_span = 1, col_span = 1) => ({ text, row_span, col_span });
  const table = {
    snapshot_id: "snap_keep0001",
    coverage: "loaded_main_document",
    source_url: "https://fixture.test/orders",
    truncated: false,
    next_offset: null,
    rows: [
      { table: 0, cells: [cell("name"), cell("status")] },
      { table: 0, cells: [cell("Ada"), cell("open")] },
      { table: 0, cells: [cell("Bea"), cell("closed")] },
    ],
  };
  const { run, calls } = session(t, (method, args) => {
    if (method === "read") return table;
    assert.equal(method, "evaluate");
    const document = {
      querySelectorAll: () => [{ textContent: " Alpha " }, { textContent: "Beta" }],
    };
    return { value: runInNewContext(String(args.expression), { document, Array }) };
  });
  const saved = await run(`
    const table = await sdk.extractTable(page, {selector:"#orders"});
    const listed = await page.$$eval(".row", (els) => els.map((el) => (el.textContent || "").trim()));
    const fromPage = await page.evaluate(() => ["one", "two"]);
    globalThis.orders = sdk.keep(table.rows, {source: table.source_url, scope: "#orders"});
    globalThis.listed = sdk.keep(listed, {scope: ".row"});
    globalThis.pageRows = sdk.keep(fromPage);
    table.rows.sort((a, b) => (a.name < b.name ? 1 : -1));
    table.rows[0].status = "changed";
    const projected = table.rows.map((row) => row.name);
    const names = Object.getOwnPropertyNames(globalThis);
    sdk.keep([{temp: true}]);
    return {
      projected,
      summary: JSON.parse(JSON.stringify(orders)),
      sameNames: Object.getOwnPropertyNames(globalThis).join() === names.join(),
      listed: listed.slice().sort(),
    };
  `);
  const summary = (saved.value as { summary: Record<string, unknown> }).summary;
  assert.equal(summary.count, 2);
  assert.equal(summary.source, "https://fixture.test/orders");
  assert.equal(summary.scope, "#orders");
  assert.equal("complete" in summary, false);
  assert.deepEqual((saved.value as { projected: string[] }).projected.sort(), ["Ada", "Bea"]);
  assert.equal((saved.value as { sameNames: boolean }).sameNames, true);
  const again = await run(`
    const row = orders.at(0);
    row.value.status = "mutated";
    return {
      original: orders.at(0),
      second: orders.pick([1, 0]).rows,
      list: listed.at(0),
      pageRow: pageRows.slice(1, 2),
      bare: JSON.parse(JSON.stringify(pageRows)),
    };
  `);
  assert.equal(again.steps_completed, 0);
  assert.deepEqual((again.value as { original: unknown }).original, {
    index: 0,
    value: { name: "Ada", status: "open" },
  });
  const picked = (again.value as { second: { index: number; value: { name: string } }[] }).second;
  assert.deepEqual(
    picked.map((item) => [item.index, item.value.name]),
    [
      [1, "Bea"],
      [0, "Ada"],
    ],
  );
  assert.deepEqual((again.value as { list: unknown }).list, { index: 0, value: "Alpha" });
  assert.deepEqual((again.value as { pageRow: { rows: unknown[] } }).pageRow.rows, [
    { index: 1, value: "two" },
  ]);
  const bare = (again.value as { bare: Record<string, unknown> }).bare;
  assert.equal("source" in bare, false);
  assert.equal("scope" in bare, false);
  assert.equal("complete" in bare, false);
  const limited = await run(`
    const rows = [];
    for (let index = 0; index < 25; index++) rows.push({n: index});
    const window = sdk.keep(rows).slice(0, 25);
    const text = "x".repeat(2500);
    globalThis.wideRows = sdk.keep([text]);
    return { window, wide: JSON.parse(JSON.stringify(wideRows)), full: wideRows.at(0).value.length };
  `);
  const window = (
    limited.value as { window: { rows: { index: number }[]; query_limited: boolean; count: number } }
  ).window;
  assert.equal(window.count, 25);
  assert.equal(window.query_limited, true);
  assert.equal(window.rows.length, 20);
  assert.equal(window.rows[19]?.index, 19);
  const wide = (limited.value as { wide: { sample_omitted?: boolean; sample: unknown[] }; full: number })
    .wide;
  assert.equal(wide.sample_omitted, true);
  assert.deepEqual(wide.sample, []);
  assert.equal((limited.value as { full: number }).full, 2500);
  await assert.rejects(run("return sdk.keep({rows:[]})"), /array/);
  await assert.rejects(run("return sdk.keep([undefined])"), /JSON values only/);
  await assert.rejects(run("return sdk.keep([1]).at(1)"), /stored rows/);
  await assert.rejects(run('return sdk.keep(["a".repeat(400001)])'), /400000/);
  assert.ok(calls.length >= 3);
});

test("sdk.keep round-trips an own __proto__ key from JSON", async (t) => {
  const { run } = session(t, () => {
    throw new Error("unexpected rpc");
  });
  const saved = await run(`
    const row = JSON.parse('{"__proto__":{"admin":true},"n":1}');
    globalThis.kept = sdk.keep([row]);
    row.n = 9;
    const captured = kept.at(0).value;
    const read = kept.at(0).value;
    return {
      capturedOwn: Object.prototype.hasOwnProperty.call(captured, "__proto__"),
      capturedProto: Object.getPrototypeOf(captured) === Object.prototype,
      capturedAdmin: Object.prototype.hasOwnProperty.call(captured, "admin"),
      capturedValue: captured["__proto__"],
      readOwn: Object.prototype.hasOwnProperty.call(read, "__proto__"),
      readProto: Object.getPrototypeOf(read) === Object.prototype,
      readValue: read["__proto__"],
      n: read.n,
    };
  `);
  assert.equal(saved.steps_completed, 0);
  assert.deepEqual(saved.value, {
    capturedOwn: true,
    capturedProto: true,
    capturedAdmin: false,
    capturedValue: { admin: true },
    readOwn: true,
    readProto: true,
    readValue: { admin: true },
    n: 1,
  });
});
