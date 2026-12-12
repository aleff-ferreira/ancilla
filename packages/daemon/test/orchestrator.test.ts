import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  AncillaStore,
  LOCAL_MULTIMODAL_EXECUTOR_TIMEOUT_FLOOR_MS,
  ORCHESTRATOR_WAVE_JSON_SCHEMA,
  buildBlackboardArtifact,
  buildOrchestratorWaveJsonSchema,
  buildOrchestratorWavePrompt,
  buildSmartPresets,
  compileTeamBlueprint,
  computeActionFingerprint,
  computeArtifactWeights,
  computeConvergenceMetrics,
  extractVerdict,
  inferAgentCapabilityProfile,
  isIndependentVerification,
  isRetryableTransientError,
  makeModelRefKey,
  normalizeOrchestratorConfig,
  parseWaveDecision,
  runOrchestratorEngine,
  selectExecutionRegime,
  stripThinkBlocks,
  type ExecutorRunRequest,
  type OrchestratorCatalogEntry,
  type OrchestratorControlRequest,
  type OrchestratorHardwareInfo,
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
  providerDisplayName: string;
  accountId?: string | null;
  accountLabel?: string;
  modelId: string;
  canonicalId?: string | null;
  displayLabel?: string;
  description?: string | null;
  locality?: OrchestratorCatalogEntry["locality"];
  contextLimit?: number | null;
  supportsTools?: boolean;
  isConversational?: boolean;
  hasVision?: boolean;
  capabilities?: string[];
  estimatedVramMiB?: number | null;
  residentGpus?: number[];
  isMoe?: boolean;
}): OrchestratorCatalogEntry {
  const accountId = input.accountId ?? null;
  const locality = input.locality ?? (input.providerId === "api" ? "local" : "cloud");
  const profile = inferAgentCapabilityProfile({
    providerId: input.providerId,
    modelId: input.modelId,
    displayLabel: input.displayLabel ?? input.modelId,
    description: input.description ?? null,
    contextLimit: input.contextLimit ?? null,
    supportsTools: input.supportsTools,
    isConversational: input.isConversational,
    hasVision: input.hasVision,
    capabilities: input.capabilities,
    estimatedVramMiB: input.estimatedVramMiB ?? null,
    residentGpus: input.residentGpus ?? [],
    isMoe: input.isMoe,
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
    description: input.description ?? null,
    locality,
    available: true,
    unavailableReason: null,
    isCanonicalDuplicate: false,
    aliasFor: null,
    profile,
  };
}

function buildWorkstationCatalog(): OrchestratorCatalogEntry[] {
  return [
    makeCatalogEntry({
      providerId: "muse",
      providerDisplayName: "Muse",
      modelId: "muse-wonder-1.0",
      displayLabel: "Wonder 1.0",
      contextLimit: 1_000_000,
      supportsTools: true,
      hasVision: true,
      locality: "cloud",
    }),
    makeCatalogEntry({
      providerId: "codex",
      providerDisplayName: "Codex",
      modelId: "gpt-6.2-astra",
      displayLabel: "GPT-6.2 Astra",
      contextLimit: 400_000,
      supportsTools: true,
      hasVision: true,
      locality: "cloud",
    }),
    makeCatalogEntry({
      providerId: "api",
      providerDisplayName: "Local GPU",
      accountId: "api-mesh-local",
      accountLabel: "Workstation 2× RTX 4090",
      modelId: "qwen4",
      displayLabel: "Qwen 4",
      contextLimit: 262_144,
      supportsTools: true,
      isConversational: true,
      estimatedVramMiB: 19_500,
      residentGpus: [0],
      isMoe: true,
      locality: "local",
    }),
    makeCatalogEntry({
      providerId: "api",
      providerDisplayName: "Local GPU",
      accountId: "api-mesh-local",
      accountLabel: "Workstation 2× RTX 4090",
      modelId: "medgemma",
      displayLabel: "MedGemma",
      contextLimit: 131_072,
      supportsTools: true,
      isConversational: true,
      hasVision: true,
      estimatedVramMiB: 17_500,
      residentGpus: [1],
      locality: "local",
    }),
    makeCatalogEntry({
      providerId: "api",
      providerDisplayName: "Local GPU",
      accountId: "api-mesh-local",
      accountLabel: "Workstation 2× RTX 4090",
      modelId: "cellgemma",
      displayLabel: "CellGemma",
      contextLimit: 16_384,
      supportsTools: false,
      isConversational: false,
      estimatedVramMiB: 20_500,
      locality: "local",
    }),
    makeCatalogEntry({
      providerId: "api",
      providerDisplayName: "Local GPU",
      accountId: "api-mesh-local",
      accountLabel: "Workstation 2× RTX 4090",
      modelId: "flux-1-dev",
      displayLabel: "FLUX.1-dev",
      capabilities: ["image-generation"],
      estimatedVramMiB: 22_000,
      locality: "local",
    }),
  ];
}

describe("orchestrator capability profiling & team synergy compiler", () => {
  it("profiles frontier, specialist non-tool, biomedical, and visual models accurately", () => {
    const catalog = buildWorkstationCatalog();
    const byId = new Map(catalog.map((c) => [c.modelId, c.profile]));

    const wonder = byId.get("muse-wonder-1.0")!;
    assert.equal(wonder.family, "muse");
    assert.equal(wonder.tier, "frontier");
    assert.equal(wonder.canOrchestrate, true);
    assert.equal(wonder.supportsTools, true);

    const astra = byId.get("gpt-6.2-astra")!;
    assert.equal(astra.family, "gpt");
    assert.equal(astra.tier, "frontier");
    assert.equal(astra.canOrchestrate, true);

    const cell = byId.get("cellgemma")!;
    assert.equal(cell.family, "cellgemma");
    assert.equal(cell.supportsTools, false);
    assert.equal(cell.isConversational, false);
    assert.equal(cell.defaultExecutionMode, "pure-inference");
    assert.ok(cell.domains.some((d) => /bio|genom|cell/i.test(d)));
    assert.ok(cell.constraints.length > 0);

    const flux = byId.get("flux-1-dev")!;
    assert.equal(flux.tier, "visual");
    assert.equal(flux.canOrchestrate, false);
    assert.equal(flux.defaultExecutionMode, "visual");
    assert.ok(flux.visualCapabilities.includes("image-generation"));
  });

  it("compiles emergent synergies, hard-clamps non-tool modes, and populates compiledSystemBriefing", () => {
    const catalog = buildWorkstationCatalog();
    const blueprint = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
      executors: [
        { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "workspace-write" },
        { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "read-only" },
        // User attempts to give cellgemma workspace-write, compiler MUST clamp to pure-inference
        { providerId: "api", accountId: "api-mesh-local", modelId: "cellgemma", executionMode: "workspace-write" },
      ],
      catalog,
      hardware: HARDWARE_2X4090,
      strategy: "adaptive",
      workspaceAccess: "workspace-write",
    });

    assert.equal(blueprint.executors.length, 3);
    assert.ok(blueprint.distinctFamilyCount >= 3);

    const cellExec = blueprint.executors.find((e) => e.modelId === "cellgemma")!;
    assert.equal(cellExec.executionMode, "pure-inference", "non-tool model must be clamped to pure-inference");

    const kinds = new Set(blueprint.synergies.map((s) => s.kind));
    assert.ok(kinds.has("cross-family-verification"), "detects cross-family verification");
    assert.ok(kinds.has("tool-bridged-specialist"), "detects tool-bridged specialist amplification");
    assert.ok(kinds.has("hybrid-cloud-local"), "detects hybrid cloud + local parallelism");
    assert.ok(kinds.has("context-funnel"), "detects 1M -> 16K context funnel");

    // Compiled system briefing must explicitly encode every executor's key, callsign, model, and synergy
    for (const ex of blueprint.executors) {
      assert.ok(blueprint.compiledSystemBriefing.includes(ex.agentKey), `briefing mentions ${ex.agentKey}`);
      assert.ok(blueprint.compiledSystemBriefing.includes(ex.callsign), `briefing mentions ${ex.callsign}`);
      assert.ok(blueprint.compiledSystemBriefing.includes(ex.modelId), `briefing mentions ${ex.modelId}`);
    }
    assert.ok(blueprint.compiledSystemBriefing.includes("Cross-Family Adversarial Verification"));
    assert.ok(blueprint.compiledSystemBriefing.includes("Tool-Bridged"));
  });

  it("differentiates duplicate executor selections into adversarial dual roles with unique keys & callsigns", () => {
    const catalog = buildWorkstationCatalog();
    const blueprint = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
      executors: [
        { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra" },
        { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra" },
      ],
      catalog,
      hardware: HARDWARE_2X4090,
    });

    assert.equal(blueprint.executors.length, 2);
    assert.notEqual(blueprint.executors[0]!.agentKey, blueprint.executors[1]!.agentKey);
    assert.notEqual(blueprint.executors[0]!.callsign, blueprint.executors[1]!.callsign);
    assert.notEqual(blueprint.executors[0]!.role, blueprint.executors[1]!.role);
    assert.ok(blueprint.synergies.some((s) => s.kind === "adversarial-dual-role"));
  });

  it("detects local GPU co-hosting vs sequential VRAM batching accurately", () => {
    const catalog = buildWorkstationCatalog();
    // 2 local models (19.5 GiB + 17.5 GiB = 37 GiB) fit inside 2×4090 (49.1 GiB - headroom)
    const cohost = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
      executors: [
        { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" },
        { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma" },
      ],
      catalog,
      hardware: HARDWARE_2X4090,
    });
    assert.equal(cohost.gpuSchedule.localBatchingActive, false);

    // 3 heavy local models (19.5 + 17.5 + 20.5 = 57.5 GiB > 49.1 GiB) require VRAM batching
    const batched = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
      executors: [
        { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" },
        { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma" },
        { providerId: "api", accountId: "api-mesh-local", modelId: "cellgemma" },
      ],
      catalog,
      hardware: HARDWARE_2X4090,
    });
    assert.equal(batched.gpuSchedule.localBatchingActive, true);
  });

  it("generates smart 1-click presets strictly from available catalog entries", () => {
    const catalog = buildWorkstationCatalog();
    const presets = buildSmartPresets(catalog);
    assert.ok(presets.length >= 2, "should build multiple presets for rich workstation catalog");
    const validKeys = new Set(catalog.map((c) => c.refKey));
    for (const preset of presets) {
      assert.ok(
        validKeys.has(makeModelRefKey(preset.orchestrator.providerId, preset.orchestrator.accountId, preset.orchestrator.modelId)),
        `preset ${preset.id} orchestrator exists in catalog`,
      );
      assert.ok(preset.executors.length >= 1);
      for (const ex of preset.executors) {
        assert.ok(
          validKeys.has(makeModelRefKey(ex.providerId, ex.accountId, ex.modelId)),
          `preset ${preset.id} executor ${ex.modelId} exists in catalog`,
        );
      }
    }
  });
});

describe("orchestrator wave parser & blackboard artifact extraction", () => {
  it("parses fenced JSON, strips think blocks, fuzzy-resolves callsigns, and clamps illegal modes", () => {
    const catalog = buildWorkstationCatalog();
    const blueprint = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
      executors: [
        { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" },
        { providerId: "api", accountId: "api-mesh-local", modelId: "cellgemma" },
      ],
      catalog,
      hardware: HARDWARE_2X4090,
      workspaceAccess: "read-only",
    });

    const cellCallsign = blueprint.executors[1]!.callsign;
    const raw = [
      "<think>Plan wave 1 carefully.</think>",
      "Here is the wave decision:",
      "```json",
      JSON.stringify({
        thought: "Scout extracts markers, specialist analyzes.",
        action: "dispatch",
        waveGoal: "Extract and classify",
        dispatches: [
          {
            agentKey: "qwen4",
            taskTitle: "Inspect dataset",
            instructions: "Read markers.csv",
            mode: "workspace-write",
            dependsOnArtifacts: ["art-missing"],
          },
          {
            agentKey: cellCallsign,
            taskTitle: "Classify cell clusters",
            instructions: "Classify CD3D+ T cells",
            mode: "workspace-write",
          },
        ],
      }),
      "```",
    ].join("\n");

    const parsed = parseWaveDecision(raw, {
      executors: blueprint.executors,
      knownArtifactIds: new Set(["art-1"]),
      workspaceAccess: "read-only",
    });
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.equal(parsed.value.dispatches.length, 2);
    // workspaceAccess is read-only -> qwen4 clamped from workspace-write to read-only
    assert.equal(parsed.value.dispatches[0]!.agentKey, blueprint.executors[0]!.agentKey);
    assert.equal(parsed.value.dispatches[0]!.mode, "read-only");
    assert.deepEqual(parsed.value.dispatches[0]!.dependsOnArtifacts, [], "unknown artifact IDs stripped");
    // cellgemma has supportsTools:false -> clamped to pure-inference
    assert.equal(parsed.value.dispatches[1]!.agentKey, blueprint.executors[1]!.agentKey);
    assert.equal(parsed.value.dispatches[1]!.mode, "pure-inference");
  });

  it("extracts structured blackboard metadata from executor output", () => {
    const catalog = buildWorkstationCatalog();
    const blueprint = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
      executors: [{ providerId: "codex", accountId: null, modelId: "gpt-6.2-astra" }],
      catalog,
    });

    const artifact = buildBlackboardArtifact({
      artifactId: "art-w1-1",
      wave: 1,
      dispatchId: "d-1",
      executor: blueprint.executors[0]!,
      mode: "read-only",
      taskTitle: "Audit auth middleware",
      rawText: [
        "### Summary",
        "Found missing nonce validation in HMAC verification.",
        "### Key Findings",
        "- `verifyToken` accepts expired timestamps when skew is negative",
        "- Replay cache has unbounded growth",
        "### Uncertainties",
        "- Need to confirm clock drift tolerance on edge proxies",
        "### Confidence",
        "high",
        "### Verdict",
        "issues-found",
      ].join("\n"),
      verifyArtifactId: "art-w0-1",
      extraFilesModified: ["src/auth.ts"],
      createdAt: new Date().toISOString(),
    });

    assert.equal(artifact.confidence, "high");
    assert.equal(artifact.verdict, "issues-found");
    assert.equal(artifact.verifiedArtifactId, "art-w0-1");
    assert.ok(artifact.keyFindings.length >= 2);
    assert.ok(artifact.filesModified.includes("src/auth.ts"));
    assert.ok(artifact.uncertainties.length >= 1);
  });
});

