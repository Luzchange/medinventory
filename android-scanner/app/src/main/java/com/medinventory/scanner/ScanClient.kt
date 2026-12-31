package com.medinventory.scanner

import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

data class ScanReply(val status: String, val delivered: Boolean, val ndc: String, val title: String, val detail: String)

/** MedInventory answered, but did not accept the request. */
class RefusedException(message: String) : IOException(message)

/** Talks to the MedInventory desktop app. Call from a background thread. */
class ScanClient(private val host: String, private val port: Int) {

    /** Returns the MedInventory version, or throws IOException with a readable message. */
    fun health(): String {
        val body = request("GET", "/api/health", null)
        if (body.optString("app") != "MedInventory") throw IOException("Another program is using that address.")
        return body.optString("version")
    }

    fun send(code: String, ndc: String?, source: String): ScanReply {
        val payload = JSONObject().put("code", code).put("source", source)
        if (ndc != null) payload.put("ndc", ndc)
        val body = request("POST", "/api/scan", payload)
        val matches = body.optJSONArray("matches")
        val first = matches?.optJSONObject(0)
        val shownNdc = body.optString("ndc").ifEmpty { ndc ?: code }
        val drug = body.optString("drug_name")
        return ScanReply(
            status = body.optString("status"),
            delivered = body.optBoolean("delivered", true),
            ndc = shownNdc,
            title = first?.let { "${it.optString("name")} ${it.optString("strength")}".trim() } ?: drug,
            detail = when {
                first == null -> ""
                matches.length() > 1 -> "${matches.length()} lots in stock"
                else -> "${first.optInt("quantity")} ${first.optString("stock_unit")} in stock"
            },
        )
    }

    /** Sends only the fields in [card], never the barcode. False when the laptop is not asking for an ID. */
    fun sendId(card: IdCard): Boolean {
        val payload = JSONObject().put("card", card.card).put("name", card.name).put("rank", card.rank)
            .put("id_last4", card.idLast4).put("read", if (card.fromText) "text" else "barcode")
        return request("POST", "/api/id", payload).optBoolean("delivered")
    }

    /** Null when the laptop is not asking for an ID, else whether the card is already linked to a name there. */
    fun sendTap(card: TappedCard): Boolean? {
        val payload = JSONObject().put("card", "CAC").put("card_key", card.key).put("id_last4", card.idLast4).put("read", "nfc")
        val reply = request("POST", "/api/id", payload)
        return if (reply.optBoolean("delivered")) reply.optBoolean("linked") else null
    }

    private fun request(method: String, path: String, payload: JSONObject?): JSONObject {
        val connection = URL("http", host, port, path).openConnection() as HttpURLConnection
        try {
            connection.requestMethod = method
            connection.connectTimeout = 3000
            connection.readTimeout = 6000
            connection.instanceFollowRedirects = false
            if (payload != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.outputStream.use { it.write(payload.toString().toByteArray()) }
            }
            val ok = connection.responseCode == 200
            val text = (if (ok) connection.inputStream else connection.errorStream)
                ?.bufferedReader()?.use { it.readText() }.orEmpty()
            val body = try { JSONObject(text) } catch (e: Exception) { throw IOException("Another program is using that address.") }
            if (!ok) throw RefusedException(body.optString("error", "The tablet refused the scan."))
            return body
        } finally {
            connection.disconnect()
        }
    }
}
