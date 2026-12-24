package io.github.kvidzibo.pinote.ui

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.kvidzibo.pinote.R
import io.github.kvidzibo.pinote.editor.imageRef
import io.github.kvidzibo.pinote.editor.title
import io.github.kvidzibo.pinote.link.LiveEvent
import io.github.kvidzibo.pinote.store.LiveLink
import io.github.kvidzibo.pinote.store.TaskState
import java.util.Locale

internal val Conversation = Source.copy(fontFamily = FontFamily.SansSerif, fontSize = 16.sp)
private val Caption = Conversation.copy(fontSize = 12.sp, lineHeight = 16.sp, color = Muted)

@Composable
internal fun ColumnScope.LiveScreen(model: Model) {
    val id = model.id
    val live = model.live
    val link = live.links[id]
    val task = model.all.find { it.id == id }
    fun back() { model.screen = Screen.TASKS }
    if (link == null || task == null) {
        LaunchedEffect(id) { back() }
        return
    }
    val pc = model.computers.find { it.key == link.pc }
    var output by rememberSaveable(link.run) { mutableStateOf(true) }
    val fullScreen = rememberSaveable(link.run, link.pendingId) { mutableStateOf(false) }
    val editor = remember(link.run, link.pendingId) { ReplyEditor(model, id, link.draft, fullScreen) }
    DisposableEffect(editor) {
        onDispose {
            // Drop photos only held for cut/paste or undo. Never rewrite a newer draft.
            val current = live.links[id]
            if (current?.run == link.run && current.draftImages.isNotEmpty()) live.draft(id, current.draft)
        }
    }
    val closed = live.closed(id)
    val expanded = editor.expanded && !closed && link.pendingText == null
    val attach = rememberAttachmentAction(model, editor::attach) { editor.attaching = it }
    val list = rememberLazyListState()
    val update = live.state(id)
    val working = update?.status == "working" && !link.ended && pc != null
    val status = live.label(id)
    val canSend = !model.saveFailed && pc != null && update?.status in listOf("idle", "working")
    LaunchedEffect(link.run, output, link.unread) { if (output) live.open(id) }
    BackHandler { if (expanded) editor.expanded = false else back() }
    if (expanded) {
        ExpandedReply(model, editor, title(task.text), attach, canSend)
        return
    }
    Bar(compact = true) {
        IconAction(R.drawable.ic_back, "Tasks", onClick = ::back)
        Column(Modifier.weight(1f)) {
            Text(title(task.text), style = Conversation, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                if (working) Pulse()
                Text(status, style = Caption, color = if (update == null || update.status == "offline" || link.ended) Muted else Marker, maxLines = 1)
                Text("· ${pc?.name ?: "Unpaired"} · ${task.tag}", style = Caption, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
    Row(Modifier.fillMaxWidth().background(Panel)) {
        for (tab in listOf(false, true)) Tab(selected = tab == output, onClick = { output = tab }, modifier = Modifier.weight(1f),
            selectedContentColor = Accent, unselectedContentColor = Muted) {
            Text(if (tab) "Output" else "Task", Modifier.padding(vertical = 8.dp), fontFamily = FontFamily.SansSerif,
                fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium)
            HorizontalDivider(color = if (tab == output) Accent else Rule, thickness = 2.dp)
        }
    }
    NotSaved(model)
    if (!output) {
        LazyColumn(Modifier.weight(1f).fillMaxWidth()) {
            item { Markdown(task.text, Modifier.padding(16.dp)) }
            item { Text(if (closed) "This is the task sent to the PC." else "This is the task sent to the PC. Add instructions in Output.", Modifier.padding(16.dp), style = Caption) }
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
    val hasDraft = !update?.draft.isNullOrBlank()
    // Before remeasurement, keep the bottom at index zero instead of anchoring to the previous message's key.
    SideEffect(events.lastOrNull()?.seq, hasDraft) {
        if (!list.isScrollInProgress && list.firstVisibleItemIndex == 0 && list.firstVisibleItemScrollOffset == 0) {
            list.requestScrollToItem(0)
        }
    }
    LazyColumn(Modifier.weight(1f).fillMaxWidth().padding(horizontal = 16.dp), state = list, reverseLayout = true, verticalArrangement = Arrangement.Top) {
        if (hasDraft) item("draft") { Markdown(update.draft, Modifier.padding(vertical = 8.dp)) }
        items(groups.asReversed(), key = { it.first().seq }) { group ->
            val e = group.first()
            if (e.kind == "tool") ToolGroup(group) else Message(e)
        }
        if (live.earlier) item("more") { TextButton({ live.open(id, older = true) }) { Text("Earlier messages") } }
        if (events.isEmpty() && !hasDraft) item("empty") { Text(if (link.ended) "No output." else "Waiting for output…", Modifier.padding(vertical = 16.dp), style = Caption) }
    }
    if (working) {
        val stopping = live.stopping(id)
        val activity = when {
            stopping -> "Stopping Pi…"
            update.activity != null -> "Running ${update.activity}…"
            update.draft.isNotBlank() -> "Writing a reply…"
            else -> "Pi is working…"
        }
        Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(activity, Modifier.weight(1f).padding(vertical = 8.dp), style = Caption, color = Marker, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (update.turn != null) IconAction(R.drawable.ic_stop, "Stop Pi", !stopping) { live.stop(id, update.turn) }
        }
    }
    HorizontalDivider(color = Rule)
    when {
        closed -> EndedSession(model, link)
        link.pendingText != null -> Column(Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
            Text(link.pendingText.replace(imageRef, "▧"), style = Conversation, color = Muted, maxLines = 3, overflow = TextOverflow.Ellipsis)
            if (!live.sending(id)) {
                if (link.canEditPending) Text("Editing won’t cancel delivery. Check Pi before sending a new copy.", style = Caption)
                Row {
                    TextButton({ live.reply(id, link.pendingText) }, enabled = pc != null) { Text("Retry reply") }
                    TextButton({ live.dismiss(id) }) { Text(if (link.canEditPending) "Edit reply" else "Dismiss") }
                }
            }
        }
        update?.status == "offline" || pc == null -> Text("Pi is disconnected. Check Kitty and the PC phone link.", Modifier.padding(16.dp), style = Caption)
        else -> CompactReply(model, editor, attach, canSend)
    }
}

@Composable
private fun EndedSession(model: Model, link: LiveLink) {
    var show by rememberSaveable(link.run) { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Text("Session ended. Saved output is read-only.", Modifier.weight(1f).padding(16.dp), style = Caption)
        if (link.draft.isNotEmpty() || link.pendingText != null) {
            TextButton({ show = true }) { Text("Saved replies") }
        }
    }
    if (show) Sheet({ show = false }) {
        if (link.draft.isNotEmpty()) {
            Text("Unsent draft", fontWeight = FontWeight.Bold)
            SavedReply(model, link.draft, link.draftImages)
        }
        link.pendingText?.let { text ->
            Text("Reply not confirmed", fontWeight = FontWeight.Bold)
            Text("Pi may already have received this reply. Check the PC before reusing it.", style = Caption)
            SavedReply(model, text, link.pendingImages)
        }
        TextButton({ show = false }) { Text("Close") }
    }
}

@Composable
private fun SavedReply(model: Model, text: String, attachments: Set<String>) {
    // Keep the source selectable, including Markdown. Pasted hashes don't authorize photos.
    SelectionContainer { Text(text, style = Conversation) }
    Thumbnails(model, text, format = null, allowed = attachments)
}

@Composable
private fun Pulse() {
    val opacity = rememberInfiniteTransition().animateFloat(0.4f, 1f, infiniteRepeatable(tween(850), RepeatMode.Reverse))
    Box(Modifier.size(7.dp).graphicsLayer { alpha = opacity.value }.background(Marker, CircleShape))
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
private fun Markdown(text: String, modifier: Modifier = Modifier, mine: Boolean = false) {
    val styled = remember(text) { liveMarkdown(text) }
    val label = if (mine) modifier.semantics { contentDescription = "You: ${styled.text}" } else modifier
    SelectionContainer { Text(styled, label, style = Conversation) }
}

@Composable
private fun Message(e: LiveEvent) {
    val mine = e.kind == "you"
    val surface = if (mine) Modifier.background(Raised, RoundedCornerShape(10.dp)).padding(horizontal = 12.dp, vertical = 8.dp) else Modifier
    Column(Modifier.fillMaxWidth().padding(vertical = 8.dp).then(surface), verticalArrangement = Arrangement.spacedBy(3.dp)) {
        if (mine) {
            Markdown(e.text, mine = true)
            Text(time(e.at), Modifier.align(Alignment.End), style = Caption, color = Dim, fontSize = 11.sp)
        } else {
            val (name, tint) = when (e.kind) {
                "pi" -> "Pi" to Marker
                "error" -> "Error" to Danger
                else -> "Pinote" to Muted
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(name, style = Caption, color = tint, fontWeight = FontWeight.Bold, fontSize = 14.sp)
                Text(time(e.at), style = Caption, color = Dim, fontSize = 11.sp)
            }
            Markdown(e.text)
        }
    }
}

internal fun toolSummary(group: List<LiveEvent>): String {
    val name = if (group.size == 1) group.first().text else "${group.size} tool calls"
    val ms = group.sumOf { it.durationMs ?: return name }
    return name + " · " + if (ms < 100) "${ms}ms" else String.format(Locale.ROOT, "%.1fs", ms / 1000.0)
}

@Composable
private fun ToolGroup(group: List<LiveEvent>) {
    var open by rememberSaveable { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth()) {
        Text((if (open) "▾  " else "▸  ") + toolSummary(group), Modifier.fillMaxWidth().clickable { open = !open }
            .semantics { stateDescription = if (open) "Expanded" else "Collapsed" }.padding(vertical = 11.dp),
            style = Caption, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
        if (open) for (e in group) {
            HorizontalDivider(color = Rule)
            SelectionContainer {
                Text(listOf(toolSummary(listOf(e)), e.detail).filter { it.isNotEmpty() }.joinToString("\n"), Modifier.padding(vertical = 8.dp),
                    style = Source, fontSize = 12.sp, lineHeight = 17.sp, color = Muted)
            }
        }
    }
}
