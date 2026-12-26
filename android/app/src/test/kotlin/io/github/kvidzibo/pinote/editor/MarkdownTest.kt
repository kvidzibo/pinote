package io.github.kvidzibo.pinote.editor

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MarkdownTest {
    // "|" marks the caret, or both ends of the selection.
    private fun edit(marked: String): Edit {
        val (first, last) = Pair(marked.indexOf('|'), marked.lastIndexOf('|'))
        return Edit(marked.replace("|", ""), first, if (last == first) first else last - 1)
    }

    private fun marked(edit: Edit) = StringBuilder(edit.text).apply { if (edit.end != edit.start) insert(edit.end, '|'); insert(edit.start, '|') }.toString()

    private fun check(expected: String, from: String, change: (Edit) -> Edit) = assertEquals(expected, marked(change(edit(from))))

    @Test fun enterStartsABulletAfterTheTitle() {
        check("# Title\n- |", "# Title|", ::newline)
        check("# Buy milk\n- |", "Buy milk|", ::newline)
        check("# \n- |", "# |", ::newline)
    }

    @Test fun enterContinuesNestsAndLeavesAList() {
        check("# T\n- a\n- |", "# T\n- a|", ::newline)
        check("# T\n- a\n- |b", "# T\n- a|b", ::newline)
        check("# T\n- parts:\n  - |", "# T\n- parts:  |", ::newline)
        check("# T\n- a\n  - b\n  - |", "# T\n- a\n  - b|", ::newline)
        check("# T\n- a\n- |", "# T\n- a\n  - |", ::newline)
        check("# T\n|", "# T\n- |", ::newline)
        check("# T\nlist:\n- |", "# T\nlist:|", ::newline)
        check("# T\nplain\n|", "# T\nplain|", ::newline)
        check("# T\n## Part\n- |", "# T\n## Part|", ::newline)
    }

    @Test fun enterInFencedCodeIsOnlyANewline() {
        check("# T\n```\nkeys:\n|\n```", "# T\n```\nkeys:|\n```", ::newline)
        // A shorter fence, or one of the other character, is text of the block.
        check("# T\n````\n```\n~~~~\nkeys:\n|\n````", "# T\n````\n```\n~~~~\nkeys:|\n````", ::newline)
        check("# T\n```\nx\n```\nkeys:\n- |", "# T\n```\nx\n```\nkeys:|", ::newline)
    }

    @Test fun slashStaysInTheTitleAndReusesOnlyEmptyFinalBodyMarkers() {
        fun slash(expected: String, from: String) = assertEquals(expected, marked(typed(edit(from), '/')!!))
        slash("/|", "|")
        slash("# Task/|", "# Task|")
        slash("# Ta/|sk\n   ### ", "# Ta|sk\n   ### ")
        slash("# Task\n/|", "# Task\n- |")
        slash("# Task\n/|", "# Task\n   ### |")
        slash("# Task\n- text\n/|", "# Task\n- te|xt\n  ")
        slash("# T\n- first\n- next\n/|", "# T\n- fi|rst\n- next")
        slash("# T\n/one src/|", "# T\n/one src|")
        slash("# T\nhttps:/|", "# T\nhttps:|")
        slash("# T\nHTTP://example/|", "# T\nHTTP://example|")
        slash("# T\n~~~\na/|\n~~~", "# T\n~~~\na|\n~~~")
        slash("# T\n- a/|\n~~~\nb", "# T\n- a|\n~~~\nb")
        slash("# T\n- a\n~~~\nb\n~~~\n/|", "# T\n- a|\n~~~\nb\n~~~")
    }

    @Test fun commandPrefixFollowsTheCaretWithinAName() {
        fun prefix(from: String) = edit(from).let { commandPrefix(it.text, it.start) }
        assertEquals("", prefix("# T\n/|review"))
        assertEquals("re", prefix("# T\n/re|view"))
        for (from in listOf("# T\n/review |", "# T\nhttps://|", "# T\n/review src/|", "~~~\n/|"))
            assertEquals(from, null, prefix(from))
    }

    @Test fun onlyCompleteCommandPrefixesOfferSuggestions() {
        assertEquals("", promptPrefix(edit("# T\n/|")))
        assertEquals("rev", promptPrefix(edit("# T\n/rev| args")))
        for (from in listOf("# T\n /|", "# T\n/re|v", "# T\n//|", "/x a|", "/|ab|", "~~~\n/r|"))
            assertEquals(from, null, promptPrefix(edit(from)))
    }

    @Test fun hashTypedMakesAHeadingAndAddsLevels() {
        fun hash(expected: String?, from: String) = assertEquals(expected, typed(edit(from), '#')?.let(::marked))
        hash("# T\n## |", "# T\n- |")
        hash("# T\n### A\n### |b", "# T\n### A\n|- b")
        hash(null, "# T\n- b|")
        hash("# T\n## |text", "# T\n|text")
        hash("# T\n###| A", "# T\n##| A")
        hash("# T\n###### |A", "# T\n###### |A")
        hash(null, "# T\n## A|b")
        hash(null, "|T")
        hash(null, "# T\n```\n|\n```")
        assertEquals("# T\n- |", marked(typed(edit("# T\n## |"), '-')!!))
        assertEquals(null, typed(edit("# T\n## A|"), '-'))
        assertEquals(null, typed(edit("# T\n- |"), 'x'))
    }

    @Test fun backspaceStepsABulletOutAndAHeadingDown() {
        fun back(expected: String?, from: String) = assertEquals(expected, backspace(edit(from))?.let(::marked))
        back("# T\n- |a", "# T\n  - |a")
        back("# T\n|a", "# T\n- |a")
        back(null, "# T\n- a|")
        back("# T\n## |A", "# T\n### |A")
        back("# T\n|A", "# T\n## |A")
        back(null, "# |T")
        back(null, "# T\n## A|")
    }

    @Test fun enterReplacesTheSelection() = check("# T\n- a\n- |c", "# T\n- a|b|c", ::newline)

    @Test fun indentAndOutdentMoveABulletOneLevel() {
        check("# T\n  - a|", "# T\n- a|", ::indent)
        check("# T\n- a|", "# T\n  - a|", ::outdent)
        check("# T\n|a", "# T\n- |a", ::outdent)
        check("# T\n  - a|", "# T\n\t\t- a|", ::outdent)
        check("# T\nplain|", "# T\nplain|", ::indent)
        check("# T\n  |  - a", "# T\n|  - a", ::indent)
    }

    @Test fun indentAndOutdentChangeAHeadingBelowTheTitle() {
        check("# T\n### Part|", "# T\n## Part|", ::indent)
        check("# T\n## Part|", "# T\n### Part|", ::outdent)
        check("# T\n## Part|", "# T\n## Part|", ::outdent)
        check("# T|", "# T|", ::indent)
        check("# T\n###### Part|", "# T\n###### Part|", ::indent)
        check("# T\n|### Part", "# T\n|## Part", ::indent)
        check("# T\n##|# Part", "# T\n#|# Part", ::indent)
        assertEquals(Edit("# T\n- a\n- b", 6, 10), indent(Edit("# T\n- a\n- b", 6, 10)))
    }

    @Test fun headingTakesTheLevelAboveAndTurnsBackIntoText() {
        check("# T\n## |part", "# T\n- |part", ::heading)
        // The caret follows a marker put where it stands.
        check("# T\n## |", "# T\n|", ::heading)
        check("# T\n- |", "# T\n|", ::bullet)
        check("# T\n### A\n- b\n### part|", "# T\n### A\n- b\npart|", ::heading)
        check("# T\npart|", "# T\n## part|", ::heading)
        check("# Title|", "Title|", ::heading)
        check("# T\n```\n- x|\n```", "# T\n```\n- x|\n```", ::heading)
    }

    @Test fun bulletTurnsTheLineIntoABulletAndBack() {
        check("# T\n- text|", "# T\ntext|", ::bullet)
        check("# T\n  - text|", "# T\n  text|", ::bullet)
        check("# T\n- Part|", "# T\n## Part|", ::bullet)
        check("# T\n  text|", "# T\n  - text|", ::bullet)
    }

    @Test fun wrapPutsMarkersAroundTheSelectionAndTakesThemAway() {
        check("a **|b|** c", "a |b| c") { wrap(it, "**") }
        check("a |b| c", "a **|b|** c") { wrap(it, "**") }
        check("a `|`", "a |") { wrap(it, "`") }
    }

    @Test fun linkLeavesTheCaretWhereTheMissingPartGoes() {
        check("see [docs](|)", "see |docs|", ::link)
        check("see [|]()", "see |", ::link)
    }

    @Test fun titleIsTheFirstLineWithoutItsMarker() {
        assertEquals("Fix the fan", title("# Fix the fan\n- order parts"))
        assertEquals("plain", title("plain"))
        assertTrue(isEmptyTask("# "))
        assertTrue(isEmptyTask("#\n\n"))
        assertFalse(isEmptyTask("# a"))
        // What Enter and the format bar leave without anything typed.
        assertTrue(isEmptyTask("# \n- "))
        assertTrue(isEmptyTask("# ****"))
        assertFalse(isEmptyTask("- a"))
        assertTrue(isEmptyTask("# \n+ \n> \n~~~\n~~~"))
        assertFalse(isEmptyTask("# `++`"))
        assertFalse(isEmptyTask("# `[]`"))
        assertTrue(isEmptyTask("# ``\n- []() ****"))
    }

    @Test fun stylesKeepEveryMarkerInTheText() {
        assertEquals(listOf(Span(0, 1, Style.MARKER), Span(2, 7, Style.HEADING)), styles("# Title"))
        assertEquals(
            listOf(
                Span(0, 1, Style.MARKER), Span(2, 4, Style.MARKER), Span(4, 5, Style.STRONG), Span(5, 7, Style.MARKER),
                Span(8, 9, Style.MARKER), Span(9, 10, Style.EMPHASIS), Span(10, 11, Style.MARKER),
                Span(12, 13, Style.MARKER), Span(13, 14, Style.CODE), Span(14, 15, Style.MARKER),
            ),
            styles("- **b** *i* `c`"),
        )
        assertEquals(
            listOf(Span(0, 1, Style.MARKER), Span(1, 2, Style.LINK), Span(2, 4, Style.MARKER), Span(4, 5, Style.ADDRESS), Span(5, 6, Style.MARKER)),
            styles("[a](b)"),
        )
        assertEquals(listOf(Span(0, 3, Style.CODE), Span(4, 9, Style.CODE), Span(10, 13, Style.CODE)), styles("```\n**x**\n```"))
        assertEquals(listOf(Span(0, 4, Style.CODE), Span(5, 8, Style.CODE), Span(9, 12, Style.CODE), Span(13, 17, Style.CODE)), styles("````\n```\n`a`\n````"))
    }
}
