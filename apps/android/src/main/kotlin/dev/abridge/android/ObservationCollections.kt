package dev.abridge.android

internal data class ObservationCollectionMember<T>(val anchor: T, val native: Boolean)

/** Observation-only associations under the nearest platform-declared collection. */
internal fun <T : Any> observationCollectionMembers(
    elements: Collection<T>,
    collections: Set<T>,
    nativeItems: Set<T>,
    parent: (T) -> T?,
    eligible: (T) -> Boolean,
    visible: (T) -> Boolean,
    completeScan: Boolean,
): Map<T, ObservationCollectionMember<T>> {
    fun membership(element: T, useNative: Boolean = true): Pair<T, ObservationCollectionMember<T>>? {
        var node = element
        var nativeItem: T? = null
        repeat(64) {
            if (!eligible(node) || node in collections) return null
            if (useNative && nativeItem == null && node in nativeItems) nativeItem = node
            val ancestor = parent(node) ?: return null
            if (ancestor in collections) {
                if (!eligible(ancestor)) return null
                return ancestor to ObservationCollectionMember(nativeItem ?: node, nativeItem != null)
            }
            node = ancestor
        }
        return null
    }

    val memberships = elements.mapNotNull { element -> membership(element)?.let { element to it } }
    if (!completeScan) {
        return memberships.mapNotNull { (element, association) ->
            association.second.takeIf { it.native }?.let { element to it }
        }.toMap()
    }

    // A subtree containing an inner collection or an explicitly declared item is ambiguous as a fallback.
    val blocked = (collections + nativeItems).mapNotNull { nested ->
        membership(parent(nested) ?: return@mapNotNull null, useNative = false)?.second?.anchor
    }.toSet()
    val structuralAnchors = memberships.groupBy { it.second.first }.values.flatMap { siblings ->
        siblings.filter { visible(it.second.first) }.map { it.second.second }
            .filter { !it.native && it.anchor !in blocked && visible(it.anchor) }
            .groupingBy { it.anchor }.eachCount().filterValues { it >= 2 }.keys
            .takeIf { it.size >= 2 }.orEmpty()
    }.toSet()

    return memberships.mapNotNull { (element, association) ->
        association.second.takeIf { it.native || it.anchor in structuralAnchors }?.let { element to it }
    }.toMap()
}
