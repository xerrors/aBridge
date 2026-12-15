import { test } from "node:test";
import assert from "node:assert/strict";
import {
  browserActionSchema,
  browserLocateActSchema,
  computerActionEffectSchema,
  deviceErrorSchema,
  parseDeviceToolRequest,
  toolArgumentSchemas,
} from "@abridge/protocol";

test("Android action effects require differences only when visible change was observed", () => {
  const difference = { property: "checked", before: false, after: true };
  for (const effect of [
    { status: "changed", changes: [] },
    { status: "changed", changes: [{ ...difference, after: false }] },
    { status: "no_change_observed", changes: [difference] },
    { status: "unknown", changes: [difference] },
  ]) {
    assert.equal(computerActionEffectSchema.safeParse(effect).success, false);
  }
  for (const effect of [
    { status: "changed", changes: [difference, { property: "text" }] },
    { status: "no_change_observed", changes: [] },
    { status: "unknown", changes: [] },
  ]) {
    assert.deepEqual(computerActionEffectSchema.parse(effect), effect);
  }
});

test("device occlusion diagnostics preserve bounded window identities and recovery", () => {
  const error = {
    code: "window_point_occluded",
    message: "The screenshot point is covered by another surface",
    desktop: {
      target: { pid: 10, window_id: 20, title: "🐱".repeat(60) },
      blocker: { pid: 10, window_id: 21 },
      recovery: "observe_blocker",
    },
  };
  assert.deepEqual(deviceErrorSchema.parse(error), error);
  assert.equal(
    deviceErrorSchema.safeParse({ ...error, desktop: { ...error.desktop, blocker: { pid: 10 } } }).success,
    false,
  );
});

test("device observation diagnostics preserve only known refusal reasons", () => {
  const error = { code: "stale_observation", message: "Observe the screen again" };
  for (const observation_reason of ["not_current", "expired", "window_changed"]) {
    assert.deepEqual(deviceErrorSchema.parse({ ...error, observation_reason }), {
      ...error,
      observation_reason,
    });
  }
  assert.equal(deviceErrorSchema.safeParse({ ...error, observation_reason: "unknown" }).success, false);
});

test("browser action references and locator inputs share the same action limits", () => {
  const action = { type: "press", key: "k".repeat(32) };
  assert.equal(browserActionSchema.safeParse({ ...action, element_ref: "e1" }).success, true);
  assert.equal(browserLocateActSchema.safeParse({ selector: "#field", action }).success, true);
  for (const length of [0, 33]) {
    const invalid = { ...action, key: "k".repeat(length) };
    assert.equal(browserActionSchema.safeParse({ ...invalid, element_ref: "e1" }).success, false);
    assert.equal(browserLocateActSchema.safeParse({ selector: "#field", action: invalid }).success, false);
  }
});

test("tool parsing preserves defaults and rejects invalid combinations before execution", () => {
  const action = parseDeviceToolRequest({
    tool: "browser_act",
    arguments: { observation_id: "obs_12345678", action: { type: "click", element_ref: "e1" } },
  });
  assert.equal(action.tool, "browser_act");
  assert.deepEqual(action.arguments, {
    observation_id: "obs_12345678",
    action: { type: "click", element_ref: "e1" },
    observe_after: true,
    screenshot: false,
    wait_after_ms: 2000,
  });
  for (const request of [
    { tool: "computer_observe", arguments: { window_id: 1 } },
    { tool: "computer_observe", arguments: { desktop: true, pid: 1 } },
    { tool: "browser_wait", arguments: { selector: "#field", state: "value" } },
    { tool: "browser_wait", arguments: { selector: "#field", value: "3" } },
    { tool: "browser_act", arguments: { ...action.arguments, verify: { selector: "#field", value: "3" } } },
    { tool: "browser_open", arguments: { url: "https://example.test", observe_after: false } },
    { tool: "browser_act", arguments: { ...action.arguments, screenshot: true, observe_after: false } },
  ])
    assert.throws(() => parseDeviceToolRequest(request));
});

test("Android screenshot reference marks are optional and require a boolean flag", () => {
  const schema = toolArgumentSchemas.computer_observe;
  assert.deepEqual(schema.parse({ desktop: true }), { desktop: true, screenshot: true });
  assert.deepEqual(schema.parse({ desktop: true, annotate_elements: true }), {
    desktop: true,
    screenshot: true,
    annotate_elements: true,
  });
  assert.equal(schema.safeParse({ desktop: true, annotate_elements: "true" }).success, false);
});

test("setting Android progress requires a current element reference and a finite native value", () => {
  const action = { type: "set_progress", element_ref: "e1", value: -1.25 };
  const invoke = (input: unknown) =>
    parseDeviceToolRequest({
      tool: "computer_act",
      arguments: { observation_id: "obs_12345678", action: input },
    });
  assert.deepEqual(invoke(action).arguments, {
    observation_id: "obs_12345678",
    action,
    observe_after: true,
    screenshot: false,
    wait_after_ms: 2000,
  });
  assert.throws(() => invoke({ ...action, element_ref: undefined }));
  for (const value of [undefined, "0.5", Infinity, NaN]) assert.throws(() => invoke({ ...action, value }));
});

test("Android visible verification requires a bounded nonblank label and a follow-up observation", () => {
  const args = {
    observation_id: "obs_12345678",
    action: { type: "click", element_ref: "e1" },
    verify: { label: "Completed", role: "TextView" },
  };
  const schema = toolArgumentSchemas.computer_act;
  assert.deepEqual(schema.parse(args).verify, { ...args.verify, timeout_ms: 1500 });
  assert.equal(schema.safeParse({ ...args, observe_after: false }).success, false);
  for (const verify of [
    { label: " " },
    { label: "a".repeat(201) },
    { label: "Completed", timeout_ms: 249 },
    { label: "Completed", timeout_ms: 5001 },
  ])
    assert.equal(schema.safeParse({ ...args, verify }).success, false);
});

test("file and shell argument boundaries share UTF8 and NUL validation", () => {
  assert.equal(
    toolArgumentSchemas.file_write.safeParse({ path: "/fixture", content: "😀 中文" }).success,
    true,
  );
  assert.equal(
    toolArgumentSchemas.file_write.safeParse({ path: "/fixture", content: "\ud800" }).success,
    false,
  );
  assert.equal(
    toolArgumentSchemas.file_write.safeParse({ path: "/fixture", content: "中".repeat(349526) }).success,
    false,
  );
  assert.equal(toolArgumentSchemas.command_execute.safeParse({ command: "echo\0secret" }).success, false);
  assert.equal(toolArgumentSchemas.computer_windows.safeParse({}).success, false);
});
