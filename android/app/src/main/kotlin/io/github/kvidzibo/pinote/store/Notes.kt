package io.github.kvidzibo.pinote.store

import io.github.kvidzibo.pinote.link.boolean
import io.github.kvidzibo.pinote.link.long
import io.github.kvidzibo.pinote.link.normalise
import io.github.kvidzibo.pinote.link.string
import io.github.kvidzibo.pinote.link.TextProblem
import io.github.kvidzibo.pinote.link.textProblem
import java.io.File
import java.io.IOException
import java.util.UUID
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** One scan of a pairing code: the computer's name and the random number stored with that scan. */
data class PairingRef(val name: String, val number: Long)

enum class NoteState {
    /** Every request sent for this ID, if any, was refused outright. */
    TO_SEND,
    /** A request for this ID went out and its outcome is unknown. */
    SENT_NO_REPLY,
    /** May already be on the computer: the user looks there. */
    TO_CHECK,
}

/**
 * A note waiting on the phone. An ID never stands for two texts: once [requested], an edit gives the note a new ID.
 * [sentAt] and [sentTo] belong to the request whose outcome is unknown; [message] is the computer's last answer.
 */
data class Note(
    val id: String, val text: String, val tag: String?, val created: Long, val state: NoteState,
    val requested: Boolean = false, val sentAt: Long? = null, val sentTo: PairingRef? = null, val message: String? = null,
) {
    /**
     * The state under the current pairing. Without an answer, only the computer that received the note remembers its
     * ID, so after a new scan the note is to be checked. Read here each time rather than rewritten at the scan, so
     * that an interrupted scan cannot leave such a note ready to send.
     */
    fun stateUnder(current: PairingRef?): NoteState = if (state == NoteState.SENT_NO_REPLY && sentTo != current) NoteState.TO_CHECK else state
}

data class Draft(val text: String, val tag: String?)

/** The notes that wait on the phone, oldest first, and the text being typed. Every change is saved before it returns. */
class Notes(dir: File, private val now: () -> Long = System::currentTimeMillis, private val newId: () -> String = { UUID.randomUUID().toString() }) {
    private val file = File(dir, "notes.json")
    private val saved = file.readObject()
    private var notes: List<Note> = (saved?.get("notes") as? JsonArray)?.map { read(it as? JsonObject) } ?: emptyList()
    private var draft = (saved?.get("draft") as? JsonObject)?.let { Draft(it["text"].string() ?: "", it["tag"].string()) } ?: Draft("", null)
    private val sending = HashSet<String>()

    @Synchronized fun all(): List<Note> = notes

    /** A request for this note is under way: it offers no action until the request has ended. */
    @Synchronized fun isSending(id: String): Boolean = id in sending

    @Synchronized fun draft(): Draft = draft

    @Synchronized fun saveDraft(draft: Draft) = save(notes, draft)

    /**
     * Keeps the text as a new note and empties the draft, or says why the computer would refuse it. Both in one write:
     * an interruption never leaves the note kept and its text still waiting to be kept.
     */
    @Synchronized fun keep(text: String, tag: String?): TextProblem? {
        val kept = normalise(text)
        textProblem(kept)?.let { return it }
        save(notes + Note(newId(), kept, tag, now(), NoteState.TO_SEND), Draft("", null))
        return null
    }

    /** Changes a note that is to send. False if the note cannot be edited now or the computer would refuse the text. */
    @Synchronized fun edit(id: String, text: String, tag: String?, current: PairingRef?): Boolean {
        val note = idle(id)?.takeIf { it.stateUnder(current) == NoteState.TO_SEND } ?: return false
        val kept = normalise(text)
        if (textProblem(kept) != null) return false
        // A refused request could still be accepted if replayed, so the old ID keeps standing for the old text.
        replace(id, note.copy(id = if (note.requested) newId() else id, text = kept, tag = tag, requested = false, message = null))
        return true
    }

