import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const initSqlJs = require('sql.js');

let sqlJsPromise = null;

function getSqlJs() {
  if (!sqlJsPromise) {
    const wasmPath = require.resolve('sql.js/dist/sql-wasm.wasm');
    const wasmBinary = fs.readFileSync(wasmPath);
    sqlJsPromise = initSqlJs({ wasmBinary });
  }
  return sqlJsPromise;
}

function sanitizeParams(params = []) {
  if (!Array.isArray(params)) return [];
  return params.map((v) => {
    if (v === undefined) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return v;
  });
}

export function inferStockUnit(dosageForm = '', packageDesc = '') {
  const text = `${dosageForm} ${packageDesc}`.toLowerCase();
  if (text.includes('tablet') || text.includes('tab')) return 'tablets';
  if (text.includes('capsule') || text.includes('cap')) return 'capsules';
  if (text.includes('vial')) return 'vials';
  if (text.includes('ampule') || text.includes('ampoule')) return 'ampules';
  if (text.includes('bottle')) return 'bottles';
  if (text.includes('syringe')) return 'syringes';
  if (text.includes('inhaler')) return 'inhalers';
  if (text.includes('patch')) return 'patches';
  if (text.includes('ml') || text.includes('liquid') || text.includes('suspension') || text.includes('solution')) return 'mL';
  return 'each';
}

