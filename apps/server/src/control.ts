import { createHash, randomBytes } from "node:crypto";
import { addAbortListener } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import {
  CAPABILITIES,
  browserActSchema,
  browserEvaluateSchema,
  BROWSER_EVALUATE_DEFAULT_MS,
  BROWSER_EXEC_MAX_MS,
  BROWSER_EXEC_VALUE_PREVIEW_CHARS,
  browserLocateActSchema,
  PROTOCOL_VERSION,
  OPERATION_START_SECONDS,
  SESSION_IDLE_SECONDS,
  deviceCapabilities,
  deviceInteractionStateSchema,
  deviceMetadataSchema,
  deviceSummaryDetailsSchema,
  requiredCapabilities,
  supportedDeviceTools,
  operationFrameSchema,
  deviceCancelSchema,
  parseDeviceToolRequest,
  operationIdPattern,
  deviceErrorSchema,
  computerActionEffectSchema,
  type BrowserHostRequest,
  type OperationError,
  type DeviceView,
  type McpDeviceView,
  type ConnectionPreview,
  type SessionInfo,
  type ConnectionLoss,
  type Capability,
  type DeviceKind,
  type DeviceMetadata,
  type DeviceInteractionState,
  type DeviceTool,
} from "@abridge/protocol";
import { BrowserExecutions } from "./browser-execution.js";
import { deviceAccess, agentConnectionExpired, sessionDeadline } from "./policy.js";
import { Store } from "./store.js";
import {
  BridgeError,
  monotonicSeconds,
  nowSeconds,
  object,
  type DeviceConnection,
  type ControlSession,
  type Device,
  type DeviceTransport,
  type AgentConnection,
  type JsonObject,
  type Operation,
  type OperationResponse,
  type OperationState,
  type SessionState,
} from "./types.js";

const FINAL_STATES = new Set<OperationState>([
  "executed",
  "failed",
  "refused",
  "outcome_unknown",
  "cancelled",
]);
const safeId = /^[A-Za-z0-9_-]{1,100}$/;
const BROWSER_RECONNECT_SECONDS = 15;
function reportedCapabilities(kind: DeviceKind, values: JsonObject, interaction?: DeviceInteractionState) {
  const available = deviceCapabilities(kind);
  const screenBlocked = interaction !== undefined && interaction !== "ready";
  return Object.fromEntries(
    CAPABILITIES.map((cap) => [
      cap,
      values[cap] === true &&
        available.includes(cap) &&
        !(screenBlocked && (cap === "input" || cap === "screen")),
    ]),
  );
}
function requireLocalAccess(
  connection: Pick<DeviceConnection, "capabilities" | "interactionState" | "paused">,
  capabilities: Capability[],
) {
  if (connection.paused) throw new BridgeError("device_paused", "Resume access locally before continuing");
  if (capabilities.some((cap) => cap === "screen" || cap === "input")) {
    if (connection.interactionState === "locked")
      throw new BridgeError("device_locked", "Unlock the Android device before continuing", 409, {
        recovery: { action: "user_handoff" },
      });
    if (connection.interactionState === "screen_off")
      throw new BridgeError("screen_off", "Turn on the Android screen before continuing", 409, {
        recovery: { action: "user_handoff" },
      });
  }
  if (capabilities.some((cap) => !connection.capabilities[cap]))
    throw new BridgeError("capability_unavailable", "Local capability is disabled or unavailable");
}
interface Pending {
  operation: Operation;
  cancelledByCaller?: boolean;
  required: Capability[];
  promise: Promise<OperationResponse>;
  resolve(response: OperationResponse): void;
  output: { stdout: string; stderr: string };
  starts: { stdout: number; stderr: number };
  parentId?: string;
  scriptEvaluation?: boolean;
}
interface Cached {
  response: OperationResponse;
  required: Capability[];
  bytes: number;
  finished: number;
}
function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(sortedJson).join(",") + "]";
  if (object(value))
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map((key) => JSON.stringify(key) + ":" + sortedJson(value[key]))
        .join(",") +
      "}"
    );
  return JSON.stringify(value);
}

/** The only owner of connection/session/operation transitions and result publication. */
export class ControlService {
  private readonly browserExecutions = new BrowserExecutions();
  private readonly deviceConnections = new Map<string, DeviceConnection>();
  private readonly opening = new Set<{ deviceId: string; controller: AbortController }>();
  private readonly pending = new Map<string, Pending>();
  private readonly lastDisconnect = new Map<string, ConnectionLoss>();
  // Retain the last local policy across disconnects; offline status does not revoke completed results.
  private readonly localAccess = new Map<string, Pick<DeviceConnection, "capabilities" | "paused">>();
  private readonly cache = new Map<string, Cached>();
  private readonly attachQueues = new Map<string, Promise<unknown>>();
  private readonly stopping = new Map<string, number>();
  private readonly maintaining = new Set<string>();
  private cacheBytes = 0;
  private monitor: ReturnType<typeof setInterval> | undefined;
  private shuttingDown = false;
  constructor(
    readonly store: Store,
    private readonly now = nowSeconds,
    private readonly mono = monotonicSeconds,
    private readonly prepareBrowser?: (
      request: Omit<BrowserHostRequest, "browser_origin">,
      signal?: AbortSignal,
    ) => Promise<boolean>,
  ) {}

