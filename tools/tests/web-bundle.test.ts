import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { dirname, resolve, win32 } from "node:path";

test("management console bundles one preact copy so icon libraries render", async () => {
  const mapPath = resolve("dist/server/web/app.js.map");
  const map = JSON.parse(await readFile(mapPath, "utf8")) as { sources: string[] };
  const marker = "/node_modules/preact/";
  for (const resolveSource of [resolve, win32.resolve]) {
    const copies = new Set<string>();
    let bundlesIcons = false;
    for (const source of map.sources) {
      const absolute = resolveSource(dirname(mapPath), source).replaceAll("\\", "/");
      const index = absolute.indexOf(marker);
      if (index >= 0) copies.add(absolute.slice(0, index + marker.length - 1));
      if (absolute.includes("/node_modules/lucide-preact/")) bundlesIcons = true;
    }
    assert.ok(bundlesIcons, "lucide-preact icons are part of the console bundle");
    assert.equal(copies.size, 1, `expected one preact copy, found: ${[...copies].join(", ")}`);
  }
});
