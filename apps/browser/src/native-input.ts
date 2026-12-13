import { browserMouseSchema, browserKeyboardSchema } from "@abridge/protocol";
import type { SendCommand } from "./cdp.js";
import type { TaskTab } from "./task-tabs.js";
import { fail } from "./types.js";

const keys: Record<string, number> = {
  Enter: 13,
  Tab: 9,
  Escape: 27,
  Backspace: 8,
  Delete: 46,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Home: 36,
  End: 35,
  PageUp: 33,
  PageDown: 34,
  Space: 32,
};

const control = 2;
const shift = 8;
const chords = new Map<
  string,
  { key: string; code: string; windowsVirtualKeyCode: number; modifiers: number; command?: string }
>([
  [
    "control+a",
    { key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: control, command: "selectAll" },
  ],
  [
    "control+home",
    {
      key: "Home",
      code: "Home",
      windowsVirtualKeyCode: keys.Home,
      modifiers: control,
      command: "moveToBeginningOfDocument",
    },
  ],
  ["shift+home", { key: "Home", code: "Home", windowsVirtualKeyCode: keys.Home, modifiers: shift }],
  ["shift+end", { key: "End", code: "End", windowsVirtualKeyCode: keys.End, modifiers: shift }],
]);

export function keyPayload(key: string) {
  const chord = chords.get(key.toLowerCase().replace(/^ctrl\+/, "control+"));
  if (chord) {
    const { command, ...event } = chord;
    return { event, down: { type: "rawKeyDown", ...(command ? { commands: [command] } : {}) } };
  }
  if (!Object.hasOwn(keys, key) && key.length !== 1) throw fail("invalid_action", "不支持的按键");
  const event = {
    key: key === "Space" ? " " : key,
    windowsVirtualKeyCode: keys[key] ?? key.toUpperCase().charCodeAt(0),
  };
  return { event, down: { type: "keyDown", ...(event.key.length === 1 ? { text: event.key } : {}) } };
}
export async function pressKey(send: SendCommand, page: TaskTab, key: string) {
  const { event, down } = keyPayload(key);
  try {
    await send(page, "Input.dispatchKeyEvent", { ...event, ...down });
  } finally {
    await send(page, "Input.dispatchKeyEvent", { type: "keyUp", ...event });
  }
}

export async function sendInput(
  send: SendCommand,
  page: TaskTab,
  method: "mouse" | "keyboard",
  params: Record<string, unknown>,
) {
  const perform = prepareInput(send, page, method, params);
  page.observation = null;
  delete page.observationBaseline;
  page.openedTabs = undefined;
  page.capturingTabs = true;
  try {
    await perform();
    return { executed: true, input_dispatched: true };
  } catch (error) {
    throw Object.assign(fail("outcome_unknown", String(error)), { status: "outcome_unknown" });
  } finally {
    page.capturingTabs = false;
  }
}

// Validate the entire request before the first input can reach a page.
function prepareInput(send: SendCommand, page: TaskTab, method: string, params: Record<string, unknown>) {
  if (method === "keyboard") {
    const parsed = browserKeyboardSchema.safeParse(params);
    if (!parsed.success) throw fail("invalid_params", "Invalid keyboard input");
    const { action, text } = parsed.data;
    if (action === "type") return () => send(page, "Input.insertText", { text });
    keyPayload(text);
    return () => pressKey(send, page, text);
  }
  const parsed = browserMouseSchema.safeParse(params);
  if (!parsed.success) throw fail("invalid_params", "Invalid mouse input");
  const { action, x, y, delta_x, delta_y } = parsed.data;
  const mouse = (type: string, extra = {}) =>
    send(page, "Input.dispatchMouseEvent", { type, x, y, ...extra });
  if (action === "move") return () => mouse("mouseMoved");
  if (action === "wheel") return () => mouse("mouseWheel", { deltaX: delta_x, deltaY: delta_y });
  return async () => {
    const button = { button: "left", clickCount: 1 };
    try {
      await mouse("mousePressed", button);
    } finally {
      await mouse("mouseReleased", button);
    }
  };
}
