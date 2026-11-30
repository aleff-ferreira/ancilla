import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { WebSocket } from "ws";
import { discoverLanIpv4 } from "../src/companion/discovery.js";
import { HotspotStartupPreference, type PrivateWifiAction } from "../src/companion/privateWifi.js";
import { handleCompanion, type CompanionRouteHost } from "../src/companion/routes.js";
import { CompanionTlsStore } from "../src/companion/tls.js";
import { CompanionTunnelAdapter, extractTryCloudflareUrl } from "../src/companion/tunnel.js";
import { AncillaServer } from "../src/server.js";
import { FakeConnection, rawRequest, send, start } from "./harness.js";

const dirs: string[] = [];
after(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true }).catch(() => undefined);
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

it("starts a saved hotspot only on an opted-in desktop open and preserves the preference after stopping", async () => {
  const dir = await tempDir("ancilla-hotspot-");
  const pref = new HotspotStartupPreference(dir, true);
  const actions: string[] = [];
  const host = {
    isServerAuthorized: true, hotspotStartup: pref,
    emit: (event: { type: string }) => { actions.push(event.type); },
    ensureTls: async () => { actions.push("tls"); return { tlsPort: 3443 }; },
    privateWifi: async (action: PrivateWifiAction) => {
      actions.push(action);
      return { state: action === "stop" ? "off" : "on" };
    },
  } as CompanionRouteHost;
  const call = (action: string, enabled?: unknown) => handleCompanion(host, {
    method: "POST", path: "/api/companion/private-wifi", query: new URLSearchParams(), body: async () => ({ action, enabled }),
  });
  assert.equal((await call("open"))?.status, 200);
  assert.equal((await call("set-startup", "true"))?.status, 400);
  assert.deepEqual(actions, []);
  await call("set-startup", true);
  assert.equal(new HotspotStartupPreference(dir, true).enabled, true);
  await call("open");
  assert.ok(pref.readyAt);
  await call("stop");
  assert.deepEqual(actions, ["tls", "start", "companion-hotspot-ready", "stop"]);
  assert.equal(pref.readyAt, undefined);
  assert.equal(pref.enabled, true);
  await call("set-startup", false);
  await call("open");
  assert.equal(new HotspotStartupPreference(dir, true).enabled, false);
  assert.equal(actions.length, 4);
});

function tlsRequest(
  port: number,
  path: string,
  opts: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    expectedPinSha256?: string;
  } = {},
): Promise<{ status: number; json: any; pin: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: opts.method ?? "GET",
        headers: {
          ...(opts.body ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(opts.body)) } : {}),
          ...(opts.headers ?? {}),
        },
        rejectUnauthorized: false,
      },
      (res) => {
        const tlsSock = res.socket as import("node:tls").TLSSocket;
        const peerCert = tlsSock.getPeerCertificate(true);
        const spki = new X509Certificate(peerCert.raw).publicKey.export({ type: "spki", format: "der" });
        const pin = `sha256/${createHash("sha256").update(spki).digest("base64")}`;
        if (opts.expectedPinSha256 && pin !== opts.expectedPinSha256) {
          res.resume();
          reject(new Error(`SPKI pin mismatch: expected ${opts.expectedPinSha256}, got ${pin}`));
          return;
        }
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c as Buffer));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: unknown = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* non-json */
          }
          resolve({ status: res.statusCode ?? 0, json, pin });
        });
      },
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe("Companion TLS identity and LAN discovery", () => {
  it("generates a pure-Node ECDSA P-256 X.509 v3 cert and preserves SPKI pin across LAN IP changes", async () => {
    const dir = await tempDir("ancilla-companion-tls-");
    const store = new CompanionTlsStore(dir);
    const first = store.ensureIdentity(["192.168.1.10"]);
    const cert1 = new X509Certificate(first.identity.certPem);
    assert.equal(cert1.verify(cert1.publicKey), true);
    assert.match(cert1.subjectAltName ?? "", /IP Address:192\.168\.1\.10/);
    assert.match(cert1.subjectAltName ?? "", /IP Address:127\.0\.0\.1/);
    assert.match(cert1.subjectAltName ?? "", /DNS:localhost/);

    const second = store.ensureIdentity(["192.168.1.99", "10.0.0.42"]);
    assert.equal(second.rotatedCert, true);
    assert.equal(second.identity.certPinSha256, first.identity.certPinSha256, "SPKI pin remains stable across DHCP changes");
    const cert2 = new X509Certificate(second.identity.certPem);
    assert.match(cert2.subjectAltName ?? "", /IP Address:192\.168\.1\.99/);
    assert.match(cert2.subjectAltName ?? "", /IP Address:10\.0\.0\.42/);

    // Reopening from disk preserves the exact certPem (cold-start reuse across ::1 vs 0:0:0:0:0:0:0:1)
    const reopened = new CompanionTlsStore(dir).ensureIdentity(["192.168.1.99", "10.0.0.42"]);
    assert.equal(reopened.rotatedCert, false);
    assert.equal(reopened.identity.certPinSha256, first.identity.certPinSha256);
    assert.equal(reopened.identity.certPem, second.identity.certPem, "cold-start CompanionTlsStore must reuse persisted cert without churn");

    // Exact SAN token matching: 10.0.0.42 must NOT falsely satisfy 10.0.0.4
    const subsetIp = new CompanionTlsStore(dir).ensureIdentity(["192.168.1.99", "10.0.0.4"]);
    assert.notEqual(subsetIp.identity.certPem, second.identity.certPem, "IP substring 10.0.0.42 must not match 10.0.0.4");
    assert.equal(subsetIp.identity.certPinSha256, first.identity.certPinSha256);

    const ips = discoverLanIpv4();
    assert.ok(Array.isArray(ips));
    for (const ip of ips) {
      assert.equal(ip.startsWith("127."), false);
      assert.equal(ip.startsWith("169.254."), false);
    }
  });
});

