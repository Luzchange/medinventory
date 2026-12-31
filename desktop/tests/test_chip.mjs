// Reading a CAC chip: a pretend PIV card with a made-up member's certificate, and the rules for when a card counts.
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { createChipWatcher, openWinscard, parseCertificate, readChip } from '../backend/chip.mjs';
import { createCustody } from '../backend/custody.mjs';

// CN=SMITH.JOHN.HENRY.1023423413, O=U.S. Government; valid until 2081
const CERTIFICATE = Buffer.from('MIID0TCCArmgAwIBAgIUI+OnZDMBY8DF7ciVW1lNB4q3mY8wDQYJKoZIhvcNAQELBQAwdzELMAkGA1UEBhMCVVMxGDAWBgNVBAoMD1UuUy4gR292ZXJubWVudDEMMAoGA1UECwwDRG9EMQwwCgYDVQQLDANQS0kxDDAKBgNVBAsMA1VTQTEkMCIGA1UEAwwbU01JVEguSk9ITi5IRU5SWS4xMDIzNDIzNDEzMCAXDTI2MTIyODExMTgyM1oYDzIwODEwOTMwMTExODIzWjB3MQswCQYDVQQGEwJVUzEYMBYGA1UECgwPVS5TLiBHb3Zlcm5tZW50MQwwCgYDVQQLDANEb0QxDDAKBgNVBAsMA1BLSTEMMAoGA1UECwwDVVNBMSQwIgYDVQQDDBtTTUlUSC5KT0hOLkhFTlJZLjEwMjM0MjM0MTMwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQC2qyI/1jRnWTgd6EzqAnRbhOyX6KOJ3AFQijfkyux2YH6RG6j/U7/UJVLk6vWtxp1lZssydzLqE6y5YIn62ku+mvZ5Lf1hBVklmD031m3C0ahgaLy+1B4BIvV8N2B1TXgDeUy0tLXTfrjLYfSL6DbkQZuG5/f3LhtLMT+6K49/GieJVB603WpLuX53Akek75+FSrJd/HDdBCehJOdaqkeE6odjzfH+hdAXDFi6Ql1a+Ej4nmpgZD5Y+zULPuEBa/H852Z88t10afbzBS5SKRZVOnHUoBF+hn327vDE2NGZQrb/as8nGAITfUpMlabjJxW5YiPv5x4/BCkJFZq+8SrXAgMBAAGjUzBRMB0GA1UdDgQWBBQRp/7IIezSgeomQUAZb7XB4M0QSjAfBgNVHSMEGDAWgBQRp/7IIezSgeomQUAZb7XB4M0QSjAPBgNVHRMBAf8EBTADAQH/MA0GCSqGSIb3DQEBCwUAA4IBAQChzl/hgytwMCWWpE7I6IiEssMuErE4vmdwhgLyHIpAmKKZ9fXbna0DSEiCM46hZoaX53HaiCmN8t6Ztq+rpfmRCMjhysppkgYOXOfzgTseeaG5Kt9roKb+d2YcNXRjBIQpL+KGElg+g12EpZ7Z+2yyL3KEpQebg5CRshDpYXWBKhfOYOf7GgKiqIbSmubGOXeRc5HmwdKYi7WoZa9lmcZOvAhSZCTn36V9CiMLShyeIAju+b5LHAmA+7dISZWGKydQEIUgw220g1a/lN28nc5y2YvZHk2dgnY933hA8zNSqAAxDvwwWn/F1aZsqfEywU5hOIcRtGZUmoGAWoe690dE', 'base64');
const SMITH = { card: 'CAC', name: 'SMITH, JOHN H', rank: '', id_last4: '3413' };

const tlv = (tag, value) => {
  const n = Buffer.alloc(2);
  n.writeUInt16BE(value.length);
  return Buffer.concat([Buffer.from([tag, 0x82]), n, value]);
};
const object = (der, zipped) => tlv(0x53, Buffer.concat([tlv(0x70, der), Buffer.from([0x71, 1, zipped ? 1 : 0, 0xFE, 0])]));

/** Answers like a card: 256 bytes at a time, and never anything that needs a PIN. */
function fakeCard({ t0 = false, objects = {}, piv = true } = {}) {
  let rest = Buffer.alloc(0);
  const sent = [];
  const next = () => {
    const part = rest.subarray(0, 256);
    rest = rest.subarray(256);
    return Buffer.concat([part, Buffer.from(rest.length ? [0x61, Math.min(rest.length, 255)] : [0x90, 0])]);
  };
  const transmit = async (apdu) => {
    sent.push(apdu[1]);
    if (apdu[1] === 0xC0) return next();
    assert.equal(apdu.length, 5 + apdu[4] + (t0 ? 0 : 1), 'command length suits the card protocol');
    if (apdu[1] === 0xA4) return Buffer.from(piv ? [0x90, 0] : [0x6A, 0x82]);
    rest = objects[apdu.subarray(7, 10).toString('hex').toUpperCase()] || Buffer.alloc(0);
    return rest.length ? next() : Buffer.from([0x6A, 0x82]);
  };
  return { transmit, sent };
}

