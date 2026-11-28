import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { WebSocket } from "ws";
import { FakeHost as ExecutiveFakeHost } from "../src/assistant/eval/fakeHost.js";
import { EventIngestor } from "../src/assistant/ingest.js";
import { migrate } from "../src/assistant/schema.js";
import { AssistantService } from "../src/assistant/service.js";
import { MemoryStore } from "../src/assistant/store.js";
import { digest } from "../src/assistant/text.js";
import { computeApprovalHash } from "../src/security/capabilityGuard.js";
import { ConversationStore } from "../src/voice/conversations.js";
import type { SherpaEngineSet } from "../src/voice/engines/index.js";
import { PROTOCOL_VERSION } from "../src/voice/protocol.js";
import { systemScheduler } from "../src/voice/scheduler.js";
import { VoiceService, VoiceUnavailableError } from "../src/voice/service.js";
import { VoiceSession } from "../src/voice/session.js";
import { FakeAsr, FakeTts, FakeVad, ScriptedBrain } from "../src/voice/testing.js";
import { VOICE_SOCKET_PATH, VoiceSocketServer } from "../src/voice/ws.js";
import { FakeConnection, get, rawRequest, send, sseEvents, start } from "./harness.js";

const dirs: string[] = [];
after(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true }).catch(() => undefined);
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function pairDevice(base: string, name = "Pixel Test"): Promise<{ deviceId: string; deviceToken: string }> {
  const s = await send(base, "/api/companion/pair/start", {});
  assert.equal(s.status, 200);
  const c = await send(base, "/api/companion/pair/complete", { pairCode: s.json.pairCode, name, platform: "android" });
  assert.equal(c.status, 200);
  return { deviceId: c.json.deviceId as string, deviceToken: c.json.deviceToken as string };
}

