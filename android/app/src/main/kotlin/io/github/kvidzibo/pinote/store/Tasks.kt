package io.github.kvidzibo.pinote.store

enum class TaskState { OPEN, IN_PROGRESS, DONE }

/** A task written on this phone: Markdown text whose first line is the title. */
data class Task(val id: String, val text: String, val tag: String?, val state: TaskState, val created: Long, val updated: Long)

/** Everything the phone keeps: its tasks, and the tag a new task starts with. */
data class Saved(val tasks: List<Task> = emptyList(), val lastTag: String? = null) {
    /** With the task's text and tag under [id], added with [state] and [created] if it is not there. */
    fun put(id: String, text: String, tag: String?, at: Long, state: TaskState = TaskState.OPEN, created: Long = at): Saved =
        if (tasks.none { it.id == id }) copy(tasks = tasks + Task(id, text, tag, state, created, at))
        else copy(tasks = tasks.map { if (it.id == id && (it.text != text || it.tag != tag)) it.copy(text = text, tag = tag, updated = at) else it })

    fun setState(id: String, state: TaskState, at: Long): Saved = copy(tasks = tasks.map { if (it.id == id && it.state != state) it.copy(state = state, updated = at) else it })

    fun delete(id: String): Saved = copy(tasks = tasks.filter { it.id != id })
}
