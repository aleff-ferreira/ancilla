import type { Finding, PowerEvent, PresenceSample, Severity, WlanEvent } from "./types.js";
import { disconnectClass, failureClass, RULES, spoken } from "./wifi.js";

/**
 * Whether the person is at the machine, and what happened while they were not. The Sentinel behaves exactly the same while the
 * person is away (that is when it matters); this only records the absence and tells the person about it when they are back.
 * Presence comes from two readings the collector takes every few seconds: a lock screen in this session, and the time since the
 * last key or mouse movement. A machine that goes to sleep means the person is away from that moment.
 */

export type AwayReason = "locked" | "idle" | "sleep";

export interface Absence {
  since: number;
  reason: AwayReason;
}

export interface PresenceRules {
  /** No input for this long, with no lock screen, is an absence. */
  idleAfterMs: number;
  /** After an absence, input this recent means the person is back. */
  backWithinMs: number;
  /** A summary is written only for an absence at least this long: a minute at the coffee machine is not news. */
  summaryAfterMs: number;
}

export const PRESENCE_RULES: PresenceRules = { idleAfterMs: 10 * 60_000, backWithinMs: 60_000, summaryAfterMs: 5 * 60_000 };

export interface PresenceView {
  /** "unknown" until the first reading arrives. */
  state: "unknown" | "here" | "away";
  since: number | null;
  reason: AwayReason | null;
  /** What the newest reading said; null when none has arrived or this machine cannot say. */
  locked: boolean | null;
  idleMs: number | null;
}

export interface PresenceHooks {
  away(absence: Absence): void;
  back(absence: Absence, at: number): void;
}

export class Presence {
  private absence: Absence | null;
  private asleep = false;
  private last: PresenceSample | null = null;
  readonly rules: PresenceRules;

  /** `resume` is an absence a previous run saw begin and did not see end. */
  constructor(private readonly hooks: PresenceHooks, rules: Partial<PresenceRules> = {}, resume: Absence | null = null) {
    this.rules = { ...PRESENCE_RULES, ...rules };
    this.absence = resume;
  }

  current(): Absence | null {
    return this.absence ? { ...this.absence } : null;
  }

  view(): PresenceView {
    const reading = { locked: this.last?.locked ?? null, idleMs: this.last?.idleMs ?? null };
    if (this.absence) return { state: "away", since: this.absence.since, reason: this.absence.reason, ...reading };
    return { state: this.last ? "here" : "unknown", since: null, reason: null, ...reading };
  }

  sample(sample: PresenceSample): void {
    this.last = sample;
    if (!this.absence) {
      if (sample.locked === true) this.begin({ since: sample.at, reason: "locked" });
      // The absence began when the last input was, not when the reading was taken.
      else if (sample.idleMs !== null && sample.idleMs >= this.rules.idleAfterMs) this.begin({ since: Math.max(0, sample.at - sample.idleMs), reason: "idle" });
      return;
    }
    if (sample.locked === true) return;
    if (sample.idleMs !== null) {
      if (sample.idleMs <= this.rules.backWithinMs) this.end(Math.max(this.absence.since, sample.at - sample.idleMs));
    } else if (sample.locked === false && !this.asleep) {
      // With no way to read the idle time, an unlocked screen on a machine that is awake is the only sign that someone is back.
      this.end(sample.at);
    }
  }

  /** The machine went to sleep: nobody is at it from this moment. */
  sleep(at: number): void {
    this.asleep = true;
    if (!this.absence) this.begin({ since: at, reason: "sleep" });
  }

  /** The machine woke. The person is back only when a reading says so: it may have woken for an update. */
  resume(): void {
    this.asleep = false;
  }

  /** Drops the current absence without a word: nobody was looking while it lasted. */
  forget(): void {
    this.absence = null;
    this.asleep = false;
  }

  private begin(absence: Absence): void {
    this.absence = absence;
    this.hooks.away({ ...absence });
  }

  private end(at: number): void {
    const absence = this.absence;
    if (!absence) return;
    this.absence = null;
    this.hooks.back({ ...absence }, at);
  }
}

// ---------------------------------------------------------------------------------------------------------------------- summary

export interface AwayCounts {
  /** Real drops of the Wi-Fi link (not blips), the shorter ones counted apart. */
  drops: number;
  blips: number;
  stuck: number;
  cannotConnect: number;
  /** How many times the order ran its reconnect command, and how many outages it ended. */
  reconnects: number;
  recoveries: number;
  /** The longest drop that began during the absence, or null when there was none. */
  longestOutageMs: number | null;
  /** A drop that began during the absence is still open. */
  stillDown: boolean;
  causes: Array<{ cause: string; count: number }>;
}

export interface AwayInputs {
  absence: Absence;
  /** When the person came back. */
  until: number;
  /** Findings kept in the history that were updated during the absence. */
  findings: readonly Finding[];
  /** The Wi-Fi and power events of the absence, for the causes. */
  events: ReadonlyArray<WlanEvent | PowerEvent>;
  /** How many times the order ran a reconnect command during the absence. */
  reconnects: number;
}

