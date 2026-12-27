package com.medinventory.scanner

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.IOException
import java.net.ServerSocket
import kotlin.concurrent.thread

class ScanClientTest {
    /** Answers one request and returns what was sent. */
    private fun exchange(status: String, reply: String, call: (ScanClient) -> Unit): String {
        ServerSocket(0).use { server ->
            var request = ""
            val worker = thread {
                server.accept().use { socket ->
                    val input = socket.getInputStream().bufferedReader()
                    val head = generateSequence { input.readLine()?.takeIf { it.isNotEmpty() } }.toList()
                    val length = head.firstOrNull { it.startsWith("Content-Length", true) }?.substringAfter(":")?.trim()?.toInt() ?: 0
                    val body = CharArray(length).also { if (length > 0) input.read(it) }
                    request = head.joinToString("\n") + "\n" + String(body)
                    socket.getOutputStream().write("HTTP/1.1 $status\r\nContent-Length: ${reply.toByteArray().size}\r\nConnection: close\r\n\r\n$reply".toByteArray())
                }
            }
            call(ScanClient("127.0.0.1", server.localPort))
            worker.join(5000)
            return request
        }
    }

    @Test fun sendsTheScanAndReadsTheMatch() {
        val reply = """{"ok":true,"delivered":true,"status":"matched","ndc":"0002-3227-30","matches":[{"name":"Amoxicillin","strength":"500 mg","quantity":88,"stock_unit":"tablets"}]}"""
        val request = exchange("200 OK", reply) {
            assertEquals(ScanReply("matched", true, "0002-3227-30", "Amoxicillin 500 mg", "88 tablets in stock"), it.send("300023227303", "0002322730", "camera"))
        }
        assertTrue(request, request.startsWith("POST /api/scan"))
        assertTrue(request, request.contains("Content-Type: application/json"))
        assertTrue(request, request.contains("\"ndc\":\"0002322730\""))
    }

    @Test fun explainsFailures() {
        exchange("400 Bad Request", """{"ok":false,"error":"Scanned code is too long."}""") {
            assertEquals("Scanned code is too long.", assertThrows(IOException::class.java) { it.send("x", null, "camera") }.message)
        }
        exchange("200 OK", "<html>router</html>") { client -> assertThrows(IOException::class.java) { client.health() } }
        val closed = ServerSocket(0).use { it.localPort }
        assertThrows(IOException::class.java) { ScanClient("127.0.0.1", closed).health() }
    }

    @Test fun realMedInventoryServer() {
        val address = parseTabletAddress(System.getProperty("scanServer").orEmpty())
        assumeTrue(address != null)
        val client = ScanClient(address!!.first, address.second)
        assertTrue(client.health().isNotEmpty())
        assertEquals("not_in_inventory", client.send("9999888877", "9999888877", "manual").status)
    }
}
