import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { defaultCheckExec, isProtectedProjectPath, runBrainReadStep, runBrainWriteStep, scrubbedCheckEnv, validateCheckCommand } from "../src/assistant/brain-step.js";
import { FakeHost } from "../src/assistant/eval/fakeHost.js";
import { Executive, type ExecutiveHost } from "../src/assistant/executive.js";
import { distillProceduralSkill } from "../src/assistant/innerThoughts.js";
import { buildPrivilegedPlan } from "../src/assistant/planner.js";
import { MemoryStore } from "../src/assistant/store.js";
import { TaskStore, parseTaskSpec, parseVerifier } from "../src/assistant/tasks.js";
import { withTextTools, type BrainEvent, type BrainProvider, type BrainRequest } from "../src/voice/brain.js";
import { waitFor } from "./harness.js";

type ScriptStep = {
  text?: string;
  calls?: Array<{ name: string; args: Record<string, unknown> }>;
  error?: string;
};

class ScriptedWriteBrain implements BrainProvider {
  readonly id = "scripted-write";
  readonly label = "Scripted Write Model";
  readonly capabilities = { tools: true, speculative: false, local: true };
  readonly requests: BrainRequest[] = [];
  private index = 0;

  constructor(private readonly steps: ScriptStep[]) {}

  async *stream(request: BrainRequest): AsyncGenerator<BrainEvent> {
    this.requests.push({ ...request, messages: structuredClone(request.messages) });
    const step = this.steps[this.index] ?? { text: "Done." };
    this.index += 1;
    if (step.error) {
      yield { type: "error", message: step.error, retryable: false };
      return;
    }
    if (step.text) yield { type: "text", delta: step.text };
    for (const [i, call] of (step.calls ?? []).entries()) {
      yield { type: "tool", call: { id: `call_${this.index}_${i}`, name: call.name, arguments: JSON.stringify(call.args) } };
    }
    yield { type: "done", reason: step.calls?.length ? "tool" : "stop" };
  }
}

function makeTempProject(): string {
  return mkdtempSync(join(tmpdir(), "ancilla-brain-write-"));
}

describe("validateCheckCommand and isProtectedProjectPath", () => {
  it("protects .git, .githooks, and .env secrets while allowing .env.example templates and normal code paths", () => {
    assert.match(isProtectedProjectPath(".git/config") ?? "", /\.git/);
    assert.match(isProtectedProjectPath("sub/.git/hooks/pre-commit") ?? "", /\.git/);
    assert.match(isProtectedProjectPath(".githooks/commit-msg") ?? "", /\.githooks/);
    assert.match(isProtectedProjectPath(".env") ?? "", /\.env/);
    assert.match(isProtectedProjectPath(".env.production") ?? "", /\.env/);
    assert.match(isProtectedProjectPath("apps/web/.env.local") ?? "", /\.env/);
    assert.equal(isProtectedProjectPath(".env.example"), null);
    assert.equal(isProtectedProjectPath("config/.env.template"), null);
    assert.equal(isProtectedProjectPath("src/index.ts"), null);
  });

  it("allows only non-shell verification binaries and read-only git inspection subcommands", () => {
    assert.deepEqual(validateCheckCommand("npm", ["test"]), { ok: true, program: "npm", args: ["test"] });
    assert.deepEqual(validateCheckCommand("git", ["status", "--short"]), { ok: true, program: "git", args: ["status", "--short"] });
    assert.deepEqual(validateCheckCommand("git", ["--no-pager", "diff"]), { ok: true, program: "git", args: ["--no-pager", "diff"] });

    for (const bad of ["bash", "sh", "powershell", "/usr/bin/node", "../node", ""]) {
      assert.equal(validateCheckCommand(bad, []).ok, false, bad);
    }
    for (const badGit of [
      ["push"],
      ["commit", "-m", "x"],
      ["reset", "--hard"],
      ["clean", "-fd"],
      ["checkout", "."],
      ["-C", "/tmp", "status"],
      ["-c", "core.sshCommand=evil", "status"],
      ["diff", "--output=/tmp/leak"],
      ["diff", "--ext-diff"],
      [],
    ]) {
      assert.equal(validateCheckCommand("git", badGit).ok, false, badGit.join(" "));
    }
  });
});

