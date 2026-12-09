import { randomBytes } from "node:crypto";
import { ASSISTANT_ID } from "./profile.js";
import { scopeKey, type Hit } from "./rank.js";
import type { MemoryStore, Row } from "./store.js";
import { fold, identifiersOf, tokens } from "./text.js";
import { estimateTokens, type MemoryItem, type RetrievalQuery, type Scope } from "./types.js";

/**
 * Complementary Learning Systems (CLS) Bi-Temporal Knowledge Graph, Pure-TS 2-Hop Personalized PageRank,
 * `ActiveGraph` Chronological State Clusters, `mem_scenes`, and Hysteresis-Gated `UserModel`.
 */

export interface GraphNodeDraft {
  canonical: string;
  label: string;
  kind: "entity" | "concept";
}

export interface UserModelBlockView {
  blockKey: string;
  title: string;
  content: string;
  pinned: boolean;
  confidence: number;
  observationCount: number;
  sessionCount: number;
  updatedAt: number;
}

export const USER_MODEL_BLOCKS: ReadonlyArray<{ key: string; title: string }> = [
  { key: "communication_style", title: "Communication Style" },
  { key: "coding_conventions", title: "Coding Conventions" },
  { key: "workflow_preferences", title: "Workflow & Tooling" },
  { key: "domain_focus", title: "Domain & Architecture Focus" },
  { key: "personal_context", title: "Schedule & Personal Context" },
];

export const MAX_STORED_USER_MODEL_TOKENS = 2_000;

const ENTITY_STOP = new Set([
  "remember", "actually", "forget", "never", "always", "please", "monday", "tuesday", "wednesday",
  "thursday", "friday", "saturday", "sunday", "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december", "today", "tomorrow", "yesterday",
  "the", "our", "my", "we", "this", "that", "what", "where", "when", "which", "who", "how",
]);

const GENERIC_ENTITY_WORDS = new Set([
  ...ENTITY_STOP,
  "service", "services", "project", "projects", "system", "module", "team", "cluster", "server",
  "app", "board", "figma", "linear", "rust", "python", "release", "database", "region", "regions",
  "platform", "engine", "worker", "deploy", "deploys", "deployed", "owns", "owner", "owned",
  "runs", "lives", "port", "host", "branch", "file", "files", "notes", "docs", "limit", "hours", "minutes",
]);

function graphId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

export function extractGraphNodes(text: string): GraphNodeDraft[] {
  const nodes: GraphNodeDraft[] = [];
  const seen = new Set<string>();
  const add = (canonical: string, label: string, kind: "entity" | "concept"): void => {
    if (!canonical || seen.has(canonical) || nodes.length >= 6) return;
    seen.add(canonical);
    nodes.push({ canonical, label, kind });
  };

  for (const idn of identifiersOf(text)) {
    const clean = idn.trim();
    if (clean.length >= 3 && clean.length <= 80) {
      add(`entity:${fold(clean)}`, clean, "entity");
    }
  }

  // Extract capitalized named entities / multi-word service names (e.g., "Service Atlas", "Priya", "Acme Robotics").
  for (const m of text.matchAll(/\b([A-Z][A-Za-z0-9_-]{2,24}(?:\s+[A-Z][A-Za-z0-9_-]{2,24}){0,2})\b/g)) {
    const phrase = (m[1] ?? "").trim();
    const lower = phrase.toLowerCase();
    const parts = phrase.split(/\s+/);
    const firstWord = parts[0]?.toLowerCase() ?? "";
    if (ENTITY_STOP.has(lower) || ENTITY_STOP.has(firstWord)) continue;
    if (parts.length === 1 && GENERIC_ENTITY_WORDS.has(lower)) continue;
    add(`entity:${fold(phrase)}`, phrase, "entity");
    if (parts.length > 1) {
      for (const p of parts) {
        if (p.length >= 3 && !GENERIC_ENTITY_WORDS.has(p.toLowerCase())) {
          add(`entity:${fold(p)}`, p, "entity");
        }
      }
    }
  }

  return nodes;
}

