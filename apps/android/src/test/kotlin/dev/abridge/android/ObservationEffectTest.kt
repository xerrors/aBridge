package dev.abridge.android

import org.junit.Assert.assertEquals
import org.junit.Test

class ObservationEffectTest {
    private val focus = EffectFocus("dev.example", 42, 0)
    private val control = EffectElement(
        "native-checkbox", "dev.example:id/check", "CheckBox", listOf(0),
        listOf(10, 20, 100, 60), false, false, false, null,
    )

    private fun frame(vararg elements: Pair<String, EffectElement>, complete: Boolean = true) =
        EffectFrame(focus, complete, elements.toMap())

    @Test fun observesCheckboxAcrossReassignedReferences() {
        val before = frame("e1" to control)
        val after = frame("e7" to control.copy(checked = true, selected = true))
        val effect = observationEffect(before, after, "click", "e1")
        assertEquals("changed", effect.getString("status"))
        val changes = effect.getJSONArray("changes")
        assertEquals(2, changes.length())
        assertEquals("checked", changes.getJSONObject(0).getString("property"))
        assertEquals(false, changes.getJSONObject(0).getBoolean("before"))
        assertEquals(true, changes.getJSONObject(0).getBoolean("after"))
        assertEquals("selected", changes.getJSONObject(1).getString("property"))
    }

    @Test fun identifiesUniqueResourceControlOutsideScrollableContent() {
        val node = control.copy(uniqueId = null)
        assertEquals("changed", observationEffect(
            frame("e1" to node), frame("e2" to node.copy(checked = true)), "click", "e1",
        ).getString("status"))
        assertEquals("unknown", observationEffect(
            frame("e1" to node), frame("e2" to node.copy(checked = true, inScrollableContent = true)), "click", "e1",
        ).getString("status"))
        assertEquals("unknown", observationEffect(
            frame("e1" to node), frame("e2" to node, "e3" to node.copy(path = listOf(1))), "click", "e1",
        ).getString("status"))
    }

    @Test fun rejectsReusedReferenceAndIncompleteOrMissingObservation() {
        val before = frame("e1" to control)
        for (after in listOf(
            frame("e1" to control.copy(uniqueId = "replacement", checked = true)),
            frame("e1" to control, complete = false),
            frame(),
            frame("e1" to control).copy(focus = null),
            null,
        )) {
            val effect = observationEffect(before, after, "click", "e1")
            assertEquals("unknown", effect.getString("status"))
            assertEquals(0, effect.getJSONArray("changes").length())
        }
        assertEquals("no_change_observed", observationEffect(before, before, "click", "e1").getString("status"))
    }

    @Test fun comparesCompleteFocusedTextWithoutReturningValues() {
        val editor = control.copy(checked = null, focusedText = "private")
        val before = frame("e1" to editor)
        val after = frame("e2" to editor.copy(focusedText = "replaced"))
        val effect = observationEffect(before, after, "type", null)
        assertEquals("changed", effect.getString("status"))
        val change = effect.getJSONArray("changes").getJSONObject(0)
        assertEquals("text", change.getString("property"))
        assertEquals(1, change.length())
        val partial = frame("e2" to editor.copy(focusedText = null))
        assertEquals("unknown", observationEffect(before, partial, "type", null).getString("status"))
    }

    @Test fun ignoresChangesToControlsOtherThanTheTarget() {
        val neighbor = control.copy(uniqueId = "neighbor")
        val before = frame("e1" to control, "e2" to neighbor)
        val after = frame("e1" to control, "e2" to neighbor.copy(checked = true))
        val targeted = observationEffect(before, after, "click", "e1")
        assertEquals("no_change_observed", targeted.getString("status"))
        assertEquals(0, targeted.getJSONArray("changes").length())
        assertEquals("unknown", observationEffect(before, after, "click", null).getString("status"))
        assertEquals("unknown", observationEffect(before, after, "click_refs", null).getString("status"))
    }

    @Test fun reportsWindowChangeWithoutCorrelatingElementsAcrossWindows() {
        val before = frame("e1" to control)
        val after = frame("e1" to control.copy(checked = true)).copy(focus = focus.copy(window = 43))
        val effect = observationEffect(before, after, "key", null)
        assertEquals("changed", effect.getString("status"))
        val changes = effect.getJSONArray("changes")
        assertEquals(1, changes.length())
        assertEquals("window", changes.getJSONObject(0).getString("property"))
    }
}
