import type { AXNode, TaskTab, TaskTabs } from "./task-tabs.js";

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
