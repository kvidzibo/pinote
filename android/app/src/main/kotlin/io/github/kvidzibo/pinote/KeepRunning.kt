package io.github.kvidzibo.pinote

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo

private const val CHANNEL = "running"

/**
 * Keeps the app running in the background, and with it the screen it shows, so that the launcher brings it back at
 * once instead of starting it anew. Only a foreground service keeps Android from ending the process. The app does not
 * ask to post notifications, so its notification is not shown: the app is listed among the active apps instead.
 *
 * The setting is whether [Boot] is enabled: Android keeps that through updates, and the receiver needs nothing more.
 */
class KeepRunning : Service() {
    override fun onBind(intent: Intent?) = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        getSystemService(NotificationManager::class.java)
            .createNotificationChannel(NotificationChannel(CHANNEL, "Running in the background", NotificationManager.IMPORTANCE_MIN))
        val notice = Notification.Builder(this, CHANNEL).setSmallIcon(R.drawable.ic_launcher_monochrome).setContentTitle("Pinote is ready").build()
        startForeground(1, notice, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        return START_STICKY
    }

    companion object {
        fun isOn(context: Context) =
            context.packageManager.getComponentEnabledSetting(ComponentName(context, Boot::class.java)) == PackageManager.COMPONENT_ENABLED_STATE_ENABLED

        fun set(context: Context, on: Boolean) {
            context.packageManager.setComponentEnabledSetting(
                ComponentName(context, Boot::class.java),
                if (on) PackageManager.COMPONENT_ENABLED_STATE_ENABLED else PackageManager.COMPONENT_ENABLED_STATE_DEFAULT,
                PackageManager.DONT_KILL_APP,
            )
            if (on) start(context) else context.stopService(Intent(context, KeepRunning::class.java))
        }

        /** Also when it runs already: what ended it, such as a stop from the list of active apps, is undone by a launch. */
        fun start(context: Context) {
            context.startForegroundService(Intent(context, KeepRunning::class.java))
        }
    }
}

/** Starts [KeepRunning] when the phone has started and when the app was updated, which ends its process. */
class Boot : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) KeepRunning.start(context)
    }
}
