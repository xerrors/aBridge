import assert from "node:assert/strict";
import { test } from "node:test";
import {
  collectSemantic,
  createSemanticBaseline,
  matchesSemantic,
  regionsForElements,
  selectSemantic,
} from "../src/semantic.ts";

function ax(id, role, name, { children, properties, value, ...details } = {}) {
  return {
    nodeId: String(id),
    backendDOMNodeId: id,
    role: { value: role },
    name: { value: name },
    ...(children && { childIds: children.map(String) }),
    ...(properties && {
      properties: Object.entries(properties).map(([name, value]) => ({ name, value: { value } })),
    }),
    ...(value !== undefined && { value: { value } }),
    ...details,
  };
}

function compare(previous, page, options = {}) {
  return selectSemantic(page, {
    view: "preview",
    baseline: createSemanticBaseline(previous),
    current: createSemanticBaseline(page),
    ...options,
  });
}

test("preview favors the main form and a snapshot preserves AX sibling order", () => {
  const page = collectSemantic([
    ax(1, "RootWebArea", "New Project", { children: [2, 4] }),
    ax(2, "navigation", "GitLab navigation", { children: [3] }),
    ax(4, "main", "New Project", { children: [5] }),
    ax(3, "link", "Dashboard"),
    ax(5, "form", "", { children: [6, 7, 8, 9] }),
    ax(6, "heading", "Create blank project"),
    ax(9, "button", "Create project", { properties: { disabled: true } }),
    ax(8, "textbox", "Project slug"),
    ax(7, "textbox", "Project name", { properties: { required: "true" } }),
  ]);
  const preview = selectSemantic(page, { view: "preview" });
  assert.equal(preview.candidates[0].item.name, "Project name");
  assert.equal(preview.candidates[0].item.required, true);
  assert.equal(preview.regions.find((region) => region.role === "form").name, "Create blank project");
  const snapshot = selectSemantic(page, { view: "snapshot" });
  assert.deepEqual(
    snapshot.candidates.map(({ backendNodeId }) => backendNodeId),
    [3, 7, 8, 9],
  );
});

test("the primary project link precedes focused document and search controls in site chrome", () => {
  const page = collectSemantic([
    ax(1, "RootWebArea", "Projects", { children: [2, 5, 7], properties: { focusable: true, focused: true } }),
    ax(2, "banner", "GitLab", { children: [3] }),
    ax(3, "form", "Search", { children: [4] }),
    ax(4, "searchbox", "Search GitLab", { properties: { focused: true } }),
    ax(5, "navigation", "GitLab navigation", { children: [6] }),
    ax(6, "link", "Dashboard"),
    ax(7, "main", "Projects", { children: [8, 9] }),
    ax(8, "generic", "Project options", { description: { value: "Project options" } }),
    ax(9, "link", "New project"),
  ]);
  assert.equal(selectSemantic(page, { view: "preview" }).candidates[0].item.name, "New project");
});