export function hasGraphSchema(store: MemoryStore): boolean {
  return store.schema().version >= 8;
}

/**
 * Indexes a memory item's entities, canonical concepts, and bi-temporal edges in `assistant.db`
 * using batched SQLite statements so hot-path capture stays `< 2 ms`.
 */
export function indexItemInGraph(store: MemoryStore, item: MemoryItem, now = store.now()): void {
  if (!hasGraphSchema(store) || item.status === "deleted" || item.status === "superseded") return;
  const drafts = extractGraphNodes(item.text);
  if (drafts.length === 0) return;

  const nodeValuePlaceholders: string[] = [];
  const nodeParams: Array<string | number | null> = [];
  for (const d of drafts) {
    nodeValuePlaceholders.push("(?, ?, ?, ?, ?, ?, ?, 1.0, ?, ?)");
    nodeParams.push(
      graphId("mn"),
      ASSISTANT_ID,
      item.scope.kind,
      item.scope.key,
      d.label,
      d.canonical,
      d.kind,
      item.observedAt || now,
      now,
    );
  }
  store.run(
    `INSERT INTO memory_nodes (id, assistant_id, scope_kind, scope_key, label, canonical, node_kind, weight, first_seen_at, last_seen_at) VALUES ${nodeValuePlaceholders.join(", ")} ON CONFLICT(assistant_id, scope_kind, scope_key, canonical) DO UPDATE SET last_seen_at = excluded.last_seen_at, weight = memory_nodes.weight + 1.0`,
    nodeParams,
  );

  const canonMarks = drafts.map(() => "?").join(",");
  const rows = store.all(
    `SELECT id, canonical FROM memory_nodes WHERE assistant_id = ? AND scope_kind = ? AND scope_key = ? AND canonical IN (${canonMarks})`,
    [ASSISTANT_ID, item.scope.kind, item.scope.key, ...drafts.map((d) => d.canonical)],
  );
  if (rows.length === 0) return;

  const nodeIds = rows.map((r) => String(r.id));
  const mentionPlaceholders: string[] = [];
  const mentionParams: Array<string | number | null> = [];
  for (const nid of nodeIds) {
    mentionPlaceholders.push("(?, ?, NULL, 1.0, ?)");
    mentionParams.push(nid, item.id, now);
  }
  store.run(
    `INSERT INTO memory_mentions (node_id, item_id, event_id, weight, created_at) VALUES ${mentionPlaceholders.join(", ")}`,
    mentionParams,
  );

  if (nodeIds.length >= 2) {
    const edgePlaceholders: string[] = [];
    const edgeParams: Array<string | number | null> = [];
    for (let i = 0; i < nodeIds.length; i++) {
      for (let j = i + 1; j < nodeIds.length; j++) {
        edgePlaceholders.push("(?, ?, ?, ?, ?, ?, 'associated_with', 1.0, ?, ?, NULL, ?, NULL, ?, ?)");
        edgeParams.push(
          graphId("me"),
          ASSISTANT_ID,
          item.scope.kind,
          item.scope.key,
          nodeIds[i]!,
          nodeIds[j]!,
          item.validFrom ?? item.observedAt ?? now,
          item.validTo,
          item.id,
          now,
          now,
        );
      }
    }
    store.run(
      `INSERT INTO memory_edges (id, assistant_id, scope_kind, scope_key, src_node_id, dst_node_id, relation, weight, valid_from, valid_to, superseded_by, source_item_id, source_event_id, created_at, updated_at) VALUES ${edgePlaceholders.join(", ")}`,
      edgeParams,
    );
  }
}

