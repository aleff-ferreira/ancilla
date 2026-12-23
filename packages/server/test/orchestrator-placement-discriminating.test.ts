import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  OrchestratorTruthMaintenanceGraph,
  compileTeamBlueprint,
  inferAgentCapabilityProfile,
  makeModelRefKey,
  normalizeOrchestratorConfig,
  runOrchestratorEngine,
  selectExecutionRegime,
  type DispatchLease,
  type OrchestratorAgentSelection,
  type OrchestratorCatalogEntry,
  type OrchestratorConfig,
  type OrchestratorHardwareInfo,
} from "@ancilla/daemon";
import type { FleetExecFn, FleetHttpProbeFn } from "../src/companion/fleet.js";
import { handleMeshRequest, MeshCache } from "../src/companion/mesh.js";
import { buildOrchestratorCatalog, type OrchestratorCatalogHost } from "../src/orchestrator/catalog.js";
import { MultiProviderOrchestratorRunner } from "../src/orchestrator/runner.js";
import type { RuntimeExecFn } from "../src/runtime/binary.js";
import { DEFAULT_LOCAL_RUNTIME_CONFIG, writeLocalRuntimeConfig } from "../src/runtime/catalog.js";
import {
  LocalRuntimeManager,
  planGpuPlacement,
  type LocalRuntimeSpawnerFn,
} from "../src/runtime/manager.js";
import {
  runPlacementDiscriminatingSuite,
  VirtualEventClock,
} from "./placement-harness.js";

