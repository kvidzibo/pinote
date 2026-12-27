package io.github.kvidzibo.pinote

import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.ui.text.TextRange
import io.github.kvidzibo.pinote.ui.App
import io.github.kvidzibo.pinote.ui.Screen

private const val TASK = "task"
private const val NEW_TASK = "newTask"
private const val SCREEN = "screen"
private const val FROM = "from"
private const val TO = "to"

class MainActivity : ComponentActivity() {
    private val model get() = (application as PinoteApp).model

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge(SystemBarStyle.dark(Color.TRANSPARENT), SystemBarStyle.dark(Color.TRANSPARENT))
        val reminders = (application as PinoteApp).reminders
        if (savedInstanceState == null) reminders.opened(intent)
        reminders.restore()
        val model = model
        // Every launch starts a new task; a rotation keeps the one being written, and so does a return to the app
        // after Android closed it in the background.
        if (savedInstanceState == null) {
            // A restored activity can still receive its pending camera result. A fresh launch cannot.
            cacheDir.resolve("shots").listFiles()?.forEach { it.delete() }
            launch(intent)
        } else model.reopen(
            savedInstanceState.getLong(TASK), savedInstanceState.getBoolean(NEW_TASK),
            Screen.valueOf(savedInstanceState.getString(SCREEN) ?: Screen.EDITOR.name),
            TextRange(savedInstanceState.getInt(FROM), savedInstanceState.getInt(TO)),
        )
        setContent { App(model) }
        if (KeepRunning.isOn(this)) KeepRunning.start(this)
    }

    /** The launcher brings the app back: that is a launch too. Returning from another app is not, and keeps the task. */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        (application as PinoteApp).reminders.opened(intent)
        launch(intent)
    }

    private fun launch(intent: Intent) {
        model.pickingReminder = null
        val id = intent.getLongExtra(REMINDER_TASK, 0)
        if (id == 0L) return model.next()
        if (id == model.id) return model.showCurrentTask()
        model.save()
        val task = model.reminderTask(id) ?: return model.next()
        model.open(task)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putLong(TASK, model.id)
        outState.putBoolean(NEW_TASK, model.newTask)
        outState.putString(SCREEN, model.screen.name)
        outState.putInt(FROM, model.editor.selection.start)
        outState.putInt(TO, model.editor.selection.end)
    }

    override fun onStart() {
        super.onStart()
        model.foreground(true)
    }

    /** Leaving the screen saves at once what a pause in typing would save. */
    override fun onStop() {
        super.onStop()
        model.foreground(false)
        model.leave()
    }
}
