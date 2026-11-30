import { createHmac, randomBytes } from "node:crypto";
import type { CompanionCommittedTurn, CompanionSyncResponse, CompanionSyncTurnInput } from "../assistant/companionSync.js";
import { normalizeProfile } from "../assistant/profile.js";
import type { MemoryStore } from "../assistant/store.js";
import { digest } from "../assistant/text.js";

/**
 * Durable application-level synchronization client connecting a local Desktop/Laptop Ancilla
 * instance to an authoritative Ancilla Cloud server.
 *
 * Design invariants:
 * - NEVER synchronizes raw SQLite database files across machines.
 * - Reuses the exact same v10 `/api/companion/sync` and `/api/companion/sync/turns` protocol
 *   as the Galaxy A55 5G Android Companion, ensuring one continuous assistant identity, memory,
 *   conversation history, erasure tombstones, and approval state across Cloud, Desktop, Browser,
 *   and Android (including offline-first operation and conflict-free deduplication).
 * - Preserves cryptographic erasure: `wipeBefore`, `wipeConversationsBefore`, `deletedMemoryIds`,
 *   and HMAC-keyed `memoryTombstones` are applied authoritatively and never resurrected.
 */

export interface CloudSyncState {
  serverUrl: string;
  serverId: string | null;
  deviceId: string;
  deviceToken: string;
  lastServerSeq: number;
  lastSessionCursor: number;
  lastSyncedAt: number | null;
}

export interface OutboundTurnRecord extends CompanionSyncTurnInput {
  queuedAt: number;
}

export interface CloudSyncResult {
  ok: true;
  pushed: number;
  deduplicated: number;
  skipped: number;
  pulledServerSeq: number;
  pulledUtterances: number;
  pulledMemories: number;
  erasedMemories: number;
  wipedApplied: boolean;
  committed: CompanionCommittedTurn[];
}

export interface CloudSyncTransport {
  pairComplete(serverUrl: string, body: { pairCode: string; name: string; platform: string }): Promise<{
    deviceId: string;
    deviceToken: string;
    serverId: string;
  }>;
  pushTurns(
    serverUrl: string,
    deviceToken: string,
    body: { deviceId: string; turns: CompanionSyncTurnInput[] },
  ): Promise<{ ok: true; serverSeq: number; committed: CompanionCommittedTurn[] }>;
  pullSync(
    serverUrl: string,
    deviceToken: string,
    params: { sinceSeq: number; sessionCursor: number; deviceId: string; limit?: number },
  ): Promise<CompanionSyncResponse>;
}

