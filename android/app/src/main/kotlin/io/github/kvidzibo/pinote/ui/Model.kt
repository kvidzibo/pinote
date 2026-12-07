package io.github.kvidzibo.pinote.ui

import android.os.Handler
import android.os.Looper
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import io.github.kvidzibo.pinote.link.BadPairingCode
import io.github.kvidzibo.pinote.link.KeyVault
import io.github.kvidzibo.pinote.link.LinkClient
import io.github.kvidzibo.pinote.link.parsePairingCode
import io.github.kvidzibo.pinote.store.Cached
import io.github.kvidzibo.pinote.store.Draft
import io.github.kvidzibo.pinote.store.ListCache
import io.github.kvidzibo.pinote.store.Note
import io.github.kvidzibo.pinote.store.NoteState
import io.github.kvidzibo.pinote.store.Notes
import io.github.kvidzibo.pinote.store.Pairing
import io.github.kvidzibo.pinote.store.Pairings
import io.github.kvidzibo.pinote.store.Sync
import java.io.File
import java.io.IOException
import java.util.concurrent.Executor
import java.util.concurrent.Executors

/** A note as the list shows it: its state under the current pairing, and whether a request for it is under way. */
data class Row(val note: Note, val state: NoteState, val sending: Boolean)

/**
 * What the screens show and do. The state is read and changed on the main thread only; files are written on one
 * thread and requests sent on another, each in the order asked.
 */
class Model(dir: File, vault: KeyVault, client: LinkClient = LinkClient()) {
    private val main = Handler(Looper.getMainLooper())
    private val files = Executors.newSingleThreadExecutor()
    private val link = Executors.newSingleThreadExecutor()
    private val cache = ListCache(dir)
    private val pairings = Pairings(dir, vault, cache)
    private val notes: Notes? = try { Notes(dir) } catch (_: IOException) { null }
    private val sync = notes?.let { Sync(it, pairings, client) }
    @Volatile private var stop = false
    @Volatile private var typed: Draft? = null

    /** The saved notes cannot be read: nothing is shown or written, so that they are not replaced. */
    val unreadable get() = notes == null
    /** False until the pairing has been read: the Keystore is not asked on the main thread. */
    var loaded by mutableStateOf(false); private set
    var pairing by mutableStateOf<Pairing?>(null); private set
    var rows by mutableStateOf(emptyList<Row>()); private set
    var cached by mutableStateOf<Cached?>(null); private set
    var draft by mutableStateOf(notes?.draft() ?: Draft("", null)); private set
    var keeping by mutableStateOf(false); private set
    /** A scan or an unpairing is being saved: until it is, no request starts, as it could go to either computer. */
    var pairingChanges by mutableStateOf(false); private set
    var sending by mutableStateOf(false); private set
    var stopping by mutableStateOf(false); private set
    var refreshing by mutableStateOf(false); private set
    /** Stays above the notes until the next attempt. */
    var notesMessage by mutableStateOf<String?>(null); private set
    /** Stays above the tasks until the next refresh. */
    var tasksMessage by mutableStateOf<String?>(null); private set

    init {
        reload()
    }

    /** Shows what is saved: at the start, and after a pairing or unpairing that failed part of the way. */
    private fun reload() = on(files, { Pair(pairings.current()?.first, cache.read()) }, { pairing = null; loaded = true; notesMessage = it }) { (current, lists) ->
        pairing = current
        cached = lists
        show()
        loaded = true
    }

    /**
     * Runs [work] off the main thread and hands its result back to it. A failure of the phone's storage or Keystore
     * goes to [failed] as a message instead of ending the app.
     */
    private fun <T> on(executor: Executor, work: () -> T, failed: (String) -> Unit = { notesMessage = it }, then: (T) -> Unit) = executor.execute {
        val result = try {
            Result.success(work())
        } catch (error: Exception) {
            Result.failure(error)
        }
        main.post {
            result.onSuccess(then).onFailure {
                show()
                failed("This phone could not save: ${it.message ?: it.javaClass.simpleName}")
            }
        }
    }

    private fun show() {
        val all = notes ?: return
        val current = pairing?.ref
        rows = all.all().map { Row(it, it.stateUnder(current), all.isSending(it.id)) }
    }

