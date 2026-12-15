package dev.abridge.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ScreenshotElementsTest {
    @Test fun gridMarksResolveToTheirOwnAdjacentTargets() {
        val first = ScreenshotElement("e3", PixelBounds(12, 150, 192, 435))
        val second = ScreenshotElement("e4", PixelBounds(192, 150, 372, 435))
        val third = ScreenshotElement("e29", PixelBounds(372, 150, 552, 435))
        val marks = screenshotMarks(1080, 2400, listOf(first, second, third), emptyList())

        assertEquals(listOf(
            ScreenshotMark("e3", PixelBounds(17, 155, 98, 200)),
            ScreenshotMark("e4", PixelBounds(197, 155, 278, 200)),
            ScreenshotMark("e29", PixelBounds(377, 155, 458, 200)),
        ), marks)
    }

    @Test fun toolbarMovesMarkAwayFromTextAndSkipsNamedAndDisabledControls() {
        val controls = listOf(
            ScreenshotElement("e6", PixelBounds(20, 20, 220, 170)),
            ScreenshotElement("e8", PixelBounds(225, 20, 450, 170)),
            ScreenshotElement("e9", PixelBounds(455, 20, 660, 170)),
            ScreenshotElement(null, PixelBounds(665, 20, 880, 170)),
        )
        val labels = listOf(
            PixelBounds(22, 20, 100, 80), // A separate line of text above the first control.
            PixelBounds(456, 20, 659, 170), // Every possible badge would hide text.
        )
        assertEquals(
            listOf(
                ScreenshotMark("e6", PixelBounds(163, 23, 217, 53)),
                ScreenshotMark("e8", PixelBounds(393, 23, 447, 53)),
            ),
            screenshotMarks(1000, 650, controls, labels),
        )
    }

    @Test fun ambiguousClippedAndTooSmallTargetsAreSkipped() {
        val controls = listOf(
            ScreenshotElement("e1", PixelBounds(5, 10, 180, 200)),
            ScreenshotElement("e2", PixelBounds(5, 10, 180, 200)),
            ScreenshotElement("e3", PixelBounds(185, -4, 400, 195)),
            ScreenshotElement("e4", PixelBounds(405, 80, 466, 126)),
            ScreenshotElement("e5", PixelBounds(500, 10, 690, 200)),
            ScreenshotElement(null, PixelBounds(650, 10, 830, 200)),
        )
        assertTrue(screenshotMarks(900, 600, controls, emptyList()).isEmpty())
    }

    @Test fun screenWithTooManyMarksFallsBackToOriginal() {
        val controls = List(49) { index ->
            val x = index % 7 * 125
            val y = index / 7 * 125
            ScreenshotElement("e${index + 1}", PixelBounds(x, y, x + 120, y + 120))
        }
        assertEquals(48, screenshotMarks(900, 900, controls.take(48), emptyList()).size)
        assertTrue(screenshotMarks(900, 900, controls, emptyList()).isEmpty())
    }

    @Test fun staticCaptureCanPublishMarksAfterTheQuietPeriod() {
        val stability = ScreenshotMarkStability()
        stability.screenChanged(400)
        assertNull(stability.begin(599))

        val sample = stability.begin(600)
        assertTrue(stability.isCurrent(sample))
    }

    @Test fun changingContentDuringCaptureOrEncodingSuppressesMarksForThatSample() {
        val stability = ScreenshotMarkStability()
        val sample = stability.begin(1200)
        assertTrue(stability.isCurrent(sample))

        stability.screenChanged(1210)
        assertFalse(stability.isCurrent(sample))
        stability.screenChanged(1260)
        assertNull(stability.begin(1459))
        assertFalse(stability.isCurrent(sample))
        assertTrue(stability.isCurrent(stability.begin(1460)))
    }

}
