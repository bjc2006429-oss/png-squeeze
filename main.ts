// png-squeeze: squeeze a screenshot into the smallest lossless PNG.
//
// Reads every /input/<id>/image.png (1280x720 RGBA, 8 bit) and writes the same
// image, pixel-exact, as /output/<id>/image.png, in as few bytes as it can.
// Node 22 standard library only; no network; deterministic: the same input
// bytes always produce the same output bytes (no clock, no randomness, no
// environment-dependent choices).
//
// How it squeezes:
//  1. Decode the input PNG (any 8-bit non-interlaced colour type 0/2/3/4/6).
//  2. Pick the smallest lossless representation for what the pixels are:
//     - at most 256 distinct RGBA colours -> palette (colour type 3), with a
//       tRNS chunk when any palette colour is translucent;
//     - all pixels grey -> grey (type 0), or grey+alpha (type 4) when any
//       pixel is translucent;
//     - otherwise RGB (type 2) when every pixel is opaque, RGBA (type 6).
//  3. Filter every scanline several ways and keep the smallest real zlib
//     stream: per-row best filter (each row's filter chosen by the sum of the
//     absolute values of its signed bytes, the classic libpng heuristic),
//     plus fixed-filter encodings (Paeth, Sub, Up, Average, None), because
//     the heuristic's proxy does not always match what zlib actually writes.
//     Palette images also try a second palette order (by luminance).
//  4. Compress with zlib level 9 at the default memLevel 8: on these
//     screenshots memLevel 9 writes larger streams than memLevel 8 (measured
//     on the practice set: +1,729 bytes on one alpha image alone). The best
//     filtered stream is also tried once with zlib's Z_FILTERED strategy,
//     which helps filtered data further, and the smaller of the two is kept.
//  5. Write a minimal PNG: only IHDR, PLTE (palette only), tRNS (palette
//     with alpha only), one IDAT holding a single zlib stream, and IEND.
//
// Practice-set result (kit scorer): v1 626,730, v2 693,723, against the
// house baseline fixed-paeth's 420,399. This revision fixes the zlib
// settings (memLevel 8, plus a Z_FILTERED retry of the best stream).

import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---- CRC32 (PNG chunk checksums) ----
const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

// ---- PNG decoding (8-bit, non-interlaced, types 0/2/3/4/6) ----
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

interface Decoded {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function decodePng(bytes: Uint8Array): Decoded {
  if (bytes.length < 8 || bytes[0] !== 0x89 || bytes[1] !== 0x50) {
    throw new Error('not a PNG');
  }
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat: Uint8Array[] = [];
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  while (off + 12 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + off, 8);
    const len = view.getUint32(0);
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    const data = bytes.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, data.length);
      width = v.getUint32(0);
      height = v.getUint32(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0 || !(colorType in CHANNELS)) {
    throw new Error(`unsupported PNG: bitDepth ${bitDepth}, colorType ${colorType}, interlace ${interlace}`);
  }
  const ch = CHANNELS[colorType];
  const raw = inflateSync(concat(idat));
  const stride = width * ch;
  const rgba = new Uint8Array(width * height * 4);
  let pos = 0;
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const row = raw.subarray(pos, pos + stride);
    pos += stride;
    const cur = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0;
      const b = prev[x];
      const c = x >= ch ? prev[x - ch] : 0;
      const v = row[x];
      let recon: number;
      if (filter === 0) recon = v;
      else if (filter === 1) recon = v + a;
      else if (filter === 2) recon = v + b;
      else if (filter === 3) recon = v + ((a + b) >> 1);
      else if (filter === 4) recon = v + paeth(a, b, c);
      else throw new Error(`unknown filter ${filter}`);
      cur[x] = recon & 0xff;
    }
    for (let x = 0; x < width; x++) {
      const s = x * ch;
      const d = (y * width + x) * 4;
      if (colorType === 6) {
        rgba[d] = cur[s];
        rgba[d + 1] = cur[s + 1];
        rgba[d + 2] = cur[s + 2];
        rgba[d + 3] = cur[s + 3];
      } else if (colorType === 2) {
        rgba[d] = cur[s];
        rgba[d + 1] = cur[s + 1];
        rgba[d + 2] = cur[s + 2];
        rgba[d + 3] = 255;
      } else if (colorType === 0) {
        rgba[d] = cur[s];
        rgba[d + 1] = cur[s];
        rgba[d + 2] = cur[s];
        rgba[d + 3] = 255;
      } else if (colorType === 4) {
        rgba[d] = cur[s];
        rgba[d + 1] = cur[s];
        rgba[d + 2] = cur[s];
        rgba[d + 3] = cur[s + 1];
      } else {
        // palette
        const idx = cur[s] * 3;
        rgba[d] = palette![idx];
        rgba[d + 1] = palette![idx + 1];
        rgba[d + 2] = palette![idx + 2];
        rgba[d + 3] = trns && cur[s] < trns.length ? trns[cur[s]] : 255;
      }
    }
    prev = cur;
  }
  return { width, height, rgba };
}