describe("Companion v10 schema backfill, bidirectional sync, idempotency, and erasure anti-resurrection", () => {
  it("binds offline memory and mirrored history to the conversation when a phone changes projects", async () => {
    const transport = new FakeConnection();
    transport.replies.set("session/start", { session: { sessionId: "atlas-thread" } });
    const { server, base } = await start(transport, { dataDir: await tempDir("ancilla-offline-scope-") });
    const atlas = await tempDir("ancilla-atlas-");
    assert.equal((await send(base, "/api/sessions", { cwd: atlas })).status, 200);
    assert.equal((await send(base, "/api/assistant/profile", { enabled: true }, "PATCH")).status, 200);
    const { deviceId, deviceToken } = await pairDevice(base);
    const sync = async (clientTurnId: string, userText: string, project: string | null, museSessionId?: string) => {
      const r = await rawRequest(base, "/api/companion/sync/turns", { method: "POST",
        headers: { authorization: `Bearer ${deviceToken}`, "content-type": "application/json" },
        body: JSON.stringify({ deviceId, turns: [{ clientTurnId, conversationId: "general-offline", project, museSessionId,
          parentServerSeq: 0, originAt: Date.now(), userText, assistantText: "", interrupted: false }] }) });
      assert.equal(r.status, 200, r.text);
    };
    await sync("first", "Tell me about paper sizes.", null);
    await sync("second", "Remember that in this project the paper is coralstripe.", atlas, "atlas-thread");
    const assistant = server["assistantFor"](false)!;
    const conv = new ConversationStore(assistant.store).get("general-offline");
    assert.equal(conv?.project, null);
    assert.equal(new ConversationStore(assistant.store).museSession("general-offline"), null);
    const memories = (await get(base, "/api/assistant/memories?q=coralstripe")).items;
    assert.ok(memories.length > 0);
    assert.ok(memories.every((m: { scope: {kind: string; key: string} }) => m.scope.kind === "thread" && m.scope.key === "general-offline"));
    assert.equal(assistant.store.get("SELECT scope_kind FROM episodic_events WHERE summary LIKE '%coralstripe%'")?.scope_kind, "thread");
    assert.ok(!JSON.stringify(server["store"].listSessionEvents("atlas-thread")).includes("coralstripe"));
  });

  it("backfills pre-existing v9 utterances on upgrade to v10", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    assert.equal(migrate(db, 9), 9);
    db.exec("INSERT INTO conversations (id, title, project, started_at, updated_at, turns) VALUES ('cv_old', 'Old', NULL, 100, 100, 1)");
    db.exec("INSERT INTO utterances (conversation_id, turn, role, source, text, heard, interrupted, at) VALUES ('cv_old', 1, 'user', 'voice', 'hello old', NULL, 0, 100)");
    assert.equal(migrate(db, 10), 10);
    const syncRow = db.prepare("SELECT * FROM utterance_sync WHERE conversation_id = 'cv_old'").get() as Record<string, unknown>;
    assert.equal(syncRow.original_utterance_id, 1);
    assert.equal(syncRow.server_seq, 1);
    const seqMeta = db.prepare("SELECT value FROM assistant_meta WHERE key = 'companion_seq'").get() as { value: string };
    assert.equal(seqMeta.value, "1");
    db.close();
  });

  it("commits offline turns idempotently, prevents double-ingestion, respects wipe_before and erase tombstones, and mirrors muse_session", async () => {
    const dir = await tempDir("ancilla-companion-sync-");
    const conn = new FakeConnection();
    conn.replies.set("session/start", { session: { sessionId: "s_mirror" } });
    const { server, base } = await start(conn, { dataDir: dir, mdns: false, companionTls: false });

    const projDir = await tempDir("ancilla-companion-proj-");
    assert.equal((await send(base, "/api/assistant/profile", { enabled: true, policy: { allowProjectWrites: true } }, "PATCH")).status, 200);
    assert.equal((await send(base, "/api/sessions", { cwd: projDir })).status, 200);

    const { deviceId, deviceToken } = await pairDevice(base, "Galaxy A55");
    const authHeaders = { authorization: `Bearer ${deviceToken}`, "content-type": "application/json" };

    // Initial delta pull
    const pull0 = await rawRequest(base, "/api/companion/sync?sinceSeq=0&sessionCursor=0", {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(pull0.status, 200);
    const seq0 = pull0.json.serverSeq as number;
    assert.equal(pull0.json.profile.enabled, true);

    // Mismatched deviceId query is forbidden
    const mismatchPull = await rawRequest(base, "/api/companion/sync?deviceId=dev_other", {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(mismatchPull.status, 403);

    const originAt = Date.now() + 50;
    const turnPayload = {
      deviceId,
      turns: [
        {
          clientTurnId: "ct_1",
          conversationId: "cv_shared_1",
          project: projDir,
          museSessionId: "s_mirror",
          parentServerSeq: seq0,
          originAt,
          userText: "Remember that the staging database runs on port 5439",
          assistantText: "Got it, I will keep in mind the staging database runs on port 5439 and extra unspoken tail.",
          heard: "Got it, I will keep in mind the staging database runs on port 5439",
          interrupted: true,
        },
      ],
    };

    // First commit
    const commit1 = await rawRequest(base, "/api/companion/sync/turns", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(turnPayload),
    });
    assert.equal(commit1.status, 200);
    assert.equal(commit1.json.committed.length, 1);
    assert.equal(commit1.json.committed[0].deduplicated, false);
    const seq1 = commit1.json.serverSeq as number;
    assert.ok(seq1 > seq0);

    // Duplicate retry with identical (deviceId, clientTurnId) is strictly deduplicated
    const commit2 = await rawRequest(base, "/api/companion/sync/turns", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(turnPayload),
    });
    assert.equal(commit2.status, 200);
    assert.equal(commit2.json.committed[0].deduplicated, true);
    assert.deepEqual(commit2.json.committed[0].turnNumbers, commit1.json.committed[0].turnNumbers);

    // Verify utterances are not duplicated and muse_session received exactly one mirrored pair
    const pull1 = await rawRequest(base, `/api/companion/sync?sinceSeq=${seq0}&sessionCursor=0`, {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(pull1.status, 200);
    assert.equal(pull1.json.utterances.length, 2);
    assert.equal(pull1.json.utterances[0].role, "user");
    assert.equal(pull1.json.utterances[1].role, "assistant");
    assert.equal(pull1.json.utterances[1].interrupted, 1);
    assert.equal(
      pull1.json.utterances[1].heard,
      "Got it, I will keep in mind the staging database runs on port 5439",
    );
    assert.ok(pull1.json.memoryItems.some((m: { text: string }) => m.text.includes("5439")));
    const mirroredEvents = pull1.json.sessionEvents.filter((e: { sessionId: string }) => e.sessionId === "s_mirror");
    assert.equal(mirroredEvents.length, 2, "mirrored user + assistant items once without duplication");

    // Verify EventIngestor.ingestPending() does not double-ingest the committed utterances or mirrored events
    const assistant = (server as any).assistantFor(false) as AssistantService;
    const epCountBefore = assistant.store.all("SELECT id FROM episodic_events").length;
    const ingestRes = assistant.eventIngestor.ingestPending(50);
    const epCountAfter = assistant.store.all("SELECT id FROM episodic_events").length;
    assert.equal(epCountAfter, epCountBefore, "utterances committed by sync are not duplicated in episodic_events");
    assert.equal(ingestRes.capturedMemories, 0, "no duplicate memories captured on ingestPending");

    // Erase the captured memory and ensure memory tombstone + deleted item delta sync cleanly and prevent resurrection
    const memItem = pull1.json.memoryItems.find((m: { text: string }) => m.text.includes("5439"));
    assert.ok(memItem);
    const erased = assistant.store.forget([memItem.id]);
    assert.deepEqual(erased, [memItem.id]);

    const pullAfterErase = await rawRequest(base, `/api/companion/sync?sinceSeq=${seq1}`, {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(pullAfterErase.status, 200);
    assert.ok(pullAfterErase.json.memoryItems.some((m: { id: string; status: string }) => m.id === memItem.id && m.status === "deleted"));
    assert.ok(pullAfterErase.json.memoryTombstones.length >= 1);
    assert.ok(Array.isArray(pullAfterErase.json.deletedMemoryIds) && pullAfterErase.json.deletedMemoryIds.includes(memItem.id));
    const tombstoneKey = pullAfterErase.json.tombstoneKey as string;
    assert.ok(typeof tombstoneKey === "string" && tombstoneKey.length >= 16);
    const serverSalt = assistant.store.getMeta("salt");
    assert.notEqual(tombstoneKey, serverSalt, "companion tombstoneKey must never leak MemoryStore private salt");
    const expectedCompanionFp = createHmac("sha256", tombstoneKey)
      .update(`${memItem.scope.kind}:${memItem.scope.key}\u0000${digest(memItem.text)}`)
      .digest("hex")
      .slice(0, 32);
    assert.ok(pullAfterErase.json.memoryTombstones.includes(expectedCompanionFp), "incremental sync includes companion-keyed tombstone");

    // Full sinceSeq=0 sync after erase still propagates deletedMemoryIds and companion-verifiable memoryTombstones
    const pullAfterEraseZero = await rawRequest(base, "/api/companion/sync?sinceSeq=0", {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(pullAfterEraseZero.status, 200);
    assert.equal(pullAfterEraseZero.json.tombstoneKey, tombstoneKey);
    assert.ok(pullAfterEraseZero.json.deletedMemoryIds.includes(memItem.id));
    assert.ok(pullAfterEraseZero.json.memoryTombstones.includes(expectedCompanionFp));

    // Attempting to re-ingest the erased turn or commit a new turn with the erased memory from before erasure cannot resurrect it
    const reIngest = assistant.eventIngestor.ingestTurnEvent({
      stream: "assistant:utterances",
      sourceKey: `utterance:${pull1.json.utterances[0].id}`,
      role: "user",
      text: turnPayload.turns[0].userText,
      occurredAt: originAt,
      conversationId: "cv_shared_1",
    });
    assert.equal(reIngest.eventId, null, "source tombstone blocks resurrection");

    // Memory-only wipe preserves paired_devices so deviceToken still authenticates and sees wipeBefore
    assistant.store.wipe();
    const pullAfterMemWipe = await rawRequest(base, "/api/companion/sync?sinceSeq=0", {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(pullAfterMemWipe.status, 200, "device remains authenticated after memory wipe");
    assert.ok(pullAfterMemWipe.json.wipeBefore > 0);
    assert.equal(pullAfterMemWipe.json.memoryItems.length, 0);

    // Pre-wipe offline turn cannot create memories
    const preWipeTurn = await rawRequest(base, "/api/companion/sync/turns", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        deviceId,
        turns: [
          {
            clientTurnId: "ct_prewipe",
            conversationId: "cv_shared_1",
            parentServerSeq: pullAfterMemWipe.json.serverSeq,
            originAt: pullAfterMemWipe.json.wipeBefore - 5000,
            userText: "Remember that old secret port 9999",
            assistantText: "Ok",
            interrupted: false,
          },
        ],
      }),
    });
    assert.equal(preWipeTurn.status, 200);
    assert.equal(assistant.store.list().total, 0, "pre-wipe offline turn does not resurrect memories");

    // Deleting a conversation produces deletedAt tombstones and refuses resurrection
    const convStore = new ConversationStore(assistant.store);
    assert.equal(convStore.remove("cv_shared_1"), true);
    const pullAfterDel = await rawRequest(base, `/api/companion/sync?sinceSeq=${pullAfterMemWipe.json.serverSeq}`, {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(pullAfterDel.status, 200);
    assert.ok(pullAfterDel.json.utterances.some((u: { conversationId: string; deletedAt: number | null }) => u.conversationId === "cv_shared_1" && u.deletedAt !== null));

    const resurrectConv = await rawRequest(base, "/api/companion/sync/turns", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        deviceId,
        turns: [
          {
            clientTurnId: "ct_after_del",
            conversationId: "cv_shared_1",
            parentServerSeq: pullAfterDel.json.serverSeq,
            originAt: Date.now(),
            userText: "Trying to write into deleted thread",
            assistantText: "Should be skipped",
            interrupted: false,
          },
        ],
      }),
    });
    assert.equal(resurrectConv.status, 200);
    assert.equal(resurrectConv.json.committed[0].skipped, "deleted_or_wiped");
    assert.equal(convStore.exists("cv_shared_1"), false);
  });

  it("blocks +30s clock-skewed turns from resurrecting forgotten or wiped memories and rejects invalid deviceId or empty turns with 400", async () => {
    const dir = await tempDir("ancilla-companion-skew-");
    const conn = new FakeConnection();
    const { server, base } = await start(conn, { dataDir: dir, mdns: false, companionTls: false });
    const projDir = await tempDir("ancilla-companion-skew-proj-");
    assert.equal((await send(base, "/api/assistant/profile", { enabled: true }, "PATCH")).status, 200);
    const { deviceId, deviceToken } = await pairDevice(base, "Skewed Phone");
    const authHeaders = { authorization: `Bearer ${deviceToken}`, "content-type": "application/json" };

    // Non-paired deviceId returns 400 (not 500 SQLite FK error) on both sync/turns and conversations/:id/turns
    const badSyncDevice = await send(base, "/api/companion/sync/turns", {
      deviceId: "desktop_unpaired",
      turns: [
        {
          clientTurnId: "ct_bad_dev",
          conversationId: "cv_bad_dev",
          parentServerSeq: 0,
          originAt: Date.now(),
          userText: "Hello",
          assistantText: "Hi",
          interrupted: false,
        },
      ],
    });
    assert.equal(badSyncDevice.status, 400);

    const badConnTurnDevice = await send(base, "/api/companion/conversations/cv_bad_dev/turns", {
      deviceId: "desktop_unpaired",
      text: "Hello",
      createIfMissing: true,
    });
    assert.equal(badConnTurnDevice.status, 400);

    // Empty turn (no userText, no assistantText, interrupted: false) returns 400
    const emptyTurn = await rawRequest(base, "/api/companion/sync/turns", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        deviceId,
        turns: [
          {
            clientTurnId: "ct_empty",
            conversationId: "cv_skew",
            parentServerSeq: 0,
            originAt: Date.now(),
            userText: "   ",
            assistantText: "\n",
            interrupted: false,
          },
        ],
      }),
    });
    assert.equal(emptyTurn.status, 400);

    // Commit turn with +30s future-skewed originAt
    const commit1 = await rawRequest(base, "/api/companion/sync/turns", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        deviceId,
        turns: [
          {
            clientTurnId: "ct_skew_1",
            conversationId: "cv_skew",
            project: projDir,
            parentServerSeq: 0,
            originAt: Date.now() + 30_000,
            userText: "Remember that the emergency vault code is cobalt-7741",
            assistantText: "Saved.",
            interrupted: false,
          },
        ],
      }),
    });
    assert.equal(commit1.status, 200);

    const assistant = (server as any).assistantFor(false) as AssistantService;
    const created = assistant.store.list({ status: "active" }).items.find((m) => m.text.includes("cobalt-7741"));
    assert.ok(created, "initial skewed turn should capture memory");
    const erased = assistant.store.forget([created.id]);
    assert.deepEqual(erased, [created.id]);

    // Wait a brief moment so serverNow > tombstone.created_at, then commit new clientTurnId with +30s skewed originAt
    await new Promise((r) => setTimeout(r, 15));
    const commit2 = await rawRequest(base, "/api/companion/sync/turns", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        deviceId,
        turns: [
          {
            clientTurnId: "ct_skew_2",
            conversationId: "cv_skew",
            project: projDir,
            parentServerSeq: 0,
            originAt: Date.now() + 30_000,
            userText: "Remember that the emergency vault code is cobalt-7741",
            assistantText: "Saved again.",
            interrupted: false,
          },
        ],
      }),
    });
    assert.equal(commit2.status, 200);
    const activeAfterForget = assistant.store.list({ status: "active" }).items.filter((m) => m.text.includes("cobalt-7741"));
    assert.equal(activeAfterForget.length, 0, "+30s future-skewed originAt must not resurrect forgotten memory");

    // Also verify +30s future-skewed originAt right after wipe() cannot bypass wipe_before
    assistant.store.wipe();
    await new Promise((r) => setTimeout(r, 15));
    const commitAfterWipe = await rawRequest(base, "/api/companion/sync/turns", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        deviceId,
        turns: [
          {
            clientTurnId: "ct_skew_wipe",
            conversationId: "cv_skew",
            project: projDir,
            parentServerSeq: 0,
            originAt: Date.now() + 30_000,
            userText: "Remember that the secondary vault code is amber-9912",
            assistantText: "Ok",
            interrupted: false,
          },
          {
            clientTurnId: "ct_skew_wipe_implicit",
            conversationId: "cv_skew",
            project: projDir,
            parentServerSeq: 0,
            originAt: Date.now() + 30_000,
            userText: "I work at Acme Robotics and my timezone is UTC-3",
            assistantText: "Noted.",
            interrupted: false,
          },
        ],
      }),
    });
    assert.equal(commitAfterWipe.status, 200);
    assert.equal(assistant.store.list({ status: "active" }).total, 0, "+30s skewed originAt must not bypass wipe_before");
    const pendingIngest = assistant.eventIngestor.ingestPending(50);
    assert.equal(pendingIngest.ingestedEvents, 0, "ingestPending must not resurrect post-wipe +30s skewed turns");
    assert.equal(pendingIngest.capturedMemories, 0, "ingestPending must not capture memories from post-wipe +30s skewed turns");
    assert.equal(assistant.store.list({ status: "all" }).total, 0, "no memory_items created after wipe + ingestPending");
  });

  it("blocks directly inserted future-at utterances in EventIngestor.ingestPending after wipe() on real wall-clock", async () => {
    const store = MemoryStore.open(":memory:");
    try {
      store.saveProfile({ enabled: true });
      store.remember({ text: "Pre-wipe memory" });
      store.wipe();

      await new Promise((r) => setTimeout(r, 15));

      const conv = new ConversationStore(store);
      conv.createWithId("cv_wall_skew", null, "Wall Skew");
      store.write(() => {
        store.run(
          "INSERT INTO utterances (conversation_id, turn, role, source, text, heard, interrupted, at) VALUES (?, 1, 'user', 'voice', ?, NULL, 0, ?)",
          ["cv_wall_skew", "I work at Acme Robotics and my timezone is UTC-3", Date.now() + 30_000],
        );
      });

      const res = new EventIngestor(store).ingestPending(50);
      assert.equal(res.ingestedEvents, 0, "future-at utterance must not bypass wipe_before");
      assert.equal(res.capturedMemories, 0, "future-at utterance must not capture memories after wipe");
      assert.equal(store.list({ status: "active" }).total, 0, "no active memories after wipe + ingestPending");
    } finally {
      store.close();
    }
  });
});

