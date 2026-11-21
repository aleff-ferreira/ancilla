import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { InstanceLock, LOCK_FILE, STALE_MS, type LockMode } from "../src/sentinel/lock.js";

/**
 * One Sentinel at a time. Every lock here shares one folder and one fake clock, and "processes" are told apart by the pid each
 * lock claims; whether one is alive is the test's to say.
 */

const folders: string[] = [];
const temp = (): string => {
  const folder = mkdtempSync(join(tmpdir(), "sentinel-lock-"));
  folders.push(folder);
  return folder;
};
after(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

function world() {
  const dir = temp();
  const clock = { t: Date.UTC(2026, 10, 21, 12, 0, 0) };
  const dead = new Set<number>();
  const lock = (pid: number, mode: LockMode = "server"): InstanceLock => new InstanceLock({ dir, mode, pid, now: () => clock.t, alive: (other) => !dead.has(other) });
  return { dir, clock, dead, lock };
}

describe("the single-instance lock", () => {
  it("is taken by the first and refused to the second, who is told who holds it", () => {
    const w = world();
    const a = w.lock(100, "standalone");
    const b = w.lock(200);
    assert.deepEqual(a.tryAcquire(), { ok: true });
    const refused = b.tryAcquire();
    assert.equal(refused.ok, false);
    if (!refused.ok) {
      assert.equal(refused.holder?.pid, 100);
      assert.equal(refused.holder?.mode, "standalone");
    }
    assert.equal(a.holds(), true);
    assert.equal(b.holds(), false);
    assert.equal(b.holder()?.pid, 100);
  });

  it("is let go of, and then the other can take it", () => {
    const w = world();
    const a = w.lock(100);
    const b = w.lock(200);
    a.tryAcquire();
    a.release();
    assert.equal(a.holds(), false);
    assert.equal(b.holder(), null);
    assert.deepEqual(b.tryAcquire(), { ok: true });
  });

  it("stays held by an owner that keeps saying so, however long it runs", () => {
    const w = world();
    const a = w.lock(100);
    const b = w.lock(200);
    a.tryAcquire();
    for (let i = 0; i < 20; i++) {
      w.clock.t += STALE_MS - 1000;
      assert.equal(a.beat(), true);
      assert.equal(b.tryAcquire().ok, false);
    }
  });

  it("is taken over from an owner that went silent, and the old owner learns it lost", () => {
    const w = world();
    const a = w.lock(100);
    const b = w.lock(200);
    a.tryAcquire();
    w.clock.t += STALE_MS + 1;
    assert.equal(b.holder(), null, "silent for too long");
    assert.deepEqual(b.tryAcquire(), { ok: true });
    assert.equal(a.beat(), false, "the machine was suspended and woke to find another owner");
    assert.equal(a.holds(), false);
    // The old owner letting go must not take the new owner's lock away.
    a.release();
    assert.equal(w.lock(300).tryAcquire().ok, false);
  });

  it("is not removed by an owner that lets go after another took it over", () => {
    const w = world();
    const a = w.lock(100);
    const b = w.lock(200);
    a.tryAcquire();
    w.clock.t += STALE_MS + 1;
    assert.deepEqual(b.tryAcquire(), { ok: true });
    // The old owner was suspended and has not beaten since: it still believes the lock is its own.
    assert.equal(a.holds(), true);
    a.release();
    assert.equal(w.lock(300).holder()?.pid, 200, "the new owner's lock is still there");
  });

  it("is taken over at once from an owner whose process is gone", () => {
    const w = world();
    const a = w.lock(100);
    const b = w.lock(200);
    a.tryAcquire();
    w.dead.add(100);
    assert.deepEqual(b.tryAcquire(), { ok: true });
  });

  it("goes to exactly one of several that find it stale at the same time", () => {
    const w = world();
    const old = w.lock(1);
    old.tryAcquire();
    w.clock.t += STALE_MS + 1;
    const rivals = [10, 11, 12, 13, 14, 15].map((pid) => w.lock(pid));
    const results = rivals.map((rival) => rival.tryAcquire());
    assert.equal(results.filter((result) => result.ok).length, 1);
    assert.deepEqual(readdirSync(w.dir).filter((name) => name.startsWith(LOCK_FILE)), [LOCK_FILE], "no file of the takeover is left behind");
  });

  it("treats a file that cannot be read as a lock being written, until it has sat there for a long time", () => {
    const w = world();
    const file = join(w.dir, LOCK_FILE);
    writeFileSync(file, "");
    const b = w.lock(200);
    utimesSync(file, new Date(w.clock.t), new Date(w.clock.t));
    assert.equal(b.tryAcquire().ok, false, "just created");
    const old = new Date(w.clock.t - STALE_MS - 5000);
    utimesSync(file, old, old);
    assert.deepEqual(b.tryAcquire(), { ok: true }, "left by a process that died between creating and writing it");
    assert.equal(JSON.parse(readFileSync(file, "utf8")).pid, 200);
  });

  it("carries the port the standalone Sentinel listens on, and keeps it across beats", () => {
    const w = world();
    const a = w.lock(100, "standalone");
    a.tryAcquire();
    assert.equal(a.holder()?.port, null);
    a.setPort(54321);
    w.clock.t += 5000;
    a.beat();
    const seen = w.lock(200).holder();
    assert.equal(seen?.port, 54321);
    assert.equal(seen?.beatAt, w.clock.t);
  });

  it("runs the beats on a timer, and says once if the lock was lost", async () => {
    const w = world();
    const a = w.lock(100);
    a.tryAcquire();
    let lost = 0;
    const stop = a.keep(() => void lost++, 10);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(lost, 0);
    w.clock.t += STALE_MS + 1;
    w.lock(200).tryAcquire();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(lost, 1);
    stop();
  });
});
