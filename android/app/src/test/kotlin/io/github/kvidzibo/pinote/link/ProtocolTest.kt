package io.github.kvidzibo.pinote.link

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ProtocolTest {
    @Test fun acceptsOnlyCompleteTransfers() {
        assertEquals(Reply.Accepted, parseReply("""{"ok":true}"""))
        assertEquals(Reply.Failed("Busy"), parseReply("""{"ok":false,"error":"Busy"}"""))
        val task = """{"id":1,"text":"Hello","tag":null,"state":"open"}"""
        val body = """{"ok":true,"delivery":{"batch":"5f0c2c0e-8f0e-4a43-9d0b-0d0c4b8d2f11","tasks":[$task]}}"""
        for (bad in listOf("[]", "{}", """{"ok":true,"seq":1}""", body.replace(task, ""), body.replace("open", "deleted"),
            body.replace("null", "1"), body.replace(":1,", ":0,"), body.dropLast(1),
            body.replace(task, "$task,{}"), body.replace("true", "\"true\""))) assertNull(bad, parseReply(bad))
    }
}
