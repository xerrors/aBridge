package dev.abridge.android

import org.junit.Assert.assertEquals
import org.junit.Test

class ObservationQueryTest {
    private data class Label(val text: String, val group: Int? = null)

    private val screen = listOf(
        Label("Delivery", 1), Label("West entrance · 09:30", 1),
        Label("Delivery", 2), Label("East entrance · 15:45", 2),
        Label("Pickup", 3), Label("South entrance · 16:20", 3),
        Label("Delivery settings"),
    )

    private fun query(term: String, limit: Int = 120): List<Pair<String, Boolean>> {
        fun matches(label: Label) = ObservationLabels(label.text).matchingField(term) != null
        return screen.withQueryContext(::matches, Label::group)
            .take(limit)
            .map { it.text to matches(it) }
    }

    @Test
    fun sameTitleRetainsEachRowsOwnLabels() {
        assertEquals(
            listOf(
                "Delivery" to true, "Delivery" to true, "Delivery settings" to true,
                "West entrance · 09:30" to false, "East entrance · 15:45" to false,
            ),
            query("delivery"),
        )
    }

    @Test
    fun matchingSubtitleOnlyIncludesItsOwnGroup() {
        assertEquals(
            listOf("East entrance · 15:45" to true, "Delivery" to false),
            query("15:45"),
        )
    }

    @Test
    fun unrelatedLabelsDoNotAppearWithoutAMatch() {
        assertEquals(emptyList<Pair<String, Boolean>>(), query("warehouse"))
    }

    @Test
    fun everyDirectMatchTakesPrecedenceOverContextAtTheRowLimit() {
        assertEquals(
            listOf("Delivery" to true, "Delivery" to true, "Delivery settings" to true),
            query("delivery", limit = 3),
        )
    }
    @Test
    fun collectionContextKeepsOriginalGroupPriorityAndDoesNotExpandTransitively() {
        data class Field(val text: String, val action: Int, val collection: Int)
        val match = Field("Meter", 1, 1)
        val structural = Field("Reading", 2, 1)
        val action = Field("Gauge", 1, 2)
        val unrelated = Field("Unit", 2, 2)
        val fields = listOf(structural, action, unrelated, match)

        assertEquals(listOf(match, action, structural),
            fields.withQueryContext({ it == match }, Field::action, Field::collection))
    }

}
