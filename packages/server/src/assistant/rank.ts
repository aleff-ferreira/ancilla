import type { MemoryItem, MemoryKind, RetrievedMemory, RetrievalQuery, Scope } from "./types.js";
import { containment, matchesIdentifier, tokenSet } from "./text.js";

/**
 * Chooses which memories matter to a question. The store produces the text hits (FTS5, BM25) and the always-on
 * sets (pinned, standing rules, commitments that are due); this module decides who is eligible at all, scores
 * the rest, and drops what repeats. Identity, project, thread, time and standing are filters before they are
 * scores: a memory from another account or another project is never merely ranked low, it is not a candidate.
 */

const DAY = 86_400_000;

/** How long a kind of memory stays as fresh as a new one: after this it is worth half as much. Rules and procedures do not age. */
const HALF_LIFE_DAYS: Record<MemoryKind, number> = {
  working: 2,
  event: 45,
  fact: 400,
  preference: 400,
  decision: 180,
  commitment: Infinity,
  constraint: Infinity,
  procedure: Infinity,
};

// Phrases that are about what the user said before. Plain "what is the X" is not one of them: that asks for a fact
// about the world as often as one about the user, and a note saying "nothing is saved" on every such question
// would cost tokens and mean nothing.
const ASKS = [
  /\bdo you (?:still )?(?:remember|recall)\b/i,
  /\bwhat(?:'s| is| was| were| are) (?:my|our)\b/i,
  /\bdid i (?:tell|say|mention|ask|decide)\b/i,
  /\blast time (?:we|i)\b|\bearlier (?:we|i|you)\b|\bpreviously (?:we|i|you)\b|\bwe (?:discussed|agreed|decided)\b/i,
  /\bwhat do you know about me\b|\bwho am i\b/i,
  /\bas i (?:told|said|mentioned)\b|\bremind me what\b/i,
  /\b(?:voc[êe] )?(?:ainda )?(?:se )?lembra\b/iu,
  /\bqual (?:[ée]|era) (?:o |a )?(?:meu|minha|nosso|nossa)\b/iu,
  /\bo que voc[êe] sabe sobre mim\b|\bquem sou eu\b/iu,
  /\b(?:te )?acuerdas\b|\brecuerdas\b/iu,
  /\bcu[áa]l (?:es|era) (?:mi|nuestro|nuestra)\b/iu,
  /\bqu[ée] sabes (?:de|sobre) m[íi]\b|\bqui[ée]n soy\b/iu,
];

/** The question is about what the assistant remembers, so an empty answer must be said, not filled in. */
export function asksAboutMemory(text: string): boolean {
  return ASKS.some((pattern) => pattern.test(text));
}

const BROAD = [
  /\bwhat do you know about me\b/i,
  /\bwho am i\b/i,
  /\bwhat (?:are|were) my (?:rules|preferences|constraints|standing rules|goals)\b/i,
  /\bwhat have i (?:told|said to) you\b/i,
  /\btell me (?:everything|all) you (?:remember|know)\b/i,
  /\bwhat (?:do|did) you (?:remember|have saved)\b/i,
  /\bo que voc[êe] sabe sobre mim\b/iu,
  /\bquem sou eu\b/iu,
  /\bquais s[ãa]o (?:as )?minhas (?:regras|prefer[êe]ncias|restri[cç][õo]es|metas)\b/iu,
  /\bqu[ée] sabes (?:de|sobre) m[íi]\b/iu,
  /\bqui[ée]n soy\b/iu,
  /\bcu[áa]les son mis (?:reglas|preferencias|restricciones|metas)\b/iu,
];

/** The question asks for everything remembered, so whatever is shown answers it, and only an empty block is "nothing". */
export function asksForEverything(text: string): boolean {
  return BROAD.some((pattern) => pattern.test(text));
}

export function scopeKey(scope: Scope): string {
  return `${scope.kind}:${scope.key}`;
}

/** The scopes a turn can see: everywhere, its account, its project and its own thread. Nothing else. */
export function visibleScopes(parts: { account?: string; project?: string; thread?: string }): Scope[] {
  const out: Scope[] = [{ kind: "global", key: "" }];
  if (parts.account) out.push({ kind: "account", key: parts.account });
  if (parts.project) out.push({ kind: "project", key: parts.project });
  if (parts.thread) out.push({ kind: "thread", key: parts.thread });
  return out;
}

/** Whether an item may be considered for this question at all. */
export function eligible(item: MemoryItem, query: RetrievalQuery): boolean {
  if (item.status === "deleted" || item.status === "pending") return false;
  if (query.asOf !== undefined) {
    // A question about a past moment: whatever existed then and had not been replaced yet, whatever its status is now.
    if (!new Set(query.scopes.map(scopeKey)).has(scopeKey(item.scope))) return false;
    if (item.observedAt > query.asOf) return false;
    if (item.validFrom !== null && item.validFrom > query.asOf) return false;
    if (item.validTo !== null && item.validTo <= query.asOf) return false;
    return true;
  }
  if (item.status === "superseded" && !query.history) return false;
  if (item.status !== "superseded" && item.commitment && item.commitment !== "open") return false;
  const visible = new Set(query.scopes.map(scopeKey));
  if (!visible.has(scopeKey(item.scope))) return false;
  if (!query.history) {
    if (item.validFrom !== null && item.validFrom > query.now) return false;
    if (item.validTo !== null && item.validTo <= query.now) return false;
  }
  return true;
}

/** An item about something that changes, now old enough that it must be checked before it is relied on. */
export function isStale(item: MemoryItem, now: number): boolean {
  return item.revalidateAfterMs !== null && now - item.lastConfirmedAt > item.revalidateAfterMs;
}

/** A commitment that is overdue or falls due within three days. */
export function isDueSoon(item: MemoryItem, now: number): boolean {
  return item.kind === "commitment" && item.commitment === "open" && item.dueAt !== null && item.dueAt - now <= 3 * DAY;
}

const SCOPE_BOOST: Record<Scope["kind"], number> = { thread: 0.15, project: 0.1, account: 0.05, global: 0 };
const KIND_BOOST: Record<MemoryKind, number> = { constraint: 0.2, preference: 0.1, commitment: 0.05, procedure: 0.05, decision: 0.04, fact: 0.02, event: 0, working: 0.08 };

const ITEM_TOKENS = new WeakMap<MemoryItem, Set<string>>();

export function itemTokenSet(item: MemoryItem): Set<string> {
  let cached = ITEM_TOKENS.get(item);
  if (!cached) {
    cached = tokenSet(item.text);
    ITEM_TOKENS.set(item, cached);
  }
  return cached;
}

export interface Hit {
  item: MemoryItem;
  /** 0 to 1, normalised over this query's text hits; 0 for an item that is here for another reason. */
  lexical: number;
  /** 1-based ordinal rank from BM25/FTS ordering when produced by `textSearch`. */
  bm25Rank?: number;
  /** Set when what found it was not words but nearness in meaning or an associative graph walk. */
  by?: "meaning" | "graph";
  /** Entity or scene label when reached via `by === "graph"`. */
  via?: string;
}

const RRF_K = 60;
const MMR_LAMBDA = 0.7;
const DUPLICATE_SIM_THRESHOLD = 0.85;
const MAX_MMR_POOL = 120;

interface FusedCandidate {
  item: MemoryItem;
  lexStrength: number;
  bm25Rank: number | null;
  semStrength: number;
  graphStrength: number;
  graphVia: string | null;
  overlap: number;
  lexRank: number | null;
  semRank: number | null;
  graphRank: number | null;
  ovlRank: number | null;
}

function rrfNorm(rank: number | null): number {
  return rank === null ? 0 : (RRF_K + 1) / (RRF_K + rank);
}

function assignCompetitionRanks<T>(
  items: T[],
  compare: (a: T, b: T) => number,
  setRank: (item: T, rank: number) => void,
): void {
  if (items.length === 0) return;
  items.sort(compare);
  let currentRank = 1;
  setRank(items[0]!, currentRank);
  for (let i = 1; i < items.length; i += 1) {
    if (compare(items[i - 1]!, items[i]!) !== 0) {
      currentRank = i + 1;
    }
    setRank(items[i]!, currentRank);
  }
}

function tokenSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let both = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const w of small) {
    if (large.has(w)) both += 1;
  }
  return both / Math.max(a.size, b.size);
}

