import type { AncillaStore, SessionRecord } from "@ancilla/daemon";
import type { CompanionDeviceStore } from "../companion/store.js";
import type { WriteCard } from "../connectors/gate.js";
import type { AuthorizationHub, PendingAuthorizationView } from "./launcher.js";
import { listUserModelBlocks, type UserModelBlockView } from "./graph.js";
import type { AssistantService } from "./service.js";
import { ValidationError } from "./store.js";
import { awaitsApproval } from "./tasks.js";
import type { AssistantProfile, Goal } from "./types.js";

/**
 * Idempotent bidirectional delta sync between desktop (`assistant.db` + `ancilla.db`)
 * and paired Android Companion devices.
 */

export interface MemoryItemDelta {
  id: string;
  kind: string;
  scope: { kind: string; key: string };
  status: string;
  slot: string | null;
  pinned: boolean;
  text: string;
  basis: string;
  confidence: number;
  observedAt: number;
  validFrom: number | null;
  validTo: number | null;
  dueAt: number | null;
  commitment: string | null;
  rev: number;
  createdAt: number;
  updatedAt: number;
}

export interface ConversationSyncRecord {
  id: string;
  title: string;
  project: string | null;
  museSession: string | null;
  startedAt: number;
  updatedAt: number;
  turns: number;
  deleted: boolean;
}

export interface UtteranceSyncRecord {
  id: number;
  conversationId: string;
  turn: number;
  role: "user" | "assistant";
  source: string;
  text: string;
  heard: string | null;
  interrupted: number;
  at: number;
  clientTurnId: string | null;
  deviceId: string | null;
  serverSeq: number;
  originAt: number | null;
  deletedAt: number | null;
}

export interface PendingTaskApprovalView {
  taskId: string;
  title: string;
  status: string;
  reason: string;
  stepId?: string;
  approvalHash?: string;
}

export interface SessionApprovalView {
  sessionId: string;
  approvalId: string;
  requirementId: unknown;
  params: Record<string, unknown>;
}

export interface CompanionSyncResponse {
  serverSeq: number;
  hasMore: boolean;
  wipeBefore: number;
  wipeConversationsBefore: number;
  profile: AssistantProfile;
  memoryItems: MemoryItemDelta[];
  memoryTombstones: string[];
  deletedMemoryIds: string[];
  tombstoneKey?: string | null;
  userModelBlocks: UserModelBlockView[];
  goals: Goal[];
  conversations: ConversationSyncRecord[];
  utterances: UtteranceSyncRecord[];
  sessions: Record<string, unknown>[];
  sessionEvents: Array<{ rowid: number; sessionId: string; seq: number; method: string; params: Record<string, unknown>; at: string }>;
  deletedSessions: string[];
  nextSessionCursor: number;
  pendingApprovals: PendingAuthorizationView[];
  pendingTaskApprovals: PendingTaskApprovalView[];
  sessionApprovals: SessionApprovalView[];
  pendingConnectorApprovals?: WriteCard[];
  pendingConnectorProposals?: WriteCard[];
}

export interface CompanionSyncTurnInput {
  clientTurnId: string;
  conversationId: string;
  project?: string | null;
  title?: string | null;
  museSessionId?: string | null;
  parentServerSeq: number;
  originAt: number;
  userText: string;
  assistantText: string;
  heard?: string | number | null;
  interrupted: boolean;
}

export interface CompanionCommittedTurn {
  clientTurnId: string;
  conversationId: string;
  serverSeq: number;
  turnNumbers: number[];
  deduplicated: boolean;
  skipped?: "deleted_or_wiped";
}

export interface CompanionSyncDeps {
  assistant: AssistantService;
  daemonStore: AncillaStore;
  companionStore: CompanionDeviceStore;
  authorizations: AuthorizationHub | null;
  sessionSummary: (session: SessionRecord, cwd: string) => Record<string, unknown>;
  sessionApprovals: () => SessionApprovalView[];
  connectorApprovals?: () => WriteCard[];
  connectorProposals?: () => WriteCard[];
  offsetMinutes: () => number;
  emit: (event: Record<string, unknown>) => void;
  notifySessionsChange: () => void;
}

