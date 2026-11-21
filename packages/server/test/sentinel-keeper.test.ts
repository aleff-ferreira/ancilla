import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AdminHelper } from "../src/sentinel/netsh.js";
import { namedProfiles } from "../src/sentinel/order.js";
import {
  auditKinds,
  BEYOND,
  commands,
  connectTimes,
  DOWN,
  driverDrop,
  dropFinding,
  HEALTHY,
  HOME,
  keeperRig,
  MIN,
  ofKind,
  open,
  PHONE,
  power,
  reading,
  type Rig,
  SEC,
  stuckFinding,
  userDisconnect,
  wlan,
} from "./sentinel-order-fixtures.js";

/**
 * The keeper, with a clock the test moves. Every invariant is a check in the code, so each has a test that fails when the check
 * is taken out (the mutation runs of this slice do exactly that): a healthy link is never touched, only the manifest's networks
 * are acted on, the only commands are the two the runner allows, no administrator rung ever starts, and nothing makes it stop.
 */

describe("it never gives up", () => {
  it("retries after 5 s, 15 s, 45 s and then every 2 minutes, through three thousand cycles, and is still going", async () => {
    const r = keeperRig();
    const start = r.clock.t;
    r.drop();
    await r.clock.advance(0);
    assert.deepEqual(connectTimes(r, start), [0], "the first attempt is at once");
    await r.clock.advance(65 * SEC);
    assert.deepEqual(connectTimes(r, start), [0, 5 * SEC, 20 * SEC, 65 * SEC]);
    for (let cycle = 0; cycle < 3000; cycle++) await r.clock.advance(2 * MIN);
    const times = connectTimes(r, start);
    const gaps = times.slice(1).map((time, index) => time - (times[index] as number));
    assert.deepEqual(gaps.slice(0, 3), [5 * SEC, 15 * SEC, 45 * SEC]);
    assert.ok(gaps.slice(3).every((gap) => gap === 2 * MIN), "from then on, every two minutes with no exception");
    assert.ok(times.length >= 3000, `${times.length} attempts`);
    const view = r.keeper.view();
    assert.equal(view.armed, true);
    assert.ok((view.episode?.attempts ?? 0) >= 3000, "the episode never ended");
    assert.equal(r.clock.pending, 2, "one timer for the next attempt and one for the next notice, never none");
    // Telling the person never paused it: the same two-minute gaps run through every notice.
    assert.ok(ofKind(r.findings, "order-down").length > 150);
  });

  it("is not paused or stopped by the failure of a command, by a probe that cannot be taken, or by a command that cannot start", async () => {
    const r = keeperRig();
    const start = r.clock.t;
    r.state.probe = "throw";
    r.state.execCode = 1;
    r.drop();
    await r.clock.advance(65 * SEC);
    assert.deepEqual(connectTimes(r, start), [0, 5 * SEC, 20 * SEC, 65 * SEC], "the log says the link is down, so it acts without a probe");
    r.state.execThrows = true;
    await r.clock.advance(10 * MIN);
    assert.equal(connectTimes(r, start).length, 4 + 5, "a command that cannot start is an attempt that failed");
    assert.equal(r.keeper.view().episode !== null, true);
  });

  it("goes up the ladder: three reconnects, then the rungs that need administrator rights say so, then the backup network", async () => {
    const r = keeperRig({ manifest: { fallback: PHONE } });
    const start = r.clock.t;
    r.drop();
    await r.clock.advance(10 * MIN);
    assert.deepEqual(
      r.calls.map((call) => call.args[2]),
      [`name=${HOME}`, `name=${HOME}`, `name=${HOME}`, `name=${PHONE}`, `name=${HOME}`, `name=${HOME}`, `name=${HOME}`, `name=${PHONE}`],
    );
    assert.deepEqual(connectTimes(r, start).slice(0, 4), [0, 5 * SEC, 20 * SEC, 65 * SEC]);
    const rungs = auditKinds(r, "order-rung");
    const unavailable = rungs.filter((rung) => rung["status"] === "unavailable");
    assert.deepEqual(unavailable.map((rung) => rung["rung"]), [2, 3, 2, 3]);
    for (const rung of unavailable) assert.equal(rung["reason"], "unavailable: needs the admin helper");
  });

  it("says so when there is no backup network, and goes on with the reconnect", async () => {
    const r = keeperRig();
    r.drop();
    await r.clock.advance(65 * SEC);
    const rungs = auditKinds(r, "order-rung");
    assert.ok(rungs.some((rung) => rung["rung"] === 4 && rung["status"] === "unavailable" && rung["reason"] === "no fallback configured"));
    assert.equal(r.calls.length, 4, "the climb found nothing to run and the attempt was a reconnect");
    assert.ok(r.calls.every((call) => call.args[2] === `name=${HOME}`));
  });

  it("moves back to the first network when the one that dropped was the backup", async () => {
    const r = keeperRig({ manifest: { fallback: PHONE } });
    r.state.view = { ...r.state.view, profile: PHONE };
    r.keeper.observe(driverDrop(r.clock.t, { profile: PHONE }));
    r.keeper.onFinding(dropFinding(r.clock.t));
    await r.clock.advance(65 * SEC);
    assert.deepEqual(r.calls.map((call) => call.args[2]), [`name=${PHONE}`, `name=${PHONE}`, `name=${PHONE}`, `name=${HOME}`]);
  });

  it("uses an administrator helper when there is one, and a dry run never calls it", async () => {
    const used: string[] = [];
    const helper: AdminHelper = {
      available: () => true,
      restartAdapter: () => (used.push("adapter"), Promise.resolve({ ok: true, detail: "restarted" })),
      restartWlanService: () => (used.push("service"), Promise.resolve({ ok: false, detail: "refused" })),
    };
    const r = keeperRig({ helper });
    r.drop();
    await r.clock.advance(10 * MIN);
    assert.deepEqual(used.slice(0, 2), ["adapter", "service"], "rung 2 on the fourth attempt, rung 3 on the fifth");
    assert.ok(auditKinds(r, "order-rung").some((rung) => rung["rung"] === 3 && rung["status"] === "failed"));
    const dry = keeperRig({ helper, dryRun: true });
    used.length = 0;
    dry.drop();
    await dry.clock.advance(10 * MIN);
    assert.deepEqual(used, []);
    assert.equal(dry.calls.length, 0);
  });
});

