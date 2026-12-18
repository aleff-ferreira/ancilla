import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { handleMeshRequest, MeshCache, TailscaleIdentityVerifier } from "../src/companion/mesh.js";
import { ApiAgentHost, DEFAULT_RESTART_RETRY_DELAYS_MS } from "../src/providers/apiAgentHost.js";
import type { RuntimeExecFn } from "../src/runtime/binary.js";
import { DEFAULT_LOCAL_RUNTIME_CONFIG, writeLocalRuntimeConfig } from "../src/runtime/catalog.js";
import { LocalRuntimeManager, RuntimeBusyError, type LocalRuntimeSpawnerFn } from "../src/runtime/manager.js";
import { AncillaServer } from "../src/server.js";
import { OpenAiCompatibleProvider, type BrainEvent } from "../src/voice/brain.js";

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

describe("Local runtime shutdown, eviction race, and SSE recovery", () => {
  it("prevents blockedByStarting waiters from evicting a newly ready model before its requester holds and releases the lease", async () => {
    const dir = await makeTempDir("ancilla-rt-race-");
    const dataDir = join(dir, "data");
    const hfHub = join(dir, "hf");
    const fakeBinDir = join(dir, "bin");
    await mkdir(dataDir, { recursive: true });
    await mkdir(fakeBinDir, { recursive: true });

    const fakeLlamaBin = join(fakeBinDir, "llama-server");
    await writeFile(fakeLlamaBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    // Fake worker that takes ~260ms before /health returns 200 (exposing the cold-load race window).
    const mockWorker = join(dir, "slow-worker.mjs");
    await writeFile(
      mockWorker,
      `
import http from "node:http";
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1] || "0");
const alias = args[args.indexOf("--alias") + 1] || "model";
let ready = false;
setTimeout(() => { ready = true; }, 260);
const srv = http.createServer((req, res) => {
  const u = new URL(req.url || "/", "http://127.0.0.1");
  if (u.pathname === "/health") {
    res.writeHead(ready ? 200 : 503, { "content-type": "application/json" });
    res.end(JSON.stringify(ready ? { status: "ok" } : { error: { code: 503, message: "Loading model" } }));
    return;
  }
  if (u.pathname.startsWith("/slots/")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (u.pathname === "/v1/chat/completions") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "c1", model: alias, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok-" + alias } }] }));
    return;
  }
  res.writeHead(404).end();
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => srv.close(() => process.exit(0)));
`,
    );

    const modelADir = join(hfHub, "models--TestOrg--ModelA-27B-GGUF", "snapshots", "rev-a");
    const modelBDir = join(hfHub, "models--TestOrg--ModelB-27B-GGUF", "snapshots", "rev-b");
    await mkdir(modelADir, { recursive: true });
    await mkdir(modelBDir, { recursive: true });
    const fakeGguf = buildSyntheticGgufV3([
      { key: "general.architecture", type: "string", value: "llama" },
      { key: "llama.context_length", type: "uint32", value: 32768 },
    ]);
    // Write 16 MiB GGUFs + configure single small GPU so only 1 model can fit under exclusive cohostPolicy.
    await writeFile(join(modelADir, "ModelA-Q8_0.gguf"), Buffer.concat([fakeGguf, Buffer.alloc(1024)]));
    await writeFile(join(modelBDir, "ModelB-Q8_0.gguf"), Buffer.concat([fakeGguf, Buffer.alloc(1024)]));

    writeLocalRuntimeConfig(dataDir, {
      ...DEFAULT_LOCAL_RUNTIME_CONFIG,
      llamaServerPath: fakeLlamaBin,
      hfCacheDir: hfHub,
      cohostPolicy: "always-evict",
      keepKvOnUnload: false,
      aliases: [
        { name: "model-a", target: "TestOrg/ModelA-27B-GGUF", loadSettings: { contextLength: 8192 } },
        { name: "model-b", target: "TestOrg/ModelB-27B-GGUF", loadSettings: { contextLength: 8192 } },
      ],
    });

    const spawned: Array<{ alias: string; killed: boolean }> = [];
    const mockSpawner: LocalRuntimeSpawnerFn = (spec) => {
      const alias = spec.args[spec.args.indexOf("--alias") + 1] ?? "unknown";
      const rec = { alias, killed: false };
      spawned.push(rec);
      const child = spawn(process.execPath, [mockWorker, ...spec.args], {
        env: spec.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.once("exit", () => {
        rec.killed = true;
      });
      return { child, ...(spec.apiKeyFile ? { apiKeyFile: spec.apiKeyFile } : {}) };
    };

    const mockRuntimeExec: RuntimeExecFn = async (_file, args) => {
      if (args.includes("--version")) return { stdout: "version: 1.1.0 (build 13000)\n", stderr: "" };
      if (args.includes("--list-devices")) {
        return { stdout: "Available devices:\n  CUDA0: RTX 4090 (24564 MiB, 23000 MiB free)\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };

    const mockFleetExec = async (file: string) => {
      if (file === "nvidia-smi") {
        return { stdout: "0, NVIDIA GeForce RTX 4090, 100, 24564, 0, 45, 20.0\n", stderr: "" };
      }
      throw new Error("no tailscale");
    };

    const manager = new LocalRuntimeManager({
      dataDir,
      exec: mockFleetExec,
      runtimeExec: mockRuntimeExec,
      spawner: mockSpawner,
      loadTimeoutMs: 10_000,
    });

    try {
      // Request A starts cold-loading model-a with atomic lease acquisition.
      const reqAPromise = manager.ensureModelReady("model-a", { acquireLease: true });
      // Give A enough time to enter starting state before B arrives.
      await new Promise((r) => setTimeout(r, 80));
      // Request B concurrently demands model-b on the same exclusive GPU with a short wait budget.
      const reqBPromise = manager.ensureModelReady("model-b", { acquireLease: true, waitTimeoutMs: 350 });

      const [resA, resB] = await Promise.allSettled([reqAPromise, reqBPromise]);
      assert.equal(resA.status, "fulfilled", "Model A must finish loading without being evicted by competing Model B");
      assert.equal(resB.status, "rejected", "Model B must reject with RuntimeBusyError while Model A holds its lease past waitTimeoutMs");
      assert.ok(resB.reason instanceof RuntimeBusyError, `Expected RuntimeBusyError, got ${String(resB.reason)}`);
      assert.equal(resB.reason.retryable, true);

      const handleA = resA.value;
      assert.ok(handleA.releaseLease, "ensureModelReady({ acquireLease: true }) must return pre-acquired releaseLease");
      const liveA = manager.listInstances().find((i) => i.modelId === "model-a");
      assert.ok(liveA && liveA.status === "ready" && liveA.activeRequests === 1, "Model A must stay resident and leased");
      assert.equal(spawned.find((s) => s.alias === "model-a")?.killed, false, "Model A worker must not have been terminated");

      // Queued B waits while A is active, then wakes on A's release, evicts A, and loads B.
      const queuedB = manager.ensureModelReady("model-b", { acquireLease: true, waitTimeoutMs: 5_000 });
      await new Promise((r) => setTimeout(r, 60));
      handleA.releaseLease();
      const handleB = await queuedB;
      assert.equal(handleB.resolvedModelId, "model-b");
      assert.equal(manager.listInstances().some((i) => i.modelId === "model-b" && i.status === "ready"), true);
      handleB.releaseLease?.();
    } finally {
      await manager.close();
    }
  });

  it("closes the saveSlotBestEffort TOCTOU window so fast-path requests never route to a stopping worker", async () => {
    const dir = await makeTempDir("ancilla-rt-toctou-");
    const dataDir = join(dir, "data");
    const hfHub = join(dir, "hf");
    const fakeBinDir = join(dir, "bin");
    await mkdir(dataDir, { recursive: true });
    await mkdir(fakeBinDir, { recursive: true });

    const fakeLlamaBin = join(fakeBinDir, "llama-server");
    await writeFile(fakeLlamaBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    // Worker whose /slots/0?action=save sleeps 260ms before returning — simulating slow KV checkpointing.
    const slowSaveWorker = join(dir, "slow-save-worker.mjs");
    await writeFile(
      slowSaveWorker,
      `
import http from "node:http";
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1] || "0");
let shuttingDown = false;
const srv = http.createServer((req, res) => {
  const u = new URL(req.url || "/", "http://127.0.0.1");
  if (u.pathname === "/health") {
    res.writeHead(shuttingDown ? 503 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify(shuttingDown ? { error: { code: 503, message: "server is shutting down" } } : { status: "ok" }));
    return;
  }
  if (u.pathname.startsWith("/slots/") && u.searchParams.get("action") === "save") {
    setTimeout(() => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    }, 260);
    return;
  }
  if (u.pathname.startsWith("/slots/")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, port }));
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => {
  shuttingDown = true;
  srv.close(() => process.exit(0));
});
`,
    );

    const modelDir = join(hfHub, "models--TestOrg--SaveModel-GGUF", "snapshots", "rev-1");
    await mkdir(modelDir, { recursive: true });
    const fakeGguf = buildSyntheticGgufV3([
      { key: "general.architecture", type: "string", value: "llama" },
      { key: "llama.context_length", type: "uint32", value: 32768 },
    ]);
    await writeFile(join(modelDir, "SaveModel-Q8_0.gguf"), Buffer.concat([fakeGguf, Buffer.alloc(512)]));

    writeLocalRuntimeConfig(dataDir, {
      ...DEFAULT_LOCAL_RUNTIME_CONFIG,
      llamaServerPath: fakeLlamaBin,
      hfCacheDir: hfHub,
      keepKvOnUnload: true,
      aliases: [{ name: "save-model", target: "TestOrg/SaveModel-GGUF", loadSettings: { contextLength: 8192 } }],
    });

    const mockSpawner: LocalRuntimeSpawnerFn = (spec) => {
      const child = spawn(process.execPath, [slowSaveWorker, ...spec.args], {
        env: spec.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { child, ...(spec.apiKeyFile ? { apiKeyFile: spec.apiKeyFile } : {}) };
    };

    const mockRuntimeExec: RuntimeExecFn = async (_file, args) => {
      if (args.includes("--version")) return { stdout: "version: 1.1.0 (build 13000)\n", stderr: "" };
      if (args.includes("--list-devices")) {
        return { stdout: "Available devices:\n  CUDA0: RTX 4090 (24564 MiB, 23000 MiB free)\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };
    const mockFleetExec = async (file: string) => {
      if (file === "nvidia-smi") return { stdout: "0, NVIDIA GeForce RTX 4090, 100, 24564, 0, 45, 20.0\n", stderr: "" };
      throw new Error("no tailscale");
    };

    const manager = new LocalRuntimeManager({
      dataDir,
      exec: mockFleetExec,
      runtimeExec: mockRuntimeExec,
      spawner: mockSpawner,
      loadTimeoutMs: 10_000,
    });

    try {
      const first = await manager.ensureModelReady("save-model", { acquireLease: true });
      const firstPort = first.port;
      first.releaseLease?.();

      // Begin unloading (which awaits 260ms slow KV slot save before SIGTERM).
      const unloadPromise = manager.unloadIdleForExternalVram();
      // 60ms into the KV slot save, a new request arrives for the same model!
      await new Promise((r) => setTimeout(r, 60));
      const secondPromise = manager.ensureModelReady("save-model", { acquireLease: true });

      const [, second] = await Promise.all([unloadPromise, secondPromise]);
      assert.notEqual(
        second.port,
        firstPort,
        "Concurrent request during KV slot save must NEVER receive the stopping instance's port",
      );
      assert.equal(second.instance.status, "ready");
      // Verify the returned fresh worker is actually alive and serving 200 OK.
      const health = await fetch(`http://127.0.0.1:${second.port}/health`);
      assert.equal(health.status, 200);
      second.releaseLease?.();
    } finally {
      await manager.close();
    }
  });

  it("retries pre-header local 503 'server is shutting down' transparently in handleMeshRequest", async () => {
    let workerAOpened = 0;
    const dyingWorker = http.createServer((_req, res) => {
      workerAOpened += 1;
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: 503, message: "server is shutting down", type: "unavailable_error" } }));
    });
    const healthyWorker = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"index":0,"delta":{"content":"recovered-via-mesh"},"finish_reason":"stop"}]}\n\n');
      res.end("data: [DONE]\n\n");
    });

    await new Promise<void>((r) => dyingWorker.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => healthyWorker.listen(0, "127.0.0.1", r));
    const dyingPort = (dyingWorker.address() as { port: number }).port;
    const healthyPort = (healthyWorker.address() as { port: number }).port;

    let ensureCalls = 0;
    let activeLeases = 0;
    const fakeRuntime = {
      enabled: true,
      getStatus: async () => ({ enabled: true, catalog: [{ id: "qwen4-uncensored" }], instances: [] }),
      asFleetModelServer: async () => ({
        id: "ancilla-local:runtime",
        kind: "ancilla-local" as const,
        label: "Ancilla Local Runtime",
        baseUrl: "http://127.0.0.1/ancilla-local/v1",
        reachable: true,
        models: ["qwen4-uncensored"],
        modelDetails: {},
        activeModel: "qwen4-uncensored",
        requiresAuth: false,
      }),
      ensureModelReady: async () => {
        ensureCalls += 1;
        const port = ensureCalls === 1 ? dyingPort : healthyPort;
        activeLeases += 1;
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          activeLeases -= 1;
        };
        return {
          instance: { contextLength: 32768, parallelSlots: 2 },
          upstreamBaseUrl: `http://127.0.0.1:${port}/v1`,
          apiKey: "test-key",
          port,
          resolvedModelId: "qwen4-uncensored",
          acquireRequestLease: () => release,
          releaseLease: release,
        };
      },
    } as unknown as LocalRuntimeManager;

    const cache = new MeshCache();
    const meshSrv = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      void handleMeshRequest(req, res, u.pathname, {
        version: "0.43.0",
        localPort: 8787,
        backendConfig: () => ({ backendApiKeys: {} }),
        localRuntime: fakeRuntime,
        cache,
        verifier: new TailscaleIdentityVerifier({ exec: async () => { throw new Error("no ts"); } }),
        probe: async () => null,
      });
    });
    await new Promise<void>((r) => meshSrv.listen(0, "127.0.0.1", r));
    const meshPort = (meshSrv.address() as { port: number }).port;

    try {
      const resp = await fetch(`http://127.0.0.1:${meshPort}/api/mesh/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "qwen4-uncensored", stream: true, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(resp.status, 200, "mesh must transparently recover from pre-header 503 shutting down");
      const text = await resp.text();
      assert.match(text, /recovered-via-mesh/);
      assert.equal(workerAOpened, 1);
      assert.equal(ensureCalls, 2);
      assert.equal(activeLeases, 0, "all request leases must be released cleanly");
    } finally {
      meshSrv.closeAllConnections?.();
      dyingWorker.closeAllConnections?.();
      healthyWorker.closeAllConnections?.();
      await new Promise<void>((r) => meshSrv.close(() => r()));
      await new Promise<void>((r) => dyingWorker.close(() => r()));
      await new Promise<void>((r) => healthyWorker.close(() => r()));
    }
  });

  it("classifies mid-stream SSE 'server is shutting down' as retryable and retries HTTP 409 runtime_busy in OpenAiCompatibleProvider", async () => {
    const sseShutdown = new OpenAiCompatibleProvider({
      baseUrl: "http://127.0.0.1:19991/v1",
      model: "qwen4-uncensored",
      local: true,
      fetchImpl: async () =>
        new Response(
          'data: {"error":{"code":503,"message":"server is shutting down","type":"unavailable_error"}}\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    });
    const evs: BrainEvent[] = [];
    for await (const ev of sseShutdown.stream({ messages: [{ role: "user", content: "hi" }], tools: [], signal: AbortSignal.timeout(5000) })) {
      evs.push(ev);
    }
    const errEv = evs.find((e) => e.type === "error");
    assert.ok(errEv && errEv.type === "error");
    assert.equal(errEv.retryable, true, "mid-stream 'server is shutting down' must be retryable");

    const sseOverflow = new OpenAiCompatibleProvider({
      baseUrl: "http://127.0.0.1:19991/v1",
      model: "qwen4-uncensored",
      local: true,
      fetchImpl: async () =>
        new Response(
          'data: {"error":{"code":400,"message":"maximum context length exceeded"}}\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    });
    const overflowEvs: BrainEvent[] = [];
    for await (const ev of sseOverflow.stream({ messages: [{ role: "user", content: "hi" }], tools: [], signal: AbortSignal.timeout(5000) })) {
      overflowEvs.push(ev);
    }
    const ovErr = overflowEvs.find((e) => e.type === "error");
    assert.ok(ovErr && ovErr.type === "error");
    assert.equal(ovErr.retryable, false, "context overflow must stay non-retryable");
    assert.equal(ovErr.code, "context-overflow");

    // HTTP 409 runtime_busy retries automatically and succeeds on attempt 2.
    let busyAttempts = 0;
    const busyRecover = new OpenAiCompatibleProvider({
      baseUrl: "http://127.0.0.1:19991/v1",
      model: "qwen4-uncensored",
      local: true,
      fetchImpl: async () => {
        busyAttempts += 1;
        if (busyAttempts === 1) {
          return new Response(JSON.stringify({ error: { type: "runtime_busy", message: "GPUs busy" } }), { status: 409 });
        }
        return new Response(
          'data: {"choices":[{"index":0,"delta":{"content":"after-busy"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const out: string[] = [];
    for await (const ev of busyRecover.stream({ messages: [{ role: "user", content: "hi" }], tools: [], signal: AbortSignal.timeout(5000) })) {
      if (ev.type === "text") out.push(ev.delta);
    }
    assert.equal(out.join(""), "after-busy");
    assert.equal(busyAttempts, 2);
  });

  it("recovers automatically in ApiAgentHost when SSE emits 'server is shutting down' and interrupts active turns cleanly on close()", async () => {
    // 1. Mid-stream SSE shutdown on attempt 1 -> automatic retry -> turn succeeds on attempt 2!
    let roundAttempts = 0;
    const flakySrv = http.createServer((req, res) => {
      if (req.url?.includes("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "qwen4-uncensored" }] }));
        return;
      }
      if (!req.url?.includes("/chat/completions")) {
        res.writeHead(404).end();
        return;
      }
      roundAttempts += 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (roundAttempts === 1) {
        res.end('data: {"error":{"code":503,"message":"server is shutting down","type":"unavailable_error"}}\n\n');
        return;
      }
      res.write('data: {"choices":[{"index":0,"delta":{"content":"Recovered cleanly!"},"finish_reason":"stop"}]}\n\n');
      res.end("data: [DONE]\n\n");
    });
    await new Promise<void>((r) => flakySrv.listen(0, "127.0.0.1", r));
    const flakyPort = (flakySrv.address() as { port: number }).port;

    const workDir = await makeTempDir("ancilla-apihost-recover-");
    const host1 = new ApiAgentHost({
      accountName: "local",
      apiKind: "openai",
      baseUrl: `http://127.0.0.1:${flakyPort}/v1`,
      defaultModelId: "qwen4-uncensored",
      local: true,
      resolveApiKey: () => "test",
    });
    const completed1 = new Promise<{ terminal: string; error?: unknown }>((resolve) => {
      host1.connection.onNotification((n) => {
        if (n.method === "turn/completed") {
          const p = (n.params ?? {}) as Record<string, unknown>;
          resolve({ terminal: String(p["terminal"]), error: p["error"] });
        }
      });
    });

    try {
      await host1.start("test");
      const started = (await host1.connection.command("session/start", { workspaceRoot: workDir, modelId: "qwen4-uncensored" })) as {
        session: { sessionId: string };
      };
      await host1.connection.command("turn/start", {
        sessionId: started.session.sessionId,
        input: [{ type: "text", text: "Ping" }],
      });
      const result = await completed1;
      assert.equal(result.terminal, "completed", "ApiAgentHost must recover from transient 'server is shutting down' without failing the turn");
      assert.equal(roundAttempts, 2);
      const read = (await host1.connection.command("session/read", { sessionId: started.session.sessionId })) as {
        history: { items: Array<Record<string, unknown>> };
      };
      const agentMsg = read.history.items.find((i) => i["kind"] === "agentMessage");
      assert.equal(agentMsg?.["text"], "Recovered cleanly!");
    } finally {
      await host1.close();
      flakySrv.closeAllConnections?.();
      await new Promise<void>((r) => flakySrv.close(() => r()));
    }

    // 2. Active turn interrupted cleanly as 'cancelled' when ApiAgentHost.close() is invoked.
    const hangingResponses: http.ServerResponse[] = [];
    const hangingSrv = http.createServer((req, res) => {
      if (req.url?.includes("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "qwen4-uncensored" }] }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": keepalive\n\n");
      hangingResponses.push(res);
    });
    await new Promise<void>((r) => hangingSrv.listen(0, "127.0.0.1", r));
    const hangingPort = (hangingSrv.address() as { port: number }).port;

    const host2 = new ApiAgentHost({
      accountName: "local",
      apiKind: "openai",
      baseUrl: `http://127.0.0.1:${hangingPort}/v1`,
      defaultModelId: "qwen4-uncensored",
      local: true,
      resolveApiKey: () => "test",
    });
    const completed2 = new Promise<{ terminal: string }>((resolve) => {
      host2.connection.onNotification((n) => {
        if (n.method === "turn/completed") {
          const p = (n.params ?? {}) as Record<string, unknown>;
          resolve({ terminal: String(p["terminal"]) });
        }
      });
    });

    try {
      await host2.start("test");
      const started = (await host2.connection.command("session/start", { workspaceRoot: workDir, modelId: "qwen4-uncensored" })) as {
        session: { sessionId: string };
      };
      await host2.connection.command("turn/start", {
        sessionId: started.session.sessionId,
        input: [{ type: "text", text: "Wait forever" }],
      });
      await new Promise((r) => setTimeout(r, 80));
      await host2.close();
      const res2 = await Promise.race([
        completed2,
        new Promise<{ terminal: string }>((_, reject) => setTimeout(() => reject(new Error("turn did not settle on close")), 3000)),
      ]);
      assert.equal(res2.terminal, "cancelled", "ApiAgentHost.close() must cleanly cancel active turns instead of racing against worker shutdown");
    } finally {
      for (const r of hangingResponses) r.end();
      hangingSrv.closeAllConnections?.();
      await new Promise<void>((r) => hangingSrv.close(() => r()));
    }
  });

  it("does not self-deadlock when switching an idle model to a larger context alias with acquireLease=true", async () => {
    const dir = await makeTempDir("ancilla-rt-ctxswitch-");
    const dataDir = join(dir, "data");
    const hfHub = join(dir, "hf");
    const fakeBinDir = join(dir, "bin");
    await mkdir(dataDir, { recursive: true });
    await mkdir(fakeBinDir, { recursive: true });
    const fakeLlamaBin = join(fakeBinDir, "llama-server");
    await writeFile(fakeLlamaBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const worker = join(dir, "ctx-worker.mjs");
    await writeFile(
      worker,
      `
import http from "node:http";
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1] || "0");
const srv = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ status: "ok" }));
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => srv.close(() => process.exit(0)));
`,
    );
    const modelDir = join(hfHub, "models--TestOrg--Qwen4-GGUF", "snapshots", "rev-1");
    await mkdir(modelDir, { recursive: true });
    const fakeGguf = buildSyntheticGgufV3([
      { key: "general.architecture", type: "string", value: "llama" },
      { key: "llama.context_length", type: "uint32", value: 131072 },
    ]);
    await writeFile(join(modelDir, "Qwen4-Q8_0.gguf"), Buffer.concat([fakeGguf, Buffer.alloc(512)]));

    writeLocalRuntimeConfig(dataDir, {
      ...DEFAULT_LOCAL_RUNTIME_CONFIG,
      llamaServerPath: fakeLlamaBin,
      hfCacheDir: hfHub,
      cohostPolicy: "always-evict",
      keepKvOnUnload: false,
      aliases: [
        { name: "qwen4", target: "TestOrg/Qwen4-GGUF", loadSettings: { contextLength: 65536 } },
        { name: "qwen4-long", target: "TestOrg/Qwen4-GGUF", loadSettings: { contextLength: 131072 } },
      ],
    });

    const manager = new LocalRuntimeManager({
      dataDir,
      exec: async (file) => {
        if (file === "nvidia-smi") return { stdout: "0, RTX 4090, 100, 24564, 0, 45, 20.0\n", stderr: "" };
        throw new Error("no tailscale");
      },
      runtimeExec: async (_file, args) => {
        if (args.includes("--version")) return { stdout: "version: 1.1.0 (build 13000)\n", stderr: "" };
        return { stdout: "Available devices:\n  CUDA0: RTX 4090 (24564 MiB, 23000 MiB free)\n", stderr: "" };
      },
      spawner: (spec) => ({
        child: spawn(process.execPath, [worker, ...spec.args], { env: spec.env, stdio: ["ignore", "pipe", "pipe"] }),
        ...(spec.apiKeyFile ? { apiKeyFile: spec.apiKeyFile } : {}),
      }),
      loadTimeoutMs: 10_000,
    });

    try {
      const shortHandle = await manager.ensureModelReady("qwen4", { acquireLease: true });
      assert.equal(shortHandle.instance.contextLength, 65536);
      shortHandle.releaseLease?.();

      // Switching idle qwen4 (65K) -> qwen4-long (131K) with acquireLease=true MUST evict idle 65K cleanly, not self-deadlock!
      const longHandle = await manager.ensureModelReady("qwen4-long", { acquireLease: true });
      assert.equal(longHandle.instance.contextLength, 131072);
      assert.notEqual(longHandle.port, shortHandle.port);
      longHandle.releaseLease?.();

      // Conversely, requesting smaller qwen4 (65K) while 131K is warm reuses the 131K instance cleanly!
      const reused = await manager.ensureModelReady("qwen4", { acquireLease: true });
      assert.equal(reused.port, longHandle.port);
      reused.releaseLease?.();
    } finally {
      await manager.close();
    }
  });

  it("handles abrupt 503 mid-body socket close in handleMeshRequest without hanging or leaking leases, invalidating the dying port", async () => {
    const abrupt503Worker = http.createServer((_req, res) => {
      // Send 503 headers with Content-Length > 0 then abruptly destroy the TCP socket before ending!
      res.writeHead(503, { "content-type": "application/json", "content-length": "200" });
      res.write('{"error":{"code":503,"message":"server is shutting');
      res.socket?.destroy();
    });
    const healthyWorker = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"index":0,"delta":{"content":"recovered-after-abrupt-503"},"finish_reason":"stop"}]}\n\n');
      res.end("data: [DONE]\n\n");
    });

    await new Promise<void>((r) => abrupt503Worker.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => healthyWorker.listen(0, "127.0.0.1", r));
    const dyingPort = (abrupt503Worker.address() as { port: number }).port;
    const healthyPort = (healthyWorker.address() as { port: number }).port;

    let activeLeases = 0;
    const invalidatedPorts: number[] = [];
    let ensureCalls = 0;
    const fakeRuntime = {
      enabled: true,
      getStatus: async () => ({ enabled: true, catalog: [{ id: "qwen4-uncensored" }], instances: [] }),
      asFleetModelServer: async () => ({
        id: "ancilla-local:runtime",
        kind: "ancilla-local" as const,
        label: "Ancilla Local Runtime",
        baseUrl: "http://127.0.0.1/ancilla-local/v1",
        reachable: true,
        models: ["qwen4-uncensored"],
        modelDetails: {},
        activeModel: "qwen4-uncensored",
        requiresAuth: false,
      }),
      invalidateUnhealthyPort: async (port: number) => {
        invalidatedPorts.push(port);
        return true;
      },
      ensureModelReady: async () => {
        ensureCalls += 1;
        const port = ensureCalls === 1 ? dyingPort : healthyPort;
        activeLeases += 1;
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          activeLeases -= 1;
        };
        return {
          instance: { contextLength: 32768, parallelSlots: 2 },
          upstreamBaseUrl: `http://127.0.0.1:${port}/v1`,
          apiKey: "test-key",
          port,
          resolvedModelId: "qwen4-uncensored",
          acquireRequestLease: () => release,
          releaseLease: release,
        };
      },
    } as unknown as LocalRuntimeManager;

    const meshSrv = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      void handleMeshRequest(req, res, u.pathname, {
        version: "0.43.0",
        localPort: 8787,
        backendConfig: () => ({ backendApiKeys: {} }),
        localRuntime: fakeRuntime,
        cache: new MeshCache(),
        verifier: new TailscaleIdentityVerifier({ exec: async () => { throw new Error("no ts"); } }),
        probe: async () => null,
      });
    });
    await new Promise<void>((r) => meshSrv.listen(0, "127.0.0.1", r));
    const meshPort = (meshSrv.address() as { port: number }).port;

    try {
      const resp = await fetch(`http://127.0.0.1:${meshPort}/api/mesh/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "qwen4-uncensored", stream: true, messages: [{ role: "user", content: "hi" }] }),
        signal: AbortSignal.timeout(4000),
      });
      assert.equal(resp.status, 200);
      assert.match(await resp.text(), /recovered-after-abrupt-503/);
      assert.deepEqual(invalidatedPorts, [dyingPort], "must invalidate the dying port before retrying");
      assert.equal(activeLeases, 0, "all request leases must be released even after abrupt 503 disconnect");
    } finally {
      meshSrv.closeAllConnections?.();
      abrupt503Worker.closeAllConnections?.();
      healthyWorker.closeAllConnections?.();
      await new Promise<void>((r) => meshSrv.close(() => r()));
      await new Promise<void>((r) => abrupt503Worker.close(() => r()));
      await new Promise<void>((r) => healthyWorker.close(() => r()));
    }
  });

  it("retries pre-output SSE shutdown errors directly inside OpenAiCompatibleProvider and recovers multi-hop workstation restarts in ApiAgentHost", async () => {
    // 1. Direct OpenAiCompatibleProvider stream recovery on pre-output SSE "server is shutting down" (including string error form).
    let directAttempts = 0;
    const directProvider = new OpenAiCompatibleProvider({
      baseUrl: "http://127.0.0.1:19992/v1",
      model: "qwen4-uncensored",
      local: true,
      retryDelaysMs: [10, 20],
      fetchImpl: async () => {
        directAttempts += 1;
        if (directAttempts === 1) {
          return new Response('data: {"error":"server is shutting down"}\n\n', {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return new Response(
          'data: {"choices":[{"index":0,"delta":{"content":"direct-sse-recovered"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const directOut: string[] = [];
    for await (const ev of directProvider.stream({ messages: [{ role: "user", content: "hi" }], tools: [], signal: AbortSignal.timeout(3000) })) {
      if (ev.type === "text") directOut.push(ev.delta);
    }
    assert.equal(directOut.join(""), "direct-sse-recovered");
    assert.equal(directAttempts, 2);

    // 2. Multi-hop workstation restart: attempt 1 emits reasoning + SSE shutdown (forces ApiAgentHost retry),
    //    attempt 2 throws ECONNREFUSED ("could not be reached"), attempt 3 succeeds!
    let multiAttempt = 0;
    const workDir = await makeTempDir("ancilla-apihost-multihop-");
    const host = new ApiAgentHost({
      accountName: "remote-workstation",
      apiKind: "openai",
      baseUrl: "http://127.0.0.1:19993/v1",
      defaultModelId: "qwen4-uncensored",
      local: true,
      resolveApiKey: () => "test",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes("/models")) {
          return new Response(JSON.stringify({ object: "list", data: [{ id: "qwen4-uncensored" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        multiAttempt += 1;
        if (multiAttempt === 1) {
          return new Response(
            'data: {"choices":[{"index":0,"delta":{"reasoning_content":"thinking..."}}]}\n\n' +
              'data: {"error":{"code":503,"message":"server is shutting down","type":"unavailable_error"}}\n\n',
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        if (multiAttempt === 2) {
          throw new TypeError("fetch failed: ECONNREFUSED");
        }
        return new Response(
          'data: {"choices":[{"index":0,"delta":{"content":"Recovered across restart!"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const done = new Promise<{ terminal: string }>((resolve) => {
      host.connection.onNotification((n) => {
        if (n.method === "turn/completed") {
          resolve({ terminal: String(((n.params ?? {}) as Record<string, unknown>)["terminal"]) });
        }
      });
    });
    try {
      await host.start("test");
      const started = (await host.connection.command("session/start", { workspaceRoot: workDir, modelId: "qwen4-uncensored" })) as {
        session: { sessionId: string };
      };
      await host.connection.command("turn/start", {
        sessionId: started.session.sessionId,
        input: [{ type: "text", text: "Survive restart" }],
      });
      const res = await done;
      assert.equal(res.terminal, "completed");
      assert.equal(multiAttempt, 3);
    } finally {
      await host.close();
    }

    // 3. End-to-end AncillaServer.close({ freePortFirst: true }) pre-interrupts active ApiAgentHost turns before closing listener.
    const srv = new AncillaServer({
      port: 0,
      dataDir: ":memory:",
      home: await makeTempDir("ancilla-srv-close-"),
      musePath: "muse",
      exec: async () => ({ stdout: "", exitCode: 127 }),
      localRuntime: null,
    });
    await srv.listen();
    const hangingResponses2: http.ServerResponse[] = [];
    const hangSrv2 = http.createServer((req, res) => {
      if (req.url?.includes("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "qwen4-uncensored" }] }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": keepalive\n\n");
      hangingResponses2.push(res);
    });
    await new Promise<void>((r) => hangSrv2.listen(0, "127.0.0.1", r));
    const hangPort2 = (hangSrv2.address() as { port: number }).port;
    const embeddedHost = new ApiAgentHost({
      accountName: "embedded",
      apiKind: "openai",
      baseUrl: `http://127.0.0.1:${hangPort2}/v1`,
      defaultModelId: "qwen4-uncensored",
      local: true,
      resolveApiKey: () => "test",
    });
    const srvCompleted = new Promise<{ terminal: string }>((resolve) => {
      embeddedHost.connection.onNotification((n) => {
        if (n.method === "turn/completed") {
          resolve({ terminal: String(((n.params ?? {}) as Record<string, unknown>)["terminal"]) });
        }
      });
    });
    try {
      await embeddedHost.start("test");
      const hostsMap = (srv as unknown as { hosts: Map<string, { handle: unknown; manager: unknown; unsubscribe?: () => void }> }).hosts;
      hostsMap.set("test-api-host", { handle: embeddedHost, manager: { close: async () => undefined } });
      const started = (await embeddedHost.connection.command("session/start", { workspaceRoot: workDir, modelId: "qwen4-uncensored" })) as {
        session: { sessionId: string };
      };
      await embeddedHost.connection.command("turn/start", {
        sessionId: started.session.sessionId,
        input: [{ type: "text", text: "Hold stream" }],
      });
      await new Promise((r) => setTimeout(r, 60));
      await srv.close({ freePortFirst: true });
      const term = await Promise.race([
        srvCompleted,
        new Promise<{ terminal: string }>((_, reject) => setTimeout(() => reject(new Error("timeout")), 3000)),
      ]);
      assert.equal(term.terminal, "cancelled", "freePortFirst close must cleanly cancel active ApiAgentHost turns before tearing down sockets");
    } finally {
      for (const r of hangingResponses2) r.end();
      hangSrv2.closeAllConnections?.();
      await new Promise<void>((r) => hangSrv2.close(() => r()));
    }
  });

  it("recovers mid-stream partial-text 'server is shutting down' without duplicating emitted text, supports 4-retry restart backoff budget, and retries post-transient network errors in OpenAiCompatibleProvider", async () => {
    // 0. Verify default restart retry budget has 4 retries covering >= 16s for workstation restarts + large model reload.
    assert.equal(DEFAULT_RESTART_RETRY_DELAYS_MS.length, 4);
    const totalDefaultBackoffMs = DEFAULT_RESTART_RETRY_DELAYS_MS.reduce((sum, n) => sum + n, 0);
    assert.ok(totalDefaultBackoffMs >= 16_000, `expected >= 16s default restart retry budget, got ${totalDefaultBackoffMs}ms`);

    // 1. OpenAiCompatibleProvider retries ECONNREFUSED when transientAttempt > 0 after an earlier transient error,
    //    while NOT retrying RequestTimeoutError or initial (transientAttempt === 0) ECONNREFUSED.
    let netRetryAttempts = 0;
    const postTransientProvider = new OpenAiCompatibleProvider({
      baseUrl: "http://127.0.0.1:19994/v1",
      model: "qwen4-uncensored",
      local: true,
      retryDelaysMs: [10, 15],
      fetchImpl: async () => {
        netRetryAttempts += 1;
        if (netRetryAttempts === 1) {
          return new Response('data: {"error":{"code":503,"message":"server is shutting down"}}\n\n', {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (netRetryAttempts === 2) {
          const err = new TypeError("fetch failed");
          (err as unknown as { cause?: unknown }).cause = { code: "ECONNREFUSED", message: "connect ECONNREFUSED 127.0.0.1:8787" };
          throw err;
        }
        return new Response(
          'data: {"choices":[{"index":0,"delta":{"content":"survived-restart-network-hop"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const netOut: string[] = [];
    for await (const ev of postTransientProvider.stream({ messages: [{ role: "user", content: "hi" }], tools: [], signal: AbortSignal.timeout(3000) })) {
      if (ev.type === "text") netOut.push(ev.delta);
    }
    assert.equal(netOut.join(""), "survived-restart-network-hop");
    assert.equal(netRetryAttempts, 3);

    // Initial (attempt 0) ECONNREFUSED fails fast without sleeping/retrying inside OpenAiCompatibleProvider.
    let firstRefusedCalls = 0;
    const deadEndpointProvider = new OpenAiCompatibleProvider({
      baseUrl: "http://127.0.0.1:19995/v1",
      model: "qwen4-uncensored",
      local: true,
      retryDelaysMs: [10, 15],
      fetchImpl: async () => {
        firstRefusedCalls += 1;
        throw new TypeError("fetch failed: ECONNREFUSED");
      },
    });
    const deadEvs: BrainEvent[] = [];
    for await (const ev of deadEndpointProvider.stream({ messages: [{ role: "user", content: "hi" }], tools: [], signal: AbortSignal.timeout(3000) })) {
      deadEvs.push(ev);
    }
    assert.equal(firstRefusedCalls, 1, "attempt 0 ECONNREFUSED must not spin inside OpenAiCompatibleProvider");
    assert.equal(deadEvs[0]?.type, "error");

    // 2. Mid-stream narration BEFORE tool call interrupted by "server is shutting down" -> ECONNREFUSED ->
    //    model repeats the narration prefix and emits list_folder tool call -> zero duplicate text, tool runs, turn succeeds!
    const workDir = await makeTempDir("ancilla-apihost-partial-");
    await writeFile(join(workDir, "router-notes.txt"), "lan=192.168.8.1\n");
    const narration = "The uvicorn server on :3000 may be the backend. Let me inspect the workspace first.";
    let chatCalls = 0;
    const capturedRetryBodies: Array<Record<string, unknown>> = [];
    const host1 = new ApiAgentHost({
      accountName: "remote-workstation",
      apiKind: "openai",
      baseUrl: "http://127.0.0.1:19996/v1",
      defaultModelId: "qwen4-uncensored",
      local: true,
      resolveApiKey: () => "test",
      transientRetryDelaysMs: [10, 15, 20, 25],
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (u.includes("/models")) {
          return new Response(JSON.stringify({ object: "list", data: [{ id: "qwen4-uncensored" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        chatCalls += 1;
        if (typeof init?.body === "string") {
          capturedRetryBodies.push(JSON.parse(init.body) as Record<string, unknown>);
        }
        if (chatCalls === 1) {
          // Streams narration sentence, then workstation shuts down mid-stream before emitting the tool call!
          return new Response(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: narration } }] })}\n\n` +
              'data: {"error":{"code":503,"message":"server is shutting down","type":"unavailable_error"}}\n\n',
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        if (chatCalls === 2) {
          // Workstation is mid-restart.
          throw new TypeError("fetch failed: ECONNREFUSED");
        }
        if (chatCalls === 3) {
          // Model recovers, accidentally echoes the exact narration prefix, then emits a list_folder tool call!
          return new Response(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: narration } }] })}\n\n` +
              `data: ${JSON.stringify({
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [{ index: 0, id: "call_ls_1", type: "function", function: { name: "list_folder", arguments: '{"path":"."}' } }],
                    },
                    finish_reason: "tool_calls",
                  },
                ],
              })}\n\n` +
              "data: [DONE]\n\n",
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        // Round 2: after list_folder executes, emit final answer.
        return new Response(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Found router-notes.txt in the workspace." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const streamedDeltasByItem = new Map<string, string[]>();
    const done1 = new Promise<{ terminal: string }>((resolve) => {
      host1.connection.onNotification((n) => {
        const p = (n.params ?? {}) as Record<string, unknown>;
        if (n.method === "item/delta" && p["field"] === "text") {
          const id = String(p["itemId"]);
          const arr = streamedDeltasByItem.get(id) ?? [];
          arr.push(String(p["delta"]));
          streamedDeltasByItem.set(id, arr);
        }
        if (n.method === "turn/completed") {
          resolve({ terminal: String(p["terminal"]) });
        }
      });
    });
    try {
      await host1.start("test");
      const started = (await host1.connection.command("session/start", { workspaceRoot: workDir, modelId: "qwen4-uncensored", approvalMode: "allowAll" })) as {
        session: { sessionId: string };
      };
      await host1.connection.command("turn/start", {
        sessionId: started.session.sessionId,
        input: [{ type: "text", text: "Check the workspace files." }],
      });
      const res = await done1;
      assert.equal(res.terminal, "completed", "turn must recover from mid-stream partial-text shutdown and continue tool execution");
      assert.equal(chatCalls, 4);

      // Verify retry call preserved the already-emitted partial narration in history.
      const retryMsgs = (capturedRetryBodies[2]?.["messages"] as Array<{ role: string; content: string }>) ?? [];
      assert.ok(retryMsgs.some((m) => m.role === "assistant" && m.content === narration), "retry request must preserve already-emitted assistant narration");

      // Verify ZERO duplicate narration in session items OR streamed deltas, and tool ran cleanly!
      const read = (await host1.connection.command("session/read", { sessionId: started.session.sessionId })) as {
        history: { items: Array<Record<string, unknown>> };
      };
      const agentMsgs = read.history.items.filter((i) => i["kind"] === "agentMessage");
      assert.equal(agentMsgs.length, 2, "expected exactly 1 narration message + 1 final answer message");
      assert.equal(agentMsgs[0]?.["text"], narration, "narration must NOT be duplicated when retried model repeats prefix");
      assert.equal(agentMsgs[0]?.["status"], "completed");
      assert.equal(agentMsgs[1]?.["text"], "Found router-notes.txt in the workspace.");
      const narrationItemId = String(agentMsgs[0]?.["itemId"]);
      assert.equal((streamedDeltasByItem.get(narrationItemId) ?? []).join(""), narration, "streamed UI deltas must not duplicate emitted prefix");
      assert.ok(read.history.items.some((i) => i["kind"] === "toolCall" && i["tool"] === "list_folder" && i["status"] === "completed"));
    } finally {
      await host1.close();
    }

    // 3. 4-retry restart recovery with mid-sentence continuation + clean completion on exhausted partial-text retries!
    let longRestartCalls = 0;
    const host2 = new ApiAgentHost({
      accountName: "remote-workstation",
      apiKind: "openai",
      baseUrl: "http://127.0.0.1:19997/v1",
      defaultModelId: "qwen4",
      local: true,
      resolveApiKey: () => "test",
      transientRetryDelaysMs: [10, 15, 20, 25],
      fetchImpl: async (url) => {
        if (String(url).includes("/models")) {
          return new Response(JSON.stringify({ object: "list", data: [{ id: "qwen4" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        longRestartCalls += 1;
        if (longRestartCalls === 1) {
          return new Response(
            'data: {"choices":[{"index":0,"delta":{"content":"Checking router status."}}]}\n\n' +
              'data: {"error":{"code":503,"message":"server is shutting down"}}\n\n',
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        if (longRestartCalls === 2) throw new TypeError("fetch failed: ECONNREFUSED");
        if (longRestartCalls === 3) throw new TypeError("fetch failed: ECONNRESET");
        if (longRestartCalls === 4) {
          // Consume inner OpenAiCompatibleProvider retries by emitting a thought then SSE shutdown so ApiAgentHost sees attempt 4.
          return new Response(
            'data: {"choices":[{"index":0,"delta":{"reasoning_content":"reloading..."}}]}\n\n' +
              'data: {"error":{"code":503,"message":"Loading model"}}\n\n',
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        // Attempt 5 (4th retry!) succeeds with continuation sentence.
        return new Response(
          'data: {"choices":[{"index":0,"delta":{"content":"WireGuard route is active."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const done2 = new Promise<{ terminal: string }>((resolve) => {
      host2.connection.onNotification((n) => {
        if (n.method === "turn/completed") {
          resolve({ terminal: String(((n.params ?? {}) as Record<string, unknown>)["terminal"]) });
        }
      });
    });
    try {
      await host2.start("test");
      const started = (await host2.connection.command("session/start", { workspaceRoot: workDir, modelId: "qwen4" })) as {
        session: { sessionId: string };
      };
      await host2.connection.command("turn/start", {
        sessionId: started.session.sessionId,
        input: [{ type: "text", text: "Check router" }],
      });
      const res2 = await done2;
      assert.equal(res2.terminal, "completed", "must survive 4 transient retries across workstation restart + model reload");
      assert.equal(longRestartCalls, 5);
      const read2 = (await host2.connection.command("session/read", { sessionId: started.session.sessionId })) as {
        history: { items: Array<Record<string, unknown>> };
      };
      const msgs2 = read2.history.items.filter((i) => i["kind"] === "agentMessage");
      assert.equal(msgs2.length, 1);
      assert.equal(msgs2[0]?.["text"], "Checking router status. WireGuard route is active.");
      assert.equal(msgs2[0]?.["status"], "completed");
    } finally {
      await host2.close();
    }

    // 4. Exhausted partial-text interruptions cap cleanly (max 2 partial-text retries = 3 attempts)
    //    and ALWAYS complete the open agentMessage item instead of leaving it dangling inProgress!
    let capCalls = 0;
    const host3 = new ApiAgentHost({
      accountName: "remote-workstation",
      apiKind: "openai",
      baseUrl: "http://127.0.0.1:19998/v1",
      defaultModelId: "qwen4",
      local: true,
      resolveApiKey: () => "test",
      transientRetryDelaysMs: [10, 15, 20, 25],
      fetchImpl: async (url) => {
        if (String(url).includes("/models")) {
          return new Response(JSON.stringify({ object: "list", data: [{ id: "qwen4" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        capCalls += 1;
        return new Response(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `Chunk ${capCalls}.` } }] })}\n\n` +
            'data: {"error":{"code":503,"message":"server is shutting down"}}\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const done3 = new Promise<{ terminal: string }>((resolve) => {
      host3.connection.onNotification((n) => {
        if (n.method === "turn/completed") {
          resolve({ terminal: String(((n.params ?? {}) as Record<string, unknown>)["terminal"]) });
        }
      });
    });
    try {
      await host3.start("test");
      const started = (await host3.connection.command("session/start", { workspaceRoot: workDir, modelId: "qwen4" })) as {
        session: { sessionId: string };
      };
      await host3.connection.command("turn/start", {
        sessionId: started.session.sessionId,
        input: [{ type: "text", text: "Fail repeatedly" }],
      });
      const res3 = await done3;
      assert.equal(res3.terminal, "failed");
      assert.equal(capCalls, 3, "bounded to 2 partial-text retries (3 attempts total)");
      const read3 = (await host3.connection.command("session/read", { sessionId: started.session.sessionId })) as {
        history: { items: Array<Record<string, unknown>> };
      };
      const msgs3 = read3.history.items.filter((i) => i["kind"] === "agentMessage");
      assert.equal(msgs3.length, 1);
      assert.equal(msgs3[0]?.["status"], "completed", "open agentMessage must be completed even when retries exhaust");
      assert.equal(msgs3[0]?.["text"], "Chunk 1. Chunk 2. Chunk 3.");
    } finally {
      await host3.close();
    }
  });

  it("retries pre-header 503 'server is shutting down' / 'Loading model' on external local backends (unsloth, ollama) in handleMeshRequest without retrying non-transient 503", async () => {
    let unslothCalls = 0;
    const flakyUnsloth = http.createServer((_req, res) => {
      unslothCalls += 1;
      if (unslothCalls === 1) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: 503, message: "server is shutting down", type: "unavailable_error" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"index":0,"delta":{"content":"recovered-from-unsloth"},"finish_reason":"stop"}]}\n\n');
      res.end("data: [DONE]\n\n");
    });

    let nonTransientCalls = 0;
    const nonTransientOllama = http.createServer((_req, res) => {
      nonTransientCalls += 1;
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "GPU out of memory for requested context" } }));
    });

    await new Promise<void>((r) => flakyUnsloth.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => nonTransientOllama.listen(0, "127.0.0.1", r));
    const unslothPort = (flakyUnsloth.address() as { port: number }).port;
    const ollamaPort = (nonTransientOllama.address() as { port: number }).port;

    const fakeCache = {
      getCatalog: async () => ({
        models: ["unsloth-qwen4", "ollama-oom"],
        routesByModel: new Map([
          ["unsloth-qwen4", { modelId: "unsloth-qwen4", backendKind: "unsloth" as const, backendBaseUrl: `http://127.0.0.1:${unslothPort}/v1` }],
          ["ollama-oom", { modelId: "ollama-oom", backendKind: "ollama" as const, backendBaseUrl: `http://127.0.0.1:${ollamaPort}/v1` }],
        ]),
        orderedServers: [
          {
            id: "unsloth:local",
            kind: "unsloth" as const,
            label: "Unsloth Studio",
            baseUrl: `http://127.0.0.1:${unslothPort}/v1`,
            reachable: true,
            models: ["unsloth-qwen4"],
          },
          {
            id: "ollama:local",
            kind: "ollama" as const,
            label: "Ollama",
            baseUrl: `http://127.0.0.1:${ollamaPort}/v1`,
            reachable: true,
            models: ["ollama-oom"],
          },
        ],
        fetchedAt: Date.now(),
        keyFingerprint: "test",
      }),
      knownModelIds: () => ["unsloth-qwen4", "ollama-oom"],
      invalidate: () => undefined,
    } as unknown as MeshCache;

    const meshSrv = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      void handleMeshRequest(req, res, u.pathname, {
        version: "0.43.0",
        localPort: 8787,
        backendConfig: () => ({ backendApiKeys: {} }),
        cache: fakeCache,
        verifier: new TailscaleIdentityVerifier({ exec: async () => { throw new Error("no ts"); } }),
        probe: async () => null,
      });
    });
    await new Promise<void>((r) => meshSrv.listen(0, "127.0.0.1", r));
    const meshPort = (meshSrv.address() as { port: number }).port;

    try {
      const resp1 = await fetch(`http://127.0.0.1:${meshPort}/api/mesh/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "unsloth-qwen4", stream: true, messages: [{ role: "user", content: "hi" }] }),
        signal: AbortSignal.timeout(4000),
      });
      assert.equal(resp1.status, 200, "external local unsloth backend must recover from pre-header 503 shutting down");
      assert.match(await resp1.text(), /recovered-from-unsloth/);
      assert.equal(unslothCalls, 2);

      // Non-transient 503 body must NOT be retried and must pass through immediately.
      const resp2 = await fetch(`http://127.0.0.1:${meshPort}/api/mesh/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "ollama-oom", stream: true, messages: [{ role: "user", content: "hi" }] }),
        signal: AbortSignal.timeout(4000),
      });
      assert.equal(resp2.status, 503);
      assert.match(await resp2.text(), /GPU out of memory/);
      assert.equal(nonTransientCalls, 1);
    } finally {
      meshSrv.closeAllConnections?.();
      flakyUnsloth.closeAllConnections?.();
      nonTransientOllama.closeAllConnections?.();
      await new Promise<void>((r) => meshSrv.close(() => r()));
      await new Promise<void>((r) => flakyUnsloth.close(() => r()));
      await new Promise<void>((r) => nonTransientOllama.close(() => r()));
    }
  });

  it("handles synthesis-round partial-text continuation, mid-word/trailing-space/last-sentence dedup, partial->overflow single completion + user-ended history, abrupt mid-SSE mesh crash, and abort during 503 backoff", async () => {
    const workDir = await makeTempDir("ancilla-apihost-edge-");
    await writeFile(join(workDir, "note.txt"), "router-ok\n");

    // 1. Final synthesis round (maxToolRounds: 1) interrupted mid-summary -> continues without duplicate text or duplicate item/completed.
    let synthCalls = 0;
    const synthCompletedIds: string[] = [];
    const synthHost = new ApiAgentHost({
      accountName: "remote-workstation",
      apiKind: "openai",
      baseUrl: "http://127.0.0.1:19970/v1",
      defaultModelId: "qwen4",
      local: true,
      maxToolRounds: 1,
      transientRetryDelaysMs: [10, 15, 20, 25],
      resolveApiKey: () => "test",
      fetchImpl: async (url) => {
        if (String(url).includes("/models")) {
          return new Response(JSON.stringify({ object: "list", data: [{ id: "qwen4" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        synthCalls += 1;
        if (synthCalls === 1) {
          // Round 0 consumes the single tool round with list_folder.
          return new Response(
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [{ index: 0, id: "call_s1", type: "function", function: { name: "list_folder", arguments: '{"path":"."}' } }],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            })}\n\ndata: [DONE]\n\n`,
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        if (synthCalls === 2) {
          // Synthesis round streams partial summary, then hits "server is shutting down"!
          return new Response(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Workspace contains note.txt." } }] })}\n\n` +
              'data: {"error":{"code":503,"message":"server is shutting down"}}\n\n',
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        // Synthesis retry echoes prefix and finishes summary.
        return new Response(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Workspace contains note.txt. No issues remain." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const synthDone = new Promise<{ terminal: string }>((resolve) => {
      synthHost.connection.onNotification((n) => {
        const p = (n.params ?? {}) as Record<string, unknown>;
        if (n.method === "item/completed") {
          const item = p["item"] as Record<string, unknown> | undefined;
          if (item?.["kind"] === "agentMessage") synthCompletedIds.push(String(item["itemId"]));
        }
        if (n.method === "turn/completed") resolve({ terminal: String(p["terminal"]) });
      });
    });
    try {
      await synthHost.start("test");
      const s = (await synthHost.connection.command("session/start", { workspaceRoot: workDir, modelId: "qwen4", approvalMode: "allowAll" })) as {
        session: { sessionId: string };
      };
      await synthHost.connection.command("turn/start", { sessionId: s.session.sessionId, input: [{ type: "text", text: "Summarize files" }] });
      const res = await synthDone;
      assert.equal(res.terminal, "completed");
      assert.equal(synthCalls, 3);
      assert.equal(synthCompletedIds.length, 1, "synthesis agentMessage must emit item/completed exactly once");
      const read = (await synthHost.connection.command("session/read", { sessionId: s.session.sessionId })) as {
        history: { items: Array<Record<string, unknown>> };
      };
      const finalMsg = read.history.items.find((i) => i["kind"] === "agentMessage");
      assert.equal(finalMsg?.["text"], "Workspace contains note.txt. No issues remain.");
    } finally {
      await synthHost.close();
    }

    // 2. Mid-word ("The rou" -> "ter is up" and "The rou" -> "The router is up"), trailing-whitespace, and last-sentence echo dedup.
    const dedupCases: Array<{ first: string; second: string; want: string }> = [
      { first: "The rou", second: "ter is up.", want: "The router is up." },
      { first: "The rou", second: "The router is up.", want: "The router is up." },
      { first: "Checking router. ", second: "Checking router. Next step.", want: "Checking router. Next step." },
      {
        first: "First I checked DNS. Now let me inspect the firewall rules.",
        second: "Now let me inspect the firewall rules. Port 22 is open.",
        want: "First I checked DNS. Now let me inspect the firewall rules. Port 22 is open.",
      },
    ];
    for (let idx = 0; idx < dedupCases.length; idx += 1) {
      const c = dedupCases[idx]!;
      let callN = 0;
      const h = new ApiAgentHost({
        accountName: "local",
        apiKind: "openai",
        baseUrl: `http://127.0.0.1:${19971 + idx}/v1`,
        defaultModelId: "qwen4",
        local: true,
        transientRetryDelaysMs: [5, 5],
        resolveApiKey: () => "test",
        fetchImpl: async (url) => {
          if (String(url).includes("/models")) {
            return new Response(JSON.stringify({ object: "list", data: [{ id: "qwen4" }] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          callN += 1;
          if (callN === 1) {
            return new Response(
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: c.first } }] })}\n\n` +
                'data: {"error":{"code":503,"message":"server is shutting down"}}\n\n',
              { status: 200, headers: { "content-type": "text/event-stream" } },
            );
          }
          return new Response(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: c.second }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        },
      });
      const done = new Promise<string>((resolve) => {
        h.connection.onNotification((n) => {
          if (n.method === "turn/completed") resolve(String(((n.params ?? {}) as Record<string, unknown>)["terminal"]));
        });
      });
      try {
        await h.start("test");
        const s = (await h.connection.command("session/start", { workspaceRoot: workDir, modelId: "qwen4" })) as {
          session: { sessionId: string };
        };
        await h.connection.command("turn/start", { sessionId: s.session.sessionId, input: [{ type: "text", text: "Go" }] });
        assert.equal(await done, "completed");
        const read = (await h.connection.command("session/read", { sessionId: s.session.sessionId })) as {
          history: { items: Array<Record<string, unknown>> };
        };
        const msg = read.history.items.find((i) => i["kind"] === "agentMessage");
        assert.equal(msg?.["text"], c.want, `dedup case ${idx} mismatch`);
      } finally {
        await h.close();
      }
    }

    // 3. Partial-text interruption followed by context-overflow -> ZERO duplicate item/completed AND retry history ends with role=user!
    let ovCalls = 0;
    const ovCompletedIds: string[] = [];
    const ovBodies: Array<Record<string, unknown>> = [];
    const ovHost = new ApiAgentHost({
      accountName: "local",
      apiKind: "openai",
      baseUrl: "http://127.0.0.1:19976/v1",
      defaultModelId: "qwen4",
      local: true,
      transientRetryDelaysMs: [5, 5],
      resolveApiKey: () => "test",
      fetchImpl: async (url, init) => {
        if (String(url).includes("/models")) {
          return new Response(JSON.stringify({ object: "list", data: [{ id: "qwen4" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        ovCalls += 1;
        if (typeof init?.body === "string") ovBodies.push(JSON.parse(init.body) as Record<string, unknown>);
        if (ovCalls === 1) {
          return new Response(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Starting analysis." } }] })}\n\n` +
              'data: {"error":{"code":503,"message":"server is shutting down"}}\n\n',
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        if (ovCalls === 2) {
          return new Response(JSON.stringify({ error: { message: "maximum context length exceeded" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Compacted and done." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const ovDone = new Promise<string>((resolve) => {
      ovHost.connection.onNotification((n) => {
        const p = (n.params ?? {}) as Record<string, unknown>;
        if (n.method === "item/completed") {
          const item = p["item"] as Record<string, unknown> | undefined;
          if (item?.["kind"] === "agentMessage") ovCompletedIds.push(String(item["itemId"]));
        }
        if (n.method === "turn/completed") resolve(String(p["terminal"]));
      });
    });
    try {
      await ovHost.start("test");
      const s = (await ovHost.connection.command("session/start", { workspaceRoot: workDir, modelId: "qwen4" })) as {
        session: { sessionId: string };
      };
      await ovHost.connection.command("turn/start", {
        sessionId: s.session.sessionId,
        input: [{ type: "text", text: `Analyze ${"z".repeat(400)}` }],
      });
      assert.equal(await ovDone, "completed");
      assert.equal(ovCompletedIds.length, new Set(ovCompletedIds).size, "must never emit duplicate item/completed for the same agentMessage");
      const retryMsgs = (ovBodies[2]?.["messages"] as Array<{ role: string }>) ?? [];
      assert.equal(retryMsgs[retryMsgs.length - 1]?.role, "user", "post-compaction retry messages must end with role=user");
    } finally {
      await ovHost.close();
    }

    // 4. Abrupt mid-SSE upstream socket destroy behind handleMeshRequest emits a retryable SSE error frame instead of silent HTTP 200 EOF.
    const crashWorker = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream", "transfer-encoding": "chunked" });
      res.write('data: {"choices":[{"index":0,"delta":{"content":"Checking port 22"}}]}\n\n');
      setTimeout(() => {
        res.socket?.destroy();
      }, 25);
    });
    let abortable503Hits = 0;
    const slow503Unsloth = http.createServer((_req, res) => {
      abortable503Hits += 1;
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: 503, message: "server is shutting down" } }));
    });
    await new Promise<void>((r) => crashWorker.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => slow503Unsloth.listen(0, "127.0.0.1", r));
    const crashPort = (crashWorker.address() as { port: number }).port;
    const abortPort = (slow503Unsloth.address() as { port: number }).port;

    const fakeCache = {
      getCatalog: async () => ({
        models: ["unsloth-crash", "unsloth-503"],
        routesByModel: new Map([
          ["unsloth-crash", { modelId: "unsloth-crash", backendKind: "unsloth" as const, backendBaseUrl: `http://127.0.0.1:${crashPort}/v1` }],
          ["unsloth-503", { modelId: "unsloth-503", backendKind: "unsloth" as const, backendBaseUrl: `http://127.0.0.1:${abortPort}/v1` }],
        ]),
        orderedServers: [
          { id: "u1", kind: "unsloth" as const, label: "Unsloth", baseUrl: `http://127.0.0.1:${crashPort}/v1`, reachable: true, models: ["unsloth-crash"] },
          { id: "u2", kind: "unsloth" as const, label: "Unsloth2", baseUrl: `http://127.0.0.1:${abortPort}/v1`, reachable: true, models: ["unsloth-503"] },
        ],
        fetchedAt: Date.now(),
        keyFingerprint: "test",
      }),
      knownModelIds: () => ["unsloth-crash", "unsloth-503"],
      invalidate: () => undefined,
    } as unknown as MeshCache;

    let lastCloseListenerCount = -1;
    const meshSrv = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      void handleMeshRequest(req, res, u.pathname, {
        version: "0.43.0",
        localPort: 8787,
        backendConfig: () => ({ backendApiKeys: {} }),
        cache: fakeCache,
        verifier: new TailscaleIdentityVerifier({ exec: async () => { throw new Error("no ts"); } }),
        probe: async () => null,
      }).finally(() => {
        lastCloseListenerCount = res.listenerCount("close");
      });
    });
    await new Promise<void>((r) => meshSrv.listen(0, "127.0.0.1", r));
    const meshPort = (meshSrv.address() as { port: number }).port;

    try {
      const prov = new OpenAiCompatibleProvider({
        baseUrl: `http://127.0.0.1:${meshPort}/api/mesh/v1`,
        model: "unsloth-crash",
        local: true,
      });
      const evs: BrainEvent[] = [];
      for await (const ev of prov.stream({ messages: [{ role: "user", content: "hi" }], tools: [], signal: AbortSignal.timeout(3000) })) {
        evs.push(ev);
      }
      assert.ok(evs.some((e) => e.type === "text" && e.delta === "Checking port 22"));
      const errEv = evs.find((e) => e.type === "error");
      assert.ok(errEv && errEv.type === "error", "abrupt mid-SSE upstream disconnect must emit an error event, not silent done");
      assert.equal(errEv.retryable, true);

      // 5. Client abort during external local backend 503 backoff sleep cancels promptly with zero second attempt or leaked close listeners!
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 80);
      await assert.rejects(
        fetch(`http://127.0.0.1:${meshPort}/api/mesh/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "unsloth-503", stream: true, messages: [{ role: "user", content: "hi" }] }),
          signal: ac.signal,
        }),
      );
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(abortable503Hits, 1, "aborted client must cancel backoff sleep without issuing a second upstream retry");
      assert.equal(lastCloseListenerCount, 0, "handleMeshRequest must clean up res close listener on backoff abort");
    } finally {
      meshSrv.closeAllConnections?.();
      crashWorker.closeAllConnections?.();
      slow503Unsloth.closeAllConnections?.();
      await new Promise<void>((r) => meshSrv.close(() => r()));
      await new Promise<void>((r) => crashWorker.close(() => r()));
      await new Promise<void>((r) => slow503Unsloth.close(() => r()));
    }
  });
});
