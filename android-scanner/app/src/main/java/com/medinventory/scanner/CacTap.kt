package com.medinventory.scanner

import java.security.MessageDigest

/** What a tap gives: a one-way code for the card and the last 4 of the DoD ID. A CAC does not give its name over NFC. */
data class TappedCard(val key: String, val idLast4: String)

/** A tapped card, or the reason it was not accepted. */
data class TapRead(val card: TappedCard?, val problem: String = "")

/**
 * Reads the Card Holder Unique Identifier (NIST SP 800-73), which a CAC gives over NFC without a PIN.
 * It holds the full DoD ID number, so never log or send it.
 */
object CacTap {
    private val SELECT_PIV = hex("00A4040009A0000003080000100000")
    private val GET_CHUID = hex("00CB3FFF055C035FC10200")
    private const val FASC_N = 0x30
    private const val GUID = 0x34
    private const val EXPIRES = 0x35

    /** [send] passes one command to the card and returns its reply; it may throw IOException when the card moves away. */
    fun read(today: String, send: (ByteArray) -> ByteArray): TapRead {
        if (command(SELECT_PIV, send) == null) return TapRead(null, "This is not a CAC, or it cannot be read by tapping.")
        val fields = command(GET_CHUID, send)?.let(::fields).orEmpty()
        val number = fields[FASC_N]
        if (number == null || number.size != 25 || number.all { it == 0.toByte() }) return TapRead(null, "This CAC gave no number by tapping.")
        val expires = fields[EXPIRES]?.toString(Charsets.US_ASCII).orEmpty()
        if (Regex("\\d{8}").matches(expires) && expires < today.replace("-", "")) {
            return TapRead(null, "This ID expired on ${expires.take(4)}-${expires.substring(4, 6)}-${expires.substring(6)}.")
        }
        val key = MessageDigest.getInstance("SHA-256").digest(number + (fields[GUID] ?: ByteArray(0)))
        return TapRead(TappedCard(key.joinToString("") { "%02x".format(it) }, personNumber(number).takeLast(4)))
    }

    /** The 10-digit DoD ID in a FASC-N, or "" when it is missing or damaged. */
    internal fun personNumber(fascN: ByteArray): String {
        // 40 characters of 5 bits: four data bits, lowest first, then odd parity
        val bits = fascN.flatMap { byte -> (7 downTo 0).map { (byte.toInt() shr it) and 1 } }
        val text = bits.chunked(5).map { c ->
            if (c.sum() % 2 == 0) return ""
            "0123456789:;<=>?"[c[0] + 2 * c[1] + 4 * c[2] + 8 * c[3]]
        }.joinToString("")
        // Start, agency, system, credential, series, issue, then the person number
        val person = Regex("^;\\d{4}=\\d{4}=\\d{6}=\\d=\\d=(\\d{10})\\d{6}\\?").find(text)?.groupValues?.get(1).orEmpty()
        return if (person.all { it == '0' }) "" else person
    }

    private fun command(apdu: ByteArray, send: (ByteArray) -> ByteArray): ByteArray? {
        var reply = send(apdu)
        var data = ByteArray(0)
        repeat(64) {
            if (reply.size < 2) return null
            val status = reply[reply.size - 2].toInt() and 0xFF
            data += reply.copyOf(reply.size - 2)
            when (status) {
                0x61 -> reply = send(byteArrayOf(0, 0xC0.toByte(), 0, 0, reply.last()))
                0x90 -> return data
                else -> return null
            }
        }
        return null
    }

    /** The values inside the outer 0x53 wrapper, by tag. */
    private fun fields(data: ByteArray): Map<Int, ByteArray> {
        fun parse(bytes: ByteArray): Map<Int, ByteArray> {
            val found = mutableMapOf<Int, ByteArray>()
            var i = 0
            while (i + 2 <= bytes.size) {
                val tag = bytes[i].toInt() and 0xFF
                var length = bytes[i + 1].toInt() and 0xFF
                i += 2
                if (length > 0x80) {
                    val n = length and 0x7F
                    if (n > 3 || i + n > bytes.size) break
                    length = (0 until n).fold(0) { sum, k -> (sum shl 8) or (bytes[i + k].toInt() and 0xFF) }
                    i += n
                }
                if (i + length > bytes.size) break
                found[tag] = bytes.copyOfRange(i, i + length)
                i += length
            }
            return found
        }
        return parse(data)[0x53]?.let(::parse).orEmpty()
    }

    private fun hex(text: String) = text.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
}
