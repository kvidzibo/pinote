package io.github.kvidzibo.pinote.link

import io.github.kvidzibo.pinote.store.TaskState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ProtocolTest {
    @Test fun readsTheThreeRepliesAndNothingElse() {
        assertEquals(Reply.Failed("Busy"), parseReply("""{"ok":false,"error":"Busy"}"""))
        assertEquals(Reply.Reset("l2"), parseReply("""{"ok":true,"reset":true,"link":"l2"}"""))
        assertEquals(
            Reply.Synced(5, emptyList(), listOf(Incoming(3, "a", "Work", TaskState.DONE)), emptyList(), listOf(12), true),
            parseReply("""{"ok":true,"seq":5,"ids":[],"tasks":[{"pc":3,"text":"a","tag":"Work","state":"done"}],"tags":[],"refused":[12],"more":true}"""),
        )
        val synced = """{"ok":true,"seq":5,"ids":[],"tasks":[],"tags":[],"refused":[]}"""
        for (bad in listOf(
            "", "[]", """{"ok":"true"}""", """{"ok":true}""", """{"ok":true,"reset":true}""", synced.replace("5", "0"), synced.replace(""","refused":[]""", ""),
            synced.replace(""""ids":[]""", """"ids":[[1]]"""), synced.replace(""""ids":[]""", """"ids":[[1,9007199254740992]]"""), synced.replace(""""tags":[]""", """"tags":[1]"""),
            synced.replace(""""tasks":[]""", """"tasks":[{"pc":3,"text":"a","tag":null,"state":"active"}]"""),
            synced.replace(""""tasks":[]""", """"tasks":[{"pc":3,"tag":null,"state":"open"}]"""), synced.replace("}", ""","more":"yes"}"""),
        )) assertNull(bad, parseReply(bad))
    }
}
