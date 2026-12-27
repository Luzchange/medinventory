package com.medinventory.scanner

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Made-up people. The CAC layout and DoD IDs follow the DMDC sample barcodes. */
class IdCardParserTest {
    private fun cac(expires: String = "BK00", version: String = "N", middle: String = "H") =
        version + "TOU3KK" + "S" + "0UG0CTL" + "John".padEnd(20) + "Smith".padEnd(26) + "AQ8U" + "AA01" + "PVT".padEnd(6) + "ME01" + "B8SV" + expires + "8" + middle

    private val license = "@\n\u001e\rANSI 636000100002DL00410278ZV03190008DLDAQT64235789\nDCSSAMPLE\nDDEN\nDACMICHAEL\nDADJOHN\nDBA%s\nDBB06061986\r"

    @Test fun commonAccessCard() {
        assertEquals(IdRead(IdCard("CAC", "SMITH, JOHN H", "PVT", "3413")), IdCardParser.parse(cac()))
        assertEquals("SMITH, JOHN", IdCardParser.parse(cac(version = "1", middle = ""))?.card?.name)
        assertEquals("This ID expired on 2014-11-04.", IdCardParser.parse(cac("B9V7"))?.problem)
    }

    @Test fun otherCards() {
        assertEquals(IdRead(IdCard("State ID", "SAMPLE, MICHAEL JOHN", "", "5789")), IdCardParser.parse(license.format("06062099")))
        assertEquals("This ID expired on 2020-06-06.", IdCardParser.parse(license.format("06062020"))?.problem)
        val retired = "IDUS3xxyz1" + "GREATHOUSE, TUYET".padEnd(27) + "9991000961         0060150RDBR1992OCT31SMYYU2011OCT312057SEP302RET  2011NOV04INDEF    8   HRET   USA  PVT   E2  I  UNK"
        assertEquals("GREATHOUSE, TUYET", IdCardParser.parse(retired)?.card?.name)
    }

    @Test fun otherBarcodesAreNotIds() {
        listOf(null, "", "300023227301", "A".repeat(88), "\u001d0100300023227301").forEach { assertNull(IdCardParser.parse(it)) }
    }

    @Test fun idBarcodesAreKeptOutOfMedicationScans() {
        listOf(cac(), cac("B9V7"), license, "1TOU3KKS0UG0CTLAAA").forEach { assertTrue(it, IdCardParser.isIdBarcode(it)) }
        listOf("", "300023227301", "0002-3227-30", "010030002322730117270101", "123456789012345678", "LOCAL-SHELF-A-0001").forEach { assertFalse(it, IdCardParser.isIdBarcode(it)) }
    }

    @Test fun printedName() {
        assertEquals("PARKER IV, CHRISTOPHER J", IdCardParser.fromPrintedText(listOf("Armed Forces of the", "PARKER IV,", "CHRISTOPHER J.", "Rank"))?.name)
        assertEquals("DOE, JANE", IdCardParser.fromPrintedText(listOf("Doe, Jane"))?.name)
        assertNull(IdCardParser.fromPrintedText(listOf("Expires 2027, OCT 01", "Geneva Conventions Identification Card")))
    }
}
