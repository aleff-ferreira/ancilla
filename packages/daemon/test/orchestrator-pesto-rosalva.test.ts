import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CrossInhibitoryStoppingGuard,
  LyapunovProgressGuard,
  ORCHESTRATOR_VERDICT_JSON_SCHEMA,
  ORCHESTRATOR_WAVE_JSON_SCHEMA,
  ORTHOGONAL_MECHANISM_AXES,
  OrchestratorChangeChannel,
  OrchestratorTruthMaintenanceGraph,
  buildBlackboardArtifact,
  buildExecutorTaskPrompt,
  buildOrchestratorWaveJsonSchema,
  buildOrchestratorWavePrompt,
  buildSmartPresets,
  clipAtWordBoundary,
  compileTeamBlueprint,
  computeCompetencePosterior,
  computeConvergenceMetrics,
  evaluateSynthesisCoherence,
  exportRunTraceToBenchmarkFixture,
  inferAgentCapabilityProfile,
  inferCalibrationDomain,
  isIndependentVerification,
  isPlaceholderEvidenceValue,
  makeModelRefKey,
  normalizeOrchestratorConfig,
  parseWaveDecision,
  poolBlackboardClaims,
  refineBinaryRubricCriteria,
  replayBenchmarkTrace,
  resolveModelLineage,
  runOrchestratorEngine,
  sanitizeToolTraceLocator,
  selectBestHarborCandidate,
  type CompiledExecutorSpec,
  type ExecutorRunRequest,
  type HarborVerificationSummary,
  type OrchestratorArtifact,
  type OrchestratorCalibrationRecord,
  type OrchestratorCalibrationUpdate,
  type OrchestratorCatalogEntry,
  type OrchestratorControlRequest,
  type OrchestratorEventRecord,
  type OrchestratorHardwareInfo,
  type OrchestratorMissionItem,
  type OrchestratorPremise,
  type OrchestratorRunView,
} from "../src/index.js";

const HARDWARE_2X4090: OrchestratorHardwareInfo = {
  gpuCount: 2,
  totalGpuVramMiB: 49_128,
  gpus: [
    { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 1024, memoryTotalMiB: 24_564 },
    { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 1024, memoryTotalMiB: 24_564 },
  ],
};

function makeCatalogEntry(input: {
  providerId: OrchestratorCatalogEntry["providerId"];
  providerDisplayName?: string;
  accountId?: string | null;
  modelId: string;
  canonicalId?: string | null;
  displayLabel?: string;
  description?: string | null;
  locality?: OrchestratorCatalogEntry["locality"];
  contextLimit?: number | null;
  supportsTools?: boolean;
  isConversational?: boolean;
  hasVision?: boolean;
  estimatedVramMiB?: number | null;
  isMoe?: boolean;
}): OrchestratorCatalogEntry {
  const accountId = input.accountId ?? null;
  const locality = input.locality ?? (input.providerId === "api" ? "local" : "cloud");
  const profile = inferAgentCapabilityProfile({
    providerId: input.providerId,
    modelId: input.modelId,
    canonicalId: input.canonicalId ?? null,
    displayLabel: input.displayLabel ?? input.modelId,
    description: input.description ?? null,
    contextLimit: input.contextLimit ?? 128_000,
    supportsTools: input.supportsTools,
    isConversational: input.isConversational,
    hasVision: input.hasVision,
    estimatedVramMiB: input.estimatedVramMiB ?? null,
    isMoe: input.isMoe,
    locality,
  });
  return {
    refKey: makeModelRefKey(input.providerId, accountId, input.modelId),
    providerId: input.providerId,
    providerDisplayName: input.providerDisplayName ?? input.providerId.toUpperCase(),
    accountId,
    accountLabel: accountId ?? input.providerId.toUpperCase(),
    modelId: input.modelId,
    canonicalId: input.canonicalId ?? input.modelId,
    displayLabel: input.displayLabel ?? input.modelId,
    description: input.description ?? null,
    locality,
    available: true,
    unavailableReason: null,
    isCanonicalDuplicate: false,
    aliasFor: null,
    profile,
  };
}

function makeDefaultCatalog(): OrchestratorCatalogEntry[] {
  return [
    makeCatalogEntry({ providerId: "muse", modelId: "muse-wonder-1.0", displayLabel: "Wonder 1.0", locality: "cloud" }),
    makeCatalogEntry({ providerId: "codex", modelId: "gpt-6.2-astra", displayLabel: "Astra 6.2", locality: "cloud" }),
    makeCatalogEntry({ providerId: "claude", modelId: "claude-sonnet-4", displayLabel: "Sonnet 4", locality: "cloud" }),
    makeCatalogEntry({
      providerId: "api",
      accountId: "local",
      modelId: "qwen4",
      canonicalId: "qwen4-35b-a3b",
      displayLabel: "Qwen4",
      locality: "local",
      estimatedVramMiB: 22_000,
    }),
    makeCatalogEntry({
      providerId: "api",
      accountId: "local",
      modelId: "pesto-27b",
      canonicalId: "qwen3.6-27b-pesto",
      displayLabel: "PeSTO 27B",
      locality: "local",
      estimatedVramMiB: 17_000,
    }),
    makeCatalogEntry({
      providerId: "api",
      accountId: "local",
      modelId: "medgemma-27b",
      displayLabel: "MedGemma",
      locality: "local",
      hasVision: true,
      supportsTools: true,
      estimatedVramMiB: 17_000,
    }),
  ];
}

function buildTeam(overrides: {
  executors?: Array<{
    agentKey?: string;
    providerId: OrchestratorCatalogEntry["providerId"];
    accountId?: string | null;
    modelId: string;
    role?: string;
    executionMode?: "read-only" | "workspace-write" | "pure-inference" | "visual";
  }>;
  strategy?: "adaptive" | "emergent-convergence" | "repair-aware" | "parallel-consensus" | "pipeline-verify" | "fast-delegate";
  verificationPolicy?: "auto" | "strict" | "off";
  workspaceAccess?: "read-only" | "workspace-write" | "full";
  maxWaves?: number;
  maxParallel?: number;
  catalog?: OrchestratorCatalogEntry[];
} = {}) {
  const catalog = overrides.catalog ?? makeDefaultCatalog();
  const config = normalizeOrchestratorConfig(
    {
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
      executors: (overrides.executors ?? [
        { providerId: "codex", modelId: "gpt-6.2-astra", role: "Builder", executionMode: "workspace-write" },
        { providerId: "claude", modelId: "claude-sonnet-4", role: "Critic", executionMode: "read-only" },
      ]).map((e, i) => ({
        agentKey: e.agentKey ?? `exec_${i + 1}`,
        providerId: e.providerId,
        accountId: e.accountId ?? null,
        modelId: e.modelId,
        role: e.role,
        executionMode: e.executionMode,
      })),
      strategy: overrides.strategy ?? "adaptive",
      verificationPolicy: overrides.verificationPolicy ?? "strict",
      workspaceAccess: overrides.workspaceAccess ?? "workspace-write",
      maxWaves: overrides.maxWaves ?? 6,
      maxParallel: overrides.maxParallel ?? 4,
      txnIsolation: "off",
      harborPolicy: "off",
    },
    (overrides.workspaceAccess ?? "workspace-write") !== "read-only",
  );
  const blueprint = compileTeamBlueprint({
    orchestrator: config.orchestrator,
    executors: config.executors,
    catalog,
    hardware: HARDWARE_2X4090,
    strategy: config.strategy,
    workspaceAccess: config.workspaceAccess,
  });
  return { config, blueprint, catalog };
}

function checkOpenAiStrictSchema(node: Record<string, unknown>, path = "$"): string[] {
  const issues: string[] = [];
  if (node["type"] === "object") {
    if (node["additionalProperties"] !== false) {
      issues.push(`${path}: missing additionalProperties: false`);
    }
    if (node["properties"] && typeof node["properties"] === "object") {
      const req = new Set(Array.isArray(node["required"]) ? (node["required"] as string[]) : []);
      for (const [k, v] of Object.entries(node["properties"] as Record<string, Record<string, unknown>>)) {
        if (!req.has(k)) issues.push(`${path}.${k}: missing from required[]`);
        issues.push(...checkOpenAiStrictSchema(v, `${path}.${k}`));
      }
    }
  }
  if (node["type"] === "array" && node["items"] && typeof node["items"] === "object") {
    issues.push(...checkOpenAiStrictSchema(node["items"] as Record<string, unknown>, `${path}[]`));
  }
  return issues;
}

function makeHarbor(overrides: Partial<HarborVerificationSummary> = {}): HarborVerificationSummary {
  return {
    id: overrides.id ?? "hb-1",
    stage: overrides.stage ?? "E_strict",
    status: overrides.status ?? "passed",
    isolationTier: overrides.isolationTier ?? "tier-a",
    exitCode: overrides.exitCode ?? 0,
    executedTests: overrides.executedTests ?? 10,
    passedTests: overrides.passedTests ?? 10,
    baselineTests: overrides.baselineTests ?? 10,
    tamperedPaths: overrides.tamperedPaths ?? [],
    hostEscapeDetected: overrides.hostEscapeDetected ?? false,
    durationMs: overrides.durationMs ?? 50,
    command: overrides.command ?? ["npm", "test"],
    digest: overrides.digest ?? "digest-hb-1",
    ...(overrides.objectiveScore !== undefined ? { objectiveScore: overrides.objectiveScore } : {}),
    ...(overrides.metricDelta !== undefined ? { metricDelta: overrides.metricDelta } : {}),
  };
}

function makePremise(id: string, group: string, overrides: Partial<OrchestratorPremise> = {}): OrchestratorPremise {
  return {
    id,
    kind: "evidence",
    label: id,
    version: 1,
    epoch: 1,
    status: "valid",
    digest: `${id}@v1`,
    correlationGroup: group,
    updatedAt: "2026-12-18T12:00:00.000Z",
    ...overrides,
  };
}

