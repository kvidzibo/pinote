package io.github.kvidzibo.pinote.store

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** Replaces the file as a whole and durably: a reader sees the old text or the new one, also after a crash. */
internal fun File.replaceWith(json: JsonElement) {
    val next = File(parentFile, "$name.tmp")
    try {
        FileOutputStream(next).use {
            it.write(json.toString().toByteArray())
            it.fd.sync()
        }
        Files.move(next.toPath(), toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
    } catch (error: IOException) {
        // A write that failed, as on a full disk, leaves nothing behind to keep it full.
        next.delete()
        throw error
    }
    syncDirectory()
}

/** Removes the file durably, with what an interrupted replacement left beside it: it does not come back after a power loss. */
internal fun File.remove() {
    Files.deleteIfExists(toPath())
    Files.deleteIfExists(File(parentFile, "$name.tmp").toPath())
    syncDirectory()
}

// The rename or removal itself is on disk before this returns: a note marked as sent stays so through a power loss.
private fun File.syncDirectory() = FileChannel.open(toPath().toAbsolutePath().parent, StandardOpenOption.READ).use { it.force(true) }

/** The saved object, or nothing if there is no file. */
internal fun File.readObject(): JsonObject? {
    if (!exists()) return null
    return try {
        Json.parseToJsonElement(readText()) as? JsonObject
    } catch (_: SerializationException) {
        null
    } ?: throw IOException("$name is not readable")
}
