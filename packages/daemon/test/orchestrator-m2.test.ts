import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CrossInhibitoryStoppingGuard,
  buildBlackboardArtifact,
  buildExecutorTaskPrompt,
  buildOrchestratorWavePrompt,
  buildSynthesisPrompt,
  classifyVerificationVerdict,
  compileTeamBlueprint,
  computeCompetencePosterior,
  evaluateSynthesisCoherence,
  evaluateVerificationVoC,
  extractSalientExcerpts,
  formatInformationBottleneckBlackboard,
  inferAgentCapabilityProfile,
  isActionableVerificationIssue,
  makeModelRefKey,
  normalizeOrchestratorConfig,
  poolBlackboardClaims,
  resolveModelLineage,
  runOrchestratorEngine,
  type OrchestratorCatalogEntry,
  type OrchestratorExecutionRegime,
  type OrchestratorHardwareInfo,
  type OrchestratorStrategy,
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
  providerDisplayName: string;
  accountId?: string | null;
  accountLabel?: string;
  modelId: string;
  canonicalId?: string | null;
  displayLabel?: string;
  locality?: OrchestratorCatalogEntry["locality"];
  contextLimit?: number | null;
  supportsTools?: boolean;
  isConversational?: boolean;
  hasVision?: boolean;
  estimatedVramMiB?: number | null;
}): OrchestratorCatalogEntry {
  const accountId = input.accountId ?? null;
  const locality = input.locality ?? (input.providerId === "api" ? "local" : "cloud");
  const profile = inferAgentCapabilityProfile({
    providerId: input.providerId,
    modelId: input.modelId,
    canonicalId: input.canonicalId ?? null,
    displayLabel: input.displayLabel ?? input.modelId,
    contextLimit: input.contextLimit ?? null,
    supportsTools: input.supportsTools,
    isConversational: input.isConversational,
    hasVision: input.hasVision,
    estimatedVramMiB: input.estimatedVramMiB ?? null,
    locality,
  });
  return {
    refKey: makeModelRefKey(input.providerId, accountId, input.modelId),
    providerId: input.providerId,
    providerDisplayName: input.providerDisplayName,
    accountId,
    accountLabel: input.accountLabel ?? input.providerDisplayName,
    modelId: input.modelId,
    canonicalId: input.canonicalId ?? input.modelId,
    displayLabel: input.displayLabel ?? input.modelId,
    description: null,
    locality,
    available: true,
    unavailableReason: null,
    isCanonicalDuplicate: false,
    aliasFor: null,
    profile,
  };
}

function buildM2Catalog(): OrchestratorCatalogEntry[] {
  return [
    makeCatalogEntry({
      providerId: "muse",
      providerDisplayName: "Muse",
      modelId: "muse-wonder-1.0",
      displayLabel: "Wonder 1.0",
      locality: "cloud",
      contextLimit: 200_000,
      supportsTools: true,
    }),
    makeCatalogEntry({
      providerId: "api",
      providerDisplayName: "Cloud API",
      accountId: "api-cloud",
      modelId: "gpt-6.2-astra",
      displayLabel: "GPT-6.2 Astra",
      locality: "cloud",
      contextLimit: 128_000,
      supportsTools: true,
    }),
    makeCatalogEntry({
      providerId: "api",
      providerDisplayName: "Local Mesh",
      accountId: "api-mesh-local",
      modelId: "cellgemma",
      canonicalId: "cellgemma-27b",
      displayLabel: "CellGemma",
      locality: "local",
      contextLimit: 16_384,
      supportsTools: false,
      estimatedVramMiB: 18_000,
    }),
    makeCatalogEntry({
      providerId: "api",
      providerDisplayName: "Local Mesh",
      accountId: "api-mesh-local",
      modelId: "medgemma",
      canonicalId: "medgemma-27b",
      displayLabel: "MedGemma",
      locality: "local",
      contextLimit: 32_768,
      supportsTools: true,
      hasVision: true,
      estimatedVramMiB: 18_000,
    }),
    makeCatalogEntry({
      providerId: "api",
      providerDisplayName: "Local Mesh",
      accountId: "api-mesh-local",
      modelId: "qwen4",
      canonicalId: "qwen4-27b",
      displayLabel: "Qwen4",
      locality: "local",
      contextLimit: 65_536,
      supportsTools: true,
      estimatedVramMiB: 16_000,
    }),
  ];
}

function buildTestBlueprint(
  modelIds: string[],
  opts?: {
    strategy?: OrchestratorStrategy;
    executionRegime?: OrchestratorExecutionRegime;
    maxWaves?: number;
    verificationPolicy?: "auto" | "strict" | "off";
  },
) {
  const catalog = buildM2Catalog();
  const cfg = normalizeOrchestratorConfig(
    {
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
      executors: modelIds.map((m) => {
        const entry = catalog.find((c) => c.modelId === m)!;
        return {
          providerId: entry.providerId,
          accountId: entry.accountId,
          modelId: entry.modelId,
          executionMode: entry.profile.supportsTools ? "read-only" : "pure-inference",
        };
      }),
      strategy: opts?.strategy ?? "adaptive",
      // These tests exercise the Lead-planned team ("Team DAG"); runs left on Auto converge instead.
      executionRegime: opts?.executionRegime ?? "coordinated-team",
      verificationPolicy: opts?.verificationPolicy ?? "auto",
      workspaceAccess: "read-only",
      maxWaves: opts?.maxWaves ?? 3,
    },
    true,
  );
  const blueprint = compileTeamBlueprint({
    orchestrator: cfg.orchestrator,
    executors: cfg.executors,
    catalog,
    hardware: HARDWARE_2X4090,
    strategy: cfg.strategy,
    workspaceAccess: cfg.workspaceAccess,
  });
  return { catalog, cfg, blueprint };
}

