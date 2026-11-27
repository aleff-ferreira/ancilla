import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import {
  extractCompanionTelemetry,
  forceStopCompanionApp,
  inspectApkMetadata,
  installApk,
  launchCompanionApp,
  runInstrumentationTest,
  scanLogcatSafety,
  setAirplaneMode,
} from "../drivers/adb.mjs";
import {
  validateLatencyTelemetry,
  validatePairCompleteResponse,
  validateQrPayloadV1,
  validateSyncResponse,
  validateSyncTurnsResponse,
} from "../lib/contracts.mjs";
import { scanBundleForNativeAddons } from "../lib/scanners.mjs";
import {
  TargetClient,
  spawnIsolatedServer,
  startMockSpeechAndLlmServer,
} from "../lib/server-harness.mjs";
import { isDeviceMode } from "../lib/test-kit.mjs";

export const TIER4_TESTS = [
  {
    id: "T4-01",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Canonical acceptance: desktop -> offline -> barge-in -> restart -> double reconnect -> recall");
      const srv = await spawnIsolatedServer();
      const mock = await startMockSpeechAndLlmServer();
      let deviceBinding = null;
      let activeSerial = null;
      try {
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        await client.request("/api/assistant/profile", { method: "PATCH", body: { enabled: true } });
        await client.request("/api/voice/settings", {
          method: "PATCH",
          body: {
            speech: { kind: "http", baseUrl: mock.baseUrl, sttModel: "whisper-1", ttsModel: "kokoro", local: true, apiKeyEnv: null },
            brain: { kind: "openai", baseUrl: mock.baseUrl, model: "mock-voice-1", local: true, label: "Mock", apiKeyEnv: null },
          },
        });

        // 1. Start conversation on desktop.
        const wsDesktopStart = await client.connectVoiceWs({
          hello: { type: "hello", v: 1, mode: "hands-free", lang: "en-US", echoCancelled: true, resume: null, thread: null, deviceId: "desktop" },
        });
        await wsDesktopStart.waitForMessage((m) => m.type === "ready");
        wsDesktopStart.sendJson({ type: "text", text: "Starting our daily studio notes." });
        await wsDesktopStart.waitForMessage((m) => m.type === "assistant" && m.done === true);
        await wsDesktopStart.waitForMessage((m) => m.type === "speak_end");
        await wsDesktopStart.close();

        const convList = await client.request("/api/voice/conversations");
        assert.equal(convList.status, 200);
        assert.ok(convList.json.conversations.length >= 1, "Expected desktop conversation");
        const convId = convList.json.conversations[0].id;

        if (isDeviceMode(ctx.opts.mode)) {
          const { device } = await ctx.requireInstrumentationReady();
          activeSerial = device.serial;
          deviceBinding = await ctx.bindDeviceToServer(device.serial, srv.baseUrl);

          // 2. Real Android pairing + baseline sync against isolated server
          const pairStart = await client.request("/api/companion/pair/start", {
            method: "POST",
            token: srv.token,
            body: {},
          });
          assert.equal(pairStart.status, 200);
          const pairCfgB64 = Buffer.from(
            JSON.stringify({
              serverUrl: deviceBinding.deviceBaseUrl,
              pairCode: pairStart.json.pairCode,
              deviceName: device.targetLabel,
              convId,
            }),
            "utf8",
          ).toString("base64");
          await runInstrumentationTest(
            device.serial,
            "com.ancilla.companion.CanonicalAcceptanceE2ETest#testPairAndBaselineSync",
            { extras: { t4_pair_cfg_b64: pairCfgB64 }, timeoutMs: 90_000 },
          );

          // 3. Disconnect transport and enable airplane mode -> real on-device offline voice turn + mid-sentence barge-in
          await deviceBinding.cleanup();
          deviceBinding = null;
          assert.equal(await setAirplaneMode(device.serial, true), true, "Failed to enable airplane mode");
          await runInstrumentationTest(
            device.serial,
            "com.ancilla.companion.CanonicalAcceptanceE2ETest#testT401OfflineVoiceAndBargeIn",
            { extras: { t401_conv_id: convId }, timeoutMs: 240_000 },
          );

          // 4. Cold-restart Android app offline, then disable airplane mode & restore connectivity for double reconnect sync
          await forceStopCompanionApp(device.serial);
          await launchCompanionApp(device.serial);
          await forceStopCompanionApp(device.serial);
          await setAirplaneMode(device.serial, false);
          deviceBinding = await ctx.bindDeviceToServer(device.serial, srv.baseUrl);
          await runInstrumentationTest(
            device.serial,
            "com.ancilla.companion.CanonicalAcceptanceE2ETest#testT401DoubleReconnectSync",
            { timeoutMs: 120_000 },
          );

          // 5. Desktop /api/voice/ws recalls the synced detail in the same conversationId
          const wsRecall = await client.connectVoiceWs({
            hello: { type: "hello", v: 1, mode: "hands-free", lang: "en-US", echoCancelled: true, resume: null, thread: convId, deviceId: "desktop" },
          });
          await wsRecall.waitForMessage((m) => m.type === "ready");
          const eosMs = Date.now();
          wsRecall.sendJson({ type: "text", text: "Where did I put my spare studio key?" });
          const recallReply = await wsRecall.waitForMessage((m) => m.type === "assistant" && m.done === true);
          await wsRecall.waitForMessage((m) => m.type === "speak_end");
          const firstAudioMs = wsRecall.firstAudioAt || Date.now();
          if (wsRecall.firstAudioAt) {
            ctx.report.recordLatency({
              mode: "connected",
              target: "server",
              endOfSpeechMs: eosMs,
              firstAudioMs,
              endOfSpeechToFirstAudioMs: Math.max(0, firstAudioMs - eosMs),
            });
          }
          assert.match(recallReply.text, /blue ceramic mug/i, `Desktop recall missed synced detail: ${recallReply.text}`);
          await wsRecall.close();

          // 6. Android pulls final sync and snapshots ContinuityStore utterances
          await runInstrumentationTest(
            device.serial,
            "com.ancilla.companion.CanonicalAcceptanceE2ETest#testT401PullFinalSyncAndSnapshot",
            { extras: { t401_conv_id: convId }, timeoutMs: 120_000 },
          );

          const tel = await extractCompanionTelemetry(device.serial);
          assert.ok(tel?.t401, "Missing t401 telemetry from Android");
          assert.equal(tel.t401.firstReconnectDeduplicatedAllFalse, true, "1st reconnect did not commit with deduplicated=false");
          assert.equal(tel.t401.secondReconnectDeduplicatedAllTrue, true, "2nd reconnect did not deduplicate all turns");
          assert.ok(tel.t401.offlinePendingTurnCount >= 3, `Expected >= 3 pending offline turns, got ${tel.t401.offlinePendingTurnCount}`);

          const desktopConv = await client.request(`/api/voice/conversations/${convId}`);
          assert.equal(desktopConv.status, 200);
          const syncAfter = await client.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(tel.t401.deviceId)}`);
          assert.equal(syncAfter.status, 200);
          const syncConvUtterances = syncAfter.json.utterances
            .filter((u) => u.conversationId === convId && u.deletedAt === null)
            .sort((a, b) => a.turn - b.turn || a.serverSeq - b.serverSeq);
          const desktopUtterances = desktopConv.json.utterances;
          const androidUtterances = tel.t401.finalUtterances;

          assert.equal(desktopUtterances.length, syncConvUtterances.length, "Desktop and /sync utterance counts diverged");
          assert.equal(desktopUtterances.length, androidUtterances.length, "Desktop and Android ContinuityStore utterance counts diverged");
          assert.ok(desktopUtterances.length >= 10, `Expected >= 10 total utterances, got ${desktopUtterances.length}`);

          for (let i = 0; i < desktopUtterances.length; i++) {
            assert.equal(desktopUtterances[i].turn, syncConvUtterances[i].turn);
            assert.equal(desktopUtterances[i].role, syncConvUtterances[i].role);
            assert.equal(desktopUtterances[i].text, syncConvUtterances[i].text);
            assert.equal(desktopUtterances[i].heard ?? null, syncConvUtterances[i].heard ?? null);
            assert.equal(Boolean(desktopUtterances[i].interrupted), Boolean(syncConvUtterances[i].interrupted));

            assert.equal(desktopUtterances[i].turn, androidUtterances[i].turn, `Turn mismatch at index ${i}`);
            assert.equal(desktopUtterances[i].role, androidUtterances[i].role, `Role mismatch at index ${i}`);
            assert.equal(desktopUtterances[i].text, androidUtterances[i].text, `Text mismatch at index ${i}`);
            assert.equal(desktopUtterances[i].heard ?? null, androidUtterances[i].heard ?? null, `Heard mismatch at index ${i}`);
            assert.equal(Boolean(desktopUtterances[i].interrupted), Boolean(androidUtterances[i].interrupted), `Interrupted mismatch at index ${i}`);
          }

          const scan = await scanLogcatSafety(device.serial, { secretTokens: [srv.token] });
          assert.equal(scan.ok, true, scan.crashLine || "logcat safety failure in T4-01");
        } else {
          // Live-server-only contract path (when --mode live-server without device)
          const { complete } = await ctx.pairDevice(client, srv.token, { name: "Galaxy-A55-E2E" });
          const syncBefore = await client.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(complete.deviceId)}`, {
            token: complete.deviceToken,
          });
          assert.equal(syncBefore.status, 200);
          const baselineSeq = syncBefore.json.serverSeq;

          const offlineTurns = [
            {
              clientTurnId: randomUUID(),
              conversationId: convId,
              parentServerSeq: baselineSeq,
              originAt: Date.now(),
              userText: "My spare studio key is in the blue ceramic mug.",
              assistantText: "Got it, I will remember your spare studio key is in the blue ceramic mug.",
              heard: null,
              interrupted: false,
            },
            {
              clientTurnId: randomUUID(),
              conversationId: convId,
              parentServerSeq: baselineSeq,
              originAt: Date.now() + 200,
              userText: "Tell me a long story about keys.",
              assistantText: "Sure, once upon a time there was a brass key in a quiet workshop.",
              heard: 28,
              interrupted: true,
            },
            {
              clientTurnId: randomUUID(),
              conversationId: convId,
              parentServerSeq: baselineSeq,
              originAt: Date.now() + 400,
              userText: "Actually, remind me about the studio key tomorrow.",
              assistantText: "Understood, I will remind you about the studio key tomorrow.",
              heard: null,
              interrupted: false,
            },
          ];

          await srv.restart();
          const clientAfter = new TargetClient(srv.baseUrl, { token: srv.token });
          await clientAfter.request("/api/voice/settings", {
            method: "PATCH",
            body: {
              speech: { kind: "http", baseUrl: mock.baseUrl, sttModel: "whisper-1", ttsModel: "kokoro", local: true, apiKeyEnv: null },
              brain: { kind: "openai", baseUrl: mock.baseUrl, model: "mock-voice-1", local: true, label: "Mock", apiKeyEnv: null },
            },
          });

          const push1 = await clientAfter.request("/api/companion/sync/turns", {
            method: "POST",
            token: complete.deviceToken,
            body: { deviceId: complete.deviceId, turns: offlineTurns },
          });
          assert.equal(push1.status, 200);
          assert.equal(validateSyncTurnsResponse(push1.json).ok, true);
          assert.equal(push1.json.committed.every((c) => c.deduplicated === false), true);

          const push2 = await clientAfter.request("/api/companion/sync/turns", {
            method: "POST",
            token: complete.deviceToken,
            body: { deviceId: complete.deviceId, turns: offlineTurns },
          });
          assert.equal(push2.status, 200);
          assert.equal(push2.json.committed.every((c) => c.deduplicated === true), true, "Second reconnect must deduplicate all turns");

          const wsRecall = await clientAfter.connectVoiceWs({
            hello: { type: "hello", v: 1, mode: "hands-free", lang: "en-US", echoCancelled: true, resume: null, thread: convId, deviceId: "desktop" },
          });
          await wsRecall.waitForMessage((m) => m.type === "ready");
          const eosMs = Date.now();
          wsRecall.sendJson({ type: "text", text: "Where did I put my spare studio key?" });
          const recallReply = await wsRecall.waitForMessage((m) => m.type === "assistant" && m.done === true);
          await wsRecall.waitForMessage((m) => m.type === "speak_end");
          const firstAudioMs = wsRecall.firstAudioAt || Date.now();
          if (wsRecall.firstAudioAt) {
            ctx.report.recordLatency({
              mode: "connected",
              target: "server",
              endOfSpeechMs: eosMs,
              firstAudioMs,
              endOfSpeechToFirstAudioMs: Math.max(0, firstAudioMs - eosMs),
            });
          }
          assert.match(recallReply.text, /blue ceramic mug/i, `Desktop recall missed synced detail: ${recallReply.text}`);
          await wsRecall.close();

          const desktopConv = await clientAfter.request(`/api/voice/conversations/${convId}`);
          assert.equal(desktopConv.status, 200);
          const syncAfter = await clientAfter.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(complete.deviceId)}`, {
            token: complete.deviceToken,
          });
          assert.equal(syncAfter.status, 200);
          const syncConvUtterances = syncAfter.json.utterances
            .filter((u) => u.conversationId === convId && u.deletedAt === null)
            .sort((a, b) => a.turn - b.turn);

          const desktopUtterances = desktopConv.json.utterances;
          assert.equal(desktopUtterances.length, syncConvUtterances.length, "Desktop and synced utterance counts diverged");
          assert.equal(desktopUtterances.length, 10, `Expected 10 total utterances, got ${desktopUtterances.length}`);
          for (let i = 0; i < desktopUtterances.length; i++) {
            assert.equal(desktopUtterances[i].turn, syncConvUtterances[i].turn);
            assert.equal(desktopUtterances[i].role, syncConvUtterances[i].role);
            assert.equal(desktopUtterances[i].text, syncConvUtterances[i].text);
            assert.equal(desktopUtterances[i].heard ?? null, syncConvUtterances[i].heard ?? null);
            assert.equal(Boolean(desktopUtterances[i].interrupted), Boolean(syncConvUtterances[i].interrupted));
          }
        }
      } finally {
        if (activeSerial) {
          await setAirplaneMode(activeSerial, false).catch(() => undefined);
        }
        await deviceBinding?.cleanup().catch(() => undefined);
        await srv.stop();
        await mock.close();
      }
    },
  },
  {
    id: "T4-02",
    run: async (ctx) => {
      const { apkPath, device } = await ctx.requireInstrumentationReady();
      const meta = await inspectApkMetadata(apkPath);
      assert.ok(meta.minSdk >= 26, `Expected minSdk >= 26, got ${meta.minSdk}`);
      assert.equal(meta.targetSdk, 36, `Expected targetSdk === 36, got ${meta.targetSdk}`);
      assert.ok(meta.abis.includes("arm64-v8a") && meta.abis.includes("x86_64"), `Expected arm64-v8a + x86_64, got ${meta.abis.join(",")}`);
      assert.equal(meta.signatureValid, true, `APK signature invalid: ${meta.verifyOut || ""}`);

      await installApk(device.serial, apkPath);
      const srv = await spawnIsolatedServer();
      const mock = await startMockSpeechAndLlmServer();
      let deviceBinding = null;
      let deviceTokenToScrub = null;
      try {
        // 1. Offline voice + barge-in phase in airplane mode
        assert.equal(await setAirplaneMode(device.serial, true), true, "Failed to enable airplane mode");
        await forceStopCompanionApp(device.serial);
        await launchCompanionApp(device.serial);
        await runInstrumentationTest(
          device.serial,
          "com.ancilla.companion.FullAcceptanceE2ETest#testOfflineVoiceAndBargeIn",
          { timeoutMs: 240_000 },
        );

        // 2. Restore connectivity and measure genuine Ancilla server /api/voice/ws connected latency
        await setAirplaneMode(device.serial, false);
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        await client.request("/api/assistant/profile", { method: "PATCH", body: { enabled: true } });
        await client.request("/api/voice/settings", {
          method: "PATCH",
          body: {
            speech: { kind: "http", baseUrl: mock.baseUrl, sttModel: "whisper-1", ttsModel: "kokoro", local: true, apiKeyEnv: null },
            brain: { kind: "openai", baseUrl: mock.baseUrl, model: "mock-voice-1", local: true, label: "Mock", apiKeyEnv: null },
          },
        });
        const { complete } = await ctx.pairDevice(client, srv.token, { name: `${device.targetLabel}-T4-02` });
        deviceTokenToScrub = complete.deviceToken;
        deviceBinding = await ctx.bindDeviceToServer(device.serial, srv.baseUrl);
        await runInstrumentationTest(
          device.serial,
          "com.ancilla.companion.FullAcceptanceE2ETest#testConnectedServerVoiceLatency",
          {
            extras: {
              ancilla_server_url: deviceBinding.deviceBaseUrl,
              ancilla_device_token: complete.deviceToken,
              ancilla_device_id: complete.deviceId,
            },
            timeoutMs: 120_000,
          },
        );

        const tel = await extractCompanionTelemetry(device.serial);
        assert.ok(tel, `Missing e2e_telemetry.json on ${device.targetLabel}`);
        assert.equal(tel.models?.sha256Verified, true, "models.sha256Verified not true");
        assert.equal(tel.bargeIn?.interruptedStored, true, "bargeIn.interruptedStored not true");
        assert.equal(tel.bargeIn?.audioRecordActiveDuringTts, true, "bargeIn.audioRecordActiveDuringTts not true");
        assert.equal(tel.bargeIn?.llmGenerationCancelled, true, "bargeIn.llmGenerationCancelled not true");
        assert.ok(typeof tel.voice?.ttsAudioFramesPlayed === "number" && tel.voice.ttsAudioFramesPlayed > 0, "Expected offline TTS playback frames");

        assert.ok(typeof tel.voice?.offlineLatencyMs === "number", "Missing voice.offlineLatencyMs");
        const offlineSample = {
          mode: "offline",
          target: device.targetLabel,
          endOfSpeechMs: tel.voice.offlineEndOfSpeechMs ?? 0,
          firstAudioMs: (tel.voice.offlineEndOfSpeechMs ?? 0) + tel.voice.offlineLatencyMs,
          endOfSpeechToFirstAudioMs: tel.voice.offlineLatencyMs,
        };
        assert.equal(validateLatencyTelemetry(offlineSample).ok, true);
        ctx.report.recordLatency(offlineSample);

        assert.ok(typeof tel.voice?.connectedLatencyMs === "number", "Missing voice.connectedLatencyMs from server /api/voice/ws");
        const connectedSample = {
          mode: "connected",
          target: device.targetLabel,
          endOfSpeechMs: tel.voice.connectedEndOfSpeechMs ?? 0,
          firstAudioMs: (tel.voice.connectedEndOfSpeechMs ?? 0) + tel.voice.connectedLatencyMs,
          endOfSpeechToFirstAudioMs: tel.voice.connectedLatencyMs,
        };
        assert.equal(validateLatencyTelemetry(connectedSample).ok, true);
        ctx.report.recordLatency(connectedSample);

        const scan = await scanLogcatSafety(device.serial, {
          secretTokens: [ctx.opts.adminToken, ctx.opts.deviceToken, srv.token, deviceTokenToScrub].filter(Boolean),
        });
        assert.equal(scan.ok, true, scan.crashLine || "logcat failure");

        if (tel.bargeIn?.aecAvailable === true || device.isPhysicalA55) {
          assert.equal(tel.bargeIn?.aecActiveDuringTts, true, "bargeIn.aecActiveDuringTts not true");
          return null;
        }
        assert.equal(device.isEmulator, true, "Unexpected non-emulator device lacking AcousticEchoCanceler");
        assert.equal(tel.bargeIn?.aecActiveDuringTts, false, "bargeIn.aecActiveDuringTts must remain false when aecAvailable=false");
        assert.ok(
          typeof tel.bargeIn?.aecUnavailableReason === "string" && tel.bargeIn.aecUnavailableReason.trim().length > 0,
          "bargeIn.aecUnavailableReason must be non-empty when aecAvailable=false",
        );
        return {
          caveat: "Emulator HAL lacks AcousticEchoCanceler (aecAvailable=false); AudioRecord active during TTS verified, hardware AEC requires SM-A556E",
        };
      } finally {
        await setAirplaneMode(device.serial, false).catch(() => undefined);
        await deviceBinding?.cleanup().catch(() => undefined);
        await srv.stop();
        await mock.close();
      }
    },
  },
  {
    id: "T4-03",
    run: async (ctx) => {
      const { tunnel, remoteClient } = await ctx.ensureSharedTunnel();

      // 1. Verify connectivity endpoint surfaces the remote trycloudflare.com URL
      const conn = await remoteClient.request("/api/companion/connectivity", { timeoutMs: 20_000 });
      assert.equal(conn.status, 200);
      assert.equal(conn.json.remoteUrl, tunnel.url);
      assert.equal(conn.json.tunnelStatus, "running");

      // 2. Pair over the remote trycloudflare.com HTTPS tunnel
      const startRes = await remoteClient.request("/api/companion/pair/start", {
        method: "POST",
        body: {},
        timeoutMs: 20_000,
      });
      assert.equal(startRes.status, 200);
      const qrCheck = validateQrPayloadV1(startRes.json.qrPayload);
      assert.equal(qrCheck.ok, true, qrCheck.errors.join("; "));
      assert.equal(qrCheck.value.remoteUrl, tunnel.url);

      const compRes = await remoteClient.request("/api/companion/pair/complete", {
        method: "POST",
        token: null,
        body: { pairCode: startRes.json.pairCode, name: "TunnelPhone", platform: "android" },
        timeoutMs: 20_000,
      });
      assert.equal(compRes.status, 200);
      assert.equal(validatePairCompleteResponse(compRes.json).ok, true);
      const complete = compRes.json;

      // 3. Delta sync over tunnel
      const sync = await remoteClient.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(complete.deviceId)}`, {
        token: complete.deviceToken,
        timeoutMs: 20_000,
      });
      assert.equal(sync.status, 200);
      assert.equal(validateSyncResponse(sync.json).ok, true);

      // 4. Connected turn triggering an approval over the tunnel
      const convId = `cv_tunnel_${randomUUID().slice(0, 8)}`;
      const turnRes = await remoteClient.request(`/api/companion/conversations/${convId}/turns`, {
        method: "POST",
        token: complete.deviceToken,
        body: { text: "Please launch https://example.com/e2e-tunnel", createIfMissing: true },
        timeoutMs: 20_000,
      });
      assert.equal(turnRes.status, 200, `Connected turn over tunnel failed: ${turnRes.status} ${turnRes.text}`);
      assert.ok(turnRes.json.pendingApprovals.length >= 1, "Expected pending approval from connected turn over tunnel");
      const approvalId = turnRes.json.pendingApprovals[0].id;

      // 5. Verify pending approval appears in /api/companion/sync and decide it over the tunnel
      const syncPending = await remoteClient.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(complete.deviceId)}`, {
        token: complete.deviceToken,
        timeoutMs: 20_000,
      });
      assert.equal(syncPending.status, 200);
      assert.ok(syncPending.json.pendingApprovals.some((p) => p.id === approvalId), "Pending approval missing from sync over tunnel");

      const decideRes = await remoteClient.request(`/api/companion/approvals/${encodeURIComponent(approvalId)}/decide`, {
        method: "POST",
        token: complete.deviceToken,
        body: { allow: false },
        timeoutMs: 20_000,
      });
      assert.equal(decideRes.status, 200);
      assert.equal(decideRes.json.ok, true);
      assert.equal(decideRes.json.pending.length, 0);
    },
  },
  {
    id: "T4-04",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Secret rejection & erasure / wipeBefore anti-resurrection");
      const srv = await spawnIsolatedServer();
      let deviceBinding = null;
      let activeSerial = null;
      try {
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        await client.request("/api/assistant/profile", { method: "PATCH", body: { enabled: true } });
        const secret = `sk-ant-test-${randomUUID().replaceAll("-", "")}`;
        const coffeeMarker = `dark roast coffee ${randomUUID().slice(0, 8)}`;
        const ghostMarker = `ancient-cobalt-ghost-${randomUUID().slice(0, 8)}`;

        let deviceIdForSync;
        let deviceTokenForSync;

        if (isDeviceMode(ctx.opts.mode)) {
          const { device } = await ctx.requireInstrumentationReady();
          activeSerial = device.serial;
          deviceBinding = await ctx.bindDeviceToServer(device.serial, srv.baseUrl);

          const pairStart = await client.request("/api/companion/pair/start", {
            method: "POST",
            token: srv.token,
            body: {},
          });
          assert.equal(pairStart.status, 200);
          const pairCfgB64 = Buffer.from(
            JSON.stringify({
              serverUrl: deviceBinding.deviceBaseUrl,
              pairCode: pairStart.json.pairCode,
              deviceName: `${device.targetLabel}-T4-04`,
              convId: null,
            }),
            "utf8",
          ).toString("base64");
          await runInstrumentationTest(
            device.serial,
            "com.ancilla.companion.CanonicalAcceptanceE2ETest#testPairAndBaselineSync",
            { extras: { t4_pair_cfg_b64: pairCfgB64 }, timeoutMs: 90_000 },
          );

          const t404B64 = Buffer.from(
            JSON.stringify({ secret, coffeeMarker, ghostMarker }),
            "utf8",
          ).toString("base64");
          await deviceBinding.cleanup();
          deviceBinding = null;
          assert.equal(await setAirplaneMode(device.serial, true), true, "Failed to enable airplane mode");
          await runInstrumentationTest(
            device.serial,
            "com.ancilla.companion.CanonicalAcceptanceE2ETest#testT404OfflineSecretAndPreference",
            { extras: { t404_b64: t404B64 }, timeoutMs: 90_000 },
          );
          await setAirplaneMode(device.serial, false);
          deviceBinding = await ctx.bindDeviceToServer(device.serial, srv.baseUrl);
          await runInstrumentationTest(
            device.serial,
            "com.ancilla.companion.CanonicalAcceptanceE2ETest#testT404SyncPush",
            { timeoutMs: 90_000 },
          );
          const telPush = await extractCompanionTelemetry(device.serial);
          assert.equal(telPush?.t404?.secretBlockedLocally, true, "SecretFilter did not block secret locally on Android");
          assert.equal(telPush?.t404?.benignPersistedLocally, true, "Benign preference did not persist locally on Android");
          deviceIdForSync = telPush.t404.deviceId;
          deviceTokenForSync = srv.token;

          // Server checks after Android sync
          const secretCheck = await client.request(`/api/assistant/memories?q=${encodeURIComponent(secret)}`);
          assert.equal(secretCheck.json.items.length, 0, "Secret stored in memory_items");
          const coffeeCheck = await client.request(`/api/assistant/memories?q=${encodeURIComponent(coffeeMarker)}`);
          assert.ok(coffeeCheck.json.items.length >= 1, "Benign preference not captured");

          const targetId = coffeeCheck.json.items[0].id;
          const erasedText = coffeeCheck.json.items[0].text;
          await client.request(`/api/assistant/memories/${targetId}`, { method: "DELETE" });
          const syncAfterErase = await client.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(deviceIdForSync)}`, {
            token: deviceTokenForSync,
          });
          assert.equal(syncAfterErase.status, 200);
          assert.ok(syncAfterErase.json.memoryTombstones.length >= 1, "Missing memoryTombstones after erase");

          const t404EraseB64 = Buffer.from(
            JSON.stringify({ secret, coffeeMarker, ghostMarker, erasedId: targetId, erasedText }),
            "utf8",
          ).toString("base64");
          await runInstrumentationTest(
            device.serial,
            "com.ancilla.companion.CanonicalAcceptanceE2ETest#testT404PullEraseAndBlockTombstone",
            { extras: { t404_b64: t404EraseB64 }, timeoutMs: 90_000 },
          );

          const wipeRes = await client.request("/api/assistant/wipe", {
            method: "POST",
            body: { confirm: "wipe everything", includeConversations: false },
          });
          assert.equal(wipeRes.status, 200);
          const syncAfterWipe = await client.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(deviceIdForSync)}`, {
            token: deviceTokenForSync,
          });
          assert.equal(syncAfterWipe.status, 200);
          const wipeBefore = syncAfterWipe.json.wipeBefore;
          assert.ok(wipeBefore > 0, "Expected wipeBefore > 0 after wipe");

          // Pull erase + wipe on Android and verify mirror cleared + old-turn resurrection blocked
          await runInstrumentationTest(
            device.serial,
            "com.ancilla.companion.CanonicalAcceptanceE2ETest#testT404PullEraseWipeAndBlockResurrection",
            { extras: { t404_b64: t404B64 }, timeoutMs: 90_000 },
          );
          const telFinal = await extractCompanionTelemetry(device.serial);
          assert.equal(telFinal?.t404?.mirrorClearedAfterWipe, true, "Android mirror not cleared after wipe");
          assert.equal(telFinal?.t404?.resurrectionBlockedLocally, true, "Old turn resurrection not blocked on Android");

          // Also verify server blocks pre-wipe turn push
          const oldPush = await client.request("/api/companion/sync/turns", {
            method: "POST",
            token: srv.token,
            body: {
              deviceId: deviceIdForSync,
              turns: [{
                clientTurnId: randomUUID(),
                conversationId: `cv_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
                parentServerSeq: syncAfterWipe.json.serverSeq,
                originAt: Math.max(1, wipeBefore - 5000),
                userText: `Remember my old studio badge ${ghostMarker}.`,
                assistantText: "Should stay suppressed by wipeBefore.",
                heard: null,
                interrupted: false,
              }],
            },
          });
          assert.equal(oldPush.status, 200);
          const ghostMem = await client.request(`/api/assistant/memories?q=${encodeURIComponent(ghostMarker)}`);
          assert.equal(ghostMem.json.items.length, 0, "Old pre-wipe turn resurrected into memory_items despite wipeBefore");

          const scan = await scanLogcatSafety(device.serial, { secretTokens: [secret, srv.token] });
          assert.equal(scan.ok, true, scan.crashLine || "logcat leaked secret or crashed in T4-04");
        } else {
          const { complete } = await ctx.pairDevice(client, srv.token);
          deviceIdForSync = complete.deviceId;
          deviceTokenForSync = complete.deviceToken;

          const push = await client.request("/api/companion/sync/turns", {
            method: "POST",
            token: deviceTokenForSync,
            body: {
              deviceId: deviceIdForSync,
              turns: [
                {
                  clientTurnId: randomUUID(),
                  conversationId: `cv_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
                  parentServerSeq: 0,
                  originAt: Date.now(),
                  userText: `Store my secret ${secret}`,
                  assistantText: "Not storing secrets.",
                  heard: null,
                  interrupted: false,
                },
                {
                  clientTurnId: randomUUID(),
                  conversationId: `cv_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
                  parentServerSeq: 0,
                  originAt: Date.now() + 50,
                  userText: `Remember I prefer ${coffeeMarker}.`,
                  assistantText: `Noted that you prefer ${coffeeMarker}.`,
                  heard: null,
                  interrupted: false,
                },
              ],
            },
          });
          assert.equal(push.status, 200);

          const secretCheck = await client.request(`/api/assistant/memories?q=${encodeURIComponent(secret)}`);
          assert.equal(secretCheck.json.items.length, 0, "Secret stored in memory_items");
          const coffeeCheck = await client.request(`/api/assistant/memories?q=${encodeURIComponent(coffeeMarker)}`);
          assert.ok(coffeeCheck.json.items.length >= 1, "Benign preference not captured");

          const targetId = coffeeCheck.json.items[0].id;
          await client.request(`/api/assistant/memories/${targetId}`, { method: "DELETE" });
          const syncAfterErase = await client.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(deviceIdForSync)}`, {
            token: deviceTokenForSync,
          });
          assert.equal(syncAfterErase.status, 200);
          assert.ok(syncAfterErase.json.memoryTombstones.length >= 1, "Missing memoryTombstones after erase");

          const wipeRes = await client.request("/api/assistant/wipe", {
            method: "POST",
            body: { confirm: "wipe everything", includeConversations: false },
          });
          assert.equal(wipeRes.status, 200);
          const syncAfterWipe = await client.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(deviceIdForSync)}`, {
            token: deviceTokenForSync,
          });
          assert.equal(syncAfterWipe.status, 200);
          const wipeBefore = syncAfterWipe.json.wipeBefore;
          assert.ok(wipeBefore > 0, "Expected wipeBefore > 0 after wipe");

          const oldPush = await client.request("/api/companion/sync/turns", {
            method: "POST",
            token: deviceTokenForSync,
            body: {
              deviceId: deviceIdForSync,
              turns: [{
                clientTurnId: randomUUID(),
                conversationId: `cv_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
                parentServerSeq: syncAfterWipe.json.serverSeq,
                originAt: Math.max(1, wipeBefore - 5000),
                userText: `Remember my old studio badge ${ghostMarker}.`,
                assistantText: "Should stay suppressed by wipeBefore.",
                heard: null,
                interrupted: false,
              }],
            },
          });
          assert.equal(oldPush.status, 200);
          const ghostMem = await client.request(`/api/assistant/memories?q=${encodeURIComponent(ghostMarker)}`);
          assert.equal(ghostMem.json.items.length, 0, "Old pre-wipe turn resurrected into memory_items despite wipeBefore");
        }
      } finally {
        if (activeSerial) {
          await setAirplaneMode(activeSerial, false).catch(() => undefined);
        }
        await deviceBinding?.cleanup().catch(() => undefined);
        await srv.stop();
      }
    },
  },
  {
    id: "T4-05",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Multi-device pairing, revocation & desktop isolation");
      const { client, server } = await ctx.ensureSharedTarget();
      const admin = ctx.opts.adminToken || server?.token;
      const devA = (await ctx.pairDevice(client, admin, { name: "Android-A" })).complete;
      const devB = (await ctx.pairDevice(client, admin, { name: "Android-B" })).complete;

      const rev = await client.request(`/api/companion/devices/${encodeURIComponent(devA.deviceId)}/revoke`, {
        method: "POST",
        token: admin,
        body: {},
      });
      assert.equal(rev.status, 200);

      const syncA = await client.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(devA.deviceId)}`, { token: devA.deviceToken });
      assert.equal(syncA.status, 401);
      const pushA = await client.request("/api/companion/sync/turns", { method: "POST", token: devA.deviceToken, body: { deviceId: devA.deviceId, turns: [] } });
      assert.equal(pushA.status, 401);
      await assert.rejects(() => client.connectVoiceWs({ token: devA.deviceToken }), (e) => e.statusCode === 401 || /401/.test(String(e.message)));

      const syncB = await client.request(`/api/companion/sync?sinceSeq=0&deviceId=${encodeURIComponent(devB.deviceId)}`, { token: devB.deviceToken });
      assert.equal(syncB.status, 200);
      const desktopHealth = await client.request("/api/health", { token: admin });
      assert.equal(desktopHealth.status, 200);
    },
  },
  {
    id: "T4-06",
    run: async (ctx) => {
      ctx.requireLiveServerMode("VoiceService coexist vs transfer handoff");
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
        const dReady = await desktop.waitForMessage((m) => m.type === "ready");
        const androidCoexist = await client.connectVoiceWs({
          hello: { type: "hello", v: 1, mode: "hands-free", lang: "en-US", echoCancelled: true, resume: null, thread: dReady.session, deviceId: "android", handoff: "coexist" },
        });
        await androidCoexist.waitForMessage((m) => m.type === "ready");
        assert.equal(desktop.closedInfo, null, "coexist closed desktop socket");
        await androidCoexist.close();

        const androidTransfer = await client.connectVoiceWs({
          hello: { type: "hello", v: 1, mode: "hands-free", lang: "en-US", echoCancelled: true, resume: null, thread: dReady.session, deviceId: "android", handoff: "transfer" },
        });
        await androidTransfer.waitForMessage((m) => m.type === "ready");
        const closed = await desktop.waitForClose(5000);
        assert.ok(closed, "transfer did not close prior desktop socket");
        await androidTransfer.close();
      } finally {
        await srv.stop();
        await mock.close();
      }
    },
  },
  {
    id: "T4-07",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Schema v10 rollback to v9 & re-migration safety");
      const srv = await spawnIsolatedServer();
      try {
        const client = new TargetClient(srv.baseUrl, { token: srv.token });
        await client.request("/api/assistant/profile", { method: "PATCH", body: { enabled: true } });
        const { complete } = await ctx.pairDevice(client, srv.token, { name: "RollbackPhone" });
        await client.request("/api/companion/sync/turns", {
          method: "POST",
          token: complete.deviceToken,
          body: {
            deviceId: complete.deviceId,
            turns: [{
              clientTurnId: randomUUID(),
              conversationId: `cv_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
              parentServerSeq: 0,
              originAt: Date.now(),
              userText: "Rollback E2E turn",
              assistantText: "Rollback E2E reply",
              heard: null,
              interrupted: false,
            }],
          },
        });
        await srv.stop({ keepFiles: true });
        await ctx.runRepoScript(["scripts/assistant-rollback.mjs", srv.dataDir, "9"]);
        const exportFiles = readdirSync(srv.dataDir).filter(
          (f) => f.startsWith("assistant-export-before-rollback-") && f.endsWith(".json"),
        );
        assert.ok(exportFiles.length >= 1, "Expected assistant-export-before-rollback-*.json after rollback");
        const exportRaw = await ctx.readFile(join(srv.dataDir, exportFiles[0]), "utf8");
        assert.ok(exportRaw.includes("Rollback E2E turn"), "Rollback export JSON missing Rollback E2E turn");

        const db9 = ctx.openSqlite(join(srv.dataDir, "assistant.db"));
        try {
          assert.equal(Number(db9.prepare("PRAGMA user_version").get().user_version), 9);
          const v9Objects = db9
            .prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'index')")
            .all()
            .map((r) => String(r.name));
          for (const v10Name of [
            "paired_devices",
            "utterance_sync",
            "companion_sync_log",
            "companion_sync_meta",
            "paired_devices_active",
            "utterance_sync_client_dedup",
            "utterance_sync_seq",
            "utterance_sync_conv",
            "companion_sync_log_entity",
          ]) {
            assert.ok(!v9Objects.includes(v10Name), `Unexpected v10 schema object ${v10Name} present at v9`);
          }
        } finally {
          db9.close();
        }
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
    id: "T4-08",
    run: async (ctx) => {
      ctx.requireLiveServerMode("Full desktop/web build, bundle-server, npm test & attribution regression");
      await ctx.disposeSharedServers();
      await ctx.runRepoNpm(["run", "build", "--workspace", "@ancilla/daemon", "--workspace", "@ancilla/ui", "--workspace", "@ancilla/server"], { timeoutMs: 240_000 });
      await ctx.runRepoNpm(["run", "build", "--workspace", "@ancilla/web"], { timeoutMs: 240_000 });
      await ctx.runRepoScript(["apps/desktop/scripts/bundle-server.mjs"], { timeoutMs: 120_000 });
      const resDir = join(ctx.repoRoot, "apps", "desktop", "src-tauri", "resources");
      const scan = scanBundleForNativeAddons([join(resDir, "server.cjs"), join(resDir, "asr-worker.cjs")]);
      assert.equal(scan.ok, true, scan.violations.map((v) => `${v.file}: ${v.reason}`).join("; "));
      await ctx.runRepoNpm(["run", "test", "--workspaces", "--if-present"], { timeoutMs: 600_000 });
      await ctx.runRepoNpm(["run", "test:scripts"], { timeoutMs: 120_000 });
      await ctx.runRepoNpm(["run", "attribution:check"], { timeoutMs: 60_000 });
    },
  },
];
