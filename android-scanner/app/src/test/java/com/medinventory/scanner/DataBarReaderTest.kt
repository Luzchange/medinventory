package com.medinventory.scanner

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class DataBarReaderTest {
    private class Gray(val width: Int, val height: Int, val pixels: ByteArray) {
        operator fun get(x: Int, y: Int) = pixels[y * width + x]
    }

    // Binary PGM: "P5 width height 255" and then one byte per pixel
    private fun image(name: String): Gray {
        val bytes = javaClass.getResourceAsStream("/$name")!!.readBytes()
        val (w, h) = Regex("^P5\\s+(\\d+)\\s+(\\d+)\\s+255\\s").find(String(bytes, 0, 40, Charsets.ISO_8859_1))!!.destructured
        return Gray(w.toInt(), h.toInt(), bytes.takeLast(w.toInt() * h.toInt()).toByteArray())
    }

    /** Lays the picture out like a camera plane, with row padding, turned the way a portrait phone delivers it. */
    private fun read(image: Gray, rotation: Int): String? {
        val upright = rotation % 180 == 0
        val w = if (upright) image.width else image.height
        val h = if (upright) image.height else image.width
        val stride = w + 32
        val luma = ByteArray(stride * h)
        for (y in 0 until h) for (x in 0 until w) {
            // Turning the frame 90 degrees clockwise must give back the original picture
            luma[y * stride + x] = if (upright) image[x, y] else image[h - 1 - y, x]
        }
        return DataBarReader().read(luma, stride, w, h, rotation)
    }

    @Test fun readsEveryDrugDataBarStyle() {
        for (name in listOf("databar-omni.pgm", "databar-stacked.pgm", "databar-expanded.pgm")) {
            for (rotation in listOf(0, 90)) {
                assertEquals("$name at $rotation", "0002322730", read(image(name), rotation)?.let(NdcParser::ndcOf))
            }
        }
    }

    @Test fun ignoresOtherProductsAndBlankFrames() {
        assertNull(read(image("databar-grocery.pgm"), 90))
        assertNull(DataBarReader().read(ByteArray(640 * 480), 640, 640, 480, 90))
    }
}
