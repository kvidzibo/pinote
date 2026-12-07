package io.github.kvidzibo.pinote.ui

import androidx.activity.compose.BackHandler
import androidx.annotation.DrawableRes
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.PlainTooltip
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TooltipAnchorPosition
import androidx.compose.material3.TooltipBox
import androidx.compose.material3.TooltipDefaults
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.material3.rememberTooltipState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.github.kvidzibo.pinote.R
import io.github.kvidzibo.pinote.link.normalise
import io.github.kvidzibo.pinote.link.textProblem
import io.github.kvidzibo.pinote.store.NoteState
import io.github.kvidzibo.pinote.store.Pairing
import java.text.DateFormat
import java.util.Date

private enum class Tab(val label: String, @DrawableRes val icon: Int) {
    NOTES("Notes", R.drawable.ic_notes), TASKS("Tasks", R.drawable.ic_tasks), COMPUTER("Computer", R.drawable.ic_computer),
}

private fun time(at: Long): String = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(at))

@Composable
fun App(model: Model) {
    val context = LocalContext.current
    MaterialTheme(if (isSystemInDarkTheme()) dynamicDarkColorScheme(context) else dynamicLightColorScheme(context)) {
        var scanning by rememberSaveable { mutableStateOf(false) }
        var tab by rememberSaveable { mutableStateOf(Tab.NOTES) }
        val pairing = model.pairing
        Surface(Modifier.fillMaxSize()) {
            when {
                model.unreadable -> Explained("The notes saved on this phone cannot be read, so Pinote shows and changes nothing. Reinstalling the app removes them.")
                !model.loaded -> {}
                scanning -> {
                    BackHandler { scanning = false }
                    Scanner(model) { scanning = false }
                }
                // With why the saved pairing could not be read or changed, if that is what happened.
                pairing == null -> Explained(listOfNotNull(model.notesMessage, NOT_PAIRED).joinToString("\n\n")) {
                    Button({ scanning = true }) {
                        Icon(painterResource(R.drawable.ic_scan), null)
                        Spacer(Modifier.width(8.dp))
                        Text("Scan the pairing code")
                    }
                }
                else -> Scaffold(bottomBar = {
                    NavigationBar {
                        for (each in Tab.entries) NavigationBarItem(each == tab, { tab = each }, { Icon(painterResource(each.icon), null) }, label = { Text(each.label) })
                    }
                }) { bars ->
                    // The keyboard takes its room from the screen above it, so "Send all" stays in reach while typing.
                    Box(Modifier.padding(bars).consumeWindowInsets(bars).imePadding().fillMaxSize()) {
                        when (tab) {
                            Tab.NOTES -> NotesScreen(model)
                            Tab.TASKS -> TasksScreen(model)
                            Tab.COMPUTER -> ComputerScreen(model, pairing) { scanning = true }
                        }
                    }
                }
            }
        }
    }
}

/** One explanation, centred, and what can be done about it. */
@Composable
fun Explained(text: String, action: @Composable () -> Unit = {}) {
    Column(Modifier.fillMaxSize().safeDrawingPadding().padding(24.dp), Arrangement.spacedBy(24.dp, Alignment.CenterVertically), Alignment.CenterHorizontally) {
        Text(text, style = MaterialTheme.typography.bodyLarge)
        action()
    }
}

/** An action as an icon, named for screen readers and by a tooltip on a long press. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun IconAction(@DrawableRes icon: Int, name: String, enabled: Boolean = true, filled: Boolean = false, onClick: () -> Unit) {
    TooltipBox(TooltipDefaults.rememberTooltipPositionProvider(TooltipAnchorPosition.Above), { PlainTooltip { Text(name) } }, rememberTooltipState()) {
        if (filled) FilledIconButton(onClick, enabled = enabled) { Icon(painterResource(icon), name) }
        else IconButton(onClick, enabled = enabled) { Icon(painterResource(icon), name) }
    }
}

@Composable
private fun Message(text: String?) {
    if (text != null) Card(Modifier.fillMaxWidth()) {
        Text(text, Modifier.padding(12.dp), style = MaterialTheme.typography.bodyMedium)
    }
}

/** A list that shows its top when a new message arrives there: a list keeps its place when an item is put before it. */
@Composable
private fun rememberTopWhenSaid(message: String?): LazyListState {
    val list = rememberLazyListState()
    LaunchedEffect(message) { if (message != null) list.scrollToItem(0) }
    return list
}

