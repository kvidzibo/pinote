package io.github.kvidzibo.pinote

import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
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
    @Test fun pairsAndSyncsBothWays() {
        val arguments = InstrumentationRegistry.getArguments()
        val rows = arguments.getString("qr")?.split(',')
        assumeNotNull(rows)
        val note = arguments.getString("note")!!
        val task = arguments.getString("task")!!
        // The code the window draws, read by the scanner's decoder from a picture of it: 8 pixels a module, 4 modules of margin.
        val size = (rows!!.size + 8) * 8
        val picture = ByteArray(size * size) { if (rows.getOrNull(it / size / 8 - 4)?.getOrNull(it % size / 8 - 4) == '1') 0 else -1 }
        // Only the address differs: an emulator reaches its host at this one.
        pair(decodeQr(picture, size, size)!!.replace(Regex("&h=[^&]*"), "&h=10.0.2.2"))
        // A task under a tag the computer does not have.
        tap("Tag")
        tap("New tag…")
        screen.onNode(hasSetTextAction() and !hasContentDescription("Task")).performTextInput("Phone tag")
        tap("Use")
        screen.onNode(hasContentDescription("Task") and hasSetTextAction()).performTextInput(note)
        tap("Tasks")
        sync()
        await("1 sent, 1 received.")
        // The app's own media directory, where the script finds the picture, exists once asked for.
        app.externalMediaDirs
        shot("sync-report")
        tap("OK")
        await(task)
        // Completed here, it is completed there.
        screen.onNodeWithText(task).performTouchInput { longClick() }
        tap("Complete")
        gone(task)
        sync()
        await(": 1 sent.")
        tap("OK")
    }

    private fun sync() {
        tap("More")
        tap("Sync with computer")
    }
}
