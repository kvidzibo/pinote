package io.github.kvidzibo.pinote.ui

import android.icu.lang.UCharacter
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import androidx.activity.compose.BackHandler
import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.selection.triStateToggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.TextAutoSize
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import io.github.kvidzibo.pinote.store.Pairing
import androidx.compose.material3.BottomSheetDefaults
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.ModalBottomSheetProperties
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.PlainTooltip
import androidx.compose.material3.SheetValue
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TooltipAnchorPosition
import androidx.compose.material3.TooltipBox
import androidx.compose.material3.TooltipDefaults
import androidx.compose.material3.TriStateCheckbox
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.rememberBottomSheetState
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.OffsetMapping
import androidx.compose.ui.text.input.TransformedText
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.kvidzibo.pinote.KeepRunning
import io.github.kvidzibo.pinote.PinoteApp
import io.github.kvidzibo.pinote.R
import io.github.kvidzibo.pinote.editor.Style
import io.github.kvidzibo.pinote.editor.bullet
import io.github.kvidzibo.pinote.editor.commandPrefix
import io.github.kvidzibo.pinote.editor.Edit
import io.github.kvidzibo.pinote.editor.heading
import io.github.kvidzibo.pinote.editor.indent
import io.github.kvidzibo.pinote.editor.imageRef
import io.github.kvidzibo.pinote.editor.link
import io.github.kvidzibo.pinote.editor.outdent
import io.github.kvidzibo.pinote.editor.slash
import io.github.kvidzibo.pinote.editor.styles
import io.github.kvidzibo.pinote.editor.title
import io.github.kvidzibo.pinote.editor.wrap
import io.github.kvidzibo.pinote.store.Task
import io.github.kvidzibo.pinote.store.TaskState
import java.text.Normalizer
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

// The desktop window's colours: the app has this one dark look.
private val Ground = Color(0xFF1B1F27)
internal val Panel = Color(0xFF232832)
internal val Raised = Color(0xFF2B313C)
private val Button = Color(0xFF343C49)
private val Edge = Color(0xFF5B6676)
internal val Rule = Color(0xFF4B5563)
internal val Ink = Color(0xFFF3F5F8)
internal val Muted = Color(0xFFAAB4C3)
internal val Dim = Color(0xFF8B95A5)
internal val Accent = Color(0xFF89B4FA)
private val OnAccent = Color(0xFF171A21)
internal val Marker = Color(0xFFA6E3A1)
internal val CodeInk = Color(0xFFF9E2AF)
internal val Danger = Color(0xFFF38BA8)
private val DangerGround = Color(0xFF4A2630)

private val Colors = darkColorScheme(
    primary = Accent, onPrimary = OnAccent, background = Ground, onBackground = Ink, surface = Ground, onSurface = Ink,
    surfaceVariant = Button, onSurfaceVariant = Muted, surfaceContainerLow = Panel, surfaceContainer = Raised,
    surfaceContainerHigh = Raised, surfaceContainerHighest = Button, outline = Edge, outlineVariant = Rule, error = Danger, onError = OnAccent,
)

private fun TextStyle.mono() = copy(fontFamily = FontFamily.Monospace)
private val Type = Typography().let {
    Typography(
        displayLarge = it.displayLarge.mono(), displayMedium = it.displayMedium.mono(), displaySmall = it.displaySmall.mono(),
        headlineLarge = it.headlineLarge.mono(), headlineMedium = it.headlineMedium.mono(), headlineSmall = it.headlineSmall.mono(),
        titleLarge = it.titleLarge.mono(), titleMedium = it.titleMedium.mono(), titleSmall = it.titleSmall.mono(),
        bodyLarge = it.bodyLarge.mono(), bodyMedium = it.bodyMedium.mono(), bodySmall = it.bodySmall.mono(),
        labelLarge = it.labelLarge.mono(), labelMedium = it.labelMedium.mono(), labelSmall = it.labelSmall.mono(),
    )
}
internal val Source = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 15.sp, lineHeight = 22.sp, color = Ink)

private fun Style.span() = when (this) {
    Style.MARKER -> SpanStyle(color = Marker)
    Style.HEADING, Style.STRONG -> SpanStyle(fontWeight = FontWeight.Bold)
    Style.EMPHASIS -> SpanStyle(fontStyle = FontStyle.Italic)
    Style.CODE -> SpanStyle(color = CodeInk, background = Button)
    Style.LINK -> SpanStyle(color = Accent)
    Style.ADDRESS -> SpanStyle(color = Dim)
}

/** Show one marker per attached image, with the caret on either side of the whole reference. */
internal val Styled = VisualTransformation { text ->
    val refs = imageRef.findAll(text.text).map { it.range }.toList()
    val source = if (refs.isEmpty()) text.text else text.text.replace(imageRef, "▧")
    val mapping = if (refs.isEmpty()) OffsetMapping.Identity else object : OffsetMapping {
        override fun originalToTransformed(offset: Int): Int {
            var hidden = 0
            for (ref in refs) {
                if (offset <= ref.first) break
                if (offset <= ref.last) return ref.first - hidden
                hidden += ref.last - ref.first
            }
            return offset - hidden
        }
        override fun transformedToOriginal(offset: Int): Int {
            var original = offset
            for (ref in refs) {
                if (original <= ref.first) break
                original += ref.last - ref.first
            }
            return original
        }
    }
    TransformedText(buildAnnotatedString {
        append(source)
        for (span in styles(source)) addStyle(span.style.span(), span.start, span.end)
    }, mapping)
}

