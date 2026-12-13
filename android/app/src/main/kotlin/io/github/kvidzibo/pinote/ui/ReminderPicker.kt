package io.github.kvidzibo.pinote.ui

import android.Manifest
import android.app.AlarmManager
import android.app.DatePickerDialog
import android.app.TimePickerDialog
import android.content.pm.PackageManager
import android.text.format.DateFormat
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import io.github.kvidzibo.pinote.PinoteApp
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

internal fun reminderTime(due: Long): String = Instant.ofEpochMilli(due).atZone(ZoneId.systemDefault())
    .format(DateTimeFormatter.ofLocalizedDateTime(FormatStyle.SHORT))

internal fun Model.pickReminder(task: Long) {
    save()
    if (all.any { it.id == task }) pickingReminder = task
}

@Composable
internal fun ReminderItems(model: Model, id: Long, close: () -> Unit) {
    val reminders = (LocalContext.current.applicationContext as PinoteApp).reminders
    val due = reminders.scheduled(id)
    DropdownMenuItem({ Text(if (due == null) "Set reminder…" else "Change reminder…") }, {
        close()
        model.pickReminder(id)
    })
    if (due != null) {
        val time = reminderTime(due)
        DropdownMenuItem({ Text("Cancel reminder\n$time") }, { close(); reminders.cancel(id) })
    }
}

@Composable
internal fun ReminderPicker(model: Model, id: Long) {
    val context = LocalContext.current
    val reminders = (context.applicationContext as PinoteApp).reminders
    val zone = ZoneId.systemDefault()
    val initial = (reminders.scheduled(id)?.let(Instant::ofEpochMilli) ?: Instant.now().plusSeconds(3600)).atZone(zone)
    var date by rememberSaveable(id) { mutableStateOf<LocalDate?>(null) }
    var allowed by rememberSaveable(id) { mutableStateOf(context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) }
    fun close() { model.pickingReminder = null }
    fun blocked() {
        close()
        model.message = "Allow reminder notifications in Android settings first."
    }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { if (it) allowed = true else blocked() }
    if (!allowed) {
        LaunchedEffect(id) { permission.launch(Manifest.permission.POST_NOTIFICATIONS) }
        return
    }
    DisposableEffect(id, date) {
        val day = date
        val dialog = if (day == null) {
            DatePickerDialog(context, { _, y, m, d -> date = LocalDate.of(y, m + 1, d) }, initial.year, initial.monthValue - 1, initial.dayOfMonth)
                .apply { datePicker.minDate = System.currentTimeMillis() }
        } else {
            TimePickerDialog(context, { _, h, m ->
                val due = day.atTime(h, m).atZone(zone)
                close()
                when {
                    due.toLocalDateTime() != day.atTime(h, m) -> model.message = "That local time does not exist. Choose another time."
                    !due.toInstant().isAfter(Instant.now()) -> model.message = "Choose a future reminder time."
                    !reminders.enabled() -> blocked()
                    else -> {
                        reminders.schedule(id, due.toInstant().toEpochMilli())
                        if (!context.getSystemService(AlarmManager::class.java).canScheduleExactAlarms())
                            Toast.makeText(context, "Reminder set. For precise timing, allow Alarms & reminders in Android settings.", Toast.LENGTH_LONG).show()
                    }
                }
            }, initial.hour, initial.minute, DateFormat.is24HourFormat(context))
        }
        dialog.setOnCancelListener { close() }
        dialog.show()
        onDispose { dialog.dismiss() }
    }
}
