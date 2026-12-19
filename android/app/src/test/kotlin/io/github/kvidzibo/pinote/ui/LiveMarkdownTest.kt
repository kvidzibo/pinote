package io.github.kvidzibo.pinote.ui

import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveMarkdownTest {
    @Test fun styledOutputWithoutSourceMarkers() {
        val output = liveMarkdown("# Hello\n\nSee **the `file.kt`** or [docs](https://example.org).")
        assertEquals("Hello\n\nSee the file.kt or docs (https://example.org).", output.text)
        fun spans(from: String) = output.spanStyles.filter { output.text.substring(it.start, it.end) == from }
        assertTrue(spans("Hello").any { it.item.fontWeight == FontWeight.Bold })
        assertTrue(spans("the file.kt").any { it.item.fontWeight == FontWeight.Bold })
        assertTrue(spans("file.kt").any { it.item.fontFamily == FontFamily.Monospace })
    }

    @Test fun listsFencedCodeAndPartialReplies() {
        val output = liveMarkdown("3. Start\n   - Check\n4. Finish\n\n```sh\n# **literal**\n```")
        assertEquals("3. Start\n  • Check\n4. Finish\n\n# **literal**", output.text)
        assertEquals("Pending **more", liveMarkdown("Pending **more").text)
        assertEquals("▧", liveMarkdown("![file](pinote:sha256-${"a".repeat(64)})").text)
        assertEquals("", liveMarkdown("").text)
    }
}
