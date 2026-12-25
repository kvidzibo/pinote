package io.github.kvidzibo.pinote.link

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SuggestionSyncTest {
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

    @Test fun acceptsOnlySingleLineTagNamesWithinDesktopLimits() {
        assertEquals(Json.parseToJsonElement("""{"v":2,"ts":123,"op":"tags"}"""),
            Json.parseToJsonElement(tagsRequest(123)))
        fun reply(value: String) = parseReply("""{"ok":true,"tags":$value}""")
        val longest = "😀".repeat(64)
        assertEquals(Reply.Tags(listOf("Work / 计划", longest)), reply("""["Work / 计划","$longest"]"""))
        for (bad in listOf("", " ", " x", "x ", "a\\nb", "a\\u0000b", "a\\u2029b", longest + "x"))
            assertNull(bad, reply("""["valid","$bad"]"""))
        for (bad in listOf("null", "{}", "[null]", "[42]", "[true]")) assertNull(bad, reply(bad))
        assertNull(parseReply("""{"ok":true,"tags":[],"prompts":[]}"""))
        val full = List(4096) { "\"tag$it\"" }.joinToString()
        assertEquals(4096, (reply("[$full]") as Reply.Tags).names.size)
        assertNull(reply("""[$full,"extra"]"""))
    }

    private val disk = mutableMapOf<String, Set<String>>()
    private fun sync(vararg keys: String) = SuggestionSync(keys.toList(), { disk[it].orEmpty() }) { key, names ->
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
        disk["prompts:unpaired"] = setOf("excluded")
        val first = sync()
        first.shouldRefresh("a", Reply.Accepted)
        first.update("a", Reply.Prompts(listOf("shared", "alpha", "alpha")))
        first.shouldRefresh("b", Reply.Accepted)
        first.update("b", Reply.Prompts(listOf("beta", "shared")))
        first.update("a", Reply.Tags(listOf("Work", "Travel")))
        first.update("b", Reply.Tags(listOf("Travel", "home")))
        val again = sync("a", "b")
        assertEquals(listOf("home", "Travel", "Work"), again.tags)
        assertEquals(listOf("alpha", "beta", "shared"), again.promptNames)
        again.shouldRefresh("a", Reply.Accepted)
        again.update("a", null)
        assertEquals(first.promptNames, again.promptNames)
        again.update("a", Reply.Failed("Unsupported operation"))
        assertEquals(first.tags, again.tags)
        again.forget("a")
        again.update("a", Reply.Prompts(listOf("late")))
        again.update("a", Reply.Tags(listOf("late")))
        assertFalse(disk.containsKey("prompts:a"))
        assertFalse(disk.containsKey("tags:a"))
        assertEquals(listOf("beta", "shared"), again.promptNames)
        assertEquals(listOf("home", "Travel"), again.tags)
        again.shouldRefresh("b", Reply.Accepted)
        again.update("b", parseReply("""{"ok":true,"prompts":[]}"""))
        assertTrue(sync("b").promptNames.isEmpty())
        assertEquals(again.tags, sync("b").tags)
        again.update("b", parseReply("""{"ok":true,"tags":[]}"""))
        assertTrue(sync("b").tags.isEmpty())
    }
}
