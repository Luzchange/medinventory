package com.medinventory.scanner

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.nfc.NfcAdapter
import android.nfc.Tag
import android.nfc.tech.IsoDep
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.os.VibrationEffect
import android.os.Vibrator
import android.provider.Settings
import android.util.Size
import android.view.View
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.core.content.ContextCompat
import com.medinventory.scanner.databinding.ActivityMainBinding
import java.util.concurrent.Executors

/** Camera screen. With EXTRA_PAIRING it only reads the tablet's QR code and returns the address. */
class MainActivity : AppCompatActivity() {
    companion object {
        const val EXTRA_PAIRING = "pairing"
        const val EXTRA_ADDRESS = "address"
    }

    private lateinit var ui: ActivityMainBinding
    private lateinit var prefs: Prefs
    private val pairing by lazy { intent.getBooleanExtra(EXTRA_PAIRING, false) }
    private val cameraThread = Executors.newSingleThreadExecutor()
    private val network = Executors.newSingleThreadExecutor()
    private val duplicates = DuplicateFilter()
    private var analyzer: BarcodeAnalyzer? = null
    private var camera: Camera? = null
    private var paused = false // single-scan mode: waiting for "Scan Next"
    private var sending = false
    private var linking = false // a tapped CAC needs its name once: wait for its barcode
    private val nfc by lazy { if (pairing) null else NfcAdapter.getDefaultAdapter(this) } // null: phone has no NFC

