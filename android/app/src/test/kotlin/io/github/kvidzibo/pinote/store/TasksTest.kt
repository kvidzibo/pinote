package io.github.kvidzibo.pinote.store

import java.io.File
import java.io.IOException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class TasksTest {
    @Test fun theFirstTextAddsTheTaskAndLaterTextUpdatesIt() {
        val saved = Saved().put("a", "# Buy", "Home", 1000).put("a", "# Buy milk", "Home", 2000)
        assertEquals(listOf(Task("a", "# Buy milk", "Home", TaskState.OPEN, 1000, 2000)), saved.tasks)
        // The same text again is not a change.
        assertEquals(saved, saved.put("a", "# Buy milk", "Home", 3000))
        assertEquals(saved, saved.setState("a", TaskState.OPEN, 3000).delete("b"))
        assertEquals(Task("a", "# Buy milk", "Home", TaskState.DONE, 1000, 3000), saved.setState("a", TaskState.DONE, 3000).tasks.single())
    }

    @Test fun theFileOfTheVersionsBeforeIsReadOrRefusedNotReadAsEmpty() {
        val file = File.createTempFile("tasks", ".json")
        try {
            file.writeText("""{"lastTag":"Work","tasks":[{"id":"a","text":"# One\n- \"two\"","tag":null,"state":"OPEN","created":1000,"updated":2000}]}""")
            assertEquals(Saved(listOf(Task("a", "# One\n- \"two\"", null, TaskState.OPEN, 1000, 2000)), "Work"), readOldTasks(file))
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
