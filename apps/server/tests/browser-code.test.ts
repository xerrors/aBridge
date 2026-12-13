import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { on, once } from "node:events";
import { WebSocket } from "ws";
import {
  browserExecSchema,
  browserWaitSchema,
  browserReadSchema,
  browserEvaluateSchema,
  browserLocateActSchema,
  type DeviceTool,
} from "@abridge/protocol";
import { contentResponse } from "../src/mcp.js";
import { createServer } from "../src/server.js";
import type { DeviceConnection, JsonObject, OperationResponse } from "../src/types.js";
import { Store } from "../src/store.js";
import { ControlService } from "../src/control.js";

test("browser code shares session state, forwards steps, deduplicates and yields cancellation", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "abridge-browser-code-"));
  const server = await createServer({ dbPath: join(directory, "server.db"), port: 0 });
  t.mock.method(server.control, "start", () => {});
  let socket: WebSocket | undefined;
  try {
    const url = await server.start();
    const user = await server.store.createUser("code-fixture", "code-fixture-password");
    const agentConnection = server.store.createAgentConnection(user.id, "Code fixture", {
      mode: "all",
      capabilities: ["browser"],
      overrides: [],
    });
    const device = server.store.createDevice(user.id, "Code browser", ["browser"], "browser");
    const messages: JsonObject[] = [];
    socket = new WebSocket(url.replace("http:", "ws:") + "/ws/browser", {
      origin: `chrome-extension://${"a".repeat(32)}`,
    });
    socket.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as JsonObject;
      messages.push(frame);
      if (frame.type === "cancel") {
        for (const operation_id of frame.operation_ids as string[])
          socket!.send(
            JSON.stringify({
              type: "result",
              operation_id,
              connection_epoch: frame.connection_epoch,
              status: "cancelled",
            }),
          );
        return;
      }
      if (frame.type !== "dispatch" || (frame.arguments as JsonObject).selector === "#hold") return;
      socket!.send(
        JSON.stringify({
          type: "result",
          operation_id: frame.operation_id,
          connection_epoch: frame.connection_epoch,
          status: "executed",
          result:
            (frame.arguments as JsonObject).method === "reset"
              ? { unread_events_discarded: 2 }
              : frame.tool === "browser_locate_act"
                ? { input_dispatched: true }
                : { text: "fixture result", received: frame.arguments, value: { found: true, value: 2 } },
        }),
      );
    });
    await once(socket, "open");
    const welcome = once(socket, "message");
    socket.send(
      JSON.stringify({
        type: "hello",
        protocol: "abridge/1",
        platform: "fixture",
        version: "0.4.4",
        paused: false,
        instance_id: "code-browser",
        browser_activity: true,
        device_key: device.key,
        capabilities: { browser: true, screen: false, input: false, shell: false, files: false },
      }),
    );
    await welcome;
    async function nextFrame(type: string): Promise<JsonObject> {
      for await (const [raw] of on(socket!, "message", { signal: AbortSignal.timeout(3000) })) {
        const frame = JSON.parse(raw.toString()) as JsonObject;
        if (frame.type === type) return frame;
      }
      throw new Error(`No ${type} frame`);
    }
    const session = await server.control.openSession(agentConnection.agentConnection, device.device.id, [
      "browser",
    ]);
    async function run(code: string, id: string, timeout = 20000): Promise<OperationResponse> {
      const started = await server.control.execute(
        agentConnection.agentConnection,
        session.id,
        "browser_exec",
        { code, timeout_ms: timeout },
        id,
        false,
      );
      return server.control.waitOperation(agentConnection.agentConnection, started.operation_id, 5);
    }
    const first = await run("state.count = 2; return state.count;", "code-first");
    assert.equal(first.status, "executed", JSON.stringify(first));
    assert.equal((first.result as JsonObject).value, 2);
    const second = await run(
      "state.count += 3; const result = await page.read(); return {count: state.count, text: result.text};",
      "code-second",
    );
    assert.equal(second.status, "executed", JSON.stringify(second));
    assert.deepEqual((second.result as JsonObject).value, { count: 5, text: "fixture result" });
    const dispatched = messages.filter((frame) => frame.type === "dispatch");
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0]!.tool, "browser_read");
    assert.equal(dispatched[0]!.browser_eval_large_receipt, undefined);
    assert.equal((dispatched[0]!.arguments as JsonObject).limit, 12000);
    const replay = await run(
      "state.count += 3; const result = await page.read(); return {count: state.count, text: result.text};",
      "code-second",
    );
    assert.deepEqual({ ...replay, session: undefined }, { ...second, session: undefined });
    assert.equal(replay.session!.id, session.id);
    assert.ok(replay.session!.lease_until >= second.session!.lease_until);
    assert.equal(messages.filter((frame) => frame.type === "dispatch").length, 1);
    await assert.rejects(run("return 9;", "code-second"), /different arguments/);
    const api = await run(
      "globalThis.saved = () => 42; return await page.cdp.send('Page.getFrameTree');",
      "code-cdp",
    );
    assert.equal(api.status, "executed", JSON.stringify(api));
    const child = messages.filter((frame) => frame.type === "dispatch").at(-1)!;
    assert.equal(child.tool, "browser_api");
    assert.deepEqual(child.arguments, { method: "cdp", params: { name: "Page.getFrameTree", params: {} } });
    assert.equal(((await run("return saved();", "code-resume")).result as JsonObject).value, 42);
    const reset = () =>
      server.control.execute(
        agentConnection.agentConnection,
        session.id,
        "browser_exec",
        { reset: true },
        "code-reset",
      );
    const cleared = await reset();
    assert.deepEqual(cleared.result, { runtime_reset: true, unread_events_discarded: 2, steps_completed: 1 });
    assert.equal((await reset()).operation_id, cleared.operation_id);
    assert.equal(
      messages.filter(
        (frame) => frame.type === "dispatch" && (frame.arguments as JsonObject).method === "reset",
      ).length,
      1,
    );
    const fresh = await run("return [typeof saved,Object.keys(state)];", "code-fresh");
    assert.deepEqual((fresh.result as JsonObject).value, ["undefined", []]);
    // A cancelled VM must never own subscriptions from a previous invocation.
    await run("globalThis.watch=await page.network.watch();", "code-setup-watch");
    const cancelledWatch = await run("await new Promise(()=>{});", "code-stop-watch", 100);
    assert.equal(cancelledWatch.status, "cancelled");
    assert.equal((cancelledWatch.result as JsonObject).runtime_reset, true);
    assert.equal((cancelledWatch.result as JsonObject).subscription_cleanup_pending, true);
    const startAgain = await run("return typeof watch;", "code-after-cancel");
    assert.equal((startAgain.result as JsonObject).value, "undefined");
    const lastDispatch = messages.filter((frame) => frame.type === "dispatch").at(-1)!;
    assert.equal((lastDispatch.arguments as JsonObject).method, "reset");
    for (const completed of [0, 1]) {
      const before = messages.filter((frame) => frame.type === "dispatch").length;
      const invalid = await run(
        `${completed ? "await page.read();" : ""} await page.evaluate('');`,
        `code-invalid-step-${completed}`,
      );
      assert.equal(invalid.status, completed ? "failed" : "refused", JSON.stringify(invalid));
      const result = invalid.result as JsonObject;
      assert.equal(result.steps_completed, completed);
      const step = result.failed_step as JsonObject;
      assert.equal(step.method, "evaluate");
      assert.equal(step.status, "refused");
      assert.equal(
        server.store.operation(String(step.operation_id)),
        undefined,
        "Invalid step was never dispatched",
      );
      assert.ok((step.error as JsonObject).code);
      assert.equal(messages.filter((frame) => frame.type === "dispatch").length, before + completed);
    }
    const invalidTimeout = await run("await page.evaluate(() => 1, null, {timeout_ms:0})", "invalid-timeout");
    assert.equal(invalidTimeout.status, "refused");
    assert.match(invalidTimeout.error!.message, /Invalid evaluate arguments/);
    assert.match(invalidTimeout.error!.message, /timeout_ms/);
    const timeouts = await run(
      `await page.evaluate(() => 1);
       await page.sleep(100);
       await page.$eval('body', () => 2, null, {timeout_ms:999999});
       await page.frameLocator('#frame').$$eval('body', () => 3, null, {timeout_ms:3000});
       await browser.page('child').evaluate(() => 4, null, {timeout_ms:25000});`,
      "code-evaluation-budgets",
      60000,
    );
    assert.equal(timeouts.status, "executed", JSON.stringify(timeouts));
    const evaluations = messages.filter((frame) => frame.type === "dispatch").slice(-4);
    const [inherit, elapsed, short, nested] = evaluations.map((frame) => {
      assert.equal(frame.browser_eval_large_receipt, true);
      const args = frame.arguments as JsonObject;
      return (frame.tool === "browser_api" ? (args.params as JsonObject) : args).timeout_ms as number;
    });
    // Leave up to one second for the page result to reach the caller.
    assert.ok(inherit! > 58000 && inherit! <= 59000);
    assert.ok(elapsed! > 57500 && elapsed! <= inherit! - 90);
    assert.equal(short, 3000);
    assert.equal(nested, 25000);
    const standalone = await server.control.execute(
      agentConnection.agentConnection,
      session.id,
      "browser_evaluate",
      { expression: "document.title" },
      "standalone-eval",
    );
    assert.equal(((standalone.result as JsonObject).received as JsonObject).timeout_ms, 10000);
    assert.equal(
      messages.filter((frame) => frame.type === "dispatch").at(-1)!.browser_eval_large_receipt,
      undefined,
    );

    const beforeClick = await run(
      "setTimeout(() => {}, 10); await page.locator('#save').click();",
      "error-first",
    );
    assert.equal(beforeClick.error!.code, "browser_code_failed");
    assert.equal((beforeClick.result as JsonObject).steps_completed, 0);
    assert.equal((beforeClick.result as JsonObject).last_completed_step, undefined);
    const afterClick = await run(
      "await page.locator('#save').click(); setTimeout(() => {}, 10);",
      "click-first",
    );
    assert.equal(afterClick.error!.code, "browser_code_failed");
    assert.match(afterClick.error!.message, /page\.wait.*page\.sleep.*10000/);
    assert.equal((afterClick.result as JsonObject).steps_completed, 1);
    assert.equal((afterClick.result as JsonObject).failed_step, undefined);
    const [save] = messages.filter(
      (frame) => frame.type === "dispatch" && (frame.arguments as JsonObject).selector === "#save",
    );
    assert.deepEqual((afterClick.result as JsonObject).last_completed_step, {
      operation_id: save!.operation_id,
      method: "locate_act",
      input_dispatched: true,
    });
    assert.equal(
      messages.filter(
        (frame) => frame.type === "dispatch" && (frame.arguments as JsonObject).selector === "#save",
      ).length,
      1,
    );

    const nextStep = nextFrame("dispatch");
    const waiting = await server.control.execute(
      agentConnection.agentConnection,
      session.id,
      "browser_exec",
      {
        code: "await page.locator('#hold').click(); await page.locator('#after').click();",
        timeout_ms: 20000,
      },
      "code-held-step",
      false,
    );
    await nextStep;
    const heldDispatch = messages.find(
      (message) => message.type === "dispatch" && (message.arguments as JsonObject).selector === "#hold",
    )!;
    assert.ok(heldDispatch);
    await server.control.cancelOperation(agentConnection.agentConnection, waiting.operation_id);
    await server.control.waitOperation(
      agentConnection.agentConnection,
      heldDispatch.operation_id as string,
      1,
    );
    assert.ok(
      messages.some(
        (message) =>
          message.type === "cancel" &&
          (message.operation_ids as string[]).includes(heldDispatch.operation_id as string),
      ),
    );
    assert.equal(
      messages.some(
        (message) => message.type === "dispatch" && (message.arguments as JsonObject).selector === "#after",
      ),
      false,
    );
    const timedOut = await run(
      "await page.locator('#hold').click(); await page.locator('#after-timeout').click();",
      "code-timeout",
      100,
    );
    assert.equal(timedOut.status, "outcome_unknown", JSON.stringify(timedOut));
    const timedOutStep = (timedOut.result as JsonObject).failed_step as JsonObject;
    assert.equal(timedOutStep.method, "locate_act");
    assert.equal(timedOutStep.status, "outcome_unknown");
    await server.control.waitOperation(agentConnection.agentConnection, String(timedOutStep.operation_id), 1);
    assert.ok(
      messages.some(
        (message) =>
          message.type === "cancel" &&
          (message.operation_ids as string[]).includes(String(timedOutStep.operation_id)),
      ),
    );
    assert.equal(
      messages.some(
        (message) =>
          message.type === "dispatch" && (message.arguments as JsonObject).selector === "#after-timeout",
      ),
      false,
    );
    const held = await server.control.execute(
      agentConnection.agentConnection,
      session.id,
      "browser_exec",
      { code: "await new Promise(() => {});", timeout_ms: 20000 },
      "code-local-receipt",
      false,
    );
    const epoch = messages.find((message) => message.type === "welcome")!.connection_epoch;
    socket.send(
      JSON.stringify({
        type: "result",
        operation_id: held.operation_id,
        connection_epoch: epoch,
        status: "executed",
        result: { value: "forged" },
      }),
    );
    const stillRunning = await server.control.waitOperation(
      agentConnection.agentConnection,
      held.operation_id,
      0.03,
    );
    assert.notEqual(stillRunning.status, "executed", "Device receipts cannot finish a server-owned runtime");
    // The pending server-owned parent renews occupancy without waiting for the next heartbeat.
    server.store.renewSession(session.id, Date.now() / 1000 + 10);
    const heartbeat = nextFrame("heartbeat_ack");
    socket.send(JSON.stringify({ type: "heartbeat", connection_epoch: epoch }));
    assert.ok(Number((await heartbeat).browser_activity_seconds) <= 10);
    const activity = nextFrame("browser_activity");
    await server.control.tick();
    const renewed = await activity;
    assert.ok(Number(renewed.browser_activity_seconds) > 290, JSON.stringify(renewed));
    await server.control.cancelOperation(agentConnection.agentConnection, held.operation_id);
    const cancelled = await server.control.execute(
      agentConnection.agentConnection,
      session.id,
      "browser_exec",
      { code: "console.log('x'.repeat(799) + '🙂'); await page.sleep(10000);", timeout_ms: 20000 },
      "code-cancel",
      false,
    );
    // operation_status is the public read. 799 x's plus one emoji is 800 code points.
    const progressDeadline = Date.now() + 8000;
    let snapshot: JsonObject = {};
    let progressText = "";
    for (;;) {
      const mcp = await fetch(url + "/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer " + agentConnection.key,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "operation_status",
            arguments: { operation_id: cancelled.operation_id, wait_seconds: 0 },
          },
        }),
      });
      assert.equal(mcp.status, 200);
      const payload = (await mcp.json()) as {
        result: { content: { type: string; text?: string }[]; isError?: boolean };
      };
      assert.equal(payload.result.isError, undefined);
      progressText = payload.result.content.find((block) => block.type === "text")?.text ?? "";
      snapshot = JSON.parse(progressText) as JsonObject;
      const seen = snapshot.progress as JsonObject | undefined;
      if (seen && Array.isArray(seen.output)) break;
      assert.ok(Date.now() < progressDeadline, progressText);
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    const progress = snapshot.progress as JsonObject;
    assert.equal(snapshot.status, "dispatched", progressText);
    assert.equal(progress.steps_completed, 0);
    assert.equal(progress.method, undefined);
    assert.equal(progress.failed_step, undefined);
    assert.equal(progress.output_truncated, undefined);
    assert.deepEqual(progress.output, ["x".repeat(799) + "🙂"]);
    const remaining = progress.remaining_ms;
    assert.equal(Number.isInteger(remaining), true);
    assert.ok((remaining as number) > 0 && (remaining as number) <= 20000, progressText);
    await assert.rejects(
      server.control.execute(
        agentConnection.agentConnection,
        session.id,
        "browser_observe",
        {},
        "code-external",
      ),
      /owns this session/,
    );
    const stopped = await server.control.cancelOperation(
      agentConnection.agentConnection,
      cancelled.operation_id,
    );
    assert.ok(["outcome_unknown", "cancelled"].includes(stopped.status), JSON.stringify(stopped));
    await server.control.closeSession(agentConnection.agentConnection, session.id);
    const next = await server.control.openSession(agentConnection.agentConnection, device.device.id, [
      "browser",
    ]);
    const clean = await server.control.execute(
      agentConnection.agentConnection,
      next.id,
      "browser_exec",
      { code: "return state.count === undefined;", timeout_ms: 20000 },
      "code-clean",
      false,
    );
    const result = await server.control.waitOperation(agentConnection.agentConnection, clean.operation_id, 5);
    assert.equal(result.status, "executed", JSON.stringify(result));
    assert.equal((result.result as JsonObject).value, true);
  } finally {
    socket?.terminate();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

for (const ending of [
  "disconnect",
  "disconnect-zero",
  "before-dispatch",
  "budget-before-dispatch",
  "rotate",
  "confirmed-receipt",
] as const)
  test(`browser execution preserves step diagnostics on ${ending}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "abridge-browser-progress-"));
    const store = new Store(join(directory, "server.db"));
    const control = new ControlService(store);
    let ticket: DeviceConnection | undefined;
    let reached!: () => void;
    const dispatched = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const frames: JsonObject[] = [];
    try {
      const user = await store.createUser("progress-fixture", "progress-fixture-password");
      const device = store.createDevice(user.id, "Progress browser", ["browser"], "browser");
      let { agentConnection } = store.createAgentConnection(user.id, "Progress agent", {
        mode: "all",
        capabilities: ["browser"],
        overrides: [],
      });
      ticket = await control.attachConnection(
        device.key,
        "browser",
        { capabilities: { browser: true } },
        {
          async probe() {
            if (ending === "budget-before-dispatch" && frames.length === 1) {
              reached();
              return new Promise<boolean>((resolve) => setTimeout(resolve, 500, true));
            }
            if (ending === "before-dispatch" && frames.length === 1) {
              reached();
              return false;
            }
            return true;
          },
          async send(frame) {
            if (frame.type !== "dispatch") return;
            frames.push(frame);
            if (ending === "disconnect-zero") {
              reached();
              return;
            }
            if (frames.length === 1) {
              await control.receive(ticket!, {
                type: "result",
                connection_epoch: ticket!.epoch,
                operation_id: frame.operation_id,
                status: "executed",
                result: { text: "fixture" },
              });
              if (ending === "confirmed-receipt") {
                // Disconnect before execute's awaiting continuation counts the receipt.
                control.dropConnection(ticket!);
                reached();
              }
            } else reached();
          },
          async close() {},
        },
      );
      const session = await control.openSession(agentConnection, device.device.id, ["browser"]);
      const started = await control.execute(
        agentConnection,
        session.id,
        "browser_exec",
        {
          code:
            ending === "budget-before-dispatch"
              ? "await page.read(); await page.evaluate(() => document.title);"
              : "await page.read(); await page.locator('#hold').click(); await page.read();",
          timeout_ms: ending === "budget-before-dispatch" ? 300 : 20000,
        },
        "progress-outer",
        false,
      );
      await dispatched;
      if (ending === "budget-before-dispatch") {
        const result = await control.waitOperation(agentConnection, started.operation_id, 2);
        assert.equal(result.error?.code, "evaluation_budget_exhausted");
        const progress = result.result as JsonObject;
        assert.equal(progress.steps_completed, 1);
        const failed = progress.failed_step as JsonObject;
        assert.equal(failed.status, "refused");
        assert.equal(failed.method, "evaluate");
        assert.equal(store.operation(String(failed.operation_id)), undefined);
        assert.equal(frames.length, 1);
        return;
      }
      if (ending === "disconnect" || ending === "disconnect-zero" || ending === "before-dispatch")
        control.dropConnection(ticket);
      if (ending === "rotate") ({ agentConnection } = await control.rotateAgentConnection(agentConnection));
      const result = control.operationStatus(agentConnection, started.operation_id);
      assert.equal(result.status, "outcome_unknown");
      const progress = result.result as JsonObject;
      assert.equal(progress.steps_completed, ending === "disconnect-zero" ? 0 : 1, JSON.stringify(result));
      if (ending === "confirmed-receipt") assert.equal(progress.failed_step, undefined);
      else if (ending === "before-dispatch") {
        const failed = progress.failed_step as JsonObject;
        assert.equal(store.operation(String(failed.operation_id)), undefined);
        assert.equal(failed.method, "locate_act");
        assert.equal(failed.status, "refused");
      } else {
        const failed = progress.failed_step as JsonObject;
        assert.equal(failed.operation_id, frames[ending === "disconnect-zero" ? 0 : 1]!.operation_id);
        assert.equal(failed.method, ending === "disconnect-zero" ? "read" : "locate_act");
        assert.equal(failed.status, "outcome_unknown");
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(
        frames.length,
        ending === "disconnect" || ending === "rotate" ? 2 : 1,
        "No queued step may run",
      );
      assert.deepEqual(
        { ...control.operationStatus(agentConnection, started.operation_id), session: undefined },
        { ...result, session: undefined },
        "Late runtime completion cannot replace diagnostics",
      );
    } finally {
      await control.shutdown();
      store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

test("browser conditions compose selector and text and frame scope stays explicit", () => {
  assert.equal(browserWaitSchema.safeParse({ selector: "#status", text: "Saved 1" }).success, true);
  assert.equal(browserWaitSchema.safeParse({}).success, false);
  assert.equal(browserWaitSchema.safeParse({ selector: "input", state: "value" }).success, false);
  assert.equal(browserWaitSchema.safeParse({ selector: "input", state: "value", value: "" }).success, true);
  for (const [schema, args] of [
    [browserReadSchema, {}],
    [browserWaitSchema, { selector: "#status" }],
    [browserEvaluateSchema, { expression: "document.title" }],
    [browserLocateActSchema, { selector: "button", action: { type: "click" } }],
  ] as const) {
    assert.equal(schema.safeParse({ ...args, frame_selector: "iframe#report" }).success, true);
    assert.equal(schema.safeParse({ ...args, frame_selector: "" }).success, false);
  }
});

test("browser_exec receives private main and child evaluations after their dispatch waits expire", async () => {
  const directory = await mkdtemp(join(tmpdir(), "abridge-evaluation-dispatch-"));
  const store = new Store(join(directory, "server.db"));
  let monotonicSeconds = 0;
  const control = new ControlService(store, undefined, () => monotonicSeconds);
  const value = "界".repeat(30000);
  const completed: { id: string; tool: DeviceTool; receipt: OperationResponse }[] = [];
  try {
    const user = await store.createUser("evaluation-fixture", "evaluation-fixture-password");
    const device = store.createDevice(user.id, "Evaluation browser", ["browser"], "browser");
    const { agentConnection } = store.createAgentConnection(user.id, "Evaluation test", {
      mode: "all",
      capabilities: ["browser"],
      overrides: [],
    });
    const ticket: DeviceConnection = await control.attachConnection(
      device.key,
      "browser",
      { capabilities: { browser: true } },
      {
        async probe() {
          return true;
        },
        async send(frame) {
          if (frame.type !== "dispatch") return;
          const args = frame.arguments as JsonObject;
          let evaluation = args;
          if (frame.tool === "browser_api") {
            assert.equal(args.method, "evaluate");
            assert.equal(args.page_id, "child");
            evaluation = args.params as JsonObject;
          } else {
            assert.equal(frame.tool, "browser_evaluate");
          }
          assert.equal(frame.browser_eval_large_receipt, true);
          assert.equal(evaluation.timeout_ms, 100);
          const childId = frame.operation_id;
          assert.ok(typeof childId === "string");
          const publicWait = control.waitOperationWithTool(agentConnection, childId, 5);
          await control.receive(ticket, {
            type: "result",
            connection_epoch: ticket.epoch,
            operation_id: childId,
            status: "executed",
            result: { value, executed: true },
          });
          const { tool, receipt } = await publicWait;
          assert.equal(tool, frame.tool);
          completed.push({ id: childId, tool, receipt });
          // The private receipt arrived before the send completed, but the remaining wait elapsed.
          monotonicSeconds += 2;
        },
        async close() {},
      },
    );
    const session = await control.openSession(agentConnection, device.device.id, ["browser"]);
    for (const target of ["page", 'browser.page("child")']) {
      const result = await control.execute(agentConnection, session.id, "browser_exec", {
        code: `const value = await ${target}.evaluate("fixture", null, {timeout_ms: 100}); return value.length;`,
        timeout_ms: 10000,
      });
      assert.equal(result.status, "executed", JSON.stringify(result));
      assert.equal((result.result as JsonObject).value, value.length);
    }
    assert.deepEqual(
      completed.map(({ tool }) => tool),
      ["browser_evaluate", "browser_api"],
    );
    for (const { id, receipt: publicReceipt } of completed) {
      for (const receipt of [publicReceipt, control.operationStatus(agentConnection, id)]) {
        assert.equal(receipt.status, "executed");
        assert.equal(receipt.result_available, false);
        assert.equal(receipt.result, undefined);
      }
    }
  } finally {
    await control.shutdown();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("native input receipt deadline includes the hold and verification budgets", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "abridge-receipt-budget-"));
  const store = new Store(join(directory, "server.db"));
  const now = Date.now() / 1000;
  const control = new ControlService(
    store,
    () => now,
    () => 0,
  );
  const frames: JsonObject[] = [];
  try {
    const user = await store.createUser("budget-fixture", "budget-fixture-password");
    const device = store.createDevice(user.id, "Budget browser", ["browser"], "browser");
    const { agentConnection } = store.createAgentConnection(user.id, "Receipt test", {
      mode: "all",
      capabilities: ["browser"],
      overrides: [],
    });
    const ticket = await control.attachConnection(
      device.key,
      "browser",
      { capabilities: { browser: true } },
      {
        async probe() {
          return true;
        },
        async send(frame) {
          frames.push(frame);
        },
        async close() {},
      },
    );
    const session = await control.openSession(agentConnection, device.device.id, ["browser"]);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
    for (const tool of ["browser_act", "browser_locate_act"] as const) {
      const args = {
        ...(tool === "browser_act"
          ? { observation_id: "obs_12345678", wait_after_ms: 10000 }
          : { selector: "#buy" }),
        action: { type: "click", hold_ms: 10000, ...(tool === "browser_act" ? { element_ref: "e1" } : {}) },
        verify: { selector: "#count", state: "value", value: "3", timeout_ms: 20000 },
      };
      const operation = control.execute(agentConnection, session.id, tool, args);
      await nextTurn();
      const frame = frames.at(-1)!;
      assert.equal(frame.type, "dispatch");
      assert.equal(frame.expires_at, now + 30);
      await assert.rejects(control.waitOperation(agentConnection, String(frame.operation_id), 31), {
        code: "invalid_wait",
      });
      t.mock.timers.tick(59999);
      await nextTurn();
      assert.equal(frames.at(-1), frame, "server must not cancel during the declared receipt budget");
      if (tool === "browser_act") {
        await control.receive(ticket, {
          type: "result",
          connection_epoch: ticket.epoch,
          operation_id: frame.operation_id,
          status: "executed",
          result: { input_dispatched: true, verification: { matched: false } },
        });
        assert.equal((await operation).status, "executed");
      } else {
        t.mock.timers.tick(1);
        assert.equal((await operation).error?.code, "result_timeout");
      }
    }
    const read = control.execute(agentConnection, session.id, "browser_read", {});
    await nextTurn();
    t.mock.timers.tick(30000);
    assert.equal((await read).error?.code, "result_timeout");
  } finally {
    await control.shutdown();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("browser_exec separates reset from code and sends displayed images outside JSON", () => {
  for (const args of [{}, { code: "" }, { reset: false }, { code: "return 1", reset: true }])
    assert.equal(browserExecSchema.safeParse(args).success, false);
  const image = { image_base64: "YWJj", mime_type: "image/png" };
  const { content } = contentResponse({ result: { value: "ok", images: [image, { ...image }] } });
  assert.equal(content.length, 3);
  assert.doesNotMatch(JSON.stringify(content[0]), /YWJj/);
  assert.deepEqual(content[1], { type: "image", data: "YWJj", mimeType: "image/png" });
  assert.equal(image.image_base64, "YWJj");
});