for (const t0 of [false, true]) {
  for (const zipped of [false, true]) {
    const card = fakeCard({ t0, objects: { '5FC105': object(zipped ? gzipSync(CERTIFICATE) : CERTIFICATE, zipped) } });
    assert.deepEqual(await readChip(card.transmit, { t0 }), SMITH);
    assert.ok(!card.sent.includes(0x20), 'no PIN is sent');
  }
}
assert.deepEqual(await readChip(fakeCard({ objects: { '5FC105': object(Buffer.from('junk')), '5FC10A': object(CERTIFICATE) } }).transmit), SMITH, 'the next certificate is tried');
await assert.rejects(readChip(fakeCard({ piv: false }).transmit), /No name could be read/);
await assert.rejects(readChip(fakeCard().transmit), /No name could be read/);
await assert.rejects(readChip(async () => Buffer.alloc(0)), /stopped answering/);

const cert = (CN, O = 'U.S. Government', validTo = 'Jan  1 00:00:00 2090 GMT') => ({ subject: `C=US\nO=${O}\nOU=DoD\nCN=${CN}`, validTo });
assert.equal(parseCertificate(cert("O'NEIL-ROE.MARY ANN.1234567890")).name, "O'NEIL-ROE, MARY ANN");
assert.equal(parseCertificate(cert('DOE.JOHN.QUINCY.JR.1234567890')).name, 'DOE, JOHN Q');
assert.equal(parseCertificate(cert('DOE.JOHN.Q.1234567890123456')).id_last4, '7890');
assert.equal(parseCertificate(cert('DOE.JOHN.Q.1234567890', 'Shop')), null);
assert.equal(parseCertificate(cert('Some Website')), null);
assert.throws(() => parseCertificate(cert('DOE.JOHN.Q.1234567890', undefined, 'Jan  1 00:00:00 2020 GMT')), /expired/);
console.log('[PASS] A CAC chip gives the name without a PIN, for both card protocols and packed certificates.');

// When a card counts
const until = async (fn) => { for (let i = 0; i < 300; i += 1) { if (fn()) return; await new Promise((r) => setTimeout(r, 5)); } assert.fail(`timed out: ${fn}`); };
const settle = () => new Promise((r) => setTimeout(r, 40));
let slots = [];
let failures = 0;
const cards = [];
const messages = [];
const watcher = createChipWatcher({
  interval: 5,
  hintAfter: 60,
  readers: async () => slots,
  read: async () => { if (failures) { failures -= 1; throw new Error('Reset.'); } return SMITH; },
  onCard: (p) => cards.push(p),
  onStatus: (m) => messages.push(m),
});
const slot = (present, inserted) => [{ reader: 'R', present, inserted }];

watcher.start({ acceptPresent: true });
await until(() => /No card reader found/.test(messages.at(-1)));
slots = slot(false, 0);
await until(() => /Insert a CAC/.test(messages.at(-1)));
await until(() => /has not detected a card/.test(messages.at(-1)));
slots = slot(true, 1);
await until(() => cards.length === 1);
await settle();
assert.equal(cards.length, 1, 'one insertion is read once');
slots = slot(true, 3); // swapped between two looks
await until(() => cards.length === 2);
failures = 1;
slots = slot(true, 5);
await until(() => cards.length === 3);
failures = 2;
slots = slot(true, 7);
await until(() => /Reset\. Take the card out/.test(messages.at(-1)));
assert.equal(cards.length, 3);
watcher.stop();

// The signed-in member's own card must not become the receiver
watcher.start({ acceptPresent: false });
await until(() => /already in the reader/.test(messages.at(-1)));
await settle();
assert.equal(cards.length, 3);
slots = slot(true, 9);
await until(() => cards.length === 4);
watcher.stop();
slots = slot(true, 11);
await settle();
assert.equal(cards.length, 4, 'nothing is read after the window closes');

const custody = createCustody({ getDb: () => ({ runAsync: async () => {} }) });
assert.equal(custody.receiveFromChip(SMITH), null, 'refused unless a window is open');
custody.openDialog();
assert.equal(custody.receiveFromChip(SMITH).label, 'SMITH, JOHN H (ID …3413)');
assert.equal((await custody.signIn('SMITH, JOHN H')).method, 'chip');
if (process.platform !== 'win32') assert.equal(openWinscard(), null);
console.log('[PASS] A card counts once per insertion, only while the window is open, and never as someone else\'s.');