const tempDirs: string[] = [];
after(async () => {
  for (const d of tempDirs) {
    await rm(d, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildSyntheticGgufV3(
  entries: Array<{ key: string; type: "string" | "uint32"; value: string | number }>,
): Buffer {
  const parts: Buffer[] = [];
  const pushU32 = (v: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(v, 0);
    parts.push(b);
  };
  const pushU64 = (v: number) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(v), 0);
    parts.push(b);
  };
  const pushStr = (s: string) => {
    const raw = Buffer.from(s, "utf8");
    pushU64(raw.length);
    parts.push(raw);
  };
  parts.push(Buffer.from("GGUF", "ascii"));
  pushU32(3);
  pushU64(8);
  pushU64(entries.length);
  for (const e of entries) {
    pushStr(e.key);
    if (e.type === "string") {
      pushU32(8);
      pushStr(String(e.value));
    } else {
      pushU32(4);
      pushU32(Number(e.value));
    }
  }
  return Buffer.concat(parts);
}

function mkLocalCatalogEntry(params: {
  accountId: string | null;
  accountLabel: string;
  modelId: string;
  canonicalId: string;
  locality: "local" | "tailnet" | "cloud";
  providerId?: "api" | "muse" | "codex";
  estimatedVramMiB?: number;
  parallelSlots?: number;
  hasVision?: boolean;
  isMoe?: boolean;
}): OrchestratorCatalogEntry {
  const providerId = params.providerId ?? "api";
  const profile = inferAgentCapabilityProfile({
    providerId,
    modelId: params.modelId,
    locality: params.locality,
    estimatedVramMiB: params.estimatedVramMiB ?? null,
    parallelSlots: params.parallelSlots ?? null,
    hasVision: params.hasVision,
    isMoe: params.isMoe,
  });
  return {
    refKey: makeModelRefKey(providerId, params.accountId, params.modelId),
    providerId,
    providerDisplayName: providerId === "api" ? "Ancilla Mesh" : providerId,
    accountId: params.accountId,
    accountLabel: params.accountLabel,
    modelId: params.modelId,
    canonicalId: params.canonicalId,
    displayLabel: `${params.modelId} (${params.accountLabel})`,
    description: null,
    locality: params.locality,
    available: true,
    unavailableReason: null,
    isCanonicalDuplicate: false,
    aliasFor: null,
    profile,
  };
}

const CALDERON_HARDWARE: OrchestratorHardwareInfo = {
  gpuCount: 2,
  totalGpuVramMiB: 49_128,
  gpus: [
    { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 44, memoryTotalMiB: 24_564 },
    { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 18, memoryTotalMiB: 24_564 },
  ],
};

describe("F1 Baseline Bottleneck Proof (T-B1 to T-B6) and Preserved Contracts", () => {
  it("T-B1: proves static accountId pinning, separate tailnet gpuGroupKey, zero overflow, and unrecovered peer loss", async () => {
    const catalogHost: OrchestratorCatalogHost = {
      listProviders: async () => ({
        providers: [
          {
            id: "muse",
            displayName: "Muse",
            binary: { available: true },
            defaultAuth: { state: "authenticated" },
            accounts: [],
          },
          {
            id: "api",
            displayName: "Ancilla Mesh",
            accounts: [
              { id: "api-mesh-local", name: "Calderon", apiKind: "openai", apiBaseUrl: "http://127.0.0.1:8787/api/mesh/v1" },
              { id: "api-mesh-r15a22e08", name: "R15A22E08", apiKind: "openai", apiBaseUrl: "http://100.66.76.64:8787/api/mesh/v1" },
            ],
          },
        ],
      }),
      resolveModelsForScope: async (providerId, accountId) => {
        if (providerId === "muse") {
          return { models: [{ modelId: "muse-wonder-full-1.0", displayLabel: "Muse Wonder" }] };
        }
        return {
          models: [
            {
              modelId: "qwen4-9b",
              canonicalId: "unsloth/qwen4-9b-gguf",
              parallelSlots: 2,
              hasVision: false,
            },
          ],
        };
      },
      localRuntime: null,
    };

    const snap = await buildOrchestratorCatalog(catalogHost);
    const localEntry = snap.models.find((m) => m.accountId === "api-mesh-local" && m.modelId === "qwen4-9b");
    const peerEntry = snap.models.find((m) => m.accountId === "api-mesh-r15a22e08" && m.modelId === "qwen4-9b");
    assert.ok(localEntry && peerEntry, "catalog must discover both local and tailnet qwen4-9b");
    assert.equal(localEntry.locality, "local");
    assert.equal(peerEntry.locality, "tailnet");

    const orchestrator: OrchestratorAgentSelection = { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" };
    const executors: OrchestratorAgentSelection[] = [
      { agentKey: "exec_local", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-9b", executionMode: "pure-inference" },
      { agentKey: "exec_peer", providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4-9b", executionMode: "pure-inference" },
    ];
    const blueprint = compileTeamBlueprint({
      orchestrator,
      executors,
      catalog: snap.models,
      hardware: CALDERON_HARDWARE,
    });

    // B1 evidence: separate gpuGroupKey namespaces and static accountId pinning
    assert.equal(blueprint.executors[0]?.accountId, "api-mesh-local");
    assert.equal(blueprint.executors[1]?.accountId, "api-mesh-r15a22e08");
    assert.equal(blueprint.executors[1]?.gpuGroupKey, "tailnet:api-mesh-r15a22e08:unsloth/qwen4-9b-gguf");

    const config: OrchestratorConfig = normalizeOrchestratorConfig(
      {
        orchestrator,
        executors,
        strategy: "adaptive", executionRegime: "coordinated-team",
        verificationPolicy: "off",
        workspaceAccess: "read-only",
        maxWaves: 3,
        maxParallel: 4,
        executorTimeoutMs: 10_000,
        orchestratorTimeoutMs: 10_000,
        harborPolicy: "off",
        txnIsolation: "off",
      },
      false,
    );

    const observedAccounts: Array<{ agentKey: string; accountId: string | null }> = [];
    let planStep = 0;
    const outcome = await runOrchestratorEngine(
      {
        runId: "tb1-run",
        sessionId: "tb1-sess",
        prompt: "Test B1 static pinning",
        config,
        blueprint,
        workspaceSnapshot: null,
        threadContext: null,
        hasWorkspace: false,
        createdAt: "2026-12-13T00:00:00.000Z",
        stopWritesSynthesis: false,
      },
      {
        now: () => Date.now(),
        onUpdate: () => undefined,
        onCheckpoint: async () => undefined,
        callOrchestrator: async (req) => {
          if (req.kind === "synthesize") return { text: "done", usage: null };
          planStep += 1;
          if (planStep === 1) {
            return {
              usage: null,
              text: JSON.stringify({
                thought: "Dispatch to pinned local and pinned peer",
                action: "dispatch",
                waveGoal: "Test B1",
                dispatches: [
                  { agentKey: "exec_local", taskTitle: "Local job", instructions: "Run on local", mode: "pure-inference" },
                  { agentKey: "exec_peer", taskTitle: "Peer job", instructions: "Run on peer", mode: "pure-inference" },
                ],
              }),
            };
          }
          return {
            usage: null,
            text: JSON.stringify({ thought: "finish", action: "synthesize", waveGoal: "done", dispatches: [], synthesisGuidance: null }),
          };
        },
        runExecutor: async (req) => {
          observedAccounts.push({ agentKey: req.executor.agentKey, accountId: req.executor.accountId });
          if (req.executor.accountId === "api-mesh-local") {
            return { status: "failed", text: "", usage: null, toolCalls: 0, error: "Endpoint returned HTTP 409: runtime_busy" };
          }
          return { status: "failed", text: "", usage: null, toolCalls: 0, error: "fetch failed: ECONNRESET" };
        },
      },
      new AbortController().signal,
    );

    const redirectedCount = observedAccounts.filter(
      (a) =>
        (a.agentKey === "exec_local" && a.accountId !== "api-mesh-local") ||
        (a.agentKey === "exec_peer" && a.accountId !== "api-mesh-r15a22e08"),
    ).length;
    assert.equal(redirectedCount, 0, "B1: static accountId pinning causes 0 cross-host overflow redirects");
    const failedPeerDispatches = outcome.view.waves.flatMap((w) => w.dispatches).filter((d) => d.agentKey === "exec_peer" && d.status === "failed");
    assert.equal(failedPeerDispatches.length, 1, "B1: peer loss leaves 1 unrecovered failed dispatch");
  });

  it("T-B2: unlocks multi-slot text-only concurrency on qwen4 and medgemma while keeping vision-input serialization", async () => {
    const qwenProf = inferAgentCapabilityProfile({
      providerId: "api",
      modelId: "qwen4-uncensored",
      locality: "local",
      estimatedVramMiB: 36_792,
      parallelSlots: 2,
    });
    const medProf = inferAgentCapabilityProfile({
      providerId: "api",
      modelId: "medgemma",
      locality: "local",
      estimatedVramMiB: 26_358,
      parallelSlots: 2,
    });
    assert.equal(qwenProf.hasVision, true);
    assert.equal(qwenProf.parallelSlots, 2);
    assert.equal(medProf.hasVision, true);
    assert.equal(medProf.parallelSlots, 2);

    const catalog: OrchestratorCatalogEntry[] = [
      mkLocalCatalogEntry({ providerId: "muse", accountId: null, accountLabel: "Muse", modelId: "muse-wonder-full-1.0", canonicalId: "muse-wonder-full-1.0", locality: "cloud" }),
      mkLocalCatalogEntry({ accountId: "api-mesh-local", accountLabel: "Calderon", modelId: "qwen4-uncensored", canonicalId: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF", locality: "local", estimatedVramMiB: 36_792, parallelSlots: 2, isMoe: true }),
      mkLocalCatalogEntry({ accountId: "api-mesh-local", accountLabel: "Calderon", modelId: "medgemma", canonicalId: "unsloth/medgemma-2-26B-A4B-it-GGUF", locality: "local", estimatedVramMiB: 26_358, parallelSlots: 2, isMoe: true }),
    ];
    const orchestrator: OrchestratorAgentSelection = { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" };
    const executors: OrchestratorAgentSelection[] = [
      { agentKey: "exec_qwen4", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-uncensored", executionMode: "read-only" },
    ];
    const blueprint = compileTeamBlueprint({ orchestrator, executors, catalog, hardware: CALDERON_HARDWARE });
    const qwenGroup = blueprint.gpuSchedule.cohostGroups.find((g) => g.canonicalModelId.includes("Qwen4"));
    assert.ok(qwenGroup);
    assert.equal(qwenGroup.maxGroupParallel, 2, "F3: parallelSlots=2 must not be overridden by static hasVision");
    assert.equal(qwenGroup.serializationReason, null);

    // 1) Text-only wave utilizes all 2 slots concurrently
    const clock = new VirtualEventClock();
    let inFlight = 0;
    let peakInFlight = 0;
    let planStep = 0;
    const config = normalizeOrchestratorConfig(
      { orchestrator, executors, strategy: "adaptive", executionRegime: "coordinated-team", verificationPolicy: "off", workspaceAccess: "read-only", maxWaves: 2, maxParallel: 4, harborPolicy: "off", txnIsolation: "off" },
      false,
    );
    await clock.runUntil(
      runOrchestratorEngine(
        { runId: "tb2-text", sessionId: "tb2-text", prompt: "Text-only qwen4 concurrency (0 images)", config, blueprint, workspaceSnapshot: null, threadContext: null, hasWorkspace: false, createdAt: "2026-12-13T00:00:00.000Z", stopWritesSynthesis: false },
        {
          now: () => clock.nowMs,
          onUpdate: () => undefined,
          onCheckpoint: async () => undefined,
          callOrchestrator: async (req) => {
            if (req.kind === "synthesize") return { text: "ok", usage: null };
            planStep += 1;
            if (planStep === 1) {
              return {
                usage: null,
                text: JSON.stringify({
                  thought: "2 text-only qwen4 dispatches",
                  action: "dispatch",
                  waveGoal: "Text-only qwen4",
                  dispatches: [
                    { agentKey: "exec_qwen4", taskTitle: "Text 1", instructions: "Text only", mode: "pure-inference" },
                    { agentKey: "exec_qwen4", taskTitle: "Text 2", instructions: "Text only", mode: "pure-inference" },
                  ],
                }),
              };
            }
            return { usage: null, text: JSON.stringify({ thought: "done", action: "synthesize", waveGoal: "done", dispatches: [], synthesisGuidance: null }) };
          },
          runExecutor: async (req) => {
            inFlight += 1;
            peakInFlight = Math.max(peakInFlight, inFlight);
            await clock.sleep(100, req.signal);
            inFlight -= 1;
            return { status: "completed", text: "ok", usage: null, toolCalls: 0, error: null };
          },
        },
        new AbortController().signal,
      ),
    );
    assert.equal(peakInFlight, 2, "F3: peak concurrent text-only qwen4 dispatches uses all 2 slots");
    assert.equal(clock.nowMs, 100, "F3: concurrent 2x100ms completes in 100ms");

    // 2) Vision-input dispatches still serialize safely to 1
    const visionClock = new VirtualEventClock();
    let vInFlight = 0;
    let vPeak = 0;
    let vPlanStep = 0;
    await visionClock.runUntil(
      runOrchestratorEngine(
        { runId: "tb2-vision", sessionId: "tb2-vision", prompt: "Inspect diagram.png", config, blueprint, workspaceSnapshot: null, threadContext: null, hasWorkspace: true, createdAt: "2026-12-13T00:00:00.000Z", stopWritesSynthesis: false },
        {
          now: () => visionClock.nowMs,
          onUpdate: () => undefined,
          onCheckpoint: async () => undefined,
          callOrchestrator: async (req) => {
            if (req.kind === "synthesize") return { text: "ok", usage: null };
            vPlanStep += 1;
            if (vPlanStep === 1) {
              return {
                usage: null,
                text: JSON.stringify({
                  thought: "2 vision qwen4 dispatches",
                  action: "dispatch",
                  waveGoal: "Vision qwen4",
                  dispatches: [
                    { agentKey: "exec_qwen4", taskTitle: "Vision 1", instructions: "Inspect diagram.png", mode: "read-only" },
                    { agentKey: "exec_qwen4", taskTitle: "Vision 2", instructions: "Inspect scan.png", mode: "read-only" },
                  ],
                }),
              };
            }
            return { usage: null, text: JSON.stringify({ thought: "done", action: "synthesize", waveGoal: "done", dispatches: [], synthesisGuidance: null }) };
          },
          runExecutor: async (req) => {
            vInFlight += 1;
            vPeak = Math.max(vPeak, vInFlight);
            await visionClock.sleep(100, req.signal);
            vInFlight -= 1;
            return { status: "completed", text: "ok", usage: null, toolCalls: 0, error: null };
          },
        },
        new AbortController().signal,
      ),
    );
    assert.equal(vPeak, 1, "F3: vision-input dispatches serialize to 1 concurrent slot");
    assert.equal(visionClock.nowMs, 200, "F3: serialized vision 2x100ms takes 200ms");
  });

  it("T-B3: uses F4 subset cohostPacks to run medgemma+cellgemma concurrently before qwen4-uncensored", async () => {
    const catalog: OrchestratorCatalogEntry[] = [
      mkLocalCatalogEntry({ providerId: "muse", accountId: null, accountLabel: "Muse", modelId: "muse-wonder-full-1.0", canonicalId: "muse-wonder-full-1.0", locality: "cloud" }),
      mkLocalCatalogEntry({ accountId: "api-mesh-local", accountLabel: "Calderon", modelId: "qwen4-uncensored", canonicalId: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF", locality: "local", estimatedVramMiB: 36_792, parallelSlots: 2 }),
      mkLocalCatalogEntry({ accountId: "api-mesh-local", accountLabel: "Calderon", modelId: "medgemma", canonicalId: "unsloth/medgemma-2-26B-A4B-it-GGUF", locality: "local", estimatedVramMiB: 26_358, parallelSlots: 2 }),
      mkLocalCatalogEntry({ accountId: "api-mesh-local", accountLabel: "Calderon", modelId: "cellgemma", canonicalId: "google/cellgemma-e4b", locality: "local", estimatedVramMiB: 14_746, parallelSlots: 1, hasVision: false }),
    ];
    const orchestrator: OrchestratorAgentSelection = { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" };
    const executors: OrchestratorAgentSelection[] = [
      { agentKey: "exec_qwen4", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-uncensored", executionMode: "pure-inference" },
      { agentKey: "exec_medgemma", providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "pure-inference" },
      { agentKey: "exec_cellgemma", providerId: "api", accountId: "api-mesh-local", modelId: "cellgemma", executionMode: "pure-inference" },
    ];
    const blueprint = compileTeamBlueprint({ orchestrator, executors, catalog, hardware: CALDERON_HARDWARE });
    assert.equal(blueprint.gpuSchedule.localBatchingActive, true, "F4: total 77.9 GiB > 47_080 MiB requires subset packs");
    assert.equal(blueprint.gpuSchedule.cohostPacks?.length, 2, "F4: packs medgemma+cellgemma (41_104) and qwen4-uncensored (36_792)");
    assert.equal(blueprint.gpuSchedule.cohostGroups.every((g) => Boolean(g.cohostGroupId)), true);

    const clock = new VirtualEventClock();
    let inFlight = 0;
    let peakInFlight = 0;
    let planStep = 0;
    const config = normalizeOrchestratorConfig(
      { orchestrator, executors, strategy: "adaptive", executionRegime: "coordinated-team", verificationPolicy: "off", workspaceAccess: "read-only", maxWaves: 2, maxParallel: 4, harborPolicy: "off", txnIsolation: "off" },
      false,
    );
    await clock.runUntil(
      runOrchestratorEngine(
        { runId: "tb3", sessionId: "tb3", prompt: "Test F4 subset cohostPacks", config, blueprint, workspaceSnapshot: null, threadContext: null, hasWorkspace: false, createdAt: "2026-12-13T00:00:00.000Z", stopWritesSynthesis: false },
        {
          now: () => clock.nowMs,
          onUpdate: () => undefined,
          onCheckpoint: async () => undefined,
          callOrchestrator: async (req) => {
            if (req.kind === "synthesize") return { text: "ok", usage: null };
            planStep += 1;
            if (planStep === 1) {
              return {
                usage: null,
                text: JSON.stringify({
                  thought: "Dispatch medgemma, cellgemma, qwen4",
                  action: "dispatch",
                  waveGoal: "Test F4",
                  dispatches: [
                    { agentKey: "exec_medgemma", taskTitle: "Med", instructions: "med", mode: "pure-inference" },
                    { agentKey: "exec_cellgemma", taskTitle: "Cell", instructions: "cell", mode: "pure-inference" },
                    { agentKey: "exec_qwen4", taskTitle: "Qwen", instructions: "qwen", mode: "pure-inference" },
                  ],
                }),
              };
            }
            return { usage: null, text: JSON.stringify({ thought: "done", action: "synthesize", waveGoal: "done", dispatches: [], synthesisGuidance: null }) };
          },
          runExecutor: async (req) => {
            inFlight += 1;
            peakInFlight = Math.max(peakInFlight, inFlight);
            await clock.sleep(100, req.signal);
            inFlight -= 1;
            return { status: "completed", text: "ok", usage: null, toolCalls: 0, error: null };
          },
        },
        new AbortController().signal,
      ),
    );
    assert.equal(peakInFlight, 2, "F4: medgemma+cellgemma co-host concurrently in Pack 1");
    assert.equal(clock.nowMs, 200, "F4: 2 packs x 100ms = 200ms wall time (down from 300ms)");
  });

  it("T-B4: keeps single-GPU MoE fitMode='on', preserves mesh 409 guard, and retries 409 in directChatCompletion", async () => {
    const dual4090 = [
      { index: 0, name: "RTX 4090", memoryUsedMiB: 44, memoryTotalMiB: 24_564, utilizationPct: 2, temperatureC: 51 },
      { index: 1, name: "RTX 4090", memoryUsedMiB: 18, memoryTotalMiB: 24_564, utilizationPct: 4, temperatureC: 51 },
    ];
    const medPlan = planGpuPlacement({
      model: { sizeBytes: 24_200 * 1024 * 1024, backend: "llama.cpp", isMoe: true, contextLength: 131_072, hasVision: true, hasMtp: false, loadSettings: { contextLength: 131_072, parallelSlots: 2, kvCacheType: "q8_0" } },
      gpus: dual4090,
      resident: [],
      cohostPolicy: "auto",
    });
    assert.equal(medPlan.gpuIds.length, 1, "F5a: idle medgemma fits on 1 GPU with --fit on, leaving GPU 0 free");
    assert.equal(medPlan.fitMode, "on");

    const qwenPlan = planGpuPlacement({
      model: { sizeBytes: 54_000 * 1024 * 1024, backend: "llama.cpp", isMoe: true, contextLength: 65_536, hasVision: true, hasMtp: false, loadSettings: { contextLength: 65_536, parallelSlots: 2, kvCacheType: "q8_0" } },
      gpus: dual4090,
      resident: [],
      cohostPolicy: "auto",
    });
    assert.deepEqual(qwenPlan.gpuIds, [0, 1]);
    assert.equal(qwenPlan.fitMode, "on");

    const busyGpus = [
      { index: 0, name: "RTX 4090", memoryUsedMiB: 14_500, memoryTotalMiB: 24_564, utilizationPct: 80, temperatureC: 62 },
      { index: 1, name: "RTX 4090", memoryUsedMiB: 14_500, memoryTotalMiB: 24_564, utilizationPct: 80, temperatureC: 62 },
    ];
    const busyConflict = planGpuPlacement({
      model: { sizeBytes: 12_800 * 1024 * 1024, backend: "transformers", isMoe: false, contextLength: 16_384, hasVision: false, hasMtp: false, loadSettings: { contextLength: 16_384, parallelSlots: 1 } },
      gpus: busyGpus,
      resident: [{ instanceId: "medgemma-1", gpuIds: [0, 1], activeRequests: 1, lastUsedAt: 1, estimatedVramMiB: medPlan.estimatedVramMiB, status: "ready" }],
      cohostPolicy: "auto",
    });
    assert.ok(busyConflict.conflictReason, "Preserved: concurrent second model hits immediate conflictReason");
    assert.equal(busyConflict.blockedByStarting, undefined);

    // 2) Real LocalRuntimeManager + handleMeshRequest still returns HTTP 409 immediately when model-a is active
    const dir = await makeTempDir("ancilla-tb4-mesh-");
    const dataDir = join(dir, "data");
    const hfHub = join(dir, "hf");
    const binDir = join(dir, "bin");
    await mkdir(dataDir, { recursive: true });
    await mkdir(binDir, { recursive: true });
    const fakeLlama = join(binDir, "llama-server");
    await writeFile(fakeLlama, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const workerScript = join(dir, "fast-worker.mjs");
    await writeFile(
      workerScript,
      `import http from "node:http";
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1] || "0");
const srv = http.createServer((req, res) => {
  if ((req.url || "").startsWith("/health")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ id: "c1", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }] }));
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => { srv.closeAllConnections?.(); srv.close(() => process.exit(0)); });
`,
    );
    const gguf = buildSyntheticGgufV3([
      { key: "general.architecture", type: "string", value: "llama" },
      { key: "llama.context_length", type: "uint32", value: 32768 },
    ]);
    await mkdir(join(hfHub, "models--TestOrg--ModelA-GGUF", "snapshots", "rev-a"), { recursive: true });
    await mkdir(join(hfHub, "models--TestOrg--ModelB-GGUF", "snapshots", "rev-b"), { recursive: true });
    await writeFile(join(hfHub, "models--TestOrg--ModelA-GGUF", "snapshots", "rev-a", "A.gguf"), Buffer.concat([gguf, Buffer.alloc(1024)]));
    await writeFile(join(hfHub, "models--TestOrg--ModelB-GGUF", "snapshots", "rev-b", "B.gguf"), Buffer.concat([gguf, Buffer.alloc(1024)]));
    writeLocalRuntimeConfig(dataDir, {
      ...DEFAULT_LOCAL_RUNTIME_CONFIG,
      llamaServerPath: fakeLlama,
      hfCacheDir: hfHub,
      cohostPolicy: "always-evict",
      keepKvOnUnload: false,
      aliases: [
        { name: "model-a", target: "TestOrg/ModelA-GGUF", loadSettings: { contextLength: 8192 } },
        { name: "model-b", target: "TestOrg/ModelB-GGUF", loadSettings: { contextLength: 8192 } },
      ],
    });

    const spawner: LocalRuntimeSpawnerFn = (spec) => ({
      child: spawn(process.execPath, [workerScript, ...spec.args], { env: spec.env, stdio: ["ignore", "pipe", "pipe"] }),
      ...(spec.apiKeyFile ? { apiKeyFile: spec.apiKeyFile } : {}),
    });
    const runtimeExec: RuntimeExecFn = async (_f, args) => {
      if (args.includes("--version")) return { stdout: "version: 1.1.0 (build 13000)\n", stderr: "" };
      if (args.includes("--list-devices")) return { stdout: "Available devices:\n  CUDA0: RTX 4090 (24564 MiB, 23000 MiB free)\n", stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const fleetExec: FleetExecFn = async (file) => {
      if (file === "nvidia-smi") return { stdout: "0, NVIDIA GeForce RTX 4090, 100, 24564, 0, 45, 20.0\n", stderr: "" };
      throw new Error("no tailscale");
    };
    const manager = new LocalRuntimeManager({ dataDir, exec: fleetExec, runtimeExec, spawner, loadTimeoutMs: 5_000 });
    const meshCache = new MeshCache();
    let meshSrv: HttpServer | null = null;
    let openaiAttempts = 0;
    let mockOpenAi: HttpServer | null = null;

    try {
      const leaseA = await manager.ensureModelReady("model-a", { acquireLease: true });
      meshSrv = createServer((req: IncomingMessage, res: ServerResponse) => {
        void handleMeshRequest(req, res, req.url ?? "/", {
          version: "0.48.3",
          backendConfig: () => ({ backendApiKeys: {} }),
          localRuntime: manager,
          exec: fleetExec,
          cache: meshCache,
        });
      });
      await new Promise<void>((r) => meshSrv!.listen(0, "127.0.0.1", () => r()));
      const addr = meshSrv.address();
      const meshPort = typeof addr === "object" && addr ? addr.port : 0;
      const resp = await fetch(`http://127.0.0.1:${meshPort}/api/mesh/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-ancilla-wait-timeout-ms": "0",
        },
        body: JSON.stringify({ model: "model-b", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(resp.status, 409, "Preserved: handleMeshRequest returns HTTP 409 immediately while model-a is active");
      const errPayload = (await resp.json()) as { error?: { type?: string } };
      assert.equal(errPayload.error?.type, "runtime_busy");
      leaseA.releaseLease?.();

      // 3) Real MultiProviderOrchestratorRunner.runExecutor (pure-inference) retries 409 runtime_busy and succeeds
      mockOpenAi = createServer((req, res) => {
        req.resume();
        req.on("end", () => {
          openaiAttempts += 1;
          if (openaiAttempts === 1) {
            res.writeHead(409, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "runtime_busy" } }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "c", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }] }));
        });
      });
      await new Promise<void>((r) => mockOpenAi!.listen(0, "127.0.0.1", () => r()));
      const oaiAddr = mockOpenAi.address();
      const oaiPort = typeof oaiAddr === "object" && oaiAddr ? oaiAddr.port : 0;

      const runner = new MultiProviderOrchestratorRunner({
        startSession: async () => {
          throw new Error("unused");
        },
        subscribe: () => () => undefined,
        getDirectOpenAiEndpoint: () => ({ baseUrl: `http://127.0.0.1:${oaiPort}/v1`, apiKey: null, local: true }),
        transientRetryDelaysMs: [10, 20],
      });
      const entry = mkLocalCatalogEntry({ accountId: "api-mesh-local", accountLabel: "Calderon", modelId: "cellgemma", canonicalId: "google/cellgemma-e4b", locality: "local" });
      const resExec = await runner.runExecutor({
        runId: "tb4",
        wave: 1,
        dispatchId: "d1",
        executor: {
          agentKey: "exec_1",
          callsign: "CellGemma",
          refKey: entry.refKey,
          providerId: "api",
          providerDisplayName: "Ancilla Mesh",
          accountId: "api-mesh-local",
          accountLabel: "Calderon",
          modelId: "cellgemma",
          canonicalId: entry.canonicalId,
          displayLabel: "cellgemma",
          locality: "local",
          role: "Specialist",
          executionMode: "pure-inference",
          reasoningEffort: null,
          profile: entry.profile,
          gpuGroupKey: "google/cellgemma-e4b",
          canRunInParallelWithLead: true,
          verifierCandidates: [],
        },
        mode: "pure-inference",
        workspaceAccess: "read-only",
        taskTitle: "Test 409",
        prompt: "hi",
        rawInstructions: "hi",
        timeoutMs: 5_000,
        signal: new AbortController().signal,
      });
      assert.equal(openaiAttempts, 2, "F5b: directChatCompletion retries 409 runtime_busy and succeeds");
      assert.equal(resExec.status, "completed");
      assert.equal(resExec.text, "ok");
    } finally {
      if (meshSrv) await new Promise<void>((r) => meshSrv!.close(() => r()));
      if (mockOpenAi) await new Promise<void>((r) => mockOpenAi!.close(() => r()));
      await manager.close();
    }
  });

  it("T-B5: proves F9 eliminates intra-wave dependency stalls and serial cloud retry barriers", async () => {
    const catalog: OrchestratorCatalogEntry[] = [
      mkLocalCatalogEntry({ providerId: "muse", accountId: null, accountLabel: "Muse", modelId: "muse-wonder-full-1.0", canonicalId: "muse-wonder-full-1.0", locality: "cloud" }),
      mkLocalCatalogEntry({ providerId: "codex", accountId: null, accountLabel: "Cloud", modelId: "gpt-6.2-astra", canonicalId: "gpt-6.2-astra", locality: "cloud" }),
      mkLocalCatalogEntry({ accountId: "api-mesh-local", accountLabel: "Calderon", modelId: "qwen4-uncensored", canonicalId: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF", locality: "local", estimatedVramMiB: 36_792 }),
    ];
    const orchestrator: OrchestratorAgentSelection = { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" };
    const executors: OrchestratorAgentSelection[] = [
      { agentKey: "exec_cloud", providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
      { agentKey: "exec_local", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-uncensored", executionMode: "pure-inference" },
    ];
    const blueprint = compileTeamBlueprint({ orchestrator, executors, catalog, hardware: CALDERON_HARDWARE });
    const config = normalizeOrchestratorConfig(
      { orchestrator, executors, strategy: "adaptive", executionRegime: "coordinated-team", verificationPolicy: "off", workspaceAccess: "read-only", maxWaves: 4, maxParallel: 4, harborPolicy: "off", txnIsolation: "off" },
      false,
    );

    const clock = new VirtualEventClock();
    let planStep = 0;
    let dependentCloudStartMs = -1;
    let dependentCloudEndMs = -1;
    let slowLocalEndMs = -1;
    let retryInFlight = 0;
    let peakRetryInFlight = 0;
    let retryWindowStart = -1;
    let retryWindowEnd = -1;
    const failedOnce = new Set<string>();

    const outcome = await clock.runUntil(
      runOrchestratorEngine(
        { runId: "tb5", sessionId: "tb5", prompt: "Test B5 F9 non-blocking intra-wave", config, blueprint, workspaceSnapshot: null, threadContext: null, hasWorkspace: false, createdAt: "2026-12-13T00:00:00.000Z", stopWritesSynthesis: false },
        {
          now: () => clock.nowMs,
          onUpdate: () => undefined,
          onCheckpoint: async () => undefined,
          callOrchestrator: async (req) => {
            if (req.kind === "synthesize") return { text: "ok", usage: null };
            planStep += 1;
            if (planStep === 1) {
              return {
                usage: null,
                text: JSON.stringify({
                  thought: "Wave 1: 20ms cloud + 250ms local + intra-wave dependent cloud",
                  action: "dispatch",
                  waveGoal: "Wave 1",
                  dispatches: [
                    { agentKey: "exec_cloud", taskTitle: "Fast cloud", instructions: "fast", mode: "read-only" },
                    { agentKey: "exec_local", taskTitle: "Slow local", instructions: "slow", mode: "pure-inference" },
                    { agentKey: "exec_cloud", taskTitle: "Dependent cloud", instructions: "dep", mode: "read-only", dependsOnDispatchIndices: [0] },
                  ],
                }),
              };
            }
            if (planStep === 2) {
              return {
                usage: null,
                text: JSON.stringify({
                  thought: "Wave 2: 2 disjoint cloud transient failures",
                  action: "dispatch",
                  waveGoal: "Wave 2",
                  dispatches: [
                    { agentKey: "exec_cloud", taskTitle: "Transient 1", instructions: "t1", mode: "read-only" },
                    { agentKey: "exec_cloud", taskTitle: "Transient 2", instructions: "t2", mode: "read-only" },
                  ],
                }),
              };
            }
            return { usage: null, text: JSON.stringify({ thought: "done", action: "synthesize", waveGoal: "done", dispatches: [], synthesisGuidance: null }) };
          },
          runExecutor: async (req) => {
            if (req.wave === 1 && req.taskTitle === "Fast cloud") {
              await clock.sleep(20, req.signal);
              return { status: "completed", text: "A1 fast", usage: null, toolCalls: 0, error: null };
            }
            if (req.wave === 1 && req.taskTitle === "Slow local") {
              await clock.sleep(250, req.signal);
              slowLocalEndMs = clock.nowMs;
              return { status: "completed", text: "A2 slow", usage: null, toolCalls: 0, error: null };
            }
            if (req.wave === 1 && req.taskTitle === "Dependent cloud") {
              dependentCloudStartMs = clock.nowMs;
              await clock.sleep(10, req.signal);
              dependentCloudEndMs = clock.nowMs;
              return { status: "completed", text: "dep ok", usage: null, toolCalls: 0, error: null };
            }
            if (req.wave === 2) {
              if (!failedOnce.has(req.dispatchId)) {
                failedOnce.add(req.dispatchId);
                return { status: "failed", text: "", usage: null, toolCalls: 0, error: "fetch failed: ECONNRESET" };
              }
              if (retryWindowStart < 0) retryWindowStart = clock.nowMs;
              retryInFlight += 1;
              peakRetryInFlight = Math.max(peakRetryInFlight, retryInFlight);
              await clock.sleep(80, req.signal);
              retryInFlight -= 1;
              retryWindowEnd = clock.nowMs;
              return { status: "completed", text: "retried ok", usage: null, toolCalls: 0, error: null };
            }
            return { status: "completed", text: "ok", usage: null, toolCalls: 0, error: null };
          },
        },
        new AbortController().signal,
      ),
    );
    assert.equal(outcome.status, "completed");
    assert.equal(dependentCloudStartMs, 20, `F9: intra-wave dependent cloud must start immediately at 20ms, got ${dependentCloudStartMs}ms`);
    assert.ok(dependentCloudEndMs < slowLocalEndMs, `F9: dependent cloud (${dependentCloudEndMs}ms) must finish before slow local (${slowLocalEndMs}ms)`);
    const depRecord = outcome.view.waves[0]?.dispatches.find((d) => d.taskTitle === "Dependent cloud");
    assert.ok(depRecord?.dependsOnArtifacts.includes("A1"), "F9: hydrated dependsOnArtifacts must include committed A1");
    assert.equal(peakRetryInFlight, 2, "F9: disjoint cloud transient retries execute concurrently inline");
    assert.equal(retryWindowEnd - retryWindowStart, 80, "F9: 2x80ms concurrent inline retries complete in 80ms wall time");
  });

  it("T-B6: preserves F6 thermal/util telemetry & hosts, keeps per-cold-load nvidia-smi on eviction, and rejects 300s stale MeshCache window", async () => {
    // 1) buildOrchestratorCatalog preserves temperatureC, utilizationPct, powerDrawW, telemetryAgeMs, and hosts[]
    const mockLocalRuntime = {
      status: async () => ({
        enabled: true,
        hfCacheDir: "/tmp/unused",
        hardware: {
          hostname: "calderon",
          platform: "linux",
          arch: "x64",
          cpuCount: 16,
          totalMemoryMiB: 64_000,
          freeMemoryMiB: 48_000,
          gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 44, memoryTotalMiB: 24_564, utilizationPct: 99, temperatureC: 86, powerDrawW: 410 }],
        },
        llamaBinary: { available: true, path: "/bin/true", version: "1", source: "config", capabilities: {} },
        pythonRuntime: { available: false, pythonPath: null, torchAvailable: false, transformersAvailable: false, cudaAvailable: false, reason: null },
        config: DEFAULT_LOCAL_RUNTIME_CONFIG,
        models: [],
        instances: [],
        updatedAt: Date.now(),
      }),
    } as unknown as LocalRuntimeManager;
    const catSnap = await buildOrchestratorCatalog({
      listProviders: async () => ({ providers: [] }),
      resolveModelsForScope: async () => ({ models: [] }),
      localRuntime: mockLocalRuntime,
    });
    const gpu0 = catSnap.hardware.gpus[0] as unknown as Record<string, unknown>;
    assert.equal(gpu0["temperatureC"], 86);
    assert.equal(gpu0["utilizationPct"], 99);
    assert.equal(gpu0["powerDrawW"], 410);
    assert.ok(Array.isArray(catSnap.hardware.hosts) && catSnap.hardware.hosts.length >= 1);
    assert.equal(typeof catSnap.hardware.telemetryAgeMs, "number");

    // 2) LocalRuntimeManager spawns nvidia-smi uncached on every cold load
    const dir = await makeTempDir("ancilla-tb6-nvsmi-");
    const dataDir = join(dir, "data");
    const hfHub = join(dir, "hf");
    const binDir = join(dir, "bin");
    await mkdir(dataDir, { recursive: true });
    await mkdir(binDir, { recursive: true });
    const fakeLlama = join(binDir, "llama-server");
    await writeFile(fakeLlama, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const workerScript = join(dir, "fast-worker.mjs");
    await writeFile(
      workerScript,
      `import http from "node:http";
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1] || "0");
const srv = http.createServer((_req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ status: "ok" }));
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => { srv.closeAllConnections?.(); srv.close(() => process.exit(0)); });
`,
    );
    const gguf = buildSyntheticGgufV3([
      { key: "general.architecture", type: "string", value: "llama" },
      { key: "llama.context_length", type: "uint32", value: 32768 },
    ]);
    await mkdir(join(hfHub, "models--TestOrg--ModelA-GGUF", "snapshots", "rev-a"), { recursive: true });
    await mkdir(join(hfHub, "models--TestOrg--ModelB-GGUF", "snapshots", "rev-b"), { recursive: true });
    await writeFile(join(hfHub, "models--TestOrg--ModelA-GGUF", "snapshots", "rev-a", "A.gguf"), Buffer.concat([gguf, Buffer.alloc(1024)]));
    await writeFile(join(hfHub, "models--TestOrg--ModelB-GGUF", "snapshots", "rev-b", "B.gguf"), Buffer.concat([gguf, Buffer.alloc(1024)]));
    writeLocalRuntimeConfig(dataDir, {
      ...DEFAULT_LOCAL_RUNTIME_CONFIG,
      llamaServerPath: fakeLlama,
      hfCacheDir: hfHub,
      cohostPolicy: "always-evict",
      keepKvOnUnload: false,
      aliases: [
        { name: "model-a", target: "TestOrg/ModelA-GGUF", loadSettings: { contextLength: 8192 } },
        { name: "model-b", target: "TestOrg/ModelB-GGUF", loadSettings: { contextLength: 8192 } },
      ],
    });
    let nvidiaSmiSpawns = 0;
    const manager = new LocalRuntimeManager({
      dataDir,
      exec: async (file) => {
        if (file === "nvidia-smi") {
          nvidiaSmiSpawns += 1;
          return { stdout: "0, NVIDIA GeForce RTX 4090, 100, 24564, 0, 45, 20.0\n", stderr: "" };
        }
        throw new Error("no tailscale");
      },
      runtimeExec: async (_f, args) => {
        if (args.includes("--version")) return { stdout: "version: 1.1.0 (build 13000)\n", stderr: "" };
        if (args.includes("--list-devices")) return { stdout: "Available devices:\n  CUDA0: RTX 4090 (24564 MiB, 23000 MiB free)\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      spawner: (spec) => ({
        child: spawn(process.execPath, [workerScript, ...spec.args], { env: spec.env, stdio: ["ignore", "pipe", "pipe"] }),
        ...(spec.apiKeyFile ? { apiKeyFile: spec.apiKeyFile } : {}),
      }),
      loadTimeoutMs: 5_000,
    });
    try {
      await manager.ensureModelReady("model-a");
      await manager.ensureModelReady("model-b");
      assert.equal(nvidiaSmiSpawns, 2, "B6: nvidia-smi spawns once per cold load (0% cache hit)");
    } finally {
      await manager.close();
    }

    // 3) MeshCache.getInfo reports telemetryAgeMs within 30s TTL and refreshes synchronously past 30s (no 300s stale serve)
    const meshCache = new MeshCache();
    let backendModel = "model-alpha";
    const probe: FleetHttpProbeFn = async (url) => {
      if (url.startsWith("http://127.0.0.1:8000/v1/models")) {
        return { status: 200, body: JSON.stringify({ data: [{ id: backendModel }] }) };
      }
      return null;
    };
    const origNow = Date.now;
    let fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;
    try {
      const t0Info = await meshCache.getInfo({
        version: "0.48.3",
        probe,
        exec: async () => {
          throw new Error("none");
        },
      });
      assert.deepEqual(t0Info.info.models, ["model-alpha"]);
      assert.equal(t0Info.info.telemetryAgeMs, 0);

      // Advance 5s (within 30s TTL): returns cached value with live telemetryAgeMs
      fakeNow += 5_000;
      const warmInfo = await meshCache.getInfo({
        version: "0.48.3",
        probe,
        exec: async () => {
          throw new Error("none");
        },
      });
      assert.equal(warmInfo.info.telemetryAgeMs, 5_000);

      // Advance past 30s TTL and mutate backend: must re-fetch fresh snapshot instead of returning 300s stale cache
      fakeNow += 30_000;
      backendModel = "model-beta";
      const freshInfo = await meshCache.getInfo({
        version: "0.48.3",
        probe,
        exec: async () => {
          throw new Error("none");
        },
      });
      assert.deepEqual(freshInfo.info.models, ["model-beta"], "F7: re-fetches fresh snapshot past 30s TTL");
      assert.equal(freshInfo.info.telemetryAgeMs, 0);
    } finally {
      Date.now = origNow;
    }
  });

  it("Preserved Contracts: ATMS epoch fencing and selectExecutionRegime Lead bypasses (direct-single & peer-handoff)", async () => {
    // 1) ATMS epoch fencing
    const tm = new OrchestratorTruthMaintenanceGraph({
      workspaceAccess: "workspace-write",
      createdAt: "2026-12-13T00:00:00.000Z",
      initialPremises: [
        {
          id: "ev:api",
          kind: "evidence",
          label: "API schema",
          version: 1,
          epoch: 1,
          status: "valid",
          digest: "v1",
          correlationGroup: "api",
          updatedAt: "2026-12-13T00:00:00.000Z",
        },
        {
          id: "ev:doc",
          kind: "evidence",
          label: "Doc summary",
          version: 1,
          epoch: 1,
          status: "valid",
          digest: "d1",
          correlationGroup: "docs",
          updatedAt: "2026-12-13T00:00:00.000Z",
        },
      ],
    });
    const staleLease: DispatchLease = {
      dispatchId: "d-stale",
      agentKey: "exec_1",
      taskTitle: "API task",
      mode: "read-only",
      startEpoch: 1,
      premiseIds: ["ev:api"],
      premiseSnapshot: { "ev:api": 1 },
      premiseDigests: { "ev:api": "v1" },
      dependsOnArtifacts: [],
      correlationGroups: ["api"],
      actionFingerprint: "fp-api",
      costCategory: "primary",
      hedgeForArtifactId: null,
      supersedesArtifactId: null,
      abortController: new AbortController(),
    };
    const commutLease: DispatchLease = {
      dispatchId: "d-commut",
      agentKey: "exec_2",
      taskTitle: "Doc task",
      mode: "read-only",
      startEpoch: 1,
      premiseIds: ["ev:doc"],
      premiseSnapshot: { "ev:doc": 1 },
      premiseDigests: { "ev:doc": "d1" },
      dependsOnArtifacts: [],
      correlationGroups: ["docs"],
      actionFingerprint: "fp-doc",
      costCategory: "primary",
      hedgeForArtifactId: null,
      supersedesArtifactId: null,
      abortController: new AbortController(),
    };
    tm.applyChangeEvent({
      eventId: "chg-1",
      kind: "evidence",
      premiseId: "ev:api",
      action: "update",
      summary: "API v2",
      newDigest: "v2",
      timestamp: "2026-12-13T00:00:05.000Z",
    });
    assert.equal(tm.getStateEpoch(), 2);
    assert.equal(tm.evaluateCommitAdmission(staleLease, []).decision, "reject-stale");
    assert.equal(tm.evaluateCommitAdmission(commutLease, []).decision, "late-admit");

    // 2) selectExecutionRegime Lead bypasses (direct-single & peer-handoff)
    const catalog = [
      mkLocalCatalogEntry({ providerId: "muse", accountId: null, accountLabel: "Muse", modelId: "muse-wonder-full-1.0", canonicalId: "muse-wonder-full-1.0", locality: "cloud" }),
      mkLocalCatalogEntry({ providerId: "codex", accountId: null, accountLabel: "Cloud", modelId: "gpt-6.2-astra", canonicalId: "gpt-6.2-astra", locality: "cloud" }),
      mkLocalCatalogEntry({ accountId: "api-mesh-local", accountLabel: "Calderon", modelId: "cellgemma", canonicalId: "google/cellgemma-e4b", locality: "local" }),
    ];
    const orchestrator: OrchestratorAgentSelection = { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" };
    const singleExec: OrchestratorAgentSelection[] = [{ agentKey: "exec_1", providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" }];
    const bpSingle = compileTeamBlueprint({ orchestrator, executors: singleExec, catalog, hardware: CALDERON_HARDWARE });
    const cfgSingle = normalizeOrchestratorConfig(
      { orchestrator, executors: singleExec, strategy: "repair-aware", executionRegime: "auto", verificationPolicy: "off", workspaceAccess: "read-only", harborPolicy: "off", txnIsolation: "off" },
      false,
    );
    assert.equal(selectExecutionRegime({ config: cfgSingle, blueprint: bpSingle, objective: "single" }).regime, "direct-single");

    let leadCallsSingle = 0;
    await runOrchestratorEngine(
      { runId: "ds-1", sessionId: "ds-1", prompt: "Single task", config: cfgSingle, blueprint: bpSingle, workspaceSnapshot: null, threadContext: null, hasWorkspace: false, createdAt: "2026-12-13T00:00:00.000Z", stopWritesSynthesis: false },
      {
        now: () => Date.now(),
        onUpdate: () => undefined,
        onCheckpoint: async () => undefined,
        callOrchestrator: async () => {
          leadCallsSingle += 1;
          return { text: "unused", usage: null };
        },
        runExecutor: async () => ({ status: "completed", text: "Direct answer", usage: null, toolCalls: 0, error: null }),
      },
      new AbortController().signal,
    );
    assert.equal(leadCallsSingle, 0, "direct-single must bypass Lead plan/synthesize calls");

    const peerExecs: OrchestratorAgentSelection[] = [
      { agentKey: "exec_1", providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
      { agentKey: "exec_2", providerId: "api", accountId: "api-mesh-local", modelId: "cellgemma", executionMode: "pure-inference" },
    ];
    const bpPeer = compileTeamBlueprint({ orchestrator, executors: peerExecs, catalog, hardware: CALDERON_HARDWARE });
    const cfgPeer = normalizeOrchestratorConfig(
      { orchestrator, executors: peerExecs, strategy: "repair-aware", executionRegime: "auto", verificationPolicy: "off", workspaceAccess: "read-only", harborPolicy: "off", txnIsolation: "off" },
      false,
    );
    assert.equal(
      selectExecutionRegime({
        config: cfgPeer,
        blueprint: bpPeer,
        objective: "bridge",
        taskProfile: { coupling: "sequential", requiresSpecialist: true },
      }).regime,
      "peer-handoff",
    );
    let leadCallsPeer = 0;
    await runOrchestratorEngine(
      { runId: "ph-1", sessionId: "ph-1", prompt: "Peer handoff", config: cfgPeer, blueprint: bpPeer, workspaceSnapshot: null, threadContext: null, hasWorkspace: false, createdAt: "2026-12-13T00:00:00.000Z", stopWritesSynthesis: false, taskProfile: { coupling: "sequential", requiresSpecialist: true } },
      {
        now: () => Date.now(),
        onUpdate: () => undefined,
        onCheckpoint: async () => undefined,
        callOrchestrator: async () => {
          leadCallsPeer += 1;
          return { text: "unused", usage: null };
        },
        runExecutor: async () => ({ status: "completed", text: "Stage output", usage: null, toolCalls: 0, error: null }),
      },
      new AbortController().signal,
    );
    assert.equal(leadCallsPeer, 0, "peer-handoff must bypass Lead plan/synthesize calls");
  });
});

describe("F2 Discriminating Design Test: Design A vs Design B vs Design C", () => {
  it("proves Lease- & Reservation-Aware Scored Push (Design B) outperforms Static Greedy (A) and Unreserved Pull (C)", async () => {
    const report = await runPlacementDiscriminatingSuite();
    const A = report.designs["design-a-static-greedy"];
    const B = report.designs["design-b-lease-scored"];
    const C = report.designs["design-c-unreserved-pull"];

    assert.equal(B.spurious409Count, 0, "Design B must produce 0 spurious 409 collisions");
    assert.ok(A.spurious409Count > 0 && C.spurious409Count > 0, `Expected A & C 409s > 0 (got A=${A.spurious409Count}, C=${C.spurious409Count})`);

    assert.equal(B.validCompletion, true);
    assert.equal(B.failedDispatches, 0);
    assert.equal(B.atmsEpochConsistent, true);

    assert.ok(B.makespanMs < A.makespanMs, `Expected B makespan (${B.makespanMs}) < A (${A.makespanMs})`);
    assert.ok(B.makespanMs <= C.makespanMs, `Expected B makespan (${B.makespanMs}) <= C (${C.makespanMs})`);
    assert.ok(
      B.effectiveParallelSlotUtilization >= A.effectiveParallelSlotUtilization * 1.5,
      `Expected B slot util (${B.effectiveParallelSlotUtilization}) >= 1.5x A (${A.effectiveParallelSlotUtilization})`,
    );

    assert.equal(B.thermalAvoidanceRate, 1, "Design B must avoid >80C GPU 100% of the time");
    assert.ok(A.thermalAvoidanceRate < 1, `Expected Design A thermal avoidance < 1 (got ${A.thermalAvoidanceRate})`);

    assert.ok(
      B.hostLossRerouteLatencyMs !== null && B.hostLossRerouteLatencyMs < 100,
      `Expected Design B host-loss reroute < 100ms (got ${B.hostLossRerouteLatencyMs})`,
    );
    assert.equal(A.hostLossRerouteLatencyMs, null, "Design A pinned host fails unrecovered");
    assert.ok(
      (C.hostLossRerouteLatencyMs ?? Infinity) > B.hostLossRerouteLatencyMs!,
      `Expected Design C reroute (${C.hostLossRerouteLatencyMs}) > Design B (${B.hostLossRerouteLatencyMs})`,
    );

    assert.ok(B.placementDecisionOverheadMs < 25, `Expected Design B CPU placement overhead < 25ms (got ${B.placementDecisionOverheadMs})`);
    assert.equal(B.paidLeadCallCount, A.paidLeadCallCount, "Design B must not increase paid Lead calls");
    assert.equal(C.paidLeadCallCount, A.paidLeadCallCount, "Design C must not increase paid Lead calls");
  });

  it("adversarial perturbation: Design B wins cleanly with 0 409s and 100% thermal avoidance under both hotGpuIndex=0 and hotGpuIndex=1", async () => {
    for (const hotGpuIndex of [0, 1] as const) {
      const report = await runPlacementDiscriminatingSuite({ hotGpuIndex });
      const A = report.designs["design-a-static-greedy"];
      const B = report.designs["design-b-lease-scored"];
      const C = report.designs["design-c-unreserved-pull"];

      assert.equal(B.validCompletion, true, `hotGpuIndex=${hotGpuIndex}: Design B must complete cleanly`);
      assert.equal(B.failedDispatches, 0, `hotGpuIndex=${hotGpuIndex}: Design B must have 0 failed dispatches`);
      assert.equal(B.atmsEpochConsistent, true, `hotGpuIndex=${hotGpuIndex}: Design B ATMS must stay consistent`);
      assert.equal(B.spurious409Count, 0, `hotGpuIndex=${hotGpuIndex}: Design B must have 0 spurious 409s`);
      assert.equal(B.thermalAvoidanceRate, 1, `hotGpuIndex=${hotGpuIndex}: Design B must achieve 100% thermal avoidance`);
      assert.ok(
        B.makespanMs < A.makespanMs,
        `hotGpuIndex=${hotGpuIndex}: expected B makespan (${B.makespanMs}) < A (${A.makespanMs})`,
      );
      assert.ok(
        B.makespanMs < C.makespanMs,
        `hotGpuIndex=${hotGpuIndex}: expected B makespan (${B.makespanMs}) < C (${C.makespanMs})`,
      );
      assert.equal(B.paidLeadCallCount, A.paidLeadCallCount, `hotGpuIndex=${hotGpuIndex}: invariant Lead calls`);
      assert.equal(B.paidLeadTokens, A.paidLeadTokens, `hotGpuIndex=${hotGpuIndex}: invariant Lead tokens`);
    }
  });

  it("adversarial perturbation: Design B beats Design C even under equalized host-loss detection delay and RTT-coupled probes", async () => {
    // Case 1: 268ms RTT probe aborts mid-probe when peer drops at +120ms, with equalized 50ms reroute delay
    const midProbeLoss = await runPlacementDiscriminatingSuite({
      peerRttMs: 268,
      hostDisconnectDelayMs: 120,
      designBHostLossRequeueTickMs: 50,
      designCHostLossRetryDelayMs: 50,
    });
    const A1 = midProbeLoss.designs["design-a-static-greedy"];
    const B1 = midProbeLoss.designs["design-b-lease-scored"];
    const C1 = midProbeLoss.designs["design-c-unreserved-pull"];

    assert.equal(B1.validCompletion, true);
    assert.equal(B1.spurious409Count, 0, "Design B must hold 0 spurious 409s under equalized host-loss delay");
    assert.ok(C1.spurious409Count > 0, `Expected Design C 409s > 0 (got ${C1.spurious409Count})`);
    assert.equal(B1.hostLossRerouteLatencyMs, 50, "Expected equalized 50ms reroute latency for Design B");
    assert.equal(C1.hostLossRerouteLatencyMs, 50, "Expected equalized 50ms reroute latency for Design C");
    assert.ok(B1.makespanMs < C1.makespanMs, `Expected B (${B1.makespanMs}) < C (${C1.makespanMs}) even with equalized delay`);
    assert.equal(B1.thermalAvoidanceRate, 1);
    assert.equal(B1.paidLeadCallCount, A1.paidLeadCallCount);
    assert.equal(
      midProbeLoss.traces["design-b-lease-scored"].some(
        (t) => t.event === "freshness_probe_econnreset" && t.hostId === "r15a22e08",
      ),
      true,
      "Expected Design B trace to record RTT probe ECONNRESET abort on host disconnect",
    );

    // Case 2: Low-RTT peer (40ms RTT < 180ms disconnect) completes RTT-coupled probe and avoids hidden busy 409
    const postProbeReport = await runPlacementDiscriminatingSuite({
      peerRttMs: 40,
      hiddenBusyDurationMs: 120,
      hostDisconnectDelayMs: 180,
      designBHostLossRequeueTickMs: 50,
      designCHostLossRetryDelayMs: 50,
    });
    const A2 = postProbeReport.designs["design-a-static-greedy"];
    const B2 = postProbeReport.designs["design-b-lease-scored"];
    const C2 = postProbeReport.designs["design-c-unreserved-pull"];

    assert.equal(B2.validCompletion, true);
    assert.equal(B2.spurious409Count, 0, "Design B must hold 0 spurious 409s after RTT-coupled freshness probe");
    assert.ok(C2.spurious409Count > 0, `Expected Design C 409s > 0 (got ${C2.spurious409Count})`);
    assert.ok(B2.makespanMs < C2.makespanMs, `Expected B (${B2.makespanMs}) < C (${C2.makespanMs})`);
    assert.equal(B2.thermalAvoidanceRate, 1);
    assert.equal(B2.paidLeadCallCount, A2.paidLeadCallCount);
    assert.equal(B2.paidLeadTokens, A2.paidLeadTokens);
    assert.equal(
      postProbeReport.traces["design-b-lease-scored"].some(
        (t) => t.event === "freshness_probe" && (t.detail ?? "").includes("40ms RTT"),
      ),
      true,
      "Expected Design B trace to record 40ms RTT-coupled freshness probe completion",
    );
  });
});
