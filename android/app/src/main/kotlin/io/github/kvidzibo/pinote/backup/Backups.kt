package io.github.kvidzibo.pinote.backup

import android.accounts.Account
import android.app.PendingIntent
import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.edit
import com.google.android.gms.auth.api.identity.AuthorizationRequest
import com.google.android.gms.auth.api.identity.Identity
import com.google.android.gms.common.api.ApiException
import com.google.android.gms.common.api.Scope
import com.google.android.gms.tasks.Tasks
import io.github.kvidzibo.pinote.PinoteApp
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private const val JOB = 773
private const val SCOPE = "https://www.googleapis.com/auth/drive.appdata"

/** The sheet and the scheduled job share one operation at a time. Only the account name is persisted, never a token. */
internal class Backups(private val app: PinoteApp) {
    // A confirmed operation outlives its sheet, including rotation or a fresh launcher intent.
    private val actions = MainScope()
    fun backupNow() { actions.launch { backup() } }
    fun loadHistory() { actions.launch { list() } }
    fun restoreCopy(copy: Copy) { actions.launch { restore(copy) } }

    private val prefs = app.getSharedPreferences("drive", Context.MODE_PRIVATE)
    private val scheduler = app.getSystemService(JobScheduler::class.java)!!
    private val client = Identity.getAuthorizationClient(app)
    private val installation = prefs.getString("installation", null) ?: UUID.randomUUID().toString().also {
        prefs.edit { putString("installation", it) }
    }
    var account by mutableStateOf(prefs.getString("account", null)); private set
    var daily by mutableStateOf(scheduler.getPendingJob(JOB) != null); private set
    var last by mutableStateOf(prefs.getLong("last", 0)); private set
    var error by mutableStateOf(prefs.getString("error", null)); private set
    var busy by mutableStateOf(false); private set
    var history by mutableStateOf<List<Copy>?>(null); private set
    var notice by mutableStateOf<String?>(null); private set

    fun schedule(on: Boolean) {
        if (on) {
            val job = JobInfo.Builder(JOB, ComponentName(app, BackupJob::class.java))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPeriodic(TimeUnit.DAYS.toMillis(1)).setPersisted(true).build()
            if (scheduler.schedule(job) != JobScheduler.RESULT_SUCCESS) {
                fail("Android could not schedule daily backups.")
                return
            }
        } else scheduler.cancel(JOB)
        daily = on
    }

    fun disconnect() {
        schedule(false)
        account = null
        history = null
        notice = null
        last = 0
        fail(null)
        prefs.edit { remove("account").remove("last") }
    }

    fun fail(reason: String?) {
        error = reason
        prefs.edit { putString("error", reason) }
    }

    private suspend fun run(action: suspend () -> Unit) {
        if (busy) return
        busy = true
        notice = null
        try {
            action()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (e: BackupError) {
            fail(e.reason)
        } catch (_: Exception) {
            fail("Could not complete the Drive operation. Check your connection and try again.")
        } finally {
            busy = false
        }
    }

    private suspend fun authorize(name: String) = withContext(Dispatchers.IO) {
        val request = AuthorizationRequest.builder().setAccount(Account(name, "com.google"))
            .setRequestedScopes(listOf(Scope(SCOPE))).build()
        try {
            Tasks.await(client.authorize(request), 45, TimeUnit.SECONDS)
        } catch (e: java.util.concurrent.ExecutionException) {
            if ((e.cause as? ApiException)?.statusCode == 10)
                throw BackupError("This build needs an Android OAuth client for its signing key.")
            throw BackupError("Could not authorize Drive. Check Google Play services and reconnect.")
        }
    }

    suspend fun connect(name: String, resolve: (PendingIntent) -> Unit) = run {
        val result = authorize(name)
        val pending = result.pendingIntent
        if (pending != null) resolve(pending)
        else connected(name, result.accessToken)
    }

    suspend fun consent(name: String, intent: Intent?) = run {
        connected(name, client.getAuthorizationResultFromIntent(intent).accessToken)
    }

    private fun connected(name: String, token: String?) {
        if (token == null) throw BackupError("Drive access was not granted.")
        account = name
        prefs.edit { putString("account", name) }
        fail(null)
    }

    private suspend fun drive(): Drive {
        val name = account ?: throw BackupError("Connect a Google account first.")
        val token = authorize(name).accessToken ?: throw BackupError("Drive requires permission. Disconnect and reconnect.")
        return GoogleDrive(token)
    }

    suspend fun backup(automatic: Boolean = false) = run {
        if (automatic && !daily) return@run
        if (app.model.unreadable) throw BackupError("Cannot back up an unreadable database.")
        val drive = drive()
        val saved = app.model.snapshot()
        val copy = withContext(Dispatchers.IO) { Snapshots(drive, installation).backup(saved, automatic) }
        last = copy.time.toEpochMilli()
        prefs.edit { putLong("last", last) }
        history = null
        fail(null)
        if (!automatic) notice = "Backup saved."
    }

    private suspend fun list() = run {
        history = null
        val drive = drive()
        history = withContext(Dispatchers.IO) { drive.list() }
        fail(null)
        if (history.isNullOrEmpty()) notice = "No backups in this account."
    }

    private suspend fun restore(selected: Copy) = run {
        val model = app.model
        val before = model.snapshot()
        val drive = drive()
        val saved = withContext(Dispatchers.IO) { Snapshots(drive, installation).prepareRestore(selected, before) }
        if (!model.restore(before, saved)) throw BackupError("Tasks changed or could not be saved. Nothing restored. Try again.")
        history = null
        fail(null)
        notice = "Restored ${saved.tasks.size} tasks. Your previous tasks are saved in Drive."
    }
}

class BackupJob : JobService() {
    private val scope = MainScope()
    private var work: Job? = null

    override fun onStartJob(params: JobParameters): Boolean {
        work = scope.launch {
            (application as PinoteApp).backups.backup(automatic = true)
            jobFinished(params, false)
        }
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        work?.cancel()
        return true
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }
}
