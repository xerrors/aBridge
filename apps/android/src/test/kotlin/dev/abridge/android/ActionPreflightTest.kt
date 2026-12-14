package dev.abridge.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class ActionPreflightTest {
    private val integerRange = AndroidRange(0f, 255f, 130f, "integer", writable = true)

    @Test
    fun observationRefusalDistinguishesKnownWindowChangeFromAnOldOrExpiredReference() {
        val current = ObservationReference("obs_12345678", time = 25L, revision = 3L)
        assertEquals(null, current.refusal(current.id, now = 120_025L, revision = 3L))
        assertEquals(ObservationRefusal.WINDOW_CHANGED, current.refusal(current.id, now = 627L, revision = 4L))
        assertEquals(ObservationRefusal.EXPIRED, current.refusal(current.id, now = 120_026L, revision = 4L))
        assertEquals(ObservationRefusal.NOT_CURRENT, current.refusal("obs_12345677", now = 627L, revision = 4L))
        assertEquals(ObservationRefusal.NOT_CURRENT,
            (null as ObservationReference?).refusal(current.id, now = 627L, revision = 4L))
    }

    @Test
    fun refreshAppliesOnlyToPreflightRefusals() {
        for (code in listOf("stale_observation", "focus_changed", "focus_unavailable")) {
            assertTrue(canRefreshRefusedAction(code, screenshotRequested = false))
        }
        assertFalse(canRefreshRefusedAction("screenshot_required", screenshotRequested = false))
        assertTrue(canRefreshRefusedAction("screenshot_required", screenshotRequested = true))
        for (code in listOf("invalid_action", "outcome_unknown", "protected_surface", "input_unavailable")) {
            assertFalse(canRefreshRefusedAction(code, screenshotRequested = true))
        }
    }

    @Test
    fun unidentifiedCollectionRowsRefuseBeforeInputWithScreenshotSpecificGuidance() {
        var dispatched = 0
        for ((recovery, guidance) in listOf(
            CollectionRowRecovery.SELECT_SCREEN_COORDINATES to "Send its x and y with the same observation_id.",
            CollectionRowRecovery.OBSERVE_SCREENSHOT to "Call computer_observe with screenshot=true",
            null to "a row with a distinct visible label",
        )) {
            val refusal = assertThrows(Refusal::class.java) {
                requireCollectionRowIdentity("duplicate row 1", null, "duplicate row 1", recovery) {
                    error("A current key cannot supply a missing observed identity")
                }
                dispatched++
            }
            assertEquals("collection_row_unidentified", refusal.code)
            assertEquals(recovery, refusal.collectionRowRecovery)
            assertTrue(refusal.message.orEmpty().contains(guidance))
            assertFalse(canRefreshRefusedAction(refusal.code, screenshotRequested = true))
        }
        assertEquals(0, dispatched)
    }

    @Test
    fun ordinaryTargetsAndVerifiedCollectionRowsPassCollectionPreflight() {
        val recovery = CollectionRowRecovery.SELECT_SCREEN_COORDINATES
        requireCollectionRowIdentity(null, null, null, recovery) {
            error("An ordinary reference has no row key to look up before delivery")
        }
        requireCollectionRowIdentity("unique row", "unique label", "unique row", recovery) { row ->
            assertEquals("unique row", row)
            "unique label"
        }
    }

    @Test
    fun collectionRebindingStaysStaleAndNeverSuggestsCoordinates() {
        val recovery = CollectionRowRecovery.SELECT_SCREEN_COORDINATES
        val moved = assertThrows(Refusal::class.java) {
            requireCollectionRowIdentity("duplicate row 1", null, "duplicate row 2", recovery) {
                error("The current row is already different")
            }
        }
        assertEquals("stale_observation", moved.code)
        assertNull(moved.collectionRowRecovery)
        for (currentKey in listOf(null, "new label")) {
            val rebound = assertThrows(Refusal::class.java) {
                requireCollectionRowIdentity("unique row", "old label", "unique row", recovery) { currentKey }
            }
            assertEquals("stale_observation", rebound.code)
            assertNull(rebound.collectionRowRecovery)
        }
    }

    @Test
    fun progressUsesTheActualRangeUnitsAndAcceptsEndpoints() {
        for (value in listOf(0.0, 255.0)) {
            assertEquals(value.toFloat(), validateAndroidProgress(value, integerRange, integerRange), 0f)
        }
        val percentRange = AndroidRange(0f, 1f, 0.3f, "percent", writable = true)
        assertEquals(0.75f, validateAndroidProgress(0.75, percentRange, percentRange), 0f)
    }

    @Test
    fun progressRefusesAnUnobservedReadOnlyOrChangedRange() {
        val readOnly = integerRange.copy(writable = false)
        assertEquals("invalid_action", assertThrows(Refusal::class.java) {
            validateAndroidProgress(255.0, null, integerRange)
        }.code)
        assertEquals("invalid_action", assertThrows(Refusal::class.java) {
            validateAndroidProgress(255.0, readOnly, readOnly)
        }.code)
        for (current in listOf(null, readOnly, integerRange.copy(max = 200f), integerRange.copy(value = 160f))) {
            assertEquals("stale_observation", assertThrows(Refusal::class.java) {
                validateAndroidProgress(255.0, integerRange, current)
            }.code)
        }
    }

    @Test
    fun progressRefusesOutOfBoundsAndFractionalIntegerValues() {
        for (value in listOf(-1.0, 255.001, 50.5, Double.POSITIVE_INFINITY, Double.NaN)) {
            assertEquals("invalid_action", assertThrows(Refusal::class.java) {
                validateAndroidProgress(value, integerRange, integerRange)
            }.code)
        }
    }
}