const SCHEMA_SQL = `
  PRAGMA foreign_keys = ON;

  -- Core medications catalogue & on-hand physical stock
  CREATE TABLE IF NOT EXISTS medications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ndc TEXT NOT NULL,
    barcode TEXT,
    brand_name TEXT,
    generic_name TEXT,
    labeler TEXT,
    dosage_form TEXT,
    route TEXT,
    strength TEXT,
    package_description TEXT,
    quantity INTEGER NOT NULL DEFAULT 1,
    lot_number TEXT,
    expiry_date TEXT,
    location TEXT,
    notes TEXT,
    stock_unit TEXT NOT NULL DEFAULT 'tablets',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_med_ndc ON medications(ndc);
  CREATE INDEX IF NOT EXISTS idx_med_barcode ON medications(barcode);

  -- Check-out Headers
  CREATE TABLE IF NOT EXISTS checkouts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    checkout_id TEXT UNIQUE NOT NULL,
    person_or_team TEXT NOT NULL,
    destination TEXT,
    expected_return_date TEXT,
    issued_by TEXT NOT NULL DEFAULT 'Operator',
    status TEXT NOT NULL DEFAULT 'open',
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_checkouts_cid ON checkouts(checkout_id);
  CREATE INDEX IF NOT EXISTS idx_checkouts_status ON checkouts(status);

  -- Check-out Line Items
  CREATE TABLE IF NOT EXISTS checkout_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    line_id TEXT UNIQUE NOT NULL,
    checkout_id TEXT NOT NULL,
    medication_id INTEGER NOT NULL,
    lot_number TEXT,
    stock_unit TEXT NOT NULL DEFAULT 'tablets',
    quantity_checked_out INTEGER NOT NULL,
    source_location TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (checkout_id) REFERENCES checkouts(checkout_id)
  );
  CREATE INDEX IF NOT EXISTS idx_checkout_items_cid ON checkout_items(checkout_id);
  CREATE INDEX IF NOT EXISTS idx_checkout_items_mid ON checkout_items(medication_id);

  -- Append-only Inventory Event Ledger
  CREATE TABLE IF NOT EXISTS inventory_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT UNIQUE NOT NULL,
    operation_id TEXT UNIQUE NOT NULL,
    event_type TEXT NOT NULL,
    checkout_id TEXT,
    checkout_line_id TEXT,
    medication_id INTEGER NOT NULL,
    lot_number TEXT,
    stock_unit TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    source_location TEXT,
    destination_location TEXT,
    person_or_team TEXT,
    disposition TEXT,
    condition TEXT,
    reason TEXT,
    notes TEXT,
    recorded_by TEXT NOT NULL DEFAULT 'Operator',
    event_timestamp TEXT NOT NULL DEFAULT (datetime('now')),
    parent_event_id TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_events_cid ON inventory_events(checkout_id);
  CREATE INDEX IF NOT EXISTS idx_events_type ON inventory_events(event_type);
  CREATE INDEX IF NOT EXISTS idx_events_med ON inventory_events(medication_id);
  CREATE INDEX IF NOT EXISTS idx_events_time ON inventory_events(event_timestamp);

  -- Quarantined Stock Repository (physically held, non-usable)
  CREATE TABLE IF NOT EXISTS quarantine_stock (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    medication_id INTEGER NOT NULL,
    lot_number TEXT,
    stock_unit TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    location TEXT,
    condition TEXT,
    reason TEXT,
    received_by TEXT NOT NULL DEFAULT 'Operator',
    checkout_id TEXT,
    status TEXT NOT NULL DEFAULT 'quarantined',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_quarantine_med ON quarantine_stock(medication_id);
  CREATE INDEX IF NOT EXISTS idx_quarantine_status ON quarantine_stock(status);

  -- Locally Developed QR Codes & Custom Barcodes Registry (100% offline)
  CREATE TABLE IF NOT EXISTS local_codes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code_value TEXT UNIQUE NOT NULL,
    code_type TEXT NOT NULL DEFAULT 'qr',
    label TEXT,
    medication_id INTEGER,
    brand_name TEXT,
    generic_name TEXT,
    ndc TEXT,
    strength TEXT,
    dosage_form TEXT,
    route TEXT,
    labeler TEXT,
    stock_unit TEXT NOT NULL DEFAULT 'tablets',
    lot_number TEXT,
    expiry_date TEXT,
    location TEXT,
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (medication_id) REFERENCES medications(id) ON DELETE SET NULL
  );
  CREATE INDEX IF NOT EXISTS idx_local_codes_val ON local_codes(code_value);
  CREATE INDEX IF NOT EXISTS idx_local_codes_med ON local_codes(medication_id);

  -- Who signed in, and stock edits that have no ledger event. No ID images, barcodes or full ID numbers.
  CREATE TABLE IF NOT EXISTS custody_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL,
    detail TEXT,
    member_name TEXT NOT NULL,
    member_rank TEXT,
    id_last4 TEXT,
    method TEXT NOT NULL,
    logged_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Who a CAC belongs to, for sign-in by phone tap. A tap gives no name, so it is linked once.
  -- card_key is a one-way code made by the phone; the full DoD ID number is not stored.
  CREATE TABLE IF NOT EXISTS id_links (
    card_key TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    rank TEXT NOT NULL DEFAULT '',
    id_last4 TEXT NOT NULL DEFAULT '',
    verified INTEGER NOT NULL DEFAULT 0, -- 1: the name was read from an ID with the same last 4
    linked_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Inventory counts. Each line keeps the medication as it was when counted, so later edits do not change a finished count.
  CREATE TABLE IF NOT EXISTS inventory_counts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_by TEXT NOT NULL,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    finished_by TEXT,
    finished_at TEXT
  );
  CREATE TABLE IF NOT EXISTS inventory_count_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    count_id INTEGER NOT NULL,
    medication_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    strength TEXT,
    ndc TEXT,
    lot_number TEXT,
    expiry_date TEXT,
    location TEXT,
    stock_unit TEXT NOT NULL,
    expected INTEGER NOT NULL,
    counted INTEGER, -- NULL: not counted
    counted_by TEXT,
    method TEXT,
    corrected INTEGER NOT NULL DEFAULT 0,
    note TEXT,
    counted_at TEXT,
    FOREIGN KEY (count_id) REFERENCES inventory_counts(id)
  );
  CREATE INDEX IF NOT EXISTS idx_count_lines_count ON inventory_count_lines(count_id, medication_id);

  -- Ideas and problem reports for the developer
  CREATE TABLE IF NOT EXISTS feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    area TEXT NOT NULL,
    details TEXT NOT NULL,
    submitted_by TEXT NOT NULL,
    app_version TEXT NOT NULL,
    submitted_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`;

