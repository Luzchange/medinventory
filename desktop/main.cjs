const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, session, screen } = require('electron');

let mainWindow = null;
let service = null;
let createServiceFn = null;
let scanServer = null;
let custody = null;
let chipWatcher = null; // null where Windows card readers are not available

function getDefaultLocalDataDir() {
  if (process.platform === 'win32') {
    const localBase = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localBase, 'MedInventory');
  }
  return app.getPath('userData');
}

function getStorageConfigPath() {
  return path.join(getDefaultLocalDataDir(), 'storage-config.json');
}

function readStorageConfig() {
  try {
    const cfgPath = getStorageConfigPath();
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (parsed && typeof parsed.dbDir === 'string' && parsed.dbDir.trim()) {
        return { dbDir: path.resolve(parsed.dbDir.trim()) };
      }
    }
  } catch {}
  return { dbDir: null };
}

function writeStorageConfig(dbDir) {
  const cfgPath = getStorageConfigPath();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  if (!dbDir) {
    if (fs.existsSync(cfgPath)) fs.unlinkSync(cfgPath);
    return;
  }
  fs.writeFileSync(cfgPath, JSON.stringify({ dbDir: path.resolve(dbDir) }, null, 2) + '\n', 'utf8');
}

// ---------------- Android scanner endpoint settings ----------------
const DEFAULT_SCAN_SETTINGS = { enabled: true, port: 8765 };

function getScanConfigPath() {
  return path.join(getDefaultLocalDataDir(), 'scan-config.json');
}

function isValidPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

function readScanSettings() {
  const cliPort = process.argv.find((a) => a.startsWith('--scan-port='));
  if (cliPort) return { enabled: true, port: Number(cliPort.slice('--scan-port='.length)) || 0 };
  try {
    const saved = JSON.parse(fs.readFileSync(getScanConfigPath(), 'utf8'));
    return {
      enabled: saved.enabled !== false,
      port: isValidPort(saved.port) ? saved.port : DEFAULT_SCAN_SETTINGS.port,
    };
  } catch {
    return { ...DEFAULT_SCAN_SETTINGS };
  }
}

function getScanStatus() {
  const settings = readScanSettings();
  return { ...settings, ...scanServer.status(), port: scanServer.status().port || settings.port };
}

async function applyScanSettings() {
  const { enabled, port } = readScanSettings();
  if (enabled) await scanServer.start(port);
  else await scanServer.stop();
  return getScanStatus();
}

async function handleConfigureScan(options = {}) {
  const next = { ...readScanSettings(), ...options };
  if (!isValidPort(next.port)) throw new Error('Port must be a whole number from 1024 to 65535.');
  const cfgPath = getScanConfigPath();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify({ enabled: Boolean(next.enabled), port: next.port }, null, 2) + '\n', 'utf8');
  return applyScanSettings();
}

// Hand a scan to the open window. Returns false when there is no window to show it in.
function deliverScan(result) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.webContents.send('scan:received', result);
  return true;
}

function sendToWindow(channel, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  mainWindow.webContents.send(channel, payload);
  return true;
}

// An ID card read by the phone, for the dialog that is open now
async function deliverIdentity(payload) {
  const person = await custody.receiveFromPhone(payload);
  return { delivered: Boolean(person) && Boolean(sendToWindow('member:card', person)), linked: Boolean(person && person.name) };
}

// Every stock change needs a signed-in member, whose name replaces whatever the window sent
const asMember = (fn) => wrapIpc(async (payload) => fn({ ...payload, operator: await custody.requireLabel() }));

const STOCK_FIELDS = { quantity: 'quantity', stock_unit: 'unit', lot_number: 'lot', expiry_date: 'expires', location: 'location', notes: 'notes' };
const CODE_FIELDS = {
  code_value: 'code', code_type: 'type', label: 'label', medication_id: 'linked stock', brand_name: 'brand', generic_name: 'generic', ndc: 'NDC',
  strength: 'strength', dosage_form: 'form', route: 'route', labeler: 'labeler', stock_unit: 'unit', lot_number: 'lot', expiry_date: 'expires', location: 'location', notes: 'notes',
};
const stockName = (m) => `${[m.brand_name || m.generic_name || m.ndc, m.strength].filter(Boolean).join(' ')}, lot ${m.lot_number || 'N/A'}`;
const codeName = (c) => `${c.label || c.code_value} (${c.code_value})`;

