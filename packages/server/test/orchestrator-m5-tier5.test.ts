import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyPlacementOutcome,
  compileTeamBlueprint,
  inferAgentCapabilityProfile,
  isRetryableTransientError,
  makeModelRefKey,
  normalizeOrchestratorConfig,
  runOrchestratorEngine,
  type OrchestratorCatalogEntry,
  type PlacementCoordinator,
  type PlacementLeaseGrant,
  type PlacementLeaseRequest,
} from "@ancilla/daemon";
import { BoundedFleetPoller, HostCircuitBreakerRegistry } from "../src/companion/fleetPoller.js";
import { ServerPlacementCoordinator } from "../src/orchestrator/placement.js";
import { MultiProviderOrchestratorRunner } from "../src/orchestrator/runner.js";
import { AncillaServer } from "../src/server.js";

function makeServerCatalogEntry(
  accountId: string,
  modelId: string,
  locality: "local" | "tailnet",
  estimatedVramMiB: number,
  opts: { isMoe?: boolean; supportsTools?: boolean; hasVision?: boolean; canonicalId?: string } = {},
): OrchestratorCatalogEntry {
  return {
    refKey: makeModelRefKey("api", accountId, modelId),
    providerId: "api",
    providerDisplayName: locality === "local" ? "Calderon" : "R15A22E08",
    accountId,
    accountLabel: locality === "local" ? "Calderon" : "R15A22E08",
    modelId,
    canonicalId: opts.canonicalId ?? modelId,
    displayLabel: modelId,
    description: null,
    locality,
    available: true,
    unavailableReason: null,
    isCanonicalDuplicate: false,
    aliasFor: null,
    profile: inferAgentCapabilityProfile({
      providerId: "api",
      modelId,
      canonicalId: opts.canonicalId ?? modelId,
      locality,
      estimatedVramMiB,
      isMoe: opts.isMoe ?? false,
      supportsTools: opts.supportsTools ?? true,
      hasVision: opts.hasVision ?? false,
    }),
  };
}

