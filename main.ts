// png-squeeze: losslessly re-encode each 1280x720 RGBA screenshot as the
// smallest PNG we can, in one deterministic run over the whole set.
//
// How it works, per instance:
//   1. Decode the stored PNG (colour type 6, every row unfiltered) to raw RGBA.
//   2. Reduce the colour type without changing a single pixel: a palette
//      (type 3, entries sorted by luminance so smooth areas stay smooth)
//      when the image holds at most 256 distinct colours; grey (type 0) or
//      grey+alpha (type 4) when every pixel is grey; RGB (type 2) when every
//      pixel is opaque; otherwise RGBA (type 6). Fully transparent pixels
//      keep their colour exactly, as the rules require.
//   3. Try several filter policies (minimum signed sum per row, and each of
//      the five filters fixed for the whole image) and deflate each at level 9,
//      keeping the smallest output; then try the filtered deflate strategy and
//      a smaller memory level on the winner and keep the smallest of those.
//   4. Write one PNG holding only IHDR, PLTE, tRNS, IDAT and IEND.
//
// Node 22, standard library only (node:zlib for deflate). No network, no
// clock reads, no randomness: two runs write byte-identical files.
// Outside the grader's container, MAKEFUN_INPUT_DIR and MAKEFUN_OUTPUT_DIR
// stand in for /input and /output:
//   mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { join } from 'node:path';

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

/** CRC-32 (ISO 3309, PNG's) of bytes[start, end). */
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

/** A PNG file of `chunks`, each [type, data]: the signature, then each chunk with its length and CRC. */
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

/** IHDR's data: width, height, bit depth 8, the colour type, compression 0, filter 0, no interlace. */
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

/** The Paeth predictor of PNG's filter 4. */
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Row `cur` (stride samples, bpp a pixel, `prev` the row above or null) filtered by `type` into out. */
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
    return;
  }
  if (type === 2) {
    if (prev === null) { out.set(cur); return; }
    for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      out[i] = cur[i] - ((a + b) >> 1);
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}

/** The sum of a filtered row's bytes read as signed (-128 to 127), absolute: the minimum-sum heuristic's cost. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** The image a stored PNG holds, as RGBA rows top to bottom. */
function decodeStoredPng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4) };
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const { width, height } = header;
  const stride = width * 4;
  const rgba = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    rgba.set(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), y * stride);
  }
  return { rgba, width, height };
}

/**
 * Reduce RGBA to the smallest exact representation.
 * Returns { samples, bpp, colourType, palette?, trns? }.
 */
function reduce(rgba, width, height) {
  const n = width * height;
  let allOpaque = true;
  let allGrey = true;
  const distinct = new Map();
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) allGrey = false;
    if (distinct.size <= 256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      if (!distinct.has(key)) distinct.set(key, distinct.size);
    }
  }
  if (distinct.size <= 256) {
    // Palette, entries sorted by luminance so neighbouring colours get
    // neighbouring indices and smooth areas stay smooth after indexing.
    const keys = [...distinct.keys()];
    keys.sort((x, y) => {
      const lx = ((x >>> 24) & 0xff) * 299 + ((x >>> 16) & 0xff) * 587 + ((x >>> 8) & 0xff) * 114;
      const ly = ((y >>> 24) & 0xff) * 299 + ((y >>> 16) & 0xff) * 587 + ((y >>> 8) & 0xff) * 114;
      if (lx !== ly) return lx - ly;
      return (x >>> 0) - (y >>> 0);
    });
    const remap = new Map();
    const entries = keys.length;
    const palette = new Uint8Array(entries * 3);
    const alphas = new Uint8Array(entries);
    keys.forEach((key, idx) => {
      remap.set(key, idx);
      palette[idx * 3] = (key >>> 24) & 0xff;
      palette[idx * 3 + 1] = (key >>> 16) & 0xff;
      palette[idx * 3 + 2] = (key >>> 8) & 0xff;
      alphas[idx] = key & 0xff;
    });
    const samples = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const key = (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
      samples[i] = remap.get(key);
    }
    let trns = null;
    let lastNonOpaque = -1;
    for (let e = 0; e < entries; e++) if (alphas[e] !== 255) lastNonOpaque = e;
    if (lastNonOpaque >= 0) trns = alphas.subarray(0, lastNonOpaque + 1);
    return { samples, bpp: 1, colourType: 3, palette, trns };
  }
  if (allGrey && allOpaque) {
    const samples = new Uint8Array(n);
    for (let i = 0; i < n; i++) samples[i] = rgba[i * 4];
    return { samples, bpp: 1, colourType: 0 };
  }
  if (allGrey) {
    const samples = new Uint8Array(n * 2);
    for (let i = 0; i < n; i++) {
      samples[i * 2] = rgba[i * 4];
      samples[i * 2 + 1] = rgba[i * 4 + 3];
    }
    return { samples, bpp: 2, colourType: 4 };
  }
  if (allOpaque) {
    const samples = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      samples[i * 3] = rgba[i * 4];
      samples[i * 3 + 1] = rgba[i * 4 + 1];
      samples[i * 3 + 2] = rgba[i * 4 + 2];
    }
    return { samples, bpp: 3, colourType: 2 };
  }
  return { samples: rgba, bpp: 4, colourType: 6 };
}

/** The filtered raw of `samples` under one filter policy: 'minsum' or a fixed type 0-4. */
function filterAll(samples, width, height, bpp, policy) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let type;
    if (policy === 'minsum') {
      let best = Infinity;
      type = 0;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t]);
        const s = signedSum(trial[t]);
        if (s < best) { best = s; type = t; }
      }
      raw.set(trial[type], y * (stride + 1) + 1);
    } else {
      type = policy;
      filterRow(type, cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    }
    raw[y * (stride + 1)] = type;
  }
  return raw;
}

/** The PNG bytes for one RGBA image. */
function encode(rgba, width, height) {
  const { samples, bpp, colourType, palette, trns } = reduce(rgba, width, height);
  const policies = ['minsum', 0, 1, 2, 3, 4];
  let bestRaw = null;
  let bestSize = Infinity;
  for (const policy of policies) {
    const raw = filterAll(samples, width, height, bpp, policy);
    const c = deflateSync(raw, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
    if (c.length < bestSize) { bestSize = c.length; bestRaw = raw; }
  }
  // A few more deflate settings on the winning filtered data; keep the smallest.
  let compressed = deflateSync(bestRaw, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
  const tries = [
    deflateSync(bestRaw, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED }),
    deflateSync(bestRaw, { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY }),
    deflateSync(bestRaw, { level: 9, memLevel: 8, strategy: constants.Z_FILTERED }),
  ];
  for (const t of tries) if (t.length < compressed.length) compressed = t;
  const chunks = [['IHDR', ihdrOf(width, height, colourType)]];
  if (palette) chunks.push(['PLTE', palette]);
  if (trns) chunks.push(['tRNS', trns]);
  chunks.push(['IDAT', new Uint8Array(compressed)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodeStoredPng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encode(rgba, width, height));
}
