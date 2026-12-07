package io.github.kvidzibo.pinote.store

import io.github.kvidzibo.pinote.link.Lists
import io.github.kvidzibo.pinote.link.Task
import io.github.kvidzibo.pinote.link.long
import io.github.kvidzibo.pinote.link.string
import java.io.File
import java.io.IOException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** The open tasks and the tags as of [at]. */
data class Cached(val at: Long, val lists: Lists)

/** The last successful `list` reply of the paired computer. Written through [Pairings], which knows whose it is. */
class ListCache(dir: File) {
    private val file = File(dir, "lists.json")

    @Synchronized fun read(): Cached? = try {
        file.readObject()?.let { saved ->
            val tasks = (saved["tasks"] as? JsonArray ?: return null).map {
                val task = it as? JsonObject ?: return null
                Task(task["id"].long() ?: return null, task["text"].string() ?: return null, task["state"].string() ?: return null, task["tag"].string())
            }
            Cached(saved["at"].long() ?: return null, Lists(tasks, (saved["tags"] as? JsonArray ?: return null).map { it.string() ?: return null }))
        }
    } catch (_: IOException) {
        null
    } catch (_: OutOfMemoryError) {
        // Saved when more memory was free: the lists are unavailable until the next refresh, and notes keep working.
        null
    }

    @Synchronized internal fun save(cached: Cached) = file.replaceWith(buildJsonObject {
        put("at", cached.at)
        put("tasks", JsonArray(cached.lists.tasks.map { buildJsonObject { put("id", it.id); put("text", it.text); put("state", it.state); put("tag", it.tag) } }))
        put("tags", JsonArray(cached.lists.tags.map(::JsonPrimitive)))
    })

    @Synchronized internal fun clear() {
        file.delete()
    }
}
