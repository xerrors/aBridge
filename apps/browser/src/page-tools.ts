/** Bounded, read-only discovery of visible pointer affordances absent from semantic AX controls. */
export function capturePointerTargets(root: Element = document.body, afterScroll = false) {
  const visible: Element[] = [];
  const targets: HTMLElement[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  let scanned = 0,
    truncated = false;
  while (walker.nextNode()) {
    if (++scanned > 4000) {
      truncated = true;
      break;
    }
    const el = walker.currentNode as HTMLElement;
    if (["SCRIPT", "STYLE", "NOSCRIPT", "IFRAME", "CANVAS", "OBJECT", "EMBED"].includes(el.tagName)) continue;
    const control = el.closest("button,a,input,select,textarea,[role='button'],[role='link']");
    if (control) {
      if (afterScroll && control === el && visible.length < 12) {
        const rect = el.getBoundingClientRect();
        const x = rect.left + rect.width / 2,
          y = rect.top + rect.height / 2;
        const hit = rect.width && rect.height && document.elementFromPoint(x, y);
        if (hit && el.contains(hit)) visible.push(el);
      }
      continue;
    }
    const style = getComputedStyle(el);
    if (
      style.cursor !== "pointer" ||
      style.visibility !== "visible" ||
      style.display === "none" ||
      Number(style.opacity) === 0
    )
      continue;
    let transparent = false;
    for (let ancestor = el.parentElement; ancestor; ancestor = ancestor.parentElement) {
      if (Number(getComputedStyle(ancestor).opacity) === 0) {
        transparent = true;
        break;
      }
    }
    if (transparent) continue;
    // Visible text already has AX text references; this fallback supplies unnamed visual affordances.
    if ((el.innerText || "").trim()) continue;
    if (
      [...el.children].some(
        (child) => getComputedStyle(child).cursor === "pointer" && child.getClientRects().length,
      )
    )
      continue;
    const r = el.getBoundingClientRect();
    const x = Math.max(0, r.left),
      y = Math.max(0, r.top);
    const width = Math.min(innerWidth, r.right) - x,
      height = Math.min(innerHeight, r.bottom) - y;
    if (width < 2 || height < 2) continue;
    const hit = document.elementFromPoint(x + width / 2, y + height / 2);
    if (!hit || (hit !== el && !el.contains(hit))) continue;
    if (targets.length >= 16) {
      truncated = true;
      break;
    }
    targets.push(el);
  }
  return { targets, truncated, ...(visible.length ? { visible } : {}) };
}
/** Metadata is read from the same element handle later bound to the action reference. */
export function pointerTargetDetails(this: HTMLElement) {
  if (!this.isConnected) return null;
  const style = getComputedStyle(this);
  if (style.cursor !== "pointer" || style.visibility !== "visible" || style.display === "none") return null;
  for (let ancestor: HTMLElement | null = this; ancestor; ancestor = ancestor.parentElement)
    if (Number(getComputedStyle(ancestor).opacity) === 0) return null;
  const r = this.getBoundingClientRect();
  const x = Math.max(0, r.left),
    y = Math.max(0, r.top),
    width = Math.min(innerWidth, r.right) - x,
    height = Math.min(innerHeight, r.bottom) - y;
  if (width < 2 || height < 2) return null;
  const hit = document.elementFromPoint(x + width / 2, y + height / 2);
  if (!hit || (hit !== this && !this.contains(hit))) return null;
  return {
    name: (
      this.getAttribute("aria-label") ||
      this.getAttribute("title") ||
      this.getAttribute("alt") ||
      "Unlabelled clickable target"
    ).slice(0, 240),
    bounds: { x, y, width, height },
  };
}
/** Scroll offsets directly: background compositor wheel acknowledgement does not prove movement. */
export function scrollElement(this: Node, deltaX: number, deltaY: number) {
  const doc = this.nodeType === 9 ? (this as Document) : this.ownerDocument!;
  const win = doc.defaultView!;
  let candidate =
    this.nodeType === 9 ? doc.scrollingElement : this.nodeType === 3 ? this.parentElement : (this as Element);
  let target: Element | null = null;
  while (candidate && candidate !== doc.scrollingElement) {
    const style = win.getComputedStyle(candidate);
    const vertical =
      deltaY !== 0 &&
      /^(auto|scroll|overlay)$/.test(style.overflowY) &&
      candidate.scrollHeight > candidate.clientHeight;
    const horizontal =
      deltaX !== 0 &&
      /^(auto|scroll|overlay)$/.test(style.overflowX) &&
      candidate.scrollWidth > candidate.clientWidth;
    if (vertical || horizontal) {
      target = candidate;
      break;
    }
    candidate = candidate.parentElement;
  }
  target ||= doc.scrollingElement || doc.documentElement;
  const before = { x: target.scrollLeft, y: target.scrollTop };
  target.scrollBy({ left: deltaX, top: deltaY, behavior: "instant" });
  const after = { x: target.scrollLeft, y: target.scrollTop };
  return {
    target: target === doc.scrollingElement ? "page" : "element",
    before,
    after,
    delta: { x: after.x - before.x, y: after.y - before.y },
  };
}
// Page-local functions are serialized explicitly; no extension globals enter the page.
/** The same screen point must hit the target inside its root and each host from outside. */
export function hitsInputTarget(element: Element, x: number, y: number, exact: boolean): boolean {
  const doc = element.ownerDocument;
  let expected = element;
  for (;;) {
    const root = (expected.getRootNode?.() ?? doc) as Document | ShadowRoot;
    const hit = root.elementFromPoint(x, y);
    // Styled checkboxes and radios can put their own label over the native control.
    // Accept only the label itself, never a link or another descendant inside it.
    const ownLabel =
      !exact &&
      hit?.localName === "label" &&
      (hit as HTMLLabelElement).control === expected &&
      expected.matches('input[type="checkbox"],input[type="radio"]');
    if (!hit || (hit !== expected && !ownLabel && (exact || !expected.contains(hit)))) return false;
    if (root === doc) return true;
    const host = (root as ShadowRoot).host;
    if (!host || host.ownerDocument !== doc) return false;
    expected = host;
    exact = true;
  }
}
/** Check the original viewport point again after mousemove handlers have run. Never scroll here. */
export function pointerStillHits(this: Node, x: number, y: number, hit = hitsInputTarget) {
  const element = this.nodeType === 1 ? (this as Element) : this.parentElement;
  if (!element?.isConnected) return false;
  let win = element.ownerDocument.defaultView;
  const frames: Element[] = [];
  while (win && win !== win.top) {
    const frame: Element | null = win.frameElement;
    if (!frame) return false;
    frames.push(frame);
    win = frame.ownerDocument.defaultView;
  }
  for (const frame of frames.reverse()) {
    if (!hit(frame, x, y, true)) return false;
    const rect = frame.getBoundingClientRect();
    x -= rect.left + frame.clientLeft;
    y -= rect.top + frame.clientTop;
  }
  return hit(element, x, y, this.nodeType === 3);
}

export const DOCUMENT_INPUT_ACTIONS = ["press", "scroll"] as const;

/** Pure validation runs before focus/scroll or native input, so a known refusal keeps the task tab. */
export function validateInput(
  this: Node,
  action: string,
  hitTest = hitsInputTarget,
  documentActions: readonly string[] = DOCUMENT_INPUT_ACTIONS,
): string | null {
  if (this.nodeType === 9)
    return documentActions.includes(action) ? null : "页面根节点只支持按键或滚动，请选择具体元素";
  if (this.nodeType === 3 && (action === "fill" || action === "select"))
    return "文本引用只用于定位文字，请选择可编辑输入框或下拉控件";
  const node = this.nodeType === 3 ? this.parentElement : this;
  if (!node || node.nodeType !== 1) return "目标不是可操作元素，请重新观察";
  const element = node as HTMLElement;
  if (action === "fill") {
    const input = element as HTMLInputElement;
    if (input.readOnly) return "目标为只读字段，不能 fill；请点击控件并使用页面提供的选择界面";
    if (input.disabled || element.closest("[inert]")) return "目标已禁用，不能 fill";
    if (
      !element.isContentEditable &&
      (!["INPUT", "TEXTAREA"].includes(element.tagName) ||
        ["file", "checkbox", "radio", "button", "submit", "reset", "hidden"].includes(input.type))
    )
      return "目标不是可编辑文本字段；请重新观察并选择文本输入框";
  }
  if (!element.isConnected) return "目标已离开页面，请重新观察";
  let rect = element.getBoundingClientRect();
  const doc = element.ownerDocument,
    win = doc.defaultView!;
  if (this.nodeType === 3) {
    const range = doc.createRange();
    range.selectNodeContents(this);
    rect = range.getBoundingClientRect();
  }
  if (rect.width <= 0 || rect.height <= 0) return "目标不可见，请重新观察";
  if (action === "scroll") return null; // DOM offsets do not require a pointer hit on the descendant.
  const x = rect.x + rect.width / 2,
    y = rect.y + rect.height / 2;
  // Only reject current in-viewport occlusion here: no scroll/focus/input has happened.
  if (x >= 0 && y >= 0 && x < win.innerWidth && y < win.innerHeight) {
    if (!hitTest(element, x, y, this.nodeType === 3)) {
      // A point can be inside the page viewport but outside a nested scrollport.
      // Let native preparation reveal that original target, then perform its final hit test.
      const canReveal = ["click", "fill", "hover", "press"].includes(action);
      const distance = 64;
      const page = action === "fill" ? doc.scrollingElement : null;
      let scrollsPage =
        !!page &&
        page.scrollTop >= distance &&
        y + distance < win.innerHeight &&
        win === win.top &&
        /^(INPUT|TEXTAREA)$/.test(element.tagName) &&
        element.getRootNode?.() === doc &&
        !element.matches(":disabled") &&
        page.contains(element);
      for (
        let parent = scrollsPage ? element : canReveal ? element.parentElement : null;
        parent;
        parent = parent.parentElement
      ) {
        const style = win.getComputedStyle(parent);
        const scrollsY = /^(auto|scroll|overlay)$/.test(style.overflowY);
        // This same reference must scroll the page and move the field.
        if (
          scrollsPage &&
          parent !== page &&
          (/^(fixed|sticky)$/.test(style.position) || (scrollsY && parent.scrollHeight > parent.clientHeight))
        )
          scrollsPage = false;
        if (parent === element) continue;
        const clipsX = /^(auto|scroll|hidden|overlay)$/.test(style.overflowX);
        const clipsY = scrollsY || style.overflowY === "hidden";
        if (!clipsX && !clipsY) continue;
        if (style.transform && style.transform !== "none") return null;
        const p = parent.getBoundingClientRect();
        const left = p.left + (parent.clientLeft || 0),
          top = p.top + (parent.clientTop || 0);
        if (
          (clipsX && (x < left || x >= left + parent.clientWidth)) ||
          (clipsY && (y < top || y >= top + parent.clientHeight))
        )
          return null;
      }
      const obscured = "目标被覆盖，未执行输入；请先处理覆盖层并重新观察";
      if (!scrollsPage) return obscured;
      const hits = doc.elementsFromPoint(x, y);
      const index = hits.indexOf(element);
      if (index <= 0) return obscured;
      const covering = hits.slice(0, index);
      const header = covering.find(
        (hit) => hit.matches('header,[role="banner"]') && win.getComputedStyle(hit).position === "fixed",
      );
      const overlay =
        'dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"],[role="menu"],[popover]';
      if (!header || !covering.every((hit) => header.contains(hit) && !hit.closest(overlay))) return obscured;
      const bounds = header.getBoundingClientRect();
      if (
        bounds.left > 0 ||
        bounds.right < doc.documentElement.clientWidth ||
        bounds.top > 0 ||
        bounds.height > 96 ||
        bounds.bottom <= y ||
        bounds.bottom >= y + distance
      )
        return obscured;
      // A fixed header can still move with the document if an ancestor sets its containing block.
      for (let parent = header.parentElement; parent; parent = parent.parentElement) {
        const style = win.getComputedStyle(parent);
        const effects = [
          style.transform,
          style.translate,
          style.rotate,
          style.scale,
          style.perspective,
          style.offsetPath,
          style.filter,
          style.backdropFilter,
        ];
        if (
          effects.some((value) => value && value !== "none") ||
          style.transformStyle === "preserve-3d" ||
          /\b(layout|paint|strict|content)\b/.test(style.contain) ||
          (style.contentVisibility && style.contentVisibility !== "visible") ||
          (style.willChange && style.willChange !== "auto") ||
          (style.containerType && style.containerType !== "normal")
        )
          return obscured;
      }
      return `固定页眉挡住输入框，未填充。有原引用时用 browser_act scroll（delta_y: -${distance}），用回执的新引用重试 fill。找不到目标时调用 browser_observe。`;
    }
  }
  return null;
}

export function prepareInput(
  this: HTMLElement | Document | Text,
  action?: string,
  hitTest = hitsInputTarget,
) {
  const rootKey = this.nodeType === 9 && action === "press";
  const element =
    this.nodeType === 9
      ? (this as Document).body
      : this.nodeType === 3
        ? this.parentElement
        : (this as HTMLElement);
  if (!element) throw new Error("Element detached");
  if (!element.isConnected) throw new Error("Element detached");
  if (rootKey) return { x: 0, y: 0 };
  element.scrollIntoView({ block: "center", inline: "center" });
  const doc = element.ownerDocument;
  const win = doc.defaultView!;
  let rect = element.getBoundingClientRect();
  if (this.nodeType === 3) {
    const range = doc.createRange();
    range.selectNodeContents(this);
    rect = range.getBoundingClientRect();
  }
  const style = win.getComputedStyle(element);
  if (rect.width <= 0 || rect.height <= 0 || style.visibility === "hidden" || style.display === "none")
    throw new Error("Element is not visible");
  if (element.matches(":disabled") || element.closest("[inert]")) throw new Error("Element is disabled");
  let x = Math.max(0, Math.min(win.innerWidth - 1, rect.x + rect.width / 2));
  let y = Math.max(0, Math.min(win.innerHeight - 1, rect.y + rect.height / 2));
  if (!hitTest(element, x, y, this.nodeType === 3)) throw new Error("Element is obscured");
  let current = win;
  while (current !== current.top) {
    const frame = current.frameElement as HTMLElement | null;
    if (!frame) throw new Error("Unsupported cross-origin frame");
    for (let ancestor: HTMLElement | null = frame; ancestor; ancestor = ancestor.parentElement) {
      const parentStyle = frame.ownerDocument.defaultView!.getComputedStyle(ancestor);
      if (
        parentStyle.transform !== "none" ||
        parentStyle.perspective !== "none" ||
        !["1", "normal", ""].includes(parentStyle.zoom)
      )
        throw new Error("Transformed frames are unsupported");
    }
    frame.scrollIntoView({ block: "center", inline: "center" });
    const bounds = frame.getBoundingClientRect();
    x += bounds.left + frame.clientLeft;
    y += bounds.top + frame.clientTop;
    if (!hitTest(frame, x, y, true)) throw new Error("Frame is obscured");
    current = frame.ownerDocument.defaultView!;
  }
  // Pointer input must keep native mouseDown → focus → mouseUp → click ordering.
  // Pre-focusing a menu/combobox option can blur its trigger and destroy the target.
  // Fill focuses in prepareFill; only element-directed key input needs focus here.
  if (action === "press" && !rootKey) element.focus({ preventScroll: true });
  return { x, y };
}
/** Read-only validation is shared by preflight and the final page-local write. */
export function validateSelect(this: Node, values: string[]): string | null {
  if (this.nodeType !== 1 || (this as Element).tagName !== "SELECT")
    return "select 只支持原生 SELECT；自定义下拉框请点击可见控件与选项";
  const element = this as HTMLSelectElement;
  if (!element.isConnected) return "下拉控件已离开页面，请重新观察";
  if (element.matches(":disabled") || element.closest("[inert]")) return "下拉控件已禁用";
  if (!element.multiple && values.length !== 1) return "单选控件必须提供一个选项值";
  const options = Array.from(element.options);
  for (const value of values) {
    if (options.some((option) => option.value === value && !option.matches(":disabled"))) continue;
    // A label can help the caller correct its input, but never authorizes a different value.
    const label = value.trim().toLowerCase();
    const matches = options.filter((option) => label && option.label?.trim().toLowerCase() === label);
    const candidate = matches[0];
    if (
      matches.length === 1 &&
      candidate &&
      !candidate.matches(":disabled") &&
      !candidate.hidden &&
      candidate.value.length <= 80 &&
      !options.some((option) => option.value === value)
    )
      return `select 需要选项值。匹配的标签 ${JSON.stringify(candidate.label.slice(0, 80))} 对应 value=${JSON.stringify(candidate.value)}，请核对后重试`;
    return "选项不存在或已禁用，请重新观察并选择有效选项值";
  }
  return null;
}
export function selectValues(this: HTMLSelectElement, values: string[]) {
  const refusal = validateSelect.call(this, values);
  if (refusal) return refusal;
  for (const option of this.options) option.selected = values.includes(option.value);
  const win = this.ownerDocument.defaultView!;
  this.dispatchEvent(new win.Event("input", { bubbles: true }));
  this.dispatchEvent(new win.Event("change", { bubbles: true }));
  return [...this.selectedOptions].map((option) => option.value);
}
/** A short selector for this DOM snapshot, verified against the entire document. */
export function observedSelector(element: Element): string | undefined {
  const selectors = {
    identify(selector: string) {
      if (selector.length > 64) return false;
      const matches = element.ownerDocument.querySelectorAll(selector);
      return matches.length === 1 && matches[0] === element;
    },
  };
  let path = "";
  let node: Element | null = element;
  for (let level = 0; node && level < 6; level++, node = node.parentElement) {
    const tail = path ? " > " + path : "";
    const { localName } = node;
    const tag = CSS.escape(localName);
    const byTag = tag + tail;
    if (byTag.length > 64) return;
    if (node.id && node.id.length <= 48) {
      const byId = "#" + CSS.escape(node.id) + tail;
      if (selectors.identify(byId)) return byId;
    }
    if (selectors.identify(byTag)) return byTag;

    const siblings = Array.from(node.parentElement?.children ?? []).filter(
      (sibling) => sibling.localName === localName,
    );
    path = siblings.length > 1 ? tag + ":nth-of-type(" + (siblings.indexOf(node) + 1) + ")" + tail : byTag;
    if (path !== byTag && selectors.identify(path)) return path;
  }
}

/**
 * Visible text for this scope, plus one optional note of at most 400 characters.
 * The note lists declared aria-current, aria-sort, and aria-busy values, a short
 * visible label for a non-form link, header cell, or button, and a table selector,
 * header text, and row count. It skips form values. If the note throws, the text
 * read, truncation flag, and base URI are still returned.
 * Call it on the scoped element, or with no receiver to read document.body.
 */
export function capturePageEvidence(
  this: HTMLElement | undefined,
  limit: number,
  locate: typeof observedSelector,
  suggestMainScope = false,
) {
  const host = this;
  const scoped = !!host && typeof host.isConnected === "boolean";
  if (scoped && host && !host.isConnected) return null;
  let text = scoped && host ? host.innerText || "" : document.body?.innerText || "";
  const root = scoped && host ? host : document.body;
  let maskedFields = false;
  let textOmitted = false;
  // A CSS-masked input can still have a real value in the AX tree. The DOM read
  // only reports the presence of masking and never returns a protected value.
  if (root && typeof root.querySelectorAll === "function" && document.defaultView) {
    const selector = 'input:not([type="password"],[type="hidden"]),textarea,[contenteditable]';
    const inputs = Array.from(root.querySelectorAll<HTMLElement>(selector));
    if (root.matches(selector)) inputs.unshift(root);
    for (const input of inputs) {
      const mask = document.defaultView.getComputedStyle(input).getPropertyValue("-webkit-text-security");
      if (!mask || mask === "none") continue;
      maskedFields = true;
      if (input.tagName !== "INPUT") textOmitted = true;
    }
    if (textOmitted) text = "";
  }
  let documentHttpError: { url: string; status: number } | undefined;
  if (!scoped && suggestMainScope) {
    try {
      const navigation = performance.getEntriesByType("navigation")[0] as
        PerformanceNavigationTiming | undefined;
      const status = navigation?.responseStatus;
      const url = document.URL;
      if (
        navigation &&
        typeof status === "number" &&
        Number.isInteger(status) &&
        status >= 400 &&
        status <= 599 &&
        navigation.name.split("#", 1)[0] === url.split("#", 1)[0]
      )
        documentHttpError = { url, status };
    } catch {
      // The preview is still usable when navigation timing is unavailable.
    }
  }
  let mainSelector: string | undefined;
  if (suggestMainScope && !scoped && root && !documentHttpError) {
    try {
      const visibility = { visibilityProperty: true, opacityProperty: true };
      const landmarks = Array.from(root.querySelectorAll<HTMLElement>('main,[role="main"]')).filter((node) =>
        node.checkVisibility(visibility),
      );
      const main = landmarks.length === 1 ? landmarks[0] : undefined;
      if (main) {
        const overlays = root.querySelectorAll(
          'dialog:modal,[aria-modal="true"],[role="alert"],[aria-live="assertive"]',
        );
        const interrupted = Array.from(overlays).some(
          (node) =>
            node.checkVisibility(visibility) &&
            (!main.contains(node) || node.matches('dialog:modal,[aria-modal="true"]')),
        );
        if (!interrupted && !main.closest('[aria-hidden="true"],[inert]')) mainSelector = locate(main);
      }
    } catch {
      // The optional scoping hint must not interfere with the existing observation.
    }
  }
  const evidence = {
    text: text.slice(0, limit),
    truncated: textOmitted || text.length > limit,
    base_uri: document.baseURI,
    ...(maskedFields ? { masked_fields: true } : {}),
    ...(documentHttpError ? { document_http_error: documentHttpError } : {}),
    ...(mainSelector !== undefined ? { main_selector: mainSelector } : {}),
  };
  if (textOmitted) return evidence;
  try {
    if (!root || typeof root.querySelectorAll !== "function") return evidence;
    const parts: string[] = [];
    const attributes = ["aria-current", "aria-sort", "aria-busy"];
    const labels = {
      read(element: HTMLElement) {
        if (typeof element.querySelector === "function" && element.querySelector("input,textarea,select"))
          return "";
        return (element.innerText || "").replace(/\s+/g, " ").trim().slice(0, 24).replace(/[|;]/g, "/");
      },
    };
    let more = false;
    // querySelectorAll does not include the element it is called on.
    const nodes: Element[] = typeof root.getAttribute === "function" ? [root] : [];
    const marked = root.querySelectorAll("[aria-current],[aria-sort],[aria-busy]");
    if (marked.length > 6 - nodes.length) more = true;
    for (let index = 0; index < marked.length && nodes.length < 6; index++) nodes.push(marked[index]!);
    for (let index = 0; index < nodes.length; index++) {
      const el = nodes[index]!;
      if (typeof el.getAttribute !== "function") continue;
      const bits: string[] = [];
      for (const name of attributes) {
        const value = el.getAttribute(name);
        if (value !== null) bits.push(name + "=" + value.replace(/\s+/g, " ").trim().slice(0, 24));
      }
      if (!bits.length) continue;
      const tag = el.localName || "el";
      const label = ["a", "th", "button"].includes(tag) ? labels.read(el as HTMLElement) : "";
      const id = tag !== "table" && el.id && /^[A-Za-z_][\w-]{0,31}$/.test(el.id) ? "#" + el.id : "";
      parts.push((tag + id + " " + bits.join(" ") + (label ? " " + label : "")).slice(0, 120));
    }
    const tables: Element[] = root.localName === "table" ? [root] : [];
    const nested = root.querySelectorAll("table");
    if (nested.length + tables.length > 3) more = true;
    for (let index = 0; index < nested.length && tables.length < 3; index++) tables.push(nested[index]!);
    for (const html of tables as HTMLTableElement[]) {
      if (parts.length === 8) {
        more = true;
        break;
      }
      let head = html.tHead?.rows[0];
      const first = html.rows?.[0];
      if (!head && first?.cells) {
        for (let column = 0; column < first.cells.length; column++) {
          if (first.cells[column]?.tagName !== "TH") continue;
          head = first;
          break;
        }
      }
      const headers: string[] = [];
      const cells = head?.cells;
      for (let column = 0; cells && column < cells.length && headers.length < 4; column++) {
        const cell = cells[column];
        if (!cell || (cell.tagName !== "TH" && !html.tHead)) continue;
        const header = labels.read(cell);
        if (header) headers.push(header);
      }
      const selector = locate(html);
      const address = selector ? " selector=" + JSON.stringify(selector) : "";
      const cols = headers.length ? " cols=" + headers.join("|") : "";
      const shape = "table rows=" + (html.rows ? html.rows.length : 0);
      const target = address.length + shape.length <= 160 ? shape + address : shape;
      parts.push(target + cols.slice(0, 160 - target.length));
    }
    let hint = parts.join("; ");
    if (more || hint.length > 400) {
      const mark = " …truncated";
      while (hint.length > 400 - mark.length) {
        parts.pop();
        hint = parts.join("; ");
      }
      hint = hint ? hint + mark : "truncated";
    }
    return hint ? { ...evidence, hint } : evidence;
  } catch {
    return evidence;
  }
}
/** Resolve once in the page. CDP keeps the unique node by reference or returns a primitive refusal. */
export function resolveReadScope(selector: string, locate: typeof observedSelector) {
  let matches: NodeListOf<Element>;
  try {
    matches = document.querySelectorAll(selector);
  } catch (error) {
    if (error instanceof DOMException && error.name === "SyntaxError") return "invalid_selector";
    throw error;
  }
  if (!matches.length) return 0;
  if (matches.length === 1) return matches[0]!;
  const targets: string[] = [];
  for (let index = 0; index < Math.min(matches.length, 4); index++) {
    const exact = locate(matches[index]!);
    if (exact) targets.push(JSON.stringify(exact));
  }
  const hint = targets.length ? "。可选范围：" + targets.join("、") : "";
  return `选择器匹配 ${matches.length} 个元素，请指定唯一容器${hint}`;
}
/** Live native form state. Serialized for the page without module dependencies. */
export function captureFields(root: ReturnType<typeof resolveReadScope>, limit: number) {
  if (typeof root !== "object") return root;
  const css =
    "input:not([type=hidden],[type=file],[type=submit],[type=reset],[type=button],[type=image]),textarea,select";
  const nodes = root.matches(css) ? [root] : root.querySelectorAll(css);
  const fields: Record<string, unknown>[] = [];
  let truncated = false;
  let size = 0;
  const clip = (value: string) => {
    if (value.length > 240) truncated = true;
    return value.slice(0, 240);
  };
  for (const node of nodes) {
    if (fields.length === limit) {
      truncated = true;
      break;
    }
    const element = node as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
    const { id, name, type } = element;
    const field: Record<string, unknown> = { id: clip(id), name: clip(name), type };
    if (
      type === "password" ||
      (getComputedStyle(element).getPropertyValue("-webkit-text-security") || "none") !== "none"
    ) {
      field.value_omitted = true;
    } else if (element instanceof HTMLInputElement && ["checkbox", "radio"].includes(type)) {
      field.checked = element.indeterminate ? "mixed" : element.checked;
    } else if (element instanceof HTMLSelectElement) {
      const options = [];
      for (const option of element.selectedOptions) {
        if (options.length === 20) {
          truncated = true;
          break;
        }
        options.push({ value: clip(option.value), label: clip(option.label) });
      }
      field.selected_options = options;
    } else {
      field.value = clip(element.value);
    }
    size += JSON.stringify(field).length + 1;
    if (size > 23000) {
      truncated = true;
      break;
    }
    fields.push(field);
  }
  return { mode: "fields", fields, truncated };
}

/** Explicit table selectors must match one element. Text mode still uses the first match. */
export function captureContent(
  selector: string | undefined,
  format: string,
  locate: typeof observedSelector,
) {
  let root: Element | null;
  if (selector && format === "table") {
    const matches = document.querySelectorAll(selector);
    if (matches.length !== 1) {
      if (!matches.length) throw new Error("Read target missing");
      // Offer only verified selectors and row counts for ambiguous reads.
      const targets: string[] = [];
      for (let index = 0; index < Math.min(matches.length, 4); index++) {
        const el = matches[index]!;
        const exact = locate(el);
        if (!exact) continue;
        const table = el.localName === "table" ? el : el.querySelector?.("table");
        const rowCount = table ? (table as HTMLTableElement).rows?.length : undefined;
        const shape = typeof rowCount === "number" ? " rows=" + rowCount : "";
        const candidate = JSON.stringify(exact) + shape;
        if (candidate.length <= 80) targets.push(candidate);
      }
      return { ambiguous: matches.length, targets };
    }
    root = matches[0] || null;
  } else root = selector ? document.querySelector(selector) : document.body;
  if (!root) throw new Error("Read target missing");
  if (format === "table") {
    const tables = root instanceof HTMLTableElement ? [root] : [...root.querySelectorAll("table")];
    return tables.flatMap((table, tableIndex) =>
      [...table.rows].map((row, rowIndex) => ({
        table: tableIndex,
        row: rowIndex,
        cells: [...row.cells].map((cell) => ({
          text: cell.innerText,
          row_span: cell.rowSpan,
          col_span: cell.colSpan,
        })),
      })),
    );
  }
  return (root as HTMLElement).innerText.slice(0, 1000001);
}
export function checkCondition(
  selector: string | undefined,
  text: string | undefined,
  state: string,
  value?: string,
  verify = false,
) {
  const nodes = selector ? [...document.querySelectorAll(selector)] : [document.body];
  const matching = nodes.filter(
    (node) =>
      node &&
      (text === undefined ||
        (
          (state === "visible" || state === "hidden" ? (node as HTMLElement).innerText : node.textContent) ||
          ""
        ).includes(text)),
  );
  // Negative conditions apply to every match. A positive verification must identify one target.
  if (matching.length > 1 && (state === "value" || (verify && (state === "visible" || state === "attached"))))
    return matching.length;
  if (state === "value") return matching.length === 1 && (matching[0] as HTMLInputElement).value === value;
  const visible = matching.some((node) => {
    const style = getComputedStyle(node);
    return node.getClientRects().length > 0 && style.visibility !== "hidden" && style.display !== "none";
  });
  return state === "attached"
    ? matching.length > 0
    : state === "detached"
      ? !matching.length
      : state === "hidden"
        ? !visible
        : visible;
}

export function prepareFill(this: HTMLElement) {
  const win = this.ownerDocument.defaultView!;
  if (!this.isConnected) throw new Error("Element detached");
  this.focus({ preventScroll: true });
  if (this instanceof win.HTMLInputElement || this instanceof win.HTMLTextAreaElement) {
    if (
      this.disabled ||
      this.readOnly ||
      (this instanceof win.HTMLInputElement &&
        ["file", "checkbox", "radio", "button", "submit", "reset", "hidden"].includes(this.type))
    )
      throw new Error("Field unavailable");
    this.select();
    return { select_all: this instanceof win.HTMLInputElement && ["number", "email"].includes(this.type) };
  } else if (this.isContentEditable) {
    const selection = win.getSelection();
    const range = this.ownerDocument.createRange();
    range.selectNodeContents(this);
    selection?.removeAllRanges();
    selection?.addRange(range);
  } else throw new Error("Element is not editable");
  return { select_all: false };
}

/** Serialized into the target document for bounded, read-only ambiguity diagnostics. */
export function describeLocatorMatches(selector: string) {
  const matches = document.querySelectorAll(selector);
  const label = (el: Element) =>
    el.localName +
    (el.id ? "#" + el.id.slice(0, 48) : "") +
    Array.from(el.classList)
      .slice(0, 2)
      .map((name) => "." + name.slice(0, 32))
      .join("");
  const candidates = Array.from({ length: Math.min(matches.length, 4) }, (_, i) => {
    const el = matches[i];
    const container =
      el.parentElement?.closest('[id],[data-testid],article,li,tr,[role="row"],[role="listitem"]') ||
      el.parentElement;
    return {
      element: label(el),
      visible: el.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
      container: container ? label(container) : null,
    };
  });
  return { count: matches.length, candidates };
}

/** Runs on a resolved container. Follow the composed tree without leaving its document. */
export function composedMembership(this: Element, ...candidates: Node[]): boolean[] {
  if (!this.isConnected) throw new Error("Locator container detached");
  return candidates.map((candidate) => {
    if (candidate.ownerDocument !== this.ownerDocument || !candidate.isConnected) return false;
    let node: Node | null = candidate;
    for (let depth = 0; node; depth++) {
      if (node === this) return true;
      if (depth >= 4096) throw new Error("Locator ancestry exceeds limit");
      const slot: HTMLSlotElement | null = (node as Element | Text).assignedSlot;
      node = slot ?? node.parentNode ?? (node.nodeType === 11 ? (node as ShadowRoot).host : null);
    }
    return false;
  });
}
