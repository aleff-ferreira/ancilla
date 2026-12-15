import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatMixedBenchmarkMarkdown } from "@ancilla/daemon";
import { runClusterMixedWorkloadBenchmark } from "../src/orchestrator/mixedBenchmark.js";

describe("F11 Reproducible Cluster Mixed-Workload Benchmark vs 3e02b96 Baseline", () => {
  it("demonstrates throughput/latency gains, sub-25ms placement overhead, held quality/Harbor, 0 spurious 409s, thermal avoidance, and paid-Lead invariance across WL1-WL6", async () => {
    const report = await runClusterMixedWorkloadBenchmark({ seeds: 3 });

    assert.equal(report.suite, "cluster");
    assert.equal(report.seeds, 3);
    assert.equal(report.workloads.length, 6);

    const agg = report.aggregate;
    assert.equal(agg.allGatesPassed, true, `Expected all gates to pass: ${agg.gateFailures.join("; ")}`);
    assert.ok(
      agg.upgradedTotalMakespanMs < agg.baselineTotalMakespanMs,
      `Expected upgraded total makespan (${agg.upgradedTotalMakespanMs}ms) < baseline (${agg.baselineTotalMakespanMs}ms)`,
    );
    assert.ok(
      agg.overallSpeedupRatio > 1.15,
      `Expected meaningful overall speedup > 1.15x, got ${agg.overallSpeedupRatio}x`,
    );
    assert.ok(
      agg.upgradedMeanThroughput > agg.baselineMeanThroughput,
      `Expected upgraded mean throughput (${agg.upgradedMeanThroughput}) > baseline (${agg.baselineMeanThroughput})`,
    );
    assert.ok(
      agg.maxPlacementOverheadMs < 25,
      `Placement decision overhead must stay negligible (<25ms), got ${agg.maxPlacementOverheadMs}ms`,
    );
    assert.equal(agg.upgradedValidRate, 1, "Upgraded valid completion rate must be 100%");
    assert.ok(agg.upgradedValidRate >= agg.baselineValidRate);
    assert.equal(agg.upgradedHarborPassRate, 1, "Upgraded Harbor E_strict pass rate must be 100%");
    assert.ok(agg.upgradedHarborPassRate >= agg.baselineHarborPassRate);
    assert.equal(agg.upgradedSpurious409Total, 0, "Upgraded coordinator must eliminate spurious 409 contention");
    assert.ok(
      agg.baselineSpurious409Total > 0,
      "Baseline 3e02b96 must reproduce unreserved 409 contention in WL2",
    );
    assert.equal(agg.upgradedThermalAvoidanceRate, 1, "Upgraded must avoid >=80C hot GPUs 100%");
    assert.ok(
      agg.upgradedThermalAvoidanceRate > agg.baselineThermalAvoidanceRate,
      `Expected upgraded thermal avoidance (${agg.upgradedThermalAvoidanceRate}) > baseline (${agg.baselineThermalAvoidanceRate})`,
    );
    assert.ok(
      agg.upgradedPaidLeadCallsTotal <= agg.baselinePaidLeadCallsTotal,
      `Paid Lead calls invariance failed (${agg.upgradedPaidLeadCallsTotal} > ${agg.baselinePaidLeadCallsTotal})`,
    );
    assert.ok(
      agg.upgradedPaidLeadTokensTotal <= agg.baselinePaidLeadTokensTotal,
      `Paid Lead tokens invariance failed (${agg.upgradedPaidLeadTokensTotal} > ${agg.baselinePaidLeadTokensTotal})`,
    );

    const wl5 = report.workloads.find((w) => w.workloadId === "WL5_lead_bypass_direct_single")!;
    const wl6 = report.workloads.find((w) => w.workloadId === "WL6_lead_bypass_peer_handoff")!;
    assert.equal(wl5.upgraded.paidLeadCallsMean, 0, "WL5 direct-single must use 0 paid Lead calls");
    assert.equal(wl5.upgraded.paidLeadTokensMean, 0, "WL5 direct-single must use 0 paid Lead tokens");
    assert.equal(wl6.upgraded.paidLeadCallsMean, 0, "WL6 peer-handoff must use 0 paid Lead calls");
    assert.equal(wl6.upgraded.paidLeadTokensMean, 0, "WL6 peer-handoff must use 0 paid Lead tokens");
    assert.equal(wl6.upgraded.harborPassRate, 1, "WL6 Harbor E_strict must pass 100%");

    const wl3 = report.workloads.find((w) => w.workloadId === "WL3_thermal_stale_host_loss")!;
    assert.equal(wl3.upgraded.validRate, 1, "WL3 upgraded must recover from R15A22E08 host loss to 100% completion");
    assert.ok(
      wl3.upgraded.validRate > wl3.baseline.validRate,
      `WL3 upgraded validRate (${wl3.upgraded.validRate}) must exceed statically pinned baseline (${wl3.baseline.validRate}) under R15A22E08 loss`,
    );
    assert.ok(
      wl3.upgraded.latency.meanMs < wl3.baseline.latency.meanMs,
      `WL3 upgraded (${wl3.upgraded.latency.meanMs}ms) must beat baseline (${wl3.baseline.latency.meanMs}ms)`,
    );
    assert.ok(
      (wl3.upgraded.hostFailoverTotal ?? 0) >= 3,
      `WL3 upgraded must record R15A22E08 host-loss failover across all 3 seeds, got ${wl3.upgraded.hostFailoverTotal}`,
    );
    assert.ok(
      wl3.upgraded.circuitOpenHosts?.includes("r15a22e08"),
      `WL3 upgraded must trip HostCircuitBreakerRegistry for r15a22e08, got ${JSON.stringify(wl3.upgraded.circuitOpenHosts)}`,
    );

    const wl4 = report.workloads.find((w) => w.workloadId === "WL4_intra_wave_dag_and_atms")!;
    assert.ok(
      wl4.upgraded.latency.meanMs < wl4.baseline.latency.meanMs,
      `WL4 intra-wave DAG + inline retry (${wl4.upgraded.latency.meanMs}ms) must beat wave barrier (${wl4.baseline.latency.meanMs}ms)`,
    );

    const md = formatMixedBenchmarkMarkdown(report);
    assert.ok(md.includes("WL1 Mixed Modes + Harbor E_strict"));
    assert.ok(md.includes("PASS"));
  });

  it("produces deterministic latency and metric totals across repeated runs with identical seed count", async () => {
    const r1 = await runClusterMixedWorkloadBenchmark({ seeds: 2 });
    const r2 = await runClusterMixedWorkloadBenchmark({ seeds: 2 });
    assert.equal(r1.aggregate.baselineTotalMakespanMs, r2.aggregate.baselineTotalMakespanMs);
    assert.equal(r1.aggregate.upgradedTotalMakespanMs, r2.aggregate.upgradedTotalMakespanMs);
    assert.equal(r1.aggregate.upgradedPaidLeadCallsTotal, r2.aggregate.upgradedPaidLeadCallsTotal);
    assert.equal(r1.aggregate.upgradedPaidLeadTokensTotal, r2.aggregate.upgradedPaidLeadTokensTotal);
  });
});
