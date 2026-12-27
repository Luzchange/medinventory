import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '..');
const srcRoot = path.resolve(desktopRoot, '..', 'src');
const coreDir = path.join(desktopRoot, 'core');
const vendorDir = path.join(desktopRoot, 'renderer', 'vendor');

fs.mkdirSync(coreDir, { recursive: true });
fs.mkdirSync(vendorDir, { recursive: true });

// Keep desktop core logic 100% synced with the shared Expo source files
const coreFiles = ['ledger.js', 'ndc.js', 'idcard.js', 'theme.js', 'time.js', 'fdaDbInfo.js'];
for (const file of coreFiles) {
  const from = path.join(srcRoot, file);
  const to = path.join(coreDir, file);
  if (!fs.existsSync(from)) {
    throw new Error(`Missing shared source file: ${from}`);
  }
  fs.copyFileSync(from, to);
}

// Mark desktop/core as ESM so Node/Electron loads shared ES modules cleanly without warnings
fs.writeFileSync(
  path.join(coreDir, 'package.json'),
  JSON.stringify({ type: 'module' }, null, 2) + '\n',
  'utf8'
);

// Bundle the offline FDA NDC Directory database (built by ../scripts/build-fda-db.mjs)
const fdaSrc = path.resolve(desktopRoot, '..', 'assets', 'fda_ndc.db');
const fdaDest = path.join(desktopRoot, 'data', 'fda_ndc.db');
if (!fs.existsSync(fdaSrc)) {
  throw new Error(`Missing offline FDA database: ${fdaSrc} (run: node scripts/build-fda-db.mjs)`);
}
fs.mkdirSync(path.dirname(fdaDest), { recursive: true });
const srcStat = fs.statSync(fdaSrc);
const destStat = fs.existsSync(fdaDest) ? fs.statSync(fdaDest) : null;
if (!destStat || destStat.size !== srcStat.size || destStat.mtimeMs < srcStat.mtimeMs) {
  fs.copyFileSync(fdaSrc, fdaDest);
  console.log(`[sync-core] Copied offline FDA database (${(srcStat.size / 1048576).toFixed(1)} MB)`);
}

// Camera barcode reader (ZXing C++ compiled to WebAssembly)
const readerDist = path.join(desktopRoot, 'node_modules', 'zxing-wasm', 'dist');
fs.copyFileSync(path.join(readerDist, 'iife', 'reader', 'index.js'), path.join(vendorDir, 'zxing-reader.js'));
fs.copyFileSync(path.join(readerDist, 'reader', 'zxing_reader.wasm'), path.join(vendorDir, 'zxing_reader.wasm'));

// Copy the @zxing/browser UMD bundle, which draws the QR labels
const zxingCandidates = [
  path.join(desktopRoot, 'node_modules', '@zxing', 'browser', 'umd', 'zxing-browser.min.js'),
  path.join(desktopRoot, 'node_modules', '@zxing', 'browser', 'umd', 'index.min.js'),
];
const zxingSrc = zxingCandidates.find((p) => fs.existsSync(p));
if (zxingSrc) {
  fs.copyFileSync(zxingSrc, path.join(vendorDir, 'zxing-browser.min.js'));
  console.log(`[sync-core] Synced core modules + ZXing browser bundle (${path.basename(zxingSrc)})`);
} else {
  console.log('[sync-core] Synced core modules (ZXing bundle not yet installed)');
}
