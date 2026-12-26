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
import io.github.kvidzibo.pinote.editor.Edit
import io.github.kvidzibo.pinote.store.digest
import io.github.kvidzibo.pinote.store.imageHashes
import android.graphics.Bitmap
import java.io.ByteArrayOutputStream
import org.junit.Assume.assumeNotNull
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The app against the real Pinote window. Run by `electron/tests/android-e2e.mjs`, which passes the pairing code of
 * a link it switched on and checks the computer's side; skipped without it.
 */
@RunWith(AndroidJUnit4::class)
class EndToEndTest : AppTest() {
    @Test fun pairsAndTransfersBothWays() {
        val arguments = InstrumentationRegistry.getArguments()
        val rows = arguments.getString("qr")?.split(',')
        assumeNotNull(rows)
        val note = arguments.getString("note")!!
        val task = arguments.getString("task")!!
        // The code's modules as the window computes them, read by the scanner's decoder from a picture of them: 8 pixels a module, 4 modules of margin.
        val size = (rows!!.size + 8) * 8
        val picture = ByteArray(size * size) { if (rows.getOrNull(it / size / 8 - 4)?.getOrNull(it % size / 8 - 4) == '1') 0 else -1 }
        // Only the address differs: an emulator reaches its host at this one.
        pair(decodeQr(picture, size, size)!!.replace(Regex("&h=[^&]*"), "&h=10.0.2.2"))
        // The ordinary link shares prompt names even without Live tasks.
        val editor = screen.onNode(hasContentDescription("Task") and hasSetTextAction())
        editor.performTextInput("Local draft")
        editor.performTextInput("\n")
        tap("Slash command")
        tap("/review")
        editor.performTextInput("\n")
        await("Task added")
        check(app.model.all.any { it.text == "# Local draft\n/review" })
        // A task under a tag the computer does not have.
        tap("Tag")
        check("PC tag" !in app.model.tags())
        tap("New tag…")
        await("PC tag")
        screen.onNode(hasSetTextAction() and !hasContentDescription("Task")).performTextInput("Phone tag")
        tap("Use")
        editor.performTextInput(note)
        val out = ByteArrayOutputStream()
        // Larger than the 2 MiB cursor window: send the saved photo, not just a pending byte array.
        val random = kotlin.random.Random(775)
        val pixels = IntArray(900 * 900) { random.nextInt() or 0xff000000.toInt() }
        Bitmap.createBitmap(pixels, 900, 900, Bitmap.Config.ARGB_8888).compress(Bitmap.CompressFormat.WEBP_LOSSLESS, 100, out)
        val bytes = out.toByteArray()
        check(bytes.size > 2 * 1024 * 1024)
        instrumentation.runOnMainSync {
            app.model.format { Edit(it.text + "\n", it.text.length + 1) }
            app.model.attach(app.model.id, bytes, bytes.digest())
            app.model.leave()
        }
        tap("Tasks")
        await(task)
        val hash = imageHashes(app.model.all.single { it.text.startsWith(task) }.text).single()
        check(app.model.images.getValue(hash).read().digest() == hash)
        tap("Select tasks")
        tap(note)
        sendTo("10.0.2.2")
        await("Sent 1 to")
        tap("Done")
        await("1 of 3")
        app.externalMediaDirs
        shot("transfer-report")
        tap("Cancel selection")
        // Completing an independent copy must not change the original.
        screen.onNodeWithText(task).performTouchInput { longClick() }
        tap("Complete")
        gone(task)
    }
}
