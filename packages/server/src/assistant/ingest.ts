import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { extractImplicitCandidates } from "./extract.js";
import { hasGraphSchema, recordMemScene, recordUserModelObservation } from "./graph.js";
import { looksSecret, redactSecrets } from "./secrets.js";
import type { MemoryStore } from "./store.js";
import { fold, identifiersOf, squash } from "./text.js";
import { GLOBAL, type Scope } from "./types.js";

/**
 * Noise-Filtered Cross-Store `EventIngestor`.
 *
 * Keeps `ancilla.db` and `assistant.db` strictly separate while incrementally tailing settled user prompts,
 * final turn summaries, completed `research_runs`, `tasks`, and `utterances` via `ingest_cursors`.
 * Enforces 3-layer anti-resurrection (`ingest_cursors` watermark + `ts <= wipe_before` gate + salted `src\0...`
 * source-turn and content HMAC tombstones).
 */

function eventScope(project?: string | null, thread?: string | null): Scope {
  if (project) return { kind: "project", key: project };
  return thread ? { kind: "thread", key: thread } : GLOBAL;
}

export interface EpisodicEventView {
  id: string;
  stream: string;
  sourceKey: string;
  sessionId: string | null;
  conversationId: string | null;
  utteranceId: number | null;
  sourceId: string | null;
  scope: Scope;
  actor: string;
  kind: string;
  summary: string;
  identifiers: string[];
  occurredAt: number;
  createdAt: number;
}

export interface IngestBatchResult {
  ingestedEvents: number;
  capturedMemories: number;
  scenesCreated: number;
}

function episodicId(): string {
  return `ep_${randomBytes(8).toString("hex")}`;
}

function parseIsoMs(raw: unknown, fallback: number): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function clampPendingTimestamp(rawAt: number, now: number, wipeBefore: number): number {
  let at = Math.min(rawAt, now);
  if (wipeBefore > 0 && rawAt > now && now - (rawAt - now) <= wipeBefore) {
    at = Math.min(at, wipeBefore);
  }
  return at;
}

function inferUserModelBlock(text: string): { blockKey: string; claimKey: string } | null {
  const lower = text.toLowerCase();
  if (/\b(?:short|concise|brief|terse|detailed|verbose|tone|language|portuguese|english|spanish|emoji)\b/.test(lower)) {
    return { blockKey: "communication_style", claimKey: fold(text).slice(0, 48) };
  }
  if (/\b(?:tabs|spaces|indent|typescript|rust|python|vitest|jest|pytest|commit|rebase|squash|merge|lint)\b/.test(lower)) {
    return { blockKey: "coding_conventions", claimKey: fold(text).slice(0, 48) };
  }
  if (/\b(?:pnpm|npm|yarn|bun|branch|deploy|verify|check|docker|ci)\b/.test(lower)) {
    return { blockKey: "workflow_preferences", claimKey: fold(text).slice(0, 48) };
  }
  if (/\b(?:timezone|standup|meeting|allergic|work at|live in|based in)\b/.test(lower)) {
    return { blockKey: "personal_context", claimKey: fold(text).slice(0, 48) };
  }
  return null;
}

export class EventIngestor {
  constructor(
    private readonly store: MemoryStore,
    private readonly opts: {
      ancillaDbPath?: string | null;
      offsetMinutes?: () => number;
      log?: (line: string) => void;
    } = {},
  ) {}

  private hasTables(): boolean {
    return this.store.schema().version >= 8;
  }

  private cursorFor(stream: string): { lastRowid: number; lastTs: number } {
    if (this.store.schema().version < 7) return { lastRowid: 0, lastTs: 0 };
    const row = this.store.get("SELECT last_rowid, last_ts FROM ingest_cursors WHERE stream = ?", [stream]);
    return {
      lastRowid: Number(row?.last_rowid ?? 0),
      lastTs: Number(row?.last_ts ?? 0),
    };
  }

  private saveCursor(stream: string, lastRowid: number, lastTs: number): void {
    if (this.store.schema().version < 7) return;
    const now = this.store.now();
    this.store.run(
      "INSERT INTO ingest_cursors (stream, last_rowid, last_ts, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(stream) DO UPDATE SET last_rowid = MAX(ingest_cursors.last_rowid, excluded.last_rowid), last_ts = MAX(ingest_cursors.last_ts, excluded.last_ts), updated_at = excluded.updated_at",
      [stream, lastRowid, lastTs, now],
    );
  }

