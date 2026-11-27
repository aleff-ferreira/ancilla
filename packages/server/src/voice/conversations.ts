import { randomUUID } from "node:crypto";
import type { MemoryStore } from "../assistant/store.js";
import type { ChatMessage } from "./brain.js";
import type { TranscriptEntry } from "./host.js";

/**
 * What was said to the assistant, in a call or typed, kept as words so that the next call goes on from where the last
 * one stopped and the text box shows the same conversation. It lives in the assistant's own database, beside the notes,
 * so it is exported, rolled back and deleted with them. No audio is ever stored: the sound is gone the moment it has been
 * heard, and what remains is the transcript, which the person can read, rename and delete.
 */

export interface ConversationSummary {
  id: string;
  title: string;
  project: string | null;
  startedAt: number;
  updatedAt: number;
  turns: number;
}

export interface StoredUtterance {
  id: number;
  turn: number;
  role: "user" | "assistant";
  source: "voice" | "text" | "event";
  text: string;
  heard: string | null;
  interrupted: boolean;
  at: number;
}

const TITLE_CHARS = 60;

function titleOf(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= TITLE_CHARS ? flat : `${flat.slice(0, TITLE_CHARS - 1).trimEnd()}…`;
}

function toSummary(row: Record<string, unknown>): ConversationSummary {
  return {
    id: String(row.id),
    title: String(row.title),
    project: row.project === null || row.project === undefined ? null : String(row.project),
    startedAt: Number(row.started_at),
    updatedAt: Number(row.updated_at),
    turns: Number(row.turns),
  };
}

export class ConversationStore {
  constructor(
    private readonly store: MemoryStore,
    private readonly now: () => number = Date.now,
  ) {}

