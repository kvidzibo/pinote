package io.github.kvidzibo.pinote.store

import java.io.File
import java.io.IOException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

enum class TaskState { OPEN, IN_PROGRESS, DONE }

/** A task written on this phone: Markdown text whose first line is the title. */
data class Task(val id: String, val text: String, val tag: String?, val state: TaskState, val created: Long, val updated: Long)

private fun JsonElement?.string(): String? = (this as? JsonPrimitive)?.takeIf { it.isString }?.content
private fun JsonElement?.long(): Long? = (this as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull

/** The tasks on the phone and the tag used last. Every change is saved before it returns. */
class Tasks(dir: File, private val now: () -> Long = System::currentTimeMillis) {
    private val file = File(dir, "tasks.json")
    private val saved = file.readObject()
    private var tasks: List<Task> = (saved?.get("tasks") as? JsonArray)?.map { read(it as? JsonObject) } ?: emptyList()
    private var lastTag: String? = saved?.get("lastTag").string()

    @Synchronized fun all(): List<Task> = tasks

    /** The tag a new task starts with. */
    @Synchronized fun lastTag(): String? = lastTag

    @Synchronized fun rememberTag(tag: String?) = save(tasks, tag)

    /** Saves the task's text and tag under [id], adding the task if this is its first text. */
    @Synchronized fun put(id: String, text: String, tag: String?) {
        val at = now()
        val old = tasks.firstOrNull { it.id == id }
        if (old == null) save(tasks + Task(id, text, tag, TaskState.OPEN, at, at), lastTag)
        else if (old.text != text || old.tag != tag) save(tasks.map { if (it.id == id) it.copy(text = text, tag = tag, updated = at) else it }, lastTag)
    }

    @Synchronized fun setState(id: String, state: TaskState) = save(tasks.map { if (it.id == id && it.state != state) it.copy(state = state, updated = now()) else it }, lastTag)

    @Synchronized fun delete(id: String) = save(tasks.filter { it.id != id }, lastTag)

    private fun save(next: List<Task>, nextTag: String?) {
        if (next == tasks && nextTag == lastTag) return
        file.replaceWith(buildJsonObject {
            put("lastTag", nextTag)
            put("tasks", JsonArray(next.map { task ->
                buildJsonObject {
                    put("id", task.id); put("text", task.text); put("tag", task.tag); put("state", task.state.name)
                    put("created", task.created); put("updated", task.updated)
                }
            }))
        })
        tasks = next
        lastTag = nextTag
    }

    private fun read(task: JsonObject?): Task {
        fun bad(): Nothing = throw IOException("${file.name} is not readable")
        task ?: bad()
        return Task(
            id = task["id"].string() ?: bad(), text = task["text"].string() ?: bad(), tag = task["tag"].string(),
            state = TaskState.entries.firstOrNull { it.name == task["state"].string() } ?: bad(),
            created = task["created"].long() ?: bad(), updated = task["updated"].long() ?: bad(),
        )
    }
}
