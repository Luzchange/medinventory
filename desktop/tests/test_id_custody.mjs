// ID parsing, sign-in rules and the /api/id endpoint. People are made up; the CAC layout follows DMDC's samples.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMedInventoryService } from '../backend/api.mjs';
import { createCustody, IDLE_LIMIT_MS } from '../backend/custody.mjs';
import { createScanServer } from '../backend/scan-server.mjs';
import { createDesktopDb } from '../backend/db.mjs';
import { isIdBarcode, memberLabel, parseIdCard } from '../core/idcard.js';

const cac = ({ version = 'N', expires = 'BK00', middle = 'H' } = {}) =>
  `${version}TOU3KKS0UG0CTL${'John'.padEnd(20)}${'Smith'.padEnd(26)}AQ8UAA01${'PVT'.padEnd(6)}ME01B8SV${expires}8${middle}`;
const license = (expires) => `@\n\x1e\rANSI 636000100002DL00410278ZV03190008DLDAQT64235789\nDCSSAMPLE\nDDEN\nDACMICHAEL\nDADJOHN\nDBA${expires}\nDBB06061986\r`;

assert.deepEqual(parseIdCard(cac()), { card: 'CAC', name: 'SMITH, JOHN H', rank: 'PVT', id_last4: '3413' });
assert.equal(parseIdCard(cac({ version: '1', middle: '' })).name, 'SMITH, JOHN');
assert.throws(() => parseIdCard(cac({ expires: 'B9V7' })), /expired on 2014-11-04/);
assert.deepEqual(parseIdCard(license('06062099')), { card: 'State ID', name: 'SAMPLE, MICHAEL JOHN', rank: '', id_last4: '5789' });
assert.throws(() => parseIdCard(license('06062020')), /expired on 2020-06-06/);
assert.equal(parseIdCard(`IDUS3xxyz1${'GREATHOUSE, TUYET'.padEnd(27)}9991000961         0060150RDBR1992OCT31SMYYU2011OCT312057SEP302RET  2011NOV04INDEF    8   HRET   USA  PVT   E2  I  UNK`).name, 'GREATHOUSE, TUYET');
for (const other of ['', '300023227301', 'A'.repeat(88)]) assert.throws(() => parseIdCard(other), /not an ID barcode/);
for (const id of [cac(), cac({ expires: 'B9V7' }), license('06062099'), 'IDUS3xxyz1DOE, JANE', '1TOU3KKS0UG0CTLAAA']) assert.ok(isIdBarcode(id), id);
for (const med of ['', '300023227301', '0002-3227-30', '010030002322730117270101', '123456789012345678', 'LOCAL-SHELF-A-0001']) assert.ok(!isIdBarcode(med), med);
assert.equal(memberLabel({ name: 'DOE, JANE', method: 'phone_text' }), 'DOE, JANE (printed name, barcode not read)');
console.log('[PASS] CAC, uniformed services and state ID barcodes give a name; expired and other codes are refused.');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'medinv-id-test-'));
const dbPath = path.join(dir, 'medinventory.db');
let server;
let svc;
try {
  // A database from before this version keeps its rows
  let old = await createDesktopDb(dbPath);
  await old.execAsync('DROP TABLE custody_log; DROP TABLE id_links; ALTER TABLE checkouts DROP COLUMN received_by;');
  await old.runAsync("INSERT INTO checkouts (checkout_id, person_or_team, issued_by, status) VALUES ('CO-OLD', 'Army Medic', 'Staff', 'closed')");
  await old.close();
  svc = await createMedInventoryService(dbPath);
  assert.equal((await svc.db.getFirstAsync("SELECT * FROM checkouts WHERE checkout_id='CO-OLD'")).person_or_team, 'Army Medic');

  let clock = 0;
  const changes = [];
  const custody = createCustody({ getDb: () => svc.db, now: () => clock, onChange: (m) => changes.push(m && m.name) });
  await assert.rejects(custody.requireLabel(), /Sign in/);
  await assert.rejects(custody.signIn('  '), /Scan an ID/);

  custody.openDialog();
  custody.readCard(cac());
  const member = await custody.signIn('Smith, John H');
  custody.closeDialog();
  assert.equal(member.method, 'camera');
  assert.equal(await custody.requireLabel(), 'PVT SMITH, JOHN H (ID …3413)');

  // An edited name is not passed off as scanned
  custody.openDialog();
  custody.readCard(cac());
  assert.equal((await custody.recipient('SMITH, JANE')).label, 'SMITH, JANE (typed, ID not scanned)');
  const receiver = await custody.recipient('SMITH, JOHN H');
  custody.closeDialog();
  assert.equal((await custody.recipient('SMITH, JOHN H')).method, 'typed', 'a card is forgotten when its dialog closes');

  const { id } = await svc.addMedication({ brand_name: 'Ondansetron', quantity: 20, lot_number: 'L1' });
  const co = await svc.processCheckout({ items: [{ medication_id: id, quantity: 2 }], person_or_team: 'Army Medic', operator: await custody.requireLabel(), received_by: receiver.label });
  const [event] = await svc.listEvents({ checkoutId: co.checkout_id });
  assert.equal(event.recorded_by, 'PVT SMITH, JOHN H (ID …3413)');
  assert.equal(event.received_by, receiver.label);
  assert.match((await svc.buildCsvReport('history', {})).content, /notes,received_by\r?\n/);

  await svc.processReturn({ checkout_id: co.checkout_id, checkout_line_id: event.checkout_line_id, quantity: 1, disposition: 'usable', operator: 'x' });
  const both = await svc.listEvents({ checkoutId: co.checkout_id });
  assert.deepEqual(both.map((e) => [e.event_type === 'checkout', Boolean(e.received_by)]).sort(), [[false, false], [true, true]], 'receiver is on the check-out only');

  assert.equal(custody.describeChanges({ lot_number: 'A1', expiry_date: '2029-01-01', quantity: 5 }, { lot_number: 'B2', expiry_date: '', quantity: 5 }, { lot_number: 'lot', expiry_date: 'expires', quantity: 'quantity' }), 'lot A1 → B2; expires 2029-01-01 → none');

  // ID barcodes are refused wherever a medication barcode is accepted, and nothing goes to openFDA
  const realFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests += 1; throw new Error('offline'); };
  try {
    for (const raw of [cac(), '1TOU3KKS0UG0CTLAAA']) {
      await assert.rejects(svc.lookupBarcode(raw), /ID card/);
      await assert.rejects(svc.resolveScan({ code: raw }), /ID card/);
      await assert.rejects(svc.saveLocalCode({ code_value: raw }), /ID card/);
      await assert.rejects(svc.addMedication({ brand_name: 'X', barcode: raw, quantity: 1 }), /ID card/);
    }
    assert.equal(requests, 0);
  } finally {
    globalThis.fetch = realFetch;
  }

  // Waking the laptop after the limit must not revive the session
  clock = IDLE_LIMIT_MS;
  await custody.touch();
  assert.equal(custody.current(), null);
  await assert.rejects(custody.requireLabel(), /Sign in/, 'idle members are signed out');
  assert.deepEqual(changes, ['SMITH, JOHN H', null]);
  console.log('[PASS] Changes need a signed-in member, typed names are marked, idle members are signed out, old data is kept.');

  // Phone
  server = createScanServer({ version: 'test', resolveScan: async () => ({}), onScan: () => true, onIdentity: async (p) => {
    const person = await custody.receiveFromPhone(p);
    return { delivered: Boolean(person), linked: Boolean(person?.name) };
  } });
  const { port } = await server.start(0);
  const post = async (body) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/id`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, ...(await res.json()) };
  };
  const phoneCard = { card: 'CAC', name: 'SMITH, JOHN H', rank: 'PVT', id_last4: '3413', read: 'barcode' };
  assert.equal((await post(phoneCard)).delivered, false, 'refused unless a dialog is open');
  assert.equal((await custody.recipient('SMITH, JOHN H')).method, 'typed');
  custody.openDialog();
  assert.equal((await post({ name: '<b>' })).status, 400);
  assert.equal((await post(phoneCard)).delivered, true);
  assert.equal((await custody.signIn('SMITH, JOHN H')).method, 'phone');
  await custody.signOut();

  // A tapped CAC gives no name, so it is linked once and then signs in by itself
  const tapOf = (key, id_last4) => ({ card: 'CAC', read: 'nfc', card_key: key.repeat(64), id_last4 });
  const links = () => svc.db.getAllAsync('SELECT name, id_last4, verified FROM id_links ORDER BY card_key');
  const session = async (fn) => { custody.openDialog(); try { return await fn(); } finally { custody.closeDialog(); } };
  custody.closeDialog();
  assert.equal((await post(tapOf('a', '3413'))).delivered, false, 'a tap is refused unless a dialog is open');
  await session(async () => {
    assert.equal((await post({ read: 'nfc', card_key: 'x' })).status, 400);
    const first = await post(tapOf('a', '3413'));
    assert.deepEqual([first.delivered, first.linked], [true, false]);
    await assert.rejects(custody.signIn(''), /Scan an ID/, 'an unlinked tap signs nobody in');
    assert.match(custody.readCard(license('06062099')).tap_note, /different card/);
    await custody.recipient('SAMPLE, MICHAEL JOHN');
    assert.deepEqual(await links(), [], 'another card\'s name is not linked');
    assert.match(custody.readCard(cac()).tap_note, /Confirm the name to link/);
    await custody.signIn('SMITH, JOHN H');
  });
  assert.deepEqual({ ...(await links())[0] }, { name: 'SMITH, JOHN H', id_last4: '3413', verified: 1 });
  await session(async () => {
    assert.equal((await post(tapOf('a', '3413'))).linked, true);
    const who = await custody.recipient('SMITH, JOHN H');
    assert.equal(who.method, 'phone_nfc');
    assert.equal(who.label, 'PVT SMITH, JOHN H (ID …3413)');
    assert.equal((await custody.recipient('ROE, SAM')).method, 'typed');
    assert.equal((await links())[0].name, 'SMITH, JOHN H', 'typing over a checked link does not change it');
  });
  await session(async () => { await post(tapOf('b', '1111')); await custody.recipient('ROE, SAMM'); });
  await session(async () => {
    await post(tapOf('b', '1111'));
    assert.equal((await custody.recipient('ROE, SAMM')).label, 'ROE, SAMM (tapped ID …1111, name not checked against it)');
    await custody.recipient('ROE, SAM');
    assert.equal((await links())[1].name, 'ROE, SAM', 'a typed link can be corrected');
  });
  await session(async () => { await post(tapOf('b', '1111')); custody.receiveFromChip({ card: 'CAC', name: 'ROE, SAM T', rank: '', id_last4: '1111' }); await custody.recipient('ROE, SAM T'); });
  assert.deepEqual((await links()).map((l) => [l.name, l.verified]), [['SMITH, JOHN H', 1], ['ROE, SAM T', 1]]);
  assert.equal((await custody.list('id_linked')).length, 4);
  await custody.signOut();
  await svc.db.runAsync("DELETE FROM custody_log WHERE action = 'id_linked' OR id > 4");
  console.log('[PASS] A CAC tapped on the phone is linked once, only to a matching card, and typed links stay marked.');

  assert.deepEqual((await custody.list()).map((l) => l.action), ['sign_out', 'sign_in', 'auto_sign_out', 'sign_in']);
  assert.match((await svc.buildCsvReport('custody', {})).content, /SMITH, JOHN H/);
  await svc.close();
  svc = null;
  const saved = fs.readFileSync(dbPath).toString('latin1');
  for (const secret of ['TOU3KK', '999231124', '1023423413', 'AQ8U']) assert.ok(!saved.includes(secret), `${secret} must not be stored`);
  console.log('[PASS] The phone can send an ID only when asked; no barcode, SSN, birth date or full ID number is stored.');
} finally {
  if (server) await server.stop();
  if (svc) await svc.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
