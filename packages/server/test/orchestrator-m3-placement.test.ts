import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server as HttpServer } from "node:http";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type {
  OrchestratorCatalogEntry,
  OrchestratorCatalogSnapshot,
  OrchestratorHardwareHost,
} from "@ancilla/daemon";
import {
  SessionManager,
  inferAgentCapabilityProfile,
  makeModelRefKey,
} from "@ancilla/daemon";
import { extractModelMetadataFromOpenAiPayload, type FleetExecFn, type FleetHttpProbeFn } from "../src/companion/fleet.js";
import { BoundedFleetPoller, HostCircuitBreakerRegistry } from "../src/companion/fleetPoller.js";
import { handleMeshRequest, MeshCache, TailscaleIdentityVerifier } from "../src/companion/mesh.js";
import { buildOrchestratorCatalog } from "../src/orchestrator/catalog.js";
import { ServerPlacementCoordinator } from "../src/orchestrator/placement.js";
import { ApiAgentHost } from "../src/providers/apiAgentHost.js";
import {
  DEFAULT_LOCAL_RUNTIME_CONFIG,
  discoveredModelToFleetDetails,
  type DiscoveredLocalModel,
  writeLocalRuntimeConfig,
} from "../src/runtime/catalog.js";
import { LocalRuntimeManager, VRAM_SAFETY_MARGIN_MIB, type ResidentInstanceSnapshot } from "../src/runtime/manager.js";
import { AncillaServer } from "../src/server.js";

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
      const vLen = Buffer.alloc(8);
      vLen.writeBigUInt64LE(BigInt(valBuf.length), 0);
      parts.push(typeBuf, vLen, valBuf);
    } else {
      typeBuf.writeUInt32LE(4, 0);
      const valBuf = Buffer.alloc(4);
      valBuf.writeUInt32LE(Number(e.value), 0);
      parts.push(typeBuf, valBuf);
    }
  }
  return Buffer.concat(parts);
}

