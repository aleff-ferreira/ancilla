import {
  runOrchestratorEngine,
  type AncillaStore,
  type OrchestratorEngineInput,
  type OrchestratorRunRecord,
  type OrchestratorRunStatus,
  type OrchestratorRunView,
} from "@ancilla/daemon";
import type { MultiProviderOrchestratorRunner } from "./runner.js";

export const ORCHESTRATOR_BROADCAST_DEBOUNCE_MS = 100;
const CLOSE_TIMEOUT_MS = 5_000;

export interface OrchestratorThreadContext {
  sessionId: string;
  cwd: string;
  hasWorkspace: boolean;
  workspaceSnapshot: string | null;
  threadContext: string | null;
}

export interface OrchestratorJobManagerOptions {
  store: AncillaStore;
  createRunner(record: OrchestratorRunRecord, thread: OrchestratorThreadContext): MultiProviderOrchestratorRunner;
  broadcast(run: OrchestratorRunView): void;
  writeSynthesis?(thread: OrchestratorThreadContext, record: OrchestratorRunRecord, synthesis: string): Promise<string | null>;
  now?(): number;
  log?(message: string): void;
}

interface ActiveOrchestratorJob {
  runId: string;
  sessionId: string;
  controller: AbortController;
  hardStop: AbortController;
  input: OrchestratorEngineInput;
  latestView: OrchestratorRunView;
  timer: ReturnType<typeof setTimeout> | null;
  done: Promise<void>;
  finished: boolean;
}

function isInFlight(status: OrchestratorRunStatus): boolean {
  return status === "queued" || status === "running";
}

export class OrchestratorJobManager {
  private readonly jobs = new Map<string, ActiveOrchestratorJob>();
  private closing = false;
  private closed = false;

  constructor(private readonly options: OrchestratorJobManagerOptions) {}

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  isActive(runId: string): boolean {
    return this.jobs.has(runId);
  }

  hasLiveRun(sessionId: string): boolean {
    for (const job of this.jobs.values()) {
      if (job.sessionId === sessionId && !job.finished) {
        return true;
      }
    }
    return false;
  }

  counts(): { live: number } {
    let live = 0;
    for (const job of this.jobs.values()) {
      if (!job.finished) live += 1;
    }
    return { live };
  }

  view(record: OrchestratorRunRecord): OrchestratorRunView {
    const active = this.jobs.get(record.id);
    if (active) return active.latestView;
    return record.state;
  }

  markInterrupted(record: OrchestratorRunRecord, reason: string): OrchestratorRunView {
    const endedAt = new Date(this.now()).toISOString();
    const nextView: OrchestratorRunView = {
      ...record.state,
      status: "interrupted",
      phase: "done",
      failure: reason,
      endedAt,
    };
    this.options.store.updateOrchestratorRun(record.id, {
      status: "interrupted",
      state: nextView,
      failure: reason,
      endedAt,
    });
    if (!this.closed) {
      this.options.broadcast(nextView);
    }
    return nextView;
  }

  sweepInterruptedOnBoot(): number {
    let swept = 0;
    for (const run of this.options.store.listRunningOrchestratorRuns()) {
      if (!this.jobs.has(run.id)) {
        this.markInterrupted(run, "The Ancilla server restarted while this orchestration run was in flight.");
        swept += 1;
      }
    }
    return swept;
  }

