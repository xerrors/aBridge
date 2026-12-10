import assert from "node:assert/strict";
import test from "node:test";
import { BrowserRuntime, BrowserRuntimeError, BrowserStepError } from "../src/browser-runtime.js";

const signal = () => new AbortController().signal;

test("browser code batches locator operations and keeps explicit state between runs", async () => {
  const runtime = new BrowserRuntime();
  const calls: { method: string; args: Record<string, unknown> }[] = [];
  const call = async (method: string, args: Record<string, unknown>) => {
    calls.push({ method, args });
    return method === "evaluate" ? { value: ["A", "B"] } : { executed: true };
  };
  const first = await runtime.run(
    "task",
    `state.rows = await page.evaluate(() => ['A','B']);
     state.done = [];
     for (const row of state.rows) {
       await page.locator('#name').fill(row);
       await page.locator('#save').click();
       await page.locator('#saved').waitFor({state:'visible'});
       state.done.push(row);
     }
     console.log('finished', state.done.length);
     return state.done;`,
    call,
    signal(),
  );
  assert.deepEqual(first, { value: ["A", "B"], output: ["finished 2"], steps_completed: 7 });
  assert.equal(calls[0]!.args.timeout_ms, undefined);
  assert.equal(calls[1]!.method, "locate_act");
  assert.deepEqual(calls[1]!.args, { selector: "#name", action: { type: "fill", text: "A" } });
  assert.deepEqual((await runtime.run("task", "return state.done;", call, signal())).value, ["A", "B"]);
  assert.equal((await runtime.run("other", "return state.done;", call, signal())).value, null);
  runtime.close("task");
  assert.equal((await runtime.run("task", "return state.done;", call, signal())).value, null);
  runtime.closeAll();
});

test("frame locator click returns its verification receipt in one step", async () => {
  const runtime = new BrowserRuntime();
  const verify = { selector: "#status", text: "Saved" };
  const result = await runtime.run(
    "task",
    `return await page.frameLocator("#editor").locator("button").click({verify: ${JSON.stringify(verify)}})`,
    async (method, args) => {
      assert.equal(method, "locate_act");
      assert.deepEqual(args, {
        frame_selector: "#editor",
        selector: "button",
        action: { type: "click" },
        verify: { ...verify, frame_selector: "#editor" },
      });
      return { input_dispatched: true, verification: { matched: false } };
    },
    signal(),
  );
  assert.deepEqual(result.value, { input_dispatched: true, verification: { matched: false } });
  assert.equal(result.steps_completed, 1);
  runtime.closeAll();
});

test("locator actions carry verification options and only CSS locators expose CSS reads", async () => {
  const runtime = new BrowserRuntime();
  const verify = { selector: "#summary", text: "Saved", frame_selector: "#preview" };
  const result = await runtime.run(
    "task",
    `
    const loc = page.frameLocator("#editor").locator({role:"textbox",name:"Title"});
    const options = {verify:${JSON.stringify(verify)}};
    await loc.fill("New title",options);
    await loc.press("Enter",options);
    await loc.select("a",options);
    await loc.hover(options);
    await loc.scroll(20,0,options);
    return [typeof loc.read, typeof loc.waitFor, typeof page.locator("#field").read];`,
    async (method, args) => {
      assert.equal(method, "locate_act");
      assert.deepEqual(args.verify, verify);
      assert.equal(args.frame_selector, "#editor");
      return { executed: true, verification: { matched: true } };
    },
    signal(),
  );
  assert.equal(result.steps_completed, 5);
  assert.deepEqual(result.value, ["undefined", "undefined", "function"]);
  runtime.closeAll();
});

test("browser code sees only its own session globals and cannot access Node or the host network", async () => {
  const runtime = new BrowserRuntime();
  const call = async () => ({});
  const result = await runtime.run(
    "task",
    `globalThis.secret = 42;
     return [typeof process,typeof require,typeof fetch,typeof WebSocket];`,
    call,
    signal(),
  );
  assert.deepEqual(result.value, ["undefined", "undefined", "undefined", "undefined"]);
  assert.equal((await runtime.run("task", "return secret;", call, signal())).value, 42);
  assert.equal((await runtime.run("other", "return typeof secret;", call, signal())).value, "undefined");
  await assert.rejects(runtime.run("task", "return await import('node:fs');", call, signal()), /module/i);
  runtime.closeAll();
});

