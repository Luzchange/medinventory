package com.medinventory.scanner

/** Reads the NDC out of medication barcode text. No Android dependencies, so it is unit tested on the JVM. */
object NdcParser {
    private const val GS = '\u001D'
    private val symbologyPrefix = Regex("^\\](C1|d2|Q3|e0)")
    private val hyphenated = Regex("^(\\d{4}-\\d{4}-\\d{2}|\\d{5}-\\d{3}-\\d{2}|\\d{5}-\\d{4}-\\d{1,2}|\\d{4,5}-\\d{3,4})$")

    /** Mod-10 check digit used by UPC-A, EAN-13 and GTIN-14. */
    fun hasValidCheckDigit(digits: String): Boolean {
        if (digits.length !in 8..14 || !digits.all { it in '0'..'9' }) return false
        val sum = digits.dropLast(1).reversed().mapIndexed { i, ch -> (ch - '0') * if (i % 2 == 0) 3 else 1 }.sum()
        return (10 - sum % 10) % 10 == digits.last() - '0'
    }

    /** GTIN-14 from GS1 DataMatrix / GS1-128 / DataBar text, "(01)..." or raw, or null. */
    fun gtinOf(raw: String): String? {
        val text = raw.trim().replace(symbologyPrefix, "").trimStart(GS)
        val match = Regex("^(?:\\(01\\)|01)(\\d{14})").find(text) ?: return null
        return match.groupValues[1].takeIf(::hasValidCheckDigit)
    }

    /**
     * The NDC as digits (10 or 11), or as typed when it has hyphens. Null when the code is not a US drug code.
     * The tablet works out the labeler/product split; ten digits alone do not say where the hyphens go.
     */
    fun ndcOf(raw: String): String? {
        val text = raw.trim()
        if (hyphenated.matches(text)) return text
        gtinOf(text)?.let { return ndcFromGtin(it) }
        if (!text.all { it in '0'..'9' }) return null
        return when (text.length) {
            10, 11 -> text
            12 -> if (text[0] == '3' && hasValidCheckDigit(text)) text.substring(1, 11) else null
            13 -> if (text.startsWith("03") && hasValidCheckDigit(text)) text.substring(2, 12) else null
            14 -> if (hasValidCheckDigit(text)) ndcFromGtin(text) else null
            else -> null
        }
    }

    // GTIN-14 = packaging level, "03", ten-digit NDC, check digit
    private fun ndcFromGtin(gtin: String) = if (gtin.startsWith("03", 1)) gtin.substring(3, 13) else null
}

/** Splits "http://192.168.1.50:8765" (or a bare address) into host and port. Null when it is not usable. */
fun parseTabletAddress(text: String, defaultPort: Int = 8765): Pair<String, Int>? {
    val match = Regex("^(?:http://)?([A-Za-z0-9][A-Za-z0-9.-]*)(?::(\\d{1,5}))?/?$").find(text.trim()) ?: return null
    val port = match.groupValues[2].ifEmpty { defaultPort.toString() }.toInt()
    return if (port in 1..65535) match.groupValues[1] to port else null
}

/** Ignores the same code while it stays in front of the camera. */
class DuplicateFilter(private val windowMs: Long = 2500) {
    private var last = ""
    private var lastSeen = Long.MIN_VALUE / 2

    fun isNew(code: String, now: Long): Boolean {
        val fresh = code != last || now - lastSeen > windowMs
        last = code
        lastSeen = now
        return fresh
    }
}
