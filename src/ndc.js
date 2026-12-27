// NDC parsing + openFDA lookup.
const API = 'https://api.fda.gov/drug/ndc.json';

// GS1 application identifiers that matter on drug packages, with their fixed data length
// (null = variable length, ended by an FNC1 / GS character).
const GS1_FIXED = { '00': 18, '01': 14, '02': 14, 11: 6, 12: 6, 13: 6, 15: 6, 16: 6, 17: 6, 20: 2 };
const GS1_VARIABLE = { 10: 20, 21: 20, 22: 20, 30: 8, 37: 8, 240: 30, 241: 30, 250: 30, 400: 30, 710: 20, 711: 20, 712: 20, 713: 20, 714: 20 };

// GS1 mod-10 check digit (UPC-A, EAN-13, GTIN-14).
export function hasValidCheckDigit(d) {
  if (!/^\d{8,14}$/.test(d)) return false;
  let sum = 0;
  for (let i = d.length - 2, w = 3; i >= 0; i--, w = 4 - w) sum += Number(d[i]) * w;
  return (10 - (sum % 10)) % 10 === Number(d[d.length - 1]);
}

function gs1Date(v) { // YYMMDD -> YYYY-MM-DD; day 00 means the last day of the month
  const y = 2000 + Number(v.slice(0, 2)), m = Number(v.slice(2, 4)), day = Number(v.slice(4, 6));
  if (!/^\d{6}$/.test(v) || m < 1 || m > 12 || day > 31) return '';
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (day > last) return '';
  return `${y}-${String(m).padStart(2, '0')}-${String(day || last).padStart(2, '0')}`;
}

// Parse a GS1 DataMatrix / GS1-128 / DataBar string: "(01)...(17)..." or raw with FNC1 separators.
// Returns { gtin, lot_number, expiry_date, serial } or null when the text is not GS1 data.
export function parseGs1(raw) {
  const text = String(raw || '').trim().replace(/^\](?:C1|d2|Q3|e0)/, '');
  const ais = {};
  if (/^\(\d{2,4}\)/.test(text)) {
    for (const m of text.matchAll(/\((\d{2,4})\)([^(]*)/g)) ais[m[1]] = m[2].replace(/\x1D/g, '').trim();
  } else {
    let s = text.replace(/^\x1D+/, '');
    if (!/^01\d{14}/.test(s)) return null;
    while (s) {
      const ai = [2, 3].map((n) => s.slice(0, n)).find((k) => GS1_FIXED[k] || GS1_VARIABLE[k]);
      if (!ai) break; // unknown field: keep what was already read
      s = s.slice(ai.length);
      const len = GS1_FIXED[ai];
      if (len) {
        ais[ai] = s.slice(0, len);
        s = s.slice(len);
      } else {
        const gs = s.indexOf('\x1D');
        ais[ai] = (gs === -1 ? s : s.slice(0, gs)).slice(0, GS1_VARIABLE[ai]);
        s = gs === -1 ? '' : s.slice(gs);
      }
      s = s.replace(/^\x1D+/, '');
    }
  }
  if (!/^\d{14}$/.test(ais['01'] || '') || !hasValidCheckDigit(ais['01'])) return null;
  return {
    gtin: ais['01'],
    lot_number: ais['10'] || '',
    expiry_date: ais['17'] ? gs1Date(ais['17']) : '',
    serial: ais['21'] || '',
  };
}

// Reduce a scanned barcode or typed NDC to digits only (8-11 digits), or null.
export function extractNdcDigits(raw) {
  const gs1 = parseGs1(raw);
  const d = gs1 ? gs1.gtin : String(raw || '').replace(/\D/g, '');
  // GTIN-14: packaging level + "03" + 10-digit NDC + check digit
  if (d.length === 14) return d.slice(1, 3) === '03' && hasValidCheckDigit(d) ? d.slice(3, 13) : null;
  if (d.length === 12 && d[0] === '3') return d.slice(1, 11); // UPC-A: 3 + 10-digit NDC + check digit
  if (d.length === 13) return d.slice(2, 12); // EAN-13 with leading 0/3 prefix: best effort
  if (d.length >= 8 && d.length <= 11) return d;
  return null;
}

// Every labeler+product key (9 digits, 5-4 padded) a stored or scanned code could stand for.
// Stock records may hold the product NDC, the package NDC or a barcode, so matching compares these keys.
export function productKeys(raw) {
  const digits = extractNdcDigits(raw);
  const text = String(raw || '').trim();
  if (/^\d{13}$/.test(text) && !text.startsWith('03')) return []; // EAN-13 that is not a US drug code
  const hyphen = text.match(/^(\d{4,5})-(\d{3,4})(?:-\d{1,2})?$/);
  if (!hyphen && digits && digits.length === 11) return [digits.slice(0, 9)];
  const split = hyphen ? [`${hyphen[1]}-${hyphen[2]}`] : productNdcCandidates(digits, text);
  return [...new Set(split.map((c) => {
    const [l, p] = c.split('-');
    return l.padStart(5, '0') + p.padStart(4, '0');
  }).filter((k) => k.length === 9))];
}