private val Hint: AnnotatedString = buildAnnotatedString {
    append("# Task title")
    addStyle(SpanStyle(color = Color.Transparent), 0, 2)
}

internal fun time(at: Long): String {
    val zone = ZoneId.systemDefault()
    val then = Instant.ofEpochMilli(at).atZone(zone)
    return (if (then.toLocalDate() == LocalDate.now(zone)) DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT) else DateTimeFormatter.ofPattern("d MMM")).format(then)
}

@Composable
fun App(model: Model) {
    MaterialTheme(Colors, typography = Type) {
        Surface(Modifier.fillMaxSize()) {
            // The camera's picture fills the screen, under the system bars.
            if (model.screen == Screen.SCAN && !model.unreadable) Scanner(model) { model.screen = Screen.TASKS }
            // The keyboard is part of these insets: the format bar sits on it.
            else Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing)) {
                when {
                    model.unreadable -> Text("The tasks saved on this phone cannot be read, so Pinote shows and changes nothing. Reinstalling the app removes them.", Modifier.padding(24.dp))
                    model.screen == Screen.TASKS -> TasksScreen(model)
                    model.restoring -> CircularProgressIndicator()
                    model.screen == Screen.LIVE -> LiveScreen(model)
                    else -> EditorScreen(model)
                }
            }
            model.pickingReminder?.let { ReminderPicker(model, it) }
            model.sending?.let { pc ->
                Sheet({}, closable = false) {
                    SheetHeading({ CircularProgressIndicator() }, "Sending to ${pc.title()}", null)
                    OutlinedButton(model::cancelSend, Modifier.fillMaxWidth()) { Text("Cancel") }
                }
            }
            model.sent?.let { sent ->
                AlertDialog({ model.sent = null }, title = { Text("Sent ${sent.ids.size} to ${sent.computer}") },
                    text = { Text("You can delete ${if (sent.ids.size == 1) "this task" else "these tasks"} from this phone. Copies on computers stay unchanged.") },
                    dismissButton = { TextButton({ model.sent = null; model.delete(sent.ids) }) { Text("Delete from phone", color = Danger) } },
                    confirmButton = { TextButton({ model.sent = null }) { Text("Done") } })
            }
            model.message?.let { message ->
                AlertDialog({ model.message = null }, text = { Text(message) },
                    confirmButton = { TextButton({ model.message = null }) { Text("Done") } })
            }
        }
    }
}

/** A panel over the bottom of the screen; one that is not [closable] goes only by its own buttons. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun Sheet(onClose: () -> Unit, closable: Boolean = true, content: @Composable ColumnScope.() -> Unit) = ModalBottomSheet(
    onClose, sheetState = rememberBottomSheetState(SheetValue.Hidden, setOf(SheetValue.Hidden, SheetValue.Expanded)), sheetGesturesEnabled = closable,
    // A tap on the handle would close the sheet.
    dragHandle = if (closable) { { BottomSheetDefaults.DragHandle() } } else null,
    containerColor = Raised, scrimColor = Color.Black.copy(alpha = 0.55f), properties = ModalBottomSheetProperties(closable, closable),
) {
    // Scrolls where it does not fit, as in landscape or with large text.
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(start = 20.dp, end = 20.dp, top = if (closable) 0.dp else 24.dp, bottom = 16.dp), Arrangement.spacedBy(12.dp), content = content)
}

/** A sheet's heading: what it is about, by [mark], and a line under it. */
@Composable
private fun SheetHeading(mark: @Composable () -> Unit, title: String, line: String?) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(40.dp), contentAlignment = Alignment.Center) { mark() }
        Column(Modifier.padding(start = 14.dp)) {
            Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
            line?.let { Text(it, color = Muted, style = MaterialTheme.typography.bodyMedium) }
        }
    }
}

@Composable
private fun Mark(@DrawableRes icon: Int, color: Color) = Box(Modifier.size(40.dp).background(color, CircleShape), contentAlignment = Alignment.Center) {
    Icon(painterResource(icon), null, Modifier.size(24.dp), OnAccent)
}

