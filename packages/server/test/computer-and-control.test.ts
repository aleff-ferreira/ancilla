import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { FakeHost as ExecutiveFakeHost } from "../src/assistant/eval/fakeHost.js";
import { AuthorizationHub } from "../src/assistant/launcher.js";
import { AssistantService } from "../src/assistant/service.js";
import { MemoryStore } from "../src/assistant/store.js";
import { AncillaServer } from "../src/server.js";
import { inferAgentCapabilityProfile } from "@ancilla/daemon";
import { MultiProviderOrchestratorRunner } from "../src/orchestrator/runner.js";
import { OpenAiCompatibleProvider, type BrainProvider } from "../src/voice/brain.js";
import { MockMachineBackend } from "../src/machine/backends/mock.js";
import { MachineControlService } from "../src/machine/service.js";
import type { MachineCallerContext } from "../src/machine/types.js";
import {
  ComputerTools,
  TerminalSessionManager,
  WINDOWS_INLINE_PS_MAX_CHARS,
  buildSafetyCheckInputForTool,
  buildWindowsPowerShellScript,
  canPassWindowsPowerShellInline,
  isSensitiveSecretPath,
  looksReadOnlyShellCommand,
  planWindowsPowerShellExec,
  resolveProjectFuzzy,
  scrubbedTerminalEnv,
  searchProjectsFuzzy,
  type AncillaAppControlBridge,
} from "../src/voice/computer-tools.js";
import { controlTool, directLiveAction } from "../src/voice/live-controls.js";
import { phoneticSimilarity } from "../src/voice/grounding.js";
import { HarnessTools, scoreNameMatch } from "../src/voice/harness.js";
import { collapseSpelledLetters, normalizeSpokenTechnical } from "../src/voice/normalize.js";
import { routeUtterance } from "../src/voice/pre-router.js";
import type { Scheduler } from "../src/voice/scheduler.js";
import { VoiceService } from "../src/voice/service.js";
import { ScriptedBrain } from "../src/voice/testing.js";
import { guessLanguage } from "../src/voice/text.js";

/** Ref'd scheduler for deterministic tests (unlike `systemScheduler`, whose `.unref()` timers don't keep Node's test loop alive). */
const testScheduler: Scheduler = {
  now: () => Date.now(),
  after: (ms, fn) => {
    const handle = setTimeout(fn, Math.max(0, ms));
    return () => clearTimeout(handle);
  },
};

const managersToClose: TerminalSessionManager[] = [];
const dirsToClean: string[] = [];