/** A text cut after six lines, in full after a tap: a note to check must be readable to the end. */
@Composable
private fun LongText(text: String) {
    var whole by rememberSaveable(text) { mutableStateOf(false) }
    var cut by remember(text) { mutableStateOf(false) }
    Text(
        text, if (cut || whole) Modifier.clickable(onClickLabel = if (whole) "Show less" else "Show all") { whole = !whole } else Modifier,
        maxLines = if (whole) Int.MAX_VALUE else 6, overflow = TextOverflow.Ellipsis, onTextLayout = { if (!whole) cut = it.hasVisualOverflow },
    )
}

@Composable
private fun Heading(text: String) = Text(text, Modifier.padding(top = 8.dp).semantics { heading() }, style = MaterialTheme.typography.titleSmall)

@Composable
private fun TagChooser(tag: String?, tags: List<String>, modifier: Modifier = Modifier, onPick: (String?) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box(modifier) {
        TextButton({ open = true }) {
            Text(tag ?: "No tag", maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
            Icon(painterResource(R.drawable.ic_down), "Choose a tag")
        }
        DropdownMenu(open, { open = false }) {
            // The tags of the last refresh. One chosen earlier and deleted since stays on the note until another is
            // picked: the computer says so when the note is sent.
            for (each in listOf(null) + tags)
                DropdownMenuItem({ Text(each ?: "No tag") }, { open = false; onPick(each) })
        }
    }
}

@Composable
private fun NotesScreen(model: Model) {
    val tags = model.cached?.lists?.tags ?: emptyList()
    val toCheck = model.rows.filter { it.state == NoteState.TO_CHECK }
    val toSend = model.rows.filter { it.state != NoteState.TO_CHECK }
    var problem by remember { mutableStateOf<String?>(null) }
    // By ID and saved, so that a rotation keeps the dialog and what was typed into it.
    var editing by rememberSaveable { mutableStateOf<String?>(null) }
    var notThere by rememberSaveable { mutableStateOf<String?>(null) }
    val draft = model.draft
    BoxWithConstraints(Modifier.fillMaxSize()) {
    // In a short window, as above the keyboard, the editor leaves room for the buttons below it.
    val editor = (maxHeight - 120.dp).coerceIn(64.dp, 160.dp)
    Column(Modifier.fillMaxSize()) {
        OutlinedTextField(
            draft.text, { problem = null; model.type(draft.copy(text = it)) }, Modifier.fillMaxWidth().padding(horizontal = 16.dp).padding(top = 8.dp).heightIn(max = editor),
            label = { Text("Note") }, isError = problem != null, supportingText = problem?.let { { Text(it) } },
        )
        Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            TagChooser(draft.tag, tags, Modifier.weight(1f)) { model.type(draft.copy(tag = it)) }
            IconAction(R.drawable.ic_add, "Keep the note", enabled = draft.text.isNotBlank() && !model.keeping, filled = true) { model.keep { problem = it } }
        }
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), rememberTopWhenSaid(model.notesMessage), contentPadding = PaddingValues(horizontal = 16.dp, vertical = 4.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            model.notesMessage?.let { item("message") { Message(it) } }
            if (toCheck.isNotEmpty()) item("check") { Heading("To check on the computer") }
            items(toCheck, { it.note.id }) { NoteCard(it, model, { editing = it.note.id }, { notThere = it.note.id }) }
            if (toSend.isNotEmpty()) item("send") { Heading("To send") }
            items(toSend, { it.note.id }) { NoteCard(it, model, { editing = it.note.id }, { notThere = it.note.id }) }
        }
        Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(
                when {
                    model.stopping -> "Stopping after this note"
                    model.sending -> "Sending · ${toSend.size} left"
                    else -> listOf(toSend.size to "to send", toCheck.size to "to check").filter { it.first > 0 }.joinToString(" · ") { "${it.first} ${it.second}" }.ifEmpty { "No notes waiting" }
                },
                Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium,
            )
            if (model.sending) IconAction(R.drawable.ic_stop, "Stop", enabled = !model.stopping, filled = true, onClick = model::stop)
            else IconAction(R.drawable.ic_send, "Send all", enabled = toSend.isNotEmpty() && !model.busy, filled = true, onClick = model::sendAll)
        }
    }
    }
    editing?.let { id ->
        // The note as it was when the dialog opened: if it has changed since, saving says so.
        val row = remember(id) { model.rows.firstOrNull { it.note.id == id } } ?: return@let
        var text by rememberSaveable(id) { mutableStateOf(row.note.text) }
        var tag by rememberSaveable(id) { mutableStateOf(row.note.tag) }
        val refused = textProblem(normalise(text))
        AlertDialog(
            { editing = null },
            confirmButton = { TextButton({ model.edit(row.note.id, text, tag); editing = null }, enabled = refused == null) { Text("Save") } },
            dismissButton = { TextButton({ editing = null }) { Text("Cancel") } },
            title = { Text("Edit the note") },
            text = {
                Column {
                    OutlinedTextField(text, { text = it }, Modifier.fillMaxWidth().heightIn(max = 240.dp), isError = refused != null, supportingText = refused?.let { { Text(it.text()) } })
                    TagChooser(tag, tags) { tag = it }
                }
            },
        )
    }
    notThere?.let { id ->
        AlertDialog(
            { notThere = null },
            confirmButton = { TextButton({ model.isNotThere(id); notThere = null }) { Text("Send it again") } },
            dismissButton = { TextButton({ notThere = null }) { Text("Cancel") } },
            text = { Text("If the task is on the computer after all, this adds it a second time.") },
        )
    }
}