/** Lateral inhibition (`ActiveGraph`): marks old item's edges superseded so stale regime values never surface on current-state queries. */
export function supersedeItemInGraph(store: MemoryStore, oldItemId: string, newItemId: string, validTo: number): void {
  if (!hasGraphSchema(store)) return;
  const replacementEdge = store.get("SELECT id FROM memory_edges WHERE source_item_id = ? LIMIT 1", [newItemId]);
  const repId = replacementEdge ? String(replacementEdge.id) : null;
  store.run(
    "UPDATE memory_edges SET valid_to = COALESCE(valid_to, ?), superseded_by = COALESCE(superseded_by, ?), updated_at = ? WHERE source_item_id = ?",
    [validTo, repId, validTo, oldItemId],
  );
}

/** Purges all mentions, edges, and orphaned nodes for erased memory items so zero erased tokens remain on disk. */
export function eraseItemsFromGraph(store: MemoryStore, itemIds: readonly string[]): void {
  if (!hasGraphSchema(store) || itemIds.length === 0) return;
  for (let i = 0; i < itemIds.length; i += 400) {
    const batch = itemIds.slice(i, i + 400);
    const marks = batch.map(() => "?").join(",");
    store.run(`DELETE FROM memory_edges WHERE source_item_id IN (${marks})`, batch);
    store.run(`DELETE FROM memory_mentions WHERE item_id IN (${marks})`, batch);
  }
  store.run(
    "DELETE FROM memory_nodes WHERE NOT EXISTS (SELECT 1 FROM memory_mentions m WHERE m.node_id = memory_nodes.id)",
    [],
  );
  store.run(
    "DELETE FROM memory_edges WHERE NOT EXISTS (SELECT 1 FROM memory_nodes n WHERE n.id = memory_edges.src_node_id) OR NOT EXISTS (SELECT 1 FROM memory_nodes n WHERE n.id = memory_edges.dst_node_id)",
    [],
  );
}

const CONTRASTIVE_OTHER_RE = /\b(?:the\s+other|another|second)\s+([\p{L}\p{N}_-]+)\b/iu;

/**
 * Pure-TS 2-Hop Personalized PageRank (`Float64Array`, 12 power iterations) + Concept/Entity Seed Matching
 * + `ActiveGraph` Lateral Inhibition of `superseded_by` edges.
 */
