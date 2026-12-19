package io.github.kvidzibo.pinote.link

import io.github.kvidzibo.pinote.store.Task
import io.github.kvidzibo.pinote.store.TaskState
import io.github.kvidzibo.pinote.ui.groupEvents
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class LiveTest {
    @Test fun launchesAreNotTransfers() {
        val task = Task(12, "# Fix reminders", "pinote", TaskState.OPEN, 0, 0)
        val message = Json.parseToJsonElement(liveRequest(10, "run", 0, task)).jsonObject
        assertEquals("live", message["op"].string())
        assertEquals(task.tag, message.getValue("start").jsonObject["tag"].string())
        assertNull(message["tasks"])
        val reply = Json.parseToJsonElement(liveRequest(11, "run", 14, replyId = "a", text = "More")).jsonObject
        assertEquals("a", reply.getValue("reply").jsonObject["id"].string())
        assertEquals(14L, reply["after"].long())
        assertNull(reply["start"])
    }

    @Test fun orderedPagesAndBoundedToolGroups() {
        fun page(vararg seq: Int) = parseReply("""{"ok":true,"live":{"run":"id","status":"idle","draft":"","more":false,"queued":true,
            "events":[${seq.joinToString { """{"seq":$it,"kind":"tool","text":"read","detail":"preview","at":50}""" }}]}}""")
        assertNull(page(3, 2))
        assertNull(page(4, 4))
        assertNull(page(*(1..33).toList().toIntArray()))
        val result = page(*(1..27).toList().toIntArray()) as Reply.Live
        assertEquals(true, result.queued)
        assertEquals(listOf(12, 12, 3), groupEvents(result.events).map { it.size })
    }
}
