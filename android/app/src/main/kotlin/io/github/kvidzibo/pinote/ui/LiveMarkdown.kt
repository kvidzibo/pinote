package io.github.kvidzibo.pinote.ui

import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.sp
import io.github.kvidzibo.pinote.editor.imageRef
import org.commonmark.node.*
import org.commonmark.parser.Parser

private val parser = Parser.builder().build()
private val code = SpanStyle(fontFamily = FontFamily.Monospace, fontSize = 14.sp, color = CodeInk, background = Raised)

/** Read-only output, including partial replies. Never load remote images, execute HTML or open links. */
internal fun liveMarkdown(source: String) = buildAnnotatedString {
    val document = parser.parse(source.replace(imageRef, "▧"))
    val lists = mutableListOf<Int?>()
    // Walk iteratively: deeply nested input from a model must not exhaust the UI thread's stack.
    var node = document.firstChild
    while (node != null) {
        val current = node
        if (current is Block && current.previous != null) {
            append(if (current.parent == document) "\n\n" else "\n")
        }
        when (current) {
            is Text -> append(current.literal)
            is SoftLineBreak, is HardLineBreak -> append('\n')
            is Heading -> pushStyle(SpanStyle(fontWeight = FontWeight.Bold, fontSize = (19 - current.level.coerceAtMost(3)).sp))
            is StrongEmphasis -> pushStyle(SpanStyle(fontWeight = FontWeight.Bold))
            is Emphasis -> pushStyle(SpanStyle(fontStyle = FontStyle.Italic))
            is Code -> withStyle(code) { append(current.literal) }
            is FencedCodeBlock -> withStyle(code) { append(current.literal.removeSuffix("\n")) }
            is IndentedCodeBlock -> withStyle(code) { append(current.literal.removeSuffix("\n")) }
            is HtmlInline -> append(current.literal)
            is HtmlBlock -> append(current.literal.removeSuffix("\n"))
            is Link, is Image -> pushStyle(SpanStyle(color = Accent))
            is ThematicBreak -> append("━━━━")
            is BlockQuote -> append("▎ ")
            is OrderedList -> lists.add(current.markerStartNumber ?: 1)
            is BulletList -> lists.add(null)
            is ListItem -> {
                append("  ".repeat(lists.lastIndex.coerceAtMost(8)))
                val number = lists.last()
                if (number == null) append("• ") else {
                    append("$number. ")
                    lists[lists.lastIndex] = number + 1
                }
            }
        }
        node = current.firstChild
        if (node != null) continue
        var done = current
        while (done != document) {
            when (done) {
                is Heading, is StrongEmphasis, is Emphasis -> pop()
                is ListBlock -> lists.removeAt(lists.lastIndex)
                is Link, is Image -> {
                    pop()
                    val address = if (done is Link) done.destination else (done as Image).destination
                    if ((done.firstChild as? Text)?.literal != address) withStyle(SpanStyle(color = Muted)) { append(" ($address)") }
                }
            }
            node = done.next
            if (node != null) break
            done = done.parent
        }
    }
}
