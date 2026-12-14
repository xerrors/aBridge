package dev.abridge.android

internal enum class ObservationRefusal(val wire: String, val message: String) {
    NOT_CURRENT("not_current", "Use the current observation before acting"),
    EXPIRED("expired", "The observation expired. Observe the screen again"),
    WINDOW_CHANGED("window_changed", "Android reported a window change after this observation. Observe again"),
}

internal data class ObservationReference(val id: String, val time: Long, val revision: Long)

internal fun ObservationReference?.refusal(requestedId: String, now: Long, revision: Long): ObservationRefusal? = when {
    this == null || id != requestedId -> ObservationRefusal.NOT_CURRENT
    now - time > 120_000 -> ObservationRefusal.EXPIRED
    this.revision != revision -> ObservationRefusal.WINDOW_CHANGED
    else -> null
}

internal fun canRefreshRefusedAction(code: String, screenshotRequested: Boolean): Boolean = when (code) {
    "stale_observation", "focus_changed", "focus_unavailable" -> true
    "screenshot_required" -> screenshotRequested
    else -> false
}

internal enum class CollectionRowRecovery(val wire: String, val guidance: String) {
    SELECT_SCREEN_COORDINATES("select_screen_coordinates",
        "Select a screen target on the screenshot from this observation. Send its x and y with the same observation_id."),
    OBSERVE_SCREENSHOT("observe_screenshot",
        "Call computer_observe with screenshot=true before selecting a screen target for a coordinate action."),
}

internal fun <Row> requireCollectionRowIdentity(
    observedRow: Row?, observedKey: String?, currentRow: Row?, recovery: CollectionRowRecovery?,
    currentKey: (Row) -> String?,
) {
    val changed = "The target row changed. Observe the screen again"
    if (currentRow != observedRow) throw Refusal("stale_observation", changed)
    if (currentRow == null) return
    if (observedKey == null) {
        val guidance = recovery?.guidance ?: "Use a control in a row with a distinct visible label."
        throw Refusal("collection_row_unidentified", "The observation does not identify this collection row. $guidance",
            collectionRowRecovery = recovery)
    }
    if (currentKey(currentRow) != observedKey) throw Refusal("stale_observation", changed)
}

internal fun validateAndroidProgress(value: Double, observed: AndroidRange?, current: AndroidRange?): Float {
    if (observed?.writable != true)
        throw Refusal("invalid_action", "The observed element does not expose a writable range")
    if (current != observed)
        throw Refusal("stale_observation", "The target range changed. Observe the screen again")
    if (!value.isFinite() || value < observed.min || value > observed.max)
        throw Refusal("invalid_action", "Use a value within the observed range")
    if (observed.type == "integer" && value % 1 != 0.0)
        throw Refusal("invalid_action", "This range takes an integer value")
    return value.toFloat()
}