  start(): void {
    if (!this.monitor) {
      this.monitor = setInterval(() => {
        void this.tick();
      }, 1000);
      this.monitor.unref();
    }
  }
  private currentAgentConnection(agentConnection: AgentConnection): AgentConnection {
    const current = this.store.agentConnection(agentConnection.id);
    if (
      !current ||
      current.token_digest !== agentConnection.token_digest ||
      current.revoked_at !== null ||
      agentConnectionExpired(current, this.now())
    )
      throw new BridgeError("unauthorized", "Agent connection is expired or revoked", 401);
    return current;
  }
  authorizedDevice(agentConnection: AgentConnection, deviceId: string): Device {
    return this.requireDeviceAccess(agentConnection, deviceId).device;
  }
  private requireDeviceAccess(
    agentConnection: AgentConnection,
    deviceId: string,
    required: Capability[] = [],
  ) {
    const current = this.currentAgentConnection(agentConnection),
      device = this.store.device(deviceId);
    const grant = device?.owner_id === current.owner_id && deviceAccess(current, device);
    if (!device || !grant || grant.access !== "allowed")
      throw new BridgeError("not_found", "Device does not exist or is not granted", 404);
    if (required.some((cap) => !grant.capabilities.includes(cap)))
      throw new BridgeError("forbidden", "Requested capability is not granted", 403);
    return { current, device };
  }
  devices(agentConnection: AgentConnection): McpDeviceView[] {
    const current = this.currentAgentConnection(agentConnection);
    return this.store
      .devices(current.owner_id)
      .filter((device) => deviceAccess(current, device).access === "allowed")
      .map((device) => this.deviceView(device, current));
  }
  deviceView(device: Device): DeviceView;
  deviceView(device: Device, agentConnection: AgentConnection, includeDetails?: boolean): McpDeviceView;
  deviceView(
    device: Device,
    agentConnection?: AgentConnection,
    includeDetails = !agentConnection,
  ): DeviceView | McpDeviceView {
    const connection = this.deviceConnections.get(device.id),
      now = this.mono();
    const current = agentConnection ? this.currentAgentConnection(agentConnection) : undefined;
    const online =
      !!connection &&
      connection.credentialVersion === device.credential_version &&
      now - connection.heartbeatAt <= 30;
    const capabilities = current
      ? deviceAccess(current, device).capabilities
      : device.capabilities.filter((cap) => deviceCapabilities(device.kind).includes(cap)).sort();
    const available = Object.fromEntries(
      capabilities.map((cap) => [cap, !!(online && connection?.capabilities[cap] && !connection.paused)]),
    );
    const summary: Omit<DeviceView, "active_operations"> = {
      id: device.id,
      name: device.name,
      kind: device.kind,
      status: device.revoked_at !== null ? "revoked" : online ? "online" : "offline",
      paused: !!connection?.paused,
      ...(online && connection.interactionState ? { interaction_state: connection.interactionState } : {}),
      capabilities,
      available,
      available_tools: supportedDeviceTools(device.kind, device.platform).filter(
        (tool) =>
          tool !== "browser_api" && [...requiredCapabilities(tool, {})].every((cap) => available[cap]),
      ),
      platform: device.platform,
      version: device.version,
      ...(device.details
        ? { details: includeDetails ? device.details : deviceSummaryDetailsSchema.parse(device.details) }
        : {}),
      ...(includeDetails ? { owner_name: this.store.user(device.owner_id)?.username } : {}),
      last_seen: device.last_seen,
      created_at: device.created_at,
      ...(this.lastDisconnect.has(device.id) ? { last_disconnect: this.lastDisconnect.get(device.id) } : {}),
    };
    if (current) return { ...summary, input_occupied: this.inputOccupied(device.id) };
    return {
      ...summary,
      active_operations: [...this.pending.values()]
        .filter(({ operation }) => operation.device_id === device.id)
        .map(({ operation }) => operation.id),
    };
  }
  isLocalCapabilityBlocked(deviceId: string, capability: Capability): boolean {
    const observed = this.observedLocalAccess(deviceId);
    return !!observed && (observed.paused || !observed.capabilities[capability]);
  }
  private observedLocalAccess(
    deviceId: string,
  ): Pick<DeviceConnection, "capabilities" | "paused"> | undefined {
    return this.localAccess.get(deviceId) ?? this.store.browserLocalAccess(deviceId);
  }
  private recordLocalAccess(ticket: DeviceConnection): void {
    if (ticket.kind === "browser") {
      const observed = this.localAccess.get(ticket.deviceId);
      if (observed?.paused !== ticket.paused || observed.capabilities.browser !== ticket.capabilities.browser)
        this.store.recordBrowserLocalAccess(
          ticket.deviceId,
          ticket.paused,
          ticket.capabilities.browser === true,
        );
    }
    this.localAccess.set(ticket.deviceId, { capabilities: ticket.capabilities, paused: ticket.paused });
  }
  private requireDeviceAvailable(deviceId: string): void {
    if (this.shuttingDown) throw new BridgeError("server_stopping", "Server is stopping", 503);
    if (this.stopping.has(deviceId))
      throw new BridgeError("device_busy", "Device is stopping existing operations", 409);
  }
  private currentDeviceSocket(device: Device): DeviceConnection | undefined {
    const connection = this.deviceConnections.get(device.id);
    if (
      connection &&
      this.mono() - connection.heartbeatAt <= 30 &&
      device.revoked_at === null &&
      device.credential_version === connection.credentialVersion &&
      device.epoch === connection.epoch
    )
      return connection;
  }
  private readyConnection(deviceId: string, required: Capability[]): DeviceConnection {
    this.requireDeviceAvailable(deviceId);
    const device = this.store.device(deviceId);
    const connection = device && this.currentDeviceSocket(device);
    if (!connection)
      throw new BridgeError("device_offline", "Device is offline; no other device will be selected");
    requireLocalAccess(connection, required);
    return connection;
  }
  /** Include every authorized entry point and unfinished work, even after the MCP request returns. */
  installationBusy(installationId: string): boolean {
    return this.store
      .installationDevices(installationId)
      .some(
        ({ device_id }) =>
          [...this.opening].some((o) => o.deviceId === device_id) ||
          this.store.sessions(device_id).length > 0 ||
          !!this.deviceConnections.get(device_id)?.unconfirmed?.size ||
          [...this.pending.values()].some((p) => p.operation.device_id === device_id),
      );
  }

