package io.github.kvidzibo.pinote

import android.Manifest
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import androidx.compose.runtime.mutableStateMapOf
import androidx.core.content.edit
import io.github.kvidzibo.pinote.editor.title
import java.time.Instant
import java.time.ZoneId

private const val CHANNEL = "reminders"
private const val DUE = "due"
private const val FIRE = "fire"
private const val DISMISS = "dismiss"
internal const val REMINDER_TASK = "reminderTask"

enum class Snooze(val label: String) {
    HOUR("1 hour"), THREE_HOURS("3 hours"), TOMORROW("Tomorrow");

    fun next(due: Instant, now: Instant, zone: ZoneId): Instant = when (this) {
        HOUR -> now.plusSeconds(3600)
        THREE_HOURS -> now.plusSeconds(10800)
        TOMORROW -> now.atZone(zone).toLocalDate().plusDays(1).atTime(due.atZone(zone).toLocalTime()).atZone(zone).toInstant()
    }
}

class Reminders(private val app: PinoteApp, private val storage: String = CHANNEL) {
    private val alarms = app.getSystemService(AlarmManager::class.java)
    private val notices = app.getSystemService(NotificationManager::class.java)
    private val prefs = app.getSharedPreferences(storage, Context.MODE_PRIVATE)
    // Positive while scheduled, negative while the notification offers snooze actions.
    private val entries = mutableStateMapOf<Long, Long>().apply {
        for ((id, value) in prefs.all) put(id.toLong(), value as Long)
    }

    fun scheduled(id: Long) = entries[id]?.takeIf { it > 0 }

    private fun action(id: Long, due: Long, name: String, exact: Boolean = false): PendingIntent {
        val intent = Intent(app, ReminderReceiver::class.java).setAction(name).setIdentifier("$storage:$id:$due")
            .putExtra(REMINDER_TASK, id).putExtra(DUE, due)
        return PendingIntent.getBroadcast(app, if (exact) 1 else 0, intent, PendingIntent.FLAG_IMMUTABLE)
    }

    private fun arm(id: Long, due: Long) {
        // Revoking exact access removes exact alarms without a broadcast. Keep an independent fallback.
        alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, due, action(id, due, FIRE))
        if (alarms.canScheduleExactAlarms())
            alarms.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, due, action(id, due, FIRE, exact = true))
    }

    private fun disarm(id: Long, due: Long) {
        alarms.cancel(action(id, due, FIRE))
        alarms.cancel(action(id, due, FIRE, exact = true))
    }

    fun cancel(id: Long) {
        val old = entries.remove(id) ?: return
        prefs.edit { remove(id.toString()) }
        if (old > 0) disarm(id, old)
        else notices.cancel(id.toString(), 0)
    }

    fun schedule(id: Long, due: Long) {
        cancel(id)
        entries[id] = due
        prefs.edit { putLong(id.toString(), due) }
        arm(id, due)
    }

    fun restore() {
        if (app.model.unreadable || entries.isEmpty()) return
        val visible = notices.activeNotifications.map { it.tag }.toSet()
        for ((id, at) in entries.toMap()) {
            if (app.model.reminderTask(id) == null) cancel(id)
            else if (at > 0) arm(id, at)
            else if (id.toString() !in visible) cancel(id)
        }
    }

    fun receive(intent: Intent) {
        if (app.model.unreadable) return
        val id = intent.getLongExtra(REMINDER_TASK, 0)
        val due = intent.getLongExtra(DUE, 0)
        val task = app.model.reminderTask(id) ?: return cancel(id)
        if (intent.action == FIRE) {
            if (scheduled(id) != due) return
            if (app.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED || !enabled()) return cancel(id)
            val open = Intent(app, MainActivity::class.java).setIdentifier("$id:$due").putExtra(REMINDER_TASK, id)
            val notice = Notification.Builder(app, CHANNEL).setSmallIcon(R.drawable.ic_launcher_monochrome)
                .setContentTitle(title(task.text).ifEmpty { "Untitled" }).setContentText("Snooze reminder")
                .setCategory(Notification.CATEGORY_REMINDER).setAutoCancel(true)
                .setContentIntent(PendingIntent.getActivity(app, 0, open, PendingIntent.FLAG_IMMUTABLE))
                .setDeleteIntent(action(id, due, DISMISS))
            for (choice in Snooze.entries) notice.addAction(Notification.Action.Builder(null, choice.label, action(id, due, choice.name)).build())
            disarm(id, due)
            entries[id] = -due
            prefs.edit { putLong(id.toString(), -due) }
            notices.notify(id.toString(), 0, notice.build())
        } else if (entries[id] == -due) {
            val choice = if (intent.action == DISMISS) Snooze.HOUR else Snooze.entries.find { it.name == intent.action } ?: return
            schedule(id, choice.next(Instant.ofEpochMilli(due), Instant.now(), ZoneId.systemDefault()).toEpochMilli())
        }
    }

    fun enabled(): Boolean {
        notices.createNotificationChannel(NotificationChannel(CHANNEL, "Reminders", NotificationManager.IMPORTANCE_HIGH))
        return notices.areNotificationsEnabled() && notices.getNotificationChannel(CHANNEL).importance != NotificationManager.IMPORTANCE_NONE
    }
}

class ReminderReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val reminders = (context.applicationContext as PinoteApp).reminders
        when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED,
            AlarmManager.ACTION_SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED -> reminders.restore()
            FIRE, DISMISS, in Snooze.entries.map { it.name } -> reminders.receive(intent)
        }
    }
}