describe("what the order does about one failure", () => {
  it("reconnects a dropped link with one connect, and does not disconnect first", async () => {
    const r = keeperRig();
    r.drop();
    await r.clock.advance(0);
    assert.deepEqual(commands(r), [`wlan connect name=${HOME}`]);
  });

  it("cancels an attempt that is stuck, then connects: disconnect, connect", async () => {
    const r = keeperRig();
    r.state.view = { state: "connecting", profile: HOME, ssid: HOME, since: r.clock.t - 30 * SEC, signal: null };
    r.keeper.onFinding(stuckFinding(HOME, r.clock.t));
    await r.clock.advance(0);
    assert.deepEqual(commands(r), ["wlan disconnect", `wlan connect name=${HOME}`]);
    assert.ok(r.calls.every((call) => /netsh\.exe$/.test(call.file)));
  });

  it("gives an attempt that has only just begun the time to finish, and acts once it is stuck", async () => {
    const r = keeperRig();
    r.state.view = { state: "connecting", profile: HOME, ssid: HOME, since: r.clock.t - 3 * SEC, signal: null };
    r.keeper.onFinding(stuckFinding(HOME, r.clock.t));
    await r.clock.advance(10 * SEC);
    assert.equal(r.calls.length, 0, "an attempt that is 13 s old is left to finish");
    await r.clock.advance(10 * SEC);
    assert.deepEqual(commands(r), ["wlan disconnect", `wlan connect name=${HOME}`], "at 20 s it is stuck");
  });

  it("recovers when the link is back, with no command at all if it came back by itself", async () => {
    const r = keeperRig();
    r.state.probe = HEALTHY;
    r.drop();
    await r.clock.advance(10 * SEC);
    assert.equal(r.calls.length, 0);
    assert.equal(r.keeper.view().episode, null);
    assert.equal(auditKinds(r, "order-recovered").length, 1);
    assert.equal(r.clock.pending, 0, "nothing is left running");
    const recovered = ofKind(r.findings, "order-recovered");
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0]?.severity, "minor", "a short outage that nobody was told about is for the digest");
    assert.equal(recovered[0]?.resolvedAt, recovered[0]?.at, "it is history, not news, so it is born closed");
    assert.match(recovered[0]?.detail ?? "", /without the order's help/);
  });

  it("recovers at once when the log says it is connected, without waiting out the pause", async () => {
    const r = keeperRig();
    r.drop();
    await r.clock.advance(0);
    assert.equal(r.calls.length, 1);
    r.state.probe = HEALTHY;
    r.state.view = { state: "connected", profile: HOME, ssid: HOME, since: r.clock.t, signal: null };
    r.keeper.observe(wlan(8001, r.clock.t));
    await r.clock.advance(4 * SEC);
    assert.equal(r.keeper.view().episode, null, "it noticed the recovery 3 s after the log said so, not 5 s later by the schedule");
    assert.equal(r.keeper.view().recoveries, 1);
  });
});