function makeCatalogEntry(params: {
  accountId: string | null;
  modelId: string;
  canonicalId?: string | null;
  locality: "local" | "tailnet" | "cloud";
  parallelSlots?: number;
  estimatedVramMiB?: number;
  hasVision?: boolean;
  supportsTools?: boolean;
  contextWindowTokens?: number;
}): OrchestratorCatalogEntry {
  const profile = inferAgentCapabilityProfile({
    providerId: "api",
    modelId: params.modelId,
    displayLabel: params.modelId,
    contextLimit: params.contextWindowTokens ?? 65536,
    supportsTools: params.supportsTools ?? true,
    hasVision: params.hasVision ?? false,
    estimatedVramMiB: params.estimatedVramMiB ?? 12_000,
    parallelSlots: params.parallelSlots ?? 2,
    locality: params.locality,
  });
  return {
    refKey: makeModelRefKey("api", params.accountId, params.modelId),
    providerId: "api",
    providerDisplayName: "OpenAI-Compatible",
    accountId: params.accountId,
    accountLabel: params.accountId ?? "api",
    modelId: params.modelId,
    canonicalId: params.canonicalId ?? null,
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

function httpJson(
  url: string,
  method: "GET" | "POST",
  opts: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : null;
    const req = httpRequest(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: {
          ...(payload ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) } : {}),
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({ status: res.statusCode ?? 0, body: JSON.parse(text || "{}") as Record<string, unknown> });
          } catch {
            resolve({ status: res.statusCode ?? 0, body: { raw: text } });
          }
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("M3 Multi-Host Placement, Telemetry Poller & Fault Resilience", () => {
  it("F6: buildOrchestratorCatalog classifies loopback api-mesh-* peers as tailnet and preserves estimatedVramMiB + GPU metrics", async () => {
    const snap = await buildOrchestratorCatalog({
      listProviders: async () => ({
        providers: [
          {
            id: "api",
            displayName: "OpenAI-Compatible",
            accounts: [
              { id: "api-calderon-local", name: "Calderon", apiKind: "openai", apiBaseUrl: "http://127.0.0.1:18001/v1" },
              { id: "api-mesh-r15a22e08", name: "R15A22E08", apiKind: "openai", apiBaseUrl: "http://127.0.0.1:18002/v1" },
              { id: "api-lead-oracle", name: "Lead", apiKind: "openai", apiBaseUrl: "http://127.0.0.2:18003/v1", hasApiKey: true },
            ],
          },
        ],
      }),
      resolveModelsForScope: async (_prov, acct) => ({
        models: [
          {
            modelId: "qwen4",
            parallelSlots: acct === "api-calderon-local" ? 4 : 2,
            estimatedVramMiB: acct === "api-calderon-local" ? 20_832 : 10_592,
            hasVision: true,
            supportsTools: true,
          },
        ],
      }),
      getClusterHardware: async () => ({
        gpuCount: 2,
        totalGpuVramMiB: 49_128,
        gpus: [
          { index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 12, temperatureC: 44, powerDrawW: 52.3 },
          { index: 1, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 4, temperatureC: 40, powerDrawW: 31.1 },
        ],
        sampledAt: Date.now(),
        telemetryAgeMs: 0,
        hosts: [
          {
            hostId: "calderon",
            hostname: "calderon",
            accountId: "api-mesh-local",
            locality: "local",
            gpuCount: 2,
            totalGpuVramMiB: 49_128,
            gpus: [
              { index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 12, temperatureC: 44, powerDrawW: 52.3 },
              { index: 1, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 4, temperatureC: 40, powerDrawW: 31.1 },
            ],
            online: true,
            telemetryAgeMs: 0,
          },
          {
            hostId: "r15a22e08",
            hostname: "R15A22E08",
            accountId: "api-mesh-r15a22e08",
            locality: "tailnet",
            gpuCount: 1,
            totalGpuVramMiB: 12_288,
            gpus: [{ index: 0, name: "RTX 5070", memoryUsedMiB: 512, memoryTotalMiB: 12_288, utilizationPct: 6, temperatureC: 42 }],
            online: true,
            telemetryAgeMs: 120,
            rttMs: 18,
          },
        ],
      }),
    });

    const calderonEntry = snap.models.find((m) => m.accountId === "api-calderon-local");
    const peerEntry = snap.models.find((m) => m.accountId === "api-mesh-r15a22e08");
    const leadEntry = snap.models.find((m) => m.accountId === "api-lead-oracle");

    assert.equal(calderonEntry?.locality, "local");
    assert.equal(peerEntry?.locality, "tailnet", "Loopback api-mesh-* peer must remain tailnet, not local");
    assert.equal(leadEntry?.locality, "cloud");
    assert.equal(calderonEntry?.profile.estimatedVramMiB, 20_832);
    assert.equal(peerEntry?.profile.estimatedVramMiB, 10_592);
    assert.equal(snap.hardware.gpus[0]?.temperatureC, 44);
    assert.equal(snap.hardware.gpus[0]?.utilizationPct, 12);
    assert.equal(snap.hardware.gpus[0]?.powerDrawW, 52.3);
    assert.equal(snap.hardware.hosts?.length, 2);
  });

  it("F7: LocalRuntimeManager.getHardwareSummary(true) prevents slower non-forced status() from overwriting fresh cache", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ancilla-m3-hw-race-"));
    try {
      const dataDir = join(dir, "data");
      await mkdir(dataDir, { recursive: true });
      writeLocalRuntimeConfig(dataDir, { ...DEFAULT_LOCAL_RUNTIME_CONFIG, enabled: false });

      let callNum = 0;
      const manager = new LocalRuntimeManager({
        dataDir,
        exec: async (file) => {
          if (file !== "nvidia-smi") throw new Error("no tailscale");
          callNum += 1;
          if (callNum === 1) {
            // Slow stale poll (e.g. background status({ refresh: false }))
            await new Promise((r) => setTimeout(r, 90));
            return { stdout: "0, NVIDIA GeForce RTX 4090, 512, 24564, 5, 42, 30.0\n", stderr: "" };
          }
          // Fast forced refresh after GPU spike
          await new Promise((r) => setTimeout(r, 10));
          return { stdout: "0, NVIDIA GeForce RTX 4090, 18000, 24564, 92, 77, 340.0\n", stderr: "" };
        },
      });

      const [staleSlow, forcedFast] = await Promise.all([
        manager.status({ refresh: false }),
        (async () => {
          await new Promise((r) => setTimeout(r, 10));
          return manager.status({ refresh: true });
        })(),
      ]);
      assert.equal(staleSlow.hardware.gpus[0]?.memoryUsedMiB, 512);
      assert.equal(forcedFast.hardware.gpus[0]?.memoryUsedMiB, 18_000);

      // Subsequent cached read within 1750ms must see the newer forced 18000 MiB, NEVER the older slow 512 MiB
      const cachedAfter = await manager.status({ refresh: false });
      assert.equal(cachedAfter.hardware.gpus[0]?.memoryUsedMiB, 18_000);
      assert.equal(cachedAfter.hardware.gpus[0]?.temperatureC, 77);
      await manager.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("F7: LocalRuntimeManager.listMatchingResidentInstances & ensureModelReady gpuIds reuse", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ancilla-m3-resident-"));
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
      const gguf = buildSyntheticGgufV3([
        { key: "general.architecture", type: "string", value: "llama" },
        { key: "llama.context_length", type: "uint32", value: 32768 },
      ]);
      await mkdir(join(hfHub, "models--TestOrg--Qwen4-GGUF", "snapshots", "rev-a"), { recursive: true });
      await writeFile(join(hfHub, "models--TestOrg--Qwen4-GGUF", "snapshots", "rev-a", "Q.gguf"), Buffer.concat([gguf, Buffer.alloc(1024)]));
      writeLocalRuntimeConfig(dataDir, {
        ...DEFAULT_LOCAL_RUNTIME_CONFIG,
        llamaServerPath: fakeLlama,
        hfCacheDir: hfHub,
        cohostPolicy: "auto",
        keepKvOnUnload: false,
        aliases: [{ name: "qwen4", target: "TestOrg/Qwen4-GGUF", loadSettings: { contextLength: 8192 } }],
      });
      let spawnCount = 0;
      const manager = new LocalRuntimeManager({
        dataDir,
        exec: async (file) => {
          if (file === "nvidia-smi") {
            return {
              stdout: [
                "0, NVIDIA GeForce RTX 4090, 100, 24564, 0, 42, 20.0",
                "1, NVIDIA GeForce RTX 4090, 100, 24564, 0, 40, 18.0",
              ].join("\n"),
              stderr: "",
            };
          }
          throw new Error("no tailscale");
        },
        runtimeExec: async (_f, args) => {
          if (args.includes("--version")) return { stdout: "version: 1.1.0 (build 13000)\n", stderr: "" };
          if (args.includes("--list-devices")) {
            return {
              stdout: "Available devices:\n  CUDA0: RTX 4090 (24564 MiB, 23000 MiB free)\n  CUDA1: RTX 4090 (24564 MiB, 23000 MiB free)\n",
              stderr: "",
            };
          }
          return { stdout: "", stderr: "" };
        },
        spawner: (spec) => {
          spawnCount += 1;
          return {
            child: spawn(process.execPath, [workerScript, ...spec.args], { env: spec.env, stdio: ["ignore", "pipe", "pipe"] }),
            ...(spec.apiKeyFile ? { apiKeyFile: spec.apiKeyFile } : {}),
          };
        },
        loadTimeoutMs: 5_000,
      });
      try {
        const h1 = await manager.ensureModelReady("qwen4", { acquireLease: true });
        const matched = manager.listMatchingResidentInstances("qwen4");
        assert.equal(matched.length, 1);
        assert.equal(matched[0]?.activeRequests, 1);
        h1.releaseLease?.();

        // Explicit gpuIds matching the already-loaded instance must reuse without respawning
        const h2 = await manager.ensureModelReady("qwen4", { gpuIds: matched[0]!.gpuIds });
        assert.equal(h2.port, h1.port);
        assert.equal(spawnCount, 1);
      } finally {
        await manager.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("F7: HostCircuitBreakerRegistry and BoundedFleetPoller bound slow probes, parse staleness headers, and support ?refresh=1 recovery", async () => {
    let fakeNow = 1_000_000;
    const breaker = new HostCircuitBreakerRegistry({
      cooldownMs: 30_000,
      probeFailureThreshold: 2,
      now: () => fakeNow,
    });

    // 409 busy must never open breaker
    breaker.recordFailure("r15a22e08", "busy", "409 busy");
    assert.equal(breaker.getStatus("r15a22e08").state, "closed");
    assert.equal(breaker.canAttempt("r15a22e08"), true);

    // 1 probe failure does not trip; 2nd trips to open
    breaker.recordFailure("r15a22e08", "probe-failure", "timeout 1");
    assert.equal(breaker.getStatus("r15a22e08").state, "closed");
    breaker.recordFailure("r15a22e08", "probe-failure", "timeout 2");
    assert.equal(breaker.getStatus("r15a22e08").state, "open");
    assert.equal(breaker.canAttempt("r15a22e08"), false);

    // Forced half-open recovery
    breaker.prepareHalfOpenRecovery("r15a22e08");
    assert.equal(breaker.getStatus("r15a22e08").state, "half-open");
    assert.equal(breaker.canAttempt("r15a22e08"), true);
    breaker.recordSuccess("r15a22e08");
    assert.equal(breaker.getStatus("r15a22e08").state, "closed");

    // Host-down dispatch trips immediately; cooldown transitions open -> half-open
    breaker.recordFailure("r15a22e08", "host-down", "503 exhausted");
    assert.equal(breaker.getStatus("r15a22e08").open, true);
    fakeNow += 30_001;
    assert.equal(breaker.getStatus("r15a22e08").state, "half-open");
    breaker.recordSuccess("r15a22e08");

    // BoundedFleetPoller with 10s hung peer vs stale header peer
    const poller = new BoundedFleetPoller({
      breakerRegistry: breaker,
      peerTimeoutMs: 300,
      pollIntervalMs: 5_000,
      getLocalHardware: async () => ({
        hostname: "calderon",
        platform: "linux",
        arch: "x64",
        cpuCount: 16,
        totalMemoryMiB: 64_000,
        freeMemoryMiB: 48_000,
        gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 42 }],
        sampledAt: Date.now(),
        telemetryAgeMs: 0,
      }),
      listRegisteredMeshPeers: () => [
        { accountId: "api-mesh-hung", hostId: "hung", hostname: "HungPeer", origin: "http://127.0.0.1:19991" },
        { accountId: "api-mesh-r15a22e08", hostId: "r15a22e08", hostname: "R15A22E08", origin: "http://127.0.0.1:19992" },
      ],
      probe: async (url, timeoutMs) => {
        if (url.includes("19991")) {
          // Simulate hung peer > timeoutMs
          await new Promise((r) => setTimeout(r, timeoutMs + 50));
          return null;
        }
        return {
          status: 200,
          headers: { "x-ancilla-telemetry-age-ms": "120000" },
          body: JSON.stringify({
            ok: true,
            hostname: "R15A22E08",
            models: ["qwen4"],
            hardware: {
              hostname: "R15A22E08",
              totalMemoryMiB: 32_000,
              gpus: [{ index: 0, name: "RTX 5070", memoryUsedMiB: 512, memoryTotalMiB: 12_288, utilizationPct: 4, temperatureC: 41 }],
            },
          }),
        };
      },
    });

    const t0 = Date.now();
    const snap = await poller.pollNow({ forceRefresh: true });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1_500, `Bounded poller should cap hung peer probe, took ${elapsed}ms`);
    const peerInfo = snap.peerHosts.find((p) => p.hostId === "r15a22e08");
    assert.equal(peerInfo?.online, true);
    assert.ok((peerInfo?.telemetryAgeMs ?? 0) >= 120_000);
    const hungInfo = snap.peerHosts.find((p) => p.hostId === "hung");
    assert.equal(hungInfo?.online, false);
    poller.stop();
    assert.equal(poller.isStopped(), true);
  });

  it("F8: ServerPlacementCoordinator enforces multi-instance cool GPU preference, restrictToCoolGpus, capability isolation, staleness, TTL expiry & zero-host fail-fast", async () => {
    const breaker = new HostCircuitBreakerRegistry({ cooldownMs: 30_000 });
    let calderonGpus = [
      { index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 86 },
      { index: 1, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 42 },
    ];
    let peerOnline = true;
    let peerAgeMs = 100;
    let calderonSlots = 4;

    const poller = new BoundedFleetPoller({
      breakerRegistry: breaker,
      getLocalHardware: async () => ({
        hostname: "calderon",
        platform: "linux",
        arch: "x64",
        cpuCount: 16,
        totalMemoryMiB: 64_000,
        freeMemoryMiB: 48_000,
        gpus: calderonGpus,
        sampledAt: Date.now(),
        telemetryAgeMs: 0,
      }),
      listRegisteredMeshPeers: () => [
        { accountId: "api-mesh-r15a22e08", hostId: "r15a22e08", hostname: "R15A22E08", origin: "http://127.0.0.1:19999" },
      ],
      probe: async () =>
        peerOnline
          ? {
              status: 200,
              headers: { "x-ancilla-telemetry-age-ms": String(peerAgeMs) },
              body: JSON.stringify({
                ok: true,
                hostname: "R15A22E08",
                models: ["qwen4"],
                hardware: {
                  hostname: "R15A22E08",
                  totalMemoryMiB: 32_000,
                  gpus: [{ index: 0, name: "RTX 5070", memoryUsedMiB: 512, memoryTotalMiB: 12_288, utilizationPct: 4, temperatureC: 42 }],
                },
              }),
            }
          : null,
    });
    await poller.pollNow({ forceRefresh: true });

    const buildMockCatalog = (): OrchestratorCatalogSnapshot => ({
      models: [
        makeCatalogEntry({ accountId: "api-calderon-local", modelId: "qwen4", locality: "local", parallelSlots: calderonSlots, estimatedVramMiB: 20_832, hasVision: true }),
        makeCatalogEntry({ accountId: "api-calderon-local", modelId: "qwen4-uncensored", locality: "local", parallelSlots: 2, estimatedVramMiB: 20_832, hasVision: false }),
        makeCatalogEntry({ accountId: "api-calderon-local", modelId: "qwen4-long", locality: "local", parallelSlots: 2, estimatedVramMiB: 29_024, hasVision: true, contextWindowTokens: 131_072 }),
        makeCatalogEntry({ accountId: "api-mesh-r15a22e08", modelId: "qwen4", locality: "tailnet", parallelSlots: 2, estimatedVramMiB: 10_592, hasVision: true }),
      ],
      presets: [],
      hardware: poller.getClusterHardwareInfo(),
      updatedAt: Date.now(),
    });

    const coordinator = new ServerPlacementCoordinator({
      getCatalog: async () => buildMockCatalog(),
      getCachedCatalog: () => buildMockCatalog(),
      fleetPoller: poller,
      breakerRegistry: breaker,
      leaseTtlMs: 5_000,
    });

    try {
      // 1) GPU 0 is 86C (hot), GPU 1 is 42C (cool): must pick cool GPU 1 on Calderon
      const l1 = await coordinator.acquireLease({
        runId: "r1",
        dispatchId: "d1",
        epoch: 1,
        hint: { canonicalModelId: "qwen4", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-calderon-local" },
        candidates: [{ providerId: "api", accountId: "api-calderon-local", modelId: "qwen4" }],
        timeoutMs: 2_000,
      });
      assert.equal(l1.hostId, "calderon");
      assert.deepEqual(l1.gpuIds, [1]);
      assert.ok((l1.decisionOverheadMs ?? 999) < 25);
      await l1.release("ok");

      // 2) Both Calderon GPUs hot (86C, 87C): must avoid Calderon and route to cool R15A22E08
      calderonGpus = [
        { index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 95, temperatureC: 86 },
        { index: 1, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 95, temperatureC: 87 },
      ];
      await poller.pollNow({ forceRefresh: true });
      const l2 = await coordinator.acquireLease({
        runId: "r2",
        dispatchId: "d2",
        epoch: 1,
        hint: { canonicalModelId: "qwen4", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-calderon-local" },
        candidates: [{ providerId: "api", accountId: "api-calderon-local", modelId: "qwen4" }],
        timeoutMs: 2_000,
      });
      assert.equal(l2.hostId, "r15a22e08");
      await l2.release("ok");

      // 3) Reset Calderon cool, saturate parallelSlots=1: overflow to R15A22E08, while qwen4-uncensored stays on Calderon
      calderonGpus = [
        { index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 42 },
        { index: 1, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 41 },
      ];
      calderonSlots = 1;
      await poller.pollNow({ forceRefresh: true });

      const holdCalderon = await coordinator.acquireLease({
        runId: "r3",
        dispatchId: "d3a",
        epoch: 1,
        hint: { canonicalModelId: "qwen4", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-calderon-local" },
        candidates: [{ providerId: "api", accountId: "api-calderon-local", modelId: "qwen4" }],
        timeoutMs: 2_000,
      });
      assert.equal(holdCalderon.hostId, "calderon");

      const overflowPeer = await coordinator.acquireLease({
        runId: "r3",
        dispatchId: "d3b",
        epoch: 1,
        hint: { canonicalModelId: "qwen4", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-calderon-local" },
        candidates: [{ providerId: "api", accountId: "api-calderon-local", modelId: "qwen4" }],
        timeoutMs: 2_000,
      });
      assert.equal(overflowPeer.hostId, "r15a22e08");
      await overflowPeer.release("ok");

      // qwen4-uncensored is NOT on R15A22E08 -> must stay on Calderon (different model canonicalKey)
      const uncensored = await coordinator.acquireLease({
        runId: "r3",
        dispatchId: "d3c",
        epoch: 1,
        hint: { canonicalModelId: "qwen4-uncensored", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-calderon-local" },
        candidates: [{ providerId: "api", accountId: "api-calderon-local", modelId: "qwen4-uncensored" }],
        timeoutMs: 2_000,
      });
      assert.equal(uncensored.hostId, "calderon");
      assert.deepEqual(uncensored.gpuIds, [1]);
      await uncensored.release("ok");
      await holdCalderon.release("ok");

      // 4) Stale peer (120s) ranked below fresh Calderon even when peer was preferred
      peerAgeMs = 120_000;
      await poller.pollNow({ forceRefresh: true });
      const freshWin = await coordinator.acquireLease({
        runId: "r4",
        dispatchId: "d4",
        epoch: 1,
        hint: { canonicalModelId: "qwen4", requiresVisionInputs: false, estimatedVramMiB: 10_592, preferredAccountId: "api-mesh-r15a22e08" },
        candidates: [{ providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4" }],
        timeoutMs: 2_000,
      });
      assert.equal(freshWin.hostId, "calderon");
      await freshWin.release("ok");

      // 5) Zero-host fail-fast when all eligible hosts have open circuit breakers
      breaker.recordFailure("calderon", "host-down");
      breaker.recordFailure("r15a22e08", "host-down");
      const tZero = Date.now();
      await assert.rejects(
        () =>
          coordinator.acquireLease({
            runId: "r5",
            dispatchId: "d5",
            epoch: 1,
            hint: { canonicalModelId: "qwen4", requiresVisionInputs: false, estimatedVramMiB: 10_592, preferredAccountId: "api-calderon-local" },
            candidates: [{ providerId: "api", accountId: "api-calderon-local", modelId: "qwen4" }],
            timeoutMs: 10_000,
          }),
        /No eligible healthy hosts/,
      );
      assert.ok(Date.now() - tZero < 500, "0-eligible-host acquireLease must fail fast without waiting timeoutMs");

      // 6) Offline peer excluded cleanly via pollNow
      peerOnline = false;
      await poller.pollNow({ forceRefresh: true });
      const snapOffline = poller.getLatestSnapshot();
      assert.equal(snapOffline?.peerHosts.find((p) => p.hostId === "r15a22e08")?.online, false);
    } finally {
      coordinator.close();
      poller.stop();
    }
  });

  it("F8 M1 Challenger guardrails: inspects ALL resident instances for cool GPUs and queues on busy cool GPU instead of falling back to >=80C hot GPU", async () => {
    const breaker = new HostCircuitBreakerRegistry();
    let nowMs = 1_000_000;
    const poller = new BoundedFleetPoller({
      breakerRegistry: breaker,
      now: () => nowMs,
      getLocalHardware: async () => ({
        hostname: "calderon",
        platform: "linux",
        arch: "x64",
        cpuCount: 16,
        totalMemoryMiB: 64_000,
        freeMemoryMiB: 48_000,
        gpus: [
          { index: 0, name: "RTX 4090", memoryUsedMiB: 18_000, memoryTotalMiB: 24_564, utilizationPct: 90, temperatureC: 86 },
          { index: 1, name: "RTX 4090", memoryUsedMiB: 18_000, memoryTotalMiB: 24_564, utilizationPct: 10, temperatureC: 42 },
        ],
        sampledAt: nowMs,
        telemetryAgeMs: 0,
      }),
      listRegisteredMeshPeers: () => [],
    });
    await poller.pollNow({ forceRefresh: true });

    const fakeResident = [
      {
        instanceId: "qwen4@65536@gpu:0",
        modelId: "qwen4",
        canonicalId: "qwen4",
        aliases: [],
        backend: "llama.cpp" as const,
        port: 18001,
        pid: 1,
        gpuIds: [0],
        contextLength: 65536,
        parallelSlots: 1,
        estimatedVramMiB: 18_000,
        status: "ready" as const,
        startedAt: nowMs - 10_000,
        lastUsedAt: nowMs,
        activeRequests: 0,
        logTail: [],
      },
      {
        instanceId: "qwen4@65536@gpu:1",
        modelId: "qwen4",
        canonicalId: "qwen4",
        aliases: [],
        backend: "llama.cpp" as const,
        port: 18002,
        pid: 2,
        gpuIds: [1],
        contextLength: 65536,
        parallelSlots: 1,
        estimatedVramMiB: 18_000,
        status: "ready" as const,
        startedAt: nowMs - 5_000,
        lastUsedAt: nowMs - 1_000,
        activeRequests: 0,
        logTail: [],
      },
    ];

    const fakeLocalRuntime = {
      enabled: true,
      getConfig: () => ({ ...DEFAULT_LOCAL_RUNTIME_CONFIG, cohostPolicy: "auto" }),
      listInstances: () => fakeResident,
      listMatchingResidentInstances: () => fakeResident,
    } as unknown as LocalRuntimeManager;

    const catalog: OrchestratorCatalogSnapshot = {
      models: [
        makeCatalogEntry({ accountId: "api-mesh-local", modelId: "qwen4", locality: "local", parallelSlots: 1, estimatedVramMiB: 18_000 }),
      ],
      presets: [],
      hardware: poller.getClusterHardwareInfo(),
      updatedAt: nowMs,
    };

    const coordinator = new ServerPlacementCoordinator({
      getCatalog: async () => catalog,
      getCachedCatalog: () => catalog,
      localRuntime: fakeLocalRuntime,
      fleetPoller: poller,
      breakerRegistry: breaker,
      leaseTtlMs: 5_000,
    });

    try {
      // Must skip hot instance on GPU 0 (even though it's first in list & most recently used) and pick cool GPU 1
      const coolLease = await coordinator.acquireLease({
        runId: "r-cool",
        dispatchId: "d1",
        epoch: 1,
        hint: { canonicalModelId: "qwen4", requiresVisionInputs: false, estimatedVramMiB: 18_000, preferredAccountId: "api-mesh-local" },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
        timeoutMs: 2_000,
      });
      assert.deepEqual(coolLease.gpuIds, [1]);

      // While cool GPU 1's single slot is occupied and hot GPU 0 is idle, 2nd request must WAIT for cool GPU 1 (not fall back to 86C GPU 0!)
      let secondResolved = false;
      const secondPromise = coordinator
        .acquireLease({
          runId: "r-cool",
          dispatchId: "d2",
          epoch: 1,
          hint: { canonicalModelId: "qwen4", requiresVisionInputs: false, estimatedVramMiB: 18_000, preferredAccountId: "api-mesh-local" },
          candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
          timeoutMs: 2_000,
        })
        .then((l) => {
          secondResolved = true;
          return l;
        });

      await new Promise((r) => setTimeout(r, 40));
      assert.equal(secondResolved, false, "Must wait for cool GPU slot instead of falling back onto >=80C hot GPU");

      await coolLease.release("ok");
      const secondLease = await secondPromise;
      assert.deepEqual(secondLease.gpuIds, [1]);
      await secondLease.release("ok");
    } finally {
      coordinator.close();
      poller.stop();
    }
  });

  it("F8 HTTP isolated server: handles mid-run 503 breaker trip, failover to Calderon, ?refresh=1 recovery, and clean close()", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ancilla-m3-http-"));
    const dataDir = join(dir, "data");
    const homeDir = join(dir, "home");
    await mkdir(dataDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });

    const leadRequests: Array<{ model: string }> = [];
    const calderonRequests: Array<{ model: string }> = [];
    const laptopRequests: Array<{ model: string }> = [];
    let laptopOnline = true;
    let laptopReturn503Count = 0;

    const makeMockServer = (
      host: string,
      onReq: (path: string, body: Record<string, unknown>, res: import("node:http").ServerResponse) => void,
    ) =>
      new Promise<{ port: number; server: HttpServer; close: () => Promise<void> }>((resolve) => {
        const srv = createServer((req, res) => {
          const path = (req.url ?? "/").split("?")[0]!;
          if (req.method === "GET") {
            onReq(path, {}, res);
            return;
          }
          const chunks: Buffer[] = [];
          req.on("data", (c: Buffer) => chunks.push(c));
          req.on("end", () => {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
            onReq(path, body, res);
          });
        });
        srv.listen(0, host, () => {
          const addr = srv.address();
          const port = typeof addr === "object" && addr ? addr.port : 0;
          resolve({
            port,
            server: srv,
            close: () =>
              new Promise<void>((r) => {
                srv.closeAllConnections?.();
                srv.close(() => r());
              }),
          });
        });
      });

    let planWave = 0;
    const leadSrv = await makeMockServer("127.0.0.2", (path, body, res) => {
      if (path.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "muse-wonder-full-1.0", object: "model" }] }));
        return;
      }
      leadRequests.push({ model: String(body["model"] ?? "") });
      const isPlan = Boolean(body["response_format"]);
      const text = isPlan
        ? planWave++ % 2 === 0
          ? JSON.stringify({
              thought: "Run exec_1",
              action: "dispatch",
              waveGoal: "Wave 1",
              dispatches: [{ agentKey: "exec_1", taskTitle: "Task 1", instructions: "Compute answer", mode: "pure-inference" }],
            })
          : JSON.stringify({ thought: "Ready", action: "synthesize", waveGoal: "Done", dispatches: [] })
        : "## Final Synthesis\nComplete.";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "lead-1",
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
          usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
        }),
      );
    });

    const calderonSrv = await makeMockServer("127.0.0.1", (path, body, res) => {
      if (path.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [{ id: "qwen4", object: "model", parallelSlots: 4, estimatedVramMiB: 20_832, supportsTools: true, hasVision: true }],
          }),
        );
        return;
      }
      calderonRequests.push({ model: String(body["model"] ?? "") });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cald-1",
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "Calderon result.\n\nConfidence: high" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 },
        }),
      );
    });

    const laptopSrv = await makeMockServer("127.0.0.1", (path, body, res) => {
      if (!laptopOnline) {
        res.destroy();
        return;
      }
      if (path === "/api/mesh/info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            hostname: "R15A22E08",
            models: ["qwen4"],
            updatedAt: Date.now(),
            hardware: {
              hostname: "R15A22E08",
              totalMemoryMiB: 32_000,
              gpus: [{ index: 0, name: "RTX 5070", memoryUsedMiB: 512, memoryTotalMiB: 12_288, utilizationPct: 4, temperatureC: 42 }],
            },
          }),
        );
        return;
      }
      if (path.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [{ id: "qwen4", object: "model", parallelSlots: 2, estimatedVramMiB: 10_592, supportsTools: true, hasVision: true }],
          }),
        );
        return;
      }
      laptopRequests.push({ model: String(body["model"] ?? "") });
      if (laptopReturn503Count > 0) {
        laptopReturn503Count -= 1;
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "peer unavailable" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "lap-1",
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "Laptop result.\n\nConfidence: high" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 },
        }),
      );
    });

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
            return {
              stdout: [
                "0, NVIDIA GeForce RTX 4090, 512, 24564, 5, 42, 35.0",
                "1, NVIDIA GeForce RTX 4090, 512, 24564, 4, 41, 32.0",
              ].join("\n"),
              stderr: "",
            };
          }
          throw new Error("no tailscale");
        },
      }),
    });

    try {
      const bound = await server.listen();
      // Cancel the 1500ms startup meshSyncTimer so it cannot call companionFleet(true) / allowHalfOpenRecovery mid-test on slow CI runners.
      const srvTimers = server as unknown as { meshSyncTimer: NodeJS.Timeout | null };
      if (srvTimers.meshSyncTimer) {
        clearTimeout(srvTimers.meshSyncTimer);
        srvTimers.meshSyncTimer = null;
      }
      const base = `http://127.0.0.1:${bound.port}`;

      // Register accounts (Lead on 127.0.0.2 so cloud locality, Calderon local, Laptop tailnet)
      await httpJson(`${base}/api/providers/accounts`, "POST", {
        body: {
          id: "api-lead-oracle",
          upsert: true,
          name: "Lead",
          providerId: "api",
          apiKind: "openai",
          apiBaseUrl: `http://127.0.0.2:${leadSrv.port}/v1`,
          apiKey: "lead-key",
          defaultModelId: "muse-wonder-full-1.0",
          customModels: ["muse-wonder-full-1.0"],
        },
      });
      await httpJson(`${base}/api/providers/accounts`, "POST", {
        body: {
          id: "api-calderon-local",
          upsert: true,
          name: "Calderon",
          providerId: "api",
          apiKind: "openai",
          apiBaseUrl: `http://127.0.0.1:${calderonSrv.port}/v1`,
          defaultModelId: "qwen4",
          customModels: ["qwen4"],
        },
      });
      await httpJson(`${base}/api/providers/accounts`, "POST", {
        body: {
          id: "api-mesh-r15a22e08",
          upsert: true,
          name: "R15A22E08",
          providerId: "api",
          apiKind: "openai",
          apiBaseUrl: `http://127.0.0.1:${laptopSrv.port}/v1`,
          defaultModelId: "qwen4",
          customModels: ["qwen4"],
        },
      });

      const catRes = await httpJson(`${base}/api/orchestrator/models?refresh=1`, "GET");
      assert.equal(catRes.status, 200);
      const hw = catRes.body["hardware"] as Record<string, unknown>;
      assert.equal(hw["gpuCount"], 2);
      assert.ok(Array.isArray(hw["hosts"]) && hw["hosts"].length >= 2);
      assert.equal(typeof hw["telemetryAgeMs"], "number");

      const sessRes = await httpJson(`${base}/api/sessions`, "POST", {
        body: {
          scope: "general",
          providerId: "api",
          accountId: "api-lead-oracle",
          modelId: "muse-wonder-full-1.0",
        },
      });
      assert.equal(sessRes.status, 200, `Unexpected /api/sessions response: ${JSON.stringify(sessRes.body)}`);
      const sessionId = String((sessRes.body["session"] as Record<string, unknown>)["sessionId"]);

      // Run 1: inject 6x 503 on laptop -> breaker trips -> fails over to Calderon cleanly
      laptopReturn503Count = 6;
      const run1Start = await httpJson(`${base}/api/orchestrator/runs`, "POST", {
        body: {
          commandId: "m3-http-failover-1",
          sessionId,
          prompt: "Trip laptop 503 breaker and route to Calderon",
          config: {
            orchestrator: { providerId: "api", accountId: "api-lead-oracle", modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: "api-calderon-local", modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        },
      });
      assert.equal(run1Start.status, 200, `Unexpected run1Start: ${JSON.stringify(run1Start.body)}`);
      const run1Id = String((run1Start.body["run"] as Record<string, unknown>)["runId"]);

      let run1View: Record<string, unknown> = {};
      for (let i = 0; i < 120; i += 1) {
        const cur = await httpJson(`${base}/api/orchestrator/runs/${run1Id}`, "GET");
        run1View = cur.body["run"] as Record<string, unknown>;
        if (["completed", "partial", "failed", "cancelled"].includes(String(run1View["status"]))) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.equal(run1View["status"], "completed");
      assert.ok(calderonRequests.length >= 1, "Calderon must serve failed-over dispatch");
      const localHost = (hw["hosts"] as Array<Record<string, unknown>>).find((h) => h["locality"] === "local");
      const expectedLocalHostId = String(localHost?.["hostId"] ?? "");
      assert.ok(expectedLocalHostId.length > 0, `Expected local hostId in hardware hosts, got ${JSON.stringify(hw["hosts"])}`);
      assert.notEqual(expectedLocalHostId, "r15a22e08", "Local hostId must be distinct from peer hostId");
      const d1 = ((run1View["waves"] as Array<{ dispatches: Array<Record<string, unknown>> }>)[0]!.dispatches)[0]!;
      assert.equal(String(d1["hostId"]), expectedLocalHostId, `Expected local hostId ${expectedLocalHostId}, got ${String(d1["hostId"])}`);
      assert.ok(Array.isArray(d1["gpuIds"]));
      assert.equal(typeof d1["placementReason"], "string");
      assert.equal(typeof d1["decisionOverheadMs"], "number");

      // Run 2 while breaker is open: 0 requests to laptop
      laptopRequests.length = 0;
      calderonRequests.length = 0;
      const run2Start = await httpJson(`${base}/api/orchestrator/runs`, "POST", {
        body: {
          commandId: "m3-http-failover-2",
          sessionId,
          prompt: "Open breaker skips laptop",
          config: {
            orchestrator: { providerId: "api", accountId: "api-lead-oracle", modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: "api-calderon-local", modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        },
      });
      const run2Id = String((run2Start.body["run"] as Record<string, unknown>)["runId"]);
      let run2View: Record<string, unknown> = {};
      for (let i = 0; i < 100; i += 1) {
        const cur = await httpJson(`${base}/api/orchestrator/runs/${run2Id}`, "GET");
        run2View = cur.body["run"] as Record<string, unknown>;
        if (["completed", "partial", "failed", "cancelled"].includes(String(run2View["status"]))) break;
        await new Promise((r) => setTimeout(r, 60));
      }
      assert.equal(run2View["status"], "completed");
      assert.equal(laptopRequests.length, 0, "Open breaker must send 0 requests to tripped peer");
      assert.ok(calderonRequests.length >= 1);

      // Recovery: laptop healthy again -> ?refresh=1 probes half-open and closes breaker immediately
      laptopReturn503Count = 0;
      await httpJson(`${base}/api/orchestrator/models?refresh=1`, "GET");
      laptopRequests.length = 0;

      const run3Start = await httpJson(`${base}/api/orchestrator/runs`, "POST", {
        body: {
          commandId: "m3-http-recovery-3",
          sessionId,
          prompt: "Recovered peer serves direct-single immediately after ?refresh=1",
          config: {
            orchestrator: { providerId: "api", accountId: "api-lead-oracle", modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        },
      });
      const run3Id = String((run3Start.body["run"] as Record<string, unknown>)["runId"]);
      let run3View: Record<string, unknown> = {};
      for (let i = 0; i < 100; i += 1) {
        const cur = await httpJson(`${base}/api/orchestrator/runs/${run3Id}`, "GET");
        run3View = cur.body["run"] as Record<string, unknown>;
        if (["completed", "partial", "failed", "cancelled"].includes(String(run3View["status"]))) break;
        await new Promise((r) => setTimeout(r, 60));
      }
      assert.equal(run3View["status"], "completed");
      assert.ok(laptopRequests.length >= 1, "Recovered peer must serve request immediately after ?refresh=1");
    } finally {
      await server.close();
      await Promise.all([leadSrv.close(), calderonSrv.close(), laptopSrv.close()]);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("F7 regression: BoundedFleetPoller ?refresh=1 recovery does not coalesce onto slow failing poll or get overwritten by it", async () => {
    const breaker = new HostCircuitBreakerRegistry({ cooldownMs: 30_000, probeFailureThreshold: 2 });
    breaker.recordFailure("r15a22e08", "host-down", "initial outage");
    assert.equal(breaker.getStatus("r15a22e08").state, "open");

    let peerOnline = false;
    let probeCalls = 0;
    const target = {
      accountId: "api-mesh-r15a22e08",
      hostId: "r15a22e08",
      hostname: "R15A22E08",
      origin: "http://127.0.0.1:19993",
    };

    const poller = new BoundedFleetPoller({
      breakerRegistry: breaker,
      peerTimeoutMs: 1_500,
      pollIntervalMs: 15_000,
      getLocalHardware: async () => ({
        hostname: "calderon",
        platform: "linux",
        arch: "x64",
        cpuCount: 16,
        totalMemoryMiB: 64_000,
        freeMemoryMiB: 48_000,
        gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 42 }],
        sampledAt: Date.now(),
        telemetryAgeMs: 0,
      }),
      listRegisteredMeshPeers: () => [target],
      probe: async () => {
        probeCalls += 1;
        if (!peerOnline) {
          await new Promise((r) => setTimeout(r, 150));
          return null;
        }
        await new Promise((r) => setTimeout(r, 10));
        return {
          status: 200,
          headers: { "x-ancilla-telemetry-age-ms": "0" },
          body: JSON.stringify({
            ok: true,
            hostname: "R15A22E08",
            models: ["qwen4"],
            hardware: {
              hostname: "R15A22E08",
              totalMemoryMiB: 32_000,
              gpus: [{ index: 0, name: "RTX 5070", memoryUsedMiB: 512, memoryTotalMiB: 12_288, utilizationPct: 4, temperatureC: 41 }],
            },
          }),
        };
      },
    });

    try {
      // 1) Overlapping pollNow({ forceRefresh: false }) vs pollNow({ forceRefresh: true, allowHalfOpenRecovery: true })
      const slowBgPoll = poller.pollNow({ forceRefresh: false });
      await new Promise((r) => setTimeout(r, 15));
      peerOnline = true;
      const forcedSnap = await poller.pollNow({ forceRefresh: true, allowHalfOpenRecovery: true });

      assert.ok(probeCalls >= 2, `Expected fresh probe instead of coalescing onto stale poll, got probeCalls=${probeCalls}`);
      assert.equal(forcedSnap.peerHosts.find((p) => p.hostId === "r15a22e08")?.online, true);
      assert.equal(breaker.getStatus("r15a22e08").state, "closed");

      await slowBgPoll;
      assert.equal(breaker.getStatus("r15a22e08").state, "closed");
      assert.equal(poller.getLatestSnapshot()?.peerHosts.find((p) => p.hostId === "r15a22e08")?.online, true);
      assert.equal(poller.getClusterHardwareInfo().hosts?.find((h) => h.hostId === "r15a22e08")?.online, true);

      // 2) Overlapping direct pollPeer(target, false) vs pollPeer(target, true)
      breaker.recordFailure("r15a22e08", "host-down", "second outage");
      assert.equal(breaker.getStatus("r15a22e08").state, "open");
      peerOnline = false;
      const slowDirectProbe = poller.pollPeer(target, false);
      await new Promise((r) => setTimeout(r, 15));
      peerOnline = true;
      const recoveredPeer = await poller.pollPeer(target, true);
      assert.equal(recoveredPeer?.online, true);
      assert.equal(breaker.getStatus("r15a22e08").state, "closed");

      await slowDirectProbe;
      assert.equal(breaker.getStatus("r15a22e08").state, "closed");
      assert.equal(poller.getLatestSnapshot()?.peerHosts.find((p) => p.hostId === "r15a22e08")?.online, true);
    } finally {
      poller.stop();
    }
  });

  it("F7 regression: MeshCache.getInfo(forceRefresh: true) cannot be overwritten by slower concurrent non-forced getInfo()", async () => {
    const cache = new MeshCache();
    const exec: FleetExecFn = async (file) => {
      if (file === "nvidia-smi") {
        return { stdout: "0, NVIDIA GeForce RTX 4090, 512, 24564, 5, 42, 30.0\n", stderr: "" };
      }
      throw new Error("no tailscale");
    };
    const verifier = new TailscaleIdentityVerifier({ exec });
    const makeProbe = (modelId: string, delayMs: number): FleetHttpProbeFn => {
      return async (url) => {
        if (!url.includes("127.0.0.1:8000/v1/models")) return null;
        await new Promise((r) => setTimeout(r, delayMs));
        return {
          status: 200,
          body: JSON.stringify({ object: "list", data: [{ id: modelId, object: "model" }] }),
        };
      };
    };

    const [slowRes, fastRes] = await Promise.all([
      cache.getInfo({
        version: "1.0.0",
        exec,
        verifier,
        probe: makeProbe("stale", 90),
        forceRefresh: false,
      }),
      (async () => {
        await new Promise((r) => setTimeout(r, 10));
        return cache.getInfo({
          version: "1.0.0",
          exec,
          verifier,
          probe: makeProbe("fresh", 10),
          forceRefresh: true,
        });
      })(),
    ]);

    assert.deepEqual(slowRes.info.models, ["stale"]);
    assert.deepEqual(fastRes.info.models, ["fresh"]);

    const cachedAfter = await cache.getInfo({
      version: "1.0.0",
      exec,
      verifier,
      probe: makeProbe("should-not-run", 10),
      forceRefresh: false,
    });
    assert.deepEqual(cachedAfter.info.models, ["fresh"]);
  });

  it("F8 regression: ServerPlacementCoordinator.buildPool rejects incapable explicit candidates for vision and tools", async () => {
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
        gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 42 }],
        sampledAt: Date.now(),
        telemetryAgeMs: 0,
      }),
      listRegisteredMeshPeers: () => [
        { accountId: "api-mesh-r15a22e08", hostId: "r15a22e08", hostname: "R15A22E08", origin: "http://127.0.0.1:19994" },
      ],
      probe: async () => ({
        status: 200,
        headers: { "x-ancilla-telemetry-age-ms": "0" },
        body: JSON.stringify({
          ok: true,
          hostname: "R15A22E08",
          models: ["qwen4"],
          hardware: {
            hostname: "R15A22E08",
            totalMemoryMiB: 32_000,
            gpus: [{ index: 0, name: "RTX 5070", memoryUsedMiB: 512, memoryTotalMiB: 12_288, utilizationPct: 4, temperatureC: 42 }],
          },
        }),
      }),
    });
    await poller.pollNow({ forceRefresh: true });

    const peerEntry = makeCatalogEntry({
      accountId: "api-mesh-r15a22e08",
      modelId: "qwen4",
      locality: "tailnet",
      parallelSlots: 2,
      estimatedVramMiB: 9_600,
      hasVision: false,
      supportsTools: false,
    });
    peerEntry.profile = { ...peerEntry.profile, hasVision: false, supportsTools: false };

    const catalog: OrchestratorCatalogSnapshot = {
      models: [
        peerEntry,
        makeCatalogEntry({
          accountId: "api-calderon-local",
          modelId: "qwen4",
          locality: "local",
          parallelSlots: 2,
          estimatedVramMiB: 20_832,
          hasVision: true,
          supportsTools: true,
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
      // 1) Explicit candidates with nonVisionPeer first + requiresVisionInputs=true -> must reject peer and select calderon
      const visionLease = await coordinator.acquireLease({
        runId: "r-cap-vis",
        dispatchId: "d1",
        epoch: 1,
        hint: {
          canonicalModelId: "qwen4",
          requiresVisionInputs: true,
          estimatedVramMiB: 9_600,
          preferredAccountId: "api-mesh-r15a22e08",
        },
        candidates: [
          { providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4" },
          { providerId: "api", accountId: "api-calderon-local", modelId: "qwen4" },
        ],
        timeoutMs: 2_000,
      });
      assert.equal(visionLease.hostId, "calderon");
      await visionLease.release("ok");

      // 2) Only incapable non-vision candidate with allowCrossHostOverflow=false -> must fail fast
      await assert.rejects(
        () =>
          coordinator.acquireLease({
            runId: "r-cap-vis-only",
            dispatchId: "d2",
            epoch: 1,
            hint: {
              canonicalModelId: "qwen4",
              requiresVisionInputs: true,
              estimatedVramMiB: 9_600,
              preferredAccountId: "api-mesh-r15a22e08",
              allowCrossHostOverflow: false,
            },
            candidates: [{ providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4" }],
            timeoutMs: 2_000,
          }),
        /No eligible healthy hosts/,
      );

      // 3) Tool-requiring dispatch rejects supportsTools=false explicit peer and selects calderon
      const toolsLease = await coordinator.acquireLease({
        runId: "r-cap-tools",
        dispatchId: "d3",
        epoch: 1,
        hint: {
          canonicalModelId: "qwen4",
          requiresVisionInputs: false,
          requiresTools: true,
          estimatedVramMiB: 9_600,
          preferredAccountId: "api-mesh-r15a22e08",
        },
        candidates: [
          { providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4", executionMode: "read-only" },
          { providerId: "api", accountId: "api-calderon-local", modelId: "qwen4", executionMode: "read-only" },
        ],
        timeoutMs: 2_000,
      });
      assert.equal(toolsLease.hostId, "calderon");
      await toolsLease.release("ok");

      // 4) Pure-inference dispatch (requiresTools=false) permits supportsTools=false peer
      const pureLease = await coordinator.acquireLease({
        runId: "r-cap-pure",
        dispatchId: "d4",
        epoch: 1,
        hint: {
          canonicalModelId: "qwen4",
          requiresVisionInputs: false,
          requiresTools: false,
          estimatedVramMiB: 9_600,
          preferredAccountId: "api-mesh-r15a22e08",
        },
        candidates: [
          { providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4", executionMode: "pure-inference" },
          { providerId: "api", accountId: "api-calderon-local", modelId: "qwen4", executionMode: "pure-inference" },
        ],
        timeoutMs: 2_000,
      });
      assert.equal(pureLease.hostId, "r15a22e08");
      await pureLease.release("ok");
    } finally {
      coordinator.close();
      poller.stop();
    }
  });

  it("F8 regression: medgemma and qwen4 over OpenAI /v1/models and Mesh preserve isMoe=true and place on 1 GPU each on 2x RTX 4090", async () => {
    const discoveredMed: DiscoveredLocalModel = {
      id: "medgemma",
      canonicalId: "unsloth/medgemma-2-26b-a4b-it-gguf",
      aliasFor: "unsloth/medgemma-2-26b-a4b-it-gguf:Q4_K_M",
      displayName: "medgemma",
      description: "20 GiB weights",
      backend: "llama.cpp",
      modelPath: "/tmp/medgemma.gguf",
      sizeBytes: 20 * 1024 * 1024 * 1024,
      contextLength: 131_072,
      isMoe: true,
      hasVision: true,
      hasMtp: false,
      supportsTools: true,
      isConversational: true,
      supportedReasoningEfforts: ["none", "low", "medium", "high"],
      defaultReasoningEffort: null,
      modelFamily: "gemma4",
      loadSettings: { contextLength: 131_072, kvCacheType: "q8_0", parallelSlots: 2 },
      sourceDir: "/tmp",
    };
    const medDetails = discoveredModelToFleetDetails(discoveredMed);
    assert.equal(medDetails.isMoe, true);

    const meshCache = new MeshCache();
    const meshServer = createServer(async (req, res) => {
      const urlPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (urlPath === "/v1/models" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "medgemma",
                object: "model",
                description: "20 GiB weights",
                context_length: 131_072,
                supports_tools: true,
                has_vision: true,
                parallel_slots: 2,
                estimated_vram_mib: 22_880,
              },
              {
                id: "qwen4",
                object: "model",
                canonical_id: "unsloth/qwen4-35b-a3b-gguf",
                description: "18 GiB weights",
                context_length: 65_536,
                supports_tools: true,
                has_vision: true,
                is_moe: true,
                parallel_slots: 4,
                estimated_vram_mib: 20_832,
              },
              {
                id: "cellgemma",
                object: "model",
                canonical_id: "google/cellgemma-e4b",
                description: "12 GiB weights",
                context_length: 16_384,
                supports_tools: false,
                has_vision: false,
                is_moe: false,
                parallel_slots: 2,
                estimated_vram_mib: 14_688,
              },
            ],
          }),
        );
        return;
      }
      const handled = await handleMeshRequest(req, res, urlPath, {
        version: "0.48.3",
        cache: meshCache,
        backendConfig: () => ({ backendApiKeys: {} }),
        probe: async () => ({ status: 0, body: "" }),
        localRuntime: {
          enabled: true,
          asFleetModelServer: async () => ({
            id: "ancilla-local:runtime",
            kind: "ancilla-local",
            label: "Ancilla Local Runtime",
            baseUrl: "http://127.0.0.1/ancilla-local/v1",
            reachable: true,
            models: ["medgemma"],
            modelDetails: { medgemma: medDetails },
            requiresAuth: false,
          }),
        } as never,
      });
      if (!handled && !res.writableEnded) {
        res.writeHead(404);
        res.end("not found");
      }
    });
    await new Promise<void>((resolve) => meshServer.listen(0, "127.0.0.1", resolve));
    const addr = meshServer.address();
    assert.ok(addr && typeof addr === "object");

    const apiHost = new ApiAgentHost({
      apiKind: "openai",
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      local: true,
      resolveApiKey: () => null,
    });
    await apiHost.start("0.48.3");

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
        gpus: [
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 42 },
          { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 4, temperatureC: 41 },
        ],
        sampledAt: Date.now(),
        telemetryAgeMs: 0,
      }),
      listRegisteredMeshPeers: () => [],
    });
    await poller.pollNow({ forceRefresh: true });

    let coordinator: ServerPlacementCoordinator | null = null;
    try {
      // Also verify /api/mesh/v1/models serializes is_moe: true
      const meshModelsRes = await httpJson(`http://127.0.0.1:${addr.port}/api/mesh/v1/models`, "GET");
      assert.equal(meshModelsRes.status, 200);
      const parsedMesh = extractModelMetadataFromOpenAiPayload(JSON.stringify(meshModelsRes.body));
      assert.equal(parsedMesh.modelDetails["medgemma"]?.isMoe, true);

      const sessionMgr = new SessionManager(apiHost.connection, { providerId: apiHost.providerId });
      const listed = (await sessionMgr.listModels(undefined)) as { models: Record<string, unknown>[] };

      const catalog = await buildOrchestratorCatalog({
        listProviders: async () => ({
          providers: [
            {
              id: "api",
              displayName: "OpenAI-Compatible",
              accounts: [
                {
                  id: "api-calderon-local",
                  name: "Calderon (2x RTX 4090)",
                  providerId: "api",
                  apiKind: "openai",
                  apiBaseUrl: `http://127.0.0.1:${addr.port}/v1`,
                },
              ],
            },
          ],
        }),
        resolveModelsForScope: async () => listed,
        getClusterHardware: async () => poller.getClusterHardwareInfo(),
      });

      const medEntry = catalog.models.find((m) => m.modelId === "medgemma");
      const qwenEntry = catalog.models.find((m) => m.modelId === "qwen4");
      const cellEntry = catalog.models.find((m) => m.modelId === "cellgemma");
      assert.equal(medEntry?.profile.isMoe, true, "medgemma over /v1/models must preserve isMoe=true");
      assert.equal(qwenEntry?.profile.isMoe, true, "qwen4 over /v1/models must preserve isMoe=true");
      assert.equal(cellEntry?.profile.isMoe, false, "cellgemma over /v1/models must preserve isMoe=false");

      coordinator = new ServerPlacementCoordinator({
        getCatalog: async () => catalog,
        getCachedCatalog: () => catalog,
        fleetPoller: poller,
        breakerRegistry: breaker,
      });

      // medgemma (22,880 MiB, isMoe=true) must fit on a SINGLE GPU ([0] or [1]) on 2x RTX 4090, NOT span [0, 1]
      const medLease = await coordinator.acquireLease({
        runId: "r-moe-1",
        dispatchId: "d-med",
        epoch: 1,
        hint: {
          canonicalModelId: medEntry?.canonicalId ?? "medgemma",
          requiresVisionInputs: false,
          estimatedVramMiB: 22_880,
          preferredAccountId: "api-calderon-local",
        },
        candidates: [{ providerId: "api", accountId: "api-calderon-local", modelId: "medgemma" }],
        timeoutMs: 2_000,
      });
      assert.equal(medLease.hostId, "calderon");
      assert.equal(medLease.gpuIds.length, 1, `Expected 1-GPU MoE placement for medgemma, got ${JSON.stringify(medLease.gpuIds)}`);

      // With medgemma holding 1 GPU, qwen4 (20,832 MiB) must co-host immediately on the remaining free GPU
      const qwenLease = await coordinator.acquireLease({
        runId: "r-moe-1",
        dispatchId: "d-qwen",
        epoch: 1,
        hint: {
          canonicalModelId: qwenEntry?.canonicalId ?? "qwen4",
          requiresVisionInputs: false,
          estimatedVramMiB: 20_832,
          preferredAccountId: "api-calderon-local",
        },
        candidates: [{ providerId: "api", accountId: "api-calderon-local", modelId: "qwen4" }],
        timeoutMs: 2_000,
      });
      assert.equal(qwenLease.hostId, "calderon");
      assert.equal(qwenLease.gpuIds.length, 1);
      assert.notEqual(qwenLease.gpuIds[0], medLease.gpuIds[0], "qwen4 must co-host on the other free 4090 GPU");

      await qwenLease.release("ok");
      await medLease.release("ok");
    } finally {
      coordinator?.close();
      poller.stop();
      await apiHost.close();
      await new Promise<void>((resolve) => meshServer.close(() => resolve()));
    }
  });

  it("F5/F8 regression: saturated Calderon (23500/24564 MiB, 72C) overflows to R15A22E08, never spills onto <1536 MiB GPUs while R15A22E08 is busy, and preserves idle --fit on oversized placement", async () => {
    assert.equal(VRAM_SAFETY_MARGIN_MIB, 1536);
    const breaker = new HostCircuitBreakerRegistry();
    let calderonGpus = [
      { index: 0, name: "RTX 4090", memoryUsedMiB: 23_500, memoryTotalMiB: 24_564, utilizationPct: 92, temperatureC: 72 },
      { index: 1, name: "RTX 4090", memoryUsedMiB: 23_500, memoryTotalMiB: 24_564, utilizationPct: 92, temperatureC: 72 },
    ];
    let peerOnline = true;
    const poller = new BoundedFleetPoller({
      breakerRegistry: breaker,
      getLocalHardware: async () => ({
        hostname: "calderon",
        platform: "linux",
        arch: "x64",
        cpuCount: 16,
        totalMemoryMiB: 64_000,
        freeMemoryMiB: 48_000,
        gpus: calderonGpus,
        sampledAt: Date.now(),
        telemetryAgeMs: 0,
      }),
      listRegisteredMeshPeers: () => [
        { accountId: "api-mesh-r15a22e08", hostId: "r15a22e08", hostname: "R15A22E08", origin: "http://127.0.0.1:19999" },
      ],
      probe: async () =>
        peerOnline
          ? {
              status: 200,
              headers: { "x-ancilla-telemetry-age-ms": "100" },
              body: JSON.stringify({
                ok: true,
                hostname: "R15A22E08",
                models: ["qwen4", "cellgemma"],
                hardware: {
                  hostname: "R15A22E08",
                  totalMemoryMiB: 32_000,
                  gpus: [{ index: 0, name: "RTX 5070", memoryUsedMiB: 512, memoryTotalMiB: 12_288, utilizationPct: 4, temperatureC: 48 }],
                },
              }),
            }
          : null,
    });
    await poller.pollNow({ forceRefresh: true });

    const buildCatalog = (): OrchestratorCatalogSnapshot => ({
      models: [
        makeCatalogEntry({ accountId: "api-calderon-local", modelId: "qwen4", canonicalId: "unsloth/qwen4-35b-a3b-gguf", locality: "local", parallelSlots: 4, estimatedVramMiB: 20_832, hasVision: true }),
        makeCatalogEntry({ accountId: "api-calderon-local", modelId: "cellgemma", canonicalId: "google/cellgemma-e4b", locality: "local", parallelSlots: 2, estimatedVramMiB: 14_688, hasVision: false }),
        makeCatalogEntry({ accountId: "api-calderon-local", modelId: "huge54g", canonicalId: "unsloth/huge-54g-gguf", locality: "local", parallelSlots: 2, estimatedVramMiB: 58_000, hasVision: false }),
        makeCatalogEntry({ accountId: "api-mesh-r15a22e08", modelId: "qwen4", canonicalId: "unsloth/qwen4-35b-a3b-gguf", locality: "tailnet", parallelSlots: 2, estimatedVramMiB: 10_592, hasVision: true }),
        makeCatalogEntry({ accountId: "api-mesh-r15a22e08", modelId: "cellgemma", canonicalId: "google/cellgemma-e4b", locality: "tailnet", parallelSlots: 2, estimatedVramMiB: 8_544, hasVision: false }),
      ],
      presets: [],
      hardware: poller.getClusterHardwareInfo(),
      updatedAt: Date.now(),
    });

    const coordinator = new ServerPlacementCoordinator({
      getCatalog: async () => buildCatalog(),
      getCachedCatalog: () => buildCatalog(),
      fleetPoller: poller,
      breakerRegistry: breaker,
      leaseTtlMs: 5_000,
    });

    try {
      // 1) Both Calderon GPUs at 23500/24564 (1064 MiB free < 1536 safety margin): qwen4 overflows to R15A22E08 (11776 >= 10592 MiB).
      const qwenLease = await coordinator.acquireLease({
        runId: "r-vram-sat",
        dispatchId: "d1",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-calderon-local" },
        candidates: [{ providerId: "api", accountId: "api-calderon-local", modelId: "qwen4" }],
        timeoutMs: 2_000,
      });
      assert.equal(qwenLease.hostId, "r15a22e08", "Saturated Calderon must overflow qwen4 to R15A22E08");

      // 2) While R15A22E08 is temporarily busy holding qwen4 (10592 MiB), cellgemma (8544 MiB) must NOT spill onto saturated Calderon.
      const immediate = await coordinator.tryAcquireLease({
        runId: "r-vram-sat",
        dispatchId: "d2",
        epoch: 1,
        hint: { canonicalModelId: "google/cellgemma-e4b", requiresVisionInputs: false, estimatedVramMiB: 14_688, preferredAccountId: "api-calderon-local" },
        candidates: [{ providerId: "api", accountId: "api-calderon-local", modelId: "cellgemma" }],
        timeoutMs: 1_000,
      });
      assert.equal(immediate, null, "Must not spill onto saturated Calderon while R15A22E08 is busy");

      let resolved = false;
      const queuedCell = coordinator
        .acquireLease({
          runId: "r-vram-sat",
          dispatchId: "d2b",
          epoch: 1,
          hint: { canonicalModelId: "google/cellgemma-e4b", requiresVisionInputs: false, estimatedVramMiB: 14_688, preferredAccountId: "api-calderon-local" },
          candidates: [{ providerId: "api", accountId: "api-calderon-local", modelId: "cellgemma" }],
          timeoutMs: 2_000,
        })
        .then((l) => {
          resolved = true;
          return l;
        });

      await new Promise((r) => setTimeout(r, 40));
      assert.equal(resolved, false, "cellgemma must wait for R15A22E08 rather than spilling onto saturated Calderon");
      await qwenLease.release("ok");
      const cellLease = await queuedCell;
      assert.equal(cellLease.hostId, "r15a22e08", "Queued cellgemma must land on R15A22E08 after qwen4 releases");
      await cellLease.release("ok");

      // 3) Even single-host oversized placement is denied while GPUs are below 1536 MiB safety margin.
      const hugeSaturated = await coordinator.tryAcquireLease({
        runId: "r-vram-sat",
        dispatchId: "d3",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/huge-54g-gguf", requiresVisionInputs: false, estimatedVramMiB: 58_000, preferredAccountId: "api-calderon-local" },
        candidates: [{ providerId: "api", accountId: "api-calderon-local", modelId: "huge54g" }],
        timeoutMs: 1_000,
      });
      assert.equal(hugeSaturated, null, "GPUs below 1536 MiB free must never be selected for new model placement");

      // 4) Once Calderon is idle (24052 MiB free/GPU >= 1536), single-host --fit on oversized huge54g succeeds across [0, 1].
      calderonGpus = [
        { index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 5, temperatureC: 42 },
        { index: 1, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 4, temperatureC: 41 },
      ];
      await poller.pollNow({ forceRefresh: true });
      const hugeIdle = await coordinator.acquireLease({
        runId: "r-vram-sat",
        dispatchId: "d4",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/huge-54g-gguf", requiresVisionInputs: false, estimatedVramMiB: 58_000, preferredAccountId: "api-calderon-local" },
        candidates: [{ providerId: "api", accountId: "api-calderon-local", modelId: "huge54g" }],
        timeoutMs: 2_000,
      });
      assert.equal(hugeIdle.hostId, "calderon");
      assert.deepEqual(hugeIdle.gpuIds, [0, 1]);
      await hugeIdle.release("ok");
    } finally {
      coordinator.close();
      poller.stop();
    }
  });

  it("Tier 5 G1: clears halfOpenProbeInFlight when a half-open lease is released as cancelled or expires via TTL", async () => {
    let fakeNow = 100_000;
    const breaker = new HostCircuitBreakerRegistry({ cooldownMs: 5_000, now: () => fakeNow });
    const poller = new BoundedFleetPoller({
      breakerRegistry: breaker,
      now: () => fakeNow,
      getLocalHardware: async () => ({
        hostname: "calderon",
        platform: "linux",
        arch: "x64",
        cpuCount: 16,
        totalMemoryMiB: 64_000,
        freeMemoryMiB: 48_000,
        gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 23_500, memoryTotalMiB: 24_564, utilizationPct: 90, temperatureC: 70 }],
        sampledAt: fakeNow,
        telemetryAgeMs: 0,
      }),
      listRegisteredMeshPeers: () => [
        { accountId: "api-mesh-r15a22e08", hostId: "r15a22e08", hostname: "R15A22E08", origin: "http://127.0.0.1:19999" },
      ],
      probe: async () => ({
        status: 200,
        headers: { "x-ancilla-telemetry-age-ms": "100" },
        body: JSON.stringify({
          ok: true,
          hostname: "R15A22E08",
          models: ["qwen4"],
          hardware: {
            hostname: "R15A22E08",
            totalMemoryMiB: 32_000,
            gpus: [{ index: 0, name: "RTX 5070", memoryUsedMiB: 512, memoryTotalMiB: 12_288, utilizationPct: 5, temperatureC: 45 }],
          },
        }),
      }),
    });
    await poller.pollNow({ forceRefresh: true });

    const catalog: OrchestratorCatalogSnapshot = {
      models: [
        makeCatalogEntry({ accountId: "api-mesh-r15a22e08", modelId: "qwen4", canonicalId: "unsloth/qwen4-35b-a3b-gguf", locality: "tailnet", parallelSlots: 2, estimatedVramMiB: 10_592 }),
      ],
      presets: [],
      hardware: poller.getClusterHardwareInfo(),
      updatedAt: fakeNow,
    };

    const coordinator = new ServerPlacementCoordinator({
      getCatalog: async () => catalog,
      getCachedCatalog: () => catalog,
      fleetPoller: poller,
      breakerRegistry: breaker,
      leaseTtlMs: 5_000,
      now: () => fakeNow,
    });

    try {
      // 1) Trip host-down -> advance past cooldown -> half-open -> acquire -> release("cancelled")
      breaker.recordFailure("r15a22e08", "host-down", "down");
      fakeNow += 5_001;
      assert.equal(breaker.getStatus("r15a22e08").state, "half-open");

      const probeCancel = await coordinator.acquireLease({
        runId: "r-g1",
        dispatchId: "d1",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 10_592, preferredAccountId: "api-mesh-r15a22e08" },
        candidates: [{ providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4" }],
        timeoutMs: 2_000,
      });
      assert.equal(breaker.canAttempt("r15a22e08"), false, "Half-open probe must hold single-flight lock while active");
      await probeCancel.release("cancelled");
      assert.equal(breaker.canAttempt("r15a22e08"), true, "Cancelled half-open lease must release halfOpenProbeInFlight");

      // 2) Acquire again in half-open -> let lease expire via leaseTtlMs -> verify swept & probe unlocked
      const probeExpire = await coordinator.acquireLease({
        runId: "r-g1",
        dispatchId: "d2",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 10_592, preferredAccountId: "api-mesh-r15a22e08" },
        candidates: [{ providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4" }],
        timeoutMs: 2_000,
      });
      assert.equal(breaker.canAttempt("r15a22e08"), false);
      fakeNow += 5_001;
      assert.equal(coordinator.activeLeaseCount(), 0, "Expired lease must be swept");
      assert.equal(breaker.canAttempt("r15a22e08"), true, "Expired half-open lease must release halfOpenProbeInFlight");

      const recoveryProbe = await coordinator.acquireLease({
        runId: "r-g1",
        dispatchId: "d3",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 10_592, preferredAccountId: "api-mesh-r15a22e08" },
        candidates: [{ providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4" }],
        timeoutMs: 2_000,
      });
      await recoveryProbe.release("ok");
      assert.equal(breaker.getStatus("r15a22e08").state, "closed");
      void probeExpire;
    } finally {
      coordinator.close();
      poller.stop();
    }
  });

  it("Tier 5 G5: Case A cold-start localRuntime shares pending load up to parallelSlots on 1 GPU and 2 GPUs and blocks 5th / 2nd-vision slot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ancilla-m5-g5-"));
    try {
      writeLocalRuntimeConfig(dir, { ...DEFAULT_LOCAL_RUNTIME_CONFIG, enabled: true, cohostPolicy: "auto" });
      let gpus = [
        { index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 4, temperatureC: 42 },
      ];
      const rt = new LocalRuntimeManager({
        dataDir: dir,
        exec: async (file) => {
          if (file === "nvidia-smi") {
            return {
              stdout: gpus
                .map((g) => `${g.index}, ${g.name}, ${g.memoryUsedMiB}, ${g.memoryTotalMiB}, ${g.utilizationPct}, ${g.temperatureC}, 40.0`)
                .join("\n"),
              stderr: "",
            };
          }
          throw new Error("no tailscale");
        },
      });
      const breaker = new HostCircuitBreakerRegistry();
      const poller = new BoundedFleetPoller({
        breakerRegistry: breaker,
        listRegisteredMeshPeers: () => [],
        getLocalHardware: async () => ({
          hostname: "calderon",
          platform: "linux",
          arch: "x64",
          cpuCount: 16,
          totalMemoryMiB: 64_000,
          freeMemoryMiB: 48_000,
          gpus,
          sampledAt: Date.now(),
          telemetryAgeMs: 0,
        }),
      });
      await poller.pollNow({ forceRefresh: true });

      const catalog: OrchestratorCatalogSnapshot = {
        models: [
          makeCatalogEntry({
            accountId: "api-mesh-local",
            modelId: "qwen4",
            canonicalId: "unsloth/qwen4-35b-a3b-gguf",
            locality: "local",
            parallelSlots: 4,
            estimatedVramMiB: 20_832,
            hasVision: true,
          }),
        ],
        presets: [],
        hardware: poller.getClusterHardwareInfo(),
        updatedAt: Date.now(),
      };

      const coordinator = new ServerPlacementCoordinator({
        getCatalog: async () => catalog,
        getCachedCatalog: () => catalog,
        localRuntime: rt,
        fleetPoller: poller,
        breakerRegistry: breaker,
      });

      try {
        // 1) 1x 24 GiB GPU: 4 concurrent text leases share GPU [0] (first scale-out, 2..4 shared-pending-load), 5th returns null.
        const l1 = await coordinator.tryAcquireLease({
          runId: "r-g5-1gpu",
          dispatchId: "d1",
          epoch: 1,
          hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-mesh-local" },
          candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
          timeoutMs: 1_000,
        });
        assert.ok(l1);
        assert.deepEqual(l1.gpuIds, [0]);

        const l2 = await coordinator.tryAcquireLease({
          runId: "r-g5-1gpu",
          dispatchId: "d2",
          epoch: 1,
          hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-mesh-local" },
          candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
          timeoutMs: 1_000,
        });
        assert.ok(l2, "2nd concurrent cold-start slot must share GPU [0]");
        assert.deepEqual(l2.gpuIds, [0]);
        assert.match(l2.placementReason ?? "", /shared-pending-load/);

        const l3 = await coordinator.tryAcquireLease({
          runId: "r-g5-1gpu",
          dispatchId: "d3",
          epoch: 1,
          hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-mesh-local" },
          candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
          timeoutMs: 1_000,
        });
        const l4 = await coordinator.tryAcquireLease({
          runId: "r-g5-1gpu",
          dispatchId: "d4",
          epoch: 1,
          hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-mesh-local" },
          candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
          timeoutMs: 1_000,
        });
        assert.ok(l3 && l4);
        assert.deepEqual(l3.gpuIds, [0]);
        assert.deepEqual(l4.gpuIds, [0]);

        const l5 = await coordinator.tryAcquireLease({
          runId: "r-g5-1gpu",
          dispatchId: "d5",
          epoch: 1,
          hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-mesh-local" },
          candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
          timeoutMs: 1_000,
        });
        assert.equal(l5, null, "5th concurrent lease exceeds parallelSlots=4 on 1 GPU and must return null");

        // Release l4 so 3/4 text slots remain, then verify vision request is still rejected on 1 GPU (exclusive vision slot).
        await l4.release("ok");
        const vBlocked = await coordinator.tryAcquireLease({
          runId: "r-g5-1gpu",
          dispatchId: "d-vis",
          epoch: 1,
          hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: true, estimatedVramMiB: 20_832, preferredAccountId: "api-mesh-local" },
          candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
          timeoutMs: 1_000,
        });
        assert.equal(vBlocked, null, "Vision request must not share an active pending text group on 1 GPU");
        await l1.release("ok");
        await l2.release("ok");
        await l3.release("ok");

        // Vision lease blocks concurrent text and 2nd vision lease on 1 GPU.
        const v1 = await coordinator.tryAcquireLease({
          runId: "r-g5-1gpu-vis",
          dispatchId: "v1",
          epoch: 1,
          hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: true, estimatedVramMiB: 20_832, preferredAccountId: "api-mesh-local" },
          candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
          timeoutMs: 1_000,
        });
        assert.ok(v1);
        const v2 = await coordinator.tryAcquireLease({
          runId: "r-g5-1gpu-vis",
          dispatchId: "v2",
          epoch: 1,
          hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: true, estimatedVramMiB: 20_832, preferredAccountId: "api-mesh-local" },
          candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
          timeoutMs: 1_000,
        });
        assert.equal(v2, null, "2nd concurrent vision lease must be rejected on 1 GPU");
        await v1.release("ok");

        // 2) 2x 24 GiB GPUs: 2 concurrent text leases share GPU [0] rather than spawning duplicate on GPU [1].
        gpus = [
          { index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 4, temperatureC: 42 },
          { index: 1, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 4, temperatureC: 41 },
        ];
        await poller.pollNow({ forceRefresh: true });

        const g2a = await coordinator.tryAcquireLease({
          runId: "r-g5-2gpu",
          dispatchId: "d1",
          epoch: 1,
          hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-mesh-local" },
          candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
          timeoutMs: 1_000,
        });
        const g2b = await coordinator.tryAcquireLease({
          runId: "r-g5-2gpu",
          dispatchId: "d2",
          epoch: 1,
          hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-mesh-local" },
          candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
          timeoutMs: 1_000,
        });
        assert.ok(g2a && g2b);
        assert.deepEqual(g2a.gpuIds, g2b.gpuIds, "2x 24 GiB GPUs must share pending load on the same GPU before scale-out");
        assert.match(g2b.placementReason ?? "", /shared-pending-load/);
        await g2a.release("ok");
        await g2b.release("ok");
      } finally {
        coordinator.close();
        poller.stop();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("Tier 5 G7: open breaker keyed by os.hostname() slug blocks local placement even when hosts[] is empty before first poll", async () => {
    const localSlug =
      hostname()
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 48) || "local";
    const breaker = new HostCircuitBreakerRegistry();
    breaker.recordFailure(localSlug, "host-down", "tripped before first poll");
    breaker.recordFailure(localSlug, "host-down", "tripped before first poll");

    const fakePoller = {
      getClusterHardwareInfo: () => ({
        gpuCount: 1,
        totalGpuVramMiB: 24_564,
        gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 4, temperatureC: 42 }],
        hosts: [],
      }),
      pollPeer: async () => null,
    } as unknown as BoundedFleetPoller;

    const catalog: OrchestratorCatalogSnapshot = {
      models: [
        makeCatalogEntry({ accountId: "api-mesh-local", modelId: "qwen4", canonicalId: "unsloth/qwen4-35b-a3b-gguf", locality: "local", parallelSlots: 4, estimatedVramMiB: 20_832 }),
      ],
      presets: [],
      hardware: fakePoller.getClusterHardwareInfo(),
      updatedAt: Date.now(),
    };

    const coordinator = new ServerPlacementCoordinator({
      getCatalog: async () => catalog,
      getCachedCatalog: () => catalog,
      fleetPoller: fakePoller,
      breakerRegistry: breaker,
    });

    try {
      await assert.rejects(
        () =>
          coordinator.acquireLease({
            runId: "r-g7",
            dispatchId: "d1",
            epoch: 1,
            hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-mesh-local" },
            candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
            timeoutMs: 1_000,
          }),
        /No eligible healthy hosts available/,
      );
    } finally {
      coordinator.close();
    }
  });

  it("Tier 5 G8: maybeRefreshStalePeers triggers pollPeer from sampledAt > 30s even when telemetryAgeMs is omitted", async () => {
    const fakeNow = 500_000;
    const breaker = new HostCircuitBreakerRegistry({ now: () => fakeNow });
    let peerPollCalls = 0;
    const fakePoller = {
      getClusterHardwareInfo: () => ({
        gpuCount: 1,
        totalGpuVramMiB: 24_564,
        gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 23_500, memoryTotalMiB: 24_564, utilizationPct: 90, temperatureC: 70 }],
        hosts: [
          {
            hostId: "calderon",
            hostname: "calderon",
            accountId: "api-mesh-local",
            locality: "local" as const,
            gpuCount: 1,
            totalGpuVramMiB: 24_564,
            gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 23_500, memoryTotalMiB: 24_564, utilizationPct: 90, temperatureC: 70 }],
            online: true,
            telemetryAgeMs: 0,
          },
          {
            hostId: "r15a22e08",
            hostname: "R15A22E08",
            accountId: "api-mesh-r15a22e08",
            locality: "tailnet" as const,
            gpuCount: 1,
            totalGpuVramMiB: 12_288,
            gpus: [{ index: 0, name: "RTX 5070", memoryUsedMiB: 512, memoryTotalMiB: 12_288, utilizationPct: 5, temperatureC: 45 }],
            online: true,
            sampledAt: fakeNow - 60_000,
          },
        ],
      }),
      pollPeer: async () => {
        peerPollCalls += 1;
        return null;
      },
    } as unknown as BoundedFleetPoller;

    const catalog: OrchestratorCatalogSnapshot = {
      models: [
        makeCatalogEntry({ accountId: "api-mesh-r15a22e08", modelId: "qwen4", canonicalId: "unsloth/qwen4-35b-a3b-gguf", locality: "tailnet", parallelSlots: 2, estimatedVramMiB: 10_592 }),
      ],
      presets: [],
      hardware: fakePoller.getClusterHardwareInfo(),
      updatedAt: fakeNow,
    };

    const coordinator = new ServerPlacementCoordinator({
      getCatalog: async () => catalog,
      getCachedCatalog: () => catalog,
      fleetPoller: fakePoller,
      breakerRegistry: breaker,
      listRegisteredPeers: () => [
        { accountId: "api-mesh-r15a22e08", hostId: "r15a22e08", hostname: "R15A22E08", origin: "http://127.0.0.1:19999" },
      ],
      now: () => fakeNow,
    });

    try {
      const lease = await coordinator.acquireLease({
        runId: "r-g8",
        dispatchId: "d1",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 10_592, preferredAccountId: "api-mesh-r15a22e08" },
        candidates: [{ providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4" }],
        timeoutMs: 1_000,
      });
      assert.equal(peerPollCalls, 1, "pollPeer must fire when sampledAt is > 30s old even if telemetryAgeMs is omitted");
      await lease.release("ok");
    } finally {
      coordinator.close();
    }
  });

  it("Tier 5 G10: Case A cold-to-starting slot accounting, bidirectional resident vision exclusion, and coldQ VRAM dedup", async () => {
    let gpus = [
      { index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 4, temperatureC: 42 },
    ];
    let runtimeInstances: ResidentInstanceSnapshot[] = [];
    const fakeRt = {
      enabled: true,
      getConfig: () => ({ ...DEFAULT_LOCAL_RUNTIME_CONFIG, enabled: true, cohostPolicy: "auto" as const }),
      listInstances: () => runtimeInstances,
      listMatchingResidentInstances: (modelId?: string | null, opts?: { minContextLength?: number; includeStarting?: boolean }) => {
        const allowed = opts?.includeStarting ? new Set(["ready", "starting"]) : new Set(["ready"]);
        const norm = (modelId ?? "").trim().toLowerCase();
        return runtimeInstances.filter((inst) => {
          if (!allowed.has(inst.status)) return false;
          if (opts?.minContextLength && inst.contextLength < opts.minContextLength) return false;
          if (!norm) return true;
          return (
            inst.modelId.toLowerCase() === norm ||
            inst.canonicalId.toLowerCase() === norm ||
            inst.aliases.some((a) => a.toLowerCase() === norm)
          );
        });
      },
    } as unknown as LocalRuntimeManager;

    const breaker = new HostCircuitBreakerRegistry();
    const fakePoller = {
      getClusterHardwareInfo: () => ({
        gpuCount: 1,
        totalGpuVramMiB: 24_564,
        gpus,
        hosts: [
          {
            hostId: "calderon",
            hostname: "calderon",
            accountId: "api-mesh-local",
            locality: "local" as const,
            gpuCount: 1,
            totalGpuVramMiB: 24_564,
            gpus,
            online: true,
            telemetryAgeMs: 0,
          },
        ],
      }),
      pollPeer: async () => null,
    } as unknown as BoundedFleetPoller;

    const catalog: OrchestratorCatalogSnapshot = {
      models: [
        makeCatalogEntry({
          accountId: "api-mesh-local",
          modelId: "qwen4",
          canonicalId: "unsloth/qwen4-35b-a3b-gguf",
          locality: "local",
          parallelSlots: 2,
          estimatedVramMiB: 20_832,
          hasVision: true,
        }),
        makeCatalogEntry({
          accountId: "api-mesh-local",
          modelId: "helper",
          canonicalId: "qwen/helper-3b-gguf",
          locality: "local",
          parallelSlots: 2,
          estimatedVramMiB: 3_000,
          hasVision: false,
        }),
      ],
      presets: [],
      hardware: fakePoller.getClusterHardwareInfo(),
      updatedAt: Date.now(),
    };

    const coordinator = new ServerPlacementCoordinator({
      getCatalog: async () => catalog,
      getCachedCatalog: () => catalog,
      localRuntime: fakeRt,
      fleetPoller: fakePoller,
      breakerRegistry: breaker,
    });

    try {
      // (a) Cold-start -> starting transition must not oversubscribe parallelSlots=2.
      const l1 = await coordinator.tryAcquireLease({
        runId: "r-g10a",
        dispatchId: "d1",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-mesh-local" },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
        timeoutMs: 1_000,
      });
      const l2 = await coordinator.tryAcquireLease({
        runId: "r-g10a",
        dispatchId: "d2",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-mesh-local" },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
        timeoutMs: 1_000,
      });
      assert.ok(l1 && l2);
      runtimeInstances = [
        {
          instanceId: "qwen4@65536@gpu:0",
          modelId: "qwen4",
          canonicalId: "unsloth/qwen4-35b-a3b-gguf",
          aliases: ["qwen4"],
          backend: "llama.cpp",
          port: 19001,
          pid: 1234,
          gpuIds: [0],
          contextLength: 65536,
          parallelSlots: 2,
          estimatedVramMiB: 20_832,
          status: "starting",
          startedAt: Date.now(),
          lastUsedAt: Date.now(),
          activeRequests: 1,
          logTail: [],
        },
      ];
      const l3 = await coordinator.tryAcquireLease({
        runId: "r-g10a",
        dispatchId: "d3",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-mesh-local" },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
        timeoutMs: 1_000,
      });
      assert.equal(l3, null, "3rd concurrent lease must be rejected when 2 cold leases and a starting instance fill parallelSlots=2");
      await l1.release("ok");
      await l2.release("ok");

      // Also verify starting instance with activeRequests: 0 + 1 unassigned cold lease accounts for 1/2 slots.
      runtimeInstances = [];
      const l0 = await coordinator.tryAcquireLease({
        runId: "r-g10a-0",
        dispatchId: "l0",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-mesh-local" },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
        timeoutMs: 1_000,
      });
      assert.ok(l0);
      runtimeInstances = [
        {
          instanceId: "qwen4@65536@gpu:0",
          modelId: "qwen4",
          canonicalId: "unsloth/qwen4-35b-a3b-gguf",
          aliases: ["qwen4"],
          backend: "llama.cpp",
          port: 19001,
          pid: 1234,
          gpuIds: [0],
          contextLength: 65536,
          parallelSlots: 2,
          estimatedVramMiB: 20_832,
          status: "starting",
          startedAt: Date.now(),
          lastUsedAt: Date.now(),
          activeRequests: 0,
          logTail: [],
        },
      ];
      const c1 = await coordinator.tryAcquireLease({
        runId: "r-g10a-0",
        dispatchId: "c1",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-mesh-local" },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
        timeoutMs: 1_000,
      });
      assert.ok(c1);
      const c2 = await coordinator.tryAcquireLease({
        runId: "r-g10a-0",
        dispatchId: "c2",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-mesh-local" },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
        timeoutMs: 1_000,
      });
      assert.equal(c2, null, "1 unassigned cold lease + 1 resident lease on starting(activeRequests=0) fills parallelSlots=2");
      await l0.release("ok");
      await c1.release("ok");

      // (b) Bidirectional vision exclusion on resident ready instance (GPU 0 holds loaded qwen4 weights).
      gpus = [
        { index: 0, name: "RTX 4090", memoryUsedMiB: 18_000, memoryTotalMiB: 24_564, utilizationPct: 12, temperatureC: 50 },
      ];
      runtimeInstances = [
        {
          ...runtimeInstances[0]!,
          status: "ready",
          activeRequests: 0,
        },
      ];
      const v1 = await coordinator.tryAcquireLease({
        runId: "r-g10b",
        dispatchId: "v1",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: true, estimatedVramMiB: 20_832, preferredAccountId: "api-mesh-local" },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
        timeoutMs: 1_000,
      });
      assert.ok(v1);
      assert.match(v1.placementReason ?? "", /resident-slot/);

      const tDuringVis = await coordinator.tryAcquireLease({
        runId: "r-g10b",
        dispatchId: "t-during-vis",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-mesh-local" },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
        timeoutMs: 1_000,
      });
      assert.equal(tDuringVis, null, "Active vision lease on resident instance must block concurrent text lease");
      await v1.release("ok");

      const t1 = await coordinator.tryAcquireLease({
        runId: "r-g10b",
        dispatchId: "t1",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-mesh-local" },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
        timeoutMs: 1_000,
      });
      assert.ok(t1);
      const vDuringText = await coordinator.tryAcquireLease({
        runId: "r-g10b",
        dispatchId: "v-during-text",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: true, estimatedVramMiB: 20_832, preferredAccountId: "api-mesh-local" },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
        timeoutMs: 1_000,
      });
      assert.equal(vDuringText, null, "Active text lease on resident instance must block concurrent vision lease");
      await t1.release("ok");

      // (c) coldQ coexisting with ready runtime instance on GPU 0 must not double-count VRAM in syntheticExtra.
      runtimeInstances = [];
      gpus = [
        { index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 4, temperatureC: 42 },
      ];
      const coldQ = await coordinator.tryAcquireLease({
        runId: "r-g10c",
        dispatchId: "cold-q",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 20_832, preferredAccountId: "api-mesh-local" },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
        timeoutMs: 1_000,
      });
      assert.ok(coldQ);
      assert.deepEqual(coldQ.gpuIds, [0]);

      gpus = [
        { index: 0, name: "RTX 4090", memoryUsedMiB: 18_000, memoryTotalMiB: 24_564, utilizationPct: 40, temperatureC: 58 },
      ];
      runtimeInstances = [
        {
          instanceId: "qwen4@65536@gpu:0",
          modelId: "qwen4",
          canonicalId: "unsloth/qwen4-35b-a3b-gguf",
          aliases: ["qwen4"],
          backend: "llama.cpp",
          port: 19001,
          pid: 1234,
          gpuIds: [0],
          contextLength: 65536,
          parallelSlots: 2,
          estimatedVramMiB: 20_832,
          status: "ready",
          startedAt: Date.now(),
          lastUsedAt: Date.now(),
          activeRequests: 1,
          logTail: [],
        },
      ];
      const helperLease = await coordinator.tryAcquireLease({
        runId: "r-g10c",
        dispatchId: "helper-1",
        epoch: 1,
        hint: { canonicalModelId: "qwen/helper-3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 3_000, preferredAccountId: "api-mesh-local" },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "helper" }],
        timeoutMs: 1_000,
      });
      assert.ok(helperLease, "helper (3000 + 1536 MiB <= 6564 MiB free) must not be blocked by phantom coldQ VRAM double-count");
      assert.deepEqual(helperLease.gpuIds, [0]);
      await helperLease.release("ok");
      await coldQ.release("ok");
    } finally {
      coordinator.close();
    }
  });

  it("Tier 5 Reviewer Note 1: breakerHostId uses hostTelemetry.hostId consistently across acquire, half-open probe, release, and sweep", async () => {
    let fakeNow = 200_000;
    const breaker = new HostCircuitBreakerRegistry({ cooldownMs: 5_000, now: () => fakeNow });
    let includeLocalHost = false;
    const fakePoller = {
      getClusterHardwareInfo: () => ({
        gpuCount: 1,
        totalGpuVramMiB: 24_564,
        gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 4, temperatureC: 42 }],
        hosts: includeLocalHost
          ? [
              {
                hostId: "custom-calderon-node",
                hostname: "custom-calderon-node",
                accountId: "api-mesh-local",
                locality: "local" as const,
                gpuCount: 1,
                totalGpuVramMiB: 24_564,
                gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 4, temperatureC: 42 }],
                online: true,
                telemetryAgeMs: 0,
              },
            ]
          : [],
      }),
      pollPeer: async () => null,
    } as unknown as BoundedFleetPoller;

    const catalog: OrchestratorCatalogSnapshot = {
      models: [
        makeCatalogEntry({ accountId: "api-mesh-local", modelId: "qwen4", canonicalId: "unsloth/qwen4-35b-a3b-gguf", locality: "local", parallelSlots: 2, estimatedVramMiB: 10_592 }),
      ],
      presets: [],
      hardware: fakePoller.getClusterHardwareInfo(),
      updatedAt: fakeNow,
    };

    const coordinator = new ServerPlacementCoordinator({
      getCatalog: async () => catalog,
      getCachedCatalog: () => catalog,
      fleetPoller: fakePoller,
      breakerRegistry: breaker,
      leaseTtlMs: 5_000,
      now: () => fakeNow,
    });

    try {
      breaker.recordFailure("custom-calderon-node", "host-down", "down");
      fakeNow += 5_001;
      assert.equal(breaker.getStatus("custom-calderon-node").state, "half-open");

      // Simulate getClusterHardwareInfo returning empty hosts during initial buildPool, then populated in loop.
      let calls = 0;
      fakePoller.getClusterHardwareInfo = () => {
        calls += 1;
        includeLocalHost = calls > 1;
        return {
          gpuCount: 1,
          totalGpuVramMiB: 24_564,
          gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 4, temperatureC: 42 }],
          hosts: includeLocalHost
            ? [
                {
                  hostId: "custom-calderon-node",
                  hostname: "custom-calderon-node",
                  accountId: "api-mesh-local",
                  locality: "local" as const,
                  gpuCount: 1,
                  totalGpuVramMiB: 24_564,
                  gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24_564, utilizationPct: 4, temperatureC: 42 }],
                  online: true,
                  telemetryAgeMs: 0,
                },
              ]
            : [],
        };
      };

      const probe = await coordinator.acquireLease({
        runId: "r-note1",
        dispatchId: "d1",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 10_592, preferredAccountId: "api-mesh-local" },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
        timeoutMs: 1_000,
      });
      assert.equal(breaker.canAttempt("custom-calderon-node"), false, "halfOpenProbeInFlight must be keyed by hostTelemetry.hostId");
      await probe.release("cancelled");
      assert.equal(breaker.canAttempt("custom-calderon-node"), true, "release('cancelled') must clear halfOpenProbeInFlight for hostTelemetry.hostId");

      const probe2 = await coordinator.acquireLease({
        runId: "r-note1",
        dispatchId: "d2",
        epoch: 1,
        hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 10_592, preferredAccountId: "api-mesh-local" },
        candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
        timeoutMs: 1_000,
      });
      await probe2.release("ok");
      assert.equal(breaker.getStatus("custom-calderon-node").state, "closed");
    } finally {
      coordinator.close();
    }
  });

  it("unmanaged external local-locality APIs use isolated slot-only placement while managed and mesh hosts enforce GPU VRAM & thermal ceilings", async () => {
    const fakeNow = 300_000;
    const breaker = new HostCircuitBreakerRegistry({ cooldownMs: 60_000, now: () => fakeNow });
    let localTempC = 85;
    let localRefreshCalls = 0;

    const makeHardware = (): ReturnType<BoundedFleetPoller["getClusterHardwareInfo"]> => ({
      gpuCount: 1,
      totalGpuVramMiB: 24_564,
      gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 23_639, memoryTotalMiB: 24_564, utilizationPct: 45, temperatureC: localTempC }],
      hosts: [
        {
          hostId: "calderon",
          hostname: "calderon",
          accountId: "api-mesh-local",
          locality: "local",
          gpuCount: 1,
          totalGpuVramMiB: 24_564,
          gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 23_639, memoryTotalMiB: 24_564, utilizationPct: 45, temperatureC: localTempC }],
          online: true,
          telemetryAgeMs: 0,
        },
        {
          hostId: "r15a22e08",
          hostname: "r15a22e08",
          accountId: "api-mesh-r15a22e08",
          locality: "tailnet",
          gpuCount: 1,
          totalGpuVramMiB: 24_564,
          gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 23_639, memoryTotalMiB: 24_564, utilizationPct: 40, temperatureC: 85 }],
          online: true,
          telemetryAgeMs: 0,
        },
      ],
    });

    const fakePoller = {
      getClusterHardwareInfo: () => makeHardware(),
      refreshLocalHardware: async () => {
        localRefreshCalls += 1;
        return makeHardware();
      },
      pollPeer: async () => null,
    } as unknown as BoundedFleetPoller;

    const catalog: OrchestratorCatalogSnapshot = {
      models: [
        makeCatalogEntry({ accountId: "external-mock-api-1", modelId: "mock-ext-1", canonicalId: "mock/ext-1", locality: "local", parallelSlots: 1, estimatedVramMiB: 16_000 }),
        makeCatalogEntry({ accountId: "external-mock-api-2", modelId: "mock-ext-2", canonicalId: "mock/ext-2", locality: "local", parallelSlots: 2, estimatedVramMiB: 16_000 }),
        makeCatalogEntry({ accountId: "api-mesh-local", modelId: "qwen4", canonicalId: "unsloth/qwen4-35b-a3b-gguf", locality: "local", parallelSlots: 2, estimatedVramMiB: 12_000 }),
        makeCatalogEntry({ accountId: "api-calderon-local", modelId: "qwen4", canonicalId: "unsloth/qwen4-35b-a3b-gguf", locality: "local", parallelSlots: 2, estimatedVramMiB: 12_000 }),
        makeCatalogEntry({ accountId: "api-mesh-r15a22e08", modelId: "qwen4", canonicalId: "unsloth/qwen4-35b-a3b-gguf", locality: "tailnet", parallelSlots: 2, estimatedVramMiB: 12_000 }),
      ],
      presets: [],
      hardware: makeHardware(),
      updatedAt: fakeNow,
    };

    const fakeRt = {
      enabled: true,
      getConfig: () => ({ ...DEFAULT_LOCAL_RUNTIME_CONFIG, enabled: true, cohostPolicy: "auto" as const }),
      listInstances: () => [],
      listMatchingResidentInstances: () => [],
    } as unknown as LocalRuntimeManager;

    const coordinatorNoRuntime = new ServerPlacementCoordinator({
      getCatalog: async () => catalog,
      getCachedCatalog: () => catalog,
      fleetPoller: fakePoller,
      breakerRegistry: breaker,
      leaseTtlMs: 5_000,
      now: () => fakeNow,
    });
    const coordinatorWithRuntime = new ServerPlacementCoordinator({
      getCatalog: async () => catalog,
      getCachedCatalog: () => catalog,
      fleetPoller: fakePoller,
      breakerRegistry: breaker,
      localRuntime: fakeRt,
      leaseTtlMs: 5_000,
      now: () => fakeNow,
    });

    try {
      // (a1) Unmanaged external local-locality API succeeds immediately with slot-only even when GPU 0 is saturated (<1536 MiB free) and hot (85°C).
      const extLease1 = await coordinatorNoRuntime.tryAcquireLease({
        runId: "r-ext",
        dispatchId: "d-ext-1",
        epoch: 1,
        hint: { canonicalModelId: "mock/ext-1", requiresVisionInputs: false, estimatedVramMiB: 16_000, preferredAccountId: "external-mock-api-1" },
        candidates: [{ providerId: "api", accountId: "external-mock-api-1", modelId: "mock-ext-1" }],
        timeoutMs: 1_000,
      });
      assert.ok(extLease1, "unmanaged external 127.0.0.1 API must not stall on local GPU VRAM or temperature");
      assert.equal(extLease1.hostId, "external:external-mock-api-1");
      assert.deepEqual(extLease1.gpuIds, []);
      assert.ok(extLease1.placementReason?.includes("(slot-only)"), `expected slot-only reason, got ${extLease1.placementReason}`);
      assert.equal(localRefreshCalls, 0, "unmanaged external API must not trigger local nvidia-smi refresh");

      // (a2) parallelSlots concurrency limit still applies to the external API.
      const extBlockedBySlot = await coordinatorNoRuntime.tryAcquireLease({
        runId: "r-ext",
        dispatchId: "d-ext-2",
        epoch: 1,
        hint: { canonicalModelId: "mock/ext-1", requiresVisionInputs: false, estimatedVramMiB: 16_000, preferredAccountId: "external-mock-api-1" },
        candidates: [{ providerId: "api", accountId: "external-mock-api-1", modelId: "mock-ext-1" }],
        timeoutMs: 500,
      });
      assert.equal(extBlockedBySlot, null, "parallelSlots=1 must still gate concurrent leases on external:external-mock-api-1");

      // (a3) Circuit breaker for external API is isolated from calderon.
      await extLease1.release("host-down");
      assert.equal(breaker.canAttempt("external:external-mock-api-1"), false, "external host-down must trip external:<accountId> breaker");
      assert.equal(breaker.canAttempt("calderon"), true, "external host-down must not trip local calderon breaker");

      // Tripping calderon breaker must not block another unmanaged external API.
      breaker.recordFailure("calderon", "host-down", "local GPU wedged");
      assert.equal(breaker.canAttempt("calderon"), false);

      const extLease2 = await coordinatorWithRuntime.tryAcquireLease({
        runId: "r-ext-rt",
        dispatchId: "d-ext-3",
        epoch: 1,
        hint: { canonicalModelId: "mock/ext-2", requiresVisionInputs: false, estimatedVramMiB: 16_000, preferredAccountId: "external-mock-api-2" },
        candidates: [{ providerId: "api", accountId: "external-mock-api-2", modelId: "mock-ext-2" }],
        timeoutMs: 1_000,
      });
      assert.ok(extLease2, "unmanaged external API must stay schedulable when calderon breaker is open and localRuntime is enabled");
      assert.equal(extLease2.hostId, "external:external-mock-api-2");
      assert.deepEqual(extLease2.gpuIds, []);
      assert.ok(extLease2.placementReason?.includes("(slot-only)"), `expected slot-only reason, got ${extLease2.placementReason}`);
      await extLease2.release("ok");

      // (b) Managed local runtime (api-mesh-local), local mesh (api-calderon-local), and tailnet mesh (api-mesh-r15a22e08)
      // still enforce GPU thermal ceiling (85°C) and VRAM_SAFETY_MARGIN_MIB (925 < 1536 MiB).
      const cleanBreaker = new HostCircuitBreakerRegistry({ cooldownMs: 60_000, now: () => fakeNow });
      const meshCoordinator = new ServerPlacementCoordinator({
        getCatalog: async () => catalog,
        getCachedCatalog: () => catalog,
        fleetPoller: fakePoller,
        breakerRegistry: cleanBreaker,
        leaseTtlMs: 5_000,
        now: () => fakeNow,
      });
      const managedCoordinator = new ServerPlacementCoordinator({
        getCatalog: async () => catalog,
        getCachedCatalog: () => catalog,
        fleetPoller: fakePoller,
        breakerRegistry: cleanBreaker,
        localRuntime: fakeRt,
        leaseTtlMs: 5_000,
        now: () => fakeNow,
      });

      try {
        for (const temp of [85, 52]) {
          localTempC = temp;
          const localMeshRejected = await meshCoordinator.tryAcquireLease({
            runId: `r-mesh-${temp}`,
            dispatchId: `d-calderon-${temp}`,
            epoch: 1,
            hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 12_000, preferredAccountId: "api-calderon-local" },
            candidates: [{ providerId: "api", accountId: "api-calderon-local", modelId: "qwen4" }],
            timeoutMs: 500,
          });
          assert.equal(localMeshRejected, null, `api-calderon-local must reject saturated GPU 0 at ${temp}°C`);

          const managedRejected = await managedCoordinator.tryAcquireLease({
            runId: `r-rt-${temp}`,
            dispatchId: `d-rt-${temp}`,
            epoch: 1,
            hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 12_000, preferredAccountId: "api-mesh-local" },
            candidates: [{ providerId: "api", accountId: "api-mesh-local", modelId: "qwen4" }],
            timeoutMs: 500,
          });
          assert.equal(managedRejected, null, `managed api-mesh-local cold model must reject saturated GPU 0 at ${temp}°C`);
        }

        const tailnetRejected = await meshCoordinator.tryAcquireLease({
          runId: "r-tailnet",
          dispatchId: "d-tailnet",
          epoch: 1,
          hint: { canonicalModelId: "unsloth/qwen4-35b-a3b-gguf", requiresVisionInputs: false, estimatedVramMiB: 12_000, preferredAccountId: "api-mesh-r15a22e08" },
          candidates: [{ providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4" }],
          timeoutMs: 500,
        });
        assert.equal(tailnetRejected, null, "tailnet mesh api-mesh-r15a22e08 must still enforce hot/saturated GPU ceiling");
      } finally {
        meshCoordinator.close();
        managedCoordinator.close();
      }
    } finally {
      coordinatorNoRuntime.close();
      coordinatorWithRuntime.close();
    }
  });
});
