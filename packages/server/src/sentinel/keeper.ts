import { assess, needsReach, type Health, type Probe, type ProbeResult } from "./health.js";
import { connectArgv, disconnectArgv, Refused, type AdminHelper, type RunResult } from "./netsh.js";
import { namedProfiles, type OrderManifest } from "./order.js";
import type { Reach, ReachResult } from "./reach.js";
import type { DisconnectClass, Finding, FindingKind, SentinelEvent, Severity } from "./types.js";
import { disconnectClass, spoken, tag, type WifiView } from "./wifi.js";

/**
 * The keeper runs the order "keep Wi-Fi connected" once the person has approved it and switched Act on. It never asks: it looks at
 * the link, and when the Wi-Fi itself has failed it acts, and it keeps acting for as long as the failure lasts. There is no last
 * attempt. Each attempt climbs a ladder (reconnect; restart the adapter; restart the Wi-Fi service; move to the backup network),
 * the two rungs that need administrator rights say that they are unavailable, and the pauses grow from 5 s through 15 s and 45 s
 * to a steady 2 minutes. Telling the person (after 5 minutes down, or when everything available has failed; again every 30
 * minutes; once when it is back) never pauses it, and a failure is a notice, never a question.
 *
 * A link that works while the internet beyond it does not is a case of its own, because a half-dead link looks exactly like that
 * and a reconnect is what a person would do. The internet counts as down only when Windows says so AND plain TCP connections to
 * every public address of the manifest fail, continuously for 3 minutes; then the person is told and the link is reconnected
 * (disconnect, connect), once, and again at most every 10 minutes for as long as it lasts. Never while the internet works.
 *
 * What it will not do, each of them a check in code before the command and not a promise: touch a connection that passes the
 * health check (a working internet included, by Windows' word or by one TCP connection that succeeds), act on a network the
 * manifest does not name, disconnect a link that connected while it was looking or whose internet came back a moment before the
 * command, type a credential, ask for administrator rights, or run any command but the two the runner allows.
 */

export type Rung = 1 | 2 | 3 | 4;

/** The ladder as a cycle of attempts: three reconnects, then a climb through the rungs that are not the plain reconnect. A rung that cannot run is skipped at once. */
const PLAN: readonly Rung[] = [1, 1, 1, 2, 3, 4];
const RUNG_NAME: Record<Rung, string> = { 1: "reconnect", 2: "adapter restart", 3: "Wi-Fi service restart", 4: "backup network" };

/** How often the keeper looks for a link that is down without any event saying so. */
export const TICK_MS = 30_000;
/** A link that has had no reading saying it is connected for this long, with nothing explaining it, is down. */
const UNHEALTHY_MS = 120_000;
/** A reading older than this says nothing about the present. */
const READING_FRESH_MS = 90_000;
/** After a sleep or a resume Windows reconnects by itself: nothing is judged until this has passed (the engine's own near-power window and hold). */
const QUIET_AFTER_POWER_MS = 105_000;
/** A disconnect the person did not make appears as the person's own for a moment after the order's commands: it is ignored for this long. */
const OWN_COMMAND_MS = 30_000;
/** After this many looks in a row that said "give it time", it is given none: the order never waits for ever. */
const SETTLE_LIMIT = 6;
const NUDGE_MS = 3_000;

export interface Armed {
  manifest: OrderManifest;
  dryRun: boolean;
}

export interface KeeperDeps {
  now: () => number;
  /** Runs `fn` after `ms` and returns a function that cancels it. */
  schedule: (ms: number, fn: () => void) => () => void;
  runner: { run(argv: readonly string[]): Promise<RunResult> };
  probe: Probe;
  /** Plain TCP connections to the manifest's public addresses: the second proof that the internet is down. */
  reach: Reach;
  helper: AdminHelper;
  view: () => WifiView;
  /** What the order may do right now, or null when it may do nothing: Act is off, or no manifest is approved. Asked again at every step. */
  armed: () => Armed | null;
  audit: (kind: string, data: Record<string, unknown>) => void;
  /** Where the order's own findings go (history, audit and the screens); never back into the keeper. */
  finding: (finding: Finding) => void;
  log?: (line: string) => void;
}

