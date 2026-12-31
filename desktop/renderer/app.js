/* MedInventory Windows Desktop Renderer */
(() => {
  const api = window.medInventory;

  const state = {
    tab: 'dash',
    periodDays: 30,
    appInfo: null,
    member: null, // signed-in member; the main process holds the authoritative copy
    idCameraId: '',
    // Navigation context
    preselectedCheckoutId: null,
    // Screen local states
    invSubTab: 'onhand', // 'onhand' | 'quarantine' | 'localcodes'
    invSearch: '',
    coSearch: '',
    coSelectedMed: null,
    coWillReturn: localStorage.getItem('medinv_checkout_mode') === 'return', // default: dispensed, will not return
    retMode: 'return', // 'return' | 'account' | 'unlinked'
    retSearch: '',
    retSelectedItem: null,
    retDisposition: 'usable', // 'usable' | 'quarantined' | 'consumption' | 'waste'
    retCondition: 'intact',
    recType: 'consumption',
    unlMedId: '',
    unlCondition: 'unknown',
    outSearch: '',
    outOverdueOnly: false,
    histTypeFilter: '',
    histSearch: '',
    // Scanner state
    scanMode: 'lookup', // 'lookup' | 'form'
    scanDrug: null,
    scanForm: null,
    webcamActive: false,
    webcamControls: null,
    webcamDeviceId: '',
    feedbackDraft: { kind: 'idea', area: 'General', details: '' }, // kept while other tabs are open
    // Phone scanner
    lastPhoneScan: null,
    applyScanToScreen: null, // set by screens that can take a scan without a full re-render
  };

  // ---------------- Utilities ----------------
  function esc(val) {
    return String(val == null ? '' : val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Same as src/time.js: records are stored in UTC and shown in East Africa Time (UTC+3)
  const EAT_MS = 3 * 3600000;
  function toLocalTime(utc) {
    const ms = Date.parse(`${String(utc || '').replace(' ', 'T')}Z`);
    return Number.isNaN(ms) ? utc : `${new Date(ms + EAT_MS).toISOString().slice(0, 19).replace('T', ' ')} EAT`;
  }

  function todayIso() {
    return new Date(Date.now() + EAT_MS).toISOString().slice(0, 10);
  }

  function tomorrowIso() {
    return new Date(Date.now() + EAT_MS + 86400000).toISOString().slice(0, 10);
  }

  function expiryStatus(d) {
    if (!d) return { label: 'No expiry', cls: 'badge-mute', expired: false };
    const parsed = new Date(`${d}T00:00:00`);
    const days = Math.floor((parsed - new Date()) / 86400000);
    if (Number.isNaN(days)) return { label: d, cls: 'badge-mute', expired: false };
    if (days < 0) return { label: `Expired ${d}`, cls: 'badge-danger', expired: true };
    if (days <= 90) return { label: `Expires ${d} (${days}d)`, cls: 'badge-warn', expired: false };
    return { label: `Expires ${d}`, cls: 'badge-ok', expired: false };
  }

  function eventBadge(type) {
    switch (type) {
      case 'checkout': return { cls: 'badge-primary', label: 'CHECK OUT', color: 'var(--primary)' };
      case 'return_usable': return { cls: 'badge-ok', label: 'RETURN USABLE', color: 'var(--ok)' };
      case 'return_quarantine': return { cls: 'badge-warn', label: 'QUARANTINE', color: 'var(--warn)' };
      case 'unlinked_return': return { cls: 'badge-warn', label: 'UNLINKED RETURN', color: 'var(--warn)' };
      case 'consumption': return { cls: 'badge-info', label: 'CONSUMED', color: 'var(--info)' };
      case 'waste_loss': return { cls: 'badge-danger', label: 'WASTE / LOSS', color: 'var(--danger)' };
      case 'correction_reversal': return { cls: 'badge-mute', label: 'REVERSAL', color: '#475569' };
      default: return { cls: 'badge-mute', label: String(type || '').toUpperCase(), color: 'var(--mute)' };
    }
  }

  // ---------------- Offline QR Code & Code 128B Barcode SVG Generators ----------------
  const CODE128_PATTERNS = [
    '212222','222122','222221','121223','121322','131222','122213','122312','132212','221213',
    '221312','231212','112232','122132','122231','113222','123122','123221','223211','221132',
    '221231','213212','223112','312131','311222','321122','321221','312212','322112','322211',
    '212123','212321','232121','111323','131123','131321','112313','132113','132311','211313',
    '231113','231311','112133','112331','132131','113123','113321','133121','313121','211331',
    '231131','213113','213311','213131','311123','311321','331121','312113','312311','332111',
    '314111','221411','431111','111224','111422','121124','121421','141122','141221','112214',
    '112412','122114','122411','142112','142211','241211','221114','413111','241112','134111',
    '111242','121142','121241','114212','124112','124211','411212','421112','421211','212141',
    '214121','412121','111143','111341','131141','114113','114311','411113','411311','113141',
    '114131','311141','411131','211412','211214','211232','2331112',
  ];

  function buildCode128Svg(text) {
    const clean = String(text || '').replace(/[^\x20-\x7E]/g, '');
    if (!clean) return '<div class="item-sub">Enter ASCII characters for Code 128 barcode</div>';
    const codes = [104]; // Start Code B
    let checksum = 104;
    for (let i = 0; i < clean.length; i++) {
      const code = clean.charCodeAt(i) - 32;
      codes.push(code);
      checksum += code * (i + 1);
    }
    codes.push(checksum % 103);
    codes.push(106); // Stop pattern

    const quiet = 10;
    const barW = 2;
    const barH = 74;
    let x = quiet;
    const rects = [];
    for (const c of codes) {
      const pat = CODE128_PATTERNS[c];
      for (let i = 0; i < pat.length; i++) {
        const w = Number(pat[i]) * barW;
        if (i % 2 === 0) {
          rects.push(`<rect x="${x}" y="8" width="${w}" height="${barH}" fill="#111827"/>`);
        }
        x += w;
      }
    }
    const totalW = x + quiet;
    const totalH = barH + 34;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} ${totalH}" width="${Math.min(420, totalW)}" height="${totalH}" role="img" aria-label="Code 128 barcode ${esc(clean)}">` +
      `<rect width="${totalW}" height="${totalH}" fill="#ffffff"/>` +
      rects.join('') +
      `<text x="${totalW / 2}" y="${barH + 26}" text-anchor="middle" font-family="Consolas, monospace" font-size="13" font-weight="700" fill="#111827">${esc(clean)}</text>` +
      `</svg>`;
  }

  function buildQrSvg(text, size = 210) {
    const clean = String(text || '').trim();
    if (!clean) return '<div class="item-sub">Enter value to preview QR code</div>';
    if (window.ZXingBrowser && window.ZXingBrowser.BrowserQRCodeSvgWriter) {
      try {
        const writer = new window.ZXingBrowser.BrowserQRCodeSvgWriter();
        const svgEl = writer.write(clean, size, size);
        svgEl.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        svgEl.style.background = '#ffffff';
        return svgEl.outerHTML;
      } catch (err) {
        return `<div class="item-sub text-danger">QR render error: ${esc(err.message)}</div>`;
      }
    }
    return '<div class="item-sub">QR generator unavailable</div>';
  }

  function renderCodeGraphicSvg(codeValue, codeType = 'qr') {
    if (codeType === 'barcode') return buildCode128Svg(codeValue);
    return buildQrSvg(codeValue, 210);
  }

  function generateLocalCodeToken(prefix = 'JMAS') {
    const ts = Date.now().toString(36).toUpperCase().slice(-5);
    const rnd = Math.random().toString(36).toUpperCase().slice(2, 6);
    return `${prefix}-${ts}-${rnd}`;
  }

  function openCodePreviewModal(record) {
    const codeType = record.code_type || 'qr';
    const svgHtml = renderCodeGraphicSvg(record.code_value, codeType);
    const typeLabel = codeType === 'barcode' ? 'Code 128 Barcode' : (codeType === 'datamatrix' ? 'QR / Matrix Label' : 'QR Code');
    openModal({
      title: `Local ${typeLabel} Label`,
      bodyHtml: `
        <div id="printable-label-area" class="code-preview-box">
          <div class="code-preview-title">${esc(record.label || record.brand_name || record.code_value)}</div>
          ${record.strength || record.lot_number ? `<div class="code-preview-meta">${esc([record.strength, record.lot_number ? `Lot ${record.lot_number}` : '', record.expiry_date ? `Exp ${record.expiry_date}` : ''].filter(Boolean).join(' · '))}</div>` : ''}
          <div style="margin:6px 0">${svgHtml}</div>
          <div class="mono" style="font-weight:700; word-break:break-all">${esc(record.code_value)}</div>
          ${record.location ? `<div class="code-preview-meta">Location: ${esc(record.location)}</div>` : ''}
        </div>
        <p class="item-sub" style="margin:10px 0 0; text-align:center">
          Scan this ${codeType === 'barcode' ? 'barcode' : 'QR code'} with MedInventory's camera or Toughpad scanner anytime — works 100% offline.
        </p>
      `,
      buttons: [
        {
          label: 'Save SVG',
          cls: 'btn-outline',
          onClick: () => {
            const blob = new Blob([svgHtml], { type: 'image/svg+xml;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            const safeName = String(record.code_value || 'local-code').replace(/[^A-Za-z0-9_-]+/g, '_');
            a.href = url;
            a.download = `${safeName}-${codeType}.svg`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            showToast(`Downloaded ${safeName}-${codeType}.svg`, 'ok');
            return false;
          },
        },
        {
          label: '🖨️ Print Label',
          cls: 'btn-primary',
          onClick: () => {
            window.print();
            return false;
          },
        },
        { label: 'Close', cls: 'btn-ghost' },
      ],
    });
  }

  async function openLocalCodeEditorModal(initial = {}, onSaved = null) {
    const meds = await api.meds.list('');
    const isEdit = Boolean(initial.id);
    const curType = initial.code_type || 'qr';
    const curVal = initial.code_value || '';
    const curMedId = initial.medication_id ? String(initial.medication_id) : '';

    openModal({
      title: isEdit ? 'Edit Local QR / Barcode' : 'Register Local QR Code / Barcode',
      bodyHtml: `
        <div class="field">
          <label class="label" for="lc-value">QR Code or Barcode Value *</label>
          <div class="qty-row">
            <input type="text" class="input mono" id="lc-value" value="${esc(curVal)}" placeholder="Scan or enter e.g. JMAS-KIT-001" />
            <button type="button" class="btn btn-outline btn-sm" id="lc-autogen-btn">Generate ID</button>
          </div>
        </div>
        <div class="field-row">
          <div class="field">
            <label class="label" for="lc-type">Code Format</label>
            <select class="select" id="lc-type">
              <option value="qr" ${curType === 'qr' ? 'selected' : ''}>QR Code (QRC)</option>
              <option value="barcode" ${curType === 'barcode' ? 'selected' : ''}>Barcode (Code 128 / 1D)</option>
              <option value="datamatrix" ${curType === 'datamatrix' ? 'selected' : ''}>DataMatrix / 2D</option>
            </select>
          </div>
          <div class="field">
            <label class="label" for="lc-label">Display Label *</label>
            <input type="text" class="input" id="lc-label" value="${esc(initial.label || initial.brand_name || '')}" placeholder="e.g. Trauma Kit #1 — Amoxicillin" />
          </div>
        </div>
        <div class="field">
          <label class="label" for="lc-med-link">Link to Existing Stock Medication (Optional)</label>
          <select class="select" id="lc-med-link">
            <option value="">— Standalone local code (not linked to a specific lot) —</option>
            ${meds.map((m) => `<option value="${m.id}" ${String(m.id) === curMedId ? 'selected' : ''}>${esc(m.brand_name || m.generic_name || m.ndc)} ${m.strength ? `(${esc(m.strength)})` : ''} · Lot ${esc(m.lot_number || 'N/A')} [${m.quantity} ${esc(m.stock_unit)}]</option>`).join('')}
          </select>
        </div>
        <div class="field-row">
          <div class="field">
            <label class="label" for="lc-brand">Brand / Drug Name</label>
            <input type="text" class="input" id="lc-brand" value="${esc(initial.brand_name || '')}" placeholder="e.g. Amoxicillin" />
          </div>
          <div class="field">
            <label class="label" for="lc-strength">Strength</label>
            <input type="text" class="input" id="lc-strength" value="${esc(initial.strength || '')}" placeholder="e.g. 500 mg" />
          </div>
        </div>
        <div class="field-row-3">
          <div class="field">
            <label class="label" for="lc-unit">Stock Unit</label>
            <input type="text" class="input" id="lc-unit" value="${esc(initial.stock_unit || 'tablets')}" />
          </div>
          <div class="field">
            <label class="label" for="lc-lot">Lot Number</label>
            <input type="text" class="input" id="lc-lot" value="${esc(initial.lot_number || '')}" />
          </div>
          <div class="field">
            <label class="label" for="lc-loc">Location</label>
            <input type="text" class="input" id="lc-loc" value="${esc(initial.location || '')}" />
          </div>
        </div>
        <div class="field">
          <label class="label" for="lc-notes">Notes (No PHI / PII)</label>
          <input type="text" class="input" id="lc-notes" value="${esc(initial.notes || '')}" placeholder="Kit ID, repackaging details, or storage note..." />
        </div>
        <div class="code-preview-box" id="lc-live-preview" style="padding:12px"></div>
      `,
      onMount: (bodyEl) => {
        const valEl = bodyEl.querySelector('#lc-value');
        const typeEl = bodyEl.querySelector('#lc-type');
        const medEl = bodyEl.querySelector('#lc-med-link');
        const previewEl = bodyEl.querySelector('#lc-live-preview');

        const refreshPreview = () => {
          const v = valEl.value.trim();
          const t = typeEl.value;
          previewEl.innerHTML = v
            ? renderCodeGraphicSvg(v, t)
            : '<div class="item-sub">Enter or generate a value above to preview scannable QR / Barcode</div>';
        };

        valEl.addEventListener('input', refreshPreview);
        typeEl.addEventListener('change', refreshPreview);

        bodyEl.querySelector('#lc-autogen-btn').addEventListener('click', () => {
          valEl.value = generateLocalCodeToken('JMAS');
          refreshPreview();
        });

        medEl.addEventListener('change', () => {
          const m = meds.find((x) => String(x.id) === medEl.value);
          if (m) {
            if (!bodyEl.querySelector('#lc-label').value.trim()) {
              bodyEl.querySelector('#lc-label').value = `${m.brand_name || m.generic_name || m.ndc}${m.lot_number ? ` (${m.lot_number})` : ''}`;
            }
            bodyEl.querySelector('#lc-brand').value = m.brand_name || m.generic_name || '';
            bodyEl.querySelector('#lc-strength').value = m.strength || '';
            bodyEl.querySelector('#lc-unit').value = m.stock_unit || 'tablets';
            bodyEl.querySelector('#lc-lot').value = m.lot_number || '';
            bodyEl.querySelector('#lc-loc').value = m.location || '';
          }
        });

        refreshPreview();
      },
      buttons: [
        ...(isEdit ? [{
          label: 'Delete',
          id: 'modal-delete-local-code',
          cls: 'btn-danger',
          onClick: async () => {
            try {
              await api.codes.delete(initial.id);
              showToast('Local code removed from registry.', 'ok');
              if (onSaved) await onSaved();
            } catch (err) {
              showToast(`Delete failed: ${err.message}`, 'error');
              return false;
            }
          },
        }] : []),
        { label: 'Cancel', cls: 'btn-ghost' },
        {
          label: isEdit ? 'Save Local Code' : 'Store Local Code',
          id: 'modal-save-local-code',
          cls: 'btn-primary',
          onClick: async (bodyEl) => {
            const codeValue = bodyEl.querySelector('#lc-value').value.trim();
            if (!codeValue) {
              showToast('Please enter or generate a QR code or barcode value.', 'warn');
              return false;
            }
            const linkedId = bodyEl.querySelector('#lc-med-link').value;
            const linkedMed = meds.find((x) => String(x.id) === linkedId);
            try {
              await api.codes.save({
                id: initial.id || undefined,
                code_value: codeValue,
                code_type: bodyEl.querySelector('#lc-type').value,
                label: bodyEl.querySelector('#lc-label').value.trim() || bodyEl.querySelector('#lc-brand').value.trim() || codeValue,
                medication_id: linkedId ? Number(linkedId) : null,
                brand_name: bodyEl.querySelector('#lc-brand').value.trim(),
                generic_name: linkedMed ? linkedMed.generic_name : (initial.generic_name || ''),
                ndc: linkedMed ? linkedMed.ndc : (initial.ndc || ''),
                strength: bodyEl.querySelector('#lc-strength').value.trim(),
                dosage_form: linkedMed ? linkedMed.dosage_form : (initial.dosage_form || ''),
                route: linkedMed ? linkedMed.route : (initial.route || ''),
                labeler: linkedMed ? linkedMed.labeler : (initial.labeler || ''),
                stock_unit: bodyEl.querySelector('#lc-unit').value.trim() || 'tablets',
                lot_number: bodyEl.querySelector('#lc-lot').value.trim(),
                expiry_date: linkedMed ? linkedMed.expiry_date : (initial.expiry_date || ''),
                location: bodyEl.querySelector('#lc-loc').value.trim(),
                notes: bodyEl.querySelector('#lc-notes').value.trim(),
              });
              showToast(`Stored local code "${codeValue}" offline.`, 'ok');
              if (onSaved) await onSaved();
            } catch (err) {
              showToast(`Could not store local code: ${err.message}`, 'error');
              return false;
            }
          },
        },
      ],
    });
  }

  // ---------------- Toasts ----------------
  function showToast(message, type = 'info', action = null) {
    const container = document.getElementById('toast-container');
    while (container.children.length >= 2) {
      container.removeChild(container.firstChild);
    }
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.innerHTML = `<span>${esc(message)}</span>`;
    if (action && action.label && action.onClick) {
      const btn = document.createElement('button');
      btn.className = 'toast-action';
      btn.textContent = action.label;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        action.onClick();
        toast.remove();
      });
      toast.appendChild(btn);
    }
    const dismiss = document.createElement('button');
    dismiss.className = 'toast-dismiss';
    dismiss.setAttribute('aria-label', 'Dismiss');
    dismiss.textContent = '×';
    dismiss.addEventListener('click', () => toast.remove());
    toast.appendChild(dismiss);
    container.appendChild(toast);
    setTimeout(() => {
      if (toast.parentNode) toast.remove();
    }, 4500);
  }

  function updateDbHeaderChip() {
    const dbPath = (state.appInfo && state.appInfo.dbFilePath) || 'Local SQLite';
    const shortName = dbPath.split(/[\\/]/).slice(-2).join('\\');
    const labelEl = document.getElementById('db-path-label');
    const btnEl = document.getElementById('btn-db-location');
    if (labelEl) labelEl.textContent = shortName || 'medinventory.db';
    if (btnEl) btnEl.title = `Local SQLite DB: ${dbPath}\nClick to open or change storage folder`;
  }

  async function applyStorageSwitch(actionFn) {
    try {
      const res = await actionFn();
      if (!res || res.canceled) return false;
      state.appInfo = await api.app.info();
      updateDbHeaderChip();
      await renderActiveScreen();
      await refreshBadges();
      if (res.unchanged) {
        showToast('Storage location is already set to that folder.', 'info');
      } else if (res.openedExisting) {
        showToast(`Switched to existing database in ${res.dbFilePath}`, 'ok');
      } else {
        showToast(`Copied database & switched to ${res.dbFilePath}`, 'ok');
      }
      return true;
    } catch (err) {
      showToast(`Storage change failed: ${err.message}`, 'error');
      return false;
    }
  }

  async function openStorageSettingsModal() {
    try {
      state.appInfo = await api.app.info();
      updateDbHeaderChip();
    } catch {}
    const info = state.appInfo || {};
    const dbPath = info.dbFilePath || 'Local SQLite';
    const defDir = info.defaultDataDir || '%LOCALAPPDATA%\\MedInventory';
    const isDefault = Boolean(info.isDefaultPath);
    const isCliOverride = Boolean(info.isCliOverride);

    openModal({
      title: 'Local SQLite Storage Location',
      dismissible: true,
      bodyHtml: `
        <div class="banner">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:4px">
            <strong>Active Local Database</strong>
            <span class="badge ${isDefault ? 'badge-ok' : 'badge-info'}">${isCliOverride ? 'CLI Override' : (isDefault ? 'Local AppData Default' : 'Custom Local Folder')}</span>
          </div>
          <div class="mono" style="word-break:break-all">${esc(dbPath)}</div>
        </div>
        <p class="item-sub" style="margin:0 0 12px">
          Defaults strictly to this device's local Windows storage (<span class="mono">${esc(defDir)}</span>) so inventory never roams across network profiles.
          When changing folders, your current database is copied automatically unless the destination already contains a <span class="mono">medinventory.db</span> file.
        </p>
        <div class="btn-row">
          <button class="btn btn-outline" id="storage-open-folder" type="button">📂 Open Folder</button>
          <button class="btn btn-primary" id="storage-change-folder" type="button" ${isCliOverride ? 'disabled' : ''}>Change Folder…</button>
          ${!isDefault && !isCliOverride ? `<button class="btn btn-outline" id="storage-reset-default" type="button">Reset to Local Default</button>` : ''}
        </div>
      `,
      onMount: (bodyEl) => {
        bodyEl.querySelector('#storage-open-folder').addEventListener('click', () => api.app.openDataFolder());
        const changeBtn = bodyEl.querySelector('#storage-change-folder');
        changeBtn.addEventListener('click', async () => {
          changeBtn.disabled = true;
          const switched = await applyStorageSwitch(() => api.app.changeDbFolder({}));
          changeBtn.disabled = false;
          if (switched) closeModal();
        });
        const resetBtn = bodyEl.querySelector('#storage-reset-default');
        if (resetBtn) {
          resetBtn.addEventListener('click', async () => {
            resetBtn.disabled = true;
            const switched = await applyStorageSwitch(() => api.app.resetDbFolder());
            resetBtn.disabled = false;
            if (switched) closeModal();
          });
        }
      },
      buttons: [
        { label: 'Backup DB', cls: 'btn-outline', onClick: async () => { await runBackupDb(); return false; } },
        { label: 'Close', id: 'modal-close-storage', cls: 'btn-primary' },
      ],
    });
  }

  // ---------------- About Developer Modal ----------------
  function openAboutDeveloperModal() {
    const dbPath = (state.appInfo && state.appInfo.dbFilePath) || 'Local SQLite';
    const version = (state.appInfo && state.appInfo.version) || '1.0.0';
    openModal({
      title: 'About Developer',
      dismissible: true,
      bodyHtml: `
        <div class="about-hero">
          <img src="../assets/icon.png" alt="JMAS MedInv" class="about-logo" />
          <div>
            <div class="item-title" style="font-size:18px">MedInventory (JMAS MedInv)</div>
            <div class="item-sub">Clinical Drug Inventory &amp; Chain of Custody · v${esc(version)}</div>
            <div class="about-dev-badge">Developed by Guru + C³</div>
          </div>
        </div>

        <div class="banner banner-warn" style="margin-bottom:12px">
          <strong>⚠️ DISCLAIMER — NO HIPAA / PHI OR PII:</strong>
          Do not enter or store patient names, medical record numbers, Protected Health Information (PHI), or Personally Identifiable Information (PII) in MedInventory.
          The one exception is staff: ID sign-in stores the member's name, rank and last 4 of the ID number for chain of custody.
        </div>

        <p style="margin:0 0 8px; font-size:13px">
          MedInventory is a standalone on-device medication inventory and chain-of-custody tracker. It is <strong>not</strong> HIPAA-compliant software.
        </p>
        <ul style="margin:0 0 12px; padding-left:20px; display:flex; flex-direction:column; gap:5px; font-size:12.5px; color:var(--mute)">
          <li>Use generic unit, team, or location labels only (e.g., <em>"Army Medic"</em>, <em>"Bed 4 Trauma"</em>, <em>"Cabinet A"</em>).</li>
          <li>openFDA lookup data is informational only and is not a substitute for clinical or pharmacy verification.</li>
          <li>Offline FDA NDC Directory bundled${state.appInfo && state.appInfo.offlineFda ? ` (data as of ${esc(state.appInfo.offlineFda.lastUpdated)}, ${Number(state.appInfo.offlineFda.productCount || 0).toLocaleString()} products)` : ''} — used automatically when there is no internet connection.</li>
          <li>Local SQLite database: <span class="mono" style="word-break:break-all">${esc(dbPath)}</span></li>
        </ul>
      `,
      buttons: [
        {
          label: 'Change Storage Folder…',
          id: 'modal-about-storage',
          cls: 'btn-outline',
          onClick: () => {
            setTimeout(() => openStorageSettingsModal(), 0);
          },
        },
        {
          label: 'Close',
          id: 'modal-close-about',
          cls: 'btn-primary',
        },
      ],
    });
  }

  // ---------------- Phone Scanner (Android companion) ----------------
  async function refreshScannerDot() {
    try {
      const st = await api.scanner.status();
      document.getElementById('scanner-dot').classList.toggle('off', !st.running);
      return st;
    } catch {
      return null;
    }
  }

  async function openScannerModal() {
    const st = await refreshScannerDot();
    if (!st) return showToast('Scanner status is unavailable.', 'error');
    const urls = st.addresses.map((a) => `http://${a.address}:${st.port}`);
    const last = state.lastPhoneScan;
    openModal({
      title: 'Phone Barcode Scanner',
      bodyHtml: `
        ${st.error ? `<div class="banner banner-danger" id="scanner-error">${esc(st.error)}</div>` : ''}
        ${st.running && urls.length ? `
          <p style="margin:0 0 10px">On the phone, open <strong>MedInventory Scanner</strong>, go to Settings, and enter this address or scan the code.</p>
          <div class="scanner-connect">
            <div class="scanner-qr">${buildQrSvg(urls[0], 150)}</div>
            <div>
              <div class="mono scanner-url" id="scanner-url">${esc(urls[0])}</div>
              ${urls.length > 1 ? `<div class="item-sub">If that does not connect, try ${urls.slice(1).map((u) => `<span class="mono">${esc(u)}</span>`).join(' or ')}</div>` : ''}
              <div class="item-sub" style="margin-top:8px">Both devices must be on the same Wi-Fi or hotspot.</div>
            </div>
          </div>
        ` : st.running ? `
          <div class="banner banner-warn">This tablet is not on a network. Connect it to Wi-Fi or turn on a hotspot, then reopen this panel.</div>
        ` : `<div class="banner">Phone scanning is off.</div>`}
        <div class="item-sub" id="scanner-last" style="margin:12px 0">
          ${last ? `Last scan: <strong class="mono">${esc(last.ndc || last.code)}</strong> at ${esc(last.at)}` : 'No scans received since the app opened.'}
        </div>
        <div class="field">
          <label class="label" for="scanner-port">Port</label>
          <input type="number" class="input" id="scanner-port" min="1024" max="65535" step="1" value="${st.port}" />
        </div>
      `,
      buttons: [
        {
          label: st.running ? 'Turn Off' : 'Turn On',
          id: 'scanner-toggle',
          cls: 'btn-outline',
          onClick: (body) => saveScanner({ enabled: !st.running, port: Number(body.querySelector('#scanner-port').value) }),
        },
        {
          label: 'Save Port',
          id: 'scanner-save',
          cls: 'btn-outline',
          onClick: (body) => saveScanner({ port: Number(body.querySelector('#scanner-port').value) }),
        },
        { label: 'Close', id: 'scanner-close', cls: 'btn-primary' },
      ],
    });
  }

  async function saveScanner(options) {
    try {
      await api.scanner.configure(options);
      await openScannerModal();
    } catch (err) {
      showToast(err.message, 'error');
    }
    return false;
  }

  // Text that filters the lists down to the scanned product
  function scanSearchTerm(scan) {
    const [first] = scan.matches;
    if (!first) return scan.ndc;
    return first.ndc && scan.matches.every((m) => m.ndc === first.ndc) ? first.ndc : first.name;
  }

  async function handlePhoneScan(scan) {
    const label = scan.ndc || scan.code;
    state.lastPhoneScan = { ...scan, at: new Date().toLocaleTimeString() };

    if (currentModalClose || !document.getElementById('modal-backdrop').classList.contains('hidden')) {
      return showToast(`Scan ${label} received. Close this window, then scan again.`, 'warn');
    }
    if (state.tab === 'scan') {
      if (state.scanMode !== 'lookup') return showToast(`Scan ${label} ignored. Save or cancel this entry first.`, 'warn');
      return state.applyScanToScreen(scan);
    }
    if (scan.status === 'unrecognized') return showToast('The scanned code is not an NDC or a saved local code.', 'warn');

    const found = scan.status === 'matched';
    const term = scanSearchTerm(scan);
    if (state.tab === 'inv') {
      if (state.invSubTab !== 'count') state.invSubTab = 'onhand';
      state.invSearch = term;
      await renderActiveScreen();
      const line = found && document.querySelector(`[data-count-med="${Number(scan.matches[0].id)}"] [data-counted]`);
      (line || document.getElementById('inv-search')).focus();
    } else if (state.tab === 'outstanding') {
      state.outSearch = term;
      await renderActiveScreen();
    } else if (state.tab === 'return' && state.retMode !== 'unlinked') {
      state.retSearch = term;
      state.retSelectedItem = null;
      state.preselectedCheckoutId = null;
      await renderActiveScreen();
    } else if (found) {
      if (state.tab !== 'checkout') await navigate('checkout');
      return state.applyScanToScreen(scan);
    } else if (state.tab === 'checkout') {
      return state.applyScanToScreen(scan);
    } else {
      await navigate('scan', { scanMode: 'lookup' });
      return state.applyScanToScreen(scan);
    }
    showToast(found ? `Scanned ${scan.matches[0].name}.` : `NDC ${label} is not in stock.`, found ? 'ok' : 'warn');
  }

  // ---------------- Undo ----------------
  // Appends reversal events, so the ledger keeps both the entry and its correction.
  async function undoEvents(eventIds) {
    try {
      for (const id of eventIds) {
        await api.ledger.reversal({ target_event_id: id, reason: 'Undone by operator' });
      }
      showToast('Undone. The reversal is recorded in the ledger.', 'info');
    } catch (err) {
      showToast(`Undo failed: ${err.message}`, 'error');
    }
    await renderActiveScreen();
    await refreshBadges();
  }

  // ---------------- Modal ----------------
  let currentModalClose = null;
  let modalCleanup = null; // runs when the modal closes or another replaces it

  function runModalCleanup() {
    const cleanup = modalCleanup;
    modalCleanup = null;
    if (cleanup) cleanup();
  }

  function openModal({ title, bodyHtml, buttons = [], onMount, onClose = null, dismissible = true, wide = false }) {
    runModalCleanup();
    modalCleanup = onClose;
    const backdrop = document.getElementById('modal-backdrop');
    const titleEl = document.getElementById('modal-title');
    const bodyEl = document.getElementById('modal-body');
    const footerEl = document.getElementById('modal-footer');
    const closeX = document.getElementById('modal-close-x');

    document.getElementById('modal-dialog').classList.toggle('wide', wide);
    titleEl.textContent = title;
    bodyEl.innerHTML = bodyHtml;
    footerEl.innerHTML = '';
    closeX.classList.toggle('hidden', !dismissible);

    for (const b of buttons) {
      const btn = document.createElement('button');
      btn.className = `btn ${b.cls || 'btn-outline'}`;
      if (b.id) btn.id = b.id;
      btn.textContent = b.label;
      btn.addEventListener('click', async () => {
        if (b.onClick) {
          btn.disabled = true;
          try {
            const shouldClose = await b.onClick(bodyEl, btn);
            if (shouldClose !== false) closeModal();
          } finally {
            btn.disabled = false;
          }
        } else {
          closeModal();
        }
      });
      footerEl.appendChild(btn);
    }

    backdrop.classList.remove('hidden');
    if (onMount) onMount(bodyEl);
    currentModalClose = dismissible ? closeModal : null;
  }

  function closeModal() {
    document.getElementById('modal-backdrop').classList.add('hidden');
    currentModalClose = null;
    runModalCleanup();
  }

  document.getElementById('modal-close-x').addEventListener('click', () => {
    if (currentModalClose) currentModalClose();
  });
  document.getElementById('modal-backdrop').addEventListener('click', (e) => {
    if (e.target.id === 'modal-backdrop' && currentModalClose) currentModalClose();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && currentModalClose) closeModal();
  });

  // ---------------- ID Sign-In ----------------
  function setMember(member) {
    state.member = member;
    const btn = document.getElementById('btn-member');
    btn.textContent = member ? `${member.rank} ${member.name}`.trim() : 'Sign In';
    btn.title = member ? `Signed in as ${member.label}` : 'Scan your ID to sign in';
    btn.classList.toggle('signed-out', !member);
  }

  const READ_HOW = {
    chip: 'Read from the chip by the card reader.',
    camera: 'Read from the ID barcode by this camera.',
    phone: 'Read from the ID barcode by the phone.',
    phone_nfc: 'CAC tapped on the phone.',
    phone_nfc_typed: 'CAC tapped on the phone. The name linked to it was not checked against the card, so check it now.',
    phone_text: 'Read from the printed name by the phone. Check the spelling.',
  };
  let onPhoneCard = null; // set while an ID dialog is open
  let onReaderStatus = null;

  function openIdDialog({ title, confirmLabel, onConfirm }) {
    let closed = false;
    let controls = null;
    let cameraRun = 0;
    let card = null;
    const el = (id) => document.getElementById(id);

    function stopCamera() {
      cameraRun += 1;
      if (controls) controls.stop();
      controls = null;
    }

    function showCard(person) {
      if (closed) return;
      el('id-tap').textContent = person.tap_note || '';
      el('id-tap').classList.toggle('hidden', !person.tap_note);
      if (!person.name) return; // a tapped CAC that is not linked yet
      stopCamera();
      card = person;
      el('id-name').value = person.name;
      el('id-camera').classList.add('hidden');
      el('id-again').classList.remove('hidden');
      el('id-status').textContent = [READ_HOW[person.method], person.rank && `Rank ${person.rank}.`, person.id_last4 && `ID ending ${person.id_last4}.`].filter(Boolean).join(' ');
      el('id-confirm').focus();
    }

    async function startCamera() {
      stopCamera();
      const run = cameraRun;
      const stale = () => closed || run !== cameraRun;
      el('id-camera').classList.remove('hidden');
      el('id-again').classList.add('hidden');
      el('id-status').textContent = 'Starting camera…';
      try {
        controls = window.BarcodeCamera.start({
          video: el('id-video'),
          deviceId: state.idCameraId,
          formats: ['PDF417'],
          onStatus: (message) => { if (!stale()) el('id-status').textContent = message; },
          onRead: async (text) => {
            try {
              const person = await api.member.readCard(text);
              if (!stale()) showCard(person);
              return true;
            } catch (err) {
              if (!stale()) el('id-status').textContent = err.message;
              return false;
            }
          },
        });
        const camera = await controls.started;
        if (stale() || !camera || camera.cameras.length < 2) return;
        el('id-camera-select').innerHTML = camera.cameras.map((d, i) =>
          `<option value="${esc(d.deviceId)}" ${d.deviceId === camera.deviceId ? 'selected' : ''}>${esc(d.label || `Camera ${i + 1}`)}</option>`).join('');
        el('id-camera-select').classList.remove('hidden');
      } catch (err) {
        if (stale()) return;
        state.idCameraId = '';
        el('id-camera').classList.add('hidden');
        el('id-again').classList.remove('hidden');
        el('id-status').textContent = `${err.message} You can also use the phone scanner, or type the name.`;
      }
    }

    openModal({
      title,
      bodyHtml: `
        <div class="id-reader hidden" id="id-reader" role="status"></div>
        <div class="id-reader hidden" id="id-tap" role="status"></div>
        <div id="id-camera">
          <div class="webcam-box"><video id="id-video" muted playsinline></video><div class="webcam-reticle"></div></div>
          <select class="select hidden" id="id-camera-select" aria-label="Camera" style="margin-top:8px"></select>
        </div>
        <div class="id-status">
          <span id="id-status" role="status"></span>
          <button type="button" class="btn btn-outline btn-sm hidden" id="id-again">Scan Again</button>
        </div>
        <div class="field">
          <label class="label" for="id-name">Name</label>
          <input type="text" class="input" id="id-name" placeholder="LAST, FIRST" maxlength="80" autocomplete="off" />
        </div>
        <div class="item-sub">
          The easiest way to read a CAC is a card reader. For the camera, the barcode is on the front of a CAC and the back of other IDs. To use the phone, turn on <strong>ID Card</strong> in MedInventory Scanner, then hold a CAC against its back or scan the barcode.
          No picture is saved. The app keeps the name, rank and last 4 of the ID number.
        </div>
      `,
      onMount: () => {
        onPhoneCard = showCard;
        onReaderStatus = (message) => {
          el('id-reader').textContent = message;
          el('id-reader').classList.toggle('hidden', !message);
        };
        api.member.openDialog();
        el('id-again').addEventListener('click', () => { el('id-name').value = ''; startCamera(); });
        el('id-camera-select').addEventListener('change', (e) => { state.idCameraId = e.target.value; startCamera(); });
        el('id-name').addEventListener('input', (e) => {
          if (card && e.target.value.trim().toUpperCase() !== card.name) el('id-status').textContent = 'Name edited. It will be recorded as typed, not scanned.';
        });
        el('id-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') el('id-confirm').click(); });
        startCamera();
      },
      onClose: () => {
        closed = true;
        onPhoneCard = null;
        onReaderStatus = null;
        stopCamera();
        api.member.closeDialog();
      },
      buttons: [
        { label: 'Cancel', id: 'id-cancel', cls: 'btn-ghost' },
        {
          label: confirmLabel,
          id: 'id-confirm',
          cls: 'btn-primary',
          onClick: async () => {
            try {
              await onConfirm(el('id-name').value);
            } catch (err) {
              showToast(err.message, 'warn');
              return false;
            }
          },
        },
      ],
    });
  }

  const openSignIn = () => openIdDialog({
    title: 'Sign In with ID',
    confirmLabel: 'Sign In',
    onConfirm: async (name) => {
      setMember(await api.member.signIn(name));
      showToast(`Signed in as ${state.member.name}.`, 'ok');
    },
  });

  function openMemberMenu() {
    if (!state.member) return openSignIn();
    openModal({
      title: 'Signed In',
      bodyHtml: `
        <div class="item-title">${esc(state.member.label)}</div>
        <p class="item-sub">Check-outs, returns and edits are recorded under this name. You are signed out after 15 minutes without activity.</p>
      `,
      buttons: [
        { label: 'Close', cls: 'btn-ghost' },
        { label: 'Switch Member', id: 'member-switch', cls: 'btn-outline', onClick: () => { openSignIn(); return false; } },
        { label: 'Sign Out', id: 'member-sign-out', cls: 'btn-primary', onClick: async () => { await api.member.signOut(); } },
      ],
    });
  }

  // ---------------- Webcam Cleanup ----------------
  function stopWebcam() {
    state.webcamActive = false;
    if (state.webcamControls) state.webcamControls.stop();
    state.webcamControls = null;
  }

  // ---------------- Sidebar Badges & Global Actions ----------------
  async function refreshBadges() {
    try {
      const [meds, outList] = await Promise.all([
        api.meds.list(''),
        api.ledger.outstanding(''),
      ]);
      const stockBadge = document.getElementById('badge-stock');
      stockBadge.textContent = String(meds.length);
      stockBadge.classList.toggle('hidden', meds.length === 0);

      const outBadge = document.getElementById('badge-outstanding');
      const hasOverdue = outList.some((o) => o.is_overdue);
      outBadge.textContent = String(outList.length);
      outBadge.classList.toggle('hidden', outList.length === 0);
      outBadge.classList.toggle('danger', hasOverdue);
    } catch {
      // non-fatal
    }
  }

  async function runCsvExport(type, filters = {}) {
    try {
      const res = await api.csv.export(type, { filters });
      if (res.canceled) return;
      showToast(`Exported ${res.rowCount} rows to ${res.filename}`, 'ok', {
        label: 'Show in Folder',
        onClick: () => api.app.showInFolder(res.path),
      });
    } catch (err) {
      showToast(`Export note: ${err.message}`, 'warn');
    }
  }

  // Saves a report, then walks through sending it from Gmail in the browser
  async function runEmailReport(type, filters = {}) {
    let report;
    try {
      report = await api.email.prepare(type, filters);
    } catch (err) {
      showToast(err.message, 'warn');
      return;
    }
    openModal({
      title: type === 'feedback' ? 'Email the Wish List to the Developer' : 'Email This Report',
      bodyHtml: `
        <p style="margin-top:0">Saved as <strong id="email-file">${esc(report.filename)}</strong> in Documents, MedInventory Reports.</p>
        <ol class="email-steps">
          <li>
            <label class="label" for="email-to">Send to</label>
            <input type="text" class="input" id="email-to" value="${esc(report.savedTo)}" placeholder="name@example.com" maxlength="500" autocomplete="off" spellcheck="false" />
            <div class="item-sub">Separate several addresses with commas, or leave blank to add them in Gmail.</div>
            <label class="email-remember"><input type="checkbox" id="email-remember" checked /> Remember for next time on this computer</label>
          </li>
          <li><button class="btn btn-primary btn-sm" id="email-open">Open Gmail Draft</button><div class="item-sub">Opens in your browser. Sign in to Gmail if it asks.</div></li>
          <li><button class="btn btn-outline btn-sm" id="email-show">Show File</button><div class="item-sub">Drag the highlighted file onto the draft, or use the paperclip in Gmail.</div></li>
          <li>Check the address and that the file is attached, then press Send in Gmail.</li>
        </ol>
        <div class="import-warning" style="margin-bottom:0">${type === 'feedback' ? 'The list' : 'The report'} can include staff names. Send it only to people allowed to have it.</div>
      `,
      buttons: [{ label: 'Done', cls: 'btn-ghost', id: 'email-done' }],
      onMount: (bodyEl) => {
        const run = (id, fn) => bodyEl.querySelector(id).addEventListener('click', () => fn().catch((err) => showToast(err.message, 'error')));
        run('#email-open', () => api.email.openDraft({ to: bodyEl.querySelector('#email-to').value, remember: bodyEl.querySelector('#email-remember').checked }));
        run('#email-show', () => api.app.showInFolder(report.path));
      },
    });
  }

  // Preview a file of already-scanned medications, then add the ticked lines to stock
  async function runStockImport(onDone) {
    let list;
    try {
      list = await api.stockImport.open();
    } catch (err) {
      showToast(err.message, 'warn');
      return;
    }
    if (list.canceled) return;

    const inStock = list.lines.filter((l) => l.inStock);
    const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
    const stockNote = ({ inStock: s }) => {
      if (!s) return '';
      const held = `${s.quantity} ${s.stock_unit}`;
      return `<div class="import-note">${s.exact
        ? `Already in stock: ${esc(held)}. Tick to add to it.`
        : `May already be in stock: ${esc(held)}, lot ${esc(s.lot_number || 'N/A')}. Tick to add as a separate entry.`}</div>`;
    };

    openModal({
      title: `Import from ${list.filename}`,
      wide: true,
      bodyHtml: `
        <p class="import-summary" id="import-summary">${plural(list.rowCount, 'row')} read: ${plural(list.lines.length, 'medication')} found${inStock.length ? `, ${inStock.length} possibly in stock already` : ''}${list.problems.length ? `, ${plural(list.problems.length, 'row')} left out` : ''}${list.repeated ? `, ${plural(list.repeated, 'repeat scan')} of the same package ignored` : ''}. Nothing is saved until you import.</p>
        ${!list.hasQuantity && list.lines.length ? '<div class="import-warning" id="import-count-warning"><strong>This file has no quantities.</strong> Each scan counts as 1. Correct the quantity where a package holds more than one unit.</div>' : ''}
        ${list.lines.length ? `
          <table class="data-table import-table">
            <thead><tr><th><input type="checkbox" id="import-all" aria-label="Tick all" /></th><th>Medication</th><th>Lot &amp; Expiry</th><th>Add</th></tr></thead>
            <tbody>
              ${list.lines.map((l) => {
                const st = expiryStatus(l.med.expiry_date);
                const name = l.med.brand_name || l.med.generic_name || l.med.ndc;
                return `
                  <tr data-import-line="${l.index}">
                    <td><input type="checkbox" data-pick aria-label="Import ${esc(name)}" ${l.inStock ? '' : 'checked'} /></td>
                    <td><strong>${esc(name)}</strong>
                      <div class="item-sub">${esc([l.med.strength, l.med.ndc && `NDC ${l.med.ndc}`].filter(Boolean).join(' · '))}</div>
                      ${stockNote(l)}
                      ${l.notes.map((n) => `<div class="import-note">${esc(n)}</div>`).join('')}
                    </td>
                    <td>Lot: ${esc(l.med.lot_number || 'N/A')}<div><span class="badge ${st.cls}">${esc(st.label)}</span></div>${l.med.location ? `<div class="item-sub">${esc(l.med.location)}</div>` : ''}</td>
                    <td><div class="import-qty"><input type="number" min="1" step="1" class="input" data-qty aria-label="Quantity of ${esc(name)}" value="${l.quantity}" />
                      <input type="text" class="input" data-unit aria-label="Unit of ${esc(name)}" value="${esc(l.med.stock_unit)}" ${l.inStock && l.inStock.exact ? 'disabled' : ''} /></div></td>
                  </tr>`;
              }).join('')}
            </tbody>
          </table>` : ''}
        ${list.problems.length ? `
          <details class="import-problems" id="import-problems" ${list.lines.length ? '' : 'open'}>
            <summary>${plural(list.problems.length, 'row')} left out</summary>
            <ul>${list.problems.map((p) => `<li><strong>Row ${p.row}</strong>${p.item ? ` (${esc(p.item)})` : ''}: ${esc(p.message)}</li>`).join('')}</ul>
          </details>` : ''}
      `,
      buttons: [
        { label: list.lines.length ? 'Cancel' : 'Close', cls: 'btn-ghost', id: 'import-cancel' },
        ...(list.lines.length ? [{
          label: 'Import',
          id: 'import-confirm',
          cls: 'btn-primary',
          onClick: async (bodyEl) => {
            const picks = [...bodyEl.querySelectorAll('[data-import-line]')]
              .filter((tr) => tr.querySelector('[data-pick]').checked)
              .map((tr) => ({
                index: Number(tr.dataset.importLine),
                quantity: tr.querySelector('[data-qty]').value.trim(),
                stock_unit: tr.querySelector('[data-unit]').value.trim(),
              }));
            try {
              const res = await api.stockImport.apply({ id: list.id, picks });
              showToast([res.added && `${plural(res.added, 'medication')} added`, res.increased && `${plural(res.increased, 'quantity', 'quantities')} increased`].filter(Boolean).join(', ') + '.', 'ok');
            } catch (err) {
              showToast(err.message, 'error');
              return false;
            }
            await onDone();
            await refreshBadges();
          },
        }] : []),
      ],
      onMount: (bodyEl) => {
        const boxes = [...bodyEl.querySelectorAll('[data-pick]')];
        const all = bodyEl.querySelector('#import-all');
        if (!all) return;
        const update = () => {
          const n = boxes.filter((b) => b.checked).length;
          all.checked = n === boxes.length;
          all.indeterminate = n > 0 && n < boxes.length;
          const btn = document.getElementById('import-confirm');
          btn.textContent = n ? `Import ${plural(n, 'Medication')}` : 'Import';
        };
        all.addEventListener('change', () => { boxes.forEach((b) => { b.checked = all.checked; }); update(); });
        boxes.forEach((b) => b.addEventListener('change', update));
        update();
      },
    });
  }

  async function runBackupDb() {
    try {
      const res = await api.app.backupDb({});
      if (res.canceled) return;
      showToast(`Database backup saved (${Math.round(res.bytes / 1024)} KB)`, 'ok', {
        label: 'Show in Folder',
        onClick: () => api.app.showInFolder(res.path),
      });
    } catch (err) {
      showToast(`Backup failed: ${err.message}`, 'error');
    }
  }

  // ---------------- Navigation ----------------
  async function navigate(tab, opts = {}) {
    if (state.tab === 'scan' && tab !== 'scan') {
      stopWebcam();
    }
    state.tab = tab;
    state.applyScanToScreen = null;
    if (opts.preselectedCheckoutId !== undefined) {
      state.preselectedCheckoutId = opts.preselectedCheckoutId;
      state.retSearch = opts.preselectedCheckoutId || '';
      state.retMode = 'return';
    }
    if (opts.scanMode) {
      state.scanMode = opts.scanMode;
    }

    document.querySelectorAll('.nav-item').forEach((el) => {
      el.classList.toggle('active', el.dataset.tab === tab);
    });

    await renderActiveScreen();
    await refreshBadges();
  }

  async function renderActiveScreen() {
    const main = document.getElementById('main-content');
    main.scrollTop = 0;

    switch (state.tab) {
      case 'dash': return renderDashboard(main);
      case 'checkout': return renderCheckout(main);
      case 'return': return renderReturn(main);
      case 'outstanding': return renderOutstanding(main);
      case 'inv': return renderInventory(main);
      case 'history': return renderHistory(main);
      case 'scan': return renderScan(main);
      case 'feedback': return renderFeedback(main);
      default: return renderDashboard(main);
    }
  }

  // =========================================================================
  // 1. HUB / DASHBOARD SCREEN
  // =========================================================================
  async function renderDashboard(main) {
    const startDate = new Date(Date.now() - state.periodDays * 86400000).toISOString().slice(0, 10);
    const dash = await api.ledger.dashboard({ startDate });

    const qByMed = {};
    (dash.quarantineByMed || []).forEach((r) => {
      qByMed[r.medication_id] = (qByMed[r.medication_id] || 0) + Number(r.quarantine_qty || 0);
    });

    const medRows = (dash.availableByMed || []).map((m) => {
      const outQty = Number((dash.outstandingByMed && dash.outstandingByMed[m.id]) || 0);
      const qQty = Number(qByMed[m.id] || 0);
      return `
        <tr>
          <td data-label="Medication"><strong>${esc(m.brand_name || m.generic_name || `Med #${m.id}`)}</strong></td>
          <td data-label="Location">${esc(m.location || '—')}</td>
          <td data-label="Available" class="text-ok"><strong>${esc(m.available_qty)}</strong> ${esc(m.stock_unit)}</td>
          <td data-label="Outstanding" class="${outQty > 0 ? 'text-warn' : 'text-mute'}"><strong>${outQty}</strong></td>
          <td data-label="Quarantined" class="${qQty > 0 ? 'text-danger' : 'text-mute'}"><strong>${qQty}</strong></td>
        </tr>
      `;
    }).join('');

    main.innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">Inventory Hub</h1>
          <p class="page-subtitle">Live authoritative stock balances &amp; clinical chain-of-custody overview</p>
        </div>
        <div class="btn-row">
          <button class="btn btn-primary" id="dash-go-checkout">+ Check Out</button>
          <button class="btn btn-ok" id="dash-go-return">↩ Return / Account</button>
          <button class="btn btn-dark" id="dash-go-outstanding">📋 Outstanding</button>
          <button class="btn btn-outline" id="dash-go-scan">📷 Scan / Add Drug</button>
        </div>
      </div>

      <div class="section-title">Current Authoritative Stock Balances</div>
      <div class="grid-4">
        <div class="metric-card ok">
          <div class="metric-label">Available Stock</div>
          <div class="metric-value text-ok" id="metric-available">${dash.current.available}</div>
          <div class="metric-sub">Physically on-hand &amp; ready for use</div>
        </div>
        <div class="metric-card warn">
          <div class="metric-label">Outstanding</div>
          <div class="metric-value text-warn" id="metric-outstanding">${dash.current.outstanding}</div>
          <div class="metric-sub">Checked out, not yet returned/accounted</div>
        </div>
        <div class="metric-card danger">
          <div class="metric-label">Quarantined</div>
          <div class="metric-value text-danger" id="metric-quarantined">${dash.current.quarantined}</div>
          <div class="metric-sub">Under review / non-dispensable</div>
        </div>
        <div class="metric-card ${dash.current.overdue_checkouts > 0 ? 'danger' : 'mute'}">
          <div class="metric-label">Overdue Check-outs</div>
          <div class="metric-value ${dash.current.overdue_checkouts > 0 ? 'text-danger' : 'text-mute'}" id="metric-overdue">${dash.current.overdue_checkouts}</div>
          <div class="metric-sub">Past expected return date</div>
        </div>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="section-title" style="margin-top:0">
            <span>Movement Activity (Past ${state.periodDays} Days)</span>
            <div class="pill-group">
              ${[7, 30, 90].map((d) => `<button class="pill ${state.periodDays === d ? 'active' : ''}" data-period="${d}">${d}d</button>`).join('')}
            </div>
          </div>
          <div class="activity-list">
            <div class="activity-row">
              <span>Total Checked Out</span>
              <span class="activity-val text-primary" id="period-checked-out">${dash.period.checked_out}</span>
            </div>
            <div class="activity-row">
              <span>Usable Returned (Restocked)</span>
              <span class="activity-val text-ok" id="period-usable-returned">+${dash.period.usable_returned}</span>
            </div>
            <div class="activity-row">
              <span>Quarantined Returns</span>
              <span class="activity-val text-warn" id="period-quarantined-returned">${dash.period.quarantined_returned}</span>
            </div>
            <div class="activity-row">
              <span>Confirmed Consumed</span>
              <span class="activity-val text-info" id="period-consumed">${dash.period.consumed}</span>
            </div>
            <div class="activity-row">
              <span>Wasted / Damaged / Lost</span>
              <span class="activity-val text-danger" id="period-wasted">${dash.period.wasted_lost}</span>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="section-title" style="margin-top:0">Audit Reports &amp; CSV Exports</div>
          <p class="item-sub" style="margin-bottom:14px">
            Exports UTF-8 spreadsheets with BOM, CRLF line endings, and spreadsheet formula-injection protection.
          </p>
          <div style="display:flex; flex-direction:column; gap:10px">
            <button class="btn btn-outline" id="export-balances-btn">📄 Export Stock Balances (CSV)</button>
            <button class="btn btn-outline" id="export-outstanding-btn">📋 Export Outstanding Check-outs (CSV)</button>
            <button class="btn btn-outline" id="export-history-btn">📜 Export Movement Ledger (CSV)</button>
          </div>
        </div>
      </div>

      <div class="section-title">Stock Distribution by Medication</div>
      <div class="card" style="padding:0; overflow:hidden">
        ${medRows ? `
          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Medication</th>
                  <th>Storage Location</th>
                  <th>Available</th>
                  <th>Outstanding</th>
                  <th>Quarantined</th>
                </tr>
              </thead>
              <tbody>${medRows}</tbody>
            </table>
          </div>
        ` : `<div class="empty-state" style="border:none">No medications in stock yet. Click <strong>Scan / Add Drug</strong> to register your first item.</div>`}
      </div>
    `;

    main.querySelector('#dash-go-checkout').addEventListener('click', () => navigate('checkout'));
    main.querySelector('#dash-go-return').addEventListener('click', () => navigate('return'));
    main.querySelector('#dash-go-outstanding').addEventListener('click', () => navigate('outstanding'));
    main.querySelector('#dash-go-scan').addEventListener('click', () => navigate('scan'));

    main.querySelectorAll('[data-period]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.periodDays = Number(btn.dataset.period);
        renderDashboard(main);
      });
    });

    main.querySelector('#export-balances-btn').addEventListener('click', () => runCsvExport('balances'));
    main.querySelector('#export-outstanding-btn').addEventListener('click', () => runCsvExport('outstanding'));
    main.querySelector('#export-history-btn').addEventListener('click', () => runCsvExport('history'));
  }

  // =========================================================================
  // 2. CHECK OUT SCREEN
  // =========================================================================
  async function renderCheckout(main) {
    main.innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">Medication Check-Out</h1>
          <p class="page-subtitle">Atomically deduct usable stock and establish clinical chain of custody</p>
        </div>
        <button class="btn btn-ghost" id="co-cancel-btn">Back to Hub</button>
      </div>

      <div class="grid-split">
        <div class="card">
          <div class="section-title" style="margin-top:0">1. Select Medication &amp; Lot</div>
          <div class="field">
            <input type="text" class="input" id="co-search" placeholder="Search by name, NDC, lot, location, or barcode..." value="${esc(state.coSearch)}" />
          </div>
          <div class="select-list" id="co-med-list"></div>
        </div>

        <div class="card">
          <div id="co-selected-banner" class="banner hidden"></div>

          <div class="section-title" style="margin-top:0">2. Check-Out Quantity</div>
          <div class="field">
            <div class="qty-row">
              <input type="number" min="1" step="1" class="input input-lg" id="co-qty" placeholder="0" />
              <span class="unit-tag" id="co-unit-tag">Unit</span>
            </div>
            <div class="item-sub" id="co-balance-preview" style="margin-top:6px"></div>
          </div>

          <div class="section-title">3. Will It Come Back?</div>
          <div class="field choice-grid" role="radiogroup" aria-label="Will this medication come back?">
            <button type="button" class="choice" role="radio" id="co-mode-dispense">
              <strong>Consumed / Dispensed</strong><span>Will not return. Closed now.</span>
            </button>
            <button type="button" class="choice" role="radio" id="co-mode-return">
              <strong>Will Return</strong><span>Tracked as outstanding.</span>
            </button>
          </div>

          <div class="section-title">4. Team &amp; Destination</div>
          <div class="field">
            <label class="label" for="co-person">Receiving Team *</label>
            <select class="select" id="co-person">
              <option value="">Select team…</option>
              ${((state.appInfo && state.appInfo.receivingTeams) || []).map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <span class="label">Received By (Optional)</span>
            <div class="id-status" style="margin:0">
              <span id="co-receiver"></span>
              <button type="button" class="btn btn-ghost btn-sm hidden" id="co-receiver-clear">Clear</button>
              <button type="button" class="btn btn-outline btn-sm" id="co-receiver-scan">Scan ID</button>
            </div>
          </div>
          <div class="field-row">
            <div class="field">
              <label class="label" for="co-dest">Destination or Purpose</label>
              <input type="text" class="input" id="co-dest" placeholder="e.g. Bed 4 Trauma, Clinic" />
            </div>
            <div class="field" id="co-exp-field">
              <label class="label" for="co-exp-date">Expected Return Date (Optional)</label>
              <input type="date" class="input" id="co-exp-date" value="" />
            </div>
          </div>
          <div class="field">
            <label class="label" for="co-notes">Notes (No patient PHI / PII)</label>
            <textarea class="textarea" id="co-notes" placeholder="Unit/shift details only — do not enter patient names, PHI, or PII..."></textarea>
          </div>

          <button class="btn btn-primary btn-lg" id="co-submit-btn">Check Out</button>
        </div>
      </div>
    `;

    const listEl = main.querySelector('#co-med-list');
    const searchEl = main.querySelector('#co-search');
    const bannerEl = main.querySelector('#co-selected-banner');
    const qtyEl = main.querySelector('#co-qty');
    const unitTagEl = main.querySelector('#co-unit-tag');
    const previewEl = main.querySelector('#co-balance-preview');
    const submitBtn = main.querySelector('#co-submit-btn');
    const operationId = `op_co_${crypto.randomUUID()}`; // one per form, so a double tap cannot check out twice

    let receiver = null;

    function setReceiver(person) {
      receiver = person;
      main.querySelector('#co-receiver').textContent = person ? person.label : 'Person taking the medication';
      main.querySelector('#co-receiver-clear').classList.toggle('hidden', !person);
    }

    function updateModeUi() {
      for (const [id, on] of [['#co-mode-dispense', !state.coWillReturn], ['#co-mode-return', state.coWillReturn]]) {
        const btn = main.querySelector(id);
        btn.classList.toggle('selected', on);
        btn.setAttribute('aria-checked', String(on));
      }
      main.querySelector('#co-exp-field').classList.toggle('hidden', !state.coWillReturn);
      submitBtn.textContent = state.coWillReturn ? 'Check Out (Will Return)' : 'Check Out as Dispensed';
    }

    function setMode(willReturn) {
      state.coWillReturn = willReturn;
      localStorage.setItem('medinv_checkout_mode', willReturn ? 'return' : 'dispense');
      updateModeUi();
    }

    function updateSelectedUi() {
      const m = state.coSelectedMed;
      if (!m) {
        bannerEl.classList.add('hidden');
        unitTagEl.textContent = 'Unit';
        previewEl.textContent = '';
        return;
      }
      bannerEl.classList.remove('hidden');
      bannerEl.innerHTML = `
        <strong>Selected:</strong> ${esc(m.brand_name || m.generic_name || m.ndc)}
        ${m.strength ? `(${esc(m.strength)})` : ''}<br/>
        <strong>Lot:</strong> ${esc(m.lot_number || 'N/A')} ·
        <strong>Available:</strong> <span class="text-ok"><strong>${m.quantity} ${esc(m.stock_unit)}</strong></span>
        ${expiryStatus(m.expiry_date).expired ? `<div class="text-danger"><strong>This lot expired ${esc(m.expiry_date)}.</strong></div>` : ''}
      `;
      unitTagEl.textContent = m.stock_unit || 'tablets';
      const qVal = parseInt(qtyEl.value, 10);
      if (qVal > 0) {
        if (qVal > m.quantity) {
          previewEl.innerHTML = `<span class="text-danger"><strong>Overdraw prevented:</strong> requested ${qVal} exceeds available ${m.quantity} ${esc(m.stock_unit)}.</span>`;
        } else {
          previewEl.innerHTML = `Available stock will decrease from <strong>${m.quantity}</strong> to <strong>${m.quantity - qVal} ${esc(m.stock_unit)}</strong>.`;
        }
      } else {
        previewEl.textContent = `Maximum available: ${m.quantity} ${m.stock_unit}`;
      }
    }

    async function loadList() {
      const meds = await api.meds.list(state.coSearch);
      if (state.coSelectedMed) {
        const refreshed = meds.find((x) => x.id === state.coSelectedMed.id);
        state.coSelectedMed = refreshed || state.coSelectedMed;
      }
      if (!meds.length) {
        listEl.innerHTML = `<div class="empty-state">No medications found. Add medication in <strong>Scan / Add Drug</strong> first.</div>`;
        updateSelectedUi();
        return;
      }
      listEl.innerHTML = meds.map((m) => {
        const isSel = state.coSelectedMed && state.coSelectedMed.id === m.id;
        const st = expiryStatus(m.expiry_date);
        const outOfStock = Number(m.quantity) <= 0;
        return `
          <div class="select-card ${isSel ? 'selected' : ''} ${outOfStock ? 'disabled' : ''}" data-med-id="${m.id}">
            <div>
              <div class="item-title">${esc(m.brand_name || m.generic_name || m.ndc)}</div>
              <div class="item-sub">${esc(m.strength || '')} · Lot: ${esc(m.lot_number || 'N/A')} · NDC: <span class="mono">${esc(m.ndc)}</span></div>
              <div class="item-sub">Loc: ${esc(m.location || 'General')} · <span class="badge ${st.cls}">${esc(st.label)}</span></div>
            </div>
            <div class="qty-box">
              <div class="qty-num ${outOfStock ? 'text-danger' : 'text-ok'}">${m.quantity}</div>
              <div class="qty-unit">${esc(m.stock_unit || 'tablets')}</div>
            </div>
          </div>
        `;
      }).join('');

      listEl.querySelectorAll('[data-med-id]').forEach((card) => {
        card.addEventListener('click', () => {
          const id = Number(card.dataset.medId);
          state.coSelectedMed = meds.find((x) => x.id === id) || null;
          listEl.querySelectorAll('.select-card').forEach((c) => c.classList.remove('selected'));
          card.classList.add('selected');
          updateSelectedUi();
        });
      });

      updateSelectedUi();
    }

    searchEl.addEventListener('input', () => {
      state.coSearch = searchEl.value;
      loadList();
    });
    qtyEl.addEventListener('input', updateSelectedUi);
    main.querySelector('#co-cancel-btn').addEventListener('click', () => navigate('dash'));

    setReceiver(null);
    main.querySelector('#co-receiver-clear').addEventListener('click', () => setReceiver(null));
    main.querySelector('#co-receiver-scan').addEventListener('click', () => openIdDialog({
      title: "Scan Receiver's ID",
      confirmLabel: 'Use This Name',
      onConfirm: async (name) => setReceiver(await api.member.recipient(name)),
    }));

    main.querySelector('#co-mode-dispense').addEventListener('click', () => setMode(false));
    main.querySelector('#co-mode-return').addEventListener('click', () => setMode(true));

    submitBtn.addEventListener('click', async () => {
      const m = state.coSelectedMed;
      if (!m) return showToast('Please select a medication to check out.', 'warn');
      const qty = parseInt(qtyEl.value, 10);
      if (!qty || qty <= 0 || String(qty) !== String(qtyEl.value).trim()) {
        return showToast('Please enter a valid positive whole number quantity.', 'warn');
      }
      if (qty > m.quantity) {
        return showToast(`Overdraw prevented: only ${m.quantity} ${m.stock_unit} available.`, 'error');
      }
      const team = main.querySelector('#co-person').value;
      if (!team) return showToast('Please select the receiving team.', 'warn');
      const willReturn = state.coWillReturn;
      if (!state.member) return openSignIn();

      submitBtn.disabled = true;
      try {
        const res = await api.ledger.checkout({
          items: [{
            medication_id: m.id,
            quantity: qty,
            lot_number: m.lot_number,
            source_location: m.location,
          }],
          person_or_team: team,
          destination: main.querySelector('#co-dest').value.trim(),
          expected_return_date: willReturn ? main.querySelector('#co-exp-date').value.trim() : '',
          notes: main.querySelector('#co-notes').value.trim(),
          received_by: receiver ? receiver.label : '',
          will_return: willReturn,
          operation_id: operationId,
        });
        if (res.duplicate) return;
        state.coSelectedMed = null;
        state.coSearch = '';
        const what = `${qty} ${m.stock_unit} of ${m.brand_name || m.generic_name || m.ndc}`;
        showToast(
          willReturn ? `${what} checked out to ${team}.` : `${what} dispensed to ${team} and closed.`,
          'ok',
          { label: 'Undo', onClick: () => undoEvents(res.event_ids) }
        );
        await navigate(willReturn ? 'outstanding' : 'checkout');
      } catch (err) {
        showToast(`Check-Out failed: ${err.message}`, 'error');
      } finally {
        submitBtn.disabled = false;
      }
    });

    // Fill the form from a phone scan, keeping the team and destination already entered
    state.applyScanToScreen = async (scan) => {
      state.coSearch = scanSearchTerm(scan);
      searchEl.value = state.coSearch;
      const previousId = state.coSelectedMed && state.coSelectedMed.id;
      const inStock = scan.matches.filter((m) => m.quantity > 0);
      state.coSelectedMed = inStock.length === 1
        ? (await api.meds.list('')).find((m) => m.id === inStock[0].id) || null
        : null;
      if (!state.coSelectedMed || state.coSelectedMed.id !== previousId) qtyEl.value = '';
      await loadList();

      if (state.coSelectedMed) {
        const card = listEl.querySelector('.select-card.selected');
        if (card) card.scrollIntoView({ block: 'nearest' });
        qtyEl.focus();
      } else if (inStock.length > 1) {
        showToast(`${inStock.length} lots of ${inStock[0].name} in stock. Select the lot in hand.`, 'warn');
      } else if (scan.matches.length) {
        showToast(`${scan.matches[0].name} is out of stock.`, 'warn');
      } else {
        showToast(`NDC ${scan.ndc} is not in inventory. Use Scan / Add Drug to add it.`, 'warn');
      }
    };

    updateModeUi();
    await loadList();
  }

  // =========================================================================
  // 3. RETURN & RECONCILIATION SCREEN (+ UNLINKED RETURN)
  // =========================================================================
  async function renderReturn(main) {
    main.innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">Return &amp; Reconciliation</h1>
          <p class="page-subtitle">Restock usable returns, quarantine compromised items, or account for consumed/wasted medication</p>
        </div>
        <button class="btn btn-ghost" id="ret-back-btn">Back to Hub</button>
      </div>

      <div class="segment-bar">
        <button class="segment-btn ${state.retMode === 'return' ? 'active' : ''}" data-ret-mode="return" id="tab-mode-return">↩ Physical Return</button>
        <button class="segment-btn ${state.retMode === 'account' ? 'active' : ''}" data-ret-mode="account" id="tab-mode-account">⚖️ Account for Non-Returned</button>
        <button class="segment-btn ${state.retMode === 'unlinked' ? 'active' : ''}" data-ret-mode="unlinked" id="tab-mode-unlinked">📦 Unlinked Return (Quarantine)</button>
      </div>

      <div id="ret-body"></div>
    `;

    main.querySelector('#ret-back-btn').addEventListener('click', () => {
      state.preselectedCheckoutId = null;
      navigate('dash');
    });

    main.querySelectorAll('[data-ret-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.retMode = btn.dataset.retMode;
        renderReturn(main);
      });
    });

    const body = main.querySelector('#ret-body');
    if (state.retMode === 'unlinked') {
      await renderUnlinkedReturnPane(body);
    } else {
      await renderLinkedReturnPane(body);
    }
  }

  // Close a line as consumed or waste/loss, with an Undo. Resolves to true when it was recorded.
  async function closeLine(item, type, { quantity = null, reason = '' } = {}) {
    try {
      const res = await api.ledger.closeLine({
        checkout_id: item.checkout_id,
        checkout_line_id: item.line_id,
        type,
        quantity,
        reason,
      });
      if (res.already_closed) {
        showToast('This check-out is already closed.', 'info');
      } else {
        showToast(
          `${res.quantity} ${item.stock_unit} of ${item.brand_name || item.generic_name || item.ndc} recorded as ${type === 'waste' ? 'waste / loss' : 'consumed'}.`,
          'ok',
          { label: 'Undo', onClick: () => undoEvents([res.event_id]) }
        );
      }
      return true;
    } catch (err) {
      showToast(`Could not close this check-out: ${err.message}`, 'error');
      return false;
    }
  }

  async function renderLinkedReturnPane(container) {
    container.innerHTML = `
      <div class="grid-split">
        <div class="card">
          <div class="section-title" style="margin-top:0">1. Locate Outstanding Check-Out</div>
          <div class="field">
            <input type="text" class="input" id="ret-search" placeholder="Filter by Check-Out ID, medication, barcode, lot, or team..." value="${esc(state.retSearch)}" />
          </div>
          <div class="select-list" id="ret-out-list"></div>
        </div>

        <div class="card" id="ret-form-card">
          <div class="empty-state" style="border:none">Select an outstanding check-out on the left to process a return or reconciliation.</div>
        </div>
      </div>
    `;

    const searchEl = container.querySelector('#ret-search');
    const listEl = container.querySelector('#ret-out-list');
    const formCard = container.querySelector('#ret-form-card');

    function renderForm() {
      const item = state.retSelectedItem;
      if (!item) {
        formCard.innerHTML = `<div class="empty-state" style="border:none">Select an outstanding check-out on the left to process a return or reconciliation.</div>`;
        return;
      }

      const expInfo = expiryStatus(item.expiry_date);
      const willAutoQuarantine =
        state.retMode === 'return' &&
        state.retDisposition === 'usable' &&
        (expInfo.expired || ['opened', 'damaged', 'compromised'].includes(state.retCondition));

      const willNotReturn = ['consumption', 'waste'].includes(state.retDisposition);
      const closeLabel = state.retDisposition === 'waste' ? 'Waste / Loss' : 'Consumed / Dispensed';

      formCard.innerHTML = `
        <div class="banner">
          <strong>${esc(item.brand_name || item.generic_name || item.ndc)}</strong>
          ${item.strength ? `(${esc(item.strength)})` : ''} · Lot ${esc(item.lot_number || 'N/A')}<br/>
          <span class="mono">${esc(item.checkout_id)}</span> · Team: <strong>${esc(item.person_or_team)}</strong> ·
          Remaining: <strong class="text-warn">${item.outstanding} ${esc(item.stock_unit)}</strong>
        </div>

        <div class="section-title" style="margin-top:0">2. Quantity to Process</div>
        <div class="field">
          <div class="qty-row">
            <input type="number" min="1" max="${item.outstanding}" step="1" class="input input-lg" id="ret-qty" value="${item.outstanding}" />
            <span class="unit-tag">${esc(item.stock_unit)}</span>
            <button class="btn btn-outline" id="ret-fill-all">All (${item.outstanding})</button>
          </div>
        </div>

        ${state.retMode === 'return' ? `
          <div class="section-title">3. Disposition</div>
          <div class="field">
            <div class="choice-grid">
              ${[
                ['consumption', 'disp-consumed', 'Consumed / Dispensed', 'Gone, will not return'],
                ['waste', 'disp-waste', 'Waste / Loss', 'Gone, will not return'],
                ['usable', 'disp-usable', 'Usable (Restock)', 'Back to stock'],
                ['quarantined', 'disp-quarantined', 'Quarantine (Review)', 'Held, not usable'],
              ].map(([value, id, label, hint]) => `
                <button type="button" class="choice ${state.retDisposition === value ? 'selected' : ''}" data-disp="${value}" id="${id}" aria-pressed="${state.retDisposition === value}">
                  <strong>${label}</strong><span>${hint}</span>
                </button>
              `).join('')}
            </div>
          </div>

          ${willNotReturn ? `
          <div class="field">
            <label class="label" for="ret-reason">Note (Optional, No PHI / PII)</label>
            <input type="text" class="input" id="ret-reason" />
          </div>
          <button class="btn ${state.retDisposition === 'waste' ? 'btn-danger' : 'btn-primary'} btn-lg" id="ret-close-btn">Record as ${closeLabel}</button>
          ` : `

          <div class="field">
            <label class="label">Container / Package Condition</label>
            <div class="pill-group">
              ${['intact', 'opened', 'damaged', 'compromised'].map((cond) => `
                <button class="pill ${state.retCondition === cond ? 'active' : ''}" data-cond="${cond}" id="cond-${cond}">${cond}</button>
              `).join('')}
            </div>
          </div>

          ${willAutoQuarantine ? `
            <div class="banner banner-warn">
              <strong>Safety Policy Active:</strong> Non-intact or expired medication cannot be restocked as usable and will automatically route to <strong>Quarantine</strong>.
            </div>
          ` : ''}

          <div>
            <div class="field">
              <label class="label" for="ret-loc">Return Location</label>
              <input type="text" class="input" id="ret-loc" placeholder="${esc(item.source_location || 'Pharmacy Shelf')}" value="${esc(item.source_location || '')}" />
            </div>
          </div>
          <div class="field">
            <label class="label" for="ret-reason">Notes / Reason</label>
            <input type="text" class="input" id="ret-reason" placeholder="Observation or return notes..." />
          </div>

          <button class="btn ${state.retDisposition === 'usable' ? 'btn-ok' : 'btn-warn'} btn-lg" id="ret-submit-btn">
            Confirm ${state.retDisposition === 'usable' ? 'Usable Restock' : 'Quarantined Return'}
          </button>
          `}
        ` : `
          <div class="section-title">3. Reconciliation Category</div>
          <div class="field">
            <div class="pill-group">
              ${[
                ['consumption', 'Consumed / Administered'],
                ['waste', 'Wasted'],
                ['damaged', 'Damaged'],
                ['lost', 'Lost'],
                ['other', 'Other'],
              ].map(([t, l]) => `
                <button class="pill ${state.recType === t ? 'active' : ''}" data-rectype="${t}" id="rectype-${t}">${l}</button>
              `).join('')}
            </div>
          </div>


          <div class="field">
            <label class="label" for="rec-reason">
              Explanation / Clinical Reason ${state.recType === 'consumption' ? '(Optional)' : '*'} (No PHI / PII)
            </label>
            <textarea class="textarea" id="rec-reason" placeholder="Reason for waste, damage, loss, or shift summary — do not enter patient names or PHI..."></textarea>
          </div>

          <button class="btn btn-danger btn-lg" id="rec-submit-btn">Commit Non-Returned Record</button>
        `}
      `;

      const qtyInput = formCard.querySelector('#ret-qty');
      formCard.querySelector('#ret-fill-all').addEventListener('click', () => {
        qtyInput.value = String(item.outstanding);
      });

      if (state.retMode === 'return') {
        formCard.querySelectorAll('[data-disp]').forEach((b) => {
          b.addEventListener('click', () => {
            const prevQty = qtyInput.value;
            state.retDisposition = b.dataset.disp;
            renderForm();
            formCard.querySelector('#ret-qty').value = prevQty;
          });
        });
        formCard.querySelectorAll('[data-cond]').forEach((b) => {
          b.addEventListener('click', () => {
            const prevQty = qtyInput.value;
            state.retCondition = b.dataset.cond;
            renderForm();
            formCard.querySelector('#ret-qty').value = prevQty;
          });
        });

        const closeBtn = formCard.querySelector('#ret-close-btn');
        if (closeBtn) {
          closeBtn.addEventListener('click', async () => {
            const qty = Number(qtyInput.value);
            if (!Number.isInteger(qty) || qty <= 0) return showToast('Enter a valid positive whole number.', 'warn');
            if (qty > item.outstanding) return showToast(`Only ${item.outstanding} ${item.stock_unit} outstanding.`, 'error');
            closeBtn.disabled = true;
            const done = await closeLine(item, state.retDisposition, { quantity: qty, reason: formCard.querySelector('#ret-reason').value.trim() });
            if (!done) {
              closeBtn.disabled = false;
              return;
            }
            state.retSelectedItem = null;
            state.preselectedCheckoutId = null;
            state.retDisposition = 'usable';
            await navigate('outstanding');
          });
          return;
        }

        formCard.querySelector('#ret-submit-btn').addEventListener('click', () => {
          const qty = parseInt(qtyInput.value, 10);
          if (!qty || qty <= 0) return showToast('Enter a valid positive whole number.', 'warn');
          if (qty > item.outstanding) return showToast(`Over-return prevented: only ${item.outstanding} ${item.stock_unit} outstanding.`, 'error');
          const loc = formCard.querySelector('#ret-loc').value.trim();
          const reason = formCard.querySelector('#ret-reason').value.trim();

          openModal({
            title: 'Confirm Physical Return',
            bodyHtml: `
              <p>Process return of <strong>${qty} ${esc(item.stock_unit)}</strong> of <strong>${esc(item.brand_name || item.generic_name || item.ndc)}</strong> as <strong>${state.retDisposition.toUpperCase()}</strong> (${esc(state.retCondition)})?</p>
              <div class="banner ${state.retDisposition === 'usable' ? 'banner-ok' : 'banner-warn'}">
                ${state.retDisposition === 'usable'
                  ? `Will restore <strong>+${qty} ${esc(item.stock_unit)}</strong> to usable stock (unless safety policy auto-quarantines).`
                  : `Will hold <strong>${qty} ${esc(item.stock_unit)}</strong> in Quarantine. Usable stock will NOT increase.`}
              </div>
            `,
            buttons: [
              { label: 'Cancel', cls: 'btn-ghost' },
              {
                label: 'Confirm Return',
                id: 'modal-confirm-return',
                cls: state.retDisposition === 'usable' ? 'btn-ok' : 'btn-warn',
                onClick: async () => {
                  try {
                    const res = await api.ledger.return({
                      checkout_id: item.checkout_id,
                      checkout_line_id: item.line_id,
                      quantity: qty,
                      disposition: state.retDisposition,
                      condition: state.retCondition,
                      reason,
                      return_location: loc || item.source_location,
                    });
                    if (res.autoQuarantined) {
                      showToast(`Auto-quarantined: ${res.reason}`, 'warn');
                    } else {
                      showToast('Return processed and ledger updated.', 'ok');
                    }
                    state.retSelectedItem = null;
                    state.preselectedCheckoutId = null;
                    await navigate('outstanding');
                  } catch (err) {
                    showToast(`Return failed: ${err.message}`, 'error');
                    return false;
                  }
                },
              },
            ],
          });
        });
      } else {
        formCard.querySelectorAll('[data-rectype]').forEach((b) => {
          b.addEventListener('click', () => {
            const prevQty = qtyInput.value;
            state.recType = b.dataset.rectype;
            renderForm();
            formCard.querySelector('#ret-qty').value = prevQty;
          });
        });

        formCard.querySelector('#rec-submit-btn').addEventListener('click', () => {
          const qty = parseInt(qtyInput.value, 10);
          if (!qty || qty <= 0) return showToast('Enter a valid positive whole number.', 'warn');
          if (qty > item.outstanding) return showToast(`Over-reconciliation prevented: only ${item.outstanding} ${item.stock_unit} outstanding.`, 'error');
          const reason = formCard.querySelector('#rec-reason').value.trim();
          if (state.recType !== 'consumption' && !reason) {
            return showToast(`An explanation/reason is required when recording ${state.recType}.`, 'warn');
          }

          openModal({
            title: 'Confirm Accountability Record',
            bodyHtml: `
              <p>Record <strong>${qty} ${esc(item.stock_unit)}</strong> of <strong>${esc(item.brand_name || item.generic_name || item.ndc)}</strong> as <strong>${state.recType.toUpperCase()}</strong>?</p>
              <div class="banner banner-danger">
                This medication exits active supply permanently and reduces outstanding quantity from <strong>${item.outstanding}</strong> to <strong>${item.outstanding - qty}</strong>.
              </div>
            `,
            buttons: [
              { label: 'Cancel', cls: 'btn-ghost' },
              {
                label: 'Commit Record',
                id: 'modal-confirm-reconcile',
                cls: 'btn-danger',
                onClick: async () => {
                  try {
                    await api.ledger.reconcile({
                      checkout_id: item.checkout_id,
                      checkout_line_id: item.line_id,
                      quantity: qty,
                      type: state.recType,
                      reason,
                    });
                    showToast('Reconciliation recorded in audit ledger.', 'ok');
                    state.retSelectedItem = null;
                    state.preselectedCheckoutId = null;
                    await navigate('outstanding');
                  } catch (err) {
                    showToast(`Reconciliation failed: ${err.message}`, 'error');
                    return false;
                  }
                },
              },
            ],
          });
        });
      }
    }

    async function loadList() {
      const list = await api.ledger.outstanding(state.retSearch);
      // Enrich expiry_date from medication catalogue for accurate UI preview
      const meds = await api.meds.list('');
      const medMap = Object.fromEntries(meds.map((m) => [m.id, m]));
      list.forEach((item) => {
        if (medMap[item.medication_id]) {
          item.expiry_date = medMap[item.medication_id].expiry_date;
        }
      });

      if (state.preselectedCheckoutId) {
        const match = list.find((l) => l.checkout_id === state.preselectedCheckoutId);
        if (match) state.retSelectedItem = match;
      } else if (state.retSelectedItem) {
        const refreshed = list.find((l) => l.line_id === state.retSelectedItem.line_id);
        state.retSelectedItem = refreshed || null;
      }

      if (!list.length) {
        listEl.innerHTML = `<div class="empty-state">No outstanding check-outs matching filter.</div>`;
        renderForm();
        return;
      }

      listEl.innerHTML = list.map((item) => {
        const isSel = state.retSelectedItem && state.retSelectedItem.line_id === item.line_id;
        return `
          <div class="select-card ${isSel ? 'selected' : ''} ${item.is_overdue ? 'overdue' : ''}" data-line-id="${esc(item.line_id)}">
            <div>
              <div class="item-title">${esc(item.brand_name || item.generic_name || item.ndc)}</div>
              <div class="item-sub">ID: <span class="mono">${esc(item.checkout_id)}</span></div>
              <div class="item-sub">Team: <strong>${esc(item.person_or_team)}</strong> · Dest: ${esc(item.destination || 'N/A')}</div>
              <div class="item-sub">Out: ${item.checked_out} | Ret: ${item.returned_usable} | Quar: ${item.returned_quarantine} | Used: ${item.consumed} | Waste: ${item.wasted_lost}</div>
              ${item.is_overdue ? `<div class="item-sub text-danger"><strong>⚠️ OVERDUE (Exp: ${esc(item.expected_return_date)})</strong></div>` : ''}
            </div>
            <div class="qty-box">
              <div class="qty-num text-warn">${item.outstanding}</div>
              <div class="qty-unit">${esc(item.stock_unit)} out</div>
            </div>
          </div>
        `;
      }).join('');

      listEl.querySelectorAll('[data-line-id]').forEach((card) => {
        card.addEventListener('click', () => {
          const lineId = card.dataset.lineId;
          state.retSelectedItem = list.find((x) => x.line_id === lineId) || null;
          listEl.querySelectorAll('.select-card').forEach((c) => c.classList.remove('selected'));
          card.classList.add('selected');
          renderForm();
        });
      });

      renderForm();
    }

    searchEl.addEventListener('input', () => {
      state.retSearch = searchEl.value;
      loadList();
    });

    await loadList();
  }

  async function renderUnlinkedReturnPane(container) {
    const meds = await api.meds.list('');
    if (!meds.length) {
      container.innerHTML = `<div class="empty-state">Add medications to inventory before logging an unlinked return.</div>`;
      return;
    }
    const selectedId = state.unlMedId || String(meds[0].id);
    container.innerHTML = `
      <div class="card" style="max-width:680px">
        <div class="banner banner-warn">
          <strong>Unlinked Return Safety Protocol:</strong> Medication returned without an attributable check-out record is automatically routed to <strong>Quarantine</strong> pending pharmacist review. Available stock will NOT increase.
        </div>
        <div class="field">
          <label class="label" for="unl-med">Medication *</label>
          <select class="select" id="unl-med">
            ${meds.map((m) => `<option value="${m.id}" ${String(m.id) === selectedId ? 'selected' : ''}>${esc(m.brand_name || m.generic_name || m.ndc)} ${m.strength ? `(${esc(m.strength)})` : ''} — Lot: ${esc(m.lot_number || 'N/A')} [${esc(m.stock_unit)}]</option>`).join('')}
          </select>
        </div>
        <div class="field-row">
          <div class="field">
            <label class="label" for="unl-qty">Quantity Returned *</label>
            <input type="number" min="1" step="1" class="input" id="unl-qty" placeholder="1" />
          </div>
          <div class="field">
            <label class="label" for="unl-lot">Lot Number (Optional override)</label>
            <input type="text" class="input" id="unl-lot" placeholder="Uses catalogue lot if blank" />
          </div>
        </div>
        <div class="field">
          <label class="label">Package Condition</label>
          <div class="pill-group">
            ${['unknown', 'intact', 'opened', 'damaged', 'compromised'].map((cond) => `
              <button class="pill ${state.unlCondition === cond ? 'active' : ''}" data-unl-cond="${cond}">${cond}</button>
            `).join('')}
          </div>
        </div>
        <div>
          <div class="field">
            <label class="label" for="unl-loc">Quarantine Location</label>
            <input type="text" class="input" id="unl-loc" value="Quarantine Area" />
          </div>
        </div>
        <div class="field">
          <label class="label" for="unl-reason">Reason &amp; Authorization Explanation *</label>
          <textarea class="textarea" id="unl-reason" placeholder="Explain source of unlinked return and supervisor review details..."></textarea>
        </div>
        <button class="btn btn-warn btn-lg" id="unl-submit-btn">Log Unlinked Return to Quarantine</button>
      </div>
    `;

    container.querySelectorAll('[data-unl-cond]').forEach((b) => {
      b.addEventListener('click', () => {
        state.unlCondition = b.dataset.unlCond;
        state.unlMedId = container.querySelector('#unl-med').value;
        renderUnlinkedReturnPane(container);
      });
    });

    container.querySelector('#unl-submit-btn').addEventListener('click', async () => {
      const medId = Number(container.querySelector('#unl-med').value);
      const qty = parseInt(container.querySelector('#unl-qty').value, 10);
      const lot = container.querySelector('#unl-lot').value.trim();
      const loc = container.querySelector('#unl-loc').value.trim() || 'Quarantine Area';
      const reason = container.querySelector('#unl-reason').value.trim();

      if (!qty || qty <= 0) return showToast('Enter a positive whole quantity.', 'warn');
      if (!reason) return showToast('Reason & authorization explanation is required.', 'warn');

      try {
        await api.ledger.unlinkedReturn({
          medication_id: medId,
          quantity: qty,
          lot_number: lot,
          condition: state.unlCondition,
          location: loc,
          reason,
        });
        showToast('Unlinked return placed into Quarantine and recorded in ledger.', 'warn');
        state.invSubTab = 'quarantine';
        await navigate('inv');
      } catch (err) {
        showToast(`Failed: ${err.message}`, 'error');
      }
    });
  }

  // =========================================================================
  // 4. OUTSTANDING CHECK-OUTS SCREEN
  // =========================================================================
  async function renderOutstanding(main) {
    main.innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">Outstanding Check-Outs</h1>
          <p class="page-subtitle">Active medication currently checked out and waiting to be returned or closed</p>
        </div>
        <div class="btn-row">
          <button class="btn btn-primary" id="out-new-co">+ New Check-Out</button>
          <button class="btn btn-outline" id="out-export-btn">Export CSV</button>
        </div>
      </div>

      <div class="toolbar">
        <input type="text" class="input search-flex" id="out-search" placeholder="Search team, medication, Check-Out ID, NDC, or lot..." value="${esc(state.outSearch)}" />
        <div class="pill-group">
          <button class="pill ${!state.outOverdueOnly ? 'active' : ''}" id="out-filter-all">All Active</button>
          <button class="pill ${state.outOverdueOnly ? 'active-danger' : ''}" id="out-filter-overdue">Overdue Only</button>
        </div>
      </div>

      <div id="out-list"></div>
    `;

    const listEl = main.querySelector('#out-list');
    const searchEl = main.querySelector('#out-search');

    async function loadList() {
      let rows = await api.ledger.outstanding(state.outSearch);
      if (state.outOverdueOnly) rows = rows.filter((r) => r.is_overdue);

      if (!rows.length) {
        listEl.innerHTML = `<div class="empty-state">${state.outOverdueOnly ? 'No overdue check-outs found.' : 'All check-outs are reconciled! No outstanding medications.'}</div>`;
        return;
      }

      listEl.innerHTML = `<div style="display:flex; flex-direction:column; gap:10px">` + rows.map((item) => `
        <div class="card" style="${item.is_overdue ? 'border-color:var(--danger); border-left:5px solid var(--danger);' : ''}">
          <div class="card-flex-row">
            <div style="flex:1; min-width:0">
              <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap">
                <span class="item-title" style="font-size:16px">${esc(item.brand_name || item.generic_name || item.ndc)}</span>
                ${item.strength ? `<span class="item-sub">${esc(item.strength)}</span>` : ''}
                ${item.is_overdue ? `<span class="badge badge-danger">OVERDUE</span>` : ''}
                <span class="badge ${item.status === 'partially_reconciled' ? 'badge-info' : 'badge-warn'}">${esc(item.status.replace('_', ' '))}</span>
              </div>
              <div class="item-sub" style="margin-top:4px">
                Check-Out ID: <span class="mono">${esc(item.checkout_id)}</span> ·
                Issued To: <strong>${esc(item.person_or_team)}</strong> ·
                Destination: ${esc(item.destination || 'Unspecified')}
              </div>
              <div class="item-sub">
                Lot: ${esc(item.lot_number || 'N/A')} · Source Loc: ${esc(item.source_location || 'N/A')} ·
                Issued At: ${esc(toLocalTime(item.created_at))}
                ${item.expected_return_date ? ` · Expected Return: <strong class="${item.is_overdue ? 'text-danger' : ''}">${esc(item.expected_return_date)}</strong>` : ''}
              </div>
              <div class="tally-row">
                <span class="tally-chip">Out: <strong>${item.checked_out}</strong></span>
                <span class="tally-chip">Ret Usable: <strong class="text-ok">${item.returned_usable}</strong></span>
                <span class="tally-chip">Quarantined: <strong class="text-warn">${item.returned_quarantine}</strong></span>
                <span class="tally-chip">Consumed: <strong class="text-info">${item.consumed}</strong></span>
                <span class="tally-chip">Waste/Loss: <strong class="text-danger">${item.wasted_lost}</strong></span>
              </div>
            </div>
            <div style="display:flex; flex-direction:column; align-items:flex-end; gap:10px; flex-shrink:0">
              <div class="qty-box">
                <div class="qty-num text-warn">${item.outstanding}</div>
                <div class="qty-unit">${esc(item.stock_unit)} remaining</div>
              </div>
            </div>
          </div>
          <div class="out-actions">
            <button class="btn btn-primary" data-close-line="${esc(item.line_id)}" data-close-type="consumption">Mark All Consumed / Gone</button>
            <button class="btn btn-outline text-danger" data-close-line="${esc(item.line_id)}" data-close-type="waste">Waste / Loss</button>
            <button class="btn btn-outline" data-reconcile-id="${esc(item.checkout_id)}">Reconcile →</button>
          </div>
        </div>
      `).join('') + `</div>`;

      listEl.querySelectorAll('[data-close-line]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const item = rows.find((x) => x.line_id === btn.dataset.closeLine);
          const buttons = btn.closest('.out-actions').querySelectorAll('button');
          buttons.forEach((b) => { b.disabled = true; });
          if (await closeLine(item, btn.dataset.closeType)) {
            await loadList();
            await refreshBadges();
          } else {
            buttons.forEach((b) => { b.disabled = false; });
          }
        });
      });

      listEl.querySelectorAll('[data-reconcile-id]').forEach((btn) => {
        btn.addEventListener('click', () => {
          navigate('return', { preselectedCheckoutId: btn.dataset.reconcileId });
        });
      });
    }

    searchEl.addEventListener('input', () => {
      state.outSearch = searchEl.value;
      loadList();
    });
    main.querySelector('#out-filter-all').addEventListener('click', () => {
      state.outOverdueOnly = false;
      renderOutstanding(main);
    });
    main.querySelector('#out-filter-overdue').addEventListener('click', () => {
      state.outOverdueOnly = true;
      renderOutstanding(main);
    });
    main.querySelector('#out-new-co').addEventListener('click', () => navigate('checkout'));
    main.querySelector('#out-export-btn').addEventListener('click', () => runCsvExport('outstanding'));

    await loadList();
  }

  // =========================================================================
  // 5. STOCK / INVENTORY SCREEN (+ QUARANTINE STOCK TAB)
  // =========================================================================
  async function renderInventory(main) {
    main.innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">Stock Inventory</h1>
          <p class="page-subtitle">Manage on-hand usable stock lots, quarantined holdings, and locally developed QR / barcodes</p>
        </div>
        <div class="btn-row">
          ${state.invSubTab === 'localcodes'
            ? `<button class="btn btn-primary" id="inv-add-local-code-btn">+ Register Local QR / Barcode</button>
               <button class="btn btn-outline" id="inv-export-codes-btn">Export Codes CSV</button>`
            : state.invSubTab === 'count' ? '<span id="count-actions"></span>'
            : `<button class="btn btn-primary" id="inv-add-btn">+ Scan / Add Medication</button>
               <button class="btn btn-outline" id="inv-import-btn">Import Scanned List</button>
               <button class="btn btn-outline" id="inv-export-btn">Export CSV</button>
               <button class="btn btn-outline" id="inv-email-btn">Email</button>`}
        </div>
      </div>

      <div class="inv-controls-row">
        <div class="segment-bar" style="margin-bottom:0">
          <button class="segment-btn ${state.invSubTab === 'onhand' ? 'active' : ''}" id="inv-tab-onhand">📦 On-Hand Stock</button>
          <button class="segment-btn ${state.invSubTab === 'quarantine' ? 'active' : ''}" id="inv-tab-quarantine">⚠️ Quarantined</button>
          <button class="segment-btn ${state.invSubTab === 'count' ? 'active' : ''}" id="inv-tab-count">📝 Count</button>
          <button class="segment-btn ${state.invSubTab === 'localcodes' ? 'active' : ''}" id="inv-tab-localcodes">🏷️ Local QR / Barcodes</button>
        </div>
        <input type="text" class="input search-flex" style="max-width:420px" id="inv-search" placeholder="${state.invSubTab === 'localcodes' ? 'Search QR/barcode value, label, drug, lot...' : 'Search name, NDC, lot, location, QR/barcode...'}" value="${esc(state.invSearch)}" />
      </div>

      <div id="inv-list"></div>
    `;

    const listEl = main.querySelector('#inv-list');
    const searchEl = main.querySelector('#inv-search');

    function openEditModal(item) {
      openModal({
        title: `Edit: ${item.brand_name || item.generic_name || item.ndc}`,
        bodyHtml: `
          <div class="item-sub" style="margin-bottom:12px">
            NDC: <span class="mono">${esc(item.ndc)}</span> ${item.strength ? `· ${esc(item.strength)}` : ''}
          </div>
          <div class="field-row">
            <div class="field">
              <label class="label" for="edit-qty">Physical Quantity Available</label>
              <input type="number" min="0" step="1" class="input" id="edit-qty" value="${item.quantity}" />
            </div>
            <div class="field">
              <label class="label" for="edit-unit">Stock Unit</label>
              <input type="text" class="input" id="edit-unit" value="${esc(item.stock_unit || 'tablets')}" placeholder="tablets, vials, mL..." />
            </div>
          </div>
          <div class="field-row">
            <div class="field">
              <label class="label" for="edit-lot">Lot Number</label>
              <input type="text" class="input" id="edit-lot" value="${esc(item.lot_number || '')}" />
            </div>
            <div class="field">
              <label class="label" for="edit-exp">Expiry Date (YYYY-MM-DD)</label>
              <input type="date" class="input" id="edit-exp" value="${esc(item.expiry_date || '')}" />
            </div>
          </div>
          <div class="field">
            <label class="label" for="edit-loc">Storage Location</label>
            <input type="text" class="input" id="edit-loc" value="${esc(item.location || '')}" />
          </div>
          <div class="field">
            <label class="label" for="edit-notes">Notes</label>
            <textarea class="textarea" id="edit-notes">${esc(item.notes || '')}</textarea>
          </div>
        `,
        buttons: [
          {
            label: '+ Local QR / Barcode',
            id: 'modal-create-local-code',
            cls: 'btn-outline',
            onClick: () => {
              setTimeout(() => {
                openLocalCodeEditorModal({
                  code_value: item.barcode || generateLocalCodeToken('JMAS'),
                  code_type: 'qr',
                  label: `${item.brand_name || item.generic_name || item.ndc}${item.lot_number ? ` (${item.lot_number})` : ''}`,
                  medication_id: item.id,
                  brand_name: item.brand_name,
                  generic_name: item.generic_name,
                  ndc: item.ndc,
                  strength: item.strength,
                  dosage_form: item.dosage_form,
                  route: item.route,
                  labeler: item.labeler,
                  stock_unit: item.stock_unit,
                  lot_number: item.lot_number,
                  expiry_date: item.expiry_date,
                  location: item.location,
                }, async () => {
                  await loadList();
                });
              }, 0);
            },
          },
          {
            label: 'Delete',
            id: 'modal-delete-med',
            cls: 'btn-danger',
            onClick: async () => {
              try {
                await api.meds.delete(item.id);
                showToast('Medication deleted from catalogue.', 'ok');
                await loadList();
                await refreshBadges();
              } catch (err) {
                showToast(err.message, 'error');
                return false;
              }
            },
          },
          { label: 'Cancel', cls: 'btn-ghost' },
          {
            label: 'Save Changes',
            id: 'modal-save-med',
            cls: 'btn-primary',
            onClick: async (bodyEl) => {
              const qty = parseInt(bodyEl.querySelector('#edit-qty').value, 10);
              if (Number.isNaN(qty) || qty < 0) {
                showToast('Quantity must be a non-negative whole integer.', 'warn');
                return false;
              }
              try {
                await api.meds.update(item.id, {
                  quantity: qty,
                  stock_unit: bodyEl.querySelector('#edit-unit').value.trim() || 'tablets',
                  lot_number: bodyEl.querySelector('#edit-lot').value.trim(),
                  expiry_date: bodyEl.querySelector('#edit-exp').value.trim(),
                  location: bodyEl.querySelector('#edit-loc').value.trim(),
                  notes: bodyEl.querySelector('#edit-notes').value.trim(),
                });
                showToast('Medication updated.', 'ok');
                await loadList();
                await refreshBadges();
              } catch (err) {
                showToast(`Update failed: ${err.message}`, 'error');
                return false;
              }
            },
          },
        ],
      });
    }

    // ---- Inventory count ----
    async function saveCount(count, med, counted, extra = {}) {
      try {
        const res = await api.counts.save({ count_id: count.id, medication_id: med.id, expected: med.quantity, counted, ...extra });
        showToast(res.matches ? 'Count matches the record.' : res.corrected ? `Difference saved. Stock is now ${counted}.` : 'Difference saved. Stock was not changed.', res.matches ? 'ok' : 'warn');
      } catch (err) {
        showToast(err.message, 'error');
        return false;
      }
      state.invSearch = searchEl.value = '';
      await loadList();
      const next = listEl.querySelector('[data-counted]');
      if (next) next.focus();
      return true;
    }

    function openDifference(count, med, counted) {
      openModal({
        title: 'Count Does Not Match',
        bodyHtml: `
          <div class="banner banner-danger"><strong>${esc(med.brand_name || med.generic_name || med.ndc)}</strong>: counted ${counted}, record says ${med.quantity} ${esc(med.stock_unit)}
            (${counted < med.quantity ? `${med.quantity - counted} short` : `${counted - med.quantity} over`}).</div>
          <p class="item-sub">Check what is checked out or quarantined before changing the record. Either choice is saved with your name.</p>
          <div class="field"><label class="label" for="count-note">Note (optional)</label>
            <input type="text" class="input" id="count-note" maxlength="300" placeholder="e.g. recounted twice, broken vial found" /></div>
        `,
        buttons: [
          { label: 'Count Again', cls: 'btn-ghost', id: 'count-cancel' },
          { label: `Change Stock to ${counted}`, cls: 'btn-outline', id: 'count-correct', onClick: (b) => saveCount(count, med, counted, { correct: true, note: b.querySelector('#count-note').value }) },
          { label: 'Save, Keep Record', cls: 'btn-primary', id: 'count-keep', onClick: (b) => saveCount(count, med, counted, { note: b.querySelector('#count-note').value }) },
        ],
      });
    }

    async function loadCount() {
      const [{ open, finished }, rows] = [await api.counts.list(), await api.meds.list(state.invSearch)];
      const actions = main.querySelector('#count-actions');
      if (!open) {
        actions.innerHTML = '<button class="btn btn-primary" id="count-start">Start Inventory Count</button>';
        actions.firstChild.addEventListener('click', async () => {
          try { await api.counts.start(); } catch (err) { return showToast(err.message, 'warn'); }
          await loadList();
        });
        listEl.innerHTML = !finished.length
          ? '<div class="empty-state">No inventory counts yet. A count records who checked each medication, when, and whether it matched.</div>'
          : finished.map((c) => `
            <div class="card count-done">
              <div><div class="item-title">Count ${c.id}: ${esc(toLocalTime(c.finished_at))}</div>
                <div class="item-sub">Started by ${esc(c.started_by)}, finished by ${esc(c.finished_by)}</div>
                <div class="item-sub">${c.counted} counted · ${c.differences} ${c.differences === 1 ? 'difference' : 'differences'} · ${c.not_counted} not counted</div></div>
              <div class="btn-row"><button class="btn btn-outline btn-sm" data-count-export="${c.id}">Export CSV</button><button class="btn btn-outline btn-sm" data-count-email="${c.id}">Email</button></div>
            </div>`).join('');
        listEl.querySelectorAll('[data-count-export]').forEach((b) => b.addEventListener('click', () => runCsvExport('count', { countId: Number(b.dataset.countExport) })));
        listEl.querySelectorAll('[data-count-email]').forEach((b) => b.addEventListener('click', () => runEmailReport('count', { countId: Number(b.dataset.countEmail) })));
        return;
      }

      const lines = new Map(open.lines.map((l) => [l.medication_id, l]));
      const all = state.invSearch ? await api.meds.list('') : rows;
      const left = all.filter((m) => m.quantity > 0 && !lines.has(m.id)).length;
      const differ = open.lines.filter((l) => l.result !== 'Matches').length;
      actions.innerHTML = '<button class="btn btn-primary" id="count-finish">Finish Count</button>';
      actions.firstChild.addEventListener('click', () => openModal({
        title: 'Finish Inventory Count',
        bodyHtml: `<p style="margin:0">${open.lines.length} counted, ${differ} ${differ === 1 ? 'difference' : 'differences'}. ${left ? `<strong>${left} not counted.</strong> The report will list ${left === 1 ? 'it' : 'them'} as not counted.` : 'Everything in stock was counted.'} A finished count cannot be changed.</p>`,
        buttons: [
          { label: 'Keep Counting', cls: 'btn-ghost' },
          { label: 'Finish Count', cls: 'btn-primary', id: 'count-finish-confirm', onClick: async () => {
            try { await api.counts.finish(open.id); } catch (err) { showToast(err.message, 'warn'); return false; }
            state.invSearch = searchEl.value = '';
            await loadList();
          } },
        ],
      }));

      const ordered = [...rows.filter((m) => !lines.has(m.id)), ...rows.filter((m) => lines.has(m.id))];
      listEl.innerHTML = `
        <div class="count-progress" id="count-progress"><strong>${open.lines.length} counted, ${left} left</strong>${differ ? `, ${differ} ${differ === 1 ? 'difference' : 'differences'}` : ''}. Started ${esc(toLocalTime(open.started_at))} by ${esc(open.started_by)}.
          <div class="item-sub">Scan or find each medication, count what is on the shelf, and save. Leave out quarantined stock.</div></div>
        ${!ordered.length ? '<div class="empty-state">No medication matches this search.</div>' : `
        <div class="card" style="padding:0; overflow:hidden"><table class="data-table count-table">
          <thead><tr><th>Medication</th><th>Lot &amp; Location</th><th style="text-align:right">On Record</th><th>Counted</th></tr></thead>
          <tbody>${ordered.map((m) => {
            const l = lines.get(m.id);
            const name = m.brand_name || m.generic_name || m.ndc;
            return `<tr data-count-med="${m.id}">
              <td data-label="Medication"><strong>${esc(name)}</strong><div class="item-sub">${esc(m.strength || '')}</div></td>
              <td data-label="Lot &amp; Location"><div>Lot: ${esc(m.lot_number || 'N/A')}</div><div class="item-sub">${esc(m.location || 'No location')}</div></td>
              <td data-label="On Record" style="text-align:right">${m.quantity} ${esc(m.stock_unit)}</td>
              <td data-label="Counted">${l
                ? `<div><span class="badge ${l.result === 'Matches' ? 'badge-ok' : 'badge-danger'}">${l.counted} · ${esc(l.result)}</span> <button class="btn btn-ghost btn-sm" data-recount>Count Again</button></div><div class="item-sub">${l.result === 'Matches' ? '' : `Record said ${l.expected}${l.corrected ? ', stock changed' : ', stock not changed'}. `}${esc(l.counted_by)}, ${esc(toLocalTime(l.counted_at))}</div>`
                : countInput(name)}</td>
            </tr>`;
          }).join('')}</tbody></table></div>`}`;

      listEl.querySelectorAll('[data-count-med]').forEach((tr) => {
        const med = rows.find((m) => m.id === Number(tr.dataset.countMed));
        const wire = () => {
          const input = tr.querySelector('[data-counted]');
          const button = tr.querySelector('[data-count-save]');
          const save = async () => {
            const n = input.value.trim();
            if (!/^\d{1,7}$/.test(n)) return showToast('Enter the counted quantity as a whole number. Use 0 if none are there.', 'warn');
            if (Number(n) !== med.quantity) return openDifference(open, med, Number(n));
            button.disabled = true; // a second click must not record the count twice
            if (!(await saveCount(open, med, Number(n)))) button.disabled = false;
          };
          button.addEventListener('click', save);
          input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !button.disabled) save(); });
        };
        const again = tr.querySelector('[data-recount]');
        if (!again) return wire();
        again.addEventListener('click', () => {
          again.closest('td').innerHTML = countInput(med.brand_name || med.generic_name || med.ndc);
          wire();
          tr.querySelector('[data-counted]').focus();
        });
      });
    }

    const countInput = (name) => `<div class="import-qty"><input type="number" min="0" step="1" class="input" data-counted aria-label="Counted quantity of ${esc(name)}" /><button class="btn btn-outline btn-sm" data-count-save>Save</button></div>`;

    async function loadList() {
      if (state.invSubTab === 'count') return loadCount();
      if (state.invSubTab === 'localcodes') {
        const codes = await api.codes.list(state.invSearch);
        if (!codes.length) {
          listEl.innerHTML = `<div class="empty-state">No locally developed QR codes or custom barcodes stored yet. Click <strong>+ Register Local QR / Barcode</strong> to create or store one offline.</div>`;
          return;
        }
        listEl.innerHTML = `
          <div class="card" style="padding:0; overflow:hidden">
            <div class="table-scroll">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>Label &amp; Format</th>
                    <th>Code Value</th>
                    <th>Lot &amp; Location</th>
                    <th>Linked Stock</th>
                    <th style="text-align:right">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  ${codes.map((lc) => {
                    const fmtCls = lc.code_type === 'qr' ? 'badge-primary' : (lc.code_type === 'barcode' ? 'badge-info' : 'badge-warn');
                    const fmtText = lc.code_type === 'qr' ? 'QR CODE' : (lc.code_type === 'barcode' ? 'BARCODE' : 'DATAMATRIX');
                    return `
                      <tr>
                        <td data-label="Label">
                          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap">
                            <span class="badge ${fmtCls}">${fmtText}</span>
                            <strong>${esc(lc.label || lc.brand_name || lc.code_value)}</strong>
                          </div>
                          ${lc.brand_name || lc.strength ? `<div class="item-sub">${esc([lc.brand_name, lc.strength].filter(Boolean).join(' · '))}</div>` : ''}
                          ${lc.notes ? `<div class="item-sub">${esc(lc.notes)}</div>` : ''}
                        </td>
                        <td data-label="Code Value" class="mono" style="font-weight:700">${esc(lc.code_value)}</td>
                        <td data-label="Lot &amp; Location">
                          <div>Lot: ${esc(lc.lot_number || 'N/A')}</div>
                          <div class="item-sub">${esc(lc.location || 'No location')}</div>
                        </td>
                        <td data-label="Linked Stock">
                          ${lc.medication_id
                            ? `<span class="badge badge-ok">${lc.linked_quantity ?? 0} ${esc(lc.linked_stock_unit || lc.stock_unit)}</span>`
                            : `<span class="badge badge-mute">Standalone</span>`}
                        </td>
                        <td data-label="Actions" style="text-align:right; white-space:nowrap">
                          <button class="btn btn-outline btn-sm" data-preview-lc="${lc.id}">QR / Print</button>
                          <button class="btn btn-outline btn-sm" data-edit-lc="${lc.id}" style="margin-left:4px">Edit</button>
                        </td>
                      </tr>
                    `;
                  }).join('')}
                </tbody>
              </table>
            </div>
          </div>
        `;

        listEl.querySelectorAll('[data-preview-lc]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const rec = codes.find((x) => x.id === Number(btn.dataset.previewLc));
            if (rec) openCodePreviewModal(rec);
          });
        });
        listEl.querySelectorAll('[data-edit-lc]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const rec = codes.find((x) => x.id === Number(btn.dataset.editLc));
            if (rec) openLocalCodeEditorModal(rec, loadList);
          });
        });
        return;
      }

      if (state.invSubTab === 'quarantine') {
        const qRows = await api.ledger.quarantine(state.invSearch);
        if (!qRows.length) {
          listEl.innerHTML = `<div class="empty-state">No medications currently held in Quarantine.</div>`;
          return;
        }
        listEl.innerHTML = `
          <div class="card" style="padding:0; overflow:hidden">
            <div class="table-scroll">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>Medication</th>
                    <th>Lot</th>
                    <th>Qty Held</th>
                    <th>Condition</th>
                    <th>Location</th>
                    <th>Reason &amp; Source</th>
                    <th>Received</th>
                  </tr>
                </thead>
                <tbody>
                  ${qRows.map((q) => `
                    <tr>
                      <td data-label="Medication">
                        <strong>${esc(q.brand_name || q.generic_name || `Med #${q.medication_id}`)}</strong>
                        <div class="item-sub">${esc(q.strength || '')} · NDC ${esc(q.ndc || 'N/A')}</div>
                      </td>
                      <td data-label="Lot">${esc(q.lot_number || 'N/A')}</td>
                      <td data-label="Qty Held"><strong class="text-danger">${q.quantity}</strong> ${esc(q.stock_unit)}</td>
                      <td data-label="Condition"><span class="badge badge-warn">${esc(q.condition || 'unknown')}</span></td>
                      <td data-label="Location">${esc(q.location || 'Quarantine')}</td>
                      <td data-label="Reason">
                        <div>${esc(q.reason || '—')}</div>
                        <div class="item-sub mono">${q.checkout_id ? `Checkout: ${esc(q.checkout_id)}` : 'Unlinked Return'}</div>
                      </td>
                      <td data-label="Received">
                        <div>${esc(q.received_by)}</div>
                        <div class="item-sub">${esc(toLocalTime(q.created_at))}</div>
                      </td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          </div>
        `;
        return;
      }

      const rows = await api.meds.list(state.invSearch);
      if (!rows.length) {
        listEl.innerHTML = `<div class="empty-state">No medications yet. Click <strong>Scan / Add Medication</strong> to get started.</div>`;
        return;
      }

      listEl.innerHTML = `
        <div class="card" style="padding:0; overflow:hidden">
          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Medication</th>
                  <th>NDC / Barcode</th>
                  <th>Lot &amp; Location</th>
                  <th>Expiry Status</th>
                  <th style="text-align:right">Available</th>
                  <th style="text-align:right">Actions</th>
                </tr>
              </thead>
              <tbody>
                ${rows.map((item) => {
                  const st = expiryStatus(item.expiry_date);
                  return `
                    <tr class="clickable" data-edit-med="${item.id}">
                      <td data-label="Medication">
                        <strong>${esc(item.brand_name || item.generic_name || item.ndc)}</strong>
                        ${item.generic_name && item.brand_name && item.generic_name !== item.brand_name ? `<div class="item-sub">${esc(item.generic_name)}</div>` : ''}
                        ${item.strength ? `<div class="item-sub">${esc(item.strength)}</div>` : ''}
                      </td>
                      <td data-label="NDC / Code">
                        <div class="mono">${esc(item.ndc)}</div>
                        ${item.barcode ? `<div class="item-sub mono">${esc(item.barcode)}</div>` : ''}
                        ${Number(item.local_code_count) > 0 ? `<div style="margin-top:3px"><span class="badge badge-info">${item.local_code_count} local QR/bar</span></div>` : ''}
                      </td>
                      <td data-label="Lot &amp; Location">
                        <div>Lot: <strong>${esc(item.lot_number || 'N/A')}</strong></div>
                        <div class="item-sub">${esc(item.location || 'No location')}</div>
                      </td>
                      <td data-label="Expiry"><span class="badge ${st.cls}">${esc(st.label)}</span></td>
                      <td data-label="Available" style="text-align:right">
                        <div class="qty-num text-primary" style="font-size:20px">${item.quantity}</div>
                        <div class="qty-unit">${esc(item.stock_unit || 'tablets')}</div>
                        ${Number(item.quarantined_quantity) > 0 ? `<div style="margin-top:3px"><span class="badge badge-danger">${item.quarantined_quantity} quarantined</span></div>` : ''}
                      </td>
                      <td data-label="Actions" style="text-align:right">
                        <button class="btn btn-outline btn-sm" data-btn-edit="${item.id}">Edit</button>
                      </td>
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;

      listEl.querySelectorAll('[data-edit-med]').forEach((tr) => {
        tr.addEventListener('click', () => {
          const id = Number(tr.dataset.editMed);
          const item = rows.find((r) => r.id === id);
          if (item) openEditModal(item);
        });
      });
    }

    searchEl.addEventListener('input', () => {
      state.invSearch = searchEl.value;
      loadList();
    });
    main.querySelector('#inv-tab-onhand').addEventListener('click', () => {
      state.invSubTab = 'onhand';
      renderInventory(main);
    });
    main.querySelector('#inv-tab-quarantine').addEventListener('click', () => {
      state.invSubTab = 'quarantine';
      renderInventory(main);
    });
    main.querySelector('#inv-tab-count').addEventListener('click', () => {
      state.invSubTab = 'count';
      renderInventory(main);
    });
    main.querySelector('#inv-tab-localcodes').addEventListener('click', () => {
      state.invSubTab = 'localcodes';
      renderInventory(main);
    });
    const addBtn = main.querySelector('#inv-add-btn');
    if (addBtn) addBtn.addEventListener('click', () => navigate('scan'));
    const importBtn = main.querySelector('#inv-import-btn');
    if (importBtn) importBtn.addEventListener('click', () => runStockImport(() => {
      state.invSearch = searchEl.value = ''; // show what was just added
      return loadList();
    }));
    const exportBtn = main.querySelector('#inv-export-btn');
    if (exportBtn) exportBtn.addEventListener('click', () => runCsvExport('balances'));
    const emailBtn = main.querySelector('#inv-email-btn');
    if (emailBtn) emailBtn.addEventListener('click', () => runEmailReport('balances'));
    const addLcBtn = main.querySelector('#inv-add-local-code-btn');
    if (addLcBtn) addLcBtn.addEventListener('click', () => openLocalCodeEditorModal({}, loadList));
    const exportLcBtn = main.querySelector('#inv-export-codes-btn');
    if (exportLcBtn) exportLcBtn.addEventListener('click', () => runCsvExport('local_codes'));

    await loadList();
  }

  // =========================================================================
  // 6. AUDIT LEDGER / HISTORY SCREEN
  // =========================================================================
  async function renderFeedback(main) {
    const { areas, kinds, items } = await api.feedback.list();
    if (state.tab !== 'feedback') return;
    const draft = state.feedbackDraft;
    main.innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">Wish List &amp; Recommended Adds</h1>
          <p class="page-subtitle">For everyone who uses the app: ask for a feature, recommend something to add, or report a problem. The list stays on this computer until you email or export it.</p>
        </div>
        <div class="btn-row">
          <button class="btn btn-outline" id="fb-export" ${items.length ? '' : 'disabled'}>Export CSV</button>
          <button class="btn btn-primary" id="fb-email" ${items.length ? '' : 'disabled'}>Email to Developer</button>
        </div>
      </div>

      <form class="card" id="fb-form">
        <div class="field-row">
          <div class="field"><label class="label" for="fb-kind">Type</label>
            <select class="select" id="fb-kind">
              ${Object.entries(kinds).map(([k, label]) => `<option value="${k}">${esc(label)}</option>`).join('')}
            </select></div>
          <div class="field"><label class="label" for="fb-area">Part of the app</label>
            <select class="select" id="fb-area">${areas.map((a) => `<option>${esc(a)}</option>`).join('')}</select></div>
        </div>
        <div class="field"><label class="label" for="fb-details">What would you like, or what went wrong?</label>
          <textarea class="input" id="fb-details" rows="3" maxlength="2000"></textarea>
          <div class="item-sub">Do not include patient information. Your name is saved with it.</div></div>
        <button type="submit" class="btn btn-primary" id="fb-save">Add to List</button>
      </form>

      <div class="section-title">Saved Entries (${items.length})</div>
      ${items.length ? items.map((f) => `
        <div class="card feedback-item">
          <div>
            <div><span class="badge ${f.kind === 'problem' ? 'badge-danger' : f.kind === 'recommend' ? 'badge-info' : 'badge-ok'}">${esc(kinds[f.kind])}</span> <strong>${esc(f.area)}</strong></div>
            <div class="feedback-text">${esc(f.details)}</div>
            <div class="item-sub">${esc(f.submitted_by)} · ${esc(toLocalTime(f.submitted_at))} · v${esc(f.app_version)}</div>
          </div>
          <button class="btn btn-ghost btn-sm" data-fb-delete="${f.id}">Delete</button>
        </div>`).join('') : '<div class="empty-state">Nothing on the list yet.</div>'}
    `;

    for (const key of ['kind', 'area', 'details']) {
      const el = main.querySelector(`#fb-${key}`);
      el.value = draft[key];
      el.addEventListener('input', () => { draft[key] = el.value; });
    }
    main.querySelector('#fb-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const save = main.querySelector('#fb-save');
      save.disabled = true; // a double click must not save it twice
      try {
        await api.feedback.add({ ...draft });
      } catch (err) {
        save.disabled = false;
        showToast(err.message, 'warn');
        return;
      }
      draft.details = '';
      showToast('Added to the list. Email it when you are ready.', 'ok');
      if (state.tab === 'feedback') await renderFeedback(main);
    });
    main.querySelector('#fb-export').addEventListener('click', () => runCsvExport('feedback'));
    main.querySelector('#fb-email').addEventListener('click', () => runEmailReport('feedback'));
    main.querySelectorAll('[data-fb-delete]').forEach((btn) => btn.addEventListener('click', () => openModal({
      title: 'Delete This Entry?',
      bodyHtml: '<p style="margin:0">It is removed from this computer. Copies already emailed or exported are not affected.</p>',
      buttons: [
        { label: 'Cancel', cls: 'btn-ghost', id: 'fb-delete-cancel' },
        {
          label: 'Delete',
          cls: 'btn-danger',
          id: 'fb-delete-confirm',
          onClick: async () => {
            try {
              await api.feedback.delete(Number(btn.dataset.fbDelete));
            } catch (err) {
              showToast(err.message, 'warn');
              return false;
            }
            await renderFeedback(main);
          },
        },
      ],
    })));
  }

  async function renderHistory(main) {
    const showLog = state.histTypeFilter === 'custody';
    main.innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">Audit Movement Ledger</h1>
          <p class="page-subtitle">Immutable append-only chain-of-custody log with linked audit reversals</p>
        </div>
        <button class="btn btn-outline" id="hist-export-btn">${showLog ? 'Export Sign-In CSV' : 'Export Movement CSV'}</button>
      </div>

      <div class="toolbar">
        <div class="pill-group" style="flex:1">
          ${[
            ['', 'All Movements'],
            ['checkout', 'Check-outs'],
            ['return_usable', 'Usable Returns'],
            ['return_quarantine', 'Quarantined'],
            ['consumption', 'Consumed'],
            ['waste_loss', 'Waste & Loss'],
            ['unlinked_return', 'Unlinked Returns'],
            ['correction_reversal', 'Reversals'],
            ['custody', 'Sign-Ins & Edits'],
          ].map(([t, l]) => `<button class="pill ${state.histTypeFilter === t ? 'active' : ''}" data-hist-type="${t}">${l}</button>`).join('')}
        </div>
        <input type="text" class="input search-flex" style="max-width:300px" id="hist-search" placeholder="Filter medication, team, ID..." value="${esc(state.histSearch)}" />
      </div>

      <div id="hist-list"></div>
    `;

    const listEl = main.querySelector('#hist-list');
    const searchEl = main.querySelector('#hist-search');

    function openReversalModal(ev) {
      openModal({
        title: 'Audit Correction / Reversal',
        bodyHtml: `
          <div class="banner banner-danger">
            Reversing event <span class="mono"><strong>${esc(ev.event_id)}</strong></span>
            (${esc(ev.event_type)} — <strong>${ev.quantity} ${esc(ev.stock_unit)}</strong> of ${esc(ev.brand_name || ev.generic_name || `Med #${ev.medication_id}`)})
          </div>
          <p class="item-sub" style="margin-bottom:12px">
            Original entries are never deleted. A linked <span class="mono">correction_reversal</span> event will be appended and stock balances updated atomically.
          </p>
          <div class="field">
            <label class="label" for="rev-reason">Clinical / Administrative Reason *</label>
            <textarea class="textarea" id="rev-reason" placeholder="e.g. Data entry error, duplicate scan, wrong lot selected..."></textarea>
          </div>
        `,
        buttons: [
          { label: 'Cancel', cls: 'btn-ghost' },
          {
            label: 'Commit Reversal',
            id: 'modal-commit-reversal',
            cls: 'btn-danger',
            onClick: async (bodyEl) => {
              const reason = bodyEl.querySelector('#rev-reason').value.trim();
              if (!reason) {
                showToast('A clinical or administrative reason is required for reversal.', 'warn');
                return false;
              }
              try {
                await api.ledger.reversal({
                  target_event_id: ev.event_id,
                  reason,
                });
                showToast(`Linked reversal recorded for ${ev.event_id}.`, 'ok');
                await loadEvents();
                await refreshBadges();
              } catch (err) {
                showToast(`Reversal failed: ${err.message}`, 'error');
                return false;
              }
            },
          },
        ],
      });
    }

    async function loadSignIns() {
      const rows = (await api.member.log(state.histSearch)).slice(0, 300);
      const actions = { sign_in: 'Signed in', id_linked: 'ID linked for phone tap', sign_out: 'Signed out', auto_sign_out: 'Signed out (idle)', app_closed: 'Signed out (app closed)', code_added: 'Barcode added', code_edited: 'Barcode edited', code_deleted: 'Barcode deleted', stock_added: 'Stock added', stock_imported: 'Stock imported', count_started: 'Count started', count_finished: 'Count finished', email_prepared: 'Report prepared for email', email_draft: 'Email draft opened', stock_edited: 'Stock edited', stock_deleted: 'Stock deleted', feedback_deleted: 'Wish list entry deleted' };
      const methods = { chip: 'ID read by card reader', camera: 'ID scanned, this computer', phone: 'ID scanned, phone', phone_nfc: 'ID tapped, phone', phone_nfc_typed: 'ID tapped, name not checked', phone_text: 'Printed name, phone', typed: 'Typed, ID not scanned' };
      listEl.innerHTML = !rows.length ? '<div class="empty-state">No entries found.</div>' : rows.map((l) => `
        <div class="card" style="margin-bottom:8px">
          <div class="item-title">${esc(actions[l.action] || l.action)}: ${esc(`${l.member_rank || ''} ${l.member_name}`.trim())}${l.id_last4 ? ` (ID …${esc(l.id_last4)})` : ''}</div>
          ${l.detail ? `<div class="item-sub">${esc(l.detail)}</div>` : ''}
          <div class="item-sub">${esc(toLocalTime(l.logged_at))} · ${esc(methods[l.method] || l.method)}</div>
        </div>`).join('');
    }

    async function loadEvents() {
      if (showLog) return loadSignIns();
      let events = await api.ledger.events({
        limit: 300,
        eventType: state.histTypeFilter || undefined,
      });
      const q = state.histSearch.trim().toLowerCase();
      if (q) {
        events = events.filter((e) =>
          [e.event_id, e.checkout_id, e.brand_name, e.generic_name, e.lot_number, e.person_or_team, e.reason, e.recorded_by, e.received_by]
            .some((f) => String(f || '').toLowerCase().includes(q))
        );
      }

      if (!events.length) {
        listEl.innerHTML = `<div class="empty-state">No transaction events recorded matching filter.</div>`;
        return;
      }

      listEl.innerHTML = `<div style="display:flex; flex-direction:column; gap:10px">` + events.map((ev) => {
        const b = eventBadge(ev.event_type);
        const isReversed = Boolean(ev.is_reversed);
        return `
          <div class="card" style="${isReversed ? 'opacity:0.75; background:#F8FAFC;' : ''}">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px">
              <div style="display:flex; align-items:center; gap:8px">
                <span class="badge ${b.cls}">${b.label}</span>
                ${isReversed ? `<span class="badge badge-danger">REVERSED</span>` : ''}
                ${ev.checkout_id ? `<span class="mono text-mute">${esc(ev.checkout_id)}</span>` : ''}
              </div>
              <span class="item-sub">${esc(toLocalTime(ev.event_timestamp))}</span>
            </div>
            <div class="card-flex-row">
              <div style="flex:1; min-width:0">
                <div class="item-title">${esc(ev.brand_name || ev.generic_name || `Med #${ev.medication_id}`)}</div>
                <div class="item-sub">
                  ${esc(ev.strength || '')} · Lot: ${esc(ev.lot_number || 'N/A')} ·
                  Team: <strong>${esc(ev.person_or_team || 'N/A')}</strong> ·
                  Loc: ${esc(ev.destination_location || ev.source_location || 'N/A')}
                </div>
                ${ev.reason ? `<div class="item-sub" style="font-style:italic">Reason: ${esc(ev.reason)}</div>` : ''}
                ${ev.notes ? `<div class="item-sub">Notes: ${esc(ev.notes)}</div>` : ''}
                <div class="item-sub mono" style="margin-top:4px">
                  By: ${esc(ev.recorded_by)} · ${ev.received_by ? `Received by: ${esc(ev.received_by)} · ` : ''} Event: ${esc(ev.event_id)} · OpID: ${esc(ev.operation_id)}
                </div>
              </div>
              <div class="qty-box">
                <div class="qty-num" style="color:${b.color}">${ev.quantity}</div>
                <div class="qty-unit">${esc(ev.stock_unit)}</div>
              </div>
            </div>
            ${ev.event_type !== 'correction_reversal' && !isReversed ? `
              <div style="margin-top:10px; padding-top:8px; border-top:1px solid var(--line)">
                <button class="btn btn-ghost btn-sm text-danger" data-reverse-id="${esc(ev.event_id)}">Audit Correction / Reversal ↺</button>
              </div>
            ` : ''}
          </div>
        `;
      }).join('') + `</div>`;

      listEl.querySelectorAll('[data-reverse-id]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const ev = events.find((x) => x.event_id === btn.dataset.reverseId);
          if (ev) openReversalModal(ev);
        });
      });
    }

    main.querySelectorAll('[data-hist-type]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.histTypeFilter = btn.dataset.histType;
        renderHistory(main);
      });
    });
    searchEl.addEventListener('input', () => {
      state.histSearch = searchEl.value;
      loadEvents();
    });
    main.querySelector('#hist-export-btn').addEventListener('click', () => {
      if (showLog) return runCsvExport('custody');
      runCsvExport('history', { eventType: state.histTypeFilter || undefined });
    });

    await loadEvents();
  }

  // =========================================================================
  // 7. SCAN / ADD MEDICATION SCREEN (USB SCANNER + WEBCAM + OPENFDA + MANUAL)
  // =========================================================================
  async function renderScan(main) {
    if (state.scanMode === 'form' && state.scanDrug) {
      renderScanSaveForm(main);
      return;
    }

    main.innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">Scan or Add Medication</h1>
          <p class="page-subtitle">Scan locally developed QR codes &amp; barcodes (offline), query FDA NDCs (online or bundled offline database), or add manually</p>
        </div>
        <div class="btn-row">
          <button class="btn btn-outline" id="scan-manage-local-btn">🏷️ Local QR / Barcodes</button>
          <button class="btn btn-primary" id="scan-add-manual-btn">+ Add Manually (Offline)</button>
        </div>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="section-title" style="margin-top:0">Local QR / Barcode &amp; FDA NDC Lookup</div>
          <p class="item-sub" style="margin-bottom:12px">
            Scan with your Toughpad/USB barcode reader or type any locally registered QR code, custom barcode, or NDC. Checks your local offline registry first, then openFDA (online), then the bundled offline FDA NDC database when there is no internet.
          </p>
          <div class="toolbar">
            <input type="text" class="input" style="flex:1; font-size:15px; font-weight:600" id="scan-barcode-input" placeholder="Scan QR code, custom barcode, or NDC..." autocomplete="off" />
            <button class="btn btn-primary" id="scan-lookup-btn">Look Up</button>
          </div>
          <div id="scan-lookup-status"></div>

          <div style="margin-top:16px; padding-top:14px; border-top:1px solid var(--line)">
            <div class="item-sub">
              <strong>Hardware &amp; Toughpad Scanners:</strong> Supports built-in 1D/2D Honeywell/USB/Bluetooth barcode readers in keyboard-wedge mode (Enter suffix), UPC-A ("3" + 10-digit NDC), EAN-13, and 8–11 digit NDCs.
              If offline or package has no scannable NDC, tap <strong>Add Manually</strong>.
            </div>
          </div>
        </div>

        <div class="card">
          <div class="section-title" style="margin-top:0">
            <span>Live Webcam Barcode Scanner</span>
            <div class="btn-row">
              <button class="btn btn-outline btn-sm" id="webcam-toggle-btn">${state.webcamActive ? 'Stop Camera' : 'Start Camera'}</button>
            </div>
          </div>
          <div class="field" id="webcam-device-row" style="display:none">
            <select class="select" id="webcam-device-select"></select>
          </div>
          <div class="webcam-box" id="webcam-box">
            <div class="webcam-placeholder" id="webcam-placeholder">
              Click <strong>Start Camera</strong> to scan UPC, EAN, Code 128, Code 39, DataMatrix, or QR barcodes via your Windows webcam.
            </div>
            <video id="webcam-video" class="hidden" muted playsinline></video>
            <div id="webcam-reticle" class="webcam-reticle hidden"></div>
          </div>
          <div class="item-sub" id="webcam-status" style="margin-top:8px"></div>
        </div>
      </div>
    `;

    const inputEl = main.querySelector('#scan-barcode-input');
    const statusEl = main.querySelector('#scan-lookup-status');
    const lookupBtn = main.querySelector('#scan-lookup-btn');

    inputEl.focus();

    async function doLookup(rawCode, shown = rawCode) {
      const code = String(rawCode || '').trim();
      if (!code) {
        showToast('Enter or scan a barcode or NDC first.', 'warn');
        return;
      }
      if (await api.member.isIdBarcode(code)) {
        // Never show or look up what an ID barcode holds
        inputEl.value = '';
        statusEl.innerHTML = '<div class="banner banner-warn">This is an ID card, not a medication. To sign in, use the button in the top bar.</div>';
        return;
      }
      inputEl.value = shown;
      lookupBtn.disabled = true;
      statusEl.innerHTML = `<div class="banner">Looking up <span class="mono"><strong>${esc(code)}</strong></span> against the FDA NDC directory (online, then offline)…</div>`;
      try {
        const res = await api.meds.lookupBarcode(code);
        if (!inputEl.isConnected) return; // the user has moved to another screen
        if (state.webcamActive) {
          stopWebcam();
          showCamera(false);
          camStatusEl.textContent = 'Camera stopped.';
        }
        if (res.found && res.drug) {
          state.scanDrug = {
            ...res.drug,
            manual: false,
            lookupSource: res.source || 'fda',
            localCode: res.localCode || null,
            linkedMed: res.existing || null,
          };
          state.scanForm = {
            quantity: '1',
            stock_unit: res.drug.stock_unit || (res.existing && res.existing.stock_unit) || res.inferredUnit || 'tablets',
            lot_number: res.drug.lot_number || (res.existing && res.existing.lot_number) || '',
            expiry_date: res.drug.expiry_date || (res.existing && res.existing.expiry_date) || '',
            location: res.drug.location || (res.existing && res.existing.location) || '',
            notes: res.drug.notes || '',
          };
          state.scanMode = 'form';
          renderScan(main);
        } else {
          statusEl.innerHTML = `
            <div class="banner banner-warn">
              No local code or FDA NDC match found for <span class="mono"><strong>${esc(code)}</strong></span>.
              <div class="btn-row" style="margin-top:10px">
                <button class="btn btn-primary btn-sm" id="scan-register-local">🏷️ Register as Local QR / Barcode</button>
                <button class="btn btn-outline btn-sm" id="scan-fallback-manual">Add "${esc(code)}" Manually to Stock</button>
              </div>
            </div>
          `;
          statusEl.querySelector('#scan-register-local').addEventListener('click', () => {
            openLocalCodeEditorModal({ code_value: code, code_type: 'qr' }, () => {
              showToast(`Local code "${code}" ready to scan anytime.`, 'ok');
            });
          });
          statusEl.querySelector('#scan-fallback-manual').addEventListener('click', () => {
            openManualDrugForm(main, code);
          });
        }
      } catch (err) {
        statusEl.innerHTML = `
          <div class="banner banner-danger">
            Lookup error: ${esc(err.message)} (offline or API unavailable).
            <div class="btn-row" style="margin-top:10px">
              <button class="btn btn-primary btn-sm" id="scan-offline-register">🏷️ Register as Local QR / Barcode</button>
              <button class="btn btn-outline btn-sm" id="scan-offline-manual">Add "${esc(code)}" Manually Offline</button>
            </div>
          </div>
        `;
        statusEl.querySelector('#scan-offline-register').addEventListener('click', () => {
          openLocalCodeEditorModal({ code_value: code, code_type: 'qr' });
        });
        statusEl.querySelector('#scan-offline-manual').addEventListener('click', () => {
          openManualDrugForm(main, code);
        });
      } finally {
        lookupBtn.disabled = false;
      }
    }

    lookupBtn.addEventListener('click', () => doLookup(inputEl.value));
    state.applyScanToScreen = (scan) => {
      return doLookup(scan.code, scan.ndc || scan.code);
    };
    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        doLookup(inputEl.value);
      }
    });

    main.querySelector('#scan-add-manual-btn').addEventListener('click', () => {
      stopWebcam();
      openManualDrugForm(main, inputEl.value.trim());
    });
    main.querySelector('#scan-manage-local-btn').addEventListener('click', () => {
      stopWebcam();
      state.invSubTab = 'localcodes';
      navigate('inv');
    });

    // Webcam scanner wiring
    const toggleBtn = main.querySelector('#webcam-toggle-btn');
    const videoEl = main.querySelector('#webcam-video');
    const placeholderEl = main.querySelector('#webcam-placeholder');
    const reticleEl = main.querySelector('#webcam-reticle');
    const camStatusEl = main.querySelector('#webcam-status');
    const deviceRow = main.querySelector('#webcam-device-row');
    const deviceSelect = main.querySelector('#webcam-device-select');

    function showCamera(on) {
      toggleBtn.textContent = on ? 'Stop Camera' : 'Start Camera';
      placeholderEl.classList.toggle('hidden', on);
      videoEl.classList.toggle('hidden', !on);
      reticleEl.classList.toggle('hidden', !on);
    }

    async function startWebcam() {
      stopWebcam();
      state.webcamActive = true;
      showCamera(true);
      camStatusEl.textContent = 'Starting camera…';
      const controls = window.BarcodeCamera.start({
        video: videoEl,
        deviceId: state.webcamDeviceId,
        onStatus: (message) => { camStatusEl.textContent = message; },
        onRead: (text) => {
          stopWebcam();
          showCamera(false);
          camStatusEl.textContent = 'Barcode read.';
          doLookup(text);
          return true;
        },
      });
      state.webcamControls = controls;
      try {
        const camera = await controls.started;
        if (!camera || state.webcamControls !== controls || camera.cameras.length < 2) return;
        deviceRow.style.display = 'block';
        deviceSelect.innerHTML = camera.cameras.map((d, i) =>
          `<option value="${esc(d.deviceId)}" ${d.deviceId === camera.deviceId ? 'selected' : ''}>${esc(d.label || `Camera ${i + 1}`)}</option>`
        ).join('');
      } catch (err) {
        if (state.webcamControls !== controls) return;
        stopWebcam();
        state.webcamDeviceId = '';
        showCamera(false);
        camStatusEl.textContent = `${err.message} You can also use the phone or a USB scanner, or type the number.`;
      }
    }

    toggleBtn.addEventListener('click', () => {
      if (state.webcamActive) {
        stopWebcam();
        showCamera(false);
        camStatusEl.textContent = 'Camera stopped.';
      } else {
        startWebcam();
      }
    });

    deviceSelect.addEventListener('change', () => {
      state.webcamDeviceId = deviceSelect.value;
      if (state.webcamActive) startWebcam();
    });
  }

  function openManualDrugForm(main, prefillCode = '') {
    state.scanDrug = {
      ndc: prefillCode,
      barcode: prefillCode,
      brand_name: '',
      generic_name: '',
      strength: '',
      dosage_form: '',
      route: '',
      labeler: '',
      package_description: '',
      manual: true,
    };
    state.scanForm = {
      quantity: '1',
      stock_unit: 'tablets',
      lot_number: '',
      expiry_date: '',
      location: '',
      notes: '',
    };
    state.scanMode = 'form';
    renderScan(main);
  }

  function renderScanSaveForm(main) {
    const d = state.scanDrug;
    const f = state.scanForm;
    main.innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">${d.manual ? 'Add Medication Manually' : 'Confirm FDA Medication Record'}</h1>
          <p class="page-subtitle">Verify drug details and enter physical lot, quantity, and storage location</p>
        </div>
        <button class="btn btn-ghost" id="scan-form-cancel">← Back to Scanner</button>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="section-title" style="margin-top:0">Medication Identification</div>
          ${d.manual ? `
            <div class="field-row">
              <div class="field">
                <label class="label" for="drug-brand">Brand Name *</label>
                <input type="text" class="input" id="drug-brand" value="${esc(d.brand_name)}" placeholder="e.g. Amoxicillin" />
              </div>
              <div class="field">
                <label class="label" for="drug-generic">Generic Name</label>
                <input type="text" class="input" id="drug-generic" value="${esc(d.generic_name)}" placeholder="e.g. Amoxicillin Trihydrate" />
              </div>
            </div>
            <div class="field-row">
              <div class="field">
                <label class="label" for="drug-ndc">NDC *</label>
                <input type="text" class="input mono" id="drug-ndc" value="${esc(d.ndc)}" placeholder="e.g. 0002-3227-30" />
              </div>
              <div class="field">
                <label class="label" for="drug-barcode">Barcode</label>
                <input type="text" class="input mono" id="drug-barcode" value="${esc(d.barcode)}" placeholder="Optional UPC/EAN/GS1" />
              </div>
            </div>
            <div class="field-row">
              <div class="field">
                <label class="label" for="drug-strength">Strength</label>
                <input type="text" class="input" id="drug-strength" value="${esc(d.strength)}" placeholder="e.g. 500 mg" />
              </div>
              <div class="field">
                <label class="label" for="drug-form">Dosage Form</label>
                <input type="text" class="input" id="drug-form" value="${esc(d.dosage_form)}" placeholder="e.g. TABLET, VIAL, CAPSULE" />
              </div>
            </div>
            <div class="field-row">
              <div class="field">
                <label class="label" for="drug-route">Route</label>
                <input type="text" class="input" id="drug-route" value="${esc(d.route)}" placeholder="e.g. ORAL, IV" />
              </div>
              <div class="field">
                <label class="label" for="drug-labeler">Manufacturer / Labeler</label>
                <input type="text" class="input" id="drug-labeler" value="${esc(d.labeler)}" />
              </div>
            </div>
          ` : `
            <div class="banner banner-ok">
              ${d.lookupSource === 'local_code'
                ? '🏷️ Matched from Local QR / Barcode Registry (Offline)'
                : (d.lookupSource === 'local_inventory'
                  ? '📦 Matched from Local Inventory (Offline)'
                  : (d.lookupSource === 'fda_offline'
                    ? `💾 Matched from Offline FDA NDC Database (no internet${state.appInfo && state.appInfo.offlineFda ? ` · data as of ${esc(state.appInfo.offlineFda.lastUpdated)}` : ''})`
                    : '✓ Matched via openFDA NDC Directory'))}
            </div>
            <div class="item-title" style="font-size:20px; margin-bottom:6px">${esc(d.brand_name || d.generic_name || d.ndc)}</div>
            <div class="item-sub"><strong>Generic:</strong> ${esc(d.generic_name || '—')}</div>
            <div class="item-sub"><strong>Strength:</strong> ${esc(d.strength || '—')}</div>
            <div class="item-sub"><strong>Dosage Form:</strong> ${esc(d.dosage_form || '—')} ${d.route ? `· ${esc(d.route)}` : ''}</div>
            <div class="item-sub"><strong>Labeler:</strong> ${esc(d.labeler || '—')}</div>
            ${d.package_description ? `<div class="item-sub"><strong>Package:</strong> ${esc(d.package_description)}</div>` : ''}
            <div class="item-sub mono" style="margin-top:8px">NDC: ${esc(d.ndc)} · Code: ${esc(d.barcode || '—')}</div>
            ${d.linkedMed ? `
              <div class="banner" style="margin-top:12px; margin-bottom:0">
                Linked in-stock lot: <strong>${d.linkedMed.quantity} ${esc(d.linkedMed.stock_unit)}</strong> available (Lot ${esc(d.linkedMed.lot_number || 'N/A')}).
                <div style="margin-top:8px">
                  <button class="btn btn-primary btn-sm" id="scan-quick-checkout-btn">Check Out This Lot →</button>
                </div>
              </div>
            ` : ''}
          `}
        </div>

        <div class="card">
          <div class="section-title" style="margin-top:0">Stock &amp; Lot Details</div>
          <div class="field-row">
            <div class="field">
              <label class="label" for="form-qty">Initial Available Quantity *</label>
              <input type="number" min="0" step="1" class="input input-lg" id="form-qty" value="${esc(f.quantity)}" />
            </div>
            <div class="field">
              <label class="label" for="form-unit">Stock Unit *</label>
              <input type="text" class="input" id="form-unit" value="${esc(f.stock_unit)}" placeholder="tablets, vials, mL, bottles..." />
            </div>
          </div>
          <div class="field-row">
            <div class="field">
              <label class="label" for="form-lot">Lot Number</label>
              <input type="text" class="input" id="form-lot" value="${esc(f.lot_number)}" placeholder="e.g. LOT-2026-A1" />
            </div>
            <div class="field">
              <label class="label" for="form-exp">Expiry Date (YYYY-MM-DD)</label>
              <input type="date" class="input" id="form-exp" value="${esc(f.expiry_date)}" />
            </div>
          </div>
          <div class="field">
            <label class="label" for="form-loc">Storage Location</label>
            <input type="text" class="input" id="form-loc" value="${esc(f.location)}" placeholder="e.g. Cabinet A / Shelf 2" />
          </div>
          <div class="field">
            <label class="label" for="form-notes">Notes (No PHI / PII)</label>
            <textarea class="textarea" id="form-notes" placeholder="Storage handling or receiving notes...">${esc(f.notes)}</textarea>
          </div>
          ${d.manual ? `
            <label class="checkbox-row">
              <input type="checkbox" id="form-save-local-code" checked />
              <span>Also save Barcode / QR Code in Local Code Registry (offline lookup)</span>
            </label>
          ` : ''}
          <div class="btn-row" style="margin-top:16px">
            <button class="btn btn-primary" style="flex:1" id="scan-save-btn">Save to Inventory</button>
            <button class="btn btn-outline" id="scan-reset-btn">Cancel</button>
          </div>
        </div>
      </div>
    `;

    const cancelFn = () => {
      state.scanMode = 'lookup';
      state.scanDrug = null;
      state.scanForm = null;
      renderScan(main);
    };

    main.querySelector('#scan-form-cancel').addEventListener('click', cancelFn);
    main.querySelector('#scan-reset-btn').addEventListener('click', cancelFn);

    const quickCoBtn = main.querySelector('#scan-quick-checkout-btn');
    if (quickCoBtn && d.linkedMed) {
      quickCoBtn.addEventListener('click', () => {
        state.coSelectedMed = d.linkedMed;
        state.coSearch = d.linkedMed.brand_name || d.linkedMed.ndc || '';
        state.scanMode = 'lookup';
        state.scanDrug = null;
        navigate('checkout');
      });
    }

    main.querySelector('#scan-save-btn').addEventListener('click', async () => {
      const payload = {
        ...d,
        quantity: parseInt(main.querySelector('#form-qty').value, 10),
        stock_unit: main.querySelector('#form-unit').value.trim() || 'tablets',
        lot_number: main.querySelector('#form-lot').value.trim(),
        expiry_date: main.querySelector('#form-exp').value.trim(),
        location: main.querySelector('#form-loc').value.trim(),
        notes: main.querySelector('#form-notes').value.trim(),
      };
      if (d.manual) {
        payload.brand_name = main.querySelector('#drug-brand').value.trim();
        payload.generic_name = main.querySelector('#drug-generic').value.trim();
        payload.ndc = main.querySelector('#drug-ndc').value.trim();
        payload.barcode = main.querySelector('#drug-barcode').value.trim();
        payload.strength = main.querySelector('#drug-strength').value.trim();
        payload.dosage_form = main.querySelector('#drug-form').value.trim();
        payload.route = main.querySelector('#drug-route').value.trim();
        payload.labeler = main.querySelector('#drug-labeler').value.trim();
      }

      if (Number.isNaN(payload.quantity) || payload.quantity < 0) {
        return showToast('Please enter a non-negative whole integer quantity.', 'warn');
      }

      try {
        const savedMed = await api.meds.add(payload);
        const saveLocalCb = main.querySelector('#form-save-local-code');
        const customCode = (payload.barcode || '').trim();
        if (d.manual && saveLocalCb && saveLocalCb.checked && customCode) {
          await api.codes.save({
            code_value: customCode,
            code_type: /^[0-9A-Za-z-]+$/.test(customCode) && customCode.length <= 24 ? 'barcode' : 'qr',
            label: payload.brand_name || payload.generic_name || customCode,
            medication_id: savedMed.id,
            brand_name: payload.brand_name,
            generic_name: payload.generic_name,
            ndc: payload.ndc,
            strength: payload.strength,
            dosage_form: payload.dosage_form,
            route: payload.route,
            labeler: payload.labeler,
            stock_unit: payload.stock_unit,
            lot_number: payload.lot_number,
            expiry_date: payload.expiry_date,
            location: payload.location,
            notes: payload.notes,
          });
        }
        showToast(`${payload.brand_name || payload.generic_name || payload.ndc} added to inventory.`, 'ok');
        state.scanMode = 'lookup';
        state.scanDrug = null;
        state.scanForm = null;
        state.invSubTab = 'onhand';
        await navigate('inv');
      } catch (err) {
        showToast(`Could not save medication: ${err.message}`, 'error');
      }
    });
  }

  // ---------------- Boot ----------------
  async function init() {
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.tab === 'return') {
          state.preselectedCheckoutId = null;
        }
        navigate(btn.dataset.tab);
      });
    });

    document.getElementById('btn-global-refresh').addEventListener('click', async () => {
      await renderActiveScreen();
      await refreshBadges();
      showToast('Inventory balances refreshed.', 'info');
    });

    document.getElementById('btn-backup-db').addEventListener('click', runBackupDb);
    document.getElementById('btn-db-location').addEventListener('click', openStorageSettingsModal);
    document.getElementById('btn-about-developer').addEventListener('click', openAboutDeveloperModal);
    document.getElementById('btn-sidebar-about').addEventListener('click', openAboutDeveloperModal);

    document.getElementById('btn-member').addEventListener('click', openMemberMenu);
    api.onMemberCard((person) => { if (onPhoneCard) onPhoneCard(person); });
    api.onReaderStatus((message) => { if (onReaderStatus) onReaderStatus(message); });
    api.onMemberChanged((member) => {
      if (state.member && !member) showToast('Signed out. Scan an ID to sign in.', 'info');
      setMember(member);
    });
    let lastTouch = 0;
    for (const type of ['pointerdown', 'keydown']) {
      window.addEventListener(type, () => {
        if (Date.now() - lastTouch < 20000) return;
        lastTouch = Date.now();
        api.member.touch();
      }, true);
    }

    document.getElementById('btn-phone-scanner').addEventListener('click', openScannerModal);
    api.onMenuScanner(openScannerModal);
    refreshScannerDot();
    let scanQueue = Promise.resolve(); // one scan at a time, in arrival order
    api.onScanReceived((scan) => {
      scanQueue = scanQueue.then(() => handlePhoneScan(scan)).catch((err) => showToast(`Scan failed: ${err.message}`, 'error'));
    });

    // Wire native Windows menu shortcuts
    api.onMenuNavigate((tab) => navigate(tab));
    api.onMenuExport((type) => runCsvExport(type));
    api.onMenuBackup(() => runBackupDb());
    if (api.onMenuAbout) api.onMenuAbout(() => openAboutDeveloperModal());
    if (api.onMenuStorage) api.onMenuStorage(() => openStorageSettingsModal());

    // Keep Toughpad / USB keyboard-wedge barcode scanners capturing reliably on Scan tab
    window.addEventListener('keydown', (e) => {
      if (state.tab !== 'scan' || state.scanMode !== 'lookup' || currentModalClose) return;
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      const tag = document.activeElement && document.activeElement.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key.length === 1 && /[0-9A-Za-z-]/.test(e.key)) {
        const inputEl = document.getElementById('scan-barcode-input');
        if (inputEl) inputEl.focus();
      }
    });

    try {
      state.appInfo = await api.app.info();
      updateDbHeaderChip();
    } catch {}

    setMember(await api.member.current());
    await navigate('dash');
    if (!state.member) openSignIn();
  }

  init();
})();
