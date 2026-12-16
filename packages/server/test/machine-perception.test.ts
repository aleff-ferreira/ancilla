import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as zlib from "node:zlib";
import { MockMachineBackend } from "../src/machine/backends/mock.js";
import {
  FrameRing,
  PerceptionError,
  axQuery,
  axisToNorm1000,
  buildAxSnapshot,
  cleanAxText,
  crc32Png,
  createRgba,
  cropChangedRegion,
  decodePng,
  encodePng,
  evaluatePerceptionMode,
  fillRectRgba,
  filterSecureAxTree,
  formatAxStateSummary,
  formatAxTable,
  frameToGlobal,
  frameToNorm1000,
  globalToDisplayFrame,
  inspectRegion,
  isPasswordOrSecureElement,
  isSensitiveWindowTitle,
  norm1000RectToFrame,
  norm1000ToAxis,
  norm1000ToFrame,
  renderSomOverlay,
  type RgbaImage,
} from "../src/machine/perception.js";
import type { ActionReceipt, ActionTimings, AxElement, DisplayInfo, Rect } from "../src/machine/types.js";

function buildCustomPng(
  width: number,
  height: number,
  colorType: number,
  bitDepth: number,
  interlace: number,
  rawScanlines: Uint8Array,
  extraChunks: Array<{ type: string; data: Uint8Array }> = [],
): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const makeChunk = (type: string, data: Uint8Array): Buffer => {
    const out = Buffer.allocUnsafe(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, "ascii");
    out.set(data, 8);
    const crc = crc32Png(out.subarray(4, 8), data);
    out.writeUInt32BE(crc, 8 + data.length);
    return out;
  };
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = interlace;

  const chunks: Buffer[] = [sig, makeChunk("IHDR", ihdr)];
  for (const extra of extraChunks) {
    chunks.push(makeChunk(extra.type, extra.data));
  }
  chunks.push(makeChunk("IDAT", zlib.deflateSync(rawScanlines)));
  chunks.push(makeChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

describe("machine perception: coordinate mapping & multi-display Retina", () => {
  it("maps norm1000 to frame pixels with clamping and exact round-trips", () => {
    assert.equal(norm1000ToAxis(0, 1280), 0);
    assert.equal(norm1000ToAxis(500, 1280), 640);
    assert.equal(norm1000ToAxis(999, 1280), 1278);
    assert.equal(norm1000ToAxis(1000, 1280), 1279);
    assert.equal(norm1000ToAxis(1500, 1280), 1279);
    assert.equal(norm1000ToAxis(-50, 1280), 0);
    assert.equal(norm1000ToAxis(500, 1), 0);

    assert.deepEqual(norm1000ToFrame(500, 250, 1000, 800), { x: 500, y: 200 });
    assert.deepEqual(frameToNorm1000(500, 200, 1000, 800), { x: 500, y: 250 });

    // Exact pixel round-trip for size <= 1000
    for (let px = 0; px < 800; px += 17) {
      const n = axisToNorm1000(px, 800);
      assert.equal(norm1000ToAxis(n, 800), px);
    }

    // Rect mapping preserves >= 1px extent when source rect has positive size
    const mappedRect = norm1000RectToFrame({ x: 250, y: 500, width: 1, height: 1 }, 1280, 800);
    assert.ok(mappedRect.width >= 1 && mappedRect.height >= 1);

    assert.throws(() => norm1000ToAxis(Number.NaN, 1280), PerceptionError);
    assert.throws(() => axisToNorm1000(Number.POSITIVE_INFINITY, 1280), PerceptionError);
  });

  it("maps multi-display Retina coordinates, negative origins, regionPt crops, and dead zones", () => {
    const displays: DisplayInfo[] = [
      {
        id: "primary",
        primary: true,
        bounds: { x: 0, y: 0, width: 1280, height: 800 },
        scaleFactor: 1,
        width: 1280,
        height: 800,
      },
      {
        id: "retina-left",
        primary: false,
        bounds: { x: -1440, y: 100, width: 1440, height: 900 },
        scaleFactor: 2,
        width: 2880,
        height: 1800,
      },
    ];

    // Frame pixel center on Retina left monitor
    const gp = frameToGlobal(1440, 900, 2880, 1800, displays[1]!);
    assert.ok(Math.abs(gp.x - (-720 + 0.25)) < 0.01);
    assert.ok(Math.abs(gp.y - (550 + 0.25)) < 0.01);

    const back = globalToDisplayFrame(gp.x, gp.y, displays);
    assert.ok(back !== null);
    assert.equal(back.display.id, "retina-left");
    assert.equal(back.x, 1440);
    assert.equal(back.y, 900);

    // Dead zone above retina-left (y=20 at x=-500)
    assert.equal(globalToDisplayFrame(-500, 20, displays), null);
    const clamped = globalToDisplayFrame(-500, 20, displays, { clampNearest: true });
    assert.ok(clamped !== null);
    assert.equal(clamped.display.id, "retina-left");
    assert.equal(clamped.y, 0);

    // Cropped regionPt mapping
    const regionPt: Rect = { x: 200, y: 150, width: 400, height: 300 };
    const cropGp = frameToGlobal(200, 150, 400, 300, displays[0]!, regionPt);
    assert.ok(Math.abs(cropGp.x - 400.5) < 0.01);
    assert.ok(Math.abs(cropGp.y - 300.5) < 0.01);
  });
});

describe("machine perception: pure-TS PNG codec & RGBA primitives", () => {
  it("encodes and decodes opaque RGB and transparent RGBA PNGs cleanly", () => {
    const opaque = createRgba(32, 24, [12, 120, 210, 255]);
    fillRectRgba(opaque, { x: 4, y: 4, width: 10, height: 8 }, [250, 40, 10, 255]);
    const pngOpaque = encodePng(opaque, { colorType: "auto", filter: "adaptive" });
    // Auto colorType writes RGB (colorType=2 at IHDR offset 8+8+9 = 25)
    assert.equal(pngOpaque[25], 2);
    const decodedOpaque = decodePng(pngOpaque);
    assert.equal(decodedOpaque.width, 32);
    assert.equal(decodedOpaque.height, 24);
    assert.deepEqual(decodedOpaque.data, opaque.data);

    const alphaImg = createRgba(16, 16, [10, 20, 30, 128]);
    const pngAlpha = encodePng(alphaImg, { colorType: "auto", filter: "sub" });
    assert.equal(pngAlpha[25], 6);
    const decodedAlpha = decodePng(pngAlpha);
    assert.deepEqual(decodedAlpha.data, alphaImg.data);
  });

  it("decodes all 5 PNG filter types (0..4), indexed PLTE+tRNS, grayscale, and Adam7 interlaced", () => {
    // 4x5 RGBA image where each row uses a different filter: 0, 1, 2, 3, 4
    const w = 4;
    const h = 5;
    const expected = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const i = (y * w + x) * 4;
        expected[i] = (x * 40 + y * 25) & 0xff;
        expected[i + 1] = (x * 15 + y * 50) & 0xff;
        expected[i + 2] = (x * 70 + y * 10) & 0xff;
        expected[i + 3] = 255;
      }
    }
    const stride = w * 4;
    const raw = new Uint8Array(h * (1 + stride));
    const paeth = (a: number, b: number, c: number): number => {
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    };
    for (let y = 0; y < h; y += 1) {
      const filterType = y; // 0, 1, 2, 3, 4
      const dstOff = y * (1 + stride);
      raw[dstOff] = filterType;
      for (let i = 0; i < stride; i += 1) {
        const cur = expected[y * stride + i]!;
        const left = i >= 4 ? expected[y * stride + i - 4]! : 0;
        const up = y > 0 ? expected[(y - 1) * stride + i]! : 0;
        const upLeft = y > 0 && i >= 4 ? expected[(y - 1) * stride + i - 4]! : 0;
        if (filterType === 0) raw[dstOff + 1 + i] = cur;
        else if (filterType === 1) raw[dstOff + 1 + i] = (cur - left) & 0xff;
        else if (filterType === 2) raw[dstOff + 1 + i] = (cur - up) & 0xff;
        else if (filterType === 3) raw[dstOff + 1 + i] = (cur - ((left + up) >> 1)) & 0xff;
        else raw[dstOff + 1 + i] = (cur - paeth(left, up, upLeft)) & 0xff;
      }
    }
    const pngFilters = buildCustomPng(w, h, 6, 8, 0, raw);
    const decodedFilters = decodePng(pngFilters);
    assert.deepEqual(decodedFilters.data, expected);

    // Indexed colorType=3 with PLTE + tRNS (2x2)
    const plte = new Uint8Array([255, 0, 0, 0, 255, 0]);
    const trns = new Uint8Array([255, 100]);
    const idxRaw = new Uint8Array([0, 0, 1, 0, 1, 0]);
    const pngIndexed = buildCustomPng(2, 2, 3, 8, 0, idxRaw, [
      { type: "PLTE", data: plte },
      { type: "tRNS", data: trns },
    ]);
    const decodedIdx = decodePng(pngIndexed);
    assert.deepEqual(
      [...decodedIdx.data],
      [255, 0, 0, 255, 0, 255, 0, 100, 0, 255, 0, 100, 255, 0, 0, 255],
    );

    // Grayscale colorType=0 bitDepth=8 (2x1)
    const grayRaw = new Uint8Array([0, 42, 200]);
    const pngGray = buildCustomPng(2, 1, 0, 8, 0, grayRaw);
    const decodedGray = decodePng(pngGray);
    assert.deepEqual([...decodedGray.data], [42, 42, 42, 255, 200, 200, 200, 255]);

    // Adam7 interlaced 2x2 RGBA (passes present: p0(0,0), p4(0,1), p5(1,0), p6(1,1)? Let's check:
    // xStart=[0,4,0,2,0,1,0], yStart=[0,0,4,0,2,0,1], xStep=[8,8,4,4,2,2,1], yStep=[8,8,8,4,4,2,2]
    // For 2x2:
    // p0: (0,0) 1x1
    // p5: (1,0) 1x1
    // p6: y=1..1, x=0..1 -> 2x1
    const adamRaw = new Uint8Array([
      0, 10, 20, 30, 255, // pass 0: (0,0)
      0, 40, 50, 60, 255, // pass 5: (1,0)
      0, 70, 80, 90, 255, 100, 110, 120, 255, // pass 6: (0,1), (1,1)
    ]);
    const pngAdam = buildCustomPng(2, 2, 6, 8, 1, adamRaw);
    const decodedAdam = decodePng(pngAdam);
    assert.deepEqual(
      [...decodedAdam.data],
      [10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255],
    );
  });

  it("rejects CRC mismatches, zip-bomb pixel limits, and non-PNG bytes", () => {
    const img = createRgba(8, 8, [50, 60, 70, 255]);
    const valid = encodePng(img);

    const badCrc = Buffer.from(valid);
    badCrc[badCrc.length - 1]! ^= 0xff; // corrupt IEND CRC
    assert.throws(() => decodePng(badCrc), (err: unknown) => err instanceof PerceptionError && err.code === "INVALID_PNG");

    assert.throws(
      () => decodePng(valid, { maxPixels: 16 }),
      (err: unknown) => err instanceof PerceptionError && err.code === "PNG_LIMIT_EXCEEDED",
    );

    const jpegHeader = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    assert.throws(
      () => decodePng(jpegHeader),
      (err: unknown) => err instanceof PerceptionError && err.code === "INVALID_PNG",
    );
  });
});

