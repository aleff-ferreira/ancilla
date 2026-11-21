import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { awayFinding, lasted, Presence, summarize, type Absence, type AwayInputs } from "../src/sentinel/away.js";
import type { Collector, CollectorHooks } from "../src/sentinel/collector.js";
import { parseLine } from "../src/sentinel/events.js";
import { SentinelService } from "../src/sentinel/service.js";
import type { CollectorStatus, Finding, PresenceSample, SentinelEvent } from "../src/sentinel/types.js";
import { driverDrop, FakeClock, HEALTHY, HOME, MIN, power, SEC, wlan } from "./sentinel-order-fixtures.js";
import { HOUR, T0 } from "./sentinel-fixtures.js";

/**
 * Presence and the "while you were away" summary: the state machine on its own, the summary as a function of what happened, and
 * the service around them with a fake collector and a fake clock (nothing sleeps, nothing is real).
 */

const folders: string[] = [];
const temp = (): string => {
  const folder = mkdtempSync(join(tmpdir(), "sentinel-away-"));
  folders.push(folder);
  return folder;
};
after(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

const sample = (at: number, locked: boolean | null, idleMs: number | null): PresenceSample => ({ at, locked, idleMs });

function presenceRig(resume: Absence | null = null) {
  const away: Absence[] = [];
  const back: Array<{ absence: Absence; at: number }> = [];
  const presence = new Presence({ away: (absence) => void away.push(absence), back: (absence, at) => void back.push({ absence, at }) }, {}, resume);
  return { presence, away, back };
}

describe("presence", () => {
  it("is not known until a reading arrives, then here", () => {
    const r = presenceRig();
    assert.equal(r.presence.view().state, "unknown");
    r.presence.sample(sample(T0, false, 4 * SEC));
    assert.deepEqual(r.presence.view(), { state: "here", since: null, reason: null, locked: false, idleMs: 4 * SEC });
    assert.equal(r.away.length, 0);
  });

  it("takes a lock screen for an absence that began at the reading, and the person's return for the time of their last input", () => {
    const r = presenceRig();
    r.presence.sample(sample(T0, true, 90 * SEC));
    assert.deepEqual(r.away, [{ since: T0, reason: "locked" }]);
    r.presence.sample(sample(T0 + 20 * MIN, true, 20 * MIN));
    assert.equal(r.back.length, 0, "still locked");
    // Typing the PIN at the lock screen is input, but the screen is still locked: not back yet.
    r.presence.sample(sample(T0 + 21 * MIN, true, 2 * SEC));
    assert.equal(r.back.length, 0);
    r.presence.sample(sample(T0 + 22 * MIN, false, 5 * SEC));
    assert.deepEqual(r.back, [{ absence: { since: T0, reason: "locked" }, at: T0 + 22 * MIN - 5 * SEC }]);
    assert.equal(r.presence.view().state, "here");
  });

  it("takes ten minutes without input for an absence that began at the last input", () => {
    const r = presenceRig();
    r.presence.sample(sample(T0, false, 9 * MIN + 59 * SEC));
    assert.equal(r.away.length, 0, "just under the threshold");
    r.presence.sample(sample(T0 + 10 * SEC, false, 10 * MIN + 9 * SEC));
    assert.deepEqual(r.away, [{ since: T0 + 10 * SEC - (10 * MIN + 9 * SEC), reason: "idle" }]);
    r.presence.sample(sample(T0 + 40 * SEC, false, 30 * SEC));
    assert.equal(r.back.length, 1, "a key press ends it");
    assert.equal(r.back[0]?.at, T0 + 10 * SEC);
  });

  it("does not end an absence for input older than a minute, and does not start one for a reading that says nothing", () => {
    const r = presenceRig();
    r.presence.sample(sample(T0, null, null));
    assert.equal(r.away.length, 0);
    r.presence.sample(sample(T0, true, null));
    assert.equal(r.away.length, 1);
    r.presence.sample(sample(T0 + MIN, false, 2 * MIN));
    assert.equal(r.back.length, 0, "unlocked but nobody has touched it for two minutes");
  });

  it("begins an absence when the machine goes to sleep, and a wake alone does not end it", () => {
    const r = presenceRig();
    r.presence.sleep(T0);
    assert.deepEqual(r.away, [{ since: T0, reason: "sleep" }]);
    r.presence.resume();
    r.presence.sample(sample(T0 + 3 * HOUR, false, 3 * HOUR));
    assert.equal(r.back.length, 0, "it may have woken for an update");
    r.presence.sample(sample(T0 + 3 * HOUR + 10 * SEC, false, 4 * SEC));
    assert.equal(r.back.length, 1);
  });

  it("with no idle time to read, takes an unlocked screen on an awake machine for the person's return, and never while the machine sleeps", () => {
    const r = presenceRig();
    r.presence.sample(sample(T0, true, null));
    r.presence.sample(sample(T0 + 5 * MIN, false, null));
    assert.equal(r.back.length, 1);
    const asleep = presenceRig();
    asleep.presence.sleep(T0);
    asleep.presence.sample(sample(T0 + MIN, false, null));
    assert.equal(asleep.back.length, 0, "no reading counts while it sleeps");
    asleep.presence.resume();
    asleep.presence.sample(sample(T0 + 2 * MIN, false, null));
    assert.equal(asleep.back.length, 1);
  });

  it("goes on with an absence a previous run saw begin, and forgets one on request", () => {
    const resumed = presenceRig({ since: T0 - HOUR, reason: "locked" });
    assert.equal(resumed.presence.view().state, "away");
    resumed.presence.sample(sample(T0, false, SEC));
    assert.deepEqual(resumed.back[0]?.absence, { since: T0 - HOUR, reason: "locked" });
    const forgotten = presenceRig({ since: T0 - HOUR, reason: "idle" });
    forgotten.presence.forget();
    assert.equal(forgotten.presence.current(), null);
    forgotten.presence.sample(sample(T0, false, SEC));
    assert.equal(forgotten.back.length, 0, "nobody saw it end, so nothing is said");
  });
});

// ----------------------------------------------------------------------------------------------------------------- the summary

const found = (kind: Finding["kind"], at: number, resolvedAt: number | null): Finding => ({ id: `${kind}@${at}`, key: `${kind}:${at}`, kind, severity: "warn", title: kind, detail: "", at, updatedAt: resolvedAt ?? at, resolvedAt, count: 1 });
const ABSENCE: Absence = { since: T0, reason: "locked" };
const BACK = T0 + 2 * HOUR;

function inputs(parts: Partial<AwayInputs>): AwayInputs {
  return { absence: ABSENCE, until: BACK, findings: [], events: [], reconnects: 0, ...parts };
}

describe("the summary of an absence", () => {
  it("counts the drops, the blips, the reconnects and the longest outage, and says why", () => {
    const events = [
      wlan(8003, T0 + 10 * MIN, { code: 0 }),
      wlan(8003, T0 + 30 * MIN, { code: 0 }),
      wlan(8003, T0 + 50 * MIN, { code: 0 }),
      wlan(8003, T0 + 55 * MIN, { code: 2 }),
      wlan(8002, T0 + 56 * MIN, { code: 229396 }),
      wlan(8002, T0 + 57 * MIN, { code: 229377 }),
      power("sleep", T0 + 50 * MIN + 30 * SEC),
    ];
    const findings = [
      found("wifi-drop", T0 + 10 * MIN, T0 + 10 * MIN + 48 * SEC),
      found("wifi-drop", T0 + 30 * MIN, T0 + 33 * MIN),
      found("wifi-blip", T0 + 20 * MIN, T0 + 20 * MIN + 4 * SEC),
      found("order-recovered", T0 + 10 * MIN, T0 + 10 * MIN),
      found("wifi-drop", T0 - 5 * MIN, T0 + 5 * MIN),
      found("wifi-drop", BACK + 5 * MIN, null),
    ];
    const counts = summarize(inputs({ events, findings, reconnects: 3 }));
    assert.equal(counts.drops, 2, "a drop from before the absence or after it is not counted");
    assert.equal(counts.blips, 1);
    assert.equal(counts.recoveries, 1);
    assert.equal(counts.reconnects, 3);
    assert.equal(counts.longestOutageMs, 3 * MIN);
    assert.equal(counts.stillDown, false);
    assert.deepEqual(counts.causes, [
      { cause: "the adapter's driver ended the connection", count: 2 },
      { cause: "no access point was in range", count: 1 },
    ]);
    // Not counted as causes: the disconnect beside a sleep, the person's own disconnect, and a cancelled attempt.
  });

  it("says that a drop is still open at the end", () => {
    const counts = summarize(inputs({ findings: [found("wifi-drop", T0 + HOUR, null)] }));
    assert.equal(counts.stillDown, true);
    assert.equal(counts.longestOutageMs, BACK - (T0 + HOUR));
    const finding = awayFinding(ABSENCE, BACK, counts);
    assert.match(finding.detail, /still down/);
    assert.equal(finding.severity, "warn");
  });

  it("writes a plain finding with no network names, closed at once, and a quiet one is only history", () => {
    const counts = summarize(inputs({ findings: [found("wifi-drop", T0 + 10 * MIN, T0 + 11 * MIN)], reconnects: 1, events: [wlan(8003, T0 + 10 * MIN, { code: 0, profile: HOME, ssid: HOME })] }));
    const finding = awayFinding(ABSENCE, BACK, counts);
    assert.equal(finding.kind, "away-summary");
    assert.equal(finding.title, "While you were away (2 h)");
    assert.equal(finding.detail, "The Wi-Fi dropped once. Ancilla reconnected it once. The longest outage was 1 min. Causes: the adapter's driver ended the connection (1).");
    assert.equal(finding.resolvedAt, BACK);
    assert.ok(!finding.detail.includes(HOME) && !finding.key.includes(HOME));
    const quiet = awayFinding(ABSENCE, BACK, summarize(inputs({})));
    assert.equal(quiet.severity, "minor");
    assert.equal(quiet.detail, "The Wi-Fi stayed connected.");
  });

  it("says a drop came back by itself when the order did nothing", () => {
    const finding = awayFinding(ABSENCE, BACK, summarize(inputs({ findings: [found("wifi-drop", T0 + MIN, T0 + 2 * MIN), found("wifi-drop", T0 + 5 * MIN, T0 + 6 * MIN)] })));
    assert.match(finding.detail, /dropped 2 times\. It came back on its own\./);
  });

  it("speaks lengths of time the way a person does", () => {
    assert.equal(lasted(40_000), "40 s");
    assert.equal(lasted(47 * MIN), "47 min");
    assert.equal(lasted(2 * HOUR + 10 * MIN), "2 h 10 min");
    assert.equal(lasted(3 * HOUR), "3 h");
    assert.equal(lasted(27 * HOUR), "1 day 3 h");
    assert.equal(lasted(48 * HOUR), "2 days");
  });
});

describe("the collector's presence line", () => {
  it("is read, and a line that is not one is dropped", () => {
    assert.deepEqual(parseLine(`{"t":"presence","at":${T0},"locked":true,"idle":1500}`), { kind: "presence", sample: { at: T0, locked: true, idleMs: 1500 } });
    assert.deepEqual(parseLine(`{"t":"presence","at":${T0},"idle":0}`), { kind: "presence", sample: { at: T0, locked: null, idleMs: 0 } });
    assert.deepEqual(parseLine(`{"t":"presence","at":${T0},"locked":"yes","idle":-5}`), { kind: "presence", sample: { at: T0, locked: null, idleMs: null } });
    assert.equal(parseLine('{"t":"presence","locked":true}'), null, "no time");
    assert.equal(parseLine(`{"t":"presence","at":${T0},"idle":99999999999}`)?.kind, "presence");
    assert.equal((parseLine(`{"t":"presence","at":${T0},"idle":99999999999}`) as { sample: PresenceSample }).sample.idleMs, null, "more than 32 bits of milliseconds cannot be an idle time");
  });
});

// ------------------------------------------------------------------------------------------------------------------ the service

class Quiet implements Collector {
  hooks: CollectorHooks | null = null;
  start(hooks: CollectorHooks): void {
    this.hooks = hooks;
  }
  stop(): void {
    this.hooks = null;
  }
  status(): CollectorStatus {
    return { state: this.hooks ? "running" : "off", since: null, restarts: 0, lastError: null, sources: {} };
  }
}

function serviceRig(options: { dir?: string | null; clock?: FakeClock } = {}) {
  const clock = options.clock ?? new FakeClock();
  const collector = new Quiet();
  const emitted: Array<{ reason: string; id?: string }> = [];
  const service = new SentinelService({
    dir: options.dir === undefined ? null : options.dir,
    collector,
    now: clock.now,
    schedule: clock.schedule,
    platform: "win32",
    emit: (event) => void emitted.push(event),
    runner: { run: () => Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false, ms: 0 }) },
    probe: { check: () => Promise.resolve(HEALTHY) },
    reach: { check: () => Promise.resolve("connected") },
  });
  const presence = (locked: boolean | null, idleMs: number | null): void => collector.hooks?.presence?.(sample(clock.t, locked, idleMs));
  const send = (...events: SentinelEvent[]): void => events.forEach((event) => collector.hooks?.event(event));
  const audit = (kind: string) => service.recentAudit(200).filter((record) => record.kind === kind);
  return { clock, collector, emitted, service, presence, send, audit };
}

