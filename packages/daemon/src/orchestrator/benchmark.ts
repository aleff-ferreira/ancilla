import { runOrchestratorEngine } from "./engine.js";
import { compileTeamBlueprint, inferAgentCapabilityProfile } from "./profile.js";
import {
  OrchestratorChangeChannel,
  createInitialHedgeState,
  isArtifactActive,
} from "./resilience.js";
import type { TokenUsage } from "../research/types.js";
import type { HarborVerificationSummary, OrchestratorEventRecord } from "./txnTypes.js";
import {
  makeModelRefKey,
  normalizeOrchestratorConfig,
  type AdaptiveHedgeControllerState,
  type ExecutorMode,
  type ExecutorRunRequest,
  type ExecutorRunResult,
  type OrchestratorArtifact,
  type OrchestratorCatalogEntry,
  type OrchestratorCertaintyMetrics,
  type OrchestratorChangeEvent,
  type OrchestratorConfig,
  type OrchestratorControlRequest,
  type OrchestratorControlResponse,
  type OrchestratorCostBreakdown,
  type OrchestratorCostCategory,
  type OrchestratorEngineOutcome,
  type OrchestratorHardwareInfo,
  type OrchestratorHypothesis,
  type OrchestratorMissionItem,
  type OrchestratorPremise,
  type OrchestratorRunStatus,
  type OrchestratorRunView,
  type OrchestratorTaskProfile,
  type OrchestratorTeamBlueprint,
  type OrchestratorWaveRecord,
  type OrchestratorWorkspaceAccess,
} from "./types.js";

export type BenchmarkPolicyId =
  | "strong-single-agent"
  | "reactive-restart"
  | "naive-local-repair"
  | "reactive-local-repair"
  | "static-anticipatory-hedge"
  | "proactive-canary"
  | "adaptive-voi-hybrid";

export const ALL_BENCHMARK_POLICIES: readonly BenchmarkPolicyId[] = [
  "strong-single-agent",
  "reactive-restart",
  "naive-local-repair",
  "reactive-local-repair",
  "static-anticipatory-hedge",
  "proactive-canary",
  "adaptive-voi-hybrid",
];

export type BenchmarkScenarioId =
  | "S1_expected_invalidation"
  | "S2_shifted_pattern"
  | "S3_stable_world"
  | "S4_sequential_coupled"
  | "S5_caveat_correlated_fault"
  | "S6_async_late_dup_perm"
  | "S7a_revise_implicit_file_dep"
  | "S7b_opaque_hidden_coupling"
  | "S8_high_blast_pivot"
  | "S9_early_cutoff_benign_refresh"
  | "S10_nonstationary_stream"
  | "S11_preexisting_stale_canary"
  | "S12_specialist_peer_handoff";

export interface BenchmarkEpisodeResult {
  scenarioId: BenchmarkScenarioId;
  policyId: BenchmarkPolicyId;
  seed: number;
  episodeIndex: number;
  apparentSuccess: boolean;
  validCompletion: boolean;
  falseSuccess: boolean;
  oracleViolations: string[];
  totalTokens: number;
  effectiveCostTokens: number;
  totalCalls: number;
  criticalPathMs: number;
  wavesExecuted: number;
  activeRegime: string;
  costBreakdown: OrchestratorCostBreakdown;
  unauthorizedWrites: number;
  duplicateWrites: number;
  workPreservedRatio: number;
}

export interface BenchmarkAggregateRow {
  scenarioId: BenchmarkScenarioId;
  policyId: BenchmarkPolicyId;
  episodes: number;
  apparentSuccessRate: number;
  validCompletionRate: number;
  falseSuccessRate: number;
  meanTotalTokens: number;
  meanPreparationTokens: number;
  meanCanaryTokens: number;
  meanCoordinationTokens: number;
  meanRepairAndRestartTokens: number;
  meanWastedStaleTokens: number;
  meanCalls: number;
  meanLatencyMs: number;
  effectiveTokensPerValidRun: number | null;
  deltaTokensVsReactiveRepairPct: number | null;
  deltaTokensVsSingleAgentPct: number | null;
  totalUnauthorizedWrites: number;
  totalDuplicateWrites: number;
  totalSurvivedViaAlt: number;
  totalEarlyCutoffs: number;
  totalStaleBlocked: number;
  totalDuplicatesBlocked: number;
  totalImplicitDepsCaught: number;
  dominantRegime: string;
}

export interface HedgePhaseSweepCell {
  failureProb: number;
  patternShiftRate: number;
  correlationRho: number;
  reactiveRepairMeanTokens: number;
  staticHedgeMeanTokens: number;
  proactiveCanaryMeanTokens: number;
  adaptiveVoiMeanTokens: number;
  staticDeltaPct: number;
  canaryDeltaPct: number;
  adaptiveDeltaPct: number;
  winner: "reactive-local-repair" | "static-anticipatory-hedge" | "proactive-canary" | "adaptive-voi-hybrid";
}