const TITLE_CHARS = 60;
const MAX_TURN_TEXT_CHARS = 32_000;
const MAX_BATCH_TURNS = 100;

function titleOf(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= TITLE_CHARS ? flat : `${flat.slice(0, TITLE_CHARS - 1).trimEnd()}…`;
}

function toMemoryDelta(r: Record<string, unknown>): MemoryItemDelta {
  return {
    id: String(r.id),
    kind: String(r.kind),
    scope: { kind: String(r.scope_kind), key: String(r.scope_key) },
    status: String(r.status),
    slot: r.slot === null || r.slot === undefined ? null : String(r.slot),
    pinned: Number(r.pinned ?? 0) === 1,
    text: String(r.text ?? ""),
    basis: String(r.basis),
    confidence: Number(r.confidence ?? 0.5),
    observedAt: Number(r.observed_at),
    validFrom: r.valid_from === null || r.valid_from === undefined ? null : Number(r.valid_from),
    validTo: r.valid_to === null || r.valid_to === undefined ? null : Number(r.valid_to),
    dueAt: r.due_at === null || r.due_at === undefined ? null : Number(r.due_at),
    commitment: r.commitment === null || r.commitment === undefined ? null : String(r.commitment),
    rev: Number(r.rev ?? 1),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function toConversationRecord(r: Record<string, unknown>): ConversationSyncRecord {
  return {
    id: String(r.id),
    title: String(r.title ?? ""),
    project: r.project === null || r.project === undefined ? null : String(r.project),
    museSession: r.muse_session === null || r.muse_session === undefined ? null : String(r.muse_session),
    startedAt: Number(r.started_at),
    updatedAt: Number(r.updated_at),
    turns: Number(r.turns ?? 0),
    deleted: false,
  };
}

export function pullCompanionSync(
  deps: CompanionSyncDeps,
  params: { sinceSeq: number; sessionCursor: number; limit?: number; deviceId?: string | null },
): CompanionSyncResponse {
  const store = deps.assistant.store;
  const sinceSeq = Math.max(0, Math.floor(params.sinceSeq));
  const sessionCursor = Math.max(0, Math.floor(params.sessionCursor));
  const limit = Math.max(1, Math.min(1999, Math.floor(params.limit ?? 500)));

  const headSeq = Number(store.getMeta("companion_seq") ?? 0);
  const rawUtterances = store.all(
    `SELECT us.id AS sync_id, us.utterance_id, us.original_utterance_id, us.conversation_id, us.role AS sync_role,
            us.client_turn_id, us.device_id, us.server_seq, us.origin_at, us.deleted_at,
            u.turn, u.source, u.text, u.heard, u.interrupted, u.at
     FROM utterance_sync us
     LEFT JOIN utterances u ON u.id = us.utterance_id
     WHERE us.server_seq > ?
     ORDER BY us.server_seq ASC
     LIMIT ?`,
    [sinceSeq, limit + 1],
  );
  const hasMoreUtterances = rawUtterances.length > limit;
  const pageUtterances = hasMoreUtterances ? rawUtterances.slice(0, limit) : rawUtterances;

  const utterances: UtteranceSyncRecord[] = pageUtterances.map((r) => {
    const isDeleted = r.deleted_at !== null && r.deleted_at !== undefined;
    const hasUtterance = !isDeleted && r.utterance_id !== null && r.utterance_id !== undefined;
    const role = String(r.sync_role) === "assistant" ? "assistant" : "user";
    return {
      id: Number(r.original_utterance_id),
      conversationId: String(r.conversation_id),
      turn: hasUtterance ? Number(r.turn ?? 0) : 0,
      role,
      source: hasUtterance && r.source !== null && r.source !== undefined ? String(r.source) : "voice",
      text: hasUtterance ? String(r.text ?? "") : "",
      heard: hasUtterance && r.heard !== null && r.heard !== undefined ? String(r.heard) : null,
      interrupted: hasUtterance ? Number(r.interrupted ?? 0) : 0,
      at: hasUtterance ? Number(r.at ?? r.origin_at ?? 0) : Number(r.origin_at ?? r.deleted_at ?? 0),
      clientTurnId: r.client_turn_id === null || r.client_turn_id === undefined ? null : String(r.client_turn_id),
      deviceId: r.device_id === null || r.device_id === undefined ? null : String(r.device_id),
      serverSeq: Number(r.server_seq),
      originAt: r.origin_at === null || r.origin_at === undefined ? null : Number(r.origin_at),
      deletedAt: r.deleted_at === null || r.deleted_at === undefined ? null : Number(r.deleted_at),
    };
  });

  const lastUttSeq = utterances.length > 0 ? utterances[utterances.length - 1]!.serverSeq : sinceSeq;
  const pageServerSeq = hasMoreUtterances ? Math.max(sinceSeq, lastUttSeq) : Math.max(sinceSeq, headSeq);

  const memoryItems: MemoryItemDelta[] =
    sinceSeq === 0
      ? store.all("SELECT * FROM memory_items WHERE assistant_id = 'default' AND status != 'deleted' ORDER BY updated_at ASC").map(toMemoryDelta)
      : (() => {
          const ids = store
            .all(
              "SELECT DISTINCT entity_id FROM companion_sync_log WHERE entity_kind = 'memory_item' AND server_seq > ? AND server_seq <= ?",
              [sinceSeq, pageServerSeq],
            )
            .map((r) => String(r.entity_id));
          if (ids.length === 0) return [];
          const deltas: MemoryItemDelta[] = [];
          for (let i = 0; i < ids.length; i += 400) {
            const batch = ids.slice(i, i + 400);
            const marks = batch.map(() => "?").join(",");
            for (const row of store.all(`SELECT * FROM memory_items WHERE id IN (${marks})`, batch)) {
              deltas.push(toMemoryDelta(row));
            }
          }
          deltas.sort((a, b) => a.updatedAt - b.updatedAt || a.id.localeCompare(b.id));
          return deltas;
        })();

  const tombstoneKey = store.getMeta("companion_tombstone_key") || null;

  const memoryTombstones: string[] =
    sinceSeq === 0
      ? store
          .all("SELECT DISTINCT entity_id FROM companion_sync_log WHERE entity_kind = 'companion_tombstone' ORDER BY server_seq ASC")
          .map((r) => String(r.entity_id))
      : store
          .all(
            "SELECT DISTINCT entity_id FROM companion_sync_log WHERE entity_kind = 'companion_tombstone' AND server_seq > ? AND server_seq <= ? ORDER BY server_seq ASC",
            [sinceSeq, pageServerSeq],
          )
          .map((r) => String(r.entity_id));

  const deletedMemoryIds: string[] =
    sinceSeq === 0
      ? store
          .all("SELECT id FROM memory_items WHERE assistant_id = 'default' AND status = 'deleted' ORDER BY updated_at ASC")
          .map((r) => String(r.id))
      : store
          .all(
            "SELECT DISTINCT entity_id FROM companion_sync_log WHERE entity_kind = 'memory_item' AND action = 'delete' AND server_seq > ? AND server_seq <= ?",
            [sinceSeq, pageServerSeq],
          )
          .map((r) => String(r.entity_id));

  const conversations: ConversationSyncRecord[] =
    sinceSeq === 0
      ? store.all("SELECT * FROM conversations ORDER BY updated_at DESC").map(toConversationRecord)
      : (() => {
          const touched = store.all(
            "SELECT DISTINCT entity_id FROM companion_sync_log WHERE entity_kind = 'conversation' AND server_seq > ? AND server_seq <= ?",
            [sinceSeq, pageServerSeq],
          );
          const out: ConversationSyncRecord[] = [];
          for (const row of touched) {
            const cid = String(row.entity_id);
            const conv = store.get("SELECT * FROM conversations WHERE id = ?", [cid]);
            if (conv) {
              out.push(toConversationRecord(conv));
            } else {
              out.push({
                id: cid,
                title: "",
                project: null,
                museSession: null,
                startedAt: 0,
                updatedAt: 0,
                turns: 0,
                deleted: true,
              });
            }
          }
          return out;
        })();

  const sessions = deps.daemonStore
    .listFolders({ includeGeneral: true })
    .flatMap((p) =>
      deps.daemonStore
        .listSessionsByProject(p.id, { includeArchived: true })
        .filter((s) => s.origin !== "research-worker")
        .map((s) => deps.sessionSummary(s, p.cwd)),
    );

  const rawSessionEvents = deps.daemonStore.listSessionEventsAfter(sessionCursor, limit + 1);
  const hasMoreSessions = rawSessionEvents.length > limit;
  const sessionEvents = hasMoreSessions ? rawSessionEvents.slice(0, limit) : rawSessionEvents;
  const hasMore = hasMoreUtterances || hasMoreSessions;
  const deletedSessions = deps.daemonStore.listDeletedSessionIds();
  const nextSessionCursor = sessionEvents.length > 0 ? sessionEvents[sessionEvents.length - 1]!.rowid : sessionCursor;

  const pendingApprovals = deps.authorizations?.list() ?? [];
  const pendingTaskApprovals: PendingTaskApprovalView[] = deps.assistant.tasks
    .list("all", 100)
    .filter(awaitsApproval)
    .map((task) => {
      const cap = deps.assistant.tasks.pendingCapabilityApproval(task.id);
      return {
        taskId: task.id,
        title: task.title,
        status: task.status,
        reason: task.reason,
        ...(cap ? { stepId: cap.stepId, approvalHash: cap.hash } : {}),
      };
    });

  if (params.deviceId) {
    deps.companionStore.updateSyncCursor(store, params.deviceId, pageServerSeq);
  }

  return {
    serverSeq: pageServerSeq,
    hasMore,
    wipeBefore: Number(store.getMeta("wipe_before") ?? 0),
    wipeConversationsBefore: Number(store.getMeta("wipe_conversations_before") ?? 0),
    profile: store.getProfile(),
    memoryItems,
    memoryTombstones,
    deletedMemoryIds,
    ...(tombstoneKey ? { tombstoneKey } : {}),
    userModelBlocks: listUserModelBlocks(store),
    goals: store.listGoals(),
    conversations,
    utterances,
    sessions,
    sessionEvents,
    deletedSessions,
    nextSessionCursor,
    pendingApprovals,
    pendingTaskApprovals,
    sessionApprovals: deps.sessionApprovals(),
    ...(deps.connectorApprovals ? { pendingConnectorApprovals: deps.connectorApprovals() } : {}),
    ...(deps.connectorProposals ? { pendingConnectorProposals: deps.connectorProposals() } : {}),
  };
}

function validateTurnInput(raw: unknown, idx: number): CompanionSyncTurnInput {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ValidationError(`turns[${idx}]`, "turn must be an object");
  }
  const t = raw as Record<string, unknown>;
  const clientTurnId = typeof t.clientTurnId === "string" ? t.clientTurnId.trim() : "";
  if (clientTurnId.length < 1 || clientTurnId.length > 128) {
    throw new ValidationError(`turns[${idx}].clientTurnId`, "clientTurnId must be 1..128 characters");
  }
  const conversationId = typeof t.conversationId === "string" ? t.conversationId.trim() : "";
  if (conversationId.length < 1 || conversationId.length > 80) {
    throw new ValidationError(`turns[${idx}].conversationId`, "conversationId must be 1..80 characters");
  }
  const originAt = typeof t.originAt === "number" && Number.isFinite(t.originAt) && t.originAt > 0 ? t.originAt : 0;
  if (originAt <= 0) {
    throw new ValidationError(`turns[${idx}].originAt`, "originAt must be a positive timestamp");
  }
  const parentServerSeq =
    typeof t.parentServerSeq === "number" && Number.isFinite(t.parentServerSeq) && t.parentServerSeq >= 0
      ? Math.floor(t.parentServerSeq)
      : 0;
  const userText = typeof t.userText === "string" ? t.userText : "";
  const assistantText = typeof t.assistantText === "string" ? t.assistantText : "";
  if (userText.length > MAX_TURN_TEXT_CHARS || assistantText.length > MAX_TURN_TEXT_CHARS) {
    throw new ValidationError(`turns[${idx}]`, `turn text exceeds ${MAX_TURN_TEXT_CHARS} characters`);
  }
  const interrupted = Boolean(t.interrupted);
  if (userText.trim() === "" && assistantText.trim() === "" && !interrupted) {
    throw new ValidationError(`turns[${idx}]`, "turn must include userText, assistantText, or interrupted");
  }
  let heard: string | number | null = null;
  if (typeof t.heard === "string") heard = t.heard.slice(0, MAX_TURN_TEXT_CHARS);
  else if (typeof t.heard === "number" && Number.isFinite(t.heard) && t.heard >= 0) heard = t.heard;

  return {
    clientTurnId,
    conversationId,
    project: typeof t.project === "string" && t.project.trim() ? t.project.trim().slice(0, 500) : null,
    title: typeof t.title === "string" && t.title.trim() ? t.title.trim().slice(0, 200) : null,
    museSessionId: typeof t.museSessionId === "string" && t.museSessionId.trim() ? t.museSessionId.trim().slice(0, 120) : null,
    parentServerSeq,
    originAt,
    userText,
    assistantText,
    heard,
    interrupted,
  };
}

export function commitCompanionTurns(
  deps: CompanionSyncDeps,
  deviceId: string,
  rawTurns: unknown,
): { ok: true; serverSeq: number; committed: CompanionCommittedTurn[] } {
  if (!Array.isArray(rawTurns)) {
    throw new ValidationError("turns", "turns must be an array");
  }
  if (rawTurns.length > MAX_BATCH_TURNS) {
    throw new ValidationError("turns", `at most ${MAX_BATCH_TURNS} turns per sync batch`);
  }
  const turns = rawTurns.map((raw, i) => validateTurnInput(raw, i));
  const store = deps.assistant.store;
  if (!deps.companionStore.hasDevice(store, deviceId)) {
    throw new ValidationError("deviceId", "Unknown paired deviceId.");
  }

  interface SideEffectItem {
    turn: CompanionSyncTurnInput;
    effectiveOriginAt: number;
    captureObservedAt: number;
    disallowTombstoneOverride: boolean;
    normalizedHeard: string | null;
    userUtteranceId: number | null;
    assistantUtteranceId: number | null;
    turnNumber: number;
    serverSeq: number;
    convMuseSession: string | null;
    project: string | null;
  }

  const sideEffects: SideEffectItem[] = [];
  const committed: CompanionCommittedTurn[] = [];

  const finalSeq = store.write(() => {
    const serverNow = store.now();
    const wipeBefore = Number(store.getMeta("wipe_before") ?? 0);
    const wipeConversationsBefore = Number(store.getMeta("wipe_conversations_before") ?? 0);

    for (const turn of turns) {
      const effectiveOriginAt = Math.min(turn.originAt, serverNow + 60_000);
      const clockSkewedFuture = turn.originAt > serverNow;
      let captureObservedAt = Math.min(effectiveOriginAt, serverNow);
      if (wipeBefore > 0 && clockSkewedFuture && serverNow - (turn.originAt - serverNow) <= wipeBefore) {
        captureObservedAt = Math.min(captureObservedAt, wipeBefore);
      }
      const normalizedHeard =
        typeof turn.heard === "string"
          ? turn.heard
          : typeof turn.heard === "number"
            ? turn.assistantText.slice(0, Math.floor(turn.heard))
            : null;

      // 1. Strict idempotency on (deviceId, clientTurnId)
      const existingRows = store.all(
        `SELECT us.utterance_id, us.conversation_id, us.server_seq, u.turn
         FROM utterance_sync us
         LEFT JOIN utterances u ON u.id = us.utterance_id
         WHERE us.device_id = ? AND us.client_turn_id = ?
         ORDER BY us.server_seq ASC`,
        [deviceId, turn.clientTurnId],
      );
      if (existingRows.length > 0) {
        const maxSeq = Math.max(...existingRows.map((r) => Number(r.server_seq)));
        const turnNumbers = [
          ...new Set(
            existingRows
              .map((r) => (r.turn === null || r.turn === undefined ? null : Number(r.turn)))
              .filter((n): n is number => n !== null),
          ),
        ];
        committed.push({
          clientTurnId: turn.clientTurnId,
          conversationId: String(existingRows[0]!.conversation_id),
          serverSeq: maxSeq,
          turnNumbers,
          deduplicated: true,
        });
        continue;
      }

      // 2. Wipe & deleted-conversation anti-resurrection guard
      const latestConvLog = store.get(
        "SELECT action FROM companion_sync_log WHERE entity_kind = 'conversation' AND entity_id = ? ORDER BY server_seq DESC LIMIT 1",
        [turn.conversationId],
      );
      const isConvDeleted = latestConvLog && String(latestConvLog.action) === "delete";
      if ((wipeConversationsBefore > 0 && effectiveOriginAt <= wipeConversationsBefore) || isConvDeleted) {
        const headSeq = Number(store.getMeta("companion_seq") ?? 0);
        committed.push({
          clientTurnId: turn.clientTurnId,
          conversationId: turn.conversationId,
          serverSeq: headSeq,
          turnNumbers: [],
          deduplicated: false,
          skipped: "deleted_or_wiped",
        });
        continue;
      }

      // 3. Ensure conversation row exists
      const now = store.now();
      const conv = store.get("SELECT title, project, muse_session FROM conversations WHERE id = ?", [turn.conversationId]);
      const project = conv ? (typeof conv.project === "string" ? conv.project : null) : turn.project ?? null;
      const matchingThread = (id: string | null): string | null => {
        const thread = id ? deps.daemonStore.findSession(id) : null;
        return thread && (thread.session.generalWorkspace ? null : thread.cwd) === project ? thread.session.id : null;
      };
      const previous = typeof conv?.muse_session === "string" ? conv.muse_session : null;
      const convMuseSession = matchingThread(previous) ?? matchingThread(turn.museSessionId ?? null);
      if (!conv) {
        store.run(
          "INSERT INTO conversations (id, title, project, muse_session, started_at, updated_at, turns) VALUES (?, ?, ?, ?, ?, ?, 0)",
          [turn.conversationId, titleOf(turn.title || turn.userText), project, convMuseSession, effectiveOriginAt, now],
        );
      } else {
        if (previous !== convMuseSession) {
          store.run("UPDATE conversations SET muse_session = ? WHERE id = ?", [convMuseSession, turn.conversationId]);
        }
        if (String(conv.title ?? "") === "" && turn.userText.trim() !== "") {
          store.run("UPDATE conversations SET title = ? WHERE id = ?", [titleOf(turn.title || turn.userText), turn.conversationId]);
        }
      }

      const maxTurnRow = store.get("SELECT COALESCE(MAX(turn), 0) AS max_turn FROM utterances WHERE conversation_id = ?", [turn.conversationId]);
      const turnNumber = Number(maxTurnRow?.max_turn ?? 0) + 1;
      const turnNumbers: number[] = [];
      let latestSeq = Number(store.getMeta("companion_seq") ?? 0);
      let userUtteranceId: number | null = null;
      let assistantUtteranceId: number | null = null;

      if (turn.userText.trim() !== "") {
        store.run(
          "INSERT INTO utterances (conversation_id, turn, role, source, text, heard, interrupted, at) VALUES (?, ?, 'user', 'voice', ?, NULL, 0, ?)",
          [turn.conversationId, turnNumber, turn.userText, captureObservedAt],
        );
        userUtteranceId = Number(store.get("SELECT last_insert_rowid() AS id")?.id ?? 0);
        latestSeq = store.nextCompanionSeq();
        store.run(
          "INSERT INTO utterance_sync (utterance_id, original_utterance_id, conversation_id, role, client_turn_id, device_id, server_seq, origin_at, deleted_at) VALUES (?, ?, ?, 'user', ?, ?, ?, ?, NULL)",
          [userUtteranceId, userUtteranceId, turn.conversationId, turn.clientTurnId, deviceId, latestSeq, effectiveOriginAt],
        );
        turnNumbers.push(turnNumber);
      }

      if (turn.assistantText.trim() !== "" || turn.interrupted) {
        store.run(
          "INSERT INTO utterances (conversation_id, turn, role, source, text, heard, interrupted, at) VALUES (?, ?, 'assistant', 'voice', ?, ?, ?, ?)",
          [turn.conversationId, turnNumber, turn.assistantText, normalizedHeard, turn.interrupted ? 1 : 0, captureObservedAt],
        );
        assistantUtteranceId = Number(store.get("SELECT last_insert_rowid() AS id")?.id ?? 0);
        latestSeq = store.nextCompanionSeq();
        store.run(
          "INSERT INTO utterance_sync (utterance_id, original_utterance_id, conversation_id, role, client_turn_id, device_id, server_seq, origin_at, deleted_at) VALUES (?, ?, ?, 'assistant', ?, ?, ?, ?, NULL)",
          [assistantUtteranceId, assistantUtteranceId, turn.conversationId, turn.clientTurnId, deviceId, latestSeq, effectiveOriginAt],
        );
        if (!turnNumbers.includes(turnNumber)) turnNumbers.push(turnNumber);
      }

      store.run("UPDATE conversations SET updated_at = ?, turns = turns + 1 WHERE id = ?", [now, turn.conversationId]);
      store.recordSyncLog("conversation", turn.conversationId, "upsert", now);

      committed.push({
        clientTurnId: turn.clientTurnId,
        conversationId: turn.conversationId,
        serverSeq: latestSeq,
        turnNumbers,
        deduplicated: false,
      });

      sideEffects.push({
        turn,
        effectiveOriginAt,
        captureObservedAt,
        disallowTombstoneOverride: clockSkewedFuture,
        normalizedHeard,
        userUtteranceId,
        assistantUtteranceId,
        turnNumber,
        serverSeq: latestSeq,
        convMuseSession,
        project,
      });
    }

    const headSeq = Number(store.getMeta("companion_seq") ?? 0);
    if (sideEffects.length > 0) {
      deps.companionStore.touchLastSeen(store, deviceId);
    }
    return headSeq;
  });

  // Post-commit side effects: memory/episodic capture (no LLM inference) & optional muse_session mirror
  let anyDurableMemory = false;
  let mirroredAnySession = false;
  const offsetMinutes = deps.offsetMinutes();

  for (const fx of sideEffects) {
    if (fx.userUtteranceId !== null && fx.turn.userText.trim() !== "") {
      try {
        const cap = store.capture({
          message: fx.turn.userText,
          sourceKey: `companion:${deviceId}:${fx.turn.clientTurnId}:user`,
          ctx: {
            role: "user",
            sourceKind: "voice_utterance",
            sessionId: fx.turn.conversationId,
            thread: fx.turn.conversationId,
            itemId: String(fx.userUtteranceId),
            turnId: fx.turn.clientTurnId,
            observedAt: fx.captureObservedAt,
            now: fx.captureObservedAt,
            disallowTombstoneOverride: fx.disallowTombstoneOverride,
            offsetMinutes,
            ...(fx.project ? { project: fx.project } : {}),
          },
        });
        if (cap.durable) anyDurableMemory = true;
      } catch {
        /* capture must not fail committed sync */
      }

      try {
        const ing = deps.assistant.eventIngestor.ingestTurnEvent({
          stream: "assistant:utterances",
          sourceKey: `utterance:${fx.userUtteranceId}`,
          role: "user",
          text: fx.turn.userText,
          occurredAt: fx.captureObservedAt,
          conversationId: fx.turn.conversationId,
          utteranceId: fx.userUtteranceId,
          project: fx.project,
        });
        if (ing.capturedIds.length > 0) anyDurableMemory = true;
      } catch {
        /* ingest must not fail committed sync */
      }
    }

    if (fx.assistantUtteranceId !== null) {
      const spokenText = fx.turn.interrupted ? (fx.normalizedHeard ?? "").trim() : fx.turn.assistantText.trim();
      if (spokenText.length >= 3) {
        try {
          deps.assistant.eventIngestor.ingestTurnEvent({
            stream: "assistant:utterances",
            sourceKey: `utterance:${fx.assistantUtteranceId}`,
            role: "assistant",
            text: spokenText,
            occurredAt: fx.captureObservedAt,
            conversationId: fx.turn.conversationId,
            utteranceId: fx.assistantUtteranceId,
            project: fx.project,
          });
        } catch {
          /* ingest must not fail committed sync */
        }
      }
    }

    if (fx.convMuseSession) {
      const museSid = fx.convMuseSession;
      try {
        const existingSession = deps.daemonStore.getSession(museSid);
        if (existingSession && !deps.daemonStore.isSessionDeleted(museSid)) {
          const alreadyMirrored = deps.daemonStore
            .listSessionEvents(museSid)
            .some((ev) => ev.params?.["clientTurnId"] === fx.turn.clientTurnId);
          if (!alreadyMirrored) {
            const originIso = new Date(fx.effectiveOriginAt).toISOString();
            const mirrorTurnId = `companion:${deviceId}:${fx.turn.clientTurnId}`;
            deps.daemonStore.transaction(() => {
              if (fx.turn.userText.trim() !== "") {
                deps.daemonStore.appendSessionEvent(
                  museSid,
                  "item/completed",
                  {
                    sessionId: museSid,
                    turnId: mirrorTurnId,
                    clientTurnId: fx.turn.clientTurnId,
                    deviceId,
                    item: {
                      itemId: `cu_${fx.turn.clientTurnId}`,
                      kind: "userMessage",
                      text: fx.turn.userText,
                      displayText: fx.turn.userText,
                      source: "companion-offline",
                    },
                  },
                  originIso,
                );
              }
              const assistantDisplay = fx.turn.interrupted
                ? (fx.normalizedHeard ?? fx.turn.assistantText)
                : fx.turn.assistantText;
              if (assistantDisplay.trim() !== "" || fx.turn.interrupted) {
                deps.daemonStore.appendSessionEvent(
                  museSid,
                  "item/completed",
                  {
                    sessionId: museSid,
                    turnId: mirrorTurnId,
                    clientTurnId: fx.turn.clientTurnId,
                    deviceId,
                    item: {
                      itemId: `ca_${fx.turn.clientTurnId}`,
                      kind: "agentMessage",
                      text: assistantDisplay,
                      interrupted: fx.turn.interrupted,
                      source: "companion-offline",
                    },
                  },
                  originIso,
                );
              }
              deps.daemonStore.finishTurn(mirrorTurnId, museSid, fx.turn.interrupted ? "interrupted" : "completed");
            });
            mirroredAnySession = true;
          }
        }
      } catch {
        /* session mirror is best-effort after durable assistant.db commit */
      }
    }

    deps.emit({
      type: "companion-turn",
      conversationId: fx.turn.conversationId,
      serverSeq: fx.serverSeq,
      turn: fx.turnNumber,
      source: "companion-sync",
    });
    deps.emit({
      type: "assistant",
      reason: "conversation",
      epoch: store.epoch(),
      conversationId: fx.turn.conversationId,
      serverSeq: fx.serverSeq,
    });
  }

  if (anyDurableMemory) {
    deps.assistant.announce({ reason: "memory" });
  }
  if (mirroredAnySession) {
    deps.notifySessionsChange();
  }

  return { ok: true, serverSeq: finalSeq, committed };
}