// Candidate openFDA product_ndc strings (labeler-product) for the digits or hyphenated input.
export function productNdcCandidates(digits, raw = '') {
  const out = [];
  const add = (a, b) => {
    if (!a || !b) return;
    const v = `${a}-${b}`;
    if (!out.includes(v)) out.push(v);
  };

  // If user typed a hyphenated NDC (e.g. 0002-3227 or 0002-3227-30), try exact split first
  const hyphenMatch = String(raw || '').trim().match(/^(\d{4,5})-(\d{3,4})(?:-\d{1,2})?$/);
  if (hyphenMatch) {
    const [, l, p] = hyphenMatch;
    add(l, p);
    if (l.length === 5 && l.startsWith('0')) add(l.slice(1), p);
    if (p.length === 4 && p.startsWith('0')) add(l, p.slice(1));
  }

  if (!digits) return out;
  if (digits.length === 11) {            // 5-4-2 billing format
    add(digits.slice(0, 5), digits.slice(5, 9));
    // openFDA stores un-padded segments, e.g. 0002-3227 or 50580-506
    const l = digits.slice(0, 5), p = digits.slice(5, 9);
    add(l.replace(/^0/, ''), p); add(l, p.replace(/^0/, ''));
    add(l.slice(1), p);
  } else if (digits.length === 10) {      // unknown segmenting: try all 3
    add(digits.slice(0, 4), digits.slice(4, 8));   // 4-4-2
    add(digits.slice(0, 5), digits.slice(5, 8));   // 5-3-2
    add(digits.slice(0, 5), digits.slice(5, 9));   // 5-4-1
  } else if (digits.length === 8) {       // product_ndc without package segment (4-4 or 5-3)
    add(digits.slice(0, 4), digits.slice(4, 8));
    add(digits.slice(0, 5), digits.slice(5, 8));
  } else if (digits.length === 9) {       // product_ndc without package segment (5-4)
    add(digits.slice(0, 5), digits.slice(5, 9));
    if (digits.startsWith('0')) add(digits.slice(1, 5), digits.slice(5, 9));
  }
  return out;
}

function normalize(r, scanned, ndcUsed) {
  const pkg = (r.packaging || [])[0] || {};
  return {
    ndc: r.product_ndc,
    brand_name: r.brand_name || '',
    generic_name: r.generic_name || '',
    labeler: r.labeler_name || '',
    dosage_form: r.dosage_form || '',
    route: (r.route || []).join(', '),
    strength: (r.active_ingredients || []).map(a => `${a.name} ${a.strength}`).join('; '),
    package_description: pkg.description || '',
    barcode: scanned,
  };
}

// Returns a normalized drug record or null if not found. Throws on network errors.
export async function lookupByBarcode(raw, { timeoutMs = 8000 } = {}) {
  const digits = extractNdcDigits(raw);
  for (const cand of productNdcCandidates(digits, raw)) {
    const url = `${API}?search=product_ndc:"${encodeURIComponent(cand)}"&limit=1`;
    const res = await fetchWithTimeout(url, timeoutMs);
    if (res.status === 404) continue;          // openFDA returns 404 for no matches
    if (!res.ok) throw new Error(`FDA API error ${res.status}`);
    const json = await res.json();
    if (json.results && json.results.length) return normalize(json.results[0], raw, cand);
  }
  return null;
}

// fetch() that gives up after timeoutMs so a dead / captive network falls back to offline data quickly.
async function fetchWithTimeout(url, timeoutMs) {
  if (typeof AbortController === 'undefined' || !timeoutMs) return fetch(url);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: ctrl.signal });
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('FDA API timed out (no internet connection?)');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Offline FDA NDC Directory (bundled read-only SQLite database, see scripts/build-fda-db.mjs)
// `fdaDb` is any object exposing getFirstAsync(sql, params) — expo-sqlite on mobile,
// the sql.js wrapper on desktop.
// ---------------------------------------------------------------------------

const OFFLINE_SELECT = `
  SELECT p.product_ndc, p.brand_name, p.generic_name, p.strength,
         l.value AS labeler, f.value AS dosage_form, r.value AS route
  FROM products p
  LEFT JOIN strings l ON l.id = p.labeler_id
  LEFT JOIN strings f ON f.id = p.dosage_form_id
  LEFT JOIN strings r ON r.id = p.route_id`;

