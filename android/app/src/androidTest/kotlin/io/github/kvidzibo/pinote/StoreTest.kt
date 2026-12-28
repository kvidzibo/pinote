package io.github.kvidzibo.pinote

import android.database.DatabaseUtils
import android.database.sqlite.SQLiteDatabase
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.github.kvidzibo.pinote.link.LiveEvent
import io.github.kvidzibo.pinote.link.Outcome
import io.github.kvidzibo.pinote.link.Reply
import io.github.kvidzibo.pinote.link.liveRequest
import io.github.kvidzibo.pinote.store.LiveLink
import io.github.kvidzibo.pinote.store.Pairing
import io.github.kvidzibo.pinote.store.Photo
import io.github.kvidzibo.pinote.store.digest
import io.github.kvidzibo.pinote.backup.Copy
import io.github.kvidzibo.pinote.backup.Drive
import io.github.kvidzibo.pinote.backup.Snapshots
import io.github.kvidzibo.pinote.backup.read
import io.github.kvidzibo.pinote.store.Saved
import io.github.kvidzibo.pinote.store.Task
import io.github.kvidzibo.pinote.store.TaskState
import io.github.kvidzibo.pinote.store.TaskStore
import io.github.kvidzibo.pinote.ui.LiveSessions
import io.github.kvidzibo.pinote.ui.Model
import io.github.kvidzibo.pinote.ui.Screen
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import java.io.File
import java.io.IOException
import java.util.concurrent.CopyOnWriteArrayList
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** The database, which only a device has. */
@RunWith(AndroidJUnit4::class)
class StoreTest {
    private val dir = File(InstrumentationRegistry.getInstrumentation().targetContext.cacheDir, "store-${System.nanoTime()}")
    private val json = File(dir, "tasks.json")
    private val two = Saved().put(1, "# One\n- \"two\"", null, 1000).put(2, "# Two", "Work", 2000).setState(2, TaskState.IN_PROGRESS, 3000).copy(lastTag = "Work")

    @Before fun start() {
        check(Build.HARDWARE == "ranchu") { "These tests run on an emulator only" }
        check(dir.mkdirs())
    }

    @After fun end() { dir.deleteRecursively() }

    private fun <T> database(read: (SQLiteDatabase) -> T) = SQLiteDatabase.openDatabase(File(dir, "tasks.db").path, null, SQLiteDatabase.OPEN_READWRITE).use(read)

    @Test fun liveHistoryIsPagedByRunAndRetriesAreIdempotent() {
        val store = TaskStore(dir)
        val linked = two.copy(live = mapOf(1L to LiveLink("pc", "run", pendingId = "sent", pendingText = "reply")))
        store.write(linked)
        val page = (1L..130L).map { if (it == 100L) LiveEvent(it, "tool", "read", "preview", it, 145) else LiveEvent(it, "pi", "message $it", "", it) }
        store.append("run", page)
        store.append("run", page)
        val reopened = TaskStore(dir)
        assertEquals(linked, reopened.read())
        assertEquals(page.takeLast(100), reopened.history("run"))
        assertEquals(page.take(30), reopened.history("run", 31))
        assertTrue(reopened.history("other").isEmpty())
        reopened.write(two.delete(1))
        assertTrue(reopened.history("run").isEmpty())
        assertTrue(TaskStore(dir).read().live.isEmpty())
    }

    @Test fun staleEditorStateAndLateEditsCannotEraseALinkedTask() = runBlocking(Dispatchers.Main) {
        val linked = two.copy(live = mapOf(2L to LiveLink("pc", "run", draft = "Follow up", ended = true)))
        TaskStore(dir).write(linked)
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val model = Model(dir, context.getSharedPreferences(dir.name, android.content.Context.MODE_PRIVATE))
        model.reopen(2, false, Screen.EDITOR, TextRange.Zero)
        assertEquals(Screen.LIVE, model.screen)
        model.type(TextFieldValue("# "))
        model.leave()
        assertEquals(linked, TaskStore(dir).read())
    }