// Opens a bundled read-only SQLite database (e.g. the offline FDA NDC Directory).
// Kept separate from the inventory DB so it is never re-exported/persisted on every write.
export async function openReadOnlyDb(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const SQL = await getSqlJs();
  const rawDb = new SQL.Database(fs.readFileSync(filePath));
  const getFirst = (sql, params = []) => {
    const stmt = rawDb.prepare(sql);
    try {
      const clean = sanitizeParams(params);
      if (clean.length) stmt.bind(clean);
      return stmt.step() ? stmt.getAsObject() : null;
    } finally {
      stmt.free();
    }
  };
  return {
    filePath,
    async getFirstAsync(sql, params = []) {
      return getFirst(sql, params);
    },
    async getAllAsync(sql, params = []) {
      const stmt = rawDb.prepare(sql);
      const rows = [];
      try {
        const clean = sanitizeParams(params);
        if (clean.length) stmt.bind(clean);
        while (stmt.step()) rows.push(stmt.getAsObject());
        return rows;
      } finally {
        stmt.free();
      }
    },
    close() {
      rawDb.close();
    },
  };
}

export async function createDesktopDb(dbFilePath = ':memory:') {
  const SQL = await getSqlJs();
  const isMemory = !dbFilePath || dbFilePath === ':memory:';

  let rawDb;
  if (!isMemory) {
    fs.mkdirSync(path.dirname(dbFilePath), { recursive: true });
    if (fs.existsSync(dbFilePath)) {
      const existingBytes = fs.readFileSync(dbFilePath);
      rawDb = new SQL.Database(existingBytes);
    } else {
      rawDb = new SQL.Database();
    }
  } else {
    rawDb = new SQL.Database();
  }

  let inTransaction = false;
  let closed = false;
  let queue = Promise.resolve();

  function persistToDisk() {
    if (isMemory || closed) return;
    const data = Buffer.from(rawDb.export());
    const dir = path.dirname(dbFilePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${dbFilePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, data);
    try {
      fs.renameSync(tmpPath, dbFilePath);
    } catch {
      // Fallback on Windows if AV/indexer transiently locks target file
      fs.copyFileSync(tmpPath, dbFilePath);
      try { fs.unlinkSync(tmpPath); } catch {}
    }
  }

  function enqueue(fn) {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  }

  function execInternal(sql) {
    rawDb.exec(sql);
    if (!inTransaction) persistToDisk();
  }

  function runInternal(sql, params = []) {
    const clean = sanitizeParams(params);
    rawDb.run(sql, clean);
    const changes = rawDb.getRowsModified();
    let lastInsertRowId = 0;
    const stmt = rawDb.prepare('SELECT last_insert_rowid() AS id');
    try {
      if (stmt.step()) {
        lastInsertRowId = Number(stmt.getAsObject().id || 0);
      }
    } finally {
      stmt.free();
    }
    if (!inTransaction) persistToDisk();
    return { lastInsertRowId, changes };
  }

  function getFirstInternal(sql, params = []) {
    const clean = sanitizeParams(params);
    const stmt = rawDb.prepare(sql);
    try {
      if (clean.length) stmt.bind(clean);
      if (!stmt.step()) return null;
      return stmt.getAsObject();
    } finally {
      stmt.free();
    }
  }

  function getAllInternal(sql, params = []) {
    const clean = sanitizeParams(params);
    const stmt = rawDb.prepare(sql);
    const rows = [];
    try {
      if (clean.length) stmt.bind(clean);
      while (stmt.step()) {
        rows.push(stmt.getAsObject());
      }
      return rows;
    } finally {
      stmt.free();
    }
  }

  const txAdapter = {
    async execAsync(sql) {
      execInternal(sql);
    },
    async runAsync(sql, params = []) {
      return runInternal(sql, params);
    },
    async getFirstAsync(sql, params = []) {
      return getFirstInternal(sql, params);
    },
    async getAllAsync(sql, params = []) {
      return getAllInternal(sql, params);
    },
  };

  const db = {
    dbFilePath: isMemory ? ':memory:' : dbFilePath,

    async execAsync(sql) {
      return enqueue(async () => execInternal(sql));
    },
    async runAsync(sql, params = []) {
      return enqueue(async () => runInternal(sql, params));
    },
    async getFirstAsync(sql, params = []) {
      return enqueue(async () => getFirstInternal(sql, params));
    },
    async getAllAsync(sql, params = []) {
      return enqueue(async () => getAllInternal(sql, params));
    },
    async withExclusiveTransactionAsync(action) {
      return enqueue(async () => {
        inTransaction = true;
        rawDb.exec('BEGIN EXCLUSIVE TRANSACTION;');
        try {
          const result = await action(txAdapter);
          rawDb.exec('COMMIT;');
          inTransaction = false;
          persistToDisk();
          return result;
        } catch (err) {
          try {
            rawDb.exec('ROLLBACK;');
          } catch {}
          inTransaction = false;
          throw err;
        }
      });
    },
    async backupTo(destPath) {
      return enqueue(async () => {
        const data = Buffer.from(rawDb.export());
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, data);
        return { ok: true, path: destPath, bytes: data.length };
      });
    },
    async close() {
      return enqueue(async () => {
        if (closed) return;
        persistToDisk();
        rawDb.close();
        closed = true;
      });
    },
  };

  // Initialize schema & ensure stock_unit column exists for older databases
  await db.execAsync(SCHEMA_SQL);
  try {
    await db.execAsync("ALTER TABLE medications ADD COLUMN stock_unit TEXT NOT NULL DEFAULT 'tablets';");
  } catch {
    // Column already exists
  }
  try {
    await db.execAsync('ALTER TABLE checkouts ADD COLUMN received_by TEXT;');
  } catch {
    // Column already exists
  }

  return db;
}

