package io.github.kvidzibo.pinote.backup

import io.github.kvidzibo.pinote.store.LiveLink
import io.github.kvidzibo.pinote.store.Pairing
import io.github.kvidzibo.pinote.store.Photo
import io.github.kvidzibo.pinote.store.Saved
import io.github.kvidzibo.pinote.store.TaskState
import io.github.kvidzibo.pinote.store.digest
import java.security.MessageDigest
import java.time.Instant
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Test

class SnapshotsTest {
    @Test fun backupsArePortableVerifiedAndPrunedOnlyForThisInstallation() {
        val files = mutableMapOf<Copy, ByteArray>()
        var time = Instant.parse("2026-11-01T00:00:00Z")
        val drive = object : Drive {
            override fun list() = files.keys.toList()
            override fun upload(name: String, bytes: ByteArray): Copy {
                val hash = MessageDigest.getInstance("SHA-256").digest(bytes).toHexString()
                return Copy(time.toString(), name, time, hash).also { files[it] = bytes }
            }
            override fun download(id: String) = files.entries.single { it.key.id == id }.value
            override fun delete(id: String) { files.keys.removeIf { it.id == id } }
        }
        val phone = Snapshots(drive, "phone")
        val saved = Saved(lastTag = "Home", tags = listOf("Work"))
            .put(1, "# 備份\n- \"test\"", "Home", 500, TaskState.DONE)
        val hash = "private photo".encodeToByteArray().digest()
        val link = LiveLink("secret", "private-run", pendingId = "private-receipt", pendingText = "private reply",
            draft = "private draft ![](pinote:sha256-$hash)", draftImages = setOf(hash))
        fun Saved.withPhoneData() = copy(
            computers = listOf(Pairing(listOf("192.168.0.1"), 4400, "computer", "secret")),
            live = mapOf(1L to link), images = mapOf(hash to Photo { error("Drive must not read draft photos") }))
        fun assertTaskDataOnly(copy: Copy) {
            val json = files.getValue(copy).decodeToString()
            for (marker in listOf("secret", "private-run", "private-receipt", "private reply", "private draft", hash))
                assertFalse(json.contains(marker))
        }
        val original = phone.backup(saved.withPhoneData(), false)
        assertTaskDataOnly(original)
        time = time.plusSeconds(1)
        assertEquals(original, phone.backup(saved, true))
        val replacement = Snapshots(drive, "replacement")
        val current = Saved().put(1, "Different task", null, 100)
        assertEquals(saved, replacement.prepareRestore(original, current.withPhoneData()))
        assertTaskDataOnly(drive.list().single { it.safety })
        assertEquals(current, drive.read(drive.list().single { it.safety }))
        files.getValue(original)[0] = 0
        assertThrows(BackupError::class.java) { replacement.prepareRestore(original, current) }
        assertEquals(2, files.size)
        repeat(52) {
            time = time.plusSeconds(86400)
            replacement.backup(current.put(1, "Day $it", null, it.toLong()), true)
        }
        assertEquals(7 + 4 + 1 + 1, files.size)
        assertEquals(original, drive.list().first())
        assertEquals(current, drive.read(drive.list().single { it.safety }))
    }
}
