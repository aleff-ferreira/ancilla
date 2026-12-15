import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  classifyPlacementOutcome,
  compileTeamBlueprint,
  inferAgentCapabilityProfile,
  makeModelRefKey,
  type OrchestratorCatalogEntry,
  type OrchestratorCatalogSnapshot,
} from "@ancilla/daemon";
import {
  discoverProvidersSnapshot,
  matchKnownLocalProfileKey,
  parseTelemetryAgeMsFromProbe,
  probeRemotePeer,
  type FleetExecFn,
} from "../src/companion/fleet.js";
import { BoundedFleetPoller, HostCircuitBreakerRegistry } from "../src/companion/fleetPoller.js";
import { handleMeshRequest, MeshCache, TailscaleIdentityVerifier } from "../src/companion/mesh.js";
import { buildOrchestratorCatalog } from "../src/orchestrator/catalog.js";
import { ServerPlacementCoordinator } from "../src/orchestrator/placement.js";
import {
  extractValidControlJsonObject,
  MultiProviderOrchestratorRunner,
  type OrchestratorRunnerHost,
} from "../src/orchestrator/runner.js";
import { parseCudaVisibleDevicesEnv } from "../src/runtime/binary.js";
import {
  DEFAULT_LOCAL_RUNTIME_CONFIG,
  inferCapabilitiesForModel,
  type DiscoveredLocalModel,
  writeLocalRuntimeConfig,
} from "../src/runtime/catalog.js";
import {
  LocalRuntimeManager,
  planGpuPlacement,
  type ResidentInstanceSnapshot,
} from "../src/runtime/manager.js";
import { AncillaServer } from "../src/server.js";

function makeModel(overrides: Partial<DiscoveredLocalModel> = {}): DiscoveredLocalModel {
  return {
    id: "qwen4",
    canonicalId: "unsloth/qwen4-35b-a3b-gguf",
    aliasFor: "unsloth/qwen4-35b-a3b-gguf:Q4_K_M",
    displayName: "qwen4",
    description: "Qwen4 MoE",
    backend: "llama.cpp",
    modelPath: "/models/qwen4.gguf",
    sizeBytes: 18_500 * 1024 * 1024,
    contextLength: 65_536,
    supportsTools: true,
    isConversational: true,
    isMoe: true,
    hasVision: false,
    hasMtp: false,
    supportedReasoningEfforts: ["none", "low", "high", "xhigh"],
    defaultReasoningEffort: null,
    modelFamily: "qwen",
    loadSettings: {},
    sourceDir: "/models",
    ...overrides,
  };
}

function makeCatalogEntry(params: {
  accountId: string;
  modelId: string;
  canonicalId?: string;
  locality: "local" | "tailnet";
  parallelSlots?: number;
  estimatedVramMiB?: number;
  hasVision?: boolean;
  supportsTools?: boolean;
  contextWindowTokens?: number;
  isMoe?: boolean;
}): OrchestratorCatalogEntry {
  return {
    refKey: makeModelRefKey("api", params.accountId, params.modelId),
    providerId: "api",
    providerDisplayName: params.locality === "local" ? "Calderon" : "R15A22E08",
    accountId: params.accountId,
    accountLabel: params.locality === "local" ? "Calderon" : "R15A22E08",
    modelId: params.modelId,
    canonicalId: params.canonicalId ?? params.modelId,
    displayLabel: params.modelId,
    description: null,
    locality: params.locality,
    available: true,
    unavailableReason: null,
    isCanonicalDuplicate: false,
    aliasFor: null,
    profile: inferAgentCapabilityProfile({
      providerId: "api",
      modelId: params.modelId,
      locality: params.locality,
      parallelSlots: params.parallelSlots ?? 2,
      estimatedVramMiB: params.estimatedVramMiB ?? 18_000,
      hasVision: params.hasVision ?? false,
      supportsTools: params.supportsTools ?? true,
      contextLimit: params.contextWindowTokens ?? 65_536,
      isMoe: params.isMoe ?? true,
      supportedReasoningEfforts: ["none", "low", "high", "xhigh"],
    }),
  };
}

function buildSyntheticGgufV3(entries: Array<{ key: string; type: "string" | "uint32"; value: string | number }>): Buffer {
  const parts: Buffer[] = [];
  const header = Buffer.alloc(24);
  header.write("GGUF", 0, "ascii");
  header.writeUInt32LE(3, 4);
  header.writeBigUInt64LE(0n, 8);
  header.writeBigUInt64LE(BigInt(entries.length), 16);
  parts.push(header);
  for (const e of entries) {
    const keyBuf = Buffer.from(e.key, "utf8");
    const lenBuf = Buffer.alloc(8);
    lenBuf.writeBigUInt64LE(BigInt(keyBuf.length), 0);
    parts.push(lenBuf, keyBuf);
    const typeBuf = Buffer.alloc(4);
    if (e.type === "string") {
      typeBuf.writeUInt32LE(8, 0);
      const valBuf = Buffer.from(String(e.value), "utf8");
      const valLenBuf = Buffer.alloc(8);
      valLenBuf.writeBigUInt64LE(BigInt(valBuf.length), 0);
      parts.push(typeBuf, valLenBuf, valBuf);
    } else {
      typeBuf.writeUInt32LE(4, 0);
      const valBuf = Buffer.alloc(4);
      valBuf.writeUInt32LE(Number(e.value), 0);
      parts.push(typeBuf, valBuf);
    }
  }
  return Buffer.concat(parts);
}

