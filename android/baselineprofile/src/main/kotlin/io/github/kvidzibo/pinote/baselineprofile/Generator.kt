package io.github.kvidzibo.pinote.baselineprofile

import androidx.benchmark.macro.MacrobenchmarkScope
import androidx.benchmark.macro.junit4.BaselineProfileRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Until
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

private const val PACKAGE = "io.github.kvidzibo.pinote"

/** What the app runs at the start and while a task is written: compiled ahead of time on the phone. */
@RunWith(AndroidJUnit4::class)
class Generator {
    @get:Rule
    val rule = BaselineProfileRule()

    /** From the launcher to the editor ready for typing. Its classes also come first in the APK. */
    @Test
    fun start() = rule.collect(PACKAGE, maxIterations = 5, includeInStartupProfile = true) { open() }

    /** A task written with the editing rules and styling, then found in the list. */
    @Test
    fun write() = rule.collect(PACKAGE, maxIterations = 5) {
        open()
        device.executeShellCommand("input text Profile")
        device.pressEnter()
        device.executeShellCommand("input text **first**")
        device.pressEnter()
        device.executeShellCommand("input text second:")
        device.pressEnter()
        device.executeShellCommand("input text nested")
        check(device.wait(Until.hasObject(By.textContains("nested")), 5_000)) { "The text was not typed" }
        device.findObject(By.desc("Tasks")).click()
        // Search is on the list only: the editor, which also holds the title, is gone by then.
        check(device.wait(Until.hasObject(By.desc("Search")), 5_000)) { "The list did not open" }
        check(device.hasObject(By.textContains("Profile"))) { "The task is not in the list" }
        device.pressBack()
    }

    private fun MacrobenchmarkScope.open() {
        pressHome()
        startActivityAndWait()
        check(device.wait(Until.hasObject(By.desc("Task")), 5_000)) { "The editor did not appear" }
    }
}
