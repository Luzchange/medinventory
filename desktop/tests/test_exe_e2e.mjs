import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForCdpTarget(port, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json`);
      if (res.ok) {
        const targets = await res.json();
        const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) return page;
      }
    } catch (e) {
      lastErr = e;
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for CDP target on port ${port}: ${lastErr || 'no page target'}`);
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.exceptions = [];
    this.consoleErrors = [];
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });

    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const det = msg.params.exceptionDetails;
        this.exceptions.push(det.text || (det.exception && det.exception.description) || 'Unknown JS exception');
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        this.consoleErrors.push(msg.params.args.map((a) => a.value || a.description || '').join(' '));
      }
    });

    await this.send('Runtime.enable');
    await this.send('Page.enable');
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression: `(async () => { ${expression} })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const desc =
        (res.exceptionDetails.exception && res.exceptionDetails.exception.description) ||
        res.exceptionDetails.text;
      throw new Error(`Renderer eval failed: ${desc}`);
    }
    return res.result ? res.result.value : undefined;
  }

  async waitFor(selector, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = await this.eval(`return Boolean(document.querySelector(${JSON.stringify(selector)}));`);
      if (found) return;
      await sleep(100);
    }
    throw new Error(`Timed out waiting for selector: ${selector}`);
  }

  async click(selector) {
    await this.waitFor(selector);
    await this.eval(`
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
      el.click();
    `);
    await sleep(180);
  }

  async fill(selector, value) {
    await this.waitFor(selector);
    await this.eval(`
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw new Error('Input not found: ' + ${JSON.stringify(selector)});
      el.focus();
      el.value = ${JSON.stringify(String(value))};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    `);
    await sleep(100);
  }

  async text(selector) {
    await this.waitFor(selector);
    return this.eval(`return document.querySelector(${JSON.stringify(selector)}).textContent.trim();`);
  }

  async screenshot(outPath) {
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, Buffer.from(res.data, 'base64'));
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

async function launchExe(exePath, dbPath, userDataDir, extraArgs = []) {
  const port = await getFreePort();
  const scanPort = await getFreePort();
  // To test the unpackaged app: MEDINV_E2E_ARGS=". --no-sandbox" with the Electron binary as the EXE
  const appArgs = (process.env.MEDINV_E2E_ARGS || '').split(' ').filter(Boolean);
  const child = spawn(
    exePath,
    [...appArgs, `--scan-port=${scanPort}`, `--db-path=${dbPath}`, `--user-data-dir=${userDataDir}`, `--remote-debugging-port=${port}`, ...extraArgs],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });

  const target = await waitForCdpTarget(port);
  const cdp = new CdpClient(target.webSocketDebuggerUrl);
  await cdp.connect();

  // Wait for renderer boot (metric-available rendered)
  await cdp.waitFor('#metric-available', 15000);
  return { child, cdp, scanUrl: `http://127.0.0.1:${scanPort}`, getStderr: () => stderr };
}

async function stopExe(child, cdp) {
  const exit = child.exitCode !== null ? Promise.resolve(true) : new Promise((resolve) => child.once('exit', () => resolve(true)));
  if (cdp) {
    // The window may be gone before it answers, so never wait on the reply alone
    await Promise.race([cdp.eval('window.close();').catch(() => {}), exit, sleep(2000)]);
    cdp.close();
  }
  if (!(await Promise.race([exit, sleep(4000).then(() => false)]))) {
    try { child.kill(); } catch {}
    await sleep(500);
  }
}

// Dispensed check-out, one-tap closing, undo, and scans posted the way the Android app posts them
async function verifyDispenseAndScan({ cdp, scanUrl }, screenshotDir) {
  const shot = async (name) => { if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, `${name}.png`)); };
  const scan = async (code) => {
    const res = await fetch(`${scanUrl}/api/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, source: 'camera' }),
    });
    await sleep(500);
    return res.json();
  };
  const value = (sel) => cdp.eval(`return document.querySelector(${JSON.stringify(sel)}).value;`);
  const activeId = () => cdp.eval('return document.activeElement && document.activeElement.id;');
  const available = async () => (await cdp.eval(`return await window.medInventory.meds.list('Amoxicillin');`))[0].quantity;
  const outstanding = () => cdp.eval(`return await window.medInventory.ledger.outstanding('');`);

  // Scan from the Hub opens Check Out with the medication selected and the quantity focused
  assert.equal((await scan('0002322730')).status, 'matched');
  await cdp.waitFor('#co-selected-banner:not(.hidden)');
  assert.ok((await cdp.text('#co-selected-banner')).includes('Amoxicillin'));
  assert.equal(await activeId(), 'co-qty');
  assert.equal(await value('#co-search'), '0002-3227-30');

  // Dispense 5: one tap, no confirmation, nothing outstanding
  await cdp.fill('#co-qty', '5');
  await cdp.fill('#co-person', 'AF Provider');
  await cdp.click('#co-mode-dispense');
  await shot('exe-06-checkout-dispense');
  await scan('0002322730'); // same item again must not lose what was typed
  assert.equal(await value('#co-qty'), '5');
  assert.equal(await value('#co-person'), 'AF Provider');
  await cdp.click('#co-submit-btn');
  await sleep(400);
  assert.equal(await available(), 83);
  assert.equal((await outstanding()).length, 0, 'Dispensed medication is never outstanding');
  await cdp.click('.toast-action');
  await sleep(500);
  assert.equal(await available(), 88, 'Undo restores the stock');

  // Two open check-outs, cleared from the list
  const checkOutReturnable = async (qty) => {
    await cdp.click('#nav-checkout');
    await scan('0002322730');
    await cdp.click('#co-mode-return');
    await cdp.fill('#co-qty', String(qty));
    await cdp.fill('#co-person', 'Army Medic');
    await cdp.click('#co-submit-btn');
    await cdp.waitFor('#out-list [data-close-line]');
  };
  await checkOutReturnable(4);
  await checkOutReturnable(3);
  await shot('exe-07-outstanding');
  await cdp.click('[data-close-type="consumption"]');
  await sleep(400);
  assert.equal((await outstanding()).length, 1);
  await cdp.click('[data-close-type="waste"]');
  await sleep(400);
  assert.equal((await outstanding()).length, 0);
  assert.equal(await available(), 81);

  // Reconcile form: return-only fields disappear, then one tap closes it
  await checkOutReturnable(2);
  await cdp.click('[data-reconcile-id]');
  await cdp.waitFor('#ret-loc');
  await cdp.click('#disp-waste');
  assert.equal(await cdp.eval(`return Boolean(document.querySelector('#ret-loc, #cond-intact, #ret-operator'));`), false);
  await cdp.click('#disp-consumed');
  await shot('exe-08-reconcile-consumed');
  await cdp.click('#ret-close-btn');
  await sleep(400);
  assert.equal((await outstanding()).length, 0);
  console.log('[PASS] Dispensed check-out, Undo, one-tap Consumed / Waste and short Reconcile form verified.');

  // Scans on the other screens
  await cdp.click('#nav-inv');
  await scan('0002322730');
  assert.equal(await value('#inv-search'), '0002-3227-30');
  assert.equal(await activeId(), 'inv-search');
  await cdp.click('#nav-checkout');
  assert.equal((await scan('9999888877')).status, 'not_in_inventory');
  assert.equal(await value('#co-search'), '9999888877');
  assert.equal(await cdp.eval(`return document.getElementById('co-selected-banner').classList.contains('hidden');`), true);
  await cdp.click('#btn-phone-scanner');
  await cdp.waitFor('#scanner-close');
  assert.ok((await cdp.text('#scanner-last')).includes('9999888877'));
  await shot('exe-09-scanner-panel');
  await scan('0002322730');
  assert.equal(await value('#co-search'), '9999888877', 'A scan never changes the screen behind an open window');
  await cdp.click('#scanner-close');
  await cdp.fill('#co-search', '');

  for (const [label, width, height] of [['fzm1-landscape', 853, 533], ['fzm1-portrait', 533, 853], ['narrow', 380, 640]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1.5, mobile: false });
    if (label === 'fzm1-landscape') await checkOutReturnable(1);
    for (const tab of ['checkout', 'outstanding', 'return']) {
      if (tab === 'return') await cdp.click('[data-reconcile-id]');
      else await cdp.click(`#nav-${tab}`);
      await sleep(250);
      const overflow = await cdp.eval('return document.documentElement.scrollWidth - window.innerWidth;');
      assert.ok(overflow <= 2, `${label} ${tab} overflows by ${overflow}`);
      await shot(`${label}-${tab}`);
    }
  }
  await cdp.send('Emulation.clearDeviceMetricsOverride');
  assert.equal(cdp.exceptions.length, 0, cdp.exceptions.join('; '));
  assert.equal(cdp.consoleErrors.length, 0, cdp.consoleErrors.join('; '));
  console.log('[PASS] Phone scans fill Check Out and Stock; new screens fit FZ-M1 sizes.');
}

