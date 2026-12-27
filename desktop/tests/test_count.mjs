// Inventory counts: names, differences, corrections, gaps and the report.
import assert from 'node:assert/strict';
import { createMedInventoryService } from '../backend/api.mjs';
import { localDate, toLocalTime } from '../core/time.js';
import { parseDelimited, readRecords } from '../backend/import.mjs';

const svc = await createMedInventoryService(':memory:');
const log = [];
const who = (by, method = 'camera') => ({ by, method, log: async (_tx, action, detail) => log.push(`${action}|${detail}`) });
const amy = who('SGT AMY');
const bob = who('CPT BOB', 'typed');
const report = async (type, filters) => {
  const [head, ...rows] = parseDelimited((await svc.buildCsvReport(type, filters)).content).map((r) => r.cells);
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
};
const qty = async (id) => (await svc.getMedication(id)).quantity;

try {
  await assert.rejects(svc.startCount(amy), /no stock to count/);
  const a = await svc.addMedication({ brand_name: 'Alpha', strength: '5 mg', quantity: 10, lot_number: 'A1', expiry_date: '2030-01-31' }).then((r) => r.id ?? r);
  const b = await svc.addMedication({ brand_name: 'Beta', quantity: 20 }).then((r) => r.id ?? r);
  const c = await svc.addMedication({ brand_name: 'Gamma', quantity: 5 }).then((r) => r.id ?? r);
  await svc.addMedication({ brand_name: 'Empty', quantity: 0 });

  const { id } = await svc.startCount(amy);
  assert.equal((await svc.startCount(bob)).id, id, 'only one count is open at a time');
  await assert.rejects(svc.finishCount(id, amy), /Nothing has been counted/);
  const save = (medication_id, counted, expected, more, by = amy) => svc.saveCountLine({ count_id: id, medication_id, counted, expected, ...more }, by);
  for (const bad of ['', '-1', '1.5', 'x', null]) await assert.rejects(save(a, bad, 10), /whole number/);
  await assert.rejects(save(a, 10, 9), /changed to 10/, 'a count is not compared to an outdated quantity');

  assert.deepEqual(await save(a, 10, 10), { matches: true, corrected: false });
  assert.deepEqual(await save(b, 18, 20, { note: '=2 missing' }, bob), { matches: false, corrected: false });
  assert.equal(await qty(b), 20, 'a difference alone does not change stock');
  await assert.rejects(svc.buildCsvReport('count', { countId: id }), /Finish this/);
  assert.deepEqual(await save(b, 19, 20, { correct: true }), { matches: false, corrected: true });
  assert.equal(await qty(b), 19);
  assert.ok(log.includes(`stock_edited|Beta, lot N/A: quantity 20 → 19 (inventory count ${id})`));
  assert.equal((await svc.getCounts()).open.lines.length, 2, 'the latest entry per medication');

  // A failed log entry leaves neither the count nor the correction behind
  await assert.rejects(svc.saveCountLine({ count_id: id, medication_id: c, counted: 1, expected: 5, correct: true }, { ...amy, log: async () => { throw new Error('log failed'); } }), /log failed/);
  assert.equal(await qty(c), 5);

  assert.deepEqual(await svc.finishCount(id, bob), { id, notCounted: 1 });
  await assert.rejects(save(c, 5, 5), /already finished/);
  const { open, finished } = await svc.getCounts();
  assert.equal(open, null);
  assert.deepEqual([finished[0].counted, finished[0].differences, finished[0].not_counted], [2, 1, 1]);

  const rows = await report('count', { countId: id });
  assert.deepEqual(rows.map((r) => [r.Name, r.Quantity, r.quantity_on_record, r.difference, r.result, r.stock_corrected, r.counted_by, r.id_check]), [
    ['Alpha', '10', '10', '0', 'Matches', '', 'SGT AMY', 'ID scanned'],
    ['Beta', '18', '20', '2 short', 'Counted again', '', 'CPT BOB', 'Typed, ID not scanned'],
    ['Beta', '19', '20', '1 short', 'Short', 'yes', 'SGT AMY', 'ID scanned'],
    ['Gamma', '', '5', '', 'Not counted', '', '', ''],
  ]);
  assert.equal(rows[1].note, "'=2 missing");
  assert.ok(rows[0].counted_at && !rows[3].counted_at);

  // Reports show East Africa Time with its name, while the records stay in UTC
  assert.equal(toLocalTime('2026-12-31 21:30:05'), '2027-01-01 00:30:05 EAT');
  assert.equal(toLocalTime(null), null);
  assert.equal(localDate(Date.UTC(2026, 11, 31, 21, 30)), '2027-01-01');
  for (const col of ['counted_at', 'started_at', 'finished_at']) assert.match(rows[0][col], /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d EAT$/);
  assert.equal(rows[0].finished_at, toLocalTime(finished[0].finished_at));
  assert.doesNotMatch(finished[0].finished_at, /EAT/);
  assert.match((await report('balances'))[0].updated_at, / EAT$/);

  // Later edits do not rewrite a finished count, and the stock report names the last counter
  await svc.updateMedication(a, { quantity: 3, lot_number: 'ZZ', stock_unit: 'tablets' });
  assert.deepEqual([(await report('count', { countId: id }))[0].lot_number], ['A1']);
  const stock = await report('balances');
  assert.deepEqual(stock.filter((r) => ['Beta', 'Gamma'].includes(r.Name)).map((r) => [r.last_counted_by, r.last_counted_quantity]).sort(), [['', ''], ['SGT AMY', '19']]);

  // The stock report still imports, and a count report is not mistaken for stock
  assert.equal(readRecords((await svc.buildCsvReport('balances')).content).records[0].quantity !== undefined, true);
  const file = (await svc.buildCsvReport('count', { countId: id })).content;
  assert.throws(() => readRecords(file), /not stock/);
  assert.notEqual((await svc.startCount(amy)).id, id);
  console.log('[PASS] Inventory counts keep who counted, differences, corrections and gaps; finished counts never change.');
} finally {
  await svc.close();
}
