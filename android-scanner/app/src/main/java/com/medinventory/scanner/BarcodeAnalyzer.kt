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
    private val dataBar = DataBarReader()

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

    private fun readDataBar(frame: ImageProxy): String? {
        val plane = frame.planes[0]
        val luma = ByteArray(plane.rowStride * frame.height)
        plane.buffer.rewind()
        plane.buffer.get(luma, 0, minOf(plane.buffer.remaining(), luma.size))
        return dataBar.read(luma, plane.rowStride, frame.width, frame.height, frame.imageInfo.rotationDegrees)
    }

    fun close() = scanner.close()
}