@Composable
private fun NoteCard(row: Row, model: Model, onEdit: () -> Unit, onNotThere: () -> Unit) {
    val note = row.note
    Card(Modifier.fillMaxWidth()) {
        Row(Modifier.padding(start = 12.dp, top = 8.dp, bottom = 8.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f), Arrangement.spacedBy(2.dp)) {
                LongText(note.text)
                note.tag?.let { Text(it, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary) }
                val sent = note.sentAt?.let { " · ${time(it)}" } ?: ""
                val status = when {
                    row.sending -> "Sending"
                    row.state == NoteState.SENT_NO_REPLY -> "Sent, no reply$sent"
                    row.state == NoteState.TO_CHECK -> "Sent to ${note.sentTo?.name?.ifEmpty { null } ?: "the computer"}$sent"
                    else -> null
                }
                status?.let { Text(it, style = MaterialTheme.typography.labelMedium) }
                // Why a note is to be checked, or the computer's refusal of a note that is to send. A note that is
                // to be checked only because of a new scan says that, whatever the old computer last answered.
                val why = if (row.state == NoteState.TO_CHECK && note.state != NoteState.TO_CHECK) NO_ANSWER_BEFORE_PAIRING else note.message
                if (!row.sending) why?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
            }
            when {
                row.sending -> CircularProgressIndicator(Modifier.padding(12.dp).size(24.dp))
                row.state == NoteState.TO_SEND -> IconAction(R.drawable.ic_edit, "Edit", onClick = onEdit)
                else -> {
                    IconAction(R.drawable.ic_check, "It is there") { model.isThere(note.id) }
                    IconAction(R.drawable.ic_close, "It is not there", onClick = onNotThere)
                }
            }
        }
    }
}

@Composable
private fun TasksScreen(model: Model) {
    val cached = model.cached
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(cached?.let { "As of ${time(it.at)}" } ?: "Not refreshed yet", Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
            if (model.refreshing) CircularProgressIndicator(Modifier.padding(12.dp).size(24.dp))
            else IconAction(R.drawable.ic_refresh, "Refresh", enabled = !model.busy, onClick = model::refresh)
        }
        // The message scrolls with the tasks, so that in a short window it never hides them.
        LazyColumn(Modifier.fillMaxSize(), rememberTopWhenSaid(model.tasksMessage), contentPadding = PaddingValues(horizontal = 16.dp, vertical = 4.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            model.tasksMessage?.let { item("message") { Message(it) } }
            when {
                cached == null -> item("none") { Text("Switch the link on in Settings → Phone on the computer, then refresh.") }
                cached.lists.tasks.isEmpty() -> item("none") { Text("No open tasks.") }
            }
            items(cached?.lists?.tasks ?: emptyList(), { it.id }) { task ->
                Card(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(12.dp), Arrangement.spacedBy(2.dp)) {
                        LongText(task.text)
                        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            task.tag?.let { Text(it, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary) }
                            if (task.state == "in_progress") Text("In progress", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.tertiary)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ComputerScreen(model: Model, pairing: Pairing, onScan: () -> Unit) {
    var unpairing by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize().padding(16.dp), Arrangement.spacedBy(8.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(pairing.name.ifEmpty { "Paired computer" }, Modifier.weight(1f).semantics { heading() }, style = MaterialTheme.typography.titleLarge)
            IconAction(R.drawable.ic_scan, "Scan a new code", onClick = onScan)
            IconAction(R.drawable.ic_unpair, "Unpair") { unpairing = true }
        }
        Text("Addresses", style = MaterialTheme.typography.titleSmall)
        for (host in pairing.hosts) Text("$host:${pairing.port}")
    }
    if (unpairing) AlertDialog(
        { unpairing = false },
        confirmButton = { TextButton({ model.unpair(); unpairing = false }) { Text("Unpair") } },
        dismissButton = { TextButton({ unpairing = false }) { Text("Cancel") } },
        text = { Text("The phone forgets this computer. Notes waiting on the phone are kept; to send them, scan a code again.") },
    )
}
