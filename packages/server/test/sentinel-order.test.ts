import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { canonical, hashOf, pinOf } from "../src/canonical.js";
import { hashOf as gateHashOf } from "../src/connectors/gate.js";
import type { Collector, CollectorHooks } from "../src/sentinel/collector.js";
import { History } from "../src/sentinel/history.js";
import { NetshRunner } from "../src/sentinel/netsh.js";
import { DEFAULT_LIMITS, namedProfiles, OrderError, OrderStore, parseManifest, summary, type MetaStore } from "../src/sentinel/order.js";
import { handleSentinel } from "../src/sentinel/routes.js";
import { SentinelService } from "../src/sentinel/service.js";
import type { CollectorStatus, SentinelEvent } from "../src/sentinel/types.js";
import { DOWN, driverDrop, FakeClock, HEALTHY, HOME, MIN, PHONE, reading, SEC, wlan } from "./sentinel-order-fixtures.js";

/** The order as the person approves it: the manifest, its pin, the approval bound to the pin, and the same thing through the service and the routes. */

const folders: string[] = [];
after(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

const memory = (): MetaStore & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, meta: (key) => map.get(key) ?? null, setMeta: (key, value) => void map.set(key, value) };
};

describe("pinning", () => {
  it("is the gate's hashing, moved to a module of its own: the same text, the same hash", () => {
    assert.equal(canonical({ b: 1, a: [2, { d: undefined, c: 3 }] }), '{"a":[2,{"c":3}],"b":1}');
    assert.equal(gateHashOf("github", "create_issue", { a: 1, b: 2 }), hashOf("github", "create_issue", { b: 2, a: 1 }));
    assert.equal(pinOf({ b: 1, a: 2 }), pinOf({ a: 2, b: 1 }), "the order of keys does not matter");
    assert.notEqual(pinOf({ a: 1 }), pinOf({ a: 2 }));
  });

  it("gives a different pin to an edit of any field of the manifest", () => {
    const base = parseManifest({ profiles: [HOME, "Office"], fallback: PHONE });
    const pins = new Set([pinOf(base)]);
    const edits: Array<Record<string, unknown>> = [
      { profiles: [HOME], fallback: PHONE },
      { profiles: ["Office", HOME], fallback: PHONE },
      { profiles: [HOME, "Office"], fallback: null },
      { profiles: [HOME, "Office"], fallback: "Other" },
      { profiles: [HOME, "Office"], fallback: PHONE, triggers: ["drop", "stuck"] },
      { profiles: [HOME, "Office"], fallback: PHONE, triggers: ["drop", "stuck", "unhealthy"] },
      { profiles: [HOME, "Office"], fallback: PHONE, endpoints: ["9.9.9.9:443", "1.1.1.1:443"] },
      { profiles: [HOME, "Office"], fallback: PHONE, endpoints: ["1.1.1.1:443", "8.8.8.8:53"] },
      ...Object.entries({ stuckMs: 30_000, backoffMs: [5000, 15_000], steadyMs: 180_000, notifyAfterMs: 600_000, renotifyMs: 3_600_000, upstreamAfterMs: 240_000, upstreamEveryMs: 900_000 }).map(([key, value]) => ({ profiles: [HOME, "Office"], fallback: PHONE, limits: { [key]: value } })),
    ];
    for (const edit of edits) pins.add(pinOf(parseManifest(edit)));
    assert.equal(pins.size, edits.length + 1, "every edit is its own pin");
    assert.equal(pinOf(parseManifest({ fallback: PHONE, profiles: [HOME, "Office"], limits: { ...DEFAULT_LIMITS }, id: "keep-wifi-connected" })), pinOf(base), "the same content is the same pin however it was written");
  });
});

