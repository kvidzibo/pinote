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
    FileOutputStream(next).use {
        it.write(json.toString().toByteArray())
        it.fd.sync()
    }
    Files.move(next.toPath(), toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
    // The rename itself is on disk before this returns: a note marked as sent stays so through a power loss.
    FileChannel.open(toPath().toAbsolutePath().parent, StandardOpenOption.READ).use { it.force(true) }
}

/** The saved object, or nothing if there is no file. */
internal fun File.readObject(): JsonObject? {
    if (!exists()) return null
    return try {
        Json.parseToJsonElement(readText()) as? JsonObject
    } catch (_: SerializationException) {
        null
    } ?: throw IOException("$name is not readable")
}