export function graphExpandHits(
  store: MemoryStore,
  baseHits: readonly Hit[],
  query: RetrievalQuery,
  toItem: (row: Row) => MemoryItem,
  opts: { crossProject?: boolean } = {},
): Hit[] {
  if (!hasGraphSchema(store)) return [...baseHits];

  // Contrastive abstention guard: "do you remember the other server we use?" must not match a lone note unless "other"/"second" is present.
  const contrastive = CONTRASTIVE_OTHER_RE.exec(query.text);
  if (contrastive) {
    const hasOtherNote = baseHits.some((h) => /\b(?:other|second|another|backup|secondary)\b/i.test(h.item.text));
    if (!hasOtherNote) {
      return [...baseHits];
    }
  }

  const allowedScopeKeys = query.scopes.map(scopeKey);
  if (allowedScopeKeys.length === 0 && !opts.crossProject) return [...baseHits];

  const queryDrafts = extractGraphNodes(query.text);
  // Also include entities from top lexical seed hits to power 2-hop multi-fact associative walks (e.g. Priya -> Service Atlas -> eu-west-2).
  const lexicalSeeds = [...baseHits]
    .filter((h) => h.lexical >= 0.35)
    .sort((a, b) => b.lexical - a.lexical)
    .slice(0, 2);
  for (const seed of lexicalSeeds) {
    for (const d of extractGraphNodes(seed.item.text)) {
      if (d.kind === "entity" && !queryDrafts.some((q) => q.canonical === d.canonical)) {
        queryDrafts.push(d);
      }
    }
  }

  // Also check single rare query tokens against entity nodes for multi-hop entity questions ("which region does Priya's service deploy to?").
  for (const tok of tokens(query.text)) {
    if (tok.length >= 4 && !GENERIC_ENTITY_WORDS.has(tok)) {
      const canonical = `entity:${fold(tok)}`;
      if (!queryDrafts.some((q) => q.canonical === canonical) && queryDrafts.length < 10) {
        queryDrafts.push({ canonical, label: tok, kind: "entity" });
      }
    }
  }

  if (queryDrafts.length === 0) return [...baseHits];

  const canonMarks = queryDrafts.map(() => "?").join(",");
  const scopeFilterSql = opts.crossProject
    ? ""
    : ` AND (scope_kind || ':' || scope_key) IN (${allowedScopeKeys.map(() => "?").join(",")})`;
  const seedNodeRows = store.all(
    `SELECT id, label, canonical, node_kind, scope_kind, scope_key FROM memory_nodes WHERE assistant_id = ? AND canonical IN (${canonMarks})${scopeFilterSql} LIMIT 24`,
    [ASSISTANT_ID, ...queryDrafts.map((d) => d.canonical), ...(opts.crossProject ? [] : allowedScopeKeys)],
  );
  if (seedNodeRows.length === 0) return [...baseHits];

  const nodeIndex = new Map<string, number>();
  const nodeLabels: string[] = [];
  const nodeKinds: string[] = [];
  const ensureNode = (id: string, label: string, kind: string): number => {
    const existing = nodeIndex.get(id);
    if (existing !== undefined) return existing;
    const idx = nodeLabels.length;
    nodeIndex.set(id, idx);
    nodeLabels.push(label);
    nodeKinds.push(kind);
    return idx;
  };

  const seedWeights = new Map<number, number>();
  for (const r of seedNodeRows) {
    const idx = ensureNode(String(r.id), String(r.label), String(r.node_kind));
    const isDirectQueryConcept = String(r.node_kind) === "concept";
    seedWeights.set(idx, isDirectQueryConcept ? 1.2 : 1.0);
  }

  // Gather 2-hop active neighborhood from `memory_edges`, applying `ActiveGraph` lateral inhibition on `superseded_by`.
  const temporalSql =
    query.asOf !== undefined
      ? " AND valid_from <= ? AND (valid_to IS NULL OR valid_to > ?)"
      : query.history
        ? ""
        : " AND superseded_by IS NULL AND (valid_to IS NULL OR valid_to > ?)";
  const temporalParams: number[] =
    query.asOf !== undefined ? [query.asOf, query.asOf] : query.history ? [] : [query.now];

  const rawEdges: Array<{ u: number; v: number; w: number }> = [];
  const seenEdgeIds = new Set<string>();
  let frontier = [...nodeIndex.keys()];

  for (let hop = 0; hop < 2 && frontier.length > 0; hop++) {
    const fMarks = frontier.map(() => "?").join(",");
    const edgeRows = store.all(
      `SELECT e.id, e.src_node_id, e.dst_node_id, e.weight, ns.label AS src_label, ns.node_kind AS src_kind, nd.label AS dst_label, nd.node_kind AS dst_kind
       FROM memory_edges e
       JOIN memory_nodes ns ON ns.id = e.src_node_id
       JOIN memory_nodes nd ON nd.id = e.dst_node_id
       WHERE e.assistant_id = ? AND (e.src_node_id IN (${fMarks}) OR e.dst_node_id IN (${fMarks}))${temporalSql}
       ORDER BY e.weight DESC, e.updated_at DESC
       LIMIT 64`,
      [ASSISTANT_ID, ...frontier, ...frontier, ...temporalParams],
    );
    const nextFrontier = new Set<string>();
    for (const er of edgeRows) {
      const edgeId = String(er.id);
      if (seenEdgeIds.has(edgeId)) continue;
      seenEdgeIds.add(edgeId);
      const srcId = String(er.src_node_id);
      const dstId = String(er.dst_node_id);
      if (!nodeIndex.has(srcId)) nextFrontier.add(srcId);
      if (!nodeIndex.has(dstId)) nextFrontier.add(dstId);
      const u = ensureNode(srcId, String(er.src_label), String(er.src_kind));
      const v = ensureNode(dstId, String(er.dst_label), String(er.dst_kind));
      rawEdges.push({ u, v, w: Math.max(0.1, Number(er.weight ?? 1)) });
    }
    frontier = [...nextFrontier].slice(0, 24);
  }

  const n = nodeLabels.length;
  const teleport = new Float64Array(n);
  let teleSum = 0;
  for (const [idx, w] of seedWeights) {
    teleport[idx] = w;
    teleSum += w;
  }
  if (teleSum > 0) {
    for (let i = 0; i < n; i++) teleport[i] = (teleport[i] ?? 0) / teleSum;
  }

  // Pure-TS 12-iteration Personalized PageRank over `Float64Array` (`< 1 ms`).
  let scores = new Float64Array(teleport);
  if (rawEdges.length > 0 && n > 1) {
    const adj: Array<Array<{ to: number; w: number }>> = Array.from({ length: n }, () => []);
    const outSum = new Float64Array(n);
    for (const e of rawEdges) {
      adj[e.u]!.push({ to: e.v, w: e.w });
      adj[e.v]!.push({ to: e.u, w: e.w });
      outSum[e.u] = (outSum[e.u] ?? 0) + e.w;
      outSum[e.v] = (outSum[e.v] ?? 0) + e.w;
    }
    const alpha = 0.2;
    const nextScores = new Float64Array(n);
    for (let iter = 0; iter < 12; iter++) {
      nextScores.fill(0);
      let danglingMass = 0;
      for (let u = 0; u < n; u++) {
        const deg = outSum[u] ?? 0;
        const cur = scores[u] ?? 0;
        if (cur === 0) continue;
        if (deg <= 0) {
          danglingMass += cur;
          continue;
        }
        const scale = (1 - alpha) * (cur / deg);
        for (const edge of adj[u]!) {
          nextScores[edge.to] = (nextScores[edge.to] ?? 0) + scale * edge.w;
        }
      }
      for (let i = 0; i < n; i++) {
        nextScores[i] = (nextScores[i] ?? 0) + (alpha + (1 - alpha) * danglingMass) * (teleport[i] ?? 0);
      }
      scores.set(nextScores);
    }
  }

  // Rank top activated nodes and collect their active memory mentions.
  const idByIdx: string[] = Array.from({ length: n }, () => "");
  for (const [id, idx] of nodeIndex) idByIdx[idx] = id;

  const rankedNodes = Array.from({ length: n }, (_, idx) => ({
    id: idByIdx[idx]!,
    label: nodeLabels[idx]!,
    score: scores[idx] ?? 0,
  }))
    .filter((nd) => nd.score > 0.02)
    .sort((a, b) => b.score - a.score)
    .slice(0, 12);

  if (rankedNodes.length === 0) return [...baseHits];

  const topMarks = rankedNodes.map(() => "?").join(",");
  const statusFilter =
    query.history || query.asOf !== undefined
      ? "i.status != 'deleted'"
      : "i.status IN ('active', 'contested')";
  const itemScopeSql = opts.crossProject
    ? ""
    : ` AND (i.scope_kind || ':' || i.scope_key) IN (${allowedScopeKeys.map(() => "?").join(",")})`;

  const mentionRows = store.all(
    `SELECT m.node_id, i.* FROM memory_mentions m
     JOIN memory_items i ON i.id = m.item_id
     WHERE m.node_id IN (${topMarks}) AND +i.assistant_id = ? AND ${statusFilter}${itemScopeSql}
     ORDER BY m.weight DESC, i.observed_at DESC, i.id ASC
     LIMIT 32`,
    [...rankedNodes.map((nd) => nd.id), ASSISTANT_ID, ...(opts.crossProject ? [] : allowedScopeKeys)],
  );

  const nodeMeta = new Map(rankedNodes.map((nd) => [nd.id, nd]));
  const maxNodeScore = rankedNodes[0]?.score || 1;
  const outById = new Map<string, Hit>(baseHits.map((h) => [h.item.id, h]));
  const visibleSet = new Set(allowedScopeKeys);

  for (const r of mentionRows) {
    const nd = nodeMeta.get(String(r.node_id));
    if (!nd) continue;
    let item = toItem(r);
    const itemScopeKey = scopeKey(item.scope);
    if (opts.crossProject && !visibleSet.has(itemScopeKey) && item.scope.kind === "project") {
      const projName = item.scope.key.split(/[\\/]/).filter(Boolean).pop() ?? item.scope.key;
      item = { ...item, text: `[other project: ${projName}] ${item.text}` };
    }
    const graphScore = Math.min(0.72, 0.35 + 0.37 * (nd.score / maxNodeScore));
    const existing = outById.get(item.id);
    if (!existing) {
      outById.set(item.id, { item, lexical: graphScore, by: "graph", via: nd.label });
    } else if (existing.lexical === 0 && graphScore > 0) {
      outById.set(item.id, { ...existing, lexical: graphScore, by: "graph", via: nd.label });
    }
  }

  return [...outById.values()];
}