describe("the manifest", () => {
  it("fills in what the person left out, with the schedule the order was asked for", () => {
    const manifest = parseManifest({ profiles: [HOME] });
    assert.deepEqual(manifest, {
      id: "keep-wifi-connected",
      profiles: [HOME],
      fallback: null,
      triggers: ["drop", "stuck", "unhealthy", "internet"],
      endpoints: ["1.1.1.1:443", "8.8.8.8:443"],
      limits: { stuckMs: 20_000, backoffMs: [5000, 15_000, 45_000], steadyMs: 120_000, notifyAfterMs: 300_000, renotifyMs: 1_800_000, upstreamAfterMs: 180_000, upstreamEveryMs: 600_000 },
    });
    assert.deepEqual(namedProfiles(parseManifest({ profiles: [HOME], fallback: PHONE })), [HOME, PHONE]);
    assert.deepEqual(parseManifest({ profiles: [HOME], triggers: ["stuck", "drop"] }).triggers, ["drop", "stuck"]);
  });

  it("refuses what is outside what is safe: names, counts, unknown fields, limits that would make it hammer the adapter", () => {
    const bad: unknown[] = [
      null,
      [],
      "x",
      {},
      { profiles: [] },
      { profiles: "HomeNet" },
      { profiles: ["a", "b", "c", "d", "e"] },
      { profiles: [HOME, HOME] },
      { profiles: ['Home"Net'] },
      { profiles: ["Home\nNet"] },
      { profiles: ["Home\\"] },
      { profiles: [" Home"] },
      { profiles: ["x".repeat(65)] },
      { profiles: [5] },
      { profiles: [HOME], fallback: HOME },
      { profiles: [HOME], fallback: 'Ph"one' },
      { profiles: [HOME], fallback: 5 },
      { profiles: [HOME], triggers: [] },
      { profiles: [HOME], triggers: ["drop", "elevate"] },
      { profiles: [HOME], extra: true },
      { profiles: [HOME], id: "something-else" },
      { profiles: [HOME], limits: "fast" },
      { profiles: [HOME], limits: { retries: 3 } },
      { profiles: [HOME], limits: { backoffMs: [1000] } },
      { profiles: [HOME], limits: { backoffMs: [5000, 5000, 5000, 5000, 5000, 5000, 5000] } },
      { profiles: [HOME], limits: { backoffMs: "5000" } },
      { profiles: [HOME], limits: { steadyMs: 1000 } },
      { profiles: [HOME], limits: { steadyMs: 120_000.5 } },
      { profiles: [HOME], limits: { stuckMs: 1000 } },
      { profiles: [HOME], limits: { notifyAfterMs: 1000 } },
      { profiles: [HOME], limits: { renotifyMs: 1000 } },
      { profiles: [HOME], limits: { upstreamAfterMs: 1000 } },
      { profiles: [HOME], limits: { upstreamEveryMs: 1000 } },
      { profiles: [HOME], endpoints: ["1.1.1.1:443"] },
      { profiles: [HOME], endpoints: [] },
      { profiles: [HOME], endpoints: "1.1.1.1:443" },
      { profiles: [HOME], endpoints: ["1.1.1.1:443", "1.1.1.1:443"] },
      { profiles: [HOME], endpoints: ["1.1.1.1:443", "8.8.8.8:443", "9.9.9.9:443", "208.67.222.222:443", "1.0.0.1:443"] },
      { profiles: [HOME], endpoints: ["1.1.1.1:443", "192.168.1.1:443"] },
      { profiles: [HOME], endpoints: ["1.1.1.1:443", "127.0.0.1:443"] },
      { profiles: [HOME], endpoints: ["1.1.1.1:443", "example.com:443"] },
      { profiles: [HOME], endpoints: ["1.1.1.1:443", "8.8.8.8"] },
      { profiles: [HOME], endpoints: ["1.1.1.1:443", 8888] },
    ];
    for (const input of bad) assert.throws(() => parseManifest(input), OrderError, JSON.stringify(input));
  });

  it("says in plain words exactly what the pin covers, so that what is approved is what was read", () => {
    const lines = summary(parseManifest({ profiles: [HOME, "Office"], fallback: PHONE })).join("\n");
    for (const must of [`"${HOME}", "Office"`, `backup network "${PHONE}"`, "5 s, 15 s, 45 s", "every 2 min", "never gives up", "over 20 s", "5 min", "every 30 min", "administrator rights", "never touches a connection that works", "never types a password", "deletes no profile", "audit", "1.1.1.1:443 and 8.8.8.8:443", "plain TCP connection (nothing is sent)", "every one of those fails", "if one connects, it touches nothing", "After 3 min of that it tells you and reconnects", "at most every 10 min"]) {
      assert.ok(lines.includes(must), must);
    }
    assert.ok(summary(parseManifest({ profiles: [HOME] })).join("\n").includes("no backup network"));
    assert.ok(summary(parseManifest({ profiles: [HOME], triggers: ["drop"] })).join("\n").includes("does not act when only the internet is out"));
    const custom = summary(parseManifest({ profiles: [HOME], endpoints: ["9.9.9.9:443", "1.0.0.1:80"], limits: { upstreamAfterMs: 300_000, upstreamEveryMs: 1_800_000 } })).join("\n");
    for (const must of ["9.9.9.9:443 and 1.0.0.1:80", "After 5 min of that", "at most every 30 min"]) assert.ok(custom.includes(must), must);
    const slow = summary(parseManifest({ profiles: [HOME], limits: { backoffMs: [10_000], steadyMs: 300_000, notifyAfterMs: 600_000, renotifyMs: 3_600_000, stuckMs: 30_000 } })).join("\n");
    for (const must of ["10 s, then every 5 min", "10 min", "every 1 h", "over 30 s"]) assert.ok(slow.includes(must) || slow.includes(must.replace("1 h", "60 min")), must);
  });
});