    @Test fun endedSessionsKeepUnconfirmedRepliesWithoutSendingOrPolling() = runBlocking(Dispatchers.Main) {
        val store = TaskStore(dir)
        val pc = Pairing(listOf("localhost"), 1234, "Desk", "pc")
        val ended = LiveLink(pc.key, "old", ended = true, pendingId = "receipt", pendingText = "original")
        var data = two.copy(computers = listOf(pc), live = mapOf(1L to ended))
        store.write(data)
        // Posted Runnables have what=0. Check the live Handler for ticks, not just network silence.
        val handler = Handler(Looper.getMainLooper())
        val sent = CopyOnWriteArrayList<String>()
        val retry = liveRequest(1, "new", 0, replyId = "receipt", text = "original")
        val poll = liveRequest(1, "new", 0)
        fun page(run: String, status: String) = Outcome.Answered(Reply.Live(run, status, emptyList(), false, false, ""), "localhost")
        var answer: Outcome = Outcome.NoUsableAnswer
        val live = LiveSessions(store, { it.run() }, handler, { data }, { data = checkNotNull(it); store.write(data) },
            {}, {}, {}, current = { 1L }, ready = { true }) { _, request ->
            sent.add(request(1))
            answer
        }
        suspend fun await(condition: () -> Boolean) = withTimeout(5_000) { while (!condition()) delay(10) }
        try {
            live.foreground(true)
            assertFalse(handler.hasMessages(0))
            live.reply(1, "ignored")
            live.dismiss(1)
            assertFalse(live.sending(1))
            assertTrue(sent.isEmpty())
            assertEquals(ended, data.live[1L])

            // The selected thread is still the ended one, on the same computer.
            data = data.copy(live = data.live + (2L to LiveLink(pc.key, "new")))
            answer = page("new", "idle")
            live.refresh()
            await { live.state(2)?.status == "idle" }
            assertTrue(handler.hasMessages(0))
            live.foreground(false)
            assertFalse(handler.hasMessages(0))
            // An explicit retry still checks the original receipt on an active run.
            val pending = ended.copy(run = "new", ended = false)
            data = data.copy(live = data.live + (2L to pending))
            store.write(data)
            live.foreground(true)
            await { live.state(2)?.status == "idle" }
            assertEquals(pending, data.live[2L])
            answer = page("new", "closed")
            live.reply(2, "ignored")
            await { data.live[2L]?.ended == true && !handler.hasMessages(0) }
            assertEquals(listOf(poll, poll, retry), sent)
            assertEquals(ended, store.read().live[1L])
            assertEquals(pending.clearPending().copy(ended = true), store.read().live[2L])
            live.reply(2, "not a retry")
            assertFalse(live.sending(2))
        } finally {
            live.foreground(false)
        }
    }

