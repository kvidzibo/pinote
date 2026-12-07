package io.github.kvidzibo.pinote.ui

import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.ReaderException
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader

/** The text of a QR code in a greyscale picture, one byte per pixel, or nothing if none is read. */
fun decodeQr(luminance: ByteArray, width: Int, height: Int): String? = try {
    val source = PlanarYUVLuminanceSource(luminance, width, height, 0, 0, width, height, false)
    QRCodeReader().decode(BinaryBitmap(HybridBinarizer(source)), mapOf(DecodeHintType.TRY_HARDER to true)).text
} catch (_: ReaderException) {
    null
}