// Needs a signed-in member, then logs what the edit changed. `find` returns the record before and after it.
const loggedEdit = ({ added, edited, deleted }, find, name, fields, fn) => wrapIpc(async (...args) => {
  await custody.requireLabel();
  const before = await find(args[0]);
  const result = await fn(...args);
  const after = (before || result) ? await find(before || result) : null;
  if (!before && !after) return result; // the record was already gone
  if (!after) await custody.recordEdit(deleted, name(before));
  else if (!before) await custody.recordEdit(added, `${name(after)}${after.quantity === undefined ? '' : `: ${after.quantity} ${after.stock_unit}`}`);
  else {
    const changes = custody.describeChanges(before, after, fields);
    if (changes) await custody.recordEdit(edited, `${name(before)}: ${changes}`);
  }
  return result;
});

const STOCK_ACTIONS = { added: 'stock_added', edited: 'stock_edited', deleted: 'stock_deleted' };
const CODE_ACTIONS = { added: 'code_added', edited: 'code_edited', deleted: 'code_deleted' };
// meds:add always creates a row, so only an ID (edit, delete) or a saved result can be looked up
const findStock = (ref) => (typeof ref === 'object' && !(ref && ref.id) ? null : service.getMedication(typeof ref === 'object' ? ref.id : ref));
const findCode = (ref) => service.getLocalCode(typeof ref === 'object' ? ref : { id: ref });
const stockEdit = (fn) => loggedEdit(STOCK_ACTIONS, findStock, stockName, STOCK_FIELDS, fn);
const codeEdit = (fn) => loggedEdit(CODE_ACTIONS, findCode, codeName, CODE_FIELDS, fn);

function getCliOrEnvDbOverride() {
  for (const arg of process.argv) {
    if (arg.startsWith('--db-path=')) {
      return path.resolve(arg.slice('--db-path='.length));
    }
  }
  if (process.env.MEDINVENTORY_DB_PATH) {
    return path.resolve(process.env.MEDINVENTORY_DB_PATH);
  }
  return null;
}

function resolveDbPath() {
  const override = getCliOrEnvDbOverride();
  if (override) return override;

  const cfg = readStorageConfig();
  if (cfg.dbDir) {
    return path.join(cfg.dbDir, 'medinventory.db');
  }

  const defaultDir = getDefaultLocalDataDir();
  const defaultDbPath = path.join(defaultDir, 'medinventory.db');

  // One-time seamless migration if a legacy database exists in AppData\Roaming
  if (!fs.existsSync(defaultDbPath)) {
    try {
      const legacyRoamingDb = path.join(app.getPath('userData'), 'medinventory.db');
      if (
        path.resolve(legacyRoamingDb).toLowerCase() !== path.resolve(defaultDbPath).toLowerCase() &&
        fs.existsSync(legacyRoamingDb)
      ) {
        fs.mkdirSync(defaultDir, { recursive: true });
        fs.copyFileSync(legacyRoamingDb, defaultDbPath);
      }
    } catch {}
  }

  return defaultDbPath;
}

function getExtendedAppInfo() {
  const base = service ? service.getAppInfo() : { dbFilePath: '', platform: process.platform, arch: process.arch, version: app.getVersion() };
  const defaultDbPath = path.join(getDefaultLocalDataDir(), 'medinventory.db');
  const isOverride = Boolean(getCliOrEnvDbOverride());
  const isDefaultPath =
    !isOverride &&
    base.dbFilePath &&
    path.resolve(base.dbFilePath).toLowerCase() === path.resolve(defaultDbPath).toLowerCase();
  return {
    ...base,
    defaultDbPath,
    defaultDataDir: getDefaultLocalDataDir(),
    isDefaultPath,
    isCliOverride: isOverride,
  };
}

