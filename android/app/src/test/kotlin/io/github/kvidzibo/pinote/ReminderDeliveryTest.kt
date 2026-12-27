package io.github.kvidzibo.pinote

import org.junit.Assert.*
import org.junit.Test

class ReminderDeliveryTest {
    private val id = 7L
    private val due = 123456L
    private class Interrupted : RuntimeException()

    // Only preferences, alarms and the visible notification survive process death.
    private inner class Device(val exact: Boolean) {
        var saved: Long? = due
        var notice: Long? = null
        var posts = 0
        val alarms = mutableSetOf<Pair<Long, Boolean>>()
        var stop = ""

        fun transition(name: String, change: () -> Unit) {
            if (stop == "before $name") throw Interrupted()
            change()
            if (stop == "after $name") throw Interrupted()
        }

        inner class Process : ReminderDelivery() {
            init { saved?.let { entries[id] = it } }

            override fun persist(id: Long, at: Long?) = transition("write") { saved = at }
            override fun arm(id: Long, due: Long) {
                alarms.add(due to false)
                if (exact) alarms.add(due to true)
            }
            override fun disarm(id: Long, due: Long, exact: Boolean) =
                transition(if (exact) "exact" else "fallback") { alarms.remove(due to exact) }
            override fun visible() = notice?.let { mapOf(id to it) }.orEmpty()
            override fun removeNotice(id: Long) { notice = null }

            fun restart(active: Boolean = true) = restore { active }
            fun deliver() = fire(id, due) {
                transition("post") {
                    posts++
                    notice = due
                }
            }
        }

        fun interrupt(point: String) {
            val process = Process()
            process.restart()
            assertTrue(alarms.remove(due to exact)) // The alarm that woke the receiver was one-shot.
            stop = point
            assertThrows(Interrupted::class.java) { process.deliver() }
            stop = ""
        }
    }

    @Test fun interruptedDeliveryRecoversOnceWithOrWithoutExactAccess() {
        for (exact in listOf(false, true)) for (step in listOf("post", "write", "fallback", "exact")) {
            for (side in listOf("before", "after")) with(Device(exact)) {
                interrupt("$side $step")
                val recovered = Process()
                recovered.restart()
                if (notice == null) assertTrue(alarms.contains(due to false))
                recovered.deliver()
                recovered.deliver() // The other alarm may already be queued.
                Process().restart()
                assertEquals(1, posts)
                assertEquals(due, notice)
                assertEquals(-due, saved)
                assertTrue(alarms.isEmpty())

                Process().snooze(id, due, Snooze.THREE_HOURS)
                val next = saved!!
                assertTrue(next > System.currentTimeMillis())
                val after = Process()
                after.restart()
                after.deliver()
                after.snooze(id, due, Snooze.HOUR)
                assertEquals(next, after.scheduled(id))
                assertNull(notice)
                assertEquals(1, posts)
            }
        }
    }

    @Test fun actionsAndFallbackCanArriveBeforeRestore() {
        with(Device(true)) {
            interrupt("after post")
            Process().deliver()
            assertEquals(-due, saved)
            assertEquals(1, posts)
        }
        with(Device(false)) {
            interrupt("after post")
            notice = null
            Process().snooze(id, due, Snooze.HOUR) // Swipe delete intent.
            val next = saved!!
            assertTrue(next > System.currentTimeMillis())
            Process().restart()
            Process().deliver()
            assertEquals(next, saved)
            assertEquals(1, posts)
        }
    }

    @Test fun shownReminderReturnsOnceAfterReboot() {
        for (exact in listOf(false, true)) with(Device(exact)) {
            Process().deliver()
            Process().restart() // An ordinary process restart keeps the notice.
            Process().deliver()
            assertEquals(1, posts)
            assertTrue(alarms.isEmpty())

            for (reboot in 2..3) {
                notice = null
                alarms.clear()
                Process().restart()
                Process().restart() // Opening the app can also restore before the alarm arrives.
                assertEquals(due, saved)
                assertEquals(if (exact) setOf(due to false, due to true) else setOf(due to false), alarms)
                Process().deliver()
                Process().deliver()
                Process().restart()
                assertEquals(reboot, posts)
                assertEquals(due, notice)
                assertEquals(-due, saved)
                assertTrue(alarms.isEmpty())
            }
        }
    }

    @Test fun handledReminderStaysGoneAfterReboot() {
        // Opening the notice, completing the task and cancelling all cancel the reminder.
        for (completedOffline in listOf(false, true)) with(Device(true)) {
            Process().deliver()
            if (!completedOffline) Process().cancel(id)
            notice = null
            alarms.clear()
            Process().restart(active = !completedOffline)
            Process().deliver()
            assertNull(saved)
            assertNull(notice)
            assertTrue(alarms.isEmpty())
            assertEquals(1, posts)
        }
    }

    @Test fun interruptedCancellationClearsTheOrphanedNoticeAndAlarms() {
        for (exact in listOf(false, true)) with(Device(exact)) {
            interrupt("after post")
            stop = "after write"
            assertThrows(Interrupted::class.java) { Process().cancel(id) }
            stop = ""
            assertNull(saved)
            assertEquals(due, notice)
            Process().restart()
            Process().deliver()
            assertNull(notice)
            assertTrue(alarms.isEmpty())
            assertEquals(1, posts)
        }
    }

    @Test fun interruptedSnoozeAndCompletedTaskNeverRepost() {
        with(Device(true)) {
            interrupt("after post")
            stop = "after write"
            assertThrows(Interrupted::class.java) { Process().snooze(id, due, Snooze.HOUR) }
            stop = ""
            Process().restart()
            assertNull(notice)
            assertTrue(alarms.contains(saved!! to true))
            Process().deliver()
            assertEquals(1, posts)
        }
        for (side in listOf("before", "after")) with(Device(true)) {
            interrupt("$side post")
            Process().restart(active = false)
            Process().deliver()
            assertNull(notice)
            assertNull(saved)
            assertTrue(alarms.isEmpty())
        }
    }
}
