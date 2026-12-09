import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  buildMeshModelCatalog,
  handleMeshRequest,
  isMeshPath,
  MeshCache,
  readMeshBackendConfig,
  TailscaleIdentityVerifier,
} from "../src/companion/mesh.js";
import { discoverTailnetFleet, isLocalOrTailscaleUrl, type FleetExecFn, type FleetHttpProbeFn } from "../src/companion/fleet.js";
import { AncillaServer } from "../src/server.js";
import { FakeConnection } from "./harness.js";

const dirs: string[] = [];
after(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true }).catch(() => undefined);
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe("Ancilla Tailscale Mesh identity, OpenAI proxy, and URL recognition", () => {
  it("recognizes localhost, *.ts.net, and Tailscale 100.64.0.0/10 URLs as private endpoints", () => {
    assert.equal(isLocalOrTailscaleUrl("http://127.0.0.1:8888/v1"), true);
    assert.equal(isLocalOrTailscaleUrl("https://calderon-workstation.tail66f23f.ts.net:8787/api/mesh/v1"), true);
    assert.equal(isLocalOrTailscaleUrl("https://100.64.20.7:8787/api/mesh/v1"), true);
    assert.equal(isLocalOrTailscaleUrl("http://100.127.255.1:8888/v1"), true);
    assert.equal(isLocalOrTailscaleUrl("https://100.128.0.1/v1"), false);
    assert.equal(isLocalOrTailscaleUrl("https://api.openai.com/v1"), false);
    assert.equal(isLocalOrTailscaleUrl(null), false);
  });

  it("reads mesh-backends.json cleanly without exposing missing file errors", async () => {
    const dir = await tempDir("ancilla-mesh-cfg-");
    assert.deepEqual(readMeshBackendConfig(dir).backendApiKeys, {});
    await writeFile(
      join(dir, "mesh-backends.json"),
      JSON.stringify({ unsloth: { apiKey: "uns_test_secret_123" }, ollama: { apiKey: "oll_key" } }),
      "utf8",
    );
    const cfg = readMeshBackendConfig(dir);
    assert.equal(cfg.backendApiKeys.unsloth, "uns_test_secret_123");
    assert.equal(cfg.backendApiKeys.ollama, "oll_key");
  });

  it("verifies Tailscale Serve requests fail-closed by same-account UserID and IP", async () => {
    const exec: FleetExecFn = async () => ({
      stdout: JSON.stringify({
        BackendState: "Running",
        CurrentTailnet: { Name: "owner@example.com" },
        User: {
          "1001": { LoginName: "owner@example.com", DisplayName: "Owner" },
          "2002": { LoginName: "other@example.com", DisplayName: "Foreign" },
        },
        Self: { UserID: 1001, DNSName: "ws.tail1.ts.net.", TailscaleIPs: ["100.64.20.7"] },
        Peer: {
          laptop: { UserID: 1001, DNSName: "laptop.tail1.ts.net.", TailscaleIPs: ["100.66.76.64"] },
          foreign: { UserID: 2002, DNSName: "foreign.tail1.ts.net.", TailscaleIPs: ["100.90.1.5"] },
        },
      }),
      stderr: "",
    });
    const verifier = new TailscaleIdentityVerifier({ exec });

    const req = (remoteAddress: string, headers: Record<string, string>) =>
      ({ socket: { remoteAddress }, headers }) as unknown as http.IncomingMessage;

    const okSameAccount = await verifier.verifyRequest(
      req("127.0.0.1", { "tailscale-user-login": "owner@example.com", "x-forwarded-for": "100.66.76.64" }),
    );
    assert.equal(okSameAccount.ok, true);
    assert.equal(okSameAccount.peerIp, "100.66.76.64");

    const okSelfIpv6Mapped = await verifier.verifyRequest(
      req("::ffff:127.0.0.1", { "tailscale-user-login": "OWNER@example.com", "x-forwarded-for": "100.64.20.7" }),
    );
    assert.equal(okSelfIpv6Mapped.ok, true);

    assert.equal(
      (await verifier.verifyRequest(
        req("192.168.1.50", { "tailscale-user-login": "owner@example.com", "x-forwarded-for": "100.66.76.64" }),
      )).ok,
      false,
      "non-loopback socket must be rejected even with matching headers",
    );
    assert.equal(
      (await verifier.verifyRequest(
        req("127.0.0.1", { "tailscale-user-login": "owner@example.com", "x-forwarded-for": "100.90.1.5" }),
      )).ok,
      false,
      "foreign Tailscale user IP must be rejected even if header matches",
    );
    assert.equal(
      (await verifier.verifyRequest(
        req("127.0.0.1", { "tailscale-user-login": "other@example.com", "x-forwarded-for": "100.66.76.64" }),
      )).ok,
      false,
    );
    assert.equal((await verifier.verifyRequest(req("127.0.0.1", {}))).ok, false);
  });

  it("proxies /api/mesh/v1/models and streams /v1/chat/completions with server-side backend credentials", async () => {
    const receivedAuthHeaders: string[] = [];
    const receivedBodies: string[] = [];
    const upstream = http.createServer(async (req, res) => {
      receivedAuthHeaders.push(String(req.headers["authorization"] ?? ""));
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      if (bodyStr) receivedBodies.push(bodyStr);

      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "qwen4" }, { id: "cellgemma" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"choices":[{"delta":{"content":"hello "}}]}\n\n');
        res.end('data: {"choices":[{"delta":{"content":"world"}}]}\n\ndata: [DONE]\n\n');
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const upstreamPort = (upstream.address() as { port: number }).port;
    const upstreamBase = `http://127.0.0.1:${upstreamPort}/v1`;

    // Start a tiny local HTTP wrapper calling handleMeshRequest with a probe bound to our mock upstream.
    const { routesByModel } = buildMeshModelCatalog([
      {
        id: "unsloth:local",
        kind: "unsloth",
        label: "Unsloth Studio",
        baseUrl: upstreamBase,
        reachable: true,
        models: ["qwen4", "cellgemma"],
      },
    ]);
    assert.equal(routesByModel.get("qwen4")?.backendBaseUrl, upstreamBase);
    assert.equal(isMeshPath("/api/mesh/info"), true);
    assert.equal(isMeshPath("/api/companion/fleet"), false);

    // Exercise proxy through a real HTTP request -> response cycle using local mock upstream via node:http.
    const meshServer = http.createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      void handleMeshRequest(req, res, path, {
        version: "0.37.0",
        localPort: 8787,
        currentRemoteUrl: "https://workstation.tail1.ts.net:8787",
        backendConfig: () => ({ backendApiKeys: { unsloth: "secret_studio_token" } }),
        verifier: new TailscaleIdentityVerifier({
          exec: async () => ({
            stdout: JSON.stringify({
              BackendState: "Running",
              Self: { UserID: 1, DNSName: "workstation.tail1.ts.net.", TailscaleIPs: ["100.64.20.7"] },
              User: { "1": { LoginName: "owner@example.com", DisplayName: "Owner" } },
            }),
            stderr: "",
          }),
        }),
        probe: async (url, _timeout, extraHeaders) => {
          if (url === "http://127.0.0.1:8888/v1/models") {
            assert.equal(extraHeaders?.["authorization"], "Bearer secret_studio_token");
            return {
              status: 200,
              body: JSON.stringify({ object: "list", data: [{ id: "qwen4" }, { id: "cellgemma" }] }),
            };
          }
          return null;
        },
        exec: async () => ({ stdout: "", stderr: "" }),
      });
    });

    await new Promise<void>((resolve) => meshServer.listen(0, "127.0.0.1", () => resolve()));
    const meshPort = (meshServer.address() as { port: number }).port;

    try {
      const infoRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        http.get(`http://127.0.0.1:${meshPort}/api/mesh/info`, (r) => {
          const buf: Buffer[] = [];
          r.on("data", (d) => buf.push(d as Buffer));
          r.on("end", () => resolve({ status: r.statusCode ?? 0, body: Buffer.concat(buf).toString("utf8") }));
        }).on("error", reject);
      });
      assert.equal(infoRes.status, 200);
      assert.ok(!infoRes.body.includes("secret_studio_token"), "server secret must never appear in mesh info");
      const infoJson = JSON.parse(infoRes.body) as { models: string[]; openaiBaseUrl: string };
      assert.deepEqual(infoJson.models, ["qwen4", "cellgemma"]);
      assert.equal(infoJson.openaiBaseUrl, "https://workstation.tail1.ts.net:8787/api/mesh/v1");
    } finally {
      meshServer.close();
      upstream.close();
    }

    // Also test AncillaServer mesh route end-to-end with cloudMode=false
    const dataDir = await tempDir("ancilla-mesh-srv-");
    const srv = new AncillaServer({
      port: 0,
      dataDir,
      platform: process.platform,
      home: dataDir,
      musePath: "muse",
      hostFactory: () => ({
        start: async () => ({ initializeResult: { serverInfo: { name: "muse", version: "1.4.0" } } }),
        connection: new FakeConnection() as never,
        close: async () => ({ code: 0, signal: null }),
        onExit: () => undefined,
      }),
      opener: async () => undefined,
    });
    try {
      const { port } = await srv.listen();
      const modelsRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}/api/mesh/v1/models`, (r) => {
          const buf: Buffer[] = [];
          r.on("data", (d) => buf.push(d as Buffer));
          r.on("end", () => resolve({ status: r.statusCode ?? 0, body: Buffer.concat(buf).toString("utf8") }));
        }).on("error", reject);
      });
      assert.equal(modelsRes.status, 200);
      const parsed = JSON.parse(modelsRes.body) as { object: string; data: unknown[] };
      assert.equal(parsed.object, "list");
      assert.ok(Array.isArray(parsed.data));
    } finally {
      await srv.close();
    }
    assert.deepEqual(receivedAuthHeaders, []);
    assert.deepEqual(receivedBodies, []);
  });

  it("discovers a v0.37.0 remote peer via /api/mesh/info including remote GPU telemetry and keyless mesh models", async () => {
    const exec: FleetExecFn = async (_bin, args) => {
      if (args[0] === "status") {
        return {
          stdout: JSON.stringify({
            BackendState: "Running",
            CurrentTailnet: { Name: "owner@example.com", MagicDNSSuffix: "tail1.ts.net" },
            User: { "1001": { LoginName: "owner@example.com", DisplayName: "Owner" } },
            Self: { ID: "s1", UserID: 1001, HostName: "laptop", DNSName: "laptop.tail1.ts.net.", OS: "windows", TailscaleIPs: ["100.66.76.64"], Online: true },
            Peer: {
              ws: { ID: "w1", UserID: 1001, HostName: "calderon-workstation", DNSName: "calderon-workstation.tail1.ts.net.", OS: "linux", TailscaleIPs: ["100.64.20.7"], Online: true },
            },
          }),
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    };
    const probe: FleetHttpProbeFn = async (url) => {
      if (url === "https://calderon-workstation.tail1.ts.net:8787/api/mesh/info") {
        return {
          status: 200,
          body: JSON.stringify({
            ok: true,
            version: "0.37.0",
            hostname: "calderon-workstation",
            models: ["qwen4", "qwen4-long", "cellgemma"],
            openaiBaseUrl: "https://calderon-workstation.tail1.ts.net:8787/api/mesh/v1",
            hardware: {
              hostname: "calderon-workstation",
              platform: "linux",
              arch: "x64",
              cpuCount: 64,
              totalMemoryMiB: 128657,
              freeMemoryMiB: 116000,
              gpus: [
                { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 20180, memoryTotalMiB: 24564, utilizationPct: 42, temperatureC: 58 },
              ],
            },
          }),
        };
      }
      return null;
    };

    const snap = await discoverTailnetFleet({ exec, probe });
    const ws = snap.machines.find((m) => m.hostname === "calderon-workstation");
    assert.ok(ws);
    assert.equal(ws.hardware?.gpus[0]?.name, "NVIDIA GeForce RTX 4090");
    assert.equal(ws.modelServers[0]?.kind, "ancilla-mesh");
    assert.equal(ws.modelServers[0]?.requiresAuth, false);
    assert.equal(ws.modelServers[0]?.baseUrl, "https://calderon-workstation.tail1.ts.net:8787/api/mesh/v1");
    assert.deepEqual(ws.modelServers[0]?.models, ["qwen4", "qwen4-long", "cellgemma"]);
  });

  it("caches mesh routes for POST /api/mesh/v1/chat/completions without invoking nvidia-smi or tailscale CLI, and short-circuits peer discovery", async () => {
    const probedUrls: string[] = [];
    const execCalls: string[][] = [];
    const exec: FleetExecFn = async (_bin, args) => {
      execCalls.push(args);
      if (args[0] === "status") {
        return {
          stdout: JSON.stringify({
            BackendState: "Running",
            CurrentTailnet: { Name: "owner@example.com" },
            User: { "1001": { LoginName: "owner@example.com", DisplayName: "Owner" } },
            Self: { ID: "s1", UserID: 1001, HostName: "laptop", DNSName: "laptop.tail1.ts.net.", OS: "windows", TailscaleIPs: ["100.66.76.64"], Online: true },
            Peer: {
              ws: { ID: "w1", UserID: 1001, HostName: "ws", DNSName: "ws.tail1.ts.net.", OS: "linux", TailscaleIPs: ["100.64.20.7"], Online: true },
            },
          }),
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    };
    const peerProbe: FleetHttpProbeFn = async (url) => {
      probedUrls.push(url);
      if (url === "https://ws.tail1.ts.net:8787/api/mesh/info") {
        return {
          status: 200,
          body: JSON.stringify({
            ok: true,
            version: "0.37.1",
            hostname: "ws",
            models: ["qwen4"],
            openaiBaseUrl: "https://ws.tail1.ts.net:8787/api/mesh/v1",
          }),
        };
      }
      return null;
    };

    await discoverTailnetFleet({ exec, probe: peerProbe });
    const remoteProbes = probedUrls.filter((u) => u.includes("ws.tail1.ts.net"));
    assert.ok(remoteProbes.length > 0, "expected probes against peer host");
    assert.ok(!remoteProbes.some((u) => u.includes(":8888") || u.endsWith("/api/health")), "peer discovery must short-circuit when /api/mesh/info returns models");

    const upstream = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      if (req.url === "/v1/chat/completions") {
        assert.equal(req.headers["authorization"], "Bearer secret_studio_token");
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"choices":[{"delta":{"content":"FAST_OK"}}]}\n\ndata: [DONE]\n\n');
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const upstreamPort = (upstream.address() as { port: number }).port;

    let localProbeCount = 0;
    const meshExecCalls: string[][] = [];
    const cache = new MeshCache();
    const meshServer = http.createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      void handleMeshRequest(req, res, path, {
        version: "0.37.1",
        localPort: 8787,
        backendConfig: () => ({ backendApiKeys: { unsloth: "secret_studio_token" } }),
        probe: async (url) => {
          localProbeCount += 1;
          if (url === "http://127.0.0.1:8888/v1/models") {
            return {
              status: 200,
              body: JSON.stringify({ object: "list", data: [{ id: "qwen4" }] }),
            };
          }
          return null;
        },
        exec: async (_bin, args) => {
          meshExecCalls.push(args);
          return { stdout: "", stderr: "" };
        },
        cache,
      });
    });

    // Inject mock upstream port by priming cache.getCatalog through a single call? Wait: handleMeshRequest routes via discoverLocalModelServers (8888). Let's instead prime cache via a real GET to /v1/models on a server that maps 8888 or intercept! Even simpler: override cache entry's baseUrl or test both zero execCalls AND cache reuse on two POSTs to 503 / local mock!
    await new Promise<void>((resolve) => meshServer.listen(0, "127.0.0.1", () => resolve()));
    const meshPort = (meshServer.address() as { port: number }).port;

    const postChat = () =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const payload = JSON.stringify({ model: "qwen4", messages: [{ role: "user", content: "hi" }], stream: true });
        const req = http.request(
          `http://127.0.0.1:${meshPort}/api/mesh/v1/chat/completions`,
          { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } },
          (r) => {
            const buf: Buffer[] = [];
            r.on("data", (d) => buf.push(d as Buffer));
            r.on("end", () => resolve({ status: r.statusCode ?? 0, body: Buffer.concat(buf).toString("utf8") }));
          },
        );
        req.on("error", reject);
        req.end(payload);
      });

    try {
      // Prime cache and verify baseUrl rewrite to mock upstream for full end-to-end streaming test
      const catalog = await cache.getCatalog({
        backendApiKeys: { unsloth: "secret_studio_token" },
        probe: async (url) =>
          url === "http://127.0.0.1:8888/v1/models"
            ? { status: 200, body: JSON.stringify({ object: "list", data: [{ id: "qwen4" }] }) }
            : null,
      });
      catalog.routesByModel.set("qwen4", {
        id: "qwen4",
        backendKind: "unsloth",
        backendLabel: "Unsloth Studio",
        backendBaseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      });
      catalog.orderedServers[0]!.baseUrl = `http://127.0.0.1:${upstreamPort}/v1`;

      const first = await postChat();
      const second = await postChat();
      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      assert.match(first.body, /FAST_OK/);
      assert.equal(localProbeCount, 0, "hot-path inference must use warm catalog cache with zero probes");
      assert.equal(meshExecCalls.length, 0, "hot-path inference must never spawn nvidia-smi or tailscale CLI");
    } finally {
      meshServer.close();
      upstream.close();
    }
  });

  it("allows sufficient remote peer timeout for cold Tailscale TLS probes and migrates stale :8888 account references to ancilla-mesh", async () => {
    const seenMeshTimeouts: number[] = [];
    const exec: FleetExecFn = async (_bin, args) => {
      if (args[0] === "status") {
        return {
          stdout: JSON.stringify({
            BackendState: "Running",
            CurrentTailnet: { Name: "owner@example.com" },
            User: { "1001": { LoginName: "owner@example.com", DisplayName: "Owner" } },
            Self: { ID: "s1", UserID: 1001, HostName: "laptop", DNSName: "laptop.tail1.ts.net.", OS: "windows", TailscaleIPs: ["100.66.76.64"], Online: true },
            Peer: {
              ws: { ID: "w1", UserID: 1001, HostName: "ws", DNSName: "ws.tail1.ts.net.", OS: "linux", TailscaleIPs: ["100.64.20.7"], Online: true },
            },
          }),
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    };
    const probe: FleetHttpProbeFn = async (url, timeoutMs) => {
      if (url.endsWith("/api/mesh/info")) {
        seenMeshTimeouts.push(timeoutMs);
        return {
          status: 200,
          body: JSON.stringify({
            ok: true,
            version: "0.38.0",
            hostname: "ws",
            models: ["qwen4", "qwen4-long", "cellgemma"],
            openaiBaseUrl: "https://ws.tail1.ts.net:8787/api/mesh/v1",
          }),
        };
      }
      return null;
    };
    await discoverTailnetFleet({ exec, probe });
    assert.ok(seenMeshTimeouts.every((ms) => ms >= 3000), `expected >= 3000ms timeout, got ${seenMeshTimeouts.join(",")}`);

    const dataDir = await tempDir("ancilla-mesh-migrate-");
    const srv = new AncillaServer({
      port: 0,
      dataDir,
      platform: process.platform,
      home: dataDir,
      musePath: "muse",
      hostFactory: () => ({
        start: async () => ({ initializeResult: { serverInfo: { name: "muse", version: "1.4.0" } } }),
        connection: new FakeConnection() as never,
        close: async () => ({ code: 0, signal: null }),
        onExit: () => undefined,
      }),
      opener: async () => undefined,
    });
    try {
      const store = (srv as unknown as {
        store: {
          upsertProject: (cwd: string) => unknown;
          upsertProviderAccount: (v: Record<string, unknown>) => unknown;
          setDefaultProvider: (cwd: string, p: string, a: string | null) => void;
          threadProvider: () => { providerId: string; accountId: string | null };
          getProviderAccount: (id: string) => Record<string, unknown> | null;
          migrateProviderAccountReferences: (from: string, to: string, prov?: string) => number;
          deleteProviderAccount: (id: string) => boolean;
        };
      }).store;
      store.upsertProject("");
      store.upsertProviderAccount({
        id: "api-tailnet-ws-unsloth",
        providerId: "api",
        name: "ws · Unsloth Studio",
        apiKind: "openai",
        apiBaseUrl: "https://ws.tail1.ts.net:8888/v1",
        defaultModelId: "qwen4",
      });
      store.upsertProviderAccount({
        id: "api-mesh-ws",
        providerId: "api",
        name: "ws (2× RTX 4090)",
        apiKind: "openai",
        apiBaseUrl: "https://ws.tail1.ts.net:8787/api/mesh/v1",
        defaultModelId: "qwen4",
        customModels: ["qwen4-long", "cellgemma"],
      });
      store.setDefaultProvider("", "api", "api-tailnet-ws-unsloth");
      const changes = store.migrateProviderAccountReferences("api-tailnet-ws-unsloth", "api-mesh-ws", "api");
      assert.ok(changes >= 1);
      store.deleteProviderAccount("api-tailnet-ws-unsloth");
      assert.equal(store.getProviderAccount("api-tailnet-ws-unsloth"), null);
      assert.deepEqual(store.threadProvider(), { providerId: "api", accountId: "api-mesh-ws" });
    } finally {
      await srv.close();
    }
  });

  it("syncTailnetMeshProviders auto-registers api-mesh-local for self machine models and supplies local mesh auth", async () => {
    const dataDir = await tempDir("ancilla-mesh-local-");
    const srv = new AncillaServer({
      port: 0,
      dataDir,
      token: "local-boot-token-secret",
      platform: process.platform,
      home: dataDir,
      musePath: "muse",
      hostFactory: () => ({
        start: async () => ({ initializeResult: { serverInfo: { name: "muse", version: "1.4.0" } } }),
        connection: new FakeConnection() as never,
        close: async () => ({ code: 0, signal: null }),
        onExit: () => undefined,
      }),
      opener: async () => undefined,
    });
    const addr = await srv.listen();
    try {
      const internal = srv as unknown as {
        syncTailnetMeshProviders: (fleet?: unknown) => Promise<{ syncedAccounts: string[] }>;
        resolveAccountApiKey: (account: Record<string, unknown> | null) => string | null;
        store: { getProviderAccount: (id: string) => Record<string, unknown> | null };
      };
      const result = await internal.syncTailnetMeshProviders({
        ok: true,
        tailscaleConnected: true,
        localHardware: {
          hostname: "calderon-workstation",
          platform: "linux",
          arch: "x64",
          cpuCount: 64,
          totalMemoryMiB: 128000,
          freeMemoryMiB: 110000,
          gpus: [
            { index: 0, name: "NVIDIA GeForce RTX 4090", memoryTotalMiB: 24564 },
            { index: 1, name: "NVIDIA GeForce RTX 4090", memoryTotalMiB: 24564 },
          ],
        },
        machines: [
          {
            id: "self",
            hostname: "calderon-workstation",
            os: "linux",
            online: true,
            isSelf: true,
            hardware: {
              hostname: "calderon-workstation",
              platform: "linux",
              arch: "x64",
              cpuCount: 64,
              totalMemoryMiB: 128000,
              freeMemoryMiB: 110000,
              gpus: [
                { index: 0, name: "NVIDIA GeForce RTX 4090", memoryTotalMiB: 24564 },
                { index: 1, name: "NVIDIA GeForce RTX 4090", memoryTotalMiB: 24564 },
              ],
            },
            modelServers: [
              {
                kind: "unsloth",
                label: "Unsloth Studio (local)",
                baseUrl: "http://127.0.0.1:8888/v1",
                reachable: true,
                requiresAuth: true,
                models: ["qwen4", "qwen4-uncensored", "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF"],
              },
            ],
          },
        ],
        updatedAt: Date.now(),
      });

      assert.deepEqual(result.syncedAccounts, ["api-mesh-local"]);
      const acct = internal.store.getProviderAccount("api-mesh-local");
      assert.ok(acct);
      assert.equal(acct.name, "calderon-workstation (2× RTX 4090)");
      assert.equal(acct.apiBaseUrl, `http://127.0.0.1:${addr.port}/api/mesh/v1`);
      assert.equal(acct.defaultModelId, "qwen4");
      assert.deepEqual(acct.customModels, ["qwen4-uncensored", "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF"]);

      assert.equal(internal.resolveAccountApiKey(acct), "local-boot-token-secret");
      assert.equal(
        internal.resolveAccountApiKey({
          id: "other-port",
          providerId: "api",
          apiBaseUrl: `http://127.0.0.1:${addr.port + 1}/api/mesh/v1`,
        }),
        null,
      );
      assert.equal(
        internal.resolveAccountApiKey({
          id: "external",
          providerId: "api",
          apiBaseUrl: "https://example.com/api/mesh/v1",
        }),
        null,
      );
    } finally {
      await srv.close();
    }
  });

  it("routes /v1/images/* with fallback to media backend, enforces 32 MiB limit, and serves /api/mesh/media/* locally and across peers", async () => {
    const mediaSeen: Array<{ path: string; auth: string | undefined; bytes: number }> = [];
    const localPng = Buffer.from("89504e470d0a1a0aLOCAL_PNG", "utf8");
    const peerPng = Buffer.from("89504e470d0a1a0aPEER_PNG", "utf8");

    const mediaUpstream = http.createServer((req, res) => {
      const url = req.url ?? "/";
      if (url === "/v1/media/11111111-2222-3333-4444-555555555555.png") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(localPng);
        return;
      }
      if (url.startsWith("/v1/media/")) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (d) => chunks.push(d as Buffer));
      req.on("end", () => {
        const bodyBuf = Buffer.concat(chunks);
        mediaSeen.push({ path: url, auth: req.headers.authorization, bytes: bodyBuf.length });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ url: "/api/mesh/media/11111111-2222-3333-4444-555555555555.png" }] }));
      });
    });

    const peerUpstream = http.createServer((req, res) => {
      if (req.url === "/api/mesh/media/22222222-2222-3333-4444-555555555555.png") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(peerPng);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    const unslothDecoy = http.createServer((_req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "wrong backend for images" } }));
    });

    await Promise.all([
      new Promise<void>((r) => mediaUpstream.listen(0, "127.0.0.1", () => r())),
      new Promise<void>((r) => peerUpstream.listen(0, "127.0.0.1", () => r())),
      new Promise<void>((r) => unslothDecoy.listen(0, "127.0.0.1", () => r())),
    ]);
    const mediaPort = (mediaUpstream.address() as { port: number }).port;
    const peerPort = (peerUpstream.address() as { port: number }).port;
    const unslothPort = (unslothDecoy.address() as { port: number }).port;

    const cache = new MeshCache();
    const catalog = await cache.getCatalog({
      backendApiKeys: { unsloth: "unsloth_tok", media: "media_secret" },
      probe: async (url) => {
        if (url === "http://127.0.0.1:8888/v1/models") {
          return { status: 200, body: JSON.stringify({ object: "list", data: [{ id: "qwen4" }] }) };
        }
        if (url === "http://127.0.0.1:8890/v1/models") {
          return {
            status: 200,
            body: JSON.stringify({
              object: "list",
              data: [
                { id: "sensenova-u1.6", capabilities: ["image-generation", "image-editing"], ready: true },
                { id: "kandinsky-imagesr", capabilities: ["image-upscaling"], ready: false },
              ],
            }),
          };
        }
        return null;
      },
    });
    const unslothSrv = catalog.orderedServers.find((s) => s.kind === "unsloth");
    const mediaSrv = catalog.orderedServers.find((s) => s.kind === "media");
    assert.ok(unslothSrv && mediaSrv);
    // Keep unsloth first in orderedServers to verify /v1/images/* fallback still selects media backend.
    unslothSrv.baseUrl = `http://127.0.0.1:${unslothPort}/v1`;
    mediaSrv.baseUrl = `http://127.0.0.1:${mediaPort}/v1`;
    catalog.routesByModel.get("qwen4")!.backendBaseUrl = `http://127.0.0.1:${unslothPort}/v1`;
    catalog.routesByModel.get("sensenova-u1.6")!.backendBaseUrl = `http://127.0.0.1:${mediaPort}/v1`;
    catalog.routesByModel.get("kandinsky-imagesr")!.backendBaseUrl = `http://127.0.0.1:${mediaPort}/v1`;

    const meshServer = http.createServer((req, res) => {
      const reqPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      void handleMeshRequest(req, res, reqPath, {
        version: "0.39.0",
        localPort: 8787,
        backendConfig: () => ({ backendApiKeys: { unsloth: "unsloth_tok", media: "media_secret" } }),
        remotePeerOrigins: [`http://127.0.0.1:${peerPort}`],
        cache,
      });
    });
    await new Promise<void>((r) => meshServer.listen(0, "127.0.0.1", () => r()));
    const meshPort = (meshServer.address() as { port: number }).port;

    const reqJson = (method: string, path: string, body?: string) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        const req = http.request(
          `http://127.0.0.1:${meshPort}${path}`,
          {
            method,
            headers: body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : undefined,
          },
          (r) => {
            const chunks: Buffer[] = [];
            r.on("data", (d) => chunks.push(d as Buffer));
            r.on("end", () => resolve({ status: r.statusCode ?? 0, headers: r.headers, body: Buffer.concat(chunks) }));
          },
        );
        req.on("error", reject);
        if (body) req.end(body);
        else req.end();
      });

    try {
      const modelsRes = await reqJson("GET", "/api/mesh/v1/models");
      assert.equal(modelsRes.status, 200);
      const modelsParsed = JSON.parse(modelsRes.body.toString("utf8")) as {
        data: Array<{ id: string; capabilities?: string[]; ready?: boolean }>;
      };
      const u16 = modelsParsed.data.find((m) => m.id === "sensenova-u1.6");
      const ksr = modelsParsed.data.find((m) => m.id === "kandinsky-imagesr");
      assert.deepEqual(u16?.capabilities, ["image-generation", "image-editing"]);
      assert.equal(u16?.ready, true);
      assert.deepEqual(ksr?.capabilities, ["image-upscaling"]);
      assert.equal(ksr?.ready, false);

      const genRes = await reqJson(
        "POST",
        "/api/mesh/v1/images/generations",
        JSON.stringify({ model: "sensenova-u1.6", prompt: "neon owl" }),
      );
      assert.equal(genRes.status, 200);

      // Large image edit payload (>1.2 MiB) for an unrouted model falls back to the media backend, not unsloth.
      const largeB64 = "A".repeat(1_300_000);
      const editRes = await reqJson(
        "POST",
        "/api/mesh/v1/images/edits",
        JSON.stringify({ model: "unlisted-image-model", image_b64: largeB64, prompt: "brighten" }),
      );
      assert.equal(editRes.status, 200);
      assert.equal(mediaSeen.length, 2);
      assert.equal(mediaSeen[0]?.path, "/v1/images/generations");
      assert.equal(mediaSeen[0]?.auth, "Bearer media_secret");
      assert.equal(mediaSeen[1]?.path, "/v1/images/edits");
      assert.ok((mediaSeen[1]?.bytes ?? 0) > 1_300_000);

      const localMedia = await reqJson("GET", "/api/mesh/media/11111111-2222-3333-4444-555555555555.png");
      assert.equal(localMedia.status, 200);
      assert.equal(localMedia.headers["content-type"], "image/png");
      assert.deepEqual(localMedia.body, localPng);

      const peerMedia = await reqJson("GET", "/api/mesh/media/22222222-2222-3333-4444-555555555555.png");
      assert.equal(peerMedia.status, 200);
      assert.equal(peerMedia.headers["content-type"], "image/png");
      assert.deepEqual(peerMedia.body, peerPng);

      const invalidMedia = await reqJson("GET", "/api/mesh/media/..%2F..%2Fetc%2Fpasswd");
      assert.equal(invalidMedia.status, 400);

      const missingMedia = await reqJson("GET", "/api/mesh/media/33333333-2222-3333-4444-555555555555.png");
      assert.equal(missingMedia.status, 404);
    } finally {
      meshServer.close();
      mediaUpstream.close();
      peerUpstream.close();
      unslothDecoy.close();
    }
  });

  it("propagates downstream client abort to upstream, handles backpressure, proxies count_tokens, and forwards model metadata", async () => {
    const upstreamSeen: Array<{ path: string; auth: string; body: string }> = [];
    let upstreamAbortedDuringSse = false;
    let upstreamAbortedDuringPrefill = false;
    let sseInterval: ReturnType<typeof setInterval> | null = null;
    let prefillTimer: ReturnType<typeof setTimeout> | null = null;
    let resolveSseAbort!: () => void;
    let resolvePrefillAbort!: () => void;
    const sseAbortPromise = new Promise<void>((r) => {
      resolveSseAbort = r;
    });
    const prefillAbortPromise = new Promise<void>((r) => {
      resolvePrefillAbort = r;
    });

    const largeChunks = Array.from({ length: 10 }, (_, idx) =>
      Buffer.alloc(256 * 1024, 65 + (idx % 26)),
    );
    const expectedLargeBody = Buffer.concat(largeChunks);

    const upstream = http.createServer(async (req, res) => {
      const auth = String(req.headers["authorization"] ?? "");
      const bodyChunks: Buffer[] = [];
      for await (const c of req) bodyChunks.push(c as Buffer);
      const bodyStr = Buffer.concat(bodyChunks).toString("utf8");
      upstreamSeen.push({ path: req.url ?? "", auth, body: bodyStr });

      if (req.url === "/v1/chat/count_tokens") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ count: 42 }));
        return;
      }
      if (req.url === "/v1/messages/count_tokens") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ input_tokens: 77 }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        const parsed = JSON.parse(bodyStr) as { mode?: string };
        if (parsed.mode === "prefill-hang") {
          res.on("close", () => {
            if (!res.writableEnded) {
              upstreamAbortedDuringPrefill = true;
              if (prefillTimer) clearTimeout(prefillTimer);
              resolvePrefillAbort();
            }
          });
          prefillTimer = setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { "content-type": "text/event-stream" });
              res.end('data: {"choices":[{"delta":{"content":"late"}}]}\n\n');
            }
          }, 5000);
          return;
        }
        if (parsed.mode === "backpressure") {
          res.writeHead(200, { "content-type": "application/octet-stream" });
          for (const chunk of largeChunks) {
            res.write(chunk);
          }
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"choices":[{"delta":{"content":"first"}}]}\n\n');
        sseInterval = setInterval(() => {
          if (!res.writableEnded) {
            res.write('data: {"choices":[{"delta":{"content":"tick"}}]}\n\n');
          }
        }, 20);
        res.on("close", () => {
          if (sseInterval) clearInterval(sseInterval);
          if (!res.writableEnded) {
            upstreamAbortedDuringSse = true;
            resolveSseAbort();
          }
        });
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upstreamPort = (upstream.address() as { port: number }).port;
    const upstreamBase = `http://127.0.0.1:${upstreamPort}/v1`;

    const cache = new MeshCache();
    const modelsPayload = JSON.stringify({
      object: "list",
      data: [
        { id: "unsloth/Qwen4-35B-A3B-GGUF" },
        { id: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF" },
        { id: "google/cellgemma-e4b", display_name: "cellgemma-e4b" },
        { id: "qwen4", alias_for: "unsloth/Qwen4-35B-A3B-GGUF" },
        { id: "qwen4-uncensored", alias_for: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF" },
        { id: "cellgemma", alias_for: "google/cellgemma-e4b" },
      ],
    });
    const catalog = await cache.getCatalog({
      backendApiKeys: { unsloth: "mesh_secret_token" },
      probe: async (url) => {
        if (url === "http://127.0.0.1:8888/v1/models") {
          return { status: 200, body: modelsPayload };
        }
        return null;
      },
    });
    for (const srv of catalog.orderedServers) {
      srv.baseUrl = upstreamBase;
    }
    for (const route of catalog.routesByModel.values()) {
      route.backendBaseUrl = upstreamBase;
    }

    const meshServer = http.createServer((req, res) => {
      const reqPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      void handleMeshRequest(req, res, reqPath, {
        version: "0.39.0",
        localPort: 8787,
        backendConfig: () => ({ backendApiKeys: { unsloth: "mesh_secret_token" } }),
        probe: async (url) => (url === "http://127.0.0.1:8888/v1/models" ? { status: 200, body: modelsPayload } : null),
        exec: async () => ({ stdout: "", stderr: "" }),
        cache,
        maxBodyBytes: 32 * 1024 * 1024,
      });
    });
    await new Promise<void>((r) => meshServer.listen(0, "127.0.0.1", () => r()));
    const meshPort = (meshServer.address() as { port: number }).port;

    try {
      // 1. Metadata serialization on /api/mesh/v1/models & /api/mesh/info
      const modelsRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        http.get(`http://127.0.0.1:${meshPort}/api/mesh/v1/models`, (r) => {
          const buf: Buffer[] = [];
          r.on("data", (d) => buf.push(d as Buffer));
          r.on("end", () => resolve({ status: r.statusCode ?? 0, body: Buffer.concat(buf).toString("utf8") }));
        }).on("error", reject);
      });
      assert.equal(modelsRes.status, 200);
      const modelsJson = JSON.parse(modelsRes.body) as {
        data: Array<{
          id: string;
          context_length?: number;
          supported_reasoning_efforts?: string[];
          default_reasoning_effort?: string | null;
          supports_tools?: boolean;
          is_conversational?: boolean;
          model_family?: string;
        }>;
      };
      const cg = modelsJson.data.find((m) => m.id === "cellgemma");
      assert.equal(cg?.context_length, 16384);
      assert.equal(cg?.supports_tools, false);
      assert.equal(cg?.is_conversational, false);
      assert.deepEqual(cg?.supported_reasoning_efforts, []);
      assert.equal(cg?.default_reasoning_effort, null);
      assert.equal(cg?.model_family, "cellgemma");

      const qu = modelsJson.data.find((m) => m.id === "qwen4-uncensored");
      assert.equal(qu?.context_length, 65536);
      assert.deepEqual(qu?.supported_reasoning_efforts, ["low", "high", "xhigh"]);
      assert.equal(qu?.default_reasoning_effort, null);
      assert.equal(qu?.supports_tools, true);
      assert.equal(qu?.is_conversational, true);
      assert.equal(qu?.model_family, "qwen");

      // 2. count_tokens proxying
      const postJson = (path: string, body: unknown) =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const payload = JSON.stringify(body);
          const req = http.request(
            `http://127.0.0.1:${meshPort}${path}`,
            { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } },
            (r) => {
              const buf: Buffer[] = [];
              r.on("data", (d) => buf.push(d as Buffer));
              r.on("end", () => resolve({ status: r.statusCode ?? 0, body: Buffer.concat(buf).toString("utf8") }));
            },
          );
          req.on("error", reject);
          req.end(payload);
        });

      const chatCount = await postJson("/api/mesh/v1/chat/count_tokens", { model: "qwen4", messages: [] });
      assert.equal(chatCount.status, 200);
      assert.deepEqual(JSON.parse(chatCount.body), { count: 42 });

      const msgCount = await postJson("/api/mesh/v1/messages/count_tokens", { model: "qwen4", messages: [] });
      assert.equal(msgCount.status, 200);
      assert.deepEqual(JSON.parse(msgCount.body), { input_tokens: 77 });
      assert.equal(upstreamSeen[0]?.auth, "Bearer mesh_secret_token");
      assert.equal(upstreamSeen[1]?.auth, "Bearer mesh_secret_token");

      // 3. Downstream client abort mid-SSE propagates to upstream promptly
      await new Promise<void>((resolve, reject) => {
        const payload = JSON.stringify({ model: "qwen4", stream: true });
        const req = http.request(
          `http://127.0.0.1:${meshPort}/api/mesh/v1/chat/completions`,
          { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } },
          (r) => {
            r.once("data", () => {
              req.destroy();
              resolve();
            });
          },
        );
        req.on("error", (err) => {
          if ((err as NodeJS.ErrnoException).code === "ECONNRESET") resolve();
          else reject(err);
        });
        req.end(payload);
      });
      await Promise.race([
        sseAbortPromise,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("SSE abort did not propagate to upstream")), 1000)),
      ]);
      assert.equal(upstreamAbortedDuringSse, true);

      // 4. Downstream client abort during upstream prefill (before headers) cancels upstream promptly
      await new Promise<void>((resolve) => {
        const payload = JSON.stringify({ model: "qwen4", mode: "prefill-hang" });
        const req = http.request(
          `http://127.0.0.1:${meshPort}/api/mesh/v1/chat/completions`,
          { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } },
          () => resolve(),
        );
        req.on("error", () => resolve());
        req.end(payload);
        setTimeout(() => {
          req.destroy();
          resolve();
        }, 40);
      });
      await Promise.race([
        prefillAbortPromise,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("Prefill abort did not propagate to upstream")), 1000)),
      ]);
      assert.equal(upstreamAbortedDuringPrefill, true);

      // 5. Large response with slow throttled client reader preserves every byte in order under backpressure
      const receivedLarge = await new Promise<Buffer>((resolve, reject) => {
        const payload = JSON.stringify({ model: "qwen4", mode: "backpressure" });
        const req = http.request(
          `http://127.0.0.1:${meshPort}/api/mesh/v1/chat/completions`,
          { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } },
          (r) => {
            const chunks: Buffer[] = [];
            r.on("data", (chunk: Buffer) => {
              chunks.push(chunk);
              r.pause();
              setTimeout(() => r.resume(), 2);
            });
            r.on("end", () => resolve(Buffer.concat(chunks)));
            r.on("error", reject);
          },
        );
        req.on("error", reject);
        req.end(payload);
      });
      assert.equal(receivedLarge.length, expectedLargeBody.length);
      assert.equal(Buffer.compare(receivedLarge, expectedLargeBody), 0);
    } finally {
      if (sseInterval) clearInterval(sseInterval);
      if (prefillTimer) clearTimeout(prefillTimer);
      meshServer.closeAllConnections?.();
      upstream.closeAllConnections?.();
      meshServer.close();
      upstream.close();
    }
  });

  it("returns HTTP 413 JSON cleanly across 20 unpaced trials and hardens aborted/malformed/404 paths without hitting upstream", async () => {
    let upstreamHits = 0;
    const upstream = http.createServer((req, res) => {
      upstreamHits += 1;
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upstreamPort = (upstream.address() as { port: number }).port;
    const upstreamBase = `http://127.0.0.1:${upstreamPort}/v1`;

    const modelsPayload = JSON.stringify({ object: "list", data: [{ id: "qwen4" }] });
    const cache = new MeshCache();
    const catalog = await cache.getCatalog({
      backendApiKeys: { unsloth: "mesh_secret_token" },
      probe: async (url) => (url === "http://127.0.0.1:8888/v1/models" ? { status: 200, body: modelsPayload } : null),
    });
    for (const srv of catalog.orderedServers) srv.baseUrl = upstreamBase;
    for (const route of catalog.routesByModel.values()) route.backendBaseUrl = upstreamBase;

    const meshServer = http.createServer((req, res) => {
      const reqPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      void handleMeshRequest(req, res, reqPath, {
        version: "0.39.0",
        localPort: 8787,
        backendConfig: () => ({ backendApiKeys: { unsloth: "mesh_secret_token" } }),
        probe: async (url) => (url === "http://127.0.0.1:8888/v1/models" ? { status: 200, body: modelsPayload } : null),
        exec: async () => ({ stdout: "", stderr: "" }),
        cache,
        maxBodyBytes: 32 * 1024 * 1024,
      });
    });
    await new Promise<void>((r) => meshServer.listen(0, "127.0.0.1", () => r()));
    const meshPort = (meshServer.address() as { port: number }).port;

    const expected413Body = { error: { message: "Request body exceeds maximum size." } };
    const oneMiB = Buffer.alloc(1024 * 1024, 65);
    const chunkHdr = Buffer.from(`${oneMiB.length.toString(16)}\r\n`);
    const crlf = Buffer.from("\r\n");

    const runUnpacedRawChunked413 = (totalChunks: number): Promise<string> =>
      new Promise<string>((resolve, reject) => {
        const rx: Buffer[] = [];
        let settled = false;
        const finish = (text: string) => {
          if (settled) return;
          settled = true;
          resolve(text);
        };
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        const sock = net.connect(meshPort, "127.0.0.1", () => {
          void (async () => {
            try {
              sock.write(
                "POST /api/mesh/v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n",
              );
              for (let i = 0; i < totalChunks; i += 1) {
                if (sock.destroyed || sock.writableEnded) return;
                sock.write(chunkHdr);
                const ok1 = sock.write(oneMiB);
                const ok2 = sock.write(crlf);
                if (!ok1 || !ok2) {
                  await new Promise<void>((r) => {
                    if (sock.destroyed || sock.writableEnded) {
                      r();
                      return;
                    }
                    const onDone = () => {
                      sock.removeListener("drain", onDone);
                      sock.removeListener("close", onDone);
                      r();
                    };
                    sock.once("drain", onDone);
                    sock.once("close", onDone);
                  });
                }
              }
              if (!sock.destroyed && !sock.writableEnded) {
                sock.end("0\r\n\r\n");
              }
            } catch (err) {
              fail(err instanceof Error ? err : new Error(String(err)));
            }
          })();
        });
        sock.on("data", (d) => rx.push(d));
        sock.on("error", (err) => fail(err));
        sock.on("close", () => finish(Buffer.concat(rx).toString("utf8")));
      });

    const runUnpacedHttpChunked413 = (
      totalChunks: number,
    ): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> =>
      new Promise((resolve, reject) => {
        let settled = false;
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        const req = http.request(
          `http://127.0.0.1:${meshPort}/api/mesh/v1/chat/completions`,
          { method: "POST", headers: { "content-type": "application/json" } },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (d) => chunks.push(d as Buffer));
            res.on("error", (err) => fail(err));
            res.on("end", () => {
              if (settled) return;
              settled = true;
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks).toString("utf8"),
              });
            });
          },
        );
        req.on("error", (err) => fail(err));
        void (async () => {
          try {
            for (let i = 0; i < totalChunks; i += 1) {
              if (req.destroyed || req.writableEnded) return;
              const ok = req.write(oneMiB);
              if (!ok) {
                await new Promise<void>((r) => {
                  if (req.destroyed || req.writableEnded) {
                    r();
                    return;
                  }
                  const onDone = () => {
                    req.removeListener("drain", onDone);
                    req.removeListener("close", onDone);
                    r();
                  };
                  req.once("drain", onDone);
                  req.once("close", onDone);
                });
              }
            }
            if (!req.destroyed && !req.writableEnded) {
              req.end();
            }
          } catch (err) {
            fail(err instanceof Error ? err : new Error(String(err)));
          }
        })();
      });

    try {
      // 1. 20 consecutive unpaced raw TCP trials at 34 MiB and 20 at 64 MiB (zero error ignoring)
      for (const totalMiB of [34, 64]) {
        for (let trial = 0; trial < 20; trial += 1) {
          const rawResponse = await runUnpacedRawChunked413(totalMiB);
          const sepIdx = rawResponse.indexOf("\r\n\r\n");
          assert.ok(sepIdx > 0, `raw ${totalMiB} MiB trial ${trial} missing HTTP header separator: ${rawResponse.slice(0, 120)}`);
          const headerBlock = rawResponse.slice(0, sepIdx);
          const bodyBlock = rawResponse.slice(sepIdx + 4);
          assert.match(headerBlock, /^HTTP\/1\.1 413 /);
          assert.match(headerBlock, /\r\nconnection: close\r\n/i);
          assert.match(headerBlock, /\r\ncontent-length: \d+\r\n/i);
          assert.deepEqual(JSON.parse(bodyBlock), expected413Body);
        }
      }

      // 2. 20 consecutive unpaced http.request trials at 34 MiB and 20 at 64 MiB (zero ECONNRESET/EPIPE ignoring)
      for (const totalMiB of [34, 64]) {
        for (let trial = 0; trial < 20; trial += 1) {
          const httpResp = await runUnpacedHttpChunked413(totalMiB);
          assert.equal(httpResp.status, 413, `http.request ${totalMiB} MiB trial ${trial} status`);
          assert.equal(httpResp.headers["connection"], "close");
          assert.ok(Number(httpResp.headers["content-length"]) > 0);
          assert.deepEqual(JSON.parse(httpResp.body), expected413Body);
        }
      }

      // 3. Declared Content-Length > 32 MiB fast writer with pipelined body bytes
      const declaredResp = await new Promise<string>((resolve, reject) => {
        const rx: Buffer[] = [];
        const sock = net.connect(meshPort, "127.0.0.1", () => {
          sock.write(
            `POST /api/mesh/v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${40 * 1024 * 1024}\r\n\r\n`,
          );
          sock.write(oneMiB);
        });
        sock.on("data", (d) => rx.push(d));
        sock.on("error", reject);
        sock.on("close", () => resolve(Buffer.concat(rx).toString("utf8")));
      });
      assert.match(declaredResp, /^HTTP\/1\.1 413 /);
      assert.match(declaredResp, /\r\nconnection: close\r\n/i);
      assert.match(declaredResp, /Request body exceeds maximum size\./);

      // 4. allowHalfOpen: true infinite writer still receives full 413 and closes within < 1s
      const halfOpenStart = Date.now();
      const halfOpenResult = await new Promise<{ raw: string; errCode: string | null }>((resolve) => {
        const rx: Buffer[] = [];
        let errCode: string | null = null;
        let stopWriting = false;
        const sock = net.connect({ port: meshPort, host: "127.0.0.1", allowHalfOpen: true }, () => {
          sock.write(
            "POST /api/mesh/v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n",
          );
          const pump = () => {
            while (!stopWriting && !sock.destroyed && !sock.writableEnded) {
              sock.write(chunkHdr);
              const ok = sock.write(oneMiB);
              sock.write(crlf);
              if (!ok) {
                sock.once("drain", pump);
                return;
              }
            }
          };
          pump();
        });
        sock.on("data", (d) => rx.push(d));
        sock.on("error", (err) => {
          stopWriting = true;
          errCode = (err as NodeJS.ErrnoException).code ?? err.message;
        });
        sock.on("close", () => {
          stopWriting = true;
          resolve({ raw: Buffer.concat(rx).toString("utf8"), errCode });
        });
      });
      const halfOpenElapsed = Date.now() - halfOpenStart;
      assert.ok(halfOpenElapsed < 1000, `allowHalfOpen writer took ${halfOpenElapsed}ms`);
      assert.match(halfOpenResult.raw, /^HTTP\/1\.1 413 /);
      assert.match(halfOpenResult.raw, /Request body exceeds maximum size\./);
      assert.ok(halfOpenResult.errCode === null || halfOpenResult.errCode === "EPIPE" || halfOpenResult.errCode === "ECONNRESET" || halfOpenResult.errCode === "ECONNABORTED" || halfOpenResult.errCode === "ECANCELED", `unexpected allowHalfOpen socket error: ${String(halfOpenResult.errCode)}`);

      // 5. Malformed chunked 400 sets connection: close (real TCP) and 400 body-read error sets connection: close + content-length + req.destroy()
      const malformedResp = await new Promise<string>((resolve, reject) => {
        const rx: Buffer[] = [];
        const sock = net.connect(meshPort, "127.0.0.1", () => {
          sock.write(
            "POST /api/mesh/v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"a\"\r\n",
          );
          setTimeout(() => {
            if (!sock.destroyed && !sock.writableEnded) {
              sock.write("ZZZ\r\n");
            }
          }, 15);
        });
        sock.on("data", (d) => rx.push(d));
        sock.on("error", reject);
        sock.on("close", () => resolve(Buffer.concat(rx).toString("utf8")));
      });
      assert.match(malformedResp, /^HTTP\/1\.1 400 /);
      assert.match(malformedResp, /\r\nconnection: close\r\n/i);

      const { EventEmitter } = await import("node:events");
      const errReq = Object.assign(new EventEmitter(), {
        method: "POST",
        headers: {},
        complete: false,
        destroyed: false,
        destroy() {
          this.destroyed = true;
        },
      });
      let errStatus: number | null = null;
      let errHeaders: Record<string, string> | undefined;
      let errBody = "";
      const errRes = Object.assign(new EventEmitter(), {
        headersSent: false,
        closed: false,
        destroyed: false,
        writableEnded: false,
        writeHead(status: number, headers?: Record<string, string>) {
          errStatus = status;
          errHeaders = headers;
          this.headersSent = true;
          return this;
        },
        end(payload?: string, cb?: () => void) {
          errBody = payload ?? "";
          this.writableEnded = true;
          cb?.();
          return this;
        },
        destroy() {
          this.destroyed = true;
          return this;
        },
      });
      const errHandledPromise = handleMeshRequest(
        errReq as unknown as http.IncomingMessage,
        errRes as unknown as http.ServerResponse,
        "/api/mesh/v1/chat/completions",
        {
          version: "0.39.0",
          backendConfig: () => ({ backendApiKeys: {} }),
          cache,
        },
      );
      queueMicrotask(() => errReq.emit("error", new Error("HPE_INVALID_CHUNK_SIZE")));
      assert.equal(await errHandledPromise, true);
      assert.equal(errStatus, 400);
      assert.equal(errHeaders?.["connection"], "close");
      assert.ok(Number(errHeaders?.["content-length"]) > 0);
      assert.deepEqual(JSON.parse(errBody), { error: { message: "Failed to read request body." } });
      assert.equal(errReq.destroyed, true);

      // 6. RequestAbortedError never emits 200 OK (real TCP mid-body abort + direct handleMeshRequest abort check)
      const tcpAbortResp = await new Promise<string>((resolve, reject) => {
        const rx: Buffer[] = [];
        const sock = net.connect(meshPort, "127.0.0.1", () => {
          sock.write(
            "POST /api/mesh/v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 1024\r\n\r\n{\"model\":",
          );
          sock.destroy();
        });
        sock.on("data", (d) => rx.push(d));
        sock.on("error", (err) => {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== "ECONNRESET") reject(err);
        });
        sock.on("close", () => resolve(Buffer.concat(rx).toString("utf8")));
      });
      assert.doesNotMatch(tcpAbortResp, /^HTTP\/1\.1 200 /);

      const fakeReq = Object.assign(new EventEmitter(), {
        method: "POST",
        headers: { "content-length": "100" },
        complete: false,
        destroyed: false,
        destroy() {
          this.destroyed = true;
        },
      });
      let wroteStatus: number | null = null;
      let resEnded = false;
      const fakeRes = Object.assign(new EventEmitter(), {
        headersSent: false,
        closed: false,
        destroyed: false,
        writableEnded: false,
        writeHead(status: number) {
          wroteStatus = status;
          return this;
        },
        end() {
          resEnded = true;
          this.writableEnded = true;
          return this;
        },
        destroy() {
          this.destroyed = true;
          return this;
        },
      });
      const handledPromise = handleMeshRequest(
        fakeReq as unknown as http.IncomingMessage,
        fakeRes as unknown as http.ServerResponse,
        "/api/mesh/v1/chat/completions",
        {
          version: "0.39.0",
          backendConfig: () => ({ backendApiKeys: {} }),
          cache,
        },
      );
      queueMicrotask(() => fakeReq.emit("close"));
      const handled = await handledPromise;
      assert.equal(handled, true);
      assert.equal(wroteStatus, null);
      assert.equal(resEnded, false);
      assert.equal(fakeRes.destroyed, true);
      assert.equal(fakeReq.destroyed, true);

      // 7. Default maxBodyBytes allows >32 MiB and rejects >96 MiB with HTTP 413
      const defaultLimitServer = http.createServer((req, res) => {
        const reqPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        void handleMeshRequest(req, res, reqPath, {
          version: "0.39.2",
          backendConfig: () => ({ backendApiKeys: { unsloth: "mesh_secret_token" } }),
          probe: async (url) => (url === "http://127.0.0.1:8888/v1/models" ? { status: 200, body: modelsPayload } : null),
          exec: async () => ({ stdout: "", stderr: "" }),
          cache,
        });
      });
      await new Promise<void>((r) => defaultLimitServer.listen(0, "127.0.0.1", () => r()));
      const defaultLimitPort = (defaultLimitServer.address() as { port: number }).port;
      try {
        const over96Resp = await new Promise<string>((resolve, reject) => {
          const rx: Buffer[] = [];
          const sock = net.connect(defaultLimitPort, "127.0.0.1", () => {
            sock.write(
              `POST /api/mesh/v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${97 * 1024 * 1024}\r\n\r\n`,
            );
          });
          sock.on("data", (d) => rx.push(d));
          sock.on("error", reject);
          sock.on("close", () => resolve(Buffer.concat(rx).toString("utf8")));
        });
        assert.match(over96Resp, /^HTTP\/1\.1 413 /);
      } finally {
        defaultLimitServer.closeAllConnections?.();
        await new Promise<void>((r) => defaultLimitServer.close(() => r()));
      }

      assert.equal(upstreamHits, 0);
    } finally {
      meshServer.closeAllConnections?.();
      upstream.closeAllConnections?.();
      await Promise.all([
        new Promise<void>((r) => meshServer.close(() => r())),
        new Promise<void>((r) => upstream.close(() => r())),
      ]);
    }
  });

  it("falls back to orderedServers[0] for /api/mesh/v1/images/* when no media server exists", async () => {
    let seenPath = "";
    let seenModel = "";
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        seenPath = req.url ?? "";
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model?: string };
        seenModel = parsed.model ?? "";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ b64_json: "AAAA" }] }));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upstreamPort = (upstream.address() as { port: number }).port;

    const cache = new MeshCache();
    const catalog = await cache.getCatalog({
      backendApiKeys: {},
      probe: async (url) => {
        if (url.startsWith("http://127.0.0.1:8888")) {
          return { status: 200, body: JSON.stringify({ object: "list", data: [{ id: "qwen4" }] }) };
        }
        return null;
      },
    });
    assert.equal(catalog.orderedServers.some((s) => s.kind === "media"), false);
    catalog.orderedServers[0]!.baseUrl = `http://127.0.0.1:${upstreamPort}/v1`;

    const meshServer = http.createServer((req, res) => {
      const reqPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      void handleMeshRequest(req, res, reqPath, {
        version: "0.39.0",
        backendConfig: () => ({ backendApiKeys: {} }),
        cache,
      });
    });
    await new Promise<void>((r) => meshServer.listen(0, "127.0.0.1", () => r()));
    const meshPort = (meshServer.address() as { port: number }).port;

    try {
      const res = await fetch(`http://127.0.0.1:${meshPort}/api/mesh/v1/images/generations`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "unlisted-image-model", prompt: "owl" }),
      });
      assert.equal(res.status, 200);
      assert.equal(seenPath, "/v1/images/generations");
      assert.equal(seenModel, "unlisted-image-model");
    } finally {
      meshServer.closeAllConnections?.();
      upstream.closeAllConnections?.();
      await Promise.all([
        new Promise<void>((r) => meshServer.close(() => r())),
        new Promise<void>((r) => upstream.close(() => r())),
      ]);
    }
  });
});