function isNearDuplicate(candidate: RetrievedMemory, candSet: Set<string>, kept: RetrievedMemory, keptSet: Set<string>): boolean {
  if (kept.item.kind !== candidate.item.kind || kept.item.status !== candidate.item.status) {
    return false;
  }
  // Never drop differing contested items so contradictory memories surface together for resolution.
  if (
    candidate.item.status === "contested" &&
    kept.item.text.trim().toLowerCase() !== candidate.item.text.trim().toLowerCase()
  ) {
    return false;
  }
  if (candSet.size === 0 && keptSet.size === 0) {
    return exactDuplicateKey(candidate.item) === exactDuplicateKey(kept.item);
  }
  return tokenSimilarity(candSet, keptSet) >= DUPLICATE_SIM_THRESHOLD;
}

export function rankMemories(query: RetrievalQuery, hits: readonly Hit[]): RetrievedMemory[] {
  const q = tokenSet(query.text);
  const lower = query.text.toLowerCase();
  const byId = new Map<string, FusedCandidate>();

  for (const hit of hits) {
    const { item } = hit;
    if (!eligible(item, query)) continue;
    let entry = byId.get(item.id);
    if (!entry) {
      entry = {
        item,
        lexStrength: 0,
        bm25Rank: null,
        semStrength: 0,
        graphStrength: 0,
        graphVia: null,
        overlap: containment(q, itemTokenSet(item)),
        lexRank: null,
        semRank: null,
        graphRank: null,
        ovlRank: null,
      };
      byId.set(item.id, entry);
    }
    if (hit.by === "meaning") {
      if (hit.lexical > entry.semStrength) entry.semStrength = hit.lexical;
    } else if (hit.by === "graph") {
      if (hit.lexical > entry.graphStrength) {
        entry.graphStrength = hit.lexical;
        entry.graphVia = hit.via ?? "graph";
      }
    } else {
      if (hit.lexical > entry.lexStrength) entry.lexStrength = hit.lexical;
      if (typeof hit.bm25Rank === "number" && Number.isFinite(hit.bm25Rank) && hit.bm25Rank > 0) {
        entry.bm25Rank = entry.bm25Rank === null ? hit.bm25Rank : Math.min(entry.bm25Rank, hit.bm25Rank);
      }
    }
  }

  const candidates = [...byId.values()];
  if (candidates.length === 0) return [];

  assignCompetitionRanks(
    candidates.filter((c) => c.lexStrength > 0),
    (a, b) => {
      if (a.bm25Rank !== null && b.bm25Rank !== null && a.bm25Rank !== b.bm25Rank) {
        return a.bm25Rank - b.bm25Rank;
      }
      if (a.bm25Rank !== null && b.bm25Rank === null) return -1;
      if (a.bm25Rank === null && b.bm25Rank !== null) return 1;
      const diff = b.lexStrength - a.lexStrength;
      return Math.abs(diff) <= 1e-12 ? 0 : diff > 0 ? 1 : -1;
    },
    (c, rank) => {
      c.lexRank = rank;
    },
  );
  assignCompetitionRanks(
    candidates.filter((c) => c.semStrength > 0),
    (a, b) => {
      const diff = b.semStrength - a.semStrength;
      return Math.abs(diff) <= 1e-12 ? 0 : diff > 0 ? 1 : -1;
    },
    (c, rank) => {
      c.semRank = rank;
    },
  );
  assignCompetitionRanks(
    candidates.filter((c) => c.graphStrength > 0),
    (a, b) => {
      const diff = b.graphStrength - a.graphStrength;
      return Math.abs(diff) <= 1e-12 ? 0 : diff > 0 ? 1 : -1;
    },
    (c, rank) => {
      c.graphRank = rank;
    },
  );
  assignCompetitionRanks(
    candidates.filter((c) => c.overlap > 0),
    (a, b) => {
      const diff = b.overlap - a.overlap;
      return Math.abs(diff) <= 1e-12 ? 0 : diff > 0 ? 1 : -1;
    },
    (c, rank) => {
      c.ovlRank = rank;
    },
  );

  const out: RetrievedMemory[] = [];
  for (const c of candidates) {
    const { item } = c;
    const why: string[] = [];
    const hasPrimaryChannel = c.lexRank !== null || c.semRank !== null || c.graphRank !== null;
    let score =
      0.55 * rrfNorm(c.lexRank) +
      0.55 * rrfNorm(c.semRank) +
      0.48 * rrfNorm(c.graphRank) +
      (hasPrimaryChannel ? 0.005 : 0.2) * rrfNorm(c.ovlRank);

    if (c.lexStrength > 0) why.push("text match");
    if (c.semStrength > 0) why.push("close in meaning");
    if (c.graphStrength > 0) why.push(`linked via ${c.graphVia ?? "graph"}`);
    if (c.overlap > 0 && c.lexStrength === 0 && c.semStrength === 0 && c.graphStrength === 0) {
      why.push("words in common");
    }

    const exactIds = item.identifiers.length > 0 ? item.identifiers.filter((id) => matchesIdentifier(lower, id)) : [];
    if (exactIds.length > 0) {
      score += 0.35;
      why.push(`identifier ${exactIds[0]}`);
    }
    if (item.pinned) {
      score += 0.4;
      why.push("pinned");
    }
    const dueSoon = isDueSoon(item, query.now);
    if (dueSoon) {
      score += 0.35;
      why.push("due soon");
    }
    if (item.kind === "constraint") why.push("standing rule");
    const alwaysOn = item.pinned || item.kind === "constraint" || item.kind === "working" || dueSoon;
    if (score > 0 || alwaysOn) {
      score += SCOPE_BOOST[item.scope.kind] + KIND_BOOST[item.kind];
    }

    const half = HALF_LIFE_DAYS[item.kind];
    const age = Math.max(0, ((query.asOf ?? query.now) - item.observedAt) / DAY);
    const decay = half === Infinity ? 1 : Math.max(0.3, Math.pow(0.5, age / half));
    score *= decay * (0.6 + 0.4 * item.confidence);

    if (item.basis === "inferred") {
      score *= 0.6;
      why.push("tentative");
    }
    // Said about the past, a note is not "out of date": it is what held then.
    const stale = query.asOf === undefined && isStale(item, query.now);
    if (stale) {
      score *= 0.85;
      why.push("may be out of date");
    }
    if (item.status === "contested") why.push("disputed");
    if (item.status === "superseded") why.push("history");
    if (score > 0) out.push({ item, score, why, stale });
  }

  out.sort((a, b) => b.score - a.score || b.item.observedAt - a.item.observedAt || a.item.id.localeCompare(b.item.id));
  return diversifyMmr(out, query.limit);
}

