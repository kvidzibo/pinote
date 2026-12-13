package io.github.kvidzibo.pinote.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.SystemClock
import android.provider.Settings
import android.util.Size
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import io.github.kvidzibo.pinote.R
import java.util.concurrent.Executors

/** Reads a pairing code with the camera and pairs. A text that is not one is explained and the camera keeps looking. */
@Composable
fun Scanner(model: Model, onClose: () -> Unit) {
    BackHandler(onBack = onClose)
    val context = LocalContext.current
    val activity = LocalActivity.current
    fun allowed() = context.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
    var granted by remember { mutableStateOf(allowed()) }
    // Android stops showing its dialog after a second refusal: the permission is then granted in the system settings.
    var silent by rememberSaveable { mutableStateOf(false) }
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
        granted = it
        silent = !it && activity?.shouldShowRequestPermissionRationale(Manifest.permission.CAMERA) != true
    }
    LaunchedEffect(Unit) { if (!granted) ask.launch(Manifest.permission.CAMERA) }
    LifecycleResumeEffect(Unit) {
        granted = allowed()
        onPauseOrDispose {}
    }
    if (!granted) {
        Box(Modifier.fillMaxSize()) {
            Explained("This scanner uses the camera only to read the pairing code from the computer's screen. Nothing is recorded or sent.") {
                if (silent) Button({ context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null))) }) { Text("Open the app's settings") }
                else Button({ ask.launch(Manifest.permission.CAMERA) }) { Text("Allow the camera") }
            }
            Box(Modifier.safeDrawingPadding().padding(8.dp)) { IconAction(R.drawable.ic_close, "Close", onClick = onClose) }
        }
        return
    }
    var busy by remember { mutableStateOf(false) }
    var refusedText by remember { mutableStateOf<String?>(null) }
    var refusedAt by remember { mutableLongStateOf(0L) }
    var problem by remember { mutableStateOf<String?>(null) }
    Box(Modifier.fillMaxSize()) {
        Camera({ problem = "This phone's camera cannot be used: $it" }) { text ->
            // A code refused is read again only after a while, so that the reason can be read and a failed save retried.
            if (busy || text == refusedText && SystemClock.uptimeMillis() - refusedAt < 3000) return@Camera
            busy = true
            model.pair(text) { error ->
                busy = false
                if (error == null) return@pair onClose()
                refusedText = text
                refusedAt = SystemClock.uptimeMillis()
                problem = error
            }
        }
        Box(Modifier.safeDrawingPadding().fillMaxSize().padding(8.dp)) {
            Surface(Modifier.align(Alignment.TopStart), shape = MaterialTheme.shapes.extraLarge, color = MaterialTheme.colorScheme.surface) {
                IconAction(R.drawable.ic_close, "Close", onClick = onClose)
            }
            Viewfinder(Modifier.align(Alignment.Center))
            Surface(Modifier.align(Alignment.BottomCenter).fillMaxWidth(), RoundedCornerShape(20.dp), MaterialTheme.colorScheme.surfaceContainer) {
                Column(Modifier.padding(20.dp), Arrangement.spacedBy(8.dp)) {
                    Text("Pair with a computer", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                    Text(
                        problem ?: "On the computer open Settings → Phone and point the camera at the code.",
                        color = if (problem != null) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
    }
}

/** Corners that show where the code is read best. */
@Composable
private fun Viewfinder(modifier: Modifier) {
    val color = MaterialTheme.colorScheme.primary
    Box(modifier.size(240.dp).drawBehind {
        val arm = 32.dp.toPx()
        val stroke = Stroke(4.dp.toPx(), cap = StrokeCap.Round)
        for ((x, y) in listOf(0f to 0f, size.width to 0f, 0f to size.height, size.width to size.height)) {
            val dx = if (x == 0f) arm else -arm
            val dy = if (y == 0f) arm else -arm
            drawPath(Path().apply { moveTo(x, y + dy); lineTo(x, y); lineTo(x + dx, y) }, color, style = stroke)
        }
    })
}

@Composable
private fun Explained(text: String, action: @Composable () -> Unit) {
    Column(Modifier.fillMaxSize().safeDrawingPadding().padding(24.dp), Arrangement.spacedBy(24.dp, Alignment.CenterVertically), Alignment.CenterHorizontally) {
        Text(text, style = MaterialTheme.typography.bodyLarge)
        action()
    }
}

/** The camera's picture, with every QR code text it reads handed to [onText] on the main thread. */
@Composable
private fun Camera(onFailure: (String) -> Unit, onText: (String) -> Unit) {
    val context = LocalContext.current
    val owner = LocalLifecycleOwner.current
    val view = remember { PreviewView(context) }
    val text by rememberUpdatedState(onText)
    val failure by rememberUpdatedState(onFailure)
    DisposableEffect(owner) {
        val reader = Executors.newSingleThreadExecutor()
        val main = ContextCompat.getMainExecutor(context)
        val starting = ProcessCameraProvider.getInstance(context)
        var open = true
        starting.addListener({
            if (open) try {
                val preview = Preview.Builder().build().also { it.surfaceProvider = view.surfaceProvider }
                val frames = ImageAnalysis.Builder().setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                    .setResolutionSelector(ResolutionSelector.Builder().setResolutionStrategy(ResolutionStrategy(Size(1280, 720), ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER)).build())
                    .build()
                frames.setAnalyzer(reader) { image -> image.use { read(it) }?.let { found -> main.execute { if (open) text(found) } } }
                starting.get().bindToLifecycle(owner, CameraSelector.DEFAULT_BACK_CAMERA, preview, frames)
            } catch (error: Exception) {
                failure(error.message ?: error.javaClass.simpleName)
            }
        }, main)
        onDispose {
            open = false
            if (starting.isDone) try { starting.get().unbindAll() } catch (_: Exception) {}
            reader.shutdown()
        }
    }
    AndroidView({ view }, Modifier.fillMaxSize())
}

/** The brightness plane of a camera frame, without the padding some cameras put after each row. */
private fun read(image: ImageProxy): String? {
    val plane = image.planes[0]
    val pixels = ByteArray(image.width * image.height)
    for (row in 0 until image.height) {
        plane.buffer.position(row * plane.rowStride)
        plane.buffer.get(pixels, row * image.width, image.width)
    }
    return decodeQr(pixels, image.width, image.height)
}
