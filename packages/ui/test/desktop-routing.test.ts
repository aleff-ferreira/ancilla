/**
 * How the Sentinel's findings reach the person. A critical finding is said at once and stays up; warnings are held for a minute and
 * said together; the minor ones come once a day in a digest; the summary of an absence is said once, when the person is back. What
 * was already there when the app began is not news. While the order is armed the engine's own "Wi-Fi is down" is history, so that
 * one outage is one critical notice, the order's own.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AncillaClient } from "../src/client.js";
import { AncillaController, DESKTOP_BATCH_MS, type Platform } from "../src/model/controller.js";
import { nextDigestAt } from "../src/model/desktop.js";
import { takeWantedTab } from "../src/model/wantedTab.js";
import type { AncillaEvent, DesktopDigestView, DesktopFindingView, DesktopStatusView } from "../src/types.js";
import { finding, order, settings, status } from "./desktop-fixtures.js";

const NONE: DesktopDigestView = { since: 0, total: 0, blips: 0, drops: 0, stuck: 0, flapping: 0, weakSignal: 0, down: 0, cannotConnect: 0, orderNotices: 0 };

class SentinelClient {
  calls: string[] = [];
  statusReply: DesktopStatusView = status({ supported: true, watching: true, settings: settings({ watch: true }) });
  findings: DesktopFindingView[] = [];
  digest: DesktopDigestView = NONE;
  down = false;
  async assistant<T>(method: string, path: string): Promise<T> {
    this.calls.push(`${method} ${path}`);
    if (this.down) throw new Error("There is no Sentinel here.");
    if (path === "/desktop/settings") return { settings: this.statusReply.settings, supported: true } as T;
    if (path === "/desktop") return this.statusReply as T;
    if (path.startsWith("/desktop/findings")) return { findings: this.findings } as T;
    if (path === "/desktop/digest") return { digest: this.digest } as T;
    throw new Error(`not scripted: ${method} ${path}`);
  }
  subscribe() {
    return () => {};
  }
}

interface Timer {
  fn: () => void;
  ms: number;
  cancelled: boolean;
  fired: boolean;
}

function rig(options: { focused?: boolean } = {}) {
  const clock = { now: new Date(2026, 10, 21, 14, 0, 0).getTime() };
  const timers: Timer[] = [];
  const platform: Platform = {
    loadPrefs: () => null,
    savePrefs: () => {},
    readHash: () => "",
    writeHash: () => {},
    onHashChange: () => () => {},
    now: () => clock.now,
    schedule: (fn, ms) => {
      const timer: Timer = { fn, ms, cancelled: false, fired: false };
      timers.push(timer);
      return timer;
    },
    cancel: (handle) => {
      (handle as Timer).cancelled = true;
    },
    focused: () => options.focused === true,
  };
  const client = new SentinelClient();
  const controller = new AncillaController(client as unknown as AncillaClient, platform);
  const shown: Array<{ title: string; body: string; tag: string; sticky?: boolean; onClick?: () => void }> = [];
  controller.attachNotifier({ permission: async () => "granted", request: async () => "granted", show: async (note) => void shown.push(note) });
  controller.setPrefs({ notifications: true });
  const settle = async () => {
    for (let i = 0; i < 40; i += 1) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    for (let i = 0; i < 40; i += 1) await Promise.resolve();
  };
  const read = async () => {
    await controller.readDesktop();
    await settle();
  };
  const live = (ms?: number) => timers.filter((t) => !t.cancelled && !t.fired && (ms === undefined || t.ms === ms));
  const fire = async (timer: Timer | undefined) => {
    assert.ok(timer, "a timer was waiting");
    timer.fired = true;
    timer.fn();
    await settle();
  };
  return { client, controller, shown, settle, read, timers, live, fire, clock };
}

describe("the Sentinel's findings, told to the person", () => {
  it("tells nothing at the first reading, says a new critical finding at once and leaves it up, and says it only once", async () => {
    const { client, shown, read } = rig();
    client.findings = [finding({ severity: "critical", kind: "order-down", title: "Wi-Fi is down and the order has not fixed it" })];
    await read();
    assert.equal(shown.length, 0, "what was open when the app began is not news");

    const fresh = finding({ severity: "critical", kind: "order-down", title: "Wi-Fi is still down", detail: "Down for 35 min. It keeps trying every 2 min." });
    client.findings = [fresh, ...client.findings];
    await read();
    assert.deepEqual(shown.map((note) => [note.title, note.body, note.tag, note.sticky]), [["Wi-Fi is still down", "Down for 35 min. It keeps trying every 2 min.", `desktop-sticky:${fresh.id}`, true]]);

    await read();
    assert.equal(shown.length, 1, "the same reading says nothing again");
  });

  it("holds warnings for a minute and says the ones that came together as one notice", async () => {
    const { client, shown, read, live, fire, clock } = rig();
    await read();
    client.findings = [finding({ severity: "warn", kind: "wifi-flapping", title: "The Wi-Fi keeps dropping" })];
    await read();
    client.findings = [finding({ severity: "warn", kind: "wifi-stuck", title: "A connection attempt is stuck" }), ...client.findings];
    await read();
    assert.equal(shown.length, 0, "nothing is said while the batch is open");
    assert.equal(live(DESKTOP_BATCH_MS).length, 1, "one wait for the whole batch");
    await fire(live(DESKTOP_BATCH_MS)[0]);
    assert.deepEqual(shown.map((note) => [note.title, note.body, note.sticky]), [["Your PC needs a look (2 things)", "The Wi-Fi keeps dropping; A connection attempt is stuck", undefined]]);

    // A later warning starts a new batch (a minute and more later: the batch is a minute long).
    clock.now += 2 * DESKTOP_BATCH_MS;
    client.findings = [finding({ severity: "warn", kind: "wifi-weak-signal", title: "The signal is weak" }), ...client.findings];
    await read();
    await fire(live(DESKTOP_BATCH_MS)[0]);
    assert.deepEqual(shown.map((note) => note.title), ["Your PC needs a look (2 things)", "Your PC needs a look"]);
    assert.equal(shown[1]?.body, "The signal is weak");
  });

  it("never raises a minor finding by itself: it waits for the daily digest", async () => {
    const { client, shown, read, live } = rig();
    await read();
    client.findings = [finding({ severity: "minor", kind: "wifi-blip", title: "The Wi-Fi blinked" })];
    await read();
    assert.equal(shown.length, 0);
    assert.equal(live(DESKTOP_BATCH_MS).length, 0, "and it is not batched either");
  });

  it("gives one critical for one outage: the engine's Wi-Fi-is-down is history while the order is armed", async () => {
    const armed = rig();
    armed.client.statusReply = status({ watching: true, settings: settings({ watch: true, act: true }), order: order({ approved: true, keeper: { armed: true, dryRun: false, episode: null, recoveries: 0, internetDownSince: null } }) });
    await armed.read();
    armed.client.findings = [
      finding({ severity: "critical", kind: "wifi-down", title: "The Wi-Fi has been down for 5 minutes" }),
      finding({ severity: "critical", kind: "order-down", title: "Wi-Fi is down and the order has not fixed it" }),
    ];
    await armed.read();
    assert.deepEqual(armed.shown.map((note) => note.title), ["Wi-Fi is down and the order has not fixed it"]);

    const alone = rig();
    await alone.read();
    alone.client.findings = [finding({ severity: "critical", kind: "wifi-down", title: "The Wi-Fi has been down for 5 minutes" })];
    await alone.read();
    assert.deepEqual(alone.shown.map((note) => note.title), ["The Wi-Fi has been down for 5 minutes"], "with no armed order nothing else would say it");
  });

  it("says the summary of an absence once, when the person is back, and not the one that was there at the start", async () => {
    const { client, shown, read } = rig();
    client.findings = [finding({ kind: "away-summary", severity: "minor", title: "While you were away (20 min)", resolvedAt: 5 })];
    await read();
    assert.equal(shown.length, 0, "an old summary waits on the Desktop tab");
    const back = finding({ kind: "away-summary", severity: "warn", title: "While you were away (47 min)", detail: "The Wi-Fi dropped twice. Ancilla reconnected it twice.", resolvedAt: 9 });
    client.findings = [back, ...client.findings];
    await read();
    await read();
    assert.deepEqual(shown.map((note) => [note.title, note.body, note.tag, note.sticky]), [["While you were away (47 min)", "The Wi-Fi dropped twice. Ancilla reconnected it twice.", `desktop-away:${back.id}`, undefined]]);
  });

  it("says a recovery that came after a notice, as a warning", async () => {
    const { client, shown, read, live, fire } = rig();
    await read();
    client.findings = [finding({ kind: "order-recovered", severity: "warn", title: "Wi-Fi is back", detail: "Down for 12 min. The order reconnected the network 3 times.", resolvedAt: 4 })];
    await read();
    await fire(live(DESKTOP_BATCH_MS)[0]);
    assert.deepEqual(shown.map((note) => [note.title, note.body]), [["Your PC needs a look", "Wi-Fi is back"]]);
  });

  it("tells a finding again only when it gets worse", async () => {
    const { client, shown, read, live, fire } = rig();
    await read();
    const warn = finding({ severity: "warn", kind: "wifi-drop", title: "The Wi-Fi dropped" });
    client.findings = [warn];
    await read();
    await fire(live(DESKTOP_BATCH_MS)[0]);
    client.findings = [{ ...warn, count: 2 }];
    await read();
    assert.equal(live(DESKTOP_BATCH_MS).length, 0, "the same finding, seen again, is not news");
    client.findings = [{ ...warn, severity: "critical" }];
    await read();
    assert.deepEqual(shown.map((note) => [note.title, note.sticky]), [["Your PC needs a look", undefined], ["The Wi-Fi dropped", true]]);
  });

  it("takes a press on a notice to the assistant's Desktop tab", async () => {
    const { client, controller, shown, read } = rig();
    await read();
    client.findings = [finding({ severity: "critical", kind: "order-down", title: "Wi-Fi is down" })];
    await read();
    shown[0]?.onClick?.();
    assert.equal(takeWantedTab(), "desktop");
    assert.deepEqual(controller.store.get().route, { kind: "assistant" });
  });

  it("says nothing out loud for a person who is looking at the window", async () => {
    const { client, shown, read } = rig({ focused: true });
    await read();
    client.findings = [finding({ severity: "critical", kind: "order-down", title: "Wi-Fi is down" })];
    await read();
    assert.equal(shown.length, 0);
  });

  it("reads again when the server says the Sentinel changed, and lets open pages read their data again", async () => {
    const { client, controller, settle } = rig();
    const before = controller.store.get().assistantRev;
    const event: AncillaEvent = { type: "desktop", reason: "finding", id: "x" };
    (controller as unknown as { onEvent(e: AncillaEvent): void }).onEvent(event);
    await settle();
    assert.equal(controller.store.get().assistantRev, before + 1);
    assert.equal(client.calls[0], "GET /desktop/settings", "the saved settings are asked first");
    assert.deepEqual(client.calls.slice(1, 3).sort(), ["GET /desktop", "GET /desktop/findings?limit=100"]);
  });

  it("says nothing, and breaks nothing, when there is no Sentinel to hear from, and what it finds on coming back is its first reading", async () => {
    const { client, shown, read } = rig();
    client.down = true;
    await read();
    assert.equal(shown.length, 0);
    client.down = false;
    client.findings = [finding({ severity: "critical", kind: "order-down", title: "Wi-Fi is down" })];
    await read();
    assert.equal(shown.length, 0, "the first good reading is not news");
  });
});

describe("a machine whose owner has not switched Watch on", () => {
  it("is asked for nothing but its saved settings, at boot and whenever the Sentinel says something changed, so that looking never starts the Sentinel", async () => {
    const { client, controller, shown, read, settle, live, clock } = rig();
    client.statusReply = status({ settings: settings({ watch: false }) });
    await read();
    (controller as unknown as { onEvent(e: AncillaEvent): void }).onEvent({ type: "desktop", reason: "settings" });
    await settle();
    assert.deepEqual([...new Set(client.calls)], ["GET /desktop/settings"], "the status, the findings and the digest were never asked for");
    assert.equal(shown.length, 0);
    assert.equal(live(nextDigestAt(clock.now) - clock.now).length, 0, "and no digest is waiting");
  });

  it("begins with a first reading again when Watch is switched back on, and drops the digest when it is switched off", async () => {
    const { client, shown, read, live, clock } = rig();
    client.findings = [finding({ severity: "critical", kind: "order-down", title: "Wi-Fi is down" })];
    await read();
    const wait = () => nextDigestAt(clock.now) - clock.now;
    assert.equal(live(wait()).length, 1);
    client.statusReply = status({ settings: settings({ watch: false }) });
    await read();
    assert.equal(live(wait()).length, 0, "the digest was cancelled");
    client.statusReply = status({ watching: true, settings: settings({ watch: true }) });
    client.findings = [finding({ severity: "critical", kind: "order-down", title: "Wi-Fi is still down" }), ...client.findings];
    await read();
    assert.equal(shown.length, 0, "what is there when Watch comes back on is a first reading, not news");
  });

  it("does not ask for the digest when Watch was switched off after it was set up, and sets none up for tomorrow", async () => {
    const { client, shown, read, live, fire, clock } = rig();
    await read();
    const due = live(nextDigestAt(clock.now) - clock.now)[0];
    client.digest = { ...NONE, total: 3, drops: 3 };
    client.statusReply = status({ settings: settings({ watch: false }) });
    clock.now = nextDigestAt(clock.now);
    await fire(due);
    assert.equal(client.calls.includes("GET /desktop/digest"), false);
    assert.equal(shown.length, 0);
    assert.equal(live(nextDigestAt(clock.now) - clock.now).length, 0);
  });
});

describe("the daily digest", () => {
  it("is set for the next 09:00 by this machine's clock, only while the Sentinel is watching", async () => {
    const watching = rig();
    await watching.read();
    const wait = () => nextDigestAt(watching.clock.now) - watching.clock.now;
    assert.equal(wait() > 0 && wait() <= 25 * 3_600_000, true);
    assert.equal(watching.live(wait()).length, 1, "a digest is waiting for the next 09:00");
    await watching.read();
    assert.equal(watching.live(wait()).length, 1, "one wait, however often it is read");

    const idle = rig();
    idle.client.statusReply = status({ watching: false });
    await idle.read();
    assert.equal(idle.live(nextDigestAt(idle.clock.now) - idle.clock.now).length, 0, "nothing is set up for a Sentinel that is not watching");
  });

  it("says what the last day held when its time comes, says nothing for an empty day, and sets up the next one", async () => {
    const { client, shown, read, live, fire, clock } = rig();
    await read();
    client.digest = { ...NONE, total: 4, blips: 3, drops: 1 };
    const wait = () => nextDigestAt(clock.now) - clock.now;
    const due = live(wait())[0];
    clock.now = nextDigestAt(clock.now);
    await fire(due);
    assert.deepEqual(shown.map((note) => [note.title, note.body, note.sticky]), [["Your PC, in the last day", "In the last day the Wi-Fi had 3 short blinks, 1 drop.", undefined]]);
    assert.ok(client.calls.includes("GET /desktop/digest"));
    assert.equal(live(wait()).length, 1, "the next day's digest is already waiting");

    client.digest = NONE;
    const next = live(wait())[0];
    clock.now = nextDigestAt(clock.now);
    await fire(next);
    assert.equal(shown.length, 1, "an empty day is not worth a notice");
  });

  it("is cancelled with everything else when the app closes", async () => {
    const { controller, read, live, clock } = rig();
    await read();
    const wait = nextDigestAt(clock.now) - clock.now;
    assert.equal(live(wait).length, 1);
    controller.dispose();
    assert.equal(live(wait).length, 0);
  });
});
