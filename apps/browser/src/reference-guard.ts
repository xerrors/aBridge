// Serialized into CDP calls. Keep this function independent of extension state.
export function captureReferenceGuard(this: Node): string | null {
  const element = this.nodeType === 1 ? (this as Element) : this.parentElement;
  if (!element?.isConnected) return null;
  const owner = element.ownerDocument;
  const record = [
    "li",
    "tr",
    "article",
    '[role~="listitem"]',
    '[role~="row"]',
    '[role~="article"]',
    '[role~="treeitem"]',
    '[role~="option"]',
    "[data-item-id]",
    "[data-item-key]",
    "[data-row-id]",
    "[data-row-key]",
    "[data-record-id]",
    "[data-index]",
    "[data-virtual-index]",
  ].join(",");
  const unavailable = '[hidden],[aria-hidden="true"],script,style,template,noscript';
  const editable = 'input,textarea,select,option,[contenteditable]:not([contenteditable="false"])';
  const hiddenOrProtected = (node: Element) => {
    const style = owner.defaultView?.getComputedStyle(node);
    const mask = style?.getPropertyValue("-webkit-text-security");
    return (
      style?.display === "none" ||
      style?.visibility === "hidden" ||
      style?.visibility === "collapse" ||
      style?.opacity === "0" ||
      Boolean(mask && mask !== "none")
    );
  };
  function parentOf(node: Element): Element | null {
    return node.assignedSlot ?? node.parentElement ?? (node.getRootNode() as ShadowRoot).host ?? null;
  }
  const records: Element[] = [];
  let protectedTarget = false;
  for (let node: Element | null = element, depth = 0; node && depth < 40; node = parentOf(node), depth++) {
    if (node.matches(unavailable)) return null;
    protectedTarget ||= node.matches(editable);
    if (records.length < 2 && node.matches(record)) records.push(node);
  }
  if (!records.length) return null;

  const fields = [
    "id",
    "role",
    "aria-label",
    "aria-rowindex",
    "aria-posinset",
    "data-id",
    "data-key",
    "data-item-id",
    "data-item-key",
    "data-row-id",
    "data-row-key",
    "data-record-id",
    "data-index",
    "data-virtual-index",
  ];
  const clean = (value: string | null) => value?.slice(0, 512).replace(/\s+/g, " ").trim() || "";
  function linkTarget(node: Element) {
    const href = node.matches("a[href],area[href]") ? node.getAttribute("href") : null;
    if (!href) return "";
    try {
      const url = new URL(href, owner.baseURI);
      return url.protocol === "http:" || url.protocol === "https:"
        ? [url.origin, url.pathname, url.search, url.hash].join("").slice(0, 1024)
        : "";
    } catch {
      return "";
    }
  }
  const heading = 'h1,h2,h3,h4,h5,h6,th[scope="row"],[role~="heading"],[role~="rowheader"]';
  const controls = 'button,[role~="button"],[role~="status"],[role~="alert"],[aria-live]';
  function content(root: Element, region = false) {
    const anchors: string[] = [];
    const fallback: string[] = [];
    let visited = 0;
    let hasHeading = false;
    function visit(node: Node, depth: number, anchor?: number) {
      if (++visited > 128 || depth > 16) return;
      if (node.nodeType === 3) {
        const value = clean(node.nodeValue);
        if (!value) return;
        if (anchor !== undefined) anchors[anchor] = `${anchors[anchor]} ${value}`.slice(0, 768);
        else if (fallback.length < 12) fallback.push(value);
        return;
      }
      if (node.nodeType !== 1) return;
      const child = node as Element;
      if (
        child.matches(`${unavailable},${editable}`) ||
        hiddenOrProtected(child) ||
        (region && child !== root && child.matches(`${record},${controls}`))
      )
        return;
      if (region && child.matches(`${heading},a[href]`) && anchors.length < 6) {
        anchor = anchors.length;
        anchors.push(JSON.stringify([clean(child.getAttribute("aria-label")), linkTarget(child)]));
        hasHeading ||= child.matches(heading);
      }
      for (let next = child.firstChild; next && visited < 128; next = next.nextSibling)
        visit(next, depth + 1, anchor);
    }
    visit(root, 0);
    return [anchors, hasHeading ? [] : fallback];
  }

  const parts = records.map((row) => {
    const parent = parentOf(row);
    return [
      row.localName,
      hiddenOrProtected(row)
        ? []
        : [
            [parent?.localName, clean(parent?.id ?? null), clean(parent?.getAttribute("role") ?? null)],
            fields.map((key) => clean(row.getAttribute(key))),
            content(row, true),
          ],
    ];
  });
  const target =
    protectedTarget || hiddenOrProtected(element)
      ? [element.localName]
      : [
          element.localName,
          clean(element.getAttribute("role")),
          clean(element.getAttribute("aria-label")),
          linkTarget(element),
          content(element),
        ];
  const input = JSON.stringify([parts, target]);
  // The reference table only needs an equality check and never retains the sampled strings.
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < input.length; i++)
    hash = BigInt.asUintN(64, (hash ^ BigInt(input.charCodeAt(i))) * 0x100000001b3n);
  return hash.toString(16).padStart(16, "0");
}
