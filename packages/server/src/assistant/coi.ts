import { randomBytes } from "node:crypto";
import type { MemoryStore } from "./store.js";
import { GLOBAL, type Scope } from "./types.js";

/**
 * Horvitz Expected Utility vs. Cost of Interruption (`COI`) Gate & Stigmergic `pulse_briefings` Router.
 *
 * Invariants (`T24`):
 *  - When `COI >= 0.7`, `0` popups/interrupts are emitted; findings route silently into `pulse_briefings`.
 *  - Active interrupts are capped at `<= 2` per calendar day (`MAX_DAILY_INTERRUPTS = 2`).
 */

export const COI_INTERRUPT_CEILING = 0.7;
export const MAX_DAILY_INTERRUPTS = 2;

export interface DesktopFocusSignal {
  idleSeconds: number;
  isFullscreen: boolean;
  inCallOrDnd: boolean;
  appCategory: "ide" | "terminal" | "browser" | "meeting" | "blocked" | "general";
  recentDismissals?: number;
}

export interface ProactiveCandidate {
  title: string;
  body: string;
  utility: number;
  scope?: Scope;
  proEventId?: string | null;
  sceneId?: string | null;
  sourceItemIds?: readonly string[];
}

export interface ProactiveRouteDecision {
  channel: "interrupt" | "pulse_briefing" | "suppress";
  coi: number;
  netValue: number;
  briefingId: string | null;
}

function briefingId(): string {
  return `pb_${randomBytes(8).toString("hex")}`;
}

function dayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function computeCostOfInterruption(signal: DesktopFocusSignal): number {
  let base = 0.35;
  if (signal.inCallOrDnd || signal.appCategory === "meeting") {
    base = 0.95;
  } else if (signal.isFullscreen) {
    base = 0.85;
  } else if (signal.appCategory === "blocked") {
    base = 0.9;
  } else if (signal.idleSeconds >= 120) {
    base = 0.15;
  } else if (signal.appCategory === "ide" || signal.appCategory === "terminal") {
    base = signal.idleSeconds < 15 ? 0.78 : 0.52;
  } else if (signal.appCategory === "browser") {
    base = signal.idleSeconds < 15 ? 0.62 : 0.4;
  }

  const dismissalPenalty = Math.min(0.25, Math.max(0, (signal.recentDismissals ?? 0) * 0.08));
  return Math.min(1, Number((base + dismissalPenalty).toFixed(4)));
}

export function dailyInterruptCount(store: MemoryStore, now = store.now()): number {
  const raw = store.getMeta(`interrupts:${dayKey(now)}`);
  const parsed = Number(raw ?? 0);
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0;
}

function incrementDailyInterrupts(store: MemoryStore, now = store.now()): void {
  const key = `interrupts:${dayKey(now)}`;
  const next = dailyInterruptCount(store, now) + 1;
  store.write(() => {
    store.run(
      "INSERT INTO assistant_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [key, String(next)],
    );
  });
}

export function createPulseBriefing(
  store: MemoryStore,
  candidate: ProactiveCandidate,
  coi: number,
  now = store.now(),
  kind: "pulse" | "interrupt" = "pulse",
): string | null {
  if (store.schema().version < 9) return null;
  const id = briefingId();
  const scope = candidate.scope ?? GLOBAL;
  const sourceItemIds = [...(candidate.sourceItemIds ?? [])];
  store.write(() => {
    store.run(
      "INSERT INTO pulse_briefings (id, scope_kind, scope_key, kind, title, body, coi_at_creation, status, pro_event_id, scene_id, source_item_ids, created_at, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'unread', ?, ?, ?, ?, NULL)",
      [
        id,
        scope.kind,
        scope.key,
        kind,
        candidate.title.slice(0, 160),
        candidate.body.slice(0, 1200),
        coi,
        candidate.proEventId ?? null,
        candidate.sceneId ?? null,
        JSON.stringify(sourceItemIds),
        now,
      ],
    );
  });
  return id;
}

/**
 * Decides whether a proactive finding may interrupt now or must route silently to `pulse_briefings`.
 * Guarantees `0` interrupts whenever `coi >= 0.7` or `dailyInterruptCount >= 2`.
 */
export function routeProactiveFinding(
  store: MemoryStore,
  candidate: ProactiveCandidate,
  focus: DesktopFocusSignal,
  now = store.now(),
): ProactiveRouteDecision {
  const coi = computeCostOfInterruption(focus);
  const netValue = Number((candidate.utility - coi).toFixed(4));
  const usedToday = dailyInterruptCount(store, now);

  if (candidate.utility < 0.2) {
    return { channel: "suppress", coi, netValue, briefingId: null };
  }

  if (coi >= COI_INTERRUPT_CEILING || usedToday >= MAX_DAILY_INTERRUPTS || netValue <= 0.15) {
    const id = createPulseBriefing(store, candidate, coi, now);
    return { channel: "pulse_briefing", coi, netValue, briefingId: id };
  }

  incrementDailyInterrupts(store, now);
  return { channel: "interrupt", coi, netValue, briefingId: null };
}