const DISCONNECT_CAUSE = {
  driver: "the adapter's driver ended the connection",
  policy: "a policy ended the connection",
  state: "the radio or the connection state changed",
  unknown: "Windows gave no reason",
  user: "",
} as const;

const FAILURE_CAUSE = {
  "no-access-point": "no access point was in range",
  driver: "the driver failed while connecting",
  unavailable: "the network was not available",
  other: "a connection attempt failed",
  cancelled: "",
  "no-credentials": "",
} as const;

export function summarize(inputs: AwayInputs): AwayCounts {
  const { absence, until } = inputs;
  const inside = (at: number): boolean => at >= absence.since && at <= until;
  const counts: AwayCounts = { drops: 0, blips: 0, stuck: 0, cannotConnect: 0, reconnects: inputs.reconnects, recoveries: 0, longestOutageMs: null, stillDown: false, causes: [] };
  for (const finding of inputs.findings) {
    if (!inside(finding.at)) continue;
    switch (finding.kind) {
      case "wifi-drop": {
        counts.drops++;
        counts.longestOutageMs = Math.max(counts.longestOutageMs ?? 0, (finding.resolvedAt ?? until) - finding.at);
        if (finding.resolvedAt === null) counts.stillDown = true;
        break;
      }
      case "wifi-down":
        if (finding.resolvedAt === null) counts.stillDown = true;
        break;
      case "wifi-blip":
        counts.blips++;
        break;
      case "wifi-stuck":
        counts.stuck++;
        break;
      case "wifi-cannot-connect":
        counts.cannotConnect++;
        break;
      case "order-recovered":
        counts.recoveries++;
        break;
      default:
        break;
    }
  }
  // Causes come from the raw log. A disconnect next to a sleep is the system's own doing and the person's own commands are not a cause.
  const power = inputs.events.filter((event) => event.kind === "power").map((event) => event.at);
  const tally = new Map<string, number>();
  const add = (cause: string): void => {
    if (cause !== "") tally.set(cause, (tally.get(cause) ?? 0) + 1);
  };
  for (const event of inputs.events) {
    if (event.kind !== "wlan" || !inside(event.at)) continue;
    if (event.id === 8003) {
      if (power.some((at) => Math.abs(at - event.at) <= RULES.nearPowerMs)) continue;
      add(DISCONNECT_CAUSE[disconnectClass(event.code, event.reason)]);
    } else if (event.id === 8002) {
      add(FAILURE_CAUSE[failureClass(event.code, event.reason)]);
    }
  }
  counts.causes = [...tally.entries()].map(([cause, count]) => ({ cause, count })).sort((a, b) => b.count - a.count || a.cause.localeCompare(b.cause));
  return counts;
}

/** A length of time for a sentence: "40 s", "47 min", "2 h 10 min", "1 day 3 h". */
export function lasted(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (ms < 60_000) return spoken(ms);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
  const days = Math.floor(hours / 24);
  return hours % 24 === 0 ? `${days} ${days === 1 ? "day" : "days"}` : `${days} ${days === 1 ? "day" : "days"} ${hours % 24} h`;
}

function times(count: number): string {
  return count === 1 ? "once" : `${count} times`;
}

/** The finding for the person: what happened, in plain words, with no network names. A drop makes it a warning; a quiet absence is only history. */
export function awayFinding(absence: Absence, until: number, counts: AwayCounts): Finding {
  const away = until - absence.since;
  const sentences: string[] = [];
  const outages = counts.drops + counts.stuck + counts.cannotConnect;
  if (counts.drops > 0) sentences.push(`The Wi-Fi dropped ${times(counts.drops)}${counts.blips > 0 ? ` (and blinked ${times(counts.blips)} for a few seconds)` : ""}.`);
  else if (counts.blips > 0) sentences.push(`The Wi-Fi blinked ${times(counts.blips)} for a few seconds.`);
  if (counts.stuck > 0) sentences.push(`A connection attempt got stuck ${times(counts.stuck)}.`);
  if (counts.cannotConnect > 0) sentences.push(`Connecting failed repeatedly ${times(counts.cannotConnect)}.`);
  if (counts.reconnects > 0) sentences.push(`Ancilla reconnected it ${times(counts.reconnects)}.`);
  else if (counts.drops > 0 && !counts.stillDown) sentences.push("It came back on its own.");
  if (counts.longestOutageMs !== null && counts.drops > 0) sentences.push(`The longest outage was ${lasted(counts.longestOutageMs)}.`);
  if (counts.stillDown) sentences.push("The Wi-Fi is still down.");
  if (counts.causes.length > 0) sentences.push(`Causes: ${counts.causes.map((entry) => `${entry.cause} (${entry.count})`).join(", ")}.`);
  const detail = sentences.length > 0 ? sentences.join(" ") : "The Wi-Fi stayed connected.";
  const severity: Severity = outages > 0 || counts.stillDown ? "warn" : "minor";
  const key = `away-summary:${absence.since}`;
  // The summary is an event, not a condition: it is closed the moment it is written.
  return { id: `${key}@${until}`, key, kind: "away-summary", severity, title: `While you were away (${lasted(away)})`, detail, at: absence.since, updatedAt: until, resolvedAt: until, count: 1 };
}
