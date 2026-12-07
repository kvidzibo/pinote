package io.github.kvidzibo.pinote

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import io.github.kvidzibo.pinote.ui.App

class MainActivity : ComponentActivity() {
    private val model get() = (application as PinoteApp).model

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val model = model
        setContent { App(model) }
    }

    /** Leaving the screen ends a "Send all" after the note in progress. A rotation is not leaving. */
    override fun onStop() {
        super.onStop()
        if (!isChangingConfigurations) model.stop()
    }
}
