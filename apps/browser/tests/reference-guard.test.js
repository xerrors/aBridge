import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";

const { outputFiles } = buildSync({
  entryPoints: [fileURLToPath(new URL("../src/reference-guard.ts", import.meta.url))],
  write: false,
  format: "iife",
  globalName: "referenceGuard",
  target: "chrome116",
  bundle: true,
});
const source = runInNewContext(`${outputFiles[0].text}\nreferenceGuard.captureReferenceGuard.toString()`);
const guard = runInNewContext(`(${source})`, { URL });
const doc = {
  baseURI: "https://shop.example/",
  defaultView: { getComputedStyle: (node) => node.style },
};

function element(name, attributes = {}, ...children) {
  const node = {
    localName: name,
    nodeType: 1,
    ownerDocument: doc,
    isConnected: true,
    style: { getPropertyValue: () => "" },
    get id() {
      return this.getAttribute("id") ?? "";
    },
    getAttribute(key) {
      return attributes[key] ?? null;
    },
    getRootNode: () => doc,
    matches(selector) {
      const names = [name];
      for (const [key, value] of Object.entries(attributes)) {
        names.push(`[${key}]`, `[${key}="${value}"]`, `${name}[${key}]`, `${name}[${key}="${value}"]`);
        for (const token of value.split(" ")) names.push(`[${key}~="${token}"]`);
      }
      return selector.split(",").some((part) => names.includes(part));
    },
    append(...nodes) {
      const items = nodes.map((child) =>
        typeof child === "string" ? { nodeType: 3, nodeValue: child, ownerDocument: doc } : child,
      );
      this.firstChild = items[0];
      items.forEach((child, index) => {
        child.parentElement = this;
        child.nextSibling = items[index + 1];
      });
    },
  };
  node.append(...children);
  return node;
}

test("a recycled table row changes the reference even when the click target stays the same", () => {
  const target = element("button", {}, "Add");
  const heading = element("th", { scope: "row" }, "Notebook");
  const row = element("tr", {}, heading, element("td", {}, target));
  element("tbody", { id: "products" }, row);

  const initial = guard.call(target);
  assert.match(initial, /^[a-f0-9]{16}$/);
  assert.equal(guard.call(target.firstChild), initial);
  assert.equal(guard.call(target), initial);
  heading.firstChild.nodeValue = "Pen";
  assert.notEqual(guard.call(target), initial);
});

test("the same label and target cannot retain an old reference after a record key or URL changes", () => {
  const itemKey = { "data-index": "5" };
  const href = { href: "/item?sku=5" };
  const link = element("a", href, "Pencil");
  const target = element("button", {}, "Remove");
  element("div", { role: "list" }, element("div", itemKey, link, target));

  const initial = guard.call(target);
  href.href = "/item?sku=6";
  assert.notEqual(guard.call(target), initial);
  href.href = "/item?sku=5";
  itemKey["data-index"] = "6";
  assert.notEqual(guard.call(target), initial);
});

test("field values and hidden or masked text do not participate in a record reference", () => {
  const password = { type: "password", value: "before" };
  const input = element("input", password);
  const hidden = element("span", { hidden: "" }, "private");
  const masked = element("span", {}, "private");
  masked.style.getPropertyValue = () => "disc";
  const button = element("button", {}, "Save");
  element("li", {}, element("span", {}, "Stored connection"), input, hidden, masked, button);
  const initial = guard.call(button);
  const field = guard.call(input);

  password.value = "after";
  hidden.firstChild.nodeValue = "changed";
  masked.firstChild.nodeValue = "changed";
  assert.equal(guard.call(button), initial);
  assert.equal(guard.call(input), field);
  assert.equal(guard.call(element("button", {}, "Outside a record")), null);
});
