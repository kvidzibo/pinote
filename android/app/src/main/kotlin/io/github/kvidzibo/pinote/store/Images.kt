package io.github.kvidzibo.pinote.store

import android.graphics.BitmapFactory
import io.github.kvidzibo.pinote.editor.imageRef
import io.github.kvidzibo.pinote.link.string
import java.io.IOException
import java.security.MessageDigest
import java.util.Base64
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

const val IMAGE_LIMIT = 4 * 1024 * 1024
private val reference = Regex("pinote:sha256-([0-9a-f]{64})")
fun imageHashes(text: String) = reference.findAll(text).map { it.groupValues[1] }.toSet()
internal fun liveImageHashes(text: String) = imageRef.findAll(text).map { it.groupValues[1] }.toSet()
fun List<Task>.hashes() = flatMapTo(mutableSetOf()) { imageHashes(it.text) }
fun ByteArray.digest() = MessageDigest.getInstance("SHA-256").digest(this).toHexString()

// Pending images own their bytes until commit. Reopening a large collection loads only hashes.
class Photo(@Volatile internal var read: () -> ByteArray)

fun Map<String, Photo>.encoded(limit: Int): JsonObject? {
    var left = limit
    val data = mutableMapOf<String, JsonPrimitive>()
    for ((hash, photo) in this) {
        val bytes = photo.read()
        left -= (bytes.size + 2) / 3 * 4 + 70
        if (left < 0) return null
        if (bytes.digest() != hash) throw IOException("Damaged image")
        data[hash] = JsonPrimitive(Base64.getEncoder().encodeToString(bytes))
    }
    return JsonObject(data)
}

fun JsonObject.photos(allowed: Set<String>): Map<String, Photo> = entries.associate { (hash, value) ->
    require(hash in allowed)
    val bytes = Base64.getDecoder().decode(requireNotNull(value.string()))
    require(bytes.size in 1..IMAGE_LIMIT && bytes.digest() == hash)
    val info = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, info)
    require(info.outWidth in 1..4096 && info.outHeight in 1..4096 &&
        info.outMimeType in setOf("image/webp", "image/jpeg", "image/png", "image/gif"))
    hash to Photo { bytes }
}
