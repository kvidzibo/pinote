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
    var sending by mutableStateOf(false); private set
    var stopping by mutableStateOf(false); private set
    var refreshing by mutableStateOf(false); private set
    /** Stays above the notes until the next attempt. */
    var notesMessage by mutableStateOf<String?>(null); private set
    /** Stays above the tasks until the next refresh. */
    var tasksMessage by mutableStateOf<String?>(null); private set

    init {
        on(files, { Pair(pairings.current()?.first, cache.read()) }) { (current, lists) ->
            pairing = current
            cached = lists
            show()
            loaded = true
        }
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
        val kept = draft
        on(files, { notes?.keep(kept.text, kept.tag) }) { problem ->
            // What was typed since is the next note's text, and is saved after this one.
            if (problem == null && draft == kept) draft = Draft("", null)
            show()
            done(problem?.text())
        }
    }

    fun edit(id: String, text: String, tag: String?) = change { it.edit(id, text, tag, pairing?.ref) }
    fun isThere(id: String) = change { it.isThere(id, pairing?.ref) }
    fun isNotThere(id: String) = change { it.isNotThere(id, pairing?.ref) }

    private fun change(how: (Notes) -> Boolean) {
        val all = notes ?: return
        on(files, { how(all) }) { show() }
    }

    fun sendAll() {
        val sync = sync ?: return
        if (sending) return
        sending = true
        stopping = false
        stop = false
        notesMessage = null
        watch()
        val ended = { sending = false; stopping = false }
        on(link, { sync.sendAll { stop } }, { ended(); notesMessage = it }) { run ->
            ended()
            notesMessage = run.text(pairing?.name ?: "")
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
        if (refreshing) return
        refreshing = true
        on(link, sync::refresh, { refreshing = false; tasksMessage = it }) { problem ->
            refreshing = false
            tasksMessage = problem?.text(pairing?.name ?: "")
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
        on(files, { pairings.pair(code) }, { pairing = null; done(it) }) {
            pairing = it
            cached = null
            notesMessage = null
            tasksMessage = null
            show()
            done(null)
        }
    }

    fun unpair() = on(files, pairings::unpair) {
        pairing = null
        cached = null
        notesMessage = null
        tasksMessage = null
        show()
    }
}