test("failures return completed-step progress and do not execute subsequent queued actions", async () => {
  const runtime = new BrowserRuntime();
  let calls = 0;
  await assert.rejects(
    runtime.run(
      "task",
      `state.done = 0;
       await page.locator('#one').click(); state.done++;
       try { await page.locator('#two').click(); } catch {}
       await page.locator('#three').click();`,
      async () => {
        if (++calls === 2) throw new Error("outcome unknown");
        return { executed: true };
      },
      signal(),
    ),
    (error: unknown) => {
      assert.ok(error instanceof BrowserRuntimeError);
      assert.equal(error.result.steps_completed, 1);
      assert.match(error.message, /outcome unknown/);
      return true;
    },
  );
  assert.equal(calls, 2);
  runtime.closeAll();
});

test("cancellation releases a run even when its browser RPC has not replied", async () => {
  const runtime = new BrowserRuntime();
  const controller = new AbortController();
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let reply!: (value: unknown) => void;
  const task = runtime.run(
    "task",
    "await page.goto('https://example.com');",
    async () => {
      entered();
      return new Promise((resolve) => {
        reply = resolve;
      });
    },
    controller.signal,
  );
  await started;
  controller.abort();
  await assert.rejects(task, (error: unknown) => {
    assert.ok(error instanceof BrowserRuntimeError);
    assert.equal(error.code, "operation_cancelled");
    assert.equal(error.status, "outcome_unknown");
    assert.equal(error.result.steps_completed, 0);
    return true;
  });
  reply({ executed: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await runtime.run("task", "return 3;", async () => ({}), signal())).value, 3);
});

test("unawaited browser actions do not begin after returning and CPU loops are interrupted", async () => {
  const runtime = new BrowserRuntime();
  let calls = 0;
  await assert.rejects(
    runtime.run(
      "task",
      "page.locator('#save').click(); return 2;",
      async () => {
        calls++;
      },
      signal(),
    ),
    /Await every browser operation/,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls, 0);
  const before = Date.now();
  await assert.rejects(
    runtime.run("task", "while(true){}", async () => ({}), signal()),
    /interrupted/,
  );
  assert.ok(Date.now() - before < 2000);
  assert.equal((await runtime.run("task", "return 4;", async () => ({}), signal())).value, 4);
});

test("script errors retain unawaited in-flight step IDs without replacing the original error", async () => {
  const step = {
    operation_id: "unawaited-step-1",
    method: "open",
    status: "outcome_unknown" as const,
    error: { code: "step_receipt_unconfirmed", message: "Step receipt is still pending" },
  };
  for (const [ending, message] of [
    ['throw Error("original script error");', "original script error"],
    ["return 2;", "Await every browser operation before returning"],
  ]) {
    const runtime = new BrowserRuntime();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    let calls = 0;
    let reply: ((value: unknown) => void) | undefined;
    try {
      await assert.rejects(
        runtime.run(
          "task",
          `page.goto('https://example.com'); page.observe();
           for (let i = 0; i < 300; i++) await Promise.resolve(); ${ending}`,
          async () => {
            calls++;
            return new Promise((resolve) => {
              reply = resolve;
            });
          },
          controller.signal,
          () => step,
        ),
        (error: unknown) => {
          assert.ok(error instanceof BrowserRuntimeError);
          assert.equal(calls, 1, "The first step must already be dispatched");
          assert.equal(error.code, "browser_code_failed");
          assert.equal(error.message, message);
          assert.equal(error.status, "outcome_unknown");
          assert.equal(error.result.steps_completed, 0);
          assert.deepEqual(error.result.failed_step, step);
          return true;
        },
      );
      reply?.({ executed: true });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(calls, 1, "Queued steps must not run after the script ends");
      assert.equal((await runtime.run("task", "return 3;", async () => ({}), signal())).value, 3);
    } finally {
      clearTimeout(timer);
      reply?.({ executed: true });
      runtime.closeAll();
    }
  }
});

