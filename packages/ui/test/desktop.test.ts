import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  approvalState,
  commandLines,
  desktopRequests,
  digestLine,
  isEdited,
  limitLines,
  manifestRequest,
  missingForArmed,
  networkChoices,
  nextDigestAt,
  routeDesktop,
  spokenMs,
  standaloneLine,
  startingPick,
  switchesReads,
} from "../src/model/desktop.js";
import type { DesktopSeverity } from "../src/types.js";
import { finding, manifest, noOrder, order, settings, standalone } from "./desktop-fixtures.js";

/**
 * Desktop mode, as the screens read it: the words of the order, which networks the card offers and what it sends, what is still
 * missing before the order may act, which of the Sentinel's findings are news and how loudly they are told.
 */

describe("the words of the order card", () => {
  it("says a length of time the way a person does", () => {
    assert.equal(spokenMs(20_000), "20 s");
    assert.equal(spokenMs(120_000), "2 min");
    assert.equal(spokenMs(130_000), "2 min 10 s");
    assert.equal(spokenMs(3_600_000), "1 h");
    assert.equal(spokenMs(5_400_000), "1 h 30 min");
  });

  it("lists exactly the two commands the order runs, for each network it names and the backup, and nothing else", () => {
    assert.deepEqual(commandLines(manifest()), ['netsh wlan connect name="Example Home"', "netsh wlan disconnect"]);
    assert.deepEqual(commandLines(manifest({ profiles: ["Example Home", "Example Office"], fallback: "Example Phone" })), [
      'netsh wlan connect name="Example Home"',
      'netsh wlan connect name="Example Office"',
      'netsh wlan connect name="Example Phone"',
      "netsh wlan disconnect",
    ]);
  });

  it("states the limits, and the check of the internet only when the order does it", () => {
    const lines = limitLines(manifest());
    assert.deepEqual(lines.map((line) => line.label), ["A stuck attempt", "Retries", "Tells you", "Only the internet is out"]);
    assert.match(lines[1]?.text ?? "", /After 5 s, 15 s, 45 s, then every 2 min, for as long as it takes\. There is no last attempt\./);
    assert.match(lines[3]?.text ?? "", /1\.1\.1\.1:443 and 8\.8\.8\.8:443/);
    assert.equal(limitLines(manifest({ triggers: ["drop"] })).length, 3);
  });
});

