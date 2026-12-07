package io.github.kvidzibo.pinote.store

enum class TaskState { OPEN, IN_PROGRESS, DONE }

/** A task on this phone: Markdown text whose first line is the title. [id] is never given to another task. */
data class Task(val id: Long, val text: String, val tag: String?, val state: TaskState, val created: Long, val updated: Long)

/** The computer the phone syncs with, from its pairing code. The key is in the Keystore under [key]. */
data class Pairing(val hosts: List<String>, val port: Int, val name: String, val key: String)

/**
 * Everything the phone keeps: its tasks, the tag a new task starts with, the computer's tags as the last sync gave
 * them, and the pairing.
 */
data class Saved(val tasks: List<Task> = emptyList(), val lastTag: String? = null, val tags: List<String> = emptyList(), val pairing: Pairing? = null) {
    /** With the task's text and tag under [id], added with [state] and [created] if it is not there. */
    fun put(id: Long, text: String, tag: String?, at: Long, state: TaskState = TaskState.OPEN, created: Long = at): Saved =
        if (tasks.none { it.id == id }) copy(tasks = tasks + Task(id, text, tag, state, created, at))
        else copy(tasks = tasks.map { if (it.id == id && (it.text != text || it.tag != tag)) it.copy(text = text, tag = tag, updated = at) else it })

    fun setState(id: Long, state: TaskState, at: Long): Saved = copy(tasks = tasks.map { if (it.id == id && it.state != state) it.copy(state = state, updated = at) else it })

    fun delete(id: Long): Saved = copy(tasks = tasks.filter { it.id != id })
}