test("a newly appeared navigation submenu precedes its action target even in a full preview", () => {
  const page = ({ submenu = false, busy = false, header = false, mainName = "Products" } = {}) => {
    const productIds = busy ? Array.from({ length: 20 }, (_, i) => 100 + i) : [];
    return collectSemantic([
      ...(header ? [ax(20, "banner", "Shop")] : []),
      ax(1, "navigation", "Departments", { children: [2] }),
      ax(2, "menu", "Catalog", { children: submenu ? [3, 4, 5] : [3, 4] }),
      ax(3, "menuitem", "Sale"),
      ax(4, "menuitem", "Categories"),
      ...(submenu ? [ax(5, "menu", "Categories", { children: [6] }), ax(6, "menuitem", "Accessories")] : []),
      ax(7, "main", mainName, { children: [8, ...productIds] }),
      ax(8, "combobox", "Sort By"),
      ...productIds.map((id) => ax(id, "button", `View product ${id}`)),
    ]);
  };
  const before = page();
  const opened = page({ submenu: true });
  const busy = page({ submenu: true, busy: true });
  const target = { targetBackendNodeId: 4 };
  const changes = compare(before, opened, target);
  assert.equal(changes.view, "changes");
  assert.deepEqual(
    changes.candidates.map(({ backendNodeId }) => backendNodeId),
    [6, 4],
  );
  const preview = compare(before, busy, target);
  assert.equal(preview.view, "preview");
  assert.deepEqual(
    preview.candidates.slice(0, 2).map(({ backendNodeId }) => backendNodeId),
    [6, 4],
  );

  const renumbered = page({ submenu: true, busy: true, header: true });
  const submenuId = (state) => state.regions.find(({ name }) => name === "Categories").id;
  assert.notEqual(submenuId(opened), submenuId(renumbered));
  const stable = compare(opened, renumbered, target);
  assert.equal(stable.view, "preview");
  assert.equal(stable.candidates[0].backendNodeId, 4);

  for (const result of [
    selectSemantic(opened, { ...target, view: "preview", current: createSemanticBaseline(opened) }),
    compare(before, opened, { ...target, current: undefined }),
    compare(before, opened, { ...target, viewport: new Set() }),
    compare(before, page({ submenu: true, mainName: "Another page" }), target),
  ]) {
    assert.equal(result.view, "preview");
    assert.equal(result.candidates[0].backendNodeId, 4);
  }
});

test("a navigation action prioritizes new menu items inside an existing menu and list item", () => {
  const page = ({ opened = false, busy = false } = {}) => {
    const productIds = busy ? Array.from({ length: 30 }, (_, i) => 100 + i) : [];
    return collectSemantic([
      ax(9, "navigation", "Account", { children: [10] }),
      ax(10, "menu", "Account options", { children: opened ? [11, 12] : [11] }),
      ax(11, "menuitem", "Profile"),
      ...(opened ? [ax(12, "menuitem", "Preferences")] : []),
      ax(1, "navigation", "Departments", { children: [2, 3, 8] }),
      ax(2, "button", "Categories"),
      ax(3, "menu", "Catalog", { children: [4] }),
      ax(4, "listitem", "Departments", { children: opened ? [5, 7, 19, 6] : [5] }),
      ax(5, "menuitem", "Sale"),
      ...(opened
        ? [
            ax(7, "menuitemradio", "Coming soon", { properties: { disabled: true } }),
            ax(19, "button", "Other options"),
            ax(6, "menuitemcheckbox", "Accessories"),
          ]
        : []),
      ax(8, "searchbox", "Find departments"),
      ax(13, "main", "Products", { children: [14, ...productIds] }),
      ax(14, "combobox", "Sort By"),
      ...productIds.map((id) => ax(id, "button", `View product ${id}`)),
    ]);
  };
  const before = page();
  const opened = page({ opened: true });
  const busy = page({ opened: true, busy: true });
  const target = { targetBackendNodeId: 2 };
  const changes = compare(before, opened, target);
  assert.equal(changes.view, "changes");
  assert.deepEqual(
    changes.candidates.slice(0, 2).map(({ item, backendNodeId }) => [backendNodeId, item.change]),
    [
      [6, "added"],
      [2, undefined],
    ],
  );
  const preview = compare(before, busy, target);
  assert.equal(preview.view, "preview");
  assert.deepEqual(
    preview.candidates.slice(0, 2).map(({ backendNodeId }) => backendNodeId),
    [6, 2],
  );
  assert.equal(compare(before, busy, { targetBackendNodeId: 8 }).candidates[0].backendNodeId, 8);
  assert.equal(compare(before, busy, { ...target, viewport: new Set() }).candidates[0].backendNodeId, 2);
});

