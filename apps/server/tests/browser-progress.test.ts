import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { commandOutputPage } from "../src/command-output.js";
import { ControlService } from "../src/control.js";
import { Store } from "../src/store.js";
import { object, type DeviceConnection, type JsonObject } from "../src/types.js";

const policy = { mode: "all" as const, capabilities: ["browser" as const], overrides: [] };

/** Dispatch frames only. Welcome is ignored so the ticket can be assigned first. */
async function browserFixture(
  onDispatch: (frame: JsonObject, ticket: DeviceConnection) => Promise<void> | void,
) {
  const directory = await mkdtemp(join(tmpdir(), "abridge-browser-progress-"));
  const store = new Store(join(directory, "server.db"));
  const control = new ControlService(store);
  const user = await store.createUser("progress-fixture", "progress-fixture-password");
  const device = store.createDevice(user.id, "Progress browser", ["browser"], "browser");
  const { agentConnection } = store.createAgentConnection(user.id, "Progress agent", policy);
  const { agentConnection: stranger } = store.createAgentConnection(user.id, "Other agent", policy);
  const frames: JsonObject[] = [];
  let ticket: DeviceConnection | undefined;
  ticket = await control.attachConnection(
    device.key,
    "browser",
    { capabilities: { browser: true } },
    {
      async probe() {
        return true;
      },
      async send(frame) {
        if (frame.type !== "dispatch" || !ticket) return;
        frames.push(frame);
        await onDispatch(frame, ticket);
      },
      async close() {},
    },
  );
  const session = await control.openSession(agentConnection, device.device.id, ["browser"]);
  return {
    store,
    control,
    user,
    agentConnection,
    stranger,
    frames,
    ticket,
    session,
    async close() {
      await control.shutdown();
      store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

function runningExec(store: Store, userId: string, sessionId: string): string {
  const found = store
    .operations(userId, { tool: "browser_exec" })
    .filter((operation) => operation.session_id === sessionId && operation.status === "dispatched");
  assert.equal(found.length, 1);
  return found[0]!.id;
}

function progressOf(response: JsonObject): JsonObject {
  assert.equal(response.status, "dispatched");
  assert.equal(response.result, undefined);
  const progress = response.progress;
  if (!object(progress)) assert.fail("missing browser progress");
  assert.equal(progress.failed_step, undefined);
  assert.equal(JSON.stringify(response).includes("failed_step"), false);
  return progress;
}

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), 20000);
    }),
  ]);
}