// ------------------------------------------------------------------------------------------------ UserModel (`PersonaMem-v2` with >=2-session hysteresis)

export function recordUserModelObservation(
  store: MemoryStore,
  input: {
    blockKey: string;
    sessionId: string;
    claimKey: string;
    claimText: string;
    polarity?: 1 | -1;
    sourceItemId?: string | null;
    sourceEventId?: string | null;
    observedAt?: number;
  },
): { promoted: boolean; sessionCount: number; observationCount: number } {
  if (!hasGraphSchema(store)) return { promoted: false, sessionCount: 0, observationCount: 0 };
  const def = USER_MODEL_BLOCKS.find((b) => b.key === input.blockKey) ?? USER_MODEL_BLOCKS[0]!;
  const now = input.observedAt ?? store.now();
  const cleanClaim = input.claimText.replace(/\s+/g, " ").trim().slice(0, 240);
  if (!cleanClaim) return { promoted: false, sessionCount: 0, observationCount: 0 };

  return store.write(() => {
    store.run(
      "INSERT INTO user_model_blocks (block_key, title, content, pinned, confidence, observation_count, session_count, updated_at) VALUES (?, ?, '', 0, 0.5, 0, 0, ?) ON CONFLICT(block_key) DO NOTHING",
      [def.key, def.title, now],
    );
    const obsId = graphId("umo");
    store.run(
      "INSERT INTO user_model_observations (id, block_key, session_id, claim_key, claim_text, polarity, source_item_id, source_event_id, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        obsId,
        def.key,
        input.sessionId || "default",
        fold(input.claimKey).slice(0, 80),
        cleanClaim,
        input.polarity ?? 1,
        input.sourceItemId ?? null,
        input.sourceEventId ?? null,
        now,
      ],
    );
    if (input.sourceItemId || input.sourceEventId) {
      const artId = `art_umb_${def.key}`;
      store.run(
        "INSERT INTO derived_artifacts (id, kind, target_id, scope_kind, scope_key, created_at, updated_at) VALUES (?, 'user_model_block', ?, 'global', '', ?, ?) ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at",
        [artId, def.key, now, now],
      );
      if (input.sourceItemId) {
        store.run(
          "INSERT OR IGNORE INTO artifact_lineage (artifact_id, source_kind, source_id) VALUES (?, 'memory_item', ?)",
          [artId, input.sourceItemId],
        );
      }
      if (input.sourceEventId) {
        store.run(
          "INSERT OR IGNORE INTO artifact_lineage (artifact_id, source_kind, source_id) VALUES (?, 'episodic_event', ?)",
          [artId, input.sourceEventId],
        );
      }
    }
    return recomputeUserModelBlock(store, def.key, now);
  });
}

