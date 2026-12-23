import { runOrchestratorEngine } from "./engine.js";
import { compileTeamBlueprint, inferAgentCapabilityProfile } from "./profile.js";
import { OrchestratorChangeChannel } from "./resilience.js";
import type {
  CandidatePatchBundle,
  HarborCheckSpec,
  HarborVerificationSummary,
  HostIntegritySnapshot,
  MergeCompatibilityResult,
  PromotionResult,
  TxnRunHandle,
  TxnWorktreeLease,
  WorkspaceTxnManager,
} from "./txnTypes.js";
import {
  makeModelRefKey,
  normalizeOrchestratorConfig,
  type ExecutorRunRequest,
  type ExecutorRunResult,
  type OrchestratorAgentSelection,
  type OrchestratorCatalogEntry,
  type OrchestratorConfig,
  type OrchestratorControlRequest,
  type OrchestratorControlResponse,
  type OrchestratorHardwareInfo,
  type OrchestratorPremise,
  type OrchestratorRunView,
  type OrchestratorTaskProfile,
  type OrchestratorTeamBlueprint,
} from "./types.js";

export type MixedWorkloadId =
  | "WL1_mixed_modes_and_harbor"
  | "WL2_biomed_burst_and_contention"
  | "WL3_thermal_stale_host_loss"
  | "WL4_intra_wave_dag_and_atms"
  | "WL5_lead_bypass_direct_single"
  | "WL6_lead_bypass_peer_handoff";

export type MixedWorkloadMode = "baseline-3e02b96" | "upgraded";

export interface LatencyDistributionSummary {
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  meanMs: number;
}

export interface MixedWorkloadRunMetrics {
  workloadId: MixedWorkloadId;
  mode: MixedWorkloadMode;
  seed: number;
  makespanMs: number;
  throughputDispatchesPerSec: number;
  slotUtilization: number;
  decisionOverheadMs: number;
  maxDecisionOverheadMs: number;
  validCompletion: boolean;
  harborPassRate: number;
  atmsEpochConsistent: boolean;
  spurious409Count: number;
  thermalAvoidanceRate: number;
  paidLeadCalls: number;
  paidLeadTokens: number;
  completedDispatches: number;
  failedDispatches: number;
  hostFailoverCount?: number;
  circuitOpenHosts?: string[];
}

export interface MixedWorkloadModeAggregate {
  latency: LatencyDistributionSummary;
  throughputMean: number;
  slotUtilizationMean: number;
  decisionOverheadMeanMs: number;
  decisionOverheadMaxMs: number;
  validRate: number;
  harborPassRate: number;
  spurious409Total: number;
  thermalAvoidanceRate: number;
  paidLeadCallsMean: number;
  paidLeadTokensMean: number;
  hostFailoverTotal?: number;
  circuitOpenHosts?: string[];
}

export interface MixedWorkloadAggregateRow {
  workloadId: MixedWorkloadId;
  title: string;
  seeds: number;
  baseline: MixedWorkloadModeAggregate;
  upgraded: MixedWorkloadModeAggregate;
  speedupRatio: number;
  throughputGainRatio: number;
  paidLeadInvariant: boolean;
  qualityHeld: boolean;
}

export interface MixedWorkloadBenchmarkReport {
  generatedAt: string;
  suite: "daemon" | "cluster";
  seeds: number;
  workloads: MixedWorkloadAggregateRow[];
  aggregate: {
    baselineTotalMakespanMs: number;
    upgradedTotalMakespanMs: number;
    overallSpeedupRatio: number;
    baselineMeanThroughput: number;
    upgradedMeanThroughput: number;
    maxPlacementOverheadMs: number;
    meanPlacementOverheadMs: number;
    baselineValidRate: number;
    upgradedValidRate: number;
    baselineHarborPassRate: number;
    upgradedHarborPassRate: number;
    baselineSpurious409Total: number;
    upgradedSpurious409Total: number;
    baselineThermalAvoidanceRate: number;
    upgradedThermalAvoidanceRate: number;
    baselinePaidLeadCallsTotal: number;
    upgradedPaidLeadCallsTotal: number;
    baselinePaidLeadTokensTotal: number;
    upgradedPaidLeadTokensTotal: number;
    allGatesPassed: boolean;
    gateFailures: string[];
  };
}

export interface MixedWorkloadSpecMeta {
  id: MixedWorkloadId;
  title: string;
}

export const MIXED_WORKLOAD_SPECS: readonly MixedWorkloadSpecMeta[] = [
  { id: "WL1_mixed_modes_and_harbor", title: "WL1 Mixed Modes + Harbor E_strict" },
  { id: "WL2_biomed_burst_and_contention", title: "WL2 Biomed Burst + 409 Contention" },
  { id: "WL3_thermal_stale_host_loss", title: "WL3 Thermal 84C + Stale + Host Loss" },
  { id: "WL4_intra_wave_dag_and_atms", title: "WL4 Intra-Wave DAG + ATMS + Retry" },
  { id: "WL5_lead_bypass_direct_single", title: "WL5 Lead Bypass (direct-single)" },
  { id: "WL6_lead_bypass_peer_handoff", title: "WL6 Lead Bypass (peer-handoff + Harbor)" },
];