// Signed out after a restart; a phone sends an ID, then a receiver's ID, then the ledger shows both
async function verifyPhoneId({ cdp, scanUrl }, screenshotDir) {
  const shot = async (name) => { if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, `${name}.png`)); };
  const sendId = async (body) => {
    const res = await fetch(`${scanUrl}/api/id`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    await sleep(300);
    return (await res.json()).delivered;
  };
  await cdp.waitFor('#id-name');
  await sleep(700);
  assert.equal((await cdp.eval(`return (await window.medInventory.member.log(''))[0].action;`)), 'app_closed', 'closing the app logs the sign-out');
  const blocked = await fetch(`${scanUrl}/api/scan`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: '1TOU3KKS0UG0CTLAAA' }) });
  assert.equal(blocked.ok, false, 'an ID sent as a medication scan is refused');
  if (!process.env.MEDINV_E2E_CAMERA) await shot('id-signin');
  assert.equal(await cdp.text('#btn-member'), 'Sign In');
  const nurse = { card: 'CAC', name: 'DOE, JANE A', rank: 'CPT', id_last4: '7788', read: 'barcode' };
  assert.equal(await sendId(nurse), true);
  assert.equal(await cdp.eval(`return document.getElementById('id-name').value;`), nurse.name);
  await shot('id-phone');
  await cdp.click('#id-confirm');
  assert.equal(await cdp.text('#btn-member'), 'CPT DOE, JANE A');
  assert.equal(await sendId(nurse), false, 'no dialog open');

  await cdp.click('#nav-checkout');
  await cdp.click('#co-receiver-scan');
  // First tap of a CAC: linked by its barcode. Second tap: enough by itself.
  const tap = { card: 'CAC', read: 'nfc', card_key: 'c'.repeat(64), id_last4: '1122' };
  const tapText = () => cdp.text('#id-tap');
  assert.equal(await sendId(tap), true);
  assert.match(await tapText(), /ending 1122 is not linked to a name yet/);
  assert.equal(await cdp.eval(`return document.getElementById('id-name').value;`), '');
  await shot('id-tap-first');
  assert.equal(await sendId({ ...nurse, name: 'ROE, SAM', rank: 'SGT', id_last4: '1122' }), true);
  assert.match(await tapText(), /Confirm the name to link/);
  await shot('id-tap-link');
  await cdp.click('#id-confirm');
  await cdp.click('#co-receiver-scan');
  assert.equal(await sendId(tap), true);
  assert.equal(await cdp.eval(`return document.getElementById('id-name').value;`), 'ROE, SAM');
  assert.match(await cdp.text('#id-status'), /CAC tapped on the phone/);
  await shot('id-tap-again');
  await cdp.click('#id-confirm');
  assert.equal(await cdp.text('#co-receiver'), 'SGT ROE, SAM (ID …1122)');
  await cdp.eval(`[...document.querySelectorAll('#co-med-list .select-card')].find((c) => c.textContent.includes('Amoxicillin')).click();`);
  await cdp.fill('#co-qty', '1');
  await cdp.fill('#co-person', 'Army Medic');
  await shot('id-checkout');
  await cdp.click('#co-submit-btn');
  await sleep(300);
  await cdp.click('#nav-history');
  await sleep(300);
  const ledger = await cdp.text('#hist-list');
  assert.ok(ledger.includes('By: CPT DOE, JANE A (ID …7788)') && ledger.includes('Received by: SGT ROE, SAM (ID …1122)'), 'both names in the ledger');
  await shot('id-ledger');
  await cdp.click('[data-hist-type="custody"]');
  await sleep(300);
  assert.match(await cdp.text('#hist-list'), /Signed in: CPT DOE, JANE A[\s\S]*Stock added: .*SMITH, JOHN H/);
  await shot('id-log');
  await cdp.click('[data-hist-type=""]');
  await sleep(200);
  await cdp.click('.toast-action'); // Undo, so the next checks see the same stock
  await sleep(400);
  await cdp.click('#nav-dash');
  console.log('[PASS] Phone ID signs a member in, names the receiver, and both appear in the ledger and log.');
}

// The signed-in member's card stays in the reader; another member's card is then inserted as the receiver, then signs in
async function verifyCardReader({ cdp }, screenshotDir) {
  const shot = async (name) => { if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, `${name}.png`)); };
  const insert = (inserted, name, id_last4) => fs.writeFileSync(process.env.MEDINV_TEST_READER_STATE,
    JSON.stringify({ readers: [{ reader: 'Test', present: Boolean(name), inserted }], person: { card: 'CAC', name, rank: '', id_last4 } }));
  const until = async (js, what) => { for (let i = 0; i < 50; i += 1) { if (await cdp.eval(`return ${js};`)) return; await sleep(200); } throw new Error(`Card reader: ${what}`); };
  const reader = `document.getElementById('id-reader').textContent`;
  await cdp.eval(`await window.medInventory.member.signIn('DOE, JANE');`);
  insert(1, 'DOE, JANE', '7788');
  await cdp.click('#nav-checkout');
  await cdp.click('#co-receiver-scan');
  await until(`/already in the reader is not used/.test(${reader})`, 'the card left in the reader is explained');
  assert.equal(await cdp.eval(`return document.getElementById('id-name').value;`), '');
  insert(2);
  await until(`/Insert a CAC/.test(${reader})`, 'asks for a card');
  await shot('reader-waiting');
  insert(3, 'ROE, SAM', '1122');
  await until(`document.getElementById('id-name').value === 'ROE, SAM'`, 'the inserted card is read');
  await cdp.click('#id-confirm');
  assert.equal(await cdp.text('#co-receiver'), 'ROE, SAM (ID …1122)');
  await cdp.eval('await window.medInventory.member.signOut();');
  await cdp.click('#btn-member');
  await until(`document.getElementById('id-name').value === 'ROE, SAM'`, 'a card already in the reader signs in');
  await shot('reader-read');
  await cdp.click('#id-confirm');
  assert.equal((await cdp.eval('return await window.medInventory.member.current();')).method, 'chip');
  await cdp.eval('await window.medInventory.member.signOut();');
  insert(4);
  await cdp.click('#nav-dash');
  console.log('[PASS] A card reader signs a member in and names the receiver; a card left in the reader is not mistaken for the receiver.');
}