test("menus inherit dialog and alert priority and standalone menus retain priority", () => {
  const page = collectSemantic([
    ax(1, "navigation", "Departments", { children: [2, 4, 7] }),
    ax(2, "menu", "Catalog", { children: [3] }),
    ax(3, "menuitem", "Sale"),
    ax(4, "dialog", "Choose a department", { children: [5] }),
    ax(5, "menu", "Departments", { children: [6] }),
    ax(6, "menuitem", "Tools"),
    ax(7, "alert", "Choose another department", { children: [8] }),
    ax(8, "menu", "Other departments", { children: [9] }),
    ax(9, "menuitem", "Garden"),
    ax(10, "banner", "Account", { children: [11] }),
    ax(11, "menu", "Account options", { children: [12] }),
    ax(12, "menuitem", "Sign out"),
    ax(13, "main", "Products", { children: [14] }),
    ax(14, "combobox", "Sort By"),
  ]);
  assert.deepEqual(
    selectSemantic(page, { view: "preview" }).candidates.map(({ backendNodeId }) => backendNodeId),
    [7, 9, 6, 12, 14, 3],
  );
});

test("a field query drops its AX label while retaining independent text with the same wording", () => {
  const page = collectSemantic([
    ax(1, "form", "Create project", { children: [2, 4, 5] }),
    ax(2, "generic", "", { ignored: true, children: [3] }),
    ax(3, "StaticText", "Project name:"),
    ax(4, "textbox", "Project name", {
      name: {
        value: "Project name",
        sources: [
          { nativeSource: "labelfor", nativeSourceValue: { relatedNodes: [{ backendDOMNodeId: 2 }] } },
        ],
      },
    }),
    ax(5, "StaticText", "Project name"),
  ]);
  const matches = page.candidates.filter((candidate) => matchesSemantic(candidate, ["project name"]));
  assert.deepEqual(
    matches.map(({ backendNodeId }) => backendNodeId),
    [4, 5],
  );
});

test("a query preserves named list parents for identical controls and removes repeated control text", () => {
  const products = (firstName = "iPhone 17") =>
    collectSemantic([
      ax(1, "list", "Products", { children: [2, 6] }),
      ax(2, "listitem", "", { children: [3, 4] }),
      ax(3, "heading", firstName),
      ax(4, "button", "Add to cart", { children: [5] }),
      ax(5, "StaticText", "Add to cart"),
      ax(6, "listitem", "", { children: [7, 8] }),
      ax(7, "heading", "MacBook Air"),
      ax(8, "button", "Add to cart"),
    ]);
  const page = products();
  const matches = page.candidates.filter((candidate) => matchesSemantic(candidate, ["add to cart"]));
  assert.deepEqual(
    matches.map(({ backendNodeId }) => backendNodeId),
    [4, 8],
  );
  assert.deepEqual(
    regionsForElements(page.regions, matches).map(({ name }) => name),
    ["Products", "iPhone 17", "MacBook Air"],
  );
  const updated = compare(page, products("iPhone 18"));
  assert.equal(updated.regions.find(({ name }) => name === "iPhone 18").change, "updated");
});

test("AX control names and nearby text retain their content", () => {
  const page = collectSemantic([
    ax(1, "navigation", "Catalog", { children: [2, 5, 6, 8] }),
    ax(2, "button", "\uE608 Women", { children: [3] }),
    ax(3, "generic", "", { ignored: true, children: [4] }),
    ax(4, "StaticText", "Women"),
    ax(5, "StaticText", "Women"),
    ax(6, "link", "Sale \u{F0000}", { children: [7] }),
    ax(7, "StaticText", "Sale"),
    ax(8, "menuitem", "\uE609 Footwear \u{100000}", { children: [9, 10] }),
    ax(9, "StaticText", "Footwear"),
    ax(10, "StaticText", "", { description: { value: "Footwear" } }),
  ]);
  assert.deepEqual(
    page.candidates.map(({ backendNodeId, item }) => [backendNodeId, item.name]),
    [
      [2, "\uE608 Women"],
      [4, "Women"],
      [5, "Women"],
      [6, "Sale \u{F0000}"],
      [7, "Sale"],
      [8, "\uE609 Footwear \u{100000}"],
      [9, "Footwear"],
      [10, "Footwear"],
    ],
  );
});