test("session concurrency is refused and log output stays bounded", async () => {
  const runtime = new BrowserRuntime();
  const controller = new AbortController();
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const task = runtime.run(
    "task",
    "await page.read();",
    async () => {
      entered();
      return new Promise(() => {});
    },
    controller.signal,
  );
  await started;
  await assert.rejects(
    runtime.run("task", "return 1;", async () => ({}), signal()),
    /already running/,
  );
  assert.throws(() => runtime.reset("task"), /already running/);
  runtime.close("task");
  await assert.rejects(task, /cancelled/);
  assert.equal(runtime.has("task"), false);
  const result = await runtime.run(
    "task",
    `for(let i=0;i<1000;i++) console.log('x'.repeat(1000));`,
    async () => ({}),
    signal(),
  );
  assert.ok(JSON.stringify(result.output).length < 13000);
  assert.equal(result.output_truncated, true);
  runtime.closeAll();
});

test("large return values are explicitly truncated while persistent state remains available", async () => {
  const runtime = new BrowserRuntime();
  const call = async () => ({});
  const result = await runtime.run(
    "task",
    "state.text='x'.repeat(30000); return state.text;",
    call,
    signal(),
  );
  assert.equal(result.value, null);
  assert.equal(result.value_truncated, true);
  assert.equal(String(result.value_preview).length, 24000);
  assert.equal((await runtime.run("task", "return state.text.length;", call, signal())).value, 30000);
  runtime.closeAll();
});

test("frame locators scope every action, wait and read to the selected iframe", async () => {
  const runtime = new BrowserRuntime();
  const calls: { method: string; args: Record<string, unknown> }[] = [];
  const result = await runtime.run(
    "task",
    `const frame = page.frameLocator('#editor');
     await frame.locator('#name').fill('Example');
     await frame.locator('#name').waitFor({state:'value',value:'Example'});
     await frame.read({mode:'tables'});
     return await frame.evaluate(() => document.title, null, {timeout_ms: 15000});`,
    async (method, args) => {
      calls.push({ method, args });
      return { value: "Frame" };
    },
    signal(),
  );
  assert.equal(result.value, "Frame");
  assert.equal(calls.length, 4);
  for (const entry of calls) assert.equal(entry.args.frame_selector, "#editor");
  assert.equal(calls[3]!.args.timeout_ms, 15000);
  runtime.closeAll();
});

test("explicit sleep preserves browser step counts and is cancellable", async () => {
  const runtime = new BrowserRuntime();
  const calls: string[] = [];
  const call = async (method: string) => {
    calls.push(method);
    return { value: true };
  };
  const result = await runtime.run(
    "sleep",
    `await page.locator('#like').click({hold_ms:40}); await page.sleep(10); return await page.evaluate(() => true);`,
    call,
    signal(),
  );
  assert.equal(result.steps_completed, 2);
  assert.deepEqual(calls, ["locate_act", "evaluate"]);
  for (const value of ["-1", "10001", "1.5", '"10"']) {
    await assert.rejects(runtime.run("invalid", `await page.sleep(${value});`, call, signal()), /sleep/);
  }
  const controller = new AbortController();
  const pending = runtime.run(
    "cancel-sleep",
    'await page.sleep(10000); await page.locator("#never").click();',
    call,
    controller.signal,
  );
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(pending, /cancel/i);
  assert.equal(calls.length, 2);
  runtime.closeAll();
});

test("browser script preserves the failed step receipt and classifies partial execution", async () => {
  const receipt = {
    operation_id: "script-step-2",
    method: "locate_act",
    status: "refused" as const,
    error: { code: "target_not_unique", message: "Multiple targets" },
  };
  for (const completed of [0, 1]) {
    const runtime = new BrowserRuntime();
    let calls = 0;
    await assert.rejects(
      runtime.run(
        "task",
        `${completed ? "await page.observe();" : ""} await page.locator('#save').click();`,
        async () => {
          if (calls++ < completed) return { observed: true };
          throw new BrowserStepError(receipt);
        },
        signal(),
      ),
      (error: unknown) => {
        assert.ok(error instanceof BrowserRuntimeError);
        assert.equal(error.status, completed ? "failed" : "refused");
        assert.equal(error.result.steps_completed, completed);
        assert.deepEqual(error.result.failed_step, receipt);
        return true;
      },
    );
    runtime.closeAll();
  }
  const runtime = new BrowserRuntime();
  const unknown = {
    ...receipt,
    status: "outcome_unknown" as const,
    error: { code: "outcome_unknown", message: "Connection lost" },
  };
  await assert.rejects(
    runtime.run(
      "task",
      "await page.locator('#save').click();",
      async () => {
        throw new BrowserStepError(unknown);
      },
      signal(),
    ),
    (error: unknown) => {
      assert.ok(error instanceof BrowserRuntimeError);
      assert.equal(error.status, "outcome_unknown");
      assert.equal(error.result.steps_completed, 0);
      assert.deepEqual(error.result.failed_step, unknown);
      return true;
    },
  );
  runtime.closeAll();
});