describe("the approval", () => {
  it("is for the pin that was shown, and for nothing else", () => {
    const store = new OrderStore(memory());
    assert.equal(store.view().manifest, null);
    assert.equal(store.approvedManifest(), null);
    const saved = store.save(parseManifest({ profiles: [HOME] }));
    assert.equal(saved.approved, false, "saving is not approving");
    assert.equal(store.approvedManifest(), null);
    assert.throws(() => store.approve("0".repeat(64), 5), OrderError);
    assert.throws(() => store.approve(pinOf({ profiles: [HOME] }), 5), OrderError, "the pin of something that is not the saved order");
    const approved = store.approve(saved.pin as string, 5);
    assert.equal(approved.approved, true);
    assert.equal(approved.approvedAt, 5);
    assert.deepEqual(store.approvedManifest()?.profiles, [HOME]);
  });

  it("is gone when the order is edited, and comes back only for the very pin that was approved", () => {
    const store = new OrderStore(memory());
    const first = store.save(parseManifest({ profiles: [HOME] }));
    store.approve(first.pin as string, 1);
    const edited = store.save(parseManifest({ profiles: [HOME, "Office"] }));
    assert.equal(edited.approved, false, "an edit is a new pin and needs a new approval");
    assert.equal(store.approvedManifest(), null, "nothing may act on it");
    assert.throws(() => store.approve(first.pin as string, 2), OrderError, "the old pin no longer names the saved order");
    const again = store.save(parseManifest({ profiles: [HOME] }));
    assert.equal(again.approved, true, "the order that was approved, saved again exactly, is still the one that was approved");
    assert.equal(store.revoke().approved, false);
    assert.equal(store.approvedManifest(), null);
    assert.equal(store.view().manifest !== null, true, "revoking takes the approval, not the order");
  });

  it("cannot be forged through the stored text: an altered manifest or another pin is no approval", () => {
    const meta = memory();
    const store = new OrderStore(meta);
    const saved = store.save(parseManifest({ profiles: [HOME] }));
    store.approve(saved.pin as string, 1);
    const stored = meta.map.get("order.manifest") as string;
    meta.map.set("order.manifest", stored.replace(HOME, "EvilNet"));
    assert.equal(store.approvedManifest(), null, "the stored manifest changed, so its pin did");
    meta.map.set("order.manifest", stored.replace(HOME, 'Evil"Net'));
    assert.equal(store.view().manifest, null, "a manifest that fails the checks is no manifest");
    meta.map.set("order.manifest", stored);
    assert.equal(store.approvedManifest() !== null, true);
    meta.map.set("order.approval", JSON.stringify({ pin: "f".repeat(64), at: 1 }));
    assert.equal(store.approvedManifest(), null);
    for (const junk of ["", "not json", "[]", "null", '{"pin":5,"at":1}']) {
      meta.map.set("order.approval", junk);
      assert.equal(store.approvedManifest(), null, junk);
    }
  });

  it("is kept in the Sentinel's own database and survives a restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "sentinel-order-"));
    folders.push(dir);
    const path = join(dir, "history.sqlite");
    const first = History.open(path);
    const store = new OrderStore(first);
    const saved = store.save(parseManifest({ profiles: [HOME], fallback: PHONE }));
    store.approve(saved.pin as string, 7);
    first.close();
    const second = History.open(path);
    const reopened = new OrderStore(second).view();
    assert.equal(reopened.approved, true);
    assert.equal(reopened.pin, saved.pin);
    assert.equal(reopened.manifest?.fallback, PHONE);
    second.close();
  });
});

