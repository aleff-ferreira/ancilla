import { randomBytes } from "node:crypto";
import type { EmergencyStopController, SafetyEventRecord } from "./emergency.js";
import type { MachineCallerContext, ProcessBind, ProcessInfo, WindowInfo } from "./types.js";

export type LeaseMode = "read" | "write";

export class LeaseError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "LeaseError";
    this.code = code;
    this.retryable = retryable;
  }
}

export interface BindingVerifier {
  inspectProcess(pid: number): Promise<ProcessInfo | null>;
  listWindows(): Promise<WindowInfo[]>;
}

export type BindingCheckResult =
  | { ok: true }
  | { ok: false; code: "stale_target" | "off_target_window"; message: string };

export class ProcessBindingGuard {
  private boundTarget: ProcessBind | null = null;
  private broken = false;
  private brokenReason: string | null = null;

  bind(target: ProcessBind): void {
    this.boundTarget = { ...target };
    this.broken = false;
    this.brokenReason = null;
  }

  unbind(): void {
    this.boundTarget = null;
    this.broken = false;
    this.brokenReason = null;
  }

  getBoundTarget(): ProcessBind | null {
    return this.boundTarget ? { ...this.boundTarget } : null;
  }

  isBroken(): boolean {
    return this.broken;
  }

  getBrokenReason(): string | null {
    return this.brokenReason;
  }

  async verifyBinding(
    verifier: BindingVerifier,
    bind: ProcessBind,
    opts?: { latchPrivate?: boolean },
  ): Promise<BindingCheckResult> {
    const latch = (code: "stale_target" | "off_target_window", message: string): BindingCheckResult => {
      if (opts?.latchPrivate && this.boundTarget) {
        this.broken = true;
        this.brokenReason = message;
      }
      return { ok: false, code, message };
    };

    if (opts?.latchPrivate && this.broken) {
      return {
        ok: false,
        code: "stale_target",
        message: this.brokenReason ?? "Private target binding is permanently broken",
      };
    }

    if (!Number.isInteger(bind.pid) || bind.pid <= 0 || !Number.isFinite(bind.startTime) || bind.startTime <= 0) {
      return latch("stale_target", `Invalid process binding pid=${bind.pid} startTime=${bind.startTime}`);
    }

    if (this.boundTarget && opts?.latchPrivate !== true) {
      if (
        bind.pid !== this.boundTarget.pid ||
        bind.startTime !== this.boundTarget.startTime ||
        (this.boundTarget.windowId && bind.windowId && bind.windowId !== this.boundTarget.windowId)
      ) {
        this.broken = true;
        this.brokenReason = `Action target pid=${bind.pid} conflicts with private bound target pid=${this.boundTarget.pid}`;
        return {
          ok: false,
          code: "off_target_window",
          message: this.brokenReason,
        };
      }
    }

    const proc = await verifier.inspectProcess(bind.pid);
    if (
      !proc ||
      proc.status === "exited" ||
      proc.status === "zombie" ||
      (proc.startTime !== undefined && proc.startTime !== bind.startTime)
    ) {
      return latch(
        "stale_target",
        `Bound process pid=${bind.pid} startTime=${bind.startTime} exited or PID was reused`,
      );
    }

    if (bind.windowId) {
      const windows = await verifier.listWindows();
      const win = windows.find((w) => w.id === bind.windowId && w.visible && !w.minimized);
      if (
        !win ||
        win.pid !== bind.pid ||
        (win.startTime !== undefined && win.startTime !== bind.startTime)
      ) {
        return latch(
          "off_target_window",
          `Bound window ${bind.windowId} is missing, hidden, or belongs to a different process`,
        );
      }
    }

    return { ok: true };
  }
}

export type RepeatLoopStatus =
  | { status: "ok"; streak: 0 }
  | { status: "warn"; streak: number; warning: string }
  | { status: "stuck"; streak: number; code: "stuck"; message: string };

interface CallerLoopState {
  lastSignature: string;
  streak: number;
  lastProgressEpoch: number;
}

export class RepeatLoopGuard {
  private readonly maxStreak: number;
  private readonly callers = new Map<string, CallerLoopState>();
  private readonly callerEpochs = new Map<string, number>();
  private globalEpoch = 0;

