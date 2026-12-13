package io.github.kvidzibo.pinote

import java.time.Instant
import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Test

class SnoozeTest {
    @Test fun hoursCountFromTapButTomorrowKeepsScheduledLocalTimeAcrossSpringForward() {
        val zone = ZoneId.of("America/New_York")
        val due = Instant.parse("2026-03-07T19:30:00Z") // 14:30 EST
        val tap = due.plusSeconds(900)
        assertEquals(tap.plusSeconds(3600), Snooze.HOUR.next(due, tap, zone))
        assertEquals(tap.plusSeconds(10800), Snooze.THREE_HOURS.next(due, tap, zone))
        assertEquals(Instant.parse("2026-03-08T18:30:00Z"), Snooze.TOMORROW.next(due, tap, zone)) // 14:30 EDT
    }
}
