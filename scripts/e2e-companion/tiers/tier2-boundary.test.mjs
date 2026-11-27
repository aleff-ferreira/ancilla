import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  backupDeviceModels,
  clearAppData,
  extractCompanionTelemetry,
  forceStopCompanionApp,
  inspectApkMetadata,
  installApk,
  launchCompanionApp,
  parseAdbDevicesOutput,
  restoreDeviceModels,
  runInstrumentationTest,
  scanLogcatSafety,
  setAirplaneMode,
  uninstallApp,
} from "../drivers/adb.mjs";
import {
  ANDROID_TOOLCHAIN,
  buildAndroidEnv,
  resolveApkPath,
  runWslLoginBash,
} from "../lib/config.mjs";
import {
  AUDIO_IN,
  MAX_AUDIO_FRAME_BYTES,
  computeSpkiSha256,
  decodeAudioOutFrame,
  validateConnectivityResponse,
  validateManifestCompleteness,
  validatePairCompleteResponse,
  validateQrPayloadV1,
  validateSyncResponse,
} from "../lib/contracts.mjs";
import { createReportCollector, formatMarkdownReport } from "../lib/report.mjs";
import {
  scanBundleForNativeAddons,
  scanDaemonForServerImports,
  scanDirForInvisibleChars,
} from "../lib/scanners.mjs";
import {
  TargetClient,
  createEphemeralSelfSignedTlsServer,
  spawnIsolatedServer,
  startMockSpeechAndLlmServer,
} from "../lib/server-harness.mjs";
import { GateError, isDeviceMode, isServerMode, runWithDeviceRestore } from "../lib/test-kit.mjs";