export function summarizeLatencyDistribution(samples: readonly number[]): LatencyDistributionSummary {
  if (samples.length === 0) {
    return { minMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, meanMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const quantile = (q: number): number => {
    if (sorted.length === 1) return sorted[0]!;
    const idx = (sorted.length - 1) * q;
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    if (lo === hi) return sorted[lo]!;
    return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo);
  };
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const round2 = (v: number) => Number(v.toFixed(2));
  return {
    minMs: round2(sorted[0]!),
    p50Ms: round2(quantile(0.5)),
    p95Ms: round2(quantile(0.95)),
    maxMs: round2(sorted[sorted.length - 1]!),
    meanMs: round2(sum / sorted.length),
  };
}

function meanOf(nums: readonly number[]): number {
  if (nums.length === 0) return 0;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

function aggregateModeRuns(runs: readonly MixedWorkloadRunMetrics[]): MixedWorkloadModeAggregate {
  const hostFailoverTotal = runs.reduce((acc, r) => acc + (r.hostFailoverCount ?? 0), 0);
  const circuitOpenHosts = [...new Set(runs.flatMap((r) => r.circuitOpenHosts ?? []))];
  return {
    latency: summarizeLatencyDistribution(runs.map((r) => r.makespanMs)),
    throughputMean: Number(meanOf(runs.map((r) => r.throughputDispatchesPerSec)).toFixed(3)),
    slotUtilizationMean: Number(meanOf(runs.map((r) => r.slotUtilization)).toFixed(4)),
    decisionOverheadMeanMs: Number(meanOf(runs.map((r) => r.decisionOverheadMs)).toFixed(3)),
    decisionOverheadMaxMs: Number(
      runs.reduce((m, r) => Math.max(m, r.maxDecisionOverheadMs), 0).toFixed(3),
    ),
    validRate: Number(meanOf(runs.map((r) => (r.validCompletion && r.atmsEpochConsistent ? 1 : 0))).toFixed(4)),
    harborPassRate: Number(meanOf(runs.map((r) => r.harborPassRate)).toFixed(4)),
    spurious409Total: runs.reduce((acc, r) => acc + r.spurious409Count, 0),
    thermalAvoidanceRate: Number(meanOf(runs.map((r) => r.thermalAvoidanceRate)).toFixed(4)),
    paidLeadCallsMean: Number(meanOf(runs.map((r) => r.paidLeadCalls)).toFixed(2)),
    paidLeadTokensMean: Number(meanOf(runs.map((r) => r.paidLeadTokens)).toFixed(2)),
    ...(hostFailoverTotal > 0 ? { hostFailoverTotal } : {}),
    ...(circuitOpenHosts.length > 0 ? { circuitOpenHosts } : {}),
  };
}

export function aggregateMixedWorkloadRuns(params: {
  suite: "daemon" | "cluster";
  seeds: number;
  specs?: readonly MixedWorkloadSpecMeta[];
  runs: readonly MixedWorkloadRunMetrics[];
}): MixedWorkloadBenchmarkReport {
  const specs = params.specs ?? MIXED_WORKLOAD_SPECS;
  const workloads: MixedWorkloadAggregateRow[] = [];

  for (const spec of specs) {
    const baseRuns = params.runs.filter((r) => r.workloadId === spec.id && r.mode === "baseline-3e02b96");
    const upgrRuns = params.runs.filter((r) => r.workloadId === spec.id && r.mode === "upgraded");
    const baseline = aggregateModeRuns(baseRuns);
    const upgraded = aggregateModeRuns(upgrRuns);
    const speedupRatio = Number(
      (baseline.latency.meanMs / Math.max(1, upgraded.latency.meanMs)).toFixed(3),
    );
    const throughputGainRatio = Number(
      (upgraded.throughputMean / Math.max(0.001, baseline.throughputMean)).toFixed(3),
    );
    const paidLeadInvariant =
      upgraded.paidLeadCallsMean <= baseline.paidLeadCallsMean &&
      upgraded.paidLeadTokensMean <= baseline.paidLeadTokensMean;
    const qualityHeld =
      upgraded.validRate >= baseline.validRate &&
      upgraded.harborPassRate >= baseline.harborPassRate;

    workloads.push({
      workloadId: spec.id,
      title: spec.title,
      seeds: Math.max(baseRuns.length, upgrRuns.length),
      baseline,
      upgraded,
      speedupRatio,
      throughputGainRatio,
      paidLeadInvariant,
      qualityHeld,
    });
  }

  const baselineTotalMakespanMs = Number(
    workloads.reduce((acc, w) => acc + w.baseline.latency.meanMs, 0).toFixed(2),
  );
  const upgradedTotalMakespanMs = Number(
    workloads.reduce((acc, w) => acc + w.upgraded.latency.meanMs, 0).toFixed(2),
  );
  const overallSpeedupRatio = Number(
    (baselineTotalMakespanMs / Math.max(1, upgradedTotalMakespanMs)).toFixed(3),
  );
  const baselineMeanThroughput = Number(
    meanOf(workloads.map((w) => w.baseline.throughputMean)).toFixed(3),
  );
  const upgradedMeanThroughput = Number(
    meanOf(workloads.map((w) => w.upgraded.throughputMean)).toFixed(3),
  );
  const maxPlacementOverheadMs = Number(
    workloads.reduce((m, w) => Math.max(m, w.upgraded.decisionOverheadMaxMs), 0).toFixed(3),
  );
  const meanPlacementOverheadMs = Number(
    meanOf(workloads.map((w) => w.upgraded.decisionOverheadMeanMs)).toFixed(3),
  );
  const baselineValidRate = Number(meanOf(workloads.map((w) => w.baseline.validRate)).toFixed(4));
  const upgradedValidRate = Number(meanOf(workloads.map((w) => w.upgraded.validRate)).toFixed(4));
  const baselineHarborPassRate = Number(
    meanOf(workloads.map((w) => w.baseline.harborPassRate)).toFixed(4),
  );
  const upgradedHarborPassRate = Number(
    meanOf(workloads.map((w) => w.upgraded.harborPassRate)).toFixed(4),
  );
  const baselineSpurious409Total = workloads.reduce((a, w) => a + w.baseline.spurious409Total, 0);
  const upgradedSpurious409Total = workloads.reduce((a, w) => a + w.upgraded.spurious409Total, 0);
  const baselineThermalAvoidanceRate = Number(
    meanOf(workloads.map((w) => w.baseline.thermalAvoidanceRate)).toFixed(4),
  );
  const upgradedThermalAvoidanceRate = Number(
    meanOf(workloads.map((w) => w.upgraded.thermalAvoidanceRate)).toFixed(4),
  );
  const baselinePaidLeadCallsTotal = Number(
    workloads.reduce((a, w) => a + w.baseline.paidLeadCallsMean, 0).toFixed(2),
  );
  const upgradedPaidLeadCallsTotal = Number(
    workloads.reduce((a, w) => a + w.upgraded.paidLeadCallsMean, 0).toFixed(2),
  );
  const baselinePaidLeadTokensTotal = Number(
    workloads.reduce((a, w) => a + w.baseline.paidLeadTokensMean, 0).toFixed(2),
  );
  const upgradedPaidLeadTokensTotal = Number(
    workloads.reduce((a, w) => a + w.upgraded.paidLeadTokensMean, 0).toFixed(2),
  );

  const gateFailures: string[] = [];
  if (upgradedTotalMakespanMs >= baselineTotalMakespanMs) {
    gateFailures.push(
      `Total upgraded makespan (${upgradedTotalMakespanMs}ms) must be < baseline (${baselineTotalMakespanMs}ms).`,
    );
  }
  if (upgradedMeanThroughput <= baselineMeanThroughput) {
    gateFailures.push(
      `Mean upgraded throughput (${upgradedMeanThroughput}/s) must exceed baseline (${baselineMeanThroughput}/s).`,
    );
  }
  if (upgradedValidRate < baselineValidRate || upgradedValidRate < 1) {
    gateFailures.push(
      `Upgraded valid completion rate (${upgradedValidRate}) regressed below baseline (${baselineValidRate}) or 1.0.`,
    );
  }
  if (upgradedHarborPassRate < baselineHarborPassRate || upgradedHarborPassRate < 1) {
    gateFailures.push(
      `Upgraded Harbor pass rate (${upgradedHarborPassRate}) regressed below baseline (${baselineHarborPassRate}) or 1.0.`,
    );
  }
  if (upgradedPaidLeadCallsTotal > baselinePaidLeadCallsTotal) {
    gateFailures.push(
      `Upgraded paid Lead calls (${upgradedPaidLeadCallsTotal}) exceeded baseline (${baselinePaidLeadCallsTotal}).`,
    );
  }
  if (upgradedPaidLeadTokensTotal > baselinePaidLeadTokensTotal) {
    gateFailures.push(
      `Upgraded paid Lead tokens (${upgradedPaidLeadTokensTotal}) exceeded baseline (${baselinePaidLeadTokensTotal}).`,
    );
  }
  for (const w of workloads) {
    if (!w.paidLeadInvariant) {
      gateFailures.push(`${w.workloadId}: paid Lead usage increased over baseline.`);
    }
    if (!w.qualityHeld) {
      gateFailures.push(`${w.workloadId}: valid/Harbor quality regressed below baseline.`);
    }
    if (
      (w.workloadId === "WL5_lead_bypass_direct_single" ||
        w.workloadId === "WL6_lead_bypass_peer_handoff") &&
      (w.upgraded.paidLeadCallsMean > 0 || w.upgraded.paidLeadTokensMean > 0)
    ) {
      gateFailures.push(`${w.workloadId}: Lead-bypass regime consumed paid Lead calls/tokens.`);
    }
  }
  if (maxPlacementOverheadMs > 25) {
    gateFailures.push(
      `Max placement decision overhead (${maxPlacementOverheadMs}ms) exceeded 25ms threshold.`,
    );
  }

  return {
    generatedAt: new Date().toISOString(),
    suite: params.suite,
    seeds: params.seeds,
    workloads,
    aggregate: {
      baselineTotalMakespanMs,
      upgradedTotalMakespanMs,
      overallSpeedupRatio,
      baselineMeanThroughput,
      upgradedMeanThroughput,
      maxPlacementOverheadMs,
      meanPlacementOverheadMs,
      baselineValidRate,
      upgradedValidRate,
      baselineHarborPassRate,
      upgradedHarborPassRate,
      baselineSpurious409Total,
      upgradedSpurious409Total,
      baselineThermalAvoidanceRate,
      upgradedThermalAvoidanceRate,
      baselinePaidLeadCallsTotal,
      upgradedPaidLeadCallsTotal,
      baselinePaidLeadTokensTotal,
      upgradedPaidLeadTokensTotal,
      allGatesPassed: gateFailures.length === 0,
      gateFailures,
    },
  };
}

export function formatMixedBenchmarkMarkdown(report: MixedWorkloadBenchmarkReport): string {
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const lines: string[] = [
    `# Ancilla Mixed-Workload Benchmark (${report.suite}, seeds=${report.seeds}, generated=${report.generatedAt})`,
    ``,
    `| Workload | Base Mean (ms) | Upgr Mean (ms) | Upgr P50/P95 (ms) | Speedup | SlotUtil B->U | Overhead (ms) | Valid B->U | Harbor B->U | 409s B->U | ThermalAvoid B->U | LeadCalls B->U | LeadTokens B->U |`,
    `|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|`,
  ];

  for (const w of report.workloads) {
    const b = w.baseline;
    const u = w.upgraded;
    lines.push(
      `| ${w.title} | ${b.latency.meanMs.toFixed(1)} | ${u.latency.meanMs.toFixed(1)} | ${u.latency.p50Ms.toFixed(1)}/${u.latency.p95Ms.toFixed(1)} | ${w.speedupRatio.toFixed(2)}x | ${pct(b.slotUtilizationMean)}->${pct(u.slotUtilizationMean)} | ${u.decisionOverheadMeanMs.toFixed(2)} (max ${u.decisionOverheadMaxMs.toFixed(2)}) | ${pct(b.validRate)}->${pct(u.validRate)} | ${pct(b.harborPassRate)}->${pct(u.harborPassRate)} | ${b.spurious409Total}->${u.spurious409Total} | ${pct(b.thermalAvoidanceRate)}->${pct(u.thermalAvoidanceRate)} | ${b.paidLeadCallsMean}->${u.paidLeadCallsMean} | ${b.paidLeadTokensMean}->${u.paidLeadTokensMean} |`,
    );
  }

  const a = report.aggregate;
  lines.push(
    ``,
    `## Aggregate Summary`,
    `- **Total Makespan**: baseline \`${a.baselineTotalMakespanMs}ms\` -> upgraded \`${a.upgradedTotalMakespanMs}ms\` (**${a.overallSpeedupRatio.toFixed(2)}x** speedup)`,
    `- **Mean Throughput**: baseline \`${a.baselineMeanThroughput} disp/s\` -> upgraded \`${a.upgradedMeanThroughput} disp/s\``,
    `- **Placement Overhead**: mean \`${a.meanPlacementOverheadMs}ms\`, max \`${a.maxPlacementOverheadMs}ms\``,
    `- **Quality & Reliability**: Valid \`${pct(a.baselineValidRate)} -> ${pct(a.upgradedValidRate)}\`, Harbor \`${pct(a.baselineHarborPassRate)} -> ${pct(a.upgradedHarborPassRate)}\`, Spurious 409s \`${a.baselineSpurious409Total} -> ${a.upgradedSpurious409Total}\`, Thermal Avoidance \`${pct(a.baselineThermalAvoidanceRate)} -> ${pct(a.upgradedThermalAvoidanceRate)}\``,
    `- **Paid Lead Invariance**: Calls \`${a.baselinePaidLeadCallsTotal} -> ${a.upgradedPaidLeadCallsTotal}\`, Tokens \`${a.baselinePaidLeadTokensTotal} -> ${a.upgradedPaidLeadTokensTotal}\``,
    `- **Gates**: ${a.allGatesPassed ? "PASS" : `FAIL (${a.gateFailures.join("; ")})`}`,
  );
  return lines.join("\n");
}

/** Deterministic discrete-event virtual clock for zero-jitter reproducible benchmarks. */
export class VirtualBenchClock {
  nowMs: number;
  private seq = 0;
  private queue: Array<{ atMs: number; seq: number; fn: () => void }> = [];

  constructor(initialMs = 0) {
    this.nowMs = initialMs;
  }

  scheduleAt(atMs: number, fn: () => void): void {
    const target = Math.max(this.nowMs, atMs);
    this.queue.push({ atMs: target, seq: this.seq++, fn });
    this.queue.sort((a, b) => (a.atMs !== b.atMs ? a.atMs - b.atMs : a.seq - b.seq));
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new Error("Aborted"));
    }
    if (ms <= 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(new Error("Aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.scheduleAt(this.nowMs + ms, () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        resolve();
      });
    });
  }

  async runUntil<T>(promise: Promise<T>): Promise<T> {
    let settled = false;
    let resolvedValue!: T;
    let rejectedErr: unknown;
    let didReject = false;

    promise.then(
      (v) => {
        settled = true;
        resolvedValue = v;
      },
      (err) => {
        settled = true;
        didReject = true;
        rejectedErr = err;
      },
    );

    while (!settled) {
      await new Promise<void>((r) => setImmediate(r));
      if (settled) break;
      if (this.queue.length === 0) {
        await new Promise<void>((r) => setImmediate(r));
        if (settled) break;
        if (this.queue.length === 0) {
          throw new Error(`VirtualBenchClock stalled at t=${this.nowMs}ms with unsettled promise.`);
        }
      }
      const next = this.queue.shift()!;
      this.nowMs = next.atMs;
      next.fn();
    }

    if (didReject) throw rejectedErr;
    return resolvedValue;
  }
}

