package io.github.kvidzibo.pinote.ui

import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import io.github.kvidzibo.pinote.link.parsePairingCode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class QrDecoderTest {
    @Test fun readsAPairingCodeFromAPicture() {
        val uri = "pinote://pair?v=1&h=192.168.1.20%2C10.0.0.5&p=51234&k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8&n=Tomo+kompiuteris+%C4%85"
        val size = 400
        val code = QRCodeWriter().encode(uri, BarcodeFormat.QR_CODE, size, size)
        val picture = ByteArray(size * size) { if (code[it % size, it / size]) 0 else -1 }
        assertEquals(uri, decodeQr(picture, size, size))
        assertEquals("Tomo kompiuteris ą", parsePairingCode(decodeQr(picture, size, size)!!).name)
        assertNull(decodeQr(ByteArray(size * size) { -1 }, size, size))
    }
}
