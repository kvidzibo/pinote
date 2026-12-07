package io.github.kvidzibo.pinote.store

import java.io.File
import java.io.IOException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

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

private fun JsonElement?.string(): String? = (this as? JsonPrimitive)?.takeIf { it.isString }?.content
private fun JsonElement?.long(): Long? = (this as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull

/** The file that holds what is [Saved]. */
class TaskFile(dir: File) {
    private val file = File(dir, "tasks.json")

    /** What was written last, or nothing yet. A file that is not that is refused, so that it is never replaced. */
    fun read(): Saved {
        fun bad(): Nothing = throw IOException("${file.name} is not readable")
        val saved = file.readObject() ?: return Saved()
        val tag = saved["lastTag"]
        return Saved(
            (saved["tasks"] as? JsonArray ?: bad()).map { each ->
                val task = each as? JsonObject ?: bad()
                Task(
                    id = task["id"].string() ?: bad(), text = task["text"].string() ?: bad(),
                    tag = task["tag"].let { if (it is JsonNull) null else it.string() ?: bad() },
                    state = TaskState.entries.firstOrNull { it.name == task["state"].string() } ?: bad(),
                    created = task["created"].long() ?: bad(), updated = task["updated"].long() ?: bad(),
                )
            },
            if (tag is JsonNull) null else tag.string() ?: bad(),
        )
    }

    /** Saved before it returns. */
    fun write(saved: Saved) = file.replaceWith(buildJsonObject {
        put("lastTag", saved.lastTag)
        put("tasks", JsonArray(saved.tasks.map { task ->
            buildJsonObject {
                put("id", task.id); put("text", task.text); put("tag", task.tag); put("state", task.state.name)
                put("created", task.created); put("updated", task.updated)
            }
        }))
    })
}