describe("machine perception: FrameRing change gating, diff-crop, stability & stale checks", () => {
  it("gates unchanged frames, emits heartbeats, computes tight changedRect, and crops <30% diffs", () => {
    const ring = new FrameRing({ capacity: 4, heartbeatMs: 1000 });
    const f1 = createRgba(640, 400, [20, 30, 40, 255]);

    const r1 = ring.push({ rgba: f1, displayId: "d0", nowMs: 1000 });
    assert.equal(r1.accepted, true);
    assert.equal(r1.unchanged, false);
    assert.deepEqual(r1.entry.changedRect, { x: 0, y: 0, width: 640, height: 400 });

    // Unchanged within heartbeat -> dropped
    const r2 = ring.push({ rgba: f1, displayId: "d0", nowMs: 1400 });
    assert.equal(r2.accepted, false);
    assert.equal(r2.unchanged, true);

    // Unchanged after heartbeat -> heartbeat emitted
    const r3 = ring.push({ rgba: f1, displayId: "d0", nowMs: 2100 });
    assert.equal(r3.accepted, true);
    assert.equal(r3.unchanged, true);
    assert.equal(r3.entry.heartbeat, true);

    // Small localized change
    const f2 = createRgba(640, 400, [20, 30, 40, 255]);
    fillRectRgba(f2, { x: 100, y: 120, width: 40, height: 30 }, [240, 240, 240, 255]);
    const r4 = ring.push({ rgba: f2, displayId: "d0", nowMs: 2200 });
    assert.equal(r4.accepted, true);
    assert.equal(r4.unchanged, false);
    assert.ok(r4.entry.changedRect);
    assert.ok(r4.entry.changedRect.x <= 100 && r4.entry.changedRect.x + r4.entry.changedRect.width >= 140);
    assert.ok(r4.entry.changedRect.y <= 120 && r4.entry.changedRect.y + r4.entry.changedRect.height >= 150);

    const crop = cropChangedRegion(r4.entry, 24, 0.3);
    assert.ok(crop !== null);
    assert.equal(crop.cropped, true);
    assert.ok(crop.rect.width < 120);
    assert.equal(decodePng(crop.png).width, crop.rect.width);

    // Large >=30% change -> cropChangedRegion returns null
    const f3 = createRgba(640, 400, [20, 30, 40, 255]);
    fillRectRgba(f3, { x: 0, y: 0, width: 500, height: 350 }, [200, 100, 50, 255]);
    const r5 = ring.push({ rgba: f3, displayId: "d0", nowMs: 2300 });
    assert.equal(cropChangedRegion(r5.entry, 24, 0.3), null);

    // Screen stability
    assert.equal(ring.isScreenStable(500, 2500), false);
    assert.equal(ring.isScreenStable(500, 2850), true);
  });

  it("detects stale targets via changed_rect_overlap, patch_diff, and frame_evicted", () => {
    const ring = new FrameRing({ capacity: 3, minChangedCells: 1 });
    const f1 = createRgba(320, 200, [30, 30, 30, 255]);
    const p1 = ring.push({ rgba: f1, displayId: "d0", timestampMs: 1000, nowMs: 1000 });

    // Edit far away from (50, 50) -> not stale at (50, 50)
    const f2 = createRgba(320, 200, [30, 30, 30, 255]);
    fillRectRgba(f2, { x: 250, y: 150, width: 30, height: 30 }, [220, 220, 220, 255]);
    ring.push({ rgba: f2, displayId: "d0", timestampMs: 2600, nowMs: 2600 });

    const notStale = ring.isTargetStale({ referenceSeq: p1.entry.seq, x: 50, y: 50, nowMs: 2600 });
    assert.equal(notStale.stale, false);

    // Edit overlapping (260, 160) -> changed_rect_overlap
    const staleOverlap = ring.isTargetStale({ referenceSeq: p1.entry.seq, x: 260, y: 160, nowMs: 2600 });
    assert.equal(staleOverlap.stale, true);
    assert.equal(staleOverlap.reason, "changed_rect_overlap");

    // Single-pixel/tiny patch diff at (50, 50) where grid threshold/changedRect misses or minChangedCells=50
    const ringPatch = new FrameRing({ capacity: 3, minChangedCells: 1000 });
    const pf1 = createRgba(320, 200, [30, 30, 30, 255]);
    const pp1 = ringPatch.push({ rgba: pf1, displayId: "d0", timestampMs: 1000, nowMs: 1000 });
    // Force a second entry by changing display briefly or testing patch diff directly via small frame + high minChangedCells
    // Instead, push a frame with enough cells elsewhere? No, minChangedCells=1000 drops it. Let's push with minChangedCells=1 on an area outside target, wait: if it's at (50,50), changedRect covers it.
    // To exercise patch_diff independently of changedRect, use a 17x17 subtle luma shift (+5, <= pixelDiffThreshold=6) plus a distant trigger (>6):
    const ringSubtle = new FrameRing({ capacity: 3, pixelDiffThreshold: 6, minChangedCells: 1 });
    const sf1 = createRgba(320, 200, [30, 30, 30, 255]);
    const sp1 = ringSubtle.push({ rgba: sf1, displayId: "d0", timestampMs: 1000, nowMs: 1000 });
    const sf2 = createRgba(320, 200, [30, 30, 30, 255]);
    // Distant >6 change so frame is accepted, with changedRect only at (280, 170)
    fillRectRgba(sf2, { x: 280, y: 170, width: 20, height: 20 }, [200, 200, 200, 255]);
    // Plus subtle +6 change at (50, 50) which is <= pixelDiffThreshold (not in changedRect) but > patchMadThreshold=3
    fillRectRgba(sf2, { x: 40, y: 40, width: 25, height: 25 }, [36, 36, 36, 255]);
    ringSubtle.push({ rgba: sf2, displayId: "d0", timestampMs: 3000, nowMs: 3000 });
    const stalePatch = ringSubtle.isTargetStale({
      referenceSeq: sp1.entry.seq,
      x: 50,
      y: 50,
      patchMadThreshold: 3,
      nowMs: 3000,
    });
    assert.equal(stalePatch.stale, true);
    assert.equal(stalePatch.reason, "patch_diff");

    // Eviction
    const f3 = createRgba(320, 200, [90, 90, 90, 255]);
    const f4 = createRgba(320, 200, [140, 140, 140, 255]);
    ring.push({ rgba: f3, displayId: "d0", timestampMs: 3500, nowMs: 3500 });
    ring.push({ rgba: f4, displayId: "d0", timestampMs: 4000, nowMs: 4000 });
    const evicted = ring.isTargetStale({ referenceSeq: p1.entry.seq, x: 50, y: 50, nowMs: 4000 });
    assert.equal(evicted.stale, true);
    assert.equal(evicted.reason, "frame_evicted");
  });
});