// Import a list of already-scanned medications through the real button and preview
async function verifyImport({ cdp }, importFile, screenshotDir) {
  const shot = async (name) => { if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, `${name}.png`)); };
  const total = async (name) => (await cdp.eval(`return await window.medInventory.meds.list(${JSON.stringify(name)});`)).reduce((n, m) => n + m.quantity, 0);
  const open = async (text) => {
    fs.writeFileSync(importFile, text);
    await cdp.click('#inv-import-btn');
    await cdp.waitFor('#import-cancel');
  };
  const ticks = () => cdp.eval(`return [...document.querySelectorAll('[data-pick]')].map((b) => b.checked);`);
  const file = 'Name,Dose,Quantity,Unit,Lot,Expiration,Location\nImport Alpha <b>x</b>,5 mg,10,tablets,IA1,2030-01-31,Cab 1\nImport Beta,1 g,4,vials,IB1,2020-01-31,\nImport Gamma,,1.5,,,,\n';

  await cdp.click('#nav-inv');
  await open(file);
  assert.deepEqual(await ticks(), [true, true], 'new medications are ticked');
  assert.equal(await cdp.eval(`return document.querySelectorAll('.import-table b').length;`), 0, 'file text is never treated as HTML');
  assert.match(await cdp.text('#import-summary'), /3 rows read: 2 medications found, 1 row left out/);
  assert.match(await cdp.eval(`return document.getElementById('import-problems').textContent;`), /Row 4.*Quantity must be/s);
  await shot('import-preview');
  await cdp.click('#import-cancel');
  assert.equal(await total('Import'), 0, 'cancel saves nothing');

  await open(file);
  await cdp.fill('[data-import-line="0"] [data-qty]', '0');
  await cdp.click('#import-confirm');
  await sleep(300);
  assert.equal(await total('Import'), 0, 'a bad quantity saves nothing');
  await cdp.fill('[data-import-line="0"] [data-qty]', '12');
  // A double click must not add the stock twice
  await cdp.eval(`const b = document.getElementById('import-confirm'); b.click(); b.click();`);
  await sleep(700);
  assert.equal(await total('Import Alpha'), 12);
  assert.equal(await total('Import Beta'), 4);

  // The same file again starts unticked, and adds only what is ticked
  await open(file);
  assert.deepEqual(await ticks(), [false, false], 'lines already in stock are not ticked');
  await shot('import-again');
  await cdp.click('[data-import-line="1"] [data-pick]');
  assert.equal(await cdp.text('#import-confirm'), 'Import 1 Medication');
  await cdp.click('#import-confirm');
  await sleep(500);
  assert.equal(await total('Import Alpha'), 12);
  assert.equal(await total('Import Beta'), 8);

  // A plain list of scans, on a tablet and in a narrow window
  await open('300023227301\n300023227301\nIDUS3xxyz1DOE JANE\n');
  assert.match(await cdp.text('#import-count-warning'), /no quantities/);
  assert.ok(!(await cdp.text('.import-table')).includes('Lot: LOT-E2E-01'), 'a barcode without a lot is not given one');
  assert.ok(!(await cdp.eval(`return document.getElementById('modal-dialog').textContent;`)).includes('DOE'));
  for (const [label, width, height] of [['tablet', 853, 533], ['narrow', 380, 640]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1.5, mobile: false });
    await sleep(250);
    const over = await cdp.eval(`
      const body = document.getElementById('modal-body');
      const button = document.getElementById('import-confirm').getBoundingClientRect();
      return Math.max(body.scrollWidth - body.clientWidth, button.right - window.innerWidth, button.bottom - window.innerHeight);`);
    assert.ok(over <= 1, `import preview must fit ${label} (${over})`);
    await shot(`import-${label}`);
  }
  await cdp.send('Emulation.clearDeviceMetricsOverride');
  await cdp.click('#import-cancel');

  const log = await cdp.eval(`return await window.medInventory.member.log('');`);
  assert.equal(log.filter((e) => e.action === 'stock_imported').length, 3);
  assert.equal(cdp.exceptions.length, 0, cdp.exceptions.join('; '));
  assert.equal(cdp.consoleErrors.length, 0, cdp.consoleErrors.join('; '));
  console.log('[PASS] Scanned lists import after a preview; cancel, bad quantities, double clicks and repeats never change stock by accident.');
}

// Count stock by phone scan and by hand, then export and email the report
async function verifyCount({ cdp, scanUrl }, reportDir, screenshotDir) {
  const shot = async (name) => { if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, `${name}.png`)); };
  const meds = () => cdp.eval(`return await window.medInventory.meds.list('');`);
  const inStock = (await meds()).filter((m) => m.quantity > 0);
  const amox = inStock.find((m) => m.brand_name === 'Amoxicillin');
  const beta = inStock.find((m) => m.brand_name === 'Import Beta');
  const row = (m) => `[data-count-med="${m.id}"]`;

  await cdp.click('#nav-inv');
  await cdp.click('#inv-tab-count');
  await cdp.click('#count-start');
  await cdp.waitFor('#count-finish');
  await fetch(`${scanUrl}/api/scan`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: '300023227301', source: 'camera' }) });
  await sleep(700);
  assert.equal(await cdp.eval(`return document.activeElement.closest('[data-count-med]')?.dataset.countMed;`), String(amox.id), 'a phone scan goes to the count box');

  await cdp.fill(`${row(amox)} [data-counted]`, amox.quantity);
  await cdp.eval(`const b = document.querySelector('${row(amox)} [data-count-save]'); b.click(); b.click();`);
  await sleep(600);
  assert.match(await cdp.text(row(amox)), /Matches.*DOE, JANE/s);
  await cdp.fill(`${row(beta)} [data-counted]`, beta.quantity - 1);
  await cdp.click(`${row(beta)} [data-count-save]`);
  await cdp.waitFor('#count-keep');
  await shot('count-difference');
  await cdp.click('#count-keep');
  await sleep(500);
  assert.equal((await meds()).find((m) => m.id === beta.id).quantity, beta.quantity, 'keeping the record leaves stock alone');
  await cdp.click(`${row(beta)} [data-recount]`);
  await cdp.fill(`${row(beta)} [data-counted]`, beta.quantity - 1);
  await cdp.click(`${row(beta)} [data-count-save]`);
  await cdp.click('#count-correct');
  await sleep(500);
  assert.equal((await meds()).find((m) => m.id === beta.id).quantity, beta.quantity - 1);
  assert.match(await cdp.text('#count-progress'), new RegExp(`2 counted, ${inStock.length - 2} left, 1 difference`));

  const layouts = async (label, selector) => {
    for (const [size, width, height] of [['tablet', 853, 533], ['narrow', 380, 640]]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1.5, mobile: false });
      await sleep(250);
      const over = await cdp.eval(`return Math.max(document.documentElement.scrollWidth - window.innerWidth, ...[...document.querySelectorAll('${selector}')].map((e) => e.getBoundingClientRect().right - window.innerWidth));`);
      assert.ok(over <= 1, `${label} must fit ${size} (${over})`);
      await shot(`${label}-${size}`);
    }
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    await sleep(150);
  };
  await shot('count-open');
  await layouts('count', '.count-table button, .count-table input, #count-finish');
  await cdp.click('#count-finish');
  await cdp.click('#count-finish-confirm');
  await cdp.waitFor('[data-count-email]');
  await shot('count-finished');

  await cdp.click('[data-count-email]');
  await cdp.waitFor('#email-open');
  const filename = await cdp.text('#email-file');
  const csv = fs.readFileSync(path.join(reportDir, filename), 'utf8');
  assert.match(csv, /Amoxicillin.*Matches.*DOE, JANE/);
  assert.match(csv, /Not counted/);
  const draft = (options) => cdp.eval(`return await window.medInventory.email.openDraft(${JSON.stringify(options)}).then((r) => r.url, (e) => e.message);`);
  assert.match(await draft({ to: 'not-an-address' }), /not a complete email address/);
  assert.equal(new URL(await draft({})).searchParams.get('to'), null, 'the address is optional');
  const link = new URL(await draft({ to: 'one@example.com; two@example.mil', remember: true }));
  assert.equal(link.searchParams.get('to'), 'one@example.com,two@example.mil');
  assert.equal(link.origin + link.pathname, 'https://mail.google.com/mail/');
  assert.ok(link.searchParams.get('body').includes(filename));
  assert.ok(!/DOE|Amoxicillin/.test(decodeURIComponent(link.href)), 'no names or medications in the link');
  await shot('email');
  await layouts('email', '#email-open, #email-show, #email-done');
  await cdp.click('#email-done');
  assert.match(await cdp.eval(`return await window.medInventory.email.prepare('custody').then(() => '', (e) => e.message);`), /Only the stock/);

  await cdp.click('#inv-tab-onhand');
  await shot('stock-buttons');
  await layouts('stock', '.page-header button');
  await cdp.click('#inv-email-btn');
  await cdp.waitFor('#email-file');
  assert.match(await cdp.text('#email-file'), /^inventory-balances-/);
  assert.equal(await cdp.eval(`return document.getElementById('email-to').value;`), 'one@example.com,two@example.mil', 'the address is remembered');
  await cdp.eval(`document.getElementById('email-remember').click(); document.getElementById('email-open').click();`);
  await sleep(500);
  assert.equal((await cdp.eval(`return await window.medInventory.email.prepare('balances');`)).savedTo, '', 'clearing Remember forgets it');
  await cdp.click('#email-done');

  await cdp.eval('await window.medInventory.member.signOut();');
  for (const call of ['counts.start()', "email.prepare('balances')"]) {
    assert.match(await cdp.eval(`return await window.medInventory.${call}.then(() => '', (e) => e.message);`), /Sign in/);
  }
  assert.equal(cdp.exceptions.length, 0, cdp.exceptions.join('; '));
  assert.equal(cdp.consoleErrors.length, 0, cdp.consoleErrors.join('; '));
  console.log('[PASS] Inventory count names the counter, keeps or corrects differences, and its report opens in a Gmail draft.');
}

