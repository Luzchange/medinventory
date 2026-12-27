import { extractNdcDigits, lookupOffline, parseGs1, productKeys } from '../core/ndc.js';
import { listMedications, findLocalCode } from './db.mjs';

const MAX_CODE_LENGTH = 512;

const summarize = (m) => ({
  id: m.id,
  name: m.brand_name || m.generic_name || m.ndc,
  strength: m.strength || '',
  ndc: m.ndc || '',
  lot_number: m.lot_number || '',
  expiry_date: m.expiry_date || '',
  quantity: m.quantity,
  stock_unit: m.stock_unit || 'tablets',
});

/**
 * Resolve a scanned code against stock on hand. Never writes to the database.
 * status: 'matched' (in stock list), 'not_in_inventory' (valid NDC, nothing stocked), 'unrecognized'.
 */
export async function resolveScan(db, payload, { getFdaDb } = {}) {
  // The raw barcode text carries more than the NDC (lot, expiry), so prefer it.
  const code = String((payload && (payload.code || payload.ndc)) || '').trim();
  if (!code) throw new Error('Scan payload needs a "code" or "ndc" value.');
  if (code.length > MAX_CODE_LENGTH) throw new Error('Scanned code is too long.');

  const gs1 = parseGs1(code);
  const digits = extractNdcDigits(code);
  const meds = await listMedications(db, '');
  let matches = [];
  let drug = null;

  // 1. Codes the pharmacy registered itself, then an exact barcode / NDC match
  const local = await findLocalCode(db, code);
  if (local && local.medication_id) matches = meds.filter((m) => m.id === local.medication_id);
  if (!matches.length) {
    matches = meds.filter((m) => [m.barcode, m.ndc].some((v) => v && (v === code || (gs1 && v === gs1.gtin))));
    // The same product can also be stocked under other lots without a saved barcode
    const keys = new Set(matches.flatMap((m) => productKeys(m.ndc)));
    if (keys.size === 1) matches = meds.filter((m) => matches.includes(m) || productKeys(m.ndc).some((k) => keys.has(k)));
  }

  // 2. Same product under another NDC format. A 10-digit code can be split three ways, so let the
  //    bundled FDA directory settle the product first and only guess when it has no answer.
  if (!matches.length && digits) {
    try {
      drug = getFdaDb ? await lookupOffline(await getFdaDb(), code) : null;
    } catch {}
    const wanted = new Set(productKeys(drug ? drug.ndc : code));
    const hits = meds.filter((m) => [m.ndc, m.barcode].some((v) => v && productKeys(v).some((k) => wanted.has(k))));
    const products = new Set(hits.map((m) => (m.generic_name || m.brand_name || m.ndc).toLowerCase()));
    if (drug || products.size <= 1) matches = hits;
  }

  // A 2D code names the lot: narrow to it when that lot is stocked
  if (gs1 && gs1.lot_number) {
    const sameLot = matches.filter((m) => (m.lot_number || '').toLowerCase() === gs1.lot_number.toLowerCase());
    if (sameLot.length) matches = sameLot;
  }

  const status = matches.length ? 'matched' : digits ? 'not_in_inventory' : 'unrecognized';
  return {
    status,
    code,
    ndc: (matches[0] && matches[0].ndc) || (drug && (drug.package_ndc || drug.ndc)) || digits || '',
    lot_number: gs1 ? gs1.lot_number : '',
    expiry_date: gs1 ? gs1.expiry_date : '',
    drug_name: drug ? drug.brand_name || drug.generic_name : '',
    matches: matches.map(summarize),
  };
}