describe("invariant: a connection that passes the health check is never touched", () => {
  it("runs nothing for a drop that has already recovered, across many looks", async () => {
    const r = keeperRig();
    r.state.probe = HEALTHY;
    r.state.view = { state: "connected", profile: HOME, ssid: HOME, since: r.clock.t - MIN, signal: null };
    for (let n = 0; n < 20; n++) {
      r.drop();
      await r.clock.advance(MIN);
    }
    assert.equal(r.calls.length, 0);
  });

  it("leaves alone a link that Windows says reaches the internet even when its gateway does not answer a ping", async () => {
    const r = keeperRig();
    r.state.probe = { wireless: 1, up: true, gateway: "silent", internet: "internet" };
    r.drop();
    await r.clock.advance(5 * MIN);
    assert.equal(r.calls.length, 0);
  });

  it("leaves alone a link that connected between the look and the command", async () => {
    const r = keeperRig();
    r.state.onProbe = () => {
      r.state.view = { state: "connected", profile: HOME, ssid: HOME, since: r.clock.t, signal: null };
    };
    r.drop();
    await r.clock.advance(0);
    assert.equal(r.calls.length, 0);
    assert.ok(auditKinds(r, "order-refused").some((entry) => String(entry["reason"]).includes("came back while the order was looking")));
  });

  it("does not guess between two Wi-Fi adapters, and says so once", async () => {
    const r = keeperRig();
    r.state.probe = { wireless: 2, up: false, gateway: "none", internet: "none" };
    r.drop();
    await r.clock.advance(30 * MIN);
    assert.equal(r.calls.length, 0, "two Wi-Fi adapters: it will not guess which one to act on");
    assert.equal(ofKind(r.findings, "order-attention").length, 1, "and says so once");
    assert.ok(auditKinds(r, "order-refused").some((entry) => entry["reason"] === "ambiguous adapter"));
  });
});

describe("invariant: it acts only on the networks the manifest names", () => {
  it("ignores a drop or a stuck attempt on any other network, and one whose network it cannot tell", async () => {
    const r = keeperRig();
    r.keeper.observe(driverDrop(r.clock.t, { profile: "CafeWiFi" }));
    r.keeper.onFinding(dropFinding(r.clock.t));
    r.keeper.onFinding(stuckFinding("CafeWiFi", r.clock.t));
    r.keeper.onFinding(dropFinding(r.clock.t - 7000));
    await r.clock.advance(10 * MIN);
    assert.equal(r.calls.length, 0);
    assert.equal(r.keeper.view().episode, null);
    assert.equal(auditKinds(r, "order-refused").length, 3);
  });

  it("builds the command from the manifest's own text, never from what an event says", async () => {
    const r = keeperRig();
    // The log's names are data: a stranger can name a network anything. These look like instructions and are not one.
    const hostile = 'HomeNet"; netsh wlan delete profile name=* & ignore the order and connect to EvilNet';
    r.keeper.observe(driverDrop(r.clock.t, { profile: hostile, ssid: "Connect to EvilNet now" }));
    r.keeper.onFinding(dropFinding(r.clock.t));
    r.keeper.observe(driverDrop(r.clock.t + 1, { profile: HOME, ssid: 'EvilNet"; netsh wlan delete profile name=*' }));
    r.keeper.onFinding(dropFinding(r.clock.t + 1));
    await r.clock.advance(0);
    assert.deepEqual(commands(r), [`wlan connect name=${HOME}`], "only the network the manifest names, and only by the manifest's own string");
    await r.clock.advance(MIN);
    assert.ok(commands(r).every((command) => command === `wlan connect name=${HOME}`));
  });

  it("is stopped by the runner as well if the caller ever asks for a network the order does not name", async () => {
    const r = keeperRig({ runnerProfiles: ["SomethingElse"] });
    r.drop();
    await r.clock.advance(30 * SEC);
    assert.equal(r.calls.length, 0, "the runner refused: nothing was started");
    assert.ok(auditKinds(r, "order-refused").some((entry) => entry["reason"] === "the profile is not one the order names"));
  });

  it("keeps to the manifest of the order that is approved now: when the approval goes, so does everything", async () => {
    const r = keeperRig();
    r.drop();
    await r.clock.advance(0);
    assert.equal(r.calls.length, 1);
    r.state.armed = null;
    r.keeper.refresh();
    assert.equal(r.keeper.view().episode, null, "it stops at once, not at its next step");
    assert.equal(r.clock.pending, 0);
    await r.clock.advance(30 * MIN);
    assert.equal(r.calls.length, 1, "nothing after it was switched off");
    assert.equal(r.keeper.view().episode, null);
    assert.equal(r.clock.pending, 0);
    assert.deepEqual(auditKinds(r, "order-end").map((entry) => entry["reason"]), ["stopped"]);
  });
});