// ---- Analysis: what representation fits the pixels? ----
interface Analysis {
  isGrey: boolean;
  hasAlpha: boolean;
  palette: number[] | null; // packed RGBA keys, first-occurrence order, null when > 256 colours
}

function analyze(rgba: Uint8Array): Analysis {
  let isGrey = true;
  let hasAlpha = false;
  const counts = new Map<number, number>();
  let tooMany = false;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (r !== g || g !== b) isGrey = false;
    if (a !== 255) hasAlpha = true;
    if (!tooMany) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      const n = counts.get(key);
      if (n === undefined) {
        if (counts.size >= 256) {
          tooMany = true;
          counts.clear();
        } else {
          counts.set(key, 1);
        }
      } else {
        counts.set(key, n + 1);
      }
    }
  }
  return { isGrey, hasAlpha, palette: tooMany ? null : [...counts.keys()] };
}

// ---- Filtering ----
// Strategy codes: 0 = per-row best filter by absolute-value cost,
// 1..4 = one fixed PNG filter for every row, 5 = fixed filter None (0).
function filterRow(filter: number, row: Uint8Array, prev: Uint8Array, bpp: number): Uint8Array {
  const out = new Uint8Array(row.length);
  for (let x = 0; x < row.length; x++) {
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = prev[x];
    const c = x >= bpp ? prev[x - bpp] : 0;
    let pred: number;
    if (filter === 0) pred = 0;
    else if (filter === 1) pred = a;
    else if (filter === 2) pred = b;
    else if (filter === 3) pred = (a + b) >> 1;
    else pred = paeth(a, b, c);
    out[x] = (row[x] - pred) & 0xff;
  }
  return out;
}