describe("machine perception: inspectRegion & SoM overlay", () => {
  it("inspects regions with validation, frame clipping, 4x upscale, and 640px edge cap", () => {
    const img: RgbaImage = createRgba(1280, 800, [25, 35, 45, 255]);
    fillRectRgba(img, { x: 100, y: 100, width: 40, height: 20 }, [255, 0, 0, 255]);

    assert.throws(
      () => inspectRegion(img, { x: 10, y: 10, w: 0, h: 20 }),
      (e: unknown) => e instanceof PerceptionError && e.code === "INVALID_INSPECT_RECT",
    );
    assert.throws(
      () => inspectRegion(img, { x: 1500, y: 10, w: 50, h: 50 }),
      (e: unknown) => e instanceof PerceptionError && e.code === "INVALID_INSPECT_RECT",
    );

    // Small crop -> 4x upscale
    const small = inspectRegion(img, { x: 90, y: 90, w: 80, h: 60, interpolation: "nearest" });
    assert.equal(small.scale, 4);
    assert.equal(small.width, 320);
    assert.equal(small.height, 240);
    assert.equal(decodePng(small.png).width, 320);

    // Medium crop -> capped at 640px long edge
    const med = inspectRegion(img, { x: 0, y: 0, w: 320, h: 200 });
    assert.equal(med.scale, 2);
    assert.equal(med.width, 640);
    assert.equal(med.height, 400);

    // Huge crop -> downscaled to <= 640px
    const large = inspectRegion(img, { x: 0, y: 0, w: 1000, h: 800 });
    assert.equal(large.width, 640);
    assert.equal(large.height, 512);

    // Clipping partially out-of-frame rect
    const clipped = inspectRegion(img, { x: 1240, y: 760, w: 100, h: 100 });
    assert.deepEqual(clipped.cropRect, { x: 1240, y: 760, width: 40, height: 40 });
    assert.equal(clipped.width, 160);
    assert.equal(clipped.height, 160);

    // norm1000 support
    const normRes = inspectRegion(img, { x: 250, y: 250, w: 100, h: 100, coordSpace: "norm1000" });
    assert.equal(normRes.cropRect.x, 320);
    assert.equal(normRes.cropRect.y, 200);
  });

  it("renders SoM overlay with clamped non-overlapping pills and zero boxes for password/secure nodes", () => {
    const base = createRgba(400, 300, [245, 245, 245, 255]);
    const elements: AxElement[] = [
      {
        ref: 1,
        nodeId: "btn-top-left",
        role: "button",
        name: "Edge",
        bounds: { x: 0, y: 0, width: 60, height: 28 },
        enabled: true,
        focused: false,
        visible: true,
        actionable: true,
      },
      {
        ref: 2,
        nodeId: "btn-near",
        role: "button",
        name: "Near",
        bounds: { x: 4, y: 2, width: 60, height: 28 },
        enabled: true,
        focused: false,
        visible: true,
        actionable: true,
      },
      {
        ref: 3,
        nodeId: "pw-field",
        role: "password",
        name: "Master Key",
        bounds: { x: 200, y: 150, width: 160, height: 32 },
        enabled: true,
        focused: false,
        visible: true,
        actionable: true,
        isPassword: true,
      },
      {
        ref: 4,
        nodeId: "pw-reveal",
        parentId: "pw-field",
        role: "button",
        name: "Show",
        bounds: { x: 365, y: 150, width: 30, height: 32 },
        enabled: true,
        focused: false,
        visible: true,
        actionable: true,
      },
    ];

    const som = renderSomOverlay(base, { elements, fontScale: 1 });
    assert.deepEqual(som.labeledRefs, [1, 2]);
    assert.equal(som.pillRects.length, 2);

    // Pills must stay strictly inside [0, 400] x [0, 300]
    for (const p of som.pillRects) {
      assert.ok(p.x >= 0 && p.y >= 0 && p.x + p.width <= 400 && p.y + p.height <= 300);
    }

    // Two pills shouldn't overlap
    const [p1, p2] = som.pillRects;
    const overlap =
      p1!.x < p2!.x + p2!.width &&
      p1!.x + p1!.width > p2!.x &&
      p1!.y < p2!.y + p2!.height &&
      p1!.y + p1!.height > p2!.y;
    assert.equal(overlap, false);

    // Password region at (210, 160) must remain untouched background [245, 245, 245, 255]
    const pwOff = (160 * 400 + 210) * 4;
    assert.deepEqual([...som.rgba.data.subarray(pwOff, pwOff + 4)], [245, 245, 245, 255]);
    assert.equal(decodePng(som.png).width, 400);
  });
});

