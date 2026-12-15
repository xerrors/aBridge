package dev.abridge.android

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ObservationTextTest {
    private fun output(labels: ObservationLabels, query: String = "", budget: ObservationTextBudget = ObservationTextBudget()): JSONObject =
        JSONObject().also { budget.addTo(it, labels, query, labels.matchingField(query).takeIf { query.isNotEmpty() }) }

    @Test
    fun returnsLongTextAndKeepsActionIdentitySensitiveToUnreportedChanges() {
        val content = "A".repeat(1000) + "end of visible editor text"
        assertEquals(content, output(ObservationLabels(text = content)).getString("text"))

        val longText = "A".repeat(9000)
        val original = ObservationLabels(text = longText)
        val changed = ObservationLabels(text = longText.dropLast(1) + "B")
        val row = output(original)
        assertEquals(8192, row.getString("text").length)
        assertEquals(9000, row.getInt("text_length"))
        assertTrue(row.getBoolean("text_truncated"))
        assertNotEquals(original.fingerprint(), changed.fingerprint())
    }

    @Test
    fun preservesDescriptionsAlongsideTextAndSearchesBeforeTruncating() {
        val description = "Context ".repeat(1600) + "Friday, 22 September"
        val labels = ObservationLabels(text = "22", contentDescription = description, stateDescription = "Unavailable")
        val row = output(labels, "friday, 22")
        assertEquals("22", row.getString("text"))
        assertTrue(row.getString("content_description").contains("Friday, 22 September"))
        assertTrue(row.getInt("content_description_offset") > 0)
        assertEquals("Unavailable", row.getString("state_description"))
        assertEquals("state_description", labels.matchingField("UNAVAILABLE"))
        assertNull(labels.matchingField("missing"))
        assertFalse(output(ObservationLabels(text = "22", contentDescription = "22")).has("content_description"))
        assertEquals("Open menu", output(ObservationLabels(contentDescription = "Open menu")).getString("text"))
    }

    @Test
    fun boundsSharedExtraTextWithoutDroppingShortLabelsOrSplittingSurrogates() {
        val budget = ObservationTextBudget()
        val boundary = "A".repeat(8191) + "😀" + "B".repeat(1000)
        val longText = ObservationLabels(text = "X".repeat(9000))
        val first = output(ObservationLabels(text = boundary), budget = budget).getString("text")
        assertEquals(8191, first.length)
        assertEquals(4577, output(longText, budget = budget).getString("text").length)
        assertEquals(240, output(longText, budget = budget).getString("text").length)
        assertEquals("Save", output(ObservationLabels(text = "Save"), budget = budget).getString("text"))
    }
}
