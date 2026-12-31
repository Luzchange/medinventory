package com.medinventory.scanner

import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/** The only ID fields that leave the phone. */
data class IdCard(val card: String, val name: String, val rank: String = "", val idLast4: String = "", val fromText: Boolean = false)

/** A card, or the reason it was not accepted. */
data class IdRead(val card: IdCard?, val problem: String = "")

/**
 * Reads a name from an ID. Same rules as src/idcard.js, where the layouts are documented.
 * The barcodes also hold a birth date and, on older CACs, the SSN, so never log or send the raw text.
 */
object IdCardParser {
    private val NAME = Regex("[A-Z][A-Z '.-]*")
    private val MONTHS = listOf("JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC")
    private const val DAYS_1000_TO_1970 = 354285L

    private class Found(val card: IdCard, val expires: String)

    /** Null when the text is not an ID barcode. */
    fun parse(raw: String?, today: String = isoDate(System.currentTimeMillis())): IdRead? {
        val text = raw.orEmpty().trimEnd('\r', '\n')
        val found = cac(text) ?: uniformedServices(text) ?: aamva(text) ?: return null
        return if (found.expires.isNotEmpty() && found.expires < today) IdRead(null, "This ID expired on ${found.expires}.")
        else IdRead(found.card)
    }

    /** True for any barcode found on an ID card, front or back. These are never sent as medication. */
    fun isIdBarcode(raw: String): Boolean {
        val text = raw.trim()
        if (Regex("^(ID(US|CV)|@[\\s\\S]{0,12}(ANSI |AAMVA))").containsMatchIn(text)) return true
        if (text.length != 18 && text.length !in 88..120) return false
        if (!Regex("^[0-9A-Z][0-9A-V]{6}[A-Z][0-9A-V]{7}[A-Z]").containsMatchIn(text)) return false
        return text.substring(8, 15).toLong(32) in 1_000_000_000..9_999_999_999
    }

    /** The name printed on the front, e.g. "SMITH," over "JOHN H.", for cards whose barcode is on the back. */
    fun fromPrintedText(lines: List<String>): IdCard? {
        val rows = lines.map(::clean)
        rows.forEachIndexed { i, row ->
            if (!row.contains(',')) return@forEachIndexed
            val last = row.substringBefore(',').trim()
            val first = row.substringAfter(',').trim().ifEmpty { rows.getOrElse(i + 1) { "" } }.trimEnd('.')
            val words = last.split(' ').size + first.split(' ').size
            if (last.length >= 2 && first.length >= 2 && words <= 6 && NAME.matches(last) && NAME.matches(first)) {
                return IdCard("ID", "$last, $first", fromText = true)
            }
        }
        return null
    }

    internal fun isoDate(ms: Long) = SimpleDateFormat("yyyy-MM-dd", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }.format(Date(ms))

    private fun clean(text: String) = text.replace(Regex("\\s+"), " ").trim().uppercase(Locale.US)

    private fun build(card: String, last: String, first: String, middle: String = "", rank: String = "", number: String = "", expires: String = ""): Found? {
        val (l, f, m) = listOf(clean(last), clean(first), clean(middle))
        if (!NAME.matches(l) || !NAME.matches(f)) return null
        val name = "$l, $f" + if (NAME.matches(m)) " $m" else ""
        return Found(IdCard(card, name, clean(rank), if (number.length >= 4) number.takeLast(4) else ""), expires)
    }

    private fun cac(text: String): Found? {
        if (text.length !in 88..120 || !Regex("^[0-9A-Z][0-9A-V]{6}[A-Z][0-9A-V]{7}").containsMatchIn(text)) return null
        val dodId = text.substring(8, 15).toLong(32)
        val expiry = text.substring(83, 87)
        if (dodId !in 1..9999999999 || !Regex("[0-9A-V]{4}").matches(expiry)) return null
        val expires = isoDate((expiry.toLong(32) - DAYS_1000_TO_1970) * 86_400_000L)
        if (!expires.startsWith("20")) return null
        return build(
            "CAC", first = text.substring(15, 35), last = text.substring(35, 61), middle = text.drop(88).take(1),
            rank = text.substring(69, 75), number = dodId.toString().padStart(10, '0'), expires = expires,
        )
    }

    private fun uniformedServices(text: String): Found? {
        if (!Regex("^ID(US|CV)").containsMatchIn(text)) return null
        val name = Regex("[01]([A-Z][A-Z '.-]*),\\s*([A-Z][A-Z '.-]*)").find(text.drop(5).take(37)) ?: return null
        val (year, month, day) = Regex("\\d{4}[A-Z]{3}\\d{2}(?:(\\d{4})([A-Z]{3})(\\d{2})|INDEF)").findAll(text).lastOrNull()
            ?.destructured ?: Regex("()()()").find("")!!.destructured
        val mm = MONTHS.indexOf(month) + 1
        return build("Uniformed Services ID", name.groupValues[1], name.groupValues[2], expires = if (mm > 0) "%s-%02d-%s".format(Locale.US, year, mm, day) else "")
    }

    private fun aamva(text: String): Found? {
        if (!Regex("^@[\\s\\S]{0,12}(ANSI |AAMVA)").containsMatchIn(text)) return null
        fun field(code: String) = Regex("(?:[\\n\\r]|DL|ID)$code([^\\n\\r]*)").find(text)?.groupValues?.get(1)?.trim().orEmpty()
            .takeUnless { it.uppercase(Locale.US) in listOf("NONE", "UNAVL") }.orEmpty()
        val names = if (field("DCS").isNotEmpty()) {
            listOf(field("DCS"), field("DAC").ifEmpty { field("DCT").split(' ', ',')[0] }, field("DAD"))
        } else field("DAA").split(',')
        val d = field("DBA")
        val expires = when {
            !Regex("\\d{8}").matches(d) -> ""
            Regex("(19|20)\\d\\d(0[1-9]|1[0-2])\\d\\d").matches(d) -> "${d.take(4)}-${d.substring(4, 6)}-${d.substring(6)}"
            else -> "${d.substring(4)}-${d.take(2)}-${d.substring(2, 4)}"
        }
        return build("State ID", names[0], names.getOrElse(1) { "" }, names.getOrElse(2) { "" }, number = field("DAQ"), expires = expires)
    }
}
