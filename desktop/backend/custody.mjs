import { isIdBarcode, memberLabel, parseIdCard } from '../core/idcard.js';

export const IDLE_LIMIT_MS = 15 * 60 * 1000;

const text = (v, max) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, max);

/** "lot A1 → B2; expires 2029-01-01 → none" for the fields that differ, or '' when none do. */
export function describeChanges(before, after, fields) {
  const show = (v) => text(v, 100) || 'none';
  return Object.entries(fields)
    .filter(([key]) => String(before[key] ?? '') !== String(after[key] ?? ''))
    .map(([key, label]) => `${label} ${show(before[key])} → ${show(after[key])}`)
    .join('; ');
}

/**
 * Who is using the app, and the log of what they did. Lives in the main process so the window cannot
 * change stock without a signed-in member or present a typed name as a scanned one.
 * getDb is read late because the database is replaced when the storage folder changes.
 */
export function createCustody({ getDb, now = Date.now, onChange = () => {} }) {
  let member = null;
  let lastActive = 0;
  let waiting = false; // an ID dialog is open, so a phone may send a card
  let card = null; // last card read for that dialog

  async function log(action, detail = '', who = member, db = getDb()) {
    await db.runAsync(
      'INSERT INTO custody_log (action, detail, member_name, member_rank, id_last4, method) VALUES (?, ?, ?, ?, ?, ?)',
      [action, detail, who.name, who.rank, who.id_last4, who.method]
    );
  }

  // The card's details apply only while the name is still the one that was read from it
  function identify(typedName) {
    const name = text(typedName, 80).toUpperCase();
    if (card && card.name === name) return card;
    if (!/^[A-Z][A-Z '.,-]{2,}$/.test(name)) throw new Error('Scan an ID, or type the last and first name.');
    return { name, rank: '', id_last4: '', method: 'typed' };
  }

  const view = (m) => m && { ...m, label: memberLabel(m) };

  const custody = {
    current: () => view(member),
    isIdBarcode,
    describeChanges,

    openDialog() { waiting = true; card = null; },
    closeDialog() { waiting = false; card = null; },

    // Barcode text from this computer's camera. It is parsed and dropped.
    readCard(raw) {
      card = { ...parseIdCard(raw), method: 'camera' };
      return view(card);
    },

    // Name fields already taken from the chip of a card in this computer's reader
    receiveFromChip(person) {
      if (!waiting) return null;
      card = { ...person, method: 'chip' };
      return view(card);
    },

    // Name fields from the phone, which reads the barcode itself. Null when nobody asked for a card.
    receiveFromPhone(payload) {
      if (!waiting) return null;
      const name = text(payload.name, 80).toUpperCase();
      if (!/^[A-Z][A-Z '.-]*, [A-Z][A-Z '.-]*$/.test(name)) throw new Error('The ID name is missing.');
      const last4 = text(payload.id_last4, 4);
      card = {
        card: text(payload.card, 30),
        name,
        rank: text(payload.rank, 6).toUpperCase(),
        id_last4: /^[A-Z0-9]{4}$/i.test(last4) ? last4 : '',
        method: payload.read === 'text' ? 'phone_text' : 'phone', // text: the printed name, not the barcode
      };
      return view(card);
    },

    async signIn(name) {
      const who = identify(name);
      if (member) await custody.signOut('sign_out');
      await log('sign_in', who.card || '', who);
      member = who;
      lastActive = now();
      onChange(view(member));
      return view(member);
    },

    async signOut(action = 'sign_out') {
      if (!member) return null;
      const who = member;
      member = null;
      onChange(null);
      await log(action, '', who);
      return null;
    },

    // Someone other than the signed-in member taking the medication
    recipient: (name) => view(identify(name)),

    // Activity extends a session but never revives one that ran out, e.g. while the laptop was asleep
    async touch() {
      await custody.checkIdle();
      if (member) lastActive = now();
    },

    async checkIdle() {
      if (member && now() - lastActive >= IDLE_LIMIT_MS) await custody.signOut('auto_sign_out');
    },

    /** The signed-in member's ledger name. Throws when a change is attempted without one. */
    async requireLabel() {
      await custody.checkIdle();
      if (!member) throw new Error('Sign in with your ID first.');
      lastActive = now();
      return memberLabel(member);
    },

    // Stock and saved-barcode edits have no ledger event, so they are recorded here
    // Pass the transaction when the change and its entry must be saved together.
    async recordEdit(action, detail, tx) { await log(action, detail, member, tx); },

    list: (search = '') => {
      const q = `%${String(search).trim()}%`;
      return getDb().getAllAsync(
        `SELECT * FROM custody_log WHERE member_name LIKE ? OR action LIKE ? OR detail LIKE ? ORDER BY id DESC LIMIT 5000`,
        [q, q, q]
      );
    },
  };
  return custody;
}
