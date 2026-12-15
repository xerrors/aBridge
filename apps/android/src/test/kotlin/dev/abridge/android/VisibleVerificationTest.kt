package dev.abridge.android

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VisibleVerificationTest {
    private fun node(ref: String, text: String, role: String = "TextView"): JSONObject =
        JSONObject().put("element_ref", ref).put("text", text).put("role", role).put("query_match", true)

    private fun observation(vararg rows: JSONObject): JSONObject =
        JSONObject().put("focus_status", "confirmed").put("elements", JSONArray(rows.toList()))

    @Test
    fun requiresAnExactDirectLabelOnAUniqueElement() {
        val decoy = node("e1", "Not Published")
        val context = node("e2", "Published").put("query_match", false)
        val visible = node("e3", "").put("state_description", "Published")
        val duplicate = node("e4", "Published", "Button")
        assertEquals("not_seen", visibleVerification(observation(decoy, context), "Published", null).getString("status"))
        assertEquals("not_seen", visibleVerification(observation(visible), "published", null).getString("status"))
        assertEquals("ambiguous", visibleVerification(observation(visible, duplicate), "Published", null).getString("status"))
        val match = visibleVerification(observation(visible, duplicate), "Published", "TextView")
        assertTrue(match.getBoolean("matched"))
        assertEquals("e3", match.getString("element_ref"))
    }

    @Test
    fun treatsMissingIncompleteAndTruncatedObservationsConservatively() {
        val exact = node("e1", "Published")
        val incomplete = observation(exact).put("focus_status", "unconfirmed")
        val bounded = observation(exact).put("elements_truncated", true)
        for (unavailable in listOf(null, incomplete, bounded)) {
            val result = visibleVerification(unavailable, "Published", null)
            assertFalse(result.getBoolean("matched"))
            assertEquals("unavailable", result.getString("status"))
        }
        val clipped = observation(exact.put("text_truncated", true))
        assertEquals("not_seen", visibleVerification(clipped, "Published", null).getString("status"))
    }
}
