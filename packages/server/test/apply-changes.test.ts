import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { applyChanges, stateOf, undoUnfinished, type FileChange } from "../src/orchestrator/applyChanges.js";

// A result reaches the user's project completely or not at all, whatever goes wrong on the way, and never at the cost
// of something that the user has just written.

const made: string[] = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
function temp(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `ancilla-apply-${name}-`));
  made.push(dir);
  return dir;
}
const posix = process.platform !== "win32";

function put(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    if (content.startsWith("-> ")) symlinkSync(content.slice(3), join(root, path));
    else writeFileSync(join(root, path), content);
  }
}
/** Every file, link and empty folder below a folder. */
function tree(root: string): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (folder: string): void => {
    const names = readdirSync(folder).sort();
    if (names.length === 0 && folder !== root) found[relative(root, folder).split(sep).join("/")] = "(empty folder)";
    for (const name of names) {
      const path = join(folder, name);
      const st = lstatSync(path);
      if (st.isDirectory()) walk(path);
      else found[relative(root, path).split(sep).join("/")] = st.isSymbolicLink() ? `-> ${readlinkSync(path)}` : readFileSync(path, "utf8");
    }
  };
  walk(root);
  return found;
}

const BEFORE: Record<string, string> = {
  "a.txt": "a\n",
  "b.txt": "b\n",
  "gone/deep/c.txt": "c\n",
  "notes": "a file that becomes a folder\n",
  "docs/one.md": "a folder that becomes a file\n",
  "keep/d.txt": "d\n",
  ...(posix ? { link: "-> a.txt" } : {}),
};
const AFTER: Record<string, string> = {
  "a.txt": "a, changed\n",
  "b.txt": "b, changed\n",
  "notes/today.md": "new\n",
  docs: "a file now\n",
  "keep/d.txt": "d\n",
  "new/folder/e.txt": "e\n",
  ...(posix ? { link: "-> b.txt" } : {}),
};

/** A project with `BEFORE` in it, and what makes `AFTER` of it. */
async function planned(): Promise<{ root: string; changes: FileChange[]; pending: string }> {
  const [root, source] = [temp("project"), temp("source")];
  put(root, BEFORE);
  mkdirSync(join(root, "empty"));
  put(source, AFTER);
  const changes: FileChange[] = [];
  for (const path of new Set([...Object.keys(BEFORE), ...Object.keys(AFTER)])) {
    if (BEFORE[path] === AFTER[path]) continue;
    const seen = path in BEFORE ? await stateOf(join(root, path)) : null;
    changes.push({ path, source: path in AFTER ? join(source, path) : null, seen, prune: true });
  }
  return { root, changes, pending: temp("pending") };
}
const before: Record<string, string> = { ...BEFORE, empty: "(empty folder)" };
const wanted: Record<string, string> = { ...AFTER, empty: "(empty folder)" };

const NAMES = ["rename", "link", "unlink", "mkdir", "rmdir", "copyFile", "symlink", "writeFile", "chmod", "rm", "open"] as const;
const real = Object.fromEntries(NAMES.map((name) => [name, fsp[name]])) as Record<(typeof NAMES)[number], (...args: unknown[]) => Promise<unknown>>;
const restore = (): void => void Object.assign(fsp, real);
afterEach(restore);

const underWay: Array<Promise<unknown>> = [];
/** From some call on, nothing that writes does anything or returns, as if the process had died there. */
function dieAfter(calls: number): Promise<"dead"> {
  let n = 0;
  return new Promise((resolve) => {
    for (const name of NAMES) {
      Object.assign(fsp, {
        [name]: (...args: unknown[]) => {
          n += 1;
          if (n <= calls) {
            const call = real[name](...args);
            underWay.push(call);
            return call;
          }
          resolve("dead");
          return new Promise(() => undefined);
        },
      });
    }
  });
}
/** What had begun before it "died" comes to its end, or else it would go on during the next start. */
async function settle(): Promise<void> {
  while (underWay.length > 0) await Promise.allSettled(underWay.splice(0));
  await new Promise((resolve) => setTimeout(resolve, posix ? 5 : 20));
}

