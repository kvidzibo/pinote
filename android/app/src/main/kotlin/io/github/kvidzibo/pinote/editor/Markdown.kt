package io.github.kvidzibo.pinote.editor

/** A text and the selection in it, as offsets; a caret is a selection without length. */
data class Edit(val text: String, val start: Int, val end: Int = start)

private val BULLET = Regex("^([ \t]*)-([ \t]+|$)")
private val HEADING = Regex("^( {0,3})(#{1,6})(?:[ \t]+|$)")
private val FENCE = Regex("^ {0,3}(`{3,}|~{3,})")
private val STRUCTURED = Regex("^\\s*(?:#{1,6}(?:\\s|$)|[>*+-](?:\\s|$)|\\d+[.)]\\s|`{3,}|~{3,})")

internal fun lineStart(text: String, at: Int) = text.lastIndexOf('\n', at - 1) + 1
private fun lineEnd(text: String, at: Int) = text.indexOf('\n', at).let { if (it < 0) text.length else it }

/** Follows fenced code down the lines of a text. A block ends at a fence of the opening character, at least as long, with nothing after it. */
private class Fences {
    private var opening: String? = null

    val inside get() = opening != null

    /** Whether [line], the next one, is code: inside a block, or one of its fences. */
    fun code(line: String): Boolean {
        val fence = FENCE.find(line)?.groupValues?.get(1)
        val opened = opening
        if (opened == null) opening = fence
        else if (fence != null && fence[0] == opened[0] && fence.length >= opened.length && line.trim() == fence) opening = null
        return opened != null || fence != null
    }
}

/** Whether the line holding [at] is inside a fenced code block, its fence lines included. */
private fun inFencedCode(text: String, at: Int, afterLine: Boolean = false): Boolean {
    val fences = Fences()
    var from = 0
    while (true) {
        val to = lineEnd(text, from)
        val code = fences.code(text.substring(from, to))
        if (at <= to) return if (afterLine) fences.inside else code
        from = to + 1
    }
}

/** Replaces [from]..[to] with [insert]; the selection keeps its place in the text around the change, and one at or in the change follows it. */
private fun Edit.replace(from: Int, to: Int, insert: String): Edit {
    fun moved(at: Int) = if (at < from) at else if (at > to) at + insert.length - (to - from) else from + insert.length
    return Edit(text.replaceRange(from, to, insert), moved(start), moved(end))
}

/** Gives the line at [from] the [indent] in place of its first [old] characters; the selection moves with the line's text. */
private fun Edit.reindent(from: Int, old: Int, indent: String): Edit {
    fun moved(at: Int) = if (at < from) at else maxOf(from, at + indent.length - old)
    return Edit(text.replaceRange(from, from + old, indent), moved(start), moved(end))
}

/** The first line without its heading marker: what a list shows for the task. */
val imageRef = Regex("""!\[[^\]\n]*\]\(pinote:sha256-([0-9a-f]{64})\)""")

fun title(text: String): String = text.substringBefore('\n').replace(imageRef, "[Image]").replace(Regex("^ {0,3}#{1,6}[ \t]+"), "").trim()

private val NO_TEXT = Regex("^[ \t>]*(?:#{1,6}|[-+*])?(?:[ \t*~]|`{2,}|\\[]\\(\\))*$")

/** Nothing but line markers and empty bold, code or link marks, as the format bar and Enter leave them: not a task yet. */
fun isEmptyTask(text: String): Boolean = text.lineSequence().all(NO_TEXT::matches)

/**
 * Enter, by the rules of the desktop editor. A single plain line becomes `# Title` with a bullet below; a heading or
 * a bullet is followed by a bullet; a line ending in `:` opens a list one level deeper; an empty nested bullet steps
 * out one level and an empty top-level one ends the list.
 */
