package io.github.kvidzibo.pinote.link

import io.github.kvidzibo.pinote.secret
import io.github.kvidzibo.pinote.store.Task
import io.github.kvidzibo.pinote.store.TaskState
import java.io.File
import java.util.Base64
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

/** The frames the desktop tests open with the real `unseal`: the two sides agree byte for byte. */
class FramesTest {
    private val vectors = Json.parseToJsonElement(File("../../electron/tests/phone-vectors.json").readText()).jsonObject
    private val key = secret(Base64.getUrlDecoder().decode(vectors.text("key")))
    private val request = vectors["request"]!!.jsonObject
    private val reply = vectors["reply"]!!.jsonObject

    private fun JsonObject.text(name: String) = this[name]!!.jsonPrimitive.content
    private fun JsonObject.bytes(name: String) = Base64.getDecoder().decode(text(name))

    @Test fun sealsTheRequestAsTheDesktopDoes() {
        assertArrayEquals(request.bytes("frame"), sealRequest(key, request.text("payload"), request.bytes("nonce")))
        val tasks = listOf(Task(12, "# Pienas\n\"ąžuolas\" 🥛", "Namai", TaskState.OPEN, 0, 0))
        assertEquals(request.text("payload"), transferRequest(1765000000000, tasks, "5f0c2c0e-8f0e-4a43-9d0b-0d0c4b8d2f11"))
    }

    @Test fun opensTheReplyOnlyForItsRequest() {
        val frame = reply.bytes("frame")
        assertEquals(reply.text("payload"), openReply(key, frame, request.bytes("nonce")))
        assertEquals(
            Reply.Delivery("5f0c2c0e-8f0e-4a43-9d0b-0d0c4b8d2f11", listOf(Task(9, "Paskambinti", null, TaskState.IN_PROGRESS, 0, 0))),
            parseReply(reply.text("payload")),
        )
        assertNull(openReply(key, frame, reply.bytes("nonce")))
        assertNull(openReply(secret(ByteArray(32)), frame, request.bytes("nonce")))
        assertNull(openReply(key, frame.copyOf().also { it[20] = (it[20] + 1).toByte() }, request.bytes("nonce")))
        assertNull(openReply(key, frame.copyOf(27), request.bytes("nonce")))
        // A request does not open as a reply.
        assertNull(openReply(key, request.bytes("frame"), request.bytes("nonce")))
    }

    @Test fun picksAFreshNonceWhenGivenNone() {
        val first = sealRequest(key, "{}")
        val second = sealRequest(key, "{}")
        assertEquals(12 + 2 + 16, first.size)
        assertFalse(first.copyOf(12).contentEquals(second.copyOf(12)))
    }
}
