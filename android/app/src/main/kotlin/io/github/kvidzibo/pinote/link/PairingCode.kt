package io.github.kvidzibo.pinote.link

import java.net.URLDecoder
import java.util.Base64

/** What a scanned pairing code holds. [key] is handed to the key vault and not kept. */
class PairingCode(val hosts: List<String>, val port: Int, val key: ByteArray, val name: String)

/** The check a scanned text failed. */
class BadPairingCode(val why: Why) : Exception(why.name) {
    enum class Why { NOT_A_CODE, VERSION, HOSTS, PORT, KEY }
}

private const val PREFIX = "pinote://pair?"
private val OCTET = "(0|[1-9][0-9]?|1[0-9][0-9]|2[0-4][0-9]|25[0-5])"
/** An IPv4 address as a pairing code may hold one: the app never resolves names. */
internal val IPV4 = Regex("$OCTET(\\.$OCTET){3}")
private val KEY = Regex("[A-Za-z0-9_-]{43}")

/** The pairing code in a scanned text. Host names are refused: the app never resolves names. */
fun parsePairingCode(text: String): PairingCode {
    fun bad(why: BadPairingCode.Why): Nothing = throw BadPairingCode(why)
    if (!text.startsWith(PREFIX) || '#' in text) bad(BadPairingCode.Why.NOT_A_CODE)
    val values = HashMap<String, String>()
    for (part in text.substring(PREFIX.length).split('&')) {
        val at = part.indexOf('=')
        if (at < 0) bad(BadPairingCode.Why.NOT_A_CODE)
        val value = try {
            URLDecoder.decode(part.substring(at + 1), Charsets.UTF_8)
        } catch (_: IllegalArgumentException) {
            bad(BadPairingCode.Why.NOT_A_CODE)
        }
        if (values.put(part.substring(0, at), value) != null) bad(BadPairingCode.Why.NOT_A_CODE)
    }
    val version = values["v"] ?: bad(BadPairingCode.Why.NOT_A_CODE)
    if (version != PROTOCOL.toString()) bad(if (version.matches(Regex("[0-9]{1,9}"))) BadPairingCode.Why.VERSION else BadPairingCode.Why.NOT_A_CODE)
    val hosts = values["h"]?.split(',') ?: bad(BadPairingCode.Why.HOSTS)
    if (!hosts.all(IPV4::matches)) bad(BadPairingCode.Why.HOSTS)
    val port = values["p"]?.takeIf { it.matches(Regex("[0-9]{4,5}")) }?.toInt()?.takeIf { it in 1024..65535 } ?: bad(BadPairingCode.Why.PORT)
    val key = values["k"]?.takeIf(KEY::matches)?.let { Base64.getUrlDecoder().decode(it) }?.takeIf { it.size == 32 } ?: bad(BadPairingCode.Why.KEY)
    var name = (values["n"] ?: "").take(64)
    if (name.lastOrNull()?.isHighSurrogate() == true) name = name.dropLast(1)
    return PairingCode(hosts.distinct(), port, key, name)
}