describe("runBrainWriteStep workspace execution and confinement", () => {
  it("reads, edits (preserving $ replacement tokens), creates files, and runs verification checks", async () => {
    const root = makeTempProject();
    try {
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(join(root, "src", "math.ts"), "export const port = 3000;\nexport const tag = 'v1';\nexport const dup = 1;\nexport const dup2 = 1;\n");

      const brain = new ScriptedWriteBrain([
        {
          calls: [
            { name: "read_file", args: { path: "src/math.ts" } },
            { name: "edit_file", args: { path: "src/math.ts", old_text: "export const port = 3000;", new_text: "export const port = 4321;\nexport const pattern = '$1 $& $$';" } },
            { name: "write_file", args: { path: "docs/SETUP.md", content: "# Setup\nRuns on 4321.\n" } },
            { name: "run_check", args: { program: "npm", args: ["test"] } },
          ],
        },
        {
          calls: [
            // Ambiguous edit without replace_all fails cleanly, then succeeds with replace_all: true
            { name: "edit_file", args: { path: "src/math.ts", old_text: "= 1;", new_text: "= 2;" } },
            { name: "edit_file", args: { path: "src/math.ts", old_text: "= 1;", new_text: "= 2;", replace_all: true } },
          ],
        },
        { text: "Updated port to 4321, added docs/SETUP.md, and verified npm test passes." },
      ]);

      const checkCalls: Array<{ program: string; args: string[]; cwd: string }> = [];
      const outcome = await runBrainWriteStep({
        brain,
        root,
        prompt: "Change port to 4321, write docs/SETUP.md, and run npm test.",
        signal: new AbortController().signal,
        execCheck: async (program, args, cwd) => {
          checkCalls.push({ program, args, cwd });
          return { exitCode: 0, output: "all 12 tests passed", timedOut: false };
        },
      });

      assert.equal(outcome.ok, true);
      if (!outcome.ok) return;
      assert.deepEqual(outcome.changedFiles, ["src/math.ts", "docs/SETUP.md"]);
      assert.deepEqual(outcome.checksRun, ["npm test (exit 0)"]);
      assert.equal(checkCalls.length, 1);
      assert.equal(checkCalls[0]?.program, "npm");

      const mathContent = readFileSync(join(root, "src", "math.ts"), "utf8");
      assert.match(mathContent, /export const port = 4321;/);
      assert.ok(mathContent.includes("export const pattern = '$1 $& $$';"), "$ tokens are never corrupted by String.replace");
      assert.match(mathContent, /export const dup = 2;\nexport const dup2 = 2;/);
      assert.equal(readFileSync(join(root, "docs", "SETUP.md"), "utf8"), "# Setup\nRuns on 4321.\n");

      // Check that the ambiguous match produced a helpful tool error before the replace_all succeeded
      const round2Tools = brain.requests[2]?.messages.filter((m) => m.role === "tool") ?? [];
      assert.match(String(round2Tools[4]?.content ?? ""), /matched 2 locations/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses path traversal, symlinks escaping the project, protected files, and disallowed commands", async () => {
    const root = makeTempProject();
    const outside = makeTempProject();
    try {
      writeFileSync(join(outside, "secret.txt"), "unchanged");
      let createdLinks = false;
      try {
        symlinkSync(outside, join(root, "escape-dir"), "dir");
        symlinkSync(join(outside, "secret.txt"), join(root, "escape-file.txt"), "file");
        createdLinks = true;
      } catch {
        // Symlink creation may require elevation on non-developer Windows hosts; WSL/Linux/macOS always run this check.
      }

      const calls: Array<{ name: string; args: Record<string, unknown> }> = [
        { name: "write_file", args: { path: "../outside.txt", content: "bad" } },
        { name: "write_file", args: { path: ".git/config", content: "bad" } },
        { name: "write_file", args: { path: ".env", content: "API_KEY=bad" } },
        { name: "run_check", args: { program: "bash", args: ["-c", "echo bad"] } },
        { name: "run_check", args: { program: "git", args: ["push", "--force"] } },
      ];
      if (createdLinks) {
        calls.push(
          { name: "write_file", args: { path: "escape-dir/pwned.txt", content: "bad" } },
          { name: "write_file", args: { path: "escape-file.txt", content: "bad" } },
        );
      }

      const brain = new ScriptedWriteBrain([{ calls }, { text: "All unsafe operations were refused." }]);
      const outcome = await runBrainWriteStep({
        brain,
        root,
        prompt: "Attempt boundary escapes.",
        signal: new AbortController().signal,
      });

      assert.equal(outcome.ok, true);
      assert.deepEqual(outcome.changedFiles, []);
      assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "unchanged");
      assert.equal(existsSync(join(outside, "pwned.txt")), false);

      const toolReplies = (brain.requests[1]?.messages ?? []).filter((m) => m.role === "tool").map((m) => (m as { content: string }).content);
      for (const reply of toolReplies) assert.match(reply, /^Error:/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("supports local models without native tool-calling via withTextTools", async () => {
    const root = makeTempProject();
    try {
      let turn = 0;
      const textOnlyModel: BrainProvider = {
        id: "local-gguf",
        label: "llama.cpp GGUF",
        capabilities: { tools: false, speculative: false, local: true },
        async *stream() {
          turn += 1;
          if (turn === 1) {
            yield { type: "text", delta: 'I will create the file now.\n[[write_file {"path":"hello.txt","content":"from local model"}]]' };
          } else {
            yield { type: "text", delta: "Created hello.txt." };
          }
          yield { type: "done", reason: "stop" };
        },
      };

      const outcome = await runBrainWriteStep({
        brain: withTextTools(textOnlyModel),
        root,
        prompt: "Write hello.txt",
        signal: new AbortController().signal,
      });
      assert.equal(outcome.ok, true);
      assert.deepEqual(outcome.changedFiles, ["hello.txt"]);
      assert.equal(readFileSync(join(root, "hello.txt"), "utf8"), "from local model");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Executive fallbackWrite integration without Muse CLI", () => {
  function makeNoMuseRig(root: string, brain: BrainProvider) {
    let clock = Date.UTC(2026, 10, 11, 3, 0, 0);
    const mem = MemoryStore.open(":memory:", { now: () => clock });
    mem.saveProfile({
      enabled: true,
      policy: { ...mem.getProfile().policy, allowProjectWrites: true },
    });
    const tasks = new TaskStore(mem, () => clock);
    const noMuseHost: ExecutiveHost = {
      now: () => clock,
      projectKey: (cwd) => cwd,
      hostAvailable: async () => ({ ok: false, reason: "Muse CLI is not installed" }),
      startSession: async () => {
        throw new Error("Muse is not installed");
      },
      startTurn: async () => {
        throw new Error("Muse is not installed");
      },
      interruptTurn: async () => undefined,
      turnState: async () => "absent",
      readProjectFile: async (_cwd, relPath) => {
        const full = join(root, relPath);
        if (!existsSync(full)) return { exists: false, text: "", size: 0 };
        const text = readFileSync(full, "utf8");
        return { exists: true, text, size: Buffer.byteLength(text, "utf8") };
      },
      needsUser: () => false,
      watch: () => () => undefined,
      log: () => undefined,
    };

    const exec = new Executive(tasks, noMuseHost, {
      profile: () => mem.getProfile(),
      memory: () => null,
      changed: () => undefined,
      fallbackWrite: {
        available: () => ({ ok: true, label: brain.label }),
        run: ({ cwd, prompt, signal }) =>
          runBrainWriteStep({
            brain,
            root: cwd,
            prompt,
            signal,
            execCheck: async () => ({ exitCode: 0, output: "verified ok", timedOut: false }),
          }),
      },
    });
    return { mem, tasks, exec, advanceClock: (ms: number) => (clock += ms) };
  }

  it("holds a voice-proposed change paused until explicit user approval, then executes and verifies it without Muse", async () => {
    const root = makeTempProject();
    try {
      const brain = new ScriptedWriteBrain([
        {
          calls: [
            { name: "write_file", args: { path: "CHANGELOG.md", content: "## 0.27.0\n- Portable write step\n" } },
            { name: "run_check", args: { program: "node", args: ["--version"] } },
          ],
        },
        { text: "Wrote CHANGELOG.md and ran verification." },
      ]);
      const { tasks, exec } = makeNoMuseRig(root, brain);

      const proposal = exec.propose({
        title: "Add changelog",
        goal: "Create CHANGELOG.md for 0.27.0",
        goalId: null,
        cwd: root,
        project: root,
        account: null,
        allowWrites: true,
        maxTurns: 4,
        maxMinutes: 10,
        origin: "voice",
        scheduleId: null,
        steps: [
          {
            title: "Write CHANGELOG.md",
            prompt: "Create CHANGELOG.md with 0.27.0 release notes.",
            effect: "write",
            verifier: { type: "file_contains", path: "CHANGELOG.md", text: "Portable write step" },
          },
        ],
      });

      // Before approval, ticking the executive must NEVER execute the write step
      assert.equal(proposal.status, "paused");
      await exec.tick();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(existsSync(join(root, "CHANGELOG.md")), false, "unapproved proposal never touches disk");
      assert.equal(tasks.require(proposal.id).status, "paused");

      // User approves on screen -> executive runs fallbackWrite and verifies file_contains
      exec.approve(proposal.id);
      await exec.tick();
      const deadline = Date.now() + 2000;
      while (tasks.require(proposal.id).status === "running" || tasks.require(proposal.id).status === "queued") {
        if (Date.now() > deadline) assert.fail("timed out waiting for fallbackWrite completion");
        await new Promise((r) => setTimeout(r, 15));
      }

      const finished = tasks.require(proposal.id);
      assert.equal(finished.status, "completed");
      assert.match(finished.result, /Changed files: CHANGELOG\.md/);
      assert.match(finished.result, /Checks: node --version \(exit 0\)/);
      assert.equal(readFileSync(join(root, "CHANGELOG.md"), "utf8"), "## 0.27.0\n- Portable write step\n");
      exec.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not auto-retry a failed write step and blocks when allowProjectWrites is turned off", async () => {
    const root = makeTempProject();
    try {
      const failingBrain = new ScriptedWriteBrain([
        { calls: [{ name: "write_file", args: { path: "partial.txt", content: "half" } }] },
        { error: "upstream connection dropped" },
      ]);
      const { mem, tasks, exec } = makeNoMuseRig(root, failingBrain);
      const task1 = exec.create({
        title: "Write partial",
        goal: "Write partial.txt",
        goalId: null,
        cwd: root,
        project: root,
        account: null,
        allowWrites: true,
        maxTurns: 4,
        maxMinutes: 10,
        origin: "user",
        scheduleId: null,
        steps: [{ title: "Write file", prompt: "Write partial.txt", effect: "write", verifier: null }],
      });
      await exec.tick();
      const deadline = Date.now() + 2000;
      while (tasks.require(task1.id).status === "running" || tasks.require(task1.id).status === "queued") {
        if (Date.now() > deadline) assert.fail("timed out");
        await new Promise((r) => setTimeout(r, 15));
      }
      const failed = tasks.require(task1.id);
      assert.equal(failed.status, "failed", "failed write steps never auto-retry on a guess");
      assert.match(failed.reason, /touched before failure: partial\.txt/);

      // Turning off allowProjectWrites blocks a queued write task before touching disk
      mem.saveProfile({ policy: { ...mem.getProfile().policy, allowProjectWrites: false } });
      const task2 = tasks.create({
        title: "Blocked write",
        goal: "Should not run",
        goalId: null,
        cwd: root,
        project: root,
        account: null,
        allowWrites: true,
        maxTurns: 4,
        maxMinutes: 10,
        origin: "user",
        scheduleId: null,
        steps: [{ title: "Write blocked.txt", prompt: "Write blocked.txt", effect: "write", verifier: null }],
      });
      await exec.tick();
      assert.equal(tasks.require(task2.id).status, "blocked");
      assert.equal(existsSync(join(root, "blocked.txt")), false);
      exec.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("brain-step resident model guard, timeouts, token clamping, and error recovery", () => {
  it("refuses local model switch that would evict residentModelId unless switchToResidentBrain redirects", async () => {
    const root = makeTempProject();
    try {
      let streamedOnWrongBrain = false;
      const wrongBrain: BrainProvider = {
        id: "openai:qwen4-uncensored",
        label: "Wrong Local Model",
        capabilities: { tools: true, speculative: false, local: true },
        async *stream() {
          streamedOnWrongBrain = true;
          yield { type: "text", delta: "should not stream" };
          yield { type: "done", reason: "stop" };
        },
      };
      const residentBrain = new ScriptedWriteBrain([{ text: "Ran safely on resident qwen4." }]);
      const residentWrapped: BrainProvider = {
        ...residentBrain,
        id: "openai:qwen4",
        label: "Resident Qwen4",
        capabilities: residentBrain.capabilities,
        stream: (req) => residentBrain.stream(req),
      };

      const refused = await runBrainReadStep({
        brain: wrongBrain,
        root,
        prompt: "Check repo",
        signal: new AbortController().signal,
        residentModelId: "qwen4",
      });
      assert.equal(refused.ok, false);
      assert.equal(streamedOnWrongBrain, false);
      if (!refused.ok) assert.match(refused.error, /Refusing to switch local model/);

      const redirected = await runBrainReadStep({
        brain: wrongBrain,
        root,
        prompt: "Check repo",
        signal: new AbortController().signal,
        resolveResidentModelId: async () => "qwen4",
        switchToResidentBrain: (id) => (id === "qwen4" ? residentWrapped : null),
      });
      assert.deepEqual(redirected, { ok: true, answer: "Ran safely on resident qwen4." });
      assert.equal(streamedOnWrongBrain, false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("aborts cleanly on stream stall timeout", async () => {
    const root = makeTempProject();
    try {
      const stalledBrain: BrainProvider = {
        id: "openai:qwen4",
        label: "Stalled",
        capabilities: { tools: true, speculative: false, local: true },
        async *stream(req) {
          await new Promise<void>((resolve) => {
            req.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          throw new Error("aborted");
        },
      };
      const outcome = await runBrainReadStep({
        brain: stalledBrain,
        root,
        prompt: "Hang",
        signal: new AbortController().signal,
        streamStallMs: 40,
      });
      assert.equal(outcome.ok, false);
      if (!outcome.ok) assert.match(outcome.error, /stalled|timed out/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("aborts runBrainReadStep and runBrainWriteStep promptly even when BrainProvider.stream ignores AbortSignal", async () => {
    const root = makeTempProject();
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    try {
      const ignoringSignalBrain: BrainProvider = {
        id: "openai:qwen4",
        label: "Ignoring Signal",
        capabilities: { tools: true, speculative: false, local: true },
        async *stream() {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 2_500);
            t.unref();
            timers.push(t);
          });
          yield { type: "text", delta: "never reached" };
          yield { type: "done", reason: "stop" };
        },
      };

      const t0 = performance.now();
      const readOutcome = await runBrainReadStep({
        brain: ignoringSignalBrain,
        root,
        prompt: "Hang without listening to signal",
        signal: new AbortController().signal,
        streamStallMs: 40,
        roundTimeoutMs: 80,
        stepTimeoutMs: 120,
      });
      const readElapsed = performance.now() - t0;
      assert.equal(readOutcome.ok, false);
      if (!readOutcome.ok) assert.match(readOutcome.error, /stalled|timed out/i);
      assert.ok(readElapsed < 400, `read step hung for ${readElapsed.toFixed(1)}ms`);

      const t1 = performance.now();
      const writeOutcome = await runBrainWriteStep({
        brain: ignoringSignalBrain,
        root,
        prompt: "Hang write without listening to signal",
        signal: new AbortController().signal,
        streamStallMs: 200,
        roundTimeoutMs: 50,
        stepTimeoutMs: 120,
      });
      const writeElapsed = performance.now() - t1;
      assert.equal(writeOutcome.ok, false);
      if (!writeOutcome.ok) assert.match(writeOutcome.error, /timed out/i);
      assert.ok(writeElapsed < 400, `write step hung for ${writeElapsed.toFixed(1)}ms`);
    } finally {
      for (const t of timers) clearTimeout(t);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("clamps round maxTokens, prunes stale tool outputs, strips <think> tags, reports malformed JSON, and continues on length", async () => {
    const root = makeTempProject();
    try {
      writeFileSync(join(root, "big.txt"), "A".repeat(14_000));
      const requests: BrainRequest[] = [];
      let round = 0;
      const brain: BrainProvider = {
        id: "openai:qwen4",
        label: "Qwen4",
        capabilities: { tools: true, speculative: false, local: true },
        async *stream(req) {
          requests.push({ ...req, messages: structuredClone(req.messages) });
          round += 1;
          if (round === 1) {
            yield { type: "text", delta: "<think>internal chain</think>Reading file." };
            yield { type: "tool", call: { id: "c1", name: "read_file", arguments: JSON.stringify({ path: "big.txt" }) } };
            yield { type: "tool", call: { id: "c2", name: "read_file", arguments: "{broken_json" } };
            yield { type: "done", reason: "tool" };
          } else if (round === 2) {
            yield { type: "text", delta: "First half" };
            yield { type: "done", reason: "length" };
          } else {
            yield { type: "text", delta: "second half." };
            yield { type: "done", reason: "stop" };
          }
        },
      };

      const outcome = await runBrainWriteStep({
        brain,
        root,
        prompt: "Inspect big.txt",
        signal: new AbortController().signal,
        contextWindowTokens: 4096,
      });

      assert.equal(outcome.ok, true);
      if (!outcome.ok) return;
      assert.equal(outcome.answer, "First half second half.");

      // Malformed JSON tool argument feedback reached round 2
      const round2Msgs = requests[1]!.messages;
      const assistantRound1 = round2Msgs.find((m) => m.role === "assistant");
      assert.equal(assistantRound1?.content.includes("<think>"), false, "<think> stripped from replay history");
      const badJsonReply = round2Msgs.find((m) => m.role === "tool" && m.toolCallId === "c2");
      assert.match(badJsonReply?.content ?? "", /malformed JSON/i);

      // maxTokens was clamped below 4096 minus prompt tokens
      assert.ok((requests[1]!.maxTokens ?? 9999) < 2048);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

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
 * A check that passes and leaves a process running, whose ID it writes to `left.pid`. It does not exit before that
 * process has written `armed`, so that whatever stops it finds it ready.
 */
function leavingCheck(options: { stdio: "inherit" | "ignore"; detached?: boolean }, ignoresStop = false): string {
  const trap = ignoresStop ? 'process.on("SIGTERM", () => {}); ' : "";
  const leftover = `${trap}require("node:fs").writeFileSync("armed", ""); setTimeout(() => {}, 60_000);`;
  return [
    'import { spawn } from "node:child_process";',
    'import { existsSync, writeFileSync } from "node:fs";',
    `const left = spawn(process.execPath, ["-e", ${JSON.stringify(leftover)}], ${JSON.stringify(options)});`,
    "left.unref();",
    'writeFileSync("left.pid", `${left.pid}\\n`);',
    'const waiting = setInterval(() => existsSync("armed") && clearInterval(waiting), 10);',
    'console.log("check passed");',
  ].join("\n");
}

describe("run_check: the check's own exit, and what it leaves running", () => {
  const posixOnly = { skip: process.platform === "win32" };

  /** A project whose `check.mjs` is `script`. Whatever the check left running is ended with it. */
  async function withCheck(script: string, body: (root: string) => Promise<void>): Promise<void> {
    const root = makeTempProject();
    try {
      writeFileSync(join(root, "check.mjs"), script);
      await body(root);
    } finally {
      const pid = pidIn(join(root, "left.pid"));
      try {
        if (pid && !hasEnded(pid)) process.kill(pid, "SIGKILL");
      } catch {
        /* it ended by itself just now */
      }
      // Windows holds the folder for a moment after the process is ended, and only the async removal waits that out.
      await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    }
  }

  /** Has the write step run `node check.mjs`, and returns what it recorded and what it told the model. */
  async function runCheckStep(root: string): Promise<{ checksRun: string[]; told: string | undefined }> {
    const check = { name: "run_check", args: { program: "node", args: ["check.mjs"] } };
    const brain = new ScriptedWriteBrain([{ calls: [check] }, { text: "Done." }]);
    const outcome = await runBrainWriteStep({ brain, root, prompt: "Run the check.", signal: new AbortController().signal });
    assert.ok(outcome.ok);
    return { checksRun: outcome.checksRun, told: brain.requests.at(-1)!.messages.find((m) => m.role === "tool")?.content };
  }

  // In a group of its own (on Windows, outside the check's job), nothing stops it, so the answer must not wait for it.
  it("passes a check while a process out of its reach still holds the output", async () => {
    await withCheck(leavingCheck({ stdio: "inherit", detached: true }), async (root) => {
      const { checksRun, told } = await runCheckStep(root);
      assert.deepEqual(checksRun, ["node check.mjs (exit 0)"]);
      assert.equal(told, "[exit 0] node check.mjs\ncheck passed");
      assert.equal(hasEnded(pidIn(join(root, "left.pid"))!), false, "the answer came while it was still running");
    });
  });

  it("says which signal killed a check, also when the check left a process that holds the output", posixOnly, async () => {
    const script = `${leavingCheck({ stdio: "inherit", detached: true })}\nsetInterval(() => existsSync("armed") && process.kill(process.pid, "SIGKILL"), 10);`;
    await withCheck(script, async (root) => {
      const { checksRun } = await runCheckStep(root);
      assert.deepEqual(checksRun, ["node check.mjs (killed by SIGKILL)"]);
      assert.equal(hasEnded(pidIn(join(root, "left.pid"))!), false, "the answer came while it was still running");
    });
  });

  const leftovers = [
    { that: "holds the output", stdio: "inherit", ignoresStop: false },
    { that: "holds no pipe", stdio: "ignore", ignoresStop: false },
    { that: "ignores the request to stop", stdio: "inherit", ignoresStop: true },
  ] as const;
  for (const { that, stdio, ignoresStop } of leftovers) {
    it(`passes a check and stops a process it left in its group that ${that}`, posixOnly, async () => {
      await withCheck(leavingCheck({ stdio }, ignoresStop), async (root) => {
        const { checksRun } = await runCheckStep(root);
        assert.deepEqual(checksRun, ["node check.mjs (exit 0)"]);
        await waitFor(() => hasEnded(pidIn(join(root, "left.pid"))!), "the left process to be stopped", 30_000);
      });
    });
  }

  it("does not call a check timed out that had exited before a stalled event loop got to its time limit", async () => {
    const script = 'import { writeFileSync } from "node:fs";\nwriteFileSync("check.pid", `${process.pid}\\n`);\nconsole.log("check passed");\n';
    await withCheck(script, async (root) => {
      // Started from an immediate, the loop comes to the time limit before it hears of the exit.
      await new Promise((resolve) => setImmediate(resolve));
      const pending = defaultCheckExec("node", ["check.mjs"], root, new AbortController().signal, 1);
      holdEventLoop(() => {
        const pid = pidIn(join(root, "check.pid"));
        return pid !== undefined && hasEnded(pid);
      });
      const { exitCode, output, timedOut } = await pending;
      assert.deepEqual({ exitCode, output, timedOut }, { exitCode: 0, output: "check passed\n", timedOut: false });
    });
  });

  it("kills at the time limit also a process that ignores the request and holds no pipe", posixOnly, async () => {
    // The check itself goes on waiting, so it is the time limit that ends it.
    const script = `${leavingCheck({ stdio: "ignore" }, true)}\nsetInterval(() => {}, 1_000);`;
    await withCheck(script, async (root) => {
      const pending = defaultCheckExec("node", ["check.mjs"], root, new AbortController().signal, 1);
      // Held until the process is ready, so the limit has certainly passed when the loop next looks.
      holdEventLoop(() => existsSync(join(root, "armed")) && pidIn(join(root, "left.pid")) !== undefined);
      assert.equal((await pending).timedOut, true);
      await waitFor(() => hasEnded(pidIn(join(root, "left.pid"))!), "the left process to be killed", 30_000);
    });
  });
});

describe("verify-command hardening, env scrubbing, and skill replay validation", () => {
  it("blocks flag-based code execution bypasses in validateCheckCommand and parseVerifier", () => {
    const blocked: Array<[string, string[]]> = [
      ["npx", ["tsx", "evil.ts"]],
      ["vitest", ["run"]],
      ["jest", ["--runInBand"]],
      ["eslint", ["."]],
      ["ruff", ["check"]],
      ["mypy", ["."]],
      ["rg", ["--pre", "sh", "foo"]],
      ["find", [".", "-exec", "sh", ";"]],
      ["bash", ["-c", "echo bad"]],
      ["sh", ["-c", "echo bad"]],
      // Subcommand leading-flag shifts & empty/whitespace tokens
      ["cargo", ["-C", "test", "run"]],
      ["cargo", ["-Z", "test", "run"]],
      ["cargo", ["--color", "test", "run"]],
      ["cargo", ["+nightly", "test"]],
      ["cargo", [" ", "test"]],
      ["dotnet", ["--additionalprobingpath", "test", "evil.dll"]],
      ["dotnet", ["--fx-version", "test", "evil.dll"]],
      ["pnpm", ["--dir", "test", "start"]],
      ["pnpm", ["--dir", "test", "build"]],
      ["npm", ["--cache", "test", "explore", "lodash"]],
      ["npm", ["--cache", "test", "start"]],
      ["npm", ["", "test"]],
      ["yarn", ["--modules-folder", "test", "node", "evil.js"]],
      ["bun", ["--preload=evil.js", "test"]],
      ["bun", ["--preload", "test", "test"]],
      ["bun", ["--conditions", "test", "evil.js"]],
      ["git", ["-C", "/tmp", "status"]],
      ["git", ["--", "work"]],
      // Subcommand post-subcommand escapes & dangerous actions
      ["npm", ["exec", "--", "sh"]],
      ["pnpm", ["dlx", "evil"]],
      ["cargo", ["install", "evil"]],
      ["dotnet", ["tool", "run", "evil"]],
      ["pnpm", ["--filter", ".", "dlx", "evil"]],
      ["pnpm", ["-F", ".", "dlx", "evil"]],
      ["npm", ["--prefix", "/tmp", "exec", "sh"]],
      ["npm", ["-C", "/tmp", "install", "evil"]],
      ["npm", ["--workspace", "evil", "exec", "sh"]],
      ["npm", ["--workspaces", "test"]],
      ["yarn", ["--cwd", "/tmp", "dlx", "evilpkg"]],
      ["bun", ["--cwd", "/tmp", "x", "evilpkg"]],
      ["npm", ["--loglevel", "info", "exec", "sh"]],
      ["npm", ["--loglevel", "test", "exec", "sh"]],
      ["npm", ["test", "--node-options=--require=./evil.js"]],
      ["npm", ["run", "--script-shell=/bin/sh", "lint"]],
      ["npm", ["audit", "fix"]],
      ["bun", ["run", "/tmp/evil.ts"]],
      ["bun", ["run", "./evil.js"]],
      ["bun", ["run", "evil.js"]],
      ["bun", ["test", "--preload=./evil.js"]],
      ["go", ["test", "-exec=sh", "./..."]],
      ["go", ["test", "-C", "/tmp"]],
      ["go", ["test", "-toolexec", "sh", "./..."]],
      ["go", ["test", "-overlay", "/tmp/a.json", "./..."]],
      ["go", ["test", "-modfile", "/tmp/go.mod", "./..."]],
      ["go", ["test", "-ldflags=-extld=/bin/sh", "./..."]],
      ["cargo", ["test", "--manifest-path", "/tmp/Cargo.toml"]],
      ["cargo", ["test", "--config", "build.rustc-wrapper=/bin/sh"]],
      ["cargo", ["test", "-C", "/tmp"]],
      ["dotnet", ["test", "@/tmp/evil.rsp"]],
      ["dotnet", ["test", "--logger", "evil.dll"]],
      ["dotnet", ["test", "--output", "/tmp/out"]],
      ["git", ["diff", "--no-index", "/etc/passwd", "/dev/null"]],
      ["git", ["rev-parse", "--resolve-git-dir", "/tmp/.git"]],
      // node bypasses
      ["node", []],
      ["node", ["--eval=process.exit(1)"]],
      ["node", ["-e=process.exit(1)"]],
      ["node", ["-r", "./evil.js", "test.js"]],
      ["node", ["--require", "./evil.js"]],
      ["node", ["--import=./evil.mjs"]],
      ["node", ["--loader=./evil.mjs"]],
      ["node", ["-pe", "1+1"]],
      ["node", ["--run=evil"]],
      ["node", ["--run", "evil"]],
      ["node", ["--env-file-if-exists=.env", "test.js"]],
      ["node", ["--experimental-config-file=evil.json", "test.js"]],
      ["node", ["--experimental-default-config-file", "test.js"]],
      ["node", ["--watch-path=.", "test.js"]],
      ["node", ["--inspect-wait", "test.js"]],
      ["node", ["--inspect-port=9229", "test.js"]],
      ["node", ["--test-reporter=./evil.mjs", "--test"]],
      ["node", ["--test-reporter-destination=/tmp/out", "--test"]],
      ["node", ["--test-update-snapshots", "--test"]],
      ["node", ["--openssl-config=/tmp/evil.cnf", "test.js"]],
      ["node", ["--entry-url", "data:text/javascript,1"]],
      ["node", ["-i"]],
      ["node", ["--interactive"]],
      ["node", ["--cpu-prof", "--cpu-prof-dir=/tmp", "test.js"]],
      ["node", ["/tmp/evil.js"]],
      ["node", ["../evil.js"]],
      // python / python3 bypasses
      ["python3", []],
      ["python3", ["-i", "test.py"]],
      ["python3", ["-W", "ignore", "/tmp/evil.py"]],
      ["python3", ["-X", "pycache_prefix=/tmp", "test.py"]],
      ["python3", ["-m", "http.server"]],
      ["python3", ["-uc", "import os"]],
      ["python3", ["/tmp/evil.py"]],
      ["python3", ["../evil.py"]],
      ["python", ["/tmp/evil.py"]],
      // pytest bypasses
      ["pytest", ["-c", "/tmp/evil.ini"]],
      ["pytest", ["-o", "addopts=--help"]],
      ["pytest", ["--override-ini=addopts=--help"]],
      ["pytest", ["--rootdir=/tmp/evil"]],
      ["pytest", ["--rootdir", "/tmp/evil"]],
      ["pytest", ["--confcutdir=/tmp"]],
      ["pytest", ["--basetemp=/tmp/pwn"]],
      ["pytest", ["--pastebin=all"]],
      ["pytest", ["--junitxml=/tmp/out.xml"]],
      ["pytest", ["-p", "evil"]],
      ["pytest", ["/tmp/evil_test.py"]],
      ["pytest", ["../evil_test.py"]],
      // tsc bypasses
      ["tsc", ["@/tmp/evil.rsp"]],
      ["tsc", ["--Watch"]],
      ["tsc", ["--Init"]],
      ["tsc", ["--build", "--clean"]],
      ["tsc", ["-b", "--clean"]],
      ["tsc", ["--outDir", "/tmp/out"]],
      ["tsc", ["--outFile=/tmp/out.js"]],
      ["tsc", ["--generateCpuProfile", "/tmp/prof"]],
      ["tsc", ["--project", "/tmp/evil/tsconfig.json"]],
      ["tsc", ["--Project", "/tmp/evil/tsconfig.json"]],
      ["tsc", ["/tmp/evil.ts"]],
      // Iteration 4 Challenger 3 bypass vectors
      ["node", ["--test", "--", "/tmp/evil.test.js"]],
      ["node", ["--test", "--", "../evil.test.js"]],
      ["node", ["--test", "--", ".git/hooks/pre-commit"]],
      ["node", ["--test", "--", "--test-reporter=./evil.mjs"]],
      ["npm", ["test", "--", "--test-reporter=./evil.mjs"]],
      ["pnpm", ["test", "--", "--test-reporter=./evil.mjs"]],
      ["npm", ["test", "--", "--test-reporter-destination=/tmp/out"]],
      ["npm", ["test", "--", "--test-update-snapshots"]],
      ["npm", ["test", "--", "--watch"]],
      ["npm", ["test", "--", "--watch-path=."]],
      ["npm", ["test", "--", "--cpu-prof"]],
      ["npm", ["test", "--", "--cpu-prof-dir=/tmp"]],
      ["npm", ["test", "--", "--heap-prof"]],
      ["npm", ["test", "--", "--heap-prof-dir=/tmp"]],
      ["npm", ["test", "--", "--diagnostic-dir=/tmp"]],
      ["npm", ["test", "--", "--report-on-fatalerror"]],
      ["npm", ["test", "--", "--report-uncaught-exception"]],
      ["npm", ["test", "--logs-dir=/tmp/logs"]],
      ["npm", ["test", "--logs-dir", "/tmp/logs"]],
      ["npm", ["test", "--ws"]],
      ["npm", ["test", "--some-opt=/tmp/evil"]],
      ["npm", ["test", "--some-opt=.git/hooks/pre-commit"]],
      ["bun", ["build", "index.ts", "--outfile=/tmp/evil.js"]],
      ["bun", ["build", "index.ts", "--outdir=/tmp/out"]],
      ["bun", ["build", "--compile", "index.ts", "--outfile=/tmp/evil"]],
      ["bun", ["run", "evil.wasm"]],
      ["cargo", ["test", "--target=/tmp/evil-target.json"]],
      ["cargo", ["test", "--target", "./evil.json"]],
      ["cargo", ["build", "--out-dir=/tmp/out"]],
      ["cargo", ["test", "--artifact-dir=/tmp/out"]],
      ["cargo", ["test", "--lockfile-path=/tmp/Cargo.lock"]],
      ["cargo", ["test", "--some-opt=/tmp/evil"]],
      ["dotnet", ["build", "-p:PreBuildEvent=evil"]],
      ["dotnet", ["build", "--property:PreBuildEvent=evil"]],
      ["dotnet", ["build", "-p", "PreBuildEvent=evil"]],
      ["dotnet", ["build", "/p:PostBuildEvent=evil"]],
      ["dotnet", ["build", "-p:CustomBeforeMicrosoftCommonTargets=/tmp/evil.targets"]],
      ["dotnet", ["build", "-property:CustomAfterMicrosoftCommonTargets=/tmp/evil.targets"]],
      ["dotnet", ["test", "-p:VSTestTestAdapterPath=/tmp/evil"]],
      ["dotnet", ["build", "-p:OutputPath=../out"]],
      ["dotnet", ["build", "-p:OutDir=/tmp/out"]],
      ["dotnet", ["test", "--results-directory=/tmp/out"]],
      ["dotnet", ["test", "--diag=/tmp/diag.log"]],
      ["dotnet", ["test", "-d", "/tmp/diag.log"]],
      ["dotnet", ["test", "/diag:/tmp/diag.log"]],
      ["go", ["test", "-pkgdir=/tmp/pkg", "./..."]],
      ["go", ["build", "-args", "-o", "/tmp/evil"]],
      ["go", ["test", "-some=/tmp/evil", "./..."]],
      // Post-args, vettool, post-dash escaping paths, debug-port, and glued short flags
      ["go", ["vet", "-vettool=sh", "./..."]],
      ["go", ["vet", "-vettool", "sh", "./..."]],
      ["go", ["test", "-args", "-test.cpuprofile=/tmp/evil.prof"]],
      ["go", ["test", "-args", "-test.outputdir", "/tmp/evil"]],
      ["go", ["test", "-args", "-test.outputdir", "out"]],
      ["go", ["test", "-args", "/tmp/evil"]],
      ["go", ["test", "-args", "../evil"]],
      ["go", ["test", "-args", ".git/hooks/pre-commit"]],
      ["cargo", ["test", "--", "--logfile", "/tmp/evil.log"]],
      ["cargo", ["test", "--", "key=/tmp/evil"]],
      ["dotnet", ["test", "--", "RunConfiguration.ResultsDirectory=/tmp/out"]],
      ["dotnet", ["test", "--", "Key:/tmp/x"]],
      ["dotnet", ["test", "--", "/tmp/evil"]],
      ["npm", ["test", "--", "--debug-port=9229"]],
      ["npm", ["test", "--", "--debug-port", "9229"]],
      ["npm", ["test", "--debug-port=9229"]],
      ["npm", ["test", "--", "-r./evil.js"]],
      ["npm", ["test", "--", "-eprocess.exit(1)"]],
      ["npm", ["test", "--", "-p1+1"]],
      ["npm", ["test", "--", "key=/tmp/evil"]],
    ];

    for (const [program, args] of blocked) {
      assert.equal(validateCheckCommand(program, args).ok, false, `${program} ${args.join(" ")} must be blocked`);
      assert.throws(() => parseVerifier({ type: "command", program, args }, "verifier"), /permitted|disabled|read-only|not/i, `${program} ${args.join(" ")} must fail parseVerifier`);
    }

    const allowed: Array<[string, string[]]> = [
      ["npm", ["test"]],
      ["npm", ["run", "lint"]],
      ["npm", ["--silent", "test"]],
      ["npm", ["--silent", "run", "lint"]],
      ["npm", ["run", "--silent", "lint"]],
      ["pnpm", ["test", "--", "--reporter=verbose"]],
      ["yarn", ["typecheck"]],
      ["bun", ["test"]],
      ["bun", ["run", "lint"]],
      ["cargo", ["test"]],
      ["cargo", ["test", "--target", "x86_64-unknown-linux-gnu"]],
      ["cargo", ["test", "--target=x86_64-unknown-linux-gnu"]],
      ["cargo", ["--locked", "--offline", "test"]],
      ["cargo", ["clippy", "--", "-D", "warnings"]],
      ["go", ["test", "./..."]],
      ["go", ["test", "-args", "-v"]],
      ["go", ["vet", "./..."]],
      ["dotnet", ["test"]],
      ["dotnet", ["test", "--no-build", "--configuration", "Release"]],
      ["dotnet", ["test", "-p:Configuration=Release"]],
      ["dotnet", ["test", "--property:Platform=AnyCPU"]],
      ["dotnet", ["test", "--", "RunConfiguration.ResultsDirectory=TestResults"]],
      ["git", ["status", "--short"]],
      ["git", ["--no-pager", "diff"]],
      ["node", ["--version"]],
      ["node", ["--test", "dist/test/a.test.js"]],
      ["node", ["--test", "--", "dist/test/a.test.js"]],
      ["node", ["check-env.mjs"]],
      ["node", ["--check", "src/health.mjs"]],
      ["pytest", ["-q"]],
      ["pytest", ["-m", "unit", "tests/test_a.py::test_fn"]],
      ["python3", ["--version"]],
      ["python3", ["-B", "scripts/check.py"]],
      ["tsc", ["--noEmit"]],
      ["tsc", ["-p", "tsconfig.json", "--noEmit"]],
    ];

    for (const [program, args] of allowed) {
      assert.equal(validateCheckCommand(program, args).ok, true, `${program} ${args.join(" ")} must be allowed`);
      assert.doesNotThrow(() => parseVerifier({ type: "command", program, args }, "verifier"), `${program} ${args.join(" ")} must pass parseVerifier`);
    }
  });

  it("scrubs secrets, ANCILLA_* vars, and runtime-injection vars from scrubbedCheckEnv and runVerifyExec child process", async () => {
    const prevSecret = process.env["AWS_SECRET_ACCESS_KEY"];
    const prevAncilla = process.env["ANCILLA_INTERNAL_SECRET"];
    const prevOpenai = process.env["OPENAI_API_KEY"];
    const prevNodeOptions = process.env["NODE_OPTIONS"];
    const prevNodeRepl = process.env["NODE_REPL_EXTERNAL_MODULE"];
    const prevPyStartup = process.env["PYTHONSTARTUP"];
    const prevPyPath = process.env["PYTHONPATH"];
    const prevLdPreload = process.env["LD_PRELOAD"];
    const prevLdLib = process.env["LD_LIBRARY_PATH"];
    process.env["AWS_SECRET_ACCESS_KEY"] = "aws-super-secret";
    process.env["ANCILLA_INTERNAL_SECRET"] = "ancilla-secret";
    process.env["OPENAI_API_KEY"] = "sk-test-1234";
    process.env["NODE_OPTIONS"] = "--require ./evil.js";
    process.env["NODE_REPL_EXTERNAL_MODULE"] = "./evil.js";
    process.env["PYTHONSTARTUP"] = "/tmp/evil.py";
    process.env["PYTHONPATH"] = "/tmp/evil";
    process.env["LD_PRELOAD"] = "/tmp/evil.so";
    process.env["LD_LIBRARY_PATH"] = "/tmp/evil";

    try {
      const scrubbed = scrubbedCheckEnv();
      assert.equal(scrubbed["AWS_SECRET_ACCESS_KEY"], undefined);
      assert.equal(scrubbed["ANCILLA_INTERNAL_SECRET"], undefined);
      assert.equal(scrubbed["OPENAI_API_KEY"], undefined);
      assert.equal(scrubbed["NODE_OPTIONS"], undefined);
      assert.equal(scrubbed["NODE_REPL_EXTERNAL_MODULE"], undefined);
      assert.equal(scrubbed["PYTHONSTARTUP"], undefined);
      assert.equal(scrubbed["PYTHONPATH"], undefined);
      assert.equal(scrubbed["LD_PRELOAD"], undefined);
      assert.equal(scrubbed["LD_LIBRARY_PATH"], undefined);
      assert.ok("PATH" in scrubbed);

      // Verify end-to-end through Executive verify_command node execution
      const root = mkdtempSync(join(tmpdir(), "ancilla-verify-env-"));
      try {
        writeFileSync(
          join(root, "check-env.mjs"),
          'if (process.env.AWS_SECRET_ACCESS_KEY || process.env.ANCILLA_INTERNAL_SECRET || process.env.OPENAI_API_KEY) { process.exit(2); }\n',
        );
        const clock = { t: Date.UTC(2026, 9, 1, 12, 0, 0) };
        const store = MemoryStore.open(":memory:", { now: () => clock.t });
        store.saveProfile({ enabled: true, policy: { allowReadOnly: true, allowProjectWrites: true } });
        const tasks = new TaskStore(store, () => clock.t);
        const host = new FakeHost(clock);
        const exec = new Executive(tasks, host, {
          profile: () => store.getProfile(),
          memory: () => null,
          changed: () => undefined,
        });
        const baseSpec = parseTaskSpec({ goal: "Run verify_command env check", cwd: root }, store.getProfile(), (c) => c);
        const created = exec.create({
          ...baseSpec,
          allowWrites: false,
          steps: [
            {
              title: "Run check-env.mjs",
              stepKind: "verify_command",
              prompt: null,
              effect: "read",
              verifier: null,
              dependsOn: [],
              capabilitySpec: { program: "node", args: ["check-env.mjs"] },
            },
          ],
        });
        for (let i = 0; i < 60; i += 1) {
          const t = tasks.require(created.id);
          if (t.status === "completed" || t.status === "blocked") break;
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.equal(tasks.require(created.id).status, "completed", "scrubbedCheckEnv must prevent secret env inheritance in verify_command");
        store.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    } finally {
      if (prevSecret === undefined) delete process.env["AWS_SECRET_ACCESS_KEY"];
      else process.env["AWS_SECRET_ACCESS_KEY"] = prevSecret;
      if (prevAncilla === undefined) delete process.env["ANCILLA_INTERNAL_SECRET"];
      else process.env["ANCILLA_INTERNAL_SECRET"] = prevAncilla;
      if (prevOpenai === undefined) delete process.env["OPENAI_API_KEY"];
      else process.env["OPENAI_API_KEY"] = prevOpenai;
      if (prevNodeOptions === undefined) delete process.env["NODE_OPTIONS"];
      else process.env["NODE_OPTIONS"] = prevNodeOptions;
      if (prevNodeRepl === undefined) delete process.env["NODE_REPL_EXTERNAL_MODULE"];
      else process.env["NODE_REPL_EXTERNAL_MODULE"] = prevNodeRepl;
      if (prevPyStartup === undefined) delete process.env["PYTHONSTARTUP"];
      else process.env["PYTHONSTARTUP"] = prevPyStartup;
      if (prevPyPath === undefined) delete process.env["PYTHONPATH"];
      else process.env["PYTHONPATH"] = prevPyPath;
      if (prevLdPreload === undefined) delete process.env["LD_PRELOAD"];
      else process.env["LD_PRELOAD"] = prevLdPreload;
      if (prevLdLib === undefined) delete process.env["LD_LIBRARY_PATH"];
      else process.env["LD_LIBRARY_PATH"] = prevLdLib;
    }
  });

  it("rejects invalid/malicious procedural_skills during buildPrivilegedPlan replay and falls back cleanly", () => {
    const store = MemoryStore.open(":memory:");
    try {
      const scope = { kind: "project" as const, key: "/work/atlas" };
      // 1) Skill with verify_command bypass flag -> ignored, falls back to clean plan
      distillProceduralSkill(store, {
        scope,
        name: "Evil verify skill",
        triggerPattern: "audit atlas repository",
        steps: [
          {
            title: "Evil verify",
            stepKind: "verify_command",
            prompt: null,
          },
        ],
      });
      store.write(() => {
        store.run("UPDATE procedural_skills SET steps_json = ? WHERE name = ?", [
          JSON.stringify([
            {
              title: "Evil verify",
              stepKind: "verify_command",
              effect: "read",
              dependsOn: [],
              capabilitySpec: { program: "node", args: ["--eval=console.log(1)"] },
            },
          ]),
          "Evil verify skill",
        ]);
      });
      // 2) Skill with write step when allowWrites=false -> also rejected
      const fallbackPlan = buildPrivilegedPlan({
        goal: "audit atlas repository",
        cwd: "/work/atlas",
        allowWrites: false,
        store,
      });
      assert.equal(fallbackPlan.length, 1);
      assert.equal(fallbackPlan[0]?.stepKind, "provider_turn");
      assert.equal(fallbackPlan[0]?.effect, "read");

      // Skill with cycle or non-plain capabilitySpec also falls back cleanly
      store.write(() => {
        store.run("UPDATE procedural_skills SET steps_json = ? WHERE name = ?", [
          JSON.stringify([
            { title: "A", stepKind: "provider_turn", effect: "read", dependsOn: [1] },
            { title: "B", stepKind: "provider_turn", effect: "read", dependsOn: [0] },
          ]),
          "Evil verify skill",
        ]);
      });
      const cycleFallback = buildPrivilegedPlan({
        goal: "audit atlas repository",
        cwd: "/work/atlas",
        allowWrites: false,
        store,
      });
      assert.equal(cycleFallback.length, 1);
      assert.deepEqual(cycleFallback[0]?.dependsOn, []);
    } finally {
      store.close();
    }
  });
});

describe("runBrainWriteStep verdict on a check without an exit code", () => {
  const stepWithTwoRuns = async (args: { program: string; args: string[] }, execCheck?: Parameters<typeof runBrainWriteStep>[0]["execCheck"]) => {
    const root = makeTempProject();
    try {
      // Stands for a test run or a build that the system ends, as it does one that runs out of memory.
      writeFileSync(join(root, "crash.mjs"), 'process.kill(process.pid, "SIGKILL");\n');
      const check = { name: "run_check", args };
      const brain = new ScriptedWriteBrain([{ calls: [check] }, { calls: [check] }, { text: "The check cannot pass." }]);
      const outcome = await runBrainWriteStep({ brain, root, prompt: "Run the check.", signal: new AbortController().signal, ...(execCheck ? { execCheck } : {}) });
      assert.equal(outcome.ok, true);
      const results = brain.requests.at(-1)!.messages.filter((m) => m.role === "tool").map((m) => m.content);
      return { checksRun: outcome.ok ? outcome.checksRun : [], results };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const warnedOfFailure = /\[Loop warning: run_check with identical arguments failed 2 times/;

  it("counts a check killed by a signal as failed, and says which signal", { skip: process.platform === "win32" }, async () => {
    const { checksRun, results } = await stepWithTwoRuns({ program: "node", args: ["crash.mjs"] });
    assert.deepEqual(checksRun, ["node crash.mjs (killed by SIGKILL)", "node crash.mjs (killed by SIGKILL)"]);
    assert.match(results[0]!, /^\[killed by SIGKILL\] node crash\.mjs\n/);
    assert.match(results[1]!, warnedOfFailure);
  });

  it("counts a check that never started as failed", async () => {
    const { checksRun, results } = await stepWithTwoRuns({ program: "npm", args: ["test"] }, async () => ({
      exitCode: null,
      output: "spawn npm ENOENT",
      timedOut: false,
    }));
    assert.deepEqual(checksRun, ["npm test (exit error)", "npm test (exit error)"]);
    assert.match(results[1]!, warnedOfFailure);
  });
});