interface Episode {
  at: number;
  trigger: "drop" | "stuck" | "unhealthy" | "internet";
  /** The profile the first actions are for: always one of the manifest's own strings, never text taken from an event. */
  profile: string;
  attempts: number;
  /** Commands actually started (or, in a dry run, that would have been). */
  actions: number;
  cursor: number;
  cycles: number;
  settles: number;
  counts: Partial<Record<Rung, number>>;
  missing: Set<string>;
  lastCommandAt: number;
  /** When the last look began: a connection the log reports after this is one the order did not see. */
  lookAt: number;
  /** What the last look said. */
  lastHealth: Health["kind"] | null;
  /** When the internet went out, when this episode is about that (the TCP checks began to fail then, before the episode began). */
  lostAt: number | null;
  /** A look in this episode found the link down or the internet out beyond it: the episode was not a false alarm. */
  confirmed: boolean;
  noticed: number;
  notices: Finding[];
  attentionRaised: boolean;
  done: boolean;
  cancel: (() => void) | null;
  cancelNotice: (() => void) | null;
  cancelNudge: (() => void) | null;
}

export interface KeeperView {
  armed: boolean;
  dryRun: boolean;
  episode: { since: number; trigger: Episode["trigger"]; attempts: number; actions: number; notices: number; cycles: number } | null;
  /** How many times it has brought the link back since the Sentinel started. */
  recoveries: number;
  /** Since when every plain TCP connection to the manifest's addresses has failed, or null when the internet is not known to be out. */
  internetDownSince: number | null;
}

function times(count: number): string {
  return count === 1 ? "once" : `${count} times`;
}

export class Keeper {
  private episode: Episode | null = null;
  private cancelTick: (() => void) | null = null;
  private recoveries = 0;
  private lastPowerAt = 0;
  private lastReadingAt = 0;
  private offSince: number | null = null;
  private lastDisconnect: { at: number; profile: string; cls: DisconnectClass } | null = null;
  /** The profile of each disconnect, by its time: a drop finding is stamped with the time of the disconnect it is about. */
  private readonly disconnects = new Map<number, string>();
  /** Since when every plain TCP connection has failed, continuously while awake. */
  private internetDownSince: number | null = null;
  /** Windows said the internet works while every connection failed (a network that blocks those addresses): not looked at again until a connection succeeds. */
  private internetMute = false;
  private internetRefusedLogged = false;
  private checking = false;
  /** The last time the order reconnected the link, by any rung: a link just reconnected is given 10 minutes before it is reconnected again for a missing internet. */
  private lastReconnectAt = 0;

  constructor(private readonly deps: KeeperDeps) {}

  // ---------------------------------------------------------------------------------------------------------------- lifecycle

  /** Called when Act, the dry-run switch or the approval changed, and when watching starts: begins or ends the periodic look. */
  refresh(): void {
    if (!this.deps.armed()) {
      this.cancelTick?.();
      this.cancelTick = null;
      this.forgetInternet();
      if (this.episode) this.finish(this.episode, "stopped", "The order was switched off.");
      return;
    }
    if (!this.cancelTick) this.armTick();
  }

  stop(): void {
    this.cancelTick?.();
    this.cancelTick = null;
    this.forgetInternet();
    if (this.episode) this.finish(this.episode, "stopped", "The Sentinel stopped watching.");
  }

  /** An internet that has been out is out "continuously" only while the order is watching and the machine is awake. */
  private forgetInternet(): void {
    this.internetDownSince = null;
    this.internetMute = false;
    this.internetRefusedLogged = false;
  }

  view(): KeeperView {
    const armed = this.deps.armed();
    const ep = this.episode;
    return {
      armed: armed !== null,
      dryRun: armed?.dryRun ?? false,
      episode: ep ? { since: ep.at, trigger: ep.trigger, attempts: ep.attempts, actions: ep.actions, notices: ep.noticed, cycles: ep.cycles } : null,
      recoveries: this.recoveries,
      internetDownSince: this.internetDownSince,
    };
  }

  private armTick(): void {
    this.cancelTick = this.deps.schedule(TICK_MS, () => {
      this.cancelTick = null;
      this.guard("a look", () => this.tick());
      if (this.deps.armed()) this.armTick();
    });
  }

