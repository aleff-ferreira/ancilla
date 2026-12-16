import { createHash } from "node:crypto";
import * as zlib from "node:zlib";
import { isBlockedCaptureWindow, redactSecrets } from "../assistant/secrets.js";
import type {
  AxElement,
  AxSnapshot,
  DisplayInfo,
  ImageMimeType,
  Point,
  Rect,
  WindowInfo,
} from "./types.js";

export class PerceptionError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PerceptionError";
    this.code = code;
  }
}

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

// =====================================================================================================================
// Coordinate Mapping (norm1000 <-> frame <-> global <-> multi-display)
// =====================================================================================================================

export function norm1000ToAxis(v: number, size: number): number {
  if (!Number.isFinite(v)) {
    throw new PerceptionError("INVALID_COORDINATE", `Invalid norm1000 coordinate: ${v}`);
  }
  if (!Number.isFinite(size)) return 0;
  const intSize = Math.floor(size);
  if (intSize <= 1) return 0;
  const clamped = Math.max(0, Math.min(1000, v));
  return Math.min(intSize - 1, Math.floor((clamped * intSize) / 1000));
}

export function norm1000ToFrame(nx: number, ny: number, frameWidth: number, frameHeight: number): Point {
  return {
    x: norm1000ToAxis(nx, frameWidth),
    y: norm1000ToAxis(ny, frameHeight),
  };
}

export function norm1000RectToFrame(rect: Rect, frameWidth: number, frameHeight: number): Rect {
  if (
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height)
  ) {
    throw new PerceptionError("INVALID_COORDINATE", "Invalid norm1000 rectangle coordinates");
  }
  const intW = Number.isFinite(frameWidth) ? Math.floor(frameWidth) : 0;
  const intH = Number.isFinite(frameHeight) ? Math.floor(frameHeight) : 0;
  if (intW <= 0 || intH <= 0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  const cx = Math.max(0, Math.min(1000, rect.x));
  const cy = Math.max(0, Math.min(1000, rect.y));
  const cx2 = Math.max(cx, Math.min(1000, rect.x + Math.max(0, rect.width)));
  const cy2 = Math.max(cy, Math.min(1000, rect.y + Math.max(0, rect.height)));

  const x0 = Math.min(intW - 1, Math.floor((cx * intW) / 1000));
  const y0 = Math.min(intH - 1, Math.floor((cy * intH) / 1000));
  let x1 = Math.min(intW, Math.ceil((cx2 * intW) / 1000));
  let y1 = Math.min(intH, Math.ceil((cy2 * intH) / 1000));

  if (rect.width > 0 && x1 <= x0) x1 = Math.min(intW, x0 + 1);
  if (rect.height > 0 && y1 <= y0) y1 = Math.min(intH, y0 + 1);

  return {
    x: x0,
    y: y0,
    width: Math.max(0, x1 - x0),
    height: Math.max(0, y1 - y0),
  };
}

export function axisToNorm1000(px: number, size: number): number {
  if (!Number.isFinite(px)) {
    throw new PerceptionError("INVALID_COORDINATE", `Invalid frame coordinate: ${px}`);
  }
  if (!Number.isFinite(size)) return 0;
  const intSize = Math.floor(size);
  if (intSize <= 1) return 0;
  const clamped = Math.max(0, Math.min(intSize - 1, px));
  return Math.max(0, Math.min(999, Math.ceil((clamped * 1000) / intSize)));
}

export function frameToNorm1000(x: number, y: number, frameWidth: number, frameHeight: number): Point {
  return {
    x: axisToNorm1000(x, frameWidth),
    y: axisToNorm1000(y, frameHeight),
  };
}

export function frameToGlobal(
  x: number,
  y: number,
  shotWidth: number,
  shotHeight: number,
  display: DisplayInfo,
  regionPt?: Rect,
): Point {
  if (!Number.isFinite(x) || !Number.isFinite(y) || shotWidth <= 0 || shotHeight <= 0) {
    throw new PerceptionError("INVALID_COORDINATE", "Invalid frame-to-global mapping inputs");
  }
  const baseX = display.bounds.x + (regionPt ? regionPt.x : 0);
  const baseY = display.bounds.y + (regionPt ? regionPt.y : 0);
  const spanW = regionPt ? regionPt.width : display.bounds.width;
  const spanH = regionPt ? regionPt.height : display.bounds.height;
  const cx = Math.max(0, Math.min(shotWidth - 1, x)) + 0.5;
  const cy = Math.max(0, Math.min(shotHeight - 1, y)) + 0.5;
  return {
    x: baseX + (cx * spanW) / shotWidth,
    y: baseY + (cy * spanH) / shotHeight,
  };
}

export interface GlobalToDisplayFrameOptions {
  frameSizes?: ReadonlyMap<string, { width: number; height: number; regionPt?: Rect }>;
  clampNearest?: boolean;
}

export interface GlobalToDisplayFrameResult {
  display: DisplayInfo;
  x: number;
  y: number;
  shotWidth: number;
  shotHeight: number;
}

export function globalToDisplayFrame(
  gx: number,
  gy: number,
  displays: readonly DisplayInfo[],
  options?: GlobalToDisplayFrameOptions,
): GlobalToDisplayFrameResult | null {
  if (!Number.isFinite(gx) || !Number.isFinite(gy)) {
    throw new PerceptionError("INVALID_COORDINATE", "Invalid global coordinates");
  }
  if (displays.length === 0) return null;

  let target: DisplayInfo | null = null;
  for (const d of displays) {
    if (
      gx >= d.bounds.x &&
      gx < d.bounds.x + d.bounds.width &&
      gy >= d.bounds.y &&
      gy < d.bounds.y + d.bounds.height
    ) {
      target = d;
      break;
    }
  }

  if (!target) {
    if (!options?.clampNearest) return null;
    let bestDistSq = Number.POSITIVE_INFINITY;
    for (const d of displays) {
      const clampedX = Math.max(d.bounds.x, Math.min(d.bounds.x + d.bounds.width, gx));
      const clampedY = Math.max(d.bounds.y, Math.min(d.bounds.y + d.bounds.height, gy));
      const dx = gx - clampedX;
      const dy = gy - clampedY;
      const distSq = dx * dx + dy * dy;
      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        target = d;
      }
    }
    if (!target) return null;
  }

  const override = options?.frameSizes?.get(target.id);
  const regionPt = override?.regionPt;
  const shotWidth = Math.max(1, override?.width ?? (target.width > 0 ? target.width : Math.round(target.bounds.width * target.scaleFactor)));
  const shotHeight = Math.max(1, override?.height ?? (target.height > 0 ? target.height : Math.round(target.bounds.height * target.scaleFactor)));
  const spanW = Math.max(1e-6, regionPt ? regionPt.width : target.bounds.width);
  const spanH = Math.max(1e-6, regionPt ? regionPt.height : target.bounds.height);
  const localX = gx - target.bounds.x - (regionPt ? regionPt.x : 0);
  const localY = gy - target.bounds.y - (regionPt ? regionPt.y : 0);

  return {
    display: target,
    x: Math.min(shotWidth - 1, Math.max(0, Math.floor((localX * shotWidth) / spanW))),
    y: Math.min(shotHeight - 1, Math.max(0, Math.floor((localY * shotHeight) / spanH))),
    shotWidth,
    shotHeight,
  };
}

// =====================================================================================================================
// Pure-TS PNG Codec (Zero native addons; backed by node:zlib)
// =====================================================================================================================

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEFAULT_MAX_PNG_PIXELS = 16_777_216;
const DEFAULT_MAX_INFLATE_BYTES = 128 * 1024 * 1024;

let crc32Table: Uint32Array | null = null;

function getCrc32Table(): Uint32Array {
  if (crc32Table) return crc32Table;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  crc32Table = table;
  return table;
}

function crc32Fallback(bytes: Uint8Array, seed = 0): number {
  const table = getCrc32Table();
  let c = (seed ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i += 1) {
    c = (table[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8)) >>> 0;
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function crc32Png(typeBytes: Uint8Array, dataBytes: Uint8Array): number {
  const crcFn = (zlib as unknown as { crc32?: (data: Uint8Array, value?: number) => number }).crc32;
  if (typeof crcFn === "function") {
    return crcFn(dataBytes, crcFn(typeBytes)) >>> 0;
  }
  return crc32Fallback(dataBytes, crc32Fallback(typeBytes, 0)) >>> 0;
}

function readUint32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset]! << 24) |
      (buf[offset + 1]! << 16) |
      (buf[offset + 2]! << 8) |
      buf[offset + 3]!) >>>
    0
  );
}

