package io.github.kvidzibo.pinote.link

import javax.crypto.SecretKey

/** Holds the one pairing key so that it can be used but not read back. */
interface KeyVault {
    /** Replaces the key; [bytes] are wiped. */
    fun put(bytes: ByteArray)
    fun get(): SecretKey?
    fun delete()
}