test("saved closures retain state but use the next invocation's RPC and console", async (t) => {
  const runtime = new BrowserRuntime();
  t.after(() => runtime.closeAll());
  const initial = async () => ({ value: "first" });
  assert.equal(runtime.reset("s"), false);
  const first = await runtime.run(
    "s",
    `
    const local = 7;
    const saved = state;
    globalThis.read = async () => {
      console.log("reading",local);
      return [await page.evaluate(() => document.title),saved === state,saved.n];
    };
    state.n = 1;
    return await read();`,
    initial,
    signal(),
  );
  assert.deepEqual(first, { value: ["first", true, 1], steps_completed: 1, output: ["reading 7"] });
  assert.equal(runtime.has("s"), true);
  const second = await runtime.run(
    "s",
    `
    const local = 12;
    state.n = local;
    return await read();`,
    async () => ({ value: "second" }),
    signal(),
  );
  assert.deepEqual(second, { value: ["second", true, 12], steps_completed: 1, output: ["reading 7"] });
  await assert.rejects(runtime.run("s", 'state.n++; throw Error("ordinary")', initial, signal()), /ordinary/);
  assert.deepEqual((await runtime.run("s", "return [typeof local,state.n];", initial, signal())).value, [
    "undefined",
    13,
  ]);
  assert.equal(runtime.reset("s"), true);
  assert.equal(runtime.has("s"), false);
  assert.deepEqual(await runtime.run("s", "return [typeof read,state];", initial, signal()), {
    value: ["undefined", {}],
    output: [],
    steps_completed: 0,
  });
});

test("known step errors can be handled without poisoning later returns and failures", async (t) => {
  const runtime = new BrowserRuntime();
  t.after(() => runtime.closeAll());
  const receipt = {
    operation_id: "op_wait",
    method: "wait",
    status: "failed" as const,
    error: { code: "wait_timeout", message: "Not visible" },
  };
  const call = async (method: string) => {
    if (method === "wait") throw new BrowserStepError(receipt);
    return { text: "Page 1" };
  };
  const probe = `try { await page.wait({selector:"#missing"}); }
    catch (e) { console.log(e.code,e.status,e.operation_id,e.method); }`;
  const result = await runtime.run("s", probe + "return await page.read();", call, signal());
  assert.deepEqual(result, {
    value: { text: "Page 1" },
    steps_completed: 1,
    output: ["wait_timeout failed op_wait wait"],
  });
  await assert.rejects(
    runtime.run("s", probe + 'throw Error("different");', call, signal()),
    (e: unknown) => {
      assert.ok(e instanceof BrowserRuntimeError);
      assert.equal(e.message, "different");
      assert.equal(e.result.failed_step, undefined);
      return true;
    },
  );
});

test("unknown delivery, cancellation and lost authorization stop even a catch-and-retry script", async (t) => {
  const runtime = new BrowserRuntime();
  t.after(() => runtime.closeAll());
  for (const [status, code] of [
    ["outcome_unknown", "evaluation_timeout"],
    ["cancelled", "operation_cancelled"],
    ["refused", "unauthorized"],
  ] as const) {
    let calls = 0;
    const receipt = {
      operation_id: "op_write",
      method: "locate_act",
      status,
      error: { code, message: "Stopped" },
    };
    await assert.rejects(
      runtime.run(
        "s",
        `
      try { await page.locator("#save").click(); }
      catch { await page.locator("#retry").click(); }`,
        async () => {
          calls++;
          throw new BrowserStepError(receipt);
        },
        signal(),
      ),
      (e: unknown) => {
        assert.ok(e instanceof BrowserRuntimeError);
        assert.equal(e.status, status);
        assert.deepEqual(e.result.failed_step, receipt);
        return true;
      },
    );
    assert.equal(calls, 1);
  }
});

