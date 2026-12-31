import fs from 'node:fs';
import path from 'node:path';
import { listMedications, listLocalCodes } from './db.mjs';
import { getFinishedCount, lastCounts } from './count.mjs';
import { listOutstandingCheckouts, listInventoryEvents } from '../core/ledger.js';
import { FEEDBACK_KINDS, listFeedback } from './feedback.mjs';
import { localDate, toLocalTime } from '../core/time.js';

export const esc = (v) => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@]/.test(s)) s = "'" + s; // neutralize spreadsheet formula injection
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

// Every medication export starts with Name, Dose, Quantity, Expiration. The detail columns follow.
export const BALANCES_COLUMNS = [
  'Name', 'Dose', 'Quantity', 'Expiration',
  'id', 'ndc', 'barcode', 'brand_name', 'generic_name', 'dosage_form',
  'route', 'labeler', 'package_description', 'stock_unit',
  'quantity_quarantined', 'lot_number', 'location', 'notes', 'updated_at',
  'last_counted_quantity', 'last_counted_by', 'last_counted_at',
];

export const COUNT_COLUMNS = [
  'Name', 'Dose', 'Quantity', 'Expiration',
  'lot_number', 'stock_unit', 'quantity_on_record', 'difference', 'result', 'stock_corrected', 'counted_by', 'id_check', 'counted_at',
  'note', 'ndc', 'location', 'count_id', 'started_by', 'started_at', 'finished_by', 'finished_at',
];

export const MOVEMENT_COLUMNS = [
  'Name', 'Dose', 'Quantity', 'Expiration',
  'event_id', 'checkout_id', 'checkout_line_id', 'event_type',
  'product_id', 'lot_number', 'stock_unit', 'source_location',
  'destination_location', 'person_or_team', 'disposition', 'reason', 'recorded_by',
  'event_timestamp', 'expected_return_date', 'notes', 'received_by',
];

export const OUTSTANDING_COLUMNS = [
  'Name', 'Dose', 'Quantity', 'Expiration',
  'checkout_id', 'checkout_line_id', 'lot_number', 'stock_unit',
  'quantity_checked_out', 'usable_quantity_returned', 'quarantined_quantity_returned',
  'quantity_consumed', 'quantity_wasted_or_lost',
  'person_or_team', 'destination', 'issued_at', 'expected_return_date', 'status', 'overdue',
];

export const LOCAL_CODES_COLUMNS = [
  'id', 'code_value', 'code_type', 'label', 'medication_id', 'brand_name', 'generic_name',
  'ndc', 'strength', 'dosage_form', 'route', 'labeler', 'stock_unit', 'lot_number',
  'expiry_date', 'location', 'notes', 'created_at', 'updated_at',
];

// Stored in UTC, written to reports in East Africa Time
const TIME_COLUMNS = new Set([
  'updated_at', 'created_at', 'last_counted_at', 'counted_at', 'started_at', 'finished_at', 'event_timestamp', 'issued_at', 'logged_at', 'submitted_at',
]);

export function buildCsv(columns, rows) {
  return [
    columns.join(','),
    ...rows.map((r) => columns.map((col) => esc(TIME_COLUMNS.has(col) ? toLocalTime(r[col]) : r[col])).join(',')),
  ].join('\r\n');
}

