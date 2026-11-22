import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { DesktopEvent } from "../src/sentinel/attach.js";
import { SentinelHost, type StandaloneView } from "../src/sentinel/host.js";
import { InstanceLock } from "../src/sentinel/lock.js";
import type { Registrar, RegistrarStatus } from "../src/sentinel/registrar.js";
import { StandaloneSentinel } from "../src/sentinel/standalone.js";
import { folders, get, PATH, Quiet, quietService, send, until } from "./sentinel-attach-fixtures.js";

/**
 * Who runs the Sentinel as the app sees it: this process, the standalone one, or somebody else; the hand-over in both directions
 * when the person flips the Settings switch; and what a request gets in each case. The standalone side is the real class with a
 * Sentinel that watches nothing; the registration is a double that records what it was asked.
 */

const { temp, clean } = folders("sentinel-host-");
/** Whatever a test started is stopped when the file is done, even if the test failed half way: a timer or a server left running would keep the run alive. */
const cleanups: Array<() => Promise<void> | void> = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  clean();
});

class FakeRegistrar implements Registrar {
  calls: string[] = [];
  registered = false;
  stale = false;
  /** What starting the standalone Sentinel does here. */
  onStart: () => Promise<void> = () => Promise.resolve();
  failInstall: string | null = null;
  status(): Promise<RegistrarStatus> {
    return Promise.resolve({ registered: this.registered, via: this.registered ? "task" : null, stale: this.stale });
  }
  install(): Promise<{ via: "task"; note: string | null }> {
    this.calls.push("install");
    if (this.failInstall) return Promise.reject(new Error(this.failInstall));
    this.registered = true;
    return Promise.resolve({ via: "task", note: null });
  }
  async start(): Promise<void> {
    this.calls.push("start");
    await this.onStart();
  }
  remove(): Promise<void> {
    this.calls.push("remove");
    this.registered = false;
    return Promise.resolve();
  }
}

function hostRig(options: { dir?: string | null; registrar?: Registrar | null; unavailable?: string | null; watch?: boolean } = {}) {
  const dir = options.dir === undefined ? temp() : options.dir;
  const events: DesktopEvent[] = [];
  const logs: string[] = [];
  const collectors: Quiet[] = [];
  if (dir && options.watch) writeFileSync(join(dir, "settings.json"), JSON.stringify({ watch: true, act: false, dryRun: false }));
  const makeService = () => {
    const collector = new Quiet();
    collectors.push(collector);
    return quietService(dir, (event) => void events.push(event), collector);
  };
  const host = new SentinelHost({ dir, makeService, emit: (event) => void events.push(event), log: (line) => void logs.push(line), registrar: options.registrar ?? null, unavailable: options.unavailable ?? (options.registrar ? null : "not here"), waitMs: 1500, pollMs: 15 });
  cleanups.push(() => host.close());
  const view = async (): Promise<StandaloneView> => ((await host.handle(get(`${PATH}/standalone`))).body as { standalone: StandaloneView }).standalone;
  return { dir, host, events, logs, collectors, view, standalone: (enable: boolean) => host.handle(send("POST", `${PATH}/standalone`, { enable })) };
}

const settingsOf = (body: unknown): { watch: boolean; act: boolean } => (body as { settings: { watch: boolean; act: boolean } }).settings;