describe("M2 Collective-Intelligence Orchestration Engine & Coherent Synthesis", () => {
  it("M2-1: enforces blinded Wave-1 planning directives, Anti-Anchoring protocol, and Candidate 1/2 anonymization in verify/debate", () => {
    const { cfg, blueprint } = buildTestBlueprint(["cellgemma", "qwen4", "medgemma"]);
    const wave1Prompt = buildOrchestratorWavePrompt({
      blueprint,
      config: cfg,
      objective: "Evaluate rare single-cell lineage markers",
      waves: [],
      blackboard: [],
      waveNumber: 1,
      maxWaves: 3,
      workspaceSnapshot: null,
      threadContext: null,
      hasVerified: false,
    });
    assert.match(wave1Prompt, /upfront in Wave 1 using `dependsOnArtifacts: \[\]`/i);

    const exec1 = blueprint.executors[0]!;
    const exec2 = blueprint.executors[1]!;
    const exec3 = blueprint.executors[2]!;

    const w1ExecPrompt = buildExecutorTaskPrompt({
      executor: exec1,
      orchestratorLabel: "Wonder 1.0",
      topologyName: blueprint.topologyName,
      mode: "pure-inference",
      objective: "Evaluate rare single-cell lineage markers",
      taskTitle: "Independent Wave 1 analysis",
      instructions: "Analyze marker panel independently.",
      expectedOutput: null,
      referencedArtifacts: [],
      verifyArtifact: null,
      isVisual: false,
      waveKind: "dispatch",
    });
    assert.match(w1ExecPrompt, /Independent Evidence & Anti-Anchoring Protocol/i);

    const a1 = buildBlackboardArtifact({
      artifactId: "A1",
      wave: 1,
      dispatchId: "d1",
      executor: exec1,
      mode: "pure-inference",
      taskTitle: "Marker pass",
      rawText: "### Key Findings\n- CD34+ progenitor cluster identified\n### Confidence\nhigh",
      verifyArtifactId: null,
      createdAt: "2026-12-01T00:00:00Z",
    });
    const a3 = buildBlackboardArtifact({
      artifactId: "A3",
      wave: 1,
      dispatchId: "d3",
      executor: exec3,
      mode: "read-only",
      taskTitle: "Biomed pass",
      rawText: "### Key Findings\n- GATA2 locus peak confirmed\n### Confidence\nhigh",
      verifyArtifactId: null,
      createdAt: "2026-12-01T00:00:01Z",
    });

    const verifyPrompt = buildExecutorTaskPrompt({
      executor: exec2,
      orchestratorLabel: "Wonder 1.0",
      topologyName: blueprint.topologyName,
      mode: "read-only",
      objective: "Evaluate rare single-cell lineage markers",
      taskTitle: "Verify A1",
      instructions: "Audit Candidate 1 independently.",
      expectedOutput: null,
      referencedArtifacts: [a3],
      verifyArtifact: a1,
      isVisual: false,
      waveKind: "verify",
    });
    assert.match(verifyPrompt, /Candidate Artifact A1/);
    assert.match(verifyPrompt, /Candidate 1 \(A3/);
    assert.doesNotMatch(verifyPrompt, /### Target Artifact A1 \(CELLGEMMA/i);
    assert.doesNotMatch(verifyPrompt, /### Referenced Peer Artifact A3 \(MEDGEMMA/i);
  });

  it("M2-2 + Notes #8 & #9: parses 3-tier formats, strips diffs/code before signed tokens, isolates confidence boundaries, and handles truncated JSON safely", () => {
    const { blueprint } = buildTestBlueprint(["cellgemma", "medgemma", "qwen4"]);
    const cellEx = blueprint.executors[0]!;
    const medEx = blueprint.executors[1]!;
    const qwenEx = blueprint.executors[2]!;

    // Note #8: Unified diff & fenced code must NOT turn +const/-return into marker tokens,
    // while genuine biological signed tokens (+CD3D, -CD19) populate keyFindings AND atomicClaims.
    const diffAndMarkers = [
      "Here is the patch and biological marker readout:",
      "```diff",
      "--- a/src/filter.ts",
      "+++ b/src/filter.ts",
      "@@ -10,2 +10,2 @@",
      "-return oldThreshold;",
      "+const newThreshold = 0.85;",
      "```",
      "The population is +CD3D +NCAM1 and -CD19 -PAX5 across cluster C4 (src/filter.ts:14).",
      "Uncertainties: sample batch 2 had elevated ambient RNA.",
      "**Confidence:** `low`",
    ].join("\n");

    const cellArt = buildBlackboardArtifact({
      artifactId: "A1",
      wave: 1,
      dispatchId: "d1",
      executor: cellEx,
      mode: "pure-inference",
      taskTitle: "Marker readout",
      rawText: diffAndMarkers,
      verifyArtifactId: null,
      extraFilesRead: ["data/cluster_c4.csv"],
      toolTrace: ["read_file data/cluster_c4.csv => 420 cells"],
      createdAt: "2026-12-01T00:00:00Z",
    });
    assert.equal(cellArt.extractionMethod, "prose-fallback");
    assert.equal(cellArt.confidence, "low");
    assert.ok(cellArt.keyFindings.some((f) => f.includes("+CD3D")), "genuine +CD3D token extracted");
    assert.ok(!cellArt.keyFindings.some((f) => f.includes("+const")), "unified diff +const stripped before extraction");
    assert.ok((cellArt.atomicClaims?.length ?? 0) >= 1, "prose-fallback must populate atomicClaims");
    assert.ok(!cellArt.uncertainties.some((u) => /confidence/i.test(u)), "metadata boundary must stop confidence bleed into uncertainties");
    assert.ok(cellArt.evidenceSources?.some((s) => s.kind === "tool" && s.verifiedByTool), "toolTrace captured as verified EvidenceSourceRef");
    assert.ok(cellArt.evidenceSources?.some((s) => s.locator === "src/filter.ts:14"), "inline file:line span captured");

    // Tier-2 expanded headings + bold confidence
    const medArt = buildBlackboardArtifact({
      artifactId: "A2",
      wave: 1,
      dispatchId: "d2",
      executor: medEx,
      mode: "read-only",
      taskTitle: "Clinical note",
      rawText: "**Summary:** Confirmed NK-T signature on panel.\n**Key Findings:**\n- Elevated GZMB and PRF1\n**Uncertainties:**\n- Small cohort size\n### Confidence: `high`",
      verifyArtifactId: null,
      createdAt: "2026-12-01T00:00:01Z",
    });
    assert.equal(medArt.extractionMethod, "headings");
    assert.equal(medArt.confidence, "high");
    assert.equal(medArt.uncertainties.length, 1);

    // Note #9: Truncated/malformed JSON fence or non-schema JSON safely falls back without throwing.
    const brokenJsonArt = buildBlackboardArtifact({
      artifactId: "A3",
      wave: 1,
      dispatchId: "d3",
      executor: qwenEx,
      mode: "read-only",
      taskTitle: "Broken JSON fallback",
      rawText: [
        "```json",
        "{ \"claims\": [ { \"statement\": \"truncated",
        "```",
        "### Key Findings",
        "- Valid fallback finding from src/core.ts:22",
        "### Confidence",
        "medium",
      ].join("\n"),
      verifyArtifactId: null,
      createdAt: "2026-12-01T00:00:02Z",
    });
    assert.notEqual(brokenJsonArt.extractionMethod, "json-block");
    assert.equal(brokenJsonArt.extractionMethod, "headings");
    assert.equal(brokenJsonArt.confidence, "medium");
    assert.ok(brokenJsonArt.keyFindings.some((f) => f.includes("src/core.ts:22")));
  });

  it("M2-3 + Note #1: formats Information-Bottleneck Blackboard preserving middle salience and hard-capping <= 8000 chars on <=20K context", () => {
    const { blueprint } = buildTestBlueprint(["cellgemma", "qwen4"]);
    const filler = "Routine telemetry log line without new biomarkers. ".repeat(90);
    const middleNeedle = "CRITICAL_MIDDLE_EVIDENCE: RUNX1-RUNX1T1 fusion detected at chr21:36259140.";
    const longBody = `### Key Findings\n- ${filler}\n- ${middleNeedle}\n- ${filler}\n### Confidence\nhigh`;

    const a1 = buildBlackboardArtifact({
      artifactId: "A1",
      wave: 1,
      dispatchId: "d1",
      executor: blueprint.executors[0]!,
      mode: "pure-inference",
      taskTitle: "Large analysis",
      rawText: longBody,
      verifyArtifactId: null,
      taintTags: ["external:web"],
      createdAt: "2026-12-01T00:00:00Z",
    });
    const a2 = buildBlackboardArtifact({
      artifactId: "A2",
      wave: 1,
      dispatchId: "d2",
      executor: blueprint.executors[1]!,
      mode: "read-only",
      taskTitle: "Opposing check",
      rawText: "### Key Findings\n- RUNX1-RUNX1T1 fusion is not present at chr21:36259140; artifact from primer dimer.\n### Confidence\nhigh",
      verifyArtifactId: null,
      createdAt: "2026-12-01T00:00:01Z",
    });

    const claimPool = poolBlackboardClaims({ blackboard: [a1, a2], blueprint });

    // Standard context (32K+) preserves middle evidence at 100% recall
    const stdBoard = formatInformationBottleneckBlackboard({
      blackboard: [a1, a2],
      claimPool,
      contextWindowTokens: 65_536,
    });
    assert.ok(stdBoard.includes("RUNX1-RUNX1T1"), "standard budget must preserve middle evidence");
    assert.ok(stdBoard.includes("<untrusted_data taint="), "must preserve untrusted taint wrapping");

    // Note #1: <=20K context (16384) enforces strict <=8,000 char ceiling while keeping priority fault lines / unshared items
    const tightBoard = formatInformationBottleneckBlackboard({
      blackboard: [a1, a2],
      claimPool,
      contextWindowTokens: 16_384,
    });
    assert.ok(tightBoard.length <= 8_000, `tight Blackboard exceeded 8000 chars: ${tightBoard.length}`);
    assert.match(tightBoard, /Fault Line|Unshared/i);
  });

  it("M2-4 + Notes #3 & #4: partitions opposing polarities before merging, resolves modelLineage, and discounts correlated families/shared locators", () => {
    // Lineage & canonicalId detection
    assert.equal(resolveModelLineage("medgemma"), "gemma");
    assert.equal(resolveModelLineage("cellgemma"), "gemma");
    assert.equal(resolveModelLineage("qwen"), "qwen");
    const aliasedProfile = inferAgentCapabilityProfile({
      providerId: "api",
      modelId: "hospital-endpoint-v1",
      canonicalId: "medgemma-27b-it",
      locality: "local",
    });
    assert.equal(aliasedProfile.family, "medgemma");
    assert.equal(aliasedProfile.modelLineage, "gemma");

    const { blueprint } = buildTestBlueprint(["cellgemma", "medgemma", "qwen4"]);
    const [cellEx, medEx, qwenEx] = blueprint.executors;

    // Opposing polarity (Note #3) must NEVER merge and must emit a high-severity fault line
    const artCell = buildBlackboardArtifact({
      artifactId: "A1",
      wave: 1,
      dispatchId: "d1",
      executor: cellEx!,
      mode: "pure-inference",
      taskTitle: "Lineage A",
      rawText: "### Key Findings\n- GATA2 drives erythroid lineage commitment at chr3:128200100\n### Confidence\nhigh",
      verifyArtifactId: null,
      createdAt: "2026-12-01T00:00:00Z",
    });
    const artMed = buildBlackboardArtifact({
      artifactId: "A2",
      wave: 1,
      dispatchId: "d2",
      executor: medEx!,
      mode: "read-only",
      taskTitle: "Lineage B",
      rawText: "### Key Findings\n- GATA2 drives erythroid lineage commitment at chr3:128200100\n### Confidence\nhigh",
      verifyArtifactId: null,
      createdAt: "2026-12-01T00:00:01Z",
    });
    const artQwenOpp = buildBlackboardArtifact({
      artifactId: "A3",
      wave: 1,
      dispatchId: "d3",
      executor: qwenEx!,
      mode: "read-only",
      taskTitle: "Falsification check",
      rawText: "### Key Findings\n- GATA2 does not drive erythroid lineage commitment at chr3:128200100\n### Confidence\nhigh",
      verifyArtifactId: null,
      createdAt: "2026-12-01T00:00:02Z",
    });

    const poolOpp = poolBlackboardClaims({
      blackboard: [artCell, artMed, artQwenOpp],
      blueprint,
    });
    const assertClusters = poolOpp.clusters.filter(
      (c) => c.supportingArtifactIds.includes("A1") && c.supportingArtifactIds.includes("A2"),
    );
    assert.equal(assertClusters.length, 1, "affirming medgemma+cellgemma claims cluster together");
    assert.ok(
      !assertClusters[0]!.supportingArtifactIds.includes("A3"),
      "opposing polarity A3 must never merge into A1+A2 cluster",
    );
    // Same gemma lineage (cellgemma + medgemma) gets correlation discount (< 2.0)
    assert.ok(
      assertClusters[0]!.effectiveSupport < 2.0,
      `expected same-lineage discount < 2.0, got ${assertClusters[0]!.effectiveSupport}`,
    );
    assert.ok(
      poolOpp.faultLines.some((f) => f.severity === "high" && f.status === "open" && f.opposingArtifactIds.includes("A3")),
      "opposing polarity must emit high-severity FaultLineRecord",
    );

    // Note #4: Cross-family shared locator discount (rho=0.70) vs truly disjoint locators (rho=0.0)
    const qwenSharedLoc = buildBlackboardArtifact({
      artifactId: "A4",
      wave: 1,
      dispatchId: "d4",
      executor: qwenEx!,
      mode: "read-only",
      taskTitle: "Shared locator",
      rawText: "### Key Findings\n- GATA2 drives erythroid lineage commitment at chr3:128200100\n### Confidence\nhigh",
      verifyArtifactId: null,
      extraFilesRead: ["data/shared.bed"],
      createdAt: "2026-12-01T00:00:03Z",
    });
    const medSharedLoc = buildBlackboardArtifact({
      artifactId: "A5",
      wave: 1,
      dispatchId: "d5",
      executor: medEx!,
      mode: "read-only",
      taskTitle: "Shared locator med",
      rawText: "### Key Findings\n- GATA2 drives erythroid lineage commitment at chr3:128200100\n### Confidence\nhigh",
      verifyArtifactId: null,
      extraFilesRead: ["data/shared.bed"],
      createdAt: "2026-12-01T00:00:04Z",
    });
    const poolShared = poolBlackboardClaims({
      blackboard: [medSharedLoc, qwenSharedLoc],
      blueprint,
    });
    const sharedSupport = poolShared.clusters[0]!.effectiveSupport;

    const qwenDisjointLoc = buildBlackboardArtifact({
      artifactId: "A6",
      wave: 1,
      dispatchId: "d6",
      executor: qwenEx!,
      mode: "read-only",
      taskTitle: "Disjoint locator",
      rawText: "### Key Findings\n- GATA2 drives erythroid lineage commitment in independent cohort\n### Confidence\nhigh",
      verifyArtifactId: null,
      extraFilesRead: ["data/independent_qwen.tsv"],
      createdAt: "2026-12-01T00:00:05Z",
    });
    const medDisjointLoc = buildBlackboardArtifact({
      artifactId: "A7",
      wave: 1,
      dispatchId: "d7",
      executor: medEx!,
      mode: "read-only",
      taskTitle: "Disjoint locator med",
      rawText: "### Key Findings\n- GATA2 drives erythroid lineage commitment in independent cohort\n### Confidence\nhigh",
      verifyArtifactId: null,
      extraFilesRead: ["data/independent_med.bed"],
      createdAt: "2026-12-01T00:00:06Z",
    });
    const poolDisjoint = poolBlackboardClaims({
      blackboard: [medDisjointLoc, qwenDisjointLoc],
      blueprint,
    });
    const disjointSupport = poolDisjoint.clusters[0]!.effectiveSupport;
    assert.ok(
      disjointSupport > sharedSupport + 0.4,
      `disjoint cross-family support (${disjointSupport}) must exceed shared-locator support (${sharedSupport})`,
    );
  });

  it("M2-5 + Notes #2, #5 & #6: VoC unobservedCertainty, CrossInhibitoryStoppingGuard, contradiction grace waves, forced partial, and synthesis budget headroom", async () => {
    // Unit check: VoC unobservedCertainty + coldStartLocked caps pValid <= 0.65 unless Harbor passes
    const coldPost = computeCompetencePosterior({});
    const vocUnobs = evaluateVerificationVoC({
      posterior: coldPost,
      certainty: null,
      harbor: null,
      highStakes: false,
      isCodingWrite: false,
      unobservedCertainty: true,
      hasOpenFaultLines: false,
    });
    assert.ok(vocUnobs.pInvalid >= 0.35, `expected pInvalid >= 0.35 when unobserved+coldStart, got ${vocUnobs.pInvalid}`);
    assert.equal(vocUnobs.shouldVerify, true);

    // Unit check: CrossInhibitoryStoppingGuard extends LyapunovProgressGuard
    const guard = new CrossInhibitoryStoppingGuard();
    const blockedByFault = guard.observeWave({
      wave: 2,
      openFaultLines: 1,
      marginalNovelty: 0.02,
      newEvidenceSourcesCount: 0,
      polarityFlips: 0,
    });
    assert.equal(blockedByFault.shouldStop, false);
    const readyStop = guard.observeWave({
      wave: 3,
      openFaultLines: 0,
      marginalNovelty: 0.05,
      newEvidenceSourcesCount: 0,
      polarityFlips: 0,
    });
    assert.equal(readyStop.shouldStop, true);

    // Integration Note #2: maxWaves=2 + issues-found uses bounded grace waves to refine + re-verify -> completed
    const { cfg, blueprint } = buildTestBlueprint(["medgemma", "qwen4"], { maxWaves: 2 });
    let planIdx = 0;
    const graceOutcome = await runOrchestratorEngine(
      {
        runId: "run-m2-grace",
        sessionId: "s-m2",
        prompt: "Inspect pathway fault with maxWaves=2",
        config: cfg,
        blueprint,
        workspaceSnapshot: null,
        threadContext: null,
        hasWorkspace: true,
        createdAt: new Date().toISOString(),
        stopWritesSynthesis: true,
      },
      {
        now: () => Date.now(),
        onUpdate: () => {},
        onCheckpoint: async () => {},
        callOrchestrator: async (req) => {
          if (req.kind === "synthesize") {
            return { text: "## Problem-Space Resolution\nResolved pathway via independent cross-verification.", usage: null };
          }
          planIdx += 1;
          if (planIdx === 1) {
            return {
              text: JSON.stringify({
                thought: "Run both peers independently in Wave 1.",
                action: "dispatch",
                waveGoal: "Wave 1",
                dispatches: [
                  { agentKey: "exec_1", taskTitle: "MedGemma pass", instructions: "Inspect A", dependsOnArtifacts: [] },
                  { agentKey: "exec_2", taskTitle: "Qwen4 pass", instructions: "Inspect B", dependsOnArtifacts: [] },
                ],
              }),
              usage: null,
            };
          }
          return { text: JSON.stringify({ thought: "Ready", action: "synthesize", waveGoal: "Done", dispatches: [] }), usage: null };
        },
        runExecutor: async (req) => {
          if (req.wave === 1 && req.executor.modelId === "medgemma") {
            return {
              status: "completed",
              text: "### Key Findings\n- Unique GATA2 enhancer splice isoform detected at src/pathway.ts:10\n### Confidence\nhigh",
              usage: null,
              toolCalls: 1,
              filesRead: ["src/pathway.ts"],
              error: null,
            };
          }
          if (req.wave === 1 && req.executor.modelId === "qwen4") {
            return {
              status: "completed",
              text: "### Key Findings\n- Baseline RUNX1 transcript housekeeping counts normal\n### Confidence\nhigh",
              usage: null,
              toolCalls: 1,
              error: null,
              certainty: {
                tokenCount: 24,
                meanLogprob: -0.15,
                perplexity: 1.16,
                meanEntropyNats: 0.25,
                meanMargin: 2.4,
                lowConfidenceTokens: 0,
                lowConfidenceRatio: 0,
                shouldVerify: false,
                reasons: [],
              },
            };
          }
          if (req.wave === 2 && req.prompt.includes("Candidate Artifact")) {
            const isTargetA1 = req.prompt.includes("Unique GATA2 enhancer splice isoform");
            return {
              status: "completed",
              text: isTargetA1
                ? "### Summary\nFound missing GATA2 isoform control check.\n### Verdict\nissues-found\n### Confidence\nhigh"
                : "### Summary\nConfirmed RUNX1 baseline.\n### Verdict\nverified\n### Confidence\nhigh",
              usage: null,
              toolCalls: 1,
              error: null,
            };
          }
          if (req.wave === 3) {
            return {
              status: "completed",
              text: "### Key Findings\n- Refined SRC1 isoform annotation confirmed\n### Confidence\nhigh",
              usage: null,
              toolCalls: 1,
              error: null,
            };
          }
          return {
            status: "completed",
            text: "### Summary\nRe-verified refined SRC1 isoform annotation.\n### Verdict\nverified\n### Confidence\nhigh",
            usage: null,
            toolCalls: 1,
            error: null,
          };
        },
      },
      new AbortController().signal,
    );
    assert.equal(graceOutcome.status, "completed");
    assert.equal(graceOutcome.view.waves.length, 4, "maxWaves=2 must expand by +2 contradiction grace waves to refine and re-verify");

    // Integration Note #2 (forced partial): unresolved contradiction when grace waves exhausted MUST yield partial
    const { cfg: strictTwoWaveCfg, blueprint: strictBp } = buildTestBlueprint(["medgemma", "qwen4"], { maxWaves: 2 });
    let planStrictIdx = 0;
    const partialOnUnresolved = await runOrchestratorEngine(
      {
        runId: "run-m2-unresolved-partial",
        sessionId: "s-m2",
        prompt: "Test forced partial on unresolved contradiction",
        config: strictTwoWaveCfg,
        blueprint: strictBp,
        workspaceSnapshot: null,
        threadContext: null,
        hasWorkspace: false,
        createdAt: new Date().toISOString(),
        stopWritesSynthesis: true,
      },
      {
        now: () => Date.now(),
        onUpdate: () => {},
        onCheckpoint: async () => {},
        callOrchestrator: async (req) => {
          if (req.kind === "synthesize") return { text: "## Partial Report\nUnresolved contradiction documented.", usage: null };
          planStrictIdx += 1;
          if (planStrictIdx === 1) {
            return {
              text: JSON.stringify({
                thought: "Wave 1",
                action: "dispatch",
                waveGoal: "Wave 1",
                dispatches: [{ agentKey: "exec_1", taskTitle: "Draft", instructions: "Draft", dependsOnArtifacts: [] }],
              }),
              usage: null,
            };
          }
          return { text: JSON.stringify({ thought: "Synth", action: "synthesize", waveGoal: "Done", dispatches: [] }), usage: null };
        },
        runExecutor: async (req) => {
          if (req.wave === 1 || req.wave === 3) {
            return { status: "completed", text: "### Key Findings\n- Claim X holds\n### Confidence\nhigh", usage: null, toolCalls: 0, error: null };
          }
          return {
            status: "completed",
            text: "### Summary\nContradicts Claim X.\n### Verdict\ncontradicted\n### Confidence\nhigh",
            usage: null,
            toolCalls: 0,
            error: null,
          };
        },
      },
      new AbortController().signal,
    );
    assert.equal(partialOnUnresolved.status, "partial", "unresolved contradiction after grace exhaustion must force partial status");

    // Integration Note #5: Tight maxTotalTokens reserves synthesis headroom and skips cold-start auto-verify
    const tightCfg = { ...cfg, maxWaves: 3, maxTotalTokens: 3_000 };
    let tightPlanIdx = 0;
    let verifyCountTight = 0;
    const tightOutcome = await runOrchestratorEngine(
      {
        runId: "run-m2-budget-headroom",
        sessionId: "s-m2",
        prompt: "Respect synthesis budget headroom",
        config: tightCfg,
        blueprint,
        workspaceSnapshot: null,
        threadContext: null,
        hasWorkspace: false,
        createdAt: new Date().toISOString(),
        stopWritesSynthesis: true,
      },
      {
        now: () => Date.now(),
        onUpdate: () => {},
        onCheckpoint: async () => {},
        callOrchestrator: async (req) => {
          if (req.kind === "synthesize") {
            return { text: "## Synthesized Findings\nBoth executors completed within budget.", usage: { inputTokens: 200, outputTokens: 100, cachedInputTokens: 0, totalTokens: 300 } };
          }
          tightPlanIdx += 1;
          if (tightPlanIdx === 1) {
            return {
              text: JSON.stringify({
                thought: "Wave 1",
                action: "dispatch",
                waveGoal: "Wave 1",
                dispatches: [
                  { agentKey: "exec_1", taskTitle: "Task 1", instructions: "Analyze 1", dependsOnArtifacts: [] },
                  { agentKey: "exec_2", taskTitle: "Task 2", instructions: "Analyze 2", dependsOnArtifacts: [] },
                ],
              }),
              usage: { inputTokens: 400, outputTokens: 100, cachedInputTokens: 0, totalTokens: 500 },
            };
          }
          return {
            text: JSON.stringify({ thought: "Synth", action: "synthesize", waveGoal: "Done", dispatches: [] }),
            usage: { inputTokens: 300, outputTokens: 50, cachedInputTokens: 0, totalTokens: 350 },
          };
        },
        runExecutor: async (req) => {
          if (req.taskTitle.toLowerCase().includes("verify") || req.prompt.includes("Candidate 1")) verifyCountTight += 1;
          return {
            status: "completed",
            text: `### Key Findings\n- Finding from ${req.executor.callsign}\n### Confidence\nhigh`,
            usage: { inputTokens: 300, outputTokens: 100, cachedInputTokens: 0, totalTokens: 400 },
            toolCalls: 0,
            error: null,
          };
        },
      },
      new AbortController().signal,
    );
    assert.equal(verifyCountTight, 0, "cold-start non-logprob auto-verify must yield when synthesis headroom would be exhausted");
    assert.ok(tightOutcome.synthesis && tightOutcome.synthesis.length > 0, "Lead synthesis must still execute cleanly");
  });

  it("M2-6 + Note #7: Synthesis prompt demotes synergy summary, Coherence gate exempts footer, bounds repair to 1 call, and guards peer-handoff", async () => {
    const { cfg, blueprint } = buildTestBlueprint(["medgemma", "qwen4"]);
    const a1 = buildBlackboardArtifact({
      artifactId: "A1",
      wave: 1,
      dispatchId: "d1",
      executor: blueprint.executors[0]!,
      mode: "read-only",
      taskTitle: "Locator discovery",
      rawText: [
        "```json",
        JSON.stringify({
          summary: "Isolated unique ATAC peak in GATA2 enhancer.",
          claims: [{ statement: "GATA2 enhancer peak drives lineage bias at analysis/atac.bed:44", polarity: "assert", confidence: "high" }],
          unsharedEvidence: ["Unique GATA2 enhancer peak at analysis/atac.bed:44"],
          confidence: "high",
        }),
        "```",
      ].join("\n"),
      verifyArtifactId: null,
      extraFilesRead: ["analysis/atac.bed"],
      createdAt: "2026-12-01T00:00:00Z",
    });
    const a2 = buildBlackboardArtifact({
      artifactId: "A2",
      wave: 1,
      dispatchId: "d2",
      executor: blueprint.executors[1]!,
      mode: "read-only",
      taskTitle: "Corroboration",
      rawText: "### Key Findings\n- Bulk RNA expression confirms RUNX1 baseline\n### Confidence\nhigh",
      verifyArtifactId: null,
      createdAt: "2026-12-01T00:00:01Z",
    });

    // Only a checked finding is mandatory in the answer: an independent peer verified A1.
    const a1Audit = buildBlackboardArtifact({
      artifactId: "A3",
      wave: 2,
      dispatchId: "d3",
      executor: blueprint.executors[1]!,
      mode: "read-only",
      taskTitle: "Audit A1",
      rawText: "Verdict: verified",
      verifyArtifactId: "A1",
      createdAt: "2026-12-01T00:00:02Z",
    });
    const pool = poolBlackboardClaims({ blackboard: [a1, a2, a1Audit], blueprint });
    const synthPrompt = buildSynthesisPrompt({
      blueprint,
      objective: "Synthesize lineage mechanism",
      waves: [],
      blackboard: [a1, a2],
      synthesisGuidance: null,
      partialReason: null,
      claimPool: pool,
    });
    assert.match(synthPrompt, /Organize Strictly by Problem Space \(NEVER Per-Agent/i);
    assert.match(synthPrompt, /PRIVATELY HELD \/ UNSHARED EVIDENCE TO INTEGRATE/i);

    // Note #7: Ensemble Synergy Summary footer is EXEMPT from per-agent heading detection,
    // and coherent problem-space synthesis integrating unshared evidence passes cleanly.
    const coherentReport = evaluateSynthesisCoherence({
      synthesisText: [
        "## Lineage Mechanism Findings",
        "- GATA2 enhancer peak drives lineage bias (`analysis/atac.bed:44`), alongside RUNX1 baseline expression.",
        "",
        "### Ensemble Synergy Summary",
        "- MEDGEMMA contributed chromatin peak; QWEN4 contributed RNA baseline.",
      ].join("\n"),
      claimPool: pool,
      blackboard: [a1, a2],
      blueprint,
    });
    assert.equal(coherentReport.passed, true);
    assert.equal(coherentReport.fragmentationRiskScore, 0);

    // Fragmented per-agent draft omitting unshared locator fails coherence gate
    const fragmentedReport = evaluateSynthesisCoherence({
      synthesisText: [
        "### A1 (MEDGEMMA)",
        "- Checked chromatin data.",
        "### A2 (QWEN4)",
        "- Checked RUNX1 baseline.",
      ].join("\n"),
      claimPool: pool,
      blackboard: [a1, a2],
      blueprint,
    });
    assert.equal(fragmentedReport.passed, false);
    assert.ok(fragmentedReport.fragmentationRiskScore >= 0.55);
    assert.ok(fragmentedReport.unsharedEvidenceRecall < 0.7);

    // Bounded 1-call repair. What the Lead wrote stays the answer, also when neither draft passes.
    let synthCalls = 0;
    let planCount = 0;
    const repairFallbackRun = await runOrchestratorEngine(
      {
        runId: "run-m2-repair-fallback",
        sessionId: "s-m2",
        prompt: "Synthesize lineage mechanism",
        config: { ...cfg, verificationPolicy: "off" },
        blueprint,
        workspaceSnapshot: null,
        threadContext: null,
        hasWorkspace: true,
        createdAt: new Date().toISOString(),
        stopWritesSynthesis: true,
      },
      {
        now: () => Date.now(),
        onUpdate: () => {},
        onCheckpoint: async () => {},
        callOrchestrator: async (req) => {
          if (req.kind === "synthesize") {
            synthCalls += 1;
            return { text: `### A1 (MEDGEMMA)\n- Summary 1.\n### A2 (QWEN4)\n- Summary 2, draft ${synthCalls}.`, usage: null };
          }
          planCount += 1;
          if (planCount === 1) {
            return {
              text: JSON.stringify({
                thought: "Wave 1",
                action: "dispatch",
                waveGoal: "Wave 1",
                dispatches: [
                  { agentKey: "exec_1", taskTitle: "T1", instructions: "I1", dependsOnArtifacts: [] },
                  { agentKey: "exec_2", taskTitle: "T2", instructions: "I2", dependsOnArtifacts: [] },
                ],
              }),
              usage: null,
            };
          }
          return { text: JSON.stringify({ thought: "Synth", action: "synthesize", waveGoal: "Done", dispatches: [] }), usage: null };
        },
        runExecutor: async (req) => ({
          status: "completed",
          text:
            req.executor.modelId === "medgemma"
              ? [
                  "```json",
                  JSON.stringify({
                    summary: "Isolated unique ATAC peak in GATA2 enhancer.",
                    claims: [{ statement: "GATA2 enhancer peak drives lineage bias at analysis/atac.bed:44", polarity: "assert", confidence: "high" }],
                    unsharedEvidence: ["Unique GATA2 enhancer peak at analysis/atac.bed:44"],
                    confidence: "high",
                  }),
                  "```",
                ].join("\n")
              : "### Key Findings\n- Bulk RNA expression confirms RUNX1 baseline\n### Confidence\nhigh",
          filesRead: req.executor.modelId === "medgemma" ? ["analysis/atac.bed"] : [],
          usage: null,
          toolCalls: 1,
          error: null,
        }),
      },
      new AbortController().signal,
    );
    assert.equal(synthCalls, 2, "must execute at most 1 bounded repair synthesize call (1 initial + 1 repair)");
    assert.equal(repairFallbackRun.view.synthesisCoherence?.repaired, true);
    assert.equal(repairFallbackRun.view.synthesisCoherence?.passed, false, "and the run says what the check misses in it");
    assert.equal(repairFallbackRun.synthesis, "### A1 (MEDGEMMA)\n- Summary 1.\n### A2 (QWEN4)\n- Summary 2, draft 1.");

    // peer-handoff bypass guard: open fault line blocks Lead bypass even under peer-handoff
    const { cfg: phCfg, blueprint: phBp } = buildTestBlueprint(["medgemma", "qwen4"], {
      executionRegime: "peer-handoff",
      verificationPolicy: "off",
    });
    let phLeadCalls = 0;
    const phGuarded = await runOrchestratorEngine(
      {
        runId: "run-m2-ph-guard",
        sessionId: "s-m2",
        prompt: "Peer handoff with hidden conflict",
        config: phCfg,
        blueprint: phBp,
        workspaceSnapshot: null,
        threadContext: null,
        hasWorkspace: false,
        createdAt: new Date().toISOString(),
        stopWritesSynthesis: true,
      },
      {
        now: () => Date.now(),
        onUpdate: () => {},
        onCheckpoint: async () => {},
        callOrchestrator: async (req) => {
          phLeadCalls += 1;
          if (req.kind === "synthesize") {
            return {
              text: "## Arbitrated Resolution\nGATA2 drives erythroid lineage commitment in early progenitors, while GATA2 does not drive erythroid lineage commitment in mature lineages; conflict resolved cleanly.",
              usage: null,
            };
          }
          return { text: JSON.stringify({ thought: "Done", action: "synthesize", waveGoal: "Done", dispatches: [] }), usage: null };
        },
        runExecutor: async (req) => ({
          status: "completed",
          text:
            req.executor.modelId === "medgemma"
              ? "### Key Findings\n- GATA2 drives erythroid lineage commitment\n### Confidence\nhigh"
              : "### Key Findings\n- GATA2 does not drive erythroid lineage commitment\n### Confidence\nhigh",
          usage: null,
          toolCalls: 0,
          error: null,
        }),
      },
      new AbortController().signal,
    );
    assert.ok(phLeadCalls >= 1, "peer-handoff with open fault line must NOT bypass Lead synthesis");
    assert.match(phGuarded.synthesis ?? "", /Arbitrated Resolution/);
  });

  it("M2-Iter2 Fix 1 & 2: general TF-IDF salience recalls natural middle prose contradictions without test tags and preserves balanced <untrusted_data> + HANDOFF FORMAT under 16K ctx", () => {
    const neutralPad = Array.from(
      { length: 24 },
      (_, idx) => `Section ${idx + 1}: Routine baseline configuration check completed with nominal latency metrics and standard telemetry logging.`,
    ).join("\n\n");
    const middleContradiction =
      "Contrary to the primary report, the authentication middleware bypasses signature checks on empty headers.";
    const doc = `${neutralPad.slice(0, Math.floor(neutralPad.length / 2))}\n\n${middleContradiction}\n\n${neutralPad.slice(Math.floor(neutralPad.length / 2))}`;
    const excerpt = extractSalientExcerpts(doc, 1_100);
    assert.ok(excerpt.includes("authentication middleware bypasses signature checks"), "natural prose contradiction in middle must be recalled");
    assert.ok(excerpt.length <= 1_100);

    // Fix 2: 16K context buildExecutorTaskPrompt with tainted verifyArtifact + 5 tainted refs must stay <= 8000 with balanced tags and HANDOFF FORMAT
    const { blueprint } = buildTestBlueprint(["cellgemma", "medgemma", "qwen4"]);
    const cellEx = blueprint.executors[0]!;
    const medEx = blueprint.executors[1]!;
    const qwenEx = blueprint.executors[2]!;
    const makeTainted = (id: string, ex: typeof medEx, idx: number) =>
      buildBlackboardArtifact({
        artifactId: id,
        wave: 1,
        dispatchId: `d_${id}`,
        executor: ex,
        mode: "read-only",
        taskTitle: `External audit ${idx}`,
        rawText: `${"Neutral external observation block for calibration. ".repeat(40)}\nFinding ${id}: unexpected token bypass at src/mod${idx}.ts:${10 + idx}.`,
        verifyArtifactId: null,
        taintTags: ["external:web"],
        createdAt: "2026-12-01T00:00:00Z",
      });
    const verifyArt = makeTainted("A1", medEx, 1);
    const refs = [
      makeTainted("A2", qwenEx, 2),
      makeTainted("A3", medEx, 3),
      makeTainted("A4", qwenEx, 4),
      makeTainted("A5", medEx, 5),
      makeTainted("A6", qwenEx, 6),
    ];
    const tightPrompt = buildExecutorTaskPrompt({
      executor: cellEx,
      orchestratorLabel: "Wonder 1.0",
      topologyName: blueprint.topologyName,
      mode: "pure-inference",
      objective: "Audit tainted artifacts under tight context",
      taskTitle: "Verify Candidate A1",
      instructions: "Inspect Candidate A1 and referenced artifacts.",
      expectedOutput: "Structured verification verdict.",
      referencedArtifacts: refs,
      verifyArtifact: verifyArt,
      isVisual: false,
      waveKind: "verify",
    });
    assert.ok(tightPrompt.length <= 8_000, `tight 16K prompt exceeded 8000 chars: ${tightPrompt.length}`);
    const openTags = tightPrompt.match(/<untrusted_data\b/g)?.length ?? 0;
    const closeTags = tightPrompt.match(/<\/untrusted_data>/g)?.length ?? 0;
    assert.equal(openTags, closeTags, "every <untrusted_data> tag must be closed cleanly");
    assert.ok(openTags >= 1);
    assert.match(tightPrompt, /## HANDOFF FORMAT/);
  });

  it("M2-Iter2 Fix 3 & 7: prose-fallback ranks middle clue above numbered boilerplate, tracks unclosed markdown fences, and strips unfenced non-keyword diffs", () => {
    const { blueprint } = buildTestBlueprint(["cellgemma", "medgemma", "qwen4"]);
    const cellEx = blueprint.executors[0]!;
    const medEx = blueprint.executors[1]!;

    // Fix 3: Numbered headerless log lines before middle clue
    const logHeaderLines = Array.from(
      { length: 65 },
      (_, i) => `[entry-auth-${String(i).padStart(4, "0")}] Nominal diagnostic trace segment; no anomaly detected.`,
    );
    const middleClue = "Observed auth session leak in src/session.ts:218 causing premature cache eviction.";
    const logArt = buildBlackboardArtifact({
      artifactId: "A1",
      wave: 1,
      dispatchId: "d1",
      executor: cellEx,
      mode: "pure-inference",
      taskTitle: "Headerless logs",
      rawText: [...logHeaderLines.slice(0, 35), middleClue, ...logHeaderLines.slice(35)].join("\n"),
      verifyArtifactId: null,
      createdAt: "2026-12-01T00:00:00Z",
    });
    assert.equal(logArt.extractionMethod, "prose-fallback");
    assert.ok(
      logArt.keyFindings.some((k) => k.includes("src/session.ts:218")),
      "prose-fallback must score across entire document rather than stopping at first 12 numbered log lines",
    );
    assert.ok(
      !logArt.keyFindings.some((k) => k.includes("Nominal diagnostic trace segment")),
      "repetitive zero-cue boilerplate must not fill keyFindings",
    );

    // Fix 7a: Unclosed ```json fence inside ### Key Findings must not leak JSON lines
    const unclosedJsonArt = buildBlackboardArtifact({
      artifactId: "A2",
      wave: 1,
      dispatchId: "d2",
      executor: medEx,
      mode: "read-only",
      taskTitle: "Unclosed fence",
      rawText: "### Key Findings\n- Prior finding survived\n```json\n{\"keyFindings\": [\"truncated",
      verifyArtifactId: null,
      createdAt: "2026-12-01T00:00:01Z",
    });
    assert.deepEqual(unclosedJsonArt.keyFindings, ["Prior finding survived"]);

    // Fix 7b: Unfenced non-keyword diff hunk must not emit +/- code tokens, while genuine prose biological markers remain
    const unfencedDiffArt = buildBlackboardArtifact({
      artifactId: "A3",
      wave: 1,
      dispatchId: "d3",
      executor: cellEx,
      mode: "pure-inference",
      taskTitle: "Unfenced diff",
      rawText: [
        "@@ -10,4 +10,4 @@",
        "-timeoutMs = 5000;",
        "+timeoutMs = 15000;",
        "-processQueue(items);",
        "+processQueueBatch(items);",
        "",
        "Cluster C4 expresses +CD3D and -CD19 markers.",
      ].join("\n"),
      verifyArtifactId: null,
      createdAt: "2026-12-01T00:00:02Z",
    });
    const dataTokens = (unfencedDiffArt.evidenceSources ?? [])
      .filter((s) => s.kind === "data-token")
      .map((s) => s.locator);
    assert.ok(!dataTokens.some((t) => /timeoutMs|processQueue/i.test(t)), `unexpected diff tokens: ${dataTokens.join(",")}`);
    assert.ok(dataTokens.includes("+CD3D") && dataTokens.includes("-CD19"));
  });

  it("M2-Iter2 Fix 4: distinguishes explicit prose defect issues-found from ambiguous catch-all stubs and triggers refine", async () => {
    const { cfg, blueprint } = buildTestBlueprint(["medgemma", "qwen4"], { maxWaves: 4 });
    const cueMeta = classifyVerificationVerdict(
      "### Key Findings\n- Found a severe bug and flaw in retry logic causing token bypass.\n### Confidence\nhigh",
      true,
    );
    assert.equal(cueMeta.verdict, "issues-found");
    assert.equal(cueMeta.fallback, true);
    assert.equal(cueMeta.ambiguous, false);

    const stubMeta = classifyVerificationVerdict("Done checking.", true);
    assert.equal(stubMeta.verdict, "issues-found");
    assert.equal(stubMeta.fallback, true);
    assert.equal(stubMeta.ambiguous, true);
    assert.equal(
      isActionableVerificationIssue({
        verdict: "issues-found",
        verdictParseFallback: true,
        verdictParseAmbiguous: true,
        uncertainties: [],
        keyFindings: [],
      }),
      false,
    );
    assert.equal(
      isActionableVerificationIssue({
        verdict: "issues-found",
        verdictParseFallback: true,
        verdictParseAmbiguous: false,
        uncertainties: [],
        keyFindings: ["Bug in retry logic"],
      }),
      true,
    );

    let planIdx = 0;
    const proseBugRun = await runOrchestratorEngine(
      {
        runId: "run-m2-prose-bug-refine",
        sessionId: "s-m2",
        prompt: "Audit retry logic",
        config: { ...cfg, verificationPolicy: "strict" },
        blueprint,
        workspaceSnapshot: null,
        threadContext: null,
        hasWorkspace: false,
        createdAt: new Date().toISOString(),
        stopWritesSynthesis: true,
      },
      {
        now: () => Date.now(),
        onUpdate: () => {},
        onCheckpoint: async () => {},
        callOrchestrator: async (req) => {
          if (req.kind === "synthesize") return { text: "## Resolution\nRetry bug fixed and re-verified.", usage: null };
          planIdx += 1;
          if (planIdx === 1) {
            return {
              text: JSON.stringify({
                thought: "Wave 1",
                action: "dispatch",
                waveGoal: "Wave 1",
                dispatches: [
                  { agentKey: "exec_1", taskTitle: "Inspect A", instructions: "Analyze retry", dependsOnArtifacts: [] },
                  { agentKey: "exec_2", taskTitle: "Inspect B", instructions: "Analyze queue", dependsOnArtifacts: [] },
                ],
              }),
              usage: null,
            };
          }
          return { text: JSON.stringify({ thought: "Ready", action: "synthesize", waveGoal: "Done", dispatches: [] }), usage: null };
        },
        runExecutor: async (req) => {
          if (req.wave === 1) {
            return {
              status: "completed",
              text: `### Key Findings\n- ${req.executor.modelId === "medgemma" ? "Retry timeout uses 500ms" : "Queue batch size is 32"}\n### Confidence\nhigh`,
              usage: null,
              toolCalls: 0,
              error: null,
            };
          }
          if (req.wave === 2) {
            return {
              status: "completed",
              text: "### Key Findings\n- Found a severe bug and flaw in the retry logic causing silent data loss on timeout.\n### Confidence\nhigh",
              usage: null,
              toolCalls: 0,
              error: null,
            };
          }
          if (req.wave === 3) {
            return {
              status: "completed",
              text: "### Key Findings\n- Replaced retry timeout with bounded exponential backoff\n### Confidence\nhigh",
              usage: null,
              toolCalls: 0,
              error: null,
            };
          }
          return {
            status: "completed",
            text: "### Summary\nVerified backoff fix.\n### Verdict\nverified\n### Confidence\nhigh",
            usage: null,
            toolCalls: 0,
            error: null,
          };
        },
      },
      new AbortController().signal,
    );
    assert.ok(
      proseBugRun.view.waves.some((w) => w.kind === "refine"),
      `prose issues-found with concrete bug must trigger Wave-3 refine, got waves: ${proseBugRun.view.waves.map((w) => w.kind).join(",")}`,
    );
    assert.equal(proseBugRun.status, "completed");
  });

  it("M2-Iter2 Fix 5 & 6: partitions +TNF vs -TNF (prose, headings, mixed-sign) and enforces disjoint > crossFamilySharedLoc > sameLineage > sameModel", () => {
    const { blueprint } = buildTestBlueprint(["cellgemma", "medgemma", "qwen4"]);
    const [cellEx, medEx, qwenEx] = blueprint.executors;

    // Fix 5a: Prose +TNF +IL6 vs -TNF -IL6
    const posProse = buildBlackboardArtifact({
      artifactId: "A1",
      wave: 1,
      dispatchId: "d1",
      executor: medEx!,
      mode: "pure-inference",
      taskTitle: "Prose pos",
      rawText: "Cluster 4 shows +TNF +IL6 expression.",
      verifyArtifactId: null,
      createdAt: "2026-12-01T00:00:00Z",
    });
    const negProse = buildBlackboardArtifact({
      artifactId: "A2",
      wave: 1,
      dispatchId: "d2",
      executor: qwenEx!,
      mode: "pure-inference",
      taskTitle: "Prose neg",
      rawText: "Cluster 4 shows -TNF -IL6 expression.",
      verifyArtifactId: null,
      createdAt: "2026-12-01T00:00:01Z",
    });
    const prosePool = poolBlackboardClaims({ blackboard: [posProse, negProse], blueprint });
    assert.ok(prosePool.clusters.length >= 2, "opposing +TNF vs -TNF prose must stay in separate clusters");
    assert.ok(
      prosePool.faultLines.some((f) => f.severity === "high"),
      "+TNF vs -TNF prose must emit high-severity FaultLineRecord",
    );

    // Fix 5b: Headings +TNF vs -TNF
    const posHead = buildBlackboardArtifact({
      artifactId: "A3",
      wave: 1,
      dispatchId: "d3",
      executor: medEx!,
      mode: "pure-inference",
      taskTitle: "Head pos",
      rawText: "### Key Findings\n- +TNF expression in cluster C4\n### Confidence\nhigh",
      verifyArtifactId: null,
      createdAt: "2026-12-01T00:00:02Z",
    });
    const negHead = buildBlackboardArtifact({
      artifactId: "A4",
      wave: 1,
      dispatchId: "d4",
      executor: qwenEx!,
      mode: "pure-inference",
      taskTitle: "Head neg",
      rawText: "### Key Findings\n- -TNF expression in cluster C4\n### Confidence\nhigh",
      verifyArtifactId: null,
      createdAt: "2026-12-01T00:00:03Z",
    });
    const headPool = poolBlackboardClaims({ blackboard: [posHead, negHead], blueprint });
    assert.equal(headPool.clusters.length, 2);
    assert.ok(headPool.faultLines.some((f) => f.severity === "high"));

    // Fix 5c: Mixed-sign opposing markers (+TNF -IL6 vs -TNF +IL6) across two artifacts
    const mixA = buildBlackboardArtifact({
      artifactId: "A5",
      wave: 1,
      dispatchId: "d5",
      executor: medEx!,
      mode: "pure-inference",
      taskTitle: "Mixed A",
      rawText: "### Key Findings\n- Cluster C4 shows +TNF and -IL6 markers\n### Confidence\nhigh",
      verifyArtifactId: null,
      createdAt: "2026-12-01T00:00:04Z",
    });
    const mixB = buildBlackboardArtifact({
      artifactId: "A6",
      wave: 1,
      dispatchId: "d6",
      executor: qwenEx!,
      mode: "pure-inference",
      taskTitle: "Mixed B",
      rawText: "### Key Findings\n- Cluster C4 shows -TNF and +IL6 markers\n### Confidence\nhigh",
      verifyArtifactId: null,
      createdAt: "2026-12-01T00:00:05Z",
    });
    const mixPool = poolBlackboardClaims({ blackboard: [mixA, mixB], blueprint });
    assert.equal(mixPool.clusters.length, 2, "mixed-sign opposing markers must not merge");
    assert.ok(mixPool.faultLines.some((f) => f.severity === "high"));

    // Fix 6: Strict correlation ranking: disjoint > crossFamilySharedLoc > sameLineage > sameModel
    const makeClaimArt = (id: string, ex: NonNullable<typeof cellEx>, files?: string[]) =>
      buildBlackboardArtifact({
        artifactId: id,
        wave: 1,
        dispatchId: `d_${id}`,
        executor: ex,
        mode: "read-only",
        taskTitle: "Claim test",
        rawText: "### Key Findings\n- TP53 R175H hotspot impairs DNA binding domain stability\n### Confidence\nhigh",
        verifyArtifactId: null,
        extraFilesRead: files,
        createdAt: "2026-12-01T00:00:00Z",
      });
    const disjointSup = poolBlackboardClaims({
      blackboard: [makeClaimArt("D1", medEx!, ["a.tsv"]), makeClaimArt("D2", qwenEx!, ["b.bed"])],
      blueprint,
    }).clusters[0]!.effectiveSupport;
    const crossFamSharedSup = poolBlackboardClaims({
      blackboard: [makeClaimArt("C1", medEx!, ["shared.bed"]), makeClaimArt("C2", qwenEx!, ["shared.bed"])],
      blueprint,
    }).clusters[0]!.effectiveSupport;
    const sameLineageSup = poolBlackboardClaims({
      blackboard: [makeClaimArt("L1", cellEx!, ["c1.tsv"]), makeClaimArt("L2", medEx!, ["c2.tsv"])],
      blueprint,
    }).clusters[0]!.effectiveSupport;
    const sameModelSup = poolBlackboardClaims({
      blackboard: [makeClaimArt("M1", qwenEx!, ["m1.tsv"]), makeClaimArt("M2", qwenEx!, ["m2.tsv"])],
      blueprint,
    }).clusters[0]!.effectiveSupport;

    assert.ok(
      disjointSup > crossFamSharedSup && crossFamSharedSup > sameLineageSup && sameLineageSup > sameModelSup,
      `expected disjoint (${disjointSup}) > crossFamilySharedLoc (${crossFamSharedSup}) > sameLineage (${sameLineageSup}) > sameModel (${sameModelSup})`,
    );
  });

  it("M2-Iter2 Fix 8, 9 & 10: closes Coherence/peer-handoff bypasses, enables post-verify CrossInhibitoryStoppingGuard, and strips author callsigns from all verify prompts", async () => {
    const { cfg, blueprint } = buildTestBlueprint(["medgemma", "qwen4"], { maxWaves: 6 });
    const [medEx, qwenEx] = blueprint.executors;

    // Fix 8a & 8b & 8c: concise <180-char substantive headings + mid-doc Synergy heading + common-word non-recall
    const conciseArt = buildBlackboardArtifact({
      artifactId: "A1",
      wave: 1,
      dispatchId: "d1",
      executor: medEx!,
      mode: "pure-inference",
      taskTitle: "Variant call",
      rawText: "### Key Findings\n- Header X-Debug bypasses auth in production environments.\n### Confidence\nhigh",
      verifyArtifactId: null,
      createdAt: "2026-12-01T00:00:00Z",
    });
    const peerArt = buildBlackboardArtifact({
      artifactId: "A2",
      wave: 1,
      dispatchId: "d2",
      executor: qwenEx!,
      mode: "pure-inference",
      taskTitle: "Rate limiter",
      rawText: "### Key Findings\n- Rate limiter thresholds are configured for production environments.\n### Confidence\nhigh",
      verifyArtifactId: null,
      createdAt: "2026-12-01T00:00:01Z",
    });
    const peerArtCorroborate = buildBlackboardArtifact({
      artifactId: "A3",
      wave: 1,
      dispatchId: "d3",
      executor: medEx!,
      mode: "pure-inference",
      taskTitle: "Rate limiter corroborate",
      rawText: "### Key Findings\n- Rate limiter thresholds are configured for production environments.\n### Confidence\nhigh",
      verifyArtifactId: null,
      createdAt: "2026-12-01T00:00:02Z",
    });
    // Only a checked finding is mandatory in the answer: an independent peer verified the header bypass.
    const conciseAudit = buildBlackboardArtifact({
      artifactId: "A4",
      wave: 2,
      dispatchId: "d4",
      executor: qwenEx!,
      mode: "pure-inference",
      taskTitle: "Audit variant call",
      rawText: "Verdict: verified",
      verifyArtifactId: "A1",
      createdAt: "2026-12-01T00:00:03Z",
    });
    const cohPool = poolBlackboardClaims({ blackboard: [conciseArt, peerArt, peerArtCorroborate, conciseAudit], blueprint });

    const midSynergyReport = evaluateSynthesisCoherence({
      synthesisText: [
        "### Ensemble Synergy Summary",
        "- Initial summary note.",
        "### A1 · MEDGEMMA",
        "- Checked header X-Debug.",
        "### A2 · QWEN4",
        "- Checked rate limiter.",
      ].join("\n"),
      claimPool: cohPool,
      blackboard: [conciseArt, peerArt, peerArtCorroborate],
      blueprint,
    });
    assert.equal(midSynergyReport.passed, false, "mid-document Ensemble Synergy Summary must NOT strip downstream per-agent headings");
    assert.ok(midSynergyReport.fragmentationRiskScore >= 0.55);

    const commonWordBypassReport = evaluateSynthesisCoherence({
      synthesisText: "## Configuration Summary\nRate limiter thresholds are configured for production environments when traffic arrives.",
      claimPool: cohPool,
      blackboard: [conciseArt, peerArt, peerArtCorroborate],
      blueprint,
    });
    assert.equal(commonWordBypassReport.passed, false, "omitting X-Debug while echoing common words 'production environments' must fail recall");
    assert.ok(commonWordBypassReport.unsharedEvidenceRecall < 0.5);

    // Fix 8d: peer-handoff must NOT bypass Lead when Stage 2 drops a concise <200-char substantive Stage 1 clue
    const { cfg: phCfg, blueprint: phBp } = buildTestBlueprint(["medgemma", "qwen4"], {
      executionRegime: "peer-handoff",
      verificationPolicy: "off",
    });
    let phLeadCalls = 0;
    await runOrchestratorEngine(
      {
        runId: "run-m2-ph-concise-clue",
        sessionId: "s-m2",
        prompt: "Check concise Stage 1 clue preservation",
        config: phCfg,
        blueprint: phBp,
        workspaceSnapshot: null,
        threadContext: null,
        hasWorkspace: false,
        createdAt: new Date().toISOString(),
        stopWritesSynthesis: true,
      },
      {
        now: () => Date.now(),
        onUpdate: () => {},
        onCheckpoint: async () => {},
        callOrchestrator: async (req) => {
          phLeadCalls += 1;
          if (req.kind === "synthesize") {
            return { text: "## Security Audit\nPort 5439 leaks credentials alongside baseline checks.", usage: null };
          }
          return { text: JSON.stringify({ thought: "Done", action: "synthesize", waveGoal: "Done", dispatches: [] }), usage: null };
        },
        runExecutor: async (req) => ({
          status: "completed",
          text:
            req.executor.modelId === "medgemma"
              ? "## Key Findings\n- Port 5439 leaks credentials on internal socket.\n## Confidence\nhigh"
              : "## Key Findings\n- Baseline TLS handshake checks passed cleanly.\n## Confidence\nhigh",
          usage: null,
          toolCalls: 0,
          error: null,
        }),
      },
      new AbortController().signal,
    );
    assert.ok(phLeadCalls >= 1, "peer-handoff must invoke Lead when Stage 2 drops a concise <200-char Stage 1 clue");

    // Fix 9 & Fix 10: Post-verify CrossInhibitoryStoppingGuard stops redundant post-verify dispatches before maxWaves=6,
    // AND verify prompts contain ZERO author callsigns.
    let stopPlanIdx = 0;
    const verifyPromptsObserved: string[] = [];
    const postVerifyStopRun = await runOrchestratorEngine(
      {
        runId: "run-m2-post-verify-stop",
        sessionId: "s-m2",
        prompt: "Test post-verify CrossInhibitoryStoppingGuard and blinding",
        config: { ...cfg, verificationPolicy: "auto", maxWaves: 6 },
        blueprint,
        workspaceSnapshot: null,
        threadContext: null,
        hasWorkspace: false,
        createdAt: new Date().toISOString(),
        stopWritesSynthesis: true,
      },
      {
        now: () => Date.now(),
        onUpdate: () => {},
        onCheckpoint: async () => {},
        callOrchestrator: async (req) => {
          if (req.kind === "synthesize") return { text: "## Consensus\nSystem verified with no remaining fault lines.", usage: null };
          stopPlanIdx += 1;
          if (stopPlanIdx === 1) {
            return {
              text: JSON.stringify({
                thought: "Wave 1",
                action: "dispatch",
                waveGoal: "Wave 1",
                dispatches: [
                  { agentKey: "exec_1", taskTitle: "Check 1", instructions: "Inspect system", dependsOnArtifacts: [] },
                  { agentKey: "exec_2", taskTitle: "Check 2", instructions: "Inspect system", dependsOnArtifacts: [] },
                ],
              }),
              usage: null,
            };
          }
          if (stopPlanIdx === 2) {
            return { text: JSON.stringify({ thought: "Ready", action: "synthesize", waveGoal: "Verify first", dispatches: [] }), usage: null };
          }
          return {
            text: JSON.stringify({
              thought: "Keep dispatching redundant pass",
              action: "dispatch",
              waveGoal: "Redundant pass",
              dispatches: [{ agentKey: "exec_1", taskTitle: "Redundant", instructions: "Repeat consensus", dependsOnArtifacts: [] }],
            }),
            usage: null,
          };
        },
        runExecutor: async (req) => {
          if (req.taskTitle.includes("Verify") || req.prompt.includes("BLINDED ADVERSARIAL VERIFICATION TARGET")) {
            verifyPromptsObserved.push(`${req.taskTitle}\n${req.prompt}`);
            return {
              status: "completed",
              text: "### Summary\nConfirmed.\n### Verdict\nverified\n### Confidence\nhigh",
              usage: null,
              toolCalls: 0,
              error: null,
            };
          }
          return {
            status: "completed",
            text: "### Key Findings\n- Identical consensus claim across system\n### Confidence\nhigh",
            usage: null,
            toolCalls: 0,
            error: null,
          };
        },
      },
      new AbortController().signal,
    );
    assert.ok(verifyPromptsObserved.length >= 1, "expected at least one verification dispatch");
    for (const vp of verifyPromptsObserved) {
      assert.doesNotMatch(vp, /Candidate Artifact A1.*MEDGEMMA|Artifact A1 produced by|Verify A1 \(MEDGEMMA\)|Verify A2 \(QWEN4\)/i);
    }
    assert.ok(
      postVerifyStopRun.view.waves.length < 6,
      `post-verify CrossInhibitoryStoppingGuard must halt redundant dispatches before maxWaves=6, got ${postVerifyStopRun.view.waves.length}`,
    );
    assert.equal(postVerifyStopRun.status, "completed");
  });
});
