// Importing medications that were already scanned: file reading, matching, duplicates and the all-or-nothing save.
import assert from 'node:assert/strict';
import { createMedInventoryService } from '../backend/api.mjs';
import { decodeImportFile, parseDelimited, parseExpiry, readRecords } from '../backend/import.mjs';

// --- Reading files ---
assert.deepEqual(parseDelimited('\uFEFFa;b\r\n"x;1";"say ""hi"""\r\n\r\n3;4').map((r) => [r.row, ...r.cells]), [[1, 'a', 'b'], [2, 'x;1', 'say "hi"'], [4, '3', '4']]);
assert.throws(() => parseDelimited('a,b\n"open,1'), /Row 2 .*never closed/);
for (const [given, want] of [['2029-12-31', '2029-12-31'], ['12/31/2029', '2029-12-31'], ['1/5/29', '2029-01-05'], ['02/2028', '2028-02-29'], ['2028-02', '2028-02-29'], ['', ''], ['2029-02-30', null], ['31/12/2029', null], ['soon', null]]) {
  assert.equal(parseExpiry(given), want, given);
}
assert.throws(() => decodeImportFile(Buffer.from('PK\x03\x04')), /Excel workbook/);
assert.equal(decodeImportFile(Buffer.from('\uFEFFName', 'utf16le')), 'Name');
assert.equal(decodeImportFile(Buffer.from([0x4e, 0xe9])), 'Né');
assert.throws(() => readRecords('event_id,Name\n1,x'), /not stock/);
assert.throws(() => readRecords('Colour,Size\nred,big'), /No Name, NDC or Barcode column/);
assert.throws(() => readRecords(' \n'), /empty/);
assert.throws(() => readRecords('@\nANSI 636000100002DL\nDCSSAMPLE\nDACMICHAEL'), /ID card/);
console.log('[PASS] CSV, tab and Excel text files are read; wrong exports, workbooks and license scans are refused.');

// --- Offline service: the FDA directory is bundled, and no request may leave the computer in these tests ---
const requests = [];
globalThis.fetch = async (url) => { requests.push(String(url)); throw new Error('offline'); };
const svc = await createMedInventoryService(':memory:');
const other = await createMedInventoryService(':memory:');
const preview = (text, on = svc) => on.previewImport(Buffer.from(text));
const entries = [];
const apply = (plan, picks, on = svc) => on.applyImport(plan, picks, { filename: 'list.csv', log: async (_tx, detail) => entries.push(detail) });
const all = (plan) => plan.lines.map((l) => ({ index: l.index, quantity: l.quantity, stock_unit: l.med.stock_unit }));
const strattera = '0002-3227';
const upc = '300023227300'.slice(0, 11);
const check = (d) => String((10 - ([...d].reduce((s, c, i) => s + Number(c) * ((d.length - i) % 2 ? 3 : 1), 0) % 10)) % 10);
const upcOk = upc + check(upc);
const gtin = `0${'0300023227300'.slice(0, 12)}`;
const gtinOk = gtin + check(gtin);

