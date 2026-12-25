import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, type TestContext } from "node:test";
import type { CandidatePatchBundle, TxnRunHandle } from "@ancilla/daemon";
import { runVerifyExec } from "../src/assistant/tasks.js";
import { NodeWorkspaceTxnManager } from "../src/orchestrator/workspaceTxn.js";
import { waitFor } from "./harness.js";

// A command that tests or verifies something is answered by its own exit, not when the last process that it started
// lets go of its output.

const posixOnly = { skip: process.platform === "win32" };

/** What a process that is left behind runs. It writes `armed` once it is ready for a request to stop. */
const LEFTOVER = `
const { writeFileSync } = require("node:fs");
const [marks, onStop, test, original] = process.argv.slice(1);
if (onStop === "ignores") process.on("SIGTERM", () => {});
if (onStop === "restores") process.on("SIGTERM", () => { writeFileSync(test, original); process.exit(); });
writeFileSync(marks + "/armed", "");
setTimeout(() => {}, 600_000);
`;

/**
 * `leave.mjs <marks> <group> <output> <onStop> [exit code]` leaves a process running and exits once that is ready. With
 * `restores`, it first changes the project's test and leaves the process to undo that when asked to stop.
 */
const LEAVE = `
import { spawn } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
const [marks, group, output, onStop, exitCode = "0"] = process.argv.slice(2);
let test = "", original = "";
if (onStop === "restores") {
  test = resolve("test/basic.test.mjs");
  original = readFileSync(test, "utf8");
  chmodSync(test, 0o644);
  writeFileSync(test, "// weakened\\n");
}
const args = ["-e", ${JSON.stringify(LEFTOVER)}, marks, onStop, test, original];
const left = spawn(process.execPath, args, { cwd: marks, stdio: output, detached: group === "own" });
left.unref();
writeFileSync(marks + "/left.pid", left.pid + "\\n");
const waiting = setInterval(() => existsSync(marks + "/armed") && clearInterval(waiting), 10);
process.exitCode = Number(exitCode);
console.log("check done");
`;

/** `wait.mjs <marks>` exits once `go` is there. */
const WAIT = `
import { existsSync, writeFileSync } from "node:fs";
const [marks] = process.argv.slice(2);
writeFileSync(marks + "/check.pid", process.pid + "\\n");
const waiting = setInterval(() => {
  if (!existsSync(marks + "/go")) return;
  clearInterval(waiting);
  console.log("check done");
}, 10);
`;

/** `hang.mjs <marks>` does not exit by itself in the time that a test takes. */
const HANG = `
import { writeFileSync } from "node:fs";
writeFileSync(process.argv[2] + "/check.pid", process.pid + "\\n");
setTimeout(() => {}, 600_000);
`;

/** The process ID written to `file`, once the whole line is there. */
function pidIn(file: string): number | undefined {
  if (!existsSync(file)) return undefined;
  const line = /^(\d+)\n/.exec(readFileSync(file, "utf8"));
  return line ? Number(line[1]) : undefined;
}

/** Whether a process has ended, even if nothing has collected it yet. */
function hasEnded(pid: number): boolean {
  try {
    if (process.platform !== "win32") {
      return execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim().startsWith("Z");
    }
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

/** Blocks the event loop until `done`, so that no timer and no exit is heard of before then. */
function holdEventLoop(done: () => boolean): void {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const giveUp = Date.now() + 60_000;
  while (!done() && Date.now() < giveUp) Atomics.wait(pause, 0, 0, 20);
  // A moment for the news of an exit to arrive.
  Atomics.wait(pause, 0, 0, 100);
}

/**
 * The answer, or a failure after `seconds`. It is no measure of speed: an answer that waits for what a command left
 * running takes many times as long, and a test should say so instead of hanging.
 */
async function within<T>(seconds: number, answer: Promise<T>): Promise<T> {
  let limit: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    limit = setTimeout(() => reject(new Error(`no answer within ${seconds} s: still waiting for what the command left?`)), seconds * 1000);
  });
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(limit);
  }
}

