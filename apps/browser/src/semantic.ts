import type { BrowserElement, BrowserObservationView, BrowserRegion } from "@abridge/protocol";
import { DOCUMENT_INPUT_ACTIONS } from "./page-tools.js";
import type { AXNode } from "./task-tabs.js";

export interface SemanticCandidate {
  item: BrowserElement;
  backendNodeId: number;
  searchText?: string;
  digest?: string;
}

export interface SemanticPage {
  candidates: SemanticCandidate[];
  regions: BrowserRegion[];
  regionIdentity: Map<string, { key: string; digest: string }>;
  truncated: boolean;
  comparable: boolean;
}

interface SemanticEntry {
  digest: string;
  parent?: string;
  flags?: Pick<BrowserElement, "disabled" | "selected" | "focused" | "invalid" | "required">;
}

export interface SemanticBaseline {
  elements: Map<number, SemanticEntry>;
  regions: Map<string, SemanticEntry>;
  mainRegions: string[];
  evidence: string;
}

interface SemanticSelectionOptions {
  view: "snapshot" | "preview";
  baseline?: SemanticBaseline;
  current?: SemanticBaseline;
  targetBackendNodeId?: number;
  viewport?: ReadonlySet<number>;
}

interface SemanticSelection {
  view: BrowserObservationView;
  candidates: SemanticCandidate[];
  regions: BrowserRegion[];
  removed?: number;
}

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "treeitem",
  "option",
  "disclosuretriangle",
  "listbox",
  "scrollbar",
  "gridcell",
]);
const FIELD_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton", "password", "passwordtext"]);
const REGION_ROLES = new Set([
  "alert",
  "alertdialog",
  "article",
  "banner",
  "cell",
  "columnheader",
  "complementary",
  "contentinfo",
  "dialog",
  "form",
  "grid",
  "gridcell",
  "group",
  "heading",
  "list",
  "listbox",
  "listitem",
  "log",
  "main",
  "menu",
  "menubar",
  "navigation",
  "region",
  "row",
  "rowgroup",
  "rowheader",
  "search",
  "status",
  "table",
  "toolbar",
  "tree",
  "treegrid",
]);
const RECORD_ROLES = new Set(["article", "listitem", "row"]);
const CELL_ROLES = new Set(["cell", "columnheader", "gridcell", "rowheader"]);
const LIVE_ROLES = new Set(["alert", "status", "log"]);
const MAX_LABEL_CHARS = 240;
const MAX_BASELINE_ENTRIES = 2000;

interface AXEntry {
  node: AXNode;
  role: string;
  properties: Record<string, unknown>;
  name: string;
  description: string;
  parent?: AXEntry;
  children: AXEntry[];
  hidden?: boolean;
  masked?: boolean;
  heading?: string;
  text?: string;
  region?: string;
  textOwner?: string;
  fieldScope?: AXEntry;
  labelText?: boolean;
  labelNames?: Set<string>;
}

function checked(value: unknown) {
  return value === true || value === "true";
}

