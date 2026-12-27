// ID parsing, sign-in rules and the /api/id endpoint. People are made up; the CAC layout follows DMDC's samples.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMedInventoryService } from '../backend/api.mjs';
import { createCustody, IDLE_LIMIT_MS } from '../backend/custody.mjs';
import { createScanServer } from '../backend/scan-server.mjs';
import { createDesktopDb } from '../backend/db.mjs';
import { parseIdCard } from '../core/idcard.js';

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
console.log('[PASS] CAC, uniformed services and state ID barcodes give a name; expired and other codes are refused.');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'medinv-id-test-'));
const dbPath = path.join(dir, 'medinventory.db');
let server;
let svc;
try {
  // A database from before this version keeps its rows
  let old = await createDesktopDb(dbPath);
  await old.execAsync('DROP TABLE custody_log; ALTER TABLE checkouts DROP COLUMN received_by;');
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
  assert.equal(custody.recipient('SMITH, JANE').label, 'SMITH, JANE (typed, ID not scanned)');
  const receiver = custody.recipient('SMITH, JOHN H');
  custody.closeDialog();
  assert.equal(custody.recipient('SMITH, JOHN H').method, 'typed', 'a card is forgotten when its dialog closes');

  const { id } = await svc.addMedication({ brand_name: 'Ondansetron', quantity: 20, lot_number: 'L1' });
  const co = await svc.processCheckout({ items: [{ medication_id: id, quantity: 2 }], person_or_team: 'Army Medic', operator: await custody.requireLabel(), received_by: receiver.label });
  const [event] = await svc.listEvents({ checkoutId: co.checkout_id });
  assert.equal(event.recorded_by, 'PVT SMITH, JOHN H (ID …3413)');
  assert.equal(event.received_by, receiver.label);
  assert.match((await svc.buildCsvReport('history', {})).content, /notes,received_by\r?\n/);

  clock = IDLE_LIMIT_MS;
  await assert.rejects(custody.requireLabel(), /Sign in/, 'idle members are signed out');
  assert.deepEqual(changes, ['SMITH, JOHN H', null]);
  console.log('[PASS] Changes need a signed-in member, typed names are marked, idle members are signed out, old data is kept.');

  // Phone
  server = createScanServer({ version: 'test', resolveScan: async () => ({}), onScan: () => true, onIdentity: (p) => Boolean(custody.receiveFromPhone(p)) });
  const { port } = await server.start(0);
  const post = async (body) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/id`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, ...(await res.json()) };
  };
  const phoneCard = { card: 'CAC', name: 'SMITH, JOHN H', rank: 'PVT', id_last4: '3413', read: 'barcode' };
  assert.equal((await post(phoneCard)).delivered, false, 'refused unless a dialog is open');
  assert.equal(custody.recipient('SMITH, JOHN H').method, 'typed');
  custody.openDialog();
  assert.equal((await post({ name: '<b>' })).status, 400);
  assert.equal((await post(phoneCard)).delivered, true);
  assert.equal((await custody.signIn('SMITH, JOHN H')).method, 'phone');
  await custody.signOut();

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