fun newline(edit: Edit): Edit {
    val (text, start, end) = edit
    val from = lineStart(text, start)
    val prefix = text.substring(from, start)
    val bullet = BULLET.find(prefix)
    val lastEnd = lineEnd(text, end)
    val tailBlank = text.substring(end, lastEnd).isBlank()
    if (bullet != null && prefix.substring(bullet.value.length).isBlank() && tailBlank && lineStart(text, end) == from) {
        val indent = bullet.groupValues[1].replace("\t", "  ")
        val insert = if (indent.isEmpty()) "" else indent.dropLast(2) + "- "
        return Edit(text.replaceRange(from, lastEnd, insert), from + insert.length)
    }
    val plain = !STRUCTURED.containsMatchIn(prefix)
    val promote = '\n' !in text && prefix.isNotBlank() && plain
    val heading = Regex("^ {0,3}#{1,6}[ \t]+").containsMatchIn(prefix)
    val written = prefix.trimEnd()
    val colon = written.endsWith(":") && tailBlank && !inFencedCode(text, start)
    val insert = "\n" + when {
        promote || heading -> "- "
        bullet != null -> bullet.groupValues[1] + if (colon) "  - " else "- "
        colon && plain -> prefix.takeWhile { it == ' ' || it == '\t' } + "- "
        else -> ""
    }
    val cut = if (colon) from + written.length else start
    val mark = if (promote) "# " else ""
    return Edit(mark + text.replaceRange(cut, if (colon) lastEnd else end, insert), mark.length + cut + insert.length)
}

private val ADDRESS = Regex("""\bhttps?:\S*$""", RegexOption.IGNORE_CASE)
private val EMPTY_MARKER = Regex("-|#{1,6}")

/** Keep slashes literal in the title. Below it, start a command on the last line, reusing an empty marker. */
fun slash(edit: Edit): Edit {
    val (text, start, end) = edit
    val from = lineStart(text, start)
    val before = text.substring(from, start)
    if (from == 0 || start != end || before.startsWith('/') || ADDRESS.containsMatchIn(before) ||
        inFencedCode(text, start) || inFencedCode(text, text.length, afterLine = true))
        return Edit(text.replaceRange(start, end, "/"), start + 1)
    val last = lineStart(text, text.length)
    val tail = text.substring(last).trim()
    val next = if (tail.isEmpty() || EMPTY_MARKER.matches(tail)) text.take(last) + "/" else "$text\n/"
    return Edit(next, next.length)
}

/** The command name up to the caret, even when editing an existing name. */
fun commandPrefix(text: String, at: Int): String? {
    val from = lineStart(text, at)
    if (from == at || text[from] != '/') return null
    val prefix = text.substring(from + 1, at)
    return prefix.takeUnless { it.any { c -> c == '/' || c.isWhitespace() } || inFencedCode(text, at) }
}

/** Only a whole command token is replaceable, never an argument, path or the start of a longer name. */
fun promptPrefix(edit: Edit): String? {
    val (text, start, end) = edit
    if (start != end || start < text.length && !text[start].isWhitespace()) return null
    return commandPrefix(text, start)
}

/**
 * A character typed at the caret, where the desktop editor does more than insert it; otherwise nothing. `#` at the
 * start of a line below the title, before its bullet or anywhere in an empty bullet makes the line a heading, at the
 * level of the heading above or `##`; in a heading's marker it adds a level. `-` in a heading without text makes it a
 * bullet.
 */
fun typed(edit: Edit, char: Char): Edit? {
    if (char == '/') return slash(edit)
    val (text, start, end) = edit
    val from = lineStart(text, start)
    val line = text.substring(from, lineEnd(text, start))
    if (start != end || from == 0 || inFencedCode(text, from)) return null
    val at = start - from
    val heading = HEADING.find(line)
    if (char == '-') return if (heading != null && heading.value.length == line.length) Edit(text.replaceRange(from, from + line.length, "- "), from + 2) else null
    if (char != '#') return null
    if (heading != null) {
        val indent = heading.groupValues[1].length
        if (at > heading.value.length || (at > 0 && at < indent)) return null
        return if (heading.groupValues[2].length == 6) edit else Edit(text.replaceRange(from + indent, from + indent, "#"), start + 1)
    }
    val bullet = Regex("^([ \t]*)(?:-(?:[ \t]+|$))?").find(line)!!
    val (indent, marker) = Pair(bullet.groupValues[1].length, bullet.value.length)
    // An empty bullet converts wherever the caret is; a bullet with text only before its marker.
    val limit = if (marker == indent) 0 else if (marker == line.length) line.length else indent
    if (at > limit || line.getOrNull(indent) == '#') return null
    val mark = "#".repeat(levelAbove(text, from)) + " "
    return Edit(text.replaceRange(from, from + marker, mark), from + mark.length)
}

