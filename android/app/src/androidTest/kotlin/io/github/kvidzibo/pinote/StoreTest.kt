package io.github.kvidzibo.pinote

import android.database.DatabaseUtils
import android.database.sqlite.SQLiteDatabase
import android.os.Build
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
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
    private val two = Saved().put("a", "# One\n- \"two\"", null, 1000).put("b", "# Two", "Work", 2000).setState("b", TaskState.IN_PROGRESS, 3000).copy(lastTag = "Work")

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
        val long = two.put("c", "# Long\u0000\n" + "ž".repeat(3_000_000), null, 3500)
        TaskStore(dir).write(long)
        assertEquals(long, TaskStore(dir).read())
        TaskStore(dir) { 4500 }.write(two)
        val changed = two.delete("a").put("b", "# Two!", "Work", 4000).copy(lastTag = null)
        TaskStore(dir) { 5000 }.run { write(changed); write(changed) }
        assertEquals(Saved(listOf(Task("b", "# Two!", "Work", TaskState.IN_PROGRESS, 2000, 4000))), TaskStore(dir).read())
        // Each change has the next number, and a deleted task stays as a row without its text.
        assertEquals("a||5000|6;b|# Two!||5;c||4500|4", database { DatabaseUtils.stringForQuery(it, "SELECT group_concat(id || '|' || text || '|' || coalesce(deleted, '') || '|' || rev, ';') FROM (SELECT * FROM tasks ORDER BY id)", null) })
        // Text typed again into a task that was erased brings it back.
        TaskStore(dir).write(changed.put("a", "# One", null, 6000))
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
        for (text in listOf("not json", "[]", "{}", """{"tasks":{"a":{"text":"old"}},"lastTag":null}""", """{"tasks":[{"id":"a"}],"lastTag":null}""", """{"tasks":[],"lastTag":7}""", """{"tasks":[]}""", """{"tasks":[],"lastTag":null}{"tasks":[]}""", "{\"tasks\":[],\"lastTag\":null}\u0000{}", """{"tasks":[],"lastTag":null} // more""", """{tasks:[],lastTag:null}""",
            """{"tasks":[{"id":"a","text":"# One","tag":null,"state":"OPEN","created":"1","updated":1}],"lastTag":null}""",
            """{"tasks":[{"id":"a","text":"# One","tag":null,"state":"OPEN","created":1,"updated":1},{"id":"a","text":"# Two","tag":null,"state":"OPEN","created":1,"updated":1}],"lastTag":null}""")) {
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
        database { it.version = 2 }
        assertThrows(IOException::class.java) { TaskStore(dir) }
        database { it.version = 1 }
        assertEquals(two, TaskStore(dir).read())
    }

    @Test fun aWriteThatFailedIsMadeUpForByTheNext() {
        val store = TaskStore(dir)
        store.write(two.delete("b"))
        database { other ->
            // Another writer holds the database.
            other.beginTransaction()
            assertThrows(IOException::class.java) { store.write(two) }
            other.endTransaction()
        }
        assertEquals(two.delete("b"), TaskStore(dir).read())
        store.write(two.copy(lastTag = "Home"))
        assertEquals(two.copy(lastTag = "Home"), TaskStore(dir).read())
    }
}