@Composable
private fun Computers(model: Model, startLive: Boolean = false, close: () -> Unit) {
    var resend by remember { mutableStateOf<Pairing?>(null) }
    var destination by rememberSaveable { mutableStateOf((model.defaultPc ?: model.computers.firstOrNull())?.key) }
    val task = model.selected.singleOrNull()?.let { id -> model.all.find { it.id == id } }
    val canLaunch = task != null && task.state != TaskState.DONE && task.id !in model.live.links && model.computers.isNotEmpty()
    var live by rememberSaveable { mutableStateOf(startLive) }
    var forget by remember { mutableStateOf<Pairing?>(null) }
    Sheet(close) {
        val send = model.selected.isNotEmpty()
        SheetHeading({ Mark(R.drawable.ic_sent, Marker) }, if (send) "Send to PC" else "Paired computers",
            if (send) if (live && canLaunch) "Send the task text as your Pi prompt and reply from this phone." else "Selected: ${model.selected.size}. Send independent copies."
            else "Open Pinote to receive tasks from these computers.")
        if (canLaunch) {
            Row(Modifier.fillMaxWidth().toggleable(live, role = Role.Switch) { live = it }, verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("Live task", fontWeight = FontWeight.Bold)
                    Text(if (task.tag == null) "Choose a project tag first." else "Run in the PC folder for ${task.tag}.", color = Muted, fontSize = 13.sp)
                }
                androidx.compose.material3.Switch(live, null)
            }
        }
        if (live && canLaunch) {
            for (pc in model.computers) Row(Modifier.fillMaxWidth().clickable { destination = pc.key }, verticalAlignment = Alignment.CenterVertically) {
                androidx.compose.material3.RadioButton(destination == pc.key, { destination = pc.key })
                Text(pc.title() + " · " + pc.hosts.first(), Modifier.weight(1f))
            }
            val chosen = model.computers.find { it.key == destination }
            Button({ chosen?.let { model.send(it, launch = true); close() } }, Modifier.fillMaxWidth(), enabled = chosen != null && task.tag != null) {
                Text("Start in Kitty")
            }
        } else for (pc in model.computers) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                val label = pc.title() + " · " + pc.hosts.first()
                if (!send) Text(label, Modifier.weight(1f))
                else TextButton({
                    if (model.selected.any { it in pc.sent }) resend = pc
                    else { model.send(pc); close() }
                }, Modifier.weight(1f)) { Text(label) }
                val name = if (pc.default) "Stop sending to ${pc.title()} by default" else "Send to ${pc.title()} by default"
                Action(name, onClick = { model.toggleDefault(pc) }) {
                    Icon(painterResource(R.drawable.ic_star), null, tint = if (pc.default) Accent else Dim)
                }
                IconAction(R.drawable.ic_delete, "Forget ${pc.title()}") { forget = pc }
            }
        }
        if (!live || !canLaunch) model.defaultPc?.let {
            Text("Send to PC goes straight to ${it.title()}. Hold the arrow to choose another PC.", color = Muted, fontSize = 13.sp)
        }
        OutlinedButton({ close(); model.save(); model.screen = Screen.SCAN }, Modifier.fillMaxWidth()) { Text("Pair with computer") }
    }
    resend?.let { pc ->
        AlertDialog({ resend = null }, text = { Text("Already sent ${model.selected.count { it in pc.sent }} of these tasks to ${pc.title()}. Send another copy?") },
            dismissButton = { TextButton({ resend = null }) { Text("Cancel") } },
            confirmButton = { TextButton({ model.send(pc); close() }) { Text("Send again") } })
    }
    forget?.let { pc ->
        AlertDialog({ forget = null }, text = { Text("Forget ${pc.title()} and its sent history? Tasks stay on this phone.") },
            dismissButton = { TextButton({ forget = null }) { Text("Cancel") } },
            confirmButton = { TextButton({ model.forget(pc); forget = null }) { Text("Forget") } })
    }
}

/** Names a control by a tooltip on a long press. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun Named(name: String, content: @Composable () -> Unit) =
    TooltipBox(TooltipDefaults.rememberTooltipPositionProvider(TooltipAnchorPosition.Above), { PlainTooltip { Text(name) } }, rememberTooltipState(), content = content)

internal fun BarItem.markdown(): (Edit) -> Edit = when (this) {
    BarItem.SLASH -> ::slash
    BarItem.OUTDENT -> ::outdent
    BarItem.INDENT -> ::indent
    BarItem.HEADING -> ::heading
    BarItem.BULLET -> ::bullet
    BarItem.BOLD -> { edit -> wrap(edit, "**") }
    BarItem.ITALIC -> { edit -> wrap(edit, "*") }
    BarItem.CODE -> { edit -> wrap(edit, "`") }
    BarItem.LINK -> ::link
    else -> error("Not a Markdown action: $this")
}

/** An action as an icon or a letter, named for screen readers and by its tooltip. */
@Composable
internal fun Action(name: String, enabled: Boolean = true, onClick: () -> Unit, content: @Composable () -> Unit) =
    Named(name) { IconButton(onClick, Modifier.semantics { contentDescription = name }, enabled = enabled, content = content) }

@Composable
internal fun IconAction(@DrawableRes icon: Int, name: String, enabled: Boolean = true, onClick: () -> Unit) =
    Action(name, enabled, onClick) { Icon(painterResource(icon), null) }

@Composable
internal fun Bar(compact: Boolean = false, content: @Composable RowScope.() -> Unit) {
    Row(Modifier.fillMaxWidth().height(if (compact) 48.dp else 56.dp).background(Panel).padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically, content = content)
    HorizontalDivider(color = Rule)
}