test("live browser progress is separate from the terminal receipt", async () => {
  const held = Promise.withResolvers<void>();
  let early: JsonObject | undefined;
  const box: { fixture?: Awaited<ReturnType<typeof browserFixture>> } = {};
  const fixture = await browserFixture(async (frame, ticket) => {
    const active = box.fixture!;
    const args = object(frame.arguments) ? frame.arguments : {};
    if (args.selector === "#hold") {
      held.resolve();
      return;
    }
    // Finish the read before yielding, so the parent snapshot still sees this step in flight.
    const receiving = active.control.receive(ticket, {
      type: "result",
      connection_epoch: ticket.epoch,
      operation_id: frame.operation_id,
      status: "executed",
      result: { text: "fixture" },
    });
    if (!early)
      early = active.control.operationStatus(
        active.agentConnection,
        runningExec(active.store, active.user.id, active.session.id),
      );
    await receiving;
  });
  box.fixture = fixture;
  const timeoutMs = 30000;
  try {
    const startedAt = Date.now();
    const started = await fixture.control.execute(
      fixture.agentConnection,
      fixture.session.id,
      "browser_exec",
      {
        code: `console.log("ready"); await page.read(); console.log("after-first"); await page.locator("#hold").click(); return {done:true};`,
        timeout_ms: timeoutMs,
      },
      "progress-live",
      false,
    );
    await withTimeout(held.promise, "hold step was not dispatched");
    const earlyProgress = progressOf(early!);
    assert.equal(earlyProgress.steps_completed, 1);
    assert.equal(earlyProgress.method, "read");
    assert.deepEqual(earlyProgress.output, ["ready"]);

    const live = fixture.control.operationStatus(fixture.agentConnection, started.operation_id);
    const progress = progressOf(live);
    assert.equal(progress.steps_completed, 1);
    assert.equal(progress.method, "locate_act");
    assert.deepEqual(progress.output, ["ready", "after-first"]);
    assert.equal(progress.output_truncated, undefined);
    assert.equal(typeof progress.remaining_ms, "number");
    const remaining = progress.remaining_ms as number;
    const elapsed = Date.now() - startedAt;
    assert.equal(Number.isInteger(remaining), true);
    assert.ok(remaining > 0 && remaining <= timeoutMs);
    assert.ok(remaining + elapsed >= timeoutMs - 50);
    assert.deepEqual(live.output, { stdout: "", stderr: "" });
    assert.equal(JSON.stringify(live).includes("done:true"), false);

    const timedOut = await fixture.control.waitOperation(fixture.agentConnection, started.operation_id, 0.05);
    const waited = progressOf(timedOut);
    assert.equal(waited.steps_completed, 1);
    assert.equal(waited.method, "locate_act");
    assert.deepEqual(waited.output, ["ready", "after-first"]);
    assert.equal(
      fixture.control.operationStatus(fixture.agentConnection, started.operation_id).status,
      "dispatched",
    );

    const page = commandOutputPage(live);
    const carried = page.progress;
    assert.ok(carried);
    assert.equal(page.status, "dispatched");
    assert.equal(carried.steps_completed, 1);
    assert.equal(carried.method, "locate_act");
    assert.equal(Object.hasOwn(carried, "failed_step"), false);

    assert.throws(
      () => fixture.control.operationStatus(fixture.stranger, started.operation_id),
      /not granted/,
    );

    const hold = fixture.frames.find(
      (frame) => object(frame.arguments) && frame.arguments.selector === "#hold",
    );
    await fixture.control.receive(fixture.ticket, {
      type: "result",
      connection_epoch: fixture.ticket.epoch,
      operation_id: hold!.operation_id,
      status: "executed",
      result: { input_dispatched: true },
    });
    const done = await fixture.control.waitOperation(fixture.agentConnection, started.operation_id, 5);
    assert.equal(done.status, "executed");
    assert.equal(done.progress, undefined);
    assert.equal(done.output, undefined);
    const result = done.result as JsonObject;
    assert.deepEqual(result.value, { done: true });
    assert.equal(result.steps_completed, 2);
    assert.deepEqual(result.output, ["ready", "after-first"]);
    assert.equal(result.failed_step, undefined);
    assert.equal(result.remaining_ms, undefined);
    assert.equal(JSON.stringify(done).includes("failed_step"), false);
  } finally {
    await fixture.close();
  }
});

test("a finished browser step keeps failed_step and a running step does not", async () => {
  const box: { fixture?: Awaited<ReturnType<typeof browserFixture>> } = {};
  const fixture = await browserFixture(async (frame, ticket) => {
    const active = box.fixture!;
    await active.control.receive(ticket, {
      type: "result",
      connection_epoch: ticket.epoch,
      operation_id: frame.operation_id,
      status: "failed",
      error: { code: "target_missing", message: "Fixture target is missing" },
    });
  });
  box.fixture = fixture;
  try {
    const started = await fixture.control.execute(
      fixture.agentConnection,
      fixture.session.id,
      "browser_exec",
      { code: `await page.locator("#missing").click();`, timeout_ms: 20000 },
      "progress-failed",
      false,
    );
    const failed = await fixture.control.waitOperation(fixture.agentConnection, started.operation_id, 5);
    assert.equal(failed.status, "failed");
    assert.equal(failed.progress, undefined);
    const result = failed.result as JsonObject;
    assert.equal(result.steps_completed, 0);
    const step = result.failed_step as JsonObject;
    assert.equal(step.method, "locate_act");
    assert.equal(step.status, "failed");
    assert.equal((step.error as JsonObject).code, "target_missing");
  } finally {
    await fixture.close();
  }
});

