import type { ProbeResult } from "../src/sentinel/health.js";
import type { ReachResult } from "../src/sentinel/reach.js";
import { Keeper, type Armed } from "../src/sentinel/keeper.js";
import { NetshRunner, NO_ADMIN_HELPER, type AdminHelper } from "../src/sentinel/netsh.js";
import { namedProfiles, parseManifest } from "../src/sentinel/order.js";
import type { Finding, PowerEvent, SignalEvent, WlanEvent } from "../src/sentinel/types.js";
import { tag, type WifiView } from "../src/sentinel/wifi.js";
import { T0 } from "./sentinel-fixtures.js";

/**
 * What the order's tests share: a clock whose time the test moves (every timer the code under test asks for is kept and run in
 * order, and the promises each one starts are let to finish), doubles for the probe and for `netsh`, and builders for the events
 * and findings the keeper is given. Nothing here touches the real network or the real clock.
 */

export const HOME = "HomeNet";
export const PHONE = "PhoneNet";
export const SEC = 1000;
export const MIN = 60_000;

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export class FakeClock {
  t: number;
  private seq = 0;
  private timers: Array<{ id: number; at: number; fn: () => void }> = [];
  constructor(start = T0) {
    this.t = start;
  }
  now = (): number => this.t;
  schedule = (ms: number, fn: () => void): (() => void) => {
    const timer = { id: this.seq++, at: this.t + Math.max(0, ms), fn };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((other) => other !== timer);
    };
  };
  /** How many timers wait. */
  get pending(): number {
    return this.timers.length;
  }
  /** Moves time forward, running every timer that falls due in order and letting the promises each one starts finish. */
  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      let next: { id: number; at: number; fn: () => void } | undefined;
      for (const timer of this.timers) if (timer.at <= end && (next === undefined || timer.at < next.at || (timer.at === next.at && timer.id < next.id))) next = timer;
      if (!next) break;
      this.timers = this.timers.filter((other) => other !== next);
      this.t = Math.max(this.t, next.at);
      next.fn();
      await settle();
    }
    this.t = end;
  }
}

export const DOWN: ProbeResult = { wireless: 1, up: false, gateway: "none", internet: "none" };
/** The Wi-Fi link works and its gateway answers, and Windows says the internet is not reachable: half of what a half-dead link looks like. */
export const BEYOND: ProbeResult = { wireless: 1, up: true, gateway: "answers", internet: "none" };
export const HEALTHY: ProbeResult = { wireless: 1, up: true, gateway: "answers", internet: "internet" };

export function wlan(id: WlanEvent["id"], at: number, fields: Partial<WlanEvent> = {}): WlanEvent {
  return { kind: "wlan", id, at, rid: null, backfill: false, connectionId: "{test}", profile: HOME, ssid: HOME, code: null, reason: "", ...fields };
}
/** A disconnect the driver caused (reason code 0), the kind the order acts on. */
export const driverDrop = (at: number, fields: Partial<WlanEvent> = {}): WlanEvent => wlan(8003, at, { code: 0, ...fields });
/** A disconnect the person asked for (reason code 2). */
export const userDisconnect = (at: number): WlanEvent => wlan(8003, at, { code: 2 });
export const reading = (at: number, connected: boolean): SignalEvent => ({ kind: "signal", at, connected, signal: connected ? 70 : null, rssi: null, channel: null, rxMbps: null, txMbps: null, radio: null, band: null });
export const power = (change: "sleep" | "resume", at: number): PowerEvent => ({ kind: "power", change, at, rid: null, backfill: false, source: "test" });

function finding(kind: Finding["kind"], key: string, at: number): Finding {
  return { id: `${key}@${at}`, key, kind, severity: "warn", title: kind, detail: "", at, updatedAt: at, resolvedAt: null, count: 1 };
}
/** The finding the intent rules raise for a drop: stamped with the time of the disconnect it is about. */
export const dropFinding = (at: number): Finding => finding("wifi-drop", `wifi-drop:${at}`, at);
export const stuckFinding = (profile: string, at: number): Finding => finding("wifi-stuck", `wifi-stuck:${tag(profile)}`, at);

