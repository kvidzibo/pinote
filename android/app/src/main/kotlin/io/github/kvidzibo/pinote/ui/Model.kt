package io.github.kvidzibo.pinote.ui

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import io.github.kvidzibo.pinote.editor.Edit
import io.github.kvidzibo.pinote.editor.backspace
import io.github.kvidzibo.pinote.editor.isEmptyTask
import io.github.kvidzibo.pinote.editor.lineStart
import io.github.kvidzibo.pinote.editor.newline
import io.github.kvidzibo.pinote.editor.typed
import io.github.kvidzibo.pinote.link.BadPairingCode
import io.github.kvidzibo.pinote.link.KeystoreVault
import io.github.kvidzibo.pinote.link.LinkClient
import io.github.kvidzibo.pinote.link.MAX_REQUEST_BYTES
import io.github.kvidzibo.pinote.link.MAX_REQUEST_TASKS
import io.github.kvidzibo.pinote.link.Outcome
import io.github.kvidzibo.pinote.link.Reply
import io.github.kvidzibo.pinote.link.SYNC_REPLY_MS
import io.github.kvidzibo.pinote.link.parsePairingCode
import io.github.kvidzibo.pinote.link.syncRequest
import io.github.kvidzibo.pinote.store.Pairing
import io.github.kvidzibo.pinote.store.Saved
import io.github.kvidzibo.pinote.store.Task
import io.github.kvidzibo.pinote.store.TaskState
import io.github.kvidzibo.pinote.store.TaskStore
import java.io.File
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.ProviderException
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

enum class Screen { EDITOR, TASKS, SCAN }

private const val START = "# "
private fun blank() = TextFieldValue(START, TextRange(START.length))

/**
 * What the screens show and do. The state is read and changed on the main thread only, and holds every change at
 * once; the database is written on one other thread, in the order asked, so that it catches up with the state.
 */
class Model(dir: File, private val pauseMs: Long = 650) {
    private val client = LinkClient()
    private val main = Handler(Looper.getMainLooper())
    private val files = Executors.newSingleThreadExecutor()
    private val store = try { TaskStore(dir) } catch (_: IOException) { null }
    private var saved by mutableStateOf(store?.read())
    private val saveLater = Runnable { save() }
    private var saveWaits = false
    private var unsaved = false
    private val undone = ArrayDeque<TextFieldValue>()
    private var typedAt = 0L
    /** The task of the editor as it was before its text was erased: text that comes back is that task still. */
    private var erased: Task? = null

    /** The saved tasks cannot be read: nothing is shown or written, so that they are not replaced. */
    val unreadable = saved == null
    var screen by mutableStateOf(Screen.EDITOR)
    val all get() = saved?.tasks ?: emptyList()
    /** The task in the editor. It is in [all] while it has text. */
    var id by mutableLongStateOf(newId()); private set
    var editor by mutableStateOf(blank()); private set
    var tag by mutableStateOf(saved?.lastTag); private set
    var canUndo by mutableStateOf(false); private set
    /** The database does not hold the state: shown until a write succeeds. */
    var saveFailed by mutableStateOf(false); private set

    /** The tags in use and the computer's, for the lists that offer them. */
    val tags get() = (all.mapNotNull { it.tag } + saved?.tags.orEmpty() + listOfNotNull(tag)).distinct().sortedBy { it.lowercase() }

    /** The computer this phone syncs with, once a pairing code was scanned. */
    val pairing get() = saved?.pairing
    /** A sync is under way: nothing is changed or saved until it ends. */
    var syncing by mutableStateOf(false); private set
    /** What the last sync did, or why it failed, until it is read. */
    var syncNote by mutableStateOf<SyncNote?>(null)
    /** The tasks the last sync added or changed here, marked in the list until the next sync. */
    var fresh by mutableStateOf(emptySet<Long>()); private set
    /** How many tasks the next sync sends. */
    var unsent by mutableIntStateOf(0); private set
    private var attempt: Attempt? = null
    /** The time of the last request: each one is later than the one before, as the computer requires. */
    private var sentAt = 0L

