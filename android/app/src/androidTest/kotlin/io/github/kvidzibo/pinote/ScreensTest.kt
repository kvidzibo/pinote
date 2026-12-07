package io.github.kvidzibo.pinote

import android.Manifest
import android.database.DatabaseUtils
import android.database.sqlite.SQLiteDatabase
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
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

    @Test fun aPairedPhoneSyncsFromTheMenuAndSaysWhyNot() {
        type("Mine")
        tap("Tasks")
        tap("More")
        assertTrue(screen.onAllNodes(hasText("Sync with computer")).fetchSemanticsNodes().isEmpty())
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
            tap("More")
            await("Pair again")
            shot("menu")
            tap("Sync with computer")
            await("Syncing with desk…")
            screen.waitUntil("the request arrived", 10_000) { computer.requests.isNotEmpty() }
            shot("syncing")
            tap("Cancel")
            gone("Syncing with desk…")
            computer.transport = { socket, reply -> computer.respond(socket, "200 OK", reply) }
            computer.answer = { request ->
                if (request["link"].toString() == "null") """{"ok":true,"reset":true,"link":"l1"}"""
                else {
                    val mine = (request["tasks"] as JsonArray).single().jsonObject["id"]
                    """{"ok":true,"seq":1,"ids":[[$mine,9]],"tasks":[{"pc":5,"text":"# From the desk","tag":"Desk","state":"open"},""" +
                        """{"pc":9,"text":"# Mine, edited on the desk","tag":"Desk","state":"open"}],"tags":["Desk"],"refused":[]}"""
                }
            }
            tap("More")
            tap("Sync with computer")
            await("Synced with desk: 1 sent, 2 received.")
            tap("OK")
            await("From the desk")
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
            tap("More")
            tap("Sync with computer")
            await("Synced in part with desk: 1 received. Busy.")
            tap("OK")
            await("Part one")
        } finally {
            computer.close()
        }
        // The link is off now.
        tap("More")
        tap("Sync with computer")
        await("The connection to desk was refused.")
        shot("sync-failed")
        tap("OK")
    }

    @Test fun aFailedSaveIsShownUntilOneSucceeds() {
        pair("pinote://pair?v=2&h=127.0.0.1&p=1024&k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8&n=desk")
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
        // A pairing that cannot be saved leaves the one before.
        pair("pinote://pair?v=2&h=127.0.0.2&p=2048&k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8&n=other", "This phone could not save the pairing. Scan the code again.")
        tap("Tasks")
        tap("More")
        tap("Sync with computer")
        await("Not synced: the last change is not saved.")
        shot("not-synced")
        tap("OK")
        other.endTransaction()
        other.close()
        // The sync asked for the write again.
        gone("Not saved")
        await("Kept later still")
        // The pairing before, with its key, is the one a sync uses.
        tap("More")
        tap("Sync with computer")
        await("The connection to desk was refused.")
        tap("OK")
    }
}
