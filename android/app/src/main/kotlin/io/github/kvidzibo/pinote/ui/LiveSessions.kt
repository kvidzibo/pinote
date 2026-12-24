package io.github.kvidzibo.pinote.ui

import android.os.Handler
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import io.github.kvidzibo.pinote.link.LiveEvent
import io.github.kvidzibo.pinote.link.Outcome
import io.github.kvidzibo.pinote.link.Reply
import io.github.kvidzibo.pinote.link.deliverLiveReply
import io.github.kvidzibo.pinote.link.liveRequest
import io.github.kvidzibo.pinote.store.LIVE_REPLY_LIMIT
import io.github.kvidzibo.pinote.store.LiveLink
import io.github.kvidzibo.pinote.store.Pairing
import io.github.kvidzibo.pinote.store.Saved
import io.github.kvidzibo.pinote.store.TaskState
import io.github.kvidzibo.pinote.store.TaskStore
import java.io.IOException
import java.util.UUID
import java.util.concurrent.Executor
import kotlin.concurrent.thread
import kotlinx.serialization.json.JsonObject

/** All state changes happen on main. The task writer also orders receipts and output pages. */
internal class LiveSessions(
    private val store: TaskStore?, private val files: Executor, private val main: Handler,
    private val saved: () -> Saved?, private val commit: (Saved?) -> Unit, private val commitDraft: (Saved) -> Unit,
    private val cancelReminder: (Long) -> Unit, private val warn: (String) -> Unit,
    private val current: () -> Long?, private val ready: () -> Boolean,
    private val exchange: (Pairing, (Long) -> String) -> Outcome,
) {
    val links get() = saved()?.live.orEmpty()
    private val states = mutableStateMapOf<Long, Reply.Live>()
    private val busy = mutableSetOf<String>()
    private val staging = mutableStateMapOf<Long, String>()
    private val requests = mutableStateMapOf<Long, String>()
    private val stops = mutableStateMapOf<Long, String>()
    private var visible = false
    private var turn = 0
    private var loaded by mutableStateOf<String?>(null)
    private var history by mutableStateOf(emptyList<LiveEvent>())
    fun history(run: String) = if (loaded == run) history else emptyList()
    var earlier by mutableStateOf(false); private set

    fun state(id: Long) = states[id]
    fun sending(id: Long) = id in staging || id in requests
    fun stopping(id: Long) = id in stops || states[id]?.stopping == true

    // Never persist or replay a stop. The PC only accepts it for this exact turn.
    fun stop(id: Long, turn: String) {
        if (!visible || stopping(id) || states[id]?.turn != turn) return
        stops[id] = turn
        refresh()
    }

    fun label(id: Long): String {
        val link = links[id] ?: return ""
        val update = states[id]
        return when {
            link.pendingId != null -> if (sending(id)) "Sending…" else "Reply not confirmed"
            link.unread -> "New reply from Pi"
            link.closed -> "Session ended"
            update?.queued == true -> "Reply queued"
            update?.status == "starting" -> "Starting Pi…"
            update?.status == "working" -> "Pi working"
            update?.status == "idle" -> "Live · Idle"
            else -> "Disconnected"
        }
    }

    private fun update(id: Long, link: LiveLink, complete: Boolean = false) {
        val data = saved() ?: return
        val next = if (complete && data.tasks.any { it.id == id && it.state == TaskState.IN_PROGRESS }) {
            cancelReminder(id)
            data.setState(id, TaskState.DONE, System.currentTimeMillis())
        } else data
        commit(next.copy(live = next.live + (id to link)))
    }

    fun open(id: Long, older: Boolean = false) {
        val link = links[id] ?: return
        if (link.unread) update(id, link.copy(unread = false))
        if (loaded != link.run) { loaded = link.run; history = emptyList(); earlier = false }
        val before = if (older) history.firstOrNull()?.seq ?: return else Long.MAX_VALUE
        files.execute {
            val page = try { store?.history(link.run, before) } catch (_: IOException) { null }
            main.post {
                if (loaded != link.run || links[id]?.run != link.run) return@post
                if (page == null) warn("Could not read saved output.") else {
                    val loadedEvents = if (older) history else history.filter { it.seq > (page.lastOrNull()?.seq ?: 0) }
                    history = (page + loadedEvents).distinctBy { it.seq }
                    earlier = page.size == 100
                }
            }
        }
        if (!older) refresh()
    }

    fun foreground(on: Boolean) {
        visible = on
        if (!on) {
            states.clear()
            // Only a deliberate tap, not the next app launch, may retry an uncertain reply.
            requests.clear()
            stops.clear()
        }
        refresh()
    }

    private fun hasWork() = links.values.any { !it.ended }

    fun refresh() {
        main.removeCallbacks(poll)
        if (visible && hasWork()) main.post(poll)
    }

    private val poll = object : Runnable {
        override fun run() {
            if (!visible) return
            if (ready()) {
                val active = links.filterValues { !it.ended }.keys.toList()
                // A single request at a time per PC. Prioritize explicit replies, then the open thread.
                val next = if (active.isEmpty()) null else active[(turn++ / 2) % active.size]
                val order = if (turn % 2 == 0) listOfNotNull(current(), next) else listOfNotNull(next, current())
                for (id in stops.keys.toList() + requests.keys.toList() + order) {
                    val link = links[id] ?: continue
                    if (link.closed || states[id]?.turn != stops[id]) stops.remove(id)
                    if (link.ended) continue
                    val pc = saved()?.computers?.find { it.key == link.pc }
                    if (pc == null) { states.remove(id); requests.remove(id); stops.remove(id); continue }
                    if (busy.add(pc.key)) fetch(id, link, pc)
                }
            }
            if (hasWork()) main.postDelayed(this, if (current() != null) 1200 else 3000)
        }
    }

    /** Text already contains the image reference when bytes are supplied. No work is queued per keystroke. */
    fun draft(id: Long, text: String, bytes: ByteArray? = null, hash: String? = null, undoImages: Set<String> = emptySet()) {
        val data = saved() ?: return
        if (!ready()) return
        val next = data.withLiveDraft(id, text, bytes, hash, undoImages)
        if (next == null) warn(if (text.length > LIVE_REPLY_LIMIT) "Reply is too long." else "Could not attach image.")
        else if (bytes == null && next.live[id]?.draftImages == data.live[id]?.draftImages) commitDraft(next)
        else commit(next)
    }

    /** Persist the retry ID, text and photos together before sending. Never auto-submit after process death. */
    fun reply(id: Long, text: String) {
        val link = links[id] ?: return
        if (!ready() || link.closed || sending(id)) return
        if (link.pendingId == null && (text.isBlank() || text.length > LIVE_REPLY_LIMIT)) return
        val key = link.pendingId ?: UUID.randomUUID().toString()
        val pending = link.stageReply(key, text) ?: return warn("Attach reply images before sending.")
        staging[id] = key
        update(id, pending)
        files.execute {
            val stored = store?.read()?.live?.get(id)?.pendingId == key
            main.post {
                staging.remove(id)
                val current = links[id]
                if (!stored) warn("Reply not saved. Retry before sending.")
                else if (visible && current?.pendingId == key && !current.closed) { requests[id] = key; refresh() }
            }
        }
    }

    fun dismiss(id: Long) {
        val link = links[id] ?: return
        if (ready() && !link.closed && !sending(id)) update(id, link.dismissPending())
    }

    private fun fetch(id: Long, link: LiveLink, pc: Pairing) {
        val stop = stops[id]
        val sending = requests[id].takeIf { stop == null && !link.closed }
        val available = if (sending != null) saved()?.images.orEmpty() else emptyMap()
        thread(isDaemon = true) {
            fun send(images: JsonObject?) = (exchange(pc) {
                liveRequest(it, link.run, link.cursor, images = images, replyId = sending, text = link.pendingText, stop = stop)
            } as? Outcome.Answered)?.reply
            val reply = if (sending == null) send(null) else deliverLiveReply(link, available, ::send)
            val page = (reply as? Reply.Live)?.takeIf { it.run == link.run && it.events.all { event -> event.seq > link.cursor } }
            files.execute {
                var stored = true
                if (page != null && page.events.isNotEmpty()) try {
                    if (store?.read()?.live?.get(id)?.run == link.run) store.append(link.run, page.events) else stored = false
                } catch (_: IOException) { stored = false }
                main.post apply@{
                    busy.remove(pc.key)
                    if (stop != null && stops[id] == stop) stops.remove(id)
                    if (sending != null && requests[id] == sending) requests.remove(id)
                    val now = links[id] ?: return@apply
                    if (now.run != link.run || saved()?.computers?.none { it.key == pc.key } != false || !ready()) return@apply
                    // A poll can overtake a staged reply. Keep the receipt, never submit it after closure.
                    val closed = now.closed || page?.status == "closed" || page?.status == "failed"
                    if (closed) requests.remove(id)
                    if (!stored || page == null) {
                        if (closed && !now.closed) update(id, now.copy(closing = true))
                        states.remove(id)
                        if (stop != null) warn((reply as? Reply.Failed)?.error ?: "Stop not confirmed. Check Pi before retrying.")
                        if (sending != null) warn((reply as? Reply.Failed)?.error ?: "Reply not confirmed. Retry to check or deliver it once.")
                        return@apply
                    }
                    states[id] = page.copy(events = emptyList())
                    if (loaded == link.run && page.events.isNotEmpty()) {
                        if (current() == id) history = (history + page.events).distinctBy { it.seq }
                        else { loaded = null; history = emptyList() }
                    }
                    val confirmed = sending != null && sending == now.pendingId
                    val ended = closed && !page.more
                    val unread = now.unread || ((current() != id || !visible) && page.events.any { it.kind == "pi" || it.kind == "error" })
                    val next = (if (confirmed) now.clearPending() else now).copy(
                        cursor = page.events.lastOrNull()?.seq ?: now.cursor, unread = unread, ended = ended, closing = closed && page.more)
                    // Apply completion once with the last saved page, without leaving the open conversation.
                    if (next != now) update(id, next, complete = !now.ended && ended && page.status == "closed" && page.taskDone)
                    if (page.more || id in requests || id in stops) refresh()
                }
            }
        }
    }
}