export async function addMedication(db, m) {
  const unit = (m.stock_unit && String(m.stock_unit).trim()) || inferStockUnit(m.dosage_form, m.package_description);
  const qty = Number(m.quantity);
  if (!Number.isFinite(qty) || qty < 0 || !Number.isInteger(qty)) {
    throw new Error('Quantity must be a non-negative whole integer.');
  }
  const ndc = String(m.ndc || '').trim();
  const brand = String(m.brand_name || '').trim();
  const generic = String(m.generic_name || '').trim();
  if (!ndc && !brand && !generic) {
    throw new Error('Please provide at least an NDC, Brand Name, or Generic Name.');
  }

  const r = await db.runAsync(
    `INSERT INTO medications (
       ndc, barcode, brand_name, generic_name, labeler, dosage_form, route, strength,
       package_description, quantity, lot_number, expiry_date, location, notes, stock_unit
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      ndc || 'MANUAL',
      String(m.barcode || '').trim(),
      brand,
      generic,
      String(m.labeler || '').trim(),
      String(m.dosage_form || '').trim(),
      String(m.route || '').trim(),
      String(m.strength || '').trim(),
      String(m.package_description || '').trim(),
      qty,
      String(m.lot_number || '').trim(),
      String(m.expiry_date || '').trim(),
      String(m.location || '').trim(),
      String(m.notes || '').trim(),
      unit,
    ]
  );
  return r.lastInsertRowId;
}

export async function updateMedication(db, id, m) {
  const qty = Number(m.quantity);
  if (!Number.isFinite(qty) || qty < 0 || !Number.isInteger(qty)) {
    throw new Error('Quantity must be a non-negative whole integer.');
  }
  const unit = (m.stock_unit && String(m.stock_unit).trim()) || 'tablets';
  await db.runAsync(
    `UPDATE medications
     SET quantity=?, lot_number=?, expiry_date=?, location=?, notes=?, stock_unit=?, updated_at=datetime('now')
     WHERE id=?`,
    [
      qty,
      String(m.lot_number || '').trim(),
      String(m.expiry_date || '').trim(),
      String(m.location || '').trim(),
      String(m.notes || '').trim(),
      unit,
      Number(id),
    ]
  );
}

export async function deleteMedication(db, id) {
  const check = await db.getFirstAsync(
    'SELECT COUNT(*) as cnt FROM inventory_events WHERE medication_id = ?',
    [Number(id)]
  );
  if (check && Number(check.cnt) > 0) {
    throw new Error('Cannot delete medication with existing audit transaction history. Set quantity to 0 instead.');
  }
  await db.runAsync('DELETE FROM medications WHERE id=?', [Number(id)]);
}

export async function listMedications(db, search = '') {
  const q = `%${String(search || '').trim()}%`;
  return db.getAllAsync(
    `SELECT m.*,
            COALESCE((
              SELECT SUM(q.quantity)
              FROM quarantine_stock q
              WHERE q.medication_id = m.id AND q.status = 'quarantined' AND q.quantity > 0
            ), 0) AS quarantined_quantity,
            (
              SELECT COUNT(*)
              FROM local_codes lc
              WHERE lc.medication_id = m.id
            ) AS local_code_count
     FROM medications m
     WHERE COALESCE(m.brand_name, '') LIKE ?
        OR COALESCE(m.generic_name, '') LIKE ?
        OR COALESCE(m.ndc, '') LIKE ?
        OR COALESCE(m.lot_number, '') LIKE ?
        OR COALESCE(m.location, '') LIKE ?
        OR COALESCE(m.barcode, '') LIKE ?
        OR EXISTS (
          SELECT 1 FROM local_codes lc
          WHERE lc.medication_id = m.id
            AND (lc.code_value LIKE ? OR COALESCE(lc.label, '') LIKE ?)
        )
     ORDER BY CASE WHEN COALESCE(m.expiry_date, '') = '' THEN 1 ELSE 0 END, m.expiry_date ASC, m.brand_name ASC`,
    [q, q, q, q, q, q, q, q]
  );
}

export async function findByNdc(db, ndc) {
  return db.getFirstAsync('SELECT * FROM medications WHERE ndc=? ORDER BY id DESC', [String(ndc || '').trim()]);
}

export async function findByBarcode(db, barcode) {
  const code = String(barcode || '').trim();
  return db.getAllAsync('SELECT * FROM medications WHERE barcode=? OR ndc=? ORDER BY id DESC', [code, code]);
}

// ---------------- Local QR Codes & Custom Barcodes ----------------
export async function upsertLocalCode(db, payload) {
  const codeValue = String(payload.code_value || '').trim();
  if (!codeValue) throw new Error('QR code or barcode value is required.');

  const codeType = ['qr', 'barcode', 'datamatrix'].includes(payload.code_type) ? payload.code_type : 'qr';
  const medId = payload.medication_id ? Number(payload.medication_id) : null;
  let linkedMed = null;
  if (medId) {
    linkedMed = await db.getFirstAsync('SELECT * FROM medications WHERE id = ?', [medId]);
  }

  const brand = String(payload.brand_name ?? (linkedMed ? linkedMed.brand_name : '')).trim();
  const generic = String(payload.generic_name ?? (linkedMed ? linkedMed.generic_name : '')).trim();
  const ndc = String(payload.ndc ?? (linkedMed ? linkedMed.ndc : '')).trim();
  const strength = String(payload.strength ?? (linkedMed ? linkedMed.strength : '')).trim();
  const dosageForm = String(payload.dosage_form ?? (linkedMed ? linkedMed.dosage_form : '')).trim();
  const route = String(payload.route ?? (linkedMed ? linkedMed.route : '')).trim();
  const labeler = String(payload.labeler ?? (linkedMed ? linkedMed.labeler : '')).trim();
  const stockUnit =
    String(payload.stock_unit || (linkedMed ? linkedMed.stock_unit : '')).trim() ||
    inferStockUnit(dosageForm, '');
  const lotNumber = String(payload.lot_number ?? (linkedMed ? linkedMed.lot_number : '')).trim();
  const expiryDate = String(payload.expiry_date ?? (linkedMed ? linkedMed.expiry_date : '')).trim();
  const location = String(payload.location ?? (linkedMed ? linkedMed.location : '')).trim();
  const label = String(payload.label || brand || generic || codeValue).trim();
  const notes = String(payload.notes || '').trim();

  const existing = payload.id
    ? await db.getFirstAsync('SELECT id FROM local_codes WHERE id = ?', [Number(payload.id)])
    : await db.getFirstAsync('SELECT id FROM local_codes WHERE code_value = ?', [codeValue]);

  if (existing) {
    await db.runAsync(
      `UPDATE local_codes
       SET code_value=?, code_type=?, label=?, medication_id=?, brand_name=?, generic_name=?, ndc=?,
           strength=?, dosage_form=?, route=?, labeler=?, stock_unit=?, lot_number=?, expiry_date=?,
           location=?, notes=?, updated_at=datetime('now')
       WHERE id=?`,
      [
        codeValue, codeType, label, medId, brand, generic, ndc,
        strength, dosageForm, route, labeler, stockUnit, lotNumber, expiryDate,
        location, notes, existing.id,
      ]
    );
    return { id: existing.id, updated: true, code_value: codeValue };
  }

  const r = await db.runAsync(
    `INSERT INTO local_codes (
       code_value, code_type, label, medication_id, brand_name, generic_name, ndc,
       strength, dosage_form, route, labeler, stock_unit, lot_number, expiry_date,
       location, notes
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      codeValue, codeType, label, medId, brand, generic, ndc,
      strength, dosageForm, route, labeler, stockUnit, lotNumber, expiryDate,
      location, notes,
    ]
  );
  return { id: r.lastInsertRowId, updated: false, code_value: codeValue };
}