    init {
        count()
    }

    /** What the text field reports: a moved caret, or typing, where Enter, `#`, `-` and Backspace follow the desktop editor's rules. */
    fun type(next: TextFieldValue) {
        val before = editor
        val (old, new) = Pair(before.text, next.text)
        if (old == new) { editor = next; return }
        val was = Edit(old, before.selection.min, before.selection.max)
        val caret = next.selection.start
        // Typing replaces the selection and leaves the caret after it. Read so, and not by comparing the texts, a
        // character typed beside its like is placed where it was typed.
        val grown = new.length - old.length + was.end - was.start
        val inserted = if (next.selection.collapsed && grown >= 0 && caret == was.start + grown && new.startsWith(old.substring(0, was.start)) &&
            new.endsWith(old.substring(was.end))) new.substring(was.start, caret) else null
        val ruled = when {
            !next.selection.collapsed -> null
            inserted == "\n" -> newline(was)
            // Pasted text stays as it is.
            inserted != null -> if (inserted.length == 1 && was.start == was.end) typed(was, inserted[0]) else null
            was.start != was.end -> null
            caret == was.start - 1 && new == old.removeRange(caret, was.start) -> backspace(was)
            // Enter with the word before it corrected.
            caret > 0 && new[caret - 1] == '\n' && new.length - caret == old.length - was.start && new.endsWith(old.substring(was.start)) &&
                lineStart(new, caret - 1) == lineStart(old, was.start) && old.startsWith(new.substring(0, lineStart(new, caret - 1))) ->
                newline(Edit(new.removeRange(caret - 1, caret), caret - 1))
            else -> null
        }
        editor = ruled?.let { TextFieldValue(it.text, TextRange(it.start, it.end)) } ?: next
        if (editor.text != old) changed(before, ruled != null)
    }

    /** A button of the format bar. */
    fun format(change: (Edit) -> Edit) {
        val before = editor
        val next = change(Edit(before.text, before.selection.min, before.selection.max))
        editor = TextFieldValue(next.text, TextRange(next.start, next.end))
        if (next.text != before.text) changed(before, true)
    }

    fun undo() {
        editor = undone.removeLastOrNull() ?: return
        canUndo = undone.isNotEmpty()
        typedAt = 0
        saveSoon()
    }

    /** Chooses the tag of the task in the editor and of the tasks started after it. */
    fun useTag(next: String?) {
        tag = next?.trim()?.ifEmpty { null }
        unsaved = true
        save()
    }

    /** Saves what is in the editor and clears it for a new task with the same tag. */
    fun next() {
        save()
        start(newId(), blank())
        screen = Screen.EDITOR
    }

    /** The task that was in the editor when Android closed the app in the background, if it was kept. */
    fun reopen(task: Long, on: Screen, selection: TextRange) {
        if (task != id) all.find { it.id == task }?.let {
            open(it)
            if (selection.max <= it.text.length) editor = editor.copy(selection = selection)
        }
        screen = on
    }

    fun open(task: Task) {
        save()
        start(task.id, TextFieldValue(task.text, TextRange(task.text.length)))
        tag = task.tag
        screen = Screen.EDITOR
    }

    /** A task completed or deleted while in the editor leaves it empty for a new one. */
    fun setState(task: Long, state: TaskState) {
        save()
        commit(saved?.setState(task, state, System.currentTimeMillis()))
        if (task == id && state == TaskState.DONE) start(newId(), blank())
    }

    fun delete(task: Long) {
        if (task == id) { unsaved = false; start(newId(), blank()) } else save()
        commit(saved?.delete(task))
    }

