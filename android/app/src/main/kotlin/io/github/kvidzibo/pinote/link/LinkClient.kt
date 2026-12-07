package io.github.kvidzibo.pinote.link

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.Socket
import java.net.URI
import java.security.GeneralSecurityException
import java.security.ProviderException
import java.util.concurrent.CancellationException
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread
import javax.crypto.SecretKey

sealed interface Outcome {
    /** A valid reply, from [host]. */
    data class Answered(val reply: Reply, val host: String) : Outcome
    /** Every address refused the connection: nothing left the phone. */
    data object Refused : Outcome
    /** No address accepted a connection, and not all of them refused it: nothing left the phone. */
    data object Unreachable : Outcome
    /** A connection was made and no valid reply came: the computer may have handled the request. */
    data object NoUsableAnswer : Outcome
    /** The reply does not fit in memory; like [NoUsableAnswer] otherwise. */
    data object TooLarge : Outcome
    /** The key could not seal the request, as when it was deleted meanwhile: nothing left the phone. */
    data object NoKey : Outcome
}

/** A sync waits behind what the window is saving, and may carry many tasks. */
const val SYNC_REPLY_MS = 120_000

/** Sends one sealed request to the first address that accepts a connection, and to no other. */
class LinkClient(private val connectMs: Int = 3000, private val maxReplyBytes: Int = 64 * 1024 * 1024) {
    /** [abandon] gets what ends the exchange early, once it is under way. */
    fun send(hosts: List<String>, port: Int, key: SecretKey, text: String, replyMs: Int, abandon: (stop: () -> Unit) -> Unit = {}): Outcome {
        val frame = try {
            sealRequest(key, text)
        } catch (_: GeneralSecurityException) {
            return Outcome.NoKey
        } catch (_: ProviderException) {
            return Outcome.NoKey
        }
        var refused = 0
        // Cancelled before an exchange is under way, no further address is tried.
        val stopped = AtomicBoolean()
        val stopExchange = AtomicReference<() -> Unit> {}
        abandon { stopped.set(true); stopExchange.get()() }
        for (host in hosts) {
            if (stopped.get()) return Outcome.NoUsableAnswer
            // No proxy and no redirects: the request goes only to an address and port from the pairing code.
            val connection = URI("http", null, host, port, "/v1", null, null).toURL().openConnection(Proxy.NO_PROXY) as HttpURLConnection
            connection.connectTimeout = connectMs
            connection.readTimeout = replyMs
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.requestMethod = "POST"
            connection.doOutput = true
            // A streamed body cannot be replayed, so a dropped connection is never followed by a silent second POST.
            connection.setFixedLengthStreamingMode(frame.size)
            connection.setRequestProperty("Content-Type", "application/octet-stream")
            connection.setRequestProperty("Connection", "close")
            val began = System.nanoTime()
            try {
                connection.connect()
            } catch (error: IOException) {
                connection.disconnect()
                // Asked within what is left of this address's time to connect.
                val left = connectMs - ((System.nanoTime() - began) / 1_000_000).toInt()
                if (error is ConnectException && left > 0 && refuses(host, port, left)) refused++
                continue
            }
            // The reply time is a limit on the whole exchange, not on each read. Nothing can cut a read short on
            // every platform, so the exchange runs on a thread of its own and is left behind at the limit. It then
            // ends by itself: at the next byte it reads, or at the read timeout, or when the disconnect takes hold.
            val deadline = System.nanoTime() + replyMs * 1_000_000L
            val exchange = FutureTask {
                try {
                    connection.outputStream.use { it.write(frame) }
                    val reply = if (connection.responseCode == 200) connection.inputStream.use { read(it, deadline) } else null
                    reply?.let { openReply(key, it, frame.copyOf(NONCE_BYTES)) }?.let(::parseReply)?.let { Outcome.Answered(it, host) } ?: Outcome.NoUsableAnswer
                } catch (_: IOException) {
                    Outcome.NoUsableAnswer
                } catch (_: OutOfMemoryError) {
                    Outcome.TooLarge
                } finally {
                    connection.disconnect()
                }
            }
            // Not from this thread: where a read is under way, disconnecting can wait for it.
            val stop = { exchange.cancel(false); thread(isDaemon = true) { connection.disconnect() } }
            stopExchange.set { stop() }
            if (stopped.get()) { stop(); return Outcome.NoUsableAnswer }
            Thread(exchange).apply { isDaemon = true }.start()
            return try {
                exchange.get(replyMs.toLong(), TimeUnit.MILLISECONDS)
            } catch (_: TimeoutException) {
                stop()
                Outcome.NoUsableAnswer
            } catch (_: CancellationException) {
                Outcome.NoUsableAnswer
            }
        }
        return if (refused == hosts.size) Outcome.Refused else Outcome.Unreachable
    }

    /**
     * Whether the address refuses connections. Asked of a bare socket after a failed connection, because Android's
     * `HttpURLConnection` reports a refusal and an unreachable network with the same exception and message.
     */
    private fun refuses(host: String, port: Int, withinMs: Int): Boolean = try {
        Socket(Proxy.NO_PROXY).use { it.connect(InetSocketAddress(host, port), withinMs) }
        false
    } catch (error: IOException) {
        error is ConnectException && error.message?.contains("refused", ignoreCase = true) == true
    }

    /** The whole reply, or nothing if it is longer than the limit or not complete by the deadline. */
    private fun read(stream: InputStream, deadline: Long): ByteArray? {
        val bytes = ByteArrayOutputStream()
        val chunk = ByteArray(64 * 1024)
        while (true) {
            val count = stream.read(chunk)
            if (System.nanoTime() > deadline) return null
            if (count < 0) return bytes.toByteArray()
            if (bytes.size() + count > maxReplyBytes) return null
            bytes.write(chunk, 0, count)
        }
    }
}