// ------------------------------------------------------------------------------------------------ the service and the routes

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

function serviceRig() {
  const clock = new FakeClock();
  const collector = new Quiet();
  const calls: Array<{ at: number; args: string[] }> = [];
  const probe = { result: DOWN as typeof DOWN | typeof HEALTHY, calls: 0 };
  const emitted: Array<{ reason: string; id?: string }> = [];
  let allowed: string[] = [];
  const runner = new NetshRunner({
    profiles: () => allowed,
    exec: (_file, args) => {
      calls.push({ at: clock.t, args });
      return Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false });
    },
    now: clock.now,
    platform: "win32",
  });
  const service = new SentinelService({
    dir: null,
    collector,
    now: clock.now,
    schedule: clock.schedule,
    platform: "win32",
    emit: (event) => void emitted.push(event),
    runner: { run: (argv) => runner.run(argv) },
    probe: { check: () => Promise.resolve((probe.calls++, probe.result)) },
    reach: { check: () => Promise.resolve("connected") },
  });
  const call = (method: string, sub: string, body: Record<string, unknown> = {}) => handleSentinel(service, { method, path: `/api/assistant/desktop${sub}`, query: new URLSearchParams(), body: async () => body });
  const send = (...events: SentinelEvent[]): void => events.forEach((event) => collector.hooks?.event(event));
  return { clock, collector, calls, probe, emitted, service, call, send, allow: (names: string[]) => void (allowed = names) };
}

