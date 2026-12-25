import { runProgram } from "./compute.js";
import { randomUUID } from "node:crypto";
import {
  OrchestratorChangeChannel,
  STOPPED_BY_USER,
  createInitialHedgeState,
  endedEarly,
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
import { settledWithin } from "../hostBounds.js";
import type { MultiProviderOrchestratorRunner } from "./runner.js";

export const ORCHESTRATOR_BROADCAST_DEBOUNCE_MS = 100;
/** How long the close waits for runs to wind down: for their agents to let go, and for the agents' copies to be removed. */
const CLOSE_TIMEOUT_MS = 5_000;
const SHUT_DOWN = "The Ancilla server shut down while this orchestration run was in flight.";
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
  /** The state of its last checkpoint. A run that the close cuts off is resumed from there. */
  checkpointed: OrchestratorRunView;
  /**
   * Set when the close reaches an engine that is still at work. What the engine reports from then on is how it winds
   * down, with its agents cancelled and the run stopped. Nothing of that is stored or shown, but for two things: that
   * changes have reached the project, and that the run is complete after all.
   */
  cutOff: boolean;
  /** How the run ended, as soon as its engine says so. */
  outcome: OrchestratorRunView | null;
  /** How the run ended is stored. */
  ended: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  done: Promise<void>;
  finished: boolean;
  policyCleared: boolean;
}

function isInFlight(status: OrchestratorRunStatus): boolean {
  return status === "queued" || status === "running";
}

/** Whether a run has its answer. An engine that was cut off can still get there if the result was just being applied. */
function isComplete(status: OrchestratorRunStatus): boolean {
  return status === "completed" || status === "partial";
}

/** A run that is over has no agents at work, even if one of them has not let go yet. */
function withoutAgentsAtWork(view: OrchestratorRunView): OrchestratorRunView {
  const waves = view.waves.map((wave) => ({
    ...wave,
    dispatches: wave.dispatches.map((d) =>
      d.status === "queued" || d.status === "running" ? { ...d, status: "cancelled" as const, activity: "Cancelled" } : d,
    ),
  }));
  return { ...view, waves };
}

export class OrchestratorJobManager {
  private readonly jobs = new Map<string, ActiveOrchestratorJob>();
  private readonly hedgePolicyBySession = new Map<string, AdaptiveHedgeControllerState>();
  /** Set when the close begins: no run starts any more, and those at work end. */
  private closing = false;
  private runsEnded: Promise<void> | null = null;
  /** Set when the close is over: the store may be closed by then, so nothing is written or broadcast any more. */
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

  /** What a run looks like that ended before its time, as `state` has it. */
  private cutShort(status: "interrupted" | "cancelled", state: OrchestratorRunView, reason: string): OrchestratorRunView {
    return { ...state, status, phase: "done", failure: endedEarly(reason, state), endedAt: new Date(this.now()).toISOString() };
  }

