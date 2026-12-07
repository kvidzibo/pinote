package io.github.kvidzibo.pinote

import android.app.Application
import io.github.kvidzibo.pinote.link.KeystoreVault
import io.github.kvidzibo.pinote.ui.Model

/** Holds the one [Model] of the process: a request under way outlives the activity that started it. */
class PinoteApp : Application() {
    /** The emulator tests put a model with its own directory here before they start the activity. */
    lateinit var model: Model

    override fun onCreate() {
        super.onCreate()
        model = Model(filesDir, KeystoreVault)
    }
}