  /** Starts a conversation, and returns its id. */
  create(project: string | null): string {
    const id = `cv_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    this.createWithId(id, project);
    return id;
  }

  /** Creates a conversation with a caller-supplied id (for companion thread continuity). */
  createWithId(id: string, project: string | null, title = ""): void {
    const at = this.now();
    this.store.write(() => {
      this.store.run(
        "INSERT INTO conversations (id, title, project, started_at, updated_at, turns) VALUES (?, ?, ?, ?, ?, 0)",
        [id, titleOf(title), project, at, at],
      );
      this.store.recordSyncLog("conversation", id, "upsert", at);
    });
  }

  exists(id: string): boolean {
    return this.store.get("SELECT 1 AS x FROM conversations WHERE id = ?", [id]) !== undefined;
  }

  /** The highest turn number recorded in `utterances` for `conversationId`, or `0` when none exist. */
  maxTurn(conversationId: string): number {
    const row = this.store.get("SELECT COALESCE(MAX(turn), 0) AS m FROM utterances WHERE conversation_id = ?", [conversationId]);
    return Number(row?.m ?? 0);
  }

  /** The Muse thread this conversation goes on in, when Muse has been its model. */
  museSession(id: string): string | null {
    const row = this.store.get("SELECT muse_session FROM conversations WHERE id = ?", [id]);
    return row && row.muse_session !== null && row.muse_session !== undefined ? String(row.muse_session) : null;
  }

  setMuseSession(id: string, sessionId: string): void {
    this.store.write(() => {
      this.store.run("UPDATE conversations SET muse_session = ? WHERE id = ?", [sessionId, id]);
      this.store.recordSyncLog("conversation", id, "upsert", this.now());
    });
  }

  /** The conversation touched last, the one a call picks up when it is not told which. */
  latest(): ConversationSummary | null {
    const row = this.store.get("SELECT * FROM conversations ORDER BY updated_at DESC LIMIT 1");
    return row ? toSummary(row) : null;
  }

  list(limit = 50): ConversationSummary[] {
    return this.store.all("SELECT * FROM conversations ORDER BY updated_at DESC LIMIT ?", [Math.max(1, Math.min(200, Math.floor(limit)))]).map(toSummary);
  }

  get(id: string): ConversationSummary | null {
    const row = this.store.get("SELECT * FROM conversations WHERE id = ?", [id]);
    return row ? toSummary(row) : null;
  }

  /** The id of every conversation there is. */
  ids(): string[] {
    return this.store.all("SELECT id FROM conversations").map((row) => String(row.id));
  }

  rename(id: string, title: string): boolean {
    if (!this.exists(id)) return false;
    this.store.write(() => {
      this.store.run("UPDATE conversations SET title = ? WHERE id = ?", [titleOf(title) || "Conversation", id]);
      this.store.recordSyncLog("conversation", id, "upsert", this.now());
    });
    return true;
  }

  private markConversationDeleted(convId: string, now: number): void {
    if (this.store.schema().version < 10) return;
    const syncRows = this.store.all(
      "SELECT id FROM utterance_sync WHERE conversation_id = ? AND deleted_at IS NULL ORDER BY server_seq ASC",
      [convId],
    );
    for (const sr of syncRows) {
      const seq = this.store.nextCompanionSeq();
      this.store.run("UPDATE utterance_sync SET deleted_at = ?, server_seq = ? WHERE id = ?", [now, seq, Number(sr.id)]);
    }
    this.store.recordSyncLog("conversation", convId, "delete", now);
  }

  remove(id: string): boolean {
    if (!this.exists(id)) return false;
    this.store.write(() => {
      const now = this.now();
      this.markConversationDeleted(id, now);
      this.store.run("DELETE FROM utterances WHERE conversation_id = ?", [id]);
      this.store.run("DELETE FROM conversations WHERE id = ?", [id]);
    });
    return true;
  }

  /** Deletes conversations not touched since `before`, or every one when `before` is null. Returns how many went. */
  purge(before: number | null): number {
    const rows = before === null ? this.store.all("SELECT id FROM conversations") : this.store.all("SELECT id FROM conversations WHERE updated_at < ?", [before]);
    this.store.write(() => {
      const now = this.now();
      for (const row of rows) {
        const convId = String(row.id);
        this.markConversationDeleted(convId, now);
        this.store.run("DELETE FROM utterances WHERE conversation_id = ?", [convId]);
        this.store.run("DELETE FROM conversations WHERE id = ?", [convId]);
      }
    });
    return rows.length;
  }

  append(
    conversationId: string,
    entry: TranscriptEntry,
    meta?: { clientTurnId?: string | null; deviceId?: string | null; originAt?: number | null },
  ): { id: number; serverSeq: number } | null {
    if (entry.text.trim() === "" && !entry.interrupted) return null;
    return this.store.write(() => {
      const now = this.now();
      this.store.run("INSERT INTO utterances (conversation_id, turn, role, source, text, heard, interrupted, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
        conversationId,
        entry.turn,
        entry.role,
        entry.source,
        entry.text,
        entry.heard ?? null,
        entry.interrupted ? 1 : 0,
        entry.at,
      ]);
      const insertedRow = this.store.get("SELECT last_insert_rowid() AS id");
      const utteranceId = Number(insertedRow?.id ?? 0);
      let serverSeq = 0;
      if (this.store.schema().version >= 10 && utteranceId > 0) {
        serverSeq = this.store.nextCompanionSeq();
        this.store.run(
          "INSERT INTO utterance_sync (utterance_id, original_utterance_id, conversation_id, role, client_turn_id, device_id, server_seq, origin_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
          [
            utteranceId,
            utteranceId,
            conversationId,
            entry.role,
            meta?.clientTurnId ?? null,
            meta?.deviceId ?? null,
            serverSeq,
            meta?.originAt ?? entry.at,
          ],
        );
        this.store.recordSyncLog("conversation", conversationId, "upsert", now);
      }
      const turns = entry.role === "user" ? 1 : 0;
      this.store.run("UPDATE conversations SET updated_at = ?, turns = turns + ? WHERE id = ?", [now, turns, conversationId]);
      const row = this.store.get("SELECT title FROM conversations WHERE id = ?", [conversationId]);
      if (row && String(row.title) === "" && entry.role === "user") this.store.run("UPDATE conversations SET title = ? WHERE id = ?", [titleOf(entry.text), conversationId]);
      return { id: utteranceId, serverSeq };
    });
  }

  utterances(conversationId: string, limit = 400): StoredUtterance[] {
    const rows = this.store.all("SELECT * FROM (SELECT * FROM utterances WHERE conversation_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC", [conversationId, Math.max(1, Math.min(2000, Math.floor(limit)))]);
    return rows.map((r) => ({
      id: Number(r.id),
      turn: Number(r.turn),
      role: r.role === "assistant" ? "assistant" : "user",
      source: r.source === "text" || r.source === "event" ? r.source : "voice",
      text: String(r.text),
      heard: r.heard === null || r.heard === undefined ? null : String(r.heard),
      interrupted: Number(r.interrupted) === 1,
      at: Number(r.at),
    }));
  }

  /** The conversation as a model is given it: what the person said, and of what the assistant said, what they heard. */
  history(conversationId: string, limit = 40): ChatMessage[] {
    const out: ChatMessage[] = [];
    for (const u of this.utterances(conversationId, limit)) {
      if (u.role === "user") {
        out.push({ role: "user", content: u.text });
      } else if (u.interrupted) {
        const heard = (u.heard ?? "").trim();
        out.push({ role: "assistant", content: heard === "" ? "[the user interrupted before you said anything]" : `${heard} [the user interrupted here]` });
      } else {
        out.push({ role: "assistant", content: u.text });
      }
    }
    return out;
  }
}
