package io.github.kvidzibo.pinote

import android.Manifest
import android.app.ActivityManager
import android.database.DatabaseUtils
import android.view.KeyEvent
import android.database.sqlite.SQLiteDatabase
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextInputSelection
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.test.performTouchInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import java.io.File
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ScreensTest : AppTest() {
    private val editor get() = screen.onNode(hasContentDescription("Task") and hasSetTextAction())

    private fun type(text: String) = editor.performTextInput(text)

    private fun written(text: String) = assertEquals(text, editor.fetchSemanticsNode().config[SemanticsProperties.EditableText].text)

    @Test fun startsWithAHashAndSavesWhatIsTypedWithoutBeingAsked() {
        written("# ")
        screen.onNodeWithContentDescription("Next task").assertIsNotEnabled()
        shot("editor-new")
        type("Fix the extractor")
        type("\n")
        type("order parts:")
        type("\n")
        type("100 mm duct")
        written("# Fix the extractor\n- order parts:\n  - 100 mm duct")
        screen.onNodeWithContentDescription("Next task").assertIsEnabled()
        shot("editor-writing")
        // Saved by typing alone, before anything closes.
        screen.waitUntil("the task is in the database", 5_000) {
            SQLiteDatabase.openDatabase(File(dir, "tasks.db").path, null, SQLiteDatabase.OPEN_READONLY).use {
                DatabaseUtils.longForQuery(it, "SELECT COUNT(*) FROM tasks WHERE text LIKE '%100 mm duct%'", null) > 0
            }
        }
        launch()
        written("# ")
        tap("Tasks")
        await("Fix the extractor")
        tap("Fix the extractor")
        written("# Fix the extractor\n- order parts:\n  - 100 mm duct")
    }

    @Test fun enterAndPasteInsideTheTextFollowTheCaret() {
        type("T")
        type("\n")
        type("one")
        type("\n")
        type("two")
        written("# T\n- one\n- two")
        editor.performTextInputSelection(TextRange(9))
        type("\n")
        written("# T\n- one\n- \n- two")
        // Pasted over a selection, a line stays as pasted.
        editor.performTextInputSelection(TextRange(2, 3))
        type("New\n")
        written("# New\n\n- one\n- \n- two")
    }

    @Test fun plusSavesAndClearsAndTheTagIsRemembered() {
        tap("Tag")
        tap("New tag…")
        screen.onNode(hasSetTextAction() and !hasContentDescription("Task")).performTextInput("Home")
        tap("Use")
        await("Home")
        type("First")
        tap("Next task")
        written("# ")
        type("Second")
        tap("Indent")
        tap("Bold")
        written("# Second****")
        tap("Undo")
        written("# Second")
        tap("Tasks")
        await("First")
        await("Second")
        screen.onNodeWithText("2").assertExists()
        shot("tasks")
        // Editing a task changes that task.
        tap("First")
        type(" thing")
        tap("Tasks")
        await("First thing")
        // Plus keeps the tag of the task it leaves, and so does the next launch.
        tap("First thing")
        tap("Tag")
        tap("New tag…")
        screen.onNode(hasSetTextAction() and !hasContentDescription("Task")).performTextInput("Work")
        tap("Use")
        tap("Tasks")
        tap("Second")
        screen.onNode(hasContentDescription("Tag") and hasText("Home")).assertExists()
        launch()
        screen.onNode(hasContentDescription("Tag") and hasText("Home")).assertExists()
        tap("Tasks")
        tap("First thing")
        tap("Next task")
        screen.onNode(hasContentDescription("Tag") and hasText("Work")).assertExists()
    }

    @Test fun tasksAreStartedCompletedFilteredAndDeleted() {
        type("Alpha")
        tap("Next task")
        type("Beta")
        tap("Tasks")
        await("Alpha")
        screen.onNodeWithText("Alpha").performTouchInput { longClick() }
        tap("Start")
        await("IN PROGRESS")
        screen.onNodeWithText("Beta").performTouchInput { longClick() }
        tap("Complete")
        gone("Beta")
        tap("More")
        tap("Show completed")
        await("Beta")
        screen.onNodeWithText("Beta").performTouchInput { longClick() }
        tap("Delete")
        tap("Delete")
        gone("Beta")
        tap("Search")
        screen.onNode(hasContentDescription("Search") and hasSetTextAction()).performTextInput("zzz")
        await("No tasks to show.")
    }

    @Test fun aPairedPhoneSyncsAndSaysWhyNot() {
        type("Mine")
        tap("Tasks")
        tap("More")
        instrumentation.uiAutomation.grantRuntimePermission(app.packageName, Manifest.permission.CAMERA)
        tap("Pair with computer")
        await("camera")
        shot("scanner")
        tap("Close")
        val computer = FakeComputer()
        try {
            pair("pinote://pair?v=2&h=127.0.0.1&p=${computer.port}&k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8&n=desk")
            // Waiting for an answer can be cancelled.
            computer.transport = { _, _ -> Thread.sleep(30_000) }
            assertTrue(shown(hasContentDescription("Sync with desk: 1 change not sent")))
            shot("tasks-paired")
            sync()
            await("Syncing with desk")
            await("Sending 1 change…")
            screen.waitUntil("the request arrived", 10_000) { computer.requests.isNotEmpty() }
            shot("syncing")
            // Only Cancel stops waiting: Back leaves the sheet.
            instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
            Thread.sleep(500)
            await("Syncing with desk")
            tap("Cancel")
            gone("Syncing with desk")
            computer.transport = { socket, reply -> computer.respond(socket, "200 OK", reply) }
            computer.answer = { request ->
                if (request["link"].toString() == "null") """{"ok":true,"reset":true,"link":"l1"}"""
                else {
                    val mine = (request["tasks"] as JsonArray).single().jsonObject["id"]
                    """{"ok":true,"seq":1,"ids":[[$mine,9]],"tasks":[{"pc":5,"text":"# From the desk","tag":"Desk","state":"open"},""" +
                        """{"pc":9,"text":"# Mine, edited on the desk","tag":"Desk","state":"open"}],"tags":["Desk"],"refused":[]}"""
                }
            }
            sync()
            await("Synced with desk")
            counted("Sent", 1)
            counted("Received", 2)
            shot("report")
            tap("Done")
            screen.waitUntil("nothing is left to send", 10_000) { shown(hasContentDescription("Sync with desk")) }
            await("From the desk")
            assertTrue(shown(hasText("From the desk") and hasStateDescription("Changed by the last sync")))
            // The task left in the editor shows what the computer made of it.
            back()
            written("# Mine, edited on the desk")
            screen.onNode(hasContentDescription("Tag") and hasText("Desk")).assertExists()
            tap("Tasks")
            // What one answer took stays taken when the next request of the same sync fails.
            computer.answer = { request ->
                if (request["last"].toString() == "1") """{"ok":true,"seq":2,"ids":[],"tasks":[{"pc":6,"text":"# Part one","tag":null,"state":"open"}],"tags":[],"refused":[],"more":true}"""
                else """{"ok":false,"error":"Busy."}"""
            }
            sync()
            await("Synced in part with desk")
            await("Busy.")
            counted("Received", 1)
            tap("Close")
            await("Part one")
        } finally {
            computer.close()
        }
        // The link is off now.
        sync()
        await("Desk refused the connection")
        shot("sync-failed")
        tap("Pair again")
        await("Pair with a computer")
        tap("Close")
        await("Mine")
    }

    @Test fun aFailedSaveIsShownUntilOneSucceeds() {
        val computer = FakeComputer()
        computer.answer = { request ->
            if (request["link"].toString() == "null") """{"ok":true,"reset":true,"link":"l1"}"""
            else """{"ok":true,"seq":1,"ids":[],"tasks":[],"tags":[],"refused":[]}"""
        }
        pair("pinote://pair?v=2&h=127.0.0.1&p=${computer.port}&k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8&n=desk")
        type("Kept")
        Thread.sleep(1500)
        screen.onNodeWithText("Not saved").assertDoesNotExist()
        // Another writer holds the database.
        var other = SQLiteDatabase.openDatabase(File(dir, "tasks.db").path, null, SQLiteDatabase.OPEN_READWRITE)
        other.beginTransaction()
        type(" later")
        await("Not saved")
        shot("not-saved")
        other.endTransaction()
        other.close()
        tap("Retry")
        gone("Not saved")
        launch()
        tap("Tasks")
        await("Kept later")
        // A sync would replace what is not saved with what the database holds: it is not started.
        tap("Kept later")
        other = SQLiteDatabase.openDatabase(File(dir, "tasks.db").path, null, SQLiteDatabase.OPEN_READWRITE)
        other.beginTransaction()
        type(" still")
        await("Not saved")
        // A pairing that cannot be saved leaves the one before, with its key.
        pair("pinote://pair?v=2&h=127.0.0.2&p=2048&k=BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc&n=other", "This phone could not save the pairing. Scan the code again.")
        tap("Tasks")
        sync()
        await("The last change is not saved")
        shot("not-synced")
        tap("Close")
        other.endTransaction()
        other.close()
        // The sync asked for the write again.
        gone("Not saved")
        await("Kept later still")
        // The pairing before, with its key, is the one a sync uses.
        try {
            sync()
            await("Synced with desk")
        } finally {
            computer.close()
        }
    }

    @Test fun theSettingKeepsTheAppRunningInTheBackground() {
        val context = instrumentation.targetContext
        @Suppress("DEPRECATION") // It still lists the app's own services.
        fun running() = context.getSystemService(ActivityManager::class.java).getRunningServices(10)
            .any { it.service.className == KeepRunning::class.java.name && it.foreground }
        try {
            tap("Tasks")
            tap("More")
            tap("Keep running in background")
            screen.waitUntil("the service runs", 5_000) { running() }
            assertTrue(KeepRunning.isOn(context))
            tap("More")
            tap("Stop running in background")
            screen.waitUntil("the service has stopped", 5_000) { !running() }
            assertFalse(KeepRunning.isOn(context))
        } finally {
            KeepRunning.set(context, false)
        }
    }
}
