const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, session, screen } = require('electron');

let mainWindow = null;
let service = null;

function resolveDbPath() {
  for (const arg of process.argv) {
    if (arg.startsWith('--db-path=')) {
      return path.resolve(arg.slice('--db-path='.length));
    }
  }
  if (process.env.MEDINVENTORY_DB_PATH) {
    return path.resolve(process.env.MEDINVENTORY_DB_PATH);
  }
  return path.join(app.getPath('userData'), 'medinventory.db');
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
          label: 'Open Local Data Folder',
          click: () => {
            if (service) {
              const dbPath = service.getAppInfo().dbFilePath;
              if (dbPath && dbPath !== ':memory:') {
                shell.showItemInFolder(dbPath);
              }
            }
          },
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
          label: 'About MedInventory',
          click: () => {
            const info = service ? service.getAppInfo() : { dbFilePath: 'N/A', version: '1.0.0' };
            dialog.showMessageBox(mainWindow, {
              type: 'info',
              title: 'About MedInventory',
              message: `MedInventory Desktop v${info.version}`,
              detail:
                'Clinical Drug Inventory & Chain of Custody Ledger for Windows.\n\n' +
                `Local Database: ${info.dbFilePath}\n\n` +
                'DISCLAIMER — NO HIPAA / PHI OR PII:\n' +
                'MedInventory is NOT HIPAA-compliant software. Do NOT enter or store Protected Health Information (PHI), patient names, medical record numbers, or Personally Identifiable Information (PII) in any field, note, or export.\n\n' +
                'openFDA data is informational only and is not a substitute for clinical or pharmacy verification.',
            });
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function registerIpcHandlers() {
  ipcMain.handle('app:info', wrapIpc(() => service.getAppInfo()));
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

  ipcMain.handle('meds:list', wrapIpc((search) => service.listMedications(search)));
  ipcMain.handle('meds:add', wrapIpc((payload) => service.addMedication(payload)));
  ipcMain.handle('meds:update', wrapIpc((id, payload) => service.updateMedication(id, payload)));
  ipcMain.handle('meds:delete', wrapIpc((id) => service.deleteMedication(id)));
  ipcMain.handle('meds:findByNdc', wrapIpc((ndc) => service.findByNdc(ndc)));
  ipcMain.handle('meds:findByBarcode', wrapIpc((code) => service.findByBarcode(code)));
  ipcMain.handle('meds:lookupBarcode', wrapIpc((rawCode) => service.lookupBarcode(rawCode)));

  ipcMain.handle('ledger:dashboard', wrapIpc((options) => service.getDashboard(options)));
  ipcMain.handle('ledger:checkout', wrapIpc((payload) => service.processCheckout(payload)));
  ipcMain.handle('ledger:return', wrapIpc((payload) => service.processReturn(payload)));
  ipcMain.handle('ledger:reconcile', wrapIpc((payload) => service.processReconciliation(payload)));
  ipcMain.handle('ledger:unlinkedReturn', wrapIpc((payload) => service.processUnlinkedReturn(payload)));
  ipcMain.handle('ledger:reversal', wrapIpc((payload) => service.processReversal(payload)));
  ipcMain.handle('ledger:outstanding', wrapIpc((search) => service.listOutstanding(search)));
  ipcMain.handle('ledger:events', wrapIpc((options) => service.listEvents(options)));
  ipcMain.handle('ledger:quarantine', wrapIpc((search) => service.listQuarantine(search)));

  ipcMain.handle('csv:export', wrapIpc((type, options) => handleExportCsv(type, options)));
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
    minWidth: 460,
    minHeight: 460,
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
      if (isCompactDisplay) {
        mainWindow.maximize();
      }
      mainWindow.show();
    }
  });

  mainWindow.on('closed', () => {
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
    service = await createMedInventoryService(resolveDbPath());

    registerIpcHandlers();
    buildAppMenu();
    createWindow();
  }).catch((err) => {
    console.error('Failed to start MedInventory:', err);
    dialog.showErrorBox('MedInventory Startup Error', err && err.stack ? err.stack : String(err));
    app.quit();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', async () => {
    if (service) {
      try {
        await service.close();
      } catch {}
    }
  });
}
