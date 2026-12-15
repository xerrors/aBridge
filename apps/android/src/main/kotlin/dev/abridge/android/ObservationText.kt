package dev.abridge.android

import org.json.JSONObject
import java.security.MessageDigest

private const val PREVIEW_LENGTH = 240
private const val LONG_TEXT_LIMIT = 8192
private const val EXTRA_TEXT_BUDGET = 12288

internal class ObservationLabels(
    text: String = "",
    contentDescription: String = "",
    hint: String = "",
    stateDescription: String = "",
) {
    private val primary = text.ifBlank { contentDescription }
    val fields = linkedMapOf(
        "text" to primary,
        "content_description" to contentDescription.takeUnless { it == primary }.orEmpty(),
        "hint" to hint.takeUnless { it == primary || it == contentDescription }.orEmpty(),
        "state_description" to stateDescription.takeUnless { it == primary || it == contentDescription || it == hint }.orEmpty(),
    )
    val isEmpty = fields.values.none(String::isNotBlank)

    fun matchingField(query: String): String? = fields.entries.firstOrNull {
        it.value.contains(query, ignoreCase = true)
    }?.key

    fun fingerprint(): String {
        // Action validation uses the complete text and description, including text beyond the response budget.
        val digest = MessageDigest.getInstance("SHA-256")
        for (value in listOf(primary, fields.getValue("content_description"), fields.getValue("hint"))) {
            digest.update(value.length.toString().toByteArray())
            digest.update(0)
            digest.update(value.toByteArray())
        }
        return digest.digest().toHexString()
    }
}

internal class ObservationTextBudget {
    private var extraRemaining = EXTRA_TEXT_BUDGET

    fun addTo(row: JSONObject, labels: ObservationLabels, query: String, matchingField: String?) {
        for ((field, source) in labels.fields) {
            if (field != "text" && source.isBlank()) continue
            val match = if (field == matchingField) source.indexOf(query, ignoreCase = true) else 0
            val matchLength = if (field == matchingField) query.length else 0
            val expand = if (query.isEmpty()) field == "text" else field == matchingField
            val limit = if (expand) minOf(LONG_TEXT_LIMIT, PREVIEW_LENGTH + extraRemaining) else PREVIEW_LENGTH
            var start = if (match + matchLength > limit) {
                minOf(match - (limit - matchLength) / 2, source.length - limit)
            } else 0
            if (start > 0 && source[start].isLowSurrogate() && source[start - 1].isHighSurrogate()) start--
            var end = minOf(source.length, start + limit)
            if (end > start && end < source.length && source[end - 1].isHighSurrogate() && source[end].isLowSurrogate()) end--

            extraRemaining -= (end - start - PREVIEW_LENGTH).coerceAtLeast(0)
            row.put(field, source.substring(start, end))
            if (end - start < source.length) {
                row.put("${field}_truncated", true)
                row.put("${field}_length", source.length)
            }
            if (start != 0) row.put("${field}_offset", start)
        }
    }
}
