// Feedback list: validation, who wrote it, the report, deletion, and adding the table to an existing database.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMedInventoryService } from '../backend/api.mjs';
import { parseDelimited } from '../backend/import.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'medinv-feedback-'));
const file = path.join(dir, 'medinventory.db');
const log = [];
const amy = { by: 'SGT AMY', log: async (_tx, action, detail) => log.push(`${action}|${detail}`) };
let svc = await createMedInventoryService(file);
try {
  // A database from before this feature gains the table and keeps its records
  await svc.addMedication({ brand_name: 'Alpha', quantity: 4 });
  await svc.db.runAsync('DROP TABLE feedback');
  await svc.close();
  svc = await createMedInventoryService(file);
  assert.equal((await svc.listMedications())[0].quantity, 4);
  assert.deepEqual((await svc.getFeedback()).items, []);
  await assert.rejects(svc.buildCsvReport('feedback'), /No feedback/);

  const good = { kind: 'idea', area: 'Stock', details: '  =Low stock alert,\n"red" row  ' };
  await assert.rejects(svc.addFeedback({ ...good, details: ' ' }, amy), /Describe/);
  await assert.rejects(svc.addFeedback({ ...good, details: 'x'.repeat(2001) }, amy), /under 2000/);
  await assert.rejects(svc.addFeedback({ ...good, kind: 'toString' }, amy), /Idea or Problem/);
  await assert.rejects(svc.addFeedback({ ...good, area: 'Nowhere' }, amy), /part of the app/);
  const { id } = await svc.addFeedback(good, amy);
  await svc.addFeedback({ kind: 'problem', area: 'Scan', details: 'Slow' }, amy);
  await svc.close();
  svc = await createMedInventoryService(file);
  assert.deepEqual((await svc.getFeedback()).items.map((f) => [f.kind, f.submitted_by]), [['problem', 'SGT AMY'], ['idea', 'SGT AMY']], 'newest first, kept after a restart');

  const [head, , row] = parseDelimited((await svc.buildCsvReport('feedback')).content).map((r) => r.cells);
  const report = Object.fromEntries(head.map((h, i) => [h, row[i]]));
  assert.deepEqual([report.type, report.area, report.details, report.submitted_by], ['Idea', 'Stock', '\'=Low stock alert,\n"red" row', 'SGT AMY']);
  assert.match(report.submitted_at, / EAT$/);
  assert.match(report.app_version, /^\d+\.\d+\.\d+$/);

  await assert.rejects(svc.deleteFeedback(id, { ...amy, log: async () => { throw new Error('log failed'); } }), /log failed/);
  assert.equal((await svc.getFeedback()).items.length, 2, 'nothing is deleted without a log entry');
  await svc.deleteFeedback(id, amy);
  await assert.rejects(svc.deleteFeedback(id, amy), /already deleted/);
  assert.deepEqual(log, [`feedback_deleted|Idea ${id} by SGT AMY`]);
  console.log('[PASS] Feedback keeps who wrote it and when, exports safely, logs deletions, and leaves existing records alone.');
} finally {
  await svc.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