    /** The text being typed is saved as it changes: the latest, when typing outruns the writes. */
    fun type(next: Draft) {
        draft = next
        typed = next
        on(files, { if (typed == next) notes?.saveDraft(next) }) {}
    }

    /** Keeps the draft as a note. [done] gets why the computer would refuse it, or nothing when it is kept. */
    fun keep(done: (String?) -> Unit) {
        // A second tap before the first is saved would keep the text twice.
        if (keeping) return
        keeping = true
        val kept = draft
        on(files, { notes?.keep(kept.text, kept.tag) }, { keeping = false; notesMessage = it }) { problem ->
            keeping = false
            // What was typed since is the next note's text, and is saved after this one.
            if (problem == null && draft == kept) draft = Draft("", null)
            show()
            done(problem?.text())
        }
    }

    fun edit(id: String, text: String, tag: String?) = change { it.edit(id, text, tag, pairing?.ref) }
    fun isThere(id: String) = change { it.isThere(id, pairing?.ref) }
    fun isNotThere(id: String) = change { it.isNotThere(id, pairing?.ref) }

    /** A change that the note no longer allows, as when "Send all" reached it first, is said and not dropped silently. */
    private fun change(how: (Notes) -> Boolean) {
        val all = notes ?: return
        on(files, { how(all) }) { changed ->
            if (!changed) notesMessage = "The note was not changed: it was being sent, or is no longer as it was shown."
            show()
        }
    }

    /**
     * One request at a time, and none waiting behind another: what is asked goes out now, to the computer paired
     * now, and never after the app has left the screen.
     */
    val busy get() = sending || refreshing || pairingChanges

    fun sendAll() {
        val sync = sync ?: return
        val to = pairing ?: return
        if (busy) return
        sending = true
        stopping = false
        stop = false
        notesMessage = null
        watch()
        val ended = { sending = false; stopping = false }
        on(link, { sync.sendAll { stop } }, { ended(); notesMessage = it }) { run ->
            ended()
            // After a new scan the outcome is not the new computer's: the notes say what became of them.
            if (pairing?.number == to.number) {
                notesMessage = run.text(to.name)
                // The refresh after the run is the latest one: its failure replaces what Tasks said before.
                run.list?.let { tasksMessage = it.text(to.name) }
            }
            show()
            if (run.stoppedBy == null) reloadLists()
        }
    }

    /** While notes are sent, the list follows them. */
    private fun watch() {
        if (!sending) return
        show()
        main.postDelayed(::watch, 250)
    }

    /** Ends the run after the note in progress: its request is not cancelled. */
    fun stop() {
        if (!sending) return
        stop = true
        stopping = true
    }

    fun refresh() {
        val sync = sync ?: return
        val to = pairing ?: return
        if (busy) return
        refreshing = true
        tasksMessage = null
        on(link, sync::refresh, { refreshing = false; tasksMessage = it }) { problem ->
            refreshing = false
            if (pairing?.number == to.number) tasksMessage = problem?.text(to.name)
            if (problem == null) reloadLists()
        }
    }

    private fun reloadLists() = on(files, cache::read) {
        // A newer list answers the failure that was shown for an older refresh.
        if (it?.at != cached?.at) tasksMessage = null
        cached = it
    }

    /**
     * Pairs with the computer of a scanned text, in place of the previous one. [done] gets which check the text
     * failed, or nothing when the phone is paired.
     */
    fun pair(text: String, done: (String?) -> Unit) {
        val code = try {
            parsePairingCode(text)
        } catch (error: BadPairingCode) {
            return done(error.why.text())
        }
        // A run under way ends after its note: the notes left are sent when the user asks again, to this computer.
        stop()
        pairingChanges = true
        on(files, { pairings.pair(code) }, { pairingChanges = false; reload(); done(it) }) {
            pairingChanges = false
            pairing = it
            cached = null
            notesMessage = null
            tasksMessage = null
            // The tag being chosen was the previous computer's.
            if (draft.tag != null) type(draft.copy(tag = null))
            show()
            done(null)
        }
    }

    fun unpair() {
        stop()
        pairingChanges = true
        on(files, pairings::unpair, { pairingChanges = false; reload(); notesMessage = it }) {
            pairingChanges = false
            pairing = null
            cached = null
            notesMessage = null
            tasksMessage = null
            show()
        }
    }
}