/** A button that opens a list, showing what is chosen. */
@Composable
private fun Chooser(name: String, onClick: () -> Unit, content: @Composable RowScope.() -> Unit) {
    val shape = RoundedCornerShape(6.dp)
    Named(name) { Row(
        Modifier.clip(shape).background(Button).border(1.dp, Edge, shape).clickable(onClickLabel = name, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = name }.height(40.dp).padding(start = 8.dp, end = 2.dp),
        Arrangement.spacedBy(6.dp), Alignment.CenterVertically,
    ) {
        content()
        Icon(painterResource(R.drawable.ic_down), null, tint = Muted)
    } }
}

/** Shown only while the last save has failed. */
@Composable
internal fun NotSaved(model: Model) {
    if (model.saveFailed) Row(Modifier.fillMaxWidth().background(DangerGround).padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(painterResource(R.drawable.ic_warning), null, Modifier.size(18.dp), Danger)
        Text("Not saved", Modifier.weight(1f).padding(start = 10.dp), style = MaterialTheme.typography.bodyMedium)
        TextButton(model::retry) { Text("Retry", color = Danger, fontWeight = FontWeight.Bold) }
    }
}

@Composable
private fun ConfirmDelete(count: Int, onDelete: () -> Unit, onClose: () -> Unit) = AlertDialog(
    onClose,
    confirmButton = { TextButton({ onDelete(); onClose() }) { Text("Delete", color = Danger) } },
    dismissButton = { TextButton(onClose) { Text("Cancel") } },
    text = { Text(if (count == 1) "Delete this task? It cannot be brought back." else "Delete $count selected tasks from this phone? Copies on computers stay unchanged.") },
)

private enum class Over { TAGS, NEW_TAG, MANAGE_TAGS, MENU, DELETE, SEND, LIVE }

// Match the desktop's NFC and Unicode case folding without changing the spelling we save.
private fun tagKey(name: String) = UCharacter.foldCase(Normalizer.normalize(name, Normalizer.Form.NFC), true)

@Composable
private fun NewTag(model: Model, close: () -> Unit) {
    var name by rememberSaveable { mutableStateOf("") }
    // Selecting a row fills the field without hiding the other choices.
    var query by rememberSaveable { mutableStateOf("") }
    val available = remember(model.pcTags, model.all, model.savedTags, model.tag) {
        val seen = model.tags().mapTo(mutableSetOf(), ::tagKey)
        model.pcTags.filter { seen.add(tagKey(it)) }
    }
    val matches = remember(available, query) { available.filter { it.contains(query.trim(), ignoreCase = true) } }
    AlertDialog(
        close,
        confirmButton = { TextButton({ model.useTag(name, create = true); close() }, enabled = name.isNotBlank()) { Text("Use") } },
        dismissButton = { TextButton(close) { Text("Cancel") } },
        text = {
            Column {
                OutlinedTextField(name, {
                    name = if (it.codePointCount(0, it.length) > 64) it.take(it.offsetByCodePoints(0, 64)) else it
                    query = name
                }, label = { Text("New tag") }, singleLine = true)
                if (matches.isNotEmpty()) {
                    Row(Modifier.padding(top = 20.dp, bottom = 4.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
                        Icon(painterResource(R.drawable.ic_pc), null, Modifier.size(18.dp), Muted)
                        Text("From PC", color = Muted, style = MaterialTheme.typography.labelLarge)
                    }
                    LazyColumn(Modifier.heightIn(max = 240.dp)) {
                        items(matches, { it }) { tag ->
                            val chosen = name == tag
                            Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp))
                                .background(if (chosen) Accent.copy(alpha = 0.16f) else Raised)
                                .semantics { selected = chosen }.clickable(role = Role.Button) { name = tag }
                                .heightIn(min = 48.dp).padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                                Text(tag, Modifier.weight(1f), color = if (chosen) Accent else Ink)
                                if (chosen) Text("✓", Modifier.clearAndSetSemantics {}, color = Accent)
                            }
                        }
                    }
                }
            }
        },
    )
}

@Composable
private fun ManageTags(model: Model, close: () -> Unit) {
    var name by rememberSaveable { mutableStateOf("") }
    val saved = model.savedTags.toSet()
    // Keep even an unused tag available to recheck until the dialog closes.
    var removed by remember { mutableStateOf(emptySet<String>()) }
    AlertDialog(
        close,
        title = { Text("Saved tags") },
        text = {
            Column {
                Text("Unchecked tags stay on their tasks.")
                OutlinedTextField(name, { name = it.take(64) }, Modifier.padding(vertical = 8.dp),
                    label = { Text("New tag") }, singleLine = true,
                    trailingIcon = {
                        IconAction(R.drawable.ic_add, "Save tag", name.isNotBlank() && name.trim() !in saved) {
                            model.setTagSaved(name.trim(), true)
                            name = ""
                        }
                    })
                LazyColumn {
                    items(model.tags(removed), { it }) { tag ->
                        val checked = tag in saved
                        Row(Modifier.fillMaxWidth().toggleable(checked, role = Role.Checkbox) {
                            if (!it) removed += tag
                            model.setTagSaved(tag, it)
                        }.heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
                            Checkbox(checked, null)
                            Text(tag, Modifier.padding(start = 12.dp))
                        }
                    }
                }
            }
        },
        confirmButton = { TextButton(close) { Text("Done") } },
    )
}

