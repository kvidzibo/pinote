package io.github.kvidzibo.pinote.editor

/** A text and the selection in it, as offsets; a caret is a selection without length. */
data class Edit(val text: String, val start: Int, val end: Int = start)

private val BULLET = Regex("^([ \t]*)-([ \t]+|$)")
private val HEADING = Regex("^( {0,3})(#{1,6})(?:[ \t]+|$)")
private val FENCE = Regex("^ {0,3}(`{3,}|~{3,})")
private val STRUCTURED = Regex("^\\s*(?:#{1,6}(?:\\s|$)|[>*+-](?:\\s|$)|\\d+[.)]\\s|`{3,}|~{3,})")

private fun lineStart(text: String, at: Int) = text.lastIndexOf('\n', at - 1) + 1
private fun lineEnd(text: String, at: Int) = text.indexOf('\n', at).let { if (it < 0) text.length else it }

/** Whether the line holding [at] is inside a fenced code block, its fence lines included. */
private fun inFencedCode(text: String, at: Int): Boolean {
    var open = false
    var from = 0
    while (true) {
        val to = lineEnd(text, from)
        val fence = FENCE.containsMatchIn(text.substring(from, to))
        if (at <= to) return open || fence
        if (fence) open = !open
        from = to + 1
    }
}

/** Replaces [from]..[to] with [insert]; the selection keeps its place in the text around the change. */
private fun Edit.replace(from: Int, to: Int, insert: String): Edit {
    fun moved(at: Int) = if (at <= from) at else if (at >= to) at + insert.length - (to - from) else from + insert.length
    return Edit(text.replaceRange(from, to, insert), moved(start), moved(end))
}

/** The first line without its heading marker: what a list shows for the task. */
fun title(text: String): String = text.substringBefore('\n').replace(Regex("^ {0,3}#{1,6}[ \t]+"), "").trim()

/** Nothing but heading markers and blanks: not a task yet. */
fun isEmptyTask(text: String): Boolean = text.all { it == '#' || it.isWhitespace() }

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

/** Tab: a bullet goes one level deeper, a heading below the title gains a level. */
fun indent(edit: Edit): Edit {
    val from = lineStart(edit.text, edit.start)
    val line = edit.text.substring(from, lineEnd(edit.text, edit.start))
    BULLET.find(line)?.let { return edit.replace(from, from + it.groupValues[1].length, it.groupValues[1].replace("\t", "  ") + "  ") }
    val heading = HEADING.find(line) ?: return edit
    if (from == 0 || heading.groupValues[2].length == 6 || inFencedCode(edit.text, from)) return edit
    return edit.replace(from + heading.groupValues[1].length, from + heading.groupValues[1].length, "#")
}

/** Shift+Tab: a bullet steps out one level, and at the top level loses its marker; a heading below the title loses a level, down to `##`. */
fun outdent(edit: Edit): Edit {
    val from = lineStart(edit.text, edit.start)
    val line = edit.text.substring(from, lineEnd(edit.text, edit.start))
    BULLET.find(line)?.let {
        val indent = it.groupValues[1].replace("\t", "  ")
        return if (indent.isEmpty()) edit.replace(from, from + it.value.length, "") else edit.replace(from, from + it.groupValues[1].length, indent.dropLast(2))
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
    var level = if (from == 0) 1 else 2
    var above = from
    while (above > 0 && from > 0) {
        above = lineStart(text, above - 1)
        val found = HEADING.find(text.substring(above, lineEnd(text, above)))?.groupValues?.get(2)?.length ?: 0
        if (found > 1 && !inFencedCode(text, above)) { level = found; break }
    }
    return edit.replace(from, from + (BULLET.find(line)?.value?.length ?: 0), "#".repeat(level) + " ")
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
    var open = false
    var from = 0
    while (from <= text.length) {
        val to = lineEnd(text, from)
        val line = text.substring(from, to)
        val fence = FENCE.containsMatchIn(line)
        if (open || fence) {
            if (to > from) spans += Span(from, to, Style.CODE)
            if (fence) open = !open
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