    /** Saves now what the editor holds, and its tag as the one the next launch starts with: another task takes the editor, or the app is left. */
    fun save() {
        // What the editor holds is saved when the sync has ended.
        if (syncing) return
        main.removeCallbacks(saveLater)
        saveWaits = false
        val text = editor.text
        val at = System.currentTimeMillis()
        val next = when {
            !unsaved -> saved
            // Only what was erased here: the computer may have sent a task with nothing but a marker.
            isEmptyTask(text) && saved?.tasks?.find { it.id == id }?.text != text -> { erased = saved?.tasks?.find { it.id == id } ?: erased; saved?.delete(id) }
            else -> saved?.put(id, text, tag, at, erased?.state ?: TaskState.OPEN, erased?.created ?: at)
        }
        unsaved = false
        commit(next?.copy(lastTag = tag))
    }

    /** The app is left: saves, and waits for the write, since Android may close the app once this returns. */
    fun leave() {
        save()
        try { files.submit {}.get(2, TimeUnit.SECONDS) } catch (_: Exception) {}
    }

    /** Writes again after a write that failed. */
    fun retry() = write()

    /** Pairs with the computer of a scanned code, in place of the one before; [done] gets why not, or nothing. */
    fun pair(text: String, done: (String?) -> Unit) {
        val code = try {
            parsePairingCode(text)
        } catch (error: BadPairingCode) {
            return done(error.why.text())
        }
        if (syncing) return done("A sync is under way. Scan again when it has ended.")
        val previous = saved?.pairing
        val alias = "pairing-${UUID.randomUUID()}"
        try {
            KeystoreVault.put(alias, code.key)
        } catch (_: GeneralSecurityException) {
            return done(NO_KEY)
        } catch (_: ProviderException) {
            return done(NO_KEY)
        }
        commit(saved?.copy(pairing = Pairing(code.hosts, code.port, code.name, alias)))
        // Done once written, which reports its outcome before this. The key before goes only then: until the new
        // pairing is saved, the one saved still needs it.
        files.execute {
            main.post {
                if (saveFailed) {
                    // Back to the pairing saved, whose key stays.
                    saved = saved?.copy(pairing = previous)
                    KeystoreVault.delete(alias)
                    return@post done("This phone could not save the pairing. Scan the code again.")
                }
                previous?.let { KeystoreVault.delete(it.key) }
                done(null)
            }
        }
    }

    /**
     * Syncs with the paired computer, with what is in the editor saved first. Nothing is changed until it ends: the
     * computer's answer is taken as the answer to exactly the changes the phone sent.
     */
    fun sync() {
        val computer = pairing ?: return
        val tasks = store ?: return
        if (syncing) return
        save()
        // What the database lacks would be replaced by the computer's answer.
        if (saveFailed) {
            syncNote = SyncNote(computer.title(), problem = NOT_SAVED)
            return
        }
        val expected = saved
        syncing = true
        syncNote = null
        fresh = emptySet()
        val started = Attempt()
        attempt = started
        // A thread of its own: one left waiting for a cancelled answer does not hold up the next sync.
        thread(isDaemon = true) {
            val note = rounds(tasks, computer, started, expected)
            main.post {
                if (attempt !== started) return@post
                attempt = null
                syncing = false
                syncNote = note
            }
        }
    }

    /** Stops waiting for the computer. An answer being taken is taken first, and no further request is sent. */
    fun cancelSync() {
        val cancelled = attempt ?: return
        if (!cancelled.state.compareAndSet(WAITING, CANCELLED)) { cancelled.state.compareAndSet(TAKING, CANCELLED); return }
        cancelled.stop?.invoke()
        attempt = null
        syncing = false
    }

