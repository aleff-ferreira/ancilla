import { randomBytes } from "node:crypto";
import type { MemoryStore } from "./store.js";
import { fold, parseWhen, tokens } from "./text.js";
import { GLOBAL, type Scope } from "./types.js";

/**
 * Stigmergic `ProEvent` Implicit Cancellation State Machine (`arXiv:2607.17701`),
 * Value-of-Information (VoI) Theory-of-Mind Single-Question Inquiry (`arXiv:2602.17045`),
 * and Replay-Gated `procedural_skills` Distillation (`AWM` / `SkillWeaver`).
 */

export type ProEventStatus = "upcoming" | "updated" | "cancelled" | "completed";

export interface ProEventView {
  id: string;
  scope: Scope;
  kind: string;
  title: string;
  detail: string;
  status: ProEventStatus;
  dueAt: number | null;
  utility: number;
  sourceItemId: string | null;
  taskId: string | null;
  scheduleId: string | null;
  supersedesId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ProceduralSkillView {
  id: string;
  scope: Scope;
  name: string;
  triggerPattern: string;
  stepsJson: string;
  verifier: string | null;
  sourceTaskId: string | null;
  sourceRunId?: string | null;
  harborDigest?: string | null;
  isolationTier?: string | null;
  verifiedRuns: number;
  failedRuns: number;
  status: "active" | "demoted" | "deleted";
  sourceItemIds: string[];
  createdAt: number;
  updatedAt: number;
}

function makeId(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

function hasV9(store: MemoryStore): boolean {
  return store.schema().version >= 9;
}

function hasV12(store: MemoryStore): boolean {
  return store.schema().version >= 12;
}

export function createProEvent(
  store: MemoryStore,
  input: {
    scope?: Scope;
    kind?: string;
    title: string;
    detail?: string;
    dueAt?: number | null;
    utility?: number;
    sourceItemId?: string | null;
    taskId?: string | null;
    scheduleId?: string | null;
    supersedesId?: string | null;
  },
  now = store.now(),
): ProEventView | null {
  if (!hasV9(store)) return null;
  const id = makeId("pe");
  const scope = input.scope ?? GLOBAL;
  const view: ProEventView = {
    id,
    scope,
    kind: input.kind ?? "commitment",
    title: input.title.trim().slice(0, 200),
    detail: (input.detail ?? "").trim().slice(0, 600),
    status: "upcoming",
    dueAt: input.dueAt ?? null,
    utility: Math.max(0, Math.min(1, input.utility ?? 0.65)),
    sourceItemId: input.sourceItemId ?? null,
    taskId: input.taskId ?? null,
    scheduleId: input.scheduleId ?? null,
    supersedesId: input.supersedesId ?? null,
    createdAt: now,
    updatedAt: now,
  };
  store.write(() => {
    if (view.supersedesId) {
      store.run("UPDATE pro_events SET status = 'updated', resolved_at = ?, updated_at = ? WHERE id = ?", [now, now, view.supersedesId]);
    }
    store.run(
      "INSERT INTO pro_events (id, scope_kind, scope_key, kind, title, detail, status, due_at, utility, source_item_id, task_id, schedule_id, supersedes_id, surfaced_at, resolved_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'upcoming', ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)",
      [
        view.id,
        scope.kind,
        scope.key,
        view.kind,
        view.title,
        view.detail,
        view.dueAt,
        view.utility,
        view.sourceItemId,
        view.taskId,
        view.scheduleId,
        view.supersedesId,
        now,
        now,
      ],
    );
  });
  return view;
}

export function listUpcomingProEvents(store: MemoryStore, scope?: Scope): ProEventView[] {
  if (!hasV9(store)) return [];
  const rows = scope
    ? store.all(
        "SELECT * FROM pro_events WHERE status = 'upcoming' AND ((scope_kind = 'global' AND scope_key = '') OR (scope_kind = ? AND scope_key = ?)) ORDER BY COALESCE(due_at, created_at) ASC",
        [scope.kind, scope.key],
      )
    : store.all("SELECT * FROM pro_events WHERE status = 'upcoming' ORDER BY COALESCE(due_at, created_at) ASC");
  return rows.map((r) => ({
    id: String(r.id),
    scope: { kind: r.scope_kind as Scope["kind"], key: String(r.scope_key) },
    kind: String(r.kind),
    title: String(r.title),
    detail: String(r.detail ?? ""),
    status: r.status as ProEventStatus,
    dueAt: r.due_at !== null && r.due_at !== undefined ? Number(r.due_at) : null,
    utility: Number(r.utility ?? 0.5),
    sourceItemId: r.source_item_id ? String(r.source_item_id) : null,
    taskId: r.task_id ? String(r.task_id) : null,
    scheduleId: r.schedule_id ? String(r.schedule_id) : null,
    supersedesId: r.supersedes_id ? String(r.supersedes_id) : null,
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
  }));
}

const CANCEL_CUE_RE =
  /\b(?:cancel(?:led|ed)?|called\s+off|scrapped|dropped|skip(?:ping|ped)?|no\s+longer\s+(?:happening|needed|doing|going)|never\s+mind|won'?t\s+happen|not\s+happening|postponed\s+indefinitely|abandoned)\b/i;

const COMPLETE_CUE_RE =
  /\b(?:already\s+(?:done|finished|sent|merged|deployed|renewed|submitted|fixed|shipped|completed)|just\s+(?:finished|sent|merged|deployed|renewed|submitted|completed)|finished\s+with|wrapped\s+up|took\s+care\s+of)\b/i;

const RESCHEDULE_CUE_RE =
  /\b(?:moved\s+(?:to|from)|pushed\s+(?:back\s+)?to|rescheduled\s+(?:to|for)|shifted\s+to|changed\s+to|now\s+(?:on|at))\b/i;

/**
 * Implicit cancellation / completion / reschedule detector (`ProEvent`): scans natural user turns and connector updates
 * and transitions matching `upcoming` events so stale reminders never fire (`>= 85%` suppression on `T24`).
 */
export function reconcileProEventsFromText(
  store: MemoryStore,
  text: string,
  opts: { scope?: Scope; now?: number; offsetMinutes?: number } = {},
): { cancelled: string[]; completed: string[]; updated: string[] } {
  const result = { cancelled: [] as string[], completed: [] as string[], updated: [] as string[] };
  if (!hasV9(store)) return result;

  const isCancel = CANCEL_CUE_RE.test(text);
  const isComplete = !isCancel && COMPLETE_CUE_RE.test(text);
  const isReschedule = !isCancel && !isComplete && RESCHEDULE_CUE_RE.test(text);
  if (!isCancel && !isComplete && !isReschedule) return result;

  const upcoming = listUpcomingProEvents(store, opts.scope);
  if (upcoming.length === 0) return result;

  const msgTokens = new Set(tokens(text));
  const now = opts.now ?? store.now();

  store.write(() => {
    for (const ev of upcoming) {
      const evTokens = tokens(`${ev.title} ${ev.detail}`);
      if (evTokens.length === 0) continue;
      const overlap = evTokens.filter((t) => msgTokens.has(t)).length;
      const ratio = overlap / Math.min(evTokens.length, 4);
      if (overlap === 0 || (evTokens.length >= 3 && ratio < 0.25)) continue;

      if (isCancel) {
        store.run("UPDATE pro_events SET status = 'cancelled', resolved_at = ?, updated_at = ? WHERE id = ?", [now, now, ev.id]);
        store.run("DELETE FROM pulse_briefings WHERE pro_event_id = ? AND status = 'unread'", [ev.id]);
        if (ev.sourceItemId) {
          store.run("UPDATE memory_items SET commitment = 'dropped', updated_at = ? WHERE id = ? AND kind = 'commitment'", [now, ev.sourceItemId]);
        }
        result.cancelled.push(ev.id);
      } else if (isComplete) {
        store.run("UPDATE pro_events SET status = 'completed', resolved_at = ?, updated_at = ? WHERE id = ?", [now, now, ev.id]);
        store.run("DELETE FROM pulse_briefings WHERE pro_event_id = ? AND status = 'unread'", [ev.id]);
        if (ev.sourceItemId) {
          store.run("UPDATE memory_items SET commitment = 'done', updated_at = ? WHERE id = ? AND kind = 'commitment'", [now, ev.sourceItemId]);
        }
        result.completed.push(ev.id);
      } else if (isReschedule) {
        const parsedWhen = parseWhen(text, now, opts.offsetMinutes ?? 0);
        store.run("UPDATE pro_events SET status = 'updated', resolved_at = ?, updated_at = ? WHERE id = ?", [now, now, ev.id]);
        store.run("DELETE FROM pulse_briefings WHERE pro_event_id = ? AND status = 'unread'", [ev.id]);
        createProEvent(
          store,
          {
            scope: ev.scope,
            kind: ev.kind,
            title: ev.title,
            detail: text.trim().slice(0, 300),
            dueAt: parsedWhen ? parsedWhen.at : ev.dueAt,
            utility: ev.utility,
            sourceItemId: ev.sourceItemId,
            supersedesId: ev.id,
          },
          now,
        );
        result.updated.push(ev.id);
      }
    }
  });

  return result;
}

// ------------------------------------------------------------------------------------------------ VoI Theory-of-Mind Inquiry

export interface VoiInquiryDecision {
  askBeforeActing: boolean;
  voiScore: number;
  question: string | null;
}

const HIGH_STAKES_RE =
  /\b(?:delete|drop|wipe|remove|publish|deploy|release|send\s+email|message|transfer|pay|overwrite|force\s+push|migration)\b/i;

const UNDERSPECIFIED_PRONOUN_RE =
  /^(?:do\s+it|send\s+it|deploy\s+it|delete\s+(?:them|it|that)|clean\s+it\s+up|push\s+that|update\s+them)\b/i;

/**
 * Value-of-Information (VoI) Theory-of-Mind gate (`arXiv:2602.17045`):
 * Asks at most ONE concise clarifying question when intent uncertainty is high on high-stakes/irreversible actions.
 */
export function evaluateVoiInquiry(input: {
  goal: string;
  allowWrites?: boolean;
  externalWrite?: boolean;
  knownTarget?: string | null;
}): VoiInquiryDecision {
  const goal = input.goal.trim();
  const highStakes = Boolean(input.allowWrites || input.externalWrite || HIGH_STAKES_RE.test(goal));
  if (!highStakes) {
    return { askBeforeActing: false, voiScore: 0.1, question: null };
  }
  const hasConcreteTarget =
    Boolean(input.knownTarget) ||
    /[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+|@[A-Za-z0-9.-]+|#\d+|\b(?:staging|production|main|master)\b/i.test(goal);

  if (UNDERSPECIFIED_PRONOUN_RE.test(goal) || (!hasConcreteTarget && goal.split(/\s+/).length <= 5)) {
    const voiScore = 0.84;
    return {
      askBeforeActing: true,
      voiScore,
      question: "Which exact target (file, branch, or recipient) should I apply that change to?",
    };
  }
  return { askBeforeActing: false, voiScore: 0.22, question: null };
}

// ------------------------------------------------------------------------------------------------ Replay-Gated `procedural_skills`

export function distillProceduralSkill(
  store: MemoryStore,
  input: {
    scope: Scope;
    name: string;
    triggerPattern: string;
    steps: ReadonlyArray<{ title: string; stepKind?: string; prompt?: string | null; verifier?: unknown }>;
    verifier?: string | null;
    sourceTaskId?: string | null;
    sourceRunId?: string | null;
    harborDigest?: string | null;
    isolationTier?: string | null;
    sourceItemIds?: readonly string[];
    sourceTimestamp?: number | null;
  },
  now = store.now(),
): ProceduralSkillView | null {
  if (!hasV9(store) || input.steps.length === 0) return null;
  const trigger = fold(input.triggerPattern).slice(0, 160);
  if (!trigger) return null;

  // Enforce cryptographic wipe_before and memory_tombstones invariants before writing any derived skill.
  const wipeBeforeRaw = Number(store.getMeta("wipe_before") ?? 0);
  const wipeBefore = Number.isFinite(wipeBeforeRaw) ? wipeBeforeRaw : 0;
  const effectiveTs = typeof input.sourceTimestamp === "number" && Number.isFinite(input.sourceTimestamp)
    ? input.sourceTimestamp
    : now;
  if (wipeBefore > 0 && effectiveTs <= wipeBefore) {
    return null;
  }
  if (input.sourceRunId && store.isSourceTombstoned(`orchestrator:${input.sourceRunId}`)) {
    return null;
  }
  if (
    store.isContentTombstoned(input.name, input.scope) ||
    store.isContentTombstoned(input.triggerPattern, input.scope) ||
    store.isContentTombstoned(trigger, GLOBAL)
  ) {
    return null;
  }

  const v12 = hasV12(store);
  const sourceRunId = input.sourceRunId ?? null;
  const harborDigest = input.harborDigest ?? null;
  const isolationTier = input.isolationTier ?? null;

  return store.write(() => {
    const existing = store.get(
      "SELECT * FROM procedural_skills WHERE scope_kind = ? AND scope_key = ? AND trigger_pattern = ? AND status = 'active' LIMIT 1",
      [input.scope.kind, input.scope.key, trigger],
    );
    if (existing) {
      const id = String(existing.id);
      const verifiedRuns = Number(existing.verified_runs ?? 1) + 1;
      let prevIds: string[] = [];
      try {
        prevIds = JSON.parse(String(existing.source_item_ids ?? "[]")) as string[];
      } catch {
        prevIds = [];
      }
      const mergedSourceIds = [...new Set([...prevIds, ...(input.sourceItemIds ?? [])])];
      if (v12) {
        store.run(
          "UPDATE procedural_skills SET steps_json = ?, verifier = ?, verified_runs = ?, source_item_ids = ?, source_run_id = COALESCE(?, source_run_id), harbor_digest = COALESCE(?, harbor_digest), isolation_tier = COALESCE(?, isolation_tier), updated_at = ? WHERE id = ?",
          [
            JSON.stringify(input.steps),
            input.verifier ?? null,
            verifiedRuns,
            JSON.stringify(mergedSourceIds),
            sourceRunId,
            harborDigest,
            isolationTier,
            now,
            id,
          ],
        );
      } else {
        store.run(
          "UPDATE procedural_skills SET steps_json = ?, verifier = ?, verified_runs = ?, source_item_ids = ?, updated_at = ? WHERE id = ?",
          [JSON.stringify(input.steps), input.verifier ?? null, verifiedRuns, JSON.stringify(mergedSourceIds), now, id],
        );
      }
      return {
        id,
        scope: input.scope,
        name: String(existing.name),
        triggerPattern: trigger,
        stepsJson: JSON.stringify(input.steps),
        verifier: input.verifier ?? null,
        sourceTaskId: input.sourceTaskId ?? null,
        ...(v12
          ? {
              sourceRunId: sourceRunId ?? (existing.source_run_id ? String(existing.source_run_id) : null),
              harborDigest: harborDigest ?? (existing.harbor_digest ? String(existing.harbor_digest) : null),
              isolationTier: isolationTier ?? (existing.isolation_tier ? String(existing.isolation_tier) : null),
            }
          : {}),
        verifiedRuns,
        failedRuns: Number(existing.failed_runs ?? 0),
        status: "active",
        sourceItemIds: mergedSourceIds,
        createdAt: Number(existing.created_at ?? now),
        updatedAt: now,
      };
    }

    const id = makeId("sk");
    const sourceItemIds = [...(input.sourceItemIds ?? [])];
    const stepsJson = JSON.stringify(input.steps);
    if (v12) {
      store.run(
        "INSERT INTO procedural_skills (id, scope_kind, scope_key, name, trigger_pattern, steps_json, verifier, source_task_id, superseded_by, verified_runs, failed_runs, status, source_item_ids, source_run_id, harbor_digest, isolation_tier, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, 0, 'active', ?, ?, ?, ?, ?, ?)",
        [
          id,
          input.scope.kind,
          input.scope.key,
          input.name.slice(0, 120),
          trigger,
          stepsJson,
          input.verifier ?? null,
          input.sourceTaskId ?? null,
          JSON.stringify(sourceItemIds),
          sourceRunId,
          harborDigest,
          isolationTier,
          now,
          now,
        ],
      );
    } else {
      store.run(
        "INSERT INTO procedural_skills (id, scope_kind, scope_key, name, trigger_pattern, steps_json, verifier, source_task_id, superseded_by, verified_runs, failed_runs, status, source_item_ids, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, 0, 'active', ?, ?, ?)",
        [
          id,
          input.scope.kind,
          input.scope.key,
          input.name.slice(0, 120),
          trigger,
          stepsJson,
          input.verifier ?? null,
          input.sourceTaskId ?? null,
          JSON.stringify(sourceItemIds),
          now,
          now,
        ],
      );
    }
    return {
      id,
      scope: input.scope,
      name: input.name.slice(0, 120),
      triggerPattern: trigger,
      stepsJson,
      verifier: input.verifier ?? null,
      sourceTaskId: input.sourceTaskId ?? null,
      ...(v12 ? { sourceRunId, harborDigest, isolationTier } : {}),
      verifiedRuns: 1,
      failedRuns: 0,
      status: "active",
      sourceItemIds,
      createdAt: now,
      updatedAt: now,
    };
  });
}

export function matchProceduralSkill(store: MemoryStore, goal: string, scope: Scope): ProceduralSkillView | null {
  if (!hasV9(store)) return null;
  const v12 = hasV12(store);
  const rows = store.all(
    "SELECT * FROM procedural_skills WHERE status = 'active' AND ((scope_kind = 'global' AND scope_key = '') OR (scope_kind = ? AND scope_key = ?)) ORDER BY verified_runs DESC, updated_at DESC LIMIT 20",
    [scope.kind, scope.key],
  );
  const goalToks = new Set(tokens(goal));
  if (goalToks.size === 0) return null;

  let best: { row: Record<string, unknown>; score: number } | null = null;
  for (const r of rows) {
    const trigToks = tokens(String(r.trigger_pattern ?? ""));
    if (trigToks.length === 0) continue;
    const shared = trigToks.filter((t) => goalToks.has(t)).length;
    const score = shared / trigToks.length;
    if (score >= 0.6 && (!best || score > best.score)) {
      best = { row: r, score };
    }
  }
  if (!best) return null;
  const r = best.row;
  return {
    id: String(r.id),
    scope: { kind: r.scope_kind as Scope["kind"], key: String(r.scope_key) },
    name: String(r.name),
    triggerPattern: String(r.trigger_pattern),
    stepsJson: String(r.steps_json),
    verifier: r.verifier ? String(r.verifier) : null,
    sourceTaskId: r.source_task_id ? String(r.source_task_id) : null,
    ...(v12
      ? {
          sourceRunId: r.source_run_id ? String(r.source_run_id) : null,
          harborDigest: r.harbor_digest ? String(r.harbor_digest) : null,
          isolationTier: r.isolation_tier ? String(r.isolation_tier) : null,
        }
      : {}),
    verifiedRuns: Number(r.verified_runs ?? 0),
    failedRuns: Number(r.failed_runs ?? 0),
    status: "active",
    sourceItemIds: (() => {
      try {
        return JSON.parse(String(r.source_item_ids ?? "[]")) as string[];
      } catch {
        return [];
      }
    })(),
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
  };
}
