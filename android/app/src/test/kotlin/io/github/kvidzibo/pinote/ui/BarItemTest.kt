package io.github.kvidzibo.pinote.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class BarItemTest {
    @Test fun kittyFollowsTheReminderOnUpgradeButKeepsItsOwnSavedPosition() {
        val older = BarItem.entries.reversed() - BarItem.KITTY
        val upgraded = older.toMutableList().apply { add(indexOf(BarItem.REMINDER) + 1, BarItem.KITTY) }
        assertEquals(upgraded, BarItem.order(older.joinToString(",") { it.name }))
        val moved = listOf(BarItem.KITTY) + older
        assertEquals(moved, BarItem.order(moved.joinToString(",") { it.name }))
    }

    @Test fun olderOrderKeepsKnownActionsOnceAndAppendsNewOnes() {
        val saved = listOf(BarItem.LINK, BarItem.CAMERA)
        assertEquals(saved + (BarItem.entries - saved), BarItem.order("LINK,REMOVED,CAMERA,LINK"))
    }
}