// Runs after sign-out, so it signs in by name first
async function verifyFeedback({ cdp }, screenshotDir) {
  const shot = async (name) => { if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, `${name}.png`)); };
  assert.match(await cdp.eval(`return await window.medInventory.feedback.add({ kind: 'idea', area: 'Stock', details: 'x' }).then(() => '', (e) => e.message);`), /Sign in/);
  await cdp.eval(`await window.medInventory.member.signIn('DOE, JANE');`);
  await cdp.click('#nav-feedback');
  await cdp.waitFor('#fb-form');
  assert.equal(await cdp.eval(`return document.getElementById('fb-email').disabled;`), true, 'nothing to send yet');
  await cdp.fill('#fb-details', 'Warn me when <b>stock</b> is low');
  await cdp.click('#nav-dash');
  await cdp.click('#nav-feedback');
  await cdp.waitFor('#fb-form');
  assert.equal(await cdp.eval(`return document.getElementById('fb-details').value;`), 'Warn me when <b>stock</b> is low', 'unsaved text survives a tab change');
  await cdp.click('#fb-save');
  await cdp.waitFor('.feedback-item');
  assert.equal(await cdp.text('.feedback-text'), 'Warn me when <b>stock</b> is low');
  await cdp.eval(`await window.medInventory.feedback.add({ kind: 'problem', area: 'Scan', details: 'The camera is slow to start in a dark room. ' + 'Long text wraps. '.repeat(12) });`);
  await cdp.eval(`await window.medInventory.feedback.add({ kind: 'recommend', area: 'Stock', details: 'Show a chart of what was used each month.' });`);
  await cdp.click('#nav-dash');
  await cdp.click('#nav-feedback');
  await cdp.waitFor('.feedback-item + .feedback-item + .feedback-item');
  await shot('feedback');
  for (const [size, width, height] of [['tablet', 853, 533], ['narrow', 380, 640]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1.5, mobile: false });
    await sleep(250);
    const over = await cdp.eval(`return Math.max(...[...document.querySelectorAll('.main-content button, .main-content textarea, .nav-item')].map((e) => e.getBoundingClientRect().right - window.innerWidth));`);
    assert.ok(over <= 1, `Feedback must fit ${size} (${over})`);
    const cut = await cdp.eval(`return [...document.querySelectorAll('.nav-text')].filter((e) => e.scrollWidth > e.clientWidth).map((e) => e.textContent).join();`);
    assert.equal(cut, '', `tab labels are not cut off on ${size}`);
    await shot(`feedback-${size}`);
  }
  await cdp.send('Emulation.clearDeviceMetricsOverride');

  await cdp.click('#fb-email');
  await cdp.waitFor('#email-file');
  const csv = fs.readFileSync(path.join(process.env.MEDINVENTORY_REPORT_DIR, await cdp.text('#email-file')), 'utf8');
  assert.match(csv, /Wish List,General[\s\S]*/);
  await cdp.fill('#email-to', 'developer@example.com');
  await shot('feedback-email');
  await cdp.click('#email-open');
  await sleep(500);
  await cdp.click('#email-done');
  const saved = (type) => cdp.eval(`return (await window.medInventory.email.prepare('${type}')).savedTo;`);
  assert.equal(await saved('feedback'), 'developer@example.com');
  assert.equal(await saved('balances'), '', 'the developer address is not used for stock reports');

  await cdp.click('[data-fb-delete]');
  await cdp.click('#fb-delete-confirm');
  await sleep(400);
  assert.equal(await cdp.eval(`return document.querySelectorAll('.feedback-item').length;`), 2);
  await cdp.eval('await window.medInventory.member.signOut();');
  assert.equal(cdp.exceptions.length, 0, cdp.exceptions.join('; '));
  console.log('[PASS] Feedback is saved with a name, survives tab changes, fits tablets, and is emailed to its own address.');
}