    private val askCamera = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) startCamera() else showCameraProblem(getString(R.string.camera_denied), true)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        ui = ActivityMainBinding.inflate(layoutInflater)
        setContentView(ui.root)
        prefs = Prefs(this)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        ui.settingsButton.setOnClickListener {
            if (pairing) finish() else startActivity(Intent(this, SettingsActivity::class.java))
        }
        ui.continuousSwitch.isChecked = prefs.continuous
        ui.continuousSwitch.setOnCheckedChangeListener { _, on ->
            prefs.continuous = on
            if (on) resumeScanning()
        }
        ui.idSwitch.setOnCheckedChangeListener { _, on ->
            analyzer?.idMode = on
            linking = false
            listenForTaps(on)
            resumeScanning()
        }
        ui.torchSwitch.setOnCheckedChangeListener { _, on -> camera?.cameraControl?.enableTorch(on) }
        ui.nextButton.setOnClickListener { resumeScanning() }
        ui.sendButton.setOnClickListener { sendManual() }
        ui.manualInput.setOnEditorActionListener { _, action, _ ->
            if (action == EditorInfo.IME_ACTION_SEND) sendManual()
            true
        }
        ui.allowButton.setOnClickListener {
            if (shouldShowRequestPermissionRationale(Manifest.permission.CAMERA)) askCamera.launch(Manifest.permission.CAMERA)
            else startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)))
        }
        if (pairing) {
            ui.settingsButton.text = "Cancel"
            ui.resultTitle.text = "Point the camera at the QR code on the tablet"
            listOf(ui.manualInput, ui.sendButton, ui.continuousSwitch, ui.idSwitch).forEach { it.visibility = View.GONE }
        }
        if (!hasCameraPermission()) askCamera.launch(Manifest.permission.CAMERA)
    }

    override fun onResume() {
        super.onResume()
        ui.host.text = when {
            pairing -> "Connect to tablet"
            prefs.host.isEmpty() -> getString(R.string.not_configured)
            else -> "Tablet ${prefs.host}:${prefs.port}"
        }
        if (camera == null && hasCameraPermission()) startCamera()
        if (ui.idSwitch.isChecked) {
            listenForTaps(true)
            if (!paused && !sending && !linking) resumeScanning() // NFC may have been turned on in the phone's settings
        }
    }

    override fun onPause() {
        listenForTaps(false)
        super.onPause()
    }

    private fun listenForTaps(on: Boolean) {
        val adapter = nfc ?: return
        if (!on) return adapter.disableReaderMode(this)
        val flags = NfcAdapter.FLAG_READER_NFC_A or NfcAdapter.FLAG_READER_NFC_B or NfcAdapter.FLAG_READER_SKIP_NDEF_CHECK
        adapter.enableReaderMode(this, { tag -> // not the main thread
            val read = readTag(tag)
            runOnUiThread { onTap(read) }
        }, flags, null)
    }

    private fun readTag(tag: Tag): TapRead {
        val chip = IsoDep.get(tag) ?: return TapRead(null, "This is not a CAC, or it cannot be read by tapping.")
        return try {
            chip.use {
                it.connect()
                it.timeout = 3000
                CacTap.read(IdCardParser.isoDate(System.currentTimeMillis()), it::transceive)
            }
        } catch (e: Exception) { // IOException, or SecurityException when the card has already left
            TapRead(null, "The card moved too soon. Hold it still against the back of the phone until it buzzes.")
        }
    }

    private fun hasCameraPermission() =
        ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED

    private fun showCameraProblem(text: String, canAllow: Boolean) {
        ui.permissionText.text = text
        ui.allowButton.visibility = if (canAllow) View.VISIBLE else View.GONE
        ui.permissionPanel.visibility = View.VISIBLE
        ui.torchSwitch.isEnabled = false
    }

    private fun startCamera() {
        ui.permissionPanel.visibility = View.GONE
        val future = ProcessCameraProvider.getInstance(this)
        future.addListener({
            if (isDestroyed || camera != null) return@addListener
            try {
                val provider = future.get()
                val preview = Preview.Builder().build().also { it.surfaceProvider = ui.preview.surfaceProvider }
                // 1080p: small DataMatrix codes on vials are unreadable at the 640x480 default
                val analysis = ImageAnalysis.Builder()
                    .setResolutionSelector(
                        ResolutionSelector.Builder().setResolutionStrategy(
                            ResolutionStrategy(Size(1920, 1080), ResolutionStrategy.FALLBACK_RULE_CLOSEST_LOWER_THEN_HIGHER)
                        ).build()
                    )
                    .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                    .build()
                val reader = BarcodeAnalyzer({ codes -> runOnUiThread { onCodes(codes) } }, { read -> runOnUiThread { onId(read) } })
                reader.idMode = ui.idSwitch.isChecked
                analyzer = reader
                analysis.setAnalyzer(cameraThread, reader)
                val lens = if (provider.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA)) CameraSelector.DEFAULT_BACK_CAMERA
                else CameraSelector.DEFAULT_FRONT_CAMERA
                provider.unbindAll()
                camera = provider.bindToLifecycle(this, lens, preview, analysis)
                ui.torchSwitch.isEnabled = camera?.cameraInfo?.hasFlashUnit() == true
            } catch (e: Exception) {
                showCameraProblem("The camera could not start. Type the NDC below.", false)
            }
        }, ContextCompat.getMainExecutor(this))
    }

    internal fun onCodes(codes: List<String>) {
        if (isFinishing || paused || sending || ui.idSwitch.isChecked) return
        if (pairing) {
            val address = codes.firstOrNull { it.startsWith("http://") && parseTabletAddress(it) != null } ?: return
            vibrate(longArrayOf(0, 80))
            setResult(Activity.RESULT_OK, Intent().putExtra(EXTRA_ADDRESS, address))
            return finish()
        }
        // The back of a CAC has a barcode in a format medication also uses
        if (codes.any(IdCardParser::isIdBarcode)) return holdId("This is an ID card", "Turn on ID Card to scan it. Nothing was sent.")
        // A label can carry several codes; prefer the one that holds an NDC
        val code = codes.firstOrNull { NdcParser.ndcOf(it) != null } ?: codes.first()
        if (duplicates.isNew(code, SystemClock.elapsedRealtime())) send(code, "camera")
    }

    // A tap is deliberate, so it also works while a message waits for "Scan Next"
    internal fun onTap(read: TapRead) {
        if (isFinishing || sending || !ui.idSwitch.isChecked) return
        val card = read.card ?: return holdId("Card not read", "${read.problem} You can scan the barcode instead.")
        if (prefs.host.isEmpty()) return holdId("Not connected", "Tap Settings and enter the laptop or tablet's address.")
        val name = if (card.idLast4.isEmpty()) "CAC" else "CAC ending ${card.idLast4}"
        paused = false
        sending = true
        ui.nextButton.visibility = View.GONE
        show(name, "Sending to MedInventory…", R.color.primary, true)
        val client = ScanClient(prefs.host, prefs.port)
        network.execute {
            val outcome = runCatching { client.sendTap(card) }
            runOnUiThread {
                sending = false
                if (isDestroyed) return@runOnUiThread
                outcome.onSuccess { linked ->
                    when (linked) {
                        true -> {
                            ui.idSwitch.isChecked = false // back to medication scanning
                            show(name, "Confirm the name in MedInventory.", R.color.ok, null)
                        }
                        false -> {
                            linking = true
                            show("First tap: link this card", "Scan the barcode on its front now, or type the name in MedInventory. After that, a tap is enough.", R.color.warn, null)
                        }
                        null -> holdId("MedInventory is not asking for an ID", "Tap Sign In or Scan ID there, then tap the card again.")
                    }
                }.onFailure {
                    if (it is RefusedException) holdId("Update MedInventory", "Tapping a CAC needs MedInventory on the computer to be the same version as this scanner. You can scan the barcode instead.")
                    else holdId("Not sent", "MedInventory did not answer. Check that it is open and on the same network.")
                }
            }
        }
    }

    internal fun onId(read: IdRead) {
        if (isFinishing || paused || sending || !ui.idSwitch.isChecked) return
        if (linking && read.card?.fromText == true) return // only the barcode shows it is the card that was tapped
        val card = read.card
        if (card == null) return holdId("ID not accepted", read.problem)
        if (prefs.host.isEmpty()) return holdId("Not connected", "Tap Settings and enter the laptop or tablet's address.")
        sending = true
        show(card.name, "Sending to MedInventory…", R.color.primary, true)
        val client = ScanClient(prefs.host, prefs.port)
        network.execute {
            val outcome = runCatching { client.sendId(card) }
            runOnUiThread {
                sending = false
                if (isDestroyed) return@runOnUiThread
                outcome.onSuccess { delivered ->
                    if (delivered) {
                        ui.idSwitch.isChecked = false // back to medication scanning
                        show(card.name, "Confirm the name in MedInventory.", R.color.ok, null)
                    } else holdId("MedInventory is not asking for an ID", "Tap Sign In or Scan ID there, then scan again.")
                }.onFailure { holdId("Not sent", "MedInventory 1.3.0 or newer did not answer. Check that it is open and on the same network.") }
            }
        }
    }

    // Waits for "Scan Next", so a card left in view does not repeat the same message
    private fun holdId(title: String, detail: String) {
        paused = true
        ui.nextButton.visibility = View.VISIBLE
        show(title, detail, R.color.error, false)
    }

    private fun sendManual() {
        val text = ui.manualInput.text.toString().trim()
        val ndc = NdcParser.ndcOf(text)
        if (ndc == null) return show("Check the NDC", "Enter 10 or 11 digits, with or without hyphens.", R.color.error, false)
        if (sending) return
        getSystemService(InputMethodManager::class.java).hideSoftInputFromWindow(ui.manualInput.windowToken, 0)
        send(ndc, "manual")
    }

    private fun send(code: String, source: String) {
        val ndc = NdcParser.ndcOf(code)
        if (prefs.host.isEmpty()) return show("Not connected", "Tap Settings and enter the tablet's address.", R.color.error, false)
        sending = true
        show("Scanned ${ndc ?: code.take(40)}", "Sending to tablet…", R.color.primary, true)
        val client = ScanClient(prefs.host, prefs.port)
        network.execute {
            val outcome = runCatching { client.send(code, ndc, source) }
            runOnUiThread {
                sending = false
                if (isDestroyed) return@runOnUiThread
                outcome.onSuccess { reply ->
                    showReply(reply)
                    if (source == "manual") ui.manualInput.text.clear()
                }.onFailure { show("Not sent", "The tablet did not answer. Check that MedInventory is open and on the same network, then scan again.", R.color.error, false) }
                if (source == "camera" && !prefs.continuous) {
                    paused = true
                    ui.nextButton.visibility = View.VISIBLE
                }
            }
        }
    }

    private fun showReply(reply: ScanReply) = when {
        !reply.delivered -> show("Not shown on the tablet", "Open the MedInventory window on the tablet and scan again.", R.color.error, false)
        reply.status == "matched" -> show(reply.title, "NDC ${reply.ndc} · ${reply.detail}", R.color.ok, null)
        reply.status == "not_in_inventory" ->
            show("Not in inventory", listOf(reply.title, "NDC ${reply.ndc}").filter { it.isNotBlank() }.joinToString(" · "), R.color.warn, false)
        else -> show("No NDC in this barcode", reply.ndc.take(60), R.color.warn, false)
    }

    /** [good]: true = short buzz, false = double buzz, null = visual only (the scan already buzzed). */
    private fun show(title: String, detail: String, color: Int, good: Boolean?) {
        ui.resultTitle.text = title
        ui.resultDetail.text = detail
        ui.resultPanel.setBackgroundColor(ContextCompat.getColor(this, color))
        if (good != null) vibrate(if (good) longArrayOf(0, 80) else longArrayOf(0, 120, 100, 120))
    }

    private fun vibrate(pattern: LongArray) {
        val vibrator = ContextCompat.getSystemService(this, Vibrator::class.java) ?: return
        if (Build.VERSION.SDK_INT >= 26) vibrator.vibrate(VibrationEffect.createWaveform(pattern, -1))
        else @Suppress("DEPRECATION") vibrator.vibrate(pattern, -1)
    }

    private fun resumeScanning() {
        paused = false
        ui.nextButton.visibility = View.GONE
        val tap = nfc
        show(
            getString(if (!ui.idSwitch.isChecked) R.string.aim else if (tap == null) R.string.aim_id else R.string.aim_id_nfc),
            if (ui.idSwitch.isChecked && tap != null && !tap.isEnabled) getString(R.string.nfc_off) else "", R.color.idle, null,
        )
    }

    override fun onDestroy() {
        super.onDestroy()
        network.shutdown()
        analyzer?.close()
        cameraThread.shutdown()
    }
}