async function switchDbDirectory(newDir, persistConfig = true) {
  if (getCliOrEnvDbOverride()) {
    throw new Error('Storage folder cannot be changed while launched with a --db-path override.');
  }
  const resolvedDir = path.resolve(newDir);
  fs.mkdirSync(resolvedDir, { recursive: true });

  // Verify folder is writable before modifying state
  const probeFile = path.join(resolvedDir, `.medinv-write-test-${process.pid}-${Date.now()}.tmp`);
  try {
    fs.writeFileSync(probeFile, 'ok');
    fs.unlinkSync(probeFile);
  } catch (err) {
    throw new Error(`Selected folder is not writable: ${err.message}`);
  }

  const targetDbPath = path.join(resolvedDir, 'medinventory.db');
  const currentDbPath = service ? service.getAppInfo().dbFilePath : '';
  if (currentDbPath && path.resolve(currentDbPath).toLowerCase() === path.resolve(targetDbPath).toLowerCase()) {
    if (persistConfig) {
      const isDef = path.resolve(resolvedDir).toLowerCase() === path.resolve(getDefaultLocalDataDir()).toLowerCase();
      writeStorageConfig(isDef ? null : resolvedDir);
    }
    return { unchanged: true, ...getExtendedAppInfo() };
  }

  const existedAtTarget = fs.existsSync(targetDbPath);
  if (!existedAtTarget && service) {
    await service.backupDatabase(targetDbPath);
  }

  const previousService = service;
  const nextService = await createServiceFn(targetDbPath);
  service = nextService;

  if (previousService) {
    try { await previousService.close(); } catch {}
  }

  if (persistConfig) {
    const isDef = path.resolve(resolvedDir).toLowerCase() === path.resolve(getDefaultLocalDataDir()).toLowerCase();
    writeStorageConfig(isDef ? null : resolvedDir);
  }

  return {
    unchanged: false,
    copiedExisting: !existedAtTarget,
    openedExisting: existedAtTarget,
    ...getExtendedAppInfo(),
  };
}

async function handleChangeDbFolder(options = {}) {
  let chosenDir = options && options.dirPath;
  if (!chosenDir) {
    const currentDir = service && service.getAppInfo().dbFilePath
      ? path.dirname(service.getAppInfo().dbFilePath)
      : getDefaultLocalDataDir();
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose Local Storage Folder for MedInventory Database',
      defaultPath: currentDir,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths || !res.filePaths.length) {
      return { canceled: true };
    }
    chosenDir = res.filePaths[0];
  }
  const result = await switchDbDirectory(chosenDir, true);
  return { canceled: false, ...result };
}

async function handleResetDbFolder() {
  const defaultDir = getDefaultLocalDataDir();
  const result = await switchDbDirectory(defaultDir, true);
  return { canceled: false, ...result };
}

function wrapIpc(handler) {
  return async (_event, ...args) => {
    try {
      const data = await handler(...args);
      return { ok: true, data };
    } catch (err) {
      return {
        ok: false,
        error: err && err.message ? err.message : String(err),
      };
    }
  };
}

async function handleExportCsv(type, options = {}) {
  const report = await service.buildCsvReport(type, options.filters || {});
  let targetPath = options.savePath;

  if (!targetPath) {
    const defaultDir = app.getPath('documents') || app.getPath('downloads');
    const result = await dialog.showSaveDialog(mainWindow, {
      title: `Save ${report.defaultFilename}`,
      defaultPath: path.join(defaultDir, report.defaultFilename),
      filters: [{ name: 'CSV Spreadsheet', extensions: ['csv'] }],
    });
    if (result.canceled || !result.filePath) {
      return { canceled: true };
    }
    targetPath = result.filePath;
  }

  const saved = service.writeCsvFile(targetPath, report.content);
  return {
    canceled: false,
    path: saved.path,
    bytes: saved.bytes,
    rowCount: report.rowCount,
    filename: path.basename(saved.path),
  };
}

let openImport = null; // the list being previewed: { id, plan, filename }

