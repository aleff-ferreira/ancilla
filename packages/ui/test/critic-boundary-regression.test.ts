import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractActiveFaultLines, summarizeClaimPool } from "../src/model/orchestrator.js";
import {
  SIGIL_UNIFORM_FLOATS,
  renderCompanionStage,
  writeSigilUniforms,
  type CompanionStageUniforms,
} from "../src/rendering/index.js";

describe("Rendering & orchestrator truthfulness boundary regressions", () => {
  it("guards writeSigilUniforms against NaN and Infinity on all numeric inputs", () => {
    const out = new Float32Array(SIGIL_UNIFORM_FLOATS);
    writeSigilUniforms(out, {
      width: Number.NaN,
      height: Number.POSITIVE_INFINITY,
      timeSec: Number.NaN,
      variant: "stage",
      hueDeg: Number.NaN,
      glow: Number.POSITIVE_INFINITY,
      detail: Number.NaN,
      mood: "idle",
      gazeX: Number.NaN,
      gazeY: Number.NEGATIVE_INFINITY,
      micRms: Number.NaN,
      voiceRms: Number.POSITIVE_INFINITY,
      darkTheme: true,
      qualityScale: Number.NaN,
      formIndex: Number.NaN,
      optic: { cx: Number.NaN, cy: Number.POSITIVE_INFINITY, r: Number.NaN },
      spectrum: [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 5, 0.5, 0.2, 0.1],
    });

    for (let i = 0; i < out.length; i++) {
      assert.ok(Number.isFinite(out[i]), `uniform float[${i}] must be finite, got ${out[i]}`);
    }
  });

  it("ignores non-finite dimensions in renderCompanionStage without passing NaN to drawImage", () => {
    const origWin = (globalThis as { window?: unknown }).window;
    const origDoc = (globalThis as { document?: unknown }).document;
    const drawImageArgs: unknown[][] = [];
    let fallbacks = 0;
    try {
      (globalThis as { window?: unknown }).window = {
        devicePixelRatio: 2,
        addEventListener: () => {},
        matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      };
      (globalThis as { document?: unknown }).document = {
        createElement: () => ({
          width: 0,
          height: 0,
          addEventListener: () => {},
          getContext: (kind: string) =>
            kind === "webgl2"
              ? {
                  VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
                  COLOR_BUFFER_BIT: 5, BLEND: 6, ONE: 7, ONE_MINUS_SRC_ALPHA: 8, TRIANGLES: 9,
                  isContextLost: () => false, createShader: () => ({}), shaderSource: () => {}, compileShader: () => {},
                  getShaderParameter: () => true, deleteShader: () => {}, createProgram: () => ({}), attachShader: () => {},
                  linkProgram: () => {}, getProgramParameter: () => true, deleteProgram: () => {},
                  getUniformLocation: () => ({}), createVertexArray: () => ({}), bindVertexArray: () => {},
                  viewport: () => {}, clearColor: () => {}, clear: () => {}, enable: () => {}, blendFunc: () => {},
                  useProgram: () => {}, uniform4f: () => {}, drawArrays: () => {},
                }
              : null,
        }),
        visibilityState: "visible",
        addEventListener: () => {},
        removeEventListener: () => {},
      };

      const ctx = {
        clearRect: () => {},
        drawImage: (...args: unknown[]) => drawImageArgs.push(args),
      } as unknown as CanvasRenderingContext2D;

      const uniforms: CompanionStageUniforms = {
        timeSec: 1,
        stageVariant: "stage",
        detail: 1,
        moodIndex: 0,
        formIndex: 0,
        hueDeg: 180,
        energy: 0.5,
        voiceLevel: 0,
        gaze: { x: 0, y: 0, current: { x: 0, y: 0 } },
        quality: "high",
        darkTheme: true,
        reducedMotion: false,
      };

      renderCompanionStage(ctx, Number.NaN, 160, 2, "webgl2", uniforms, () => {
        fallbacks += 1;
      });
      renderCompanionStage(ctx, 160, Number.POSITIVE_INFINITY, 2, "webgl2", uniforms, () => {
        fallbacks += 1;
      });
      assert.equal(fallbacks, 0);
      assert.equal(drawImageArgs.length, 0);
    } finally {
      (globalThis as { window?: unknown }).window = origWin;
      (globalThis as { document?: unknown }).document = origDoc;
    }
  });

  it("treats claimPool faultLines status='resolved' case-insensitively across extractActiveFaultLines and summarizeClaimPool", () => {
    const claimPool = {
      clusters: [],
      unsharedEvidence: [],
      faultLines: [
        {
          faultLineId: "fl-1",
          topic: "Resolved uppercase",
          claimIds: [],
          opposingArtifactIds: ["A1", "A2"],
          opposingFamilies: [],
          severity: "high" as const,
          status: "RESOLVED" as "resolved",
        },
        {
          faultLineId: "fl-2",
          topic: "Resolved titlecase",
          claimIds: [],
          opposingArtifactIds: ["A1", "A2"],
          opposingFamilies: [],
          severity: "medium" as const,
          status: "Resolved" as "resolved",
        },
      ],
      effectiveIndependentFamilies: 2,
    };

    assert.equal(extractActiveFaultLines({ claimPool, hypotheses: [] }).length, 0);
    assert.equal(summarizeClaimPool(claimPool)?.openFaultLines, 0);
    assert.equal(summarizeClaimPool(claimPool)?.resolvedFaultLines, 2);
  });
});
