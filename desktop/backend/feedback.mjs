// Wishlist and problem reports for the developer. Kept on this computer until a member emails or exports them.
export const FEEDBACK_KINDS = { idea: 'Wish List', recommend: 'Recommended Add', problem: 'Problem' };
export const FEEDBACK_AREAS = ['General', 'Hub', 'Check Out', 'Return', 'Outstanding', 'Stock', 'Inventory Count', 'Ledger', 'Scan', 'Phone Scanner', 'ID Sign-In', 'Reports and Email'];
const MAX_LENGTH = 2000;

export async function addFeedback(db, { kind, area, details } = {}, { by, version }) {
  const text = String(details || '').trim();
  if (!Object.hasOwn(FEEDBACK_KINDS, kind)) throw new Error('Choose Wish List, Recommended Add or Problem.');
  if (!FEEDBACK_AREAS.includes(area)) throw new Error('Choose which part of the app this is about.');
  if (!text) throw new Error('Describe it first.');
  if (text.length > MAX_LENGTH) throw new Error(`Keep it under ${MAX_LENGTH} characters.`);
  const r = await db.runAsync('INSERT INTO feedback (kind, area, details, submitted_by, app_version) VALUES (?,?,?,?,?)', [kind, area, text, by, version]);
  return { id: r.lastInsertRowId };
}

export const listFeedback = (db) => db.getAllAsync('SELECT * FROM feedback ORDER BY id DESC');

export async function deleteFeedback(db, id, { log }) {
  return db.withExclusiveTransactionAsync(async (tx) => {
    const row = await tx.getFirstAsync('SELECT * FROM feedback WHERE id = ?', [Number(id)]);
    if (!row) throw new Error('This feedback was already deleted.');
    await tx.runAsync('DELETE FROM feedback WHERE id = ?', [row.id]);
    await log(tx, 'feedback_deleted', `${FEEDBACK_KINDS[row.kind]} ${row.id} by ${row.submitted_by}`);
    return { ok: true };
  });
}
