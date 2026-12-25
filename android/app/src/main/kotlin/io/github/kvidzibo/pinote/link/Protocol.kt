package io.github.kvidzibo.pinote.link

import io.github.kvidzibo.pinote.store.Task
import io.github.kvidzibo.pinote.store.hashes
import kotlinx.serialization.json.JsonPrimitive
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

fun transferRequest(ts: Long, tasks: List<Task> = emptyList(), batch: String? = null, ack: String? = null, images: JsonObject? = null, fetch: Set<String>? = null, attachments: Boolean = false): String = buildJsonObject {
    put("v", PROTOCOL); put("ts", ts); put("op", "transfer")
    batch?.let { put("batch", it) }
    ack?.let { put("ack", it) }
    if (attachments || fetch != null) put("attachments", true)
    images?.let { put("images", it) }
    fetch?.let { put("fetch", JsonArray(it.map(::JsonPrimitive))) }
    putJsonArray("tasks") {
        for (task in tasks) addJsonObject {
            put("id", task.id); put("text", task.text); put("tag", task.tag); put("state", task.state.name.lowercase())
        }
    }
}.toString()

internal fun promptsRequest(ts: Long): String = buildJsonObject {
    put("v", PROTOCOL); put("ts", ts); put("op", "prompts")
}.toString()

internal fun tagsRequest(ts: Long): String = buildJsonObject {
    put("v", PROTOCOL); put("ts", ts); put("op", "tags")
}.toString()

private val tagName = Regex("""[^\p{Cc}\p{Cs}\p{Zl}\p{Zp}]{1,64}""")
private val promptName = Regex("""[\p{L}\p{N}_-][\p{L}\p{N}\p{M}_.-]{0,127}""")

sealed interface Reply {
    data class Failed(val error: String) : Reply
    data object Accepted : Reply
    data class Prompts(val names: List<String>) : Reply
    data class Tags(val names: List<String>) : Reply
    data class Live(val run: String, val status: String, val events: List<LiveEvent>, val more: Boolean,
        val queued: Boolean, val draft: String, val turn: String? = null, val activity: String? = null,
        val stopping: Boolean = false, val taskDone: Boolean = false) : Reply
    data class Delivery(val batch: String, val tasks: List<Task>, val hashes: Set<String> = emptySet()) : Reply
    data class Missing(val hashes: Set<String>) : Reply
    data class Images(val data: JsonObject) : Reply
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
    if ("prompts" in body || "tags" in body) {
        val tags = "tags" in body
        val names = body[if (tags) "tags" else "prompts"] as? JsonArray ?: return null
        if (body.size != 2 || names.size > 4096) return null
        if (tags) return Reply.Tags(names.map { item ->
            item.string()?.takeIf { tagName.matches(it) && it.isNotBlank() && it == it.trim() } ?: return null
        })
        return Reply.Prompts(names.map { it.string()?.takeIf(promptName::matches) ?: return null })
    }
    fun hashes(value: JsonArray): Set<String>? = value.map { it.string() ?: return null }.toSet()
    if ("missing" in body) return Reply.Missing(hashes(body["missing"] as? JsonArray ?: return null) ?: return null)
    if ("images" in body) return Reply.Images(body["images"] as? JsonObject ?: return null)
    if ("live" in body) return parseLive(body["live"] as? JsonObject ?: return null)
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
    val offered = delivery["hashes"]?.let { hashes(it as? JsonArray ?: return null) ?: return null }.orEmpty()
    if (!tasks.hashes().containsAll(offered)) return null
    return Reply.Delivery(batch, tasks, offered)
}
