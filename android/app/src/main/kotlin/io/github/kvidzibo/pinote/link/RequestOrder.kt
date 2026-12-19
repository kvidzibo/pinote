package io.github.kvidzibo.pinote.link

import java.util.concurrent.ConcurrentHashMap

/** Each PC rejects older timestamps. Stamp on the worker only once it's our turn to send. */
internal class RequestOrder(private val clock: () -> Long = System::currentTimeMillis) {
    private class Lane { var last = 0L }
    private val lanes = ConcurrentHashMap<String, Lane>()

    fun <T> send(key: String, exchange: (Long) -> T): T {
        val lane = lanes.computeIfAbsent(key) { Lane() }
        return synchronized(lane) {
            val now = clock()
            // Don't cover up a clock set back by more than a second.
            lane.last = if (now <= lane.last && lane.last - now < 1000) lane.last + 1 else now
            exchange(lane.last)
        }
    }
}
