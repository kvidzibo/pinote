package io.github.kvidzibo.pinote

import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import io.github.kvidzibo.pinote.ui.App

private const val TASK = "task"

class MainActivity : ComponentActivity() {
    private val model get() = (application as PinoteApp).model

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge(SystemBarStyle.dark(Color.TRANSPARENT), SystemBarStyle.dark(Color.TRANSPARENT))
        val model = model
        // Every launch starts a new task; a rotation keeps the one being written, and so does a return to the app
        // after Android closed it in the background.
        if (savedInstanceState == null) model.next() else savedInstanceState.getString(TASK)?.let(model::reopen)
        setContent { App(model) }
    }

    /** The launcher brings the app back: that is a launch too. Returning from another app is not, and keeps the task. */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        model.next()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString(TASK, model.id)
    }

    /** Leaving the screen saves at once what a pause in typing would save. */
    override fun onStop() {
        super.onStop()
        model.save()
    }
}
