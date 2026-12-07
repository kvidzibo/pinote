package io.github.kvidzibo.pinote

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.github.kvidzibo.pinote.ui.decodeQr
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
        val rows = arguments.getString("qr")?.split(',')
        assumeNotNull(rows)
        val note = arguments.getString("note")!!
        // The code the window draws, read by the scanner's decoder from a picture of it: 8 pixels a module, 4 modules of margin.
        val size = (rows!!.size + 8) * 8
        val picture = ByteArray(size * size) { if (rows.getOrNull(it / size / 8 - 4)?.getOrNull(it % size / 8 - 4) == '1') 0 else -1 }
        val code = decodeQr(picture, size, size)!!
        // Only the address differs: an emulator reaches its host at this one.
        pair(code.replace(Regex("&h=[^&]*"), "&h=10.0.2.2"))
        // The list asked for by hand, before anything else has fetched it.
        tap("Tasks")
        tap("Refresh")
        await(arguments.getString("task")!!)
        tap("Notes")
        keep(note)
        tap("Send all")
        await("1 sent", seconds = 60)
        await("No notes waiting")
        // The list fetched after the run holds the note.
        tap("Tasks")
        await(note)
    }
}