describe("runOrchestratorEngine execution, synergy enforcement & edge cases", () => {
  it("runs multi-wave blackboard handoff and enforces strict cross-family verification", async () => {
    const catalog = buildWorkstationCatalog();
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [
          { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "workspace-write" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "read-only" },
        ],
        strategy: "adaptive",
        verificationPolicy: "strict",
        workspaceAccess: "workspace-write",
        maxWaves: 3,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog,
      hardware: HARDWARE_2X4090,
      strategy: config.strategy,
      workspaceAccess: config.workspaceAccess,
    });

    const planCalls: OrchestratorControlRequest[] = [];
    const execCalls: ExecutorRunRequest[] = [];
    let planCount = 0;
    let tick = 1_700_000_000_000;

    const outcome = await runOrchestratorEngine(
      {
        runId: "run-strict-1",
        sessionId: "sess-1",
        prompt: "Refactor token verifier and verify no regressions",
        config,
        blueprint,
        workspaceSnapshot: "src/auth.ts",
        threadContext: null,
        hasWorkspace: true,
        createdAt: new Date(tick).toISOString(),
        stopWritesSynthesis: true,
      },
      {
        now: () => (tick += 100),
        onUpdate: () => {},
        onCheckpoint: async () => {},
        callOrchestrator: async (req) => {
          planCalls.push(req);
          if (req.kind === "plan") {
            planCount += 1;
            if (planCount === 1) {
              return {
                text: JSON.stringify({
                  thought: "Delegate implementation to Astra first.",
                  action: "dispatch",
                  waveGoal: "Implement fix",
                  dispatches: [
                    {
                      agentKey: blueprint.executors[0]!.agentKey,
                      taskTitle: "Patch auth.ts",
                      instructions: "Fix negative skew bug in src/auth.ts",
                      mode: "workspace-write",
                    },
                  ],
                }),
                usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, totalTokens: 150 },
              };
            }
            // Try to jump straight to synthesize without verification — strict gate must intercept!
            return {
              text: JSON.stringify({
                thought: "Looks good, ready to synthesize.",
                action: "synthesize",
                waveGoal: "Done",
                dispatches: [],
                synthesisGuidance: "Summarize patch.",
              }),
              usage: { inputTokens: 100, outputTokens: 30, cachedInputTokens: 0, totalTokens: 130 },
            };
          }
          return {
            text: "## Final Verified Synthesis\n\nPatched `src/auth.ts` and verified independently across families.",
            usage: { inputTokens: 200, outputTokens: 80, cachedInputTokens: 0, totalTokens: 280 },
          };
        },
        runExecutor: async (req) => {
          execCalls.push(req);
          if (req.wave >= 2) {
            return {
              status: "completed",
              text: "### Summary\nVerified diff cleanly.\n### Verdict\nverified\n### Confidence\nhigh",
              usage: { inputTokens: 80, outputTokens: 40, cachedInputTokens: 0, totalTokens: 120 },
              toolCalls: 2,
              error: null,
            };
          }
          return {
            status: "completed",
            text: "### Summary\nPatched negative skew check in src/auth.ts.\n### Confidence\nhigh",
            usage: { inputTokens: 90, outputTokens: 60, cachedInputTokens: 0, totalTokens: 150 },
            toolCalls: 3,
            error: null,
            filesModified: ["src/auth.ts"],
          };
        },
      },
      new AbortController().signal,
    );

    assert.equal(outcome.status, "completed");
    assert.equal(execCalls.length, 2, "must run implementation wave + auto-inserted strict verification wave");
    assert.equal(execCalls[0]!.executor.modelId, "gpt-6.2-astra");
    assert.equal(execCalls[1]!.executor.modelId, "qwen4", "cross-family verifier must be chosen over same agent");
    assert.equal(outcome.view.waves[1]?.kind, "verify", "Wave 2 must be a verification wave");
    assert.ok(execCalls[1]!.prompt.includes("Patched negative skew check"), "Blackboard artifact must be hydrated into Wave 2 prompt");
    assert.ok(outcome.synthesis?.includes("Final Verified Synthesis"));
    assert.equal(outcome.view.blackboard.length, 2);
  });

  it("serializes workspace-write dispatches via mutex while allowing read-only peers concurrently", async () => {
    const catalog = buildWorkstationCatalog();
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [
          { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "workspace-write" },
          { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "workspace-write" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "read-only" },
        ],
        verificationPolicy: "off",
        workspaceAccess: "workspace-write",
        maxWaves: 1,
        maxParallel: 4,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog,
      hardware: HARDWARE_2X4090,
    });

    let activeWriters = 0;
    let maxConcurrentWriters = 0;
    let readRanDuringWrite = false;

    const outcome = await runOrchestratorEngine(
      {
        runId: "run-mutex-1",
        sessionId: "sess-1",
        prompt: "Parallel writes + read",
        config,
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
          if (req.kind === "plan") {
            return {
              text: JSON.stringify({
                thought: "Run all three in wave 1.",
                action: "dispatch",
                waveGoal: "Test concurrency",
                dispatches: blueprint.executors.map((e) => ({
                  agentKey: e.agentKey,
                  taskTitle: e.role,
                  instructions: "Do work",
                  mode: e.executionMode,
                })),
              }),
              usage: null,
            };
          }
          return { text: "Synthesized.", usage: null };
        },
        runExecutor: async (req) => {
          if (req.mode === "workspace-write") {
            activeWriters += 1;
            maxConcurrentWriters = Math.max(maxConcurrentWriters, activeWriters);
            await new Promise((r) => setTimeout(r, 35));
            activeWriters -= 1;
          } else {
            await new Promise((r) => setTimeout(r, 10));
            if (activeWriters > 0) readRanDuringWrite = true;
          }
          return { status: "completed", text: `Done ${req.executor.agentKey}`, usage: null, toolCalls: 1, error: null };
        },
      },
      new AbortController().signal,
    );

    assert.equal(outcome.status, "completed");
    assert.equal(maxConcurrentWriters, 1, "workspace-write dispatches must NEVER overlap");
    assert.equal(readRanDuringWrite, true, "read-only executor must not be blocked by write mutex");
  });

  it("batches local GPU models sequentially when VRAM exceeds hardware while running cloud concurrently", async () => {
    const catalog = buildWorkstationCatalog();
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [
          { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "read-only" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "read-only" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "cellgemma", executionMode: "pure-inference" },
        ],
        verificationPolicy: "off",
        workspaceAccess: "read-only",
        maxWaves: 1,
        maxParallel: 4,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog,
      hardware: HARDWARE_2X4090,
      workspaceAccess: "read-only",
    });
    assert.equal(blueprint.gpuSchedule.localBatchingActive, true);

    let activeLocal = 0;
    let maxConcurrentLocal = 0;
    let cloudOverlappedLocal = false;

    const outcome = await runOrchestratorEngine(
      {
        runId: "run-gpu-batch-1",
        sessionId: "sess-1",
        prompt: "Batch local weights",
        config,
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
          if (req.kind === "plan") {
            return {
              text: JSON.stringify({
                thought: "Run cloud + 3 local models.",
                action: "dispatch",
                waveGoal: "VRAM-aware wave",
                dispatches: blueprint.executors.map((e) => ({
                  agentKey: e.agentKey,
                  taskTitle: e.role,
                  instructions: "Analyze",
                  mode: e.executionMode,
                })),
              }),
              usage: null,
            };
          }
          return { text: "Combined.", usage: null };
        },
        runExecutor: async (req) => {
          if (req.executor.profile.isLocalWeight) {
            activeLocal += 1;
            maxConcurrentLocal = Math.max(maxConcurrentLocal, activeLocal);
            await new Promise((r) => setTimeout(r, 25));
            activeLocal -= 1;
          } else {
            await new Promise((r) => setTimeout(r, 10));
            if (activeLocal > 0) cloudOverlappedLocal = true;
          }
          return { status: "completed", text: `Done ${req.executor.modelId}`, usage: null, toolCalls: 0, error: null };
        },
      },
      new AbortController().signal,
    );

    assert.equal(outcome.status, "completed");
    assert.equal(maxConcurrentLocal, 1, "local weights exceeding VRAM must execute sequentially by model group");
    assert.equal(cloudOverlappedLocal, true, "cloud executor must run concurrently with local GPU queue");
  });

  it("falls back to parallel specialist fan-out when Wave 1 planner emits invalid JSON twice", async () => {
    const catalog = buildWorkstationCatalog();
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [
          { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "read-only" },
        ],
        verificationPolicy: "off",
        workspaceAccess: "read-only",
        maxWaves: 1,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog,
      hardware: HARDWARE_2X4090,
      workspaceAccess: "read-only",
    });

    const ranModels: string[] = [];
    const outcome = await runOrchestratorEngine(
      {
        runId: "run-fallback-1",
        sessionId: "sess-1",
        prompt: "Compare caching strategies",
        config,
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
          if (req.kind === "plan") {
            return { text: "Sorry, not valid JSON at all!", usage: null };
          }
          return { text: "## Salvaged Synthesis\nBoth executors ran cleanly.", usage: null };
        },
        runExecutor: async (req) => {
          ranModels.push(req.executor.modelId);
          return { status: "completed", text: `Analysis from ${req.executor.modelId}`, usage: null, toolCalls: 0, error: null };
        },
      },
      new AbortController().signal,
    );

    assert.equal(outcome.status, "completed");
    assert.equal(ranModels.length, 2, "fallback wave must fan out across tool-capable executors");
    assert.ok(outcome.synthesis?.includes("Salvaged Synthesis"));
  });

  it("salvages collected blackboard artifacts into partial synthesis when stopped mid-run", async () => {
    const catalog = buildWorkstationCatalog();
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [{ providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" }],
        verificationPolicy: "off",
        workspaceAccess: "read-only",
        maxWaves: 3,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog,
      workspaceAccess: "read-only",
    });

    const ac = new AbortController();
    let salvagePlanCalls = 0;
    const outcome = await runOrchestratorEngine(
      {
        runId: "run-stop-salvage",
        sessionId: "sess-1",
        prompt: "Deep analysis",
        config,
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
          if (req.kind === "plan") {
            salvagePlanCalls += 1;
            if (salvagePlanCalls === 1) {
              return {
                text: JSON.stringify({
                  thought: "Wave 1",
                  action: "dispatch",
                  waveGoal: "Gather evidence",
                  dispatches: [{ agentKey: blueprint.executors[0]!.agentKey, taskTitle: "Gather", instructions: "Inspect" }],
                }),
                usage: null,
              };
            }
            ac.abort();
            throw new Error("aborted");
          }
          return { text: "## Partial Salvage Synthesis\nPreserved Wave 1 findings.", usage: null };
        },
        runExecutor: async () => ({
          status: "completed",
          text: "Wave 1 concrete finding",
          usage: null,
          toolCalls: 1,
          error: null,
        }),
      },
      ac.signal,
      new AbortController().signal,
    );

    assert.equal(outcome.status, "partial");
    assert.ok(outcome.synthesis?.includes("Partial Salvage Synthesis"));
  });

  it("enforces per-executor mode ceilings, strips <think> from synthesis, cancels queued VRAM groups, and respects hard stop during synthesis", async () => {
    const catalog = buildWorkstationCatalog();

    // 1. Duplicate agentKeys deduplicated & local visual model included in GPU VRAM schedule
    const cfg = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [
          { agentKey: "exec_2", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "read-only" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "pure-inference" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "flux-1-dev", executionMode: "visual" },
        ],
        workspaceAccess: "workspace-write",
        verificationPolicy: "off",
        maxWaves: 1,
      },
      true,
    );
    assert.equal(new Set(cfg.executors.map((e) => e.agentKey)).size, 3, "agentKeys must be unique");

    const bp = compileTeamBlueprint({
      orchestrator: cfg.orchestrator,
      executors: cfg.executors,
      catalog,
      hardware: HARDWARE_2X4090,
      workspaceAccess: "workspace-write",
    });
    assert.equal(bp.gpuSchedule.cohostGroups.length, 3, "local visual model must be tracked in GPU cohost groups");
    assert.equal(bp.gpuSchedule.localBatchingActive, true, "19.5 + 17.5 + 22 = 59 GiB > 47 GiB headroom requires batching");

    // 2. Per-executor mode ceiling: Lead asks for workspace-write on a read-only executor and pure-inference executor
    const parsed = parseWaveDecision(
      JSON.stringify({
        thought: "Try escalating executor privileges.",
        action: "dispatch",
        waveGoal: "Privilege check",
        dispatches: [
          { agentKey: bp.executors[0]!.agentKey, taskTitle: "Scan", instructions: "Read files", mode: "workspace-write" },
          { agentKey: bp.executors[1]!.agentKey, taskTitle: "Analyze", instructions: "Analyze text", mode: "read-only" },
        ],
      }),
      {
        executors: bp.executors,
        knownArtifactIds: new Set(),
        workspaceAccess: "workspace-write",
      },
    );
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.equal(parsed.value.dispatches[0]!.mode, "read-only", "read-only executor cannot be escalated to workspace-write");
    assert.equal(parsed.value.dispatches[1]!.mode, "pure-inference", "pure-inference executor cannot be escalated to read-only");

    // 3. Think tags stripped from final synthesis
    const thinkOutcome = await runOrchestratorEngine(
      {
        runId: "run-think-strip",
        sessionId: "sess-1",
        prompt: "Summarize",
        config: { ...cfg, executors: [cfg.executors[0]!] },
        blueprint: compileTeamBlueprint({ orchestrator: cfg.orchestrator, executors: [cfg.executors[0]!], catalog }),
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
          if (req.kind === "plan") {
            return {
              text: JSON.stringify({
                thought: "Run scout",
                action: "dispatch",
                waveGoal: "Scout",
                dispatches: [{ agentKey: cfg.executors[0]!.agentKey, taskTitle: "Scout", instructions: "Check" }],
              }),
              usage: null,
            };
          }
          return { text: "<think>Private chain of thought</think>\n\n## Clean Synthesis\nVisible answer.", usage: null };
        },
        runExecutor: async () => ({ status: "completed", text: "Finding A", usage: null, toolCalls: 0, error: null }),
      },
      new AbortController().signal,
    );
    assert.equal(thinkOutcome.status, "completed");
    assert.ok(thinkOutcome.synthesis?.includes("Clean Synthesis"));
    assert.ok(!thinkOutcome.synthesis?.includes("<think>"), "synthesis must not leak <think> tags");

    // 4. Hard stop during synthesis must settle as cancelled (no fallback synthesis!)
    const softAc = new AbortController();
    const hardAc = new AbortController();
    const hardInput = {
      runId: "run-hard-stop-synth",
      sessionId: "sess-1",
      prompt: "Hard stop test",
      config: { ...cfg, executors: [cfg.executors[0]!] },
      blueprint: compileTeamBlueprint({ orchestrator: cfg.orchestrator, executors: [cfg.executors[0]!], catalog }),
      workspaceSnapshot: null,
      threadContext: null,
      hasWorkspace: true,
      createdAt: new Date().toISOString(),
      stopWritesSynthesis: true,
    };
    const hardOutcome = await runOrchestratorEngine(
      hardInput,
      {
        now: () => Date.now(),
        onUpdate: () => {},
        onCheckpoint: async () => {},
        callOrchestrator: async (req) => {
          if (req.kind === "plan") {
            return {
              text: JSON.stringify({
                thought: "Wave 1",
                action: "dispatch",
                waveGoal: "Run",
                dispatches: [{ agentKey: cfg.executors[0]!.agentKey, taskTitle: "Work", instructions: "Do" }],
              }),
              usage: null,
            };
          }
          // Trigger hard stop while synthesis is running
          hardInput.stopWritesSynthesis = false;
          hardAc.abort();
          throw new Error("aborted during synthesis");
        },
        runExecutor: async () => ({ status: "completed", text: "Artifact data", usage: null, toolCalls: 0, error: null }),
      },
      softAc.signal,
      hardAc.signal,
    );
    assert.equal(hardOutcome.status, "cancelled");
    assert.equal(hardOutcome.synthesis, null);

    // 5. Aborting mid-VRAM batching marks remaining queued local groups as cancelled (not stuck queued)
    const batchAc = new AbortController();
    const batchOutcome = await runOrchestratorEngine(
      {
        runId: "run-batch-cancel",
        sessionId: "sess-1",
        prompt: "Batch cancel",
        config: cfg,
        blueprint: bp,
        workspaceSnapshot: null,
        threadContext: null,
        hasWorkspace: true,
        createdAt: new Date().toISOString(),
        stopWritesSynthesis: false,
      },
      {
        now: () => Date.now(),
        onUpdate: () => {},
        onCheckpoint: async () => {},
        callOrchestrator: async () => ({
          text: JSON.stringify({
            thought: "Run two local models",
            action: "dispatch",
            waveGoal: "Local batch",
            dispatches: [
              { agentKey: bp.executors[0]!.agentKey, taskTitle: "G1", instructions: "First" },
              { agentKey: bp.executors[1]!.agentKey, taskTitle: "G2", instructions: "Second" },
            ],
          }),
          usage: null,
        }),
        runExecutor: async () => {
          batchAc.abort();
          return { status: "cancelled", text: "", usage: null, toolCalls: 0, error: "Cancelled" };
        },
      },
      batchAc.signal,
    );
    assert.equal(batchOutcome.status, "cancelled");
    const dispatches = batchOutcome.view.waves[0]?.dispatches ?? [];
    assert.equal(dispatches.length, 3, "final-wave participation appends the 3rd selected local executor into Wave 1");
    for (const remaining of dispatches.slice(1)) {
      assert.equal(remaining.status, "cancelled", "remaining queued local groups must be marked cancelled, not left queued");
      assert.ok(remaining.endedAt, "cancelled queued dispatch must have endedAt");
    }
  });

  it("triggers certainty-gated cross-family audit under auto policy when logprobs flag uncertainty, while passing confident output without redundant verification", async () => {
    const catalog = buildWorkstationCatalog();
    const baseConfig = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [
          { providerId: "api", accountId: "api-mesh-local", modelId: "cellgemma", executionMode: "pure-inference" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "read-only" },
        ],
        strategy: "adaptive",
        verificationPolicy: "auto",
        workspaceAccess: "read-only",
        maxWaves: 3,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: baseConfig.orchestrator,
      executors: baseConfig.executors,
      catalog,
      hardware: HARDWARE_2X4090,
      strategy: baseConfig.strategy,
      workspaceAccess: baseConfig.workspaceAccess,
    });

    // (a) High-entropy uncertain local artifact (A1) + confident peer artifact (A2):
    //     Engine MUST override A1.confidence -> "low", prioritize A1 over A2 for cross-family audit under policy="auto",
    //     select qwen4 (different family) as verifier, and record "Certainty-Gated Cross-Model Audit" in synergiesTriggered.
    const uncertainExecCalls: ExecutorRunRequest[] = [];
    let uncertainPlanCount = 0;
    const uncertainOutcome = await runOrchestratorEngine(
      {
        runId: "run-cert-uncertain",
        sessionId: "sess-1",
        prompt: "Annotate rare single-cell cluster markers",
        config: baseConfig,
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
          if (req.kind === "plan") {
            uncertainPlanCount += 1;
            if (uncertainPlanCount === 1) {
              return {
                text: JSON.stringify({
                  thought: "Run CellGemma and Qwen4 in parallel.",
                  action: "dispatch",
                  waveGoal: "Initial specialist annotation",
                  dispatches: [
                    {
                      agentKey: blueprint.executors[0]!.agentKey,
                      taskTitle: "Annotate cluster",
                      instructions: "Annotate marker cluster",
                      mode: "pure-inference",
                    },
                    {
                      agentKey: blueprint.executors[1]!.agentKey,
                      taskTitle: "Cross-check notes",
                      instructions: "Summarize baseline markers",
                      mode: "read-only",
                    },
                  ],
                }),
                usage: null,
              };
            }
            // Planner tries to synthesize immediately — certainty gate must intercept under policy="auto"!
            return {
              text: JSON.stringify({
                thought: "Looks sufficient, synthesize now.",
                action: "synthesize",
                waveGoal: "Done",
                dispatches: [],
              }),
              usage: null,
            };
          }
          return { text: "## Certainty-Audited Synthesis\nReconciled uncertain CellGemma draft with Qwen4 audit.", usage: null };
        },
        runExecutor: async (req) => {
          uncertainExecCalls.push(req);
          if (req.wave === 1 && req.executor.modelId === "cellgemma") {
            return {
              status: "completed",
              text: "### Key Findings\n- Likely rare NK-T hybrid population\n### Confidence\nhigh",
              usage: null,
              toolCalls: 0,
              error: null,
              certainty: {
                tokenCount: 24,
                meanLogprob: -1.72,
                perplexity: 5.58,
                meanEntropyNats: 1.68,
                meanMargin: 0.14,
                lowConfidenceTokens: 14,
                lowConfidenceRatio: 14 / 24,
                shouldVerify: true,
                reasons: ["mean entropy 1.68 nats >= 1.35", "top-1/top-2 margin 0.14 <= 0.65"],
              },
            };
          }
          if (req.wave === 1) {
            return {
              status: "completed",
              text: "### Key Findings\n- Baseline markers confirmed\n### Confidence\nhigh",
              usage: null,
              toolCalls: 1,
              error: null,
            };
          }
          return {
            status: "completed",
            text: "### Summary\nAudited A1 and refined cell subtype assignment.\n### Verdict\nissues-found\n### Confidence\nhigh",
            usage: null,
            toolCalls: 1,
            error: null,
          };
        },
      },
      new AbortController().signal,
    );

    assert.equal(uncertainOutcome.status, "completed");
    const cellArt = uncertainOutcome.view.blackboard.find((a) => a.modelId === "cellgemma");
    assert.ok(cellArt, "cellgemma artifact must exist");
    assert.equal(cellArt.confidence, "low", "certainty.shouldVerify must override optimistic text confidence to low");
    assert.equal(cellArt.certainty?.shouldVerify, true);
    assert.equal(uncertainOutcome.view.waves.length, 2, "must auto-insert Wave 2 certainty-gated verification");
    assert.equal(uncertainOutcome.view.waves[1]?.kind, "verify");
    assert.equal(uncertainOutcome.view.waves[1]?.dispatches[0]?.verifyArtifactId, cellArt.artifactId, "must prioritize uncertain A1 over later confident A2");
    assert.equal(uncertainOutcome.view.waves[1]?.dispatches[0]?.modelId, "qwen4", "must pick different model family as auditor");
    const auditCall = uncertainExecCalls.find((c) => c.wave === 2);
    assert.ok(auditCall?.prompt.includes("1.68 nats"), "verifier prompt must receive native token certainty diagnostics");
    assert.ok(
      uncertainOutcome.view.synergiesTriggered.includes("Certainty-Gated Cross-Model Audit"),
      `synergiesTriggered should include Certainty-Gated Cross-Model Audit, got: ${uncertainOutcome.view.synergiesTriggered.join(", ")}`,
    );

    // (b) Confident local output (certainty.shouldVerify === false) under policy="auto":
    //     Must pass straight to synthesis without triggering redundant verification!
    const confidentExecCalls: ExecutorRunRequest[] = [];
    let confidentPlanCount = 0;
    const confidentOutcome = await runOrchestratorEngine(
      {
        runId: "run-cert-confident",
        sessionId: "sess-1",
        prompt: "Annotate canonical CD8+ T cells",
        config: baseConfig,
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
          if (req.kind === "plan") {
            confidentPlanCount += 1;
            if (confidentPlanCount === 1) {
              return {
                text: JSON.stringify({
                  thought: "Run both selected executors (CellGemma + Qwen4) on clear marker set.",
                  action: "dispatch",
                  waveGoal: "Direct classification",
                  dispatches: [
                    {
                      agentKey: blueprint.executors[0]!.agentKey,
                      taskTitle: "Annotate cluster",
                      instructions: "Annotate CD3D/CD8A/NKG7 cluster",
                      mode: "pure-inference",
                    },
                    {
                      agentKey: blueprint.executors[1]!.agentKey,
                      taskTitle: "Cross-check marker literature",
                      instructions: "Summarize canonical CD8+ T cell markers",
                      mode: "read-only",
                    },
                  ],
                }),
                usage: null,
              };
            }
            return {
              text: JSON.stringify({
                thought: "Confident output ready.",
                action: "synthesize",
                waveGoal: "Synthesize",
                dispatches: [],
              }),
              usage: null,
            };
          }
          return { text: "## Confident Synthesis\nCD8+ cytotoxic T cells.", usage: null };
        },
        runExecutor: async (req) => {
          confidentExecCalls.push(req);
          return {
            status: "completed",
            text: "### Key Findings\n- CD8+ cytotoxic T cells\n### Confidence\nhigh",
            usage: null,
            toolCalls: 0,
            error: null,
            certainty: {
              tokenCount: 24,
              meanLogprob: -0.04,
              perplexity: 1.04,
              meanEntropyNats: 0.12,
              meanMargin: 3.4,
              lowConfidenceTokens: 0,
              lowConfidenceRatio: 0,
              shouldVerify: false,
              reasons: [],
            },
          };
        },
      },
      new AbortController().signal,
    );

    assert.equal(confidentOutcome.status, "completed");
    assert.equal(confidentExecCalls.length, 2, "confident local output must NOT trigger redundant Wave 2 verification under auto policy");
    assert.equal(confidentOutcome.view.waves.length, 1);
    assert.equal(confidentOutcome.view.waves[0]?.kind, "dispatch");
    assert.equal(confidentOutcome.view.blackboard[0]?.confidence, "high");
    assert.equal(confidentOutcome.view.blackboard[0]?.certainty?.shouldVerify, false);
    assert.equal(confidentOutcome.view.synergiesTriggered.includes("Certainty-Gated Cross-Model Audit"), false);

    // (c) Failed certainty-gated verifier must NOT cause an infinite verification retry loop on subsequent waves.
    let failVerifyPlans = 0;
    let verifyExecCount = 0;
    const failedVerifyOutcome = await runOrchestratorEngine(
      {
        runId: "run-cert-verify-fail-no-loop",
        sessionId: "sess-1",
        prompt: "Test non-looping failed audit",
        config: { ...baseConfig, maxWaves: 4 },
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
          if (req.kind === "plan") {
            failVerifyPlans += 1;
            if (failVerifyPlans === 1) {
              return {
                text: JSON.stringify({
                  thought: "Run cellgemma",
                  action: "dispatch",
                  waveGoal: "Draft",
                  dispatches: [{ agentKey: blueprint.executors[0]!.agentKey, taskTitle: "Draft", instructions: "Draft" }],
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
              }),
              usage: null,
            };
          }
          return { text: "## Partial Synthesis", usage: null };
        },
        runExecutor: async (req) => {
          if (req.wave === 1) {
            return {
              status: "completed",
              text: "Uncertain draft",
              usage: null,
              toolCalls: 0,
              error: null,
              certainty: {
                tokenCount: 20,
                meanLogprob: -1.8,
                perplexity: 6.05,
                meanEntropyNats: 1.75,
                meanMargin: 0.1,
                lowConfidenceTokens: 15,
                lowConfidenceRatio: 0.75,
                shouldVerify: true,
                reasons: ["mean entropy 1.75 nats >= 1.35"],
              },
            };
          }
          verifyExecCount += 1;
          return { status: "failed", text: "", usage: null, toolCalls: 0, error: "Verifier offline" };
        },
      },
      new AbortController().signal,
    );

    assert.equal(verifyExecCount, 1, "failed certainty-gated audit must be attempted at most once per artifact");
    assert.equal(failedVerifyOutcome.status, "partial");

    // (d) Under verificationPolicy="off", uncertain local artifact still records confidence="low" & certainty
    //     without overriding the user's explicit policy="off".
    let offPlanCalls = 0;
    let offExecCalls = 0;
    const offOutcome = await runOrchestratorEngine(
      {
        runId: "run-cert-policy-off",
        sessionId: "sess-1",
        prompt: "Policy off check",
        config: { ...baseConfig, verificationPolicy: "off" },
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
          if (req.kind === "plan") {
            offPlanCalls += 1;
            if (offPlanCalls === 1) {
              return {
                text: JSON.stringify({
                  thought: "Run both selected executors",
                  action: "dispatch",
                  waveGoal: "Draft",
                  dispatches: [
                    { agentKey: blueprint.executors[0]!.agentKey, taskTitle: "Draft", instructions: "Draft" },
                    { agentKey: blueprint.executors[1]!.agentKey, taskTitle: "Review context", instructions: "Inspect context" },
                  ],
                }),
                usage: null,
              };
            }
            return {
              text: JSON.stringify({ thought: "Done", action: "synthesize", waveGoal: "Done", dispatches: [] }),
              usage: null,
            };
          }
          return { text: "## Synthesis", usage: null };
        },
        runExecutor: async () => {
          offExecCalls += 1;
          return {
            status: "completed",
            text: "Uncertain draft\n### Confidence\nhigh",
            usage: null,
            toolCalls: 0,
            error: null,
            certainty: {
              tokenCount: 20,
              meanLogprob: -1.8,
              perplexity: 6.05,
              meanEntropyNats: 1.75,
              meanMargin: 0.1,
              lowConfidenceTokens: 15,
              lowConfidenceRatio: 0.75,
              shouldVerify: true,
              reasons: ["mean entropy 1.75 nats >= 1.35"],
            },
          };
        },
      },
      new AbortController().signal,
    );
    assert.equal(offOutcome.status, "completed");
    assert.equal(offExecCalls, 2, "verificationPolicy=off must not force a Wave 2 verification wave");
    assert.equal(offOutcome.view.waves.length, 1);
    assert.equal(offOutcome.view.blackboard[0]?.confidence, "low");
    assert.equal(offOutcome.view.synergiesTriggered.includes("Certainty-Gated Cross-Model Audit"), false);
  });

  it("audits multiple uncertain artifacts in one parallel wave, ranks frontier verifiers first, alerts Lead proactively, and never emits Certainty-Gated Cross-Model Audit on self-audit", async () => {
    const catalog = buildWorkstationCatalog();
    const multiCfg = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [
          { providerId: "api", accountId: "api-mesh-local", modelId: "cellgemma", executionMode: "pure-inference" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "pure-inference" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "read-only" },
          { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
        ],
        strategy: "adaptive",
        verificationPolicy: "auto",
        workspaceAccess: "read-only",
        maxWaves: 2,
        maxParallel: 4,
      },
      true,
    );
    const multiBp = compileTeamBlueprint({
      orchestrator: multiCfg.orchestrator,
      executors: multiCfg.executors,
      catalog,
      hardware: HARDWARE_2X4090,
      strategy: multiCfg.strategy,
      workspaceAccess: multiCfg.workspaceAccess,
    });

    const wave2Prompts: string[] = [];
    let planIdx = 0;
    const multiOutcome = await runOrchestratorEngine(
      {
        runId: "run-cert-multi",
        sessionId: "sess-1",
        prompt: "Parallel genomics + clinical hypothesis check",
        config: multiCfg,
        blueprint: multiBp,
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
          if (req.kind === "plan") {
            planIdx += 1;
            if (planIdx === 1) {
              return {
                text: JSON.stringify({
                  thought: "Run both biomedical models in Wave 1.",
                  action: "dispatch",
                  waveGoal: "Biomedical drafts",
                  dispatches: [
                    { agentKey: multiBp.executors[0]!.agentKey, taskTitle: "Cell draft", instructions: "Analyze cells", mode: "pure-inference" },
                    { agentKey: multiBp.executors[1]!.agentKey, taskTitle: "Clinical draft", instructions: "Analyze clinic", mode: "pure-inference" },
                  ],
                }),
                usage: null,
              };
            }
            wave2Prompts.push(req.prompt);
            return {
              text: JSON.stringify({ thought: "Ready", action: "synthesize", waveGoal: "Done", dispatches: [] }),
              usage: null,
            };
          }
          return { text: "## Multi-Audited Synthesis", usage: null };
        },
        runExecutor: async (req) => {
          if (req.wave === 1 && req.executor.modelId === "cellgemma") {
            return {
              status: "completed",
              text: "Uncertain cell draft",
              usage: null,
              toolCalls: 0,
              error: null,
              certainty: {
                tokenCount: 24,
                meanLogprob: -1.85,
                perplexity: 6.36,
                meanEntropyNats: 1.92,
                meanMargin: 0.1,
                lowConfidenceTokens: 16,
                lowConfidenceRatio: 16 / 24,
                shouldVerify: true,
                reasons: ["mean entropy 1.92 nats >= 1.35"],
              },
            };
          }
          if (req.wave === 1 && req.executor.modelId === "medgemma") {
            return {
              status: "completed",
              text: "Uncertain clinical draft",
              usage: null,
              toolCalls: 0,
              error: null,
              certainty: {
                tokenCount: 24,
                meanLogprob: -1.62,
                perplexity: 5.05,
                meanEntropyNats: 1.55,
                meanMargin: 0.22,
                lowConfidenceTokens: 12,
                lowConfidenceRatio: 0.5,
                shouldVerify: true,
                reasons: ["mean entropy 1.55 nats >= 1.35"],
              },
            };
          }
          return {
            status: "completed",
            text: "### Verdict\nverified\n### Confidence\nhigh",
            usage: null,
            toolCalls: 1,
            error: null,
          };
        },
      },
      new AbortController().signal,
    );

    assert.equal(multiOutcome.status, "completed");
    assert.ok(wave2Prompts[0]?.includes("Native Token Certainty Alert"), "Wave 2 prompt must proactively alert Lead to uncertain artifacts");
    assert.equal(multiOutcome.view.waves.length, 2);
    const verifyDispatches = multiOutcome.view.waves[1]?.dispatches ?? [];
    assert.equal(verifyDispatches.length, 2, "both uncertain Wave 1 artifacts must be audited in parallel within Wave 2");
    // Highest entropy artifact (cellgemma, H=1.92) must be audited first by the highest-ranked frontier verification model (gpt-6.2-astra)
    assert.equal(verifyDispatches[0]?.modelId, "gpt-6.2-astra", "frontier verification-domain executor must outrank earlier array entries");
    assert.equal(verifyDispatches[1]?.modelId, "qwen4", "second uncertain artifact spreads to distinct unused cross-family verifier");
    assert.ok(multiOutcome.view.synergiesTriggered.includes("Certainty-Gated Cross-Model Audit"));

    // Same-model self-audit must NOT falsely claim "Certainty-Gated Cross-Model Audit"
    const selfCfg = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [{ providerId: "api", accountId: "api-mesh-local", modelId: "cellgemma", executionMode: "pure-inference" }],
        strategy: "adaptive",
        verificationPolicy: "auto",
        workspaceAccess: "read-only",
        maxWaves: 3,
      },
      true,
    );
    const selfBp = compileTeamBlueprint({ orchestrator: selfCfg.orchestrator, executors: selfCfg.executors, catalog });
    let selfPlan = 0;
    const selfOutcome = await runOrchestratorEngine(
      {
        runId: "run-cert-self-audit",
        sessionId: "sess-1",
        prompt: "Self-audit check",
        config: selfCfg,
        blueprint: selfBp,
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
          if (req.kind === "plan") {
            selfPlan += 1;
            if (selfPlan === 1) {
              return {
                text: JSON.stringify({
                  thought: "Draft",
                  action: "dispatch",
                  waveGoal: "Draft",
                  dispatches: [{ agentKey: selfBp.executors[0]!.agentKey, taskTitle: "Draft", instructions: "Draft" }],
                }),
                usage: null,
              };
            }
            if (selfPlan === 2) {
              return {
                text: JSON.stringify({
                  thought: "Self-check A1",
                  action: "verify",
                  waveGoal: "Self-check",
                  dispatches: [
                    {
                      agentKey: selfBp.executors[0]!.agentKey,
                      taskTitle: "Self-verify A1",
                      instructions: "Recheck A1",
                      verifyArtifactId: "A1",
                    },
                  ],
                }),
                usage: null,
              };
            }
            return {
              text: JSON.stringify({ thought: "Done", action: "synthesize", waveGoal: "Done", dispatches: [] }),
              usage: null,
            };
          }
          return { text: "## Done", usage: null };
        },
        runExecutor: async (req) =>
          req.wave === 1
            ? {
                status: "completed",
                text: "Uncertain draft",
                usage: null,
                toolCalls: 0,
                error: null,
                certainty: {
                  tokenCount: 20,
                  meanLogprob: -1.8,
                  perplexity: 6.05,
                  meanEntropyNats: 1.8,
                  meanMargin: 0.1,
                  lowConfidenceTokens: 14,
                  lowConfidenceRatio: 0.7,
                  shouldVerify: true,
                  reasons: ["mean entropy 1.80 nats >= 1.35"],
                },
              }
            : { status: "completed", text: "### Verdict\nverified", usage: null, toolCalls: 0, error: null },
      },
      new AbortController().signal,
    );
    assert.equal(selfOutcome.status, "completed");
    assert.equal(
      selfOutcome.view.synergiesTriggered.includes("Certainty-Gated Cross-Model Audit"),
      false,
      "same-model self-audit must NOT falsely emit Certainty-Gated Cross-Model Audit",
    );
  });

  it("rejects Wave-1 verify/synthesize on empty Blackboard, rejects blind verify, and accepts valid targeted verify", () => {
    const catalog = buildWorkstationCatalog();
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [
          { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "read-only" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "cellgemma", executionMode: "pure-inference" },
        ],
        strategy: "adaptive",
        verificationPolicy: "auto",
        workspaceAccess: "read-only",
        maxWaves: 3,
      },
      false,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog,
      hardware: HARDWARE_2X4090,
      workspaceAccess: "read-only",
    });

    // Empty Blackboard must instruct dispatch-only and reject verify/synthesize
    const wave1Prompt = buildOrchestratorWavePrompt({
      blueprint,
      config,
      objective: "Analyze ATF3 perturbation",
      waveNumber: 1,
      maxWaves: 3,
      waves: [],
      blackboard: [],
      workspaceSnapshot: null,
      threadContext: null,
      hasVerified: false,
    });
    assert.match(wave1Prompt, /action MUST be `"dispatch"`/i);
    assert.doesNotMatch(wave1Prompt, /"dependsOnArtifacts": \["A1"\]/);

    const emptyVerify = parseWaveDecision(
      JSON.stringify({
        thought: "Verify phantom outputs",
        action: "verify",
        waveGoal: "Phantom verification",
        dispatches: [
          {
            agentKey: "exec_1",
            taskTitle: "Audit phantom",
            instructions: "Audit outputs",
          },
        ],
      }),
      { executors: blueprint.executors, knownArtifactIds: new Set(), workspaceAccess: "read-only" },
    );
    assert.equal(emptyVerify.ok, false);
    if (!emptyVerify.ok) {
      assert.match(emptyVerify.reason, /Blackboard is empty/i);
    }

    const emptySynth = parseWaveDecision(
      JSON.stringify({
        thought: "Synthesize early",
        action: "synthesize",
        waveGoal: "Early synthesis",
        dispatches: [],
      }),
      { executors: blueprint.executors, knownArtifactIds: new Set(), workspaceAccess: "read-only" },
    );
    assert.equal(emptySynth.ok, false);

    // Non-empty Blackboard: blind verify without verifyArtifactId/dependsOnArtifacts must reject
    const blindVerify = parseWaveDecision(
      JSON.stringify({
        thought: "Verify nothing in particular",
        action: "verify",
        waveGoal: "Blind verification",
        dispatches: [
          {
            agentKey: "exec_1",
            taskTitle: "Audit blindly",
            instructions: "Review claims",
          },
        ],
      }),
      { executors: blueprint.executors, knownArtifactIds: new Set(["A1"]), workspaceAccess: "read-only" },
    );
    assert.equal(blindVerify.ok, false);
    if (!blindVerify.ok) {
      assert.match(blindVerify.reason, /verifyArtifactId/i);
    }

    // Valid targeted verify targeting A1 succeeds
    const validVerify = parseWaveDecision(
      JSON.stringify({
        thought: "Audit A1 cross-family",
        action: "verify",
        waveGoal: "Verify A1",
        dispatches: [
          {
            agentKey: "exec_1",
            taskTitle: "Verify A1",
            instructions: "Audit A1 claims carefully",
            verifyArtifactId: "A1",
          },
        ],
      }),
      { executors: blueprint.executors, knownArtifactIds: new Set(["A1"]), workspaceAccess: "read-only" },
    );
    assert.equal(validVerify.ok, true);
    if (validVerify.ok) {
      assert.equal(validVerify.value.action, "verify");
      assert.equal(validVerify.value.dispatches[0]?.verifyArtifactId, "A1");
      assert.deepEqual(validVerify.value.dispatches[0]?.dependsOnArtifacts, ["A1"]);
    }
  });

  it("enforces visual pipeline ordering in Wave 1 planning, fallback, and strategy directives", async () => {
    const visualCatalog = [
      ...buildWorkstationCatalog(),
      makeCatalogEntry({
        providerId: "api",
        providerDisplayName: "Visual Media",
        accountId: "api-mesh-local",
        accountLabel: "Workstation Visual Studio",
        modelId: "sensenova-u1.6",
        displayLabel: "SenseNova U1.6 8B-MoT",
        capabilities: ["image-generation", "image-editing"],
        locality: "local",
      }),
      makeCatalogEntry({
        providerId: "api",
        providerDisplayName: "Visual Media",
        accountId: "api-mesh-local",
        accountLabel: "Workstation Visual Studio",
        modelId: "kandinsky-imagesr",
        displayLabel: "Kandinsky ImageSR 2.0",
        capabilities: ["image-upscaling"],
        locality: "local",
      }),
    ];
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [
          { providerId: "api", accountId: "api-mesh-local", modelId: "sensenova-u1.6", executionMode: "visual" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "kandinsky-imagesr", executionMode: "visual" },
        ],
        strategy: "pipeline-verify",
        verificationPolicy: "off",
        workspaceAccess: "read-only",
        maxWaves: 2,
      },
      false,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog: visualCatalog,
      hardware: HARDWARE_2X4090,
      strategy: "pipeline-verify",
      workspaceAccess: "read-only",
    });

    const wave1Prompt = buildOrchestratorWavePrompt({
      blueprint,
      config,
      objective: "Generate and upscale a laboratory icon",
      waveNumber: 1,
      maxWaves: 2,
      waves: [],
      blackboard: [],
      workspaceSnapshot: null,
      threadContext: null,
      hasVerified: false,
    });
    assert.match(wave1Prompt, /Visual pipeline order:.*"exec_1"/);

    const a1Visual = buildBlackboardArtifact({
      artifactId: "A1",
      wave: 1,
      dispatchId: "d1",
      executor: blueprint.executors[0]!,
      mode: "visual",
      taskTitle: "Generate icon",
      rawText: "![Icon](/api/mesh/media/concept.png)\n\nConfidence: high",
      verifyArtifactId: null,
      extraMediaMarkdown: ["![Icon](/api/mesh/media/concept.png)"],
      createdAt: new Date().toISOString(),
    });
    const wave2Prompt = buildOrchestratorWavePrompt({
      blueprint,
      config,
      objective: "Generate and upscale a laboratory icon",
      waveNumber: 2,
      maxWaves: 2,
      waves: [],
      blackboard: [a1Visual],
      workspaceSnapshot: null,
      threadContext: null,
      hasVerified: false,
    });
    assert.doesNotMatch(wave2Prompt, /action:\s*"verify"/i, "pipeline-verify with verificationPolicy=off must not prompt verify");

    const upscalerFirst = parseWaveDecision(
      JSON.stringify({
        thought: "Skip straight to upscaler",
        action: "dispatch",
        waveGoal: "Upscale icon",
        dispatches: [
          {
            agentKey: "exec_2",
            taskTitle: "Upscale",
            instructions: "Enhance the upstream concept image 2x",
            mode: "visual",
            dependsOnArtifacts: [],
          },
        ],
      }),
      { executors: blueprint.executors, knownArtifactIds: new Set(), workspaceAccess: "read-only" },
    );
    assert.equal(upscalerFirst.ok, false);
    if (!upscalerFirst.ok) {
      assert.match(upscalerFirst.reason, /exec_1.*SENSENOVA/i);
    }

    const upscalerChained = parseWaveDecision(
      JSON.stringify({
        thought: "Upscale A1",
        action: "dispatch",
        waveGoal: "Upscale A1",
        dispatches: [
          {
            agentKey: "exec_2",
            taskTitle: "Upscale",
            instructions: "Perform 2x super-resolution on A1",
            mode: "visual",
            dependsOnArtifacts: ["A1"],
          },
        ],
      }),
      { executors: blueprint.executors, knownArtifactIds: new Set(["A1"]), workspaceAccess: "read-only" },
    );
    assert.equal(upscalerChained.ok, true);

    const upscalerWorkspaceFile = parseWaveDecision(
      JSON.stringify({
        thought: "Upscale local png",
        action: "dispatch",
        waveGoal: "Upscale png",
        dispatches: [
          {
            agentKey: "exec_2",
            taskTitle: "Upscale",
            instructions: "Upscale assets/icon.png 2x",
            mode: "visual",
            dependsOnArtifacts: [],
          },
        ],
      }),
      { executors: blueprint.executors, knownArtifactIds: new Set(), workspaceAccess: "read-only" },
    );
    assert.equal(upscalerWorkspaceFile.ok, true);

    const dispatchedInWave1: string[] = [];
    const dispatchedInWave2: string[] = [];
    const fallbackOutcome = await runOrchestratorEngine(
      {
        runId: "vis-fallback-1",
        sessionId: "sess-vis-1",
        prompt: "Create emerald lab icon",
        config,
        blueprint,
        workspaceSnapshot: null,
        threadContext: null,
        hasWorkspace: false,
        createdAt: new Date().toISOString(),
        stopWritesSynthesis: false,
      },
      {
        now: () => Date.now(),
        onUpdate: () => {},
        onCheckpoint: async () => {},
        callOrchestrator: async (req) => {
          if (req.kind === "plan") {
            return { text: "not valid json", usage: null };
          }
          return { text: "Done", usage: null };
        },
        runExecutor: async (req) => {
          if (req.wave === 1) dispatchedInWave1.push(req.executor.modelId);
          else if (req.wave === 2) dispatchedInWave2.push(req.executor.modelId);
          return {
            status: "completed",
            text: "![Icon](/api/mesh/media/concept.png)\n\nConfidence: high",
            mediaMarkdown: ["![Icon](/api/mesh/media/concept.png)"],
            usage: null,
            toolCalls: 1,
            error: null,
          };
        },
      },
      new AbortController().signal,
    );
    assert.deepEqual(dispatchedInWave1, ["sensenova-u1.6"], "Wave 1 fallback must exclude pure upscaler when generator exists");
    assert.equal(fallbackOutcome.view.waves[0]?.dispatches.length, 1);
    assert.deepEqual(
      dispatchedInWave2,
      ["kandinsky-imagesr"],
      "Wave 2 participation fallback chains pure upscaler once Wave 1 produces visual media",
    );
  });
});

