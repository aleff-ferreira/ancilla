import { runProgram } from "./compute.js";
import { randomUUID } from "node:crypto";
import {
  OrchestratorChangeChannel,
  createInitialHedgeState,
  runOrchestratorEngine,
  type AdaptiveHedgeControllerState,
  type AncillaStore,
  type OrchestratorChangeEvent,
  type OrchestratorEngineInput,
  type OrchestratorPremise,
  type OrchestratorRunRecord,
  type OrchestratorRunStatus,
  type OrchestratorRunView,
  type OrchestratorTaskProfile,
  type OrchestratorWorkspaceAccess,
  type PlacementCoordinator,
  type VerifiedSkillCandidate,
  type WorkspaceTxnManager,
} from "@ancilla/daemon";
import {
  attachWorkspaceChangeWatcher,
  captureWorkspacePremises,
  createWorkspacePremiseProber,
  type WorkspaceWatcherHandle,
} from "./envSensor.js";
import type { MultiProviderOrchestratorRunner } from "./runner.js";

export const ORCHESTRATOR_BROADCAST_DEBOUNCE_MS = 100;
const CLOSE_TIMEOUT_MS = 5_000;
const MAX_CACHED_HEDGE_POLICIES = 512;

export interface OrchestratorThreadContext {
  sessionId: string;
  cwd: string;
  hasWorkspace: boolean;
  workspaceSnapshot: string | null;
  threadContext: string | null;
  initialPremises?: OrchestratorPremise[];
  taskProfile?: OrchestratorTaskProfile;
  /** Optional local filesystem path corresponding to `cwd` (resolved for transactional worktrees & env sensor). */
  localRepoRoot?: string | null;
}

export interface OrchestratorJobManagerOptions {
  store: AncillaStore;
  createRunner(record: OrchestratorRunRecord, thread: OrchestratorThreadContext): MultiProviderOrchestratorRunner;
  broadcast(run: OrchestratorRunView): void;
  writeSynthesis?(thread: OrchestratorThreadContext, record: OrchestratorRunRecord, synthesis: string): Promise<string | null>;
  txnManager?: WorkspaceTxnManager | null;
  onVerifiedSkill?(candidate: VerifiedSkillCandidate): void;
  placementCoordinator?: PlacementCoordinator | null;
  now?(): number;
  log?(message: string): void;
}

interface ActiveOrchestratorJob {
  runId: string;
  sessionId: string;
  controller: AbortController;
  hardStop: AbortController;
  changeChannel: OrchestratorChangeChannel;
  effectiveWorkspaceAccess: OrchestratorWorkspaceAccess;
  input: OrchestratorEngineInput;
  latestView: OrchestratorRunView;
  timer: ReturnType<typeof setTimeout> | null;
  done: Promise<void>;
  finished: boolean;
  policyCleared: boolean;
}

function isInFlight(status: OrchestratorRunStatus): boolean {
  return status === "queued" || status === "running";
}

export class OrchestratorJobManager {
  private readonly jobs = new Map<string, ActiveOrchestratorJob>();
  private readonly hedgePolicyBySession = new Map<string, AdaptiveHedgeControllerState>();
  private closing = false;
  private closed = false;

  constructor(private readonly options: OrchestratorJobManagerOptions) {}

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private cacheHedgePolicy(sessionId: string, state: AdaptiveHedgeControllerState): void {
    this.hedgePolicyBySession.delete(sessionId);
    this.hedgePolicyBySession.set(sessionId, state);
    while (this.hedgePolicyBySession.size > MAX_CACHED_HEDGE_POLICIES) {
      const oldestKey = this.hedgePolicyBySession.keys().next().value;
      if (oldestKey === undefined) break;
      this.hedgePolicyBySession.delete(oldestKey);
    }
  }

  private loadHedgePolicy(sessionId: string): AdaptiveHedgeControllerState {
    const cached = this.hedgePolicyBySession.get(sessionId);
    if (cached) {
      this.cacheHedgePolicy(sessionId, cached);
      return cached;
    }
    let hydrated: AdaptiveHedgeControllerState | null = null;
    try {
      hydrated = this.options.store.getOrchestratorHedgeState?.(sessionId) ?? null;
    } catch (err) {
      this.options.log?.(
        `orchestrator: failed to hydrate hedge policy for session ${sessionId}; resetting to defaults (${err instanceof Error ? err.message : String(err)}).`,
      );
    }
    const state = hydrated ?? createInitialHedgeState();
    this.cacheHedgePolicy(sessionId, state);
    return state;
  }

