package io.github.kvidzibo.pinote.backup

import io.github.kvidzibo.pinote.store.Pairing
import io.github.kvidzibo.pinote.store.Saved
import io.github.kvidzibo.pinote.store.TaskState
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
        val paired = saved.copy(computers = listOf(Pairing(listOf("192.168.0.1"), 4400, "computer", "secret")))
        val original = phone.backup(paired, false)
        assertFalse(files.getValue(original).decodeToString().contains("secret"))
        time = time.plusSeconds(1)
        assertEquals(original, phone.backup(saved, true))
        val replacement = Snapshots(drive, "replacement")
        val current = Saved().put(1, "Different task", null, 100)
        assertEquals(saved, replacement.prepareRestore(original, current))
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
