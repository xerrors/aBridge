package dev.abridge.android

import org.json.JSONArray
import org.json.JSONObject

internal data class EffectFocus(val packageName: String, val window: Int, val rotation: Int)

internal data class EffectElement(
    val uniqueId: String?,
    val viewId: String?,
    val className: String?,
    val path: List<Int>,
    val bounds: List<Int>,
    val inScrollableContent: Boolean,
    val checked: Boolean?,
    val selected: Boolean,
    val focusedText: String?,
)

internal data class EffectFrame(
    val focus: EffectFocus?,
    val complete: Boolean,
    val elements: Map<String, EffectElement>,
)

internal fun observationEffect(
    before: EffectFrame,
    after: EffectFrame?,
    kind: String,
    ref: String?,
): JSONObject {
    val changes = JSONArray()
    fun change(property: String, from: Any, to: Any) {
        if (from != to) changes.put(JSONObject().put("property", property).put("before", from).put("after", to))
    }

    var comparableTarget = false
    val oldFocus = before.focus
    val newFocus = after?.focus
    if (oldFocus != null && newFocus != null) {
        change("package", oldFocus.packageName, newFocus.packageName)
        if (oldFocus.window >= 0 && newFocus.window >= 0) change("window", oldFocus.window, newFocus.window)
        if (oldFocus == newFocus && oldFocus.window >= 0) {
            val complete = before.complete && after.complete
            val old = when {
                ref != null && kind in setOf("click", "long_press", "type") -> before.elements[ref]
                ref == null && kind == "type" -> before.elements.values.singleOrNull { it.focusedText != null }
                else -> null
            }
            val next = old?.let { matchingEffectElement(it, before, after, complete) }
            if (old != null && next != null) {
                if (old.checked != null && next.checked != null) change("checked", old.checked, next.checked)
                change("selected", old.selected, next.selected)
                val oldText = old.focusedText
                val newText = next.focusedText
                val comparableText = oldText != null && newText != null
                if (kind == "type" && comparableText && oldText != newText)
                    changes.put(JSONObject().put("property", "text"))
                comparableTarget = complete && if (kind == "type") comparableText else
                    old.checked != null && next.checked != null
            }
        }
    }
    val status = when {
        changes.length() > 0 -> "changed"
        comparableTarget -> "no_change_observed"
        else -> "unknown"
    }
    return JSONObject().put("status", status).put("changes", changes)
}

private fun matchingEffectElement(
    old: EffectElement, before: EffectFrame, after: EffectFrame, complete: Boolean,
): EffectElement? {
    if (old.inScrollableContent) return null
    val next = when {
        !old.uniqueId.isNullOrEmpty() && before.elements.values.count { it.uniqueId == old.uniqueId } == 1 ->
            after.elements.values.singleOrNull { it.uniqueId == old.uniqueId }
        old.uniqueId == null && complete && !old.viewId.isNullOrEmpty() &&
            before.elements.values.count { it.viewId == old.viewId } == 1 ->
            after.elements.values.singleOrNull { it.viewId == old.viewId }?.takeIf {
                it.uniqueId == null && !it.inScrollableContent && old.path == it.path && old.bounds == it.bounds
            }
        else -> null
    }
    return next?.takeIf { !it.inScrollableContent && old.className != null && old.className == it.className }
}
