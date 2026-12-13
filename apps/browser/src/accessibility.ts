import type { AXNode, TaskTab, TaskTabs } from "./task-tabs.js";
import { referenceId } from "@abridge/protocol";

// An AX field may be inside a closed shadow root, outside the DOM text scan.
// Check its actual node before letting the value reach search, display or Diff.
function canReadValue(this: Element) {
  if (!this.isConnected || this.matches('input[type="password"],input[type="hidden"]')) return false;
  const mask = this.ownerDocument.defaultView
    ?.getComputedStyle(this)
    .getPropertyValue("-webkit-text-security");
  return mask === "none" || mask === "";
}

// Return only a boolean for live, visible, editable text fields in a native form.
export function isEmptyFormField(this: HTMLInputElement | HTMLTextAreaElement) {
  if (
    !this.isConnected ||
    !this.form ||
    this.readOnly ||
    this.matches(":disabled") ||
    !this.matches(
      'textarea,input:is([type="text"],[type="url"],[type="email"],[type="tel"],[type="search"],[type="number"],:not([type]))',
    ) ||
    this.closest('[hidden],[inert],[aria-hidden="true"]') ||
    !this.checkVisibility({ visibilityProperty: true, opacityProperty: true })
  )
    return false;
  const mask = this.ownerDocument.defaultView
    ?.getComputedStyle(this)
    .getPropertyValue("-webkit-text-security");
  return (mask === "none" || mask === "") && this.value === "";
}

export async function requiresValueMask(tabs: TaskTabs, page: TaskTab, nodes: AXNode[], deadline: number) {
  const fields = new Set<number>();
  for (const node of nodes) {
    const editable = node.properties?.some(({ name, value }) => name === "editable" && value?.value);
    const field = /^(textbox|searchbox|combobox|spinbutton)$/i.test(String(node.role?.value));
    // Static text inherits "editable" from its field but has no style of its own.
    if (node.ignored || /^(statictext|inlinetextbox)$/i.test(String(node.role?.value))) continue;
    if (!(field ? node.value?.value : editable)) continue;
    if (!node.backendDOMNodeId) return true;
    fields.add(node.backendDOMNodeId);
    if (fields.size > 12) return true;
  }
  if (!fields.size) return false;
  const objectGroup = "abridge-fields-" + referenceId("obs");
  try {
    const checks = await Promise.allSettled(
      [...fields].map(async (backendNodeId) => {
        const { object } = await tabs.command(
          page,
          "DOM.resolveNode",
          { backendNodeId, objectGroup },
          deadline,
        );
        if (!object?.objectId) return false;
        const result = await tabs.command(
          page,
          "Runtime.callFunctionOn",
          {
            objectId: object.objectId,
            functionDeclaration: canReadValue.toString(),
            returnByValue: true,
          },
          deadline,
        );
        return !result.exceptionDetails && result.result?.value === true;
      }),
    );
    return checks.some((check) => check.status === "rejected" || !check.value);
  } finally {
    await tabs
      .command(page, "Runtime.releaseObjectGroup", { objectGroup }, performance.now() + 500)
      .catch(() => {});
  }
}

// queryAXTree waits for a paint that a background tab may never receive.
// Partial trees also contain ancestors. Follow only the selected node's children.
export async function scopedAX(tabs: TaskTabs, page: TaskTab, objectId: string, deadline: number) {
  const read = async (target: { objectId: string } | { backendNodeId: number }) =>
    (await tabs.command(page, "Accessibility.getPartialAXTree", target, deadline)).nodes ?? [];
  const { node } = await tabs.command(page, "DOM.describeNode", { objectId }, deadline);
  const initial = await read({ objectId });
  const root = initial.find((item) => item.backendDOMNodeId === node?.backendNodeId);
  if (!node?.backendNodeId || !root) return { nodes: [], limited: true };
  const known = new Map(initial.map((node) => [node.nodeId, node]));
  const nodes: AXNode[] = [];
  const visited = new Set<string>();
  const queue = [root];
  let limited = false;
  let requests = 1;
  for (const node of queue) {
    if (!node.nodeId || visited.has(node.nodeId)) continue;
    visited.add(node.nodeId);
    nodes.push(node);
    // Inline text boxes only repeat the text of their StaticText parent.
    if (!node.childIds?.length || node.role?.value === "StaticText") continue;
    if (node.childIds.some((id) => !known.has(id))) {
      if (!node.backendDOMNodeId || requests >= 128) {
        limited = true;
        continue;
      }
      requests++;
      const branch = await read({ backendNodeId: node.backendDOMNodeId });
      for (const child of branch) known.set(child.nodeId, child);
    }
    for (const id of node.childIds) {
      const child = known.get(id);
      if (child) queue.push(child);
      else limited = true;
    }
  }
  return { nodes, limited };
}
