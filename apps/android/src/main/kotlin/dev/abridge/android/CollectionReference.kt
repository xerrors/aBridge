package dev.abridge.android

internal fun <T : Any> collectionItemAncestor(
    element: T,
    parent: (T) -> T?,
    sameWindow: (T) -> Boolean,
    isCollection: (T) -> Boolean,
    isItem: (T) -> Boolean,
): T? {
    var node = element
    var item: T? = null
    repeat(64) {
        if (!sameWindow(node)) return null
        if (isCollection(node)) return item
        if (item == null && isItem(node)) item = node
        node = parent(node) ?: return null
    }
    return null
}

/** The first readable label within the row. The caller excludes independent controls and nested collections. */
internal fun <T : Any> collectionRowLabel(
    row: T,
    children: (T) -> Sequence<T>,
    eligible: (T) -> Boolean,
    label: (T) -> String,
): String? {
    val pending = ArrayDeque<T>()
    pending.add(row)
    repeat(64) {
        val node = pending.removeFirstOrNull() ?: return null
        if (eligible(node)) {
            val text = label(node)
            if (text.isNotBlank()) return text
            pending.addAll(children(node).take(64 - pending.size).toList())
        }
    }
    return null
}
