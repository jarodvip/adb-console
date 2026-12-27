#!/usr/bin/env node
'use strict';
// 生成 PWA 图标（192/512 PNG），无第三方依赖：手工拼 PNG 头 + zlib 压缩像素。
// 用法：node scripts/gen-icons.js
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT_DIR = path.join(__dirname, '..', 'public', 'icons');

function crc32(buf) {
  let c;
  const table = crc32.table || (crc32.table = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c;
    }
    return t;
  })());
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function hex(h) {
  const v = parseInt(h.replace('#', ''), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

// 4x4 超采样求覆盖率的圆形
function circleCoverage(x, y, cx, cy, r) {
  let hit = 0;
  for (let sy = 0; sy < 4; sy++) {
    for (let sx = 0; sx < 4; sx++) {
      const dx = x + (sx + 0.5) / 4 - cx;
      const dy = y + (sy + 0.5) / 4 - cy;
      if (dx * dx + dy * dy <= r * r) hit++;
    }
  }
  return hit / 16;
}

function blend(dst, off, rgb, a) {
  const k = a;
  dst[off] = Math.round(rgb[0] * k + dst[off] * (1 - k));
  dst[off + 1] = Math.round(rgb[1] * k + dst[off + 1] * (1 - k));
  dst[off + 2] = Math.round(rgb[2] * k + dst[off + 2] * (1 - k));
}

function makeIcon(size) {
  const px = Buffer.alloc(size * size * 4);
  const bgTop = hex('#0b1220');
  const bgBot = hex('#13233f');
  const ring = hex('#22d3ee');
  const dot = hex('#34d399');
  const c = size / 2;
  const ringR = size * 0.30;
  const ringW = size * 0.075;
  const dotR = size * 0.10;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const off = (y * size + x) * 4;
      const t = y / (size - 1);
      px[off] = Math.round(bgTop[0] * (1 - t) + bgBot[0] * t);
      px[off + 1] = Math.round(bgTop[1] * (1 - t) + bgBot[1] * t);
      px[off + 2] = Math.round(bgTop[2] * (1 - t) + bgBot[2] * t);
      px[off + 3] = 255;
      const outer = circleCoverage(x, y, c, c, ringR);
      const inner = circleCoverage(x, y, c, c, ringR - ringW);
      blend(px, off, ring, Math.max(0, outer - inner));
      blend(px, off, dot, circleCoverage(x, y, c, c, dotR));
    }
  }
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // 位深
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const size of [192, 512]) {
  const file = path.join(OUT_DIR, `icon-${size}.png`);
  fs.writeFileSync(file, makeIcon(size));
  console.log(`written ${path.relative(process.cwd(), file)} (${size}x${size})`);
}
