package io.github.kvidzibo.pinote.store

enum class TaskState { OPEN, IN_PROGRESS, DONE }

/** A task on this phone: Markdown text whose first line is the title. [id] is never given to another task. */
data class Task(val id: Long, val text: String, val tag: String?, val state: TaskState, val created: Long, val updated: Long)

/** One saved computer. Its key stays in the Keystore under [key]. */
data class Pairing(val hosts: List<String>, val port: Int, val name: String, val key: String,
    val received: String? = null, val sent: Map<Long, String> = emptyMap())

data class Saved(val tasks: List<Task> = emptyList(), val lastTag: String? = null, val tags: List<String> = emptyList(), val computers: List<Pairing> = emptyList(), val images: Map<String, Photo> = emptyMap()) {
    /** With the task's text and tag under [id], added with [state] and [created] if it is not there. */
    fun put(id: Long, text: String, tag: String?, at: Long, state: TaskState = TaskState.OPEN, created: Long = at): Saved =
        if (tasks.none { it.id == id }) copy(tasks = tasks + Task(id, text, tag, state, created, at))
        else copy(tasks = tasks.map { if (it.id == id && (it.text != text || it.tag != tag)) it.copy(text = text, tag = tag, updated = at) else it })

    fun setState(id: Long, state: TaskState, at: Long): Saved = copy(tasks = tasks.map { if (it.id == id && it.state != state) it.copy(state = state, updated = at) else it })

    fun delete(id: Long): Saved = copy(tasks = tasks.filter { it.id != id })
}
