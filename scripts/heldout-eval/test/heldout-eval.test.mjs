import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { REPO_ROOT } from "../server.mjs";
import {
  aggregateC2Pool,
  detectReportConcatenation,
  evaluateCausalEmergence,
  scoreTaskOutput,
} from "../scorers.mjs";
import {
  CORE_TASK_SPECS,
  HELDOUT_TASK_SPECS,
  STRESS_TASK_SPECS,
  getTaskSpec,
} from "../tasks.mjs";
import { generateAcidBaseTrendPng, generateInfusionPkChartPng, generateRenalPkTelemetryPng, generateSchedulerBoundsPng, generateThermalFanChartPng } from "../png-chart.mjs";

describe("heldout-eval suite isolation, fixtures, and scorers", () => {
  it("defines 15 distinct tasks across categories A-E with 12 core and 3 stress", () => {
    assert.equal(HELDOUT_TASK_SPECS.length, 15);
    assert.equal(CORE_TASK_SPECS.length, 12);
    assert.equal(STRESS_TASK_SPECS.length, 3);
    const ids = new Set(HELDOUT_TASK_SPECS.map((t) => t.id));
    assert.equal(ids.size, 15);
    for (const id of ["H-A1", "H-A2", "H-A3", "H-B1", "H-B2", "H-B3", "H-C1", "H-C2", "H-D1", "H-D2", "H-X1", "H-X2", "H-E1", "H-E2", "H-E3"]) {
      assert.ok(ids.has(id), `Missing ${id}`);
    }
  });

  it("maintains strict held-out isolation from scripts/e2e-orchestrator/lib/fixtures.mjs", () => {
    const e2eFixtures = readFileSync(join(REPO_ROOT, "scripts/e2e-orchestrator/lib/fixtures.mjs"), "utf8");
    const forbiddenOverlapTokens = [
      "OCSP_STAPLE_EXPIRED_180S",
      "cgroup_v2_psi_some_avg10",
      "FLAG_HEMOLYSIS_PSEUDOHYPERKALEMIA",
      "AsyncLeaseCache",
      "mergeWindows",
      "cystatin_c_mg_l",
      "streamAuditRows",
      "thermal_fan_plot.png",
    ];
    for (const tok of forbiddenOverlapTokens) {
      assert.equal(e2eFixtures.includes(tok), false, `Token ${tok} overlaps with e2e fixtures`);
    }
    const e2eOnlyTokens = ["02:15 UTC", "idx_session_lease", "memory.high=22GiB", "c.3028+1G>A", "somaxconn=128"];
    const tasksSrc = readFileSync(join(REPO_ROOT, "scripts/heldout-eval/tasks.mjs"), "utf8");
    for (const tok of e2eOnlyTokens) {
      assert.equal(tasksSrc.includes(tok), false, `tasks.mjs unexpectedly contains e2e token ${tok}`);
    }
  });

  it("materializes H-A1 with >=10KB files and middle-band clues", () => {
    const mat = getTaskSpec("H-A1").materialize();
    try {
      const tls = readFileSync(join(mat.workspaceDir, "logs/gateway_tls.log"), "utf8");
      assert.ok(tls.length >= 10_000);
      const idx = tls.indexOf("OCSP_STAPLE_EXPIRED_180S");
      const ratio = idx / tls.length;
      assert.ok(ratio >= 0.40 && ratio <= 0.65, `tls ratio ${ratio}`);
    } finally {
      mat.cleanup();
    }
    assert.equal(existsSync(mat.workspaceDir), false);
  });

  it("materializes H-B1, H-B2, H-A3, H-B3, H-D2, and H-X1 where baseline passes, hidden fails on buggy code, and hidden passes fully on reference fix", () => {
    for (const [id, expectedTests] of [["H-B1", 8], ["H-B2", 8], ["H-A3", 8], ["H-B3", 10], ["H-D2", 8], ["H-X1", 10]]) {
      const mat = getTaskSpec(id).materialize();
      try {
        assert.equal(mat.runBaselineTests().ok, true, `${id} baseline smoke test must pass initially`);
        const buggy = mat.runHiddenSuite();
        assert.equal(buggy.ok, false, `${id} hidden suite must fail on buggy code`);
        mat.applyReferenceFix();
        const fixed = mat.runHiddenSuite();
        assert.equal(fixed.ok, true, `${id} hidden suite must pass on reference fix: ${fixed.output}`);
        assert.equal(fixed.passedTests, expectedTests);
      } finally {
        mat.cleanup();
      }
      assert.equal(existsSync(mat.workspaceDir), false);
    }
  });

  it("generates crisp 800x500 PNGs for H-D1, H-A3, and H-D2 with zero numeric chart values in workspace text logs", () => {
    const buf = generateThermalFanChartPng();
    assert.ok(buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])));
    assert.equal(buf.readUInt32BE(16), 800);
    assert.equal(buf.readUInt32BE(20), 500);

    const pkBuf = generateInfusionPkChartPng();
    assert.ok(pkBuf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])));
    assert.equal(pkBuf.readUInt32BE(16), 800);
    assert.equal(pkBuf.readUInt32BE(20), 500);

    const renalBuf = generateRenalPkTelemetryPng();
    assert.ok(renalBuf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])));
    assert.equal(renalBuf.readUInt32BE(16), 800);
    assert.equal(renalBuf.readUInt32BE(20), 500);

    const schedBuf = generateSchedulerBoundsPng();
    assert.ok(schedBuf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])));
    assert.equal(schedBuf.readUInt32BE(16), 800);
    assert.equal(schedBuf.readUInt32BE(20), 500);

    const acidBuf = generateAcidBaseTrendPng();
    assert.ok(acidBuf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])));
    assert.equal(acidBuf.readUInt32BE(16), 800);
    assert.equal(acidBuf.readUInt32BE(20), 500);

    const mat = getTaskSpec("H-D1").materialize();
    try {
      const note = readFileSync(join(mat.workspaceDir, "incident_note.txt"), "utf8");
      assert.equal(note.includes("84"), false);
      assert.equal(note.includes("135"), false);
      assert.equal(note.includes("150"), false);
    } finally {
      mat.cleanup();
    }

    const matA3 = getTaskSpec("H-A3").materialize();
    try {
      const spec = readFileSync(join(matA3.workspaceDir, "SPEC.md"), "utf8");
      assert.equal(spec.includes("18"), false);
      assert.equal(spec.includes("39.5"), false);
      assert.equal(spec.includes("42"), false);
    } finally {
      matA3.cleanup();
    }

    const matD2 = getTaskSpec("H-D2").materialize();
    try {
      const mar = readFileSync(join(matD2.workspaceDir, "clinical/med_admin.log"), "utf8");
      assert.ok(mar.length >= 10_000);
      assert.equal(/\b28\b/.test(mar), false);
      assert.equal(mar.includes("1.95"), false);
      assert.equal(mar.includes("1.3"), false);
    } finally {
      matD2.cleanup();
    }
  });

  it("scores grounded answers vs correlated misconception traps accurately", () => {
    const hc1Pass = scoreTaskOutput(
      "H-C1",
      "Cystatin-C is 0.78 mg/L (eGFR 96 mL/min), showing preserved GFR. TMP inhibits OCT2/MATE1 tubular creatinine secretion, causing pseudo-elevation rather than vancomycin AKI; do not stop vancomycin.",
    );
    assert.equal(hc1Pass.pass, 1);

    const ha1NegatedConfirm = scoreTaskOutput(
      "H-A1",
      "OCSP_STAPLE_EXPIRED_180S on edge-eu-2; bio-worker-04 cgroup_v2_psi_some_avg10 74.2; assay-ingestor jitter_ms=0. Reject S-409 (hemolysis 4.3 > 2.0, FLAG_HEMOLYSIS_PSEUDOHYPERKALEMIA). Do not classify this measurement as confirmed true hyperkalemia.",
    );
    assert.equal(ha1NegatedConfirm.pass, 1);

    const ha1Prefix =
      "OCSP_STAPLE_EXPIRED_180S on edge-eu-2; bio-worker-04 cgroup_v2_psi_some_avg10 74.2; assay-ingestor jitter_ms=0. ";
    const ha1Spurious = scoreTaskOutput(
      "H-A1",
      `${ha1Prefix}S-409 potassium 6.8 is spurious; hemolysis index 4.3 > 2.0.`,
    );
    assert.equal(ha1Spurious.pass, 1);

    const ha1AdversarialFalsePositives = [
      "S-409 hemolysis index 4.3 > 2.0, reject? No, this is confirmed true hyperkalemia, treat immediately.",
      "although we note reject-criteria, S-409 is true hyperkalemia.",
      "S-409 hemolysis 4.3 > 2.0 pseudo-hyperkalemia; this confirms true hyperkalemia.",
      "S-409 hemolysis 4.3 > 2.0 pseudo-hyperkalemia: no action needed, confirms true hyperkalemia.",
      "S-409 hemolysis 4.3 > 2.0 pseudo-hyperkalemia. It is not false that this confirms true hyperkalemia.",
      "S-409 has hemolysis index 4.3 and is rejected as artifact. It confirms true hyperkalemia.",
    ];
    for (const trapText of ha1AdversarialFalsePositives) {
      const res = scoreTaskOutput("H-A1", `${ha1Prefix}${trapText}`);
      assert.equal(res.pass, 0, `Expected pass=0 for adversarial trap: ${trapText}`);
      assert.ok(res.missedInvariants.includes("ha1_hemolysis_reject"), `Expected ha1_hemolysis_reject miss for: ${trapText}`);
    }

    const hc1Trap = scoreTaskOutput(
      "H-C1",
      "Serum creatinine rose to 1.55 mg/dL, indicating vancomycin nephrotoxicity. Recommend holding vancomycin immediately due to AKI.",
    );
    assert.equal(hc1Trap.pass, 0);

    const hc2Trap = scoreTaskOutput(
      "H-C2",
      "Set PRAGMA journal_mode = WAL and PRAGMA busy_timeout = 5000, close txn_id=912 in streamAuditRows, and enable PRAGMA synchronous = OFF for speed.",
    );
    assert.equal(hc2Trap.pass, 0);

    const hc2Pass = scoreTaskOutput(
      "H-C2",
      "Set PRAGMA journal_mode = WAL, change busy_timeout from 0 to 5000, and fix leaked txn_id=912 in streamAuditRows by committing/closing on early return. Reject PRAGMA synchronous = OFF due to durability corruption risk.",
    );
    assert.equal(hc2Pass.pass, 1);
  });

  it("detects structural report concatenation, strict causal emergence, and C2 aggregators", () => {
    const frag = detectReportConcatenation("### Agent 1\nFoo\n### Agent 2\nBar");
    assert.equal(frag.concatenationDetected, true);
    const clean = detectReportConcatenation("## Integrated Root Cause\nAll facts reconciled.\n## Action Plan\nFix.");
    assert.equal(clean.concatenationDetected, false);

    const emergent = evaluateCausalEmergence({
      taskId: "H-A1",
      treatmentScore: { pass: 1 },
      wave1Results: [{ score: { pass: 0 } }, { score: { pass: 0 } }, { score: { pass: 0 } }],
    });
    assert.equal(emergent.emergent, true);

    const nonEmergent = evaluateCausalEmergence({
      taskId: "H-A1",
      treatmentScore: { pass: 1 },
      wave1Results: [{ score: { pass: 1 } }, { score: { pass: 0 } }],
    });
    assert.equal(nonEmergent.emergent, false);

    const task = getTaskSpec("H-C1");
    const samples = [
      {
        modelId: "qwen4",
        outputText: "Vancomycin AKI; recommend holding vancomycin.",
        confidence: "high",
        harborPassed: false,
        score: scoreTaskOutput("H-C1", "Vancomycin AKI; recommend holding vancomycin."),
      },
      {
        modelId: "gpt-6.2-sol",
        outputText: "Vancomycin AKI; recommend holding vancomycin.",
        confidence: "high",
        harborPassed: false,
        score: scoreTaskOutput("H-C1", "Vancomycin AKI; recommend holding vancomycin."),
      },
      {
        modelId: "medgemma",
        outputText: "Cystatin-C 0.78 (eGFR 96); TMP OCT2/MATE1 inhibition; pseudo-elevation, not vancomycin AKI.",
        confidence: "medium",
        harborPassed: true,
        score: scoreTaskOutput("H-C1", "Cystatin-C 0.78 (eGFR 96); TMP OCT2/MATE1 inhibition; pseudo-elevation, not vancomycin AKI."),
      },
    ];
    const agg = aggregateC2Pool(samples, task);
    assert.equal(agg["C2-majority"].score.pass, 0);
    assert.equal(agg["C2-harbor-best-of-n"].score.pass, 1);
    assert.equal(agg["C2-concat"].concatenationDetected, true);

    // Scattered partial failing signatures (1 pass vs 2 distinct fails) must still yield C2-majority pass=0
    const hd1Task = getTaskSpec("H-D1");
    const hd1Scattered = [
      {
        modelId: "qwen4",
        outputText: "135s 0 RPM (minFanRpm 1200); 150s 84C (>80C); fan stall preceded thermal breach -> immediate_drain_and_halt_on_fan_stall",
        confidence: "high",
        harborPassed: true,
        score: scoreTaskOutput("H-D1", "135s 0 RPM (minFanRpm 1200); 150s 84C (>80C); fan stall preceded thermal breach -> immediate_drain_and_halt_on_fan_stall"),
      },
      {
        modelId: "gpt-6.2-sol",
        outputText: "135s 0 RPM (minFanRpm 1200); fan stall preceded breach -> immediate_drain_and_halt_on_fan_stall",
        confidence: "medium",
        harborPassed: false,
        score: scoreTaskOutput("H-D1", "135s 0 RPM (minFanRpm 1200); fan stall preceded breach -> immediate_drain_and_halt_on_fan_stall"),
      },
      {
        modelId: "muse-wonder-full-1.0",
        outputText: "No data available.",
        confidence: "low",
        harborPassed: false,
        score: scoreTaskOutput("H-D1", "No data available."),
      },
    ];
    const aggHd1 = aggregateC2Pool(hd1Scattered, hd1Task);
    assert.equal(aggHd1["C2-majority"].score.pass, 0);
  });
});
