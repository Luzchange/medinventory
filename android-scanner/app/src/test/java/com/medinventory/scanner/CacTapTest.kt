package com.medinventory.scanner

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

/** A pretend CAC with a made-up DoD ID. */
class CacTapTest {
    private val today = "2026-12-31"

    /** Packs text the way a FASC-N does: 5 bits a character, lowest bit first, odd parity. */
    private fun fascN(person: String): ByteArray {
        val bits = ";0032=0001=092446=0=1=${person}100324?".flatMap { ch ->
            val v = ch - '0'
            val data = (0..3).map { (v shr it) and 1 }
            data + (1 - data.sum() % 2)
        }
        val lrc = (0..3).map { i -> bits.chunked(5).sumOf { it[i] } % 2 }
        return (bits + lrc + (1 - lrc.sum() % 2)).chunked(8).map { it.fold(0) { a, b -> a * 2 + b }.toByte() }.toByteArray()
    }

    private fun tlv(tag: Int, value: ByteArray) =
        (if (value.size < 128) byteArrayOf(tag.toByte(), value.size.toByte())
        else byteArrayOf(tag.toByte(), 0x82.toByte(), (value.size shr 8).toByte(), value.size.toByte())) + value

    private fun chuid(person: String = "1023423413", expires: String = "20290101", guid: Byte = 7) = tlv(
        0x53,
        tlv(0x30, fascN(person)) + tlv(0x34, ByteArray(16) { guid }) + tlv(0x35, expires.toByteArray()) + tlv(0x3E, ByteArray(2000)) + tlv(0xFE, ByteArray(0)),
    )

    private fun card(data: ByteArray?, sent: MutableList<Int> = mutableListOf()): (ByteArray) -> ByteArray {
        var rest = ByteArray(0)
        return { apdu ->
            sent += apdu[1].toInt() and 0xFF
            if (apdu[1] == 0xA4.toByte()) byteArrayOf(0x90.toByte(), 0)
            else {
                if (apdu[1] == 0xCB.toByte()) rest = data ?: ByteArray(0)
                if (rest.isEmpty()) byteArrayOf(0x6A, 0x82.toByte())
                else {
                    val part = rest.take(256).toByteArray()
                    rest = rest.drop(256).toByteArray()
                    part + if (rest.isEmpty()) byteArrayOf(0x90.toByte(), 0) else byteArrayOf(0x61, minOf(rest.size, 255).toByte())
                }
            }
        }
    }

    @Test fun publishedCardNumber() {
        val sample = "D0439458210C2C19A0846D83685A1082108CE73984108CA3FC".chunked(2).map { it.toInt(16).toByte() }.toByteArray()
        assertEquals("1112223333", CacTap.personNumber(sample))
        sample[12] = (sample[12].toInt() xor 1).toByte()
        assertEquals("a damaged number is not used", "", CacTap.personNumber(sample))
    }

    @Test fun readsTheCardWithoutAPin() {
        val sent = mutableListOf<Int>()
        val card = CacTap.read(today, card(chuid(), sent)).card!!
        assertEquals("3413", card.idLast4)
        assertTrue(Regex("[0-9a-f]{64}").matches(card.key))
        assertFalse("no PIN is sent", 0x20 in sent)
        assertEquals("the same card gives the same code", card, CacTap.read(today, card(chuid())).card)
        assertNotEquals("a replacement card gives another", card.key, CacTap.read(today, card(chuid(guid = 8))).card!!.key)
        assertEquals("", CacTap.read(today, card(chuid(person = "0000000000"))).card!!.idLast4)
    }

    @Test fun refusesOtherAndExpiredCards() {
        assertEquals("This ID expired on 2020-01-02.", CacTap.read(today, card(chuid(expires = "20200102"))).problem)
        assertNull(CacTap.read(today, card(null)).card)
        assertNull(CacTap.read(today, card(ByteArray(30))).card)
        assertNull("bank card", CacTap.read(today) { byteArrayOf(0x6A, 0x82.toByte()) }.card)
        assertTrue(runCatching { CacTap.read(today) { throw IOException("Tag was lost.") } }.exceptionOrNull() is IOException)
    }
}
