package io.github.kvidzibo.pinote.ui

import android.Manifest
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts.CreateDocument
import androidx.activity.result.contract.ActivityResultContracts.PickVisualMedia
import androidx.activity.result.contract.ActivityResultContracts.RequestPermission
import androidx.activity.result.contract.ActivityResultContracts.TakePicture
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import io.github.kvidzibo.pinote.editor.Edit
import io.github.kvidzibo.pinote.store.IMAGE_LIMIT
import io.github.kvidzibo.pinote.store.Photo
import io.github.kvidzibo.pinote.store.digest
import io.github.kvidzibo.pinote.editor.imageRef
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.ByteBuffer
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private fun decode(source: ImageDecoder.Source, side: Int) = ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
    decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
    val size = info.size
    val longest = maxOf(size.width, size.height)
    if (longest > side) decoder.setTargetSize(maxOf(1, size.width * side / longest), maxOf(1, size.height * side / longest))
}

@Composable
internal fun rememberAttachmentAction(
    model: Model,
    attach: (Long, ByteArray, String) -> Unit = model::attach,
    processing: (Boolean) -> Unit = {},
): (BarItem) -> Unit {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var task by rememberSaveable { mutableLongStateOf(0L) }
    var path by rememberSaveable { mutableStateOf<String?>(null) }
    fun add(uri: Uri, shot: File? = null) {
        val target = task
        scope.launch {
            processing(true)
            try {
                val (bytes, hash) = withContext(Dispatchers.IO) {
                    val bitmap = decode(ImageDecoder.createSource(context.contentResolver, uri), 2560)
                    val out = ByteArrayOutputStream()
                    try {
                        check(bitmap.compress(Bitmap.CompressFormat.WEBP_LOSSY, 85, out))
                        require(out.size() in 1..IMAGE_LIMIT)
                        out.toByteArray().let { it to it.digest() }
                    } finally { bitmap.recycle() }
                }
                attach(target, bytes, hash)
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (_: Exception) {
                model.message = "Cannot attach this image. Try a smaller photo."
            } finally {
                processing(false)
                shot?.delete()
            }
        }
    }
    val picker = rememberLauncherForActivityResult(PickVisualMedia()) { uri -> uri?.let { add(it) } }
    val camera = rememberLauncherForActivityResult(TakePicture()) { ok ->
        path?.let {
            val shot = File(it)
            if (ok) add(Uri.fromFile(shot), shot) else shot.delete()
        }
        path = null
    }
    val permission = rememberLauncherForActivityResult(RequestPermission()) { granted ->
        if (!granted) model.message = "Allow camera access to take a photo."
        else try {
            val dir = File(context.cacheDir, "shots").apply { mkdirs() }
            val shot = File.createTempFile("photo", ".jpg", dir)
            path = shot.absolutePath
            camera.launch(FileProvider.getUriForFile(context, context.packageName + ".photos", shot))
        } catch (_: Exception) {
            path?.let { File(it).delete() }
            path = null
            model.message = "Cannot open the camera."
        }
    }
    return { item ->
        task = model.id
        if (item == BarItem.PHOTO) picker.launch(PickVisualMediaRequest(PickVisualMedia.ImageOnly))
        else permission.launch(Manifest.permission.CAMERA)
    }
}

@Composable
private fun Picture(photo: Photo?, side: Int, modifier: Modifier) {
    var failed by remember(photo, side) { mutableStateOf(false) }
    val bitmap by produceState<Bitmap?>(null, photo, side) {
        value = withContext(Dispatchers.IO) {
            try { photo?.let { decode(ImageDecoder.createSource(ByteBuffer.wrap(it.read())), side) } }
            catch (_: Exception) { null }
        }
        failed = value == null
    }
    bitmap?.let { Image(it.asImageBitmap(), "Attached image", modifier) }
        ?: Text(if (failed || photo == null) "Image unavailable" else "…", modifier)
}

@Composable
internal fun Thumbnails(model: Model, text: String = model.editor.text, format: (((Edit) -> Edit) -> Unit)? = model::format,
    allowed: Set<String>? = null) {
    val hashes = remember(text, allowed) {
        imageRef.findAll(text).map { it.groupValues[1] }.filter { allowed == null || it in allowed }.distinct().toList()
    }
    if (hashes.isEmpty()) return
    var preview by rememberSaveable(model.id) { mutableStateOf<String?>(null) }
    LazyRow(Modifier.fillMaxWidth(), contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp)) {
        items(hashes, key = { it }) { hash ->
            Picture(model.images[hash], 180, Modifier.height(64.dp).widthIn(64.dp, 144.dp).clickable { preview = hash }.padding(3.dp))
        }
    }
    preview?.takeIf { it in hashes }?.let { hash ->
        Sheet({ preview = null }) {
            Picture(model.images[hash], 2048, Modifier.fillMaxWidth().fillMaxHeight(0.65f))
            Row {
                if (format == null) SaveReplyImage(model.images[hash])
                else TextButton({
                    format { edit ->
                        val match = imageRef.findAll(edit.text).firstOrNull { it.groupValues[1] == hash }
                        if (match == null) edit else Edit(edit.text.removeRange(match.range), match.range.first)
                    }
                    preview = null
                }) { Text("Remove image") }
                TextButton({ preview = null }) { Text("Close") }
            }
        }
    }
}

// Phone reply attachments are encoded as WebP by rememberAttachmentAction.
@Composable
private fun SaveReplyImage(photo: Photo?) {
    val resolver = LocalContext.current.contentResolver
    val scope = rememberCoroutineScope()
    var failed by remember(photo) { mutableStateOf(false) }
    val save = rememberLauncherForActivityResult(CreateDocument("image/webp")) { uri ->
        if (uri != null && photo != null) scope.launch {
            try {
                withContext(Dispatchers.IO) {
                    checkNotNull(resolver.openOutputStream(uri)).use { it.write(photo.read()) }
                }
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (_: Exception) {
                failed = true
            }
        }
    }
    TextButton({ failed = false; save.launch("reply.webp") }, enabled = photo != null) {
        Text(if (failed) "Save failed. Try again" else "Save image")
    }
}
