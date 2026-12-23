import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SIGIL_STAGE_GLSL_FS,
  SIGIL_STAGE_WGSL,
  SIGIL_UNIFORM_FLOATS,
  RenderScheduler,
  drawCompanionOptic2D,
  drawSynapticField2D,
  qualityTierToScale,
  renderCompanionStage,
  writeSigilUniforms,
  type CompanionStageUniforms,
  type PointerGazeState,
  type RenderQuality,
  type RenderTier,
  type SynapticEdgeKind,
  type SynapticFaultLineItem,
} from "../src/rendering/index.js";

function repoRoot(): string {
  let cur = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(cur, "packages", "ui", "package.json")) && dirname(cur) !== cur) {
    cur = dirname(cur);
  }
  return cur;
}

function createMock2DContext() {
  const calls: Array<{ op: string; args: unknown[] }> = [];
  const noopGrad = () => ({ addColorStop: () => {} });
  const ctx = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    globalAlpha: 1,
    lineDashOffset: 0,
    save: () => calls.push({ op: "save", args: [] }),
    restore: () => calls.push({ op: "restore", args: [] }),
    clearRect: (...args: unknown[]) => calls.push({ op: "clearRect", args }),
    fillRect: (...args: unknown[]) => calls.push({ op: "fillRect", args }),
    rect: (...args: unknown[]) => calls.push({ op: "rect", args }),
    beginPath: () => calls.push({ op: "beginPath", args: [] }),
    closePath: () => calls.push({ op: "closePath", args: [] }),
    moveTo: (...args: unknown[]) => calls.push({ op: "moveTo", args }),
    lineTo: (...args: unknown[]) => calls.push({ op: "lineTo", args }),
    bezierCurveTo: (...args: unknown[]) => calls.push({ op: "bezierCurveTo", args }),
    quadraticCurveTo: (...args: unknown[]) => calls.push({ op: "quadraticCurveTo", args }),
    arc: (...args: unknown[]) => calls.push({ op: "arc", args }),
    fill: () => calls.push({ op: "fill", args: [] }),
    stroke: () => calls.push({ op: "stroke", args: [] }),
    translate: (...args: unknown[]) => calls.push({ op: "translate", args }),
    rotate: (...args: unknown[]) => calls.push({ op: "rotate", args }),
    scale: (...args: unknown[]) => calls.push({ op: "scale", args }),
    setLineDash: (d: number[]) => calls.push({ op: "setLineDash", args: [d] }),
    drawImage: (...args: unknown[]) => calls.push({ op: "drawImage", args }),
    createLinearGradient: noopGrad,
    createRadialGradient: noopGrad,
  } as unknown as CanvasRenderingContext2D;
  return { ctx, calls };
}