  /** Layer-1 `wipe()` defense: advances all `ingest_cursors` to current head across `ancilla.db` and `assistant.db`. */
  fastForwardToHead(): void {
    if (this.store.schema().version < 7) return;
    const now = this.store.now();
    this.store.write(() => {
      const maxUtterance = Number(this.store.get("SELECT COALESCE(MAX(id), 0) AS m FROM utterances")?.m ?? 0);
      const maxTask = Number(this.store.get("SELECT COALESCE(MAX(rowid), 0) AS m FROM tasks")?.m ?? 0);
      this.saveCursor("assistant:utterances", maxUtterance, now);
      this.saveCursor("assistant:tasks", maxTask, now);

      const ancillaPath = this.opts.ancillaDbPath;
      if (ancillaPath && ancillaPath !== ":memory:" && existsSync(ancillaPath)) {
        let ext: DatabaseSync | null = null;
        try {
          ext = new DatabaseSync(ancillaPath, { readOnly: true });
          const maxSe = Number((ext.prepare("SELECT COALESCE(MAX(rowid), 0) AS m FROM session_events").get() as { m?: number } | undefined)?.m ?? 0);
          const maxRr = Number((ext.prepare("SELECT COALESCE(MAX(rowid), 0) AS m FROM research_runs").get() as { m?: number } | undefined)?.m ?? 0);
          this.saveCursor("ancilla:session_events", maxSe, now);
          this.saveCursor("ancilla:research_runs", maxRr, now);
        } catch {
          // Best-effort if ancilla.db is not yet initialized.
        } finally {
          ext?.close();
        }
      }
    });
  }

