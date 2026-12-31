import fs from 'node:fs';
import path from 'node:path';
import { isIdBarcode } from '../core/idcard.js';
import { fileURLToPath } from 'node:url';
import {
  createDesktopDb,
  openReadOnlyDb,
  addMedication,
  updateMedication,
  deleteMedication,
  listMedications,
  findByNdc,
  findByBarcode,
  inferStockUnit,
  upsertLocalCode,
  findLocalCode,
  listLocalCodes,
  deleteLocalCode,
} from './db.mjs';
import {
  generateId,
  processCheckout,
  processReturn,
  processReconciliation,
  closeOutstandingLine,
  processUnlinkedReturn,
  processReversal,
  getLineItemTallies,
  getInventoryDashboard,
  listOutstandingCheckouts,
  listInventoryEvents,
  listQuarantineStock,
  RECEIVING_TEAMS,
} from '../core/ledger.js';
import {
  extractNdcDigits,
  productNdcCandidates,
  packageNdcCandidates,
  lookupDrug,
  lookupOffline,
  parseGs1,
} from '../core/ndc.js';
import {
  FDA_DB_VERSION,
  FDA_DB_LAST_UPDATED,
  FDA_DB_PRODUCT_COUNT,
  FDA_DB_PACKAGE_COUNT,
} from '../core/fdaDbInfo.js';
import { startCount, saveCountLine, finishCount, getOpenCount, listFinishedCounts } from './count.mjs';
import { FEEDBACK_AREAS, FEEDBACK_KINDS, addFeedback, deleteFeedback, listFeedback } from './feedback.mjs';
import { resolveScan } from './scan-match.mjs';
import { applyImport, decodeImportFile, previewImport } from './import.mjs';
import {
  buildInventoryBalancesCsv,
  buildMovementHistoryCsv,
  buildOutstandingCheckoutsCsv,
  buildLocalCodesCsv,
  buildCustodyLogCsv,
  buildInventoryCountCsv,
  buildFeedbackCsv,
  writeCsvFile,
} from './csv.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_FDA_DB_PATH = path.join(__dirname, '..', 'data', 'fda_ndc.db');
const APP_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
})();

const ID_BARCODE_MESSAGE = 'This is an ID card, not a medication. Use Sign In to scan an ID.';

// ID barcodes hold personal data, so they are never looked up, saved or sent to openFDA
function refuseIdBarcode(...codes) {
  if (codes.some(isIdBarcode)) throw new Error(ID_BARCODE_MESSAGE);
}