/** Backspace where the desktop editor does more than delete: at the start of a bullet's text it steps the bullet out, after a heading's marker it removes a level, then the marker. */
fun backspace(edit: Edit): Edit? {
    val (text, start, end) = edit
    val from = lineStart(text, start)
    val line = text.substring(from, lineEnd(text, start))
    if (start != end) return null
    if (BULLET.find(line)?.value?.length == start - from) return outdent(edit)
    val heading = HEADING.find(line) ?: return null
    val level = heading.groupValues[2].length
    if (from == 0 || level < 2 || start - from != heading.value.length || inFencedCode(text, from)) return null
    val marker = from + heading.groupValues[1].length
    return if (level > 2) Edit(text.removeRange(marker, marker + 1), start - 1) else Edit(text.removeRange(marker, start), marker)
}

/** The level of the nearest heading above the line at [from] that is below the title's, or two. */
private fun levelAbove(text: String, from: Int): Int {
    var above = from
    while (above > 0) {
        above = lineStart(text, above - 1)
        val found = HEADING.find(text.substring(above, lineEnd(text, above)))?.groupValues?.get(2)?.length ?: 0
        if (found > 1 && !inFencedCode(text, above)) return found
    }
    return 2
}

/** Tab: a bullet goes one level deeper, a heading below the title gains a level. As Shift+Tab, it is for one line. */
fun indent(edit: Edit): Edit {
    val from = lineStart(edit.text, edit.start)
    if (lineStart(edit.text, edit.end) != from) return edit
    val line = edit.text.substring(from, lineEnd(edit.text, edit.start))
    BULLET.find(line)?.let { return edit.reindent(from, it.groupValues[1].length, it.groupValues[1].replace("\t", "  ") + "  ") }
    val heading = HEADING.find(line) ?: return edit
    if (from == 0 || heading.groupValues[2].length == 6 || inFencedCode(edit.text, from)) return edit
    val at = from + heading.groupValues[1].length
    // A caret before the marker stays there.
    return edit.replace(at, at, "#").let { if (edit.start == at && edit.end == at) it.copy(start = at, end = at) else it }
}

/** Shift+Tab: a bullet steps out one level, and at the top level loses its marker; a heading below the title loses a level, down to `##`. */
fun outdent(edit: Edit): Edit {
    val from = lineStart(edit.text, edit.start)
    if (lineStart(edit.text, edit.end) != from) return edit
    val line = edit.text.substring(from, lineEnd(edit.text, edit.start))
    BULLET.find(line)?.let {
        val indent = it.groupValues[1].replace("\t", "  ")
        return if (indent.isEmpty()) edit.replace(from, from + it.value.length, "") else edit.reindent(from, it.groupValues[1].length, indent.dropLast(2))
    }
    val heading = HEADING.find(line) ?: return edit
    if (from == 0 || heading.groupValues[2].length <= 2 || inFencedCode(edit.text, from)) return edit
    val at = from + heading.groupValues[1].length
    return edit.replace(at, at + 1, "")
}

/** Makes the line a heading, at the level of the heading above or `##` (`#` for the title); a heading becomes plain text. */
fun heading(edit: Edit): Edit {
    val text = edit.text
    val from = lineStart(text, edit.start)
    val line = text.substring(from, lineEnd(text, edit.start))
    if (from > 0 && inFencedCode(text, from)) return edit
    HEADING.find(line)?.let { return edit.replace(from, from + it.value.length, "") }
    return edit.replace(from, from + (BULLET.find(line)?.value?.length ?: 0), "#".repeat(if (from == 0) 1 else levelAbove(text, from)) + " ")
}