describe("machine perception: AX filtering, redaction, query & text-first heuristic", () => {
  it("excludes password fields and all nested descendants, strips UNSEEN chars, and redacts secrets", () => {
    assert.equal(isSensitiveWindowTitle("1Password", "Vault"), true);
    assert.equal(isSensitiveWindowTitle("Chrome", "Private Browsing - Bank"), true);
    assert.equal(isSensitiveWindowTitle("MockNotes", "Draft.md"), false);

    assert.equal(
      isPasswordOrSecureElement({ role: "AXSecureTextField", states: [] }),
      true,
    );
    assert.equal(
      isPasswordOrSecureElement({ role: "entry", roleCode: 40, states: [] }),
      true,
    );
    assert.equal(
      isPasswordOrSecureElement({ role: "textfield", states: ["protected"] }),
      true,
    );

    const rawElements: AxElement[] = [
      {
        ref: 1,
        nodeId: "lbl-1",
        role: "label",
        name: "Header",
        bounds: { x: 10, y: 10, width: 100, height: 20 },
        enabled: true,
        focused: false,
        actionable: false,
      },
      {
        ref: 2,
        nodeId: "btn-save",
        role: "button",
        name: "Save\u202e\u200bFile",
        value: "api_key=sk-ant-1234567890abcdef123456",
        bounds: { x: 10, y: 40, width: 90, height: 30 },
        enabled: true,
        focused: true,
        actionable: true,
      },
      {
        ref: 3,
        nodeId: "pw-root",
        role: "password",
        name: "Passphrase",
        value: "top-secret-password",
        bounds: { x: 10, y: 80, width: 200, height: 30 },
        enabled: true,
        focused: false,
        actionable: true,
        isPassword: true,
      },
      {
        ref: 4,
        nodeId: "pw-container",
        parentId: "pw-root",
        role: "panel",
        name: "Inner",
        bounds: { x: 180, y: 80, width: 30, height: 30 },
        enabled: true,
        focused: false,
        actionable: false,
      },
      {
        ref: 5,
        nodeId: "pw-grandchild-btn",
        parentId: "pw-container",
        role: "button",
        name: "Reveal Secret",
        bounds: { x: 182, y: 82, width: 26, height: 26 },
        enabled: true,
        focused: false,
        actionable: true,
      },
    ];

    const filtered = filterSecureAxTree(rawElements);
    assert.equal(filtered.suppressedCount, 3);
    assert.deepEqual(
      filtered.safe.map((e) => e.nodeId),
      ["lbl-1", "btn-save"],
    );

    const cleaned = cleanAxText("Hello\u202e\u200bWorld token=ghp_123456789012345678901234567890123456");
    assert.equal(cleaned.includes("\u202e"), false);
    assert.equal(cleaned.includes("\u200b"), false);
    assert.equal(cleaned.includes("ghp_"), false);
    assert.ok(cleaned.includes("[REDACTED"));

    const snap1 = buildAxSnapshot({
      app: "MockNotes",
      pid: 1001,
      startTime: 1700000000,
      windowId: "w1",
      windowTitle: "Draft",
      tableId: "t1",
      seq: 1,
      elements: rawElements,
    });

    // Actionable-first: btn-save gets #1 before lbl-1 (#2)
    assert.equal(snap1.elements[0]!.ref, 1);
    assert.equal(snap1.elements[0]!.name, "Save File");
    assert.equal(snap1.elements[0]!.value?.includes("sk-ant-"), false);
    assert.equal(snap1.elements[1]!.ref, 2);
    assert.equal(snap1.elements[1]!.name, "Header");
    assert.equal(snap1.suppressedSensitiveCount, 3);
    assert.ok(snap1.textTable?.startsWith("[untrusted UI tree:"));

    // Delta dedup
    const snap2 = buildAxSnapshot({
      app: "MockNotes",
      pid: 1001,
      startTime: 1700000000,
      windowId: "w1",
      windowTitle: "Draft",
      tableId: "t1",
      seq: 2,
      elements: rawElements,
      prevHash: snap1.hash,
      prevTableId: "t1",
    });
    assert.equal(snap2.unchanged, true);
    assert.ok(formatAxTable(snap2).includes("unchanged=true"));
    assert.ok(formatAxStateSummary(snap1).includes("#1* button"));

    // axQuery preserves original #ref
    const queried = axQuery(snap1, { role: "label", query: "head" });
    assert.equal(queried.length, 1);
    assert.equal(queried[0]!.ref, 2);
  });

  it("caps AX snapshots at 150 elements and selects text-first vs som_visual vs diff_crop modes", () => {
    const many: AxElement[] = Array.from({ length: 170 }, (_, i) => ({
      ref: i + 1,
      nodeId: `n-${i}`,
      role: "button",
      name: `Btn ${i}`,
      bounds: { x: 10, y: 10 + i * 2, width: 80, height: 20 },
      enabled: true,
      focused: false,
      actionable: true,
    }));
    const cappedSnap = buildAxSnapshot({
      app: "BigApp",
      pid: 42,
      startTime: 100,
      tableId: "t-big",
      seq: 1,
      elements: many,
    });
    assert.equal(cappedSnap.elements.length, 150);
    assert.equal(cappedSnap.truncated, true);
    assert.equal(cappedSnap.totalBeforeCap, 170);

    // Rich AX -> ax_only (skip screenshots!)
    const dRich = evaluatePerceptionMode({ axSnapshot: cappedSnap, intent: "observe" });
    assert.equal(dRich.mode, "ax_only");
    assert.equal(dRich.captureScreenshot, false);
    assert.equal(dRich.imageStrategy, "none");

    // Rich AX + explicit screenshot + small changedRect -> diff_crop
    const dDiff = evaluatePerceptionMode({
      axSnapshot: cappedSnap,
      includeScreenshot: true,
      lastFrame: {
        changed: true,
        changedFraction: 0.05,
        changedRect: { x: 10, y: 10, width: 60, height: 40 },
        timestampMs: 1000,
        width: 1280,
        height: 800,
      },
    });
    assert.equal(dDiff.mode, "visual");
    assert.equal(dDiff.captureScreenshot, true);
    assert.equal(dDiff.imageStrategy, "diff_crop");

    // Sparse opaque canvas -> som_visual
    const sparseCanvasSnap = buildAxSnapshot({
      app: "MockCanvas",
      pid: 55,
      startTime: 200,
      tableId: "t-canvas",
      seq: 1,
      elements: [
        {
          ref: 1,
          nodeId: "c1",
          role: "canvas",
          name: "Viewport",
          bounds: { x: 0, y: 0, width: 600, height: 400 },
          enabled: true,
          focused: true,
          actionable: true,
        },
      ],
    });
    const dSparse = evaluatePerceptionMode({ axSnapshot: sparseCanvasSnap });
    assert.equal(dSparse.mode, "som_visual");
    assert.equal(dSparse.captureScreenshot, true);
    assert.equal(dSparse.attachSoM, true);
    assert.equal(dSparse.reason, "opaque_canvas_or_webview");
  });
});

