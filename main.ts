// png-squeeze — lossless PNG recompressor (Node 22, stdlib only).
// Reads 8 RGBA screenshots, rewrites each as the smallest valid PNG found
// by a FIXED set of trials (no clock, no randomness): per-layout screening
// at deflate level 6, then level-9 trials on the winning layout (+ a
// challenger within 10%). Output is validated by re-decoding with our own
// decoder and comparing RGBA pixels byte-for-byte; on any failure the
// original input bytes are written instead.
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, constants } from 'node:zlib';

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];

// ---------- CRC-32 (IEEE, table built at runtime) ----------
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer, start: number, end: number): number {
  let c = 0xFFFFFFFF;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function chunk(name: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(name, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

// ---------- PNG decoder (from scratch) ----------
type Decoded = { width: number; height: number; rgba: Buffer };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(buf: Buffer): Decoded {
  for (let i = 0; i < 8; i++) if (buf[i] !== PNG_SIG[i]) throw new Error('bad PNG signature');
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let interlace = 0;
  let plte: Buffer | null = null;
  let trns: Buffer | null = null;
  const idatParts: Buffer[] = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const name = buf.toString('ascii', off + 4, off + 8);
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) throw new Error('truncated chunk ' + name);
    const data = buf.subarray(dataStart, dataEnd);
    if (name === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (name === 'PLTE') {
      plte = Buffer.from(data);
    } else if (name === 'tRNS') {
      trns = Buffer.from(data);
    } else if (name === 'IDAT') {
      idatParts.push(Buffer.from(data));
    } else if (name === 'IEND') {
      break;
    }
    off = dataEnd + 4;
  }
  if (width === 0 || height === 0) throw new Error('missing IHDR');
  if (bitDepth !== 8) throw new Error('unsupported bit depth ' + bitDepth);
  if (interlace !== 0) throw new Error('interlaced PNG not supported');
  const bppMap: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = bppMap[colourType];
  if (bpp === undefined) throw new Error('unsupported colour type ' + colourType);
  const raw = inflateSync(Buffer.concat(idatParts));
  const stride = width * bpp;
  if (raw.length !== height * (stride + 1)) throw new Error('unexpected scanline length');
  // Unfilter in place.
  const img = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;
    const prev = y > 0 ? (y - 1) * stride : -1;
    for (let x = 0; x < stride; x++) {
      let v = raw[rowIn + x];
      const left = x >= bpp ? img[rowOut + x - bpp] : 0;
      const up = prev >= 0 ? img[prev + x] : 0;
      const upLeft = (prev >= 0 && x >= bpp) ? img[prev + x - bpp] : 0;
      if (f === 0) {
        // None
      } else if (f === 1) {
        v = (v + left) & 0xFF;
      } else if (f === 2) {
        v = (v + up) & 0xFF;
      } else if (f === 3) {
        v = (v + ((left + up) >> 1)) & 0xFF;
      } else if (f === 4) {
        v = (v + paeth(left, up, upLeft)) & 0xFF;
      } else {
        throw new Error('unknown filter ' + f);
      }
      img[rowOut + x] = v;
    }
  }
  // Convert to RGBA.
  const rgba = Buffer.alloc(width * height * 4);
  const n = width * height;
  if (colourType === 6) {
    img.copy(rgba);
  } else if (colourType === 2) {
    let tr = -1, tg = -1, tb = -1;
    if (trns && trns.length >= 6) { tr = trns[1]; tg = trns[3]; tb = trns[5]; }
    for (let i = 0; i < n; i++) {
      const r = img[i * 3], g = img[i * 3 + 1], b = img[i * 3 + 2];
      rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b;
      rgba[i * 4 + 3] = (r === tr && g === tg && b === tb) ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0; i < n; i++) {
      const g = img[i * 2];
      rgba[i * 4] = g; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = g;
      rgba[i * 4 + 3] = img[i * 2 + 1];
    }
  } else if (colourType === 0) {
    let tg = -1;
    if (trns && trns.length >= 2) tg = trns[1];
    for (let i = 0; i < n; i++) {
      const g = img[i];
      rgba[i * 4] = g; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = g;
      rgba[i * 4 + 3] = (g === tg) ? 0 : 255;
    }
  } else if (colourType === 3) {
    if (!plte) throw new Error('palette PNG without PLTE');
    for (let i = 0; i < n; i++) {
      const idx = img[i];
      const o = i * 4;
      rgba[o] = plte[idx * 3];
      rgba[o + 1] = plte[idx * 3 + 1];
      rgba[o + 2] = plte[idx * 3 + 2];
      rgba[o + 3] = (trns && idx < trns.length) ? trns[idx] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------- Pixel analysis (single pass) ----------
type Analysis = { allGrey: boolean; allOpaque: boolean; palette: Map<number, number> | null };

function analysePixels(rgba: Buffer): Analysis {
  let allGrey = true;
  let allOpaque = true;
  const counts = new Map<number, number>();
  let over256 = false;
  const n = rgba.length / 4;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2], a = rgba[o + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    if (!over256) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const c = counts.get(key);
      if (c === undefined) {
        counts.set(key, 1);
        if (counts.size > 256) { over256 = true; counts.clear(); }
      } else {
        counts.set(key, c + 1);
      }
    }
  }
  return { allGrey, allOpaque, palette: over256 ? null : counts };
}

// ---------- Layouts ----------
type Layout = {
  colourType: number;
  bpp: number;
  raw: Buffer; // unfiltered pixel bytes, height * width * bpp
  plte: Buffer | null;
  trns: Buffer | null;
};

function buildLayouts(rgba: Buffer, width: number, height: number, an: Analysis): Layout[] {
  const n = width * height;
  const layouts: Layout[] = [];
  // RGBA always.
  layouts.push({ colourType: 6, bpp: 4, raw: Buffer.from(rgba), plte: null, trns: null });
  if (an.allOpaque) {
    const rgb = Buffer.alloc(n * 3);
    for (let i = 0; i < n; i++) {
      rgb[i * 3] = rgba[i * 4]; rgb[i * 3 + 1] = rgba[i * 4 + 1]; rgb[i * 3 + 2] = rgba[i * 4 + 2];
    }
    layouts.push({ colourType: 2, bpp: 3, raw: rgb, plte: null, trns: null });
  }
  if (an.allGrey) {
    const ga = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) {
      ga[i * 2] = rgba[i * 4]; ga[i * 2 + 1] = rgba[i * 4 + 3];
    }
    layouts.push({ colourType: 4, bpp: 2, raw: ga, plte: null, trns: null });
    if (an.allOpaque) {
      const grey = Buffer.alloc(n);
      for (let i = 0; i < n; i++) grey[i] = rgba[i * 4];
      layouts.push({ colourType: 0, bpp: 1, raw: grey, plte: null, trns: null });
    }
  }
  if (an.palette !== null) {
    // Sort colours by frequency descending, key ascending as tie-break.
    const entries = [...an.palette.entries()].sort((a, b) => (b[1] - a[1]) || (a[0] - b[0]));
    const indexOf = new Map<number, number>();
    const plte = Buffer.alloc(entries.length * 3);
    const alpha = Buffer.alloc(entries.length);
    for (let i = 0; i < entries.length; i++) {
      const key = entries[i][0];
      indexOf.set(key, i);
      plte[i * 3] = (key >>> 24) & 0xFF;
      plte[i * 3 + 1] = (key >>> 16) & 0xFF;
      plte[i * 3 + 2] = (key >>> 8) & 0xFF;
      alpha[i] = key & 0xFF;
    }
    const idx = Buffer.alloc(n);
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      const key = ((rgba[o] << 24) | (rgba[o + 1] << 16) | (rgba[o + 2] << 8) | rgba[o + 3]) >>> 0;
      idx[i] = indexOf.get(key) as number;
    }
    let trns: Buffer | null = null;
    let lastNonOpaque = -1;
    for (let i = 0; i < alpha.length; i++) if (alpha[i] !== 255) lastNonOpaque = i;
    if (lastNonOpaque >= 0) trns = Buffer.from(alpha.subarray(0, lastNonOpaque + 1));
    layouts.push({ colourType: 3, bpp: 1, raw: idx, plte, trns });
  }
  return layouts;
}