/** Makes the line a bullet, keeping its indent; a bullet becomes plain text. */
fun bullet(edit: Edit): Edit {
    val from = lineStart(edit.text, edit.start)
    val line = edit.text.substring(from, lineEnd(edit.text, edit.start))
    BULLET.find(line)?.let { return edit.replace(from + it.groupValues[1].length, from + it.value.length, "") }
    HEADING.find(line)?.let { return edit.replace(from, from + it.value.length, "- ") }
    val at = from + line.takeWhile { it == ' ' || it == '\t' }.length
    return edit.replace(at, at, "- ")
}

/** Puts [mark] around the selection, or takes it away if it is there; without a selection, an empty pair with the caret inside. */
fun wrap(edit: Edit, mark: String): Edit {
    val (text, start, end) = edit
    if (text.startsWith(mark, end) && text.substring(0, start).endsWith(mark))
        return Edit(text.removeRange(end, end + mark.length).removeRange(start - mark.length, start), start - mark.length, end - mark.length)
    return Edit(text.substring(0, start) + mark + text.substring(start, end) + mark + text.substring(end), start + mark.length, end + mark.length)
}

/** A link around the selection with the caret where its address goes; without a selection, where its text goes. */
fun link(edit: Edit): Edit {
    val (text, start, end) = edit
    val next = text.substring(0, start) + "[" + text.substring(start, end) + "]()" + text.substring(end)
    return Edit(next, if (start == end) start + 1 else end + 3)
}

enum class Style { MARKER, HEADING, STRONG, EMPHASIS, CODE, LINK, ADDRESS }

data class Span(val start: Int, val end: Int, val style: Style)

private val INLINE = Regex("(`+)(.+?)\\1|\\*\\*(?=\\S)(.+?)(?<=\\S)\\*\\*|\\*(?=\\S)(.+?)(?<=\\S)\\*|\\[([^\\]\\n]*)\\]\\(([^)\\n]*)\\)")
private val LIST_ITEM = Regex("^([ \t]*)[-*+](?:[ \t]+|$)")

/** How the source is styled as typed: the markers stay in the text. */
fun styles(text: String): List<Span> {
    val spans = ArrayList<Span>()
    val fences = Fences()
    var from = 0
    while (from <= text.length) {
        val to = lineEnd(text, from)
        val line = text.substring(from, to)
        if (fences.code(line)) {
            if (to > from) spans += Span(from, to, Style.CODE)
        } else {
            var content = 0
            HEADING.find(line)?.let {
                content = it.value.length
                spans += Span(from + it.groupValues[1].length, from + it.groupValues[1].length + it.groupValues[2].length, Style.MARKER)
                if (to > from + content) spans += Span(from + content, to, Style.HEADING)
            }
            LIST_ITEM.find(line)?.let {
                content = it.value.length
                spans += Span(from + it.groupValues[1].length, from + it.groupValues[1].length + 1, Style.MARKER)
            }
            for (found in INLINE.findAll(line, content)) {
                val (code, strong, emphasis) = Triple(found.groups[2], found.groups[3], found.groups[4])
                val inner = code ?: strong ?: emphasis
                val (first, last) = Pair(from + found.range.first, from + found.range.last + 1)
                if (inner != null) {
                    spans += Span(first, from + inner.range.first, Style.MARKER)
                    spans += Span(from + inner.range.first, from + inner.range.last + 1, if (code != null) Style.CODE else if (strong != null) Style.STRONG else Style.EMPHASIS)
                    spans += Span(from + inner.range.last + 1, last, Style.MARKER)
                } else {
                    val (label, address) = Pair(found.groups[5]!!.range, found.groups[6]!!.range)
                    spans += Span(first, first + 1, Style.MARKER)
                    if (!label.isEmpty()) spans += Span(from + label.first, from + label.last + 1, Style.LINK)
                    spans += Span(from + label.last + 1, from + label.last + 3, Style.MARKER)
                    if (!address.isEmpty()) spans += Span(from + address.first, from + address.last + 1, Style.ADDRESS)
                    spans += Span(last - 1, last, Style.MARKER)
                }
            }
        }
        from = to + 1
    }
    return spans
}
