// Stands in for a card reader in the interface test. The file named by MEDINV_TEST_READER_STATE holds what it sees.
const fs = require('node:fs');

const state = () => { try { return JSON.parse(fs.readFileSync(process.env.MEDINV_TEST_READER_STATE, 'utf8')); } catch { return {}; } };
module.exports = {
  readers: async () => (state().readers || []),
  read: async () => state().person,
};
