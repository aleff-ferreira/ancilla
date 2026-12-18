import assert from "node:assert/strict";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  SessionManager,
  inferAgentCapabilityProfile,
  makeModelRefKey,
  type ExecFn,
  type OrchestratorCatalogEntry,
  type OrchestratorCatalogSnapshot,
  type OrchestratorHardwareHost,
  type PlacementCoordinator,
  type PlacementLeaseGrant,
  type PlacementLeaseOutcome,
  type PlacementLeaseRequest,
  type WorkerTask,
} from "@ancilla/daemon";
import {
  discoverLocalModelServers,
  probeRegisteredMeshPeer,
  type FleetExecFn,
  type FleetHttpProbeFn,
  type FleetModelServer,
  type MeshResidentInstance,
} from "../src/companion/fleet.js";
import { BoundedFleetPoller, HostCircuitBreakerRegistry } from "../src/companion/fleetPoller.js";
import { buildMeshInfo, buildMeshModelCatalog, handleMeshRequest, MeshCache, TailscaleIdentityVerifier } from "../src/companion/mesh.js";
import { handleCompanion, sanitizeLocalRuntimeStatusForDevice, type CompanionRouteHost } from "../src/companion/routes.js";
import { buildOrchestratorCatalog } from "../src/orchestrator/catalog.js";
import { ServerPlacementCoordinator } from "../src/orchestrator/placement.js";
import { MultiProviderOrchestratorRunner } from "../src/orchestrator/runner.js";
import { ApiAgentHost } from "../src/providers/apiAgentHost.js";
import { MuseSessionModelClient } from "../src/research/sessionModelClient.js";
import { MuseSessionWorkerRunner } from "../src/research/sessionWorkerRunner.js";
import { discoveredModelToFleetDetails, type DiscoveredLocalModel } from "../src/runtime/catalog.js";
import { LocalRuntimeManager } from "../src/runtime/manager.js";
import { AncillaServer } from "../src/server.js";

function makeExec(): FleetExecFn {
  return async (file) => {
    if (file.includes("nvidia-smi")) {
      return { stdout: "0, NVIDIA GeForce RTX 4090, 12000, 24564, 12, 52, 40\n", stderr: "" };
    }
    if (file.includes("tailscale")) {
      return {
        stdout: JSON.stringify({
          BackendState: "Running",
          Self: {
            ID: "self-1",
            UserID: 1001,
            HostName: "ws",
            DNSName: "ws.tail1.ts.net.",
            TailscaleIPs: ["100.64.0.10"],
            OS: "linux",
            Online: true,
          },
          User: {
            "1001": { LoginName: "user@example.com", DisplayName: "User" },
          },
          Peer: {
            "peer-1": {
              ID: "peer-1",
              UserID: 1001,
              HostName: "gpu-peer",
              DNSName: "gpu-peer.tail1.ts.net.",
              TailscaleIPs: ["100.64.0.22"],
              OS: "linux",
              Online: true,
            },
          },
        }),
        stderr: "",
      };
    }
    throw new Error(`Unexpected exec: ${file}`);
  };
}

function makeCatalogEntry(params: {
  accountId: string | null;
  locality: "local" | "tailnet" | "cloud";
  modelId: string;
  canonicalId?: string | null;
  estimatedVramMiB?: number;
  contextWindowTokens?: number;
  parallelSlots?: number;
  residentGpus?: number[];
  residentState?: "ready" | "starting" | "stopping" | null;
  effectiveContextLength?: number | null;
}): OrchestratorCatalogEntry {
  const profile = inferAgentCapabilityProfile({
    providerId: "api",
    modelId: params.modelId,
    canonicalId: params.canonicalId ?? params.modelId,
    displayLabel: params.modelId,
    contextLimit: params.contextWindowTokens ?? 32_768,
    estimatedVramMiB: params.estimatedVramMiB ?? 16_000,
    residentGpus: params.residentGpus ?? [],
    parallelSlots: params.parallelSlots ?? 2,
    locality: params.locality,
  });
  profile.residentState = params.residentState ?? null;
  profile.effectiveContextLength = params.effectiveContextLength ?? null;
  return {
    refKey: makeModelRefKey("api", params.accountId, params.modelId),
    providerId: "api",
    providerDisplayName: "Direct HTTP / Local",
    accountId: params.accountId,
    accountLabel: params.accountId ?? "api",
    modelId: params.modelId,
    canonicalId: params.canonicalId ?? params.modelId,
    displayLabel: params.modelId,
    description: null,
    locality: params.locality,
    available: true,
    unavailableReason: null,
    isCanonicalDuplicate: false,
    aliasFor: null,
    profile,
  };
}

