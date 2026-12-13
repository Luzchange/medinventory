// Opens the bundled offline FDA NDC Directory database (assets/fda_ndc.db) on Android.
// The asset is copied into the app's SQLite folder on first use, and re-copied
// whenever a new app version ships a newer FDA data snapshot.
import * as SQLite from 'expo-sqlite';
import { FDA_DB_FILE, FDA_DB_VERSION } from './fdaDbInfo';

const ASSET = require('../assets/fda_ndc.db');
let fdaDbPromise = null;

async function readVersion(db) {
  try {
    const row = await db.getFirstAsync("SELECT value FROM meta WHERE key = 'data_version'");
    return row ? row.value : null;
  } catch {
    return null;
  }
}

export function getFdaDb() {
  if (!fdaDbPromise) {
    fdaDbPromise = (async () => {
      await SQLite.importDatabaseFromAssetAsync(FDA_DB_FILE, { assetId: ASSET });
      let db = await SQLite.openDatabaseAsync(FDA_DB_FILE);
      if ((await readVersion(db)) !== FDA_DB_VERSION) {
        // Older snapshot from a previous app version: replace it with the bundled one.
        await db.closeAsync();
        await SQLite.importDatabaseFromAssetAsync(FDA_DB_FILE, { assetId: ASSET, forceOverwrite: true });
        db = await SQLite.openDatabaseAsync(FDA_DB_FILE);
      }
      return db;
    })().catch((err) => {
      fdaDbPromise = null; // allow a retry on the next scan
      throw err;
    });
  }
  return fdaDbPromise;
}