// Feeds drawn pictures to the scanner in place of a webcam: a slightly blurred UPC, a black picture, and a blocked camera
async function verifyCameraScan({ cdp }, screenshotDir) {
  await cdp.click('#nav-scan');
  await cdp.waitFor('#webcam-toggle-btn');
  await cdp.eval(`
    const L = ['0001101','0011001','0010011','0111101','0100011','0110001','0101111','0111011','0110111','0001011'];
    const half = (d, flip) => [...d].map((c) => flip ? [...L[c]].map((b) => 1 - b).join('') : L[c]).join('');
    const code = '300023227300';
    const bits = '101' + half(code.slice(0, 6)) + '01010' + half(code.slice(6), true) + '101';
    const canvas = document.createElement('canvas'); canvas.width = 1920; canvas.height = 1080;
    const ctx = canvas.getContext('2d');
    const label = document.createElement('canvas'); label.width = 600; label.height = 280; // drawn sharp, then blurred as one picture
    const lc = label.getContext('2d'); lc.fillStyle = '#fff'; lc.fillRect(0, 0, 600, 280); lc.fillStyle = '#000';
    [...bits].forEach((b, i) => { if (b === '1') lc.fillRect(62 + i * 5, 30, 5, 220); });
    window.testCamera = { picture: 'upc', asked: null, real: navigator.mediaDevices.getUserMedia };
    const list = [{ kind: 'videoinput', deviceId: 'ir', label: 'Integrated IR Camera' }, { kind: 'videoinput', deviceId: 'rgb', label: 'Integrated Camera' }];
    navigator.mediaDevices.enumerateDevices = async () => list;
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      window.testCamera.asked = constraints.video;
      if (window.testCamera.picture === 'blocked') throw new DOMException('x', 'NotAllowedError');
      if (window.testCamera.picture === 'none') return document.createElement('canvas').captureStream(0);
      const timer = setInterval(() => {
        ctx.filter = 'none'; ctx.fillStyle = window.testCamera.picture === 'black' ? '#000' : '#777'; ctx.fillRect(0, 0, 1920, 1080);
        if (window.testCamera.picture !== 'upc') return;
        ctx.filter = 'blur(2px) brightness(0.8)'; ctx.save(); ctx.translate(960, 540); ctx.rotate(0.1);
        ctx.drawImage(label, -300, -140); ctx.restore();
      }, 50);
      const stream = canvas.captureStream(20);
      const stop = stream.getVideoTracks()[0].stop.bind(stream.getVideoTracks()[0]);
      stream.getVideoTracks()[0].stop = () => { clearInterval(timer); stop(); };
      return stream;
    };
  `);
  await cdp.click('#webcam-toggle-btn');
  const wait = async (js, what) => { for (let i = 0; i < 200; i += 1) { if (await cdp.eval(`return ${js};`)) return; await sleep(200); } throw new Error(`Camera: ${what}. Status: ${await cdp.text('#webcam-status').catch(() => '')}`); };
  await wait(`document.getElementById('scan-barcode-input')?.value === '300023227300' || /Confirm FDA/.test(document.querySelector('#main-content, main')?.innerText)`, 'a blurred UPC was not read');
  const asked = await cdp.eval('return window.testCamera.asked;');
  assert.equal(asked.width.ideal, 1920, 'the camera is asked for full detail');
  assert.equal(asked.deviceId.exact, 'rgb', 'the infrared camera is skipped');

  await cdp.eval(`window.testCamera.picture = 'black';`);
  await cdp.click('#nav-dash');
  await cdp.click('#nav-scan');
  if (await cdp.eval(`return Boolean(document.getElementById('scan-form-cancel'));`)) await cdp.click('#scan-form-cancel');
  await cdp.waitFor('#webcam-toggle-btn');
  await cdp.click('#webcam-toggle-btn');
  await wait(`/privacy cover/.test(document.getElementById('webcam-status').textContent)`, 'a covered camera is not explained');
  if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'camera-covered.png'));
  await cdp.click('#webcam-toggle-btn');
  assert.equal(await cdp.text('#webcam-toggle-btn'), 'Start Camera');
  await cdp.eval(`window.testCamera.picture = 'none';`);
  await cdp.click('#webcam-toggle-btn');
  await wait(`/sends no picture/.test(document.getElementById('webcam-status').textContent)`, 'a camera without a picture is not explained');
  await cdp.click('#webcam-toggle-btn');
  await cdp.eval(`window.testCamera.picture = 'blocked';`);
  await cdp.click('#webcam-toggle-btn');
  await wait(`/Windows is blocking/.test(document.getElementById('webcam-status').textContent)`, 'a blocked camera is not explained');
  await cdp.click('#nav-dash');
  console.log('[PASS] Laptop camera reads a blurred UPC, skips the infrared camera, and explains a covered, silent or blocked camera.');
}

