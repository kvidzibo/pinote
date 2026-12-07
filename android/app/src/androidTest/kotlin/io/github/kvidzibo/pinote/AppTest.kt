package io.github.kvidzibo.pinote

import android.graphics.Bitmap
import android.os.Build
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import io.github.kvidzibo.pinote.link.KeystoreVault
import io.github.kvidzibo.pinote.link.LinkClient
import io.github.kvidzibo.pinote.ui.Model
import java.io.File
import org.junit.After
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Rule

/** The app on an emulator, started not paired with nothing saved. It uses the real Keystore. */
abstract class AppTest {
    @get:Rule val screen = createEmptyComposeRule()
    protected val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val app = instrumentation.targetContext.applicationContext as PinoteApp
    private val dir = File(app.cacheDir, "test-${System.nanoTime()}")
    private lateinit var activity: ActivityScenario<MainActivity>

    @Before fun start() {
        // The tests replace the pairing key: never on a phone, whatever it was started with.
        check(Build.HARDWARE == "ranchu") { "These tests run on an emulator only" }
        KeystoreVault.delete()
        check(dir.mkdirs())
        app.model = Model(dir, KeystoreVault, LinkClient(connectMs = 1000))
        activity = ActivityScenario.launch(MainActivity::class.java)
    }

    @After fun end() {
        activity.close()
        KeystoreVault.delete()
        dir.deleteRecursively()
    }

    /** Pairs as a scan does, without the camera. */
    protected fun pair(uri: String) {
        var answer: String? = "no answer"
        instrumentation.runOnMainSync { app.model.pair(uri) { answer = it } }
        screen.waitUntil(10_000) { answer != "no answer" }
        assertNull(answer)
    }

    protected fun await(text: String, substring: Boolean = true, seconds: Int = 10) =
        screen.waitUntil("\"$text\" is shown", seconds * 1000L) { screen.onAllNodes(hasText(text, substring)).fetchSemanticsNodes().isNotEmpty() }

    protected fun gone(text: String) = screen.waitUntil("\"$text\" is gone", 10_000) { screen.onAllNodes(hasText(text, true)).fetchSemanticsNodes().isEmpty() }

    protected fun tap(name: String) {
        screen.waitUntil("\"$name\" can be tapped", 10_000) { screen.onAllNodes(hasContentDescription(name) or hasText(name)).fetchSemanticsNodes().isNotEmpty() }
        screen.onNode(hasContentDescription(name) or hasText(name)).performClick()
    }

    /** Types into the note editor and keeps the note. */
    protected fun keep(text: String) {
        screen.onNode(hasSetTextAction()).performTextReplacement(text)
        tap("Keep the note")
        // In the list, not only still in the editor.
        screen.waitUntil("\"$text\" is kept", 10_000) { screen.onAllNodes(hasText(text) and !hasSetTextAction()).fetchSemanticsNodes().isNotEmpty() }
    }

    /** The whole screen, system bars included, into the directory the build copies to `build/outputs`. */
    protected fun shot(name: String) {
        val to = InstrumentationRegistry.getArguments().getString("additionalTestOutputDir") ?: return
        screen.waitForIdle()
        // The window has been drawn by the time its semantics are idle and one more frame has passed.
        Thread.sleep(500)
        File(to, "$name.png").outputStream().use { instrumentation.uiAutomation.takeScreenshot().compress(Bitmap.CompressFormat.PNG, 100, it) }
    }
}
