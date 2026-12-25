import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CrossInhibitoryStoppingGuard,
  LyapunovProgressGuard,
  ORCHESTRATOR_VERDICT_JSON_SCHEMA,
  ORCHESTRATOR_WAVE_JSON_SCHEMA,
  ORTHOGONAL_MECHANISM_AXES,
  OrchestratorTruthMaintenanceGraph,
  buildBlackboardArtifact,
  buildExecutorTaskPrompt,
  buildOrchestratorWaveJsonSchema,
  buildOrchestratorWavePrompt,
  buildSmartPresets,
  clipAtWordBoundary,
  compileTeamBlueprint,
  computeConvergenceMetrics,
  enterCriterionChecks,
  evaluateSynthesisCoherence,
  inferAgentCapabilityProfile,
  isIndependentVerification,
  isPlaceholderEvidenceValue,
  makeModelRefKey,
  normalizeOrchestratorConfig,
  parseWaveDecision,
  poolBlackboardClaims,
  resolveModelLineage,
  runOrchestratorEngine,
  sanitizeToolTraceLocator,
  selectBestHarborCandidate,
  withOpenCriteria,
  type CompiledExecutorSpec,
  type ExecutorRunRequest,
  type HarborVerificationSummary,
  type OrchestratorArtifact,
  type OrchestratorCalibrationUpdate,
  type OrchestratorCatalogEntry,
  type OrchestratorControlRequest,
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
      // These tests are about the waves the Lead plans; a team left to itself converges instead.
      executionRegime: "coordinated-team",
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
      assert.match(medPrompt, /Tie every finding, be it a lesion, a defect or a line of code, to the exact file and slice, line or coordinate/i);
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

      // Only what is a path goes into the list of files, not the words around it
      const listed = buildBlackboardArtifact({
        artifactId: "A2",
        wave: 1,
        dispatchId: "d2",
        executor: blueprint.executors[0]!,
        mode: "workspace-write",
        taskTitle: "Fix",
        rawText: [
          "### Files Modified",
          "- `src/transpose.py` (one line)",
          "- **docs/a.md**: the example",
          "- [src/grep.py](src/grep.py)",
          "- src/two_bucket.py:12-14, src/x.py",
          "- .gitignore",
          "- __init__.py",
          "- Makefile",
          "- My scratch files are elsewhere.",
          "- This and nothing else, e.g. no tests",
        ].join("\n"),
        verifyArtifactId: null,
        createdAt: "2026-12-18T12:00:00.000Z",
      });
      assert.deepEqual(listed.filesModified, ["src/transpose.py", "docs/a.md", "src/grep.py", "src/two_bucket.py", ".gitignore", "__init__.py", "Makefile"]);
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
      assert.match(synth, /^> \*Problem-space extractive synthesis/, "by this line the interface knows that no model wrote it");
      assert.match(synth, /### Fault Lines & Open Uncertainties/);
      assert.match(synth, /0 fault line\(s\), and 2 open uncertainties/);
    });
  });

  describe("P1: Binary rubric schemas, independent extraction, stopping & Harbor supremacy", () => {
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

    it("takes a criterion as met once every check of the latest round says so, whichever ends last", () => {
      const checklist: OrchestratorMissionItem[] = [
        { id: "M1", label: "Null safety", checkableCriterion: "Null payloads are refused", status: "pending" },
        { id: "M2", label: "Names", checkableCriterion: "No public name changes", status: "pending" },
      ];
      const says = (satisfied: boolean) => [{ criterionId: "M1", satisfied, rationale: "Looked", evidenceSource: "src/a.ts:1" }];
      const status = (...rounds: Array<[wave: number, satisfied: boolean]>) =>
        rounds.reduce((list, [wave, satisfied]) => enterCriterionChecks(list, says(satisfied), wave), checklist).map((m) => m.status);

      assert.deepEqual(status([2, true]), ["verified", "pending"], "nobody has looked at M2");
      assert.deepEqual(status([2, true], [2, false]), ["in-progress", "pending"]);
      assert.deepEqual(status([2, false], [2, true]), ["in-progress", "pending"], "the order of finishing decides nothing");
      assert.deepEqual(status([2, false], [4, true]), ["verified", "pending"], "a later round counts");
      assert.deepEqual(status([2, true], [4, false]), ["in-progress", "pending"]);
    });

    it("reports open checkable criteria on non-Harbor runs while preserving E_strict Harbor supremacy", () => {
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

      const text = evaluateSynthesisCoherence({
        synthesisText: "## Problem Synthesis\nParser updated in src/parser.ts:10.",
        claimPool: null,
        blackboard: [art],
        blueprint,
      });
      const nonHarbor = withOpenCriteria(text, checklist, null);
      assert.equal(nonHarbor.openCriteriaCount, 1);
      assert.ok(nonHarbor.detectedIssues.some((i) => /unresolved binary checkable/i.test(i)));

      // With Harbor summary present (failed or passed), Harbor remains authoritative and checklist doesn't override E_strict
      const withHarbor = withOpenCriteria(
        text,
        checklist,
        makeHarbor({ status: "failed", exitCode: 1, passedTests: 8, executedTests: 10 }),
      );
      assert.equal(withHarbor.detectedIssues.some((i) => /unresolved binary checkable/i.test(i)), false);
      // A project without tests has nothing that could outrank them
      const withoutTests = withOpenCriteria(text, checklist, makeHarbor({ status: "skipped", passedTests: null, executedTests: null }));
      assert.equal(withoutTests.openCriteriaCount, 1);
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
      const plain27b = inferAgentCapabilityProfile({ providerId: "api", modelId: "qwen3-27b", displayLabel: "Qwen3 27B", locality: "local", supportsTools: false });
      assert.equal(plain27b.domains.includes("research-advising"), false, "its size makes no model an advisor");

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
      assert.match(wave1Prompt, /for anything else an independent aspect of the request itself/, "not every request is about code");

      // The team is put together before the task is known, so a role names no code axis
      const trio = buildTeam({ executors: [1, 2, 3].map(() => ({ providerId: "claude", modelId: "claude-sonnet-4" })) });
      assert.equal(trio.blueprint.executors[2]!.role, "Parallel Specialist #3");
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

  describe("Gate 2 Regressions: Surrogate safety and checklist integrity", () => {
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

    it("enforces checklist status integrity across primary artifacts, verifier confirmation, and falsification demotion", async () => {
      // Wave 1: what a primary says of its own work (satisfied:true) must not mark "verified".
      // Wave 2: independent verification promotes to "verified".
      // Wave 3: falsification (satisfied:false) demotes back to "in-progress", and the Lead cannot overrule it.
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
                missionChecklist: [{ id: "M1", label: "Validate boundary", status: "verified", evidenceArtifactIds: ["A1"] }],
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

      // Wave 3 falsified M1, so it stays open although the Lead calls it verified when it asks for the answer
      const finalM1 = outcome.view.missionChecklist?.find((m) => m.id === "M1");
      assert.ok(finalM1);
      assert.equal(finalM1.status, "in-progress");
      assert.equal(finalM1.checkableCriterion, "Check empty array");

      // The run must report the demoted M1 as open
      const coherence = outcome.view.synthesisCoherence;
      assert.equal(coherence?.openCriteriaCount, 1);
      assert.ok(coherence.detectedIssues.some((i) => /unresolved binary checkable/i.test(i)));
    });

  });
});
