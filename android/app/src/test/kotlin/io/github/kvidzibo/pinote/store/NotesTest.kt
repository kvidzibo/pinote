package io.github.kvidzibo.pinote.store

import io.github.kvidzibo.pinote.link.TextProblem
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class NotesTest {
    @get:Rule val folder = TemporaryFolder()
    private var clock = 100L
    private var ids = 0
    private val desk = PairingRef("desk", 1)
    private val rescanned = PairingRef("desk", 2)

    /** Begins a request for the note as it is now and returns it, or nothing if it is not to be sent. */
    private fun Notes.beginSend(id: String, to: PairingRef): Note? = all().first { it.id == id }.takeIf { beginSend(it, to) }

    /** As after the app was closed or killed: only what is on disk. */
    private fun open() = Notes(folder.root, { clock++ }, { "id-${++ids}" })

    @Test fun keepsNormalisedTextAndTheDraft() {
        val notes = open()
        notes.saveDraft(Draft("half a tho", "Work"))
        assertEquals(Draft("half a tho", "Work"), open().draft())
        assertEquals(TextProblem.EMPTY, notes.keep(" \r\n ", null))
        assertEquals(TextProblem.CONTROL, notes.keep("a\u0000", null))
        assertEquals(Draft("half a tho", "Work"), notes.draft())
        assertNull(notes.keep("  milk\r\neggs \n", "Work"))
        assertNull(notes.keep("second", null))
        assertEquals(listOf(Note("id-1", "milk\neggs", "Work", 100, NoteState.TO_SEND), Note("id-2", "second", null, 101, NoteState.TO_SEND)), open().all())
        assertEquals(Draft("", null), open().draft())
    }

    @Test fun aNoteKilledMidRequestIsSentWithoutReply() {
        val notes = open().apply { keep("a", null) }
        val before = notes.beginSend("id-1", desk)!!
        assertEquals(NoteState.TO_SEND, before.state)
        // While the request is under way the note offers nothing.
        assertTrue(notes.isSending("id-1"))
        assertFalse(notes.edit("id-1", "b", null, desk) || notes.isThere("id-1", desk) || notes.isNotThere("id-1", desk))
        assertNull(notes.beginSend("id-1", desk))
        val reopened = open()
        assertEquals(listOf(Note("id-1", "a", null, 100, NoteState.SENT_NO_REPLY, requested = true, sentAt = 101, sentTo = desk)), reopened.all())
        assertFalse(reopened.isSending("id-1"))
        // Frozen: text, tag and ID. It is sent again unchanged.
        assertFalse(reopened.edit("id-1", "b", null, desk))
        assertEquals("id-1", reopened.beginSend("id-1", desk)!!.id)
    }

    @Test fun aRefusalReturnsTheNoteToItsStateBefore() {
        val notes = open().apply { keep("a", "Gone") }
        notes.refused(notes.beginSend("id-1", desk)!!, "Unknown tag.")
        val refused = Note("id-1", "a", "Gone", 100, NoteState.TO_SEND, requested = true, message = "Unknown tag.")
        assertEquals(listOf(refused), open().all())
        assertFalse(notes.isSending("id-1"))
        // No connection: nothing left the phone, and the computer's last message stays.
        notes.notConnected(notes.beginSend("id-1", desk)!!)
        assertEquals(listOf(refused), open().all())

        // Sent without a reply, then refused on the retry: the refusal says nothing about the first request.
        notes.unanswered(notes.beginSend("id-1", desk)!!.id)
        val unanswered = notes.all().single()
        assertEquals(NoteState.SENT_NO_REPLY, unanswered.state)
        notes.refused(notes.beginSend("id-1", desk)!!, "Pinote is busy; try again shortly.")
        assertEquals(listOf(unanswered.copy(message = "Pinote is busy; try again shortly.")), open().all())
        notes.notConnected(notes.beginSend("id-1", desk)!!)
        assertEquals(listOf(unanswered.copy(message = "Pinote is busy; try again shortly.")), open().all())
    }

    @Test fun anEditAfterARefusalTakesANewId() {
        val notes = open().apply { keep("a", "Gone") }
        // Never requested: the ID stays.
        assertTrue(notes.edit("id-1", " b ", "Gone", desk))
        assertEquals(Note("id-1", "b", "Gone", 100, NoteState.TO_SEND), notes.all().single())
        notes.refused(notes.beginSend("id-1", desk)!!, "Unknown tag.")
        assertFalse(notes.edit("id-1", "  ", null, desk))
        assertTrue(notes.edit("id-1", "b", null, desk))
        assertEquals(listOf(Note("id-2", "b", null, 100, NoteState.TO_SEND)), open().all())
        assertFalse(notes.edit("id-1", "c", null, desk))
        // A run that began before an edit does not send the note it no longer knows.
        val seen = notes.all().single()
        assertTrue(notes.edit("id-2", "c", null, desk))
        assertFalse(notes.beginSend(seen, desk))
        assertEquals(listOf(Note("id-2", "c", null, 100, NoteState.TO_SEND)), open().all())
    }

    @Test fun uncertainAndSentNotes() {
        val notes = open().apply { keep("a", null); keep("b", null) }
        notes.beginSend("id-1", desk)
        notes.sent("id-1")
        notes.beginSend("id-2", desk)
        notes.uncertain("id-2", "Pinote could not confirm that the note was saved.")
        val check = Note("id-2", "b", null, 101, NoteState.TO_CHECK, requested = true, sentAt = 103, sentTo = desk, message = "Pinote could not confirm that the note was saved.")
        assertEquals(listOf(check), open().all())
        // Never sent again, and not editable; the two actions resolve it.
        assertNull(notes.beginSend("id-2", desk))
        assertFalse(notes.edit("id-2", "c", null, desk))
        assertTrue(notes.isNotThere("id-2", desk))
        assertEquals(listOf(Note("id-3", "b", null, 101, NoteState.TO_SEND)), open().all())
        assertFalse(notes.isThere("id-3", desk) || notes.isNotThere("id-3", desk))
    }

    @Test fun aNewPairingTurnsSentWithoutReplyIntoToCheck() {
        val notes = open().apply { keep("a", null); keep("b", null) }
        notes.unanswered(notes.beginSend("id-1", desk)!!.id)
        val note = notes.all().first()
        assertEquals(NoteState.SENT_NO_REPLY, note.stateUnder(desk))
        // Scanned again, or unpaired: only the computer that got the note remembers its ID.
        assertEquals(NoteState.TO_CHECK, note.stateUnder(rescanned))
        assertEquals(NoteState.TO_CHECK, note.stateUnder(null))
        assertNull(notes.beginSend("id-1", rescanned))
        assertEquals(NoteState.TO_SEND, notes.all().last().stateUnder(rescanned))
        // The file was not rewritten for that: the state is read from the note.
        assertEquals(NoteState.SENT_NO_REPLY, open().all().first().state)
        assertTrue(notes.isThere("id-1", rescanned))
        assertEquals(listOf("id-2"), open().all().map { it.id })
    }

    @Test fun bothActionsAreOfferedForSentWithoutReply() {
        val notes = open().apply { keep("a", null) }
        notes.unanswered(notes.beginSend("id-1", desk)!!.id)
        assertTrue(notes.isNotThere("id-1", desk))
        assertEquals(listOf(Note("id-2", "a", null, 100, NoteState.TO_SEND)), notes.all())
    }
}
