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
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.latin.TextRecognizerOptions

/**
 * ML Kit reads UPC, EAN, Code 128/39, DataMatrix and QR. It does not read GS1 DataBar, the small stacked
 * code on unit-dose packs, so frames where it finds nothing get a second look from ZXing.
 */
class BarcodeAnalyzer(private val onCodes: (List<String>) -> Unit, private val onId: (IdRead) -> Unit) : ImageAnalysis.Analyzer {
    /** On: read ID cards only. Off: medication only, so an ID in view is never picked up by accident. */
    @Volatile var idMode = false
        set(value) { field = value; lastPrintedName = null }

    private val scanner: BarcodeScanner = BarcodeScanning.getClient(
        BarcodeScannerOptions.Builder().setBarcodeFormats(
            Barcode.FORMAT_UPC_A, Barcode.FORMAT_EAN_13, Barcode.FORMAT_CODE_128, Barcode.FORMAT_CODE_39,
            Barcode.FORMAT_DATA_MATRIX, Barcode.FORMAT_QR_CODE,
        ).build()
    )
    private val dataBar = DataBarReader()
    private val idScanner by lazy {
        BarcodeScanning.getClient(BarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_PDF417).build())
    }
    private val textReader by lazy { TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS) }
    private var lastPrintedName: String? = null

    @OptIn(ExperimentalGetImage::class)
    override fun analyze(frame: ImageProxy) {
        val image = frame.image ?: return frame.close()
        val input = InputImage.fromMediaImage(image, frame.imageInfo.rotationDegrees)
        if (idMode) return readId(input, frame)
        scanner.process(input)
            .addOnSuccessListener { found ->
                val codes = found.mapNotNull { it.rawValue?.takeIf(String::isNotBlank) }
                    .ifEmpty { listOfNotNull(readDataBar(frame)) }
                if (codes.isNotEmpty()) onCodes(codes)
            }
            .addOnCompleteListener { frame.close() }
    }

    // The barcode is exact, so the printed name is used only when no barcode is found and two frames agree
    private fun readId(input: InputImage, frame: ImageProxy) {
        idScanner.process(input).addOnCompleteListener { barcodes ->
            val read = barcodes.takeIf { it.isSuccessful }?.result?.firstNotNullOfOrNull { IdCardParser.parse(it.rawValue) }
            if (read != null) {
                frame.close()
                if (idMode) onId(read)
                return@addOnCompleteListener
            }
            textReader.process(input)
                .addOnSuccessListener { text ->
                    val card = IdCardParser.fromPrintedText(text.textBlocks.flatMap { it.lines }.map { it.text })
                    if (card != null && card.name == lastPrintedName && idMode) onId(IdRead(card))
                    lastPrintedName = card?.name
                }
                .addOnCompleteListener { frame.close() }
        }
    }

    private fun readDataBar(frame: ImageProxy): String? {
        val plane = frame.planes[0]
        val luma = ByteArray(plane.rowStride * frame.height)
        plane.buffer.rewind()
        plane.buffer.get(luma, 0, minOf(plane.buffer.remaining(), luma.size))
        return dataBar.read(luma, plane.rowStride, frame.width, frame.height, frame.imageInfo.rotationDegrees)
    }

    fun close() {
        scanner.close()
        idScanner.close()
        textReader.close()
    }
}
