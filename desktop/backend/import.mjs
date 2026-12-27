// Reads a file of medications that were already scanned (a stock export or a plain list of barcodes),
// matches it to drugs and stock on hand, and adds the lines the member picked.
import { isIdBarcode } from '../core/idcard.js';
import { hasValidCheckDigit, parseGs1, productKeys } from '../core/ndc.js';
import { addMedication, inferStockUnit } from './db.mjs';

export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 5000;

const HEADERS = {
  name: ['name', 'medication', 'drug', 'drugname'],
  brand_name: ['brandname', 'brand'],
  generic_name: ['genericname', 'generic'],
  strength: ['dose', 'strength'],
  quantity: ['quantity', 'qty', 'count'],
  expiry_date: ['expiration', 'expirationdate', 'expiry', 'expirydate', 'expires', 'exp', 'expdate'],
  ndc: ['ndc', 'ndccode', 'ndcnumber'],
  barcode: ['barcode', 'barcodes', 'code', 'upc', 'gtin', 'scan', 'scannedcode', 'barcodevalue', 'content', 'value', 'text', 'data', 'result'],
  dosage_form: ['dosageform', 'form'],
  route: ['route'],
  labeler: ['labeler', 'manufacturer'],
  package_description: ['packagedescription'],
  stock_unit: ['stockunit', 'unit', 'units'],
  lot_number: ['lotnumber', 'lot', 'lotno', 'batch'],
  location: ['location', 'storagelocation'],
  notes: ['notes'],
  quantity_quarantined: ['quantityquarantined'],
};
const COLUMN_OF = new Map(Object.entries(HEADERS).flatMap(([col, names]) => names.map((n) => [n, col])));
const plain = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** File bytes to text. Excel saves CSV as UTF-8, UTF-16 or the Windows code page depending on the menu used. */
export function decodeImportFile(bytes) {
  if (bytes.length > MAX_IMPORT_BYTES) throw new Error('This file is larger than 5 MB. Split it and import the parts.');
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) throw new Error('This is an Excel workbook. In Excel, use Save As → CSV UTF-8, then import that file.');
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  const text = new TextDecoder('utf-8').decode(bytes);
  if (text.includes('\0')) throw new Error('This is not a CSV or text file.');
  return text.includes('\uFFFD') ? new TextDecoder('windows-1252').decode(bytes) : text;
}

/** Rows as { row, cells }, where row is the line number a person sees in the file. */
export function parseDelimited(content) {
  const text = String(content).replace(/^\uFEFF/, '');
  const first = text.split(/\r?\n/).find((l) => l.trim()) || '';
  const sep = ['\t', ';', ','].reduce((best, s) => (first.split(s).length > first.split(best).length ? s : best), ',');
  const rows = [];
  let cells = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let start = 1;
  const endRow = () => {
    cells.push(cell);
    if (cells.some((c) => c.trim())) rows.push({ row: start, cells: cells.map((c) => c.trim()) });
    cells = [];
    cell = '';
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n') line += 1;
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') { cell += '"'; i += 1; } else quoted = false;
    } else if (ch === '"' && !cell.trim()) { quoted = true; cell = ''; }
    else if (ch === sep) { cells.push(cell); cell = ''; }
    else if (ch === '\n') { endRow(); start = line; }
    else if (ch !== '\r') cell += ch;
  }
  if (quoted) throw new Error(`Row ${start} has an opening quote that is never closed. Fix the file and try again.`);
  endRow();
  return rows;
}

/** YYYY-MM-DD, or null when the text is not a date. Slashed dates are US order; a month alone means its last day. */
export function parseExpiry(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  let y; let m; let d;
  let p = s.match(/^(\d{4})[-/](\d{1,2})(?:[-/](\d{1,2}))?(?:[T ].*)?$/);
  if (p) [, y, m, d] = p;
  else if ((p = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4}|\d{2})$/))) [, m, d, y] = p;
  else if ((p = s.match(/^(\d{1,2})[-/](\d{4})$/))) [, m, y] = p;
  else return null;
  y = Number(y) + (y.length === 2 ? 2000 : 0);
  m = Number(m);
  if (m < 1 || m > 12) return null;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  d = d ? Number(d) : last;
  if (d < 1 || d > last) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** { records, hasQuantity } from the file text. Throws when the file as a whole cannot be used. */
