import {
  createDesktopDb,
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
  processUnlinkedReturn,
  processReversal,
  getLineItemTallies,
  getInventoryDashboard,
  listOutstandingCheckouts,
  listInventoryEvents,
  listQuarantineStock,
} from '../core/ledger.js';
import {
  extractNdcDigits,
  productNdcCandidates,
  lookupByBarcode,
} from '../core/ndc.js';
import {
  buildInventoryBalancesCsv,
  buildMovementHistoryCsv,
  buildOutstandingCheckoutsCsv,
  buildLocalCodesCsv,
  writeCsvFile,
} from './csv.mjs';

export async function createMedInventoryService(dbFilePath) {
  const db = await createDesktopDb(dbFilePath);

  return {
    db,

    getAppInfo() {
      return {
        dbFilePath: db.dbFilePath,
        platform: process.platform,
        arch: process.arch,
        version: '1.0.0',
      };
    },

    // Medications CRUD
    async listMedications(search = '') {
      return listMedications(db, search);
    },

    async addMedication(payload) {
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
      return upsertLocalCode(db, payload);
    },

    async deleteLocalCode(id) {
      await deleteLocalCode(db, id);
      return { ok: true };
    },

    // Offline-first Lookup: 1) Local QR/Barcode Registry -> 2) openFDA NDC -> 3) Local Medications fallback
    async lookupBarcode(rawCode) {
      const code = String(rawCode || '').trim();
      if (!code) throw new Error('Please enter or scan a QR code, barcode, or NDC.');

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

      // 2. Try openFDA NDC lookup if input yields NDC candidates
      const digits = extractNdcDigits(code);
      const candidates = productNdcCandidates(digits, code);
      let drug = null;
      let fdaError = null;
      if (candidates.length > 0) {
        try {
          drug = await lookupByBarcode(code);
        } catch (err) {
          fdaError = err;
        }
      }

      if (drug) {
        const existing = drug.ndc ? await findByNdc(db, drug.ndc) : null;
        return {
          found: true,
          source: 'fda',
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

      if (fdaError) throw fdaError;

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
      return listInventoryEvents(db, options);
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
}
