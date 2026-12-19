package io.github.kvidzibo.pinote

import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.performTextInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.github.kvidzibo.pinote.store.TaskState
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeNotNull
import org.junit.Test
import org.junit.runner.RunWith

/** A paired PC with an isolated Kitty, Pi and local model; skipped for the normal emulator suite. */
@RunWith(AndroidJUnit4::class)
class LiveEndToEndTest : AppTest() {
    @Test fun launchAndReply() {
        val uri = InstrumentationRegistry.getArguments().getString("livePairing")
        assumeNotNull(uri)
        pair(uri!!)
        instrumentation.runOnMainSync { app.model.useTag("pinote", create = true) }
        screen.onNode(hasContentDescription("Task") and hasSetTextAction()).performTextInput("Fix reminder delays")
        tap("Start in Kitty", hasContentDescription("Start in Kitty"))
        app.externalMediaDirs
        shot("live-start")
        tap("Start in Kitty", hasText("Start in Kitty"))
        await("Output")
        screen.waitUntil("Pi replies", 30000) { shown(hasText("Should I change anything?", substring = true)) }
        assertEquals(TaskState.IN_PROGRESS, app.model.all.single().state)
        await("checked reminders in Reminder.kt")
        shot("live-output")
        tap("Task")
        await("Fix reminder delays")
        tap("Output")
        screen.onNode(hasSetTextAction()).performTextInput("Check again")
        tap("Send reply")
        await("is checking reminders…")
        await("Writing a reply…")
        screen.onNode(hasSetTextAction()).performTextInput("Keep the fallback")
        shot("live-working")
        tap("Send reply")
        await("Reply queued")
        tap("Stop Pi")
        await("Run interrupted.")
        await("received the follow-up")
        shot("live-reply")
        tap("Tasks")
        await("Live · Idle")
        shot("live-list")
        launch()
        tap("Tasks")
        tap("Fix reminder delays")
        await("received the follow-up")
        assertEquals("# Fix reminder delays", app.model.all.single().text)
        await("Live · Idle")
        val task = app.model.all.single()
        assertEquals(TaskState.IN_PROGRESS, task.state)
        screen.runOnIdle { app.reminders.schedule(task.id, System.currentTimeMillis() + 3600000) }
        screen.onNode(hasSetTextAction()).performTextInput("Finish on the PC")
        tap("Send reply")
        await("Session ended. Saved output is read-only.")
        await("received the follow-up")
        assertEquals(null, app.reminders.scheduled(task.id))
        launch()
        assertEquals(TaskState.DONE, app.model.all.single().state)
        tap("Tasks")
        tap("More")
        tap("Show completed")
        tap("Fix reminder delays")
        await("Session ended. Saved output is read-only.")
        await("received the follow-up")
    }
}