@Composable
private fun ColumnScope.EditorScreen(model: Model) {
    val context = LocalContext.current
    val focus = remember { FocusRequester() }
    val keyboard = LocalSoftwareKeyboardController.current
    // A menu or dialog belongs to the task it was opened for.
    var over by rememberSaveable(model.id) { mutableStateOf<Over?>(null) }
    fun sendToPc(sheet: Over) {
        model.save()
        model.selection = setOf(model.id)
        over = sheet
    }
    val text = model.editor.text
    val at = model.editor.selection.min
    val capitalization = remember(text, at) {
        if (commandPrefix(text, at) != null) KeyboardCapitalization.None else KeyboardCapitalization.Sentences
    }
    val written = model.written
    // The open task may be erased and not saved yet.
    BackHandler(written || model.all.any { it.id != model.id }, model::showTasks)
    val reminders = (context.applicationContext as PinoteApp).reminders
    val due = if (written) reminders.scheduled(model.id) else null
    val unfinished = model.all.none { it.id == model.id && it.state == TaskState.DONE }
    // The editor has the keyboard from the start, for each new task, and again after a menu or a dialog has closed.
    LaunchedEffect(over, model.id) {
        if (over == null) {
            focus.requestFocus()
            keyboard?.show()
        }
    }
    Bar {
        IconAction(R.drawable.ic_list, "Tasks", onClick = model::showTasks)
        Box {
            Chooser("Tag", { over = Over.TAGS }) {
                Icon(painterResource(R.drawable.ic_tag), null, Modifier.size(18.dp))
                Text(model.tag ?: "Untagged", Modifier.widthIn(max = 132.dp), maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodyMedium)
            }
            DropdownMenu(over == Over.TAGS, { over = null }) {
                val saved = model.savedTags.toSet()
                val (kept, other) = model.tags().partition { it in saved }
                for (each in listOf(null) + kept + other) {
                    if (each != null && each == other.firstOrNull())
                        Text("Other tags", Modifier.padding(horizontal = 12.dp, vertical = 4.dp), color = Muted, style = MaterialTheme.typography.labelSmall)
                    DropdownMenuItem({ Text(each ?: "Untagged", color = if (each == model.tag) Accent else Ink) }, { model.useTag(each); over = null })
                }
                HorizontalDivider(color = Rule)
                DropdownMenuItem({ Text("New tag…") }, { over = Over.NEW_TAG })
                DropdownMenuItem({ Text("Manage tags…") }, { over = Over.MANAGE_TAGS })
            }
        }
        Spacer(Modifier.weight(1f))
        IconAction(R.drawable.ic_undo, "Undo", model.canUndo, model::undo)
        IconAction(R.drawable.ic_add, "Next task", written, model::finishTask)
        Box {
            IconAction(R.drawable.ic_more, "More", written) { over = Over.MENU }
            DropdownMenu(over == Over.MENU, { over = null }) {
                DropdownMenuItem({ Text("Send to PC") }, {
                    sendToPc(Over.SEND)
                    if (model.sendToDefault()) { over = null; model.selection = null }
                })
                if (model.defaultPc != null) DropdownMenuItem({ Text("Send options…") }, { sendToPc(Over.SEND) })
                DropdownMenuItem({ Text("Complete") }, { model.setState(model.id, TaskState.DONE); over = null })
                if (unfinished)
                    ReminderItems(model, model.id) { over = null }
                DropdownMenuItem({ Text("Share") }, {
                    over = null
                    context.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text), null))
                })
                DropdownMenuItem({ Text("Copy") }, {
                    over = null
                    (context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText("Pinote task", text))
                })
                DropdownMenuItem({ Text("Delete", color = Danger) }, { over = Over.DELETE })
            }
        }
    }
    NotSaved(model)
    Box(Modifier.weight(1f).fillMaxWidth()) {
        BasicTextField(
            model.editor, model::type, Modifier.fillMaxSize().padding(horizontal = 16.dp, vertical = 12.dp).focusRequester(focus).semantics { contentDescription = "Task" },
            textStyle = Source, cursorBrush = SolidColor(Accent), visualTransformation = Styled,
            keyboardOptions = KeyboardOptions(capitalization = capitalization),
            decorationBox = { field ->
                Box {
                    if (text == "# ") Text(Hint, Modifier.clearAndSetSemantics {}, style = Source, color = Dim)
                    field()
                }
            },
        )
        if (model.taskAdded && !model.saveFailed) Row(
            Modifier.align(Alignment.BottomCenter).padding(bottom = 16.dp).background(Button, CircleShape)
                .padding(horizontal = 20.dp, vertical = 12.dp).semantics { liveRegion = LiveRegionMode.Polite },
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("✓", color = Marker, fontWeight = FontWeight.Bold, modifier = Modifier.clearAndSetSemantics {})
            Text("Task added", Modifier.padding(start = 10.dp), style = MaterialTheme.typography.bodyMedium)
        }
    }
    HorizontalDivider(color = Rule)
    Thumbnails(model)
    if (due != null) {
        val at = Instant.ofEpochMilli(due).atZone(ZoneId.systemDefault())
        val label = if (at.toLocalDate() == LocalDate.now()) "Today, ${time(due)}" else reminderTime(due)
        Row(
            Modifier.padding(horizontal = 14.dp, vertical = 6.dp).clip(CircleShape)
                .background(Accent.copy(alpha = 0.15f)).border(1.dp, Accent.copy(alpha = 0.5f), CircleShape),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                Modifier.weight(1f, fill = false).clickable(onClickLabel = "Change reminder", role = Role.Button) {
                    model.pickReminder(model.id)
                }.heightIn(min = 48.dp).padding(start = 14.dp, end = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(painterResource(R.drawable.ic_clock), null, Modifier.size(20.dp), Accent)
                Text(label, Modifier.padding(start = 10.dp), color = Accent, fontSize = 14.sp, fontWeight = FontWeight.Bold)
            }
            IconAction(R.drawable.ic_close, "Cancel reminder") { reminders.cancel(model.id) }
        }
    }
    model.promptQuery?.let { prefix ->
        val names = model.promptNames
        val matches = remember(names, prefix) { names.filter { it.startsWith(prefix, ignoreCase = true) } }
        if (matches.isNotEmpty()) LazyRow(Modifier.fillMaxWidth().background(Panel)) {
            items(matches, key = { it }) { name ->
                TextButton({ model.choosePrompt(name) }) { Text("/$name", maxLines = 1) }
            }
        }
    }
    val attach = rememberAttachmentAction(model)
    BottomBar(model.visibleBarItems()) { item ->
        val reminder = item == BarItem.REMINDER
        val name = if (reminder && due != null) "Change reminder" else item.label
        val enabled = when (item) {
            BarItem.REMINDER -> written && unfinished
            BarItem.KITTY -> written && unfinished && model.id !in model.live.links
            else -> true
        }
        Action(name, enabled, {
            when (item) {
                BarItem.PHOTO, BarItem.CAMERA -> attach(item)
                BarItem.REMINDER -> model.pickReminder(model.id)
                BarItem.KITTY -> sendToPc(Over.LIVE)
                else -> model.format(item.markdown())
            }
        }) {
            if (reminder && due != null) Box(Modifier.size(40.dp).background(Accent.copy(alpha = 0.2f), CircleShape), contentAlignment = Alignment.Center) {
                Icon(painterResource(R.drawable.ic_reminder), null, tint = Accent)
            } else item.Symbol()
        }
    }
    when (over) {
        Over.NEW_TAG -> NewTag(model) { over = null }
        Over.MANAGE_TAGS -> ManageTags(model) { over = null }
        Over.SEND, Over.LIVE -> Computers(model, startLive = over == Over.LIVE) { over = null; model.selection = null }
        Over.DELETE -> ConfirmDelete(1, { model.delete(model.id) }) { over = null }
        else -> {}
    }
}