export async function buildInventoryBalancesCsv(db) {
  const meds = await listMedications(db, '');
  if (!meds.length) throw new Error('Inventory is empty.');

  const qRows = await db.getAllAsync(
    "SELECT medication_id, SUM(quantity) as q_sum FROM quarantine_stock WHERE status = 'quarantined' AND quantity > 0 GROUP BY medication_id"
  );
  const qMap = {};
  qRows.forEach((r) => {
    qMap[r.medication_id] = Number(r.q_sum || 0);
  });

  const counts = await lastCounts(db);
  const counted = (m) => counts.get(m.id) || {};
  const rows = meds.map((m) => ({
    Name: m.brand_name || m.generic_name || m.ndc || `Med #${m.id}`,
    Dose: m.strength,
    Quantity: m.quantity,
    Expiration: m.expiry_date,
    id: m.id,
    ndc: m.ndc,
    barcode: m.barcode,
    brand_name: m.brand_name,
    generic_name: m.generic_name,
    dosage_form: m.dosage_form,
    route: m.route,
    labeler: m.labeler,
    package_description: m.package_description,
    stock_unit: m.stock_unit || 'tablets',
    quantity_quarantined: qMap[m.id] || 0,
    lot_number: m.lot_number,
    location: m.location,
    notes: m.notes,
    updated_at: m.updated_at,
    last_counted_quantity: counted(m).counted,
    last_counted_by: counted(m).counted_by,
    last_counted_at: counted(m).counted_at,
  }));

  const stamp = localDate();
  return {
    defaultFilename: `inventory-balances-${stamp}.csv`,
    rowCount: rows.length,
    content: '\uFEFF' + buildCsv(BALANCES_COLUMNS, rows),
  };
}

const ID_CHECK = { chip: 'ID read by card reader', camera: 'ID scanned', phone: 'ID scanned by phone', phone_nfc: 'ID tapped on phone', phone_nfc_typed: 'ID tapped on phone, name not checked', phone_text: 'Printed name, barcode not read', typed: 'Typed, ID not scanned' };

export async function buildInventoryCountCsv(db, { countId } = {}) {
  const count = await getFinishedCount(db, countId);
  const rows = count.lines.map((l) => ({
    Name: l.name,
    Dose: l.strength,
    Quantity: l.counted,
    Expiration: l.expiry_date,
    lot_number: l.lot_number,
    stock_unit: l.stock_unit,
    quantity_on_record: l.expected,
    // As text, or the formula guard would put a quote before every minus sign
    difference: l.counted === null ? '' : `${Math.abs(l.counted - l.expected)}${l.counted < l.expected ? ' short' : l.counted > l.expected ? ' over' : ''}`,
    result: l.result,
    stock_corrected: l.corrected ? 'yes' : '',
    counted_by: l.counted_by,
    id_check: ID_CHECK[l.method] || '',
    counted_at: l.counted_at,
    note: l.note,
    ndc: l.ndc,
    location: l.location,
    count_id: count.id,
    started_by: count.started_by,
    started_at: count.started_at,
    finished_by: count.finished_by,
    finished_at: count.finished_at,
  }));
  return {
    defaultFilename: `inventory-count-${count.id}-${toLocalTime(count.finished_at).slice(0, 10)}.csv`,
    rowCount: rows.length,
    content: '\uFEFF' + buildCsv(COUNT_COLUMNS, rows),
  };
}

export async function buildMovementHistoryCsv(db, filters = {}) {
  const events = await listInventoryEvents(db, { limit: 5000, ...filters });
  if (!events.length) throw new Error('No movement events found to export.');

  const checkouts = await db.getAllAsync('SELECT checkout_id, expected_return_date, received_by FROM checkouts');
  const coMap = {};
  checkouts.forEach((c) => {
    coMap[c.checkout_id] = c;
  });

  const rows = events.map((e) => ({
    Name: e.brand_name || e.generic_name || `Med #${e.medication_id}`,
    Dose: e.strength || '',
    Quantity: e.quantity,
    Expiration: e.expiry_date || '',
    event_id: e.event_id,
    checkout_id: e.checkout_id || 'N/A',
    checkout_line_id: e.checkout_line_id || 'N/A',
    event_type: e.event_type,
    product_id: e.ndc || String(e.medication_id),
    lot_number: e.lot_number || '',
    stock_unit: e.stock_unit,
    source_location: e.source_location || '',
    destination_location: e.destination_location || '',
    person_or_team: e.person_or_team || '',
    disposition: e.disposition || '',
    reason: e.reason || '',
    recorded_by: e.recorded_by,
    event_timestamp: e.event_timestamp,
    expected_return_date: (coMap[e.checkout_id] || {}).expected_return_date || '',
    notes: e.notes || '',
    received_by: (e.event_type === 'checkout' && (coMap[e.checkout_id] || {}).received_by) || '',
  }));

  const stamp = localDate();
  return {
    defaultFilename: `medication-movement-history-${stamp}.csv`,
    rowCount: rows.length,
    content: '\uFEFF' + buildCsv(MOVEMENT_COLUMNS, rows),
  };
}