describe("MockMachineBackend: full virtual desktop, pixel diffs, cancel-safe release & PID-reuse safety", () => {
  it("renders multi-display Retina frames and produces real FrameRing pixel diffs on GUI actions", async () => {
    const backend = new MockMachineBackend();
    const displays = await backend.listDisplays();
    assert.equal(displays.length, 2);
    assert.equal(displays[1]!.scaleFactor, 2);
    assert.equal(displays[1]!.width, 2880);

    const ring = new FrameRing();
    const obs1 = await backend.observeScreen({ displayId: "display-0" });
    assert.equal(obs1.width, 1280);
    assert.equal(obs1.height, 800);
    const decoded1 = decodePng(obs1.buffer);
    const push1 = ring.push({ rgba: decoded1, displayId: "display-0", nowMs: 1000 });
    assert.equal(push1.accepted, true);

    // Repeat observe with no state change -> gated out
    const obs2 = await backend.observeScreen({ displayId: "display-0" });
    const push2 = ring.push({ rgba: decodePng(obs2.buffer), displayId: "display-0", nowMs: 1200 });
    assert.equal(push2.accepted, false);
    assert.equal(push2.unchanged, true);

    // Query AX and type into Notes via #ref
    const ax1 = await backend.queryAccessibility({});
    assert.equal(ax1.unchanged, false);
    // Password & Show Password child must be suppressed
    assert.equal(ax1.suppressedSensitiveCount, 2);
    assert.equal(ax1.elements.some((e) => e.name.includes("Passphrase") || e.name.includes("Show Password")), false);

    // Repeat query -> unchanged: true
    const ax2 = await backend.queryAccessibility({});
    assert.equal(ax2.unchanged, true);

    const notesEl = ax1.elements.find((e) => e.name === "Notes");
    assert.ok(notesEl);
    const typeRes = await backend.executeGuiAction({ kind: "ax_type", ref: notesEl.ref, text: "Meeting agenda" });
    assert.equal(typeRes.ok, true);
    assert.equal(typeRes.tier, "ax");

    const obs3 = await backend.observeScreen({ displayId: "display-0" });
    const push3 = ring.push({ rgba: decodePng(obs3.buffer), displayId: "display-0", nowMs: 1500 });
    assert.equal(push3.accepted, true);
    assert.equal(push3.unchanged, false);
    assert.ok(push3.entry.changedRect);
    assert.ok(push3.entry.changedRect.x < 400 && push3.entry.changedRect.y < 350);

    // AX reflects change -> unchanged: false
    const ax3 = await backend.queryAccessibility({});
    assert.equal(ax3.unchanged, false);
    assert.equal(ax3.elements.find((e) => e.name === "Notes")?.value, "Meeting agenda");

    // Secondary Retina display render
    const obsRetina = await backend.observeScreen({ displayId: "display-1" });
    assert.equal(obsRetina.width, 2880);
    assert.equal(obsRetina.height, 1800);
    assert.equal(obsRetina.scale, 2);
  });

  it("performs cancel-safe releaseAll({ dragOrigin }) without triggering Delete Account, and releases keys LIFO", async () => {
    const backend = new MockMachineBackend();
    const safeOrigin = { x: 100, y: 100 };
    await backend.executeGuiAction({ kind: "hold_mouse", x: safeOrigin.x, y: safeOrigin.y, button: "left" });
    // Move pointer over "Delete Account" button at (234..394, 444..480)
    await backend.executeGuiAction({ kind: "move", x: 300, y: 460 });
    await backend.executeGuiAction({ kind: "hold_key", key: "Shift" });
    await backend.executeGuiAction({ kind: "hold_key", key: "Control" });

    assert.deepEqual(backend.getHeldState(), {
      buttons: ["left"],
      keys: ["Shift", "Control"],
      dragOrigin: safeOrigin,
    });

    await backend.releaseAll({ dragOrigin: safeOrigin });

    assert.deepEqual(backend.getPointer(), safeOrigin);
    assert.deepEqual(backend.getHeldState(), { buttons: [], keys: [], dragOrigin: null });
    assert.equal(backend.getClickCount("Delete Account"), 0);

    const log = backend.getActionLog();
    const releaseKeyEvents = log.filter((e) => e.kind === "release_key").map((e) => e.detail.key);
    assert.deepEqual(releaseKeyEvents, ["Control", "Shift"]);

    const moveBackIdx = log.findIndex((e) => e.kind === "move_to_drag_origin");
    const safeReleaseIdx = log.findIndex((e) => e.kind === "release_mouse_safe");
    assert.ok(moveBackIdx >= 0 && safeReleaseIdx > moveBackIdx);
  });

  it("rejects actions bound to exited or PID-reused processes, and manages windows/clipboard/processes", async () => {
    const backend = new MockMachineBackend();
    const wins = await backend.listWindows();
    const notesWin = wins.find((w) => w.id === "win-notes")!;
    const bind = { pid: notesWin.pid, startTime: notesWin.startTime!, windowId: notesWin.id };

    // move_resize shifts control coordinates too
    const moved = (await backend.manageWindow({
      op: "move_resize",
      windowId: "win-notes",
      x: 180,
      y: 120,
    })) as { bounds: Rect };
    assert.equal(moved.bounds.x, 180);
    const axMoved = await backend.queryAccessibility({ windowId: "win-notes" });
    const saveEl = axMoved.elements.find((e) => e.name === "Save")!;
    assert.equal(saveEl.bounds.x, 204); // 104 + 100

    // PID reuse invalidates old targetBind
    const reused = backend.simulatePidReuse(notesWin.pid, "SpoofedApp");
    assert.equal(reused.pid, notesWin.pid);
    assert.notEqual(reused.startTime, notesWin.startTime);
    const staleRes = await backend.executeGuiAction(
      { kind: "click", x: 200, y: 200 },
      { targetBind: bind },
    );
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.errorCode, "stale_target");

    // openTarget + process signal + clipboard text & PNG image
    const missing = await backend.openTarget("nonexistent-app-xyz");
    assert.equal(missing.ok, false);
    assert.equal(missing.error, "open_not_found");

    const opened = await backend.openTarget("MockCanvas");
    assert.equal(opened.ok, true);
    assert.ok(opened.pid);
    const proc = await backend.inspectProcess(opened.pid);
    assert.equal(proc?.name, "MockCanvas");

    const sigProtected = await backend.signalProcess(1, "SIGKILL");
    assert.equal(sigProtected.ok, false);
    const sigOk = await backend.signalProcess(opened.pid, "SIGTERM");
    assert.equal(sigOk.ok, true);
    assert.equal(await backend.inspectProcess(opened.pid), null);

    await backend.clipboardWrite({ kind: "text", text: "Ancilla clipboard" });
    const clipText = await backend.clipboardRead("text");
    assert.equal(clipText.kind, "text");
    assert.equal(clipText.text, "Ancilla clipboard");

    const samplePng = encodePng(createRgba(12, 10, [10, 200, 100, 255]));
    await backend.clipboardWrite({ kind: "image", imageBase64: samplePng.toString("base64"), mimeType: "image/png" });
    const clipImg = await backend.clipboardRead("image");
    assert.equal(clipImg.kind, "image");
    assert.equal(clipImg.width, 12);
    assert.equal(clipImg.height, 10);

    const sys = await backend.getSystemInfo();
    assert.ok(sys.cpuCount > 0 && sys.totalMemBytes > 0);
    const env = await backend.getEnvInfo("DISPLAY");
    assert.equal(env.variables.DISPLAY, ":99");
    const caps = await backend.getCapabilities();
    assert.equal(caps.displayServer, "mock");
    await backend.dispose();
    assert.equal(backend.isDisposed(), true);
  });
});

