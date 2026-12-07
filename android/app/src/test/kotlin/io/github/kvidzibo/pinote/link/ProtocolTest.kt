package io.github.kvidzibo.pinote.link

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ProtocolTest {
    @Test fun normalisesTextAsTheComputerDoes() {
        assertEquals("a\nb", normalise(" \u001c\u0085\u3000a\r\nb\u00a0\u2028\t"))
        // U+FEFF is not stripped by the backend, and CR alone is kept inside.
        assertEquals("\ufeffa\rb", normalise("\ufeffa\rb"))
    }

    @Test fun refusesWhatTheComputerWould() {
        assertNull(textProblem("a\tb\nc 🥛"))
        assertEquals(TextProblem.EMPTY, textProblem(""))
        // Empty by the link's own check, JavaScript trim(), though not by the backend's.
        assertEquals(TextProblem.EMPTY, textProblem(normalise("\ufeff \ufeff")))
        assertNull(textProblem("🥛".repeat(32768)))
        assertEquals(TextProblem.TOO_LONG, textProblem("a".repeat(32769)))
        for (bad in listOf("a\u0000b", "a\rb", "a\u007fb", "a\u0085b", "a\ud83eb", "a\udd5b", "\udd5b\ud83e"))
            assertEquals(bad, TextProblem.CONTROL, textProblem(bad))
    }

    @Test fun writesRequests() {
        assertEquals("""{"v":1,"ts":5,"op":"list"}""", listRequest(5))
        assertEquals("""{"v":1,"ts":5,"op":"add","id":"x","text":"a\tb","tag":"Work"}""", addRequest(5, "x", "a\tb", "Work"))
    }

    @Test fun readsReplies() {
        assertEquals(Reply.Failed("Busy", false), parseReply("""{"ok":false,"error":"Busy"}"""))
        assertEquals(Reply.Failed("Maybe", true), parseReply("""{"ok":false,"error":"Maybe","uncertain":true}"""))
        assertEquals(Reply.Failed("", false), parseReply("""{"ok":false,"uncertain":"true"}"""))
        for (bad in listOf("", "[]", "true", """{"ok":"true"}""", """{"ok":1}""", """{"ok":null}""", """{"ok":TRUE}""", """{"ok":False}""", "{}", """{"ok":true"""))
            assertNull(bad, parseReply(bad))
        val list = parseReply("""{"ok":true,"tasks":[{"id":7,"text":"a","state":"active","tag":null},{"id":8,"text":"b","state":"in_progress","tag":"Work"}],"tags":["Work"]}""") as Reply.Ok
        assertEquals(Lists(listOf(Task(7, "a", "active", null), Task(8, "b", "in_progress", "Work")), listOf("Work")), list.lists())
        for (bad in listOf("""{"ok":true}""", """{"ok":true,"tasks":[],"tags":[1]}""", """{"ok":true,"tasks":[{"id":"7","text":"a","state":"active","tag":null}],"tags":[]}""", """{"ok":true,"tasks":[{"id":7,"text":"a","state":"active"}],"tags":[]}"""))
            assertNull(bad, (parseReply(bad) as Reply.Ok).lists())
    }
}