describe("M2 Fleet Residency, Case-B Placement, Tailnet Trust, Research & Companion", () => {
  it("strictly filters Unsloth :8888 loaded models and prefers whichever local backend holds the model warm", async () => {
    const probe: FleetHttpProbeFn = async (url) => {
      if (url === "http://127.0.0.1:8888/v1/models") {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            data: [
              { id: "cold-downloaded-model", object: "model" },
              { id: "warm-unsloth-model", object: "model", loaded: true },
              { id: "explicit-unloaded", object: "model", loaded: false },
            ],
          }),
        };
      }
      if (url === "http://127.0.0.1:8888/api/health") {
        return { status: 200, headers: {}, body: JSON.stringify({ ok: true, service: "unsloth-studio" }) };
      }
      if (url === "http://127.0.0.1:8888/health") {
        return { status: 200, headers: {}, body: JSON.stringify({ active_model: "health-active-model" }) };
      }
      return null;
    };

    const coldLocalServer: FleetModelServer = {
      id: "ancilla-local:main",
      kind: "ancilla-local",
      label: "Ancilla Local Runtime",
      baseUrl: "http://127.0.0.1:8787/api/mesh/v1",
      reachable: true,
      models: ["warm-unsloth-model", "cold-downloaded-model"],
      modelDetails: {
        "warm-unsloth-model": { ready: false, loadable: true, onDemand: true },
        "cold-downloaded-model": { ready: false, loadable: true, onDemand: true },
      },
    };

    const servers = await discoverLocalModelServers({
      probe,
      timeoutMs: 800,
      localRuntimeServer: coldLocalServer,
    });
    const unsloth = servers.find((s) => s.kind === "unsloth");
    assert.ok(unsloth, "Unsloth server discovered");
    assert.deepEqual(
      unsloth.residentModelIds?.sort(),
      ["health-active-model", "warm-unsloth-model"].sort(),
      "Only explicitly loaded/active models are marked resident, never all downloaded models",
    );
    assert.equal(unsloth.modelDetails?.["cold-downloaded-model"]?.resident, false);
    assert.equal(unsloth.modelDetails?.["warm-unsloth-model"]?.resident, true);

    const catalog = buildMeshModelCatalog(servers);
    assert.equal(
      catalog.routesByModel.get("warm-unsloth-model")?.backendKind,
      "unsloth",
      "buildMeshModelCatalog prefers warm Unsloth :8888 over cold ancilla-local",
    );
    assert.equal(
      catalog.routesByModel.get("cold-downloaded-model")?.backendKind,
      "ancilla-local",
      "buildMeshModelCatalog still prefers ancilla-local when neither backend holds the model warm",
    );
  });

  it("emits residentInstances/queueDepth in MeshInfoSnapshot, parses in probeRegisteredMeshPeer, and invalidates/notifies in BoundedFleetPoller", async () => {
    const mockLocalRuntime = {
      enabled: true,
      asFleetModelServer: async (): Promise<FleetModelServer> => ({
        id: "ancilla-local:main",
        kind: "ancilla-local",
        label: "Ancilla Local",
        baseUrl: "http://127.0.0.1:8787/api/mesh/v1",
        reachable: true,
        models: ["qwen4-uncensored"],
        modelDetails: {
          "qwen4-uncensored": { ready: true, resident: true, loadable: true, onDemand: true, parallelSlots: 2 },
        },
      }),
      listInstances: () => [
        {
          instanceId: "inst-1",
          modelId: "qwen4-uncensored",
          canonicalId: "qwen4-uncensored:q4_k_m",
          aliases: ["qwen4"],
          backend: "llama.cpp" as const,
          port: 19001,
          gpuIds: [0],
          contextLength: 16_384,
          requestedContextLength: 32_768,
          effectiveContextLength: 16_384,
          fitAdjusted: true,
          parallelSlots: 2,
          estimatedVramMiB: 18_500,
          status: "ready" as const,
          startedAt: Date.now() - 5_000,
          lastUsedAt: Date.now(),
          activeRequests: 1,
          logTail: [],
        },
      ],
      status: async () => ({
        enabled: true,
        hfCacheDir: "/tmp/hf",
        hardware: { hostname: "ws", platform: "linux", arch: "x64", cpuCount: 8, totalMemoryMiB: 65536, freeMemoryMiB: 32768, gpus: [] },
        llamaBinary: { available: true, path: "/usr/bin/llama-server", version: "b5000", source: "system" as const },
        pythonRuntime: { available: false, path: null, version: null, source: "none" as const },
        config: {} as never,
        models: [],
        instances: mockLocalRuntime.listInstances(),
        queueDepth: 2,
        updatedAt: Date.now(),
      }),
    } as unknown as LocalRuntimeManager;

    const { info } = await buildMeshInfo({
      version: "0.50.1",
      localPort: 8787,
      localRuntime: mockLocalRuntime,
      exec: makeExec(),
      probe: async () => null,
    });
    assert.equal(info.queueDepth, 2);
    assert.equal(info.residentInstances?.length, 1);
    assert.equal(info.residentInstances?.[0]?.modelId, "qwen4-uncensored");
    assert.equal(info.residentInstances?.[0]?.effectiveContextLength, 16_384);

    let peerWarm = true;
    const peerProbe: FleetHttpProbeFn = async (url) => {
      if (url.includes("/api/mesh/info")) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            ok: true,
            version: "0.50.1",
            hostname: "gpu-peer",
            hardware: {
              hostname: "gpu-peer",
              platform: "linux",
              arch: "x64",
              cpuCount: 16,
              totalMemoryMiB: 128000,
              freeMemoryMiB: 64000,
              gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 20000, memoryTotalMiB: 24564, utilizationPct: 5, temperatureC: 48 }],
            },
            models: ["qwen4-uncensored"],
            residentInstances: peerWarm
              ? [
                  {
                    modelId: "qwen4-uncensored",
                    canonicalId: "qwen4-uncensored:q4_k_m",
                    gpuIds: [0],
                    requestedContextLength: 32_768,
                    effectiveContextLength: 16_384,
                    parallelSlots: 2,
                    estimatedVramMiB: 19_000,
                    activeRequests: 0,
                    status: "ready",
                    backend: "ancilla-local",
                  },
                ]
              : [],
            queueDepth: peerWarm ? 1 : 0,
            backends: [],
            updatedAt: Date.now(),
          }),
        };
      }
      return null;
    };

    const parsedPeer = await probeRegisteredMeshPeer("https://gpu-peer.tail1.ts.net", peerProbe, 1000);
    assert.equal(parsedPeer.reachable, true);
    assert.equal(parsedPeer.residentInstances?.length, 1);
    assert.equal(parsedPeer.queueDepth, 1);

    let residencyChanges = 0;
    const poller = new BoundedFleetPoller({
      breakerRegistry: new HostCircuitBreakerRegistry(),
      probe: peerProbe,
      getLocalHardware: async () => ({
        hostname: "ws",
        platform: "linux",
        arch: "x64",
        cpuCount: 8,
        totalMemoryMiB: 65536,
        freeMemoryMiB: 32768,
        gpus: [],
      }),
      listRegisteredMeshPeers: () => [
        { accountId: "api-mesh-gpu-peer", hostId: "gpu-peer", hostname: "gpu-peer", origin: "https://gpu-peer.tail1.ts.net" },
      ],
      onPeerResidencyChange: () => {
        residencyChanges += 1;
      },
    });
    await poller.pollNow({ forceRefresh: true });
    assert.equal(residencyChanges, 1);
    peerWarm = false;
    await poller.pollNow({ forceRefresh: true });
    assert.equal(residencyChanges, 2);
    poller.invalidatePeer("gpu-peer");
    assert.equal(poller.getLatestSnapshot()?.peerHosts[0]?.residentInstances, undefined);
  });

  it("keeps cold-on-disk loadable models available: true in catalog and enriches tailnet residency", async () => {
    const coldLocal: DiscoveredLocalModel = {
      id: "qwen4-uncensored",
      displayName: "Qwen4 Uncensored",
      canonicalId: "qwen4-uncensored:q4_k_m",
      aliasFor: "qwen4-uncensored:q4_k_m",
      backend: "llama.cpp",
      modelPath: "/var/models/qwen4.gguf",
      sourceDir: "/var/models",
      sizeBytes: 12 * 1024 * 1024 * 1024,
      contextLength: 32_768,
      supportsTools: true,
      isConversational: true,
      supportedReasoningEfforts: ["none", "low"],
      defaultReasoningEffort: "low",
      modelFamily: "qwen",
      hasVision: false,
      hasMtp: false,
      isMoe: false,
      description: "Qwen4 Uncensored",
      loadSettings: { contextLength: 32_768, parallelSlots: 2 },
    };
    const coldDetails = discoveredModelToFleetDetails(coldLocal, { ready: false });
    assert.equal(coldDetails.ready, false);
    const warmDetails = discoveredModelToFleetDetails(coldLocal, { ready: true });
    assert.equal(warmDetails.ready, true);

    const catalog = await buildOrchestratorCatalog({
      listProviders: async () => ({
        providers: [
          {
            id: "api",
            displayName: "Local & Mesh",
            accounts: [
              { id: "api-mesh-local", name: "Local Mesh", providerId: "api", apiKind: "openai", apiBaseUrl: "http://127.0.0.1:8787/api/mesh/v1" },
              { id: "api-mesh-peer", name: "Peer Mesh", providerId: "api", apiKind: "openai", apiBaseUrl: "https://peer.tail1.ts.net/api/mesh/v1" },
            ],
          },
        ],
      }),
      resolveModelsForScope: async (_prov, acctId) => {
        if (acctId === "api-mesh-local") {
          return {
            models: {
              models: [
                { modelId: "qwen4-uncensored", ...coldDetails, loadable: true, onDemand: true },
                { modelId: "non-loadable-media", ready: false },
              ],
            },
          };
        }
        return {
          models: {
            models: [{ modelId: "qwen4-uncensored", ready: true, loadable: true, onDemand: true }],
          },
        };
      },
      getClusterHardware: async () => ({
        gpuCount: 1,
        totalGpuVramMiB: 24_564,
        gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 20_000, memoryTotalMiB: 24_564, temperatureC: 50 }],
        hosts: [
          {
            hostId: "local",
            hostname: "local",
            accountId: "api-mesh-local",
            locality: "local",
            gpuCount: 1,
            totalGpuVramMiB: 24_564,
            gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 1000, memoryTotalMiB: 24_564, temperatureC: 45 }],
            residentInstances: [],
          },
          {
            hostId: "peer",
            hostname: "peer",
            accountId: "api-mesh-peer",
            locality: "tailnet",
            gpuCount: 1,
            totalGpuVramMiB: 24_564,
            gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 20_000, memoryTotalMiB: 24_564, temperatureC: 52 }],
            residentInstances: [
              {
                modelId: "qwen4-uncensored",
                canonicalId: "qwen4-uncensored:q4_k_m",
                gpuIds: [0],
                requestedContextLength: 32_768,
                effectiveContextLength: 16_384,
                parallelSlots: 2,
                estimatedVramMiB: 18_500,
                activeRequests: 0,
                status: "ready",
                backend: "ancilla-local",
              },
            ],
          },
        ],
      }),
    });

    const localQwen = catalog.models.find((m) => m.accountId === "api-mesh-local" && m.modelId === "qwen4-uncensored");
    const nonLoadable = catalog.models.find((m) => m.accountId === "api-mesh-local" && m.modelId === "non-loadable-media");
    const peerQwen = catalog.models.find((m) => m.accountId === "api-mesh-peer" && m.modelId === "qwen4-uncensored");

    assert.equal(localQwen?.available, true, "Cold-on-disk loadable local model remains available: true");
    assert.equal(nonLoadable?.available, false, "Non-loadable ready:false model stays unavailable");
    assert.deepEqual(peerQwen?.profile.residentGpus, [0]);
    assert.equal(peerQwen?.profile.residentState, "ready");
    assert.equal(peerQwen?.profile.effectiveContextLength, 16_384);
    assert.equal(peerQwen?.profile.idleEvictableVramMiB, 18_500);
  });

  it("Case B placement handles warm peer reuse, --fit on tolerance, remote idle eviction, and busy failover", async () => {
    const breakerRegistry = new HostCircuitBreakerRegistry();
    const invalidatedPeers: string[] = [];

    let peerGpuUsed = 23_000; // Only 1564 MiB raw free (< VRAM_SAFETY_MARGIN_MIB)
    let peerInstances: MeshResidentInstance[] = [
      {
        modelId: "qwen4-uncensored",
        canonicalId: "qwen4-uncensored",
        gpuIds: [0],
        requestedContextLength: 32_768,
        effectiveContextLength: 16_384, // --fit on shrunk context
        parallelSlots: 2,
        estimatedVramMiB: 20_000,
        activeRequests: 0,
        status: "ready",
        backend: "ancilla-local",
      },
    ];

    const peerEntry = makeCatalogEntry({
      accountId: "api-mesh-peer1",
      locality: "tailnet",
      modelId: "qwen4-uncensored",
      estimatedVramMiB: 20_000,
      contextWindowTokens: 32_768,
      parallelSlots: 2,
    });
    const otherPeerModelEntry = makeCatalogEntry({
      accountId: "api-mesh-peer1",
      locality: "tailnet",
      modelId: "coder-14b",
      estimatedVramMiB: 16_000,
      contextWindowTokens: 32_768,
      parallelSlots: 2,
    });
    const peer2ModelEntry = makeCatalogEntry({
      accountId: "api-mesh-peer2",
      locality: "tailnet",
      modelId: "coder-14b",
      estimatedVramMiB: 16_000,
      contextWindowTokens: 32_768,
      parallelSlots: 2,
    });

    const catalog: OrchestratorCatalogSnapshot = {
      models: [peerEntry, otherPeerModelEntry, peer2ModelEntry],
      presets: [],
      hardware: { gpuCount: 0, totalGpuVramMiB: 0, gpus: [], hosts: [] },
      updatedAt: Date.now(),
    };

    const fakePoller = {
      getLatestSnapshot: () => ({ sampledAt: Date.now(), localHost: null as never, peerHosts: [], fleetSnapshot: null }),
      getClusterHardwareInfo: () => ({
        gpuCount: 0,
        totalGpuVramMiB: 0,
        gpus: [],
        hosts: [
          {
            hostId: "peer1",
            hostname: "peer1",
            accountId: "api-mesh-peer1",
            locality: "tailnet" as const,
            gpuCount: 1,
            totalGpuVramMiB: 24_564,
            gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: peerGpuUsed, memoryTotalMiB: 24_564, temperatureC: 50 }],
            residentInstances: peerInstances,
            online: true,
            sampledAt: Date.now(),
            telemetryAgeMs: 0,
          } satisfies OrchestratorHardwareHost,
          {
            hostId: "peer2",
            hostname: "peer2",
            accountId: "api-mesh-peer2",
            locality: "tailnet" as const,
            gpuCount: 1,
            totalGpuVramMiB: 24_564,
            gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 1_000, memoryTotalMiB: 24_564, temperatureC: 48 }],
            residentInstances: [],
            online: true,
            sampledAt: Date.now(),
            telemetryAgeMs: 0,
          } satisfies OrchestratorHardwareHost,
        ],
      }),
      pollNow: async () => ({ sampledAt: Date.now(), localHost: null as never, peerHosts: [], fleetSnapshot: null }),
      refreshLocalHardware: async () => ({} as never),
      invalidatePeer: (id: string) => {
        invalidatedPeers.push(id);
      },
    } as unknown as BoundedFleetPoller;

    const coordinator = new ServerPlacementCoordinator({
      getCatalog: async () => catalog,
      getCachedCatalog: () => catalog,
      fleetPoller: fakePoller,
      breakerRegistry,
    });

    // 1) Same-model warm peer reuse (0 extra VRAM, honors --fit on shrunk context)
    const warmGrant = await coordinator.acquireLease({
      runId: "r1",
      dispatchId: "d1",
      epoch: 0,
      hint: {
        canonicalModelId: "qwen4-uncensored",
        requiresVisionInputs: false,
        estimatedVramMiB: 20_000,
        preferredAccountId: "api-mesh-peer1",
      },
      candidates: [{ providerId: "api", accountId: "api-mesh-peer1", modelId: "qwen4-uncensored" }],
      timeoutMs: 2_000,
    });
    assert.equal(warmGrant.selected.accountId, "api-mesh-peer1");
    assert.deepEqual(warmGrant.gpuIds, [0]);
    assert.ok(warmGrant.placementReason?.includes("resident-slot"), `expected resident-slot, got ${warmGrant.placementReason}`);
    await warmGrant.release("ok");

    // 2) Remote idle eviction for a different model (coder-14b) on peer1: 1564 free + 20000 evictable = 21564 MiB
    const evictGrant = await coordinator.acquireLease({
      runId: "r1",
      dispatchId: "d2",
      epoch: 0,
      hint: {
        canonicalModelId: "coder-14b",
        requiresVisionInputs: false,
        estimatedVramMiB: 16_000,
        preferredAccountId: "api-mesh-peer1",
      },
      candidates: [{ providerId: "api", accountId: "api-mesh-peer1", modelId: "coder-14b" }],
      timeoutMs: 2_000,
    });
    assert.equal(evictGrant.selected.accountId, "api-mesh-peer1");
    assert.ok(evictGrant.placementReason?.includes("evict-idle"), `expected evict-idle, got ${evictGrant.placementReason}`);

    // Release with "busy" -> invalidates peer1 snapshot and enables failover to peer2
    await evictGrant.release("busy");
    assert.ok(invalidatedPeers.includes("peer1"));

    const failoverGrant = await coordinator.acquireLease({
      runId: "r1",
      dispatchId: "d3",
      epoch: 0,
      hint: {
        canonicalModelId: "coder-14b",
        requiresVisionInputs: false,
        estimatedVramMiB: 16_000,
        preferredAccountId: "api-mesh-peer1",
      },
      candidates: [
        { providerId: "api", accountId: "api-mesh-peer1", modelId: "coder-14b" },
        { providerId: "api", accountId: "api-mesh-peer2", modelId: "coder-14b" },
      ],
      excludeHostIds: ["peer1"],
      excludeAccountIds: ["api-mesh-peer1"],
      timeoutMs: 2_000,
    });
    assert.equal(failoverGrant.selected.accountId, "api-mesh-peer2");
    await failoverGrant.release("ok");

    // 3) Insufficient physical VRAM even after idle eviction fails fast instead of placing
    peerInstances = [
      {
        modelId: "small-model",
        canonicalId: "small-model",
        gpuIds: [0],
        requestedContextLength: 8192,
        effectiveContextLength: 8192,
        parallelSlots: 1,
        estimatedVramMiB: 4_000,
        activeRequests: 0,
        status: "ready",
        backend: "ancilla-local",
      },
    ];
    peerGpuUsed = 24_000; // 564 free + 4000 evictable = 4564 MiB (< minRequiredFreeMiB)
    const oversizedEntry = makeCatalogEntry({
      accountId: "api-mesh-peer1",
      locality: "tailnet",
      modelId: "giant-70b",
      estimatedVramMiB: 32_000,
    });
    catalog.models = [oversizedEntry];
    const tryOversized = await coordinator.tryAcquireLease({
      runId: "r1",
      dispatchId: "d4-try",
      epoch: 0,
      hint: {
        canonicalModelId: "giant-70b",
        requiresVisionInputs: false,
        estimatedVramMiB: 32_000,
        preferredAccountId: "api-mesh-peer1",
      },
      candidates: [{ providerId: "api", accountId: "api-mesh-peer1", modelId: "giant-70b" }],
      timeoutMs: 1_000,
    });
    assert.equal(tryOversized, null, "Must refuse placement when recoverablePeerVramMiB < minRequiredFreeMiB");
    await assert.rejects(
      () =>
        coordinator.acquireLease({
          runId: "r1",
          dispatchId: "d4",
          epoch: 0,
          hint: {
            canonicalModelId: "giant-70b",
            requiresVisionInputs: false,
            estimatedVramMiB: 32_000,
            preferredAccountId: "api-mesh-peer1",
          },
          candidates: [{ providerId: "api", accountId: "api-mesh-peer1", modelId: "giant-70b" }],
          timeoutMs: 500,
        }),
      /Timed out waiting for placement slot|No eligible host|Insufficient|busy/i,
    );
  });

  it("fixes Tailnet Host trust on /api/mesh/* and WS upgrade() while keeping pair/complete & external hosts 403", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ancilla-m2-trust-"));
    const fleetExec = makeExec();
    const serverExec: ExecFn = async (file, args, options) => {
      try {
        const res = await fleetExec(file, args, {
          timeout: options?.timeoutMs ?? 3000,
          windowsHide: true,
        });
        return { exitCode: 0, stdout: res.stdout, stderr: res.stderr };
      } catch (err) {
        return { exitCode: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
      }
    };
    const srv = new AncillaServer({
      host: "127.0.0.1",
      port: 0,
      dataDir: dir,
      token: "admin-secret-token",
      dataDirLock: false,
      exec: serverExec,
    });
    try {
      const { port } = await srv.listen();

      // 1) Verified Tailnet Serve headers hitting /api/mesh/info with Host: ws.tail1.ts.net -> 200 (no 403)
      const meshOk = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            path: "/api/mesh/info",
            method: "GET",
            headers: {
              host: "ws.tail1.ts.net",
              "tailscale-user-login": "user@example.com",
              "x-forwarded-for": "100.64.0.22",
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
          },
        );
        req.on("error", reject);
        req.end();
      });
      assert.equal(meshOk.status, 200);
      const parsedMesh = JSON.parse(meshOk.body) as { ok?: boolean; residentInstances?: unknown };
      assert.equal(parsedMesh.ok, true);
      assert.ok(Array.isArray(parsedMesh.residentInstances));

      // 2) Unverified attacker Host header on /api/mesh/info (even with forged same-account Tailscale headers) -> fails closed 403
      const badHost = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            path: "/api/mesh/info",
            method: "GET",
            headers: {
              host: "evil.attacker.example",
              "tailscale-user-login": "user@example.com",
              "x-forwarded-for": "100.64.0.22",
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end();
      });
      assert.equal(badHost, 403);

      // 3) POST /api/companion/pair/complete with untrusted tailnet Host header stays 403
      const pairComplete = await new Promise<number>((resolve, reject) => {
        const payload = JSON.stringify({ code: "123456", deviceName: "Phone" });
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            path: "/api/companion/pair/complete",
            method: "POST",
            headers: {
              host: "ws.tail1.ts.net",
              "tailscale-user-login": "user@example.com",
              "x-forwarded-for": "100.64.0.22",
              "content-type": "application/json",
              "content-length": String(Buffer.byteLength(payload)),
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.write(payload);
        req.end();
      });
      assert.equal(pairComplete, 403);

      // 4) WS upgrade() for /api/voice/ws with verified Tailscale Serve Host passes enforceHost (reaches 401 auth instead of 403)
      const wsStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest({
          host: "127.0.0.1",
          port,
          path: "/api/voice/ws",
          method: "GET",
          headers: {
            host: "ws.tail1.ts.net",
            connection: "Upgrade",
            upgrade: "websocket",
            "sec-websocket-version": "13",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
            "tailscale-user-login": "user@example.com",
            "x-forwarded-for": "100.64.0.22",
          },
        });
        req.on("response", (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });
      assert.equal(wsStatus, 401, "Verified Tailnet Serve host passes enforceHost on WS upgrade()");

      // 5) Loopback POST /api/local-runtime/unload carrying x-ancilla-runtime-control bypasses server 401 gate (reaches handleLocalRuntimeRoute)
      const unloadRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const payload = JSON.stringify({ model: "none" });
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            path: "/api/local-runtime/unload",
            method: "POST",
            headers: {
              host: `127.0.0.1:${port}`,
              "x-ancilla-runtime-control": "sibling-token",
              "content-type": "application/json",
              "content-length": String(Buffer.byteLength(payload)),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
          },
        );
        req.on("error", reject);
        req.write(payload);
        req.end();
      });
      assert.notEqual(unloadRes.status, 401, "Loopback unload with control header reaches handleLocalRuntimeRoute");
    } finally {
      await srv.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("exposes sanitized companion local-runtime endpoints and strips filesystem paths/secrets from SSE device frames", async () => {
    const rawStatus = {
      enabled: true,
      hfCacheDir: "/home/calderon/.cache/huggingface",
      llamaBinary: {
        available: true,
        path: "/usr/local/bin/llama-server",
        libraryPaths: ["/usr/local/lib/llama"],
        version: "b5000",
        source: "system",
      },
      hardware: { hostname: "ws", platform: "linux", arch: "x64", cpuCount: 8, totalMemoryMiB: 65536, freeMemoryMiB: 32768, gpus: [] },
      models: [
        {
          id: "qwen4",
          modelPath: "/home/calderon/models/qwen4.gguf",
          mmprojPath: "/home/calderon/models/mmproj.gguf",
          mtpDraftPath: "/home/calderon/models/mtp.gguf",
          sourceDir: "/home/calderon/models",
        },
      ],
      instances: [
        {
          instanceId: "inst-1",
          modelId: "qwen4",
          modelPath: "/home/calderon/models/qwen4.gguf",
          slotSavePath: "/home/calderon/.ancilla/slots/qwen4.bin",
          logTail: ["secret path line"],
          controlToken: "secret-ctrl-tok",
          apiKey: "secret-api-key",
          apiKeyFile: "/tmp/secret.key",
          ownerDataDir: "/home/calderon/.ancilla",
          gpuIds: [0],
          effectiveContextLength: 16384,
          activeRequests: 0,
          status: "ready",
        },
      ],
      queueDepth: 0,
      updatedAt: Date.now(),
    };
    const assertNoSensitiveFields = (payload: unknown) => {
      const text = JSON.stringify(payload);
      assert.equal(text.includes("/home/calderon"), false, `Leaked host path in ${text}`);
      assert.equal(text.includes("/usr/local"), false, `Leaked binary path in ${text}`);
      assert.equal(text.includes("secret-ctrl-tok"), false);
      assert.equal(text.includes("secret-api-key"), false);
      assert.equal(text.includes("libraryPaths"), false);
      assert.equal(text.includes("sourceDir"), false);
      assert.equal(text.includes("mtpDraftPath"), false);
      assert.equal(text.includes("ownerDataDir"), false);
      assert.equal(text.includes("apiKeyFile"), false);
    };

    const sanitized = sanitizeLocalRuntimeStatusForDevice(rawStatus)!;
    assertNoSensitiveFields(sanitized);

    let loadedCalled = "";
    let unloadedAll = false;
    const host = {
      auth: { kind: "device", deviceId: "dev-1" },
      isServerAuthorized: false,
      localRuntimeStatus: async () => rawStatus,
      loadLocalModel: async (opts: { model: string }) => {
        loadedCalled = opts.model;
        return { ok: true, instance: rawStatus.instances[0], status: rawStatus };
      },
      unloadLocalModel: async (opts: { all?: boolean }) => {
        unloadedAll = opts.all === true;
        return { ok: true, unloaded: 1, status: { ...rawStatus, instances: [] } };
      },
    } as unknown as CompanionRouteHost;

    const statusReply = await handleCompanion(host, {
      method: "GET",
      path: "/api/companion/local-runtime/status",
      query: new URLSearchParams(),
      body: async () => ({}),
    });
    assert.equal(statusReply?.status, 200);
    assertNoSensitiveFields(statusReply?.body);

    const loadReply = await handleCompanion(host, {
      method: "POST",
      path: "/api/companion/local-runtime/load",
      query: new URLSearchParams(),
      body: async () => ({ model: "qwen4", gpuIds: [0], contextLength: 16384 }),
    });
    assert.equal(loadReply?.status, 200);
    assert.equal(loadedCalled, "qwen4");
    const loadBody = loadReply?.body as { ok?: boolean; instance?: Record<string, unknown>; status?: Record<string, unknown> };
    assert.equal(loadBody.ok, true);
    assert.equal(loadBody.instance?.["instanceId"], "inst-1");
    assert.equal(loadBody.status?.["enabled"], true);
    assertNoSensitiveFields(loadBody);

    const unloadReply = await handleCompanion(host, {
      method: "POST",
      path: "/api/companion/local-runtime/unload",
      query: new URLSearchParams(),
      body: async () => ({ all: true }),
    });
    assert.equal(unloadReply?.status, 200);
    assert.equal(unloadedAll, true);
    const unloadBody = unloadReply?.body as { ok?: boolean; unloaded?: number; status?: Record<string, unknown> };
    assert.equal(unloadBody.ok, true);
    assert.equal(unloadBody.unloaded, 1);
    assert.equal((unloadBody.status?.["instances"] as unknown[])?.length, 0);
    assertNoSensitiveFields(unloadBody);
  });

  it("forwards x-ancilla-gpu-ids on tool-using startSession, wires Research PlacementCoordinator overflow, and fails fast on retryable: false", async () => {
    // 1) Tool-using startSession forwards x-ancilla-gpu-ids through ApiAgentHost -> OpenAiCompatibleProvider
    const capturedGpuHeaders: string[] = [];
    let attemptCount409 = 0;
    const mockServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const hdr = req.headers["x-ancilla-gpu-ids"];
        if (typeof hdr === "string") capturedGpuHeaders.push(hdr);
        if (req.url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ object: "list", data: [{ id: "qwen4" }] }));
          return;
        }
        if (req.url === "/v1/chat/completions" && req.headers["x-test-fail-fast"] === "1") {
          attemptCount409 += 1;
          res.writeHead(409, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                message: "Model does not physically fit on GPU",
                type: "runtime_busy",
                retryable: false,
                reason: "insufficient_physical_vram",
              },
            }),
          );
          return;
        }
        const rawBody = Buffer.concat(chunks).toString("utf8");
        let isStream = false;
        try {
          isStream = (JSON.parse(rawBody) as { stream?: boolean }).stream === true;
        } catch {
          isStream = false;
        }
        if (isStream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "c1",
              choices: [{ index: 0, delta: { content: "done via gpu hint" }, finish_reason: "stop" }],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "c1",
              choices: [{ index: 0, message: { role: "assistant", content: "done via gpu hint" }, finish_reason: "stop" }],
            }),
          );
        }
      });
    });
    await new Promise<void>((r) => mockServer.listen(0, "127.0.0.1", () => r()));
    const addr = mockServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const apiHost = new ApiAgentHost({
        accountName: "mesh",
        apiKind: "openai",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        local: true,
        resolveApiKey: () => null,
      });
      const apiManager = new SessionManager(apiHost.connection);
      await apiHost.start("0.50.1");
      const listeners = new Set<(n: { method: string; params?: unknown }) => void>();
      apiManager.onNotification((n) => {
        for (const l of listeners) l(n);
      });
      const subscribeSession = (sid: string, handler: (method: string, params: Record<string, unknown>) => void) => {
        const fn = (n: { method: string; params?: unknown }) => {
          if ((n.params as { sessionId?: string })?.sessionId === sid) {
            handler(n.method, (n.params ?? {}) as Record<string, unknown>);
          }
        };
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      };

      const runner = new MultiProviderOrchestratorRunner({
        startSession: async (spec) => {
          const started = await apiManager.startSession({
            modelId: spec.modelId,
            sessionPolicy: spec.sessionPolicy,
          });
          if (spec.gpuIds?.length) {
            apiHost.setSessionGpuIds(started.sessionId, spec.gpuIds);
          }
          return { sessionId: started.sessionId, manager: apiManager };
        },
        cleanupSessionAsync: async (sid) => {
          await apiHost.forgetSessionAsync(sid);
        },
        subscribe: subscribeSession,
        getDirectOpenAiEndpoint: () => null,
      });

      const exProfile = makeCatalogEntry({
        accountId: "api-mesh-peer1",
        locality: "tailnet",
        modelId: "qwen4",
      }).profile;
      const execRes = await runner.runExecutor({
        runId: "run-gpu",
        wave: 1,
        dispatchId: "disp-gpu",
        executor: {
          agentKey: "a1",
          callsign: "A1",
          refKey: "api:api-mesh-peer1:qwen4",
          providerId: "api",
          providerDisplayName: "Mesh",
          accountId: "api-mesh-peer1",
          accountLabel: "Peer 1",
          modelId: "qwen4",
          canonicalId: "qwen4",
          displayLabel: "Qwen4",
          locality: "tailnet",
          role: "engineer",
          executionMode: "read-only",
          reasoningEffort: "none",
          profile: exProfile,
          gpuGroupKey: null,
          canRunInParallelWithLead: true,
          verifierCandidates: [],
        },
        mode: "read-only",
        workspaceAccess: "read-only",
        taskTitle: "Inspect",
        prompt: "Reply done.",
        rawInstructions: "Reply done.",
        placement: { leaseId: "l-1", hostId: "peer1", gpuIds: [1] },
        timeoutMs: 10_000,
        signal: AbortSignal.timeout(10_000),
      });
      assert.equal(execRes.status, "completed");
      assert.ok(capturedGpuHeaders.includes("1"), `expected x-ancilla-gpu-ids: 1, got ${JSON.stringify(capturedGpuHeaders)}`);

      // 2) MuseSessionModelClient placement overflow to peer + fail fast on retryable: false
      const fastFailClient = new MuseSessionModelClient({
        host: {
          startControlSession: async () => {
            throw new Error("should use directEndpoint");
          },
          subscribe: () => () => undefined,
        },
        models: { supervisor: "qwen4", worker: null, writer: null },
        fallbackModelId: "qwen4",
        directEndpoint: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          local: true,
          headers: { "x-test-fail-fast": "1" },
        },
        directRetryDelaysMs: [500, 1000],
      });
      await assert.rejects(
        () =>
          fastFailClient.complete({
            role: "brief",
            prompt: "hi",
            maxOutputTokens: 128,
            timeoutMs: 5_000,
            signal: AbortSignal.timeout(5_000),
          }),
        /409/,
      );
      assert.equal(attemptCount409, 1, "Must fail fast in 1 attempt when retryable: false");

      // 3) Research placement overflow to Tailnet peer in MuseSessionModelClient & MuseSessionWorkerRunner
      const leasedAccounts: string[] = [];
      const releasedOutcomes: PlacementLeaseOutcome[] = [];
      let workerStartedOverride: { accountId?: string | null; gpuIds?: readonly number[] } | undefined;

      const overflowCoordinator: PlacementCoordinator = {
        acquireLease: async (req: PlacementLeaseRequest): Promise<PlacementLeaseGrant> => {
          const excluded = new Set(req.excludeAccountIds ?? []);
          const selected =
            req.candidates.find((c) => !excluded.has(c.accountId)) ??
            ({ providerId: "api", accountId: "api-mesh-peer2", modelId: "qwen4-peer" } as const);
          leasedAccounts.push(String(selected.accountId));
          return {
            leaseId: "res-lease",
            selected,
            hostId: selected.accountId === "api-mesh-peer2" ? "peer2" : "local",
            gpuIds: [0, 1],
            release: async (outcome) => {
              releasedOutcomes.push(outcome);
            },
          };
        },
      };

      const overflowModelClient = new MuseSessionModelClient({
        host: {
          startControlSession: async () => {
            throw new Error("should use resolved direct endpoint");
          },
          subscribe: () => () => undefined,
          resolveEndpointForAccount: (_prov, acctId) => {
            if (acctId === "api-mesh-local") {
              return { baseUrl: `http://127.0.0.1:${port}/v1`, local: true, headers: { "x-test-fail-fast": "1" } };
            }
            return { baseUrl: `http://127.0.0.1:${port}/v1`, local: true };
          },
        },
        models: { supervisor: "qwen4", worker: null, writer: null },
        fallbackModelId: "qwen4",
        placement: {
          coordinator: overflowCoordinator,
          runId: "res-run-1",
          providerId: "api",
          preferredAccountId: "api-mesh-local",
          resolveCandidates: () => [
            { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" },
            { providerId: "api", accountId: "api-mesh-peer2", modelId: "qwen4-peer" },
          ],
        },
      });

      const resAnswer = await overflowModelClient.complete({
        role: "brief",
        prompt: "summarize",
        maxOutputTokens: 128,
        timeoutMs: 5_000,
        signal: AbortSignal.timeout(5_000),
      });
      assert.ok(resAnswer.text.includes("done via gpu hint"));
      assert.deepEqual(leasedAccounts, ["api-mesh-local", "api-mesh-peer2"]);
      assert.deepEqual(releasedOutcomes, ["busy", "ok"]);
      assert.ok(capturedGpuHeaders.includes("0,1"));

      // WorkerRunner placement check
      const workerRunner = new MuseSessionWorkerRunner({
        host: {
          startWorkerSession: async (_task, modelId, _giveUp, override) => {
            workerStartedOverride = override;
            const started = await apiManager.startSession({ modelId: modelId ?? "qwen4" });
            if (override?.gpuIds?.length) apiHost.setSessionGpuIds(started.sessionId, override.gpuIds);
            return { sessionId: started.sessionId, manager: apiManager };
          },
          subscribe: subscribeSession,
        },
        models: { supervisor: null, worker: "qwen4", writer: null },
        fallbackModelId: "qwen4",
        placement: {
          coordinator: overflowCoordinator,
          runId: "res-run-1",
          providerId: "api",
          preferredAccountId: "api-mesh-local",
          resolveCandidates: () => [{ providerId: "api", accountId: "api-mesh-peer2", modelId: "qwen4" }],
        },
      });
      const task: WorkerTask = {
        runId: "res-run-1",
        round: 1,
        agentId: 1,
        topic: "test",
        discovery: true,
        instructions: "Reply done.",
        maxReads: null,
      };
      const wRes = await workerRunner.run(
        task,
        { wallTimeMs: 10_000, maxToolCalls: 2, maxSearches: 0, maxReads: 0, maxSaves: 0 },
        AbortSignal.timeout(10_000),
        { onToolCall: () => undefined, onProgress: () => undefined },
      );
      assert.equal(wRes.status, "completed");
      assert.equal(workerStartedOverride?.accountId, "api-mesh-peer2");
      assert.deepEqual(workerStartedOverride?.gpuIds, [0, 1]);

      // 4) Non-api provider ("muse") skips placementCoordinator.acquireLease; unresolvable overflow account never falls back to initial directEndpoint
      let leaseCalledForNonApi = false;
      const nonApiCoordinator: PlacementCoordinator = {
        acquireLease: async () => {
          leaseCalledForNonApi = true;
          throw new Error("should not call acquireLease for non-api provider");
        },
      };
      let museControlCalled = false;
      const nonApiClient = new MuseSessionModelClient({
        host: {
          startControlSession: async () => {
            museControlCalled = true;
            const started = await apiManager.startSession({ modelId: "qwen4" });
            return { sessionId: started.sessionId, manager: apiManager };
          },
          subscribe: subscribeSession,
        },
        models: { supervisor: "qwen4", worker: null, writer: null },
        fallbackModelId: "qwen4",
        placement: {
          coordinator: nonApiCoordinator,
          runId: "res-run-muse",
          providerId: "muse",
          preferredAccountId: null,
          resolveCandidates: () => [],
        },
      });
      const nonApiRes = await nonApiClient.complete({
        role: "brief",
        prompt: "hi",
        maxOutputTokens: 64,
        timeoutMs: 5_000,
        signal: AbortSignal.timeout(5_000),
      });
      assert.equal(leaseCalledForNonApi, false);
      assert.equal(museControlCalled, true);
      assert.ok(nonApiRes.text.includes("done via gpu hint"));

      let fallbackDirectCalled = false;
      let controlSessionOverride: { providerId?: string; accountId?: string | null } | undefined;
      const unresolvableOverflowClient = new MuseSessionModelClient({
        host: {
          startControlSession: async (_m, _g, ov) => {
            controlSessionOverride = ov;
            const started = await apiManager.startSession({ modelId: "qwen4" });
            return { sessionId: started.sessionId, manager: apiManager };
          },
          subscribe: subscribeSession,
          resolveEndpointForAccount: () => null,
        },
        models: { supervisor: "qwen4", worker: null, writer: null },
        fallbackModelId: "qwen4",
        directEndpoint: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          local: true,
          fetchImpl: async () => {
            fallbackDirectCalled = true;
            throw new Error("must not route back to original directEndpoint");
          },
        },
        placement: {
          coordinator: overflowCoordinator,
          runId: "res-run-overflow",
          providerId: "api",
          preferredAccountId: "api-mesh-local",
          resolveCandidates: () => [{ providerId: "api", accountId: "api-mesh-peer2", modelId: "qwen4-peer" }],
        },
      });
      await unresolvableOverflowClient.complete({
        role: "brief",
        prompt: "hi",
        maxOutputTokens: 64,
        timeoutMs: 5_000,
        signal: AbortSignal.timeout(5_000),
      });
      assert.equal(fallbackDirectCalled, false);
      assert.equal(controlSessionOverride?.accountId, "api-mesh-peer2");

      // 5) ApiAgentHost emits peerHostname for remote mesh peer hosts
      const peerHost = new ApiAgentHost({
        accountName: "gpu-peer (RTX 4090)",
        peerHostname: "gpu-peer",
        apiKind: "openai",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        local: true,
        resolveApiKey: () => null,
      });
      const peerManager = new SessionManager(peerHost.connection);
      await peerHost.start("0.50.1");
      const peerModels = (await peerManager.listModels(undefined)) as { models?: Array<{ modelId?: string; peerHostname?: string }> };
      assert.equal(peerModels.models?.[0]?.peerHostname, "gpu-peer");
    } finally {
      await new Promise<void>((r) => mockServer.close(() => r()));
    }
  });

  it("isolates AncillaServer with custom exec from HostRuntimeRegistry unless ANCILLA_RUNTIME_REGISTRY_PATH is explicitly set", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ancilla-server-hostreg-"));
    const prevEnv = process.env["ANCILLA_RUNTIME_REGISTRY_PATH"];
    const servers: AncillaServer[] = [];
    try {
      delete process.env["ANCILLA_RUNTIME_REGISTRY_PATH"];
      const d1 = join(dir, "d1");
      const d2 = join(dir, "d2");
      const d3 = join(dir, "d3");
      const d4 = join(dir, "d4");
      await Promise.all([
        mkdir(d1, { recursive: true }),
        mkdir(d2, { recursive: true }),
        mkdir(d3, { recursive: true }),
        mkdir(d4, { recursive: true }),
      ]);
      const isolatedServer = new AncillaServer({
        port: 0,
        dataDir: d1,
        dataDirLock: false,
        exec: async () => ({ stdout: "", exitCode: 127 }),
      });
      servers.push(isolatedServer);
      const isolatedRuntime = (isolatedServer as unknown as { localRuntime: { hostRegistry: unknown } | null }).localRuntime;
      assert.ok(isolatedRuntime);
      assert.equal(isolatedRuntime.hostRegistry, null);

      const customRegistryPath = join(dir, "runtime-registry.json");
      await writeFile(customRegistryPath, JSON.stringify({ version: 1, updatedAt: Date.now(), instances: [] }), "utf8");
      process.env["ANCILLA_RUNTIME_REGISTRY_PATH"] = customRegistryPath;

      const envOverrideServer = new AncillaServer({
        port: 0,
        dataDir: d2,
        dataDirLock: false,
        exec: async () => ({ stdout: "", exitCode: 127 }),
      });
      servers.push(envOverrideServer);
      const envOverrideRuntime = (envOverrideServer as unknown as { localRuntime: { hostRegistry: unknown } | null }).localRuntime;
      assert.ok(envOverrideRuntime);
      assert.notEqual(envOverrideRuntime.hostRegistry, null);

      const explicitDisableServer = new AncillaServer({
        port: 0,
        dataDir: d3,
        dataDirLock: false,
        disableHostRegistry: true,
        exec: async () => ({ stdout: "", exitCode: 127 }),
      });
      servers.push(explicitDisableServer);
      const explicitDisableRuntime = (explicitDisableServer as unknown as { localRuntime: { hostRegistry: unknown } | null }).localRuntime;
      assert.ok(explicitDisableRuntime);
      assert.equal(explicitDisableRuntime.hostRegistry, null);

      const prodLikeServer = new AncillaServer({
        port: 0,
        dataDir: d4,
        dataDirLock: false,
      });
      servers.push(prodLikeServer);
      const prodLikeRuntime = (prodLikeServer as unknown as { localRuntime: { hostRegistry: unknown } | null }).localRuntime;
      assert.ok(prodLikeRuntime);
      assert.notEqual(prodLikeRuntime.hostRegistry, null);
    } finally {
      for (const s of servers) {
        await s.close().catch(() => undefined);
      }
      if (prevEnv === undefined) {
        delete process.env["ANCILLA_RUNTIME_REGISTRY_PATH"];
      } else {
        process.env["ANCILLA_RUNTIME_REGISTRY_PATH"] = prevEnv;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });
});