  constructor(maxStreak = 3) {
    this.maxStreak = Number.isFinite(maxStreak) && maxStreak >= 2 ? Math.floor(maxStreak) : 3;
  }

  private getEpoch(callerKey: string): number {
    return this.globalEpoch + (this.callerEpochs.get(callerKey) ?? 0);
  }

  recordProgress(callerKey?: string): void {
    if (callerKey) {
      this.callerEpochs.set(callerKey, (this.callerEpochs.get(callerKey) ?? 0) + 1);
      const st = this.callers.get(callerKey);
      if (st) {
        st.streak = 0;
        st.lastProgressEpoch = this.getEpoch(callerKey);
      }
      return;
    }
    this.globalEpoch += 1;
    for (const [k, st] of this.callers) {
      st.streak = 0;
      st.lastProgressEpoch = this.getEpoch(k);
    }
  }

  reset(callerKey?: string): void {
    if (callerKey) {
      this.callers.delete(callerKey);
      this.callerEpochs.delete(callerKey);
      return;
    }
    this.callers.clear();
    this.callerEpochs.clear();
  }

  async evaluateAndRecord(
    callerKey: string,
    signature: string,
    opts?: { probeProgress?: (baselineOnly?: boolean) => Promise<boolean> },
  ): Promise<RepeatLoopStatus> {
    const epoch = this.getEpoch(callerKey);
    const existing = this.callers.get(callerKey);

    if (!existing || existing.lastSignature !== signature || existing.lastProgressEpoch !== epoch) {
      this.callers.set(callerKey, {
        lastSignature: signature,
        streak: 0,
        lastProgressEpoch: epoch,
      });
      return { status: "ok", streak: 0 };
    }

    const nextStreak = existing.streak + 1;
    if (nextStreak === 1 && opts?.probeProgress) {
      try {
        await opts.probeProgress(true);
      } catch {
        /* ignore baseline probe error */
      }
    }
    if (nextStreak >= this.maxStreak) {
      if (opts?.probeProgress) {
        try {
          const changed = await opts.probeProgress(false);
          if (changed) {
            this.recordProgress(callerKey);
            this.callers.set(callerKey, {
              lastSignature: signature,
              streak: 0,
              lastProgressEpoch: this.getEpoch(callerKey),
            });
            return { status: "ok", streak: 0 };
          }
        } catch {
          /* probe failure falls through to stuck guard */
        }
      }
      existing.streak = nextStreak;
      return {
        status: "stuck",
        streak: nextStreak,
        code: "stuck",
        message: `Action loop detected: repeated identical action (${signature}) ${nextStreak} times without observed UI/screen progress`,
      };
    }

    existing.streak = nextStreak;
    return {
      status: "warn",
      streak: nextStreak,
      warning: `Repeated identical action (${nextStreak}/${this.maxStreak}) without observed screen/AX progress`,
    };
  }
}

export interface ActiveLeaseInfo {
  leaseId: string;
  mode: "write";
  callerType: MachineCallerContext["callerType"];
  callerId: string;
  sessionId?: string;
  action?: string;
  acquiredAtMs: number;
  targetBind?: ProcessBind;
}

export interface LeaseAcquireOptions {
  targetBind?: ProcessBind;
  actionSignature?: string;
  leaseTimeoutMs?: number;
  noWait?: boolean;
  action?: string;
  tool?: string;
  signal?: AbortSignal;
  probeProgress?: (baselineOnly?: boolean) => Promise<boolean>;
}

export interface LeaseGrant {
  leaseId: string;
  mode: LeaseMode;
  acquiredAtMs: number;
  warning?: string;
  release: () => void;
}

export interface MachineControlLeaseOptions {
  defaultTimeoutMs?: number;
  maxEvents?: number;
  nowMs?: () => number;
  emergencyStop?: EmergencyStopController;
  bindingVerifier?: BindingVerifier;
  loopGuard?: RepeatLoopGuard;
  bindingGuard?: ProcessBindingGuard;
}

