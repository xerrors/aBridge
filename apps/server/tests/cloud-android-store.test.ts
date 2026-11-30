import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { CloudAndroidStore, isCloudAndroidCarrier } from "../src/cloud-android-store.js";

function fixture(path = ":memory:") {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS devices(
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id),
      kind TEXT NOT NULL DEFAULT 'computer', platform TEXT NOT NULL DEFAULT 'android',
      credential_version INTEGER NOT NULL DEFAULT 1, revoked_at REAL
    );
    INSERT OR IGNORE INTO users VALUES ('alice'), ('bob');
    INSERT OR IGNORE INTO devices(id,owner_id) VALUES ('phone-a','alice'), ('phone-b','alice'), ('phone-c','bob');
  `);
  return { db, cloud: new CloudAndroidStore(db) };
}

test("cloud workspaces require enrolled handset identity and prevent binding swaps", () => {
  const { db, cloud } = fixture();
  try {
    assert.throws(() => cloud.requestProvision("alice", "phone-a"), { code: "not_found" });
    assert.throws(() => cloud.authorizeHandset("bob", "phone-a"), { code: "not_found" });
    cloud.authorizeHandset("alice", "phone-a");
    cloud.authorizeHandset("alice", "phone-b");
    const workspace = cloud.requestProvision("alice", "phone-a");
    assert.equal(workspace.status, "provisioning");
    assert.deepEqual(cloud.requestProvision("alice", "phone-a"), workspace);
    assert.equal(cloud.getForHandset("alice", "phone-b"), undefined);
    assert.equal(cloud.getForHandset("bob", "phone-a"), undefined);
    assert.throws(() => cloud.requestProvision("alice", "phone-b"), { code: "workspace_conflict" });
    assert.throws(() => cloud.requestRelease(workspace.id, "alice", "phone-b"), { code: "not_found" });
    db.exec("UPDATE devices SET credential_version=2 WHERE id='phone-a'");
    assert.equal(cloud.getForHandset("alice", "phone-a"), undefined);
    assert.throws(() => cloud.requestProvision("alice", "phone-a"), { code: "not_found" });
    cloud.authorizeHandset("alice", "phone-a");
    assert.deepEqual(cloud.requestProvision("alice", "phone-a"), workspace);
    db.exec("UPDATE devices SET revoked_at=1 WHERE id='phone-a'");
    assert.throws(() => cloud.requestRelease(workspace.id, "alice", "phone-a"), { code: "not_found" });
    const release = cloud.requestOperatorRelease(workspace.id);
    assert.equal(release.status, "releasing");
    assert.deepEqual(cloud.requestOperatorRelease(workspace.id), release);
    const released = cloud.complete(workspace.id, release.operation_id!);
    assert.deepEqual(cloud.requestOperatorRelease(workspace.id), released);
    assert.notEqual(cloud.requestProvision("alice", "phone-b").id, workspace.id);
  } finally {
    db.close();
  }
});

test("lifecycle intents persist across restarts and retired carrier IDs stay classified", () => {
  const directory = mkdtempSync(join(tmpdir(), "abr-cloud-store-"));
  const path = join(directory, "server.sqlite");
  const first = fixture(path);
  try {
    first.cloud.authorizeHandset("alice", "phone-a");
    const created = first.cloud.requestProvision("alice", "phone-a");
    const provision = created.operation_id!;
    const carrier = first.cloud.reserveCarrier(created.id, provision);
    assert.equal(first.cloud.reserveCarrier(created.id, provision), carrier);
    assert.equal(isCloudAndroidCarrier(first.db, "phone-a"), false);
    assert.throws(() => first.cloud.complete(created.id, provision), { code: "workspace_conflict" });
    first.db.prepare("INSERT INTO devices(id,owner_id) VALUES (?,'alice')").run(carrier);
    assert.throws(() => first.cloud.authorizeHandset("alice", carrier), { code: "not_found" });

    const reopened = fixture(path);
    try {
      const { db, cloud } = reopened;
      assert.equal(cloud.getForHandset("alice", "phone-a")?.operation_id, provision);
      assert.equal(cloud.complete(created.id, provision).status, "running");
      const stop = cloud.requestStop(created.id, "alice", "phone-a");
      assert.deepEqual(cloud.requestStop(created.id, "alice", "phone-a"), stop);
      assert.equal(cloud.complete(created.id, stop.operation_id!).status, "stopped");
      assert.equal(cloud.requestProvision("alice", "phone-a").status, "stopped");

      const restore = cloud.requestRestore(created.id, "alice", "phone-a");
      const replacement = cloud.reserveCarrier(created.id, restore.operation_id!);
      assert.notEqual(replacement, carrier);
      const release = cloud.requestRelease(created.id, "alice", "phone-a");
      assert.deepEqual(cloud.requestRelease(created.id, "alice", "phone-a"), release);
      assert.throws(() => cloud.complete(created.id, restore.operation_id!), { code: "workspace_conflict" });
      assert.throws(() => cloud.requestProvision("alice", "phone-a"), { code: "workspace_conflict" });
      assert.equal(cloud.complete(created.id, release.operation_id!).status, "released");
      assert.equal(cloud.getForHandset("alice", "phone-a"), undefined);
      assert.equal(isCloudAndroidCarrier(db, carrier), true);
      assert.equal(isCloudAndroidCarrier(db, replacement), true);
      assert.notEqual(cloud.requestProvision("alice", "phone-a").id, created.id);
    } finally {
      reopened.db.close();
    }
  } finally {
    first.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