test("a clipped AX control name leaves the full descendant label available", () => {
  const label = "Women".repeat(48);
  const page = collectSemantic([
    ax(1, "button", `\uE608 ${label}`, { children: [2] }),
    ax(2, "StaticText", label),
  ]);
  assert.equal(page.truncated, true);
  assert.equal(page.candidates[1]?.item.name, label);
});

test("retained text exposes its additional description or value", () => {
  const page = collectSemantic([
    ax(1, "button", "Catalog", { children: [2, 3, 4] }),
    ax(2, "StaticText", "Women", { description: { value: "Opens a new page" } }),
    ax(3, "StaticText", "Items", { value: 0 }),
    ax(4, "StaticText", "Archived", { value: false }),
  ]);
  assert.deepEqual(
    page.candidates.slice(1).map(({ item }) => [item.description, item.value]),
    [
      ["Opens a new page", undefined],
      [undefined, "0"],
      [undefined, "false"],
    ],
  );
});

test("conflicting AX parent links disable comparison", () => {
  const page = collectSemantic([
    ax(1, "button", "Women", { children: [3, 4] }),
    ax(2, "generic", "", { children: [3] }),
    ax(3, "StaticText", "Apparel"),
    ax(4, "generic", "", { parentId: "2", children: [5, 6] }),
    ax(5, "StaticText", "Accessories"),
    ax(6, "link", "Shop"),
    ax(7, "StaticText", "View catalog", { parentId: "6" }),
  ]);
  assert.equal(page.comparable, false);
  assert.deepEqual(
    page.candidates.map(({ backendNodeId }) => backendNodeId),
    [1, 3, 5, 6, 7],
  );
});

test("query uses full names and values, and protected or masked values leave no comparison trace", () => {
  const data = (secret) => [
    ax(1, "textbox", "Password", { properties: { protected: true }, value: secret, children: [2] }),
    ax(2, "StaticText", secret),
    ax(3, "textbox", "Masked", { value: "•••" }),
    ax(4, "textbox", "a".repeat(240) + " Unclipped name", { value: "Visible answer" }),
  ];
  const first = collectSemantic(data("secret-needle"));
  const second = collectSemantic(data("new longer secret"));
  assert.deepEqual(
    first.candidates.map(({ backendNodeId }) => backendNodeId),
    [1, 3, 4],
  );
  assert.equal(first.candidates[0].item.value, undefined);
  assert.equal(first.candidates[1].item.value, undefined);
  assert.equal(
    first.candidates.some((candidate) => matchesSemantic(candidate, ["secret-needle"])),
    false,
  );
  assert.ok(matchesSemantic(first.candidates[2], ["unclipped name"]));
  assert.ok(matchesSemantic(first.candidates[2], ["visible answer"]));
  assert.deepEqual(createSemanticBaseline(first), createSemanticBaseline(second));
  const masked = collectSemantic(data("secret-needle"), { maskValues: true });
  assert.equal(
    masked.candidates.some((candidate) => matchesSemantic(candidate, ["visible answer"])),
    false,
  );
});

test("changes return current states, context and an alert ahead of a background update", () => {
  const form = (submitted) =>
    collectSemantic([
      ax(1, "main", "Create project", { children: submitted ? [2, 5, 7] : [2, 7] }),
      ax(2, "form", "New project", { children: [3, 4] }),
      ax(3, "textbox", "Project name", {
        value: submitted ? "Example" : "",
        properties: { focused: true, required: true, invalid: submitted ? "other" : "false" },
      }),
      ax(4, "button", "Create project", { properties: { disabled: !submitted } }),
      ...(submitted
        ? [ax(5, "alert", "", { children: [6] }), ax(6, "StaticText", "Name already in use")]
        : []),
      ax(7, "status", "", { children: [8] }),
      ax(8, "StaticText", submitted ? "10:02" : "10:01"),
    ]);
  const { view, candidates, regions } = compare(form(false), form(true), { targetBackendNodeId: 3 });
  assert.equal(view, "changes");
  assert.equal(candidates[0].item.name, "Name already in use");
  assert.equal(regions.find(({ role }) => role === "alert").change, "added");
  assert.equal(candidates.find(({ backendNodeId }) => backendNodeId === 3).item.invalid, true);
  assert.deepEqual(candidates.find(({ backendNodeId }) => backendNodeId === 4).item, {
    element_ref: "",
    role: "button",
    name: "Create project",
    region: "r2",
    change: "updated",
    disabled: false,
  });
});

