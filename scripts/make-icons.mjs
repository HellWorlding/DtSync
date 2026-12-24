// Draws the app icon (a white "D" on the brand green) into PNG files without any
// image library, so the icons can be regenerated anywhere: node scripts/make-icons.mjs
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const GREEN = [50, 100, 76];
const WHITE = [255, 255, 255];
const SAMPLES = 4;

// Geometry in a 0..1 square. `bleed` fills the whole square (required by iOS and
// maskable icons, which apply their own corner mask).
function colorAt(x, y, bleed) {
  if (!bleed) {
    const r = 0.22;
    const cx = Math.min(Math.max(x, r), 1 - r);
    const cy = Math.min(Math.max(y, r), 1 - r);
    if (Math.hypot(x - cx, y - cy) > r) return null;
  }
  // The letter: a vertical bar joined to a half ring.
  const top = 0.27, bottom = 0.73, left = 0.32, stem = 0.105, thickness = 0.105;
  const middle = (top + bottom) / 2;
  const outer = (bottom - top) / 2;
  const bowlX = 0.47;
  if (y < top || y > bottom) return GREEN;
  if (x >= left && x <= left + stem) return WHITE;
  if (x > left + stem && x <= bowlX) return (y <= top + thickness || y >= bottom - thickness) ? WHITE : GREEN;
  if (x > bowlX) {
    const distance = Math.hypot(x - bowlX, y - middle);
    return distance <= outer && distance >= outer - thickness ? WHITE : GREEN;
  }
  return GREEN;
}

const table = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = table[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc(body), body.length + 4);
  return out;
}

function png(size, bleed) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let py = 0; py < size; py++) {
    const row = py * (size * 4 + 1);
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SAMPLES; sy++) for (let sx = 0; sx < SAMPLES; sx++) {
        const color = colorAt((px + (sx + 0.5) / SAMPLES) / size, (py + (sy + 0.5) / SAMPLES) / size, bleed);
        if (color) { r += color[0]; g += color[1]; b += color[2]; a++; }
      }
      const at = row + 1 + px * 4;
      raw[at] = a ? Math.round(r / a) : 0;
      raw[at + 1] = a ? Math.round(g / a) : 0;
      raw[at + 2] = a ? Math.round(b / a) : 0;
      raw[at + 3] = Math.round(255 * a / (SAMPLES * SAMPLES));
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const out = new URL('../apps/web/public/', import.meta.url);
writeFileSync(new URL('icon-192.png', out), png(192, false));
writeFileSync(new URL('icon-512.png', out), png(512, false));
writeFileSync(new URL('icon-maskable-512.png', out), png(512, true));
writeFileSync(new URL('apple-touch-icon.png', out), png(180, true));
console.log('icons written');
