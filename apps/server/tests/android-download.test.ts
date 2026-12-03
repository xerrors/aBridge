import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../src/server.js";

const url = "/download/abridge-android.apk";

test("android apk download serves the published file and 404s without it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "abridge-apk-"));
  const server = await createServer({ dbPath: join(dir, "server.db"), port: 0 });
  try {
    const missing = await server.app.inject({ method: "GET", url });
    assert.equal(missing.statusCode, 404);
    const missingHead = await server.app.inject({ method: "HEAD", url });
    assert.equal(missingHead.statusCode, 404);

    await mkdir(join(dir, "downloads"), { recursive: true });
    const payload = Buffer.from("fixture-apk-payload");
    await writeFile(join(dir, "downloads", "abridge-android.apk"), payload);

    const head = await server.app.inject({ method: "HEAD", url });
    assert.equal(head.statusCode, 200);
    assert.equal(head.headers["content-type"], "application/vnd.android.package-archive");
    assert.equal(head.headers["content-length"], String(payload.length));
    assert.equal(head.headers["cache-control"], "private, no-store");
    assert.equal(head.body, "");

    const response = await server.app.inject({ method: "GET", url });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["content-type"], "application/vnd.android.package-archive");
    assert.equal(response.headers["content-disposition"], 'attachment; filename="abridge-android.apk"');
    assert.equal(response.headers["x-content-type-options"], "nosniff");
    assert.equal(response.rawPayload.toString(), payload.toString());
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