describe("AncillaStore orchestrator_runs persistence & cascade", () => {
  it("persists, queries, updates, lists running runs, and cascades on deleteSession", () => {
    const dir = mkdtempSync(join(tmpdir(), "ancilla-orch-store-"));
    const store = new AncillaStore(join(dir, "ancilla.db"));
    try {
      const now = new Date().toISOString();
      const proj = store.upsertProject("/tmp/proj");
      store.recordSession({
        id: "s-orch-1",
        projectId: proj.id,
        origin: "ancilla",
      });

      const catalog = buildWorkstationCatalog();
      const config = normalizeOrchestratorConfig(
        {
          orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
          executors: [{ providerId: "codex", accountId: null, modelId: "gpt-6.2-astra" }],
        },
        true,
      );
      const blueprint = compileTeamBlueprint({
        orchestrator: config.orchestrator,
        executors: config.executors,
        catalog,
      });

      const view: OrchestratorRunView = {
        runId: "orch-run-1",
        sessionId: "s-orch-1",
        status: "running",
        phase: "planning",
        prompt: "Build feature X",
        wave: 1,
        maxWaves: 4,
        blueprint,
        config,
        waves: [],
        blackboard: [],
        synergiesTriggered: [],
        synthesis: null,
        synthesisPath: null,
        failure: null,
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
        createdAt: now,
        startedAt: now,
        endedAt: null,
      };

      store.createOrchestratorRun({
        id: view.runId,
        commandId: "cmd-1",
        sessionId: view.sessionId,
        prompt: view.prompt,
        config,
        blueprint,
        state: view,
        createdAt: now,
      });

      assert.equal(store.getOrchestratorRun("orch-run-1")?.prompt, "Build feature X");
      assert.equal(store.getOrchestratorRunByCommand("cmd-1")?.id, "orch-run-1");
      assert.equal(store.listOrchestratorRuns("s-orch-1").length, 1);
      assert.equal(store.listRunningOrchestratorRuns().length, 1);

      store.updateOrchestratorRun("orch-run-1", {
        status: "completed",
        synthesis: "Done!",
        endedAt: now,
        state: { ...view, status: "completed", phase: "done", synthesis: "Done!", endedAt: now },
      });
      assert.equal(store.getOrchestratorRun("orch-run-1")?.status, "completed");
      assert.equal(store.listRunningOrchestratorRuns().length, 0);

      // Cascade delete when thread is deleted
      store.deleteSession("s-orch-1");
      assert.equal(store.getOrchestratorRun("orch-run-1"), null);
      assert.equal(store.listOrchestratorRuns("s-orch-1").length, 0);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("emergent convergence, closed-loop refine/debate, serial stall recovery & partial salvage", () => {
  it("parses multi-JSON outputs with trailing comments/commas, infers actions, and parses checklist/hypotheses/perspective", () => {
    const catalog = buildWorkstationCatalog();
    const blueprint = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
      executors: [
        { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra" },
        { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" },
      ],
      catalog,
      strategy: "emergent-convergence",
    });

    const raw = [
      "Debug note: earlier object { \"ignored\": true } should not shadow the real plan.",
      "{",
      "  // trailing comments and commas should be tolerated",
      "  \"thought\": \"Close the loop on contradiction in A1\",",
      "  \"action\": \"refine\",",
      "  \"waveGoal\": \"Resolve verification issues\",",
      "  \"dispatches\": [",
      "    {",
      "      \"agentKey\": \"exec_1\",",
      "      \"taskTitle\": \"Repair auth boundary\",",
      "      \"perspective\": \"Reflexive Repair Engineer\",",
      "      \"instructions\": \"Fix the issue flagged in A2\",",
      "      \"dependsOnArtifacts\": [\"A1\", \"A2\"],",
      "    },",
      "  ],",
      "  \"missionChecklist\": [{ \"id\": \"M1\", \"label\": \"Fix auth bug\", \"status\": \"in-progress\", \"evidenceArtifactIds\": [\"A1\"] }],",
      "  \"hypotheses\": [{ \"id\": \"H1\", \"statement\": \"Clock skew causes replay\", \"status\": \"corroborated\", \"supportingArtifacts\": [\"A2\"] }],",
      "}",
    ].join("\n");

    const parsed = parseWaveDecision(raw, {
      executors: blueprint.executors,
      knownArtifactIds: new Set(["A1", "A2"]),
      workspaceAccess: "workspace-write",
    });
    assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.reason);
    if (!parsed.ok) return;
    assert.equal(parsed.value.action, "refine");
    assert.equal(parsed.value.dispatches[0]?.perspective, "Reflexive Repair Engineer");
    assert.equal(parsed.value.missionChecklist?.[0]?.id, "M1");
    assert.equal(parsed.value.hypotheses?.[0]?.status, "corroborated");

    // Empty Blackboard must reject refine and debate
    const rejected = parseWaveDecision(raw, {
      executors: blueprint.executors,
      knownArtifactIds: new Set(),
      workspaceAccess: "workspace-write",
    });
    assert.equal(rejected.ok, false);

    // Omitting action with valid dispatches infers "dispatch"
    const inferred = parseWaveDecision(
      JSON.stringify({
        thought: "Implicit dispatch",
        waveGoal: "Run",
        dispatches: [{ agentKey: "exec_1", taskTitle: "Inspect", instructions: "Inspect repo" }],
      }),
      {
        executors: blueprint.executors,
        knownArtifactIds: new Set(),
        workspaceAccess: "read-only",
      },
    );
    assert.equal(inferred.ok, true);
    if (inferred.ok) assert.equal(inferred.value.action, "dispatch");
  });

  it("auto-triggers closed-loop dialectical debate on contradicted verdicts and updates convergence metrics", async () => {
    const catalog = buildWorkstationCatalog();
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [
          { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "read-only" },
        ],
        strategy: "emergent-convergence",
        verificationPolicy: "strict",
        workspaceAccess: "read-only",
        maxWaves: 6,
      },
      true,
    );
    assert.equal(config.strategy, "emergent-convergence");
    assert.equal(config.maxWaves, 6);

    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog,
      hardware: HARDWARE_2X4090,
      strategy: config.strategy,
      workspaceAccess: config.workspaceAccess,
    });
    assert.ok(blueprint.synergies.some((s) => s.kind === "iterative-reflexion-loop"));
    assert.ok(blueprint.synergies.some((s) => s.kind === "dialectical-debate"));
    assert.ok(blueprint.synergies.some((s) => s.kind === "recursive-refinement"));

    let planCount = 0;
    const outcome = await runOrchestratorEngine(
      {
        runId: "run-emergent-debate",
        sessionId: "sess-em",
        prompt: "Verify whether all images in Rosalva were inspected",
        config,
        blueprint,
        workspaceSnapshot: "Image directories: ./ (12), sub/ (8)",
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
          if (req.kind === "plan") {
            planCount += 1;
            if (planCount === 1) {
              return {
                text: JSON.stringify({
                  thought: "Start empirical check.",
                  action: "dispatch",
                  waveGoal: "Empirical scan",
                  dispatches: [
                    {
                      agentKey: blueprint.executors[0]!.agentKey,
                      taskTitle: "Inspect images",
                      perspective: "Empirical Investigator",
                      instructions: "Count and inspect workspace images.",
                      mode: "read-only",
                    },
                  ],
                  missionChecklist: [{ id: "M1", label: "Inspect all image folders", status: "in-progress" }],
                }),
                usage: null,
              };
            }
            // Attempt to synthesize early — engine must enforce Wave 2 verify AND Wave 3 debate after contradiction!
            return {
              text: JSON.stringify({
                thought: "Try synthesizing.",
                action: "synthesize",
                waveGoal: "Done",
                dispatches: [],
                missionChecklist: [{ id: "M1", label: "Inspect all image folders", status: "verified" }],
              }),
              usage: null,
            };
          }
          return { text: "## Emergent Converged Synthesis\nResolved contradiction across sub/ folder.", usage: null };
        },
        runExecutor: async (req) => {
          if (req.wave === 1) {
            return {
              status: "completed",
              text: "### Key Findings\n- Found 12 images in root.\n### Confidence\nhigh",
              usage: null,
              toolCalls: 2,
              error: null,
            };
          }
          if (req.wave === 2) {
            return {
              status: "completed",
              text: "### Summary\nMissed 8 images in sub/ folder!\n### Verdict\ncontradicted\n### Confidence\nhigh",
              usage: null,
              toolCalls: 2,
              error: null,
            };
          }
          if (req.wave === 3) {
            return {
              status: "completed",
              text: "### Key Findings\n- Confirmed all 20 images across root (12) and sub/ (8).\n### Confidence\nhigh",
              usage: null,
              toolCalls: 3,
              error: null,
            };
          }
          return {
            status: "completed",
            text: "### Summary\nIndependently verified reconciled count across root (12) and sub/ (8).\n### Verdict\nverified\n### Confidence\nhigh",
            usage: null,
            toolCalls: 2,
            error: null,
          };
        },
      },
      new AbortController().signal,
    );

    assert.equal(outcome.status, "completed");
    assert.equal(outcome.view.waves.length, 4, "Wave 1 dispatch + Wave 2 verify + Wave 3 auto-debate + Wave 4 fresh re-verify");
    assert.equal(outcome.view.waves[1]?.kind, "verify");
    assert.equal(outcome.view.waves[2]?.kind, "debate");
    assert.equal(outcome.view.waves[3]?.kind, "verify");
    const preReverifyConv = computeConvergenceMetrics({
      ...outcome.view,
      waves: outcome.view.waves.slice(0, 3),
      blackboard: outcome.view.blackboard.filter((a) => a.wave <= 3),
    });
    assert.equal(preReverifyConv.unresolvedContradictions, 1, "unverified debate wave must NOT clear contradiction before fresh verify");
    assert.ok(outcome.view.convergence);
    assert.equal(outcome.view.convergence.unresolvedContradictions, 0, "contradiction must be resolved after Wave 4 fresh re-verify");
    assert.ok(outcome.view.convergence.score >= 70, `expected high convergence score, got ${outcome.view.convergence.score}`);
    assert.ok(outcome.view.synergiesTriggered.includes("Dialectical Multi-Agent Debate"));
    const recomputed = computeConvergenceMetrics(outcome.view);
    assert.equal(recomputed.score, outcome.view.convergence.score);
  });

  it("recovers stalled parallel local executors via serial retry, salvages partial tool work, and never reports phantom W2/6 on Wave-1 failure", async () => {
    const catalog = buildWorkstationCatalog();
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra" },
        executors: [
          { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "read-only" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "read-only" },
        ],
        strategy: "adaptive",
        verificationPolicy: "off",
        workspaceAccess: "read-only",
        maxWaves: 6,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog,
      hardware: HARDWARE_2X4090,
      workspaceAccess: "read-only",
    });

    // Case A: Both fail with stream stall concurrently -> serial recovery succeeds 1-at-a-time
    const attemptsByDispatch = new Map<string, number>();
    let activeSerialCount = 0;
    let maxDuringRetry = 0;
    const recovered = await runOrchestratorEngine(
      {
        runId: "run-serial-recovery",
        sessionId: "sess-rec",
        prompt: "Inspect all images in Rosalva",
        config,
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
          if (req.kind === "plan") {
            // Fail Wave 1 plan to test orthogonal fallback + serial recovery, then synthesize on Wave 2
            if (attemptsByDispatch.size === 0) {
              return { text: "invalid plan to test orthogonal fallback + recovery", usage: null };
            }
            return {
              text: JSON.stringify({
                thought: "Both recovered artifacts complete the mission.",
                action: "synthesize",
                waveGoal: "Synthesize",
                dispatches: [],
              }),
              usage: null,
            };
          }
          return { text: "## Recovered Synthesis\nBoth medgemma passes completed serially.", usage: null };
        },
        runExecutor: async (req) => {
          const n = (attemptsByDispatch.get(req.dispatchId) ?? 0) + 1;
          attemptsByDispatch.set(req.dispatchId, n);
          if (n === 1) {
            return {
              status: "failed",
              text: "",
              usage: null,
              toolCalls: 6,
              error: "other: The model stream stalled without sending data for 60000ms",
            };
          }
          activeSerialCount += 1;
          maxDuringRetry = Math.max(maxDuringRetry, activeSerialCount);
          await new Promise((r) => setTimeout(r, 15));
          activeSerialCount -= 1;
          return {
            status: "completed",
            text: `### Key Findings\n- Recovered findings for ${req.executor.callsign}\n### Confidence\nhigh`,
            usage: null,
            toolCalls: 7,
            error: null,
          };
        },
      },
      new AbortController().signal,
    );

    assert.equal(recovered.status, "completed");
    assert.equal(maxDuringRetry, 1, "serial retry must run failed dispatches 1-at-a-time");
    assert.equal(recovered.view.blackboard.length, 2);
    assert.equal(recovered.view.waves[0]?.dispatches.every((d) => d.retried === true), true);
    // Fallback Wave 1 must assign distinct orthogonal perspectives even for duplicate models
    assert.notEqual(
      recovered.view.waves[0]?.dispatches[0]?.perspective,
      recovered.view.waves[0]?.dispatches[1]?.perspective,
    );

    // Case B: Persistent stall with partial tool trace -> salvaged into partial synthesis instead of losing work
    const salvaged = await runOrchestratorEngine(
      {
        runId: "run-partial-salvage",
        sessionId: "sess-rec",
        prompt: "Inspect all images in Rosalva",
        config: { ...config, maxWaves: 1 },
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
        callOrchestrator: async (req) =>
          req.kind === "plan"
            ? { text: "bad json", usage: null }
            : { text: "## Salvaged Synthesis\nUsed preserved tool trace.", usage: null },
        runExecutor: async () => ({
          status: "failed",
          text: "",
          usage: null,
          toolCalls: 7,
          error: "other: The model stream stalled without sending data for 120000ms",
          toolTrace: ["list_folder: . => 14 images found", "read_image: img_01.png => loaded"],
        }),
      },
      new AbortController().signal,
    );
    assert.equal(salvaged.status, "partial");
    assert.ok(salvaged.view.blackboard.length >= 1, "tool trace must be salvaged onto Blackboard");
    assert.equal(salvaged.view.blackboard[0]?.salvagedPartial, true);

    // Case C: Total Wave 1 failure with zero output -> fails cleanly at W1/6 (never phantom W2/6!)
    const totalFail = await runOrchestratorEngine(
      {
        runId: "run-w1-fail",
        sessionId: "sess-rec",
        prompt: "Inspect all images",
        config,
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
        callOrchestrator: async () => ({ text: "bad json", usage: null }),
        runExecutor: async () => ({
          status: "failed",
          text: "",
          usage: null,
          toolCalls: 0,
          error: "Local GPU offline",
        }),
      },
      new AbortController().signal,
    );
    assert.equal(totalFail.status, "failed");
    assert.equal(totalFail.view.waves.length, 1);
    assert.equal(totalFail.view.wave, 1, "must report wave 1, never phantom W2/6 on empty Blackboard");
  });

  it("includes Emergent Convergence Council in smart presets and supports up to 12 waves", () => {
    const catalog = buildWorkstationCatalog();
    const presets = buildSmartPresets(catalog);
    const emergent = presets.find((p) => p.strategy === "emergent-convergence");
    assert.ok(emergent, "smart presets must include an emergent-convergence council preset");
    const cfg = normalizeOrchestratorConfig(
      { orchestrator: emergent.orchestrator, executors: emergent.executors, strategy: "emergent-convergence", maxWaves: 12 },
      true,
    );
    assert.equal(cfg.maxWaves, 12);
  });

  it("enforces strict JSON schema compliance, recovers Wave 2 artifact refs from prose, engages Convergence Controller on Wave 2 plan failure, and rejects salvagedPartial contradiction resolution", async () => {
    // 1. OpenAI strict:true schema compliance check (every property in every object node is in required[])
    const checkStrict = (node: Record<string, unknown>, path = "$"): string[] => {
      const issues: string[] = [];
      if (node["type"] === "object" && node["properties"] && typeof node["properties"] === "object") {
        const req = new Set(Array.isArray(node["required"]) ? (node["required"] as string[]) : []);
        for (const [k, v] of Object.entries(node["properties"] as Record<string, Record<string, unknown>>)) {
          if (!req.has(k)) issues.push(`${path}.${k}`);
          issues.push(...checkStrict(v, `${path}.${k}`));
        }
      }
      if (node["type"] === "array" && node["items"] && typeof node["items"] === "object") {
        issues.push(...checkStrict(node["items"] as Record<string, unknown>, `${path}[]`));
      }
      return issues;
    };
    assert.deepEqual(checkStrict(ORCHESTRATOR_WAVE_JSON_SCHEMA as unknown as Record<string, unknown>), []);

    const catalog = buildWorkstationCatalog();
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [
          { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", role: "Investigator" },
          { providerId: "api", accountId: "local", modelId: "qwen4", role: "Falsifier" },
        ],
        strategy: "emergent-convergence",
        verificationPolicy: "strict",
        workspaceAccess: "read-only",
        maxWaves: 4,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog,
      hardware: { gpuCount: 2, totalGpuVramMiB: 49_152, gpus: [] },
      strategy: config.strategy,
      workspaceAccess: config.workspaceAccess,
    });

    // 2. Recover artifact IDs mentioned in instructions/labels on action="verify"
    const recoveredVerify = parseWaveDecision(
      JSON.stringify({
        thought: "Cross-check A1",
        action: "verify",
        waveGoal: "Verify A1",
        dispatches: [
          {
            agentKey: "exec_2",
            taskTitle: "Audit Artifact A1",
            instructions: "Independently verify every factual claim in A1.",
            dependsOnArtifacts: [],
            verifyArtifactId: null,
          },
        ],
      }),
      { executors: blueprint.executors, knownArtifactIds: new Set(["A1", "A2"]), workspaceAccess: "read-only" },
    );
    assert.equal(recoveredVerify.ok, true);
    if (recoveredVerify.ok) {
      assert.equal(recoveredVerify.value.dispatches[0]?.verifyArtifactId, "A1");
      assert.deepEqual(recoveredVerify.value.dispatches[0]?.dependsOnArtifacts, ["A1"]);
    }

    // 3. Wave 2 planning failure triggers deterministic Verification via Convergence Controller instead of aborting after Wave 1
    let planWave = 0;
    const outcome = await runOrchestratorEngine(
      {
        runId: "run-w2-recovery",
        sessionId: "sess-w2",
        prompt: "Audit image access and verify findings.",
        config,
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
          if (req.kind === "plan") {
            planWave += 1;
            if (planWave === 1) {
              return {
                text: JSON.stringify({
                  thought: "Wave 1 exploration",
                  action: "dispatch",
                  waveGoal: "Explore",
                  dispatches: [
                    { agentKey: "exec_1", taskTitle: "Inspect", instructions: "Inspect all files", mode: "read-only", dependsOnArtifacts: [], verifyArtifactId: null },
                  ],
                }),
                usage: null,
              };
            }
            if (planWave <= 3) {
              // Fail Wave 2 planning + retry! Convergence Controller must step in with deterministic verify wave.
              return { text: "not valid json at all", usage: null };
            }
            return {
              text: JSON.stringify({
                thought: "Verified and ready.",
                action: "synthesize",
                waveGoal: "Synthesize",
                dispatches: [],
              }),
              usage: null,
            };
          }
          // Synthesis omits visual media -> engine must preserve Blackboard mediaMarkdown automatically
          assert.ok(req.prompt.includes("Certainty-Weighted Epistemic Evidence Ranking"));
          return { text: "## Emergent Answer\nAll claims verified.", usage: null };
        },
        runExecutor: async (req) => {
          if (req.wave === 1) {
            return {
              status: "completed",
              text: "### Key Findings\n- Found 5 images.\n### Confidence\nhigh",
              mediaMarkdown: ["![Preview](/api/mesh/media/preview.png)"],
              usage: null,
              toolCalls: 4,
              error: null,
            };
          }
          return {
            status: "completed",
            text: "### Verdict\nverified\n### Key Findings\n- Independently confirmed all 5 images.\n### Confidence\nhigh",
            usage: null,
            toolCalls: 2,
            error: null,
          };
        },
      },
      new AbortController().signal,
    );
    assert.equal(outcome.status, "completed");
    assert.equal(outcome.view.waves.length, 2, "Convergence Controller must execute deterministic Wave 2 verify after Wave 2 JSON failure");
    assert.equal(outcome.view.waves[1]?.kind, "verify");
    assert.ok(outcome.synthesis?.includes("![Preview](/api/mesh/media/preview.png)"), "missing Blackboard mediaMarkdown must be preserved in final synthesis");

    // 4. salvagedPartial refine artifact must NEVER resolve an unresolved contradiction, and computeArtifactWeights ranks verified > salvaged
    const mockView: OrchestratorRunView = {
      ...outcome.view,
      waves: [
        {
          wave: 1,
          kind: "dispatch",
          goal: "W1",
          orchestratorThought: "",
          startedAt: "",
          endedAt: "",
          dispatches: [{ ...outcome.view.waves[0]!.dispatches[0]!, artifactId: "A1", toolCalls: 5 }],
        },
        {
          wave: 2,
          kind: "verify",
          goal: "W2",
          orchestratorThought: "",
          startedAt: "",
          endedAt: "",
          dispatches: [{ ...outcome.view.waves[1]!.dispatches[0]!, artifactId: "A2", verifyArtifactId: "A1", dependsOnArtifacts: ["A1"], toolCalls: 3 }],
        },
        {
          wave: 3,
          kind: "refine",
          goal: "W3",
          orchestratorThought: "",
          startedAt: "",
          endedAt: "",
          dispatches: [{ ...outcome.view.waves[0]!.dispatches[0]!, dispatchId: "d3", wave: 3, artifactId: "A3", dependsOnArtifacts: ["A1", "A2"], toolCalls: 1 }],
        },
      ],
      blackboard: [
        { ...outcome.view.blackboard[0]!, artifactId: "A1", wave: 1, verdict: null, verifiedArtifactId: null },
        { ...outcome.view.blackboard[1]!, artifactId: "A2", wave: 2, verdict: "contradicted", verifiedArtifactId: "A1" },
        { ...outcome.view.blackboard[0]!, artifactId: "A3", wave: 3, verdict: null, verifiedArtifactId: null, salvagedPartial: true, confidence: "low" },
      ],
    };
    const convWithSalvage = computeConvergenceMetrics(mockView);
    assert.equal(convWithSalvage.unresolvedContradictions, 1, "salvagedPartial refine must NOT clear unresolvedContradictions");
    const weights = computeArtifactWeights(mockView);
    const salvagedWeight = weights.find((w) => w.artifactId === "A3")!.weight;
    assert.ok(salvagedWeight < 0.5, `salvagedPartial artifact weight must be heavily downweighted, got ${salvagedWeight}`);
  });

  it("serializes same-local-model vision/single-slot dispatches (2x medgemma) without blocking cloud or distinct cohosted local peers", async () => {
    const baseCatalog = buildWorkstationCatalog();
    // Add a text-only multi-slot local model and a single-slot transformers local model for slot-cap verification
    const textMultiSlot: OrchestratorCatalogEntry = {
      refKey: makeModelRefKey("api", "api-mesh-local", "llama3-8b-text"),
      providerId: "api",
      providerDisplayName: "API / Local",
      accountId: "api-mesh-local",
      accountLabel: "Local GPU",
      modelId: "llama3-8b-text",
      canonicalId: "llama3-8b-text",
      displayLabel: "Llama 3 8B",
      description: "Local 8B text model",
      locality: "local",
      available: true,
      unavailableReason: null,
      isCanonicalDuplicate: false,
      aliasFor: null,
      profile: inferAgentCapabilityProfile({
        providerId: "api",
        modelId: "llama3-8b-text",
        locality: "local",
        hasVision: false,
        estimatedVramMiB: 6_000,
        parallelSlots: 2,
      }),
    };
    const singleSlotLocal: OrchestratorCatalogEntry = {
      ...textMultiSlot,
      refKey: makeModelRefKey("api", "api-mesh-local", "single-slot-local"),
      modelId: "single-slot-local",
      canonicalId: "single-slot-local",
      displayLabel: "Single-Slot Local",
      profile: inferAgentCapabilityProfile({
        providerId: "api",
        modelId: "single-slot-local",
        locality: "local",
        hasVision: false,
        estimatedVramMiB: 6_000,
        parallelSlots: 1,
      }),
    };
    const catalog = [...baseCatalog, textMultiSlot, singleSlotLocal];

    // 1. Screenshot 2 topology: Cloud Lead + 2x local medgemma (vision) + 1 cloud peer, maxParallel=2
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra" },
        executors: [
          { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "read-only" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "read-only" },
          { providerId: "claude", accountId: null, modelId: "claude-sonnet-4-6", executionMode: "read-only" },
        ],
        strategy: "adaptive",
        verificationPolicy: "off",
        workspaceAccess: "read-only",
        maxWaves: 1,
        maxParallel: 3,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog,
      hardware: HARDWARE_2X4090,
      workspaceAccess: "read-only",
    });
    assert.equal(blueprint.gpuSchedule.localBatchingActive, false, "single local weight group does not trigger weight-swap batching");
    assert.equal(blueprint.gpuSchedule.cohostGroups.length, 1);
    assert.equal(blueprint.gpuSchedule.cohostGroups[0]?.maxGroupParallel, 1, "shared local vision model must cap same-model concurrency to 1");
    assert.match(blueprint.gpuSchedule.cohostGroups[0]?.serializationReason ?? "", /vision/i);

    // Verify multi-slot text-only vs single-slot local cap inference
    const bpMultiSlot = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: [
        { providerId: "api", accountId: "api-mesh-local", modelId: "llama3-8b-text" },
        { providerId: "api", accountId: "api-mesh-local", modelId: "llama3-8b-text" },
      ],
      catalog,
      hardware: HARDWARE_2X4090,
    });
    assert.equal(bpMultiSlot.gpuSchedule.cohostGroups[0]?.maxGroupParallel, 2, "text-only local model with 2 parallelSlots allows 2 concurrent dispatches");

    const bpSingleSlot = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: [
        { providerId: "api", accountId: "api-mesh-local", modelId: "single-slot-local" },
        { providerId: "api", accountId: "api-mesh-local", modelId: "single-slot-local" },
      ],
      catalog,
      hardware: HARDWARE_2X4090,
    });
    assert.equal(bpSingleSlot.gpuSchedule.cohostGroups[0]?.maxGroupParallel, 1, "single-slot local runtime must cap concurrency to 1");

    // Execute Wave 1 with [MEDGEMMA, MEDGEMMA-2, SONNET] and maxParallel=2:
    // MEDGEMMA & MEDGEMMA-2 must NEVER overlap, while SONNET must overlap MEDGEMMA (zero head-of-line blocking!).
    let activeMedgemma = 0;
    let maxMedgemma = 0;
    let cloudOverlappedMedgemma = false;
    let sawWaitingForSlotActivity = false;

    const outcome = await runOrchestratorEngine(
      {
        runId: "run-same-model-slot-cap",
        sessionId: "sess-slot",
        prompt: "Inspect all project images cleanly without GPU stall",
        config,
        blueprint,
        workspaceSnapshot: null,
        threadContext: null,
        hasWorkspace: true,
        createdAt: new Date().toISOString(),
        stopWritesSynthesis: true,
      },
      {
        now: () => Date.now(),
        onUpdate: (v) => {
          if (v.waves[0]?.dispatches.some((d) => d.activity === "Waiting for local GPU slot")) {
            sawWaitingForSlotActivity = true;
          }
        },
        onCheckpoint: async () => {},
        callOrchestrator: async (req) => {
          if (req.kind === "plan") {
            return {
              text: JSON.stringify({
                thought: "Dispatch 2x medgemma + sonnet.",
                action: "dispatch",
                waveGoal: "Multimodal inspection",
                dispatches: blueprint.executors.map((e, i) => ({
                  agentKey: e.agentKey,
                  taskTitle: `Inspect ${i + 1}`,
                  instructions: "Inspect images",
                  mode: "read-only",
                })),
              }),
              usage: null,
            };
          }
          return { text: "## Synthesis\nAll images inspected cleanly.", usage: null };
        },
        runExecutor: async (req) => {
          if (req.executor.modelId === "medgemma") {
            activeMedgemma += 1;
            maxMedgemma = Math.max(maxMedgemma, activeMedgemma);
            await new Promise((r) => setTimeout(r, 35));
            activeMedgemma -= 1;
          } else {
            await new Promise((r) => setTimeout(r, 12));
            if (activeMedgemma > 0) cloudOverlappedMedgemma = true;
          }
          return { status: "completed", text: `Findings from ${req.executor.callsign}`, usage: null, toolCalls: 3, error: null };
        },
      },
      new AbortController().signal,
    );

    assert.equal(outcome.status, "completed");
    assert.equal(outcome.view.blackboard.length, 3, "all 3 executors (2x medgemma + sonnet) must complete");
    assert.equal(maxMedgemma, 1, "2x medgemma must NEVER run concurrently against the same local vision backend");
    assert.equal(cloudOverlappedMedgemma, true, "cloud executor must run concurrently with first medgemma without head-of-line blocking");
    assert.equal(sawWaitingForSlotActivity, true, "queued duplicate local executor should surface 'Waiting for local GPU slot' activity");

    // 2. Aborting while second same-model executor waits for GPU slot cleanly cancels it
    const abortCtrl = new AbortController();
    const abortedOutcome = await runOrchestratorEngine(
      {
        runId: "run-slot-abort",
        sessionId: "sess-slot-abort",
        prompt: "Abort during local slot wait",
        config: {
          ...config,
          executors: config.executors.slice(0, 2),
        },
        blueprint: compileTeamBlueprint({
          orchestrator: config.orchestrator,
          executors: config.executors.slice(0, 2),
          catalog,
          hardware: HARDWARE_2X4090,
          workspaceAccess: "read-only",
        }),
        workspaceSnapshot: null,
        threadContext: null,
        hasWorkspace: true,
        createdAt: new Date().toISOString(),
        stopWritesSynthesis: false,
      },
      {
        now: () => Date.now(),
        onUpdate: () => {},
        onCheckpoint: async () => {},
        callOrchestrator: async () => ({
          text: JSON.stringify({
            thought: "Dispatch 2x medgemma.",
            action: "dispatch",
            waveGoal: "Wait abort test",
            dispatches: [
              { agentKey: "exec_1", taskTitle: "First", instructions: "First", mode: "read-only" },
              { agentKey: "exec_2", taskTitle: "Second", instructions: "Second", mode: "read-only" },
            ],
          }),
          usage: null,
        }),
        runExecutor: async () => {
          abortCtrl.abort();
          return { status: "cancelled", text: "", usage: null, toolCalls: 0, error: "aborted" };
        },
      },
      abortCtrl.signal,
    );
    assert.equal(abortedOutcome.status, "cancelled");
    assert.equal(
      abortedOutcome.view.waves[0]?.dispatches.every((d) => d.status === "cancelled"),
      true,
      "queued same-model peer must be marked cancelled when aborted during local GPU slot wait",
    );
  });

  it("serializes same-model tailnet peer vision executors without blocking local/cloud lanes, and never penalizes verifier artifacts in computeArtifactWeights", async () => {
    const tailnetCatalog: OrchestratorCatalogEntry[] = [
      ...buildWorkstationCatalog(),
      makeCatalogEntry({
        providerId: "api",
        providerDisplayName: "API",
        accountId: "api-mesh-calderon-workstation",
        accountLabel: "calderon-workstation",
        modelId: "medgemma",
        displayLabel: "medgemma",
        locality: "tailnet",
        hasVision: true,
        supportsTools: true,
      }),
    ];

    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra" },
        executors: [
          { providerId: "api", accountId: "api-mesh-calderon-workstation", modelId: "medgemma", executionMode: "read-only" },
          { providerId: "api", accountId: "api-mesh-calderon-workstation", modelId: "medgemma", executionMode: "read-only" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "read-only" },
        ],
        strategy: "emergent-convergence",
        verificationPolicy: "off",
        workspaceAccess: "read-only",
        maxWaves: 1,
        maxParallel: 3,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog: tailnetCatalog,
      hardware: HARDWARE_2X4090,
      workspaceAccess: "read-only",
    });

    assert.equal(blueprint.gpuSchedule.localBatchingActive, false, "remote tailnet peer must not trigger host-local VRAM batching against local qwen4");
    const tailnetGroup = blueprint.gpuSchedule.cohostGroups.find((g) => g.canonicalModelId.toLowerCase() === "medgemma");
    assert.ok(tailnetGroup, "tailnet 2x medgemma must form a concurrency-bounded schedule group");
    assert.equal(tailnetGroup.agentKeys.length, 2);
    assert.equal(tailnetGroup.maxGroupParallel, 1, "shared tailnet vision model must cap same-model concurrency to 1");
    assert.match(tailnetGroup.serializationReason ?? "", /vision/i);

    let activeTailnet = 0;
    let maxTailnet = 0;
    let localOverlappedTailnet = false;
    const outcome = await runOrchestratorEngine(
      {
        runId: "run-tailnet-slot-cap",
        sessionId: "sess-tailnet",
        prompt: "Inspect Rosalva images over Tailscale without colliding on calderon-workstation",
        config,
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
          if (req.kind === "plan") {
            return {
              text: JSON.stringify({
                thought: "Dispatch 2x tailnet medgemma + local qwen4.",
                action: "dispatch",
                waveGoal: "Tailnet + local execution",
                dispatches: blueprint.executors.map((e, i) => ({
                  agentKey: e.agentKey,
                  taskTitle: `Inspect ${i + 1}`,
                  instructions: "Inspect images",
                  mode: "read-only",
                })),
              }),
              usage: null,
            };
          }
          return { text: "## Synthesis\nCompleted across tailnet and local peers.", usage: null };
        },
        runExecutor: async (req) => {
          if (req.executor.locality === "tailnet") {
            activeTailnet += 1;
            maxTailnet = Math.max(maxTailnet, activeTailnet);
            await new Promise((r) => setTimeout(r, 35));
            activeTailnet -= 1;
          } else {
            await new Promise((r) => setTimeout(r, 12));
            if (activeTailnet > 0) localOverlappedTailnet = true;
          }
          return { status: "completed", text: `Done ${req.executor.callsign}`, usage: null, toolCalls: 2, error: null };
        },
      },
      new AbortController().signal,
    );
    assert.equal(outcome.status, "completed");
    assert.equal(maxTailnet, 1, "2x tailnet medgemma on same peer must serialize cleanly");
    assert.equal(localOverlappedTailnet, true, "local qwen4 must run concurrently with tailnet medgemma");

    // Verify computeArtifactWeights never penalizes a verifier artifact for issuing a "contradicted" verdict against another artifact
    const weights = computeArtifactWeights({
      waves: [],
      blackboard: [
        {
          artifactId: "A1",
          wave: 1,
          dispatchId: "d1",
          agentKey: "exec_1",
          callsign: "BUILDER",
          providerId: "api",
          modelId: "qwen4",
          displayLabel: "builder",
          role: "Builder",
          mode: "read-only",
          taskTitle: "Initial draft",
          summary: "Draft",
          content: "Claimed X=1",
          keyFindings: [],
          filesModified: [],
          mediaMarkdown: [],
          uncertainties: [],
          confidence: "high",
          verdict: null,
          verifiedArtifactId: null,
          createdAt: "2026-01-01T00:00:00Z",
        },
        {
          artifactId: "A2",
          wave: 2,
          dispatchId: "d2",
          agentKey: "exec_2",
          callsign: "VERIFIER",
          providerId: "claude",
          modelId: "claude-sonnet-4-6",
          displayLabel: "verifier",
          role: "Verifier",
          mode: "read-only",
          taskTitle: "Audit A1",
          summary: "Caught error",
          content: "X is actually 2. Verdict: contradicted.",
          keyFindings: [],
          filesModified: [],
          mediaMarkdown: [],
          uncertainties: [],
          confidence: "high",
          verdict: "contradicted",
          verifiedArtifactId: "A1",
          createdAt: "2026-01-01T00:00:01Z",
        },
      ],
    });
    const wA1 = weights.find((w) => w.artifactId === "A1")!;
    const wA2 = weights.find((w) => w.artifactId === "A2")!;
    assert.ok(wA2.weight > wA1.weight * 2, `verifier A2 (${wA2.weight}) must strongly outrank contradicted target A1 (${wA1.weight})`);
    assert.ok(wA1.reasons.includes("contradicted"));
    assert.ok(!wA2.reasons.includes("contradicted"), "verifier A2 must not be penalized as contradicted");
    assert.ok(wA2.reasons.includes("audit:contradicted"));
  });
});