async function readJsonSafe(res: Response): Promise<Record<string, unknown> | null> {
  const text = await res.text();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function createHttpCloudSyncTransport(
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 30_000,
): CloudSyncTransport {
  const cleanUrl = (base: string) => base.trim().replace(/\/+$/, "");
  return {
    async pairComplete(serverUrl, body) {
      const res = await fetchImpl(`${cleanUrl(serverUrl)}/api/companion/pair/complete`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const json = await readJsonSafe(res);
      if (!res.ok || !json) {
        throw new Error(String(json?.["error"] ?? `Pairing failed (HTTP ${res.status})`));
      }
      return {
        deviceId: String(json["deviceId"]),
        deviceToken: String(json["deviceToken"]),
        serverId: String(json["serverId"]),
      };
    },
    async pushTurns(serverUrl, deviceToken, body) {
      const res = await fetchImpl(`${cleanUrl(serverUrl)}/api/companion/sync/turns`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${deviceToken}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const json = await readJsonSafe(res);
      if (!res.ok || !json) {
        throw new Error(String(json?.["error"] ?? `Turn push failed (HTTP ${res.status})`));
      }
      return json as unknown as { ok: true; serverSeq: number; committed: CompanionCommittedTurn[] };
    },
    async pullSync(serverUrl, deviceToken, params) {
      const q = new URLSearchParams({
        sinceSeq: String(params.sinceSeq),
        sessionCursor: String(params.sessionCursor),
        deviceId: params.deviceId,
        ...(params.limit ? { limit: String(params.limit) } : {}),
      });
      const res = await fetchImpl(`${cleanUrl(serverUrl)}/api/companion/sync?${q.toString()}`, {
        method: "GET",
        headers: { authorization: `Bearer ${deviceToken}`, accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const json = await readJsonSafe(res);
      if (!res.ok || !json) {
        throw new Error(String(json?.["error"] ?? `Sync pull failed (HTTP ${res.status})`));
      }
      return json as unknown as CompanionSyncResponse;
    },
  };
}

const META_CLOUD_SERVER_ID = "cloud_sync_server_id";
const META_CLOUD_SEQ = "cloud_sync_server_seq";
const META_CLOUD_SESS_CURSOR = "cloud_sync_session_cursor";
const META_CLOUD_TOMBSTONE_KEY = "cloud_sync_tombstone_key";
const META_CLOUD_TOMBSTONES = "cloud_sync_tombstones_json";
const META_CLOUD_TOMBSTONES_SYNCED_AT = "cloud_sync_tombstones_synced_at";
const META_CLOUD_OUTBOX = "cloud_sync_outbox_json";
const META_CLOUD_UTT_MAP = "cloud_sync_utt_map_json";
const META_CLOUD_PROFILE_AT = "cloud_sync_profile_updated_at";
const META_CLOUD_LOCAL_WATERMARK = "cloud_sync_local_utt_watermark";

function setMetaKey(store: MemoryStore, key: string, value: string): void {
  store.run(
    "INSERT INTO assistant_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [key, value],
  );
}

function indexMemoryFts(store: MemoryStore, itemId: string, text: string, slot: string | null): void {
  const row = store.get("SELECT rowid AS rid FROM memory_items WHERE id = ?", [itemId]);
  if (!row || row.rid === undefined || row.rid === null) return;
  const rid = Number(row.rid);
  const ftsText = slot ? `${text} ${slot.replace(/[._/-]+/g, " ")}` : text;
  store.run("DELETE FROM memory_fts WHERE rowid = ?", [rid]);
  store.run("INSERT INTO memory_fts (rowid, ref, text) VALUES (?, ?, ?)", [rid, itemId, ftsText]);
}

/**
 * Durable desktop/client synchronization coordinator for Ancilla Cloud.
 * Stores sync cursors and pending offline outbox turns transactionally inside local `assistant.db`
 * `assistant_meta` so restarts and airplane-mode work never lose unsynced turns.
 */
export class CloudSyncClient {
  constructor(
    private readonly store: MemoryStore,
    private readonly transport: CloudSyncTransport = createHttpCloudSyncTransport(),
    private readonly now: () => number = Date.now,
  ) {}

  getCursor(): { serverSeq: number; sessionCursor: number } {
    return {
      serverSeq: Number(this.store.getMeta(META_CLOUD_SEQ) ?? 0),
      sessionCursor: Number(this.store.getMeta(META_CLOUD_SESS_CURSOR) ?? 0),
    };
  }

  getOutbox(): OutboundTurnRecord[] {
    const raw = this.store.getMeta(META_CLOUD_OUTBOX);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as OutboundTurnRecord[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  /** Queues a locally completed offline turn for durable idempotent delivery to Ancilla Cloud. */
  queueOfflineTurn(input: Omit<CompanionSyncTurnInput, "clientTurnId" | "parentServerSeq"> & { clientTurnId?: string }): OutboundTurnRecord {
    const cursor = this.getCursor();
    const record: OutboundTurnRecord = {
      ...input,
      clientTurnId: input.clientTurnId?.trim() || `dt_${randomBytes(10).toString("hex")}`,
      parentServerSeq: cursor.serverSeq,
      queuedAt: this.now(),
    };
    this.store.write(() => {
      const outbox = this.getOutbox();
      if (outbox.some((t) => t.clientTurnId === record.clientTurnId)) return;
      outbox.push(record);
      setMetaKey(this.store, META_CLOUD_OUTBOX, JSON.stringify(outbox));
    });
    return record;
  }

  /** Pairs this desktop/laptop instance as a revocable companion device with Ancilla Cloud. */
  async pairWithCloud(opts: {
    serverUrl: string;
    pairCode: string;
    name?: string;
    platform?: string;
  }): Promise<{ deviceId: string; deviceToken: string; serverId: string }> {
    return this.transport.pairComplete(opts.serverUrl, {
      pairCode: opts.pairCode,
      name: opts.name ?? "Ancilla Desktop",
      platform: opts.platform ?? "desktop",
    });
  }

  /**
   * Prepares local sync metadata for the given Cloud `serverId`.
   * Re-pairing to the SAME `serverId` (e.g., token rotation) preserves cursors and queued outbox turns;
   * pairing to a DIFFERENT `serverId` resets cursors, utterance ID map, tombstones, and watermark so
   * history from the new authoritative Cloud server is pulled cleanly from sequence 0.
   */
  prepareForServer(serverId: string | null): { reset: boolean } {
    const cleanId = serverId?.trim() ?? "";
    const prevId = this.store.getMeta(META_CLOUD_SERVER_ID)?.trim() ?? "";
    if (cleanId && prevId && prevId !== cleanId) {
      this.resetSyncState(cleanId);
      return { reset: true };
    }
    if (cleanId && !prevId) {
      this.store.write(() => {
        setMetaKey(this.store, META_CLOUD_SERVER_ID, cleanId);
      });
    }
    return { reset: false };
  }

  /** Resets all Cloud sync cursors, utterance mappings, tombstones, and outbox for a fresh Cloud home. */
  resetSyncState(nextServerId = ""): void {
    const row = this.store.get("SELECT COALESCE(MAX(id), 0) AS max_id FROM utterances");
    const maxId = Number(row?.max_id ?? 0);
    this.store.write(() => {
      setMetaKey(this.store, META_CLOUD_SERVER_ID, nextServerId.trim());
      setMetaKey(this.store, META_CLOUD_SEQ, "0");
      setMetaKey(this.store, META_CLOUD_SESS_CURSOR, "0");
      setMetaKey(this.store, META_CLOUD_UTT_MAP, "{}");
      setMetaKey(this.store, META_CLOUD_TOMBSTONE_KEY, "");
      setMetaKey(this.store, META_CLOUD_TOMBSTONES, "[]");
      setMetaKey(this.store, META_CLOUD_TOMBSTONES_SYNCED_AT, "0");
      setMetaKey(this.store, META_CLOUD_PROFILE_AT, "-1");
      setMetaKey(this.store, META_CLOUD_OUTBOX, "[]");
      setMetaKey(this.store, META_CLOUD_LOCAL_WATERMARK, String(maxId));
    });
  }

  /** Initializes the local utterance watermark to the current max utterance ID so pre-pair history is not pushed unexpectedly. */
  initializeLocalTurnWatermark(): number {
    const existing = this.store.getMeta(META_CLOUD_LOCAL_WATERMARK);
    if (existing !== null && existing !== undefined && /^\d+$/.test(existing)) {
      return Number(existing);
    }
    const row = this.store.get("SELECT COALESCE(MAX(id), 0) AS max_id FROM utterances");
    const maxId = Number(row?.max_id ?? 0);
    this.store.write(() => {
      setMetaKey(this.store, META_CLOUD_LOCAL_WATERMARK, String(maxId));
    });
    return maxId;
  }

  /**
   * Captures newly completed local Desktop `(user, assistant)` turns written after the local watermark
   * into the durable sync outbox, stamping deterministic `client_turn_id` values on local `utterance_sync`
   * rows so Cloud echoes deduplicate cleanly with zero duplicate rows.
   *
   * Paginates past any incomplete/abandoned user-only utterances and excludes already-stamped rows in SQL
   * so >500 local utterances or an abandoned turn never stall or starve subsequent turns.
   */
  captureNewLocalTurns(): number {
    const watermark = Number(this.store.getMeta(META_CLOUD_LOCAL_WATERMARK) ?? 0);
    const uttMapRaw = this.store.getMeta(META_CLOUD_UTT_MAP);
    const syncedLocalIds = new Set<number>();
    if (uttMapRaw) {
      try {
        const parsed = JSON.parse(uttMapRaw) as Record<string, number>;
        if (parsed && typeof parsed === "object") {
          for (const id of Object.values(parsed)) {
            if (typeof id === "number") syncedLocalIds.add(id);
          }
        }
      } catch {
        /* ignore malformed map */
      }
    }

    type RowInfo = {
      id: number;
      syncRowId: number | null;
      conversationId: string;
      turn: number;
      role: string;
      text: string;
      heard: string | null;
      interrupted: boolean;
      at: number;
      title: string | null;
      project: string | null;
      museSession: string | null;
    };

    const grouped = new Map<string, { user?: RowInfo; assistant?: RowInfo }>();
    const skippedIds = new Set<number>();
    const scannedIds: number[] = [];
    const pageSize = 500;
    const maxScanPages = 100;
    let scanAfterId = watermark;

    for (let page = 0; page < maxScanPages; page += 1) {
      const rows = this.store.all(
        `SELECT u.id, u.conversation_id, u.turn, u.role, u.text, u.heard, u.interrupted, u.at,
                us.id AS sync_row_id, us.client_turn_id,
                c.title AS conv_title, c.project AS conv_project, c.muse_session AS conv_muse_session
         FROM utterances u
         LEFT JOIN utterance_sync us ON us.utterance_id = u.id
         LEFT JOIN conversations c ON c.id = u.conversation_id
         WHERE u.id > ? AND (us.client_turn_id IS NULL OR us.client_turn_id = '')
         ORDER BY u.id ASC
         LIMIT ?`,
        [scanAfterId, pageSize],
      );
      if (rows.length === 0) break;

      for (const r of rows) {
        const id = Number(r.id);
        scanAfterId = id;
        scannedIds.push(id);
        const clientTurnId = r.client_turn_id === null || r.client_turn_id === undefined ? null : String(r.client_turn_id);
        if (syncedLocalIds.has(id) || (clientTurnId !== null && clientTurnId.trim() !== "")) {
          skippedIds.add(id);
          continue;
        }
        const info: RowInfo = {
          id,
          syncRowId: r.sync_row_id === null || r.sync_row_id === undefined ? null : Number(r.sync_row_id),
          conversationId: String(r.conversation_id),
          turn: Number(r.turn),
          role: String(r.role),
          text: String(r.text ?? ""),
          heard: r.heard === null || r.heard === undefined ? null : String(r.heard),
          interrupted: Number(r.interrupted ?? 0) === 1,
          at: Number(r.at ?? this.now()),
          title: r.conv_title === null || r.conv_title === undefined ? null : String(r.conv_title),
          project: r.conv_project === null || r.conv_project === undefined ? null : String(r.conv_project),
          museSession: r.conv_muse_session === null || r.conv_muse_session === undefined ? null : String(r.conv_muse_session),
        };
        const key = `${info.conversationId}:${info.turn}`;
        const bucket = grouped.get(key) ?? {};
        if (info.role === "user" && !bucket.user) bucket.user = info;
        else if (info.role === "assistant" && !bucket.assistant) bucket.assistant = info;
        grouped.set(key, bucket);
      }

      if (rows.length < pageSize) break;
    }

    if (scannedIds.length === 0) return 0;

    const cursor = this.getCursor();
    const capturedIds = new Set<number>();
    let capturedCount = 0;

    const stampSyncRow = (row: RowInfo, clientTurnId: string): void => {
      if (row.syncRowId !== null) {
        this.store.run("UPDATE utterance_sync SET client_turn_id = ? WHERE id = ?", [clientTurnId, row.syncRowId]);
      } else {
        const localSeq = this.store.nextCompanionSeq();
        this.store.run(
          `INSERT INTO utterance_sync (
             utterance_id, original_utterance_id, conversation_id, role, client_turn_id, device_id, server_seq, origin_at, deleted_at
           ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, NULL)`,
          [row.id, row.id, row.conversationId, row.role, clientTurnId, localSeq, row.at],
        );
      }
    };

    this.store.write(() => {
      const outbox = this.getOutbox();
      const existingIds = new Set(outbox.map((t) => t.clientTurnId));
      for (const bucket of grouped.values()) {
        if (!bucket.user || !bucket.assistant) continue;
        const clientTurnId = `dt_local_${bucket.user.conversationId}_${bucket.user.turn}_${bucket.user.id}`;
        if (!existingIds.has(clientTurnId)) {
          outbox.push({
            clientTurnId,
            conversationId: bucket.user.conversationId,
            ...(bucket.user.project !== null ? { project: bucket.user.project } : {}),
            ...(bucket.user.title ? { title: bucket.user.title } : {}),
            ...(bucket.user.museSession ? { museSessionId: bucket.user.museSession } : {}),
            parentServerSeq: cursor.serverSeq,
            originAt: bucket.user.at,
            userText: bucket.user.text,
            assistantText: bucket.assistant.text,
            ...(bucket.assistant.heard !== null ? { heard: bucket.assistant.heard } : {}),
            interrupted: bucket.assistant.interrupted,
            queuedAt: this.now(),
          });
          existingIds.add(clientTurnId);
          capturedCount += 1;
        }
        stampSyncRow(bucket.user, clientTurnId);
        stampSyncRow(bucket.assistant, clientTurnId);
        capturedIds.add(bucket.user.id);
        capturedIds.add(bucket.assistant.id);
      }

      // Advance watermark across the contiguous prefix of resolved/skipped rows; any incomplete
      // user-only turn stays above the watermark while already-stamped later turns are excluded in SQL.
      let nextWatermark = watermark;
      for (const id of scannedIds) {
        if (skippedIds.has(id) || capturedIds.has(id)) {
          nextWatermark = id;
        } else {
          break;
        }
      }
      if (capturedCount > 0) {
        setMetaKey(this.store, META_CLOUD_OUTBOX, JSON.stringify(outbox));
      }
      if (nextWatermark > watermark) {
        setMetaKey(this.store, META_CLOUD_LOCAL_WATERMARK, String(nextWatermark));
      }
    });

    return capturedCount;
  }

  /**
   * Executes one full bidirectional synchronization pass against Ancilla Cloud:
   * 1. Optionally captures newly completed local Desktop turns into the outbox.
   * 2. Pushes queued offline turns idempotently by `(deviceId, clientTurnId)`.
   * 3. Pulls authoritative delta pages until `hasMore === false`.
   * 4. Applies profile, goals, memories, erasures, wipes, conversations, and utterances transactionally.
   */
  async syncOnce(opts: {
    serverUrl: string;
    deviceId: string;
    deviceToken: string;
    maxPages?: number;
    captureLocalTurns?: boolean;
  }): Promise<CloudSyncResult> {
    if (opts.captureLocalTurns === true) {
      this.captureNewLocalTurns();
    }
    let pushed = 0;
    let deduplicated = 0;
    let skipped = 0;
    const committed: CompanionCommittedTurn[] = [];
    const maxPushBatches = 50;

    for (let batchNum = 0; batchNum < maxPushBatches; batchNum += 1) {
      const batch = this.getOutbox().slice(0, 100).map(({ queuedAt: _q, ...turn }) => turn);
      if (batch.length === 0) break;
      const submitted = new Set(batch.map((turn) => turn.clientTurnId));
      const pushRes = await this.transport.pushTurns(opts.serverUrl, opts.deviceToken, {
        deviceId: opts.deviceId,
        turns: batch,
      });
      const acknowledged = new Set<string>();
      for (const receipt of pushRes.committed) {
        if (!submitted.delete(receipt.clientTurnId)) continue;
        acknowledged.add(receipt.clientTurnId);
        committed.push(receipt);
        if (receipt.skipped) skipped += 1;
        else if (receipt.deduplicated) deduplicated += 1;
        else pushed += 1;
      }
      if (acknowledged.size === 0) break;

      // A second client can append or acknowledge turns while this push is in flight.
      this.store.write(() => {
        const pending = this.getOutbox();
        const remaining = pending.filter((turn) => !acknowledged.has(turn.clientTurnId));
        if (remaining.length !== pending.length) {
          setMetaKey(this.store, META_CLOUD_OUTBOX, JSON.stringify(remaining));
        }
      });
    }

    let { serverSeq: sinceSeq, sessionCursor } = this.getCursor();
    let pulledUtterances = 0;
    let pulledMemories = 0;
    let erasedMemories = 0;
    let wipedApplied = false;
    const maxPages = Math.max(1, Math.min(200, opts.maxPages ?? 50));

    for (let page = 0; page < maxPages; page += 1) {
      const delta = await this.transport.pullSync(opts.serverUrl, opts.deviceToken, {
        sinceSeq,
        sessionCursor,
        deviceId: opts.deviceId,
      });
      const applied = this.applyAuthoritativeDelta(delta);
      pulledUtterances += delta.utterances.length;
      pulledMemories += delta.memoryItems.length;
      erasedMemories += applied.erasedMemories;
      if (applied.wipedApplied) wipedApplied = true;

      const nextSeq = Math.max(sinceSeq, delta.serverSeq);
      const nextSess = Math.max(sessionCursor, delta.nextSessionCursor);
      sinceSeq = nextSeq;
      sessionCursor = nextSess;

      if (!delta.hasMore) break;
    }

    return {
      ok: true,
      pushed,
      deduplicated,
      skipped,
      pulledServerSeq: sinceSeq,
      pulledUtterances,
      pulledMemories,
      erasedMemories,
      wipedApplied,
      committed,
    };
  }

  /** Checks whether text in a scope is blocked by a cloud-synced cryptographic erasure tombstone. */
  isTombstonedFromCloud(scopeKind: string, scopeKey: string, text: string): boolean {
    const key = this.store.getMeta(META_CLOUD_TOMBSTONE_KEY);
    const raw = this.store.getMeta(META_CLOUD_TOMBSTONES);
    if (!key || !raw) return false;
    try {
      const set = new Set(JSON.parse(raw) as string[]);
      const fp = createHmac("sha256", key)
        .update(`${scopeKind}:${scopeKey}\u0000${digest(text)}`)
        .digest("hex")
        .slice(0, 32);
      return set.has(fp);
    } catch {
      return false;
    }
  }

  private applyAuthoritativeDelta(delta: CompanionSyncResponse): { erasedMemories: number; wipedApplied: boolean } {
    let erasedMemories = 0;
    let wipedApplied = false;

    // 1. Honor authoritative cloud wipe epochs first so pre-wipe state cannot survive locally.
    const localWipeBefore = Number(this.store.getMeta("wipe_before") ?? 0);
    const localConvWipeBefore = Number(this.store.getMeta("wipe_conversations_before") ?? 0);
    const convWiped = delta.wipeConversationsBefore > localConvWipeBefore;
    if (delta.wipeBefore > localWipeBefore || convWiped) {
      this.store.wipe({ includeConversations: convWiped });
      this.store.write(() => {
        if (delta.wipeBefore > 0) setMetaKey(this.store, "wipe_before", String(delta.wipeBefore));
        if (delta.wipeConversationsBefore > 0) {
          setMetaKey(this.store, "wipe_conversations_before", String(delta.wipeConversationsBefore));
        }
        // Reset cached cloud tombstones (key rotates on wipe) and utterance ID map on conversation wipe.
        setMetaKey(this.store, META_CLOUD_TOMBSTONES, "[]");
        setMetaKey(this.store, META_CLOUD_TOMBSTONE_KEY, "");
        setMetaKey(this.store, META_CLOUD_TOMBSTONES_SYNCED_AT, "0");
        if (convWiped) {
          setMetaKey(this.store, META_CLOUD_UTT_MAP, "{}");
          setMetaKey(this.store, META_CLOUD_LOCAL_WATERMARK, "0");
          const survivingOutbox = this.getOutbox().filter((t) => t.originAt > delta.wipeConversationsBefore);
          setMetaKey(this.store, META_CLOUD_OUTBOX, JSON.stringify(survivingOutbox));
        }
      });
      wipedApplied = true;
    }

    // 2. Apply authoritative assistant profile from Ancilla Cloud (identity, persona, communication style).
    if (delta.profile) {
      const lastAppliedProfileAt = Number(this.store.getMeta(META_CLOUD_PROFILE_AT) ?? -1);
      const normalized = normalizeProfile(delta.profile);
      if (normalized.updatedAt >= lastAppliedProfileAt) {
        this.store.write(() => {
          this.store.run(
            "INSERT INTO assistant_profile (id, json, updated_at) VALUES ('default', ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
            [JSON.stringify(normalized), normalized.updatedAt],
          );
          setMetaKey(this.store, META_CLOUD_PROFILE_AT, String(normalized.updatedAt));
        });
      }
    }

    // 3. Apply explicit memory erasures through MemoryStore.forget() so derived memory tables cascade cleanly.
    const idsToErase = new Set<string>(delta.deletedMemoryIds ?? []);
    for (const item of delta.memoryItems) {
      if (item.status === "deleted") idsToErase.add(item.id);
    }
    if (idsToErase.size > 0) {
      const erased = this.store.forget([...idsToErase], "cloud-sync");
      erasedMemories += erased.length;
    }

    // 4. Persist cloud tombstones, active memories, goals, conversations, utterances, and cursors transactionally.
    this.store.write(() => {
      const prevKey = this.store.getMeta(META_CLOUD_TOMBSTONE_KEY) ?? "";
      const keyRotated = Boolean(delta.tombstoneKey && prevKey && delta.tombstoneKey !== prevKey);
      if (delta.tombstoneKey) {
        setMetaKey(this.store, META_CLOUD_TOMBSTONE_KEY, delta.tombstoneKey);
      }
      if (keyRotated) {
        setMetaKey(this.store, META_CLOUD_TOMBSTONES, JSON.stringify([...new Set(delta.memoryTombstones)].slice(-5000)));
        setMetaKey(this.store, META_CLOUD_TOMBSTONES_SYNCED_AT, String(this.now()));
      } else if (delta.memoryTombstones.length > 0) {
        const existingRaw = this.store.getMeta(META_CLOUD_TOMBSTONES);
        let existing: string[] = [];
        if (existingRaw) {
          try {
            existing = JSON.parse(existingRaw) as string[];
          } catch {
            existing = [];
          }
        }
        const merged = [...new Set([...existing, ...delta.memoryTombstones])].slice(-5000);
        setMetaKey(this.store, META_CLOUD_TOMBSTONES, JSON.stringify(merged));
        setMetaKey(this.store, META_CLOUD_TOMBSTONES_SYNCED_AT, String(this.now()));
      }

      // Upsert active memory items using (rev, updated_at) conflict resolution; never overwrite a locally deleted/erased or tombstoned item.
      for (const item of delta.memoryItems) {
        if (item.status === "deleted" || idsToErase.has(item.id)) continue;
        if (this.isTombstonedFromCloud(item.scope.kind, item.scope.key, item.text)) continue;
        const existing = this.store.get("SELECT rev, updated_at, status FROM memory_items WHERE id = ?", [item.id]);
        if (existing) {
          if (String(existing.status) === "deleted") continue;
          const existingRev = Number(existing.rev ?? 0);
          const existingUpdated = Number(existing.updated_at ?? 0);
          if (existingRev > item.rev || (existingRev === item.rev && existingUpdated > item.updatedAt)) {
            continue;
          }
          this.store.run(
            `UPDATE memory_items
             SET kind = ?, scope_kind = ?, scope_key = ?, status = ?, slot = ?, pinned = ?, text = ?,
                 basis = ?, confidence = ?, observed_at = ?, valid_from = ?, valid_to = ?, due_at = ?,
                 commitment = ?, rev = ?, digest = ?, updated_at = ?
             WHERE id = ?`,
            [
              item.kind,
              item.scope.kind,
              item.scope.key,
              item.status,
              item.slot,
              item.pinned ? 1 : 0,
              item.text,
              item.basis,
              item.confidence,
              item.observedAt,
              item.validFrom,
              item.validTo,
              item.dueAt,
              item.commitment,
              item.rev,
              digest(item.text),
              item.updatedAt,
              item.id,
            ],
          );
          indexMemoryFts(this.store, item.id, item.text, item.slot);
        } else {
          this.store.run(
            `INSERT INTO memory_items (
               id, assistant_id, kind, scope_kind, scope_key, status, slot, pinned, text, basis, confidence,
               observed_at, valid_from, valid_to, due_at, commitment, revalidate_after_ms, last_confirmed_at,
               superseded_by, rev, identifiers, digest, created_at, updated_at
             ) VALUES (?, 'default', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, '[]', ?, ?, ?)`,
            [
              item.id,
              item.kind,
              item.scope.kind,
              item.scope.key,
              item.status,
              item.slot,
              item.pinned ? 1 : 0,
              item.text,
              item.basis,
              item.confidence,
              item.observedAt,
              item.validFrom,
              item.validTo,
              item.dueAt,
              item.commitment,
              item.observedAt,
              item.rev,
              digest(item.text),
              item.createdAt,
              item.updatedAt,
            ],
          );
          indexMemoryFts(this.store, item.id, item.text, item.slot);
        }
      }

      // Sync goals authoritatively (delta.goals is Cloud's complete current goal snapshot).
      const cloudGoalIds = new Set<string>();
      for (const goal of delta.goals) {
        cloudGoalIds.add(goal.id);
        this.store.run(
          `INSERT INTO assistant_goals (id, text, priority, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             text = excluded.text,
             priority = excluded.priority,
             status = excluded.status,
             updated_at = MAX(assistant_goals.updated_at, excluded.updated_at)`,
          [goal.id, goal.text, goal.priority, goal.status, goal.createdAt, goal.updatedAt],
        );
      }
      if (Array.isArray(delta.goals)) {
        const localGoalRows = this.store.all("SELECT id FROM assistant_goals");
        for (const row of localGoalRows) {
          const id = String(row.id);
          if (!cloudGoalIds.has(id)) {
            this.store.run("DELETE FROM assistant_goals WHERE id = ?", [id]);
          }
        }
      }

      // Sync conversations (including deletions).
      for (const conv of delta.conversations) {
        if (conv.deleted) {
          this.store.run("DELETE FROM conversations WHERE id = ?", [conv.id]);
          continue;
        }
        this.store.run(
          `INSERT INTO conversations (id, title, project, muse_session, started_at, updated_at, turns)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             title = CASE WHEN excluded.title != '' THEN excluded.title ELSE conversations.title END,
             project = COALESCE(excluded.project, conversations.project),
             muse_session = COALESCE(excluded.muse_session, conversations.muse_session),
             updated_at = MAX(conversations.updated_at, excluded.updated_at),
             turns = MAX(conversations.turns, excluded.turns)`,
          [conv.id, conv.title, conv.project, conv.museSession, conv.startedAt, conv.updatedAt, conv.turns],
        );
      }

      // Sync utterances idempotently using stable cloud utterance identity without colliding with local server_seq.
      const uttMapRaw = this.store.getMeta(META_CLOUD_UTT_MAP);
      let uttMap: Record<string, number> = {};
      if (uttMapRaw) {
        try {
          const parsed = JSON.parse(uttMapRaw) as Record<string, number>;
          if (parsed && typeof parsed === "object") uttMap = parsed;
        } catch {
          uttMap = {};
        }
      }

      for (const utt of delta.utterances) {
        const cloudKey = `${utt.id}:${utt.role}`;
        const existingLocalId = uttMap[cloudKey];
        if (utt.deletedAt !== null) {
          if (existingLocalId !== undefined) {
            this.store.run("DELETE FROM utterances WHERE id = ?", [existingLocalId]);
            this.store.run(
              "UPDATE utterance_sync SET utterance_id = NULL, deleted_at = ? WHERE utterance_id = ?",
              [utt.deletedAt, existingLocalId],
            );
            delete uttMap[cloudKey];
          }
          continue;
        }
        if (existingLocalId !== undefined) continue;
        // Also deduplicate turns that originated from this client via clientTurnId + role.
        if (utt.clientTurnId) {
          const byClient = this.store.get(
            "SELECT utterance_id FROM utterance_sync WHERE client_turn_id = ? AND role = ? LIMIT 1",
            [utt.clientTurnId, utt.role],
          );
          if (byClient && byClient.utterance_id !== null && byClient.utterance_id !== undefined) {
            uttMap[cloudKey] = Number(byClient.utterance_id);
            continue;
          }
        }
        // Ensure conversation exists if utterance arrived before metadata.
        const convExists = this.store.get("SELECT 1 AS ok FROM conversations WHERE id = ?", [utt.conversationId]);
        if (!convExists) {
          this.store.run(
            "INSERT INTO conversations (id, title, project, muse_session, started_at, updated_at, turns) VALUES (?, '', NULL, NULL, ?, ?, 1)",
            [utt.conversationId, utt.at, utt.at],
          );
        }
        this.store.run(
          "INSERT INTO utterances (conversation_id, turn, role, source, text, heard, interrupted, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          [utt.conversationId, utt.turn, utt.role, utt.source, utt.text, utt.heard, utt.interrupted, utt.at],
        );
        const insertedId = Number(this.store.get("SELECT last_insert_rowid() AS id")?.id ?? 0);
        const localSeq = this.store.nextCompanionSeq();
        this.store.run(
          `INSERT INTO utterance_sync (
             utterance_id, original_utterance_id, conversation_id, role, client_turn_id, device_id, server_seq, origin_at, deleted_at
           ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, NULL)`,
          [insertedId, utt.id, utt.conversationId, utt.role, utt.clientTurnId, localSeq, utt.originAt],
        );
        uttMap[cloudKey] = insertedId;
      }

      const mapKeys = Object.keys(uttMap);
      if (mapKeys.length > 20_000) {
        for (const k of mapKeys.slice(0, mapKeys.length - 20_000)) delete uttMap[k];
      }
      setMetaKey(this.store, META_CLOUD_UTT_MAP, JSON.stringify(uttMap));

      const prevSeq = Number(this.store.getMeta(META_CLOUD_SEQ) ?? 0);
      const prevSess = Number(this.store.getMeta(META_CLOUD_SESS_CURSOR) ?? 0);
      setMetaKey(this.store, META_CLOUD_SEQ, String(Math.max(prevSeq, delta.serverSeq)));
      setMetaKey(this.store, META_CLOUD_SESS_CURSOR, String(Math.max(prevSess, delta.nextSessionCursor)));
    });

    return { erasedMemories, wipedApplied };
  }
}