describe("the service while the person is away", () => {
  it("records the absence and, back after a long one, writes what happened: a drop it saw and its cause", async () => {
    const r = serviceRig();
    r.service.setSettings({ watch: true });
    r.presence(true, 3 * SEC);
    assert.equal(r.service.status().presence.state, "away");
    assert.equal(r.audit("away").length, 1);
    await r.clock.advance(MIN);
    r.send(driverDrop(r.clock.t));
    await r.clock.advance(40 * SEC);
    r.send(wlan(8000, r.clock.t), wlan(8001, r.clock.t + SEC));
    await r.clock.advance(20 * MIN);
    r.presence(false, 2 * SEC);
    assert.equal(r.service.status().presence.state, "here");
    const summaries = r.service.findings().filter((finding) => finding.kind === "away-summary");
    assert.equal(summaries.length, 1);
    assert.match(summaries[0]?.title ?? "", /^While you were away \(2\d min\)$/);
    assert.match(summaries[0]?.detail ?? "", /^The Wi-Fi dropped once\. It came back on its own\. The longest outage was \d+ s\. Causes: the adapter's driver ended the connection \(1\)\.$/);
    assert.equal(summaries[0]?.resolvedAt !== null, true);
    const back = r.audit("back");
    assert.equal(back.length, 1);
    assert.equal(back[0]?.data["drops"], 1);
    assert.ok(r.emitted.some((event) => event.reason === "finding" && event.id === summaries[0]?.id), "the screens are told");
    assert.ok(r.emitted.some((event) => event.reason === "presence"));
    assert.equal(r.service.verifyAudit().ok, true);
  });

  it("writes no summary for a short absence, but still records it", async () => {
    const r = serviceRig();
    r.service.setSettings({ watch: true });
    r.presence(true, SEC);
    await r.clock.advance(2 * MIN);
    r.presence(false, SEC);
    assert.equal(r.service.findings().filter((finding) => finding.kind === "away-summary").length, 0);
    assert.equal(r.audit("back")[0]?.data["awayMs"], 2 * MIN - SEC);
  });

  it("counts the commands the order ran during the absence", async () => {
    const r = serviceRig();
    r.service.setSettings({ watch: true });
    r.presence(true, SEC);
    // The keeper writes `order-rung` records to the audit; the service counts the ones that ran.
    const internal = r.service as unknown as { audit: { append(kind: string, data: Record<string, unknown>): unknown } };
    await r.clock.advance(MIN);
    internal.audit.append("order-rung", { status: "ran", rung: 1 });
    internal.audit.append("order-rung", { status: "would-run", rung: 1 });
    internal.audit.append("order-rung", { status: "unavailable", rung: 2 });
    internal.audit.append("order-rung", { status: "ran", rung: 1 });
    await r.clock.advance(30 * MIN);
    r.presence(false, SEC);
    assert.equal(r.audit("back")[0]?.data["reconnects"], 2);
  });

  it("goes on with an absence after a restart, and says nothing about one it was told to forget", async () => {
    const dir = temp();
    const clock = new FakeClock();
    const first = serviceRig({ dir, clock });
    first.service.setSettings({ watch: true });
    first.presence(true, SEC);
    first.service.close();
    const second = serviceRig({ dir, clock });
    second.service.start();
    assert.equal(second.service.status().presence.state, "away", "the absence is remembered");
    await clock.advance(HOUR);
    second.presence(false, SEC);
    const summary = second.service.findings().find((finding) => finding.kind === "away-summary");
    assert.match(summary?.title ?? "", /^While you were away \(1 h\)$/);
    // Watch switched off during an absence: nobody saw the rest of it.
    second.presence(true, SEC);
    second.service.setSettings({ watch: false });
    assert.equal(second.audit("away-forgotten").length, 1);
    second.service.setSettings({ watch: true });
    await clock.advance(HOUR);
    second.presence(false, SEC);
    assert.equal(second.service.findings().filter((finding) => finding.kind === "away-summary").length, 1, "still only the first");
    second.service.close();
  });

  it("takes a sleep as the start of an absence", async () => {
    const r = serviceRig();
    r.service.setSettings({ watch: true });
    r.send(power("sleep", r.clock.t));
    assert.equal(r.service.status().presence.reason, "sleep");
    await r.clock.advance(3 * HOUR);
    r.send(power("resume", r.clock.t));
    assert.equal(r.service.status().presence.state, "away", "a wake is not the person");
    r.presence(false, SEC);
    assert.equal(r.service.status().presence.state, "here");
    assert.match(r.service.findings().find((finding) => finding.kind === "away-summary")?.title ?? "", /^While you were away \(3 h\)$/);
  });

  it("ignores a reading stamped far in the future", () => {
    const r = serviceRig();
    r.service.setSettings({ watch: true });
    r.collector.hooks?.presence?.(sample(r.clock.t + HOUR, true, 0));
    assert.equal(r.service.status().presence.state, "unknown");
  });
});
