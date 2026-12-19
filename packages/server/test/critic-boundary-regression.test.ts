import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { OrchestratorRunView } from "@ancilla/daemon";
import { AncillaServer } from "../src/server.js";

describe("Companion orchestrator DTO boundary regressions", () => {
  const sanitize = (view: OrchestratorRunView) =>
    (AncillaServer.prototype as unknown as {
      sanitizeOrchestratorRun: (v: OrchestratorRunView) => ReturnType<AncillaServer["companionOrchestratorRuns"]>[number];
    }).sanitizeOrchestratorRun.call(
      { store: { getSession: () => ({ title: "Boundary Probe" }) } },
      view,
    );

  it("strips host usernames from /home/<user>, /Users/<user>, and C:\\Users\\<user> even without trailing slash", () => {
    const view = {
      runId: "run_path_leak",
      sessionId: "s1",
      status: "completed",
      phase: "done",
      prompt: "probe",
      wave: 1,
      maxWaves: 1,
      waves: [],
      harborSummary: {
        id: "h1",
        stage: "E_strict",
        status: "tampered",
        isolationTier: "tier-a",
        exitCode: 1,
        executedTests: 1,
        passedTests: 0,
        baselineTests: 1,
        tamperedPaths: [
          "/home/secretuser",
          "/Users/secretmac",
          "C:\\Users\\secretwin",
          "/home/secretuser/repo/a.ts",
          "C:\\Users\\secretwin\\repo\\b.ts",
        ],
        hostEscapeDetected: true,
        durationMs: 10,
        command: [],
        digest: "abc",
      },
      createdAt: "2026-12-19T00:00:00.000Z",
    } as unknown as OrchestratorRunView;

    const sanitized = sanitize(view);
    const paths = sanitized.harborSummary?.tamperedPaths ?? [];
    for (const p of paths) {
      assert.ok(!p.includes("secretuser"), `leaked Linux username in "${p}"`);
      assert.ok(!p.includes("secretmac"), `leaked macOS username in "${p}"`);
      assert.ok(!p.includes("secretwin"), `leaked Windows username in "${p}"`);
    }
    assert.equal(paths[0], "~");
    assert.equal(paths[1], "~");
    assert.equal(paths[2], "~");
    assert.equal(paths[3], "~/repo/a.ts");
    assert.equal(paths[4], "~/repo/b.ts");
  });

  it("handles null/malformed array items inside waves, dispatches, claimPool.faultLines, and hypotheses without throwing", () => {
    const adversarial = {
      runId: "run_null_elements",
      sessionId: "s1",
      status: "running",
      phase: "executing",
      prompt: "probe",
      wave: 1,
      maxWaves: 2,
      waves: [
        null,
        {
          wave: 1,
          kind: "dispatch",
          goal: "g",
          dispatches: [null],
        },
      ],
      claimPool: {
        clusters: [],
        unsharedEvidence: [],
        faultLines: [null],
        effectiveIndependentFamilies: 1,
      },
      hypotheses: [null],
      createdAt: "2026-12-19T00:00:00.000Z",
    } as unknown as OrchestratorRunView;

    const sanitized = sanitize(adversarial);
    assert.equal(sanitized.runId, "run_null_elements");
    assert.equal(sanitized.claimPool?.faultLines.length, 0);
    assert.equal(sanitized.hypotheses?.length, 0);
  });
});