interface QueuedWriteWaiter {
  ctx: MachineCallerContext;
  opts?: LeaseAcquireOptions;
  resolve: (grant: LeaseGrant) => void;
  reject: (err: Error) => void;
  settled: boolean;
  cleanup: () => void;
}

export class MachineControlLease {
  private readonly defaultTimeoutMs: number;
  private readonly maxEvents: number;
  private readonly nowMs: () => number;
  private readonly emergencyStop?: EmergencyStopController;
  private readonly bindingVerifier?: BindingVerifier;
  private readonly loopGuard: RepeatLoopGuard;
  private readonly bindingGuard: ProcessBindingGuard;

  private activeWriter: ActiveLeaseInfo | null = null;
  private activeReadCount = 0;
  private readonly writeQueue: QueuedWriteWaiter[] = [];
  private draining = false;
  private readonly events: SafetyEventRecord[] = [];
  private nextEventId = 1;

  constructor(options: MachineControlLeaseOptions = {}) {
    this.defaultTimeoutMs =
      options.defaultTimeoutMs !== undefined && Number.isFinite(options.defaultTimeoutMs) && options.defaultTimeoutMs > 0
        ? options.defaultTimeoutMs
        : 30_000;
    this.maxEvents =
      options.maxEvents !== undefined && Number.isFinite(options.maxEvents) && options.maxEvents >= 1
        ? Math.floor(options.maxEvents)
        : 100;
    this.nowMs = options.nowMs ?? Date.now;
    this.emergencyStop = options.emergencyStop;
    this.bindingVerifier = options.bindingVerifier;
    this.loopGuard = options.loopGuard ?? new RepeatLoopGuard(3);
    this.bindingGuard = options.bindingGuard ?? new ProcessBindingGuard();
  }

  private callerKeyOf(ctx: MachineCallerContext): string {
    return `${ctx.callerType}:${ctx.sessionId ?? ctx.callerId}`;
  }

  private recordEvent(
    type: SafetyEventRecord["type"],
    reason?: string,
    detail?: Record<string, unknown>,
  ): void {
    const ev: SafetyEventRecord = {
      id: this.nextEventId++,
      type,
      timestampMs: this.nowMs(),
      ...(reason !== undefined ? { reason } : {}),
      ...(detail !== undefined ? { detail } : {}),
    };
    this.events.push(ev);
    while (this.events.length > this.maxEvents) {
      this.events.shift();
    }
  }

  getRecentEvents(limit = 50): SafetyEventRecord[] {
    const cap = Math.max(0, Math.floor(limit));
    if (cap === 0) return [];
    return this.events.slice(-cap).map((e) => ({
      ...e,
      ...(e.detail ? { detail: { ...e.detail } } : {}),
    }));
  }

  getActiveLease(): ActiveLeaseInfo | null {
    if (!this.activeWriter) return null;
    return {
      ...this.activeWriter,
      ...(this.activeWriter.targetBind ? { targetBind: { ...this.activeWriter.targetBind } } : {}),
    };
  }

  getActiveReadCount(): number {
    return this.activeReadCount;
  }

  getQueueLength(): number {
    return this.writeQueue.length;
  }

  bindTarget(target: ProcessBind): void {
    this.bindingGuard.bind(target);
  }

  unbindTarget(): void {
    this.bindingGuard.unbind();
  }

  getBoundTarget(): ProcessBind | null {
    return this.bindingGuard.getBoundTarget();
  }

  isBindingBroken(): boolean {
    return this.bindingGuard.isBroken();
  }

  recordProgress(ctx?: MachineCallerContext): void {
    this.loopGuard.recordProgress(ctx ? this.callerKeyOf(ctx) : undefined);
  }

  resetLoopGuard(ctx?: MachineCallerContext): void {
    this.loopGuard.reset(ctx ? this.callerKeyOf(ctx) : undefined);
  }

  async acquireHook(
    ctx: MachineCallerContext,
    mode: LeaseMode,
    opts?: LeaseAcquireOptions,
  ): Promise<() => void> {
    const grant = await this.acquire(ctx, mode, opts);
    return grant.release;
  }

