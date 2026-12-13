#!/usr/bin/env node
// Builds the bundled offline FDA NDC Directory database (assets/fda_ndc.db).
//
// Source: openFDA bulk download of the FDA National Drug Code Directory
//   https://download.open.fda.gov/drug/ndc/drug-ndc-0001-of-0001.json.zip
// (same data the app queries online via https://api.fda.gov/drug/ndc.json)
//
// Usage (from the medinventory folder):
//   node scripts/build-fda-db.mjs                 # downloads the latest file
//   node scripts/build-fda-db.mjs --input file.zip # use an already-downloaded zip
//
// Outputs:
//   assets/fda_ndc.db   - compact read-only SQLite database bundled in the apps
//   src/fdaDbInfo.js    - data version + counts used by the apps
//
// Requires desktop dependencies to be installed (uses desktop/node_modules/sql.js).

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const SOURCE_URL = 'https://download.open.fda.gov/drug/ndc/drug-ndc-0001-of-0001.json.zip';
const OUT_DB = path.join(root, 'assets', 'fda_ndc.db');
const OUT_INFO = path.join(root, 'src', 'fdaDbInfo.js');

const requireFromDesktop = createRequire(path.join(root, 'desktop', 'package.json'));
const initSqlJs = requireFromDesktop('sql.js');

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : null;
}

// Minimal ZIP reader (central directory -> first .json entry), no extra dependencies.
function extractFirstJson(zipBuf) {
  let eocd = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Invalid zip file (no end of central directory).');
  const entries = zipBuf.readUInt16LE(eocd + 10);
  let p = zipBuf.readUInt32LE(eocd + 16);
  for (let n = 0; n < entries; n++) {
    if (zipBuf.readUInt32LE(p) !== 0x02014b50) throw new Error('Corrupt zip central directory.');
    const method = zipBuf.readUInt16LE(p + 10);
    const compSize = zipBuf.readUInt32LE(p + 20);
    const nameLen = zipBuf.readUInt16LE(p + 28);
    const extraLen = zipBuf.readUInt16LE(p + 30);
    const commentLen = zipBuf.readUInt16LE(p + 32);
    const localOff = zipBuf.readUInt32LE(p + 42);
    const name = zipBuf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (!name.toLowerCase().endsWith('.json')) continue;
    const lNameLen = zipBuf.readUInt16LE(localOff + 26);
    const lExtraLen = zipBuf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const data = zipBuf.subarray(start, start + compSize);
    if (method === 0) return data;
    if (method === 8) return zlib.inflateRawSync(data);
    throw new Error(`Unsupported zip compression method ${method}`);
  }
  throw new Error('No .json file found in zip.');
}

// "0002-3227-30" -> { ndc11: 2322730 (00002322730 as an integer), seg: 44 (4-4-2 layout) }
// seg = labeler digits * 10 + product digits, enough to rebuild the hyphenated NDC exactly.
function parsePackageNdc(packageNdc) {
  const m = String(packageNdc || '').match(/^(\d{4,5})-(\d{3,4})-(\d{1,2})$/);
  if (!m) return null;
  if (m[1].length + m[2].length + m[3].length !== 10) return null;
  const ndc11 = m[1].padStart(5, '0') + m[2].padStart(4, '0') + m[3].padStart(2, '0');
  return { ndc11: Number(ndc11), seg: m[1].length * 10 + m[2].length };
}

