import { randomBytes } from "node:crypto";
import type { MemoryStore } from "./store.js";

/**
 * Preemptible background consolidation loop ("SleepWorker").
 *
 * Replaces synchronous 24-hour `maybeConsolidate()` stalls on the main tick path with an `AbortController`-governed
 * worker that yields in `< 50 ms` whenever a user turn or voice call begins, enforces a daily token budget
 * (`<= 50,000` input / `<= 8,000` output tokens/day by default), and persists queued work in `consolidation_queue`.
 */

export interface SleepComputePolicy {
  enabled: boolean;
  maxDailyInputTokens: number;
  maxDailyOutputTokens: number;
  /** Quiet period after user activity before background consolidation runs automatically. */
  idleDelayMs: number;
  /** Minimum interval between full automatic consolidation sweeps. */
  consolidateIntervalMs: number;
  /** Minimum interval between background stage passes when idle with no queued work. */
  stageIntervalMs: number;
}

export const DEFAULT_SLEEP_POLICY: SleepComputePolicy = {
  enabled: true,
  maxDailyInputTokens: 50_000,
  maxDailyOutputTokens: 8_000,
  idleDelayMs: 5_000,
  consolidateIntervalMs: 6 * 3_600_000,
  stageIntervalMs: 5 * 60_000,
};

export type SleepQueueHandler = (item: QueuedConsolidationItem, ctx: SleepStageContext) => Promise<void> | void;

export type ConsolidationTaskKind = "consolidate" | "ingest" | "scene" | "user_model" | "skill";

export interface QueuedConsolidationItem {
  id: string;
  kind: ConsolidationTaskKind;
  payload: Record<string, unknown>;
  status: "queued" | "running" | "done" | "failed";
  attempts: number;
  scheduledAt: number;
  updatedAt: number;
}

export interface SleepStageContext {
  readonly store: MemoryStore;
  readonly signal: AbortSignal;
  readonly now: number;
  readonly remainingInputTokens: number;
  readonly remainingOutputTokens: number;
  spendTokens(inputTokens: number, outputTokens: number): boolean;
  checkPreempted(): void;
}

export interface SleepStageResult {
  changedMemory?: boolean;
  processed?: number;
}

export interface SleepStage {
  readonly name: string;
  run(ctx: SleepStageContext): Promise<SleepStageResult | void> | SleepStageResult | void;
}

export interface SleepPassReport {
  aborted: boolean;
  merged: number;
  expired: number;
  rolledUp: number;
  stagesRun: string[];
  changedMemory: boolean;
  durationMs: number;
}

export class SleepPreemptedError extends Error {
  constructor(reason = "preempted") {
    super(reason);
    this.name = "SleepPreemptedError";
  }
}

function sleepQueueId(): string {
  return `cq_${randomBytes(8).toString("hex")}`;
}

function isoDateKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Races `work` against `signal` so a preempted stage yields immediately (`< 5 ms`) even if awaiting external I/O. */
export function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new SleepPreemptedError(String(signal.reason ?? "preempted")));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new SleepPreemptedError(String(signal.reason ?? "preempted")));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export class SleepWorker {
  private policy: SleepComputePolicy;
  private readonly stages: SleepStage[] = [];
  private readonly queueHandlers = new Map<ConsolidationTaskKind, SleepQueueHandler>();
  private activeController: AbortController | null = null;
  private inFlight: Promise<SleepPassReport> | null = null;
  private lastUserActivityAt = 0;
  private lastStagePassAt = 0;
  private closed = false;
  preemptions = 0;

  constructor(
    private readonly store: MemoryStore,
    private readonly opts: {
      now?: () => number;
      log?: (line: string) => void;
      onMemoryChanged?: () => void;
      policy?: Partial<SleepComputePolicy>;
    } = {},
  ) {
    this.policy = { ...DEFAULT_SLEEP_POLICY, ...(opts.policy ?? {}) };
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : this.store.now();
  }

  get isRunning(): boolean {
    return this.inFlight !== null;
  }

  getPolicy(): SleepComputePolicy {
    return { ...this.policy };
  }

  setPolicy(patch: Partial<SleepComputePolicy>): SleepComputePolicy {
    this.policy = {
      ...this.policy,
      ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
      ...(typeof patch.maxDailyInputTokens === "number" && patch.maxDailyInputTokens >= 0
        ? { maxDailyInputTokens: Math.floor(patch.maxDailyInputTokens) }
        : {}),
      ...(typeof patch.maxDailyOutputTokens === "number" && patch.maxDailyOutputTokens >= 0
        ? { maxDailyOutputTokens: Math.floor(patch.maxDailyOutputTokens) }
        : {}),
      ...(typeof patch.idleDelayMs === "number" && patch.idleDelayMs >= 0
        ? { idleDelayMs: Math.floor(patch.idleDelayMs) }
        : {}),
      ...(typeof patch.consolidateIntervalMs === "number" && patch.consolidateIntervalMs >= 1000
        ? { consolidateIntervalMs: Math.floor(patch.consolidateIntervalMs) }
        : {}),
      ...(typeof patch.stageIntervalMs === "number" && patch.stageIntervalMs >= 1000
        ? { stageIntervalMs: Math.floor(patch.stageIntervalMs) }
        : {}),
    };
    return this.getPolicy();
  }

  registerStage(stage: SleepStage): void {
    const idx = this.stages.findIndex((s) => s.name === stage.name);
    if (idx >= 0) this.stages[idx] = stage;
    else this.stages.push(stage);
  }

  registerQueueHandler(kind: ConsolidationTaskKind, handler: SleepQueueHandler): void {
    this.queueHandlers.set(kind, handler);
  }

  /** Immediately aborts any in-flight sleep pass (`< 1 ms` signal dispatch) and resets the user-idle timer. */
  preempt(reason = "user_turn"): void {
    this.lastUserActivityAt = this.now();
    if (this.activeController && !this.activeController.signal.aborted) {
      this.preemptions += 1;
      this.activeController.abort(reason);
    }
  }

  close(): void {
    this.closed = true;
    this.preempt("shutdown");
  }

  private hasQueueTable(): boolean {
    return this.store.schema().version >= 7;
  }

  enqueue(kind: ConsolidationTaskKind, payload: Record<string, unknown> = {}, scheduledAt = this.now()): string | null {
    if (!this.hasQueueTable() || this.closed) return null;
    const id = sleepQueueId();
    const now = this.now();
    this.store.write(() => {
      this.store.run(
        "INSERT INTO consolidation_queue (id, kind, payload, status, attempts, scheduled_at, updated_at) VALUES (?, ?, ?, 'queued', 0, ?, ?)",
        [id, kind, JSON.stringify(payload), scheduledAt, now],
      );
    });
    return id;
  }

  dueQueue(limit = 16): QueuedConsolidationItem[] {
    if (!this.hasQueueTable()) return [];
    const now = this.now();
    return this.store
      .all(
        "SELECT * FROM consolidation_queue WHERE status = 'queued' AND scheduled_at <= ? ORDER BY scheduled_at ASC LIMIT ?",
        [now, Math.max(1, limit)],
      )
      .map((r) => ({
        id: String(r.id),
        kind: r.kind as ConsolidationTaskKind,
        payload: (() => {
          try {
            return JSON.parse(String(r.payload ?? "{}")) as Record<string, unknown>;
          } catch {
            return {};
          }
        })(),
        status: r.status as QueuedConsolidationItem["status"],
        attempts: Number(r.attempts ?? 0),
        scheduledAt: Number(r.scheduled_at ?? 0),
        updatedAt: Number(r.updated_at ?? 0),
      }));
  }

  completeQueueItem(id: string, status: "done" | "failed"): void {
    if (!this.hasQueueTable()) return;
    this.store.write(() => {
      if (status === "done") {
        this.store.run("DELETE FROM consolidation_queue WHERE id = ?", [id]);
      } else {
        this.store.run("UPDATE consolidation_queue SET status = 'failed', attempts = attempts + 1, updated_at = ? WHERE id = ?", [
          this.now(),
          id,
        ]);
      }
    });
  }

  dailyUsage(now = this.now()): { day: string; inputTokens: number; outputTokens: number } {
    const day = isoDateKey(now);
    const raw = this.store.getMeta(`sleep_budget:${day}`);
    if (!raw) return { day, inputTokens: 0, outputTokens: 0 };
    try {
      const parsed = JSON.parse(raw) as { in?: number; out?: number };
      const inRaw = Number(parsed.in ?? 0);
      const outRaw = Number(parsed.out ?? 0);
      return {
        day,
        inputTokens: Number.isFinite(inRaw) ? Math.max(0, Math.floor(inRaw)) : 0,
        outputTokens: Number.isFinite(outRaw) ? Math.max(0, Math.floor(outRaw)) : 0,
      };
    } catch {
      return { day, inputTokens: 0, outputTokens: 0 };
    }
  }

  private spendDailyTokens(inputTokens: number, outputTokens: number, now = this.now()): boolean {
    if (!Number.isFinite(inputTokens) || !Number.isFinite(outputTokens) || inputTokens < 0 || outputTokens < 0) {
      return false;
    }
    const inTok = Math.floor(inputTokens);
    const outTok = Math.floor(outputTokens);
    const cur = this.dailyUsage(now);
    if (
      cur.inputTokens + inTok > this.policy.maxDailyInputTokens ||
      cur.outputTokens + outTok > this.policy.maxDailyOutputTokens
    ) {
      return false;
    }
    this.store.write(() => {
      this.store.run(
        "INSERT INTO assistant_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [`sleep_budget:${cur.day}`, JSON.stringify({ in: cur.inputTokens + inTok, out: cur.outputTokens + outTok })],
      );
    });
    return true;
  }

  /** Periodic idle tick invoked by `AssistantService`. Skips immediately when busy, disabled, or within user activity cooldown. */
  async tick(): Promise<SleepPassReport | null> {
    if (this.closed || !this.policy.enabled || this.inFlight) return null;
    const now = this.now();
    if (this.lastUserActivityAt > 0 && now - this.lastUserActivityAt < this.policy.idleDelayMs) {
      return null;
    }
    let enabled = false;
    try {
      enabled = this.store.getProfile().enabled;
    } catch {
      return null;
    }
    if (!enabled) return null;

    const lastConsolidatedRaw = Number(this.store.getMeta("consolidated_at") ?? 0);
    const lastConsolidated = Number.isFinite(lastConsolidatedRaw) ? lastConsolidatedRaw : 0;
    const hasQueuedWork = this.dueQueue(1).length > 0;
    const needsConsolidate = now - lastConsolidated >= this.policy.consolidateIntervalMs;
    const stagesDue =
      this.stages.length > 0 &&
      (this.lastStagePassAt === 0 ||
        this.lastUserActivityAt > this.lastStagePassAt ||
        now - this.lastStagePassAt >= this.policy.stageIntervalMs);
    if (!hasQueuedWork && !needsConsolidate && !stagesDue) {
      return null;
    }
    return this.runPass({ force: false });
  }

  async runPass(options: { force?: boolean; signal?: AbortSignal } = {}): Promise<SleepPassReport> {
    if (this.inFlight) return this.inFlight;
    const started = performance.now();
    const controller = new AbortController();
    this.activeController = controller;
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;

    let runPromise!: Promise<SleepPassReport>;
    const execute = async (): Promise<SleepPassReport> => {
      let merged = 0;
      let expired = 0;
      let rolledUp = 0;
      let changedMemory = false;
      const stagesRun: string[] = [];

      const checkPreempted = (): void => {
        if (signal.aborted || this.closed) {
          throw new SleepPreemptedError(String(signal.reason ?? "preempted"));
        }
      };

      const makeStageCtx = (): SleepStageContext => {
        const usage = this.dailyUsage(this.now());
        return {
          store: this.store,
          signal,
          now: this.now(),
          remainingInputTokens: Math.max(0, this.policy.maxDailyInputTokens - usage.inputTokens),
          remainingOutputTokens: Math.max(0, this.policy.maxDailyOutputTokens - usage.outputTokens),
          spendTokens: (inTok, outTok) => this.spendDailyTokens(inTok, outTok, this.now()),
          checkPreempted,
        };
      };

      try {
        await Promise.resolve();
        checkPreempted();
        const profile = this.store.getProfile();
        if (!profile.enabled) {
          return { aborted: false, merged: 0, expired: 0, rolledUp: 0, stagesRun, changedMemory: false, durationMs: performance.now() - started };
        }

        const now = this.now();
        const lastConsolidatedRaw = Number(this.store.getMeta("consolidated_at") ?? 0);
        const lastConsolidated = Number.isFinite(lastConsolidatedRaw) ? lastConsolidatedRaw : 0;
        const needsConsolidate = options.force || now - lastConsolidated >= this.policy.consolidateIntervalMs;
        if (needsConsolidate) {
          checkPreempted();
          const tidied = this.store.consolidate(now);
          merged = tidied.merged;
          expired = tidied.expired;
          rolledUp = tidied.rolledUp;
          stagesRun.push("consolidate");
          if (merged + expired + rolledUp > 0) changedMemory = true;
        }

        const stagesDue =
          options.force ||
          needsConsolidate ||
          this.lastStagePassAt === 0 ||
          this.lastUserActivityAt > this.lastStagePassAt ||
          now - this.lastStagePassAt >= this.policy.stageIntervalMs;

        if (stagesDue && this.stages.length > 0) {
          for (const stage of this.stages) {
            checkPreempted();
            // Yield to the event loop between stages so arriving HTTP/WebSocket turns preempt immediately.
            await raceAbort(new Promise<void>((resolve) => setImmediate(resolve)), signal);
            checkPreempted();
            const out = await raceAbort(Promise.resolve(stage.run(makeStageCtx())), signal);
            stagesRun.push(stage.name);
            if (out && out.changedMemory) changedMemory = true;
          }
          this.lastStagePassAt = this.now();
        }

        for (const item of this.dueQueue(8)) {
          checkPreempted();
          if (item.kind === "consolidate") {
            const tidied = this.store.consolidate(this.now());
            merged += tidied.merged;
            expired += tidied.expired;
            rolledUp += tidied.rolledUp;
            if (tidied.merged + tidied.expired + tidied.rolledUp > 0) changedMemory = true;
            this.completeQueueItem(item.id, "done");
            continue;
          }
          const handler = this.queueHandlers.get(item.kind);
          if (!handler) {
            this.opts.log?.(`assistant: no sleep queue handler registered for '${item.kind}'`);
            this.completeQueueItem(item.id, "failed");
            continue;
          }
          try {
            await raceAbort(Promise.resolve(handler(item, makeStageCtx())), signal);
            this.completeQueueItem(item.id, "done");
          } catch (err) {
            if (err instanceof SleepPreemptedError || signal.aborted) throw err;
            this.opts.log?.(`assistant: sleep queue '${item.kind}' failed: ${err instanceof Error ? err.message : String(err)}`);
            this.completeQueueItem(item.id, "failed");
          }
        }

        if (changedMemory) {
          this.opts.onMemoryChanged?.();
        }
        return {
          aborted: false,
          merged,
          expired,
          rolledUp,
          stagesRun,
          changedMemory,
          durationMs: performance.now() - started,
        };
      } catch (error) {
        if (error instanceof SleepPreemptedError || signal.aborted) {
          return {
            aborted: true,
            merged,
            expired,
            rolledUp,
            stagesRun,
            changedMemory,
            durationMs: performance.now() - started,
          };
        }
        this.opts.log?.(`assistant: sleep consolidation failed: ${error instanceof Error ? error.message : String(error)}`);
        return {
          aborted: false,
          merged,
          expired,
          rolledUp,
          stagesRun,
          changedMemory,
          durationMs: performance.now() - started,
        };
      } finally {
        if (this.activeController === controller) {
          this.activeController = null;
        }
        if (this.inFlight === runPromise) {
          this.inFlight = null;
        }
      }
    };

    runPromise = execute();
    this.inFlight = runPromise;
    return runPromise;
  }
}