function exactDuplicateKey(item: MemoryItem): string {
  return `${item.kind}\0${item.status}\0${item.text.trim().toLowerCase()}`;
}

/** Maximal Marginal Relevance selection (`lambda = 0.7`) with near-duplicate suppression (`>= 0.85`). */
function diversifyMmr(sorted: RetrievedMemory[], limit?: number): RetrievedMemory[] {
  const maxKeep = limit !== undefined && limit > 0 ? limit : Infinity;
  if (sorted.length <= 1) return sorted.slice(0, maxKeep);

  const poolLimit = Math.min(
    sorted.length,
    maxKeep === Infinity ? MAX_MMR_POOL : Math.min(Math.max(maxKeep * 3, MAX_MMR_POOL), MAX_MMR_POOL * 2),
  );
  const pool = sorted.slice(0, poolLimit).map((m) => ({ m, set: itemTokenSet(m.item), dropped: false }));
  const maxScore = Math.max(sorted[0]!.score, 1e-9);

  const kept: RetrievedMemory[] = [];
  const keptSets: Set<string>[] = [];

  const first = pool[0]!;
  kept.push(first.m);
  keptSets.push(first.set);
  first.dropped = true;

  let remainingCount = pool.length - 1;
  while (kept.length < maxKeep && remainingCount > 0) {
    let bestIdx = -1;
    let bestMmr = -Infinity;

    for (let i = 0; i < pool.length; i += 1) {
      const cand = pool[i]!;
      if (cand.dropped) continue;

      let duplicate = false;
      let maxSim = 0;
      for (let j = 0; j < kept.length; j += 1) {
        const k = kept[j]!;
        const kSet = keptSets[j]!;
        if (isNearDuplicate(cand.m, cand.set, k, kSet)) {
          duplicate = true;
          break;
        }
        const sim = tokenSimilarity(cand.set, kSet);
        if (sim > maxSim) maxSim = sim;
      }
      if (duplicate) {
        cand.dropped = true;
        remainingCount -= 1;
        continue;
      }

      const mmr = MMR_LAMBDA * (cand.m.score / maxScore) - (1 - MMR_LAMBDA) * maxSim;
      if (bestIdx === -1 || mmr > bestMmr + 1e-12) {
        bestIdx = i;
        bestMmr = mmr;
      }
    }

    if (bestIdx === -1) break;
    const chosen = pool[bestIdx]!;
    chosen.dropped = true;
    remainingCount -= 1;
    kept.push(chosen.m);
    keptSets.push(chosen.set);
  }

  if (kept.length < maxKeep && poolLimit < sorted.length) {
    // Index kept items by exact normalized text and rarest-token posting lists for O(N) tail deduplication.
    const seenExact = new Set<string>();
    const inverted = new Map<string, number[]>();
    const indexKept = (idx: number, item: MemoryItem, set: Set<string>): void => {
      seenExact.add(exactDuplicateKey(item));
      if (set.size === 0) return;
      for (const token of set) {
        let list = inverted.get(token);
        if (!list) {
          list = [];
          inverted.set(token, list);
        }
        list.push(idx);
      }
    };
    for (let j = 0; j < kept.length; j += 1) {
      indexKept(j, kept[j]!.item, keptSets[j]!);
    }

    for (let i = poolLimit; i < sorted.length && kept.length < maxKeep; i += 1) {
      const cand = sorted[i]!;
      const candSet = itemTokenSet(cand.item);
      let duplicate = false;

      if (seenExact.has(exactDuplicateKey(cand.item))) {
        duplicate = true;
      } else if (candSet.size > 0) {
        // By pigeonhole, any item with >= 0.85 similarity must share at least one of the k rarest tokens.
        const reqOverlap = Math.ceil(DUPLICATE_SIM_THRESHOLD * candSet.size - 1e-12);
        const probeCount = Math.max(1, candSet.size - reqOverlap + 1);
        const tokensByFreq = [...candSet]
          .map((token) => ({ token, list: inverted.get(token) }))
          .sort((a, b) => (a.list?.length ?? 0) - (b.list?.length ?? 0));

        if (probeCount === 1) {
          const list = tokensByFreq[0]?.list;
          if (list) {
            for (let p = 0; p < list.length; p += 1) {
              const j = list[p]!;
              if (isNearDuplicate(cand, candSet, kept[j]!, keptSets[j]!)) {
                duplicate = true;
                break;
              }
            }
          }
        } else {
          const checked = new Set<number>();
          for (let t = 0; t < probeCount && !duplicate; t += 1) {
            const list = tokensByFreq[t]?.list;
            if (!list) continue;
            for (let p = 0; p < list.length; p += 1) {
              const j = list[p]!;
              if (checked.has(j)) continue;
              checked.add(j);
              if (isNearDuplicate(cand, candSet, kept[j]!, keptSets[j]!)) {
                duplicate = true;
                break;
              }
            }
          }
        }
      }

      if (!duplicate) {
        const newIdx = kept.length;
        kept.push(cand);
        keptSets.push(candSet);
        indexKept(newIdx, cand.item, candSet);
      }
    }
  }

  return kept;
}