@Composable
private fun CheckboxMenuItem(label: String, checked: Boolean, onClick: () -> Unit) {
    DropdownMenuItem({ Text(label) }, onClick, Modifier.semantics {
        role = Role.Checkbox
        toggleableState = ToggleableState(checked)
    }, trailingIcon = { Checkbox(checked, null) })
}

@Composable
private fun SelectionBar(model: Model, shown: List<Task>, send: () -> Unit, delete: () -> Unit) {
    val count = model.selected.size
    val state = when (count) {
        0 -> ToggleableState.Off
        shown.size -> ToggleableState.On
        else -> ToggleableState.Indeterminate
    }
    val all = state == ToggleableState.On
    Bar {
        IconAction(R.drawable.ic_close, "Cancel selection") { model.selection = null }
        Text("$count of ${shown.size}", Modifier.weight(1f), autoSize = TextAutoSize.StepBased(10.sp, 16.sp), maxLines = 2)
        Row(
            Modifier.weight(1.6f).height(48.dp).triStateToggleable(state, enabled = shown.isNotEmpty(), role = Role.Checkbox) {
                model.selection = if (all) emptySet() else shown.mapTo(mutableSetOf()) { it.id }
            },
            horizontalArrangement = Arrangement.Center,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TriStateCheckbox(state, null, enabled = shown.isNotEmpty())
            Text(if (all) "Clear all" else "Select all", Modifier.padding(start = 4.dp), color = Accent,
                style = MaterialTheme.typography.labelLarge, autoSize = TextAutoSize.StepBased(10.sp, 14.sp), maxLines = 1)
        }
        if (model.defaultPc == null) IconAction(R.drawable.ic_sent, "Send to PC", count > 0, send)
        else Box(
            Modifier.size(48.dp).clip(CircleShape).combinedClickable(enabled = count > 0, role = Role.Button, onLongClickLabel = "Send options", onLongClick = send) {
                if (!model.sendToDefault()) send()
            }.semantics { contentDescription = "Send to PC" },
            contentAlignment = Alignment.Center,
        ) { Icon(painterResource(R.drawable.ic_sent), null, tint = if (count > 0) LocalContentColor.current else Dim) }
        IconAction(R.drawable.ic_delete, "Delete selected", count > 0, delete)
    }
}