describe("making changes to a project", () => {
  it("makes them all", async () => {
    const { root, changes, pending } = await planned();
    assert.deepEqual(await applyChanges(root, changes, pending), { applied: true });
    assert.deepEqual(tree(root), wanted);
    assert.deepEqual(readdirSync(pending), []);
  });

  it("puts everything back at the next start when it was cut off before it was on record, wherever that was", async () => {
    let completed = false;
    let cutOffLater = 0;
    for (let calls = 0; !completed; calls += posix ? 1 : 3) {
      const { root, changes, pending } = await planned();
      const record = join(temp("record"), "run-1");
      const isRecorded = (run: string): boolean => run === "run-1" && existsSync(record);
      const death = dieAfter(calls);
      const applying = applyChanges(root, changes, pending, { run: "run-1", record: () => fsp.writeFile(record, "") });
      completed = (await Promise.race([applying, death])) !== "dead";
      await settle();
      // The next start may be cut off, too.
      if (!completed && calls % 3 === 0) {
        await Promise.race([undoUnfinished(pending, undefined, isRecorded), dieAfter(calls % 7)]);
        await settle();
      }
      restore();
      await undoUnfinished(pending, undefined, isRecorded);
      assert.deepEqual(tree(root), isRecorded("run-1") ? wanted : before, `after ${calls} calls`);
      assert.deepEqual(readdirSync(pending), []);
      assert.ok(calls < 500);
      if (!completed && isRecorded("run-1")) cutOffLater += 1;
    }
    if (posix) assert.ok(cutOffLater > 0, "it was also cut off right after it was on record");
  });

  it("puts everything back when it cannot be recorded", async () => {
    const { root, changes, pending } = await planned();
    const record = async (): Promise<void> => {
      assert.deepEqual(Object.fromEntries(Object.entries(tree(root)).filter(([path]) => !path.startsWith(".ancilla-apply-"))), wanted);
      throw new Error("database or disk is full");
    };
    const result = await applyChanges(root, changes, pending, { run: "run-1", record });
    assert.deepEqual(result, { applied: false, path: null, reason: "database or disk is full", changedMeanwhile: false });
    assert.deepEqual(tree(root), before);
  });

  it("leaves alone what the user has written since it was cut off", async () => {
    const { root, changes, pending } = await planned();
    // It gets as far as replacing that file.
    const death = new Promise<"dead">((resolve) => {
      Object.assign(fsp, {
        rename: async (from: string, to: string) => {
          await real.rename(from, to);
          if (String(to) !== join(root, "a.txt")) return undefined;
          void dieAfter(0);
          resolve("dead");
          return new Promise(() => undefined);
        },
      });
    });
    assert.equal(await Promise.race([applyChanges(root, changes, pending), death]), "dead");
    await settle();
    restore();
    writeFileSync(join(root, "a.txt"), "written by the user since\n");
    const said: string[] = [];
    await undoUnfinished(pending, (message) => said.push(message));
    const { "a.txt": a, ...others } = tree(root);
    assert.equal(a, "written by the user since\n");
    const left = Object.keys(others).filter((path) => path.startsWith(".ancilla-apply-"));
    assert.ok(left.some((path) => others[path] === "a\n"), "what it replaced is still there");
    assert.match(said.join("\n"), /were left alone; what they replaced is in/);
    for (const path of left) delete others[path];
    const { "a.txt": _, ...rest } = before;
    assert.deepEqual(others, rest);
  });

  it("gives way to an edit that comes after the check", async () => {
    const { root, changes, pending } = await planned();
    writeFileSync(join(root, "b.txt"), "just saved by the user\n");
    const result = await applyChanges(root, changes, pending);
    assert.deepEqual(result, { applied: false, path: "b.txt", reason: "edited a moment ago", changedMeanwhile: true });
    assert.deepEqual(tree(root), { ...before, "b.txt": "just saved by the user\n" });
  });

  it("gives way to an edit at the very moment that the file is replaced", async () => {
    const { root, changes, pending } = await planned();
    Object.assign(fsp, {
      rename: async (from: string, to: string) => {
        // An editor that writes into the file it has open.
        if (String(to) === join(root, "a.txt") && String(from).includes("new-")) writeFileSync(to, "typed by the user\n");
        return real.rename(from, to);
      },
    });
    const result = await applyChanges(root, changes, pending);
    assert.equal(result.applied, false);
    assert.deepEqual(tree(root), { ...before, "a.txt": "typed by the user\n" });
  });

  it("keeps the user's file when its folder is on another disk and that disk is full", async () => {
    const { root, changes, pending } = await planned();
    const table = join(root, "keep", "d.txt");
    const source = join(temp("source"), "d");
    writeFileSync(source, "d, much longer\n");
    const elsewhere = (path: unknown): boolean => String(path).startsWith(join(root, "keep"));
    const fail = (code: string): never => {
      throw Object.assign(new Error(code), { code });
    };
    Object.assign(fsp, {
      rename: async (from: string, to: string) => (elsewhere(from) === elsewhere(to) ? real.rename(from, to) : fail("EXDEV")),
      link: async (from: string, to: string) => (elsewhere(from) === elsewhere(to) ? real.link(from, to) : fail("EXDEV")),
      copyFile: async (from: string, to: string) => {
        if (!elsewhere(to)) return real.copyFile(from, to);
        writeFileSync(to, "d, mu");
        return fail("ENOSPC");
      },
    });
    const result = await applyChanges(root, [...changes, { path: "keep/d.txt", source, seen: await stateOf(table) }], pending);
    assert.deepEqual(result, { applied: false, path: "keep/d.txt", reason: "the disk is full", changedMeanwhile: false });
    assert.deepEqual(tree(root), before);
  });

  it("does not write through a link to another place", async () => {
    const { root, changes, pending } = await planned();
    const outside = temp("outside");
    symlinkSync(outside, join(root, "new"), "junction");
    const start = tree(root);
    const result = await applyChanges(root, changes, pending);
    assert.deepEqual(result, { applied: false, path: "new/folder/e.txt", reason: "new is a link to another place", changedMeanwhile: false });
    assert.deepEqual([tree(root), readdirSync(outside)], [start, []]);
  });

  it("does not take a file for a folder that has its name in other letters", async () => {
    const { root, pending } = await planned();
    const source = join(temp("source"), "x");
    writeFileSync(source, "x");
    const result = await applyChanges(root, ["Assets", "assets/icon"].map((path) => ({ path, source, seen: null })), pending);
    const ignoresCase = existsSync(join(root, "A.TXT"));
    assert.equal(result.applied, !ignoresCase);
    if (ignoresCase) assert.deepEqual(tree(root), before);
  });

  it("refuses a path outside the project", async () => {
    const { root, pending } = await planned();
    const source = join(temp("source"), "x");
    writeFileSync(source, "x");
    for (const path of ["../x", "a/../../x", root]) {
      const result = await applyChanges(root, [{ path, source, seen: null }], pending);
      assert.equal(result.applied === false && result.reason, "it lies outside the project", path);
    }
  });
});