  start(record: OrchestratorRunRecord, thread: OrchestratorThreadContext): OrchestratorRunView {
    if (this.closing || this.closed) {
      throw new Error("Ancilla is shutting down; cannot start a new orchestration run.");
    }
    const existing = this.jobs.get(record.id);
    if (existing) {
      return existing.latestView;
    }

    const controller = new AbortController();
    const hardStop = new AbortController();
    const input: OrchestratorEngineInput = {
      runId: record.id,
      sessionId: record.sessionId,
      prompt: record.prompt,
      config: record.config,
      blueprint: record.blueprint,
      workspaceSnapshot: thread.workspaceSnapshot,
      threadContext: thread.threadContext,
      hasWorkspace: thread.hasWorkspace,
      createdAt: record.createdAt,
      stopWritesSynthesis: true,
    };

    const job: ActiveOrchestratorJob = {
      runId: record.id,
      sessionId: record.sessionId,
      controller,
      hardStop,
      input,
      latestView: record.state,
      timer: null,
      done: Promise.resolve(),
      finished: false,
    };

    const flushBroadcast = (view: OrchestratorRunView): void => {
      if (job.timer) {
        clearTimeout(job.timer);
        job.timer = null;
      }
      if (!this.closed) {
        this.options.broadcast(view);
      }
    };

    const scheduleBroadcast = (view: OrchestratorRunView): void => {
      const prevPhase = job.latestView.phase;
      const prevStatus = job.latestView.status;
      job.latestView = view;
      if (view.phase !== prevPhase || view.status !== prevStatus || !isInFlight(view.status)) {
        flushBroadcast(view);
        return;
      }
      if (job.timer || this.closed) return;
      job.timer = setTimeout(() => {
        job.timer = null;
        if (!this.closed) {
          this.options.broadcast(job.latestView);
        }
      }, ORCHESTRATOR_BROADCAST_DEBOUNCE_MS);
      job.timer.unref?.();
    };

    const runner = this.options.createRunner(record, thread);

    job.done = (async () => {
      const willWriteSynthesis = Boolean(this.options.writeSynthesis && thread.hasWorkspace);
      try {
        const outcome = await runOrchestratorEngine(
          input,
          {
            callOrchestrator: (req) => runner.callOrchestrator(req),
            runExecutor: (req) => runner.runExecutor(req),
            onUpdate: (view) => {
              // Defer broadcasting the final terminal snapshot with synthesis until synthesisPath is attached below.
              if (willWriteSynthesis && !isInFlight(view.status) && view.synthesis) {
                return;
              }
              scheduleBroadcast(view);
            },
            onCheckpoint: async (view) => {
              if (willWriteSynthesis && !isInFlight(view.status) && view.synthesis) {
                return;
              }
              job.latestView = view;
              if (!this.closed) {
                this.options.store.updateOrchestratorRun(record.id, {
                  status: view.status,
                  state: view,
                  synthesis: view.synthesis,
                  failure: view.failure,
                  startedAt: view.startedAt,
                  endedAt: view.endedAt,
                });
              }
            },
            now: () => this.now(),
            log: this.options.log,
          },
          controller.signal,
          hardStop.signal,
        );

        let finalView = outcome.view;
        if (outcome.synthesis && willWriteSynthesis && !this.closed) {
          try {
            const relPath = await this.options.writeSynthesis!(thread, record, outcome.synthesis);
            if (relPath) {
              finalView = { ...finalView, synthesisPath: relPath };
            }
          } catch (err) {
            this.options.log?.(`orchestrator: failed to save synthesis file: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        job.latestView = finalView;
        if (!this.closed) {
          this.options.store.updateOrchestratorRun(record.id, {
            status: finalView.status,
            state: finalView,
            synthesis: finalView.synthesis,
            failure: finalView.failure,
            startedAt: finalView.startedAt,
            endedAt: finalView.endedAt,
          });
          flushBroadcast(finalView);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const endedAt = new Date(this.now()).toISOString();
        const failedView: OrchestratorRunView = {
          ...job.latestView,
          status: "failed",
          phase: "done",
          failure: msg,
          endedAt,
        };
        job.latestView = failedView;
        if (!this.closed) {
          this.options.store.updateOrchestratorRun(record.id, {
            status: "failed",
            state: failedView,
            failure: msg,
            endedAt,
          });
          flushBroadcast(failedView);
        }
      } finally {
        job.finished = true;
        if (job.timer) {
          clearTimeout(job.timer);
          job.timer = null;
        }
        this.jobs.delete(record.id);
      }
    })();

    this.jobs.set(record.id, job);
    flushBroadcast(job.latestView);
    return job.latestView;
  }

  stop(runId: string, writeSynthesis: boolean): boolean {
    const job = this.jobs.get(runId);
    if (!job || job.finished) return false;
    job.input.stopWritesSynthesis = writeSynthesis;
    if (!job.controller.signal.aborted) {
      job.controller.abort({ type: "stop", writeSynthesis });
      if (!writeSynthesis && !job.hardStop.signal.aborted) {
        job.hardStop.abort({ type: "stop", writeSynthesis: false });
      }
    } else if (!job.hardStop.signal.aborted) {
      // Second stop terminates any ongoing salvage synthesis immediately.
      job.hardStop.abort({ type: "stop", writeSynthesis: false });
    }
    return true;
  }

  async close(): Promise<void> {
    this.closing = true;
    const inflight = [...this.jobs.values()];
    for (const job of inflight) {
      job.input.stopWritesSynthesis = false;
      if (!job.controller.signal.aborted) {
        job.controller.abort({ type: "shutdown" });
      }
      if (!job.hardStop.signal.aborted) {
        job.hardStop.abort({ type: "shutdown" });
      }
    }
    if (inflight.length > 0) {
      await Promise.race([
        Promise.allSettled(inflight.map((j) => j.done)),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, CLOSE_TIMEOUT_MS);
          t.unref?.();
        }),
      ]);
    }
    this.closed = true;
  }
}