async function handleImportOpen() {
  await custody.requireLabel();
  let filePath = process.env.MEDINVENTORY_IMPORT_FILE; // stands in for the file picker in automated tests
  if (!filePath) {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Import Scanned Medications',
      defaultPath: app.getPath('documents'),
      properties: ['openFile'],
      filters: [{ name: 'CSV or text list', extensions: ['csv', 'txt', 'tsv'] }],
    });
    if (result.canceled || !result.filePaths.length) return { canceled: true };
    filePath = result.filePaths[0];
  }
  const plan = await service.previewImport(fs.readFileSync(filePath));
  openImport = { id: String(Date.now()), plan, filename: path.basename(filePath) };
  return { canceled: false, id: openImport.id, filename: openImport.filename, ...plan };
}

async function handleImportApply({ id, picks }) {
  await custody.requireLabel();
  if (!openImport || openImport.id !== id) throw new Error('This list is out of date. Open the file again.');
  const { plan, filename } = openImport;
  openImport = null; // a second click must not add the stock twice
  try {
    return await service.applyImport(plan, picks, { filename, log: (tx, detail) => custody.recordEdit('stock_imported', detail, tx) });
  } catch (err) {
    openImport = { id, plan, filename }; // nothing was saved, so it can be corrected
    throw err;
  }
}

// The member's name comes from the sign-in, never from the window
const asCounter = (fn) => wrapIpc(async (payload) => {
  const by = await custody.requireLabel();
  return fn(payload, { by, method: custody.current().method, log: (tx, action, detail) => custody.recordEdit(action, detail, tx) });
});

const EMAIL_REPORTS = { balances: 'stock report', count: 'inventory count report', feedback: 'feedback list' };
let emailReport = null; // the report saved last
const getEmailConfigPath = () => path.join(getDefaultLocalDataDir(), 'email-config.json');

// Feedback goes to the developer and reports to the unit, so each address is remembered separately
const addressKey = (type) => (type === 'feedback' ? 'feedbackTo' : 'to');

function readEmailConfig() {
  try {
    return JSON.parse(fs.readFileSync(getEmailConfigPath(), 'utf8')) || {};
  } catch {
    return {};
  }
}

function parseEmailTo(raw) {
  const list = String(raw || '').split(/[\s,;]+/).filter(Boolean);
  const bad = list.find((a) => !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>".]{2,}$/.test(a));
  if (bad) throw new Error(`"${bad}" is not a complete email address.`);
  if (list.length > 10) throw new Error('Enter up to 10 email addresses.');
  return list.join(',');
}

// Gmail links cannot carry an attachment, so the report is saved and the member drags it onto the draft.
// The link stays in the browser history, so it holds no staff names or medications.
async function handleEmailPrepare(type, filters) {
  await custody.requireLabel();
  if (!EMAIL_REPORTS[type]) throw new Error('Only the stock, inventory count and feedback reports can be emailed.');
  const report = await service.buildCsvReport(type, filters || {});
  const dir = process.env.MEDINVENTORY_REPORT_DIR || path.join(app.getPath('documents'), 'MedInventory Reports');
  const base = report.defaultFilename.replace(/\.csv$/, '');
  let target = path.join(dir, `${base}.csv`);
  for (let n = 2; fs.existsSync(target); n += 1) target = path.join(dir, `${base} (${n}).csv`);
  const saved = service.writeCsvFile(target, report.content);
  const filename = path.basename(saved.path);
  await custody.recordEdit('email_prepared', filename);
  emailReport = { filename, type, title: EMAIL_REPORTS[type] };
  return { path: saved.path, filename, savedTo: String(readEmailConfig()[addressKey(type)] || '') };
}

async function handleEmailOpenDraft({ to = '', remember = false } = {}) {
  await custody.requireLabel();
  if (!emailReport) throw new Error('Create the report first.');
  const { filename, title, type } = emailReport;
  const recipients = parseEmailTo(to);
  fs.mkdirSync(path.dirname(getEmailConfigPath()), { recursive: true });
  fs.writeFileSync(getEmailConfigPath(), `${JSON.stringify({ ...readEmailConfig(), [addressKey(type)]: remember ? recipients : '' })}\n`, 'utf8');
  const query = new URLSearchParams({
    view: 'cm', fs: '1', ...(recipients && { to: recipients }), su: `MedInventory ${title}`, body: `The ${title} is attached: ${filename}`,
  });
  const url = `https://mail.google.com/mail/?${query}`;
  // Automated tests check the link without opening a browser
  if (!process.env.MEDINVENTORY_REPORT_DIR) await shell.openExternal(url);
  await custody.recordEdit('email_draft', `${filename}${recipients ? ` to ${recipients.replaceAll(',', ', ')}` : ''}`);
  return process.env.MEDINVENTORY_REPORT_DIR ? { url } : { opened: true };
}

async function handleBackupDb(options = {}) {
  let targetPath = options.savePath;
  if (!targetPath) {
    const stamp = new Date().toISOString().slice(0, 10);
    const defaultDir = app.getPath('documents') || app.getPath('downloads');
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Backup MedInventory SQLite Database',
      defaultPath: path.join(defaultDir, `medinventory-backup-${stamp}.db`),
      filters: [{ name: 'SQLite Database', extensions: ['db', 'sqlite'] }],
    });
    if (result.canceled || !result.filePath) {
      return { canceled: true };
    }
    targetPath = result.filePath;
  }

  const backup = await service.backupDatabase(targetPath);
  return { canceled: false, ...backup };
}

