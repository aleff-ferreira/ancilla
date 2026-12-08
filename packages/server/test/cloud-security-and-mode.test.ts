import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { WebSocket } from "ws";
import { isDeviceTokenPathAllowed, isWorkspacePathAllowed, validateCloudStartup } from "../src/cloud/policy.js";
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

describe("Ancilla Cloud hardened startup, workspace containment, and least-privilege device scopes", () => {
  it("fails closed on unsafe cloud startup configurations", async () => {
    const token = `anc_cloud_${randomBytes(16).toString("hex")}`;
    const key = randomBytes(32);

    assert.match(
      validateCloudStartup({
        cloudMode: true,
        requireMasterKey: false,
        allowNonLoopbackCloud: false,
        host: "127.0.0.1",
        token: null,
        hasMasterKey: true,
      }) ?? "",
      /without a strong bearer token/i,
    );

    assert.match(
      validateCloudStartup({
        cloudMode: true,
        requireMasterKey: false,
        allowNonLoopbackCloud: false,
        host: "0.0.0.0",
        token,
        hasMasterKey: true,
      }) ?? "",
      /Refusing to bind/i,
    );

    assert.match(
      validateCloudStartup({
        cloudMode: true,
        requireMasterKey: false,
        allowNonLoopbackCloud: false,
        host: "127.0.0.1",
        token,
        hasMasterKey: true,
        tunnel: "cloudflared",
      }) ?? "",
      /trycloudflare/i,
    );

    assert.match(
      validateCloudStartup({
        cloudMode: false,
        requireMasterKey: true,
        allowNonLoopbackCloud: false,
        host: "127.0.0.1",
        token,
        hasMasterKey: false,
      }) ?? "",
      /--require-master-key/i,
    );

    // Server.listen() itself refuses startup before binding
    const badSrv = new AncillaServer({
      port: 0,
      host: "127.0.0.1",
      dataDir: ":memory:",
      token: null,
      cloudMode: true,
      hostFactory: () => {
        throw new Error("should not spawn host");
      },
    });
    await assert.rejects(() => badSrv.listen(), /without a strong bearer token/i);
    await badSrv.close();

    const noKeySrv = new AncillaServer({
      port: 0,
      host: "127.0.0.1",
      dataDir: ":memory:",
      token,
      cloudMode: true,
      requireMasterKey: true,
      hostFactory: () => {
        throw new Error("should not spawn host");
      },
    });
    await assert.rejects(() => noKeySrv.listen(), /--require-master-key/i);
    await noKeySrv.close();

    assert.equal(
      validateCloudStartup({
        cloudMode: true,
        requireMasterKey: true,
        allowNonLoopbackCloud: false,
        host: "127.0.0.1",
        token,
        hasMasterKey: true,
        tunnel: "external",
      }),
      null,
    );
    assert.ok(key.length === 32);
  });

  it("refuses a project path it cannot resolve while workspace roots are set", async () => {
    const root = await tempDir("ancilla-cloud-unresolved-");
    const dataDir = join(root, "data");
    const allowedWs = join(root, "workspaces");
    await mkdir(dataDir, { recursive: true });
    await mkdir(allowedWs, { recursive: true });
    const token = `anc_cloud_${randomBytes(20).toString("hex")}`;
    const { base } = await start(new FakeConnection(), {
      dataDir,
      token,
      masterKey: randomBytes(32),
      cloudMode: true,
      requireMasterKey: true,
      workspaceRoots: [allowedWs],
      remoteUrl: "https://ancilla-cloud.tailnet.ts.net",
      tunnel: "external",
    });
    const adminHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    for (const unresolved of ["relative/folder", "../escape", "not a path"]) {
      const res = await rawRequest(base, "/api/projects", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ cwd: unresolved }),
      });
      assert.equal(res.status, 403, `POST /api/projects must refuse ${unresolved}`);
    }
  });

  // Cloud mode is a Linux deployment: this test builds real workspace folders and symlinks, which the Windows
  // runner's POSIX-platform harness cannot resolve (and which need extra privileges on a Windows machine).
  it(
    "enforces least-privilege paired device scope, workspace symlink containment, and cloud-mode blocks",
    { skip: process.platform === "win32" ? "cloud mode runs on Linux; needs POSIX workspace paths and symlinks" : false },
    async () => {
    const root = await tempDir("ancilla-cloud-sec-");
    const dataDir = join(root, "data");
    const allowedWs = join(root, "workspaces");
    const insideProj = join(allowedWs, "proj-ok");
    const outsideDir = join(root, "outside-secret");
    const escapeLink = join(allowedWs, "escape-link");
    const danglingEscapeLink = join(allowedWs, "dangling-escape");
    const loopA = join(allowedWs, "loop-a");
    const loopB = join(allowedWs, "loop-b");
    const dotDotNamed = join(allowedWs, "..notes");
    await mkdir(dataDir, { recursive: true });
    await mkdir(insideProj, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(dotDotNamed, { recursive: true });
    await writeFile(join(outsideDir, "secret.txt"), "top-secret");
    await writeFile(join(insideProj, "readme.txt"), "hello");
    await symlink(outsideDir, escapeLink);
    await symlink(join(outsideDir, "not-yet-created-file"), danglingEscapeLink);
    await symlink(loopB, loopA);
    await symlink(loopA, loopB);

    // Dangling symlink pointing outside root MUST be refused; symlink loop MUST fail closed; legitimate "..notes" inside root is allowed.
    assert.equal(isWorkspacePathAllowed(danglingEscapeLink, [allowedWs]), false);
    assert.equal(isWorkspacePathAllowed(join(danglingEscapeLink, "child"), [allowedWs]), false);
    assert.equal(isWorkspacePathAllowed(loopA, [allowedWs]), false);
    assert.equal(isWorkspacePathAllowed(dotDotNamed, [allowedWs]), true);

    const token = `anc_cloud_${randomBytes(20).toString("hex")}`;
    const masterKey = randomBytes(32);
    const conn = new FakeConnection();
    const { base } = await start(conn, {
      dataDir,
      token,
      masterKey,
      cloudMode: true,
      requireMasterKey: true,
      workspaceRoots: [allowedWs],
      remoteUrl: "https://ancilla-cloud.tailnet.ts.net",
      tunnel: "external",
    });

    const adminHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };

    // 0. Eager GCE policy/reaper init: /api/cloud/status reports gce state immediately on boot before any connector endpoint is hit
    const initialCloudStatus = await rawRequest(base, "/api/cloud/status", { headers: adminHeaders });
    assert.equal(initialCloudStatus.status, 200);
    assert.ok(initialCloudStatus.json.gce && initialCloudStatus.json.gce.policy, "cloud mode must eagerly initialize GCE policy & reaper on boot");

    // 1. Admin auth behind X-Forwarded-Proto: https issues Secure HttpOnly HMAC session cookie
    const authRes = await rawRequest(base, "/api/auth", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-proto": "https" },
      body: JSON.stringify({ token }),
    });
    assert.equal(authRes.status, 200);
    assert.equal(authRes.json.sessionCookie, true);
    const setCookie = String(authRes.headers["set-cookie"] ?? "");
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /Secure/i);

    // 2. Cloud connectivity reports serverRole: "cloud" and refuses trycloudflare quick tunnel
    const connInfo = await rawRequest(base, "/api/companion/connectivity", { headers: adminHeaders });
    assert.equal(connInfo.status, 200);
    assert.equal(connInfo.json.serverRole, "cloud");

    const badTunnel = await rawRequest(base, "/api/companion/connectivity/tunnel", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ action: "start", mode: "cloudflared" }),
    });
    assert.equal(badTunnel.status, 403);

    // 3. Desktop-local Sentinel and OS openers are disabled in cloudMode
    assert.equal((await rawRequest(base, "/api/assistant/desktop", { headers: adminHeaders })).status, 403);
    assert.equal(
      (
        await rawRequest(base, "/api/open", {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({ cwd: insideProj }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await rawRequest(base, "/api/fs/reveal", {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({ path: insideProj }),
        })
      ).status,
      403,
    );

    // 4. Workspace containment allows insideProj, denies outsideDir, traversal, symlink escape, dangling symlink, and cloud /api/files/open
    const okProj = await rawRequest(base, "/api/projects", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ cwd: insideProj }),
    });
    assert.equal(okProj.status, 200);

    assert.equal(
      (
        await rawRequest(base, "/api/files/open", {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({ cwd: insideProj, path: "readme.txt" }),
        })
      ).status,
      403,
      "POST /api/files/open must be disabled in cloud mode",
    );

    for (const badPath of [outsideDir, join(allowedWs, "..", "outside-secret"), escapeLink, join(escapeLink, "sub"), danglingEscapeLink, loopA]) {
      const badProj = await rawRequest(base, "/api/projects", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ cwd: badPath }),
      });
      assert.equal(badProj.status, 403, `POST /api/projects must refuse ${badPath}`);

      const badSess = await rawRequest(base, "/api/sessions", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ cwd: badPath }),
      });
      assert.equal(badSess.status, 403, `POST /api/sessions must refuse ${badPath}`);

      const badFs = await rawRequest(base, `/api/fs/list?path=${encodeURIComponent(badPath)}`, {
        headers: adminHeaders,
      });
      assert.equal(badFs.status, 403, `GET /api/fs/list must refuse ${badPath}`);
    }

    // 5. Pair a Galaxy A55 companion device and verify strict least-privilege device token scoping
    const pairStart = await rawRequest(base, "/api/companion/pair/start", {
      method: "POST",
      headers: adminHeaders,
      body: "{}",
    });
    assert.equal(pairStart.status, 200);
    const pairComplete = await send(base, "/api/companion/pair/complete", {
      pairCode: pairStart.json.pairCode,
      name: "Galaxy A55 5G",
      platform: "android",
    });
    assert.equal(pairComplete.status, 200);
    const devHeaders = { authorization: `Bearer ${pairComplete.json.deviceToken}`, "content-type": "application/json" };

    // Allowed companion endpoints succeed; /api/health returns minimal view only (no host paths or admin diagnostics)
    const devHealth = await rawRequest(base, "/api/health", { headers: devHeaders });
    assert.equal(devHealth.status, 200);
    assert.equal(devHealth.json.ok, true);
    assert.equal(devHealth.json.owner, undefined, "device token must not see host owner file/pid on /api/health");
    assert.equal(devHealth.json.diagnostics, undefined, "device token must not see admin diagnostics on /api/health");
    assert.equal(devHealth.json.hosts, undefined, "device token must not see workspace host list on /api/health");
    assert.equal((await rawRequest(base, "/api/companion/connectivity", { headers: devHeaders })).status, 200);
    assert.equal((await rawRequest(base, "/api/companion/sync?sinceSeq=0", { headers: devHeaders })).status, 200);
    assert.equal((await rawRequest(base, "/api/assistant/connectors/proposals", { headers: devHeaders })).status, 200);

    // Path traversal under /api/companion (raw and percent-encoded) is normalized and blocked with 403 device_scope_forbidden
    const rawTraversal = await rawRequest(base, "/api/companion/../sessions", { headers: devHeaders });
    assert.equal(rawTraversal.status, 403);
    assert.equal(rawTraversal.json.kind, "device_scope_forbidden");
    const encodedTraversal = await rawRequest(base, "/api/companion/%2e%2e/sessions", { headers: devHeaders });
    assert.equal(encodedTraversal.status, 403);
    assert.equal(encodedTraversal.json.kind, "device_scope_forbidden");

    // Terminal-equivalent & privileged admin endpoints MUST return 403 device_scope_forbidden
    const forbiddenCases: Array<[string, string, unknown?]> = [
      ["GET", "/api/sessions"],
      ["POST", "/api/sessions", { cwd: insideProj }],
      ["GET", "/api/projects"],
      ["POST", "/api/projects", { cwd: insideProj }],
      ["GET", `/api/fs/list?path=${encodeURIComponent(insideProj)}`],
      ["GET", "/api/providers"],
      ["POST", "/api/assistant/wipe", {}],
      ["PATCH", "/api/assistant/profile", { name: "Hijacked" }],
      ["POST", "/api/assistant/connectors/github/connect", { token: "ghp_123456789012345678901234567890123456" }],
      ["PATCH", "/api/assistant/connectors/google_compute/policy", { maxMonthlyCostUsd: 500 }],
      ["POST", "/api/auth/revoke", {}],
      ["GET", "/api/cloud/status"],
      ["POST", "/api/cloud/backup", {}],
    ];
    for (const [method, path, body] of forbiddenCases) {
      const res = await rawRequest(base, path, {
        method,
        headers: devHeaders,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(res.status, 403, `Device token must get 403 on ${method} ${path}, got ${res.status}`);
      assert.equal(res.json.kind, "device_scope_forbidden");
    }

    // Paired device cannot open browser WebSocket either
    const wsUrl = base.replace(/^http/, "ws") + "/api/browser/ws";
    const wsStatus = await new Promise<number>((resolveStatus) => {
      const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${pairComplete.json.deviceToken}` } });
      ws.on("unexpected-response", (_req, resp) => resolveStatus(resp.statusCode ?? 0));
      ws.on("open", () => {
        ws.close();
        resolveStatus(101);
      });
      ws.on("error", () => undefined);
    });
    assert.equal(wsStatus, 403);

    // /api/assistant/mcp remains 401 for device tokens
    const mcpRes = await rawRequest(base, "/api/assistant/mcp", {
      method: "POST",
      headers: devHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    assert.equal(mcpRes.status, 401);

    // 6. Admin /api/cloud/status returns cloud operational telemetry
    const cloudStatus = await rawRequest(base, "/api/cloud/status", { headers: adminHeaders });
    assert.equal(cloudStatus.status, 200);
    assert.equal(cloudStatus.json.serverRole, "cloud");
    assert.equal(cloudStatus.json.cloudMode, true);
    assert.equal(cloudStatus.json.encryptedSecretsActive, true);
    assert.equal(cloudStatus.json.pairedDevices.active, 1);
    assert.ok(cloudStatus.json.memory.rssBytes > 0);
    assert.equal(isDeviceTokenPathAllowed("POST", "/api/assistant/connectors/question/wq_123"), true);
    assert.equal(isDeviceTokenPathAllowed("POST", "/api/sessions"), false);
  });

  it("supports Tailscale Serve HTTPS reverse proxy end-to-end (cookie auth, admin routes, voice WS) while rejecting untrusted hosts and foreign origins", async () => {
    const root = await tempDir("ancilla-tailscale-proxy-");
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true });
    const token = `anc_cloud_${randomBytes(20).toString("hex")}`;
    const masterKey = randomBytes(32);
    const tailscaleHost = "ancilla-cloud-primary.tail9f21a.ts.net";
    const tailscaleOrigin = `https://${tailscaleHost}`;

    const conn = new FakeConnection();
    // Omit `tunnel` intentionally to verify setting `remoteUrl` (as ANCILLA_REMOTE_URL does) activates external mode & dynamicTrustedHosts.
    const { base } = await start(conn, {
      dataDir,
      token,
      masterKey,
      cloudMode: true,
      requireMasterKey: true,
      remoteUrl: tailscaleOrigin,
    });

    const proxyHeaders = {
      host: tailscaleHost,
      origin: tailscaleOrigin,
      "x-forwarded-proto": "https",
      "x-forwarded-for": "100.64.0.15",
      "sec-fetch-site": "same-origin",
      "sec-fetch-mode": "cors",
    };

    // 1. POST /api/auth via Tailscale Serve HTTPS proxy sets Secure; HttpOnly HMAC session cookie
    const loginRes = await rawRequest(base, "/api/auth", {
      method: "POST",
      headers: { ...proxyHeaders, "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.json.sessionCookie, true);
    const rawSetCookie = Array.isArray(loginRes.headers["set-cookie"])
      ? loginRes.headers["set-cookie"].join("; ")
      : String(loginRes.headers["set-cookie"] ?? "");
    assert.match(rawSetCookie, /^ancilla_session=/);
    assert.match(rawSetCookie, /HttpOnly/i);
    assert.match(rawSetCookie, /Secure/i);
    assert.match(rawSetCookie, /SameSite=Lax/i);
    const sessionCookiePair = rawSetCookie.split(";")[0]!;

    // Also verify default HTTPS :443 Host header still matches same-origin Origin: https://<host>
    const loginExplicitPort = await rawRequest(base, "/api/auth", {
      method: "POST",
      headers: { ...proxyHeaders, host: `${tailscaleHost}:443`, "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    assert.equal(loginExplicitPort.status, 200);

    // 2. Authenticated admin endpoints work with ONLY the Secure HMAC session cookie (no Bearer header)
    const statusRes = await rawRequest(base, "/api/cloud/status", {
      headers: { ...proxyHeaders, cookie: sessionCookiePair },
    });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json.serverRole, "cloud");
    assert.equal(statusRes.json.cloudMode, true);

    const pairStart = await rawRequest(base, "/api/companion/pair/start", {
      method: "POST",
      headers: { ...proxyHeaders, cookie: sessionCookiePair, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(pairStart.status, 200);
    const qr = JSON.parse(String(pairStart.json.qrPayload)) as { lanUrls: string[]; remoteUrl?: string };
    assert.deepEqual(qr.lanUrls, []);
    assert.equal(qr.remoteUrl, tailscaleOrigin);

    // Complete pairing through Tailscale Serve HTTPS proxy (mobile/desktop client, no Origin header)
    const pairComplete = await rawRequest(base, "/api/companion/pair/complete", {
      method: "POST",
      headers: {
        host: tailscaleHost,
        "x-forwarded-proto": "https",
        "x-forwarded-for": "100.64.0.22",
        "content-type": "application/json",
      },
      body: JSON.stringify({ pairCode: pairStart.json.pairCode, name: "Galaxy A55 5G", platform: "android" }),
    });
    assert.equal(pairComplete.status, 200);
    const deviceToken = String(pairComplete.json.deviceToken);

    // 3. WebSocket upgrade (/api/voice/ws) succeeds over Tailscale Serve proxy for BOTH browser HMAC cookie and paired device token
    const openVoiceWs = (headers: Record<string, string>) =>
      new Promise<number>((resolveStatus) => {
        const ws = new WebSocket(base.replace(/^http/, "ws") + "/api/voice/ws", { headers });
        ws.on("unexpected-response", (_req, resp) => resolveStatus(resp.statusCode ?? 0));
        ws.on("open", () => {
          ws.close();
          resolveStatus(101);
        });
        ws.on("error", () => undefined);
      });

    assert.equal(
      await openVoiceWs({
        host: tailscaleHost,
        origin: tailscaleOrigin,
        "x-forwarded-proto": "https",
        cookie: sessionCookiePair,
      }),
      101,
      "Browser voice WebSocket upgrade via Tailscale Serve HTTPS proxy with HMAC cookie must succeed",
    );

    assert.equal(
      await openVoiceWs({
        host: tailscaleHost,
        "x-forwarded-proto": "https",
        authorization: `Bearer ${deviceToken}`,
      }),
      101,
      "Paired companion voice WebSocket upgrade via Tailscale Serve HTTPS proxy must succeed",
    );

    // 4. Untrusted Host and foreign Origin MUST still be rejected on HTTP and WebSocket
    const badHostLogin = await rawRequest(base, "/api/auth", {
      method: "POST",
      headers: {
        host: "evil.example",
        origin: "https://evil.example",
        "x-forwarded-proto": "https",
        "content-type": "application/json",
      },
      body: JSON.stringify({ token }),
    });
    assert.equal(badHostLogin.status, 403);
    assert.equal(badHostLogin.json.kind, "host");

    const badHostCookie = await rawRequest(base, "/api/cloud/status", {
      headers: { host: "evil.example", cookie: sessionCookiePair, "x-forwarded-proto": "https" },
    });
    assert.equal(badHostCookie.status, 403);
    assert.equal(badHostCookie.json.kind, "host");

    const foreignOriginReq = await rawRequest(base, "/api/cloud/status", {
      headers: {
        ...proxyHeaders,
        origin: "https://evil.example",
        cookie: sessionCookiePair,
      },
    });
    assert.equal(foreignOriginReq.status, 403);

    const crossSiteFetch = await rawRequest(base, "/api/cloud/status", {
      headers: {
        ...proxyHeaders,
        "sec-fetch-site": "cross-site",
        cookie: sessionCookiePair,
      },
    });
    assert.equal(crossSiteFetch.status, 403);
    assert.equal(crossSiteFetch.json.kind, "fetchMetadata");

    assert.equal(
      await openVoiceWs({
        host: "evil.example",
        origin: "https://evil.example",
        cookie: sessionCookiePair,
      }),
      403,
      "Untrusted Host on /api/voice/ws must be rejected with 403",
    );

    assert.equal(
      await openVoiceWs({
        host: tailscaleHost,
        origin: "https://evil.example",
        cookie: sessionCookiePair,
      }),
      403,
      "Foreign Origin on /api/voice/ws must be rejected with 403",
    );

    // 4b. Origin parser guardrails: cross-port, userinfo, path, and HTTP downgrade over HTTPS proxy MUST be rejected (403)
    const spoofOrigins: Array<{ label: string; host: string; origin: string; proto?: string }> = [
      {
        label: "cross-port on explicit :443 host",
        host: `${tailscaleHost}:443`,
        origin: `https://${tailscaleHost}:8443`,
        proto: "https",
      },
      {
        label: "userinfo in Origin",
        host: tailscaleHost,
        origin: `https://evil@${tailscaleHost}`,
        proto: "https",
      },
      {
        label: "path in Origin",
        host: tailscaleHost,
        origin: `https://${tailscaleHost}/evil`,
        proto: "https",
      },
      {
        label: "plain http Origin over https reverse proxy",
        host: tailscaleHost,
        origin: `http://${tailscaleHost}`,
        proto: "https",
      },
    ];
    for (const c of spoofOrigins) {
      const spoofHttp = await rawRequest(base, "/api/cloud/status", {
        headers: {
          ...proxyHeaders,
          host: c.host,
          origin: c.origin,
          ...(c.proto ? { "x-forwarded-proto": c.proto } : {}),
          cookie: sessionCookiePair,
        },
      });
      assert.equal(spoofHttp.status, 403, `HTTP request with ${c.label} must be rejected with 403`);
      assert.equal(
        await openVoiceWs({
          host: c.host,
          origin: c.origin,
          ...(c.proto ? { "x-forwarded-proto": c.proto } : {}),
          cookie: sessionCookiePair,
        }),
        403,
        `WebSocket upgrade with ${c.label} must be rejected with 403`,
      );
    }

    // 5. Revoking HMAC session over HTTPS proxy sets Secure on clear-cookie and invalidates subsequent requests
    const revokeRes = await rawRequest(base, "/api/auth/revoke", {
      method: "POST",
      headers: { ...proxyHeaders, cookie: sessionCookiePair, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(revokeRes.status, 200);
    const clearCookies = Array.isArray(revokeRes.headers["set-cookie"])
      ? revokeRes.headers["set-cookie"].join("; ")
      : String(revokeRes.headers["set-cookie"] ?? "");
    assert.match(clearCookies, /Secure/i);

    const afterRevoke = await rawRequest(base, "/api/cloud/status", {
      headers: { ...proxyHeaders, cookie: sessionCookiePair },
    });
    assert.equal(afterRevoke.status, 401);
  });

  it("supports Tauri cross-origin (--allow-origin) over Tailscale Serve HTTPS proxy while still rejecting unapproved origins", async () => {
    const root = await tempDir("ancilla-tauri-proxy-");
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true });
    const token = `anc_cloud_${randomBytes(20).toString("hex")}`;
    const masterKey = randomBytes(32);
    const tailscaleHost = "ancilla-cloud-primary.tail9f21a.ts.net";
    const tauriOrigin = "https://tauri.localhost";

    const { base } = await start(new FakeConnection(), {
      dataDir,
      token,
      masterKey,
      cloudMode: true,
      requireMasterKey: true,
      remoteUrl: `https://${tailscaleHost}`,
      allowOrigins: [tauriOrigin],
    });

    const tauriHeaders = {
      host: tailscaleHost,
      origin: tauriOrigin,
      "x-forwarded-proto": "https",
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "cors",
    };

    const loginRes = await rawRequest(base, "/api/auth", {
      method: "POST",
      headers: { ...tauriHeaders, "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.headers["access-control-allow-origin"], tauriOrigin);
    assert.equal(loginRes.headers["access-control-allow-credentials"], "true");
    const rawCookie = Array.isArray(loginRes.headers["set-cookie"])
      ? loginRes.headers["set-cookie"].join("; ")
      : String(loginRes.headers["set-cookie"] ?? "");
    assert.match(rawCookie, /SameSite=None/i);
    assert.match(rawCookie, /Secure/i);
    assert.match(rawCookie, /HttpOnly/i);
    const sessionCookiePair = rawCookie.split(";")[0]!;

    const statusOk = await rawRequest(base, "/api/cloud/status", {
      headers: { ...tauriHeaders, cookie: sessionCookiePair },
    });
    assert.equal(statusOk.status, 200);

    const openWs = (origin: string) =>
      new Promise<number>((resolveStatus) => {
        const ws = new WebSocket(base.replace(/^http/, "ws") + "/api/voice/ws", {
          headers: { host: tailscaleHost, origin, "x-forwarded-proto": "https", cookie: sessionCookiePair },
        });
        ws.on("unexpected-response", (_req, resp) => resolveStatus(resp.statusCode ?? 0));
        ws.on("open", () => {
          ws.close();
          resolveStatus(101);
        });
        ws.on("error", () => undefined);
      });

    assert.equal(await openWs(tauriOrigin), 101, "Approved Tauri origin must be allowed on /api/voice/ws");
    assert.equal(await openWs("https://evil.example"), 403, "Unapproved foreign origin must still be rejected on /api/voice/ws");
    assert.equal(
      (
        await rawRequest(base, "/api/cloud/status", {
          headers: { ...tauriHeaders, origin: "https://evil.example", cookie: sessionCookiePair },
        })
      ).status,
      403,
    );
  });

  it("allows scoped device-token access to mesh media reads and image generation/editing endpoints only", () => {
    assert.equal(isDeviceTokenPathAllowed("GET", "/api/mesh/media/01234567-89ab-cdef-0123-456789abcdef.png"), true);
    assert.equal(isDeviceTokenPathAllowed("POST", "/api/mesh/v1/images/generations"), true);
    assert.equal(isDeviceTokenPathAllowed("POST", "/api/mesh/v1/images/edits"), true);
    assert.equal(isDeviceTokenPathAllowed("DELETE", "/api/mesh/media/01234567-89ab-cdef-0123-456789abcdef.png"), false);
    assert.equal(isDeviceTokenPathAllowed("GET", "/api/mesh/media/../etc/passwd"), false);
    assert.equal(isDeviceTokenPathAllowed("GET", "/api/mesh/v1/images/generations"), false);
  });
});
