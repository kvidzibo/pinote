package io.github.kvidzibo.pinote.backup

import io.github.kvidzibo.pinote.link.long
import io.github.kvidzibo.pinote.link.string
import io.github.kvidzibo.pinote.store.Saved
import io.github.kvidzibo.pinote.store.encoded
import io.github.kvidzibo.pinote.store.hashes
import io.github.kvidzibo.pinote.store.photos
import io.github.kvidzibo.pinote.store.parseTasks
import java.io.IOException
import java.security.MessageDigest
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put

internal const val MAX_BYTES = 8 * 1024 * 1024
internal class BackupError(val reason: String) : IOException(reason)

internal data class Copy(val id: String, val name: String, val time: Instant, val hash: String) {
    val safety get() = name.endsWith("-before.json")
}

internal interface Drive {
    fun list(): List<Copy>
    fun upload(name: String, bytes: ByteArray): Copy
    fun download(id: String): ByteArray
    fun delete(id: String)
}

private fun ByteArray.hash() = MessageDigest.getInstance("SHA-256").digest(this).toHexString()

private fun Saved.checkTags() {
    // Store reads a tag alongside up to 1 MB of text in a 2 MB cursor window.
    if (tasks.any { (it.tag?.length ?: 0) > 250_000 } || (lastTag?.length ?: 0) > 250_000 ||
        JsonArray(tags.map(::JsonPrimitive)).toString().encodeToByteArray().size > 1_000_000)
        throw BackupError("Tags exceed the backup size limit.")
}

// Project only task data. No computer addresses, aliases, receipts or other device state.
private fun encode(saved: Saved): ByteArray {
    saved.checkTags()
    val limit = BackupError("Tasks exceed the 8 MB Drive backup limit.")
    val out = StringBuilder()
    val used = saved.tasks.hashes()
    val images = saved.images.filterKeys { it in used }
    val version = if (images.isEmpty()) 1 else 2
    out.append("""{"version":$version,"lastTag":""").append(JsonPrimitive(saved.lastTag))
        .append(""","tags":""").append(JsonArray(saved.tags.map(::JsonPrimitive))).append(""","tasks":[""")
    saved.tasks.forEachIndexed { index, task ->
        if (out.length + task.text.length > MAX_BYTES) throw limit
        if (index > 0) out.append(',')
        out.append(buildJsonObject {
            put("id", index.toString()); put("text", task.text); put("tag", JsonPrimitive(task.tag))
            put("state", task.state.name); put("created", task.created); put("updated", task.updated)
        })
    }
    out.append(']')
    if (images.isNotEmpty()) out.append(""","images":""").append(images.encoded(MAX_BYTES - out.length) ?: throw limit)
    return out.append("}").toString().encodeToByteArray().also { if (it.size > MAX_BYTES) throw limit }
}

internal fun Drive.read(copy: Copy): Saved {
    val bytes = download(copy.id)
    try {
        require(bytes.hash() == copy.hash)
        val json = Json.parseToJsonElement(bytes.decodeToString(throwOnInvalidSequence = true)).jsonObject
        val version = json["version"].long()
        require(version == 1L || version == 2L)
        val tags = json.getValue("tags").jsonArray.map { requireNotNull(it.string()) }
        val saved = parseTasks(json).copy(tags = tags)
        saved.checkTags()
        return if (version == 1L) saved else saved.copy(images = json.getValue("images").jsonObject.photos(saved.tasks.hashes()))
    } catch (_: Exception) {
        throw BackupError("Damaged or incompatible backup. Nothing restored.")
    }
}

// One per UTC day, then one per earlier ISO week. Keep the last pre-restore copy separately.
internal fun expired(copies: List<Copy>): List<Copy> {
    val days = mutableSetOf<LocalDate>()
    val weeks = mutableSetOf<LocalDate>()
    var safety = false
    var weekly = 0
    return copies.sortedByDescending { it.time }.filter { copy ->
        val day = copy.time.atZone(ZoneOffset.UTC).toLocalDate()
        val week = day.with(java.time.DayOfWeek.MONDAY)
        when {
            copy.safety -> safety.also { safety = true }
            days.size < 7 -> { weeks.add(week); !days.add(day) }
            weekly == 4 || !weeks.add(week) -> true
            else -> { weekly++; false }
        }
    }
}

internal class Snapshots(private val drive: Drive, installation: String) {
    private val regular = "pinote-v1-$installation.json"
    private val safety = "pinote-v1-$installation-before.json"

    fun backup(saved: Saved, automatic: Boolean): Copy {
        val bytes = encode(saved)
        val previous = drive.list().filter { it.name == regular || it.name == safety }
        val latest = previous.filter { it.name == regular }.maxByOrNull { it.time }
        val copy = if (automatic && latest?.hash == bytes.hash()) latest else upload(regular, bytes)
        // Never prune another installation, or anything before a verified upload.
        val older = previous.filterNot { it.id == copy.id }
        // A second upload today must not delete the only pre-deletion copy.
        val protect = older.filter { it.name == regular }.maxByOrNull { it.time }
        for (old in expired(listOf(copy) + older)) if (old != protect) drive.delete(old.id)
        return copy
    }

    fun prepareRestore(selected: Copy, current: Saved): Saved {
        val restored = drive.read(selected)
        upload(safety, encode(current))
        return restored
    }

    private fun upload(name: String, bytes: ByteArray): Copy = drive.upload(name, bytes).also {
        if (it.hash != bytes.hash()) throw BackupError("Drive could not verify the backup. Try again.")
    }
}
