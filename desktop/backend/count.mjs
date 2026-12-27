// Inventory counts: who counted each medication, when, and whether it matched the record.
// Entries are only ever added. Counting again adds a newer entry, and the older one stays.

const nameOf = (m) => m.brand_name || m.generic_name || m.ndc;

const RESULT_SQL = `CASE
  WHEN l.counted IS NULL THEN 'Not counted'
  WHEN EXISTS (SELECT 1 FROM inventory_count_lines n WHERE n.count_id = l.count_id AND n.medication_id = l.medication_id AND n.id > l.id) THEN 'Counted again'
  WHEN l.counted = l.expected THEN 'Matches'
  WHEN l.counted < l.expected THEN 'Short'
  ELSE 'Over' END`;

const linesOf = (db, countId) => db.getAllAsync(
  `SELECT l.*, ${RESULT_SQL} AS result FROM inventory_count_lines l WHERE l.count_id = ? ORDER BY l.id`, [countId]
);

async function openCount(tx, id) {
  const count = await tx.getFirstAsync('SELECT * FROM inventory_counts WHERE id = ?', [Number(id)]);
  if (!count) throw new Error('This inventory count was not found.');
  if (count.finished_at) throw new Error('This inventory count is already finished. Start a new one.');
  return count;
}

const insertLine = (tx, countId, m, { counted = null, by = '', method = '', corrected = 0, note = '' } = {}) => tx.runAsync(
  `INSERT INTO inventory_count_lines (count_id, medication_id, name, strength, ndc, lot_number, expiry_date, location, stock_unit,
     expected, counted, counted_by, method, corrected, note, counted_at)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, CASE WHEN ? IS NULL THEN NULL ELSE datetime('now') END)`,
  [countId, m.id, nameOf(m), m.strength || '', m.ndc || '', m.lot_number || '', m.expiry_date || '', m.location || '', m.stock_unit,
    m.quantity, counted, by, method, corrected, note, counted]
);

export async function startCount(db, { by, log }) {
  return db.withExclusiveTransactionAsync(async (tx) => {
    const open = await tx.getFirstAsync('SELECT id FROM inventory_counts WHERE finished_at IS NULL');
    if (open) return { id: open.id }; // one count at a time, so a second click continues the first
    if (!(await tx.getFirstAsync('SELECT id FROM medications WHERE quantity > 0 LIMIT 1'))) throw new Error('There is no stock to count.');
    const r = await tx.runAsync('INSERT INTO inventory_counts (started_by) VALUES (?)', [by]);
    await log(tx, 'count_started', `Inventory count ${r.lastInsertRowId}`);
    return { id: r.lastInsertRowId };
  });
}

/** expected is the quantity the member saw. A count is refused if stock moved since, because it would be compared to the wrong number. */
export async function saveCountLine(db, { count_id, medication_id, counted, expected, correct = false, note = '' }, { by, method, log }) {
  const n = String(counted ?? '').trim();
  if (!/^\d{1,7}$/.test(n)) throw new Error('Enter the counted quantity as a whole number. Use 0 if none are there.');
  return db.withExclusiveTransactionAsync(async (tx) => {
    const count = await openCount(tx, count_id);
    const med = await tx.getFirstAsync('SELECT * FROM medications WHERE id = ?', [Number(medication_id)]);
    if (!med) throw new Error('This medication is no longer in stock.');
    if (med.quantity !== Number(expected)) throw new Error(`The recorded quantity of ${nameOf(med)} changed to ${med.quantity}. Count it again.`);
    const fix = Boolean(correct) && Number(n) !== med.quantity;
    await insertLine(tx, count.id, med, { counted: Number(n), by, method, corrected: fix ? 1 : 0, note: String(note).trim().slice(0, 300) });
    if (fix) {
      await tx.runAsync("UPDATE medications SET quantity = ?, updated_at = datetime('now') WHERE id = ?", [Number(n), med.id]);
      const label = `${[nameOf(med), med.strength].filter(Boolean).join(' ')}, lot ${med.lot_number || 'N/A'}`;
      await log(tx, 'stock_edited', `${label}: quantity ${med.quantity} → ${n} (inventory count ${count.id})`);
    }
    return { matches: Number(n) === med.quantity, corrected: fix };
  });
}

/** Closes the count. Stock nobody counted is listed as such, so a gap cannot pass for a match. */
export async function finishCount(db, id, { by, log }) {
  return db.withExclusiveTransactionAsync(async (tx) => {
    const count = await openCount(tx, id);
    if (!(await tx.getFirstAsync('SELECT id FROM inventory_count_lines WHERE count_id = ? LIMIT 1', [count.id]))) {
      throw new Error('Nothing has been counted yet.');
    }
    const missed = await tx.getAllAsync(
      'SELECT * FROM medications WHERE quantity > 0 AND id NOT IN (SELECT medication_id FROM inventory_count_lines WHERE count_id = ?)', [count.id]
    );
    for (const m of missed) await insertLine(tx, count.id, m);
    await tx.runAsync("UPDATE inventory_counts SET finished_at = datetime('now'), finished_by = ? WHERE id = ?", [by, count.id]);
    await log(tx, 'count_finished', `Inventory count ${count.id}${missed.length ? `: ${missed.length} not counted` : ''}`);
    return { id: count.id, notCounted: missed.length };
  });
}

/** The open count with its latest entry per medication, or null. */
export async function getOpenCount(db) {
  const count = await db.getFirstAsync('SELECT * FROM inventory_counts WHERE finished_at IS NULL');
  if (!count) return null;
  return { ...count, lines: (await linesOf(db, count.id)).filter((l) => l.result !== 'Counted again') };
}

export async function listFinishedCounts(db) {
  return db.getAllAsync(
    `SELECT c.*, SUM(result IN ('Matches', 'Short', 'Over')) AS counted, SUM(result IN ('Short', 'Over')) AS differences,
            SUM(result = 'Not counted') AS not_counted
     FROM inventory_counts c JOIN (SELECT l.count_id, ${RESULT_SQL} AS result FROM inventory_count_lines l) r ON r.count_id = c.id
     WHERE c.finished_at IS NOT NULL GROUP BY c.id ORDER BY c.id DESC LIMIT 50`
  );
}

export async function getFinishedCount(db, id) {
  const count = await db.getFirstAsync('SELECT * FROM inventory_counts WHERE id = ? AND finished_at IS NOT NULL', [Number(id)]);
  if (!count) throw new Error('Finish this inventory count first.');
  return { ...count, lines: await linesOf(db, count.id) };
}

/** Latest count of each medication, by medication ID. */
export async function lastCounts(db) {
  const rows = await db.getAllAsync(
    'SELECT * FROM inventory_count_lines WHERE id IN (SELECT MAX(id) FROM inventory_count_lines WHERE counted IS NOT NULL GROUP BY medication_id)'
  );
  return new Map(rows.map((r) => [r.medication_id, r]));
}