    @Test fun liveDraftAndPendingPhotoSurviveModelWritesAndReopen() = runBlocking(Dispatchers.Main) {
        val bytes = byteArrayOf(1, 2, 3)
        val hash = bytes.digest()
        val other = byteArrayOf(4, 5, 6)
        val otherHash = other.digest()
        val photo = "![image](pinote:sha256-$hash)"
        val otherDraft = "Other composer\n![image](pinote:sha256-$otherHash)"
        val original = two.copy(live = mapOf(1L to LiveLink("pc", "run"), 2L to LiveLink("pc", "other", pendingId = "old", pendingText = "legacy")))
        TaskStore(dir).write(original)
        // An existing version-three database has no composer table.
        database { it.execSQL("DROP TABLE live_drafts") }
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val options = context.getSharedPreferences(dir.name, android.content.Context.MODE_PRIVATE)
        val model = Model(dir, options, pauseMs = 60_000)
        assertEquals(original.live, model.live.links)
        model.live.draft(1, photo, bytes, hash)
        assertEquals(photo, model.live.links.getValue(1).draft)
        model.live.draft(2, otherDraft, other, otherHash)
        model.live.draft(2, "$otherDraft edited")
        model.leave() // Flushes text without waiting for the typing window.
        val reopened = Model(dir, options)
        assertEquals(photo, reopened.live.links.getValue(1).draft)
        assertEquals("$otherDraft edited", reopened.live.links.getValue(2).draft)
        assertArrayEquals(bytes, reopened.images.getValue(hash).read())

        reopened.live.reply(1, photo)
        val pending = reopened.live.links.getValue(1)
        assertEquals("", pending.draft)
        assertEquals(photo, pending.pendingText)
        assertTrue(pending.pendingId != null)
        reopened.live.draft(1, "Next reply")
        reopened.leave()
        val retry = Model(dir, options)
        assertEquals(pending.copy(draft = "Next reply"), retry.live.links.getValue(1))
        assertArrayEquals(bytes, retry.images.getValue(hash).read())
        retry.live.reply(1, "Must not replace pending text")
        retry.leave()
        val persisted = TaskStore(dir).read()
        assertEquals(original.tasks, persisted.tasks)
        assertEquals(pending.copy(draft = "Next reply"), persisted.live.getValue(1))
        assertArrayEquals(bytes, persisted.images.getValue(hash).read())
        assertArrayEquals(other, persisted.images.getValue(otherHash).read())

        val discard = Model(dir, options)
        discard.live.dismiss(1)
        discard.leave()
        val pruned = TaskStore(dir).read()
        assertEquals("Next reply", pruned.live.getValue(1).draft)
        assertEquals(null, pruned.live.getValue(1).pendingId)
        assertEquals(setOf(otherHash), pruned.images.keys)
    }

    @Test fun restoreReplacesOnlyTheBackedUpStateAndKeepsLocalPairings() = runBlocking(Dispatchers.Main) {
        val pc = Pairing(listOf("192.168.0.1"), 1234, "Work", "alias", "received", mapOf(1L to "sent"))
        TaskStore(dir).write(two.copy(computers = listOf(pc)))
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val cancelled = mutableListOf<Long>()
        val model = Model(dir, context.getSharedPreferences(dir.name, android.content.Context.MODE_PRIVATE), cancelReminder = { cancelled.add(it) })
        val stale = model.snapshot()
        model.delete(2)
        val backup = Saved(tags = listOf("Home")).put(1, "Restored", null, 700)
        assertFalse(model.restore(stale, backup))
        assertEquals(listOf(2L), cancelled)
        assertTrue(model.restore(model.snapshot(), backup))
        assertEquals(listOf(2L, 1L), cancelled)
        val saved = TaskStore(dir).read()
        assertTrue(saved.tasks.single().id > 2)
        assertEquals(backup.tasks.single().copy(id = saved.tasks.single().id), saved.tasks.single())
        assertEquals(listOf(pc.copy(sent = emptyMap())), saved.computers)
        assertEquals(backup.tags, saved.tags)
        assertEquals(saved, model.snapshot())
    }

    @Test fun aPhotoForABlankTaskAttachesAfterTheProcessEndedButNotToTheNextTask() = runBlocking(Dispatchers.Main) {
        TaskStore(dir).write(two)
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        fun model() = Model(dir, context.getSharedPreferences(dir.name, android.content.Context.MODE_PRIVATE)).apply { message = null }
        val bytes = byteArrayOf(1)
        val hash = bytes.digest()
        val blank = model().run { next(); id }

        val replaced = model()
        replaced.reopen(blank, true, Screen.EDITOR, TextRange(2))
        replaced.next()
        // The activity alone is created again: its old task does not take the editor back.
        replaced.reopen(blank, true, Screen.EDITOR, TextRange(2))
        replaced.attach(blank, bytes, hash)
        assertEquals("Task changed. Choose the image again.", replaced.message)
        assertEquals("# ", replaced.editor.text)

        val restored = model()
        restored.reopen(blank, true, Screen.EDITOR, TextRange(2))
        restored.attach(blank, bytes, hash)
        assertEquals(null, restored.message)
        restored.leave()
        assertEquals("# ![image](pinote:sha256-$hash)", TaskStore(dir).read().tasks.single { it.id == blank }.text)
    }

