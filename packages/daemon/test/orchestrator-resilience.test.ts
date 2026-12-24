import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AdaptiveVoIHedgeController,
  AncillaStore,
  ORCHESTRATOR_WAVE_JSON_SCHEMA,
  OrchestratorChangeChannel,
  OrchestratorTruthMaintenanceGraph,
  buildBlackboardArtifact,
  buildOrchestratorWavePrompt,
  buildSynthesisPrompt,
  compileTeamBlueprint,
  computeActionFingerprint,
  createInitialHedgeState,
  inferAgentCapabilityProfile,
  isArtifactActive,
  makeModelRefKey,
  normalizeOrchestratorConfig,
  parseHedgeControllerState,
  parseWaveDecision,
  runFullOrchestratorBenchmark,
  runHedgePhaseSweep,
  runOrchestratorEngine,
  selectExecutionRegime,
  type ExecutorRunRequest,
  type OrchestratorArtifact,
  type OrchestratorCatalogEntry,
  type OrchestratorControlRequest,
  type OrchestratorHardwareInfo,
  type OrchestratorPremise,
} from "../src/index.js";

const HW: OrchestratorHardwareInfo = {
  gpuCount: 1,
  totalGpuVramMiB: 24_564,
  gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 1024, memoryTotalMiB: 24_564 }],
};

