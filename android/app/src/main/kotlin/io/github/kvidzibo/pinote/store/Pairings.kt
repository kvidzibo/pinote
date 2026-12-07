package io.github.kvidzibo.pinote.store

import io.github.kvidzibo.pinote.link.KeyVault
import io.github.kvidzibo.pinote.link.PairingCode
import io.github.kvidzibo.pinote.link.long
import io.github.kvidzibo.pinote.link.string
import java.io.File
import java.io.IOException
import java.security.SecureRandom
import javax.crypto.SecretKey
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** The paired computer. [lastHost] is the address that last answered, tried first. */
data class Pairing(val hosts: List<String>, val port: Int, val name: String, val number: Long, val lastHost: String? = null) {
    val ref get() = PairingRef(name, number)

    /** The addresses in the order of the code, the one that last worked first. */
    fun order(): List<String> = if (lastHost in hosts) listOf(lastHost!!) + (hosts - lastHost) else hosts
}

/** The pairing: its key in the vault, the rest in a file. The cached lists belong to it and go when it does. */
class Pairings(dir: File, private val vault: KeyVault, private val cache: ListCache, private val newNumber: () -> Long = { SecureRandom().nextLong() }) {
    private val file = File(dir, "pairing.json")

    /** The pairing and its key, or nothing when not paired. A lost key, as after a reset, reads as not paired. */
    @Synchronized fun current(): Pair<Pairing, SecretKey>? {
        val pairing = try {
            file.readObject()?.let { saved ->
                Pairing(
                    hosts = (saved["hosts"] as? JsonArray)?.mapNotNull { it.string() }?.takeIf { it.isNotEmpty() } ?: return null,
                    port = saved["port"].long()?.toInt() ?: return null, name = saved["name"].string() ?: return null,
                    number = saved["number"].long() ?: return null, lastHost = saved["lastHost"].string(),
                )
            }
        } catch (_: IOException) {
            null
        } ?: return null
        return vault.get()?.let { pairing to it }
    }

    /**
     * Replaces the pairing. The file is removed first and durably, so an interruption leaves the phone not paired
     * rather than with one computer's address and another's key.
     */
    @Synchronized fun pair(code: PairingCode): Pairing {
        unpair()
        vault.put(code.key)
        return Pairing(code.hosts, code.port, code.name, newNumber()).also(::save)
    }

    @Synchronized fun unpair() {
        file.remove()
        vault.delete()
        cache.clear()
    }

    /** Remembers the address that answered, unless the phone was paired again since. */
    @Synchronized fun worked(number: Long, host: String) {
        val pairing = current()?.first ?: return
        if (pairing.number == number && pairing.lastHost != host) save(pairing.copy(lastHost = host))
    }

    /** Caches a `list` reply, unless the phone was paired again since it was requested. */
    @Synchronized fun cache(number: Long, lists: Cached) {
        if (current()?.first?.number == number) cache.save(lists)
    }

    private fun save(pairing: Pairing) = file.replaceWith(buildJsonObject {
        put("hosts", JsonArray(pairing.hosts.map(::JsonPrimitive))); put("port", pairing.port); put("name", pairing.name)
        put("number", pairing.number); put("lastHost", pairing.lastHost)
    })
}
