package io.github.kvidzibo.pinote.store

import java.io.File
import java.io.IOException
import java.nio.file.Files
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class TasksTest {
    private val dir = Files.createTempDirectory("tasks").toFile()
    private var clock = 1000L
    private fun tasks() = Tasks(dir) { clock }

    @After fun clean() { dir.deleteRecursively() }

    @Test fun theFirstTextAddsTheTaskAndLaterTextUpdatesIt() {
        val tasks = tasks()
        tasks.put("a", "# Buy", "Home")
        clock = 2000
        tasks.put("a", "# Buy milk", "Home")
        assertEquals(listOf(Task("a", "# Buy milk", "Home", TaskState.OPEN, 1000, 2000)), tasks.all())
        // The same text again is not a change.
        clock = 3000
        tasks.put("a", "# Buy milk", "Home")
        assertEquals(2000, tasks.all().single().updated)
    }

    @Test fun everythingIsThereAfterARestart() {
        tasks().apply {
            put("a", "# One", null)
            put("b", "# Two", "Work")
            setState("b", TaskState.IN_PROGRESS)
            rememberTag("Work")
            delete("a")
        }
        val again = tasks()
        assertEquals(listOf(Task("b", "# Two", "Work", TaskState.IN_PROGRESS, 1000, 1000)), again.all())
        assertEquals("Work", again.lastTag())
        again.rememberTag(null)
        assertNull(tasks().lastTag())
    }

    @Test fun aFileThatIsNotTasksIsRefusedNotReplaced() {
        File(dir, "tasks.json").writeText("""{"tasks":[{"id":"a"}]}""")
        assertThrows(IOException::class.java) { tasks() }
        File(dir, "tasks.json").writeText("not json")
        assertThrows(IOException::class.java) { tasks() }
    }
}
