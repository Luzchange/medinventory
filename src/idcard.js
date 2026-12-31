// Reads a name from the PDF417 barcode on an ID card.
//
// These barcodes also hold a birth date and, on older CACs, the SSN. Only the fields returned here may
// leave this file: never log, store or send the raw barcode text.
//
// CAC (front of card): DMDC technical bulletin "Implementation of SSN Removal from DoD ID Card Barcodes", Dec 2011.

const NAME = /^[A-Z][A-Z '.-]*$/;
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

const clean = (v) => String(v || '').replace(/\s+/g, ' ').trim().toUpperCase();

function build(card, { last, first, middle, rank = '', number = '', expires = '' }) {
  const [l, f, m] = [clean(last), clean(first), clean(middle)];
  if (!NAME.test(l) || !NAME.test(f)) return null;
  return {
    card,
    name: `${l}, ${f}${NAME.test(m) ? ` ${m}` : ''}`,
    rank: clean(rank),
    id_last4: number.length >= 4 ? number.slice(-4) : '',
    expires,
  };
}

function parseCac(text) {
  // 88 characters, plus a middle initial in newer versions. DMDC announced further changes for October 2017
  // without publishing them, so an unknown version is accepted as long as every field below still makes sense.
  if (text.length < 88 || text.length > 120 || !/^[0-9A-Z][0-9A-V]{6}[A-Z][0-9A-V]{7}/.test(text)) return null;
  const dodId = parseInt(text.slice(8, 15), 32);
  const expiry = text.slice(83, 87);
  if (!dodId || dodId > 9999999999 || !/^[0-9A-V]{4}$/.test(expiry)) return null;
  const expires = new Date(Date.UTC(1000, 0, 1) + parseInt(expiry, 32) * 86400000).toISOString().slice(0, 10);
  if (!/^20/.test(expires)) return null;
  return build('CAC', {
    first: text.slice(15, 35),
    last: text.slice(35, 61),
    middle: text.slice(88, 89),
    rank: text.slice(69, 75),
    number: String(dodId).padStart(10, '0'),
    expires,
  });
}

// Retiree, reserve and dependent cards (back of card). The number in this layout is not the DoD ID, so it is not kept.
function parseUniformedServices(text) {
  if (!/^ID(US|CV)/.test(text)) return null;
  const m = text.slice(5, 42).match(/[01]([A-Z][A-Z '.-]*),\s*([A-Z][A-Z '.-]*)/);
  if (!m) return null;
  const pairs = [...text.matchAll(/\d{4}[A-Z]{3}\d{2}(?:(\d{4})([A-Z]{3})(\d{2})|INDEF)/g)];
  const [, year, month, day] = pairs.length ? pairs[pairs.length - 1] : [];
  const mm = MONTHS.indexOf(month) + 1;
  return build('Uniformed Services ID', {
    last: m[1],
    first: m[2],
    expires: mm ? `${year}-${String(mm).padStart(2, '0')}-${day}` : '',
  });
}

// Driver's licenses and state IDs (back of card)
function parseAamva(text) {
  if (!/^@[\s\S]{0,12}(ANSI |AAMVA)/.test(text)) return null;
  const field = (code) => {
    const m = text.match(new RegExp(`(?:[\\n\\r]|DL|ID)${code}([^\\n\\r]*)`));
    return m && !/^(NONE|UNAVL)$/i.test(m[1].trim()) ? m[1].trim() : '';
  };
  const [last, first, middle] = field('DCS')
    ? [field('DCS'), field('DAC') || field('DCT').split(/[ ,]/)[0], field('DAD')]
    : field('DAA').split(',');
  const d = field('DBA');
  const expires = !/^\d{8}$/.test(d) ? '' : /^(19|20)\d\d(0[1-9]|1[0-2])/.test(d)
    ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}`
    : `${d.slice(4)}-${d.slice(0, 2)}-${d.slice(2, 4)}`;
  return build('State ID', { last, first, middle, number: field('DAQ'), expires });
}

/** True for any barcode found on an ID card, front or back. Medication lookups must refuse these: they hold personal data. */
export function isIdBarcode(raw) {
  const text = String(raw || '').trim();
  if (/^ID(US|CV)/.test(text) || /^@[\s\S]{0,12}(ANSI |AAMVA)/.test(text)) return true;
  // CAC: 88 or more characters on the front, or 18 on the back. Both start with the same coded person and DoD ID numbers.
  if (!(text.length === 18 || (text.length >= 88 && text.length <= 120))) return false;
  if (!/^[0-9A-Z][0-9A-V]{6}[A-Z][0-9A-V]{7}[A-Z]/i.test(text)) return false;
  const dodId = parseInt(text.slice(8, 15), 32);
  return dodId >= 1e9 && dodId <= 9999999999;
}

/** { card, name, rank, id_last4 } for a readable, unexpired card. Throws a message fit for the operator otherwise. */
export function parseIdCard(raw, today = new Date().toISOString().slice(0, 10)) {
  const text = String(raw || '').replace(/[\r\n]+$/, '');
  const found = parseCac(text) || parseUniformedServices(text) || parseAamva(text);
  if (!found) throw new Error('This is not an ID barcode the app can read. Type the name instead.');
  const { expires, ...identity } = found;
  if (expires && expires < today) throw new Error(`This ID expired on ${expires}.`);
  return identity;
}

/** How a person appears in the ledger, e.g. "PVT SMITH, JOHN H (ID …3413)". Typed names are marked as such. */
export function memberLabel({ name, rank, id_last4, method }) {
  const who = `${rank ? `${rank} ` : ''}${name}`;
  if (method === 'phone_nfc_typed') return `${who} (tapped ID${id_last4 ? ` …${id_last4}` : ''}, name not checked against it)`;
  if (method === 'phone_text') return `${who} (printed name, barcode not read)`;
  return method === 'typed' ? `${who} (typed, ID not scanned)` : id_last4 ? `${who} (ID …${id_last4})` : who;
}