    /** "It is there": drops a note that was sent without an answer or is to be checked. */
    @Synchronized fun isThere(id: String, current: PairingRef?): Boolean {
        if (idle(id)?.stateUnder(current) in setOf(null, NoteState.TO_SEND)) return false
        replace(id, null)
        return true
    }

    /** "It is not there": makes such a note a new one, to send and editable again. */
    @Synchronized fun isNotThere(id: String, current: PairingRef?): Boolean {
        val note = idle(id)?.takeIf { it.stateUnder(current) != NoteState.TO_SEND } ?: return false
        replace(id, Note(newId(), note.text, note.tag, note.created, NoteState.TO_SEND))
        return true
    }

    /**
     * Marks the note "sent, no reply" before its request leaves, so that this also holds if the app is killed
     * mid-request. False if the note is not to be sent, or is no longer as [note] shows it: what was edited or
     * resolved after a run began is not sent by that run.
     */
    @Synchronized fun beginSend(note: Note, to: PairingRef): Boolean {
        if (idle(note.id) != note || note.stateUnder(to) == NoteState.TO_CHECK) return false
        replace(note.id, note.copy(state = NoteState.SENT_NO_REPLY, requested = true, sentAt = now(), sentTo = to, message = null))
        sending += note.id
        return true
    }

    /** The computer has the note. */
    @Synchronized fun sent(id: String) = end(id) { null }

    /** The computer could not confirm the outcome. */
    @Synchronized fun uncertain(id: String, message: String) = end(id) { it.copy(state = NoteState.TO_CHECK, message = message) }

    /**
     * Refused outright: the note is as it was before this request. A note that was to send is so again, since every
     * request for its ID was answered and none added it. One that was already sent without an answer stays so: the
     * refusal says nothing about the earlier request.
     */
    @Synchronized fun refused(before: Note, message: String) = end(before.id) { before.copy(requested = true, message = message) }

    /** No connection was made: nothing left the phone. */
    @Synchronized fun notConnected(before: Note) = end(before.id) { before }

    /** The request left and no valid reply came: the note stays "sent, no reply". */
    @Synchronized fun unanswered(id: String) = end(id) { it }

    private fun idle(id: String): Note? = notes.firstOrNull { it.id == id }?.takeIf { id !in sending }

    private fun end(id: String, then: (Note) -> Note?) {
        sending -= id
        notes.firstOrNull { it.id == id }?.let { replace(id, then(it)) }
    }

    private fun replace(id: String, with: Note?) = save(notes.mapNotNull { if (it.id == id) with else it })

    private fun save(next: List<Note>, nextDraft: Draft = draft) {
        if (next == notes && nextDraft == draft) return
        file.replaceWith(buildJsonObject {
            put("draft", buildJsonObject { put("text", nextDraft.text); put("tag", nextDraft.tag) })
            put("notes", JsonArray(next.map(::write)))
        })
        notes = next
        draft = nextDraft
    }

    private fun write(note: Note) = buildJsonObject {
        put("id", note.id); put("text", note.text); put("tag", note.tag); put("created", note.created)
        put("state", note.state.name); put("requested", note.requested); put("sentAt", note.sentAt)
        put("sentToName", note.sentTo?.name); put("sentToNumber", note.sentTo?.number); put("message", note.message)
    }

    private fun read(note: JsonObject?): Note {
        fun bad(): Nothing = throw IOException("${file.name} is not readable")
        note ?: bad()
        val name = note["sentToName"].string()
        val number = note["sentToNumber"].long()
        return Note(
            id = note["id"].string() ?: bad(), text = note["text"].string() ?: bad(), tag = note["tag"].string(),
            created = note["created"].long() ?: bad(),
            state = NoteState.entries.firstOrNull { it.name == note["state"].string() } ?: bad(),
            requested = note["requested"].boolean() ?: bad(), sentAt = note["sentAt"].long(),
            sentTo = if (name != null && number != null) PairingRef(name, number) else null, message = note["message"].string(),
        )
    }
}
