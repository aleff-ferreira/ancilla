import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { MemoryStore } from "../src/assistant/store.js";
import { CloudSyncClient, type CloudSyncTransport } from "../src/cloud/syncClient.js";

const device = { serverUrl: "http://localhost", deviceId: "desktop", deviceToken: "fixture" };

function turn(clientTurnId: string) {
  return { clientTurnId, conversationId: "shared", originAt: 10, userText: clientTurnId, assistantText: "reply", interrupted: false };
}

function ack(clientTurnId: string, deduplicated = false) {
  return { clientTurnId, conversationId: "shared", serverSeq: 1, turnNumbers: [1], deduplicated };
}

function client(store: MemoryStore, pushTurns: CloudSyncTransport["pushTurns"]): CloudSyncClient {
  return new CloudSyncClient(store, {
    pushTurns,
    async pairComplete() { throw new Error("Unexpected pairing"); },
    async pullSync() {
      return {
        serverSeq: 0, nextSessionCursor: 0, hasMore: false, wipeBefore: 0, wipeConversationsBefore: 0,
        profile: store.getProfile(), goals: [], memoryItems: [], deletedMemoryIds: [], memoryTombstones: [],
        userModelBlocks: [], conversations: [], utterances: [], sessions: [], sessionEvents: [], deletedSessions: [],
        pendingApprovals: [], pendingTaskApprovals: [], sessionApprovals: [],
      };
    },
  });
}

it("preserves a concurrent append across partial acknowledgments, retry, and restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ancilla-sync-outbox-"));
  const path = join(dir, "assistant.db");
  try {
    const store = MemoryStore.open(path);
    const writer = MemoryStore.open(path);
    try {
      const otherClient = new CloudSyncClient(writer);
      let calls = 0;
      const sync = client(store, async (_url, _token, { turns }) => {
        if (++calls === 1) {
          assert.deepEqual(turns.map(t => t.clientTurnId), ["first", "second"]);
          otherClient.queueOfflineTurn(turn("third"));
          return { ok: true, serverSeq: 1, committed: [ack("first"), ack("first"), ack("third"), ack("unknown")] };
        }
        return { ok: true, serverSeq: 1, committed: [] };
      });
      sync.queueOfflineTurn(turn("first"));
      sync.queueOfflineTurn(turn("second"));
      const result = await sync.syncOnce(device);
      assert.deepEqual(sync.getOutbox().map(t => t.clientTurnId), ["second", "third"]);
      assert.deepEqual(result.committed.map(t => t.clientTurnId), ["first"]);
      assert.equal(result.pushed, 1);

      const offline = client(store, async () => { throw new Error("Acknowledgment lost"); });
      await assert.rejects(offline.syncOnce(device), /Acknowledgment lost/);
    } finally {
      writer.close();
      store.close();
    }

    const reopened = MemoryStore.open(path);
    try {
      const resumed = client(reopened, async (_url, _token, { turns }) => {
        assert.deepEqual(turns.map(t => t.clientTurnId), ["second", "third"]);
        return { ok: true, serverSeq: 2, committed: [ack("second", true), ack("third")] };
      });
      const result = await resumed.syncOnce(device);
      assert.equal(result.deduplicated, 1);
      assert.equal(result.pushed, 1);
      assert.deepEqual(resumed.getOutbox(), []);
    } finally {
      reopened.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("keeps another sync's committed turns removed when an older acknowledgment arrives", async () => {
  const store = MemoryStore.open(":memory:");
  try {
    const fast = client(store, async (_url, _token, { turns }) => ({
      ok: true, serverSeq: 2, committed: turns.map(t => ack(t.clientTurnId)),
    }));
    let calls = 0;
    const slow = client(store, async () => {
      if (++calls === 1) {
        await fast.syncOnce(device);
        fast.queueOfflineTurn(turn("new"));
        return { ok: true, serverSeq: 1, committed: [ack("first", true)] };
      }
      return { ok: true, serverSeq: 2, committed: [] };
    });
    slow.queueOfflineTurn(turn("first"));
    slow.queueOfflineTurn(turn("second"));
    await slow.syncOnce(device);
    assert.deepEqual(fast.getOutbox().map(t => t.clientTurnId), ["new"]);
  } finally {
    store.close();
  }
});
