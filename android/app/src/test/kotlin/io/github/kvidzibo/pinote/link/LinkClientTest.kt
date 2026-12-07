package io.github.kvidzibo.pinote.link

import io.github.kvidzibo.pinote.FakeComputer
import io.github.kvidzibo.pinote.secret
import java.net.ServerSocket
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class LinkClientTest {
    private val computer = FakeComputer()
    private val client = LinkClient(connectMs = 1000)

    private fun send(hosts: List<String> = listOf("127.0.0.1"), port: Int = computer.port, replyMs: Int = 5000, with: LinkClient = client) =
        with.send(hosts, port, secret(), syncRequest(1, null, 0, emptyList()), replyMs)

    @After fun close() = computer.close()

    @Test fun returnsTheSealedReply() {
        computer.answer = { """{"ok":false,"error":"Busy"}""" }
        assertEquals(Outcome.Answered(Reply.Failed("Busy"), "127.0.0.1"), send())
        assertEquals("""{"v":2,"ts":1,"op":"sync","link":null,"last":0,"tasks":[]}""", computer.requests.single().toString())
        assertTrue(computer.heads.single().startsWith("POST /v1 HTTP/1.1\r\n"))
    }

    @Test fun triesTheAddressesInOrderUntilOneConnects() {
        // Nothing listens on 127.0.0.2: the fake computer is bound to 127.0.0.1 alone.
        assertEquals("127.0.0.1", (send(listOf("127.0.0.2", "127.0.0.1")) as Outcome.Answered).host)
        assertEquals(1, computer.requests.size)
    }

    @Test fun reportsRefusedConnections() {
        val free = ServerSocket(0).use { it.localPort }
        assertEquals(Outcome.Refused, send(listOf("127.0.0.1", "127.0.0.2"), free))
    }

    @Test fun sendsNothingWithoutAUsableKey() {
        assertEquals(Outcome.NoKey, client.send(listOf("127.0.0.1"), computer.port, secret(ByteArray(5)), syncRequest(1, null, 0, emptyList()), 5000))
        assertEquals(0, computer.heads.size)
    }

    @Test fun takesNoOtherAnswerForAReply() {
        val elsewhere = FakeComputer()
        val transports = listOf<(java.net.Socket, ByteArray) -> Unit>(
            { socket, _ -> computer.respond(socket, "404 Not Found", ByteArray(0)) },
            { socket, reply -> computer.respond(socket, "500 Internal Server Error", reply) },
            { socket, _ -> computer.respond(socket, "302 Found", ByteArray(0), "Location: http://127.0.0.1:${elsewhere.port}/v1\r\n") },
            { socket, _ -> computer.respond(socket, "307 Temporary Redirect", ByteArray(0), "Location: http://127.0.0.1:${elsewhere.port}/v1\r\n") },
            { socket, _ -> computer.respond(socket, "200 OK", "{\"ok\":true,\"reset\":true,\"link\":\"l\"}".toByteArray()) },
            { socket, _ -> computer.respond(socket, "200 OK", ByteArray(0)) },
            // Sealed for another request, and sealed with another key.
            { socket, _ -> computer.respond(socket, "200 OK", computer.sealReply("""{"ok":true,"reset":true,"link":"l"}""", ByteArray(12))) },
            { socket, reply -> computer.respond(socket, "200 OK", computer.sealReply("""{"ok":true,"reset":true,"link":"l"}""", reply.copyOf(12), ByteArray(32))) },
            // A reply cut short.
            { socket, reply -> socket.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Length: ${reply.size}\r\n\r\n".toByteArray() + reply.copyOf(20)) },
        )
        for ((index, transport) in transports.withIndex()) {
            computer.transport = transport
            assertEquals("transport $index", Outcome.NoUsableAnswer, send())
        }
        computer.answer = { "[]" }
        computer.transport = { socket, reply -> computer.respond(socket, "200 OK", reply) }
        assertEquals(Outcome.NoUsableAnswer, send())
        assertEquals(0, elsewhere.heads.size)
        elsewhere.close()
    }

    @Test fun refusesAnOversizedReply() {
        computer.answer = { """{"ok":false,"error":"${"x".repeat(1000)}"}""" }
        assertEquals(Outcome.NoUsableAnswer, send(with = LinkClient(maxReplyBytes = 1000)))
        assertTrue(send(with = LinkClient(maxReplyBytes = 2000)) is Outcome.Answered)
    }

    @Test fun givesUpWhenNoReplyComesInTime() {
        computer.transport = { _, _ -> Thread.sleep(2000) }
        assertEquals(Outcome.NoUsableAnswer, send(replyMs = 300))
        // Nor when it keeps arriving, slowly: the time is for the whole reply.
        computer.transport = { socket, reply ->
            val bytes = "HTTP/1.1 200 OK\r\nContent-Length: ${reply.size}\r\n\r\n".toByteArray() + reply
            for (byte in bytes) { socket.getOutputStream().apply { write(byte.toInt()); flush() }; Thread.sleep(20) }
        }
        var started = System.nanoTime()
        assertEquals(Outcome.NoUsableAnswer, send(replyMs = 400))
        assertTrue((System.nanoTime() - started) / 1_000_000 < 1500)
        // The same once the headers are in, and the connection is then closed rather than read to its end.
        val closed = java.util.concurrent.CountDownLatch(1)
        computer.transport = { socket, _ ->
            socket.getOutputStream().apply { write("HTTP/1.1 200 OK\r\nContent-Length: 100000\r\nConnection: close\r\n\r\n".toByteArray()); flush() }
            try {
                while (true) { socket.getOutputStream().apply { write(0); flush() }; Thread.sleep(50) }
            } catch (_: java.io.IOException) {
                closed.countDown()
            }
        }
        started = System.nanoTime()
        assertEquals(Outcome.NoUsableAnswer, send(replyMs = 400))
        assertTrue((System.nanoTime() - started) / 1_000_000 < 1500)
        assertTrue(closed.await(1500, java.util.concurrent.TimeUnit.MILLISECONDS))
        // And when a reply begins late and then stops: the time is not counted anew from its last byte.
        computer.transport = { socket, reply ->
            Thread.sleep(700)
            socket.getOutputStream().apply { write("HTTP/1.1 200 OK\r\nContent-Length: ${reply.size}\r\n\r\n".toByteArray() + reply.copyOf(5)); flush() }
            Thread.sleep(3000)
        }
        started = System.nanoTime()
        assertEquals(Outcome.NoUsableAnswer, send(replyMs = 1000))
        assertTrue((System.nanoTime() - started) / 1_000_000 < 1500)
    }

    @Test fun writesARequestOnce() {
        // The connection drops before an answer: no second request may follow by itself.
        computer.transport = { socket, _ -> socket.close() }
        assertEquals(Outcome.NoUsableAnswer, send())
        Thread.sleep(500)
        assertEquals(1, computer.requests.size)
        // Nor does it go to the next address once one has connected.
        assertEquals(Outcome.NoUsableAnswer, send(listOf("127.0.0.1", "127.0.0.1")))
        assertEquals(2, computer.requests.size)
    }
}
