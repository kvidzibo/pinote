package io.github.kvidzibo.pinote.link

import android.security.keystore.KeyProperties
import android.security.keystore.KeyProtection
import java.security.GeneralSecurityException
import java.security.KeyStore
import javax.crypto.SecretKey
import javax.crypto.spec.SecretKeySpec

/** The pairing key in the Android Keystore: not exportable, and the Keystore picks each nonce. */
object KeystoreVault : KeyVault {
    private const val ALIAS = "pairing"

    private fun store() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    override fun put(bytes: ByteArray) {
        val protection = KeyProtection.Builder(KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build()
        try {
            store().setEntry(ALIAS, KeyStore.SecretKeyEntry(SecretKeySpec(bytes, KeyProperties.KEY_ALGORITHM_AES)), protection)
        } finally {
            bytes.fill(0)
        }
    }

    override fun get(): SecretKey? = try {
        store().getKey(ALIAS, null) as? SecretKey
    } catch (_: GeneralSecurityException) {
        null
    }

    override fun delete() = store().deleteEntry(ALIAS)
}
