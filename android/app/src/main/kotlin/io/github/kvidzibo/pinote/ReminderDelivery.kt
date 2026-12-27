package io.github.kvidzibo.pinote

import androidx.compose.runtime.mutableStateMapOf
import java.time.Instant
import java.time.ZoneId
import kotlin.math.abs

/** Positive while due, negative once posted. The two alarms and the notice share the same (id, due). */
internal abstract class ReminderDelivery {
    protected val entries = mutableStateMapOf<Long, Long>()
    protected abstract fun persist(id: Long, at: Long?)
    protected abstract fun arm(id: Long, due: Long)
    protected abstract fun disarm(id: Long, due: Long, exact: Boolean)
    protected abstract fun visible(): Map<Long, Long>
    protected abstract fun removeNotice(id: Long)

    fun scheduled(id: Long) = entries[id]?.takeIf { it > 0 }

    private fun disarm(id: Long, due: Long) {
        disarm(id, due, exact = false)
        disarm(id, due, exact = true)
    }

    fun cancel(id: Long) {
        val old = entries[id] ?: return
        persist(id, null)
        entries.remove(id)
        disarm(id, abs(old))
        removeNotice(id)
    }

    fun schedule(id: Long, due: Long) {
        // A snooze replaces the old occurrence in one write, never via an empty slot.
        persist(id, due)
        val old = entries.put(id, due)
        if (old != null) {
            removeNotice(id)
            disarm(id, abs(old))
        }
        arm(id, due)
    }

    protected fun current(id: Long, due: Long) = entries[id]?.let { abs(it) } == due

    fun snooze(id: Long, due: Long, choice: Snooze) {
        // The action can be the first broadcast after a crash between notify and persist.
        if (!current(id, due)) return
        schedule(id, choice.next(Instant.ofEpochMilli(due), Instant.now(), ZoneId.systemDefault()).toEpochMilli())
    }

    private fun posted(id: Long, due: Long) {
        persist(id, -due)
        entries[id] = -due
        disarm(id, due)
    }

    fun fire(id: Long, due: Long, post: () -> Unit) {
        if (scheduled(id) != due) return
        // Until notify succeeds the durable schedule is the retry record. If it already
        // succeeded, adopt the visible notice instead of alerting again on the second alarm.
        if (visible()[id] != due) post()
        posted(id, due)
    }

    protected fun restore(active: (Long) -> Boolean) {
        val visible = visible()
        // Cancellation can stop after deleting the entry but before clearing the notice.
        for ((id, due) in visible) if (id !in entries) {
            disarm(id, due)
            removeNotice(id)
        }
        for ((id, at) in entries.toMap()) {
            val shown = visible[id]
            when {
                !active(id) -> cancel(id)
                // Android drops notices on reboot. Every handled one has changed the entry, so remind again.
                at < 0 -> if (shown == null) schedule(id, -at) else disarm(id, -at)
                shown == at -> posted(id, at)
                else -> {
                    if (shown != null) removeNotice(id)
                    arm(id, at)
                }
            }
        }
    }
}