export interface Call {
  at: number;
  file: string;
  args: string[];
}

export interface RigOptions {
  manifest?: Record<string, unknown>;
  dryRun?: boolean;
  helper?: AdminHelper;
  /** What the runner lets through, when a test wants it to differ from the manifest (a bug on the caller's side). */
  runnerProfiles?: string[];
}

/** A keeper wired to a fake clock, a probe the test controls, a real `NetshRunner` over a recording fake of `netsh`, and sinks for the audit and the findings. */
export function keeperRig(options: RigOptions = {}) {
  const clock = new FakeClock();
  const manifest = parseManifest({ profiles: [HOME], ...options.manifest });
  const state = {
    armed: { manifest, dryRun: options.dryRun === true } as Armed | null,
    probe: DOWN as ProbeResult | null | "throw",
    probeCalls: 0,
    /** What a plain TCP check of the internet says. The internet works unless a test says otherwise. */
    reach: "connected" as ReachResult | "throw",
    reachCalls: 0,
    reachSeen: [] as string[][],
    onReach: undefined as (() => void) | undefined,
    onProbe: undefined as (() => void) | undefined,
    view: { state: "disconnected", profile: HOME, ssid: HOME, since: clock.t, signal: null } as WifiView,
    execCode: 0 as number | null,
    execThrows: false,
  };
  const calls: Call[] = [];
  const audit: Array<{ at: number; kind: string; data: Record<string, unknown> }> = [];
  const findings: Finding[] = [];
  const runner = new NetshRunner({
    profiles: () => options.runnerProfiles ?? (state.armed ? namedProfiles(state.armed.manifest) : []),
    exec: (file, args) => {
      calls.push({ at: clock.t, file, args });
      if (state.execThrows) return Promise.reject(new Error("could not start"));
      return Promise.resolve({ code: state.execCode, stdout: "", stderr: "", timedOut: false });
    },
    now: clock.now,
    platform: "win32",
  });
  const keeper = new Keeper({
    now: clock.now,
    schedule: clock.schedule,
    runner,
    probe: {
      check: async () => {
        state.probeCalls++;
        state.onProbe?.();
        if (state.probe === "throw") throw new Error("the probe failed");
        return state.probe;
      },
    },
    reach: {
      check: async (endpoints) => {
        state.reachCalls++;
        state.reachSeen.push([...endpoints]);
        state.onReach?.();
        if (state.reach === "throw") throw new Error("the check failed");
        return state.reach;
      },
    },
    helper: options.helper ?? NO_ADMIN_HELPER,
    view: () => state.view,
    armed: () => state.armed,
    audit: (kind, data) => void audit.push({ at: clock.t, kind, data }),
    finding: (f) => void findings.push({ ...f }),
  });
  /** A drop the intent rules would raise: the disconnect is seen, then the finding for it. */
  const drop = (profile = HOME): void => {
    keeper.observe(driverDrop(clock.t, { profile }));
    keeper.onFinding(dropFinding(clock.t));
  };
  return { clock, keeper, state, calls, audit, findings, manifest, drop };
}

export type Rig = ReturnType<typeof keeperRig>;

/** The `netsh` arguments of every command that was started, as text. */
export const commands = (rig: Rig): string[] => rig.calls.map((call) => call.args.join(" "));
/** The times of the `connect` commands, in milliseconds after `since`. */
export const connectTimes = (rig: Rig, since: number): number[] => rig.calls.filter((call) => call.args[1] === "connect").map((call) => call.at - since);
export const auditKinds = (rig: Rig, kind: string): Array<Record<string, unknown>> => rig.audit.filter((entry) => entry.kind === kind).map((entry) => entry.data);
/** The findings of one kind that are open now: the last thing said about each, when it did not close it. */
export function open(findings: Finding[], kind: Finding["kind"]): Finding[] {
  const last = new Map<string, Finding>();
  for (const f of findings) if (f.kind === kind) last.set(f.key, f);
  return [...last.values()].filter((f) => f.resolvedAt === null);
}
export const ofKind = (findings: Finding[], kind: Finding["kind"]): Finding[] => findings.filter((f) => f.kind === kind);
