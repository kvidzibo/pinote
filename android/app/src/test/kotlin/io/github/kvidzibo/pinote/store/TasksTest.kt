package io.github.kvidzibo.pinote.store

import java.io.File
import java.io.IOException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class TasksTest {
    @Test fun theFirstTextAddsTheTaskAndLaterTextUpdatesIt() {
        val saved = Saved().put(1, "# Buy", "Home", 1000).put(1, "# Buy milk", "Home", 2000)
        assertEquals(listOf(Task(1, "# Buy milk", "Home", TaskState.OPEN, 1000, 2000)), saved.tasks)
        // The same text again is not a change.
        assertEquals(saved, saved.put(1, "# Buy milk", "Home", 3000))
        assertEquals(saved, saved.setState(1, TaskState.OPEN, 3000).delete(2))
        assertEquals(Task(1, "# Buy milk", "Home", TaskState.DONE, 1000, 3000), saved.setState(1, TaskState.DONE, 3000).tasks.single())
    }

    @Test fun theFileOfTheVersionsBeforeIsReadOrRefusedNotReadAsEmpty() {
        val file = File.createTempFile("tasks", ".json")
        try {
            // Numbered in their order, since the UUIDs they had are not numbers.
            file.writeText("""{"lastTag":"Work","tasks":[{"id":"b","text":"# One\n- \"two\"","tag":null,"state":"OPEN","created":1000,"updated":2000},{"id":"a","text":"# Two","tag":null,"state":"DONE","created":1,"updated":1}]}""")
            assertEquals(Saved(listOf(Task(1, "# One\n- \"two\"", null, TaskState.OPEN, 1000, 2000), Task(2, "# Two", null, TaskState.DONE, 1, 1)), "Work"), readOldTasks(file))
            val one = """{"id":"a","text":"# One","tag":null,"state":"OPEN","created":1,"updated":1}"""
            for (text in listOf(
                "not json", "[]", "{}", """{"tasks":{"a":{"text":"old"}},"lastTag":null}""", """{"tasks":[{"id":"a"}],"lastTag":null}""", """{"tasks":[],"lastTag":7}""", """{"tasks":[]}""",
                """{"tasks":[],"lastTag":null}{"tasks":[]}""", "{\"tasks\":[],\"lastTag\":null}\u0000{}", """{"tasks":[],"lastTag":null} // more""", """{tasks:[],lastTag:null}""",
                """{"tasks":[],"lastTag":"Work\q"}""", """{"tasks":[$one,$one],"lastTag":null}""", """{"tasks":[${one.replace("\"created\":1", "\"created\":9223372036854775808")}],"lastTag":null}""",
            )) {
                file.writeText(text)
                assertThrows(text, IOException::class.java) { readOldTasks(file) }
            }
        } finally {
            file.delete()
        }
        assertNull(readOldTasks(file))
    }
}