// ---------- Filtering ----------
function filterRowInto(out: Uint8Array, outOff: number, row: Uint8Array, prev: Uint8Array | null, bpp: number, filter: number): number {
  // Writes filter byte at out[outOff], then filtered row bytes. Returns SAD.
  out[outOff] = filter;
  let sad = 0;
  const len = row.length;
  for (let x = 0; x < len; x++) {
    const left = x >= bpp ? row[x - bpp] : 0;
    const up = prev ? prev[x] : 0;
    const upLeft = (prev && x >= bpp) ? prev[x - bpp] : 0;
    let pred = 0;
    if (filter === 1) pred = left;
    else if (filter === 2) pred = up;
    else if (filter === 3) pred = (left + up) >> 1;
    else if (filter === 4) pred = paeth(left, up, upLeft);
    const v = (row[x] - pred) & 0xFF;
    out[outOff + 1 + x] = v;
    const s = v >= 128 ? v - 256 : v;
    sad += s < 0 ? -s : s;
  }
  return sad;
}

// Build both variants for one layout: adaptive-SAD and all-None.
function filterImage(raw: Buffer, width: number, height: number, bpp: number): { adaptive: Buffer; none: Buffer } {
  const stride = width * bpp;
  const adaptive = Buffer.alloc(height * (stride + 1));
  const none = Buffer.alloc(height * (stride + 1));
  const scratch: Buffer[] = [];
  for (let f = 0; f < 5; f++) scratch.push(Buffer.alloc(stride + 1));
  for (let y = 0; y < height; y++) {
    const row = raw.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? raw.subarray((y - 1) * stride, y * stride) : null;
    const aOff = y * (stride + 1);
    const nOff = y * (stride + 1);
    // all-None
    none[nOff] = 0;
    row.copy(none, nOff + 1);
    // adaptive-SAD
    let bestF = 0;
    let bestSad = Infinity;
    for (let f = 0; f < 5; f++) {
      const sad = filterRowInto(scratch[f], 0, row, prev, bpp, f);
      if (sad < bestSad) { bestSad = sad; bestF = f; }
    }
    scratch[bestF].copy(adaptive, aOff);
  }
  return { adaptive, none };
}