  private guard(what: string, fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.deps.log?.(`sentinel order: ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // -------------------------------------------------------------------------------------------------------------------- input

  /** What the collector saw, live: the keeper keeps only what it needs to tell its own trigger from the person's and the system's doing. */
  observe(event: SentinelEvent): void {
    if (event.kind === "power") {
      this.lastPowerAt = Math.max(this.lastPowerAt, event.at);
      // The machine slept or woke: an internet that was out before says nothing about the one after.
      this.internetDownSince = null;
      return;
    }
    if (event.kind === "signal") {
      this.lastReadingAt = event.at;
      if (event.connected) {
        this.offSince = null;
        // A reading that says "connected" tells nothing new about a link whose internet is out beyond it: that is looked at by the internet watch.
        if (this.episode?.lastHealth !== "upstream") this.nudge();
      } else if (this.offSince === null) this.offSince = event.at;
      return;
    }
    // Events read back from a time the Sentinel was not running are history, not news.
    if (event.backfill) return;
    if (event.id === 8001) this.nudge();
    if (event.id !== 8003) return;
    const cls = disconnectClass(event.code, event.reason);
    this.lastDisconnect = { at: event.at, profile: event.profile, cls };
    this.disconnects.set(event.at, event.profile);
    if (this.disconnects.size > 200) this.disconnects.delete(this.disconnects.keys().next().value as number);
    const ep = this.episode;
    // The person disconnecting while the order works means they want it down: the order yields. Its own commands cause such a disconnect too.
    if (ep && cls === "user" && event.at - ep.lastCommandAt > OWN_COMMAND_MS && this.deps.now() - ep.lastCommandAt > OWN_COMMAND_MS) {
      this.finish(ep, "yielded", "You disconnected the network, so the order left it.");
    }
  }

  /** A finding of the intent rules: a drop that is still open after the hold, or an attempt that is stuck, sets the order off. Everything else is not its business. */
  onFinding(finding: Finding): void {
    if (finding.resolvedAt !== null) return;
    const armed = this.deps.armed();
    if (!armed) return;
    const named = namedProfiles(armed.manifest);
    if (finding.kind === "wifi-drop" && armed.manifest.triggers.includes("drop")) {
      this.begin(armed, "drop", this.disconnects.get(finding.at) ?? null, named);
    } else if (finding.kind === "wifi-stuck" && armed.manifest.triggers.includes("stuck")) {
      this.begin(armed, "stuck", named.find((profile) => finding.key === `wifi-stuck:${tag(profile)}`) ?? null, named);
    }
  }

  /**
   * The periodic look. It asks whether the internet can be reached (one plain TCP connection to a public address, no PowerShell), and
   * it notices a link that has not been connected for a while with nothing in the log to say why.
   */
  tick(): void {
    const armed = this.deps.armed();
    if (!armed) return;
    void this.watchInternet().catch((error: unknown) => this.deps.log?.(`sentinel order: the internet look failed: ${error instanceof Error ? error.message : String(error)}`));
    if (this.episode || !armed.manifest.triggers.includes("unhealthy")) return;
    const now = this.deps.now();
    if (this.offSince === null || now - this.offSince < UNHEALTHY_MS || now - this.lastReadingAt > READING_FRESH_MS) return;
    if (now - this.lastPowerAt < QUIET_AFTER_POWER_MS) return;
    // Only the driver letting go (or nothing known) counts: a disconnect the person made, a policy or a radio switched off is not a failure.
    if (this.lastDisconnect !== null && this.lastDisconnect.cls !== "driver") return;
    this.begin(armed, "unhealthy", this.lastDisconnect?.profile ?? null, namedProfiles(armed.manifest));
  }

  /** Writes down what a plain TCP check said about the internet: one that connects ends any outage and any silence about a blocked network; a failure starts the clock, but not just after a sleep. */
  private noteReach(result: ReachResult): void {
    if (result === "connected") {
      this.internetDownSince = null;
      this.internetMute = false;
      this.internetRefusedLogged = false;
    } else if (result === "failed" && this.internetDownSince === null && this.deps.now() - this.lastPowerAt >= QUIET_AFTER_POWER_MS) {
      this.internetDownSince = this.deps.now();
    }
  }

  /**
   * The internet watch: every look is one TCP connection (a second only when the first fails). When every one has failed for the
   * time the manifest sets, with the Wi-Fi link connected to a network the order names, an episode begins and its first look
   * (Windows' hint, the gateway) decides whether anything is wrong that the order may touch.
   */
  private async watchInternet(): Promise<void> {
    const armed = this.deps.armed();
    if (this.checking || !armed || !armed.manifest.triggers.includes("internet")) return;
    this.checking = true;
    try {
      const result = await this.deps.reach.check(armed.manifest.endpoints);
      this.noteReach(result);
      const again = this.deps.armed();
      if (!again) return;
      if (result === "connected") {
        // The internet is back: an episode that was waiting for it looks at once instead of waiting out its pause.
        if (this.episode) this.nudge();
        return;
      }
      const down = this.internetDownSince;
      if (result !== "failed" || down === null || this.internetMute || this.episode) return;
      if (this.deps.now() - down < again.manifest.limits.upstreamAfterMs) return;
      const view = this.deps.view();
      // A link that is not connected is for the Wi-Fi's own triggers. One connected to a network the order does not name is not its business.
      if (view.state !== "connected") return;
      const named = namedProfiles(again.manifest);
      if (!named.includes(view.profile)) {
        if (!this.internetRefusedLogged) {
          this.internetRefusedLogged = true;
          this.deps.audit("order-refused", { reason: view.profile === "" ? "the network is not known" : "the network is not one the order names", trigger: "internet" });
        }
        return;
      }
      this.begin(again, "internet", view.profile, named);
    } finally {
      this.checking = false;
    }
  }

  // ----------------------------------------------------------------------------------------------------------------- episodes

  private begin(armed: Armed, trigger: Episode["trigger"], seen: string | null, named: string[]): void {
    if (this.episode) return;
    const { manifest } = armed;
    // A drop or a stuck attempt is for the network it happened on, and it must be one the order names. Only the periodic look may not know the network (a link that was never seen up): it is for the first one.
    let profile = seen === null ? null : (named.find((name) => name === seen) ?? null);
    if (profile === null && (seen !== null || trigger !== "unhealthy")) {
      this.deps.audit("order-refused", { reason: seen === null ? "the network is not known" : "the network is not one the order names", trigger });
      return;
    }
    profile ??= manifest.profiles[0] ?? null;
    if (profile === null) return;
    const now = this.deps.now();
    const ep: Episode = {
      at: now,
      trigger,
      profile,
      attempts: 0,
      actions: 0,
      cursor: 0,
      cycles: 0,
      settles: 0,
      counts: {},
      missing: new Set(),
      lastCommandAt: 0,
      lookAt: now,
      lastHealth: null,
      lostAt: trigger === "internet" ? this.internetDownSince : null,
      confirmed: false,
      noticed: 0,
      notices: [],
      attentionRaised: false,
      done: false,
      cancel: null,
      cancelNotice: null,
      cancelNudge: null,
    };
    this.episode = ep;
    this.deps.audit("order-episode", { trigger, profile, dryRun: armed.dryRun });
    ep.cancelNotice = this.deps.schedule(manifest.limits.notifyAfterMs, () => this.guard("a notice", () => this.noticeDue(ep)));
    this.later(ep, 0);
  }

  private later(ep: Episode, ms: number): void {
    ep.cancel?.();
    ep.cancel = this.deps.schedule(ms, () => {
      void this.step(ep).catch((error: unknown) => {
        // A step that fails is logged and the next one is scheduled: the order does not stop because one look went wrong.
        this.deps.log?.(`sentinel order: a step failed: ${error instanceof Error ? error.message : String(error)}`);
        if (this.episode === ep && !ep.done) this.later(ep, this.deps.armed()?.manifest.limits.steadyMs ?? 120_000);
      });
    });
  }

  private async look(manifest: OrderManifest, ep?: Episode): Promise<{ health: Health; probe: ProbeResult | null; reach: ReachResult }> {
    if (ep) ep.lookAt = this.deps.now();
    let probe: ProbeResult | null = null;
    try {
      probe = await this.deps.probe.check();
    } catch {
      probe = null;
    }
    // The TCP proof is asked for only when the link is up, its gateway answers and Windows says the internet is not reachable: nothing else needs it.
    let reach: ReachResult = "untried";
    if (needsReach(probe)) {
      try {
        reach = await this.deps.reach.check(manifest.endpoints);
      } catch {
        reach = "untried";
      }
      this.noteReach(reach);
    }
    return { health: assess({ probe, reach, view: this.deps.view(), now: this.deps.now(), stuckMs: manifest.limits.stuckMs }), probe, reach };
  }

  private async step(ep: Episode): Promise<void> {
    if (this.episode !== ep || ep.done) return;
    const armed = this.deps.armed();
    if (!armed) {
      this.finish(ep, "stopped", "The order was switched off.");
      return;
    }
    const { manifest } = armed;
    const looked = await this.look(manifest, ep);
    if (this.episode !== ep || ep.done) return;
    let health = looked.health;
    if (health.kind === "settling") {
      ep.settles++;
      // Giving a link time is for a few looks only: after that the order treats it as stuck and acts.
      if (ep.settles > SETTLE_LIMIT) health = { kind: "down", cause: "stuck", bounce: true };
    } else ep.settles = 0;
    ep.lastHealth = health.kind;
    if (health.kind === "down" || health.kind === "upstream") ep.confirmed = true;
    this.deps.audit("order-look", {
      health: health.kind,
      ...(health.kind === "down" ? { cause: health.cause } : {}),
      ...(health.kind === "settling" ? { why: health.why } : {}),
      probe: looked.probe ?? "none",
      reach: looked.reach,
      state: this.deps.view().state,
    });
    const limits = manifest.limits;
    switch (health.kind) {
      case "healthy":
        if (ep.trigger === "internet" && !ep.confirmed) {
          // The internet watch raised an alarm that Windows' own check (or one TCP connection) disproves: nothing was wrong that the order may touch. It is said in the audit only, and not raised again until a connection succeeds.
          if (this.internetDownSince !== null) this.internetMute = true;
          this.finish(ep, "no problem found", "The internet works by Windows' own check.");
        } else this.recover(ep);
        return;
      case "ambiguous":
        this.attention(
          ep,
          health.adapters === 0 ? "No Wi-Fi adapter was found on this PC, so the order did nothing." : `This PC has ${health.adapters} Wi-Fi adapters, so the order cannot tell which one to act on and did nothing.`,
        );
        this.later(ep, limits.steadyMs);
        return;
      case "upstream":
        await this.upstream(ep, armed);
        return;
      case "settling":
        this.later(ep, limits.backoffMs[0] ?? 5_000);
        return;
      case "down":
        await this.act(ep, armed, health);
        if (this.episode !== ep || ep.done) return;
        this.later(ep, limits.backoffMs[ep.attempts - 1] ?? limits.steadyMs);
        return;
    }
  }

  /**
   * The Wi-Fi link works and the internet beyond it is out: Windows says it is not reachable, the gateway answers and every plain
   * TCP connection failed. After the time the manifest sets (3 minutes of continuous loss) the person is told, and the link is
   * reconnected once; then again at most every 10 minutes for as long as it lasts. It never happens while the internet works.
   */
  private async upstream(ep: Episode, armed: Armed): Promise<void> {
    const { manifest } = armed;
    const limits = manifest.limits;
    ep.missing.add("the problem is beyond the Wi-Fi link (the router's connection to the internet)");
    // The person did not ask the order to act on a missing internet: it only keeps looking.
    if (!manifest.triggers.includes("internet")) {
      this.later(ep, limits.steadyMs);
      return;
    }
    const now = this.deps.now();
    ep.lostAt ??= this.internetDownSince;
    const down = this.internetDownSince ?? ep.lostAt ?? now;
    if (now - down >= limits.upstreamAfterMs) {
      if (ep.noticed === 0) this.notify(ep, "the Wi-Fi link works but nothing beyond the router answers");
      if (now - this.lastReconnectAt >= limits.upstreamEveryMs) {
        const ran = await this.gentle(ep, armed);
        if (this.episode !== ep || ep.done) return;
        // After a reconnect, look again soon: did the link come back, and with the internet? After a refusal the link or the internet has just changed: the usual pause.
        this.later(ep, ran ? (limits.backoffMs[0] ?? 5_000) : limits.steadyMs);
        return;
      }
    }
    // Wake when an action becomes possible (3 minutes of loss, 10 minutes since the last reconnect), or after the usual pause to see whether the internet is back.
    const ready = Math.max(down + limits.upstreamAfterMs, this.lastReconnectAt + limits.upstreamEveryMs);
    this.later(ep, Math.max(1_000, Math.min(limits.steadyMs, ready - now)));
  }

  /** One reconnect of a link that works but has no internet: disconnect, then connect. It is made only after the same proof is asked again a moment before, and never for a link that came back or whose internet did. */
  private async gentle(ep: Episode, armed: Armed): Promise<boolean> {
    const { manifest, dryRun } = armed;
    let again: ReachResult = "untried";
    try {
      again = await this.deps.reach.check(manifest.endpoints);
    } catch {
      again = "untried";
    }
    this.noteReach(again);
    if (this.episode !== ep || ep.done) return false;
    const view = this.deps.view();
    if (again !== "failed" || (view.state === "connected" && (view.since ?? 0) >= ep.lookAt)) {
      this.deps.audit("order-refused", { reason: again === "failed" ? "the link came back while the order was looking: nothing to do" : "the internet is not proven down: nothing to do", reach: again });
      return false;
    }
    const argvs = [disconnectArgv(), connectArgv(ep.profile)];
    const results = await this.runCommands(ep, argvs, dryRun);
    if (results === null) return false;
    ep.counts[1] = (ep.counts[1] ?? 0) + 1;
    this.deps.audit("order-rung", { n: ep.attempts, rung: 1, name: "reconnect (the internet is down)", status: dryRun ? "would-run" : "ran", argv: argvs, results, dryRun, why: "internet" });
    return true;
  }

  /** Runs the commands one after the other (or, in a dry run, only says so). Null when the episode ended while they ran. */
  private async runCommands(ep: Episode, argvs: string[][], dryRun: boolean): Promise<Array<number | null | "would-run" | "refused"> | null> {
    const results: Array<number | null | "would-run" | "refused"> = [];
    for (const argv of argvs) {
      this.lastReconnectAt = this.deps.now();
      if (dryRun) {
        results.push("would-run");
        continue;
      }
      ep.lastCommandAt = this.deps.now();
      ep.actions++;
      try {
        results.push((await this.deps.runner.run(argv)).code);
      } catch (error) {
        // The runner refuses anything that is not one of the two allowed commands on a network the order names; that is a guard working, not a failure to retry around.
        results.push(error instanceof Refused ? "refused" : null);
        if (error instanceof Refused) this.deps.audit("order-refused", { reason: error.why, n: ep.attempts });
      }
      if (this.episode !== ep || ep.done) return null;
    }
    if (dryRun) ep.actions += argvs.length;
    return results;
  }

  private async act(ep: Episode, armed: Armed, health: Extract<Health, { kind: "down" }>): Promise<void> {
    ep.attempts++;
    const cycle = Math.floor(ep.cursor / PLAN.length);
    for (let tried = 0; tried < PLAN.length; tried++) {
      const rung = PLAN[ep.cursor % PLAN.length] as Rung;
      ep.cursor++;
      const outcome = await this.rung(ep, rung, armed, health);
      if (this.episode !== ep || ep.done) return;
      if (outcome === "ran") {
        ep.counts[rung] = (ep.counts[rung] ?? 0) + 1;
        break;
      }
    }
    // A whole cycle has gone by: every rung that can run has been tried and the link is still down.
    if (Math.floor(ep.cursor / PLAN.length) > cycle) {
      ep.cycles++;
      if (ep.noticed === 0) this.notify(ep, "everything it can do has failed");
    }
  }

  /** One rung. "unavailable" falls through to the next rung of the cycle at once; "ran" ends this attempt (it ran, would have run, or was blocked by a guard). */
  private async rung(ep: Episode, rung: Rung, armed: Armed, health: Extract<Health, { kind: "down" }>): Promise<"ran" | "unavailable"> {
    const { manifest, dryRun } = armed;
    const name = RUNG_NAME[rung];
    if (rung === 2 || rung === 3) {
      const reason = "unavailable: needs the admin helper";
      if (!this.deps.helper.available()) {
        ep.missing.add("restarting the adapter or the Wi-Fi service needs the admin helper");
        this.deps.audit("order-rung", { n: ep.attempts, rung, name, status: "unavailable", reason });
        return "unavailable";
      }
      this.lastReconnectAt = this.deps.now();
      if (dryRun) {
        this.deps.audit("order-rung", { n: ep.attempts, rung, name, status: "would-run", dryRun: true });
        return "ran";
      }
      ep.lastCommandAt = this.deps.now();
      ep.actions++;
      const result = await (rung === 2 ? this.deps.helper.restartAdapter() : this.deps.helper.restartWlanService());
      this.deps.audit("order-rung", { n: ep.attempts, rung, name, status: result.ok ? "ran" : "failed", detail: result.detail.slice(0, 200) });
      return "ran";
    }
    let target = ep.profile;
    const argvs: string[][] = [];
    if (rung === 4) {
      const alternate = manifest.profiles.includes(ep.profile) ? manifest.fallback : (manifest.profiles[0] ?? null);
      if (alternate === null) {
        ep.missing.add("no backup network is set");
        this.deps.audit("order-rung", { n: ep.attempts, rung, name, status: "unavailable", reason: "no fallback configured" });
        return "unavailable";
      }
      target = alternate;
    }
    // The last look before a command: a connection that the log reports after the order began looking is a working link, and it is left alone.
    const view = this.deps.view();
    if (view.state === "connected" && (view.since ?? 0) >= ep.lookAt) {
      this.deps.audit("order-refused", { reason: "the link came back while the order was looking: nothing to do", n: ep.attempts, rung });
      return "ran";
    }
    // Cancelling first is only for an attempt that is stuck or a link whose gateway is silent, and never for one whose gateway answers (the health check never says "down" for those).
    if (rung === 1 && health.bounce) argvs.push(disconnectArgv());
    argvs.push(connectArgv(target));
    const results = await this.runCommands(ep, argvs, dryRun);
    if (results === null) return "ran";
    this.deps.audit("order-rung", { n: ep.attempts, rung, name, status: dryRun ? "would-run" : "ran", argv: argvs, results, dryRun });
    return "ran";
  }

  // ----------------------------------------------------------------------------------------------------------------- notices

  private noticeDue(ep: Episode): void {
    if (this.episode !== ep || ep.done) return;
    const limits = this.deps.armed()?.manifest.limits;
    if (!limits) return;
    const now = this.deps.now();
    if (ep.noticed === 0) this.notify(ep, `it has been down for ${spoken(now - ep.at)}`);
    else this.notify(ep, "it is still down");
  }

  private notify(ep: Episode, why: string): void {
    const limits = this.deps.armed()?.manifest.limits;
    if (!limits) return;
    const now = this.deps.now();
    const n = ep.noticed++;
    // An outage beyond the Wi-Fi (the link works, the internet does not) is told as that: the person is not told that the Wi-Fi is down.
    const beyond = ep.lastHealth === "upstream";
    const since = beyond ? (ep.lostAt ?? ep.at) : ep.at;
    const tried = [
      ep.counts[1] ? `reconnected ${times(ep.counts[1])}` : null,
      ep.counts[2] ? `restarted the adapter ${times(ep.counts[2])}` : null,
      ep.counts[3] ? `restarted the Wi-Fi service ${times(ep.counts[3])}` : null,
      ep.counts[4] ? `tried the backup network ${times(ep.counts[4])}` : null,
    ].filter((part): part is string => part !== null);
    const detail = [
      `${beyond ? "The internet has been out" : "Down"} for ${spoken(now - since)} (${why}).`,
      tried.length > 0 ? `So far it ${tried.join(", ")}.` : beyond ? "It has not reconnected the network yet." : "It has not been able to try anything yet.",
      ep.missing.size > 0 ? `Not possible: ${[...ep.missing].join("; ")}.` : "",
      beyond ? `It reconnects the network at most every ${spoken(limits.upstreamEveryMs)} while this lasts.` : `It keeps trying every ${spoken(limits.steadyMs)}.`,
    ]
      .filter((part) => part !== "")
      .join(" ");
    const key = `order-down:${ep.at}:${n}`;
    const title = beyond ? (n === 0 ? "The internet is down beyond the Wi-Fi link" : "The internet is still down") : n === 0 ? "Wi-Fi is down and the order has not fixed it" : "Wi-Fi is still down";
    const finding = this.make("order-down", key, beyond ? "warn" : "critical", title, detail, now, null);
    // Only the newest notice stays open: an outage of days must not leave hundreds of them waiting.
    for (const older of ep.notices) this.deps.finding({ ...older, resolvedAt: now, updatedAt: now });
    ep.notices = [finding];
    this.deps.finding(finding);
    this.deps.audit("order-notice", { n, why });
    ep.cancelNotice?.();
    ep.cancelNotice = this.deps.schedule(limits.renotifyMs, () => this.guard("a notice", () => this.noticeDue(ep)));
  }

  private attention(ep: Episode, detail: string): void {
    this.deps.audit("order-refused", { reason: "ambiguous adapter", detail });
    if (ep.attentionRaised) return;
    ep.attentionRaised = true;
    const now = this.deps.now();
    this.deps.finding(this.make("order-attention", `order-attention:${ep.at}`, "warn", "Wi-Fi order needs a look", detail, now, null));
  }

  private make(kind: FindingKind, key: string, severity: Severity, title: string, detail: string, at: number, resolvedAt: number | null): Finding {
    return { id: `${key}@${at}`, key, kind, severity, title, detail, at, updatedAt: at, resolvedAt, count: 1 };
  }

  // ---------------------------------------------------------------------------------------------------------------- the end

  /** Looks at the link a moment after something said it is connected, and ends the episode if it is: the order does not wait out a pause to notice a recovery. */
  private nudge(): void {
    const ep = this.episode;
    const armed = this.deps.armed();
    if (!ep || ep.done || ep.cancelNudge || !armed) return;
    ep.cancelNudge = this.deps.schedule(NUDGE_MS, () => {
      ep.cancelNudge = null;
      void this.look(armed.manifest)
        .then(({ health }) => {
          if (this.episode === ep && !ep.done && health.kind === "healthy") this.recover(ep);
        })
        .catch(() => undefined);
    });
  }

  private recover(ep: Episode): void {
    if (ep.done) return;
    const now = this.deps.now();
    // An outage of the internet began when the TCP checks first failed, which is before the episode that is about it.
    const duration = now - (ep.lostAt !== null ? Math.min(ep.at, ep.lostAt) : ep.at);
    const noticed = ep.noticed > 0;
    this.close(ep, now, `Back after ${spoken(duration)}.`);
    const detail =
      ep.actions === 0
        ? `Down for ${spoken(duration)}. It came back without the order's help.`
        : ep.attempts === 0
          ? `Down for ${spoken(duration)}. The order reconnected the network ${times(ep.counts[1] ?? 1)}.`
          : `Down for ${spoken(duration)}. The order ran ${ep.actions} command${ep.actions === 1 ? "" : "s"} over ${ep.attempts} attempt${ep.attempts === 1 ? "" : "s"}.`;
    this.recoveries++;
    this.deps.finding(this.make("order-recovered", `order-recovered:${ep.at}`, noticed ? "warn" : "minor", noticed ? "Wi-Fi is back" : "Wi-Fi came back", detail, now, now));
    this.deps.audit("order-recovered", { duration, attempts: ep.attempts, actions: ep.actions, noticed: ep.noticed });
    this.episode = null;
  }

  /** The episode ends without the link being back: the person switched the order off or took the network down themselves. */
  private finish(ep: Episode, reason: string, note: string): void {
    if (ep.done) return;
    this.close(ep, this.deps.now(), note);
    this.deps.audit("order-end", { reason, attempts: ep.attempts, actions: ep.actions });
    this.episode = null;
  }

  private close(ep: Episode, now: number, note: string): void {
    ep.done = true;
    ep.cancel?.();
    ep.cancelNotice?.();
    ep.cancelNudge?.();
    ep.cancel = ep.cancelNotice = ep.cancelNudge = null;
    // The notices that are still open are closed with the episode.
    for (const notice of ep.notices) this.deps.finding({ ...notice, resolvedAt: now, updatedAt: now, detail: `${notice.detail} ${note}` });
  }
}
