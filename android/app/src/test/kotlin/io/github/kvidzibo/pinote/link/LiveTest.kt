package io.github.kvidzibo.pinote.link

import io.github.kvidzibo.pinote.store.LiveLink
import io.github.kvidzibo.pinote.store.Photo
import io.github.kvidzibo.pinote.store.Saved
import io.github.kvidzibo.pinote.store.Task
import io.github.kvidzibo.pinote.store.digest
import io.github.kvidzibo.pinote.store.TaskState
import io.github.kvidzibo.pinote.ui.groupEvents
import io.github.kvidzibo.pinote.ui.toolSummary
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit.SECONDS
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class LiveTest {
    @Test fun transferPollAndLiveReplyShareOneOrderedLanePerComputer() {
        val order = RequestOrder { 5000L }
        val pool = Executors.newFixedThreadPool(3)
        val polling = CountDownLatch(1)
        val release = CountDownLatch(1)
        try {
            val poll = pool.submit<Long> {
                order.send("pc") { polling.countDown(); check(release.await(5, SECONDS)); it }
            }
            check(polling.await(5, SECONDS))
            val reply = pool.submit<Long> { order.send("pc") { check(release.count == 0L); it } }
            val other = pool.submit<Long> { order.send("other") { it } }
            assertEquals(5000L, other.get(5, SECONDS).toLong())
            release.countDown()
            assertEquals(5000L, poll.get(5, SECONDS).toLong())
            assertEquals(5001L, reply.get(5, SECONDS).toLong())
        } finally {
            release.countDown()
            pool.shutdownNow()
        }
    }

    @Test fun replyOffersOriginalImagesAndSendsOnlyTheRequestedSubset() {
        val one = byteArrayOf(1, 2, 3)
        val two = byteArrayOf(4, 5, 6)
        val a = one.digest(); val b = two.digest()
        fun ref(hash: String) = "![image](pinote:sha256-$hash)"
        val saved = Saved(live = mapOf(1L to LiveLink("pc", "run"), 2L to LiveLink("pc", "other")))
            .withLiveDraft(1, ref(a), one, a)!!
            .withLiveDraft(1, "${ref(a)}\n${ref(b)}", two, b)!!
        one.fill(0); two.fill(0) // Attaching does not retain a caller-owned mutable buffer.
        val draft = saved.live.getValue(1)
        val pending = draft.stageReply("receipt", draft.draft)!!
        assertEquals("", pending.draft)
        assertEquals(pending, pending.stageReply("new", "different text"))
        assertNull(saved.live.getValue(2).stageReply("guessed", ref(a)))
        assertEquals(draft.draft, draft.stageReply("stale", "older text")!!.draft)

        val accepted = Reply.Live("run", "idle", emptyList(), false, true, "")
        val requests = mutableListOf<JsonObject>()
        assertEquals(accepted, deliverLiveReply(pending, saved.images) { images ->
            requests += Json.parseToJsonElement(liveRequest(10L + requests.size, "run", 4, images = images,
                replyId = pending.pendingId, text = pending.pendingText)).jsonObject
            if (requests.size == 1) Reply.Missing(setOf(b)) else accepted
        })
        assertEquals(2, requests.size)
        for (request in requests) {
            assertEquals(setOf("id", "text"), request.getValue("reply").jsonObject.keys)
            assertEquals("receipt", request.getValue("reply").jsonObject["id"].string())
            assertEquals(draft.draft, request.getValue("reply").jsonObject["text"].string())
        }
        assertEquals(mapOf(a to JsonNull, b to JsonNull), requests[0].getValue("images").jsonObject.toMap())
        assertEquals(JsonNull, requests[1].getValue("images").jsonObject[a])
        assertEquals(Base64.getEncoder().encodeToString(byteArrayOf(4, 5, 6)), requests[1].getValue("images").jsonObject[b].string())
    }

    @Test fun replyDoesNotFallBackOnOldPcOrUploadPrivateImagesOnRequest() {
        val attached = byteArrayOf(1)
        val hash = attached.digest()
        val privateHash = byteArrayOf(2).digest()
        val text = "![image](pinote:sha256-$hash)"
        val pending = LiveLink("pc", "run", pendingId = "reply", pendingText = text, pendingImages = setOf(hash))
        val photos = mapOf(hash to Photo { attached }, privateHash to Photo { error("Private photo was read") })
        for (result in listOf(Reply.Failed("Invalid live task request."), Reply.Missing(setOf(hash, privateHash)), Reply.Missing(emptySet()))) {
            var attempts = 0
            val reply = deliverLiveReply(pending, photos) { offer ->
                assertEquals(mapOf(hash to JsonNull), offer?.toMap())
                attempts++
                result
            }
            assertEquals(1, attempts)
            assertEquals(if (result is Reply.Failed) Reply.Failed("Update Pinote on the computer to send replies with images.") else null, reply)
        }
        assertEquals(Reply.Failed("Reply images unavailable. Attach them again before sending."),
            deliverLiveReply(pending.copy(pendingImages = emptySet()), photos) { error("Unauthorized reply was sent") })
        val plain = "Plain reply mentioning pinote:sha256-$privateHash"
        assertEquals(Reply.Accepted, deliverLiveReply(pending.copy(pendingText = plain, pendingImages = emptySet()), photos) {
            assertNull(it); Reply.Accepted
        })
    }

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

    @Test fun stopTargetsOnlyTheReportedTurnAndTimingIsOptional() {
        val turn = "56b3903b-883f-4abd-8d1c-f9da5a7d1966"
        val page = parseReply("""{"ok":true,"live":{"run":"id","status":"working","draft":"","more":false,"queued":false,
            "turn":"$turn","activity":"read file.kt","stopping":true,
            "events":[{"seq":1,"kind":"tool","text":"read","detail":"preview","at":50,"durationMs":300}]}}""") as Reply.Live
        assertEquals(turn, page.turn)
        assertEquals(true, page.stopping)
        assertEquals("read file.kt", page.activity)
        val stop = Json.parseToJsonElement(liveRequest(10, "id", 1, stop = page.turn)).jsonObject
        assertEquals(turn, stop["stop"].string())
        assertNull(stop["reply"])
        val event = page.events.single()
        assertEquals("read · 0.3s", toolSummary(listOf(event)))
        assertEquals("2 tool calls · 0.6s", toolSummary(listOf(event, event)))
        assertEquals("2 tool calls", toolSummary(listOf(event, event.copy(durationMs = null))))
    }

    @Test fun orderedPagesAndBoundedToolGroups() {
        fun page(vararg seq: Int) = parseReply("""{"ok":true,"live":{"run":"id","status":"idle","draft":"","more":false,"queued":true,
            "events":[${seq.joinToString { """{"seq":$it,"kind":"tool","text":"read","detail":"preview","at":50}""" }}]}}""")
        assertNull(page(3, 2))
        assertNull(page(4, 4))
        assertNull(page(*(1..33).toList().toIntArray()))
        val result = page(*(1..27).toList().toIntArray()) as Reply.Live
        assertNull(result.turn)
        assertEquals(true, result.queued)
        assertEquals(listOf(12, 12, 3), groupEvents(result.events).map { it.size })
    }
}
