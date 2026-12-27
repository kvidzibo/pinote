package io.github.kvidzibo.pinote

import android.app.Application
import io.github.kvidzibo.pinote.backup.Backups
import io.github.kvidzibo.pinote.ui.Model

/** Holds the one [Model] of the process: a save under way outlives the activity that asked for it. */
class PinoteApp : Application() {
    /** The emulator tests put a model with its own directory here before they start the activity. */
    lateinit var model: Model
    internal val backups by lazy { Backups(this) }

    internal lateinit var reminders: Reminders

    override fun onCreate() {
        super.onCreate()
        reminders = Reminders(this)
        model = Model(filesDir, getSharedPreferences("options", MODE_PRIVATE), cancelReminder = reminders::cancel)
    }
}
