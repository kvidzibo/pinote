package io.github.kvidzibo.pinote.link

import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.security.GeneralSecurityException
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

const val PROTOCOL = 2
const val NONCE_BYTES = 12
private const val TAG_BYTES = 16
private val REQUEST = "pinote-phone/$PROTOCOL request".toByteArray()
private val RESPONSE = "pinote-phone/$PROTOCOL response".toByteArray()

/**
 * frame = nonce (12) | ciphertext | tag (16). Without [nonce] the key's provider picks a fresh random one, which is
 * what the app does; only tests pass one, and a Keystore key refuses it.
 */
fun sealRequest(key: SecretKey, text: String, nonce: ByteArray? = null): ByteArray {
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    if (nonce == null) cipher.init(Cipher.ENCRYPT_MODE, key) else cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(TAG_BYTES * 8, nonce))
    cipher.updateAAD(REQUEST)
    val used = cipher.iv
    check(used.size == NONCE_BYTES) { "Unexpected nonce length" }
    return used + cipher.doFinal(text.toByteArray())
}

/** The reply's text, or nothing unless the frame was sealed with this key as the reply to the request with this nonce. */
fun openReply(key: SecretKey, frame: ByteArray, requestNonce: ByteArray): String? {
    if (frame.size < NONCE_BYTES + TAG_BYTES) return null
    return try {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BYTES * 8, frame, 0, NONCE_BYTES))
        cipher.updateAAD(RESPONSE + requestNonce)
        val text = cipher.doFinal(frame, NONCE_BYTES, frame.size - NONCE_BYTES)
        Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(text)).toString()
    } catch (_: GeneralSecurityException) {
        null
    } catch (_: CharacterCodingException) {
        null
    }
}