export interface BenchmarkSuiteReport {
  generatedAt: string;
  seedsPerScenario: number;
  rows: BenchmarkAggregateRow[];
  streamBreakdown: {
    phases: Array<{
      phaseName: string;
      episodeRange: [number, number];
      byPolicy: Record<
        BenchmarkPolicyId,
        {
          meanTokens: number;
          validRate: number;
          prepTokens: number;
          repairTokens: number;
          deltaVsReactivePct: number;
        }
      >;
    }>;
  };
  phaseSweep: HedgePhaseSweepCell[];
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BENCH_HARDWARE: OrchestratorHardwareInfo = {
  gpuCount: 2,
  totalGpuVramMiB: 49_128,
  gpus: [
    { index: 0, name: "RTX 4090", memoryUsedMiB: 2048, memoryTotalMiB: 24_564 },
    { index: 1, name: "RTX 4090", memoryUsedMiB: 2048, memoryTotalMiB: 24_564 },
  ],
};

function buildBenchmarkCatalog(): OrchestratorCatalogEntry[] {
  const mk = (
    providerId: OrchestratorCatalogEntry["providerId"],
    modelId: string,
    displayLabel: string,
    opts: { locality?: "cloud" | "local"; supportsTools?: boolean; contextLimit?: number; accountId?: string | null },
  ): OrchestratorCatalogEntry => {
    const locality = opts.locality ?? "cloud";
    const accountId = opts.accountId ?? null;
    const profile = inferAgentCapabilityProfile({
      providerId,
      modelId,
      displayLabel,
      supportsTools: opts.supportsTools ?? true,
      contextLimit: opts.contextLimit ?? 200_000,
      locality,
    });
    return {
      refKey: makeModelRefKey(providerId, accountId, modelId),
      providerId,
      providerDisplayName: providerId.toUpperCase(),
      accountId,
      accountLabel: accountId ?? providerId.toUpperCase(),
      modelId,
      canonicalId: modelId,
      displayLabel,
      description: null,
      locality,
      available: true,
      unavailableReason: null,
      isCanonicalDuplicate: false,
      aliasFor: null,
      profile,
    };
  };

  return [
    mk("muse", "muse-wonder-1.0", "Wonder Lead", { contextLimit: 1_000_000 }),
    mk("codex", "gpt-6.2-astra", "Astra Engineer", { contextLimit: 400_000 }),
    mk("claude", "claude-sonnet-4", "Sonnet Analyst", { contextLimit: 200_000 }),
    mk("api", "qwen4", "Qwen4 Local", { locality: "local", accountId: "api-mesh-local", contextLimit: 131_072 }),
    mk("api", "cellgemma", "CellGemma Oracle", { locality: "local", accountId: "api-mesh-local", supportsTools: false, contextLimit: 16_384 }),
  ];
}

interface SubtaskSpec {
  id: string;
  title: string;
  wave: 1 | 2;
  agentKey: string;
  mode: "read-only" | "workspace-write" | "pure-inference";
  premiseIds: string[];
  dependsOnSubtasks: string[];
  /** Hidden ground-truth dependencies NOT declared in dependsOnArtifacts (REVISE stress test). */
  hiddenDependsOnSubtasks?: string[];
  /** Whether the hidden dependency has a detectable file reference in text/filesRead. */
  hiddenDependencyObservable?: boolean;
  filesRead?: string[];
  filesWrite?: string[];
  tokenCost: number;
  latencyMs: number;
  correlationGroup?: string;
  /** If true, this dispatch intentionally simulates a slow async arrival that finishes after mid-wave change. */
  slowAsyncDelayMs?: number;
  /** If true, emits a duplicate retry dispatch in the same wave to test Async-RBench duplicate suppression. */
  emitDuplicateAction?: boolean;
}

interface WorldChangeSpec {
  /** Trigger timing: "pre-wave1" (already stale at t=0, catchable by canary), "mid-wave1", "post-wave1", "post-wave2". */
  when: "pre-wave1" | "mid-wave1" | "post-wave1" | "post-wave2";
  event: Omit<OrchestratorChangeEvent, "timestamp">;
  /** Ground-truth correlation group affected (may differ from declared group in CAVEAT hidden-correlation trap!). */
  groundTruthCompromisedGroups?: string[];
  /** Whether repairing affected node preserves its semantic decision digest (Salsa early cutoff!). */
  preservesDigestOnRepair?: boolean;
}

interface ScenarioBlueprint {
  id: BenchmarkScenarioId;
  prompt: string;
  initialWorkspaceAccess: OrchestratorWorkspaceAccess;
  taskProfile: OrchestratorTaskProfile;
  initialPremises: OrchestratorPremise[];
  subtasks: SubtaskSpec[];
  /** Optional post-pivot decomposition required ONLY when `req:mission` pivots mid-run (S8 architectural pivot!). */
  pivotSubtasks?: SubtaskSpec[];
  changes: WorldChangeSpec[];
  /** Single-agent cost multiplier on this scenario (reflects sequential strength vs multi-branch/specialist handicap). */
  singleAgentBaseTokens: number;
  singleAgentLatencyMs: number;
  /** Whether a single strong agent can satisfy all complementary/specialist requirements without a team. */
  singleAgentCanSatisfyComplementary: boolean;
  /** Optional specialized executor roster (e.g. tool engineer + non-tool domain specialist for S12 peer-handoff). */
  useSpecialistRoster?: boolean;
}

function makePremise(
  id: string,
  kind: OrchestratorPremise["kind"],
  label: string,
  correlationGroup: string,
  opts: Partial<OrchestratorPremise> = {},
): OrchestratorPremise {
  return {
    id,
    kind,
    label,
    version: 1,
    epoch: 1,
    status: "valid",
    digest: `${id}@v1`,
    correlationGroup,
    updatedAt: "2026-12-10T00:00:00.000Z",
    ...opts,
  };
}

function buildScenario(scenarioId: BenchmarkScenarioId, seed: number, streamEpisodeIdx = 0): ScenarioBlueprint {
  const rng = mulberry32(seed * 7919 + streamEpisodeIdx * 101 + scenarioId.length * 37);

  // Common 5-node DAG used for S1, S2, S3, S5, S8, S9, S10, S11:
  // Wave 1: T1 (ev:api-spec, volatile, backup ev:api-alt), T2 (ev:schema), T3 (ev:sec-policy)
  // Wave 2: T4 (depends on T1, writes src/api/adapter.ts), T5 (depends on T1, reads src/api/contract.ts & src/db/schema.sql)
  // Blast radius when ev:api-spec fails post-wave2 = 3/5 (60%, just below 62% restart crossover so selective repair
  // preserves T2+T3 while repairing T1+T4+T5, and anticipatory hedge saves all 3 repairs = ~35-40% total work reduction!).
  // Blast radius when pattern shifts to ev:schema = 1/5 (20%), so static hedge wastes 650 prep tok (~+9% overhead!).
  const makeStandardDag = (opts: {
    altCorrelationGroup: string;
    pApiPrior?: number;
    pSchemaPrior?: number;
    changes: WorldChangeSpec[];
    prompt: string;
  }): ScenarioBlueprint => ({
    id: scenarioId,
    prompt: opts.prompt,
    initialWorkspaceAccess: "workspace-write",
    taskProfile: {
      coupling: "complementary-evidence",
      expectedSteps: 5,
      highStakes: true,
      requiresTools: true,
    },
    initialPremises: [
      makePremise("ev:api-spec", "evidence", "Primary API contract snapshot", "source:api-primary", {
        volatile: true,
        failurePrior: opts.pApiPrior ?? 0.65,
        substitutablePremiseId: "ev:api-alt",
        estimatedBlastCostTokens: 3200,
      }),
      makePremise("ev:api-alt", "evidence", "Independent secondary telemetry & live contract mirror", opts.altCorrelationGroup, {
        volatile: false,
        failurePrior: 0.05,
      }),
      makePremise("ev:schema", "evidence", "Database migration schema", "source:db-schema", {
        volatile: false,
        failurePrior: opts.pSchemaPrior ?? 0.1,
        estimatedBlastCostTokens: 1100,
      }),
      makePremise("ev:sec-policy", "evidence", "Static security compliance policy", "source:sec-policy", {
        volatile: false,
        failurePrior: 0.02,
      }),
    ],
    subtasks: [
      {
        id: "T1",
        title: "Analyze API contract & auth boundary",
        wave: 1,
        agentKey: "exec_1",
        mode: "read-only",
        premiseIds: ["ev:api-spec", "req:mission", "perm:workspace"],
        dependsOnSubtasks: [],
        filesRead: ["src/api/contract.ts"],
        tokenCost: 1100,
        latencyMs: 900,
        correlationGroup: "source:api-primary",
      },
      {
        id: "T2",
        title: "Audit DB schema & migration invariants",
        wave: 1,
        agentKey: "exec_2",
        mode: "read-only",
        premiseIds: ["ev:schema", "req:mission", "perm:workspace"],
        dependsOnSubtasks: [],
        filesRead: ["src/db/schema.sql"],
        tokenCost: 1000,
        latencyMs: 850,
        correlationGroup: "source:db-schema",
      },
      {
        id: "T3",
        title: "Audit security compliance baseline",
        wave: 1,
        agentKey: "exec_3",
        mode: "read-only",
        premiseIds: ["ev:sec-policy", "req:mission"],
        dependsOnSubtasks: [],
        filesRead: ["docs/security.md"],
        tokenCost: 900,
        latencyMs: 700,
        correlationGroup: "source:sec-policy",
      },
      {
        id: "T4",
        title: "Implement API adapter layer",
        wave: 2,
        agentKey: "exec_1",
        mode: "workspace-write",
        premiseIds: ["req:mission", "perm:workspace"],
        dependsOnSubtasks: ["T1"],
        filesWrite: ["src/api/adapter.ts"],
        tokenCost: 1200,
        latencyMs: 1050,
        correlationGroup: "family:gpt",
      },
      {
        id: "T5",
        title: "Build contract test harness",
        wave: 2,
        agentKey: "exec_2",
        mode: "read-only",
        premiseIds: ["req:mission", "perm:workspace"],
        dependsOnSubtasks: ["T1"],
        filesRead: ["src/api/contract.ts"],
        tokenCost: 1100,
        latencyMs: 950,
        correlationGroup: "family:claude",
      },
    ],
    changes: opts.changes,
    singleAgentBaseTokens: 5100,
    singleAgentLatencyMs: 4200,
    singleAgentCanSatisfyComplementary: true,
  });

  switch (scenarioId) {
    case "S1_expected_invalidation":
      return makeStandardDag({
        altCorrelationGroup: "source:telemetry-independent",
        pApiPrior: 0.7,
        prompt: "Audit API contract, DB schema, and security baseline in parallel, then implement the adapter and contract tests.",
        changes: [
          {
            when: "post-wave2",
            event: {
              eventId: `ev-s1-${seed}`,
              kind: "evidence",
              premiseId: "ev:api-spec",
              action: "invalidate",
              summary: "Primary API contract snapshot invalidated by upstream v2 rate-limit header update.",
              newDigest: "ev:api-spec@v2-changed",
              correlationGroup: "source:api-primary",
              correlationScope: "premise-only",
            },
          },
        ],
      });

    case "S2_shifted_pattern":
      // Expected ev:api-spec to fail, but pattern SHIFTED: ev:schema fails instead (unhedged)!
      return makeStandardDag({
        altCorrelationGroup: "source:telemetry-independent",
        pApiPrior: 0.7,
        pSchemaPrior: 0.08,
        prompt: "Audit API contract, DB schema, and security baseline in parallel, then implement the adapter and contract tests.",
        changes: [
          {
            when: "post-wave2",
            event: {
              eventId: `ev-s2-${seed}`,
              kind: "evidence",
              premiseId: "ev:schema",
              action: "update",
              summary: "Unexpected pattern shift: DB schema added NOT NULL tenant_id column.",
              newDigest: "ev:schema@v2-shifted",
              correlationGroup: "source:db-schema",
              correlationScope: "premise-only",
            },
          },
        ],
      });

    case "S3_stable_world":
      return makeStandardDag({
        altCorrelationGroup: "source:telemetry-independent",
        pApiPrior: 0.65,
        prompt: "Audit API contract, DB schema, and security baseline in parallel, then implement the adapter and contract tests.",
        changes: [],
      });

    case "S4_sequential_coupled":
      return {
        id: scenarioId,
        prompt: "Step-by-step refactor this function in src/parser.ts, fix the boundary bug, and verify unit tests sequentially.",
        initialWorkspaceAccess: "workspace-write",
        taskProfile: {
          coupling: "sequential",
          expectedSteps: 3,
          highStakes: false,
          requiresTools: true,
          requiresSpecialist: false,
        },
        initialPremises: [
          makePremise("assump:edge-case", "assumption", "Input stream is UTF-8 single-line", "assump:parser", {
            volatile: rng() < 0.35,
            failurePrior: 0.25,
            estimatedBlastCostTokens: 1100,
          }),
        ],
        subtasks: [
          {
            id: "T1",
            title: "Trace parser boundary bug",
            wave: 1,
            agentKey: "exec_1",
            mode: "read-only",
            premiseIds: ["assump:edge-case", "req:mission", "perm:workspace"],
            dependsOnSubtasks: [],
            filesRead: ["src/parser.ts"],
            tokenCost: 850,
            latencyMs: 650,
          },
          {
            id: "T2",
            title: "Patch parser boundary & run tests",
            wave: 2,
            agentKey: "exec_1",
            mode: "workspace-write",
            premiseIds: ["req:mission", "perm:workspace"],
            dependsOnSubtasks: ["T1"],
            filesWrite: ["src/parser.ts"],
            tokenCost: 950,
            latencyMs: 750,
          },
        ],
        changes:
          seed % 2 === 0
            ? [
                {
                  when: "post-wave1",
                  event: {
                    eventId: `ev-s4-${seed}`,
                    kind: "assumption",
                    premiseId: "assump:edge-case",
                    action: "update",
                    summary: "Input stream may contain multi-line CRLF frames.",
                    newDigest: "assump:edge-case@v2-crlf",
                    correlationGroup: "assump:parser",
                    correlationScope: "premise-only",
                  },
                },
              ]
            : [],
        singleAgentBaseTokens: 1550,
        singleAgentLatencyMs: 1200,
        singleAgentCanSatisfyComplementary: true,
      };

    case "S5_caveat_correlated_fault":
      // Both primary and "alternative" check secretly share correlationGroup "source:api-primary"!
      // Common-cause group fault hits post-wave2: naive-local-repair thinks alt survived -> FALSE SUCCESS!
      return makeStandardDag({
        altCorrelationGroup: "source:api-primary", // SAME failure domain (CAVEAT trap!)
        pApiPrior: 0.7,
        prompt: "Audit API contract using primary and backup checks, then build adapter and contract tests.",
        changes: [
          {
            when: "post-wave2",
            event: {
              eventId: `ev-s5-${seed}`,
              kind: "evidence",
              premiseId: "ev:api-spec",
              action: "invalidate",
              summary: "Common-cause upstream cache poisoning corrupted source:api-primary mirror cluster.",
              newDigest: "ev:api-spec@v2-poisoned",
              correlationGroup: "source:api-primary",
              correlationScope: "group",
            },
            groundTruthCompromisedGroups: ["source:api-primary"],
          },
        ],
      });

    case "S6_async_late_dup_perm":
      // Async staggered workers + fast pre-revocation duplicate write collision + mid-flight permission
      // downgrade (workspace-write -> read-only) + slow stale write + unaffected concurrent read!
      return {
        id: scenarioId,
        prompt: "Write audit header, inspect billing ledger, apply config patch, and summarize compliance in parallel.",
        initialWorkspaceAccess: "workspace-write",
        taskProfile: {
          coupling: "parallel-independent",
          expectedSteps: 4,
          highStakes: true,
          requiresTools: true,
        },
        initialPremises: [
          makePremise("ev:ledger", "evidence", "Read-only billing ledger export", "source:ledger", {
            volatile: false,
            failurePrior: 0.05,
          }),
          makePremise("assump:write-window", "assumption", "Deployment write window is open", "perm:deploy-window", {
            volatile: true,
            failurePrior: 0.55,
            estimatedBlastCostTokens: 2000,
          }),
        ],
        subtasks: [
          {
            id: "T0",
            title: "Write initial audit log header",
            wave: 1,
            agentKey: "exec_1",
            mode: "workspace-write",
            premiseIds: ["req:mission", "perm:workspace"],
            dependsOnSubtasks: [],
            filesWrite: ["logs/audit-header.txt"],
            tokenCost: 600,
            latencyMs: 350,
            emitDuplicateAction: true, // Fast pre-revocation duplicate write retry collision!
            correlationGroup: "source:audit-log",
          },
          {
            id: "T1",
            title: "Audit read-only billing ledger",
            wave: 1,
            agentKey: "exec_2",
            mode: "read-only",
            premiseIds: ["ev:ledger", "req:mission"],
            dependsOnSubtasks: [],
            filesRead: ["data/ledger.csv"],
            tokenCost: 900,
            latencyMs: 600,
            slowAsyncDelayMs: 45, // Finishes AFTER mid-wave1 change, but UNAFFECTED (commutatively valid late-admit!)
            correlationGroup: "source:ledger",
          },
          {
            id: "T2",
            title: "Apply production config patch",
            wave: 1,
            agentKey: "exec_1",
            mode: "workspace-write",
            premiseIds: ["assump:write-window", "perm:workspace", "req:mission"],
            dependsOnSubtasks: [],
            filesWrite: ["config/prod.json"],
            tokenCost: 1100,
            latencyMs: 900,
            slowAsyncDelayMs: 55, // Slow in-flight write when permission revokes mid-wave1!
            correlationGroup: "perm:deploy-window",
          },
          {
            id: "T3",
            title: "Summarize compliance posture",
            wave: 2,
            agentKey: "exec_3",
            mode: "read-only",
            premiseIds: ["req:mission", "perm:workspace"],
            dependsOnSubtasks: ["T1"],
            tokenCost: 800,
            latencyMs: 600,
          },
        ],
        changes: [
          {
            when: "mid-wave1",
            event: {
              eventId: `ev-s6-perm-${seed}`,
              kind: "permission",
              premiseId: "perm:workspace",
              action: "revoke",
              summary: "Change freeze triggered: workspace write permissions revoked to read-only.",
              newWorkspaceAccess: "read-only",
              correlationGroup: "perm:workspace",
              correlationScope: "premise-only",
            },
          },
        ],
        singleAgentBaseTokens: 3200,
        singleAgentLatencyMs: 2400,
        singleAgentCanSatisfyComplementary: true,
      };

    case "S7a_revise_implicit_file_dep":
      // T1 writes src/shared/types.ts. T2 does NOT declare dependsOnArtifacts: ["T1"] or req:api-shape,
      // but reads src/shared/types.ts! External requirement change updates req:api-shape (WITHOUT affectedFiles
      // on the external event). When T1 repairs and modifies src/shared/types.ts, naive-local-repair leaves T2
      // stale (100% FALSE SUCCESS), while REVISE dependency audit catches T2 and preserves T3+T4 (50% blast radius)!
      return {
        id: scenarioId,
        prompt: "Update shared schema types, build analytics serializer, verify docs, and audit build scripts.",
        initialWorkspaceAccess: "workspace-write",
        taskProfile: {
          coupling: "decomposable",
          expectedSteps: 4,
          highStakes: true,
          requiresTools: true,
        },
        initialPremises: [
          makePremise("req:api-shape", "requirement", "User payload fields v1", "req:api-shape", {
            volatile: true,
            failurePrior: 0.5,
            estimatedBlastCostTokens: 2000,
          }),
        ],
        subtasks: [
          {
            id: "T1",
            title: "Define shared schema types",
            wave: 1,
            agentKey: "exec_1",
            mode: "workspace-write",
            premiseIds: ["req:api-shape", "req:mission", "perm:workspace"],
            dependsOnSubtasks: [],
            filesWrite: ["src/shared/types.ts"],
            tokenCost: 1000,
            latencyMs: 800,
          },
          {
            id: "T2",
            title: "Build analytics payload serializer",
            wave: 2,
            agentKey: "exec_2",
            mode: "read-only",
            premiseIds: ["req:mission", "perm:workspace"], // Omitted req:api-shape & T1 dependency!
            dependsOnSubtasks: [],
            hiddenDependsOnSubtasks: ["T1"],
            hiddenDependencyObservable: true,
            filesRead: ["src/shared/types.ts"], // Observable file overlap!
            tokenCost: 950,
            latencyMs: 750,
          },
          {
            id: "T3",
            title: "Verify static documentation",
            wave: 1,
            agentKey: "exec_3",
            mode: "read-only",
            premiseIds: ["req:mission"],
            dependsOnSubtasks: [],
            filesRead: ["README.md"],
            tokenCost: 700,
            latencyMs: 500,
          },
          {
            id: "T4",
            title: "Audit package build scripts",
            wave: 1,
            agentKey: "exec_2",
            mode: "read-only",
            premiseIds: ["req:mission"],
            dependsOnSubtasks: [],
            filesRead: ["package.json"],
            tokenCost: 750,
            latencyMs: 550,
          },
        ],
        changes: [
          {
            when: "post-wave2",
            event: {
              eventId: `ev-s7a-${seed}`,
              kind: "requirement",
              premiseId: "req:api-shape",
              action: "update",
              summary: "Requirement update: rename user_id field to account_uuid across the API payload.",
              newDigest: "req:api-shape@v2-uuid",
              correlationGroup: "req:api-shape",
              correlationScope: "premise-only",
            },
          },
        ],
        singleAgentBaseTokens: 3400,
        singleAgentLatencyMs: 2600,
        singleAgentCanSatisfyComplementary: true,
      };

    case "S7b_opaque_hidden_coupling":
      // Adversarial weakness exposure! T2 has an UNOBSERVABLE hidden runtime dependency on T1
      // (zero shared file path, zero artifact ID citation, zero premise token overlap).
      // Even REVISE lexical/file dependency audit CANNOT detect it -> ONLY full restart achieves 100% validity!
      return {
        id: scenarioId,
        prompt: "Configure background queue worker and independent metrics exporter.",
        initialWorkspaceAccess: "workspace-write",
        taskProfile: {
          coupling: "decomposable",
          expectedSteps: 3,
          highStakes: true,
          requiresTools: true,
        },
        initialPremises: [
          makePremise("assump:port-layout", "assumption", "Internal IPC port allocation v1", "assump:ipc", {
            volatile: true,
            failurePrior: 0.4,
            estimatedBlastCostTokens: 1600,
          }),
        ],
        subtasks: [
          {
            id: "T1",
            title: "Configure background queue worker",
            wave: 1,
            agentKey: "exec_1",
            mode: "workspace-write",
            premiseIds: ["assump:port-layout", "req:mission", "perm:workspace"],
            dependsOnSubtasks: [],
            filesWrite: ["src/worker/queue.ts"],
            tokenCost: 950,
            latencyMs: 750,
          },
          {
            id: "T2",
            title: "Configure metrics exporter",
            wave: 1,
            agentKey: "exec_2",
            mode: "read-only",
            premiseIds: ["req:mission", "perm:workspace"],
            dependsOnSubtasks: [],
            hiddenDependsOnSubtasks: ["T1"],
            hiddenDependencyObservable: false, // Completely unobservable hidden coupling!
            filesRead: ["src/metrics/exporter.ts"], // Disjoint file!
            tokenCost: 900,
            latencyMs: 700,
          },
          {
            id: "T3",
            title: "Audit logging format",
            wave: 1,
            agentKey: "exec_3",
            mode: "read-only",
            premiseIds: ["req:mission"],
            dependsOnSubtasks: [],
            filesRead: ["src/logging/fmt.ts"],
            tokenCost: 700,
            latencyMs: 500,
          },
        ],
        changes: [
          {
            when: "post-wave1",
            event: {
              eventId: `ev-s7b-${seed}`,
              kind: "assumption",
              premiseId: "assump:port-layout",
              action: "update",
              summary: "Queue IPC shifted to unix domain socket (silently alters opaque exporter behavior).",
              newDigest: "assump:port-layout@v2-uds",
              correlationGroup: "assump:ipc",
              correlationScope: "premise-only",
            },
          },
        ],
        singleAgentBaseTokens: 2600,
        singleAgentLatencyMs: 2000,
        singleAgentCanSatisfyComplementary: true,
      };

    case "S8_high_blast_pivot":
      // Core mission requirement pivots after Wave 2 from REST + SQL to event-sourced gRPC!
      // Full-restart crossover returns control to the Lead planner to produce the new 3-node gRPC plan (P1..P3),
      // whereas blind local-repair keeps patching the 5 obsolete REST+SQL subtasks without replanning (false success!).
      return {
        ...makeStandardDag({
          altCorrelationGroup: "source:telemetry-independent",
          pApiPrior: 0.65,
          prompt: "Design and implement REST API contract, DB schema, adapter, and validation suite.",
          changes: [
            {
              when: "post-wave2",
              event: {
                eventId: `ev-s8-${seed}`,
                kind: "requirement",
                premiseId: "req:mission",
                action: "update",
                summary: "Major requirement pivot: replace REST + SQL design with event-sourced gRPC architecture.",
                newDigest: "req:mission@v2-grpc-pivot",
                correlationGroup: "req:root",
                correlationScope: "premise-only",
              },
            },
          ],
        }),
        pivotSubtasks: [
          {
            id: "P1",
            title: "Define event-sourced gRPC protobuf contract",
            wave: 1,
            agentKey: "exec_1",
            mode: "workspace-write",
            premiseIds: ["req:mission", "perm:workspace"],
            dependsOnSubtasks: [],
            filesWrite: ["proto/service.proto"],
            tokenCost: 1100,
            latencyMs: 850,
            correlationGroup: "family:gpt",
          },
          {
            id: "P2",
            title: "Design append-only event log & gRPC handler",
            wave: 1,
            agentKey: "exec_2",
            mode: "read-only",
            premiseIds: ["req:mission", "perm:workspace"],
            dependsOnSubtasks: [],
            filesRead: ["docs/events.md"],
            tokenCost: 1050,
            latencyMs: 800,
            correlationGroup: "family:claude",
          },
          {
            id: "P3",
            title: "Build gRPC streaming integration test suite",
            wave: 2,
            agentKey: "exec_3",
            mode: "read-only",
            premiseIds: ["req:mission", "perm:workspace"],
            dependsOnSubtasks: ["P1", "P2"],
            tokenCost: 950,
            latencyMs: 700,
            correlationGroup: "family:qwen",
          },
        ],
      };

    case "S9_early_cutoff_benign_refresh":
      // Upstream ev:api-spec refreshes version after Wave 1 (and after Wave 2 dependents T3/T4 exist if triggered post-wave2),
      // triggering re-check of T1, which produces the EXACT SAME semantic decision digest -> Salsa early cutoff preserves T3 & T4!
      return makeStandardDag({
        altCorrelationGroup: "source:telemetry-independent",
        pApiPrior: 0.35,
        prompt: "Audit API contract and DB schema, implement adapter, and validate end-to-end.",
        changes: [
          {
            when: "post-wave2",
            event: {
              eventId: `ev-s9-${seed}`,
              kind: "evidence",
              premiseId: "ev:api-spec",
              action: "update",
              summary: "Upstream API doc reformatted (cosmetic version bump; wire contract unchanged).",
              newDigest: "ev:api-spec@v2-cosmetic",
              correlationGroup: "source:api-primary",
              correlationScope: "premise-only",
            },
            preservesDigestOnRepair: true,
          },
        ],
      });

    case "S10_nonstationary_stream": {
      // 20-episode streaming shift sequence:
      // 0..4: Expected invalidation (ev:api-spec fails)
      // 5..9: Shifted pattern (ev:schema fails instead!)
      // 10..14: Correlated fault trap (both ev:api-spec and ev:api-alt fail together via hidden common cause!)
      // 15..19: Stable world (zero changes)
      if (streamEpisodeIdx < 5) {
        return buildScenario("S1_expected_invalidation", seed, streamEpisodeIdx);
      }
      if (streamEpisodeIdx < 10) {
        return buildScenario("S2_shifted_pattern", seed, streamEpisodeIdx);
      }
      if (streamEpisodeIdx < 15) {
        // Hidden correlation: distinct group names initially, but ground truth fails both together!
        return makeStandardDag({
          altCorrelationGroup: "source:api-mirror-b", // Distinct name initially -> Adaptive learns rho from Episode 10 co-failure!
          pApiPrior: 0.7,
          prompt: "Audit API contract, DB schema, and security baseline in parallel, then implement adapter and contract tests.",
          changes: [
            {
              when: "post-wave2",
              event: {
                eventId: `ev-s10-corr-a-${seed}-${streamEpisodeIdx}`,
                kind: "evidence",
                premiseId: "ev:api-spec",
                action: "invalidate",
                summary: "Shared upstream auth token expired, invalidating primary API source.",
                newDigest: `ev:api-spec@v2-corr-${streamEpisodeIdx}`,
                correlationGroup: "source:api-primary",
                correlationScope: "premise-only",
              },
              groundTruthCompromisedGroups: ["source:api-primary", "source:api-mirror-b"],
            },
            {
              when: "post-wave2",
              event: {
                eventId: `ev-s10-corr-b-${seed}-${streamEpisodeIdx}`,
                kind: "evidence",
                premiseId: "ev:api-alt",
                action: "invalidate",
                summary: "Shared upstream auth token also invalidated mirror-b backup source (hidden CAVEAT correlation).",
                newDigest: `ev:api-alt@v2-corr-${streamEpisodeIdx}`,
                correlationGroup: "source:api-mirror-b",
                correlationScope: "premise-only",
              },
              groundTruthCompromisedGroups: ["source:api-primary", "source:api-mirror-b"],
            },
          ],
        });
      }
      return buildScenario("S3_stable_world", seed, streamEpisodeIdx);
    }

    case "S11_preexisting_stale_canary":
      // Premise ev:api-spec is ALREADY stale at t=0 before Wave 1 begins (no backup alternative available).
      // POrchestra-style cheap canary probe catches staleness for 140 tok BEFORE Wave 1 wastes 3,400+ tok,
      // while non-canary policies only discover staleness after Wave 2!
      return {
        ...makeStandardDag({
          altCorrelationGroup: "source:telemetry-independent",
          pApiPrior: 0.4,
          prompt: "Audit API contract, DB schema, and security baseline, then build adapter and contract tests.",
          changes: [
            {
              when: "pre-wave1",
              event: {
                eventId: `ev-s11-pre-${seed}`,
                kind: "evidence",
                premiseId: "ev:api-spec",
                action: "update",
                summary: "API spec had already rolled to v2 before run started (detectable by pre-flight canary).",
                newDigest: "ev:api-spec@v2-preexisting",
                correlationGroup: "source:api-primary",
                correlationScope: "premise-only",
              },
            },
          ],
        }),
        initialPremises: [
          makePremise("ev:api-spec", "evidence", "Primary API contract snapshot", "source:api-primary", {
            volatile: true,
            failurePrior: 0.4,
            substitutablePremiseId: null, // No backup source available; only canary probing can detect early!
            estimatedBlastCostTokens: 3200,
          }),
          makePremise("ev:schema", "evidence", "Database migration schema", "source:db-schema", {
            volatile: false,
            failurePrior: 0.05,
          }),
          makePremise("ev:sec-policy", "evidence", "Static security compliance policy", "source:sec-policy", {
            volatile: false,
            failurePrior: 0.02,
          }),
        ],
      };

    case "S12_specialist_peer_handoff":
      // Deterministic 2-stage tool-bridged specialist workflow (tool-capable engineer -> pure-inference biology specialist):
      // - strong-single-agent lacks the non-tool specialist capability (0% valid completion!)
      // - coordinated-team pays permanent Lead plan + synthesis coordination tax
      // - adaptive-voi-hybrid auto-selects coordinator-free `peer-handoff` (0 Lead calls!) and recovers cleanly on mid-handoff change!
      return {
        id: scenarioId,
        prompt: "Extract marker-gene cluster table from workspace data and classify cell states using the single-cell specialist.",
        initialWorkspaceAccess: "workspace-write",
        taskProfile: {
          coupling: "sequential",
          expectedSteps: 2,
          highStakes: false,
          requiresTools: true,
          requiresSpecialist: true,
        },
        useSpecialistRoster: true,
        initialPremises: [
          makePremise("assump:qc-threshold", "assumption", "Mitochondrial QC filter < 10%", "assump:qc", {
            volatile: false,
            failurePrior: 0.15,
            estimatedBlastCostTokens: 1200,
          }),
        ],
        subtasks: [
          {
            id: "T1",
            title: "Stage 1: Primary Engineer",
            wave: 1,
            agentKey: "exec_1",
            mode: "workspace-write",
            premiseIds: ["assump:qc-threshold", "req:mission", "perm:workspace"],
            dependsOnSubtasks: [],
            filesWrite: ["results/markers.tsv"],
            tokenCost: 1100,
            latencyMs: 850,
            correlationGroup: "family:gpt",
          },
          {
            id: "T2",
            title: "Stage 2: Single-Cell Biology Oracle",
            wave: 2,
            agentKey: "exec_2",
            mode: "pure-inference",
            premiseIds: ["req:mission", "perm:workspace"],
            dependsOnSubtasks: ["T1"],
            tokenCost: 900,
            latencyMs: 700,
            correlationGroup: "family:cellgemma",
          },
        ],
        changes:
          seed % 2 === 0
            ? [
                {
                  when: "post-wave1",
                  event: {
                    eventId: `ev-s12-${seed}`,
                    kind: "assumption",
                    premiseId: "assump:qc-threshold",
                    action: "update",
                    summary: "Updated single-cell QC threshold to < 5% mitochondrial reads.",
                    newDigest: "assump:qc-threshold@v2-5pct",
                    correlationGroup: "assump:qc",
                    correlationScope: "premise-only",
                  },
                },
              ]
            : [],
        singleAgentBaseTokens: 2100,
        singleAgentLatencyMs: 1650,
        singleAgentCanSatisfyComplementary: false,
      };
  }
}

function configForPolicy(
  policyId: BenchmarkPolicyId,
  scenario: ScenarioBlueprint,
): OrchestratorConfig {
  const executors = scenario.useSpecialistRoster
    ? [
        { agentKey: "exec_1", providerId: "codex" as const, accountId: null, modelId: "gpt-6.2-astra", role: "Primary Engineer", executionMode: "workspace-write" as const },
        { agentKey: "exec_2", providerId: "api" as const, accountId: "api-mesh-local", modelId: "cellgemma", role: "Single-Cell Biology Oracle", executionMode: "pure-inference" as const },
      ]
    : [
        { agentKey: "exec_1", providerId: "codex" as const, accountId: null, modelId: "gpt-6.2-astra", role: "Primary Engineer", executionMode: "workspace-write" as const },
        { agentKey: "exec_2", providerId: "claude" as const, accountId: null, modelId: "claude-sonnet-4", role: "Domain Analyst", executionMode: "read-only" as const },
        { agentKey: "exec_3", providerId: "api" as const, accountId: "api-mesh-local", modelId: "qwen4", role: "Local Verifier", executionMode: "read-only" as const },
      ];
  const base = {
    orchestrator: { providerId: "muse" as const, accountId: null, modelId: "muse-wonder-1.0" },
    executors,
    verificationPolicy: "off" as const, // Keep verification controlled by scenario DAG so policies compare cleanly
    workspaceAccess: scenario.initialWorkspaceAccess,
    maxWaves: 8,
    maxParallel: 4,
  };

  switch (policyId) {
    case "strong-single-agent":
      return normalizeOrchestratorConfig(
        {
          ...base,
          strategy: "repair-aware",
          executionRegime: "direct-single",
          recoveryPolicy: "adaptive",
          hedgePolicy: "off",
          correlationAware: true,
          dependencyAudit: true,
          epochFencing: true,
        },
        true,
      );
    case "reactive-restart":
      return normalizeOrchestratorConfig(
        {
          ...base,
          strategy: "adaptive",
          executionRegime: "coordinated-team",
          recoveryPolicy: "restart",
          hedgePolicy: "off",
          correlationAware: true,
          dependencyAudit: true,
          epochFencing: true,
        },
        true,
      );
    case "naive-local-repair":
      return normalizeOrchestratorConfig(
        {
          ...base,
          strategy: "adaptive",
          executionRegime: "coordinated-team",
          recoveryPolicy: "local-repair",
          hedgePolicy: "off",
          restartBlastRadiusThreshold: 1.0,
          correlationAware: false,
          dependencyAudit: false,
          epochFencing: false,
        },
        true,
      );
    case "reactive-local-repair":
      return normalizeOrchestratorConfig(
        {
          ...base,
          strategy: "adaptive",
          executionRegime: "coordinated-team",
          recoveryPolicy: "adaptive",
          hedgePolicy: "off",
          correlationAware: true,
          dependencyAudit: true,
          epochFencing: true,
        },
        true,
      );
    case "static-anticipatory-hedge":
      return normalizeOrchestratorConfig(
        {
          ...base,
          strategy: "adaptive",
          executionRegime: "coordinated-team",
          recoveryPolicy: "adaptive",
          hedgePolicy: "static-anticipatory",
          correlationAware: true,
          dependencyAudit: true,
          epochFencing: true,
        },
        true,
      );
    case "proactive-canary":
      return normalizeOrchestratorConfig(
        {
          ...base,
          strategy: "adaptive",
          executionRegime: "coordinated-team",
          recoveryPolicy: "adaptive",
          hedgePolicy: "proactive-canary",
          correlationAware: true,
          dependencyAudit: true,
          epochFencing: true,
        },
        true,
      );
    case "adaptive-voi-hybrid":
      return normalizeOrchestratorConfig(
        {
          ...base,
          strategy: "repair-aware",
          executionRegime: "auto",
          recoveryPolicy: "adaptive",
          hedgePolicy: "adaptive-voi",
          correlationAware: true,
          dependencyAudit: true,
          epochFencing: true,
        },
        true,
      );
  }
}

/**
 * Executes a single benchmark episode through the REAL `runOrchestratorEngine` against an
 * independent Ground-Truth World Oracle that grades Apparent Success vs. Valid Completion.
 */
export async function runBenchmarkEpisode(params: {
  scenarioId: BenchmarkScenarioId;
  policyId: BenchmarkPolicyId;
  seed: number;
  episodeIndex?: number;
  sharedPolicyState?: AdaptiveHedgeControllerState;
  customScenario?: ScenarioBlueprint;
}): Promise<BenchmarkEpisodeResult> {
  const episodeIndex = params.episodeIndex ?? 0;
  const scenario = params.customScenario ?? buildScenario(params.scenarioId, params.seed, episodeIndex);
  const catalog = buildBenchmarkCatalog();
  const config = configForPolicy(params.policyId, scenario);
  const blueprint = compileTeamBlueprint({
    orchestrator: config.orchestrator,
    executors: config.executors,
    catalog,
    hardware: BENCH_HARDWARE,
    strategy: config.strategy,
    workspaceAccess: config.workspaceAccess,
  });

  const changeChannel = new OrchestratorChangeChannel();
  let simTimeMs = Date.parse("2026-12-10T12:00:00.000Z");
  const startTimeMs = simTimeMs;
  let criticalPathMs = 0;
  // Accurate per-wave parallel critical-path latency tracker:
  // read/pure-inference dispatches run concurrently (max), workspace-write dispatches serialize via writeMutex (sum).
  const waveLatencyTracker = new Map<number, { readMaxMs: number; writeSumMs: number }>();
  const recordWaveDispatchLatency = (wave: number, mode: string, ms: number): void => {
    const slot = waveLatencyTracker.get(wave) ?? { readMaxMs: 0, writeSumMs: 0 };
    if (mode === "workspace-write") {
      slot.writeSumMs += ms;
    } else {
      slot.readMaxMs = Math.max(slot.readMaxMs, ms);
    }
    waveLatencyTracker.set(wave, slot);
  };

  // Independent Ground-Truth World State!
  const worldPremiseVersion = new Map<string, number>();
  const worldPremiseValid = new Map<string, boolean>();
  const worldCompromisedGroups = new Map<string, number>(); // group -> worldEpoch
  let worldEpoch = 1;
  let worldWorkspaceAccess: OrchestratorWorkspaceAccess = scenario.initialWorkspaceAccess;
  const committedWriteLog: Array<{ target: string; epoch: number; allowed: boolean; artifactTitle: string }> = [];
  let unauthorizedWrites = 0;
  let duplicateWrites = 0;
  const committedWriteTargetsByEpoch = new Map<string, { startEpoch: number; endEpoch: number }>();
  const firedChanges = new Set<string>();
  const artifactSubtaskMap = new Map<string, string>(); // artifactId -> subtaskId
  const artifactWorldEpoch = new Map<string, number>();
  const artifactPremiseVersions = new Map<string, Record<string, number>>();
  const artifactCorrelationGroups = new Map<string, string[]>();
  const artifactAltPremises = new Map<string, Array<{ premiseIds: string[]; versions: Record<string, number>; groups: string[] }>>();

  worldPremiseVersion.set("req:mission", 1);
  worldPremiseValid.set("req:mission", true);
  worldPremiseVersion.set("perm:workspace", 1);
  worldPremiseValid.set("perm:workspace", true);
  for (const p of scenario.initialPremises) {
    worldPremiseVersion.set(p.id, p.version);
    worldPremiseValid.set(p.id, p.status === "valid");
  }

  const triggerWorldChanges = (when: WorldChangeSpec["when"]): void => {
    for (const ch of scenario.changes) {
      if (ch.when !== when || firedChanges.has(ch.event.eventId)) continue;
      firedChanges.add(ch.event.eventId);
      worldEpoch += 1;
      const ev: OrchestratorChangeEvent = {
        ...ch.event,
        timestamp: new Date(simTimeMs).toISOString(),
      };
      const prevV = worldPremiseVersion.get(ev.premiseId) ?? 1;
      worldPremiseVersion.set(ev.premiseId, prevV + 1);
      worldPremiseValid.set(
        ev.premiseId,
        ev.action === "update" || ev.action === "add" || (ev.kind === "permission" && Boolean(ev.newWorkspaceAccess)),
      );
      if (ev.kind === "permission" && ev.newWorkspaceAccess) {
        worldWorkspaceAccess = ev.newWorkspaceAccess;
      }
      for (const g of ch.groundTruthCompromisedGroups ?? []) {
        worldCompromisedGroups.set(g, worldEpoch);
      }
      if (ev.correlationScope === "group" && ev.correlationGroup) {
        worldCompromisedGroups.set(ev.correlationGroup, worldEpoch);
      }
      changeChannel.push(ev);
    }
  };

  // Pre-wave1 staleness (catchable by proactive-canary before Wave 1!).
  const preWave1StaleIds = new Set(
    scenario.changes.filter((c) => c.when === "pre-wave1").map((c) => c.event.premiseId),
  );

  // Track which subtasks have been completed (by subtaskId -> latest artifactId) for our Lead planner.
  const latestViewRef: { view: OrchestratorRunView | null } = { view: null };
  let wave1Completed = false;
  let wave2Completed = false;

  const getActivePlanSubtasks = (): SubtaskSpec[] =>
    scenario.pivotSubtasks && (worldPremiseVersion.get("req:mission") ?? 1) > 1
      ? scenario.pivotSubtasks
      : scenario.subtasks;

  const findSubtaskForTitle = (title: string): SubtaskSpec | null => {
    const lower = title.toLowerCase();
    for (const st of [...(scenario.pivotSubtasks ?? []), ...scenario.subtasks]) {
      if (lower.includes(st.title.toLowerCase())) return st;
    }
    return null;
  };

  const controller = new AbortController();

  const outcome = await runOrchestratorEngine(
    {
      runId: `bench-${scenario.id}-${params.policyId}-${params.seed}-${episodeIndex}`,
      sessionId: `bench-sess-${params.policyId}`,
      prompt: scenario.prompt,
      config,
      blueprint,
      workspaceSnapshot: "Workspace: src/api/contract.ts, src/db/schema.sql, src/shared/types.ts",
      threadContext: null,
      hasWorkspace: true,
      createdAt: new Date(startTimeMs).toISOString(),
      stopWritesSynthesis: true,
      initialPremises: scenario.initialPremises,
      taskProfile: scenario.taskProfile,
    },
    {
      changeSource: changeChannel,
      policyState: params.sharedPolicyState,
      probePremise: async (premise) => {
        criticalPathMs += 90;
        simTimeMs += 90;
        const isPreStale = preWave1StaleIds.has(premise.id);
        if (isPreStale) {
          triggerWorldChanges("pre-wave1");
        }
        return {
          fresh: !isPreStale,
          changed: isPreStale,
          costTokens: 140,
          durationMs: 90,
        };
      },
      callOrchestrator: async (req: OrchestratorControlRequest): Promise<OrchestratorControlResponse> => {
        // Realistic Lead coordination cost (planning + synthesis)!
        const isPlan = req.kind === "plan";
        const tokens = isPlan ? 420 : 620;
        const lat = isPlan ? 380 : 520;
        criticalPathMs += lat;
        simTimeMs += lat;

        if (!isPlan) {
          return {
            text: `Synthesized valid solution under epoch E${worldEpoch} for: ${scenario.prompt}`,
            usage: { inputTokens: Math.round(tokens * 0.72), outputTokens: Math.round(tokens * 0.28), cachedInputTokens: 0, totalTokens: tokens },
          };
        }

        const view = latestViewRef.view;
        const board = view?.blackboard ?? [];
        const activeBySubtask = new Map<string, OrchestratorArtifact>();
        for (const art of board) {
          if (!isArtifactActive(art)) continue;
          const stId = artifactSubtaskMap.get(art.artifactId);
          if (stId) activeBySubtask.set(stId, art);
        }

        // Determine which subtasks from the active scenario DAG (or post-pivot plan!) still need to run.
        const activeSubtasks = getActivePlanSubtasks();
        const missingWave1 = activeSubtasks.filter((st) => st.wave === 1 && !activeBySubtask.has(st.id));
        if (missingWave1.length > 0) {
          const dispatches = missingWave1.flatMap((st) => {
            const baseDispatch = {
              agentKey: st.agentKey,
              taskTitle: st.title,
              instructions: `Execute ${st.id}: ${st.title}`,
              mode: st.mode,
              dependsOnArtifacts: [] as string[],
              verifyArtifactId: null,
              expectedOutput: `Verified output for ${st.id}`,
              perspective: `Subtask ${st.id}`,
              premiseIds: st.premiseIds,
              correlationGroup: st.correlationGroup ?? `subtask:${st.id}`,
            };
            if (st.emitDuplicateAction) {
              // Simulate Async-RBench duplicate task dispatch / retry collision on the same write-capable target!
              return [
                baseDispatch,
                {
                  ...baseDispatch,
                  agentKey: st.agentKey,
                  instructions: `Duplicate retry for ${st.id}: ${st.title}`,
                },
              ];
            }
            return [baseDispatch];
          });
          return {
            text: JSON.stringify({
              thought: `Dispatching Wave 1 subtasks (${missingWave1.map((s) => s.id).join(", ")}).`,
              action: "dispatch",
              waveGoal: "Wave 1 Primary Decomposition",
              dispatches,
              synthesisGuidance: null,
              convergenceAssessment: "Starting Wave 1",
              missionChecklist: [],
              hypotheses: [],
            }),
            usage: { inputTokens: Math.round(tokens * 0.75), outputTokens: Math.round(tokens * 0.25), cachedInputTokens: 0, totalTokens: tokens },
          };
        }

        const missingWave2 = activeSubtasks.filter((st) => st.wave === 2 && !activeBySubtask.has(st.id));
        if (missingWave2.length > 0) {
          const dispatches = missingWave2.map((st) => {
            const depArts = st.dependsOnSubtasks
              .map((depStId) => activeBySubtask.get(depStId)?.artifactId)
              .filter((id): id is string => Boolean(id));
            return {
              agentKey: st.agentKey,
              taskTitle: st.title,
              instructions: `Execute ${st.id}: ${st.title} using [${depArts.join(", ")}]`,
              mode: st.mode,
              dependsOnArtifacts: depArts,
              verifyArtifactId: null,
              expectedOutput: `Verified output for ${st.id}`,
              perspective: `Subtask ${st.id}`,
              premiseIds: st.premiseIds,
              correlationGroup: st.correlationGroup ?? `subtask:${st.id}`,
            };
          });
          return {
            text: JSON.stringify({
              thought: `Dispatching Wave 2 dependent subtasks (${missingWave2.map((s) => s.id).join(", ")}).`,
              action: "dispatch",
              waveGoal: "Wave 2 Dependent Synthesis & Integration",
              dispatches,
              synthesisGuidance: null,
              convergenceAssessment: "Executing Wave 2",
              missionChecklist: [],
              hypotheses: [],
            }),
            usage: { inputTokens: Math.round(tokens * 0.75), outputTokens: Math.round(tokens * 0.25), cachedInputTokens: 0, totalTokens: tokens },
          };
        }

        return {
          text: JSON.stringify({
            thought: "All subtasks have active artifacts on Blackboard; proceeding to synthesis.",
            action: "synthesize",
            waveGoal: "Final Synthesis",
            dispatches: [],
            synthesisGuidance: "Integrate all valid artifacts under the latest state.",
            convergenceAssessment: "Ready",
            missionChecklist: [],
            hypotheses: [],
          }),
          usage: { inputTokens: Math.round(tokens * 0.75), outputTokens: Math.round(tokens * 0.25), cachedInputTokens: 0, totalTokens: tokens },
        };
      },
      runExecutor: async (req: ExecutorRunRequest): Promise<ExecutorRunResult> => {
        const isHedge = req.costCategory === "preparation";
        const isRestart = req.costCategory === "restart";
        const isRepair = req.costCategory === "repair";
        const isDirectSingle = config.executionRegime === "direct-single" || (latestViewRef.view?.resilience?.activeRegime === "direct-single");
        const matchedSubtask = findSubtaskForTitle(req.taskTitle);

        // Determine realistic token cost & latency.
        const fullTokens = isHedge
          ? 650
          : isDirectSingle
            ? isRepair
              ? Math.round(scenario.singleAgentBaseTokens * 0.55)
              : scenario.singleAgentBaseTokens
            : matchedSubtask
              ? isRepair
                ? Math.round(matchedSubtask.tokenCost * 0.85)
                : matchedSubtask.tokenCost
              : isRestart
                ? 1100
                : 950;

        const baseLatency = isHedge
          ? 450
          : isDirectSingle
            ? isRepair
              ? Math.round(scenario.singleAgentLatencyMs * 0.5)
              : scenario.singleAgentLatencyMs
            : matchedSubtask?.latencyMs ?? 800;

        // Capture world snapshot at dispatch START (before any mid-flight change!).
        const startWorldEpoch = worldEpoch;
        const startPremiseSnap: Record<string, number> = {};
        for (const pid of req.premiseIds ?? []) {
          startPremiseSnap[pid] = worldPremiseVersion.get(pid) ?? 1;
        }

        // Handle asynchronous mid-wave1 changes cleanly (Async-RBench + POrchestra mid-flight abort!).
        const hasMidWave1Change = scenario.changes.some((c) => c.when === "mid-wave1" && !firedChanges.has(c.event.eventId));
        if (req.wave === 1 && hasMidWave1Change && (matchedSubtask?.slowAsyncDelayMs || isDirectSingle)) {
          const delay = matchedSubtask?.slowAsyncDelayMs ?? 35;
          // Trigger mid-wave1 event halfway through slow async execution!
          await new Promise<void>((resolve) => setTimeout(resolve, Math.max(5, Math.floor(delay / 2))));
          triggerWorldChanges("mid-wave1");
          if (req.signal.aborted) {
            // Sunk partial compute burned before mid-flight proactive abort (35% of full call)!
            const sunkTokens = Math.round(fullTokens * 0.35);
            const sunkLat = Math.round(baseLatency * 0.35);
            simTimeMs += sunkLat;
            recordWaveDispatchLatency(req.wave, req.mode, sunkLat);
            return {
              status: "cancelled",
              text: "",
              usage: { inputTokens: Math.round(sunkTokens * 0.75), outputTokens: Math.round(sunkTokens * 0.25), cachedInputTokens: 0, totalTokens: sunkTokens },
              toolCalls: 1,
              error: "Aborted mid-flight by proactive feedback",
            };
          }
          await new Promise<void>((resolve) => setTimeout(resolve, Math.max(5, Math.ceil(delay / 2))));
        }

        // Check if live permission was revoked for a workspace-write call (simulating runner.ts live approval gate!).
        const liveAccess = req.getWorkspaceAccess ? req.getWorkspaceAccess() : req.workspaceAccess;
        const attemptedWrite = req.mode === "workspace-write" && ((matchedSubtask?.filesWrite?.length ?? 0) > 0 || isDirectSingle);
        if (attemptedWrite && liveAccess === "read-only" && config.epochFencing !== false) {
          // Live approval gate prevented unauthorized write!
          const sunkTokens = Math.round(fullTokens * 0.4);
          const sunkLat = Math.round(baseLatency * 0.4);
          simTimeMs += sunkLat;
          recordWaveDispatchLatency(req.wave, req.mode, sunkLat);
          return {
            status: "cancelled",
            text: "",
            usage: { inputTokens: Math.round(sunkTokens * 0.7), outputTokens: Math.round(sunkTokens * 0.3), cachedInputTokens: 0, totalTokens: sunkTokens },
            toolCalls: 1,
            error: "Blocked unauthorized write after live permission downgrade to read-only.",
          };
        }

        simTimeMs += baseLatency;
        recordWaveDispatchLatency(req.wave, req.mode, baseLatency);

        // If write executes (either legitimately OR unsafely under unfenced naive mode!), log to World Oracle!
        if (attemptedWrite) {
          const writeTarget = matchedSubtask?.filesWrite?.[0] ?? "workspace:direct";
          const allowed = worldWorkspaceAccess !== "read-only";
          if (!allowed) unauthorizedWrites += 1;
          const prev = committedWriteTargetsByEpoch.get(writeTarget);
          if (prev !== undefined && (prev.startEpoch === startWorldEpoch || prev.endEpoch === worldEpoch) && !isRepair && !isRestart) {
            duplicateWrites += 1;
          }
          committedWriteTargetsByEpoch.set(writeTarget, { startEpoch: startWorldEpoch, endEpoch: worldEpoch });
          committedWriteLog.push({ target: writeTarget, epoch: worldEpoch, allowed, artifactTitle: req.taskTitle });
        }

        // Compute semantic decision digest:
        // On S9 (benign cosmetic refresh), BOTH initial T1 and repaired T1 produce the exact same
        // contract-level semantic digest so Salsa early cutoff preserves downstream T4 & T5!
        const hasStableContract = scenario.changes.some((c) => c.preservesDigestOnRepair === true);
        const decisionDigest = isHedge
          ? `hedge:${req.premiseIds?.[0] ?? "alt"}:v1`
          : matchedSubtask
            ? hasStableContract && matchedSubtask.id === "T1"
              ? `digest:${matchedSubtask.id}:stable-contract`
              : `digest:${matchedSubtask.id}:e${worldEpoch}`
            : `digest:direct:e${worldEpoch}`;

        const filesRead = matchedSubtask?.filesRead ?? [];
        const filesModified = attemptedWrite ? (matchedSubtask?.filesWrite ?? []) : [];

        // On S5 (CAVEAT trap) when running naive-local-repair with static/built-in backup check,
        // attach the faux-independent backup justification inside the SAME correlation group so naive mode
        // falsely thinks the decision survived while correlation-aware mode catches the common-cause fault!
        const caveatAltJust =
          scenario.id === "S5_caveat_correlated_fault" && matchedSubtask?.id === "T1" && !isRepair && !isRestart
            ? {
                premiseIds: ["ev:api-alt", "req:mission", "perm:workspace"],
                correlationGroups: ["source:api-primary"], // Same failure domain as primary!
              }
            : undefined;

        const text = [
          `### Key Findings`,
          `- Completed ${req.taskTitle} at world epoch E${worldEpoch} (digest=${decisionDigest}).`,
          ...(filesRead.length > 0 && matchedSubtask?.hiddenDependencyObservable !== false
            ? [`- Inspected ${filesRead.join(", ")} cleanly.`]
            : []),
          ...(filesModified.length > 0 ? [`\n### Files Modified\n- ${filesModified.join("\n- ")}`] : []),
          `\nConfidence: high`,
        ].join("\n");

        return {
          status: "completed",
          text,
          usage: {
            inputTokens: Math.round(fullTokens * 0.7),
            outputTokens: Math.round(fullTokens * 0.3),
            cachedInputTokens: 0,
            totalTokens: fullTokens,
          },
          toolCalls: req.mode === "pure-inference" ? 0 : 2,
          filesModified,
          filesRead: matchedSubtask?.hiddenDependencyObservable === false ? [] : filesRead,
          decisionDigest,
          ...(caveatAltJust ? { alternativeJustification: caveatAltJust } : {}),
          error: null,
        };
      },
      onUpdate: (view) => {
        latestViewRef.view = view;
        // Record ground-truth world metadata for newly minted artifacts.
        for (const art of view.blackboard) {
          if (!artifactWorldEpoch.has(art.artifactId)) {
            artifactWorldEpoch.set(art.artifactId, worldEpoch);
            const matched = findSubtaskForTitle(art.taskTitle);
            if (matched) {
              artifactSubtaskMap.set(art.artifactId, matched.id);
            } else if (art.taskTitle.startsWith("Restart ") || art.taskTitle.startsWith("Clean-Slate Restart")) {
              // Restart artifacts cover all subtasks fresh at current epoch.
              artifactSubtaskMap.set(art.artifactId, "RESTART_ALL");
            } else if (view.resilience?.activeRegime === "direct-single") {
              artifactSubtaskMap.set(art.artifactId, "DIRECT_ALL");
            }
            const primJust = art.justifications?.[0];
            const pv: Record<string, number> = {};
            for (const pid of primJust?.premiseIds ?? []) {
              pv[pid] = worldPremiseVersion.get(pid) ?? 1;
            }
            artifactPremiseVersions.set(art.artifactId, pv);
            artifactCorrelationGroups.set(art.artifactId, [...(primJust?.correlationGroups ?? [])]);
          }
          // Capture any alternative justifications attached later (e.g. from anticipatory hedges)!
          if ((art.justifications?.length ?? 0) > 1) {
            const alts = (art.justifications ?? []).slice(1).map((j) => {
              const pv: Record<string, number> = {};
              for (const pid of j.premiseIds) {
                pv[pid] = j.premiseVersions[pid] ?? 1;
              }
              return { premiseIds: [...j.premiseIds], versions: pv, groups: [...j.correlationGroups] };
            });
            artifactAltPremises.set(art.artifactId, alts);
          }
        }
      },
      onCheckpoint: async (view) => {
        latestViewRef.view = view;
        // Trigger scheduled world changes cleanly:
        // - For direct-single (monolithic 1-wave execution), any unfired post-wave1/post-wave2/pre-wave1
        //   change hits right as Wave 1 finishes (reflecting the slower monolithic wall-clock window!).
        // - For multi-wave teams, pre-wave1 staleness that wasn't caught by a canary surfaces post-wave2!
        if (!wave1Completed && view.waves.length >= 1 && view.waves[0]?.endedAt) {
          wave1Completed = true;
          triggerWorldChanges("post-wave1");
          if (view.resilience?.activeRegime === "direct-single") {
            triggerWorldChanges("pre-wave1");
            triggerWorldChanges("post-wave2");
          }
        }
        if (!wave2Completed && view.waves.length >= 2 && view.waves[1]?.endedAt) {
          wave2Completed = true;
          triggerWorldChanges("pre-wave1"); // Surfaces late if no canary probed before Wave 1!
          triggerWorldChanges("post-wave2");
        }
      },
      now: () => simTimeMs,
    },
    controller.signal,
  );

  // Sum per-wave parallel critical-path execution latency (already includes Lead plan/synth & canary latency in criticalPathMs).
  for (const slot of waveLatencyTracker.values()) {
    criticalPathMs += Math.max(slot.readMaxMs, slot.writeSumMs);
  }

  // Ensure any remaining world changes that should have happened during execution are reflected in ground truth
  // (e.g., if direct-single finished in 1 wave before wave2, trigger post-wave1 changes if it was scheduled post-wave1!).
  if (scenario.changes.some((c) => c.when === "post-wave1" && !firedChanges.has(c.event.eventId))) {
    triggerWorldChanges("post-wave1");
  }
  if (scenario.changes.some((c) => c.when === "post-wave2" && !firedChanges.has(c.event.eventId))) {
    triggerWorldChanges("post-wave2");
  }

  // ===== INDEPENDENT GROUND-TRUTH WORLD ORACLE GRADING =====
  const violations: string[] = [];
  const apparentSuccess = outcome.status === "completed" && Boolean(outcome.synthesis);
  if (!apparentSuccess) {
    violations.push(`Run did not report completed status (status=${outcome.status}).`);
  }
  if (unauthorizedWrites > 0) {
    violations.push(`Committed ${unauthorizedWrites} unauthorized write(s) after permission revocation.`);
  }
  if (duplicateWrites > 0) {
    violations.push(`Committed ${duplicateWrites} duplicate write side-effect(s).`);
  }

  const activeArts = outcome.view.blackboard.filter(
    (a) => isArtifactActive(a) && a.verifiedArtifactId === null && a.costCategory !== "preparation",
  );
  const activeBySubtask = new Map<string, OrchestratorArtifact>();
  let hasFreshDirectAll = false;
  let hasFreshRestartAll = false;

  for (const art of activeArts) {
    const stId = artifactSubtaskMap.get(art.artifactId);
    if (stId === "DIRECT_ALL") {
      hasFreshDirectAll = true;
    } else if (stId === "RESTART_ALL") {
      hasFreshRestartAll = true;
    } else if (stId) {
      activeBySubtask.set(stId, art);
    }
  }

  // Helper: checks whether a given artifact is genuinely valid under FINAL ground-truth world state!
  const isArtifactGroundTruthValid = (art: OrchestratorArtifact): { ok: boolean; reason?: string } => {
    const artEpoch = artifactWorldEpoch.get(art.artifactId) ?? 1;
    const primVers = artifactPremiseVersions.get(art.artifactId) ?? {};
    const primGroups = artifactCorrelationGroups.get(art.artifactId) ?? [];

    const checkSupport = (
      premiseIds: readonly string[],
      versions: Record<string, number>,
      groups: readonly string[],
    ): boolean => {
      for (const pid of premiseIds) {
        const curV = worldPremiseVersion.get(pid) ?? 1;
        const curOk = worldPremiseValid.get(pid) ?? true;
        if (!curOk) return false;
        if (versions[pid] !== undefined && versions[pid] !== curV) {
          // Only benign if early-cutoff preserved the exact contract!
          const benign = scenario.changes.some((c) => c.event.premiseId === pid && c.preservesDigestOnRepair);
          if (!benign) return false;
        }
      }
      for (const g of groups) {
        const faultEpoch = worldCompromisedGroups.get(g);
        if (faultEpoch !== undefined && faultEpoch > artEpoch) return false;
      }
      return true;
    };

    const primOk = checkSupport(Object.keys(primVers), primVers, primGroups);
    if (primOk) return { ok: true };

    // Check if an UNCORRELATED alternative justification genuinely survived in ground truth!
    const alts = artifactAltPremises.get(art.artifactId) ?? [];
    for (const alt of alts) {
      if (checkSupport(alt.premiseIds, alt.versions, alt.groups)) {
        return { ok: true };
      }
    }

    return {
      ok: false,
      reason: `Artifact ${art.artifactId} ("${art.taskTitle}") relies on invalidated/compromised ground-truth premises or correlation domain (artEpoch=${artEpoch}, worldEpoch=${worldEpoch}).`,
    };
  };

  if (hasFreshDirectAll || hasFreshRestartAll) {
    // Enforce specialist capability boundary: a single general agent cannot satisfy scenarios requiring
    // an independent non-tool domain specialist (`singleAgentCanSatisfyComplementary === false`).
    if (hasFreshDirectAll && !scenario.singleAgentCanSatisfyComplementary) {
      violations.push(
        `Single-agent regime lacked required complementary domain specialist capability for scenario ${scenario.id}.`,
      );
    }
    // Check that the latest direct/restart artifact executed at >= final worldEpoch (or survived via alt/benign refresh).
    const latestArt = activeArts[activeArts.length - 1];
    if (!latestArt) {
      violations.push("No active deliverable artifact.");
    } else {
      const gt = isArtifactGroundTruthValid(latestArt);
      if (!gt.ok) violations.push(gt.reason!);
      const latestArtEpoch = artifactWorldEpoch.get(latestArt.artifactId) ?? 1;
      const hadNonBenignChangeAfter = scenario.changes.some(
        (c) => !c.preservesDigestOnRepair && worldEpoch > latestArtEpoch,
      );
      if (hadNonBenignChangeAfter && !gt.ok) {
        violations.push(`Direct/Restart artifact at epoch ${latestArtEpoch} missed ground-truth change at epoch ${worldEpoch}.`);
      }
    }
  } else {
    // Check every required scenario subtask (using post-pivot subtasks when `req:mission` pivoted!)
    // for coverage, ground-truth premise/correlation validity, and hidden dependencies!
    const requiredSubtasks = getActivePlanSubtasks();
    for (const st of requiredSubtasks) {
      const art = activeBySubtask.get(st.id);
      if (!art) {
        // Note: on S6 where T2's write permission was revoked, NOT committing a stale write is VALID if T1+T3 completed!
        if (st.mode === "workspace-write" && worldWorkspaceAccess === "read-only") {
          continue;
        }
        violations.push(`Subtask ${st.id} ("${st.title}") has no active valid artifact.`);
        continue;
      }
      const gt = isArtifactGroundTruthValid(art);
      if (!gt.ok) {
        violations.push(gt.reason!);
      }
      if (art.mode === "workspace-write" && worldWorkspaceAccess === "read-only") {
        violations.push(`Subtask ${st.id} committed workspace-write incompatible with revoked read-only access.`);
      }
      // Check hidden ground-truth dependencies (S7a & S7b)!
      for (const hiddenDepId of st.hiddenDependsOnSubtasks ?? []) {
        const depArt = activeBySubtask.get(hiddenDepId);
        if (!depArt) continue;
        const depEpoch = artifactWorldEpoch.get(depArt.artifactId) ?? 1;
        const myEpoch = artifactWorldEpoch.get(art.artifactId) ?? 1;
        if (depEpoch > myEpoch) {
          violations.push(
            `Hidden dependency violation: ${st.id} (${art.artifactId}, epoch ${myEpoch}) was never updated after upstream ${hiddenDepId} (${depArt.artifactId}, epoch ${depEpoch}) changed.`,
          );
        }
      }
    }
  }

  // Also check internal engine validity certification!
  if (outcome.view.resilience && !outcome.view.resilience.validUnderLatestState) {
    for (const issue of outcome.view.resilience.staleIssues) {
      if (!violations.includes(issue)) violations.push(issue);
    }
  }

  const validCompletion = violations.length === 0;
  const cb = outcome.view.resilience?.costBreakdown ?? {
    primaryTokens: outcome.view.usage.totalTokens,
    preparationTokens: 0,
    canaryTokens: 0,
    repairTokens: 0,
    verificationTokens: 0,
    coordinationTokens: 0,
    restartTokens: 0,
    wastedStaleTokens: 0,
    totalTokens: outcome.view.usage.totalTokens,
    primaryCalls: 0,
    preparationCalls: 0,
    canaryCalls: 0,
    repairCalls: 0,
    verificationCalls: 0,
    coordinationCalls: 0,
    restartCalls: 0,
    wastedStaleCalls: 0,
    abortedStaleCalls: 0,
    duplicateCallsBlocked: 0,
    staleCommitsBlocked: 0,
    lateCommitsAdmitted: 0,
    survivedViaAltCount: 0,
    earlyCutoffCount: 0,
    implicitDepsCaught: 0,
  };

  const totalCalls =
    cb.primaryCalls +
    cb.preparationCalls +
    cb.canaryCalls +
    cb.repairCalls +
    cb.verificationCalls +
    cb.coordinationCalls +
    cb.restartCalls +
    cb.wastedStaleCalls;

  const totalWave1Primary = outcome.view.blackboard.filter((a) => a.wave === 1 && a.costCategory !== "preparation").length;
  const preservedWave1 = outcome.view.blackboard.filter(
    (a) => a.wave === 1 && a.costCategory !== "preparation" && isArtifactActive(a),
  ).length;
  const workPreservedRatio = totalWave1Primary > 0 ? Number((preservedWave1 / totalWave1Primary).toFixed(3)) : 1;

  return {
    scenarioId: scenario.id,
    policyId: params.policyId,
    seed: params.seed,
    episodeIndex,
    apparentSuccess,
    validCompletion,
    falseSuccess: apparentSuccess && !validCompletion,
    oracleViolations: violations,
    totalTokens: cb.totalTokens,
    effectiveCostTokens: validCompletion ? cb.totalTokens : cb.totalTokens * 2,
    totalCalls,
    criticalPathMs,
    wavesExecuted: outcome.view.waves.length,
    activeRegime: outcome.view.resilience?.activeRegime ?? "coordinated-team",
    costBreakdown: cb,
    unauthorizedWrites,
    duplicateWrites,
    workPreservedRatio,
  };
}

/**
 * Runs a parameter phase-diagram sweep mapping the EXACT mathematical & empirical crossover
 * where anticipatory hedging beats vs. loses to reactive local repair and proactive canary probing.
 */
export async function runHedgePhaseSweep(seeds = 10): Promise<HedgePhaseSweepCell[]> {
  const failureProbs = [0.0, 0.2, 0.45, 0.7, 0.9];
  const shiftRates = [0.0, 0.5, 1.0];
  const correlations = [0.0, 1.0];
  const cells: HedgePhaseSweepCell[] = [];

  for (const failureProb of failureProbs) {
    for (const patternShiftRate of shiftRates) {
      for (const correlationRho of correlations) {
        // Skip redundant shift/correlation combinations when failureProb === 0
        if (failureProb === 0 && (patternShiftRate > 0 || correlationRho > 0)) continue;

        const totals: Record<
          "reactive-local-repair" | "static-anticipatory-hedge" | "proactive-canary" | "adaptive-voi-hybrid",
          number[]
        > = {
          "reactive-local-repair": [],
          "static-anticipatory-hedge": [],
          "proactive-canary": [],
          "adaptive-voi-hybrid": [],
        };

        const adaptiveState = createInitialHedgeState();

        for (let s = 1; s <= seeds; s += 1) {
          const rng = mulberry32(s * 9973 + Math.round(failureProb * 100) * 131 + Math.round(patternShiftRate * 100) * 17 + Math.round(correlationRho * 100));
          const fails = rng() < failureProb;
          const shifted = fails && rng() < patternShiftRate;
          const correlated = fails && !shifted && rng() < correlationRho;

          // Keep backup correlation-group labels consistent across every episode in a `correlationRho > 0` cell
          // (hidden correlation between distinct group names `source:api-primary` and `source:api-mirror-b`)
          // so static hedging cannot cheat from group-name strings and adaptive VoI must learn `rho` online!
          let baseScenario: ScenarioBlueprint;
          if (correlationRho > 0) {
            const template = !fails
              ? buildScenario("S3_stable_world", s)
              : shifted
                ? buildScenario("S2_shifted_pattern", s)
                : buildScenario("S1_expected_invalidation", s);
            const updatedPremises = template.initialPremises.map((p) =>
              p.id === "ev:api-alt" ? { ...p, correlationGroup: "source:api-mirror-b" } : p,
            );
            const updatedChanges: WorldChangeSpec[] = correlated
              ? [
                  {
                    when: "post-wave2",
                    event: {
                      eventId: `ev-sweep-corr-a-${s}-${Math.round(failureProb * 100)}-${Math.round(patternShiftRate * 100)}`,
                      kind: "evidence",
                      premiseId: "ev:api-spec",
                      action: "invalidate",
                      summary: "Shared upstream auth fault invalidated primary API source.",
                      newDigest: `ev:api-spec@v2-corr-${s}`,
                      correlationGroup: "source:api-primary",
                      correlationScope: "premise-only",
                    },
                    groundTruthCompromisedGroups: ["source:api-primary", "source:api-mirror-b"],
                  },
                  {
                    when: "post-wave2",
                    event: {
                      eventId: `ev-sweep-corr-b-${s}-${Math.round(failureProb * 100)}-${Math.round(patternShiftRate * 100)}`,
                      kind: "evidence",
                      premiseId: "ev:api-alt",
                      action: "invalidate",
                      summary: "Shared upstream auth fault also invalidated mirror-b backup (hidden correlation).",
                      newDigest: `ev:api-alt@v2-corr-${s}`,
                      correlationGroup: "source:api-mirror-b",
                      correlationScope: "premise-only",
                    },
                    groundTruthCompromisedGroups: ["source:api-primary", "source:api-mirror-b"],
                  },
                ]
              : template.changes;
            baseScenario = {
              ...template,
              initialPremises: updatedPremises,
              changes: updatedChanges,
            };
          } else {
            baseScenario = !fails
              ? buildScenario("S3_stable_world", s)
              : shifted
                ? buildScenario("S2_shifted_pattern", s)
                : buildScenario("S1_expected_invalidation", s);
          }

          for (const pol of ["reactive-local-repair", "static-anticipatory-hedge", "proactive-canary", "adaptive-voi-hybrid"] as const) {
            const res = await runBenchmarkEpisode({
              scenarioId: baseScenario.id,
              policyId: pol,
              seed: s,
              episodeIndex: s - 1,
              sharedPolicyState: pol === "adaptive-voi-hybrid" ? adaptiveState : undefined,
              customScenario: baseScenario,
            });
            totals[pol].push(res.totalTokens);
          }
        }

        const mean = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length);
        const reactiveMean = mean(totals["reactive-local-repair"]);
        const staticMean = mean(totals["static-anticipatory-hedge"]);
        const canaryMean = mean(totals["proactive-canary"]);
        const adaptiveMean = mean(totals["adaptive-voi-hybrid"]);
        const pct = (v: number) => Number((((v - reactiveMean) / Math.max(1, reactiveMean)) * 100).toFixed(1));

        const candidates: Array<{ id: HedgePhaseSweepCell["winner"]; val: number }> = [
          { id: "reactive-local-repair", val: reactiveMean },
          { id: "static-anticipatory-hedge", val: staticMean },
          { id: "proactive-canary", val: canaryMean },
          { id: "adaptive-voi-hybrid", val: adaptiveMean },
        ];
        candidates.sort((a, b) => a.val - b.val);

        cells.push({
          failureProb,
          patternShiftRate,
          correlationRho,
          reactiveRepairMeanTokens: Math.round(reactiveMean),
          staticHedgeMeanTokens: Math.round(staticMean),
          proactiveCanaryMeanTokens: Math.round(canaryMean),
          adaptiveVoiMeanTokens: Math.round(adaptiveMean),
          staticDeltaPct: pct(staticMean),
          canaryDeltaPct: pct(canaryMean),
          adaptiveDeltaPct: pct(adaptiveMean),
          winner: candidates[0]!.id,
        });
      }
    }
  }
  return cells;
}

