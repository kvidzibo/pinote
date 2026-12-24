package io.github.kvidzibo.pinote

import android.os.Build
import androidx.activity.compose.setContent
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ActivityScenario
import io.github.kvidzibo.pinote.ui.RestoreDialog
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class RestoreDialogTest {
    @get:Rule val screen = createEmptyComposeRule()

    @Test fun warnsBeforeRestoreAndCancelNeverStartsIt() {
        check(Build.HARDWARE == "ranchu") { "These tests run on an emulator only" }
        val open = mutableStateOf(true)
        var restores = 0
        ActivityScenario.launch(MainActivity::class.java).use { activity ->
            activity.onActivity { host ->
                host.setContent {
                    if (open.value) RestoreDialog("Nov 1", idle = true, dismiss = { open.value = false }) { restores++ }
                }
            }
            for (warning in listOf("Replace all phone tasks?", "Restore Nov 1?", "permanently deletes phone-only live conversations",
                "pending replies", "unsent drafts and photos", "“Before restore” backup can’t recover them",
                "save your current tasks to Drive", "Paired computers stay, but sent history is cleared")) {
                screen.onNodeWithText(warning, substring = true).assertExists()
            }
            screen.onNodeWithText("Cancel").performClick()
            screen.onNodeWithText("Restore").assertDoesNotExist()
            screen.runOnIdle {
                assertEquals(0, restores)
                open.value = true
            }
            screen.onNodeWithText("Restore").performClick()
            screen.runOnIdle { assertEquals(1, restores) }
        }
    }
}