@Composable
private fun TasksScreen(model: Model) {
    val selecting = model.selection != null
    // Editors back out to this list, so Back here leaves the app.
    BackHandler(selecting) { model.selection = null }
    var customize by rememberSaveable { mutableStateOf(false) }
    if (customize) CustomizeBar(model) { customize = false }
    var backups by rememberSaveable { mutableStateOf(false) }
    if (backups) BackupSheet { backups = false }
    var computers by remember { mutableStateOf(false) }
    var deleteSelected by remember { mutableStateOf(false) }
    if (computers) Computers(model) { computers = false }
    if (deleteSelected) ConfirmDelete(model.selected.size, { model.delete(model.selected) }) { deleteSelected = false }
    // No filter is every tag; an empty one is the tasks without a tag.
    var filter by rememberSaveable { mutableStateOf<String?>(null) }
    var filtering by remember { mutableStateOf(false) }
    // Not searching until the search is opened.
    var query by rememberSaveable { mutableStateOf<String?>(null) }
    var done by rememberSaveable { mutableStateOf(false) }
    var menu by remember { mutableStateOf(false) }
    val context = LocalContext.current
    var running by remember { mutableStateOf(KeepRunning.isOn(context)) }
    var deleting by rememberSaveable { mutableStateOf<Long?>(null) }
    val shown = model.all.filter {
        (filter == null || (it.tag ?: "") == filter) && (done || it.state != TaskState.DONE) && (query.isNullOrBlank() || it.text.contains(query!!.trim(), ignoreCase = true))
    }.sortedByDescending { it.updated }
    // A live task may complete and leave the filtered list during selection.
    val selected = model.selected
    if (selected.isNotEmpty() && shown.count { it.id in selected } != selected.size) {
        LaunchedEffect(shown, selected) {
            model.selection = selected.intersect(shown.map { it.id })
            deleteSelected = false
            computers = false
        }
    }
    Box(Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize()) {
            if (selecting) SelectionBar(model, shown, { computers = true }, { deleteSelected = true })
            else Bar {
                val search = query
                if (search == null) Text("Tasks", Modifier.weight(1f).padding(start = 12.dp).semantics { heading() }, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                else {
                    val focus = remember { FocusRequester() }
                    LaunchedEffect(Unit) { focus.requestFocus() }
                    BasicTextField(
                        search, { query = it }, Modifier.weight(1f).padding(horizontal = 12.dp).focusRequester(focus).semantics { contentDescription = "Search" },
                        textStyle = Source, cursorBrush = SolidColor(Accent), singleLine = true,
                        decorationBox = { field -> Box { if (search.isEmpty()) Text("Search", style = Source, color = Dim); field() } },
                    )
                }
                if (model.showTagFilter) Box {
                    Chooser("Filter by tag", { filtering = true }) {
                        Icon(painterResource(R.drawable.ic_filter), null, Modifier.size(18.dp), if (filter == null) Ink else Accent)
                        Text(shown.size.toString(), style = MaterialTheme.typography.bodyMedium)
                    }
                    DropdownMenu(filtering, { filtering = false }) {
                        for ((value, label) in listOf(null to "All tags", "" to "Untagged") + model.tags().map { it to it })
                            DropdownMenuItem({ Text(label, color = if (value == filter) Accent else Ink) }, { filter = value; filtering = false })
                    }
                }
                Action("Select tasks", shown.isNotEmpty(), { model.selection = emptySet() }) {
                    Icon(painterResource(R.drawable.ic_select), null, tint = if (shown.isEmpty()) Dim else Accent)
                }
                IconAction(if (search == null) R.drawable.ic_search else R.drawable.ic_close, if (search == null) "Search" else "Close search") { query = if (search == null) "" else null }
                Box {
                    IconAction(R.drawable.ic_more, "More") { menu = true }
                    DropdownMenu(menu, { menu = false }) {
                        DropdownMenuItem({ Text(if (done) "Hide completed" else "Show completed") }, { done = !done; menu = false })
                        CheckboxMenuItem("Show tag filter", model.showTagFilter) {
                            model.toggleTagFilter()
                            filter = null
                            menu = false
                        }
                        DropdownMenuItem({ Text("Customize bottom bar") }, { menu = false; customize = true })
                        CheckboxMenuItem("Enter on empty line saves", model.saveOnEmptyLine) {
                            model.toggleSaveOnEmptyLine()
                            menu = false
                        }
                        DropdownMenuItem({ Text(if (running) "Stop running in background" else "Keep running in background") }, {
                            running = !running
                            KeepRunning.set(context, running)
                            menu = false
                        })
                        HorizontalDivider(color = Rule)
                        DropdownMenuItem({ Text("Google Drive backups") }, { menu = false; backups = true })
                        DropdownMenuItem({ Text("Pair with computer") }, { menu = false; model.save(); model.screen = Screen.SCAN })
                        if (model.computers.isNotEmpty()) DropdownMenuItem({ Text("Paired computers") }, { menu = false; computers = true })
                    }
                }
            }
            NotSaved(model)
            if (shown.isEmpty()) Text(if (model.all.isEmpty()) "No tasks yet." else "No tasks to show.", Modifier.padding(16.dp), Muted)
            LazyColumn(Modifier.fillMaxSize()) {
                for ((state, label) in listOf(TaskState.IN_PROGRESS to "IN PROGRESS", TaskState.OPEN to "OPEN", TaskState.DONE to "COMPLETED")) {
                    val rows = shown.filter { it.state == state }
                    if (rows.isEmpty()) continue
                    item(label) { Text(label, Modifier.padding(start = 16.dp, top = 14.dp, bottom = 6.dp).semantics { heading() }, color = Dim, fontSize = 11.sp, letterSpacing = 1.sp) }
                    items(rows, { it.id }) { task -> TaskRow(task, model) { deleting = task.id } }
                }
                // The last task is not left under the button.
                item("end") { Spacer(Modifier.height(96.dp)) }
            }
        }
        if (!selecting) Box(Modifier.align(Alignment.BottomEnd).padding(20.dp)) {
            Named("New task") { FloatingActionButton(model::next, shape = CircleShape, containerColor = Accent, contentColor = OnAccent) { Icon(painterResource(R.drawable.ic_add), "New task") } }
        }
    }
    deleting?.let { id -> ConfirmDelete(1, { model.delete(id) }) { deleting = null } }
}

