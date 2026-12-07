package io.github.kvidzibo.pinote

import android.Manifest
import android.content.pm.PackageManager
import android.view.accessibility.AccessibilityNodeInfo
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.kvidzibo.pinote.ui.NOT_PAIRED
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ScreensTest : AppTest() {
    private val computer = FakeComputer()
    private val list = """{"ok":true,"tasks":[{"id":7,"text":"Water the plants","state":"active","tag":"Home"},{"id":9,"text":"Write the report","state":"in_progress","tag":null}],"tags":["Home","Work"]}"""
    private val key = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"

    private fun pair() = pair("pinote://pair?v=1&h=127.0.0.1&p=${computer.port}&k=$key&n=Desk")
    private fun ops() = computer.requests.map { it["op"]!!.jsonPrimitive.content }

    @After fun close() = computer.close()

    @Test fun startsNotPairedAndSaysWhichCheckACodeFailed() {
        await(NOT_PAIRED)
        screen.onNodeWithText("Scan the pairing code").assertExists()
        shot("not-paired")
        var answer: String? = null
        instrumentation.runOnMainSync { (instrumentation.targetContext.applicationContext as PinoteApp).model.pair("pinote://pair?v=2&h=127.0.0.1&p=5000&k=$key") { answer = it } }
        assertEquals("This code is for another version: update Pinote on the phone or the computer.", answer)
        screen.onNodeWithText(NOT_PAIRED).assertExists()
    }

    @Test fun keepsTagsSendsAndShowsTheTasks() {
        computer.answer = { if (it["op"]!!.jsonPrimitive.content == "list") list else """{"ok":true,"task":11,"duplicate":false}""" }
        pair()
        await("No notes waiting")
        screen.onNodeWithContentDescription("Send all").assertIsNotEnabled()
        // Before any refresh only "no tag" is offered.
        tap("Tasks")
        await("Not refreshed yet")
        tap("Refresh")
        await("As of")
        screen.onNodeWithText("Water the plants").assertExists()
        screen.onNodeWithText("In progress").assertExists()
        shot("tasks")

        tap("Notes")
        keep("Buy oat milk")
        screen.onNode(hasSetTextAction()).performTextReplacement("  Call the plumber\r\nabout the tap  ")
        tap("No tag")
        tap("Work")
        tap("Keep the note")
        await("Call the plumber\nabout the tap", substring = false)
        await("2 to send")
        shot("notes")
        tap("Send all")
        await("2 sent")
        await("No notes waiting")
        assertEquals(listOf("list", "add", "add", "list"), ops())
        assertEquals(listOf("null", "\"Work\""), computer.requests.filter { it["op"]!!.jsonPrimitive.content == "add" }.map { it["tag"].toString() })
    }

    @Test fun aNoteThatMayBeOnTheComputerIsCheckedByHand() {
        computer.answer = { """{"ok":false,"uncertain":true,"error":"This note may already be on the computer. Check there before sending it again."}""" }
        pair()
        keep("Maybe saved")
        keep("Waiting")
        tap("Send all")
        await("2 to check")
        await("To check on the computer")
        assertEquals(2, screen.onAllNodes(hasText("Sent to Desk", substring = true)).fetchSemanticsNodes().size)
        // Not sent again: the same ID only gets the same reply.
        screen.onNodeWithContentDescription("Send all").assertIsNotEnabled()
        shot("to-check")
        screen.onAllNodes(hasContentDescription("It is there"))[0].performClick()
        gone("Maybe saved")
        tap("It is not there")
        await("If the task is on the computer after all, this adds it a second time.")
        tap("Send it again")
        await("1 to send")
        // A new note: editable, and sent under a new ID.
        computer.answer = { """{"ok":true,"task":3,"duplicate":false}""" }
        tap("Edit")
        screen.onNode(hasSetTextAction() and hasAnyAncestor(isDialog())).performTextReplacement("Waiting no more")
        tap("Save")
        await("Waiting no more")
        tap("Send all")
        await("1 sent")
        val ids = computer.requests.filter { it["op"]!!.jsonPrimitive.content == "add" }.map { it["id"]!!.jsonPrimitive.content }
        assertEquals(3, ids.distinct().size)
        assertEquals("Waiting no more", computer.requests.last { it["op"]!!.jsonPrimitive.content == "add" }["text"]!!.jsonPrimitive.content)
    }

    @Test fun aRefusalAndALinkThatIsOffAreExplained() {
        computer.answer = { """{"ok":false,"error":"This tag no longer exists on the computer."}""" }
        pair()
        keep("Stays on the phone")
        tap("Send all")
        await("1 refused")
        screen.onNodeWithText("This tag no longer exists on the computer.").assertExists()
        computer.close()
        tap("Send all")
        await("The connection to Desk was refused.")
        await("1 not sent")
        screen.onNodeWithText("Stays on the phone").assertExists()
        shot("link-off")
        tap("Tasks")
        tap("Refresh")
        await("The connection to Desk was refused.")
    }

    @Test fun showsTheComputerAndUnpairs() {
        pair()
        keep("Kept through unpairing")
        tap("Computer")
        await("127.0.0.1:${computer.port}")
        screen.onNodeWithText("Desk").assertExists()
        shot("computer")
        tap("Unpair")
        screen.onNode(hasText("Unpair") and hasAnyAncestor(isDialog())).performClick()
        await(NOT_PAIRED)
        pair()
        tap("Notes")
        await("Kept through unpairing")
    }

    /** The system's permission dialog, answered through its own buttons: a fresh install has not been asked yet. */
    @Test fun theScannerAsksForTheCamera() {
        val context = instrumentation.targetContext
        fun refuse() {
            val ids = listOf("permission_deny_button", "permission_deny_and_dont_ask_again_button").map { "com.android.permissioncontroller:id/$it" }
            screen.waitUntil("the permission dialog is shown", 10_000) {
                val button = instrumentation.uiAutomation.rootInActiveWindow?.let { root -> ids.firstNotNullOfOrNull { root.findAccessibilityNodeInfosByViewId(it).firstOrNull() } }
                button?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true
            }
        }
        await(NOT_PAIRED)
        tap("Scan the pairing code")
        if (context.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            refuse()
            await("Pinote uses the camera only to read the pairing code")
            tap("Allow the camera")
            refuse()
            // Android no longer asks: the button leads to the system settings.
            await("Open the app's settings")
            shot("camera-refused")
            tap("Close")
            await(NOT_PAIRED)
            instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.CAMERA)
            tap("Scan the pairing code")
        }
        await("Point the camera at the code")
        shot("scanner")
        tap("Close")
        await(NOT_PAIRED)
    }
}