test("a newly displayed dialog supplies its controls ahead of focused background content", () => {
  const page = (open) =>
    collectSemantic([
      ax(1, "main", "Settings", { children: open ? [2, 3] : [2] }),
      ax(2, "textbox", "Account name", { properties: { focused: true } }),
      ...(open
        ? [
            ax(3, "dialog", "Delete account?", { children: [4, 5] }),
            ax(4, "button", "Cancel"),
            ax(5, "button", "Confirm"),
          ]
        : []),
    ]);
  const diff = compare(page(false), page(true));
  assert.equal(diff.view, "changes");
  assert.deepEqual(
    diff.candidates.slice(0, 2).map(({ item }) => item.name),
    ["Cancel", "Confirm"],
  );
});

test("removal is counted in the current scope, and only surviving reorders are marked moved", () => {
  const rows = (ids) =>
    collectSemantic([
      ax(1, "list", "Projects", { children: ids }),
      ...ids.flatMap((id) => [
        ax(id, "listitem", `Project ${id}`, { children: [id + 10] }),
        ax(id + 10, "button", "Open project"),
      ]),
    ]);
  const removal = compare(rows([2, 3, 4]), rows([2, 4]));
  assert.equal(removal.view, "changes");
  assert.equal(removal.removed, 1);
  assert.ok(removal.candidates.every(({ backendNodeId, item }) => backendNodeId !== 13 && !item.change));
  const movement = compare(rows([2, 3, 4]), rows([4, 3, 2]));
  assert.equal(movement.view, "changes");
  assert.deepEqual(
    movement.regions.filter(({ change }) => change === "moved").map(({ name }) => name),
    ["Project 4", "Project 2"],
  );
});

test("missing coverage, large pages and replacement of the main region do not claim unchanged", () => {
  const old = collectSemantic([ax(1, "main", "Projects")]);
  assert.equal(compare(old, old).view, "unchanged");
  const partial = collectSemantic([ax(1, "main", "Projects", { children: [9] })]);
  assert.equal(createSemanticBaseline(partial), undefined);
  assert.equal(compare(old, partial).view, "preview");
  assert.equal(compare(old, collectSemantic([ax(2, "main", "Projects")])).view, "preview");
  assert.equal(
    createSemanticBaseline(
      collectSemantic(Array.from({ length: 2001 }, (_, i) => ax(i + 1, "button", `Button ${i}`))),
    ),
    undefined,
  );
  assert.equal(
    compare(old, old, { current: createSemanticBaseline(old, { text: "Other visible text" }) }).view,
    "preview",
  );
});

test("scroll previews prioritize controls in view even when the AX tree did not change", () => {
  const page = collectSemantic([
    ax(1, "main", "Products", { children: [2, 3] }),
    ax(2, "button", "Top"),
    ax(3, "button", "Bottom"),
  ]);
  const result = compare(page, page, { viewport: new Set([3]) });
  assert.equal(result.view, "preview");
  assert.equal(result.candidates[0].item.name, "Bottom");
});

test("editing an ungrouped field keeps the neighboring submit action available", () => {
  const page = (value) => collectSemantic([ax(1, "textbox", "Email", { value }), ax(2, "button", "Submit")]);
  const feedback = compare(page(""), page("example"), { targetBackendNodeId: 1 });
  assert.equal(feedback.view, "preview");
  assert.ok(feedback.candidates.some(({ item }) => item.name === "Submit"));
});
