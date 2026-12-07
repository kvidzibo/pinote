package io.github.kvidzibo.pinote.link

import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

const val MAX_TEXT_CODE_POINTS = 32768

/** Why the computer would not accept a text. */
enum class TextProblem { EMPTY, TOO_LONG, CONTROL }

// The characters `strip` removes in backend/src/compat.ts.
private const val STRIPPED =
    "\u0009\u000a\u000b\u000c\u000d\u001c\u001d\u001e\u001f\u0020\u0085\u00a0\u1680\u2000" +
    "\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"

// What JavaScript's trim() removes: the link refuses a text that is empty after it.
private const val TRIMMED =
    "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003" +
    "\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"

/** The text as the computer saves it: CRLF as LF, surrounding whitespace removed. */
fun normalise(text: String): String = text.replace("\r\n", "\n").trim { it in STRIPPED }

/** Why the computer would refuse a normalised text, or nothing. */
fun textProblem(text: String): TextProblem? {
    if (text.all { it in TRIMMED }) return TextProblem.EMPTY
    if (text.codePointCount(0, text.length) > MAX_TEXT_CODE_POINTS) return TextProblem.TOO_LONG
    for ((i, c) in text.withIndex()) {
        if (c == '\n' || c == '\t') continue
        if (c.isISOControl()) return TextProblem.CONTROL
        if (c.isHighSurrogate() && !(i + 1 < text.length && text[i + 1].isLowSurrogate())) return TextProblem.CONTROL
        if (c.isLowSurrogate() && !(i > 0 && text[i - 1].isHighSurrogate())) return TextProblem.CONTROL
    }
    return null
}

fun listRequest(now: Long): String = buildJsonObject { put("v", PROTOCOL); put("ts", now); put("op", "list") }.toString()

fun addRequest(now: Long, id: String, text: String, tag: String?): String =
    buildJsonObject { put("v", PROTOCOL); put("ts", now); put("op", "add"); put("id", id); put("text", text); put("tag", tag) }.toString()

sealed interface Reply {
    data class Ok(val body: JsonObject) : Reply
    /** [uncertain]: the note was submitted and may have been added. */
    data class Failed(val error: String, val uncertain: Boolean) : Reply
}

data class Task(val id: Long, val text: String, val state: String, val tag: String?)
data class Lists(val tasks: List<Task>, val tags: List<String>)

/** A reply, or nothing unless the text is a JSON object with a boolean `ok`. */
fun parseReply(text: String): Reply? {
    val body = try {
        Json.parseToJsonElement(text) as? JsonObject
    } catch (_: SerializationException) {
        null
    } ?: return null
    return when (body["ok"].boolean()) {
        true -> Reply.Ok(body)
        false -> Reply.Failed(body["error"].string() ?: "", body["uncertain"].boolean() == true)
        null -> null
    }
}

/** The tasks and tags of a successful `list` reply, or nothing if it is not one. */
fun Reply.Ok.lists(): Lists? {
    val tasks = (body["tasks"] as? JsonArray ?: return null).map { entry ->
        val task = entry as? JsonObject ?: return null
        val tag = task["tag"]
        Task(
            id = task["id"].long() ?: return null,
            text = task["text"].string() ?: return null,
            state = task["state"].string() ?: return null,
            tag = if (tag is JsonNull) null else tag.string() ?: return null,
        )
    }
    val tags = (body["tags"] as? JsonArray ?: return null).map { it.string() ?: return null }
    return Lists(tasks, tags)
}
