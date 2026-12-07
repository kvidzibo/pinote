package io.github.kvidzibo.pinote.store

import io.github.kvidzibo.pinote.FakeComputer
import io.github.kvidzibo.pinote.KEY
import io.github.kvidzibo.pinote.MemoryVault
import io.github.kvidzibo.pinote.link.LinkClient
import io.github.kvidzibo.pinote.link.Lists
import io.github.kvidzibo.pinote.link.PairingCode
import io.github.kvidzibo.pinote.link.Task
import java.net.ServerSocket
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class SyncTest {
    @get:Rule val folder = TemporaryFolder()
    private val computer = FakeComputer()
    private var ids = 0
    private var numbers = 0L
    private val list = """{"ok":true,"tasks":[{"id":7,"text":"open","state":"active","tag":"Work"}],"tags":["Work"]}"""
    private val lists = Lists(listOf(Task(7, "open", "active", "Work")), listOf("Work"))

    private val notes by lazy { Notes(folder.root, { 50 }, { "id-${++ids}" }) }
    private val cache by lazy { ListCache(folder.root) }
    private val pairings by lazy { Pairings(folder.root, MemoryVault(), cache) { ++numbers } }
    private val sync by lazy { Sync(notes, pairings, LinkClient(connectMs = 1000), { 1000 }) }

    private fun pair(hosts: List<String> = listOf("127.0.0.1"), port: Int = computer.port) = pairings.pair(PairingCode(hosts, port, KEY.copyOf(), "desk"))
    private fun ops() = computer.requests.map { it["op"]!!.jsonPrimitive.content + (it["id"]?.jsonPrimitive?.content?.let { id -> " $id" } ?: "") }
    private fun states() = notes.all().map { "${it.id} ${it.stateUnder(pairings.current()?.first?.ref)}" }

    @After fun close() = computer.close()

    @Test fun sendsOldestFirstAndThenRefreshes() {
        pair(listOf("127.0.0.2", "127.0.0.1"))
        for (text in listOf("a", "b", "c", "d")) notes.keep(text, null)
        computer.answer = {
            when (it["id"]?.jsonPrimitive?.content) {
                null -> list
                "id-1" -> """{"ok":true,"task":7,"duplicate":false}"""
                "id-2" -> """{"ok":false,"error":"Unknown tag."}"""
                "id-3" -> """{"ok":false,"error":"Pinote could not confirm that the note was saved.","uncertain":true}"""
                else -> """{"ok":true,"task":7,"duplicate":true}"""
            }
        }
        assertEquals(Run(sent = 2, refused = 1, toCheck = 1), sync.sendAll { false })
        assertEquals(listOf("add id-1", "add id-2", "add id-3", "add id-4", "list"), ops())
        assertEquals("""{"v":1,"ts":1000,"op":"add","id":"id-1","text":"a","tag":null}""", computer.requests.first().toString())
        assertEquals(listOf("id-2 TO_SEND", "id-3 TO_CHECK"), states())
        assertEquals(listOf("Unknown tag.", "Pinote could not confirm that the note was saved."), notes.all().map { it.message })
        assertEquals(Cached(1000, lists), cache.read())
        // The address that answered is tried first from now on.
        assertEquals("127.0.0.1", pairings.current()!!.first.lastHost)
        assertEquals(listOf("127.0.0.1", "127.0.0.2"), pairings.current()!!.first.order())

        // The next run sends the refused note again and leaves the one to check alone.
        computer.requests.clear()
        sync.sendAll { false }
        assertEquals(listOf("add id-2", "list"), ops())
    }

    @Test fun stopsWhenNothingConnects() {
        pair(port = ServerSocket(0).use { it.localPort })
        notes.keep("a", null)
        notes.keep("b", null)
        val before = notes.all()
        assertEquals(Run(notSent = 2, stoppedBy = Problem.Refused), sync.sendAll { false })
        // Nothing left the phone: the notes are as they were.
        assertEquals(before, notes.all())
        assertEquals(Problem.Refused, sync.refresh())
    }

    @Test fun stopsAndKeepsTheNoteSentWithoutReply() {
        pair()
        notes.keep("a", null)
        notes.keep("b", null)
        computer.transport = { socket, _ -> computer.respond(socket, "404 Not Found", ByteArray(0)) }
        assertEquals(Run(notSent = 2, stoppedBy = Problem.NoUsableAnswer), sync.sendAll { false })
        assertEquals(listOf("add id-1"), ops())
        assertEquals(listOf("id-1 SENT_NO_REPLY", "id-2 TO_SEND"), states())
        assertEquals(false, notes.isSending("id-1"))

        // Sent again unchanged under the same ID, and deleted once the computer answers.
        computer.transport = { socket, reply -> computer.respond(socket, "200 OK", reply) }
        computer.answer = { if (it["op"]!!.jsonPrimitive.content == "list") list else """{"ok":true,"task":7,"duplicate":true}""" }
        assertEquals(Run(sent = 2), sync.sendAll { false })
        assertEquals(listOf("add id-1", "add id-1", "add id-2", "list"), ops())
        assertEquals(emptyList<String>(), states())
    }

    @Test fun aNoteEditedDuringTheRunWaitsForTheNext() {
        pair()
        notes.keep("a", null)
        notes.keep("b", null)
        computer.answer = {
            notes.edit("id-2", "c", null, pairings.current()!!.first.ref)
            if (it["op"]!!.jsonPrimitive.content == "list") list else """{"ok":true,"task":7,"duplicate":false}"""
        }
        assertEquals(Run(sent = 1, notSent = 1), sync.sendAll { false })
        assertEquals(listOf("add id-1", "list"), ops())
        assertEquals(listOf("c"), notes.all().map { it.text })
    }

    @Test fun aSecondRunWaitsForTheFirst() {
        pair()
        notes.keep("a", null)
        notes.keep("b", null)
        // Started while the first note is on its way: it sends nothing until that run is over.
        var second: Thread? = null
        var arrivedMeanwhile = -1
        computer.answer = {
            if (second == null) {
                second = kotlin.concurrent.thread { sync.sendAll { false } }
                Thread.sleep(300)
                arrivedMeanwhile = computer.requests.size
            }
            """{"ok":true,"task":7,"duplicate":false}"""
        }
        assertEquals(Run(sent = 2), sync.sendAll { false }.copy(list = null))
        second?.join()
        assertEquals(1, arrivedMeanwhile)
        assertEquals(listOf("add id-1", "add id-2"), ops().filter { it != "list" })
    }

    @Test fun stopEndsTheRunAfterTheNoteInProgress() {
        pair()
        for (text in listOf("a", "b", "c")) notes.keep(text, null)
        var stop = false
        computer.answer = { stop = true; """{"ok":true,"task":7,"duplicate":false}""" }
        assertEquals(Run(sent = 1, notSent = 2), sync.sendAll { stop })
        assertEquals(listOf("add id-1"), ops())
        assertEquals(listOf("id-2 TO_SEND", "id-3 TO_SEND"), states())
    }

    @Test fun aNewPairingEndsTheRunAndDropsItsList() {
        pair()
        notes.keep("a", null)
        notes.keep("b", null)
        computer.transport = { socket, _ -> pair(); computer.respond(socket, "404 Not Found", ByteArray(0)) }
        assertEquals(Run(notSent = 2, stoppedBy = Problem.NoUsableAnswer), sync.sendAll { false })
        // Sent to the pairing before: only that computer could know the ID.
        assertEquals(listOf("id-1 TO_CHECK", "id-2 TO_SEND"), states())

        // Paired again during the last note: its answer counts, and no list is asked of the computer before.
        computer.requests.clear()
        computer.transport = { socket, reply -> pair(); computer.respond(socket, "200 OK", reply) }
        assertEquals(Run(sent = 1), sync.sendAll { false })
        assertEquals(listOf("add id-2"), ops())

        // A list requested under one pairing is not kept under the next.
        computer.transport = { socket, reply -> pair(); computer.respond(socket, "200 OK", reply) }
        computer.answer = { list }
        assertNull(sync.refresh())
        assertNull(cache.read())
    }

    @Test fun refreshKeepsTheLastListThroughFailures() {
        assertEquals(Problem.NotPaired, sync.refresh())
        notes.keep("a", null)
        assertEquals(Run(notSent = 1, stoppedBy = Problem.NotPaired), sync.sendAll { false })
        pair()
        computer.answer = { list }
        assertNull(sync.refresh())
        computer.answer = { """{"ok":false,"error":"The phone and computer clocks differ by more than five minutes."}""" }
        assertEquals(Problem.Said("The phone and computer clocks differ by more than five minutes."), sync.refresh())
        computer.answer = { """{"ok":true,"tasks":7}""" }
        assertEquals(Problem.NoUsableAnswer, sync.refresh())
        assertEquals(Cached(1000, lists), ListCache(folder.root).read())
        // Another computer's tasks and tags do not outlive the pairing.
        pairings.unpair()
        assertNull(cache.read())
        assertNull(pairings.current())
    }
}
