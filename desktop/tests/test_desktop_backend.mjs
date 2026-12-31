import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMedInventoryService } from '../backend/api.mjs';
import { esc } from '../backend/csv.mjs';
import { extractNdcDigits, productNdcCandidates } from '../core/ndc.js';

async function run() {
  console.log('=== MEDINVENTORY WINDOWS DESKTOP BACKEND VERIFICATION ===');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'medinv-desktop-test-'));
  const dbPath = path.join(tmpDir, 'medinventory.db');
  console.log(`Using temporary SQLite file: ${dbPath}`);

  // 1. Initialize service & add medications
  let svc = await createMedInventoryService(dbPath);
  const med1 = await svc.addMedication({
    ndc: '0002-3227-30',
    barcode: '300023227301',
    brand_name: 'Amoxicillin',
    generic_name: 'Amoxicillin Trihydrate',
    strength: '500 mg',
    dosage_form: 'CAPSULE',
    quantity: 100,
    lot_number: 'LOT-WIN-01',
    expiry_date: '2029-12-31',
    location: 'Cabinet A',
    notes: '=SUM(A1:A5) clinical test',
  });
  assert.ok(med1.id > 0, 'Medication 1 inserted');

  const med2 = await svc.addMedication({
    ndc: '0009-0045-01',
    brand_name: 'Expired Test Vial',
    generic_name: 'Legacy Drug',
    dosage_form: 'INJECTION VIAL',
    quantity: 20,
    lot_number: 'LOT-OLD',
    expiry_date: '2020-01-15',
    location: 'Vault B',
  });
  const meds = await svc.listMedications('');
  assert.equal(meds.length, 2);
  const amox = meds.find((m) => m.id === med1.id);
  const legacy = meds.find((m) => m.id === med2.id);
  assert.equal(amox.stock_unit, 'capsules', 'Unit inferred as capsules');
  assert.equal(legacy.stock_unit, 'vials', 'Unit inferred as vials');
  console.log('[PASS] Medication creation, persistence, and unit inference verified.');

  // 2. Check out 25 capsules, return 10 usable, consume 10, waste 3, quarantine 2 -> closed
  const co1 = await svc.processCheckout({
    items: [{ medication_id: med1.id, quantity: 25, lot_number: 'LOT-WIN-01', source_location: 'Cabinet A' }],
    person_or_team: 'ICU Team Alpha',
    destination: 'Room 302',
    expected_return_date: '2026-01-01', // intentionally overdue
    operator: 'Nurse Carter',
    operation_id: 'win_op_co_1',
  });
  assert.ok(co1.checkout_id);

  // Duplicate idempotency
  const co1Dup = await svc.processCheckout({
    items: [{ medication_id: med1.id, quantity: 25 }],
    person_or_team: 'ICU Team Alpha',
    operation_id: 'win_op_co_1',
  });
  assert.equal(co1Dup.duplicate, true, 'Duplicate checkout suppressed');

  // Verify overdue flag
  let outstanding = await svc.listOutstanding('');
  assert.equal(outstanding.length, 1);
  assert.equal(outstanding[0].outstanding, 25);
  assert.equal(outstanding[0].is_overdue, true, 'Overdue checkout flagged');

  const lineId = outstanding[0].line_id;
  await svc.processReturn({
    checkout_id: co1.checkout_id,
    checkout_line_id: lineId,
    quantity: 10,
    disposition: 'usable',
    condition: 'intact',
    reason: 'Unused intact pack',
    operator: 'Nurse Carter',
  });
  await svc.processReconciliation({
    checkout_id: co1.checkout_id,
    checkout_line_id: lineId,
    quantity: 10,
    type: 'consumption',
    reason: 'Administered',
    operator: 'Dr. Lee',
  });
  await svc.processReconciliation({
    checkout_id: co1.checkout_id,
    checkout_line_id: lineId,
    quantity: 3,
    type: 'waste',
    reason: 'Dropped on floor during prep',
    operator: 'Nurse Carter',
  });
  await svc.processReturn({
    checkout_id: co1.checkout_id,
    checkout_line_id: lineId,
    quantity: 2,
    disposition: 'usable',
    condition: 'damaged', // MUST auto-quarantine!
    reason: 'Cracked blister',
    operator: 'Nurse Carter',
  });

  // Check closed & balance conservation: 100 initial = 85 available + 2 quarantined + 10 consumed + 3 wasted
  outstanding = await svc.listOutstanding('');
  assert.equal(outstanding.length, 0, 'Checkout fully reconciled and closed');

  const dash = await svc.getDashboard({});
  assert.equal(dash.current.available, 105, '85 Amoxicillin + 20 Legacy = 105 available');
  assert.equal(dash.current.quarantined, 2, '2 auto-quarantined');
  assert.equal(dash.current.outstanding, 0);
  assert.equal(dash.period.checked_out, 25);
  assert.equal(dash.period.usable_returned, 10);
  assert.equal(dash.period.quarantined_returned, 2);
  assert.equal(dash.period.consumed, 10);
  assert.equal(dash.period.wasted_lost, 3);
  console.log('[PASS] Full checkout/return/reconcile/auto-quarantine accounting verified.');

  // 3. Audit delete protection
  await assert.rejects(
    async () => svc.deleteMedication(med1.id),
    /Cannot delete medication with existing audit transaction history/,
    'Medications with audit history cannot be deleted'
  );
  console.log('[PASS] Audit-protected deletion verified.');

  // 4. Expired medication auto-quarantine & reversal + Unlinked return
  const co2 = await svc.processCheckout({
    items: [{ medication_id: med2.id, quantity: 4 }],
    person_or_team: 'Clinic B',
    expected_return_date: '2026-01-02',
  });
  const out2 = await svc.listOutstanding('Clinic B');
  assert.equal(out2.length, 1);

  // Reverse the checkout and verify stock & outstanding restore
  const events2 = await svc.listEvents({ checkoutId: co2.checkout_id });
  await svc.processReversal({
    target_event_id: events2[0].event_id,
    reason: 'Wrong lot scanned',
    operator: 'Lead Auditor',
  });
  const out2After = await svc.listOutstanding('Clinic B');
  assert.equal(out2After.length, 0, 'Reversed checkout no longer outstanding');
  const legacyAfter = (await svc.listMedications('Expired Test')).find((m) => m.id === med2.id);
  assert.equal(legacyAfter.quantity, 20, 'Stock restored to 20 after checkout reversal');

  // Unlinked return
  await svc.processUnlinkedReturn({
    medication_id: med1.id,
    quantity: 5,
    condition: 'opened',
    reason: 'Recovered from crash cart',
    operator: 'Lead Pharmacist',
  });
  const qList = await svc.listQuarantine('');
  assert.equal(qList.reduce((acc, r) => acc + Number(r.quantity), 0), 7, '2 + 5 = 7 quarantined');
  console.log('[PASS] Checkout reversal and unlinked return verified.');

  // 5. CSV report generation & formula-injection escaping
  const balCsv = await svc.buildCsvReport('balances');
  assert.ok(balCsv.content.startsWith('\uFEFF'), 'Balances CSV includes UTF-8 BOM');
  assert.ok(balCsv.content.includes("'=SUM(A1:A5) clinical test"), 'Formula injection neutralized');
  assert.equal(esc('=cmd|test'), "'=cmd|test");

  const histCsv = await svc.buildCsvReport('history');
  assert.ok(histCsv.rowCount >= 7, 'Movement history CSV has all events');
  const csvOutPath = path.join(tmpDir, balCsv.defaultFilename);
  svc.writeCsvFile(csvOutPath, balCsv.content);
  assert.ok(fs.existsSync(csvOutPath), 'CSV written to disk');

  // 5b. Locally Developed QR Codes & Custom Barcodes (100% Offline Registry)
  const qrSaved = await svc.saveLocalCode({
    code_value: 'JMAS-TRAUMA-KIT-01',
    code_type: 'qr',
    label: 'Trauma Kit #1 — Amoxicillin 500mg',
    medication_id: med1.id,
    notes: '=HYPERLINK("bad") custom local note',
  });
  assert.ok(qrSaved.id > 0 && qrSaved.updated === false, 'Local QR code inserted');

  const barSaved = await svc.saveLocalCode({
    code_value: 'JMAS-BAR-8821',
    code_type: 'barcode',
    label: 'Field Salbutamol Inhaler',
    brand_name: 'Albuterol',
    strength: '90 mcg',
    stock_unit: 'inhalers',
    lot_number: 'LOT-FIELD-9',
    location: 'Bag 2',
  });
  assert.ok(barSaved.id > 0, 'Standalone custom barcode inserted');

  // Offline-first lookup resolves locally developed QR code without touching network
  const qrLookup = await svc.lookupBarcode('JMAS-TRAUMA-KIT-01');
  assert.equal(qrLookup.found, true, 'Local QR code must be found offline');
  assert.equal(qrLookup.source, 'local_code', 'Source must be local_code');
  assert.equal(qrLookup.drug.brand_name, 'Amoxicillin', 'Linked medication metadata inherited');
  assert.equal(qrLookup.existing.id, med1.id, 'Linked in-stock medication returned');

  // Searching medications by local QR code matches linked medication directly
  const medSearchByQr = await svc.listMedications('JMAS-TRAUMA-KIT-01');
  assert.equal(medSearchByQr.length, 1, 'Scanning local QR in stock/checkout search finds linked medication');
  assert.equal(medSearchByQr[0].id, med1.id);
  assert.equal(medSearchByQr[0].local_code_count, 1);

  // Upsert update on existing local code
  const qrUpdated = await svc.saveLocalCode({
    code_value: 'JMAS-TRAUMA-KIT-01',
    code_type: 'qr',
    label: 'Trauma Kit #1 — Updated',
    medication_id: med1.id,
    notes: '=HYPERLINK("bad") custom local note',
  });
  assert.equal(qrUpdated.updated, true, 'Duplicate code_value updates cleanly');

  // Local Codes CSV export + formula escaping
  const lcCsv = await svc.buildCsvReport('local_codes');
  assert.ok(lcCsv.content.startsWith('\uFEFF'), 'Local codes CSV has BOM');
  assert.equal(lcCsv.rowCount, 2, '2 local codes exported');
  assert.ok(lcCsv.content.includes("'=HYPERLINK("), 'Local codes CSV neutralizes formulas');
  console.log('[PASS] Locally developed QR/barcode storage, offline lookup, linked search, upsert, and CSV export verified.');

  // 6. Database persistence across close & reopen + Backup
  const backupPath = path.join(tmpDir, 'backup.db');
  const backupRes = await svc.backupDatabase(backupPath);
  assert.ok(fs.existsSync(backupRes.path) && backupRes.bytes > 4096, 'SQLite backup file valid');
  await svc.close();

  // Reopen from disk
  svc = await createMedInventoryService(dbPath);
  const reopenedDash = await svc.getDashboard({});
  assert.equal(reopenedDash.current.available, 105, 'Persisted available stock survived reopen');
  assert.equal(reopenedDash.current.quarantined, 7, 'Persisted quarantine stock survived reopen');
  const reopenedEvents = await svc.listEvents({ limit: 50 });
  assert.ok(reopenedEvents.length >= 7, 'Persisted audit ledger survived reopen');
  const reopenedCodes = await svc.listLocalCodes('');
  assert.equal(reopenedCodes.length, 2, 'Persisted local QR codes & barcodes survived reopen');
  await svc.deleteLocalCode(barSaved.id);
  assert.equal((await svc.listLocalCodes('')).length, 1, 'Deleted local code cleanly');
  await svc.close();
  console.log('[PASS] Disk persistence across reopen (including local QR/barcodes) and database backup verified.');

  // 7. NDC Parser check
  assert.equal(extractNdcDigits('300023227301'), '0002322730');
  assert.deepEqual(productNdcCandidates('0002322730'), ['0002-3227', '00023-227', '00023-2273']);
  console.log('[PASS] NDC barcode extraction and candidate generation verified.');

  // 8. Bundled offline FDA NDC database is used when there is no internet
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError('fetch failed (simulated no internet)'); };
  try {
    const offSvc = await createMedInventoryService(path.join(tmpDir, 'offline.db'));
    const info = offSvc.getAppInfo();
    assert.equal(info.offlineFda.available, true, 'Offline FDA database bundled with desktop app');
    assert.ok(info.offlineFda.productCount > 100000, 'Offline FDA database has the full NDC directory');
    assert.match(info.version, /^\d+\.\d+\.\d+$/, 'Version read from package.json');

    const byUpc = await offSvc.lookupBarcode('300023227305');
    assert.equal(byUpc.found, true, 'UPC barcode resolved offline');
    assert.equal(byUpc.source, 'fda_offline', 'Source is the offline FDA database');
    assert.equal(byUpc.drug.ndc, '0002-3227', 'Offline product NDC');
    assert.equal(byUpc.drug.package_ndc, '0002-3227-30', 'Offline exact package NDC match');
    assert.ok(byUpc.drug.brand_name, 'Offline brand name populated');

    const byProduct = await offSvc.lookupBarcode('0002-3227');
    assert.equal(byProduct.source, 'fda_offline', 'Product NDC resolved offline');

    await assert.rejects(() => offSvc.lookupBarcode('300000000000'), /offline FDA database/, 'Unknown NDC offline reports both sources');
    await offSvc.close();

    // Without a bundled database the original online-only behaviour remains
    const noFdaSvc = await createMedInventoryService(':memory:', { fdaDbPath: null });
    await assert.rejects(() => noFdaSvc.lookupBarcode('300023227305'), /fetch failed/);
    await noFdaSvc.close();
  } finally {
    globalThis.fetch = realFetch;
  }
  console.log('[PASS] Offline FDA NDC database fallback (no internet) verified.');

  fs.rmSync(tmpDir, { recursive: true, force: true });
  // The Windows app and the Android scanner are released under one number
  const source = (file) => fs.readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
  const { version } = JSON.parse(source('desktop/package.json'));
  assert.equal(source('android-scanner/app/build.gradle.kts').match(/versionName = "(.*?)"/)[1], version);
  assert.equal(JSON.parse(source('package.json')).version, version);
  console.log('[PASS] The Windows app and Android scanner have the same version.');
  console.log('=== ALL DESKTOP BACKEND TESTS PASSED ===');
}

run().catch((err) => {
  console.error('DESKTOP BACKEND TEST FAILED:', err);
  process.exit(1);
});
