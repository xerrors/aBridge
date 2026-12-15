package dev.abridge.android

internal fun <T, G : Any> List<T>.withQueryContext(
    matches: (T) -> Boolean,
    group: (T) -> G?,
    collection: (T) -> Any? = { null },
): List<T> {
    val (direct, remaining) = partition(matches)
    val matchingGroups = direct.mapNotNull(group).toSet()
    val matchingCollections = direct.mapNotNull(collection).toSet()
    val (actionContext, other) = remaining.partition { group(it) in matchingGroups }
    return direct + actionContext + other.filter { collection(it) in matchingCollections }
}

/** Find an explicit action owner on the same collection item, without changing input targeting. */
internal fun <T : Any> collectionActionOwner(
    label: T,
    parent: (T) -> T?,
    eligible: (T) -> Boolean,
    isBoundary: (T) -> Boolean,
    isCollection: (T) -> Boolean,
    hasNativeAction: (T) -> Boolean,
): T? {
    var candidate = label
    repeat(64) {
        if (!eligible(candidate) || isBoundary(candidate) || isCollection(candidate)) return null
        if (hasNativeAction(candidate)) {
            val collection = parent(candidate)
            return candidate.takeIf {
                it != label && collection != null && eligible(collection) && isCollection(collection)
            }
        }
        candidate = parent(candidate) ?: return null
    }
    return null
}
