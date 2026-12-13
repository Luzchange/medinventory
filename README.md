# MedInventory (Expo / React Native, Android)

Features: Expo Camera barcode scanning, openFDA NDC lookup, local SQLite inventory (expo-sqlite), CSV export via the Android share sheet.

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
- `desktop/dist/MedInventory-1.1.0-Windows-Setup.exe` (Windows 10/11 installer with Desktop & Start Menu shortcuts — recommended for tablets like the Panasonic Toughpad FZ-M1 for fast startup)
- `desktop/dist/MedInventory-1.1.0-Windows-Portable.exe` (single-file zero-install portable executable)
- `desktop/dist/win-unpacked/MedInventory.exe` (unpacked fast-launch executable)

Data is stored strictly locally on the device in `%LOCALAPPDATA%\MedInventory\medinventory.db` by default (never roaming profiles), and can be changed anytime inside the app via the header storage chip, **About → Change Storage Folder…**, or **File → Change Local Storage Folder…** (or `--db-path=<path>`). Run verification tests with `npm test` and `node tests/test_exe_e2e.mjs dist/win-unpacked/MedInventory.exe`.

## Open in Google Antigravity
Open this folder as a workspace, then ask the agent: "Run npm install and npx expo start, and verify the Scan and Inventory flows."

## Notes
- Barcode -> NDC: UPC-A "3" + 10-digit NDC + check digit is decoded; because 10-digit NDCs come in 4-4-2, 5-3-2 and 5-4-1 layouts, the app tries each candidate against openFDA (`product_ndc`). Many drug packages carry no scannable NDC barcode (or only a DataMatrix lot code); the manual entry field and "Add manually" path cover those.
- openFDA allows limited requests without an API key; add `&api_key=KEY` in src/ndc.js for higher quota.
- openFDA data is informational and not a substitute for clinical or pharmacy verification.
- **Locally Developed QR Codes & Custom Barcodes:** Store and manage in-house QR codes (QRC), Code 128/1D barcodes, and DataMatrix codes offline under **Stock → Local QR / Barcodes** (with built-in SVG QR/Code 128 label preview, SVG export, print support, and CSV export). Scanning any stored local code resolves offline first and matches linked stock in Scan, Stock, and Check Out.
- **Disclaimer — No HIPAA / PHI or PII:** Inventory is stored only on-device. MedInventory is NOT HIPAA-compliant software — do not enter or store Protected Health Information (PHI), patient names, medical record numbers, or Personally Identifiable Information (PII) anywhere in the application.