  async openSession(
    agentConnection: AgentConnection,
    deviceId: string,
    capabilities: Capability[],
    signal?: AbortSignal,
  ): Promise<ControlSession> {
    if (
      !capabilities.length ||
      new Set(capabilities).size !== capabilities.length ||
      capabilities.some((cap) => !CAPABILITIES.includes(cap))
    )
      throw new BridgeError("invalid_capabilities", "Select valid, unique capabilities", 422);
    const access = this.requireDeviceAccess(agentConnection, deviceId, capabilities);
    let { current } = access;
    const { device } = access;
    const opening = { deviceId, controller: new AbortController() };
    try {
      if (device.kind === "browser") {
        const installation = this.prepareBrowser && this.store.browserInstallation(deviceId);
        const hostRequest = installation && {
          ...installation,
          online: !!this.currentDeviceSocket(device),
          device_id: deviceId,
          host_context: agentConnection.hostContext,
          delegated: agentConnection.token_digest === null,
        };
        if (hostRequest && this.prepareBrowser) {
          // Publish before the first await. Keep the entry until createSession has committed.
          this.opening.add(opening);
          const stop = opening.controller.signal;
          signal = signal ? AbortSignal.any([signal, stop]) : stop;
          for (let attempt = 0; ; attempt++) {
            signal?.throwIfAborted();
            this.requireDeviceAvailable(deviceId);
            const observed = this.observedLocalAccess(deviceId);
            if (observed) requireLocalAccess(observed, capabilities);
            if (await this.prepareBrowser(hostRequest, signal)) break;
            // The host encountered contention. Recheck grants before retrying the same installation.
            const latest = this.requireDeviceAccess(agentConnection, deviceId, capabilities);
            if (attempt >= 2 || latest.device.credential_version !== device.credential_version)
              throw new BridgeError("device_offline", "Browser host changed or is still busy", 409);
            hostRequest.online = !!this.currentDeviceSocket(latest.device);
          }
        }
        const live = await this.waitForLiveBrowser(
          agentConnection,
          deviceId,
          capabilities,
          device.credential_version,
          signal,
        );
        // Even probing the current socket can outlive the worker or the user's authorization.
        if (hostRequest && this.prepareBrowser) {
          if (!(await this.prepareBrowser({ ...hostRequest, verify_only: true }, signal)))
            throw new BridgeError("device_offline", "Browser host could not confirm authorization");
        }
        ({ current } = this.requireDeviceAccess(agentConnection, deviceId, capabilities));
        if (this.readyConnection(deviceId, capabilities) !== live)
          throw new BridgeError("device_offline", "Browser connection changed while opening the session");
      } else {
        this.readyConnection(deviceId, capabilities);
      }
      signal?.throwIfAborted();
      if (capabilities.includes("input") && this.inputOccupied(deviceId))
        throw new BridgeError(
          "desktop_busy",
          "Desktop input is occupied; close the existing session if you have its ID, or wait for input to be released",
          409,
          { input_occupied: true },
        );
      return this.store.createSession(
        current,
        deviceId,
        capabilities,
        sessionDeadline(current, this.now() + SESSION_IDLE_SECONDS),
      );
    } finally {
      this.opening.delete(opening);
    }
  }
  private async waitForLiveBrowser(
    agentConnection: AgentConnection,
    deviceId: string,
    capabilities: Capability[],
    credentialVersion: number,
    signal?: AbortSignal,
  ): Promise<DeviceConnection> {
    const deadline = this.mono() + BROWSER_RECONNECT_SECONDS;
    const timeout = AbortSignal.timeout(BROWSER_RECONNECT_SECONDS * 1000);
    const waitSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      while (this.mono() < deadline) {
        waitSignal.throwIfAborted();
        this.requireDeviceAvailable(deviceId);
        const { device } = this.requireDeviceAccess(agentConnection, deviceId, capabilities);
        if (device.credential_version !== credentialVersion)
          throw new BridgeError("device_offline", "Browser credentials changed while opening the session");
        const observed = this.observedLocalAccess(deviceId);
        if (observed) requireLocalAccess(observed, capabilities);
        const connection = this.currentDeviceSocket(device);
        if (connection && (await this.waitForBrowserProbe(connection, waitSignal)) && this.mono() < deadline)
          return connection;
        const remaining = deadline - this.mono();
        if (remaining > 0) await delay(Math.min(200, remaining * 1000), undefined, { signal: waitSignal });
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (!timeout.aborted) throw error;
    }
    throw new BridgeError("device_offline", "Browser did not reconnect; retry after it is online");
  }
  private async waitForBrowserProbe(connection: DeviceConnection, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const probe = this.confirmBrowserConnection(connection);
    if (!signal) return probe;
    // A cancelled request releases its wait. The shared probe can still serve other callers.
    const cancelled = Promise.withResolvers<never>();
    const listener = addAbortListener(signal, () => cancelled.reject(signal.reason));
    try {
      return await Promise.race([probe, cancelled.promise]);
    } finally {
      listener[Symbol.dispose]();
    }
  }
  private async confirmBrowserConnection(connection: DeviceConnection): Promise<boolean> {
    if (!connection.transport.probe)
      throw new BridgeError("device_offline", "Browser transport cannot verify the connection");
    const alive = await connection.transport.probe();
    if (this.deviceConnections.get(connection.deviceId) !== connection) return false;
    if (alive) return true;
    this.dropConnection(connection, "connection_lost", 4408);
    void connection.transport.close(4408, "Browser liveness check failed").catch(() => {});
    return false;
  }
  sessionInfo(session: ControlSession): SessionInfo {
    return {
      id: session.id,
      device_id: session.device_id,
      capabilities: session.capabilities,
      status: session.status === "active" && session.lease_until <= this.now() ? "expired" : session.status,
      lease_until: session.lease_until,
      server_time: this.now(),
    };
  }
  private inputOccupied(deviceId: string, exceptSessionId?: string): boolean {
    const now = this.now();
    return this.store
      .sessions(deviceId)
      .some(
        (session) =>
          session.id !== exceptSessionId &&
          session.lease_until > now &&
          session.capabilities.includes("input"),
      );
  }
  /** Only authorized activity renews a live session; retained results never revive ended sessions. */
  private renewSession(agentConnection: AgentConnection, sessionId: string): void {
    const session = this.store.session(sessionId),
      device = session && this.store.device(session.device_id),
      connection = device && this.deviceConnections.get(device.id);
    if (
      !session ||
      session.agent_connection_id !== agentConnection.id ||
      session.status !== "active" ||
      (session.lease_until <= this.now() &&
        ![...this.pending.values()].some((p) => p.operation.session_id === sessionId)) ||
      agentConnection.revoked_at !== null ||
      agentConnectionExpired(agentConnection, this.now()) ||
      !device ||
      !connection ||
      connection.paused ||
      this.mono() - connection.heartbeatAt > 30 ||
      session.capabilities.some(
        (cap) =>
          !deviceAccess(agentConnection, device).capabilities.includes(cap) || !connection.capabilities[cap],
      )
    )
      return;
    this.store.renewSession(sessionId, sessionDeadline(agentConnection, this.now() + SESSION_IDLE_SECONDS));
  }
  private operationResponse(
    agentConnection: AgentConnection,
    operation: Operation,
    response: OperationResponse,
  ): OperationResponse {
    this.renewSession(this.currentAgentConnection(agentConnection), operation.session_id);
    const session = this.store.session(operation.session_id)!;
    return { ...response, session: this.sessionInfo(session) };
  }
  private operationKey(agentConnection: AgentConnection, sessionId: string, requested: string): string {
    return createHash("sha256")
      .update(JSON.stringify([agentConnection.id, sessionId, requested]))
      .digest("base64url");
  }
  private executionId(agentConnection: AgentConnection, sessionId: string, requested?: string): string {
    if (requested === undefined) {
      let id: string;
      do id = "op_" + randomBytes(6).toString("base64url");
      while (this.store.operation(id));
      return id;
    }
    if (!safeId.test(requested))
      throw new BridgeError("invalid_operation_id", "Invalid operation identifier", 422);
    if (operationIdPattern.test(requested)) {
      if (!this.store.operation(requested))
        throw new BridgeError(
          "invalid_operation_id",
          "Unknown operation_id; this format is reserved for returned IDs and cannot start or replay work",
          422,
        );
      const previous = this.authorizedOperation(agentConnection, requested);
      if (previous.session_id !== sessionId)
        throw new BridgeError(
          "operation_conflict",
          "A returned operation_id belongs to its original session; query its status before continuing",
        );
      return requested;
    }
    // Keep public IDs short. The full scoped key remains durable, so truncation
    // collisions cannot merge distinct writes or change an established retry ID.
    const keyHash = this.operationKey(agentConnection, sessionId, requested);
    const previous = this.store.operationForKey(keyHash);
    if (previous) return previous.id;
    let candidate = keyHash;
    let probe = 0;
    while (this.store.operation("op_" + candidate.slice(0, 8)))
      candidate = createHash("sha256")
        .update(keyHash + ":" + ++probe)
        .digest("base64url");
    return "op_" + candidate.slice(0, 8);
  }
  private authorizedSession(agentConnection: AgentConnection, id: string): ControlSession {
    this.currentAgentConnection(agentConnection);
    const session = this.store.session(id);
    if (!session || session.agent_connection_id !== agentConnection.id)
      throw new BridgeError("not_found", "Session does not exist or is not granted", 404);
    if (session.status === "expired" || (session.status === "active" && session.lease_until <= this.now()))
      throw new BridgeError("session_expired", "Idle session expired; open a new session", 409, {
        session: this.sessionInfo(session),
      });
    if (session.status !== "active") {
      if (this.deviceConnections.get(session.device_id)?.paused)
        throw new BridgeError("device_paused", "Resume access locally and open a new session");
      const reasons: Partial<Record<SessionState, string>> = {
        connection_lost: "session_connection_lost",
        connection_replaced: "session_connection_replaced",
        server_restarted: "session_server_restarted",
        revoked: "session_revoked",
      };
      throw new BridgeError(
        reasons[session.status] ?? "session_stopped",
        "Session ended; open a new session and observe before continuing. Never replay an unknown side effect",
        409,
        { session: this.sessionInfo(session) },
      );
    }
    return session;
  }
  async closeSession(agentConnection: AgentConnection, id: string): Promise<JsonObject> {
    const session = this.authorizedSession(agentConnection, id);
    await this.endSession(session, "Session closed");
    return { session_id: id, status: "stopped" };
  }
  /** Capabilities only grow; every check runs before the row changes. */
  updateSession(agentConnection: AgentConnection, id: string, capabilities: Capability[]): ControlSession {
    if (
      !capabilities.length ||
      new Set(capabilities).size !== capabilities.length ||
      capabilities.some((cap) => !CAPABILITIES.includes(cap))
    )
      throw new BridgeError("invalid_capabilities", "Select valid, unique capabilities", 422);
    const current = this.currentAgentConnection(agentConnection),
      session = this.authorizedSession(current, id),
      device = this.authorizedDevice(current, session.device_id);
    const resulting = [
      ...session.capabilities,
      ...capabilities.filter((cap) => !session.capabilities.includes(cap)),
    ];
    const granted = deviceAccess(current, device).capabilities;
    if (resulting.some((cap) => !granted.includes(cap)))
      throw new BridgeError("forbidden", "Requested capability is not granted", 403);
    this.readyConnection(device.id, resulting);
    if (
      capabilities.includes("input") &&
      !session.capabilities.includes("input") &&
      this.inputOccupied(device.id, session.id)
    )
      throw new BridgeError(
        "desktop_busy",
        "Desktop input is occupied; close the existing session if you have its ID, or wait for input to be released",
        409,
        { input_occupied: true },
      );
    this.store.updateSession(
      current,
      session,
      resulting,
      sessionDeadline(current, this.now() + SESSION_IDLE_SECONDS),
    );
    return this.store.session(session.id)!;
  }
  private async endSession(
    session: ControlSession,
    reason: string,
    status: SessionState = "stopped",
  ): Promise<void> {
    this.browserExecutions.closeSession(session.id);
    this.store.closeSession(session.id, status);
    await this.cancelMatching(session.device_id, reason, { sessionId: session.id });
    const connection = this.deviceConnections.get(session.device_id);
    if (connection)
      await this.safeSend(connection, {
        type: "session_close",
        session_id: session.id,
        connection_epoch: connection.epoch,
        reason,
      });
  }
  private authorizedOperation(agentConnection: AgentConnection, id: string): Operation {
    const current = this.currentAgentConnection(agentConnection);
    const operation = this.store.operation(id);
    if (
      !operation ||
      operation.owner_id !== agentConnection.owner_id ||
      operation.agent_connection_id !== agentConnection.id
    )
      throw new BridgeError("not_found", "Operation does not exist or is not granted", 404);
    this.authorizedDevice(current, operation.device_id);
    return operation;
  }
  private authorizeResultAccess(
    agentConnection: AgentConnection,
    operation: Operation,
    required: Capability[],
  ): void {
    const current = this.currentAgentConnection(agentConnection);
    const device = this.authorizedDevice(current, operation.device_id);
    if (required.some((cap) => !deviceAccess(current, device).capabilities.includes(cap)))
      throw new BridgeError("forbidden", "Result is outside the current capability intersection", 403);
    const local = this.observedLocalAccess(device.id);
    if (local?.paused) throw new BridgeError("device_paused", "Resume access locally before reading results");
    if (local && required.some((cap) => !local.capabilities[cap]))
      throw new BridgeError("capability_unavailable", "Local capability is disabled or unavailable");
  }
  operationStatus(agentConnection: AgentConnection, id: string): OperationResponse {
    const operation = this.authorizedOperation(agentConnection, id),
      cached = this.cache.get(id);
    if (cached) {
      this.authorizeResultAccess(agentConnection, operation, cached.required);
      return this.operationResponse(agentConnection, operation, cached.response);
    }
    const response: OperationResponse = { operation_id: id, status: operation.status },
      pending = this.pending.get(id);
    if (pending) {
      this.authorizeResultAccess(agentConnection, operation, pending.required);
      response.output = { ...pending.output };
      if (pending.starts.stdout || pending.starts.stderr)
        response.output_start_offsets = { ...pending.starts };
      // Checked after authorization. Only a still-running browser_exec has this snapshot.
      if (pending.operation.tool === "browser_exec") {
        const progress = this.browserExecutions.runningProgress(id);
        if (progress) response.progress = progress;
      }
    } else if (operation.status === "executed") {
      response.result_available = false;
      response.message = "Temporary result expired; the operation will not be executed again";
    }
    return this.operationResponse(agentConnection, operation, response);
  }
  async waitOperation(
    agentConnection: AgentConnection,
    id: string,
    waitSeconds = 15,
  ): Promise<OperationResponse> {
    return (await this.waitOperationWithTool(agentConnection, id, waitSeconds)).receipt;
  }
  async waitOperationWithTool(
    agentConnection: AgentConnection,
    id: string,
    waitSeconds = 15,
  ): Promise<{ tool: Operation["tool"]; receipt: OperationResponse }> {
    if (!Number.isFinite(waitSeconds) || waitSeconds < 0 || waitSeconds > 30)
      throw new BridgeError("invalid_wait", "wait_seconds must be 0–30", 422);
    return this.awaitReceipt(agentConnection, id, waitSeconds);
  }
  private async awaitReceipt(
    agentConnection: AgentConnection,
    id: string,
    waitSeconds: number,
    evaluationOwner?: Pending,
  ): Promise<{ tool: Operation["tool"]; receipt: OperationResponse }> {
    const operation = this.authorizedOperation(agentConnection, id);
    const live = this.pending.get(id),
      pending = evaluationOwner ?? live,
      required = pending?.required ?? this.cache.get(id)?.required;
    if (required) this.authorizeResultAccess(agentConnection, operation, required);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      let result: OperationResponse | undefined;
      if (evaluationOwner && evaluationOwner !== live) {
        result = await evaluationOwner.promise;
      } else if (pending && waitSeconds > 0) {
        result = await Promise.race([
          pending.promise,
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), waitSeconds * 1000);
          }),
        ]);
      }
      // This is the single access seam for both synchronous and yielding tools.
      const currentOperation = this.authorizedOperation(agentConnection, id);
      if (required) this.authorizeResultAccess(agentConnection, currentOperation, required);
      const receipt =
        result && (evaluationOwner || !pending?.scriptEvaluation)
          ? this.operationResponse(agentConnection, currentOperation, result)
          : this.operationStatus(agentConnection, id);
      return { tool: currentOperation.tool, receipt };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  async execute(
    agentConnection: AgentConnection,
    sessionId: string,
    requestedTool: DeviceTool,
    input: unknown,
    operationId?: string,
    wait = true,
    parentId?: string,
    signal?: AbortSignal,
  ): Promise<OperationResponse> {
    signal?.throwIfAborted();
    const { tool, arguments: args } = parseDeviceToolRequest({ tool: requestedTool, arguments: input });
    if (tool === "browser_api" && !parentId)
      throw new BridgeError("unsupported_tool", "Use browser_exec for browser SDK calls", 422);
    // Input preparation, transport and the bounded follow-up observation share the usual 30s.
    // A native hold and an explicit verification run sequentially before that observation.
    let action;
    if (tool === "browser_act" || tool === "browser_locate_act") action = args;
    if (tool === "browser_api" && args.method === "act") action = browserActSchema.parse(args.params);
    if (tool === "browser_api" && args.method === "locate_act")
      action = browserLocateActSchema.parse(args.params);
    const evaluation =
      tool === "browser_evaluate"
        ? args
        : tool === "browser_api" && args.method === "evaluate"
          ? browserEvaluateSchema.parse(args.params)
          : undefined;
    const extraMilliseconds =
      (action?.action.type === "click" ? (action.action.hold_ms ?? 0) : 0) +
      (action?.verify?.timeout_ms ?? 0);
    let deadline = this.mono() + 30 + extraMilliseconds / 1000;
    const required = [...requiredCapabilities(tool, args)];
    let { current, session, device } = this.operationTarget(agentConnection, sessionId, required);
    const requestHash = createHash("sha256")
      .update(sortedJson({ tool, arguments: args, session_id: sessionId }))
      .digest("hex");
    let id = this.executionId(current, sessionId, operationId);
    const previous = this.replayedOperation(current, id, requestHash);
    if (previous) return previous;
    if (!supportedDeviceTools(device.kind, device.platform).includes(tool))
      throw new BridgeError(
        "unsupported_tool",
        "Select a tool from the device or session's available_tools",
        422,
        {
          recovery: { action: "select_supported_tool" },
        },
      );
    if (
      tool === "computer_act" &&
      args.verify &&
      (device.platform !== "android" || args.action.type === "click_refs")
    )
      throw new BridgeError(
        "unsupported_verification",
        "Visible verification requires one Android input action",
        422,
      );
    const connection = this.readyConnection(device.id, required);
    if (connection.kind === "browser") {
      const live = await this.waitForBrowserProbe(connection, signal);
      signal?.throwIfAborted();
      ({ current, session, device } = this.operationTarget(agentConnection, sessionId, required));
      if (!live || this.readyConnection(device.id, required) !== connection)
        throw new BridgeError("device_offline", "Browser connection changed before dispatch");
      if (this.mono() >= deadline)
        throw new BridgeError("operation_expired", "Operation start deadline elapsed");
      // Other callers can have admitted the same scoped request while the browser answered.
      id = this.executionId(current, sessionId, operationId);
      const replay = this.replayedOperation(current, id, requestHash);
      if (replay) return replay;
    }
    if (
      tool === "browser_exec" &&
      [...this.pending.values()].some(
        ({ operation }) => operation.session_id === sessionId && operation.tool !== "browser_state",
      )
    )
      throw new BridgeError("session_busy", "Session already has an operation in progress", 409);
    const activeCode = this.browserExecutions.owner(sessionId);
    // Metadata reads can diagnose a blocked device step without entering the renderer.
    if (tool !== "browser_state" && activeCode && activeCode !== parentId)
      throw new BridgeError("session_busy", "Browser code owns this session until it finishes", 409);
    if (parentId && (!this.pending.has(parentId) || activeCode !== parentId))
      throw new BridgeError("operation_cancelled", "Parent browser execution ended", 409);
    if (
      this.pending.size >= 64 ||
      [...this.pending.values()].filter((p) => p.operation.device_id === device.id).length >= 8
    )
      throw new BridgeError("busy", "Device execution queue is full", 429);
    signal?.throwIfAborted();
    let dispatchArgs = args;
    if (evaluation) {
      const remaining =
        parentId === undefined ? BROWSER_EXEC_MAX_MS : this.browserExecutions.remainingMilliseconds(parentId);
      if (remaining <= 0)
        throw new BridgeError(
          "evaluation_budget_exhausted",
          "Browser execution budget ran out before page evaluation was dispatched",
        );
      // Allow the device to report its own evaluation deadline before parent cancellation.
      const receiptAllowance = parentId === undefined ? 0 : Math.min(1000, Math.floor(remaining / 10));
      const available = remaining - receiptAllowance;
      const requested =
        evaluation.timeout_ms ?? (parentId === undefined ? BROWSER_EVALUATE_DEFAULT_MS : available);
      const timeout_ms = Math.min(requested, available);
      const params = { ...evaluation, timeout_ms };
      dispatchArgs = tool === "browser_api" ? { ...args, params } : params;
      // Allow a bounded receipt transit window after the device's wait.
      // The parent still stops the script at its own deadline.
      deadline = this.mono() + timeout_ms / 1000 + 1;
    }
    this.store.createOperation({
      id,
      owner_id: current.owner_id,
      agent_connection_id: current.id,
      device_id: device.id,
      session_id: sessionId,
      tool,
      request_hash: requestHash,
      key_hash:
        operationId !== undefined && !operationIdPattern.test(operationId)
          ? this.operationKey(current, sessionId, operationId)
          : null,
      epoch: connection.epoch,
    });
    let resolve!: (value: OperationResponse) => void;
    const promise = new Promise<OperationResponse>((done) => {
      resolve = done;
    });
    const pending: Pending = {
      operation: this.store.operation(id)!,
      required,
      promise,
      resolve,
      output: { stdout: "", stderr: "" },
      starts: { stdout: 0, stderr: 0 },
      parentId,
      scriptEvaluation: parentId !== undefined && evaluation !== undefined,
    };
    this.pending.set(id, pending);
    this.renewSession(current, sessionId);
    if (tool === "browser_exec") {
      this.browserExecutions.start(id, sessionId, args, {
        identifyStep: (key) => this.executionId(current, sessionId, key),
        executeStep: (stepTool, stepArgs, key, stepSignal) =>
          this.execute(current, sessionId, stepTool, stepArgs, key, true, id, stepSignal),
        exists: (stepId) => this.store.operation(stepId) !== undefined,
        receipt: (stepId) => this.cache.get(stepId)?.response,
        complete: (status, result, error) => this.finish(id, status, result, error),
      });
      if (!wait) return this.operationStatus(current, id);
      return this.waitOperation(current, id, 15);
    }
    const sent = await this.safeSend(
      connection,
      operationFrameSchema.parse({
        type: "dispatch",
        protocol: PROTOCOL_VERSION,
        operation_id: id,
        session_id: sessionId,
        session_capabilities: session.capabilities,
        device_id: device.id,
        client_name: current.name,
        connection_epoch: connection.epoch,
        device_credential_version: device.credential_version,
        sequence: ++connection.sequence,
        expires_at: this.now() + OPERATION_START_SECONDS,
        tool,
        ...(pending.scriptEvaluation ? { browser_eval_large_receipt: true } : {}),
        arguments: dispatchArgs,
      }),
    );
    if (!sent)
      this.finish(id, "outcome_unknown", undefined, {
        code: "connection_lost",
        message: "Connection lost during delivery; execution will not be replayed",
      });
    if (!wait) return this.operationStatus(current, id);
    // A child may finish before the transport send resolves. Only its owning execution
    // keeps the original waiter, since the public receipt can omit the intermediate value.
    const { receipt } = await this.awaitReceipt(
      current,
      id,
      Math.max(0, deadline - this.mono()),
      pending.scriptEvaluation ? pending : undefined,
    );
    if (this.pending.has(id)) {
      // A deadline settles the public result, not the device. Track only this socket's late receipts.
      if (connection.kind === "browser") (connection.unconfirmed ??= new Set()).add(id);
      // Request cancellation without adding an unbounded send to the response deadline.
      void this.cancelMatching(device.id, "Result deadline exceeded", { operationId: id });
      const screenRead = required.length === 1 && required[0] === "screen";
      this.finish(id, screenRead ? "failed" : "outcome_unknown", undefined, {
        code: "result_timeout",
        message: screenRead
          ? "No desktop read result arrived before the deadline. Request a fresh read in this session."
          : "No terminal receipt; observe the target before continuing",
      });
      return this.operationStatus(current, id);
    }
    return receipt;
  }
  private operationTarget(agentConnection: AgentConnection, sessionId: string, required: Capability[]) {
    const current = this.currentAgentConnection(agentConnection),
      session = this.authorizedSession(current, sessionId),
      device = this.authorizedDevice(current, session.device_id);
    const granted = deviceAccess(current, device).capabilities;
    if (required.some((cap) => !session.capabilities.includes(cap) || !granted.includes(cap)))
      throw new BridgeError("forbidden", "Operation is outside the current capability intersection", 403);
    return { current, session, device };
  }
  private replayedOperation(
    agentConnection: AgentConnection,
    id: string,
    requestHash: string,
  ): OperationResponse | undefined {
    const previous = this.store.operation(id);
    if (!previous) return undefined;
    this.authorizedOperation(agentConnection, id);
    if (previous.request_hash !== requestHash)
      throw new BridgeError(
        "operation_conflict",
        "An operation identifier cannot be reused with different arguments",
      );
    return this.operationStatus(agentConnection, id);
  }
  async cancelOperation(agentConnection: AgentConnection, id: string): Promise<OperationResponse> {
    const operation = this.authorizedOperation(agentConnection, id);
    const active = this.store.session(operation.session_id)?.status === "active";
    const pending = this.pending.get(id);
    if (active && pending) pending.cancelledByCaller = true;
    await this.cancelMatching(operation.device_id, "Cancelled by caller", {
      operationId: id,
      callerRequested: active,
    });
    const response = await this.waitOperation(agentConnection, id, 15);
    return this.pending.has(id) ? { ...response, status: "cancel_requested" } : response;
  }
  private async cancelMatching(
    deviceId: string,
    reason: string,
    scope: {
      operationId?: string;
      sessionId?: string;
      agentConnectionId?: string;
      callerRequested?: boolean;
    } = {},
  ): Promise<void> {
    const ids = [...this.pending.values()]
      .filter(
        ({ operation: o }) =>
          o.device_id === deviceId &&
          (!scope.operationId || o.id === scope.operationId) &&
          (!scope.sessionId || o.session_id === scope.sessionId) &&
          (!scope.agentConnectionId || o.agent_connection_id === scope.agentConnectionId),
      )
      .map((p) => p.operation.id);
    const parents = new Set(ids);
    for (const pending of this.pending.values()) {
      if (pending.parentId && parents.has(pending.parentId) && !ids.includes(pending.operation.id))
        ids.push(pending.operation.id);
    }
    for (const id of ids) this.browserExecutions.cancel(id, reason);
    const connection = this.deviceConnections.get(deviceId);
    if (ids.length && connection)
      await this.safeSend(
        connection,
        deviceCancelSchema.parse({
          type: "cancel",
          operation_ids: ids,
          connection_epoch: connection.epoch,
          ...(scope.callerRequested && { caller_operation_id: scope.operationId }),
          reason,
        }),
      );
  }
  async stopDevice(
    deviceId: string,
    reason = "Device owner stopped execution",
    status: SessionState = "stopped",
  ): Promise<void> {
    this.stopping.set(deviceId, (this.stopping.get(deviceId) ?? 0) + 1);
    try {
      // A reconnect can replace the old socket as part of this very open.
      if (status !== "connection_replaced")
        for (const opening of this.opening)
          if (opening.deviceId === deviceId)
            opening.controller.abort(new BridgeError("device_busy", "Device stopped while opening", 409));
      for (const session of this.store.sessions(deviceId)) {
        this.browserExecutions.closeSession(session.id);
        this.store.closeSession(session.id, status);
      }
      const connection = this.deviceConnections.get(deviceId);
      await this.cancelMatching(deviceId, reason);
      if (connection)
        await this.safeSend(connection, {
          type: "stop",
          connection_epoch: connection.epoch,
          reason,
        });
    } finally {
      const count = (this.stopping.get(deviceId) ?? 1) - 1;
      if (count) this.stopping.set(deviceId, count);
      else this.stopping.delete(deviceId);
    }
  }
  async disableCapabilities(deviceId: string, capabilities: Capability[]): Promise<void> {
    await Promise.allSettled(
      this.store
        .sessions(deviceId)
        .filter((session) => session.capabilities.some((cap) => capabilities.includes(cap)))
        .map((session) => this.endSession(session, "Local capability disabled")),
    );
  }
  connectionInfo(agentConnection: AgentConnection): { id: string; name: string } {
    const current = this.currentAgentConnection(agentConnection);
    return { id: current.id, name: current.name };
  }
  previewAgentConnection(agentConnection: AgentConnection): ConnectionPreview {
    return {
      connection: {
        id: agentConnection.id,
        name: agentConnection.name,
        expires_at: agentConnection.expires_at,
        status:
          agentConnection.revoked_at !== null
            ? "revoked"
            : agentConnectionExpired(agentConnection, this.now())
              ? "expired"
              : "active",
      },
      devices: this.store
        .devices(agentConnection.owner_id)
        .filter((device) => device.revoked_at === null)
        .map((device) => {
          const access = deviceAccess(agentConnection, device),
            view = this.deviceView(device);
          return {
            ...view,
            available: Object.fromEntries(
              device.capabilities.map((cap) => [
                cap,
                access.capabilities.includes(cap) &&
                  !agentConnectionExpired(agentConnection, this.now()) &&
                  agentConnection.revoked_at === null &&
                  !!view.available[cap],
              ]),
            ),
            access: access.access,
            granted_capabilities: access.capabilities,
          };
        }),
    };
  }
  private async endAgentConnectionSession(session: ControlSession, reason: string): Promise<void> {
    await this.endSession(session, reason, "revoked");
    for (const { operation } of [...this.pending.values()])
      if (operation.session_id === session.id)
        this.finish(operation.id, "outcome_unknown", undefined, {
          code: "authorization_changed",
          message: "Authorization changed while execution was in progress; observe before retrying",
        });
  }
  async updateAgentConnection(
    agentConnection: AgentConnection,
    name: string,
    policy: AgentConnection["policy"],
    expiresAt: number | null,
  ): Promise<AgentConnection> {
    const updated = this.store.updateAgentConnection(agentConnection.id, name, policy, expiresAt);
    await Promise.allSettled(
      this.store.agentConnectionSessions(agentConnection.id).map(async (session) => {
        const device = this.store.device(session.device_id);
        const capabilities = device ? deviceAccess(updated, device).capabilities : [];
        if (
          agentConnectionExpired(updated, this.now()) ||
          session.capabilities.some((cap) => !capabilities.includes(cap))
        )
          await this.endAgentConnectionSession(session, "Connection permissions changed");
        else {
          this.store.renewSession(session.id, sessionDeadline(updated, session.lease_until));
        }
      }),
    );
    return updated;
  }
  async rotateAgentConnection(
    agentConnection: AgentConnection,
  ): Promise<{ agentConnection: AgentConnection; key: string }> {
    const result = this.store.rotateAgentConnection(agentConnection.id);
    await Promise.allSettled(
      this.store
        .agentConnectionSessions(agentConnection.id)
        .map((session) => this.endAgentConnectionSession(session, "Connection key rotated")),
    );
    return result;
  }
  async revokeAgentConnection(agentConnection: AgentConnection): Promise<void> {
    this.store.revokeAgentConnection(agentConnection.id);
    await Promise.allSettled(
      this.store
        .agentConnectionSessions(agentConnection.id)
        .map((session) => this.endAgentConnectionSession(session, "Agent connection revoked")),
    );
    this.store.audit(
      agentConnection.owner_id,
      null,
      agentConnection.id,
      null,
      "agent_connection_revoke",
      "revoked",
    );
  }
  async invalidateDevice(deviceId: string): Promise<void> {
    const connection = this.deviceConnections.get(deviceId);
    await this.stopDevice(deviceId, "Device credentials revoked", "revoked");
    if (connection) {
      await this.safeSend(connection, {
        type: "revoke",
        connection_epoch: connection.epoch,
        reason: "Device credentials revoked",
      });
      await connection.transport.close(4403, "Device credentials revoked").catch(() => {});
      this.dropConnection(connection, "revoked");
    }
  }
  async attachConnection(
    key: string,
    kind: DeviceKind,
    hello: JsonObject,
    transport: DeviceTransport,
    allowBrowserReplacement = false,
    transportCanActivate?: () => boolean,
  ): Promise<DeviceConnection> {
    const replacementDevice = () =>
      allowBrowserReplacement && kind === "browser" ? this.store.browserReplacementDevice(key) : undefined;
    const initial = this.store.authenticateDevice(key) ?? replacementDevice();
    if (!initial || initial.kind !== kind)
      throw new BridgeError("unauthorized", "Device key is invalid or has the wrong kind", 401);
    const metadata = deviceMetadataSchema.parse(hello);
    const interactionState =
      kind === "computer" && metadata.platform === "android"
        ? deviceInteractionStateSchema.optional().parse(hello.interaction_state)
        : undefined;
    const previous = this.attachQueues.get(initial.id) ?? Promise.resolve();
    const attaching = previous
      .catch(() => {})
      .then(async () => {
        let device = this.store.authenticateDevice(key);
        if (!device) {
          const replacement = replacementDevice();
          if (replacement)
            return this.attachBrowserReplacement(
              key,
              replacement,
              hello,
              transport,
              metadata,
              transportCanActivate,
            );
        }
        if (!device || device.kind !== kind)
          throw new BridgeError("unauthorized", "Device key was revoked", 401);
        const old = this.deviceConnections.get(device.id);
        if (old) {
          await this.stopDevice(device.id, "Device connection replaced", "connection_replaced");
          await old.transport.close(4409, "Connection replaced").catch(() => {});
          this.dropConnection(old, "connection_replaced");
          device = this.store.authenticateDevice(key);
          if (!device || device.kind !== kind)
            throw new BridgeError("unauthorized", "Device key was revoked", 401);
        }
        const ticket = this.connectionTicket(
          device,
          this.store.nextEpoch(device.id),
          hello,
          transport,
          interactionState,
        );
        this.publishConnection(ticket);
        try {
          await transport.send(this.deviceWelcome(device, ticket.epoch));
          if (this.deviceConnections.get(device.id) === ticket)
            this.store.updateDeviceMetadata(device.id, ticket.credentialVersion, ticket.epoch, metadata);
        } catch (error) {
          this.dropConnection(ticket);
          throw error;
        }
        return ticket;
      });
    this.attachQueues.set(initial.id, attaching);
    try {
      return await attaching;
    } finally {
      if (this.attachQueues.get(initial.id) === attaching) this.attachQueues.delete(initial.id);
    }
  }
  private async attachBrowserReplacement(
    key: string,
    device: Device,
    hello: JsonObject,
    transport: DeviceTransport,
    metadata: DeviceMetadata,
    transportCanActivate?: () => boolean,
  ): Promise<DeviceConnection> {
    this.requireDeviceAvailable(device.id);
    const epoch = device.epoch + 1; // The per-device attach queue owns epoch advancement.
    if (!transport.probe)
      throw new BridgeError("device_offline", "Browser transport cannot verify the connection");
    await transport.send(this.deviceWelcome(device, epoch));
    // The challenge follows welcome on the wire. A failed welcome or round trip preserves the old binding.
    if (!(await transport.probe()))
      throw new BridgeError("device_offline", "Browser replacement did not confirm its connection");
    this.requireDeviceAvailable(device.id);
    const observed = this.observedLocalAccess(device.id);
    if (observed) requireLocalAccess(observed, ["browser"]);
    if (transportCanActivate && !transportCanActivate())
      throw new BridgeError("device_offline", "Browser replacement connection is closing");
    const active = this.store.activateBrowserReplacement(key, epoch);
    if (!active) throw new BridgeError("unauthorized", "Browser replacement is no longer valid", 401);

    const old = this.deviceConnections.get(device.id);
    if (old) this.dropConnection(old, "revoked", 4403);
    const ticket = this.connectionTicket(active, active.epoch, hello, transport);
    this.publishConnection(ticket);
    if (old) {
      const reason = "Device credentials revoked";
      void old.transport
        .send({ type: "revoke", connection_epoch: old.epoch, reason })
        .catch(() => {})
        .then(() => old.transport.close(4403, reason))
        .catch(() => {});
    }
    try {
      this.store.updateDeviceMetadata(active.id, ticket.credentialVersion, ticket.epoch, metadata);
    } catch (error) {
      this.dropConnection(ticket);
      throw error;
    }
    return ticket;
  }
  private connectionTicket(
    device: Device,
    epoch: number,
    hello: JsonObject,
    transport: DeviceTransport,
    interactionState?: DeviceInteractionState,
  ): DeviceConnection {
    const capabilities = object(hello.capabilities) ? hello.capabilities : {};
    return {
      deviceId: device.id,
      epoch,
      credentialVersion: device.credential_version,
      kind: device.kind,
      capabilities: reportedCapabilities(device.kind, capabilities, interactionState),
      interactionState,
      paused: hello.paused === true,
      heartbeatAt: this.mono(),
      sequence: 0,
      transport,
    };
  }
  private publishConnection(ticket: DeviceConnection): void {
    this.recordLocalAccess(ticket);
    this.deviceConnections.set(ticket.deviceId, ticket);
  }
  private deviceWelcome(device: Device, epoch: number): JsonObject {
    return {
      type: "welcome",
      protocol: PROTOCOL_VERSION,
      device_id: device.id,
      device_name: device.name,
      owner_name: this.store.user(device.owner_id)?.username ?? "",
      connection_epoch: epoch,
      capabilities: device.capabilities,
      heartbeat_interval: 10,
      lease_seconds: 30,
      server_time: this.now(),
    };
  }
  dropConnection(
    ticket: DeviceConnection,
    reason: ConnectionLoss["reason"] = "connection_lost",
    closeCode?: number,
  ): void {
    const diagnostic: ConnectionLoss = {
      reason,
      at: this.now(),
      connection_epoch: ticket.epoch,
      heartbeat_age_seconds: Math.max(0, this.mono() - ticket.heartbeatAt),
      ...(closeCode === undefined ? {} : { close_code: closeCode }),
    };
    const current = this.deviceConnections.get(ticket.deviceId) === ticket;
    if (current) {
      this.deviceConnections.delete(ticket.deviceId);
      this.lastDisconnect.set(ticket.deviceId, diagnostic);
    }
    for (const { operation: o } of [...this.pending.values()])
      if (o.device_id === ticket.deviceId && o.epoch === ticket.epoch)
        this.finish(o.id, "outcome_unknown", undefined, {
          code: "connection_lost",
          message: "Connection ended; operation will not be replayed",
          connection: diagnostic,
        });
    if (current)
      for (const session of this.store.sessions(ticket.deviceId)) {
        this.browserExecutions.closeSession(session.id);
        this.store.closeSession(
          session.id,
          reason === "server_restarted"
            ? "server_restarted"
            : reason === "connection_replaced"
              ? "connection_replaced"
              : reason === "revoked"
                ? "revoked"
                : "connection_lost",
        );
      }
  }
  async receive(ticket: DeviceConnection, message: JsonObject): Promise<void> {
    const device = this.store.device(ticket.deviceId);
    if (this.deviceConnections.get(ticket.deviceId) !== ticket || message.connection_epoch !== ticket.epoch)
      throw new BridgeError("stale_connection", "Connection epoch is no longer current");
    if (!device || device.revoked_at !== null || device.credential_version !== ticket.credentialVersion)
      throw new BridgeError("revoked", "Device credentials revoked");
    if (message.type === "unbind") {
      this.store.revokeDevice(device.id);
      await this.invalidateDevice(device.id);
      this.store.audit(device.owner_id, device.id, null, null, "device_unbind_local", "revoked");
      return;
    }
    if (message.type === "local_stop") {
      await this.stopDevice(device.id, "Stopped locally");
      return;
    }
    if (message.type === "heartbeat" || message.type === "capabilities") {
      const wasPaused = ticket.paused,
        old = { ...ticket.capabilities };
      if (message.capabilities !== undefined && !object(message.capabilities))
        throw new BridgeError("invalid_message", "Invalid capability state", 422);
      if (
        device.kind === "computer" &&
        device.platform === "android" &&
        message.interaction_state !== undefined
      )
        ticket.interactionState = deviceInteractionStateSchema.parse(message.interaction_state);
      const values = object(message.capabilities) ? message.capabilities : ticket.capabilities;
      ticket.capabilities = reportedCapabilities(device.kind, values, ticket.interactionState);
      ticket.paused = message.paused === undefined ? ticket.paused : message.paused === true;
      this.recordLocalAccess(ticket);
      ticket.heartbeatAt = this.mono();
      this.store.touchDevice(device.id);
      if (ticket.paused && !wasPaused) await this.stopDevice(device.id, "Access paused locally");
      else
        await this.disableCapabilities(
          device.id,
          CAPABILITIES.filter((cap) => old[cap] && !ticket.capabilities[cap]),
        );
      await this.safeSend(ticket, {
        type: "heartbeat_ack",
        device_name: device.name,
        connection_epoch: ticket.epoch,
        lease_seconds: 30,
        server_time: this.now(),
      });
      return;
    }
    if (typeof message.operation_id !== "string") return;
    if (message.type === "result" && FINAL_STATES.has(message.status as OperationState))
      ticket.unconfirmed?.delete(message.operation_id);
    const pending = this.pending.get(message.operation_id);
    if (!pending || pending.operation.device_id !== device.id || pending.operation.epoch !== ticket.epoch)
      return;
    // browser_exec is owned and completed by the server runtime, never by a device receipt.
    if (pending.operation.tool === "browser_exec") return;
    if (message.type === "output") {
      if ((message.stream === "stdout" || message.stream === "stderr") && typeof message.data === "string") {
        const stream = message.stream,
          combined = Array.from(pending.output[stream] + message.data),
          removed = Math.max(0, combined.length - 65536);
        pending.starts[stream] += removed;
        pending.output[stream] = combined.slice(removed).join("");
      }
    } else if (message.type === "result") {
      if (typeof message.status !== "string" || !FINAL_STATES.has(message.status as OperationState))
        throw new BridgeError("invalid_result", "Invalid terminal operation state", 422);
      if (
        pending.cancelledByCaller &&
        pending.operation.tool === "computer_act" &&
        message.status === "executed" &&
        this.store.session(pending.operation.session_id)?.status !== "active"
      ) {
        this.finish(message.operation_id, "outcome_unknown", undefined, {
          code: "operation_cancelled",
          message: "Session ended before the action receipt arrived; the operation will not be replayed",
        });
        return;
      }
      const baseError =
        object(message.error) &&
        typeof message.error.code === "string" &&
        typeof message.error.message === "string"
          ? { code: message.error.code, message: message.error.message }
          : undefined;
      const boundedError = baseError
        ? { code: baseError.code.slice(0, 100), message: baseError.message.slice(0, 2000) }
        : undefined;
      const parsedError = deviceErrorSchema.safeParse(
        boundedError ? { ...(message.error as JsonObject), ...boundedError } : undefined,
      );
      const error: OperationError | undefined = parsedError.success ? parsedError.data : boundedError;
      if (error && message.status === "refused" && pending.operation.tool === "computer_act") {
        if (["stale_observation", "focus_changed", "focus_unavailable"].includes(error.code))
          error.recovery ??= { action: "observe_again" };
        else if (error.code === "protected_surface") error.recovery ??= { action: "user_handoff" };
      }
      let result = message.result;
      if (pending.operation.tool === "computer_act" && object(result) && Object.hasOwn(result, "effect")) {
        const { effect, ...rest } = result;
        const parsed = computerActionEffectSchema.safeParse(effect);
        result = parsed.success ? { ...rest, effect: parsed.data } : rest;
      }
      this.finish(message.operation_id, message.status as OperationState, result, error);
    }
  }
  private finish(id: string, status: OperationState, result?: unknown, error?: OperationError): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    const scriptProgress = this.browserExecutions.end(id);
    if (result === undefined && scriptProgress !== undefined) result = scriptProgress;
    for (const child of this.pending.values())
      if (child.parentId === id)
        void this.cancelMatching(child.operation.device_id, "Parent browser execution ended", {
          operationId: child.operation.id,
        });
    const agentConnection = this.store.agentConnection(pending.operation.agent_connection_id);
    if (agentConnection) this.renewSession(agentConnection, pending.operation.session_id);
    this.store.finishOperation(id, status);
    const response: OperationResponse = { operation_id: id, status };
    if (result !== undefined) response.result = result;
    if (error) response.error = error;
    const keepInScript =
      pending.scriptEvaluation &&
      status === "executed" &&
      object(result) &&
      (JSON.stringify(result.value)?.length ?? 0) > BROWSER_EXEC_VALUE_PREVIEW_CHARS;
    const cached: OperationResponse = keepInScript
      ? {
          operation_id: id,
          status,
          result_available: false,
          message: "The intermediate evaluation value is available only inside its browser_exec call",
        }
      : response;
    const bytes = Buffer.byteLength(JSON.stringify(cached));
    this.cache.set(id, { response: cached, required: pending.required, bytes, finished: this.now() });
    this.cacheBytes += bytes;
    this.pending.delete(id);
    while (this.cache.size > 128 || this.cacheBytes > 32 * 1024 * 1024) {
      const first = this.cache.keys().next().value as string | undefined;
      if (!first) break;
      this.cacheBytes -= this.cache.get(first)!.bytes;
      this.cache.delete(first);
    }
    pending.resolve(response);
  }
  private async safeSend(ticket: DeviceConnection, frame: JsonObject): Promise<boolean> {
    if (this.deviceConnections.get(ticket.deviceId) !== ticket) return false;
    try {
      await ticket.transport.send(frame);
      return true;
    } catch {
      this.dropConnection(ticket, "send_failed");
      await ticket.transport.close(1011, "Device transport failed").catch(() => {});
      return false;
    }
  }
  async tick(): Promise<void> {
    const work: Promise<void>[] = [];
    for (const ticket of this.deviceConnections.values()) {
      if (this.maintaining.has(ticket.deviceId)) continue;
      this.maintaining.add(ticket.deviceId);
      work.push(
        this.maintain(ticket)
          .catch(() => {
            this.dropConnection(ticket, "maintenance_failed");
          })
          .finally(() => this.maintaining.delete(ticket.deviceId)),
      );
    }
    for (const [id, cached] of this.cache)
      if (cached.finished < this.now() - 600) {
        this.cacheBytes -= cached.bytes;
        this.cache.delete(id);
      }
    await Promise.allSettled(work);
  }
  private async maintain(ticket: DeviceConnection): Promise<void> {
    if (this.deviceConnections.get(ticket.deviceId) !== ticket) return;
    if (this.mono() - ticket.heartbeatAt > 30) {
      this.dropConnection(ticket, "heartbeat_expired", 4408);
      await ticket.transport.close(4408, "Heartbeat expired").catch(() => {});
      return;
    }
    const device = this.store.device(ticket.deviceId);
    if (!device || device.revoked_at !== null || device.credential_version !== ticket.credentialVersion) {
      await this.invalidateDevice(ticket.deviceId);
      return;
    }
    await Promise.allSettled(
      this.store.sessions(ticket.deviceId).map(async (session) => {
        const agentConnection = this.store.agentConnection(session.agent_connection_id);
        if (
          !agentConnection ||
          agentConnection.revoked_at !== null ||
          agentConnectionExpired(agentConnection, this.now())
        )
          await this.endAgentConnectionSession(session, "Agent connection expired or revoked");
        else if ([...this.pending.values()].some((p) => p.operation.session_id === session.id))
          this.store.renewSession(
            session.id,
            sessionDeadline(agentConnection, this.now() + SESSION_IDLE_SECONDS),
          );
        else if (session.lease_until <= this.now())
          await this.endSession(session, "Idle session expired", "expired");
      }),
    );
  }
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.browserExecutions.closeAll();
    if (this.monitor) clearInterval(this.monitor);
    this.monitor = undefined;
    const tickets = [...this.deviceConnections.values()];
    await Promise.allSettled(
      tickets.map(async (ticket) => {
        this.dropConnection(ticket, "server_restarted");
        await ticket.transport.close(1012, "Server is restarting").catch(() => {});
      }),
    );
  }
}
