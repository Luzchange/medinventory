import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const assetsDir = path.resolve(__dirname, '..', 'assets');
fs.mkdirSync(assetsDir, { recursive: true });

// CRC32 table for valid PNG chunks
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function renderMedInventoryIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const pad = size * 0.06;
  const radius = size * 0.22;
  const minX = pad;
  const maxX = size - pad;
  const minY = pad;
  const maxY = size - pad;

  const setPixel = (x, y, r, g, b, a) => {
    const idx = (y * size + x) * 4;
    rgba[idx] = r;
    rgba[idx + 1] = g;
    rgba[idx + 2] = b;
    rgba[idx + 3] = a;
  };

  // Signed distance to rounded rectangle
  const sdRoundRect = (px, py, x0, y0, x1, y1, rad) => {
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    const hx = (x1 - x0) / 2 - rad;
    const hy = (y1 - y0) / 2 - rad;
    const dx = Math.abs(px - cx) - hx;
    const dy = Math.abs(py - cy) - hy;
    const outside = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
    const inside = Math.min(Math.max(dx, dy), 0);
    return outside + inside - rad;
  };

  const cx = size / 2;
  const cy = size * 0.44;
  const crossHalfLen = size * 0.24;
  const crossHalfThick = size * 0.085;
  const crossRad = size * 0.025;

  // Barcode stripes near bottom of icon
  const barY0 = size * 0.74;
  const barY1 = size * 0.84;
  const bars = [
    [0.24, 0.275],
    [0.295, 0.315],
    [0.34, 0.39],
    [0.415, 0.435],
    [0.46, 0.505],
    [0.53, 0.55],
    [0.575, 0.625],
    [0.65, 0.675],
    [0.70, 0.76],
  ];

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      const d = sdRoundRect(px, py, minX, minY, maxX, maxY, radius);

      if (d > 1.0) {
        setPixel(x, y, 0, 0, 0, 0);
        continue;
      }

      // Smooth edge anti-aliasing
      const bgAlpha = Math.max(0, Math.min(1, 0.5 - d));

      // Subtle teal gradient (#0D82A3 -> #075066)
      const t = (py - minY) / (maxY - minY);
      let r = Math.round(13 + (7 - 13) * t);
      let g = Math.round(130 + (80 - 130) * t);
      let b = Math.round(163 + (102 - 163) * t);

      // Inner subtle highlight border
      if (d > -size * 0.025 && d < -size * 0.006) {
        r = Math.min(255, r + 28);
        g = Math.min(255, g + 34);
        b = Math.min(255, b + 38);
      }

      // White medical cross
      const dHoriz = sdRoundRect(
        px, py,
        cx - crossHalfLen, cy - crossHalfThick,
        cx + crossHalfLen, cy + crossHalfThick,
        crossRad
      );
      const dVert = sdRoundRect(
        px, py,
        cx - crossHalfThick, cy - crossHalfLen,
        cx + crossHalfThick, cy + crossHalfLen,
        crossRad
      );
      const dCross = Math.min(dHoriz, dVert);
      const crossAlpha = Math.max(0, Math.min(1, 0.5 - dCross));

      if (crossAlpha > 0) {
        r = Math.round(r * (1 - crossAlpha) + 255 * crossAlpha);
        g = Math.round(g * (1 - crossAlpha) + 255 * crossAlpha);
        b = Math.round(b * (1 - crossAlpha) + 255 * crossAlpha);
      }

      // Barcode lines accent at bottom (soft mint-white #D8F3F8)
      if (py >= barY0 && py <= barY1) {
        const nx = px / size;
        for (const [bx0, bx1] of bars) {
          if (nx >= bx0 && nx <= bx1) {
            r = Math.round(r * 0.15 + 225 * 0.85);
            g = Math.round(g * 0.15 + 247 * 0.85);
            b = Math.round(b * 0.15 + 252 * 0.85);
            break;
          }
        }
      }

      setPixel(x, y, r, g, b, Math.round(bgAlpha * 255));
    }
  }

  return encodePng(size, size, rgba);
}

function buildIco(pngEntries) {
  const count = pngEntries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // Reserved
  header.writeUInt16LE(1, 2); // Icon type
  header.writeUInt16LE(count, 4);

  const dirEntries = [];
  let offset = 6 + count * 16;

  for (const { size, png } of pngEntries) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0; // Color palette
    entry[3] = 0; // Reserved
    entry.writeUInt16LE(1, 4); // Color planes
    entry.writeUInt16LE(32, 6); // Bits per pixel
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += png.length;
  }

  return Buffer.concat([header, ...dirEntries, ...pngEntries.map((e) => e.png)]);
}

const sizes = [16, 32, 48, 64, 128, 256];
const entries = sizes.map((size) => ({ size, png: renderMedInventoryIcon(size) }));

const png256 = entries.find((e) => e.size === 256).png;
fs.writeFileSync(path.join(assetsDir, 'icon.png'), png256);
fs.writeFileSync(path.join(assetsDir, 'icon.ico'), buildIco(entries));

console.log('[generate-icon] Generated assets/icon.png (256x256) and assets/icon.ico (multi-res)');