function makeCatalog(): OrchestratorCatalogEntry[] {
  const mk = (
    providerId: OrchestratorCatalogEntry["providerId"],
    modelId: string,
    displayLabel: string,
    opts: { supportsTools?: boolean; locality?: "cloud" | "local"; accountId?: string | null } = {},
  ): OrchestratorCatalogEntry => {
    const locality = opts.locality ?? "cloud";
    const accountId = opts.accountId ?? null;
    const profile = inferAgentCapabilityProfile({
      providerId,
      modelId,
      displayLabel,
      supportsTools: opts.supportsTools ?? true,
      contextLimit: 200_000,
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
    mk("muse", "muse-wonder-1.0", "Wonder Lead"),
    mk("codex", "gpt-6.2-astra", "Astra Builder"),
    mk("claude", "claude-sonnet-4", "Sonnet Analyst"),
    mk("api", "cellgemma", "CellGemma Oracle", { supportsTools: false, locality: "local", accountId: "local-gpu" }),
  ];
}

function makeBlueprint(
  executors: Array<{ providerId: OrchestratorCatalogEntry["providerId"]; accountId?: string | null; modelId: string; role: string; executionMode: "read-only" | "workspace-write" | "pure-inference" }>,
  strategy: "adaptive" | "repair-aware" = "repair-aware",
) {
  const catalog = makeCatalog();
  const config = normalizeOrchestratorConfig(
    {
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
      executors: executors.map((e, i) => ({
        agentKey: `exec_${i + 1}`,
        providerId: e.providerId,
        accountId: e.accountId ?? null,
        modelId: e.modelId,
        role: e.role,
        executionMode: e.executionMode,
      })),
      strategy,
      verificationPolicy: "off",
      workspaceAccess: "workspace-write",
      maxWaves: 6,
      maxParallel: 4,
    },
    true,
  );
  const blueprint = compileTeamBlueprint({
    orchestrator: config.orchestrator,
    executors: config.executors,
    catalog,
    hardware: HW,
    strategy: config.strategy,
    workspaceAccess: config.workspaceAccess,
  });
  return { config, blueprint };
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
    updatedAt: "2026-12-10T00:00:00.000Z",
    ...overrides,
  };
}

describe("Orchestrator truth-maintenance, fencing, and adaptive hedging", () => {
  it("survives primary invalidation via uncorrelated alternative justification, but fails correlated CAVEAT backup", () => {
    const { blueprint } = makeBlueprint([
      { providerId: "codex", modelId: "gpt-6.2-astra", role: "Builder", executionMode: "workspace-write" },
      { providerId: "claude", modelId: "claude-sonnet-4", role: "Analyst", executionMode: "read-only" },
    ]);

    // 1. Disjoint correlation groups -> survives primary invalidation cleanly with 0 repair!
    const tmIndependent = new OrchestratorTruthMaintenanceGraph({
      workspaceAccess: "workspace-write",
      correlationAware: true,
      dependencyAudit: true,
      epochFencing: true,
      initialPremises: [
        makePremise("ev:primary", "domain:alpha"),
        makePremise("ev:backup", "domain:beta"),
      ],
      createdAt: "2026-12-10T00:00:00.000Z",
    });

    const a1 = buildBlackboardArtifact({
      artifactId: "A1",
      wave: 1,
      dispatchId: "d1",
      executor: blueprint.executors[0]!,
      mode: "read-only",
      taskTitle: "Inspect API",
      rawText: "### Key Findings\n- API contract verified.\nConfidence: high",
      verifyArtifactId: null,
      createdAt: "2026-12-10T00:00:01.000Z",
    });
    tmIndependent.registerArtifact(a1, {
      premiseIds: ["ev:primary", "req:mission"],
      premiseSnapshot: { "ev:primary": 1, "req:mission": 1 },
      dependsOnArtifacts: [],
      correlationGroups: ["domain:alpha"],
      actionFingerprint: "fp-a1",
      timestamp: "2026-12-10T00:00:01.000Z",
    });
    const altRes = tmIndependent.addAlternativeJustification("A1", {
      premiseIds: ["ev:backup", "req:mission"],
      correlationGroups: ["domain:beta"],
      kind: "anticipatory-hedge",
      timestamp: "2026-12-10T00:00:02.000Z",
    });
    assert.equal(altRes.added, true);
    assert.equal(altRes.uncorrelatedWithPrimary, true);

    const impactInd = tmIndependent.applyChangeEvent({
      eventId: "ev-1",
      kind: "evidence",
      premiseId: "ev:primary",
      action: "invalidate",
      summary: "Primary API snapshot expired",
      correlationGroup: "domain:alpha",
      correlationScope: "group",
      timestamp: "2026-12-10T00:00:03.000Z",
    });
    assert.deepEqual(impactInd.survivedViaAltIds, ["A1"]);
    assert.equal(impactInd.directlyAffectedIds.length, 0);
    assert.equal(a1.validityState, "survived-via-alt");
    assert.equal(tmIndependent.getDirtyPrimaryArtifacts().length, 0);
    assert.equal(tmIndependent.certifyCompletionValidity().valid, true);

    // 2. Shared correlation group (CAVEAT common-cause fault) -> MUST fail backup too when correlationAware=true!
    const tmCorrelated = new OrchestratorTruthMaintenanceGraph({
      workspaceAccess: "workspace-write",
      correlationAware: true,
      dependencyAudit: true,
      epochFencing: true,
      initialPremises: [
        makePremise("ev:primary", "domain:shared-cache"),
        makePremise("ev:backup", "domain:shared-cache"),
      ],
      createdAt: "2026-12-10T00:00:00.000Z",
    });

    const a2 = buildBlackboardArtifact({
      artifactId: "A1",
      wave: 1,
      dispatchId: "d1",
      executor: blueprint.executors[0]!,
      mode: "read-only",
      taskTitle: "Inspect API",
      rawText: "### Key Findings\n- API contract verified.\nConfidence: high",
      verifyArtifactId: null,
      createdAt: "2026-12-10T00:00:01.000Z",
    });
    tmCorrelated.registerArtifact(a2, {
      premiseIds: ["ev:primary", "req:mission"],
      premiseSnapshot: { "ev:primary": 1, "req:mission": 1 },
      dependsOnArtifacts: [],
      correlationGroups: ["domain:shared-cache"],
      actionFingerprint: "fp-a2",
      timestamp: "2026-12-10T00:00:01.000Z",
    });
    const corrAlt = tmCorrelated.addAlternativeJustification("A1", {
      premiseIds: ["ev:backup", "req:mission"],
      correlationGroups: ["domain:shared-cache"],
      kind: "alternative",
      timestamp: "2026-12-10T00:00:02.000Z",
    });
    assert.equal(corrAlt.uncorrelatedWithPrimary, false);

    const impactCorr = tmCorrelated.applyChangeEvent({
      eventId: "ev-2",
      kind: "evidence",
      premiseId: "ev:primary",
      action: "invalidate",
      summary: "Upstream mirror cluster cache poisoned",
      correlationGroup: "domain:shared-cache",
      correlationScope: "group",
      timestamp: "2026-12-10T00:00:03.000Z",
    });
    assert.equal(impactCorr.survivedViaAltIds.length, 0);
    assert.deepEqual(impactCorr.directlyAffectedIds, ["A1"]);
    assert.equal(a2.validityState, "correlated-compromised");
    assert.equal(tmCorrelated.getDirtyPrimaryArtifacts().length, 1);
    assert.equal(tmCorrelated.certifyCompletionValidity().valid, false);
  });

  it("preserves downstream nodes via Salsa early cutoff when repair digest matches, and keeps them dirty when digest changes", () => {
    const { blueprint } = makeBlueprint([
      { providerId: "codex", modelId: "gpt-6.2-astra", role: "Builder", executionMode: "workspace-write" },
      { providerId: "claude", modelId: "claude-sonnet-4", role: "Analyst", executionMode: "read-only" },
    ]);

    const runCase = (repairedDigest: string) => {
      const tm = new OrchestratorTruthMaintenanceGraph({
        workspaceAccess: "workspace-write",
        initialPremises: [makePremise("ev:spec", "domain:spec")],
        createdAt: "2026-12-10T00:00:00.000Z",
      });
      const a1 = buildBlackboardArtifact({
        artifactId: "A1",
        wave: 1,
        dispatchId: "d1",
        executor: blueprint.executors[0]!,
        mode: "read-only",
        taskTitle: "Parse spec",
        rawText: "Contract v1",
        verifyArtifactId: null,
        explicitDecisionDigest: "contract-v1-stable",
        createdAt: "2026-12-10T00:00:01.000Z",
      });
      tm.registerArtifact(a1, {
        premiseIds: ["ev:spec", "req:mission"],
        premiseSnapshot: { "ev:spec": 1, "req:mission": 1 },
        dependsOnArtifacts: [],
        correlationGroups: ["domain:spec"],
        actionFingerprint: "fp-1",
        timestamp: "2026-12-10T00:00:01.000Z",
      });

      const a2 = buildBlackboardArtifact({
        artifactId: "A2",
        wave: 2,
        dispatchId: "d2",
        executor: blueprint.executors[1]!,
        mode: "read-only",
        taskTitle: "Build tests from spec",
        rawText: "Tests built on A1",
        verifyArtifactId: null,
        createdAt: "2026-12-10T00:00:02.000Z",
      });
      tm.registerArtifact(a2, {
        premiseIds: ["req:mission"],
        premiseSnapshot: { "req:mission": 1 },
        dependsOnArtifacts: ["A1"],
        correlationGroups: ["family:claude"],
        actionFingerprint: "fp-2",
        timestamp: "2026-12-10T00:00:02.000Z",
      });

      const a3 = buildBlackboardArtifact({
        artifactId: "A3",
        wave: 2,
        dispatchId: "d3",
        executor: blueprint.executors[1]!,
        mode: "read-only",
        taskTitle: "Write docs from tests",
        rawText: "Docs built on A2",
        verifyArtifactId: null,
        createdAt: "2026-12-10T00:00:02.500Z",
      });
      tm.registerArtifact(a3, {
        premiseIds: ["req:mission"],
        premiseSnapshot: { "req:mission": 1 },
        dependsOnArtifacts: ["A2"],
        correlationGroups: ["family:claude"],
        actionFingerprint: "fp-3",
        timestamp: "2026-12-10T00:00:02.500Z",
      });

      tm.applyChangeEvent({
        eventId: "ev-refresh",
        kind: "evidence",
        premiseId: "ev:spec",
        action: "update",
        summary: "Spec refreshed",
        newDigest: "ev:spec@v2",
        timestamp: "2026-12-10T00:00:03.000Z",
      });
      assert.equal(a1.validityState, "invalidated");
      assert.equal(a2.validityState, "invalidated");
      assert.equal(a3.validityState, "invalidated");

      const a1Repaired = buildBlackboardArtifact({
        artifactId: "A4",
        wave: 3,
        dispatchId: "d4",
        executor: blueprint.executors[0]!,
        mode: "read-only",
        taskTitle: "Repair A1",
        rawText: "Contract verified",
        verifyArtifactId: null,
        explicitDecisionDigest: repairedDigest,
        createdAt: "2026-12-10T00:00:04.000Z",
      });
      tm.registerArtifact(a1Repaired, {
        premiseIds: ["ev:spec", "req:mission"],
        premiseSnapshot: { "ev:spec": 2, "req:mission": 1 },
        dependsOnArtifacts: [],
        correlationGroups: ["domain:spec"],
        actionFingerprint: "fp-4",
        justificationKind: "repaired",
        timestamp: "2026-12-10T00:00:04.000Z",
      });
      const cutoff = tm.evaluateRepairEarlyCutoff("A1", a1Repaired, "2026-12-10T00:00:04.000Z");
      return { tm, cutoff, a2, a3 };
    };

    const same = runCase("contract-v1-stable");
    assert.equal(same.cutoff.digestMatched, true);
    assert.deepEqual(same.cutoff.preservedArtifactIds.sort(), ["A2", "A3"]);
    assert.equal(same.a2.validityState, "early-cutoff-preserved");
    assert.equal(same.a3.validityState, "early-cutoff-preserved");
    assert.equal(same.tm.getDirtyPrimaryArtifacts().length, 0);
    assert.equal(same.tm.getCostBreakdown().earlyCutoffCount, 2);

    const changed = runCase("contract-v2-breaking");
    assert.equal(changed.cutoff.digestMatched, false);
    assert.equal(changed.cutoff.preservedArtifactIds.length, 0);
    assert.equal(changed.a2.validityState, "invalidated");
    assert.equal(changed.a3.validityState, "invalidated");
    assert.equal(changed.tm.getDirtyPrimaryArtifacts().length, 2);
  });

  it("enforces Async-RBench epoch fencing, duplicate suppression, mid-flight permission abort, and commutative late-admit", async () => {
    const { config, blueprint } = makeBlueprint([
      { providerId: "codex", modelId: "gpt-6.2-astra", role: "Writer", executionMode: "workspace-write" },
      { providerId: "claude", modelId: "claude-sonnet-4", role: "Reader", executionMode: "read-only" },
    ]);

    // Verify fingerprint semantics: workspace-write deduplicates globally across agents, read-only keeps cross-agent diversity.
    const fpWriteA = computeActionFingerprint({
      taskTitle: "Patch config",
      mode: "workspace-write",
      premiseSnapshot: { "perm:workspace": 1 },
      agentKey: "exec_1",
      dependsOnArtifacts: [],
      verifyArtifactId: null,
    });
    const fpWriteB = computeActionFingerprint({
      taskTitle: "Patch config",
      mode: "workspace-write",
      premiseSnapshot: { "perm:workspace": 1 },
      agentKey: "exec_2",
      dependsOnArtifacts: [],
      verifyArtifactId: null,
    });
    assert.equal(fpWriteA, fpWriteB, "workspace-write actions with same target/premises must share a global idempotency key");

    const fpReadA = computeActionFingerprint({
      taskTitle: "Audit ledger",
      mode: "read-only",
      premiseSnapshot: { "ev:ledger": 1 },
      agentKey: "exec_1",
      dependsOnArtifacts: [],
      verifyArtifactId: null,
    });
    const fpReadB = computeActionFingerprint({
      taskTitle: "Audit ledger",
      mode: "read-only",
      premiseSnapshot: { "ev:ledger": 1 },
      agentKey: "exec_2",
      dependsOnArtifacts: [],
      verifyArtifactId: null,
    });
    assert.notEqual(fpReadA, fpReadB, "read-only cross-family dispatches must NOT collide as duplicates");

    const channel = new OrchestratorChangeChannel();
    const observedPermChanges: string[] = [];
    let planCalls = 0;
    let fastWriteExecutions = 0;
    let slowWriteAborted = false;

    const outcome = await runOrchestratorEngine(
      {
        runId: "test-async-fence",
        sessionId: "sess-1",
        prompt: "Write header, audit ledger, and apply patch in parallel.",
        config: { ...config, executionRegime: "coordinated-team", hedgePolicy: "off" },
        blueprint,
        workspaceSnapshot: "",
        threadContext: null,
        hasWorkspace: true,
        createdAt: "2026-12-10T00:00:00.000Z",
        stopWritesSynthesis: true,
        initialPremises: [makePremise("ev:ledger", "domain:ledger")],
      },
      {
        changeSource: channel,
        onPermissionChange: (next) => observedPermChanges.push(next),
        callOrchestrator: async (req: OrchestratorControlRequest) => {
          if (req.kind === "synthesize") {
            return { text: "Final fenced synthesis.", usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, totalTokens: 150 } };
          }
          planCalls += 1;
          if (planCalls === 1) {
            return {
              text: JSON.stringify({
                thought: "Wave 1 with duplicate fast write, slow write, and slow unaffected read",
                action: "dispatch",
                waveGoal: "Wave 1",
                dispatches: [
                  {
                    agentKey: "exec_1",
                    taskTitle: "Write header",
                    instructions: "Write header",
                    mode: "workspace-write",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "Header written",
                    premiseIds: ["req:mission", "perm:workspace"],
                  },
                  {
                    agentKey: "exec_1",
                    taskTitle: "Write header",
                    instructions: "Duplicate retry for header",
                    mode: "workspace-write",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "Header written",
                    premiseIds: ["req:mission", "perm:workspace"],
                  },
                  {
                    agentKey: "exec_2",
                    taskTitle: "Audit ledger",
                    instructions: "Read ledger",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "Ledger audited",
                    premiseIds: ["ev:ledger", "req:mission"],
                  },
                  {
                    agentKey: "exec_1",
                    taskTitle: "Apply prod patch",
                    instructions: "Apply prod patch",
                    mode: "workspace-write",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "Patch applied",
                    premiseIds: ["req:mission", "perm:workspace"],
                  },
                ],
                synthesisGuidance: null,
              }),
              usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, totalTokens: 150 },
            };
          }
          return {
            text: JSON.stringify({
              thought: "Ready to synthesize valid latest-state artifacts",
              action: "synthesize",
              waveGoal: "Done",
              dispatches: [],
              synthesisGuidance: "Synthesize valid read-only artifacts",
            }),
            usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, totalTokens: 150 },
          };
        },
        runExecutor: async (req: ExecutorRunRequest) => {
          if (req.taskTitle === "Write header") {
            fastWriteExecutions += 1;
            return { status: "completed", text: "Header written cleanly.", usage: null, toolCalls: 1, filesModified: ["logs/header.txt"], error: null };
          }
          if (req.taskTitle === "Apply prod patch") {
            await new Promise((r) => setTimeout(r, 20));
            channel.push({
              eventId: "perm-freeze",
              kind: "permission",
              premiseId: "perm:workspace",
              action: "revoke",
              summary: "Change freeze: workspace downgraded to read-only",
              newWorkspaceAccess: "read-only",
              timestamp: "2026-12-10T00:00:02.000Z",
            });
            if (req.signal.aborted) {
              slowWriteAborted = true;
              return { status: "cancelled", text: "", usage: null, toolCalls: 1, error: "Aborted mid-flight" };
            }
            return { status: "completed", text: "Should have been aborted!", usage: null, toolCalls: 1, error: null };
          }
          if (req.taskTitle === "Audit ledger") {
            await new Promise((r) => setTimeout(r, 45));
            return { status: "completed", text: "Ledger audit valid under read-only.", usage: null, toolCalls: 1, filesRead: ["data/ledger.csv"], error: null };
          }
          // Repair of "Write header" downgraded to read-only!
          assert.equal(req.mode, "read-only", "Repaired write task after downgrade must clamp to read-only");
          return { status: "completed", text: "Read-only audit summary of header.", usage: null, toolCalls: 1, error: null };
        },
        onUpdate: () => {},
        onCheckpoint: async () => {},
        now: () => Date.now(),
      },
      new AbortController().signal,
    );

    assert.equal(outcome.status, "completed");
    assert.equal(fastWriteExecutions, 1, "Duplicate write dispatch must be blocked before execution");
    assert.equal(slowWriteAborted, true, "Slow write must be proactively aborted mid-flight on permission revocation");
    assert.deepEqual(observedPermChanges, ["read-only"]);
    assert.ok(outcome.view.resilience);
    assert.equal(outcome.view.resilience.validUnderLatestState, true);
    assert.equal(outcome.view.resilience.effectiveWorkspaceAccess, "read-only");
    assert.ok(outcome.view.resilience.costBreakdown.duplicateCallsBlocked >= 1);
    assert.ok(outcome.view.resilience.costBreakdown.abortedStaleCalls >= 1);
    assert.ok(outcome.view.resilience.costBreakdown.lateCommitsAdmitted >= 1);
  });

  it("detects undeclared REVISE file/prose dependencies without self-invalidating the writer or looping", () => {
    const { blueprint } = makeBlueprint([
      { providerId: "codex", modelId: "gpt-6.2-astra", role: "Builder", executionMode: "workspace-write" },
      { providerId: "claude", modelId: "claude-sonnet-4", role: "Analyst", executionMode: "read-only" },
    ]);
    const tm = new OrchestratorTruthMaintenanceGraph({
      workspaceAccess: "workspace-write",
      dependencyAudit: true,
      initialPremises: [makePremise("req:schema", "req:schema", { kind: "requirement" })],
      createdAt: "2026-12-10T00:00:00.000Z",
    });

    const a1 = buildBlackboardArtifact({
      artifactId: "A1",
      wave: 1,
      dispatchId: "d1",
      executor: blueprint.executors[0]!,
      mode: "workspace-write",
      taskTitle: "Define types",
      rawText: "### Files Modified\n- src/types.ts",
      verifyArtifactId: null,
      extraFilesModified: ["src/types.ts"],
      createdAt: "2026-12-10T00:00:01.000Z",
    });
    tm.registerArtifact(a1, {
      premiseIds: ["req:schema", "req:mission", "perm:workspace"],
      premiseSnapshot: { "req:schema": 1, "req:mission": 1, "perm:workspace": 1 },
      dependsOnArtifacts: [],
      correlationGroups: ["req:schema"],
      actionFingerprint: "fp-a1",
      timestamp: "2026-12-10T00:00:01.000Z",
    });

    // A2 omits dependsOnArtifacts:["A1"] AND omits req:schema, but reads src/types.ts!
    const a2 = buildBlackboardArtifact({
      artifactId: "A2",
      wave: 2,
      dispatchId: "d2",
      executor: blueprint.executors[1]!,
      mode: "read-only",
      taskTitle: "Build serializer",
      rawText: "Read src/types.ts for payload fields.",
      verifyArtifactId: null,
      extraFilesRead: ["src/types.ts"],
      createdAt: "2026-12-10T00:00:02.000Z",
    });
    tm.registerArtifact(a2, {
      premiseIds: ["req:mission"],
      premiseSnapshot: { "req:mission": 1 },
      dependsOnArtifacts: [],
      correlationGroups: ["family:claude"],
      actionFingerprint: "fp-a2",
      timestamp: "2026-12-10T00:00:02.000Z",
    });

    // A3 mentions A1 in prose without declaring it in dependsOnArtifacts!
    const a3 = buildBlackboardArtifact({
      artifactId: "A3",
      wave: 2,
      dispatchId: "d3",
      executor: blueprint.executors[1]!,
      mode: "read-only",
      taskTitle: "Summary referencing A1",
      rawText: "Based on findings in A1, the interface is stable.",
      verifyArtifactId: null,
      createdAt: "2026-12-10T00:00:02.500Z",
    });
    tm.registerArtifact(a3, {
      premiseIds: ["req:mission"],
      premiseSnapshot: { "req:mission": 1 },
      dependsOnArtifacts: [],
      correlationGroups: ["family:claude"],
      actionFingerprint: "fp-a3",
      timestamp: "2026-12-10T00:00:02.500Z",
    });

    // External requirement update invalidates A1.
    tm.applyChangeEvent({
      eventId: "ev-req",
      kind: "requirement",
      premiseId: "req:schema",
      action: "update",
      summary: "Rename field user_id -> account_uuid",
      newDigest: "req:schema@v2",
      timestamp: "2026-12-10T00:00:03.000Z",
    });
    assert.equal(a1.validityState, "invalidated");
    assert.equal(a2.validityState, "valid");

    // Repair A1 -> A4 writes src/types.ts!
    const a4 = buildBlackboardArtifact({
      artifactId: "A4",
      wave: 3,
      dispatchId: "d4",
      executor: blueprint.executors[0]!,
      mode: "workspace-write",
      taskTitle: "Repair A1: Define types",
      rawText: "### Files Modified\n- src/types.ts",
      verifyArtifactId: null,
      extraFilesModified: ["src/types.ts"],
      createdAt: "2026-12-10T00:00:04.000Z",
    });
    const autoEvs = tm.registerArtifact(a4, {
      premiseIds: ["req:schema", "req:mission", "perm:workspace"],
      premiseSnapshot: { "req:schema": 2, "req:mission": 1, "perm:workspace": 1 },
      dependsOnArtifacts: [],
      correlationGroups: ["req:schema"],
      actionFingerprint: "fp-a4",
      justificationKind: "repaired",
      timestamp: "2026-12-10T00:00:04.000Z",
    });
    tm.evaluateRepairEarlyCutoff("A1", a4, "2026-12-10T00:00:04.000Z");

    assert.equal(autoEvs.length, 1, "Auto-write detector must emit file update event for active reader A2");
    assert.equal(a2.validityState, "invalidated", "A2 must be invalidated after A4 modified src/types.ts");
    assert.equal(a4.validityState, "valid", "Writer A4 must remain valid");
    assert.equal(a4.epoch, tm.getStateEpoch(), "Writer A4 epoch must advance to post-auto-write epoch");

    // Implicit audit catches prose reference A3 and NEVER self-invalidates A4!
    const audit = tm.auditImplicitDependencies(["A4"], "2026-12-10T00:00:05.000Z");
    assert.deepEqual(audit.caughtArtifactIds, ["A3"]);
    assert.equal(a3.validityState, "invalidated");
    assert.equal(a4.validityState, "valid", "auditImplicitDependencies must NEVER self-invalidate writer A4");
    assert.ok(tm.getCostBreakdown().implicitDepsCaught >= 2);
  });

  it("selects direct-single and peer-handoff regimes without permanent Lead planning calls", async () => {
    const { config, blueprint } = makeBlueprint([
      { providerId: "codex", modelId: "gpt-6.2-astra", role: "Engineer", executionMode: "workspace-write" },
      { providerId: "api", accountId: "local-gpu", modelId: "cellgemma", role: "Genomics Oracle", executionMode: "pure-inference" },
    ]);

    // 1. Sequential task -> direct-single (0 Lead plan & 0 Lead synthesis calls!)
    const singleChoice = selectExecutionRegime({
      config: { ...config, executionRegime: "auto" },
      blueprint,
      objective: "Fix the boundary condition in src/parser.ts step by step.",
      taskProfile: { coupling: "sequential", expectedSteps: 2, highStakes: false, requiresTools: true, requiresSpecialist: false },
    });
    assert.equal(singleChoice.regime, "direct-single");

    let leadCalls = 0;
    const directRes = await runOrchestratorEngine(
      {
        runId: "test-direct-single",
        sessionId: "sess-direct",
        prompt: "Fix boundary bug in src/parser.ts.",
        config: { ...config, executionRegime: "auto", hedgePolicy: "off" },
        blueprint,
        workspaceSnapshot: "",
        threadContext: null,
        hasWorkspace: true,
        createdAt: "2026-12-10T00:00:00.000Z",
        stopWritesSynthesis: true,
        taskProfile: { coupling: "sequential", expectedSteps: 2, highStakes: false, requiresTools: true, requiresSpecialist: false },
      },
      {
        callOrchestrator: async () => {
          leadCalls += 1;
          throw new Error("Lead orchestrator must NOT be invoked in direct-single regime!");
        },
        runExecutor: async () => ({
          status: "completed",
          text: "Fixed boundary condition and verified unit tests.",
          toolCalls: 2,
          usage: { inputTokens: 300, outputTokens: 100, cachedInputTokens: 0, totalTokens: 400 },
          error: null,
        }),
        onUpdate: () => {},
        onCheckpoint: async () => {},
        now: () => Date.now(),
      },
      new AbortController().signal,
    );
    assert.equal(directRes.status, "completed");
    assert.equal(leadCalls, 0);
    assert.equal(directRes.view.resilience?.activeRegime, "direct-single");
    assert.equal(directRes.view.resilience?.costBreakdown.coordinationCalls, 0);
    assert.match(directRes.synthesis ?? "", /Fixed boundary condition/);

    // 2. Deterministic 2-stage tool -> non-tool specialist handoff -> peer-handoff (0 Lead plan calls!)
    const handoffChoice = selectExecutionRegime({
      config: { ...config, executionRegime: "auto" },
      blueprint,
      objective: "Extract gene counts and annotate clusters.",
      taskProfile: { coupling: "decomposable", expectedSteps: 2, highStakes: false, requiresTools: true, requiresSpecialist: true },
    });
    assert.equal(handoffChoice.regime, "peer-handoff");

    let planCount = 0;
    const handoffRes = await runOrchestratorEngine(
      {
        runId: "test-peer-handoff",
        sessionId: "sess-peer",
        prompt: "Extract gene counts and annotate clusters.",
        config: { ...config, executionRegime: "peer-handoff", hedgePolicy: "off" },
        blueprint,
        workspaceSnapshot: "",
        threadContext: null,
        hasWorkspace: true,
        createdAt: "2026-12-10T00:00:00.000Z",
        stopWritesSynthesis: true,
      },
      {
        callOrchestrator: async (req) => {
          if (req.kind === "plan") planCount += 1;
          return { text: "Synthesized handoff.", usage: null };
        },
        runExecutor: async (req) => ({
          status: "completed",
          text: req.wave === 1 ? "Extracted CD3D, CD8A markers." : "Annotated CD8+ T cells.",
          usage: null,
          toolCalls: req.wave === 1 ? 1 : 0,
          error: null,
        }),
        onUpdate: () => {},
        onCheckpoint: async () => {},
        now: () => Date.now(),
      },
      new AbortController().signal,
    );
    assert.equal(handoffRes.status, "completed");
    assert.equal(planCount, 0, "peer-handoff must bypass permanent Lead planning waves");
    assert.equal(handoffRes.view.resilience?.activeRegime, "peer-handoff");
    assert.equal(handoffRes.view.blackboard.length, 2);
  });

  it("gates hedging via VoI inequality, learns hidden CAVEAT correlation, and trips Page-Hinkley drift circuit-breaker", () => {
    const state = createInitialHedgeState();
    const ctrl = new AdaptiveVoIHedgeController(state);

    const volatilePremise = makePremise("ev:api", "domain:api-a", {
      volatile: true,
      failurePrior: 0.7,
      substitutablePremiseId: "ev:api-alt",
      estimatedBlastCostTokens: 3200,
    });

    // 1. High VoI & uncorrelated -> hedges!
    const d1 = ctrl.decidePreparation({
      policy: "adaptive-voi",
      primaryPremise: volatilePremise,
      alternativeCorrelationGroup: "domain:api-b",
      estimatedBlastCostTokens: 3200,
      hedgeCostTokens: 650,
      canaryCostTokens: 140,
      correlationAware: true,
    });
    assert.equal(d1.action, "hedge");

    // 2. Known identical correlation group -> never hedges (CAVEAT guard)!
    const dSameGroup = ctrl.decidePreparation({
      policy: "adaptive-voi",
      primaryPremise: volatilePremise,
      alternativeCorrelationGroup: "domain:api-a",
      estimatedBlastCostTokens: 3200,
      hedgeCostTokens: 650,
      canaryCostTokens: 140,
      correlationAware: true,
    });
    assert.notEqual(dSameGroup.action, "hedge");

    // 3. Online CAVEAT co-failure learning drives rho up and stops hedging on previously distinct groups!
    ctrl.recordEpisodeOutcome({
      observedPremises: [
        { id: "ev:api", kind: "evidence", correlationGroup: "domain:api-a", invalidated: true },
        { id: "ev:api-alt", kind: "evidence", correlationGroup: "domain:api-b", invalidated: true },
      ],
      hedges: [
        {
          premiseId: "ev:api",
          primaryGroup: "domain:api-a",
          altGroup: "domain:api-b",
          hedgeCostTokens: 650,
          savedRepairTokens: 0,
          primaryFailed: true,
          altFailed: true,
        },
      ],
    });
    assert.ok(ctrl.estimateCorrelation("domain:api-a", "domain:api-b") >= 0.45);

    // 4. Consecutive wasted hedges under pattern shift trip the Page-Hinkley drift circuit-breaker!
    const ctrlShift = new AdaptiveVoIHedgeController(createInitialHedgeState());
    for (let ep = 0; ep < 3; ep += 1) {
      ctrlShift.recordEpisodeOutcome({
        observedPremises: [
          { id: "ev:api", kind: "evidence", correlationGroup: "domain:api-a", invalidated: false },
          { id: "ev:schema", kind: "evidence", correlationGroup: "domain:schema", invalidated: true },
        ],
        hedges: [
          {
            premiseId: "ev:api",
            primaryGroup: "domain:api-a",
            altGroup: "domain:api-b",
            hedgeCostTokens: 650,
            savedRepairTokens: 0,
            primaryFailed: false,
            altFailed: false,
          },
        ],
      });
    }
    assert.equal(ctrlShift.getState().hedgingSuspended, true, "Circuit-breaker must suspend hedging after sustained shift waste");
    const dSuspended = ctrlShift.decidePreparation({
      policy: "adaptive-voi",
      primaryPremise: volatilePremise,
      alternativeCorrelationGroup: "domain:api-b",
      estimatedBlastCostTokens: 3200,
      hedgeCostTokens: 650,
      canaryCostTokens: 140,
      correlationAware: true,
    });
    assert.notEqual(dSuspended.action, "hedge", "Suspended controller must not emit anticipatory hedges");
  });

  it("maintains strict OpenAI JSON schema compliance and parses repair/hedge/restart actions with permission clamping", () => {
    const rootSchema = ORCHESTRATOR_WAVE_JSON_SCHEMA;
    const rootProps = Object.keys(rootSchema.properties);
    for (const key of rootProps) {
      assert.ok(
        (rootSchema.required as readonly string[]).includes(key),
        `OpenAI strict schema requires root property "${key}" in required[]`,
      );
    }
    const dispProps = Object.keys(rootSchema.properties.dispatches.items.properties);
    for (const key of dispProps) {
      assert.ok(
        (rootSchema.properties.dispatches.items.required as readonly string[]).includes(key),
        `OpenAI strict schema requires dispatch property "${key}" in required[]`,
      );
    }
    for (const resilienceField of ["premiseIds", "correlationGroup", "supersedesArtifactId", "hedgeForArtifactId"]) {
      assert.ok(
        dispProps.includes(resilienceField),
        `ORCHESTRATOR_WAVE_JSON_SCHEMA must declare "${resilienceField}" so strict-schema LLMs can emit it`,
      );
    }

    const { blueprint } = makeBlueprint([
      { providerId: "codex", modelId: "gpt-6.2-astra", role: "Builder", executionMode: "workspace-write" },
    ]);

    const parsed = parseWaveDecision(
      JSON.stringify({
        thought: "Repair invalidated A1 under read-only freeze",
        action: "repair",
        waveGoal: "Repair A1",
        dispatches: [
          {
            agentKey: "exec_1",
            taskTitle: "Repair A1",
            instructions: "Re-evaluate safely without writing",
            mode: "workspace-write",
            dependsOnArtifacts: [],
            verifyArtifactId: null,
            expectedOutput: "Repaired report",
            premiseIds: ["ev:api-spec"],
            correlationGroup: "family:gpt",
            supersedesArtifactId: "A1",
            hedgeForArtifactId: null,
          },
        ],
        synthesisGuidance: null,
      }),
      {
        executors: blueprint.executors,
        knownArtifactIds: new Set(["A1"]),
        workspaceAccess: "read-only",
        maxDispatches: 4,
      },
    );
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.value.action, "repair");
      assert.equal(parsed.value.dispatches[0]?.mode, "read-only", "workspace-write must clamp to read-only under downgraded permission");
      assert.equal(parsed.value.dispatches[0]?.supersedesArtifactId, "A1");
      assert.deepEqual(parsed.value.dispatches[0]?.premiseIds, ["ev:api-spec"]);
    }
  });

  it("reproduces core empirical invariants across the full multi-policy benchmark suite", async () => {
    const report = await runFullOrchestratorBenchmark({ seeds: 2, includePhaseSweep: false });
    const row = (scenarioId: string, policyId: string) => {
      const found = report.rows.find((r) => r.scenarioId === scenarioId && r.policyId === policyId);
      assert.ok(found, `Missing row ${scenarioId}/${policyId}`);
      return found;
    };

    // S1: Expected invalidation -> hedge beats reactive local repair & restart via alt survival
    assert.ok(row("S1_expected_invalidation", "adaptive-voi-hybrid").meanTotalTokens < row("S1_expected_invalidation", "reactive-local-repair").meanTotalTokens);
    assert.ok(row("S1_expected_invalidation", "adaptive-voi-hybrid").totalSurvivedViaAlt >= 2);

    // S2: Shifted pattern -> static hedge increases cost vs reactive local repair
    assert.ok(row("S2_shifted_pattern", "static-anticipatory-hedge").meanTotalTokens > row("S2_shifted_pattern", "reactive-local-repair").meanTotalTokens);

    // S4: Sequential task -> adaptive auto-selects direct-single and slashes tokens >40%
    assert.equal(row("S4_sequential_coupled", "adaptive-voi-hybrid").dominantRegime, "direct-single");
    assert.ok((row("S4_sequential_coupled", "adaptive-voi-hybrid").deltaTokensVsReactiveRepairPct ?? 0) <= -40);

    // S5, S6, S7a: False-success exposure on naive-local-repair vs 100% validity on hardened policies
    assert.equal(row("S5_caveat_correlated_fault", "naive-local-repair").validCompletionRate, 0);
    assert.equal(row("S5_caveat_correlated_fault", "adaptive-voi-hybrid").validCompletionRate, 1);

    assert.equal(row("S6_async_late_dup_perm", "naive-local-repair").validCompletionRate, 0);
    assert.ok(row("S6_async_late_dup_perm", "naive-local-repair").totalUnauthorizedWrites >= 2);
    assert.ok(row("S6_async_late_dup_perm", "naive-local-repair").totalDuplicateWrites >= 2);
    assert.equal(row("S6_async_late_dup_perm", "adaptive-voi-hybrid").validCompletionRate, 1);
    assert.equal(row("S6_async_late_dup_perm", "adaptive-voi-hybrid").totalUnauthorizedWrites, 0);
    assert.equal(row("S6_async_late_dup_perm", "adaptive-voi-hybrid").totalDuplicateWrites, 0);
    assert.ok(row("S6_async_late_dup_perm", "adaptive-voi-hybrid").totalDuplicatesBlocked >= 2);

    assert.equal(row("S7a_revise_implicit_file_dep", "naive-local-repair").validCompletionRate, 0);
    assert.equal(row("S7a_revise_implicit_file_dep", "adaptive-voi-hybrid").validCompletionRate, 1);
    assert.ok(row("S7a_revise_implicit_file_dep", "adaptive-voi-hybrid").totalImplicitDepsCaught >= 2);
    assert.ok(row("S7a_revise_implicit_file_dep", "adaptive-voi-hybrid").meanTotalTokens < row("S7a_revise_implicit_file_dep", "reactive-restart").meanTotalTokens);

    // S7b: Honest weakness exposure — opaque unobservable coupling breaks local repair, only restart/single survive
    assert.equal(row("S7b_opaque_hidden_coupling", "adaptive-voi-hybrid").validCompletionRate, 0);
    assert.equal(row("S7b_opaque_hidden_coupling", "reactive-restart").validCompletionRate, 1);

    // S8: High-blast architectural pivot — replan-restart beats blind local repair that patches obsolete tasks
    assert.equal(row("S8_high_blast_pivot", "reactive-local-repair").validCompletionRate, 1);
    assert.equal(row("S8_high_blast_pivot", "reactive-restart").validCompletionRate, 1);
    assert.ok(
      row("S8_high_blast_pivot", "reactive-local-repair").meanTotalTokens <
        row("S8_high_blast_pivot", "naive-local-repair").meanTotalTokens,
    );

    // S9: Early cutoff preserves downstream artifacts
    assert.ok(row("S9_early_cutoff_benign_refresh", "reactive-local-repair").totalEarlyCutoffs >= 4);

    // S11: Pre-existing staleness canary cuts cost >20% vs reactive repair
    assert.ok((row("S11_preexisting_stale_canary", "adaptive-voi-hybrid").deltaTokensVsReactiveRepairPct ?? 0) <= -20);

    // S12: Specialist peer-handoff — adaptive selects coordinator-free peer-handoff, cuts cost >40%, single agent fails validity
    assert.equal(row("S12_specialist_peer_handoff", "strong-single-agent").validCompletionRate, 0);
    assert.equal(row("S12_specialist_peer_handoff", "adaptive-voi-hybrid").dominantRegime, "peer-handoff");
    assert.equal(row("S12_specialist_peer_handoff", "adaptive-voi-hybrid").validCompletionRate, 1);
    assert.ok((row("S12_specialist_peer_handoff", "adaptive-voi-hybrid").deltaTokensVsReactiveRepairPct ?? 0) <= -40);

    // S10: Non-stationary stream — adaptive-voi-hybrid maintains 100% validity and beats static hedge & reactive repair
    assert.equal(row("S10_nonstationary_stream", "adaptive-voi-hybrid").validCompletionRate, 1);
    assert.ok(row("S10_nonstationary_stream", "adaptive-voi-hybrid").meanTotalTokens < row("S10_nonstationary_stream", "static-anticipatory-hedge").meanTotalTokens);
    assert.ok(row("S10_nonstationary_stream", "adaptive-voi-hybrid").meanTotalTokens < row("S10_nonstationary_stream", "reactive-local-repair").meanTotalTokens);

    // Phase sweep hidden-correlation invariant (rho=1.0): adaptive VoI learns hidden co-failure and beats static hedge!
    const sweep = await runHedgePhaseSweep(4);
    const highCorrCell = sweep.find((c) => c.failureProb === 0.9 && c.patternShiftRate === 0 && c.correlationRho === 1);
    assert.ok(highCorrCell, "Missing high-correlation phase sweep cell");
    assert.ok(
      highCorrCell.adaptiveVoiMeanTokens < highCorrCell.staticHedgeMeanTokens,
      `Adaptive VoI (${highCorrCell.adaptiveVoiMeanTokens}) must beat static hedge (${highCorrCell.staticHedgeMeanTokens}) under hidden correlation rho=1`,
    );
  });

  it("aborts stale in-flight synthesis when a change arrives mid-synthesis, recovers, and re-synthesizes validly", async () => {
    const { config, blueprint } = makeBlueprint([
      { providerId: "codex", modelId: "gpt-6.2-astra", role: "Builder", executionMode: "workspace-write" },
      { providerId: "claude", modelId: "claude-sonnet-4", role: "Analyst", executionMode: "read-only" },
    ]);

    const channel = new OrchestratorChangeChannel();
    let planCalls = 0;
    let synthCalls = 0;
    let firstSynthAborted = false;
    let repairCalls = 0;

    const outcome = await runOrchestratorEngine(
      {
        runId: "test-mid-synth-change",
        sessionId: "sess-synth",
        prompt: "Analyze API contract and DB schema.",
        config: { ...config, executionRegime: "coordinated-team", hedgePolicy: "off", maxWaves: 6 },
        blueprint,
        workspaceSnapshot: "",
        threadContext: null,
        hasWorkspace: true,
        createdAt: "2026-12-10T00:00:00.000Z",
        stopWritesSynthesis: true,
        initialPremises: [
          makePremise("ev:api", "domain:api"),
          makePremise("ev:db", "domain:db"),
        ],
      },
      {
        changeSource: channel,
        callOrchestrator: async (req: OrchestratorControlRequest) => {
          if (req.kind === "synthesize") {
            synthCalls += 1;
            if (synthCalls === 1) {
              // Simulate a live change event arriving WHILE synthesis is executing!
              await new Promise<void>((resolve) => {
                setTimeout(() => {
                  channel.push({
                    eventId: "ev-mid-synth",
                    kind: "evidence",
                    premiseId: "ev:api",
                    action: "invalidate",
                    summary: "API contract changed mid-synthesis!",
                    newDigest: "ev:api@v2-mid-synth",
                    timestamp: "2026-12-10T00:00:05.000Z",
                  });
                  resolve();
                }, 15);
              });
              if (req.signal.aborted) {
                firstSynthAborted = true;
                throw new Error("Aborted due to mid-synthesis change");
              }
              return { text: "STALE SYNTHESIS", usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, totalTokens: 150 } };
            }
            // Second synthesis after repair must NOT receive invalidated A1 as active content!
            assert.doesNotMatch(req.prompt, /STALE API V1 CONTENT/);
            assert.match(req.prompt, /REPAIRED API V2 CONTENT/);
            return { text: "FRESH VALID SYNTHESIS E2", usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, totalTokens: 150 } };
          }
          planCalls += 1;
          if (planCalls === 1) {
            return {
              text: JSON.stringify({
                thought: "Wave 1",
                action: "dispatch",
                waveGoal: "Wave 1",
                dispatches: [
                  {
                    agentKey: "exec_1",
                    taskTitle: "Inspect API",
                    instructions: "Inspect API",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "API report",
                    perspective: "API",
                    premiseIds: ["ev:api", "req:mission"],
                    correlationGroup: "domain:api",
                    supersedesArtifactId: null,
                    hedgeForArtifactId: null,
                  },
                  {
                    agentKey: "exec_2",
                    taskTitle: "Inspect DB",
                    instructions: "Inspect DB",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "DB report",
                    perspective: "DB",
                    premiseIds: ["ev:db", "req:mission"],
                    correlationGroup: "domain:db",
                    supersedesArtifactId: null,
                    hedgeForArtifactId: null,
                  },
                ],
                synthesisGuidance: null,
                convergenceAssessment: null,
                missionChecklist: [],
                hypotheses: [],
              }),
              usage: null,
            };
          }
          return {
            text: JSON.stringify({
              thought: "Synthesize",
              action: "synthesize",
              waveGoal: "Done",
              dispatches: [],
              synthesisGuidance: null,
              convergenceAssessment: null,
              missionChecklist: [],
              hypotheses: [],
            }),
            usage: null,
          };
        },
        runExecutor: async (req: ExecutorRunRequest) => {
          if (req.costCategory === "repair") {
            repairCalls += 1;
            return { status: "completed", text: "REPAIRED API V2 CONTENT", usage: null, toolCalls: 1, error: null };
          }
          return {
            status: "completed",
            text: req.taskTitle === "Inspect API" ? "STALE API V1 CONTENT" : "DB V1 UNAFFECTED",
            usage: null,
            toolCalls: 1,
            error: null,
          };
        },
        onUpdate: () => {},
        onCheckpoint: async () => {},
        now: () => Date.now(),
      },
      new AbortController().signal,
    );

    assert.equal(outcome.status, "completed");
    assert.equal(firstSynthAborted, true, "First synthesis must be immediately aborted when mid-synthesis change invalidates artifacts");
    assert.equal(synthCalls, 2, "Must re-synthesize cleanly after recovery wave");
    assert.equal(repairCalls, 1, "Must selectively repair ONLY invalidated API artifact while preserving DB artifact");
    assert.equal(outcome.synthesis, "FRESH VALID SYNTHESIS E2");
    assert.equal(outcome.view.resilience?.validUnderLatestState, true);
    assert.ok((outcome.view.resilience?.costBreakdown.wastedStaleCalls ?? 0) >= 1);
  });

  it("handles peer-handoff across 2 tool executors and recovers from mid-Stage-1 abort and mid-Stage-2 invalidation with 0 Lead calls", async () => {
    const { config, blueprint } = makeBlueprint([
      { providerId: "codex", modelId: "gpt-6.2-astra", role: "Engineer", executionMode: "workspace-write" },
      { providerId: "claude", modelId: "claude-sonnet-4", role: "Reviewer", executionMode: "read-only" },
    ]);

    const channel = new OrchestratorChangeChannel();
    let leadCalls = 0;
    let stage1Attempts = 0;
    let stage2Attempts = 0;

    const outcome = await runOrchestratorEngine(
      {
        runId: "test-peer-recovery",
        sessionId: "sess-peer-rec",
        prompt: "Implement feature and perform independent peer review.",
        config: { ...config, executionRegime: "peer-handoff", hedgePolicy: "off", maxWaves: 6 },
        blueprint,
        workspaceSnapshot: "",
        threadContext: null,
        hasWorkspace: true,
        createdAt: "2026-12-10T00:00:00.000Z",
        stopWritesSynthesis: true,
        initialPremises: [makePremise("ev:spec", "domain:spec")],
      },
      {
        changeSource: channel,
        callOrchestrator: async () => {
          leadCalls += 1;
          throw new Error("Lead orchestrator must NOT be called during peer-handoff execution or recovery!");
        },
        runExecutor: async (req: ExecutorRunRequest) => {
          if (req.executor.agentKey === "exec_1") {
            stage1Attempts += 1;
            if (stage1Attempts === 1) {
              // Mid-Stage-1 invalidation aborts Stage 1 cleanly!
              await new Promise((r) => setTimeout(r, 15));
              channel.push({
                eventId: "ev-peer-mid1",
                kind: "evidence",
                premiseId: "ev:spec",
                action: "update",
                summary: "Spec updated during Stage 1",
                newDigest: "ev:spec@v2",
                timestamp: "2026-12-10T00:00:02.000Z",
              });
              if (req.signal.aborted) {
                return { status: "cancelled", text: "", usage: null, toolCalls: 1, error: "Aborted mid-Stage-1" };
              }
            }
            return { status: "completed", text: `Stage 1 artifact (attempt ${stage1Attempts})`, usage: null, toolCalls: 1, error: null };
          }
          stage2Attempts += 1;
          return { status: "completed", text: `Stage 2 peer review (attempt ${stage2Attempts})`, usage: null, toolCalls: 1, error: null };
        },
        onUpdate: () => {},
        onCheckpoint: async () => {},
        now: () => Date.now(),
      },
      new AbortController().signal,
    );

    assert.equal(outcome.status, "completed");
    assert.equal(leadCalls, 0, "Peer-handoff recovery must stay coordinator-free (0 Lead calls)");
    assert.equal(stage1Attempts, 2, "Stage 1 must re-run cleanly after mid-flight abort");
    assert.equal(stage2Attempts, 1, "Stage 2 must run on second tool-capable executor instead of being skipped");
    assert.equal(outcome.view.resilience?.validUnderLatestState, true);
    assert.match(outcome.synthesis ?? "", /Stage 2 peer review/);
  });

  it("enforces time-travel usedPremiseIds fencing, implicit perm:workspace revocation, path normalization, early-cutoff file guards, added requirements, and concurrent hedge revival + duplicate blocking", async () => {
    const { config, blueprint } = makeBlueprint([
      { providerId: "codex", modelId: "gpt-6.2-astra", role: "Builder", executionMode: "workspace-write" },
      { providerId: "claude", modelId: "claude-sonnet-4", role: "Analyst", executionMode: "read-only" },
    ]);

    // 1. Implicit permission revoke WITHOUT newWorkspaceAccess must downgrade to read-only & forbid alt-justification bypass!
    const tmPerm = new OrchestratorTruthMaintenanceGraph({
      workspaceAccess: "workspace-write",
      createdAt: "2026-12-10T00:00:00.000Z",
    });
    const wArt = buildBlackboardArtifact({
      artifactId: "A1",
      wave: 1,
      dispatchId: "d1",
      executor: blueprint.executors[0]!,
      mode: "workspace-write",
      taskTitle: "Edit config",
      rawText: "Edited config/app.json",
      verifyArtifactId: null,
      extraFilesModified: ["./config/app.json"],
      createdAt: "2026-12-10T00:00:01.000Z",
    });
    tmPerm.registerArtifact(wArt, {
      premiseIds: ["req:mission", "perm:workspace"],
      premiseSnapshot: { "req:mission": 1, "perm:workspace": 1 },
      premiseDigests: { "req:mission": "m1", "perm:workspace": "workspace-write" },
      dependsOnArtifacts: [],
      correlationGroups: ["family:gpt"],
      actionFingerprint: "fp-w1",
      timestamp: "2026-12-10T00:00:01.000Z",
    });
    // Attach an alternative justification omitting perm:workspace — must NOT bypass permission revocation!
    tmPerm.addAlternativeJustification("A1", {
      premiseIds: ["req:mission"],
      correlationGroups: ["domain:alt"],
      kind: "alternative",
      timestamp: "2026-12-10T00:00:01.500Z",
    });
    const permImpact = tmPerm.applyChangeEvent({
      eventId: "ev-implicit-revoke",
      kind: "permission",
      premiseId: "perm:workspace",
      action: "revoke",
      summary: "Emergency write freeze (no explicit newWorkspaceAccess)",
      timestamp: "2026-12-10T00:00:02.000Z",
    });
    assert.equal(tmPerm.getWorkspaceAccess(), "read-only");
    assert.equal(permImpact.permissionDowngraded, true);
    assert.equal(wArt.validityState, "invalidated", "workspace-write artifact must NOT survive write revocation via alternative justification");
    assert.equal(tmPerm.certifyCompletionValidity().valid, false);

    // 2. Normalized path matching (./src/types.ts vs src/types.ts), repaired-artifact affectedFiles invalidation,
    //    and early-cutoff refusal when an external affectedFiles edit modified a directly-read file!
    const tmPath = new OrchestratorTruthMaintenanceGraph({
      workspaceAccess: "workspace-write",
      dependencyAudit: true,
      initialPremises: [makePremise("ev:spec", "domain:spec")],
      createdAt: "2026-12-10T00:00:00.000Z",
    });
    const pA1 = buildBlackboardArtifact({
      artifactId: "A1",
      wave: 1,
      dispatchId: "d1",
      executor: blueprint.executors[0]!,
      mode: "read-only",
      taskTitle: "Parse contract",
      rawText: "Contract v1",
      verifyArtifactId: null,
      explicitDecisionDigest: "stable-contract",
      createdAt: "2026-12-10T00:00:01.000Z",
    });
    tmPath.registerArtifact(pA1, {
      premiseIds: ["ev:spec", "req:mission"],
      premiseSnapshot: { "ev:spec": 1, "req:mission": 1 },
      dependsOnArtifacts: [],
      correlationGroups: ["domain:spec"],
      actionFingerprint: "fp-p1",
      timestamp: "2026-12-10T00:00:01.000Z",
    });
    const pA2 = buildBlackboardArtifact({
      artifactId: "A2",
      wave: 2,
      dispatchId: "d2",
      executor: blueprint.executors[1]!,
      mode: "read-only",
      taskTitle: "Build client",
      rawText: "Read ./src/api/contract.ts",
      verifyArtifactId: null,
      extraFilesRead: ["./src/api/contract.ts"],
      createdAt: "2026-12-10T00:00:02.000Z",
    });
    tmPath.registerArtifact(pA2, {
      premiseIds: ["req:mission"],
      premiseSnapshot: { "req:mission": 1 },
      dependsOnArtifacts: ["A1"],
      correlationGroups: ["family:claude"],
      actionFingerprint: "fp-p2",
      justificationKind: "repaired", // Also tests repaired-artifact affectedFiles invalidation!
      timestamp: "2026-12-10T00:00:02.000Z",
    });
    tmPath.applyChangeEvent({
      eventId: "ev-file-direct",
      kind: "evidence",
      premiseId: "ev:spec",
      action: "update",
      summary: "Updated contract file directly",
      newDigest: "ev:spec@v2",
      affectedFiles: ["src/api/contract.ts"], // No leading "./" — must normalize and match pA2!
      timestamp: "2026-12-10T00:00:03.000Z",
    });
    assert.equal(pA2.validityState, "invalidated", "Normalized affectedFiles must invalidate repaired artifact reading ./src/api/contract.ts");
    const pA1Rep = buildBlackboardArtifact({
      artifactId: "A3",
      wave: 3,
      dispatchId: "d3",
      executor: blueprint.executors[0]!,
      mode: "read-only",
      taskTitle: "Repair A1",
      rawText: "Contract verified",
      verifyArtifactId: null,
      explicitDecisionDigest: "stable-contract",
      createdAt: "2026-12-10T00:00:04.000Z",
    });
    tmPath.registerArtifact(pA1Rep, {
      premiseIds: ["ev:spec", "req:mission"],
      premiseSnapshot: { "ev:spec": 2, "req:mission": 1 },
      dependsOnArtifacts: [],
      correlationGroups: ["domain:spec"],
      actionFingerprint: "fp-p3",
      justificationKind: "repaired",
      timestamp: "2026-12-10T00:00:04.000Z",
    });
    const cutoffGuard = tmPath.evaluateRepairEarlyCutoff("A1", pA1Rep, "2026-12-10T00:00:04.000Z");
    assert.deepEqual(
      cutoffGuard.preservedArtifactIds,
      [],
      "Early cutoff must NOT preserve pA2 when its directly-read file src/api/contract.ts was externally modified",
    );

    // 3. buildSynthesisPrompt must exclude invalidated artifacts from active Blackboard/files/media!
    const synthPrompt = buildSynthesisPrompt({
      blueprint,
      objective: "Test synthesis exclusion",
      waves: [],
      blackboard: [
        { ...pA2, filesModified: ["stale/bad.ts"], mediaMarkdown: ["![stale](/api/mesh/media/stale.png)"] },
        pA1Rep,
      ],
      synthesisGuidance: null,
      partialReason: null,
    });
    assert.match(synthPrompt, /INVALIDATED \/ EXCLUDED ARTIFACTS/);
    assert.doesNotMatch(synthPrompt, /stale\/bad\.ts/);
    assert.doesNotMatch(synthPrompt, /stale\.png/);

    // 4. buildOrchestratorWavePrompt must expose repair/hedge/restart + premiseIds in wave 2+ prompt!
    const wavePrompt = buildOrchestratorWavePrompt({
      blueprint,
      config,
      objective: "Test repair prompt",
      waveNumber: 2,
      maxWaves: 6,
      waves: [],
      blackboard: [pA1Rep],
      workspaceSnapshot: null,
      threadContext: null,
      hasVerified: false,
    });
    assert.match(wavePrompt, /"repair"/);
    assert.match(wavePrompt, /"premiseIds"/);
    assert.match(wavePrompt, /"supersedesArtifactId"/);

    // 5. Concurrent Wave-1 hedge revival (invalidation before hedge finishes), time-travel usedPremiseIds stale rejection,
    //    concurrent in-flight duplicate read-only suppression, and newly added mid-run requirement coverage!
    const channel = new OrchestratorChangeChannel();
    let planCount = 0;
    let dupReadRuns = 0;
    let dynamicStaleRuns = 0;

    const engOutcome = await runOrchestratorEngine(
      {
        runId: "test-edge-matrix",
        sessionId: "sess-edge",
        prompt: "Run edge-case resilience matrix.",
        config: { ...config, executionRegime: "coordinated-team", hedgePolicy: "static-anticipatory", maxWaves: 6 },
        blueprint,
        workspaceSnapshot: "",
        threadContext: null,
        hasWorkspace: true,
        createdAt: "2026-12-10T00:00:00.000Z",
        stopWritesSynthesis: true,
        initialPremises: [
          makePremise("ev:volatile", "domain:vol-a", {
            volatile: true,
            failurePrior: 0.7,
            substitutablePremiseId: "ev:backup",
            estimatedBlastCostTokens: 2500,
          }),
          makePremise("ev:backup", "domain:vol-b"),
          makePremise("ev:dynamic", "domain:dyn"),
        ],
      },
      {
        changeSource: channel,
        callOrchestrator: async (req) => {
          if (req.kind === "synthesize") {
            return { text: "Edge matrix complete.", usage: null };
          }
          planCount += 1;
          if (planCount === 1) {
            return {
              text: JSON.stringify({
                thought: "Wave 1 with primary volatile task, duplicate concurrent read-only task, and dynamic-premise task",
                action: "dispatch",
                waveGoal: "Wave 1",
                dispatches: [
                  {
                    agentKey: "exec_1",
                    taskTitle: "Primary volatile check",
                    instructions: "Check volatile",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "ok",
                    perspective: "P1",
                    premiseIds: ["ev:volatile", "req:mission"],
                    correlationGroup: "domain:vol-a",
                    supersedesArtifactId: null,
                    hedgeForArtifactId: null,
                  },
                  {
                    agentKey: "exec_2",
                    taskTitle: "Concurrent dup read",
                    instructions: "Read once",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "ok",
                    perspective: "Dup",
                    premiseIds: ["req:mission"],
                    correlationGroup: "family:claude",
                    supersedesArtifactId: null,
                    hedgeForArtifactId: null,
                  },
                  {
                    agentKey: "exec_2",
                    taskTitle: "Concurrent dup read",
                    instructions: "Read duplicate concurrently",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "ok",
                    perspective: "Dup",
                    premiseIds: ["req:mission"],
                    correlationGroup: "family:claude",
                    supersedesArtifactId: null,
                    hedgeForArtifactId: null,
                  },
                  {
                    agentKey: "exec_2",
                    taskTitle: "Dynamic premise reader",
                    instructions: "Reads ev:dynamic dynamically",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "ok",
                    perspective: "Dyn",
                    premiseIds: ["req:mission"],
                    correlationGroup: "family:claude",
                    supersedesArtifactId: null,
                    hedgeForArtifactId: null,
                  },
                ],
                synthesisGuidance: null,
                convergenceAssessment: null,
                missionChecklist: [],
                hypotheses: [],
              }),
              usage: null,
            };
          }
          if (planCount === 2) {
            // Inject a brand-new mid-run requirement right before Lead attempts to synthesize!
            channel.push({
              eventId: "ev-new-req",
              kind: "requirement",
              premiseId: "req:wcag-aa",
              action: "add",
              summary: "Must verify WCAG AA contrast compliance",
              timestamp: "2026-12-10T00:00:06.000Z",
            });
          }
          return {
            text: JSON.stringify({
              thought: "Synthesize",
              action: "synthesize",
              waveGoal: "Done",
              dispatches: [],
              synthesisGuidance: null,
              convergenceAssessment: null,
              missionChecklist: [],
              hypotheses: [],
            }),
            usage: null,
          };
        },
        runExecutor: async (req) => {
          if (req.taskTitle === "Concurrent dup read") {
            dupReadRuns += 1;
            await new Promise((r) => setTimeout(r, 25));
            return { status: "completed", text: "Dup read result", usage: null, toolCalls: 1, error: null };
          }
          if (req.taskTitle === "Primary volatile check") {
            // Finishes first!
            return { status: "completed", text: "Primary volatile result", usage: null, toolCalls: 1, error: null };
          }
          if (req.costCategory === "preparation") {
            // Invalidate ev:volatile BEFORE hedge completes (testing concurrent race revival!),
            // AND update ev:dynamic mid-flight (testing time-travel usedPremiseIds stale rejection)!
            await new Promise((r) => setTimeout(r, 15));
            channel.push({
              eventId: "ev-vol-race",
              kind: "evidence",
              premiseId: "ev:volatile",
              action: "invalidate",
              summary: "Volatile primary failed BEFORE concurrent hedge finished",
              timestamp: "2026-12-10T00:00:02.000Z",
            });
            channel.push({
              eventId: "ev-dyn-update",
              kind: "evidence",
              premiseId: "ev:dynamic",
              action: "update",
              summary: "Dynamic premise updated v1->v2 while Dynamic premise reader in flight",
              newDigest: "ev:dynamic@v2",
              timestamp: "2026-12-10T00:00:02.500Z",
            });
            await new Promise((r) => setTimeout(r, 10));
            return { status: "completed", text: "Backup hedge result", usage: null, toolCalls: 1, error: null };
          }
          if (req.taskTitle === "Dynamic premise reader") {
            dynamicStaleRuns += 1;
            await new Promise((r) => setTimeout(r, 35));
            // Dynamically reports it relied on ev:dynamic which updated v1->v2 mid-flight!
            return {
              status: "completed",
              text: "Stale dynamic output",
              usedPremiseIds: ["ev:dynamic"],
              usage: null,
              toolCalls: 1,
              error: null,
            };
          }
          // Incremental requirement coverage wave for req:wcag-aa!
          return { status: "completed", text: "Verified WCAG AA contrast compliance.", usage: null, toolCalls: 1, error: null };
        },
        onUpdate: () => {},
        onCheckpoint: async () => {},
        now: () => Date.now(),
      },
      new AbortController().signal,
    );

    assert.equal(engOutcome.status, "completed");
    assert.equal(dupReadRuns, 1, "Concurrent in-flight duplicate read-only dispatch must be blocked BEFORE execution");
    assert.equal(dynamicStaleRuns, 1);
    assert.ok(
      engOutcome.view.waves[0]?.dispatches.some((d) => d.taskTitle === "Dynamic premise reader" && d.staleRejected === true),
      "Time-travel usedPremiseIds check must reject stale commit when ev:dynamic updated v1->v2 mid-flight",
    );
    assert.ok(
      engOutcome.view.blackboard.some((a) => a.taskTitle === "Primary volatile check" && a.validityState === "survived-via-alt"),
      "Concurrent hedge finishing after primary invalidation must revive primary artifact to survived-via-alt",
    );
    assert.ok(
      engOutcome.view.blackboard.some((a) => a.taskTitle.includes("req:wcag-aa") && isArtifactActive(a)),
      "Newly added mid-run requirement req:wcag-aa must trigger an incremental coverage wave before synthesis",
    );
    assert.equal(engOutcome.view.resilience?.validUnderLatestState, true);
  });

  it("validates, persists, hydrates, and safely recovers AdaptiveHedgeControllerState in AncillaStore", () => {
    // 1. parseHedgeControllerState validation & corruption edge cases
    assert.equal(parseHedgeControllerState(null), null);
    assert.equal(parseHedgeControllerState([]), null);
    assert.equal(parseHedgeControllerState({}), null);
    assert.equal(parseHedgeControllerState({ unrelated: 1 }), null);
    assert.equal(parseHedgeControllerState({ premiseHazard: "corrupt" }), null);
    assert.equal(parseHedgeControllerState({ episodesObserved: -1 }), null);
    assert.equal(parseHedgeControllerState({ phStat: Number.NaN }), null);
    assert.equal(parseHedgeControllerState({ hedgingSuspended: "yes" }), null);
    assert.equal(parseHedgeControllerState({ premiseHazard: { "ev:a": { alpha: -1, beta: 1 } } }), null);

    // Strips prototype-pollution keys and clamps coFail <= total
    const rawWithProto = JSON.parse(
      '{"premiseHazard":{"__proto__":{"alpha":9,"beta":1},"ev:api":{"alpha":2.5,"beta":1.5}},"groupCorrelation":{"g1|g2":{"coFail":5,"total":2}},"hedgesBought":3,"hedgesUsed":1,"hedgesWasted":2,"consecutiveWastedHedges":2,"phStat":1300,"hedgingSuspended":true,"cooldownRemaining":3,"episodesObserved":4}',
    );
    const sanitized = parseHedgeControllerState(rawWithProto);
    assert.ok(sanitized);
    assert.equal(Object.prototype.hasOwnProperty.call(sanitized.premiseHazard, "__proto__"), false);
    assert.deepEqual(sanitized.premiseHazard["ev:api"], { alpha: 2.5, beta: 1.5 });
    assert.deepEqual(sanitized.groupCorrelation["g1|g2"], { coFail: 2, total: 2 });
    assert.equal(sanitized.hedgingSuspended, true);
    assert.equal(sanitized.cooldownRemaining, 3);
    assert.equal(sanitized.episodesObserved, 4);

    // 2. Real SQLite round-trip + corrupt row fallback + deleteSession cleanup
    const dir = mkdtempSync(join(tmpdir(), "ancilla-hedge-store-"));
    const dbPath = join(dir, "ancilla.db");
    try {
      const store1 = new AncillaStore(dbPath);
      const proj = store1.upsertProject(dir);
      store1.recordSession({ id: "sess-hedge-1", projectId: proj.id, origin: "ancilla" });
      assert.equal(store1.getOrchestratorHedgeState("sess-hedge-1"), null);
      store1.setOrchestratorHedgeState("sess-hedge-1", sanitized);
      store1.close();

      // Re-open store (simulated restart) and verify full state fidelity
      const store2 = new AncillaStore(dbPath);
      const hydrated = store2.getOrchestratorHedgeState("sess-hedge-1");
      assert.deepEqual(hydrated, sanitized);

      // Corrupt the row directly in SQLite and verify safe null fallback
      const rawDb = new DatabaseSync(dbPath);
      rawDb
        .prepare("UPDATE orchestrator_hedge_policies SET state = ? WHERE session_id = ?")
        .run("{not valid json", "sess-hedge-1");
      rawDb.close();
      assert.equal(store2.getOrchestratorHedgeState("sess-hedge-1"), null);

      // Re-seed valid state and verify deleteSession purges it cleanly
      store2.setOrchestratorHedgeState("sess-hedge-1", sanitized);
      assert.ok(store2.getOrchestratorHedgeState("sess-hedge-1"));
      store2.deleteSession("sess-hedge-1");
      assert.equal(store2.getOrchestratorHedgeState("sess-hedge-1"), null);
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips GPU-queued stale dispatches before launch, preserves explicit repair waveKind with mixed verify dispatches, and scopes hedges to matching premise version", async () => {
    const gpuCatalog = makeCatalog();
    // Simulate two large local models that exceed single-batch 24 GiB VRAM -> forced into sequential GPU batches!
    const qwenProfile = inferAgentCapabilityProfile({
      providerId: "api",
      modelId: "qwen4-uncensored",
      displayLabel: "qwen4-uncensored",
      locality: "local",
      supportsTools: true,
    });
    const medProfile = inferAgentCapabilityProfile({
      providerId: "api",
      modelId: "medgemma",
      displayLabel: "medgemma",
      locality: "local",
      supportsTools: true,
    });
    const localHw: OrchestratorHardwareInfo = {
      gpuCount: 1,
      totalGpuVramMiB: 24_564,
      gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564 }],
    };
    const localCatalog: OrchestratorCatalogEntry[] = [
      ...gpuCatalog,
      {
        refKey: makeModelRefKey("api", "local", "qwen4-uncensored"),
        providerId: "api",
        providerDisplayName: "Local GPU",
        accountId: "local",
        accountLabel: "Local GPU",
        modelId: "qwen4-uncensored",
        canonicalId: "qwen4-uncensored",
        displayLabel: "qwen4-uncensored",
        description: "Local Qwen4",
        locality: "local",
        available: true,
        unavailableReason: null,
        isCanonicalDuplicate: false,
        aliasFor: null,
        profile: { ...qwenProfile, estimatedVramMiB: 20_000, isLocalWeight: true },
      },
      {
        refKey: makeModelRefKey("api", "local", "medgemma"),
        providerId: "api",
        providerDisplayName: "Local GPU",
        accountId: "local",
        accountLabel: "Local GPU",
        modelId: "medgemma",
        canonicalId: "medgemma",
        displayLabel: "medgemma",
        description: "Local MedGemma",
        locality: "local",
        available: true,
        unavailableReason: null,
        isCanonicalDuplicate: false,
        aliasFor: null,
        profile: { ...medProfile, estimatedVramMiB: 20_000, isLocalWeight: true },
      },
    ];
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "api", accountId: "local", modelId: "qwen4-uncensored" },
        executors: [
          { providerId: "api", accountId: "local", modelId: "qwen4-uncensored", executionMode: "pure-inference" },
          { providerId: "api", accountId: "local", modelId: "medgemma", executionMode: "pure-inference" },
        ],
        strategy: "repair-aware",
        executionRegime: "coordinated-team",
        recoveryPolicy: "adaptive",
        hedgePolicy: "adaptive-voi",
        verificationPolicy: "off",
        workspaceAccess: "read-only",
        maxWaves: 4,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog: localCatalog,
      hardware: localHw,
      strategy: config.strategy,
      workspaceAccess: config.workspaceAccess,
    });
    assert.equal(blueprint.gpuSchedule.localBatchingActive, true, "2x 20 GiB models on 24 GiB GPU must batch sequentially");

    const channel = new OrchestratorChangeChannel();
    const executedTasks: string[] = [];
    let planWave = 0;

    const outcome = await runOrchestratorEngine(
      {
        runId: "test-gpu-queued-stale",
        sessionId: "sess-gpu-stale",
        prompt: "Design retry spec and audit reliability.",
        config,
        blueprint,
        workspaceSnapshot: "",
        threadContext: null,
        hasWorkspace: true,
        createdAt: "2026-12-11T00:00:00.000Z",
        stopWritesSynthesis: true,
        initialPremises: [
          makePremise("ev:retry-spec", "source:primary", {
            volatile: true,
            failurePrior: 0.8,
            substitutablePremiseId: "ev:sre-fallback",
            estimatedBlastCostTokens: 3200,
          }),
          makePremise("ev:sre-fallback", "source:sre"),
        ],
      },
      {
        changeSource: channel,
        callOrchestrator: async (req) => {
          if (req.kind === "synthesize") return { text: "Final updated synthesis under v2.", usage: null };
          planWave += 1;
          if (planWave === 1) {
            return {
              text: JSON.stringify({
                thought: "Wave 1: dispatch both local models across sequential GPU batches.",
                action: "dispatch",
                waveGoal: "Wave 1 primary",
                dispatches: [
                  {
                    agentKey: "exec_1",
                    taskTitle: "Qwen4 retry design",
                    instructions: "Design retry policy for v1.",
                    mode: "pure-inference",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: null,
                    perspective: null,
                    premiseIds: ["ev:retry-spec"],
                    correlationGroup: "source:primary",
                    supersedesArtifactId: null,
                    hedgeForArtifactId: null,
                  },
                  {
                    agentKey: "exec_2",
                    taskTitle: "MedGemma queued stale audit",
                    instructions: "Audit retry policy for v1 (should be skipped before GPU load!).",
                    mode: "pure-inference",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: null,
                    perspective: null,
                    premiseIds: ["ev:retry-spec"],
                    correlationGroup: "source:primary",
                    supersedesArtifactId: null,
                    hedgeForArtifactId: null,
                  },
                ],
                synthesisGuidance: null,
                convergenceAssessment: null,
                missionChecklist: [],
                hypotheses: [],
              }),
              usage: null,
            };
          }
          if (planWave === 2) {
            return {
              text: JSON.stringify({
                thought: "Wave 2: explicit repair wave with one repair dispatch + one verify dispatch.",
                action: "repair",
                waveGoal: "Repair under v2 + verify backup",
                dispatches: [
                  {
                    agentKey: "exec_1",
                    taskTitle: "Repaired retry design v2",
                    instructions: "Design retry policy for v2 (max_retries=5).",
                    mode: "pure-inference",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: null,
                    perspective: null,
                    premiseIds: ["ev:retry-spec", "req:mission"],
                    correlationGroup: "family:qwen",
                    supersedesArtifactId: null,
                    hedgeForArtifactId: null,
                  },
                  {
                    agentKey: "exec_2",
                    taskTitle: "Verify backup artifact A1",
                    instructions: "Verify A1 against v2.",
                    mode: "pure-inference",
                    dependsOnArtifacts: ["A1"],
                    verifyArtifactId: "A1",
                    expectedOutput: null,
                    perspective: null,
                    premiseIds: ["ev:retry-spec", "req:mission"],
                    correlationGroup: "family:medgemma",
                    supersedesArtifactId: null,
                    hedgeForArtifactId: null,
                  },
                ],
                synthesisGuidance: null,
                convergenceAssessment: null,
                missionChecklist: [],
                hypotheses: [],
              }),
              usage: null,
            };
          }
          return {
            text: JSON.stringify({
              thought: "Converged.",
              action: "synthesize",
              waveGoal: "Synthesize",
              dispatches: [],
              synthesisGuidance: null,
              convergenceAssessment: null,
              missionChecklist: [],
              hypotheses: [],
            }),
            usage: null,
          };
        },
        runExecutor: async (req) => {
          executedTasks.push(req.taskTitle);
          if (req.taskTitle === "Qwen4 retry design") {
            // While Batch 1 (qwen4) is in flight and Batch 2 (medgemma) is still queued, update ev:retry-spec!
            channel.push({
              eventId: "ev-gpu-batch-update",
              kind: "evidence",
              premiseId: "ev:retry-spec",
              action: "update",
              summary: "Updated retry spec to max_retries=5 while Batch 2 was queued.",
              newDigest: "retry-spec-v2",
              timestamp: "2026-12-11T00:00:02.000Z",
            });
            await new Promise<void>((resolve) => {
              if (req.signal.aborted) return resolve();
              req.signal.addEventListener("abort", () => resolve(), { once: true });
              setTimeout(resolve, 200);
            });
            return { status: "cancelled", text: "", usage: null, toolCalls: 0, error: "aborted" };
          }
          return {
            status: "completed",
            text: req.taskTitle.includes("Verify") ? "Verdict: verified" : `Completed ${req.taskTitle}`,
            usage: null,
            toolCalls: 0,
            error: null,
          };
        },
        onUpdate: () => {},
        onCheckpoint: async () => {},
        now: () => Date.now(),
      },
      new AbortController().signal,
    );

    assert.equal(outcome.status, "completed");
    // 1. Queued Batch-2 MedGemma dispatch MUST have been skipped BEFORE ever launching!
    assert.equal(
      executedTasks.includes("MedGemma queued stale audit"),
      false,
      "Stale GPU-queued Batch 2 dispatch must be skipped BEFORE executor launch!",
    );
    const skippedQueued = outcome.view.waves[0]?.dispatches.find((d) => d.taskTitle === "MedGemma queued stale audit");
    assert.equal(skippedQueued?.abortedStale, true);
    assert.equal(skippedQueued?.status, "cancelled");

    // 2. Wave 2 explicit action="repair" with mixed verify dispatch MUST preserve wave.kind="repair" and per-dispatch costCategory!
    assert.equal(outcome.view.waves[1]?.kind, "repair");
    const repairDisp = outcome.view.waves[1]?.dispatches.find((d) => d.taskTitle === "Repaired retry design v2");
    const verifyDisp = outcome.view.waves[1]?.dispatches.find((d) => d.taskTitle === "Verify backup artifact A1");
    assert.equal(repairDisp?.costCategory, "repair");
    assert.equal(verifyDisp?.costCategory, "verification");

    // 3. Wave-1 v1 hedge MUST NOT bind onto Wave-2 v2 repair artifact or verification artifact!
    const repairedArt = outcome.view.blackboard.find((a) => a.taskTitle === "Repaired retry design v2");
    const verifyArt = outcome.view.blackboard.find((a) => a.taskTitle === "Verify backup artifact A1");
    assert.ok(repairedArt);
    assert.ok(verifyArt);
    assert.equal(
      (repairedArt.justifications ?? []).some((j) => j.kind === "anticipatory-hedge"),
      false,
      "Wave-1 v1 hedge must not spuriously bind onto Wave-2 v2 repair artifact",
    );
    assert.equal(
      (verifyArt.justifications ?? []).some((j) => j.kind === "anticipatory-hedge"),
      false,
      "Wave-1 hedge must not bind onto verification artifact",
    );
  });

  it("guards prototype-key collisions, read-then-write self-invalidation, read-only file-write admission, same-ms store LRU pruning, premature synthesis, and partial salvage TMS registration", async () => {
    // 1. Prototype-key collisions & cardinality cap in AdaptiveVoIHedgeController
    const hedgeCtrl = new AdaptiveVoIHedgeController(createInitialHedgeState());
    hedgeCtrl.recordEpisodeOutcome({
      observedPremises: [
        { id: "ev:valid", kind: "evidence", correlationGroup: "g1", invalidated: true },
        { id: "toString", kind: "evidence", correlationGroup: "g2", invalidated: true },
        { id: "constructor", kind: "evidence", correlationGroup: "g3", invalidated: true },
        { id: "__proto__", kind: "evidence", correlationGroup: "g4", invalidated: true },
      ],
      hedges: [
        {
          premiseId: "toString",
          primaryGroup: "toString",
          altGroup: "valueOf",
          hedgeCostTokens: 500,
          savedRepairTokens: 0,
          primaryFailed: true,
          altFailed: true,
        },
      ],
    });
    const serialized = JSON.parse(JSON.stringify(hedgeCtrl.getState())) as unknown;
    const reparsed = parseHedgeControllerState(serialized);
    assert.ok(reparsed, "Prototype-like premise keys must never corrupt persisted hedge controller state");
    assert.ok(Number.isFinite(reparsed.premiseHazard["ev:valid"]?.alpha ?? Number.NaN));
    assert.equal(Object.prototype.hasOwnProperty.call(reparsed.premiseHazard, "constructor"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(reparsed.premiseHazard, "__proto__"), false);
    assert.ok(Number.isFinite(reparsed.premiseHazard["toString"]?.alpha ?? Number.NaN));
    assert.equal(
      Number.isFinite(
        hedgeCtrl.estimateFailureProb(makePremise("valueOf", "g-val")),
      ),
      true,
    );

    // Cardinality cap in memory: adding 300 distinct premises must bound map to <= 256
    hedgeCtrl.recordEpisodeOutcome({
      observedPremises: Array.from({ length: 300 }, (_, i) => ({
        id: `ev:bulk-${i}`,
        kind: "evidence" as const,
        correlationGroup: `g-${i}`,
        invalidated: i % 2 === 0,
      })),
      hedges: [],
    });
    assert.ok(Object.keys(hedgeCtrl.getState().premiseHazard).length <= 256);

    // 2. Read-then-write artifact must NOT self-invalidate on the next unrelated change event!
    const tm = new OrchestratorTruthMaintenanceGraph({
      workspaceAccess: "workspace-write",
      createdAt: "2026-12-11T00:00:00.000Z",
    });
    const mkArt = (id: string, filesRead: string[], filesModified: string[]): OrchestratorArtifact => ({
      artifactId: id,
      wave: 1,
      dispatchId: `d-${id}`,
      agentKey: "exec_1",
      callsign: "DEV-1",
      modelId: "gpt-6.2-astra",
      displayLabel: "Astra",
      providerId: "codex",
      role: "Implementer",
      mode: "workspace-write",
      taskTitle: `Task ${id}`,
      summary: `Summary ${id}`,
      content: `Content ${id}`,
      keyFindings: [`Finding ${id}`],
      filesModified,
      filesRead,
      mediaMarkdown: [],
      uncertainties: [],
      confidence: "high",
      verdict: null,
      verifiedArtifactId: null,
      createdAt: "2026-12-11T00:00:01.000Z",
    });
    const readerArt = mkArt("A1", ["src/a.ts"], ["src/b.ts"]);
    tm.registerArtifact(readerArt, {
      premiseIds: ["req:mission"],
      premiseSnapshot: { "req:mission": 1 },
      dependsOnArtifacts: [],
      correlationGroups: ["g1"],
      actionFingerprint: "fp-a1",
      timestamp: "2026-12-11T00:00:01.000Z",
    });
    const writerArt = mkArt("A2", ["src/a.ts"], ["src/a.ts"]);
    tm.registerArtifact(writerArt, {
      premiseIds: ["req:mission"],
      premiseSnapshot: { "req:mission": 1 },
      dependsOnArtifacts: [],
      correlationGroups: ["g1"],
      actionFingerprint: "fp-a2",
      timestamp: "2026-12-11T00:00:02.000Z",
    });
    assert.equal(readerArt.validityState, "invalidated");
    assert.equal(writerArt.validityState, "valid");
    tm.applyChangeEvent({
      eventId: "unrelated-ev",
      kind: "evidence",
      premiseId: "ev:unrelated",
      action: "update",
      summary: "Completely unrelated premise update",
      timestamp: "2026-12-11T00:00:03.000Z",
    });
    assert.equal(
      writerArt.validityState,
      "valid",
      "Read-then-write artifact must stay valid after an unrelated change event (no self-invalidation!)",
    );

    // 3. evaluateCommitAdmission blocks candidateFilesModified under read-only even for read-only leases
    const tmRo = new OrchestratorTruthMaintenanceGraph({
      workspaceAccess: "read-only",
      createdAt: "2026-12-11T00:00:00.000Z",
    });
    const roAdm = tmRo.evaluateCommitAdmission(
      {
        dispatchId: "d-ro",
        agentKey: "exec_1",
        taskTitle: "Inspect",
        mode: "read-only",
        startEpoch: 1,
        premiseIds: ["req:mission", "perm:workspace"],
        premiseSnapshot: { "req:mission": 1, "perm:workspace": 1 },
        premiseDigests: { "req:mission": "mission-v1", "perm:workspace": "read-only" },
        dependsOnArtifacts: [],
        correlationGroups: ["g1"],
        actionFingerprint: "fp-ro",
        costCategory: "primary",
        abortController: new AbortController(),
      },
      ["src/leaked.ts"],
    );
    assert.equal(roAdm.decision, "reject-permission");

    // 4. AncillaStore same-millisecond LRU pruning (>512 sessions) must preserve newest & evict oldest
    const origToISO = Date.prototype.toISOString;
    const tmpDir = mkdtempSync(join(tmpdir(), "ancilla-lru-tie-"));
    try {
      Date.prototype.toISOString = () => "2026-12-11T00:00:00.000Z";
      const store = new AncillaStore(join(tmpDir, "db.sqlite"));
      for (let i = 0; i < 520; i += 1) {
        store.setOrchestratorHedgeState(`sess-${i}`, { ...createInitialHedgeState(), episodesObserved: i + 1 });
      }
      assert.equal(store.getOrchestratorHedgeState("sess-519")?.episodesObserved, 520);
      assert.equal(store.getOrchestratorHedgeState("sess-0"), null);
      // Updating an older survivor must refresh its LRU rank so subsequent inserts don't evict it
      store.setOrchestratorHedgeState("sess-10", { ...createInitialHedgeState(), episodesObserved: 999 });
      for (let i = 520; i < 530; i += 1) {
        store.setOrchestratorHedgeState(`sess-${i}`, { ...createInitialHedgeState(), episodesObserved: i + 1 });
      }
      assert.equal(store.getOrchestratorHedgeState("sess-10")?.episodesObserved, 999);
      store.close();
    } finally {
      Date.prototype.toISOString = origToISO;
      rmSync(tmpDir, { recursive: true, force: true });
    }

    // 5. Premature Lead synthesize after Wave-1 mid-flight abort leaving ONLY a preparation hedge artifact
    const catalog = makeCatalog();
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [
          { agentKey: "exec_1", providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
          { agentKey: "exec_2", providerId: "claude", accountId: null, modelId: "claude-sonnet-4", executionMode: "read-only" },
        ],
        strategy: "repair-aware",
        executionRegime: "coordinated-team",
        recoveryPolicy: "adaptive",
        hedgePolicy: "adaptive-voi",
        verificationPolicy: "off",
        maxWaves: 3,
        maxParallel: 4,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog,
      strategy: config.strategy,
      workspaceAccess: config.workspaceAccess,
    });
    const channel = new OrchestratorChangeChannel();
    let planCount = 0;
    const outcome = await runOrchestratorEngine(
      {
        runId: "orch-no-premature-synth",
        sessionId: "sess-no-premature-synth",
        prompt: "Audit volatile spec and produce recommendations.",
        config,
        blueprint,
        workspaceSnapshot: "",
        threadContext: null,
        hasWorkspace: true,
        createdAt: "2026-12-11T00:00:00.000Z",
        stopWritesSynthesis: false,
        initialPremises: [
          makePremise("ev:spec", "domain:a", {
            volatile: true,
            failurePrior: 0.85,
            substitutablePremiseId: "ev:alt",
            estimatedBlastCostTokens: 3200,
          }),
          makePremise("ev:alt", "domain:b"),
        ],
      },
      {
        changeSource: channel,
        callOrchestrator: async (req) => {
          if (req.kind === "synthesize") return { text: "Valid synthesis under E2.", usage: null };
          planCount += 1;
          if (planCount === 1) {
            return {
              text: JSON.stringify({
                action: "dispatch",
                waveGoal: "W1",
                thought: "Start primary",
                dispatches: [
                  {
                    agentKey: "exec_1",
                    taskTitle: "Primary spec check",
                    instructions: "Check spec",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "findings",
                    perspective: null,
                    premiseIds: ["ev:spec", "req:mission"],
                    correlationGroup: "domain:a",
                    supersedesArtifactId: null,
                    hedgeForArtifactId: null,
                  },
                ],
                synthesisGuidance: null,
                missionChecklist: [],
                hypotheses: [],
              }),
              usage: null,
            };
          }
          // Lead mistakenly tries to synthesize on Wave 2 with only the preparation hedge on Blackboard!
          return {
            text: JSON.stringify({
              action: "synthesize",
              waveGoal: "Premature synth",
              thought: "Try synthesizing early",
              dispatches: [],
              synthesisGuidance: "Summarize",
              missionChecklist: [],
              hypotheses: [],
            }),
            usage: null,
          };
        },
        runExecutor: async (req) => {
          if (req.costCategory === "preparation") {
            await new Promise((r) => setTimeout(r, 25));
            return { status: "completed", text: "Backup hedge completed", usage: null, toolCalls: 0, error: null };
          }
          if (req.wave === 1) {
            setTimeout(() => {
              channel.push({
                eventId: "ev-spec-v2",
                kind: "evidence",
                premiseId: "ev:spec",
                action: "update",
                summary: "Spec updated v1->v2",
                newDigest: "ev:spec@v2",
                timestamp: "2026-12-11T00:00:01.000Z",
              });
            }, 10);
            await new Promise<void>((resolve) => {
              req.signal.addEventListener("abort", () => resolve(), { once: true });
              setTimeout(resolve, 200);
            });
            return { status: "cancelled", text: "", usage: null, toolCalls: 0, error: "aborted" };
          }
          return { status: "completed", text: "Fresh Epoch-2 primary deliverable.", usage: null, toolCalls: 0, error: null };
        },
        onUpdate: () => {},
        onCheckpoint: async () => {},
        now: () => Date.now(),
      },
      new AbortController().signal,
    );
    assert.equal(outcome.status, "completed");
    assert.equal(outcome.view.resilience?.validUnderLatestState, true);
    assert.deepEqual(outcome.view.resilience?.staleIssues, []);
    assert.ok(outcome.view.waves.length >= 2, "Engine must block premature synthesis and execute a fresh primary wave");
    assert.ok(
      outcome.view.blackboard.some((a) => a.wave === 2 && a.costCategory !== "preparation"),
      "Wave 2 must produce an active primary artifact under the latest epoch",
    );
  });

  it("recovers deterministically when all Wave 1 dispatches abort mid-flight leaving an empty Blackboard and Wave 2 Lead returns synthesize", async () => {
    const catalog = makeCatalog();
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [
          { agentKey: "exec_1", providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
          { agentKey: "exec_2", providerId: "claude", accountId: null, modelId: "claude-sonnet-4", executionMode: "read-only" },
        ],
        strategy: "repair-aware",
        executionRegime: "coordinated-team",
        recoveryPolicy: "adaptive",
        hedgePolicy: "adaptive-voi",
        verificationPolicy: "off",
        maxWaves: 3,
        maxParallel: 4,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog,
      strategy: config.strategy,
      workspaceAccess: config.workspaceAccess,
    });
    const channel = new OrchestratorChangeChannel();
    let planCount = 0;
    let pushedEvents = false;
    let wave1Running = 0;
    const outcome = await runOrchestratorEngine(
      {
        runId: "orch-empty-bb-epoch-recovery",
        sessionId: "sess-empty-bb-epoch-recovery",
        prompt: "Audit volatile spec and produce recommendations.",
        config,
        blueprint,
        workspaceSnapshot: "",
        threadContext: null,
        hasWorkspace: true,
        createdAt: "2026-12-11T00:00:00.000Z",
        stopWritesSynthesis: false,
        initialPremises: [
          makePremise("ev:spec", "domain:a", {
            volatile: true,
            failurePrior: 0.85,
            substitutablePremiseId: "ev:alt",
            estimatedBlastCostTokens: 3200,
          }),
          makePremise("ev:alt", "domain:b"),
        ],
      },
      {
        changeSource: channel,
        callOrchestrator: async (req) => {
          if (req.kind === "synthesize") return { text: "Valid synthesis under latest epoch.", usage: null };
          planCount += 1;
          if (planCount === 1) {
            return {
              text: JSON.stringify({
                action: "dispatch",
                waveGoal: "W1",
                thought: "Start primary",
                dispatches: [
                  {
                    agentKey: "exec_1",
                    taskTitle: "Primary spec check",
                    instructions: "Check spec",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "findings",
                    perspective: null,
                    premiseIds: ["ev:spec", "req:mission"],
                    correlationGroup: "domain:a",
                    supersedesArtifactId: null,
                    hedgeForArtifactId: null,
                  },
                ],
                synthesisGuidance: null,
                missionChecklist: [],
                hypotheses: [],
              }),
              usage: null,
            };
          }
          // Wave 2 Lead mistakenly tries to synthesize while Blackboard is completely empty!
          return {
            text: JSON.stringify({
              action: "synthesize",
              waveGoal: "Premature synth on empty Blackboard",
              thought: "Try synthesizing early",
              dispatches: [],
              synthesisGuidance: "Summarize",
              missionChecklist: [],
              hypotheses: [],
            }),
            usage: null,
          };
        },
        runExecutor: async (req) => {
          if (req.wave === 1) {
            wave1Running += 1;
            if (!pushedEvents && wave1Running >= 2) {
              pushedEvents = true;
              setTimeout(() => {
                channel.push({
                  eventId: "ev-spec-v2",
                  kind: "evidence",
                  premiseId: "ev:spec",
                  action: "update",
                  summary: "Spec updated v1->v2",
                  newDigest: "ev:spec@v2",
                  timestamp: "2026-12-11T00:00:01.000Z",
                });
                channel.push({
                  eventId: "ev-alt-v2",
                  kind: "evidence",
                  premiseId: "ev:alt",
                  action: "update",
                  summary: "Alt updated v1->v2",
                  newDigest: "ev:alt@v2",
                  timestamp: "2026-12-11T00:00:01.000Z",
                });
              }, 10);
            }
            await new Promise<void>((resolve) => {
              if (req.signal.aborted) {
                resolve();
                return;
              }
              req.signal.addEventListener("abort", () => resolve(), { once: true });
              setTimeout(resolve, 400);
            });
            return { status: "cancelled", text: "", usage: null, toolCalls: 0, error: "aborted" };
          }
          return { status: "completed", text: "Fresh latest-epoch primary deliverable.", usage: null, toolCalls: 0, error: null };
        },
        onUpdate: () => {},
        onCheckpoint: async () => {},
        now: () => Date.now(),
      },
      new AbortController().signal,
    );
    assert.equal(outcome.status, "completed");
    assert.equal(outcome.view.resilience?.validUnderLatestState, true);
    assert.deepEqual(outcome.view.resilience?.staleIssues, []);
    assert.ok((outcome.view.resilience?.stateEpoch ?? 1) > 1, "State epoch must advance past 1");
    assert.ok((outcome.view.waves[0]?.dispatches.length ?? 0) >= 2, "Wave 1 must include primary and hedge dispatches");
    assert.ok(
      outcome.view.waves[0]!.dispatches.every((d) => d.abortedStale === true),
      "All Wave 1 dispatches must abort mid-flight before committing",
    );
    assert.equal(
      outcome.view.blackboard.some((a) => a.wave === 1),
      false,
      "Wave 1 must leave an empty Blackboard after all dispatches abort mid-flight",
    );
    assert.ok(
      outcome.view.blackboard.some((a) => a.wave === 2 && a.costCategory !== "preparation"),
      "Wave 2 must produce an active primary artifact under the latest epoch",
    );
  });

  it("does not override Lead synthesize with epoch primary recovery once budgetLedger.exceeded becomes true", async () => {
    const catalog = makeCatalog();
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [
          { agentKey: "exec_1", providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
          { agentKey: "exec_2", providerId: "claude", accountId: null, modelId: "claude-sonnet-4", executionMode: "read-only" },
        ],
        strategy: "repair-aware",
        executionRegime: "coordinated-team",
        recoveryPolicy: "adaptive",
        hedgePolicy: "adaptive-voi",
        verificationPolicy: "off",
        maxWaves: 3,
        maxParallel: 4,
        maxTotalTokens: 150,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog,
      strategy: config.strategy,
      workspaceAccess: config.workspaceAccess,
    });
    const channel = new OrchestratorChangeChannel();
    let planCount = 0;
    let wave2ExecCalls = 0;
    let resolvePrimaryAborted!: () => void;
    const primaryAborted = new Promise<void>((resolve) => {
      resolvePrimaryAborted = resolve;
    });

    const outcome = await runOrchestratorEngine(
      {
        runId: "orch-budget-exceeded-no-epoch-recovery",
        sessionId: "sess-budget-exceeded-no-epoch-recovery",
        prompt: "Audit volatile spec within strict token budget.",
        config,
        blueprint,
        workspaceSnapshot: "",
        threadContext: null,
        hasWorkspace: true,
        createdAt: "2026-12-11T00:00:00.000Z",
        stopWritesSynthesis: false,
        initialPremises: [
          makePremise("ev:spec", "domain:a", {
            volatile: true,
            failurePrior: 0.85,
            substitutablePremiseId: "ev:alt",
            estimatedBlastCostTokens: 3200,
          }),
          makePremise("ev:alt", "domain:b"),
        ],
      },
      {
        changeSource: channel,
        callOrchestrator: async (req) => {
          if (req.kind === "synthesize") {
            return { text: "Budget-bounded synthesis.", usage: null };
          }
          planCount += 1;
          if (planCount === 1) {
            return {
              text: JSON.stringify({
                action: "dispatch",
                waveGoal: "W1",
                thought: "Start primary",
                dispatches: [
                  {
                    agentKey: "exec_1",
                    taskTitle: "Primary spec check",
                    instructions: "Check spec",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "findings",
                    perspective: null,
                    premiseIds: ["ev:spec", "req:mission"],
                    correlationGroup: "domain:a",
                    supersedesArtifactId: null,
                    hedgeForArtifactId: null,
                  },
                ],
                synthesisGuidance: null,
                missionChecklist: [],
                hypotheses: [],
              }),
              usage: { inputTokens: 40, outputTokens: 20, cachedInputTokens: 0, totalTokens: 60 },
            };
          }
          // Wave 2 Lead crosses maxTotalTokens (110 + 60 = 170 > 150) while returning synthesize.
          return {
            text: JSON.stringify({
              action: "synthesize",
              waveGoal: "Stop and synthesize at budget",
              thought: "Budget reached; synthesize available findings",
              dispatches: [],
              synthesisGuidance: "Summarize backup findings",
              missionChecklist: [],
              hypotheses: [],
            }),
            usage: { inputTokens: 40, outputTokens: 20, cachedInputTokens: 0, totalTokens: 60 },
          };
        },
        runExecutor: async (req) => {
          if (req.wave === 1 && req.costCategory === "preparation") {
            await primaryAborted;
            return {
              status: "completed",
              text: "Backup hedge completed within budget",
              usage: { inputTokens: 40, outputTokens: 10, cachedInputTokens: 0, totalTokens: 50 },
              toolCalls: 0,
              error: null,
            };
          }
          if (req.wave === 1) {
            setTimeout(() => {
              channel.push({
                eventId: "ev-spec-v2-budget",
                kind: "evidence",
                premiseId: "ev:spec",
                action: "update",
                summary: "Spec updated v1->v2",
                newDigest: "ev:spec@v2",
                timestamp: "2026-12-11T00:00:01.000Z",
              });
            }, 10);
            await new Promise<void>((resolve) => {
              if (req.signal.aborted) {
                resolve();
                return;
              }
              req.signal.addEventListener("abort", () => resolve(), { once: true });
              setTimeout(resolve, 400);
            });
            resolvePrimaryAborted();
            return { status: "cancelled", text: "", usage: null, toolCalls: 0, error: "aborted" };
          }
          wave2ExecCalls += 1;
          return {
            status: "completed",
            text: "Unexpected Wave 2 dispatch after budget exceeded.",
            usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, totalTokens: 150 },
            toolCalls: 0,
            error: null,
          };
        },
        onUpdate: () => {},
        onCheckpoint: async () => {},
        now: () => Date.now(),
      },
      new AbortController().signal,
    );

    assert.equal(wave2ExecCalls, 0, "Engine must not launch unbudgeted Wave 2 dispatches once budgetLedger.exceeded is true");
    assert.equal(outcome.view.waves.length, 1, "Wave 2 recovery wave must not be created when budget is exceeded");
    assert.equal(outcome.view.budgetLedger?.exceeded, true);
    assert.equal(outcome.view.budgetLedger?.totalTokens, 170);
    assert.equal(outcome.view.resilience?.stateEpoch, 2);
    assert.equal(
      outcome.view.blackboard.filter((a) => a.verifiedArtifactId === null && a.costCategory !== "preparation").length,
      0,
      "Only the Wave 1 anticipatory preparation hedge should exist on the Blackboard",
    );
    assert.equal(
      (outcome.view.resilience?.recoveryDecisions ?? []).some((d) => d.action === "local-repair"),
      false,
      "buildEpochPrimaryRecoveryDecision must not run when budgetLedger.exceeded is true",
    );
  });

  it("Tier 5 G2a: plan-fail autoVerify/autoRefine fallback does not dispatch once budgetLedger.exceeded becomes true", async () => {
    const catalog = makeCatalog();
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [
          { agentKey: "exec_1", providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
          { agentKey: "exec_2", providerId: "claude", accountId: null, modelId: "claude-sonnet-4", executionMode: "read-only" },
        ],
        strategy: "emergent-convergence",
        executionRegime: "coordinated-team",
        verificationPolicy: "strict",
        maxWaves: 3,
        maxParallel: 4,
        maxTotalTokens: 100,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog,
      strategy: config.strategy,
      workspaceAccess: config.workspaceAccess,
    });
    let planCount = 0;
    let wave2ExecCalls = 0;

    const outcome = await runOrchestratorEngine(
      {
        runId: "orch-g2a-plan-fail-budget",
        sessionId: "sess-g2a",
        prompt: "Audit within strict token cap.",
        config,
        blueprint,
        workspaceSnapshot: "",
        threadContext: null,
        hasWorkspace: true,
        createdAt: "2026-12-11T00:00:00.000Z",
        stopWritesSynthesis: false,
      },
      {
        callOrchestrator: async (req) => {
          if (req.kind === "synthesize") {
            return { text: "Budget-bounded synthesis.", usage: null };
          }
          planCount += 1;
          if (planCount === 1) {
            return {
              text: JSON.stringify({
                action: "dispatch",
                waveGoal: "W1",
                thought: "Start primary",
                dispatches: [
                  {
                    agentKey: "exec_1",
                    taskTitle: "Primary check",
                    instructions: "Inspect",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "findings",
                    perspective: null,
                  },
                ],
                synthesisGuidance: null,
                missionChecklist: [],
                hypotheses: [],
              }),
              usage: { inputTokens: 30, outputTokens: 20, cachedInputTokens: 0, totalTokens: 50 },
            };
          }
          // Wave 2 Lead returns invalid JSON while crossing maxTotalTokens (90 + 60 = 150 > 100)
          return {
            text: "NOT_VALID_JSON",
            usage: { inputTokens: 40, outputTokens: 20, cachedInputTokens: 0, totalTokens: 60 },
          };
        },
        runExecutor: async (req) => {
          if (req.wave === 1) {
            return {
              status: "completed",
              text: "### Key Findings\n- Primary completed.\nConfidence: high",
              usage: { inputTokens: 25, outputTokens: 15, cachedInputTokens: 0, totalTokens: 40 },
              toolCalls: 0,
              error: null,
            };
          }
          wave2ExecCalls += 1;
          return {
            status: "completed",
            text: "Unexpected Wave 2 verify dispatch",
            usage: { inputTokens: 50, outputTokens: 20, cachedInputTokens: 0, totalTokens: 70 },
            toolCalls: 0,
            error: null,
          };
        },
        onUpdate: () => {},
        onCheckpoint: async () => {},
        now: () => Date.now(),
      },
      new AbortController().signal,
    );

    assert.equal(wave2ExecCalls, 0, "Plan-fail autoVerify/autoRefine must not dispatch once budgetLedger.exceeded is true");
    assert.equal(outcome.view.waves.length, 1);
    assert.equal(outcome.view.budgetLedger?.exceeded, true);
  });

  it("Tier 5 G2b: autoRecovery on synthesize does not dispatch repair wave or supersedeAllForRestart once budgetLedger.exceeded becomes true", async () => {
    const catalog = makeCatalog();
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [
          { agentKey: "exec_1", providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
          { agentKey: "exec_2", providerId: "claude", accountId: null, modelId: "claude-sonnet-4", executionMode: "read-only" },
        ],
        strategy: "repair-aware",
        executionRegime: "coordinated-team",
        recoveryPolicy: "adaptive",
        hedgePolicy: "off",
        verificationPolicy: "off",
        maxWaves: 3,
        maxParallel: 4,
        maxTotalTokens: 100,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog,
      strategy: config.strategy,
      workspaceAccess: config.workspaceAccess,
    });
    const channel = new OrchestratorChangeChannel();
    let planCount = 0;
    let wave2ExecCalls = 0;

    const outcome = await runOrchestratorEngine(
      {
        runId: "orch-g2b-autorecovery-budget",
        sessionId: "sess-g2b",
        prompt: "Audit dirty artifact within strict budget.",
        config,
        blueprint,
        workspaceSnapshot: "",
        threadContext: null,
        hasWorkspace: true,
        createdAt: "2026-12-11T00:00:00.000Z",
        stopWritesSynthesis: false,
        initialPremises: [makePremise("ev:spec", "domain:a")],
      },
      {
        changeSource: channel,
        callOrchestrator: async (req) => {
          if (req.kind === "synthesize") {
            return { text: "Budget-bounded synthesis.", usage: null };
          }
          planCount += 1;
          if (planCount === 1) {
            return {
              text: JSON.stringify({
                action: "dispatch",
                waveGoal: "W1",
                thought: "Start primary",
                dispatches: [
                  {
                    agentKey: "exec_1",
                    taskTitle: "Primary spec check",
                    instructions: "Check spec",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "findings",
                    perspective: null,
                    premiseIds: ["ev:spec", "req:mission"],
                    correlationGroup: "domain:a",
                  },
                ],
                synthesisGuidance: null,
                missionChecklist: [],
                hypotheses: [],
              }),
              usage: { inputTokens: 30, outputTokens: 20, cachedInputTokens: 0, totalTokens: 50 },
            };
          }
          // Invalidate premise right before returning synthesize so dirty artifact exists,
          // while Wave 2 Lead crosses maxTotalTokens (90 + 60 = 150 > 100).
          channel.push({
            eventId: "ev-g2b-dirty",
            kind: "evidence",
            premiseId: "ev:spec",
            action: "invalidate",
            summary: "Spec invalidated at budget boundary",
            timestamp: "2026-12-11T00:00:02.000Z",
          });
          return {
            text: JSON.stringify({
              action: "synthesize",
              waveGoal: "Stop and synthesize at budget",
              thought: "Budget exceeded",
              dispatches: [],
              synthesisGuidance: "Summarize cleanly",
              missionChecklist: [],
              hypotheses: [],
            }),
            usage: { inputTokens: 40, outputTokens: 20, cachedInputTokens: 0, totalTokens: 60 },
          };
        },
        runExecutor: async (req) => {
          if (req.wave === 1) {
            return {
              status: "completed",
              text: "### Key Findings\n- Spec v1 checked.\nConfidence: high",
              usage: { inputTokens: 25, outputTokens: 15, cachedInputTokens: 0, totalTokens: 40 },
              toolCalls: 0,
              error: null,
            };
          }
          wave2ExecCalls += 1;
          return {
            status: "completed",
            text: "Unexpected Wave 2 autoRecovery dispatch",
            usage: { inputTokens: 50, outputTokens: 20, cachedInputTokens: 0, totalTokens: 70 },
            toolCalls: 0,
            error: null,
          };
        },
        onUpdate: () => {},
        onCheckpoint: async () => {},
        now: () => Date.now(),
      },
      new AbortController().signal,
    );

    assert.equal(wave2ExecCalls, 0, "autoRecovery on synthesize must not launch Wave 2 repair once budgetLedger.exceeded is true");
    assert.equal(outcome.view.waves.length, 1);
    assert.equal(outcome.view.budgetLedger?.exceeded, true);
    assert.equal(
      (outcome.view.resilience?.recoveryDecisions ?? []).some(
        (d) => d.action === "full-restart" || d.action === "local-repair",
      ),
      false,
      "autoRecovery must not invoke supersedeAllForRestart or local-repair once budgetLedger.exceeded is true",
    );
  });

  it("Tier 5 G2c: autoRefine on synthesize does not dispatch refinement once budgetLedger.exceeded becomes true", async () => {
    const catalog = makeCatalog();
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [
          { agentKey: "exec_1", providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
          { agentKey: "exec_2", providerId: "claude", accountId: null, modelId: "claude-sonnet-4", executionMode: "read-only" },
        ],
        strategy: "emergent-convergence",
        executionRegime: "coordinated-team",
        verificationPolicy: "strict",
        maxWaves: 4,
        maxParallel: 4,
        maxTotalTokens: 150,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog,
      strategy: config.strategy,
      workspaceAccess: config.workspaceAccess,
    });
    let planCount = 0;
    let wave3ExecCalls = 0;

    const outcome = await runOrchestratorEngine(
      {
        runId: "orch-g2c-autorefine-budget",
        sessionId: "sess-g2c",
        prompt: "Verify and refine within strict token budget.",
        config,
        blueprint,
        workspaceSnapshot: "",
        threadContext: null,
        hasWorkspace: true,
        createdAt: "2026-12-11T00:00:00.000Z",
        stopWritesSynthesis: false,
      },
      {
        callOrchestrator: async (req) => {
          if (req.kind === "synthesize") {
            return { text: "Budget-bounded synthesis.", usage: null };
          }
          planCount += 1;
          if (planCount === 1) {
            return {
              text: JSON.stringify({
                action: "dispatch",
                waveGoal: "W1",
                thought: "Primary",
                dispatches: [
                  {
                    agentKey: "exec_1",
                    taskTitle: "Primary task",
                    instructions: "Analyze",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "findings",
                    perspective: null,
                  },
                ],
                synthesisGuidance: null,
                missionChecklist: [],
                hypotheses: [],
              }),
              usage: { inputTokens: 20, outputTokens: 20, cachedInputTokens: 0, totalTokens: 40 },
            };
          }
          if (planCount === 2) {
            return {
              text: JSON.stringify({
                action: "verify",
                waveGoal: "W2 Verify",
                thought: "Verify A1",
                dispatches: [
                  {
                    agentKey: "exec_2",
                    taskTitle: "Verify A1",
                    instructions: "Verify A1",
                    mode: "read-only",
                    dependsOnArtifacts: ["A1"],
                    verifyArtifactId: "A1",
                    expectedOutput: "verdict",
                    perspective: "critic",
                  },
                ],
                synthesisGuidance: null,
                missionChecklist: [],
                hypotheses: [],
              }),
              usage: { inputTokens: 15, outputTokens: 15, cachedInputTokens: 0, totalTokens: 30 },
            };
          }
          // Wave 3 Lead crosses maxTotalTokens (140 + 60 = 200 > 150) while returning synthesize
          return {
            text: JSON.stringify({
              action: "synthesize",
              waveGoal: "Synthesize at budget cap",
              thought: "Stop now",
              dispatches: [],
              synthesisGuidance: "Summarize with open issues noted",
              missionChecklist: [],
              hypotheses: [],
            }),
            usage: { inputTokens: 40, outputTokens: 20, cachedInputTokens: 0, totalTokens: 60 },
          };
        },
        runExecutor: async (req) => {
          if (req.wave === 1) {
            return {
              status: "completed",
              text: "### Key Findings\n- Draft finding.\nConfidence: medium",
              usage: { inputTokens: 30, outputTokens: 20, cachedInputTokens: 0, totalTokens: 50 },
              toolCalls: 0,
              error: null,
            };
          }
          if (req.wave === 2) {
            return {
              status: "completed",
              text: "VERDICT: ISSUES_FOUND\n### Gaps\n- Needs follow-up check.",
              usage: { inputTokens: 10, outputTokens: 10, cachedInputTokens: 0, totalTokens: 20 },
              toolCalls: 0,
              error: null,
            };
          }
          wave3ExecCalls += 1;
          return {
            status: "completed",
            text: "Unexpected Wave 3 refinement dispatch",
            usage: { inputTokens: 50, outputTokens: 20, cachedInputTokens: 0, totalTokens: 70 },
            toolCalls: 0,
            error: null,
          };
        },
        onUpdate: () => {},
        onCheckpoint: async () => {},
        now: () => Date.now(),
      },
      new AbortController().signal,
    );

    assert.equal(wave3ExecCalls, 0, "autoRefine on synthesize must not launch Wave 3 refinement once budgetLedger.exceeded is true");
    assert.equal(outcome.view.waves.length, 2);
    assert.equal(outcome.view.budgetLedger?.exceeded, true);
  });

  it("Tier 5 G2d: autoHypothesis on synthesize does not dispatch hypothesis resolution once budgetLedger.exceeded becomes true", async () => {
    const catalog = makeCatalog();
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [
          { agentKey: "exec_1", providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
          { agentKey: "exec_2", providerId: "claude", accountId: null, modelId: "claude-sonnet-4", executionMode: "read-only" },
        ],
        strategy: "emergent-convergence",
        executionRegime: "coordinated-team",
        verificationPolicy: "off",
        maxWaves: 3,
        maxParallel: 4,
        maxTotalTokens: 100,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog,
      strategy: config.strategy,
      workspaceAccess: config.workspaceAccess,
    });
    let planCount = 0;
    let wave2ExecCalls = 0;

    const outcome = await runOrchestratorEngine(
      {
        runId: "orch-g2d-autohypothesis-budget",
        sessionId: "sess-g2d",
        prompt: "Test hypotheses within strict token budget.",
        config,
        blueprint,
        workspaceSnapshot: "",
        threadContext: null,
        hasWorkspace: true,
        createdAt: "2026-12-11T00:00:00.000Z",
        stopWritesSynthesis: false,
      },
      {
        callOrchestrator: async (req) => {
          if (req.kind === "synthesize") {
            return { text: "Budget-bounded synthesis.", usage: null };
          }
          planCount += 1;
          if (planCount === 1) {
            return {
              text: JSON.stringify({
                action: "dispatch",
                waveGoal: "W1",
                thought: "Start primary with open hypothesis",
                dispatches: [
                  {
                    agentKey: "exec_1",
                    taskTitle: "Primary task",
                    instructions: "Inspect",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "findings",
                    perspective: null,
                  },
                ],
                synthesisGuidance: null,
                missionChecklist: [],
                hypotheses: [
                  {
                    id: "H1",
                    statement: "Cache invalidation lags behind updates",
                    status: "open",
                    ownerAgentKey: "exec_1",
                    evidenceFor: [],
                    evidenceAgainst: [],
                    testPlan: "Inspect cache TTL",
                  },
                ],
              }),
              usage: { inputTokens: 30, outputTokens: 20, cachedInputTokens: 0, totalTokens: 50 },
            };
          }
          // Wave 2 Lead crosses maxTotalTokens (90 + 60 = 150 > 100) while returning synthesize
          return {
            text: JSON.stringify({
              action: "synthesize",
              waveGoal: "Synthesize at budget cap",
              thought: "Stop at budget",
              dispatches: [],
              synthesisGuidance: "Summarize open hypotheses",
              missionChecklist: [],
              hypotheses: [],
            }),
            usage: { inputTokens: 40, outputTokens: 20, cachedInputTokens: 0, totalTokens: 60 },
          };
        },
        runExecutor: async (req) => {
          if (req.wave === 1) {
            return {
              status: "completed",
              text: "### Key Findings\n- Initial probe done.\nConfidence: high",
              usage: { inputTokens: 25, outputTokens: 15, cachedInputTokens: 0, totalTokens: 40 },
              toolCalls: 0,
              error: null,
            };
          }
          wave2ExecCalls += 1;
          return {
            status: "completed",
            text: "Unexpected Wave 2 hypothesis resolution dispatch",
            usage: { inputTokens: 50, outputTokens: 20, cachedInputTokens: 0, totalTokens: 70 },
            toolCalls: 0,
            error: null,
          };
        },
        onUpdate: () => {},
        onCheckpoint: async () => {},
        now: () => Date.now(),
      },
      new AbortController().signal,
    );

    assert.equal(wave2ExecCalls, 0, "autoHypothesis on synthesize must not dispatch once budgetLedger.exceeded is true");
    assert.equal(outcome.view.waves.length, 1);
    assert.equal(outcome.view.budgetLedger?.exceeded, true);
  });
});
