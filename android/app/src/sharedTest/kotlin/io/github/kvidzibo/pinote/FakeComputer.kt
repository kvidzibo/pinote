package io.github.kvidzibo.pinote

import io.github.kvidzibo.pinote.link.KeyVault
import java.io.Closeable
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.CopyOnWriteArrayList
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlin.concurrent.thread
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject

val KEY = ByteArray(32) { it.toByte() }
fun secret(bytes: ByteArray = KEY): SecretKey = SecretKeySpec(bytes, "AES")

class MemoryVault : KeyVault {
    private var key: SecretKey? = null
    override fun put(bytes: ByteArray) { key = secret(bytes.copyOf()); bytes.fill(0) }
    override fun get() = key
    override fun delete() { key = null }
}

/** The computer's side of the link on a loopback port: opens each request and seals what [answer] returns. */
class FakeComputer(host: String = "127.0.0.1", private val key: ByteArray = KEY, var answer: (JsonObject) -> String = { """{"ok":true,"reset":true,"link":"l"}""" }) : Closeable {
    private val server = ServerSocket(0, 50, InetAddress.getByName(host))
    val port: Int get() = server.localPort
    /** The opened payload of every request that arrived whole, in order. */
    val requests = CopyOnWriteArrayList<JsonObject>()
    val heads = CopyOnWriteArrayList<String>()
    /** Replaces the sealed answer: gets the connection and the reply frame it would have sent. */
    @Volatile var transport: (Socket, ByteArray) -> Unit = { socket, reply -> respond(socket, "200 OK", reply) }

    init {
        thread(isDaemon = true) {
            while (true) {
                val socket = try { server.accept() } catch (_: IOException) { return@thread }
                thread(isDaemon = true) { socket.use { try { serve(it) } catch (_: IOException) {} } }
            }
        }
    }

    private fun serve(socket: Socket) {
        val input = socket.getInputStream()
        val head = StringBuilder()
        while (!head.endsWith("\r\n\r\n")) head.append(input.read().takeIf { it >= 0 }?.toChar() ?: return)
        val length = Regex("(?i)content-length: (\\d+)").find(head)?.groupValues?.get(1)?.toInt() ?: 0
        val frame = input.readNBytes(length)
        if (frame.size < length) return
        heads += head.toString()
        val nonce = frame.copyOf(12)
        val payload = try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, secret(key), GCMParameterSpec(128, nonce))
            cipher.updateAAD("pinote-phone/2 request".toByteArray())
            Json.parseToJsonElement(String(cipher.doFinal(frame, 12, frame.size - 12))) as JsonObject
        } catch (_: Exception) {
            return respond(socket, "404 Not Found", ByteArray(0))
        }
        requests += payload
        transport(socket, sealReply(answer(payload), nonce))
    }

    fun sealReply(text: String, requestNonce: ByteArray, with: ByteArray = key): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, secret(with))
        cipher.updateAAD("pinote-phone/2 response".toByteArray() + requestNonce)
        return cipher.iv + cipher.doFinal(text.toByteArray())
    }

    fun respond(socket: Socket, status: String, body: ByteArray, headers: String = "") {
        socket.getOutputStream().apply {
            write("HTTP/1.1 $status\r\nContent-Length: ${body.size}\r\nConnection: close\r\n$headers\r\n".toByteArray())
            write(body)
            flush()
        }
    }

    override fun close() = server.close()
}
