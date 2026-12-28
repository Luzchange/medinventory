const { contextBridge, ipcRenderer } = require('electron');

async function invoke(channel, ...args) {
  const res = await ipcRenderer.invoke(channel, ...args);
  if (!res || !res.ok) {
    throw new Error((res && res.error) || `Operation failed: ${channel}`);
  }
  return res.data;
}

contextBridge.exposeInMainWorld('medInventory', {
  app: {
    info: () => invoke('app:info'),
    barcodeReader: () => invoke('app:barcodeReader'),
    openDataFolder: () => invoke('app:openDataFolder'),
    showInFolder: (filePath) => invoke('app:showInFolder', filePath),
    backupDb: (options) => invoke('app:backupDb', options),
    changeDbFolder: (options) => invoke('app:changeDbFolder', options),
    resetDbFolder: () => invoke('app:resetDbFolder'),
  },
  meds: {
    list: (search = '') => invoke('meds:list', search),
    add: (payload) => invoke('meds:add', payload),
    update: (id, payload) => invoke('meds:update', id, payload),
    delete: (id) => invoke('meds:delete', id),
    findByNdc: (ndc) => invoke('meds:findByNdc', ndc),
    findByBarcode: (code) => invoke('meds:findByBarcode', code),
    lookupBarcode: (rawCode) => invoke('meds:lookupBarcode', rawCode),
  },
  stockImport: {
    open: () => invoke('import:open'),
    apply: (payload) => invoke('import:apply', payload),
  },
  counts: {
    list: () => invoke('count:list'),
    start: () => invoke('count:start'),
    save: (payload) => invoke('count:save', payload),
    finish: (id) => invoke('count:finish', id),
  },
  feedback: {
    list: () => invoke('feedback:list'),
    add: (payload) => invoke('feedback:add', payload),
    delete: (id) => invoke('feedback:delete', id),
  },
  email: {
    prepare: (type, filters = {}) => invoke('email:prepare', type, filters),
    openDraft: (options = {}) => invoke('email:openDraft', options),
  },
  codes: {
    list: (search = '') => invoke('codes:list', search),
    find: (codeValue) => invoke('codes:find', codeValue),
    save: (payload) => invoke('codes:save', payload),
    delete: (id) => invoke('codes:delete', id),
  },
  ledger: {
    dashboard: (options = {}) => invoke('ledger:dashboard', options),
    checkout: (payload) => invoke('ledger:checkout', payload),
    return: (payload) => invoke('ledger:return', payload),
    reconcile: (payload) => invoke('ledger:reconcile', payload),
    closeLine: (payload) => invoke('ledger:closeLine', payload),
    unlinkedReturn: (payload) => invoke('ledger:unlinkedReturn', payload),
    reversal: (payload) => invoke('ledger:reversal', payload),
    outstanding: (search = '') => invoke('ledger:outstanding', search),
    events: (options = {}) => invoke('ledger:events', options),
    quarantine: (search = '') => invoke('ledger:quarantine', search),
  },
  member: {
    current: () => invoke('member:current'),
    openDialog: () => invoke('member:openDialog'),
    closeDialog: () => invoke('member:closeDialog'),
    readCard: (raw) => invoke('member:readCard', raw),
    signIn: (name) => invoke('member:signIn', name),
    signOut: () => invoke('member:signOut'),
    recipient: (name) => invoke('member:recipient', name),
    isIdBarcode: (raw) => invoke('member:isIdBarcode', raw),
    touch: () => invoke('member:touch'),
    log: (search = '') => invoke('member:log', search),
  },
  scanner: {
    status: () => invoke('scan:status'),
    configure: (options) => invoke('scan:configure', options),
  },
  csv: {
    export: (type, options = {}) => invoke('csv:export', type, options),
  },
  onScanReceived: (cb) => {
    const listener = (_e, scan) => cb(scan);
    ipcRenderer.on('scan:received', listener);
    return () => ipcRenderer.removeListener('scan:received', listener);
  },
  onMemberCard: (cb) => ipcRenderer.on('member:card', (_e, person) => cb(person)),
  onReaderStatus: (cb) => ipcRenderer.on('member:reader', (_e, message) => cb(message)),
  onMemberChanged: (cb) => ipcRenderer.on('member:changed', (_e, member) => cb(member)),
  onMenuScanner: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('menu:scanner', listener);
    return () => ipcRenderer.removeListener('menu:scanner', listener);
  },
  onMenuNavigate: (cb) => {
    const listener = (_e, tab) => cb(tab);
    ipcRenderer.on('menu:navigate', listener);
    return () => ipcRenderer.removeListener('menu:navigate', listener);
  },
  onMenuExport: (cb) => {
    const listener = (_e, type) => cb(type);
    ipcRenderer.on('menu:export', listener);
    return () => ipcRenderer.removeListener('menu:export', listener);
  },
  onMenuBackup: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('menu:backup', listener);
    return () => ipcRenderer.removeListener('menu:backup', listener);
  },
  onMenuAbout: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('menu:about', listener);
    return () => ipcRenderer.removeListener('menu:about', listener);
  },
  onMenuStorage: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('menu:storage', listener);
    return () => ipcRenderer.removeListener('menu:storage', listener);
  },
});
