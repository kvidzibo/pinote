package io.github.kvidzibo.pinote.link

import io.github.kvidzibo.pinote.store.Task
import io.github.kvidzibo.pinote.store.TaskState
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

const val MAX_REQUEST_TASKS = 20000
const val MAX_REQUEST_BYTES = 4 * 1024 * 1024
const val MAX_ID = 9007199254740991L

fun transferRequest(ts: Long, tasks: List<Task> = emptyList(), batch: String? = null, ack: String? = null): String = buildJsonObject {
    put("v", PROTOCOL); put("ts", ts); put("op", "transfer")
    batch?.let { put("batch", it) }
    ack?.let { put("ack", it) }
    putJsonArray("tasks") {
        for (task in tasks) addJsonObject {
            put("id", task.id); put("text", task.text); put("tag", task.tag); put("state", task.state.name.lowercase())
        }
    }
}.toString()

sealed interface Reply {
    data class Failed(val error: String) : Reply
    data object Accepted : Reply
    data class Delivery(val batch: String, val tasks: List<Task>) : Reply
}

fun parseReply(text: String): Reply? {
    val body = try {
        Json.parseToJsonElement(text) as? JsonObject
    } catch (_: SerializationException) {
        null
    } ?: return null
    when (body["ok"].boolean()) {
        false -> return Reply.Failed(body["error"].string() ?: "")
        true -> if (body.size == 1) return Reply.Accepted
        null -> return null
    }
    val delivery = body["delivery"] as? JsonObject ?: return null
    val batch = delivery["batch"].string()?.takeIf { it.matches(Regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")) } ?: return null
    val rows = delivery["tasks"] as? JsonArray ?: return null
    if (rows.size !in 1..MAX_REQUEST_TASKS) return null
    val tasks = rows.map { each ->
        val task = each as? JsonObject ?: return null
        val id = task["id"].long()?.takeIf { it in 1..MAX_ID } ?: return null
        val tag = task["tag"]
        val state = TaskState.entries.find { it.name.lowercase() == task["state"].string() } ?: return null
        Task(id, task["text"].string() ?: return null, if (tag is JsonNull) null else tag.string() ?: return null, state, 0, 0)
    }
    return Reply.Delivery(batch, tasks)
}