  markInterrupted(record: OrchestratorRunRecord, reason: string): OrchestratorRunView {
    const nextView = this.cutShort("interrupted", record.state, reason);
    this.options.store.updateOrchestratorRun(record.id, {
      status: nextView.status,
      state: nextView,
      failure: nextView.failure,
      endedAt: nextView.endedAt,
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
    if (this.closing) {
      throw new Error("Ancilla is shutting down; cannot resume an orchestration run.");
    }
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
    if (this.closing) {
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
      checkpointed: record.state,
      cutOff: false,
      outcome: null,
      ended: false,
      timer: null,
      done: Promise.resolve(),
      finished: false,
      policyCleared: false,
    };

    const scheduleBroadcast = (view: OrchestratorRunView): void => {
      const prevPhase = job.latestView.phase;
      const prevStatus = job.latestView.status;
      job.latestView = view;
      if (view.phase !== prevPhase || view.status !== prevStatus || !isInFlight(view.status)) {
        this.broadcastNow(job);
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
            readVerdict: (req) => runner.callOrchestrator(req),
            runExecutor: (req) => runner.runExecutor(req),
            onUpdate: (view) => {
              // Defer broadcasting terminal snapshots until synthesisPath (if any) and learned
              // hedge policy state are persisted atomically below.
              if (!isInFlight(view.status) || job.cutOff || job.ended) {
                return;
              }
              scheduleBroadcast(view);
            },
            onCheckpoint: async (view, options) => this.checkpoint(job, view, options?.durable === true),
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
              if (this.closed || job.cutOff) return;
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
              if (this.closed || job.cutOff) return;
              try {
                this.options.store.recordOrchestratorCalibration?.(upd);
              } catch {
                /* best-effort persistence */
              }
            },
            onEvent: (kind, payload) => {
              if (this.closed || (job.cutOff && kind !== "candidate_promoted")) return;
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

        if (!job.cutOff || isComplete(outcome.status)) job.outcome = outcome.view;
        let finalView = this.endOf(job);
        if (job.outcome && outcome.synthesis && willWriteSynthesis && !this.closed) {
          try {
            const relPath = await this.options.writeSynthesis!(thread, record, outcome.synthesis);
            if (relPath) {
              finalView = { ...finalView, synthesisPath: relPath };
            }
          } catch (err) {
            this.options.log?.(`orchestrator: failed to save synthesis file: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        // The policy learns from a run once, when it has ended: one that is cut off goes on later.
        if (job.outcome && !job.policyCleared) {
          this.persistHedgePolicy(record.sessionId, policyState);
        }
        this.storeEnd(job, finalView);
      } catch (err) {
        const failedView: OrchestratorRunView = {
          ...job.latestView,
          status: "failed",
          phase: "done",
          failure: err instanceof Error ? err.message : String(err),
          endedAt: new Date(this.now()).toISOString(),
        };
        if (!job.cutOff && !job.policyCleared) {
          this.persistHedgePolicy(record.sessionId, policyState);
        }
        this.storeEnd(job, job.cutOff ? this.endOf(job) : failedView);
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
    this.broadcastNow(job);
    return job.latestView;
  }

  private broadcastNow(job: ActiveOrchestratorJob): void {
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    if (!this.closed) {
      this.options.broadcast(job.latestView);
    }
  }

  /** Stores the state of a run that goes on. How it ends is only noted here, as more belongs to that before it is stored. */
  private checkpoint(job: ActiveOrchestratorJob, view: OrchestratorRunView, durable: boolean): void {
    if (!isInFlight(view.status)) {
      if (!job.cutOff || isComplete(view.status)) job.outcome = view;
      return;
    }
    if (this.closed) {
      // What has changed in the project along with this state goes back, because it cannot be on record.
      if (durable) throw new Error("Ancilla has shut down");
      return;
    }
    // Of a run that is over, whatever its engine is still doing, only what has reached the project goes on record.
    const over = job.cutOff || job.ended;
    if (over && !durable) return;
    const state = over ? this.endEarly(job, view) : view;
    job.latestView = state;
    this.save(job, state, { checkpoint: !durable });
    job.checkpointed = view;
  }

  private save(job: ActiveOrchestratorJob, state: OrchestratorRunView, options?: { checkpoint: boolean }): void {
    const { status, synthesis, failure, startedAt, endedAt } = state;
    this.options.store.updateOrchestratorRun(job.runId, { status, state, synthesis, failure, startedAt, endedAt }, options);
  }

  /** Stores how a run ended, and shows it. */
  private storeEnd(job: ActiveOrchestratorJob, view: OrchestratorRunView): void {
    job.latestView = view;
    if (this.closed) return;
    this.save(job, view);
    job.ended = true;
    this.broadcastNow(job);
  }

  /** How a run ends if it has to end now: as its engine says, or else before its time. */
  private endOf(job: ActiveOrchestratorJob): OrchestratorRunView {
    if (job.outcome) return job.outcome;
    const { latestView, checkpointed } = job;
    if (!job.cutOff) return this.endEarly(job, latestView);
    // What the user has told the run since its last checkpoint is not lost along with the work.
    const [then, now] = [checkpointed.resilience, latestView.resilience];
    const resilience = then && now ? { ...then, changeEvents: now.changeEvents, effectiveWorkspaceAccess: now.effectiveWorkspaceAccess } : then;
    return this.endEarly(job, { ...checkpointed, resilience });
  }

  /** How a run ends before its time: cut off by the close, or else stopped by the user. */
  private endEarly(job: ActiveOrchestratorJob, state: OrchestratorRunView): OrchestratorRunView {
    return job.cutOff ? this.cutShort("interrupted", state, SHUT_DOWN) : this.cutShort("cancelled", withoutAgentsAtWork(state), STOPPED_BY_USER);
  }

  injectChange(
    runId: string,
    raw: Omit<OrchestratorChangeEvent, "eventId" | "timestamp"> & { eventId?: string; timestamp?: string },
  ): { accepted: boolean; event: OrchestratorChangeEvent; view: OrchestratorRunView } | null {
    const job = this.jobs.get(runId);
    if (!job || job.finished || job.cutOff) return null;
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
    // The close is ending it already.
    if (this.closing) return true;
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

  /**
   * Ends the runs at work because the server closes. To be called before anything goes away that agents work with, such
   * as their hosts: what fails because of that would look like the way a run went.
   *
   * A run that is cut off by this ends `interrupted`, the way its last checkpoint left it, and can be resumed. One that
   * the user has stopped before stays `cancelled`, and one whose engine has said how it ended keeps that.
   *
   * Settles once all runs have ended and their agents' copies are gone, or after `timeoutMs`. A run whose engine takes
   * longer, because an agent does not let go, is not waited for: how it ends is stored all the same.
   */
  beginClose(timeoutMs = CLOSE_TIMEOUT_MS): Promise<void> {
    this.closing = true;
    this.runsEnded ??= this.endRuns(timeoutMs);
    return this.runsEnded;
  }

  private async endRuns(timeoutMs: number): Promise<void> {
    const jobs = [...this.jobs.values()];
    for (const job of jobs) {
      // Before the abort: the first thing that its engine says of winding down must already find the run cut off.
      job.cutOff = !job.controller.signal.aborted && !job.outcome;
      job.input.stopWritesSynthesis = false;
      for (const stop of [job.controller, job.hardStop]) if (!stop.signal.aborted) stop.abort({ type: "shutdown" });
    }
    await settledWithin(Promise.allSettled(jobs.map((job) => job.done)), timeoutMs);
    for (const job of jobs) {
      if (job.ended) continue;
      this.options.log?.(`orchestrator: run ${job.runId} did not end within ${timeoutMs} ms of the close.`);
      try {
        this.storeEnd(job, this.endOf(job));
      } catch (err) {
        this.options.log?.(`orchestrator: how run ${job.runId} ended could not be stored (${err instanceof Error ? err.message : String(err)}).`);
      }
    }
  }

  /** Waits for the runs to end, `beginClose` included. Once this returns, nothing is written or broadcast any more. */
  async close(timeoutMs = CLOSE_TIMEOUT_MS): Promise<void> {
    await this.beginClose(timeoutMs);
    this.closed = true;
  }
}
