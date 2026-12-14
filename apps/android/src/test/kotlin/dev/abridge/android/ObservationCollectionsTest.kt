package dev.abridge.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ObservationCollectionsTest {
    private class Node(val parent: Node? = null, val visible: Boolean = true, val safe: Boolean = true)

    private fun members(
        fields: List<Node>, collections: Set<Node>, items: Set<Node> = emptySet(), completeScan: Boolean = true,
    ) = observationCollectionMembers(fields, collections, items, Node::parent, Node::safe, Node::visible, completeScan)

    @Test fun exposesSeparateVisibleSubtreesWithMultipleFieldsWithoutInventingAnItem() {
        val list = Node()
        val first = Node(list)
        val second = Node(list)
        val firstFields = listOf(Node(first), Node(first))
        val secondFields = listOf(Node(second), Node(second))
        val header = Node(list)
        val fields = firstFields + secondFields + header
        val groups = members(fields, setOf(list))

        assertEquals(firstFields.associateWith { ObservationCollectionMember(first, false) } +
            secondFields.associateWith { ObservationCollectionMember(second, false) }, groups)
        assertTrue(members(fields, setOf(list), completeScan = false).isEmpty())
    }

    @Test fun withholdsFallbackForHiddenUnsafeOrMixedNestedSubtrees() {
        val list = Node()
        val one = Node(list)
        val hidden = Node(list, visible = false)
        val unsafe = Node(list, safe = false)
        val wrapper = Node(list)
        val nested = Node(wrapper)
        val sparseItem = Node(wrapper)
        val fields = listOf(one, hidden, unsafe, wrapper, sparseItem).flatMap { listOf(Node(it), Node(it)) }
        val groups = members(fields, setOf(list, nested), setOf(sparseItem))

        assertEquals(fields.takeLast(2).associateWith { ObservationCollectionMember(sparseItem, true) }, groups)
    }

    @Test fun nestedNativeFieldsResolveAtTheClosestCollectionEvenDuringPartialScans() {
        val outer = Node()
        val outerItem = Node(outer)
        val inner = Node(outerItem)
        val innerItem = Node(inner)
        val outerField = Node(outerItem)
        val innerField = Node(innerItem)
        val innerStandalone = Node(inner)
        val groups = members(listOf(inner, outerField, innerField, innerStandalone), setOf(outer, inner),
            setOf(outerItem, innerItem), completeScan = false)

        assertEquals(mapOf(outerField to ObservationCollectionMember(outerItem, true),
            innerField to ObservationCollectionMember(innerItem, true)), groups)
    }
}
