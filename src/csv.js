import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { getDb, listMedications } from './db';
import { listOutstandingCheckouts, listInventoryEvents } from './ledger';
import { localDate, toLocalTime } from './time';

const esc = (v) => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@]/.test(s)) s = "'" + s; // neutralize spreadsheet formula injection
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

// 1. Inventory Balances (Existing + enriched)
// Every medication export starts with Name, Dose, Quantity, Expiration. The detail columns follow.
const BALANCES_COLUMNS = [
  'Name', 'Dose', 'Quantity', 'Expiration',
  'id', 'ndc', 'barcode', 'brand_name', 'generic_name', 'dosage_form',
  'route', 'labeler', 'package_description', 'stock_unit',
  'quantity_quarantined', 'lot_number', 'location', 'notes', 'updated_at'
];

// 2. Medication Movement History
const MOVEMENT_COLUMNS = [
  'Name', 'Dose', 'Quantity', 'Expiration',
  'event_id', 'checkout_id', 'checkout_line_id', 'event_type',
  'product_id', 'lot_number', 'stock_unit', 'source_location',
  'destination_location', 'person_or_team', 'disposition', 'reason', 'recorded_by',
  'event_timestamp', 'expected_return_date', 'notes'
];

// 3. Current Outstanding Check-Outs
const OUTSTANDING_COLUMNS = [
  'Name', 'Dose', 'Quantity', 'Expiration',
  'checkout_id', 'checkout_line_id', 'lot_number', 'stock_unit',
  'quantity_checked_out', 'usable_quantity_returned', 'quarantined_quantity_returned',
  'quantity_consumed', 'quantity_wasted_or_lost',
  'person_or_team', 'destination', 'issued_at', 'expected_return_date', 'status', 'overdue'
];

// Stored in UTC, written to reports in East Africa Time
const TIME_COLUMNS = new Set(['updated_at', 'event_timestamp', 'issued_at']);

function buildCsv(columns, rows) {
  return [
    columns.join(','),
    ...rows.map(r => columns.map(c => esc(TIME_COLUMNS.has(c) ? toLocalTime(r[c]) : r[c])).join(','))
  ].join('\r\n');
}

export async function exportInventoryBalancesCsv() {
  const db = await getDb();
  const meds = await listMedications('');
  if (!meds.length) throw new Error('Inventory is empty.');

  // Fetch quarantined tallies
  const qRows = await db.getAllAsync(`SELECT medication_id, SUM(quantity) as q_sum FROM quarantine_stock WHERE status = 'quarantined' GROUP BY medication_id`);
  const qMap = {};
  qRows.forEach(r => { qMap[r.medication_id] = r.q_sum; });

  const rows = meds.map(m => ({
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
  }));

  const stamp = localDate();
  const uri = `${FileSystem.cacheDirectory}inventory-balances-${stamp}.csv`;
  await FileSystem.writeAsStringAsync(uri, '\uFEFF' + buildCsv(BALANCES_COLUMNS, rows), { encoding: FileSystem.EncodingType.UTF8 });
  await shareFile(uri, 'Export Inventory Balances');
  return uri;
}

export async function exportMovementHistoryCsv(filters = {}) {
  const db = await getDb();
  const events = await listInventoryEvents(db, { limit: 2000, ...filters });
  if (!events.length) throw new Error('No movement events found to export.');

  // Join checkouts for expected_return_date if applicable
  const checkouts = await db.getAllAsync('SELECT checkout_id, expected_return_date FROM checkouts');
  const coMap = {};
  checkouts.forEach(c => { coMap[c.checkout_id] = c.expected_return_date; });

  const rows = events.map(e => ({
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
    expected_return_date: (e.checkout_id && coMap[e.checkout_id]) || '',
    notes: e.notes || '',
  }));

  const stamp = localDate();
  const uri = `${FileSystem.cacheDirectory}medication-movement-history-${stamp}.csv`;
  await FileSystem.writeAsStringAsync(uri, '\uFEFF' + buildCsv(MOVEMENT_COLUMNS, rows), { encoding: FileSystem.EncodingType.UTF8 });
  await shareFile(uri, 'Export Movement History');
  return uri;
}

export async function exportOutstandingCheckoutsCsv() {
  const db = await getDb();
  const outstanding = await listOutstandingCheckouts(db, '');
  if (!outstanding.length) throw new Error('No outstanding checkouts found.');

  const rows = outstanding.map(o => ({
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
  const uri = `${FileSystem.cacheDirectory}outstanding-checkouts-${stamp}.csv`;
  await FileSystem.writeAsStringAsync(uri, '\uFEFF' + buildCsv(OUTSTANDING_COLUMNS, rows), { encoding: FileSystem.EncodingType.UTF8 });
  await shareFile(uri, 'Export Outstanding Checkouts');
  return uri;
}

async function shareFile(uri, dialogTitle) {
  if (!(await Sharing.isAvailableAsync())) {
    throw new Error('Sharing is not available on this device.');
  }
  await Sharing.shareAsync(uri, {
    mimeType: 'text/csv',
    dialogTitle,
    UTI: 'public.comma-separated-values-text'
  });
}

// Preserve backwards-compatible default export
export const exportAndShareCsv = exportInventoryBalancesCsv;