describe("Companion pairing, device tokens, LAN TLS isolation, and tunnel host admission", () => {
  it("restores an automatically chosen LAN port and pairing identity across restarts", async () => {
    const dataDir = await tempDir("ancilla-hotspot-port-");
    const options = { dataDir, companionTlsHost: "127.0.0.1", mdns: false };
    const first = await start(new FakeConnection(), options);
    const idle = await send(first.base, "/api/companion/connectivity", undefined, "GET");
    assert.equal(idle.json.tlsPort, undefined);
    const pairs = await Promise.all([0, 1].map(() => send(first.base, "/api/companion/pair/start", {})));
    for (const pair of pairs) assert.equal(pair.status, 200);
    const before = await send(first.base, "/api/companion/connectivity", undefined, "GET");
    assert.ok(before.json.tlsPort > 0);
    await first.server.close();
    const next = await start(new FakeConnection(), options);
    const afterRestart = await send(next.base, "/api/companion/connectivity", undefined, "GET");
    assert.equal(afterRestart.json.tlsPort, before.json.tlsPort);
    assert.equal(afterRestart.json.certPinSha256, before.json.certPinSha256);
    await next.server.close();
    const disabled = await start(new FakeConnection(), { ...options, companionTls: false });
    assert.equal((await send(disabled.base, "/api/companion/connectivity", undefined, "GET")).json.tlsPort, undefined);
  });

  it("enforces pairing security, LAN TLS auth even without --token, revocation, and tunnel dynamicTrustedHosts", async () => {
    const dir = await tempDir("ancilla-companion-srv-");
    const conn = new FakeConnection();
    const { base } = await start(conn, {
      dataDir: dir,
      token: null, // desktop tokenless mode!
      companionTls: true,
      companionTlsHost: "127.0.0.1",
      companionTlsPort: 0,
      mdns: false,
    });

    const startRes = await send(base, "/api/companion/pair/start", {});
    assert.equal(startRes.status, 200);
    assert.match(startRes.json.pairCode, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
    const qr = JSON.parse(startRes.json.qrPayload);
    assert.equal(qr.v, 1);
    assert.ok(qr.serverId.startsWith("srv_"));
    assert.ok(qr.certPinSha256.startsWith("sha256/"));

    const connRes = await send(base, "/api/companion/connectivity", undefined, "GET");
    assert.equal(connRes.status, 200);
    assert.ok(connRes.json.tlsPort > 0);
    const tlsPort = connRes.json.tlsPort as number;

    // Even when server has token === null, LAN TLS must reject unauthenticated requests
    const unauthSync = await tlsRequest(tlsPort, "/api/companion/sync", {
      expectedPinSha256: qr.certPinSha256,
    });
    assert.equal(unauthSync.status, 401);

    // Unauthenticated minimal /api/health works on LAN TLS without leaking owner diagnostics
    const tlsHealth = await tlsRequest(tlsPort, "/api/health", {
      expectedPinSha256: qr.certPinSha256,
    });
    assert.equal(tlsHealth.status, 200);
    assert.equal(tlsHealth.json.ok, true);
    assert.equal(tlsHealth.json.diagnostics, undefined);

    // Wrong pair code returns 401
    const badPair = await tlsRequest(tlsPort, "/api/companion/pair/complete", {
      method: "POST",
      body: JSON.stringify({ pairCode: "ZZZZ-ZZZZ" }),
    });
    assert.equal(badPair.status, 401);

    // Complete pairing over LAN TLS (unauthenticated except pairCode)
    const completeRes = await tlsRequest(tlsPort, "/api/companion/pair/complete", {
      method: "POST",
      body: JSON.stringify({ pairCode: startRes.json.pairCode, name: "Galaxy A55", platform: "android" }),
      expectedPinSha256: qr.certPinSha256,
    });
    assert.equal(completeRes.status, 200);
    assert.ok(completeRes.json.deviceId.startsWith("dev_"));
    assert.ok(completeRes.json.deviceToken.startsWith("anc_dev_"));
    assert.equal(completeRes.json.serverId, qr.serverId);
    assert.equal(completeRes.json.certPinSha256, qr.certPinSha256);

    const deviceId = completeRes.json.deviceId as string;
    const deviceToken = completeRes.json.deviceToken as string;

    const unauthorizedWifi = await tlsRequest(tlsPort, "/api/companion/private-wifi", {
      method: "POST", headers: { authorization: "Bearer " + deviceToken }, body: JSON.stringify({ action: "join" }),
      expectedPinSha256: qr.certPinSha256,
    });
    assert.ok([401, 403].includes(unauthorizedWifi.status));
    const invalidWifi = await send(base, "/api/companion/private-wifi", { action: "invalid" });
    assert.equal(invalidWifi.status, 400);

    // Replaying the single-use pairCode fails
    const replayPair = await tlsRequest(tlsPort, "/api/companion/pair/complete", {
      method: "POST",
      body: JSON.stringify({ pairCode: startRes.json.pairCode }),
    });
    assert.equal(replayPair.status, 401);

    // Device token authenticates LAN TLS requests
    const authConn = await tlsRequest(tlsPort, "/api/companion/connectivity", {
      headers: { authorization: `Bearer ${deviceToken}` },
      expectedPinSha256: qr.certPinSha256,
    });
    assert.equal(authConn.status, 200);

    // Device token CANNOT call admin-only endpoints (pair/start, devices list) or MCP
    const devStartPair = await tlsRequest(tlsPort, "/api/companion/pair/start", {
      method: "POST",
      headers: { authorization: `Bearer ${deviceToken}` },
      body: "{}",
    });
    assert.equal(devStartPair.status, 403);

    const devMcp = await rawRequest(base, "/api/assistant/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${deviceToken}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    assert.equal(devMcp.status, 401);

    // External tunnel adds remote hostname to dynamicTrustedHosts so unauthenticated pair/complete works over tunnel
    const start2 = await send(base, "/api/companion/pair/start", {});
    const tunnelStart = await send(base, "/api/companion/connectivity/tunnel", {
      action: "start",
      mode: "external",
      remoteUrl: "https://demo-ancilla.trycloudflare.com",
    });
    assert.equal(tunnelStart.status, 200);
    assert.equal(tunnelStart.json.tunnelStatus, "running");
    assert.equal(tunnelStart.json.remoteUrl, "https://demo-ancilla.trycloudflare.com");

    // Cross-site browser requests remain blocked even for pair/complete
    const crossSitePair = await rawRequest(base, "/api/companion/pair/complete", {
      method: "POST",
      headers: {
        host: "demo-ancilla.trycloudflare.com",
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "cors",
        "content-type": "application/json",
      },
      body: JSON.stringify({ pairCode: start2.json.pairCode }),
    });
    assert.equal(crossSitePair.status, 403);

    // Native client without Sec-Fetch-Site succeeds over tunnel Host
    const tunnelPair = await rawRequest(base, "/api/companion/pair/complete", {
      method: "POST",
      headers: {
        host: "demo-ancilla.trycloudflare.com",
        "content-type": "application/json",
      },
      body: JSON.stringify({ pairCode: start2.json.pairCode, name: "Tunnel Phone" }),
    });
    assert.equal(tunnelPair.status, 200);

    // Stopping the tunnel removes the dynamic host
    const tunnelStop = await send(base, "/api/companion/connectivity/tunnel", { action: "stop" });
    assert.equal(tunnelStop.status, 200);
    assert.equal(tunnelStop.json.tunnelStatus, "inactive");
    const staleHost = await rawRequest(base, "/api/companion/pair/complete", {
      method: "POST",
      headers: { host: "demo-ancilla.trycloudflare.com", "content-type": "application/json" },
      body: JSON.stringify({ pairCode: "AAAA-BBBB" }),
    });
    assert.equal(staleHost.status, 403);

    // Listing and revoking devices invalidates deviceToken immediately
    const listRes = await send(base, "/api/companion/devices", undefined, "GET");
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.devices.length, 2);

    const revokeRes = await send(base, `/api/companion/devices/${deviceId}/revoke`, {});
    assert.equal(revokeRes.status, 200);

    const afterRevoke = await tlsRequest(tlsPort, "/api/companion/connectivity", {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(afterRevoke.status, 401);
  });

  it("blocks unauthenticated tunnel and proxy-forwarded requests when token is null while allowing pair/complete and minimal health", async () => {
    const dir = await tempDir("ancilla-companion-tunnel-auth-");
    const conn = new FakeConnection();
    const { base } = await start(conn, {
      dataDir: dir,
      token: null,
      allowOrigins: ["https://allowed.example"],
      companionTls: false,
      mdns: false,
    });

    const tunnelHost = "tokenless-guard.trycloudflare.com";
    const startPair = await send(base, "/api/companion/pair/start", {});
    assert.equal(startPair.status, 200);
    const tunnelStart = await send(base, "/api/companion/connectivity/tunnel", {
      action: "start",
      mode: "external",
      remoteUrl: `https://${tunnelHost}`,
    });
    assert.equal(tunnelStart.status, 200);
    assert.equal(tunnelStart.json.tunnelStatus, "running");

    // Local desktop loopback without tunnel host or forwarding headers continues to work
    const localSessions = await rawRequest(base, "/api/sessions");
    assert.equal(localSessions.status, 200);
    const localHealth = await rawRequest(base, "/api/health");
    assert.equal(localHealth.status, 200);
    assert.ok(localHealth.json.diagnostics);

    // Requests arriving with dynamicTrustedHosts tunnel Host without auth must be rejected (except pair/complete and minimal health)
    for (const [method, path, body] of [
      ["GET", "/api/companion/sync", undefined],
      ["GET", "/api/companion/devices", undefined],
      ["POST", "/api/companion/pair/start", "{}"],
      ["GET", "/api/sessions", undefined],
      ["POST", "/api/sessions", JSON.stringify({ cwd: dir })],
      ["POST", "/api/auth", "{}"],
      ["POST", "/api/assistant/mcp", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })],
    ] as const) {
      const res = await rawRequest(base, path, {
        method,
        headers: {
          host: tunnelHost,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body } : {}),
      });
      assert.equal(res.status, 401, `expected 401 for unauthenticated ${method} ${path} over tunnel Host`);
    }

    const tunnelHealth = await rawRequest(base, "/api/health", { headers: { host: tunnelHost } });
    assert.equal(tunnelHealth.status, 200);
    assert.deepEqual(Object.keys(tunnelHealth.json).sort(), ["closing", "instanceId", "ok", "version"]);

    // Requests arriving with proxy/tunnel forwarding headers (even with loopback Host) must also reject unauthenticated access
    for (const fwdHeaders of [
      { "cf-connecting-ip": "203.0.113.10" },
      { "x-forwarded-for": "203.0.113.10" },
      { "x-forwarded-host": tunnelHost },
      { forwarded: "for=203.0.113.10" },
      { via: "1.1 cloudflare" },
    ] as Record<string, string>[]) {
      const res = await rawRequest(base, "/api/companion/devices", { headers: fwdHeaders });
      assert.equal(res.status, 401, `expected 401 with forwarding header ${Object.keys(fwdHeaders)[0]}`);
      const syncRes = await rawRequest(base, "/api/companion/sync", { headers: fwdHeaders });
      assert.equal(syncRes.status, 401);
      const fwdHealth = await rawRequest(base, "/api/health", { headers: fwdHeaders });
      assert.equal(fwdHealth.status, 200);
      assert.equal(fwdHealth.json.diagnostics, undefined);
    }

    // Unauthenticated WebSocket upgrades over tunnel Host or proxy headers must be rejected with 401
    const wsUrl = `${base.replace(/^http/, "ws")}/api/voice/ws`;
    for (const headers of [{ host: tunnelHost }, { "x-forwarded-for": "203.0.113.10" }] as Record<string, string>[]) {
      const status = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(wsUrl, { headers });
        ws.once("unexpected-response", (_req, res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        ws.once("open", () => {
          ws.close();
          reject(new Error("WebSocket unexpectedly opened without auth"));
        });
        ws.once("error", () => undefined);
      });
      assert.equal(status, 401);
    }

    // pair/complete blocks cross-site/same-site even with sec-fetch-mode: navigate and blocks foreign Origin even when allowOrigins is non-empty
    const navCrossSite = await rawRequest(base, "/api/companion/pair/complete", {
      method: "POST",
      headers: {
        host: tunnelHost,
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        "content-type": "application/json",
      },
      body: JSON.stringify({ pairCode: startPair.json.pairCode }),
    });
    assert.equal(navCrossSite.status, 403);

    const navSameSite = await rawRequest(base, "/api/companion/pair/complete", {
      method: "POST",
      headers: {
        host: tunnelHost,
        "sec-fetch-site": "same-site",
        "sec-fetch-mode": "navigate",
        "content-type": "application/json",
      },
      body: JSON.stringify({ pairCode: startPair.json.pairCode }),
    });
    assert.equal(navSameSite.status, 403);

    const foreignOriginPair = await rawRequest(base, "/api/companion/pair/complete", {
      method: "POST",
      headers: {
        host: tunnelHost,
        origin: "https://allowed.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ pairCode: startPair.json.pairCode }),
    });
    assert.equal(foreignOriginPair.status, 403);

    // Native client pair/complete succeeds and deviceToken works over tunnel, while admin routes stay 403
    const completed = await rawRequest(base, "/api/companion/pair/complete", {
      method: "POST",
      headers: { host: tunnelHost, "content-type": "application/json" },
      body: JSON.stringify({ pairCode: startPair.json.pairCode, name: "Remote Phone" }),
    });
    assert.equal(completed.status, 200);
    const devTok = completed.json.deviceToken as string;

    const authedSync = await rawRequest(base, "/api/companion/sync", {
      headers: { host: tunnelHost, authorization: `Bearer ${devTok}` },
    });
    assert.equal(authedSync.status, 200);

    const devPairStart = await rawRequest(base, "/api/companion/pair/start", {
      method: "POST",
      headers: { host: tunnelHost, authorization: `Bearer ${devTok}`, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(devPairStart.status, 403);
  });

  it("keeps cli.ts stdout strictly as a single listening line even when --companion-tls is enabled", async () => {
    const cliPath = join(__dirname, "..", "src", "cli.js");
    const child = spawn(
      process.execPath,
      [cliPath, "--data-dir", ":memory:", "--port", "0", "--companion-tls", "--no-mdns"],
      { stdio: ["pipe", "pipe", "pipe"] },
    );

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`CLI timed out. stdout=${stdout} stderr=${stderr}`)), 10_000);
        child.stdout.on("data", () => {
          if (stdout.includes("\n")) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          if (!stdout.includes("\n")) reject(new Error(`CLI exited early (${code}): ${stderr}`));
        });
      });
      assert.match(stdout.trim(), /^ancilla-server listening on http:\/\/127\.0\.0\.1:\d+$/);
      assert.equal(stdout.trim().split("\n").length, 1);
      assert.match(stderr, /companion LAN TLS listening/);
    } finally {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    }
  });

  it("extractTryCloudflareUrl ignores api.trycloudflare.com and extracts quick tunnel URL across chunks", () => {
    assert.equal(extractTryCloudflareUrl("Requesting tunnel on https://api.trycloudflare.com/tunnel"), null);
    assert.equal(
      extractTryCloudflareUrl(
        "2026-11-27 INF Requesting new quick Tunnel on https://api.trycloudflare.com...\n" +
          "2026-11-27 INF |  https://Bright-Meadow-42.trycloudflare.com  |\n",
      ),
      "https://bright-meadow-42.trycloudflare.com",
    );
  });

  it("preserves error status and message when CompanionTunnelAdapter.start times out", async () => {
    const dir = await tempDir("ancilla-tunnel-timeout-");
    const fakeBin = join(dir, process.platform === "win32" ? "fake-cloudflared.cmd" : "fake-cloudflared.sh");
    if (process.platform === "win32") {
      await writeFile(fakeBin, "@echo off\r\nping -n 10 127.0.0.1 >nul\r\n", "utf8");
    } else {
      await writeFile(fakeBin, "#!/bin/sh\nsleep 10\n", "utf8");
      await chmod(fakeBin, 0o755);
    }

    const prevEnv = process.env["ANCILLA_CLOUDFLARED_PATH"];
    process.env["ANCILLA_CLOUDFLARED_PATH"] = fakeBin;
    const adapter = new CompanionTunnelAdapter({
      log: () => undefined,
      onRemoteHostChanged: () => undefined,
    });
    try {
      const snap = await adapter.start({ mode: "cloudflared", localPort: 4190, startupTimeoutMs: 100 });
      assert.equal(snap.tunnelStatus, "error");
      assert.match(snap.error ?? "", /timed out after 100ms/);
      assert.equal(adapter.snapshot().tunnelStatus, "error");
    } finally {
      if (prevEnv === undefined) delete process.env["ANCILLA_CLOUDFLARED_PATH"];
      else process.env["ANCILLA_CLOUDFLARED_PATH"] = prevEnv;
      await adapter.stop();
    }
  });

  it("immediately closes open SSE streams for a revoked companion device and blocks post-revocation events", async () => {
    const dir = await tempDir("ancilla-companion-sse-revoke-");
    const conn = new FakeConnection();
    const { base } = await start(conn, {
      dataDir: dir,
      token: null,
      companionTls: false,
      mdns: false,
    });

    const p1 = await send(base, "/api/companion/pair/start", {});
    assert.equal(p1.status, 200);
    const d1 = await send(base, "/api/companion/pair/complete", { pairCode: p1.json.pairCode, name: "Phone 1" });
    assert.equal(d1.status, 200);
    const dev1Id = d1.json.deviceId as string;
    const dev1Token = d1.json.deviceToken as string;

    const openSse = (headers: Record<string, string>) =>
      new Promise<{ chunks: string[]; closed: Promise<void>; destroy: () => void }>((resolve, reject) => {
        const url = new URL("/api/events", base);
        const req = http.request(
          {
            hostname: url.hostname,
            port: url.port,
            path: url.pathname,
            method: "GET",
            headers,
          },
          (res) => {
            const chunks: string[] = [];
            let settled = false;
            const closed = new Promise<void>((resClose) => {
              res.once("close", () => resClose());
              res.once("end", () => resClose());
            });
            res.on("data", (buf) => {
              const text = buf.toString("utf8");
              chunks.push(text);
              if (!settled && chunks.join("").includes('"type":"hello"')) {
                settled = true;
                resolve({ chunks, closed, destroy: () => req.destroy() });
              }
            });
          },
        );
        req.on("error", (err) => reject(err));
        req.end();
      });

    const deviceSse = await openSse({ authorization: `Bearer ${dev1Token}`, host: "rogue-probe.example:4190" });
    const desktopSse = await openSse({});
    let deviceStreamClosed = false;
    void deviceSse.closed.then(() => {
      deviceStreamClosed = true;
    });
    let desktopStreamClosed = false;
    void desktopSse.closed.then(() => {
      desktopStreamClosed = true;
    });

    try {
      const revoke = await send(base, `/api/companion/devices/${dev1Id}/revoke`, {});
      assert.equal(revoke.status, 200);

      await Promise.race([
        deviceSse.closed,
        new Promise((_, reject) => setTimeout(() => reject(new Error("Revoked device SSE stream did not close")), 2000)),
      ]);
      assert.equal(deviceStreamClosed, true, "revoked device SSE stream must close immediately");
      assert.equal(desktopStreamClosed, false, "desktop SSE stream must remain open");

      // Pair a second device after revoking dev1; dev1 must NOT receive the companion-device-paired event
      const p2 = await send(base, "/api/companion/pair/start", {});
      assert.equal(p2.status, 200);
      const d2 = await send(base, "/api/companion/pair/complete", { pairCode: p2.json.pairCode, name: "SecondDeviceSecret" });
      assert.equal(d2.status, 200);

      await new Promise((r) => setTimeout(r, 50));
      const dev1Text = deviceSse.chunks.join("");
      const desktopText = desktopSse.chunks.join("");
      assert.equal(dev1Text.includes("SecondDeviceSecret"), false, "revoked device SSE must not receive post-revocation events");
      assert.equal(desktopText.includes("SecondDeviceSecret"), true, "desktop SSE still receives events");
    } finally {
      deviceSse.destroy();
      desktopSse.destroy();
    }
  });
});