  /**
   * Consolidates a single conversational message or external event into `episodic_events` + `episodic_fts`,
   * Tier-1 standing-safe `memory_items` (`(basis: "inferred", trust: "verified")`), and `UserModel` observations.
   */
  ingestTurnEvent(input: {
    stream: string;
    sourceKey: string;
    role: "user" | "assistant";
    text: string;
    occurredAt: number;
    sessionId?: string | null;
    conversationId?: string | null;
    utteranceId?: number | null;
    project?: string | null;
    kind?: string;
  }): { eventId: string | null; capturedIds: string[] } {
    if (!this.hasTables()) return { eventId: null, capturedIds: [] };
    const profile = this.store.getProfile();
    if (!profile.enabled) return { eventId: null, capturedIds: [] };

    // Layer 2: strict `wipe_before` floor (`<=` rejected).
    const wipeBefore = Number(this.store.getMeta("wipe_before") ?? 0);
    if (wipeBefore > 0 && input.occurredAt <= wipeBefore) {
      return { eventId: null, capturedIds: [] };
    }

    // Layer 3a: salted `src\0...` source-turn tombstone check.
    if (this.store.isSourceTombstoned(input.sourceKey)) {
      return { eventId: null, capturedIds: [] };
    }

    const cleanSummary = squash(redactSecrets(input.text).text).slice(0, 600);
    if (cleanSummary.length < 3 || looksSecret(cleanSummary)) {
      return { eventId: null, capturedIds: [] };
    }

    const thread = input.sessionId ?? input.conversationId ?? undefined;
    const scope = eventScope(input.project, thread);
    // Layer 3b: content tombstone check on the summary itself and every sentence inside it.
    if (this.store.isContentTombstoned(cleanSummary, scope) || this.store.isContentTombstoned(cleanSummary, GLOBAL)) {
      return { eventId: null, capturedIds: [] };
    }

    const existing = this.store.get("SELECT id FROM episodic_events WHERE source_key = ?", [input.sourceKey]);
    if (existing) {
      return { eventId: String(existing.id), capturedIds: [] };
    }

    const candidates =
      input.role === "user"
        ? extractImplicitCandidates(input.text, {
            role: "user",
            sessionId: input.sessionId ?? undefined,
            observedAt: input.occurredAt,
            now: this.store.now(),
            offsetMinutes: this.opts.offsetMinutes ? this.opts.offsetMinutes() : 0,
            project: input.project ?? undefined,
            thread,
          }).filter(
            (cand) =>
              !looksSecret(cand.text) &&
              !this.store.isContentTombstoned(cand.text, cand.scope) &&
              !this.store.isContentTombstoned(cand.text, GLOBAL),
          )
        : [];

    // If any extracted candidate from this turn matches a forgotten memory's tombstone, refuse the whole turn summary too!
    if (
      input.role === "user" &&
      extractImplicitCandidates(input.text, {
        role: "user",
        sessionId: input.sessionId ?? undefined,
        observedAt: input.occurredAt,
        now: this.store.now(),
        offsetMinutes: 0,
        thread,
        project: input.project ?? undefined,
      }).some((c) => this.store.isContentTombstoned(c.text, c.scope) || this.store.isContentTombstoned(c.text, GLOBAL))
    ) {
      return { eventId: null, capturedIds: [] };
    }

    const evId = episodicId();
    const now = this.store.now();
    const ids = identifiersOf(cleanSummary);
    const capturedIds: string[] = [];

    this.store.write(() => {
      this.store.run(
        "INSERT INTO episodic_events (id, stream, source_key, session_id, conversation_id, utterance_id, source_id, scope_kind, scope_key, actor, kind, summary, identifiers, occurred_at, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
          evId,
          input.stream,
          input.sourceKey,
          input.sessionId ?? null,
          input.conversationId ?? null,
          input.utteranceId ?? null,
          scope.kind,
          scope.key,
          input.role,
          input.kind ?? "utterance",
          cleanSummary,
          JSON.stringify(ids),
          input.occurredAt,
          now,
        ],
      );
      const rowidRow = this.store.get("SELECT rowid FROM episodic_events WHERE id = ?", [evId]);
      if (rowidRow?.rowid !== undefined) {
        this.store.run("INSERT INTO episodic_fts (rowid, ref, summary) VALUES (?, ?, ?)", [
          Number(rowidRow.rowid),
          evId,
          cleanSummary,
        ]);
      }

      for (const [idx, cand] of candidates.entries()) {
        // Semantic updates/contradictions against explicit user notes become pending `may-correct` proposals instead of overwriting standing=3 notes.
        const existingSlot =
          cand.slot
            ? this.store.get(
                "SELECT id, text, basis FROM memory_items WHERE status = 'active' AND slot = ? AND scope_kind = ? AND scope_key = ? LIMIT 1",
                [cand.slot, cand.scope.kind, cand.scope.key],
              )
            : null;
        if (existingSlot && String(existingSlot.basis) === "explicit" && fold(String(existingSlot.text)) !== fold(cand.text)) {
          const prop = this.store.propose(
            {
              ...cand,
              intent: "correct",
              about: String(existingSlot.text),
              basis: "inferred",
              source: { ...cand.source, trust: "verified" },
            },
            { sourceKey: `${input.sourceKey}:c${idx}` },
          );
          for (const ch of prop.changes) {
            if (ch.type === "created") capturedIds.push(ch.id);
            if (ch.type === "ambiguous" && ch.pendingId) capturedIds.push(ch.pendingId);
          }
          continue;
        }

        const res = this.store.propose(
          {
            ...cand,
            basis: "inferred",
            source: { ...cand.source, trust: "verified" },
          },
          { sourceKey: `${input.sourceKey}:m${idx}` },
        );
        for (const ch of res.changes) {
          if (ch.type === "ambiguous" && ch.pendingId) {
            capturedIds.push(ch.pendingId);
          } else if (ch.type === "created" || ch.type === "corroborated" || ch.type === "history") {
            capturedIds.push(ch.id);
            const um = inferUserModelBlock(cand.text);
            if (um && ch.type === "created") {
              recordUserModelObservation(this.store, {
                blockKey: um.blockKey,
                sessionId: input.sessionId ?? input.conversationId ?? "default",
                claimKey: um.claimKey,
                claimText: cand.text,
                sourceItemId: ch.id,
                sourceEventId: evId,
                observedAt: input.occurredAt,
              });
            }
          }
        }
      }

      if (input.sessionId) {
        for (const r of this.store.all(
          "SELECT DISTINCT e.item_id FROM memory_evidence e JOIN memory_sources s ON s.id = e.source_id WHERE s.session_id = ? AND ABS(s.observed_at - ?) <= 5000",
          [input.sessionId, input.occurredAt],
        )) {
          const linkedId = String(r.item_id);
          if (!capturedIds.includes(linkedId)) capturedIds.push(linkedId);
        }
      }

      if (capturedIds.length > 0) {
        const artId = `art_${evId}`;
        this.store.run(
          "INSERT OR IGNORE INTO derived_artifacts (id, kind, target_id, scope_kind, scope_key, created_at, updated_at) VALUES (?, 'episodic_event', ?, ?, ?, ?, ?)",
          [artId, evId, scope.kind, scope.key, now, now],
        );
        for (const cid of capturedIds) {
          this.store.run(
            "INSERT OR IGNORE INTO artifact_lineage (artifact_id, source_kind, source_id) VALUES (?, 'memory_item', ?)",
            [artId, cid],
          );
        }
      }
    });

