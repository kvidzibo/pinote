package io.github.kvidzibo.pinote.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.kvidzibo.pinote.R
import io.github.kvidzibo.pinote.editor.title
import io.github.kvidzibo.pinote.link.LiveEvent
import io.github.kvidzibo.pinote.store.TaskState

/** Reverse layout pins new messages to the bottom only when already there.
 * Stable sequence keys keep a reader's place when earlier pages arrive. */
@Composable
internal fun ColumnScope.LiveScreen(model: Model) {
    val id = model.id
    val live = model.live
    val link = live.links[id]
    val task = model.all.find { it.id == id }
    fun back() { model.screen = Screen.TASKS }
    BackHandler { back() }
    if (link == null || task == null) {
        LaunchedEffect(id) { back() }
        return
    }
    val pc = model.computers.find { it.key == link.pc }
    var output by rememberSaveable(link.run) { mutableStateOf(true) }
    var draft by rememberSaveable(link.run) { mutableStateOf("") }
    val update = live.state(id)
    val status = live.label(id)
    LaunchedEffect(link.run, output, link.unread) { if (output) live.open(id) }
    Bar {
        IconAction(R.drawable.ic_back, "Tasks", onClick = ::back)
        Column(Modifier.weight(1f)) {
            Text(title(task.text), fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text("$status · ${pc?.name ?: "Unpaired"} · ${task.tag}", color = if (update == null || update.status == "offline" || link.ended) Muted else Marker,
                fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
    Row(Modifier.fillMaxWidth().background(Panel)) {
        for (tab in listOf(false, true)) Tab(selected = tab == output, onClick = { output = tab }, modifier = Modifier.weight(1f),
            selectedContentColor = Accent, unselectedContentColor = Muted) {
            Text(if (tab) "Output" else "Task", Modifier.padding(vertical = 12.dp))
            HorizontalDivider(color = if (tab == output) Accent else Rule, thickness = 2.dp)
        }
    }
    NotSaved(model)
    if (!output) {
        LazyColumn(Modifier.weight(1f).fillMaxWidth()) {
            item { Markdown(task.text, Modifier.padding(16.dp)) }
            item { Text("This is the task sent to the PC. Add instructions in Output.", Modifier.padding(16.dp), color = Muted, fontSize = 13.sp) }
            item {
                TextButton({ model.setState(id, if (task.state == TaskState.DONE) TaskState.OPEN else TaskState.DONE); back() }) {
                    Text(if (task.state == TaskState.DONE) "Reopen on phone" else "Complete on phone")
                }
            }
        }
        return
    }

    val events = live.history(link.run)
    val groups = remember(events) { groupEvents(events) }
    LazyColumn(Modifier.weight(1f).fillMaxWidth().padding(horizontal = 16.dp), reverseLayout = true, verticalArrangement = Arrangement.Top) {
        if (!update?.draft.isNullOrBlank()) item("draft") { Text(update!!.draft, Modifier.padding(vertical = 12.dp), style = Source) }
        items(groups.asReversed(), key = { it.first().seq }) { group ->
            val e = group.first()
            if (e.kind == "tool") ToolGroup(group) else Message(e)
        }
        if (live.earlier) item("more") { TextButton({ live.open(id, older = true) }) { Text("Earlier messages") } }
        if (events.isEmpty() && update?.draft.isNullOrBlank()) item("empty") { Text(if (link.ended) "No output." else "Waiting for output…", Modifier.padding(vertical = 16.dp), color = Muted) }
    }
    HorizontalDivider(color = Rule)
    when {
        link.pendingText != null -> Column(Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
            Text(link.pendingText, color = Muted, maxLines = 3, overflow = TextOverflow.Ellipsis)
            if (!live.sending(id)) Row {
                TextButton({ live.reply(id, link.pendingText) }, enabled = pc != null) { Text("Retry reply") }
                TextButton({ live.dismiss(id) }) { Text("Dismiss") }
            }
        }
        link.ended -> Text("Session ended. Saved output is read-only.", Modifier.padding(16.dp), color = Muted, fontSize = 13.sp)
        update?.status == "offline" || pc == null -> Text("Pi is disconnected. Check Kitty and the PC phone link.", Modifier.padding(16.dp), color = Muted, fontSize = 13.sp)
        else -> Row(Modifier.background(Panel).padding(start = 12.dp, top = 8.dp, bottom = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(draft, { if (it.length <= 16384) draft = it }, Modifier.weight(1f), maxLines = 5,
                placeholder = { Text("Reply to Pi…", color = Muted) }, shape = RoundedCornerShape(18.dp), textStyle = Source)
            IconAction(R.drawable.ic_sent, "Send reply", draft.isNotBlank() && !model.saveFailed && pc != null &&
                update?.status in listOf("idle", "working")) {
                live.reply(id, draft)
                draft = ""
            }
        }
    }
}

internal fun groupEvents(events: List<LiveEvent>): List<List<LiveEvent>> {
    val groups = mutableListOf<MutableList<LiveEvent>>()
    for (event in events) {
        val group = groups.lastOrNull()
        if (event.kind == "tool" && group?.first()?.kind == "tool" && group.size < 12) group.add(event)
        else groups.add(mutableListOf(event))
    }
    return groups
}

@Composable
private fun Markdown(text: String, modifier: Modifier = Modifier) {
    val styled = remember(text) { Styled.filter(AnnotatedString(text)).text }
    SelectionContainer { Text(styled, modifier, style = Source) }
}

@Composable
private fun Message(e: LiveEvent) {
    val (name, tint) = when (e.kind) {
        "you" -> "You" to Accent
        "pi" -> "Pi" to Marker
        "error" -> "Error" to Danger
        else -> "Pinote" to Muted
    }
    val surface = if (e.kind == "you") Modifier.background(Raised, RoundedCornerShape(10.dp)).padding(12.dp) else Modifier
    Column(Modifier.fillMaxWidth().padding(vertical = 10.dp).then(surface), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Text(name, color = tint, fontWeight = FontWeight.Bold, fontSize = 14.sp)
            Text(time(e.at), color = Dim, fontSize = 12.sp)
        }
        Markdown(e.text)
    }
}

@Composable
private fun ToolGroup(group: List<LiveEvent>) {
    var open by rememberSaveable { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth().padding(vertical = 6.dp).background(Panel, RoundedCornerShape(10.dp))) {
        val summary = if (group.size == 1) group.first().text else "${group.size} tool calls"
        Text((if (open) "▾ " else "▸ ") + summary, Modifier.fillMaxWidth().clickable { open = !open }.padding(12.dp),
            fontSize = 13.sp, color = Muted, maxLines = 2, overflow = TextOverflow.Ellipsis)
        if (open) for (e in group) {
            HorizontalDivider(color = Rule)
            SelectionContainer {
                Text(listOf(e.text, e.detail).filter { it.isNotEmpty() }.joinToString("\n"), Modifier.padding(12.dp), fontSize = 12.sp, color = Muted)
            }
        }
    }
}