    /** One request after the other until the computer has nothing more to send, or a request fails. */
    private fun rounds(store: TaskStore, pairing: Pairing, attempt: Attempt, expected: Saved?): SyncNote? {
        val name = pairing.title()
        val key = KeystoreVault.get(pairing.key) ?: return SyncNote(name, problem = NO_PAIRING_KEY)
        var sent = 0
        var received = 0
        var removed = 0
        var refused = 0
        var answered = false
        // What answers were taken stays taken when a later request fails.
        fun said(problem: Problem?) = SyncNote(name, sent, received, removed, refused, answered, problem)
        // What could not be read or saved is as before the answer, which the computer sends again.
        try {
            repeat(MAX_ROUNDS) { round ->
                val outbox = files.submit(Callable { if (round == 0 && store.read() != expected) null else store.outbox() }).get()
                    ?: return said(NOT_SAVED)
                val request = outbox.tasks?.let { syncRequest(timestamp(), outbox.link, outbox.last, it) }?.takeIf { it.toByteArray().size + 28 <= MAX_REQUEST_BYTES }
                    ?: return said(Problem("Too many changes for one sync", listOf("One sync carries at most $MAX_REQUEST_TASKS tasks or 4 MB.")))
                // A sync cancelled while waiting for the one before sends nothing.
                if (attempt.state.get() == CANCELLED) return null
                val reply = when (val outcome = client.send(pairing.hosts, pairing.port, key, request, SYNC_REPLY_MS) { stop ->
                    attempt.stop = stop
                    if (attempt.state.get() == CANCELLED) stop()
                }) {
                    is Outcome.Answered -> outcome.reply
                    else -> return said(outcome.problem(name))
                }
                if (reply is Reply.Failed) return said(Problem("${name.capitalised()} did not sync", listOf(reply.error.ifEmpty { "It gave no reason." })))
                if (!attempt.state.compareAndSet(WAITING, TAKING)) return null
                if (reply is Reply.Reset) {
                    files.submit { store.reset(reply.link) }.get()
                    count()
                }
                else if (reply is Reply.Synced) {
                    val taken = files.submit(Callable { store.take(reply) }).get()
                    main.post { took(taken) }
                    answered = true
                    sent += outbox.tasks.size
                    received += reply.tasks.count { it.state != null }
                    removed += reply.tasks.count { it.state == null }
                    refused += reply.refused.size
                    if (!reply.more) return said(null)
                }
                if (!attempt.state.compareAndSet(TAKING, WAITING)) return said(Problem("Cancelled", listOf("Sync again for the rest.")))
            }
        } catch (_: Exception) {
            return said(Problem("This phone could not save the tasks"))
        }
        return said(Problem("There is more to sync"))
    }

    /**
     * The phone's clock, or just after the last request within the same second: the computer takes only requests later
     * than the one before. A clock set back further is not covered up, so that correcting it helps.
     */
    @Synchronized private fun timestamp(): Long {
        val now = System.currentTimeMillis()
        sentAt = if (now <= sentAt && sentAt - now < 1000) sentAt + 1 else now
        return sentAt
    }

    /** What a sync saved: the task in the editor shows what it holds now, or the editor is cleared when it is gone. */
    private fun took(taken: Saved) {
        count()
        val had = saved?.tasks?.any { it.id == id } == true || erased?.id == id
        val before = saved?.tasks.orEmpty().toSet()
        fresh = fresh + taken.tasks.filter { it !in before }.map { it.id }
        saved = taken
        val mine = taken.tasks.find { it.id == id }
        when {
            mine != null -> {
                if (mine.text != editor.text) start(id, TextFieldValue(mine.text, TextRange(mine.text.length)))
                tag = mine.tag
            }
            // Deleted by the computer: typing on would bring it back.
            had -> start(newId(), blank())
        }
    }

    private fun newId() = store?.newId() ?: 0L

    private fun start(task: Long, text: TextFieldValue) {
        id = task
        editor = text
        erased = null
        undone.clear()
        canUndo = false
    }

    private fun changed(before: TextFieldValue, whole: Boolean) {
        val at = SystemClock.uptimeMillis()
        // Typing without a pause is undone as one step; a rule or a button is a step of its own.
        if (whole || undone.isEmpty() || at - typedAt > pauseMs) {
            undone.addLast(before)
            if (undone.size > 200) undone.removeFirst()
        }
        typedAt = if (whole) 0 else at
        canUndo = true
        saveSoon()
    }

