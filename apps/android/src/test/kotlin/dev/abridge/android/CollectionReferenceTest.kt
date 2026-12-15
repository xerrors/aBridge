package dev.abridge.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class CollectionReferenceTest {
    private class Node(val label: String = "", val collection: Boolean = false, val item: Boolean = false,
                       val independent: Boolean = false, val window: Int = 1, val parent: Node? = null) {
        val children = mutableListOf<Node>()
        init { parent?.children?.add(this) }
    }

    private fun row(node: Node) = collectionItemAncestor(node, Node::parent,
        sameWindow = { it.window == node.window }, isCollection = Node::collection, isItem = Node::item)

    private fun label(row: Node) = collectionRowLabel(row, { it.children.asSequence() },
        eligible = { it == row || (!it.independent && !it.collection && !it.item) }, label = Node::label)

    @Test fun resolvesExplicitRowOfNestedButton() {
        val list = Node(collection = true)
        val row = Node(item = true, parent = list)
        val wrapper = Node(parent = row)
        assertEquals(row, row(Node("Details", parent = wrapper)))
        assertNull(row(Node("Standalone", parent = list)))
    }

    @Test fun doesNotBorrowOuterItemFromNestedCollectionOrDifferentWindow() {
        val list = Node(collection = true)
        val row = Node(item = true, parent = list)
        val childList = Node(collection = true, parent = row)
        assertNull(row(Node("Details", parent = childList)))
        assertNull(row(Node("Details", window = 2, parent = row)))
    }

    @Test fun obtainsLabelFromRowWithoutBorrowingIndependentOrAdjacentLabels() {
        val list = Node(collection = true)
        val row = Node(item = true, parent = list)
        Node("Details", independent = true, parent = row)
        Node("Updating overflow", independent = true, parent = row)
        val nested = Node(collection = true, parent = row)
        Node("Nested item", parent = nested)
        Node("Neighbor", item = true, parent = list)
        assertNull(label(row))
        val wrapper = Node(parent = row)
        Node("Alpha", parent = wrapper)
        assertEquals("Alpha", label(row))
    }
}