describe("which networks the card offers, and what it sends", () => {
  const profiles = { connected: "Example Home", known: [{ name: "Example Phone", lastSeen: 3 }, { name: "Example Home", lastSeen: 2 }, { name: "Example Cafe", lastSeen: 1 }] };

  it("lists the connected one first, then the ones the log mentions, then any the saved order names, each once", () => {
    const choices = networkChoices(profiles, order({ manifest: manifest({ profiles: ["Example Office"], fallback: "Example Phone" }) }), ["Typed Name"]);
    assert.deepEqual(choices.map((choice) => choice.name), ["Example Home", "Example Phone", "Example Cafe", "Example Office", "Typed Name"]);
    assert.deepEqual(choices.filter((choice) => choice.connected).map((choice) => choice.name), ["Example Home"]);
    assert.deepEqual(networkChoices(null, null), []);
  });

  it("starts from the saved order's networks, else from the one connected now, else from nothing", () => {
    assert.deepEqual(startingPick(profiles, order({ manifest: manifest({ profiles: ["Example Office", "Example Cafe"] }) })), ["Example Office", "Example Cafe"]);
    assert.deepEqual(startingPick(profiles, noOrder()), ["Example Home"]);
    assert.deepEqual(startingPick({ connected: null, known: profiles.known }, noOrder()), []);
    assert.deepEqual(startingPick(null, null), []);
  });

  it("saves the saved order with only the networks and the backup changed, so its limits and triggers are kept", () => {
    const saved = order({ manifest: manifest({ triggers: ["drop"], limits: { ...manifest().limits, stuckMs: 40_000 } }) });
    assert.deepEqual(manifestRequest(saved, ["Example Home", "Example Office"], "Example Phone"), { ...saved.manifest, profiles: ["Example Home", "Example Office"], fallback: "Example Phone" });
    // A first order sends only the choices: the server fills in everything else with its defaults.
    assert.deepEqual(manifestRequest(noOrder(), ["Example Home"], ""), { profiles: ["Example Home"], fallback: null });
    assert.equal((manifestRequest(noOrder(), ["Example Home"], "   ") as { fallback: unknown }).fallback, null, "an empty backup is no backup");
  });

  it("knows when the picks differ from the saved order, so that a changed order is never approved as the one that was read", () => {
    const saved = order();
    assert.equal(isEdited(saved, ["Example Home"], ""), false);
    assert.equal(isEdited(saved, ["Example Home", "Example Cafe"], ""), true);
    assert.equal(isEdited(saved, ["Example Cafe"], ""), true);
    assert.equal(isEdited(saved, ["Example Home"], "Example Phone"), true);
    assert.equal(isEdited(order({ manifest: manifest({ profiles: ["A", "B"] }) }), ["B", "A"], ""), false, "the same networks in another order are the same order");
    assert.equal(isEdited(noOrder(), ["Example Home"], ""), false, "nothing is saved yet, so there is nothing to differ from");
  });

  it("sends exactly what was shown: the pin on the card for the approval, the one setting for a switch, and the standalone call only when built for that switch", () => {
    const shown = order();
    assert.deepEqual(desktopRequests.approve(shown), { method: "POST", path: "/desktop/order/approve", body: { pin: shown.pin } });
    assert.deepEqual(desktopRequests.revoke(), { method: "DELETE", path: "/desktop/order/approval" });
    assert.deepEqual(desktopRequests.setting({ dryRun: true }), { method: "PATCH", path: "/desktop/settings", body: { dryRun: true } });
    assert.deepEqual(desktopRequests.setting({ watch: false }), { method: "PATCH", path: "/desktop/settings", body: { watch: false } });
    assert.deepEqual(desktopRequests.standalone(true), { method: "POST", path: "/desktop/standalone", body: { enable: true } });
    assert.deepEqual(desktopRequests.saveOrder(shown, ["Example Home"], ""), { method: "PUT", path: "/desktop/order", body: { ...shown.manifest, fallback: null } });
  });
});

describe("what stands between the person and an order that acts by itself", () => {
  it("is none, waiting or approved, from the order alone", () => {
    assert.equal(approvalState(null), "none");
    assert.equal(approvalState(noOrder()), "none");
    assert.equal(approvalState(order()), "needs-approval");
    assert.equal(approvalState(order({ approved: true, approvedAt: 5 })), "approved");
  });

  it("names each thing that is still missing, in the order the person would do them", () => {
    assert.deepEqual(missingForArmed(noOrder(), settings(), false), ["set up the order and approve it", "switch Watch on", "switch Act on"]);
    assert.deepEqual(missingForArmed(order(), settings({ watch: true }), true), ["approve the order", "switch Act on"]);
    assert.deepEqual(missingForArmed(order({ approved: true }), settings({ watch: true, act: true }), true), []);
    // Watch is saved on but the Sentinel is not watching yet (it is starting, or its reader stopped): that is still missing.
    assert.deepEqual(missingForArmed(order({ approved: true }), settings({ watch: true, act: true }), false), ["switch Watch on"]);
  });
});

describe("what the switches read", () => {
  it("is the saved settings for a page that only shows them (that starts nothing), and the whole status for the tab that was opened on purpose", () => {
    assert.deepEqual(switchesReads(true), { status: null, settings: "/desktop/settings" });
    assert.deepEqual(switchesReads(false), { status: "/desktop", settings: null });
  });
});