describe("the order through the service and its routes", () => {
  it("is saved, shown with its pin and its card text, approved for that pin, and revoked", async () => {
    const r = serviceRig();
    assert.equal(((await r.call("GET", "/order")).body as { order: { manifest: unknown } }).order.manifest, null);
    assert.equal((await r.call("PUT", "/order", { profiles: [] })).status, 400, "an order that is not valid is not saved");
    assert.equal((await r.call("PUT", "/order", { profiles: [HOME], limits: { backoffMs: [1] } })).status, 400);
    const put = await r.call("PUT", "/order", { profiles: [HOME], fallback: PHONE });
    assert.equal(put.status, 200);
    const order = (put.body as { order: { pin: string; approved: boolean; summary: string[]; keeper: { armed: boolean } } }).order;
    assert.equal(order.approved, false);
    assert.ok(order.summary.length >= 5);
    assert.equal(order.keeper.armed, false);
    assert.equal((await r.call("POST", "/order/approve", { pin: "nope" })).status, 400);
    assert.equal((await r.call("POST", "/order/approve", {})).status, 400);
    const approved = (await r.call("POST", "/order/approve", { pin: order.pin })).body as { order: { approved: boolean } };
    assert.equal(approved.order.approved, true);
    const status = (await r.call("GET", "")).body as { order: { approved: boolean; pin: string } };
    assert.equal(status.order.approved, true);
    assert.equal(status.order.pin, order.pin);
    const edited = await r.call("PUT", "/order", { profiles: [HOME] });
    assert.equal((edited.body as { order: { approved: boolean } }).order.approved, false, "an edit takes the approval with it");
    await r.call("PUT", "/order", { profiles: [HOME], fallback: PHONE });
    assert.equal(((await r.call("GET", "/order")).body as { order: { approved: boolean } }).order.approved, true, "saved again exactly, it is the order that was approved");
    const revoked = (await r.call("DELETE", "/order/approval")).body as { order: { approved: boolean; manifest: unknown } };
    assert.equal(revoked.order.approved, false);
    assert.notEqual(revoked.order.manifest, null);
    const kinds = r.service.recentAudit(20).map((entry) => entry.kind);
    for (const kind of ["order-saved", "order-approved", "order-revoked"]) assert.ok(kinds.includes(kind), kind);
    assert.ok(r.emitted.some((event) => event.reason === "order"));
    assert.equal(r.service.verifyAudit().ok, true);
  });

  it("changes the dry-run switch like the other two, audited, and it stays off by default", async () => {
    const r = serviceRig();
    assert.deepEqual(r.service.settings(), { watch: false, act: false, dryRun: false });
    const reply = await r.call("PATCH", "/settings", { dryRun: true });
    assert.equal(reply.status, 200);
    assert.deepEqual(r.service.settings(), { watch: false, act: false, dryRun: true });
    assert.deepEqual(r.service.recentAudit(1)[0]?.data, { watch: false, act: false, dryRun: true, was: { watch: false, act: false, dryRun: false } });
    assert.equal((await r.call("PATCH", "/settings", { dryRun: "yes" })).status, 400);
  });

  async function approved(r: ReturnType<typeof serviceRig>, order: Record<string, unknown> = { profiles: [HOME] }): Promise<void> {
    const put = (await r.call("PUT", "/order", order)).body as { order: { pin: string } };
    await r.call("POST", "/order/approve", { pin: put.order.pin });
    r.allow(namedProfiles(parseManifest(order)));
  }

  it("does nothing, whatever drops, until it is approved and Act is on and the Sentinel is watching", async () => {
    const r = serviceRig();
    await r.call("PATCH", "/settings", { watch: true });
    r.send(reading(r.clock.t, true), driverDrop(r.clock.t + 10 * SEC));
    await r.clock.advance(5 * MIN);
    assert.equal(r.calls.length, 0, "no order");
    await approved(r);
    await r.clock.advance(5 * MIN);
    assert.equal(r.calls.length, 0, "an approved order with Act off");
    const dropAt = r.clock.t;
    await r.call("PATCH", "/settings", { act: true });
    r.send(reading(r.clock.t, true), driverDrop(dropAt + 1));
    await r.clock.advance(MIN);
    assert.ok(r.calls.length >= 1, "approved, Act on, watching: it acts");
    await r.call("PATCH", "/settings", { act: false });
    const before = r.calls.length;
    await r.clock.advance(30 * MIN);
    assert.equal(r.calls.length, before, "Act off stops it at once and for good");
  });

  it("goes from an event in the log to a reconnect on its own, and says when the link is back", async () => {
    const r = serviceRig();
    await approved(r);
    await r.call("PATCH", "/settings", { watch: true, act: true });
    const start = r.clock.t;
    r.send(reading(start, true), wlan(8001, start));
    await r.clock.advance(10 * SEC);
    r.send(driverDrop(r.clock.t));
    const droppedAt = r.clock.t;
    r.send(reading(r.clock.t + 5 * SEC, false));
    await r.clock.advance(14 * SEC);
    assert.equal(r.calls.length, 0, "a drop is judged after the 15 s hold, not at once");
    await r.clock.advance(2 * SEC);
    assert.equal(r.calls.length, 1, "the drop is still open after the hold: it reconnects");
    assert.deepEqual(r.calls[0]?.args, ["wlan", "connect", `name=${HOME}`]);
    assert.equal(r.calls[0]?.at, droppedAt + 15 * SEC);
    const order = r.service.status().order;
    assert.equal(order.keeper.episode?.trigger, "drop");
    r.probe.result = HEALTHY;
    r.send(wlan(8001, r.clock.t + SEC), reading(r.clock.t + SEC, true));
    await r.clock.advance(10 * SEC);
    assert.equal(r.service.status().order.keeper.episode, null);
    const kinds = r.service.findings({ limit: 50 }).map((finding) => finding.kind);
    assert.ok(kinds.includes("order-recovered"));
    assert.ok(kinds.includes("wifi-drop"));
    const audit = r.service.recentAudit(100).map((entry) => entry.kind);
    for (const kind of ["order-episode", "order-look", "order-rung", "order-recovered"]) assert.ok(audit.includes(kind), kind);
    assert.equal(r.service.verifyAudit().ok, true, "the chain holds with the order's records in it");
  });

  it("runs nothing in a dry run, and says what it would have run", async () => {
    const r = serviceRig();
    await approved(r);
    await r.call("PATCH", "/settings", { watch: true, act: true, dryRun: true });
    r.send(reading(r.clock.t, true), driverDrop(r.clock.t + SEC));
    await r.clock.advance(5 * MIN);
    assert.equal(r.calls.length, 0);
    const would = r.service.recentAudit(200).filter((entry) => entry.kind === "order-rung" && entry.data["status"] === "would-run");
    assert.ok(would.length >= 3);
  });

  it("counts the order's notices in the digest as its own, not as a network that could not be joined", async () => {
    const r = serviceRig();
    await approved(r);
    await r.call("PATCH", "/settings", { watch: true, act: true });
    r.send(reading(r.clock.t, true), driverDrop(r.clock.t + SEC));
    await r.clock.advance(10 * MIN);
    const digest = r.service.digest();
    assert.ok(digest.orderNotices >= 1);
    assert.equal(digest.cannotConnect, 0);
  });
});
