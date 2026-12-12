import {
  createDesktopDb,
  addMedication,
  updateMedication,
  deleteMedication,
  listMedications,
  findByNdc,
  findByBarcode,
  inferStockUnit,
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

    // openFDA NDC Lookup + local prefill match
    async lookupBarcode(rawCode) {
      const code = String(rawCode || '').trim();
      if (!code) throw new Error('Please enter or scan a barcode or NDC.');
      const digits = extractNdcDigits(code);
      const candidates = productNdcCandidates(digits, code);
      const drug = await lookupByBarcode(code);
      let existing = null;
      if (drug && drug.ndc) {
        existing = await findByNdc(db, drug.ndc);
      } else {
        const localMatches = await findByBarcode(db, code);
        if (localMatches && localMatches.length) existing = localMatches[0];
      }
      return {
        found: Boolean(drug),
        drug,
        existing,
        digits,
        candidates,
        inferredUnit: drug ? inferStockUnit(drug.dosage_form, drug.package_description) : 'tablets',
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
