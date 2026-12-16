/**
 * Zero-dependency QR Code encoder (ISO/IEC 18004, Byte mode, ECC Level L, Versions 1–6)
 * with compact Unicode half-block ANSI and PNG terminal renderers.
 *
 * Encodes up to 134 UTF-8 bytes (covering local/LAN/VPN HTTP URLs for PiDash, PiDiff,
 * and Status Page) with GF(256) (0x11d) Reed-Solomon error correction, BCH(15,5) format
 * bits, and full 8-mask penalty selection.
 */

import { deflateSync } from "node:zlib";

export interface QrMatrix {
  version: number;
  size: number;
  modules: Uint8Array;
}

interface QrVersionSpec {
  version: number;
  size: number;
  totalCodewords: number;
  dataCodewords: number;
  ecCodewordsPerBlock: number;
  numBlocks: number;
  maxBytes: number;
  alignmentCenters: readonly number[];
}

// ISO/IEC 18004 Table 7 & Table 9 (ECC Level L, Versions 1–6)
const VERSION_SPECS: readonly QrVersionSpec[] = [
  { version: 1, size: 21, totalCodewords: 26, dataCodewords: 19, ecCodewordsPerBlock: 7, numBlocks: 1, maxBytes: 17, alignmentCenters: [] },
  { version: 2, size: 25, totalCodewords: 44, dataCodewords: 34, ecCodewordsPerBlock: 10, numBlocks: 1, maxBytes: 32, alignmentCenters: [6, 18] },
  { version: 3, size: 29, totalCodewords: 70, dataCodewords: 55, ecCodewordsPerBlock: 15, numBlocks: 1, maxBytes: 53, alignmentCenters: [6, 22] },
  { version: 4, size: 33, totalCodewords: 100, dataCodewords: 80, ecCodewordsPerBlock: 20, numBlocks: 1, maxBytes: 78, alignmentCenters: [6, 26] },
  { version: 5, size: 37, totalCodewords: 134, dataCodewords: 108, ecCodewordsPerBlock: 26, numBlocks: 1, maxBytes: 106, alignmentCenters: [6, 30] },
  { version: 6, size: 41, totalCodewords: 172, dataCodewords: 136, ecCodewordsPerBlock: 18, numBlocks: 2, maxBytes: 134, alignmentCenters: [6, 34] },
];

export const QR_MAX_UTF8_BYTES = 134;

// ── GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d) ──

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

export function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

export function gfPow(exp: number): number {
  const normalized = ((exp % 255) + 255) % 255;
  return GF_EXP[normalized];
}

function buildRsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

