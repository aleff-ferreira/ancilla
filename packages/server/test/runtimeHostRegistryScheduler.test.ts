import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { RuntimeExecFn } from "../src/runtime/binary.js";
import {
  DEFAULT_LOCAL_RUNTIME_CONFIG,
  discoveredModelToFleetDetails,
  type DiscoveredLocalModel,
  writeLocalRuntimeConfig,
} from "../src/runtime/catalog.js";
import {
  HostRuntimeRegistry,
  isProcessAlive,
  matchesBackendCmdline,
  verifyBackendProcessIdentity,
} from "../src/runtime/hostRegistry.js";
import {
  LocalRuntimeManager,
  RuntimeBusyError,
  type LocalRuntimeSpawnerFn,
} from "../src/runtime/manager.js";
import { handleLocalRuntimeRoute } from "../src/runtime/routes.js";
import { AncillaServer } from "../src/server.js";

const origCudaVisible = process.env["CUDA_VISIBLE_DEVICES"];
delete process.env["CUDA_VISIBLE_DEVICES"];

const tempDirs: string[] = [];
after(async () => {
  if (origCudaVisible === undefined) delete process.env["CUDA_VISIBLE_DEVICES"];
  else process.env["CUDA_VISIBLE_DEVICES"] = origCudaVisible;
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

async function setupModelFixture(dir: string, opts?: { models?: Array<{ org: string; repo: string; alias: string; ctx: number; sizeBytes?: number }> }) {
  const hfHub = join(dir, "hf");
  const binDir = join(dir, "bin");
  await mkdir(hfHub, { recursive: true });
  await mkdir(binDir, { recursive: true });

  const fakeLlama = join(binDir, "llama-server");
  await writeFile(fakeLlama, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const models = opts?.models ?? [
    { org: "AtomicChat", repo: "Qwen4-35B-A3B-Uncensored-GGUF", alias: "qwen4-uncensored", ctx: 65536, sizeBytes: 18 * 1024 * 1024 },
    { org: "TestOrg", repo: "GLM-4-GGUF", alias: "glm-4", ctx: 32768, sizeBytes: 14 * 1024 * 1024 },
  ];

  const aliases = [];
  for (const m of models) {
    const snap = join(hfHub, `models--${m.org}--${m.repo}`, "snapshots", "rev-1");
    await mkdir(snap, { recursive: true });
    const hdr = buildSyntheticGgufV3([
      { key: "general.architecture", type: "string", value: "llama" },
      { key: "llama.context_length", type: "uint32", value: Math.max(m.ctx, 131072) },
    ]);
    await writeFile(join(snap, `${m.alias}-Q4_K_M.gguf`), Buffer.concat([hdr, Buffer.alloc(1024)]));
    aliases.push({
      name: m.alias,
      target: `${m.org}/${m.repo}`,
      loadSettings: { contextLength: m.ctx, parallelSlots: 2, kvCacheType: "q8_0" as const },
    });
  }

  return { hfHub, fakeLlama, aliases };
}

async function writeMockWorkerScript(dir: string, propsNCtx?: number | null): Promise<string> {
  const workerPath = join(dir, "mock-llama-worker.mjs");
  await writeFile(
    workerPath,
    `
import http from "node:http";
import fs from "node:fs";
const args = process.argv.slice(2);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const port = Number(val("--port") || "0");
const alias = val("--alias") || "model";
const keyFile = val("--api-key-file");
const expectedKey = keyFile ? fs.readFileSync(keyFile, "utf8").trim() : (process.env.ANCILLA_WORKER_API_KEY || "");
const propsCtx = ${propsNCtx !== undefined && propsNCtx !== null ? String(propsNCtx) : "Number(val('--ctx-size') || '65536')"};
const slots = Number(val("--parallel") || "2");
const srv = http.createServer((req, res) => {
  const u = new URL(req.url || "/", "http://127.0.0.1");
  if (u.pathname === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }
  if (expectedKey && req.headers["authorization"] !== "Bearer " + expectedKey) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "unauthorized" } }));
    return;
  }
  if (u.pathname === "/props") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ model_alias: alias, total_slots: slots, default_generation_settings: { n_ctx: propsCtx } }));
    return;
  }
  if (u.pathname.startsWith("/slots/")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => { srv.closeAllConnections?.(); srv.close(() => process.exit(0)); });
`,
  );
  return workerPath;
}

describe("M1: HostRuntimeRegistry, Split-Server Reuse/Eviction/Adoption, VRAM Attribution, --fit on, & FIFO Scheduler", () => {
  it("enforces 0o700/0o600 permissions, stale lockfile recovery, dead borrower pruning, automatic isolation, and kill identity safety", async () => {
    const dir = await makeTempDir("ancilla-hostreg-unit-");
    const regPath = join(dir, "state", "ancilla", "runtime-registry.json");

    // The live lease below may be 500 ms old, so the test holds the registry's clock: on the real one a runner that takes
    // longer than that to write the file finds it expired.
    const now = Date.now();
    const reg = new HostRuntimeRegistry({
      registryPath: regPath,
      staleLockAgeMs: 200,
      maxLeaseAgeMs: 500,
      now: () => now,
    });

    // 1. Atomic write creates 0o700 parent dir & 0o600 registry file.
    await reg.upsertInstance({
      instanceKey: "test/model@65536",
      pid: process.pid,
      ownerPid: process.pid,
      ownerPort: 8787,
      ownerDataDir: dir,
      port: 44123,
      backend: "llama.cpp",
      apiKey: "secret-loopback-key",
      modelId: "qwen4-uncensored",
      canonicalId: "test/model",
      aliases: ["qwen4-uncensored"],
      modelPath: "/models/qwen4.gguf",
      gpuIds: [0],
      requestedContextLength: 65536,
      effectiveContextLength: 65536,
      parallelSlots: 2,
      kvCacheType: "q8_0",
      estimatedVramMiB: 20_000,
      borrowers: [
        { borrowerPid: 999_999_991, leaseId: "dead-borrower", acquiredAt: now },
        { borrowerPid: process.pid, leaseId: "expired-lease", acquiredAt: now - 2_000 },
        { borrowerPid: process.pid, leaseId: "live-lease", acquiredAt: now },
      ],
      status: "ready",
      startedAt: now - 1000,
      lastUsedAt: now,
      lastHeartbeatAt: now,
      controlToken: "ctrl-tok-1",
    });

    if (process.platform !== "win32") {
      const dirMode = statSync(join(dir, "state", "ancilla")).mode & 0o777;
      const fileMode = statSync(regPath).mode & 0o777;
      assert.equal(dirMode, 0o700, "registry parent dir must be 0o700");
      assert.equal(fileMode, 0o600, "registry file must be 0o600");
    }

    // 2. Dead borrower PID and expired lease (> maxLeaseAgeMs) are pruned, keeping live lease.
    const live = await reg.readLiveEntries({ persistPruned: true });
    assert.equal(live.length, 1);
    assert.deepEqual(
      live[0]!.borrowers.map((b) => b.leaseId),
      ["live-lease"],
    );

    // 3. Stale lockfile with dead PID is broken immediately without waiting 5s.
    writeFileSync(
      reg.lockPath,
      JSON.stringify({ pid: 999_999_992, createdAt: now, nonce: "stale-dead" }),
      { mode: 0o600 },
    );
    await reg.releaseBorrowerLease("test/model@65536", "live-lease");
    const afterRelease = reg.readLiveEntriesSync();
    assert.equal(afterRelease[0]!.borrowers.length, 0);

    // 4. Stale lockfile with live PID older than staleLockAgeMs is also recovered.
    writeFileSync(
      reg.lockPath,
      JSON.stringify({ pid: process.pid, createdAt: now - 1_000, nonce: "stale-age" }),
      { mode: 0o600 },
    );
    await reg.removeInstance("test/model@65536");
    assert.equal(reg.readLiveEntriesSync().length, 0);

    // 5. Mandatory OS identity verification rejects unrelated/external processes (e.g. sleep / unsloth).
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      assert.ok(sleeper.pid);
      assert.equal(isProcessAlive(sleeper.pid), true);
      const foreignEntry = {
        instanceKey: "foreign@8192",
        pid: sleeper.pid,
        ownerPid: 999_999_993,
        ownerPort: null,
        ownerDataDir: dir,
        port: 8888,
        backend: "llama.cpp" as const,
        apiKey: "nope",
        modelId: "unsloth-external",
        canonicalId: "unsloth-external",
        aliases: [],
        modelPath: "/nonexistent/unsloth.gguf",
        gpuIds: [0],
        requestedContextLength: 8192,
        effectiveContextLength: 8192,
        parallelSlots: 1,
        kvCacheType: "q8_0" as const,
        estimatedVramMiB: 10000,
        borrowers: [],
        status: "ready" as const,
        startedAt: Date.now(),
        lastUsedAt: Date.now(),
        lastHeartbeatAt: Date.now(),
        controlToken: "tok",
      };
      const verified = await verifyBackendProcessIdentity(foreignEntry);
      assert.equal(verified, false, "unrelated process PID must fail identity verification");
      assert.equal(
        matchesBackendCmdline("/usr/bin/llama-server -m /models/a.gguf --port 44015", {
          port: 44015,
          modelPath: "/models/a.gguf",
          backend: "llama.cpp",
        }),
        true,
      );
    } finally {
      sleeper.kill("SIGKILL");
    }

    // 6. Automatic isolation when dataDir === ":memory:" or test doubles are injected (unless opted in).
    const isolatedMgr = new LocalRuntimeManager({
      dataDir: ":memory:",
      exec: async () => {
        throw new Error("no gpu");
      },
    });
    assert.equal(
      (isolatedMgr as unknown as { hostRegistry: HostRuntimeRegistry | null }).hostRegistry,
      null,
      ":memory: manager must automatically disable shared host registry",
    );
    await isolatedMgr.close();

    const doubledMgr = new LocalRuntimeManager({
      dataDir: dir,
      spawner: () => {
        throw new Error("unused");
      },
    });
    assert.equal(
      (doubledMgr as unknown as { hostRegistry: HostRuntimeRegistry | null }).hostRegistry,
      null,
      "manager with injected test doubles must isolate shared host registry unless opted in",
    );
    await doubledMgr.close();
  });

  it("reproduces and fixes split-server GPU collision: reuses sibling via borrower lease, protects close(), and evicts idle sibling via loopback controlToken", async () => {
    const dir = await makeTempDir("ancilla-split-server-");
    const dataDirA = join(dir, "data-a");
    const dataDirB = join(dir, "data-b");
    const regPath = join(dir, "shared", "runtime-registry.json");
    await mkdir(dataDirA, { recursive: true });
    await mkdir(dataDirB, { recursive: true });

    const { hfHub, fakeLlama, aliases } = await setupModelFixture(dir, {
      models: [
        { org: "AtomicChat", repo: "Qwen4-35B-A3B-Uncensored-GGUF", alias: "qwen4-uncensored", ctx: 65536 },
        { org: "TestOrg", repo: "GLM-4-GGUF", alias: "glm-4", ctx: 32768 },
        { org: "TestOrg", repo: "Model-C-GGUF", alias: "model-c", ctx: 32768 },
        { org: "TestOrg", repo: "Model-D-GGUF", alias: "model-d", ctx: 32768 },
      ],
    });
    const workerScript = await writeMockWorkerScript(dir);

    for (const dd of [dataDirA, dataDirB]) {
      writeLocalRuntimeConfig(dd, {
        ...DEFAULT_LOCAL_RUNTIME_CONFIG,
        llamaServerPath: fakeLlama,
        hfCacheDir: hfHub,
        cohostPolicy: "always-evict",
        keepKvOnUnload: false,
        aliases,
      });
    }

    let gpuUsedMiB = 100;
    const spawnedWorkers: Array<{ alias: string; pid: number; killed: boolean }> = [];
    const makeSpawner = (): LocalRuntimeSpawnerFn => (spec) => {
      const alias = spec.args[spec.args.indexOf("--alias") + 1] ?? "unknown";
      const child = spawn(process.execPath, [workerScript, ...spec.args], {
        env: spec.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
      const rec = { alias, pid: child.pid ?? 0, killed: false };
      spawnedWorkers.push(rec);
      // Simulate real GPU VRAM footprint: 23024 MiB used out of 24564 MiB (1540 MiB free!).
      gpuUsedMiB = 23_024;
      child.once("exit", () => {
        rec.killed = true;
        gpuUsedMiB = 100;
      });
      return { child, ...(spec.apiKeyFile ? { apiKeyFile: spec.apiKeyFile } : {}) };
    };

    const mockRuntimeExec: RuntimeExecFn = async (_f, args) => {
      if (args.includes("--version")) return { stdout: "version: 1.1.0 (build 13000)\n", stderr: "" };
      if (args.includes("--list-devices")) return { stdout: "Available devices:\n  CUDA0: RTX 4090 (24564 MiB, 23000 MiB free)\n", stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const mockFleetExec = async (file: string, args: string[]) => {
      if (file === "nvidia-smi") {
        if (args.some((a) => a.includes("query-compute-apps"))) {
          const alive = spawnedWorkers.filter((w) => !w.killed && w.pid > 0);
          return {
            stdout: alive.map((w) => `${w.pid}, GPU-aaaa-0000, 21500`).join("\n"),
            stderr: "",
          };
        }
        return {
          stdout: args.some((a) => a.includes("uuid"))
            ? `0, GPU-aaaa-0000, NVIDIA GeForce RTX 4090, ${gpuUsedMiB}, 24564, 5, 48, 45.0\n`
            : `0, NVIDIA GeForce RTX 4090, ${gpuUsedMiB}, 24564, 5, 48, 45.0\n`,
          stderr: "",
        };
      }
      throw new Error("no tailscale");
    };

    // Start Manager A with a loopback HTTP server exposing /api/local-runtime/* (authenticated token mode!)
    const managerA = new LocalRuntimeManager({
      dataDir: dataDirA,
      exec: mockFleetExec,
      runtimeExec: mockRuntimeExec,
      spawner: makeSpawner(),
      hostRegistryPath: regPath,
      loadTimeoutMs: 10_000,
    });

    const controlHttpA = http.createServer(async (req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      const reply = await handleLocalRuntimeRoute(
        managerA,
        {
          method: req.method ?? "GET",
          path: u.pathname,
          query: u.searchParams,
          headers: req.headers,
          remoteAddress: req.socket.remoteAddress,
          body: async () => (raw ? (JSON.parse(raw) as Record<string, unknown>) : {}),
        },
        { isServerAuthorized: false },
      );
      if (!reply) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
    await new Promise<void>((r) => controlHttpA.listen(0, "127.0.0.1", r));
    const portA = (controlHttpA.address() as { port: number }).port;
    managerA.setOwnerPort(portA);

    // Manager B simulates Desktop (:32781) with its own dataDir, sharing regPath!
    // Use an override ownerPid on Manager B's borrower lease? Note both run in same Node PID in unit test,
    // so we ALSO test explicit distinct borrowerPid directly via registry + routes.ts check below!
    const managerB = new LocalRuntimeManager({
      dataDir: dataDirB,
      exec: mockFleetExec,
      runtimeExec: mockRuntimeExec,
      spawner: makeSpawner(),
      hostRegistryPath: regPath,
      loadTimeoutMs: 10_000,
    });

    // Simulate separate OS ownerPid for Manager A in registry so Manager B sees it as a sibling!
    // Keep a live sleeper PID as sibling ownerPid so isProcessAlive(ownerPid) is true.
    const siblingOwnerDummy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      const handleA = await managerA.ensureModelReady("qwen4-uncensored", { acquireLease: true });
      assert.equal(spawnedWorkers.length, 1);
      handleA.releaseLease?.();

      // Re-tag entry ownerPid to siblingOwnerDummy.pid in registry so Manager B treats it as a live sibling process.
      const regView = new HostRuntimeRegistry({ registryPath: regPath });
      await regView.mutate((entries) => ({
        entries: entries.map((e) => ({ ...e, ownerPid: siblingOwnerDummy.pid! })),
        changed: true,
        result: undefined,
      }));

      // Verify Manager B's asFleetModelServer reports qwen4-uncensored as ready=true and glm-4 as ready=false.
      const fleetSrvB = await managerB.asFleetModelServer();
      assert.equal(fleetSrvB?.modelDetails?.["qwen4-uncensored"]?.ready, true);
      assert.equal(fleetSrvB?.modelDetails?.["glm-4"]?.ready, false);

      // Verify Manager B REUSES Manager A's live qwen4-uncensored even though gpuUsedMiB = 23024 (1540 MiB free)!
      const handleB = await managerB.ensureModelReady("qwen4-uncensored", { acquireLease: true });
      assert.equal(handleB.port, handleA.port, "Manager B must reuse Manager A's live port instead of throwing 409");
      assert.equal(handleB.apiKey, handleA.apiKey, "Manager B must receive Manager A's apiKey");
      assert.equal(spawnedWorkers.length, 1, "reuse must NOT spawn a second llama-server");

      // While Manager B holds a borrower lease, Manager A MUST NOT unload or evict!
      await assert.rejects(() => managerA.unloadModel("qwen4-uncensored"), RuntimeBusyError);
      const unloadAllRes = await managerA.unloadAll({ force: false });
      assert.deepEqual(unloadAllRes.skippedBusy, ["qwen4-uncensored"]);

      // Non-loopback or bad controlToken on POST /api/local-runtime/unload must return 403!
      const badTokenRes = await handleLocalRuntimeRoute(
        managerA,
        {
          method: "POST",
          path: "/api/local-runtime/unload",
          query: new URLSearchParams(),
          headers: { "x-ancilla-runtime-control": "wrong-token" },
          remoteAddress: "127.0.0.1",
          body: async () => ({ model: "qwen4-uncensored" }),
        },
        { isServerAuthorized: false },
      );
      assert.equal(badTokenRes?.status, 403);

      const nonLoopbackRes = await handleLocalRuntimeRoute(
        managerA,
        {
          method: "POST",
          path: "/api/local-runtime/unload",
          query: new URLSearchParams(),
          headers: { "x-ancilla-runtime-control": regView.readLiveEntriesSync()[0]!.controlToken },
          remoteAddress: "100.64.0.10",
          body: async () => ({ model: "qwen4-uncensored" }),
        },
        { isServerAuthorized: false },
      );
      assert.equal(nonLoopbackRes?.status, 403, "controlToken must be rejected from non-loopback addresses");

      // Manager B.close() releases its borrower lease WITHOUT killing Manager A's llama-server!
      await managerB.close();
      assert.equal(spawnedWorkers[0]!.killed, false, "Manager B.close() must NEVER kill sibling Manager A's worker");
      assert.equal(regView.readLiveEntriesSync()[0]!.borrowers.length, 0, "Manager B.close() must release borrower lease");

      // Now Manager B2 requests a DIFFERENT model (`glm-4`) while GPU 0 has 1540 MiB free ->
      // Manager B2 evicts idle sibling `qwen4-uncensored` via loopback controlToken on Manager A and loads `glm-4`!
      const managerB2 = new LocalRuntimeManager({
        dataDir: dataDirB,
        exec: mockFleetExec,
        runtimeExec: mockRuntimeExec,
        spawner: makeSpawner(),
        hostRegistryPath: regPath,
        loadTimeoutMs: 10_000,
      });
      try {
        const glmHandle = await managerB2.ensureModelReady("glm-4", { acquireLease: true });
        assert.equal(glmHandle.resolvedModelId, "glm-4");
        assert.equal(spawnedWorkers[0]!.killed, true, "idle sibling qwen4-uncensored must be evicted via controlToken");
        glmHandle.releaseLease?.();
      } finally {
        await managerB2.close();
      }
    } finally {
      siblingOwnerDummy.kill("SIGKILL");
      await managerA.close();
      controlHttpA.closeAllConnections?.();
      await new Promise<void>((r) => controlHttpA.close(() => r()));
    }
  });

  it("adopts orphaned backend processes when previous owner dies, and preserves Windows WDDM [N/A] VRAM attribution", async () => {
    const dir = await makeTempDir("ancilla-orphan-wddm-");
    const dataDir = join(dir, "data");
    const regPath = join(dir, "runtime-registry.json");
    await mkdir(dataDir, { recursive: true });
    const { hfHub, fakeLlama, aliases } = await setupModelFixture(dir, {
      models: [
        { org: "AtomicChat", repo: "Qwen4-35B-A3B-Uncensored-GGUF", alias: "qwen4-uncensored", ctx: 65536 },
        { org: "TestOrg", repo: "GLM-4-GGUF", alias: "glm-4", ctx: 32768 },
        { org: "TestOrg", repo: "Model-C-GGUF", alias: "model-c", ctx: 32768 },
        { org: "TestOrg", repo: "Model-D-GGUF", alias: "model-d", ctx: 32768 },
      ],
    });
    const workerScript = await writeMockWorkerScript(dir, 65536);

    writeLocalRuntimeConfig(dataDir, {
      ...DEFAULT_LOCAL_RUNTIME_CONFIG,
      llamaServerPath: fakeLlama,
      hfCacheDir: hfHub,
      aliases,
    });

    // Spawn an orphan worker directly (simulating llama-server left alive after previous server crashed).
    const portSrv = http.createServer();
    await new Promise<void>((r) => portSrv.listen(0, "127.0.0.1", r));
    const orphanPort = (portSrv.address() as { port: number }).port;
    await new Promise<void>((r) => portSrv.close(() => r()));

    const orphanKey = "orphan-secret-key";
    const keyFile = join(dir, "orphan.key");
    await writeFile(keyFile, `${orphanKey}\n`, { mode: 0o600 });

    const orphanChild: ChildProcess = spawn(
      process.execPath,
      [
        workerScript,
        "-m",
        join(hfHub, "models--AtomicChat--Qwen4-35B-A3B-Uncensored-GGUF", "snapshots", "rev-1", "qwen4-uncensored-Q4_K_M.gguf"),
        "--port",
        String(orphanPort),
        "--alias",
        "qwen4-uncensored",
        "--parallel",
        "2",
        "--ctx-size",
        "65536",
        "--api-key-file",
        keyFile,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    // Wait for orphan /health 200.
    const healthDeadline = Date.now() + 5000;
    while (Date.now() < healthDeadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${orphanPort}/health`);
        if (res.status === 200) break;
      } catch {
        /* wait */
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    const reg = new HostRuntimeRegistry({ registryPath: regPath });
    await reg.upsertInstance({
      instanceKey: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF@65536",
      pid: orphanChild.pid!,
      ownerPid: 999_999_994, // dead owner PID
      ownerPort: 19999,
      ownerDataDir: dir,
      port: orphanPort,
      backend: "llama.cpp",
      apiKey: orphanKey,
      modelId: "qwen4-uncensored",
      canonicalId: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF",
      aliases: ["qwen4-uncensored"],
      modelPath: join(hfHub, "models--AtomicChat--Qwen4-35B-A3B-Uncensored-GGUF", "snapshots", "rev-1", "qwen4-uncensored-Q4_K_M.gguf"),
      gpuIds: [0],
      requestedContextLength: 65536,
      effectiveContextLength: 65536,
      parallelSlots: 2,
      kvCacheType: "q8_0",
      estimatedVramMiB: 19_000,
      borrowers: [],
      status: "ready",
      startedAt: Date.now() - 10_000,
      lastUsedAt: Date.now() - 5_000,
      lastHeartbeatAt: Date.now() - 5_000,
      controlToken: "old-ctrl",
    });

    // Simulate Windows WDDM: nvidia-smi --query-compute-apps reports `[N/A]` for used_memory!
    const wddmExec = async (file: string, args: string[]) => {
      if (file === "nvidia-smi") {
        if (args.some((a) => a.includes("query-compute-apps"))) {
          return { stdout: `${orphanChild.pid}, GPU-wddm-0, [N/A]\n`, stderr: "" };
        }
        return {
          stdout: args.some((a) => a.includes("uuid"))
            ? "0, GPU-wddm-0, NVIDIA GeForce RTX 4090 Laptop, 20000, 24564, 10, 52, 35.0\n"
            : "0, NVIDIA GeForce RTX 4090 Laptop, 20000, 24564, 10, 52, 35.0\n",
          stderr: "",
        };
      }
      throw new Error("no tailscale");
    };

    let spawnedNew = 0;
    const manager = new LocalRuntimeManager({
      dataDir,
      exec: wddmExec,
      runtimeExec: async (_f, args) => {
        if (args.includes("--version")) return { stdout: "version: 1.1.0 (build 13000)\n", stderr: "" };
        if (args.includes("--list-devices")) return { stdout: "Available devices:\n  CUDA0: RTX 4090 (24564 MiB, 4564 MiB free)\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      spawner: () => {
        spawnedNew += 1;
        throw new Error("should adopt orphan or reuse, not spawn");
      },
      hostRegistryPath: regPath,
      loadTimeoutMs: 5_000,
    });

    try {
      const status = await manager.status({ refresh: true });
      assert.equal(status.instances.length, 1, "dead owner's healthy llama-server must be adopted into instances");
      assert.equal(status.instances[0]!.pid, orphanChild.pid);
      assert.equal(status.instances[0]!.port, orphanPort);
      assert.equal(reg.readLiveEntriesSync()[0]!.ownerPid, process.pid, "adopted entry ownerPid must update to current process");

      // Reusing adopted instance does not spawn a new process.
      const reused = await manager.ensureModelReady("qwen4-uncensored", { acquireLease: true });
      assert.equal(reused.port, orphanPort);
      assert.equal(spawnedNew, 0);

      // Verify Windows WDDM [N/A] attribution subtracted estimatedVramMiB (19,000) from 20,000 used -> only 1,000 external!
      // So requesting glm-4 while qwen4-uncensored holds active lease enters waitable queue (retryable: true, queue_timeout)
      // instead of falsely failing with insufficient_physical_vram!
      await assert.rejects(
        () => manager.ensureModelReady("glm-4", { waitTimeoutMs: 400 }),
        (err: unknown) => {
          assert.ok(err instanceof RuntimeBusyError);
          assert.equal(err.retryable, true, "WDDM fallback must recognize 19,000 MiB belongs to Ancilla, so contention is retryable");
          assert.equal(err.details?.reason, "queue_timeout");
          return true;
        },
      );
      reused.releaseLease?.();
    } finally {
      await manager.close();
      if (isProcessAlive(orphanChild.pid!)) {
        orphanChild.kill("SIGKILL");
      }
    }
  });

  it("applies --fit on per-slot context division when rawLiveCtx < configuredContextLength and matches fitAdjusted reuse, plus FIFO queue + fail-fast physical VRAM", async () => {
    const dir = await makeTempDir("ancilla-fit-fifo-");
    const dataDir = join(dir, "data");
    await mkdir(dataDir, { recursive: true });
    const { hfHub, fakeLlama, aliases } = await setupModelFixture(dir, {
      models: [
        { org: "AtomicChat", repo: "Qwen4-35B-A3B-Uncensored-GGUF", alias: "qwen4-uncensored", ctx: 65536 },
        { org: "TestOrg", repo: "GLM-4-GGUF", alias: "glm-4", ctx: 32768 },
        { org: "TestOrg", repo: "Model-C-GGUF", alias: "model-c", ctx: 32768 },
        { org: "TestOrg", repo: "Model-D-GGUF", alias: "model-d", ctx: 32768 },
      ],
    });
    // Simulate llama-server --kv-unified --parallel 2 --fit on shrinking total n_ctx to 49152 (< 65536)!
    const workerScript = await writeMockWorkerScript(dir, 49152);

    writeLocalRuntimeConfig(dataDir, {
      ...DEFAULT_LOCAL_RUNTIME_CONFIG,
      llamaServerPath: fakeLlama,
      hfCacheDir: hfHub,
      cohostPolicy: "always-evict",
      keepKvOnUnload: false,
      aliases,
    });

    let externalVramMode = false;
    let spawnCount = 0;
    let stateChanges = 0;

    const manager = new LocalRuntimeManager({
      dataDir,
      onStateChange: () => {
        stateChanges += 1;
      },
      maxWaiters: 2,
      exec: async (file, args) => {
        if (file === "nvidia-smi") {
          if (externalVramMode) {
            if (args.some((a) => a.includes("query-compute-apps"))) {
              return { stdout: "88888, GPU-0001, 22500\n", stderr: "" };
            }
            return { stdout: "0, NVIDIA GeForce RTX 4090, 23000, 24564, 90, 72, 300.0\n", stderr: "" };
          }
          if (args.some((a) => a.includes("query-compute-apps"))) {
            return { stdout: "", stderr: "" };
          }
          return { stdout: "0, NVIDIA GeForce RTX 4090, 100, 24564, 5, 44, 20.0\n", stderr: "" };
        }
        throw new Error("no tailscale");
      },
      runtimeExec: async (_f, args) => {
        if (args.includes("--version")) return { stdout: "version: 1.1.0 (build 13000)\n", stderr: "" };
        if (args.includes("--help")) {
          // Expose --kv-unified and --fit WITHOUT --kv-unified-per-slot
          return { stdout: "--kv-unified --fit [on|off] --flash-attn [on|off|auto] --api-key-file F --reasoning on", stderr: "" };
        }
        if (args.includes("--list-devices")) return { stdout: "Available devices:\n  CUDA0: RTX 4090 (24564 MiB, 24000 MiB free)\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      spawner: (spec) => {
        spawnCount += 1;
        const child = spawn(process.execPath, [workerScript, ...spec.args], {
          env: spec.env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        return { child, ...(spec.apiKeyFile ? { apiKeyFile: spec.apiKeyFile } : {}) };
      },
      loadTimeoutMs: 10_000,
    });

    try {
      // Verify discoveredModelToFleetDetails defaults to ready: false for cold-on-disk models
      const coldDetails = discoveredModelToFleetDetails({
        id: "qwen4-uncensored",
        canonicalId: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF",
        displayName: "qwen4-uncensored",
        description: "64K ctx",
        backend: "llama.cpp",
        modelPath: "/tmp/q.gguf",
        sizeBytes: 1024,
        contextLength: 65536,
        isMoe: true,
        hasVision: false,
        hasMtp: false,
        supportsTools: true,
        isConversational: true,
        supportedReasoningEfforts: [],
        defaultReasoningEffort: null,
        loadSettings: { contextLength: 65536, parallelSlots: 2 },
        sourceDir: "/tmp",
      });
      assert.equal(coldDetails.ready, false);

      // 1. Load qwen4-uncensored (requestedContextLength: 65536, parallelSlots: 2, /props rawLiveCtx: 49152)
      const h1 = await manager.ensureModelReady("qwen4-uncensored", { acquireLease: true });
      assert.equal(h1.instance.requestedContextLength, 65536);
      assert.equal(h1.instance.effectiveContextLength, 24576, "unified n_ctx 49152 across 2 slots must divide to 24576 per slot");
      assert.equal(h1.instance.contextLength, 24576);
      assert.equal(h1.instance.fitAdjusted, true);
      assert.ok(stateChanges >= 2, "onStateChange must fire on start and ready");

      // Tolerance matching: non-strict matches 65536 via fitAdjusted, strict rejects 65536
      assert.equal(manager.listMatchingResidentInstances("qwen4-uncensored", { minContextLength: 65536 }).length, 1);
      assert.equal(
        manager.listMatchingResidentInstances("qwen4-uncensored", { minContextLength: 65536, strictContextLength: true }).length,
        0,
      );

      // Subsequent ensureModelReady reuses the fitAdjusted instance with zero respawn!
      const h1Reuse = await manager.ensureModelReady("qwen4-uncensored", { acquireLease: true });
      assert.equal(h1Reuse.port, h1.port);
      assert.equal(spawnCount, 1);
      h1Reuse.releaseLease?.();

      // 2. Bounded FIFO waiter queue: enqueue Waiter 1 (glm-4) and Waiter 2 (model-c, abortable) while h1 is active,
      //    verify Waiter 3 (model-d) fails immediately with queue_full (maxWaiters = 2), and AbortSignal cancels cleanly.
      const order: string[] = [];
      const w1 = manager.ensureModelReady("glm-4", { acquireLease: true, waitTimeoutMs: 5_000 }).then((h) => {
        order.push("w1");
        return h;
      });
      const ac = new AbortController();
      const wAbort = manager.ensureModelReady("model-c", { waitTimeoutMs: 5_000, signal: ac.signal });
      await new Promise((r) => setTimeout(r, 60));

      // Queue now has 2 waiters (w1, wAbort) -> Waiter 3 (model-d) must fail immediately with queue_full
      await assert.rejects(
        () => manager.ensureModelReady("model-d", { waitTimeoutMs: 5_000 }),
        (err: unknown) => err instanceof RuntimeBusyError && err.details?.reason === "queue_full" && err.retryable === true,
      );

      // Abort wAbort cleanly -> frees queue slot, enqueue w2 (model-c) behind w1
      ac.abort();
      await assert.rejects(wAbort, RuntimeBusyError);
      const w2 = manager.ensureModelReady("model-c", { acquireLease: true, waitTimeoutMs: 5_000 }).then((h) => {
        order.push("w2");
        return h;
      });
      await new Promise((r) => setTimeout(r, 60));

      // Release h1 -> w1 wakes first in FIFO order, evicts qwen4-uncensored, loads glm-4, and succeeds!
      h1.releaseLease?.();
      const hGlm = await w1;
      assert.equal(hGlm.resolvedModelId, "glm-4");
      hGlm.releaseLease?.();

      const hModelC = await w2;
      assert.equal(hModelC.resolvedModelId, "model-c");
      assert.deepEqual(order, ["w1", "w2"]);
      hModelC.releaseLease?.();

      // Unload glm-4 cleanly, then simulate unrecoverable external VRAM (unsloth PID 88888 holding 22,500 MiB)
      await manager.unloadAll({ force: false });
      externalVramMode = true;
      const startFail = Date.now();
      await assert.rejects(
        () => manager.ensureModelReady("qwen4-uncensored", { waitTimeoutMs: 10_000 }),
        (err: unknown) => {
          assert.ok(err instanceof RuntimeBusyError);
          assert.equal(err.retryable, false, "unrecoverable physical VRAM deficit must set retryable: false");
          assert.equal(err.details?.reason, "insufficient_physical_vram");
          return true;
        },
      );
      assert.ok(Date.now() - startFail < 2_000, "insufficient_physical_vram must fail fast without waiting for waitTimeoutMs");
    } finally {
      await manager.close();
    }
  });

  it("enforces Gate 2 regressions: cmdline/probe kill-safety, x-forwarded-for rejection, orphan --fit on division, stale local lease reaping, strictContextLength/parallelSlots reuse, no duplicate boot spawn, and fleet residency telemetry", async (t) => {
    const dir = await makeTempDir("ancilla-gate2-reg-");
    const regPath = join(dir, "shared", "runtime-registry.json");

    // 1. Kill-safety identity checks: port mismatch, model mismatch, and unauthenticated /props probe rejection.
    assert.equal(
      matchesBackendCmdline("/usr/bin/llama-server --port 8888 -m /models/a.gguf", {
        port: 44015,
        modelPath: "/models/a.gguf",
        backend: "llama.cpp",
      }),
      false,
      "mismatched --port on external llama-server must fail cmdline check",
    );
    assert.equal(
      matchesBackendCmdline("/usr/bin/llama-server --port 44015 -m /models/other.gguf", {
        port: 44015,
        modelPath: "/models/a.gguf",
        backend: "llama.cpp",
      }),
      false,
      "mismatched -m modelPath must fail cmdline check",
    );

    const unauthProbeOk = await verifyBackendProcessIdentity(
      {
        instanceKey: "ext@8192",
        pid: process.pid,
        ownerPid: 999_999_994,
        ownerPort: null,
        ownerDataDir: dir,
        port: 8888,
        backend: "llama.cpp",
        apiKey: "ancilla-secret",
        modelId: "ext",
        canonicalId: "ext",
        aliases: [],
        modelPath: "/models/ext.gguf",
        gpuIds: [0],
        requestedContextLength: 8192,
        effectiveContextLength: 8192,
        parallelSlots: 1,
        kvCacheType: "q8_0",
        estimatedVramMiB: 1000,
        borrowers: [],
        status: "ready",
        startedAt: Date.now(),
        lastUsedAt: Date.now(),
        lastHeartbeatAt: Date.now(),
        controlToken: "tok",
      },
      {
        isPidAlive: () => true,
        readCmdline: async () => null,
        probeLoopback: async () => ({
          status: 200,
          body: JSON.stringify({ default_generation_settings: { n_ctx: 8192 }, total_slots: 1 }),
        }),
      },
    );
    assert.equal(
      unauthProbeOk,
      false,
      "unauthenticated /props returning 200 must fail verifyBackendProcessIdentity fallback",
    );

    // 2. Orphaned --fit on per-slot division when rawLiveCtx (49152) < requestedContextLength (65536).
    const { hfHub, fakeLlama, aliases } = await setupModelFixture(dir, {
      models: [
        { org: "AtomicChat", repo: "Qwen4-35B-A3B-Uncensored-GGUF", alias: "qwen4-uncensored", ctx: 65536 },
        { org: "TestOrg", repo: "GLM-4-GGUF", alias: "glm-4", ctx: 32768 },
      ],
    });
    const workerScript = await writeMockWorkerScript(dir, 49152);

    const orphanServer = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.headers["authorization"] !== "Bearer orphan-fit-key") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total_slots: 2, default_generation_settings: { n_ctx: 49152 } }));
    });
    await new Promise<void>((r) => orphanServer.listen(0, "127.0.0.1", r));
    const orphanPort = (orphanServer.address() as { port: number }).port;
    const dummyOrphanProc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const aliveWorkerPids = new Set<number>([dummyOrphanProc.pid!]);
    dummyOrphanProc.once("exit", () => aliveWorkerPids.delete(dummyOrphanProc.pid!));

    try {
      const reg = new HostRuntimeRegistry({ registryPath: regPath });
      await reg.upsertInstance({
        instanceKey: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF@65536",
        pid: dummyOrphanProc.pid!,
        ownerPid: 999_999_995,
        ownerPort: null,
        ownerDataDir: dir,
        port: orphanPort,
        backend: "llama.cpp",
        apiKey: "orphan-fit-key",
        modelId: "qwen4-uncensored",
        canonicalId: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF",
        aliases: ["qwen4-uncensored"],
        modelPath: join(hfHub, "models--AtomicChat--Qwen4-35B-A3B-Uncensored-GGUF", "snapshots", "rev-1", "qwen4-uncensored-Q4_K_M.gguf"),
        gpuIds: [0],
        requestedContextLength: 65536,
        effectiveContextLength: 24576,
        fitAdjusted: true,
        usedKvUnified: true,
        usedKvUnifiedPerSlot: false,
        parallelSlots: 2,
        kvCacheType: "q8_0",
        estimatedVramMiB: 20_000,
        borrowers: [],
        status: "ready",
        startedAt: Date.now() - 1000,
        lastUsedAt: Date.now(),
        lastHeartbeatAt: Date.now(),
        controlToken: "orphan-ctrl-tok",
      });

      const dataDir = join(dir, "mgr");
      await mkdir(dataDir, { recursive: true });
      writeLocalRuntimeConfig(dataDir, {
        ...DEFAULT_LOCAL_RUNTIME_CONFIG,
        llamaServerPath: fakeLlama,
        hfCacheDir: hfHub,
        cohostPolicy: "always-evict",
        keepKvOnUnload: false,
        aliases,
      });

      let spawnCounter = 0;
      let computeAppQueries = 0;

      const mgr = new LocalRuntimeManager({
        dataDir,
        hostRegistryPath: regPath,
        maxLeaseAgeMs: 120,
        loadTimeoutMs: 10_000,
        verifyProcessIdentity: async () => true,
        exec: async (file, args) => {
          if (file === "nvidia-smi") {
            const gpuUsed = aliveWorkerPids.size > 0 ? 22_000 : 100;
            if (args.some((a) => a.includes("query-compute-apps"))) {
              computeAppQueries += 1;
              return {
                stdout: [...aliveWorkerPids].map((pid) => `${pid}, GPU-0000, 21500`).join("\n"),
                stderr: "",
              };
            }
            return { stdout: `0, NVIDIA GeForce RTX 4090, ${gpuUsed}, 24564, 5, 44, 20.0\n`, stderr: "" };
          }
          throw new Error("no tailscale");
        },
        runtimeExec: async (_f, args) => {
          if (args.includes("--version")) return { stdout: "version: 1.1.0 (build 13000)\n", stderr: "" };
          if (args.includes("--help")) {
            return { stdout: "--kv-unified --fit [on|off] --flash-attn [on|off|auto] --api-key-file F", stderr: "" };
          }
          if (args.includes("--list-devices")) return { stdout: "Available devices:\n  CUDA0: RTX 4090 (24564 MiB, 24000 MiB free)\n", stderr: "" };
          return { stdout: "", stderr: "" };
        },
        spawner: (spec) => {
          spawnCounter += 1;
          const args = [...spec.args];
          const child = spawn(process.execPath, [workerScript, ...args], {
            env: spec.env,
            stdio: ["ignore", "pipe", "pipe"],
          });
          if (child.pid) {
            const pid = child.pid;
            aliveWorkerPids.add(pid);
            child.once("exit", () => aliveWorkerPids.delete(pid));
          }
          return { child, ...(spec.apiKeyFile ? { apiKeyFile: spec.apiKeyFile } : {}) };
        },
      });

      // Steps 3 to 5 turn on lease age (maxLeaseAgeMs is 120), in this manager and in the shared registry, so `Date` is
      // the test's to move: on the real clock a slow runner reaps the lease before the telemetry that counts it.
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

      try {
        // Trigger adoption by loading glm-4? No, first reuse qwen4-uncensored or status, wait: adoption happens in ensureModelReady under lock.
        // Force adoption via ensureModelReady("qwen4-uncensored", { acquireLease: true }) -> adopts 49152/2 = 24576!
        const adoptedHandle = await mgr.ensureModelReady("qwen4-uncensored", { acquireLease: true });
        assert.equal(adoptedHandle.instance.effectiveContextLength, 24576, "adopted --fit on unified entry must stay divided (24576)");
        assert.equal(adoptedHandle.instance.fitAdjusted, true);
        assert.equal(spawnCounter, 0);

        // 3. Fleet residency telemetry check on asFleetModelServer().
        const fleetSrv = await mgr.asFleetModelServer();
        assert.ok(fleetSrv);
        assert.ok(fleetSrv.residentModelIds?.includes("qwen4-uncensored"));
        const qwenDetails = fleetSrv.modelDetails?.["qwen4-uncensored"];
        assert.ok(qwenDetails);
        assert.equal(qwenDetails.ready, true);
        assert.equal(qwenDetails.resident, true);
        assert.equal(qwenDetails.loading, false);
        assert.deepEqual(qwenDetails.residentGpus, [0]);
        assert.equal(qwenDetails.activeRequests, 1);
        assert.equal(qwenDetails.effectiveContextLength, 24576);
        assert.equal(qwenDetails.estimatedVramMiB, 20_000);

        // 4. Reject x-ancilla-runtime-control unload if x-forwarded-for or forwarded headers are present.
        const forwardedUnload = await handleLocalRuntimeRoute(
          mgr,
          {
            method: "POST",
            path: "/api/local-runtime/unload",
            query: new URLSearchParams(),
            remoteAddress: "127.0.0.1",
            headers: {
              "x-ancilla-runtime-control": "orphan-ctrl-tok",
              "x-forwarded-for": "203.0.113.10",
            },
            body: async () => ({ model: "qwen4-uncensored" }),
          },
          { isServerAuthorized: false },
        );
        assert.equal(forwardedUnload?.status, 403, "proxied request with x-forwarded-for must be rejected");

        // 5. Do NOT release adoptedHandle -> pass maxLeaseAgeMs (120ms) and verify leaked local lease is pruned in placement check without 30s interval!
        t.mock.timers.tick(121);

        // Load glm-4: stale local lease on qwen4-uncensored must be reaped immediately (without waiting 30s),
        // computeAppQueries must run even when siblingEntries.length === 0, and glm-4 spawns!
        const beforeQueries = computeAppQueries;
        const hGlm = await mgr.ensureModelReady("glm-4", { waitTimeoutMs: 1_500 });
        assert.equal(hGlm.resolvedModelId, "glm-4");
        assert.ok(computeAppQueries > beforeQueries, "queryComputeAppVramAttribution must run when owned instances exist even with 0 siblings");
        t.mock.timers.reset();

        // 6. Strict contextLength & parallelSlots mismatch checks on exact instanceKey:
        const hFit = await mgr.ensureModelReady("qwen4-uncensored", { waitTimeoutMs: 2_000 });
        assert.equal(hFit.instance.effectiveContextLength, 24576);
        assert.equal(hFit.instance.fitAdjusted, true);

        const spawnsBeforeStrict = spawnCounter;
        await mgr.ensureModelReady("qwen4-uncensored", { strictContextLength: true, waitTimeoutMs: 2_000 });
        assert.equal(
          spawnCounter,
          spawnsBeforeStrict + 1,
          "strictContextLength=true must NOT reuse fitAdjusted instance with effectiveContextLength < requested",
        );

        const spawnsBeforeSlot1 = spawnCounter;
        await mgr.ensureModelReady("qwen4-uncensored", { parallelSlots: 1, waitTimeoutMs: 2_000 });
        assert.equal(
          spawnCounter,
          spawnsBeforeSlot1 + 1,
          "mismatched parallelSlots on fitAdjusted shrunk instance must trigger fresh load without clobbering",
        );

        // 7. No duplicate child spawn if inflight caller times out mid-boot while child is starting.
        await mgr.unloadAll({ force: true });
        const gatedWorker = join(dir, "slow-boot-worker.mjs");
        writeFileSync(
          gatedWorker,
          `
import http from "node:http";
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1] || "0");
let ready = false;
setTimeout(() => { ready = true; }, 350);
const srv = http.createServer((req, res) => {
  const u = new URL(req.url || "/", "http://127.0.0.1");
  if (u.pathname === "/health") {
    res.writeHead(ready ? 200 : 503, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: ready ? "ok" : "loading" }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ total_slots: 2, default_generation_settings: { n_ctx: 32768 } }));
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => { srv.closeAllConnections?.(); srv.close(() => process.exit(0)); });
`,
        );
        let slowSpawns = 0;
        const slowMgr = new LocalRuntimeManager({
          dataDir,
          disableHostRegistry: true,
          loadTimeoutMs: 10_000,
          exec: async (file) => {
            if (file === "nvidia-smi") return { stdout: "0, NVIDIA GeForce RTX 4090, 100, 24564, 5, 44, 20.0\n", stderr: "" };
            throw new Error("no tailscale");
          },
          runtimeExec: async (_f, args) => {
            if (args.includes("--version")) return { stdout: "version: 1.1.0 (build 13000)\n", stderr: "" };
            if (args.includes("--help")) return { stdout: "--kv-unified --fit [on|off] --api-key-file F", stderr: "" };
            if (args.includes("--list-devices")) return { stdout: "Available devices:\n  CUDA0: RTX 4090 (24564 MiB, 24000 MiB free)\n", stderr: "" };
            return { stdout: "", stderr: "" };
          },
          spawner: (spec) => {
            slowSpawns += 1;
            const child = spawn(process.execPath, [gatedWorker, ...spec.args], { env: spec.env, stdio: ["ignore", "pipe", "pipe"] });
            return { child, ...(spec.apiKeyFile ? { apiKeyFile: spec.apiKeyFile } : {}) };
          },
        });
        try {
          await assert.rejects(
            () => slowMgr.ensureModelReady("glm-4", { waitTimeoutMs: 80 }),
            RuntimeBusyError,
          );
          const second = await slowMgr.ensureModelReady("glm-4", { waitTimeoutMs: 5_000 });
          assert.equal(second.resolvedModelId, "glm-4");
          assert.equal(slowSpawns, 1, "caller joining mid-boot after prior caller timeout must reuse booting instance without duplicate spawn");
        } finally {
          await slowMgr.close();
        }

        // 8. Sibling borrower lease is NOT leaked when caller times out/aborts during load.
        await mgr.unloadAll({ force: true });
        const siblingOwnerProc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
        const siblingProc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
        const siblingWorker = http.createServer((req, res) => {
          const u = new URL(req.url || "/", "http://127.0.0.1");
          if (u.pathname === "/health") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ status: "ok" }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ total_slots: 2, default_generation_settings: { n_ctx: 32768 } }));
        });
        await new Promise<void>((r) => siblingWorker.listen(0, "127.0.0.1", r));
        const sibPort = (siblingWorker.address() as { port: number }).port;
        try {
          await reg.upsertInstance({
            instanceKey: "TestOrg/GLM-4-GGUF@32768",
            pid: siblingProc.pid!,
            ownerPid: siblingOwnerProc.pid!,
            ownerPort: null,
            ownerDataDir: dir,
            port: sibPort,
            backend: "llama.cpp",
            apiKey: "sib-key",
            modelId: "glm-4",
            canonicalId: "TestOrg/GLM-4-GGUF",
            aliases: ["glm-4"],
            modelPath: join(hfHub, "models--TestOrg--GLM-4-GGUF", "snapshots", "rev-1", "glm-4-Q4_K_M.gguf"),
            gpuIds: [0],
            requestedContextLength: 32768,
            effectiveContextLength: 32768,
            parallelSlots: 2,
            kvCacheType: "q8_0",
            estimatedVramMiB: 10_000,
            borrowers: [],
            status: "ready",
            startedAt: Date.now(),
            lastUsedAt: Date.now(),
            lastHeartbeatAt: Date.now(),
            controlToken: "sib-ctrl",
          });
          // Slow identity check using another manager configured with a slow verifier + aborted signal:
          const abortMgr = new LocalRuntimeManager({
            dataDir,
            hostRegistryPath: regPath,
            verifyProcessIdentity: async () => {
              await new Promise((r) => setTimeout(r, 80));
              return true;
            },
            exec: async (file) => {
              if (file === "nvidia-smi") return { stdout: "0, NVIDIA GeForce RTX 4090, 100, 24564, 5, 44, 20.0\n", stderr: "" };
              throw new Error("no tailscale");
            },
            runtimeExec: async (_f, args) => {
              if (args.includes("--version")) return { stdout: "version: 1.1.0 (build 13000)\n", stderr: "" };
              if (args.includes("--help")) return { stdout: "--kv-unified --fit [on|off] --api-key-file F", stderr: "" };
              if (args.includes("--list-devices")) return { stdout: "Available devices:\n  CUDA0: RTX 4090 (24564 MiB, 24000 MiB free)\n", stderr: "" };
              return { stdout: "", stderr: "" };
            },
            spawner: () => {
              throw new Error("should not spawn");
            },
          });
          try {
            const ac2 = new AbortController();
            setTimeout(() => ac2.abort(), 30);
            await assert.rejects(
              () => abortMgr.ensureModelReady("glm-4", { acquireLease: true, signal: ac2.signal, waitTimeoutMs: 1_000 }),
              RuntimeBusyError,
            );
            await new Promise((r) => setTimeout(r, 80));
            const liveAfterAbort = await reg.readLiveEntries();
            const glmEntry = liveAfterAbort.find((e) => e.instanceKey === "TestOrg/GLM-4-GGUF@32768");
            assert.equal(glmEntry?.borrowers.length ?? 0, 0, "aborted caller must never leak a sibling borrower lease");
          } finally {
            await abortMgr.close();
          }
        } finally {
          siblingOwnerProc.kill("SIGKILL");
          siblingProc.kill("SIGKILL");
          siblingWorker.closeAllConnections?.();
          siblingWorker.close();
        }
      } finally {
        await mgr.close();
      }
    } finally {
      dummyOrphanProc.kill("SIGKILL");
      orphanServer.closeAllConnections?.();
      orphanServer.close();
    }
  });

  it("prevents addPendingLease self-deadlock on incompatible same-instanceKey and triggers 0 spurious nvidia-smi wakeups when an unwoken middle waiter aborts", async () => {
    const dir = await makeTempDir("ancilla-shard1-reg-");
    const dataDir = join(dir, "data");
    await mkdir(dataDir, { recursive: true });

    const { hfHub, fakeLlama, aliases } = await setupModelFixture(dir, {
      models: [
        { org: "AtomicChat", repo: "Qwen4-35B-A3B-Uncensored-GGUF", alias: "qwen4-uncensored", ctx: 65536 },
        { org: "TestOrg", repo: "GLM-4-GGUF", alias: "glm-4", ctx: 32768 },
        { org: "TestOrg", repo: "Model-C-GGUF", alias: "model-c", ctx: 32768 },
        { org: "TestOrg", repo: "Model-D-GGUF", alias: "model-d", ctx: 32768 },
      ],
    });

    // Worker returns 49152 for qwen4 (24576/slot < 65536) and 32768 for glm-4 (16384/slot < 32768 when parallel=2).
    const workerScript = join(dir, "worker-fit.mjs");
    await writeFile(
      workerScript,
      `
import http from "node:http";
const args = process.argv.slice(2);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const port = Number(val("--port") || "0");
const alias = val("--alias") || "model";
const slots = Number(val("--parallel") || "2");
const propsCtx = alias === "qwen4-uncensored" ? 49152 : 32768;
const srv = http.createServer((req, res) => {
  const u = new URL(req.url || "/", "http://127.0.0.1");
  if (u.pathname === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ model_alias: alias, total_slots: slots, default_generation_settings: { n_ctx: propsCtx } }));
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => { srv.closeAllConnections?.(); srv.close(() => process.exit(0)); });
`,
    );

    writeLocalRuntimeConfig(dataDir, {
      ...DEFAULT_LOCAL_RUNTIME_CONFIG,
      llamaServerPath: fakeLlama,
      hfCacheDir: hfHub,
      cohostPolicy: "always-evict",
      keepKvOnUnload: false,
      aliases,
    });

    let nvidiaSmiSpawns = 0;
    let spawnCount = 0;
    const alivePids = new Set<number>();
    const manager = new LocalRuntimeManager({
      dataDir,
      maxWaiters: 8,
      exec: async (file, args) => {
        if (file === "nvidia-smi") {
          nvidiaSmiSpawns += 1;
          if (args.some((a) => a.includes("query-compute-apps"))) {
            return {
              stdout: [...alivePids].map((pid) => `${pid}, GPU-0000, 21500`).join("\n"),
              stderr: "",
            };
          }
          const used = alivePids.size > 0 ? 22_000 : 100;
          return { stdout: `0, NVIDIA GeForce RTX 4090, ${used}, 24564, 5, 44, 20.0\n`, stderr: "" };
        }
        throw new Error("no tailscale");
      },
      runtimeExec: async (_f, args) => {
        if (args.includes("--version")) return { stdout: "version: 1.1.0 (build 13000)\n", stderr: "" };
        if (args.includes("--help")) {
          return { stdout: "--kv-unified --fit [on|off] --flash-attn [on|off|auto] --api-key-file F", stderr: "" };
        }
        if (args.includes("--list-devices")) return { stdout: "Available devices:\n  CUDA0: RTX 4090 (24564 MiB, 24000 MiB free)\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      spawner: (spec) => {
        spawnCount += 1;
        const child = spawn(process.execPath, [workerScript, ...spec.args], {
          env: spec.env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        if (child.pid) {
          const pid = child.pid;
          alivePids.add(pid);
          child.once("exit", () => alivePids.delete(pid));
        }
        return { child, ...(spec.apiKeyFile ? { apiKeyFile: spec.apiKeyFile } : {}) };
      },
      loadTimeoutMs: 10_000,
    });

    try {
      // 1a. strictContextLength: true with acquireLease: true on same instanceKey (@65536, effectiveContextLength=24576)
      await manager.ensureModelReady("qwen4-uncensored");
      const spawnsBeforeStrict = spawnCount;
      const strictHandle = await manager.ensureModelReady("qwen4-uncensored", {
        acquireLease: true,
        strictContextLength: true,
        waitTimeoutMs: 2_500,
      });
      assert.equal(spawnCount, spawnsBeforeStrict + 1, "must replace idle fitAdjusted instance cleanly without self-deadlock");
      strictHandle.releaseLease?.();

      // 1b. parallelSlots: 1 with acquireLease: true on same instanceKey (@32768, parallelSlots=2, fitAdjusted effective=16384)
      const hGlmFit = await manager.ensureModelReady("glm-4");
      assert.equal(hGlmFit.instance.parallelSlots, 2);
      assert.equal(hGlmFit.instance.effectiveContextLength, 16384);
      assert.equal(hGlmFit.instance.fitAdjusted, true);

      const spawnsBeforeSlot1 = spawnCount;
      const slot1Handle = await manager.ensureModelReady("glm-4", {
        acquireLease: true,
        parallelSlots: 1,
        waitTimeoutMs: 2_500,
      });
      assert.equal(spawnCount, spawnsBeforeSlot1 + 1, "must replace idle parallelSlots=2 instance with parallelSlots=1 cleanly without self-deadlock");
      assert.equal(slot1Handle.instance.parallelSlots, 1);

      // 2. Unwoken middle waiter aborting via AbortSignal must NOT cascade-wake queued waiters or call nvidia-smi.
      const order: string[] = [];
      const w1 = manager.ensureModelReady("qwen4-uncensored", { acquireLease: true, waitTimeoutMs: 5_000 }).then((h) => {
        order.push("w1");
        return h;
      });
      const acMiddle = new AbortController();
      const w2Abort = manager.ensureModelReady("model-c", {
        acquireLease: true,
        signal: acMiddle.signal,
        waitTimeoutMs: 5_000,
      });
      const w3 = manager.ensureModelReady("model-d", { acquireLease: true, waitTimeoutMs: 5_000 }).then((h) => {
        order.push("w3");
        return h;
      });

      // Let all 3 waiters settle into waitQueue, then snapshot nvidiaSmiSpawns.
      await new Promise((r) => setTimeout(r, 80));
      const baselineSmi = nvidiaSmiSpawns;

      acMiddle.abort();
      await assert.rejects(w2Abort, RuntimeBusyError);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(
        nvidiaSmiSpawns,
        baselineSmi,
        "aborting an unwoken middle waiter must trigger 0 spurious wakeups / nvidia-smi calls",
      );

      // Release slot1Handle -> w1 wakes and completes, then w3 completes in FIFO order.
      slot1Handle.releaseLease?.();
      const hW1 = await w1;
      hW1.releaseLease?.();
      const hW3 = await w3;
      hW3.releaseLease?.();
      assert.deepEqual(order, ["w1", "w3"]);
    } finally {
      await manager.close();
    }
  });
});

describe("What clients are told of a local model at work", () => {
  const model = { org: "TestOrg", repo: "GLM-4-GGUF", alias: "glm-4", ctx: 32768 };

  it("says once that it began to answer and once that it is done, through the pauses of one piece of work", async (t) => {
    const dir = await makeTempDir("ancilla-answering-");
    const dataDir = join(dir, "data");
    await mkdir(dataDir, { recursive: true });
    const { hfHub, fakeLlama, aliases } = await setupModelFixture(dir, { models: [model] });
    const workerScript = await writeMockWorkerScript(dir);
    writeLocalRuntimeConfig(dataDir, { ...DEFAULT_LOCAL_RUNTIME_CONFIG, llamaServerPath: fakeLlama, hfCacheDir: hfHub, keepKvOnUnload: false, aliases });

    let looked = 0;
    const told: boolean[] = [];
    const manager = new LocalRuntimeManager({
      dataDir,
      onAnsweringChange: () => void manager.knownStatus().then((status) => told.push(status.answering)),
      exec: async (_file, args) => {
        looked += 1;
        return { stdout: args.some((a) => a.includes("query-compute-apps")) ? "" : "0, NVIDIA GeForce RTX 4090, 100, 24564, 5, 44, 20.0\n", stderr: "" };
      },
      runtimeExec: async (_file, args) => {
        looked += 1;
        return { stdout: args.includes("--version") ? "version: 1.1.0 (build 13000)\n" : args.includes("--help") ? "--kv-unified --fit [on|off] --api-key-file F" : "", stderr: "" };
      },
      spawner: (spec) => ({
        child: spawn(process.execPath, [workerScript, ...spec.args], { env: spec.env, stdio: ["ignore", "pipe", "pipe"] }),
        ...(spec.apiKeyFile ? { apiKeyFile: spec.apiKeyFile } : {}),
      }),
      loadTimeoutMs: 10_000,
    });
    const ask = async () => (await manager.ensureModelReady("glm-4", { acquireLease: true })).releaseLease!;
    const pass = async (ms: number) => {
      t.mock.timers.tick(ms);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    };
    try {
      const first = await ask();
      assert.equal((await manager.status()).answering, true);
      assert.deepEqual(told, [true]);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      looked = 0;

      first();
      await pass(1_400);
      const second = await ask();
      const beside = await ask();
      second();
      await pass(60_000);
      assert.deepEqual(told, [true], "one of two is still being answered");
      beside();
      await pass(1_499);
      assert.deepEqual(told, [true]);
      await pass(1);
      assert.deepEqual(told, [true, false]);

      t.mock.timers.reset();
      assert.equal((await manager.fetchSlots("glm-4")).status, 200);
      assert.deepEqual(told, [true, false], "a question about the model is no answer by it");
      assert.equal(looked, 0, "telling it asks neither the graphics card nor the disk");

      t.mock.timers.enable({ apis: ["setTimeout"] });
      (await ask())();
      await pass(0);
      assert.deepEqual(told, [true, false, true]);
      await manager.close();
      await pass(60_000);
      assert.deepEqual(told, [true, false, true], "a manager that has closed has nothing more to say");
    } finally {
      t.mock.timers.reset();
      await manager.close();
    }
  });

  it("drops nothing that is cached for it, and sends the status whole, so that nobody has to ask", async () => {
    const dir = await makeTempDir("ancilla-answering-server-");
    const server = new AncillaServer({ port: 0, dataDir: dir, dataDirLock: false, exec: async () => ({ stdout: "", exitCode: 127 }) });
    const inner = server as unknown as {
      localRuntime: { onAnsweringChange(): void };
      orchestratorCatalogCache: unknown;
      fleetCache: unknown;
      emit(eventType: string, payload: { type: string; status: Record<string, unknown>; fleetInvalidated: boolean }): void;
    };
    try {
      const cached = [{}, {}];
      [inner.orchestratorCatalogCache, inner.fleetCache] = cached;
      const event = await new Promise<Parameters<typeof inner.emit>[1]>((resolve) => {
        inner.emit = (_eventType, payload) => resolve(payload);
        inner.localRuntime.onAnsweringChange();
      });
      assert.deepEqual([event.type, event.fleetInvalidated, event.status["answering"]], ["local-runtime-changed", false, false]);
      for (const part of ["models", "hardware", "instances"]) assert.ok(event.status[part], `a paired device reads the status again without its ${part}`);
      assert.deepEqual([inner.orchestratorCatalogCache, inner.fleetCache], cached);
      assert.ok(inner.orchestratorCatalogCache === cached[0] && inner.fleetCache === cached[1]);
    } finally {
      await server.close();
    }
  });
});
