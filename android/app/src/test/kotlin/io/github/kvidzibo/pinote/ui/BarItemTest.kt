package io.github.kvidzibo.pinote.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class BarItemTest {
    @Test fun olderOrderKeepsKnownActionsOnceAndAppendsNewOnes() {
        val saved = listOf(BarItem.LINK, BarItem.CAMERA)
        assertEquals(saved + (BarItem.entries - saved), BarItem.order("LINK,REMOVED,CAMERA,LINK"))
    }
}