const OFFLINE_PACKAGE_SELECT = OFFLINE_SELECT.replace('SELECT p.product_ndc', 'SELECT k.ndc11, k.seg, k.description, p.product_ndc') +
  ' JOIN packages k ON k.product_id = p.id';

// 10-digit NDC + layout -> { ndc11 (number), seg }
function ndc11ForLayout(d10, layout) {
  if (layout === 44) return { ndc11: Number(`0${d10}`), seg: 44 };                                // 4-4-2
  if (layout === 53) return { ndc11: Number(`${d10.slice(0, 5)}0${d10.slice(5)}`), seg: 53 };    // 5-3-2
  return { ndc11: Number(`${d10.slice(0, 9)}0${d10.slice(9)}`), seg: 54 };                        // 5-4-1
}

// Rebuild "0002-3227-30" from the stored ndc11 number + layout.
function packageNdcFrom(ndc11, seg) {
  const s = String(ndc11).padStart(11, '0');
  const L = Math.floor(seg / 10), P = seg % 10, K = 10 - L - P;
  return `${s.slice(5 - L, 5)}-${s.slice(9 - P, 9)}-${s.slice(11 - K)}`;
}

// Package-level candidates ({ ndc11, seg? }) for a scanned / typed code.
export function packageNdcCandidates(digits, raw = '') {
  const out = [];
  const m = String(raw || '').trim().match(/^(\d{4,5})-(\d{3,4})-(\d{1,2})$/);
  if (m && m[1].length + m[2].length + m[3].length === 10) {
    out.push({ ndc11: Number(m[1].padStart(5, '0') + m[2].padStart(4, '0') + m[3].padStart(2, '0')), seg: m[1].length * 10 + m[2].length });
  }
  if (digits && digits.length === 10) {
    for (const layout of [44, 53, 54]) out.push(ndc11ForLayout(digits, layout));
  } else if (digits && digits.length === 11) {
    out.push({ ndc11: Number(digits), seg: null });
  }
  return out;
}

// Returns a normalized drug record from the offline database, or null.
export async function lookupOffline(fdaDb, raw) {
  if (!fdaDb) return null;
  const digits = extractNdcDigits(raw);

  // 1. Exact package match (the barcode on the box encodes the full package NDC)
  for (const c of packageNdcCandidates(digits, raw)) {
    const row = c.seg
      ? await fdaDb.getFirstAsync(`${OFFLINE_PACKAGE_SELECT} WHERE k.ndc11 = ? AND k.seg = ? LIMIT 1`, [c.ndc11, c.seg])
      : await fdaDb.getFirstAsync(`${OFFLINE_PACKAGE_SELECT} WHERE k.ndc11 = ? LIMIT 1`, [c.ndc11]);
    if (row) return normalizeOffline(row, raw, packageNdcFrom(row.ndc11, row.seg));
  }

  // 2. Product-level match (same candidates the online lookup uses)
  for (const cand of productNdcCandidates(digits, raw)) {
    const row = await fdaDb.getFirstAsync(`${OFFLINE_SELECT} WHERE p.product_ndc = ? LIMIT 1`, [cand]);
    if (row) {
      const pkg = await fdaDb.getFirstAsync(
        'SELECT k.description FROM packages k JOIN products p ON p.id = k.product_id WHERE p.product_ndc = ? LIMIT 1', [cand]);
      return normalizeOffline({ ...row, description: pkg ? pkg.description : '' }, raw, null);
    }
  }
  return null;
}

function normalizeOffline(r, scanned, packageNdc) {
  return {
    ndc: r.product_ndc,
    brand_name: r.brand_name || '',
    generic_name: r.generic_name || '',
    labeler: r.labeler || '',
    dosage_form: r.dosage_form || '',
    route: r.route || '',
    strength: r.strength || '',
    package_description: r.description ? (packageNdc ? `${r.description} (${packageNdc})` : r.description) : '',
    package_ndc: packageNdc || '',
    barcode: scanned,
  };
}

// Online openFDA first; if there is no internet (or no online match), use the bundled offline database.
// Resolves to { drug, source: 'fda' | 'fda_offline' | 'none', onlineError }.
export async function lookupDrug(raw, { fdaDb = null, getFdaDb = null, timeoutMs = 8000 } = {}) {
  let onlineError = null;
  try {
    const drug = await lookupByBarcode(raw, { timeoutMs });
    if (drug) return { drug, source: 'fda', onlineError: null };
  } catch (err) {
    onlineError = err;
  }
  try {
    const db = fdaDb || (getFdaDb ? await getFdaDb() : null);
    const drug = await lookupOffline(db, raw);
    if (drug) return { drug, source: 'fda_offline', onlineError };
  } catch (err) {
    console.warn('[ndc] Offline FDA database lookup failed:', err && err.message);
  }
  return { drug: null, source: 'none', onlineError };
}