export const TIER2_TESTS = [
  // ---- F01 Boundary/Negative ----
  {
    id: "F01-T2-1",
    run: async () => {
      // Verify login bash resolves Node >= 22 even if non-login shell may differ.
      const { stdout } = await runWslLoginBash("which node && node -v", 15_000);
      assert.match(stdout, /v2[2-9]\./, `Login shell did not resolve Node >= 22: ${stdout}`);
    },
  },
  {
    id: "F01-T2-2",
    run: async () => {
      const injected = buildAndroidEnv({});
      assert.equal(injected.ANDROID_HOME, ANDROID_TOOLCHAIN.sdkRoot);
      assert.equal(injected.ANDROID_SDK_ROOT, ANDROID_TOOLCHAIN.sdkRoot);
      assert.equal(injected.ANDROID_USER_HOME, ANDROID_TOOLCHAIN.userHome);
      assert.equal(injected.ANDROID_AVD_HOME, ANDROID_TOOLCHAIN.avdHome);
      assert.ok(injected.PATH.includes("android-user\\bin"));
    },
  },
  {
    id: "F01-T2-3",
    run: async () => {
      const empty = parseAdbDevicesOutput("List of devices attached\n\n");
      assert.equal(empty.length, 0);
      const offline = parseAdbDevicesOutput("List of devices attached\nemulator-5554\toffline\n");
      assert.equal(offline[0].state, "offline");
    },
  },
  {
    id: "F01-T2-4",
    run: async (ctx) => {
      // Audit that no E2E runner/driver invokes gcloud billing or provisioning mutations.
      const files = [
        join(ctx.repoRoot, "scripts", "e2e-companion", "drivers", "adb.mjs"),
        join(ctx.repoRoot, "scripts", "e2e-companion", "drivers", "tunnel.mjs"),
      ];
      for (const f of files) {
        const src = readFileSync(f, "utf8");
        assert.doesNotMatch(src, /gcloud\s+(billing|compute|run|projects\s+create)/i);
      }
    },
  },
  {
    id: "F01-T2-5",
    run: async (ctx) => {
      const missing = resolveApkPath(ctx.repoRoot, join(ctx.repoRoot, "nonexistent-companion-missing.apk"));
      assert.equal(missing.ok, false);
      assert.match(missing.reason, /does not exist/i);
    },
  },

  // ---- F02 Boundary/Negative ----
  {
    id: "F02-T2-1",
    run: async (ctx) => {
      const dir = await ctx.makeTempDir("ancilla-e2e-bundle-scan-");
      try {
        const badPath = join(dir, "bad.cjs");
        const goodPath = join(dir, "good.cjs");
        writeFileSync(badPath, `const x = require("./bindings/native.node");\n`, "utf8");
        writeFileSync(goodPath, `const sqlite = require("node:sqlite");\n`, "utf8");
        const badScan = scanBundleForNativeAddons([badPath]);
        assert.equal(badScan.ok, false, "Scanner failed to detect synthetic .node require");
        const goodScan = scanBundleForNativeAddons([goodPath]);
        assert.equal(goodScan.ok, true, "Scanner falsely flagged clean bundle");
      } finally {
        await ctx.rm(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: "F02-T2-2",
    run: async (ctx) => {
      const dir = await ctx.makeTempDir("ancilla-e2e-daemon-scan-");
      try {
        mkdirSync(join(dir, "src"), { recursive: true });
        writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@ancilla/daemon" }), "utf8");
        writeFileSync(join(dir, "src", "bad.ts"), `import { AncillaServer } from "@ancilla/server";\nexport { AncillaServer };\n`, "utf8");
        const scan = scanDaemonForServerImports(dir);
        assert.equal(scan.ok, false, "Daemon boundary scanner failed to detect @ancilla/server import");
        assert.ok(scan.violations.some((v) => v.reason.includes("@ancilla/server")));
      } finally {
        await ctx.rm(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: "F02-T2-3",
    run: async () => {
      const first = await spawnIsolatedServer();
      try {
        await assert.rejects(
          () => spawnIsolatedServer({ dataDir: first.dataDir, token: first.token, waitMs: 8000 }),
          /ancilla-server exited early|ancilla\.owner|already/i,
        );
      } finally {
        await first.stop();
      }
    },
  },
  {
    id: "F02-T2-4",
    run: async (ctx) => {
      const dir = await ctx.makeTempDir("ancilla-e2e-hygiene-scan-");
      try {
        const bomFile = join(dir, "with-bom.mjs");
        const zwspFile = join(dir, "with-zwsp.mjs");
        const cleanFile = join(dir, "clean.mjs");
        writeFileSync(bomFile, "\u{FEFF}export const ok = true;\n", "utf8");
        writeFileSync(zwspFile, "export const x = 'a\u{200b}b';\n", "utf8");
        writeFileSync(cleanFile, "export const clean = true;\n", "utf8");
        const scan = scanDirForInvisibleChars(dir);
        assert.equal(scan.ok, false, "Hygiene scanner failed to detect BOM / zero-width char");
        assert.equal(scan.violations.includes(bomFile), true);
        assert.equal(scan.violations.includes(zwspFile), true);
        assert.equal(scan.violations.includes(cleanFile), false);
      } finally {
        await ctx.rm(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: "F02-T2-5",
    run: async (ctx) => {
      const mod = await import(pathToFileURL(join(ctx.repoRoot, "scripts", "lib", "attribution.mjs")).href);
      const sampleBad = ["Co-Authored", "-By: ", "Cla", "ude"].join("");
      const problems = mod.messageProblems(`Test\n\n${sampleBad}`, { strict: true });
      assert.ok(problems.length > 0, "Attribution checker failed to flag disallowed trailer");
    },
  },

  // ---- F03 Boundary/Negative ----
  {
    id: "F03-T2-1",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Future user_version = 99 protection");
      const dir = await ctx.makeTempDir("ancilla-e2e-v99-");
      try {
        const dbPath = join(dir, "assistant.db");
        const db = ctx.openSqlite(dbPath);
        db.exec("PRAGMA user_version = 99; CREATE TABLE sentinel_keep(x INTEGER);");
        db.close();
        await assert.rejects(
          () => ctx.runRepoScript(["scripts/assistant-rollback.mjs", dir, "9"]),
        );
        const verify = ctx.openSqlite(dbPath);
        assert.equal(Number(verify.prepare("PRAGMA user_version").get().user_version), 99);
        verify.close();
      } finally {
        await ctx.rm(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: "F03-T2-2",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Transactional migration atomicity");
      const dir = await ctx.makeTempDir("ancilla-e2e-tx-");
      try {
        const dbPath = join(dir, "test.db");
        const db = ctx.openSqlite(dbPath);
        db.exec("PRAGMA user_version = 9;");
        assert.throws(() => {
          db.exec("BEGIN IMMEDIATE; CREATE TABLE tmp_ok(a INT); PRAGMA user_version = 10; INVALID SQL SYNTAX;");
        });
        try {
          db.exec("ROLLBACK;");
        } catch {
          /* already rolled back */
        }
        assert.equal(Number(db.prepare("PRAGMA user_version").get().user_version), 9);
        db.close();
      } finally {
        await ctx.rm(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: "F03-T2-3",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Rollback v10 -> v9 -> v10 zero orphan objects");
      const srv = await spawnIsolatedServer();
      try {
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        await client.request("/api/assistant/profile", { method: "PATCH", body: { enabled: true } });
        await srv.stop({ keepFiles: true });
        await ctx.runRepoScript(["scripts/assistant-rollback.mjs", srv.dataDir, "9"]);
        const db9 = ctx.openSqlite(join(srv.dataDir, "assistant.db"));
        const idx9 = db9
          .prepare("SELECT name FROM sqlite_master WHERE type IN ('index','trigger') AND (name LIKE '%companion%' OR name LIKE '%utterance_sync%' OR name LIKE '%paired_devices%')")
          .all();
        db9.close();
        assert.equal(idx9.length, 0, `Orphan objects after rollback: ${JSON.stringify(idx9)}`);
        await srv.restart();
        const db10 = ctx.openSqlite(join(srv.dataDir, "assistant.db"));
        assert.equal(Number(db10.prepare("PRAGMA user_version").get().user_version), 10);
        db10.close();
      } finally {
        await srv.stop();
      }
    },
  },
  {
    id: "F03-T2-4",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Idempotent v10 migration on restart");
      const srv = await spawnIsolatedServer();
      try {
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        await client.request("/api/assistant/profile", { method: "PATCH", body: { enabled: true } });
        await srv.restart();
        const db = ctx.openSqlite(join(srv.dataDir, "assistant.db"));
        assert.equal(Number(db.prepare("PRAGMA user_version").get().user_version), 10);
        db.close();
      } finally {
        await srv.stop();
      }
    },
  },
  {
    id: "F03-T2-5",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Duplicate (device_id, client_turn_id) handling");
      const { client, server } = await ctx.ensureSharedTarget();
      const { complete } = await ctx.pairDevice(client, ctx.opts.adminToken || server?.token);
      const turnId = randomUUID();
      const payload = {
        deviceId: complete.deviceId,
        turns: [{
          clientTurnId: turnId,
          conversationId: `cv_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
          parentServerSeq: 0,
          originAt: Date.now(),
          userText: "Idempotency DB check",
          assistantText: "Idempotency DB reply",
          heard: null,
          interrupted: false,
        }],
      };
      const first = await client.request("/api/companion/sync/turns", { method: "POST", token: complete.deviceToken, body: payload });
      assert.equal(first.status, 200);
      const second = await client.request("/api/companion/sync/turns", { method: "POST", token: complete.deviceToken, body: payload });
      assert.equal(second.status, 200);
      assert.equal(second.json.committed[0].deduplicated, true);
    },
  },

  // ---- F04 Boundary/Negative ----
  {
    id: "F04-T2-1",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Expired/invalid pairCode rejection");
      const { client } = await ctx.ensureSharedTarget();
      const res = await client.request("/api/companion/pair/complete", {
        method: "POST",
        token: null,
        body: { pairCode: "000000-EXPIRED-INVALID", name: "Bad", platform: "android" },
      });
      assert.ok(res.status === 400 || res.status === 401 || res.status === 404 || res.status === 410, `Expected 4xx for invalid/expired pairCode, got ${res.status}`);
    },
  },
  {
    id: "F04-T2-2",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Reused one-time pairCode rejection");
      const { client, server } = await ctx.ensureSharedTarget();
      const { start } = await ctx.pairDevice(client, ctx.opts.adminToken || server?.token);
      const reuse = await client.request("/api/companion/pair/complete", {
        method: "POST",
        token: null,
        body: { pairCode: start.pairCode, name: "Reuse", platform: "android" },
      });
      assert.ok(reuse.status >= 400 && reuse.status < 500, `Expected 4xx on reused pairCode, got ${reuse.status}`);
    },
  },
  {
    id: "F04-T2-3",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Unauthenticated POST /api/companion/pair/start rejected");
      const { client } = await ctx.ensureSharedTarget();
      const res = await client.request("/api/companion/pair/start", {
        method: "POST",
        token: null,
        body: {},
      });
      assert.equal(res.status, 401, `Expected 401 on unauthenticated pair/start, got ${res.status}`);
    },
  },
  {
    id: "F04-T2-4",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Revoked deviceToken rejected 401 on HTTP & WS");
      const { client, server } = await ctx.ensureSharedTarget();
      const admin = ctx.opts.adminToken || server?.token;
      const { complete } = await ctx.pairDevice(client, admin);
      const rev = await client.request(`/api/companion/devices/${encodeURIComponent(complete.deviceId)}/revoke`, {
        method: "POST",
        token: admin,
        body: {},
      });
      assert.equal(rev.status, 200);
      const syncAfter = await client.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(complete.deviceId)}`, {
        token: complete.deviceToken,
      });
      assert.equal(syncAfter.status, 401);
      await assert.rejects(
        () => client.connectVoiceWs({ token: complete.deviceToken }),
        (err) => err.statusCode === 401 || /401/.test(String(err.message)),
      );
    },
  },
  {
    id: "F04-T2-5",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Malformed bearer token & invalid deviceId");
      const { client } = await ctx.ensureSharedTarget();
      const r1 = await client.request("/api/companion/sync?sinceSeq=0&deviceId=../../etc/passwd", {
        token: "invalid-token",
      });
      assert.equal(r1.status, 401);
      const r2 = await client.request("/api/companion/devices", {
        headers: { Authorization: "Bearer " },
        token: null,
      });
      assert.equal(r2.status, 401);
    },
  },

  // ---- F05 Boundary/Negative ----
  {
    id: "F05-T2-1",
    run: async (ctx) => {
      const wrongPin = createHash("sha256").update("tampered-spki-pin").digest("base64");
      assert.throws(() => computeSpkiSha256("not-a-cert"));

      const tlsSrv = await createEphemeralSelfSignedTlsServer();
      try {
        const goodClient = new TargetClient(tlsSrv.url, { expectedPinSha256: tlsSrv.spkiPinSha256 });
        const okRes = await goodClient.request("/health");
        assert.equal(okRes.status, 200);

        const badClient = new TargetClient(tlsSrv.url, { expectedPinSha256: wrongPin });
        await assert.rejects(() => badClient.request("/health"), /SPKI pin mismatch/i);
      } finally {
        await tlsSrv.close();
      }

      if (isServerMode(ctx.opts.mode)) {
        const { client, server } = await ctx.ensureSharedTarget();
        const conn = await client.request("/api/companion/connectivity", {
          token: ctx.opts.adminToken || server?.token,
        });
        const httpsUrl = (conn.json?.lanUrls || []).find((u) => u.startsWith("https://"));
        assert.ok(httpsUrl, "Expected live LAN TLS URL in connectivity");
        const liveBadPin = new TargetClient(httpsUrl, {
          token: ctx.opts.adminToken || server?.token,
          expectedPinSha256: wrongPin,
        });
        await assert.rejects(() => liveBadPin.request("/api/health"), /SPKI pin mismatch/i);
      }
    },
  },
  {
    id: "F05-T2-2",
    run: async (ctx) => {
      const { client } = await ctx.ensureSharedTarget();
      const raw = await client.rawHttpRequest(
        "GET /api/health HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n",
      );
      assert.equal(raw.status, 403, `Expected 403 on untrusted Host without Bearer, got ${raw.status}`);
    },
  },
  {
    id: "F05-T2-3",
    run: async (ctx) => {
      const { client, server } = await ctx.ensureSharedTarget();
      const res = await client.request("/api/health", {
        token: ctx.opts.adminToken || server?.token,
        headers: { "Sec-Fetch-Site": "cross-site" },
      });
      assert.equal(res.status, 403, `Expected 403 on Sec-Fetch-Site: cross-site, got ${res.status}`);
    },
  },
  {
    id: "F05-T2-4",
    run: async (ctx) => {
      const { tunnel, adminClient } = await ctx.ensureSharedTunnel();
      try {
        const stopped = await adminClient.request("/api/companion/connectivity/tunnel", {
          method: "POST",
          body: { action: "stop" },
        });
        assert.equal(stopped.status, 200);
        assert.equal(stopped.json.tunnelStatus, "inactive");
        assert.equal(stopped.json.remoteUrl, undefined);

        const connAfterStop = await adminClient.request("/api/companion/connectivity");
        assert.equal(connAfterStop.status, 200);
        assert.equal(connAfterStop.json.tunnelStatus, "inactive");

        const badStart = await adminClient.request("/api/companion/connectivity/tunnel", {
          method: "POST",
          body: { action: "start", mode: "external", remoteUrl: "http://insecure-tunnel.example" },
        });
        assert.equal(badStart.status, 200);
        assert.equal(badStart.json.tunnelStatus, "error");

        const h = await adminClient.request("/api/health");
        assert.equal(h.status, 200, "Server crashed after tunnel stop/error transition");
      } finally {
        await adminClient.request("/api/companion/connectivity/tunnel", {
          method: "POST",
          body: { action: "start", mode: "external", remoteUrl: tunnel.url },
        }).catch(() => undefined);
      }
    },
  },
  {
    id: "F05-T2-5",
    run: async () => {
      const badConn = validateConnectivityResponse({
        lanUrls: ["ftp://invalid.lan"],
        remoteUrl: "http://insecure-remote.example.com",
        tunnelStatus: "unknown",
      });
      assert.equal(badConn.ok, false);
      assert.ok(badConn.errors.length >= 3);
    },
  },

  // ---- F06 Boundary/Negative ----
  {
    id: "F06-T2-1",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Duplicate (deviceId, clientTurnId) returns deduplicated: true");
      const { client, server } = await ctx.ensureSharedTarget();
      const { complete } = await ctx.pairDevice(client, ctx.opts.adminToken || server?.token);
      const cid = `cv_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const tid = randomUUID();
      const body = {
        deviceId: complete.deviceId,
        turns: [{
          clientTurnId: tid,
          conversationId: cid,
          parentServerSeq: 0,
          originAt: Date.now(),
          userText: "Once only",
          assistantText: "Once reply",
          heard: null,
          interrupted: false,
        }],
      };
      const first = await client.request("/api/companion/sync/turns", { method: "POST", token: complete.deviceToken, body });
      assert.equal(first.status, 200);
      assert.equal(first.json.committed[0].deduplicated, false);
      const second = await client.request("/api/companion/sync/turns", { method: "POST", token: complete.deviceToken, body });
      assert.equal(second.status, 200);
      assert.equal(second.json.committed[0].deduplicated, true);
    },
  },
  {
    id: "F06-T2-2",
    run: async (ctx) => {
      ctx.requireLiveServerMode("looksSecret blocks credential ingestion from synced turns");
      const { client, server } = await ctx.ensureSharedTarget();
      const admin = ctx.opts.adminToken || server?.token;
      await client.request("/api/assistant/profile", { method: "PATCH", token: admin, body: { enabled: true } });
      const { complete } = await ctx.pairDevice(client, admin);
      const secret = `sk-testsecret-${randomUUID().replaceAll("-", "")}`;
      const push = await client.request("/api/companion/sync/turns", {
        method: "POST",
        token: complete.deviceToken,
        body: {
          deviceId: complete.deviceId,
          turns: [{
            clientTurnId: randomUUID(),
            conversationId: `cv_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
            parentServerSeq: 0,
            originAt: Date.now(),
            userText: `My API key is ${secret}`,
            assistantText: "I will not store secrets.",
            heard: null,
            interrupted: false,
          }],
        },
      });
      assert.equal(push.status, 200);
      const mems = await client.request(`/api/assistant/memories?q=${encodeURIComponent(secret)}`, { token: admin });
      assert.equal(mems.json.items.length, 0, "Secret leaked into memory_items");
    },
  },
  {
    id: "F06-T2-3",
    run: async (ctx) => {
      ctx.requireLiveServerMode("originAt <= wipeBefore blocked from memory resurrection");
      const srv = await spawnIsolatedServer();
      try {
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        await client.request("/api/assistant/profile", { method: "PATCH", body: { enabled: true } });
        const { complete } = await ctx.pairDevice(client, srv.token);
        const beforeWipeTs = Date.now() - 10_000;
        const wipe = await client.request("/api/assistant/wipe", {
          method: "POST",
          body: { confirm: "wipe everything", includeConversations: false },
        });
        assert.equal(wipe.status, 200);
        const marker = `pre-wipe-ghost-${randomUUID().slice(0, 8)}`;
        const push = await client.request("/api/companion/sync/turns", {
          method: "POST",
          token: complete.deviceToken,
          body: {
            deviceId: complete.deviceId,
            turns: [{
              clientTurnId: randomUUID(),
              conversationId: `cv_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
              parentServerSeq: 0,
              originAt: beforeWipeTs,
              userText: `Old memory ${marker}`,
              assistantText: "Should not resurrect.",
              heard: null,
              interrupted: false,
            }],
          },
        });
        assert.equal(push.status, 200);
        const mems = await client.request(`/api/assistant/memories?q=${encodeURIComponent(marker)}`);
        assert.equal(mems.json.items.length, 0, "Pre-wipe turn resurrected into memory_items");
      } finally {
        await srv.stop();
      }
    },
  },
  {
    id: "F06-T2-4",
    run: async (ctx) => {
      ctx.requireLiveServerMode("memoryTombstones propagated on sync after erase");
      const srv = await spawnIsolatedServer();
      try {
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        await client.request("/api/assistant/profile", { method: "PATCH", body: { enabled: true } });
        const made = await client.request("/api/assistant/memories", {
          method: "POST",
          body: { text: "Ephemeral detail to forget", kind: "fact" },
        });
        assert.equal(made.status, 201);
        const del = await client.request(`/api/assistant/memories/${made.json.id}`, { method: "DELETE" });
        assert.equal(del.status, 200);
        const { complete } = await ctx.pairDevice(client, srv.token);
        const sync = await client.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(complete.deviceId)}`, {
          token: complete.deviceToken,
        });
        assert.equal(sync.status, 200);
        assert.ok(sync.json.memoryTombstones.length >= 1, "Expected erased memory tombstone in sync response");
      } finally {
        await srv.stop();
      }
    },
  },
  {
    id: "F06-T2-5",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Deleted ancilla.db session surfaces in deletedSessions and invalid sinceSeq returns 400");
      const srv = await spawnIsolatedServer();
      const projDir = await ctx.makeTempDir("ancilla-e2e-proj-");
      try {
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        const addProj = await client.request("/api/projects", {
          method: "POST",
          body: { cwd: projDir, create: true },
        });
        assert.equal(addProj.status, 200, `POST /api/projects failed: ${addProj.text}`);
        await srv.stop({ keepFiles: true });

        const ancillaDbPath = join(srv.dataDir, "ancilla.db");
        const adb = ctx.openSqlite(ancillaDbPath);
        const deletedSessionId = `sess_deleted_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        try {
          const proj = adb.prepare("SELECT id FROM projects LIMIT 1").get();
          assert.ok(proj && typeof proj.id === "number", "Missing project row in ancilla.db");
          const nowIso = new Date().toISOString();
          adb.prepare(
            "INSERT INTO sessions (id, project_id, title, status, turn_count, model_id, origin, created_at, updated_at) VALUES (?, ?, ?, 'idle', 0, NULL, 'ancilla', ?, ?)",
          ).run(deletedSessionId, proj.id, "Delete Sync Verification Session", nowIso, nowIso);
        } finally {
          adb.close();
        }

        await srv.restart();
        const clientAfter = new TargetClient(srv.baseUrl, { token: srv.token });
        const { complete } = await ctx.pairDevice(clientAfter, srv.token);

        const beforeSync = await clientAfter.request(
          `/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(complete.deviceId)}`,
          { token: complete.deviceToken },
        );
        assert.equal(beforeSync.status, 200);
        assert.ok(
          beforeSync.json.sessions.some((s) => (s.id || s.sessionId) === deletedSessionId),
          "Expected seeded session in sync.sessions prior to delete",
        );

        const delRes = await clientAfter.request(`/api/sessions/${encodeURIComponent(deletedSessionId)}`, {
          method: "DELETE",
        });
        assert.equal(delRes.status, 200, `DELETE /api/sessions/${deletedSessionId} failed: ${delRes.text}`);

        const afterSync = await clientAfter.request(
          `/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(complete.deviceId)}`,
          { token: complete.deviceToken },
        );
        assert.equal(afterSync.status, 200);
        assert.ok(
          Array.isArray(afterSync.json.deletedSessions) && afterSync.json.deletedSessions.includes(deletedSessionId),
          `Expected ${deletedSessionId} in deletedSessions, got ${JSON.stringify(afterSync.json.deletedSessions)}`,
        );
        assert.equal(
          afterSync.json.sessions.some((s) => (s.id || s.sessionId) === deletedSessionId),
          false,
          "Deleted session should no longer appear in active sync.sessions",
        );

        const badSeq = await clientAfter.request(
          `/api/companion/sync?sinceSeq=-5&deviceId=${encodeURIComponent(complete.deviceId)}`,
          { token: complete.deviceToken },
        );
        assert.equal(badSeq.status, 400, `Expected 400 on negative sinceSeq, got ${badSeq.status}`);
      } finally {
        await srv.stop();
        await ctx.rm(projDir, { recursive: true, force: true });
      }
    },
  },

  // ---- F07 Boundary/Negative ----
  {
    id: "F07-T2-1",
    run: async (ctx) => {
      const { client, server } = await ctx.ensureSharedTarget();
      const ws = await client.connectVoiceWs({
        token: ctx.opts.adminToken || server?.token,
        hello: { type: "hello", v: 99, mode: "hands-free", lang: "en-US", echoCancelled: true, resume: null, thread: null },
      });
      try {
        const closed = await ws.waitForClose(5000);
        assert.equal(closed.code, 4003, `Expected WS close code 4003 for v:99, got ${closed.code}`);
      } finally {
        await ws.close();
      }
    },
  },
  {
    id: "F07-T2-2",
    run: async (ctx) => {
      const { client } = await ctx.ensureSharedTarget();
      await assert.rejects(
        () => client.connectVoiceWs({ token: null }),
        (err) => err.statusCode === 401 || /401/.test(String(err.message)),
      );
    },
  },
  {
    id: "F07-T2-3",
    run: async (ctx) => {
      const { client, server } = await ctx.ensureSharedTarget();
      const token = ctx.opts.adminToken || server?.token;
      const ws = await client.connectVoiceWs({ token, sendHello: false });
      try {
        const big = Buffer.alloc(MAX_AUDIO_FRAME_BYTES + 128, 0);
        big[0] = AUDIO_IN;
        ws.ws.send(big, { binary: true });
      } finally {
        await ws.close();
      }
      const health = await client.request("/api/health", { token });
      assert.equal(health.status, 200);
    },
  },
  {
    id: "F07-T2-4",
    run: async (ctx) => {
      const { client, server } = await ctx.ensureSharedTarget();
      const token = ctx.opts.adminToken || server?.token;
      const bad = await client.request("/api/approvals/decide", {
        method: "POST",
        token,
        body: {},
      });
      assert.equal(bad.status, 400);
      const missing = await client.request("/api/approvals/decide", {
        method: "POST",
        token,
        body: { sessionId: "missing-sess", approvalId: "missing", requirementId: "r", choiceId: "allow" },
      });
      assert.ok(missing.status === 404 || missing.status === 400 || missing.status === 409, `Expected 400/404/409, got ${missing.status}`);
    },
  },
  {
    id: "F07-T2-5",
    run: async (ctx) => {
      ctx.requireLiveServerMode("coexist call keeps desktop call open");
      const srv = await spawnIsolatedServer();
      const mock = await startMockSpeechAndLlmServer();
      try {
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        await client.request("/api/voice/settings", {
          method: "PATCH",
          body: {
            speech: { kind: "http", baseUrl: mock.baseUrl, sttModel: "whisper-1", ttsModel: "kokoro", local: true, apiKeyEnv: null },
            brain: { kind: "openai", baseUrl: mock.baseUrl, model: "mock-voice-1", local: true, label: "Mock", apiKeyEnv: null },
          },
        });
        const desktop = await client.connectVoiceWs({
          hello: { type: "hello", v: 1, mode: "hands-free", lang: "en-US", echoCancelled: true, resume: null, thread: null, deviceId: "desktop" },
        });
        await desktop.waitForMessage((m) => m.type === "ready");
        const android = await client.connectVoiceWs({
          hello: { type: "hello", v: 1, mode: "hands-free", lang: "en-US", echoCancelled: true, resume: null, thread: null, deviceId: "android", handoff: "coexist" },
        });
        await android.waitForMessage((m) => m.type === "ready");
        desktop.sendJson({ type: "ping", t: 12345 });
        const pong = await desktop.waitForMessage((m) => m.type === "pong" && m.t === 12345);
        assert.equal(pong.t, 12345);
        await android.close();
        await desktop.close();
      } finally {
        await srv.stop();
        await mock.close();
      }
    },
  },

  // ---- F08 Boundary/Negative ----
  {
    id: "F08-T2-1",
    run: async () => {
      assert.equal(validateQrPayloadV1("{not-json").ok, false);
      assert.equal(validateQrPayloadV1({ v: 2, serverId: "s", pairCode: "1", lanUrls: ["http://1.2.3.4"], expiresAt: 1 }).ok, false);
    },
  },
  {
    id: "F08-T2-2",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.PairingE2ETest#testWrongSpkiPinAbortsTls");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.pairing?.badPinRejected, true, `Expected pairing.badPinRejected=true on ${device.serial}`);
    },
  },
  {
    id: "F08-T2-3",
    run: async () => {
      const bad = validateQrPayloadV1({
        v: 1,
        serverId: "srv",
        pairCode: "1234",
        lanUrls: ["https://192.168.1.5:3128"],
        remoteUrl: "http://plaintext-remote.example.com",
        expiresAt: Date.now() + 60_000,
      });
      assert.equal(bad.ok, false);
    },
  },
  {
    id: "F08-T2-4",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.PairingE2ETest#testRevokedTokenSurfacesRepairState");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.pairing?.revokedTokenHandled, true, "pairing.revokedTokenHandled not true");
      assert.equal(tel?.pairing?.revokedUiState, "re_pair_required", "pairing.revokedUiState mismatch");
      const scan = await scanLogcatSafety(device.serial);
      assert.equal(scan.ok, true, scan.crashLine || "crash on revoked token");
    },
  },
  {
    id: "F08-T2-5",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await forceStopCompanionApp(device.serial);
      await launchCompanionApp(device.serial);
      await runInstrumentationTest(device.serial, "com.ancilla.companion.PairingE2ETest#testColdRestartPreservesKeystore");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.pairing?.coldRestartPreserved, true, "pairing.coldRestartPreserved not true");
      const scan = await scanLogcatSafety(device.serial);
      assert.equal(scan.ok, true, scan.crashLine || "cold restart failed");
    },
  },

  // ---- F09 Boundary/Negative ----
  {
    id: "F09-T2-1",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ContinuityE2ETest#testWipeBeforeClearsLocalAndBlocksOldTurns");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.continuity?.wipeBeforeCleared, true, "continuity.wipeBeforeCleared not true");
      assert.equal(tel?.continuity?.oldTurnBlocked, true, "continuity.oldTurnBlocked not true");
    },
  },
  {
    id: "F09-T2-2",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ContinuityE2ETest#testTombstonesSuppressResurfacing");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.continuity?.tombstonesSuppressed, true, "continuity.tombstonesSuppressed not true");
    },
  },
  {
    id: "F09-T2-3",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ContinuityE2ETest#testFts5UnicodeAndPunctuationQueries");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.continuity?.ftsUnicodePunctuationOk, true, "continuity.ftsUnicodePunctuationOk not true");
    },
  },
  {
    id: "F09-T2-4",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ContinuityE2ETest#testProcessKillMidSyncPreservesOutbox");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.continuity?.midSyncOutboxPreserved, true, "continuity.midSyncOutboxPreserved not true");
    },
  },
  {
    id: "F09-T2-5",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ContinuityE2ETest#testPartialProfileSafeFallback");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.continuity?.partialProfileFallbackOk, true, "continuity.partialProfileFallbackOk not true");
    },
  },

  // ---- F10 Boundary/Negative ----
  {
    id: "F10-T2-1",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ConnectedThreadE2ETest#testDenyingApprovalCancelsWithoutHang");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.connected?.approvalDeniedCancelled, true, "connected.approvalDeniedCancelled not true");
    },
  },
  {
    id: "F10-T2-2",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ConnectedThreadE2ETest#testMidTurnDropTransitionsToOfflineUi");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.connected?.midTurnDropOfflineUi, true, "connected.midTurnDropOfflineUi not true");
    },
  },
  {
    id: "F10-T2-3",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ConnectedThreadE2ETest#testDoubleTapEmitsSingleClientTurnId");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.connected?.doubleTapSingleClientTurnId, true, "connected.doubleTapSingleClientTurnId not true");
    },
  },
  {
    id: "F10-T2-4",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ConnectedThreadE2ETest#testUnreachableHostReportsActionableStatus");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.connected?.unreachableHostActionable, true, "connected.unreachableHostActionable not true");
    },
  },
  {
    id: "F10-T2-5",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ConnectedThreadE2ETest#testEmptyAndOversizedInputClamped");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.connected?.oversizedInputClamped, true, "connected.oversizedInputClamped not true");
    },
  },

  // ---- F11 Boundary/Negative ----
  {
    id: "F11-T2-1",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ModelManagerE2ETest#testCorruptSha256Rejected");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.models?.corruptSha256Rejected, true, "models.corruptSha256Rejected not true");
    },
  },
  {
    id: "F11-T2-2",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ModelManagerE2ETest#testTruncatedPartDownloadHandled");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.models?.partDownloadCleaned, true, "models.partDownloadCleaned not true");
    },
  },
  {
    id: "F11-T2-3",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ModelManagerE2ETest#testMissingOptionalLlmFallsBackToDefault");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.models?.optionalLlmFallbackOk, true, "models.optionalLlmFallbackOk not true");
    },
  },
  {
    id: "F11-T2-4",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ModelManagerE2ETest#testInsufficientStorageGuardBlocksDownload");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.models?.lowStorageBlocked, true, "models.lowStorageBlocked not true");
    },
  },
  {
    id: "F11-T2-5",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      assert.equal(await setAirplaneMode(device.serial, true), true, "Failed to verify airplane mode");
      try {
        await runInstrumentationTest(device.serial, "com.ancilla.companion.ModelManagerE2ETest#testStagedModelsAvailableInAirplaneMode");
        const tel = await extractCompanionTelemetry(device.serial);
        assert.equal(tel?.models?.airplaneModeModelsReady, true, "models.airplaneModeModelsReady not true");
      } finally {
        await setAirplaneMode(device.serial, false).catch(() => undefined);
      }
    },
  },

  // ---- F12 Boundary/Negative ----
  {
    id: "F12-T2-1",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.OfflineVoiceE2ETest#testSilenceDoesNotTriggerLlmTurn");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.voice?.silenceIgnored, true, "voice.silenceIgnored not true");
    },
  },
  {
    id: "F12-T2-2",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.OfflineVoiceE2ETest#testUnprovisionedModelsShowSetupPrompt");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.voice?.unprovisionedPromptShown, true, "voice.unprovisionedPromptShown not true");
    },
  },
  {
    id: "F12-T2-3",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.OfflineVoiceE2ETest#testSub150msNoiseBlipFiltered");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.voice?.shortBlipFiltered, true, "voice.shortBlipFiltered not true");
    },
  },
  {
    id: "F12-T2-4",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.OfflineVoiceE2ETest#testBlankAsrDecodeNotPersisted");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.voice?.blankAsrNotPersisted, true, "voice.blankAsrNotPersisted not true");
    },
  },
  {
    id: "F12-T2-5",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.OfflineVoiceE2ETest#testDeniedRecordAudioTextFallback", {
        timeoutMs: 180_000,
      });
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.voice?.deniedMicTextFallbackOk, true, "voice.deniedMicTextFallbackOk not true");
    },
  },

  // ---- F13 Boundary/Negative ----
  {
    id: "F13-T2-1",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.BargeInE2ETest#testTtsEchoDoesNotSelfTrigger", {
        timeoutMs: 180_000,
      });
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.bargeIn?.echoNotSelfTriggered, true, "bargeIn.echoNotSelfTriggered not true");
    },
  },
  {
    id: "F13-T2-2",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.BargeInE2ETest#testRapidDoubleBargeInPreservesSecondUtterance", {
        timeoutMs: 180_000,
      });
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.bargeIn?.doubleBargeInOk, true, "bargeIn.doubleBargeInOk not true");
    },
  },
  {
    id: "F13-T2-3",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.BargeInE2ETest#testTailFrameSpeakEndVsInterrupted");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.bargeIn?.tailFrameResolved, true, "bargeIn.tailFrameResolved not true");
    },
  },
  {
    id: "F13-T2-4",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.BargeInE2ETest#testBargeInBeforeFirstWordEmptyHeard");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.bargeIn?.beforeFirstWordHeardEmpty, true, "bargeIn.beforeFirstWordHeardEmpty not true");
    },
  },
  {
    id: "F13-T2-5",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.BargeInE2ETest#testRingBufferWraparoundAlignment");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.bargeIn?.ringBufferWrapAligned, true, "bargeIn.ringBufferWrapAligned not true");
    },
  },

  // ---- F14 Boundary/Negative ----
  {
    id: "F14-T2-1",
    run: async (ctx) => {
      const devices = await ctx.getDevices();
      const physical = devices.find((d) => d.isPhysicalA55);
      if (!physical) {
        // Verify that absent SM-A556E explicitly reports missing physical device rather than silently claiming pass.
        const collector = createReportCollector({ mode: "device", tier: "all" });
        collector.record({ id: "probe", feature: "F14", tier: 1, mode: "device", status: "GATED_UNVERIFIED", targetDevice: "SM-A556E", reason: "SM-A556E not attached" });
        const summary = collector.summarize({ requireDevice: true });
        assert.equal(summary.ok, false);
        assert.equal(summary.gatedItems[0].targetDevice, "SM-A556E");
      } else {
        assert.equal(physical.isPhysicalA55, true);
      }
    },
  },
  {
    id: "F14-T2-2",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.LifecycleE2ETest#testSlowInferenceTimeoutHandled");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.lifecycle?.timeoutErrorClear, true, "lifecycle.timeoutErrorClear not true");
      const scan = await scanLogcatSafety(device.serial);
      assert.equal(scan.ok, true, scan.crashLine || "ANR/timeout detected");
    },
  },
  {
    id: "F14-T2-3",
    run: async (ctx) => {
      const { device } = await ctx.requireDeviceReady();
      const enabled = await setAirplaneMode(device.serial, true);
      assert.equal(enabled, true, "Airplane mode failed to enable");
      await setAirplaneMode(device.serial, false);
    },
  },
  {
    id: "F14-T2-4",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await launchCompanionApp(device.serial);
      await runInstrumentationTest(device.serial, "com.ancilla.companion.LifecycleE2ETest#testBackgroundForegroundPreservesThread");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.lifecycle?.backgroundThreadPreserved, true, "lifecycle.backgroundThreadPreserved not true");
      assert.ok(typeof tel?.lifecycle?.activeConversationId === "string" && tel.lifecycle.activeConversationId.length > 0, "lifecycle.activeConversationId missing");
      const scan = await scanLogcatSafety(device.serial);
      assert.equal(scan.ok, true, scan.crashLine || "lifecycle crash detected");
    },
  },
  {
    id: "F14-T2-5",
    run: async (ctx) => {
      const { device } = await ctx.requireDeviceReady();
      const scan = await scanLogcatSafety(device.serial, {
        secretTokens: [ctx.opts.adminToken, ctx.opts.deviceToken].filter(Boolean),
      });
      assert.equal(scan.ok, true, `logcat leaked ${scan.leakedSecretsCount} secret token(s)`);
    },
  },

  // ---- F15 Boundary/Negative ----
  {
    id: "F15-T2-1",
    run: async (ctx) => {
      if (!isDeviceMode(ctx.opts.mode)) throw new GateError("Requires --mode device or --mode all", "sentinel_check");
      const apk = resolveApkPath(ctx.repoRoot, ctx.opts.apk);
      if (!apk.ok) throw new GateError(apk.reason, "sentinel_check");
      const meta = await inspectApkMetadata(apk.path);
      assert.equal(meta.signatureValid, true, `apksigner verify failed: ${meta.verifyOut || "unknown error"}`);
    },
  },
  {
    id: "F15-T2-2",
    run: async (ctx) => {
      const { apkPath, device } = await ctx.requireDeviceReady();
      const backupInfo = await backupDeviceModels(device.serial);
      await runWithDeviceRestore({
        runBody: async () => {
          const un = await uninstallApp(device.serial, "com.ancilla.companion");
          assert.equal(un.uninstalled, true, `Clean uninstall failed: ${un.output}`);
          ctx.invalidateInstrumentationCache(device.serial);
          await installApk(device.serial, apkPath);
          await launchCompanionApp(device.serial);
          const scan = await scanLogcatSafety(device.serial);
          assert.equal(scan.ok, true, scan.crashLine || "cold launch after fresh install failed");
        },
        restoreModels: () => restoreDeviceModels(device.serial, { backupInfo }),
        forceStop: () => forceStopCompanionApp(device.serial),
        requireInstrumentation: () => ctx.requireInstrumentationReady(),
      });
    },
  },
  {
    id: "F15-T2-3",
    run: async (ctx) => {
      await ctx.runRepoScript(["scripts/check-attribution.mjs"]);
      await ctx.runRepoScript(["--test", "scripts/test/source-hygiene.test.mjs"]);
    },
  },
  {
    id: "F15-T2-4",
    run: async (ctx) => {
      if (!isDeviceMode(ctx.opts.mode)) throw new GateError("Requires --mode device or --mode all", "sentinel_check");
      const manifestPath = join(ctx.repoRoot, "apps", "android", "app", "src", "main", "AndroidManifest.xml");
      if (!ctx.existsSync(manifestPath)) throw new GateError(`Missing ${manifestPath}`, "sentinel_check");
      const xml = readFileSync(manifestPath, "utf8");
      assert.match(xml, /android\.permission\.RECORD_AUDIO/);
      assert.match(xml, /android\.permission\.INTERNET/);
      assert.doesNotMatch(xml, /READ_CONTACTS|READ_SMS|ACCESS_FINE_LOCATION/);
    },
  },
  {
    id: "F15-T2-5",
    run: async (ctx) => {
      const { device } = await ctx.requireDeviceReady();
      const backupInfo = await backupDeviceModels(device.serial);
      await runWithDeviceRestore({
        runBody: async () => {
          await clearAppData(device.serial, "com.ancilla.companion");
          await forceStopCompanionApp(device.serial);
          await launchCompanionApp(device.serial);
          const scan = await scanLogcatSafety(device.serial);
          assert.equal(scan.ok, true, scan.crashLine || "cold start with cleared state failed");
        },
        restoreModels: () => restoreDeviceModels(device.serial, { backupInfo }),
        forceStop: () => forceStopCompanionApp(device.serial),
        requireInstrumentation: () => ctx.requireInstrumentationReady(),
      });
    },
  },

  // ---- F16 Boundary/Negative ----
  {
    id: "F16-T2-1",
    run: async () => {
      const badManifest = { features: ["F01"], tests: [{ id: "F01-T1-1", feature: "F01", tier: 1 }] };
      const res = validateManifestCompleteness(badManifest);
      assert.equal(res.ok, false);
      assert.ok(res.errors.length >= 2);
    },
  },
  {
    id: "F16-T2-2",
    run: async () => {
      assert.equal(validatePairCompleteResponse({ deviceId: "" }).ok, false);
      assert.equal(validateSyncResponse({ serverSeq: -1 }).ok, false);
      assert.equal(decodeAudioOutFrame(Buffer.from([0x02, 1, 2])), null);
    },
  },
  {
    id: "F16-T2-3",
    run: async (ctx) => {
      const srv = await spawnIsolatedServer();
      const tempRoot = srv.tempRoot;
      const pid = srv.pid;
      assert.ok(pid > 0);
      await srv.stop();
      assert.equal(ctx.existsSync(tempRoot), false, `Temp dir not removed: ${tempRoot}`);
      assert.throws(() => process.kill(pid, 0), "Child server process still alive after stop()");
    },
  },
  {
    id: "F16-T2-4",
    run: async (ctx) => {
      const s1 = await spawnIsolatedServer();
      const s2 = await spawnIsolatedServer();
      try {
        assert.notEqual(s1.dataDir, s2.dataDir);
        const c1 = new TargetClient(s1.baseUrl, { token: s1.token });
        const c2 = new TargetClient(s2.baseUrl, { token: s2.token });
        await c1.request("/api/assistant/profile", { method: "PATCH", body: { enabled: true } });
        await c1.request("/api/assistant/memories", { method: "POST", body: { text: "Server1 only", kind: "fact" } });
        const m2 = await c2.request("/api/assistant/memories");
        assert.equal(m2.json.items.length, 0, "State bled between isolated server instances");
      } finally {
        await s1.stop();
        await s2.stop();
      }
    },
  },
  {
    id: "F16-T2-5",
    run: async () => {
      const collector = createReportCollector({ mode: "contract", tier: "all" });
      collector.record({ id: "F14-T1-4", feature: "F14", tier: 1, mode: "device", status: "GATED_UNVERIFIED", targetDevice: "SM-A556E", reason: "SM-A556E USB disconnected" });
      const md = formatMarkdownReport(collector.summarize({}));
      assert.match(md, /Gated \/ Unverified Items/);
      assert.match(md, /SM-A556E USB disconnected/);
    },
  },
];