  private persistHedgePolicy(sessionId: string, state: AdaptiveHedgeControllerState): void {
    if (this.closed) return;
    const hasLearnedState =
      state.episodesObserved > 0 ||
      state.hedgesBought > 0 ||
      state.hedgingSuspended ||
      Object.keys(state.premiseHazard).length > 0 ||
      Object.keys(state.groupCorrelation).length > 0;
    if (!hasLearnedState) return;
    try {
      this.options.store.setOrchestratorHedgeState?.(sessionId, state);
    } catch (err) {
      this.options.log?.(
        `orchestrator: failed to persist hedge policy for session ${sessionId} (${err instanceof Error ? err.message : String(err)}).`,
      );
    }
  }

  clearSessionPolicy(sessionId: string): void {
    this.hedgePolicyBySession.delete(sessionId);
    for (const job of this.jobs.values()) {
      if (job.sessionId === sessionId) {
        job.policyCleared = true;
      }
    }
    if (!this.closed) {
      try {
        this.options.store.deleteOrchestratorHedgeState?.(sessionId);
      } catch {
        /* best-effort cleanup */
      }
    }
  }

  getHedgePolicy(sessionId: string): AdaptiveHedgeControllerState {
    return this.loadHedgePolicy(sessionId);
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
    if (this.options.txnManager) {
      void this.reapOrphanedTxnLeases().catch(() => undefined);
    }
    return swept;
  }

  async reapOrphanedTxnLeases(): Promise<{ reaped: number; failed: number }> {
    if (!this.options.txnManager) return { reaped: 0, failed: 0 };
    // Changes that were cut off while they were being applied: the run's one result, or else those of its last wave.
    const wasApplied = (runId: string): boolean => {
      const state = this.options.store.getOrchestratorRun(runId)?.state;
      return Boolean(state?.versions ? state.versions.appliedArtifactId : state?.waves.at(-1)?.changedProject);
    };
    const result = await this.options.txnManager.reapOrphanedLeases(wasApplied);
    if (result.reaped > 0 || result.failed > 0) {
      this.options.log?.(
        `orchestrator: boot-time worktree reaper cleaned ${result.reaped} orphaned lease(s) (${result.failed} failed).`,
      );
    }
    return result;
  }

  resume(record: OrchestratorRunRecord, thread: OrchestratorThreadContext): OrchestratorRunView {
    if (this.jobs.has(record.id)) {
      return this.jobs.get(record.id)!.latestView;
    }
    if (record.status !== "interrupted" && record.status !== "partial" && record.status !== "failed") {
      throw new Error(`Cannot resume orchestration run in status "${record.status}".`);
    }
    const resumedState: OrchestratorRunView = {
      ...record.state,
      status: "running",
      phase: "initializing",
      failure: null,
      endedAt: null,
    };
    this.options.store.updateOrchestratorRun(record.id, {
      status: "running",
      state: resumedState,
      failure: null,
      endedAt: null,
    });
    const refreshedRecord: OrchestratorRunRecord = {
      ...record,
      status: "running",
      state: resumedState,
      failure: null,
      endedAt: null,
    };
    return this.start(refreshedRecord, thread, { resumeFromView: record.state });
  }

  start(
    record: OrchestratorRunRecord,
    thread: OrchestratorThreadContext,
    startOptions: { resumeFromView?: OrchestratorRunView | null } = {},
  ): OrchestratorRunView {
    if (this.closing || this.closed) {
      throw new Error("Ancilla is shutting down; cannot start a new orchestration run.");
    }
    const existing = this.jobs.get(record.id);
    if (existing) {
      return existing.latestView;
    }

    const controller = new AbortController();
    const hardStop = new AbortController();
    const changeChannel = new OrchestratorChangeChannel();
    const policyState = this.loadHedgePolicy(record.sessionId);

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
      ...(thread.initialPremises ? { initialPremises: thread.initialPremises } : {}),
      ...(thread.taskProfile ? { taskProfile: thread.taskProfile } : {}),
      ...(startOptions.resumeFromView ? { resumeFromView: startOptions.resumeFromView } : {}),
    };

