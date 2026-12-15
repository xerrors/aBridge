package dev.abridge.android

import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONObject

internal data class AndroidRange(
    val min: Float,
    val max: Float,
    val value: Float,
    val type: String,
    val writable: Boolean,
) {
    fun toJson(): JSONObject = JSONObject().put("min", min.toDouble()).put("max", max.toDouble())
        .put("value", value.toDouble()).put("type", type).put("writable", writable)
}

internal fun androidRange(node: AccessibilityNodeInfo): AndroidRange? {
    val range = node.rangeInfo ?: return null
    if (!range.min.isFinite() || !range.max.isFinite() || !range.current.isFinite() || range.min > range.max) return null
    val type = when (range.type) {
        AccessibilityNodeInfo.RangeInfo.RANGE_TYPE_INT -> "integer"
        AccessibilityNodeInfo.RangeInfo.RANGE_TYPE_FLOAT -> "float"
        AccessibilityNodeInfo.RangeInfo.RANGE_TYPE_PERCENT -> "percent"
        else -> return null
    }
    val writable = node.isEnabled && AccessibilityNodeInfo.AccessibilityAction.ACTION_SET_PROGRESS in node.actionList
    return AndroidRange(range.min, range.max, range.current, type, writable)
}