describe("VoiceService call handoff, connected turns, and unified remote approvals", () => {
  it("supports handoff: 'transfer' (default) and 'coexist' with per-device revocation cleanup", async () => {
    const store = MemoryStore.open(":memory:");
    store.saveProfile({ enabled: true });
    const execHost = new ExecutiveFakeHost({ t: Date.now() });
    const assistant = new AssistantService(store, { log: () => undefined, emit: () => undefined, host: execHost });
    const script = new ScriptedBrain(systemScheduler, (_msgs, call) =>
      call === 1 ? { text: "Hello.", ttftMs: 5, pieceMs: 5 } : { text: "Coexisting.", ttftMs: 5, pieceMs: 5 },
    );
    const engines: SherpaEngineSet = {
      engines: { vad: new FakeVad(), asr: new FakeAsr({}, systemScheduler), tts: new FakeTts(systemScheduler) },
      asr: {} as never,
      tts: {} as never,
      report: { runtime: true, vad: true, streaming: true, refine: true, tts: true, ready: true, missing: [] },
      dispose: async () => undefined,
    };
    const voice = new VoiceService({
      dataDir: ":memory:",
      assistant: () => assistant,
      log: () => undefined,
      museBrain: () => script,
      engineFactory: () => engines,
    });

    let sockets!: VoiceSocketServer;
    const httpServer = createServer();
    httpServer.on("upgrade", (req, sock, head) => {
      if (req.url === VOICE_SOCKET_PATH) sockets.handleUpgrade(req, sock, head);
    });
    sockets = new VoiceSocketServer(() => voice, () => undefined);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;
    const wsUrl = `ws://127.0.0.1:${port}${VOICE_SOCKET_PATH}`;

    const openClient = async (helloPayload: Record<string, unknown>) => {
      const ws = new WebSocket(wsUrl);
      const messages: any[] = [];
      const closed = new Promise<{ code: number; reason: string }>((resolve) =>
        ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") })),
      );
      await new Promise<void>((resolve) => ws.once("open", resolve));
      ws.on("message", (data, isBin) => {
        if (!isBin) messages.push(JSON.parse(data.toString("utf8")));
      });
      ws.send(JSON.stringify({ type: "hello", v: PROTOCOL_VERSION, mode: "hands-free", lang: "en", echoCancelled: true, resume: null, thread: null, ...helloPayload }));
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for ready")), 3000);
        const check = () => {
          if (messages.some((m) => m.type === "ready")) {
            clearTimeout(timer);
            resolve();
          } else {
            setTimeout(check, 10);
          }
        };
        check();
      });
      return { ws, messages, closed };
    };

    try {
      // Desktop call opens
      const desktop = await openClient({ deviceId: "desktop" });
      let desktopClosed = false;
      void desktop.closed.then(() => {
        desktopClosed = true;
      });

      // Android connects with handoff: 'coexist' -> desktop call stays alive!
      const android = await openClient({ deviceId: "dev_android_1", handoff: "coexist" });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(desktopClosed, false, "coexist keeps existing desktop call open");

      // Closing device calls closes only Android
      await voice.closeDeviceCalls("dev_android_1", "device revoked");
      const androidEnded = await android.closed;
      assert.match(androidEnded.reason, /device revoked/);
      assert.equal(desktopClosed, false, "closing Android call leaves desktop call open");

      // New client with default handoff ('transfer') takes over the desktop call
      const takeover = await openClient({});
      const desktopEnded = await desktop.closed;
      assert.match(desktopEnded.reason, /took the call over/);
      takeover.ws.send(JSON.stringify({ type: "end" }));
      await takeover.closed;
    } finally {
      sockets.close();
      await voice.close();
      assistant.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it("runs connected turns over HTTP without Sherpa engines and bridges AuthorizationHub, CapabilityGuard, and Muse approvals", async () => {
    const dir = await tempDir("ancilla-companion-approvals-");
    const conn = new FakeConnection();
    conn.replies.set("session/start", { session: { sessionId: "s_live" } });
    conn.replies.set("approval/decide", { ok: true });
    const { server, base } = await start(conn, { dataDir: dir, mdns: false, companionTls: false });
    const projDir = await tempDir("ancilla-companion-app-proj-");
    assert.equal((await send(base, "/api/assistant/profile", { enabled: true, policy: { allowProjectWrites: true } }, "PATCH")).status, 200);
    assert.equal((await send(base, "/api/sessions", { cwd: projDir })).status, 200);

    // Inject scripted brain on VoiceService via private voiceFor() deps (simulating configured LLM without local Sherpa pack)
    const voiceSvc = (server as any).voiceFor() as VoiceService;
    (voiceSvc as any).deps.museBrain = () =>
      new ScriptedBrain(systemScheduler, () => ({ text: "Running connected reply.", ttftMs: 5, pieceMs: 5 }));

    const { deviceId, deviceToken } = await pairDevice(base, "Galaxy A55");
    const authHeaders = { authorization: `Bearer ${deviceToken}`, "content-type": "application/json" };

    // 1. Connected thread turn over HTTP without Sherpa models
    const heardTurnEvents = await sseEvents(base, "companion-turn", async () => {
      const res = await rawRequest(base, "/api/companion/conversations/cv_conn_1/turns", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          clientTurnId: "ct_conn_1",
          text: "Hello from connected Android",
          source: "voice",
          project: projDir,
          createIfMissing: true,
        }),
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.deduplicated, false);
      assert.match(res.json.assistantUtterance.text, /Running connected reply/);

      // Duplicate retry returns deduplicated: true without re-running brain
      const dup = await rawRequest(base, "/api/companion/conversations/cv_conn_1/turns", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          clientTurnId: "ct_conn_1",
          text: "Hello from connected Android",
          deviceId,
        }),
      });
      assert.equal(dup.status, 200);
      assert.equal(dup.json.deduplicated, true);
    });
    assert.ok(heardTurnEvents.length >= 2);

    // 2. AuthorizationHub approval surfaced in SSE + sync and decided via /api/companion/approvals/:id/decide
    const hub = (server as any).authorizationsFor() as import("../src/assistant/launcher.js").AuthorizationHub;
    let decidedAllow: boolean | null = null;
    const approvalEvents = await sseEvents(base, "companion-approval", async () => {
      hub.request({
        id: "auth_demo_1",
        kind: "launch",
        title: "Start dev server",
        detail: "npm run dev",
        onDecide: async (allow) => {
          decidedAllow = allow;
          return { ok: true, message: allow ? "Started" : "Denied" };
        },
      });
      const syncSnap = await rawRequest(base, "/api/companion/sync", {
        headers: { authorization: `Bearer ${deviceToken}` },
      });
      assert.equal(syncSnap.status, 200);
      assert.equal(syncSnap.json.pendingApprovals[0].id, "auth_demo_1");

      const decideRes = await rawRequest(base, "/api/companion/approvals/auth_demo_1/decide", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ allow: true }),
      });
      assert.equal(decideRes.status, 200);
      assert.equal(decideRes.json.ok, true);
      assert.equal(decidedAllow, true);
    });
    assert.ok(approvalEvents.length >= 1);

    // 3. CaMeL CapabilityGuard approvalHash exposed in /api/companion/sync and verified on POST /api/assistant/tasks/:id/approve
    const assistant = (server as any).assistantFor(true) as AssistantService;
    const task = assistant.tasks.create({
      title: "Run verify",
      goal: "Verify repo",
      goalId: null,
      cwd: projDir,
      project: projDir,
      account: null,
      origin: "user",
      scheduleId: null,
      allowWrites: true,
      maxTurns: 4,
      maxMinutes: 5,
      steps: [{ title: "Step 1", prompt: "Check repo", effect: "read", verifier: null }],
    });
    const capHash = computeApprovalHash("file_write", projDir, { path: "README.md" }, ["external:web"]);
    assistant.tasks.pauseForCapabilityApproval(task.id, "step_1", capHash, "Approval required: Needs approval");

    const syncWithCap = await rawRequest(base, "/api/companion/sync", {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(syncWithCap.status, 200);
    const pendingTask = syncWithCap.json.pendingTaskApprovals.find((t: { taskId: string }) => t.taskId === task.id);
    assert.ok(pendingTask);
    assert.equal(pendingTask.approvalHash, capHash);

    const badHashRes = await rawRequest(base, `/api/assistant/tasks/${task.id}/approve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ approvalHash: "wrong_hash" }),
    });
    assert.equal(badHashRes.status, 409);

    // Companion device caller omitting approvalHash is also rejected with 409 Conflict
    const missingHashDeviceRes = await rawRequest(base, `/api/assistant/tasks/${task.id}/approve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(missingHashDeviceRes.status, 409);

    const goodHashRes = await rawRequest(base, `/api/assistant/tasks/${task.id}/approve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ approvalHash: capHash }),
    });
    assert.equal(goodHashRes.status, 200);

    // Desktop local caller omitting approvalHash remains compatible (200 OK)
    const desktopTask = assistant.tasks.create({
      title: "Desktop verify",
      goal: "Verify repo locally",
      goalId: null,
      cwd: projDir,
      project: projDir,
      account: null,
      origin: "user",
      scheduleId: null,
      allowWrites: true,
      maxTurns: 4,
      maxMinutes: 5,
      steps: [{ title: "Step 1", prompt: "Check repo", effect: "read", verifier: null }],
    });
    const desktopCapHash = computeApprovalHash("file_write", projDir, { path: "LOCAL.md" }, ["external:web"]);
    assistant.tasks.pauseForCapabilityApproval(desktopTask.id, "step_1", desktopCapHash, "Approval required: Needs approval");
    const desktopApproveOmitted = await send(base, `/api/assistant/tasks/${desktopTask.id}/approve`, {});
    assert.equal(desktopApproveOmitted.status, 200);

    // 4. Workspace Muse session approval details preserved in LiveState for /api/companion/sync and cleared on /api/approvals/decide
    conn.notify("approval/requested", {
      sessionId: "s_live",
      approvalId: "ap_muse_1",
      currentRequirementId: "req_1",
      subject: "Run shell command",
      choices: [{ choiceId: "allow_once", label: "Allow once" }],
    });
    await new Promise((r) => setTimeout(r, 20));
    const syncWithSessApp = await rawRequest(base, "/api/companion/sync", {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(syncWithSessApp.status, 200);
    assert.equal(syncWithSessApp.json.sessionApprovals.length, 1);
    assert.equal(syncWithSessApp.json.sessionApprovals[0].approvalId, "ap_muse_1");
    assert.equal(syncWithSessApp.json.sessionApprovals[0].requirementId, "req_1");

    const museDecide = await rawRequest(base, "/api/approvals/decide", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        sessionId: "s_live",
        approvalId: "ap_muse_1",
        requirementId: "req_1",
        choiceId: "allow_once",
      }),
    });
    assert.equal(museDecide.status, 200);
    conn.notify("approval/resolved", { sessionId: "s_live", approvalId: "ap_muse_1" });
    await new Promise((r) => setTimeout(r, 20));

    const syncAfterMuseDecide = await rawRequest(base, "/api/companion/sync", {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(syncAfterMuseDecide.json.sessionApprovals.length, 0);
  });

  it("binds authenticated deviceId on /api/voice/ws so omitted hello.deviceId still closes on revoke and spoofed deviceId cannot close coexist calls", async () => {
    const dir = await tempDir("ancilla-companion-ws-bind-");
    const conn = new FakeConnection();
    const { server, base } = await start(conn, { dataDir: dir, mdns: false, companionTls: false });
    assert.equal((await send(base, "/api/assistant/profile", { enabled: true }, "PATCH")).status, 200);

    const voiceSvc = (server as any).voiceFor() as VoiceService;
    const engines: SherpaEngineSet = {
      engines: { vad: new FakeVad(), asr: new FakeAsr({}, systemScheduler), tts: new FakeTts(systemScheduler) },
      asr: {} as never,
      tts: {} as never,
      report: { runtime: true, vad: true, streaming: true, refine: true, tts: true, ready: true, missing: [] },
      dispose: async () => undefined,
    };
    (voiceSvc as any).deps.engineFactory = () => engines;
    (voiceSvc as any).deps.museBrain = () =>
      new ScriptedBrain(systemScheduler, () => ({ text: "Bound call reply.", ttftMs: 5, pieceMs: 5 }));

    const devA = await pairDevice(base, "Phone A");
    const devB = await pairDevice(base, "Phone B");
    const wsUrl = `${base.replace(/^http/, "ws")}${VOICE_SOCKET_PATH}`;

    const openAuthedWs = async (token: string, helloExtra: Record<string, unknown>) => {
      const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${token}` } });
      const messages: any[] = [];
      let isClosed = false;
      const closed = new Promise<{ code: number; reason: string }>((resolve) =>
        ws.once("close", (code, reason) => {
          isClosed = true;
          resolve({ code, reason: reason.toString("utf8") });
        }),
      );
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      ws.on("message", (data, isBin) => {
        if (!isBin) messages.push(JSON.parse(data.toString("utf8")));
      });
      ws.send(
        JSON.stringify({
          type: "hello",
          v: PROTOCOL_VERSION,
          mode: "hands-free",
          lang: "en",
          echoCancelled: true,
          resume: null,
          thread: null,
          ...helloExtra,
        }),
      );
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for ready")), 3000);
        const check = () => {
          if (messages.some((m) => m.type === "ready")) {
            clearTimeout(timer);
            resolve();
          } else {
            setTimeout(check, 10);
          }
        };
        check();
      });
      return { ws, messages, closed, isClosed: () => isClosed };
    };

    const callB = await openAuthedWs(devB.deviceToken, { deviceId: devB.deviceId, handoff: "coexist" });
    // Device A spoofs devB.deviceId in hello under coexist -> must NOT close Device B
    const callASpoof = await openAuthedWs(devA.deviceToken, { deviceId: devB.deviceId, handoff: "coexist" });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(callB.isClosed(), false, "spoofed hello.deviceId must not close Device B in coexist mode");

    // Device A reconnects omitting hello.deviceId -> server still binds devA.deviceId, closing only callASpoof
    const callAOmitted = await openAuthedWs(devA.deviceToken, { handoff: "coexist" });
    const spoofClosed = await callASpoof.closed;
    assert.match(spoofClosed.reason, /device reconnected/);
    assert.equal(callB.isClosed(), false, "Device B remains open");

    // Revoking devA immediately terminates callAOmitted even though hello omitted deviceId
    const revokeA = await send(base, `/api/companion/devices/${devA.deviceId}/revoke`, {});
    assert.equal(revokeA.status, 200);
    const aClosed = await callAOmitted.closed;
    assert.match(aClosed.reason, /device revoked/);
    assert.equal(callB.isClosed(), false, "revoking Device A leaves Device B open");

    callB.ws.send(JSON.stringify({ type: "end" }));
    await callB.closed;
  });

  it("seeds VoiceSession turnCounter from existing thread utterances and stays monotonic across concurrent syncs", async () => {
    const dir = await tempDir("ancilla-companion-ws-turn-resume-");
    const conn = new FakeConnection();
    const { server, base } = await start(conn, { dataDir: dir, mdns: false, companionTls: false });
    assert.equal((await send(base, "/api/assistant/profile", { enabled: true }, "PATCH")).status, 200);

    const voiceSvc = (server as any).voiceFor() as VoiceService;
    const engines: SherpaEngineSet = {
      engines: { vad: new FakeVad(), asr: new FakeAsr({}, systemScheduler), tts: new FakeTts(systemScheduler, { msPerChar: 5, latencyMs: 5 }) },
      asr: {} as never,
      tts: {} as never,
      report: { runtime: true, vad: true, streaming: true, refine: true, tts: true, ready: true, missing: [] },
      dispose: async () => undefined,
    };
    (voiceSvc as any).deps.engineFactory = () => engines;
    (voiceSvc as any).deps.museBrain = () =>
      new ScriptedBrain(systemScheduler, () => ({ text: "Resumed cleanly.", ttftMs: 5, pieceMs: 5 }));

    const { deviceId, deviceToken } = await pairDevice(base, "Galaxy A55 Resume");
    const authHeaders = { authorization: `Bearer ${deviceToken}`, "content-type": "application/json" };

    // 1. Seed turns 1 and 2 via /api/companion/sync/turns
    const seedRes = await rawRequest(base, "/api/companion/sync/turns", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        deviceId,
        turns: [
          {
            clientTurnId: "ct_res_1",
            conversationId: "cv_resume_turn",
            parentServerSeq: 0,
            originAt: Date.now() - 20_000,
            userText: "First synced question",
            assistantText: "First synced answer",
            interrupted: false,
          },
          {
            clientTurnId: "ct_res_2",
            conversationId: "cv_resume_turn",
            parentServerSeq: 0,
            originAt: Date.now() - 10_000,
            userText: "Second synced question",
            assistantText: "Second synced answer",
            interrupted: false,
          },
        ],
      }),
    });
    assert.equal(seedRes.status, 200);
    assert.deepEqual(seedRes.json.committed.map((c: { turnNumbers: number[] }) => c.turnNumbers), [[1], [2]]);

    // 2. Resume cv_resume_turn via /api/voice/ws
    const wsUrl = `${base.replace(/^http/, "ws")}${VOICE_SOCKET_PATH}`;
    const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${deviceToken}` } });
    const messages: any[] = [];
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") })),
    );
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    ws.on("message", (data, isBin) => {
      if (!isBin) messages.push(JSON.parse(data.toString("utf8")));
    });

    const waitForMsg = (predicate: (m: any) => boolean, ms = 5000) =>
      new Promise<any>((resolve, reject) => {
        const hit = messages.find(predicate);
        if (hit) {
          resolve(hit);
          return;
        }
        const timer = setTimeout(() => reject(new Error(`timed out waiting for ws message; saw ${JSON.stringify(messages.map((m) => m.type))}`)), ms);
        const poll = () => {
          const found = messages.find(predicate);
          if (found) {
            clearTimeout(timer);
            resolve(found);
          } else {
            setTimeout(poll, 10);
          }
        };
        poll();
      });

    ws.send(
      JSON.stringify({
        type: "hello",
        v: PROTOCOL_VERSION,
        mode: "hands-free",
        lang: "en",
        echoCancelled: true,
        resume: null,
        thread: "cv_resume_turn",
      }),
    );
    const ready = await waitForMsg((m) => m.type === "ready");
    assert.equal(ready.resumed, true);

    // 3. Send a turn over WS and verify emitted WS turn numbers and persisted utterances.turn are 3
    ws.send(JSON.stringify({ type: "text", text: "Third turn over WS" }));
    const user3 = await waitForMsg((m) => m.type === "user" && m.text === "Third turn over WS");
    const speaking3 = await waitForMsg((m) => m.type === "speaking" && m.turn === user3.turn);
    const asst3 = await waitForMsg((m) => m.type === "assistant" && m.done === true && m.turn === user3.turn);
    await waitForMsg((m) => m.type === "speak_end" && m.utterance === speaking3.utterance);
    assert.equal(user3.turn, 3);
    assert.equal(speaking3.turn, 3);
    assert.equal(asst3.turn, 3);

    const assistant = (server as any).assistantFor(false) as AssistantService;
    const convStore = new ConversationStore(assistant.store);
    assert.deepEqual(
      convStore.utterances("cv_resume_turn").map((u) => [u.turn, u.role]),
      [
        [1, "user"],
        [1, "assistant"],
        [2, "user"],
        [2, "assistant"],
        [3, "user"],
        [3, "assistant"],
      ],
    );

    // 4. Commit turn 4 via sync while the WS call remains open & idle, then send another WS turn -> must get turn 5
    const midSync = await rawRequest(base, "/api/companion/sync/turns", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        deviceId,
        turns: [
          {
            clientTurnId: "ct_res_4",
            conversationId: "cv_resume_turn",
            parentServerSeq: 0,
            originAt: Date.now(),
            userText: "Fourth synced question while WS idle",
            assistantText: "Fourth synced answer",
            interrupted: false,
          },
        ],
      }),
    });
    assert.equal(midSync.status, 200);
    assert.deepEqual(midSync.json.committed[0].turnNumbers, [4]);

    ws.send(JSON.stringify({ type: "text", text: "Fifth turn over WS" }));
    const user5 = await waitForMsg((m) => m.type === "user" && m.text === "Fifth turn over WS");
    const speaking5 = await waitForMsg((m) => m.type === "speaking" && m.turn === user5.turn);
    const asst5 = await waitForMsg((m) => m.type === "assistant" && m.done === true && m.turn === user5.turn);
    await waitForMsg((m) => m.type === "speak_end" && m.utterance === speaking5.utterance);
    assert.equal(user5.turn, 5);
    assert.equal(speaking5.turn, 5);
    assert.equal(asst5.turn, 5);

    assert.deepEqual(
      convStore.utterances("cv_resume_turn").map((u) => [u.turn, u.role]),
      [
        [1, "user"],
        [1, "assistant"],
        [2, "user"],
        [2, "assistant"],
        [3, "user"],
        [3, "assistant"],
        [4, "user"],
        [4, "assistant"],
        [5, "user"],
        [5, "assistant"],
      ],
    );

    ws.send(JSON.stringify({ type: "end" }));
    await closed;
  });

  it("retries runConnectedTurn cleanly after transient stream failure and coalesces concurrent same-clientTurnId requests", async () => {
    const store = MemoryStore.open(":memory:");
    store.saveProfile({ enabled: true });
    const execHost = new ExecutiveFakeHost({ t: Date.now() });
    const assistant = new AssistantService(store, { log: () => undefined, emit: () => undefined, host: execHost });
    const companionStore = new (await import("../src/companion/store.js")).CompanionDeviceStore();
    const { device } = companionStore.registerDevice(store, { name: "Retry Phone", platform: "android" });

    let failMode = true;
    let streamCalls = 0;
    let streamDelayMs = 0;
    const flakyBrain = {
      id: "flaky-test",
      label: "Flaky Test",
      capabilities: { talker: false, tools: false, prefixCache: false },
      async *stream() {
        streamCalls += 1;
        if (streamDelayMs > 0) {
          await new Promise((r) => setTimeout(r, streamDelayMs));
        }
        if (failMode) {
          throw new Error("simulated upstream brain outage");
        }
        yield { type: "text" as const, delta: "Recovered reply." };
      },
    };

    const voice = new VoiceService({
      dataDir: ":memory:",
      assistant: () => assistant,
      log: () => undefined,
      museBrain: () => flakyBrain as any,
    });

    try {
      // Part A: Transient failure does not poison clientTurnId or duplicate user turns
      await assert.rejects(
        () =>
          voice.runConnectedTurn({
            conversationId: "cv_retry_test",
            text: "Hello during outage",
            createIfMissing: true,
            clientTurnId: "turn-fail-1",
            deviceId: device.deviceId,
          }),
        /simulated upstream brain outage/,
      );
      assert.equal(streamCalls, 1);

      failMode = false;
      const retryRes = await voice.runConnectedTurn({
        conversationId: "cv_retry_test",
        text: "Hello during outage",
        createIfMissing: true,
        clientTurnId: "turn-fail-1",
        deviceId: device.deviceId,
      });
      assert.equal(retryRes.deduplicated, false);
      assert.equal(streamCalls, 2);
      assert.equal(retryRes.userUtterance?.text, "Hello during outage");
      assert.equal(retryRes.assistantUtterance?.text, "Recovered reply.");

      const dupRes = await voice.runConnectedTurn({
        conversationId: "cv_retry_test",
        text: "Hello during outage",
        clientTurnId: "turn-fail-1",
        deviceId: device.deviceId,
      });
      assert.equal(dupRes.deduplicated, true);
      assert.equal(dupRes.assistantUtterance?.text, "Recovered reply.");
      assert.equal(streamCalls, 2);

      const convStore = new ConversationStore(store);
      assert.equal(convStore.utterances("cv_retry_test").length, 2, "must have exactly 1 user and 1 assistant utterance");

      // Part B: Concurrent in-flight request with same clientTurnId coalesces onto active promise
      streamDelayMs = 80;
      const p1 = voice.runConnectedTurn({
        conversationId: "cv_retry_test",
        text: "Concurrent turn",
        clientTurnId: "turn-inflight-1",
        deviceId: device.deviceId,
      });
      await new Promise((r) => setTimeout(r, 15));
      const p2 = voice.runConnectedTurn({
        conversationId: "cv_retry_test",
        text: "Concurrent turn",
        clientTurnId: "turn-inflight-1",
        deviceId: device.deviceId,
      });
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(streamCalls, 3, "concurrent duplicate must coalesce onto single brain invocation");
      assert.equal(r1.assistantUtterance?.text, "Recovered reply.");
      assert.equal(r2.assistantUtterance?.text, "Recovered reply.");
      assert.equal(r2.deduplicated, true);
      assert.equal(convStore.utterances("cv_retry_test").length, 4);
    } finally {
      await voice.close();
      assistant.close();
    }
  });

  it("serializes concurrent VoiceService.attach handoff: 'transfer' calls across async engine warm", async () => {
    const store = MemoryStore.open(":memory:");
    store.saveProfile({ enabled: true });
    const execHost = new ExecutiveFakeHost({ t: Date.now() });
    const assistant = new AssistantService(store, { log: () => undefined, emit: () => undefined, host: execHost });
    const slowAsr = Object.assign(new FakeAsr({}, systemScheduler), {
      warm: async () => {
        await new Promise((r) => setTimeout(r, 50));
      },
    });
    const engines: SherpaEngineSet = {
      engines: { vad: new FakeVad(), asr: slowAsr, tts: new FakeTts(systemScheduler) },
      asr: {} as never,
      tts: {} as never,
      report: { runtime: true, vad: true, streaming: true, refine: true, tts: true, ready: true, missing: [] },
      dispose: async () => undefined,
    };
    const voice = new VoiceService({
      dataDir: ":memory:",
      assistant: () => assistant,
      log: () => undefined,
      museBrain: () => new ScriptedBrain(systemScheduler, () => ({ text: "Ok.", ttftMs: 5, pieceMs: 5 })),
      engineFactory: () => engines,
    });
    const origBuild = (voice as any).build.bind(voice);
    (voice as any).build = async () => {
      await new Promise((r) => setTimeout(r, 50));
      return await origBuild();
    };

    const makeFakeSocket = () => {
      let closed = false;
      let closeReason = "";
      return {
        isClosed: () => closed,
        closeReason: () => closeReason,
        sendText: () => undefined,
        sendBinary: () => undefined,
        close: (_code: number, reason: string) => {
          closed = true;
          closeReason = reason;
        },
      };
    };

    const s1 = makeFakeSocket();
    const s2 = makeFakeSocket();
    const hello = {
      type: "hello" as const,
      v: PROTOCOL_VERSION,
      mode: "hands-free" as const,
      lang: "en",
      echoCancelled: true,
      resume: null,
      thread: null,
      handoff: "transfer" as const,
    };

    try {
      const [h1, h2] = await Promise.all([
        voice.attach(s1, hello),
        voice.attach(s2, hello),
      ]);
      assert.notEqual(h1.id, h2.id);
      assert.equal(s1.isClosed(), true, "earlier concurrent transfer attach must be closed");
      assert.match(s1.closeReason(), /took the call over/);
      assert.equal(s2.isClosed(), false, "newer transfer attach remains open");
      assert.equal((voice as any).calls.size, 1, "strictly one active call must remain");
      await h2.close("test done");
    } finally {
      await voice.close();
      assistant.close();
    }
  });

  it("rejects VoiceService.attach if device is revoked during ensureEngines warmup and cleans up VoiceSession if closed during warm()", async () => {
    const store = MemoryStore.open(":memory:");
    store.saveProfile({ enabled: true });
    const execHost = new ExecutiveFakeHost({ t: Date.now() });
    const assistant = new AssistantService(store, { log: () => undefined, emit: () => undefined, host: execHost });
    const companionStore = new (await import("../src/companion/store.js")).CompanionDeviceStore();
    const { device: devA } = companionStore.registerDevice(store, { name: "Revoke Mid Warm", platform: "android" });

    let releaseWarm: (() => void) | null = null;
    const warmEntered = new Promise<void>((resolve) => {
      releaseWarm = resolve;
    });
    let continueWarm!: () => void;
    const warmGate = new Promise<void>((resolve) => {
      continueWarm = resolve;
    });

    const slowAsr = Object.assign(new FakeAsr({}, systemScheduler), {
      warm: async () => {
        releaseWarm?.();
        await warmGate;
      },
    });
    const engines: SherpaEngineSet = {
      engines: { vad: new FakeVad(), asr: slowAsr, tts: new FakeTts(systemScheduler) },
      asr: {} as never,
      tts: {} as never,
      report: { runtime: true, vad: true, streaming: true, refine: true, tts: true, ready: true, missing: [] },
      dispose: async () => undefined,
    };

    const voice = new VoiceService({
      dataDir: ":memory:",
      assistant: () => assistant,
      log: () => undefined,
      museBrain: () => new ScriptedBrain(systemScheduler, () => ({ text: "Ok.", ttftMs: 5, pieceMs: 5 })),
      engineFactory: () => engines,
    });
    const origBuild = (voice as any).build.bind(voice);
    let buildEntered!: () => void;
    const buildEnteredPromise = new Promise<void>((resolve) => {
      buildEntered = resolve;
    });
    let continueBuild!: () => void;
    const buildGate = new Promise<void>((resolve) => {
      continueBuild = resolve;
    });
    (voice as any).build = async () => {
      buildEntered();
      await buildGate;
      return await origBuild();
    };

    const makeFakeSocket = () => ({
      sendText: () => undefined,
      sendBinary: () => undefined,
      close: () => undefined,
    });

    const hello = {
      type: "hello" as const,
      v: PROTOCOL_VERSION,
      mode: "hands-free" as const,
      lang: "en",
      echoCancelled: true,
      resume: null,
      thread: null,
    };

    try {
      // Part A: Revoke devA while VoiceService.attach is suspended inside ensureEngines()
      const attachPromise = voice.attach(makeFakeSocket(), hello, { authenticatedDeviceId: devA.deviceId });
      await buildEnteredPromise;
      assert.equal(companionStore.revokeDevice(store, devA.deviceId), true);
      await voice.closeDeviceCalls(devA.deviceId, "device revoked");
      continueBuild();
      continueWarm();
      await warmEntered.catch(() => undefined);

      await assert.rejects(
        () => attachPromise,
        (err: unknown) => err instanceof VoiceUnavailableError && err.status === 401 && /revoked/i.test(err.message),
      );
      assert.equal((voice as any).calls.size, 0, "revoked device attach must leave zero active calls");

      // Part B: VoiceSession.close() during start()'s warm() must not leak host subscriptions or timers
      let warmStarted!: () => void;
      const warmStartedPromise = new Promise<void>((resolve) => {
        warmStarted = resolve;
      });
      let resumeSessionWarm!: () => void;
      const sessionWarmGate = new Promise<void>((resolve) => {
        resumeSessionWarm = resolve;
      });
      let subscribeCalls = 0;
      let subscribeApprovalsCalls = 0;
      let tickScheduled = false;
      const countingScheduler = {
        ...systemScheduler,
        after(ms: number, fn: () => void) {
          tickScheduled = true;
          return systemScheduler.after(ms, fn);
        },
      };
      const session = new VoiceSession({
        engines: {
          vad: new FakeVad(),
          asr: Object.assign(new FakeAsr({}, systemScheduler), {
            warm: async () => {
              warmStarted();
              await sessionWarmGate;
            },
          }),
          tts: new FakeTts(systemScheduler),
        },
        brain: new ScriptedBrain(systemScheduler, () => ({ text: "No leak", ttftMs: 5, pieceMs: 5 })),
        host: {
          persona: () => ({ name: "Ancilla", voice: "en", user: null }),
          history: () => [],
          subscribe: () => {
            subscribeCalls += 1;
            return () => undefined;
          },
          subscribeApprovals: () => {
            subscribeApprovalsCalls += 1;
            return () => undefined;
          },
          runTools: async () => [],
          recordTurn: () => undefined,
        } as any,
        scheduler: countingScheduler,
        send: () => undefined,
        sendAudio: () => undefined,
        log: () => undefined,
        id: "sess-warm-close",
      });

      const startPromise = session.start({ ...hello, thread: "cv_warm_close" });
      await warmStartedPromise;
      await session.close("closed during warm");
      resumeSessionWarm();
      await startPromise;

      assert.equal(subscribeCalls, 0, "closed session must not subscribe to host after warm()");
      assert.equal(subscribeApprovalsCalls, 0, "closed session must not subscribeApprovals after warm()");
      assert.equal(tickScheduled, false, "closed session must not schedule tick loop after warm()");
    } finally {
      await voice.close();
      assistant.close();
    }
  });
});
