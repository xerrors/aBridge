package dev.abridge.android

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.content.BroadcastReceiver
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.Network
import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import android.os.SystemClock
import android.util.Log
import android.view.accessibility.AccessibilityEvent
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import kotlinx.coroutines.suspendCancellableCoroutine
import java.util.concurrent.Executors
import kotlinx.coroutines.CoroutineDispatcher
import kotlin.coroutines.CoroutineContext
import java.net.URI
import java.nio.ByteBuffer
import javax.net.ssl.SSLParameters
import javax.net.ssl.SSLSocketFactory
import org.java_websocket.client.WebSocketClient
import org.java_websocket.drafts.Draft
import org.java_websocket.drafts.Draft_6455
import org.java_websocket.handshake.Handshakedata
import org.java_websocket.handshake.ServerHandshake

class DeviceService : AccessibilityService() {
    private val ui = android.os.Handler(android.os.Looper.getMainLooper())
    private val uiDispatcher = object : CoroutineDispatcher() {
        override fun isDispatchNeeded(context: CoroutineContext) =
            android.os.Looper.myLooper() != ui.looper
        override fun dispatch(context: CoroutineContext, block: Runnable) {
            ui.post(block)
        }
    }
    private val scope = CoroutineScope(SupervisorJob() + uiDispatcher)
    private val fileExecutor = Executors.newSingleThreadExecutor()
    private val prefs by lazy { devicePreferences }
    private val contract by lazy { DeviceContract(this) }
    private val markStability = ScreenshotMarkStability()
    private val screen by lazy { ScreenInput(this, contract.limits.getInt("imageBytes"), markStability) }
    private val files by lazy { WorkspaceFiles(this) }
    private val journal by lazy { getSharedPreferences("operations", Context.MODE_PRIVATE) }
    private val standby by lazy { Standby(this) }
    private var currentInteraction = InteractionState.Ready
    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) { updateInteraction() }
    }
    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) { ui.post {
            if (active && socket?.isOpen != true) { retries = 0; scheduleReconnect() }
        } }
    }
    private var socket: WebSocketClient? = null
    private val unbinding = mutableMapOf<WebSocketClient, DeviceUnbinding>()
    private var maintenance: Job? = null
    private var reconnect: Job? = null
    private var epoch = 0L
    private var sequence = 0L
    private var deviceId = ""
    private var lease = 0L
    private var lastAck = 0L
    private var serverEpoch = 0.0
    private var grant = emptySet<String>()
    private var retries = 0
    private val closedSessions = mutableSetOf<String>()
    private data class Running(val id: String, val session: String, val capabilities: Set<String>, val job: Job)
    private var running: Running? = null
    private val listener = SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
        when (key) {
            "background_standby", "key", "revoked" -> updateStandby()
            "paused", "tree", "screen", "input", "files" -> {
                // Maintain the input boundary even before the Server receives the update.
                if (key == "tree" || paused() || running?.capabilities?.any { !available(it) } == true) stopWork()
                if (key == "tree" || key == "screen" || key == "input" || paused()) screen.invalidate()
                if (epoch > 0) heartbeat()
            }
        }
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            serviceInfo = serviceInfo.apply { flags = flags or AccessibilityServiceInfo.FLAG_INPUT_METHOD_EDITOR }
        }
        active = true
        instance = this
        currentInteraction = interactionState()
        registerReceiver(screenReceiver, IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_USER_PRESENT)
        })
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(networkCallback)
        prefs.registerOnSharedPreferenceChangeListener(listener)
        updateStandby()
        prefs.edit().remove("connection").apply()
        connect()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent) {
        when (event.eventType) {
            AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED, AccessibilityEvent.TYPE_WINDOWS_CHANGED -> {
                markStability.screenChanged(SystemClock.elapsedRealtime())
                screen.windowChanged()
                updateInteraction()
            }
            AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED, AccessibilityEvent.TYPE_VIEW_SCROLLED,
            AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED -> markStability.screenChanged(SystemClock.elapsedRealtime())
        }
    }
    override fun onInterrupt() { stopWork() }

    override fun onDestroy() {
        active = false
        if (instance === this) instance = null
        unbinding.values.toList().forEach { it.finish(false) }
        prefs.unregisterOnSharedPreferenceChangeListener(listener)
        runCatching { unregisterReceiver(screenReceiver) }
        runCatching { getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(networkCallback) }
        standby.stop()
        disconnect()
        scope.cancel()
        fileExecutor.shutdownNow()
        super.onDestroy()
    }

    private fun paused() = prefs.getBoolean("paused", true) || prefs.getBoolean("revoked", false)
    private fun available(name: String) = prefs.getBoolean(name, false) && when (name) {
        "screen", "input" -> interactionState() == InteractionState.Ready
        "files" -> files.authorizedTree() != null
        else -> false
    }
    private fun capabilities() = JSONObject().apply {
        for (name in listOf("screen", "input", "files")) put(name, available(name))
    }

    private fun updateStandby() {
        val enabled = active && prefs.getBoolean("background_standby", false) && prefs.contains("key") &&
            !prefs.getBoolean("revoked", false)
        val active = standby.update(enabled, socket?.isOpen == true, interactionState())
        if (prefs.getBoolean("standby_active", false) != active)
            prefs.edit().putBoolean("standby_active", active).apply()
    }

    private fun updateInteraction() {
        val next = interactionState()
        if (next == currentInteraction) return
        currentInteraction = next
        screen.invalidate()
        if (running?.capabilities?.any { it == "screen" || it == "input" } == true) stopWork()
        updateStandby()
        prefs.edit().putString("interaction_state", next.wire).apply()
        if (epoch > 0) heartbeat()
    }

    private fun setState(state: String) {
        prefs.edit().putString("connection", state).apply()
        updateStandby()
    }

    private fun connect() {
        if (!active || socket != null || prefs.getBoolean("revoked", false)) return
        val url = approvedServerAddress(prefs.getString("url", "").orEmpty(),
            prefs.getString("confirmed_http_url", null)) ?: return
        val key = prefs.getString("key", null) ?: return
        setState("connecting")
        val tls = url.startsWith("https://")
        val endpoint = URI((if (tls) "wss" else "ws") + url.substring(url.indexOf(':')) + "/ws/device")
        val maxFrame = contract.limits.getInt("messageBytes")
        var authorizationRejected = false
        val draft = DeviceHandshake(maxFrame) { authorizationRejected = true }
        val client = object : WebSocketClient(endpoint, draft,
            deviceHandshakeHeaders(key), 10000) {
            override fun onSetSSLParameters(params: SSLParameters) {
                super.onSetSSLParameters(params)
                params.endpointIdentificationAlgorithm = "HTTPS"
            }
            override fun onOpen(response: ServerHandshake) { val self = this; scope.launch {
                if (self !== this@DeviceService.socket) return@launch
                send(JSONObject().put("type", "hello").put("protocol", contract.protocol)
                    .put("platform", "android").put("version", contract.version)
                    .put("capabilities", capabilities()).put("paused", paused())
                    .put("interaction_state", interactionState().wire))
            } }
            override fun onMessage(text: String) { val self = this; scope.launch {
                unbinding[self]?.let { pending ->
                    runCatching { JSONObject(text) }.getOrNull()?.let(pending::receive)
                    return@launch
                }
                if (self !== this@DeviceService.socket) return@launch
                try {
                    require(text.toByteArray(Charsets.UTF_8).size <= maxFrame)
                    receive(JSONObject(text))
                } catch (e: Exception) {
                    Log.w("aBridge", "Invalid device frame: ${e.javaClass.simpleName}")
                    scheduleReconnect()
                }
            } }
            override fun onMessage(bytes: ByteBuffer) { val self = this; scope.launch {
                if (self === this@DeviceService.socket) scheduleReconnect()
            } }
            override fun onClose(code: Int, reason: String, remote: Boolean) { val self = this; scope.launch {
                unbinding[self]?.let { it.finish(remote && code == 4403); return@launch }
                if (self !== this@DeviceService.socket) return@launch
                if (authorizationRejected || (remote && code == 4403)) revoke() else scheduleReconnect()
            } }
            override fun onError(error: Exception) { val self = this; scope.launch {
                unbinding[self]?.let { it.finish(false); return@launch }
                if (self === this@DeviceService.socket) {
                    Log.w("aBridge", "Connection failed: ${error.javaClass.simpleName}")
                    if (authorizationRejected) revoke() else scheduleReconnect()
                }
            } }
        }
        if (tls) client.setSocketFactory(SSLSocketFactory.getDefault())
        socket = client
        client.connect()
        maintenance = scope.launch {
            delay(10000)
            if (epoch == 0L) scheduleReconnect()
        }
    }

    private fun send(frame: JSONObject) {
        val connection = socket ?: return
        if (runCatching { connection.send(frame.toString()) }.isFailure) scheduleReconnect()
    }

    private fun heartbeat() {
        updateStandby()
        send(JSONObject().put("type", "heartbeat").put("connection_epoch", epoch)
            .put("capabilities", capabilities()).put("paused", paused())
            .put("interaction_state", interactionState().wire))
    }

    private fun disconnect() {
        val prior = socket
        socket = null
        prior?.closeConnection(1000, "Disconnected")
        maintenance?.cancel()
        reconnect?.cancel()
        epoch = 0
        sequence = 0
        closedSessions.clear()
        stopWork()
        setState("offline")
    }

    private fun unbind(complete: (Boolean) -> Unit) {
        val previous = socket
        val previousEpoch = epoch
        // Retire the connection before clearing preferences. Its callbacks must never
        // alter a subsequent binding, but it may still acknowledge cloud revocation.
        socket = null
        disconnect()
        if (previous == null || previousEpoch == 0L || !previous.isOpen) {
            previous?.closeConnection(1000, "Unbound locally")
            complete(false)
            return
        }
        val pending = DeviceUnbinding(previousEpoch) { confirmed ->
            unbinding.remove(previous)
            previous.closeConnection(1000, "Unbound locally")
            complete(confirmed)
        }
        unbinding[previous] = pending
        runCatching {
            previous.send(JSONObject().put("type", "unbind").put("connection_epoch", previousEpoch).toString())
        }.onFailure { pending.finish(false) }
        scope.launch { delay(2000); pending.finish(false) }
    }

    private fun scheduleReconnect() {
        disconnect()
        val backoff = (1L shl retries.coerceAtMost(4)) * 1000
        retries++
        reconnect = scope.launch { delay(backoff); connect() }
    }

    private fun revoke() {
        prefs.edit().putBoolean("revoked", true).putBoolean("paused", true).commit()
        disconnect()
        setState("revoked")
    }

    private fun stopWork(session: String? = null) {
        if (session == null || running?.session == session) running?.job?.cancel()
        if (session == null) screen.invalidate() else screen.closeSession(session)
    }

    private fun receive(frame: JSONObject) {
        if (epoch == 0L) {
            require(contract.validate("welcome", frame))
            epoch = frame.getLong("connection_epoch")
            deviceId = frame.getString("device_id")
            grant = frame.getJSONArray("capabilities").values().filterIsInstance<String>().toSet()
            lease = (minOf(frame.getDouble("lease_seconds"), contract.limits.getDouble("leaseSeconds")) * 1000).toLong()
            updateClock(frame)
            retries = 0
            setState("online")
            maintenance?.cancel()
            maintenance = scope.launch {
                val interval = minOf(frame.getDouble("heartbeat_interval"), contract.limits.getDouble("heartbeatSeconds"))
                while (true) {
                    delay((interval * 1000).toLong().coerceAtLeast(1000))
                    if (SystemClock.elapsedRealtime() - lastAck >= lease) { scheduleReconnect(); break }
                    heartbeat()
                }
            }
            return
        }
        if (frame.optLong("connection_epoch") != epoch) return
        when (frame.optString("type")) {
            "heartbeat_ack" -> updateClock(frame)
            "dispatch" -> dispatch(frame)
            "stop" -> {
                prefs.edit().putBoolean("paused", true).commit()
                stopWork()
            }
            "revoke" -> revoke()
            "session_close" -> {
                val session = frame.getString("session_id")
                if (closedSessions.size >= contract.limits.getInt("journalEntries")) {
                    scheduleReconnect()
                    return
                }
                closedSessions.add(session)
                stopWork(session)
            }
            "cancel" -> {
                val active = running ?: return
                if (active.id in frame.getJSONArray("operation_ids").values()) stopWork(active.session)
            }
        }
    }

    private suspend fun fileOperation(tool: String, args: JSONObject, check: () -> Unit): JSONObject =
        suspendCancellableCoroutine { continuation ->
            val operation = fileExecutor.submit {
                continuation.resumeWith(runCatching { files.execute(tool, args, check) })
            }
            continuation.invokeOnCancellation { operation.cancel(true) }
        }

    private fun updateClock(frame: JSONObject) {
        val seconds = frame.get("server_time") as? Number ?: error("Missing server time")
        require(seconds.toDouble().isFinite() && seconds.toDouble() > 0)
        serverEpoch = seconds.toDouble()
        lastAck = SystemClock.elapsedRealtime()
    }

    private fun receipt(id: String, status: String, result: JSONObject = JSONObject(), error: Refusal? = null) {
        val payload = JSONObject().put("type", "result").put("connection_epoch", epoch)
            .put("operation_id", id).put("status", status).put("result", result)
        if (error != null) payload.put("error", JSONObject().put("code", error.code).put("message", error.message)
            .put("observation_reason", error.observationReason?.wire)
            .put("recovery", error.collectionRowRecovery?.let { JSONObject().put("action", it.wire) }))
        send(payload)
    }

    private fun dispatch(frame: JSONObject) {
        val id = frame.opt("operation_id") as? String ?: return
        if (!identity.matches(id)) return
        fun refuse(code: String, message: String) = receipt(id, "refused", error = Refusal(code, message))
        if (!contract.validate("operation", frame)) return refuse("invalid_dispatch", "Invalid operation frame")
        if (frame.getString("device_id") != deviceId) return
        val session = frame.getString("session_id")
        if (!identity.matches(session)) return refuse("invalid_dispatch", "Invalid session ID")
        val expiry = frame.getDouble("expires_at")
        val now = serverEpoch + (SystemClock.elapsedRealtime() - lastAck) / 1000.0
        if (expiry <= now || expiry > now + contract.limits.getInt("operationStartSeconds") + contract.limits.getInt("operationGraceSeconds"))
            return refuse("dispatch_expired", "Operation start deadline expired")
        if (journal.contains(id)) return refuse("duplicate_operation", "This operation was already admitted")
        val seq = frame.getLong("sequence")
        if (seq <= sequence) return refuse("stale_sequence", "This operation sequence is stale")
        sequence = seq
        if (paused()) return refuse("device_paused", "Local access is paused")
        if (session in closedSessions) return refuse("session_closed", "This session is closed")
        if (SystemClock.elapsedRealtime() - lastAck >= lease) { scheduleReconnect(); return }
        val tool = frame.getString("tool")
        val args = frame.getJSONObject("arguments")
        if (tool !in contract.androidTools) return refuse("unsupported_tool", "Tool is unavailable on Android")
        if (!contract.validate(tool, args)) return refuse("invalid_arguments", "Arguments do not match the tool schema")
        val required = contract.required(tool, args)
        val interaction = interactionState()
        if (required.any { it == "screen" || it == "input" } && interaction != InteractionState.Ready)
            return refuse(interaction.refusal, if (interaction == InteractionState.Locked)
                "Unlock this device to continue screen operations" else "Wake and unlock this device to continue screen operations")
        val sessionGrant = frame.getJSONArray("session_capabilities").values()
        if (required.isEmpty() || !required.all { it in grant && it in sessionGrant && available(it) })
            return refuse("capability_unavailable", "The required local capability is unavailable")
        if (running != null) return refuse("device_busy", "Another Android operation is running")
        // Preserve accepted identities across reconnects and process death. Fail closed when the bounded journal fills.
        if (journal.all.size >= contract.limits.getInt("journalEntries") ||
            !journal.edit().putBoolean(id, true).commit())
            return refuse("journal_unavailable", "The local operation journal is unavailable")

        val connection = socket
        val operation = scope.launch(start = kotlinx.coroutines.CoroutineStart.LAZY) {
            var status = "executed"
            var result = JSONObject()
            var failure: Refusal? = null
            var deliveredForVerification: String? = null
            try {
                result = withTimeout(25000) {
                    val execution = coroutineContext
                    val check = {
                        execution.ensureActive()
                        val interaction = interactionState()
                        if (required.any { it == "screen" || it == "input" } && interaction != InteractionState.Ready)
                            throw Refusal(interaction.refusal, "Device display is unavailable; observe again after unlocking")
                        if (paused() || required.any { !prefs.getBoolean(it, false) })
                            throw CancellationException("Local authorization changed")
                    }
                    check()
                    when (tool) {
                        "computer_observe" -> screen.observe(session, args, check)
                        "computer_act" -> screen.act(session, args, check) { deliveredForVerification = it }
                        else -> fileOperation(tool, args, check)
                    }
                }
            } catch (e: Refusal) {
                status = "refused"
                failure = e
                e.result?.let { result = it }
            } catch (e: Exception) {
                screen.closeSession(session)
                val delivery = deliveredForVerification
                if (delivery != null) {
                    val verificationStatus = if (e is CancellationException) "interrupted" else "unavailable"
                    result = JSONObject().put("executed", true).put("delivery", delivery)
                        .put("verification", JSONObject().put("matched", false).put("status", verificationStatus))
                } else {
                    status = "outcome_unknown"
                    failure = Refusal("outcome_unknown", "Android could not confirm the result. Do not replay this operation")
                }
            } finally {
                running = null
                if (socket != null && connection === socket && epoch > 0) receipt(id, status, result, failure)
            }
        }
        running = Running(id, session, required, operation)
        operation.start()
    }

    internal companion object {
        @Volatile var active = false
            private set
        private var instance: DeviceService? = null
        val grantedCapabilities: Set<String>
            get() = instance?.takeIf { it.epoch > 0 }?.grant.orEmpty()
        fun rebind() {
            instance?.apply {
                disconnect()
                connect()
            }
        }
        fun unbind(complete: (Boolean) -> Unit) {
            instance?.unbind(complete) ?: complete(false)
        }
        private val identity = Regex("^[A-Za-z0-9_-]{1,100}$")
    }
}


internal fun deviceHandshakeHeaders(key: String): Map<String, String> =
    if (key.isEmpty()) emptyMap() else mapOf("Authorization" to "Bearer $key")

internal class DeviceHandshake(
    private val frameLimit: Int,
    private val onUnauthorized: () -> Unit,
) : Draft_6455(emptyList(), frameLimit) {
    override fun copyInstance() = DeviceHandshake(frameLimit, onUnauthorized)

    override fun translateHandshake(buffer: ByteBuffer): Handshakedata {
        // Java-WebSocket rejects non-101 status lines before it reports a parsed handshake.
        val line = Draft.readStringLine(buffer.duplicate()).orEmpty()
        val protocol = line.substringBefore(' ')
        if (protocol == "HTTP/1.1" || protocol == "HTTP/1.0") {
            val status = line.substringAfter(' ').substringBefore(' ')
            if (status == "401" || status == "403") onUnauthorized()
        }
        return super.translateHandshake(buffer)
    }
}