export function readRecords(content) {
  // A license barcode spans many lines, so it could not be picked out row by row
  if (/ANSI \d{6}|AAMVA/.test(content)) throw new Error('This file contains a scan of an ID card. Remove it, then import again.');
  const rows = parseDelimited(content);
  if (!rows.length) throw new Error('This file is empty.');

  const header = rows[0].cells.map(plain);
  if (header.some((h) => ['eventid', 'checkoutid', 'loggedat', 'codetype', 'countid'].includes(h))) {
    throw new Error('This export is a history, count, check-out or saved-barcode list, not stock. Use Export CSV on the On-Hand Stock tab.');
  }
  const columns = header.map((h) => COLUMN_OF.get(h));
  const hasHeader = ['name', 'brand_name', 'generic_name', 'ndc', 'barcode'].some((c) => columns.includes(c));
  if (!hasHeader && rows[0].cells.length > 1 && !/\d/.test(rows[0].cells.join(''))) {
    throw new Error('No Name, NDC or Barcode column was found in this file.');
  }
  const body = hasHeader ? rows.slice(1) : rows;
  if (!body.length) throw new Error('This file has column names but no medications.');
  if (body.length > MAX_IMPORT_ROWS) throw new Error(`This file has ${body.length} rows. Import up to ${MAX_IMPORT_ROWS} at a time.`);

  const looksLikeCode = (c) => (/^[\d-]{8,14}$/.test(c) && !/^\d{4}-\d\d-\d\d$/.test(c)) || Boolean(parseGs1(c));
  const records = body.map(({ row, cells }) => {
    if (cells.some(isIdBarcode)) return { row, isId: true };
    if (!hasHeader) {
      const r = { row, barcode: cells.find(looksLikeCode) || cells[0] };
      if (cells.length === 2 && cells[0] === r.barcode && /^\d{1,5}$/.test(cells[1])) r.quantity = cells[1];
      return r;
    }
    const r = { row };
    // Exports put ' before = + - @ so a spreadsheet does not run it
    columns.forEach((col, i) => { if (col && !r[col]) r[col] = (cells[i] || '').replace(/^'(?=[=+\-@])/, ''); });
    return r;
  });
  return { records, hasQuantity: hasHeader ? columns.includes('quantity') : records.some((r) => r.quantity !== undefined) };
}

// NDC keys when both sides have one, otherwise name and strength
function drugId(m) {
  const keys = productKeys(m.ndc);
  const names = [m.brand_name, m.generic_name].map(plain).filter(Boolean);
  return { keys: keys.length ? keys : productKeys(m.barcode), names, strength: plain(m.strength) };
}
function sameDrug(a, b) {
  if (a.keys.length && b.keys.length) return a.keys.some((k) => b.keys.includes(k));
  return a.strength === b.strength && a.names.some((n) => b.names.includes(n));
}
const agrees = (a, b) => plain(a) === plain(b);
const compatible = (a, b) => !plain(a) || !plain(b) || agrees(a, b);

/**
 * Stock on hand that a line may already be. `exact` is the same drug, lot, expiry and (when given) location,
 * so its quantity can be added to. Otherwise a lot or date is missing on one side and a person has to decide.
 */
function findInStock(line, stock) {
  const id = drugId(line);
  const same = stock.filter((s) => sameDrug(id, s.drugId) && compatible(line.location, s.location));
  const exact = same.find((s) => agrees(s.lot_number, line.lot_number) && agrees(s.expiry_date, line.expiry_date));
  const match = exact || same.find((s) => compatible(s.lot_number, line.lot_number) && compatible(s.expiry_date, line.expiry_date));
  return match ? { id: match.id, quantity: match.quantity, stock_unit: match.stock_unit, lot_number: match.lot_number, exact: Boolean(exact) } : null;
}
const loadStock = async (db) => (await db.getAllAsync('SELECT * FROM medications ORDER BY id')).map((m) => ({ ...m, drugId: drugId(m) }));

const DRUG_FIELDS = ['ndc', 'brand_name', 'generic_name', 'strength', 'dosage_form', 'route', 'labeler', 'package_description', 'lot_number', 'expiry_date', 'location'];

/** What an import would do, without changing anything. `lookup(code)` resolves to a drug record or null. */
export async function previewImport(db, content, { lookup }) {
  const { records, hasQuantity } = readRecords(content);
  const stock = await loadStock(db);
  const lines = [];
  const problems = [];
  const found = new Map();
  const packages = new Set();
  let repeated = 0;

  for (const r of records) {
    const code = r.barcode || r.ndc || '';
    const fileName = r.name || r.brand_name || r.generic_name || '';
    const fail = (message) => problems.push({ row: r.row, item: fileName || code.slice(0, 40), message });
    if (r.isId) { problems.push({ row: r.row, item: 'ID card', message: 'ID cards are not imported.' }); continue; }
    if (!code && !fileName) { fail('No name, NDC or barcode.'); continue; }
    if ([r.barcode, r.ndc].some((c) => /^\d(\.\d+)?e\+?\d+$/i.test(c || ''))) {
      fail('The spreadsheet shortened this barcode. Format the column as Text and export it again.');
      continue;
    }
    if (hasQuantity && !/^\d{1,7}(\.0+)?$/.test(r.quantity || '')) { fail(`Quantity must be a whole number${r.quantity ? `, not "${r.quantity.slice(0, 20)}"` : ''}.`); continue; }
    const quantity = hasQuantity ? Number(r.quantity) : 1;
    if (!quantity) { fail('Quantity is 0, so there is nothing to add.'); continue; }
    const expiry = parseExpiry(r.expiry_date);
    if (expiry === null) { fail(`Expiration "${r.expiry_date.slice(0, 20)}" is not a date. Use YYYY-MM-DD or MM/DD/YYYY.`); continue; }

    const gs1 = parseGs1(code);
    // The same serial number is the same package, scanned twice
    if (gs1 && gs1.serial && !hasQuantity) {
      const pack = `${gs1.gtin}|${gs1.serial}`;
      if (packages.has(pack)) { repeated += 1; continue; }
      packages.add(pack);
    }

    let drug = null;
    if (code) {
      if (!found.has(code)) found.set(code, await lookup(code));
      drug = found.get(code);
      const digits = /^\d+$/.test(code) ? code.length : 0;
      const fromSaved = drug && drug.saved; // a code this pharmacy registered itself can have any shape
      if (!fromSaved && digits >= 12 && digits <= 14 && !hasValidCheckDigit(code)) { fail('A digit is wrong in this barcode. Scan it again.'); continue; }
      if (!fromSaved && !fileName && (digits === 8 || digits === 9)) {
        fail('This number is too short to be sure of. A spreadsheet may have dropped its leading zeros; use the full barcode or an NDC with hyphens.');
        continue;
      }
    }
    if (!drug && !fileName) { fail('Not found in saved barcodes, stock or the FDA directory. Add it by hand, or add a Name column.'); continue; }

    const m = { barcode: gs1 ? gs1.gtin : r.barcode || (drug && drug.saved ? code : ''), notes: r.notes || '' };
    for (const f of DRUG_FIELDS) m[f] = r[f] || (drug && drug[f]) || '';
    const maker = Boolean(gs1) || /^\d{12,14}$/.test(code) || !r.barcode;
    const savedLot = Boolean(drug && drug.lot_number);
    if (drug && (maker || (savedLot && r.lot_number && !agrees(r.lot_number, drug.lot_number)))) {
      // A manufacturer's code is the same on every lot, so a lot remembered with it may not be the one scanned
      for (const f of ['lot_number', 'expiry_date', 'location']) m[f] = r[f] || '';
    }
    // A name in the file wins; the lookup only fills what the file leaves out
    if (fileName) {
      m.brand_name = r.brand_name || (r.generic_name ? '' : r.name);
      m.generic_name = r.generic_name || (drug && drug.generic_name) || '';
    }
    m.lot_number = r.lot_number || (gs1 && gs1.lot_number) || m.lot_number;
    m.expiry_date = expiry || (gs1 && gs1.expiry_date) || m.expiry_date;

    const inStock = findInStock(m, stock);
    const fileUnit = r.stock_unit || (drug && drug.stock_unit) || '';
    m.stock_unit = fileUnit || (inStock && inStock.exact && inStock.stock_unit) || inferStockUnit(m.dosage_form, m.package_description);
    if (inStock && inStock.exact && !agrees(m.stock_unit, inStock.stock_unit)) {
      fail(`Stock counts this lot in ${inStock.stock_unit}, but the file says ${m.stock_unit}.`);
      continue;
    }

    const notes = [];
    if (/^\d{10}$/.test(code) && !fileName) notes.push('Check the name: a spreadsheet can drop a leading zero from a 10-digit number.');
    if (Number(r.quantity_quarantined) > 0) notes.push(`${r.quantity_quarantined} quarantined not included.`);

    if (savedLot && !r.lot_number && !gs1 && m.lot_number) notes.push('Lot and expiry come from the saved barcode. Check them against the package.');

    const id = drugId(m);
    const twin = lines.find((l) => sameDrug(id, l.drugId) && ['lot_number', 'expiry_date', 'location', 'stock_unit'].every((f) => agrees(l.med[f], m[f])));
    if (twin) {
      twin.quantity += quantity;
      twin.rows.push(r.row);
    } else {
      lines.push({ index: lines.length, rows: [r.row], quantity, med: m, inStock, notes, drugId: id });
    }
  }
  return { hasQuantity, rowCount: records.length, repeated, lines, problems };
}

/**
 * Adds the picked lines in one transaction: all of them or none. picks: [{ index, quantity, stock_unit }].
 * `log(tx, detail)` records each change in the same transaction.
 */
export async function applyImport(db, plan, picks, { filename, log }) {
  if (!Array.isArray(picks) || !picks.length) throw new Error('Tick at least one medication to import.');
  const chosen = picks.map((p) => {
    const line = plan.lines[p.index];
    if (!line) throw new Error('This list is out of date. Open the file again.');
    const quantity = Number(p.quantity);
    const name = line.med.brand_name || line.med.generic_name || line.med.ndc;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 9999999) throw new Error(`Enter a whole number of 1 or more for ${name}.`);
    return { line, quantity, name, unit: String(p.stock_unit || '').trim().slice(0, 40) || line.med.stock_unit };
  });
  if (new Set(chosen.map((c) => c.line)).size !== chosen.length) throw new Error('This list is out of date. Open the file again.');

  return db.withExclusiveTransactionAsync(async (tx) => {
    const stock = await loadStock(tx);
    let added = 0;
    let increased = 0;
    for (const { line, quantity, name, unit } of chosen) {
      const now = findInStock(line.med, stock);
      const before = line.inStock;
      if ((now && now.id) !== (before && before.id) || (now && now.exact) !== (before && before.exact)) {
        throw new Error(`Stock of ${name} changed after this list was opened. Open the file again.`);
      }
      const label = `${[name, line.med.strength].filter(Boolean).join(' ')}, lot ${line.med.lot_number || 'N/A'}`;
      if (now && now.exact) {
        const { quantity: had } = await tx.getFirstAsync('SELECT quantity FROM medications WHERE id = ?', [now.id]);
        await tx.runAsync("UPDATE medications SET quantity = quantity + ?, updated_at = datetime('now') WHERE id = ?", [quantity, now.id]);
        await log(tx, `${label}: quantity ${had} → ${had + quantity} from ${filename}`);
        increased += 1;
      } else {
        await addMedication(tx, { ...line.med, quantity, stock_unit: unit });
        await log(tx, `${label}: ${quantity} ${unit} from ${filename}`);
        added += 1;
      }
    }
    return { added, increased };
  });
}