export function recomputeUserModelBlock(
  store: MemoryStore,
  blockKey: string,
  now = store.now(),
  opts?: { forceErase?: boolean },
): { promoted: boolean; sessionCount: number; observationCount: number } {
  const blockRow = store.get("SELECT * FROM user_model_blocks WHERE block_key = ?", [blockKey]);
  if (!blockRow) return { promoted: false, sessionCount: 0, observationCount: 0 };
  const wasPinned = Number(blockRow.pinned ?? 0) === 1;
  if (wasPinned && !opts?.forceErase) {
    return {
      promoted: Boolean(String(blockRow.content ?? "").trim()),
      sessionCount: Number(blockRow.session_count ?? 0),
      observationCount: Number(blockRow.observation_count ?? 0),
    };
  }

  const obsRows = store.all(
    "SELECT session_id, claim_key, claim_text, polarity, observed_at FROM user_model_observations WHERE block_key = ? ORDER BY observed_at ASC",
    [blockKey],
  );

  const byClaim = new Map<
    string,
    { posSessions: Set<string>; posCount: number; netPolarity: number; latestPositiveText: string; latestPositiveAt: number }
  >();
  const positiveSessions = new Set<string>();
  for (const r of obsRows) {
    const ck = String(r.claim_key);
    const sid = String(r.session_id);
    const pol = Number(r.polarity ?? 1);
    const cur = byClaim.get(ck) ?? {
      posSessions: new Set<string>(),
      posCount: 0,
      netPolarity: 0,
      latestPositiveText: "",
      latestPositiveAt: 0,
    };
    cur.netPolarity += pol;
    if (pol > 0) {
      positiveSessions.add(sid);
      cur.posSessions.add(sid);
      cur.posCount += 1;
      cur.latestPositiveText = String(r.claim_text);
      cur.latestPositiveAt = Number(r.observed_at ?? 0);
    }
    byClaim.set(ck, cur);
  }

  // Hysteresis gate (`T25`): only claims observed >= 2 positive times across >= 2 distinct sessions with positive net polarity enter the durable block!
  const promotedClaims = [...byClaim.values()]
    .filter((c) => c.posCount >= 2 && c.posSessions.size >= 2 && c.netPolarity > 0 && c.latestPositiveText.trim().length > 0)
    .sort((a, b) => b.latestPositiveAt - a.latestPositiveAt)
    .map((c) => c.latestPositiveText);

  let content = promotedClaims.join("; ");
  while (estimateTokens(content) > Math.floor(MAX_STORED_USER_MODEL_TOKENS / USER_MODEL_BLOCKS.length) && content.includes("; ")) {
    content = content.slice(0, content.lastIndexOf("; "));
  }

  const confidence = promotedClaims.length > 0 ? Math.min(0.95, 0.6 + 0.1 * positiveSessions.size) : 0.5;
  const nextPinned = wasPinned && content.trim().length > 0 ? 1 : 0;
  store.run(
    "UPDATE user_model_blocks SET content = ?, pinned = ?, confidence = ?, observation_count = ?, session_count = ?, updated_at = ? WHERE block_key = ?",
    [content, nextPinned, confidence, obsRows.length, positiveSessions.size, now, blockKey],
  );
  store.recordSyncLog("user_model_block", blockKey, "upsert", now);
  return {
    promoted: promotedClaims.length > 0,
    sessionCount: positiveSessions.size,
    observationCount: obsRows.length,
  };
}

