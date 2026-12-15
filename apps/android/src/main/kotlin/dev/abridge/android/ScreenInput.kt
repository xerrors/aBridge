package dev.abridge.android

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Rect
import android.graphics.Typeface
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.util.Base64
import android.view.Display
import android.view.KeyEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import android.view.accessibility.AccessibilityNodeInfo
import android.view.inputmethod.EditorInfo
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.ArrayDeque
import java.security.SecureRandom
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal class ScreenInput(
    private val service: AccessibilityService, private val imageLimit: Int,
    private val markStability: ScreenshotMarkStability,
) {
    private data class Target(
        val path: List<Int>, val bounds: Rect, val viewId: String?, val className: String?,
        val uniqueId: String?, val textFingerprint: String, val range: AndroidRange?,
        val ownerLabels: List<Target> = emptyList(),
        val actions: ElementActions = ElementActions(null, null),
        val row: CollectionRow? = null,
    )
    private data class ElementActions(val click: AccessibilityNodeInfo?, val longClick: AccessibilityNodeInfo?)
    private data class CollectionRow(val node: AccessibilityNodeInfo, val key: String?)
    private data class ObservedNode(
        val node: AccessibilityNodeInfo, val path: List<Int>, val labels: ObservationLabels,
        val matchingField: String?, val actions: ElementActions, val range: AndroidRange?,
    )
    private data class Observation(
        val reference: ObservationReference, val focus: EffectFocus?, val width: Int?, val height: Int?,
        val targets: Map<String, Target>,
        val effect: EffectFrame = EffectFrame(null, false, emptyMap()),
    ) {
        val hasScreenshot get() = width != null && height != null
    }
    private val observations = mutableMapOf<String, Observation>()
    private var revision = 0L
    private var lastCapture = -1000L
    private var nextReference = SecureRandom().nextLong().ushr(16)

    private fun observationId(): String {
        check(nextReference < (1L shl 48))
        val value = nextReference++
        val bytes = ByteArray(6) { (value shr ((5 - it) * 8)).toByte() }
        return "obs_" + Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
    }

    fun invalidate() { revision++; observations.clear() }

    fun windowChanged() {
        revision++
        // Only retain the latest identifier for diagnosis. The pixels and targets are invalid immediately.
        observations.replaceAll { _, observation ->
            Observation(observation.reference, null, null, null, emptyMap())
        }
    }

    fun closeSession(session: String) { observations.remove(session) }

    private val windowManager get() = service.getSystemService(WindowManager::class.java)
    private fun rotation(): Int = service.getSystemService(android.hardware.display.DisplayManager::class.java)
        .getDisplay(Display.DEFAULT_DISPLAY).rotation

    private fun displayBounds(): Rect = windowManager.maximumWindowMetrics.bounds
    private fun focus(root: AccessibilityNodeInfo?) =
        root?.packageName?.toString()?.let { EffectFocus(it, root.windowId, rotation()) }

    private fun uniqueId(node: AccessibilityNodeInfo): String? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) node.uniqueId else null

    private fun imeEnter(node: AccessibilityNodeInfo?): Int? {
        if (node == null || !node.isEditable || !node.isEnabled || node.isPassword) return null
        val enter = AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER
        return enter.id.takeIf { enter in node.actionList }
    }

    private enum class Navigation(val key: String, val action: Int, val exitsSurface: Boolean) {
        Back("back", AccessibilityService.GLOBAL_ACTION_BACK, false),
        Home("home", AccessibilityService.GLOBAL_ACTION_HOME, true),
    }

    @android.annotation.TargetApi(Build.VERSION_CODES.TIRAMISU)
    private fun currentEditor() = service.inputMethod?.currentInputConnection

    private fun supportedKeys(root: AccessibilityNodeInfo?, protectedSurface: Boolean): List<String> {
        if (root == null) return emptyList()
        val systemKeys = Navigation.entries.filter { !protectedSurface || it.exitsSurface }.map { it.key }
        if (protectedSurface) return systemKeys
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
            return if (currentEditor() != null) systemKeys + listOf("enter", "search", "done") else systemKeys
        return if (imeEnter(root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)) != null)
            systemKeys + "enter" else systemKeys
    }

    private suspend fun screenshot(mutable: Boolean): Bitmap {
        val spacing = 360 - (SystemClock.elapsedRealtime() - lastCapture)
        if (spacing > 0) delay(spacing)
        lastCapture = SystemClock.elapsedRealtime()
        return suspendCancellableCoroutine { continuation ->
            service.takeScreenshot(Display.DEFAULT_DISPLAY, service.mainExecutor, object : AccessibilityService.TakeScreenshotCallback {
                override fun onSuccess(result: AccessibilityService.ScreenshotResult) {
                    val handle = result.hardwareBuffer
                    try {
                        if (!continuation.isActive) return
                        val bitmap = Bitmap.wrapHardwareBuffer(handle, result.colorSpace)
                            ?.copy(Bitmap.Config.ARGB_8888, mutable) ?: error("Screenshot data is unavailable")
                        continuation.resume(bitmap)
                    } catch (e: Exception) {
                        if (continuation.isActive) continuation.resumeWithException(e)
                    } finally { handle.close() }
                }
                override fun onFailure(errorCode: Int) {
                    if (continuation.isActive) continuation.resumeWithException(
                        Refusal("screenshot_unavailable", "Android did not allow this screenshot (code ${errorCode})"))
                }
            })
        }
    }

    suspend fun observe(session: String, args: JSONObject, check: () -> Unit): JSONObject {
        if (args.has("pid") || args.has("window_id"))
            throw Refusal("unsupported_target", "Android observation uses desktop=true")
        val wantsImage = args.optBoolean("screenshot", true)
        val wantsMarks = wantsImage && args.optBoolean("annotate_elements", false)
        val query = args.optString("query").trim()
        var canRetry = true
        while (true) {
            check()
            val sequence = revision
            val markSample = if (wantsMarks) markStability.begin(SystemClock.elapsedRealtime()) else null
            val before = focus(service.rootInActiveWindow)
            val image = if (wantsImage) screenshot(markSample != null) else null
            try {
                check()
                val root = service.rootInActiveWindow
                val after = focus(root)
                val captured = before != null && before == after && sequence == revision
                val rows = JSONArray()
                val targets = mutableMapOf<String, Target>()
                val protectedSurface = after?.packageName == service.packageName
                val marks = mutableListOf<ScreenshotMark>()
                val effectElements = mutableMapOf<String, EffectElement>()
                val truncated = root != null && captured && collect(root, query, rows, targets,
                    image?.takeIf { markStability.isCurrent(markSample) && !protectedSurface }, marks,
                    effectElements.takeUnless { protectedSurface })
                val result = JSONObject().put("platform", "android")
                val original = image?.let { screenshotData(it) ?: throw Refusal(
                    "screenshot_unavailable", "Screenshot exceeds the transfer limit") }
                val marked = if (image != null && marks.isNotEmpty()) {
                    drawMarks(image, marks)
                    screenshotData(image)
                } else null

                // Let accessibility callbacks queued during tree traversal or encoding run before publishing the ID.
                suspendCancellableCoroutine<Unit> { continuation ->
                    service.mainExecutor.execute { continuation.resume(Unit) }
                }
                check()
                val publicationRoot = service.rootInActiveWindow
                val changed = sequence != revision || before != focus(publicationRoot)
                if (changed && canRetry) {
                    canRetry = false
                    continue
                }
                val confirmed = captured && !changed
                if (image != null && original != null) {
                    val useMarks = confirmed && marked != null && markStability.isCurrent(markSample)
                    result.put("geometry", JSONObject().put("width", image.width).put("height", image.height))
                        .put("image_base64", marked.takeIf { useMarks } ?: original)
                        .put("mime_type", "image/jpeg")
                    if (useMarks) result.put("screenshot_elements", JSONArray(marks.map { mark ->
                        JSONObject().put("element_ref", mark.elementRef).put("badge", mark.bounds.toJson())
                    }))
                }
                val actions = when {
                    !confirmed -> emptyList()
                    protectedSurface -> listOf("key")
                    else -> buildList {
                        addAll(listOf("click", "long_press", "click_refs", "drag", "scroll", "type", "key"))
                        if (targets.values.any { it.range?.writable == true && (it.row == null || it.row.key != null) })
                            add("set_progress")
                    }
                }
                val keys = supportedKeys(publicationRoot.takeIf { confirmed }, protectedSurface)
                val id = observationId()
                result.put("observation_id", id).put("elements", if (confirmed) rows else JSONArray())
                    .put("focus_status", if (confirmed) "confirmed" else "unconfirmed")
                    .put("pixel_actions", image != null && confirmed && !protectedSurface)
                    .put("supported_actions", JSONArray(actions))
                    .put("supported_keys", JSONArray(keys))
                if (confirmed && truncated) result.put("elements_truncated", true)
                val reference = ObservationReference(id, SystemClock.elapsedRealtime(), revision)
                val confirmedFocus = after.takeIf { confirmed }
                observations[session] = Observation(reference, confirmedFocus,
                    image?.width, image?.height, if (confirmed) targets else emptyMap(),
                    EffectFrame(confirmedFocus, confirmed && !truncated && query.isEmpty(), effectElements))
                return result
            } finally { image?.recycle() }
        }
    }

    private fun screenshotData(image: Bitmap): String? {
        val data = ByteArrayOutputStream()
        return if (image.compress(Bitmap.CompressFormat.JPEG, 82, data) && data.size() <= imageLimit)
            Base64.encodeToString(data.toByteArray(), Base64.NO_WRAP) else null
    }

    private fun Rect.toPixelBounds() = PixelBounds(left, top, right, bottom)

    private fun PixelBounds.toJson() = JSONObject().put("x", left).put("y", top)
        .put("width", width).put("height", height)

    private fun drawMarks(image: Bitmap, marks: List<ScreenshotMark>) {
        val canvas = Canvas(image)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            textAlign = Paint.Align.CENTER
            typeface = Typeface.create(Typeface.MONOSPACE, Typeface.BOLD)
        }
        for (mark in marks) {
            val bounds = mark.bounds
            val left = bounds.left.toFloat()
            val top = bounds.top.toFloat()
            val right = bounds.right.toFloat()
            val bottom = bounds.bottom.toFloat()
            paint.color = Color.WHITE
            canvas.drawRect(left, top, right, bottom, paint)
            paint.color = Color.BLACK
            canvas.drawRect(left + 1, top + 1, right - 1, bottom - 1, paint)
            paint.color = Color.WHITE
            paint.textSize = bounds.height * 0.62f
            val baseline = (top + bottom - paint.ascent() - paint.descent()) / 2
            canvas.drawText(mark.elementRef, (left + right) / 2, baseline, paint)
        }
    }

    private fun observationLabels(node: AccessibilityNodeInfo): ObservationLabels =
        if (node.isPassword) ObservationLabels() else ObservationLabels(
            node.text?.toString().orEmpty(), node.contentDescription?.toString().orEmpty(),
            node.hintText?.toString().orEmpty(), node.stateDescription?.toString().orEmpty(),
        )

    private fun collect(
        root: AccessibilityNodeInfo, query: String, rows: JSONArray, targets: MutableMap<String, Target>,
        markImage: Bitmap?, marks: MutableList<ScreenshotMark>,
        effectElements: MutableMap<String, EffectElement>?,
    ): Boolean {
        val scanLimit = 1200
        val rowLimit = 120
        val querying = query.isNotEmpty()
        val viewport = if (querying) Rect().also {
            root.getBoundsInScreen(it)
            if (!it.intersect(displayBounds())) it.setEmpty()
        } else null
        if (viewport?.isEmpty == true) return false
        val nodeBounds = Rect()
        fun visibleInObservation(node: AccessibilityNodeInfo): Boolean =
            node.isVisibleToUser && (viewport == null || nodeBounds.also(node::getBoundsInScreen).let {
                !it.isEmpty && Rect.intersects(it, viewport)
            })
        val pending = ArrayDeque<Pair<AccessibilityNodeInfo, List<Int>>>()
        val parents = mutableMapOf<AccessibilityNodeInfo, AccessibilityNodeInfo>()
        val found = mutableListOf<ObservedNode>()
        val declaredCollections = mutableSetOf<AccessibilityNodeInfo>()
        val declaredItems = mutableSetOf<AccessibilityNodeInfo>()
        fun eligibleForCollection(node: AccessibilityNodeInfo): Boolean =
            node.windowId == root.windowId && !node.isPassword &&
                (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE || !node.isAccessibilityDataSensitive)
        pending.add(root to emptyList())
        var scanned = 0
        var skippedChildren = false
        // Query scans the bounded tree because both a match and its row context can appear late.
        while (pending.isNotEmpty() && scanned++ < scanLimit && (querying || found.size < rowLimit * 2)) {
            val (node, path) = pending.removeFirst()
            if (querying && !eligibleForCollection(node)) continue
            if (node.collectionInfo != null) declaredCollections.add(node)
            if (node.collectionItemInfo != null) declaredItems.add(node)
            if (visibleInObservation(node)) {
                val labels = observationLabels(node)
                if (!querying || !labels.isEmpty || node.isCheckable || supportsNativeClick(node, false) || supportsNativeClick(node, true)) {
                    val range = androidRange(node)
                    if (!labels.isEmpty || range != null || node.isCheckable || node.isSelected || node.isFocused ||
                        supportsNativeClick(node, long = false) || supportsNativeClick(node, long = true) ||
                        node.isEditable || node.isScrollable) {
                        val actions = ElementActions(actionableAncestor(node, long = false, parents::get),
                            actionableAncestor(node, long = true, parents::get))
                        val matchingField = if (querying) labels.matchingField(query) else null
                        found.add(ObservedNode(node, path, labels, matchingField, actions, range))
                    }
                }
            }
            if (node.childCount > 200) skippedChildren = true
            for (i in 0 until minOf(node.childCount, 200)) {
                if (pending.size >= scanLimit || path.size >= 64) {
                    skippedChildren = true
                    break
                }
                node.getChild(i)?.let {
                    parents[it] = node
                    pending.add(it to (path + i))
                }
            }
        }

        val byNode = found.associateBy { it.node }
        val ownerByLabel = found.mapNotNull { label ->
            if (label.labels.isEmpty || label.actions != ElementActions(null, null)) return@mapNotNull null
            val owner = collectionOwner(label.node, parents::get)?.let(byNode::get) ?: return@mapNotNull null
            label to owner
        }.toMap()
        val owners = ownerByLabel.values.toSet()
        val namedByActions = found.filter { !it.labels.isEmpty && it.actions != ElementActions(null, null) }
            .groupBy { it.actions }
        val visible = found.map { item ->
            val node = item.node
            if (item in owners || !item.labels.isEmpty || item.range != null || node.isScrollable || node.isEditable || node.isCheckable ||
                node.isFocused || node.isSelected) item
            else namedByActions[item.actions]?.firstOrNull { named ->
                named.path.size > item.path.size && named.path.subList(0, item.path.size) == item.path
            } ?: item
        }.distinct()
        val memberships = observationCollectionMembers(
            visible.map { it.node },
            declaredCollections, declaredItems, parents::get, ::eligibleForCollection, ::visibleInObservation,
            completeScan = !skippedChildren && pending.isEmpty(),
        )
        val matches: (ObservedNode) -> Boolean = { it.matchingField != null }
        val actionGroup: (ObservedNode) -> ElementActions? =
            { it.actions.takeIf { actions -> !it.labels.isEmpty && actions in namedByActions } }
        val selected = if (querying) visible.filter { !it.labels.isEmpty || it.node in memberships }.withQueryContext(
            matches, actionGroup, collection = { memberships[it.node] },
        ) else visible
        val linkedOwners = if (querying) {
            // Extra observation context must not add labels to an action owner's validation snapshot.
            val actionLabels = visible.filter { !it.labels.isEmpty }.withQueryContext(matches, actionGroup).toSet()
            ownerByLabel.filterKeys(actionLabels::contains)
        } else ownerByLabel
        val ordered = selected.flatMap { listOfNotNull(it, linkedOwners[it]) }.distinct()
        val displayed = ordered.take(rowLimit)
        val refs = displayed.withIndex().associate { (index, item) -> item to "e${index + 1}" }
        val labelsByOwner = displayed.filter { linkedOwners[it] in refs }
            .groupBy { linkedOwners.getValue(it) }
        val rowLabels = mutableMapOf<AccessibilityNodeInfo, String>()
        val collectionRows = mutableMapOf<AccessibilityNodeInfo, CollectionRow>()
        fun observedRowLabel(node: AccessibilityNodeInfo): String? =
            rowLabels.getOrPut(node) { rowKey(node, refresh = false).orEmpty() }.ifEmpty { null }
        fun snapshot(item: ObservedNode, ownerLabels: List<Target> = emptyList()): Target {
            val node = item.node
            val actions = if (ownerLabels.isEmpty()) item.actions else ElementActions(
                node.takeIf { supportsNativeClick(it, false) }, node.takeIf { supportsNativeClick(it, true) },
            )
            val row = collectionItem(node, parents::get)?.let { itemNode ->
                collectionRows.getOrPut(itemNode) {
                    CollectionRow(itemNode, uniqueRowKey(itemNode, parents::get, ::observedRowLabel))
                }
            }
            return Target(item.path, Rect().also(node::getBoundsInScreen), node.viewIdResourceName,
                node.className?.toString(), uniqueId(node), item.labels.fingerprint(), item.range, ownerLabels, actions, row)
        }
        val groupRefs = mutableMapOf<ElementActions, String>()
        val memberRefs = mutableMapOf<ObservationCollectionMember<AccessibilityNodeInfo>, String>()
        val textBudget = ObservationTextBudget()
        val markTargets = mutableMapOf<AccessibilityNodeInfo, ScreenshotElement>()
        for (item in displayed) {
            val node = item.node
            val ref = refs.getValue(item)
            val ownerLabels = labelsByOwner[item].orEmpty().map { snapshot(it) }
            val target = snapshot(item, ownerLabels)
            targets[ref] = target
            val bounds = target.bounds
            val className = target.className
            val rowIdentified = target.row == null || target.row.key != null
            val clickable = target.actions.click != null && rowIdentified
            val longClickable = target.actions.longClick != null && rowIdentified
            val row = JSONObject().put("element_ref", ref)
            refs[linkedOwners[item]]?.let { row.put("action_owner_ref", it) }
            memberships[node]?.let { member ->
                val memberRef = memberRefs.getOrPut(member) { "c${memberRefs.size + 1}" }
                if (member.native) {
                    row.put("collection_item_ref", memberRef)
                    member.anchor.collectionItemInfo?.let { position ->
                        if (position.rowIndex >= 0) row.put("collection_row_index", position.rowIndex)
                        if (position.columnIndex >= 0) row.put("collection_column_index", position.columnIndex)
                    }
                } else row.put("collection_child_ref", memberRef)
            }
            if (querying) row.put("query_match", item.matchingField != null)
            textBudget.addTo(row, item.labels, query, item.matchingField)
            if (effectElements != null && eligibleForCollection(node) && !bounds.isEmpty) {
                val inCollection = generateSequence(node, parents::get).any {
                    it.isScrollable || it in declaredCollections || it in declaredItems
                }
                val focusedText = if (node.isEditable && node.isFocused) when {
                    node.isShowingHintText -> ""
                    node.text != null && !row.optBoolean("text_truncated") -> node.text.toString()
                    else -> null
                } else null
                val checked = when {
                    !node.isCheckable -> null
                    Build.VERSION.SDK_INT < 36 -> node.isChecked
                    node.checked == AccessibilityNodeInfo.CHECKED_STATE_PARTIAL -> null
                    else -> node.checked == AccessibilityNodeInfo.CHECKED_STATE_TRUE
                }
                effectElements[ref] = EffectElement(
                    target.uniqueId, target.viewId, target.className, target.path,
                    listOf(bounds.left, bounds.top, bounds.right, bounds.bottom),
                    inCollection, checked, node.isSelected, focusedText,
                )
            }
            row.put("role", className?.substringAfterLast('.') ?: "View")
                .put("editable", node.isEditable).put("enabled", node.isEnabled)
                .put("clickable", clickable)
                .put("selected", node.isSelected || item.actions.click?.isSelected == true)
                .put("checkable", node.isCheckable)
                .put("checked", node.isCheckable && node.isChecked)
                .put("long_clickable", longClickable)
                .put("scrollable", node.isScrollable)
                .put("bounds", JSONObject().put("x", bounds.left).put("y", bounds.top)
                    .put("width", bounds.width()).put("height", bounds.height()))
            if (node.isFocused) row.put("focused", true)
            item.range?.let { row.put("range", it.toJson().put("writable", it.writable && rowIdentified)) }
            if (!item.labels.isEmpty && item.actions in namedByActions) {
                val groupRef = groupRefs.getOrPut(item.actions) { ref }
                if (groupRef != ref) row.put("group_ref", groupRef)
            }
            rows.put(row)
            if (markImage != null && eligibleForCollection(node) && item.labels.isEmpty &&
                item !in owners && !node.isEditable &&
                ((target.actions.click == node && clickable) ||
                    (target.actions.longClick == node && longClickable))
            ) markTargets[node] = ScreenshotElement(ref, bounds.toPixelBounds())
        }
        val truncated = skippedChildren || pending.isNotEmpty() || ordered.size > rowLimit
        if (markImage != null && !truncated && markTargets.isNotEmpty()) {
            val namedTargets = namedByActions.keys.flatMap { listOfNotNull(it.click, it.longClick) }.toSet()
            val actionBounds = found.filter { item ->
                item.actions.click == item.node || item.actions.longClick == item.node
            }.distinctBy { it.node }.map { item ->
                val bounds = Rect().also(item.node::getBoundsInScreen).toPixelBounds()
                markTargets[item.node]?.takeUnless { item.node in namedTargets } ?: ScreenshotElement(null, bounds)
            }
            val labelBounds = found.filter { !it.labels.isEmpty }.map { item ->
                Rect().also(item.node::getBoundsInScreen).toPixelBounds()
            }
            marks += screenshotMarks(markImage.width, markImage.height, actionBounds, labelBounds)
        }
        return truncated
    }

    private fun target(root: AccessibilityNodeInfo, observation: Observation, ref: String): AccessibilityNodeInfo {
        val stored = observation.targets[ref]
            ?: throw Refusal("invalid_action", "Element was not in this observation")
        val node = resolveTarget(root, stored)
        for (label in stored.ownerLabels) {
            if (collectionOwner(resolveTarget(root, label)) != node)
                throw Refusal("stale_observation", "The row owner changed. Observe the screen again")
        }
        return node
    }

    private fun resolveTarget(root: AccessibilityNodeInfo, stored: Target): AccessibilityNodeInfo {
        var node = root
        for (index in stored.path) node = node.getChild(index)
            ?: throw Refusal("stale_observation", "Observe the screen again")
        val bounds = Rect().also(node::getBoundsInScreen)
        if (bounds != stored.bounds || node.viewIdResourceName != stored.viewId || node.className?.toString() != stored.className
            || uniqueId(node) != stored.uniqueId || observationLabels(node).fingerprint() != stored.textFingerprint
            || !node.isVisibleToUser || !node.isEnabled)
            throw Refusal("stale_observation", "The element changed. Observe the screen again")
        return node
    }

    private fun supportsNativeClick(node: AccessibilityNodeInfo, long: Boolean): Boolean {
        // Delegates can advertise a standard action without setting the corresponding View flag.
        return if (long) {
            node.isLongClickable || AccessibilityNodeInfo.AccessibilityAction.ACTION_LONG_CLICK in node.actionList
        } else {
            node.isClickable || AccessibilityNodeInfo.AccessibilityAction.ACTION_CLICK in node.actionList
        }
    }

    private fun collectionOwner(
        label: AccessibilityNodeInfo, parent: (AccessibilityNodeInfo) -> AccessibilityNodeInfo? = { it.parent },
    ): AccessibilityNodeInfo? {
        val center = Rect().also(label::getBoundsInScreen)
        if (center.isEmpty) return null
        return collectionActionOwner(label, parent,
            eligible = { node ->
                node.isVisibleToUser && node.isEnabled && node.windowId == label.windowId && !node.isPassword &&
                    (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE || !node.isAccessibilityDataSensitive) &&
                    Rect().also(node::getBoundsInScreen).contains(center.centerX(), center.centerY())
            },
            isBoundary = { it.isScrollable || it.isEditable || it.isCheckable },
            isCollection = { it.collectionInfo != null },
            hasNativeAction = { supportsNativeClick(it, false) || supportsNativeClick(it, true) },
        )
    }

    private fun collectionItem(
        node: AccessibilityNodeInfo, parent: (AccessibilityNodeInfo) -> AccessibilityNodeInfo? = { it.parent },
    ): AccessibilityNodeInfo? = collectionItemAncestor(node, parent,
        sameWindow = { it.windowId == node.windowId },
        isCollection = { it.collectionInfo != null },
        isItem = { it.collectionItemInfo != null },
    )

    private fun rowKey(row: AccessibilityNodeInfo, refresh: Boolean): String? = collectionRowLabel(
        row,
        children = { node -> (0 until minOf(node.childCount, 64)).asSequence().mapNotNull(node::getChild) },
        eligible = { node ->
            // A same-window content update may leave these nodes in Android's accessibility cache.
            node.windowId == row.windowId && (!refresh || node.refresh()) && node.isVisibleToUser && !node.isPassword &&
                (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE || !node.isAccessibilityDataSensitive) &&
                (if (node == row) node.collectionItemInfo != null else
                    node.collectionItemInfo == null && node.collectionInfo == null &&
                    !node.isScrollable && !node.isEditable && !node.isCheckable &&
                    node.liveRegion == View.ACCESSIBILITY_LIVE_REGION_NONE &&
                    !supportsNativeClick(node, false) && !supportsNativeClick(node, true))
        },
        label = { node -> node.contentDescription?.toString().orEmpty().ifBlank { node.text?.toString().orEmpty() } },
    )?.let { ObservationLabels(it).fingerprint() }

    private fun uniqueRowKey(
        row: AccessibilityNodeInfo, parent: (AccessibilityNodeInfo) -> AccessibilityNodeInfo?,
        label: (AccessibilityNodeInfo) -> String?,
    ): String? {
        val key = label(row) ?: return null
        val siblings = parent(row) ?: return null
        if (siblings.childCount > 120) return null
        for (index in 0 until siblings.childCount) {
            val other = siblings.getChild(index) ?: continue
            if (other != row && other.collectionItemInfo != null && label(other) == key) return null
        }
        return key
    }

    private fun selectedAction(
        element: AccessibilityNodeInfo, stored: Target, long: Boolean, recovery: CollectionRowRecovery? = null,
    ): AccessibilityNodeInfo? {
        val expected = if (long) stored.actions.longClick else stored.actions.click
        val current = if (stored.ownerLabels.isEmpty()) actionableAncestor(element, long)
            else element.takeIf { supportsNativeClick(it, long) }
        if (current != expected)
            throw Refusal("stale_observation", "The target control changed. Observe the screen again")
        if (stored.ownerLabels.isNotEmpty() && current == null)
            throw Refusal("invalid_action", "The linked row does not expose this native action")
        requireCurrentCollectionRow(element, stored, recovery)
        return current
    }

    private fun requireCurrentCollectionRow(
        element: AccessibilityNodeInfo, stored: Target, recovery: CollectionRowRecovery? = null,
    ) {
        requireCollectionRowIdentity(stored.row?.node, stored.row?.key, collectionItem(element), recovery) { row ->
            uniqueRowKey(row, { it.parent }) { rowKey(it, refresh = true) }
        }
    }

    private fun actionableAncestor(
        node: AccessibilityNodeInfo, long: Boolean, parent: (AccessibilityNodeInfo) -> AccessibilityNodeInfo? = { it.parent },
    ): AccessibilityNodeInfo? {
        val initial = Rect().also(node::getBoundsInScreen)
        if (initial.isEmpty) return null
        var candidate = node
        repeat(5) {
            if (!candidate.isVisibleToUser || !candidate.isEnabled || candidate.windowId != node.windowId)
                return null
            val bounds = Rect().also(candidate::getBoundsInScreen)
            if (!bounds.contains(initial.centerX(), initial.centerY()) || candidate.isScrollable)
                return null
            if (supportsNativeClick(candidate, long)) return candidate
            candidate = parent(candidate) ?: return null
        }
        return null
    }

    private fun elementPoint(node: AccessibilityNodeInfo): Pair<Float, Float> {
        val bounds = Rect().also(node::getBoundsInScreen)
        if (!bounds.intersect(displayBounds()) || bounds.isEmpty)
            throw Refusal("invalid_action", "The element is outside the display")
        return bounds.exactCenterX() to bounds.exactCenterY()
    }

    private fun points(obs: Observation, x: Double, y: Double): Pair<Float, Float> {
        val width = obs.width ?: throw Refusal("screenshot_required", "Request a screenshot before using coordinates")
        val height = obs.height ?: throw Refusal("screenshot_required", "Request a screenshot before using coordinates")
        if (!x.isFinite() || !y.isFinite() || x < 0 || y < 0 || x >= width || y >= height)
            throw Refusal("invalid_action", "Coordinates are outside the screenshot")
        return x.toFloat() to y.toFloat()
    }

    private suspend fun gesture(start: Pair<Float, Float>, end: Pair<Float, Float>, duration: Long) {
        val path = Path().apply {
            moveTo(start.first, start.second)
            if (start != end) lineTo(end.first, end.second)
        }
        val request = GestureDescription.Builder().addStroke(GestureDescription.StrokeDescription(path, 0, duration)).build()
        suspendCancellableCoroutine<Unit> { continuation ->
            val accepted = service.dispatchGesture(request, object : AccessibilityService.GestureResultCallback() {
                override fun onCompleted(gestureDescription: GestureDescription) {
                    if (continuation.isActive) continuation.resume(Unit)
                }
                override fun onCancelled(gestureDescription: GestureDescription) {
                    if (continuation.isActive) continuation.resumeWithException(IllegalStateException("Gesture interrupted"))
                }
            }, null)
            if (!accepted && continuation.isActive) continuation.resumeWithException(
                Refusal("input_unavailable", "Android declined the gesture"))
        }
    }

    suspend fun act(
        session: String, args: JSONObject, check: () -> Unit, onVerificationStart: (String) -> Unit,
    ): JSONObject {
        return try {
            actOnce(session, args, check, onVerificationStart)
        } catch (refused: Refusal) {
            val screenshot = args.optBoolean("screenshot", false)
            if (!args.optBoolean("observe_after", true) || !canRefreshRefusedAction(refused.code, screenshot))
                throw refused
            // Only these preflight refusals permit recovery. Refresh the screen without replaying input.
            val observation = try {
                withTimeoutOrNull(2000L) { observe(session, followUpArgs(screenshot), check) }
            } catch (_: Refusal) {
                null
            }
            if (observation == null) throw refused
            throw Refusal(refused.code, refused.message.orEmpty(), JSONObject().put("observation", observation),
                refused.observationReason, refused.collectionRowRecovery)
        }
    }

    private fun followUpArgs(screenshot: Boolean): JSONObject =
        JSONObject().put("desktop", true).put("screenshot", screenshot)

    private fun longPressDuration(): Long = maxOf(700L, ViewConfiguration.getLongPressTimeout().toLong() + 150)

    private suspend fun actOnce(
        session: String, args: JSONObject, check: () -> Unit, onVerificationStart: (String) -> Unit,
    ): JSONObject {
        val observation = observations[session] ?: throw Refusal(
            "stale_observation", ObservationRefusal.NOT_CURRENT.message,
            observationReason = ObservationRefusal.NOT_CURRENT,
        )
        val refusal = observation.reference.refusal(args.getString("observation_id"), SystemClock.elapsedRealtime(), revision)
        if (refusal != null) throw Refusal("stale_observation", refusal.message, observationReason = refusal)
        val root = service.rootInActiveWindow
        if (root == null || observation.focus == null) throw Refusal("focus_unavailable", "Observe an active Android window")
        if (observation.focus != focus(root))
            throw Refusal("focus_changed", "The active window changed. Observe again")
        val action = args.getJSONObject("action")
        if ((action.optJSONArray("modifiers")?.length() ?: 0) != 0)
            throw Refusal("unsupported_action", "Android does not support keyboard modifiers")
        val kind = action.getString("type")
        val verify = args.optJSONObject("verify")
        if (verify != null && kind == "click_refs")
            throw Refusal("unsupported_verification", "Visible verification requires one Android input action")
        val keyName = action.optString("key").lowercase()
        val navigation = if (kind == "key") Navigation.entries.find { it.key == keyName } else null
        if (observation.focus.packageName == service.packageName && navigation?.exitsSurface != true)
            throw Refusal("protected_surface", "Local aBridge settings require direct user input")
        val elementRef = action.opt("element_ref") as? String
        val element = elementRef?.let { target(root, observation, it) }
        val result = JSONObject().put("executed", true)
        val consume: () -> Unit = {
            check()
            observations.remove(session)
        }
        val delivery = when (kind) {
            "click", "long_press" -> {
                if (action.optString("button", "left") != "left")
                    throw Refusal("unsupported_action", "Android click is a primary touch")
                val long = kind == "long_press"
                val actionable = element?.let {
                    val recovery = if (observation.hasScreenshot) CollectionRowRecovery.SELECT_SCREEN_COORDINATES
                        else CollectionRowRecovery.OBSERVE_SCREENSHOT
                    selectedAction(it, observation.targets.getValue(elementRef), long, recovery)
                }
                if (actionable != null) {
                    val nativeAction = if (long) AccessibilityNodeInfo.ACTION_LONG_CLICK else AccessibilityNodeInfo.ACTION_CLICK
                    consume()
                    if (!actionable.performAction(nativeAction))
                        throw Refusal("invalid_action", "The element did not accept this action")
                    "accessibility_action"
                } else {
                    val point = if (element == null) points(observation, action.getDouble("x"), action.getDouble("y"))
                    else elementPoint(element)
                    consume()
                    gesture(point, point, if (long) longPressDuration() else 65L)
                    "touch_gesture"
                }
            }
            "click_refs" -> {
                val refs = action.getJSONArray("element_refs").values().filterIsInstance<String>()
                result.put("steps", clickRefs(session, observation, refs, check))
                "accessibility_action"
            }
            "drag" -> {
                val start = points(observation, action.getDouble("x"), action.getDouble("y"))
                val end = points(observation, action.getDouble("to_x"), action.getDouble("to_y"))
                consume()
                gesture(start, end, if (start == end) longPressDuration() else 420L)
                "touch_gesture"
            }
            "scroll" -> {
                val bounds = Rect().also(root::getBoundsInScreen)
                if (!bounds.intersect(displayBounds()) || bounds.width() < 2 || bounds.height() < 2)
                    throw Refusal("focus_unavailable", "The active window has no usable scroll area")
                val x = bounds.exactCenterX()
                val y = bounds.exactCenterY()
                val dx = action.optDouble("delta_x", 0.0).coerceIn(-bounds.width() * .36, bounds.width() * .36).toFloat()
                val dy = action.getDouble("delta_y").coerceIn(-bounds.height() * .36, bounds.height() * .36).toFloat()
                consume()
                gesture(x to y, (x - dx) to (y - dy), 380)
                "touch_gesture"
            }
            "type" -> {
                val node = element ?: root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
                    ?: throw Refusal("focus_unavailable", "Focus an editable field before typing")
                if (!node.isEditable || !node.isEnabled || node.isPassword)
                    throw Refusal("invalid_action", "This field does not accept accessible text input")
                if (elementRef != null) requireCurrentCollectionRow(node, observation.targets.getValue(elementRef))
                val text = action.getString("text")
                val params = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text) }
                consume()
                if (!node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, params))
                    throw Refusal("invalid_action", "This editor did not accept text replacement")
                "accessibility_action"
            }
            "set_progress" -> {
                val node = element ?: throw Refusal("invalid_action", "Choose a writable range element")
                val stored = observation.targets.getValue(elementRef)
                requireCurrentCollectionRow(node, stored)
                val value = validateAndroidProgress(action.getDouble("value"), stored.range, androidRange(node))
                val params = Bundle().apply { putFloat(AccessibilityNodeInfo.ACTION_ARGUMENT_PROGRESS_VALUE, value) }
                consume()
                if (!node.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SET_PROGRESS.id, params))
                    throw Refusal("invalid_action", "The range control did not accept this value")
                "accessibility_action"
            }
            "key" -> {
                key(root, keyName, navigation, consume)
                "android_key"
            }
            else -> throw Refusal("unsupported_action", "This action is unavailable on Android")
        }
        result.put("delivery", delivery)

        if (verify != null) {
            onVerificationStart(delivery)
            verifyVisible(session, verify, args.optBoolean("screenshot", false), result, check)
        } else if (args.optBoolean("observe_after", true)) {
            delay(args.optLong("wait_after_ms", 2000))
            try {
                result.put("observation", observe(session, followUpArgs(args.optBoolean("screenshot", false)), check))
            } catch (e: Refusal) {
                result.put("observation_error", JSONObject().put("code", e.code).put("message", e.message))
            }
        }
        val after = observations[session]?.takeIf {
            it.reference.id == result.optJSONObject("observation")?.optString("observation_id")
        }?.effect
        result.put("effect", observationEffect(observation.effect, after, kind, elementRef))
        return result
    }

    private suspend fun verifyVisible(
        session: String, verify: JSONObject, screenshot: Boolean, result: JSONObject, check: () -> Unit,
    ) {
        val label = verify.getString("label")
        val role = verify.opt("role") as? String
        val observationArgs = followUpArgs(false).put("query", label)
        var observation: JSONObject? = null
        try {
            withTimeoutOrNull(verify.getLong("timeout_ms")) {
                do {
                    observation = observe(session, observationArgs, check)
                    if (visibleVerification(observation, label, role).getBoolean("matched")) break
                    delay(200)
                } while (true)
            }
            if (screenshot) {
                try {
                    observation = withTimeoutOrNull(2000L) {
                        observe(session, observationArgs.put("screenshot", true), check)
                    } ?: throw Refusal("screenshot_unavailable", "Android could not capture the verification screenshot")
                } catch (e: Refusal) {
                    if (e.code != "screenshot_unavailable") throw e
                    result.put("observation_error", JSONObject().put("code", e.code).put("message", e.message))
                    val current = observations[session]
                    if (current?.reference?.id != observation?.optString("observation_id") ||
                        current?.reference?.revision != revision) observation = null
                }
            }
            observation?.let { result.put("observation", it) }
            result.put("verification", visibleVerification(observation, label, role))
        } catch (e: Refusal) {
            result.put("observation_error", JSONObject().put("code", e.code).put("message", e.message))
                .put("verification", visibleVerification(null, label, role))
        }
    }

    /**
     * Native clicks for independent controls in one window. Every step resolves the original
     * reference against the current tree. A changed target ends the batch before the next click.
     */
    private suspend fun clickRefs(
        session: String, observation: Observation, refs: List<String>, check: () -> Unit,
    ): JSONObject {
        fun resolve(ref: String): AccessibilityNodeInfo {
            val root = service.rootInActiveWindow
            if (root == null || focus(root) != observation.focus || revision != observation.reference.revision)
                throw Refusal("focus_changed", "The active window changed")
            return selectedAction(target(root, observation, ref), observation.targets.getValue(ref), long = false)
                ?: throw Refusal("invalid_action", "Every batch target must support native click")
        }
        // Validate the entire initial selection before the first effect. Never batch the same control twice.
        val initial = refs.map(::resolve)
        if (initial.toSet().size != refs.size)
            throw Refusal("invalid_action", "Batch references resolve to the same control")
        check()
        observations.remove(session)
        val applied = JSONArray()
        var failure: JSONObject? = null
        for ((index, ref) in refs.withIndex()) {
            try {
                check()
                val control = resolve(ref)
                if (control != initial[index])
                    throw Refusal("stale_observation", "The target control changed")
                if (!control.performAction(AccessibilityNodeInfo.ACTION_CLICK))
                    throw Refusal("invalid_action", "The current control did not accept a native click")
                applied.put(ref)
                if (applied.length() < refs.size) delay(120)
            } catch (e: Refusal) {
                if (applied.length() == 0) throw e
                failure = JSONObject().put("code", e.code).put("message", e.message).put("element_ref", ref)
                break
            }
        }
        return JSONObject().put("applied_refs", applied).apply {
            if (failure != null) put("step_error", failure)
        }
    }

    private fun key(root: AccessibilityNodeInfo, name: String, navigation: Navigation?, consume: () -> Unit) {
        if (navigation != null) {
            consume()
            if (!service.performGlobalAction(navigation.action))
                throw Refusal("invalid_action", "Android declined the system key")
            return
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            if (name == "search" || name == "done")
                throw Refusal("unsupported_action", "Explicit Search and Done keys require Android 13 or newer")
            if (name != "enter" && name != "return")
                throw Refusal("unsupported_action", "This key is unavailable on Android")
            val focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
            val action = imeEnter(focused)
                ?: throw Refusal("input_unavailable", "The focused editor does not expose its enter action")
            consume()
            if (!focused.performAction(action)) throw Refusal("invalid_action", "Android declined the editor action")
            return
        }
        val action = when (name) {
            "search" -> EditorInfo.IME_ACTION_SEARCH
            "done" -> EditorInfo.IME_ACTION_DONE
            "enter", "return" -> EditorInfo.IME_ACTION_NONE
            else -> throw Refusal("unsupported_action", "This key is unavailable on Android")
        }
        val editor = currentEditor()
            ?: throw Refusal("input_unavailable", "No compatible editor is active")
        consume()
        if (action == EditorInfo.IME_ACTION_NONE) {
            editor.sendKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_ENTER))
            editor.sendKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_ENTER))
        } else editor.performEditorAction(action)
    }
}