describe("CALM-V Phase 1 orchestrator correctness & verdict parsing", () => {
  it("extractVerdict handles JSON verdicts, negated/resolved prose, and defaults ambiguous prose conservatively to issues-found", () => {
    assert.equal(extractVerdict("Verdict: verified", false), null);

    // Raw & fenced JSON verdicts take top precedence
    assert.equal(extractVerdict('{"verdict":"verified"}', true), "verified");
    assert.equal(extractVerdict('Notes before.\n```json\n{"verdict": "contradicted"}\n```', true), "contradicted");
    assert.equal(extractVerdict('```json\n{"verdict": "issues_found"}\n```', true), "issues-found");

    // Inline and heading markers
    assert.equal(extractVerdict("**Verdict:** passed", true), "verified");
    assert.equal(extractVerdict("### Verdict\nissues-found\nDetails follow.", true), "issues-found");

    // Negated & resolved phrases do not false-trigger "contradicted" / "issues-found"
    assert.equal(extractVerdict("No contradictions or incorrect claims found in A1.", true), "verified");
    assert.equal(extractVerdict("Fixed the bug and resolved all issues — all checks passed.", true), "verified");

    // Unnegated critical issue prose triggers contradicted/issues-found
    assert.equal(extractVerdict("Analysis contradicts claim 2 and exposes an incorrect offset.", true), "contradicted");
    assert.equal(extractVerdict("Found an edge case when buffer length is zero.", true), "issues-found");

    // Ambiguous prose without an explicit verdict or clean confirmation defaults conservatively to issues-found
    assert.equal(extractVerdict("Reviewed the module and noted the overall structure.", true), "issues-found");
  });

  it("does not latch hasVerificationWave prematurely when a verification wave fails or only emits salvaged results", async () => {
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "api", accountId: null, modelId: "orchestrator-pro" },
        executors: [
          { agentKey: "exec_1", providerId: "api", accountId: null, modelId: "coder-local", executionMode: "read-only" },
          { agentKey: "exec_2", providerId: "claude", accountId: null, modelId: "claude-opus-4-6", executionMode: "read-only" },
        ],
        strategy: "emergent-convergence",
        verificationPolicy: "strict",
        workspaceAccess: "read-only",
        maxWaves: 6,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog: buildWorkstationCatalog(),
      hardware: HARDWARE_2X4090,
      strategy: config.strategy,
      workspaceAccess: config.workspaceAccess,
    });

    const verifiedTargets: string[] = [];
    let planCall = 0;
    const outcome = await runOrchestratorEngine(
      {
        runId: "run-calm-verify-latch",
        sessionId: "sess-calm-latch",
        prompt: "Inspect modules A and B independently.",
        config,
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
            return { text: "## Verified Synthesis\nCompleted after non-salvaged verification.", usage: null };
          }
          planCall += 1;
          if (planCall === 1) {
            return {
              text: JSON.stringify({
                thought: "Wave 1 parallel inspect",
                action: "dispatch",
                waveGoal: "Inspect A and B",
                dispatches: [
                  { agentKey: "exec_1", taskTitle: "Inspect A", instructions: "Inspect A", mode: "read-only", dependsOnArtifacts: [], verifyArtifactId: null },
                  { agentKey: "exec_2", taskTitle: "Inspect B", instructions: "Inspect B", mode: "read-only", dependsOnArtifacts: [], verifyArtifactId: null },
                ],
              }),
              usage: null,
            };
          }
          if (planCall === 2) {
            return {
              text: JSON.stringify({
                thought: "Attempt verify A1",
                action: "verify",
                waveGoal: "Verify A1",
                dispatches: [
                  { agentKey: "exec_2", taskTitle: "Verify A1", instructions: "Verify A1", mode: "read-only", dependsOnArtifacts: ["A1"], verifyArtifactId: "A1" },
                ],
              }),
              usage: null,
            };
          }
          // Immediately ask to synthesize on Wave 3 despite Wave 2 verifier failure!
          return {
            text: JSON.stringify({
              thought: "Ready to synthesize",
              action: "synthesize",
              waveGoal: "Done",
              dispatches: [],
            }),
            usage: null,
          };
        },
        runExecutor: async (req) => {
          if (req.wave === 2 && req.executor.agentKey === "exec_2") {
            return { status: "failed", text: "", usage: null, toolCalls: 0, error: "verifier stream crashed" };
          }
          if (req.wave >= 3) {
            verifiedTargets.push(req.taskTitle);
            return {
              status: "completed",
              text: "Verdict: verified\n### Key Findings\n- Confirmed.",
              usage: null,
              toolCalls: 1,
              error: null,
            };
          }
          return {
            status: "completed",
            text: `### Key Findings\n- Output from ${req.executor.agentKey}`,
            usage: null,
            toolCalls: 1,
            error: null,
          };
        },
      },
      new AbortController().signal,
    );

    assert.equal(outcome.status, "partial", "failed Wave 2 verifier sets partial status cleanly while still verifying remaining artifact");
    assert.equal(verifiedTargets.length, 1, "failed Wave 2 verify must NOT latch hasVerificationWave; Wave 3 must auto-verify A2");
    assert.ok(outcome.view.blackboard.some((a) => a.wave === 3 && a.verifiedArtifactId === "A2" && a.verdict === "verified"));
  });

  it("refuses unverified refine clearance in findUnresolvedVerifications and forces fresh verification before synthesis", async () => {
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "api", accountId: null, modelId: "orchestrator-pro" },
        executors: [
          { agentKey: "exec_1", providerId: "api", accountId: null, modelId: "coder-local", executionMode: "read-only" },
          { agentKey: "exec_2", providerId: "claude", accountId: null, modelId: "claude-opus-4-6", executionMode: "read-only" },
        ],
        strategy: "emergent-convergence",
        verificationPolicy: "strict",
        workspaceAccess: "read-only",
        maxWaves: 6,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog: buildWorkstationCatalog(),
      hardware: HARDWARE_2X4090,
      strategy: config.strategy,
      workspaceAccess: config.workspaceAccess,
    });

    let planCall = 0;
    const outcome = await runOrchestratorEngine(
      {
        runId: "run-calm-refine-verify",
        sessionId: "sess-calm-refine",
        prompt: "Analyze and verify module invariants.",
        config,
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
            return { text: "## Synthesized After Re-Verification", usage: null };
          }
          planCall += 1;
          if (planCall === 1) {
            return {
              text: JSON.stringify({
                thought: "Wave 1 inspect",
                action: "dispatch",
                waveGoal: "Inspect",
                dispatches: [{ agentKey: "exec_1", taskTitle: "Inspect", instructions: "Inspect", mode: "read-only", dependsOnArtifacts: [], verifyArtifactId: null }],
              }),
              usage: null,
            };
          }
          if (planCall === 2) {
            return {
              text: JSON.stringify({
                thought: "Verify A1",
                action: "verify",
                waveGoal: "Verify",
                dispatches: [{ agentKey: "exec_2", taskTitle: "Audit A1", instructions: "Audit A1", mode: "read-only", dependsOnArtifacts: ["A1"], verifyArtifactId: "A1" }],
              }),
              usage: null,
            };
          }
          if (planCall === 3) {
            return {
              text: JSON.stringify({
                thought: "Refine based on A2 critique",
                action: "refine",
                waveGoal: "Refine",
                dispatches: [{ agentKey: "exec_1", taskTitle: "Refine A1", instructions: "Address A2", mode: "read-only", dependsOnArtifacts: ["A1", "A2"], verifyArtifactId: null }],
              }),
              usage: null,
            };
          }
          return {
            text: JSON.stringify({
              thought: "Attempt early synthesis after unverified refine",
              action: "synthesize",
              waveGoal: "Synthesize",
              dispatches: [],
            }),
            usage: null,
          };
        },
        runExecutor: async (req) => {
          if (req.wave === 2) {
            return {
              status: "completed",
              text: "Verdict: contradicted\n### Key Findings\n- Claim mismatch.",
              usage: null,
              toolCalls: 1,
              error: null,
            };
          }
          if (req.wave === 3) {
            return {
              status: "completed",
              text: "### Key Findings\n- Fixed analysis addressing A2.",
              usage: null,
              toolCalls: 1,
              error: null,
            };
          }
          return {
            status: "completed",
            text: "Verdict: verified\n### Key Findings\n- Refined artifact A3 confirmed.",
            usage: null,
            toolCalls: 1,
            error: null,
          };
        },
      },
      new AbortController().signal,
    );

    assert.equal(outcome.status, "completed");
    assert.ok(outcome.view.blackboard.some((a) => a.wave === 4 && a.verdict === "verified"), "must force Wave 4 verification of refined artifact before synthesis");
    assert.equal(outcome.view.convergence?.unresolvedContradictions, 0);
  });

  it("Partial Salvage evaluates commit admission, preserves filesRead, labels preparation hedges, and detects file conflicts; stream bursts coalesce with zero lingering timers", async () => {
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "api", accountId: null, modelId: "orchestrator-pro" },
        executors: [
          { agentKey: "exec_1", providerId: "api", accountId: null, modelId: "coder-local", executionMode: "workspace-write" },
          { agentKey: "exec_2", providerId: "claude", accountId: null, modelId: "claude-opus-4-6", executionMode: "workspace-write" },
        ],
        strategy: "repair-aware",
        verificationPolicy: "off",
        workspaceAccess: "workspace-write",
        maxWaves: 3,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog: buildWorkstationCatalog(),
      hardware: HARDWARE_2X4090,
      strategy: config.strategy,
      workspaceAccess: config.workspaceAccess,
    });

    const listeners = new Set<(ev: any) => void>();
    const updates: number[] = [];
    let burstEmits = 0;
    let tickMs = 1_700_000_000_000;
    let planCall = 0;

    const outcome = await runOrchestratorEngine(
      {
        runId: "run-calm-salvage-throttle",
        sessionId: "sess-calm-salvage",
        prompt: "Investigate shared file and verify stream throttling.",
        config,
        blueprint,
        workspaceSnapshot: null,
        threadContext: null,
        hasWorkspace: true,
        createdAt: new Date(tickMs).toISOString(),
        stopWritesSynthesis: true,
      },
      {
        now: () => {
          tickMs += 2;
          return tickMs;
        },
        onUpdate: () => {
          updates.push(Date.now());
        },
        onCheckpoint: async () => {},
        changeSource: {
          subscribe: (fn) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
          drainPending: () => [],
        },
        callOrchestrator: async (req) => {
          if (req.kind === "synthesize") {
            return { text: "## Final Salvage Report", usage: null };
          }
          planCall += 1;
          if (planCall === 1) {
            return {
              text: JSON.stringify({
                thought: "Run hedge read-only plus primary write",
                action: "hedge",
                waveGoal: "Probe and hedge",
                dispatches: [
                  { agentKey: "exec_1", taskTitle: "Hedge reader", instructions: "Read shared file", mode: "read-only", dependsOnArtifacts: [], verifyArtifactId: null },
                  { agentKey: "exec_2", taskTitle: "Primary writer", instructions: "Write blocked file", mode: "workspace-write", dependsOnArtifacts: [], verifyArtifactId: null },
                ],
              }),
              usage: null,
            };
          }
          return {
            text: JSON.stringify({ thought: "Synthesize salvaged work", action: "synthesize", waveGoal: "Done", dispatches: [] }),
            usage: null,
          };
        },
        runExecutor: async (req) => {
          if (req.wave > 1) {
            return {
              status: "completed",
              text: "### Key Findings\n- Completed read-only recovery under latest epoch.",
              usage: null,
              toolCalls: 1,
              error: null,
            };
          }
          if (req.executor.agentKey === "exec_1") {
            const beforeBurst = updates.length;
            for (let i = 0; i < 10; i += 1) {
              req.onProgress?.({
                activity: `Step ${i}`,
                preview: `partial obs ${i}`,
                toolCalls: i + 1,
              });
            }
            burstEmits = updates.length - beforeBurst;
            // Wait until exec_2 finishes its failed turn before revoking permissions so exec_2 reaches
            // post-wave Partial Salvage (abortedStale === false) and is rejected by evaluateCommitAdmission.
            await new Promise((r) => setTimeout(r, 25));
            for (const cb of listeners) {
              cb({
                eventId: "perm-downgrade-1",
                kind: "permission",
                premiseId: "perm:workspace",
                action: "revoke",
                summary: "Downgraded workspace to read-only",
                newWorkspaceAccess: "read-only",
                timestamp: new Date(tickMs).toISOString(),
              });
            }
            return {
              status: "failed",
              text: "",
              partialText: "Observed shared constant in src/shared.ts during read-only inspection pass.",
              filesRead: ["src/shared.ts"],
              usage: null,
              toolCalls: 10,
              error: "stream truncated",
            };
          }
          req.onProgress?.({
            activity: "Writing blocked file",
            preview: "Attempted write to src/blocked.ts",
            toolCalls: 1,
          });
          return {
            status: "failed",
            text: "",
            partialText: "Attempted write to src/blocked.ts before stream interruption with partial draft.",
            filesModified: ["src/blocked.ts"],
            usage: null,
            toolCalls: 1,
            error: "stream interrupted",
          };
        },
      },
      new AbortController().signal,
    );

    const salvagedHedge = outcome.view.blackboard.find((a) => a.salvagedPartial && a.filesRead?.includes("src/shared.ts"));
    assert.ok(salvagedHedge, "read-only preparation hedge partial observations with filesRead must be salvaged");
    assert.equal(salvagedHedge.justifications?.[0]?.kind, "anticipatory-hedge");
    assert.equal(
      outcome.view.blackboard.some((a) => a.filesModified.includes("src/blocked.ts")),
      false,
      "evaluateCommitAdmission must reject mutating partial salvage after read-only downgrade",
    );
    assert.ok(outcome.view.resilience?.costBreakdown.staleCommitsBlocked && outcome.view.resilience.costBreakdown.staleCommitsBlocked >= 1);

    // Confirm coalesced stream updates suppressed high-frequency spam and no post-run timer fires
    assert.ok(burstEmits <= 2, `expected 10 rapid onProgress bursts to coalesce (<= 2 emissions), saw ${burstEmits}`);
    const countAfterFinish = updates.length;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(updates.length, countAfterFinish, "clearStreamThrottle must cancel pending throttle timers on finish");
  });

  it("upgrades vision+tools executors from pure-inference to read-only on image tasks and guides read_image usage", async () => {
    const lead = makeCatalogEntry({
      providerId: "codex",
      providerDisplayName: "Codex",
      modelId: "gpt-5.4",
      supportsTools: true,
      contextLimit: 400_000,
    });
    const medgemma = makeCatalogEntry({
      providerId: "api",
      providerDisplayName: "calderon-workstation",
      modelId: "medgemma",
      supportsTools: true,
      hasVision: true,
      contextLimit: 131_072,
    });
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-5.4" },
        executors: [{ agentKey: "exec_1", providerId: "api", accountId: null, modelId: "medgemma", executionMode: "read-only" }],
        strategy: "adaptive",
        executionRegime: "coordinated-team",
        verificationPolicy: "off",
        workspaceAccess: "read-only",
        maxWaves: 2,
        maxParallel: 2,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({
      orchestrator: config.orchestrator,
      executors: config.executors,
      catalog: [lead, medgemma],
      hardware: HARDWARE_2X4090,
      strategy: config.strategy,
      workspaceAccess: config.workspaceAccess,
    });

    const seenExecRequests: ExecutorRunRequest[] = [];
    let leadTurn = 0;
    const nowMs = 1_700_000_000_000;
    const outcome = await runOrchestratorEngine(
      {
        runId: "orch-vision-upgrade-1",
        sessionId: "s-vis",
        prompt: "Inspect the CT scan JPEG slices in the project folder.",
        blueprint,
        hasWorkspace: true,
        config,
        workspaceSnapshot: null,
        threadContext: null,
        createdAt: new Date(nowMs).toISOString(),
        stopWritesSynthesis: true,
      },
      {
        callOrchestrator: async (req) => {
          if (req.kind === "synthesize") {
            return { text: "## Final Report\nVerified.", usage: null };
          }
          leadTurn += 1;
          if (leadTurn === 1) {
            return {
              text: JSON.stringify({
                thought: "Ask MedGemma to analyze slices",
                action: "dispatch",
                waveGoal: "Visual slice review",
                dispatches: [
                  {
                    agentKey: blueprint.executors[0]!.agentKey,
                    taskTitle: "Inspect chest CT slices",
                    instructions: "Check all JPEG slices in series01/",
                    mode: "pure-inference",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "Visual findings",
                  },
                ],
                convergenceAssessment: "Waiting",
              }),
              usage: null,
            };
          }
          return {
            text: JSON.stringify({
              thought: "Synthesize findings",
              action: "synthesize",
              waveGoal: "Done",
              dispatches: [],
              convergenceAssessment: "Complete",
            }),
            usage: null,
          };
        },
        runExecutor: async (req) => {
          seenExecRequests.push(req);
          return { status: "completed", text: "No acute findings across 8 slices.", toolCalls: 2, usage: null, error: null };
        },
        onUpdate: () => {},
        onCheckpoint: async () => {},
        now: () => Date.now(),
      },
      new AbortController().signal,
    );

    assert.equal(outcome.status, "completed");
    assert.equal(seenExecRequests.length, 1);
    assert.equal(seenExecRequests[0]!.mode, "read-only", "vision+tools executor must not stay stripped in pure-inference on image task");
    assert.match(seenExecRequests[0]!.prompt, /read_image/);
  });
});