    const job: ActiveOrchestratorJob = {
      runId: record.id,
      sessionId: record.sessionId,
      controller,
      hardStop,
      changeChannel,
      effectiveWorkspaceAccess: record.config.workspaceAccess,
      input,
      latestView: record.state,
      timer: null,
      done: Promise.resolve(),
      finished: false,
      policyCleared: false,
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
      const localRepoRoot = thread.hasWorkspace ? (thread.localRepoRoot ?? thread.cwd ?? null) : null;
      let watcher: WorkspaceWatcherHandle | null = null;
      try {
        // Populate live workspace premises (git:head, workspace:dirty-digest, workspace:lockfile) and attach watcher.
        let effectiveInitialPremises = input.initialPremises ? [...input.initialPremises] : [];
        if (localRepoRoot) {
          const sensed = await captureWorkspacePremises(
            localRepoRoot,
            new Date(this.now()).toISOString(),
            controller.signal,
          ).catch(() => []);
          const existingIds = new Set(effectiveInitialPremises.map((p) => p.id));
          for (const p of sensed) {
            if (!existingIds.has(p.id)) {
              effectiveInitialPremises.push(p);
            }
          }
          if (effectiveInitialPremises.length > 0) {
            input.initialPremises = effectiveInitialPremises;
          }
          watcher = await attachWorkspaceChangeWatcher(localRepoRoot, job.changeChannel, {
            initialPremises: effectiveInitialPremises,
            now: () => this.now(),
          }).catch(() => null);
        }

        const outcome = await runOrchestratorEngine(
          input,
          {
            callOrchestrator: (req) => runner.callOrchestrator(req),
            judgeClaims: (req) => runner.callOrchestrator(req),
            runExecutor: (req) => runner.runExecutor(req),
            onUpdate: (view) => {
              // Defer broadcasting terminal snapshots until synthesisPath (if any) and learned
              // hedge policy state are persisted atomically below.
              if (!isInFlight(view.status)) {
                return;
              }
              scheduleBroadcast(view);
            },
            onCheckpoint: async (view, options) => {
              if (!isInFlight(view.status)) {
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
                }, { checkpoint: !options?.durable });
              }
            },
            now: () => this.now(),
            log: this.options.log,
            changeSource: job.changeChannel,
            runProgram: (request) => runProgram(request),
            onPermissionChange: (access) => {
              job.effectiveWorkspaceAccess = access;
            },
            ...(localRepoRoot ? { probePremise: createWorkspacePremiseProber(localRepoRoot) } : {}),
            policyState,
            ...(this.options.txnManager && localRepoRoot
              ? { txnManager: this.options.txnManager, repoRoot: localRepoRoot }
              : {}),
            releaseWarmSession: (key) =>
              typeof runner.releaseWarmSession === "function" ? runner.releaseWarmSession(key) : Promise.resolve(),
            recordHarborRun: (hr) => {
              if (this.closed) return;
              try {
                this.options.store.insertOrchestratorHarborRun?.(hr);
              } catch {
                /* best-effort persistence */
              }
            },
            getCalibration: (key) => {
              if (this.closed) return null;
              try {
                return this.options.store.getOrchestratorCalibration?.(key) ?? null;
              } catch {
                return null;
              }
            },
            recordCalibration: (upd) => {
              if (this.closed) return;
              try {
                this.options.store.recordOrchestratorCalibration?.(upd);
              } catch {
                /* best-effort persistence */
              }
            },
            onEvent: (kind, payload) => {
              if (this.closed) return;
              try {
                this.options.store.appendOrchestratorEvent?.(
                  record.id,
                  kind,
                  payload,
                  new Date(this.now()).toISOString(),
                );
              } catch {
                /* best-effort event log */
              }
            },
            ...(this.options.onVerifiedSkill
              ? {
                  recordVerifiedSkill: (candidate) => {
                    if (this.closed) return;
                    try {
                      this.options.onVerifiedSkill?.(candidate);
                    } catch {
                      /* best-effort skill distillation */
                    }
                  },
                }
              : {}),
            ...(this.options.placementCoordinator
              ? { placementCoordinator: this.options.placementCoordinator }
              : {}),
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
        if (!this.closed) {
          if (!job.policyCleared) {
            this.persistHedgePolicy(record.sessionId, policyState);
          }
          job.latestView = finalView;
          this.options.store.updateOrchestratorRun(record.id, {
            status: finalView.status,
            state: finalView,
            synthesis: finalView.synthesis,
            failure: finalView.failure,
            startedAt: finalView.startedAt,
            endedAt: finalView.endedAt,
          });
          flushBroadcast(finalView);
        } else {
          job.latestView = finalView;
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
        if (!this.closed) {
          if (!job.policyCleared) {
            this.persistHedgePolicy(record.sessionId, policyState);
          }
          job.latestView = failedView;
          this.options.store.updateOrchestratorRun(record.id, {
            status: "failed",
            state: failedView,
            failure: msg,
            endedAt,
          });
          flushBroadcast(failedView);
        } else {
          job.latestView = failedView;
        }
      } finally {
        watcher?.stop();
        if (typeof runner.releaseAllWarmSessions === "function") {
          await runner.releaseAllWarmSessions().catch(() => undefined);
        }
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

  injectChange(
    runId: string,
    raw: Omit<OrchestratorChangeEvent, "eventId" | "timestamp"> & { eventId?: string; timestamp?: string },
  ): { accepted: boolean; event: OrchestratorChangeEvent; view: OrchestratorRunView } | null {
    const job = this.jobs.get(runId);
    if (!job || job.finished) return null;
    const event: OrchestratorChangeEvent = {
      ...raw,
      eventId: raw.eventId?.trim() || `chg-${randomUUID().slice(0, 12)}`,
      timestamp: raw.timestamp?.trim() || new Date(this.now()).toISOString(),
    };
    const accepted = job.changeChannel.push(event);
    return { accepted, event, view: job.latestView };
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