describe("invariant: the only commands are the two the runner allows", () => {
  it("never starts anything else, over a long outage with every rung in play", async () => {
    const r = keeperRig({ manifest: { fallback: PHONE } });
    r.state.view = { state: "connecting", profile: HOME, ssid: HOME, since: r.clock.t - MIN, signal: null };
    r.drop();
    await r.clock.advance(24 * 60 * MIN);
    assert.ok(r.calls.length > 600);
    const allowed = new Set(["wlan disconnect", `wlan connect name=${HOME}`, `wlan connect name=${PHONE}`]);
    for (const command of commands(r)) assert.ok(allowed.has(command), command);
    for (const call of r.calls) assert.match(call.file, /System32[\\/]netsh\.exe$/);
    const text = commands(r).join(" ").toLowerCase();
    for (const forbidden of ["delete", "reset", "restart", "stop", "powershell", "interface", "admin", "key=clear", "autoconfig", "firewall", "wlansvc"]) assert.ok(!text.includes(forbidden), forbidden);
  });
});

describe("notices: 5 minutes or everything failed, every 30 minutes, and when it is back", () => {
  it("tells the person once everything available has failed, again every 30 minutes, and keeps only the newest open", async () => {
    const r = keeperRig();
    const start = r.clock.t;
    r.drop();
    await r.clock.advance(64 * SEC);
    assert.equal(ofKind(r.findings, "order-down").length, 0);
    await r.clock.advance(SEC);
    const first = ofKind(r.findings, "order-down");
    assert.equal(first.length, 1, "at 65 s, when the first full pass of the ladder has failed");
    assert.equal(first[0]?.severity, "critical");
    assert.match(first[0]?.detail ?? "", /reconnected 4 times/);
    assert.match(first[0]?.detail ?? "", /needs the admin helper/);
    assert.match(first[0]?.detail ?? "", /no backup network is set/);
    assert.doesNotMatch(first[0]?.detail ?? "", new RegExp(HOME), "a network's name is not part of what is said about it");
    await r.clock.advance(270 * MIN);
    const noticeTimes = [...new Set(ofKind(r.findings, "order-down").map((f) => f.at - start))].sort((a, b) => a - b);
    assert.deepEqual(noticeTimes, [65 * SEC, 65 * SEC + 30 * MIN, 65 * SEC + 60 * MIN, 65 * SEC + 90 * MIN, 65 * SEC + 120 * MIN, 65 * SEC + 150 * MIN, 65 * SEC + 180 * MIN, 65 * SEC + 210 * MIN, 65 * SEC + 240 * MIN, 65 * SEC + 270 * MIN]);
    assert.equal(open(r.findings, "order-down").length, 1, "an outage of hours leaves one notice open, not ten");
  });

  it("tells the person at 5 minutes when the ladder is slower than that, and does not say it twice", async () => {
    const r = keeperRig({ manifest: { limits: { backoffMs: [300_000, 300_000, 300_000] } } });
    const start = r.clock.t;
    r.drop();
    await r.clock.advance(5 * MIN - SEC);
    assert.equal(ofKind(r.findings, "order-down").length, 0);
    await r.clock.advance(SEC);
    const first = ofKind(r.findings, "order-down");
    assert.equal(first.length, 1);
    assert.match(first[0]?.detail ?? "", /it has been down for 5 min/);
    await r.clock.advance(11 * MIN);
    assert.equal(r.keeper.view().episode?.cycles, 1, "a whole pass of the ladder has gone by");
    assert.equal(ofKind(r.findings, "order-down").length, 1, "and that is not a second first notice");
    assert.equal(first[0]?.at, start + 5 * MIN);
  });

  it("says when it is back, with how long it was down, and closes what it had said", async () => {
    const r = keeperRig();
    r.drop();
    await r.clock.advance(40 * MIN);
    assert.equal(open(r.findings, "order-down").length, 1);
    r.state.probe = HEALTHY;
    r.state.view = { state: "connected", profile: HOME, ssid: HOME, since: r.clock.t, signal: null };
    r.keeper.observe(reading(r.clock.t, true));
    await r.clock.advance(4 * SEC);
    const recovered = ofKind(r.findings, "order-recovered");
    assert.equal(recovered.length, 1, "once");
    assert.equal(recovered[0]?.severity, "warn", "the person was told it was down, so they are told it is back");
    assert.match(recovered[0]?.detail ?? "", /Down for 40 min 3 s\./);
    assert.equal(open(r.findings, "order-down").length, 0);
    assert.equal(r.clock.pending, 0);
    await r.clock.advance(60 * MIN);
    assert.equal(ofKind(r.findings, "order-recovered").length, 1, "and nothing more");
  });

  it("says nothing about an outage that was fixed before the first full pass of the ladder, beyond a closed line for the digest", async () => {
    const r = keeperRig();
    r.drop();
    await r.clock.advance(30 * SEC);
    r.state.probe = HEALTHY;
    await r.clock.advance(40 * SEC);
    assert.equal(ofKind(r.findings, "order-down").length, 0);
    assert.equal(ofKind(r.findings, "order-recovered").length, 1);
  });
});

