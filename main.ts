// png-squeeze: a lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// Strategy (all original code, written for this bounty):
//   1. Decode the stored input PNG to RGBA.
//   2. Analyse the image: opacity, greyness, distinct colours (up to 256),
//      and whether a single fully-transparent colour value can be keyed.
//   3. Pick the smallest representation: palette (colour type 3, ordered by
//      frequency or by luminance, transparent entries first) when there are
//      at most 256 colours; grey / grey+alpha / RGB / RGBA otherwise, with a
//      tRNS key when one transparent value covers every non-opaque pixel.
//   4. Choose filters per row: fixed filters, the minimum-signed-sum
//      heuristic, a fewest-distinct-pairs heuristic, and a brute-force
//      per-row search that compresses each candidate row with zlib at
//      level 4 against the preceding 32 KiB of raw data. Every candidate is
//      weighed by a real zlib level-6 compression plus its PLTE/tRNS cost.
//   5. Compress the two best-screened candidates with a small tournament
//      of zlib settings (levels 6/9, memLevels 8/9, default/filtered
//      strategies -- no single setting always wins) and keep the smallest.
// Deterministic: fixed work only, no clock, no randomness, no environment.

import { readdirSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC-32 (PNG) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  out[4] = type.charCodeAt(0); out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2); out[7] = type.charCodeAt(3);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function pngOf(chunks) {
  const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  let size = sig.length;
  for (const c of chunks) size += c.length;
  const out = new Uint8Array(size);
  out.set(sig, 0);
  let at = sig.length;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

function ihdrOf(w, h, ct) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, w); v.setUint32(4, h);
  d[8] = 8; d[9] = ct;
  return d;
}

// ---------- PNG decode (colour type 6 input; generic unfiltering) ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let w = 0, h = 0, ct = 6;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      w = view.getUint32(at + 8); h = view.getUint32(at + 12); ct = data[1];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') break;
    at += 12 + len;
  }
  const total = idat.reduce((a, b) => a + b.length, 0);
  const comp = new Uint8Array(total);
  let off = 0;
  for (const d of idat) { comp.set(d, off); off += d.length; }
  const raw = inflateSync(comp);
  const bpp = 4; // input is colour type 6
  const stride = w * bpp;
  const rgba = new Uint8Array(w * h * 4);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = rgba.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let pred = 0;
      if (f === 1) pred = a;
      else if (f === 2) pred = b;
      else if (f === 3) pred = (a + b) >> 1;
      else if (f === 4) pred = paeth(a, b, c);
      out[i] = (row[i] + pred) & 0xff;
    }
    prev = out.slice();
  }
  return { rgba, width: w, height: h };
}

// ---------- Filters ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}

// ---------- Image analysis ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [];
    for (const [word, count] of counts) {
      colours.push({
        rgba: [word & 0xff, (word >>> 8) & 0xff, (word >>> 16) & 0xff, (word >>> 24) & 0xff],
        word, count,
      });
    }
  }
  return { opaque, grey, colours };
}

// The one fully-transparent value every non-opaque pixel shares, when no
// opaque pixel uses that same value; null otherwise.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0;
    indices[i] = index.get(key);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push({ ...paletteForm(rgba, colours, 'count'), filters: [0] });
    forms.push({ ...paletteForm(rgba, colours, 'luminance'), filters: [0, 'minsum', 'brute'] });
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns,
    filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ---------- Filtering a whole image under one choice ----------
const BRUTE_CONTEXT = 32768;

function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') {
        cost = signedSum(trial[t].subarray(1));
      } else if (choice === 'pairs') {
        stamp++;
        let n = 0;
        const row = trial[t].subarray(1);
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
        }
        cost = n;
      } else { // brute: compress this row at level 4 against the raw data before it
        const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
        cost = before.length === 0
          ? deflateSync(trial[t], { level: 4, memLevel: 9 }).length
          : deflateSync(trial[t], { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------- Final compression tournament ----------
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// Final compression tournament: several zlib settings, keep the smallest
// stream. (No single setting always wins: level 9 loses to level 6 on some
// images, and memLevel 8 beats memLevel 9 on others, so try the grid.)
function bestZlib(raw) {
  let best = null;
  const sizes = [];
  for (const level of [6, 9]) {
    for (const memLevel of [8, 9]) {
      for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
        const v = deflateSync(raw, { level, memLevel, strategy });
        sizes.push(v.length);
        if (best === null || v.length < best.length) best = v;
      }
    }
  }
  if (process.env.MAKEFUN_DEBUG) console.error(`  final: zlib grid=${sizes.join('/')} best=${best.length}`);
  return best;
}

function encodeImage(rgba, width, height) {
  const candidates = [];
  for (const form of formsOf(rgba)) {
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunkBytes(form);
      if (process.env.MAKEFUN_DEBUG) console.error(`  form ct=${form.colourType} choice=${choice} screen6=${bytes}`);
      candidates.push({ form, choice, data, bytes });
    }
  }
  candidates.sort((a, b) => a.bytes - b.bytes);
  // Tournament the two best-screened candidates; either can win finally.
  let best = null;
  for (const cand of candidates.slice(0, 2)) {
    const idat = bestZlib(cand.data);
    const total = idat.length + chunkBytes(cand.form);
    if (process.env.MAKEFUN_DEBUG) console.error(`  tourney: ct=${cand.form.colourType} choice=${cand.choice} total=${total}`);
    if (best === null || total < best.total) best = { form: cand.form, idat, total };
  }
  const chunks = [chunk('IHDR', ihdrOf(width, height, best.form.colourType))];
  if (best.form.plte !== null) chunks.push(chunk('PLTE', best.form.plte));
  if (best.form.trns !== null) chunks.push(chunk('tRNS', best.form.trns));
  chunks.push(chunk('IDAT', best.idat));
  chunks.push(chunk('IEND', new Uint8Array(0)));
  return pngOf(chunks);
}

// ---------- Main: /input/<id>/image.png -> /output/<id>/image.png ----------
for (const id of readdirSync(INPUT).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), encodeImage(image.rgba, image.width, image.height));
}
