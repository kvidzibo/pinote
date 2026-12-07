package io.github.kvidzibo.pinote.ui

import io.github.kvidzibo.pinote.link.BadPairingCode.Why
import io.github.kvidzibo.pinote.link.TextProblem
import io.github.kvidzibo.pinote.store.Problem
import io.github.kvidzibo.pinote.store.Run

const val NOT_PAIRED = "This phone is not paired with a computer. Scan the code in Settings → Phone on the computer."
const val MAY_BE_ADDED = "The note may have been added; it stays marked Sent, no reply."
const val NO_ANSWER_BEFORE_PAIRING = "No answer came before this phone was paired again"

/**
 * What happened and the remedies, the usual one first. The phone cannot ask the computer why it does not answer, and
 * one signal has several causes, so no cause is named as fact.
 */
fun Problem.text(name: String): String {
    val computer = name.ifEmpty { "the computer" }
    return when (this) {
        Problem.NotPaired -> NOT_PAIRED
        Problem.Refused ->
            "The connection to $computer was refused. The phone link is off when Pinote starts and after 10 minutes without use: " +
                "on the computer open Settings → Phone and switch it on, then try again. " +
                "If a new pairing code was created there or the computer's address changed, scan the code again."
        Problem.Unreachable ->
            "Could not reach $computer. Check that the phone is on the same Wi-Fi as the computer and that the link is on in Settings → Phone. " +
                "If the computer's address changed, scan the code again."
        Problem.NoUsableAnswer ->
            "${computer.replaceFirstChar(Char::uppercase)} gave no usable answer. Switch the link off and on in Settings → Phone and try again. " +
                "If this repeats, scan the code again."
        Problem.TooLarge -> "The task list is too large for this phone."
        is Problem.Said -> message.ifEmpty { "${computer.replaceFirstChar(Char::uppercase)} refused the request without saying why." }
    }
}

/** The counts of a "Send all", what ended it early and why the refresh after it failed. */
fun Run.text(name: String): String {
    val counts = listOf(sent to "sent", refused to "refused", toCheck to "to check", notSent to "not sent")
        .filter { it.first > 0 }.joinToString(" · ") { "${it.first} ${it.second}" }
    val lines = mutableListOf(counts.ifEmpty { "Nothing to send." })
    stoppedBy?.let { lines += it.text(name) + if (it == Problem.NoUsableAnswer) " $MAY_BE_ADDED" else "" }
    list?.let { lines += "The task list was not refreshed. " + it.text(name) }
    return lines.joinToString("\n")
}

fun Why.text(): String = when (this) {
    Why.NOT_A_CODE -> "This is not a Pinote pairing code. Scan the code in Settings → Phone on the computer."
    Why.VERSION -> "This code is for another version: update Pinote on the phone or the computer."
    Why.HOSTS -> "The code holds no usable address of the computer. Create a new pairing code and scan it."
    Why.PORT -> "The code holds no usable port. Create a new pairing code and scan it."
    Why.KEY -> "The code holds no usable key. Create a new pairing code and scan it."
}

fun TextProblem.text(): String = when (this) {
    TextProblem.EMPTY -> "The note is empty."
    TextProblem.TOO_LONG -> "The note is too long: the computer takes at most 32768 characters."
    TextProblem.CONTROL -> "The note holds a character the computer does not accept."
}