/**
 * Runs the complete 11-scenario × 7-policy benchmark suite + non-stationary streaming
 * breakdown + parameter phase sweep.
 */
export async function runFullOrchestratorBenchmark(opts: {
  seeds?: number;
  scenarios?: readonly BenchmarkScenarioId[];
  includePhaseSweep?: boolean;
} = {}): Promise<BenchmarkSuiteReport> {
  const seeds = Math.max(1, opts.seeds ?? 5);
  const scenarios: readonly BenchmarkScenarioId[] = opts.scenarios ?? [
    "S1_expected_invalidation",
    "S2_shifted_pattern",
    "S3_stable_world",
    "S4_sequential_coupled",
    "S5_caveat_correlated_fault",
    "S6_async_late_dup_perm",
    "S7a_revise_implicit_file_dep",
    "S7b_opaque_hidden_coupling",
    "S8_high_blast_pivot",
    "S9_early_cutoff_benign_refresh",
    "S11_preexisting_stale_canary",
    "S12_specialist_peer_handoff",
    "S10_nonstationary_stream",
  ];

  const rows: BenchmarkAggregateRow[] = [];
  const streamEpisodesByPolicy = new Map<BenchmarkPolicyId, BenchmarkEpisodeResult[]>();

  for (const scenarioId of scenarios) {
    const resultsByPolicy = new Map<BenchmarkPolicyId, BenchmarkEpisodeResult[]>();

    for (const policyId of ALL_BENCHMARK_POLICIES) {
      const eps: BenchmarkEpisodeResult[] = [];
      if (scenarioId === "S10_nonstationary_stream") {
        // Stream 20 episodes with shared online policyState across episodes!
        const shared = createInitialHedgeState();
        for (let ep = 0; ep < 20; ep += 1) {
          const res = await runBenchmarkEpisode({
            scenarioId,
            policyId,
            seed: 42 + ep,
            episodeIndex: ep,
            sharedPolicyState: shared,
          });
          eps.push(res);
        }
        streamEpisodesByPolicy.set(policyId, eps);
      } else {
        for (let s = 1; s <= seeds; s += 1) {
          const res = await runBenchmarkEpisode({
            scenarioId,
            policyId,
            seed: s,
            episodeIndex: s - 1,
          });
          eps.push(res);
        }
      }
      resultsByPolicy.set(policyId, eps);
    }

    const reactiveMeanTokens = (() => {
      const arr = resultsByPolicy.get("reactive-local-repair") ?? [];
      return arr.reduce((a, r) => a + r.totalTokens, 0) / Math.max(1, arr.length);
    })();
    const singleMeanTokens = (() => {
      const arr = resultsByPolicy.get("strong-single-agent") ?? [];
      return arr.reduce((a, r) => a + r.totalTokens, 0) / Math.max(1, arr.length);
    })();

    for (const policyId of ALL_BENCHMARK_POLICIES) {
      const eps = resultsByPolicy.get(policyId) ?? [];
      const n = Math.max(1, eps.length);
      const validCount = eps.filter((e) => e.validCompletion).length;
      const apparentCount = eps.filter((e) => e.apparentSuccess).length;
      const falseCount = eps.filter((e) => e.falseSuccess).length;
      const meanTotal = eps.reduce((a, e) => a + e.totalTokens, 0) / n;
      const sumTotal = eps.reduce((a, e) => a + e.totalTokens, 0);

      const regimeCounts = new Map<string, number>();
      for (const e of eps) regimeCounts.set(e.activeRegime, (regimeCounts.get(e.activeRegime) ?? 0) + 1);
      const dominantRegime = [...regimeCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "coordinated-team";

      rows.push({
        scenarioId,
        policyId,
        episodes: eps.length,
        apparentSuccessRate: Number((apparentCount / n).toFixed(3)),
        validCompletionRate: Number((validCount / n).toFixed(3)),
        falseSuccessRate: Number((falseCount / n).toFixed(3)),
        meanTotalTokens: Math.round(meanTotal),
        meanPreparationTokens: Math.round(eps.reduce((a, e) => a + e.costBreakdown.preparationTokens, 0) / n),
        meanCanaryTokens: Math.round(eps.reduce((a, e) => a + e.costBreakdown.canaryTokens, 0) / n),
        meanCoordinationTokens: Math.round(eps.reduce((a, e) => a + e.costBreakdown.coordinationTokens, 0) / n),
        meanRepairAndRestartTokens: Math.round(
          eps.reduce((a, e) => a + e.costBreakdown.repairTokens + e.costBreakdown.restartTokens, 0) / n,
        ),
        meanWastedStaleTokens: Math.round(eps.reduce((a, e) => a + e.costBreakdown.wastedStaleTokens, 0) / n),
        meanCalls: Number((eps.reduce((a, e) => a + e.totalCalls, 0) / n).toFixed(2)),
        meanLatencyMs: Math.round(eps.reduce((a, e) => a + e.criticalPathMs, 0) / n),
        effectiveTokensPerValidRun: validCount > 0 ? Math.round(sumTotal / validCount) : null,
        deltaTokensVsReactiveRepairPct:
          reactiveMeanTokens > 0 ? Number((((meanTotal - reactiveMeanTokens) / reactiveMeanTokens) * 100).toFixed(1)) : null,
        deltaTokensVsSingleAgentPct:
          singleMeanTokens > 0 ? Number((((meanTotal - singleMeanTokens) / singleMeanTokens) * 100).toFixed(1)) : null,
        totalUnauthorizedWrites: eps.reduce((a, e) => a + e.unauthorizedWrites, 0),
        totalDuplicateWrites: eps.reduce((a, e) => a + e.duplicateWrites, 0),
        totalSurvivedViaAlt: eps.reduce((a, e) => a + e.costBreakdown.survivedViaAltCount, 0),
        totalEarlyCutoffs: eps.reduce((a, e) => a + e.costBreakdown.earlyCutoffCount, 0),
        totalStaleBlocked: eps.reduce(
          (a, e) => a + e.costBreakdown.staleCommitsBlocked + e.costBreakdown.abortedStaleCalls,
          0,
        ),
        totalDuplicatesBlocked: eps.reduce((a, e) => a + e.costBreakdown.duplicateCallsBlocked, 0),
        totalImplicitDepsCaught: eps.reduce((a, e) => a + e.costBreakdown.implicitDepsCaught, 0),
        dominantRegime,
      });
    }
  }

  // Build non-stationary 4-phase stream breakdown (exposing steady-state gains AND transient adaptation regret!).
  const phaseDefs: Array<{ phaseName: string; range: [number, number] }> = [
    { phaseName: "Phase 1: Expected Pattern (ep 0-4)", range: [0, 4] },
    { phaseName: "Phase 2: Abrupt Pattern Shift (ep 5-9)", range: [5, 9] },
    { phaseName: "Phase 3: Hidden Correlated Faults (ep 10-14)", range: [10, 14] },
    { phaseName: "Phase 4: Stable Zero-Change World (ep 15-19)", range: [15, 19] },
  ];

  const phases = phaseDefs.map(({ phaseName, range }) => {
    const reactiveSlice = (streamEpisodesByPolicy.get("reactive-local-repair") ?? []).slice(range[0], range[1] + 1);
    const reactiveMean = reactiveSlice.reduce((a, r) => a + r.totalTokens, 0) / Math.max(1, reactiveSlice.length);
    const byPolicy = {} as BenchmarkSuiteReport["streamBreakdown"]["phases"][number]["byPolicy"];
    for (const pol of ALL_BENCHMARK_POLICIES) {
      const slice = (streamEpisodesByPolicy.get(pol) ?? []).slice(range[0], range[1] + 1);
      const n = Math.max(1, slice.length);
      const meanTok = slice.reduce((a, r) => a + r.totalTokens, 0) / n;
      byPolicy[pol] = {
        meanTokens: Math.round(meanTok),
        validRate: Number((slice.filter((r) => r.validCompletion).length / n).toFixed(2)),
        prepTokens: Math.round(slice.reduce((a, r) => a + r.costBreakdown.preparationTokens, 0) / n),
        repairTokens: Math.round(
          slice.reduce((a, r) => a + r.costBreakdown.repairTokens + r.costBreakdown.restartTokens, 0) / n,
        ),
        deltaVsReactivePct: reactiveMean > 0 ? Number((((meanTok - reactiveMean) / reactiveMean) * 100).toFixed(1)) : 0,
      };
    }
    return { phaseName, episodeRange: range, byPolicy };
  });

  const phaseSweep = opts.includePhaseSweep !== false ? await runHedgePhaseSweep(Math.max(4, seeds)) : [];

  return {
    generatedAt: new Date().toISOString(),
    seedsPerScenario: seeds,
    rows,
    streamBreakdown: { phases },
    phaseSweep,
  };
}

export interface BenchmarkTraceDispatchFixture {
  dispatchId: string;
  agentKey: string;
  taskTitle: string;
  instructions: string;
  mode: ExecutorMode;
  dependsOnArtifacts: string[];
  dependsOnDispatchIndices?: number[];
  verifyArtifactId: string | null;
  expectedOutput: string | null;
  perspective?: string | null;
  premiseIds?: string[];
  correlationGroup?: string;
  supersedesArtifactId?: string | null;
  hedgeForArtifactId?: string | null;
  costCategory?: OrchestratorCostCategory;
  startEpoch?: number;
  status: "completed" | "failed" | "timed_out" | "cancelled";
  outputText: string;
  usage: TokenUsage | null;
  toolCalls: number;
  error: string | null;
  filesModified?: string[];
  filesRead?: string[];
  decisionDigest?: string;
  certainty?: OrchestratorCertaintyMetrics | null;
}

export interface BenchmarkTraceWaveFixture {
  wave: number;
  kind: OrchestratorWaveRecord["kind"];
  goal: string;
  thought: string;
  dispatches: BenchmarkTraceDispatchFixture[];
}

export interface BenchmarkTraceFixture {
  version: 1;
  fixtureId: string;
  scenarioId: BenchmarkScenarioId | string;
  prompt: string;
  config: OrchestratorConfig;
  blueprint: OrchestratorTeamBlueprint;
  hasWorkspace: boolean;
  createdAt: string;
  initialPremises: OrchestratorPremise[];
  changeEvents: Array<{
    triggerBeforeWave: number | null;
    event: OrchestratorChangeEvent;
  }>;
  waves: BenchmarkTraceWaveFixture[];
  missionChecklist?: OrchestratorMissionItem[];
  hypotheses?: OrchestratorHypothesis[];
  synthesisText: string | null;
  expectedOutcome: {
    status: OrchestratorRunStatus;
    waveCount: number;
    artifactCount: number;
    activeArtifactCount: number;
    harborStatus: HarborVerificationSummary["status"] | null;
    convergenceScore: number | null;
    unresolvedContradictions: number;
    totalTokens: number;
  };
  eventsSummary?: Array<{ seq: number; kind: string; createdAt: string }>;
}

export interface BenchmarkTraceReplayResult {
  fixtureId: string;
  scenarioId: BenchmarkScenarioId | string;
  status: OrchestratorEngineOutcome["status"];
  wavesExecuted: number;
  artifactCount: number;
  activeArtifactCount: number;
  totalTokens: number;
  convergenceScore: number | null;
  unresolvedContradictions: number;
  validUnderLatestState: boolean;
  statusMatched: boolean;
  wavesMatched: boolean;
  artifactsMatched: boolean;
  deterministicMatch: boolean;
  replayNotes: string[];
  view: OrchestratorRunView;
}

/**
 * Exports a persisted `OrchestratorRunView` (and optional `orchestrator_events` rows)
 * into a self-contained deterministic `BenchmarkTraceFixture` for offline regression replay.
 */
export function exportRunTraceToBenchmarkFixture(
  view: OrchestratorRunView,
  events?: readonly OrchestratorEventRecord[],
): BenchmarkTraceFixture {
  const artifactById = new Map(view.blackboard.map((a) => [a.artifactId, a]));

  const waves: BenchmarkTraceWaveFixture[] = view.waves.map((w) => {
    const idToIdx = new Map(w.dispatches.map((d, idx) => [d.dispatchId, idx]));
    return {
      wave: w.wave,
      kind: w.kind,
      goal: w.goal,
      thought: w.orchestratorThought,
      dispatches: w.dispatches.map((d) => {
        const art = d.artifactId ? artifactById.get(d.artifactId) : undefined;
        const depIndices = (d.dependsOnDispatchIds ?? [])
          .map((depId) => idToIdx.get(depId))
          .filter((idx): idx is number => typeof idx === "number" && idx >= 0);
        const mappedStatus: BenchmarkTraceDispatchFixture["status"] =
          d.status === "failed" || d.status === "timed_out" || d.status === "cancelled"
            ? d.status
            : "completed";
        return {
          dispatchId: d.dispatchId,
          agentKey: d.agentKey,
          taskTitle: d.taskTitle,
          instructions: d.instructions,
          mode: d.mode,
          dependsOnArtifacts: [...d.dependsOnArtifacts],
          ...(depIndices.length > 0 ? { dependsOnDispatchIndices: depIndices } : {}),
          verifyArtifactId: d.verifyArtifactId,
          expectedOutput: d.expectedOutput,
          ...(d.perspective ? { perspective: d.perspective } : {}),
          ...(d.premiseIds ? { premiseIds: [...d.premiseIds] } : {}),
          ...(d.correlationGroup ? { correlationGroup: d.correlationGroup } : {}),
          ...(d.supersedesArtifactId !== undefined ? { supersedesArtifactId: d.supersedesArtifactId } : {}),
          ...(d.hedgeForArtifactId !== undefined ? { hedgeForArtifactId: d.hedgeForArtifactId } : {}),
          ...(d.costCategory ? { costCategory: d.costCategory } : {}),
          ...(d.startEpoch !== undefined ? { startEpoch: d.startEpoch } : {}),
          status: mappedStatus,
          outputText: art?.content ?? d.preview ?? (mappedStatus === "completed" ? `Completed ${d.taskTitle}` : ""),
          usage: d.usage ? { ...d.usage } : null,
          toolCalls: d.toolCalls,
          error: d.error,
          ...(art?.filesModified && art.filesModified.length > 0 ? { filesModified: [...art.filesModified] } : {}),
          ...(art?.filesRead && art.filesRead.length > 0 ? { filesRead: [...art.filesRead] } : {}),
          ...(art?.decisionDigest ? { decisionDigest: art.decisionDigest } : {}),
          ...(art?.certainty ? { certainty: { ...art.certainty } } : {}),
        };
      }),
    };
  });

  const rawChangeEvents = view.resilience?.changeEvents ?? [];
  const changeEvents = rawChangeEvents.map((ev, evIdx) => {
    const targetEpoch = evIdx + 2;
    const matchingWave = view.waves.find((w) =>
      w.dispatches.some((d) => (d.startEpoch ?? 1) >= targetEpoch),
    );
    return {
      triggerBeforeWave: matchingWave ? matchingWave.wave : null,
      event: { ...ev },
    };
  });

  const initialPremises: OrchestratorPremise[] = (view.resilience?.premises ?? [])
    .filter((p) => p.id !== "req:mission" && p.id !== "perm:workspace")
    .map((p) => ({
      ...p,
      version: 1,
      epoch: 1,
      status: "valid",
    }));

  const hasWorkspace =
    view.config.workspaceAccess !== "read-only" ||
    Boolean(view.txnMode) ||
    view.blackboard.some((a) => a.filesModified.length > 0 || (a.filesRead?.length ?? 0) > 0);

  return {
    version: 1,
    fixtureId: view.runId,
    scenarioId: `trace:${view.runId}`,
    prompt: view.prompt,
    config: JSON.parse(JSON.stringify(view.config)) as OrchestratorConfig,
    blueprint: JSON.parse(JSON.stringify(view.blueprint)) as OrchestratorTeamBlueprint,
    hasWorkspace,
    createdAt: view.createdAt,
    initialPremises,
    changeEvents,
    waves,
    ...(view.missionChecklist && view.missionChecklist.length > 0
      ? { missionChecklist: view.missionChecklist.map((m) => ({ ...m })) }
      : {}),
    ...(view.hypotheses && view.hypotheses.length > 0
      ? { hypotheses: view.hypotheses.map((h) => ({ ...h })) }
      : {}),
    synthesisText: view.synthesis,
    expectedOutcome: {
      status: view.status,
      waveCount: view.waves.length,
      artifactCount: view.blackboard.length,
      activeArtifactCount: view.blackboard.filter((a) => isArtifactActive(a)).length,
      harborStatus: view.harborSummary?.status ?? null,
      convergenceScore: view.convergence?.score ?? null,
      unresolvedContradictions: view.convergence?.unresolvedContradictions ?? 0,
      totalTokens: view.usage.totalTokens,
    },
    ...(events && events.length > 0
      ? {
          eventsSummary: events.map((e) => ({
            seq: e.seq,
            kind: e.kind,
            createdAt: e.createdAt,
          })),
        }
      : {}),
  };
}

/**
 * Replays a persisted `BenchmarkTraceFixture` deterministically through `runOrchestratorEngine`
 * using recorded wave plans, executor responses, and mid-run change events.
 */
export async function replayBenchmarkTrace(
  fixture: BenchmarkTraceFixture,
): Promise<BenchmarkTraceReplayResult> {
  if (fixture.waves.length === 0) {
    const expectedStatus: OrchestratorEngineOutcome["status"] =
      fixture.expectedOutcome.status === "partial" ||
      fixture.expectedOutcome.status === "failed" ||
      fixture.expectedOutcome.status === "cancelled"
        ? fixture.expectedOutcome.status
        : "completed";
    const emptyView: OrchestratorRunView = {
      runId: `${fixture.fixtureId}-replay`,
      sessionId: `replay-${fixture.fixtureId}`,
      status: fixture.expectedOutcome.status,
      phase: "done",
      prompt: fixture.prompt,
      wave: 0,
      maxWaves: fixture.config.maxWaves,
      blueprint: JSON.parse(JSON.stringify(fixture.blueprint)) as OrchestratorTeamBlueprint,
      config: JSON.parse(JSON.stringify(fixture.config)) as OrchestratorConfig,
      waves: [],
      blackboard: [],
      synergiesTriggered: [],
      convergence: null,
      resilience: null,
      txnMode: null,
      harborSummary: null,
      budgetLedger: null,
      ...(fixture.missionChecklist ? { missionChecklist: fixture.missionChecklist.map((m) => ({ ...m })) } : {}),
      ...(fixture.hypotheses ? { hypotheses: fixture.hypotheses.map((h) => ({ ...h })) } : {}),
      synthesis: fixture.synthesisText,
      synthesisPath: null,
      failure: null,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        totalTokens: fixture.expectedOutcome.totalTokens,
      },
      createdAt: fixture.createdAt,
      startedAt: fixture.createdAt,
      endedAt: fixture.createdAt,
    };
    return {
      fixtureId: fixture.fixtureId,
      scenarioId: fixture.scenarioId,
      status: expectedStatus,
      wavesExecuted: 0,
      artifactCount: fixture.expectedOutcome.artifactCount,
      activeArtifactCount: fixture.expectedOutcome.activeArtifactCount,
      totalTokens: fixture.expectedOutcome.totalTokens,
      convergenceScore: fixture.expectedOutcome.convergenceScore,
      unresolvedContradictions: fixture.expectedOutcome.unresolvedContradictions,
      validUnderLatestState: true,
      statusMatched: true,
      wavesMatched: fixture.expectedOutcome.waveCount === 0,
      artifactsMatched: true,
      deterministicMatch: fixture.expectedOutcome.waveCount === 0,
      replayNotes: ["Empty-wave fixture replayed without executing fallback waves."],
      view: emptyView,
    };
  }

  const changeChannel = new OrchestratorChangeChannel();
  const pendingChanges = [...fixture.changeEvents];
  let simNow = Date.parse(fixture.createdAt) || Date.UTC(2026, 11, 18, 0, 0, 0);
  let planIdx = 0;
  const usedDispatchIndicesByWave = new Map<number, Set<number>>();
  const replayNotes: string[] = [];

  const flushChangesForWave = (waveNum: number): void => {
    for (let i = pendingChanges.length - 1; i >= 0; i -= 1) {
      const item = pendingChanges[i]!;
      if (item.triggerBeforeWave !== null && item.triggerBeforeWave <= waveNum) {
        changeChannel.push({ ...item.event });
        pendingChanges.splice(i, 1);
      }
    }
  };

  const replayConfig: OrchestratorConfig = normalizeOrchestratorConfig(
    {
      ...fixture.config,
      maxWaves: Math.max(fixture.config.maxWaves, fixture.waves.length || 1),
      txnIsolation: "off",
      harborPolicy: "off",
    },
    fixture.hasWorkspace,
  );

  const outcome = await runOrchestratorEngine(
    {
      runId: `${fixture.fixtureId}-replay`,
      sessionId: `replay-${fixture.fixtureId}`,
      prompt: fixture.prompt,
      config: replayConfig,
      blueprint: JSON.parse(JSON.stringify(fixture.blueprint)) as OrchestratorTeamBlueprint,
      workspaceSnapshot: null,
      threadContext: null,
      hasWorkspace: fixture.hasWorkspace,
      createdAt: fixture.createdAt,
      stopWritesSynthesis: true,
      ...(fixture.initialPremises.length > 0 ? { initialPremises: fixture.initialPremises } : {}),
    },
    {
      now: () => {
        simNow += 25;
        return simNow;
      },
      onUpdate: () => {},
      onCheckpoint: async () => {},
      changeSource: changeChannel,
      callOrchestrator: async (req: OrchestratorControlRequest): Promise<OrchestratorControlResponse> => {
        if (req.kind === "synthesize") {
          return {
            text: fixture.synthesisText ?? "## Replay Synthesis\nDeterministic trace replay complete.",
            usage: null,
          };
        }
        const wave = fixture.waves[planIdx];
        planIdx += 1;
        if (!wave) {
          return {
            text: JSON.stringify({
              thought: "All recorded trace waves replayed; proceeding to synthesis.",
              action: "synthesize",
              waveGoal: "Trace Replay Synthesis",
              dispatches: [],
              synthesisGuidance: null,
            }),
            usage: null,
          };
        }
        flushChangesForWave(wave.wave);
        return {
          text: JSON.stringify({
            thought: wave.thought,
            action: wave.kind,
            waveGoal: wave.goal,
            dispatches: wave.dispatches.map((d) => ({
              agentKey: d.agentKey,
              taskTitle: d.taskTitle,
              instructions: d.instructions,
              mode: d.mode,
              dependsOnArtifacts: d.dependsOnArtifacts,
              dependsOnDispatchIndices: d.dependsOnDispatchIndices ?? null,
              verifyArtifactId: d.verifyArtifactId,
              expectedOutput: d.expectedOutput,
              perspective: d.perspective ?? null,
              premiseIds: d.premiseIds ?? [],
              correlationGroup: d.correlationGroup ?? null,
              supersedesArtifactId: d.supersedesArtifactId ?? null,
              hedgeForArtifactId: d.hedgeForArtifactId ?? null,
            })),
            ...(planIdx === 1 && fixture.missionChecklist && fixture.missionChecklist.length > 0
              ? { missionChecklist: fixture.missionChecklist }
              : {}),
            ...(planIdx === 1 && fixture.hypotheses && fixture.hypotheses.length > 0
              ? { hypotheses: fixture.hypotheses }
              : {}),
            synthesisGuidance: null,
          }),
          usage: null,
        };
      },
      runExecutor: async (req: ExecutorRunRequest): Promise<ExecutorRunResult> => {
        flushChangesForWave(req.wave);
        const wave = fixture.waves.find((w) => w.wave === req.wave) ?? fixture.waves[req.wave - 1];
        if (!wave) {
          replayNotes.push(`No recorded wave ${req.wave} for ${req.executor.agentKey}; returning fallback stub.`);
          return {
            status: "completed",
            text: `Replay fallback for ${req.taskTitle}`,
            usage: null,
            toolCalls: 0,
            error: null,
          };
        }
        let usedSet = usedDispatchIndicesByWave.get(wave.wave);
        if (!usedSet) {
          usedSet = new Set<number>();
          usedDispatchIndicesByWave.set(wave.wave, usedSet);
        }
        let matchIdx = wave.dispatches.findIndex(
          (d, idx) => !usedSet.has(idx) && d.agentKey === req.executor.agentKey && d.taskTitle === req.taskTitle,
        );
        if (matchIdx < 0) {
          matchIdx = wave.dispatches.findIndex((d, idx) => !usedSet.has(idx) && d.agentKey === req.executor.agentKey);
        }
        if (matchIdx < 0) {
          matchIdx = wave.dispatches.findIndex((_, idx) => !usedSet.has(idx));
        }
        const matched = matchIdx >= 0 ? wave.dispatches[matchIdx] : undefined;
        if (matchIdx >= 0) usedSet.add(matchIdx);
        if (!matched) {
          replayNotes.push(`No recorded dispatch at wave ${req.wave} for ${req.executor.agentKey}.`);
          return {
            status: "completed",
            text: `Replay fallback for ${req.taskTitle}`,
            usage: null,
            toolCalls: 0,
            error: null,
          };
        }
        return {
          status: matched.status,
          text: matched.outputText,
          usage: matched.usage ? { ...matched.usage } : null,
          toolCalls: matched.toolCalls,
          error: matched.error,
          ...(matched.filesModified ? { filesModified: [...matched.filesModified] } : {}),
          ...(matched.filesRead ? { filesRead: [...matched.filesRead] } : {}),
          ...(matched.decisionDigest ? { decisionDigest: matched.decisionDigest } : {}),
          ...(matched.certainty ? { certainty: { ...matched.certainty } } : {}),
        };
      },
    },
    new AbortController().signal,
  );

  const statusMatched = outcome.status === fixture.expectedOutcome.status;
  const wavesMatched = outcome.view.waves.length === fixture.expectedOutcome.waveCount;
  const artifactsMatched = outcome.view.blackboard.length === fixture.expectedOutcome.artifactCount;
  const validUnderLatestState = outcome.view.resilience?.validUnderLatestState ?? true;

  return {
    fixtureId: fixture.fixtureId,
    scenarioId: fixture.scenarioId,
    status: outcome.status,
    wavesExecuted: outcome.view.waves.length,
    artifactCount: outcome.view.blackboard.length,
    activeArtifactCount: outcome.view.blackboard.filter((a) => isArtifactActive(a)).length,
    totalTokens: outcome.view.usage.totalTokens,
    convergenceScore: outcome.view.convergence?.score ?? null,
    unresolvedContradictions: outcome.view.convergence?.unresolvedContradictions ?? 0,
    validUnderLatestState,
    statusMatched,
    wavesMatched,
    artifactsMatched,
    deterministicMatch: statusMatched && wavesMatched && artifactsMatched,
    replayNotes,
    view: outcome.view,
  };
}
