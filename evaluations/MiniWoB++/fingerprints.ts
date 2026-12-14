import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

export async function benchmarkFingerprints(): Promise<Record<string, string>> {
  const paths = new Map<string, string>();
  for (const directory of [import.meta.dirname, resolve(import.meta.dirname, "../shared")]) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".json"))) {
        paths.set(entry.name, join(directory, entry.name));
      }
    }
  }
  const fingerprints: Record<string, string> = {};
  for (const [name, path] of [...paths.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    fingerprints[name] = createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
  }
  return fingerprints;
}
