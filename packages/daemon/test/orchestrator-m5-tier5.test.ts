import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildBlackboardArtifact,
  buildExecutorTaskPrompt,
  classifyVerificationVerdict,
  compileTeamBlueprint,
  formatInformationBottleneckBlackboard,
  inferAgentCapabilityProfile,
  isActionableVerificationIssue,
  isIndependentVerification,
  makeModelRefKey,
  normalizeOrchestratorConfig,
  poolBlackboardClaims,
  runOrchestratorEngine,
  type OrchestratorCatalogEntry,
  type PlacementCoordinator,
  type PlacementLeaseGrant,
  type PlacementLeaseRequest,
} from "../src/index.js";

function makeEntry(input: {
  providerId: OrchestratorCatalogEntry["providerId"];
  accountId?: string | null;
  modelId: string;
  canonicalId?: string | null;
  locality?: OrchestratorCatalogEntry["locality"];
  contextLimit?: number | null;
  supportsTools?: boolean;
}): OrchestratorCatalogEntry {
  const accountId = input.accountId ?? null;
  const locality = input.locality ?? (input.providerId === "api" ? "local" : "cloud");
  const profile = inferAgentCapabilityProfile({
    providerId: input.providerId,
    modelId: input.modelId,
    canonicalId: input.canonicalId ?? input.modelId,
    contextLimit: input.contextLimit ?? null,
    supportsTools: input.supportsTools,
    locality,
  });
  return {
    refKey: makeModelRefKey(input.providerId, accountId, input.modelId),
    providerId: input.providerId,
    providerDisplayName: input.providerId,
    accountId,
    accountLabel: accountId ?? input.providerId,
    modelId: input.modelId,
    canonicalId: input.canonicalId ?? input.modelId,
    displayLabel: input.modelId,
    description: null,
    locality,
    available: true,
    unavailableReason: null,
    isCanonicalDuplicate: false,
    aliasFor: null,
    profile,
  };
}

