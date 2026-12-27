package io.github.kvidzibo.pinote

import android.graphics.Bitmap
import android.os.Build
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.performClick
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import io.github.kvidzibo.pinote.ui.Model
import java.io.File
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule

/** The app on an emulator, started with nothing saved. */
abstract class AppTest {
    @get:Rule val screen = createEmptyComposeRule()
    protected val instrumentation = InstrumentationRegistry.getInstrumentation()
    protected val app = instrumentation.targetContext.applicationContext as PinoteApp
    protected val dir = File(app.cacheDir, "test-${System.nanoTime()}")
    private lateinit var activity: ActivityScenario<MainActivity>

    @Before fun start() {
        // Gradle removes the app afterwards, with its tasks: never on a phone, whatever it was started with.
        check(Build.HARDWARE == "ranchu") { "These tests run on an emulator only" }
        check(dir.mkdirs())
        launch()
    }

    @After fun end() {
        activity.close()
        app.deleteSharedPreferences(dir.name)
        app.deleteSharedPreferences(dir.name + "-reminders")
        dir.deleteRecursively()
    }

    /** Starts the app as after its process has ended: only what was saved is there. */
    protected fun launch() {
        if (::activity.isInitialized) activity.close()
        app.reminders = Reminders(app, dir.name + "-reminders")
        app.model = Model(dir, app.getSharedPreferences(dir.name, android.content.Context.MODE_PRIVATE), cancelReminder = app.reminders::cancel)
        activity = ActivityScenario.launch(MainActivity::class.java)
    }

    protected fun back() {
        // The Back handlers of the screen just opened are set once it is composed.
        screen.waitForIdle()
        activity.onActivity { it.onBackPressedDispatcher.onBackPressed() }
    }

    protected fun awaitLeft() = screen.waitUntil("the app is left", 10_000) { activity.state != Lifecycle.State.RESUMED }

    /** Pairs as a scan does, without the camera. */
    protected fun pair(uri: String, error: String? = null) {
        var answer: String? = "no answer"
        instrumentation.runOnMainSync { app.model.pair(uri) { answer = it } }
        screen.waitUntil("paired", 10_000) { answer != "no answer" }
        assertEquals(error, answer)
    }

    protected fun shown(what: SemanticsMatcher) = screen.onAllNodes(what).fetchSemanticsNodes().isNotEmpty()

    protected fun await(text: String) = screen.waitUntil("\"$text\" is shown", 10_000) { shown(hasText(text, substring = true)) }

    protected fun gone(text: String) = screen.waitUntil("\"$text\" is gone", 10_000) { !shown(hasText(text, substring = true)) }

    protected fun tap(name: String, named: SemanticsMatcher = hasContentDescription(name) or hasText(name)) {
        screen.waitUntil("\"$name\" can be tapped", 10_000) { shown(named) }
        screen.onNode(named).performClick()
    }

    protected fun sendTo(name: String) {
        tap("Send to PC")
        tap(name, hasText(name, substring = true))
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
