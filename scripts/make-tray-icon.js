'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZE = 22;

function makeTemplatePng(size) {
  const w = size;
  const h = size;
  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  const rOuter = w / 2 - 1.5;
  const rInner = rOuter - 2.0;
  const rDot = 2.4;

  const raw = Buffer.alloc(h * (1 + w * 2));
  let p = 0;
  for (let y = 0; y < h; y++) {
    raw[p++] = 0;
    for (let x = 0; x < w; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const d = Math.sqrt(dx * dx + dy * dy);

      let alpha = 0;
      const ringEdge = Math.abs(d - (rOuter - 1));
      if (ringEdge < 1.0) alpha = Math.max(alpha, Math.round((1 - ringEdge) * 255));

      const dotDist = Math.sqrt(dx * dx + dy * dy);
      if (dotDist < rDot) alpha = Math.max(alpha, Math.round((1 - dotDist / rDot) * 255));

      raw[p++] = 0;
      raw[p++] = alpha;
    }
  }
  return encodePng(w, h, raw);
}

function encodePng(width, height, raw) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 4;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw);

  const out = [sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))];
  return Buffer.concat(out);
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeInt32BE(crc32(Buffer.concat([t, data])) | 0, 0);
  return Buffer.concat([len, t, data, crc]);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const outDir = path.join(__dirname, '..', 'assets');
fs.mkdirSync(outDir, { recursive: true });
const png = makeTemplatePng(SIZE);
fs.writeFileSync(path.join(outDir, 'tray-icon.png'), png);

const png2x = makeTemplatePng(SIZE * 2);
fs.writeFileSync(path.join(outDir, 'tray-icon@2x.png'), png2x);

console.log('Wrote tray-icon.png + tray-icon@2x.png to', outDir);
