import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  extractCompanionTelemetry,
  inspectApkMetadata,
  installApk,
  launchCompanionApp,
  runInstrumentationTest,
  scanLogcatSafety,
  setAirplaneMode,
} from "../drivers/adb.mjs";
import { resolveApkPath, runWslLoginBash } from "../lib/config.mjs";
import {
  computeSpkiSha256,
  validateConnectivityResponse,
  validateDevicesResponse,
  validateLatencyTelemetry,
  validateManifestCompleteness,
  validatePairCompleteResponse,
  validatePairStartResponse,
  validateQrPayloadV1,
  validateSyncResponse,
  validateSyncTurnsResponse,
  validateVoiceHelloV1,
} from "../lib/contracts.mjs";
import { createReportCollector } from "../lib/report.mjs";
import { scanBundleForNativeAddons, scanDaemonForServerImports } from "../lib/scanners.mjs";
import {
  TargetClient,
  spawnIsolatedServer,
  startMockSpeechAndLlmServer,
} from "../lib/server-harness.mjs";
import { GateError, isDeviceMode } from "../lib/test-kit.mjs";

export const TIER1_TESTS = [
  // ---- F01: Environment & Tooling Readiness ----
  {
    id: "F01-T1-1",
    run: async () => {
      const major = Number(process.versions.node.split(".")[0]);
      assert.ok(major >= 22, `Expected Node >= 22, got ${process.versions.node}`);
      await import("node:sqlite");
      await import("node:https");
      await import("node:crypto");
      await import("node:test");
      assert.equal(typeof fetch, "function");
      assert.equal(typeof WebSocket, "function");
      const { stdout } = await runWslLoginBash("node -p 'process.version'", 15_000);
      const wslVer = stdout.trim();
      assert.match(wslVer, /^v2[2-9]\./, `Expected WSL login Node >= 22, got ${wslVer}`);
    },
  },
  {
    id: "F01-T1-2",
    run: async (ctx) => {
      const probe = await ctx.getEnvProbe();
      assert.equal(probe.sdkPresent, true, "D:\\android-dev\\sdk missing");
      assert.equal(probe.adbPresent, true, "adb.exe missing");
      assert.equal(probe.emulatorPresent, true, "emulator.exe missing");
      assert.ok(probe.adbVersion && /Android Debug Bridge/i.test(probe.adbVersion), `Unexpected adb version: ${probe.adbVersion}`);
    },
  },
  {
    id: "F01-T1-3",
    run: async (ctx) => {
      const probe = await ctx.getEnvProbe();
      assert.equal(probe.hasSentinelAvd, true, `sentinel_check AVD missing; found [${probe.avds.join(", ")}]`);
    },
  },
  {
    id: "F01-T1-4",
    run: async (ctx) => {
      const cf = await ctx.getCloudflared();
      assert.equal(cf.present, true, `cloudflared.exe missing at ${cf.path}`);
      assert.ok(cf.version && /cloudflared version/i.test(cf.version), `Unexpected cloudflared version: ${cf.version}`);
    },
  },
  {
    id: "F01-T1-5",
    run: async (ctx) => {
      const probe = await ctx.getEnvProbe();
      assert.equal(probe.jdkPresent, true, "JDK 21 missing under D:\\android-dev\\jdk");
      assert.equal(probe.gradlePresent, true, "Gradle 9.9.2 missing under D:\\android-dev\\gradle");
      assert.equal(probe.androidCliPresent, true, "android-cli.exe missing");
      assert.ok(probe.androidCliVersion, "android-cli.exe --version returned empty");
    },
  },

  // ---- F02: Desktop Invariant & Bundling Preservation ----
  {
    id: "F02-T1-1",
    run: async (ctx) => {
      ctx.requireLiveServerMode("bundle-server.mjs execution check");
      await ctx.runRepoScript(["apps/desktop/scripts/bundle-server.mjs"], { timeoutMs: 120_000 });
      const resDir = join(ctx.repoRoot, "apps", "desktop", "src-tauri", "resources");
      assert.equal(ctx.existsSync(join(resDir, "server.cjs")), true, "server.cjs not produced");
      assert.equal(ctx.existsSync(join(resDir, "asr-worker.cjs")), true, "asr-worker.cjs not produced");
    },
  },
  {
    id: "F02-T1-2",
    run: async (ctx) => {
      ctx.requireLiveServerMode("bundled .node native addon scan");
      const resDir = join(ctx.repoRoot, "apps", "desktop", "src-tauri", "resources");
      const files = ["server.cjs", "asr-worker.cjs"].map((f) => join(resDir, f));
      const scan = scanBundleForNativeAddons(files);
      assert.equal(scan.ok, true, scan.violations.map((v) => `${v.file}: ${v.reason}`).join("; "));
    },
  },
  {
    id: "F02-T1-3",
    run: async (ctx) => {
      const scan = scanDaemonForServerImports(join(ctx.repoRoot, "packages", "daemon"));
      assert.ok(scan.filesScanned > 0, "No TypeScript files found in packages/daemon/src");
      assert.equal(scan.ok, true, scan.violations.map((v) => `${v.file}: ${v.reason}`).join("; "));
    },
  },
  {
    id: "F02-T1-4",
    run: async (ctx) => {
      const srv = await spawnIsolatedServer();
      try {
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        const prof = await client.request("/api/assistant/profile", {
          method: "PATCH",
          body: { enabled: true },
        });
        assert.equal(prof.status, 200, `Expected 200 enabling profile, got ${prof.status}`);
        const mem = await client.request("/api/assistant/memories", {
          method: "POST",
          body: { text: "Isolation check memory", kind: "fact" },
        });
        assert.equal(mem.status, 201);
        const assistantDb = join(srv.dataDir, "assistant.db");
        assert.equal(ctx.existsSync(assistantDb), true, "assistant.db was not created");
        const db = ctx.openSqlite(assistantDb);
        try {
          const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r.name));
          assert.ok(tables.includes("memory_items"), "assistant.db missing memory_items");
          assert.ok(!tables.includes("session_events"), "assistant.db must stay separate from ancilla.db session_events");
        } finally {
          db.close();
        }
      } finally {
        await srv.stop();
      }
    },
  },
  {
    id: "F02-T1-5",
    run: async (ctx) => {
      await ctx.runRepoScript(["scripts/check-attribution.mjs"]);
      await ctx.runRepoScript(["--test", "scripts/test/source-hygiene.test.mjs"]);
    },
  },

  // ---- F03: Assistant DB v10 Sync & Pairing Schema ----
  {
    id: "F03-T1-1",
    run: async (ctx) => {
      ctx.requireLiveServerMode("assistant.db v10 migration check");
      const srv = await spawnIsolatedServer();
      try {
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        await client.request("/api/assistant/profile", { method: "PATCH", body: { enabled: true } });
        const db = ctx.openSqlite(join(srv.dataDir, "assistant.db"));
        try {
          const row = db.prepare("PRAGMA user_version").get();
          assert.equal(Number(row.user_version), 10, `Expected assistant.db user_version === 10, got ${row.user_version}`);
        } finally {
          db.close();
        }
      } finally {
        await srv.stop();
      }
    },
  },
  {
    id: "F03-T1-2",
    run: async (ctx) => {
      ctx.requireLiveServerMode("v9 -> v10 upgrade preservation check");
      const srv = await spawnIsolatedServer();
      try {
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        await client.request("/api/assistant/profile", { method: "PATCH", body: { enabled: true } });
        const memRes = await client.request("/api/assistant/memories", {
          method: "POST",
          body: { text: "Pre-rollback v9 preservation fact", kind: "fact" },
        });
        assert.equal(memRes.status, 201);
        await srv.stop({ keepFiles: true });

        await ctx.runRepoScript(["scripts/assistant-rollback.mjs", srv.dataDir, "9"]);
        await srv.restart();
        const clientAfter = new TargetClient(srv.baseUrl, { token: srv.token });
        const listRes = await clientAfter.request("/api/assistant/memories?q=preservation");
        assert.equal(listRes.status, 200);
        assert.ok(listRes.json.items.some((m) => m.text.includes("Pre-rollback v9 preservation fact")));
      } finally {
        await srv.stop();
      }
    },
  },
  {
    id: "F03-T1-3",
    run: async (ctx) => {
      ctx.requireLiveServerMode("paired_devices & utterance_sync schema inspection");
      const srv = await spawnIsolatedServer();
      try {
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        await client.request("/api/assistant/profile", { method: "PATCH", body: { enabled: true } });
        const db = ctx.openSqlite(join(srv.dataDir, "assistant.db"));
        try {
          const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r.name));
          assert.ok(tables.includes("paired_devices"), "Missing paired_devices table");
          assert.ok(tables.includes("utterance_sync"), "Missing utterance_sync table");
          const pdCols = db.prepare("PRAGMA table_info(paired_devices)").all().map((c) => String(c.name));
          assert.ok(pdCols.includes("token_hash") || pdCols.includes("device_id"), `Unexpected paired_devices columns: ${pdCols.join(",")}`);
        } finally {
          db.close();
        }
      } finally {
        await srv.stop();
      }
    },
  },
  {
    id: "F03-T1-4",
    run: async (ctx) => {
      ctx.requireLiveServerMode("assistant-rollback.mjs v10 -> v9 verification");
      const srv = await spawnIsolatedServer();
      try {
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        await client.request("/api/assistant/profile", { method: "PATCH", body: { enabled: true } });
        await srv.stop({ keepFiles: true });

        await ctx.runRepoScript(["scripts/assistant-rollback.mjs", srv.dataDir, "9"]);
        const db = ctx.openSqlite(join(srv.dataDir, "assistant.db"));
        try {
          const row = db.prepare("PRAGMA user_version").get();
          assert.equal(Number(row.user_version), 9, "Rollback to v9 did not set user_version = 9");
          const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r.name));
          assert.ok(!tables.includes("paired_devices"), "paired_devices still exists after rollback to v9");
          assert.ok(!tables.includes("utterance_sync"), "utterance_sync still exists after rollback to v9");
        } finally {
          db.close();
        }
        const exports = readdirSync(srv.dataDir).filter((f) => f.startsWith("assistant-export-before-rollback-"));
        assert.ok(exports.length >= 1, "Rollback JSON export not created");
      } finally {
        await srv.stop();
      }
    },
  },
  {
    id: "F03-T1-5",
    run: async (ctx) => {
      ctx.requireLiveServerMode("companion erasure & wipe cleanup");
      const srv = await spawnIsolatedServer();
      try {
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        await client.request("/api/assistant/profile", { method: "PATCH", body: { enabled: true } });
        const { complete } = await ctx.pairDevice(client, srv.token);
        const mem1 = await client.request("/api/assistant/memories", { method: "POST", body: { text: "Erase-target companion fact", kind: "fact" } });
        assert.equal(mem1.status, 201);
        const mem2 = await client.request("/api/assistant/memories", { method: "POST", body: { text: "Wipe-target companion fact", kind: "fact" } });
        assert.equal(mem2.status, 201);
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
              userText: "Remember my favorite desk lamp is brass.",
              assistantText: "Noted your brass desk lamp.",
              heard: null,
              interrupted: false,
            }],
          },
        });
        assert.equal(push.status, 200);

        // 1. Exercise erase() via DELETE /api/assistant/memories/:id
        const delRes = await client.request(`/api/assistant/memories/${mem1.json.id}`, { method: "DELETE" });
        assert.equal(delRes.status, 200);
        const dbAfterErase = ctx.openSqlite(join(srv.dataDir, "assistant.db"));
        try {
          const erasedRow = dbAfterErase.prepare("SELECT status, text FROM memory_items WHERE id = ?").get(mem1.json.id);
          assert.equal(erasedRow?.status, "deleted");
          assert.equal(erasedRow?.text, "");
          const tombCount = Number(dbAfterErase.prepare("SELECT COUNT(*) AS n FROM memory_tombstones").get().n);
          assert.ok(tombCount >= 1, "erase() did not record memory_tombstones");
          const logDel = dbAfterErase
            .prepare("SELECT action FROM companion_sync_log WHERE entity_kind = 'memory_item' AND entity_id = ? ORDER BY server_seq DESC LIMIT 1")
            .get(mem1.json.id);
          assert.equal(logDel?.action, "delete", "erase() did not record delete in companion_sync_log");
        } finally {
          dbAfterErase.close();
        }

        // 2. Exercise wipe() with includeConversations: true
        const wipe = await client.request("/api/assistant/wipe", {
          method: "POST",
          body: { confirm: "wipe everything", includeConversations: true },
        });
        assert.equal(wipe.status, 200);
        const list = await client.request("/api/assistant/memories");
        assert.equal(list.json.items.length, 0);
        const dbAfterWipe = ctx.openSqlite(join(srv.dataDir, "assistant.db"));
        try {
          assert.equal(Number(dbAfterWipe.prepare("SELECT COUNT(*) AS n FROM memory_items").get().n), 0, "memory_items not cleared on wipe");
          assert.equal(Number(dbAfterWipe.prepare("SELECT COUNT(*) AS n FROM memory_tombstones").get().n), 0, "memory_tombstones not cleared on wipe");
          assert.equal(Number(dbAfterWipe.prepare("SELECT COUNT(*) AS n FROM utterance_sync").get().n), 0, "utterance_sync not cleared on wipe");
          assert.equal(Number(dbAfterWipe.prepare("SELECT COUNT(*) AS n FROM companion_sync_log").get().n), 0, "companion_sync_log not cleared on wipe");
          assert.equal(Number(dbAfterWipe.prepare("SELECT COUNT(*) AS n FROM utterances").get().n), 0, "utterances not cleared on wipe");
          assert.equal(Number(dbAfterWipe.prepare("SELECT COUNT(*) AS n FROM conversations").get().n), 0, "conversations not cleared on wipe");
        } finally {
          dbAfterWipe.close();
        }
      } finally {
        await srv.stop();
      }
    },
  },

  // ---- F04: Secure Pairing & Scoped Device Tokens ----
  {
    id: "F04-T1-1",
    run: async (ctx) => {
      ctx.requireLiveServerMode("/api/companion/pair/start");
      const { client, server } = await ctx.ensureSharedTarget();
      const res = await client.request("/api/companion/pair/start", {
        method: "POST",
        token: ctx.opts.adminToken || server?.token,
        body: {},
      });
      assert.equal(res.status, 200, `Expected 200 from /api/companion/pair/start, got ${res.status}`);
      const check = validatePairStartResponse(res.json);
      assert.equal(check.ok, true, check.errors.join("; "));
    },
  },
  {
    id: "F04-T1-2",
    run: async (ctx) => {
      ctx.requireLiveServerMode("/api/companion/pair/complete");
      const { client, server } = await ctx.ensureSharedTarget();
      const { complete } = await ctx.pairDevice(client, ctx.opts.adminToken || server?.token);
      const check = validatePairCompleteResponse(complete);
      assert.equal(check.ok, true, check.errors.join("; "));
    },
  },
  {
    id: "F04-T1-3",
    run: async (ctx) => {
      ctx.requireLiveServerMode("deviceToken bearer auth across companion & voice");
      const { client, server } = await ctx.ensureSharedTarget();
      const { complete } = await ctx.pairDevice(client, ctx.opts.adminToken || server?.token);
      const syncRes = await client.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(complete.deviceId)}`, {
        token: complete.deviceToken,
      });
      assert.equal(syncRes.status, 200, `Expected 200 from /api/companion/sync with deviceToken, got ${syncRes.status}`);
      const ws = await client.connectVoiceWs({
        token: complete.deviceToken,
        hello: {
          type: "hello",
          v: 1,
          mode: "hands-free",
          lang: "en-US",
          echoCancelled: true,
          resume: null,
          thread: null,
          deviceId: complete.deviceId,
          handoff: "coexist",
        },
      });
      try {
        const msg = await ws.waitForMessage((m) => m.type === "ready" || m.type === "error", 5000);
        assert.ok(msg.type === "ready" || msg.type === "error");
      } finally {
        await ws.close();
      }
    },
  },
  {
    id: "F04-T1-4",
    run: async (ctx) => {
      ctx.requireLiveServerMode("GET /api/companion/devices");
      const { client, server } = await ctx.ensureSharedTarget();
      const admin = ctx.opts.adminToken || server?.token;
      const { complete } = await ctx.pairDevice(client, admin, { name: "Galaxy-A55-Test" });
      const res = await client.request("/api/companion/devices", { token: admin });
      assert.equal(res.status, 200);
      const check = validateDevicesResponse(res.json);
      assert.equal(check.ok, true, check.errors.join("; "));
      assert.ok(res.json.devices.some((d) => d.deviceId === complete.deviceId));
    },
  },
  {
    id: "F04-T1-5",
    run: async (ctx) => {
      ctx.requireLiveServerMode("POST /api/companion/devices/:id/revoke");
      const { client, server } = await ctx.ensureSharedTarget();
      const admin = ctx.opts.adminToken || server?.token;
      const { complete } = await ctx.pairDevice(client, admin, { name: "Revoke-Target" });
      const rev = await client.request(`/api/companion/devices/${encodeURIComponent(complete.deviceId)}/revoke`, {
        method: "POST",
        token: admin,
        body: {},
      });
      assert.equal(rev.status, 200);
      assert.equal(rev.json?.ok, true);
    },
  },

  // ---- F05: Dual-Path LAN TLS & Remote Internet Transport ----
  {
    id: "F05-T1-1",
    run: async (ctx) => {
      ctx.requireLiveServerMode("GET /api/companion/connectivity");
      const { client, server } = await ctx.ensureSharedTarget();
      const res = await client.request("/api/companion/connectivity", {
        token: ctx.opts.adminToken || server?.token,
      });
      assert.equal(res.status, 200);
      const check = validateConnectivityResponse(res.json);
      assert.equal(check.ok, true, check.errors.join("; "));
    },
  },
  {
    id: "F05-T1-2",
    run: async (ctx) => {
      ctx.requireLiveServerMode("LAN HTTPS TLS listener SPKI pin check");
      const { client, server } = await ctx.ensureSharedTarget();
      const conn = await client.request("/api/companion/connectivity", {
        token: ctx.opts.adminToken || server?.token,
      });
      assert.equal(conn.status, 200);
      const httpsUrl = (conn.json.lanUrls || []).find((u) => u.startsWith("https://"));
      assert.ok(httpsUrl, `Expected https:// LAN URL in connectivity.lanUrls, got ${JSON.stringify(conn.json.lanUrls)}`);
      assert.ok(conn.json.certPinSha256, "Expected certPinSha256 in connectivity response");
      const tlsClient = new TargetClient(httpsUrl, {
        token: ctx.opts.adminToken || server?.token,
        expectedPinSha256: conn.json.certPinSha256,
      });
      const health = await tlsClient.request("/api/health");
      assert.equal(health.status, 200);
    },
  },
  {
    id: "F05-T1-3",
    run: async (ctx) => {
      ctx.requireLiveServerMode("deviceToken bypasses strict Host check");
      const { client, server } = await ctx.ensureSharedTarget();
      const { complete } = await ctx.pairDevice(client, ctx.opts.adminToken || server?.token);
      const res = await client.request("/api/health", {
        token: complete.deviceToken,
        hostHeader: "companion-remote.example:8443",
      });
      assert.equal(res.status, 200, `Expected 200 with valid deviceToken and custom Host, got ${res.status}`);
    },
  },
  {
    id: "F05-T1-4",
    run: async (ctx) => {
      const { tunnel, adminClient, remoteClient } = await ctx.ensureSharedTunnel();
      const conn = await adminClient.request("/api/companion/connectivity");
      assert.equal(conn.status, 200);
      assert.equal(conn.json.tunnelStatus, "running");
      assert.equal(conn.json.remoteUrl, tunnel.url);

      const pairStart = await adminClient.request("/api/companion/pair/start", { method: "POST", body: {} });
      assert.equal(pairStart.status, 200);
      const qr = validateQrPayloadV1(pairStart.json.qrPayload);
      assert.equal(qr.ok, true, qr.errors.join("; "));
      assert.equal(qr.value.remoteUrl, tunnel.url);

      const health = await remoteClient.request("/api/health", { timeoutMs: 20_000 });
      assert.equal(health.status, 200);
      assert.equal(health.json?.ok, true);
    },
  },
  {
    id: "F05-T1-5",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Desktop 127.0.0.1 HTTP remains functional with LAN TLS");
      const { client, server } = await ctx.ensureSharedTarget();
      const h = await client.request("/api/health", { token: ctx.opts.adminToken || server?.token });
      assert.equal(h.status, 200);
      assert.equal(h.json?.ok, true);
    },
  },

  // ---- F06: Idempotent Bidirectional Sync & Erasure Propagation ----
  {
    id: "F06-T1-1",
    run: async (ctx) => {
      ctx.requireLiveServerMode("GET /api/companion/sync?sinceSeq=0");
      const { client, server } = await ctx.ensureSharedTarget();
      const { complete } = await ctx.pairDevice(client, ctx.opts.adminToken || server?.token);
      const res = await client.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(complete.deviceId)}`, {
        token: complete.deviceToken,
      });
      assert.equal(res.status, 200);
      const check = validateSyncResponse(res.json);
      assert.equal(check.ok, true, check.errors.join("; "));
    },
  },
  {
    id: "F06-T1-2",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Incremental sync sinceSeq=N");
      const { client, server } = await ctx.ensureSharedTarget();
      const { complete } = await ctx.pairDevice(client, ctx.opts.adminToken || server?.token);
      const baseline = await client.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(complete.deviceId)}`, {
        token: complete.deviceToken,
      });
      assert.equal(baseline.status, 200);
      const seq0 = baseline.json.serverSeq;
      const convId = `cv_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const push = await client.request("/api/companion/sync/turns", {
        method: "POST",
        token: complete.deviceToken,
        body: {
          deviceId: complete.deviceId,
          turns: [{
            clientTurnId: randomUUID(),
            conversationId: convId,
            parentServerSeq: seq0,
            originAt: Date.now(),
            userText: "Incremental sync turn",
            assistantText: "Captured incremental delta.",
            heard: null,
            interrupted: false,
          }],
        },
      });
      assert.equal(push.status, 200);
      const delta = await client.request(`/api/companion/sync?sinceSeq=${seq0}&deviceId=${encodeURIComponent(complete.deviceId)}`, {
        token: complete.deviceToken,
      });
      assert.equal(delta.status, 200);
      assert.ok(delta.json.serverSeq > seq0);
      assert.ok(delta.json.utterances.every((u) => u.serverSeq > seq0));
      assert.ok(delta.json.utterances.some((u) => u.conversationId === convId));
    },
  },
  {
    id: "F06-T1-3",
    run: async (ctx) => {
      ctx.requireLiveServerMode("POST /api/companion/sync/turns monotonic serverSeq");
      const { client, server } = await ctx.ensureSharedTarget();
      const { complete } = await ctx.pairDevice(client, ctx.opts.adminToken || server?.token);
      const convId = `cv_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const res = await client.request("/api/companion/sync/turns", {
        method: "POST",
        token: complete.deviceToken,
        body: {
          deviceId: complete.deviceId,
          turns: [
            {
              clientTurnId: randomUUID(),
              conversationId: convId,
              parentServerSeq: 0,
              originAt: Date.now(),
              userText: "First synced turn",
              assistantText: "First synced reply",
              heard: null,
              interrupted: false,
            },
            {
              clientTurnId: randomUUID(),
              conversationId: convId,
              parentServerSeq: 0,
              originAt: Date.now() + 10,
              userText: "Second synced turn",
              assistantText: "Second synced reply",
              heard: null,
              interrupted: false,
            },
          ],
        },
      });
      assert.equal(res.status, 200);
      const check = validateSyncTurnsResponse(res.json);
      assert.equal(check.ok, true, check.errors.join("; "));
      assert.equal(res.json.committed.length, 2);
      assert.ok(res.json.committed[1].serverSeq > res.json.committed[0].serverSeq);
    },
  },
  {
    id: "F06-T1-4",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Synced turns trigger EventIngestor / MemoryStore capture");
      const { client, server } = await ctx.ensureSharedTarget();
      const admin = ctx.opts.adminToken || server?.token;
      await client.request("/api/assistant/profile", { method: "PATCH", token: admin, body: { enabled: true } });
      const { complete } = await ctx.pairDevice(client, admin);
      const uniqueToken = `orchid-notebook-${randomUUID().slice(0, 8)}`;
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
            userText: `Remember that my project codename is ${uniqueToken}.`,
            assistantText: `Noted, your project codename is ${uniqueToken}.`,
            heard: null,
            interrupted: false,
          }],
        },
      });
      assert.equal(push.status, 200);
      const mems = await client.request(`/api/assistant/memories?q=${encodeURIComponent(uniqueToken)}`, { token: admin });
      assert.equal(mems.status, 200);
      assert.ok(mems.json.items.length >= 1, `Expected synced turn memory for ${uniqueToken}`);
    },
  },
  {
    id: "F06-T1-5",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Linked museSessionId mirrors into ancilla.db");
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

        // Seed a valid Muse session row in ancilla.db so companionSync mirrors into it cleanly.
        const ancillaDbPath = join(srv.dataDir, "ancilla.db");
        const adb = ctx.openSqlite(ancillaDbPath);
        try {
          const proj = adb.prepare("SELECT id FROM projects LIMIT 1").get();
          assert.ok(proj && typeof proj.id === "number", "Missing project row in ancilla.db");
          const nowIso = new Date().toISOString();
          adb.prepare(
            "INSERT INTO sessions (id, project_id, title, status, turn_count, model_id, origin, created_at, updated_at) VALUES (?, ?, ?, 'idle', 0, NULL, 'ancilla', ?, ?)",
          ).run("sess_companion_mirror", proj.id, "Mirror Test Session", nowIso, nowIso);
        } finally {
          adb.close();
        }

        await srv.restart();
        const clientAfter = new TargetClient(srv.baseUrl, { token: srv.token });
        const { complete } = await ctx.pairDevice(clientAfter, srv.token);
        const turnUuid = randomUUID();
        const push = await clientAfter.request("/api/companion/sync/turns", {
          method: "POST",
          token: complete.deviceToken,
          body: {
            deviceId: complete.deviceId,
            turns: [{
              clientTurnId: turnUuid,
              conversationId: `cv_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
              museSessionId: "sess_companion_mirror",
              parentServerSeq: 0,
              originAt: Date.now(),
              userText: "Mirror check user message",
              assistantText: "Mirror check assistant reply",
              heard: null,
              interrupted: false,
            }],
          },
        });
        assert.equal(push.status, 200);

        const sync = await clientAfter.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(complete.deviceId)}`, {
          token: complete.deviceToken,
        });
        assert.equal(sync.status, 200);
        assert.ok(
          sync.json.sessions.some((s) => (s.id || s.sessionId) === "sess_companion_mirror"),
          "sess_companion_mirror missing from sync.sessions",
        );
        const mirroredEvents = sync.json.sessionEvents.filter(
          (ev) => ev.sessionId === "sess_companion_mirror" && ev.params?.clientTurnId === turnUuid,
        );
        assert.equal(mirroredEvents.length, 2, `Expected 2 mirrored sessionEvents (user+assistant), got ${mirroredEvents.length}`);
        assert.ok(mirroredEvents.some((ev) => ev.params?.item?.kind === "userMessage" && ev.params?.item?.text === "Mirror check user message"));
        assert.ok(mirroredEvents.some((ev) => ev.params?.item?.kind === "agentMessage" && ev.params?.item?.text === "Mirror check assistant reply"));

        const adbCheck = ctx.openSqlite(ancillaDbPath);
        try {
          const evRows = adbCheck
            .prepare("SELECT method, params FROM session_events WHERE session_id = ?")
            .all("sess_companion_mirror");
          assert.ok(evRows.some((r) => String(r.params).includes(turnUuid)), "ancilla.db session_events missing mirrored turn");
          const turnRow = adbCheck.prepare("SELECT status FROM turns WHERE id = ?").get(`companion:${complete.deviceId}:${turnUuid}`);
          assert.equal(turnRow?.status, "completed", "ancilla.db turns missing mirrored turn");
        } finally {
          adbCheck.close();
        }
      } finally {
        await srv.stop();
        await ctx.rm(projDir, { recursive: true, force: true });
      }
    },
  },

  // ---- F07: Voice Call Handoff & Remote Tool Approvals ----
  {
    id: "F07-T1-1",
    run: async (ctx) => {
      ctx.requireLiveServerMode("/api/voice/ws hello v1 with deviceId & handoff: coexist");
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
        const ws1 = await client.connectVoiceWs({
          hello: { type: "hello", v: 1, mode: "hands-free", lang: "en-US", echoCancelled: true, resume: null, thread: null, deviceId: "desktop" },
        });
        const r1 = await ws1.waitForMessage((m) => m.type === "ready");
        assert.equal(r1.type, "ready");
        const ws2 = await client.connectVoiceWs({
          hello: { type: "hello", v: 1, mode: "hands-free", lang: "en-US", echoCancelled: true, resume: null, thread: null, deviceId: "android-1", handoff: "coexist" },
        });
        const r2 = await ws2.waitForMessage((m) => m.type === "ready");
        assert.equal(r2.type, "ready");
        assert.equal(ws1.closedInfo, null, "coexist closed existing desktop call");
        await ws2.close();
        await ws1.close();
      } finally {
        await srv.stop();
        await mock.close();
      }
    },
  },
  {
    id: "F07-T1-2",
    run: async (ctx) => {
      ctx.requireLiveServerMode("handoff: transfer closes prior call cleanly");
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
        const ws1 = await client.connectVoiceWs({
          hello: { type: "hello", v: 1, mode: "hands-free", lang: "en-US", echoCancelled: true, resume: null, thread: null, deviceId: "desktop" },
        });
        await ws1.waitForMessage((m) => m.type === "ready");
        const ws2 = await client.connectVoiceWs({
          hello: { type: "hello", v: 1, mode: "hands-free", lang: "en-US", echoCancelled: true, resume: null, thread: null, deviceId: "android-1", handoff: "transfer" },
        });
        await ws2.waitForMessage((m) => m.type === "ready");
        const closed = await ws1.waitForClose(5000);
        assert.ok(closed, "Expected prior call to close on handoff: transfer");
        await ws2.close();
      } finally {
        await srv.stop();
        await mock.close();
      }
    },
  },
  {
    id: "F07-T1-3",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Connected thread turn executes desktop brain");
      const srv = await spawnIsolatedServer();
      const mock = await startMockSpeechAndLlmServer();
      try {
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        const { complete } = await ctx.pairDevice(client, srv.token);
        await client.request("/api/voice/settings", {
          method: "PATCH",
          body: {
            speech: { kind: "http", baseUrl: mock.baseUrl, sttModel: "whisper-1", ttsModel: "kokoro", local: true, apiKeyEnv: null },
            brain: { kind: "openai", baseUrl: mock.baseUrl, model: "mock-voice-1", local: true, label: "Mock", apiKeyEnv: null },
          },
        });
        const ws = await client.connectVoiceWs({
          token: complete.deviceToken,
          hello: { type: "hello", v: 1, mode: "hands-free", lang: "en-US", echoCancelled: true, resume: null, thread: null, deviceId: complete.deviceId, handoff: "coexist" },
        });
        await ws.waitForMessage((m) => m.type === "ready");
        ws.sendJson({ type: "text", text: "Hello desktop brain" });
        const reply = await ws.waitForMessage((m) => m.type === "assistant" && m.done === true);
        assert.match(reply.text, /Acknowledged/i);
        await ws.waitForMessage((m) => m.type === "speak_end");
        await ws.close();
      } finally {
        await srv.stop();
        await mock.close();
      }
    },
  },
  {
    id: "F07-T1-4",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Pending approvals emitted via SSE / sync");
      const srv = await spawnIsolatedServer();
      const mock = await startMockSpeechAndLlmServer();
      try {
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        await client.request("/api/voice/settings", {
          method: "PATCH",
          body: {
            speech: { kind: "http", baseUrl: mock.baseUrl, sttModel: "whisper-1", ttsModel: "kokoro", local: true, apiKeyEnv: null },
            brain: { kind: "openai", baseUrl: mock.baseUrl, model: "mock-voice-1", local: false, label: "Mock", apiKeyEnv: null },
            apiKey: "mock-e2e-key",
          },
        });
        const { complete } = await ctx.pairDevice(client, srv.token);
        const sse = await client.openSse({ token: complete.deviceToken });
        try {
          const hello = await sse.waitFor((f) => f.event === "ancilla" && f.json?.type === "hello");
          assert.equal(hello.json.type, "hello");

          const convId = `cv_f07_t1_4_${randomUUID().slice(0, 8)}`;
          const turnRes = await client.request(`/api/companion/conversations/${convId}/turns`, {
            method: "POST",
            token: complete.deviceToken,
            body: { text: "Please launch https://example.com/e2e-f07-t1-4", createIfMissing: true },
          });
          assert.equal(turnRes.status, 200, `Expected 200 from connected turn, got ${turnRes.status}: ${turnRes.text}`);
          assert.ok(turnRes.json.pendingApprovals.length >= 1, "Expected pending approval from launch tool");

          const approvalEv = await sse.waitFor(
            (f) => f.event === "ancilla" && f.json?.type === "companion-approval" && Array.isArray(f.json.pending) && f.json.pending.length >= 1,
          );
          assert.equal(approvalEv.json.pending[0].kind, "launch");

          const sync = await client.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(complete.deviceId)}`, {
            token: complete.deviceToken,
          });
          assert.equal(sync.status, 200);
          assert.equal(Array.isArray(sync.json.pendingApprovals), true, "pendingApprovals array missing from sync");
          assert.ok(sync.json.pendingApprovals.length >= 1, "Expected pending approval in /api/companion/sync");

          await client.request(`/api/companion/approvals/${encodeURIComponent(sync.json.pendingApprovals[0].id)}/decide`, {
            method: "POST",
            token: complete.deviceToken,
            body: { allow: false },
          });
        } finally {
          sse.close();
        }
      } finally {
        await srv.stop();
        await mock.close();
      }
    },
  },
  {
    id: "F07-T1-5",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Approval endpoint resolves pending approval with deviceToken");
      const srv = await spawnIsolatedServer();
      const mock = await startMockSpeechAndLlmServer();
      try {
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        await client.request("/api/voice/settings", {
          method: "PATCH",
          body: {
            speech: { kind: "http", baseUrl: mock.baseUrl, sttModel: "whisper-1", ttsModel: "kokoro", local: true, apiKeyEnv: null },
            brain: { kind: "openai", baseUrl: mock.baseUrl, model: "mock-voice-1", local: false, label: "Mock", apiKeyEnv: null },
            apiKey: "mock-e2e-key",
          },
        });
        const { complete } = await ctx.pairDevice(client, srv.token);
        const convId = `cv_f07_t1_5_${randomUUID().slice(0, 8)}`;
        const turnRes = await client.request(`/api/companion/conversations/${convId}/turns`, {
          method: "POST",
          token: complete.deviceToken,
          body: { text: "Please launch https://example.com/e2e-f07-t1-5", createIfMissing: true },
        });
        assert.equal(turnRes.status, 200);
        const approvalId = turnRes.json.pendingApprovals?.[0]?.id;
        assert.ok(approvalId, "Expected pending approval id");

        const decide = await client.request(`/api/companion/approvals/${encodeURIComponent(approvalId)}/decide`, {
          method: "POST",
          token: complete.deviceToken,
          body: { allow: false },
        });
        assert.equal(decide.status, 200, `Expected 200 deciding approval, got ${decide.status}: ${decide.text}`);
        assert.equal(decide.json.ok, true);
        assert.equal(decide.json.pending.length, 0);

        const syncAfter = await client.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(complete.deviceId)}`, {
          token: complete.deviceToken,
        });
        assert.equal(syncAfter.status, 200);
        assert.equal(syncAfter.json.pendingApprovals.length, 0);

        const sessionApproveAuthCheck = await client.request("/api/approvals/decide", {
          method: "POST",
          token: complete.deviceToken,
          body: { sessionId: "nonexistent", approvalId: "a1", requirementId: "r1", choiceId: "allow" },
        });
        assert.notEqual(sessionApproveAuthCheck.status, 401, "deviceToken rejected by /api/approvals/decide");
        assert.notEqual(sessionApproveAuthCheck.status, 403, "deviceToken forbidden by /api/approvals/decide");
      } finally {
        await srv.stop();
        await mock.close();
      }
    },
  },

  // ---- F08: Android App Shell & Secure Pairing UI ----
  {
    id: "F08-T1-1",
    run: async (ctx) => {
      await ctx.requireDeviceReady();
      const apk = resolveApkPath(ctx.repoRoot, ctx.opts.apk);
      assert.equal(apk.ok, true, apk.reason);
      assert.ok(statSync(apk.path).size > 100_000, "APK unexpectedly small");
    },
  },
  {
    id: "F08-T1-2",
    run: async (ctx) => {
      const { apkPath, device } = await ctx.requireDeviceReady();
      await installApk(device.serial, apkPath);
      const out = await launchCompanionApp(device.serial);
      assert.match(out, /Status:\s*ok|Starting:/i);
    },
  },
  {
    id: "F08-T1-3",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.PairingE2ETest#testManualPairCodeAndKeystore");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.pairing?.manualPairOk, true, "pairing.manualPairOk not true");
      assert.equal(tel?.pairing?.keystorePersisted, true, "pairing.keystorePersisted not true");
      const safety = await scanLogcatSafety(device.serial);
      assert.equal(safety.ok, true, safety.crashLine || "logcat safety failed");
    },
  },
  {
    id: "F08-T1-4",
    run: async () => {
      const sample = JSON.stringify({
        v: 1,
        serverId: "srv_01",
        pairCode: "123456",
        lanUrls: ["https://192.168.1.10:3128"],
        remoteUrl: "https://ancilla-demo.trycloudflare.com",
        certPinSha256: createHash("sha256").update("demo-spki").digest("base64"),
        expiresAt: Date.now() + 300_000,
      });
      const check = validateQrPayloadV1(sample);
      assert.equal(check.ok, true, check.errors.join("; "));
    },
  },
  {
    id: "F08-T1-5",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.PairingE2ETest#testLanPreferredAndRemoteFallback");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.pairing?.lanPreferred, true, "pairing.lanPreferred not true");
      assert.equal(tel?.pairing?.remoteFallbackOk, true, "pairing.remoteFallbackOk not true");
    },
  },

  // ---- F09: Android Continuity Store & Personality Mirror ----
  {
    id: "F09-T1-1",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ContinuityE2ETest#testRoomFts5StoresSyncedEntities");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.continuity?.roomTablesOk, true, "continuity.roomTablesOk not true");
      assert.equal(tel?.continuity?.fts5Indexed, true, "continuity.fts5Indexed not true");
    },
  },
  {
    id: "F09-T1-2",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ContinuityE2ETest#testContextAssemblyParity");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.continuity?.contextParityOk, true, "continuity.contextParityOk not true");
    },
  },
  {
    id: "F09-T1-3",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ContinuityE2ETest#testVoicePromptMirrorPersona");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.continuity?.personaMirrorOk, true, "continuity.personaMirrorOk not true");
    },
  },
  {
    id: "F09-T1-4",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ContinuityE2ETest#testOfflineTurnPersistsClientTurnId");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.match(String(tel?.continuity?.offlineClientTurnId || ""), /^[0-9a-f-]{8,}$/i, "continuity.offlineClientTurnId missing UUID");
      assert.ok(Number.isInteger(tel?.continuity?.offlineParentServerSeq) && tel.continuity.offlineParentServerSeq >= 0, "continuity.offlineParentServerSeq invalid");
    },
  },
  {
    id: "F09-T1-5",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ContinuityE2ETest#testReconnectFlushesOutboxAndReconcilesSeq");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.continuity?.outboxFlushed, true, "continuity.outboxFlushed not true");
      assert.ok(
        Number.isInteger(tel?.continuity?.reconciledServerSeq) &&
        tel.continuity.reconciledServerSeq > (tel.continuity.offlineParentServerSeq ?? -1),
        "continuity.reconciledServerSeq did not advance",
      );
    },
  },

  // ---- F10: Connected Mode Thread & Desktop Capability UI ----
  {
    id: "F10-T1-1",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ConnectedThreadE2ETest#testConnectedTextTurnSyncs");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.connected?.textTurnSynced, true, "connected.textTurnSynced not true");
    },
  },
  {
    id: "F10-T1-2",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ConnectedThreadE2ETest#testConnectedVoiceTurnSharedThread");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.ok(Number.isInteger(tel?.connected?.voiceTurnServerSeq) && tel.connected.voiceTurnServerSeq > 0, "connected.voiceTurnServerSeq invalid");
    },
  },
  {
    id: "F10-T1-3",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ConnectedThreadE2ETest#testRemoteApprovalCardRendersLabels");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.connected?.approvalCardRendered, true, "connected.approvalCardRendered not true");
      assert.ok(typeof tel?.connected?.approvalAllowLabel === "string" && tel.connected.approvalAllowLabel.length > 0, "missing approvalAllowLabel");
      assert.ok(typeof tel?.connected?.approvalDenyLabel === "string" && tel.connected.approvalDenyLabel.length > 0, "missing approvalDenyLabel");
    },
  },
  {
    id: "F10-T1-4",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ConnectedThreadE2ETest#testApprovingCardResumesDesktopTask");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.connected?.approvalApprovedResumed, true, "connected.approvalApprovedResumed not true");
    },
  },
  {
    id: "F10-T1-5",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ConnectedThreadE2ETest#testDesktopTurnUpdatesAndroidViaSse");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.connected?.desktopSseTurnUpdated, true, "connected.desktopSseTurnUpdated not true");
    },
  },

  // ---- F11: Offline Model Manager & Provisioning ----
  {
    id: "F11-T1-1",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ModelManagerE2ETest#testProvisionedAssetsStaged");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.ok(Array.isArray(tel?.models?.assetsStaged) && tel.models.assetsStaged.length >= 4, "models.assetsStaged missing required 4 offline assets");
    },
  },
  {
    id: "F11-T1-2",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ModelManagerE2ETest#testSha256Verification");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.models?.sha256Verified, true, "models.sha256Verified not true");
    },
  },
  {
    id: "F11-T1-3",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ModelManagerE2ETest#testManagerReportsReady");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.models?.managerReady, true, "models.managerReady not true");
    },
  },
  {
    id: "F11-T1-4",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await setAirplaneMode(device.serial, true);
      try {
        await runInstrumentationTest(device.serial, "com.ancilla.companion.ModelManagerE2ETest#testOfflineLoadWithoutNetwork");
        const tel = await extractCompanionTelemetry(device.serial);
        assert.equal(tel?.models?.offlineLoadNoNetwork, true, "models.offlineLoadNoNetwork not true");
      } finally {
        await setAirplaneMode(device.serial, false).catch(() => undefined);
      }
    },
  },
  {
    id: "F11-T1-5",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.ModelManagerE2ETest#testModelFootprintWithinStorage");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.ok(typeof tel?.models?.footprintMb === "number" && tel.models.footprintMb > 0 && tel.models.footprintMb < 8192, "models.footprintMb out of expected range");
    },
  },

  // ---- F12: On-Device English Voice Loop & Latency Telemetry ----
  {
    id: "F12-T1-1",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      assert.equal(await setAirplaneMode(device.serial, true), true, "Failed to verify airplane mode");
      try {
        await runInstrumentationTest(device.serial, "com.ancilla.companion.OfflineVoiceE2ETest#testAirplaneModeAsrTranscript", { timeoutMs: 180_000 });
        const tel = await extractCompanionTelemetry(device.serial);
        assert.ok(typeof tel?.voice?.airplaneModeAsrText === "string" && tel.voice.airplaneModeAsrText.trim().length > 0, "voice.airplaneModeAsrText empty");
      } finally {
        await setAirplaneMode(device.serial, false).catch(() => undefined);
      }
    },
  },
  {
    id: "F12-T1-2",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      assert.equal(await setAirplaneMode(device.serial, true), true, "Failed to verify airplane mode");
      try {
        await runInstrumentationTest(device.serial, "com.ancilla.companion.OfflineVoiceE2ETest#testContextAwareLlmReply", { timeoutMs: 180_000 });
        const tel = await extractCompanionTelemetry(device.serial);
        assert.ok(typeof tel?.voice?.contextAwareReplyText === "string" && tel.voice.contextAwareReplyText.trim().length > 0, "voice.contextAwareReplyText empty");
      } finally {
        await setAirplaneMode(device.serial, false).catch(() => undefined);
      }
    },
  },
  {
    id: "F12-T1-3",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      assert.equal(await setAirplaneMode(device.serial, true), true, "Failed to verify airplane mode");
      try {
        await runInstrumentationTest(device.serial, "com.ancilla.companion.OfflineVoiceE2ETest#testOfflineTtsPlayback", { timeoutMs: 180_000 });
        const tel = await extractCompanionTelemetry(device.serial);
        assert.ok(typeof tel?.voice?.ttsAudioFramesPlayed === "number" && tel.voice.ttsAudioFramesPlayed > 0, "voice.ttsAudioFramesPlayed must be > 0");
        assert.ok(typeof tel?.voice?.offlineLatencyMs === "number" && tel.voice.offlineLatencyMs >= 0, "voice.offlineLatencyMs missing");
      } finally {
        await setAirplaneMode(device.serial, false).catch(() => undefined);
      }
    },
  },
  {
    id: "F12-T1-4",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      assert.equal(await setAirplaneMode(device.serial, true), true, "Failed to verify airplane mode");
      try {
        await runInstrumentationTest(device.serial, "com.ancilla.companion.OfflineVoiceE2ETest#testTextFallbackOfflineReply");
        const tel = await extractCompanionTelemetry(device.serial);
        assert.ok(typeof tel?.voice?.textFallbackReplyText === "string" && tel.voice.textFallbackReplyText.trim().length > 0, "voice.textFallbackReplyText empty");
      } finally {
        await setAirplaneMode(device.serial, false).catch(() => undefined);
      }
    },
  },
  {
    id: "F12-T1-5",
    run: async () => {
      const sample = {
        mode: "connected",
        target: "server",
        endOfSpeechMs: 1000,
        firstAudioMs: 1250,
        endOfSpeechToFirstAudioMs: 250,
      };
      const check = validateLatencyTelemetry(sample);
      assert.equal(check.ok, true, check.errors.join("; "));
      const localCollector = createReportCollector({ mode: "contract", tier: "1" });
      localCollector.recordLatency(sample);
      const summary = localCollector.summarize({});
      assert.equal(summary.latencySummary.connected.avgMs, 250);
    },
  },

  // ---- F13: Mid-Sentence Barge-In Without Word Loss ----
  {
    id: "F13-T1-1",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.BargeInE2ETest#testAecAudioRecordActiveDuringTts");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.bargeIn?.audioRecordActiveDuringTts, true, "bargeIn.audioRecordActiveDuringTts not true");
      assert.equal(typeof tel?.bargeIn?.aecAvailable, "boolean", "bargeIn.aecAvailable must be boolean");
      if (tel?.bargeIn?.aecAvailable === true || device.isPhysicalA55) {
        assert.equal(tel?.bargeIn?.aecActiveDuringTts, true, "bargeIn.aecActiveDuringTts not true");
        return null;
      }
      assert.equal(device.isEmulator, true, "Unexpected non-emulator device lacking AcousticEchoCanceler");
      assert.equal(tel?.bargeIn?.aecActiveDuringTts, false, "bargeIn.aecActiveDuringTts must remain false when aecAvailable=false");
      assert.ok(
        typeof tel?.bargeIn?.aecUnavailableReason === "string" && tel.bargeIn.aecUnavailableReason.trim().length > 0,
        "bargeIn.aecUnavailableReason must be non-empty when aecAvailable=false",
      );
      return {
        caveat: "Emulator HAL lacks AcousticEchoCanceler (aecAvailable=false); AudioRecord active during TTS verified, hardware AEC requires SM-A556E",
      };
    },
  },
  {
    id: "F13-T1-2",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.BargeInE2ETest#testPreSpeechRingBufferLeadingPhonemes");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.ok(typeof tel?.bargeIn?.ringBufferPreSpeechMs === "number" && tel.bargeIn.ringBufferPreSpeechMs > 0, "bargeIn.ringBufferPreSpeechMs missing");
    },
  },
  {
    id: "F13-T1-3",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.BargeInE2ETest#testAudioTrackFlushWithinBound");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.ok(typeof tel?.bargeIn?.audioTrackFlushMs === "number" && tel.bargeIn.audioTrackFlushMs <= 250, `audioTrackFlushMs exceeded 250ms: ${tel?.bargeIn?.audioTrackFlushMs}`);
    },
  },
  {
    id: "F13-T1-4",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.BargeInE2ETest#testBargeInCancelsLlmGeneration", { timeoutMs: 180_000 });
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.bargeIn?.llmGenerationCancelled, true, "bargeIn.llmGenerationCancelled not true");
    },
  },
  {
    id: "F13-T1-5",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.BargeInE2ETest#testInterruptedTurnStoresHeardAndNextWords", { timeoutMs: 180_000 });
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.bargeIn?.interruptedStored, true, "bargeIn.interruptedStored not true");
      assert.ok(typeof tel?.bargeIn?.heardPrefixChars === "number" && tel.bargeIn.heardPrefixChars >= 0, "bargeIn.heardPrefixChars invalid");
      assert.ok(typeof tel?.bargeIn?.nextWordsCaptured === "string" && tel.bargeIn.nextWordsCaptured.trim().length > 0, "bargeIn.nextWordsCaptured empty");
    },
  },

  // ---- F14: Early Device/Emulator Voice Verification ----
  {
    id: "F14-T1-1",
    run: async (ctx) => {
      const { apkPath, device } = await ctx.requireDeviceReady();
      await installApk(device.serial, apkPath);
    },
  },
  {
    id: "F14-T1-2",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.OfflineVoiceE2ETest#testAirplaneModeVoiceSmoke", { timeoutMs: 180_000 });
      const tel = await extractCompanionTelemetry(device.serial);
      assert.ok(typeof tel?.voice?.offlineLatencyMs === "number" && tel.voice.ttsAudioFramesPlayed > 0, "Missing sentinel_check offline voice telemetry");
    },
  },
  {
    id: "F14-T1-3",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.BargeInE2ETest#testEarlyBargeInSmoke", { timeoutMs: 180_000 });
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.bargeIn?.interruptedStored, true, "Missing sentinel_check barge-in verification");
      assert.ok(typeof tel?.bargeIn?.nextWordsCaptured === "string" && tel.bargeIn.nextWordsCaptured.trim().length > 0);
    },
  },
  {
    id: "F14-T1-4",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady({ preferPhysical: true, requirePhysical: true });
      assert.equal(device.isPhysicalA55, true, `F14-T1-4 requires physical SM-A556E, got ${device.targetLabel} (${device.serial})`);
      await runInstrumentationTest(device.serial, "com.ancilla.companion.OfflineVoiceE2ETest#testPhysicalDeviceVoiceLoop");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.ok(typeof tel?.voice?.offlineLatencyMs === "number" && tel.voice.ttsAudioFramesPlayed > 0, `Missing SM-A556E offline voice telemetry on ${device.serial}`);
    },
  },
  {
    id: "F14-T1-5",
    run: async (ctx) => {
      const { device } = await ctx.requireDeviceReady();
      const scan = await scanLogcatSafety(device.serial);
      assert.equal(scan.ok, true, scan.crashLine || "logcat crash detected");
    },
  },

  // ---- F15: Sideloadable APK & Concise Instructions ----
  {
    id: "F15-T1-1",
    run: async (ctx) => {
      if (!isDeviceMode(ctx.opts.mode)) throw new GateError("Requires --mode device or --mode all", "sentinel_check");
      const apk = resolveApkPath(ctx.repoRoot, ctx.opts.apk);
      if (!apk.ok) throw new GateError(apk.reason, "sentinel_check");
      assert.ok(statSync(apk.path).size > 0);
    },
  },
  {
    id: "F15-T1-2",
    run: async (ctx) => {
      if (!isDeviceMode(ctx.opts.mode)) throw new GateError("Requires --mode device or --mode all", "sentinel_check");
      const apk = resolveApkPath(ctx.repoRoot, ctx.opts.apk);
      if (!apk.ok) throw new GateError(apk.reason, "sentinel_check");
      const meta = await inspectApkMetadata(apk.path);
      assert.ok(meta.minSdk >= 26, `Expected minSdk >= 26, got ${meta.minSdk}`);
      assert.equal(meta.targetSdk, 36, `Expected targetSdk === 36, got ${meta.targetSdk}`);
      assert.ok(meta.abis.includes("arm64-v8a"), `Missing arm64-v8a in ${meta.abis.join(",")}`);
      assert.ok(meta.abis.includes("x86_64"), `Missing x86_64 in ${meta.abis.join(",")}`);
    },
  },
  {
    id: "F15-T1-3",
    run: async (ctx) => {
      const { apkPath, device } = await ctx.requireDeviceReady();
      await installApk(device.serial, apkPath);
    },
  },
  {
    id: "F15-T1-4",
    run: async (ctx) => {
      ctx.requireLiveServerMode("docs/android-companion.md completeness check");
      const docPath = join(ctx.repoRoot, "docs", "android-companion.md");
      assert.equal(ctx.existsSync(docPath), true, `Missing ${docPath}`);
      const doc = readFileSync(docPath, "utf8");
      for (const topic of [/build/i, /install|adb/i, /pair/i, /model|provision/i]) {
        assert.match(doc, topic, `docs/android-companion.md missing section matching ${topic}`);
      }
    },
  },
  {
    id: "F15-T1-5",
    run: async (ctx) => {
      ctx.requireLiveServerMode("docs/android-companion.md script reference check");
      const docPath = join(ctx.repoRoot, "docs", "android-companion.md");
      assert.equal(ctx.existsSync(docPath), true, `Missing ${docPath}`);
      const doc = readFileSync(docPath, "utf8");
      const scriptMatches = doc.match(/scripts\/[A-Za-z0-9_./-]+\.(?:ps1|mjs|sh)/g) || [];
      assert.ok(scriptMatches.length >= 1, "Expected script commands in docs/android-companion.md");
      for (const rel of scriptMatches) {
        assert.equal(ctx.existsSync(join(ctx.repoRoot, rel)), true, `Referenced script missing: ${rel}`);
      }
    },
  },

  // ---- F16: Opaque-Box E2E Suite & Final Acceptance Report ----
  {
    id: "F16-T1-1",
    run: async (ctx) => {
      const manifest = JSON.parse(readFileSync(join(ctx.repoRoot, "scripts", "e2e-companion", "matrix.manifest.json"), "utf8"));
      const check = validateManifestCompleteness(manifest);
      assert.equal(check.ok, true, check.errors.join("; "));
      assert.equal(check.counts.total, 186);
    },
  },
  {
    id: "F16-T1-2",
    run: async (ctx) => {
      const helloCheck = validateVoiceHelloV1({
        type: "hello",
        v: 1,
        mode: "hands-free",
        deviceId: "android-a55",
        handoff: "coexist",
      });
      assert.equal(helloCheck.ok, true, helloCheck.errors.join("; "));
      if (ctx.opts.mode === "live-server" || ctx.opts.mode === "all") {
        const { client, server } = await ctx.ensureSharedTarget();
        const h = await client.request("/api/health", { token: ctx.opts.adminToken || server?.token });
        assert.equal(h.status, 200);
      }
    },
  },
  {
    id: "F16-T1-3",
    run: async () => {
      const collector = createReportCollector({ mode: "all", tier: "all" });
      collector.record({ id: "X-1", feature: "F14", tier: 1, mode: "device", status: "GATED_UNVERIFIED", reason: "no device" });
      const strictSummary = collector.summarize({ strictM5: true, requireDevice: true, requireTunnel: true });
      assert.equal(strictSummary.ok, false, "--strict-m5 must fail when any GATED_UNVERIFIED exists");
    },
  },
  {
    id: "F16-T1-4",
    run: async () => {
      const collector = createReportCollector({ mode: "device", tier: "all" });
      collector.record({ id: "D-1", feature: "F14", tier: 1, mode: "device", status: "PASS", targetDevice: "SM-A556E" });
      collector.record({ id: "D-2", feature: "F14", tier: 1, mode: "device", status: "GATED_UNVERIFIED", targetDevice: "sentinel_check", reason: "booting" });
      const s = collector.summarize({});
      assert.equal(s.byDevice["SM-A556E"].PASS, 1);
      assert.equal(s.byDevice["sentinel_check"].GATED_UNVERIFIED, 1);
    },
  },
  {
    id: "F16-T1-5",
    run: async () => {
      const collector = createReportCollector({ mode: "all", tier: "all" });
      collector.recordLatency({ mode: "offline", target: "SM-A556E", endOfSpeechMs: 100, firstAudioMs: 650, endOfSpeechToFirstAudioMs: 550 });
      collector.recordLatency({ mode: "connected", target: "SM-A556E", endOfSpeechMs: 100, firstAudioMs: 420, endOfSpeechToFirstAudioMs: 320 });
      const s = collector.summarize({});
      assert.equal(s.latencySummary.offline.avgMs, 550);
      assert.equal(s.latencySummary.connected.avgMs, 320);
    },
  },
];
