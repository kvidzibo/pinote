package io.github.kvidzibo.pinote.store

import io.github.kvidzibo.pinote.link.ADD_REPLY_MS
import io.github.kvidzibo.pinote.link.LIST_REPLY_MS
import io.github.kvidzibo.pinote.link.LinkClient
import io.github.kvidzibo.pinote.link.Outcome
import io.github.kvidzibo.pinote.link.Reply
import io.github.kvidzibo.pinote.link.addRequest
import io.github.kvidzibo.pinote.link.listRequest
import io.github.kvidzibo.pinote.link.lists
import javax.crypto.SecretKey

/** Why a request brought no result. */
sealed interface Problem {
    /** No pairing, or its key is gone. */
    data object NotPaired : Problem
    /** Every address refused the connection. */
    data object Refused : Problem
    /** No address answered in time, or there is no route. */
    data object Unreachable : Problem
    /** Connected, but no valid reply: for a note, it may have been added. */
    data object NoUsableAnswer : Problem
    /** The task list does not fit in this phone's memory. */
    data object TooLarge : Problem
    /** The computer's own message. */
    data class Said(val message: String) : Problem
}

/**
 * What a "Send all" did. [notSent] counts the notes it did not get to, the one it stopped at included. [stoppedBy]
 * is what ended it early, if not the user; [list] is why the refresh after it failed, if it ran and failed.
 */
data class Run(val sent: Int = 0, val refused: Int = 0, val toCheck: Int = 0, val notSent: Int = 0, val stoppedBy: Problem? = null, val list: Problem? = null)

/** The two things the phone asks of the computer. Both block until answered; nothing retries by itself. */
class Sync(
    private val notes: Notes, private val pairings: Pairings, private val client: LinkClient = LinkClient(),
    private val now: () -> Long = System::currentTimeMillis,
) {
    private val runs = Any()

    /**
     * Sends the notes one at a time, oldest first, then refreshes the lists unless it ended early. [stop] is asked
     * before each note: the request in progress is never cancelled. A run started during another waits for it, so
     * that two requests are never on their way at once.
     */
    fun sendAll(stop: () -> Boolean): Run = synchronized(runs) { run(stop) }

    private fun run(stop: () -> Boolean): Run {
        val current = pairings.current()
        val queue = notes.all().filter { it.stateUnder(current?.first?.ref) != NoteState.TO_CHECK }
        val (pairing, key) = current ?: return Run(notSent = queue.size, stoppedBy = Problem.NotPaired)
        var run = Run()
        var hosts = pairing.order()
        for ((index, before) in queue.withIndex()) {
            val id = before.id
            if (stop() || pairings.current()?.first?.number != pairing.number) return run.copy(notSent = run.notSent + queue.size - index)
            // Edited or resolved since the run began: not this run's note any more.
            if (!notes.beginSend(before, pairing.ref)) {
                run = run.copy(notSent = run.notSent + 1)
                continue
            }
            try {
                when (val outcome = client.send(hosts, pairing.port, key, addRequest(now(), before.id, before.text, before.tag), ADD_REPLY_MS)) {
                    is Outcome.Answered -> {
                        run = when (val reply = outcome.reply) {
                            is Reply.Ok -> run.copy(sent = run.sent + 1).also { notes.sent(id) }
                            is Reply.Failed ->
                                if (reply.uncertain) run.copy(toCheck = run.toCheck + 1).also { notes.uncertain(id, reply.error) }
                                else run.copy(refused = run.refused + 1).also { notes.refused(before, reply.error) }
                        }
                        hosts = pairing.copy(lastHost = outcome.host).order()
                        pairings.worked(pairing.number, outcome.host)
                    }
                    Outcome.NoKey -> {
                        notes.notConnected(before)
                        return run.copy(notSent = run.notSent + queue.size - index, stoppedBy = Problem.NotPaired)
                    }
                    // The next note would fail the same way.
                    Outcome.Refused, Outcome.Unreachable -> {
                        notes.notConnected(before)
                        return run.copy(notSent = run.notSent + queue.size - index, stoppedBy = if (outcome == Outcome.Refused) Problem.Refused else Problem.Unreachable)
                    }
                    Outcome.NoUsableAnswer, Outcome.TooLarge -> {
                        notes.unanswered(id)
                        return run.copy(notSent = run.notSent + queue.size - index, stoppedBy = Problem.NoUsableAnswer)
                    }
                }
            } finally {
                // Whatever was thrown, the note is not left "Sending": without an outcome it stays "sent, no reply".
                if (notes.isSending(id)) notes.unanswered(id)
            }
        }
        return if (stop() || pairings.current()?.first?.number != pairing.number) run else run.copy(list = refresh(pairing, key, hosts))
    }

    /**
     * Fetches the open tasks and the tags into the cache. A failure changes nothing that is kept. It waits for a run
     * and for another refresh, so that an older list never replaces a newer one.
     */
    fun refresh(): Problem? = synchronized(runs) {
        val (pairing, key) = pairings.current() ?: return Problem.NotPaired
        refresh(pairing, key, pairing.order())
    }

    private fun refresh(pairing: Pairing, key: SecretKey, hosts: List<String>): Problem? =
        when (val outcome = client.send(hosts, pairing.port, key, listRequest(now()), LIST_REPLY_MS)) {
            is Outcome.Answered -> {
                pairings.worked(pairing.number, outcome.host)
                when (val reply = outcome.reply) {
                    is Reply.Failed -> Problem.Said(reply.error)
                    is Reply.Ok -> try {
                        val lists = reply.lists()
                        if (lists == null) Problem.NoUsableAnswer else null.also { pairings.cache(pairing.number, Cached(now(), lists)) }
                    } catch (_: OutOfMemoryError) {
                        Problem.TooLarge
                    }
                }
            }
            Outcome.NoKey -> Problem.NotPaired
            Outcome.Refused -> Problem.Refused
            Outcome.Unreachable -> Problem.Unreachable
            Outcome.NoUsableAnswer -> Problem.NoUsableAnswer
            Outcome.TooLarge -> Problem.TooLarge
        }
}
