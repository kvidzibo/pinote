package io.github.kvidzibo.pinote.store

import java.io.File
import java.io.IOException
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull

private fun JsonElement?.string(): String? = (this as? JsonPrimitive)?.takeIf { it.isString }?.content
private fun JsonElement?.long(): Long? = (this as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull

/**
 * The tasks of `tasks.json`, which versions before 0.3 kept them in, or nothing if there is no file. It is read as
 * those versions read it: a file that is not that is refused, not read as empty. Its tasks are numbered from 1 in
 * the order of the file.
 */
internal fun readOldTasks(file: File): Saved? {
    if (!file.exists()) return null
    fun bad(): Nothing = throw IOException("${file.name} is not readable")
    val saved = try { Json.parseToJsonElement(file.readText()) as? JsonObject } catch (_: SerializationException) { null } ?: bad()
    val tag = saved["lastTag"]
    val ids = HashSet<String>()
    val tasks = (saved["tasks"] as? JsonArray ?: bad()).mapIndexed { index, each ->
        val task = each as? JsonObject ?: bad()
        // Two tasks under one ID would have been one.
        if (!ids.add(task["id"].string() ?: bad())) bad()
        Task(
            id = index + 1L, text = task["text"].string() ?: bad(),
            tag = task["tag"].let { if (it is JsonNull) null else it.string() ?: bad() },
            state = TaskState.entries.firstOrNull { it.name == task["state"].string() } ?: bad(),
            created = task["created"].long() ?: bad(), updated = task["updated"].long() ?: bad(),
        )
    }
    return Saved(tasks, if (tag is JsonNull) null else tag.string() ?: bad())
}
