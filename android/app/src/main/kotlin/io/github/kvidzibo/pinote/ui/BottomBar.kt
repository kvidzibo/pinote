package io.github.kvidzibo.pinote.ui

import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.SheetValue
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameMillis
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.zIndex
import io.github.kvidzibo.pinote.R
import kotlin.math.roundToInt

// Names are preference keys; declaration order is the default.
internal enum class BarItem(val label: String, @DrawableRes val icon: Int = 0, val letter: String = "") {
    PHOTO("Attach image", R.drawable.ic_photo),
    CAMERA("Take photo", R.drawable.ic_camera),
    REMINDER("Set reminder", R.drawable.ic_bell),
    KITTY("Start in Kitty", R.drawable.ic_kitty),
    SLASH("Slash command", letter = "/"),
    OUTDENT("Outdent", R.drawable.ic_outdent),
    INDENT("Indent", R.drawable.ic_indent),
    HEADING("Heading", letter = "#"),
    BULLET("Bullet", R.drawable.ic_list),
    BOLD("Bold", letter = "B"),
    ITALIC("Italic", letter = "I"),
    CODE("Code", R.drawable.ic_code),
    LINK("Link", R.drawable.ic_link);

    companion object {
        fun order(saved: String?): List<BarItem> {
            if (saved == null) return entries.toList()
            val known = saved.split(',').mapNotNullTo(mutableListOf()) { name -> entries.find { it.name == name } }
            // Upgrade a custom order without moving any of the user's existing buttons.
            if (KITTY !in known && REMINDER in known) known.add(known.indexOf(REMINDER) + 1, KITTY)
            if (SLASH !in known && KITTY in known) known.add(known.indexOf(KITTY) + 1, SLASH)
            return (known + entries).distinct()
        }
    }

    @Composable
    fun Symbol() {
        if (icon != 0) Icon(painterResource(icon), null)
        else Text(letter, fontSize = 18.sp, fontWeight = FontWeight.Bold, fontStyle = if (this == ITALIC) FontStyle.Italic else FontStyle.Normal)
    }
}

internal fun Model.visibleBarItems(order: List<BarItem> = barOrder) =
    if (computers.isEmpty()) order - BarItem.KITTY else order

@Composable
internal fun BottomBar(order: List<BarItem>, button: @Composable (BarItem) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val grouped = order == BarItem.entries || order == BarItem.entries - BarItem.KITTY
    Row(Modifier.fillMaxWidth().height(48.dp).background(colors.surfaceContainerLow).horizontalScroll(rememberScrollState()), verticalAlignment = Alignment.CenterVertically) {
        for (item in order) {
            if (grouped && (item == BarItem.OUTDENT || item == BarItem.HEADING))
                Spacer(Modifier.padding(horizontal = 4.dp).width(1.dp).height(24.dp).background(colors.outlineVariant))
            button(item)
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun CustomizeBar(model: Model, close: () -> Unit) {
    var order by rememberSaveable { mutableStateOf(model.barOrder) }
    val colors = MaterialTheme.colorScheme
    ModalBottomSheet(
        close, sheetState = rememberBottomSheetState(SheetValue.Hidden, setOf(SheetValue.Hidden, SheetValue.Expanded)),
        sheetGesturesEnabled = false, dragHandle = null, containerColor = colors.surfaceContainer,
    ) {
        Row(Modifier.padding(start = 20.dp, end = 12.dp, top = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text("Bottom bar", Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
            TextButton({ order = BarItem.entries.toList() }) { Text("Reset") }
        }
        Text("Drag a handle to change the order.", Modifier.padding(start = 20.dp, end = 20.dp, bottom = 12.dp),
            color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
        // A drag can move the same item several times before the next recomposition.
        val visible by remember { derivedStateOf { model.visibleBarItems(order) } }
        BottomBar(visible) { item ->
            Box(Modifier.size(48.dp).clearAndSetSemantics {}, contentAlignment = Alignment.Center) { item.Symbol() }
        }
        ReorderItems(visible, Modifier.weight(1f, fill = false)) { item, to ->
            // Keep the hidden Kitty action in the saved order while unpaired.
            val from = order.indexOf(item)
            val target = order.indexOf(visible[to])
            if (from != target) order = order.toMutableList().apply { add(target, removeAt(from)) }
        }
        HorizontalDivider()
        Row(Modifier.fillMaxWidth().padding(12.dp), Arrangement.spacedBy(8.dp, Alignment.End), Alignment.CenterVertically) {
            TextButton(close) { Text("Cancel") }
            Button({ model.saveBarOrder(order); close() }) { Text("Save") }
        }
    }
}

@Composable
private fun ReorderItems(order: List<BarItem>, modifier: Modifier, move: (BarItem, Int) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val scroll = rememberScrollState()
    val rowHeight = 52.dp
    val height = with(LocalDensity.current) { rowHeight.roundToPx() }
    val latestOrder by rememberUpdatedState(order)
    var dragging by remember { mutableStateOf<BarItem?>(null) }
    var top by remember { mutableFloatStateOf(0f) }
    fun position(item: BarItem) {
        move(item, ((top + scroll.value) / height).roundToInt().coerceIn(order.indices))
    }
    // Keep the grabbed row under the finger while the list scrolls at either edge.
    LaunchedEffect(dragging) {
        val item = dragging ?: return@LaunchedEffect
        var last = withFrameMillis { it }
        while (dragging == item) {
            val now = withFrameMillis { it }
            val edge = minOf(0f, top) + maxOf(0f, top + height - scroll.viewportSize)
            if (edge != 0f) {
                scroll.scrollBy(edge.coerceIn(-height.toFloat(), height.toFloat()) * (now - last) / 120f)
                position(item)
            }
            last = now
        }
    }
    Column(modifier.verticalScroll(scroll).padding(horizontal = 12.dp)) {
        order.forEachIndexed { index, item ->
            key(item) {
                val active = dragging == item
                val row = if (!active) Modifier else Modifier.zIndex(1f)
                    .graphicsLayer {
                        val bottom = (scroll.viewportSize - height).coerceAtLeast(0).toFloat()
                        translationY = top.coerceIn(0f, bottom) + scroll.value - index * height
                    }
                    .background(colors.primary.copy(alpha = 0.2f), RoundedCornerShape(12.dp))
                Row(row.fillMaxWidth().height(rowHeight).semantics(mergeDescendants = true) {
                    customActions = buildList {
                        if (index > 0) add(CustomAccessibilityAction("Move up") { move(item, index - 1); true })
                        if (index < order.lastIndex) add(CustomAccessibilityAction("Move down") { move(item, index + 1); true })
                    }
                }, verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.size(48.dp), contentAlignment = Alignment.Center) { item.Symbol() }
                    Text(item.label, Modifier.weight(1f).padding(start = 8.dp))
                    Column(Modifier.size(48.dp).semantics { contentDescription = "Move ${item.label}" }
                        .pointerInput(height) {
                            detectVerticalDragGestures(
                                onDragStart = {
                                    top = (latestOrder.indexOf(item) * height - scroll.value).toFloat()
                                    dragging = item
                                },
                                onDragEnd = { dragging = null },
                                onDragCancel = { dragging = null },
                            ) { change, delta ->
                                change.consume()
                                top += delta
                                position(item)
                            }
                        }, Arrangement.spacedBy(5.dp, Alignment.CenterVertically), Alignment.CenterHorizontally) {
                        repeat(2) { Spacer(Modifier.size(20.dp, 2.dp).background(colors.onSurfaceVariant)) }
                    }
                }
            }
        }
    }
}