async function main() {
  const exePath = process.argv[2] || path.resolve('medinventory/desktop/dist/win-unpacked/MedInventory.exe');
  const screenshotDir = process.argv[3] || '';
  const checkLiveFda = process.argv.includes('--live-fda');

  assert.ok(fs.existsSync(exePath), `Built executable not found at: ${exePath}`);
  console.log(`=== FULL END-TO-END WINDOWS EXE VERIFICATION ===`);
  console.log(`Target EXE: ${exePath}`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'medinv-exe-e2e-'));
  const dbPath = path.join(tmpDir, 'e2e-medinventory.db');
  const userDataDir = path.join(tmpDir, 'userdata');
  const importFile = path.join(tmpDir, 'scanned.csv');
  process.env.MEDINVENTORY_IMPORT_FILE = importFile;
  const reportDir = path.join(tmpDir, 'reports');
  process.env.MEDINVENTORY_REPORT_DIR = reportDir;
  if (process.env.MEDINV_E2E_ARGS) { // the installed app ignores the stand-in reader
    process.env.MEDINV_TEST_READER = path.join(import.meta.dirname, 'fake-reader.cjs');
    process.env.MEDINV_TEST_READER_STATE = path.join(reportDir, 'reader.json');
  }
  let session = null;

  try {
    session = await launchExe(exePath, dbPath, userDataDir);
    const { cdp } = session;

    // 0. ID sign-in opens first, and stock cannot change without it
    await cdp.waitFor('#id-name');
    const refused = await cdp.eval(`return await window.medInventory.meds.add({ brand_name: 'X', quantity: 1 }).then(() => '', (e) => e.message);`);
    assert.match(refused, /Sign in/);
    for (const call of [`save({ code_value: 'X1', label: 'x' })`, 'delete(1)']) {
      assert.match(await cdp.eval(`return await window.medInventory.codes.${call}.then(() => '', (e) => e.message);`), /Sign in/);
    }
    if (process.env.MEDINV_E2E_CAMERA) {
      const until = Date.now() + 30000;
      while (!(await cdp.eval(`return document.getElementById('id-name').value;`)) && Date.now() < until) await sleep(200);
      if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'exe-id-camera.png'));
      assert.equal(await cdp.eval(`return document.getElementById('id-name').value;`), 'SMITH, JOHN H', 'camera reads the ID barcode');
    } else {
      await cdp.fill('#id-name', 'Smith, John H');
    }
    await cdp.click('#id-confirm');
    assert.match(await cdp.text('#btn-member'), /SMITH, JOHN H$/);
    console.log(`[PASS] Stock is locked until sign-in; signed in by ${process.env.MEDINV_E2E_CAMERA ? 'camera' : 'typed name'}.`);

    // 0b. An ID never gets into medication lookup, by camera or by a USB scanner
    const idText = `NTOU3KKS0UG0CTL${'John'.padEnd(20)}${'Smith'.padEnd(26)}AQ8UAA01${'PVT'.padEnd(6)}ME01B8SVBK008H`;
    await cdp.click('#nav-scan');
    await sleep(200);
    if (process.env.MEDINV_E2E_CAMERA) {
      await cdp.click('#webcam-toggle-btn');
      await sleep(6000);
      assert.equal(await cdp.text('#webcam-toggle-btn'), 'Stop Camera', 'the medication camera runs but reads nothing from an ID');
      assert.equal(await cdp.eval(`return document.getElementById('scan-barcode-input').value;`), '');
      await cdp.click('#webcam-toggle-btn');
    }
    await cdp.fill('#scan-barcode-input', idText);
    await cdp.eval(`document.getElementById('scan-barcode-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));`);
    await sleep(300);
    assert.equal(await cdp.eval(`return document.getElementById('scan-barcode-input').value;`), '');
    assert.ok(await cdp.eval(`return document.body.innerText.includes('This is an ID card') && !document.body.innerText.includes('UG0CTL');`));
    await cdp.click('#nav-dash');

    // Edits record old and new values
    const edits = JSON.parse(await cdp.eval(`
      const { meds, codes, member } = window.medInventory;
      const { id } = await meds.add({ brand_name: 'Probe', quantity: 5, lot_number: 'A1', expiry_date: '2029-01-01' });
      const row = (await meds.list('Probe'))[0];
      await meds.update(id, row);
      await meds.update(id, { ...row, lot_number: 'B2', expiry_date: '2031-01-01' });
      await meds.delete(id);
      const code = await codes.save({ code_value: 'SHELF-1', label: 'Shelf' });
      await codes.save({ id: code.id, code_value: 'SHELF-2', label: 'Shelf' });
      await codes.delete(code.id);
      return JSON.stringify((await member.log('')).filter((l) => l.detail).map((l) => [l.action, l.detail]).reverse());
    `)).filter(([action]) => !action.startsWith('sign'));
    assert.deepEqual(edits.map(([a]) => a), ['stock_added', 'stock_edited', 'stock_deleted', 'code_added', 'code_edited', 'code_deleted']);
    assert.match(edits[1][1], /lot A1 → B2; expires 2029-01-01 → 2031-01-01$/);
    assert.match(edits[4][1], /: code SHELF-1 → SHELF-2$/);
    console.log('[PASS] ID barcodes stay out of medication lookup; edits and saved barcodes are logged with old and new values.');

    // 1. Verify no persistent disclaimer banner takes up main screen space, and About Developer modal holds attribution + disclaimer
    const hasBanner = await cdp.eval(`return Boolean(document.getElementById('disclaimer-bar'));`);
    assert.equal(hasBanner, false, 'Disclaimer banner should not take up space on main screen');

    await cdp.click('#btn-about-developer');
    await cdp.waitFor('#modal-close-about', 8000);
    const modalText = await cdp.text('#modal-dialog');
    assert.ok(modalText.includes('Developed by Guru + C³'), 'About Developer modal must say Developed by Guru + C³');
    assert.ok(modalText.includes('DISCLAIMER — NO HIPAA / PHI OR PII'), 'About Developer modal must include the NO HIPAA / PHI OR PII disclaimer');
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'exe-00-about-developer.png'));
    await cdp.click('#modal-close-about');
    await sleep(150);
    const modalClosed = await cdp.eval(`return document.getElementById('modal-backdrop').classList.contains('hidden');`);
    assert.equal(modalClosed, true, 'About Developer modal must close cleanly');

    // Verify initial Hub state & offline ZXing availability
    assert.equal(await cdp.text('#metric-available'), '0', 'Initial available must be 0');
    assert.equal(await cdp.text('#metric-outstanding'), '0', 'Initial outstanding must be 0');
    const hasZxing = await cdp.eval('return Boolean(window.ZXingBrowser && window.ZXingBrowser.BrowserMultiFormatReader);');
    assert.equal(hasZxing, true, 'Offline ZXing webcam barcode scanner library must be bundled inside exe');
    console.log('[PASS] EXE launched cleanly, About Developer ("Developed by Guru + C³" + HIPAA/PII disclaimer) verified, offline ZXing ready.');

    // 2. Scan / Add Screen: add 3 medications manually
    await cdp.click('#nav-scan');
    await cdp.waitFor('#scan-add-manual-btn');
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'exe-05-scan.png'));

    // Live FDA check (optional flag when running with internet access)
    if (checkLiveFda) {
      const fdaRes = await cdp.eval(`return await window.medInventory.meds.lookupBarcode('0002-3227');`);
      assert.equal(fdaRes.found, true, 'Live openFDA lookup for NDC 0002-3227 should return a drug match');
      console.log(`[PASS] Live openFDA API lookup inside EXE succeeded: ${fdaRes.drug.brand_name || fdaRes.drug.generic_name} (${fdaRes.drug.ndc})`);
    }

    // Add Drug A: Amoxicillin (100 tablets)
    await cdp.click('#scan-add-manual-btn');
    await cdp.fill('#drug-brand', 'Amoxicillin');
    await cdp.fill('#drug-generic', 'Amoxicillin Trihydrate');
    await cdp.fill('#drug-ndc', '0002-3227-30');
    await cdp.fill('#drug-barcode', '300023227301');
    await cdp.fill('#drug-strength', '500 mg');
    await cdp.fill('#drug-form', 'TABLET');
    await cdp.fill('#form-qty', '100');
    await cdp.fill('#form-unit', 'tablets');
    await cdp.fill('#form-lot', 'LOT-E2E-01');
    await cdp.fill('#form-exp', '2029-12-31');
    await cdp.fill('#form-loc', 'Cabinet A');
    await cdp.fill('#form-notes', '=SUM(A1:A5) safety check');
    await cdp.click('#scan-save-btn');
    await cdp.waitFor('#inv-list');

    // Add Drug B: Expired Epinephrine (10 vials)
    await cdp.click('#nav-scan');
    await cdp.click('#scan-add-manual-btn');
    await cdp.fill('#drug-brand', 'Expired Epinephrine');
    await cdp.fill('#drug-generic', 'Epinephrine');
    await cdp.fill('#drug-ndc', '0009-0099-01');
    await cdp.fill('#drug-strength', '1 mg/mL');
    await cdp.fill('#drug-form', 'INJECTION VIAL');
    await cdp.fill('#form-qty', '10');
    await cdp.fill('#form-unit', 'vials');
    await cdp.fill('#form-lot', 'LOT-EXP-99');
    await cdp.fill('#form-exp', '2020-01-01');
    await cdp.fill('#form-loc', 'Crash Cart 1');
    await cdp.click('#scan-save-btn');
    await cdp.waitFor('#inv-list');

    // Add Drug C: Temp Disposable Item (5 bottles) -> edit to 8 -> delete cleanly
    await cdp.click('#nav-scan');
    await cdp.click('#scan-add-manual-btn');
    await cdp.fill('#drug-brand', 'Temp Disposable Item');
    await cdp.fill('#drug-ndc', '9999-0001-01');
    await cdp.fill('#form-qty', '5');
    await cdp.fill('#form-unit', 'bottles');
    await cdp.click('#scan-save-btn');
    await cdp.waitFor('#inv-list');

    const invText = await cdp.text('#inv-list');
    assert.ok(invText.includes('Amoxicillin'), 'Amoxicillin listed in stock');
    assert.ok(invText.includes('Expired 2020-01-01'), 'Expired badge shown');
    assert.ok(invText.includes('Temp Disposable Item'), 'Temp item listed');

    // Search filter preserves input focus
    await cdp.fill('#inv-search', 'Temp');
    await sleep(200);
    const activeId = await cdp.eval('return document.activeElement && document.activeElement.id;');
    assert.equal(activeId, 'inv-search', 'Search input must preserve focus while filtering');

    // Edit Temp item qty 5 -> 8
    await cdp.click('[data-edit-med]');
    await cdp.waitFor('#edit-qty');
    await cdp.fill('#edit-qty', '8');
    await cdp.click('#modal-save-med');
    await sleep(250);
    assert.ok((await cdp.text('#inv-list')).includes('8'), 'Updated quantity 8 shown');

    // Delete Temp item (no audit history -> succeeds)
    await cdp.click('[data-edit-med]');
    await cdp.waitFor('#modal-delete-med');
    await cdp.click('#modal-delete-med');
    await sleep(250);
    await cdp.fill('#inv-search', '');
    await sleep(200);
    assert.ok(!(await cdp.text('#inv-list')).includes('Temp Disposable Item'), 'Temp item deleted');
    console.log('[PASS] Manual entry, expiry badges, live search focus, edit, and clean deletion verified.');

    // 3. Check-Out Screen: Overdraw rejection + 3 checkouts
    await cdp.click('#nav-checkout');
    await cdp.waitFor('#co-med-list');

    // Select Amoxicillin
    await cdp.eval(`
      const card = [...document.querySelectorAll('#co-med-list .select-card')].find(c => c.textContent.includes('Amoxicillin'));
      if (!card) throw new Error('Amoxicillin card not found');
      card.click();
    `);
    await sleep(150);

    // The issuing operator is no longer asked for, and the team is a fixed list
    assert.equal(await cdp.eval(`return Boolean(document.getElementById('co-operator'));`), false, 'No Issuing Operator field');
    assert.deepEqual(
      await cdp.eval(`return [...document.querySelectorAll('#co-person option')].map((o) => o.value).filter(Boolean);`),
      ['AF Provider', 'Army Medic', 'AF Technician', 'CADJ Provider']
    );
    assert.equal(await cdp.eval(`return document.getElementById('co-mode-dispense').getAttribute('aria-checked');`), 'true', 'Dispensed is the default');
    await cdp.click('#co-mode-return');

    // Overdraw test: 250 > 100
    await cdp.fill('#co-qty', '250');
    await cdp.fill('#co-person', 'Army Medic');
    await cdp.click('#co-submit-btn');
    await sleep(200);
    const modalHiddenAfterOverdraw = await cdp.eval(`return document.getElementById('modal-backdrop').classList.contains('hidden');`);
    assert.equal(modalHiddenAfterOverdraw, true, 'Overdraw must NOT open confirmation modal');
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'exe-03-checkout.png'));

    // Valid checkout #1: 20 tablets of Amoxicillin (overdue expected date)
    await cdp.fill('#co-qty', '20');
    await cdp.fill('#co-person', 'Army Medic');
    await cdp.fill('#co-dest', 'Bed 4 Trauma');
    await cdp.fill('#co-exp-date', '2025-12-01');
    await cdp.click('#co-submit-btn');
    await cdp.waitFor('#out-list');
    assert.ok((await cdp.text('#out-list')).includes('OVERDUE'), 'Overdue badge shown for past expected return date');

    // Valid checkout #2: 4 vials of Expired Epinephrine
    await cdp.click('#nav-checkout');
    await cdp.waitFor('#co-med-list');
    await cdp.eval(`
      const card = [...document.querySelectorAll('#co-med-list .select-card')].find(c => c.textContent.includes('Expired Epinephrine'));
      card.click();
    `);
    await sleep(150);
    await cdp.fill('#co-qty', '4');
    await cdp.fill('#co-person', 'AF Technician');
    await cdp.click('#co-submit-btn');
    await cdp.waitFor('#out-list');

    // Valid checkout #3: 5 tablets of Amoxicillin (will be reversed later!)
    await cdp.click('#nav-checkout');
    await cdp.waitFor('#co-med-list');
    await cdp.eval(`
      const card = [...document.querySelectorAll('#co-med-list .select-card')].find(c => c.textContent.includes('Amoxicillin'));
      card.click();
    `);
    await sleep(150);
    await cdp.fill('#co-qty', '5');
    await cdp.fill('#co-person', 'CADJ Provider');
    await cdp.click('#co-submit-btn');
    await cdp.waitFor('#out-list');

    assert.equal(await cdp.text('#badge-outstanding'), '3', 'Outstanding badge should show 3');
    console.log('[PASS] Check-Out flow, overdraw prevention, overdue detection, and sidebar badge verified.');

    // 4. Reconcile Army Medic via Outstanding -> Return screen
    await cdp.eval(`
      const cards = [...document.querySelectorAll('#out-list .card')];
      const icuCard = cards.find(c => c.textContent.includes('Army Medic'));
      icuCard.querySelector('[data-reconcile-id]').click();
    `);
    await cdp.waitFor('#ret-qty');

    // Return 8 usable
    await cdp.fill('#ret-qty', '8');
    await cdp.click('#disp-usable');
    await cdp.click('#cond-intact');
    await cdp.fill('#ret-reason', 'Unused intact blister');
    await cdp.click('#ret-submit-btn');
    await cdp.click('#modal-confirm-return');
    await cdp.waitFor('#out-list');

    // Account 10 as consumed
    await cdp.eval(`
      const icuCard = [...document.querySelectorAll('#out-list .card')].find(c => c.textContent.includes('Army Medic'));
      icuCard.querySelector('[data-reconcile-id]').click();
    `);
    await cdp.waitFor('#tab-mode-account');
    await cdp.click('#tab-mode-account');
    await cdp.waitFor('#ret-qty');
    await cdp.fill('#ret-qty', '10');
    await cdp.click('#rectype-consumption');
    await cdp.fill('#rec-reason', 'Administered per order');
    await cdp.click('#rec-submit-btn');
    await cdp.click('#modal-confirm-reconcile');
    await cdp.waitFor('#out-list');

    // Return remaining 2 as usable + damaged -> MUST AUTO-QUARANTINE!
    await cdp.eval(`
      const icuCard = [...document.querySelectorAll('#out-list .card')].find(c => c.textContent.includes('Army Medic'));
      icuCard.querySelector('[data-reconcile-id]').click();
    `);
    await cdp.waitFor('#ret-qty');
    await cdp.fill('#ret-qty', '2');
    await cdp.click('#disp-usable');
    await cdp.click('#cond-damaged');
    await cdp.fill('#ret-reason', 'Crushed blister');
    await cdp.click('#ret-submit-btn');
    await cdp.click('#modal-confirm-return');
    await cdp.waitFor('#out-list');
    assert.ok(!(await cdp.text('#out-list')).includes('Army Medic'), 'Army Medic checkout should now be CLOSED');

    // Return 4 Expired Epinephrine as usable + intact -> MUST AUTO-QUARANTINE (expired)!
    await cdp.eval(`
      const epCard = [...document.querySelectorAll('#out-list .card')].find(c => c.textContent.includes('Expired Epinephrine'));
      epCard.querySelector('[data-reconcile-id]').click();
    `);
    await cdp.waitFor('#ret-qty');
    await cdp.fill('#ret-qty', '4');
    await cdp.click('#disp-usable');
    await cdp.click('#cond-intact');
    await cdp.click('#ret-submit-btn');
    await cdp.click('#modal-confirm-return');
    await cdp.waitFor('#out-list');
    assert.ok(!(await cdp.text('#out-list')).includes('Expired Epinephrine'), 'Expired Epinephrine checkout closed');

    // Log Unlinked Return of 3 Amoxicillin to Quarantine
    await cdp.click('#nav-return');
    await cdp.click('#tab-mode-unlinked');
    await cdp.waitFor('#unl-qty');
    await cdp.eval(`
      const sel = document.getElementById('unl-med');
      const opt = [...sel.options].find(o => o.textContent.includes('Amoxicillin'));
      sel.value = opt.value;
    `);
    await cdp.fill('#unl-qty', '3');
    await cdp.fill('#unl-reason', 'Recovered loose blister on floor cart');
    await cdp.click('#unl-submit-btn');
    await cdp.waitFor('#inv-list');
    assert.ok((await cdp.text('#inv-list')).includes('Recovered loose blister'), 'Quarantined unlinked return displayed');
    console.log('[PASS] Usable return, consumption reconciliation, damaged/expired auto-quarantine, and unlinked return verified.');

    // 5. Audit-protected deletion test on Amoxicillin
    await cdp.click('#inv-tab-onhand');
    await cdp.waitFor('#inv-list');
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'exe-02-inventory.png'));

    await cdp.eval(`
      const row = [...document.querySelectorAll('#inv-list tr[data-edit-med]')].find(r => r.textContent.includes('Amoxicillin'));
      row.click();
    `);
    await cdp.waitFor('#modal-delete-med');
    await cdp.click('#modal-delete-med');
    await sleep(250);
    // Modal stays open because delete threw audit-protection error
    const modalStillOpen = await cdp.eval(`return !document.getElementById('modal-backdrop').classList.contains('hidden');`);
    assert.equal(modalStillOpen, true, 'Audit-protected deletion must be blocked');
    await cdp.click('#modal-close-x');
    console.log('[PASS] Audit-protected deletion blocked cleanly in UI.');

    // 6. Audit Ledger & Reversal of CADJ Provider checkout (5 tablets)
    await cdp.click('#nav-history');
    await cdp.waitFor('#hist-list');
    await cdp.eval(`
      const card = [...document.querySelectorAll('#hist-list .card')].find(c => c.textContent.includes('CADJ Provider'));
      if (!card) throw new Error('CADJ Provider event not found');
      card.querySelector('[data-reverse-id]').click();
    `);
    await cdp.waitFor('#rev-reason');
    await cdp.fill('#rev-reason', 'Duplicate scan during shift change');
    await cdp.click('#modal-commit-reversal');
    await sleep(300);

    const histText = await cdp.text('#hist-list');
    assert.ok(histText.includes('REVERSAL') && histText.includes('REVERSED'), 'Linked reversal and REVERSED stamp shown');
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'exe-04-ledger.png'));
    console.log('[PASS] Append-only audit ledger and linked reversal verified.');

    // 7. Hub Dashboard Balance Conservation Check
    await cdp.click('#nav-dash');
    await cdp.waitFor('#metric-available');
    await sleep(250);

    assert.equal(await cdp.text('#metric-available'), '94', '88 Amoxicillin + 6 Epinephrine = 94 available');
    assert.equal(await cdp.text('#metric-outstanding'), '0', 'All checkouts closed or reversed -> 0 outstanding');
    assert.equal(await cdp.text('#metric-quarantined'), '9', '2 damaged + 4 expired + 3 unlinked = 9 quarantined');
    assert.equal(await cdp.text('#metric-overdue'), '0', '0 overdue checkouts');
    assert.equal(await cdp.text('#period-checked-out'), '24', '20 + 4 checked out (reversed 5 excluded)');
    assert.equal(await cdp.text('#period-usable-returned'), '+8', '+8 usable returned');
    assert.equal(await cdp.text('#period-quarantined-returned'), '6', '2 + 4 quarantined returns');
    assert.equal(await cdp.text('#period-consumed'), '10', '10 confirmed consumed');

    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'exe-01-dashboard.png'));
    console.log('[PASS] Hub Dashboard live balances and period tallies conserved 100%.');

    // 7b. Adaptive Viewport Verification (FZ-M1 853x533 landscape, 533x853 portrait, & 380x640 narrow split-screen)
    for (const [label, width, height] of [
      ['fzm1-landscape-853x533', 853, 533],
      ['fzm1-portrait-533x853', 533, 853],
      ['snap-narrow-380x640', 380, 640],
    ]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1.5,
        mobile: false,
      });
      await sleep(200);
      // Verify Hub, Inventory, and Scan fit without page-level horizontal overflow
      for (const tab of ['dash', 'inv', 'scan']) {
        await cdp.click(`#nav-${tab}`);
        await sleep(200);
        const layout = await cdp.eval(`
          const nav = document.querySelector('.sidebar');
          const navRect = nav.getBoundingClientRect();
          return {
            innerWidth: window.innerWidth,
            docOverflow: document.documentElement.scrollWidth - window.innerWidth,
            navAtBottom: navRect.top > window.innerHeight * 0.5,
          };
        `);
        assert.ok(layout.docOverflow <= 2, `${label} (${tab}) must not overflow horizontally (overflow=${layout.docOverflow})`);
        const gap = await cdp.eval(`
          const member = document.getElementById('btn-member');
          const shown = member.textContent;
          member.textContent = 'SSG MONTGOMERY-WASHINGTON, CHRISTOPHER A';
          const left = document.querySelector('.brand-title').getBoundingClientRect().right || document.querySelector('.brand-icon').getBoundingClientRect().right;
          const bar = document.querySelector('.header-actions').getBoundingClientRect();
          member.textContent = shown;
          return Math.min(bar.left - left, window.innerWidth - bar.right);
        `);
        assert.ok(gap >= 0, `${label} header buttons must not overlap the title (${gap})`);
        assert.equal(layout.navAtBottom, true, `${label} (${tab}) should switch to touch-friendly bottom nav bar`);
      }
      if (screenshotDir) {
        await cdp.click('#nav-dash');
        await sleep(200);
        await cdp.screenshot(path.join(screenshotDir, `${label}-hub.png`));
        await cdp.click('#nav-inv');
        await sleep(200);
        await cdp.screenshot(path.join(screenshotDir, `${label}-stock.png`));
      }
    }
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    await sleep(150);
    console.log('[PASS] Panasonic Toughpad FZ-M1 landscape (853x533) & portrait (533x853) responsive tablet layouts verified.');

    // 8. CSV Exports + Database Backup via real IPC to disk
    const balCsvPath = path.join(tmpDir, 'balances.csv');
    const histCsvPath = path.join(tmpDir, 'history.csv');
    const backupDbPath = path.join(tmpDir, 'backup.db');

    const balRes = await cdp.eval(`return await window.medInventory.csv.export('balances', { savePath: ${JSON.stringify(balCsvPath)} });`);
    const histRes = await cdp.eval(`return await window.medInventory.csv.export('history', { savePath: ${JSON.stringify(histCsvPath)} });`);
    const bkpRes = await cdp.eval(`return await window.medInventory.app.backupDb({ savePath: ${JSON.stringify(backupDbPath)} });`);

    assert.equal(balRes.rowCount, 2, '2 medications in balances CSV');
    assert.ok(histRes.rowCount >= 9, 'All ledger events in movement history CSV');
    assert.ok(bkpRes.bytes > 4096, 'SQLite backup non-empty');

    const balBytes = fs.readFileSync(balCsvPath, 'utf8');
    assert.ok(balBytes.startsWith('\uFEFF'), 'CSV has UTF-8 BOM');
    assert.ok(balBytes.includes('\r\n'), 'CSV uses CRLF line endings');
    assert.ok(balBytes.includes("'=SUM(A1:A5) safety check"), 'Formula injection neutralized in exported CSV');
    const dbMagic = fs.readFileSync(backupDbPath).subarray(0, 15).toString('ascii');
    assert.equal(dbMagic, 'SQLite format 3', 'Backup file is a valid SQLite 3 database');
    console.log('[PASS] Native IPC CSV exports (BOM, CRLF, formula-safe) and SQLite backup verified on disk.');

    assert.equal(cdp.exceptions.length, 0, `Uncaught JS exceptions: ${cdp.exceptions.join('; ')}`);
    assert.equal(cdp.consoleErrors.length, 0, `Console errors: ${cdp.consoleErrors.join('; ')}`);

    // 9. Restart Persistence Verification
    await stopExe(session.child, session.cdp);
    session = null;

    session = await launchExe(exePath, dbPath, userDataDir);
    await sleep(250);
    assert.equal(await session.cdp.text('#metric-available'), '94', 'Persisted Available = 94 after EXE restart');
    assert.equal(await session.cdp.text('#metric-quarantined'), '9', 'Persisted Quarantined = 9 after EXE restart');
    assert.equal(await session.cdp.text('#metric-outstanding'), '0', 'Persisted Outstanding = 0 after EXE restart');
    assert.equal(session.cdp.exceptions.length, 0, 'Zero JS exceptions on restart');
    await verifyPhoneId(session, screenshotDir);
    console.log('[PASS] Full restart persistence verified across EXE close & relaunch.');

    await verifyDispenseAndScan(session, screenshotDir);
    await verifyImport(session, importFile, screenshotDir);
    await verifyCount(session, reportDir, screenshotDir);
    await verifyFeedback(session, screenshotDir);
    assert.ok(!/Card reader support did not load/.test(session.getStderr()), 'the packaged app can load the card reader library');
    if (process.env.MEDINV_TEST_READER) await verifyCardReader(session, screenshotDir);
    await verifyCameraScan(session, screenshotDir);
    await stopExe(session.child, session.cdp);
    session = null;
    console.log('=== ALL WINDOWS EXE E2E TESTS PASSED AT 100% EFFECTIVENESS ===');
  } finally {
    if (session) await stopExe(session.child, session.cdp);
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error('\nWINDOWS EXE E2E VERIFICATION FAILED:', err);
  process.exit(1);
});
