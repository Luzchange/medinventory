# MedInventory (Expo / React Native, Android)

Features: Expo Camera barcode scanning, openFDA NDC lookup, local SQLite inventory (expo-sqlite), CSV export via the Android share sheet.

## Download (v1.7.0)

- **Windows 10/11:** [MedInventory-1.7.0-Windows-Setup.exe](https://github.com/Luzchange/medinventory/releases/download/v1.7.0/MedInventory-1.7.0-Windows-Setup.exe) (105 MB)
- **Android phone scanner:** [MedInventory-Scanner-1.1.2.apk](https://github.com/Luzchange/medinventory/releases/download/v1.7.0/MedInventory-Scanner-1.1.2.apk) (35 MB)

**Version numbers:** the Windows app and the Android scanner now share one number, starting again at 1.2.0. This 1.2.0 is newer than Windows 1.3.0 to 1.9.0, and is not the older Windows 1.2.0. Version notes such as "v1.5.0" below use the old Windows numbers.

Install steps are under [Phone Barcode Scanner](#phone-barcode-scanner-android). Read the [release notes](https://github.com/Luzchange/medinventory/releases/tag/v1.7.0) first: they cover what is new, what has not been tested, and the approval needed before scanning military IDs.

## Offline FDA NDC Database (v1.1.0)
Both the Android and Windows apps bundle a read-only copy of the FDA **National Drug Code Directory** (`assets/fda_ndc.db`, ~37 MB, ~139k products / ~257k package NDCs). Scan lookup order:

1. Local QR / custom barcode registry (offline)
2. openFDA online API (8 s timeout)
3. **Bundled offline FDA NDC database**: used automatically when there is no internet. It matches the exact package NDC encoded in the box barcode.
4. Local inventory / manual entry

The offline snapshot is only as current as the last app build. To refresh it before a new release:

    cd desktop && npm install && cd ..   # build script uses desktop's sql.js
    npm run build:fda-db                 # downloads the latest openFDA NDC bulk file, writes assets/fda_ndc.db + src/fdaDbInfo.js

Then bump the version and rebuild the APK / EXE. The Android app replaces its old on-device copy automatically when the bundled data version changes.

## Run
    npm install
    npx expo install --fix     # aligns versions to your installed Expo SDK
    npx expo start --android   # use Expo Go or a dev build

## Build an installable APK/AAB
    npm i -g eas-cli && eas build -p android --profile preview

## Windows Desktop Application (.exe)
A standalone Windows desktop app lives in `desktop/` and shares the authoritative `src/ledger.js` and `src/ndc.js` logic.

    cd desktop
    npm install
    npm run build:win

Outputs:
- `desktop/dist/MedInventory-1.2.0-Windows-Setup.exe` (Windows 10/11 installer with Desktop & Start Menu shortcuts — recommended for tablets like the Panasonic Toughpad FZ-M1 for fast startup)
- `desktop/dist/MedInventory-1.2.0-Windows-Portable.exe` (single-file zero-install portable executable)
- `desktop/dist/win-unpacked/MedInventory.exe` (unpacked fast-launch executable)

Data is stored strictly locally on the device in `%LOCALAPPDATA%\MedInventory\medinventory.db` by default (never roaming profiles), and can be changed anytime inside the app via the header storage chip, **About → Change Storage Folder…**, or **File → Change Local Storage Folder…** (or `--db-path=<path>`). Run verification tests with `npm test` and `node tests/test_exe_e2e.mjs dist/win-unpacked/MedInventory.exe`.

## Checking Out Medication (v1.2.0)

1. Select the medication, or scan it, and enter the quantity.
2. Choose whether it will come back:
   - **Consumed / Dispensed** (the default): stock is deducted and logged as `Consumed`, and the check-out is `CLOSED` at once. It never appears under Outstanding.
   - **Will Return**: the check-out stays `OPEN` under Outstanding until it is reconciled.
3. Choose the receiving team (`AF Provider`, `Army Medic`, `AF Technician`, `CADJ Provider`) and tap Check Out.

There is no confirmation step. **Undo** on the message reverses the check-out through the ledger. The app remembers the last choice in step 2. The name in the audit log is the signed-in member (see below).

To clear items already outstanding, tap **Mark All Consumed / Gone** or **Waste / Loss** on the card, or open **Reconcile** to close only part of the quantity. The team list is `RECEIVING_TEAMS` in `src/ledger.js`.

An existing `medinventory.db` opens as is. Version 1.3.0 adds one table and one column and changes no existing records.

**Export CSV:** the Stock, Outstanding and Ledger files start with `Name`, `Dose`, `Quantity`, `Expiration`, followed by the other tracking columns. In the Outstanding file, `Quantity` is what is still out.

## Importing Already-Scanned Medication (v1.4.0)

On **Stock**, tap **Import Scanned List** and choose a `.csv` or `.txt` file. The app shows what it found, and nothing is saved until you tap **Import**.

Files it reads:
- **A stock export** from MedInventory on another computer (**Export CSV** on the On-Hand tab).
- **A spreadsheet saved as CSV** with a `Name`, `NDC` or `Barcode` column. `Dose`, `Quantity`, `Unit`, `Lot`, `Expiration` and `Location` are used when present. `.xlsx` files must first be saved as CSV.
- **A plain list of barcodes**, one per line, as a handheld scanner saves them. Each scan counts as 1, so correct the quantity when a package holds more.

Before importing:
- Medication that may already be in stock starts unticked. Ticking it adds to the same lot, or creates a separate entry when the lot differs or is unknown.
- Rows with a bad quantity, date or barcode are left out and listed with the reason. ID cards are never imported.
- Ticked lines are saved together: if one fails, none are added. Each is recorded in **Ledger → Sign-Ins & Edits** under the signed-in member.

Format barcode columns as **Text** in a spreadsheet, or it may shorten the numbers. Up to 5,000 rows per file.

## Counting Inventory and Emailing Reports (v1.5.0)

**Stock → Count** records who counted each medication, even when the count matches.

1. Sign in, open **Count** and tap **Start Inventory Count**.
2. Scan or find each medication, enter what is on the shelf and tap **Save**. Leave out quarantined stock.
3. If the number differs, choose **Save, Keep Record**, **Change Stock**, or **Count Again**. Stock changes only when you choose to change it.
4. Tap **Finish Count**. Stock nobody counted is listed as `Not counted`, and a finished count cannot be changed.

**Export CSV** on a finished count lists each medication with `counted_by`, `id_check`, `counted_at`, `quantity_on_record`, `difference` and `result`. Recounts stay in the report as `Counted again`. The stock export also shows the last counted quantity, who counted it and when.

**Email** on a finished count or the On-Hand tab saves the report in `Documents\MedInventory Reports`. From version 1.6.0, type any address under **Send to**, or several separated by commas; leave it empty to add it in Gmail. **Remember for next time** keeps the address on this computer only. Tap **Open Gmail Draft**, then **Show File**, drag the file onto the draft and send. Gmail links cannot attach files, and the app stores no email password. Check that your unit allows these reports to be sent by email.

From version 1.6.0, times in reports and on screen are in East Africa Time and marked `EAT`, for example `2026-12-27 20:35:10 EAT`, whatever the computer's clock is set to. Records are still stored in UTC, so older records show correctly too. Reports exported before 1.6.0 are in UTC.

Version 1.5.0 adds two tables and changes no existing records.

## Wish List and Recommended Adds

Open **Wish List** (Alt+8, called Feedback in 1.7.0) to ask for a feature, recommend something to add, or report a problem. Anyone who uses the app can add to it: sign in, choose **Wish List**, **Recommended Add** or **Problem**, choose the part of the app, describe it and tap **Add to List**. Do not include patient information.

The list stays on that computer; nothing is sent automatically. **Email to Developer** uses the same steps as the reports: enter the developer's address, open the Gmail draft, attach the file and send. That address is remembered separately from the one for stock reports. **Export CSV** saves the same list, with who wrote each entry, when, and the app version.

Version 1.7.0 adds one table and changes no existing records.

## Scanning with a Laptop Camera (v1.6.0)

On **Scan**, tap **Start Camera**. Laptop cameras cannot focus up close, so:

- Hold the barcode flat inside the blue frame, 6 to 10 inches from the camera, in good light. If it looks blurry, move it back.
- If the picture is black, open the privacy cover or press the camera key on the keyboard.
- If the camera does not start, close Teams, Zoom or other apps that use it, and check **Settings → Privacy & security → Camera → Let desktop apps access your camera**.

Very small barcodes may still need the phone scanner or typing. A code counts only when two pictures agree. Pictures stay on the computer.

## Signing In with an ID Card (v1.3.0)

Checking out, returning, reconciling, and editing stock or saved barcodes need a signed-in member. Every entry in the Ledger then carries that member's name. Without a sign-in, records can be viewed and exported but not changed.

**Get approval first.** Federal rules limit copying and scanning of military IDs, and DoD guidance has told members not to let others scan their CAC. Check with your security, privacy or legal office before scanning real cards.

1. Open MedInventory. The **Sign In with ID** window opens; later, use **Sign In** or your name in the top bar.
2. Scan the ID, one of four ways:
   - **Card reader (new), the most reliable for a CAC on a laptop:** insert the CAC, chip first, in a USB or built-in smart card reader. No PIN is needed. The name appears by itself.
   - **Laptop camera:** hold the wide barcode flat, 6 to 10 inches from the camera. It is on the front of a CAC, and on the back of dependent and retiree IDs and driver's licenses. ID bars are very small, so many laptop cameras, 720p ones above all, cannot read them.
   - **Tap the CAC on the phone (new):** turn on **ID Card**, then hold the CAC flat and still against the back of the phone. The phone needs NFC turned on. See the first-tap note below.
   - **Phone camera:** in MedInventory Scanner 1.1.1 or later, turn on **ID Card** and point it at the card. If it finds no barcode, it reads the printed name on the front.
3. Check the name and tap **Sign In**.

If a card will not scan, type the name. The Ledger then marks it `typed, ID not scanned`. A name the phone read from the printed text is marked `printed name, barcode not read`.

The member is signed out after 15 idle minutes, when the app closes, or with **Sign Out**. At check-out, **Received By → Scan ID** also records who took the medication, shown on the check-out entry only.

**Ledger → Sign-Ins & Edits** lists sign-ins, sign-outs, and each stock or saved-barcode edit with its old and new values. It has its own CSV export. A crash or power loss leaves no sign-out entry. The movement CSV has a `received_by` column.

**First tap.** Over NFC, a CAC gives a card number without a PIN, but not the name. The first time, tap the card, then scan the barcode on its front, use a card reader, or type the name, and confirm. MedInventory links the card to that name, so later a tap is enough. The barcode or chip must have the same last 4 as the tapped card, or it is not linked. A typed name is marked `name not checked against it` until the same card's barcode or chip is read after a tap. A replacement CAC must be linked again. Links are kept on this computer only.

With a card reader, a CAC already in the reader signs you in. For **Received By**, or to switch member, that card is ignored until another one is inserted. The app reads the public certificate on the chip, which has the name but not the rank. Taking the card out does not sign you out.

- **Saved:** name, rank, last 4 of the ID number, how it was read, and the time.
- **Saved for tapping:** a one-way code for the card, made from its card number. The full DoD ID number stays on the phone during the read and is not sent.
- **Not saved:** card pictures, the barcode contents, Social Security number, birth date or full ID number.
- **Limits:** a scan or chip read shows the name on the card. A tap shows which card was used. None of these prove the card is genuine or that it belongs to the person holding it. The CAC layout comes from a public 2011 DoD sample, and newer cards may differ. The phone sends the name or tap code over the local network without encryption or a password, so while an ID window is open, any device on that network can send a name that is recorded as scanned. Use a trusted network, and check the name against the card before confirming.

Medication scanning ignores ID barcodes: they are not shown, looked up or saved.

## Phone Barcode Scanner (Android)

`android-scanner/` is a small Android app (Android 7 or newer) that scans medication barcodes and sends the NDC to MedInventory on the Windows tablet or laptop. It reads UPC-A, EAN-13, Code 128, Code 39, DataMatrix, QR and GS1 DataBar. It works without internet.

### 1. Install MedInventory on the Windows laptop

Skip this if MedInventory 1.7.0 is already on the computer you will scan to. The steps are the same on a Windows tablet.

1. Download [MedInventory-1.7.0-Windows-Setup.exe](https://github.com/Luzchange/medinventory/releases/download/v1.7.0/MedInventory-1.7.0-Windows-Setup.exe) on the laptop, or copy it over, and open it. It needs Windows 10 or 11.
2. The installer is not code-signed, so Windows may show "Windows protected your PC". Choose **More info → Run anyway**. On a managed work laptop, IT may need to approve it.
3. Follow the installer, then open **MedInventory** from the desktop or Start menu.

Each computer keeps its own inventory; the laptop and tablet do not sync. To start the laptop with the tablet's records:

1. On the tablet, use **Backup DB** and copy the backup file to the laptop.
2. Close MedInventory on the laptop.
3. In `%LOCALAPPDATA%\MedInventory`, rename any existing `medinventory.db` to keep it, then put the backup there as `medinventory.db`.
4. Open MedInventory and check the stock list.

The phone sends scans to one computer at a time. To switch, repeat step 3 below on the other computer. Where the steps below say tablet, use the laptop if that is where MedInventory runs.

### 2. Install the APK on the phone

1. Download [MedInventory-Scanner-1.1.2.apk](https://github.com/Luzchange/medinventory/releases/download/v1.7.0/MedInventory-Scanner-1.1.2.apk) on the phone, or copy it over by USB, email or shared drive.
2. Open it. If Android asks, allow installs from that app under **Install unknown apps**.
3. Open **MedInventory Scanner** and allow the camera.

### 3. Connect it to the tablet or laptop

1. Put the phone and the tablet on the same Wi-Fi. Without Wi-Fi, turn on **Mobile hotspot** on the tablet and join it from the phone.
2. In MedInventory on the tablet, tap **Scanner** in the top bar. It shows the address, for example `http://192.168.1.50:8765`, and a QR code.
3. On the phone, tap **Settings → Scan Tablet QR Code**, or type the IP address and port. **Save and Test Connection** should show "Connected to MedInventory".

The first time, Windows may ask about network access: allow it for **Private networks**. If the prompt does not appear or the phone cannot connect, run this once in PowerShell as administrator:

```powershell
netsh advfirewall firewall add rule name="MedInventory Scanner" dir=in action=allow protocol=TCP localport=8765 remoteip=localsubnet profile=any
```

### 4. Verify a scan

1. Open **Check Out** on the tablet and scan a medication that is in stock.
2. The phone vibrates and turns green with the medication name. The tablet selects that medication, shows its NDC in the search box and puts the cursor in Quantity.
3. On **Stock**, **Outstanding** and **Return**, a scan fills the search box instead.

| Phone shows | Meaning |
|---|---|
| Green | Found in inventory |
| Amber | NDC not in inventory, or the barcode holds no NDC |
| Red, "Not sent" | The tablet did not answer. Check the network, the firewall rule and that MedInventory is open |

If several lots are in stock, the tablet asks you to select the lot. Scans are ignored while a dialog is open on the tablet. Guest and corporate Wi-Fi often block devices from reaching each other; use the hotspot there. If the tablet's IP address changes, scan the QR code again.

The endpoint (`POST /api/scan` with `{"code": "..."}`) accepts local network addresses only and has no password. It can look up medication and fill the screen, but cannot change stock. `POST /api/id` accepts a name, rank and last 4 only while an ID window is open on the tablet, and someone must confirm it there. The **Scanner** window turns both off or changes the port.

### Build the APK

Needs JDK 17 and the Android SDK (platform 35).

```bash
cd android-scanner
./gradlew testReleaseUnitTest assembleRelease
```

The APK is written to `app/build/outputs/apk/release/`. To sign it with your own key, create `android-scanner/keystore.properties` with `storeFile`, `storePassword`, `keyAlias` and `keyPassword`; otherwise the debug key is used. Android only installs an update over an APK signed with the same key, so uninstall the old one first if the key changed.

## Open in Google Antigravity
Open this folder as a workspace, then ask the agent: "Run npm install and npx expo start, and verify the Scan and Inventory flows."

## Notes
- Barcode -> NDC: UPC-A "3" + 10-digit NDC + check digit is decoded; because 10-digit NDCs come in 4-4-2, 5-3-2 and 5-4-1 layouts, the app tries each candidate against openFDA (`product_ndc`). Many drug packages carry no scannable NDC barcode (or only a DataMatrix lot code); the manual entry field and "Add manually" path cover those.
- openFDA allows limited requests without an API key; add `&api_key=KEY` in src/ndc.js for higher quota.
- openFDA data is informational and not a substitute for clinical or pharmacy verification.
- **Locally Developed QR Codes & Custom Barcodes:** Store and manage in-house QR codes (QRC), Code 128/1D barcodes, and DataMatrix codes offline under **Stock → Local QR / Barcodes** (with built-in SVG QR/Code 128 label preview, SVG export, print support, and CSV export). Scanning any stored local code resolves offline first and matches linked stock in Scan, Stock, and Check Out.
- **Disclaimer — No HIPAA / PHI or PII:** Inventory is stored only on-device. MedInventory is NOT HIPAA-compliant software — do not enter or store Protected Health Information (PHI), patient names, medical record numbers, or Personally Identifiable Information (PII) anywhere in the application. The one exception is the member name, rank and last 4 of the ID number recorded by ID sign-in.
