package com.medinventory.scanner

import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.NotFoundException
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer

/** Finds a GS1 DataBar in a camera brightness plane. */
class DataBarReader {
    private val reader = MultiFormatReader().apply {
        setHints(mapOf(
            DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.RSS_14, BarcodeFormat.RSS_EXPANDED),
            DecodeHintType.TRY_HARDER to true,
        ))
    }

    /** DataBar has weak error detection, so a read only counts when it holds a valid drug GTIN. */
    fun read(luma: ByteArray, stride: Int, width: Int, height: Int, rotationDegrees: Int): String? {
        val source = if (rotationDegrees % 180 == 0) {
            PlanarYUVLuminanceSource(luma, stride, height, 0, 0, width, height, false)
        } else {
            val turned = ByteArray(width * height)
            for (y in 0 until height) for (x in 0 until width) {
                turned[x * height + (height - 1 - y)] = luma[y * stride + x]
            }
            PlanarYUVLuminanceSource(turned, height, width, 0, 0, height, width, false)
        }
        return try {
            reader.decodeWithState(BinaryBitmap(HybridBinarizer(source))).text.takeIf { NdcParser.ndcOf(it) != null }
        } catch (e: NotFoundException) {
            null
        } finally {
            reader.reset()
        }
    }
}
