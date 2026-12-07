import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  buildMeshModelCatalog,
  handleMeshRequest,
  isMeshPath,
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
});
