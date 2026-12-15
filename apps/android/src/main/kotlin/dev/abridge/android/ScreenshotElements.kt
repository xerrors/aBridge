package dev.abridge.android

import kotlin.math.roundToInt

private const val SCREENSHOT_MARK_QUIET_MS = 200L

internal data class PixelBounds(val left: Int, val top: Int, val right: Int, val bottom: Int) {
    val width get() = right - left
    val height get() = bottom - top

    fun intersects(other: PixelBounds): Boolean =
        maxOf(left, other.left) < minOf(right, other.right) &&
            maxOf(top, other.top) < minOf(bottom, other.bottom)
}

internal data class ScreenshotElement(val elementRef: String?, val bounds: PixelBounds)
internal data class ScreenshotMark(val elementRef: String, val bounds: PixelBounds)

internal fun screenshotMarks(
    width: Int, height: Int, targets: List<ScreenshotElement>, labelBounds: List<PixelBounds>,
): List<ScreenshotMark> {
    val scale = (maxOf(width, height) / 1600f).coerceAtLeast(1f)
    val badgeWidth = (54 * scale).roundToInt()
    val badgeHeight = (30 * scale).roundToInt()
    val inset = (3 * scale).roundToInt()
    val badgeGap = badgeHeight / 2
    val marks = mutableListOf<ScreenshotMark>()
    for (target in targets) {
        val ref = target.elementRef ?: continue
        val bounds = target.bounds
        if (bounds.left < 0 || bounds.top < 0 || bounds.right > width || bounds.bottom > height ||
            bounds.width < badgeWidth + 2 * inset || bounds.height < badgeHeight + 2 * inset ||
            bounds.width.toLong() * bounds.height < 5L * badgeWidth * badgeHeight ||
            targets.any { it !== target && it.bounds.intersects(bounds) }
        ) continue

        val corners = listOf(
            bounds.left + inset to bounds.top + inset,
            bounds.right - inset - badgeWidth to bounds.top + inset,
            bounds.left + inset to bounds.bottom - inset - badgeHeight,
            bounds.right - inset - badgeWidth to bounds.bottom - inset - badgeHeight,
        )
        val badge = corners.asSequence()
            .map { (x, y) -> PixelBounds(x, y, x + badgeWidth, y + badgeHeight) }
            .firstOrNull { badge ->
                val clearance = PixelBounds(badge.left - badgeGap, badge.top - badgeGap,
                    badge.right + badgeGap, badge.bottom + badgeGap)
                labelBounds.none(badge::intersects) && marks.none { clearance.intersects(it.bounds) }
            } ?: continue
        marks.add(ScreenshotMark(ref, badge))
        if (marks.size > 48) return emptyList()
    }
    return marks
}


// Used on the accessibility service's main thread. This gate applies only to screenshot marks.
internal class ScreenshotMarkStability {
    private var revision = 0L
    private var lastChange: Long? = null

    fun screenChanged(now: Long) {
        revision++
        lastChange = now
    }

    fun begin(now: Long): Long? {
        val changedAt = lastChange
        return if (changedAt != null && now - changedAt < SCREENSHOT_MARK_QUIET_MS) null else revision
    }

    fun isCurrent(sample: Long?): Boolean = sample == revision
}