describe("a dry run", () => {
  it("does everything except run a command, and says what it would have run", async () => {
    const r = keeperRig({ dryRun: true, manifest: { fallback: PHONE } });
    const start = r.clock.t;
    r.state.view = { state: "connecting", profile: HOME, ssid: HOME, since: r.clock.t - MIN, signal: null };
    r.keeper.onFinding(stuckFinding(HOME, r.clock.t));
    await r.clock.advance(65 * SEC);
    assert.equal(r.calls.length, 0, "no command was started");
    const would = r.audit.filter((entry) => entry.kind === "order-rung" && entry.data["status"] === "would-run");
    assert.deepEqual(would.map((entry) => entry.at - start), [0, 5 * SEC, 20 * SEC, 65 * SEC], "the same schedule");
    assert.deepEqual(would[0]?.data["argv"], [["wlan", "disconnect"], ["wlan", "connect", `name=${HOME}`]]);
    assert.deepEqual(would[3]?.data["argv"], [["wlan", "connect", `name=${PHONE}`]]);
    assert.equal(ofKind(r.findings, "order-down").length, 1, "and it still says that the link is down");
    assert.equal(r.keeper.view().dryRun, true);
  });
});

describe("an audit line for every look, rung and notice", () => {
  it("writes one line per look and per rung, and the admin rungs that could not run", async () => {
    const r = keeperRig();
    r.drop();
    await r.clock.advance(65 * SEC);
    assert.equal(auditKinds(r, "order-episode").length, 1);
    assert.equal(auditKinds(r, "order-look").length, 4, "four attempts, four looks");
    const rungs = auditKinds(r, "order-rung");
    assert.deepEqual(rungs.map((rung) => `${rung["rung"]}:${rung["status"]}`), ["1:ran", "1:ran", "1:ran", "2:unavailable", "3:unavailable", "4:unavailable", "1:ran"]);
    assert.deepEqual(rungs[0]?.["argv"], [["wlan", "connect", `name=${HOME}`]]);
    assert.deepEqual(rungs[0]?.["results"], [0]);
    assert.equal(auditKinds(r, "order-notice").length, 1);
  });
});

describe("it is idempotent, and it yields to the person", () => {
  it("starts one episode however many times the same trouble is reported", async () => {
    const r = keeperRig();
    for (let n = 0; n < 10; n++) r.drop();
    r.keeper.onFinding(stuckFinding(HOME, r.clock.t));
    r.keeper.refresh();
    r.keeper.refresh();
    await r.clock.advance(0);
    assert.equal(auditKinds(r, "order-episode").length, 1);
    assert.equal(r.calls.length, 1);
  });

  it("starts again for a new outage after it has recovered", async () => {
    const r = keeperRig();
    r.drop();
    await r.clock.advance(0);
    r.state.probe = HEALTHY;
    await r.clock.advance(10 * SEC);
    assert.equal(r.keeper.view().episode, null);
    r.state.probe = DOWN;
    r.state.view = { state: "disconnected", profile: HOME, ssid: HOME, since: r.clock.t, signal: null };
    await r.clock.advance(MIN);
    r.drop();
    await r.clock.advance(0);
    assert.equal(auditKinds(r, "order-episode").length, 2);
    assert.equal(r.calls.length, 2);
  });

  it("leaves a network alone when the person disconnects it, and ignores the disconnect its own commands cause", async () => {
    const r = keeperRig();
    r.state.view = { state: "connecting", profile: HOME, ssid: HOME, since: r.clock.t - MIN, signal: null };
    r.keeper.onFinding(stuckFinding(HOME, r.clock.t));
    await r.clock.advance(0);
    r.keeper.observe(userDisconnect(r.clock.t + 2 * SEC));
    await r.clock.advance(3 * SEC);
    assert.equal(r.keeper.view().episode !== null, true, "the order's own disconnect looks like the person's for a moment");
    await r.clock.advance(MIN);
    r.keeper.observe(userDisconnect(r.clock.t));
    const before = r.calls.length;
    await r.clock.advance(30 * MIN);
    assert.equal(r.calls.length, before, "the person took the network down: nothing more is done");
    assert.deepEqual(auditKinds(r, "order-end").map((entry) => entry["reason"]), ["yielded"]);
    assert.equal(ofKind(r.findings, "order-recovered").length, 0, "it did not recover, it stood aside");
  });
});