function absCost(filtered: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < filtered.length; i++) {
    const v = filtered[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Build the filtered scanline stream for one strategy.
function buildFiltered(
  plane: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  strategy: number,
): Uint8Array {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  const prev = new Uint8Array(stride);
  let opos = 0;
  const tmp: Uint8Array[] = [];
  for (let y = 0; y < height; y++) {
    const row = plane.subarray(y * stride, (y + 1) * stride);
    let chosen: Uint8Array;
    let f: number;
    if (strategy === 0) {
      let best = Infinity;
      let bestF = 0;
      for (let cand = 0; cand < 5; cand++) {
        const t = filterRow(cand, row, prev, bpp);
        const c = absCost(t);
        if (c < best) {
          best = c;
          bestF = cand;
          tmp[cand] = t;
        } else if (tmp[cand] === undefined) {
          tmp[cand] = t;
        }
      }
      f = bestF;
      chosen = tmp[bestF]!;
    } else {
      f = strategy === 5 ? 0 : strategy;
      chosen = filterRow(f, row, prev, bpp);
    }
    out[opos++] = f;
    out.set(chosen, opos);
    opos += stride;
    prev.set(row);
  }
  return out;
}

// ---- PNG writing ----
function assemblePng(
  width: number,
  height: number,
  colorType: number,
  paletteBytes: Uint8Array | null,
  trnsBytes: Uint8Array | null,
  compressed: Uint8Array,
): Uint8Array {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const parts: Uint8Array[] = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
  ];
  if (paletteBytes) parts.push(chunk('PLTE', paletteBytes));
  if (trnsBytes) parts.push(chunk('tRNS', trnsBytes));
  parts.push(chunk('IDAT', compressed));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return concat(parts);
}

interface Encoded {
  png: Uint8Array;
  filtered: Uint8Array;
  colorType: number;
  paletteBytes: Uint8Array | null;
  trnsBytes: Uint8Array | null;
}

function writePng(
  width: number,
  height: number,
  colorType: number,
  plane: Uint8Array,
  bpp: number,
  paletteBytes: Uint8Array | null,
  trnsBytes: Uint8Array | null,
  strategy: number,
): Encoded {
  const filtered = buildFiltered(plane, width, height, bpp, strategy);
  const compressed = deflateSync(filtered, { level: 9 });
  const png = assemblePng(width, height, colorType, paletteBytes, trnsBytes, compressed);
  return { png, filtered, colorType, paletteBytes, trnsBytes };
}

// Convert RGBA into the plane for a chosen representation.
function toPlane(
  rgba: Uint8Array,
  width: number,
  height: number,
  kind: 'palette' | 'grey' | 'greyAlpha' | 'rgb' | 'rgba',
  paletteIndex?: Map<number, number>,
): Uint8Array {
  const n = width * height;
  if (kind === 'palette') {
    const out = new Uint8Array(n);
    for (let i = 0, p = 0; i < rgba.length; i += 4, p++) {
      const key = (rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3];
      out[p] = paletteIndex!.get(key)!;
    }
    return out;
  }
  if (kind === 'grey') {
    const out = new Uint8Array(n);
    for (let i = 0, p = 0; i < rgba.length; i += 4, p++) out[p] = rgba[i];
    return out;
  }
  if (kind === 'greyAlpha') {
    const out = new Uint8Array(n * 2);
    for (let i = 0, p = 0; i < rgba.length; i += 4, p += 2) {
      out[p] = rgba[i];
      out[p + 1] = rgba[i + 3];
    }
    return out;
  }
  if (kind === 'rgb') {
    const out = new Uint8Array(n * 3);
    for (let i = 0, p = 0; i < rgba.length; i += 4, p += 3) {
      out[p] = rgba[i];
      out[p + 1] = rgba[i + 1];
      out[p + 2] = rgba[i + 2];
    }
    return out;
  }
  return rgba;
}

// Fixed-filter strategies tried for every representation, in addition to
// the per-row best (strategy 0): Paeth, Sub, Up, Average, None.
const EXTRA_STRATEGIES = [4, 1, 2, 3, 5];

// ---- Per-image encode: try the candidate strategies, keep the smallest ----
function encodeImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const a = analyze(rgba);
  let best: Encoded | null = null;
  const consider = (e: Encoded) => {
    if (best === null || e.png.length < best.png.length) best = e;
  };

  const tryStrategies = (
    colorType: number,
    plane: Uint8Array,
    bpp: number,
    paletteBytes: Uint8Array | null,
    trnsBytes: Uint8Array | null,
  ) => {
    consider(writePng(width, height, colorType, plane, bpp, paletteBytes, trnsBytes, 0));
    for (const s of EXTRA_STRATEGIES) {
      consider(writePng(width, height, colorType, plane, bpp, paletteBytes, trnsBytes, s));
    }
  };

  if (a.palette !== null) {
    // Palette: try first-occurrence order and luminance order.
    const orders: number[][] = [a.palette];
    const byLum = [...a.palette].sort((x, y) => {
      const lx = 0.299 * ((x >>> 24) & 0xff) + 0.587 * ((x >>> 16) & 0xff) + 0.114 * ((x >>> 8) & 0xff);
      const ly = 0.299 * ((y >>> 24) & 0xff) + 0.587 * ((y >>> 16) & 0xff) + 0.114 * ((y >>> 8) & 0xff);
      if (lx !== ly) return lx - ly;
      return x - y;
    });
    if (byLum.join(',') !== a.palette.join(',')) orders.push(byLum);
    for (const order of orders) {
      const index = new Map<number, number>();
      const plte = new Uint8Array(order.length * 3);
      const trns = new Uint8Array(order.length);
      let needTrns = false;
      order.forEach((key, i) => {
        index.set(key, i);
        plte[i * 3] = (key >>> 24) & 0xff;
        plte[i * 3 + 1] = (key >>> 16) & 0xff;
        plte[i * 3 + 2] = (key >>> 8) & 0xff;
        trns[i] = key & 0xff;
        if ((key & 0xff) !== 255) needTrns = true;
      });
      const plane = toPlane(rgba, width, height, 'palette', index);
      tryStrategies(3, plane, 1, plte, needTrns ? trns : null);
    }
  } else if (a.isGrey && !a.hasAlpha) {
    tryStrategies(0, toPlane(rgba, width, height, 'grey'), 1, null, null);
  } else if (a.isGrey && a.hasAlpha) {
    tryStrategies(4, toPlane(rgba, width, height, 'greyAlpha'), 2, null, null);
  } else if (!a.hasAlpha) {
    tryStrategies(2, toPlane(rgba, width, height, 'rgb'), 3, null, null);
  } else {
    tryStrategies(6, rgba, 4, null, null);
  }

  // Retry the best filtered stream once with zlib's Z_FILTERED strategy,
  // which suits filtered image data; keep whichever stream is smaller.
  const b = best!;
  const filteredCompressed = deflateSync(b.filtered, { level: 9, strategy: 1 });
  if (filteredCompressed.length + 57 < b.png.length) {
    const retry = assemblePng(width, height, b.colorType, b.paletteBytes, b.trnsBytes, filteredCompressed);
    if (retry.length < b.png.length) return retry;
  }
  return b.png;
}

// ---- Main: one run answers every instance in /input ----
for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const out = encodeImage(image.rgba, image.width, image.height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
}
