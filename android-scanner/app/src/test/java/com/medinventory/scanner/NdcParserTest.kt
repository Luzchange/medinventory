package com.medinventory.scanner

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NdcParserTest {
    private fun withCheck(body: String) = (0..9).map { body + it }.first(NdcParser::hasValidCheckDigit)

    @Test fun checkDigit() {
        assertTrue(NdcParser.hasValidCheckDigit("036000291452")) // published UPC-A example
        assertFalse(NdcParser.hasValidCheckDigit("036000291453"))
        assertTrue(NdcParser.hasValidCheckDigit("4006381333931")) // published EAN-13 example
    }

    @Test fun upcAndEan() {
        val upc = withCheck("30002322730")
        assertEquals("0002322730", NdcParser.ndcOf(upc))
        assertEquals("0002322730", NdcParser.ndcOf("0$upc"))
        assertNull("bad check digit", NdcParser.ndcOf(upc.dropLast(1) + (9 - upc.last().digitToInt())))
        assertNull("grocery UPC", NdcParser.ndcOf("036000291452"))
        assertNull("foreign EAN", NdcParser.ndcOf("4006381333931"))
    }

    @Test fun gs1() {
        val gtin = withCheck("0030002322730")
        val tail = "1728053110LOT7\u001D21SER1"
        for (raw in listOf("01$gtin$tail", "\u001D01$gtin$tail", "]d201$gtin$tail", "]C101$gtin", "(01)$gtin(17)280531(10)LOT7", gtin)) {
            assertEquals(raw, "0002322730", NdcParser.ndcOf(raw))
        }
        assertEquals("case-level GTIN", "0002322730", NdcParser.ndcOf("01" + withCheck("5030002322730")))
        assertNull("not a US drug GTIN", NdcParser.ndcOf("01" + withCheck("0061414112345")))
    }

    @Test fun typedNdc() {
        for (ok in listOf("0002322730", "00002322730", "0002-3227-30", "00002-3227-30", "12345-678-90", "12345-6789-1", "0002-3227")) {
            assertEquals(ok, NdcParser.ndcOf(" $ok "))
        }
        for (bad in listOf("", "12345", "abc", "0002-32", "0002--3227-30", "123456789")) assertNull(bad, NdcParser.ndcOf(bad))
    }

    @Test fun tabletAddress() {
        assertEquals("192.168.1.50" to 8765, parseTabletAddress("http://192.168.1.50:8765"))
        assertEquals("192.168.1.50" to 9000, parseTabletAddress(" 192.168.1.50 ", 9000))
        assertEquals("fzm1.local" to 80, parseTabletAddress("fzm1.local:80/"))
        for (bad in listOf("", "https://x:1", "http://", "1.2.3.4:99999", "1.2.3.4:0", "a b")) assertNull(bad, parseTabletAddress(bad))
    }

    @Test fun duplicatesWhileInView() {
        val filter = DuplicateFilter(2500)
        assertTrue(filter.isNew("A", 0))
        assertFalse(filter.isNew("A", 2000))
        assertFalse("still in view", filter.isNew("A", 4000))
        assertTrue(filter.isNew("B", 4100))
        assertTrue(filter.isNew("A", 4200))
        assertTrue("seen again later", filter.isNew("A", 7000))
    }
}