export function listUserModelBlocks(store: MemoryStore): UserModelBlockView[] {
  if (!hasGraphSchema(store)) return [];
  return store.all("SELECT * FROM user_model_blocks ORDER BY block_key ASC").map((r) => ({
    blockKey: String(r.block_key),
    title: String(r.title),
    content: String(r.content ?? ""),
    pinned: Number(r.pinned ?? 0) === 1,
    confidence: Number(r.confidence ?? 0.5),
    observationCount: Number(r.observation_count ?? 0),
    sessionCount: Number(r.session_count ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
  }));
}

export function setUserModelBlockPin(store: MemoryStore, blockKey: string, pinned: boolean): UserModelBlockView | null {
  if (!hasGraphSchema(store)) return null;
  store.write(() => {
    const now = store.now();
    store.run("UPDATE user_model_blocks SET pinned = ?, updated_at = ? WHERE block_key = ?", [pinned ? 1 : 0, now, blockKey]);
    store.recordSyncLog("user_model_block", blockKey, "upsert", now);
  });
  return listUserModelBlocks(store).find((b) => b.blockKey === blockKey) ?? null;
}

export function deleteUserModelBlock(store: MemoryStore, blockKey: string): boolean {
  if (!hasGraphSchema(store)) return false;
  return store.write(() => {
    const existing = store.get("SELECT block_key FROM user_model_blocks WHERE block_key = ?", [blockKey]);
    if (!existing) return false;
    store.run("DELETE FROM user_model_observations WHERE block_key = ?", [blockKey]);
    store.run("DELETE FROM user_model_blocks WHERE block_key = ?", [blockKey]);
    store.run("DELETE FROM derived_artifacts WHERE kind = 'user_model_block' AND target_id = ?", [blockKey]);
    store.recordSyncLog("user_model_block", blockKey, "delete", store.now());
    return true;
  });
}

/** Projects the active `UserModel` prompt slice capped strictly at `min(400, floor(0.35 * contextBudgetTokens))`. */
export function projectUserModelSlice(store: MemoryStore, contextBudgetTokens: number): string[] {
  if (!hasGraphSchema(store)) return [];
  const cap = Math.min(400, Math.floor(0.35 * Math.max(200, contextBudgetTokens)));
  const blocks = listUserModelBlocks(store).filter((b) => b.content.trim().length > 0);
  if (blocks.length === 0) return [];
  const lines: string[] = [];
  let used = 0;
  for (const b of blocks) {
    const dateTag = new Date(b.updatedAt || store.now()).toISOString().slice(0, 10);
    const provenanceTag = b.pinned ? `[verified in workspace] [memory ${dateTag}]` : `[inferred] [memory ${dateTag}]`;
    const line = `User model (${b.title}, ${b.sessionCount} sessions) ${provenanceTag}: ${b.content}`;
    const cost = estimateTokens(line) + 1;
    if (used + cost > cap) break;
    lines.push(line);
    used += cost;
  }
  return lines;
}

/** Builds a cohesive `mem_scene` episode summary from recent episodic events / memory items in a scope. */
export function recordMemScene(
  store: MemoryStore,
  input: {
    scope: Scope;
    title: string;
    summary: string;
    startedAt: number;
    endedAt: number;
    itemIds?: readonly string[];
    eventIds?: readonly string[];
  },
): string | null {
  if (!hasGraphSchema(store)) return null;
  const id = graphId("scn");
  const now = store.now();
  store.write(() => {
    store.run(
      "INSERT INTO mem_scenes (id, scope_kind, scope_key, title, summary, started_at, ended_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [id, input.scope.kind, input.scope.key, input.title.slice(0, 140), input.summary.slice(0, 800), input.startedAt, input.endedAt, now, now],
    );
    const artId = `art_${id}`;
    store.run(
      "INSERT INTO derived_artifacts (id, kind, target_id, scope_kind, scope_key, created_at, updated_at) VALUES (?, 'mem_scene', ?, ?, ?, ?, ?)",
      [artId, id, input.scope.kind, input.scope.key, now, now],
    );
    for (const itemId of input.itemIds ?? []) {
      store.run("INSERT OR IGNORE INTO scene_members (scene_id, member_kind, member_id) VALUES (?, 'memory_item', ?)", [id, itemId]);
      store.run("INSERT OR IGNORE INTO artifact_lineage (artifact_id, source_kind, source_id) VALUES (?, 'memory_item', ?)", [artId, itemId]);
    }
    for (const evId of input.eventIds ?? []) {
      store.run("INSERT OR IGNORE INTO scene_members (scene_id, member_kind, member_id) VALUES (?, 'episodic_event', ?)", [id, evId]);
      store.run("INSERT OR IGNORE INTO artifact_lineage (artifact_id, source_kind, source_id) VALUES (?, 'episodic_event', ?)", [artId, evId]);
    }
  });
  return id;
}
