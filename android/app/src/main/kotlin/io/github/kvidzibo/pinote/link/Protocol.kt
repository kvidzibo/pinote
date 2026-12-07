package io.github.kvidzibo.pinote.link

import io.github.kvidzibo.pinote.store.TaskState
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/** The most tasks and bytes one request may carry: a phone with more changes cannot sync. */
const val MAX_REQUEST_TASKS = 20000
const val MAX_REQUEST_BYTES = 4 * 1024 * 1024

/** A task as the computer sees it: [pc] is its number there, `null` while the phone has not learnt it; [state] `null` is deleted. */
data class SyncTask(val id: Long, val pc: Long?, val text: String, val tag: String?, val state: TaskState?)

/** What the computer says the phone must hold under [pc]; [state] `null` is deleted. */
data class Incoming(val pc: Long, val text: String, val tag: String?, val state: TaskState?)

private fun TaskState?.wire() = this?.name?.lowercase() ?: "deleted"

fun syncRequest(ts: Long, link: String?, last: Long, tasks: List<SyncTask>): String = buildJsonObject {
    put("v", PROTOCOL); put("ts", ts); put("op", "sync"); put("link", link); put("last", last)
    putJsonArray("tasks") {
        for (task in tasks) addJsonObject {
            put("id", task.id); put("pc", task.pc); put("text", task.text); put("tag", task.tag); put("state", task.state.wire())
        }
    }
}.toString()

sealed interface Reply {
    data class Failed(val error: String) : Reply
    /** The computer does not know this phone, or knows it from an older database: start over under [link]. */
    data class Reset(val link: String) : Reply
    data class Synced(val seq: Long, val ids: List<Pair<Long, Long>>, val tasks: List<Incoming>, val tags: List<String>, val refused: List<Long>, val more: Boolean) : Reply
}

const val MAX_LINK = 64
const val MAX_ID = 9007199254740991L
private fun JsonPrimitive?.id(): Long? = this?.long()?.takeIf { it in 1..MAX_ID }

/** A reply, or nothing unless it is one of the three the protocol has, whole. */
fun parseReply(text: String): Reply? {
    val body = try {
        Json.parseToJsonElement(text) as? JsonObject
    } catch (_: SerializationException) {
        null
    } ?: return null
    return when (body["ok"].boolean()) {
        false -> Reply.Failed(body["error"].string() ?: "")
        // A link the computer would not take back is no link.
        true -> if (body["reset"].boolean() == true) body["link"].string()?.takeIf { it.length in 1..MAX_LINK }?.let(Reply::Reset) else synced(body)
        null -> null
    }
}

private fun synced(body: JsonObject): Reply.Synced? {
    fun list(name: String) = body[name] as? JsonArray
    val ids = (list("ids") ?: return null).map { pair ->
        val both = (pair as? JsonArray)?.takeIf { it.size == 2 } ?: return null
        Pair((both[0] as? JsonPrimitive).id() ?: return null, (both[1] as? JsonPrimitive).id() ?: return null)
    }
    val tasks = (list("tasks") ?: return null).map { each ->
        val task = each as? JsonObject ?: return null
        val pc = (task["pc"] as? JsonPrimitive).id() ?: return null
        when (val state = task["state"].string()) {
            "deleted" -> Incoming(pc, "", null, null)
            else -> {
                val tag = task["tag"]
                Incoming(
                    pc, task["text"].string() ?: return null, if (tag is JsonNull) null else tag.string() ?: return null,
                    TaskState.entries.firstOrNull { it.wire() == state } ?: return null,
                )
            }
        }
    }
    return Reply.Synced(
        body["seq"].long()?.takeIf { it in 1..MAX_ID } ?: return null, ids, tasks,
        (list("tags") ?: return null).map { it.string() ?: return null },
        (list("refused") ?: return null).map { (it as? JsonPrimitive).id() ?: return null },
        body["more"]?.let { it.boolean() ?: return null } ?: false,
    )
}
