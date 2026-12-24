package io.github.kvidzibo.pinote.ui

import android.accounts.AccountManager
import android.app.Activity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import io.github.kvidzibo.pinote.PinoteApp
import io.github.kvidzibo.pinote.backup.Copy
import java.text.DateFormat
import java.util.Date
import kotlinx.coroutines.launch

@Composable
internal fun BackupSheet(close: () -> Unit) {
    val backups = (LocalContext.current.applicationContext as PinoteApp).backups
    val scope = rememberCoroutineScope()
    var connecting by rememberSaveable { mutableStateOf<String?>(null) }
    var selected by remember { mutableStateOf<Copy?>(null) }
    val consent = rememberLauncherForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) { result ->
        val name = connecting
        if (result.resultCode == Activity.RESULT_OK && name != null) scope.launch { backups.consent(name, result.data) }
        else backups.fail("Drive access was not granted.")
    }
    val choose = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val name = result.data?.getStringExtra(AccountManager.KEY_ACCOUNT_NAME)
        if (result.resultCode == Activity.RESULT_OK && name != null) {
            connecting = name
            scope.launch { backups.connect(name) { consent.launch(IntentSenderRequest.Builder(it).build()) } }
        }
    }
    val idle = !backups.busy
    fun date(ms: Long) = DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.MEDIUM).format(Date(ms))
    Sheet(close, closable = idle) {
        Text("Google Drive backups", style = MaterialTheme.typography.titleLarge)
        val account = backups.account
        if (account == null) {
            Text("Save tasks, attached images and tags in Pinote’s private Drive folder. Google encrypts backups. Pairing details stay on this phone.")
            Text("Keep seven daily copies and four older weekly copies. You can restore from the same Google account on another phone.")
            Button({
                choose.launch(AccountManager.newChooseAccountIntent(null, null, arrayOf("com.google"), null, null, null, null))
            }, Modifier.fillMaxWidth(), enabled = idle) { Text("Connect Google account") }
        } else {
            Text(account)
            Text("Backups include attached images. Limit: 8 MiB per backup.")
            Text(if (backups.last == 0L) "No backup from this phone yet." else "Last backup: ${date(backups.last)}")
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("Back up daily when tasks change", Modifier.weight(1f))
                Switch(backups.daily, backups::schedule, Modifier.semantics { contentDescription = "Daily backups" }, enabled = idle)
            }
            Button(backups::backupNow, Modifier.fillMaxWidth(), enabled = idle) { Text("Back up now") }
            OutlinedButton(backups::loadHistory, Modifier.fillMaxWidth(), enabled = idle) { Text("Restore…") }
        }
        if (!idle) LinearProgressIndicator(Modifier.fillMaxWidth())
        backups.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        backups.notice?.let { Text(it) }
        if (account != null) {
            for (copy in backups.history.orEmpty()) {
                TextButton({ selected = copy }, enabled = idle) {
                    Text(date(copy.time.toEpochMilli()) + if (copy.safety) " · Before restore" else "")
                }
            }
            TextButton(backups::disconnect, enabled = idle) { Text("Disconnect account") }
        }
    }
    selected?.let { copy ->
        RestoreDialog(date(copy.time.toEpochMilli()), idle, dismiss = { selected = null }) { backups.restoreCopy(copy) }
    }
}

@Composable
internal fun RestoreDialog(date: String, idle: Boolean, dismiss: () -> Unit, restore: () -> Unit) {
    AlertDialog(dismiss, title = { Text("Replace all phone tasks?") },
        text = {
            Text("Restore $date? This permanently deletes phone-only live conversations, pending replies, and unsent drafts and photos. " +
                "The “Before restore” backup can’t recover them.\n\n" +
                "Pinote will first save your current tasks to Drive. Paired computers stay, but sent history is cleared.",
                Modifier.verticalScroll(rememberScrollState()))
        },
        confirmButton = { TextButton({ dismiss(); restore() }, enabled = idle) { Text("Restore") } },
        dismissButton = { TextButton(dismiss) { Text("Cancel") } })
}