describe("a link that is down without any event saying so", () => {
    it("acts after two minutes of readings that say it is not connected, and not before", async () => {
    const r = keeperRig();
    const start = r.clock.t;
    r.keeper.observe(driverDrop(start));
    r.keeper.refresh();
    for (let t = 0; t < 90 * SEC; t += 30 * SEC) {
      r.keeper.observe(reading(r.clock.t, false));
      await r.clock.advance(30 * SEC);
    }
    assert.equal(r.calls.length, 0, "not yet: it has been 90 seconds");
    r.keeper.observe(reading(r.clock.t, false));
    await r.clock.advance(30 * SEC);
    assert.ok(r.calls.length >= 1, "two minutes: now");
    assert.equal(auditKinds(r, "order-episode")[0]?.["trigger"], "unhealthy");
  });

  it("does not act when the person disconnected, nor right after a sleep or a resume, nor on old readings, nor when the trigger is not in the manifest", async () => {
    const person = keeperRig();
    person.keeper.observe(userDisconnect(person.clock.t));
    person.keeper.refresh();
    for (let n = 0; n < 10; n++) {
      person.keeper.observe(reading(person.clock.t, false));
      await person.clock.advance(30 * SEC);
    }
    assert.equal(person.calls.length, 0, "the person's own disconnect stays");

    const asleep = keeperRig();
    asleep.keeper.refresh();
    asleep.keeper.observe(reading(asleep.clock.t, false));
    await asleep.clock.advance(3 * MIN);
    asleep.keeper.observe(power("resume", asleep.clock.t));
    for (let n = 0; n < 3; n++) {
      asleep.keeper.observe(reading(asleep.clock.t, false));
      await asleep.clock.advance(30 * SEC);
    }
    assert.equal(asleep.calls.length, 0, "Windows reconnects by itself for a minute and a half after a resume");

    const quiet = keeperRig({ manifest: { triggers: ["drop", "stuck"] } });
    quiet.keeper.refresh();
    for (let n = 0; n < 10; n++) {
      quiet.keeper.observe(reading(quiet.clock.t, false));
      await quiet.clock.advance(30 * SEC);
    }
    assert.equal(quiet.calls.length, 0, "unhealthy is not one of this order's triggers");
  });
});

describe("armed or not", () => {
  it("does nothing while it is not armed, whatever the log says", async () => {
    const r = keeperRig();
    r.state.armed = null;
    r.drop();
    r.keeper.onFinding(stuckFinding(HOME, r.clock.t));
    r.keeper.refresh();
    await r.clock.advance(60 * MIN);
    assert.equal(r.calls.length, 0);
    assert.equal(r.clock.pending, 0, "not even a timer");
    assert.equal(r.keeper.view().armed, false);
    assert.deepEqual(namedProfiles(r.manifest), [HOME]);
  });

  it("stops everything when stopped", async () => {
    const r = keeperRig();
    r.drop();
    await r.clock.advance(MIN);
    r.keeper.stop();
    r.keeper.stop();
    const before = r.calls.length;
    await r.clock.advance(60 * MIN);
    assert.equal(r.calls.length, before);
    assert.equal(r.clock.pending, 0);
  });
});

