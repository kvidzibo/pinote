package io.github.kvidzibo.pinote.link

import android.security.keystore.KeyProperties
import android.security.keystore.KeyProtection
import java.security.GeneralSecurityException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/** The pairing key, in the Android Keystore under the alias the pairing names: it can be used but not read back, and the Keystore picks each nonce. */
object KeystoreVault {

    private fun store() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    /** Keeps the key under [alias]; [bytes] are wiped. */
    fun put(alias: String, bytes: ByteArray) {
        val protection = KeyProtection.Builder(KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build()
        try {
            store().setEntry(alias, KeyStore.SecretKeyEntry(SecretKeySpec(bytes, KeyProperties.KEY_ALGORITHM_AES)), protection)
        } finally {
            bytes.fill(0)
        }
    }

    fun get(alias: String): SecretKey? = try {
        store().getKey(alias, null) as? SecretKey
    } catch (_: GeneralSecurityException) {
        null
    }

    /** Authenticate a fresh local challenge without exporting the stored key. */
    fun matches(alias: String, bytes: ByteArray): Boolean {
        val saved = get(alias) ?: return false
        val challenge = Cipher.getInstance("AES/GCM/NoPadding")
        challenge.init(Cipher.ENCRYPT_MODE, SecretKeySpec(bytes, KeyProperties.KEY_ALGORITHM_AES))
        val tag = challenge.doFinal()
        return try {
            val check = Cipher.getInstance("AES/GCM/NoPadding")
            check.init(Cipher.DECRYPT_MODE, saved, GCMParameterSpec(128, challenge.iv))
            check.doFinal(tag)
            true
        } catch (_: GeneralSecurityException) {
            false
        }
    }

    fun delete(alias: String) = try {
        store().deleteEntry(alias)
    } catch (_: GeneralSecurityException) {
    }
}