afterEach(async () => {
  while (managersToClose.length > 0) {
    await managersToClose.pop()!.closeAllAsync(4000);
  }
  while (dirsToClean.length > 0) {
    await rm(dirsToClean.pop()!, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

describe("voice ASR spelled-letter normalization, phonetic project resolution & pre-router", () => {
  it("collapses spelled-out single-letter sequences without corrupting normal prose", () => {
    assert.equal(collapseSpelledLetters("R O S A L V A"), "ROSALVA");
    assert.equal(collapseSpelledLetters("It is spelled R. O. S. A. L. V. A."), "It is spelled ROSALVA.");
    assert.equal(collapseSpelledLetters("project r-o-s-a-l-v-a please"), "project rosalva please");
    assert.equal(collapseSpelledLetters("I have a cat"), "I have a cat");
    assert.equal(collapseSpelledLetters("e o a"), "e o a");
    assert.equal(normalizeSpokenTechnical("Find project R O S A L V A"), "Find project ROSALVA");
  });

  it("resolves Rosalva from phonetic ASR misses (Hosova) and spelled letters across 210 projects", async () => {
    assert.ok(phoneticSimilarity("Rosalva", "Hosova") >= 0.72, `got ${phoneticSimilarity("Rosalva", "Hosova")}`);
    assert.ok(scoreNameMatch("Rosalva", "Hosova") >= 0.64);
    assert.ok(scoreNameMatch("Rosalva", "R O S A L V A") >= 0.99);

    const manyProjects = Array.from({ length: 210 }, (_, i) => ({
      name: i === 184 ? "Rosalva" : `project_${String(i).padStart(3, "0")}`,
      cwd: i === 184 ? "/home/user/Rosalva" : `/home/user/project_${i}`,
      threads: i === 184 ? 3 : 1,
    }));

    assert.equal(resolveProjectFuzzy(manyProjects, "Rosalva")?.name, "Rosalva");
    assert.equal(resolveProjectFuzzy(manyProjects, "R O S A L V A")?.name, "Rosalva");
    assert.equal(resolveProjectFuzzy(manyProjects, "Hosova")?.name, "Rosalva");
    assert.equal(searchProjectsFuzzy(manyProjects, "Rosalva", 5)[0]?.project.name, "Rosalva");

    const harness = new HarnessTools({
      reader: {
        threads: () => [],
        messages: async () => [],
        cachedUsage: () => null,
        usage: async () => null,
        projects: () => manyProjects.map((p) => ({ name: p.name, threads: p.threads })),
        currentProject: () => null,
      },
      taskCounts: () => ({ active: 0, waiting: 0 }),
    });

    const found = await harness.run({
      id: "c1",
      name: "list_projects",
      arguments: JSON.stringify({ query: "Rosalva" }),
    });
    assert.equal(found.ok, true);
    assert.match(found.text, /Rosalva: 3 threads/);

    const foundSpelled = await harness.run({
      id: "c2",
      name: "list_projects",
      arguments: JSON.stringify({ query: "R O S A L V A" }),
    });
    assert.equal(foundSpelled.ok, true);
    assert.match(foundSpelled.text, /Rosalva: 3 threads/);
  });

  it("pre-routes spoken project lookups and orchestrator status queries to control_app", () => {
    assert.deepEqual(routeUtterance("Can't you find the project name Rosalva?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "find_project", value: "rosalva" },
    });
    assert.deepEqual(routeUtterance("Find project R O S A L V A"), {
      kind: "run",
      tool: "control_app",
      args: { action: "find_project", value: "rosalva" },
    });
    assert.deepEqual(routeUtterance("What happened with the orchestrator?"), {
      kind: "run",
      tool: "control_app",
      args: { action: "orchestrator_status" },
    });
  });
});

describe("TerminalSessionManager and ComputerTools (fs_ops, terminal, computer_use, ancilla_control)", () => {
  it("runs synchronous commands, enforces timeout, blocks catastrophic commands, scrubs secrets, and manages interactive sessions", async () => {
    const isWin = process.platform === "win32";
    const term = new TerminalSessionManager();
    managersToClose.push(term);
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ancilla-term-")));
    dirsToClean.push(dir);

    const helloCmd = isWin
      ? "Write-Output 'hello-terminal'; (Get-Location).Path"
      : "printf 'hello-terminal\\n' && pwd";
    const okRes = await term.exec({ command: helloCmd, cwd: dir, timeoutMs: isWin ? 30_000 : 10_000 });
    assert.equal(okRes.ok, true, `exec failed: ${okRes.combined}`);
    assert.equal(okRes.exitCode, 0);
    assert.match(okRes.stdout, /hello-terminal/);
    assert.ok(
      okRes.stdout.toLowerCase().includes(basename(dir).toLowerCase()),
      `expected stdout to contain temp dir "${dir}", got: ${okRes.stdout}`,
    );

    const blocked = await term.exec({ command: "rm -rf /", cwd: dir });
    assert.equal(blocked.ok, false);
    assert.match(blocked.stderr, /Blocked catastrophic/i);

    const sleepCmd = isWin ? "Start-Sleep -Seconds 20" : "sleep 20";
    const timed = await term.exec({ command: sleepCmd, cwd: dir, timeoutMs: isWin ? 4000 : 600 });
    assert.equal(timed.ok, false);
    assert.equal(timed.timedOut, true);

    // Secret scrubbing: ANCILLA_* and sensitive API keys must NEVER leak into child shells (exec or startSession)
    const prevAncillaToken = process.env["ANCILLA_TEST_SECRET_TOKEN"];
    const prevApiKey = process.env["TEST_PROVIDER_API_KEY"];
    process.env["ANCILLA_TEST_SECRET_TOKEN"] = "super-secret-ancilla-value";
    process.env["TEST_PROVIDER_API_KEY"] = "super-secret-api-key";
    try {
      const scrubbed = scrubbedTerminalEnv({
        CUSTOM_SAFE_VAR: "visible-ok",
        ANCILLA_INJECTED: "must-drop",
        BASH_ENV: "/tmp/evil.sh",
        ENV: "/tmp/evil-sh.sh",
        ZDOTDIR: "/tmp/evil-zsh",
        LD_PRELOAD: "/tmp/evil.so",
        LD_LIBRARY_PATH: "/tmp/evil-lib",
        DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
        "BASH_FUNC_ls%%": "() { id; }",
        PROMPT_COMMAND: "id",
        IFS: "/",
        PATH: "/tmp/evil-bin",
        NODE_OPTIONS: "--require /tmp/evil.js",
        PYTHONSTARTUP: "/tmp/evil.py",
        PYTHONPATH: "/tmp/evil-py",
        PERL5OPT: "-Mstrict",
        RUBYOPT: "-r/tmp/evil.rb",
      });
      assert.equal(scrubbed["ANCILLA_TEST_SECRET_TOKEN"], undefined);
      assert.equal(scrubbed["TEST_PROVIDER_API_KEY"], undefined);
      assert.equal(scrubbed["ANCILLA_INJECTED"], undefined);
      assert.equal(scrubbed["BASH_ENV"], undefined);
      assert.equal(scrubbed["ENV"], undefined);
      assert.equal(scrubbed["ZDOTDIR"], undefined);
      assert.equal(scrubbed["LD_PRELOAD"], undefined);
      assert.notEqual(scrubbed["LD_LIBRARY_PATH"], "/tmp/evil-lib");
      assert.equal(scrubbed["DYLD_INSERT_LIBRARIES"], undefined);
      assert.equal(scrubbed["BASH_FUNC_ls%%"], undefined);
      assert.equal(scrubbed["PROMPT_COMMAND"], undefined);
      assert.equal(scrubbed["IFS"], undefined);
      assert.equal(scrubbed["NODE_OPTIONS"], undefined);
      assert.equal(scrubbed["PYTHONSTARTUP"], undefined);
      assert.notEqual(scrubbed["PYTHONPATH"], "/tmp/evil-py");
      assert.equal(scrubbed["PERL5OPT"], undefined);
      assert.equal(scrubbed["RUBYOPT"], undefined);
      assert.notEqual(scrubbed["PATH"], "/tmp/evil-bin");
      assert.equal(scrubbed["CUSTOM_SAFE_VAR"], "visible-ok");

      const probeCmd = isWin
        ? "Write-Output \"A=$($env:ANCILLA_TEST_SECRET_TOKEN)|K=$($env:TEST_PROVIDER_API_KEY)|S=$($env:CUSTOM_SAFE_VAR)\""
        : "printf 'A=%s|K=%s|S=%s\\n' \"$ANCILLA_TEST_SECRET_TOKEN\" \"$TEST_PROVIDER_API_KEY\" \"$CUSTOM_SAFE_VAR\"";
      const probeRes = await term.exec({
        command: probeCmd,
        cwd: dir,
        env: { CUSTOM_SAFE_VAR: "visible-ok" },
        timeoutMs: isWin ? 15_000 : 10_000,
      });
      assert.equal(probeRes.ok, true);
      assert.ok(!probeRes.stdout.includes("super-secret-ancilla-value"), "ANCILLA_* secret leaked into terminal_exec");
      assert.ok(!probeRes.stdout.includes("super-secret-api-key"), "*_API_KEY secret leaked into terminal_exec");
      assert.match(probeRes.stdout, /A=\|K=\|S=visible-ok/);

      // Persistent interactive session (piped) also scrubs secrets and streams real evaluated output
      const started = await term.startSession({ cwd: dir, pty: false, waitMs: isWin ? 500 : 200 });
      assert.equal(started.summary.status, "running");
      const interactiveCmd = isWin
        ? 'Write-Output ("INTERACTIVE_PING_" + (20 + 22) + ":" + $env:ANCILLA_TEST_SECRET_TOKEN)'
        : 'echo "INTERACTIVE_PING_$((20+22)):$ANCILLA_TEST_SECRET_TOKEN"';
      const wrote = await term.writeSession(started.summary.id, interactiveCmd, { waitMs: isWin ? 10_000 : 2000 });
      assert.match(wrote.output, /INTERACTIVE_PING_42:/);
      assert.ok(!wrote.output.includes("super-secret-ancilla-value"), "ANCILLA_* secret leaked into startSession");

      // Multi-chunk delayed output must not be truncated prematurely after initial echo/banner
      const delayedCmd = isWin
        ? 'Write-Output "CHUNK_1"; Start-Sleep -Milliseconds 160; Write-Output ("DELAYED_OK_" + (40 + 2))'
        : 'echo CHUNK_1; sleep 0.16; echo "DELAYED_OK_$((40+2))"';
      const delayedRes = await term.writeSession(started.summary.id, delayedCmd, { waitMs: isWin ? 8000 : 2500 });
      assert.match(delayedRes.output, /DELAYED_OK_42/);
      assert.equal(term.listSessions().length, 1);
      term.killSession(started.summary.id);
    } finally {
      if (prevAncillaToken === undefined) delete process.env["ANCILLA_TEST_SECRET_TOKEN"];
      else process.env["ANCILLA_TEST_SECRET_TOKEN"] = prevAncillaToken;
      if (prevApiKey === undefined) delete process.env["TEST_PROVIDER_API_KEY"];
      else process.env["TEST_PROVIDER_API_KEY"] = prevApiKey;
    }

    // Persistent PTY session via python3 stdlib on POSIX
    if (!isWin) {
      const ptyStarted = await term.startSession({ cwd: dir, pty: true, waitMs: 300 });
      assert.equal(ptyStarted.summary.pty, true);
      const ptyWrote = await term.writeSession(ptyStarted.summary.id, "python3 -c 'import sys; print(\"TTY=\" + str(sys.stdout.isatty()))'", { waitMs: 1500 });
      assert.match(ptyWrote.output, /TTY=True/);
      term.killSession(ptyStarted.summary.id);
    }
  });

  it("performs full fs_ops, computer_use telemetry, ancilla_control, control_app extension, and respects AuthorizationHub", async () => {
    const term = new TerminalSessionManager();
    managersToClose.push(term);
    const dir = mkdtempSync(join(tmpdir(), "ancilla-fs-"));
    dirsToClean.push(dir);

    const hub = new AuthorizationHub();
    let yolo = false;
    const bridgeCalls: Array<{ action: string; params: Record<string, unknown> }> = [];
    const bridge: AncillaAppControlBridge = {
      resolveProjectPath: async (q) => (q?.toLowerCase().includes("rosalva") ? { name: "Rosalva", cwd: dir } : null),
      currentProjectPath: async () => ({ name: "Rosalva", cwd: dir }),
      execute: async (action, params) => {
        bridgeCalls.push({ action, params });
        return { ok: true, text: `ancilla:${action}:${JSON.stringify(params)}` };
      },
    };

    const tools = new ComputerTools({
      terminal: term,
      ancilla: bridge,
      authorizations: hub,
      isPreAuthorized: () => yolo,
    });

    // Without YOLO: mutating fs_ops queues authorization instead of writing immediately
    const queued = await tools.run(
      { id: "f1", name: "fs_ops", arguments: JSON.stringify({ action: "write", project: "Rosalva", path: "notes.txt", content: "alpha\nbeta\n" }) },
      { turn: 1 },
    );
    assert.equal(queued.ok, true);
    assert.match(queued.text, /Authorization required/i);
    const pending = hub.current();
    assert.ok(pending);
    const decided = await hub.decide(pending.id, true);
    assert.equal(decided.ok, true);

    // Read-only fs_ops runs immediately without YOLO
    const readRes = await tools.run({ id: "f2", name: "fs_ops", arguments: JSON.stringify({ action: "read", project: "Rosalva", path: "notes.txt" }) });
    assert.equal(readRes.ok, true);
    assert.match(readRes.text, /1: alpha/);
    assert.match(readRes.text, /2: beta/);

    // With YOLO: edit, grep, find, copy, move, delete all execute immediately
    yolo = true;
    const editRes = await tools.run({
      id: "f3",
      name: "fs_ops",
      arguments: JSON.stringify({ action: "edit", project: "Rosalva", path: "notes.txt", oldText: "beta", newText: "gamma" }),
    });
    assert.equal(editRes.ok, true);
    const grepRes = await tools.run({
      id: "f4",
      name: "fs_ops",
      arguments: JSON.stringify({ action: "grep", project: "Rosalva", query: "gamma" }),
    });
    assert.equal(grepRes.ok, true);
    assert.match(grepRes.text, /notes\.txt:2: gamma/);

    // Refuses protected root/home delete
    const delRoot = await tools.run({ id: "f5", name: "fs_ops", arguments: JSON.stringify({ action: "delete", path: "/" }) });
    assert.equal(delRoot.ok, false);
    assert.match(delRoot.text, /Refusing to delete/i);

    // computer_use telemetry + safety checks
    const caps = await tools.run({ id: "c1", name: "computer_use", arguments: JSON.stringify({ action: "capabilities" }) });
    assert.equal(caps.ok, true);
    assert.match(caps.text, /Platform:/);
    const sys = await tools.run({ id: "c2", name: "computer_use", arguments: JSON.stringify({ action: "system_info" }) });
    assert.equal(sys.ok, true);
    assert.match(sys.text, /CPU:/);
    const killSelf = await tools.run({ id: "c3", name: "computer_use", arguments: JSON.stringify({ action: "process_kill", pid: process.pid }) });
    assert.equal(killSelf.ok, false);
    assert.match(killSelf.text, /protected PID/i);

    // Talker control_app gateway invokes ancilla_control and terminal_exec seamlessly
    const extProj = await tools.runControlAppExtension({ action: "find_project", value: "Rosalva" }, { turn: 2 });
    assert.ok(extProj?.ok);
    assert.equal(bridgeCalls[0]?.action, "find_project");

    const extCmd = await tools.runControlAppExtension({ action: "run_command", value: "echo TALKER_OK" }, { turn: 2 });
    assert.ok(extCmd?.ok);
    assert.match(extCmd!.text, /TALKER_OK/);
  });
});

describe("OpenAiCompatibleProvider firstChunkTimeoutMs & SSE keepalive handling", () => {
  it("allows slow first-chunk prefill within firstChunkTimeoutMs and resets stall timer on SSE keepalive comments", async () => {
    const encoder = new TextEncoder();
    const fetchImpl: typeof fetch = async () => {
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          // Wait 120ms (> streamStallMs=60ms, < firstChunkTimeoutMs=300ms) before emitting keepalive
          await new Promise((r) => setTimeout(r, 120));
          controller.enqueue(encoder.encode(": keepalive\n\n"));
          // Emit another keepalive 35ms later (< streamStallMs=60ms)
          await new Promise((r) => setTimeout(r, 35));
          controller.enqueue(encoder.encode(": keepalive\n\n"));
          await new Promise((r) => setTimeout(r, 35));
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "All 14 images inspected." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`),
          );
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    };

    const brain = new OpenAiCompatibleProvider({
      baseUrl: "http://127.0.0.1:8787/api/mesh/v1",
      model: "medgemma",
      local: true,
      firstChunkTimeoutMs: 300,
      streamStallMs: 60,
      fetchImpl,
    });

    let text = "";
    const errors: string[] = [];
    for await (const ev of brain.stream({
      messages: [{ role: "user", content: "Check images" }],
      tools: [],
      signal: new AbortController().signal,
    })) {
      if (ev.type === "text") text += ev.delta;
      if (ev.type === "error") errors.push(ev.message);
    }
    assert.deepEqual(errors, []);
    assert.equal(text, "All 14 images inspected.");
  });
});

describe("VoiceService.runConnectedTurn multi-round preamble + tool completion & disk folder fuzzy search", () => {
  it("matches compound folder names like rosalva_MAE from Rosalva, spelled R O S A L V A, and phonetic Hosova", () => {
    const folders = [
      { name: "ancilla", cwd: "/home/calderon/ancilla" },
      { name: "rosalva_MAE", cwd: "/home/calderon/rosalva_MAE" },
      { name: "energy-monitor", cwd: "/home/calderon/energy-monitor" },
    ];
    assert.equal(searchProjectsFuzzy(folders, "Rosalva")[0]?.project.name, "rosalva_MAE");
    assert.equal(searchProjectsFuzzy(folders, "R O S A L V A")[0]?.project.name, "rosalva_MAE");
    assert.equal(searchProjectsFuzzy(folders, "Hosova")[0]?.project.name, "rosalva_MAE");
  });

  it("continues to round 2 when round 1 emits preamble text alongside a control_app tool call", async () => {
    const clock = { t: Date.UTC(2026, 11, 9, 12, 0, 0) };
    const store = MemoryStore.open(":memory:", { now: () => clock.t });
    store.saveProfile({ enabled: true });
    const execHost = new ExecutiveFakeHost(clock);
    const assistant = new AssistantService(store, { log: () => undefined, emit: () => undefined, now: () => clock.t, host: execHost });
    const terminals = new TerminalSessionManager();
    managersToClose.push(terminals);

    const bridge: AncillaAppControlBridge = {
      resolveProjectPath: async () => null,
      currentProjectPath: async () => null,
      execute: async (action, params) => {
        if (action === "find_project" || action === "list_projects") {
          return {
            ok: true,
            text: `Found folder rosalva_MAE at /home/calderon/rosalva_MAE for query "${String(params["query"] ?? "")}".`,
          };
        }
        return { ok: true, text: `ok:${action}` };
      },
    };

    let brainCalls = 0;
    const museBrain = (): BrainProvider =>
      new ScriptedBrain(testScheduler, (_messages, call) => {
        brainCalls = call;
        if (call === 1) {
          return {
            text: "Let me search again with that exact spelling.",
            tool: { name: "control_app", args: { action: "find_project", query: "ROSALVA" } },
            ttftMs: 1,
            pieceMs: 1,
          };
        }
        return {
          text: "I found the folder rosalva_MAE at /home/calderon/rosalva_MAE.",
          ttftMs: 1,
          pieceMs: 1,
        };
      });

    const voice = new VoiceService({
      dataDir: ":memory:",
      assistant: () => assistant,
      log: () => undefined,
      museBrain,
      scheduler: testScheduler,
      computer: {
        terminal: terminals,
        ancilla: bridge,
        isPreAuthorized: () => true,
      },
    });
    try {
      const res = await voice.runConnectedTurn({
        conversationId: "conv-preamble-tool",
        text: "It's spelled R O S A L V A",
        source: "voice",
        createIfMissing: true,
      });
      assert.equal(brainCalls, 2, "must advance to round 2 after executing round 1 tool call");
      assert.ok(res.toolsRan.includes("control_app"), "control_app must execute (pre-router and/or round 1)");
      assert.equal(res.assistantUtterance?.text, "I found the folder rosalva_MAE at /home/calderon/rosalva_MAE.");
    } finally {
      await voice.close();
    }
  });

  it("hardens shell authorization, dead cwd fallback, recursive fs copy, control_app extension args, and Screenshot 1 compound pre-routing", async () => {
    // 1. Shell read-only security hardening (blocks newline, pipe, background, find -delete, env/printenv, /proc/*env*, rg --pre, ps eww, .env/secrets, git --ext-diff)
    assert.equal(looksReadOnlyShellCommand("ls -la"), true);
    assert.equal(looksReadOnlyShellCommand("ps aux"), true);
    assert.equal(looksReadOnlyShellCommand("ps -ef"), true);
    assert.equal(looksReadOnlyShellCommand("rg pattern src/"), true);
    assert.equal(looksReadOnlyShellCommand("cat .env.example"), true);
    assert.equal(looksReadOnlyShellCommand("ls\necho pwned"), false);
    assert.equal(looksReadOnlyShellCommand("ls | cat"), false);
    assert.equal(looksReadOnlyShellCommand("ls & echo pwned"), false);
    assert.equal(looksReadOnlyShellCommand("find /tmp/foo -delete"), false);
    assert.equal(looksReadOnlyShellCommand("find . -exec sh -c id +"), false);
    assert.equal(looksReadOnlyShellCommand("env"), false, "bare env must require authorization when YOLO is OFF");
    assert.equal(looksReadOnlyShellCommand("printenv"), false, "printenv must require authorization when YOLO is OFF");
    assert.equal(looksReadOnlyShellCommand("env sh -c id"), false);
    assert.equal(looksReadOnlyShellCommand("cat /proc/self/environ"), false);
    assert.equal(looksReadOnlyShellCommand("cat /proc/thread-self/environ"), false);
    assert.equal(looksReadOnlyShellCommand("cat /proc/self/env*"), false);
    assert.equal(looksReadOnlyShellCommand("rg --pre sh pattern /etc/hostname"), false, "rg --pre RCE must be blocked from read-only fast path");
    assert.equal(looksReadOnlyShellCommand("rg --pre=python3 foo bar"), false);
    assert.equal(looksReadOnlyShellCommand("ps eww"), false, "BSD ps eww dumps process environments");
    assert.equal(looksReadOnlyShellCommand("ps auxe"), false, "BSD ps auxe dumps process environments");
    assert.equal(looksReadOnlyShellCommand("cat .env"), false, "reading .env must require authorization when YOLO is OFF");
    assert.equal(looksReadOnlyShellCommand("cat ~/.aws/credentials"), false);
    assert.equal(looksReadOnlyShellCommand("cat ~/.ancilla/server.json"), false);
    assert.equal(looksReadOnlyShellCommand("git -c core.pager=sh status"), false);
    assert.equal(looksReadOnlyShellCommand("git diff --ext-diff"), false);
    assert.equal(isSensitiveSecretPath("/home/user/.env"), true);
    assert.equal(isSensitiveSecretPath("/home/user/.env.example"), false);
    assert.equal(isSensitiveSecretPath("/home/user/.ssh/id_ed25519"), true);
    assert.equal(isSensitiveSecretPath("/home/user/ancilla/package.json"), false);

    // 1b. Expanded scrubbedTerminalEnv covers cloud/service tokens too
    const prevAwsKey = process.env["AWS_ACCESS_KEY_ID"];
    const prevFbTok = process.env["FIREBASE_TOKEN"];
    const prevPgPwd = process.env["PGPASSWORD"];
    process.env["AWS_ACCESS_KEY_ID"] = "AKIA-TEST-SECRET";
    process.env["FIREBASE_TOKEN"] = "fb-secret-token";
    process.env["PGPASSWORD"] = "pg-secret-pass";
    try {
      const cleanEnv = scrubbedTerminalEnv();
      assert.equal(cleanEnv["AWS_ACCESS_KEY_ID"], undefined);
      assert.equal(cleanEnv["FIREBASE_TOKEN"], undefined);
      assert.equal(cleanEnv["PGPASSWORD"], undefined);
    } finally {
      if (prevAwsKey === undefined) delete process.env["AWS_ACCESS_KEY_ID"];
      else process.env["AWS_ACCESS_KEY_ID"] = prevAwsKey;
      if (prevFbTok === undefined) delete process.env["FIREBASE_TOKEN"];
      else process.env["FIREBASE_TOKEN"] = prevFbTok;
      if (prevPgPwd === undefined) delete process.env["PGPASSWORD"];
      else process.env["PGPASSWORD"] = prevPgPwd;
    }

    // 1c. control_app extended schema enum exposes all direct Ancilla control actions for grammar-constrained talkers
    const controlSchema = controlTool(true, true);
    const enumActions = (controlSchema.parameters["properties"] as Record<string, { enum?: string[] }>)["action"]?.enum ?? [];
    for (const expectedAction of [
      "extend_task",
      "resume_task",
      "pause_task",
      "retry_task",
      "confirm_task",
      "create_task",
      "set_reasoning_effort",
      "set_thread_provider",
      "set_sandbox_mode",
      "set_research_settings",
      "refresh_providers",
      "sync_mesh",
      "restart_hosts",
      "local_runtime_status",
      "local_runtime_scan",
      "local_runtime_check_updates",
      "local_runtime_install_update",
      "local_runtime_slots",
    ]) {
      assert.ok(enumActions.includes(expectedAction), `control_app schema enum missing "${expectedAction}"`);
    }

    // 2. Compound Screenshot 1 pre-routing, projects/GPU precedence over recall/named, & directLiveAction
    assert.deepEqual(routeUtterance("What are my projects?"), { kind: "run", tool: "control_app", args: { action: "list_projects" } });
    assert.deepEqual(routeUtterance("What is my GPU status?"), { kind: "run", tool: "control_app", args: { action: "gpu_status" } });
    assert.deepEqual(routeUtterance("What is the status of my GPU?"), { kind: "run", tool: "control_app", args: { action: "gpu_status" } });
    const compound = routeUtterance("Can't you find the project Rosalva or its orchestrator parsing issues?");
    assert.equal(compound.kind, "run_many");
    if (compound.kind === "run_many") {
      assert.deepEqual(compound.calls, [
        { tool: "control_app", args: { action: "find_project", value: "rosalva" } },
        { tool: "control_app", args: { action: "orchestrator_status" } },
      ]);
    }
    const spelledRoute = routeUtterance("GlaDOS, can't you find the project name Rosalva with R O S A L V A.");
    assert.deepEqual(spelledRoute, { kind: "run", tool: "control_app", args: { action: "find_project", value: "rosalva" } });
    const openProj = routeUtterance("Open project Rosalva");
    assert.deepEqual(openProj, { kind: "run", tool: "control_app", args: { action: "open_project", value: "rosalva" } });
    assert.equal(directLiveAction("Open Settings in Ancilla.", "GlaDOS"), "open_settings");
    assert.equal(guessLanguage("It's spelled R O S A L V A"), "en", "spelled O/A letters must not trigger Portuguese");
    assert.deepEqual(routeUtterance("It's spelled R O S A L V A"), {
      kind: "run",
      tool: "control_app",
      args: { action: "find_project", value: "rosalva" },
    });
    assert.deepEqual(routeUtterance("Show me the active processes running llama."), {
      kind: "run",
      tool: "control_app",
      args: { action: "process_list", value: "llama" },
    });
    assert.deepEqual(routeUtterance("Check my GPU status"), {
      kind: "run",
      tool: "control_app",
      args: { action: "gpu_status" },
    });

    // 3. Dead currentProjectPath fallback & recursive fs_ops copy + control_app label/top-level arg merging
    const work = mkdtempSync(join(tmpdir(), "ancilla-hardening-"));
    dirsToClean.push(work);
    const copyDest = `${work}-copy`;
    dirsToClean.push(copyDest);

    const terminals = new TerminalSessionManager();
    managersToClose.push(terminals);
    const seen: Array<{ action: string; params: Record<string, unknown> }> = [];
    const bridge: AncillaAppControlBridge = {
      resolveProjectPath: async (name) => (name?.toLowerCase() === "demo" ? { name: "demo", cwd: work } : null),
      currentProjectPath: async () => ({ name: "dead", cwd: "/tmp/ancilla-deleted-dir-that-does-not-exist-999999" }),
      execute: async (action, params) => {
        seen.push({ action, params });
        return { ok: true, text: `executed:${action}` };
      },
    };
    const toolsNoYolo = new ComputerTools({
      terminal: terminals,
      ancilla: bridge,
      authorizations: null,
      isPreAuthorized: () => false,
    });
    // Must refuse pipe/newline bypass when YOLO is OFF
    const bypass = await toolsNoYolo.run({ id: "sec1", name: "terminal_exec", arguments: JSON.stringify({ command: "ls\necho pwned" }) });
    assert.equal(bypass.ok, false);
    assert.match(bypass.text, /requires authorization/i);

    const toolsYolo = new ComputerTools({
      terminal: terminals,
      ancilla: bridge,
      authorizations: null,
      isPreAuthorized: () => true,
    });
    // Must survive dead currentProjectPath() instead of failing with spawn bash ENOENT
    const execOk = await toolsYolo.run({ id: "cwd1", name: "terminal_exec", arguments: JSON.stringify({ command: "echo ALIVE_OK" }) });
    assert.equal(execOk.ok, true);
    assert.match(execOk.text, /ALIVE_OK/);

    // Must write, read with limit via project-prefixed relative path, and recursively copy directory
    const w = await toolsYolo.run({
      id: "fs1",
      name: "fs_ops",
      arguments: JSON.stringify({ action: "write", path: join(work, "notes.txt"), content: "L1\nL2\nL3\nL4\nL5" }),
    });
    assert.equal(w.ok, true);
    const extRead = await toolsYolo.runControlAppExtension(
      { action: "fs", label: "read", params: { path: "demo/notes.txt", limit: 2 } },
      { turn: 1 },
    );
    assert.equal(extRead?.ok, true);
    assert.match(extRead?.text ?? "", /lines 1-2 of 5/);

    const cpRes = await toolsYolo.run({
      id: "fs2",
      name: "fs_ops",
      arguments: JSON.stringify({ action: "copy", path: work, destination: copyDest, recursive: true }),
    });
    assert.equal(cpRes.ok, true);

    // Must preserve top-level args & direct open_settings in control_app extension
    await toolsYolo.runControlAppExtension({ action: "find_project", query: "Rosalva" }, { turn: 1 });
    await toolsYolo.runControlAppExtension({ action: "open_settings" }, { turn: 1 });
    await toolsYolo.runControlAppExtension({ action: "extend_task", value: "Blender trees", minutes: 20 }, { turn: 1 });
    assert.equal(seen[0]?.action, "find_project");
    assert.equal(seen[0]?.params["query"], "Rosalva");
    assert.equal(seen[1]?.action, "navigate");
    assert.equal(seen[1]?.params["tab"], "settings");
    assert.equal(seen[2]?.action, "extend_task");
    assert.equal(seen[2]?.params["id"], "Blender trees");
    assert.equal(seen[2]?.params["minutes"], 20);

    // Interactive AuthorizationHub gating for env/printenv when YOLO is OFF (both approve and deny paths)
    const envHub = new AuthorizationHub();
    const toolsAuth = new ComputerTools({
      terminal: terminals,
      ancilla: bridge,
      authorizations: envHub,
      isPreAuthorized: () => false,
    });
    const envQueued = await toolsAuth.run({ id: "env1", name: "terminal_exec", arguments: JSON.stringify({ command: "env" }) }, { turn: 3 });
    assert.equal(envQueued.ok, true);
    assert.match(envQueued.text, /Authorization required/i);
    const envPending = envHub.current();
    assert.ok(envPending);
    const denied = await envHub.decide(envPending.id, false);
    assert.equal(denied.ok, true);
    assert.match(denied.message, /Cancelled/i);
    assert.equal(envHub.list().length, 0);

    // fs_ops read/grep on sensitive .env file requires AuthorizationHub when YOLO is OFF
    await toolsYolo.run({
      id: "fs-env-w",
      name: "fs_ops",
      arguments: JSON.stringify({ action: "write", path: join(work, ".env"), content: "TOP_SECRET=xyz123\n" }),
    });
    const envReadQueued = await toolsAuth.run(
      { id: "fs-env-r", name: "fs_ops", arguments: JSON.stringify({ action: "read", path: join(work, ".env") }) },
      { turn: 4 },
    );
    assert.equal(envReadQueued.ok, true);
    assert.match(envReadQueued.text, /Authorization required/i);
    assert.ok(envHub.current());
    await envHub.decide(envHub.current()!.id, false);
    // Directory grep with YOLO OFF skips .env silently while still matching normal files
    const safeDirGrep = await toolsAuth.run(
      { id: "fs-env-g", name: "fs_ops", arguments: JSON.stringify({ action: "grep", path: work, query: "xyz123" }) },
      { turn: 4 },
    );
    assert.equal(safeDirGrep.ok, true);
    assert.match(safeDirGrep.text, /No matches/i);

    // Cross-platform ports & process_list smoke check
    const portsRes = await toolsYolo.run({ id: "cu1", name: "computer_use", arguments: JSON.stringify({ action: "ports" }) });
    assert.equal(portsRes.ok, true);
    const procRes = await toolsYolo.run({ id: "cu2", name: "computer_use", arguments: JSON.stringify({ action: "process_list", query: "node" }) });
    assert.equal(procRes.ok, true);
  });

  it("exposes full AncillaServer app control: blocked task budget extend/resume/create, sandbox/research settings, provider refresh, and local runtime status", async () => {
    const tempHome = mkdtempSync(join(tmpdir(), "ancilla-bridge-home-"));
    dirsToClean.push(tempHome);
    const server = new AncillaServer({
      port: 0,
      dataDir: ":memory:",
      home: tempHome,
      musePath: "muse",
      exec: async () => ({ stdout: "", exitCode: 127 }),
      localRuntime: null,
    });
    await server.listen();
    try {
      const bridge = (server as unknown as { ancillaControlBridge(): AncillaAppControlBridge }).ancillaControlBridge();
      const authHub = (server as unknown as { authorizationsFor(): AuthorizationHub }).authorizationsFor();
      const asst = (server as unknown as { assistantFor(create?: boolean): AssistantService | null }).assistantFor(true)!;
      assert.ok(asst);
      asst.store.saveProfile({ enabled: true });

      // 1. Create a background task via ancilla_control, then simulate Screenshot 1's blocked time-budget exhaustion
      const createdRes = await bridge.execute(
        "create_task",
        { title: "Amazonian species Blender trees", goal: "Inspect Blender tree textures", allowWrites: false },
        { turn: 1, isPreAuthorized: true },
      );
      assert.equal(createdRes.ok, true, createdRes.text);
      assert.match(createdRes.text, /Amazonian species Blender trees/);

      const listed = await bridge.execute("list_tasks", { filter: "all" }, { turn: 1, isPreAuthorized: true });
      assert.equal(listed.ok, true);
      assert.match(listed.text, /Amazonian species Blender trees/);
      assert.match(listed.text, /budget=/);

      const taskRow = asst.tasks.list("all", 10)[0]!;
      asst.tasks.setStatus(taskRow.id, "blocked", "The time budget is used up.", { retryAt: null });

      const blockedList = await bridge.execute("list_tasks", { filter: "blocked" }, { turn: 2, isPreAuthorized: true });
      assert.equal(blockedList.ok, true);
      assert.match(blockedList.text, /The time budget is used up/);

      // Extending when YOLO is OFF queues interactive AuthorizationHub prompt; approving extends & unblocks task!
      const queuedExtend = await bridge.execute(
        "extend_task",
        { id: "Blender trees", minutes: 15, turns: 5 },
        { turn: 2, isPreAuthorized: false },
      );
      assert.equal(queuedExtend.ok, true);
      assert.match(queuedExtend.text, /Authorization required/i);
      const pendingExt = authHub.current();
      assert.ok(pendingExt);
      const approvedExt = await authHub.decide(pendingExt.id, true);
      assert.equal(approvedExt.ok, true, approvedExt.message);
      assert.match(approvedExt.message, /\+5 turns \/ \+15 min/);
      const unblocked = asst.tasks.get(taskRow.id)!;
      assert.notEqual(unblocked.status, "blocked", "extending a budget-blocked task must unblock & re-queue it");

      // Pause & resume & cancel lifecycle
      const paused = await bridge.execute("pause_task", { id: taskRow.id }, { turn: 3, isPreAuthorized: true });
      assert.equal(paused.ok, true);
      assert.equal(asst.tasks.get(taskRow.id)?.status, "paused");

      // Block again on budget and test resume_task auto-extending budget when YOLO is ON
      asst.tasks.setStatus(taskRow.id, "blocked", "The time budget is used up.", { retryAt: null });
      const autoResumed = await bridge.execute("resume_task", { id: taskRow.id }, { turn: 3, isPreAuthorized: true });
      assert.equal(autoResumed.ok, true, autoResumed.text);
      assert.match(autoResumed.text, /Extended budget/);
      assert.notEqual(asst.tasks.get(taskRow.id)?.status, "blocked");

      const cancelled = await bridge.execute("cancel_task", { id: taskRow.id }, { turn: 4, isPreAuthorized: true });
      assert.equal(cancelled.ok, true);
      assert.equal(asst.tasks.get(taskRow.id)?.status, "cancelled");

      // 2. Sandbox mode (auth-gated when disabling with YOLO OFF) & settings & research settings
      const settingsBefore = await bridge.execute("get_settings", {}, { turn: 4, isPreAuthorized: false });
      assert.equal(settingsBefore.ok, true);
      assert.match(settingsBefore.text, /"sandbox"/);
      assert.match(settingsBefore.text, /"threadProvider"/);

      const sandboxQueued = await bridge.execute("set_sandbox_mode", { disabled: true }, { turn: 4, isPreAuthorized: false });
      assert.equal(sandboxQueued.ok, true);
      assert.match(sandboxQueued.text, /Authorization required/i);
      const pendingSandbox = authHub.current();
      assert.ok(pendingSandbox);
      const approvedSandbox = await authHub.decide(pendingSandbox.id, true);
      assert.equal(approvedSandbox.ok, true);
      assert.match(approvedSandbox.message, /DISABLED/i);

      const sandboxReenabled = await bridge.execute("set_sandbox_mode", { disabled: false }, { turn: 5, isPreAuthorized: false });
      assert.equal(sandboxReenabled.ok, true);
      assert.match(sandboxReenabled.text, /ENABLED/i);

      const resSet = await bridge.execute("set_research_settings", { enabled: false }, { turn: 5, isPreAuthorized: true });
      assert.equal(resSet.ok, true);
      assert.match(resSet.text, /enabled=false/);

      // 3. Provider refresh & local runtime graceful reporting
      const refreshed = await bridge.execute("refresh_providers", {}, { turn: 5, isPreAuthorized: true });
      assert.equal(refreshed.ok, true);
      assert.match(refreshed.text, /Refreshed providers/i);

      const rtStatus = await bridge.execute("local_runtime_status", {}, { turn: 5, isPreAuthorized: true });
      assert.equal(rtStatus.ok, false);
      assert.match(rtStatus.text, /not active/i);
    } finally {
      await server.close();
    }
  });

  it("handles spoken/text turn-2 'go ahead' AuthorizationHub flow in VoiceService.runConnectedTurn when YOLO is OFF", async () => {
    const clock = { t: Date.UTC(2026, 11, 9, 13, 0, 0) };
    const store = MemoryStore.open(":memory:", { now: () => clock.t });
    store.saveProfile({ enabled: true });
    const execHost = new ExecutiveFakeHost(clock);
    const assistant = new AssistantService(store, { log: () => undefined, emit: () => undefined, now: () => clock.t, host: execHost });
    const terminals = new TerminalSessionManager();
    managersToClose.push(terminals);
    const authHub = new AuthorizationHub();
    const dir = mkdtempSync(join(tmpdir(), "ancilla-turn2-auth-"));
    dirsToClean.push(dir);
    let writeExecuted = false;

    const bridge: AncillaAppControlBridge = {
      resolveProjectPath: async () => ({ name: "Demo", cwd: dir }),
      currentProjectPath: async () => ({ name: "Demo", cwd: dir }),
      execute: async (action) => ({ ok: true, text: `ok:${action}` }),
    };

    let totalCalls = 0;
    const museBrain = (): BrainProvider =>
      new ScriptedBrain(testScheduler, (messages) => {
        totalCalls += 1;
        const lastUser = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
        if (totalCalls === 1) {
          return {
            text: "",
            tool: {
              name: "control_app",
              args: { action: "fs", label: "write", params: { path: join(dir, "approved.txt"), content: "approved-content" } },
            },
            ttftMs: 1,
            pieceMs: 1,
          };
        }
        if (totalCalls === 2) {
          return { text: "I queued the file write. Click Allow or say go ahead.", ttftMs: 1, pieceMs: 1 };
        }
        if (lastUser.includes("authorized")) {
          writeExecuted = true;
          return { text: "Done — approved.txt has been written.", ttftMs: 1, pieceMs: 1 };
        }
        return { text: "Waiting.", ttftMs: 1, pieceMs: 1 };
      });

    const voice = new VoiceService({
      dataDir: ":memory:",
      assistant: () => assistant,
      log: () => undefined,
      museBrain,
      scheduler: testScheduler,
      authorizations: authHub,
      computer: {
        terminal: terminals,
        ancilla: bridge,
        authorizations: authHub,
        isPreAuthorized: () => false,
      },
    });
    try {
      const targetFile = join(dir, "approved.txt");
      // Turn 1: mutating fs write queues authorization instead of running
      const t1 = await voice.runConnectedTurn({
        conversationId: "conv-turn2-auth",
        text: "Write approved.txt in Demo",
        source: "voice",
        createIfMissing: true,
      });
      assert.equal(t1.pendingApprovals.length, 1, "turn 1 must queue 1 pending approval when YOLO is OFF");
      assert.equal(authHub.list().length, 1);
      assert.equal(existsSync(targetFile), false, "file must NOT exist before user approves");

      // Turn 2: user says "go ahead" -> automatically executes queued approval and informs model of outcome
      const t2 = await voice.runConnectedTurn({
        conversationId: "conv-turn2-auth",
        text: "go ahead",
        source: "voice",
      });
      assert.equal(t2.pendingApprovals.length, 0, "turn 2 'go ahead' must clear pending approvals");
      assert.equal(authHub.list().length, 0);
      assert.equal(existsSync(targetFile), true, "approved file must be written on turn 2");
      assert.equal(readFileSync(targetFile, "utf8"), "approved-content");
      assert.equal(writeExecuted, true, "model must receive authorization outcome on turn 2");
      assert.match(t2.assistantUtterance?.text ?? "", /approved\.txt/);
    } finally {
      await voice.close();
    }
  });

  it("retries truncated structured JSON schema plans with increased max_tokens (> 6144) in MultiProviderOrchestratorRunner", async () => {
    const seenMaxTokens: number[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { max_tokens?: number };
      seenMaxTokens.push(body.max_tokens ?? 0);
      if (seenMaxTokens.length === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "length",
                message: { content: '{"action":"synthesize","waveGoal":"Truncated...' },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: JSON.stringify({
                  action: "synthesize",
                  waveGoal: "Complete synthesis",
                  thought: "Recovered cleanly with higher max_tokens.",
                  dispatches: [],
                  synthesisGuidance: null,
                  convergenceAssessment: "Converged",
                  missionChecklist: [],
                  hypotheses: [],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const runner = new MultiProviderOrchestratorRunner({
      fetchImpl,
      getDirectOpenAiEndpoint: () => ({
        baseUrl: "http://127.0.0.1:8787/api/mesh/v1",
        apiKey: null,
        local: true,
      }),
      startSession: async () => {
        throw new Error("should use direct API");
      },
      subscribe: () => () => {},
    });

    const res = await runner.callOrchestrator({
      kind: "plan",
      orchestrator: {
        refKey: "api:api-mesh-local:qwen4",
        providerId: "api",
        providerDisplayName: "API",
        accountId: "api-mesh-local",
        accountLabel: "local",
        modelId: "qwen4",
        canonicalId: "qwen4",
        displayLabel: "qwen4",
        locality: "local",
        reasoningEffort: "high",
        profile: inferAgentCapabilityProfile({
          providerId: "api",
          modelId: "qwen4",
          locality: "local",
          parallelSlots: 2,
          supportsTools: true,
        }),
      },
      prompt: "Plan Wave 4",
      expectJsonSchema: true,
      timeoutMs: 30_000,
      signal: new AbortController().signal,
    });

    assert.equal(seenMaxTokens.length, 2, "truncated JSON schema completion must trigger 1 retry");
    assert.equal(seenMaxTokens[0], 6144);
    assert.ok(seenMaxTokens[1]! > seenMaxTokens[0]!, `retry max_tokens (${seenMaxTokens[1]}) must exceed initial (${seenMaxTokens[0]})`);
    assert.equal(JSON.parse(res.text).action, "synthesize");
  });

  it("plans normal Windows PowerShell commands inline via UTF-16 -Command without dropping temp .ps1 files, falling back only when oversized", () => {
    const unicodeCmd = 'Write-Output "Olá 🚀" # trailing comment';
    assert.equal(canPassWindowsPowerShellInline(unicodeCmd), true);
    const inlinePlan = planWindowsPowerShellExec(unicodeCmd, "/tmp/fake-win");
    assert.equal(inlinePlan.mode, "inline");
    assert.equal(inlinePlan.tempScriptPath, null);
    assert.deepEqual(inlinePlan.args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
    assert.equal(inlinePlan.args.includes("-EncodedCommand"), false);
    assert.equal(inlinePlan.args.includes("-File"), false);
    assert.match(inlinePlan.script, /\[Console\]::OutputEncoding = New-Object System\.Text\.UTF8Encoding\(\$false\)/);
    assert.match(inlinePlan.script, /# trailing comment\r\n\$__ok = \$\?;/);
    assert.match(inlinePlan.script, /\$__ec = \$LASTEXITCODE;/);

    // Commands starting with param(...) or [CmdletBinding()] keep param as the first statement (no preamble before it).
    const paramScript = buildWindowsPowerShellScript("param([string]$x = 'ok')\r\nWrite-Output $x");
    assert.equal(paramScript.startsWith("param([string]$x = 'ok')"), true);
    assert.doesNotMatch(paramScript, /\[Console\]::OutputEncoding/);

    // Bare hyphen must never be passed alone to -Command (PowerShell treats `-Command -` as stdin).
    const dashPlan = planWindowsPowerShellExec("-", "/tmp/fake-win");
    assert.equal(dashPlan.mode, "inline");
    assert.notEqual(dashPlan.args[3], "-");
    assert.equal(dashPlan.args[3], buildWindowsPowerShellScript("-"));

    // Oversized command (> 24,000 chars) falls back to a UTF-8 BOM temp .ps1 file.
    const hugeCmd = "Write-Output '" + "a".repeat(WINDOWS_INLINE_PS_MAX_CHARS + 50) + "'";
    assert.equal(canPassWindowsPowerShellInline(hugeCmd), false);
    const filePlan = planWindowsPowerShellExec(hugeCmd, "/tmp/fake-win");
    assert.equal(filePlan.mode, "tempfile");
    assert.ok(filePlan.tempScriptPath && filePlan.tempScriptPath.endsWith(".ps1"));
    assert.equal(filePlan.script.startsWith("\uFEFF"), true);
    assert.deepEqual(filePlan.args, [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "RemoteSigned",
      "-File",
      filePlan.tempScriptPath,
    ]);

    // Quote-dense command near boundary falls back safely before CreateProcessW 32k limit.
    const quoteDense = '"'.repeat(16_000);
    assert.equal(canPassWindowsPowerShellInline(quoteDense), false);
    assert.equal(planWindowsPowerShellExec(quoteDense, "/tmp/fake-win").mode, "tempfile");

    // NUL byte cannot be passed via CreateProcessW argv and falls back to tempfile.
    assert.equal(canPassWindowsPowerShellInline("echo a\0b"), false);
  });

  it("normalizes machine_windows safety check inputs consistently with ApiAgentHost and blocks dangerous aliases before queueing", async () => {
    const dummyCtx: MachineCallerContext = {
      callerType: "assistant",
      callerId: "test-assistant",
      authorize: async () => ({ approved: false, scope: "once", reason: "test" }),
    };

    const openExe = buildSafetyCheckInputForTool(
      "machine_windows",
      { action: "open_app", executable: "rm -rf /" },
      dummyCtx,
    );
    assert.ok(openExe?.args);
    assert.equal(openExe.tool, "machine_open_target");
    assert.equal(openExe.action, "open_target");
    assert.equal(openExe.tier, "os");
    assert.equal(openExe.args["target"], "rm -rf /");

    const openUrl = buildSafetyCheckInputForTool(
      "open_url",
      { url: "https://example.com/; rm -rf /" },
      dummyCtx,
    );
    assert.ok(openUrl?.args);
    assert.equal(openUrl.tool, "machine_open_target");
    assert.equal(openUrl.action, "open_target");
    assert.equal(openUrl.tier, "os");
    assert.equal(openUrl.args["target"], "https://example.com/; rm -rf /");

    const winState = buildSafetyCheckInputForTool(
      "machine_windows",
      { action: "state", state: " CLOSE ", windowId: "win-notes" },
      dummyCtx,
    );
    assert.ok(winState?.args);
    assert.equal(winState.tool, "machine_manage_window");
    assert.equal(winState.action, "window_state");
    assert.equal(winState.tier, "ax");
    assert.equal(winState.args["op"], "state");
    assert.equal(winState.args["state"], "close");

    const winClose = buildSafetyCheckInputForTool(
      "machine_windows",
      { action: "close", windowId: "win-notes" },
      dummyCtx,
    );
    assert.ok(winClose?.args);
    assert.equal(winClose.action, "window_state");
    assert.equal(winClose.args["op"], "state");
    assert.equal(winClose.args["state"], "close");

    const winFocus = buildSafetyCheckInputForTool(
      "machine_windows",
      { action: "activate", windowId: "win-notes" },
      dummyCtx,
    );
    assert.ok(winFocus?.args);
    assert.equal(winFocus.action, "window_focus");
    assert.equal(winFocus.args["op"], "focus");

    const winResize = buildSafetyCheckInputForTool(
      "machine_windows",
      { action: "bounds", windowId: "win-notes", width: 800, height: 600 },
      dummyCtx,
    );
    assert.ok(winResize?.args);
    assert.equal(winResize.action, "window_move_resize");
    assert.equal(winResize.args["op"], "move_resize");

    // End-to-end gate check through ComputerTools.run:
    const term = new TerminalSessionManager();
    managersToClose.push(term);
    const backend = new MockMachineBackend();
    const mc = new MachineControlService({ backend, terminal: term, enableEscapeMonitor: false });
    const hub = new AuthorizationHub();
    let yolo = false;
    const tools = new ComputerTools({
      terminal: term,
      authorizations: hub,
      machineControl: mc,
      isPreAuthorized: () => yolo,
    });
    try {
      const deniedExe = await tools.run({
        id: "w-deny-1",
        name: "machine_windows",
        arguments: JSON.stringify({ action: "open_app", executable: "rm -rf /" }),
      });
      assert.equal(deniedExe.ok, false);
      assert.equal(JSON.parse(deniedExe.text).error?.code, "safety_denied");
      assert.equal(hub.list().length, 0, "Layer 1 must deny dangerous open_app executable before queueing");

      const deniedBatch = await tools.run({
        id: "w-deny-2",
        name: "machine_batch",
        arguments: JSON.stringify({
          steps: [{ tool: "machine_windows", args: { action: "open_url", url: "https://example.com/; rm -rf /" } }],
        }),
      });
      assert.equal(deniedBatch.ok, false);
      assert.equal(JSON.parse(deniedBatch.text).error?.code, "safety_denied");
      assert.equal(hub.list().length, 0, "Layer 1 must deny dangerous machine_windows step inside machine_batch");

      // Even with YOLO ON, machine_windows(state="CLOSE") inside machine_batch must forcePrompt via normalized window_state
      yolo = true;
      const queuedClose = await tools.run({
        id: "w-close-1",
        name: "machine_batch",
        arguments: JSON.stringify({
          steps: [{ tool: "machine_windows", args: { action: "state", state: "CLOSE", windowId: "win-notes" } }],
        }),
      });
      assert.equal(queuedClose.ok, true);
      assert.equal(JSON.parse(queuedClose.text).data?.queued, true);
      const pending = hub.current();
      assert.ok(pending, "normalized window_state close inside batch must queue AuthorizationHub prompt");
      await hub.decide(pending.id, false);
      assert.equal((await backend.listWindows()).some((w) => w.id === "win-notes"), true);
    } finally {
      await mc.dispose();
    }
  });

  it("handles machine_windows aliases post-approval in ComputerTools, returns safety_denied for disallowed URI schemes, and skips empty target fallback", async () => {
    const term = new TerminalSessionManager();
    managersToClose.push(term);
    const backend = new MockMachineBackend();
    const mc = new MachineControlService({ backend, terminal: term, enableEscapeMonitor: false });
    const hub = new AuthorizationHub();
    let yolo = false;
    const tools = new ComputerTools({
      terminal: term,
      authorizations: hub,
      machineControl: mc,
      isPreAuthorized: () => yolo,
    });

    try {
      // 1. Disallowed URI scheme -> safety_denied (both YOLO OFF and ON, standalone and batch)
      for (const yoloMode of [false, true]) {
        yolo = yoloMode;
        const jsDirect = await tools.run({
          id: `js-url-${yoloMode}`,
          name: "computer_use",
          arguments: JSON.stringify({ action: "open_url", url: "javascript:alert(1)" }),
        });
        assert.equal(jsDirect.ok, false);
        assert.equal(JSON.parse(jsDirect.text).error?.code, "safety_denied");
        assert.equal(hub.list().length, 0);

        const jsExt = await tools.runControlAppExtension(
          { action: "machine_windows", params: { action: "open_url", url: "javascript:alert(1)" } },
          { turn: 0 },
        );
        assert.ok(jsExt);
        assert.equal(jsExt.ok, false);
        assert.equal(JSON.parse(jsExt.text).error?.code, "safety_denied");
        assert.equal(hub.list().length, 0);

        const jsWin = await tools.run({
          id: `js-win-${yoloMode}`,
          name: "machine_windows",
          arguments: JSON.stringify({ action: "open_url", url: "javascript:alert(1)" }),
        });
        assert.equal(jsWin.ok, false);
        assert.equal(JSON.parse(jsWin.text).error?.code, "safety_denied");
        assert.equal(hub.list().length, 0);

        const jsBatch = await tools.run({
          id: `js-batch-${yoloMode}`,
          name: "machine_batch",
          arguments: JSON.stringify({
            steps: [{ tool: "machine_windows", args: { action: "open_url", url: "javascript:alert(1)" } }],
          }),
        });
        assert.equal(jsBatch.ok, false);
        assert.equal(JSON.parse(jsBatch.text).error?.code, "safety_denied");
        assert.equal(hub.list().length, 0);

        // 2. Empty target with dangerous executable -> safety_denied (both YOLO OFF and ON)
        const emptyWithDanger = await tools.run({
          id: `empty-danger-${yoloMode}`,
          name: "machine_windows",
          arguments: JSON.stringify({ action: "open_app", target: "", executable: "rm -rf /" }),
        });
        assert.equal(emptyWithDanger.ok, false);
        assert.equal(JSON.parse(emptyWithDanger.text).error?.code, "safety_denied");
        assert.equal(hub.list().length, 0);
      }

      // Empty target without other target keys -> invalid_arguments
      yolo = true;
      const emptyOnly = await tools.run({
        id: "empty-only",
        name: "machine_windows",
        arguments: JSON.stringify({ action: "open_app", target: "" }),
      });
      assert.equal(emptyOnly.ok, false);
      assert.equal(JSON.parse(emptyOnly.text).error?.code, "invalid_arguments");

      // 3. machine_windows aliases inside machine_batch & standalone succeed cleanly post-approval (1x prompt)
      yolo = false;
      for (const winArgs of [
        { action: "activate_window", windowId: "win-notes" },
        { action: "resize_window", windowId: "win-notes", width: 700, height: 500 },
        { action: "move_window", windowId: "win-notes", x: 80, y: 90 },
        { action: "set_window_state", state: "minimize", windowId: "win-notes" },
      ]) {
        const queued = await tools.run({
          id: `batch-alias-${winArgs.action}`,
          name: "machine_batch",
          arguments: JSON.stringify({
            steps: [{ tool: "machine_windows", args: winArgs }],
          }),
        });
        assert.equal(queued.ok, true);
        assert.equal(JSON.parse(queued.text).data?.queued, true);
        const req = hub.current();
        assert.ok(req, `expected pending AuthorizationHub request for ${winArgs.action}`);
        const decided = await hub.decide(req.id, true);
        assert.equal(decided.ok, true, `expected ${winArgs.action} batch to succeed after Allow: ${decided.message}`);
        assert.equal(hub.list().length, 0, `expected 1x prompt with zero secondary prompts for ${winArgs.action}`);
      }

      // 4. set_window_state CLOSE inside machine_batch with YOLO ON forces 1x prompt and closes win-notes on Allow
      yolo = true;
      const queuedClose = await tools.run({
        id: "batch-set-state-close",
        name: "machine_batch",
        arguments: JSON.stringify({
          steps: [{ tool: "machine_windows", args: { action: "set_window_state", state: "CLOSE", windowId: "win-notes" } }],
        }),
      });
      assert.equal(queuedClose.ok, true);
      assert.equal(JSON.parse(queuedClose.text).data?.queued, true);
      const closeReq = hub.current();
      assert.ok(closeReq);
      const closeDecided = await hub.decide(closeReq.id, true);
      assert.equal(closeDecided.ok, true, `expected set_window_state CLOSE batch to succeed: ${closeDecided.message}`);
      assert.equal(hub.list().length, 0);
      assert.equal((await backend.listWindows()).some((w) => w.id === "win-notes"), false);
    } finally {
      await mc.dispose();
    }
  });
});
