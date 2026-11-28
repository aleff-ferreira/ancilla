import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { promisify } from "node:util";
import { MemoryStore } from "../src/assistant/store.js";
import { CloudSyncClient } from "../src/cloud/syncClient.js";
import { CloudSyncManager } from "../src/cloud/syncManager.js";
import type { LiveConnection } from "../src/connectors/connection.js";
import { FakeConnection, rawRequest, send, start } from "./harness.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(__dirname, "../../../..");

const dirs: string[] = [];
after(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true }).catch(() => undefined);
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe("Authoritative Ancilla Cloud multi-device continuity (Cloud <-> Desktop <-> Android)", () => {
  it("synchronizes identity, offline turns, deduplication, erasures, wipes, and connector proposals across Cloud, Desktop, and Android", async () => {
    const cloudDir = await tempDir("ancilla-cloud-home-");
    const desktopDir = await tempDir("ancilla-desktop-local-");
    const token = `anc_cloud_${randomBytes(20).toString("hex")}`;
    const masterKey = randomBytes(32);

    const conn = new FakeConnection();
    const { server: cloudServer, base: cloudBase } = await start(conn, {
      dataDir: cloudDir,
      token,
      masterKey,
      cloudMode: true,
      requireMasterKey: true,
      connectorOpener: async () => {
        const fakeConn: LiveConnection = {
          tools: async () => [
            { name: "list_snapshots", inputSchema: { type: "object", properties: { project: { type: "string" } }, required: ["project"] } },
            { name: "create_instance", inputSchema: { type: "object", properties: { project: { type: "string" }, zone: { type: "string" }, name: { type: "string" }, machineType: { type: "string" } }, required: ["project", "zone", "name"] } },
          ],
          call: async () => ({ text: JSON.stringify({ ok: true }), isError: false }),
          close: async () => undefined,
        };
        return fakeConn;
      },
    });
    const adminHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };

    // Enable authoritative assistant profile on Ancilla Cloud
    const profRes = await rawRequest(cloudBase, "/api/assistant/profile", {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ enabled: true, name: "Ancilla Cloud Prime" }),
    });
    assert.equal(profRes.status, 200);

    // Pair Desktop (hybrid offline client) and Android (Galaxy A55 5G) to Ancilla Cloud
    const pairDesktopCode = (await rawRequest(cloudBase, "/api/companion/pair/start", { method: "POST", headers: adminHeaders, body: "{}" })).json.pairCode as string;
    const desktopStore = MemoryStore.open(join(desktopDir, "assistant.db"));
    // Seed a pre-existing local utterance on Desktop (server_seq = 1) to prove zero sequence collision during merge!
    desktopStore.write(() => {
      desktopStore.run(
        "INSERT INTO conversations (id, title, project, muse_session, started_at, updated_at, turns) VALUES ('cv_local_only', 'Local Pre-Pair', NULL, NULL, 1000, 1000, 1)",
      );
      desktopStore.run(
        "INSERT INTO utterances (conversation_id, turn, role, source, text, heard, interrupted, at) VALUES ('cv_local_only', 1, 'user', 'text', 'local pre-pair note', NULL, 0, 1000)",
      );
      const localId = Number(desktopStore.get("SELECT last_insert_rowid() AS id")?.id ?? 0);
      const seq = desktopStore.nextCompanionSeq();
      desktopStore.run(
        "INSERT INTO utterance_sync (utterance_id, original_utterance_id, conversation_id, role, client_turn_id, device_id, server_seq, origin_at, deleted_at) VALUES (?, ?, 'cv_local_only', 'user', NULL, NULL, ?, 1000, NULL)",
        [localId, localId, seq],
      );
    });

    const desktopSync = new CloudSyncClient(desktopStore);
    const desktopPair = await desktopSync.pairWithCloud({
      serverUrl: cloudBase,
      pairCode: pairDesktopCode,
      name: "Aleff Laptop",
      platform: "desktop",
    });

    const pairAndroidCode = (await rawRequest(cloudBase, "/api/companion/pair/start", { method: "POST", headers: adminHeaders, body: "{}" })).json.pairCode as string;
    const androidPair = (await send(cloudBase, "/api/companion/pair/complete", {
      pairCode: pairAndroidCode,
      name: "Galaxy A55 5G",
      platform: "android",
    })).json;
    const androidHeaders = { authorization: `Bearer ${androidPair.deviceToken}`, "content-type": "application/json" };

    // 1. Offline turn on Galaxy A55 + offline turn on Laptop push to Cloud into ONE continuous conversation
    // Timestamp turns after profile.enabled so Ancilla's capture_floor accepts them for memory extraction.
    const t0 = Date.now() + 50;
    const androidPush = await rawRequest(cloudBase, "/api/companion/sync/turns", {
      method: "POST",
      headers: androidHeaders,
      body: JSON.stringify({
        deviceId: androidPair.deviceId,
        turns: [
          {
            clientTurnId: "android_turn_1",
            conversationId: "cv_unified_1",
            parentServerSeq: 0,
            originAt: t0,
            userText: "Remember that my primary backup region is us-east1",
            assistantText: "Saved: your primary backup region is us-east1.",
            interrupted: false,
          },
        ],
      }),
    });
    assert.equal(androidPush.status, 200);

    desktopSync.queueOfflineTurn({
      clientTurnId: "desktop_turn_1",
      conversationId: "cv_unified_1",
      originAt: t0 + 1000,
      userText: "Remember that my Galaxy phone model is SM-A556E",
      assistantText: "Got it, SM-A556E noted.",
      interrupted: false,
    });
    const sync1 = await desktopSync.syncOnce({
      serverUrl: cloudBase,
      deviceId: desktopPair.deviceId,
      deviceToken: desktopPair.deviceToken,
    });
    assert.equal(sync1.pushed, 1);
    assert.equal(desktopSync.getOutbox().length, 0);
    assert.equal(desktopStore.getProfile().name, "Ancilla Cloud Prime");

    // Verify Desktop FTS5 search immediately finds BOTH Android's and Desktop's memories synced from Cloud!
    const desktopSearch = desktopStore.retrieve({ text: "backup region us-east1" });
    assert.ok(desktopSearch.memories.some((m) => m.item.text.includes("us-east1")), "synced cloud memory must be FTS5-searchable on Desktop");

    // Verify Android pulls Desktop's offline turn and sees all 4 utterances in cv_unified_1
    const androidPull = await rawRequest(cloudBase, "/api/companion/sync?sinceSeq=0&sessionCursor=0", { headers: androidHeaders });
    assert.equal(androidPull.status, 200);
    const unifiedUtts = androidPull.json.utterances.filter((u: { conversationId: string }) => u.conversationId === "cv_unified_1");
    assert.equal(unifiedUtts.length, 4);

    // 2. Re-queuing the exact same clientTurnId from Desktop deduplicates cleanly on Cloud without duplicate rows
    desktopSync.queueOfflineTurn({
      clientTurnId: "desktop_turn_1",
      conversationId: "cv_unified_1",
      originAt: t0 + 1000,
      userText: "Remember that my Galaxy phone model is SM-A556E",
      assistantText: "Got it, SM-A556E noted.",
      interrupted: false,
    });
    const syncDup = await desktopSync.syncOnce({
      serverUrl: cloudBase,
      deviceId: desktopPair.deviceId,
      deviceToken: desktopPair.deviceToken,
    });
    assert.equal(syncDup.deduplicated, 1);
    assert.equal(syncDup.pushed, 0);

    // 3. Forgetting a memory on Cloud propagates erasure + tombstone to Desktop & Android
    const memUsEast = androidPull.json.memoryItems.find((m: { text: string }) => m.text.includes("us-east1"));
    assert.ok(memUsEast);
    const forgetRes = await rawRequest(cloudBase, `/api/assistant/memories/${encodeURIComponent(memUsEast.id)}`, {
      method: "DELETE",
      headers: adminHeaders,
    });
    assert.equal(forgetRes.status, 200);

    const syncAfterErase = await desktopSync.syncOnce({
      serverUrl: cloudBase,
      deviceId: desktopPair.deviceId,
      deviceToken: desktopPair.deviceToken,
    });
    assert.ok(syncAfterErase.erasedMemories >= 1);
    const desktopAfterErase = desktopStore.retrieve({ text: "backup region us-east1" });
    assert.equal(desktopAfterErase.memories.some((m) => m.item.id === memUsEast.id), false, "erased memory must not appear in Desktop recall");
    assert.equal(desktopSync.isTombstonedFromCloud(memUsEast.scope.kind, memUsEast.scope.key, memUsEast.text), true);
    assert.equal(
      desktopStore.isContentTombstoned(memUsEast.text, memUsEast.scope),
      true,
      "Desktop MemoryStore must natively honor Cloud-synced cryptographic erasure tombstones",
    );
    // Attempting to re-capture the erased historical fact on Desktop must be suppressed by the Cloud tombstone
    const resurrectAttempt = desktopStore.capture({
      message: "Remember that my primary backup region is us-east1",
      sourceKey: "desktop:historical-replay-1",
      ctx: {
        role: "user",
        sourceKind: "voice_utterance",
        observedAt: t0,
        now: t0,
        offsetMinutes: 0,
      },
    });
    assert.equal(resurrectAttempt.durable, false, "Cloud tombstone must prevent historical resurrection during Desktop capture");

    // 3b. Authoritative goal creation & deletion on Cloud propagates to Desktop
    const createdGoal = await rawRequest(cloudBase, "/api/assistant/goals", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ text: "Ship Ancilla Cloud v1", priority: 2 }),
    });
    assert.equal(createdGoal.status, 201);
    const goalId = String(createdGoal.json.goal.id);
    await desktopSync.syncOnce({ serverUrl: cloudBase, deviceId: desktopPair.deviceId, deviceToken: desktopPair.deviceToken });
    assert.ok(desktopStore.listGoals().some((g) => g.id === goalId));

    const delGoal = await rawRequest(cloudBase, `/api/assistant/goals/${encodeURIComponent(goalId)}`, {
      method: "DELETE",
      headers: adminHeaders,
    });
    assert.equal(delGoal.status, 200);
    await desktopSync.syncOnce({ serverUrl: cloudBase, deviceId: desktopPair.deviceId, deviceToken: desktopPair.deviceToken });
    assert.equal(desktopStore.listGoals().some((g) => g.id === goalId), false, "deleted Cloud goal must be removed on Desktop");

    // 4. GCE background proposal surfaces in /api/companion/sync and can be decided from Android Companion!
    const { registry } = (cloudServer as any).connectorsFor();
    registry.gcePolicy.update({ quotaProject: "ancilla-cloud-prod", allowedProjects: ["ancilla-cloud-prod"] });
    await registry.connect("google_compute", "ya29.fake-gce-token-1234567890");
    registry.setPolicy("google_compute", { destructive: "ask" });
    const bgSess = await registry.open("google_compute", {
      task: null,
      trigger: "schedule",
      goal: "Create ancilla-worker-nightly",
    });
    const propReply = await bgSess.call(
      "create_instance",
      { project: "ancilla-cloud-prod", zone: "us-east1-b", name: "ancilla-worker-nightly", machineType: "e2-micro", ttlMinutes: 30 },
      { task: null, signal: AbortSignal.timeout(5000) },
    );
    assert.match(propReply, /saved as a proposal/i);
    await bgSess.close();

    const androidSyncProps = await rawRequest(cloudBase, `/api/companion/sync?sinceSeq=${androidPull.json.serverSeq}`, { headers: androidHeaders });
    assert.equal(androidSyncProps.status, 200);
    assert.equal(androidSyncProps.json.pendingConnectorProposals.length, 1);
    const propCard = androidSyncProps.json.pendingConnectorProposals[0];
    assert.equal(propCard.connector, "google_compute");
    assert.ok(propCard.fields.some((f: { name: string }) => f.name === "estimated_cost"));

    // Android companion rejects the proposal cleanly using its paired device token
    const decideProp = await rawRequest(cloudBase, `/api/assistant/connectors/proposals/${encodeURIComponent(propCard.id)}`, {
      method: "POST",
      headers: androidHeaders,
      body: JSON.stringify({ answer: "dont" }),
    });
    assert.equal(decideProp.status, 200);
    assert.equal(decideProp.json.done, false);

    // 5. Authoritative Cloud wipe propagates wipeBefore to Desktop
    const wipeRes = await rawRequest(cloudBase, "/api/assistant/wipe", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ confirm: "wipe everything", includeConversations: true }),
    });
    assert.equal(wipeRes.status, 200);

    const syncAfterWipe = await desktopSync.syncOnce({
      serverUrl: cloudBase,
      deviceId: desktopPair.deviceId,
      deviceToken: desktopPair.deviceToken,
    });
    assert.equal(syncAfterWipe.wipedApplied, true);
    assert.equal(desktopStore.list().total, 0);

    // 6. Post-wipe new Cloud utterances (restarting at SQLite rowid 1) must NOT be skipped by stale utterance map!
    const postWipeAt = Date.now() + 2000;
    const postWipePush = await rawRequest(cloudBase, "/api/companion/sync/turns", {
      method: "POST",
      headers: androidHeaders,
      body: JSON.stringify({
        deviceId: androidPair.deviceId,
        turns: [
          {
            clientTurnId: "android_post_wipe_1",
            conversationId: "cv_post_wipe",
            parentServerSeq: 0,
            originAt: postWipeAt,
            userText: "Fresh post-wipe message from Galaxy A55",
            assistantText: "Confirmed post-wipe continuity.",
            interrupted: false,
          },
        ],
      }),
    });
    assert.equal(postWipePush.status, 200);
    await desktopSync.syncOnce({ serverUrl: cloudBase, deviceId: desktopPair.deviceId, deviceToken: desktopPair.deviceToken });
    const postWipeUtts = desktopStore.all("SELECT text FROM utterances WHERE conversation_id = 'cv_post_wipe'");
    assert.equal(postWipeUtts.length, 2, "Desktop must receive post-wipe Cloud utterances even when SQLite rowids restart at 1");

    // 7. Outbox >100 offline turns drains completely across multiple batches in a single syncOnce() call
    for (let i = 0; i < 105; i += 1) {
      desktopSync.queueOfflineTurn({
        clientTurnId: `flight_turn_${i}`,
        conversationId: "cv_flight_batch",
        originAt: postWipeAt + 1000 + i,
        userText: `Offline note #${i}`,
        assistantText: `Ack #${i}`,
        interrupted: false,
      });
    }
    const batchSync = await desktopSync.syncOnce({
      serverUrl: cloudBase,
      deviceId: desktopPair.deviceId,
      deviceToken: desktopPair.deviceToken,
    });
    assert.equal(batchSync.pushed, 105, "syncOnce must drain >100 queued turns across multiple batches");
    assert.equal(desktopSync.getOutbox().length, 0);

    desktopStore.close();
  });

  it("wires operational Desktop <-> Cloud HTTP sync routes, encrypted token storage, local turn capture, and standalone sync-desktop CLI", async () => {
    const cloudDir = await tempDir("ancilla-cloud-ops-");
    const desktopDir = await tempDir("ancilla-desktop-ops-");
    const cliDir = await tempDir("ancilla-desktop-cli-");

    const cloudToken = `anc_cloud_${randomBytes(20).toString("hex")}`;
    const cloudKey = randomBytes(32);
    const desktopToken = `anc_desk_${randomBytes(20).toString("hex")}`;
    const desktopKey = randomBytes(32);

    const { base: cloudBase } = await start(new FakeConnection(), {
      dataDir: cloudDir,
      token: cloudToken,
      masterKey: cloudKey,
      cloudMode: true,
      requireMasterKey: true,
    });
    const { server: desktopServer, base: desktopBase } = await start(new FakeConnection(), {
      dataDir: desktopDir,
      token: desktopToken,
      masterKey: desktopKey,
      cloudMode: false,
    });

    const cloudAdmin = { authorization: `Bearer ${cloudToken}`, "content-type": "application/json" };
    const desktopAdmin = { authorization: `Bearer ${desktopToken}`, "content-type": "application/json" };

    // Enable Cloud authoritative profile & seed a Cloud goal
    assert.equal(
      (
        await rawRequest(cloudBase, "/api/assistant/profile", {
          method: "PATCH",
          headers: cloudAdmin,
          body: JSON.stringify({ enabled: true, name: "Ancilla Cloud Operational" }),
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await rawRequest(cloudBase, "/api/assistant/goals", {
          method: "POST",
          headers: cloudAdmin,
          body: JSON.stringify({ text: "Verify Desktop HTTP Sync", priority: 1 }),
        })
      ).status,
      201,
    );

    // 1. Authoritative Cloud server refuses to pair as a sync client (prevents circular sync loops)
    const cloudSelfPair = await rawRequest(cloudBase, "/api/cloud/sync/pair", {
      method: "POST",
      headers: cloudAdmin,
      body: JSON.stringify({ serverUrl: "https://other-cloud.ts.net", pairCode: "123456" }),
    });
    assert.equal(cloudSelfPair.status, 409);

    // 2. Desktop refuses non-loopback plain http:// serverUrl (enforces HTTPS over network)
    const badProto = await rawRequest(desktopBase, "/api/cloud/sync/pair", {
      method: "POST",
      headers: desktopAdmin,
      body: JSON.stringify({ serverUrl: "http://remote-cloud.example.com", pairCode: "123456" }),
    });
    assert.equal(badProto.status, 400);

    // 3. Pair Desktop server to Cloud server via admin-only /api/cloud/sync/pair
    const pairStart = await rawRequest(cloudBase, "/api/companion/pair/start", {
      method: "POST",
      headers: cloudAdmin,
      body: "{}",
    });
    assert.equal(pairStart.status, 200);

    const desktopPairRes = await rawRequest(desktopBase, "/api/cloud/sync/pair", {
      method: "POST",
      headers: desktopAdmin,
      body: JSON.stringify({
        serverUrl: cloudBase,
        pairCode: pairStart.json.pairCode,
        name: "Aleff Workstation",
        autoSync: false,
      }),
    });
    assert.equal(desktopPairRes.status, 200);
    assert.equal(desktopPairRes.json.status.paired, true);
    assert.equal(desktopPairRes.json.status.encryptedToken, true);
    assert.equal(JSON.stringify(desktopPairRes.json).includes("anc_dev_"), false, "HTTP responses must never expose deviceToken");

    // Verify encrypted credential isolation on disk: cloud-sync.json has no token, cloud-sync-secrets.json is AES-256-GCM v2
    const cfgRaw = await readFile(join(desktopDir, "cloud-sync.json"), "utf8");
    assert.equal(cfgRaw.includes("anc_dev_"), false, "cloud-sync.json must never store deviceToken");
    const secretsRaw = await readFile(join(desktopDir, "cloud-sync-secrets.json"), "utf8");
    assert.equal(secretsRaw.includes("anc_dev_"), false, "cloud-sync-secrets.json must be encrypted when masterKey is active");
    const secretsEnv = JSON.parse(secretsRaw) as { version?: number; alg?: string };
    assert.equal(secretsEnv.version, 2);
    assert.equal(secretsEnv.alg, "aes-256-gcm");

    // Verify Desktop pulled authoritative Cloud profile & goal immediately on pair
    const desktopStatus = await rawRequest(desktopBase, "/api/cloud/sync/status", { headers: desktopAdmin });
    assert.equal(desktopStatus.status, 200);
    assert.equal(desktopStatus.json.status.paired, true);
    assert.equal(JSON.stringify(desktopStatus.json).includes("anc_dev_"), false);
    const deskAssistant = await rawRequest(desktopBase, "/api/assistant", { headers: desktopAdmin });
    assert.equal(deskAssistant.status, 200);
    assert.equal(deskAssistant.json.profile.name, "Ancilla Cloud Operational");
    assert.ok(
      (deskAssistant.json.goals as Array<{ text: string }>).some((g) => g.text === "Verify Desktop HTTP Sync"),
      "Desktop must receive authoritative Cloud goals on pair sync",
    );

    // 4. Write a local offline Desktop conversation turn AND queue an explicit offline turn, then sync via /api/cloud/sync/now
    const localAt = Date.now() + 100;
    const deskStore = (desktopServer as any).assistantFor(true).store as MemoryStore;
    deskStore.write(() => {
      deskStore.run(
        "INSERT INTO conversations (id, title, project, muse_session, started_at, updated_at, turns) VALUES ('cv_desk_local', 'Offline Local Turn', NULL, NULL, ?, ?, 1)",
        [localAt, localAt],
      );
      deskStore.run(
        "INSERT INTO utterances (conversation_id, turn, role, source, text, heard, interrupted, at) VALUES ('cv_desk_local', 1, 'user', 'text', 'Remember my laptop hostname is aleff-thinkpad', NULL, 0, ?)",
        [localAt],
      );
      const uId = Number(deskStore.get("SELECT last_insert_rowid() AS id")?.id ?? 0);
      deskStore.run(
        "INSERT INTO utterance_sync (utterance_id, original_utterance_id, conversation_id, role, client_turn_id, device_id, server_seq, origin_at, deleted_at) VALUES (?, ?, 'cv_desk_local', 'user', NULL, NULL, ?, ?, NULL)",
        [uId, uId, deskStore.nextCompanionSeq(), localAt],
      );
      deskStore.run(
        "INSERT INTO utterances (conversation_id, turn, role, source, text, heard, interrupted, at) VALUES ('cv_desk_local', 1, 'assistant', 'text', 'Saved aleff-thinkpad locally while offline.', NULL, 0, ?)",
        [localAt + 10],
      );
      const aId = Number(deskStore.get("SELECT last_insert_rowid() AS id")?.id ?? 0);
      deskStore.run(
        "INSERT INTO utterance_sync (utterance_id, original_utterance_id, conversation_id, role, client_turn_id, device_id, server_seq, origin_at, deleted_at) VALUES (?, ?, 'cv_desk_local', 'assistant', NULL, NULL, ?, ?, NULL)",
        [aId, aId, deskStore.nextCompanionSeq(), localAt + 10],
      );
    });

    const queueRes = await rawRequest(desktopBase, "/api/cloud/sync/queue", {
      method: "POST",
      headers: desktopAdmin,
      body: JSON.stringify({
        conversationId: "cv_desk_queued",
        clientTurnId: "desk_http_q_1",
        originAt: localAt + 50,
        userText: "Queued offline note via HTTP route",
        assistantText: "Queued ack.",
      }),
    });
    assert.equal(queueRes.status, 200);
    assert.equal(queueRes.json.outboxCount, 1);

    const syncNowRes = await rawRequest(desktopBase, "/api/cloud/sync/now", {
      method: "POST",
      headers: desktopAdmin,
      body: "{}",
    });
    assert.equal(syncNowRes.status, 200);
    assert.equal(syncNowRes.json.result.pushed, 2, "sync/now must push both auto-captured local turn and explicitly queued turn");
    assert.equal(syncNowRes.json.status.outboxCount, 0);

    // Local turn must NOT be duplicated when Cloud echoes it back!
    const localRowsAfterEcho = deskStore.all("SELECT id FROM utterances WHERE conversation_id = 'cv_desk_local'");
    assert.equal(localRowsAfterEcho.length, 2, "auto-captured local turn must deduplicate on Cloud echo without duplicating rows");

    // Cloud received BOTH turns
    const cloudSyncCheck = await rawRequest(cloudBase, "/api/companion/sync?sinceSeq=0", { headers: cloudAdmin });
    assert.equal(cloudSyncCheck.status, 200);
    const cloudUtts = cloudSyncCheck.json.utterances as Array<{ conversationId: string }>;
    assert.equal(cloudUtts.filter((u) => u.conversationId === "cv_desk_local").length, 2);
    assert.equal(cloudUtts.filter((u) => u.conversationId === "cv_desk_queued").length, 2);

    // 5. Config update + unpair cleanly revokes device on Cloud
    const patchCfg = await rawRequest(desktopBase, "/api/cloud/sync/config", {
      method: "PATCH",
      headers: desktopAdmin,
      body: JSON.stringify({ autoSync: true, intervalMs: 15_000 }),
    });
    assert.equal(patchCfg.status, 200);
    assert.equal(patchCfg.json.status.autoSync, true);
    assert.equal(patchCfg.json.status.intervalMs, 15_000);

    const unpairRes = await rawRequest(desktopBase, "/api/cloud/sync", {
      method: "DELETE",
      headers: desktopAdmin,
    });
    assert.equal(unpairRes.status, 200);
    assert.equal(unpairRes.json.unpaired, true);
    assert.equal(unpairRes.json.remoteRevoked, true);

    // 6. Standalone CLI (`scripts/cloud/sync-desktop.mjs`) works end-to-end over HTTP with encrypted master-key-file
    const cliKeyFile = join(cliDir, "master.key");
    await writeFile(cliKeyFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    const cliPairCode = (
      await rawRequest(cloudBase, "/api/companion/pair/start", { method: "POST", headers: cloudAdmin, body: "{}" })
    ).json.pairCode as string;
    const cliScript = join(REPO_ROOT, "scripts", "cloud", "sync-desktop.mjs");

    const cliPairOut = await execFileAsync(process.execPath, [
      cliScript,
      "pair",
      "--data-dir",
      cliDir,
      "--server-url",
      cloudBase,
      "--pair-code",
      cliPairCode,
      "--name",
      "CLI Laptop",
      "--master-key-file",
      cliKeyFile,
    ]);
    assert.equal(cliPairOut.stdout.includes("anc_dev_"), false, "sync-desktop.mjs must never print deviceToken");
    const cliSecretsRaw = await readFile(join(cliDir, "cloud-sync-secrets.json"), "utf8");
    assert.equal(cliSecretsRaw.includes("anc_dev_"), false, "CLI must encrypt cloud-sync-secrets.json with --master-key-file");

    await execFileAsync(process.execPath, [
      cliScript,
      "queue",
      "--data-dir",
      cliDir,
      "--conversation",
      "cv_cli_1",
      "--user",
      "--dry-run flag question from airport",
      "--assistant",
      "--verbose noted from CLI.",
      "--client-turn-id",
      "cli_turn_1",
    ]);
    const cliSyncOut = await execFileAsync(process.execPath, [
      cliScript,
      "sync",
      "--data-dir",
      cliDir,
      "--master-key-file",
      cliKeyFile,
    ]);
    const cliSyncJson = JSON.parse(cliSyncOut.stdout) as { ok: boolean; result: { pushed: number } };
    assert.equal(cliSyncJson.ok, true);
    assert.equal(cliSyncJson.result.pushed, 1);

    const cliStatusOut = await execFileAsync(process.execPath, [
      cliScript,
      "status",
      "--data-dir",
      cliDir,
      "--master-key-file",
      cliKeyFile,
    ]);
    const cliStatusJson = JSON.parse(cliStatusOut.stdout) as { status: { paired: boolean; encryptedToken: boolean } };
    assert.equal(cliStatusJson.status.paired, true);
    assert.equal(cliStatusJson.status.encryptedToken, true);

    const cliUnpairOut = await execFileAsync(process.execPath, [
      cliScript,
      "unpair",
      "--data-dir",
      cliDir,
      "--master-key-file",
      cliKeyFile,
    ]);
    const cliUnpairJson = JSON.parse(cliUnpairOut.stdout) as { unpaired: boolean; remoteRevoked: boolean };
    assert.equal(cliUnpairJson.unpaired, true);
    assert.equal(cliUnpairJson.remoteRevoked, true);

    // 7. Cross-process coherence + real AncillaServer restart auto-sync tick
    const rebootDir = await tempDir("ancilla-desktop-reboot-");
    const rebootToken = `anc_desk_${randomBytes(20).toString("hex")}`;
    const rebootKey = randomBytes(32);
    const rebootKeyFile = join(rebootDir, "master.key");
    await writeFile(rebootKeyFile, rebootKey.toString("hex"), { mode: 0o600 });

    const { server: deskBefore, base: deskBeforeBase } = await start(new FakeConnection(), {
      dataDir: rebootDir,
      token: rebootToken,
      masterKey: rebootKey,
      cloudMode: false,
    });
    const rebootAdmin = { authorization: `Bearer ${rebootToken}`, "content-type": "application/json" };
    // Pair from external CLI while Desktop server is already running -> server immediately sees pairing without restart
    const rebootPairCode = (
      await rawRequest(cloudBase, "/api/companion/pair/start", { method: "POST", headers: cloudAdmin, body: "{}" })
    ).json.pairCode as string;
    await execFileAsync(process.execPath, [
      cliScript,
      "pair",
      "--data-dir",
      rebootDir,
      "--server-url",
      cloudBase,
      "--pair-code",
      rebootPairCode,
      "--name",
      "Reboot Laptop",
      "--master-key-file",
      rebootKeyFile,
      "--no-sync",
    ]);
    const liveStatusViaCli = await rawRequest(deskBeforeBase, "/api/cloud/sync/status", { headers: rebootAdmin });
    assert.equal(liveStatusViaCli.status, 200);
    assert.equal(liveStatusViaCli.json.status.paired, true);
    const cloudStatusWithCliPair = await rawRequest(deskBeforeBase, "/api/cloud/status", { headers: rebootAdmin });
    assert.equal(cloudStatusWithCliPair.status, 200);
    assert.equal(cloudStatusWithCliPair.json.cloudSync.paired, true);

    // Queue an offline turn, restart Desktop server, and verify startAutoSyncIfConfigured() pushes it automatically after boot!
    assert.equal(
      (
        await rawRequest(deskBeforeBase, "/api/cloud/sync/queue", {
          method: "POST",
          headers: rebootAdmin,
          body: JSON.stringify({
            conversationId: "cv_reboot_auto",
            clientTurnId: "reboot_auto_turn_1",
            originAt: Date.now() + 200,
            userText: "Auto-synced right after desktop restart",
            assistantText: "Confirmed after reboot.",
          }),
        })
      ).status,
      200,
    );
    await deskBefore.close();

    const { server: deskAfter, base: deskAfterBase } = await start(new FakeConnection(), {
      dataDir: rebootDir,
      token: rebootToken,
      masterKey: rebootKey,
      cloudMode: false,
    });
    try {
      const deadline = Date.now() + 4_000;
      let drained = false;
      while (Date.now() < deadline) {
        const st = await rawRequest(deskAfterBase, "/api/cloud/sync/status", { headers: rebootAdmin });
        if (st.status === 200 && st.json.status.outboxCount === 0 && st.json.status.lastSyncedAt !== null) {
          drained = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(drained, true, "startAutoSyncIfConfigured() must automatically run a background sync tick after server restart");
      const cloudCheckReboot = await rawRequest(cloudBase, "/api/companion/sync?sinceSeq=0", { headers: cloudAdmin });
      assert.ok(
        (cloudCheckReboot.json.utterances as Array<{ conversationId: string }>).some((u) => u.conversationId === "cv_reboot_auto"),
        "Cloud must receive turn automatically pushed by restarted Desktop server",
      );
    } finally {
      await deskAfter.close();
    }
  });

  it("handles abandoned user-only turns across >500 rows, missing utterance_sync rows, server switches, and syncNow/unpair races", async () => {
    const dir = await tempDir("ancilla-sync-edge-");

    // 1. Abandoned user-only turn at id 1 + 260 completed turns (520 rows > 500 LIMIT) + missing utterance_sync row
    const st = MemoryStore.open(join(dir, "capture-edge.db"));
    const client = new CloudSyncClient(st);
    client.initializeLocalTurnWatermark();
    st.write(() => {
      st.run(
        "INSERT INTO conversations (id, title, project, muse_session, started_at, updated_at, turns) VALUES ('cv_edge', 'Edge', NULL, NULL, 1000, 1000, 261)",
      );
      // Abandoned user-only turn at id 1
      st.run(
        "INSERT INTO utterances (conversation_id, turn, role, source, text, heard, interrupted, at) VALUES ('cv_edge', 1, 'user', 'text', 'abandoned user turn', NULL, 0, 1000)",
      );
      let uid = Number(st.get("SELECT last_insert_rowid() AS id")?.id ?? 0);
      st.run(
        "INSERT INTO utterance_sync (utterance_id, original_utterance_id, conversation_id, role, client_turn_id, device_id, server_seq, origin_at, deleted_at) VALUES (?, ?, 'cv_edge', 'user', NULL, NULL, ?, 1000, NULL)",
        [uid, uid, st.nextCompanionSeq()],
      );
      // Turn 2 intentionally has NO utterance_sync rows (simulates legacy/direct insert)
      st.run(
        "INSERT INTO utterances (conversation_id, turn, role, source, text, heard, interrupted, at) VALUES ('cv_edge', 2, 'user', 'text', 'no sync row user', NULL, 0, 1002)",
      );
      st.run(
        "INSERT INTO utterances (conversation_id, turn, role, source, text, heard, interrupted, at) VALUES ('cv_edge', 2, 'assistant', 'text', 'no sync row assistant', NULL, 0, 1002)",
      );
      // Turns 3..261 (259 turns = 518 utterances -> total 521 utterances > 500 page size!)
      for (let t = 3; t <= 261; t += 1) {
        st.run(
          "INSERT INTO utterances (conversation_id, turn, role, source, text, heard, interrupted, at) VALUES ('cv_edge', ?, 'user', 'text', ?, NULL, 0, ?)",
          [t, `user-${t}`, 1000 + t],
        );
        uid = Number(st.get("SELECT last_insert_rowid() AS id")?.id ?? 0);
        st.run(
          "INSERT INTO utterance_sync (utterance_id, original_utterance_id, conversation_id, role, client_turn_id, device_id, server_seq, origin_at, deleted_at) VALUES (?, ?, 'cv_edge', 'user', NULL, NULL, ?, ?, NULL)",
          [uid, uid, st.nextCompanionSeq(), 1000 + t],
        );
        st.run(
          "INSERT INTO utterances (conversation_id, turn, role, source, text, heard, interrupted, at) VALUES ('cv_edge', ?, 'assistant', 'text', ?, NULL, 0, ?)",
          [t, `asst-${t}`, 1000 + t],
        );
        uid = Number(st.get("SELECT last_insert_rowid() AS id")?.id ?? 0);
        st.run(
          "INSERT INTO utterance_sync (utterance_id, original_utterance_id, conversation_id, role, client_turn_id, device_id, server_seq, origin_at, deleted_at) VALUES (?, ?, 'cv_edge', 'assistant', NULL, NULL, ?, ?, NULL)",
          [uid, uid, st.nextCompanionSeq(), 1000 + t],
        );
      }
    });

    const firstCaptured = client.captureNewLocalTurns();
    assert.equal(firstCaptured, 260, "must capture all 260 completed turns past an abandoned turn and 500-row boundary");
    assert.equal(client.getOutbox().length, 260);
    // Re-running captureNewLocalTurns must NOT recapture turn 2 (missing utterance_sync must have been inserted!)
    assert.equal(client.captureNewLocalTurns(), 0);
    const turn2SyncRows = st.all("SELECT client_turn_id FROM utterance_sync WHERE conversation_id = 'cv_edge' AND client_turn_id GLOB 'dt_local_cv_edge_2_*'");
    assert.equal(turn2SyncRows.length, 2, "missing utterance_sync rows must be created with deterministic client_turn_id");

    // Adding a brand-new turn 262 behind the still-abandoned turn 1 MUST still be captured!
    st.write(() => {
      st.run("INSERT INTO utterances (conversation_id, turn, role, source, text, heard, interrupted, at) VALUES ('cv_edge', 262, 'user', 'text', 'late user', NULL, 0, 2000)");
      st.run("INSERT INTO utterances (conversation_id, turn, role, source, text, heard, interrupted, at) VALUES ('cv_edge', 262, 'assistant', 'text', 'late asst', NULL, 0, 2001)");
    });
    assert.equal(client.captureNewLocalTurns(), 1, "subsequent turns behind an abandoned user-only turn must never starve");
    st.close();

    // 2. Switching Cloud serverId resets cursors; re-pairing same serverId preserves cursors; concurrent syncNow vs unpair/updateConfig never clobbers!
    const stMgr = MemoryStore.open(join(dir, "mgr-edge.db"));
    let activeServer = "srv_alpha";
    let failPullOnce = false;
    let holdPull = false;
    let releasePull: (() => void) | null = null;
    let onPullStarted: (() => void) | null = null;
    const seenPullSeqs: Array<{ server: string; sinceSeq: number }> = [];

    const emptyDelta = (seq: number) => ({
      serverSeq: seq,
      nextSessionCursor: 0,
      hasMore: false,
      wipeBefore: 0,
      wipeConversationsBefore: 0,
      profile: stMgr.getProfile(),
      memoryItems: [],
      deletedMemoryIds: [],
      memoryTombstones: [],
      tombstoneKey: null,
      userModelBlocks: [],
      goals: [],
      conversations: [],
      utterances: [],
      sessions: [],
      sessionEvents: [],
      deletedSessions: [],
      pendingApprovals: [],
      pendingTaskApprovals: [],
      sessionApprovals: [],
      pendingConnectorApprovals: [],
      pendingConnectorProposals: [],
    });

    const mgr = new CloudSyncManager({
      dataDir: dir,
      store: () => stMgr,
      masterKey: randomBytes(32),
      transport: {
        pairComplete: async () => ({
          deviceId: `dev_${activeServer}`,
          deviceToken: `anc_dev_${activeServer}_1234567890`,
          serverId: activeServer,
        }),
        pushTurns: async () => ({ ok: true, serverSeq: 1, committed: [] }),
        pullSync: async (_u, _t, params) => {
          seenPullSeqs.push({ server: activeServer, sinceSeq: params.sinceSeq });
          if (failPullOnce) {
            failPullOnce = false;
            throw new Error("simulated transient 502");
          }
          if (holdPull) {
            holdPull = false;
            onPullStarted?.();
            await new Promise<void>((r) => {
              releasePull = r;
            });
          }
          return emptyDelta(activeServer === "srv_alpha" ? 500 : 12);
        },
      },
    });

    // Pair with srv_alpha -> advances cursor to 500
    await mgr.pair({ serverUrl: "https://alpha.ts.net", pairCode: "111", autoSync: false, syncNow: true });
    assert.equal(mgr.status().cursor.serverSeq, 500);

    // Re-pair to SAME serverId (token rotation) -> preserves cursor 500!
    await mgr.pair({ serverUrl: "https://alpha.ts.net", pairCode: "112", autoSync: false, syncNow: true });
    assert.equal(seenPullSeqs[1]?.sinceSeq, 500, "re-pairing to same serverId must preserve sync cursor");

    // Unpair & pair to DIFFERENT serverId (srv_beta) -> resets cursor to 0!
    await mgr.unpair({ revokeRemote: false });
    activeServer = "srv_beta";
    await mgr.pair({ serverUrl: "https://beta.ts.net", pairCode: "222", autoSync: false, syncNow: true });
    assert.equal(seenPullSeqs[2]?.sinceSeq, 0, "switching to a different Cloud serverId must reset sinceSeq to 0");
    assert.equal(mgr.status().cursor.serverSeq, 12);

    // Concurrent syncNow() vs updateConfig() must NOT revert updateConfig()
    holdPull = true;
    const pullReached1 = new Promise<void>((r) => {
      onPullStarted = r;
    });
    const inFlight1 = mgr.syncNow();
    await pullReached1;
    mgr.updateConfig({ autoSync: true, intervalMs: 60_000 });
    releasePull!();
    await inFlight1;
    assert.equal(mgr.status().autoSync, true, "syncNow() completion must not clobber concurrent updateConfig()");
    assert.equal(mgr.status().intervalMs, 60_000, "syncNow() completion must preserve updated intervalMs");

    // Concurrent syncNow() vs unpair() must NOT resurrect cloud-sync.json
    holdPull = true;
    const pullReached2 = new Promise<void>((r) => {
      onPullStarted = r;
    });
    const inFlight2 = mgr.syncNow();
    await pullReached2;
    await mgr.unpair({ revokeRemote: false });
    assert.equal(existsSync(join(dir, "cloud-sync.json")), false);
    releasePull!();
    await inFlight2;
    assert.equal(existsSync(join(dir, "cloud-sync.json")), false, "in-flight syncNow() must never resurrect cloud-sync.json after unpair()");
    assert.equal(mgr.status().paired, false);

    // Failed initial syncNow() inside pair({ autoSync: true }) still leaves device paired with autoSync armed
    failPullOnce = true;
    await assert.rejects(
      () => mgr.pair({ serverUrl: "https://beta.ts.net", pairCode: "333", autoSync: true, intervalMs: 10_000, syncNow: true }),
      /simulated transient 502/,
    );
    assert.equal(mgr.status().paired, true);
    assert.equal(mgr.status().autoSync, true);
    assert.equal((mgr as unknown as { loopActive: boolean }).loopActive, true, "autoSync loop must stay armed even when initial sync fails");

    mgr.close();
    stMgr.close();
  });
});