try {
  // A plain list: each scan counts once, repeats add up
  let plan = await preview(`${upcOk}\n${upcOk}\nNOT-A-DRUG\n`);
  assert.equal(plan.hasQuantity, false);
  assert.equal(plan.lines.length, 1);
  assert.equal(plan.lines[0].quantity, 2);
  assert.equal(plan.lines[0].med.ndc, strattera);
  assert.match(plan.lines[0].med.brand_name || plan.lines[0].med.generic_name, /strattera|atomoxetine/i);
  assert.deepEqual(plan.problems.map((p) => p.row), [3]);
  assert.equal((await svc.listMedications('')).length, 0, 'a preview saves nothing');

  // 2D barcodes carry lot and expiry; one serial number is one package however often it was scanned
  const pack = (serial) => `(01)${gtinOk}(17)291231(10)LOT7(21)${serial}`;
  plan = await preview([pack('A1'), pack('A1'), pack('A2')].join('\n'));
  assert.equal(plan.repeated, 1);
  assert.deepEqual([plan.lines[0].quantity, plan.lines[0].med.lot_number, plan.lines[0].med.expiry_date, plan.lines[0].med.barcode], [2, 'LOT7', '2029-12-31', gtinOk]);

  // Rows that cannot be trusted are left out, with the reason
  plan = await preview(`Barcode,Name,Qty,Exp\n3.00023E+11,,1,\n${upc}${(Number(upcOk[11]) + 1) % 10},,1,\n,Aspirin,1.5,\n,Aspirin,,\n,Aspirin,0,\n,Aspirin,-2,\n,Aspirin,1,31/12/2029\n71015523,,1,\n,,4,`);
  assert.equal(plan.lines.length, 0);
  assert.deepEqual(plan.problems.map((p) => p.message.split(' ').slice(0, 4).join(' ')), [
    'The spreadsheet shortened this', 'A digit is wrong', 'Quantity must be a', 'Quantity must be a', 'Quantity is 0, so', 'Quantity must be a',
    'Expiration "31/12/2029" is not', 'This number is too', 'No name, NDC or',
  ]);

  // An ID scan in the list never shows its contents or leaves the computer
  const before = requests.length;
  plan = await preview(`Barcode,Name,Qty\nIDUS3xxyz1DOE JANE,,1\n1TOU3KKS0UG0CTLAAA,,1\n`);
  assert.deepEqual(plan.problems.map((p) => p.item), ['ID card', 'ID card']);
  assert.ok(!JSON.stringify(plan).includes('DOE') && !JSON.stringify(plan).includes('UG0CTL'));
  assert.equal(requests.length, before);
  console.log('[PASS] Barcode lists are matched offline; repeats, bad digits, bad dates and ID cards are handled.');

  // --- Stock export from another computer ---
  await other.addMedication({ ndc: '0002-3227-30', barcode: upcOk, brand_name: 'Strattera', strength: '10 mg', dosage_form: 'CAPSULE', quantity: 30, stock_unit: 'capsules', lot_number: 'L1', expiry_date: '2029-12-31', location: 'Cab, "A"', notes: '=SUM(A1) note' });
  await other.addMedication({ brand_name: 'Local Saline', strength: '0.9%', quantity: 12, stock_unit: 'bags' });
  await other.addMedication({ brand_name: 'Empty', quantity: 0 });
  const file = (await other.buildCsvReport('balances')).content;
  plan = await preview(file);
  assert.equal(plan.hasQuantity, true);
  assert.equal(plan.lines.length, 2);
  assert.match(plan.problems[0].message, /Quantity is 0/);
  assert.deepEqual(await apply(plan, all(plan)), { added: 2, increased: 0 });
  const fields = ({ ndc, barcode, brand_name, strength, quantity, stock_unit, lot_number, expiry_date, location, notes }) => ({ ndc, barcode, brand_name, strength, quantity, stock_unit, lot_number, expiry_date, location, notes });
  const named = async (on, n) => fields((await on.listMedications(n))[0]);
  assert.deepEqual(await named(svc, 'Strattera'), await named(other, 'Strattera'));
  assert.deepEqual(await named(svc, 'Saline'), await named(other, 'Saline'));
  assert.equal(entries.length, 2);
  assert.match(entries.join(), /Strattera 10 mg, lot L1: 30 capsules from list\.csv/);

  // The same file again is recognized, and adds to the lot only when picked
  plan = await preview(file);
  assert.ok(plan.lines.every((l) => l.inStock && l.inStock.exact));
  const line = plan.lines.find((l) => l.med.brand_name === 'Strattera');
  assert.deepEqual(await apply(plan, [{ index: line.index, quantity: 5 }]), { added: 0, increased: 1 });
  assert.equal((await named(svc, 'Strattera')).quantity, 35);
  assert.match(entries.at(-1), /quantity 30 → 35 from list\.csv/);

  // A barcode without a lot may be the stock already held, but its lot is unknown so it is never merged into it
  plan = await preview(upcOk);
  assert.deepEqual([plan.lines[0].inStock.exact, plan.lines[0].med.lot_number], [false, '']);
  // A different lot is new stock
  assert.equal((await preview(`NDC,Lot,Exp,Qty\n0002-3227-30,L2,2030-01-31,4`)).lines[0].inStock, null);
  // The same lot in another unit is refused rather than added up
  assert.match((await preview(`Name,NDC,Lot,Exp,Qty,Unit\nStrattera,0002-3227-30,L1,2029-12-31,4,bottles`)).problems[0].message, /in capsules, but the file says bottles/);

  // All or nothing
  const count = async () => (await svc.listMedications('')).reduce((n, m) => n + m.quantity, 0);
  const total = await count();
  plan = await preview('Name,Qty\nNew One,1\nNew Two,1');
  await assert.rejects(apply(plan, [{ index: 0, quantity: 1 }, { index: 1, quantity: 0 }]), /whole number of 1 or more for New Two/);
  await assert.rejects(apply(plan, []), /Tick at least one/);
  await assert.rejects(apply(plan, [{ index: 0, quantity: 1 }, { index: 0, quantity: 1 }]), /out of date/);
  let logged = 0;
  await assert.rejects(svc.applyImport(plan, all(plan), { filename: 'x', log: async () => { if (++logged === 2) throw new Error('log failed'); } }), /log failed/);
  assert.equal(await count(), total, 'nothing is added when any line fails');
  // Stock that changed behind the preview is not added to blindly
  await svc.addMedication({ brand_name: 'New One', quantity: 3 });
  await assert.rejects(apply(plan, all(plan)), /Stock of New One changed/);
  assert.equal(await count(), total + 3);

  // A saved barcode is recognized by its own code
  await svc.saveLocalCode({ code_value: 'SHELF-9', label: 'Shelf nine', brand_name: 'Ibuprofen', strength: '200 mg', stock_unit: 'tablets' });
  plan = await preview('SHELF-9,20');
  assert.deepEqual([plan.lines[0].med.brand_name, plan.lines[0].quantity, plan.lines[0].med.barcode], ['Ibuprofen', 20, 'SHELF-9']);
  // The lot saved with a label belongs to that label; the one saved with a manufacturer's barcode is only the first lot scanned
  const saved = { label: 'x', brand_name: 'Zeta', lot_number: 'OLD', expiry_date: '2028-01-31', stock_unit: 'tablets' };
  await svc.saveLocalCode({ ...saved, code_value: 'SHELF-10' });
  await svc.saveLocalCode({ ...saved, code_value: '036000291452' });
  plan = await preview('SHELF-10\n036000291452');
  assert.deepEqual(plan.lines.map((l) => [l.med.lot_number, l.med.expiry_date]), [['OLD', '2028-01-31'], ['', '']]);
  assert.match(plan.lines[0].notes[0], /come from the saved barcode/);
  plan = await preview('Barcode,Lot,Qty\nSHELF-10,NEW,1');
  assert.deepEqual([plan.lines[0].med.lot_number, plan.lines[0].med.expiry_date], ['NEW', '']);
  console.log('[PASS] A stock export moves to another computer intact; duplicates, stale previews and failures never change counts by accident.');
} finally {
  await svc.close();
  await other.close();
}