    @Test fun attachmentsSurviveRestartAndDriveRestore() {
        val bytes = java.util.Base64.getDecoder().decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
        val hash = bytes.digest()
        val task = two.put(3, "![image](pinote:sha256-$hash)", null, 3000)
        TaskStore(dir).write(task.copy(images = mapOf(hash to Photo { bytes })))
        val drive = object : Drive {
            lateinit var data: ByteArray
            override fun list() = emptyList<Copy>()
            override fun upload(name: String, bytes: ByteArray): Copy {
                data = bytes
                return Copy("id", name, java.time.Instant.now(), bytes.digest())
            }
            override fun download(id: String) = data
            override fun delete(id: String) = error("No old snapshots")
        }
        val store = TaskStore(dir)
        val copy = Snapshots(drive, "phone").backup(store.read(), false)
        store.write(two)
        assertTrue(TaskStore(dir).read().images.isEmpty())
        store.write(drive.read(copy))
        assertArrayEquals(bytes, TaskStore(dir).read().images.getValue(hash).read())
    }

    @Test fun everythingIsThereAfterARestart() {
        assertEquals(Saved(), TaskStore(dir).read())
        TaskStore(dir).write(two)
        // Also a text larger than what a cursor returns.
        val long = two.put(3, "# Long\u0000\n" + "ž".repeat(3_000_000), null, 3500)
        TaskStore(dir).write(long)
        assertEquals(long, TaskStore(dir).read())
        TaskStore(dir) { 4500 }.write(two)
        val changed = two.delete(1).put(2, "# Two!", "Work", 4000).copy(lastTag = null)
        TaskStore(dir) { 5000 }.run { write(changed); write(changed) }
        assertEquals(Saved(listOf(Task(2, "# Two!", "Work", TaskState.IN_PROGRESS, 2000, 4000))), TaskStore(dir).read())
        // Each change has the next number, and a deleted task stays as a row without its text.
        assertEquals("1||5000|6;2|# Two!||5;3||4500|4", database { DatabaseUtils.stringForQuery(it, "SELECT group_concat(id || '|' || text || '|' || coalesce(deleted, '') || '|' || rev, ';') FROM (SELECT * FROM tasks ORDER BY id)", null) })
        // Text typed again into a task that was erased brings it back.
        TaskStore(dir).write(changed.put(1, "# One", null, 6000))
        assertEquals(listOf("# One", "# Two!"), TaskStore(dir).read().tasks.map { it.text })
    }

    @Test fun theTasksOfTheFileBeforeAreTakenOver() {
        json.writeText("""{"lastTag":"Work","tasks":[{"id":"a","text":"# One\n- \"two\"","tag":null,"state":"OPEN","created":1000,"updated":1000},{"id":"b","text":"# Two","tag":"Work","state":"IN_PROGRESS","created":2000,"updated":3000}]}""")
        assertEquals(two, TaskStore(dir).read())
        assertFalse(json.exists())
        // A file that appears later, as from a version before, is not the database's to delete.
        json.writeText("later")
        assertEquals(two, TaskStore(dir).read())
        assertEquals("later", json.readText())
    }

    @Test fun aFileThatIsNotTasksIsRefusedAndKept() {
        for (text in listOf("not json", """{"tasks":[]}""", """{"tasks":[],"lastTag":null}{"tasks":[]}""")) {
            json.writeText(text)
            assertThrows(text, IOException::class.java) { TaskStore(dir) }
            assertEquals(text, json.readText())
        }
        // Nothing of the refused starts stays: a file that can be read is taken over.
        json.writeText("""{"tasks":[],"lastTag":"Home"}""")
        assertEquals(Saved(lastTag = "Home"), TaskStore(dir).read())
    }

