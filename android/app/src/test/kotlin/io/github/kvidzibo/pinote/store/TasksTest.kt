package io.github.kvidzibo.pinote.store

import java.io.File
import java.io.IOException
import java.nio.file.Files
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class TasksTest {
    private val dir = Files.createTempDirectory("tasks").toFile()

    @After fun clean() { dir.deleteRecursively() }

    @Test fun theFirstTextAddsTheTaskAndLaterTextUpdatesIt() {
        val saved = Saved().put("a", "# Buy", "Home", 1000).put("a", "# Buy milk", "Home", 2000)
        assertEquals(listOf(Task("a", "# Buy milk", "Home", TaskState.OPEN, 1000, 2000)), saved.tasks)
        // The same text again is not a change.
        assertEquals(saved, saved.put("a", "# Buy milk", "Home", 3000))
        assertEquals(saved, saved.setState("a", TaskState.OPEN, 3000).delete("b"))
        assertEquals(Task("a", "# Buy milk", "Home", TaskState.DONE, 1000, 3000), saved.setState("a", TaskState.DONE, 3000).tasks.single())
    }

    @Test fun everythingIsThereAfterARestart() {
        assertEquals(Saved(), TaskFile(dir).read())
        val saved = Saved().put("a", "# One\n- \"two\"", null, 1000).put("b", "# Two", "Work", 2000).setState("b", TaskState.IN_PROGRESS, 3000).copy(lastTag = "Work")
        TaskFile(dir).write(saved)
        assertEquals(saved, TaskFile(dir).read())
        TaskFile(dir).write(saved.delete("a").copy(lastTag = null))
        assertEquals(Saved(listOf(Task("b", "# Two", "Work", TaskState.IN_PROGRESS, 2000, 3000))), TaskFile(dir).read())
    }

    @Test fun aFileThatIsNotTasksIsRefusedNotReadAsEmpty() {
        for (text in listOf("not json", "[]", "{}", """{"tasks":{"a":{"text":"old"}},"lastTag":null}""", """{"tasks":[{"id":"a"}],"lastTag":null}""", """{"tasks":[],"lastTag":7}""")) {
            File(dir, "tasks.json").writeText(text)
            assertThrows(text, IOException::class.java) { TaskFile(dir).read() }
        }
    }
}
