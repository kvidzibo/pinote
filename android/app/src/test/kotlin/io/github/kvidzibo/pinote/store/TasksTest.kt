package io.github.kvidzibo.pinote.store

import org.junit.Assert.assertEquals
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
}
