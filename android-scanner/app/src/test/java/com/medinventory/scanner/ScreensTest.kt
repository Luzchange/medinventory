package com.medinventory.scanner

import android.content.pm.PackageManager
import android.graphics.drawable.ColorDrawable
import android.nfc.NfcAdapter
import android.os.Looper
import android.view.View
import android.widget.CompoundButton
import android.widget.EditText
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.net.ServerSocket
import kotlin.concurrent.thread

/** Opens the real screens on the Android framework, without a camera. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [24, 34])
class ScreensTest {
    private val prefs by lazy { Prefs(RuntimeEnvironment.getApplication()) }

    @Before fun reset() = prefs.saveAddress("", 8765)

    private fun AppCompatActivity.text(id: Int) = findViewById<TextView>(id).text.toString()

    private fun waitFor(what: String, check: () -> Boolean) {
        val end = System.currentTimeMillis() + 10_000
        while (!check()) {
            assertTrue("Timed out: $what", System.currentTimeMillis() < end)
            Thread.sleep(20)
            shadowOf(Looper.getMainLooper()).idle()
        }
    }

    private fun withServer(reply: String, block: (Int) -> Unit) = ServerSocket(0).use { server ->
        thread(isDaemon = true) {
            runCatching {
                while (true) server.accept().use { socket ->
                    val input = socket.getInputStream().bufferedReader()
                    val head = generateSequence { input.readLine()?.takeIf { it.isNotEmpty() } }.toList()
                    val length = head.firstOrNull { it.startsWith("Content-Length", true) }?.substringAfter(":")?.trim()?.toInt() ?: 0
                    if (length > 0) input.read(CharArray(length))
                    socket.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Length: ${reply.toByteArray().size}\r\nConnection: close\r\n\r\n$reply".toByteArray())
                }
            }
        }
        block(server.localPort)
    }

    private fun typeNdc(ndc: String) = Robolectric.buildActivity(MainActivity::class.java).setup().get().also {
        it.findViewById<EditText>(R.id.manualInput).setText(ndc)
        it.findViewById<View>(R.id.sendButton).performClick()
    }

    private fun MainActivity.panelColor() = (findViewById<View>(R.id.resultPanel).background as ColorDrawable).color

    @Test fun manualEntryShowsTheMatch() {
        withServer("""{"ok":true,"delivered":true,"status":"matched","ndc":"0002-3227-30","matches":[{"name":"Amoxicillin","strength":"500 mg","quantity":88,"stock_unit":"tablets"}]}""") { port ->
            prefs.saveAddress("127.0.0.1", port)
            val screen = typeNdc("0002-3227-30")
            waitFor("match") { screen.text(R.id.resultTitle) == "Amoxicillin 500 mg" }
            assertEquals("NDC 0002-3227-30 · 88 tablets in stock", screen.text(R.id.resultDetail))
            assertEquals(screen.getColor(R.color.ok), screen.panelColor())
            assertEquals("", screen.text(R.id.manualInput))
        }
    }

    @Test fun problemsAreShownInRed() {
        assertEquals("Not connected", typeNdc("0002322730").text(R.id.resultTitle))
        assertEquals("Check the NDC", typeNdc("123").text(R.id.resultTitle))
        prefs.saveAddress("127.0.0.1", ServerSocket(0).use { it.localPort })
        val screen = typeNdc("0002322730")
        waitFor("failure") { screen.text(R.id.resultTitle) == "Not sent" }
        assertEquals(screen.getColor(R.color.error), screen.panelColor())
        assertEquals("typed NDC is kept for a retry", "0002322730", screen.text(R.id.manualInput))
    }

    @Test fun settingsSaveAndTestTheAddress() {
        withServer("""{"ok":true,"app":"MedInventory","version":"1.2.0"}""") { port ->
            val screen = Robolectric.buildActivity(SettingsActivity::class.java).setup().get()
            screen.findViewById<EditText>(R.id.ipInput).setText("http://127.0.0.1:$port")
            screen.findViewById<View>(R.id.saveButton).performClick()
            waitFor("connection") { screen.text(R.id.testResult).startsWith("Connected to MedInventory 1.2.0") }
            assertEquals("127.0.0.1" to port, prefs.host to prefs.port)
        }
    }

    @Test fun idCardModeSendsTheNameAndTurnsItselfOff() {
        val card = IdRead(IdCard("CAC", "SMITH, JOHN H", "PVT", "3413"))
        for (delivered in listOf(true, false)) withServer("""{"ok":true,"delivered":$delivered}""") { port ->
            prefs.saveAddress("127.0.0.1", port)
            val screen = Robolectric.buildActivity(MainActivity::class.java).setup().get()
            val mode = screen.findViewById<CompoundButton>(R.id.idSwitch)
            screen.onId(card)
            assertEquals("ignored while ID mode is off", screen.getString(R.string.aim), screen.text(R.id.resultTitle))
            mode.isChecked = true
            screen.onId(card)
            waitFor("reply") { !screen.text(R.id.resultDetail).startsWith("Sending") }
            assertEquals(if (delivered) "SMITH, JOHN H" else "MedInventory is not asking for an ID", screen.text(R.id.resultTitle))
            assertEquals(!delivered, mode.isChecked)
        }
    }

    @Test fun anIdSeenWhileScanningMedicationIsNotSent() = withServer("{}") { port ->
        prefs.saveAddress("127.0.0.1", port)
        val screen = Robolectric.buildActivity(MainActivity::class.java).setup().get()
        screen.onCodes(listOf("1TOU3KKS0UG0CTLAAA"))
        assertEquals("This is an ID card", screen.text(R.id.resultTitle))
    }

    @Test fun aTappedCacSignsInOrAsksToBeLinked() {
        val tap = TapRead(TappedCard("a".repeat(64), "3413"))
        val replies = mapOf(
            """{"ok":true,"delivered":true,"linked":true}""" to "CAC ending 3413",
            """{"ok":true,"delivered":true,"linked":false}""" to "First tap: link this card",
            """{"ok":true,"delivered":false,"linked":false}""" to "MedInventory is not asking for an ID",
        )
        for ((reply, title) in replies) withServer(reply) { port ->
            prefs.saveAddress("127.0.0.1", port)
            val screen = Robolectric.buildActivity(MainActivity::class.java).setup().get()
            val mode = screen.findViewById<CompoundButton>(R.id.idSwitch)
            screen.onTap(tap)
            assertEquals("ignored while ID mode is off", screen.getString(R.string.aim), screen.text(R.id.resultTitle))
            mode.isChecked = true
            screen.onTap(TapRead(null, "The card moved too soon."))
            assertEquals("Card not read", screen.text(R.id.resultTitle))
            screen.onTap(tap) // works without "Scan Next"
            waitFor("reply") { !screen.text(R.id.resultDetail).startsWith("Sending") }
            assertEquals(title, screen.text(R.id.resultTitle))
            assertEquals("stays on until the card is linked", title != "CAC ending 3413", mode.isChecked)
            if (title.startsWith("First")) {
                screen.onId(IdRead(IdCard("ID", "SMITH, JOHN", fromText = true)))
                assertEquals("a printed name does not link a card", title, screen.text(R.id.resultTitle))
            }
        }
    }

    @Test fun idCardModeOffersTappingWhenThePhoneHasNfc() {
        val app = RuntimeEnvironment.getApplication()
        shadowOf(app.packageManager).setSystemFeature(PackageManager.FEATURE_NFC, true)
        val adapter = shadowOf(NfcAdapter.getDefaultAdapter(app))
        for (on in listOf(true, false)) {
            adapter.setEnabled(on)
            val screen = Robolectric.buildActivity(MainActivity::class.java).setup().get()
            screen.findViewById<CompoundButton>(R.id.idSwitch).isChecked = true
            assertEquals(screen.getString(R.string.aim_id_nfc), screen.text(R.id.resultTitle))
            assertEquals(if (on) "" else screen.getString(R.string.nfc_off), screen.text(R.id.resultDetail))
        }
    }
}