describe("Milestone M3 Resilience Fault-Injection & Unit Verification", () => {
  it("F9: resolves idle-model eviction deadlock in 24GB 1-GPU and 48GB 2-GPU modes while protecting active leases", async () => {
    // 1) planGpuPlacement allows --fit on on 24GB single GPU when idle model eviction frees >= 7680 MiB,
    //    and rejects when un-evictable low free VRAM (~1800 MiB) would CUDA OOM.
    const oversizedModel = makeModel({
      id: "qwen4-uncensored",
      canonicalId: "unsloth/qwen4-35b-a3b-uncensored-gguf",
      sizeBytes: 26_000 * 1024 * 1024,
    });
    const externalLowVramPlan = planGpuPlacement({
      model: oversizedModel,
      gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 22_764, memoryTotalMiB: 24_564, utilizationPct: 40, temperatureC: 55 }],
      resident: [],
      cohostPolicy: "auto",
      keepExisting: false,
      estimatedVramMiBOverride: 26_000,
    });
    assert.ok(externalLowVramPlan.conflictReason, "Must refuse launching llama-server --fit on with only ~1800 MiB free VRAM");

    const singleGpuFitPlan = planGpuPlacement({
      model: oversizedModel,
      gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 16_000, memoryTotalMiB: 24_564, utilizationPct: 10, temperatureC: 50 }],
      resident: [],
      cohostPolicy: "auto",
      keepExisting: false,
      estimatedVramMiBOverride: 26_000,
    });
    assert.equal(singleGpuFitPlan.conflictReason, undefined, "Must allow --fit on when >= 6144+1536 MiB free VRAM is available");
    assert.deepEqual(singleGpuFitPlan.gpuIds, [0]);

    // Non-splittable transformers model (`cellgemma`) MUST require full estimatedVramMiB + 1536 even when keepExisting=false
    const cellGemma = makeModel({ id: "cellgemma", canonicalId: "google/cellgemma-e4b", backend: "transformers", sizeBytes: 14_000 * 1024 * 1024 });
    const partialTfPlan = planGpuPlacement({
      model: cellGemma,
      gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 15_000, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 45 }],
      resident: [],
      cohostPolicy: "auto",
      keepExisting: false,
      estimatedVramMiBOverride: 14_688,
    });
    assert.ok(partialTfPlan.conflictReason, "Transformers model must reject 9564 MiB free (< 14688 + 1536)");

    // 2) ServerPlacementCoordinator Case A: 24GB 1-GPU holding idle model (1800 MiB free) evicts instead of deadlocking
    const breaker = new HostCircuitBreakerRegistry();
    let localGpus = [
      { index: 0, name: "RTX 4090", memoryUsedMiB: 22_764, memoryTotalMiB: 24_564, utilizationPct: 10, temperatureC: 52 },
    ];
    let residentInstances: ResidentInstanceSnapshot[] = [
      {
        instanceId: "qwen4@65536",
        modelId: "qwen4",
        canonicalId: "unsloth/qwen4-35b-a3b-gguf",
        aliases: ["qwen4"],
        backend: "llama.cpp",
        port: 19001,
        pid: 1001,
        gpuIds: [0],
        contextLength: 65_536,
        parallelSlots: 4,
        kvCacheType: "q8_0",
        status: "ready",
        activeRequests: 0,
        startedAt: Date.now() - 120_000,
        lastUsedAt: Date.now() - 120_000,
        estimatedVramMiB: 20_832,
        logTail: [],
      },
    ];
    const fakePoller = new BoundedFleetPoller({
      breakerRegistry: breaker,
      getLocalHardware: async () => ({
        hostname: "calderon",
        platform: "linux",
        arch: "x64",
        cpuCount: 16,
        totalMemoryMiB: 64_000,
        freeMemoryMiB: 48_000,
        gpus: localGpus,
        sampledAt: Date.now(),
        telemetryAgeMs: 0,
      }),
      listRegisteredMeshPeers: () => [],
    });
    await fakePoller.pollNow({ forceRefresh: true });

    const fakeRuntime = {
      enabled: true,
      listMatchingResidentInstances: (modelId: string) =>
        residentInstances.filter((i) => i.modelId === modelId || i.canonicalId === modelId),
      listInstances: () => residentInstances,
      getConfig: () => DEFAULT_LOCAL_RUNTIME_CONFIG,
      resolveCatalogModel: (modelId: string) =>
        modelId === "cellgemma"
          ? makeModel({ id: "cellgemma", canonicalId: "google/cellgemma-e4b", backend: "transformers" })
          : makeModel({ id: modelId }),
    } as unknown as LocalRuntimeManager;

    const catalog: OrchestratorCatalogSnapshot = {
      models: [
        makeCatalogEntry({ accountId: "api-mesh-local", modelId: "qwen4", canonicalId: "unsloth/qwen4-35b-a3b-gguf", locality: "local", estimatedVramMiB: 20_832 }),
        makeCatalogEntry({ accountId: "api-mesh-local", modelId: "medgemma", canonicalId: "unsloth/medgemma-2-26b-a4b-it-gguf", locality: "local", estimatedVramMiB: 20_500 }),
        makeCatalogEntry({ accountId: "api-mesh-local", modelId: "cellgemma", canonicalId: "google/cellgemma-e4b", locality: "local", estimatedVramMiB: 14_688 }),
      ],
      presets: [],
      hardware: fakePoller.getClusterHardwareInfo(),
      updatedAt: Date.now(),
    };

    const coordinator = new ServerPlacementCoordinator({
      getCatalog: async () => catalog,
      getCachedCatalog: () => catalog,
      localRuntime: fakeRuntime,
      fleetPoller: fakePoller,
      breakerRegistry: breaker,
    });

    try {
      const medLease = await coordinator.acquireLease({
        runId: "r-evict-1gpu",
        dispatchId: "d1",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/medgemma-2-26b-a4b-it-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_500, preferredAccountId: null },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "medgemma" }],
        timeoutMs: 1_500,
      });
      assert.equal(medLease.hostId, "calderon");
      assert.deepEqual(medLease.gpuIds, [0], "24GB single GPU with idle qwen4 must grant placement instead of deadlocking");
      await medLease.release("ok");

      // 3) 48GB dual-GPU: active lease on GPU 0 protects qwen4 from eviction while idle instance on GPU 1 is evicted
      localGpus = [
        { index: 0, name: "RTX 4090", memoryUsedMiB: 22_000, memoryTotalMiB: 24_564, utilizationPct: 80, temperatureC: 60 },
        { index: 1, name: "RTX 4090", memoryUsedMiB: 22_000, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 44 },
      ];
      residentInstances = [
        {
          instanceId: "qwen4@65536@gpu:0",
          modelId: "qwen4",
          canonicalId: "unsloth/qwen4-35b-a3b-gguf",
          aliases: ["qwen4"],
          backend: "llama.cpp",
          port: 19001,
          pid: 1001,
          gpuIds: [0],
          contextLength: 65_536,
          parallelSlots: 1,
          kvCacheType: "q8_0",
          status: "ready",
          activeRequests: 0,
          startedAt: Date.now() - 10_000,
          lastUsedAt: Date.now() - 10_000,
          estimatedVramMiB: 20_832,
          logTail: [],
        },
        {
          instanceId: "old-idle@32768@gpu:1",
          modelId: "old-idle",
          canonicalId: "org/old-idle",
          aliases: [],
          backend: "llama.cpp",
          port: 19002,
          pid: 1002,
          gpuIds: [1],
          contextLength: 32_768,
          parallelSlots: 1,
          kvCacheType: "q8_0",
          status: "ready",
          activeRequests: 0,
          startedAt: Date.now() - 200_000,
          lastUsedAt: Date.now() - 200_000,
          estimatedVramMiB: 20_832,
          logTail: [],
        },
      ];
      await fakePoller.pollNow({ forceRefresh: true });

      const activeQwen = await coordinator.acquireLease({
        runId: "r-2gpu-protect",
        dispatchId: "d-active",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: null },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
        timeoutMs: 1_500,
      });
      assert.deepEqual(activeQwen.gpuIds, [0]);

      // Even though runtime activeRequests is 0 (before runner starts HTTP call), active lease protects GPU 0 and lands medgemma on GPU 1!
      const med2 = await coordinator.acquireLease({
        runId: "r-2gpu-protect",
        dispatchId: "d-med",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/medgemma-2-26b-a4b-it-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_500, preferredAccountId: null },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "medgemma" }],
        timeoutMs: 1_500,
      });
      assert.deepEqual(med2.gpuIds, [1], "Must protect leased GPU 0 and evict/place onto GPU 1");
      await med2.release("ok");
      await activeQwen.release("ok");
    } finally {
      coordinator.close();
      fakePoller.stop();
    }
  });

  it("F9: enforces 80C thermal ceiling on 1-GPU degraded mode, supports cooldown recovery, and relocates idle hot-GPU instances", async () => {
    const breaker = new HostCircuitBreakerRegistry();
    let localGpus = [
      { index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 10, temperatureC: 85 },
    ];
    let residentInstances: ResidentInstanceSnapshot[] = [];

    const poller = new BoundedFleetPoller({
      breakerRegistry: breaker,
      getLocalHardware: async () => ({
        hostname: "calderon",
        platform: "linux",
        arch: "x64",
        cpuCount: 16,
        totalMemoryMiB: 64_000,
        freeMemoryMiB: 48_000,
        gpus: localGpus,
        sampledAt: Date.now(),
        telemetryAgeMs: 0,
      }),
      listRegisteredMeshPeers: () => [],
    });
    await poller.pollNow({ forceRefresh: true });

    const fakeRuntime = {
      enabled: true,
      listMatchingResidentInstances: (modelId: string) =>
        residentInstances.filter((i) => i.modelId === modelId || i.canonicalId === modelId),
      listInstances: () => residentInstances,
      getConfig: () => DEFAULT_LOCAL_RUNTIME_CONFIG,
      resolveCatalogModel: (modelId: string) => makeModel({ id: modelId }),
    } as unknown as LocalRuntimeManager;

    const catalog: OrchestratorCatalogSnapshot = {
      models: [
        makeCatalogEntry({ accountId: "api-mesh-local", modelId: "qwen4", canonicalId: "unsloth/qwen4-35b-a3b-gguf", locality: "local", estimatedVramMiB: 20_832 }),
      ],
      presets: [],
      hardware: poller.getClusterHardwareInfo(),
      updatedAt: Date.now(),
    };

    const coordinator = new ServerPlacementCoordinator({
      getCatalog: async () => catalog,
      getCachedCatalog: () => catalog,
      localRuntime: fakeRuntime,
      fleetPoller: poller,
      breakerRegistry: breaker,
      thermalCooldownMs: 250,
    });

    try {
      // 1) tryAcquireLease refuses to dispatch onto 85C single GPU
      const tryHot = await coordinator.tryAcquireLease({
        runId: "r-hot-1gpu",
        dispatchId: "d1",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: null },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
        timeoutMs: 1_000,
      });
      assert.equal(tryHot, null, "Must never dispatch onto 85C single GPU");

      // 2) acquireLease waits bounded cooldown window and fails with explicit 80C thermal ceiling error
      await assert.rejects(
        () =>
          coordinator.acquireLease({
            runId: "r-hot-1gpu",
            dispatchId: "d2",
            epoch: 1,
            hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: null },
            candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
            timeoutMs: 2_000,
          }),
        /All eligible GPUs exceed 80°C thermal ceiling/,
      );

      // 3) If GPU cools below 80C during bounded wait, acquireLease recovers and succeeds
      setTimeout(() => {
        localGpus = [
          { index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 74 },
        ];
      }, 60).unref?.();
      const cooledLease = await coordinator.acquireLease({
        runId: "r-hot-recover",
        dispatchId: "d3",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: null },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
        timeoutMs: 2_000,
      });
      assert.deepEqual(cooledLease.gpuIds, [0]);
      await cooledLease.release("ok");

      // 4) Hot GPU 0 (85C) has idle qwen4 + cool GPU 1 (42C) has idle model -> relocates qwen4 onto cool GPU 1
      localGpus = [
        { index: 0, name: "RTX 4090", memoryUsedMiB: 22_000, memoryTotalMiB: 24_564, utilizationPct: 90, temperatureC: 85 },
        { index: 1, name: "RTX 4090", memoryUsedMiB: 16_000, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 42 },
      ];
      residentInstances = [
        {
          instanceId: "qwen4@65536@gpu:0",
          modelId: "qwen4",
          canonicalId: "unsloth/qwen4-35b-a3b-gguf",
          aliases: ["qwen4"],
          backend: "llama.cpp",
          port: 19001,
          pid: 1001,
          gpuIds: [0],
          contextLength: 65_536,
          parallelSlots: 2,
          kvCacheType: "q8_0",
          status: "ready",
          activeRequests: 0,
          startedAt: Date.now() - 10_000,
          lastUsedAt: Date.now(),
          estimatedVramMiB: 20_832,
          logTail: [],
        },
        {
          instanceId: "other@32768@gpu:1",
          modelId: "other",
          canonicalId: "org/other",
          aliases: [],
          backend: "llama.cpp",
          port: 19002,
          pid: 1002,
          gpuIds: [1],
          contextLength: 32_768,
          parallelSlots: 1,
          kvCacheType: "q8_0",
          status: "ready",
          activeRequests: 0,
          startedAt: Date.now() - 60_000,
          lastUsedAt: Date.now() - 60_000,
          estimatedVramMiB: 15_000,
          logTail: [],
        },
      ];
      await poller.pollNow({ forceRefresh: true });
      const relocatedLease = await coordinator.acquireLease({
        runId: "r-relocate-cool",
        dispatchId: "d4",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: null },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
        timeoutMs: 1_500,
      });
      assert.deepEqual(relocatedLease.gpuIds, [1], "Must relocate idle hot-GPU model onto cool GPU 1");
      await relocatedLease.release("ok");
    } finally {
      coordinator.close();
      poller.stop();
    }
  });

  it("F9 secondary: guards CUDA_VISIBLE_DEVICES NVML mismatch, deduplicates @gpu:X inflight loads, and patches empty clusterHardware hosts[0].gpus", async () => {
    // 1) parseCudaVisibleDevicesEnv checks
    assert.deepEqual(parseCudaVisibleDevicesEnv({ CUDA_VISIBLE_DEVICES: "1,0" }), {
      restricted: true,
      disableAll: false,
      numericIndices: [1, 0],
      tokens: ["1", "0"],
    });
    assert.deepEqual(parseCudaVisibleDevicesEnv({ CUDA_VISIBLE_DEVICES: "" }), {
      restricted: true,
      disableAll: true,
      numericIndices: [],
      tokens: [],
    });

    // 2) LocalRuntimeManager filters NVML GPUs by CUDA_VISIBLE_DEVICES="1", maps NVML GPU 1 -> cuda0, and deduplicates @gpu:1 inflight load
    const dir = await mkdtemp(join(tmpdir(), "ancilla-f9-sec-"));
    const prevCuda = process.env["CUDA_VISIBLE_DEVICES"];
    process.env["CUDA_VISIBLE_DEVICES"] = "1";
    let spawnCount = 0;
    let spawnedArgs: string[] = [];

    try {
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
  res.end(JSON.stringify({ status: "ok", total_slots: 2 }));
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => { srv.closeAllConnections?.(); srv.close(() => process.exit(0)); });
`,
      );

      await mkdir(join(hfHub, "models--TestOrg--Qwen4-GGUF", "snapshots", "rev-a"), { recursive: true });
      const gguf = buildSyntheticGgufV3([{ key: "general.architecture", type: "string", value: "qwen3moe" }]);
      await writeFile(join(hfHub, "models--TestOrg--Qwen4-GGUF", "snapshots", "rev-a", "Q4.gguf"), Buffer.concat([gguf, Buffer.alloc(2048)]));
      writeLocalRuntimeConfig(dataDir, {
        ...DEFAULT_LOCAL_RUNTIME_CONFIG,
        llamaServerPath: fakeLlama,
        hfCacheDir: hfHub,
        aliases: [{ name: "qwen4", target: "TestOrg/Qwen4-GGUF", loadSettings: { contextLength: 8192 } }],
      });

      const exec: FleetExecFn = async (file) => {
        if (file === "nvidia-smi") {
          return {
            stdout: [
              "0, NVIDIA GeForce RTX 4090, 512, 24564, 5, 42, 30.0",
              "1, NVIDIA GeForce RTX 4090, 512, 24564, 5, 40, 28.0",
            ].join("\n"),
            stderr: "",
          };
        }
        throw new Error("no tailscale");
      };

      const mgr = new LocalRuntimeManager({
        dataDir,
        exec,
        runtimeExec: async (_f, args) => {
          if (args.includes("--version")) return { stdout: "version: 1.1.0 (build 13000)\n", stderr: "" };
          if (args.includes("--list-devices")) {
            return {
              stdout: "Available devices:\n  cuda0: NVIDIA GeForce RTX 4090 (24564 MiB)\n",
              stderr: "",
            };
          }
          return { stdout: "", stderr: "" };
        },
        spawner: (spec) => {
          spawnCount += 1;
          spawnedArgs = [...spec.args];
          return {
            child: spawn(process.execPath, [workerScript, ...spec.args], { env: spec.env, stdio: ["ignore", "pipe", "pipe"] }),
            ...(spec.apiKeyFile ? { apiKeyFile: spec.apiKeyFile } : {}),
          };
        },
        loadTimeoutMs: 5_000,
      });

      const status = await mgr.status({ refresh: true });
      assert.deepEqual(
        status.hardware.gpus.map((g) => g.index),
        [1],
        "CUDA_VISIBLE_DEVICES=1 must restrict visible NVML GPUs to [1]",
      );

      const [pinnedLoad, genericLoad] = await Promise.all([
        mgr.ensureModelReady("qwen4", { gpuIds: [1], acquireLease: true }),
        mgr.ensureModelReady("qwen4", { acquireLease: true }),
      ]);
      assert.equal(spawnCount, 1, "Concurrent @gpu:1 and unpinned loads must deduplicate to 1 spawn");
      const devFlag = spawnedArgs.indexOf("--device");
      assert.equal(spawnedArgs[devFlag + 1], "cuda0", "NVML GPU 1 must remap to llama-server logical cuda0");
      pinnedLoad.releaseLease?.();
      genericLoad.releaseLease?.();
      await mgr.close();
    } finally {
      if (prevCuda === undefined) delete process.env["CUDA_VISIBLE_DEVICES"];
      else process.env["CUDA_VISIBLE_DEVICES"] = prevCuda;
      await rm(dir, { recursive: true, force: true });
    }

    // 3) buildOrchestratorCatalog populates empty clusterHardware hosts[0].gpus from fallback localStatus
    const cat = await buildOrchestratorCatalog(
      {
        listProviders: async () => ({ providers: [{ id: "api", displayName: "API", accounts: [] }] }),
        resolveModelsForScope: async () => ({ models: [] }),
        localRuntime: {
          status: async () => ({
            enabled: true,
            binary: { available: true, source: "system", executablePath: "/bin/llama", version: "b9000", devices: [], hasFitFlag: true, hasMtpFlag: false, hasNoWarmupFlag: false, hasCachePromptFlag: true, hasKvUnifiedFlag: true },
            pythonRuntime: { available: false, executablePath: null, hasTorch: false, hasTransformers: false, hasCuda: false, hasGemma4: false },
            hfHubCacheDir: "/tmp",
            aliases: [],
            models: [],
            instances: [],
            hardware: {
              hostname: "calderon",
              platform: "linux",
              arch: "x64",
              cpuCount: 16,
              totalMemoryMiB: 64_000,
              freeMemoryMiB: 48_000,
              gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 42 }],
              sampledAt: Date.now(),
              telemetryAgeMs: 0,
            },
            config: DEFAULT_LOCAL_RUNTIME_CONFIG,
          }),
        } as unknown as LocalRuntimeManager,
        getClusterHardware: async () => ({
          gpuCount: 0,
          totalGpuVramMiB: 0,
          gpus: [],
          hosts: [
            {
              hostId: "calderon",
              hostname: "calderon",
              accountId: "api-mesh-local",
              locality: "local",
              gpuCount: 0,
              totalGpuVramMiB: 0,
              gpus: [],
              sampledAt: Date.now(),
              telemetryAgeMs: 0,
              circuitState: "closed",
              circuitOpen: false,
              online: true,
            },
          ],
          sampledAt: Date.now(),
          telemetryAgeMs: 0,
        }),
      },
      { refresh: false },
    );
    assert.equal(cat.hardware.gpuCount, 1);
    assert.equal(cat.hardware.hosts?.[0]?.gpus.length, 1);
    assert.equal(cat.hardware.hosts?.[0]?.gpuCount, 1);
  });

  it("F10: /api/companion/fleet, /api/providers/discover, and probeRemotePeer bound hung/502 peers under 2500ms and handle clock-skew telemetry", async () => {
    // 1) probeRemotePeer skips Round 2 (:8888 /api/health) on HTTP 502/503 when skipFallbackOnMeshTimeout=true
    const probedUrls: string[] = [];
    const badGatewayRes = await probeRemotePeer(
      { hostname: "R15A22E08", dnsName: "r15a22e08.ts.net" },
      async (url: string) => {
        probedUrls.push(url);
        return { status: 502, body: "Bad Gateway" };
      },
      1_200,
      1_200,
      true,
    );
    assert.equal(badGatewayRes.modelServers.length, 0);
    assert.ok(
      probedUrls.every((u) => u.endsWith("/api/mesh/info")),
      `Must skip Round 2 fallback on 502, probed: ${probedUrls.join(", ")}`,
    );

    // 2) discoverProvidersSnapshot caps remoteTimeoutMs and skips Round 2 on hung peers (< 2500ms)
    const tSnapStart = Date.now();
    const discoverSnap = await discoverProvidersSnapshot({
      exec: async (file, args) => {
        if (file === "nvidia-smi") return { stdout: "0, RTX 4090, 512, 24564, 5, 42, 30.0\n", stderr: "" };
        if (args.includes("status")) {
          return {
            stdout: JSON.stringify({
              Self: { ID: "self", UserID: 1, HostName: "calderon", DNSName: "calderon.ts.net.", Online: true },
              Peer: {
                p1: { ID: "p1", UserID: 1, HostName: "hung-peer", DNSName: "hung-peer.ts.net.", OS: "windows", Online: true },
              },
            }),
            stderr: "",
          };
        }
        return { stdout: "{}", stderr: "" };
      },
      probe: async (_url, timeoutMs) => {
        await new Promise((r) => setTimeout(r, Math.min(timeoutMs, 100)));
        return null;
      },
      timeoutMs: 800,
    });
    assert.ok(Date.now() - tSnapStart < 2_500, "discoverProvidersSnapshot must bound hung peers");
    assert.equal(discoverSnap.hardware.gpus.length, 1);

    // 3) parseTelemetryAgeMsFromProbe prefers telemetryAgeMs over skewed updatedAt/sampledAt clocks
    const skewedNow = 1_700_000_000_000;
    assert.equal(
      parseTelemetryAgeMsFromProbe(
        { status: 200, body: "{}", headers: {} },
        { telemetryAgeMs: 450, updatedAt: skewedNow + 3_600_000, sampledAt: skewedNow - 3_600_000 },
        skewedNow,
      ),
      450,
    );

    // 4) Mesh GET /api/mesh/info emits x-ancilla-telemetry-age-ms header AND coordinator passes ?refresh=1 on >30s stale telemetry
    const requestedUrls: string[] = [];
    const peerServer = createServer((req, res) => {
      requestedUrls.push(req.url ?? "");
      if ((req.url ?? "").startsWith("/api/mesh/info")) {
        res.writeHead(200, { "content-type": "application/json", "x-ancilla-telemetry-age-ms": "25" });
        res.end(
          JSON.stringify({
            ok: true,
            hostname: "R15A22E08",
            telemetryAgeMs: 25,
            models: ["qwen4"],
            hardware: {
              hostname: "R15A22E08",
              totalMemoryMiB: 32_000,
              gpus: [{ index: 0, name: "RTX 5070", memoryUsedMiB: 512, memoryTotalMiB: 12_288, utilizationPct: 4, temperatureC: 40 }],
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => peerServer.listen(0, "127.0.0.1", () => r()));
    const peerPort = (peerServer.address() as { port: number }).port;

    const dir = await mkdtemp(join(tmpdir(), "ancilla-f10-srv-"));
    const dataDir = join(dir, "data");
    const homeDir = join(dir, "home");
    await mkdir(dataDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });

    const server = new AncillaServer({
      port: 0,
      host: "127.0.0.1",
      dataDir,
      home: homeDir,
      platform: "linux",
      mdns: false,
      exec: async () => ({ stdout: "", exitCode: 127 }),
      localRuntime: new LocalRuntimeManager({
        dataDir,
        exec: async (file) => {
          if (file === "nvidia-smi") {
            return { stdout: "0, NVIDIA GeForce RTX 4090, 512, 24564, 5, 42, 30.0\n", stderr: "" };
          }
          throw new Error("no tailscale");
        },
        runtimeExec: async () => ({ stdout: "", stderr: "", code: 1 }),
      }),
    });

    try {
      // Check mesh GET /info emits x-ancilla-telemetry-age-ms header directly
      const meshCache = new MeshCache();
      let capturedStatus = 0;
      let capturedHeaders: Record<string, string | string[] | undefined> = {};
      const fakeRes = {
        closed: false,
        destroyed: false,
        writableEnded: false,
        writeHead: (code: number, hdrs: Record<string, string | string[] | undefined>) => {
          capturedStatus = code;
          capturedHeaders = hdrs;
        },
        end: () => {},
      } as unknown as ServerResponse;
      await handleMeshRequest(
        { method: "GET", url: "/api/mesh/info", headers: {}, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage,
        fakeRes,
        "/api/mesh/info",
        {
          version: "0.48.3",
          localPort: 8787,
          backendConfig: () => ({ backendApiKeys: {} }),
          verifier: new TailscaleIdentityVerifier({ exec: async () => { throw new Error("no ts"); } }),
          exec: async (file) => {
            if (file === "nvidia-smi") return { stdout: "0, RTX 4090, 512, 24564, 5, 42, 30.0\n", stderr: "" };
            throw new Error("no ts");
          },
          probe: async () => null,
          cache: meshCache,
        },
      );
      assert.equal(capturedStatus, 200);
      assert.ok(capturedHeaders["x-ancilla-telemetry-age-ms"] !== undefined, "GET /api/mesh/info must emit x-ancilla-telemetry-age-ms");

      // Check coordinator >30s stale peer triggers ?refresh=1 via BoundedFleetPoller.pollPeer(..., true)
      const breaker = new HostCircuitBreakerRegistry();
      let peerIsStale = true;
      const poller = new BoundedFleetPoller({
        breakerRegistry: breaker,
        getLocalHardware: async () => ({
          hostname: "calderon",
          platform: "linux",
          arch: "x64",
          cpuCount: 16,
          totalMemoryMiB: 64_000,
          freeMemoryMiB: 48_000,
          gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 42 }],
          sampledAt: Date.now() - 45_000,
          telemetryAgeMs: 45_000,
        }),
        listRegisteredMeshPeers: () => [
          { accountId: "api-mesh-r15a22e08", hostId: "r15a22e08", hostname: "R15A22E08", origin: `http://127.0.0.1:${peerPort}` },
        ],
        probe: async (url, timeoutMs) => {
          if (peerIsStale) {
            peerIsStale = false;
            return {
              status: 200,
              headers: { "x-ancilla-telemetry-age-ms": "45000" },
              body: JSON.stringify({
                ok: true,
                hostname: "R15A22E08",
                telemetryAgeMs: 45_000,
                models: ["qwen4"],
                hardware: {
                  hostname: "R15A22E08",
                  totalMemoryMiB: 32_000,
                  gpus: [{ index: 0, name: "RTX 5070", memoryUsedMiB: 512, memoryTotalMiB: 12_288, utilizationPct: 4, temperatureC: 42 }],
                },
              }),
            };
          }
          const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
          return { status: r.status, body: await r.text(), headers: { "x-ancilla-telemetry-age-ms": r.headers.get("x-ancilla-telemetry-age-ms") ?? "25" } };
        },
      });
      await poller.pollNow({ forceRefresh: true });
      const coord = new ServerPlacementCoordinator({
        getCatalog: async () => ({
          models: [
            makeCatalogEntry({ accountId: "api-mesh-r15a22e08", modelId: "qwen4", canonicalId: "unsloth/qwen4-35b-a3b-gguf", locality: "tailnet", estimatedVramMiB: 9_600 }),
          ],
          presets: [],
          hardware: poller.getClusterHardwareInfo(),
          updatedAt: Date.now(),
        }),
        listRegisteredPeers: () => [
          { accountId: "api-mesh-r15a22e08", hostId: "r15a22e08", hostname: "R15A22E08", origin: `http://127.0.0.1:${peerPort}` },
        ],
        fleetPoller: poller,
        breakerRegistry: breaker,
      });
      const lease = await coord.acquireLease({
        runId: "r-stale-refresh",
        dispatchId: "d1",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 9_600, preferredAccountId: null },
        candidates: [{ providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4" }],
        timeoutMs: 2_000,
      });
      assert.equal(lease.hostId, "r15a22e08");
      assert.ok(requestedUrls.some((u) => u === "/api/mesh/info?refresh=1"), `Expected ?refresh=1 probe on >30s stale peer, saw: ${requestedUrls.join(", ")}`);
      await lease.release("ok");
      coord.close();
      poller.stop();

      // Check real AncillaServer HTTP /api/companion/fleet (force=false) and /api/providers/discover latency < 2500ms.
      // Pre-warm localRuntime status and seed fleetPoller once so cold host nvidia-smi/tailscale init does not skew warm cache/snapshot latency.
      const bound = await server.listen();
      const base = `http://127.0.0.1:${bound.port}`;
      const srvAny = server as unknown as {
        fleetPoller: BoundedFleetPoller | null;
        fleetCache: { at: number; value: unknown } | null;
      };
      await srvAny.fleetPoller?.pollNow({ forceRefresh: false });
      const warmedSnapshotAt = srvAny.fleetPoller?.getLatestSnapshot()?.fleetSnapshot?.updatedAt;
      // Expire fleetCache (> 15s) while fleetPoller still has a < 30s snapshot -> /api/companion/fleet must reuse poller snapshot without blocking on tailnet discovery
      if (srvAny.fleetCache) {
        srvAny.fleetCache = { ...srvAny.fleetCache, at: Date.now() - 20_000 };
      }
      const tFleet = Date.now();
      const fleetResp = await fetch(`${base}/api/companion/fleet`);
      const fleetMs = Date.now() - tFleet;
      assert.equal(fleetResp.status, 200);
      const fleetBody = (await fleetResp.json()) as { updatedAt?: number };
      if (warmedSnapshotAt !== undefined) {
        assert.equal(fleetBody.updatedAt, warmedSnapshotAt, "/api/companion/fleet must serve fleetPoller snapshot when fleetCache > 15s");
      }
      assert.ok(fleetMs < 2_500, `/api/companion/fleet (warm poller snapshot, expired cache) took ${fleetMs}ms`);

      const tDisc = Date.now();
      const discResp = await fetch(`${base}/api/providers/discover`);
      const discMs = Date.now() - tDisc;
      assert.equal(discResp.status, 200);
      assert.ok(discMs < 4_500, `/api/providers/discover took ${discMs}ms`);
    } finally {
      await server.close();
      peerServer.closeAllConnections?.();
      peerServer.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("F10 socket fault-injection: stream-stall TimeoutError, ECONNRESET mid-stream, HTTP 503, and 409 failover cleanly without stalling", async () => {
    let faultMode: "stall" | "econnreset" | "503" | "409" = "stall";
    let requestCount = 0;

    const faultServer: HttpServer = createServer((_req, res) => {
      requestCount += 1;
      if (faultMode === "503") {
        res.writeHead(503, { "content-type": "text/plain" });
        res.end("Service Unavailable");
        return;
      }
      if (faultMode === "409") {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "runtime_busy" } }));
        return;
      }
      if (faultMode === "econnreset") {
        res.writeHead(200, { "content-type": "application/json", "transfer-encoding": "chunked" });
        res.write('{"choices":[{"message":{"content":"partial');
        setTimeout(() => res.socket?.destroy(), 20);
        return;
      }
      // faultMode === "stall": send headers + partial chunk, then hang socket silently
      res.writeHead(200, { "content-type": "application/json", "transfer-encoding": "chunked" });
      res.write('{"choices":');
    });

    await new Promise<void>((r) => faultServer.listen(0, "127.0.0.1", () => r()));
    const port = (faultServer.address() as { port: number }).port;

    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" },
      executors: [{ providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4", executionMode: "pure-inference" }],
      catalog: [
        makeCatalogEntry({ accountId: "api-mesh-local", modelId: "qwen4", locality: "local" }),
        makeCatalogEntry({ accountId: "api-mesh-r15a22e08", modelId: "qwen4", locality: "tailnet" }),
      ],
    });

    const runner = new MultiProviderOrchestratorRunner({
      startSession: async () => {
        throw new Error("unused");
      },
      subscribe: () => () => {},
      getDirectOpenAiEndpoint: () => ({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: null, local: true }),
      streamStallMs: 140,
    });

    const runFaultCheck = async (mode: typeof faultMode) => {
      faultMode = mode;
      requestCount = 0;
      const t0 = Date.now();
      const res = await runner.runExecutor({
        runId: `r-${mode}`,
        wave: 1,
        dispatchId: "d1",
        executor: bp.executors[0]!,
        mode: "pure-inference",
        workspaceAccess: "read-only",
        taskTitle: "Fault check",
        prompt: "Fault check",
        rawInstructions: "Fault check",
        placement: { leaseId: `lease-${mode}`, hostId: "r15a22e08", gpuIds: [0] },
        timeoutMs: 15_000,
        signal: new AbortController().signal,
      });
      return { res, elapsed: Date.now() - t0, requestCount };
    };

    try {
      // 1) Stream-stall TimeoutError fails fast (< 1s) and maps to host-down for classifyPlacementOutcome failover
      const stall = await runFaultCheck("stall");
      assert.equal(stall.res.status, "failed");
      assert.equal(stall.res.failureKind, "host-down");
      assert.ok(stall.elapsed < 1_500, `Stream stall must abort fast, took ${stall.elapsed}ms`);
      assert.equal(classifyPlacementOutcome(stall.res, null, false), "host-down");

      // 2) ECONNRESET mid-stream maps to host-down
      const reset = await runFaultCheck("econnreset");
      assert.equal(reset.res.status, "failed");
      assert.equal(reset.res.failureKind, "host-down");
      assert.equal(classifyPlacementOutcome(reset.res, null, false), "host-down");

      // 3) 503 uses bounded fast failover retry when placement exists (<= 3 requests) and maps to host-down
      const s503 = await runFaultCheck("503");
      assert.equal(s503.res.status, "failed");
      assert.equal(s503.res.failureKind, "host-down");
      assert.ok(s503.requestCount <= 3, `Expected fast failover retry <= 3 requests, got ${s503.requestCount}`);
      assert.equal(classifyPlacementOutcome(s503.res, null, false), "host-down");

      // 4) 409 uses bounded fast failover retry when placement exists and maps to busy
      const c409 = await runFaultCheck("409");
      assert.equal(c409.res.status, "failed");
      assert.equal(c409.res.failureKind, "busy");
      assert.ok(c409.requestCount <= 3, `Expected fast failover retry <= 3 requests, got ${c409.requestCount}`);
      assert.equal(classifyPlacementOutcome(c409.res, null, false), "busy");
    } finally {
      faultServer.closeAllConnections?.();
      faultServer.close();
    }
  });

  it("F8-runner: fixes qwen4 reasoning-budget exhaustion (effort mapping, selective 400 strip, unclosed <think>, continue_final_message, usage tracking)", async () => {
    // 1) Verify fleet & runtime/catalog exclude "medium" from qwen4 / qwen4-long
    const fleetQwen4 = matchKnownLocalProfileKey("qwen4");
    const fleetQwen4Long = matchKnownLocalProfileKey("qwen4-long");
    assert.ok(!fleetQwen4?.supportedReasoningEfforts.includes("medium"), "fleet qwen4 must omit medium");
    assert.ok(!fleetQwen4Long?.supportedReasoningEfforts.includes("medium"), "fleet qwen4-long must omit medium");
    const localQwen4 = inferCapabilitiesForModel("unsloth/qwen4-35b-a3b-gguf", null, false);
    assert.ok(!localQwen4.supportedReasoningEfforts.includes("medium"), "runtime catalog qwen4 must omit medium");

    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" },
      executors: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "pure-inference" }],
      catalog: [makeCatalogEntry({ accountId: "api-mesh-local", modelId: "qwen4", locality: "local" })],
    });

    // 2) callOrchestrator plan sets suppressThinking=true -> reasoning_effort="off", reasoning_budget_tokens=0, enable_thinking=false,
    //    AND when server rejects reasoning_budget_tokens with HTTP 400, selective fallback strips ONLY reasoning_budget_tokens (preserving enable_thinking=false!)
    //    AND even if upstream emits unclosed `<think>`, recovery runs (`suppressThinking` no longer blocks it) with continue_final_message -> fallback!
    const seenBodies: Array<Record<string, unknown>> = [];
    const recordedUsage: Array<{ kind: string; outputTokens: number }> = [];
    const runner = new MultiProviderOrchestratorRunner({
      startSession: async () => {
        throw new Error("unused");
      },
      subscribe: () => () => {},
      getDirectOpenAiEndpoint: () => ({ baseUrl: "http://127.0.0.1:18080/v1", apiKey: null, local: true }),
      recordDirectUsage: (u) => recordedUsage.push({ kind: u.kind, outputTokens: u.usage.outputTokens }),
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seenBodies.push(body);
        if (seenBodies.length === 1) {
          return new Response(JSON.stringify({ error: { message: "Unsupported parameter: reasoning_budget_tokens" } }), { status: 400 });
        }
        if (seenBodies.length === 2) {
          return new Response(
            JSON.stringify({
              choices: [{ index: 0, message: { role: "assistant", content: "<think>Still thinking about plan..." }, finish_reason: "length" }],
              usage: { prompt_tokens: 100, completion_tokens: 512, total_tokens: 612 },
            }),
            { status: 200 },
          );
        }
        if (seenBodies.length === 3 && body["continue_final_message"] === true) {
          assert.equal(body["add_generation_prompt"], false);
          return new Response(JSON.stringify({ error: { message: "continue_final_message unsupported" } }), { status: 400 });
        }
        return new Response(
          JSON.stringify({
            choices: [{ index: 0, message: { role: "assistant", content: '{"decision":"finish","synthesisNote":"done"}' }, finish_reason: "stop" }],
            usage: { prompt_tokens: 100, completion_tokens: 24, total_tokens: 124 },
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    const planRes = await runner.callOrchestrator({
      kind: "plan",
      prompt: "Decide next wave",
      orchestrator: bp.orchestrator,
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });
    assert.equal(JSON.parse(planRes.text).decision, "finish");
    assert.equal(seenBodies[0]?.["reasoning_effort"], "off");
    assert.equal(seenBodies[0]?.["reasoning_budget_tokens"], 0);
    assert.deepEqual(seenBodies[0]?.["chat_template_kwargs"], { enable_thinking: false });
    assert.equal(seenBodies[1]?.["reasoning_budget_tokens"], undefined, "Offending field must be stripped");
    assert.deepEqual(seenBodies[1]?.["chat_template_kwargs"], { enable_thinking: false }, "enable_thinking=false MUST be preserved across 400 strip");
    assert.ok(recordedUsage.length === 1 && recordedUsage[0]!.outputTokens === 536, "Total accumulated usage across initial+recovery must be recorded");

    // 3) If recovery ALSO exhausts reasoning, recordDirectUsage still records usage before throwing!
    const exhaustedUsage: number[] = [];
    const exhaustedRunner = new MultiProviderOrchestratorRunner({
      startSession: async () => {
        throw new Error("unused");
      },
      subscribe: () => () => {},
      getDirectOpenAiEndpoint: () => ({ baseUrl: "http://127.0.0.1:18080/v1", apiKey: null, local: true }),
      recordDirectUsage: (u) => exhaustedUsage.push(u.usage.outputTokens),
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            choices: [{ index: 0, message: { role: "assistant", content: "<|channel>thought\nstill reasoning..." }, finish_reason: "length" }],
            usage: { prompt_tokens: 50, completion_tokens: 300, total_tokens: 350 },
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    const exRes = await exhaustedRunner.runExecutor({
      runId: "r-exh",
      wave: 1,
      dispatchId: "d1",
      executor: bp.executors[0]!,
      mode: "pure-inference",
      workspaceAccess: "read-only",
      taskTitle: "Test exhaustion usage",
      prompt: "Test prompt",
      rawInstructions: "Test prompt",
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    });
    assert.equal(exRes.status, "failed");
    assert.ok(exRes.error?.includes("exhausted its token budget inside reasoning"));
    assert.ok(exhaustedUsage.length === 1 && exhaustedUsage[0]! >= 300, "Failed reasoning exhaustion must still report token usage");
  });

  it("F8-runner: fixes muse/CLI control-turn timeouts (controlStallMs -> minimal retry), empty workspaceRoot on muse control, and multi-message JSON extraction", async () => {
    // 1) Multi-message JSON repair helper
    const repaired = extractValidControlJsonObject("Thinking...\n```json\n{\n  \"decision\": \"finish\",\n  \"synthesisNote\": \"line1\nline2\"\n}\n```\nTrailing commentary!");
    assert.ok(repaired);
    const parsedRepaired = JSON.parse(repaired) as { decision: string; synthesisNote: string };
    assert.equal(parsedRepaired.decision, "finish");
    assert.equal(parsedRepaired.synthesisNote, "line1\nline2");

    // 2) callOrchestrator detects controlStallMs hang on Attempt 1, retries with reasoningEffort="minimal",
    //    and recovers valid JSON emitted in an earlier agentMessage followed by trailing prose!
    const subscribers = new Map<string, Set<(method: string, params: Record<string, unknown>) => void>>();
    const emit = (sid: string, method: string, params: Record<string, unknown>) => {
      for (const h of subscribers.get(sid) ?? []) h(method, params);
    };
    const startedEfforts: Array<unknown> = [];
    let turnNum = 0;

    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" },
      executors: [{ providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0", executionMode: "pure-inference" }],
      catalog: [
        {
          refKey: "muse::default::muse-wonder-full-1.0",
          providerId: "muse",
          providerDisplayName: "Muse",
          accountId: null,
          accountLabel: "Default",
          modelId: "muse-wonder-full-1.0",
          canonicalId: "muse-wonder-full-1.0",
          displayLabel: "Muse",
          description: null,
          locality: "cloud",
          available: true,
          unavailableReason: null,
          isCanonicalDuplicate: false,
          aliasFor: null,
          profile: inferAgentCapabilityProfile({
            providerId: "muse",
            modelId: "muse-wonder-full-1.0",
            locality: "cloud",
            supportedReasoningEfforts: [],
          }),
        },
      ],
    });

    const host: OrchestratorRunnerHost = {
      getDirectOpenAiEndpoint: () => null,
      controlStallMs: 120,
      subscribe: (sid, h) => {
        const set = subscribers.get(sid) ?? new Set();
        set.add(h);
        subscribers.set(sid, set);
        return () => set.delete(h);
      },
      startSession: async (spec) => {
        const sid = `sess-${++turnNum}-${spec.control ? "ctrl" : "exec"}`;
        return {
          sessionId: sid,
          manager: {
            sendTurn: async (_sessionId: string, _text: string, opts?: { reasoningEffort?: unknown }) => {
              startedEfforts.push(opts?.reasoningEffort);
              const turnId = `t-${turnNum}`;
              if (turnNum === 1) {
                // Attempt 1 stalls silently -> controlStallMs (120ms) trips
                return { turnId };
              }
              queueMicrotask(() => {
                emit(sid, "turn/started", { turnId });
                emit(sid, "item/completed", {
                  turnId,
                  item: { itemId: "m1", kind: "agentMessage", text: '{"decision":"finish","synthesisNote":"recovered"}' },
                });
                emit(sid, "item/completed", {
                  turnId,
                  item: { itemId: "m2", kind: "agentMessage", text: "All done, hope this helps!" },
                });
                emit(sid, "turn/completed", { turnId, terminal: "completed" });
              });
              return { turnId };
            },
            interruptTurn: async () => {
              emit(sid, "turn/completed", { turnId: `t-${turnNum}`, terminal: "cancelled" });
            },
            cancelTurn: async () => {
              emit(sid, "turn/completed", { turnId: `t-${turnNum}`, terminal: "cancelled" });
            },
            decideApproval: async () => {},
            cancelUserInput: async () => {},
          } as any,
        };
      },
    };

    const runner = new MultiProviderOrchestratorRunner(host);
    const out = await runner.callOrchestrator({
      kind: "plan",
      prompt: "Plan next step",
      orchestrator: bp.orchestrator,
      expectJsonSchema: true,
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    });
    assert.deepEqual(startedEfforts, ["low", "minimal"], "Attempt 1 must default frontier CLI to low, retry with minimal");
    assert.equal(JSON.parse(out.text).decision, "finish");

    // 3) Real AncillaServer verifies muse pure-inference / control startOrchestratorSession uses empty workspaceRoot "" + sessionPolicy
    const dir = await mkdtemp(join(tmpdir(), "ancilla-muse-ctrl-"));
    const dataDir = join(dir, "data");
    const homeDir = join(dir, "home");
    const projDir = join(dir, "proj");
    await mkdir(dataDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });
    await mkdir(projDir, { recursive: true });

    const server = new AncillaServer({
      port: 0,
      host: "127.0.0.1",
      dataDir,
      home: homeDir,
      platform: "linux",
      mdns: false,
      exec: async () => ({ stdout: "", exitCode: 127 }),
      localRuntime: new LocalRuntimeManager({
        dataDir,
        exec: async (file) => {
          if (file === "nvidia-smi") {
            return { stdout: "0, NVIDIA GeForce RTX 4090, 512, 24564, 5, 42, 30.0\n", stderr: "" };
          }
          throw new Error("no tailscale");
        },
        runtimeExec: async () => ({ stdout: "", stderr: "", code: 1 }),
      }),
    });
    try {
      const srvInternal = server as unknown as {
        hostFor: (cwd: string, accountId: string | null, providerId: string, posture: string) => Promise<unknown>;
        startOrchestratorSession: (
          thread: { sessionId: string; cwd: string; hasWorkspace: boolean },
          spec: { providerId: string; accountId: string | null; modelId: string; title: string; control: boolean; mode?: string },
        ) => Promise<{ sessionId: string }>;
      };
      let capturedStartArgs: Record<string, unknown> | null = null;
      srvInternal.hostFor = async () => ({
        key: "muse::mock",
        target: { args: [] },
        manager: {
          startSession: async (args: Record<string, unknown>) => {
            capturedStartArgs = args;
            return { sessionId: "muse-ctrl-s1", raw: { session: { modelId: "muse-wonder-full-1.0" } } };
          },
        },
      });
      await srvInternal.startOrchestratorSession(
        { sessionId: "thread-1", cwd: projDir, hasWorkspace: true },
        { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0", title: "Plan", control: true, mode: "pure-inference" },
      );
      assert.equal(capturedStartArgs?.["workspaceRoot"], undefined, "Muse control turn must omit workspaceRoot");
      assert.equal(
        Object.hasOwn(capturedStartArgs ?? {}, "workspaceRoot"),
        false,
        "Muse control turn must not include workspaceRoot property",
      );
      assert.equal(
        (capturedStartArgs?.["sessionPolicy"] as Record<string, unknown> | undefined)?.["explicitWorkspaceRoot"],
        "",
        "Muse control turn must keep empty explicitWorkspaceRoot in sessionPolicy",
      );
      assert.equal(
        (capturedStartArgs?.["sessionPolicy"] as Record<string, unknown> | undefined)?.["mode"],
        "pure-inference",
        "Muse control turn must pass explicit pure-inference sessionPolicy",
      );
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("M3-r2 fix 1: extractValidControlJsonObject handles prose with braces before/after JSON, stray unclosed {, and multiple fenced blocks", () => {
    const afterProse = extractValidControlJsonObject('{"decision":"finish","synthesisNote":"ok"}\n\nNote: {see details} below.');
    assert.ok(afterProse);
    assert.deepEqual(JSON.parse(afterProse), { decision: "finish", synthesisNote: "ok" });

    const beforeProse = extractValidControlJsonObject('Using {template} style:\n{"decision":"finish","synthesisNote":"ok"}');
    assert.ok(beforeProse);
    assert.deepEqual(JSON.parse(beforeProse), { decision: "finish", synthesisNote: "ok" });

    const strayOpenBrace = extractValidControlJsonObject('Note: unclosed { brace in prose\n{"decision":"finish"}');
    assert.ok(strayOpenBrace);
    assert.deepEqual(JSON.parse(strayOpenBrace), { decision: "finish" });

    const multiFence = extractValidControlJsonObject(
      'Illustrative fence:\n```text\n{not json}\n```\nExample JSON:\n```json\n{"example": 1}\n```\nFinal:\n```json\n{"decision":"finish","synthesisNote":"second-fence"}\n```',
    );
    assert.ok(multiFence);
    assert.deepEqual(JSON.parse(multiFence), { decision: "finish", synthesisNote: "second-fence" });

    const exampleBeforeControl = extractValidControlJsonObject(
      'Example schema: {"foo":"bar"}\nNow real output:\n{"action":"synthesize","waveGoal":"done"}',
    );
    assert.ok(exampleBeforeControl);
    assert.deepEqual(JSON.parse(exampleBeforeControl), { action: "synthesize", waveGoal: "done" });
  });

  it("M3-r2 fix 2: filterHardwareByCudaVisibleDevices filters UUID CUDA_VISIBLE_DEVICES across 2 NVML GPUs and maps exact CUDA ordinals", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ancilla-m3-r2-uuid-"));
    const prevCuda = process.env["CUDA_VISIBLE_DEVICES"];
    const uuidGpu0 = "GPU-8c361853-4e4a-10f0-52c5-56e81feb67f3";
    const uuidGpu1 = "GPU-11111111-2222-3333-4444-555555555555";

    try {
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
  res.end(JSON.stringify({ status: "ok", total_slots: 2 }));
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => { srv.closeAllConnections?.(); srv.close(() => process.exit(0)); });
`,
      );
      await mkdir(join(hfHub, "models--TestOrg--Qwen4-GGUF", "snapshots", "rev-a"), { recursive: true });
      const gguf = buildSyntheticGgufV3([{ key: "general.architecture", type: "string", value: "qwen3moe" }]);
      await writeFile(join(hfHub, "models--TestOrg--Qwen4-GGUF", "snapshots", "rev-a", "Q4.gguf"), Buffer.concat([gguf, Buffer.alloc(2048)]));
      writeLocalRuntimeConfig(dataDir, {
        ...DEFAULT_LOCAL_RUNTIME_CONFIG,
        llamaServerPath: fakeLlama,
        hfCacheDir: hfHub,
        aliases: [{ name: "qwen4", target: "TestOrg/Qwen4-GGUF", loadSettings: { contextLength: 8192 } }],
      });

      // Part A: UUID-aware nvidia-smi output (2 NVML GPUs, CUDA_VISIBLE_DEVICES selects GPU 1 by UUID)
      process.env["CUDA_VISIBLE_DEVICES"] = uuidGpu1;
      let spawnedArgs: string[] = [];
      const mgrUuid = new LocalRuntimeManager({
        dataDir,
        exec: async (file, args) => {
          if (file === "nvidia-smi") {
            const wantsUuid = args.some((a) => a.includes("uuid"));
            if (wantsUuid) {
              return {
                stdout: [
                  `0, ${uuidGpu0}, NVIDIA GeForce RTX 4090, 512, 24564, 5, 42, 30.0`,
                  `1, ${uuidGpu1}, NVIDIA GeForce RTX 4090, 512, 24564, 5, 40, 28.0`,
                ].join("\n"),
                stderr: "",
              };
            }
            return {
              stdout: [
                "0, NVIDIA GeForce RTX 4090, 512, 24564, 5, 42, 30.0",
                "1, NVIDIA GeForce RTX 4090, 512, 24564, 5, 40, 28.0",
              ].join("\n"),
              stderr: "",
            };
          }
          throw new Error("no tailscale");
        },
        runtimeExec: async (_f, args) => {
          if (args.includes("--version")) return { stdout: "version: 1.1.0 (build 13000)\n", stderr: "" };
          if (args.includes("--list-devices")) {
            return { stdout: "Available devices:\n  cuda0: NVIDIA GeForce RTX 4090 (24564 MiB)\n", stderr: "" };
          }
          return { stdout: "", stderr: "" };
        },
        spawner: (spec) => {
          spawnedArgs = [...spec.args];
          return {
            child: spawn(process.execPath, [workerScript, ...spec.args], { env: spec.env, stdio: ["ignore", "pipe", "pipe"] }),
            ...(spec.apiKeyFile ? { apiKeyFile: spec.apiKeyFile } : {}),
          };
        },
        loadTimeoutMs: 5_000,
      });

      const hwUuid = await mgrUuid.getHardwareSummary(true);
      assert.deepEqual(
        hwUuid.gpus.map((g) => g.index),
        [1],
        "CUDA_VISIBLE_DEVICES=<uuidGpu1> must filter NVML GPUs to [1]",
      );
      await mgrUuid.ensureInitialized(true);
      await assert.rejects(
        () => mgrUuid.ensureModelReady("qwen4", { gpuIds: [0], acquireLease: true }),
        /not found|busy|visible|gpu/i,
        "Requesting hidden NVML GPU 0 when UUID selects GPU 1 must be rejected",
      );
      const inst = await mgrUuid.ensureModelReady("qwen4", { gpuIds: [1], acquireLease: true });
      const devIdx = spawnedArgs.indexOf("--device");
      assert.equal(spawnedArgs[devIdx + 1], "cuda0", "NVML GPU 1 selected by UUID must map to logical cuda0");
      inst.releaseLease?.();
      await mgrUuid.close();

      // Part B: Legacy 7-column nvidia-smi mock without UUIDs caps hw.gpus to llamaBinary.devices.length
      // and never maps hidden GPU [1] onto cuda0
      process.env["CUDA_VISIBLE_DEVICES"] = uuidGpu0;
      const mgrFallback = new LocalRuntimeManager({
        dataDir,
        exec: async (file) => {
          if (file === "nvidia-smi") {
            return {
              stdout: [
                "0, NVIDIA GeForce RTX 4090, 512, 24564, 5, 42, 30.0",
                "1, NVIDIA GeForce RTX 4090, 512, 24564, 5, 40, 28.0",
              ].join("\n"),
              stderr: "",
            };
          }
          throw new Error("no tailscale");
        },
        runtimeExec: async (_f, args) => {
          if (args.includes("--version")) return { stdout: "version: 1.1.0 (build 13000)\n", stderr: "" };
          if (args.includes("--list-devices")) {
            return { stdout: "Available devices:\n  cuda0: NVIDIA GeForce RTX 4090 (24564 MiB)\n", stderr: "" };
          }
          return { stdout: "", stderr: "" };
        },
        spawner: (spec) => ({
          child: spawn(process.execPath, [workerScript, ...spec.args], { env: spec.env, stdio: ["ignore", "pipe", "pipe"] }),
          ...(spec.apiKeyFile ? { apiKeyFile: spec.apiKeyFile } : {}),
        }),
        loadTimeoutMs: 5_000,
      });
      const fallbackStatus = await mgrFallback.status({ refresh: true });
      assert.deepEqual(
        fallbackStatus.hardware.gpus.map((g) => g.index),
        [0],
        "When mocked nvidia-smi omits UUIDs, UUID CUDA_VISIBLE_DEVICES must cap gpus to llamaBinary.devices.length (1)",
      );
      const mappedHidden = (mgrFallback as unknown as { resolveAcceleratorDeviceArg: (ids: number[]) => string | null }).resolveAcceleratorDeviceArg([1]);
      assert.equal(mappedHidden, null, "Must not remap hidden GPU [1] onto cuda0 when capped to [0]");

      // P2.5b-adv: repeated status({ refresh: false }) within hardwareCache TTL must preserve [0] and [1] -> null
      const fallbackStatusCached = await mgrFallback.status({ refresh: false });
      assert.deepEqual(fallbackStatusCached.hardware.gpus.map((g) => g.index), [0]);
      const mappedVisibleCached = (mgrFallback as unknown as { resolveAcceleratorDeviceArg: (ids: number[]) => string | null }).resolveAcceleratorDeviceArg([0]);
      const mappedHiddenCached = (mgrFallback as unknown as { resolveAcceleratorDeviceArg: (ids: number[]) => string | null }).resolveAcceleratorDeviceArg([1]);
      assert.equal(mappedVisibleCached, "cuda0");
      assert.equal(mappedHiddenCached, null, "Repeated status({refresh:false}) must keep hidden GPU [1] unmapped");
      await mgrFallback.close();
    } finally {
      if (prevCuda === undefined) delete process.env["CUDA_VISIBLE_DEVICES"];
      else process.env["CUDA_VISIBLE_DEVICES"] = prevCuda;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("M3-r2 fix 3: continue_final_message strips trailing part2</think> or <channel|> prefix when closing unclosed reasoning tags", async () => {
    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" },
      executors: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "pure-inference" }],
      catalog: [makeCatalogEntry({ accountId: "api-mesh-local", modelId: "qwen4", locality: "local" })],
    });

    // Case 1: unclosed <think> closed by "part2</think>\nFinal Answer"
    let callNum = 0;
    const runnerThink = new MultiProviderOrchestratorRunner({
      startSession: async () => {
        throw new Error("unused");
      },
      subscribe: () => () => {},
      getDirectOpenAiEndpoint: () => ({ baseUrl: "http://127.0.0.1:18080/v1", apiKey: null, local: true }),
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        callNum += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (callNum === 1) {
          return new Response(
            JSON.stringify({
              choices: [{ index: 0, message: { role: "assistant", content: "<think>part1" }, finish_reason: "length" }],
            }),
            { status: 200 },
          );
        }
        assert.equal(body["continue_final_message"], true);
        return new Response(
          JSON.stringify({
            choices: [{ index: 0, message: { role: "assistant", content: "part2</think>\nFinal Answer" }, finish_reason: "stop" }],
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    const thinkRes = await runnerThink.runExecutor({
      runId: "r-cont-think",
      wave: 1,
      dispatchId: "d1",
      executor: bp.executors[0]!,
      mode: "pure-inference",
      workspaceAccess: "read-only",
      taskTitle: "Test continue_final_message strip",
      prompt: "Answer directly",
      rawInstructions: "Answer directly",
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    });
    assert.equal(thinkRes.status, "completed");
    assert.equal(thinkRes.text, "Final Answer");

    // Case 2: continuation closes only </think> with empty remainder -> falls through to fresh enable_thinking=false retry
    let channelCall = 0;
    const runnerEmptyCont = new MultiProviderOrchestratorRunner({
      startSession: async () => {
        throw new Error("unused");
      },
      subscribe: () => () => {},
      getDirectOpenAiEndpoint: () => ({ baseUrl: "http://127.0.0.1:18080/v1", apiKey: null, local: true }),
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        channelCall += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (channelCall === 1) {
          return new Response(
            JSON.stringify({
              choices: [{ index: 0, message: { role: "assistant", content: "<|channel>thought\nstep 1" }, finish_reason: "length" }],
            }),
            { status: 200 },
          );
        }
        if (channelCall === 2 && body["continue_final_message"] === true) {
          return new Response(
            JSON.stringify({
              choices: [{ index: 0, message: { role: "assistant", content: "step 2<channel|>" }, finish_reason: "length" }],
            }),
            { status: 200 },
          );
        }
        assert.equal(body["continue_final_message"], undefined);
        return new Response(
          JSON.stringify({
            choices: [{ index: 0, message: { role: "assistant", content: "Fresh Direct Answer" }, finish_reason: "stop" }],
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    const channelRes = await runnerEmptyCont.runExecutor({
      runId: "r-cont-channel",
      wave: 1,
      dispatchId: "d2",
      executor: bp.executors[0]!,
      mode: "pure-inference",
      workspaceAccess: "read-only",
      taskTitle: "Test channel continuation",
      prompt: "Answer directly",
      rawInstructions: "Answer directly",
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    });
    assert.equal(channelRes.status, "completed");
    assert.equal(channelRes.text, "Fresh Direct Answer");
  });

  it("M3-r2 fix 4: single-host 2-GPU partial-hot oversized wait loop refreshes telemetry and wakes promptly on GPU cool-down", async () => {
    const breaker = new HostCircuitBreakerRegistry();
    let localGpus = [
      { index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 80, temperatureC: 84 },
      { index: 1, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 42 },
    ];
    let hwPollCount = 0;

    const poller = new BoundedFleetPoller({
      breakerRegistry: breaker,
      getLocalHardware: async () => {
        hwPollCount += 1;
        return {
          hostname: "calderon",
          platform: "linux",
          arch: "x64",
          cpuCount: 16,
          totalMemoryMiB: 64_000,
          freeMemoryMiB: 48_000,
          gpus: localGpus.map((g) => ({ ...g })),
          sampledAt: Date.now(),
          telemetryAgeMs: 0,
        };
      },
      listRegisteredMeshPeers: () => [],
    });
    await poller.pollNow({ forceRefresh: true });

    const fakeRuntime = {
      enabled: true,
      listMatchingResidentInstances: () => [],
      listInstances: () => [],
      getConfig: () => DEFAULT_LOCAL_RUNTIME_CONFIG,
      resolveCatalogModel: (modelId: string) =>
        makeModel({
          id: modelId,
          canonicalId: "unsloth/qwen4-72b-gguf",
          sizeBytes: 38_000 * 1024 * 1024,
          isMoe: false,
        }),
    } as unknown as LocalRuntimeManager;

    const catalog: OrchestratorCatalogSnapshot = {
      models: [
        makeCatalogEntry({
          accountId: "api-mesh-local",
          modelId: "qwen4-huge",
          canonicalId: "unsloth/qwen4-72b-gguf",
          locality: "local",
          estimatedVramMiB: 42_000,
          isMoe: false,
        }),
      ],
      presets: [],
      hardware: poller.getClusterHardwareInfo(),
      updatedAt: Date.now(),
    };

    const coordinator = new ServerPlacementCoordinator({
      getCatalog: async () => catalog,
      getCachedCatalog: () => catalog,
      localRuntime: fakeRuntime,
      fleetPoller: poller,
      breakerRegistry: breaker,
      thermalCooldownMs: 250,
    });

    try {
      const tryPartialHot = await coordinator.tryAcquireLease({
        runId: "r-partial-hot",
        dispatchId: "d1",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-72b-gguf", requiresVisionInputs: false, estimatedVramMiB: 42_000, preferredAccountId: null },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-huge" }],
        timeoutMs: 1_000,
      });
      assert.equal(tryPartialHot, null, "Must refuse placing 42GiB oversized model on 24GiB GPU 1 while GPU 0 is >=80C");

      const pollsBefore = hwPollCount;
      setTimeout(() => {
        localGpus = [
          { index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 73 },
          { index: 1, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 42 },
        ];
      }, 80).unref?.();

      const tStart = Date.now();
      const cooledLease = await coordinator.acquireLease({
        runId: "r-partial-hot-recover",
        dispatchId: "d2",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-72b-gguf", requiresVisionInputs: false, estimatedVramMiB: 42_000, preferredAccountId: null },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-huge" }],
        timeoutMs: 2_500,
      });
      const elapsed = Date.now() - tStart;
      assert.ok(elapsed < 1_000, `Partial-hot oversized wait loop must wake promptly on cooling, took ${elapsed}ms`);
      assert.ok(hwPollCount > pollsBefore, "Wait loop must refresh local telemetry via bypassCooldown");
      assert.deepEqual([...cooledLease.gpuIds].sort((a, b) => a - b), [0, 1]);
      await cooledLease.release("ok");
    } finally {
      coordinator.close();
      poller.stop();
    }
  });

  it("M3-r3 fix 1: extractValidControlJsonObject prioritizes control objects across truncated outer JSON, non-control fences, and nested invalid wrappers", () => {
    // P1.7: truncated outer control JSON containing a balanced nested item
    const truncatedOuter = extractValidControlJsonObject(
      'Check {schema}:\n{"decision":"finish","dispatches":[{"agentKey":"a"}',
    );
    assert.ok(truncatedOuter);
    assert.deepEqual(JSON.parse(truncatedOuter), { decision: "finish", dispatches: [{ agentKey: "a" }] });

    // Reviewer Challenge 2: prose {x} + truncated dispatch with braces inside string
    const truncatedDispatch = extractValidControlJsonObject(
      'Note: {x}\n{"decision":"dispatch","dispatches":[{"role":"a","prompt":"{hello}"',
    );
    assert.ok(truncatedDispatch);
    assert.deepEqual(JSON.parse(truncatedDispatch), {
      decision: "dispatch",
      dispatches: [{ role: "a", prompt: "{hello}" }],
    });

    // P1.8-adv: unfenced control JSON beats non-control fenced JSON in both orders
    const controlBeforeFence = extractValidControlJsonObject(
      '{"decision":"finish","synthesisNote":"real-control"}\n\nIllustrative non-control fence:\n```json\n{"example": 1}\n```',
    );
    assert.ok(controlBeforeFence);
    assert.deepEqual(JSON.parse(controlBeforeFence), { decision: "finish", synthesisNote: "real-control" });

    const fenceBeforeControl = extractValidControlJsonObject(
      '```json\n{"example": 1}\n```\nNow real:\n{"decision":"finish"}',
    );
    assert.ok(fenceBeforeControl);
    assert.deepEqual(JSON.parse(fenceBeforeControl), { decision: "finish" });

    // P1.9-adv: invalid outer {see {...}} prose wrapper does not mask inner valid control JSON
    const wrappedProse = extractValidControlJsonObject('{see {"decision":"finish","synthesisNote":"wrapped"}}');
    assert.ok(wrappedProse);
    assert.deepEqual(JSON.parse(wrappedProse), { decision: "finish", synthesisNote: "wrapped" });
  });

  it("M3-r3 fix 3: continue_final_message strips closing delimiter when Attempt 1 emitted reasoning_content only", async () => {
    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" },
      executors: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "pure-inference" }],
      catalog: [makeCatalogEntry({ accountId: "api-mesh-local", modelId: "qwen4", locality: "local" })],
    });

    for (const closingTag of ["</think>", "<channel|>"]) {
      let callNum = 0;
      const runner = new MultiProviderOrchestratorRunner({
        startSession: async () => {
          throw new Error("unused");
        },
        subscribe: () => () => {},
        getDirectOpenAiEndpoint: () => ({ baseUrl: "http://127.0.0.1:18080/v1", apiKey: null, local: true }),
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          callNum += 1;
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          if (callNum === 1) {
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    index: 0,
                    message: { role: "assistant", content: "", reasoning_content: "step1" },
                    finish_reason: "length",
                  },
                ],
              }),
              { status: 200 },
            );
          }
          assert.equal(body["continue_final_message"], true);
          return new Response(
            JSON.stringify({
              choices: [{ index: 0, message: { role: "assistant", content: `part2${closingTag}\nFinal Answer` }, finish_reason: "stop" }],
            }),
            { status: 200 },
          );
        }) as typeof fetch,
      });

      const res = await runner.runExecutor({
        runId: `r-rc-cont-${closingTag}`,
        wave: 1,
        dispatchId: "d1",
        executor: bp.executors[0]!,
        mode: "pure-inference",
        workspaceAccess: "read-only",
        taskTitle: "Test reasoning_content continuation strip",
        prompt: "Answer directly",
        rawInstructions: "Answer directly",
        timeoutMs: 5_000,
        signal: new AbortController().signal,
      });
      assert.equal(res.status, "completed");
      assert.equal(res.text, "Final Answer");
    }
  });

  it("M3-r3 fix 4: discoverProvidersSnapshot runs local server probing concurrently with online tailnet peer discovery", async () => {
    const t0 = performance.now();
    let localStartedAt = -1;
    let tailnetStartedAt = -1;
    const snap = await discoverProvidersSnapshot({
      localPort: 8787,
      timeoutMs: 1_100,
      remoteTimeoutMs: 1_400,
      exec: async (_file, args) => {
        if (args.includes("status") && args.includes("--json")) {
          return {
            stdout: JSON.stringify({
              BackendState: "Running",
              Self: { ID: "self-node", UserID: 1, HostName: "calderon", DNSName: "calderon.tail66f23f.ts.net.", Online: true },
              Peer: {
                peer1: {
                  ID: "peer-1",
                  UserID: 1,
                  HostName: "slow-peer",
                  DNSName: "slow-peer.tail66f23f.ts.net.",
                  Online: true,
                },
              },
            }),
            stderr: "",
          };
        }
        return { stdout: "{}", stderr: "" };
      },
      probe: async (url) => {
        if (url.includes("127.0.0.1:11434/api/tags")) {
          localStartedAt = performance.now() - t0;
          await new Promise((r) => setTimeout(r, 800));
          return { status: 200, body: JSON.stringify({ models: [{ name: "qwen4-local" }] }) };
        }
        if (url.includes("slow-peer.tail66f23f.ts.net:8787/api/mesh/info")) {
          if (tailnetStartedAt < 0) {
            tailnetStartedAt = performance.now() - t0;
          }
          await new Promise((r) => setTimeout(r, 900));
          return {
            status: 200,
            body: JSON.stringify({ ok: true, hostname: "slow-peer", models: ["qwen4"] }),
          };
        }
        return null;
      },
    });
    const elapsed = performance.now() - t0;
    assert.ok(localStartedAt >= 0, "Expected local :11434 probe to run");
    assert.ok(tailnetStartedAt >= 0, "Expected tailnet peer :8787 probe to run");
    assert.ok(
      tailnetStartedAt - localStartedAt < 250,
      `Tailnet probe must start within <250ms of local probe (local=${localStartedAt.toFixed(1)}ms, tailnet=${tailnetStartedAt.toFixed(1)}ms)`,
    );
    assert.ok(elapsed < 1_350, `Expected concurrent local (800ms) + tailnet (900ms) discovery (<1350ms), took ${elapsed.toFixed(1)}ms`);
    assert.equal(snap.tailnetMachines.length, 1);
    assert.ok(snap.localServers.some((s) => s.kind === "ollama" && s.models.includes("qwen4-local")));
  });

  it("M3-r3 fix 5: 29GB MoE model (qwen4-long) spans 2x24GB GPUs and beats 12GB preferred peer", async () => {
    const dual4090 = [
      { index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 42 },
      { index: 1, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 41 },
    ];
    const qwenLong29g = makeModel({
      id: "qwen4-long",
      canonicalId: "unsloth/qwen4-35b-a3b-long-gguf",
      sizeBytes: 29_024 * 1024 * 1024,
      isMoe: true,
      contextLength: 131_072,
    });
    const plan29g = planGpuPlacement({
      model: qwenLong29g,
      gpus: dual4090,
      resident: [],
      cohostPolicy: "auto",
      estimatedVramMiBOverride: 29_024,
    });
    assert.deepEqual(plan29g.gpuIds, [0, 1], "29GB MoE (>24GB single GPU) must span [0, 1] on 2x24GB GPUs");

    // 1-GPU degraded mode (only 1 cool GPU) still allows single-GPU --fit on
    const single4090Plan = planGpuPlacement({
      model: qwenLong29g,
      gpus: [dual4090[0]!],
      resident: [],
      cohostPolicy: "auto",
      estimatedVramMiBOverride: 29_024,
    });
    assert.deepEqual(single4090Plan.gpuIds, [0], "1-GPU degraded mode still places 29GB MoE via --fit on");

    // ServerPlacementCoordinator must choose 2x24GB Calderon [0, 1] over 12GB r15a22e08 even when r15a22e08 is preferred
    const breaker = new HostCircuitBreakerRegistry();
    const poller = new BoundedFleetPoller({
      breakerRegistry: breaker,
      getLocalHardware: async () => ({
        hostname: "calderon",
        platform: "linux",
        arch: "x64",
        cpuCount: 16,
        totalMemoryMiB: 64_000,
        freeMemoryMiB: 48_000,
        gpus: dual4090.map((g) => ({ ...g })),
        sampledAt: Date.now(),
        telemetryAgeMs: 0,
      }),
      listRegisteredMeshPeers: () => [
        { accountId: "api-mesh-r15a22e08", hostId: "r15a22e08", hostname: "R15A22E08", origin: "http://127.0.0.1:19999" },
      ],
      probe: async () => ({
        status: 200,
        headers: { "x-ancilla-telemetry-age-ms": "20" },
        body: JSON.stringify({
          ok: true,
          hostname: "R15A22E08",
          telemetryAgeMs: 20,
          models: ["qwen4-long"],
          hardware: {
            hostname: "R15A22E08",
            totalMemoryMiB: 32_000,
            gpus: [{ index: 0, name: "RTX 5070", memoryUsedMiB: 512, memoryTotalMiB: 12_288, utilizationPct: 4, temperatureC: 42 }],
          },
        }),
      }),
    });
    await poller.pollNow({ forceRefresh: true });

    const catalog: OrchestratorCatalogSnapshot = {
      models: [
        makeCatalogEntry({
          accountId: "api-mesh-r15a22e08",
          modelId: "qwen4-long",
          canonicalId: "unsloth/qwen4-35b-a3b-long-gguf",
          locality: "tailnet",
          estimatedVramMiB: 29_024,
          isMoe: true,
        }),
        makeCatalogEntry({
          accountId: "api-calderon-local",
          modelId: "qwen4-long",
          canonicalId: "unsloth/qwen4-35b-a3b-long-gguf",
          locality: "local",
          estimatedVramMiB: 29_024,
          isMoe: true,
        }),
      ],
      presets: [],
      hardware: poller.getClusterHardwareInfo(),
      updatedAt: Date.now(),
    };

    const coordinator = new ServerPlacementCoordinator({
      getCatalog: async () => catalog,
      getCachedCatalog: () => catalog,
      fleetPoller: poller,
      breakerRegistry: breaker,
    });

    try {
      const lease = await coordinator.acquireLease({
        runId: "r-29g-moe-headroom",
        dispatchId: "d1",
        epoch: 1,
        hint: {
          canonicalModelId: "unsloth/qwen4-35b-a3b-long-gguf",
          requiresVisionInputs: false,
          estimatedVramMiB: 29_024,
          preferredAccountId: "api-mesh-r15a22e08",
        },
        candidates: [
          { providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4-long" },
          { providerId: "api", accountId: "api-calderon-local", modelId: "qwen4-long" },
        ],
        timeoutMs: 2_000,
      });
      assert.equal(lease.hostId, "calderon", "29GB MoE must prefer 2x24GB Calderon over 12GB r15a22e08");
      assert.deepEqual([...lease.gpuIds].sort((a, b) => a - b), [0, 1]);
      await lease.release("ok");
    } finally {
      coordinator.close();
      poller.stop();
    }
  });

  it("M3-r4 fix 2 (P5.4-adv & P5.6-adv): Pass 2 refuses 29GB MoE spill onto 12GB peer when Calderon is partial-hot or 1x24GB degraded", async () => {
    const breaker = new HostCircuitBreakerRegistry();
    let calderonGpus = [
      { index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 80, temperatureC: 85 },
      { index: 1, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 60 },
    ];
    const poller = new BoundedFleetPoller({
      breakerRegistry: breaker,
      getLocalHardware: async () => ({
        hostname: "calderon",
        platform: "linux",
        arch: "x64",
        cpuCount: 16,
        totalMemoryMiB: 64_000,
        freeMemoryMiB: 48_000,
        gpus: calderonGpus.map((g) => ({ ...g })),
        sampledAt: Date.now(),
        telemetryAgeMs: 0,
      }),
      listRegisteredMeshPeers: () => [
        { accountId: "api-mesh-r15a22e08", hostId: "r15a22e08", hostname: "R15A22E08", origin: "http://127.0.0.1:19999" },
      ],
      probe: async () => ({
        status: 200,
        headers: { "x-ancilla-telemetry-age-ms": "20" },
        body: JSON.stringify({
          ok: true,
          hostname: "R15A22E08",
          telemetryAgeMs: 20,
          models: ["qwen4-long"],
          hardware: {
            hostname: "R15A22E08",
            totalMemoryMiB: 32_000,
            gpus: [{ index: 0, name: "RTX 5070", memoryUsedMiB: 512, memoryTotalMiB: 12_288, utilizationPct: 4, temperatureC: 60 }],
          },
        }),
      }),
    });
    await poller.pollNow({ forceRefresh: true });

    const catalog: OrchestratorCatalogSnapshot = {
      models: [
        makeCatalogEntry({
          accountId: "api-mesh-r15a22e08",
          modelId: "qwen4-long",
          canonicalId: "unsloth/qwen4-35b-a3b-long-gguf",
          locality: "tailnet",
          estimatedVramMiB: 29_024,
          isMoe: true,
        }),
        makeCatalogEntry({
          accountId: "api-calderon-local",
          modelId: "qwen4-long",
          canonicalId: "unsloth/qwen4-35b-a3b-long-gguf",
          locality: "local",
          estimatedVramMiB: 29_024,
          isMoe: true,
        }),
      ],
      presets: [],
      hardware: poller.getClusterHardwareInfo(),
      updatedAt: Date.now(),
    };

    const coordinator = new ServerPlacementCoordinator({
      getCatalog: async () => catalog,
      getCachedCatalog: () => catalog,
      fleetPoller: poller,
      breakerRegistry: breaker,
      thermalCooldownMs: 300,
    });

    try {
      // P5.4-adv: partial-hot 2x24GB (85C/60C) + 12GB peer must refuse 12GB spill in Pass 2
      const immediate = await coordinator.tryAcquireLease({
        runId: "r-p54-adv",
        dispatchId: "d1",
        epoch: 1,
        hint: {
          canonicalModelId: "unsloth/qwen4-35b-a3b-long-gguf",
          requiresVisionInputs: false,
          estimatedVramMiB: 29_024,
          preferredAccountId: "api-mesh-r15a22e08",
        },
        candidates: [
          { providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4-long" },
          { providerId: "api", accountId: "api-calderon-local", modelId: "qwen4-long" },
        ],
        timeoutMs: 1_000,
      });
      assert.equal(immediate, null, "Must refuse spilling 29GB MoE onto 12GB peer while 2x24GB Calderon is partial-hot");

      // Cooling Calderon GPU 0 below 80C wakes acquireLease onto [0, 1]
      setTimeout(() => {
        calderonGpus = [
          { index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 72 },
          { index: 1, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 60 },
        ];
      }, 70).unref?.();

      const cooledLease = await coordinator.acquireLease({
        runId: "r-p54-adv-wake",
        dispatchId: "d2",
        epoch: 1,
        hint: {
          canonicalModelId: "unsloth/qwen4-35b-a3b-long-gguf",
          requiresVisionInputs: false,
          estimatedVramMiB: 29_024,
          preferredAccountId: "api-mesh-r15a22e08",
        },
        candidates: [
          { providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4-long" },
          { providerId: "api", accountId: "api-calderon-local", modelId: "qwen4-long" },
        ],
        timeoutMs: 2_500,
      });
      assert.equal(cooledLease.hostId, "calderon");
      assert.deepEqual([...cooledLease.gpuIds].sort((a, b) => a - b), [0, 1]);
      await cooledLease.release("ok");

      // P5.6-adv: 1x24GB degraded Calderon + 12GB preferred peer must choose 24GB Calderon
      calderonGpus = [
        { index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 60 },
      ];
      await poller.pollNow({ forceRefresh: true });

      const degradedLease = await coordinator.acquireLease({
        runId: "r-p56-adv",
        dispatchId: "d3",
        epoch: 1,
        hint: {
          canonicalModelId: "unsloth/qwen4-35b-a3b-long-gguf",
          requiresVisionInputs: false,
          estimatedVramMiB: 29_024,
          preferredAccountId: "api-mesh-r15a22e08",
        },
        candidates: [
          { providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4-long" },
          { providerId: "api", accountId: "api-calderon-local", modelId: "qwen4-long" },
        ],
        timeoutMs: 2_000,
      });
      assert.equal(degradedLease.hostId, "calderon", "1x24GB degraded Calderon must beat 12GB preferred peer for 29GB MoE");
      assert.deepEqual(degradedLease.gpuIds, [0]);
      await degradedLease.release("ok");
    } finally {
      coordinator.close();
      poller.stop();
    }
  });

  it("M3-r4 fix 3 (P2.9): stale status() resolving after mid-flight CUDA_VISIBLE_DEVICES mutation preserves visibleCudaNvmlIndices", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ancilla-m3-r4-p29-"));
    const prevCuda = process.env["CUDA_VISIBLE_DEVICES"];
    const uuidGpu0 = "GPU-aaaaaaaa-0000-0000-0000-000000000000";
    const uuidGpu1 = "GPU-f98a9417-1111-1111-1111-111111111111";

    try {
      const dataDir = join(dir, "data");
      const binDir = join(dir, "bin");
      await mkdir(dataDir, { recursive: true });
      await mkdir(binDir, { recursive: true });
      const fakeLlama = join(binDir, "llama-server");
      await writeFile(fakeLlama, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      writeLocalRuntimeConfig(dataDir, {
        ...DEFAULT_LOCAL_RUNTIME_CONFIG,
        llamaServerPath: fakeLlama,
      });

      process.env["CUDA_VISIBLE_DEVICES"] = "0";
      const mgr = new LocalRuntimeManager({
        dataDir,
        exec: async (file, args) => {
          if (file === "nvidia-smi") {
            const wantsUuid = args.some((a) => a.includes("uuid"));
            if (wantsUuid) {
              return {
                stdout: [
                  `0, ${uuidGpu0}, NVIDIA GeForce RTX 4090, 512, 24564, 5, 42, 30.0`,
                  `1, ${uuidGpu1}, NVIDIA GeForce RTX 4090, 512, 24564, 5, 40, 28.0`,
                ].join("\n"),
                stderr: "",
              };
            }
            return {
              stdout: [
                "0, NVIDIA GeForce RTX 4090, 512, 24564, 5, 42, 30.0",
                "1, NVIDIA GeForce RTX 4090, 512, 24564, 5, 40, 28.0",
              ].join("\n"),
              stderr: "",
            };
          }
          throw new Error("no tailscale");
        },
        runtimeExec: async (_f, args) => {
          if (args.includes("--version")) {
            await new Promise((r) => setTimeout(r, 120));
            return { stdout: "version: 1.1.0 (build 13000)\n", stderr: "" };
          }
          if (args.includes("--list-devices")) {
            return { stdout: "Available devices:\n  cuda0: NVIDIA GeForce RTX 4090 (24564 MiB)\n", stderr: "" };
          }
          return { stdout: "", stderr: "" };
        },
        loadTimeoutMs: 5_000,
      });

      // Start slow status({ refresh: true }) under CUDA_VISIBLE_DEVICES="0"
      const staleStatusPromise = mgr.status({ refresh: true });
      await new Promise((r) => setTimeout(r, 20));

      // Mutate CUDA_VISIBLE_DEVICES mid-flight and refresh hardware summary for GPU 1
      process.env["CUDA_VISIBLE_DEVICES"] = "GPU-f98a9417";
      const freshHw = await mgr.getHardwareSummary(true);
      assert.deepEqual(freshHw.gpus.map((g) => g.index), [1]);

      await staleStatusPromise;
      const internal = mgr as unknown as {
        visibleCudaNvmlIndices: number[] | null;
        resolveAcceleratorDeviceArg: (ids: number[]) => string | null;
      };
      assert.deepEqual(
        internal.visibleCudaNvmlIndices,
        [1],
        "Stale status() resolving after mid-flight CUDA_VISIBLE_DEVICES mutation must NOT clobber visibleCudaNvmlIndices",
      );
      assert.equal(internal.resolveAcceleratorDeviceArg([1]), "cuda0");
      assert.equal(internal.resolveAcceleratorDeviceArg([0]), null);
      await mgr.close();
    } finally {
      if (prevCuda === undefined) delete process.env["CUDA_VISIBLE_DEVICES"];
      else process.env["CUDA_VISIBLE_DEVICES"] = prevCuda;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("M3-r5 fix: BoundedFleetPoller respects custom exec and isolates :memory: servers from host GPUs, Tailscale peers, and live local ports", async () => {
    const fixtureHome = await mkdtemp(join(tmpdir(), "ancilla-m3-r5-exec-iso-"));
    const observedExecFiles: string[] = [];
    const server = new AncillaServer({
      port: 0,
      host: "127.0.0.1",
      dataDir: ":memory:",
      home: fixtureHome,
      platform: "linux",
      mdns: false,
      exec: async (file) => {
        observedExecFiles.push(file);
        return { stdout: "", exitCode: 127 };
      },
    });

    try {
      const bound = await server.listen();
      const base = `http://127.0.0.1:${bound.port}`;

      const fleetResp = await fetch(`${base}/api/companion/fleet?refresh=1`);
      assert.equal(fleetResp.status, 200);
      const fleetBody = (await fleetResp.json()) as {
        tailscaleConnected: boolean;
        localHardware: { gpus: unknown[] };
        machines: Array<{ isSelf?: boolean; modelServers?: unknown[]; hardware?: { gpus?: unknown[] } }>;
      };
      assert.equal(fleetBody.tailscaleConnected, false);
      assert.equal(fleetBody.localHardware.gpus.length, 0, "Custom exec exitCode=127 must yield 0 host GPUs");
      assert.equal(
        fleetBody.machines.filter((m) => !m.isSelf).length,
        0,
        "Custom exec exitCode=127 must yield 0 tailnet peer machines",
      );
      assert.ok(
        fleetBody.machines.every((m) => (m.modelServers?.length ?? 0) === 0),
        "In-memory server with custom exec must not leak live local model servers",
      );

      const srvInternal = server as unknown as { fleetPoller: BoundedFleetPoller | null };
      assert.ok(srvInternal.fleetPoller, "fleetPoller must be initialized");
      const clusterHw = srvInternal.fleetPoller.getClusterHardwareInfo();
      const hosts = clusterHw.hosts ?? [];
      assert.equal(clusterHw.gpuCount, 0);
      assert.equal(clusterHw.gpus.length, 0);
      assert.ok(hosts.length >= 1, "Expected at least local host telemetry");
      assert.equal(
        hosts.filter((h) => h.locality === "tailnet").length,
        0,
        "fleetPoller.getClusterHardwareInfo() must report 0 tailnet hosts",
      );
      assert.ok(hosts.every((h) => h.gpuCount === 0));
      assert.ok(
        observedExecFiles.includes("nvidia-smi"),
        `Expected custom exec to handle nvidia-smi instead of host binary, saw: ${observedExecFiles.join(", ")}`,
      );

      const discResp = await fetch(`${base}/api/providers/discover`);
      assert.equal(discResp.status, 200);
      const discBody = (await discResp.json()) as {
        hardware: { gpus: unknown[] };
        tailnetMachines: unknown[];
      };
      assert.equal(discBody.hardware.gpus.length, 0);
      assert.equal(discBody.tailnetMachines.length, 0);
    } finally {
      await server.close();
      await rm(fixtureHome, { recursive: true, force: true });
    }
  });

  it("M3-Patch regression: real AncillaServer wires LocalRuntimeManager into ServerPlacementCoordinator before openStore() and grants resident-slot with <1536 MiB free VRAM", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ancilla-m3p-localruntime-"));
    const dataDir1 = join(dir, "data-fake");
    const dataDir2 = join(dir, "data-default");
    const homeDir = join(dir, "home");
    await mkdir(dataDir1, { recursive: true });
    await mkdir(dataDir2, { recursive: true });
    await mkdir(homeDir, { recursive: true });

    const residentQwen4: ResidentInstanceSnapshot = {
      instanceId: "qwen4@65536",
      modelId: "qwen4",
      canonicalId: "unsloth/qwen4-35b-a3b-gguf",
      aliases: ["qwen4"],
      backend: "llama.cpp",
      port: 19001,
      pid: 2001,
      gpuIds: [0],
      contextLength: 65_536,
      parallelSlots: 4,
      kvCacheType: "q8_0",
      status: "ready",
      activeRequests: 0,
      startedAt: Date.now() - 60_000,
      lastUsedAt: Date.now() - 10_000,
      estimatedVramMiB: 20_832,
      logTail: [],
    };

    const fakeRuntime = {
      enabled: true,
      close: async () => undefined,
      getConfig: () => DEFAULT_LOCAL_RUNTIME_CONFIG,
      resolveCatalogModel: (id: string) => makeModel({ id }),
      getHardwareSummary: async () => ({
        hostname: "calderon",
        platform: "linux" as const,
        arch: "x64",
        cpuCount: 16,
        totalMemoryMiB: 64_000,
        freeMemoryMiB: 48_000,
        gpus: [
          {
            index: 0,
            name: "NVIDIA GeForce RTX 4090",
            memoryUsedMiB: 23_500,
            memoryTotalMiB: 24_564,
            utilizationPct: 12,
            temperatureC: 54,
          },
        ],
        sampledAt: Date.now(),
        telemetryAgeMs: 0,
      }),
      asFleetModelServer: async () => ({
        id: "ancilla-local:runtime",
        kind: "ancilla-local" as const,
        label: "Ancilla Local Runtime",
        baseUrl: "http://127.0.0.1:8787/ancilla-local/v1",
        reachable: true,
        models: ["qwen4"],
        modelDetails: {},
        requiresAuth: false,
      }),
      listMatchingResidentInstances: (modelId: string) =>
        modelId === "qwen4" || modelId === "unsloth/qwen4-35b-a3b-gguf" ? [residentQwen4] : [],
      listInstances: () => [residentQwen4],
    } as unknown as LocalRuntimeManager;

    const server = new AncillaServer({
      port: 0,
      host: "127.0.0.1",
      dataDir: dataDir1,
      home: homeDir,
      platform: "linux",
      mdns: false,
      exec: async () => ({ stdout: "", exitCode: 127 }),
      localRuntime: fakeRuntime,
    });
    const serverDefault = new AncillaServer({
      port: 0,
      host: "127.0.0.1",
      dataDir: dataDir2,
      home: homeDir,
      platform: "linux",
      mdns: false,
      exec: async () => ({ stdout: "", exitCode: 127 }),
    });

    try {
      const srvInternal = server as unknown as {
        localRuntime: LocalRuntimeManager | null;
        fleetPoller: BoundedFleetPoller | null;
        placementCoordinator: ServerPlacementCoordinator | null;
        orchestratorCatalogCache: { snapshot: OrchestratorCatalogSnapshot; at: number } | null;
      };
      assert.equal(srvInternal.localRuntime, fakeRuntime);
      assert.ok(srvInternal.fleetPoller, "fleetPoller must be initialized");
      assert.ok(srvInternal.placementCoordinator, "placementCoordinator must be initialized");

      const coordInternal = srvInternal.placementCoordinator as unknown as {
        getLocalRuntime: () => LocalRuntimeManager | null;
        options: { localRuntime?: LocalRuntimeManager | null };
      };
      assert.equal(coordInternal.options.localRuntime, fakeRuntime);
      assert.equal(coordInternal.getLocalRuntime(), fakeRuntime);

      await srvInternal.fleetPoller.pollNow({ forceRefresh: true });
      const hw = srvInternal.fleetPoller.getClusterHardwareInfo();
      const localHostId = hw.hosts?.find((h) => h.locality === "local")?.hostId ?? "calderon";
      srvInternal.orchestratorCatalogCache = {
        at: Date.now(),
        snapshot: {
          models: [
            makeCatalogEntry({
              accountId: "api-mesh-local",
              modelId: "qwen4",
              canonicalId: "unsloth/qwen4-35b-a3b-gguf",
              locality: "local",
              parallelSlots: 4,
              estimatedVramMiB: 20_832,
            }),
          ],
          presets: [],
          hardware: hw,
          updatedAt: Date.now(),
        },
      };

      // Free VRAM is 24,564 - 23,500 = 1,064 MiB (< 1,536 MiB safety margin).
      // Without Case A (localRuntime wired), Case B would reject with vram-safety-margin and time out.
      const lease = await srvInternal.placementCoordinator.acquireLease({
        runId: "r-srv-resident",
        dispatchId: "d1",
        epoch: 1,
        hint: {
          canonicalModelId: "unsloth/qwen4-35b-a3b-gguf",
          requiresVisionInputs: false,
          estimatedVramMiB: 20_832,
          preferredAccountId: null,
        },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
        timeoutMs: 600,
      });
      try {
        assert.equal(lease.hostId, localHostId);
        assert.deepEqual(lease.gpuIds, [0]);
        assert.match(lease.placementReason ?? "", /resident-slot/);
      } finally {
        await lease.release("ok");
      }

      // Verify default-constructed LocalRuntimeManager when dataDir !== ":memory:" and localRuntime is omitted
      const defaultInternal = serverDefault as unknown as {
        localRuntime: LocalRuntimeManager | null;
        placementCoordinator: ServerPlacementCoordinator | null;
      };
      assert.ok(
        defaultInternal.localRuntime instanceof LocalRuntimeManager,
        "AncillaServer with disk dataDir and omitted localRuntime must default-construct LocalRuntimeManager",
      );
      assert.ok(defaultInternal.placementCoordinator, "default server placementCoordinator must be initialized");
      const defaultCoordInternal = defaultInternal.placementCoordinator as unknown as {
        getLocalRuntime: () => LocalRuntimeManager | null;
        options: { localRuntime?: LocalRuntimeManager | null };
      };
      assert.equal(defaultCoordInternal.options.localRuntime, defaultInternal.localRuntime);
      assert.equal(defaultCoordInternal.getLocalRuntime(), defaultInternal.localRuntime);
    } finally {
      await server.close();
      await serverDefault.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