describe("the host of the Sentinel", () => {
  it("keeps the Sentinel in this process, with no lock, when the data folder is in memory", async () => {
    const r = hostRig({ dir: null });
    const reply = await r.host.handle(get());
    assert.equal(reply.status, 200);
    assert.equal(settingsOf(reply.body).watch, false);
    await r.host.start();
    assert.equal(r.collectors.length, 1, "one Sentinel, made once");
    r.host.close();
  });

  it("takes the lock and runs the Sentinel here, and tells a second process that it is taken", async () => {
    const dir = temp();
    const first = hostRig({ dir });
    const second = hostRig({ dir });
    assert.equal((await first.host.handle(get())).status, 200);
    const refused = await second.host.handle(get());
    assert.equal(refused.status, 409);
    assert.match((refused.body as { error: string }).error, /another Ancilla process/);
    assert.equal(second.collectors.length, 0, "the second never made a Sentinel");
    first.host.close();
    assert.equal((await second.host.handle(get())).status, 200, "free again once the first lets go");
    second.host.close();
  });

  it("answers the saved settings without starting the Sentinel, so that a screen that only looks leaves nothing behind, and the live ones once it runs", async () => {
    const idle = hostRig();
    const reply = await idle.host.handle(get(`${PATH}/settings`));
    assert.equal(reply.status, 200);
    assert.deepEqual((reply.body as { settings: unknown }).settings, { watch: false, act: false, dryRun: false });
    assert.equal((reply.body as { supported: boolean }).supported, process.platform === "win32");
    assert.equal(idle.collectors.length, 0, "no Sentinel was made");
    assert.equal(existsSync(join(idle.dir as string, "instance.lock")), false, "no lock was taken");
    assert.equal(existsSync(join(idle.dir as string, "history.sqlite")), false, "and no history was opened");

    // Watch left on is read from the file too: the app can tell that it is on without being the one that starts it.
    const saved = hostRig({ watch: true });
    assert.equal(settingsOf((await saved.host.handle(get(`${PATH}/settings`))).body).watch, true);
    assert.equal(saved.collectors.length, 0);
    // Anything else asks the Sentinel itself, which is then made; from then on the settings are its own.
    assert.equal((await saved.host.handle(get(PATH))).status, 200);
    assert.equal(saved.collectors.length, 1);
    assert.equal(settingsOf((await saved.host.handle(get(`${PATH}/settings`))).body).watch, true);
    assert.equal(saved.collectors.length, 1, "and it is not made twice");
  });

  it("starts watching at boot only when Watch was left on", async () => {
    const off = hostRig();
    await off.host.start();
    assert.equal(off.collectors.length, 0, "nothing is opened for a Sentinel nobody asked for");
    const on = hostRig({ watch: true });
    await on.host.start();
    assert.ok(on.collectors[0]?.hooks, "the collector is running");
    on.host.close();
    assert.equal(on.collectors[0]?.hooks, null, "and stopped with the host");
  });

  it("attaches to the standalone Sentinel when it holds the lock, passes requests through, relays its events, and takes over if it goes away", async () => {
    const dir = temp();
    const standalone = new StandaloneSentinel({ dir, makeService: (emit) => quietService(dir, emit), standbyMs: 20 });
    cleanups.push(() => standalone.stop());
    await standalone.start();
    const r = hostRig({ dir });
    const patched = await r.host.handle(send("PATCH", `${PATH}/settings`, { act: true }));
    assert.equal(patched.status, 200);
    assert.equal(r.collectors.length, 0, "this process made no Sentinel of its own");
    assert.equal((await r.view()).owner, "standalone");
    assert.equal(settingsOf((await r.host.handle(get())).body).act, true, "the standalone Sentinel answered");
    await until("an event of the standalone Sentinel", async () => {
      await r.host.handle(send("PATCH", `${PATH}/settings`, { dryRun: true }));
      await r.host.handle(send("PATCH", `${PATH}/settings`, { dryRun: false }));
      return r.events.some((event) => event.reason === "settings");
    });
    await standalone.stop();
    // The next request finds nobody answering, looks again, and runs the Sentinel here, with the settings the other one saved.
    const later = await r.host.handle(get());
    assert.equal(later.status, 200);
    assert.equal(r.collectors.length, 1);
    assert.equal(settingsOf(later.body).act, true);
    assert.equal((await r.view()).owner, "this-app");
    r.host.close();
  });

  it("says why when the standalone Sentinel cannot be offered, and refuses to turn it on", async () => {
    const r = hostRig({ unavailable: "Use the installed app." });
    const view = await r.view();
    assert.equal(view.available, false);
    assert.equal(view.reason, "Use the installed app.");
    assert.equal(view.registered, false);
    const on = await r.standalone(true);
    assert.equal(on.status, 409);
    assert.equal((await r.host.handle(send("POST", `${PATH}/standalone`, {}))).status, 400, "it must say which way");
    assert.equal((await r.host.handle(send("POST", `${PATH}/standalone`, { enable: "yes" }))).status, 400);
    assert.equal((await r.host.handle(send("DELETE", `${PATH}/standalone`, {}))).status, 404);
    r.host.close();
  });

  it("turns on: registers, lets go of its own Sentinel, waits for the standalone one to take it, and attaches to it", async () => {
    const dir = temp();
    const registrar = new FakeRegistrar();
    let standalone: StandaloneSentinel | null = null;
    registrar.onStart = async () => {
      const started = new StandaloneSentinel({ dir, makeService: (emit) => quietService(dir, emit), standbyMs: 20 });
      standalone = started;
      cleanups.push(() => started.stop());
      await started.start();
    };
    const r = hostRig({ dir, registrar, watch: true });
    await r.host.start();
    assert.ok(r.collectors[0]?.hooks, "this process was watching");
    const on = await r.standalone(true);
    assert.equal(on.status, 200);
    assert.deepEqual(registrar.calls, ["install", "start"]);
    const view = (on.body as { standalone: StandaloneView }).standalone;
    assert.equal(view.owner, "standalone");
    assert.equal(view.registered, true);
    assert.equal(r.collectors[0]?.hooks, null, "this process stopped watching: only one Sentinel at a time");
    assert.equal(new InstanceLock({ dir, mode: "server" }).holder()?.mode, "standalone");
    assert.equal(settingsOf((await r.host.handle(get())).body).watch, true, "the answer comes from the standalone Sentinel");
    // And off again: the standalone Sentinel stops, the registration goes, and this process runs the Sentinel itself.
    (standalone as unknown as StandaloneSentinel).onStopRequested = () => void (standalone as unknown as StandaloneSentinel).stop();
    const off = await r.standalone(false);
    assert.equal(off.status, 200);
    assert.deepEqual(registrar.calls, ["install", "start", "remove"]);
    const restored = (off.body as { standalone: StandaloneView }).standalone;
    assert.equal(restored.owner, "this-app");
    assert.equal(restored.registered, false);
    assert.ok(r.collectors[1]?.hooks, "watching here again, as the person had it");
    r.host.close();
  });

  it("stays with its own Sentinel when the standalone one does not start in time, and says so", async () => {
    const registrar = new FakeRegistrar();
    const r = hostRig({ registrar, watch: true });
    await r.host.start();
    const reply = await r.standalone(true);
    assert.equal(reply.status, 409);
    assert.match((reply.body as { error: string }).error, /did not start in time/);
    assert.equal((await r.view()).owner, "this-app");
    assert.ok(r.collectors.at(-1)?.hooks, "still watching");
    assert.equal(registrar.registered, true, "the start at sign-in stays, so that it can still come up");
    r.host.close();
  });

  it("stays with its own Sentinel when the registration itself fails", async () => {
    const registrar = new FakeRegistrar();
    registrar.failInstall = "Access is denied";
    const r = hostRig({ registrar, watch: true });
    await r.host.start();
    await assert.rejects(() => r.standalone(true), /Access is denied/, "a failure that is not one of ours is not hidden");
    assert.deepEqual(registrar.calls, ["install"]);
    assert.ok(r.collectors[0]?.hooks, "nothing was let go of");
    r.host.close();
  });

  it("reports a registration made for another install as stale", async () => {
    const registrar = new FakeRegistrar();
    registrar.registered = true;
    registrar.stale = true;
    const r = hostRig({ registrar });
    const view = await r.view();
    assert.equal(view.stale, true);
    assert.equal(view.owner, "nobody", "nothing runs it yet");
    r.host.close();
  });
});