export async function buildOutstandingCheckoutsCsv(db) {
  const outstanding = await listOutstandingCheckouts(db, '');
  if (!outstanding.length) throw new Error('No outstanding checkouts found.');

  const rows = outstanding.map((o) => ({
    Name: o.brand_name || o.generic_name || `Med #${o.medication_id}`,
    Dose: o.strength || '',
    Quantity: o.outstanding, // still outstanding
    Expiration: o.expiry_date || '',
    checkout_id: o.checkout_id,
    checkout_line_id: o.line_id,
    lot_number: o.lot_number || '',
    stock_unit: o.stock_unit,
    quantity_checked_out: o.checked_out,
    usable_quantity_returned: o.returned_usable,
    quarantined_quantity_returned: o.returned_quarantine,
    quantity_consumed: o.consumed,
    quantity_wasted_or_lost: o.wasted_lost,
    person_or_team: o.person_or_team,
    destination: o.destination || '',
    issued_at: o.created_at,
    expected_return_date: o.expected_return_date || '',
    status: o.status,
    overdue: o.is_overdue ? 'YES' : 'NO',
  }));

  const stamp = localDate();
  return {
    defaultFilename: `outstanding-checkouts-${stamp}.csv`,
    rowCount: rows.length,
    content: '\uFEFF' + buildCsv(OUTSTANDING_COLUMNS, rows),
  };
}

export async function buildLocalCodesCsv(db) {
  const codes = await listLocalCodes(db, '');
  if (!codes.length) throw new Error('No local QR codes or custom barcodes stored yet.');

  const rows = codes.map((r) => ({
    id: r.id,
    code_value: r.code_value,
    code_type: r.code_type,
    label: r.label || '',
    medication_id: r.medication_id || '',
    brand_name: r.brand_name || '',
    generic_name: r.generic_name || '',
    ndc: r.ndc || '',
    strength: r.strength || '',
    dosage_form: r.dosage_form || '',
    route: r.route || '',
    labeler: r.labeler || '',
    stock_unit: r.stock_unit || 'tablets',
    lot_number: r.lot_number || '',
    expiry_date: r.expiry_date || '',
    location: r.location || '',
    notes: r.notes || '',
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));

  const stamp = localDate();
  return {
    defaultFilename: `local-qr-barcodes-${stamp}.csv`,
    rowCount: rows.length,
    content: '\uFEFF' + buildCsv(LOCAL_CODES_COLUMNS, rows),
  };
}

export const CUSTODY_COLUMNS = ['logged_at', 'action', 'member_name', 'member_rank', 'id_last4', 'method', 'detail'];

export async function buildCustodyLogCsv(db) {
  const rows = await db.getAllAsync('SELECT * FROM custody_log ORDER BY id DESC');
  if (!rows.length) throw new Error('Nobody has signed in yet.');
  return {
    defaultFilename: `id-sign-in-log-${localDate()}.csv`,
    rowCount: rows.length,
    content: '\uFEFF' + buildCsv(CUSTODY_COLUMNS, rows),
  };
}

export const FEEDBACK_COLUMNS = ['id', 'type', 'area', 'details', 'submitted_by', 'submitted_at', 'app_version'];

export async function buildFeedbackCsv(db) {
  const rows = (await listFeedback(db)).map((f) => ({ ...f, type: FEEDBACK_KINDS[f.kind] }));
  if (!rows.length) throw new Error('No feedback has been saved yet.');
  return {
    defaultFilename: `medinventory-feedback-${localDate()}.csv`,
    rowCount: rows.length,
    content: '\uFEFF' + buildCsv(FEEDBACK_COLUMNS, rows),
  };
}

export function writeCsvFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return { ok: true, path: filePath, bytes: Buffer.byteLength(content, 'utf8') };
}
