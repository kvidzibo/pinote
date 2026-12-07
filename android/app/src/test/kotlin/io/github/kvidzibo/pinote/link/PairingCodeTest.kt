package io.github.kvidzibo.pinote.link

import io.github.kvidzibo.pinote.link.BadPairingCode.Why
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test

class PairingCodeTest {
    private val key = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"

    private fun code(v: String = "2", h: String = "192.168.1.20%2C10.0.0.5", p: String = "50000", k: String = key, n: String = "desk") = "pinote://pair?v=$v&h=$h&p=$p&k=$k&n=$n"

    private fun refused(text: String): Why = try {
        parsePairingCode(text)
        throw AssertionError(text)
    } catch (error: BadPairingCode) {
        error.why
    }

    @Test fun readsTheCodeTheDesktopShows() {
        // As `pairingUri` in electron/src/phone-link.ts writes it, through URLSearchParams.
        val code = parsePairingCode(code(n = "Tomo+kompiuteris+%C4%85%26"))
        assertEquals(listOf("192.168.1.20", "10.0.0.5"), code.hosts)
        assertEquals(50000, code.port)
        assertArrayEquals(ByteArray(32) { it.toByte() }, code.key)
        assertEquals("Tomo kompiuteris ą&", code.name)
        assertEquals(64, parsePairingCode(code(n = "x".repeat(70))).name.length)
        assertEquals("x".repeat(63), parsePairingCode(code(n = "x".repeat(63) + "%F0%9F%A5%9B")).name)
        assertEquals("", parsePairingCode("pinote://pair?v=2&h=10.0.0.5&p=1024&k=$key").name)
    }

    @Test fun saysWhichCheckFailed() {
        for (text in listOf("", "https://example.com/", "pinote://pair", "pinote://other?v=2", code().replace("v=2&", ""), code(v = "x"), code() + "&v=2", code(n = "%zz"), code() + "&x", "pinote://pair?v=2&n=desk#x&h=10.0.0.5&p=1024&k=$key"))
            assertEquals(text, Why.NOT_A_CODE, refused(text))
        assertEquals(Why.VERSION, refused(code(v = "1")))
        for (h in listOf("", "desk.local", "192.168.1", "192.168.1.256", "192.168.01.2", "10.0.0.5%2C", "%3A%3A1", "10.0.0.5%3A80"))
            assertEquals(h, Why.HOSTS, refused(code(h = h)))
        for (p in listOf("", "80", "1023", "65536", "50000x", "-5000", "050000"))
            assertEquals(p, Why.PORT, refused(code(p = p)))
        for (k in listOf("", key.dropLast(1), key + "A", key.dropLast(1) + "=", key.dropLast(1) + "+"))
            assertEquals(k, Why.KEY, refused(code(k = k)))
    }
}
