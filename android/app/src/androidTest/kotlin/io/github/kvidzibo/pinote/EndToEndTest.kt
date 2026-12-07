package io.github.kvidzibo.pinote

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assume.assumeNotNull
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The app against the real Pinote window. Run by `electron/tests/android-e2e.mjs`, which passes the pairing code of
 * a link it switched on and checks the computer's side; skipped without it.
 */
@RunWith(AndroidJUnit4::class)
class EndToEndTest : AppTest() {
    @Test fun pairsSendsANoteAndReadsTheTasks() {
        val arguments = InstrumentationRegistry.getArguments()
        val code = arguments.getString("pairing")
        assumeNotNull(code)
        val note = arguments.getString("note")!!
        pair(code!!)
        keep(note)
        tap("Send all")
        await("1 sent", seconds = 60)
        await("No notes waiting")
        // The refresh after the run already brought the list; one by hand is the user's own way to it.
        tap("Tasks")
        await(note)
        await(arguments.getString("task")!!)
        tap("Refresh")
        await("As of")
    }
}