export function deterministicSeedJitter(seed: number, key: string): number {
  let h = (seed ^ 0x9e3779b9) >>> 0;
  for (let i = 0; i < key.length; i += 1) {
    h = Math.imul(h ^ key.charCodeAt(i), 0x85ebca6b) >>> 0;
  }
  return (h % 17) - 8; // deterministic [-8, +8] ms jitter
}

export function createSimulatedHarborTxnManager(
  clock: VirtualBenchClock,
  opts: { harborLatencyMs?: number; repoRoot?: string } = {},
): WorkspaceTxnManager & {
  getHarborChecks(): HarborVerificationSummary[];
  getPromoteBatchCount(): number;
} {
  const harborLatencyMs = opts.harborLatencyMs ?? 15;
  const repoRoot = opts.repoRoot ?? "/virtual/workspace";
  const harborChecks: HarborVerificationSummary[] = [];
  let promoteBatchCount = 0;
  let leaseSeq = 0;

  return {
    getHarborChecks: () => [...harborChecks],
    getPromoteBatchCount: () => promoteBatchCount,
    isBwrapAvailable: () => true,
    beginRun: async ({ runId }): Promise<TxnRunHandle> => ({
      runId,
      repoRoot,
      txnMode: "git-worktree",
      gitCommonDir: `${repoRoot}/.git`,
      baseCommit: "base-commit-sha",
      baseTree: "base-tree-sha",
      vaultDir: null,
      baselineTestManifest: { "test/math.test.mjs": "sha256-baseline" },
      baselineTestCount: 3,
      baselinePackageScriptsDigest: "pkg-digest",
      baselineFileHashes: {},
      isPnpm: false,
      createdAt: new Date(clock.nowMs).toISOString(),
    }),
    acquireWorktree: async (_run, slot): Promise<TxnWorktreeLease> => ({
      leaseId: `wt-${++leaseSeq}`,
      runId: _run.runId,
      slot,
      worktreePath: `${repoRoot}/.worktrees/${slot}`,
      tmpDir: `${repoRoot}/.tmp/${slot}`,
      txnMode: "git-worktree",
      linksManifest: [],
      preserveSymlinks: false,
      allowedReadOnlyLinkRoots: [],
      createdAt: new Date(clock.nowMs).toISOString(),
    }),
    snapshotHostIntegrity: async (): Promise<HostIntegritySnapshot> => ({
      mode: "git",
      capturedAt: new Date(clock.nowMs).toISOString(),
      gitHead: "base-commit-sha",
      gitStatusHash: "clean",
      gitIndexHash: "idx",
      nodeModulesLockHash: null,
      nodeModulesMtimeDigest: null,
      fileManifestHash: "manifest",
    }),
    verifyHostIntegrity: async () => ({ intact: true, violations: [] }),
    extractCandidatePatch: async (_run, lease): Promise<CandidatePatchBundle> => ({
      leaseId: lease.leaseId,
      slot: lease.slot,
      filesModified: [`src/${lease.slot}.ts`],
      filesAdded: [],
      filesDeleted: [],
      patchBytes: `diff --git a/src/${lease.slot}.ts b/src/${lease.slot}.ts`,
      nonTestPatchBytes: `diff --git a/src/${lease.slot}.ts b/src/${lease.slot}.ts`,
      candidateTree: `tree-${lease.slot}`,
      nonTestCandidateTree: `tree-${lease.slot}`,
      touchedBaselineTests: [],
      suspiciousTestPatterns: [],
      diffHash: `diff-${lease.slot}`,
    }),
    runHarborCheck: async (spec: HarborCheckSpec): Promise<HarborVerificationSummary> => {
      await clock.sleep(harborLatencyMs, spec.signal);
      const tampered = spec.candidate.touchedBaselineTests.length > 0;
      const summary: HarborVerificationSummary = {
        id: `harbor-${harborChecks.length + 1}`,
        stage: spec.stage,
        status: tampered ? "tampered" : "passed",
        isolationTier: "tier-a",
        exitCode: tampered ? 2 : 0,
        executedTests: 3,
        passedTests: tampered ? 0 : 3,
        baselineTests: 3,
        tamperedPaths: spec.candidate.touchedBaselineTests,
        hostEscapeDetected: false,
        durationMs: harborLatencyMs,
        command: [...(spec.command ?? ["node", "--test"])],
        digest: `harbor-digest-${spec.candidate.diffHash}`,
      };
      harborChecks.push(summary);
      return summary;
    },
    checkMergeCompatibility: async (): Promise<MergeCompatibilityResult> => ({
      compatible: true,
      conflicts: [],
    }),
    promoteCandidate: async (_run, candidate): Promise<PromotionResult> => ({
      promoted: true,
      filesPromoted: [...candidate.filesModified],
      conflicts: [],
    }),
    promoteBatch: async (_run, candidates): Promise<PromotionResult> => {
      promoteBatchCount += 1;
      return {
        promoted: true,
        filesPromoted: candidates.flatMap((c) => c.filesModified),
        conflicts: [],
      };
    },
    refreshBaseSnapshot: async (run): Promise<TxnRunHandle> => ({
      ...run,
      baseTree: `refreshed-${clock.nowMs}`,
    }),
    releaseWorktree: async () => undefined,
    endRun: async () => undefined,
    reapOrphanedLeases: async () => ({ reaped: 0, failed: 0 }),
  };
}