test("live console progress is bounded and does not include untouched state", async () => {
  const dispatched = Promise.withResolvers<void>();
  const fixture = await browserFixture(() => {
    dispatched.resolve();
  });
  try {
    const started = await fixture.control.execute(
      fixture.agentConnection,
      fixture.session.id,
      "browser_exec",
      {
        code: `state.secret = "hidden-fixture-value"; for (let i = 0; i < 40; i++) console.log("line-" + i + "-" + "y".repeat(80)); await page.read();`,
        timeout_ms: 20000,
      },
      "progress-logs",
      false,
    );
    await withTimeout(dispatched.promise, "read step was not dispatched");
    const progress = progressOf(
      fixture.control.operationStatus(fixture.agentConnection, started.operation_id),
    );
    const lines = progress.output as string[];
    assert.ok(lines.length >= 1 && lines.length <= 8);
    assert.ok(lines.join("").length <= 800);
    assert.ok(lines.at(-1)!.startsWith("line-39-"));
    assert.equal(
      lines.some((line) => line.startsWith("line-0-")),
      false,
    );
    assert.equal(progress.output_truncated, true);
    assert.equal(progress.method, "read");
    assert.equal(progress.steps_completed, 0);
    const body = JSON.stringify(progress);
    assert.equal(body.includes("hidden-fixture-value"), false);
    assert.equal(body.includes("state.secret"), false);
    assert.equal(
      commandOutputPage(fixture.control.operationStatus(fixture.agentConnection, started.operation_id))
        .status,
      "dispatched",
    );
  } finally {
    await fixture.close();
  }
});

test("sleep reports the script budget and logs without a current method", async () => {
  const fixture = await browserFixture(() => {
    throw new Error("page.sleep must not dispatch a browser step");
  });
  const timeoutMs = 20000;
  try {
    const startedAt = Date.now();
    const started = await fixture.control.execute(
      fixture.agentConnection,
      fixture.session.id,
      "browser_exec",
      { code: `console.log("waiting"); await page.sleep(8000);`, timeout_ms: timeoutMs },
      "progress-sleep",
      false,
    );
    let live: JsonObject | undefined;
    const deadline = Date.now() + 20000;
    while (!live) {
      const status = fixture.control.operationStatus(fixture.agentConnection, started.operation_id);
      const snapshot = status.progress;
      if (object(snapshot) && Array.isArray(snapshot.output)) live = status;
      else if (Date.now() >= deadline) throw new Error("sleep progress was not observed");
      else await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const progress = progressOf(live);
    assert.equal(progress.steps_completed, 0);
    assert.equal(progress.method, undefined);
    assert.deepEqual(progress.output, ["waiting"]);
    const remaining = progress.remaining_ms as number;
    const elapsed = Date.now() - startedAt;
    assert.equal(Number.isInteger(remaining), true);
    assert.ok(remaining > 0 && remaining <= timeoutMs);
    assert.ok(remaining + elapsed >= timeoutMs - 50);
  } finally {
    await fixture.close();
  }
});

test("non-browser operation status has no browser progress", async () => {
  const directory = await mkdtemp(join(tmpdir(), "abridge-shell-progress-"));
  const store = new Store(join(directory, "server.db"));
  const control = new ControlService(store);
  try {
    const user = await store.createUser("shell-fixture", "shell-fixture-password");
    const device = store.createDevice(user.id, "Shell computer", ["shell"]);
    const { agentConnection } = store.createAgentConnection(user.id, "Shell agent", {
      mode: "all",
      capabilities: ["shell"],
      overrides: [],
    });
    await control.attachConnection(
      device.key,
      "computer",
      { capabilities: { shell: true } },
      { async send() {}, async close() {} },
    );
    const session = await control.openSession(agentConnection, device.device.id, ["shell"]);
    const started = await control.execute(
      agentConnection,
      session.id,
      "command_execute",
      { command: "fixture-only" },
      "shell-pending",
      false,
    );
    const status = control.operationStatus(agentConnection, started.operation_id);
    assert.equal(status.status, "dispatched");
    assert.deepEqual(status.output, { stdout: "", stderr: "" });
    assert.equal(status.progress, undefined);
    assert.equal(status.result, undefined);
    const waited = await control.waitOperation(agentConnection, started.operation_id, 0);
    assert.equal(waited.status, "dispatched");
    assert.deepEqual(waited.output, { stdout: "", stderr: "" });
    assert.equal(waited.progress, undefined);
  } finally {
    await control.shutdown();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