    @Test fun aDatabaseThatCannotBeReadIsRefusedAndKept() {
        val file = File(dir, "tasks.db")
        val damaged = ByteArray(8192) { 7 }
        file.writeBytes(damaged)
        assertThrows(IOException::class.java) { TaskStore(dir) }
        assertArrayEquals(damaged, file.readBytes())
        file.delete()
        TaskStore(dir).write(two)
        database { it.version = 4 }
        assertThrows(IOException::class.java) { TaskStore(dir) }
        database { it.execSQL("DROP TABLE images"); it.version = 2 }
        assertEquals(two, TaskStore(dir).read())
        // So is one whose saved tags cannot be read.
        database { it.execSQL("INSERT INTO settings VALUES ('tags', '[\"Work\",1]')") }
        assertThrows(IOException::class.java) { TaskStore(dir) }
    }

    @Test fun aWriteThatFailedIsMadeUpForByTheNext() {
        val store = TaskStore(dir)
        store.write(two.delete(2))
        database { other ->
            // Another writer holds the database.
            other.beginTransaction()
            assertThrows(IOException::class.java) { store.write(two) }
            other.endTransaction()
        }
        assertEquals(two.delete(2), TaskStore(dir).read())
        store.write(two.copy(lastTag = "Home"))
        assertEquals(two.copy(lastTag = "Home"), TaskStore(dir).read())
    }

    @Test fun theTasksOfVersion03AreNumberedInTheirOrder() {
        SQLiteDatabase.openOrCreateDatabase(File(dir, "tasks.db"), null).use {
            it.execSQL("CREATE TABLE tasks (id TEXT PRIMARY KEY NOT NULL, text TEXT NOT NULL, tag TEXT, state TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, deleted INTEGER, rev INTEGER NOT NULL)")
            it.execSQL("CREATE INDEX tasks_rev ON tasks (rev)")
            it.execSQL("CREATE TABLE settings (name TEXT PRIMARY KEY NOT NULL, value TEXT)")
            it.execSQL("INSERT INTO tasks VALUES ('f0', '# One', NULL, 'OPEN', 1, 1, NULL, 1), ('a1', '', NULL, 'OPEN', 2, 2, 5, 3), ('c2', '# Two', 'Work', 'DONE', 3, 4, NULL, 2)")
            it.execSQL("INSERT INTO settings VALUES ('lastTag', 'Work')")
            it.version = 1
        }
        json.writeText("later")
        // A task that version cannot read either leaves the database as it was.
        database { it.execSQL("INSERT INTO tasks VALUES ('x', '# Bad', NULL, 'LATER', 1, 1, NULL, 4)") }
        assertThrows(IOException::class.java) { TaskStore(dir) }
        assertEquals(1L, database { DatabaseUtils.longForQuery(it, "PRAGMA user_version", null) })
        database { it.execSQL("DELETE FROM tasks WHERE id = 'x'") }
        val store = TaskStore(dir)
        // The deleted one is dropped: no computer has heard of it.
        assertEquals(Saved(listOf(Task(1, "# One", null, TaskState.OPEN, 1, 1), Task(2, "# Two", "Work", TaskState.DONE, 3, 4)), "Work"), store.read())
        assertEquals(3, store.newId())
        assertEquals("later", json.readText())
    }

    @Test fun keepsTheExistingComputerAndEachDestinationsReceipts() {
        TaskStore(dir).write(two)
        database { it.execSQL("""INSERT INTO settings VALUES ('pairing','{"hosts":["127.0.0.1"],"port":4000,"name":"desk","key":"legacy"}')""") }
        val store = TaskStore(dir)
        val desk = Pairing(listOf("127.0.0.1"), 4000, "desk", "legacy")
        assertEquals(listOf(desk), store.read().computers)
        val next = two.copy(computers = listOf(desk.copy(sent = mapOf(1L to "receipt")), desk.copy(port = 5000, key = "second", received = "batch")))
        store.write(next)
        assertEquals(next, TaskStore(dir).read())
    }
}