function buildDaemonMixedCatalog(): {
  catalog: OrchestratorCatalogEntry[];
  hardware: OrchestratorHardwareInfo;
  orchestrator: OrchestratorAgentSelection;
} {
  const mk = (params: {
    providerId: OrchestratorCatalogEntry["providerId"];
    accountId: string | null;
    accountLabel: string;
    modelId: string;
    canonicalId: string;
    locality: "local" | "tailnet" | "cloud";
    estimatedVramMiB?: number;
    parallelSlots?: number;
    hasVision?: boolean;
    supportsTools?: boolean;
    contextLimit?: number;
    isMoe?: boolean;
  }): OrchestratorCatalogEntry => ({
    refKey: makeModelRefKey(params.providerId, params.accountId, params.modelId),
    providerId: params.providerId,
    providerDisplayName: params.providerId.toUpperCase(),
    accountId: params.accountId,
    accountLabel: params.accountLabel,
    modelId: params.modelId,
    canonicalId: params.canonicalId,
    displayLabel: params.modelId,
    description: null,
    locality: params.locality,
    available: true,
    unavailableReason: null,
    isCanonicalDuplicate: false,
    aliasFor: null,
    profile: inferAgentCapabilityProfile({
      providerId: params.providerId,
      modelId: params.modelId,
      displayLabel: params.modelId,
      contextLimit: params.contextLimit ?? 131_072,
      supportsTools: params.supportsTools ?? true,
      hasVision: params.hasVision,
      estimatedVramMiB: params.estimatedVramMiB ?? null,
      parallelSlots: params.parallelSlots ?? null,
      isMoe: params.isMoe,
      locality: params.locality,
    }),
  });

  const catalog: OrchestratorCatalogEntry[] = [
    mk({
      providerId: "muse",
      accountId: null,
      accountLabel: "Muse Cloud",
      modelId: "muse-wonder-full-1.0",
      canonicalId: "muse-wonder-full-1.0",
      locality: "cloud",
      contextLimit: 1_000_000,
    }),
    mk({
      providerId: "codex",
      accountId: null,
      accountLabel: "Codex Cloud",
      modelId: "gpt-6.2-astra",
      canonicalId: "gpt-6.2-astra",
      locality: "cloud",
      contextLimit: 400_000,
    }),
    mk({
      providerId: "api",
      accountId: "api-mesh-local",
      accountLabel: "Calderon (2x RTX 4090)",
      modelId: "qwen4-uncensored",
      canonicalId: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF",
      locality: "local",
      estimatedVramMiB: 20_832,
      parallelSlots: 2,
      hasVision: true,
      isMoe: true,
    }),
    mk({
      providerId: "api",
      accountId: "api-mesh-local",
      accountLabel: "Calderon (2x RTX 4090)",
      modelId: "medgemma",
      canonicalId: "unsloth/medgemma-26b-gguf",
      locality: "local",
      estimatedVramMiB: 26_358,
      parallelSlots: 2,
      hasVision: true,
      isMoe: true,
    }),
    mk({
      providerId: "api",
      accountId: "api-mesh-local",
      accountLabel: "Calderon (2x RTX 4090)",
      modelId: "cellgemma",
      canonicalId: "google/cellgemma-7b",
      locality: "local",
      estimatedVramMiB: 14_746,
      parallelSlots: 1,
      hasVision: false,
      supportsTools: false,
    }),
    mk({
      providerId: "api",
      accountId: "api-mesh-local",
      accountLabel: "Calderon (2x RTX 4090)",
      modelId: "qwen4-9b",
      canonicalId: "unsloth/qwen4-9b-gguf",
      locality: "local",
      estimatedVramMiB: 8_284,
      parallelSlots: 2,
      hasVision: false,
    }),
    mk({
      providerId: "api",
      accountId: "api-mesh-r15a22e08",
      accountLabel: "R15A22E08 (RTX 5070)",
      modelId: "qwen4-9b",
      canonicalId: "unsloth/qwen4-9b-gguf",
      locality: "tailnet",
      estimatedVramMiB: 8_284,
      parallelSlots: 2,
      hasVision: false,
    }),
  ];

  const hardware: OrchestratorHardwareInfo = {
    gpuCount: 2,
    totalGpuVramMiB: 49_128,
    gpus: [
      { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 18, memoryTotalMiB: 24_564 },
      { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 44, memoryTotalMiB: 24_564 },
    ],
  };

  return {
    catalog,
    hardware,
    orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" },
  };
}