describe("Rendering engine frozen §2.2 contracts & shader parity", () => {
  it("exports frozen RenderTier, RenderQuality, PointerGazeState, and SynapticEdgeKind contracts", () => {
    const tiers: readonly RenderTier[] = ["webgpu", "webgl2", "canvas2d", "static"];
    const qualities: readonly RenderQuality[] = ["high", "medium", "low"];
    const edgeKinds: readonly SynapticEdgeKind[] = [
      "data",
      "verify",
      "debate",
      "repair",
      "hedge",
      "canary",
      "lead",
      "synth",
    ];
    const gaze: PointerGazeState = {
      x: 0.2,
      y: -0.1,
      get current() {
        return { x: this.x, y: this.y };
      },
      targetX: 0.25,
      targetY: -0.15,
      active: true,
    };

    assert.equal(tiers.length, 4);
    assert.equal(qualities.length, 3);
    assert.equal(edgeKinds.length, 8);
    assert.equal(gaze.current.x, 0.2);
    assert.equal(SIGIL_UNIFORM_FLOATS, 28);
    assert.equal(qualityTierToScale("high"), 1.0);
    assert.equal(qualityTierToScale("medium"), 0.67);
    assert.equal(qualityTierToScale("low"), 0.42);
  });

  it("maintains WGSL / GLSL parity for variant 3 (disc), calcAO, soft shadow, Fresnel dispersion, and qualityScale steps", () => {
    assert.match(SIGIL_STAGE_GLSL_FS, /length\(vec2\(max\(0\.0,\s*length\(q\.xz\)\s*-\s*0\.72\),\s*q\.y\)\)\s*-\s*0\.018/);
    assert.match(SIGIL_STAGE_WGSL, /length\(vec2<f32>\(max\(0\.0,\s*length\(q\.xz\)\s*-\s*0\.72\),\s*q\.y\)\)\s*-\s*0\.018/);

    assert.match(SIGIL_STAGE_GLSL_FS, /float calcAO\(/);
    assert.match(SIGIL_STAGE_WGSL, /fn calcAO\(/);
    assert.match(SIGIL_STAGE_GLSL_FS, /float calcSoftShadow\(/);
    assert.match(SIGIL_STAGE_WGSL, /fn calcSoftShadow\(/);
    assert.match(SIGIL_STAGE_GLSL_FS, /dispersionTint/);
    assert.match(SIGIL_STAGE_WGSL, /dispersionTint/);

    assert.match(SIGIL_STAGE_GLSL_FS, /qScale > 0\.8 \? 48 : \(qScale > 0\.55 \? 32 : 20\)/);
    assert.match(SIGIL_STAGE_WGSL, /select\(select\(20,\s*32,\s*qScale > 0\.55\),\s*48,\s*qScale > 0\.8\)/);
    // Analytical screen-space SDF anti-aliasing & WGSL p3 xz rotation parity
    assert.match(SIGIL_STAGE_GLSL_FS, /smoothstep\(0\.0025 \+ aa,\s*0\.0025,\s*minD\)/);
    assert.match(SIGIL_STAGE_WGSL, /smoothstep\(0\.0025 \+ aa,\s*0\.0025,\s*minD\)/);
    assert.match(SIGIL_STAGE_WGSL, /rot2\(0\.52\)\s*\*\s*p3\.xz/);

    const out = new Float32Array(SIGIL_UNIFORM_FLOATS);
    writeSigilUniforms(out, {
      width: 160,
      height: 160,
      timeSec: 1.5,
      variant: "stage",
      hueDeg: 160,
      glow: 0.7,
      detail: 2,
      mood: "working",
      gazeX: 0.4,
      gazeY: -0.3,
      micRms: 0.2,
      voiceRms: 0.65,
      darkTheme: true,
      qualityScale: 0.67,
      formIndex: 3,
      optic: { cx: 100, cy: 60, r: 24 },
      spectrum: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8],
    });
    assert.equal(out[3], 3);
    assert.ok(Math.abs(out[16]! - 0.67) < 1e-4);
    assert.equal(out[17], 3);
    assert.ok(Math.abs(out[18]! - 0.25) < 1e-4);
    assert.ok(Math.abs(out[19]! - (-0.25)) < 1e-4);
    assert.ok(Math.abs(out[20]! - 0.1) < 1e-4);
    assert.ok(Math.abs(out[27]! - 0.8) < 1e-4);

    // Backwards compatibility with legacy 16-float uniform buffers
    const legacy = new Float32Array(16);
    writeSigilUniforms(legacy, {
      width: 96,
      height: 96,
      timeSec: 0,
      variant: "halo",
      hueDeg: 200,
      glow: 0.5,
      detail: 1,
      mood: "idle",
      gazeX: 0,
      gazeY: 0,
      micRms: 0,
      voiceRms: 0,
      darkTheme: true,
      qualityScale: 0.5,
    });
    assert.equal(legacy.length, 16);
    assert.equal(legacy[0], 96);
  });

  it("preserves ProceduralCanvas primary useEffect deps while supporting fpsCap via ref/setter", () => {
    const src = readFileSync(join(repoRoot(), "packages/ui/src/rendering/ProceduralCanvas.tsx"), "utf8");
    assert.match(src, /readonly fpsCap\?: number;/);
    assert.match(src, /taskRef\.current\?\.setFpsCap\(fpsCap\)/);
    assert.match(
      src,
      /\[desiredTier,\s*width,\s*height,\s*active,\s*priority,\s*capabilities\.dpr,\s*capabilities\.reducedMotion,\s*capabilities\.forcedColors,\s*redrawKey\]/,
    );
  });
});

describe("RenderScheduler adaptive quality, fpsCap, multi-canvas DPR clamp & metrics", () => {
  it("supports fpsCap throttling, hysteresis step-down/up, multi-canvas DPR clamping, and extended getMetrics()", () => {
    const origWin = (globalThis as { window?: unknown }).window;
    const origDoc = (globalThis as { document?: unknown }).document;
    const origRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    const origCancel = (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;
    const origPerf = globalThis.performance;

    let nowMs = 1000;
    let rafSeq = 1;
    const rafQueue = new Map<number, (ts: number) => void>();
    const scheduler = new RenderScheduler();

    const stepTick = (dtMs: number) => {
      const next = [...rafQueue.entries()][0]!;
      rafQueue.delete(next[0]);
      nowMs += dtMs;
      next[1](nowMs);
    };

    try {
      (globalThis as { document?: unknown }).document = {
        visibilityState: "visible",
        addEventListener: () => {},
        removeEventListener: () => {},
      };
      (globalThis as { window?: unknown }).window = {
        devicePixelRatio: 2,
        addEventListener: () => {},
        matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      };
      (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = (cb: (ts: number) => void) => {
        const id = rafSeq++;
        rafQueue.set(id, cb);
        return id;
      };
      (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = (id: number) => {
        rafQueue.delete(id);
      };
      globalThis.performance = { ...origPerf, now: () => nowMs } as Performance;

      let cappedDraws = 0;
      const capped = scheduler.register({
        active: true,
        fpsCap: 20,
        onFrame: () => {
          cappedDraws += 1;
        },
      });

      // 18 ticks @ 16.6ms (~300ms): 20fps should draw ~6-7 times, not 18
      for (let i = 0; i < 18; i++) stepTick(16.6);
      assert.ok(cappedDraws >= 5 && cappedDraws <= 8, `expected ~6-7 capped draws, got ${cappedDraws}`);

      // Slow streak drops quality high -> medium -> low and increments droppedFrames
      for (let i = 0; i < 21; i++) stepTick(24);
      const lowMetrics = scheduler.getMetrics();
      assert.equal(lowMetrics.quality, "low");
      assert.equal(lowMetrics.dprScale, 1);
      assert.ok(lowMetrics.droppedFrames >= 21);

      // Fast streak recovers quality low -> medium -> high
      for (let i = 0; i < 130; i++) stepTick(16.0);
      const recovered = scheduler.getMetrics();
      assert.equal(recovered.quality, "high");
      assert.equal(recovered.dprScale, 2);

      // Registering > 12 active canvases clamps dprScale <= 1 and steps quality down
      const extraHandles = Array.from({ length: 14 }, () =>
        scheduler.register({ active: true, onFrame: () => {} }),
      );
      const crowded = scheduler.getMetrics();
      assert.equal(crowded.dprScale, 1);
      assert.notEqual(crowded.quality, "high");

      // Idle paused count reflects inactive surfaces
      extraHandles[0]!.setActive(false);
      extraHandles[1]!.setActive(false);
      assert.equal(scheduler.getMetrics().idlePausedCount, 2);

      scheduler.recordGpuMetrics(3, 4_000_000);
      const m = scheduler.getMetrics();
      assert.equal(m.batchedGpuDraws, 3);
      assert.equal(m.vramBudgetBytes, 4_000_000);

      for (const h of extraHandles) h.dispose();
      capped.dispose();
    } finally {
      scheduler.dispose();
      (globalThis as { window?: unknown }).window = origWin;
      (globalThis as { document?: unknown }).document = origDoc;
      (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = origRaf;
      (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = origCancel;
      globalThis.performance = origPerf;
    }
  });
});

describe("renderCompanionStage shared WebGPU offscreen blitter & fallback contracts", () => {
  it("invokes fallback2D for canvas2d, static, or reducedMotion, and shares 1 WebGPU offscreen blitter + cache across 42 canvases", async () => {
    const { ctx, calls } = createMock2DContext();
    const gaze: PointerGazeState = {
      x: 0.1,
      y: -0.1,
      get current() {
        return { x: this.x, y: this.y };
      },
    };
    const baseUniforms: CompanionStageUniforms = {
      timeSec: 1.0,
      stageVariant: "stage",
      detail: 1,
      moodIndex: 0,
      formIndex: 0,
      hueDeg: 185,
      energy: 0.7,
      voiceLevel: 0,
      gaze,
      optic: { cx: 80, cy: 76, r: 24 },
      spectrum: new Float32Array(8),
      quality: "high",
      darkTheme: true,
      reducedMotion: false,
    };

    let fallbacks = 0;
    renderCompanionStage(ctx, 160, 160, 2, "canvas2d", baseUniforms, () => {
      fallbacks += 1;
    });
    renderCompanionStage(ctx, 160, 160, 2, "static", baseUniforms, () => {
      fallbacks += 1;
    });
    renderCompanionStage(ctx, 160, 160, 2, "webgpu", { ...baseUniforms, reducedMotion: true }, () => {
      fallbacks += 1;
    });
    assert.equal(fallbacks, 3);
    assert.equal(calls.filter((c) => c.op === "drawImage").length, 0);

    // Mock single shared WebGPU context + offscreen 2D tile cache
    const origWin = (globalThis as { window?: unknown }).window;
    const origDoc = (globalThis as { document?: unknown }).document;
    const navDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");

    let webgpuCtxCount = 0;
    let submitCount = 0;
    const device = {
      createShaderModule: () => ({}),
      createBuffer: () => ({ destroy: () => {} }),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createRenderPipeline: () => ({}),
      createBindGroup: () => ({}),
      createCommandEncoder: () => ({
        beginRenderPass: () => ({ end: () => {}, setPipeline: () => {}, setBindGroup: () => {}, draw: () => {} }),
        finish: () => ({}),
      }),
      queue: {
        writeBuffer: () => {},
        submit: () => {
          submitCount += 1;
        },
      },
    };

    try {
      (globalThis as { window?: unknown }).window = {
        devicePixelRatio: 2,
        addEventListener: () => {},
        matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      };
      (globalThis as { document?: unknown }).document = {
        visibilityState: "visible",
        addEventListener: () => {},
        removeEventListener: () => {},
        createElement: () => ({
          width: 0,
          height: 0,
          getContext: (kind: string) => {
            if (kind === "webgpu") {
              webgpuCtxCount += 1;
              return {
                configure: () => {},
                unconfigure: () => {},
                getCurrentTexture: () => ({ createView: () => ({}) }),
              };
            }
            if (kind === "2d") {
              return {
                clearRect: () => {},
                drawImage: () => {},
                getImageData: () => ({ data: new Uint8ClampedArray([20, 200, 120, 255]) }),
              };
            }
            return null;
          },
        }),
      };
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
          gpu: {
            getPreferredCanvasFormat: () => "rgba8unorm",
            requestAdapter: async () => ({ requestDevice: async () => device }),
          },
        },
      });

      const capsUrl = new URL(`../src/rendering/capabilities.js?test=${Date.now()}`, import.meta.url).href;
      // Import fresh shaders + capabilities in same module graph using dynamic import
      const shadersMod = await import("../src/rendering/shaders.js");
      const capsMod = await import("../src/rendering/capabilities.js");
      const schedMod = await import("../src/rendering/scheduler.js");
      void capsUrl;

      await capsMod.acquireSharedWebGPUContext();
      const submitsBefore = submitCount;
      const webgpuCtxBefore = webgpuCtxCount;

      // Render 42 canvases with repeated gallery specs -> 1 shared offscreen canvas + tile cache hits!
      for (let i = 0; i < 42; i++) {
        const hue = [232, 195, 160][i % 3]!;
        const variant = (["halo", "optic", "cipher"] as const)[i % 3]!;
        shadersMod.renderCompanionStage(
          ctx,
          132,
          132,
          2,
          "webgpu",
          { ...baseUniforms, stageVariant: variant, hueDeg: hue },
          () => {
            throw new Error("fallback2D should not be invoked when WebGPU is ready");
          },
        );
      }

      const submitsDelta = submitCount - submitsBefore;
      assert.ok(webgpuCtxCount - webgpuCtxBefore <= 1, "must reuse at most 1 shared offscreen WebGPU canvas");
      assert.ok(submitsDelta <= 3, `expected <= 3 unique GPU submits across 42 tiled draws, got ${submitsDelta}`);
      assert.ok(
        schedMod.renderScheduler.getMetrics().vramBudgetBytes <= 32 * 1024 * 1024,
        "VRAM budget must stay strictly <= 32 MiB",
      );

      // Verify per-frame fresh GPU->2D transfer budget (max 2 fresh blits when activeCount > 16) + fixed 256px blitter
      const createdCanvases: Array<{ width: number; height: number; isWebGPU: boolean }> = [];
      const docMutable = globalThis.document as unknown as { createElement: () => unknown };
      const prevCreateElement = docMutable.createElement;
      docMutable.createElement = () => {
        const rec = { width: 0, height: 0, isWebGPU: false };
        createdCanvases.push(rec);
        return {
          get width() {
            return rec.width;
          },
          set width(v: number) {
            rec.width = v;
          },
          get height() {
            return rec.height;
          },
          set height(v: number) {
            rec.height = v;
          },
          getContext: (kind: string) => {
            if (kind === "webgpu") {
              rec.isWebGPU = true;
              return {
                configure: () => {},
                unconfigure: () => {},
                getCurrentTexture: () => ({ createView: () => ({}) }),
              };
            }
            if (kind === "2d") {
              return {
                clearRect: () => {},
                drawImage: () => {},
                getImageData: () => ({ data: new Uint8ClampedArray([20, 200, 120, 255]) }),
              };
            }
            return null;
          },
        };
      };

      const prevRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
      const prevCancelRaf = (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;
      const prevPerf = globalThis.performance;
      (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = () => 1;
      (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = () => {};
      // The blit budget is per frame: the scheduler's frame count plus a 14 ms clock window. No frame ticks here, so
      // only the clock separates frames, and it is injected: on the real one a slow run crosses a window mid-loop.
      let nowMs = 1_000_000;
      globalThis.performance = { ...prevPerf, now: () => nowMs } as Performance;
      const crowdHandles = Array.from({ length: 20 }, () =>
        schedMod.renderScheduler.register({ active: true, onFrame: () => {} }),
      );
      try {
        const distinctTargets = Array.from({ length: 12 }, () => createMock2DContext().ctx);
        let crowdFallbacks = 0;
        const drawCrowd = () => {
          const submitsBeforeCrowd = submitCount;
          crowdFallbacks = 0;
          for (let i = 0; i < distinctTargets.length; i++) {
            const size = [132, 96, 48][i % 3]!;
            shadersMod.renderCompanionStage(
              distinctTargets[i]!,
              size,
              size,
              1,
              "webgpu",
              { ...baseUniforms, hueDeg: 10 + i * 25, timeSec: 5.5 + i * 0.25 },
              () => {
                crowdFallbacks += 1;
              },
            );
          }
          return submitCount - submitsBeforeCrowd;
        };
        const crowdSubmits = drawCrowd();
        assert.ok(crowdSubmits <= 2, `expected <= 2 fresh GPU blits in a single crowded frame, got ${crowdSubmits}`);
        assert.ok(crowdFallbacks >= 10, `expected remaining cold tiles to yield cleanly to fallback2D, got ${crowdFallbacks}`);
        assert.ok(
          schedMod.renderScheduler.getMetrics().vramBudgetBytes <= 9 * 1024 * 1024,
          "compact blitter + 8 MiB tile cache must stay <= 9 MiB",
        );
        assert.equal(drawCrowd(), 0, "the same frame has no budget left for the cold tiles");
        nowMs += 14;
        assert.equal(drawCrowd(), 2, "the next frame gets the same budget of 2 fresh blits");
      } finally {
        for (const h of crowdHandles) h.dispose();
        globalThis.performance = prevPerf;
        (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = prevRaf;
        (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = prevCancelRaf;
        docMutable.createElement = prevCreateElement;
      }
    } finally {
      (globalThis as { window?: unknown }).window = origWin;
      (globalThis as { document?: unknown }).document = origDoc;
      if (navDesc) {
        Object.defineProperty(globalThis, "navigator", navDesc);
      } else {
        delete (globalThis as { navigator?: unknown }).navigator;
      }
    }
  });
});

describe("opticalField SynapticEdgeKind, faultLines, abortedStale, harborAlert & PixelFlow migration", () => {
  it("renders faultLines, abortedStale, edge kinds, harborAlert, and synthesisCoherence without fabricating idle motion", () => {
    const { ctx, calls } = createMock2DContext();
    const faultLines: SynapticFaultLineItem[] = [
      {
        claim: "Token budget mismatch",
        from: { x: 40, y: 30 },
        to: { x: 180, y: 90 },
        severity: "falsified",
      },
    ];

    drawSynapticField2D(ctx, {
      width: 240,
      height: 120,
      timeSec: 2.0,
      conduits: [
        {
          from: { x: 20, y: 30 },
          to: { x: 120, y: 30 },
          kind: "verify",
          active: true,
          burstEnergy: 0.8,
        },
        {
          from: { x: 20, y: 80 },
          to: { x: 120, y: 80 },
          kind: "debate",
          active: true,
          abortedStale: true,
        },
      ],
      faultLines,
      harborAlert: true,
      convergence: {
        x: 200,
        y: 60,
        radius: 20,
        score: 0.85,
        verificationCoverage: 0.72,
        passed: false,
        fragmentationRiskScore: 0.6,
        unsharedEvidenceRecall: 0.4,
        repaired: false,
      },
      darkTheme: true,
      reducedMotion: false,
    });

    const dashCalls = calls.filter((c) => c.op === "setLineDash");
    assert.ok(dashCalls.length >= 2, "must draw dashed abortedStale and falsified/fragmented traces");
    assert.ok(calls.some((c) => c.op === "quadraticCurveTo"), "must draw curved faultLine tension arc");
    assert.ok(calls.some((c) => c.op === "arc"), "must draw convergence and stall marker geometry");

    // Silent companion optic renders 0 acoustic corona arcs
    const silent = createMock2DContext();
    drawCompanionOptic2D(silent.ctx, {
      width: 160,
      height: 160,
      timeSec: 1.0,
      hueDeg: 170,
      glow: 0.6,
      mood: "idle",
      micRms: 0,
      voiceRms: 0,
      bands: [0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1],
    });
    const active = createMock2DContext();
    drawCompanionOptic2D(active.ctx, {
      width: 160,
      height: 160,
      timeSec: 1.0,
      hueDeg: 170,
      glow: 0.6,
      mood: "working",
      micRms: 0,
      voiceRms: 0.7,
      bands: [0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1],
    });
    const silentArcs = silent.calls.filter((c) => c.op === "arc").length;
    const activeArcs = active.calls.filter((c) => c.op === "arc").length;
    assert.ok(activeArcs > silentArcs, "speaking 8-band spectrum must add harmonic arcs while silent adds zero");
  });

  it("PixelFlow has zero standalone RAF coordinator and delegates to renderScheduler", () => {
    const src = readFileSync(join(repoRoot(), "packages/ui/src/components/ui/PixelFlow.tsx"), "utf8");
    assert.doesNotMatch(src, /scheduledSurfaces/);
    assert.doesNotMatch(src, /requestAnimationFrame/);
    assert.doesNotMatch(src, /cancelAnimationFrame/);
    assert.match(src, /renderScheduler\.register\(/);
    assert.match(src, /useReducedMotionPreference/);
  });
});
