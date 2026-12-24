package io.github.kvidzibo.pinote.link

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PromptSyncTest {
    @Test fun requestsOnlyNamesAndRejectsMalformedOrOversizedLists() {
        assertEquals(Json.parseToJsonElement("""{"v":2,"ts":123,"op":"prompts"}"""),
            Json.parseToJsonElement(promptsRequest(123)))
        fun reply(value: String) = parseReply("""{"ok":true,"prompts":$value}""")
        val longest = "𐐀".repeat(128)
        val names = listOf("Review", "2.草稿", "é", "_", "-", longest)
        assertEquals(Reply.Prompts(names), reply(names.joinToString(prefix = "[", postfix = "]") { "\"$it\"" }))
        for (bad in listOf("", "/review", ".hidden", "two words", "\u0301x", "a/b", "😀", longest + "x"))
            assertNull(bad, reply("""["valid","$bad"]"""))
        for (bad in listOf("null", "{}", "\"one\"", "[1]", "[null]", "[true]")) assertNull(bad, reply(bad))
        val full = List(4096) { "\"p$it\"" }.joinToString()
        assertEquals(4096, (reply("[$full]") as Reply.Prompts).names.size)
        assertNull(reply("""[$full,"extra"]"""))
    }

    private val disk = mutableMapOf<String, Set<String>>()
    private fun sync(vararg keys: String) = PromptSync(keys.toList(), { disk[it].orEmpty() }) { key, names ->
        if (names == null) disk.remove(key) else disk[key] = names
    }

    @Test fun attemptsOncePerComputerEvenWhenUnsupportedUntilReconnectOrForeground() {
        val sync = sync("a", "b")
        assertFalse(sync.shouldRefresh("a", null))
        assertTrue(sync.shouldRefresh("a", Reply.Accepted))
        sync.update("a", Reply.Failed("Invalid operation."))
        assertFalse(sync.shouldRefresh("a", Reply.Accepted))
        assertTrue(sync.shouldRefresh("b", Reply.Delivery("batch", emptyList())))
        assertFalse(sync.shouldRefresh("a", null))
        assertTrue(sync.shouldRefresh("a", Reply.Accepted))
        assertFalse(sync.shouldRefresh("b", Reply.Accepted))
        sync.reset()
        assertTrue(sync.shouldRefresh("b", Reply.Accepted))
        assertTrue(sync.shouldRefresh("a", Reply.Accepted))
    }

    @Test fun mergesPairedCachesOfflineAndForgetsEvenWithAReplyInFlight() {
        disk["unpaired"] = setOf("excluded")
        val first = sync()
        first.shouldRefresh("a", Reply.Accepted)
        first.update("a", Reply.Prompts(listOf("shared", "alpha", "alpha")))
        first.shouldRefresh("b", Reply.Accepted)
        first.update("b", Reply.Prompts(listOf("beta", "shared")))
        val again = sync("a", "b")
        assertEquals(listOf("alpha", "beta", "shared"), again.names)
        again.shouldRefresh("a", Reply.Accepted)
        again.update("a", null)
        assertEquals(first.names, again.names)
        again.forget("a")
        again.update("a", Reply.Prompts(listOf("late")))
        assertFalse(disk.containsKey("a"))
        assertEquals(listOf("beta", "shared"), again.names)
        again.shouldRefresh("b", Reply.Accepted)
        again.update("b", parseReply("""{"ok":true,"prompts":[]}"""))
        assertTrue(sync("b").names.isEmpty())
    }
}
