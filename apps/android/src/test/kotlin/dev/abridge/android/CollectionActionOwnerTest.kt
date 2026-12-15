package dev.abridge.android

import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test

class CollectionActionOwnerTest {
    private class Node(
        val parent: Node? = null,
        val eligible: Boolean = true,
        val boundary: Boolean = false,
        val collection: Boolean = false,
        val native: Boolean = false,
    )

    private fun deepLabel(row: Node): Node {
        var node = row
        repeat(5) { node = Node(parent = node) }
        return node
    }

    private fun owner(label: Node): Node? =
        collectionActionOwner(label, Node::parent, Node::eligible, Node::boundary, Node::collection, Node::native)

    @Test fun resolvesTheExplicitOwnersOfAdjacentDeepLabels() {
        val list = Node(collection = true)
        val upper = Node(parent = list, native = true)
        val lower = Node(parent = list, native = true)
        assertSame(upper, owner(deepLabel(upper)))
        assertSame(lower, owner(deepLabel(lower)))
    }

    @Test fun neverCrossesNestedActionsOrAnObscuredPath() {
        val list = Node(collection = true)
        val row = Node(parent = list, native = true)
        assertNull(owner(deepLabel(Node(parent = row, native = true))))
        assertNull(owner(deepLabel(Node(parent = row, eligible = false))))
        assertNull(owner(deepLabel(Node(parent = row, boundary = true))))
        assertNull(owner(deepLabel(Node(parent = row, collection = true))))
    }

    @Test fun requiresAnEligibleCollectionAndDistinctExplicitOwner() {
        assertNull(owner(deepLabel(Node(parent = Node(), native = true))))
        assertNull(owner(deepLabel(Node(parent = Node(collection = true, eligible = false), native = true))))
        assertNull(owner(deepLabel(Node(parent = Node(collection = true)))))
        assertNull(owner(Node(parent = Node(collection = true), native = true)))
    }
}
