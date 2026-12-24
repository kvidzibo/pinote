package io.github.kvidzibo.pinote.ui

import android.os.SystemClock
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.github.kvidzibo.pinote.R
import io.github.kvidzibo.pinote.editor.Edit
import io.github.kvidzibo.pinote.editor.imageRef
import io.github.kvidzibo.pinote.store.LIVE_REPLY_LIMIT
import io.github.kvidzibo.pinote.store.liveImageHashes

/** Both sizes edit the same selection. Only text and attachments belong to the saved run. */
internal class ReplyEditor(private val model: Model, private val id: Long, draft: String, fullScreen: MutableState<Boolean>) {
    var expanded by fullScreen
    var attaching by mutableStateOf(false)
    var value by mutableStateOf(TextFieldValue(draft, TextRange(draft.length)))
        private set
    private class Undo(val value: TextFieldValue, val photos: Set<String>)
    private val history = mutableStateListOf<Undo>()
    private var typedAt = 0L
    val canUndo get() = history.isNotEmpty()

    fun type(next: TextFieldValue, fullScreen: Boolean) {
        // A field being removed commits its IME composition and collapses the selection.
        // Don't let it overwrite the selection in the new field.
        if (fullScreen != expanded || model.live.links[id]?.pendingId != null) return
        // The styled field displays an image reference as one character. Delete it as one too.
        val at = next.selection.start
        if (next.selection.collapsed && next.text.length == value.text.length - 1 && at < value.text.length) {
            val ref = imageRef.findAll(value.text).firstOrNull { at in it.range }
            if (ref != null && next.text == value.text.removeRange(at, at + 1)) {
                format { Edit(it.text.removeRange(ref.range), ref.range.first) }
                return
            }
        }
        change(next, typing = true)
    }

    fun format(transform: (Edit) -> Edit) {
        val next = transform(Edit(value.text, value.selection.min, value.selection.max))
        change(TextFieldValue(next.text, TextRange(next.start, next.end)))
    }

    fun attach(task: Long, bytes: ByteArray, hash: String) {
        if (task != id || model.id != id || model.live.links[id]?.pendingId != null) return
        val ref = "![image](pinote:sha256-$hash)"
        val start = value.selection.min
        change(TextFieldValue(value.text.replaceRange(start, value.selection.max, ref), TextRange(start + ref.length)),
            bytes = bytes, hash = hash)
    }

    private fun change(next: TextFieldValue, typing: Boolean = false, undo: Boolean = false, bytes: ByteArray? = null, hash: String? = null) {
        if (next.text.length > LIVE_REPLY_LIMIT) {
            model.message = "Reply too long. Use at most 16,384 characters."
            return
        }
        if (next.text != value.text) {
            val now = SystemClock.uptimeMillis()
            val photos = liveImageHashes(value.text)
            val removedPhoto = photos.isNotEmpty() && !liveImageHashes(next.text).containsAll(photos)
            if (!undo && (removedPhoto || !typing || typedAt == 0L || now - typedAt > 750)) {
                if (history.size == 50) history.removeAt(0)
                history.add(Undo(value.copy(composition = null), photos))
            }
            typedAt = if (typing && !removedPhoto) now else 0L
            model.live.draft(id, next.text, bytes, hash, history.flatMapTo(mutableSetOf()) { it.photos })
        } else if (value.selection != next.selection) typedAt = 0L
        value = next
    }

    fun undo() { history.removeLastOrNull()?.let { change(it.value, undo = true) } }

    @Composable
    fun Send(enabled: Boolean) {
        Named("Send reply") {
            FilledIconButton(onClick = {
                model.live.reply(id, value.text)
            }, enabled = enabled && !attaching && value.text.isNotBlank()) {
                Icon(painterResource(R.drawable.ic_sent), "Send reply")
            }
        }
    }
}

@Composable
internal fun CompactReply(model: Model, editor: ReplyEditor, attach: (BarItem) -> Unit, canSend: Boolean) {
    Thumbnails(model, editor.value.text, editor::format)
    Row(Modifier.fillMaxWidth().background(Panel).padding(horizontal = 4.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        IconAction(BarItem.PHOTO.icon, BarItem.PHOTO.label, !editor.attaching) { attach(BarItem.PHOTO) }
        OutlinedTextField(editor.value, { editor.type(it, false) }, Modifier.weight(1f).semantics { contentDescription = "Reply to Pi" },
            maxLines = 5, visualTransformation = Styled, shape = RoundedCornerShape(18.dp), textStyle = Conversation,
            placeholder = { Text("Reply to Pi…", style = Conversation, color = Muted) },
            trailingIcon = { IconAction(R.drawable.ic_expand, "Expand reply") { editor.expanded = true } })
        editor.Send(canSend)
    }
}

@Composable
internal fun ColumnScope.ExpandedReply(model: Model, editor: ReplyEditor, title: String, attach: (BarItem) -> Unit, canSend: Boolean) {
    Bar(compact = true) {
        IconAction(R.drawable.ic_collapse, "Collapse reply") { editor.expanded = false }
        Text(title, Modifier.weight(1f), style = Conversation, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
        IconAction(R.drawable.ic_undo, "Undo", editor.canUndo, editor::undo)
        editor.Send(canSend)
    }
    NotSaved(model)
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    BasicTextField(editor.value, { editor.type(it, true) },
        Modifier.weight(1f).fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp).focusRequester(focus)
            .semantics { contentDescription = "Reply to Pi" },
        textStyle = Source, cursorBrush = SolidColor(Accent), visualTransformation = Styled,
        decorationBox = { field -> Box {
            if (editor.value.text.isEmpty()) Text("Reply to Pi…", style = Source, color = Muted)
            field()
        } })
    Thumbnails(model, editor.value.text, editor::format)
    BottomBar(model.barOrder - BarItem.REMINDER - BarItem.KITTY - BarItem.SLASH) { item ->
        val photo = item == BarItem.PHOTO || item == BarItem.CAMERA
        Action(item.label, enabled = !photo || !editor.attaching, onClick = {
            if (photo) attach(item)
            else editor.format(item.markdown())
        }) { item.Symbol() }
    }
}
