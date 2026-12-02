import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { SentinelHost } from "../src/sentinel/host.js";
import { folders, get, PATH, Quiet, quietService, send } from "./sentinel-attach-fixtures.js";

const { temp, clean } = folders("sentinel-host-");
/** Whatever a test started is stopped when the file is done, even if the test failed half way: a timer or a server left running would keep the run alive. */
const cleanups: Array<() => Promise<void> | void> = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  clean();
});

function hostRig(options: { dir?: string | null; watch?: boolean } = {}) {
  const dir = options.dir === undefined ? temp() : options.dir;
  const logs: string[] = [];
  const collectors: Quiet[] = [];
  if (dir && options.watch) writeFileSync(join(dir, "settings.json"), JSON.stringify({ watch: true, act: false, dryRun: false }));
  const makeService = () => {
    const collector = new Quiet();
    collectors.push(collector);
    return quietService(dir, collector);
  };
  const host = new SentinelHost({ dir, makeService, log: (line) => void logs.push(line) });
  cleanups.push(() => host.close());
  return { dir, host, logs, collectors };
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

  it("rejects legacy background requests without creating a watcher or a lock", async () => {
    const r = hostRig();
    for (const request of [get(`${PATH}/standalone`), send("POST", `${PATH}/standalone`, { enable: true })]) {
      assert.equal((await r.host.handle(request)).status, 410);
    }
    assert.equal(r.collectors.length, 0);
    assert.equal(existsSync(join(r.dir as string, "instance.lock")), false);
  });
});