function fingerprint(...parts: unknown[]) {
  const source = JSON.stringify(parts);
  // Store fingerprints instead of retaining text, URLs or field values in cache entries.
  let hash = 2166136261;
  for (let index = 0; index < source.length; index++) {
    hash ^= source.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${source.length}:${(hash >>> 0).toString(36)}`;
}

function labelName(text: string) {
  return text
    .trim()
    .replace(/[\s:*]+$/u, "")
    .toLowerCase();
}

function relatedLabels(node: AXNode) {
  const ids: number[] = [];
  for (const source of node.name?.sources ?? []) {
    if (source.superseded) continue;
    const label = ["label", "labelfor", "labelwrapped"].includes(source.nativeSource ?? "");
    if (!label && source.attribute !== "aria-labelledby") continue;
    for (const relation of [source.value, source.nativeSourceValue, source.attributeValue]) {
      for (const target of relation?.relatedNodes ?? []) {
        if (typeof target.backendDOMNodeId === "number") ids.push(target.backendDOMNodeId);
      }
    }
  }
  return ids;
}

export function collectSemantic(nodes: readonly AXNode[], { maskValues = false } = {}): SemanticPage {
  const entries: AXEntry[] = nodes.map((node) => ({
    node,
    role: String(node.role?.value || "").toLowerCase(),
    properties: Object.fromEntries((node.properties ?? []).map(({ name, value }) => [name, value?.value])),
    name: String(node.name?.value || ""),
    description: String(node.description?.value || ""),
    children: [],
  }));
  const byId = new Map(entries.filter(({ node }) => node.nodeId).map((entry) => [entry.node.nodeId, entry]));
  let comparable = true;
  for (const entry of entries) {
    for (const id of entry.node.childIds ?? []) {
      const child = byId.get(id);
      if (child?.parent) {
        comparable = false;
      } else if (child) {
        child.parent = entry;
        entry.children.push(child);
      } else if (entry.role !== "statictext") {
        comparable = false;
      }
    }
  }
  for (const entry of entries) {
    if (entry.parent && entry.node.parentId && entry.node.parentId !== entry.parent.node.nodeId)
      comparable = false;
    if (entry.parent || !entry.node.parentId) continue;
    const parent = byId.get(entry.node.parentId);
    if (!parent) {
      comparable = false;
      continue;
    }
    entry.parent = parent;
    parent.children.push(entry);
  }

  const ordered: AXEntry[] = [];
  const fieldNames = new Map<AXEntry, Set<string>>();
  const labelNames = new Map<number, Set<string>>();
  const stack = entries.filter((entry) => !entry.parent).reverse();
  while (stack.length) {
    const entry = stack.pop()!;
    entry.hidden =
      entry.parent?.hidden ||
      entry.parent?.masked ||
      checked(entry.properties.hidden) ||
      entry.properties.inputType === "hidden";
    entry.masked =
      checked(entry.properties.protected) ||
      entry.properties.inputType === "password" ||
      entry.role === "password" ||
      entry.role === "passwordtext" ||
      (maskValues && (FIELD_ROLES.has(entry.role) || Boolean(entry.properties.editable)));
    if (entry.masked && entry.properties.editable && !FIELD_ROLES.has(entry.role)) {
      entry.name = "";
      entry.description = "";
    }
    entry.fieldScope = ["main", "form"].includes(entry.role) ? entry : entry.parent?.fieldScope;
    entry.labelText = entry.role === "labeltext" || entry.parent?.labelText;
    if (!entry.hidden && !entry.node.ignored && FIELD_ROLES.has(entry.role) && entry.name) {
      const name = labelName(entry.name);
      if (entry.fieldScope) {
        const labels = fieldNames.get(entry.fieldScope) ?? new Set();
        labels.add(name);
        fieldNames.set(entry.fieldScope, labels);
      }
      for (const id of relatedLabels(entry.node)) {
        const labels = labelNames.get(id) ?? new Set();
        labels.add(name);
        labelNames.set(id, labels);
      }
    }
    ordered.push(entry);
    for (let index = entry.children.length - 1; index >= 0; index--) stack.push(entry.children[index]);
  }
  if (ordered.length !== entries.length) comparable = false;

  // Section labels come from named AX nodes, headings and text within that section.
  for (let index = ordered.length - 1; index >= 0; index--) {
    const entry = ordered[index];
    if (entry.hidden) continue;
    if (!entry.node.ignored && entry.role === "heading") entry.heading = entry.name;
    if (!entry.node.ignored && (entry.role === "statictext" || CELL_ROLES.has(entry.role)))
      entry.text = entry.name;
    for (const child of entry.children) {
      const local = !REGION_ROLES.has(child.role) || ["heading", "group"].includes(child.role);
      if (local && child.heading && !entry.heading) entry.heading = child.heading;
      if (
        !entry.text &&
        child.text &&
        (local || (entry.role === "row" && CELL_ROLES.has(child.role))) &&
        (!INTERACTIVE_ROLES.has(entry.role) || entry.role === "link" || CELL_ROLES.has(entry.role))
      )
        entry.text = child.text;
    }
  }

  const candidates: SemanticCandidate[] = [];
  const regions: BrowserRegion[] = [];
  const regionIdentity: SemanticPage["regionIdentity"] = new Map();
  const seenRegionKeys = new Set<string>();
  let truncated = false;
  for (const entry of ordered) {
    const { node, role, properties } = entry;
    // A retained child still inherits context through ignored intermediate AX nodes.
    entry.region = entry.parent?.region;
    entry.textOwner = entry.parent?.textOwner;
    const backendNodeId = node.backendDOMNodeId;
    entry.labelNames =
      (backendNodeId ? labelNames.get(backendNodeId) : undefined) ?? entry.parent?.labelNames;
    if (entry.hidden || node.ignored) continue;

    const liveRole = properties.live === "assertive" ? "alert" : properties.live === "polite" ? "status" : "";
    const regionRole = REGION_ROLES.has(role) ? role : liveRole;
    const rowHeader = role === "row" ? entry.children.find((child) => child.role === "rowheader")?.text : "";
    const fallbackText = RECORD_ROLES.has(role) || CELL_ROLES.has(role) || LIVE_ROLES.has(regionRole);
    const regionName = entry.name || entry.heading || rowHeader || (fallbackText ? entry.text : "") || "";
    if (regionRole && (regionRole !== "group" || regionName)) {
      const id = `r${regions.length + 1}`;
      let key = node.backendDOMNodeId
        ? `${regionRole}:dom:${node.backendDOMNodeId}`
        : `${regionRole}:ax:${node.nodeId}`;
      if (seenRegionKeys.has(key) || (!node.backendDOMNodeId && !node.nodeId)) {
        comparable = false;
        key = id;
      }
      regions.push({
        id,
        role: regionRole,
        name: regionName.slice(0, MAX_LABEL_CHARS),
        ...(entry.region ? { parent: entry.region } : {}),
      });
      regionIdentity.set(id, { key, digest: fingerprint(regionRole, regionName) });
      seenRegionKeys.add(key);
      entry.region = id;
      if (regionName.length > MAX_LABEL_CHARS) truncated = true;
    }

    const description = entry.description;
    const name = entry.name || description;
    const textOwner = entry.textOwner;
    if (INTERACTIVE_ROLES.has(role)) entry.textOwner = name;
    if (FIELD_ROLES.has(role) && !entry.masked && node.value?.value)
      entry.textOwner = String(node.value.value);
    if (!backendNodeId) continue;
    const explicitlyLabelled =
      role === "generic" &&
      (Boolean(description) ||
        node.name?.sources?.some(
          (source) =>
            !source.superseded &&
            ["title", "aria-label", "aria-labelledby"].includes(source.attribute || "") &&
            source.value?.value,
        ));
    if (
      role !== "statictext" &&
      !INTERACTIVE_ROLES.has(role) &&
      !checked(properties.focusable) &&
      !properties.editable &&
      !explicitlyLabelled &&
      !FIELD_ROLES.has(role) &&
      !(liveRole && name) &&
      !(LIVE_ROLES.has(role) && name)
    )
      continue;
    if (role === "statictext") {
      const label = labelName(name);
      if (
        textOwner === name ||
        entry.labelNames?.has(label) ||
        (entry.labelText && entry.fieldScope && fieldNames.get(entry.fieldScope)?.has(label))
      )
        continue;
    }
    const rawValue = entry.masked ? "" : String(node.value?.value ?? "");
    const value = /^[●•◦∙·■▪*]+$/u.test(rawValue) ? "" : rawValue;
    const item: BrowserElement = { element_ref: "", role, name: name.slice(0, MAX_LABEL_CHARS) };
    if (entry.region) item.region = entry.region;
    if (role === "rootwebarea" || role === "webarea") item.available_actions = DOCUMENT_INPUT_ACTIONS;
    if (!entry.name && description) item.accessible_name = "";
    if (description && description !== name) item.description = description.slice(0, MAX_LABEL_CHARS);
    if (value) item.value = value.slice(0, MAX_LABEL_CHARS);
    if (
      name.length > MAX_LABEL_CHARS ||
      description.length > MAX_LABEL_CHARS ||
      value.length > MAX_LABEL_CHARS
    )
      truncated = true;
    for (const key of ["checked", "expanded", "selected", "disabled"] as const) {
      const state = properties[key] === "true" ? true : properties[key] === "false" ? false : properties[key];
      if (
        state === true ||
        ((key === "checked" || key === "expanded") && (state === false || state === "mixed"))
      )
        item[key] = state;
    }
    if (!item.available_actions && checked(properties.focused)) item.focused = true;
    if (checked(properties.required)) item.required = true;
    if (checked(properties.invalid) || ["grammar", "spelling", "other"].includes(String(properties.invalid)))
      item.invalid = true;
    if (checked(properties.readonly)) item.read_only = true;
    const url = role === "link" && typeof properties.url === "string" ? properties.url : "";
    candidates.push({
      item,
      backendNodeId,
      searchText: `${name}\n${description}\n${value}`.toLowerCase(),
      digest: fingerprint(
        name,
        description,
        value,
        url,
        role,
        item.checked,
        item.expanded,
        item.selected,
        item.disabled,
        item.focused,
        item.required,
        item.invalid,
        item.read_only,
      ),
    });
  }

  const hasTreeOrder = ordered.some((entry) => entry.parent);
  const unique = new Map<number, SemanticCandidate>();
  for (const candidate of candidates) {
    const previous = unique.get(candidate.backendNodeId);
    // A single actionable AX object takes precedence over text sharing its backend DOM id.
    if (!previous || (previous.item.role === "statictext" && candidate.item.role !== "statictext"))
      unique.set(candidate.backendNodeId, candidate);
  }
  const inOrder = candidates.filter((candidate) => unique.get(candidate.backendNodeId) === candidate);
  return {
    candidates: hasTreeOrder
      ? inOrder
      : [
          ...inOrder.filter(({ item }) => item.role !== "statictext"),
          ...inOrder.filter(({ item }) => item.role === "statictext"),
        ],
    regions,
    regionIdentity,
    truncated,
    comparable,
  };
}

export function matchesSemantic(candidate: SemanticCandidate, terms: readonly string[]): boolean {
  const { item } = candidate;
  const source =
    candidate.searchText ?? `${item.name}\n${item.description ?? ""}\n${item.value ?? ""}`.toLowerCase();
  return !terms.length || terms.some((term) => source.includes(term));
}

export function regionsForElements(
  regions: readonly BrowserRegion[],
  candidates: readonly SemanticCandidate[],
  required: readonly BrowserRegion[] = [],
): BrowserRegion[] {
  const byId = new Map(regions.map((region) => [region.id, region]));
  const selected = new Set<string>();
  const add = (id?: string) => {
    while (id && !selected.has(id)) {
      selected.add(id);
      id = byId.get(id)?.parent;
    }
  };
  for (const candidate of candidates) add(candidate.item.region);
  for (const region of required) add(region.id);
  return regions.filter((region) => selected.has(region.id));
}

export function createSemanticBaseline(
  page: SemanticPage,
  { text, title }: { text?: string; title?: string } = {},
): SemanticBaseline | undefined {
  if (!page.comparable || page.candidates.length + page.regions.length > MAX_BASELINE_ENTRIES) return;
  const elements = new Map<number, SemanticEntry>();
  const regions = new Map<string, SemanticEntry>();
  const mainRegions: string[] = [];
  for (const region of page.regions) {
    const { key, digest } = page.regionIdentity.get(region.id)!;
    const parent = region.parent ? page.regionIdentity.get(region.parent)?.key : undefined;
    regions.set(key, { digest, parent });
    if (region.role === "main") mainRegions.push(key);
  }
  for (const { item, backendNodeId, digest } of page.candidates) {
    const { element_ref, region, change, ...state } = item;
    const { disabled, selected, focused, invalid, required } = state;
    const flags = { disabled, selected, focused, invalid, required };
    elements.set(backendNodeId, {
      digest: digest ?? fingerprint(state),
      parent: region ? page.regionIdentity.get(region)?.key : undefined,
      flags,
    });
  }
  return { elements, regions, mainRegions, evidence: fingerprint(title, text) };
}

type Change = NonNullable<BrowserElement["change"]>;

function compareEntries<K>(previous: Map<K, SemanticEntry>, current: Map<K, SemanticEntry>) {
  const changes = new Map<K, Change>();
  const removed: K[] = [];
  const oldRanks = new Map<K, number>();
  const ranks = new Map<string | undefined, number>();
  for (const [key, old] of previous) {
    const entry = current.get(key);
    if (!entry) removed.push(key);
    else if (old.parent === entry.parent) {
      const rank = ranks.get(old.parent) ?? 0;
      oldRanks.set(key, rank);
      ranks.set(old.parent, rank + 1);
    }
  }
  ranks.clear();
  for (const [key, entry] of current) {
    const old = previous.get(key);
    if (!old) changes.set(key, "added");
    else if (old.parent !== entry.parent) changes.set(key, "moved");
    else {
      const rank = ranks.get(entry.parent) ?? 0;
      ranks.set(entry.parent, rank + 1);
      // Compare order among surviving siblings so insertion or deletion does not move the rest.
      if (rank !== oldRanks.get(key)) changes.set(key, "moved");
      else if (entry.digest !== old.digest) changes.set(key, "updated");
    }
  }
  return { changes, removed };
}

const CONTEXT_ROLES = new Set([
  "alert",
  "alertdialog",
  "article",
  "dialog",
  "form",
  "listitem",
  "menu",
  "row",
  "status",
]);
const INTERRUPTIONS = ["alert", "alertdialog", "dialog", "menu"];
const MENU_ITEM_ROLES = new Set(["menuitem", "menuitemcheckbox", "menuitemradio"]);
const AUXILIARY_REGIONS = new Set(["navigation", "banner", "contentinfo", "complementary"]);

interface SelectionContext {
  interruption?: number;
  navigation?: string;
  inMenu?: boolean;
  landmark?: "main" | "auxiliary";
  form?: boolean;
  status?: boolean;
  section: string;
}

export function selectSemantic(page: SemanticPage, options: SemanticSelectionOptions): SemanticSelection {
  const { view, baseline, current, targetBackendNodeId } = options;
  if (view === "snapshot") return { view, candidates: page.candidates, regions: page.regions };

  const comparable =
    !options.viewport &&
    baseline &&
    current &&
    baseline.mainRegions.length === current.mainRegions.length &&
    !baseline.mainRegions.some(
      (key, index) =>
        key !== current.mainRegions[index] ||
        baseline.regions.get(key)?.digest !== current.regions.get(key)?.digest,
    );
  const contexts = new Map<string, SelectionContext>();
  for (const region of page.regions) {
    const parent = region.parent ? contexts.get(region.parent) : undefined;
    const navigation = region.role === "navigation" ? region.id : parent?.navigation;
    let interruption = INTERRUPTIONS.indexOf(region.role);
    if (region.role === "menu" && navigation) {
      const key = page.regionIdentity.get(region.id)?.key;
      if (!comparable || !key || !current.regions.has(key) || baseline.regions.has(key)) interruption = -1;
    }
    contexts.set(region.id, {
      interruption:
        interruption < 0
          ? parent?.interruption
          : Math.min(interruption, parent?.interruption ?? interruption),
      navigation,
      inMenu: region.role === "menu" || parent?.inMenu,
      landmark:
        region.role === "main" ? "main" : AUXILIARY_REGIONS.has(region.role) ? "auxiliary" : parent?.landmark,
      form: region.role === "form" || parent?.form,
      status: region.role === "status" || parent?.status,
      section: CONTEXT_ROLES.has(region.role) || !parent ? region.id : parent.section,
    });
  }
  const contextFor = (id?: string) => (id ? contexts.get(id) : undefined);
  const target = page.candidates.find((candidate) => candidate.backendNodeId === targetBackendNodeId);
  const targetContext = contextFor(target?.item.region);
  const targetSection = targetContext?.section;
  const targetNavigation =
    target && INTERACTIVE_ROLES.has(target.item.role) && !FIELD_ROLES.has(target.item.role)
      ? targetContext?.navigation
      : undefined;
  const priorityCandidate = ({ item, backendNodeId }: SemanticCandidate) => {
    const context = contextFor(item.region);
    const field = FIELD_ROLES.has(item.role);
    const control = field || INTERACTIVE_ROLES.has(item.role);
    const auxiliary = context?.landmark === "auxiliary";
    if (context?.interruption !== undefined) return context.interruption;
    if (
      comparable &&
      targetNavigation &&
      context?.navigation === targetNavigation &&
      context.inMenu &&
      MENU_ITEM_ROLES.has(item.role) &&
      !item.disabled &&
      !baseline.elements.has(backendNodeId)
    )
      return INTERRUPTIONS.indexOf("menu");
    if (options.viewport?.has(backendNodeId)) return 4;
    if (item.invalid) return 4;
    if (control && item.focused && !auxiliary) return 5;
    if (backendNodeId === targetBackendNodeId) return 6;
    if (item.change && control && !auxiliary) return 7;
    if (field && context?.form && !auxiliary) return 8;
    if (control && (context?.landmark === "main" || (context?.form && !auxiliary))) return 9;
    if ((context?.status && !auxiliary) || item.role === "visualtarget") return 10;
    if (!auxiliary && (control || item.available_actions)) return 11;
    if (control) return 12;
    if (item.role === "generic") return 13;
    return 14;
  };
  const ranked = (candidates: readonly SemanticCandidate[]) =>
    candidates
      .map((candidate) => ({
        candidate,
        priority: priorityCandidate(candidate),
        related: targetSection !== undefined && contextFor(candidate.item.region)?.section === targetSection,
      }))
      .sort((a, b) => a.priority - b.priority || Number(b.related) - Number(a.related))
      .map(({ candidate }) => candidate);
  const highPriorityRegions = page.regions
    .filter((region) => ["alert", "alertdialog", "dialog", "main", "status"].includes(region.role))
    .sort(
      (a, b) => (contextFor(a.id)?.interruption ?? Infinity) - (contextFor(b.id)?.interruption ?? Infinity),
    )
    .slice(0, 4);
  const preview = () => ({ view, candidates: ranked(page.candidates), regions: page.regions });
  if (!comparable) return preview();

  const elementDiff = compareEntries(baseline.elements, current.elements);
  const regionDiff = compareEntries(baseline.regions, current.regions);
  const changes =
    elementDiff.changes.size +
    elementDiff.removed.length +
    regionDiff.changes.size +
    regionDiff.removed.length;
  if (!changes) {
    if (baseline.evidence !== current.evidence) return preview();
    const candidates = ranked(page.candidates).slice(0, 4);
    return {
      view: "unchanged",
      candidates,
      regions: regionsForElements(page.regions, candidates, highPriorityRegions),
    };
  }
  const size = Math.max(
    baseline.elements.size + baseline.regions.size,
    current.elements.size + current.regions.size,
  );
  if (changes > Math.max(8, size * 0.4)) return preview();

  const affected = new Set<string>();
  const oldParents = new Set<string>();
  for (const id of elementDiff.removed) {
    const parent = baseline.elements.get(id)?.parent;
    if (parent) oldParents.add(parent);
  }
  for (const id of regionDiff.removed) oldParents.add(id);
  for (let id of oldParents) {
    while (!current.regions.has(id)) {
      const parent = baseline.regions.get(id)?.parent;
      if (!parent) break;
      id = parent;
    }
    affected.add(id);
  }

  for (const candidate of page.candidates) {
    if (!elementDiff.changes.has(candidate.backendNodeId)) continue;
    // A div-only form has no region to bring its other controls into the result.
    if (!candidate.item.region && FIELD_ROLES.has(candidate.item.role)) return preview();
    const section = contextFor(candidate.item.region)?.section;
    const key = section && page.regionIdentity.get(section)?.key;
    if (key) affected.add(key);
  }
  const annotatedRegions = page.regions.map((region) => {
    const { key } = page.regionIdentity.get(region.id)!;
    const change = regionDiff.changes.get(key);
    if (change) affected.add(key);
    return change ? { ...region, change } : region;
  });
  const involved = new Set<string>();
  for (const region of annotatedRegions) {
    if (
      affected.has(page.regionIdentity.get(region.id)!.key) ||
      (region.parent && involved.has(region.parent))
    )
      involved.add(region.id);
  }
  const candidates = ranked(
    page.candidates.flatMap((candidate) => {
      const { item, backendNodeId } = candidate;
      const change = elementDiff.changes.get(backendNodeId);
      if (change) {
        const prior = baseline.elements.get(backendNodeId)?.flags;
        const active = { ...item, change };
        for (const flag of ["disabled", "selected", "focused", "invalid", "required"] as const)
          if (prior?.[flag] === true && active[flag] === undefined) active[flag] = false;
        return [{ ...candidate, item: active }];
      }
      const context = contextFor(item.region);
      if (
        item.focused ||
        item.invalid ||
        backendNodeId === targetBackendNodeId ||
        context?.interruption !== undefined
      )
        return [candidate];
      if (!item.region || !involved.has(item.region)) return [];
      // An edit should retain the other fields and submit action, not every help link and label.
      if (
        context?.form &&
        !FIELD_ROLES.has(item.role) &&
        (!INTERACTIVE_ROLES.has(item.role) || item.role === "link")
      )
        return [];
      return [candidate];
    }),
  );
  const required = annotatedRegions.filter((region) => region.change || highPriorityRegions.includes(region));
  if (!candidates.length && !required.length && !elementDiff.removed.length) return preview();
  return {
    view: "changes",
    candidates,
    regions: regionsForElements(annotatedRegions, candidates, required),
    ...(elementDiff.removed.length ? { removed: elementDiff.removed.length } : {}),
  };
}