    return { eventId: evId, capturedIds };
  }

  /** Incremental sleep-time ingestion batch across `assistant.db` and `ancilla.db`. */
  ingestPending(batchLimit = 50, signal?: AbortSignal): IngestBatchResult {
    if (!this.hasTables() || !this.store.getProfile().enabled) {
      return { ingestedEvents: 0, capturedMemories: 0, scenesCreated: 0 };
    }
    let ingestedEvents = 0;
    let capturedMemories = 0;
    let scenesCreated = 0;
    const wipeBefore = Number(this.store.getMeta("wipe_before") ?? 0);
    const recentByScope = new Map<string, { scope: Scope; eventIds: string[]; itemIds: string[]; texts: string[]; minAt: number; maxAt: number }>();

    const noteSceneMember = (scope: Scope, evId: string, itemIds: string[], text: string, at: number): void => {
      const k = `${scope.kind}:${scope.key}`;
      const g = recentByScope.get(k) ?? { scope, eventIds: [], itemIds: [], texts: [], minAt: at, maxAt: at };
      g.eventIds.push(evId);
      g.itemIds.push(...itemIds);
      g.texts.push(text.slice(0, 120));
      g.minAt = Math.min(g.minAt, at);
      g.maxAt = Math.max(g.maxAt, at);
      recentByScope.set(k, g);
    };

    // 1. Tail `utterances` in `assistant.db`.
    const uttCur = this.cursorFor("assistant:utterances");
    const utterances = this.store.all(
      "SELECT u.id, u.conversation_id, u.role, u.text, u.at, c.project FROM utterances u JOIN conversations c ON c.id = u.conversation_id WHERE u.id > ? ORDER BY u.id ASC LIMIT ?",
      [uttCur.lastRowid, batchLimit],
    );
    let maxUttId = uttCur.lastRowid;
    let maxUttTs = uttCur.lastTs;
    for (const u of utterances) {
      if (signal?.aborted) break;
      const uid = Number(u.id);
      const now = this.store.now();
      const rawAt = Number(u.at ?? now);
      const at = clampPendingTimestamp(Number.isFinite(rawAt) ? rawAt : now, now, wipeBefore);
      maxUttId = Math.max(maxUttId, uid);
      maxUttTs = Math.max(maxUttTs, at);
      const role = String(u.role) === "user" ? "user" : "assistant";
      const proj = typeof u.project === "string" && u.project ? u.project : null;
      const res = this.ingestTurnEvent({
        stream: "assistant:utterances",
        sourceKey: `utterance:${uid}`,
        role,
        text: String(u.text ?? ""),
        occurredAt: at,
        conversationId: String(u.conversation_id),
        utteranceId: uid,
        project: proj,
      });
      if (res.eventId) {
        ingestedEvents += 1;
        capturedMemories += res.capturedIds.length;
        noteSceneMember(eventScope(proj, String(u.conversation_id)), res.eventId, res.capturedIds, String(u.text ?? ""), at);
      }
    }
    if (maxUttId > uttCur.lastRowid) {
      this.store.write(() => this.saveCursor("assistant:utterances", maxUttId, maxUttTs));
    }

    // 2. Tail completed `tasks` in `assistant.db`.
    const taskCur = this.cursorFor("assistant:tasks");
    const completedTasks = this.store.all(
      "SELECT rowid AS rid, id, title, project, result, finished_at, updated_at FROM tasks WHERE rowid > ? AND status = 'completed' ORDER BY rowid ASC LIMIT ?",
      [taskCur.lastRowid, Math.max(10, Math.floor(batchLimit / 2))],
    );
    let maxTaskRid = taskCur.lastRowid;
    let maxTaskTs = taskCur.lastTs;
    for (const t of completedTasks) {
      if (signal?.aborted) break;
      const rid = Number(t.rid);
      const now = this.store.now();
      const rawAt = Number(t.finished_at ?? t.updated_at ?? now);
      const at = clampPendingTimestamp(Number.isFinite(rawAt) ? rawAt : now, now, wipeBefore);
      maxTaskRid = Math.max(maxTaskRid, rid);
      maxTaskTs = Math.max(maxTaskTs, at);
      const proj = String(t.project ?? "");
      const summary = `${String(t.title)}: ${String(t.result ?? "").slice(0, 240)}`.trim();
      const res = this.ingestTurnEvent({
        stream: "assistant:tasks",
        sourceKey: `task:${String(t.id)}`,
        role: "assistant",
        text: summary,
        occurredAt: at,
        project: proj || null,
        kind: "task_completed",
      });
      if (res.eventId) ingestedEvents += 1;
    }
    if (maxTaskRid > taskCur.lastRowid) {
      this.store.write(() => this.saveCursor("assistant:tasks", maxTaskRid, maxTaskTs));
    }

    // 3. Tail `ancilla.db` (`session_events` settled user/assistant messages + completed `research_runs`) if present.
    const ancillaPath = this.opts.ancillaDbPath;
    if (ancillaPath && ancillaPath !== ":memory:" && existsSync(ancillaPath) && !signal?.aborted) {
      let ext: DatabaseSync | null = null;
      try {
        ext = new DatabaseSync(ancillaPath, { readOnly: true });
        const seCur = this.cursorFor("ancilla:session_events");
        const seRows = ext
          .prepare(
            `SELECT e.rowid AS rid, e.session_id, e.seq, e.method, e.params, e.at, s.origin, p.cwd
             FROM session_events e
             JOIN sessions s ON s.id = e.session_id
             JOIN projects p ON p.id = s.project_id
             WHERE e.rowid > ? AND s.origin != 'research-worker' AND e.method IN ('item/completed', 'item/created')
             ORDER BY e.rowid ASC LIMIT ?`,
          )
          .all(seCur.lastRowid, batchLimit) as Array<Record<string, unknown>>;

        let maxSeRid = seCur.lastRowid;
        let maxSeTs = seCur.lastTs;
        for (const r of seRows) {
          if (signal?.aborted) break;
          const rid = Number(r.rid);
          const now = this.store.now();
          const at = clampPendingTimestamp(parseIsoMs(r.at, now), now, wipeBefore);
          maxSeRid = Math.max(maxSeRid, rid);
          maxSeTs = Math.max(maxSeTs, at);
          let parsed: Record<string, unknown> | null = null;
          try {
            parsed = JSON.parse(String(r.params ?? "{}")) as Record<string, unknown>;
          } catch {
            parsed = null;
          }
          const item = (parsed?.["item"] as Record<string, unknown> | undefined) ?? null;
          if (item?.["source"] === "companion-offline") continue;
          const kind = typeof item?.["kind"] === "string" ? item["kind"] : "";
          // Noise filter: ingest only settled user prompts and final assistant answers; exclude raw toolCall stdout!
          if (kind !== "userMessage" && kind !== "agentMessage") continue;
          if (kind === "agentMessage" && r.method !== "item/completed") continue;
          let text = typeof item?.["displayText"] === "string" ? item["displayText"] : typeof item?.["text"] === "string" ? item["text"] : "";
          if (!text && Array.isArray(item?.["content"])) {
            text = (item["content"] as Array<Record<string, unknown>>)
              .map((c) => (typeof c?.["text"] === "string" ? c["text"] : ""))
              .filter(Boolean)
              .join("\n");
          }
          if (!text.trim()) continue;
          const sid = String(r.session_id);
          const cwd = String(r.cwd ?? "");
          const res = this.ingestTurnEvent({
            stream: "ancilla:session_events",
            sourceKey: `se:${sid}:${Number(r.seq)}`,
            role: kind === "userMessage" ? "user" : "assistant",
            text,
            occurredAt: at,
            sessionId: sid,
            project: cwd || null,
            kind: kind === "userMessage" ? "user_prompt" : "turn_outcome",
          });
          if (res.eventId) {
            ingestedEvents += 1;
            capturedMemories += res.capturedIds.length;
            noteSceneMember(eventScope(cwd, sid), res.eventId, res.capturedIds, text, at);
          }
        }
        if (maxSeRid > seCur.lastRowid) {
          this.store.write(() => this.saveCursor("ancilla:session_events", maxSeRid, maxSeTs));
        }

        const rrCur = this.cursorFor("ancilla:research_runs");
        const rrRows = ext
          .prepare(
            `SELECT r.rowid AS rid, r.id, r.session_id, r.question, r.report, r.ended_at, p.cwd
             FROM research_runs r
             JOIN sessions s ON s.id = r.session_id
             JOIN projects p ON p.id = s.project_id
             WHERE r.rowid > ? AND r.status = 'completed'
             ORDER BY r.rowid ASC LIMIT ?`,
          )
          .all(rrCur.lastRowid, 10) as Array<Record<string, unknown>>;
        let maxRrRid = rrCur.lastRowid;
        let maxRrTs = rrCur.lastTs;
        for (const r of rrRows) {
          if (signal?.aborted) break;
          const rid = Number(r.rid);
          const now = this.store.now();
          const at = clampPendingTimestamp(parseIsoMs(r.ended_at, now), now, wipeBefore);
          maxRrRid = Math.max(maxRrRid, rid);
          maxRrTs = Math.max(maxRrTs, at);
          const summary = `Research completed ("${String(r.question ?? "").slice(0, 120)}"): ${String(r.report ?? "").slice(0, 320)}`;
          const res = this.ingestTurnEvent({
            stream: "ancilla:research_runs",
            sourceKey: `research:${String(r.id)}`,
            role: "assistant",
            text: summary,
            occurredAt: at,
            sessionId: String(r.session_id),
            project: String(r.cwd ?? "") || null,
            kind: "research_completed",
          });
          if (res.eventId) ingestedEvents += 1;
        }
        if (maxRrRid > rrCur.lastRowid) {
          this.store.write(() => this.saveCursor("ancilla:research_runs", maxRrRid, maxRrTs));
        }
      } catch (err) {
        this.opts.log?.(`assistant: event ingest skipped: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        ext?.close();
      }
    }

    // Group >= 3 related episodic events in a scope into a cohesive `mem_scene` episode.
    if (hasGraphSchema(this.store)) {
      for (const grp of recentByScope.values()) {
        if (grp.eventIds.length >= 3) {
          const sceneId = recordMemScene(this.store, {
            scope: grp.scope,
            title: grp.texts[0]?.slice(0, 80) || "Session episode",
            summary: grp.texts.slice(0, 5).join(" | "),
            startedAt: grp.minAt,
            endedAt: grp.maxAt,
            itemIds: grp.itemIds,
            eventIds: grp.eventIds,
          });
          if (sceneId) scenesCreated += 1;
        }
      }
    }

    return { ingestedEvents, capturedMemories, scenesCreated };
  }

  listRecentEvents(limit = 50): EpisodicEventView[] {
    if (!this.hasTables()) return [];
    return this.store
      .all("SELECT * FROM episodic_events ORDER BY occurred_at DESC LIMIT ?", [Math.max(1, limit)])
      .map((r) => ({
        id: String(r.id),
        stream: String(r.stream),
        sourceKey: String(r.source_key),
        sessionId: r.session_id ? String(r.session_id) : null,
        conversationId: r.conversation_id ? String(r.conversation_id) : null,
        utteranceId: typeof r.utterance_id === "number" ? r.utterance_id : null,
        sourceId: r.source_id ? String(r.source_id) : null,
        scope: { kind: r.scope_kind as Scope["kind"], key: String(r.scope_key) },
        actor: String(r.actor),
        kind: String(r.kind),
        summary: String(r.summary),
        identifiers: (() => {
          try {
            return JSON.parse(String(r.identifiers ?? "[]")) as string[];
          } catch {
            return [];
          }
        })(),
        occurredAt: Number(r.occurred_at ?? 0),
        createdAt: Number(r.created_at ?? 0),
      }));
  }
}
