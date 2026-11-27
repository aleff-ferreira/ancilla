import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  extractCompanionTelemetry,
  forceStopCompanionApp,
  installApk,
  launchCompanionApp,
  runInstrumentationTest,
  scanLogcatSafety,
  setAirplaneMode,
} from "../drivers/adb.mjs";
import {
  parseCliArgs,
  runWslLoginBash,
} from "../lib/config.mjs";
import {
  validateQrPayloadV1,
  validateSyncResponse,
} from "../lib/contracts.mjs";
import { scanBundleForNativeAddons } from "../lib/scanners.mjs";
import {
  TargetClient,
  spawnIsolatedServer,
  startMockSpeechAndLlmServer,
} from "../lib/server-harness.mjs";

export const TIER3_TESTS = [
  {
    id: "T3-01",
    run: async (ctx) => {
      ctx.requireLiveServerMode("F03 x F04 pairing persistence across restart");
      const srv = await spawnIsolatedServer();
      try {
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        const { complete } = await ctx.pairDevice(client, srv.token, { name: "PersistPhone" });
        const { complete: revoked } = await ctx.pairDevice(client, srv.token, { name: "RevokedPhone" });
        const revokeRes = await client.request(`/api/companion/devices/${encodeURIComponent(revoked.deviceId)}/revoke`, {
          method: "POST",
          body: {},
        });
        assert.equal(revokeRes.status, 200);
        await srv.restart();
        const clientAfter = new TargetClient(srv.baseUrl, { token: srv.token });
        const list = await clientAfter.request("/api/companion/devices");
        assert.equal(list.status, 200);
        const persistDev = list.json.devices.find((d) => d.deviceId === complete.deviceId);
        const revokedDev = list.json.devices.find((d) => d.deviceId === revoked.deviceId);
        assert.ok(persistDev && (persistDev.revokedAt === undefined || persistDev.revokedAt === null), "Active device should remain unrevoked after restart");
        assert.ok(revokedDev && typeof revokedDev.revokedAt === "number" && revokedDev.revokedAt > 0, "Revoked device should preserve revokedAt across restart");
        const sync = await clientAfter.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(complete.deviceId)}`, {
          token: complete.deviceToken,
        });
        assert.equal(sync.status, 200);
        const revokedSync = await clientAfter.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(revoked.deviceId)}`, {
          token: revoked.deviceToken,
        });
        assert.equal(revokedSync.status, 401, "Revoked device token must still return 401 after restart");
      } finally {
        await srv.stop();
      }
    },
  },
  {
    id: "T3-02",
    run: async (ctx) => {
      ctx.requireLiveServerMode("F04 x F05 qrPayload SPKI pin + TLS + Host");
      const { client, server } = await ctx.ensureSharedTarget();
      const admin = ctx.opts.adminToken || server?.token;
      const { start, complete } = await ctx.pairDevice(client, admin);
      const qr = validateQrPayloadV1(start.qrPayload);
      assert.equal(qr.ok, true, qr.errors.join("; "));
      const httpsLan = qr.value.lanUrls.find((u) => u.startsWith("https://"));
      assert.ok(httpsLan, "Expected https:// LAN URL in qrPayload.lanUrls");
      assert.ok(qr.value.certPinSha256, "Expected certPinSha256 in qrPayload");
      const tlsClient = new TargetClient(httpsLan, {
        token: complete.deviceToken,
        expectedPinSha256: qr.value.certPinSha256,
      });
      const res = await tlsClient.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(complete.deviceId)}`, {
        hostHeader: "remote-check.trycloudflare.com",
      });
      assert.equal(res.status, 200);
    },
  },
  {
    id: "T3-03",
    run: async (ctx) => {
      ctx.requireLiveServerMode("F04 x F06 scoped revocation mid-sync");
      const { client, server } = await ctx.ensureSharedTarget();
      const admin = ctx.opts.adminToken || server?.token;
      const devA = (await ctx.pairDevice(client, admin, { name: "Device-A" })).complete;
      const devB = (await ctx.pairDevice(client, admin, { name: "Device-B" })).complete;
      const rev = await client.request(`/api/companion/devices/${encodeURIComponent(devA.deviceId)}/revoke`, {
        method: "POST",
        token: admin,
        body: {},
      });
      assert.equal(rev.status, 200);
      const syncA = await client.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(devA.deviceId)}`, { token: devA.deviceToken });
      assert.equal(syncA.status, 401);
      const syncB = await client.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(devB.deviceId)}`, { token: devB.deviceToken });
      assert.equal(syncB.status, 200);
    },
  },
  {
    id: "T3-04",
    run: async (ctx) => {
      ctx.requireLiveServerMode("F03 x F06 utterance_sync survives v10->v9->v10");
      const srv = await spawnIsolatedServer();
      try {
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        const { complete } = await ctx.pairDevice(client, srv.token);
        const convId = `cv_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
        const push = await client.request("/api/companion/sync/turns", {
          method: "POST",
          token: complete.deviceToken,
          body: {
            deviceId: complete.deviceId,
            turns: [{
              clientTurnId: randomUUID(),
              conversationId: convId,
              parentServerSeq: 0,
              originAt: Date.now(),
              userText: "Rollback survival turn",
              assistantText: "Survived rollback.",
              heard: null,
              interrupted: false,
            }],
          },
        });
        assert.equal(push.status, 200);
        await srv.stop({ keepFiles: true });
        await ctx.runRepoScript(["scripts/assistant-rollback.mjs", srv.dataDir, "9"]);
        const dataFiles = await readdir(srv.dataDir);
        const exportName = dataFiles.find((f) => f.startsWith("assistant-export-before-rollback-") && f.endsWith(".json"));
        assert.ok(exportName, "Expected assistant-export-before-rollback-*.json file after rollback");
        const exportJson = JSON.parse(await ctx.readFile(join(srv.dataDir, exportName), "utf8"));
        assert.ok(
          Array.isArray(exportJson.conversations) &&
            exportJson.conversations.some((c) => c.id === convId && Array.isArray(c.utterances) && c.utterances.some((u) => String(u.text).includes("Rollback survival turn"))),
          "Rollback export JSON must contain the pushed turn",
        );
        await srv.restart();
        const db10 = ctx.openSqlite(join(srv.dataDir, "assistant.db"));
        try {
          assert.equal(Number(db10.prepare("PRAGMA user_version").get().user_version), 10, "Expected assistant.db re-migrated to v10");
          const syncRows = db10
            .prepare("SELECT us.conversation_id, us.role, u.text FROM utterance_sync us LEFT JOIN utterances u ON u.id = us.utterance_id WHERE us.conversation_id = ? ORDER BY us.server_seq ASC")
            .all(convId);
          assert.ok(syncRows.length >= 2 && syncRows.some((r) => String(r.text || "").includes("Rollback survival turn")), "utterance_sync missing backfilled turn after v10 re-migration");
        } finally {
          db10.close();
        }
        const after = new TargetClient(srv.baseUrl, { token: srv.token });
        const conv = await after.request(`/api/voice/conversations/${convId}`);
        assert.equal(conv.status, 200);
        assert.ok(conv.json.utterances.some((u) => u.text.includes("Rollback survival turn")));
        const { complete: rePaired } = await ctx.pairDevice(after, srv.token, { name: "PostRollbackPhone" });
        const syncAfter = await after.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(rePaired.deviceId)}`, {
          token: rePaired.deviceToken,
        });
        assert.equal(syncAfter.status, 200);
        assert.ok(
          syncAfter.json.utterances.some((u) => u.conversationId === convId && String(u.text).includes("Rollback survival turn")),
          "GET /api/companion/sync?sinceSeq=0 must return the backfilled turn after re-pairing",
        );
      } finally {
        await srv.stop();
      }
    },
  },
  {
    id: "T3-05",
    run: async (ctx) => {
      ctx.requireLiveServerMode("F06 x F07 shared monotonic serverSeq across WS & sync/turns");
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
          hello: { type: "hello", v: 1, mode: "hands-free", lang: "en-US", echoCancelled: true, resume: null, thread: null },
        });
        const ready = await ws.waitForMessage((m) => m.type === "ready");
        ws.sendJson({ type: "text", text: "Desktop first turn" });
        await ws.waitForMessage((m) => m.type === "assistant" && m.done === true);
        await ws.waitForMessage((m) => m.type === "speak_end");
        await ws.close();

        const sync1 = await client.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(complete.deviceId)}`, {
          token: complete.deviceToken,
        });
        assert.equal(sync1.status, 200);
        const convId = sync1.json.conversations[0]?.id || ready.session;
        const push = await client.request("/api/companion/sync/turns", {
          method: "POST",
          token: complete.deviceToken,
          body: {
            deviceId: complete.deviceId,
            turns: [{
              clientTurnId: randomUUID(),
              conversationId: convId,
              parentServerSeq: sync1.json.serverSeq,
              originAt: Date.now(),
              userText: "Offline second turn",
              assistantText: "Offline reply",
              heard: null,
              interrupted: false,
            }],
          },
        });
        assert.equal(push.status, 200);
        assert.ok(push.json.serverSeq > sync1.json.serverSeq);
      } finally {
        await srv.stop();
        await mock.close();
      }
    },
  },
  {
    id: "T3-06",
    run: async (ctx) => {
      ctx.requireLiveServerMode("F05 x F07 approval over LAN TLS & SSE");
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
        const conn = await client.request("/api/companion/connectivity");
        assert.equal(conn.status, 200);
        const httpsUrl = (conn.json.lanUrls || []).find((u) => u.startsWith("https://"));
        assert.ok(httpsUrl, "Expected LAN TLS URL");
        const { complete } = await ctx.pairDevice(client, srv.token);
        const tlsClient = new TargetClient(httpsUrl, {
          token: complete.deviceToken,
          expectedPinSha256: conn.json.certPinSha256,
        });
        const sse = await tlsClient.openSse({ token: complete.deviceToken });
        try {
          const hello = await sse.waitFor((f) => f.event === "ancilla" && f.json?.type === "hello");
          assert.equal(hello.json.type, "hello");

          const convId = `cv_t3_06_${randomUUID().slice(0, 8)}`;
          const turnRes = await tlsClient.request(`/api/companion/conversations/${convId}/turns`, {
            method: "POST",
            hostHeader: "remote-check.trycloudflare.com",
            body: { text: "Please launch https://example.com/e2e-t3-06", createIfMissing: true },
          });
          assert.equal(turnRes.status, 200);
          const approvalId = turnRes.json.pendingApprovals?.[0]?.id;
          assert.ok(approvalId, "Expected pending approval from connected turn over TLS");

          const ev = await sse.waitFor(
            (f) => f.event === "ancilla" && f.json?.type === "companion-approval" && Array.isArray(f.json.pending) && f.json.pending.length >= 1,
          );
          assert.ok(ev.json.pending.some((p) => p.id === approvalId));

          const sync = await tlsClient.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(complete.deviceId)}`, {
            hostHeader: "remote-check.trycloudflare.com",
          });
          assert.equal(sync.status, 200);
          assert.ok(sync.json.pendingApprovals.some((p) => p.id === approvalId));

          const dec = await tlsClient.request(`/api/companion/approvals/${encodeURIComponent(approvalId)}/decide`, {
            method: "POST",
            hostHeader: "remote-check.trycloudflare.com",
            body: { allow: false },
          });
          assert.equal(dec.status, 200);
          assert.equal(dec.json.ok, true);
          assert.equal(dec.json.pending.length, 0);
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
    id: "T3-07",
    run: async (ctx) => {
      ctx.requireLiveServerMode("F02 x F03 v10 schema keeps bundle-server zero-.node");
      await ctx.runRepoScript(["apps/desktop/scripts/bundle-server.mjs"]);
      const resDir = join(ctx.repoRoot, "apps", "desktop", "src-tauri", "resources");
      const scan = scanBundleForNativeAddons([join(resDir, "server.cjs"), join(resDir, "asr-worker.cjs")]);
      assert.equal(scan.ok, true, scan.violations.map((v) => `${v.file}: ${v.reason}`).join("; "));
    },
  },
  {
    id: "T3-08",
    run: async (ctx) => {
      ctx.requireLiveServerMode("F02 x F05 LAN TLS leaves desktop 127.0.0.1 HTTP & ownerLock intact");
      const srv = await spawnIsolatedServer();
      try {
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        const h = await client.request("/api/health");
        assert.equal(h.status, 200);
        assert.ok(h.json.owner?.lock, "ownerLock missing from health");
        const conn = await client.request("/api/companion/connectivity");
        assert.equal(conn.status, 200);
        assert.ok(typeof conn.json.tlsPort === "number" && conn.json.tlsPort > 0, "Expected connectivity.tlsPort > 0");
        const httpsLan = (conn.json.lanUrls || []).find((u) => u.startsWith("https://"));
        assert.ok(httpsLan, "Expected https:// URL in connectivity.lanUrls");
        assert.ok(conn.json.certPinSha256, "Expected certPinSha256 in connectivity response");
        const { complete } = await ctx.pairDevice(client, srv.token, { name: "TlsIsolationPhone" });
        const tlsClient = new TargetClient(httpsLan, {
          token: complete.deviceToken,
          expectedPinSha256: conn.json.certPinSha256,
        });
        const tlsHealth = await tlsClient.request("/api/health");
        assert.equal(tlsHealth.status, 200);
        assert.equal(tlsHealth.json.owner?.lock, h.json.owner?.lock);
        const hAfter = await client.request("/api/health");
        assert.equal(hAfter.status, 200);
        assert.equal(hAfter.json.owner?.lock, h.json.owner?.lock, "owner.lock must remain intact alongside LAN TLS");
      } finally {
        await srv.stop();
      }
    },
  },

  // ---- Device Pairwise Tests T3-09 .. T3-17 ----
  {
    id: "T3-09",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await forceStopCompanionApp(device.serial);
      await launchCompanionApp(device.serial);
      await runInstrumentationTest(device.serial, "com.ancilla.companion.PairwiseE2ETest#testKeystoreAndContinuityColdRestart");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.pairing?.coldRestartPreserved, true, "Keystore did not persist across cold restart");
      assert.equal(tel?.continuity?.roomTablesOk, true, "Continuity Store did not persist across cold restart");
    },
  },
  {
    id: "T3-10",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.PairwiseE2ETest#testLanToRemoteUrlFallback");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.pairing?.lanPreferred, true);
      assert.equal(tel?.pairing?.remoteFallbackOk, true, "LAN -> remoteUrl fallback not verified");
    },
  },
  {
    id: "T3-11",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      assert.equal(await setAirplaneMode(device.serial, true), true);
      try {
        await runInstrumentationTest(device.serial, "com.ancilla.companion.PairwiseE2ETest#testOfflineLlmUsesSyncedMemories", { timeoutMs: 180_000 });
        const tel = await extractCompanionTelemetry(device.serial);
        assert.equal(tel?.continuity?.personaMirrorOk, true);
        assert.ok(typeof tel?.voice?.contextAwareReplyText === "string" && tel.voice.contextAwareReplyText.trim().length > 0, "Offline LLM did not use synced memory/profile");
      } finally {
        await setAirplaneMode(device.serial, false).catch(() => undefined);
      }
    },
  },
  {
    id: "T3-12",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.PairwiseE2ETest#testVerifiedModelsRunOfflineVoiceLoop", { timeoutMs: 180_000 });
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.models?.sha256Verified, true);
      assert.equal(tel?.models?.managerReady, true);
      assert.ok(typeof tel?.voice?.offlineLatencyMs === "number" && tel.voice.ttsAudioFramesPlayed > 0);
      if (typeof tel?.voice?.offlineLatencyMs === "number") {
        const endOfSpeechMs = tel.voice.offlineEndOfSpeechMs ?? 0;
        ctx.report.recordLatency({
          mode: "offline",
          target: device.targetLabel,
          endOfSpeechMs,
          firstAudioMs: endOfSpeechMs + tel.voice.offlineLatencyMs,
          endOfSpeechToFirstAudioMs: tel.voice.offlineLatencyMs,
        });
      }
    },
  },
  {
    id: "T3-13",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.PairwiseE2ETest#testBargeInFlushesAndCapturesNextTurn", { timeoutMs: 180_000 });
      const tel = await extractCompanionTelemetry(device.serial);
      assert.ok(typeof tel?.bargeIn?.audioTrackFlushMs === "number" && tel.bargeIn.audioTrackFlushMs <= 250);
      assert.ok(typeof tel?.bargeIn?.ringBufferPreSpeechMs === "number" && tel.bargeIn.ringBufferPreSpeechMs > 0);
      assert.ok(typeof tel?.bargeIn?.nextWordsCaptured === "string" && tel.bargeIn.nextWordsCaptured.trim().length > 0);
    },
  },
  {
    id: "T3-14",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.PairwiseE2ETest#testInterruptedTurnHeardPrefixSyncs");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.bargeIn?.interruptedStored, true);
      assert.equal(tel?.continuity?.outboxFlushed, true);
    },
  },
  {
    id: "T3-15",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      const srv = await spawnIsolatedServer();
      try {
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        await client.request("/api/assistant/profile", { method: "PATCH", body: { enabled: true } });
        const erasedText = `Ephemeral workshop passcode ${randomUUID().slice(0, 8)}`;
        const survivingText = `Permanent studio note ${randomUUID().slice(0, 8)}`;
        const createdErase = await client.request("/api/assistant/memories", {
          method: "POST",
          body: { text: erasedText, kind: "fact" },
        });
        assert.equal(createdErase.status, 201);
        const createdSurvive = await client.request("/api/assistant/memories", {
          method: "POST",
          body: { text: survivingText, kind: "fact" },
        });
        assert.equal(createdSurvive.status, 201);

        const { complete } = await ctx.pairDevice(client, srv.token, { name: "T3-15-Android" });
        const syncBefore = await client.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(complete.deviceId)}`, {
          token: complete.deviceToken,
        });
        assert.equal(syncBefore.status, 200);
        assert.equal(validateSyncResponse(syncBefore.json).ok, true);

        const delRes = await client.request(`/api/assistant/memories/${encodeURIComponent(createdErase.json.id)}`, {
          method: "DELETE",
        });
        assert.equal(delRes.status, 200);

        const syncAfterEraseZero = await client.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(complete.deviceId)}`, {
          token: complete.deviceToken,
        });
        assert.equal(syncAfterEraseZero.status, 200);
        assert.equal(validateSyncResponse(syncAfterEraseZero.json).ok, true);
        assert.ok(syncAfterEraseZero.json.memoryTombstones.length >= 1, "Expected memoryTombstones after MemoryStore.erase()");
        assert.ok(syncAfterEraseZero.json.deletedMemoryIds.includes(createdErase.json.id), "Expected deletedMemoryIds to contain erased id at sinceSeq=0");
        assert.ok(typeof syncAfterEraseZero.json.tombstoneKey === "string" && syncAfterEraseZero.json.tombstoneKey.length >= 16);

        // Verify server MemoryStore private salt is not leaked as tombstoneKey
        const db = ctx.openSqlite(join(srv.dataDir, "assistant.db"));
        try {
          const saltRow = db.prepare("SELECT value FROM assistant_meta WHERE key = 'salt'").get();
          assert.ok(saltRow && saltRow.value !== syncAfterEraseZero.json.tombstoneKey, "Server private salt must not equal companion tombstoneKey");
        } finally {
          db.close();
        }

        // Verify Android-compatible keyed HMAC matches server memoryTombstones (without hardcoded digest mocks)
        const wipeRes = await client.request("/api/assistant/wipe", {
          method: "POST",
          body: { confirm: "wipe everything", includeConversations: false },
        });
        assert.equal(wipeRes.status, 200);
        const syncAfterWipe = await client.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(complete.deviceId)}`, {
          token: complete.deviceToken,
        });
        assert.equal(syncAfterWipe.status, 200);
        assert.ok(syncAfterWipe.json.wipeBefore > 0, "Expected wipeBefore > 0 after MemoryStore.wipe()");

        const payloadB64 = Buffer.from(
          JSON.stringify({
            erasedId: createdErase.json.id,
            survivingId: createdSurvive.json.id,
            erasedText,
            survivingText,
            syncBefore: syncBefore.json,
            syncAfterEraseZero: syncAfterEraseZero.json,
            syncAfterWipe: syncAfterWipe.json,
          }),
          "utf8",
        ).toString("base64");

        await runInstrumentationTest(device.serial, "com.ancilla.companion.PairwiseE2ETest#testErasePropagatesWipeBeforeAndTombstones", {
          extras: { t3_15_payload_b64: payloadB64 },
        });
        const tel = await extractCompanionTelemetry(device.serial);
        assert.equal(tel?.continuity?.wipeBeforeCleared, true);
        assert.equal(tel?.continuity?.tombstonesSuppressed, true);
      } finally {
        await srv.stop();
      }
    },
  },
  {
    id: "T3-16",
    run: async (ctx) => {
      const { device } = await ctx.requireInstrumentationReady();
      await runInstrumentationTest(device.serial, "com.ancilla.companion.PairwiseE2ETest#testConnectedThreadCapabilityAndApprovalCard");
      const tel = await extractCompanionTelemetry(device.serial);
      assert.equal(tel?.connected?.approvalCardRendered, true);
      assert.equal(tel?.connected?.approvalApprovedResumed, true);
    },
  },
  {
    id: "T3-17",
    run: async (ctx) => {
      const { apkPath, device } = await ctx.requireDeviceReady();
      await installApk(device.serial, apkPath);
      await launchCompanionApp(device.serial);
      const scan = await scanLogcatSafety(device.serial);
      assert.equal(scan.ok, true, scan.crashLine || "smoke crash");
    },
  },
  {
    id: "T3-18",
    run: async (ctx) => {
      const parsed = parseCliArgs(["--mode", "contract", "--tier", "1"]);
      assert.equal(parsed.mode, "contract");
      const probe = await ctx.getEnvProbe();
      assert.equal(probe.hasSentinelAvd, true);
      const { stdout } = await runWslLoginBash("node -p 'process.version'", 15_000);
      assert.match(stdout.trim(), /^v2[2-9]\./);
      const emptySyncCheck = validateSyncResponse({
        serverSeq: 0,
        wipeBefore: 0,
        profile: {},
        memoryItems: [],
        memoryTombstones: [],
        userModelBlocks: [],
        goals: [],
        conversations: [],
        utterances: [],
        sessions: [],
        sessionEvents: [],
        deletedSessions: [],
      });
      assert.equal(emptySyncCheck.ok, true);
    },
  },
];