function writeUint32BE(buf: Uint8Array, offset: number, val: number): void {
  buf[offset] = (val >>> 24) & 0xff;
  buf[offset + 1] = (val >>> 16) & 0xff;
  buf[offset + 2] = (val >>> 8) & 0xff;
  buf[offset + 3] = val & 0xff;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilterScanline(
  filterType: number,
  raw: Uint8Array,
  rawOffset: number,
  recon: Uint8Array,
  prev: Uint8Array | null,
  stride: number,
  bpp: number,
): void {
  if (filterType === 0) {
    recon.set(raw.subarray(rawOffset, rawOffset + stride));
    return;
  }
  if (filterType === 1) {
    for (let i = 0; i < stride; i += 1) {
      const left = i >= bpp ? recon[i - bpp]! : 0;
      recon[i] = (raw[rawOffset + i]! + left) & 0xff;
    }
    return;
  }
  if (filterType === 2) {
    for (let i = 0; i < stride; i += 1) {
      const up = prev ? prev[i]! : 0;
      recon[i] = (raw[rawOffset + i]! + up) & 0xff;
    }
    return;
  }
  if (filterType === 3) {
    for (let i = 0; i < stride; i += 1) {
      const left = i >= bpp ? recon[i - bpp]! : 0;
      const up = prev ? prev[i]! : 0;
      recon[i] = (raw[rawOffset + i]! + ((left + up) >> 1)) & 0xff;
    }
    return;
  }
  if (filterType === 4) {
    for (let i = 0; i < stride; i += 1) {
      const left = i >= bpp ? recon[i - bpp]! : 0;
      const up = prev ? prev[i]! : 0;
      const upLeft = prev && i >= bpp ? prev[i - bpp]! : 0;
      recon[i] = (raw[rawOffset + i]! + paethPredictor(left, up, upLeft)) & 0xff;
    }
    return;
  }
  throw new PerceptionError("INVALID_PNG", `Unsupported PNG filter type: ${filterType}`);
}

const ADAM7_X_START = [0, 4, 0, 2, 0, 1, 0];
const ADAM7_Y_START = [0, 0, 4, 0, 2, 0, 1];
const ADAM7_X_STEP = [8, 8, 4, 4, 2, 2, 1];
const ADAM7_Y_STEP = [8, 8, 8, 4, 4, 2, 2];

function extractSample(line: Uint8Array, pixelIndex: number, channelIndex: number, channels: number, bitDepth: number): number {
  if (bitDepth === 8) {
    return line[pixelIndex * channels + channelIndex]!;
  }
  if (bitDepth === 16) {
    return line[(pixelIndex * channels + channelIndex) * 2]!;
  }
  // Packed 1, 2, or 4 bits per sample (only valid for single-channel grayscale or indexed)
  const samplesPerByte = 8 / bitDepth;
  const byteIndex = Math.floor(pixelIndex / samplesPerByte);
  const subIndex = pixelIndex % samplesPerByte;
  const shift = 8 - bitDepth * (subIndex + 1);
  const mask = (1 << bitDepth) - 1;
  return (line[byteIndex]! >> shift) & mask;
}

export interface DecodePngOptions {
  maxPixels?: number;
  maxOutputLength?: number;
  verifyCrc?: boolean;
}

export function decodePng(buf: Uint8Array, opts?: DecodePngOptions): RgbaImage {
  if (buf.length < 24) {
    throw new PerceptionError("INVALID_PNG", "PNG buffer is too short");
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (buf[i] !== PNG_SIGNATURE[i]) {
      throw new PerceptionError("INVALID_PNG", "Invalid PNG signature");
    }
  }

  const verifyCrc = opts?.verifyCrc !== false;
  const maxPixels = opts?.maxPixels ?? DEFAULT_MAX_PNG_PIXELS;

  let pos = 8;
  let ihdrParsed = false;
  let iendSeen = false;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatChunks: Uint8Array[] = [];

  while (pos + 12 <= buf.length) {
    const length = readUint32BE(buf, pos);
    const typeOffset = pos + 4;
    const dataOffset = pos + 8;
    const crcOffset = dataOffset + length;
    if (length > 0x7fffffff || crcOffset + 4 > buf.length) {
      throw new PerceptionError("INVALID_PNG", "Truncated or malformed PNG chunk");
    }
    const typeBytes = buf.subarray(typeOffset, typeOffset + 4);
    const dataBytes = buf.subarray(dataOffset, dataOffset + length);
    const chunkType = String.fromCharCode(typeBytes[0]!, typeBytes[1]!, typeBytes[2]!, typeBytes[3]!);

    if (verifyCrc) {
      const expectedCrc = readUint32BE(buf, crcOffset);
      const actualCrc = crc32Png(typeBytes, dataBytes);
      if (actualCrc !== expectedCrc) {
        throw new PerceptionError("INVALID_PNG", `CRC mismatch in PNG chunk ${chunkType}`);
      }
    }

    if (chunkType === "IHDR") {
      if (ihdrParsed || length !== 13) {
        throw new PerceptionError("INVALID_PNG", "Invalid PNG IHDR chunk");
      }
      ihdrParsed = true;
      width = readUint32BE(dataBytes, 0);
      height = readUint32BE(dataBytes, 4);
      bitDepth = dataBytes[8]!;
      colorType = dataBytes[9]!;
      const compression = dataBytes[10]!;
      const filter = dataBytes[11]!;
      interlace = dataBytes[12]!;

      if (width === 0 || height === 0) {
        throw new PerceptionError("INVALID_PNG", "PNG dimensions must be positive");
      }
      if (width * height > maxPixels) {
        throw new PerceptionError("PNG_LIMIT_EXCEEDED", `PNG pixel count ${width * height} exceeds maxPixels ${maxPixels}`);
      }
      if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
        throw new PerceptionError("INVALID_PNG", "Unsupported PNG IHDR compression/filter/interlace mode");
      }
    } else if (chunkType === "PLTE") {
      if (length === 0 || length % 3 !== 0) {
        throw new PerceptionError("INVALID_PNG", "Invalid PNG PLTE chunk");
      }
      plte = dataBytes;
    } else if (chunkType === "tRNS") {
      trns = dataBytes;
    } else if (chunkType === "IDAT") {
      if (!ihdrParsed) {
        throw new PerceptionError("INVALID_PNG", "PNG IDAT appeared before IHDR");
      }
      idatChunks.push(dataBytes);
    } else if (chunkType === "IEND") {
      iendSeen = true;
      break;
    }

    pos = crcOffset + 4;
  }

  if (!ihdrParsed || !iendSeen || idatChunks.length === 0) {
    throw new PerceptionError("INVALID_PNG", "Incomplete PNG stream (missing IHDR, IDAT, or IEND)");
  }

  let channels = 0;
  let validDepths: number[] = [];
  if (colorType === 0) {
    channels = 1;
    validDepths = [1, 2, 4, 8, 16];
  } else if (colorType === 2) {
    channels = 3;
    validDepths = [8, 16];
  } else if (colorType === 3) {
    channels = 1;
    validDepths = [1, 2, 4, 8];
    if (!plte) throw new PerceptionError("INVALID_PNG", "Indexed PNG missing PLTE chunk");
  } else if (colorType === 4) {
    channels = 2;
    validDepths = [8, 16];
  } else if (colorType === 6) {
    channels = 4;
    validDepths = [8, 16];
  } else {
    throw new PerceptionError("INVALID_PNG", `Unsupported PNG color type: ${colorType}`);
  }

  if (!validDepths.includes(bitDepth)) {
    throw new PerceptionError("INVALID_PNG", `Unsupported bit depth ${bitDepth} for color type ${colorType}`);
  }

  let expectedRawBytes = 0;
  if (interlace === 0) {
    const stride = Math.ceil((width * channels * bitDepth) / 8);
    expectedRawBytes = height * (1 + stride);
  } else {
    for (let p = 0; p < 7; p += 1) {
      const pw = width <= ADAM7_X_START[p]! ? 0 : Math.ceil((width - ADAM7_X_START[p]!) / ADAM7_X_STEP[p]!);
      const ph = height <= ADAM7_Y_START[p]! ? 0 : Math.ceil((height - ADAM7_Y_START[p]!) / ADAM7_Y_STEP[p]!);
      if (pw > 0 && ph > 0) {
        const stride = Math.ceil((pw * channels * bitDepth) / 8);
        expectedRawBytes += ph * (1 + stride);
      }
    }
  }

  const maxOutputLength = opts?.maxOutputLength ?? Math.min(DEFAULT_MAX_INFLATE_BYTES, expectedRawBytes + 4096);
  const compressed = Buffer.concat(idatChunks);
  let raw: Buffer;
  try {
    raw = zlib.inflateSync(compressed, { maxOutputLength });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isLimit = /maxOutputLength|too large|buffer/i.test(msg);
    throw new PerceptionError(isLimit ? "PNG_LIMIT_EXCEEDED" : "INVALID_PNG", `Failed to inflate PNG IDAT: ${msg}`);
  }

  if (raw.length < expectedRawBytes) {
    throw new PerceptionError("INVALID_PNG", `PNG IDAT decompressed to ${raw.length} bytes, expected ${expectedRawBytes}`);
  }

  const out = new Uint8Array(width * height * 4);
  const bpp = Math.max(1, Math.ceil((channels * bitDepth) / 8));
  const grayMax = bitDepth < 8 ? (1 << bitDepth) - 1 : 255;
  const trnsGray = colorType === 0 && trns && trns.length >= 2 ? ((trns[0]! << 8) | trns[1]!) : null;
  const trnsRgb =
    colorType === 2 && trns && trns.length >= 6
      ? [
          bitDepth === 16 ? (trns[0]! << 8) | trns[1]! : trns[1]!,
          bitDepth === 16 ? (trns[2]! << 8) | trns[3]! : trns[3]!,
          bitDepth === 16 ? (trns[4]! << 8) | trns[5]! : trns[5]!,
        ]
      : null;

  const writePixel = (line: Uint8Array, px: number, dstX: number, dstY: number): void => {
    const outOff = (dstY * width + dstX) * 4;
    if (colorType === 6) {
      out[outOff] = extractSample(line, px, 0, 4, bitDepth);
      out[outOff + 1] = extractSample(line, px, 1, 4, bitDepth);
      out[outOff + 2] = extractSample(line, px, 2, 4, bitDepth);
      out[outOff + 3] = extractSample(line, px, 3, 4, bitDepth);
      return;
    }
    if (colorType === 2) {
      const r = extractSample(line, px, 0, 3, bitDepth);
      const g = extractSample(line, px, 1, 3, bitDepth);
      const b = extractSample(line, px, 2, 3, bitDepth);
      let a = 255;
      if (trnsRgb) {
        if (bitDepth === 16) {
          const base = px * 6;
          const r16 = (line[base]! << 8) | line[base + 1]!;
          const g16 = (line[base + 2]! << 8) | line[base + 3]!;
          const b16 = (line[base + 4]! << 8) | line[base + 5]!;
          if (r16 === trnsRgb[0] && g16 === trnsRgb[1] && b16 === trnsRgb[2]) a = 0;
        } else if (r === trnsRgb[0] && g === trnsRgb[1] && b === trnsRgb[2]) {
          a = 0;
        }
      }
      out[outOff] = r;
      out[outOff + 1] = g;
      out[outOff + 2] = b;
      out[outOff + 3] = a;
      return;
    }
    if (colorType === 0) {
      const sample = extractSample(line, px, 0, 1, bitDepth);
      const v = bitDepth < 8 ? Math.round((sample * 255) / grayMax) : sample;
      let a = 255;
      if (trnsGray !== null) {
        if (bitDepth === 16) {
          const v16 = (line[px * 2]! << 8) | line[px * 2 + 1]!;
          if (v16 === trnsGray) a = 0;
        } else if (sample === trnsGray) {
          a = 0;
        }
      }
      out[outOff] = v;
      out[outOff + 1] = v;
      out[outOff + 2] = v;
      out[outOff + 3] = a;
      return;
    }
    if (colorType === 4) {
      const g = extractSample(line, px, 0, 2, bitDepth);
      const a = extractSample(line, px, 1, 2, bitDepth);
      out[outOff] = g;
      out[outOff + 1] = g;
      out[outOff + 2] = g;
      out[outOff + 3] = a;
      return;
    }
    // colorType === 3 (Indexed PLTE)
    const idx = extractSample(line, px, 0, 1, bitDepth);
    const pOff = idx * 3;
    if (!plte || pOff + 2 >= plte.length) {
      throw new PerceptionError("INVALID_PNG", `PNG palette index out of range: ${idx}`);
    }
    out[outOff] = plte[pOff]!;
    out[outOff + 1] = plte[pOff + 1]!;
    out[outOff + 2] = plte[pOff + 2]!;
    out[outOff + 3] = trns && idx < trns.length ? trns[idx]! : 255;
  };

  let rawPos = 0;
  if (interlace === 0) {
    const stride = Math.ceil((width * channels * bitDepth) / 8);
    let prev: Uint8Array | null = null;
    let curr = new Uint8Array(stride);
    let alt = new Uint8Array(stride);
    for (let y = 0; y < height; y += 1) {
      const filterType = raw[rawPos]!;
      rawPos += 1;
      unfilterScanline(filterType, raw, rawPos, curr, prev, stride, bpp);
      rawPos += stride;
      for (let x = 0; x < width; x += 1) {
        writePixel(curr, x, x, y);
      }
      prev = curr;
      const tmp = alt;
      alt = curr;
      curr = tmp;
    }
  } else {
    for (let p = 0; p < 7; p += 1) {
      const xs = ADAM7_X_START[p]!;
      const ys = ADAM7_Y_START[p]!;
      const xStep = ADAM7_X_STEP[p]!;
      const yStep = ADAM7_Y_STEP[p]!;
      const pw = width <= xs ? 0 : Math.ceil((width - xs) / xStep);
      const ph = height <= ys ? 0 : Math.ceil((height - ys) / yStep);
      if (pw === 0 || ph === 0) continue;

      const stride = Math.ceil((pw * channels * bitDepth) / 8);
      let prev: Uint8Array | null = null;
      let curr = new Uint8Array(stride);
      let alt = new Uint8Array(stride);
      for (let py = 0; py < ph; py += 1) {
        const filterType = raw[rawPos]!;
        rawPos += 1;
        unfilterScanline(filterType, raw, rawPos, curr, prev, stride, bpp);
        rawPos += stride;
        const dstY = ys + py * yStep;
        for (let px = 0; px < pw; px += 1) {
          writePixel(curr, px, xs + px * xStep, dstY);
        }
        prev = curr;
        const tmp = alt;
        alt = curr;
        curr = tmp;
      }
    }
  }

  return { width, height, data: out };
}