  async acquire(
    ctx: MachineCallerContext,
    mode: LeaseMode,
    opts?: LeaseAcquireOptions,
  ): Promise<LeaseGrant> {
    const signal = opts?.signal ?? ctx.signal;
    const isReleaseAll = opts?.action === "release_all" || opts?.tool === "machine_release_all";

    if (!isReleaseAll && this.emergencyStop?.isHalted()) {
      this.recordEvent("lease_rejected", "Emergency stop is active", { mode, action: opts?.action });
      throw new LeaseError("emergency_stopped", "Emergency stop is active", false);
    }

    if (signal?.aborted) {
      throw new LeaseError("aborted", "Lease acquisition aborted", false);
    }

    // Read leases run in parallel and never block behind active writers.
    if (mode === "read") {
      this.activeReadCount += 1;
      const leaseId = `read_${randomBytes(4).toString("hex")}`;
      const acquiredAtMs = this.nowMs();
      let released = false;
      return {
        leaseId,
        mode: "read",
        acquiredAtMs,
        release: () => {
          if (released) return;
          released = true;
          this.activeReadCount = Math.max(0, this.activeReadCount - 1);
        },
      };
    }

    const noWait = opts?.noWait ?? ctx.noWait ?? false;
    const rawTimeout = opts?.leaseTimeoutMs ?? ctx.leaseTimeoutMs ?? this.defaultTimeoutMs;
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 0 ? rawTimeout : this.defaultTimeoutMs;

    if ((noWait || timeoutMs === 0) && (this.activeWriter !== null || this.writeQueue.length > 0)) {
      const code = noWait ? "lease_busy" : "lease_timeout";
      this.recordEvent("lease_rejected", `Exclusive HID lease busy (${code})`, {
        holder: this.activeWriter?.callerId,
        action: opts?.action,
      });
      throw new LeaseError(
        code,
        `Machine control lease is currently held by ${this.activeWriter?.callerId ?? "another caller"}`,
        true,
      );
    }

    return new Promise<LeaseGrant>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      let unsubEmergency: (() => void) | undefined;

      const waiter: QueuedWriteWaiter = {
        ctx,
        opts,
        resolve,
        reject,
        settled: false,
        cleanup: () => {
          if (timer) {
            clearTimeout(timer);
            timer = undefined;
          }
          if (signal) {
            signal.removeEventListener("abort", onAbort);
          }
          if (unsubEmergency) {
            unsubEmergency();
            unsubEmergency = undefined;
          }
        },
      };

      const removeFromQueue = () => {
        const idx = this.writeQueue.indexOf(waiter);
        if (idx >= 0) {
          this.writeQueue.splice(idx, 1);
        }
      };

      const onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        waiter.cleanup();
        removeFromQueue();
        reject(new LeaseError("aborted", "Lease acquisition aborted", false));
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      if (!isReleaseAll && this.emergencyStop) {
        unsubEmergency = this.emergencyStop.subscribe((ev) => {
          if (ev.type === "emergency_triggered" && !waiter.settled) {
            waiter.settled = true;
            waiter.cleanup();
            removeFromQueue();
            this.recordEvent("lease_rejected", "Preempted by emergency stop", { action: opts?.action });
            reject(new LeaseError("emergency_stopped", "Emergency stop triggered while waiting for lease", false));
          }
        });
      }

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (waiter.settled) return;
          waiter.settled = true;
          waiter.cleanup();
          removeFromQueue();
          this.recordEvent("lease_rejected", `Lease wait timed out after ${timeoutMs}ms`, {
            action: opts?.action,
            holder: this.activeWriter?.callerId,
          });
          reject(
            new LeaseError(
              "lease_timeout",
              `Timed out after ${timeoutMs}ms waiting for machine control lease`,
              true,
            ),
          );
        }, timeoutMs);
      }

      this.writeQueue.push(waiter);
      void this.drainQueue();
    });
  }

  private async drainQueue(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.activeWriter === null && this.writeQueue.length > 0) {
        const next = this.writeQueue.shift()!;
        if (next.settled) continue;

        const isReleaseAll =
          next.opts?.action === "release_all" || next.opts?.tool === "machine_release_all";

        if (!isReleaseAll && this.emergencyStop?.isHalted()) {
          next.settled = true;
          next.cleanup();
          next.reject(new LeaseError("emergency_stopped", "Emergency stop is active", false));
          continue;
        }

        const signal = next.opts?.signal ?? next.ctx.signal;
        if (signal?.aborted) {
          next.settled = true;
          next.cleanup();
          next.reject(new LeaseError("aborted", "Lease acquisition aborted", false));
          continue;
        }

        // Reserve activeWriter slot while verifying binding / loop guard so another waiter can't slip ahead
        const leaseId = `write_${randomBytes(4).toString("hex")}`;
        const acquiredAtMs = this.nowMs();
        const provisional: ActiveLeaseInfo = {
          leaseId,
          mode: "write",
          callerType: next.ctx.callerType,
          callerId: next.ctx.callerId,
          ...(next.ctx.sessionId ? { sessionId: next.ctx.sessionId } : {}),
          ...(next.opts?.action ? { action: next.opts.action } : {}),
          acquiredAtMs,
          ...(next.opts?.targetBind ? { targetBind: { ...next.opts.targetBind } } : {}),
        };
        this.activeWriter = provisional;

        try {
          if (!isReleaseAll && this.bindingVerifier) {
            const boundTarget = this.bindingGuard.getBoundTarget();
            if (boundTarget) {
              const res = await this.bindingGuard.verifyBinding(this.bindingVerifier, boundTarget, {
                latchPrivate: true,
              });
              if (!res.ok) {
                this.recordEvent("binding_broken", res.message, { code: res.code, pid: boundTarget.pid });
                throw new LeaseError(res.code, res.message, true);
              }
            }
            if (next.opts?.targetBind) {
              const res = await this.bindingGuard.verifyBinding(this.bindingVerifier, next.opts.targetBind);
              if (!res.ok) {
                this.recordEvent("lease_rejected", res.message, {
                  code: res.code,
                  pid: next.opts.targetBind.pid,
                });
                throw new LeaseError(res.code, res.message, true);
              }
            }
          }

          let warning: string | undefined;
          if (!isReleaseAll && next.opts?.actionSignature) {
            const callerKey = this.callerKeyOf(next.ctx);
            const loopRes = await this.loopGuard.evaluateAndRecord(callerKey, next.opts.actionSignature, {
              probeProgress: next.opts.probeProgress,
            });
            if (loopRes.status === "stuck") {
              this.recordEvent("loop_stuck", loopRes.message, {
                callerKey,
                streak: loopRes.streak,
                signature: next.opts.actionSignature,
              });
              throw new LeaseError("stuck", loopRes.message, false);
            }
            if (loopRes.status === "warn") {
              warning = loopRes.warning;
              this.recordEvent("loop_warn", loopRes.warning, {
                callerKey,
                streak: loopRes.streak,
                signature: next.opts.actionSignature,
              });
            }
          }

          // Re-check waiter didn't abort/timeout during async binding/probe
          if (next.settled) {
            this.activeWriter = null;
            continue;
          }
          if (!isReleaseAll && this.emergencyStop?.isHalted()) {
            throw new LeaseError("emergency_stopped", "Emergency stop is active", false);
          }
          if (signal?.aborted) {
            throw new LeaseError("aborted", "Lease acquisition aborted", false);
          }

          next.settled = true;
          next.cleanup();
          this.recordEvent("lease_acquired", undefined, {
            leaseId,
            callerId: next.ctx.callerId,
            action: next.opts?.action,
          });

          let released = false;
          next.resolve({
            leaseId,
            mode: "write",
            acquiredAtMs,
            ...(warning ? { warning } : {}),
            release: () => {
              if (released) return;
              released = true;
              if (this.activeWriter?.leaseId === leaseId) {
                this.activeWriter = null;
              }
              void this.drainQueue();
            },
          });
        } catch (err) {
          if (this.activeWriter?.leaseId === leaseId) {
            this.activeWriter = null;
          }
          if (!next.settled) {
            next.settled = true;
            next.cleanup();
            next.reject(err instanceof Error ? err : new Error(String(err)));
          }
        }
      }
    } finally {
      this.draining = false;
      if (this.activeWriter === null && this.writeQueue.length > 0) {
        queueMicrotask(() => {
          void this.drainQueue();
        });
      }
    }
  }
}
