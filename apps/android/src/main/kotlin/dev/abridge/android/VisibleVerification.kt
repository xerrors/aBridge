package dev.abridge.android

import org.json.JSONObject

internal fun visibleVerification(observation: JSONObject?, label: String, role: String?): JSONObject {
    val result = JSONObject().put("matched", false)
    if (observation?.optString("focus_status") != "confirmed" || observation.optBoolean("elements_truncated"))
        return result.put("status", "unavailable")

    val elements = observation.getJSONArray("elements")
    val fields = listOf("text", "content_description", "state_description")
    var match: JSONObject? = null
    for (index in 0 until elements.length()) {
        val item = elements.getJSONObject(index)
        if (!item.optBoolean("query_match") || (role != null && role != item.optString("role"))) continue
        if (fields.none { item.optString(it) == label && !item.optBoolean("${it}_truncated") }) continue
        if (match != null) return result.put("status", "ambiguous")
        match = item
    }
    return if (match == null) result.put("status", "not_seen")
    else result.put("status", "matched").put("matched", true).put("element_ref", match.getString("element_ref"))
}