export async function createMedInventoryService(dbFilePath, options = {}) {
  const db = await createDesktopDb(dbFilePath);

  // Offline FDA NDC Directory: loaded lazily on the first lookup to keep startup fast.
  const fdaDbPath = options.fdaDbPath === undefined ? DEFAULT_FDA_DB_PATH : options.fdaDbPath;
  let fdaDbPromise = null;
  const getFdaDb = () => {
    if (!fdaDbPromise) {
      fdaDbPromise = openReadOnlyDb(fdaDbPath).catch((err) => {
        fdaDbPromise = null;
        throw err;
      });
    }
    return fdaDbPromise;
  };
  const fetchTimeoutMs = options.fetchTimeoutMs || 8000;

  const service = {
    db,

    getAppInfo() {
      return {
        dbFilePath: db.dbFilePath,
        platform: process.platform,
        arch: process.arch,
        version: APP_VERSION,
        receivingTeams: RECEIVING_TEAMS,
        offlineFda: {
          available: !!fdaDbPath && fs.existsSync(fdaDbPath),
          version: FDA_DB_VERSION,
          lastUpdated: FDA_DB_LAST_UPDATED,
          productCount: FDA_DB_PRODUCT_COUNT,
          packageCount: FDA_DB_PACKAGE_COUNT,
        },
      };
    },

    // Medications CRUD
    async listMedications(search = '') {
      return listMedications(db, search);
    },

    async getLocalCode({ id, code_value }) {
      return id
        ? db.getFirstAsync('SELECT * FROM local_codes WHERE id = ?', [Number(id)])
        : db.getFirstAsync('SELECT * FROM local_codes WHERE code_value = ?', [String(code_value || '').trim()]);
    },

    async getMedication(id) {
      return db.getFirstAsync('SELECT * FROM medications WHERE id = ?', [id]);
    },

    async addMedication(payload) {
      refuseIdBarcode(payload.barcode, payload.ndc);
      const id = await addMedication(db, payload);
      return { id };
    },

    async updateMedication(id, payload) {
      await updateMedication(db, id, payload);
      return { ok: true };
    },

    async deleteMedication(id) {
      await deleteMedication(db, id);
      return { ok: true };
    },

    async findByNdc(ndc) {
      return findByNdc(db, ndc);
    },

    async findByBarcode(barcode) {
      return findByBarcode(db, barcode);
    },

    inferStockUnit(dosageForm, packageDesc) {
      return inferStockUnit(dosageForm, packageDesc);
    },

    // Local QR Codes & Custom Barcodes Registry
    async listLocalCodes(search = '') {
      return listLocalCodes(db, search);
    },

    async findLocalCode(codeValue) {
      return findLocalCode(db, codeValue);
    },

    async saveLocalCode(payload) {
      refuseIdBarcode(payload.code_value);
      return upsertLocalCode(db, payload);
    },

    async deleteLocalCode(id) {
      await deleteLocalCode(db, id);
      return { ok: true };
    },

    // Offline-first Lookup: 1) Local QR/Barcode Registry -> 2) openFDA NDC (online) ->
    // 3) bundled offline FDA NDC Directory -> 4) Local Medications fallback
    // offlineFirst tries the bundled directory before the internet; online: false never uses the internet.
    async lookupBarcode(rawCode, { offlineFirst = false, online = true } = {}) {
      const code = String(rawCode || '').trim();
      if (!code) throw new Error('Please enter or scan a QR code, barcode, or NDC.');
      refuseIdBarcode(code);

      // 1. Check locally developed QR / barcode registry FIRST (100% offline & instant)
      const localCode = await findLocalCode(db, code);
      if (localCode) {
        const linkedMed = localCode.medication_id
          ? await db.getFirstAsync('SELECT * FROM medications WHERE id = ?', [localCode.medication_id])
          : null;
        return {
          found: true,
          source: 'local_code',
          localCode,
          drug: {
            ndc: localCode.ndc || (linkedMed && linkedMed.ndc) || code,
            barcode: localCode.code_value,
            brand_name: localCode.brand_name || (linkedMed && linkedMed.brand_name) || localCode.label || '',
            generic_name: localCode.generic_name || (linkedMed && linkedMed.generic_name) || '',
            labeler: localCode.labeler || (linkedMed && linkedMed.labeler) || '',
            dosage_form: localCode.dosage_form || (linkedMed && linkedMed.dosage_form) || '',
            route: localCode.route || (linkedMed && linkedMed.route) || '',
            strength: localCode.strength || (linkedMed && linkedMed.strength) || '',
            package_description: '',
            lot_number: localCode.lot_number || (linkedMed && linkedMed.lot_number) || '',
            expiry_date: localCode.expiry_date || (linkedMed && linkedMed.expiry_date) || '',
            location: localCode.location || (linkedMed && linkedMed.location) || '',
            notes: localCode.notes || '',
            stock_unit: localCode.stock_unit || (linkedMed && linkedMed.stock_unit) || 'tablets',
          },
          existing: linkedMed || null,
          digits: null,
          candidates: [],
          inferredUnit: localCode.stock_unit || (linkedMed && linkedMed.stock_unit) || 'tablets',
        };
      }

      // 2. openFDA NDC lookup online, falling back to the bundled offline FDA database
      const digits = extractNdcDigits(code);
      const candidates = productNdcCandidates(digits, code);
      let drug = null;
      let fdaSource = 'fda';
      let fdaError = null;
      if (candidates.length > 0 || packageNdcCandidates(digits, code).length > 0) {
        if (offlineFirst || !online) {
          drug = await lookupOffline(await getFdaDb(), code);
          fdaSource = 'fda_offline';
        }
        if (!drug && online) {
          const res = await lookupDrug(code, { getFdaDb, timeoutMs: fetchTimeoutMs });
          drug = res.drug;
          fdaSource = res.source;
          fdaError = res.onlineError;
        }
      }

      if (drug) {
        const gs1 = parseGs1(code);
        if (gs1) {
          // Store the reusable product code, not the single-package string with its serial number
          drug.barcode = gs1.gtin;
          drug.lot_number = gs1.lot_number;
          drug.expiry_date = gs1.expiry_date;
        }
        const existing = drug.ndc ? await findByNdc(db, drug.ndc) : null;
        return {
          found: true,
          source: fdaSource,
          offlineFdaLastUpdated: fdaSource === 'fda_offline' ? FDA_DB_LAST_UPDATED : null,
          drug,
          existing,
          digits,
          candidates,
          inferredUnit: inferStockUnit(drug.dosage_form, drug.package_description),
        };
      }

      // 3. Fallback: check local medications table by exact barcode or NDC (works offline too)
      const localMatches = await findByBarcode(db, code);
      if (localMatches && localMatches.length) {
        const m = localMatches[0];
        return {
          found: true,
          source: 'local_inventory',
          drug: {
            ndc: m.ndc,
            barcode: m.barcode || code,
            brand_name: m.brand_name || '',
            generic_name: m.generic_name || '',
            labeler: m.labeler || '',
            dosage_form: m.dosage_form || '',
            route: m.route || '',
            strength: m.strength || '',
            package_description: m.package_description || '',
            lot_number: m.lot_number || '',
            expiry_date: m.expiry_date || '',
            location: m.location || '',
            stock_unit: m.stock_unit || 'tablets',
          },
          existing: m,
          digits,
          candidates,
          inferredUnit: m.stock_unit || 'tablets',
        };
      }

      if (fdaError) {
        throw new Error(`${fdaError.message}. Not found in the offline FDA database (data as of ${FDA_DB_LAST_UPDATED}) either`);
      }

      return {
        found: false,
        source: 'none',
        drug: null,
        existing: null,
        digits,
        candidates,
        inferredUnit: 'tablets',
      };
    },

    // Already-scanned medications from a file. The preview changes nothing.
    async previewImport(bytes) {
      let online = true;
      const lookup = async (code) => {
        try {
          const res = await service.lookupBarcode(code, { offlineFirst: true, online });
          if (!res.found) return null;
          // Stock found by barcode names the drug, but its lot is not necessarily the lot that was scanned
          if (res.source === 'local_inventory') return { ...res.drug, saved: true, lot_number: '', expiry_date: '', location: '' };
          return { ...res.drug, saved: res.source === 'local_code' };
        } catch {
          online = false; // no internet: do not wait for a timeout on every other code
          return null;
        }
      };
      return previewImport(db, decodeImportFile(bytes), { lookup });
    },

    async applyImport(plan, picks, options) {
      return applyImport(db, plan, picks, options);
    },

    // Inventory counts
    async getCounts() {
      return { open: await getOpenCount(db), finished: await listFinishedCounts(db) };
    },
    async startCount(who) { return startCount(db, who); },
    async saveCountLine(payload, who) { return saveCountLine(db, payload, who); },
    async finishCount(id, who) { return finishCount(db, id, who); },

    // Feedback for the developer
    async getFeedback() { return { areas: FEEDBACK_AREAS, kinds: FEEDBACK_KINDS, items: await listFeedback(db) }; },
    async addFeedback(payload, { by }) {
      refuseIdBarcode(payload && payload.details);
      return addFeedback(db, payload, { by, version: APP_VERSION });
    },
    async deleteFeedback(id, who) { return deleteFeedback(db, id, who); },

    // Ledger Operations
    async getDashboard(options = {}) {
      return getInventoryDashboard(db, options);
    },

    async processCheckout(payload) {
      return processCheckout(db, {
        ...payload,
        operation_id: payload.operation_id || generateId('op_co'),
      });
    },

    async processReturn(payload) {
      return processReturn(db, {
        ...payload,
        operation_id: payload.operation_id || generateId('op_ret'),
      });
    },

    async processReconciliation(payload) {
      return processReconciliation(db, {
        ...payload,
        operation_id: payload.operation_id || generateId('op_rec'),
      });
    },

    async closeOutstandingLine(payload) {
      return closeOutstandingLine(db, {
        ...payload,
        operation_id: payload.operation_id || generateId('op_close'),
      });
    },

    // Read-only: match a code sent by the Android scanner to stock on hand
    async resolveScan(payload) {
      refuseIdBarcode(payload && payload.code, payload && payload.ndc);
      return resolveScan(db, payload, { getFdaDb });
    },

    async processUnlinkedReturn(payload) {
      return processUnlinkedReturn(db, {
        ...payload,
        operation_id: payload.operation_id || generateId('op_unlinked'),
      });
    },

    async processReversal(payload) {
      return processReversal(db, {
        ...payload,
        operation_id: payload.operation_id || generateId('op_rev'),
      });
    },

    async listOutstanding(search = '') {
      return listOutstandingCheckouts(db, search);
    },

    async listEvents(options = {}) {
      const events = await listInventoryEvents(db, options);
      const rows = await db.getAllAsync("SELECT checkout_id, received_by FROM checkouts WHERE received_by <> ''");
      const receivers = new Map(rows.map((c) => [c.checkout_id, c.received_by]));
      return events.map((e) => ({ ...e, received_by: (e.event_type === 'checkout' && receivers.get(e.checkout_id)) || '' }));
    },

    async listQuarantine(search = '') {
      return listQuarantineStock(db, search);
    },

    async getLineItemTallies(lineId) {
      return getLineItemTallies(db, lineId);
    },

    // CSV Builders + File Writer
    async buildCsvReport(type, filters = {}) {
      if (type === 'balances') return buildInventoryBalancesCsv(db);
      if (type === 'outstanding') return buildOutstandingCheckoutsCsv(db);
      if (type === 'history') return buildMovementHistoryCsv(db, filters);
      if (type === 'local_codes') return buildLocalCodesCsv(db);
      if (type === 'count') return buildInventoryCountCsv(db, filters);
      if (type === 'feedback') return buildFeedbackCsv(db);
      if (type === 'custody') return buildCustodyLogCsv(db);
      throw new Error(`Unknown export report type: ${type}`);
    },

    writeCsvFile(filePath, content) {
      return writeCsvFile(filePath, content);
    },

    async backupDatabase(destPath) {
      return db.backupTo(destPath);
    },

    async close() {
      await db.close();
    },
  };
  return service;
}