describe("PeSTO P0–P3 & Rosalva Acceptance & Regression Tests", () => {
  describe("P0: Intra-wave DAG, refinement superseding, and verifier token attribution", () => {
    it("P0.1: enforces strict schema compliance for dependsOnDispatchIndices, documents it in wave prompt, and executes [0] -> [1] DAG in a single wave", async () => {
      const { config, blueprint } = buildTeam();
      const waveSchema = buildOrchestratorWaveJsonSchema(blueprint.executors);
      assert.deepEqual(checkOpenAiStrictSchema(ORCHESTRATOR_WAVE_JSON_SCHEMA as unknown as Record<string, unknown>), []);
      assert.deepEqual(checkOpenAiStrictSchema(waveSchema), []);

      const dispatchProps = ORCHESTRATOR_WAVE_JSON_SCHEMA.properties.dispatches.items.properties;
      assert.ok("dependsOnDispatchIndices" in dispatchProps);
      assert.ok(ORCHESTRATOR_WAVE_JSON_SCHEMA.properties.dispatches.items.required.includes("dependsOnDispatchIndices"));

      const wavePrompt = buildOrchestratorWavePrompt({
        blueprint,
        config,
        objective: "Analyze data then implement fix sequentially inside Wave 1",
        waveNumber: 1,
        maxWaves: 4,
        waves: [],
        blackboard: [],
        workspaceSnapshot: null,
        threadContext: null,
        hasVerified: false,
      });
      assert.match(wavePrompt, /"dependsOnDispatchIndices":\s*null/);
      assert.match(wavePrompt, /dependsOnDispatchIndices.*0-based/i);

      // parseWaveDecision accepts both null and [0]
      const parsed = parseWaveDecision(
        JSON.stringify({
          thought: "Chain step 1 after step 0 within Wave 1.",
          action: "dispatch",
          waveGoal: "Intra-wave DAG",
          dispatches: [
            {
              agentKey: "exec_1",
              taskTitle: "Step 0 Inspect",
              instructions: "Inspect module",
              mode: "read-only",
              dependsOnArtifacts: [],
              dependsOnDispatchIndices: null,
              verifyArtifactId: null,
              expectedOutput: "Findings",
              perspective: "data-invariant/schema",
              premiseIds: ["req:mission"],
              correlationGroup: null,
              supersedesArtifactId: null,
              hedgeForArtifactId: null,
            },
            {
              agentKey: "exec_2",
              taskTitle: "Step 1 Implement",
              instructions: "Implement based on Step 0",
              mode: "read-only",
              dependsOnArtifacts: [],
              dependsOnDispatchIndices: [0],
              verifyArtifactId: null,
              expectedOutput: "Patch notes",
              perspective: "concurrency/state-machine",
              premiseIds: ["req:mission"],
              correlationGroup: null,
              supersedesArtifactId: null,
              hedgeForArtifactId: null,
            },
          ],
        }),
        { executors: blueprint.executors, knownArtifactIds: new Set(), workspaceAccess: "workspace-write", maxDispatches: 4 },
      );
      assert.equal(parsed.ok, true);
      if (parsed.ok) {
        assert.equal(parsed.value.dispatches[0]!.dependsOnDispatchIndices, undefined);
        assert.deepEqual(parsed.value.dispatches[1]!.dependsOnDispatchIndices, [0]);
      }

      // End-to-end execution order & hydrated A1 artifact visibility in Step 1
      const timeline: string[] = [];
      let step1SawA1 = false;
      let wavePlanCalls = 0;
      let tick = 1_766_000_000_000;

      const outcome = await runOrchestratorEngine(
        {
          runId: "run-p01-dag",
          sessionId: "sess-p01",
          prompt: "Inspect and fix in one wave",
          config: { ...config, verificationPolicy: "off", maxWaves: 3 },
          blueprint,
          workspaceSnapshot: null,
          threadContext: null,
          hasWorkspace: true,
          stopWritesSynthesis: true,
          createdAt: new Date(tick).toISOString(),
        },
        {
          now: () => {
            tick += 20;
            return tick;
          },
          onUpdate: () => {},
          onCheckpoint: async () => {},
          callOrchestrator: async (req: OrchestratorControlRequest) => {
            if (req.kind === "synthesize") {
              return { text: "## Synthesis\nIntra-wave DAG succeeded with A1 and A2.", usage: null };
            }
            wavePlanCalls += 1;
            if (wavePlanCalls === 1) {
              return {
                text: JSON.stringify({
                  thought: "Run Step 0 then Step 1 in Wave 1.",
                  action: "dispatch",
                  waveGoal: "Sequential DAG Wave",
                  dispatches: [
                    {
                      agentKey: "exec_1",
                      taskTitle: "Step 0 Inspect",
                      instructions: "Inspect src/core.ts",
                      mode: "read-only",
                      dependsOnArtifacts: [],
                      dependsOnDispatchIndices: null,
                      verifyArtifactId: null,
                      expectedOutput: "Findings",
                      perspective: "data-invariant/schema",
                      premiseIds: ["req:mission"],
                      correlationGroup: null,
                      supersedesArtifactId: null,
                      hedgeForArtifactId: null,
                    },
                    {
                      agentKey: "exec_2",
                      taskTitle: "Step 1 Downstream",
                      instructions: "Use Step 0 artifact",
                      mode: "read-only",
                      dependsOnArtifacts: [],
                      dependsOnDispatchIndices: [0],
                      verifyArtifactId: null,
                      expectedOutput: "Resolution",
                      perspective: "concurrency/state-machine",
                      premiseIds: ["req:mission"],
                      correlationGroup: null,
                      supersedesArtifactId: null,
                      hedgeForArtifactId: null,
                    },
                  ],
                  missionChecklist: [],
                  hypotheses: [],
                  convergenceAssessment: null,
                  synthesisGuidance: null,
                }),
                usage: null,
              };
            }
            return {
              text: JSON.stringify({
                thought: "Done.",
                action: "synthesize",
                waveGoal: "Synthesize",
                dispatches: [],
                missionChecklist: [],
                hypotheses: [],
                convergenceAssessment: "Complete",
                synthesisGuidance: null,
              }),
              usage: null,
            };
          },
          runExecutor: async (req: ExecutorRunRequest) => {
            timeline.push(`start:${req.taskTitle}`);
            if (req.taskTitle.startsWith("Step 0")) {
              await new Promise((r) => setTimeout(r, 25));
              timeline.push(`end:${req.taskTitle}`);
              return {
                status: "completed",
                text: "### Key Findings\n- Root bug is missing guard in src/core.ts:42.\nConfidence: high",
                usage: { inputTokens: 100, outputTokens: 40, cachedInputTokens: 0, totalTokens: 140 },
                toolCalls: 1,
                error: null,
              };
            }
            step1SawA1 = req.prompt.includes("A1") && req.prompt.includes("missing guard in src/core.ts:42");
            timeline.push(`end:${req.taskTitle}`);
            return {
              status: "completed",
              text: "### Key Findings\n- Verified guard fix plan from A1.\nConfidence: high",
              usage: { inputTokens: 80, outputTokens: 30, cachedInputTokens: 0, totalTokens: 110 },
              toolCalls: 1,
              error: null,
            };
          },
        },
        new AbortController().signal,
      );

      assert.equal(outcome.status, "completed");
      assert.deepEqual(timeline, [
        "start:Step 0 Inspect",
        "end:Step 0 Inspect",
        "start:Step 1 Downstream",
        "end:Step 1 Downstream",
      ]);
      assert.equal(step1SawA1, true, "downstream DAG dispatch must hydrate upstream artifact A1");
      assert.equal(outcome.view.waves[0]!.dispatches[1]!.dependsOnDispatchIds?.length, 1);
    });

    it("P0.2 & P0.3: buildAutoRefinementDecision sets supersedesArtifactId to retire flawed artifacts, and verifier records target author tokens", async () => {
      const { config, blueprint } = buildTeam({
        strategy: "adaptive",
        verificationPolicy: "strict",
        maxWaves: 6,
      });

      const recordedCalibrations: OrchestratorCalibrationUpdate[] = [];
      let tick = 1_766_001_000_000;
      let planRound = 0;

      const outcome = await runOrchestratorEngine(
        {
          runId: "run-p02-p03",
          sessionId: "sess-p02-p03",
          prompt: "Implement parser fix and verify",
          config,
          blueprint,
          workspaceSnapshot: null,
          threadContext: null,
          hasWorkspace: true,
          stopWritesSynthesis: true,
          createdAt: new Date(tick).toISOString(),
        },
        {
          now: () => {
            tick += 25;
            return tick;
          },
          onUpdate: () => {},
          onCheckpoint: async () => {},
          recordCalibration: (u) => recordedCalibrations.push(u),
          callOrchestrator: async (req) => {
            if (req.kind === "synthesize") {
              return { text: "## Synthesis\nRefined solution verified cleanly without legacy stale claims.", usage: null };
            }
            planRound += 1;
            if (planRound === 1) {
              return {
                text: JSON.stringify({
                  thought: "Wave 1 initial build and independent audit setup.",
                  action: "dispatch",
                  waveGoal: "Initial Implementation",
                  dispatches: [
                    {
                      agentKey: "exec_1",
                      taskTitle: "Implement fix",
                      instructions: "Fix parser edge case",
                      mode: "read-only",
                      dependsOnArtifacts: [],
                      dependsOnDispatchIndices: null,
                      verifyArtifactId: null,
                      expectedOutput: "Findings",
                      perspective: "data-invariant/schema",
                      premiseIds: ["req:mission"],
                      correlationGroup: null,
                      supersedesArtifactId: null,
                      hedgeForArtifactId: null,
                    },
                  ],
                  missionChecklist: [],
                  hypotheses: [],
                  convergenceAssessment: null,
                  synthesisGuidance: null,
                }),
                usage: null,
              };
            }
            if (planRound === 2) {
              return {
                text: JSON.stringify({
                  thought: "Verify A1 independently.",
                  action: "verify",
                  waveGoal: "Verify A1",
                  dispatches: [
                    {
                      agentKey: "exec_2",
                      taskTitle: "Verify A1",
                      instructions: "Audit A1",
                      mode: "read-only",
                      dependsOnArtifacts: ["A1"],
                      dependsOnDispatchIndices: null,
                      verifyArtifactId: "A1",
                      expectedOutput: "Verdict",
                      perspective: "adversarial",
                      premiseIds: ["req:mission"],
                      correlationGroup: null,
                      supersedesArtifactId: null,
                      hedgeForArtifactId: null,
                    },
                  ],
                  missionChecklist: [],
                  hypotheses: [],
                  convergenceAssessment: null,
                  synthesisGuidance: null,
                }),
                usage: null,
              };
            }
            return {
              text: JSON.stringify({
                thought: "Attempt synthesis (auto-refine should intercept unresolved issues-found).",
                action: "synthesize",
                waveGoal: "Synthesize",
                dispatches: [],
                missionChecklist: [],
                hypotheses: [],
                convergenceAssessment: null,
                synthesisGuidance: null,
              }),
              usage: null,
            };
          },
          runExecutor: async (req) => {
            const verifyTarget = /Candidate Artifact (A\d+)/i.exec(req.prompt)?.[1] ?? null;
            if (verifyTarget === "A1") {
              // Verifier uses 999 tokens, distinct from A1's 432 tokens!
              return {
                status: "completed",
                text: JSON.stringify({
                  verdict: "issues-found",
                  rationale: "A1 overlooked empty-input boundary.",
                  keyFindings: ["Missing empty-input guard in src/parser.ts:10"],
                  counterexamples: ["Empty string throws RangeError"],
                  confidence: "high",
                  criterionResults: null,
                }),
                usage: { inputTokens: 700, outputTokens: 299, cachedInputTokens: 0, totalTokens: 999 },
                toolCalls: 1,
                error: null,
              };
            }
            if (verifyTarget) {
              return {
                status: "completed",
                text: JSON.stringify({
                  verdict: "verified",
                  rationale: "Refined fix handles empty input cleanly.",
                  keyFindings: ["Empty-input guard confirmed in src/parser.ts:10"],
                  counterexamples: [],
                  confidence: "high",
                  criterionResults: null,
                }),
                usage: { inputTokens: 500, outputTokens: 150, cachedInputTokens: 0, totalTokens: 650 },
                toolCalls: 1,
                error: null,
              };
            }
            if (req.wave >= 3) {
              return {
                status: "completed",
                text: "### Key Findings\n- Added empty-input boundary guard in src/parser.ts:10.\nConfidence: high",
                usage: { inputTokens: 300, outputTokens: 100, cachedInputTokens: 0, totalTokens: 400 },
                toolCalls: 1,
                error: null,
              };
            }
            return {
              status: "completed",
              text: "### Key Findings\n- Flawed legacy claim: parser skips validation altogether.\nConfidence: high",
              usage: { inputTokens: 300, outputTokens: 132, cachedInputTokens: 0, totalTokens: 432 },
              toolCalls: 1,
              error: null,
            };
          },
        },
        new AbortController().signal,
      );

      assert.equal(outcome.status, "completed");

      // P0.2: Original flawed A1 must be marked superseded by the auto-refinement wave, and excluded from poolBlackboardClaims
      const a1 = outcome.view.blackboard.find((a) => a.artifactId === "A1");
      assert.ok(a1);
      assert.equal(a1.validityState, "superseded");
      const refineWave = outcome.view.waves.find((w) => w.kind === "refine");
      assert.ok(refineWave);
      assert.equal(refineWave.dispatches[0]!.supersedesArtifactId, "A1");

      const pool = poolBlackboardClaims({ blackboard: outcome.view.blackboard });
      const pooledText = [
        ...pool.clusters.map((c) => c.canonicalStatement),
        ...pool.unsharedEvidence.map((u) => u.summary),
      ].join("\n");
      assert.equal(pooledText.includes("Flawed legacy claim"), false, "superseded A1 must not pollute active claim pool");

      // P0.3: Calibration outcome recorded when A2 verified A1 must attribute A1 author's 432 tokens (NOT verifier's 999 tokens)
      const astraCalibUpdates = recordedCalibrations.filter((u) => u.key.startsWith("codex::gpt-6.2-astra::"));
      assert.ok(astraCalibUpdates.length >= 2);
      assert.ok(
        astraCalibUpdates.some((u) => u.passed === false && u.tokens === 432),
        `Expected target author token attribution (432), got: ${JSON.stringify(astraCalibUpdates)}`,
      );
      assert.equal(
        astraCalibUpdates.some((u) => u.tokens === 999),
        false,
        "Verifier's own callTokens (999) must NEVER be attributed to the target author",
      );
    });
  });

  describe("Rosalva R1: Dependency audit, repair-loop cap, Verify 0% carry-over, and spatial grounding", () => {
    it("auditImplicitDependencies ignores superseded A\\d+ ancestors and justified dependencies while catching unlinked stale references", () => {
      const { blueprint } = buildTeam();
      const tm = new OrchestratorTruthMaintenanceGraph({
        workspaceAccess: "workspace-write",
        correlationAware: true,
        dependencyAudit: true,
        epochFencing: true,
        initialPremises: [makePremise("ev:spec", "domain:spec")],
        createdAt: "2026-12-18T12:00:00.000Z",
      });

      const a1 = buildBlackboardArtifact({
        artifactId: "A1",
        wave: 1,
        dispatchId: "d1",
        executor: blueprint.executors[0]!,
        mode: "read-only",
        taskTitle: "Initial draft",
        rawText: "### Key Findings\n- Initial design draft.\nConfidence: medium",
        verifyArtifactId: null,
        createdAt: "2026-12-18T12:00:01.000Z",
      });
      tm.registerArtifact(a1, {
        premiseIds: ["ev:spec"],
        premiseSnapshot: { "ev:spec": 1 },
        dependsOnArtifacts: [],
        correlationGroups: ["domain:spec"],
        actionFingerprint: "fp-a1",
        timestamp: "2026-12-18T12:00:01.000Z",
      });

      const a2 = buildBlackboardArtifact({
        artifactId: "A2",
        wave: 1,
        dispatchId: "d2",
        executor: blueprint.executors[1]!,
        mode: "read-only",
        taskTitle: "Unlinked sibling",
        rawText: "### Key Findings\n- Builds on A1 without formal dependency link.\nConfidence: medium",
        verifyArtifactId: null,
        createdAt: "2026-12-18T12:00:02.000Z",
      });
      tm.registerArtifact(a2, {
        premiseIds: ["req:mission"],
        premiseSnapshot: { "req:mission": 1 },
        dependsOnArtifacts: [],
        correlationGroups: ["family:claude"],
        actionFingerprint: "fp-a2",
        timestamp: "2026-12-18T12:00:02.000Z",
      });

      tm.applyChangeEvent({
        eventId: "ev-change-1",
        kind: "evidence",
        premiseId: "ev:spec",
        action: "update",
        summary: "Spec updated",
        timestamp: "2026-12-18T12:00:03.000Z",
      });

      // Repair A1 -> A3 (superseding A1)
      const a3 = buildBlackboardArtifact({
        artifactId: "A3",
        wave: 2,
        dispatchId: "d3",
        executor: blueprint.executors[0]!,
        mode: "read-only",
        taskTitle: "Repaired A1",
        rawText: "### Key Findings\n- Repaired A1 under epoch 2.\nConfidence: high",
        verifyArtifactId: null,
        createdAt: "2026-12-18T12:00:04.000Z",
      });
      a3.supersedesArtifactId = "A1";
      tm.registerArtifact(a3, {
        premiseIds: ["ev:spec"],
        premiseSnapshot: { "ev:spec": 2 },
        dependsOnArtifacts: [],
        correlationGroups: ["domain:spec"],
        actionFingerprint: "fp-a3",
        costCategory: "repair",
        timestamp: "2026-12-18T12:00:04.000Z",
      });
      tm.evaluateRepairEarlyCutoff("A1", a3, "2026-12-18T12:00:04.000Z");

      // A4 explicitly supersedes A3 (grandparent A1), and A5 explicitly justifies via A3 while mentioning A1 in prose
      const a4 = buildBlackboardArtifact({
        artifactId: "A4",
        wave: 3,
        dispatchId: "d4",
        executor: blueprint.executors[0]!,
        mode: "read-only",
        taskTitle: "Descendant refinement",
        rawText: "### Key Findings\n- Refined A3 (which replaced A1).\nConfidence: high",
        verifyArtifactId: null,
        createdAt: "2026-12-18T12:00:05.000Z",
      });
      a4.supersedesArtifactId = "A3";
      tm.registerArtifact(a4, {
        premiseIds: ["ev:spec"],
        premiseSnapshot: { "ev:spec": 2 },
        dependsOnArtifacts: ["A3"],
        correlationGroups: ["domain:spec"],
        actionFingerprint: "fp-a4",
        timestamp: "2026-12-18T12:00:05.000Z",
      });
      tm.evaluateRepairEarlyCutoff("A3", a4, "2026-12-18T12:00:05.000Z");

      const a5 = buildBlackboardArtifact({
        artifactId: "A5",
        wave: 3,
        dispatchId: "d5",
        executor: blueprint.executors[1]!,
        mode: "read-only",
        taskTitle: "Justified downstream sibling",
        rawText: "### Key Findings\n- Integrates repaired A3 replacing A1.\nConfidence: high",
        verifyArtifactId: null,
        createdAt: "2026-12-18T12:00:06.000Z",
      });
      tm.registerArtifact(a5, {
        premiseIds: ["ev:spec"],
        premiseSnapshot: { "ev:spec": 2 },
        dependsOnArtifacts: ["A3"],
        correlationGroups: ["family:claude"],
        actionFingerprint: "fp-a5",
        timestamp: "2026-12-18T12:00:06.000Z",
      });

      const audit = tm.auditImplicitDependencies(["A3", "A4"], "2026-12-18T12:00:07.000Z");
      assert.equal(audit.caughtArtifactIds.includes("A4"), false, "descendant referencing superseded ancestor A1 must not be invalidated");
      assert.equal(audit.caughtArtifactIds.includes("A5"), false, "justified sibling referencing superseded source A1 must not be invalidated");
      assert.equal(audit.caughtArtifactIds.includes("A2"), true, "unlinked epoch-1 artifact mentioning superseded A1 must still be caught");
    });

    it("caps per-root-lineage auto-refinements at <= 2 per epoch and terminates cleanly as partial with partialReason", async () => {
      const { config, blueprint } = buildTeam({
        strategy: "adaptive",
        verificationPolicy: "strict",
        maxWaves: 10,
      });

      let tick = 1_766_002_000_000;
      let planCalls = 0;

      const outcome = await runOrchestratorEngine(
        {
          runId: "run-r1-cap",
          sessionId: "sess-r1-cap",
          prompt: "Investigate persistently contested artifact",
          config,
          blueprint,
          workspaceSnapshot: null,
          threadContext: null,
          hasWorkspace: true,
          stopWritesSynthesis: true,
          createdAt: new Date(tick).toISOString(),
        },
        {
          now: () => {
            tick += 20;
            return tick;
          },
          onUpdate: () => {},
          onCheckpoint: async () => {},
          callOrchestrator: async (req) => {
            if (req.kind === "synthesize") {
              return { text: "## Synthesis\nPartial synthesis after lineage repair cap.", usage: null };
            }
            planCalls += 1;
            if (planCalls === 1) {
              return {
                text: JSON.stringify({
                  thought: "Initial exploration",
                  action: "dispatch",
                  waveGoal: "Initial",
                  dispatches: [
                    {
                      agentKey: "exec_1",
                      taskTitle: "Initial hypothesis",
                      instructions: "Analyze root problem",
                      mode: "read-only",
                      dependsOnArtifacts: [],
                      dependsOnDispatchIndices: null,
                      verifyArtifactId: null,
                      expectedOutput: "Findings",
                      perspective: "data-invariant/schema",
                      premiseIds: ["req:mission"],
                      correlationGroup: null,
                      supersedesArtifactId: null,
                      hedgeForArtifactId: null,
                    },
                  ],
                  missionChecklist: [],
                  hypotheses: [],
                  convergenceAssessment: null,
                  synthesisGuidance: null,
                }),
                usage: null,
              };
            }
            return {
              text: JSON.stringify({
                thought: "Try synthesize",
                action: "synthesize",
                waveGoal: "Synthesize",
                dispatches: [],
                missionChecklist: [],
                hypotheses: [],
                convergenceAssessment: null,
                synthesisGuidance: null,
              }),
              usage: null,
            };
          },
          runExecutor: async (req) => {
            const verifyTarget = /Candidate Artifact (A\d+)/i.exec(req.prompt)?.[1] ?? null;
            if (verifyTarget) {
              return {
                status: "completed",
                text: JSON.stringify({
                  verdict: "issues-found",
                  rationale: `Actionable defect persists for ${verifyTarget}`,
                  keyFindings: [`Unresolved defect on ${verifyTarget}`],
                  counterexamples: [`Fails invariant on ${verifyTarget}`],
                  confidence: "high",
                  criterionResults: null,
                }),
                usage: { inputTokens: 50, outputTokens: 25, cachedInputTokens: 0, totalTokens: 75 },
                toolCalls: 1,
                error: null,
              };
            }
            return {
              status: "completed",
              text: `### Key Findings\n- Attempted claim in wave ${req.wave}.\nConfidence: medium`,
              usage: { inputTokens: 60, outputTokens: 30, cachedInputTokens: 0, totalTokens: 90 },
              toolCalls: 1,
              error: null,
            };
          },
        },
        new AbortController().signal,
      );

      assert.equal(outcome.status, "partial");
      assert.ok(outcome.view.failure && /Auto-repair\/refinement cap reached for lineage A1/i.test(outcome.view.failure), `Got failure: ${outcome.view.failure}`);
      const refineOrDebateWaves = outcome.view.waves.filter((w) => w.kind === "refine" || w.kind === "debate");
      assert.equal(refineOrDebateWaves.length, 2, "per-root-lineage cap must stop after <= 2 refine/debate attempts in the same epoch");
    });

    it("computeConvergenceMetrics carries verification coverage across supersedesArtifactId only when decisionDigest matches an independently verified artifact", () => {
      const { config, blueprint } = buildTeam();
      const baseView = (artifacts: OrchestratorArtifact[]): OrchestratorRunView => ({
        runId: "run-conv",
        sessionId: "sess-conv",
        prompt: "Check convergence carry-over",
        status: "running",
        phase: "verifying",
        wave: 2,
        maxWaves: 4,
        config,
        blueprint,
        waves: [],
        blackboard: artifacts,
        synergiesTriggered: [],
        synthesis: null,
        synthesisPath: null,
        failure: null,
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
        createdAt: "2026-12-18T12:00:00.000Z",
        startedAt: "2026-12-18T12:00:00.000Z",
        endedAt: null,
      });

      const a1 = buildBlackboardArtifact({
        artifactId: "A1",
        wave: 1,
        dispatchId: "d1",
        executor: blueprint.executors[0]!,
        mode: "read-only",
        taskTitle: "Primary A1",
        rawText: "### Key Findings\n- Invariant holds.\nConfidence: high",
        verifyArtifactId: null,
        explicitDecisionDigest: "digest-match-1",
        createdAt: "2026-12-18T12:00:01.000Z",
      });
      a1.validityState = "superseded";

      const v1 = buildBlackboardArtifact({
        artifactId: "A2",
        wave: 1,
        dispatchId: "d2",
        executor: blueprint.executors[1]!,
        mode: "read-only",
        taskTitle: "Verify A1",
        rawText: JSON.stringify({ verdict: "verified", rationale: "Confirmed", keyFindings: ["Confirmed"], counterexamples: [], confidence: "high", criterionResults: null }),
        verifyArtifactId: "A1",
        createdAt: "2026-12-18T12:00:02.000Z",
      });

      const a3Match = buildBlackboardArtifact({
        artifactId: "A3",
        wave: 2,
        dispatchId: "d3",
        executor: blueprint.executors[0]!,
        mode: "read-only",
        taskTitle: "Early cutoff A3",
        rawText: "### Key Findings\n- Invariant holds.\nConfidence: high",
        verifyArtifactId: null,
        explicitDecisionDigest: "digest-match-1",
        createdAt: "2026-12-18T12:00:03.000Z",
      });
      a3Match.supersedesArtifactId = "A1";
      a3Match.validityState = "early-cutoff-preserved";

      const metricsVerified = computeConvergenceMetrics(baseView([a1, v1, a3Match]));
      assert.equal(metricsVerified.verificationCoverage, 1, "early-cutoff-preserved replacement with matching decisionDigest carries verified coverage");

      // Contradicted old artifact MUST NOT carry verified coverage forward
      const vContra = buildBlackboardArtifact({
        artifactId: "A2",
        wave: 1,
        dispatchId: "d2",
        executor: blueprint.executors[1]!,
        mode: "read-only",
        taskTitle: "Verify A1",
        rawText: JSON.stringify({ verdict: "contradicted", rationale: "Refuted", keyFindings: [], counterexamples: ["Failed"], confidence: "high", criterionResults: null }),
        verifyArtifactId: "A1",
        createdAt: "2026-12-18T12:00:02.000Z",
      });
      const metricsContra = computeConvergenceMetrics(baseView([a1, vContra, a3Match]));
      assert.equal(metricsContra.verificationCoverage, 0, "contradicted superseded artifact must NOT carry verified coverage forward");
    });

    it("buildExecutorTaskPrompt injects spatial/file/slice grounding guidance for hasVision && supportsTools executors", () => {
      const { blueprint } = buildTeam({
        executors: [
          { providerId: "api", accountId: "local", modelId: "medgemma-27b", role: "Clinical Specialist", executionMode: "read-only" },
          { providerId: "api", accountId: "local", modelId: "pesto-27b", role: "Advisor", executionMode: "pure-inference" },
        ],
      });
      const medPrompt = buildExecutorTaskPrompt({
        executor: blueprint.executors[0]!,
        orchestratorLabel: "Wonder 1.0",
        topologyName: blueprint.topologyName,
        mode: "read-only",
        objective: "Inspect chest CT slices",
        taskTitle: "Inspect nodule slices",
        instructions: "Examine scans in scans/",
        expectedOutput: "Localized findings",
        referencedArtifacts: [],
        verifyArtifact: null,
        isVisual: false,
      });
      assert.match(medPrompt, /Anchor every anatomical, spatial, lesion, or code finding to an exact inspected file\/slice\/line\/coordinate/i);
      assert.match(medPrompt, /unlocalized\/unverified/i);

      const purePrompt = buildExecutorTaskPrompt({
        executor: blueprint.executors[1]!,
        orchestratorLabel: "Wonder 1.0",
        topologyName: blueprint.topologyName,
        mode: "pure-inference",
        objective: "Advise on experiment",
        taskTitle: "Review design",
        instructions: "Review protocol",
        expectedOutput: "Advice",
        referencedArtifacts: [],
        verifyArtifact: null,
        isVisual: false,
      });
      assert.equal(/read_image/i.test(purePrompt), false);
    });
  });

  describe("Rosalva R3: Word-boundary clipping, placeholder filtering, tool-trace sanitization, and extractive summary counts", () => {
    it("clipAtWordBoundary cuts cleanly without mid-word truncation across parse and claim pooling", () => {
      const longSentence =
        "The synchronization state machine prevents concurrent mutation races across distributed storage partitions when epoch fencing tokens advance monotonically during recovery.";
      const clipped = clipAtWordBoundary(longSentence, 72);
      assert.ok(clipped.length <= 72);
      assert.ok(clipped.endsWith("…"));
      // Must end on a complete word before the ellipsis, never mid-word like "partit…"
      const withoutEllipsis = clipped.slice(0, -1);
      assert.equal(longSentence.startsWith(withoutEllipsis), true);
      const nextChar = longSentence[withoutEllipsis.length];
      assert.ok(nextChar === " " || nextChar === undefined, `Expected word boundary, got nextChar=${JSON.stringify(nextChar)} in ${clipped}`);

      const { blueprint } = buildTeam();
      const longClaim =
        "Observed elevated latency in `packages/daemon/src/orchestrator/engine.ts` because unbatched verification dispatches serialized behind single-slot local inference queues across all workers without batching and caused repeated stalls across multiple waves during high-throughput orchestration benchmarks under heavy concurrent GPU contention across both local devices.";
      const art = buildBlackboardArtifact({
        artifactId: "A1",
        wave: 1,
        dispatchId: "d1",
        executor: blueprint.executors[0]!,
        mode: "read-only",
        taskTitle: "Benchmark latency",
        rawText: JSON.stringify({
          keyFindings: [longClaim],
          atomicClaims: [{ statement: longClaim, polarity: "assert", confidence: "high" }],
          uncertainties: [longClaim],
        }),
        verifyArtifactId: null,
        createdAt: "2026-12-18T12:00:00.000Z",
      });
      assert.ok((art.atomicClaims?.[0]?.statement.length ?? 0) <= 480);
      assert.equal(art.uncertainties[0]!.length <= 400, true);
      const pool = poolBlackboardClaims({ blackboard: [art] });
      assert.ok(pool.unsharedEvidence.length > 0);
      assert.equal(pool.unsharedEvidence[0]!.summary.endsWith("cont…"), false);
    });

    it("isPlaceholderEvidenceValue and buildBlackboardArtifact filter None., N/A, null, and no files modified", () => {
      for (const placeholder of ["None.", "N/A", "null", "no files modified", "`None.`", "  n/a; "]) {
        assert.equal(isPlaceholderEvidenceValue(placeholder), true, `Expected placeholder: ${placeholder}`);
      }
      assert.equal(isPlaceholderEvidenceValue("src/orchestrator/engine.ts"), false);

      const { blueprint } = buildTeam();
      const art = buildBlackboardArtifact({
        artifactId: "A1",
        wave: 1,
        dispatchId: "d1",
        executor: blueprint.executors[0]!,
        mode: "read-only",
        taskTitle: "Check placeholders",
        rawText: [
          "```json",
          JSON.stringify({
            keyFindings: ["None.", "N/A", "Real finding in src/app.ts:14"],
            uncertainties: ["null", "No uncertainties", "Real caveat on retry budget"],
            unsharedEvidence: ["None."],
            evidenceSources: ["None.", { kind: "file", locator: "N/A" }, { kind: "file", locator: "src/app.ts:14", verifiedByTool: true }],
          }),
          "```",
          "",
          "### Files Modified",
          "- None.",
          "- `no files modified`",
        ].join("\n"),
        verifyArtifactId: null,
        extraFilesModified: ["None.", "N/A"],
        createdAt: "2026-12-18T12:00:00.000Z",
      });

      assert.deepEqual(art.filesModified, []);
      assert.deepEqual(art.keyFindings, ["Real finding in src/app.ts:14"]);
      assert.deepEqual(art.uncertainties, ["Real caveat on retry budget"]);
      const locators = (art.evidenceSources ?? []).map((s) => s.locator);
      assert.equal(locators.some((l) => isPlaceholderEvidenceValue(l)), false);
      assert.ok(locators.includes("src/app.ts:14"));
    });

    it("sanitizeToolTraceLocator drops Running placeholders and shell boilerplate while supporting both colon and space tool trace formats", () => {
      assert.equal(sanitizeToolTraceLocator("Running web_search"), null);
      assert.equal(sanitizeToolTraceLocator("Running shell => None."), null);
      assert.equal(sanitizeToolTraceLocator("shell: ls -la"), null);
      assert.equal(sanitizeToolTraceLocator("bash: pwd"), null);

      const colonTrace = sanitizeToolTraceLocator("read_file: src/foo.ts => exported helper");
      assert.deepEqual(colonTrace, {
        locator: "read_file: src/foo.ts",
        snippet: "read_file: src/foo.ts => exported helper",
      });

      const spaceTrace = sanitizeToolTraceLocator("read_file data/cluster_c4.csv => 420 cells");
      assert.deepEqual(spaceTrace, {
        locator: "read_file: data/cluster_c4.csv",
        snippet: "read_file: data/cluster_c4.csv => 420 cells",
      });

      const shellTestTrace = sanitizeToolTraceLocator("shell: npm test => 14 passed");
      assert.deepEqual(shellTestTrace, {
        locator: "shell: npm test",
        snippet: "shell: npm test => 14 passed",
      });
    });

    it("extractive problem-space fallback aligns Ensemble Synergy Summary fault-line & uncertainty counts with Fault Lines & Open Uncertainties", async () => {
      const { config, blueprint } = buildTeam({ verificationPolicy: "off", maxWaves: 2 });
      let tick = 1_766_003_000_000;
      const outcome = await runOrchestratorEngine(
        {
          runId: "run-r3b-summary",
          sessionId: "sess-r3b",
          prompt: "Investigate open uncertainties",
          config,
          blueprint,
          workspaceSnapshot: null,
          threadContext: null,
          hasWorkspace: false,
          stopWritesSynthesis: true,
          createdAt: new Date(tick).toISOString(),
        },
        {
          now: () => {
            tick += 20;
            return tick;
          },
          onUpdate: () => {},
          onCheckpoint: async () => {},
          callOrchestrator: async (req) => {
            if (req.kind === "synthesize") {
              // Force extractive problem-space fallback by returning HTTP-like error
              throw new Error("HTTP 400 synthesis unavailable");
            }
            return {
              text: JSON.stringify({
                thought: "Gather evidence",
                action: "dispatch",
                waveGoal: "Wave 1",
                dispatches: [
                  {
                    agentKey: "exec_1",
                    taskTitle: "Inspect",
                    instructions: "Check open edge cases",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    dependsOnDispatchIndices: null,
                    verifyArtifactId: null,
                    expectedOutput: "Findings",
                    perspective: "data-invariant/schema",
                    premiseIds: ["req:mission"],
                    correlationGroup: null,
                    supersedesArtifactId: null,
                    hedgeForArtifactId: null,
                  },
                ],
                missionChecklist: [],
                hypotheses: [],
                convergenceAssessment: null,
                synthesisGuidance: null,
              }),
              usage: null,
            };
          },
          runExecutor: async () => ({
            status: "completed",
            text: [
              "### Key Findings",
              "- Observed edge case on batch boundary in src/batch.ts:20.",
              "### Uncertainties",
              "- Exact retry timeout under tailnet jitter remains unmeasured.",
              "- Secondary shard fallback behavior not tested.",
              "Confidence: medium",
            ].join("\n"),
            usage: { inputTokens: 40, outputTokens: 20, cachedInputTokens: 0, totalTokens: 60 },
            toolCalls: 0,
            error: null,
          }),
        },
        new AbortController().signal,
      );

      assert.equal(outcome.status, "partial");
      const synth = outcome.synthesis ?? "";
      assert.match(synth, /### Fault Lines & Open Uncertainties/);
      assert.match(synth, /0 fault line\(s\), and 2 open uncertainties/);
    });
  });

  describe("P1: Binary rubric schemas, independent extraction, VoC-gated panel refinement, stopping & Harbor supremacy", () => {
    it("enforces strict schema on ORCHESTRATOR_VERDICT_JSON_SCHEMA and extracts criterionResults independently of tier1 keyFindings", () => {
      assert.deepEqual(checkOpenAiStrictSchema(ORCHESTRATOR_VERDICT_JSON_SCHEMA as unknown as Record<string, unknown>), []);
      assert.ok(ORCHESTRATOR_VERDICT_JSON_SCHEMA.required.includes("criterionResults"));
      assert.ok(ORCHESTRATOR_WAVE_JSON_SCHEMA.properties.missionChecklist.items.required.includes("checkableCriterion"));
      assert.ok(ORCHESTRATOR_WAVE_JSON_SCHEMA.properties.missionChecklist.items.required.includes("kind"));

      const { blueprint } = buildTeam();
      const verdictProseWithCriterionJson = [
        "### Verification Summary",
        "- Checked bounds and error path in src/validator.ts:18.",
        "",
        "```json",
        JSON.stringify({
          verdict: "issues-found",
          rationale: "One of two criteria failed.",
          criterionResults: [
            { criterionId: "M1", satisfied: true, rationale: "Bounds checked", evidenceSource: "src/validator.ts:18" },
            { criterionId: "M2", satisfied: false, rationale: "Null payload throws", evidenceSource: "src/validator.ts:27" },
          ],
        }),
        "```",
      ].join("\n");

      const art = buildBlackboardArtifact({
        artifactId: "A2",
        wave: 2,
        dispatchId: "d2",
        executor: blueprint.executors[1]!,
        mode: "read-only",
        taskTitle: "Verify A1",
        rawText: verdictProseWithCriterionJson,
        verifyArtifactId: "A1",
        createdAt: "2026-12-18T12:00:00.000Z",
      });

      assert.equal(art.verdict, "issues-found");
      assert.equal(art.criterionResults?.length, 2);
      assert.equal(art.rubricScore, 0.5);
    });

    it("refineBinaryRubricCriteria applies blinded all-pass sharpening & all-fail evidence repair under VoC + budget gating", () => {
      const { blueprint } = buildTeam();
      const checklist: OrchestratorMissionItem[] = [
        {
          id: "M1",
          label: "Validate input schema",
          checkableCriterion: "Reject malformed inputs cleanly",
          kind: "constraint",
          status: "in-progress",
          evidenceArtifactIds: ["A1"],
        },
        {
          id: "M2",
          label: "Test edge cases",
          checkableCriterion: "Verify parser bounds on empty arrays",
          kind: "evidence",
          status: "in-progress",
          evidenceArtifactIds: ["A1"],
        },
      ];

      const a1 = buildBlackboardArtifact({
        artifactId: "A1",
        wave: 1,
        dispatchId: "d1",
        executor: blueprint.executors[0]!,
        mode: "read-only",
        taskTitle: "Candidate A",
        rawText: JSON.stringify({
          keyFindings: ["Bounds checked in src/parser.ts:44"],
          evidenceSources: [{ kind: "file", locator: "src/parser.ts:44", verifiedByTool: true }],
          criterionResults: [
            { criterionId: "M1", satisfied: true, rationale: "Checked", evidenceSource: "src/parser.ts:44" },
            { criterionId: "M2", satisfied: false, rationale: "Mismatch", evidenceSource: null },
          ],
        }),
        verifyArtifactId: null,
        createdAt: "2026-12-18T12:00:00.000Z",
      });
      const a2 = buildBlackboardArtifact({
        artifactId: "A2",
        wave: 1,
        dispatchId: "d2",
        executor: blueprint.executors[1]!,
        mode: "read-only",
        taskTitle: "Candidate B",
        rawText: JSON.stringify({
          keyFindings: ["Schema validated in src/schema.ts:12"],
          evidenceSources: [{ kind: "file", locator: "src/schema.ts:12", verifiedByTool: true }],
          criterionResults: [
            { criterionId: "M1", satisfied: true, rationale: "Checked", evidenceSource: "src/schema.ts:12" },
            { criterionId: "M2", satisfied: false, rationale: "Mismatch", evidenceSource: null },
          ],
        }),
        verifyArtifactId: null,
        createdAt: "2026-12-18T12:00:01.000Z",
      });

      const gatedOff = refineBinaryRubricCriteria({
        missionChecklist: checklist,
        artifacts: [a1, a2],
        hasBudgetHeadroom: false,
      });
      assert.equal(gatedOff.applied, false);

      const vocOff = refineBinaryRubricCriteria({
        missionChecklist: checklist,
        artifacts: [a1, a2],
        hasBudgetHeadroom: true,
        vocShouldRefine: false,
      });
      assert.equal(vocOff.applied, false);

      const refined = refineBinaryRubricCriteria({
        missionChecklist: checklist,
        artifacts: [a1, a2],
        hasBudgetHeadroom: true,
        vocShouldRefine: true,
      });
      assert.equal(refined.applied, true);
      assert.equal(refined.adjustments.length, 2);
      assert.equal(refined.adjustments[0]!.reason, "all-pass-sharpen");
      assert.equal(refined.adjustments[1]!.reason, "all-fail-evidence-mismatch");
      // Blinding check: no author modelId or callsign leaked into refined criteria or summaries
      const serialized = JSON.stringify(refined);
      assert.equal(/gpt-6\.2-astra|claude-sonnet-4/i.test(serialized), false);
      assert.deepEqual(
        refined.anonymizedSummaries.map((s) => s.candidateLabel),
        ["Candidate 1", "Candidate 2"],
      );
    });

    it("CrossInhibitoryStoppingGuard refuses to stop while unresolvedCriteriaCount > 0 and stops cleanly once 0", () => {
      const guard = new CrossInhibitoryStoppingGuard();
      const wave1 = guard.observeWave({
        wave: 1,
        openFaultLines: 0,
        marginalNovelty: 0.05,
        newEvidenceSourcesCount: 0,
        polarityFlips: 0,
        hasPendingVerification: false,
        unresolvedCriteriaCount: 2,
      });
      assert.equal(wave1.shouldStop, false);
      assert.match(wave1.reason, /unresolved binary rubric/i);

      const wave2 = guard.observeWave({
        wave: 2,
        openFaultLines: 0,
        marginalNovelty: 0.05,
        newEvidenceSourcesCount: 0,
        polarityFlips: 0,
        hasPendingVerification: false,
        unresolvedCriteriaCount: 0,
      });
      assert.equal(wave2.shouldStop, true);
    });

    it("evaluateSynthesisCoherence enforces checkable criteria on non-Harbor runs while preserving E_strict Harbor supremacy", () => {
      const { blueprint } = buildTeam();
      const art = buildBlackboardArtifact({
        artifactId: "A1",
        wave: 1,
        dispatchId: "d1",
        executor: blueprint.executors[0]!,
        mode: "workspace-write",
        taskTitle: "Patch",
        rawText: "### Key Findings\n- Updated parser in src/parser.ts:10.\nConfidence: high",
        verifyArtifactId: null,
        createdAt: "2026-12-18T12:00:00.000Z",
      });
      const checklist: OrchestratorMissionItem[] = [
        {
          id: "M1",
          label: "Verify null safety",
          checkableCriterion: "Check null payload handling",
          kind: "constraint",
          status: "in-progress",
          evidenceArtifactIds: [],
        },
      ];

      const nonHarbor = evaluateSynthesisCoherence({
        synthesisText: "## Problem Synthesis\nParser updated in src/parser.ts:10.",
        claimPool: null,
        blackboard: [art],
        blueprint,
        missionChecklist: checklist,
      });
      assert.equal(nonHarbor.passed, false);
      assert.ok(nonHarbor.detectedIssues.some((i) => /unresolved binary checkable/i.test(i)));

      // With Harbor summary present (failed or passed), Harbor remains authoritative and checklist doesn't override E_strict
      const withHarbor = evaluateSynthesisCoherence({
        synthesisText: "## Problem Synthesis\nParser updated in src/parser.ts:10.",
        claimPool: null,
        blackboard: [art],
        blueprint,
        missionChecklist: checklist,
        harborSummary: makeHarbor({ status: "failed", exitCode: 1, passedTests: 8, executedTests: 10 }),
      });
      assert.equal(withHarbor.detectedIssues.some((i) => /unresolved binary checkable/i.test(i)), false);
    });
  });

  describe("P2: ~27B advisor profiling, orthogonal mechanism axes, Lyapunov scalar metric, and Harbor Best@k", () => {
    it("profiles PeSTO / ~27B advisors under qwen lineage without disabling tools/reasoning on general qwen3, and builds preset-advisor-executor", () => {
      assert.equal(resolveModelLineage("other", "pesto-27b", "qwen3.6-27b-pesto"), "qwen");

      const pestoProfile = inferAgentCapabilityProfile({
        providerId: "api",
        modelId: "pesto-27b",
        canonicalId: "qwen3.6-27b-pesto",
        displayLabel: "PeSTO 27B",
        locality: "local",
      });
      assert.equal(pestoProfile.modelLineage, "qwen");
      assert.equal(pestoProfile.tier, "specialist");
      assert.ok(pestoProfile.domains.includes("research-advising"));
      assert.equal(pestoProfile.supportsTools, false);
      assert.equal(pestoProfile.supportsReasoning, false);
      assert.equal(pestoProfile.defaultExecutionMode, "pure-inference");

      // General qwen3 models MUST keep tools & reasoning enabled
      const generalQwen3 = inferAgentCapabilityProfile({
        providerId: "api",
        modelId: "qwen3-32b",
        displayLabel: "Qwen3 32B",
        locality: "local",
      });
      assert.equal(generalQwen3.supportsTools, true);
      assert.equal(generalQwen3.supportsReasoning, true);

      // Same-lineage PeSTO cannot independently verify Qwen4 when a cross-family peer exists
      const { config, blueprint, catalog } = buildTeam({
        executors: [
          { providerId: "api", accountId: "local", modelId: "qwen4", role: "Coder", executionMode: "workspace-write" },
          { providerId: "api", accountId: "local", modelId: "pesto-27b", role: "Advisor", executionMode: "pure-inference" },
          { providerId: "claude", modelId: "claude-sonnet-4", role: "Critic", executionMode: "read-only" },
        ],
      });
      assert.equal(
        isIndependentVerification({
          verifierAgentKey: "exec_2",
          targetAgentKey: "exec_1",
          executors: blueprint.executors,
        }),
        false,
        "qwen-lineage PeSTO advisor must not cross-family verify qwen4 when Claude peer exists",
      );

      const presets = buildSmartPresets(catalog);
      const advisorPreset = presets.find((p) => p.id === "preset-advisor-executor");
      assert.ok(advisorPreset, "preset-advisor-executor must be generated when pure-inference advisor & tool coder coexist");
      assert.equal(advisorPreset.executors.some((e) => e.executionMode === "pure-inference"), true);
      assert.equal(advisorPreset.executors.some((e) => e.executionMode === "workspace-write"), true);

      // Orthogonal mechanism axes in Wave 1 prompt
      assert.ok(ORTHOGONAL_MECHANISM_AXES.length >= 4);
      const wave1Prompt = buildOrchestratorWavePrompt({
        blueprint,
        config,
        objective: "Solve distributed caching race",
        waveNumber: 1,
        maxWaves: 4,
        waves: [],
        blackboard: [],
        workspaceSnapshot: null,
        threadContext: null,
        hasVerified: false,
      });
      assert.match(wave1Prompt, /data-invariant\/schema/);
      assert.match(wave1Prompt, /concurrency\/state-machine/);
      assert.match(wave1Prompt, /algorithmic\/objective/);
      assert.match(wave1Prompt, /boundary\/resource-guard/);
    });

    it("LyapunovProgressGuard resets nonDecreasingStreak when scalar objectiveScore improves, while preserving integer potential and livelock preemption", () => {
      assert.equal(
        LyapunovProgressGuard.scoreOf({ failingChecks: 2, exitCodeNonZero: 1, unresolvedContradictions: 1 }),
        27,
      );

      const guard = new LyapunovProgressGuard();
      assert.equal(
        guard.observe({ iteration: 1, failingChecks: 1, exitCodeNonZero: 1, unresolvedContradictions: 0, diffHash: "h1", objectiveScore: 0.5 }).continueRepair,
        true,
      );
      // Same integer potential (12), but scalar objectiveScore improved (0.5 -> 0.72) -> resets streak!
      const step2 = guard.observe({
        iteration: 2,
        failingChecks: 1,
        exitCodeNonZero: 1,
        unresolvedContradictions: 0,
        diffHash: "h2",
        objectiveScore: 0.72,
      });
      assert.equal(step2.continueRepair, true);
      assert.equal(step2.livelockDetected, false);

      // Same integer potential and improved again (0.72 -> 0.88) -> still continues
      const step3 = guard.observe({
        iteration: 3,
        failingChecks: 1,
        exitCodeNonZero: 1,
        unresolvedContradictions: 0,
        diffHash: "h3",
        objectiveScore: 0.88,
      });
      assert.equal(step3.continueRepair, true);

      // Now stagnates twice (0.88 -> 0.88 -> 0.85) -> livelock preempted
      assert.equal(
        guard.observe({ iteration: 4, failingChecks: 1, exitCodeNonZero: 1, unresolvedContradictions: 0, diffHash: "h4", objectiveScore: 0.88 }).continueRepair,
        true,
      );
      const step5 = guard.observe({
        iteration: 5,
        failingChecks: 1,
        exitCodeNonZero: 1,
        unresolvedContradictions: 0,
        diffHash: "h5",
        objectiveScore: 0.85,
      });
      assert.equal(step5.continueRepair, false);
      assert.equal(step5.livelockDetected, true);
    });

    it("selectBestHarborCandidate picks highest-scoring Harbor-passed, tamper-free, escape-free candidate", () => {
      const winner = selectBestHarborCandidate([
        {
          id: "tampered-high",
          harbor: makeHarbor({ status: "tampered", tamperedPaths: ["test/a.test.ts"], objectiveScore: 0.99 }),
        },
        {
          id: "escaped-high",
          hostEscapeDetected: true,
          harbor: makeHarbor({ status: "passed", objectiveScore: 0.98 }),
        },
        {
          id: "failed-high",
          harbor: makeHarbor({ status: "failed", exitCode: 1, objectiveScore: 0.95 }),
        },
        {
          id: "valid-mid",
          harbor: makeHarbor({ id: "hb-mid", status: "passed", passedTests: 9, executedTests: 10, objectiveScore: 0.82 }),
        },
        {
          id: "valid-best",
          harbor: makeHarbor({ id: "hb-best", status: "passed", passedTests: 10, executedTests: 10, objectiveScore: 0.91 }),
        },
      ]);
      assert.equal(winner?.id, "valid-best");

      // Fallback ranking by passedTests/executedTests when objectiveScore is absent
      const ratioWinner = selectBestHarborCandidate([
        { id: "r1", harbor: makeHarbor({ status: "passed", passedTests: 8, executedTests: 10 }) },
        { id: "r2", harbor: makeHarbor({ status: "passed", passedTests: 10, executedTests: 10 }) },
      ]);
      assert.equal(ratioWinner?.id, "r2");

      assert.equal(
        selectBestHarborCandidate([{ id: "bad", harbor: makeHarbor({ status: "failed", exitCode: 1 }) }]),
        null,
      );
    });
  });

  describe("P3: Decision-stratified calibration, tie-preserving posterior routing, and deterministic trace replay", () => {
    it("inferCalibrationDomain preserves base domains when omitted and appends :decisionStage when supplied", () => {
      assert.equal(inferCalibrationDomain("workspace-write", true, ["coding"]), "coding");
      assert.equal(inferCalibrationDomain("read-only", false, ["biomedical"]), "biomedical");
      assert.equal(inferCalibrationDomain("workspace-write", true, ["coding"], "test-design"), "coding:test-design");
      assert.equal(inferCalibrationDomain("read-only", true, ["general"], "critique-verify"), "analysis:critique-verify");
    });

    it("records both base and decisionStage calibration keys in engine and preserves cold-start/tie routing order", async () => {
      const { config, blueprint } = buildTeam({
        executors: [
          { providerId: "codex", modelId: "gpt-6.2-astra", role: "Primary", executionMode: "workspace-write" },
          { providerId: "claude", modelId: "claude-sonnet-4", role: "Secondary", executionMode: "workspace-write" },
        ],
        strategy: "repair-aware",
        verificationPolicy: "off",
        maxWaves: 4,
      });

      const recorded: OrchestratorCalibrationUpdate[] = [];
      const calibStore = new Map<string, OrchestratorCalibrationRecord>();
      // Give exec_2 much stronger stage calibration in coding:gap-diagnosis than exec_1
      calibStore.set("claude::claude-sonnet-4::coding:gap-diagnosis", {
        key: "claude::claude-sonnet-4::coding:gap-diagnosis",
        attempts: 30,
        harborPasses: 29,
        brierSum: 1.2,
        meanTokens: 120,
        updatedAt: "2026-12-18T12:00:00.000Z",
      });
      calibStore.set("codex::gpt-6.2-astra::coding:gap-diagnosis", {
        key: "codex::gpt-6.2-astra::coding:gap-diagnosis",
        attempts: 30,
        harborPasses: 8,
        brierSum: 9.0,
        meanTokens: 120,
        updatedAt: "2026-12-18T12:00:00.000Z",
      });

      // Cold-start tie check via computeCompetencePosterior
      const coldA = computeCompetencePosterior({});
      const coldB = computeCompetencePosterior({});
      assert.equal(coldA.conservativePassBound, coldB.conservativePassBound);
      assert.equal(coldA.coldStartLocked, true);

      const channel = new OrchestratorChangeChannel();
      let tick = 1_766_004_000_000;
      let wave1Done = false;
      const recoveryChosenAgents: string[] = [];

      const outcome = await runOrchestratorEngine(
        {
          runId: "run-p3-routing",
          sessionId: "sess-p3",
          prompt: "Repair invalidated requirement using posterior routing",
          config,
          blueprint,
          workspaceSnapshot: null,
          threadContext: null,
          hasWorkspace: true,
          stopWritesSynthesis: true,
          initialPremises: [makePremise("ev:schema", "domain:schema")],
          createdAt: new Date(tick).toISOString(),
        },
        {
          now: () => {
            tick += 20;
            return tick;
          },
          onUpdate: () => {},
          onCheckpoint: async () => {},
          changeSource: channel,
          getCalibration: (k) => calibStore.get(k) ?? null,
          recordCalibration: (u) => recorded.push(u),
          callOrchestrator: async (req) => {
            if (req.kind === "synthesize") {
              return { text: "## Synthesis\nRecovered cleanly.", usage: null };
            }
            if (!wave1Done) {
              wave1Done = true;
              return {
                text: JSON.stringify({
                  thought: "Initial work",
                  action: "dispatch",
                  waveGoal: "Wave 1",
                  dispatches: [
                    {
                      agentKey: "exec_1",
                      taskTitle: "Implement patch",
                      instructions: "Build patch",
                      mode: "workspace-write",
                      dependsOnArtifacts: [],
                      dependsOnDispatchIndices: null,
                      verifyArtifactId: null,
                      expectedOutput: "Patch",
                      perspective: "method-design",
                      premiseIds: ["ev:schema"],
                      correlationGroup: null,
                      supersedesArtifactId: null,
                      hedgeForArtifactId: null,
                    },
                  ],
                  missionChecklist: [],
                  hypotheses: [],
                  convergenceAssessment: null,
                  synthesisGuidance: null,
                }),
                usage: null,
              };
            }
            return {
              text: JSON.stringify({
                thought: "Synthesize after wave 1",
                action: "synthesize",
                waveGoal: "Synthesize",
                dispatches: [],
                missionChecklist: [],
                hypotheses: [],
                convergenceAssessment: null,
                synthesisGuidance: null,
              }),
              usage: null,
            };
          },
          runExecutor: async (req) => {
            if (req.wave === 1) {
              // Trigger a new mid-run requirement so buildAutoRecoveryWaveDecision uses gap-diagnosis stage routing
              channel.push({
                eventId: "ev-new-req",
                kind: "requirement",
                premiseId: "req:audit-logging",
                action: "add",
                summary: "Also cover audit logging",
                timestamp: new Date(tick).toISOString(),
              });
            } else {
              recoveryChosenAgents.push(req.executor.agentKey);
            }
            return {
              status: "completed",
              text: `### Key Findings\n- Handled ${req.taskTitle} cleanly.\nConfidence: high`,
              usage: { inputTokens: 60, outputTokens: 20, cachedInputTokens: 0, totalTokens: 80 },
              toolCalls: 1,
              error: null,
            };
          },
        },
        new AbortController().signal,
      );

      assert.equal(outcome.status, "completed");
      assert.deepEqual(recoveryChosenAgents, ["exec_2"], "calibrated gap-diagnosis posterior must prefer exec_2 over exec_1");

      // Also verify dual-key recording (base + stage) via independent verification run
      const { config: verCfg, blueprint: verBp } = buildTeam({ verificationPolicy: "strict", maxWaves: 4 });
      let t2 = 1_766_005_000_000;
      let p2 = 0;
      await runOrchestratorEngine(
        {
          runId: "run-p3-dualkey",
          sessionId: "sess-p3-dual",
          prompt: "Check dual-key calibration",
          config: verCfg,
          blueprint: verBp,
          workspaceSnapshot: null,
          threadContext: null,
          hasWorkspace: true,
          stopWritesSynthesis: true,
          createdAt: new Date(t2).toISOString(),
        },
        {
          now: () => (t2 += 20),
          onUpdate: () => {},
          onCheckpoint: async () => {},
          recordCalibration: (u) => recorded.push(u),
          callOrchestrator: async (req) => {
            if (req.kind === "synthesize") return { text: "## Synthesis\nOK.", usage: null };
            p2 += 1;
            if (p2 === 1) {
              return {
                text: JSON.stringify({
                  thought: "Build test design",
                  action: "dispatch",
                  waveGoal: "Test design",
                  dispatches: [
                    {
                      agentKey: "exec_1",
                      taskTitle: "Write regression test suite",
                      instructions: "Design tests",
                      mode: "read-only",
                      dependsOnArtifacts: [],
                      dependsOnDispatchIndices: null,
                      verifyArtifactId: null,
                      expectedOutput: "Test plan",
                      perspective: "test-design",
                      premiseIds: ["req:mission"],
                      correlationGroup: null,
                      supersedesArtifactId: null,
                      hedgeForArtifactId: null,
                    },
                  ],
                  missionChecklist: [],
                  hypotheses: [],
                  convergenceAssessment: null,
                  synthesisGuidance: null,
                }),
                usage: null,
              };
            }
            return {
              text: JSON.stringify({
                thought: "Done",
                action: "synthesize",
                waveGoal: "Synthesize",
                dispatches: [],
                missionChecklist: [],
                hypotheses: [],
                convergenceAssessment: null,
                synthesisGuidance: null,
              }),
              usage: null,
            };
          },
          runExecutor: async (req) => ({
            status: "completed",
            text: /Candidate Artifact A\d+/i.test(req.prompt)
              ? JSON.stringify({ verdict: "verified", rationale: "Solid", keyFindings: ["Solid"], counterexamples: [], confidence: "high", criterionResults: null })
              : "### Key Findings\n- Regression test matrix completed.\nConfidence: high",
            usage: { inputTokens: 50, outputTokens: 25, cachedInputTokens: 0, totalTokens: 75 },
            toolCalls: 1,
            error: null,
          }),
        },
        new AbortController().signal,
      );

      const keys = recorded.map((r) => r.key);
      assert.ok(keys.includes("codex::gpt-6.2-astra::analysis"), "base domain key must be recorded");
      assert.ok(keys.includes("codex::gpt-6.2-astra::analysis:test-design"), "decision-stage domain key must be recorded");
      assert.ok(keys.includes("family::gpt::analysis:test-design"), "family decision-stage key must be recorded");
    });

    it("exportRunTraceToBenchmarkFixture and replayBenchmarkTrace deterministically replay persisted run views and mid-run change events", async () => {
      const { config, blueprint } = buildTeam({
        strategy: "adaptive",
        verificationPolicy: "off",
        maxWaves: 4,
      });

      const channel = new OrchestratorChangeChannel();
      let tick = 1_766_006_000_000;
      let dispatchedWave1 = false;

      const initialOutcome = await runOrchestratorEngine(
        {
          runId: "run-trace-orig",
          sessionId: "sess-trace",
          prompt: "Verify deterministic trace export and replay",
          config,
          blueprint,
          workspaceSnapshot: null,
          threadContext: null,
          hasWorkspace: true,
          stopWritesSynthesis: true,
          initialPremises: [makePremise("ev:config", "domain:cfg")],
          createdAt: new Date(tick).toISOString(),
        },
        {
          now: () => (tick += 25),
          onUpdate: () => {},
          onCheckpoint: async () => {},
          changeSource: channel,
          callOrchestrator: async (req) => {
            if (req.kind === "synthesize") return { text: "## Synthesis\nTrace run converged.", usage: null };
            if (!dispatchedWave1) {
              dispatchedWave1 = true;
              return {
                text: JSON.stringify({
                  thought: "Run initial parallel inspection",
                  action: "dispatch",
                  waveGoal: "Wave 1",
                  dispatches: [
                    {
                      agentKey: "exec_1",
                      taskTitle: "Inspect config",
                      instructions: "Read config premise",
                      mode: "read-only",
                      dependsOnArtifacts: [],
                      dependsOnDispatchIndices: null,
                      verifyArtifactId: null,
                      expectedOutput: "Findings",
                      perspective: "data-invariant/schema",
                      premiseIds: ["ev:config"],
                      correlationGroup: null,
                      supersedesArtifactId: null,
                      hedgeForArtifactId: null,
                    },
                    {
                      agentKey: "exec_2",
                      taskTitle: "Inspect mission invariants",
                      instructions: "Check independent invariants",
                      mode: "read-only",
                      dependsOnArtifacts: [],
                      dependsOnDispatchIndices: null,
                      verifyArtifactId: null,
                      expectedOutput: "Findings",
                      perspective: "concurrency/state-machine",
                      premiseIds: ["req:mission"],
                      correlationGroup: null,
                      supersedesArtifactId: null,
                      hedgeForArtifactId: null,
                    },
                  ],
                  missionChecklist: [],
                  hypotheses: [],
                  convergenceAssessment: null,
                  synthesisGuidance: null,
                }),
                usage: null,
              };
            }
            channel.push({
              eventId: "ev-trace-invalidate",
              kind: "evidence",
              premiseId: "ev:config",
              action: "invalidate",
              summary: "Config premise invalidated after Wave 1",
              timestamp: new Date(tick).toISOString(),
            });
            return {
              text: JSON.stringify({
                thought: "Synthesize",
                action: "synthesize",
                waveGoal: "Synthesize",
                dispatches: [],
                missionChecklist: [],
                hypotheses: [],
                convergenceAssessment: null,
                synthesisGuidance: null,
              }),
              usage: null,
            };
          },
          runExecutor: async (req) => ({
            status: "completed",
            text: `### Key Findings\n- Wave ${req.wave} verified under latest epoch.\nConfidence: high`,
            usage: { inputTokens: 45, outputTokens: 15, cachedInputTokens: 0, totalTokens: 60 },
            toolCalls: 1,
            error: null,
          }),
        },
        new AbortController().signal,
      );

      assert.equal(initialOutcome.status, "completed");
      const events: OrchestratorEventRecord[] = [
        { runId: initialOutcome.view.runId, seq: 1, kind: "run_started", payload: {}, createdAt: initialOutcome.view.createdAt },
      ];
      const fixture = exportRunTraceToBenchmarkFixture(initialOutcome.view, events);
      assert.equal(fixture.version, 1);
      assert.equal(fixture.scenarioId, "trace:run-trace-orig");
      assert.equal(fixture.changeEvents.length, 1);
      assert.equal(fixture.eventsSummary?.length, 1);

      const replay1 = await replayBenchmarkTrace(fixture);
      const replay2 = await replayBenchmarkTrace(fixture);

      assert.equal(replay1.statusMatched, true);
      assert.equal(replay1.wavesMatched, true);
      assert.equal(replay1.artifactsMatched, true);
      assert.equal(replay1.deterministicMatch, true);
      assert.equal(replay1.validUnderLatestState, true);
      assert.equal(replay1.wavesExecuted, replay2.wavesExecuted);
      assert.equal(replay1.artifactCount, replay2.artifactCount);
      assert.equal(replay1.convergenceScore, replay2.convergenceScore);
    });
  });

  describe("Gate 2 Regressions: Surrogate safety, checklist integrity, and empty-wave trace replay", () => {
    it("clipAtWordBoundary never emits lone UTF-16 surrogates across boundary cuts", () => {
      const hasLoneSurrogate = (s: string): boolean => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
      for (const sample of [
        { text: "aaaaaaaa😀bbbbbbbbbb", max: 10 },
        { text: "😀".repeat(20), max: 10 },
        { text: "😀".repeat(5), max: 1 },
        { text: "prefix text 😀 suffix text", max: 14 },
      ]) {
        const clipped = clipAtWordBoundary(sample.text, sample.max);
        assert.equal(hasLoneSurrogate(clipped), false, `Lone surrogate in ${JSON.stringify(clipped)}`);
        assert.ok(clipped.length <= sample.max);
      }
    });

    it("enforces checklist status integrity across primary artifacts, verifier confirmation, falsification demotion, and refined-criterion preservation", async () => {
      const { blueprint } = buildTeam();

      // 1. refineBinaryRubricCriteria "all-pass-sharpen" resets pre-existing status: "verified" -> "in-progress"
      const preVerifiedChecklist: OrchestratorMissionItem[] = [
        {
          id: "M1",
          label: "Validate boundary",
          checkableCriterion: "Check empty array",
          kind: "constraint",
          status: "verified",
          evidenceArtifactIds: ["A1"],
        },
      ];
      const c1 = buildBlackboardArtifact({
        artifactId: "A1",
        wave: 1,
        dispatchId: "d1",
        executor: blueprint.executors[0]!,
        mode: "read-only",
        taskTitle: "Check 1",
        rawText: JSON.stringify({
          keyFindings: ["Checked src/a.ts:1"],
          criterionResults: [{ criterionId: "M1", satisfied: true, rationale: "ok", evidenceSource: "src/a.ts:1" }],
        }),
        verifyArtifactId: null,
        createdAt: "2026-12-18T12:00:00.000Z",
      });
      const c2 = buildBlackboardArtifact({
        artifactId: "A2",
        wave: 1,
        dispatchId: "d2",
        executor: blueprint.executors[1]!,
        mode: "read-only",
        taskTitle: "Check 2",
        rawText: JSON.stringify({
          keyFindings: ["Checked src/b.ts:1"],
          criterionResults: [{ criterionId: "M1", satisfied: true, rationale: "ok", evidenceSource: "src/b.ts:1" }],
        }),
        verifyArtifactId: null,
        createdAt: "2026-12-18T12:00:01.000Z",
      });
      const sharpened = refineBinaryRubricCriteria({
        missionChecklist: preVerifiedChecklist,
        artifacts: [c1, c2],
        hasBudgetHeadroom: true,
        vocShouldRefine: true,
      });
      assert.equal(sharpened.applied, true);
      assert.equal(sharpened.adjustments[0]!.reason, "all-pass-sharpen");
      assert.equal(sharpened.missionChecklist[0]!.status, "in-progress");

      // 2. End-to-end engine checklist lifecycle:
      //    Wave 1 primary criterionResults(satisfied:true) MUST NOT mark "verified" prematurely;
      //    post-Wave-1 panel refinement sharpens criterion;
      //    Wave 2 Lead echoing old criterion text MUST NOT clobber sharpened criterion;
      //    Wave 2 independent verification promotes to "verified";
      //    Wave 3 falsification (satisfied:false) demotes back to "in-progress" and blocks stopping/coherence resolution.
      const { config, blueprint: runBp } = buildTeam({ verificationPolicy: "off", maxWaves: 5 });
      const statusSnapshots: Array<{ wave: number; phase: string; status: string; criterion: string | undefined }> = [];
      let tick = 1_766_010_000_000;
      let planCall = 0;

      const outcome = await runOrchestratorEngine(
        {
          runId: "run-gate2-checklist",
          sessionId: "sess-gate2",
          prompt: "Verify binary checklist lifecycle",
          config,
          blueprint: runBp,
          workspaceSnapshot: null,
          threadContext: null,
          hasWorkspace: false,
          stopWritesSynthesis: true,
          createdAt: new Date(tick).toISOString(),
        },
        {
          now: () => (tick += 20),
          onUpdate: (v) => {
            const m1 = v.missionChecklist?.find((m) => m.id === "M1");
            if (m1) {
              statusSnapshots.push({
                wave: v.wave,
                phase: v.phase,
                status: m1.status,
                criterion: m1.checkableCriterion,
              });
            }
          },
          onCheckpoint: async () => {},
          callOrchestrator: async (req) => {
            if (req.kind === "synthesize") return { text: "## Synthesis\nChecklist demoted on falsification.", usage: null };
            planCall += 1;
            if (planCall === 1) {
              return {
                text: JSON.stringify({
                  thought: "Wave 1 parallel exploration",
                  action: "dispatch",
                  waveGoal: "Wave 1",
                  dispatches: [
                    {
                      agentKey: "exec_1",
                      taskTitle: "Primary A",
                      instructions: "Check invariant",
                      mode: "read-only",
                      dependsOnArtifacts: [],
                      dependsOnDispatchIndices: null,
                      verifyArtifactId: null,
                      expectedOutput: "Findings",
                      perspective: "data-invariant/schema",
                      premiseIds: ["req:mission"],
                      correlationGroup: null,
                      supersedesArtifactId: null,
                      hedgeForArtifactId: null,
                    },
                    {
                      agentKey: "exec_2",
                      taskTitle: "Primary B",
                      instructions: "Check boundary",
                      mode: "read-only",
                      dependsOnArtifacts: [],
                      dependsOnDispatchIndices: null,
                      verifyArtifactId: null,
                      expectedOutput: "Findings",
                      perspective: "boundary/resource-guard",
                      premiseIds: ["req:mission"],
                      correlationGroup: null,
                      supersedesArtifactId: null,
                      hedgeForArtifactId: null,
                    },
                  ],
                  missionChecklist: [
                    {
                      id: "M1",
                      label: "Validate boundary",
                      checkableCriterion: "Check empty array",
                      kind: "constraint",
                      status: "pending",
                      evidenceArtifactIds: [],
                    },
                  ],
                  hypotheses: [],
                  convergenceAssessment: null,
                  synthesisGuidance: null,
                }),
                usage: null,
              };
            }
            if (planCall === 2) {
              return {
                text: JSON.stringify({
                  thought: "Wave 2 independent verify of A1 while echoing stale criterion text",
                  action: "verify",
                  waveGoal: "Verify A1",
                  dispatches: [
                    {
                      agentKey: "exec_2",
                      taskTitle: "Verify A1",
                      instructions: "Verify A1",
                      mode: "read-only",
                      dependsOnArtifacts: ["A1"],
                      dependsOnDispatchIndices: null,
                      verifyArtifactId: "A1",
                      expectedOutput: "Verdict",
                      perspective: "adversarial",
                      premiseIds: ["req:mission"],
                      correlationGroup: null,
                      supersedesArtifactId: null,
                      hedgeForArtifactId: null,
                    },
                  ],
                  missionChecklist: [
                    {
                      id: "M1",
                      label: "Validate boundary",
                      checkableCriterion: "Check empty array",
                      kind: "constraint",
                      status: "pending",
                      evidenceArtifactIds: [],
                    },
                  ],
                  hypotheses: [],
                  convergenceAssessment: null,
                  synthesisGuidance: null,
                }),
                usage: null,
              };
            }
            if (planCall === 3) {
              return {
                text: JSON.stringify({
                  thought: "Wave 3 counterexample check of A2",
                  action: "verify",
                  waveGoal: "Verify A2",
                  dispatches: [
                    {
                      agentKey: "exec_1",
                      taskTitle: "Verify A2",
                      instructions: "Verify A2",
                      mode: "read-only",
                      dependsOnArtifacts: ["A2"],
                      dependsOnDispatchIndices: null,
                      verifyArtifactId: "A2",
                      expectedOutput: "Verdict",
                      perspective: "adversarial",
                      premiseIds: ["req:mission"],
                      correlationGroup: null,
                      supersedesArtifactId: null,
                      hedgeForArtifactId: null,
                    },
                  ],
                  missionChecklist: [],
                  hypotheses: [],
                  convergenceAssessment: null,
                  synthesisGuidance: null,
                }),
                usage: null,
              };
            }
            return {
              text: JSON.stringify({
                thought: "Synthesize",
                action: "synthesize",
                waveGoal: "Synthesize",
                dispatches: [],
                missionChecklist: [],
                hypotheses: [],
                convergenceAssessment: null,
                synthesisGuidance: null,
              }),
              usage: null,
            };
          },
          runExecutor: async (req) => {
            const verifyTarget = /Candidate Artifact (A\d+)/i.exec(req.prompt)?.[1] ?? null;
            if (verifyTarget === "A1") {
              return {
                status: "completed",
                text: JSON.stringify({
                  verdict: "verified",
                  rationale: "Confirmed M1",
                  keyFindings: ["Confirmed in src/a.ts:1"],
                  counterexamples: [],
                  confidence: "high",
                  criterionResults: [{ criterionId: "M1", satisfied: true, rationale: "Independent pass", evidenceSource: "src/a.ts:1" }],
                }),
                usage: { inputTokens: 30, outputTokens: 15, cachedInputTokens: 0, totalTokens: 45 },
                toolCalls: 0,
                error: null,
              };
            }
            if (verifyTarget === "A2") {
              return {
                status: "completed",
                text: JSON.stringify({
                  verdict: "issues-found",
                  rationale: "Falsified M1 on empty nested slice",
                  keyFindings: ["Fails on nested empty slice"],
                  counterexamples: ["[] inside nested object throws"],
                  confidence: "high",
                  criterionResults: [{ criterionId: "M1", satisfied: false, rationale: "Falsified", evidenceSource: "src/b.ts:9" }],
                }),
                usage: { inputTokens: 30, outputTokens: 15, cachedInputTokens: 0, totalTokens: 45 },
                toolCalls: 0,
                error: null,
              };
            }
            return {
              status: "completed",
              text: JSON.stringify({
                keyFindings: [`Checked ${req.taskTitle} in src/a.ts:1`],
                evidenceSources: [{ kind: "file", locator: "src/a.ts:1", verifiedByTool: true }],
                criterionResults: [{ criterionId: "M1", satisfied: true, rationale: "Self-checked", evidenceSource: "src/a.ts:1" }],
              }),
              usage: { inputTokens: 30, outputTokens: 15, cachedInputTokens: 0, totalTokens: 45 },
              toolCalls: 0,
              error: null,
            };
          },
        },
        new AbortController().signal,
      );

      // Wave 1 primary snapshots must never jump to "verified"
      const wave1Statuses = statusSnapshots.filter((s) => s.wave <= 1).map((s) => s.status);
      assert.equal(wave1Statuses.includes("verified"), false, `Wave 1 primary artifacts must not mark M1 verified: ${JSON.stringify(wave1Statuses)}`);

      // Wave 2 independent verifier must promote M1 to "verified"
      const wave2Statuses = statusSnapshots.filter((s) => s.wave === 2).map((s) => s.status);
      assert.equal(wave2Statuses.includes("verified"), true, `Wave 2 independent verification must promote M1 to verified: ${JSON.stringify(wave2Statuses)}`);

      // Final M1 state after Wave 3 falsification must be demoted to "in-progress" and preserve sharpened criterion
      const finalM1 = outcome.view.missionChecklist?.find((m) => m.id === "M1");
      assert.ok(finalM1);
      assert.equal(finalM1.status, "in-progress");
      assert.match(finalM1.checkableCriterion ?? "", /\(Sharpened across/i);

      // Coherence evaluation must treat demoted M1 as unresolved on non-Harbor runs
      const coherence = evaluateSynthesisCoherence({
        synthesisText: "## Synthesis\nChecklist summary.",
        claimPool: null,
        blackboard: outcome.view.blackboard,
        blueprint: runBp,
        missionChecklist: outcome.view.missionChecklist,
      });
      assert.equal(coherence.passed, false);
      assert.ok(coherence.detectedIssues.some((i) => /unresolved binary checkable/i.test(i)));
    });

    it("replayBenchmarkTrace replays an exported empty-wave (waves: []) fixture cleanly with wavesExecuted === 0", async () => {
      const { config, blueprint } = buildTeam({ verificationPolicy: "off" });
      const emptyView: OrchestratorRunView = {
        runId: "run-empty-waves",
        sessionId: "sess-empty",
        prompt: "Empty wave trace",
        status: "failed",
        phase: "done",
        wave: 0,
        maxWaves: 4,
        config,
        blueprint,
        waves: [],
        blackboard: [],
        synergiesTriggered: [],
        synthesis: null,
        synthesisPath: null,
        failure: "Aborted before Wave 1",
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
        createdAt: "2026-12-18T12:00:00.000Z",
        startedAt: "2026-12-18T12:00:00.000Z",
        endedAt: "2026-12-18T12:00:01.000Z",
      };

      const fixture = exportRunTraceToBenchmarkFixture(emptyView);
      assert.equal(fixture.waves.length, 0);

      const replayed = await replayBenchmarkTrace(fixture);
      assert.equal(replayed.wavesExecuted, 0);
      assert.equal(replayed.artifactCount, 0);
      assert.equal(replayed.status, "failed");
      assert.equal(replayed.statusMatched, true);
      assert.equal(replayed.wavesMatched, true);
      assert.equal(replayed.artifactsMatched, true);
      assert.equal(replayed.deterministicMatch, true);
    });
  });
});