// ---------- Encoding ----------
function encodePng(width: number, height: number, layout: Layout, filtered: Buffer, compressed: Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = layout.colourType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const parts: Buffer[] = [Buffer.from(PNG_SIG), chunk('IHDR', ihdr)];
  if (layout.plte) parts.push(chunk('PLTE', layout.plte));
  if (layout.trns) parts.push(chunk('tRNS', layout.trns));
  parts.push(chunk('IDAT', compressed));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

const L6_FILTERED = { level: 6, strategy: constants.Z_FILTERED, windowBits: 15, memLevel: 9 };
const L9_FILTERED = { level: 9, strategy: constants.Z_FILTERED, windowBits: 15, memLevel: 9 };
const L9_DEFAULT = { level: 9, strategy: constants.Z_DEFAULT_STRATEGY, windowBits: 15, memLevel: 9 };
const L9_RLE = { level: 9, strategy: constants.Z_RLE, windowBits: 15, memLevel: 9 };

// ---------- One instance ----------
function processOne(inputPath: string, outputPath: string): { outSize: number; inSize: number; winner: number } {
  const inputBytes = readFileSync(inputPath);
  const { width, height, rgba } = decodePng(inputBytes);
  const an = analysePixels(rgba);
  const layouts = buildLayouts(rgba, width, height, an);
  const variants = layouts.map((l) => ({ layout: l, ...filterImage(l.raw, width, height, l.bpp) }));

  // Screening at level 6 (adaptive-SAD only).
  let bestIdx = 0;
  let bestSize = Infinity;
  const screenSizes: number[] = [];
  for (let i = 0; i < variants.length; i++) {
    const c = deflateSync(variants[i].adaptive, L6_FILTERED);
    screenSizes.push(c.length);
    if (c.length < bestSize) { bestSize = c.length; bestIdx = i; }
  }
  // Challenger: any other layout within 10% of the winner.
  let challengerIdx = -1;
  for (let i = 0; i < variants.length; i++) {
    if (i !== bestIdx && screenSizes[i] <= bestSize * 1.1) { challengerIdx = i; break; }
  }

  // Level-9 trials on the winner (+ challenger).
  type Trial = { layoutIdx: number; filtered: Buffer; opts: object };
  const trials: Trial[] = [
    { layoutIdx: bestIdx, filtered: variants[bestIdx].adaptive, opts: L9_FILTERED },
    { layoutIdx: bestIdx, filtered: variants[bestIdx].adaptive, opts: L9_DEFAULT },
    { layoutIdx: bestIdx, filtered: variants[bestIdx].adaptive, opts: L9_RLE },
    { layoutIdx: bestIdx, filtered: variants[bestIdx].none, opts: L9_FILTERED },
  ];
  if (challengerIdx >= 0) {
    trials.push({ layoutIdx: challengerIdx, filtered: variants[challengerIdx].adaptive, opts: L9_FILTERED });
  }

  let bestPng: Buffer | null = null;
  let bestOut = Infinity;
  for (const t of trials) {
    try {
      const compressed = deflateSync(t.filtered, t.opts);
      const png = encodePng(width, height, variants[t.layoutIdx].layout, t.filtered, compressed);
      // Validate: re-decode and compare pixels.
      const back = decodePng(png);
      if (back.width !== width || back.height !== height) continue;
      if (!back.rgba.equals(rgba)) continue;
      if (png.length < bestOut) { bestOut = png.length; bestPng = png; }
    } catch {
      // A failed candidate must not kill the instance.
    }
  }

  let out: Buffer;
  if (bestPng !== null && bestPng.length < inputBytes.length) {
    out = bestPng;
  } else {
    out = inputBytes; // fallback: original bytes (already valid PNG)
  }
  mkdirSync(join(outputPath, '..'), { recursive: true });
  writeFileSync(outputPath, out);
  return { outSize: out.length, inSize: inputBytes.length, winner: variants[bestIdx].layout.colourType };
}

// ---------- Main ----------
function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
  const ids = readdirSync(inputDir)
    .filter((name) => {
      try { return statSync(join(inputDir, name)).isDirectory(); } catch { return false; }
    })
    .sort();
  for (const id of ids) {
    const inPath = join(inputDir, id, 'image.png');
    const outPath = join(outputDir, id, 'image.png');
    if (!existsSync(inPath)) continue;
    mkdirSync(join(outputDir, id), { recursive: true });
    try {
      const r = processOne(inPath, outPath);
      console.log(`${id}: in=${r.inSize} out=${r.outSize} winnerColourType=${r.winner}`);
    } catch (e) {
      // Last-resort fallback: copy the input bytes.
      console.log(`${id}: ERROR ${(e as Error).message} — copying input`);
      const raw = readFileSync(inPath);
      writeFileSync(outPath, raw);
    }
  }
}

main();
