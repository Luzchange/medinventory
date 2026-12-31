// Reads a name from the chip of a CAC in a USB or built-in card reader, through the Windows smart card service.
//
// Only certificates that the card gives out without a PIN are read (NIST SP 800-73, PIV "always" read rule).
// No PIN is asked for or sent. The full DoD ID number in the certificate stays in this file.
import { X509Certificate } from 'node:crypto';
import { createRequire } from 'node:module';
import { gunzipSync } from 'node:zlib';

const PRESENT = 0x20;
const SELECT_PIV = Buffer.from('00A4040009A00000030800001000', 'hex');
const CERTIFICATES = ['5FC105', '5FC10A', '5FC10B']; // sign-in, signature, encryption: all carry the holder's name
const NAME = /^[A-Z][A-Z '-]*$/;

/** One BER-TLV value by tag, or null. */
function tlv(data, wanted) {
  let i = 0;
  while (i + 2 <= data.length) {
    const tag = data[i];
    let length = data[i + 1];
    i += 2;
    if (length > 0x80) {
      const n = length & 0x7f;
      if (n > 3 || i + n > data.length) return null;
      length = data.readUIntBE(i, n);
      i += n;
    }
    if (i + length > data.length) return null;
    if (tag === wanted) return data.subarray(i, i + length);
    i += length;
  }
  return null;
}

/** The member named in a DoD certificate, e.g. CN=SMITH.JOHN.HENRY.1023423413. Middle initial only, as on the barcode. */
export function parseCertificate({ subject, validTo }, now = Date.now()) {
  const field = (key) => String(subject).split('\n').find((line) => line.startsWith(`${key}=`))?.slice(key.length + 1) || '';
  const parts = field('CN').toUpperCase().split('.').map((p) => p.trim());
  const number = parts.pop() || '';
  const [last = '', first = '', middle = ''] = parts;
  if (field('O') !== 'U.S. Government' || !/^\d{10}(\d{6})?$/.test(number) || !NAME.test(last) || !NAME.test(first)) return null;
  if (!(Date.parse(validTo) > now)) throw new Error('The certificate on this card has expired.');
  return { card: 'CAC', name: `${last}, ${first}${NAME.test(middle) ? ` ${middle[0]}` : ''}`, rank: '', id_last4: number.slice(6, 10) };
}

/** `transmit` sends one command to the card and resolves to its reply. */
export async function readChip(transmit, { t0 = false, now = Date.now() } = {}) {
  // T=0 cards take no expected-length byte after command data
  async function command(apdu) {
    let reply = await transmit(t0 ? apdu : Buffer.concat([apdu, Buffer.from([0])]));
    const parts = [];
    for (let i = 0; i < 64; i += 1) {
      if (reply.length < 2) throw new Error('The card stopped answering.');
      const [sw1, sw2] = reply.subarray(-2);
      parts.push(reply.subarray(0, -2));
      if (sw1 === 0x61) reply = await transmit(Buffer.from([0x00, 0xC0, 0x00, 0x00, sw2]));
      else return sw1 === 0x90 ? Buffer.concat(parts) : null;
    }
    throw new Error('The card sent too much data.');
  }

  if (await command(SELECT_PIV)) {
    for (const id of CERTIFICATES) {
      const object = await command(Buffer.from(`00CB3FFF055C03${id}`, 'hex'));
      const body = object && tlv(object, 0x53);
      const der = body && tlv(body, 0x70);
      if (!der || !der.length) continue;
      let certificate;
      try {
        certificate = new X509Certificate(tlv(body, 0x71)?.[0] & 1 ? gunzipSync(der, { maxOutputLength: 65536 }) : der);
      } catch { continue; }
      const person = parseCertificate(certificate, now);
      if (person) return person;
    }
  }
  throw new Error('No name could be read from this card.');
}

/** The Windows smart card service, or null where it is missing. */
export function openWinscard() {
  if (process.platform !== 'win32') return null;
  let koffi;
  let lib;
  try {
    koffi = createRequire(import.meta.url)('koffi');
    lib = koffi.load('winscard.dll');
  } catch (err) {
    console.error('Card reader support did not load:', err.message);
    return null;
  }
  koffi.struct('CardReaderState', {
    szReader: 'const char16_t *', pvUserData: 'void *', dwCurrentState: 'uint32', dwEventState: 'uint32', cbAtr: 'uint32', rgbAtr: koffi.array('uint8', 36),
  });
  const bind = (signature) => {
    const fn = lib.func(signature);
    return (...args) => new Promise((resolve, reject) => fn.async(...args, (err, rc) => (err ? reject(err) : resolve(rc >>> 0))));
  };
  const establish = bind('int32 __stdcall SCardEstablishContext(uint32 scope, void *a, void *b, _Out_ uintptr_t *context)');
  const release = bind('int32 __stdcall SCardReleaseContext(uintptr_t context)');
  const list = bind('int32 __stdcall SCardListReadersW(uintptr_t context, void *groups, void *readers, _Inout_ uint32 *length)');
  const status = bind('int32 __stdcall SCardGetStatusChangeW(uintptr_t context, uint32 timeout, _Inout_ CardReaderState *states, uint32 count)');
  const connect = bind('int32 __stdcall SCardConnectW(uintptr_t context, const char16_t *reader, uint32 share, uint32 protocols, _Out_ uintptr_t *card, _Out_ uint32 *protocol)');
  const begin = bind('int32 __stdcall SCardBeginTransaction(uintptr_t card)');
  const end = bind('int32 __stdcall SCardEndTransaction(uintptr_t card, uint32 disposition)');
  const disconnect = bind('int32 __stdcall SCardDisconnect(uintptr_t card, uint32 disposition)');
  const send = bind('int32 __stdcall SCardTransmit(uintptr_t card, void *pci, void *data, uint32 length, void *recvPci, void *reply, _Inout_ uint32 *replyLength)');
  const check = (rc) => { if (rc) throw new Error(`The card reader reported error 0x${rc.toString(16)}.`); };

  async function withContext(fn) {
    const context = [0];
    if (await establish(2, null, null, context)) return null; // the service stops when no reader is connected
    try { return await fn(context[0]); } finally { await release(context[0]); }
  }

  return {
    /** [{ reader, present, inserted }]; `inserted` changes each time a card goes in or out. */
    readers: async () => await withContext(async (context) => {
      const buffer = Buffer.alloc(8192);
      const length = [4096];
      if (await list(context, null, buffer, length)) return [];
      const names = buffer.toString('utf16le', 0, length[0] * 2).split('\0').filter(Boolean);
      const found = [];
      for (const reader of names) {
        const states = [{ szReader: reader, pvUserData: null, dwCurrentState: 0, dwEventState: 0, cbAtr: 0, rgbAtr: new Array(36).fill(0) }];
        if (await status(context, 0, states, 1)) continue;
        const event = states[0].dwEventState;
        found.push({ reader, present: Boolean(event & PRESENT), inserted: event >>> 16 });
      }
      return found;
    }) || [],

    read: async (reader) => {
      const person = await withContext(async (context) => {
        const card = [0];
        const protocol = [0];
        check(await connect(context, reader, 2, 3, card, protocol)); // shared, so Windows and browsers can still use the card
        try {
          check(await begin(card[0]));
          try {
            const pci = Buffer.alloc(8);
            pci.writeUInt32LE(protocol[0], 0);
            pci.writeUInt32LE(8, 4);
            return await readChip(async (apdu) => {
              const reply = Buffer.alloc(4096);
              const length = [reply.length];
              check(await send(card[0], pci, apdu, apdu.length, null, reply, length));
              return reply.subarray(0, length[0]);
            }, { t0: protocol[0] === 1 });
          } finally { await end(card[0], 0); }
        } finally { await disconnect(card[0], 0); }
      });
      if (!person) throw new Error('The Windows smart card service is not running.');
      return person;
    },
  };
}

/**
 * Watches the readers while an ID window is open.
 * A card already in the reader counts only when `acceptPresent` is set: at check-out it belongs to the signed-in member.
 */
export function createChipWatcher({ readers, read, onCard, onStatus, interval = 700, hintAfter = 12000 }) {
  let run = 0;
  const errors = 'Take the card out and put it back, use another method, or type the name.';
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));

  return {
    stop() { run += 1; },
    start({ acceptPresent }) {
      run += 1;
      const mine = run;
      const seen = new Map(); // reader → the insertion already handled
      let first = true;
      let emptySince = 0;
      let shown = null;
      const say = (message) => { if (mine === run && message !== shown) { shown = message; onStatus(message); } };

      async function tick() {
        const found = await readers();
        if (mine !== run) return;
        const empty = found.length > 0 && !found.some((r) => r.present);
        if (!empty) emptySince = 0;
        else if (!emptySince) emptySince = Date.now();
        if (!found.length) say('No card reader found. Plug one in, or use the camera or phone.');
        else if (empty && Date.now() - emptySince >= hintAfter) say('The card reader has not detected a card. Push the CAC in firmly, chip end first. If it is already in, turn it over.');
        else if (empty) say('Card reader ready. Insert a CAC, chip end first, and leave it in. No PIN is needed.');
        for (const { reader, present, inserted } of found) {
          const old = first && !acceptPresent;
          if (!present || seen.get(reader) === inserted) continue;
          seen.set(reader, inserted);
          if (old) { say('The card already in the reader is not used. Insert the other member\'s card.'); continue; }
          say('Reading the card. Leave it in.');
          try {
            // Windows reads a new card at the same moment and can reset it, so a first failure is tried again
            const person = await read(reader).catch(async () => { await pause(interval); return read(reader); });
            if (mine !== run) return;
            say('Card read. You can take it out.');
            onCard(person);
          } catch (err) { say(`${err.message} ${errors}`); }
        }
        first = false;
      }

      (async () => {
        while (mine === run) {
          try { await tick(); } catch (err) { say(`${err.message} ${errors}`); }
          await pause(interval);
        }
      })();
    },
  };
}
