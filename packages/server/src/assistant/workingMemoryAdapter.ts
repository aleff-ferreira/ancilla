import { randomBytes } from "node:crypto";
import {
  estimatePacketTokens,
  projectWorkingMemoryPacket,
  renderWorkingMemoryPacket,
  type ProjectWorkingPacketInput,
  type WorkingMemoryPacket,
  type WorkingPacketMessage,
  type WorkingPacketReason,
} from "@ancilla/daemon";
import type { ChatMessage } from "../voice/brain.js";
import type { MemoryStore } from "./store.js";

export interface StoredWorkingPacket {
  id: string;
  sessionId: string;
  project: string;
  providerId: string;
  reason: WorkingPacketReason;
  tokenEstimate: number;
  packet: WorkingMemoryPacket;
  rendered: string;
  sourceItemIds: string[];
  createdAt: number;
}

function packetId(): string {
  return `wp_${randomBytes(8).toString("hex")}`;
}

function chatMessagesToPacketMessages(messages: readonly ChatMessage[]): WorkingPacketMessage[] {
  const out: WorkingPacketMessage[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      if (m.content.trim()) out.push({ role: "user", text: m.content });
    } else if (m.role === "assistant") {
      const callDesc = (m.toolCalls ?? []).map((tc) => `${tc.name}(${tc.arguments.slice(0, 120)})`).join("; ");
      const combined = [m.content, callDesc].filter(Boolean).join("\n");
      if (combined.trim()) out.push({ role: "assistant", text: combined });
    } else if (m.role === "tool") {
      if (m.content.trim()) out.push({ role: "tool", text: m.content });
    }
  }
  return out;
}

/**
 * Persists and retrieves `WorkingMemoryPacket` records in `assistant.db` (`working_packets` + `artifact_lineage`),
 * ensuring deleted memory items cascade cleanly out of saved working-memory handoffs.
 */
export class WorkingMemoryAdapter {
  constructor(private readonly store: MemoryStore) {}

  private hasTable(): boolean {
    return this.store.schema().version >= 8;
  }

  createAndSave(
    input: ProjectWorkingPacketInput & { includeStandingConstraints?: boolean },
  ): StoredWorkingPacket {
    const now = input.now ?? this.store.now();
    const visibleItems = this.store
      .list({ status: "active", limit: 64 })
      .items.filter(
        (item) =>
          item.scope.kind === "global" ||
          (input.project && item.scope.kind === "project" && item.scope.key === input.project) ||
          (item.scope.kind === "thread" && item.scope.key === input.sessionId),
      );
    const standingItems =
      input.includeStandingConstraints !== false
        ? visibleItems.filter((item) => item.kind === "constraint")
        : [];

    const mergedConstraints = [
      ...standingItems.map((i) => i.text),
      ...(input.pinnedConstraints ?? []),
    ];

    const packet = projectWorkingMemoryPacket({
      ...input,
      now,
      pinnedConstraints: mergedConstraints,
    });
    const rendered = renderWorkingMemoryPacket(packet);
    const renderedLower = rendered.toLowerCase();
    const sessionItemIds = this.store
      .all(
        "SELECT DISTINCT e.item_id FROM memory_evidence e JOIN memory_sources s ON s.id = e.source_id WHERE s.session_id = ?",
        [packet.sessionId],
      )
      .map((r) => String(r.item_id));
    const mentionedIds = visibleItems
      .filter(
        (item) =>
          (item.text.trim().length >= 4 && renderedLower.includes(item.text.trim().toLowerCase())) ||
          item.identifiers.some((idn) => idn.length >= 4 && renderedLower.includes(idn.toLowerCase())),
      )
      .map((i) => i.id);
    const sourceItemIds = [...new Set([...standingItems.map((i) => i.id), ...sessionItemIds, ...mentionedIds])];
    const tokenEstimate = estimatePacketTokens(rendered);
    const id = packetId();

    if (this.hasTable()) {
      this.store.write(() => {
        this.store.run(
          "INSERT INTO working_packets (id, session_id, project, provider_id, reason, token_estimate, packet_json, source_item_ids, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            id,
            packet.sessionId,
            packet.project,
            packet.providerId,
            packet.reason,
            tokenEstimate,
            JSON.stringify(packet),
            JSON.stringify(sourceItemIds),
            now,
          ],
        );
        const artifactId = `art_${id}`;
        this.store.run(
          "INSERT INTO derived_artifacts (id, kind, target_id, scope_kind, scope_key, created_at, updated_at) VALUES (?, 'working_packet', ?, 'thread', ?, ?, ?)",
          [artifactId, id, packet.sessionId, now, now],
        );
        for (const itemId of sourceItemIds) {
          this.store.run(
            "INSERT OR IGNORE INTO artifact_lineage (artifact_id, source_kind, source_id) VALUES (?, 'memory_item', ?)",
            [artifactId, itemId],
          );
        }
      });
    }

    return {
      id,
      sessionId: packet.sessionId,
      project: packet.project,
      providerId: packet.providerId,
      reason: packet.reason,
      tokenEstimate,
      packet,
      rendered,
      sourceItemIds,
      createdAt: now,
    };
  }

  compactChatHistory(opts: {
    sessionId: string;
    project?: string;
    providerId?: string;
    reason?: WorkingPacketReason;
    droppedMessages: readonly ChatMessage[];
    taintTags?: readonly string[];
  }): string {
    const saved = this.createAndSave({
      sessionId: opts.sessionId,
      project: opts.project,
      providerId: opts.providerId ?? "api",
      reason: opts.reason ?? "compaction_75pct",
      messages: chatMessagesToPacketMessages(opts.droppedMessages),
      taintTags: opts.taintTags,
    });
    return saved.rendered;
  }

  latestForSession(sessionId: string): StoredWorkingPacket | null {
    if (!this.hasTable()) return null;
    const row = this.store.get(
      "SELECT * FROM working_packets WHERE session_id = ? ORDER BY created_at DESC LIMIT 1",
      [sessionId],
    );
    if (!row) return null;
    try {
      const packet = JSON.parse(String(row.packet_json)) as WorkingMemoryPacket;
      const sourceItemIds = JSON.parse(String(row.source_item_ids ?? "[]")) as string[];
      const rendered = renderWorkingMemoryPacket(packet);
      return {
        id: String(row.id),
        sessionId: String(row.session_id),
        project: String(row.project ?? ""),
        providerId: String(row.provider_id ?? ""),
        reason: (row.reason as WorkingPacketReason) ?? "manual",
        tokenEstimate: Number(row.token_estimate ?? estimatePacketTokens(rendered)),
        packet,
        rendered,
        sourceItemIds,
        createdAt: Number(row.created_at ?? 0),
      };
    } catch {
      return null;
    }
  }
}