export async function findLocalCode(db, codeValue) {
  const code = String(codeValue || '').trim();
  if (!code) return null;
  return db.getFirstAsync(
    `SELECT lc.*,
            m.quantity AS linked_quantity,
            m.brand_name AS linked_brand_name,
            m.generic_name AS linked_generic_name,
            m.stock_unit AS linked_stock_unit,
            m.lot_number AS linked_lot_number,
            m.location AS linked_location,
            m.expiry_date AS linked_expiry_date
     FROM local_codes lc
     LEFT JOIN medications m ON lc.medication_id = m.id
     WHERE lc.code_value = ?`,
    [code]
  );
}

export async function listLocalCodes(db, search = '') {
  const q = `%${String(search || '').trim()}%`;
  return db.getAllAsync(
    `SELECT lc.*,
            m.quantity AS linked_quantity,
            m.brand_name AS linked_brand_name,
            m.generic_name AS linked_generic_name,
            m.stock_unit AS linked_stock_unit
     FROM local_codes lc
     LEFT JOIN medications m ON lc.medication_id = m.id
     WHERE COALESCE(lc.code_value, '') LIKE ?
        OR COALESCE(lc.label, '') LIKE ?
        OR COALESCE(lc.brand_name, '') LIKE ?
        OR COALESCE(lc.generic_name, '') LIKE ?
        OR COALESCE(lc.ndc, '') LIKE ?
        OR COALESCE(lc.lot_number, '') LIKE ?
        OR COALESCE(lc.location, '') LIKE ?
     ORDER BY lc.updated_at DESC, lc.id DESC`,
    [q, q, q, q, q, q, q]
  );
}

export async function deleteLocalCode(db, id) {
  await db.runAsync('DELETE FROM local_codes WHERE id = ?', [Number(id)]);
}