export interface EncodePngOptions {
  colorType?: "rgba" | "rgb" | "auto";
  filter?: "none" | "sub" | "adaptive";
  compressionLevel?: number;
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const chunk = Buffer.allocUnsafe(12 + data.length);
  writeUint32BE(chunk, 0, data.length);
  chunk.write(type, 4, 4, "ascii");
  chunk.set(data, 8);
  const typeBytes = chunk.subarray(4, 8);
  const crc = crc32Png(typeBytes, data);
  writeUint32BE(chunk, 8 + data.length, crc);
  return chunk;
}

export function encodePng(img: RgbaImage, opts?: EncodePngOptions): Buffer {
  if (img.width <= 0 || img.height <= 0 || img.data.length !== img.width * img.height * 4) {
    throw new PerceptionError("INVALID_PNG", "Invalid RGBA image dimensions or buffer length for PNG encoding");
  }

  let useRgb = false;
  const mode = opts?.colorType ?? "auto";
  if (mode === "rgb") {
    useRgb = true;
  } else if (mode === "auto") {
    useRgb = true;
    const len = img.data.length;
    for (let i = 3; i < len; i += 4) {
      if (img.data[i] !== 255) {
        useRgb = false;
        break;
      }
    }
  }

  const channels = useRgb ? 3 : 4;
  const rowBytes = img.width * channels;
  const filtered = Buffer.allocUnsafe(img.height * (1 + rowBytes));
  const filterMode = opts?.filter ?? "sub";
  const rawRow = new Uint8Array(rowBytes);
  const subRow = filterMode === "adaptive" ? new Uint8Array(rowBytes) : null;

  for (let y = 0; y < img.height; y += 1) {
    const srcRowStart = y * img.width * 4;
    if (useRgb) {
      for (let x = 0; x < img.width; x += 1) {
        const si = srcRowStart + x * 4;
        const di = x * 3;
        rawRow[di] = img.data[si]!;
        rawRow[di + 1] = img.data[si + 1]!;
        rawRow[di + 2] = img.data[si + 2]!;
      }
    } else {
      rawRow.set(img.data.subarray(srcRowStart, srcRowStart + rowBytes));
    }

    const dstOffset = y * (1 + rowBytes);
    if (filterMode === "none") {
      filtered[dstOffset] = 0;
      filtered.set(rawRow, dstOffset + 1);
    } else if (filterMode === "sub") {
      filtered[dstOffset] = 1;
      for (let i = 0; i < rowBytes; i += 1) {
        const left = i >= channels ? rawRow[i - channels]! : 0;
        filtered[dstOffset + 1 + i] = (rawRow[i]! - left) & 0xff;
      }
    } else {
      // Adaptive: choose min-SAD between filter 0 (None) and filter 1 (Sub)
      let sadNone = 0;
      let sadSub = 0;
      for (let i = 0; i < rowBytes; i += 1) {
        const r = rawRow[i]!;
        sadNone += r < 128 ? r : 256 - r;
        const left = i >= channels ? rawRow[i - channels]! : 0;
        const s = (r - left) & 0xff;
        subRow![i] = s;
        sadSub += s < 128 ? s : 256 - s;
      }
      if (sadSub <= sadNone) {
        filtered[dstOffset] = 1;
        filtered.set(subRow!, dstOffset + 1);
      } else {
        filtered[dstOffset] = 0;
        filtered.set(rawRow, dstOffset + 1);
      }
    }
  }

  const ihdr = Buffer.allocUnsafe(13);
  writeUint32BE(ihdr, 0, img.width);
  writeUint32BE(ihdr, 4, img.height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = useRgb ? 2 : 6; // color type
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(filtered, { level: opts?.compressionLevel ?? 3 });

  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function isPngBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

export function ensureRgba(input: RgbaImage | Uint8Array | Buffer): RgbaImage {
  if (input instanceof Uint8Array) {
    if (!isPngBytes(input)) {
      throw new PerceptionError("UNSUPPORTED_IMAGE_FORMAT", "Pure-TS perception requires RGBA or PNG input");
    }
    return decodePng(input);
  }
  if (input.width <= 0 || input.height <= 0 || input.data.length !== input.width * input.height * 4) {
    throw new PerceptionError("INVALID_IMAGE", "Invalid RgbaImage dimensions or pixel buffer length");
  }
  return input;
}

// =====================================================================================================================
// RGBA Manipulation & Deterministic 5x7 Bitmap Font Drawing Primitives
// =====================================================================================================================

export function createRgba(width: number, height: number, fill?: readonly [number, number, number, number]): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  if (fill) {
    const [r, g, b, a] = fill;
    for (let i = 0; i < data.length; i += 4) {
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = a;
    }
  }
  return { width, height, data };
}

export function cloneRgba(img: RgbaImage): RgbaImage {
  return {
    width: img.width,
    height: img.height,
    data: new Uint8Array(img.data),
  };
}

export function cropRgba(img: RgbaImage, rect: Rect): RgbaImage {
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(img.width, Math.ceil(rect.x + rect.width));
  const y1 = Math.min(img.height, Math.ceil(rect.y + rect.height));
  const w = Math.max(0, x1 - x0);
  const h = Math.max(0, y1 - y0);
  if (w === 0 || h === 0) {
    return { width: 0, height: 0, data: new Uint8Array(0) };
  }
  const out = new Uint8Array(w * h * 4);
  const rowBytes = w * 4;
  for (let row = 0; row < h; row += 1) {
    const srcOff = ((y0 + row) * img.width + x0) * 4;
    out.set(img.data.subarray(srcOff, srcOff + rowBytes), row * rowBytes);
  }
  return { width: w, height: h, data: out };
}

export function scaleRgba(
  img: RgbaImage,
  targetWidth: number,
  targetHeight: number,
  interpolation: "bilinear" | "nearest" = "bilinear",
): RgbaImage {
  const outW = Math.max(1, Math.round(targetWidth));
  const outH = Math.max(1, Math.round(targetHeight));
  if (img.width <= 0 || img.height <= 0) {
    return { width: outW, height: outH, data: new Uint8Array(outW * outH * 4) };
  }
  if (outW === img.width && outH === img.height) {
    return cloneRgba(img);
  }
  const out = new Uint8Array(outW * outH * 4);

  if (interpolation === "nearest") {
    for (let y = 0; y < outH; y += 1) {
      const sy = Math.min(img.height - 1, Math.floor(((y + 0.5) * img.height) / outH));
      for (let x = 0; x < outW; x += 1) {
        const sx = Math.min(img.width - 1, Math.floor(((x + 0.5) * img.width) / outW));
        const si = (sy * img.width + sx) * 4;
        const di = (y * outW + x) * 4;
        out[di] = img.data[si]!;
        out[di + 1] = img.data[si + 1]!;
        out[di + 2] = img.data[si + 2]!;
        out[di + 3] = img.data[si + 3]!;
      }
    }
    return { width: outW, height: outH, data: out };
  }

  for (let y = 0; y < outH; y += 1) {
    const fy = ((y + 0.5) * img.height) / outH - 0.5;
    const y0 = Math.max(0, Math.min(img.height - 1, Math.floor(fy)));
    const y1 = Math.max(0, Math.min(img.height - 1, y0 + 1));
    const wy = Math.max(0, Math.min(1, fy - y0));
    for (let x = 0; x < outW; x += 1) {
      const fx = ((x + 0.5) * img.width) / outW - 0.5;
      const x0 = Math.max(0, Math.min(img.width - 1, Math.floor(fx)));
      const x1 = Math.max(0, Math.min(img.width - 1, x0 + 1));
      const wx = Math.max(0, Math.min(1, fx - x0));

      const i00 = (y0 * img.width + x0) * 4;
      const i10 = (y0 * img.width + x1) * 4;
      const i01 = (y1 * img.width + x0) * 4;
      const i11 = (y1 * img.width + x1) * 4;
      const di = (y * outW + x) * 4;

      const w00 = (1 - wx) * (1 - wy);
      const w10 = wx * (1 - wy);
      const w01 = (1 - wx) * wy;
      const w11 = wx * wy;

      out[di] = Math.round(img.data[i00]! * w00 + img.data[i10]! * w10 + img.data[i01]! * w01 + img.data[i11]! * w11);
      out[di + 1] = Math.round(
        img.data[i00 + 1]! * w00 + img.data[i10 + 1]! * w10 + img.data[i01 + 1]! * w01 + img.data[i11 + 1]! * w11,
      );
      out[di + 2] = Math.round(
        img.data[i00 + 2]! * w00 + img.data[i10 + 2]! * w10 + img.data[i01 + 2]! * w01 + img.data[i11 + 2]! * w11,
      );
      out[di + 3] = Math.round(
        img.data[i00 + 3]! * w00 + img.data[i10 + 3]! * w10 + img.data[i01 + 3]! * w01 + img.data[i11 + 3]! * w11,
      );
    }
  }

  return { width: outW, height: outH, data: out };
}

function blendPixel(data: Uint8Array, idx: number, r: number, g: number, b: number, a: number): void {
  if (a <= 0) return;
  if (a >= 255) {
    data[idx] = r;
    data[idx + 1] = g;
    data[idx + 2] = b;
    data[idx + 3] = 255;
    return;
  }
  const inv = 255 - a;
  data[idx] = Math.round((r * a + data[idx]! * inv) / 255);
  data[idx + 1] = Math.round((g * a + data[idx + 1]! * inv) / 255);
  data[idx + 2] = Math.round((b * a + data[idx + 2]! * inv) / 255);
  data[idx + 3] = Math.min(255, data[idx + 3]! + Math.round((a * (255 - data[idx + 3]!)) / 255));
}

export function blitRgba(dst: RgbaImage, src: RgbaImage, dx: number, dy: number, alphaBlend = true): void {
  const startX = Math.max(0, Math.round(dx));
  const startY = Math.max(0, Math.round(dy));
  const endX = Math.min(dst.width, Math.round(dx) + src.width);
  const endY = Math.min(dst.height, Math.round(dy) + src.height);
  const offX = Math.round(dx);
  const offY = Math.round(dy);

  for (let y = startY; y < endY; y += 1) {
    const sy = y - offY;
    for (let x = startX; x < endX; x += 1) {
      const sx = x - offX;
      const si = (sy * src.width + sx) * 4;
      const di = (y * dst.width + x) * 4;
      if (alphaBlend) {
        blendPixel(dst.data, di, src.data[si]!, src.data[si + 1]!, src.data[si + 2]!, src.data[si + 3]!);
      } else {
        dst.data[di] = src.data[si]!;
        dst.data[di + 1] = src.data[si + 1]!;
        dst.data[di + 2] = src.data[si + 2]!;
        dst.data[di + 3] = src.data[si + 3]!;
      }
    }
  }
}

export function fillRectRgba(
  img: RgbaImage,
  rect: Rect,
  color: readonly [number, number, number, number],
): void {
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(img.width, Math.ceil(rect.x + rect.width));
  const y1 = Math.min(img.height, Math.ceil(rect.y + rect.height));
  if (x1 <= x0 || y1 <= y0) return;

  const [r, g, b, a] = color;
  if (a <= 0) return;
  for (let y = y0; y < y1; y += 1) {
    const rowBase = y * img.width;
    for (let x = x0; x < x1; x += 1) {
      blendPixel(img.data, (rowBase + x) * 4, r, g, b, a);
    }
  }
}

export function strokeRectRgba(
  img: RgbaImage,
  rect: Rect,
  color: readonly [number, number, number, number],
  thickness = 1,
): void {
  const t = Math.max(1, Math.round(thickness));
  const x = Math.round(rect.x);
  const y = Math.round(rect.y);
  const w = Math.round(rect.width);
  const h = Math.round(rect.height);
  if (w <= 0 || h <= 0) return;
  fillRectRgba(img, { x, y, width: w, height: Math.min(t, h) }, color);
  if (h > t) {
    fillRectRgba(img, { x, y: y + h - Math.min(t, h), width: w, height: Math.min(t, h) }, color);
  }
  if (h > 2 * t) {
    const innerH = h - 2 * t;
    fillRectRgba(img, { x, y: y + t, width: Math.min(t, w), height: innerH }, color);
    if (w > t) {
      fillRectRgba(img, { x: x + w - Math.min(t, w), y: y + t, width: Math.min(t, w), height: innerH }, color);
    }
  }
}

export function drawLineRgba(
  img: RgbaImage,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  color: readonly [number, number, number, number],
  thickness = 1,
): void {
  let ix0 = Math.round(x0);
  let iy0 = Math.round(y0);
  const ix1 = Math.round(x1);
  const iy1 = Math.round(y1);
  const dx = Math.abs(ix1 - ix0);
  const dy = Math.abs(iy1 - iy0);
  const sx = ix0 < ix1 ? 1 : -1;
  const sy = iy0 < iy1 ? 1 : -1;
  let err = dx - dy;
  const half = Math.floor(Math.max(1, thickness) / 2);

  while (true) {
    fillRectRgba(img, { x: ix0 - half, y: iy0 - half, width: Math.max(1, thickness), height: Math.max(1, thickness) }, color);
    if (ix0 === ix1 && iy0 === iy1) break;
    const e2 = 2 * err;
    if (e2 > -dy) {
      err -= dy;
      ix0 += sx;
    }
    if (e2 < dx) {
      err += dx;
      iy0 += sy;
    }
  }
}

const FONT_5X7: Record<string, readonly number[]> = {
  " ": [0, 0, 0, 0, 0, 0, 0],
  "#": [0b01010, 0b01010, 0b11111, 0b01010, 0b11111, 0b01010, 0b01010],
  "-": [0b00000, 0b00000, 0b00000, 0b11111, 0b00000, 0b00000, 0b00000],
  "−": [0b00000, 0b00000, 0b00000, 0b11111, 0b00000, 0b00000, 0b00000],
  ".": [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b01100, 0b01100],
  ",": [0b00000, 0b00000, 0b00000, 0b00000, 0b01100, 0b00100, 0b01000],
  ":": [0b00000, 0b01100, 0b01100, 0b00000, 0b01100, 0b01100, 0b00000],
  ";": [0b00000, 0b01100, 0b01100, 0b00000, 0b01100, 0b00100, 0b01000],
  "_": [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b11111],
  "/": [0b00001, 0b00010, 0b00010, 0b00100, 0b01000, 0b01000, 0b10000],
  "\\": [0b10000, 0b01000, 0b01000, 0b00100, 0b00010, 0b00010, 0b00001],
  "?": [0b01110, 0b10001, 0b00001, 0b00110, 0b00100, 0b00000, 0b00100],
  "!": [0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00000, 0b00100],
  "+": [0b00000, 0b00100, 0b00100, 0b11111, 0b00100, 0b00100, 0b00000],
  "=": [0b00000, 0b00000, 0b11111, 0b00000, 0b11111, 0b00000, 0b00000],
  "*": [0b00000, 0b10101, 0b01110, 0b11111, 0b01110, 0b10101, 0b00000],
  "(": [0b00010, 0b00100, 0b01000, 0b01000, 0b01000, 0b00100, 0b00010],
  ")": [0b01000, 0b00100, 0b00010, 0b00010, 0b00010, 0b00100, 0b01000],
  "[": [0b01110, 0b01000, 0b01000, 0b01000, 0b01000, 0b01000, 0b01110],
  "]": [0b01110, 0b00010, 0b00010, 0b00010, 0b00010, 0b00010, 0b01110],
  '"': [0b01010, 0b01010, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000],
  "'": [0b00100, 0b00100, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000],
  "•": [0b00000, 0b01110, 0b11111, 0b11111, 0b11111, 0b01110, 0b00000],
  "×": [0b00000, 0b10001, 0b01010, 0b00100, 0b01010, 0b10001, 0b00000],
  "□": [0b11111, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b11111],
  "0": [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
  "1": [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  "2": [0b01110, 0b10001, 0b00001, 0b00010, 0b00100, 0b01000, 0b11111],
  "3": [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110],
  "4": [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
  "5": [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
  "6": [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
  "7": [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
  "8": [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
  "9": [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
  A: [0b01110, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
  B: [0b11110, 0b10001, 0b10001, 0b11110, 0b10001, 0b10001, 0b11110],
  C: [0b01110, 0b10001, 0b10000, 0b10000, 0b10000, 0b10001, 0b01110],
  D: [0b11100, 0b10010, 0b10001, 0b10001, 0b10001, 0b10010, 0b11100],
  E: [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b11111],
  F: [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b10000],
  G: [0b01110, 0b10001, 0b10000, 0b10111, 0b10001, 0b10001, 0b01111],
  H: [0b10001, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
  I: [0b01110, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  J: [0b00111, 0b00010, 0b00010, 0b00010, 0b10010, 0b10010, 0b01100],
  K: [0b10001, 0b10010, 0b10100, 0b11000, 0b10100, 0b10010, 0b10001],
  L: [0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b11111],
  M: [0b10001, 0b11011, 0b10101, 0b10101, 0b10001, 0b10001, 0b10001],
  N: [0b10001, 0b11001, 0b10101, 0b10011, 0b10001, 0b10001, 0b10001],
  O: [0b01110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
  P: [0b11110, 0b10001, 0b10001, 0b11110, 0b10000, 0b10000, 0b10000],
  Q: [0b01110, 0b10001, 0b10001, 0b10001, 0b10101, 0b10010, 0b01101],
  R: [0b11110, 0b10001, 0b10001, 0b11110, 0b10100, 0b10010, 0b10001],
  S: [0b01111, 0b10000, 0b10000, 0b01110, 0b00001, 0b00001, 0b11110],
  T: [0b11111, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100],
  U: [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
  V: [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01010, 0b00100],
  W: [0b10001, 0b10001, 0b10001, 0b10101, 0b10101, 0b11011, 0b10001],
  X: [0b10001, 0b10001, 0b01010, 0b00100, 0b01010, 0b10001, 0b10001],
  Y: [0b10001, 0b10001, 0b01010, 0b00100, 0b00100, 0b00100, 0b00100],
  Z: [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b10000, 0b11111],
  a: [0b00000, 0b00000, 0b01110, 0b00001, 0b01111, 0b10001, 0b01111],
  b: [0b10000, 0b10000, 0b11110, 0b10001, 0b10001, 0b10001, 0b11110],
  c: [0b00000, 0b00000, 0b01110, 0b10000, 0b10000, 0b10001, 0b01110],
  d: [0b00001, 0b00001, 0b01111, 0b10001, 0b10001, 0b10001, 0b01111],
  e: [0b00000, 0b00000, 0b01110, 0b10001, 0b11111, 0b10000, 0b01110],
  f: [0b00110, 0b01001, 0b01000, 0b11100, 0b01000, 0b01000, 0b01000],
  g: [0b00000, 0b01111, 0b10001, 0b10001, 0b01111, 0b00001, 0b01110],
  h: [0b10000, 0b10000, 0b11110, 0b10001, 0b10001, 0b10001, 0b10001],
  i: [0b00100, 0b00000, 0b01100, 0b00100, 0b00100, 0b00100, 0b01110],
  j: [0b00010, 0b00000, 0b00110, 0b00010, 0b00010, 0b10010, 0b01100],
  k: [0b10000, 0b10000, 0b10010, 0b10100, 0b11000, 0b10100, 0b10010],
  l: [0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  m: [0b00000, 0b00000, 0b11010, 0b10101, 0b10101, 0b10001, 0b10001],
  n: [0b00000, 0b00000, 0b11110, 0b10001, 0b10001, 0b10001, 0b10001],
  o: [0b00000, 0b00000, 0b01110, 0b10001, 0b10001, 0b10001, 0b01110],
  p: [0b00000, 0b11110, 0b10001, 0b10001, 0b11110, 0b10000, 0b10000],
  q: [0b00000, 0b01111, 0b10001, 0b10001, 0b01111, 0b00001, 0b00001],
  r: [0b00000, 0b00000, 0b10110, 0b11001, 0b10000, 0b10000, 0b10000],
  s: [0b00000, 0b00000, 0b01111, 0b10000, 0b01110, 0b00001, 0b11110],
  t: [0b01000, 0b01000, 0b11100, 0b01000, 0b01000, 0b01001, 0b00110],
  u: [0b00000, 0b00000, 0b10001, 0b10001, 0b10001, 0b10011, 0b01101],
  v: [0b00000, 0b00000, 0b10001, 0b10001, 0b10001, 0b01010, 0b00100],
  w: [0b00000, 0b00000, 0b10001, 0b10001, 0b10101, 0b10101, 0b01010],
  x: [0b00000, 0b00000, 0b10001, 0b01010, 0b00100, 0b01010, 0b10001],
  y: [0b00000, 0b10001, 0b10001, 0b01111, 0b00001, 0b10001, 0b01110],
  z: [0b00000, 0b00000, 0b11111, 0b00010, 0b00100, 0b01000, 0b11111],
};

export function drawText5x7Rgba(
  img: RgbaImage,
  text: string,
  x: number,
  y: number,
  color: readonly [number, number, number, number],
  scale = 1,
): void {
  const s = Math.max(1, Math.round(scale));
  let cursorX = Math.round(x);
  const startY = Math.round(y);
  for (const ch of text) {
    const glyph = FONT_5X7[ch] ?? FONT_5X7[ch.toUpperCase()] ?? FONT_5X7["?"];
    if (glyph) {
      for (let row = 0; row < 7; row += 1) {
        const bits = glyph[row]!;
        for (let col = 0; col < 5; col += 1) {
          if ((bits & (1 << (4 - col))) !== 0) {
            fillRectRgba(img, { x: cursorX + col * s, y: startY + row * s, width: s, height: s }, color);
          }
        }
      }
    }
    cursorX += 6 * s;
  }
}

// =====================================================================================================================
// Change-Gated FrameRing & changed_rect Diffing
// =====================================================================================================================

export interface FrameRingConfig {
  capacity?: number;
  gridWidth?: number;
  gridHeight?: number;
  pixelDiffThreshold?: number;
  minChangedCells?: number;
  heartbeatMs?: number;
}

export interface FrameRingPushInput {
  rgba: RgbaImage;
  encoded?: Buffer;
  mimeType?: ImageMimeType;
  displayId: string;
  scale?: number;
  timestampMs?: number;
  nowMs?: number;
}

export interface FrameRingEntry {
  seq: number;
  timestampMs: number;
  displayId: string;
  width: number;
  height: number;
  scale: number;
  changed: boolean;
  unchanged: boolean;
  heartbeat: boolean;
  changedRect?: Rect;
  changedFraction: number;
  meanAbsDiff: number;
  lumaGrid: Uint8Array;
  rgba: RgbaImage;
  encoded?: Buffer;
  mimeType?: ImageMimeType;
}

export interface FrameRingPushResult {
  accepted: boolean;
  unchanged: boolean;
  entry: FrameRingEntry;
}

export interface StaleTargetOptions {
  referenceSeq: number;
  x: number;
  y: number;
  width?: number;
  height?: number;
  radiusPx?: number;
  patchSize?: number;
  patchMadThreshold?: number;
  minAgeMs?: number;
  nowMs?: number;
}

export interface StaleTargetResult {
  stale: boolean;
  reason?: "changed_rect_overlap" | "patch_diff" | "frame_evicted";
  mad?: number;
}

function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

export class FrameRing {
  private readonly capacity: number;
  private readonly gridWidth: number;
  private readonly gridHeight: number;
  private readonly pixelDiffThreshold: number;
  private readonly minChangedCells: number;
  private readonly heartbeatMs: number;
  private readonly entries: FrameRingEntry[] = [];
  private nextSeq = 1;
  private lastEmitAt = 0;
  private lastChangeAt = 0;
  private cachedDimKey = "";
  private cachedXMap: Uint32Array | null = null;
  private cachedYMap: Uint32Array | null = null;

  constructor(config?: FrameRingConfig) {
    this.capacity = Math.max(1, config?.capacity ?? 8);
    this.gridWidth = Math.max(8, config?.gridWidth ?? 256);
    this.gridHeight = Math.max(8, config?.gridHeight ?? 160);
    this.pixelDiffThreshold = Math.max(0, config?.pixelDiffThreshold ?? 6);
    this.minChangedCells = Math.max(1, config?.minChangedCells ?? 1);
    this.heartbeatMs = Math.max(0, config?.heartbeatMs ?? 1000);
  }

  private getSampleMaps(w: number, h: number): { xMap: Uint32Array; yMap: Uint32Array } {
    const key = `${w}x${h}`;
    if (this.cachedDimKey === key && this.cachedXMap && this.cachedYMap) {
      return { xMap: this.cachedXMap, yMap: this.cachedYMap };
    }
    const xMap = new Uint32Array(this.gridWidth);
    const yMap = new Uint32Array(this.gridHeight);
    for (let gx = 0; gx < this.gridWidth; gx += 1) {
      xMap[gx] = Math.min(w - 1, Math.floor(((gx + 0.5) * w) / this.gridWidth));
    }
    for (let gy = 0; gy < this.gridHeight; gy += 1) {
      yMap[gy] = Math.min(h - 1, Math.floor(((gy + 0.5) * h) / this.gridHeight));
    }
    this.cachedDimKey = key;
    this.cachedXMap = xMap;
    this.cachedYMap = yMap;
    return { xMap, yMap };
  }

  private computeLumaGrid(rgba: RgbaImage): Uint8Array {
    const { width: w, height: h, data } = rgba;
    const { xMap, yMap } = this.getSampleMaps(w, h);
    const grid = new Uint8Array(this.gridWidth * this.gridHeight);
    for (let gy = 0; gy < this.gridHeight; gy += 1) {
      const sy = yMap[gy]!;
      const rowOff = sy * w;
      const gOff = gy * this.gridWidth;
      for (let gx = 0; gx < this.gridWidth; gx += 1) {
        const pi = (rowOff + xMap[gx]!) * 4;
        grid[gOff + gx] = (77 * data[pi]! + 150 * data[pi + 1]! + 29 * data[pi + 2]!) >> 8;
      }
    }
    return grid;
  }

  push(input: FrameRingPushInput): FrameRingPushResult {
    const nowMs = input.nowMs ?? input.timestampMs ?? Date.now();
    const timestampMs = input.timestampMs ?? nowMs;
    const w = input.rgba.width;
    const h = input.rgba.height;
    const scale = input.scale ?? 1;
    const prev = this.entries[this.entries.length - 1];

    if (!prev || prev.width !== w || prev.height !== h || prev.displayId !== input.displayId) {
      const currGrid = this.computeLumaGrid(input.rgba);
      const entry: FrameRingEntry = {
        seq: this.nextSeq++,
        timestampMs,
        displayId: input.displayId,
        width: w,
        height: h,
        scale,
        changed: true,
        unchanged: false,
        heartbeat: false,
        changedRect: { x: 0, y: 0, width: w, height: h },
        changedFraction: 1,
        meanAbsDiff: 255,
        lumaGrid: currGrid,
        rgba: input.rgba,
        ...(input.encoded !== undefined ? { encoded: input.encoded } : {}),
        ...(input.mimeType !== undefined ? { mimeType: input.mimeType } : {}),
      };
      this.appendEntry(entry);
      this.lastEmitAt = nowMs;
      this.lastChangeAt = nowMs;
      return { accepted: true, unchanged: false, entry };
    }

    const currData = input.rgba.data;
    const prevData = prev.rgba.data;
    const currBuf = Buffer.isBuffer(currData)
      ? currData
      : Buffer.from(currData.buffer, currData.byteOffset, currData.byteLength);
    const prevBuf = Buffer.isBuffer(prevData)
      ? prevData
      : Buffer.from(prevData.buffer, prevData.byteOffset, prevData.byteLength);
    if (currBuf.length === prevBuf.length && Buffer.compare(currBuf, prevBuf) === 0) {
      if (nowMs - this.lastEmitAt >= this.heartbeatMs) {
        const entry: FrameRingEntry = {
          seq: this.nextSeq++,
          timestampMs,
          displayId: input.displayId,
          width: w,
          height: h,
          scale,
          changed: false,
          unchanged: true,
          heartbeat: true,
          changedFraction: 0,
          meanAbsDiff: 0,
          lumaGrid: prev.lumaGrid,
          rgba: prev.rgba,
          ...(prev.encoded !== undefined ? { encoded: prev.encoded } : {}),
          ...(prev.mimeType !== undefined ? { mimeType: prev.mimeType } : {}),
        };
        this.appendEntry(entry);
        this.lastEmitAt = nowMs;
        return { accepted: true, unchanged: true, entry };
      }
      return { accepted: false, unchanged: true, entry: prev };
    }

    const currGrid = this.computeLumaGrid(input.rgba);
    let changedCells = 0;
    let totalDiff = 0;
    let minGx = this.gridWidth;
    let maxGx = -1;
    let minGy = this.gridHeight;
    let maxGy = -1;

    for (let gy = 0; gy < this.gridHeight; gy += 1) {
      const gOff = gy * this.gridWidth;
      for (let gx = 0; gx < this.gridWidth; gx += 1) {
        const idx = gOff + gx;
        const diff = Math.abs(currGrid[idx]! - prev.lumaGrid[idx]!);
        totalDiff += diff;
        if (diff > this.pixelDiffThreshold) {
          changedCells += 1;
          if (gx < minGx) minGx = gx;
          if (gx > maxGx) maxGx = gx;
          if (gy < minGy) minGy = gy;
          if (gy > maxGy) maxGy = gy;
        }
      }
    }

    const totalCells = this.gridWidth * this.gridHeight;
    const meanAbsDiff = totalDiff / totalCells;

    if (changedCells >= this.minChangedCells && maxGx >= minGx && maxGy >= minGy) {
      const x0 = Math.floor((minGx * w) / this.gridWidth);
      const y0 = Math.floor((minGy * h) / this.gridHeight);
      const x1 = Math.min(w, Math.ceil(((maxGx + 1) * w) / this.gridWidth));
      const y1 = Math.min(h, Math.ceil(((maxGy + 1) * h) / this.gridHeight));
      const changedRect: Rect = {
        x: x0,
        y: y0,
        width: Math.max(1, x1 - x0),
        height: Math.max(1, y1 - y0),
      };
      const entry: FrameRingEntry = {
        seq: this.nextSeq++,
        timestampMs,
        displayId: input.displayId,
        width: w,
        height: h,
        scale,
        changed: true,
        unchanged: false,
        heartbeat: false,
        changedRect,
        changedFraction: changedCells / totalCells,
        meanAbsDiff,
        lumaGrid: currGrid,
        rgba: input.rgba,
        ...(input.encoded !== undefined ? { encoded: input.encoded } : {}),
        ...(input.mimeType !== undefined ? { mimeType: input.mimeType } : {}),
      };
      this.appendEntry(entry);
      this.lastEmitAt = nowMs;
      this.lastChangeAt = nowMs;
      return { accepted: true, unchanged: false, entry };
    }

    // Sub-cell pixel scan fallback when grid sampling missed small UI changes (e.g. 1px, 5x5, 2x14 caret)
    if (this.minChangedCells <= 1 && currData.length >= w * h * 4 && prevData.length >= w * h * 4) {
      let changedPixels = 0;
      let pixelDiffSum = 0;
      let minPx = w;
      let maxPx = -1;
      let minPy = h;
      let maxPy = -1;
      for (let y = 0; y < h; y += 1) {
        const rowOff = y * w;
        for (let x = 0; x < w; x += 1) {
          const pi = (rowOff + x) * 4;
          const pr = prevData[pi]!;
          const pg = prevData[pi + 1]!;
          const pb = prevData[pi + 2]!;
          const cr = currData[pi]!;
          const cg = currData[pi + 1]!;
          const cb = currData[pi + 2]!;
          if (pr === cr && pg === cg && pb === cb) continue;
          const l1 = (77 * pr + 150 * pg + 29 * pb) >> 8;
          const l2 = (77 * cr + 150 * cg + 29 * cb) >> 8;
          const diff = Math.abs(l2 - l1);
          pixelDiffSum += diff;
          if (diff > this.pixelDiffThreshold) {
            changedPixels += 1;
            if (x < minPx) minPx = x;
            if (x > maxPx) maxPx = x;
            if (y < minPy) minPy = y;
            if (y > maxPy) maxPy = y;
          }
        }
      }
      if (changedPixels > 0 && maxPx >= minPx && maxPy >= minPy) {
        const totalPixels = Math.max(1, w * h);
        const changedRect: Rect = {
          x: minPx,
          y: minPy,
          width: maxPx - minPx + 1,
          height: maxPy - minPy + 1,
        };
        const entry: FrameRingEntry = {
          seq: this.nextSeq++,
          timestampMs,
          displayId: input.displayId,
          width: w,
          height: h,
          scale,
          changed: true,
          unchanged: false,
          heartbeat: false,
          changedRect,
          changedFraction: changedPixels / totalPixels,
          meanAbsDiff: pixelDiffSum / totalPixels,
          lumaGrid: currGrid,
          rgba: input.rgba,
          ...(input.encoded !== undefined ? { encoded: input.encoded } : {}),
          ...(input.mimeType !== undefined ? { mimeType: input.mimeType } : {}),
        };
        this.appendEntry(entry);
        this.lastEmitAt = nowMs;
        this.lastChangeAt = nowMs;
        return { accepted: true, unchanged: false, entry };
      }
    }

    if (nowMs - this.lastEmitAt >= this.heartbeatMs) {
      const entry: FrameRingEntry = {
        seq: this.nextSeq++,
        timestampMs,
        displayId: input.displayId,
        width: w,
        height: h,
        scale,
        changed: false,
        unchanged: true,
        heartbeat: true,
        changedFraction: 0,
        meanAbsDiff,
        lumaGrid: prev.lumaGrid,
        rgba: prev.rgba,
        ...(prev.encoded !== undefined ? { encoded: prev.encoded } : {}),
        ...(prev.mimeType !== undefined ? { mimeType: prev.mimeType } : {}),
      };
      this.appendEntry(entry);
      this.lastEmitAt = nowMs;
      return { accepted: true, unchanged: true, entry };
    }

    return { accepted: false, unchanged: true, entry: prev };
  }

  private appendEntry(entry: FrameRingEntry): void {
    this.entries.push(entry);
    while (this.entries.length > this.capacity) {
      this.entries.shift();
    }
  }

  latest(): FrameRingEntry | undefined {
    return this.entries[this.entries.length - 1];
  }

  getBySeq(seq: number): FrameRingEntry | undefined {
    return this.entries.find((e) => e.seq === seq);
  }

  list(): readonly FrameRingEntry[] {
    return this.entries;
  }

  clear(): void {
    this.entries.length = 0;
    this.lastEmitAt = 0;
    this.lastChangeAt = 0;
  }

  isScreenStable(quietMs: number, nowMs = Date.now()): boolean {
    if (this.entries.length === 0) return false;
    return nowMs - this.lastChangeAt >= quietMs;
  }

  isTargetStale(opts: StaleTargetOptions): StaleTargetResult {
    const ref = this.entries.find((e) => e.seq === opts.referenceSeq);
    const latest = this.entries[this.entries.length - 1];
    if (!ref || !latest) {
      return { stale: true, reason: "frame_evicted" };
    }
    if (ref.seq === latest.seq) {
      return { stale: false };
    }

    const radius = opts.radiusPx ?? 48;
    const targetRect: Rect =
      opts.width && opts.height && opts.width > 0 && opts.height > 0
        ? { x: opts.x, y: opts.y, width: opts.width, height: opts.height }
        : { x: opts.x - radius, y: opts.y - radius, width: radius * 2, height: radius * 2 };

    for (const entry of this.entries) {
      if (entry.seq > opts.referenceSeq && entry.changed && entry.changedRect) {
        if (entry.displayId === ref.displayId && rectsIntersect(entry.changedRect, targetRect)) {
          return { stale: true, reason: "changed_rect_overlap" };
        }
      }
    }

    if (ref.width !== latest.width || ref.height !== latest.height || ref.displayId !== latest.displayId) {
      return { stale: true, reason: "changed_rect_overlap" };
    }

    const nowMs = opts.nowMs ?? latest.timestampMs;
    const minAgeMs = opts.minAgeMs ?? 1500;
    if (minAgeMs > 0 && nowMs - ref.timestampMs < minAgeMs) {
      return { stale: false };
    }

    const patchSize = Math.max(3, opts.patchSize ?? 17);
    const half = Math.floor(patchSize / 2);
    const cx = Math.max(0, Math.min(ref.width - 1, Math.round(opts.x)));
    const cy = Math.max(0, Math.min(ref.height - 1, Math.round(opts.y)));
    const x0 = Math.max(0, cx - half);
    const y0 = Math.max(0, cy - half);
    const x1 = Math.min(ref.width, cx + half + 1);
    const y1 = Math.min(ref.height, cy + half + 1);
    let diffSum = 0;
    let count = 0;
    for (let y = y0; y < y1; y += 1) {
      const row = y * ref.width;
      for (let x = x0; x < x1; x += 1) {
        const i = (row + x) * 4;
        const l1 = (77 * ref.rgba.data[i]! + 150 * ref.rgba.data[i + 1]! + 29 * ref.rgba.data[i + 2]!) >> 8;
        const l2 = (77 * latest.rgba.data[i]! + 150 * latest.rgba.data[i + 1]! + 29 * latest.rgba.data[i + 2]!) >> 8;
        diffSum += Math.abs(l1 - l2);
        count += 1;
      }
    }
    const mad = count > 0 ? diffSum / count : 0;
    const threshold = opts.patchMadThreshold ?? 8;
    if (mad > threshold) {
      return { stale: true, reason: "patch_diff", mad };
    }
    return { stale: false, mad };
  }
}

export interface ChangedRegionCropResult {
  cropped: boolean;
  rect: Rect;
  rgba: RgbaImage;
  png: Buffer;
}

export function cropChangedRegion(
  entry: Pick<FrameRingEntry, "rgba" | "width" | "height" | "changedRect">,
  padPx = 24,
  maxAreaFraction = 0.3,
): ChangedRegionCropResult | null {
  if (!entry.changedRect || entry.width <= 0 || entry.height <= 0) return null;
  const r = entry.changedRect;
  const areaFraction = (r.width * r.height) / (entry.width * entry.height);
  if (areaFraction >= maxAreaFraction) return null;

  const x0 = Math.max(0, Math.floor(r.x - padPx));
  const y0 = Math.max(0, Math.floor(r.y - padPx));
  const x1 = Math.min(entry.width, Math.ceil(r.x + r.width + padPx));
  const y1 = Math.min(entry.height, Math.ceil(r.y + r.height + padPx));
  const rect: Rect = {
    x: x0,
    y: y0,
    width: Math.max(1, x1 - x0),
    height: Math.max(1, y1 - y0),
  };
  const rgba = cropRgba(entry.rgba, rect);
  const png = encodePng(rgba, { colorType: "auto", filter: "sub", compressionLevel: 3 });
  return { cropped: true, rect, rgba, png };
}

// =====================================================================================================================
// inspect(x, y, w, h) High-Res Region Crop & Upscale
// =====================================================================================================================

export interface InspectRegionOptions {
  x: number;
  y: number;
  w: number;
  h: number;
  coordSpace?: "frame" | "norm1000";
  maxScale?: number;
  maxEdgePx?: number;
  interpolation?: "bilinear" | "nearest";
}

export interface InspectRegionResult {
  cropRect: Rect;
  width: number;
  height: number;
  scale: number;
  rgba: RgbaImage;
  png: Buffer;
}

export function inspectRegion(
  frame: RgbaImage | Uint8Array | Buffer,
  opts: InspectRegionOptions,
): InspectRegionResult {
  const rgbaFrame = ensureRgba(frame);
  if (
    !Number.isFinite(opts.x) ||
    !Number.isFinite(opts.y) ||
    !Number.isFinite(opts.w) ||
    !Number.isFinite(opts.h) ||
    opts.w <= 0 ||
    opts.h <= 0
  ) {
    throw new PerceptionError("INVALID_INSPECT_RECT", "inspect region width and height must be positive finite numbers");
  }

  const rawRect: Rect =
    opts.coordSpace === "norm1000"
      ? norm1000RectToFrame({ x: opts.x, y: opts.y, width: opts.w, height: opts.h }, rgbaFrame.width, rgbaFrame.height)
      : { x: opts.x, y: opts.y, width: opts.w, height: opts.h };

  const x0 = Math.max(0, Math.floor(rawRect.x));
  const y0 = Math.max(0, Math.floor(rawRect.y));
  const x1 = Math.min(rgbaFrame.width, Math.ceil(rawRect.x + rawRect.width));
  const y1 = Math.min(rgbaFrame.height, Math.ceil(rawRect.y + rawRect.height));
  const cw = x1 - x0;
  const ch = y1 - y0;
  if (cw <= 0 || ch <= 0) {
    throw new PerceptionError("INVALID_INSPECT_RECT", "inspect region lies outside the frame bounds");
  }

  const cropRect: Rect = { x: x0, y: y0, width: cw, height: ch };
  const maxScale = Math.max(1, opts.maxScale ?? 4);
  const maxEdgePx = Math.max(1, opts.maxEdgePx ?? 640);
  const longEdge = Math.max(cw, ch);
  const scale = Math.min(maxScale, maxEdgePx / longEdge);
  const outW = Math.max(1, Math.min(maxEdgePx, Math.round(cw * scale)));
  const outH = Math.max(1, Math.min(maxEdgePx, Math.round(ch * scale)));

  const cropped = cropRgba(rgbaFrame, cropRect);
  const scaled = scaleRgba(cropped, outW, outH, opts.interpolation ?? "bilinear");
  const png = encodePng(scaled, { colorType: "auto", filter: "sub", compressionLevel: 6 });

  return {
    cropRect,
    width: outW,
    height: outH,
    scale,
    rgba: scaled,
    png,
  };
}

// =====================================================================================================================
// Set-of-Mark (SoM) Visual Overlay Renderer
// =====================================================================================================================

const SOM_PALETTE: readonly [number, number, number][] = [
  [229, 57, 53],   // Red
  [30, 136, 229],  // Blue
  [67, 160, 71],   // Green
  [251, 140, 0],   // Orange
  [142, 36, 170],  // Purple
  [0, 137, 123],   // Teal
  [216, 27, 96],   // Magenta
  [57, 73, 171],   // Indigo
];

export interface SomRenderOptions {
  elements: readonly AxElement[];
  fontScale?: number;
  boxThickness?: number;
  fillAlpha?: number;
  maxLabels?: number;
}

export interface SomRenderResult {
  rgba: RgbaImage;
  png: Buffer;
  labeledRefs: number[];
  pillRects: Rect[];
}

export function renderSomOverlay(
  frame: RgbaImage | Uint8Array | Buffer,
  options: SomRenderOptions,
): SomRenderResult {
  const base = cloneRgba(ensureRgba(frame));
  const { safe } = filterSecureAxTree(options.elements);

  const frameRect: Rect = { x: 0, y: 0, width: base.width, height: base.height };
  const visible = safe.filter(
    (el) => el.visible !== false && el.bounds.width > 0 && el.bounds.height > 0 && rectsIntersect(el.bounds, frameRect),
  );
  const prioritized = [
    ...visible.filter((el) => el.actionable && el.enabled),
    ...visible.filter((el) => !el.actionable || !el.enabled),
  ].slice(0, options.maxLabels ?? 150);

  const fontScale = Math.max(1, Math.round(options.fontScale ?? (base.width >= 1200 ? 2 : 1)));
  const boxThickness = Math.max(1, Math.round(options.boxThickness ?? 2));
  const fillAlpha = Math.max(0, Math.min(255, options.fillAlpha ?? 20));
  const labeledRefs: number[] = [];
  const pillRects: Rect[] = [];

  for (const el of prioritized) {
    const [cr, cg, cb] = SOM_PALETTE[Math.abs(el.ref - 1) % SOM_PALETTE.length]!;
    const bx = Math.max(0, Math.round(el.bounds.x));
    const by = Math.max(0, Math.round(el.bounds.y));
    const bx2 = Math.min(base.width, Math.round(el.bounds.x + el.bounds.width));
    const by2 = Math.min(base.height, Math.round(el.bounds.y + el.bounds.height));
    const bw = bx2 - bx;
    const bh = by2 - by;
    if (bw <= 0 || bh <= 0) continue;

    if (fillAlpha > 0) {
      fillRectRgba(base, { x: bx, y: by, width: bw, height: bh }, [cr, cg, cb, fillAlpha]);
    }
    strokeRectRgba(base, { x: bx, y: by, width: bw, height: bh }, [cr, cg, cb, 235], boxThickness);

    const label = `#${el.ref}`;
    const textW = (label.length * 6 - 1) * fontScale;
    const pillW = Math.min(base.width, textW + 4 * fontScale);
    const pillH = Math.min(base.height, 7 * fontScale + 4 * fontScale);
    const maxPx = Math.max(0, base.width - pillW);
    const maxPy = Math.max(0, base.height - pillH);

    const candidates: Array<{ x: number; y: number }> = [
      { x: bx, y: by - pillH },
      { x: bx, y: by },
      { x: bx + bw - pillW, y: by },
      { x: bx, y: by + bh - pillH },
      { x: bx + bw - pillW, y: by + bh - pillH },
    ].map((c) => ({
      x: Math.max(0, Math.min(maxPx, c.x)),
      y: Math.max(0, Math.min(maxPy, c.y)),
    }));

    let chosen = candidates[0]!;
    for (const c of candidates) {
      const rect: Rect = { x: c.x, y: c.y, width: pillW, height: pillH };
      if (!pillRects.some((existing) => rectsIntersect(existing, rect))) {
        chosen = c;
        break;
      }
    }

    const pillRect: Rect = { x: chosen.x, y: chosen.y, width: pillW, height: pillH };
    pillRects.push(pillRect);
    fillRectRgba(base, pillRect, [cr, cg, cb, 235]);
    strokeRectRgba(base, pillRect, [255, 255, 255, 220], 1);
    drawText5x7Rgba(base, label, pillRect.x + 2 * fontScale, pillRect.y + 2 * fontScale, [255, 255, 255, 255], fontScale);
    labeledRefs.push(el.ref);
  }

  const png = encodePng(base, { colorType: "auto", filter: "sub", compressionLevel: 3 });
  return { rgba: base, png, labeledRefs, pillRects };
}

// =====================================================================================================================
// AX Processing: Secure/Password Subtree Exclusion, Redaction, Formatting, Query & Mode Selection
// =====================================================================================================================

const ZERO_WIDTH_STRIP_RE = /[\u200b-\u200d\u2060\ufeff]/g;
const UNSEEN_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u200e-\u200f\u2028-\u202e\u2061-\u2069]/g;

const SECURE_ROLES = new Set([
  "password",
  "password_text",
  "role_password_text",
  "secure_text_field",
  "axsecuretextfield",
  "securetextfield",
]);

const ACTIONABLE_ROLES = new Set([
  "button",
  "push_button",
  "toggle_button",
  "check_box",
  "checkbox",
  "radio_button",
  "radio",
  "menu_item",
  "menuitem",
  "menu",
  "tab",
  "tab_item",
  "link",
  "hyperlink",
  "text_field",
  "textfield",
  "searchfield",
  "search_field",
  "textarea",
  "text_area",
  "entry",
  "combo_box",
  "combobox",
  "dropdown",
  "select",
  "slider",
  "spin_button",
  "switch",
  "list_item",
  "tree_item",
  "cell",
]);

export function normalizeAxRole(role: string): string {
  return role
    .trim()
    .toLowerCase()
    .replace(/^ax/, "")
    .replace(/[\s-]+/g, "_");
}

export function isSensitiveWindowTitle(appName: string, windowTitle: string): boolean {
  return isBlockedCaptureWindow(appName, windowTitle);
}

export function isPasswordOrSecureElement(
  el: Pick<AxElement, "role" | "roleCode" | "isPassword" | "sensitive" | "states">,
): boolean {
  if (el.isPassword === true || el.sensitive === true) return true;
  if (el.roleCode === 40) return true;
  const rawRole = el.role.trim().toLowerCase();
  const normRole = normalizeAxRole(el.role);
  if (SECURE_ROLES.has(rawRole) || SECURE_ROLES.has(normRole)) return true;
  const states = el.states ?? [];
  for (const s of states) {
    const low = s.trim().toLowerCase();
    if (low === "password") return true;
    if (low === "protected" && /(text|field|edit|input)/.test(normRole)) return true;
  }
  return false;
}

export function filterSecureAxTree(elements: readonly AxElement[]): {
  safe: AxElement[];
  suppressedCount: number;
} {
  const byNodeId = new Map<string, AxElement>();
  const childrenByNodeId = new Map<string, string[]>();
  const secureNodeIds = new Set<string>();
  const directUnsafeIndices = new Set<number>();

  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i]!;
    if (el.nodeId) {
      byNodeId.set(el.nodeId, el);
    }
    if (el.parentId && el.nodeId) {
      let list = childrenByNodeId.get(el.parentId);
      if (!list) {
        list = [];
        childrenByNodeId.set(el.parentId, list);
      }
      list.push(el.nodeId);
    }
    if (isPasswordOrSecureElement(el)) {
      directUnsafeIndices.add(i);
      if (el.nodeId) {
        secureNodeIds.add(el.nodeId);
      }
    }
  }

  // Downward BFS propagation from all password/secure nodes to every descendant
  const queue = [...secureNodeIds];
  while (queue.length > 0) {
    const id = queue.shift()!;
    const children = childrenByNodeId.get(id);
    if (!children) continue;
    for (const childId of children) {
      if (!secureNodeIds.has(childId)) {
        secureNodeIds.add(childId);
        queue.push(childId);
      }
    }
  }

  // Upward ancestor verification in case parent links exist without full intermediate registration
  const hasSecureAncestor = (el: AxElement): boolean => {
    const visited = new Set<string>();
    let curParent = el.parentId;
    while (curParent) {
      if (secureNodeIds.has(curParent)) return true;
      if (visited.has(curParent)) break;
      visited.add(curParent);
      const parentEl = byNodeId.get(curParent);
      if (!parentEl) break;
      if (isPasswordOrSecureElement(parentEl)) {
        secureNodeIds.add(curParent);
        return true;
      }
      curParent = parentEl.parentId;
    }
    return false;
  };

  const safe: AxElement[] = [];
  let suppressedCount = 0;
  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i]!;
    const isSecure =
      directUnsafeIndices.has(i) ||
      (el.nodeId !== undefined && secureNodeIds.has(el.nodeId)) ||
      hasSecureAncestor(el);
    if (isSecure) {
      suppressedCount += 1;
    } else {
      safe.push(el);
    }
  }

  return { safe, suppressedCount };
}

export function cleanAxText(value: unknown, maxLen = 120): string {
  if (value === undefined || value === null) return "";
  const stripped = String(value)
    .replace(ZERO_WIDTH_STRIP_RE, "")
    .replace(UNSEEN_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) return "";
  const redacted = redactSecrets(stripped).text;
  if (redacted.length <= maxLen) return redacted;
  return `${redacted.slice(0, Math.max(1, maxLen - 1))}…`;
}

export function isAxElementActionable(el: Pick<AxElement, "role" | "actionable" | "actions">): boolean {
  if (el.actionable) return true;
  if (el.actions && el.actions.length > 0) return true;
  return ACTIONABLE_ROLES.has(normalizeAxRole(el.role));
}

export interface BuildAxSnapshotInput {
  app: string;
  pid: number;
  startTime: number;
  windowId?: string;
  windowTitle?: string;
  tableId: string;
  seq: number;
  elements: readonly AxElement[];
  windows?: readonly WindowInfo[];
  maxElements?: number;
  prevHash?: string;
  prevTableId?: string;
  clipToFrame?: Rect;
  includeStatic?: boolean;
}

export function buildAxSnapshot(input: BuildAxSnapshotInput): AxSnapshot {
  const { safe, suppressedCount } = filterSecureAxTree(input.elements);
  const sensitiveWindow = isSensitiveWindowTitle(input.app, input.windowTitle ?? "");

  const filtered: AxElement[] = [];
  for (const el of safe) {
    if (el.visible === false || el.bounds.width <= 0 || el.bounds.height <= 0) continue;
    let bounds = el.bounds;
    if (input.clipToFrame) {
      if (!rectsIntersect(bounds, input.clipToFrame)) continue;
      const x0 = Math.max(input.clipToFrame.x, bounds.x);
      const y0 = Math.max(input.clipToFrame.y, bounds.y);
      const x1 = Math.min(input.clipToFrame.x + input.clipToFrame.width, bounds.x + bounds.width);
      const y1 = Math.min(input.clipToFrame.y + input.clipToFrame.height, bounds.y + bounds.height);
      if (x1 <= x0 || y1 <= y0) continue;
      bounds = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    }

    const actionable = isAxElementActionable(el);
    if (input.includeStatic === false && !actionable) continue;

    const cleanName = cleanAxText(el.name, 120);
    const cleanValue = el.value !== undefined ? cleanAxText(el.value, 160) : undefined;
    const cleanDesc = el.description !== undefined ? cleanAxText(el.description, 160) : undefined;
    const center: Point = {
      x: Math.round(bounds.x + bounds.width / 2),
      y: Math.round(bounds.y + bounds.height / 2),
    };

    filtered.push({
      ...el,
      name: cleanName,
      bounds,
      center,
      actionable,
      ...(cleanValue !== undefined ? { value: cleanValue } : {}),
      ...(cleanDesc !== undefined ? { description: cleanDesc } : {}),
    });
  }

  // Actionable-first stable rank sort
  const ranked = filtered.map((el, idx) => ({
    el,
    idx,
    rank: el.actionable && el.enabled ? 0 : el.enabled ? 1 : 2,
  }));
  ranked.sort((a, b) => a.rank - b.rank || a.idx - b.idx);

  const totalBeforeCap = ranked.length;
  const maxElements = Math.max(1, input.maxElements ?? 150);
  const capped = ranked.slice(0, maxElements).map((item, i) => ({
    ...item.el,
    ref: i + 1,
  }));
  const truncated = totalBeforeCap > capped.length;

  const cleanApp = cleanAxText(input.app, 120);
  const cleanWindowTitle = input.windowTitle !== undefined ? cleanAxText(input.windowTitle, 120) : undefined;

  const hashPayload = JSON.stringify({
    app: cleanApp,
    pid: input.pid,
    startTime: input.startTime,
    windowTitle: cleanWindowTitle ?? "",
    elements: capped.map((e) => [
      e.ref,
      e.role,
      e.name,
      e.value ?? "",
      e.center?.x ?? 0,
      e.center?.y ?? 0,
      e.bounds.width,
      e.bounds.height,
      e.focused,
      e.enabled,
      e.states ?? [],
    ]),
  });
  const hash = createHash("sha256").update(hashPayload).digest("hex");
  const unchanged = Boolean(
    input.prevHash &&
      input.prevHash === hash &&
      (input.prevTableId === undefined || input.prevTableId === input.tableId),
  );

  const snapshot: AxSnapshot = {
    app: cleanApp,
    pid: input.pid,
    startTime: input.startTime,
    ...(input.windowId !== undefined ? { windowId: input.windowId } : {}),
    ...(cleanWindowTitle !== undefined ? { windowTitle: cleanWindowTitle } : {}),
    tableId: input.tableId,
    seq: input.seq,
    hash,
    unchanged,
    elements: capped,
    windows: [...(input.windows ?? [])],
    suppressedSensitiveCount: suppressedCount,
    ...(sensitiveWindow ? { sensitiveWindow: true } : {}),
    ...(truncated ? { truncated: true, totalBeforeCap } : {}),
  };

  snapshot.textTable = formatAxTable(snapshot);
  return snapshot;
}

export function formatAxTable(snapshot: AxSnapshot): string {
  const appLabel = cleanAxText(snapshot.app, 60);
  if (snapshot.unchanged) {
    return `[untrusted UI tree: app="${appLabel}" pid=${snapshot.pid} table=${snapshot.tableId} seq=${snapshot.seq} unchanged=true elements=${snapshot.elements.length}]`;
  }

  const headerParts = [
    `app="${appLabel}"`,
    `pid=${snapshot.pid}`,
    `table=${snapshot.tableId}`,
    `seq=${snapshot.seq}`,
    `elements=${snapshot.elements.length}`,
  ];
  if (snapshot.truncated && snapshot.totalBeforeCap !== undefined) {
    headerParts.push(`truncated_from=${snapshot.totalBeforeCap}`);
  }
  if (snapshot.suppressedSensitiveCount > 0) {
    headerParts.push(`suppressed_sensitive=${snapshot.suppressedSensitiveCount}`);
  }
  if (snapshot.sensitiveWindow) {
    headerParts.push("sensitive_window=true");
  }

  const lines = [`[untrusted UI tree: ${headerParts.join(" ")}]`];
  for (const el of snapshot.elements) {
    const cx = el.center?.x ?? Math.round(el.bounds.x + el.bounds.width / 2);
    const cy = el.center?.y ?? Math.round(el.bounds.y + el.bounds.height / 2);
    const tags: string[] = [];
    if (el.focused) tags.push("focused");
    if (!el.enabled) tags.push("disabled");
    for (const s of el.states ?? []) {
      if (s && s !== "focused" && s !== "disabled" && !tags.includes(s)) {
        tags.push(s);
      }
    }
    const namePart = el.name ? ` "${el.name}"` : "";
    const tagPart = tags.length > 0 ? ` [${tags.join(",")}]` : "";
    const valPart = el.value !== undefined && el.value !== "" ? ` val="${el.value}"` : "";
    lines.push(`#${el.ref} ${el.role}${namePart} @${cx},${cy}${tagPart}${valPart}`);
  }
  return lines.join("\n");
}

export function formatAxStateSummary(snapshot: AxSnapshot, maxItems = 40): string {
  const limit = Math.max(1, maxItems);
  const items = snapshot.elements.slice(0, limit).map((el) => {
    const namePart = el.name ? ` "${el.name}"` : "";
    const valPart = el.value ? `=${JSON.stringify(el.value)}` : "";
    const focusPart = el.focused ? "*" : "";
    return `#${el.ref}${focusPart} ${el.role}${namePart}${valPart}`;
  });
  return items.join(" | ");
}

export interface AxQueryFilter {
  role?: string | string[];
  query?: string;
  regex?: string;
  actionableOnly?: boolean;
  enabledOnly?: boolean;
  focusedOnly?: boolean;
  bounds?: Rect;
  limit?: number;
}

export function axQuery(snapshot: AxSnapshot, filter: AxQueryFilter): AxElement[] {
  const roleSet =
    filter.role === undefined
      ? null
      : new Set((Array.isArray(filter.role) ? filter.role : [filter.role]).map((r) => normalizeAxRole(r)));

  const queryLower = filter.query?.trim().toLowerCase() ?? "";
  let compiledRegex: RegExp | null = null;
  if (filter.regex) {
    try {
      compiledRegex = new RegExp(filter.regex.slice(0, 200), "i");
    } catch {
      compiledRegex = null;
    }
  }

  const results: AxElement[] = [];
  const limit = filter.limit !== undefined ? Math.max(1, filter.limit) : Number.POSITIVE_INFINITY;

  for (const el of snapshot.elements) {
    if (filter.actionableOnly && !el.actionable) continue;
    if (filter.enabledOnly && !el.enabled) continue;
    if (filter.focusedOnly && !el.focused) continue;
    if (roleSet && !roleSet.has(normalizeAxRole(el.role))) continue;
    if (filter.bounds && !rectsIntersect(el.bounds, filter.bounds)) continue;

    const hay = `${el.role} ${el.name} ${el.value ?? ""} ${el.description ?? ""}`;
    if (queryLower && !hay.toLowerCase().includes(queryLower)) continue;
    if (compiledRegex && !compiledRegex.test(hay)) continue;

    results.push(el);
    if (results.length >= limit) break;
  }

  return results;
}

// =====================================================================================================================
// Text-First Efficiency Decision Helper
// =====================================================================================================================

export interface PerceptionModeInput {
  axSnapshot?: AxSnapshot | null;
  lastFrame?: Pick<
    FrameRingEntry,
    "changed" | "changedFraction" | "changedRect" | "timestampMs" | "width" | "height"
  > | null;
  intent?: "observe" | "act" | "verify" | "visual";
  visualQuery?: boolean;
  includeScreenshot?: boolean;
  activeWindowBounds?: Rect;
  minActionableForAxMode?: number;
  sparseCoverageThreshold?: number;
  diffCropThreshold?: number;
  maxFrameAgeMs?: number;
  nowMs?: number;
}

export interface PerceptionDecision {
  mode: "ax_only" | "som_visual" | "visual";
  captureScreenshot: boolean;
  attachSoM: boolean;
  imageStrategy: "none" | "diff_crop" | "full";
  reason: string;
  axActionableCount: number;
  axSparse: boolean;
}

const OPAQUE_SURFACE_ROLES = new Set(["canvas", "webview", "web_area", "video", "terminal", "image"]);

export function evaluatePerceptionMode(input: PerceptionModeInput): PerceptionDecision {
  const axSnapshot = input.axSnapshot ?? null;
  const actionableElements = axSnapshot
    ? axSnapshot.elements.filter((el) => el.visible !== false && el.enabled && el.actionable)
    : [];
  const axActionableCount = actionableElements.length;
  const minActionable = input.minActionableForAxMode ?? 3;

  const activeWindowBounds =
    input.activeWindowBounds && input.activeWindowBounds.width > 0 && input.activeWindowBounds.height > 0
      ? input.activeWindowBounds
      : axSnapshot?.windows.find((w) => w.id === axSnapshot.windowId && w.bounds.width > 0 && w.bounds.height > 0)?.bounds;

  const opaqueElements = axSnapshot
    ? axSnapshot.elements.filter((el) => el.visible !== false && OPAQUE_SURFACE_ROLES.has(normalizeAxRole(el.role)))
    : [];
  let hasDominantOpaqueSurface = false;
  if (opaqueElements.length > 0 && activeWindowBounds) {
    const winArea = activeWindowBounds.width * activeWindowBounds.height;
    let totalOpaqueArea = 0;
    for (const el of opaqueElements) {
      const ix0 = Math.max(activeWindowBounds.x, el.bounds.x);
      const iy0 = Math.max(activeWindowBounds.y, el.bounds.y);
      const ix1 = Math.min(activeWindowBounds.x + activeWindowBounds.width, el.bounds.x + el.bounds.width);
      const iy1 = Math.min(activeWindowBounds.y + activeWindowBounds.height, el.bounds.y + el.bounds.height);
      const area = ix1 > ix0 && iy1 > iy0 ? (ix1 - ix0) * (iy1 - iy0) : 0;
      totalOpaqueArea += area;
      if (area / winArea >= 0.35) {
        hasDominantOpaqueSurface = true;
        break;
      }
    }
    if (!hasDominantOpaqueSurface && totalOpaqueArea / winArea >= 0.35) {
      hasDominantOpaqueSurface = true;
    }
  }

  const hasOpaqueRole =
    opaqueElements.length > 0 && (hasDominantOpaqueSurface || axActionableCount < minActionable);

  let lowCoverage = false;
  if (axSnapshot && activeWindowBounds) {
    const winArea = activeWindowBounds.width * activeWindowBounds.height;
    let coveredArea = 0;
    for (const el of actionableElements) {
      coveredArea += Math.max(0, el.bounds.width) * Math.max(0, el.bounds.height);
    }
    const threshold = input.sparseCoverageThreshold ?? 0.08;
    if (coveredArea / winArea < threshold && axActionableCount < minActionable) {
      lowCoverage = true;
    }
  }

  const axSparse = !axSnapshot || axActionableCount < minActionable || hasOpaqueRole || lowCoverage;

  if (input.includeScreenshot === false && axSnapshot) {
    return {
      mode: "ax_only",
      captureScreenshot: false,
      attachSoM: false,
      imageStrategy: "none",
      reason: "screenshot_explicitly_disabled",
      axActionableCount,
      axSparse,
    };
  }

  if (input.visualQuery === true || input.intent === "visual") {
    return {
      mode: axSparse ? "som_visual" : "visual",
      captureScreenshot: true,
      attachSoM: axSparse && axActionableCount > 0,
      imageStrategy: "full",
      reason: "explicit_visual_query",
      axActionableCount,
      axSparse,
    };
  }

  if (axSparse) {
    const reason = !axSnapshot
      ? "ax_unavailable"
      : hasOpaqueRole
        ? "opaque_canvas_or_webview"
        : "sparse_ax_tree";
    return {
      mode: "som_visual",
      captureScreenshot: true,
      attachSoM: axActionableCount > 0,
      imageStrategy: "full",
      reason,
      axActionableCount,
      axSparse: true,
    };
  }

  if (input.includeScreenshot === true) {
    const diffThreshold = input.diffCropThreshold ?? 0.3;
    const useDiffCrop = Boolean(
      input.lastFrame?.changedRect &&
        input.lastFrame.changedFraction > 0 &&
        input.lastFrame.changedFraction < diffThreshold,
    );
    return {
      mode: "visual",
      captureScreenshot: true,
      attachSoM: false,
      imageStrategy: useDiffCrop ? "diff_crop" : "full",
      reason: useDiffCrop ? "rich_ax_with_diff_crop" : "rich_ax_with_requested_screenshot",
      axActionableCount,
      axSparse: false,
    };
  }

  return {
    mode: "ax_only",
    captureScreenshot: false,
    attachSoM: false,
    imageStrategy: "none",
    reason: "rich_ax_sufficient",
    axActionableCount,
    axSparse: false,
  };
}
