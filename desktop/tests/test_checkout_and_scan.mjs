import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMedInventoryService } from '../backend/api.mjs';
import { createScanServer, isLocalAddress, listLanAddresses } from '../backend/scan-server.mjs';
import { extractNdcDigits, parseGs1, productKeys, hasValidCheckDigit } from '../core/ndc.js';

const GS = '\x1D';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'medinv-scan-test-'));
const dbPath = path.join(dir, 'medinventory.db');
let svc = await createMedInventoryService(dbPath);
let server = null;

const checkDigit = (body) => {
  for (let i = 0; i < 10; i++) if (hasValidCheckDigit(body + i)) return body + i;
};
const statusOf = async (id) => (await svc.db.getFirstAsync('SELECT status FROM checkouts WHERE checkout_id=?', [id])).status;
const qtyOf = async (id) => (await svc.db.getFirstAsync('SELECT quantity FROM medications WHERE id=?', [id])).quantity;
const checkout = (medId, quantity, extra = {}) => svc.processCheckout({
  items: [{ medication_id: medId, quantity }], person_or_team: 'Army Medic', operator: 'Session', ...extra,
});

try {
  const { id: ond } = await svc.addMedication({
    ndc: '0002-3227-30', brand_name: 'Ondansetron', generic_name: 'ondansetron', strength: '4 mg',
    quantity: 50, stock_unit: 'tablets', lot_number: 'L1', expiry_date: '2029-01-31',
  });

  // --- Dispensed at check-out ---
  const direct = await checkout(ond, 5, { will_return: false, expected_return_date: '2027-01-01', operation_id: 'op1' });
  assert.equal(direct.status, 'closed');
  assert.equal(await statusOf(direct.checkout_id), 'closed');
  assert.equal(await qtyOf(ond), 45);
  assert.equal((await svc.listOutstanding()).length, 0);
  assert.equal((await checkout(ond, 5, { will_return: false, operation_id: 'op1' })).duplicate, true);
  assert.equal(await qtyOf(ond), 45, 'double tap must not deduct twice');
  let events = await svc.listEvents({ checkoutId: direct.checkout_id });
  assert.deepEqual(events.map((e) => e.event_type), ['consumption', 'checkout']);
  assert.ok(events.every((e) => e.recorded_by === 'Session'));
  for (const id of direct.event_ids) await svc.processReversal({ target_event_id: id, reason: 'undo' });
  assert.equal(await qtyOf(ond), 50, 'undo restores stock');
  assert.equal(await statusOf(direct.checkout_id), 'closed');
  await assert.rejects(checkout(ond, 51, { will_return: false }), /Insufficient/);
  assert.equal(await qtyOf(ond), 50, 'failed dispense leaves stock alone');
  console.log('[PASS] Dispensed check-out closes immediately, is idempotent, undoable and atomic.');

  // --- One-tap close of open items ---
  for (const [type, field, event] of [['consumption', 'consumed', 'consumption'], ['waste', 'wasted_lost', 'waste_loss']]) {
    const co = await checkout(ond, 6);
    assert.equal(await statusOf(co.checkout_id), 'open');
    const [line] = await svc.listOutstanding();
    const ref = { checkout_id: line.checkout_id, checkout_line_id: line.line_id, type };
    const partial = await svc.closeOutstandingLine({ ...ref, quantity: 2 });
    assert.equal(partial.quantity, 2);
    assert.equal(await statusOf(co.checkout_id), 'partially_reconciled');
    const res = await svc.closeOutstandingLine(ref);
    assert.equal(res.quantity, 4);
    const t = await svc.getLineItemTallies(line.line_id);
    assert.equal(t[field], 6);
    assert.equal(t.outstanding, 0);
    assert.equal(await statusOf(co.checkout_id), 'closed');
    assert.equal((await svc.closeOutstandingLine(ref)).already_closed, true);
    events = await svc.listEvents({ checkoutId: co.checkout_id });
    assert.equal(events[0].event_type, event);
    assert.ok(events[0].reason, 'an audit reason is always written');
    await svc.processReversal({ target_event_id: res.event_id, reason: 'undo' });
    assert.equal((await svc.listOutstanding())[0].outstanding, 4, 'undo reopens the item');
    await svc.closeOutstandingLine(ref);
  }
  assert.equal(await qtyOf(ond), 38);
  await assert.rejects(svc.closeOutstandingLine({ checkout_id: 'x', checkout_line_id: 'x' }), /not found/);
  await assert.rejects(svc.closeOutstandingLine({ type: 'usable' }), /Invalid/);
  console.log('[PASS] One-tap Consumed and Waste/Loss close open items and update the counts.');

  // --- Persistence, then CSV ---
  const open = await checkout(ond, 3);
  await svc.close();
  svc = await createMedInventoryService(dbPath);
  assert.equal(await qtyOf(ond), 35);
  assert.equal(await statusOf(open.checkout_id), 'open');
  const line = async (type) => {
    const [head, row] = (await svc.buildCsvReport(type)).content.replace('\uFEFF', '').split('\r\n');
    return [head.split(',').slice(0, 4), row.split(',').slice(0, 4), new Set(head.split(',')).size === head.split(',').length];
  };
  const head = ['Name', 'Dose', 'Quantity', 'Expiration'];
  assert.deepEqual(await line('balances'), [head, ['Ondansetron', '4 mg', '35', '2029-01-31'], true]);
  assert.deepEqual(await line('outstanding'), [head, ['Ondansetron', '4 mg', '3', '2029-01-31'], true]);
  assert.deepEqual(await line('history'), [head, ['Ondansetron', '4 mg', '3', '2029-01-31'], true]);
  console.log('[PASS] Data survives reopening; all exports start with Name, Dose, Quantity, Expiration.');

  // --- NDC / GS1 parsing ---
  const gtin = checkDigit('0030002322730');
  assert.equal(gtin.length, 14);
  assert.equal(extractNdcDigits(gtin), '0002322730');
  assert.equal(extractNdcDigits(checkDigit('30002322730')), '0002322730');
  assert.equal(extractNdcDigits(checkDigit('030002322730')), '0002322730');
  assert.equal(extractNdcDigits('00002-3227-30'), '00002322730');
  assert.equal(extractNdcDigits(gtin.slice(0, 13) + ((Number(gtin[13]) + 1) % 10)), null, 'bad check digit');
  const want = { gtin, lot_number: 'L1', expiry_date: '2029-01-31', serial: 'S9' };
  assert.deepEqual(parseGs1(`01${gtin}1729013110L1${GS}21S9`), want);
  assert.deepEqual(parseGs1(`]d2${GS}01${gtin}21S9${GS}1729013110L1`), want);
  assert.deepEqual(parseGs1(`(01)${gtin}(17)290100(10)L1(21)S9`), want, 'day 00 = end of month');
  assert.equal(parseGs1('0002322730'), null);
  for (const v of ['0002-3227', '0002-3227-30', '00002322730', '00002-3227-30']) assert.deepEqual(productKeys(v), ['000023227'], v);
  assert.ok(productKeys('0002322730').includes('000023227'));
  assert.deepEqual(productKeys('5012345678900'), []);
  console.log('[PASS] UPC-A, EAN-13, GTIN-14, GS1 and 10/11-digit NDC formats parse.');

  // --- Matching ---
  const scan = (code) => svc.resolveScan({ code });
  for (const code of ['0002322730', '00002322730', '0002-3227-30', checkDigit('30002322730'), gtin, `01${gtin}10ZZZ`]) {
    const r = await scan(code);
    assert.equal(r.status, 'matched', code);
    assert.equal(r.matches[0].id, ond, code);
  }
  assert.equal((await svc.resolveScan({ ndc: '0002-3227-30' })).status, 'matched');
  const { id: lot2 } = await svc.addMedication({ ndc: '0002-3227', brand_name: 'Ondansetron', generic_name: 'ondansetron', quantity: 9, lot_number: 'L2', stock_unit: 'tablets' });
  assert.equal((await scan(gtin)).matches.length, 2, 'every lot of the product is offered');
  assert.deepEqual((await scan(`01${gtin}10l2`)).matches.map((m) => m.id), [lot2], 'the lot in the 2D code wins');
  await svc.saveLocalCode({ code_value: 'JMAS-KIT-1', code_type: 'qr', label: 'Kit', medication_id: lot2 });
  assert.equal((await scan('JMAS-KIT-1')).matches[0].id, lot2);
  assert.equal((await scan('50580-506-01')).status, 'not_in_inventory');
  assert.equal((await scan('HELLO')).status, 'unrecognized');
  await assert.rejects(scan(''), /needs a/);
  const before = fs.readFileSync(dbPath);

  // --- HTTP endpoint ---
  const seen = [];
  server = createScanServer({ resolveScan: (p) => svc.resolveScan(p), onScan: (r) => seen.push(r), version: 't' });
  const { port, running } = await server.start(0, '127.0.0.1');
  assert.ok(running);
  const url = `http://127.0.0.1:${port}`;
  const post = (body, headers = {}) => fetch(`${url}/api/scan`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body });
  assert.deepEqual(await (await fetch(`${url}/api/health`)).json(), { ok: true, app: 'MedInventory', version: 't' });
  const ok = await (await post(JSON.stringify({ code: `01${gtin}10L1${GS}21S9` }))).json();
  assert.equal(ok.delivered, true);
  assert.equal(ok.matches[0].name, 'Ondansetron');
  assert.equal(seen.length, 1);
  assert.equal((await post('nope')).status, 400);
  assert.equal((await post('{}')).status, 400);
  assert.equal((await post(JSON.stringify({ code: 'x'.repeat(5000) }))).status, 413);
  assert.equal((await post('{"code":"1"}', { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post('{"code":"1"}', { Origin: 'http://evil.example' })).status, 403);
  assert.equal((await fetch(`${url}/api/scan`)).status, 405);
  assert.equal((await fetch(`${url}/x`)).status, 404);
  assert.equal(seen.length, 1, 'rejected requests never reach the window');
  assert.ok(before.equals(fs.readFileSync(dbPath)), 'scanning never writes to the database');

  const clash = createScanServer({ resolveScan() {}, onScan() {} });
  const st = await clash.start(port, '127.0.0.1');
  assert.equal(st.running, false);
  assert.match(st.error, /already used/);
  await server.stop();
  assert.equal(server.status().running, false);
  for (const ip of ['192.168.137.5', '::ffff:10.0.0.2', '172.20.1.1', '127.0.0.1']) assert.ok(isLocalAddress(ip), ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '11.0.0.1', '']) assert.ok(!isLocalAddress(ip), ip);
  const v4 = (address) => [{ family: 'IPv4', internal: false, address }];
  assert.deepEqual(listLanAddresses({ 'vEthernet (WSL)': v4('172.20.0.1'), 'Wi-Fi': v4('192.168.1.9') }).map((a) => a.address), ['192.168.1.9', '172.20.0.1']);
  console.log('[PASS] Scan endpoint matches, validates, rejects browser and non-local requests, and never writes.');
  console.log('=== CHECK-OUT AND SCAN TESTS PASSED ===');
} finally {
  if (server) await server.stop();
  await svc.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
