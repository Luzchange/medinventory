package com.medinventory.scanner

import androidx.annotation.OptIn
import androidx.camera.core.ExperimentalGetImage
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import com.google.mlkit.vision.barcode.BarcodeScanner
import com.google.mlkit.vision.barcode.BarcodeScannerOptions
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.common.InputImage
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.NotFoundException
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer

/**
 * ML Kit reads UPC, EAN, Code 128/39, DataMatrix and QR. It does not read GS1 DataBar, the small stacked
 * code on unit-dose packs, so frames where it finds nothing get a second look from ZXing.
 */
class BarcodeAnalyzer(private val onCodes: (List<String>) -> Unit) : ImageAnalysis.Analyzer {
    private val scanner: BarcodeScanner = BarcodeScanning.getClient(
        BarcodeScannerOptions.Builder().setBarcodeFormats(
            Barcode.FORMAT_UPC_A, Barcode.FORMAT_EAN_13, Barcode.FORMAT_CODE_128, Barcode.FORMAT_CODE_39,
            Barcode.FORMAT_DATA_MATRIX, Barcode.FORMAT_QR_CODE,
        ).build()
    )
    private val dataBar = MultiFormatReader().apply {
        setHints(mapOf(
            DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.RSS_14, BarcodeFormat.RSS_EXPANDED),
            DecodeHintType.TRY_HARDER to true,
        ))
    }

    @OptIn(ExperimentalGetImage::class)
    override fun analyze(frame: ImageProxy) {
        val image = frame.image ?: return frame.close()
        scanner.process(InputImage.fromMediaImage(image, frame.imageInfo.rotationDegrees))
            .addOnSuccessListener { found ->
                val codes = found.mapNotNull { it.rawValue?.takeIf(String::isNotBlank) }
                    .ifEmpty { listOfNotNull(readDataBar(frame)) }
                if (codes.isNotEmpty()) onCodes(codes)
            }
            .addOnCompleteListener { frame.close() }
    }

    // DataBar has weak error detection, so a read only counts when it holds a valid drug GTIN
    private fun readDataBar(frame: ImageProxy): String? {
        val plane = frame.planes[0]
        val stride = plane.rowStride
        val luma = ByteArray(stride * frame.height)
        plane.buffer.rewind()
        plane.buffer.get(luma, 0, minOf(plane.buffer.remaining(), luma.size))
        val source = if (frame.imageInfo.rotationDegrees % 180 == 0) {
            PlanarYUVLuminanceSource(luma, stride, frame.height, 0, 0, frame.width, frame.height, false)
        } else {
            val turned = ByteArray(frame.width * frame.height)
            for (y in 0 until frame.height) for (x in 0 until frame.width) {
                turned[x * frame.height + (frame.height - 1 - y)] = luma[y * stride + x]
            }
            PlanarYUVLuminanceSource(turned, frame.height, frame.width, 0, 0, frame.height, frame.width, false)
        }
        return try {
            dataBar.decodeWithState(BinaryBitmap(HybridBinarizer(source))).text.takeIf { NdcParser.ndcOf(it) != null }
        } catch (e: NotFoundException) {
            null
        } finally {
            dataBar.reset()
        }
    }

    fun close() = scanner.close()
}