describe("the keep-running switch, in words", () => {
  it("says why it is not offered, and what it does when it is on", () => {
    assert.equal(standaloneLine(null), "");
    assert.equal(standaloneLine(standalone({ available: false, reason: "Only on the installed app." })), "Only on the installed app.");
    assert.match(standaloneLine(standalone()), /^Off: the Sentinel stops when you close Ancilla\./);
    assert.match(standaloneLine(standalone({ registered: true, via: "task", owner: "standalone" })), /starts when you sign in, and again if it stops\. It is running in the background now\./);
    assert.match(standaloneLine(standalone({ registered: true, via: "run-key", owner: "this-app" })), /starts when you sign in\. It will take over when you close the window\./);
    assert.match(standaloneLine(standalone({ registered: true, via: "task", owner: "nobody", stale: true })), /It is not running yet\. It is set up for another install/);
  });
});

describe("which findings are news, and how loudly", () => {
  const SEEDED = (list: ReturnType<typeof finding>[], armed = false) => routeDesktop(null, list, armed);
  const kinds = (routed: ReturnType<typeof routeDesktop>["routed"]) => ({ sticky: routed.sticky.length, batch: routed.batch.length, history: routed.history.length, away: routed.away ? 1 : 0 });

  it("tells nothing at the first reading: what was already open when the app began is there to be read, not announced", () => {
    const first = SEEDED([finding({ severity: "critical", kind: "order-down" }), finding({ severity: "warn" }), finding({ severity: "minor" })]);
    assert.deepEqual(kinds(first.routed), { sticky: 0, batch: 0, history: 0, away: 0 });
    assert.equal(first.seen.size, 3, "but they are remembered, so that they are not news at the next reading either");
    const again = routeDesktop(first.seen, [...first.seen.keys()].map((id) => finding({ id, severity: first.seen.get(id) as DesktopSeverity })), false);
    assert.deepEqual(kinds(again.routed), { sticky: 0, batch: 0, history: 0, away: 0 });
  });

  it("makes a critical finding sticky, a warning a batch, and a minor one history", () => {
    const { seen } = SEEDED([]);
    const { routed } = routeDesktop(seen, [finding({ severity: "critical", kind: "order-down" }), finding({ severity: "warn" }), finding({ severity: "minor", kind: "wifi-blip" })], false);
    assert.deepEqual(kinds(routed), { sticky: 1, batch: 1, history: 1, away: 0 });
  });

  it("says a finding once, and again only if it gets worse", () => {
    const warn = finding({ severity: "warn", kind: "wifi-flapping" });
    const first = routeDesktop(SEEDED([]).seen, [warn], false);
    assert.equal(first.routed.batch.length, 1);
    const same = routeDesktop(first.seen, [{ ...warn, count: 2 }], false);
    assert.deepEqual(kinds(same.routed), { sticky: 0, batch: 0, history: 0, away: 0 });
    const worse = routeDesktop(same.seen, [{ ...warn, severity: "critical" }], false);
    assert.equal(worse.routed.sticky.length, 1, "a warning that became critical is said as critical");
    const better = routeDesktop(worse.seen, [{ ...warn, severity: "warn" }], false);
    assert.deepEqual(kinds(better.routed), { sticky: 0, batch: 0, history: 0, away: 0 }, "and getting better says nothing");
  });

  it("does not tell a finding that is already over, and forgets it so that the notice can be cleared", () => {
    const open = finding({ severity: "critical", kind: "wifi-down" });
    const first = routeDesktop(SEEDED([]).seen, [open], false);
    assert.equal(first.seen.has(open.id), true);
    const over = routeDesktop(first.seen, [{ ...open, resolvedAt: open.at + 5 }, finding({ severity: "warn", resolvedAt: 1 })], false);
    assert.deepEqual(kinds(over.routed), { sticky: 0, batch: 0, history: 0, away: 0 });
    assert.equal(over.seen.size, 0);
  });

  it("gives the person ONE critical for one outage: the engine's wifi-down is history while the order is armed, and the order's own notice is the sticky one", () => {
    const { seen } = SEEDED([]);
    const engine = finding({ severity: "critical", kind: "wifi-down" });
    const notice = finding({ severity: "critical", kind: "order-down" });
    const armed = routeDesktop(seen, [engine, notice], true);
    assert.deepEqual(armed.routed.history.map((f) => f.kind), ["wifi-down"]);
    assert.deepEqual(armed.routed.sticky.map((f) => f.kind), ["order-down"]);
    // Without an armed order nothing else would say it: the engine's finding is the critical one.
    const unarmed = routeDesktop(seen, [engine], false);
    assert.deepEqual(unarmed.routed.sticky.map((f) => f.kind), ["wifi-down"]);
    assert.equal(unarmed.routed.history.length, 0);
  });

  it("shows the summary of an absence once, the newest if there are several, and never again", () => {
    const { seen } = SEEDED([]);
    const old = finding({ kind: "away-summary", severity: "warn", resolvedAt: 1, updatedAt: 10 });
    const fresh = finding({ kind: "away-summary", severity: "minor", resolvedAt: 2, updatedAt: 20 });
    const back = routeDesktop(seen, [old, fresh], false);
    assert.equal(back.routed.away?.id, fresh.id);
    assert.deepEqual(kinds(back.routed), { sticky: 0, batch: 0, history: 0, away: 1 });
    assert.equal(routeDesktop(back.seen, [old, fresh], false).routed.away, null);
    // At the first reading it is not announced: it waits on the Desktop tab until it is read.
    assert.equal(SEEDED([fresh]).routed.away, null);
  });

  it("counts a recovery as news although it is written closed, and a closed warning that was never seen open as nothing", () => {
    const { seen } = SEEDED([]);
    const recovered = finding({ kind: "order-recovered", severity: "warn", title: "Wi-Fi is back", resolvedAt: 5 });
    assert.deepEqual(routeDesktop(seen, [recovered], true).routed.batch.map((f) => f.title), ["Wi-Fi is back"]);
    assert.equal(routeDesktop(seen, [finding({ kind: "wifi-drop", severity: "warn", resolvedAt: 5 })], true).routed.batch.length, 0);
  });
});