function buildAppMenu() {
  const template = [
    {
      label: 'File',
      submenu: [
        {
          label: 'Export Stock Balances (CSV)...',
          accelerator: 'Ctrl+Shift+B',
          click: () => mainWindow && mainWindow.webContents.send('menu:export', 'balances'),
        },
        {
          label: 'Export Outstanding Check-Outs (CSV)...',
          accelerator: 'Ctrl+Shift+O',
          click: () => mainWindow && mainWindow.webContents.send('menu:export', 'outstanding'),
        },
        {
          label: 'Export Movement Ledger (CSV)...',
          accelerator: 'Ctrl+Shift+L',
          click: () => mainWindow && mainWindow.webContents.send('menu:export', 'history'),
        },
        { type: 'separator' },
        {
          label: 'Backup SQLite Database...',
          click: () => mainWindow && mainWindow.webContents.send('menu:backup'),
        },
        {
          label: 'Change Local Storage Folder...',
          click: () => mainWindow && mainWindow.webContents.send('menu:storage'),
        },
        {
          label: 'Open Local Data Folder',
          click: () => {
            if (service) {
              const dbPath = service.getAppInfo().dbFilePath;
              if (dbPath && dbPath !== ':memory:') {
                if (fs.existsSync(dbPath)) shell.showItemInFolder(dbPath);
                else shell.openPath(path.dirname(dbPath));
              }
            }
          },
        },
        {
          label: 'Phone Barcode Scanner...',
          click: () => mainWindow && mainWindow.webContents.send('menu:scanner'),
        },
        { type: 'separator' },
        { role: 'quit', label: 'Exit' },
      ],
    },
    {
      label: 'Navigate',
      submenu: [
        { label: 'Hub (Dashboard)', accelerator: 'Alt+1', click: () => mainWindow && mainWindow.webContents.send('menu:navigate', 'dash') },
        { label: 'Check Out', accelerator: 'Alt+2', click: () => mainWindow && mainWindow.webContents.send('menu:navigate', 'checkout') },
        { label: 'Return / Account', accelerator: 'Alt+3', click: () => mainWindow && mainWindow.webContents.send('menu:navigate', 'return') },
        { label: 'Outstanding', accelerator: 'Alt+4', click: () => mainWindow && mainWindow.webContents.send('menu:navigate', 'outstanding') },
        { label: 'Stock Inventory', accelerator: 'Alt+5', click: () => mainWindow && mainWindow.webContents.send('menu:navigate', 'inv') },
        { label: 'Audit Ledger', accelerator: 'Alt+6', click: () => mainWindow && mainWindow.webContents.send('menu:navigate', 'history') },
        { label: 'Scan / Add Drug', accelerator: 'Alt+7', click: () => mainWindow && mainWindow.webContents.send('menu:navigate', 'scan') },
        { label: 'Feedback', accelerator: 'Alt+8', click: () => mainWindow && mainWindow.webContents.send('menu:navigate', 'feedback') },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'About Developer & Compliance',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('menu:about');
            }
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function registerIpcHandlers() {
  // A file:// page cannot fetch the reader itself
  ipcMain.handle('app:barcodeReader', wrapIpc(() => fs.promises.readFile(path.join(__dirname, 'renderer', 'vendor', 'zxing_reader.wasm'))));
  ipcMain.handle('app:info', wrapIpc(() => getExtendedAppInfo()));
  ipcMain.handle('app:openDataFolder', wrapIpc(() => {
    const dbPath = service.getAppInfo().dbFilePath;
    if (dbPath && dbPath !== ':memory:') {
      if (fs.existsSync(dbPath)) shell.showItemInFolder(dbPath);
      else shell.openPath(path.dirname(dbPath));
      return { opened: true, path: dbPath };
    }
    return { opened: false };
  }));
  ipcMain.handle('app:showInFolder', wrapIpc((targetPath) => {
    if (targetPath && fs.existsSync(targetPath)) {
      shell.showItemInFolder(targetPath);
      return { opened: true };
    }
    return { opened: false };
  }));
  ipcMain.handle('app:backupDb', wrapIpc((opts) => handleBackupDb(opts)));
  ipcMain.handle('app:changeDbFolder', wrapIpc((opts) => handleChangeDbFolder(opts)));
  ipcMain.handle('app:resetDbFolder', wrapIpc(() => handleResetDbFolder()));

  ipcMain.handle('meds:list', wrapIpc((search) => service.listMedications(search)));
  ipcMain.handle('meds:add', stockEdit((payload) => service.addMedication(payload)));
  ipcMain.handle('meds:update', stockEdit((id, payload) => service.updateMedication(id, payload)));
  ipcMain.handle('meds:delete', stockEdit((id) => service.deleteMedication(id)));
  ipcMain.handle('meds:findByNdc', wrapIpc((ndc) => service.findByNdc(ndc)));
  ipcMain.handle('meds:findByBarcode', wrapIpc((code) => service.findByBarcode(code)));
  ipcMain.handle('meds:lookupBarcode', wrapIpc((rawCode) => service.lookupBarcode(rawCode)));

  ipcMain.handle('import:open', wrapIpc(() => handleImportOpen()));
  ipcMain.handle('import:apply', wrapIpc((payload) => handleImportApply(payload)));

  ipcMain.handle('count:list', wrapIpc(() => service.getCounts()));
  ipcMain.handle('count:start', asCounter((_payload, who) => service.startCount(who)));
  ipcMain.handle('count:save', asCounter((payload, who) => service.saveCountLine(payload, who)));
  ipcMain.handle('count:finish', asCounter((id, who) => service.finishCount(id, who)));
  ipcMain.handle('feedback:list', wrapIpc(() => service.getFeedback()));
  ipcMain.handle('feedback:add', asCounter((payload, who) => service.addFeedback(payload, who)));
  ipcMain.handle('feedback:delete', asCounter((id, who) => service.deleteFeedback(id, who)));
  ipcMain.handle('email:prepare', wrapIpc((type, filters) => handleEmailPrepare(type, filters)));
  ipcMain.handle('email:openDraft', wrapIpc((options) => handleEmailOpenDraft(options)));

  ipcMain.handle('codes:list', wrapIpc((search) => service.listLocalCodes(search)));
  ipcMain.handle('codes:find', wrapIpc((codeValue) => service.findLocalCode(codeValue)));
  ipcMain.handle('codes:save', codeEdit((payload) => service.saveLocalCode(payload)));
  ipcMain.handle('codes:delete', codeEdit((id) => service.deleteLocalCode(id)));

  ipcMain.handle('ledger:dashboard', wrapIpc((options) => service.getDashboard(options)));
  ipcMain.handle('ledger:checkout', asMember((payload) => service.processCheckout(payload)));
  ipcMain.handle('ledger:return', asMember((payload) => service.processReturn(payload)));
  ipcMain.handle('ledger:reconcile', asMember((payload) => service.processReconciliation(payload)));
  ipcMain.handle('ledger:closeLine', asMember((payload) => service.closeOutstandingLine(payload)));
  ipcMain.handle('ledger:unlinkedReturn', asMember((payload) => service.processUnlinkedReturn(payload)));
  ipcMain.handle('ledger:reversal', asMember((payload) => service.processReversal(payload)));
  ipcMain.handle('ledger:outstanding', wrapIpc((search) => service.listOutstanding(search)));
  ipcMain.handle('ledger:events', wrapIpc((options) => service.listEvents(options)));
  ipcMain.handle('ledger:quarantine', wrapIpc((search) => service.listQuarantine(search)));

  ipcMain.handle('member:current', wrapIpc(() => custody.current()));
  ipcMain.handle('member:openDialog', wrapIpc(() => {
    custody.openDialog();
    if (chipWatcher) chipWatcher.start({ acceptPresent: !custody.current() });
    else sendToWindow('member:reader', 'Card readers cannot be used on this computer. Use the camera or phone.');
  }));
  ipcMain.handle('member:closeDialog', wrapIpc(() => {
    if (chipWatcher) chipWatcher.stop();
    custody.closeDialog();
  }));
  ipcMain.handle('member:readCard', wrapIpc((raw) => custody.readCard(raw)));
  ipcMain.handle('member:signIn', wrapIpc((name) => custody.signIn(name)));
  ipcMain.handle('member:signOut', wrapIpc(() => custody.signOut()));
  ipcMain.handle('member:recipient', wrapIpc((name) => custody.recipient(name)));
  ipcMain.handle('member:isIdBarcode', wrapIpc((raw) => custody.isIdBarcode(raw)));
  ipcMain.handle('member:touch', wrapIpc(() => custody.touch()));
  ipcMain.handle('member:log', wrapIpc((search) => custody.list(search)));

  ipcMain.handle('scan:status', wrapIpc(() => getScanStatus()));
  ipcMain.handle('scan:configure', wrapIpc((options) => handleConfigureScan(options)));

  ipcMain.handle('csv:export', wrapIpc((type, options) => handleExportCsv(type, options)));
}

function fitWindowToCurrentDisplay(win, maximizeIfCompact = false) {
  if (!win || win.isDestroyed()) return;
  const bounds = win.getBounds();
  const display = screen.getDisplayMatching(bounds) || screen.getPrimaryDisplay();
  const workArea = display.workArea || { x: 0, y: 0, width: 1280, height: 800 };
  const isCompactDisplay = workArea.width <= 1100 || workArea.height <= 720;

  win.setAutoHideMenuBar(isCompactDisplay);
  if (isCompactDisplay) {
    win.setMenuBarVisibility(false);
  }

  if (maximizeIfCompact && isCompactDisplay) {
    win.maximize();
    return;
  }

  if (!win.isMaximized()) {
    const newW = Math.min(bounds.width, workArea.width);
    const newH = Math.min(bounds.height, workArea.height);
    const newX = Math.max(workArea.x, Math.min(bounds.x, workArea.x + workArea.width - newW));
    const newY = Math.max(workArea.y, Math.min(bounds.y, workArea.y + workArea.height - newH));
    win.setBounds({ x: newX, y: newY, width: newW, height: newH });
  }
}

function createWindow() {
  const iconPng = path.join(__dirname, 'assets', 'icon.png');
  const iconIco = path.join(__dirname, 'assets', 'icon.ico');
  const iconPath = fs.existsSync(iconIco) ? iconIco : (fs.existsSync(iconPng) ? iconPng : undefined);

  const workArea = screen.getPrimaryDisplay().workAreaSize || { width: 1280, height: 800 };
  const isCompactDisplay = workArea.width <= 1100 || workArea.height <= 720;

  mainWindow = new BrowserWindow({
    width: Math.min(1280, workArea.width),
    height: Math.min(840, workArea.height),
    minWidth: 340,
    minHeight: 420,
    title: 'MedInventory — Clinical Drug Inventory & Chain of Custody',
    backgroundColor: '#F5F7FA',
    icon: iconPath,
    autoHideMenuBar: isCompactDisplay,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      fitWindowToCurrentDisplay(mainWindow, true);
      mainWindow.show();
    }
  });

  const handleDisplayChange = () => fitWindowToCurrentDisplay(mainWindow, false);
  screen.on('display-metrics-changed', handleDisplayChange);
  screen.on('display-added', handleDisplayChange);
  screen.on('display-removed', handleDisplayChange);

  mainWindow.on('closed', () => {
    screen.removeListener('display-metrics-changed', handleDisplayChange);
    screen.removeListener('display-added', handleDisplayChange);
    screen.removeListener('display-removed', handleDisplayChange);
    mainWindow = null;
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

// Single-instance lock (skipped if custom --db-path is passed for isolated tests)
const hasCustomDbArg = process.argv.some((a) => a.startsWith('--db-path=')) || Boolean(process.env.MEDINVENTORY_DB_PATH);
const gotLock = hasCustomDbArg ? true : app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    // Allow webcam media permissions exclusively for our local bundled UI
    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
      const url = webContents.getURL() || '';
      if (permission === 'media' && url.startsWith('file://')) {
        return callback(true);
      }
      return callback(false);
    });

    const apiModuleUrl = pathToFileURL(path.join(__dirname, 'backend', 'api.mjs')).href;
    const { createMedInventoryService } = await import(apiModuleUrl);
    createServiceFn = createMedInventoryService;
    service = await createServiceFn(resolveDbPath());

    const { createScanServer } = await import(pathToFileURL(path.join(__dirname, 'backend', 'scan-server.mjs')).href);
    scanServer = createScanServer({
      version: app.getVersion(),
      resolveScan: (payload) => service.resolveScan(payload), // read `service` late: it is replaced when the storage folder changes
      onScan: deliverScan,
      onIdentity: deliverIdentity,
    });

    const { createCustody } = await import(pathToFileURL(path.join(__dirname, 'backend', 'custody.mjs')).href);
    custody = createCustody({ getDb: () => service.db, onChange: (member) => sendToWindow('member:changed', member) });
    const { createChipWatcher, openWinscard } = await import(pathToFileURL(path.join(__dirname, 'backend', 'chip.mjs')).href);
    // Tests on the source code can stand in for a reader; the installed app always uses the real one
    const chipReader = !app.isPackaged && process.env.MEDINV_TEST_READER ? require(process.env.MEDINV_TEST_READER) : openWinscard();
    if (chipReader) {
      chipWatcher = createChipWatcher({
        ...chipReader,
        onCard: (person) => {
          const card = custody.receiveFromChip(person);
          if (card) sendToWindow('member:card', card);
        },
        onStatus: (message) => sendToWindow('member:reader', message),
      });
    }
    setInterval(() => custody.checkIdle().catch((err) => console.error('Sign-out failed:', err)), 15000);

    registerIpcHandlers();
    buildAppMenu();
    createWindow();
    // A busy port must not stop the app; the scanner panel shows the error instead
    await applyScanSettings();
  }).catch((err) => {
    console.error('Failed to start MedInventory:', err);
    dialog.showErrorBox('MedInventory Startup Error', err && err.stack ? err.stack : String(err));
    app.quit();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  // Electron does not wait for async work here, so hold the first quit until the sign-out is saved
  let closing = false;
  app.on('before-quit', async (event) => {
    if (closing) return;
    closing = true;
    event.preventDefault();
    if (scanServer) scanServer.stop();
    if (chipWatcher) chipWatcher.stop();
    try {
      if (custody) await custody.signOut('app_closed');
    } catch (err) {
      console.error('Sign-out failed:', err);
    }
    try {
      if (service) await service.close();
    } catch {}
    app.quit();
  });
}