    /** The text is saved within the pause of the change, also while the typing goes on. */
    private fun saveSoon() {
        unsaved = true
        if (saveWaits) return
        saveWaits = true
        main.postDelayed(saveLater, pauseMs)
    }

    private fun commit(next: Saved?) {
        if (next == null || syncing) return
        // Nothing new to write, but a write that failed is tried again.
        if (next == saved) { if (saveFailed) write(); return }
        saved = next
        write()
    }

    private fun write() {
        if (syncing) return
        val whole = saved ?: return
        files.execute {
            val failed = try { store?.write(whole); false } catch (_: IOException) { true }
            main.post { saveFailed = failed }
        }
        count()
    }

    private fun count() {
        val tasks = store ?: return
        files.execute {
            val n = try { tasks.unsent() } catch (_: IOException) { return@execute }
            main.post { unsent = n }
        }
    }
}

private const val MAX_ROUNDS = 10
private const val WAITING = 0
private const val TAKING = 1
private const val CANCELLED = 2

/** One sync: waiting for the computer it can be cancelled, taking its answer it cannot. */
private class Attempt {
    val state = AtomicInteger(WAITING)
    /** Ends the exchange under way, so that a cancelled sync holds no connection. */
    @Volatile var stop: (() -> Unit)? = null
}

/** What a sync took from the computer's answers, and why it stopped before the end, if it did. */
data class SyncNote(
    val name: String, val sent: Int = 0, val received: Int = 0, val removed: Int = 0, val refused: Int = 0, val answered: Boolean = false,
    val problem: Problem? = null,
)

/** Why a sync stopped, with the remedies, the usual one first; [pair] when scanning the code again may help. */
data class Problem(val title: String, val tips: List<String> = emptyList(), val pair: Boolean = false)

/** The name of the computer, for sentences. */
fun Pairing.title() = name.ifEmpty { "the computer" }

private fun String.capitalised() = replaceFirstChar(Char::uppercase)

private val NOT_SAVED = Problem("The last change is not saved", listOf("Tap Retry, then sync again."))
private val NO_PAIRING_KEY = Problem("This phone has lost the pairing key", pair = true)
private const val NO_KEY = "This phone could not keep the pairing key. Scan the code again."

/**
 * What happened and the remedies, the usual one first. The phone cannot ask the computer why it does not answer, and
 * one signal has several causes, so no cause is named as fact.
 */
private fun Outcome.problem(name: String): Problem = when (this) {
    is Outcome.Answered -> Problem("")
    Outcome.Refused -> Problem(
        "${name.capitalised()} refused the connection",
        listOf("The phone link is off when Pinote starts and after 10 minutes without use: switch it on in Settings → Phone on the computer.",
            "A new pairing code or a new address there? Pair again."),
        pair = true,
    )
    Outcome.Unreachable -> Problem(
        "Could not reach $name",
        listOf("Is the phone on the same Wi-Fi as the computer?", "Is the link on in Settings → Phone on the computer?", "Has the computer's address changed? Pair again."),
        pair = true,
    )
    Outcome.NoUsableAnswer -> Problem(
        "${name.capitalised()} gave no usable answer",
        listOf("Switch the link off and on in Settings → Phone on the computer.", "If this repeats, pair again."),
        pair = true,
    )
    Outcome.TooLarge -> Problem("The answer is too large for this phone")
    Outcome.NoKey -> NO_PAIRING_KEY
}

private fun BadPairingCode.Why.text(): String = when (this) {
    BadPairingCode.Why.NOT_A_CODE -> "This is not a Pinote pairing code. Scan the code in Settings → Phone on the computer."
    BadPairingCode.Why.VERSION -> "This code is for another version: update Pinote on the phone or the computer."
    BadPairingCode.Why.HOSTS -> "The code holds no usable address of the computer. Create a new pairing code and scan it."
    BadPairingCode.Why.PORT -> "The code holds no usable port. Create a new pairing code and scan it."
    BadPairingCode.Why.KEY -> "The code holds no usable key. Create a new pairing code and scan it."
}