describe("the daily digest", () => {
  it("is told at 09:00 by the machine's clock, strictly after now, whatever the time zone", () => {
    for (const hour of [0, 3, 8, 9, 10, 15, 23]) {
      const now = new Date(2026, 10, 21, hour, 30, 15).getTime();
      const at = nextDigestAt(now);
      const when = new Date(at);
      assert.equal(when.getHours(), 9);
      assert.equal(when.getMinutes(), 0);
      assert.ok(at > now && at - now <= 25 * 3_600_000, `from ${hour}:30 the next digest is within a day`);
    }
    const exactly = new Date(2026, 10, 21, 9, 0, 0, 0).getTime();
    assert.equal(new Date(nextDigestAt(exactly)).getDate(), 22, "at 09:00 sharp the next one is tomorrow's");
  });

  it("says what the last day held, and nothing when it held nothing", () => {
    const none = { total: 0, blips: 0, drops: 0, stuck: 0, flapping: 0, weakSignal: 0, down: 0, cannotConnect: 0, orderNotices: 0 };
    assert.equal(digestLine(none), null);
    assert.equal(digestLine({ ...none, total: 4, blips: 3, drops: 1 }), "In the last day the Wi-Fi had 3 short blinks, 1 drop.");
    assert.equal(digestLine({ ...none, total: 2, down: 1, orderNotices: 2 }), "In the last day the Wi-Fi had 1 long outage. The order told you 2 times.");
    assert.equal(digestLine({ ...none, total: 1 }), "In the last day the Wi-Fi had 1 event.");
  });
});
