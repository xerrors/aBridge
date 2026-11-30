import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createServer } from "../src/server.js";

test("a cloud carrier is unavailable to legacy MCP, device management, and tasks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "abridge-cloud-legacy-"));
  const dbPath = join(dir, "server.db");
  const server = await createServer({ dbPath, port: 0 });
  try {
    const owner = await server.store.createUser("fixture-owner", "fixture-password-123");
    const { device: handset } = server.store.createDevice(owner.id, "Physical phone", ["screen", "input"]);
    server.store.updateDeviceMetadata(handset.id, handset.credential_version, handset.epoch, {
      platform: "android",
      version: "fixture",
    });
    const cloud = server.store.cloudAndroid;
    cloud.authorizeHandset(owner.id, handset.id);
    const workspace = cloud.requestProvision(owner.id, handset.id);
    assert.ok(workspace.operation_id);
    const carrier = cloud.reserveCarrier(workspace.id, workspace.operation_id);

    // Simulate a future runtime registering its reserved carrier identity.
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(
        `INSERT INTO devices(id,owner_id,name,capabilities,token_digest,credential_version,epoch,created_at,kind,platform)
         VALUES(?,?,?,?,?,1,0,?,'computer','android')`,
      ).run(
        carrier,
        owner.id,
        "Cloud carrier fixture",
        '["screen","input"]',
        "fixture-digest",
        Date.now() / 1000,
      );
    } finally {
      db.close();
    }
    const { key, agentConnection } = server.store.createAgentConnection(owner.id, "Legacy agent", {
      mode: "all",
      capabilities: ["screen", "input"],
      overrides: [],
    });
    const staleSession = server.store.createSession(
      agentConnection,
      carrier,
      ["screen", "input"],
      Date.now() / 1000 + 30,
    );
    const operationId = "op_test1234";
    server.store.createOperation({
      id: operationId,
      owner_id: owner.id,
      agent_connection_id: agentConnection.id,
      device_id: carrier,
      session_id: staleSession.id,
      tool: "computer_observe",
      request_hash: "fixture-request",
      key_hash: null,
      epoch: 0,
    });
    const url = await server.start();
    const rpc = async (name: string, args: Record<string, unknown> = {}) => {
      const response = await fetch(url + "/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer " + key,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      assert.equal(response.status, 200);
      const { result } = (await response.json()) as {
        result: { isError?: boolean; content: { text: string }[] };
      };
      return { isError: result.isError, value: JSON.parse(result.content[0]!.text) };
    };
    const devices = (await rpc("devices_list")).value.devices as { id: string }[];
    assert.deepEqual(
      devices.map((device) => device.id),
      [handset.id],
    );
    for (const [name, args] of [
      ["device_get", { device_id: carrier }],
      ["session_open", { device_id: carrier, capabilities: ["screen"] }],
      ["computer_observe", { session_id: staleSession.id, desktop: true }],
      ["session_close", { session_id: staleSession.id }],
      ["operation_status", { operation_id: operationId }],
    ] as const) {
      const result = await rpc(name, args);
      assert.equal(result.isError, true, name);
      assert.equal(result.value.error.code, "not_found", name);
    }

    const admin = { host: "localhost", authorization: "Bearer " + server.adminToken };
    const user = { host: "localhost", cookie: "abridge_session=" + server.store.createLogin(owner.id) };
    const list = await server.app.inject({ method: "GET", url: "/api/devices", headers: user });
    assert.equal(list.statusCode, 200);
    assert.deepEqual(
      list.json<{ devices: { id: string }[] }>().devices.map(({ id }) => id),
      [handset.id],
    );
    const overview = await server.app.inject({ method: "GET", url: "/api/admin/overview", headers: admin });
    assert.equal(overview.statusCode, 200);
    assert.deepEqual(
      overview
        .json<{ users: { id: string; devices: { id: string }[] }[] }>()
        .users.find(({ id }) => id === owner.id)
        ?.devices.map(({ id }) => id),
      [handset.id],
    );
    const send = (path: string, payload: Record<string, unknown>, headers: Record<string, string>) =>
      server.app.inject({ method: "POST", url: path, payload, headers });
    for (const action of ["stop", "revoke", "credentials"])
      assert.equal((await send(`/api/devices/${carrier}/${action}`, {}, user)).statusCode, 404);
    const task = { request_id: "cloud-carrier", prompt: "查看时钟" };
    assert.equal((await send(`/api/admin/devices/${carrier}/chat`, task, admin)).statusCode, 404);
    assert.equal(
      (await send("/api/tasks", { ...task, recipient_id: owner.id, device_id: carrier }, user)).statusCode,
      404,
    );
    assert.equal(
      (await send("/api/tasks", { ...task, recipient_id: owner.id, device_id: handset.id }, user)).statusCode,
      201,
    );
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
