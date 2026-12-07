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
import io.github.kvidzibo.pinote.editor.isEmptyTask
import io.github.kvidzibo.pinote.editor.newline
import io.github.kvidzibo.pinote.store.Task
import io.github.kvidzibo.pinote.store.TaskState
import io.github.kvidzibo.pinote.store.Tasks
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.Executors

enum class Screen { EDITOR, TASKS }

private const val START = "# "
private fun blank() = TextFieldValue(START, TextRange(START.length))

/**
 * What the screens show and do. The state is read and changed on the main thread only; the file is written on one
 * other thread, in the order asked.
 */
class Model(dir: File, private val pauseMs: Long = 650) {
    private val main = Handler(Looper.getMainLooper())
    private val files = Executors.newSingleThreadExecutor()
    private val tasks: Tasks? = try { Tasks(dir) } catch (_: IOException) { null }
    private val saveLater = Runnable { save() }
    private val undone = ArrayDeque<TextFieldValue>()
    private var typedAt = 0L
    private var unsaved = false
    /** The tag a new task starts with: the one chosen last. */
    private var lastTag = tasks?.lastTag()
    /** The task in the editor. It is in [all] from its first text on. */
    var id = UUID.randomUUID().toString(); private set

    /** The saved tasks cannot be read: nothing is shown or written, so that they are not replaced. */
    val unreadable get() = tasks == null
    var screen by mutableStateOf(Screen.EDITOR)
    var all by mutableStateOf(tasks?.all() ?: emptyList()); private set
    var editor by mutableStateOf(blank()); private set
    var tag by mutableStateOf(lastTag); private set
    var canUndo by mutableStateOf(false); private set
    /** The last save failed: shown until one succeeds. */
    var saveFailed by mutableStateOf(false); private set

    /** The tags in use, for the lists that offer them. */
    val tags get() = (all.mapNotNull { it.tag } + listOfNotNull(tag)).distinct().sortedBy { it.lowercase() }

    /** What the text field reports: typing, a moved caret, or Enter, which follows the desktop editor's rules. */
    fun type(next: TextFieldValue) {
        val before = editor
        val at = next.selection.start
        val entered = next.selection.collapsed && at > 0 && next.text[at - 1] == '\n' && next.text.count { it == '\n' } == before.text.count { it == '\n' } + 1
        editor = if (entered) newline(Edit(next.text.removeRange(at - 1, at), at - 1)).let { TextFieldValue(it.text, TextRange(it.start)) } else next
        if (editor.text != before.text) changed(before, entered)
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
        saveSoon()
    }

    /** Chooses the tag of the task in the editor and of the tasks started after it. */
    fun useTag(next: String?) {
        val chosen = next?.trim()?.ifEmpty { null }
        tag = chosen
        lastTag = chosen
        unsaved = true
        save()
        write { rememberTag(chosen) }
    }

    /** Saves what is in the editor and clears it for a new task. */
    fun next() {
        save()
        start(UUID.randomUUID().toString(), blank())
        screen = Screen.EDITOR
    }

    fun open(task: Task) {
        save()
        start(task.id, TextFieldValue(task.text, TextRange(task.text.length)))
        tag = task.tag
        screen = Screen.EDITOR
    }

    /** A task completed or deleted while in the editor leaves it empty for a new one. */
    fun setState(task: String, state: TaskState) {
        val leaves = task == id && state == TaskState.DONE
        if (leaves) save()
        write { setState(task, state) }
        if (leaves) clear()
    }

    fun delete(task: String) {
        if (task == id) clear()
        write { delete(task) }
    }

    /** Saves now what a pause in typing would save: the app is left, or another task takes the editor. */
    fun save() {
        main.removeCallbacks(saveLater)
        if (!unsaved && !saveFailed) return
        unsaved = false
        val (task, text, chosen) = Triple(id, editor.text, tag)
        write { if (isEmptyTask(text)) delete(task) else put(task, text, chosen) }
    }

    private fun clear() {
        main.removeCallbacks(saveLater)
        unsaved = false
        start(UUID.randomUUID().toString(), blank())
    }

    private fun start(task: String, text: TextFieldValue) {
        id = task
        editor = text
        tag = lastTag
        undone.clear()
        canUndo = false
    }

    private fun changed(before: TextFieldValue, whole: Boolean) {
        val at = SystemClock.uptimeMillis()
        // Typing without a pause is undone as one step.
        if (whole || undone.isEmpty() || at - typedAt > pauseMs) {
            undone.addLast(before)
            if (undone.size > 200) undone.removeFirst()
        }
        typedAt = at
        canUndo = true
        saveSoon()
    }

    private fun saveSoon() {
        unsaved = true
        main.removeCallbacks(saveLater)
        main.postDelayed(saveLater, pauseMs)
    }

    /** Changes the saved tasks and shows the result. */
    private fun write(change: Tasks.() -> Unit) {
        val tasks = tasks ?: return
        files.execute {
            val failed = try { tasks.change(); false } catch (_: IOException) { true }
            val saved = tasks.all()
            main.post { all = saved; saveFailed = failed }
        }
    }
}
