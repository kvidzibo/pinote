package io.github.kvidzibo.pinote.link

import io.github.kvidzibo.pinote.store.Task
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** A separate operation: an older PC must not silently accept a live launch as a copy. */
internal fun liveRequest(ts: Long, run: String, after: Long, start: Task? = null, images: JsonObject? = null,
    replyId: String? = null, text: String? = null, stop: String? = null) = buildJsonObject {
    put("v", PROTOCOL); put("ts", ts); put("op", "live"); put("run", run); put("after", after)
    if (start != null) {
        put("start", buildJsonObject {
            put("id", start.id); put("text", start.text); put("tag", start.tag)
        })
        if (images != null) put("images", images)
    }
    if (stop != null) put("stop", stop)
    if (replyId != null) put("reply", buildJsonObject { put("id", replyId); put("text", text) })
}.toString()

data class LiveEvent(val seq: Long, val kind: String, val text: String, val detail: String, val at: Long, val durationMs: Long? = null)

internal fun parseLive(body: JsonObject): Reply.Live? {
    val run = body["run"].string() ?: return null
    val state = body["status"].string()?.takeIf { it in listOf("starting", "working", "idle", "closed", "offline", "failed") } ?: return null
    val rows = body["events"] as? JsonArray ?: return null
    if (rows.size > 32) return null
    val events = rows.map { row ->
        val e = row as? JsonObject ?: return null
        LiveEvent(e["seq"].long()?.takeIf { it in 1..MAX_ID } ?: return null,
            e["kind"].string()?.takeIf { it in listOf("you", "pi", "tool", "error", "notice") } ?: return null,
            e["text"].string()?.takeIf { it.length <= 16384 } ?: return null,
            e["detail"].string()?.takeIf { it.length <= 4096 } ?: return null,
            e["at"].long()?.takeIf { it in 0..MAX_ID } ?: return null,
            e["durationMs"].long()?.takeIf { it in 0..MAX_ID })
    }
    if (events.zipWithNext().any { (a, b) -> a.seq >= b.seq }) return null
    return Reply.Live(run, state, events, body["more"].boolean() ?: return null, body["queued"].boolean() ?: return null,
        body["draft"].string()?.takeIf { it.length <= 16384 } ?: return null,
        body["turn"].string()?.takeIf { state == "working" && it.length == 36 },
        body["activity"].string()?.takeIf { it.length in 1..180 }, body["stopping"].boolean() == true,
        body["taskDone"].boolean() == true)
}