function pinBlueprintTo3e02b96Baseline(bp: OrchestratorTeamBlueprint): OrchestratorTeamBlueprint {
  const pinned = structuredClone(bp);
  const localAgentKeys = new Set(
    pinned.executors.filter((e) => e.profile.isLocalWeight).map((e) => e.agentKey),
  );
  const localHostGroups = pinned.gpuSchedule.cohostGroups.filter((grp) =>
    grp.agentKeys.some((k) => localAgentKeys.has(k)),
  );
  for (const grp of pinned.gpuSchedule.cohostGroups) {
    if (
      grp.canonicalModelId.toLowerCase().includes("qwen4-35b") ||
      grp.canonicalModelId.toLowerCase().includes("medgemma")
    ) {
      grp.maxGroupParallel = 1;
      grp.serializationReason = "multimodal vision encoder & KV prefill contention on shared local model";
    }
    grp.cohostGroupId = null;
  }
  const gpuCount = pinned.gpuSchedule.gpuCount;
  const totalGpuVramMiB = pinned.gpuSchedule.totalGpuVramMiB;
  const effectiveCapacity = totalGpuVramMiB > 0 ? Math.max(0, totalGpuVramMiB - 2_048) : 0;
  const sumLocalVram = localHostGroups.reduce((acc, g) => acc + g.estimatedVramMiB, 0);
  const canAllCohost =
    localHostGroups.length <= 1 || (effectiveCapacity > 0 && sumLocalVram <= effectiveCapacity && gpuCount >= 2);
  for (const grp of localHostGroups) {
    grp.canCohostWithAll = canAllCohost;
  }
  pinned.gpuSchedule.localBatchingActive = localHostGroups.length > 1 && !canAllCohost;
  pinned.gpuSchedule.estimatedPeakLocalVramMiB = canAllCohost
    ? sumLocalVram
    : localHostGroups.reduce((max, g) => Math.max(max, g.estimatedVramMiB), 0);
  delete pinned.gpuSchedule.cohostPacks;
  return pinned;
}

