package io.github.kvidzibo.pinote.ui

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.compose.runtime.getValue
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
import io.github.kvidzibo.pinote.store.Saved
import io.github.kvidzibo.pinote.store.Task
import io.github.kvidzibo.pinote.store.TaskFile
import io.github.kvidzibo.pinote.store.TaskState
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

enum class Screen { EDITOR, TASKS }

private const val START = "# "
private fun blank() = TextFieldValue(START, TextRange(START.length))

/**
 * What the screens show and do. The state is read and changed on the main thread only, and holds every change at
 * once; the file is written on one other thread, as a whole and in the order asked, so that it catches up with the
 * state.
 */
class Model(dir: File, private val pauseMs: Long = 650) {
    private val main = Handler(Looper.getMainLooper())
    private val files = Executors.newSingleThreadExecutor()
    private val file = TaskFile(dir)
    private var saved = try { file.read() } catch (_: IOException) { null }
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
    var all by mutableStateOf(saved?.tasks ?: emptyList()); private set
    /** The task in the editor. It is in [all] while it has text. */
    var id by mutableStateOf(UUID.randomUUID().toString()); private set
    var editor by mutableStateOf(blank()); private set
    var tag by mutableStateOf(saved?.lastTag); private set
    var canUndo by mutableStateOf(false); private set
    /** The file does not hold the state: shown until a write succeeds. */
    var saveFailed by mutableStateOf(false); private set

    /** The tags in use, for the lists that offer them. */
    val tags get() = (all.mapNotNull { it.tag } + listOfNotNull(tag)).distinct().sortedBy { it.lowercase() }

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
        start(UUID.randomUUID().toString(), blank())
        screen = Screen.EDITOR
    }

    /** The task that was in the editor when Android closed the app in the background, if it was kept. */
    fun reopen(task: String, on: Screen, selection: TextRange) {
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
    fun setState(task: String, state: TaskState) {
        save()
        commit(saved?.setState(task, state, System.currentTimeMillis()))
        if (task == id && state == TaskState.DONE) start(UUID.randomUUID().toString(), blank())
    }

    fun delete(task: String) {
        if (task == id) { unsaved = false; start(UUID.randomUUID().toString(), blank()) } else save()
        commit(saved?.delete(task))
    }

    /** Saves now what the editor holds, and its tag as the one the next launch starts with: another task takes the editor, or the app is left. */
    fun save() {
        main.removeCallbacks(saveLater)
        saveWaits = false
        val text = editor.text
        val at = System.currentTimeMillis()
        val next = when {
            !unsaved -> saved
            isEmptyTask(text) -> { erased = saved?.tasks?.find { it.id == id } ?: erased; saved?.delete(id) }
            else -> saved?.put(id, text, tag, at, erased?.state ?: TaskState.OPEN, erased?.created ?: at)
        }
        unsaved = false
        commit(next?.copy(lastTag = tag))
    }

    /** The app is left: saves, and waits for the file, since Android may close the app once this returns. */
    fun leave() {
        save()
        try { files.submit {}.get(2, TimeUnit.SECONDS) } catch (_: Exception) {}
    }

    /** Writes the file again after a write that failed. */
    fun retry() = write()

    private fun start(task: String, text: TextFieldValue) {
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
        if (next == null) return
        // Nothing new to write, but a write that failed is tried again.
        if (next == saved) { if (saveFailed) write(); return }
        saved = next
        all = next.tasks
        write()
    }

    private fun write() {
        val whole = saved ?: return
        files.execute {
            val failed = try { file.write(whole); false } catch (_: IOException) { true }
            main.post { saveFailed = failed }
        }
    }
}