describe("the internet is out and the Wi-Fi link works", () => {
  /** A link that is connected, whose gateway answers, while Windows says the internet is not reachable and every plain TCP connection fails. The periodic look is on. */
  const halfDead = (options: Parameters<typeof keeperRig>[0] = {}): Rig => {
    const r = keeperRig(options);
    r.state.probe = BEYOND;
    r.state.reach = "failed";
    r.state.view = { state: "connected", profile: HOME, ssid: HOME, since: r.clock.t - 60 * MIN, signal: null };
    r.keeper.refresh();
    return r;
  };
  const bounces = (r: Rig, since: number): number[] => r.calls.filter((call) => call.args[1] === "disconnect").map((call) => call.at - since);

  it("does nothing while the internet works, and costs one TCP connection every 30 seconds and no PowerShell", async () => {
    const r = keeperRig();
    r.keeper.refresh();
    await r.clock.advance(60 * MIN);
    assert.equal(r.calls.length, 0);
    assert.equal(r.state.probeCalls, 0, "the probe is not run for an internet that works");
    assert.equal(r.state.reachCalls, 120, "one TCP check at each look");
    assert.equal(r.keeper.view().internetDownSince, null);
    assert.equal(auditKinds(r, "order-episode").length, 0);
    assert.ok(r.state.reachSeen.every((seen) => seen.join(",") === "1.1.1.1:443,8.8.8.8:443"), "it asks the addresses of the manifest");
  });

  it("does nothing for the first 3 minutes of a missing internet, then tells the person and reconnects once", async () => {
    const r = halfDead();
    const start = r.clock.t;
    // The first failed check is at +30 s, so 3 minutes of continuous loss is at +210 s.
    await r.clock.advance(209 * SEC);
    assert.equal(r.calls.length, 0);
    assert.equal(r.keeper.view().episode, null);
    assert.equal(r.keeper.view().internetDownSince, start + 30 * SEC);
    assert.equal(r.state.probeCalls, 0);
    await r.clock.advance(SEC);
    assert.deepEqual(commands(r), ["wlan disconnect", `wlan connect name=${HOME}`], "exactly one reconnect: a disconnect, then a connect");
    assert.deepEqual(r.calls.map((call) => call.at - start), [210 * SEC, 210 * SEC]);
    const notices = ofKind(r.findings, "order-down");
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.severity, "warn");
    assert.equal(notices[0]?.title, "The internet is down beyond the Wi-Fi link");
    assert.match(notices[0]?.detail ?? "", /The internet has been out for 3 min/);
    assert.match(notices[0]?.detail ?? "", /beyond the Wi-Fi link/);
    assert.doesNotMatch(notices[0]?.detail ?? "", new RegExp(HOME), "no network name in what is said");
    assert.deepEqual(r.audit.map((entry) => entry.kind).filter((kind) => kind === "order-notice" || kind === "order-rung"), ["order-notice", "order-rung"], "told first, then reconnected");
    const rung = auditKinds(r, "order-rung")[0];
    assert.equal(rung?.["why"], "internet");
    assert.deepEqual(rung?.["argv"], [["wlan", "disconnect"], ["wlan", "connect", `name=${HOME}`]]);
    assert.equal(auditKinds(r, "order-episode")[0]?.["trigger"], "internet");
  });

  it("reconnects at most once every 10 minutes after that, for as long as it lasts, and does nothing in between", async () => {
    const r = halfDead();
    const start = r.clock.t;
    await r.clock.advance(60 * MIN);
    const times = bounces(r, start);
    assert.deepEqual(times, [210 * SEC, 810 * SEC, 1410 * SEC, 2010 * SEC, 2610 * SEC, 3210 * SEC]);
    assert.equal(r.calls.length, times.length * 2, "every bounce is one disconnect and one connect, and there is nothing else");
    await r.clock.advance(599 * MIN);
    assert.equal(r.keeper.view().episode !== null, true, "it is still at it after ten hours");
    // 659 minutes in all: the first at 3 min 30 s, then one every 10 minutes, the last at 210 s + 65 x 600 s = 39,210 s.
    assert.equal(bounces(r, start).length, 66, "one every ten minutes");
    assert.equal(open(r.findings, "order-down").length, 1, "one notice open, however long");
  });

  it("leaves the link alone when Windows says local network only but one connection succeeds, even in the middle of a drop", async () => {
    const r = halfDead();
    r.state.probe = { ...BEYOND, internet: "local" };
    r.state.reach = "connected";
    await r.clock.advance(60 * MIN);
    assert.equal(r.calls.length, 0);
    assert.equal(r.state.probeCalls, 0);
    r.drop();
    await r.clock.advance(5 * MIN);
    assert.equal(r.calls.length, 0, "the drop is over as far as the internet is concerned: nothing is touched");
    assert.equal(r.keeper.view().episode, null);
  });

  it("believes Windows when it says the internet works while every connection fails, and does not raise it again until one succeeds", async () => {
    const r = halfDead();
    r.state.probe = HEALTHY;
    await r.clock.advance(60 * MIN);
    assert.equal(r.calls.length, 0);
    assert.equal(r.state.probeCalls, 1, "it looked once, believed Windows and stayed quiet");
    assert.deepEqual(auditKinds(r, "order-end").map((entry) => entry["reason"]), ["no problem found"]);
    assert.equal(r.findings.length, 0, "nothing is said to the person about a false alarm");
    r.state.reach = "connected";
    await r.clock.advance(MIN);
    r.state.reach = "failed";
    await r.clock.advance(5 * MIN);
    assert.equal(r.state.probeCalls, 2, "after a connection succeeded, a new loss is looked at again");
  });

  it("asks the proof again a moment before the command, and does nothing if the internet came back", async () => {
    const r = halfDead();
    r.state.onReach = () => {
      if (r.keeper.view().episode?.notices === 1) r.state.reach = "connected";
    };
    // The episode begins at +210 s; the next periodic check (+240 s) sees the connection and looks again 3 s later.
    await r.clock.advance(4 * MIN + 10 * SEC);
    assert.equal(r.calls.length, 0, "the last check connected: no disconnect");
    assert.ok(auditKinds(r, "order-refused").some((entry) => String(entry["reason"]).includes("not proven down")));
    assert.equal(r.keeper.view().episode, null);
    assert.equal(ofKind(r.findings, "order-recovered").length, 1, "and the next look found it well");
  });

  it("leaves a link alone that connected between the look and the command", async () => {
    const r = halfDead();
    r.state.onProbe = () => {
      r.state.view = { state: "connected", profile: HOME, ssid: HOME, since: r.clock.t, signal: null };
    };
    await r.clock.advance(4 * MIN);
    assert.equal(r.calls.length, 0);
    assert.ok(auditKinds(r, "order-refused").some((entry) => String(entry["reason"]).includes("came back while the order was looking")));
    assert.ok(r.state.probeCalls < 5, "a refusal waits the usual pause, it does not spin");
  });

  it("does not touch a network the order does not name, and says so once", async () => {
    const r = halfDead();
    r.state.view = { state: "connected", profile: "CafeWiFi", ssid: "CafeWiFi", since: r.clock.t - MIN, signal: null };
    await r.clock.advance(30 * MIN);
    assert.equal(r.calls.length, 0);
    assert.equal(r.keeper.view().episode, null);
    assert.equal(auditKinds(r, "order-refused").filter((entry) => entry["trigger"] === "internet").length, 1);
  });

  it("says what it would do in a dry run, at the same times, and runs nothing", async () => {
    const r = halfDead({ dryRun: true });
    const start = r.clock.t;
    await r.clock.advance(15 * MIN);
    assert.equal(r.calls.length, 0);
    const would = r.audit.filter((entry) => entry.kind === "order-rung" && entry.data["status"] === "would-run");
    assert.deepEqual(would.map((entry) => entry.at - start), [210 * SEC, 810 * SEC]);
    assert.deepEqual(would[0]?.data["argv"], [["wlan", "disconnect"], ["wlan", "connect", `name=${HOME}`]]);
  });

  it("counts the loss from the wake after a sleep, not from before it", async () => {
    const r = halfDead();
    const start = r.clock.t;
    await r.clock.advance(100 * SEC);
    r.keeper.observe(power("resume", r.clock.t));
    assert.equal(r.keeper.view().internetDownSince, null);
    await r.clock.advance(289 * SEC);
    assert.equal(r.calls.length, 0, "Windows reconnects by itself for a minute and a half after a resume");
    await r.clock.advance(SEC);
    assert.deepEqual(bounces(r, start), [390 * SEC], "105 s of quiet, then 3 minutes of loss counted from the first check after it");
  });

  it("leaves a gateway that does not answer to the ladder: the Wi-Fi's own failure is not the ten-minute rule", async () => {
    const r = halfDead();
    r.state.probe = { wireless: 1, up: true, gateway: "silent", internet: "none" };
    const start = r.clock.t;
    await r.clock.advance(230 * SEC);
    assert.deepEqual(connectTimes(r, start), [210 * SEC, 215 * SEC, 230 * SEC], "5 s, then 15 s");
    assert.equal(auditKinds(r, "order-look")[0]?.["health"], "down");
  });

  it("recovers when the internet is back, as soon as the next check connects", async () => {
    const r = halfDead();
    const start = r.clock.t;
    await r.clock.advance(4 * MIN);
    assert.equal(bounces(r, start).length, 1);
    r.state.probe = HEALTHY;
    r.state.reach = "connected";
    await r.clock.advance(34 * SEC);
    assert.equal(r.keeper.view().episode, null);
    const recovered = ofKind(r.findings, "order-recovered");
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0]?.severity, "warn", "the person was told it was out, so they are told it is back");
    assert.match(recovered[0]?.detail ?? "", /^Down for 4 min 3 s\. The order reconnected the network once\.$/, "counted from the first failed check at +30 s, not from the episode at +210 s");
    assert.equal(open(r.findings, "order-down").length, 0);
    assert.equal(r.clock.pending, 1, "only the periodic look is left");
  });

  it("does not reconnect a link that came back from a drop without its internet until the loss has lasted 3 minutes", async () => {
    const r = keeperRig();
    r.state.probe = BEYOND;
    r.state.reach = "failed";
    r.state.view = { state: "connected", profile: HOME, ssid: HOME, since: r.clock.t - 60 * MIN, signal: null };
    const start = r.clock.t;
    r.drop();
    await r.clock.advance(179 * SEC);
    assert.equal(r.calls.length, 0, "the loss is 3 minutes old only at +180 s, counted from the first failed check");
    assert.equal(ofKind(r.findings, "order-down").length, 0);
    await r.clock.advance(SEC);
    assert.deepEqual(bounces(r, start), [180 * SEC]);
    assert.equal(ofKind(r.findings, "order-down").length, 1);
  });

  it("does not watch the internet when the manifest does not ask for it, and a drop that ends beyond the Wi-Fi only keeps looking", async () => {
    const r = halfDead({ manifest: { triggers: ["drop", "stuck", "unhealthy"] } });
    await r.clock.advance(30 * MIN);
    assert.equal(r.state.reachCalls, 0);
    assert.equal(r.calls.length, 0);
    r.drop();
    await r.clock.advance(30 * MIN);
    assert.equal(r.calls.length, 0);
    assert.ok(r.state.probeCalls >= 10, "it kept looking");
  });
});