const MAX_STRENGTH = 400;
function clip(s, n) {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

async function loadZip() {
  const input = arg('--input');
  if (input) {
    console.log(`[fda-db] Reading ${input}`);
    return fs.readFileSync(input);
  }
  console.log(`[fda-db] Downloading ${SOURCE_URL}`);
  const res = await fetch(SOURCE_URL);
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function main() {
  const zip = await loadZip();
  const json = JSON.parse(extractFirstJson(zip).toString('utf8'));
  const results = json.results || [];
  const lastUpdated = (json.meta && json.meta.last_updated) || new Date().toISOString().slice(0, 10);
  console.log(`[fda-db] ${results.length} products, FDA data last updated ${lastUpdated}`);

  const SQL = await initSqlJs({ wasmBinary: fs.readFileSync(requireFromDesktop.resolve('sql.js/dist/sql-wasm.wasm')) });
  const db = new SQL.Database();
  db.exec(`
    PRAGMA page_size = 4096;
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    -- Shared text values (labeler, dosage form, route) stored once
    CREATE TABLE strings (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE products (
      id INTEGER PRIMARY KEY,
      product_ndc TEXT NOT NULL,   -- e.g. 0002-3227 (as published by FDA)
      brand_name TEXT,
      generic_name TEXT,
      labeler_id INTEGER,
      dosage_form_id INTEGER,
      route_id INTEGER,
      strength TEXT
    );
    CREATE TABLE packages (
      ndc11 INTEGER NOT NULL,      -- zero-padded 5-4-2 billing NDC stored as a number
      seg INTEGER NOT NULL,        -- original layout: 44 = 4-4-2, 53 = 5-3-2, 54 = 5-4-1
      product_id INTEGER NOT NULL,
      description TEXT
    );
  `);

  const strIds = new Map();
  const insString = db.prepare('INSERT INTO strings VALUES (?,?)');
  const strId = (v) => {
    const key = String(v || '');
    if (!key) return null;
    let id = strIds.get(key);
    if (!id) {
      id = strIds.size + 1;
      strIds.set(key, id);
      insString.run([id, key]);
    }
    return id;
  };

  const insProduct = db.prepare('INSERT INTO products VALUES (?,?,?,?,?,?,?,?)');
  const insPackage = db.prepare('INSERT INTO packages VALUES (?,?,?,?)');
  let productCount = 0;
  let packageCount = 0;

  db.exec('BEGIN');
  for (const r of results) {
    if (!r.product_ndc) continue;
    productCount++;
    const brand = [r.brand_name, r.brand_name_suffix].filter(Boolean).join(' ');
    insProduct.run([
      productCount,
      r.product_ndc,
      brand,
      r.generic_name || '',
      strId(r.labeler_name),
      strId(r.dosage_form),
      strId((r.route || []).join(', ')),
      clip((r.active_ingredients || []).map((a) => `${a.name} ${a.strength}`).join('; '), MAX_STRENGTH),
    ]);
    for (const pkg of r.packaging || []) {
      const parsed = parsePackageNdc(pkg.package_ndc);
      if (!parsed) continue;
      packageCount++;
      // The trailing "(0002-3227-30)" just repeats this package's own NDC — drop it to save space.
      const desc = String(pkg.description || '').replace(new RegExp(`\\s*\\(${pkg.package_ndc}\\)\\s*$`), '');
      insPackage.run([parsed.ndc11, parsed.seg, productCount, desc]);
    }
  }
  insString.free();
  insProduct.free();
  insPackage.free();

  const builtAt = new Date().toISOString();
  const dataVersion = `${lastUpdated}-${productCount}-${packageCount}`;
  const meta = db.prepare('INSERT INTO meta VALUES (?,?)');
  for (const [k, v] of Object.entries({
    source: SOURCE_URL,
    last_updated: lastUpdated,
    built_at: builtAt,
    data_version: dataVersion,
    product_count: String(productCount),
    package_count: String(packageCount),
  })) meta.run([k, v]);
  meta.free();
  db.exec('COMMIT');

  db.exec(`
    CREATE INDEX idx_products_ndc ON products(product_ndc);
    CREATE INDEX idx_packages_ndc11 ON packages(ndc11);
    VACUUM;
  `);

  fs.mkdirSync(path.dirname(OUT_DB), { recursive: true });
  const bytes = Buffer.from(db.export());
  db.close();
  fs.writeFileSync(OUT_DB, bytes);

  fs.writeFileSync(
    OUT_INFO,
    `// AUTO-GENERATED by scripts/build-fda-db.mjs — do not edit by hand.\n` +
      `// Bundled offline copy of the FDA National Drug Code Directory (openFDA).\n` +
      `export const FDA_DB_FILE = 'fda_ndc.db';\n` +
      `export const FDA_DB_VERSION = '${dataVersion}';\n` +
      `export const FDA_DB_LAST_UPDATED = '${lastUpdated}';\n` +
      `export const FDA_DB_BUILT_AT = '${builtAt}';\n` +
      `export const FDA_DB_PRODUCT_COUNT = ${productCount};\n` +
      `export const FDA_DB_PACKAGE_COUNT = ${packageCount};\n`,
    'utf8'
  );

  console.log(`[fda-db] Wrote ${OUT_DB} (${(bytes.length / 1048576).toFixed(1)} MB): ${productCount} products, ${packageCount} packages`);
  console.log(`[fda-db] Wrote ${OUT_INFO}`);
}

main().catch((err) => {
  console.error('[fda-db] FAILED:', err);
  process.exit(1);
});