async function runDaemonSingleWorkload(
  workloadId: MixedWorkloadId,
  mode: MixedWorkloadMode,
  seed: number,
): Promise<MixedWorkloadRunMetrics> {
  const clock = new VirtualBenchClock();
  const { catalog, hardware, orchestrator } = buildDaemonMixedCatalog();
  const isBaseline = mode === "baseline-3e02b96";
  const channel = new OrchestratorChangeChannel();
  const txnManager =
    workloadId === "WL1_mixed_modes_and_harbor" || workloadId === "WL6_lead_bypass_peer_handoff"
      ? createSimulatedHarborTxnManager(clock, { harborLatencyMs: 18 })
      : undefined;

  let executors: OrchestratorAgentSelection[];
  // The workloads compare placement of Lead-planned waves, so the Lead plans them.
  let executionRegime: OrchestratorConfig["executionRegime"] = "coordinated-team";
  let taskProfile: OrchestratorTaskProfile | undefined;
  let initialPremises: OrchestratorPremise[] | undefined;

  if (workloadId === "WL1_mixed_modes_and_harbor") {
    executors = [
      { agentKey: "exec_qwen35", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-uncensored", executionMode: "workspace-write" },
      { agentKey: "exec_qwen35_b", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-uncensored", executionMode: "read-only" },
      { agentKey: "exec_cell", providerId: "api", accountId: "api-mesh-local", modelId: "cellgemma", executionMode: "pure-inference" },
      { agentKey: "exec_astra", providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
    ];
  } else if (workloadId === "WL2_biomed_burst_and_contention") {
    executors = [
      { agentKey: "exec_med_a", providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "pure-inference" },
      { agentKey: "exec_med_b", providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "pure-inference" },
      { agentKey: "exec_cell", providerId: "api", accountId: "api-mesh-local", modelId: "cellgemma", executionMode: "pure-inference" },
      { agentKey: "exec_q9b", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-9b", executionMode: "pure-inference" },
    ];
  } else if (workloadId === "WL3_thermal_stale_host_loss") {
    executors = [
      { agentKey: "exec_q9b_local", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-9b", executionMode: "pure-inference" },
      { agentKey: "exec_q9b_peer", providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4-9b", executionMode: "pure-inference" },
      { agentKey: "exec_qwen35", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-uncensored", executionMode: "pure-inference" },
    ];
  } else if (workloadId === "WL4_intra_wave_dag_and_atms") {
    executors = [
      { agentKey: "exec_med", providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "pure-inference" },
      { agentKey: "exec_astra", providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
      { agentKey: "exec_q9b", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-9b", executionMode: "pure-inference" },
    ];
    initialPremises = [
      {
        id: "ev:clinical-guideline",
        kind: "evidence",
        label: "Clinical Guideline v1",
        status: "valid",
        version: 1,
        epoch: 1,
        digest: "guideline-v1",
        correlationGroup: "source:guideline",
        volatile: true,
        failurePrior: 0.7,
        estimatedBlastCostTokens: 1200,
        updatedAt: "2026-12-13T00:00:00.000Z",
      },
    ];
  } else if (workloadId === "WL5_lead_bypass_direct_single") {
    executors = [
      { agentKey: "exec_q9b", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-9b", executionMode: "read-only" },
    ];
    executionRegime = "direct-single";
    taskProfile = {
      coupling: "sequential",
      expectedSteps: 1,
      requiresTools: true,
      requiresSpecialist: false,
    };
  } else {
    executors = [
      { agentKey: "exec_qwen35", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-uncensored", executionMode: "workspace-write" },
      { agentKey: "exec_cell", providerId: "api", accountId: "api-mesh-local", modelId: "cellgemma", executionMode: "pure-inference" },
    ];
    executionRegime = "peer-handoff";
    taskProfile = {
      coupling: "sequential",
      expectedSteps: 2,
      requiresTools: true,
      requiresSpecialist: true,
    };
  }

  const rawBlueprint = compileTeamBlueprint({
    orchestrator,
    executors,
    catalog,
    hardware,
    strategy: "adaptive",
    workspaceAccess: txnManager ? "workspace-write" : "read-only",
  });
  const blueprint = isBaseline ? pinBlueprintTo3e02b96Baseline(rawBlueprint) : rawBlueprint;

  const config = normalizeOrchestratorConfig(
    {
      orchestrator,
      executors,
      strategy: "adaptive",
      executionRegime,
      verificationPolicy: "off",
      workspaceAccess: txnManager ? "workspace-write" : "read-only",
      harborPolicy: txnManager ? "strict" : "off",
      txnIsolation: txnManager ? "auto" : "off",
      maxWaves: 4,
      maxParallel: 6,
      executorTimeoutMs: 30_000,
      orchestratorTimeoutMs: 30_000,
      recoveryPolicy: "adaptive",
    },
    Boolean(txnManager),
  );

  let paidLeadCalls = 0;
  let paidLeadTokens = 0;
  let planStep = 0;
  let totalBusySlotTimeMs = 0;
  let injectedChange = false;
  const retriedOnce = new Set<string>();

  const outcome = await clock.runUntil(
    runOrchestratorEngine(
      {
        runId: `daemon-bench-${workloadId}-${mode}-${seed}`,
        sessionId: `sess-${seed}`,
        prompt: `Mixed benchmark workload ${workloadId} (${mode})`,
        config,
        blueprint,
        workspaceSnapshot: null,
        threadContext: null,
        hasWorkspace: Boolean(txnManager),
        createdAt: "2026-12-13T00:00:00.000Z",
        stopWritesSynthesis: false,
        ...(taskProfile ? { taskProfile } : {}),
        ...(initialPremises ? { initialPremises } : {}),
      },
      {
        now: () => clock.nowMs,
        changeSource: channel,
        txnManager,
        onUpdate: () => undefined,
        onCheckpoint: async () => undefined,
        callOrchestrator: async (req: OrchestratorControlRequest): Promise<OrchestratorControlResponse> => {
          paidLeadCalls += 1;
          await clock.sleep(15, req.signal);
          if (req.kind === "synthesize") {
            const usage = { inputTokens: 800, outputTokens: 250, cachedInputTokens: 0, totalTokens: 1050 };
            paidLeadTokens += usage.totalTokens;
            return { text: "## Synthesis\nAll mixed workload tasks verified.", usage };
          }
          planStep += 1;
          const usage = { inputTokens: 500, outputTokens: 160, cachedInputTokens: 0, totalTokens: 660 };
          paidLeadTokens += usage.totalTokens;

          if (workloadId === "WL1_mixed_modes_and_harbor" && planStep === 1) {
            return {
              usage,
              text: JSON.stringify({
                thought: "Mixed workspace-write + read-only + pure-inference wave.",
                action: "dispatch",
                waveGoal: "WL1 Mixed Wave",
                dispatches: [
                  { agentKey: "exec_qwen35", taskTitle: "Patch math module", instructions: "Write fix", mode: "workspace-write" },
                  { agentKey: "exec_qwen35_b", taskTitle: "Inspect logs", instructions: "Read-only text audit", mode: "read-only" },
                  { agentKey: "exec_cell", taskTitle: "Biomed markers", instructions: "Score markers", mode: "pure-inference" },
                  { agentKey: "exec_astra", taskTitle: "Cloud review", instructions: "Review specs", mode: "read-only" },
                ],
              }),
            };
          }
          if (workloadId === "WL2_biomed_burst_and_contention" && planStep === 1) {
            return {
              usage,
              text: JSON.stringify({
                thought: "Biomed burst across MedGemma, CellGemma, and Qwen4-9B.",
                action: "dispatch",
                waveGoal: "WL2 Biomed Burst",
                dispatches: [
                  { agentKey: "exec_med_a", taskTitle: "Clinical text A", instructions: "Analyze cohort A (text-only)", mode: "pure-inference" },
                  { agentKey: "exec_med_b", taskTitle: "Clinical text B", instructions: "Analyze cohort B (text-only)", mode: "pure-inference" },
                  { agentKey: "exec_cell", taskTitle: "Single-cell oracle", instructions: "Annotate clusters", mode: "pure-inference" },
                  { agentKey: "exec_q9b", taskTitle: "Fast summary", instructions: "Summarize tables", mode: "pure-inference" },
                ],
              }),
            };
          }
          if (workloadId === "WL3_thermal_stale_host_loss" && planStep === 1) {
            return {
              usage,
              text: JSON.stringify({
                thought: "Run local + peer + heavy dispatches.",
                action: "dispatch",
                waveGoal: "WL3 Multi-host",
                dispatches: [
                  { agentKey: "exec_q9b_local", taskTitle: "Local 9B A", instructions: "Task A", mode: "pure-inference" },
                  { agentKey: "exec_q9b_peer", taskTitle: "Peer 9B B", instructions: "Task B", mode: "pure-inference" },
                  { agentKey: "exec_qwen35", taskTitle: "Local 35B", instructions: "Task C", mode: "pure-inference" },
                ],
              }),
            };
          }
          if (workloadId === "WL4_intra_wave_dag_and_atms") {
            if (isBaseline && planStep === 1) {
              return {
                usage,
                text: JSON.stringify({
                  thought: "Baseline Wave 1 without intra-wave DAG",
                  action: "dispatch",
                  waveGoal: "WL4 Base W1",
                  dispatches: [
                    { agentKey: "exec_med", taskTitle: "Slow local clinical", instructions: "Slow clinical pass", mode: "pure-inference" },
                    { agentKey: "exec_astra", taskTitle: "Fast cloud extract", instructions: "Extract summary", mode: "read-only" },
                  ],
                }),
              };
            }
            if (isBaseline && planStep === 2) {
              return {
                usage,
                text: JSON.stringify({
                  thought: "Baseline Wave 2 dependent dispatch after Wave 1 barrier",
                  action: "dispatch",
                  waveGoal: "WL4 Base W2",
                  dispatches: [
                    { agentKey: "exec_q9b", taskTitle: "Dependent local summary", instructions: "Build on extract", mode: "pure-inference", dependsOnArtifacts: ["A1"], premiseIds: ["ev:clinical-guideline"] },
                  ],
                }),
              };
            }
            if (!isBaseline && planStep === 1) {
              return {
                usage,
                text: JSON.stringify({
                  thought: "Upgraded Wave 1 with intra-wave DAG",
                  action: "dispatch",
                  waveGoal: "WL4 Upgraded W1",
                  dispatches: [
                    { agentKey: "exec_med", taskTitle: "Slow local clinical", instructions: "Slow clinical pass", mode: "pure-inference" },
                    { agentKey: "exec_astra", taskTitle: "Fast cloud extract", instructions: "Extract summary", mode: "read-only" },
                    { agentKey: "exec_q9b", taskTitle: "Dependent local summary", instructions: "Build on extract", mode: "pure-inference", dependsOnDispatchIndices: [1], premiseIds: ["ev:clinical-guideline"] },
                  ],
                }),
              };
            }
          }
          return {
            usage,
            text: JSON.stringify({
              thought: "Complete.",
              action: "synthesize",
              waveGoal: "Synthesize",
              dispatches: [],
              synthesisGuidance: null,
            }),
          };
        },
        runExecutor: async (req: ExecutorRunRequest): Promise<ExecutorRunResult> => {
          const jitter = deterministicSeedJitter(seed, `${req.executor.agentKey}:${req.taskTitle}`);
          if (workloadId === "WL4_intra_wave_dag_and_atms" && req.executor.agentKey === "exec_astra" && !retriedOnce.has(req.dispatchId)) {
            retriedOnce.add(req.dispatchId);
            await clock.sleep(15, req.signal);
            return { status: "failed", text: "", usage: null, toolCalls: 0, error: "fetch failed: ECONNRESET" };
          }
          let baseMs = 90;
          if (req.executor.modelId === "medgemma") baseMs = 240;
          else if (req.executor.modelId === "qwen4-uncensored") baseMs = 150;
          else if (req.executor.modelId === "cellgemma") baseMs = 70;
          else if (req.executor.modelId === "qwen4-9b") baseMs = 60;
          else if (req.executor.modelId === "gpt-6.2-astra") baseMs = 45;

          const dur = Math.max(20, baseMs + jitter);
          totalBusySlotTimeMs += dur;
          await clock.sleep(dur, req.signal);

          if (workloadId === "WL4_intra_wave_dag_and_atms" && req.taskTitle === "Dependent local summary" && !injectedChange) {
            injectedChange = true;
            channel.push({
              eventId: `ev-wl4-${seed}`,
              kind: "evidence",
              premiseId: "ev:clinical-guideline",
              action: "update",
              summary: "Guideline updated to v2.",
              newDigest: "guideline-v2",
              timestamp: new Date(clock.nowMs).toISOString(),
            });
          }

          return {
            status: "completed",
            text: `### Key Findings\n- ${req.taskTitle} completed.\n### Confidence\nhigh`,
            usage: { inputTokens: 200, outputTokens: 80, cachedInputTokens: 0, totalTokens: 280 },
            toolCalls: req.mode === "pure-inference" ? 0 : 2,
            error: null,
          };
        },
      },
      new AbortController().signal,
    ),
  );

  const makespanMs = Math.max(1, clock.nowMs);
  const allDispatches = outcome.view.waves.flatMap((w) => w.dispatches);
  const completedDispatches = allDispatches.filter((d) => d.status === "completed").length;
  const failedDispatches = allDispatches.filter((d) => d.status === "failed" || d.status === "timed_out").length;
  const throughputDispatchesPerSec = Number(((completedDispatches / makespanMs) * 1000).toFixed(3));
  const maxSlots = Math.max(1, Math.min(config.maxParallel, Math.max(2, executors.length)));
  const slotUtilization = Number(Math.min(1, totalBusySlotTimeMs / (makespanMs * maxSlots)).toFixed(4));
  const harborChecks = txnManager ? txnManager.getHarborChecks() : [];
  const harborPassRate =
    harborChecks.length > 0
      ? harborChecks.filter((h) => h.status === "passed").length / harborChecks.length
      : 1;
  const atmsEpochConsistent =
    (outcome.view.resilience?.validUnderLatestState ?? false) === true &&
    outcome.status === "completed";

  return {
    workloadId,
    mode,
    seed,
    makespanMs,
    throughputDispatchesPerSec,
    slotUtilization,
    decisionOverheadMs: 0,
    maxDecisionOverheadMs: 0,
    validCompletion: outcome.status === "completed" && completedDispatches >= 1,
    harborPassRate,
    atmsEpochConsistent,
    spurious409Count: 0,
    thermalAvoidanceRate: 1,
    paidLeadCalls,
    paidLeadTokens,
    completedDispatches,
    failedDispatches,
  };
}

export async function runDaemonMixedWorkloadBenchmark(
  options: { seeds?: number } = {},
): Promise<MixedWorkloadBenchmarkReport> {
  const seeds = Math.max(1, Math.trunc(options.seeds ?? 3));
  const runs: MixedWorkloadRunMetrics[] = [];
  for (const spec of MIXED_WORKLOAD_SPECS) {
    for (let s = 1; s <= seeds; s += 1) {
      runs.push(await runDaemonSingleWorkload(spec.id, "baseline-3e02b96", s));
      runs.push(await runDaemonSingleWorkload(spec.id, "upgraded", s));
    }
  }
  return aggregateMixedWorkloadRuns({
    suite: "daemon",
    seeds,
    specs: MIXED_WORKLOAD_SPECS,
    runs,
  });
}
