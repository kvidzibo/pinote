package io.github.kvidzibo.pinote

import android.database.DatabaseUtils
import android.database.sqlite.SQLiteDatabase
import android.os.Build
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.github.kvidzibo.pinote.link.Incoming
import io.github.kvidzibo.pinote.link.Reply
import io.github.kvidzibo.pinote.link.SyncTask
import io.github.kvidzibo.pinote.store.Saved
import io.github.kvidzibo.pinote.store.Task
import io.github.kvidzibo.pinote.store.TaskState
import io.github.kvidzibo.pinote.store.TaskStore
import java.io.File
import java.io.IOException
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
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
        database { it.version = 3 }
        assertThrows(IOException::class.java) { TaskStore(dir) }
        database { it.version = 2 }
        assertEquals(two, TaskStore(dir).read())
        // So is one whose sync settings cannot be read.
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
        store.reset("l")
        assertEquals(listOf(1L, 2L), store.outbox().tasks?.map { it.id })
    }

    @Test fun aSyncSendsTheChangesAndTakesTheAnswerWhole() {
        val store = TaskStore(dir) { 9000 }
        store.write(two.put(3, "# Three", null, 2500))
        store.write(two)
        // Before the computer has named a link it takes no task: it starts over first, and hears of no deletion.
        val first = store.outbox()
        assertEquals(listOf(null, 0L, emptyList<SyncTask>()), listOf(first.link, first.last, first.tasks))
        store.reset("l1")
        val both = listOf(SyncTask(1, null, "# One\n- \"two\"", null, TaskState.OPEN), SyncTask(2, null, "# Two", "Work", TaskState.IN_PROGRESS))
        assertEquals("l1", store.outbox().link)
        assertEquals(both, store.outbox().tasks)
        // Deleted after a request whose answer may have been lost: the computer is told by the phone's number.
        store.write(two.put(5, "# Five", null, 2600))
        store.write(two)
        assertEquals(both + SyncTask(5, null, "", null, null), store.outbox().tasks)
        val taken = store.take(Reply.Synced(1, listOf(1L to 31L, 2L to 32L), listOf(Incoming(32, "# Two!", "Work", TaskState.DONE), Incoming(40, "# From the computer", "Home", TaskState.OPEN)), listOf("Home", "Work"), emptyList(), false))
        // A task new to the phone gets a number no task had.
        assertEquals(
            two.copy(tasks = listOf(two.tasks[0], Task(2, "# Two!", "Work", TaskState.DONE, 2000, 9000), Task(6, "# From the computer", "Home", TaskState.OPEN, 9000, 9000)), tags = listOf("Home", "Work")),
            taken,
        )
        assertEquals(taken, TaskStore(dir).read())
        // The next request names the answer, and nothing it wrote goes back.
        assertEquals(1L, store.outbox().last)
        assertEquals(emptyList<SyncTask>(), store.outbox().tasks)
        // What the phone changes next goes under the computer's numbers.
        store.write(taken.put(6, "# From the computer!", "Home", 9500).delete(1))
        assertEquals(listOf(SyncTask(1, 31, "", null, null), SyncTask(6, 40, "# From the computer!", "Home", TaskState.OPEN)), store.outbox().tasks)
        // The computer deletes one and brings back the one the phone deleted, under its number.
        val back = store.take(Reply.Synced(2, emptyList(), listOf(Incoming(31, "# One", null, TaskState.OPEN), Incoming(32, "", null, null)), listOf("Work"), emptyList(), false))
        assertEquals(listOf(1L, 6L), back.tasks.map { it.id })
        // Started over, the phone sends every task it has, without the computer's numbers.
        store.reset("l2")
        assertEquals(listOf(SyncTask(1, null, "# One", null, TaskState.OPEN), SyncTask(6, null, "# From the computer!", "Home", TaskState.OPEN)), store.outbox().tasks)
        assertEquals(0L, store.outbox().last)
    }
}
