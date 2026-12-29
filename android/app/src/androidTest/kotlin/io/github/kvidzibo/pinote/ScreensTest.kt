package io.github.kvidzibo.pinote

import android.Manifest
import android.app.Activity
import android.app.ActivityManager
import android.app.Instrumentation.ActivityResult
import android.app.NotificationManager
import android.content.Intent
import android.content.IntentFilter
import android.database.DatabaseUtils
import android.database.sqlite.SQLiteDatabase
import android.graphics.Bitmap
import android.net.Uri
import android.text.InputType
import android.view.KeyEvent
import android.view.inputmethod.EditorInfo
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isPopup
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.swipe
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTextInputSelection
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.test.performTouchInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import io.github.kvidzibo.pinote.link.KeystoreVault
import io.github.kvidzibo.pinote.link.LiveEvent
import io.github.kvidzibo.pinote.store.LiveLink
import io.github.kvidzibo.pinote.store.Saved
import io.github.kvidzibo.pinote.store.TaskState
import io.github.kvidzibo.pinote.store.TaskStore
import io.github.kvidzibo.pinote.store.digest
import java.io.ByteArrayOutputStream
import java.io.File
import java.time.ZonedDateTime
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.serialization.json.JsonArray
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

    private fun liveTask(computer: FakeComputer, messages: Long = 0) {
        pair("pinote://pair?v=2&h=127.0.0.1&p=${computer.port}&k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8&n=desk")
        val store = TaskStore(dir)
        val data = store.read().put(1, "# Device check", "mobile", 1000, TaskState.IN_PROGRESS)
        store.write(data.copy(live = mapOf(1L to LiveLink(data.computers.single().key, "run", cursor = messages))))
        if (messages > 0) store.append("run", (1L..messages).map { LiveEvent(it, "pi", "Message $it", "", it) })
    }

    @Test fun aDisconnectAndClosingPiWithoutCompletionKeepThePhoneTaskInProgress() {
        FakeComputer().use { computer ->
            liveTask(computer)
            fun page(status: String) = """{"ok":true,"live":{"run":"run","status":"$status","draft":"","more":false,"queued":false,"events":[]}}"""
            computer.answer = { page("offline") }
            launch()
            tap("Tasks")
            tap("Device check")
            await("Pi is disconnected")
            assertEquals(TaskState.IN_PROGRESS, app.model.all.single().state)
            // An older desktop does not send a completion flag at all.
            computer.answer = { page("closed") }
            await("Session ended. Saved output is read-only.")
            assertEquals(TaskState.IN_PROGRESS, app.model.all.single().state)
        }
    }

    @Test fun liveReplyKeepsMarkdownSelectionDraftAndOriginalTaskSeparate() {
        FakeComputer().use { computer ->
            liveTask(computer, messages = 2)
            computer.answer = {
                """{"ok":true,"live":{"run":"run","status":"idle","draft":"","more":false,"queued":false,"events":[]}}"""
            }
            launch()
            tap("Tasks")
            tap("Device check")
            await("Live · Idle")
            val field = screen.onNode(hasSetTextAction())
            field.performTextInput("Check the cable")
            field.performTextInputSelection(TextRange(6, 9))
            tap("Expand reply")
            field.performTextInput("this")
            assertEquals("Check this cable", app.model.live.links[1L]?.draft)
            tap("Bullet")
            assertEquals("- Check this cable", app.model.live.links[1L]?.draft)
            tap("Undo")
            field.performTextInputSelection(TextRange(16))
            field.performTextInput("\n")
            field.performTextInput("Then try Wi-Fi.")
            val draft = "Check this cable\nThen try Wi-Fi."
            assertEquals(draft, app.model.live.links[1L]?.draft)
            shot("live-expanded")
            tap("Collapse reply")
            await(draft)
            shot("live-compact")
            tap("Task")
            tap("Output")
            await(draft)
            tap("Tasks")
            launch()
            tap("Tasks")
            tap("Device check")
            await(draft)
            assertEquals("# Device check", app.model.all.single().text)
            tap("Expand reply")
            screen.onNodeWithContentDescription("Collapse reply").assertIsDisplayed()
            back()
            tap("Expand reply")
            tap("Send reply")
            screen.waitUntil("reply confirmed", 10000) {
                app.model.live.links[1L]?.let { it.pendingId == null && it.draft.isEmpty() } == true
            }
            gone(draft)
        }
    }

    private fun tapReminder(id: Long) {
        instrumentation.uiAutomation.grantRuntimePermission(app.packageName, Manifest.permission.POST_NOTIFICATIONS)
        screen.runOnIdle { app.reminders.schedule(id, System.currentTimeMillis()) }
        val notices = app.getSystemService(NotificationManager::class.java)
        fun reminder() = notices.activeNotifications.find { it.tag == id.toString() }?.notification
        screen.waitUntil("reminder posted", 20_000) { reminder() != null }
        reminder()!!.contentIntent.send()
        screen.waitUntil("opened reminder cleared", 5_000) { reminder() == null }
    }

    private fun awaitAutosave(query: String) {
        screen.waitUntil("autosaved before leaving", 5_000) {
            SQLiteDatabase.openDatabase(File(dir, "tasks.db").path, null, SQLiteDatabase.OPEN_READONLY).use {
                DatabaseUtils.longForQuery(it, query, null) > 0
            }
        }
    }

    @Test fun reminderAndTasksBackKeepTheLiveOriginalOutOfTheEditor() {
        FakeComputer().use { computer ->
            liveTask(computer, messages = 2)
            computer.answer = {
                """{"ok":true,"live":{"run":"run","status":"idle","draft":"","more":false,"queued":false,"events":[]}}"""
            }
            fun reopen(draft: String) {
                launch()
                tap("Tasks")
                tap("Device check")
                await("Message 1")
                await("Message 2")
                assertEquals("# Device check", app.model.all.single { it.id == 1L }.text)
                val link = app.model.live.links.getValue(1L)
                assertEquals("run", link.run)
                assertEquals(draft, link.draft)
                editor.assertDoesNotExist()
            }

            reopen("")
            screen.onNode(hasSetTextAction()).performTextInput("Check")
            tap("Tasks")
            tapReminder(1)
            await("Output")
            editor.assertDoesNotExist()
            screen.onNode(hasSetTextAction()).performTextInput(" cable")
            awaitAutosave("SELECT COUNT(*) FROM live_drafts WHERE text = 'Check cable'")
            reopen("Check cable")

            tap("Tasks")
            tap("Select tasks")
            tap("Device check")
            await("1 of 1")
            back()
            await("IN PROGRESS")
            assertTrue(app.model.selected.isEmpty())
            tap("New task")
            written("# ")
            assertTrue(app.model.id != 1L)
            type("Buy batteries")
            awaitAutosave("SELECT COUNT(*) FROM tasks WHERE text = '# Buy batteries'")
            reopen("Check cable")
        }
    }

    @Test fun reminderForTheCurrentOrdinaryTaskKeepsUndoAfterErasing() {
        type("Call Alex")
        val id = app.model.id
        tap("Tasks")
        tap("Call Alex")
        editor.performTextReplacement("# ")
        tap("Tasks")
        tapReminder(id)
        tap("Undo")
        written("# Call Alex")
        assertEquals(id, app.model.id)
    }

    @Test fun closingDuringCompositionKeepsAReadOnlyDraftWithItsPhotoAfterRestart() {
        FakeComputer().use { computer ->
            liveTask(computer)
            fun page(status: String) = """{"ok":true,"live":{"run":"run","status":"$status","draft":"Pi streaming","more":false,"queued":false,"events":[]}}"""
            computer.answer = { page("working") }
            launch()
            tap("Tasks")
            val bytes = replyPhoto()
            val hash = bytes.digest()
            val ref = "![image](pinote:sha256-$hash)"
            screen.runOnIdle { app.model.live.draft(1, ref, bytes, hash) }
            tap("Device check")
            await("Pi streaming")
            tap("Expand reply")
            val text = "\n**Check** the cable"
            screen.onNode(hasSetTextAction()).performTextInput(text)
            computer.answer = { page("closed") }
            await("Session ended.")
            tap("Saved replies")
            await("Unsent draft")
            await(ref + text)
            tap("Attached image")
            await("Save image")
            assertFalse(shown(hasText("Remove image")))
            back()
            back()
            launch()
            tap("Tasks")
            tap("Device check")
            tap("Saved replies")
            await(ref + text)
            tap("Attached image")
            // Supply a local destination without relying on the system document picker UI.
            val file = File(dir, "saved.webp")
            val destination = ActivityResult(Activity.RESULT_OK, Intent().setData(Uri.fromFile(file)))
            val filter = IntentFilter(Intent.ACTION_CREATE_DOCUMENT, "image/webp").apply { addCategory(Intent.CATEGORY_OPENABLE) }
            val monitor = instrumentation.addMonitor(filter, destination, true)
            try {
                tap("Save image")
                screen.waitUntil("photo exported", 5_000) { file.exists() && file.readBytes().contentEquals(bytes) }
            } finally {
                instrumentation.removeMonitor(monitor)
            }
            assertFalse(shown(hasContentDescription("Send reply")))
            assertFalse(computer.requests.any { "reply" in it })
            val saved = TaskStore(dir).read()
            assertEquals("# Device check", saved.tasks.single().text)
            assertEquals(ref + text, saved.live.getValue(1).draft)
            assertTrue(bytes.contentEquals(saved.images.getValue(hash).read()))
        }
    }

    @Test fun failedSessionShowsFullUncertainReplyAlongsideNewerDraftWithoutRetrying() {
        FakeComputer().use { computer ->
            liveTask(computer)
            val store = TaskStore(dir)
            val bytes = replyPhoto()
            val hash = bytes.digest()
            val text = "One\nTwo\nThree\nFour\n![image](pinote:sha256-$hash)"
            val saved = store.read().withLiveDraft(1, text, bytes, hash)!!
            val pending = saved.live.getValue(1).stageReply("receipt", text)!!.copy(draft = "Later draft")
            store.write(saved.copy(live = mapOf(1L to pending)))
            val finish = AtomicBoolean(false)
            computer.answer = {
                if (it["after"]?.toString() == "0") {
                    val event = """{"seq":1,"kind":"notice","text":"Stopped","detail":"","at":1}"""
                    """{"ok":true,"live":{"run":"run","status":"failed","draft":"","more":true,"queued":false,"events":[$event]}}"""
                } else if (!finish.get()) {
                    """{"ok":false,"error":"PC unavailable"}"""
                } else {
                    """{"ok":true,"live":{"run":"run","status":"failed","draft":"","more":false,"queued":false,"events":[]}}"""
                }
            }
            launch()
            tap("Tasks")
            tap("Device check")
            await("Stopped")
            screen.waitUntil("next fetch failed", 10_000) {
                computer.requests.any { it["after"]?.toString() == "1" } && app.model.live.state(1) == null
            }
            await("Saved replies")
            // Discard all in-memory state while the final page is unavailable.
            launch()
            tap("Tasks")
            tap("Device check")
            await("Saved replies")
            assertFalse(shown(hasText("Retry reply")))
            screen.runOnIdle {
                val closing = pending.copy(cursor = 1, closing = true)
                assertEquals(closing, app.model.live.links[1L])
                app.model.live.reply(1, text)
                app.model.live.dismiss(1)
                assertFalse(app.model.live.sending(1))
                assertEquals(closing, app.model.live.links[1L])
            }
            finish.set(true)
            screen.waitUntil("final page", 10_000) { app.model.live.links[1L]?.ended == true }
            launch()
            tap("Tasks")
            tap("Device check")
            assertFalse(shown(hasText("Retry reply")))
            assertFalse(shown(hasText("Dismiss")))
            tap("Saved replies")
            await("Later draft")
            await("Pi may already have received")
            await(text)
            tap("Attached image")
            await("Save image")
            assertFalse(computer.requests.any { "reply" in it })
            val reopened = TaskStore(dir).read()
            assertEquals(pending.copy(cursor = 1, ended = true), reopened.live.getValue(1))
            assertTrue(bytes.contentEquals(reopened.images.getValue(hash).read()))
        }
    }

    private fun replyPhoto(): ByteArray {
        val out = ByteArrayOutputStream()
        Bitmap.createBitmap(16, 16, Bitmap.Config.ARGB_8888).apply {
            compress(Bitmap.CompressFormat.WEBP_LOSSY, 85, out)
            recycle()
        }
        return out.toByteArray()
    }

    @Test fun movingAnImageAndEditingARejectedReplyPreserveItsBytes() {
        FakeComputer().use { computer ->
            liveTask(computer)
            computer.answer = {
                if ("reply" in it) """{"ok":false,"error":"Invalid live task request."}"""
                else """{"ok":true,"live":{"run":"run","status":"idle","draft":"","more":false,"queued":false,"events":[]}}"""
            }
            launch()
            tap("Tasks")
            val bytes = replyPhoto()
            val hash = bytes.digest()
            val ref = "![image](pinote:sha256-$hash)"
            screen.runOnIdle { app.model.live.draft(1, "Check $ref", bytes, hash) }
            tap("Device check")
            await("Live · Idle")
            tap("Expand reply")
            val field = screen.onNode(hasSetTextAction())
            // The two changes made by cutting the image and pasting it at the start.
            field.performTextReplacement("Check ")
            field.performTextReplacement("$ref Check")
            tap("Send reply")
            await("Update Pinote on the computer")
            tap("Done")
            val pending = app.model.live.links.getValue(1)
            assertEquals("$ref Check", pending.pendingText)
            assertEquals(setOf(hash), pending.pendingImages)
            tap("Edit reply")
            tap("Expand reply")
            tap("Attached image")
            tap("Remove image")
            assertEquals(" Check", app.model.live.links.getValue(1).draft)
            tap("Undo")
            assertEquals("$ref Check", app.model.live.links.getValue(1).draft)
            tap("Attached image")
            tap("Remove image")
            tap("Collapse reply")
            tap("Tasks")
            screen.waitUntil("unused image pruned", 5000) { hash !in app.model.images }
            assertEquals(1, computer.requests.count { "reply" in it })
        }
    }

    @Test fun liveOutputFollowsNewMessagesOnlyAtTheBottom() {
        FakeComputer().use { computer ->
            liveTask(computer, messages = 30)
            fun output(seq: Int, draft: String = "") {
                computer.answer = { request ->
                    val event = if (request["after"].toString() == "${seq - 1}")
                        """{"seq":$seq,"kind":"pi","text":"Message $seq","detail":"","at":$seq}""" else ""
                    """{"ok":true,"live":{"run":"run","status":"working","draft":"$draft","more":false,"queued":false,"events":[$event]}}"""
                }
            }
            output(30)
            launch()
            tap("Tasks")
            tap("Device check")
            await("Message 30")
            output(31)
            await("Message 31")
            screen.onNodeWithText("Message 31").assertIsDisplayed()

            val list = screen.onNode(hasScrollToIndexAction())
            list.performScrollToIndex(17)
            val reading = screen.onNodeWithText("Message 12")
            val position = reading.assertIsDisplayed().fetchSemanticsNode().boundsInRoot
            output(32)
            screen.waitUntil("new message received", 10_000) { app.model.live.links[1L]?.cursor == 32L }
            assertEquals(position, reading.fetchSemanticsNode().boundsInRoot)

            list.performScrollToIndex(0)
            output(32, "Writing now")
            await("Writing now")
            screen.onNodeWithText("Writing now").assertIsDisplayed()
            output(33)
            await("Message 33")
            screen.onNodeWithText("Message 33").assertIsDisplayed()
        }
    }

    @Test fun savedConversationRendersMarkdownAndExpandsTimedTools() {
        val store = TaskStore(dir)
        val now = System.currentTimeMillis()
        val saved = Saved().put(1, "# Device check", "mobile", now)
        store.write(saved.copy(live = mapOf(1L to LiveLink("pc", "run", cursor = 6, ended = true))))
        store.append("run", listOf(
            LiveEvent(1, "you", "# Device check", "", now),
            LiveEvent(2, "pi", "Hi! What can I help you with?", "", now),
            LiveEvent(3, "you", "Can you see my phone connected?", "", now),
            LiveEvent(4, "tool", "bash", "USB devices", now, 100),
            LiveEvent(5, "tool", "bash", "Wireless devices", now, 500),
            LiveEvent(6, "pi", "I see a **Fire 7** connected wirelessly via `ADB`.\n\nNo phone is connected via USB.", "", now)
        ))
        launch()
        tap("Tasks")
        tap("Device check")
        await("I see a Fire 7 connected wirelessly via ADB.")
        val row = hasText("2 tool calls · 0.6s", substring = true)
        assertTrue(shown(row and hasStateDescription("Collapsed")))
        assertFalse(shown(hasContentDescription("Stop Pi")))
        shot("live-history")
        tap("tool calls", row)
        await("Wireless devices")
        tap("tool calls", row)
        gone("Wireless devices")
    }

    @Test fun bottomBarOrderSurvivesRelaunchUntilResetIsSaved() {
        fun customize() {
            tap("Tasks")
            tap("More")
            tap("Customize bottom bar")
            await("Bottom bar")
        }
        fun cameraFirst() = screen.onNodeWithContentDescription("Take photo").fetchSemanticsNode().boundsInRoot.left <
            screen.onNodeWithContentDescription("Attach image").fetchSemanticsNode().boundsInRoot.left

        customize()
        screen.onNodeWithContentDescription("Move Take photo", useUnmergedTree = true).performTouchInput {
            swipe(center, center.copy(y = center.y - height))
        }
        shot("bottom-bar")
        tap("Save")
        launch()
        assertTrue(cameraFirst())
        shot("editor-reordered")
        customize()
        tap("Reset")
        tap("Cancel")
        launch()
        assertTrue(cameraFirst())
        customize()
        tap("Reset")
        tap("Save")
        launch()
        assertFalse(cameraFirst())
    }

    @Test fun kittyShortcutOpensLiveConfirmationOnlyAfterPairing() {
        val kitty = "Start in Kitty"
        val shortcut = screen.onNodeWithContentDescription(kitty)
        shortcut.assertDoesNotExist()
        pair("pinote://pair?v=2&h=127.0.0.1&p=2048&k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8&n=desk")
        shortcut.assertIsNotEnabled()
        type("Fix reminder delays")
        shortcut.assertIsEnabled()
        shot("editor-kitty")
        tap(kitty)
        await("Choose a project tag first.")
        screen.onNodeWithText("Live task").assertIsOn()
        screen.onNodeWithText(kitty).assertIsNotEnabled()
        instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
        gone("Live task")
        assertTrue(app.model.selected.isEmpty())

        screen.runOnIdle { app.model.useTag("pinote", create = true) }
        tap("More")
        tap("Send to PC")
        await("Send independent copies.")
        screen.onNodeWithText("Live task").assertIsOff()
        tap("Live task")
        screen.onNodeWithText(kitty).assertIsEnabled()
    }

    @Test fun editorBellSavesNewTaskAndChipCancelsItsReminder() {
        instrumentation.uiAutomation.grantRuntimePermission(app.packageName, Manifest.permission.POST_NOTIFICATIONS)
        screen.onNodeWithContentDescription("Set reminder").assertIsNotEnabled()
        type("Call Alex")
        tap("Set reminder")
        val id = app.model.id
        screen.runOnIdle {
            assertEquals(id, app.model.pickingReminder)
            app.model.pickingReminder = null
            app.reminders.schedule(id, System.currentTimeMillis() + 3_600_000)
        }
        screen.onNodeWithContentDescription("Change reminder").assertIsEnabled()
        editor.performTextReplacement("# ")
        screen.onNodeWithContentDescription("Set reminder").assertIsNotEnabled()
        screen.onNodeWithContentDescription("Cancel reminder").assertDoesNotExist()
        type("Call Alex")
        tap("Cancel reminder")
        screen.runOnIdle { assertEquals(null, app.reminders.scheduled(id)) }
        screen.onNodeWithContentDescription("Set reminder").assertIsEnabled()
    }

    @Test fun reminderSurvivesRewritingAndRelaunchThenSnoozesAndCancelsOnCompletion() {
        instrumentation.uiAutomation.grantRuntimePermission(app.packageName, Manifest.permission.POST_NOTIFICATIONS)
        type("Call")
        val id = app.model.id
        val due = ZonedDateTime.now().withNano(0)
        val future = due.plusDays(1).toInstant().toEpochMilli()
        screen.runOnIdle {
            app.model.save()
            app.reminders.schedule(id, future)
        }
        editor.performTextReplacement("# ")
        screen.runOnIdle { app.model.save() }
        type("Call Alex")
        launch()
        screen.runOnIdle {
            assertEquals(future, app.reminders.scheduled(id))
            app.reminders.schedule(id, due.toInstant().toEpochMilli())
        }
        val notices = app.getSystemService(NotificationManager::class.java)
        fun reminder() = notices.activeNotifications.find { it.tag == id.toString() }?.notification
        screen.waitUntil("reminder posted", 20_000) { reminder() != null }
        // Simulate a process stop after notify but before its preference write.
        val original = reminder()!!.contentIntent
        app.getSharedPreferences(dir.name + "-reminders", android.content.Context.MODE_PRIVATE).edit()
            .putLong(id.toString(), due.toInstant().toEpochMilli()).commit()
        launch()
        assertEquals(null, app.reminders.scheduled(id))
        assertEquals(original, reminder()!!.contentIntent)
        val dismissed = System.currentTimeMillis()
        reminder()!!.deleteIntent.send()
        screen.waitUntil("dismissed", 5_000) { app.reminders.scheduled(id) != null && reminder() == null }
        val next = app.reminders.scheduled(id)!!
        assertTrue(next in (dismissed + 3_600_000)..(System.currentTimeMillis() + 3_600_000))
        tap("Tasks")
        await(io.github.kvidzibo.pinote.ui.reminderTime(next))
        screen.runOnIdle { app.reminders.schedule(id, due.toInstant().toEpochMilli()) }
        screen.waitUntil("reminder reposted", 20_000) { reminder() != null }
        reminder()!!.actions.single { it.title.toString() == "Tomorrow" }.actionIntent.send()
        screen.waitUntil("snoozed", 5_000) {
            val tomorrow = ZonedDateTime.now().plusDays(1).with(due.toLocalTime())
            app.reminders.scheduled(id) == tomorrow.toInstant().toEpochMilli() && reminder() == null
        }
        screen.runOnIdle {
            app.model.setState(id, TaskState.DONE)
            assertEquals(null, app.reminders.scheduled(id))
        }
    }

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
        awaitAutosave("SELECT COUNT(*) FROM tasks WHERE text LIKE '%100 mm duct%'")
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

    @Test fun typedAndTappedSlashDisableSentenceCapsWithoutPairedPrompts() {
        fun sentenceCaps() = screen.runOnIdle {
            val activity = ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED).single()
            val info = EditorInfo()
            checkNotNull(activity.currentFocus?.onCreateInputConnection(info))
            info.inputType and InputType.TYPE_TEXT_FLAG_CAP_SENTENCES != 0
        }

        type("I")
        type("/")
        type("O")
        written("# I/O")
        assertTrue(sentenceCaps())
        type("\n")
        type("/")
        assertFalse(sentenceCaps())
        type("review")
        assertFalse(sentenceCaps())
        type(" ")
        assertTrue(sentenceCaps())
        type("\n")
        assertTrue(sentenceCaps())
        tap("Slash command")
        assertFalse(sentenceCaps())
    }

    @Test fun slashSuggestsPairedNamesOfflineAndEnterSavesOnlyAnExplicitChoice() {
        FakeComputer().use { computer ->
            computer.answer = { request ->
                if (request["op"].toString() == "\"prompts\"") """{"ok":true,"prompts":["go","review","retry"]}"""
                else """{"ok":true}"""
            }
            pair("pinote://pair?v=2&h=127.0.0.1&p=${computer.port}&k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8&n=desk")
            type("Check")
            type("\n")
            type("/")
            written("# Check\n/")
            await("/go")
            type("re")
            gone("/go")
            shot("slash-suggestions")
            tap("/review")
            written("# Check\n/review")
            type("\n")
            written("# ")
            await("Task added")
            assertEquals("# Check\n/review", app.model.all.single().text)
        }
        launch()
        type("Offline")
        tap("Slash command")
        written("# Offline/")
        tap("Undo")
        type("\n")
        tap("Slash command")
        written("# Offline\n/")
        tap("/retry")
        type(" later")
        type("\n")
        written("# Offline\n/retry later\n")
        type("/")
        type("\n")
        written("# Offline\n/retry later\n/\n")
        type("/")
        tap("/go")
        tap("Undo")
        written("# Offline\n/retry later\n/\n/")
        screen.runOnIdle { app.model.forget(app.model.computers.single()) }
        type("g")
        screen.onNodeWithText("/go").assertDoesNotExist()
    }

    @Test fun enterOnAnEmptyLineStartsTheNextTaskOnlyWhenEnabled() {
        type("First")
        repeat(3) { type("\n") }
        written("# First\n\n")
        tap("Tasks")
        tap("More")
        val option = "Enter on empty line saves"
        screen.onNodeWithText(option).assertIsOff()
        tap(option)
        launch()
        type("Second")
        repeat(2) { type("\n") }
        written("# Second\n")
        type("\n")
        written("# ")
        await("Task added")
        tap("Tasks")
        tap("Second")
        written("# Second\n")
        tap("Tasks")
        tap("More")
        screen.onNodeWithText(option).assertIsOn()
    }

    @Test fun syncedTagsAreOfflineSuggestionsUntilUsed() {
        screen.runOnIdle {
            app.model.setTagSaved("Home", true)
            app.model.useTag("Travel")
        }
        type("Trip")
        FakeComputer().use { computer ->
            computer.answer = { request ->
                if (request["op"].toString() == "\"tags\"")
                    """{"ok":true,"tags":["Home","Ideas","Pinote","Reading","TRAVEL"]}"""
                else """{"ok":true}"""
            }
            pair("pinote://pair?v=2&h=127.0.0.1&p=${computer.port}&k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8&n=desk")
            screen.waitUntil("tags synced", 10000) { "Pinote" in app.model.pcTags }
            tap("Tag")
            await("Other tags")
            screen.onNodeWithText("Pinote").assertDoesNotExist()
            tap("New tag…")
            await("From PC")
            await("Reading")
            screen.onNodeWithText("Home").assertDoesNotExist()
            screen.onNodeWithText("TRAVEL").assertDoesNotExist()
            shot("new-tag-from-pc")
            val field = screen.onNode(hasSetTextAction() and !hasContentDescription("Task"))
            field.performTextInput("ino")
            gone("Ideas")
            tap("Pinote")
            field.assertTextContains("Pinote")
            tap("Cancel")
            assertEquals(listOf("Home"), app.model.savedTags)
            assertEquals("Travel", app.model.tag)
        }
        launch()
        tap("Tag")
        tap("New tag…")
        tap("Pinote")
        tap("Use")
        assertEquals("Pinote", app.model.tag)
        assertTrue("Pinote" in app.model.savedTags)
        tap("Tag")
        tap("New tag…")
        await("Ideas")
        // The only remaining occurrence is the editor's tag chooser.
        screen.onNodeWithText("Pinote").assertExists()
        screen.runOnIdle { app.model.forget(app.model.computers.single()) }
        gone("From PC")
        assertTrue("Pinote" in app.model.savedTags)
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
        await("Task added")
        type("Second")
        gone("Task added")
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
        // Drain the file queue so a confirmation posted after the write cannot escape the check.
        instrumentation.runOnMainSync { app.model.leave() }
        screen.onNodeWithText("Task added").assertDoesNotExist()
    }

    @Test fun savedTagsSurviveRelaunchIndependentlyOfTaskTags() {
        val name = screen.onNode(hasSetTextAction() and !hasContentDescription("Task"))
        tap("Tag")
        tap("New tag…")
        name.performTextInput("Work")
        tap("Use")
        type("Report")
        tap("Tag")
        tap("Manage tags…")
        name.performTextInput(" Home ")
        tap("Save tag")
        tap("Done")
        screen.onNode(hasContentDescription("Tag") and hasText("Work")).assertExists()
        tap("Next task")
        tap("Tag")
        tap("Untagged")
        launch()
        tap("Tag")
        tap("Manage tags…")
        screen.onNodeWithText("Home").assertIsOn()
        screen.onNodeWithText("Work").assertIsOn()
        tap("Work")
        screen.onNodeWithText("Work").assertIsOff()
        shot("saved-tags")
        tap("Done")
        tap("Tag")
        shot("tag-menu")
        tap("Manage tags…")
        tap("Home")
        screen.onNodeWithText("Home").assertIsOff()
        tap("Home")
        screen.onNodeWithText("Home").assertIsOn()
        tap("Home")
        tap("Done")
        launch()
        tap("Tag")
        screen.onNodeWithText("Home").assertDoesNotExist()
        tap("Manage tags…")
        screen.onNodeWithText("Work").assertIsOff()
        tap("Done")
        tap("Tasks")
        tap("Report")
        screen.onNode(hasContentDescription("Tag") and hasText("Work")).assertExists()
    }

    @Test fun hidingTheTagFilterClearsItAndSurvivesRelaunch() {
        val option = "Show tag filter"
        val filter = "Filter by tag"
        tap("Tag")
        tap("New tag…")
        screen.onNode(hasSetTextAction() and !hasContentDescription("Task")).performTextInput("Work")
        tap("Use")
        type("Report")
        tap("Tasks")
        tap(filter)
        tap("Untagged")
        await("No tasks to show.")
        tap("More")
        screen.onNodeWithText(option).assertIsOn()
        tap(option)
        await("Report")
        screen.onNodeWithContentDescription(filter).assertDoesNotExist()

        launch()
        tap("Tasks")
        await("Report")
        screen.onNodeWithContentDescription(filter).assertDoesNotExist()
        tap("More")
        screen.onNodeWithText(option).assertIsOff()
        tap(option)
        tap(filter)
        tap("Untagged")
        await("No tasks to show.")
    }

    @Test fun backFromTheEditorOpensTheListAndBackFromTheListLeaves() {
        type("Alpha")
        back() // Before the pause that saves.
        await("OPEN")
        assertEquals("# Alpha", app.model.all.single().text)
        tap("New task")
        back()
        await("OPEN")
        tap("Alpha")
        written("# Alpha")
        back()
        await("OPEN")
        back()
        awaitLeft()
    }

    @Test fun backFromTheEditorLeavesWithoutTasks() {
        written("# ")
        back()
        awaitLeft()
        launch()
        type("Alpha")
        awaitAutosave("SELECT COUNT(*) FROM tasks WHERE text = '# Alpha'")
        editor.performTextReplacement("# ")
        back() // Before the pause that saves.
        awaitLeft()
    }

    @Test fun tasksAreStartedCompletedFilteredAndDeleted() {
        type("Alpha")
        tap("Next task")
        type("Beta")
        tap("Tasks")
        await("Alpha")
        tap("Select tasks")
        tap("Alpha")
        back()
        fun action(title: String, name: String) {
            screen.onNodeWithText(title).performTouchInput { longClick() }
            tap(name)
        }
        action("Alpha", "Start")
        await("IN PROGRESS")
        action("Alpha", "Stop")
        gone("IN PROGRESS")
        action("Beta", "Complete")
        gone("Beta")
        tap("More")
        tap("Show completed")
        await("Beta")
        action("Beta", "Reopen")
        gone("COMPLETED")
        action("Beta", "Delete")
        tap("Delete")
        gone("Beta")
        tap("Search")
        screen.onNode(hasContentDescription("Search") and hasSetTextAction()).performTextInput("zzz")
        await("No tasks to show.")
    }

    @Test fun taskSelectionTogglesRowsAndSupportsSelectAllAndClearAll() {
        val now = System.currentTimeMillis()
        val titles = listOf("Fix offline sync", "Review onboarding copy", "Test the Android build", "Update release notes")
        val (first, second) = titles
        TaskStore(dir).write(Saved()
            .put(1, "# $first", "pinote", now, TaskState.IN_PROGRESS)
            .put(2, "# $second", "design", now - 1_800_000, TaskState.IN_PROGRESS)
            .put(3, "# ${titles[2]}", "pinote", now - 3_600_000)
            .put(4, "# ${titles[3]}", "pinote", now - 7_200_000)
            .put(5, "# Old release", "pinote", now, TaskState.DONE))
        launch()
        tap("Tasks")
        await(titles.last())
        val toggleable = isToggleable()
        val toggles = screen.onAllNodes(toggleable, useUnmergedTree = true)
        toggles.assertCountEquals(0)
        shot("task-selection-browse")

        val send = screen.onNodeWithContentDescription("Send to PC")
        val delete = screen.onNodeWithContentDescription("Delete selected")
        val selectAll = hasText("Select all") and toggleable
        val clearAll = hasText("Clear all") and toggleable
        tap("Select tasks")
        await("0 of 4")
        send.assertIsNotEnabled()
        delete.assertIsNotEnabled()
        screen.onNode(selectAll).assertIsOff()
        toggles.assertCountEquals(5) // One toggle per row, plus the toolbar toggle.

        tap(first)
        await("1 of 4")
        screen.onNodeWithText(first).assertIsOn()
        tap(first)
        await("0 of 4")
        screen.onNodeWithText(first).assertIsOff()
        tap(first)
        tap(second)
        await("2 of 4")
        send.assertIsEnabled()
        delete.assertIsEnabled()
        assertEquals(ToggleableState.Indeterminate, screen.onNode(selectAll).fetchSemanticsNode().config[SemanticsProperties.ToggleableState])
        shot("task-selection-partial")

        tap("Select all", selectAll)
        await("4 of 4")
        assertEquals(setOf(1L, 2L, 3L, 4L), app.model.selected) // Completed tasks are hidden by default.
        screen.onNode(clearAll).assertIsOn()
        titles.forEach { screen.onNodeWithText(it).assertIsOn() }
        shot("task-selection-all")
        tap("Clear all", clearAll)
        await("0 of 4")
        screen.onNode(selectAll).assertIsOff()
        titles.forEach { screen.onNodeWithText(it).assertIsOff() }
        send.assertIsNotEnabled()
        delete.assertIsNotEnabled()
    }

    @Test fun taskSelectionIncludesOffscreenMatchesAndKeepsFiltersOnExit() {
        val openIds = 1L..24L
        val completed = "Recycle used cells"
        val matching = openIds.toSet() + 25L
        val saved = openIds.fold(Saved()) { tasks, id -> tasks.put(id, "# Battery check $id", "Lab", 1000 + id) }
            .put(25, "# $completed\nBattery disposal", "Lab", 1025, TaskState.DONE)
            .put(26, "# Battery order", "Office", 1026)
            .put(27, "# Calibrate meter", "Lab", 1027)
        TaskStore(dir).write(saved)
        launch()
        tap("Tasks")
        tap("Filter by tag")
        tap("Lab", hasText("Lab") and hasAnyAncestor(isPopup()))
        tap("More")
        tap("Show completed")
        tap("Search")
        val search = screen.onNode(hasContentDescription("Search") and hasSetTextAction())
        search.performTextInput("battery")

        tap("Select tasks")
        await("0 of 25")
        screen.onNodeWithText(completed).assertDoesNotExist() // Beyond the visible open rows.
        tap("Select all", hasText("Select all") and isToggleable())
        await("25 of 25")
        screen.runOnIdle { assertEquals(matching, app.model.selected) }

        fun assertFilteredBrowsing() {
            screen.onNodeWithContentDescription("Select tasks").assertIsDisplayed()
            screen.onNodeWithContentDescription("Cancel selection").assertDoesNotExist()
            search.assertTextContains("battery")
            screen.onNode(hasContentDescription("Filter by tag") and hasText("25")).assertExists()
            screen.runOnIdle { assertTrue(app.model.selected.isEmpty()) }
        }
        tap("Cancel selection")
        assertFilteredBrowsing()
        tap("Select tasks")
        await("0 of 25")
        back() // Back exits even with no rows checked.
        assertFilteredBrowsing()
    }

    @Test fun tasksLeavingTheListAreDeselectedAndDismissPendingActions() {
        TaskStore(dir).write(Saved()
            .put(1, "# First", "work", 1000, TaskState.IN_PROGRESS)
            .put(2, "# Second", "work", 2000, TaskState.IN_PROGRESS))
        launch()
        tap("Tasks")
        tap("Select tasks")
        tap("Select all")
        tap("Delete selected")
        await("Delete 2 selected tasks")

        // A live task can finish on the computer while an action is open.
        screen.runOnIdle { app.model.setState(1, TaskState.DONE) }
        await("1 of 1")
        screen.onNodeWithText("Delete").assertDoesNotExist()
        assertEquals(setOf(2L), app.model.selected)

        tap("Send to PC")
        await("Pair with computer")
        screen.runOnIdle { app.model.setState(2, TaskState.DONE) }
        await("0 of 0")
        gone("Pair with computer")
        assertTrue(app.model.selected.isEmpty())
        screen.onNodeWithContentDescription("Send to PC").assertIsNotEnabled()
        screen.onNodeWithContentDescription("Delete selected").assertIsNotEnabled()
    }

    @Test fun rescanningALegacyPairingAfterAnAddressChangePreservesItsHistory() {
        val alias = "pairing-5f0c2c0e-8f0e-4a43-9d0b-0d0c4b8d2f11"
        KeystoreVault.put(alias, KEY.copyOf())
        SQLiteDatabase.openDatabase(File(dir, "tasks.db").path, null, SQLiteDatabase.OPEN_READWRITE).use {
            it.execSQL("""INSERT INTO settings VALUES ('pairing','{"hosts":["127.0.0.2"],"port":2048,"name":"desk","key":"$alias"}')""")
        }
        val store = TaskStore(dir)
        val before = store.read().computers.single().copy(sent = mapOf(1L to "receipt"))
        store.write(store.read().put(1, "# Mine", null, 1000).copy(computers = listOf(before)))
        launch()
        pair("pinote://pair?v=2&h=127.0.0.1,127.0.0.2&p=2048&k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8&n=desk")
        assertEquals(listOf(before.copy(hosts = listOf("127.0.0.1", "127.0.0.2"))), TaskStore(dir).read().computers)
        // The port alone is not a computer identity.
        pair("pinote://pair?v=2&h=127.0.0.3&p=2048&k=BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc&n=desk")
        assertEquals(2, TaskStore(dir).read().computers.size)
    }

    @Test fun sendsOnlySelectedTasksAndKeepsThemSelected() {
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
            computer.answer = { request ->
                // A protocol-2 desktop before attachment support rejects the capability flag.
                if ("attachments" in request || "tasks" !in request) """{"ok":false,"error":"Invalid operation."}"""
                else if ((request["tasks"] as JsonArray).isEmpty())
                    """{"ok":true,"delivery":{"batch":"5f0c2c0e-8f0e-4a43-9d0b-0d0c4b8d2f11","tasks":[{"id":5,"text":"# From the desk","tag":"Desk","state":"open"}]}}"""
                else """{"ok":true}"""
            }
            await("From the desk")
            assertTrue(shown(hasText("From the desk") and hasStateDescription("Received from computer")))
            tap("Mine")
            written("# Mine")
            tap("Next task")
            type("Keep")
            tap("Tasks")
            FakeComputer(ByteArray(32) { 7 }).use { other ->
                pair("pinote://pair?v=2&h=127.0.0.1&p=${other.port}&k=BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc&n=laptop")
                tap("Select tasks")
                tap("Mine")
                tap("From the desk")
                tap("Send to PC")
                await("laptop")
                shot("destinations")
                tap("desk", hasText("desk ·", substring = true))
                await("Sent 2 to desk")
                tap("Done")
                await("2 of 3")
                shot("sent-tasks")
                sendTo("desk · ${computer.port} ·")
                await("Already sent 2")
                shot("resend-warning")
                tap("Cancel")
                tap("laptop", hasText("laptop ·", substring = true))
                await("Sent 2 to laptop")
                tap("Done")
                tap("Delete selected")
                await("Delete 2 selected tasks")
                tap("Delete")
                gone("Mine")
                gone("From the desk")
                await("Keep")
                screen.onNodeWithContentDescription("Select tasks").assertIsDisplayed()
                // The computer deliberately repeats its previous delivery. Even after
                // deleting the copies and restarting, the phone acknowledges rather than reimporting.
                val before = computer.requests.size
                launch()
                tap("Tasks")
                screen.waitUntil("receipt persisted", 10000) {
                    computer.requests.drop(before).any { it["ack"].toString().contains("5f0c2c0e") }
                }
                gone("From the desk")
                await("Keep")
                for (pc in listOf(computer, other)) {
                    val sent = pc.requests.mapNotNull { it["tasks"] as? JsonArray }.single { it.isNotEmpty() }
                    assertEquals(2, sent.size)
                    assertFalse(sent.toString().contains("Keep"))
                }
            }
        } finally {
            computer.close()
        }
    }

    @Test fun defaultComputerReceivesWithoutAskingWhich() {
        type("Mine")
        FakeComputer().use { desk ->
            pair("pinote://pair?v=2&h=127.0.0.1&p=${desk.port}&k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8&n=desk")
            pair("pinote://pair?v=2&h=127.0.0.1&p=2048&k=BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc&n=laptop")
            desk.answer = { """{"ok":true}""" }
            tap("Tasks")
            tap("More")
            tap("Paired computers")
            tap("Send to laptop · 2048 by default")
            tap("Send to desk · ${desk.port} by default")
            await("Send to PC goes straight to desk")
            shot("default-computer")
            // One default at a time, kept across a restart.
            screen.onNodeWithContentDescription("Send to laptop · 2048 by default").assertIsDisplayed()
            launch()
            assertEquals(listOf("desk"), app.model.computers.filter { it.default }.map { it.name })
            tap("Tasks")
            tap("Select tasks")
            tap("Mine")
            shot("default-selection")
            tap("Send to PC")
            await("Sent 1 to desk")
            tap("Done")
            // A repeat asks instead of silently making a copy.
            tap("Send to PC")
            await("Send independent copies.")
            instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
            gone("Pair with computer")
            screen.onNodeWithContentDescription("Send to PC").performTouchInput { longClick() }
            await("laptop")
            assertEquals(1, desk.requests.count { (it["tasks"] as? JsonArray).orEmpty().isNotEmpty() })
        }
    }

    @Test fun aFailedSaveIsShownUntilOneSucceeds() {
        val computer = FakeComputer()
        pair("pinote://pair?v=2&h=127.0.0.1&p=${computer.port}&k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8&n=desk")
        type("Kept")
        Thread.sleep(1500)
        screen.onNodeWithText("Not saved").assertDoesNotExist()
        // Another writer holds the database.
        var other = SQLiteDatabase.openDatabase(File(dir, "tasks.db").path, null, SQLiteDatabase.OPEN_READWRITE)
        other.beginTransaction()
        type(" later")
        tap("Next task")
        written("# ")
        await("Not saved")
        screen.onNodeWithText("Task added").assertDoesNotExist()
        shot("not-saved")
        other.endTransaction()
        other.close()
        tap("Retry")
        gone("Not saved")
        launch()
        tap("Tasks")
        await("Kept later")
        // Do not send while a save is failing.
        tap("Kept later")
        other = SQLiteDatabase.openDatabase(File(dir, "tasks.db").path, null, SQLiteDatabase.OPEN_READWRITE)
        other.beginTransaction()
        type(" still")
        await("Not saved")
        // A pairing that cannot be saved leaves the one before, with its key.
        pair("pinote://pair?v=2&h=127.0.0.2&p=2048&k=BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc&n=other", "This phone could not save the pairing. Scan the code again.")
        tap("Tasks")
        tap("Select tasks")
        tap("Kept later still")
        sendTo("desk ·")
        await("The last change is not saved")
        tap("Done")
        other.endTransaction()
        other.close()
        // Opening the task list already queued another write.
        gone("Not saved")
        await("Kept later still")
        // The pairing before, with its key, is still usable.
        try {
            sendTo("desk ·")
            await("Sent 1 to desk")
            shot("sent-confirmation")
            tap("Delete from phone")
            gone("Kept later still")
            assertTrue(app.model.all.none { it.text.contains("Kept later still") })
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