test("late replies cannot resume cancelled code in a new context", async (t) => {
  const runtime = new BrowserRuntime();
  t.after(() => runtime.closeAll());
  const ctl = new AbortController();
  const entered = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<unknown>();
  const first = runtime.run(
    "s",
    `state.step=1; await page.read(); state.step++; await page.locator("#late").click();`,
    async () => {
      entered.resolve();
      return reply.promise;
    },
    ctl.signal,
  );
  await entered.promise;
  ctl.abort();
  await assert.rejects(first, (error: unknown) => {
    assert.ok(error instanceof BrowserRuntimeError);
    assert.equal(error.result.runtime_reset, true);
    return true;
  });
  assert.equal(runtime.has("s"), false);
  let calls = 0;
  const next = runtime.run(
    "s",
    "await page.sleep(5); return state.step;",
    async () => {
      calls++;
      return {};
    },
    signal(),
  );
  reply.resolve({ text: "old" });
  assert.equal((await next).value, null);
  assert.equal(calls, 0);
});

test("a full-size screenshot stays out of QuickJS and only display emits image data", async (t) => {
  const runtime = new BrowserRuntime();
  t.after(() => runtime.closeAll());
  const image = { image_base64: Buffer.alloc(4 * 1024 * 1024).toString("base64"), mime_type: "image/png" };
  const call = async () => image;
  const result = await runtime.run(
    "s",
    "globalThis.shot = await page.screenshot(); display(shot); return shot;",
    call,
    signal(),
  );
  assert.deepEqual(result.images, [image]);
  assert.ok(JSON.stringify(result.value).length < 200);
  await assert.rejects(runtime.run("s", "display(shot);", call, signal()), /screenshot/);
  assert.equal((await runtime.run("s", "return 10;", call, signal())).images, undefined);
});

test("interrupted code and unfinished microtasks cannot lend work to another invocation", async (t) => {
  const runtime = new BrowserRuntime();
  t.after(() => runtime.closeAll());
  const ctl = new AbortController();
  let dispatched = 0;
  const call = async () => {
    dispatched++;
    return {};
  };
  await runtime.run("s", "state.count=1;", call, signal());
  const pending = runtime.run(
    "s",
    `
    await new Promise(resolve => globalThis.resume = resolve);
    await page.locator("#submit").click();`,
    call,
    ctl.signal,
  );
  ctl.abort();
  await assert.rejects(pending, /cancelled/);
  assert.equal((await runtime.run("s", "return typeof resume;", call, signal())).value, "undefined");
  await assert.rejects(
    runtime.run(
      "s",
      `
    const spin = () => Promise.resolve().then(spin);
    spin();
    return 1;`,
      call,
      signal(),
    ),
    /Await every browser operation/,
  );
  assert.equal(runtime.has("s"), false);
  assert.equal(dispatched, 0);
});

test("host reset cannot be sent through the guest RPC bridge", async (t) => {
  const runtime = new BrowserRuntime();
  t.after(() => runtime.closeAll());
  let calls = 0;
  await assert.rejects(
    runtime.run(
      "s",
      `
    await __rpc(JSON.stringify({method:"api",args:{method:"reset"}}));`,
      async () => {
        calls++;
      },
      signal(),
    ),
    /host can reset/,
  );
  assert.equal(calls, 0);
});

test("large output is clipped in the VM and a normal error never clears saved values", async (t) => {
  const runtime = new BrowserRuntime();
  t.after(() => runtime.closeAll());
  const call = async () => ({});
  const result = await runtime.run(
    "s",
    'globalThis.large="x".repeat(4*1024*1024); return large;',
    call,
    signal(),
  );
  assert.equal(result.value_truncated, true);
  assert.equal(String(result.value_preview).length, 24000);
  await assert.rejects(runtime.run("s", 'throw Error("out of memory");', call, signal()), /out of memory/);
  assert.equal((await runtime.run("s", "return large.length;", call, signal())).value, 4 * 1024 * 1024);
});