/** Compute Reed-Solomon error correction codewords over GF(256) (0x11d). */
export function computeRsEcc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = buildRsGenerator(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    // Shift remainder left by 1
    for (let j = 0; j < ecCount - 1; j++) {
      rem[j] = rem[j + 1];
    }
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

/** Evaluate polynomial `coeffs` (MSB-first) at `x` in GF(256) — used for RS syndrome verification. */
export function evalGfPoly(coeffs: Uint8Array, x: number): number {
  let acc = 0;
  for (let i = 0; i < coeffs.length; i++) {
    acc = gfMul(acc, x) ^ coeffs[i];
  }
  return acc;
}

/** Compute 15-bit BCH(15,5) format info for ECC Level L (`0b01`) and mask `0..7`. */
export function computeFormatBitsLevelL(mask: number): number {
  const data = (0b01 << 3) | (mask & 0b111);
  let rem = data << 10;
  const poly = 0b10100110111; // 0x537
  for (let bit = 14; bit >= 10; bit--) {
    if ((rem & (1 << bit)) !== 0) {
      rem ^= poly << (bit - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

/** Encode UTF-8 payload into Byte-mode data + RS EC codewords for Versions 1–6 (ECC Level L). */
export function encodeQrCodewords(text: string): {
  spec: QrVersionSpec;
  blocks: Array<{ data: Uint8Array; ec: Uint8Array }>;
  interleaved: Uint8Array;
} {
  const bytes = new TextEncoder().encode(text);
  const spec = VERSION_SPECS.find((v) => bytes.length <= v.maxBytes);
  if (!spec) {
    throw new RangeError(`QR payload exceeds Version 6 Level L capacity (${bytes.length} > ${QR_MAX_UTF8_BYTES} bytes)`);
  }

  // Bit buffer: 4-bit Byte mode (0100) + 8-bit length + payload bytes + terminator + pad bytes
  const bits: number[] = [];
  const pushBits = (val: number, count: number) => {
    for (let i = count - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };

  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);

  const totalDataBits = spec.dataCodewords * 8;
  const termLen = Math.min(4, totalDataBits - bits.length);
  for (let i = 0; i < termLen; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = new Uint8Array(spec.dataCodewords);
  const filledBytes = bits.length / 8;
  for (let i = 0; i < filledBytes; i++) {
    let val = 0;
    for (let b = 0; b < 8; b++) {
      val = (val << 1) | bits[i * 8 + b];
    }
    dataBytes[i] = val;
  }
  const padCycle = [0xec, 0x11];
  for (let i = filledBytes, p = 0; i < spec.dataCodewords; i++, p = (p + 1) & 1) {
    dataBytes[i] = padCycle[p];
  }

  // Split into equal blocks (1 block for V1-5, 2 equal blocks of 68 data + 18 EC for V6-L)
  const blockDataLen = spec.dataCodewords / spec.numBlocks;
  const blocks: Array<{ data: Uint8Array; ec: Uint8Array }> = [];
  for (let b = 0; b < spec.numBlocks; b++) {
    const slice = dataBytes.subarray(b * blockDataLen, (b + 1) * blockDataLen);
    const dataCopy = new Uint8Array(slice);
    const ec = computeRsEcc(dataCopy, spec.ecCodewordsPerBlock);
    blocks.push({ data: dataCopy, ec });
  }

  // Interleave data codewords, then EC codewords
  const interleaved = new Uint8Array(spec.totalCodewords);
  let out = 0;
  for (let i = 0; i < blockDataLen; i++) {
    for (let b = 0; b < blocks.length; b++) {
      interleaved[out++] = blocks[b].data[i];
    }
  }
  for (let i = 0; i < spec.ecCodewordsPerBlock; i++) {
    for (let b = 0; b < blocks.length; b++) {
      interleaved[out++] = blocks[b].ec[i];
    }
  }

  return { spec, blocks, interleaved };
}

function maskCondition(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return ((r + c) & 1) === 0;
    case 1: return (r & 1) === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return ((Math.floor(r / 2) + Math.floor(c / 3)) & 1) === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return ((((r * c) % 2) + ((r * c) % 3)) & 1) === 0;
    case 7: return ((((r + c) % 2) + ((r * c) % 3)) & 1) === 0;
    default: return false;
  }
}

function writeFormatInfo(modules: Uint8Array, size: number, mask: number): void {
  const bits = computeFormatBitsLevelL(mask);
  const bitAt = (idx: number) => (bits >>> idx) & 1;

  // Copy 1: around top-left finder (MSB = bit 14 -> LSB = bit 0)
  const copy1: Array<[number, number]> = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];
  for (let i = 0; i < 15; i++) {
    const [r, c] = copy1[i];
    modules[r * size + c] = bitAt(14 - i);
  }

  // Copy 2: bottom-left vertical (bits 14..8) + top-right horizontal (bits 7..0)
  for (let i = 0; i < 7; i++) {
    modules[(size - 1 - i) * size + 8] = bitAt(14 - i);
  }
  for (let i = 0; i < 8; i++) {
    modules[8 * size + (size - 8 + i)] = bitAt(7 - i);
  }
}

function evaluateMaskPenalty(modules: Uint8Array, size: number): number {
  let penalty = 0;

  // N1: 5+ consecutive same-color modules in rows & columns
  for (let r = 0; r < size; r++) {
    let runColor = modules[r * size];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      const val = modules[r * size + c];
      if (val === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = val;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      const val = modules[r * size + c];
      if (val === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = val;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // N2: 2x2 same-color blocks
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r * size + c];
      if (
        v === modules[r * size + c + 1] &&
        v === modules[(r + 1) * size + c] &&
        v === modules[(r + 1) * size + c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // N3: finder-like pattern 10111010000 or 00001011101
  const matchFinderPattern = (get: (i: number) => number, start: number): boolean => {
    const p1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
    const p2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
    let m1 = true;
    let m2 = true;
    for (let k = 0; k < 11; k++) {
      const v = get(start + k);
      if (v !== p1[k]) m1 = false;
      if (v !== p2[k]) m2 = false;
      if (!m1 && !m2) return false;
    }
    return m1 || m2;
  };
  for (let r = 0; r < size; r++) {
    const rowOff = r * size;
    for (let c = 0; c <= size - 11; c++) {
      if (matchFinderPattern((idx) => modules[rowOff + idx], c)) penalty += 40;
    }
  }
  for (let c = 0; c < size; c++) {
    for (let r = 0; r <= size - 11; r++) {
      if (matchFinderPattern((idx) => modules[idx * size + c], r)) penalty += 40;
    }
  }

  // N4: dark module ratio deviation from 50%
  let dark = 0;
  for (let i = 0; i < modules.length; i++) dark += modules[i];
  const pct = (dark * 100) / modules.length;
  const k = Math.floor(Math.abs(pct - 50) / 5);
  penalty += k * 10;

  return penalty;
}

/** Encode a UTF-8 string into a QR Code matrix (ECC Level L, Versions 1–6). */
export function encodeQrMatrix(text: string): QrMatrix {
  const { spec, interleaved } = encodeQrCodewords(text);
  const { version, size, alignmentCenters } = spec;

  const base = new Uint8Array(size * size);
  const isFunc = new Uint8Array(size * size);

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    base[r * size + c] = dark ? 1 : 0;
    isFunc[r * size + c] = 1;
  };

  // 1. Finder patterns (7x7) + 1-module white separators
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inOuter &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFunc(r, c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // 2. Timing patterns (row 6, col 6)
  for (let i = 8; i < size - 8; i++) {
    const dark = (i & 1) === 0;
    setFunc(6, i, dark);
    setFunc(i, 6, dark);
  }

  // 3. Alignment patterns (5x5), skipping overlaps with finder patterns
  for (const rCenter of alignmentCenters) {
    for (const cCenter of alignmentCenters) {
      if (
        (rCenter <= 8 && cCenter <= 8) ||
        (rCenter <= 8 && cCenter >= size - 8) ||
        (rCenter >= size - 8 && cCenter <= 8)
      ) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(rCenter + dr, cCenter + dc, dist !== 1);
        }
      }
    }
  }

  // 4. Dark module at (4*version + 9, 8)
  setFunc(4 * version + 9, 8, true);

  // 5. Reserve format information modules before data placement
  for (let i = 0; i <= 8; i++) {
    if (!isFunc[8 * size + i]) setFunc(8, i, false);
    if (!isFunc[i * size + 8]) setFunc(i, 8, false);
  }
  for (let i = 0; i < 8; i++) {
    if (!isFunc[8 * size + (size - 8 + i)]) setFunc(8, size - 8 + i, false);
  }
  for (let i = 0; i < 7; i++) {
    if (!isFunc[(size - 1 - i) * size + 8]) setFunc(size - 1 - i, 8, false);
  }

  // 6. Place interleaved data + EC bits in 2-column zig-zag strips (MSB first)
  let bitIndex = 0;
  const totalBits = interleaved.length * 8;
  let upward = true;
  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol = 5; // skip vertical timing column
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = rightCol - dx;
        const idx = r * size + c;
        if (isFunc[idx]) continue;
        let bit = 0;
        if (bitIndex < totalBits) {
          bit = (interleaved[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1;
          bitIndex++;
        }
        base[idx] = bit;
      }
    }
    upward = !upward;
  }

  // 7. Evaluate all 8 masks and choose the lowest-penalty pattern
  let bestModules: Uint8Array | null = null;
  let bestPenalty = Number.POSITIVE_INFINITY;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = new Uint8Array(base);
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        const idx = r * size + c;
        if (!isFunc[idx] && maskCondition(mask, r, c)) {
          candidate[idx] ^= 1;
        }
      }
    }
    writeFormatInfo(candidate, size, mask);
    const penalty = evaluateMaskPenalty(candidate, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestModules = candidate;
    }
  }

  return { version, size, modules: bestModules! };
}

export interface RenderQrUnicodeOptions {
  /** White border modules around the QR code (ISO/IEC 18004 full quiet zone default: 4). */
  quietZone?: number;
  /** Wrap each line in high-contrast black-on-white ANSI escapes (`\x1b[30;47m...\x1b[0m`, default true). */
  ansi?: boolean;
}

/**
 * Render `text` as a compact terminal QR Code packing 2 module rows per character line
 * using Unicode half-blocks (`▀`, `▄`, `█`, ` `) and high-contrast ANSI `\x1b[30;47m` / `\x1b[0m`.
 * Returns `null` if `text` exceeds Version 6 capacity (134 UTF-8 bytes).
 */
export function renderQrUnicodeLines(
  text: string,
  opts: RenderQrUnicodeOptions = {},
): string[] | null {
  if (!text || new TextEncoder().encode(text).length > QR_MAX_UTF8_BYTES) {
    return null;
  }
  const { size, modules } = encodeQrMatrix(text);
  const quiet = Math.max(0, Math.floor(opts.quietZone ?? 4));
  const useAnsi = opts.ansi !== false;
  const total = size + quiet * 2;

  const isDark = (r: number, c: number): boolean => {
    const mr = r - quiet;
    const mc = c - quiet;
    if (mr < 0 || mc < 0 || mr >= size || mc >= size) return false;
    return modules[mr * size + mc] === 1;
  };

  const lines: string[] = [];
  for (let r = 0; r < total; r += 2) {
    let row = "";
    for (let c = 0; c < total; c++) {
      const top = isDark(r, c);
      const bot = r + 1 < total ? isDark(r + 1, c) : false;
      if (top && bot) row += "█";
      else if (top) row += "▀";
      else if (bot) row += "▄";
      else row += " ";
    }
    lines.push(useAnsi ? `\x1b[30;47m${row}\x1b[0m` : row);
  }

  return lines;
}

export interface RenderQrPngOptions {
  /** White border modules around the QR code (default: 2). */
  quietZone?: number;
  /** Pixel width/height per QR module (default: 6). */
  moduleSize?: number;
}

export interface RenderedQrPng {
  base64: string;
  widthPx: number;
  heightPx: number;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EMPTY_BYTES = new Uint8Array(0);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = CRC32_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const chunk = Buffer.allocUnsafe(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, "ascii");
  chunk.set(data, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

/**
 * Render `text` as a zero-dependency 8-bit grayscale PNG (`IHDR` + `IDAT` + `IEND`)
 * encoded as base64 for terminal inline image protocols (Kitty / iTerm2).
 * Returns `null` if `text` is empty or exceeds Version 6 capacity (134 UTF-8 bytes).
 */
export function renderQrPng(
  text: string,
  opts: RenderQrPngOptions = {},
): RenderedQrPng | null {
  if (!text || new TextEncoder().encode(text).length > QR_MAX_UTF8_BYTES) {
    return null;
  }
  const { size, modules } = encodeQrMatrix(text);
  const quiet = Math.max(0, Math.floor(opts.quietZone ?? 2));
  const scale = Math.max(1, Math.floor(opts.moduleSize ?? 6));
  const totalModules = size + quiet * 2;
  const widthPx = totalModules * scale;
  const heightPx = totalModules * scale;

  const stride = 1 + widthPx;
  const raw = Buffer.alloc(heightPx * stride);
  for (let mr = 0; mr < totalModules; mr++) {
    const rowOff = mr * scale * stride;
    raw[rowOff] = 0; // PNG filter type 0 (None)
    for (let mc = 0; mc < totalModules; mc++) {
      const dark =
        mr >= quiet &&
        mc >= quiet &&
        mr < quiet + size &&
        mc < quiet + size &&
        modules[(mr - quiet) * size + (mc - quiet)] === 1;
      raw.fill(dark ? 0x00 : 0xff, rowOff + 1 + mc * scale, rowOff + 1 + (mc + 1) * scale);
    }
    for (let dy = 1; dy < scale; dy++) {
      raw.copy(raw, (mr * scale + dy) * stride, rowOff, rowOff + stride);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(widthPx, 0);
  ihdr.writeUInt32BE(heightPx, 4);
  ihdr[8] = 8; // 8-bit grayscale

  const png = Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", deflateSync(raw)),
    makePngChunk("IEND", EMPTY_BYTES),
  ]);

  return { base64: png.toString("base64"), widthPx, heightPx };
}