let base: string;
before(() => {
  base = mkdtempSync(join(tmpdir(), "ancilla-exit-"));
});
after(async () => {
  // Windows holds a folder for a moment after the process in it has ended, and only the async removal waits that out.
  await rm(base, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
});

/** A new folder for a test's notes. Whatever its command left running is ended with the test. */
function newMarks(t: TestContext): string {
  const marks = mkdtempSync(join(base, "marks-"));
  t.after(() => {
    for (const name of ["left.pid", "check.pid"]) {
      const pid = pidIn(join(marks, name));
      try {
        if (pid && !hasEnded(pid)) process.kill(pid, "SIGKILL");
      } catch {
        /* it ended by itself just now */
      }
    }
  });
  return marks;
}

describe("runHarborCheck: the test command's own exit, and what it leaves running", () => {
  const nothingChanged: CandidatePatchBundle = {
    leaseId: "start",
    slot: "start",
    filesModified: [],
    filesAdded: [],
    filesDeleted: [],
    patchBytes: "",
    nonTestPatchBytes: "",
    candidateTree: null,
    touchedBaselineTests: [],
    suspiciousTestPatterns: [],
    diffHash: "",
  };
  let txn: NodeWorkspaceTxnManager;
  let run: TxnRunHandle;

  before(async () => {
    const project = join(base, "project");
    mkdirSync(join(project, "test"), { recursive: true });
    writeFileSync(join(project, "test", "basic.test.mjs"), "// The project's own test.\n");
    writeFileSync(join(project, "leave.mjs"), LEAVE);
    writeFileSync(join(project, "wait.mjs"), WAIT);
    writeFileSync(join(project, "hang.mjs"), HANG);
    // Without a sandbox, which only some Linux machines have: the same everywhere, and the notes can be read.
    txn = new NodeWorkspaceTxnManager({ dataDir: join(base, "data"), stageBaseDir: join(base, "stage"), bwrapAvailableOverride: false });
    run = await txn.beginRun({ runId: "run-exit", repoRoot: project, preferredMode: "nongit-shadow" });
  });
  after(async () => {
    await txn.endRun(run);
  });

  const check = (args: string[], timeoutMs?: number) =>
    txn.runHarborCheck({ run, candidate: nothingChanged, stage: "E_strict", command: [process.execPath, ...args], timeoutMs });

  // In a group of its own nothing stops it, so the answer must not wait for it.
  it("answers with the command's exit while a process out of its reach still holds the output", async (t) => {
    const marks = newMarks(t);
    const result = await within(60, check(["leave.mjs", marks, "own", "inherit", "stays"]));
    assert.deepEqual(
      { status: result.status, exitCode: result.exitCode, output: result.outputExcerpt },
      { status: "passed", exitCode: 0, output: "check done" },
    );
    assert.equal(hasEnded(pidIn(join(marks, "left.pid"))!), false, "the answer came while it was still running");
  });

  const leftovers = [
    { that: "holds the output", output: "inherit", onStop: "stays" },
    { that: "holds no pipe", output: "ignore", onStop: "stays" },
    { that: "ignores the request to stop", output: "inherit", onStop: "ignores" },
  ];
  for (const { that, output, onStop } of leftovers) {
    it(`ends a process left in the command's group before the copy is checked, one that ${that}`, posixOnly, async (t) => {
      const marks = newMarks(t);
      const verify = txn.verifyHostIntegrity.bind(txn);
      let checked = false;
      // Where the copy and the project are checked. What the command left must not be able to write by then.
      t.mock.method(txn, "verifyHostIntegrity", async (...args: Parameters<typeof verify>) => {
        await waitFor(() => hasEnded(pidIn(join(marks, "left.pid"))!), "the left process to end before the check", 30_000);
        checked = true;
        return verify(...args);
      });
      const result = await within(60, check(["leave.mjs", marks, "group", output, onStop]));
      assert.equal(result.status, "passed", result.outputExcerpt);
      assert.equal(checked, true);
    });
  }

  it("gives what the command left no chance to put back a test that was changed", posixOnly, async (t) => {
    const marks = newMarks(t);
    // It holds the output, so a process that were merely asked to stop would have finished before the check.
    const result = await within(60, check(["leave.mjs", marks, "group", "inherit", "restores"]));
    assert.equal(result.status, "tampered", result.outputExcerpt);
    assert.deepEqual(result.tamperedPaths, ["test/basic.test.mjs"]);
  });

  it("does not call a command timed out that had exited before a stalled event loop got to its time limit", async (t) => {
    const marks = newMarks(t);
    const pidFile = join(marks, "check.pid");
    let held = false;
    // The command waits for `go`, so it cannot end before the loop is held. Held from an immediate, the loop comes to
    // the time limit before it hears that the command has ended.
    const watch = setInterval(() => {
      if (pidIn(pidFile) === undefined) return;
      clearInterval(watch);
      const seen = Date.now();
      setImmediate(() => {
        writeFileSync(join(marks, "go"), "");
        holdEventLoop(() => Date.now() - seen > 5_000 && hasEnded(pidIn(pidFile)!));
        held = true;
      });
    }, 10);
    t.after(() => clearInterval(watch));

    const result = await within(60, check(["wait.mjs", marks], 5_000));
    assert.equal(held, true);
    assert.deepEqual({ status: result.status, output: result.outputExcerpt }, { status: "passed", output: "check done" });
  });

  it("still stops a command that runs past its time limit", async (t) => {
    const marks = newMarks(t);
    const result = await within(60, check(["hang.mjs", marks], 5_000));
    assert.equal(result.status, "error", result.outputExcerpt);
    assert.match(result.outputExcerpt ?? "", /timed out after 5000 ms/);
    await waitFor(() => hasEnded(pidIn(join(marks, "check.pid"))!), "the command to be stopped", 30_000);
  });
});

describe("runVerifyExec: the command's own exit", () => {
  it("answers with it while a process that the command left still holds the output", async (t) => {
    const marks = newMarks(t);
    writeFileSync(join(marks, "leave.mjs"), LEAVE);
    // The command has a limit of 60 s, at which the answer used to come.
    const result = await within(30, runVerifyExec(process.execPath, ["leave.mjs", marks, "own", "inherit", "stays", "3"], marks));
    assert.deepEqual(result, { exitCode: 3, output: "check done" });
    assert.equal(hasEnded(pidIn(join(marks, "left.pid"))!), false, "it is not stopped, and was not waited for");
  });
});