function buildTier5Catalog(): OrchestratorCatalogEntry[] {
  return [
    makeEntry({ providerId: "muse", modelId: "muse-wonder-full-1.0", locality: "cloud", contextLimit: 200_000, supportsTools: true }),
    makeEntry({ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", locality: "local", contextLimit: 65_536, supportsTools: true }),
    makeEntry({ providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", locality: "local", contextLimit: 131_072, supportsTools: true }),
    makeEntry({ providerId: "api", accountId: "api-mesh-local", modelId: "cellgemma", locality: "local", contextLimit: 16_384, supportsTools: false }),
  ];
}

describe("M5 Tier-5 White-Box Adversarial Hardening (@ancilla/daemon)", () => {
  it("[REGRESSION-BUG-2] classifyVerificationVerdict parses prompt-specified backticked verdicts cleanly", () => {
    const verifiedInline = classifyVerificationVerdict(
      "- **Verdict**: `verified`\nAudited for race conditions and missing bounds; all checks passed.",
      true,
    );
    assert.equal(verifiedInline.verdict, "verified");
    assert.equal(verifiedInline.fallback, false);
    assert.equal(verifiedInline.ambiguous, false);

    const passInline = classifyVerificationVerdict("- **Verdict**: `pass`\nAll logic is sound.", true);
    assert.equal(passInline.verdict, "verified");
    assert.equal(passInline.fallback, false);

    const verifiedHeading = classifyVerificationVerdict("### Verdict\n`verified`\nChecked for potential leak.", true);
    assert.equal(verifiedHeading.verdict, "verified");
    assert.equal(verifiedHeading.fallback, false);

    const issuesInline = classifyVerificationVerdict("- **Verdict**: `issues-found`\nSee section above.", true);
    assert.equal(issuesInline.verdict, "issues-found");
    assert.equal(issuesInline.fallback, false);
    assert.equal(
      isActionableVerificationIssue({
        verdict: issuesInline.verdict,
        verdictParseFallback: issuesInline.fallback,
        verdictParseAmbiguous: issuesInline.ambiguous,
        uncertainties: [],
        keyFindings: [],
      }),
      true,
    );
  });

  it("[REGRESSION-BUG-4] buildExecutorTaskPrompt enforces <= 8,000 char hardCeiling on <=20K verify dispatches without dropping body", () => {
    const catalog = buildTier5Catalog();
    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" },
      executors: [
        { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "pure-inference" },
        { providerId: "api", accountId: "api-mesh-local", modelId: "cellgemma", executionMode: "pure-inference" },
      ],
      catalog,
      strategy: "adaptive",
      workspaceAccess: "read-only",
    });

    const richCandidate = buildBlackboardArtifact({
      artifactId: "A1",
      wave: 1,
      dispatchId: "d1",
      executor: bp.executors[0]!,
      mode: "read-only",
      taskTitle: "Inspect module",
      rawText: JSON.stringify({
        keyFindings: ["Found scheduling race in worker pool."],
        atomicClaims: Array.from({ length: 8 }, (_, i) => ({
          statement: `Claim ${i}: ${"x".repeat(170)}`,
          polarity: "assert",
        })),
        evidenceSources: Array.from({ length: 12 }, (_, i) => ({
          kind: "file",
          locator: `packages/daemon/src/orchestrator/very_long_module_name_${i}_${"z".repeat(120)}.ts:${100 + i}`,
          verifiedByTool: true,
        })),
        confidence: "high",
      }),
      verifyArtifactId: null,
      harbor: {
        id: "h1",
        stage: "E_strict",
        isolationTier: "tier-a",
        status: "failed",
        exitCode: 1,
        command: ["npm", "test"],
        executedTests: 10,
        passedTests: 8,
        baselineTests: 10,
        tamperedPaths: [],
        hostEscapeDetected: false,
        outputExcerpt: "FAIL " + "err ".repeat(120),
        durationMs: 120,
        digest: "d",
      },
      taintTags: ["external:web"],
      createdAt: "2026-12-14T00:00:00Z",
    });

    const prompt = buildExecutorTaskPrompt({
      executor: bp.executors[1]!,
      orchestratorLabel: bp.orchestrator.displayLabel,
      topologyName: bp.topologyName,
      mode: "pure-inference",
      objective: "Audit A1 thoroughly.",
      taskTitle: "Verify A1",
      instructions: "Verify every claim in A1. " + "detail ".repeat(650),
      expectedOutput: "Explicit verdict.",
      referencedArtifacts: [richCandidate],
      verifyArtifact: richCandidate,
      isVisual: false,
      waveKind: "verify",
    });

    assert.ok(prompt.length <= 8_000, `Expected <= 8000 chars for 16K ctx cellgemma verify prompt, got ${prompt.length}`);
    assert.ok(!prompt.includes("(Candidate content omitted to stay within context budget.)"), "Candidate body excerpt must be retained");
    assert.ok(prompt.includes("## HANDOFF FORMAT"));
    const opens = (prompt.match(/<untrusted_data\b/g) ?? []).length;
    const closes = (prompt.match(/<\/untrusted_data>/g) ?? []).length;
    assert.equal(opens, closes, "tainted tags must stay balanced");
    assert.ok(opens >= 1);
  });

  it("formatInformationBottleneckBlackboard preserves balanced <untrusted_data> tags under tight hardCeilingChars", () => {
    const catalog = buildTier5Catalog();
    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" },
      executors: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "pure-inference" }],
      catalog,
      strategy: "fast-delegate",
      workspaceAccess: "read-only",
    });
    const tainted = buildBlackboardArtifact({
      artifactId: "A1",
      wave: 1,
      dispatchId: "d1",
      executor: bp.executors[0]!,
      mode: "read-only",
      taskTitle: "Web check",
      rawText: "Observation from web: " + "alpha ".repeat(400),
      verifyArtifactId: null,
      taintTags: ["external:web"],
      createdAt: "2026-12-14T00:00:00Z",
    });

    for (const ceil of [400, 700, 1200, 2000]) {
      const rendered = formatInformationBottleneckBlackboard({
        blackboard: [tainted],
        contextWindowTokens: 16_384,
        hardCeilingChars: ceil,
      });
      assert.ok(rendered.length <= ceil, `ceiling ${ceil} exceeded: ${rendered.length}`);
      const opens = (rendered.match(/<untrusted_data\b/g) ?? []).length;
      const closes = (rendered.match(/<\/untrusted_data>/g) ?? []).length;
      assert.equal(opens, closes, `unbalanced <untrusted_data> at ceiling ${ceil}`);
    }
  });

  it("[REGRESSION-BUG-5] poolBlackboardClaims does not flip coding 'reduces/decreases' claims into false high-severity fault lines", () => {
    const catalog = buildTier5Catalog();
    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" },
      executors: [
        { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "pure-inference" },
        { providerId: "api", accountId: "api-mesh-local", modelId: "cellgemma", executionMode: "pure-inference" },
      ],
      catalog,
      strategy: "adaptive",
      workspaceAccess: "read-only",
    });

    const a1 = buildBlackboardArtifact({
      artifactId: "A1",
      wave: 1,
      dispatchId: "d1",
      executor: bp.executors[0]!,
      mode: "pure-inference",
      taskTitle: "Analyze caching",
      rawText: JSON.stringify({
        atomicClaims: [{ statement: "Caching reduces memory allocation overhead in worker pool.", polarity: "assert" }],
        confidence: "high",
      }),
      verifyArtifactId: null,
      createdAt: "2026-12-14T00:00:00Z",
    });
    const a2 = buildBlackboardArtifact({
      artifactId: "A2",
      wave: 1,
      dispatchId: "d2",
      executor: bp.executors[1]!,
      mode: "pure-inference",
      taskTitle: "Analyze caching",
      rawText: JSON.stringify({
        atomicClaims: [{ statement: "Caching lowers memory allocation overhead in worker pool.", polarity: "assert" }],
        confidence: "high",
      }),
      verifyArtifactId: null,
      createdAt: "2026-12-14T00:00:01Z",
    });

    const pool = poolBlackboardClaims({ blackboard: [a1, a2], blueprint: bp });
    assert.equal(pool.faultLines.filter((f) => f.severity === "high").length, 0);
  });

  it("[REGRESSION-BUG-6] isIndependentVerification rejects same-lineage cellgemma verifying medgemma when disjoint qwen4 exists", () => {
    const catalog = buildTier5Catalog();
    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" },
      executors: [
        { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "pure-inference" },
        { providerId: "api", accountId: "api-mesh-local", modelId: "cellgemma", executionMode: "pure-inference" },
        { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "pure-inference" },
      ],
      catalog,
      strategy: "adaptive",
      workspaceAccess: "read-only",
    });
    assert.equal(
      isIndependentVerification({ verifierAgentKey: "exec_2", targetAgentKey: "exec_1", executors: bp.executors }),
      false,
      "same-lineage gemma peer cellgemma must not count as cross-family verifier for medgemma when qwen4 is present",
    );
    assert.equal(
      isIndependentVerification({ verifierAgentKey: "exec_3", targetAgentKey: "exec_1", executors: bp.executors }),
      true,
    );
  });

  it("[REGRESSION-BUG-1] single-host 409 busy under PlacementCoordinator retries inline instead of consuming rec.retried on failed failover", async () => {
    const catalog = buildTier5Catalog();
    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" },
      executors: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "pure-inference" }],
      catalog,
      strategy: "adaptive",
      workspaceAccess: "read-only",
    });
    const cfg = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" },
        executors: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "pure-inference" }],
        verificationPolicy: "off",
        executionRegime: "coordinated-team",
        maxWaves: 2,
      },
      false,
    );

    const singleHostCoord: PlacementCoordinator = {
      async tryAcquireLease(req) {
        return this.acquireLease(req);
      },
      async acquireLease(req: PlacementLeaseRequest): Promise<PlacementLeaseGrant> {
        if (req.excludeHostIds?.includes("calderon")) {
          throw new Error('No eligible healthy hosts available for model "qwen4".');
        }
        return {
          leaseId: "l-1",
          selected: req.candidates[0]!,
          hostId: "calderon",
          gpuIds: [0],
          placementReason: "single-host",
          decisionOverheadMs: 0.1,
          release: async () => undefined,
        };
      },
    };

    let execCalls = 0;
    const res = await runOrchestratorEngine(
      {
        runId: "t5-bug1",
        sessionId: "s-t5-bug1",
        prompt: "Test single-host 409 recovery",
        workspaceSnapshot: null,
        threadContext: null,
        hasWorkspace: false,
        createdAt: "2026-12-14T00:00:00Z",
        stopWritesSynthesis: true,
        config: cfg,
        blueprint: bp,
      },
      {
        now: () => Date.now(),
        onUpdate: () => undefined,
        onCheckpoint: async () => undefined,
        placementCoordinator: singleHostCoord,
        callOrchestrator: async ({ kind }) =>
          kind === "synthesize"
            ? { text: "## Resolution\nRecovered cleanly on single host.", usage: null }
            : {
                text: JSON.stringify({
                  action: "dispatch",
                  waveGoal: "Run qwen4",
                  thought: "Go",
                  dispatches: [{ agentKey: "exec_1", taskTitle: "Task", instructions: "Do task", mode: "pure-inference", dependsOnArtifacts: [] }],
                }),
                usage: null,
              },
        runExecutor: async () => {
          execCalls += 1;
          if (execCalls === 1) {
            return { status: "failed", text: "", usage: null, toolCalls: 0, error: "HTTP 409 runtime_busy", failureKind: "busy" };
          }
          return { status: "completed", text: "### Key Findings\n- Recovered on single-host retry.\n### Confidence\nhigh", usage: null, toolCalls: 0, error: null };
        },
      },
      new AbortController().signal,
    );

    assert.equal(execCalls, 2);
    assert.equal(res.status, "completed");
    assert.equal(res.view.waves[0]?.dispatches[0]?.status, "completed");
  });

  it("[REGRESSION-BUG-3] non-actionable ambiguous verification does not block auto fault-line debate on FL1", async () => {
    const catalog = buildTier5Catalog();
    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" },
      executors: [
        { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "pure-inference" },
        { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "pure-inference" },
      ],
      catalog,
      strategy: "adaptive",
      workspaceAccess: "read-only",
    });
    const cfg = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" },
        executors: [
          { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "pure-inference" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "pure-inference" },
        ],
        verificationPolicy: "auto",
        executionRegime: "coordinated-team",
        maxWaves: 5,
      },
      false,
    );

    let pWave = 0;
    const res = await runOrchestratorEngine(
      {
        runId: "t5-bug3",
        sessionId: "s-t5-bug3",
        prompt: "Arbitrate TNF contradiction",
        workspaceSnapshot: null,
        threadContext: null,
        hasWorkspace: false,
        createdAt: "2026-12-14T00:00:00Z",
        stopWritesSynthesis: true,
        config: cfg,
        blueprint: bp,
      },
      {
        now: () => Date.now(),
        onUpdate: () => undefined,
        onCheckpoint: async () => undefined,
        callOrchestrator: async ({ kind }) => {
          if (kind === "synthesize") return { text: "## Resolution\nArbitrated TNF.", usage: null };
          pWave += 1;
          if (pWave === 1) {
            return {
              text: JSON.stringify({
                action: "dispatch",
                waveGoal: "Wave 1",
                thought: "Go",
                dispatches: [
                  { agentKey: "exec_1", taskTitle: "Check 1", instructions: "Analyze TNF", mode: "pure-inference", dependsOnArtifacts: [] },
                  { agentKey: "exec_2", taskTitle: "Check 2", instructions: "Analyze TNF", mode: "pure-inference", dependsOnArtifacts: [] },
                ],
              }),
              usage: null,
            };
          }
          if (pWave === 2) {
            return {
              text: JSON.stringify({
                action: "verify",
                waveGoal: "Verify A1",
                thought: "Audit",
                dispatches: [{ agentKey: "exec_2", taskTitle: "Verify A1", instructions: "Verify A1", mode: "pure-inference", dependsOnArtifacts: ["A1"], verifyArtifactId: "A1" }],
              }),
              usage: null,
            };
          }
          return { text: JSON.stringify({ action: "synthesize", waveGoal: "Done", thought: "Done", dispatches: [] }), usage: null };
        },
        runExecutor: async (req) => {
          if (req.prompt.includes("BLINDED ADVERSARIAL VERIFICATION TARGET")) {
            return { status: "completed", text: "Reviewed the candidate output and compared notes.", usage: null, toolCalls: 0, error: null };
          }
          if (req.executor.agentKey === "exec_1") {
            return { status: "completed", text: JSON.stringify({ atomicClaims: [{ statement: "TNF signaling is active (+TNF)", polarity: "assert" }], confidence: "high" }), usage: null, toolCalls: 0, error: null };
          }
          return { status: "completed", text: JSON.stringify({ atomicClaims: [{ statement: "TNF signaling is inactive (-TNF)", polarity: "refute" }], confidence: "high" }), usage: null, toolCalls: 0, error: null };
        },
      },
      new AbortController().signal,
    );

    assert.ok(res.view.waves.some((w) => w.kind === "debate"), `Expected debate wave, got ${res.view.waves.map((w) => w.kind).join(",")}`);
  });

  it("[REGRESSION-G1] classifyVerificationVerdict and buildBlackboardArtifact parse quoted verdicts and strip <think> blocks before explicit verdicts", () => {
    const catalog = buildTier5Catalog();
    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" },
      executors: [
        { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "pure-inference" },
        { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "pure-inference" },
      ],
      catalog,
      strategy: "adaptive",
      workspaceAccess: "read-only",
    });

    const doubleQuotedText = '- **Verdict**: "verified"\nAudited for race conditions and missing bounds; all checks passed.';
    const doubleQuotedMeta = classifyVerificationVerdict(doubleQuotedText, true);
    assert.equal(doubleQuotedMeta.verdict, "verified");
    assert.equal(doubleQuotedMeta.fallback, false);
    assert.equal(doubleQuotedMeta.ambiguous, false);

    const doubleQuotedArtifact = buildBlackboardArtifact({
      artifactId: "V1",
      wave: 2,
      dispatchId: "d-v1",
      executor: bp.executors[1]!,
      mode: "pure-inference",
      taskTitle: "Verify A1",
      rawText: doubleQuotedText,
      verifyArtifactId: "A1",
      createdAt: "2026-12-14T00:00:00Z",
    });
    assert.equal(doubleQuotedArtifact.verdict, "verified");
    assert.equal(Boolean(doubleQuotedArtifact.verdictParseFallback), false);

    const singleQuotedText = "### Verdict\n'verified'\nChecked for race conditions and missing bounds.";
    const singleQuotedMeta = classifyVerificationVerdict(singleQuotedText, true);
    assert.equal(singleQuotedMeta.verdict, "verified");
    assert.equal(singleQuotedMeta.fallback, false);
    assert.equal(singleQuotedMeta.ambiguous, false);

    const singleQuotedArtifact = buildBlackboardArtifact({
      artifactId: "V2",
      wave: 2,
      dispatchId: "d-v2",
      executor: bp.executors[1]!,
      mode: "pure-inference",
      taskTitle: "Verify A1",
      rawText: singleQuotedText,
      verifyArtifactId: "A1",
      createdAt: "2026-12-14T00:00:01Z",
    });
    assert.equal(singleQuotedArtifact.verdict, "verified");
    assert.equal(Boolean(singleQuotedArtifact.verdictParseFallback), false);

    const thinkOverridesExplicit = classifyVerificationVerdict(
      "<think>Consider Verdict: verified</think>\n- **Verdict**: `issues-found`\nReal flaw found in boundary check.",
      true,
    );
    assert.equal(thinkOverridesExplicit.verdict, "issues-found");
    assert.equal(thinkOverridesExplicit.fallback, false);
    assert.equal(thinkOverridesExplicit.ambiguous, false);

    const thinkPositiveDoesNotLeak = classifyVerificationVerdict(
      "<think>all checks passed</think>\nReviewed the candidate output and compared notes.",
      true,
    );
    assert.equal(thinkPositiveDoesNotLeak.verdict, "issues-found");
    assert.equal(thinkPositiveDoesNotLeak.fallback, true);
    assert.equal(thinkPositiveDoesNotLeak.ambiguous, true);
  });
});