describe("M5 Tier-5 White-Box Adversarial Hardening (@ancilla/server)", () => {
  it("PlacementCoordinator Case B reserves starting VRAM across heterogeneous models on 2x24GB tailnet peer", async () => {
    const breakerRegistry = new HostCircuitBreakerRegistry();
    const peerHw = {
      hostname: "r15a22e08",
      platform: "linux",
      arch: "x64",
      cpuCount: 8,
      totalMemoryMiB: 65_536,
      freeMemoryMiB: 32_768,
      gpus: [
        { index: 0, name: "RTX 4090", memoryUsedMiB: 500, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 55 },
        { index: 1, name: "RTX 4090", memoryUsedMiB: 500, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 55 },
      ],
      sampledAt: Date.now(),
      telemetryAgeMs: 0,
    };
    const fleetPoller = new BoundedFleetPoller({
      breakerRegistry,
      listRegisteredMeshPeers: () => [
        { accountId: "api-mesh-r15a22e08", hostId: "r15a22e08", hostname: "r15a22e08", origin: "http://127.0.0.1:19876" },
      ],
      getLocalHardware: async () => ({
        hostname: "calderon",
        platform: "linux",
        arch: "x64",
        cpuCount: 8,
        totalMemoryMiB: 65_536,
        freeMemoryMiB: 32_768,
        gpus: [],
        sampledAt: Date.now(),
        telemetryAgeMs: 0,
      }),
      probe: async () => ({
        status: 200,
        body: JSON.stringify({ ok: true, hostname: "r15a22e08", hardware: peerHw, models: ["qwen4-2gpu", "cellgemma"] }),
        headers: {},
      }),
    });
    await fleetPoller.pollNow({ forceRefresh: true });

    const cat = [
      makeServerCatalogEntry("api-mesh-r15a22e08", "qwen4-2gpu", "tailnet", 30_000, { isMoe: true }),
      makeServerCatalogEntry("api-mesh-r15a22e08", "cellgemma", "tailnet", 15_000, { supportsTools: false }),
    ];
    const coord = new ServerPlacementCoordinator({
      getCatalog: async () => ({ models: cat, presets: [], hardware: fleetPoller.getClusterHardwareInfo(), updatedAt: Date.now() }),
      fleetPoller,
      breakerRegistry,
    });

    try {
      const lease1 = await coord.acquireLease({
        runId: "t5-r1",
        dispatchId: "d1",
        epoch: 1,
        hint: {
          canonicalModelId: "qwen4-2gpu",
          requiresVisionInputs: false,
          requiresTools: true,
          preferredAccountId: "api-mesh-r15a22e08",
          estimatedVramMiB: 30_000,
          allowCrossHostOverflow: true,
        },
        candidates: [
          { agentKey: "exec_1", providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4-2gpu", role: "coder", executionMode: "pure-inference", reasoningEffort: null },
        ],
        timeoutMs: 2_000,
        signal: new AbortController().signal,
      });
      assert.deepEqual(lease1.gpuIds, [0, 1]);

      const lease2 = await coord.tryAcquireLease({
        runId: "t5-r1",
        dispatchId: "d2",
        epoch: 1,
        hint: {
          canonicalModelId: "cellgemma",
          requiresVisionInputs: false,
          requiresTools: false,
          preferredAccountId: "api-mesh-r15a22e08",
          estimatedVramMiB: 15_000,
          allowCrossHostOverflow: true,
        },
        candidates: [
          { agentKey: "exec_2", providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "cellgemma", role: "bio", executionMode: "pure-inference", reasoningEffort: null },
        ],
        timeoutMs: 1_000,
        signal: new AbortController().signal,
      });
      assert.equal(lease2, null, "starting VRAM reservation on GPU [0,1] must block concurrent 15GB cellgemma double-booking");
      await lease1.release("ok");
    } finally {
      coord.close();
    }
  });

  it("PlacementCoordinator rejects sustained >=80C thermal breach after cooldown and admits upon cooling to 79C", async () => {
    const breakerRegistry = new HostCircuitBreakerRegistry();
    let tempC = 82;
    const fleetPoller = new BoundedFleetPoller({
      breakerRegistry,
      listRegisteredMeshPeers: () => [],
      getLocalHardware: async () => ({
        hostname: "calderon",
        platform: "linux",
        arch: "x64",
        cpuCount: 8,
        totalMemoryMiB: 65_536,
        freeMemoryMiB: 32_768,
        gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 1000, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: tempC }],
        sampledAt: Date.now(),
        telemetryAgeMs: 0,
      }),
    });
    await fleetPoller.refreshLocalHardware(true);
    const cat = [makeServerCatalogEntry("api-mesh-local", "qwen4", "local", 16_000, { isMoe: true })];
    const coord = new ServerPlacementCoordinator({
      getCatalog: async () => ({ models: cat, presets: [], hardware: fleetPoller.getClusterHardwareInfo(), updatedAt: Date.now() }),
      fleetPoller,
      breakerRegistry,
      thermalCooldownMs: 120,
    });

    try {
      await assert.rejects(
        () =>
          coord.acquireLease({
            runId: "t5-therm",
            dispatchId: "d-hot",
            epoch: 1,
            hint: { canonicalModelId: "qwen4", requiresVisionInputs: false, requiresTools: true, preferredAccountId: "api-mesh-local", estimatedVramMiB: 16_000, allowCrossHostOverflow: true },
            candidates: [{ agentKey: "exec_1", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", role: "coder", executionMode: "pure-inference", reasoningEffort: null }],
            timeoutMs: 1_000,
            signal: new AbortController().signal,
          }),
        /exceed 80°C thermal ceiling/i,
      );

      setTimeout(() => {
        tempC = 79;
      }, 40);
      const cooled = await coord.acquireLease({
        runId: "t5-therm",
        dispatchId: "d-cool",
        epoch: 1,
        hint: { canonicalModelId: "qwen4", requiresVisionInputs: false, requiresTools: true, preferredAccountId: "api-mesh-local", estimatedVramMiB: 16_000, allowCrossHostOverflow: true },
        candidates: [{ agentKey: "exec_1", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", role: "coder", executionMode: "pure-inference", reasoningEffort: null }],
        timeoutMs: 1_000,
        signal: new AbortController().signal,
      });
      assert.deepEqual(cooled.gpuIds, [0]);
      await cooled.release("ok");
    } finally {
      coord.close();
    }
  });

  it("MultiProviderOrchestratorRunner recovers <|channel>thought unclosed stream and classifies 409 context overflow as error", async () => {
    const localCat = makeServerCatalogEntry("api-mesh-local", "qwen4", "local", 16_000);
    const museProfile = inferAgentCapabilityProfile({ providerId: "muse", modelId: "muse-wonder-full-1.0", locality: "cloud" });
    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" },
      executors: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "pure-inference" }],
      catalog: [
        localCat,
        {
          refKey: "muse::muse-wonder-full-1.0",
          providerId: "muse",
          providerDisplayName: "Muse",
          accountId: null,
          accountLabel: "Muse",
          modelId: "muse-wonder-full-1.0",
          canonicalId: null,
          displayLabel: "Muse",
          description: null,
          locality: "cloud",
          available: true,
          unavailableReason: null,
          isCanonicalDuplicate: false,
          aliasFor: null,
          profile: museProfile,
        },
      ],
      strategy: "fast-delegate",
      workspaceAccess: "read-only",
    });

    let step = 0;
    const channelRunner = new MultiProviderOrchestratorRunner({
      startSession: async () => {
        throw new Error("unused");
      },
      subscribe: () => () => undefined,
      getDirectOpenAiEndpoint: () => ({ baseUrl: "http://127.0.0.1:19999/v1", apiKey: null, local: true }),
      fetchImpl: async () => {
        step += 1;
        if (step === 1) {
          return new Response(
            JSON.stringify({ choices: [{ finish_reason: "length", message: { content: "<|channel>thought\nreasoning..." } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [{ finish_reason: "stop", message: { content: "<channel|>\n### Key Findings\n- Recovered cleanly.\n### Confidence\nhigh" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const rec = await channelRunner.runExecutor({
      runId: "r-chan",
      wave: 1,
      dispatchId: "d-chan",
      executor: bp.executors[0]!,
      mode: "pure-inference",
      workspaceAccess: "read-only",
      taskTitle: "T",
      prompt: "P",
      rawInstructions: "P",
      startEpoch: 1,
      premiseIds: [],
      correlationGroup: "family:qwen",
      actionFingerprint: "fp-chan",
      costCategory: "primary",
      timeoutMs: 2_000,
      signal: new AbortController().signal,
    });
    assert.equal(rec.status, "completed");
    assert.equal(rec.text.includes("<channel|>"), false);
    assert.match(rec.text, /Recovered cleanly/);

    let overflowCalls = 0;
    const overflowRunner = new MultiProviderOrchestratorRunner({
      startSession: async () => {
        throw new Error("unused");
      },
      subscribe: () => () => undefined,
      getDirectOpenAiEndpoint: () => ({ baseUrl: "http://127.0.0.1:19999/v1", apiKey: null, local: true }),
      transientRetryDelaysMs: [10, 10],
      fetchImpl: async () => {
        overflowCalls += 1;
        return new Response(JSON.stringify({ error: { message: "maximum context length exceeded" } }), { status: 409 });
      },
    });
    const overflowRes = await overflowRunner.runExecutor({
      runId: "r-ovf",
      wave: 1,
      dispatchId: "d-ovf",
      executor: bp.executors[0]!,
      mode: "pure-inference",
      workspaceAccess: "read-only",
      taskTitle: "T",
      prompt: "P",
      rawInstructions: "P",
      startEpoch: 1,
      premiseIds: [],
      correlationGroup: "family:qwen",
      actionFingerprint: "fp-ovf",
      costCategory: "primary",
      timeoutMs: 2_000,
      signal: new AbortController().signal,
    });
    assert.equal(overflowRes.status, "failed");
    assert.equal(overflowRes.failureKind, "error");
    assert.equal(overflowCalls, 1);
  });

  it("[REGRESSION-BUG-7] failed reasoning-exhaustion returns burned usage on ExecutorRunResult so budgetLedger matches recordDirectUsage", async () => {
    const localCat = makeServerCatalogEntry("api-mesh-local", "qwen4", "local", 16_000);
    const museProfile = inferAgentCapabilityProfile({ providerId: "muse", modelId: "muse-wonder-full-1.0", locality: "cloud" });
    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" },
      executors: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "pure-inference" }],
      catalog: [
        localCat,
        {
          refKey: "muse::muse-wonder-full-1.0",
          providerId: "muse",
          providerDisplayName: "Muse",
          accountId: null,
          accountLabel: "Muse",
          modelId: "muse-wonder-full-1.0",
          canonicalId: null,
          displayLabel: "Muse",
          description: null,
          locality: "cloud",
          available: true,
          unavailableReason: null,
          isCanonicalDuplicate: false,
          aliasFor: null,
          profile: museProfile,
        },
      ],
      strategy: "fast-delegate",
      workspaceAccess: "read-only",
    });

    const recorded: number[] = [];
    const runner = new MultiProviderOrchestratorRunner({
      startSession: async () => {
        throw new Error("unused");
      },
      subscribe: () => () => undefined,
      getDirectOpenAiEndpoint: () => ({ baseUrl: "http://127.0.0.1:19999/v1", apiKey: null, local: true }),
      recordDirectUsage: (e) => recorded.push(e.usage.totalTokens),
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            choices: [{ finish_reason: "length", message: { content: "", reasoning_content: "stuck" } }],
            usage: { prompt_tokens: 100, completion_tokens: 500, total_tokens: 600 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    const res = await runner.runExecutor({
      runId: "r-exh",
      wave: 1,
      dispatchId: "d-exh",
      executor: bp.executors[0]!,
      mode: "pure-inference",
      workspaceAccess: "read-only",
      taskTitle: "T",
      prompt: "P",
      rawInstructions: "P",
      startEpoch: 1,
      premiseIds: [],
      correlationGroup: "family:qwen",
      actionFingerprint: "fp-exh",
      costCategory: "primary",
      timeoutMs: 2_000,
      signal: new AbortController().signal,
    });
    assert.equal(res.status, "failed");
    const directSum = recorded.reduce((a, b) => a + b, 0);
    assert.equal(directSum, 1_800);
    assert.equal(res.usage?.totalTokens, directSum);
  });

  it("AncillaServer :memory: + custom exec isolation exposes localRuntime=null and never leaks host GPUs", async () => {
    const server = new AncillaServer({
      host: "127.0.0.1",
      port: 0,
      dataDir: ":memory:",
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    try {
      const info = (server as unknown as { fleetPoller: BoundedFleetPoller }).fleetPoller.getClusterHardwareInfo();
      assert.equal(info.gpuCount, 0);
    } finally {
      await server.close();
    }
  });

  it("[REGRESSION-G2] wired 409 context overflow never triggers cross-host failover or inline serial retry", async () => {
    for (const msg of [
      'Endpoint returned HTTP 409: {"error":{"message":"maximum context length exceeded"}}',
      "Endpoint returned HTTP 409: exceeds max_model_len=32768",
      "Endpoint returned HTTP 409: prompt is too long for context",
      "Endpoint returned HTTP 409: too many input tokens",
    ]) {
      assert.equal(
        classifyPlacementOutcome({ status: "failed", text: "", usage: null, toolCalls: 0, error: msg, failureKind: "error" }, null, false),
        "ok",
      );
      assert.equal(isRetryableTransientError(msg), false);
    }

    const localCat = makeServerCatalogEntry("api-mesh-local", "qwen4", "local", 16_000);
    const peerCat = makeServerCatalogEntry("api-mesh-r15a22e08", "qwen4", "tailnet", 16_000);
    const museProfile = inferAgentCapabilityProfile({ providerId: "muse", modelId: "muse-wonder-full-1.0", locality: "cloud" });
    const museCat: OrchestratorCatalogEntry = {
      refKey: "muse::muse-wonder-full-1.0",
      providerId: "muse",
      providerDisplayName: "Muse",
      accountId: null,
      accountLabel: "Muse",
      modelId: "muse-wonder-full-1.0",
      canonicalId: null,
      displayLabel: "Muse",
      description: null,
      locality: "cloud",
      available: true,
      unavailableReason: null,
      isCanonicalDuplicate: false,
      aliasFor: null,
      profile: museProfile,
    };
    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" },
      executors: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "pure-inference" }],
      catalog: [localCat, peerCat, museCat],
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

    const runCase = async (twoHost: boolean) => {
      let httpCalls = 0;
      const hostsCalled: string[] = [];
      const runner = new MultiProviderOrchestratorRunner({
        startSession: async () => {
          throw new Error("unused");
        },
        subscribe: () => () => undefined,
        getDirectOpenAiEndpoint: (_providerId, accountId) => ({
          baseUrl: accountId === "api-mesh-r15a22e08" ? "http://127.0.0.1:19998/v1" : "http://127.0.0.1:19999/v1",
          apiKey: null,
          local: true,
        }),
        transientRetryDelaysMs: [5, 5],
        fetchImpl: async (input) => {
          httpCalls += 1;
          hostsCalled.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
          return new Response(JSON.stringify({ error: { message: "maximum context length exceeded" } }), { status: 409 });
        },
      });

      const coordinator: PlacementCoordinator = {
        async tryAcquireLease(req: PlacementLeaseRequest) {
          return this.acquireLease(req);
        },
        async acquireLease(req: PlacementLeaseRequest): Promise<PlacementLeaseGrant> {
          if (!req.excludeHostIds?.includes("calderon")) {
            return {
              leaseId: "l-calderon",
              selected: req.candidates[0]!,
              hostId: "calderon",
              gpuIds: [0],
              placementReason: "primary",
              decisionOverheadMs: 0.1,
              release: async () => undefined,
            };
          }
          if (twoHost && !req.excludeHostIds?.includes("r15a22e08")) {
            return {
              leaseId: "l-r15",
              selected: { ...req.candidates[0]!, accountId: "api-mesh-r15a22e08" },
              hostId: "r15a22e08",
              gpuIds: [0],
              placementReason: "failover",
              decisionOverheadMs: 0.1,
              release: async () => undefined,
            };
          }
          throw new Error('No eligible healthy hosts available for model "qwen4".');
        },
      };

      const res = await runOrchestratorEngine(
        {
          runId: twoHost ? "t5-g2-two" : "t5-g2-single",
          sessionId: twoHost ? "s-g2-two" : "s-g2-single",
          prompt: "Test 409 context overflow",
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
          placementCoordinator: coordinator,
          callOrchestrator: async ({ kind }) =>
            kind === "synthesize"
              ? { text: "## Resolution\nOverflowed.", usage: null }
              : {
                  text: JSON.stringify({
                    action: "dispatch",
                    waveGoal: "Run qwen4",
                    thought: "Go",
                    dispatches: [{ agentKey: "exec_1", taskTitle: "Task", instructions: "Do task", mode: "pure-inference", dependsOnArtifacts: [] }],
                  }),
                  usage: null,
                },
          runExecutor: (req) => runner.runExecutor(req),
        },
        new AbortController().signal,
      );

      return { httpCalls, hostsCalled, res };
    };

    const twoHostOut = await runCase(true);
    assert.equal(twoHostOut.httpCalls, 1, "2-host failover must not retry 409 context overflow on alternate host");
    assert.equal(twoHostOut.hostsCalled.length, 1);
    assert.equal(Boolean(twoHostOut.res.view.waves[0]?.dispatches[0]?.retried), false);
    assert.equal(twoHostOut.res.view.waves[0]?.dispatches[0]?.status, "failed");

    const singleHostOut = await runCase(false);
    assert.equal(singleHostOut.httpCalls, 1, "single-host inline retry must not re-queue 409 context overflow");
    assert.equal(Boolean(singleHostOut.res.view.waves[0]?.dispatches[0]?.retried), false);
    assert.equal(singleHostOut.res.view.waves[0]?.dispatches[0]?.status, "failed");
  });

  it("[REGRESSION-G3] mid-recovery transport throw preserves burned tokens across recordDirectUsage, ExecutorRunResult, and budgetLedger", async () => {
    const localCat = makeServerCatalogEntry("api-mesh-local", "qwen4", "local", 16_000);
    const museProfile = inferAgentCapabilityProfile({ providerId: "muse", modelId: "muse-wonder-full-1.0", locality: "cloud" });
    const museCat: OrchestratorCatalogEntry = {
      refKey: "muse::muse-wonder-full-1.0",
      providerId: "muse",
      providerDisplayName: "Muse",
      accountId: null,
      accountLabel: "Muse",
      modelId: "muse-wonder-full-1.0",
      canonicalId: null,
      displayLabel: "Muse",
      description: null,
      locality: "cloud",
      available: true,
      unavailableReason: null,
      isCanonicalDuplicate: false,
      aliasFor: null,
      profile: museProfile,
    };
    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" },
      executors: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "pure-inference" }],
      catalog: [localCat, museCat],
      strategy: "fast-delegate",
      workspaceAccess: "read-only",
    });

    const isolatedRecorded: number[] = [];
    let isolatedCall = 0;
    const isolatedRunner = new MultiProviderOrchestratorRunner({
      startSession: async () => {
        throw new Error("unused");
      },
      subscribe: () => () => undefined,
      getDirectOpenAiEndpoint: () => ({ baseUrl: "http://127.0.0.1:19999/v1", apiKey: null, local: true }),
      recordDirectUsage: (e) => isolatedRecorded.push(e.usage.totalTokens),
      fetchImpl: async () => {
        isolatedCall += 1;
        if (isolatedCall === 1) {
          return new Response(
            JSON.stringify({
              choices: [{ finish_reason: "length", message: { content: "", reasoning_content: "stuck" } }],
              usage: { prompt_tokens: 100, completion_tokens: 500, total_tokens: 600 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error("ECONNRESET");
      },
    });
    const isolatedRes = await isolatedRunner.runExecutor({
      runId: "r-g3-iso",
      wave: 1,
      dispatchId: "d-g3-iso",
      executor: bp.executors[0]!,
      mode: "pure-inference",
      workspaceAccess: "read-only",
      taskTitle: "T",
      prompt: "P",
      rawInstructions: "P",
      startEpoch: 1,
      premiseIds: [],
      correlationGroup: "family:qwen",
      actionFingerprint: "fp-g3-iso",
      costCategory: "primary",
      timeoutMs: 2_000,
      signal: new AbortController().signal,
    });
    assert.equal(isolatedRes.status, "failed");
    assert.equal(isolatedRecorded.reduce((a, b) => a + b, 0), 600);
    assert.equal(isolatedRes.usage?.totalTokens, 600);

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
    const wiredRecorded: number[] = [];
    let wiredCall = 0;
    const wiredRunner = new MultiProviderOrchestratorRunner({
      startSession: async () => {
        throw new Error("unused");
      },
      subscribe: () => () => undefined,
      getDirectOpenAiEndpoint: () => ({ baseUrl: "http://127.0.0.1:19999/v1", apiKey: null, local: true }),
      recordDirectUsage: (e) => wiredRecorded.push(e.usage.totalTokens),
      fetchImpl: async () => {
        wiredCall += 1;
        if (wiredCall === 1) {
          return new Response(
            JSON.stringify({
              choices: [{ finish_reason: "length", message: { content: "", reasoning_content: "stuck" } }],
              usage: { prompt_tokens: 100, completion_tokens: 500, total_tokens: 600 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error("ECONNRESET");
      },
    });
    const wiredRes = await runOrchestratorEngine(
      {
        runId: "t5-g3-wired",
        sessionId: "s-g3-wired",
        prompt: "Test mid-recovery throw usage reconciliation",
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
        callOrchestrator: async ({ kind }) =>
          kind === "synthesize"
            ? { text: "## Resolution\nFailed.", usage: null }
            : {
                text: JSON.stringify({
                  action: "dispatch",
                  waveGoal: "Run qwen4",
                  thought: "Go",
                  dispatches: [{ agentKey: "exec_1", taskTitle: "Task", instructions: "Do task", mode: "pure-inference", dependsOnArtifacts: [] }],
                }),
                usage: null,
              },
        runExecutor: (req) => wiredRunner.runExecutor(req),
      },
      new AbortController().signal,
    );

    const directSum = wiredRecorded.reduce((a, b) => a + b, 0);
    assert.equal(directSum, 600);
    assert.equal(wiredRes.view.usage.totalTokens, 600);
    assert.equal(wiredRes.view.budgetLedger?.totalTokens, 600);
  });
});
