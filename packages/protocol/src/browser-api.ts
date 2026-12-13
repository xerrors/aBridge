import { z } from "zod";

// The SDK and the extension advertise and enforce the same page-scoped commands.
// Attachment, domain switches and native input belong to the driver.
export const browserCdpCommands = [
  "DOM.getDocument",
  "DOM.querySelector",
  "DOM.querySelectorAll",
  "DOM.describeNode",
  "DOM.getAttributes",
  "DOM.getOuterHTML",
  "DOM.getBoxModel",
  "DOM.getContentQuads",
  "DOM.getNodeForLocation",
  "DOM.getFrameOwner",
  "Accessibility.getFullAXTree",
  "Accessibility.getPartialAXTree",
  "Accessibility.queryAXTree",
  "Accessibility.getRootAXNode",
  "Accessibility.getAXNodeAndAncestors",
  "Page.getLayoutMetrics",
  "Page.getFrameTree",
  "Page.getNavigationHistory",
  "Performance.getMetrics",
  "Network.getResponseBody",
] as const;
export const browserCdpEvents = [
  "Page.frameNavigated",
  "Page.navigatedWithinDocument",
  "Page.loadEventFired",
  "Page.domContentEventFired",
  "Page.javascriptDialogOpening",
  "Page.javascriptDialogClosed",
  "Network.requestWillBeSent",
  "Network.responseReceived",
  "Network.loadingFinished",
  "Network.loadingFailed",
] as const;

export const browserApiSchema = z.strictObject({
  method: z.enum([
    "pages",
    "new_page",
    "close",
    "info",
    "screenshot",
    "open",
    "observe",
    "read",
    "wait",
    "evaluate",
    "count",
    "locate_act",
    "act",
    "cdp",
    "subscribe",
    "events",
    "unsubscribe",
    "reset",
    "mouse",
    "keyboard",
  ]),
  page_id: z.string().min(1).max(100).optional(),
  params: z.record(z.string(), z.unknown()).default({}),
});
/** Fixed CSS match count. Callers cannot pass an expression or mark arbitrary script as read-only. */
export const browserCountSchema = z.strictObject({
  frame_selector: z.string().min(1).max(2000).optional(),
  selector: z.string().min(1).max(2000),
});
export const cdpCommandSchema = z.strictObject({
  name: z.enum(browserCdpCommands),
  params: z.record(z.string(), z.unknown()).default({}),
});
export const cdpSubscriptionSchema = z.strictObject({
  name: z.enum(browserCdpEvents),
  params: z.strictObject({ url: z.string().min(1).max(2048).optional() }).default({}),
});
export const cdpHandleSchema = z.strictObject({ subscription_id: z.string().min(1).max(100) });
export const browserMouseSchema = z.strictObject({
  action: z.enum(["move", "click", "wheel"]),
  x: z.number().nonnegative(),
  y: z.number().nonnegative(),
  delta_x: z.number().default(0),
  delta_y: z.number().default(0),
});
export const browserKeyboardSchema = z.strictObject({
  action: z.enum(["press", "type"]),
  text: z.string().min(1).max(60000),
});
export const browserNewPageSchema = z.strictObject({ url: z.string().min(1).max(8192).optional() });
export const browserScreenshotSchema = z
  .strictObject({
    selector: z.string().min(1).max(2000).optional(),
    clip: z
      .strictObject({
        x: z.number().nonnegative(),
        y: z.number().nonnegative(),
        width: z.number().positive(),
        height: z.number().positive(),
      })
      .optional(),
  })
  .refine((p) => !(p.selector && p.clip), "Choose selector or clip");
