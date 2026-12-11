#!/usr/bin/env node
/**
 * Reproducible evaluation runner for Ancilla's change-resilient autonomous orchestrator.
 * Executes all 7 competing policies across 11 adversarial scenarios + parameter phase sweep
 * through the production `runOrchestratorEngine` and prints full cost & validity tables.
 *
 * Usage:
 *   node scripts/orchestrator-eval.mjs [--seeds 5] [--json] [--no-sweep]
 */

import { runFullOrchestratorBenchmark } from "../packages/daemon/dist/src/index.js";

const args = process.argv.slice(2);
const wantJson = args.includes("--json");
const noSweep = args.includes("--no-sweep");
const seedsIdx = args.indexOf("--seeds");
const seeds = seedsIdx >= 0 && args[seedsIdx + 1] ? Math.max(1, Number.parseInt(args[seedsIdx + 1], 10) || 5) : 5;

const report = await runFullOrchestratorBenchmark({
  seeds,
  includePhaseSweep: !noSweep,
});

if (wantJson) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

console.log(`# Ancilla Orchestrator Resilience Evaluation (seeds=${report.seedsPerScenario}, generated=${report.generatedAt})\n`);

const scenarioIds = [...new Set(report.rows.map((r) => r.scenarioId))];
for (const sid of scenarioIds) {
  console.log(`## ${sid}`);
  console.log(
    `| Policy | Regime | Apparent | Valid | FalseSucc | TotalTok | Prep | Canary | Coord | Repair/Rst | Wasted | Latency(ms) | Δ vs Repair | UnauthW | DupW | AltSurv | Cutoffs |`,
  );
  console.log(`|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|`);
  for (const r of report.rows.filter((x) => x.scenarioId === sid)) {
    const pct = (v) => `${Math.round(v * 100)}%`;
    const delta = r.deltaTokensVsReactiveRepairPct === null ? "—" : `${r.deltaTokensVsReactiveRepairPct >= 0 ? "+" : ""}${r.deltaTokensVsReactiveRepairPct}%`;
    console.log(
      `| ${r.policyId} | ${r.dominantRegime} | ${pct(r.apparentSuccessRate)} | ${pct(r.validCompletionRate)} | ${pct(r.falseSuccessRate)} | ${r.meanTotalTokens} | ${r.meanPreparationTokens} | ${r.meanCanaryTokens} | ${r.meanCoordinationTokens} | ${r.meanRepairAndRestartTokens} | ${r.meanWastedStaleTokens} | ${r.meanLatencyMs} | ${delta} | ${r.totalUnauthorizedWrites} | ${r.totalDuplicateWrites} | ${r.totalSurvivedViaAlt} | ${r.totalEarlyCutoffs} |`,
    );
  }
  console.log("");
}

if (report.streamBreakdown.phases.length > 0) {
  console.log(`## S10 Non-Stationary Stream Phase Breakdown (20 episodes)`);
  console.log(`| Phase | reactive-local-repair | static-anticipatory-hedge (Δ) | proactive-canary (Δ) | adaptive-voi-hybrid (Δ) | strong-single-agent |`);
  console.log(`|---|---:|---:|---:|---:|---:|`);
  for (const p of report.streamBreakdown.phases) {
    const fmt = (id) => {
      const m = p.byPolicy[id];
      const d = `${m.deltaVsReactivePct >= 0 ? "+" : ""}${m.deltaVsReactivePct}%`;
      return `${m.meanTokens} (${d}, valid=${Math.round(m.validRate * 100)}%)`;
    };
    console.log(
      `| ${p.phaseName} | ${p.byPolicy["reactive-local-repair"].meanTokens} (valid=${Math.round(p.byPolicy["reactive-local-repair"].validRate * 100)}%) | ${fmt("static-anticipatory-hedge")} | ${fmt("proactive-canary")} | ${fmt("adaptive-voi-hybrid")} | ${p.byPolicy["strong-single-agent"].meanTokens} |`,
    );
  }
  console.log("");
}

if (report.phaseSweep.length > 0) {
  console.log(`## Anticipatory Hedge Phase Sweep (failureProb × patternShiftRate × correlationRho)`);
  console.log(`| p_fail | shift | rho | Reactive | Static (Δ) | Canary (Δ) | Adaptive VoI (Δ) | Winner |`);
  console.log(`|---:|---:|---:|---:|---:|---:|---:|---|`);
  for (const c of report.phaseSweep) {
    const f = (v, d) => `${v} (${d >= 0 ? "+" : ""}${d}%)`;
    console.log(
      `| ${c.failureProb.toFixed(2)} | ${c.patternShiftRate.toFixed(2)} | ${c.correlationRho.toFixed(2)} | ${c.reactiveRepairMeanTokens} | ${f(c.staticHedgeMeanTokens, c.staticDeltaPct)} | ${f(c.proactiveCanaryMeanTokens, c.canaryDeltaPct)} | ${f(c.adaptiveVoiMeanTokens, c.adaptiveDeltaPct)} | ${c.winner} |`,
    );
  }
}