@Composable
private fun TaskRow(task: Task, model: Model, onDelete: () -> Unit) {
    var menu by remember { mutableStateOf(false) }
    val active = task.state == TaskState.IN_PROGRESS
    val fresh = task.id in model.fresh
    val sent = model.computers.filter { task.id in it.sent }.joinToString { it.title() }
    val due = (LocalContext.current.applicationContext as PinoteApp).reminders.scheduled(task.id)
    val selection = model.selection
    val checked = task.id in selection.orEmpty()
    val action = if (selection == null) {
        Modifier.combinedClickable(onLongClickLabel = "Actions", onLongClick = { menu = true }) { model.open(task) }
    } else Modifier.toggleable(checked, role = Role.Checkbox) {
        model.selection = if (it) model.selected + task.id else model.selected - task.id
    }
    Box {
        Row(Modifier.fillMaxWidth().background(if (fresh) Accent.copy(alpha = 0.12f) else if (active) Panel else Color.Transparent)
            .semantics { if (fresh) stateDescription = "Received from computer" }
            .then(action).height(IntrinsicSize.Min)) {
            Box(Modifier.width(3.dp).fillMaxHeight().background(if (active) Accent else Color.Transparent))
            Column(Modifier.weight(1f).heightIn(min = 64.dp).padding(start = 13.dp, end = 16.dp, top = 9.dp, bottom = 9.dp), Arrangement.spacedBy(2.dp, Alignment.CenterVertically)) {
                Text(
                    title(task.text).ifEmpty { "Untitled" }, maxLines = 1, overflow = TextOverflow.Ellipsis, fontSize = 15.sp, fontWeight = FontWeight.Bold,
                    color = if (task.state == TaskState.DONE) Dim else Ink,
                )
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(painterResource(R.drawable.ic_tag), null, Modifier.size(14.dp), Muted)
                    Text(task.tag ?: "Untagged", Modifier.weight(1f).padding(start = 6.dp), color = Muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(time(task.updated), color = Dim, fontSize = 12.sp)
                }
                if (due != null) Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(painterResource(R.drawable.ic_reminder), "Reminder", Modifier.size(14.dp), Accent)
                    Text(reminderTime(due), Modifier.padding(start = 6.dp), color = Accent, fontSize = 13.sp, fontWeight = FontWeight.Bold)
                }
                model.live.links[task.id]?.let { link ->
                    val label = model.live.label(task.id)
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        val tint = if (link.unread) Accent else if (label == "Pi working") Marker else Muted
                        Icon(painterResource(R.drawable.ic_code), null, Modifier.size(16.dp), tint)
                        Text(label, Modifier.padding(start = 6.dp), color = tint, fontSize = 13.sp)
                    }
                }
                if (sent.isNotEmpty()) Text("Sent to $sent", color = Accent, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            if (selection != null) Checkbox(checked, null, Modifier.align(Alignment.CenterVertically).width(48.dp))
        }
        DropdownMenu(menu, { menu = false }) {
            @Composable fun item(label: String, color: Color = Ink, act: () -> Unit) = DropdownMenuItem({ Text(label, color = color) }, { menu = false; act() })
            when (task.state) {
                TaskState.OPEN -> item("Start") { model.setState(task.id, TaskState.IN_PROGRESS) }
                TaskState.IN_PROGRESS -> item("Stop") { model.setState(task.id, TaskState.OPEN) }
                TaskState.DONE -> {}
            }
            if (task.state == TaskState.DONE) item("Reopen") { model.setState(task.id, TaskState.OPEN) }
            else item("Complete") { model.setState(task.id, TaskState.DONE) }
            if (task.state != TaskState.DONE) ReminderItems(model, task.id) { menu = false }
            item("Delete", Danger, onDelete)
        }
    }
    HorizontalDivider(Modifier.padding(horizontal = 16.dp), color = Color(0xFF2F3643))
}