describe("M1.1 regression suite: Challenger & Reviewer fixes", () => {
  it("clips negative observeScreen regionPt accurately and throws INVALID_INSPECT_RECT for out-of-bounds regions", async () => {
    const backend = new MockMachineBackend();
    const obsNeg = await backend.observeScreen({
      displayId: "display-0",
      region: { x: -20, y: -10, width: 100, height: 100 },
    });
    assert.equal(obsNeg.width, 80);
    assert.equal(obsNeg.height, 90);
    assert.deepEqual(obsNeg.regionPt, { x: 0, y: 0, width: 80, height: 90 });

    const topLeftGlobal = frameToGlobal(0, 0, obsNeg.width, obsNeg.height, obsNeg.display, obsNeg.regionPt);
    assert.ok(Math.abs(topLeftGlobal.x - 0.5) < 0.01);
    assert.ok(Math.abs(topLeftGlobal.y - 0.5) < 0.01);

    await assert.rejects(
      () => backend.observeScreen({ displayId: "display-0", region: { x: 5000, y: 5000, width: 100, height: 100 } }),
      (err: unknown) => err instanceof PerceptionError && err.code === "INVALID_INSPECT_RECT",
    );
    await assert.rejects(
      () => backend.observeScreen({ displayId: "display-0", region: { x: 0, y: 0, width: 0, height: 50 } }),
      (err: unknown) => err instanceof PerceptionError && err.code === "INVALID_INSPECT_RECT",
    );
  });

  it("supports coordSpace (norm1000, frame, display) in manageWindow move_resize", async () => {
    const backend = new MockMachineBackend();
    const movedNorm = (await backend.manageWindow({
      op: "move_resize",
      windowId: "win-notes",
      x: 250,
      y: 250,
      width: 500,
      height: 500,
      coordSpace: "norm1000",
    })) as { bounds: Rect };
    assert.deepEqual(movedNorm.bounds, { x: 320, y: 200, width: 640, height: 400 });

    const wins = await backend.listWindows();
    const retinaWin = {
      id: "win-retina",
      pid: 3001,
      startTime: 1_700_002_000,
      appName: "RetinaApp",
      title: "RetinaApp",
      displayId: "display-1",
      bounds: { x: 1380, y: 100, width: 500, height: 400 },
      minimized: false,
      maximized: false,
      visible: true,
      focused: false,
      zIndex: 5,
      controls: [
        {
          nodeId: "ret-btn",
          role: "button",
          name: "OK",
          bounds: { x: 1400, y: 150, width: 80, height: 30 },
          enabled: true,
          focused: false,
          visible: true,
          actionable: true,
        },
      ],
    };
    backend.addWindow(retinaWin);
    const movedFrame = (await backend.manageWindow({
      op: "move_resize",
      windowId: "win-retina",
      x: 200,
      y: 100,
      width: 800,
      height: 600,
      coordSpace: "frame",
    })) as { bounds: Rect };
    // display-1 starts at x=1280 with scaleFactor=2 -> frame (200,100,800,600) => global (1380, 50, 400, 300)
    assert.deepEqual(movedFrame.bounds, { x: 1380, y: 50, width: 400, height: 300 });

    const movedDisplay = (await backend.manageWindow({
      op: "move_resize",
      windowId: "win-retina",
      x: 40,
      y: 60,
      coordSpace: "display",
    })) as { bounds: Rect };
    assert.equal(movedDisplay.bounds.x, 1320);
    assert.equal(movedDisplay.bounds.y, 60);
  });

  it("computes consistent hash, unchanged, and textTable across filtered queryAccessibility calls", async () => {
    const backend = new MockMachineBackend();

    const qTitle = await backend.queryAccessibility({ name: "Title" });
    assert.equal(qTitle.unchanged, false);
    assert.equal(qTitle.elements.length, 1);
    assert.equal(qTitle.elements[0]!.name, "Title");
    assert.ok(qTitle.textTable?.includes("elements=1"));
    assert.ok(qTitle.textTable?.includes('"Title"'));
    assert.equal(qTitle.textTable?.includes('"Cancel"'), false);

    const qCancel1 = await backend.queryAccessibility({ name: "Cancel" });
    assert.equal(qCancel1.unchanged, false);
    assert.equal(qCancel1.elements.length, 1);
    assert.equal(qCancel1.elements[0]!.name, "Cancel");
    assert.ok(qCancel1.textTable?.includes("elements=1"));
    assert.ok(qCancel1.textTable?.includes('"Cancel"'));
    assert.equal(qCancel1.textTable?.includes('"Title"'), false);

    const qCancel2 = await backend.queryAccessibility({ name: "Cancel" });
    assert.equal(qCancel2.unchanged, true);
    assert.equal(qCancel2.elements.length, 1);
    assert.ok(qCancel2.textTable?.includes("unchanged=true elements=1"));

    // Security check: filtered query must never expose password nodes or their children
    const qPw = await backend.queryAccessibility({ name: "Password" });
    assert.equal(qPw.elements.length, 0);
  });

  it("detects 1px, 5x5, and 2x14 caret changes on 1920x1080 in FrameRing while rejecting sub-threshold luma noise", () => {
    const ring = new FrameRing({ capacity: 6, heartbeatMs: 1000, pixelDiffThreshold: 6, minChangedCells: 1 });
    const base = createRgba(1920, 1080, [20, 20, 20, 255]);
    const p0 = ring.push({ rgba: base, displayId: "hd", nowMs: 1000 });
    assert.equal(p0.accepted, true);

    // Identical copy fast-path within heartbeat
    const identical = createRgba(1920, 1080, [20, 20, 20, 255]);
    const pIdent = ring.push({ rgba: identical, displayId: "hd", nowMs: 1100 });
    assert.equal(pIdent.accepted, false);
    assert.equal(pIdent.unchanged, true);

    // Sub-threshold +5 luma noise across entire 1920x1080 frame -> rejected
    const noisy = createRgba(1920, 1080, [25, 25, 25, 255]);
    const pNoisy = ring.push({ rgba: noisy, displayId: "hd", nowMs: 1200 });
    assert.equal(pNoisy.accepted, false);
    assert.equal(pNoisy.unchanged, true);

    // 1px change at (0, 0) between grid sample points
    const onePx = createRgba(1920, 1080, [20, 20, 20, 255]);
    fillRectRgba(onePx, { x: 0, y: 0, width: 1, height: 1 }, [255, 255, 255, 255]);
    const p1px = ring.push({ rgba: onePx, displayId: "hd", nowMs: 1300 });
    assert.equal(p1px.accepted, true);
    assert.equal(p1px.unchanged, false);
    assert.deepEqual(p1px.entry.changedRect, { x: 0, y: 0, width: 1, height: 1 });

    // 5x5 block at (4, 4) vs base
    ring.push({ rgba: base, displayId: "hd", nowMs: 1350 });
    const fiveByFive = createRgba(1920, 1080, [20, 20, 20, 255]);
    fillRectRgba(fiveByFive, { x: 4, y: 4, width: 5, height: 5 }, [240, 240, 240, 255]);
    const p5x5 = ring.push({ rgba: fiveByFive, displayId: "hd", nowMs: 1400 });
    assert.equal(p5x5.accepted, true);
    assert.equal(p5x5.unchanged, false);
    assert.deepEqual(p5x5.entry.changedRect, { x: 4, y: 4, width: 5, height: 5 });

    // 2x14 blinking caret at (4, 10) vs base
    ring.push({ rgba: base, displayId: "hd", nowMs: 1450 });
    const caret = createRgba(1920, 1080, [20, 20, 20, 255]);
    fillRectRgba(caret, { x: 4, y: 10, width: 2, height: 14 }, [255, 255, 255, 255]);
    const pCaret = ring.push({ rgba: caret, displayId: "hd", nowMs: 1500 });
    assert.equal(pCaret.accepted, true);
    assert.equal(pCaret.unchanged, false);
    assert.deepEqual(pCaret.entry.changedRect, { x: 4, y: 10, width: 2, height: 14 });
  });

  it("sanitizes snapshot.app, strips Bidi isolates U+2066..U+2069, and enforces integer norm1000ToAxis on fractional sizes", () => {
    const cleanedBidi = cleanAxText("Safe\u2066LRI\u2067RLI\u2068FSI\u2069End");
    assert.equal(/[\u2066-\u2069]/.test(cleanedBidi), false);
    assert.equal(cleanedBidi, "Safe LRI RLI FSI End");

    const snap = buildAxSnapshot({
      app: "App\u2066\u2069 sk-1234567890abcdef123456",
      pid: 77,
      startTime: 100,
      tableId: "t-app-redact",
      seq: 1,
      elements: [],
    });
    assert.equal(snap.app.includes("sk-"), false);
    assert.equal(/[\u2066-\u2069]/.test(snap.app), false);
    assert.ok(snap.app.includes("[REDACTED"));

    assert.equal(norm1000ToAxis(1000, 10.5), 9);
    assert.equal(norm1000ToAxis(1000, 1.5), 0);
    assert.equal(Number.isInteger(norm1000ToAxis(750, 100.7)), true);

    const timings: ActionTimings = { gateMs: 1, dispatchMs: 2, totalMs: 3 };
    const receipt: ActionReceipt = { action: "click", tier: "hid", elapsedMs: 3, timings };
    assert.equal(receipt.timings?.totalMs, 3);
  });

  it("detects dominant opaque surfaces despite >=3 chrome buttons, and checks changed_rect_overlap immediately in isTargetStale", () => {
    const windowBounds: Rect = { x: 0, y: 0, width: 1000, height: 700 };
    const toolbarAndCanvas = buildAxSnapshot({
      app: "ElectronApp",
      pid: 88,
      startTime: 500,
      windowId: "w-elec",
      tableId: "t-elec",
      seq: 1,
      elements: [
        { ref: 1, role: "button", name: "Back", bounds: { x: 10, y: 10, width: 40, height: 30 }, enabled: true, focused: false, actionable: true },
        { ref: 2, role: "button", name: "Forward", bounds: { x: 60, y: 10, width: 40, height: 30 }, enabled: true, focused: false, actionable: true },
        { ref: 3, role: "button", name: "Reload", bounds: { x: 110, y: 10, width: 40, height: 30 }, enabled: true, focused: false, actionable: true },
        { ref: 4, role: "button", name: "Menu", bounds: { x: 940, y: 10, width: 40, height: 30 }, enabled: true, focused: false, actionable: true },
        { ref: 5, role: "canvas", name: "Viewport", bounds: { x: 0, y: 50, width: 1000, height: 650 }, enabled: true, focused: true, actionable: true },
      ],
    });
    const dOpaque = evaluatePerceptionMode({ axSnapshot: toolbarAndCanvas, activeWindowBounds: windowBounds });
    assert.equal(dOpaque.mode, "som_visual");
    assert.equal(dOpaque.captureScreenshot, true);
    assert.equal(dOpaque.reason, "opaque_canvas_or_webview");

    // Rich AX with a tiny 16x16 icon (role: image) stays ax_only
    const richWithTinyIcon = buildAxSnapshot({
      app: "NativeSettings",
      pid: 89,
      startTime: 501,
      tableId: "t-rich",
      seq: 1,
      elements: [
        { ref: 1, role: "image", name: "Logo", bounds: { x: 10, y: 10, width: 16, height: 16 }, enabled: true, focused: false, actionable: false },
        { ref: 2, role: "button", name: "General", bounds: { x: 10, y: 40, width: 120, height: 30 }, enabled: true, focused: false, actionable: true },
        { ref: 3, role: "button", name: "Audio", bounds: { x: 10, y: 80, width: 120, height: 30 }, enabled: true, focused: false, actionable: true },
        { ref: 4, role: "button", name: "Video", bounds: { x: 10, y: 120, width: 120, height: 30 }, enabled: true, focused: false, actionable: true },
      ],
    });
    const dRich = evaluatePerceptionMode({ axSnapshot: richWithTinyIcon, activeWindowBounds: windowBounds });
    assert.equal(dRich.mode, "ax_only");
    assert.equal(dRich.captureScreenshot, false);

    // Immediate changed_rect_overlap even before minAgeMs=1500 elapses
    const ring = new FrameRing({ capacity: 3, minChangedCells: 1 });
    const f1 = createRgba(320, 200, [30, 30, 30, 255]);
    const p1 = ring.push({ rgba: f1, displayId: "d0", timestampMs: 1000, nowMs: 1000 });
    const f2 = createRgba(320, 200, [30, 30, 30, 255]);
    fillRectRgba(f2, { x: 100, y: 80, width: 50, height: 40 }, [220, 220, 220, 255]);
    ring.push({ rgba: f2, displayId: "d0", timestampMs: 1200, nowMs: 1200 });

    const fastOverlap = ring.isTargetStale({ referenceSeq: p1.entry.seq, x: 120, y: 100, nowMs: 1300 });
    assert.equal(fastOverlap.stale, true);
    assert.equal(fastOverlap.reason, "changed_rect_overlap");
  });

  it("checks live ctrl.enabled in ax_* actions and honors submit: true in type_text / ax_type", async () => {
    const backend = new MockMachineBackend();
    const ax1 = await backend.queryAccessibility({});
    const notesEl = ax1.elements.find((e) => e.name === "Notes")!;
    const saveEl = ax1.elements.find((e) => e.name === "Save")!;

    // Type with submit: true logs a trailing Return press
    const axTypeRes = await backend.executeGuiAction({ kind: "ax_type", ref: notesEl.ref, text: "Hello", submit: true });
    assert.equal(axTypeRes.ok, true);
    const typeTextRes = await backend.executeGuiAction({ kind: "type_text", text: " World", submit: true });
    assert.equal(typeTextRes.ok, true);
    const returnLogs = backend.getActionLog().filter((e) => e.kind === "press_key" && e.detail.key === "Return");
    assert.equal(returnLogs.length, 2);

    // Mutate control disabled state on live window after cached snapshot was taken
    const internalWin = (backend as unknown as { windows: Array<{ id: string; controls: Array<{ name: string; enabled: boolean }> }> }).windows.find(
      (w) => w.id === "win-notes",
    )!;
    internalWin.controls.find((c) => c.name === "Save")!.enabled = false;
    const disabledPress = await backend.executeGuiAction({ kind: "ax_press", ref: saveEl.ref, tableId: ax1.tableId });
    assert.equal(disabledPress.ok, false);
    assert.equal(disabledPress.errorCode, "element_disabled");
  });

  it("rejects non-finite (NaN / Infinity) coordinates in manageWindow move_resize across all coordSpaces without corrupting bounds", async () => {
    const backend = new MockMachineBackend();
    const beforeWin = (await backend.listWindows()).find((w) => w.id === "win-notes")!;
    const beforeAx = await backend.queryAccessibility({ windowId: "win-notes" });
    const beforeBounds = { ...beforeWin.bounds };
    const beforeControlBounds = beforeAx.elements.map((e) => ({ name: e.name, bounds: { ...e.bounds } }));

    const invalidCases = [
      { coordSpace: "global" as const, x: Number.NaN },
      { coordSpace: "global" as const, x: 100, y: Number.POSITIVE_INFINITY },
      { coordSpace: "global" as const, width: Number.POSITIVE_INFINITY },
      { coordSpace: "global" as const, height: Number.NaN },
      { coordSpace: "display" as const, x: Number.NEGATIVE_INFINITY },
      { coordSpace: "display" as const, width: Number.POSITIVE_INFINITY },
      { coordSpace: "display" as const, height: Number.NaN },
      { coordSpace: "frame" as const, width: Number.NEGATIVE_INFINITY },
      { coordSpace: "norm1000" as const, width: Number.NaN },
    ];

    for (const bad of invalidCases) {
      await assert.rejects(
        () => backend.manageWindow({ op: "move_resize", windowId: "win-notes", ...bad }),
        (err: unknown) => err instanceof PerceptionError && err.code === "INVALID_COORDINATE",
      );
    }

    const afterWin = (await backend.listWindows()).find((w) => w.id === "win-notes")!;
    assert.deepEqual(afterWin.bounds, beforeBounds);
    const afterAx = await backend.queryAccessibility({ windowId: "win-notes" });
    const afterControlBounds = afterAx.elements.map((e) => ({ name: e.name, bounds: { ...e.bounds } }));
    assert.deepEqual(afterControlBounds, beforeControlBounds);
  });

  it("rejects non-positive (<= 0) width/height in manageWindow move_resize atomically across all coordSpaces", async () => {
    const backend = new MockMachineBackend();
    const beforeWin = (await backend.listWindows()).find((w) => w.id === "win-notes")!;
    const beforeAx = await backend.queryAccessibility({ windowId: "win-notes" });
    const beforeBounds = { ...beforeWin.bounds };
    const beforeControlBounds = beforeAx.elements.map((e) => ({ name: e.name, bounds: { ...e.bounds } }));

    const spaces = ["global", "display", "frame", "norm1000"] as const;
    const nonPositiveDims = [0, -0, -0.5, -1, -10];

    for (const coordSpace of spaces) {
      for (const badVal of nonPositiveDims) {
        await assert.rejects(
          () => backend.manageWindow({ op: "move_resize", windowId: "win-notes", coordSpace, width: badVal }),
          (err: unknown) => err instanceof PerceptionError && err.code === "INVALID_COORDINATE",
        );
        await assert.rejects(
          () => backend.manageWindow({ op: "move_resize", windowId: "win-notes", coordSpace, height: badVal }),
          (err: unknown) => err instanceof PerceptionError && err.code === "INVALID_COORDINATE",
        );
      }

      // Mixed valid x/y (+ valid positive other dimension) with non-positive width/height must reject atomically
      const mixedCases = [
        { coordSpace, x: 250, y: 180, width: 0, height: 400 },
        { coordSpace, x: 250, y: 180, width: -10, height: 400 },
        { coordSpace, x: 250, y: 180, width: 500, height: 0 },
        { coordSpace, x: 250, y: 180, width: 500, height: -0.5 },
        { coordSpace, x: 250, y: 180, width: 500, height: -25 },
      ];
      for (const mixed of mixedCases) {
        await assert.rejects(
          () => backend.manageWindow({ op: "move_resize", windowId: "win-notes", ...mixed }),
          (err: unknown) => err instanceof PerceptionError && err.code === "INVALID_COORDINATE",
        );
      }
    }

    const afterWin = (await backend.listWindows()).find((w) => w.id === "win-notes")!;
    assert.deepEqual(afterWin.bounds, beforeBounds);
    const afterAx = await backend.queryAccessibility({ windowId: "win-notes" });
    const afterControlBounds = afterAx.elements.map((e) => ({ name: e.name, bounds: { ...e.bounds } }));
    assert.deepEqual(afterControlBounds, beforeControlBounds);
  });

  it("returns unchanged: false with full elements on alternating queryAccessibility filters (Title -> Cancel -> Title)", async () => {
    const backend = new MockMachineBackend();

    const q1 = await backend.queryAccessibility({ name: "Title" });
    assert.equal(q1.unchanged, false);
    assert.equal(q1.elements.length, 1);
    assert.equal(q1.elements[0]!.name, "Title");
    assert.ok(q1.textTable?.includes('"Title"'));

    const q2 = await backend.queryAccessibility({ name: "Cancel" });
    assert.equal(q2.unchanged, false);
    assert.equal(q2.elements.length, 1);
    assert.equal(q2.elements[0]!.name, "Cancel");
    assert.ok(q2.textTable?.includes('"Cancel"'));

    // Alternating back to "Title" after "Cancel" on the same tableId must not return unchanged: true
    const q3 = await backend.queryAccessibility({ name: "Title" });
    assert.equal(q3.tableId, q1.tableId);
    assert.equal(q3.seq, 3);
    assert.equal(q3.unchanged, false);
    assert.equal(q3.elements.length, 1);
    assert.equal(q3.elements[0]!.name, "Title");
    assert.ok(q3.textTable?.includes('"Title"'));
    assert.equal(q3.textTable?.includes("unchanged=true"), false);

    // Consecutive identical filters still return unchanged: true
    const q4 = await backend.queryAccessibility({ name: "Title" });
    assert.equal(q4.unchanged, true);
    assert.ok(q4.textTable?.includes("unchanged=true elements=1"));

    const q5 = await backend.queryAccessibility({ name: "Cancel" });
    assert.equal(q5.unchanged, false);
    assert.ok(q5.textTable?.includes('"Cancel"'));
    const q6 = await backend.queryAccessibility({ name: "Cancel" });
    assert.equal(q6.unchanged, true);
    assert.ok(q6.textTable?.includes("unchanged=true elements=1"));
  });
});
