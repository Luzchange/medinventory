import http from 'node:http';
import os from 'node:os';

export const DEFAULT_SCAN_PORT = 8765;
const MAX_BODY_BYTES = 4096;

// Private / link-local ranges only: the scanner lives on the same Wi-Fi or hotspot.
export function isLocalAddress(address) {
  const ip = String(address || '').replace(/^::ffff:/, '');
  if (ip === '::1' || /^f[cd]|^fe80:/i.test(ip)) return true;
  return /^(127|10)\.|^192\.168\.|^169\.254\.|^172\.(1[6-9]|2\d|3[01])\./.test(ip);
}

// IPv4 addresses the phone can use, with virtual adapters listed last.
export function listLanAddresses(interfaces = os.networkInterfaces()) {
  const virtual = /vEthernet|virtual|vmware|vbox|docker|wsl|loopback|bluetooth/i;
  return Object.entries(interfaces)
    .flatMap(([name, list]) => (list || [])
      .filter((i) => (i.family === 'IPv4' || i.family === 4) && !i.internal && isLocalAddress(i.address))
      .filter((i) => !i.address.startsWith('169.254.'))
      .map((i) => ({ name, address: i.address })))
    .sort((a, b) => virtual.test(a.name) - virtual.test(b.name));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => {
      if (size > MAX_BODY_BYTES) return reject(Object.assign(new Error('Request body is too large.'), { status: 413 }));
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
        resolve(body);
      } catch {
        reject(Object.assign(new Error('Request body must be a JSON object.'), { status: 400 }));
      }
    });
  });
}

/**
 * Local HTTP endpoint for the Android scanner.
 *   GET  /api/health  -> { ok, app, version }
 *   POST /api/scan    -> { ok, status, ndc, matches, ... }
 *   POST /api/id      -> { ok, delivered, linked } accepted only while an ID dialog is open
 * It only looks medication up and forwards the result to the open window. It cannot change stock.
 */
export function createScanServer({ resolveScan, onScan, onIdentity = async () => ({ delivered: false }), version = '' }) {
  let server = null;
  let error = null;

  async function handle(req, res) {
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    try {
      if (!isLocalAddress(req.socket.remoteAddress)) return send(403, { ok: false, error: 'Local network only.' });
      // Browsers always attach Origin to cross-site posts; the scanner app never does.
      if (req.headers.origin) return send(403, { ok: false, error: 'Browser requests are not accepted.' });

      const path = req.url.split('?')[0];
      if (path === '/api/health') {
        if (req.method !== 'GET') return send(405, { ok: false, error: 'Use GET.' });
        return send(200, { ok: true, app: 'MedInventory', version });
      }
      if (path !== '/api/scan' && path !== '/api/id') return send(404, { ok: false, error: 'Not found.' });
      if (req.method !== 'POST') return send(405, { ok: false, error: 'Use POST.' });
      if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
        return send(415, { ok: false, error: 'Content-Type must be application/json.' });
      }

      const body = await readJson(req);
      if (path === '/api/id') {
        try {
          return send(200, { ok: true, ...(await onIdentity(body)) });
        } catch (err) {
          return send(400, { ok: false, error: err.message });
        }
      }
      let result;
      try {
        result = await resolveScan(body);
      } catch (err) {
        return send(400, { ok: false, error: err.message });
      }
      const delivered = Boolean(onScan(result));
      return send(200, { ok: true, delivered, ...result });
    } catch (err) {
      return send(err.status || 500, { ok: false, error: err.status ? err.message : 'Scan could not be processed.' });
    }
  }

  async function stop() {
    if (!server) return;
    const closing = server;
    server = null;
    closing.closeAllConnections();
    await new Promise((resolve) => closing.close(resolve));
  }

  return {
    async start(port = DEFAULT_SCAN_PORT, host = '0.0.0.0') {
      await stop();
      error = null;
      const next = http.createServer(handle);
      next.requestTimeout = 10000;
      try {
        await new Promise((resolve, reject) => {
          next.once('error', reject);
          next.listen(port, host, resolve);
        });
        next.on('error', (err) => { error = err.message; });
        server = next;
      } catch (err) {
        error = err.code === 'EADDRINUSE' ? `Port ${port} is already used by another program.` : err.message;
      }
      return this.status();
    },
    stop,
    status() {
      return { running: Boolean(server), port: server ? server.address().port : null, error, addresses: listLanAddresses() };
    },
  };
}
