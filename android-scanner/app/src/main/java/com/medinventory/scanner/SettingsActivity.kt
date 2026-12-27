package com.medinventory.scanner

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import com.medinventory.scanner.databinding.ActivitySettingsBinding
import java.util.concurrent.Executors

class SettingsActivity : AppCompatActivity() {
    private lateinit var ui: ActivitySettingsBinding
    private lateinit var prefs: Prefs
    private val network = Executors.newSingleThreadExecutor()

    private val scanQr = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val address = result.data?.getStringExtra(MainActivity.EXTRA_ADDRESS)?.let { parseTabletAddress(it) }
        if (result.resultCode == Activity.RESULT_OK && address != null) {
            ui.ipInput.setText(address.first)
            ui.portInput.setText(address.second.toString())
            saveAndTest()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        ui = ActivitySettingsBinding.inflate(layoutInflater)
        setContentView(ui.root)
        prefs = Prefs(this)
        if (savedInstanceState == null) {
            ui.ipInput.setText(prefs.host)
            ui.portInput.setText(prefs.port.toString())
        }
        ui.saveButton.setOnClickListener { saveAndTest() }
        ui.qrButton.setOnClickListener {
            scanQr.launch(Intent(this, MainActivity::class.java).putExtra(MainActivity.EXTRA_PAIRING, true))
        }
    }

    private fun saveAndTest() {
        // A full "http://ip:port" pasted into the address box overrides the port box
        val port = ui.portInput.text.toString().toIntOrNull() ?: 8765
        val address = parseTabletAddress(ui.ipInput.text.toString(), port)
        if (address == null) return show("Enter the IP address and port shown on the tablet.", R.color.error)
        val (host, realPort) = address
        ui.ipInput.setText(host)
        ui.portInput.setText(realPort.toString())
        prefs.saveAddress(host, realPort)
        show("Connecting to $host:$realPort…", R.color.text)
        network.execute {
            val outcome = runCatching { ScanClient(host, realPort).health() }
            runOnUiThread {
                if (isDestroyed) return@runOnUiThread
                outcome.onSuccess { show("Connected to MedInventory $it. Go back to start scanning.", R.color.ok) }
                    .onFailure {
                        show("Saved, but the tablet did not answer. Check that MedInventory is open, both devices are on the same network, and Windows Firewall allows port $realPort.", R.color.error)
                    }
            }
        }
    }

    private fun show(text: String, color: Int) {
        ui.testResult.text = text
        ui.testResult.setTextColor(ContextCompat.getColor(this, color))
    }

    override fun onDestroy() {
        super.onDestroy()
        network.shutdown()
    }
}