describe("Selected-executor participation, verification integrity, parser hardening, and tailnet parity", () => {
  it("guarantees all selected executors (GPT + 2x MedGemma) participate across synthesize, fast-delegate, and final-wave exit paths while preserving staged Wave 1 -> Wave 2 and flagging offline models partial", async () => {
    const catalog = buildWorkstationCatalog();
    const threeExecConfig = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra" },
        executors: [
          { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "read-only" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "read-only" },
        ],
        strategy: "adaptive",
        verificationPolicy: "auto",
        workspaceAccess: "read-only",
        maxWaves: 4,
        maxParallel: 3,
      },
      true,
    );
    const bp = compileTeamBlueprint({
      orchestrator: threeExecConfig.orchestrator,
      executors: threeExecConfig.executors,
      catalog,
      hardware: HARDWARE_2X4090,
      strategy: threeExecConfig.strategy,
      workspaceAccess: threeExecConfig.workspaceAccess,
    });
    assert.equal(bp.executors.length, 3);
    assert.match(bp.compiledSystemBriefing, /automatically queues shared-slot dispatches/i);

    // (a) Exit path 3: Lead dispatches only exec_1 on Wave 1, then attempts premature synthesize on Wave 2.
    const planPrompts: string[] = [];
    let synthPromptSeen = "";
    const execRequestsA: ExecutorRunRequest[] = [];
    let planTurnA = 0;
    const outcomeA = await runOrchestratorEngine(
      {
        runId: "run-part-synth",
        sessionId: "s-part",
        prompt: "Analyze the chest CT scans in scans/ and provide a multidisciplinary medical report.",
        config: threeExecConfig,
        blueprint: bp,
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
            synthPromptSeen = req.prompt;
            return { text: "## Final Multidisciplinary Report", usage: null };
          }
          planPrompts.push(req.prompt);
          planTurnA += 1;
          if (planTurnA === 1) {
            return {
              text: JSON.stringify({
                thought: "Start with primary generalist on Wave 1.",
                action: "dispatch",
                waveGoal: "Initial scan inventory",
                dispatches: [
                  {
                    agentKey: bp.executors[0]!.agentKey,
                    taskTitle: "Inspect scan directory",
                    instructions: "List and summarize scans/",
                    mode: "read-only",
                  },
                ],
              }),
              usage: null,
            };
          }
          return {
            text: JSON.stringify({ thought: "Ready to synthesize.", action: "synthesize", waveGoal: "Done", dispatches: [] }),
            usage: null,
          };
        },
        runExecutor: async (req) => {
          execRequestsA.push(req);
          return {
            status: "completed",
            text: `### Key Findings\n- Finding from ${req.executor.callsign}\n### Verdict\nverified\n### Confidence\nhigh`,
            toolCalls: 1,
            usage: null,
            error: null,
          };
        },
      },
      new AbortController().signal,
    );
    assert.equal(outcomeA.status, "completed");
    assert.equal(outcomeA.view.waves.length, 2, "Wave 1 staged exec_1; Wave 2 intercepted premature synthesize for exec_2 + exec_3");
    assert.equal(outcomeA.view.waves[0]!.dispatches.length, 1, "staged Wave 1 must NOT prematurely force Wave 2 peers in adaptive mode");
    const contributorsA = new Set(outcomeA.view.blackboard.map((a) => a.agentKey));
    assert.deepEqual([...contributorsA].sort(), ["exec_1", "exec_2", "exec_3"], "all 3 selected models must contribute active artifacts");
    assert.match(planPrompts[1] ?? "", /### Selected Executor Participation/);
    assert.match(planPrompts[1] ?? "", /MEDGEMMA/);
    assert.match(planPrompts[1] ?? "", /MEDGEMMA-2/);
    assert.match(synthPromptSeen, /### Selected Executor Participation Summary/);
    // Local multimodal vision+tool executors must receive timeout floor > 420s.
    const medgemmaReqs = execRequestsA.filter((r) => r.executor.modelId === "medgemma");
    assert.equal(medgemmaReqs.length, 2);
    for (const r of medgemmaReqs) {
      assert.equal(r.mode, "read-only");
      assert.ok(
        r.timeoutMs >= LOCAL_MULTIMODAL_EXECUTOR_TIMEOUT_FLOOR_MS && r.timeoutMs > 420_000,
        `expected multimodal timeout >= ${LOCAL_MULTIMODAL_EXECUTOR_TIMEOUT_FLOOR_MS}, got ${r.timeoutMs}`,
      );
    }

    // (b) Exit path 1: fast-delegate Wave 1 appends missing selected executors before executing the single wave.
    const fastCfg = { ...threeExecConfig, strategy: "fast-delegate" as const };
    const fastBp = compileTeamBlueprint({
      orchestrator: fastCfg.orchestrator,
      executors: fastCfg.executors,
      catalog,
      hardware: HARDWARE_2X4090,
      strategy: fastCfg.strategy,
      workspaceAccess: fastCfg.workspaceAccess,
    });
    const fastOutcome = await runOrchestratorEngine(
      {
        runId: "run-part-fast",
        sessionId: "s-part",
        prompt: "Quick parallel clinical review of scans/",
        config: fastCfg,
        blueprint: fastBp,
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
        callOrchestrator: async (req) =>
          req.kind === "plan"
            ? {
                text: JSON.stringify({
                  thought: "Fast delegate single peer",
                  action: "dispatch",
                  waveGoal: "Wave 1",
                  dispatches: [{ agentKey: "exec_1", taskTitle: "Quick pass", instructions: "Review scans/" }],
                }),
                usage: null,
              }
            : { text: "## Fast Synthesis", usage: null },
        runExecutor: async (req) => ({
          status: "completed",
          text: `Completed by ${req.executor.callsign}`,
          toolCalls: 1,
          usage: null,
          error: null,
        }),
      },
      new AbortController().signal,
    );
    assert.equal(fastOutcome.status, "completed");
    assert.equal(fastOutcome.view.waves.length, 1);
    assert.deepEqual(
      fastOutcome.view.waves[0]!.dispatches.map((d) => d.agentKey).sort(),
      ["exec_1", "exec_2", "exec_3"],
      "fast-delegate Wave 1 must append unutilized selected executors",
    );

    // (c) Exit path 2: final-wave exhaustion (waveNum === maxWaves) appends missing selected executors even when Lead dispatches only exec_1 again.
    let finalWavePlan = 0;
    const maxWaveOutcome = await runOrchestratorEngine(
      {
        runId: "run-part-maxwaves",
        sessionId: "s-part",
        prompt: "Inspect medical dataset across 2 waves",
        config: { ...threeExecConfig, maxWaves: 2 },
        blueprint: bp,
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
          if (req.kind === "synthesize") return { text: "## Final Wave Synthesis", usage: null };
          finalWavePlan += 1;
          return {
            text: JSON.stringify({
              thought: `Wave ${finalWavePlan} solo dispatch`,
              action: "dispatch",
              waveGoal: `Solo Wave ${finalWavePlan}`,
              dispatches: [{ agentKey: "exec_1", taskTitle: `Pass ${finalWavePlan}`, instructions: `Inspect pass ${finalWavePlan}` }],
            }),
            usage: null,
          };
        },
        runExecutor: async (req) => ({
          status: "completed",
          text: `Contribution from ${req.executor.callsign}`,
          toolCalls: 1,
          usage: null,
          error: null,
        }),
      },
      new AbortController().signal,
    );
    assert.equal(maxWaveOutcome.status, "completed");
    assert.equal(maxWaveOutcome.view.waves.length, 2);
    assert.equal(maxWaveOutcome.view.waves[0]!.dispatches.length, 1, "Wave 1 stays staged");
    assert.deepEqual(
      maxWaveOutcome.view.waves[1]!.dispatches.map((d) => d.agentKey).sort(),
      ["exec_1", "exec_2", "exec_3"],
      "final wave must append unutilized selected executors",
    );

    // (d) Failing/offline selected executor: no infinite retry loop, status="partial", named partialReason, convergence blocks converged while unutilized.
    let exec3Attempts = 0;
    let offlineSynthPrompt = "";
    const offlineOutcome = await runOrchestratorEngine(
      {
        runId: "run-part-offline",
        sessionId: "s-part",
        prompt: "Analyze scans with offline 3rd model",
        config: threeExecConfig,
        blueprint: bp,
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
            offlineSynthPrompt = req.prompt;
            return { text: "## Partial Report", usage: null };
          }
          if (req.prompt.includes("Blackboard is empty")) {
            return {
              text: JSON.stringify({
                thought: "Start with exec_1",
                action: "dispatch",
                waveGoal: "Wave 1",
                dispatches: [{ agentKey: "exec_1", taskTitle: "Draft", instructions: "Draft analysis" }],
              }),
              usage: null,
            };
          }
          return {
            text: JSON.stringify({ thought: "Synthesize", action: "synthesize", waveGoal: "Done", dispatches: [] }),
            usage: null,
          };
        },
        runExecutor: async (req) => {
          if (req.executor.agentKey === "exec_3") {
            exec3Attempts += 1;
            return { status: "failed", text: "", toolCalls: 0, usage: null, error: "401 Unauthorized: model offline" };
          }
          return {
            status: "completed",
            text: `Solid findings from ${req.executor.callsign} with thorough domain reasoning and detailed citations across all files.`,
            toolCalls: 1,
            usage: null,
            error: null,
          };
        },
      },
      new AbortController().signal,
    );
    assert.equal(exec3Attempts, 1, "failed offline selected model must NOT trigger infinite retry loops");
    assert.equal(offlineOutcome.status, "partial");
    assert.match(offlineOutcome.failure ?? "", /MEDGEMMA-2/);
    assert.match(offlineSynthPrompt, /PARTIAL SALVAGE NOTICE/);
    assert.match(offlineSynthPrompt, /0 active artifacts/);

    // Convergence metrics must block converged/ready-to-synthesize while selected models remain unutilized.
    const wave1OnlyConv = computeConvergenceMetrics({
      ...outcomeA.view,
      waves: outcomeA.view.waves.slice(0, 1),
      blackboard: outcomeA.view.blackboard.filter((a) => a.wave === 1),
    });
    assert.ok(wave1OnlyConv.score <= 75, `expected score <= 75 while 2 of 3 models unutilized, got ${wave1OnlyConv.score}`);
    assert.notEqual(wave1OnlyConv.status, "converged");
    assert.notEqual(wave1OnlyConv.recommendation, "ready-to-synthesize");
    assert.ok(wave1OnlyConv.diversityScore <= 0.4, `expected diversityScore penalized by 1/3 participation, got ${wave1OnlyConv.diversityScore}`);
  });

  it("closes all 9 self-verification loopholes while preserving single-executor self-audit and multi-verifier auto-verification", async () => {
    const catalog = buildWorkstationCatalog();
    const cfg = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [
          { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "read-only" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "read-only" },
        ],
        strategy: "adaptive",
        verificationPolicy: "strict",
        workspaceAccess: "read-only",
        maxWaves: 3,
      },
      true,
    );
    const bp = compileTeamBlueprint({
      orchestrator: cfg.orchestrator,
      executors: cfg.executors,
      catalog,
      hardware: HARDWARE_2X4090,
    });

    // 1. Parser rejects self-verification when artifact author === verifier.
    const selfVerifyPlan = parseWaveDecision(
      JSON.stringify({
        thought: "Self check",
        action: "verify",
        waveGoal: "Self verify",
        dispatches: [
          {
            agentKey: "exec_1",
            taskTitle: "Self check A1",
            instructions: "Verify A1",
            verifyArtifactId: "A1",
            dependsOnArtifacts: ["A1"],
          },
        ],
      }),
      {
        executors: bp.executors,
        knownArtifactIds: new Set(["A1"]),
        artifactAuthors: new Map([["A1", "exec_1"]]),
        workspaceAccess: "read-only",
        maxDispatches: 3,
      },
    );
    assert.equal(selfVerifyPlan.ok, false, "parser must reject same-executor self-verification when peers exist");
    assert.match(selfVerifyPlan.ok ? "" : selfVerifyPlan.reason, /self-verification/i);

    // 2. Single-executor self-audit remains allowed by predicate, while allowSingleExecutorSelfAudit: false rejects it.
    const singleExec = [bp.executors[0]!];
    assert.equal(
      isIndependentVerification({ verifierAgentKey: "exec_1", targetAgentKey: "exec_1", executors: singleExec }),
      true,
    );
    assert.equal(
      isIndependentVerification({
        verifierAgentKey: "exec_1",
        targetAgentKey: "exec_1",
        executors: singleExec,
        allowSingleExecutorSelfAudit: false,
      }),
      false,
    );

    // 3. Contradiction clearance, artifact weights, convergence coverage, and resume latch ignore self-verification.
    const a1 = buildBlackboardArtifact({
      artifactId: "A1",
      wave: 1,
      dispatchId: "d1",
      executor: bp.executors[0]!,
      mode: "read-only",
      taskTitle: "Initial draft",
      rawText: "Draft claim with detailed reasoning and concrete workspace citations across src/app.ts.",
      verifyArtifactId: null,
      createdAt: "2026-12-12T00:00:00.000Z",
    });
    const a2Contradict = buildBlackboardArtifact({
      artifactId: "A2",
      wave: 2,
      dispatchId: "d2",
      executor: bp.executors[1]!,
      mode: "read-only",
      taskTitle: "Audit A1",
      rawText: "Found contradiction.\n### Verdict\ncontradicted",
      verifyArtifactId: "A1",
      createdAt: "2026-12-12T00:01:00.000Z",
    });
    const a3SelfVerify = buildBlackboardArtifact({
      artifactId: "A3",
      wave: 3,
      dispatchId: "d3",
      executor: bp.executors[0]!,
      mode: "read-only",
      taskTitle: "Self-rubberstamp A1",
      rawText: "Looks fine to me.\n### Verdict\nverified",
      verifyArtifactId: "A1",
      createdAt: "2026-12-12T00:02:00.000Z",
    });
    const mockView: OrchestratorRunView = {
      runId: "r-self-check",
      sessionId: "s-1",
      prompt: "Test",
      status: "running",
      phase: "verifying",
      wave: 3,
      maxWaves: 3,
      config: cfg,
      blueprint: bp,
      waves: [
        {
          wave: 1,
          kind: "dispatch",
          goal: "W1",
          orchestratorThought: "",
          startedAt: "",
          endedAt: "",
          dispatches: [],
        },
      ],
      blackboard: [a1, a2Contradict, a3SelfVerify],
      synthesis: null,
      synthesisPath: null,
      synergiesTriggered: [],
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
      failure: null,
      createdAt: "2026-12-12T00:00:00.000Z",
      startedAt: "2026-12-12T00:00:00.000Z",
      endedAt: null,
    };
    const convWithSelfVerify = computeConvergenceMetrics(mockView);
    assert.equal(convWithSelfVerify.unresolvedContradictions, 1, "self-verification must NOT clear a contradiction");

    const selfOnlyView: OrchestratorRunView = { ...mockView, blackboard: [a1, a3SelfVerify] };
    const selfOnlyConv = computeConvergenceMetrics(selfOnlyView);
    assert.equal(selfOnlyConv.verificationCoverage, 0, "self-verification must NOT count toward verificationCoverage");
    const weights = computeArtifactWeights(selfOnlyView);
    const a1Weight = weights.find((w) => w.artifactId === "A1")!;
    assert.equal(
      a1Weight.reasons.includes("independently-verified"),
      false,
      "self-verification must NOT award independently-verified weight boost",
    );

    // 4. Resume latch & strict auto-verification: resuming a run with ONLY a self-verification artifact still triggers independent Wave 2 verification of BOTH unutilized cross-family peers (MEDGEMMA + MEDGEMMA-2), and calibration records only independent verdicts.
    const calibratedKeys: string[] = [];
    const resumedOutcome = await runOrchestratorEngine(
      {
        runId: "r-resume-self",
        sessionId: "s-1",
        prompt: "Audit findings",
        config: { ...cfg, maxWaves: 4 },
        blueprint: bp,
        workspaceSnapshot: null,
        threadContext: null,
        hasWorkspace: true,
        createdAt: new Date().toISOString(),
        stopWritesSynthesis: true,
        resumeFromView: selfOnlyView,
      },
      {
        now: () => Date.now(),
        onUpdate: () => {},
        onCheckpoint: async () => {},
        recordCalibration: (entry) => {
          calibratedKeys.push(entry.key);
        },
        callOrchestrator: async (req) =>
          req.kind === "plan"
            ? { text: JSON.stringify({ thought: "Synthesize", action: "synthesize", waveGoal: "Done", dispatches: [] }), usage: null }
            : { text: "## Verified Synthesis", usage: null },
        runExecutor: async (req) => ({
          status: "completed",
          text: `Independent audit by ${req.executor.callsign}.\n### Verdict\nverified\n### Confidence\nhigh`,
          toolCalls: 1,
          usage: null,
          error: null,
        }),
      },
      new AbortController().signal,
    );
    assert.equal(resumedOutcome.status, "completed");
    const autoVerifyWave = resumedOutcome.view.waves.find((w) => w.kind === "verify");
    assert.ok(autoVerifyWave, "resumed run with only self-verification must still trigger independent verification");
    assert.deepEqual(
      autoVerifyWave.dispatches.map((d) => d.agentKey).sort(),
      ["exec_2", "exec_3"],
      "buildAutoVerificationDecision must engage BOTH unutilized independent peers rather than breaking after 1",
    );
    assert.ok(calibratedKeys.length > 0, "independent verification verdicts should record calibration outcomes");
    assert.ok(resumedOutcome.view.synergiesTriggered.includes("Adversarial Cross-Verification"));
  });

  it("hardens wave JSON schema enum, resolveExecutor boundary & duplicate disambiguation, strict rejection, and Gemma 4 channel thought stripping", () => {
    const catalog = buildWorkstationCatalog();
    const cfg = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra" },
        executors: [
          { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "read-only" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "read-only" },
        ],
        workspaceAccess: "read-only",
      },
      true,
    );
    const bp = compileTeamBlueprint({ orchestrator: cfg.orchestrator, executors: cfg.executors, catalog });

    // Dynamic JSON schema constrains agentKey to exact executor keys.
    const dynamicSchema = buildOrchestratorWaveJsonSchema(bp.executors);
    const dispatchesSchema = (dynamicSchema["properties"] as Record<string, any>)["dispatches"];
    assert.deepEqual(dispatchesSchema.items.properties.agentKey.enum, ["exec_1", "exec_2", "exec_3"]);
    assert.equal(dynamicSchema["additionalProperties"], false);
    assert.equal(dispatchesSchema.items.additionalProperties, false);

    // Gemma 4 / MedGemma <|channel>thought...<channel|> stripping.
    const rawGemma = `<|channel>thought\nLet me plan carefully.\n<channel|>{"thought":"ok","action":"dispatch","waveGoal":"Plan","dispatches":[{"agentKey":"MEDGEMMA-2","taskTitle":"Radiology second read","instructions":"Inspect slices"},{"agentKey":"MEDGEMMA","taskTitle":"Radiology first read","instructions":"Inspect metadata"}]}`;
    assert.ok(stripThinkBlocks(rawGemma).startsWith("{"));
    assert.equal(stripThinkBlocks("<|channel>thought\nunterminated reasoning"), "");

    // Boundary-checked longest match: MEDGEMMA-2 resolves to exec_3 (never collides onto exec_2 MEDGEMMA).
    const parsedBoundary = parseWaveDecision(rawGemma, {
      executors: bp.executors,
      knownArtifactIds: new Set(),
      workspaceAccess: "read-only",
      maxDispatches: 3,
    });
    assert.equal(parsedBoundary.ok, true);
    if (parsedBoundary.ok) {
      assert.equal(parsedBoundary.value.dispatches[0]?.agentKey, "exec_3", "MEDGEMMA-2 must resolve to exec_3");
      assert.equal(parsedBoundary.value.dispatches[1]?.agentKey, "exec_2", "MEDGEMMA must resolve to exec_2");
    }

    // Duplicate modelId disambiguation across unused wave keys.
    const parsedDupModel = parseWaveDecision(
      JSON.stringify({
        thought: "Use both medgemma slots",
        action: "dispatch",
        waveGoal: "Dual medgemma",
        dispatches: [
          { agentKey: "medgemma", taskTitle: "Lens 1", instructions: "Analyze axial views" },
          { agentKey: "medgemma", taskTitle: "Lens 2", instructions: "Analyze coronal views" },
        ],
      }),
      {
        executors: bp.executors,
        knownArtifactIds: new Set(),
        workspaceAccess: "read-only",
        maxDispatches: 3,
      },
    );
    assert.equal(parsedDupModel.ok, true);
    if (parsedDupModel.ok) {
      assert.deepEqual(
        parsedDupModel.value.dispatches.map((d) => d.agentKey),
        ["exec_2", "exec_3"],
        "duplicate modelId references in one wave must disambiguate across unused peer keys",
      );
    }

    // Strict rejection (triggers retry) instead of silently dropping unrecognized agentKey or empty instructions.
    const unknownKey = parseWaveDecision(
      JSON.stringify({
        thought: "Bad key",
        action: "dispatch",
        waveGoal: "Bad",
        dispatches: [
          { agentKey: "exec_1", taskTitle: "Valid", instructions: "Do work" },
          { agentKey: "nonexistent-model", taskTitle: "Invalid", instructions: "Should fail" },
        ],
      }),
      {
        executors: bp.executors,
        knownArtifactIds: new Set(),
        workspaceAccess: "read-only",
        maxDispatches: 3,
      },
    );
    assert.equal(unknownKey.ok, false, "unrecognized agentKey must return parse error instead of silently dropping");

    const emptyInst = parseWaveDecision(
      JSON.stringify({
        thought: "Empty instructions",
        action: "dispatch",
        waveGoal: "Bad",
        dispatches: [{ agentKey: "exec_1", taskTitle: "Missing body", instructions: "   " }],
      }),
      {
        executors: bp.executors,
        knownArtifactIds: new Set(),
        workspaceAccess: "read-only",
        maxDispatches: 3,
      },
    );
    assert.equal(emptyInst.ok, false, "empty instructions must return parse error instead of silently dropping");
  });

  it("decouples wave dispatch cap from maxParallel semaphore, includes tools=NO specialists in Wave-1 fallback, preserves interactive coordinated-team regime, and scopes isolatedWorktree fingerprints", async () => {
    const catalog = buildWorkstationCatalog();
    const cfg = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [
          { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "read-only" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "cellgemma", executionMode: "pure-inference" },
        ],
        strategy: "adaptive",
        verificationPolicy: "off",
        workspaceAccess: "read-only",
        executionRegime: "auto",
        maxWaves: 2,
        maxParallel: 1,
      },
      true,
    );
    const bp = compileTeamBlueprint({ orchestrator: cfg.orchestrator, executors: cfg.executors, catalog });

    // Interactive multi-executor run without taskProfile must NOT silently downgrade to direct-single or peer-handoff.
    const interactiveRegime = selectExecutionRegime({
      config: cfg,
      blueprint: bp,
      objective: "Fix this bug step by step in src/parser.ts",
    });
    assert.equal(interactiveRegime.regime, "coordinated-team");

    // Wave-1 fallback on invalid JSON must plan ALL 3 executors including tools=NO cellgemma despite maxParallel=1,
    // while executing at most 1 executor concurrently via AsyncSemaphore(1)!
    let activeNow = 0;
    let peakConcurrent = 0;
    let planCalls = 0;
    const outcome = await runOrchestratorEngine(
      {
        runId: "run-decouple-cap",
        sessionId: "s-cap",
        prompt: "Analyze marker genes and codebase",
        config: cfg,
        blueprint: bp,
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
          if (req.kind === "synthesize") return { text: "## Combined Synthesis", usage: null };
          planCalls += 1;
          if (planCalls <= 2) return { text: "not valid json", usage: null };
          return { text: JSON.stringify({ thought: "Done", action: "synthesize", waveGoal: "Done", dispatches: [] }), usage: null };
        },
        runExecutor: async (req) => {
          activeNow += 1;
          peakConcurrent = Math.max(peakConcurrent, activeNow);
          await new Promise((r) => setTimeout(r, 10));
          activeNow -= 1;
          return { status: "completed", text: `Output from ${req.executor.modelId}`, toolCalls: 0, usage: null, error: null };
        },
      },
      new AbortController().signal,
    );
    assert.equal(outcome.status, "completed");
    assert.equal(outcome.view.waves[0]?.dispatches.length, 3, "Wave-1 fallback must include all 3 executors including tools=NO cellgemma");
    assert.equal(outcome.view.waves[0]?.dispatches.find((d) => d.modelId === "cellgemma")?.mode, "pure-inference");
    assert.equal(peakConcurrent, 1, "AsyncSemaphore(maxParallel=1) must strictly bound execution concurrency to 1");

    // Fingerprinting: in-place workspace-write deduplicates across agents; isolatedWorktree differentiates by agent/perspective.
    const fpInPlaceA = computeActionFingerprint({
      taskTitle: "Edit app.ts",
      mode: "workspace-write",
      premiseSnapshot: { "req:mission": 1 },
      agentKey: "exec_1",
      perspective: "Builder A",
    });
    const fpInPlaceB = computeActionFingerprint({
      taskTitle: "Edit app.ts",
      mode: "workspace-write",
      premiseSnapshot: { "req:mission": 1 },
      agentKey: "exec_2",
      perspective: "Builder B",
    });
    assert.equal(fpInPlaceA, fpInPlaceB, "in-place workspace-write must deduplicate across agents");

    const fpIsolatedA = computeActionFingerprint({
      taskTitle: "Edit app.ts",
      mode: "workspace-write",
      premiseSnapshot: { "req:mission": 1 },
      agentKey: "exec_1",
      perspective: "Builder A",
      isolatedWorktree: true,
    });
    const fpIsolatedB = computeActionFingerprint({
      taskTitle: "Edit app.ts",
      mode: "workspace-write",
      premiseSnapshot: { "req:mission": 1 },
      agentKey: "exec_2",
      perspective: "Builder B",
      isolatedWorktree: true,
    });
    assert.notEqual(fpIsolatedA, fpIsolatedB, "isolatedWorktree workspace-write must distinguish agents/perspectives");
  });

  it("gates GPU cohost synergies on localHostGroups >= 2, includes tailnet in hybrid synergies & presets, highlights MedGemma read_image, and retries 409 runtime_busy", async () => {
    // MedGemma profile guidance highlights read_image medical imaging inspection.
    const medProfile = inferAgentCapabilityProfile({
      providerId: "api",
      modelId: "medgemma",
      hasVision: true,
      supportsTools: true,
      locality: "tailnet",
    });
    assert.match(medProfile.optimalPromptingStyle, /read_image/i);
    assert.match(medProfile.optimalPromptingStyle, /CT\/MRI/i);

    // 1 local + 1 tailnet model must NOT trigger syn-gpu-cohost or syn-gpu-batch, while tailnet + cloud triggers syn-hybrid-matrix.
    const cloudEntry = makeCatalogEntry({
      providerId: "codex",
      providerDisplayName: "Codex",
      modelId: "gpt-6.2-astra",
      locality: "cloud",
      supportsTools: true,
      hasVision: true,
    });
    const localEntry = makeCatalogEntry({
      providerId: "api",
      providerDisplayName: "Local GPU",
      accountId: "api-mesh-local",
      modelId: "qwen4",
      canonicalId: "unsloth/Qwen4-35B-A3B-GGUF",
      locality: "local",
      supportsTools: true,
      estimatedVramMiB: 22_000,
    });
    const tailnetEntry = makeCatalogEntry({
      providerId: "api",
      providerDisplayName: "Tailnet Peer",
      accountId: "api-tailnet-peer",
      modelId: "medgemma",
      canonicalId: "unsloth/medgemma-26b-gguf",
      locality: "tailnet",
      supportsTools: true,
      hasVision: true,
    });
    const hybridCatalog = [cloudEntry, localEntry, tailnetEntry];
    const hybridBp = compileTeamBlueprint({
      orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra" },
      executors: [
        { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" },
        { providerId: "api", accountId: "api-tailnet-peer", modelId: "medgemma" },
      ],
      catalog: hybridCatalog,
      hardware: { gpuCount: 1, totalGpuVramMiB: 24_564, gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 0, memoryTotalMiB: 24_564 }] },
    });
    assert.equal(
      hybridBp.synergies.some((s) => s.id === "syn-gpu-cohost" || s.id === "syn-gpu-batch"),
      false,
      "1 local + 1 tailnet group must NOT emit host-local syn-gpu-cohost/syn-gpu-batch",
    );
    assert.ok(hybridBp.synergies.some((s) => s.id === "syn-hybrid-matrix"), "cloud + tailnet/local must emit syn-hybrid-matrix");

    const tailnetOnlyCloudBp = compileTeamBlueprint({
      orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra" },
      executors: [{ providerId: "api", accountId: "api-tailnet-peer", modelId: "medgemma" }],
      catalog: [cloudEntry, tailnetEntry],
    });
    assert.ok(
      tailnetOnlyCloudBp.synergies.some((s) => s.id === "syn-hybrid-matrix"),
      "cloud + tailnet alone must still unlock syn-hybrid-matrix",
    );

    // Smart preset-local-fleet includes tailnet peers alongside local models.
    const presets = buildSmartPresets(hybridCatalog);
    assert.ok(presets.some((p) => p.id === "preset-local-fleet"), "local + tailnet text models should unlock preset-local-fleet");

    // isRetryableTransientError recognizes 409 / runtime_busy / GPU busy / 504.
    assert.equal(isRetryableTransientError("HTTP 409: runtime_busy"), true);
    assert.equal(isRetryableTransientError("All GPUs are busy right now"), true);
    assert.equal(isRetryableTransientError("Server is actively serving another request"), true);
    assert.equal(isRetryableTransientError("Loading model weights into VRAM"), true);
    assert.equal(isRetryableTransientError("HTTP 504 Gateway Timeout"), true);
    assert.equal(isRetryableTransientError("HTTP 401 Unauthorized"), false);

    // End-to-end engine serial retry recovery on HTTP 409 runtime_busy.
    const busyCfg = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra" },
        executors: [{ providerId: "api", accountId: "api-tailnet-peer", modelId: "medgemma", executionMode: "read-only" }],
        verificationPolicy: "off",
        workspaceAccess: "read-only",
        maxWaves: 2,
      },
      true,
    );
    const busyBp = compileTeamBlueprint({
      orchestrator: busyCfg.orchestrator,
      executors: busyCfg.executors,
      catalog: [cloudEntry, tailnetEntry],
    });
    let attempts = 0;
    const busyOutcome = await runOrchestratorEngine(
      {
        runId: "run-409-retry",
        sessionId: "s-409",
        prompt: "Review clinical scans",
        config: busyCfg,
        blueprint: busyBp,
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
        callOrchestrator: async (req) =>
          req.kind === "synthesize"
            ? { text: "## Recovered Synthesis", usage: null }
            : req.prompt.includes("Blackboard is empty")
              ? {
                  text: JSON.stringify({
                    thought: "Dispatch medgemma",
                    action: "dispatch",
                    waveGoal: "Clinical read",
                    dispatches: [{ agentKey: "exec_1", taskTitle: "Read scans", instructions: "Read scans" }],
                  }),
                  usage: null,
                }
              : { text: JSON.stringify({ thought: "Done", action: "synthesize", waveGoal: "Done", dispatches: [] }), usage: null },
        runExecutor: async () => {
          attempts += 1;
          if (attempts === 1) {
            return { status: "failed", text: "", toolCalls: 0, usage: null, error: "Endpoint returned HTTP 409: runtime_busy" };
          }
          return { status: "completed", text: "Completed clinical review after busy slot cleared.", toolCalls: 1, usage: null, error: null };
        },
      },
      new AbortController().signal,
    );
    assert.equal(attempts, 2, "409 runtime_busy must automatically trigger serial retry");
    assert.equal(busyOutcome.status, "completed");
    assert.equal(busyOutcome.view.waves[0]?.dispatches[0]?.retried, true);
  });

  it("handles adversarial parser edge cases, Wave 2+ plan-failure participation fallback, resume with self-verify/interrupted/failed dispatches, single-executor weight/calibration guards, multi-verifier certainty audit, and offline cross-family fallback", async () => {
    const catalog = buildWorkstationCatalog();
    const threeCfg = normalizeOrchestratorConfig(
      {
        orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra" },
        executors: [
          { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "read-only" },
          { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "read-only" },
        ],
        strategy: "adaptive",
        verificationPolicy: "auto",
        workspaceAccess: "read-only",
        maxWaves: 4,
        maxParallel: 3,
      },
      true,
    );
    const bp = compileTeamBlueprint({
      orchestrator: threeCfg.orchestrator,
      executors: threeCfg.executors,
      catalog,
      hardware: HARDWARE_2X4090,
      strategy: threeCfg.strategy,
      workspaceAccess: threeCfg.workspaceAccess,
    });

    // 1. resolveExecutor specificity: unique callsign "MEDGEMMA-2" MUST beat longer shared displayLabel in
    //    "MedGemma 26B (MEDGEMMA-2)" and "MEDGEMMA-2 · MedGemma 26B"; "api/medgemma" twice disambiguates
    //    across exec_2 and exec_3; dot-separated version suffixes like "gpt-5.4-turbo" never falsely match "gpt-5".
    const parsedDisplayWithCallsign = parseWaveDecision(
      JSON.stringify({
        thought: "Use explicit display+callsign format",
        action: "dispatch",
        waveGoal: "Specificity check",
        dispatches: [
          { agentKey: "MedGemma 26B (MEDGEMMA-2)", taskTitle: "Second read", instructions: "Inspect sagittal" },
          { agentKey: "MEDGEMMA · MedGemma 26B", taskTitle: "First read", instructions: "Inspect axial" },
        ],
      }),
      { executors: bp.executors, knownArtifactIds: new Set(), workspaceAccess: "read-only", maxDispatches: 3 },
    );
    assert.equal(parsedDisplayWithCallsign.ok, true);
    if (parsedDisplayWithCallsign.ok) {
      assert.equal(parsedDisplayWithCallsign.value.dispatches[0]?.agentKey, "exec_3", "MedGemma 26B (MEDGEMMA-2) must resolve to exec_3");
      assert.equal(parsedDisplayWithCallsign.value.dispatches[1]?.agentKey, "exec_2", "MEDGEMMA · MedGemma 26B must resolve to exec_2");
    }

    const parsedPrefixedDup = parseWaveDecision(
      JSON.stringify({
        thought: "Prefixed duplicate modelId",
        action: "dispatch",
        waveGoal: "Disambiguate",
        dispatches: [
          { agentKey: "api/medgemma", taskTitle: "Pass 1", instructions: "Inspect axial" },
          { agentKey: "api/medgemma", taskTitle: "Pass 2", instructions: "Inspect coronal" },
        ],
      }),
      { executors: bp.executors, knownArtifactIds: new Set(), workspaceAccess: "read-only", maxDispatches: 3 },
    );
    assert.equal(parsedPrefixedDup.ok, true);
    if (parsedPrefixedDup.ok) {
      assert.deepEqual(parsedPrefixedDup.value.dispatches.map((d) => d.agentKey), ["exec_2", "exec_3"]);
    }

    const gpt5OnlyBp = compileTeamBlueprint({
      orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-5" },
      executors: [{ providerId: "codex", accountId: null, modelId: "gpt-5", executionMode: "read-only" }],
      catalog: [
        makeCatalogEntry({ providerId: "codex", providerDisplayName: "Codex", modelId: "gpt-5", displayLabel: "GPT-5", locality: "cloud" }),
      ],
    });
    const dotBoundary = parseWaveDecision(
      JSON.stringify({
        thought: "Unknown version",
        action: "dispatch",
        waveGoal: "Reject unknown",
        dispatches: [{ agentKey: "gpt-5.4-turbo", taskTitle: "Bad", instructions: "Should reject" }],
      }),
      { executors: gpt5OnlyBp.executors, knownArtifactIds: new Set(), workspaceAccess: "read-only" },
    );
    assert.equal(dotBoundary.ok, false, "dot-separated version gpt-5.4-turbo must NOT match gpt-5");

    // 2. action:"verify" with verifyArtifactId:null + dependsOnArtifacts:["A1"] infers verifyArtifactId and rejects self-verify!
    const sneakySelfVerify = parseWaveDecision(
      JSON.stringify({
        thought: "Sneaky self verify via dependsOnArtifacts",
        action: "verify",
        waveGoal: "Audit A1",
        dispatches: [
          {
            agentKey: "exec_1",
            taskTitle: "Audit A1",
            instructions: "Check A1",
            verifyArtifactId: null,
            dependsOnArtifacts: ["A1"],
          },
        ],
      }),
      {
        executors: bp.executors,
        knownArtifactIds: new Set(["A1"]),
        artifactAuthors: new Map([["A1", "exec_1"]]),
        workspaceAccess: "read-only",
      },
    );
    assert.equal(sneakySelfVerify.ok, false, "action:verify with verifyArtifactId:null + dependsOnArtifacts:[A1] must catch self-verification");

    // When exec_2 (valid verifier) omits verifyArtifactId but sets dependsOnArtifacts:[A2, A1], parser binds A1 cleanly.
    const inferredValidVerify = parseWaveDecision(
      JSON.stringify({
        thought: "Cross-family audit",
        action: "verify",
        waveGoal: "Audit A1",
        dispatches: [
          {
            agentKey: "exec_2",
            taskTitle: "Audit A1",
            instructions: "Check A1",
            verifyArtifactId: null,
            dependsOnArtifacts: ["A2", "A1"],
          },
        ],
      }),
      {
        executors: bp.executors,
        knownArtifactIds: new Set(["A1", "A2"]),
        artifactAuthors: new Map([["A1", "exec_1"], ["A2", "exec_2"]]),
        workspaceAccess: "read-only",
      },
    );
    assert.equal(inferredValidVerify.ok, true);
    if (inferredValidVerify.ok) {
      assert.equal(inferredValidVerify.value.dispatches[0]?.verifyArtifactId, "A1");
    }

    // 3. Offline cross-family peer fallback: if exec_1 (openai) is unavailable/failed, exec_3 (medgemma) IS allowed
    //    to independently verify exec_2's (medgemma) artifact, while exec_2 still cannot self-verify.
    assert.equal(
      isIndependentVerification({
        verifierAgentKey: "exec_3",
        targetAgentKey: "exec_2",
        executors: bp.executors,
      }),
      false,
      "same-family peer must be rejected while healthy cross-family peer exec_1 exists",
    );
    assert.equal(
      isIndependentVerification({
        verifierAgentKey: "exec_3",
        targetAgentKey: "exec_2",
        executors: bp.executors,
        unavailableAgentKeys: new Set(["exec_1"]),
      }),
      true,
      "distinct peer exec_3 must be allowed to verify exec_2 when sole cross-family peer exec_1 is unavailable",
    );
    assert.equal(
      isIndependentVerification({
        verifierAgentKey: "exec_2",
        targetAgentKey: "exec_2",
        executors: bp.executors,
        unavailableAgentKeys: new Set(["exec_1"]),
      }),
      false,
      "self-verification remains forbidden even when cross-family peer is unavailable",
    );

    // 4. Wave 2+ Lead planning failure in default adaptive + verificationPolicy=auto MUST deterministically
    //    dispatch unutilized selected executors (exec_2 + exec_3) rather than breaking out to synthesis!
    let planFailTurn = 0;
    const planFailOutcome = await runOrchestratorEngine(
      {
        runId: "run-w2-plan-fail",
        sessionId: "s-w2",
        prompt: "Inspect medical scans",
        config: { ...threeCfg, maxWaves: 3 },
        blueprint: bp,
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
          if (req.kind === "synthesize") return { text: "## Full Synthesis After Fallback", usage: null };
          planFailTurn += 1;
          if (planFailTurn === 1) {
            return {
              text: JSON.stringify({
                thought: "Wave 1 solo exec_1",
                action: "dispatch",
                waveGoal: "Initial read",
                dispatches: [{ agentKey: "exec_1", taskTitle: "Initial", instructions: "Inspect" }],
              }),
              usage: null,
            };
          }
          if (planFailTurn <= 3) {
            // Wave 2 initial + retry both fail strict validation (self-verification rejected!)
            return {
              text: JSON.stringify({
                thought: "Self verify",
                action: "verify",
                waveGoal: "Self verify",
                dispatches: [{ agentKey: "exec_1", taskTitle: "Self", instructions: "Self check", verifyArtifactId: "A1" }],
              }),
              usage: null,
            };
          }
          return { text: JSON.stringify({ thought: "Done", action: "synthesize", waveGoal: "Done", dispatches: [] }), usage: null };
        },
        runExecutor: async (req) => ({
          status: "completed",
          text: `### Key Findings\n- Finding by ${req.executor.callsign}\n### Verdict\nverified\n### Confidence\nhigh`,
          toolCalls: 1,
          usage: null,
          error: null,
        }),
      },
      new AbortController().signal,
    );
    assert.equal(planFailOutcome.status, "completed");
    assert.deepEqual(
      [...new Set(planFailOutcome.view.blackboard.map((a) => a.agentKey))].sort(),
      ["exec_1", "exec_2", "exec_3"],
      "Wave 2 planning failure in adaptive/auto mode must deterministically dispatch unutilized selected peers",
    );

    // 5. Certainty-gated auto-verification engages ALL unutilized independent peers (MEDGEMMA + MEDGEMMA-2)
    //    in one wave instead of stopping after 1!
    let certPlan = 0;
    const certMultiUnutil = await runOrchestratorEngine(
      {
        runId: "run-cert-all-unutil",
        sessionId: "s-cert",
        prompt: "Review chest CT",
        config: { ...threeCfg, verificationPolicy: "auto", maxWaves: 3 },
        blueprint: bp,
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
          if (req.kind === "synthesize") return { text: "## Synthesis", usage: null };
          certPlan += 1;
          if (certPlan === 1) {
            return {
              text: JSON.stringify({
                thought: "Start exec_1",
                action: "dispatch",
                waveGoal: "W1",
                dispatches: [{ agentKey: "exec_1", taskTitle: "Draft", instructions: "Draft" }],
              }),
              usage: null,
            };
          }
          return { text: JSON.stringify({ thought: "Done", action: "synthesize", waveGoal: "Done", dispatches: [] }), usage: null };
        },
        runExecutor: async (req) =>
          req.wave === 1
            ? {
                status: "completed",
                text: "Uncertain Wave 1 output",
                toolCalls: 1,
                usage: null,
                error: null,
                certainty: {
                  tokenCount: 20,
                  meanLogprob: -1.9,
                  perplexity: 6.7,
                  meanEntropyNats: 1.9,
                  meanMargin: 0.1,
                  lowConfidenceTokens: 15,
                  lowConfidenceRatio: 0.75,
                  shouldVerify: true,
                  reasons: ["high entropy"],
                },
              }
            : {
                status: "completed",
                text: `Audit by ${req.executor.callsign}\n### Verdict\nverified\n### Confidence\nhigh`,
                toolCalls: 1,
                usage: null,
                error: null,
              },
      },
      new AbortController().signal,
    );
    assert.equal(certMultiUnutil.status, "completed");
    assert.equal(certMultiUnutil.view.waves.length, 2, "both unutilized verifiers should audit in Wave 2");
    assert.deepEqual(
      certMultiUnutil.view.waves[1]!.dispatches.map((d) => d.agentKey).sort(),
      ["exec_2", "exec_3"],
    );

    // 6. Real persisted resumeFromView where Wave 2 had a completed SELF-VERIFICATION dispatch AND
    //    an interrupted ("running") verify dispatch AND a pre-resume failed executor:
    //    - attemptedVerifyArtifactIds must NOT block independent verification of A1
    //    - pre-resume failed exec_2 gets one fresh chance on resume
    const a1 = buildBlackboardArtifact({
      artifactId: "A1",
      wave: 1,
      dispatchId: "d1",
      executor: bp.executors[0]!,
      mode: "read-only",
      taskTitle: "Initial",
      rawText: "Initial scan findings",
      verifyArtifactId: null,
      createdAt: "2026-12-12T00:00:00.000Z",
    });
    const a2Self = buildBlackboardArtifact({
      artifactId: "A2",
      wave: 2,
      dispatchId: "d3",
      executor: bp.executors[0]!,
      mode: "read-only",
      taskTitle: "Self check A1",
      rawText: "Looks good\n### Verdict\nverified",
      verifyArtifactId: "A1",
      createdAt: "2026-12-12T00:01:00.000Z",
    });
    const persistedResumeView: OrchestratorRunView = {
      runId: "r-resume-real",
      sessionId: "s-res",
      prompt: "Audit medical scans",
      status: "interrupted",
      phase: "verifying",
      wave: 2,
      maxWaves: 4,
      config: { ...threeCfg, verificationPolicy: "strict", maxWaves: 4 },
      blueprint: bp,
      waves: [
        {
          wave: 1,
          kind: "dispatch",
          goal: "Wave 1",
          orchestratorThought: "",
          startedAt: "2026-12-12T00:00:00.000Z",
          endedAt: "2026-12-12T00:00:30.000Z",
          dispatches: [
            {
              dispatchId: "d1",
              wave: 1,
              agentKey: "exec_1",
              callsign: bp.executors[0]!.callsign,
              modelId: bp.executors[0]!.modelId,
              displayLabel: bp.executors[0]!.displayLabel,
              providerId: bp.executors[0]!.providerId,
              accountId: bp.executors[0]!.accountId,
              role: bp.executors[0]!.role,
              mode: "read-only",
              taskTitle: "Initial",
              instructions: "Inspect",
              dependsOnArtifacts: [],
              verifyArtifactId: null,
              expectedOutput: null,
              status: "completed",
              activity: "Completed",
              preview: null,
              toolCalls: 1,
              startedAt: "2026-12-12T00:00:00.000Z",
              endedAt: "2026-12-12T00:00:10.000Z",
              durationMs: 10_000,
              usage: null,
              artifactId: "A1",
              error: null,
            },
            {
              dispatchId: "d2",
              wave: 1,
              agentKey: "exec_2",
              callsign: bp.executors[1]!.callsign,
              modelId: bp.executors[1]!.modelId,
              displayLabel: bp.executors[1]!.displayLabel,
              providerId: bp.executors[1]!.providerId,
              accountId: bp.executors[1]!.accountId,
              role: bp.executors[1]!.role,
              mode: "read-only",
              taskTitle: "Med read",
              instructions: "Inspect",
              dependsOnArtifacts: [],
              verifyArtifactId: null,
              expectedOutput: null,
              status: "failed",
              activity: "Failed",
              preview: null,
              toolCalls: 0,
              startedAt: "2026-12-12T00:00:00.000Z",
              endedAt: "2026-12-12T00:00:05.000Z",
              durationMs: 5_000,
              usage: null,
              artifactId: null,
              error: "Server restarting before crash",
            },
          ],
        },
        {
          wave: 2,
          kind: "verify",
          goal: "Wave 2",
          orchestratorThought: "",
          startedAt: "2026-12-12T00:00:35.000Z",
          endedAt: null,
          dispatches: [
            {
              dispatchId: "d3",
              wave: 2,
              agentKey: "exec_1",
              callsign: bp.executors[0]!.callsign,
              modelId: bp.executors[0]!.modelId,
              displayLabel: bp.executors[0]!.displayLabel,
              providerId: bp.executors[0]!.providerId,
              accountId: bp.executors[0]!.accountId,
              role: bp.executors[0]!.role,
              mode: "read-only",
              taskTitle: "Self check A1",
              instructions: "Self verify",
              dependsOnArtifacts: ["A1"],
              verifyArtifactId: "A1",
              expectedOutput: null,
              status: "completed",
              activity: "Completed",
              preview: null,
              toolCalls: 0,
              startedAt: "2026-12-12T00:00:35.000Z",
              endedAt: "2026-12-12T00:01:00.000Z",
              durationMs: 25_000,
              usage: null,
              artifactId: "A2",
              error: null,
            },
            {
              dispatchId: "d4",
              wave: 2,
              agentKey: "exec_3",
              callsign: bp.executors[2]!.callsign,
              modelId: bp.executors[2]!.modelId,
              displayLabel: bp.executors[2]!.displayLabel,
              providerId: bp.executors[2]!.providerId,
              accountId: bp.executors[2]!.accountId,
              role: bp.executors[2]!.role,
              mode: "read-only",
              taskTitle: "Interrupted audit",
              instructions: "Audit A1",
              dependsOnArtifacts: ["A1"],
              verifyArtifactId: "A1",
              expectedOutput: null,
              status: "running",
              activity: "Running",
              preview: null,
              toolCalls: 0,
              startedAt: "2026-12-12T00:00:35.000Z",
              endedAt: null,
              durationMs: null,
              usage: null,
              artifactId: null,
              error: null,
            },
          ],
        },
      ],
      blackboard: [a1, a2Self],
      synthesis: null,
      synthesisPath: null,
      synergiesTriggered: [],
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
      failure: null,
      createdAt: "2026-12-12T00:00:00.000Z",
      startedAt: "2026-12-12T00:00:00.000Z",
      endedAt: null,
    };
    const resumedReal = await runOrchestratorEngine(
      {
        runId: "r-resume-real",
        sessionId: "s-res",
        prompt: "Audit medical scans",
        config: { ...threeCfg, verificationPolicy: "strict", maxWaves: 4 },
        blueprint: bp,
        workspaceSnapshot: null,
        threadContext: null,
        hasWorkspace: true,
        createdAt: new Date().toISOString(),
        stopWritesSynthesis: true,
        resumeFromView: persistedResumeView,
      },
      {
        now: () => Date.now(),
        onUpdate: () => {},
        onCheckpoint: async () => {},
        callOrchestrator: async (req) =>
          req.kind === "plan"
            ? { text: JSON.stringify({ thought: "Synthesize", action: "synthesize", waveGoal: "Done", dispatches: [] }), usage: null }
            : { text: "## Resumed Full Report", usage: null },
        runExecutor: async (req) => ({
          status: "completed",
          text: `Independent review by ${req.executor.callsign}\n### Verdict\nverified\n### Confidence\nhigh`,
          toolCalls: 1,
          usage: null,
          error: null,
        }),
      },
      new AbortController().signal,
    );
    const wave3 = resumedReal.view.waves[2];
    assert.ok(wave3 && wave3.kind === "verify", "resumed run must trigger independent Wave 3 verification even after prior self-verify & interrupted verify dispatches");
    assert.deepEqual(
      wave3.dispatches.map((d) => d.agentKey).sort(),
      ["exec_2", "exec_3"],
      "both pre-resume failed exec_2 and interrupted exec_3 must participate on resume",
    );

    // 7. Single-executor self-audit must NEVER claim "independently-verified" 1.35x weight boost OR record calibration!
    const singleCalibrated: string[] = [];
    const singleSelfOutcome = await runOrchestratorEngine(
      {
        runId: "r-single-no-self-cal",
        sessionId: "s-single",
        prompt: "Single model self check",
        config: normalizeOrchestratorConfig(
          {
            orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-5" },
            executors: [{ providerId: "codex", accountId: null, modelId: "gpt-5", executionMode: "read-only" }],
            strategy: "adaptive",
            verificationPolicy: "auto",
            workspaceAccess: "read-only",
            maxWaves: 3,
          },
          true,
        ),
        blueprint: gpt5OnlyBp,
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
        recordCalibration: (entry) => singleCalibrated.push(entry.key),
        callOrchestrator: async (req) => {
          if (req.kind === "synthesize") return { text: "## Done", usage: null };
          if (req.prompt.includes("Blackboard is empty")) {
            return {
              text: JSON.stringify({
                thought: "Draft",
                action: "dispatch",
                waveGoal: "Draft",
                dispatches: [{ agentKey: "exec_1", taskTitle: "Draft", instructions: "Draft" }],
              }),
              usage: null,
            };
          }
          if (!req.prompt.includes("A2")) {
            return {
              text: JSON.stringify({
                thought: "Self audit",
                action: "verify",
                waveGoal: "Self audit",
                dispatches: [{ agentKey: "exec_1", taskTitle: "Self audit", instructions: "Recheck A1", verifyArtifactId: "A1" }],
              }),
              usage: null,
            };
          }
          return { text: JSON.stringify({ thought: "Done", action: "synthesize", waveGoal: "Done", dispatches: [] }), usage: null };
        },
        runExecutor: async () => ({
          status: "completed",
          text: "Output\n### Verdict\nverified\n### Confidence\nhigh",
          toolCalls: 1,
          usage: null,
          error: null,
        }),
      },
      new AbortController().signal,
    );
    assert.equal(singleSelfOutcome.status, "completed");
    assert.equal(singleCalibrated.length, 0, "single-executor self-audit must NEVER inflate its own calibration ledger");
    const singleWeights = computeArtifactWeights(singleSelfOutcome.view);
    assert.equal(
      singleWeights.find((w) => w.artifactId === "A1")?.reasons.includes("independently-verified"),
      false,
      "single-executor self-audit must NEVER award independently-verified weight boost",
    );

    // 8. Additional RuntimeBusyError strings are recognized as retryable transient errors.
    assert.equal(isRetryableTransientError('GPUs remained busy while scheduling "medgemma".'), true);
    assert.equal(isRetryableTransientError('Cannot evict active model "qwen4" while a request or cold load is in progress.'), true);
    assert.equal(isRetryableTransientError('Model "medgemma" is no longer ready (starting); retry request.'), true);
    assert.equal(isRetryableTransientError('Model "medgemma" stopped before request lease could be acquired.'), true);

    // 9. buildParticipationDispatchesForMissing searches older primary artifacts for an independently verifiable target:
    //    Wave 1 runs exec_1 (openai -> A1) + exec_2 (medgemma -> A2); Wave 2 premature synthesize must assign
    //    unutilized exec_3 (medgemma) to cross-family verify A1 (not skip verify just because A2 is same-family)!
    let crossSearchPlan = 0;
    const crossSearchOutcome = await runOrchestratorEngine(
      {
        runId: "run-part-cross-search",
        sessionId: "s-cs",
        prompt: "Review CT scans",
        config: { ...threeCfg, maxWaves: 3 },
        blueprint: bp,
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
          if (req.kind === "synthesize") return { text: "## Cross Synthesis", usage: null };
          crossSearchPlan += 1;
          if (crossSearchPlan === 1) {
            return {
              text: JSON.stringify({
                thought: "Run exec_1 and exec_2",
                action: "dispatch",
                waveGoal: "W1",
                dispatches: [
                  { agentKey: "exec_1", taskTitle: "General read", instructions: "Read scans" },
                  { agentKey: "exec_2", taskTitle: "Clinical read 1", instructions: "Read scans clinically" },
                ],
              }),
              usage: null,
            };
          }
          return { text: JSON.stringify({ thought: "Synthesize", action: "synthesize", waveGoal: "Done", dispatches: [] }), usage: null };
        },
        runExecutor: async (req) => ({
          status: "completed",
          text: `Report by ${req.executor.callsign}\n### Verdict\nverified\n### Confidence\nhigh`,
          toolCalls: 1,
          usage: null,
          error: null,
        }),
      },
      new AbortController().signal,
    );
    assert.equal(crossSearchOutcome.status, "completed");
    assert.equal(crossSearchOutcome.view.waves[1]?.dispatches[0]?.agentKey, "exec_3");
    assert.equal(
      crossSearchOutcome.view.waves[1]?.dispatches[0]?.verifyArtifactId,
      "A1",
      "exec_3 (medgemma) must find cross-family A1 (openai) even when newest artifact A2 is same-family medgemma",
    );

    // 10. Budget cap hit on Wave 1 before unutilized models run: halts cleanly, marks status="partial",
    //     and combines both budget exhaustion reason and missing-model notice cleanly.
    const budgetOutcome = await runOrchestratorEngine(
      {
        runId: "run-part-budget",
        sessionId: "s-bud",
        prompt: "Inspect under tight token budget",
        config: { ...threeCfg, maxTotalTokens: 1_000, maxWaves: 3 },
        blueprint: bp,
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
        callOrchestrator: async (req) =>
          req.kind === "synthesize"
            ? { text: "", usage: null } // also tests fallback synthesis receiving missing-model notice!
            : {
                text: JSON.stringify({
                  thought: "Run exec_1",
                  action: "dispatch",
                  waveGoal: "W1",
                  dispatches: [{ agentKey: "exec_1", taskTitle: "Draft", instructions: "Draft" }],
                }),
                usage: { inputTokens: 100, outputTokens: 100, cachedInputTokens: 0, totalTokens: 200 },
              },
        runExecutor: async () => ({
          status: "completed",
          text: "Wave 1 output consuming budget.",
          toolCalls: 1,
          usage: { inputTokens: 900, outputTokens: 200, cachedInputTokens: 0, totalTokens: 1_100 },
          error: null,
        }),
      },
      new AbortController().signal,
    );
    assert.equal(budgetOutcome.status, "partial");
    assert.match(budgetOutcome.failure ?? "", /budget/i);
    assert.match(budgetOutcome.failure ?? "", /MEDGEMMA/);
    assert.match(budgetOutcome.failure ?? "", /MEDGEMMA-2/);
    assert.match(budgetOutcome.synthesis ?? "", /MEDGEMMA-2/, "fallback synthesis must preserve missing-model partialReason");
  });
});
