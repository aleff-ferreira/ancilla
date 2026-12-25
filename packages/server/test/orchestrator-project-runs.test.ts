import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  OrchestratorChangeChannel,
  compileTeamBlueprint,
  inferAgentCapabilityProfile,
  makeModelRefKey,
  normalizeOrchestratorConfig,
  runOrchestratorEngine,
  type ExecutorRunRequest,
  type OrchestratorCatalogEntry,
  type OrchestratorChangeEvent,
  type OrchestratorConfig,
  type OrchestratorRunView,
  type PlannedDispatch,
} from "@ancilla/daemon";
import { GIT_TXN_FLAGS, NodeWorkspaceTxnManager } from "../src/orchestrator/workspaceTxn.js";

// A team works on a project: every agent does the whole request in a copy of its own, one agent settles what the
// copies differ on by running them, and only that one result reaches the project.

const made: string[] = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function temp(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `ancilla-project-run-${name}-`));
  made.push(dir);
  return dir;
}

const ADD = "export const add = (a, b) => a - b;\n";
const FIXED = "export const add = (a, b) => a + b;\n";
const TEST = `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { add } from "../src/add.mjs";\ntest("adds", () => assert.equal(add(2, 3), 5));\n`;

function project(files: Record<string, string> = {}): string {
  const dir = temp("repo");
  for (const [path, content] of Object.entries({ "src/add.mjs": ADD, "src/other.mjs": "export const other = 1;\n", ...files })) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  for (const args of [["init", "-q"], ["config", "core.autocrlf", "false"], ["add", "-A"], ["commit", "-q", "-m", "start"]]) {
    execFileSync("git", [...GIT_TXN_FLAGS, ...args], { cwd: dir, stdio: "ignore" });
  }
  return dir;
}

function entry(providerId: OrchestratorCatalogEntry["providerId"], modelId: string): OrchestratorCatalogEntry {
  return {
    refKey: makeModelRefKey(providerId, null, modelId),
    providerId,
    providerDisplayName: providerId,
    accountId: null,
    accountLabel: providerId,
    modelId,
    canonicalId: modelId,
    displayLabel: modelId,
    description: null,
    locality: "cloud",
    available: true,
    unavailableReason: null,
    isCanonicalDuplicate: false,
    aliasFor: null,
    profile: inferAgentCapabilityProfile({
      providerId,
      modelId,
      displayLabel: modelId,
      contextLimit: 200_000,
      supportsTools: true,
      isConversational: true,
      locality: "cloud",
    }),
  };
}

const CATALOG = [entry("claude", "claude-opus-5"), entry("codex", "gpt-5.4"), entry("codex", "gpt-luna"), entry("muse", "muse-spark-1.3")];
const LEAD = { providerId: "claude" as const, accountId: null, modelId: "claude-opus-5" };
const TEAM = [
  { agentKey: "small", providerId: "codex" as const, accountId: null, modelId: "gpt-luna" },
  { agentKey: "strong", providerId: "codex" as const, accountId: null, modelId: "gpt-5.4" },
  { agentKey: "third", providerId: "muse" as const, accountId: null, modelId: "muse-spark-1.3" },
];

/** What an agent does in its copy; it reports in the end, or is cut off after some work. */
type Agent = (root: string, req: ExecutorRunRequest) => string | { cutOffAfter: string } | Promise<string>;
const edit = (path: string, content: string, report = "Fixed."): Agent => (root) => {
  writeFileSync(join(root, path), content);
  return report;
};

async function run(params: {
  repo: string;
  agents: Record<string, Agent>;
  prompt?: string;
  /** What was said in the thread before. */
  threadContext?: string;
  config?: Partial<OrchestratorConfig>;
  writer?: string;
  /** The waves as the Lead plans them, one after the other; then it asks for the answer. */
  plans?: Array<Partial<PlannedDispatch>[]>;
  stopAfterFirstWave?: boolean;
  resumeFromView?: OrchestratorRunView;
  onUpdate?: (view: OrchestratorRunView) => void;
  changes?: OrchestratorChangeChannel;
  /** The user stops the run, without wanting an answer, while its result is being applied. */
  stopWhileApplying?: boolean;
  /** Saving the run's state fails once its result is in the project. */
  cannotSave?: boolean;
}) {
  const config = normalizeOrchestratorConfig({ orchestrator: LEAD, executors: TEAM, ...params.config }, true);
  const blueprint = compileTeamBlueprint({
    orchestrator: config.orchestrator,
    executors: config.executors,
    catalog: CATALOG,
    strategy: config.strategy,
    workspaceAccess: config.workspaceAccess,
  });
  const requests: ExecutorRunRequest[] = [];
  const leadCalls: string[] = [];
  const answerPrompts: string[] = [];
  const saved: OrchestratorRunView[] = [];
  const durable: OrchestratorRunView[] = [];
  const [stop, hardStop] = [new AbortController(), new AbortController()];
  const stageBaseDir = temp("stage");
  const txnManager = new NodeWorkspaceTxnManager({ dataDir: temp("data"), stageBaseDir });
  if (params.stopWhileApplying) {
    const promote = txnManager.promoteCandidate.bind(txnManager);
    txnManager.promoteCandidate = (...args) => {
      stop.abort();
      hardStop.abort();
      return promote(...args);
    };
  }
  const outcome = await runOrchestratorEngine(
    {
      runId: `run-${made.length}`,
      sessionId: "s",
      prompt: params.prompt ?? "Fix add.",
      config,
      blueprint,
      workspaceSnapshot: null,
      threadContext: params.threadContext ?? null,
      hasWorkspace: true,
      createdAt: "2026-12-23T00:00:00.000Z",
      stopWritesSynthesis: !params.stopWhileApplying,
      ...(params.resumeFromView ? { resumeFromView: params.resumeFromView } : {}),
    },
    {
      now: () => Date.now(),
      onUpdate: (view) => params.onUpdate?.(view),
      ...(params.changes ? { changeSource: params.changes } : {}),
      onCheckpoint: async (view, options) => {
        saved.push(structuredClone(view));
        if (options?.durable && params.cannotSave) throw new Error("database or disk is full");
        if (options?.durable) durable.push(structuredClone(view));
        if (params.stopAfterFirstWave && view.waves.length === 1 && view.waves[0]!.endedAt) stop.abort();
      },
      repoRoot: params.repo,
      txnManager,
      callOrchestrator: async (req) => {
        leadCalls.push(req.kind);
        if (req.kind === "synthesize") answerPrompts.push(req.prompt);
        if (params.plans && req.kind !== "synthesize") {
          const dispatches = (params.plans.shift() ?? []).map((d) => ({
            taskTitle: "Work", instructions: "Do it.", mode: "read-only", dependsOnArtifacts: [], verifyArtifactId: null, expectedOutput: "Findings", ...d,
          }));
          return { text: JSON.stringify({ thought: "Plan.", action: dispatches.length ? "dispatch" : "synthesize", waveGoal: "Work", dispatches }), usage: null };
        }
        return { text: params.writer ?? "Written by the Lead.", usage: null };
      },
      runExecutor: async (req) => {
        requests.push(req);
        const agent = params.agents[req.executor.agentKey];
        try {
          assert.ok(agent, `no script for ${req.executor.agentKey}`);
          const text = await agent(req.worktreePath ?? params.repo, req);
          if (typeof text !== "string") return { status: "timed_out", text: "", partialText: text.cutOffAfter, usage: null, toolCalls: 3, error: "Timed out." };
          // Everyone has read what the others change: in copies of their own that makes nobody's work outdated.
          return { status: "completed", text, usage: null, toolCalls: 1, error: null, filesRead: ["src/add.mjs", "src/other.mjs"], filesModified: [join(req.worktreePath ?? params.repo, "src/add.mjs")] };
        } catch (error) {
          return { status: "failed", text: "", usage: null, toolCalls: 0, error: String(error) };
        }
      },
    },
    stop.signal,
    hardStop.signal,
  );
  const failures = outcome.view.waves.flatMap((w) => w.dispatches).flatMap((d) => d.error ?? []);
  assert.deepEqual(failures.filter((error) => !/refused|no script for|Timed out\.|Proactively aborted/.test(error)), [], "no agent fails because of us");
  const leftovers = readdirSync(stageBaseDir).flatMap((d) => readdirSync(join(stageBaseDir, d)));
  assert.deepEqual(leftovers, [], "no copy of the project is left behind");
  return { outcome, requests, leadCalls, answerPrompts, saved, durable, view: outcome.view, answer: outcome.synthesis ?? "" };
}

const read = (repo: string, path: string): string => readFileSync(join(repo, path), "utf8");
/** What the user tells a running run. */
const added = (summary: string): OrchestratorChangeEvent => ({
  eventId: summary,
  kind: "requirement",
  action: "add",
  premiseId: `req:${summary}`,
  summary,
  timestamp: "2026-12-24T00:00:00.000Z",
});
const refuse: Agent = () => {
  throw new Error("refused");
};

describe("Orchestrator runs in a project", () => {
  it("lets every agent do the whole request, then applies the one result an agent settled by running the versions", async () => {
    const repo = project();
    const seen: Record<string, unknown> = {};
    const { outcome, requests, leadCalls, view, answer } = await run({
      repo,
      agents: {
        small: edit("src/add.mjs", "export const add = (a, b) => b - a;\n", "Swapped the operands."),
        strong: edit("src/add.mjs", FIXED, "Changed minus to plus."),
        third: () => "Nothing is wrong with it.",
        lead: (root, req) => {
          seen["start"] = read(root, "src/add.mjs");
          seen["project"] = read(repo, "src/add.mjs");
          seen["versions"] = [2, 3, "original"].map((n) => read(root, `.ancilla-tmp/versions/${n}/src/add.mjs`));
          seen["prompt"] = req.prompt;
          writeFileSync(join(root, "src/add.mjs"), `// adds\n${FIXED}`);
          return "`add` now adds.";
        },
      },
    });

    assert.equal(outcome.status, "completed", outcome.failure ?? "");
    assert.equal(answer, "`add` now adds.");
    assert.equal(read(repo, "src/add.mjs"), `// adds\n${FIXED}`);
    assert.deepEqual(requests.map((r) => [r.wave, r.executor.agentKey, r.mode]).sort(), [
      [1, "small", "workspace-write"],
      [1, "strong", "workspace-write"],
      [1, "third", "workspace-write"],
      [2, "lead", "workspace-write"],
    ]);
    assert.deepEqual(leadCalls, [], "no planning and no report about the reports");
    assert.deepEqual([view.settledBy, view.convergence?.status], ["agent", "converged"]);
    assert.equal(seen["start"], FIXED, "the settling copy starts as the strongest agent's version");
    assert.equal(seen["project"], ADD, "the project is untouched while the team works");
    assert.deepEqual(seen["versions"], ["export const add = (a, b) => b - a;\n", ADD, ADD]);
    const prompt = String(seen["prompt"]);
    assert.match(prompt, /Fix add\./);
    assert.match(prompt, /`src\/add\.mjs`: version 1 has its own change; version 2 has its own change; version 3 leaves it as it was/);
    assert.match(prompt, /Report of version 1\nChanged minus to plus\./);
    assert.match(prompt, /Report of version 2\nSwapped the operands\./);
    assert.match(prompt, /What all versions agree on is settled/);
    assert.match(prompt, /A result that does not fit what they describe is wrong/);
    assert.match(prompt, /Only where it stays open, [^.]*what works in the original goes on working as it does/);
    assert.equal(view.versions?.appliedArtifactId, view.blackboard.find((a) => a.wave === 2)?.artifactId);
    assert.deepEqual(view.blackboard.map((a) => [a.agentKey, a.filesModified]).sort(), [
      ["lead", ["src/add.mjs"]],
      ["small", ["src/add.mjs"]],
      ["strong", ["src/add.mjs"]],
      ["third", []],
    ]);
  });

  it("settles nothing when agents made the same changes on their own", async () => {
    const repo = project();
    const { outcome, requests, leadCalls, answer } = await run({
      repo,
      agents: { small: edit("src/add.mjs", FIXED, "small"), strong: edit("src/add.mjs", FIXED, "strong"), third: edit("src/add.mjs", FIXED, "third") },
    });
    assert.equal(outcome.status, "completed", outcome.failure ?? "");
    assert.equal(requests.length, 3);
    assert.deepEqual(leadCalls, []);
    assert.equal(answer, "strong", "the strongest agent's own report");
    assert.equal(read(repo, "src/add.mjs"), FIXED);
  });

  it("lets a second model settle when the first cannot, and falls back to the best version when none can", async () => {
    const agents = { small: edit("src/add.mjs", "broken\n", "small"), strong: edit("src/add.mjs", FIXED, "strong"), third: () => "third", lead: refuse };
    const repo = project();
    const second = await run({
      repo,
      agents: { ...agents, strong: (root, req) => (req.wave === 1 ? agents.strong(root, req) : "Settled by the second.") },
    });
    assert.equal(second.answer, "Settled by the second.");
    assert.equal(second.outcome.status, "completed", second.outcome.failure ?? "");
    assert.equal(second.view.finalAnswerAuthor !== undefined, true);
    assert.equal(read(repo, "src/add.mjs"), FIXED);

    const other = project();
    const none = await run({ repo: other, agents: { ...agents, strong: (root, req) => (req.wave === 1 ? agents.strong(root, req) : refuse(root, req)) } });
    assert.equal(none.outcome.status, "partial");
    assert.equal(none.view.settledBy, undefined);
    assert.match(none.answer, /could not be settled into one, so this is .+ own\.\*\n\nstrong/);
    assert.equal(read(other, "src/add.mjs"), FIXED);
  });

  it("answers a question without touching the project, and looks the differences up in it", async () => {
    const repo = project();
    const agents = { small: () => "It adds.", strong: () => "It subtracts.", third: () => "It adds." };
    const settled = await run({ repo, prompt: "What does add do?", agents: { ...agents, lead: () => "It subtracts, despite its name." } });
    assert.equal(settled.answer, "It subtracts, despite its name.");
    assert.equal(settled.outcome.status, "completed", settled.outcome.failure ?? "");
    const last = settled.requests.at(-1)!;
    assert.deepEqual([last.executor.agentKey, last.mode], ["lead", "read-only"]);
    assert.match(last.prompt, /## Analyst 2\nIt subtracts\./);
    assert.equal(read(repo, "src/add.mjs"), ADD);

    const oneWave = await run({ repo, prompt: "What does add do?", agents, config: { maxWaves: 1 } });
    assert.deepEqual(oneWave.leadCalls, ["synthesize"], "without a round to settle in, the Lead reconciles the answers");
    assert.equal(oneWave.answer, "Written by the Lead.");
  });

  it("applies requested changes to existing tests", async () => {
    const repo = project({ "test/add.test.mjs": TEST, "src/add.mjs": FIXED });
    const updated = TEST.replace("add(2, 3), 5", 'add(2, 3), "5"');
    const change: Agent = (root) => {
      writeFileSync(join(root, "src/add.mjs"), "export const add = (a, b) => String(a + b);\n");
      writeFileSync(join(root, "test/add.test.mjs"), updated);
      return "add returns text now, and its test expects that.";
    };
    const { outcome, answer } = await run({ repo, prompt: "Let add return text.", agents: { small: change, strong: change, third: change } });
    assert.equal(read(repo, "test/add.test.mjs"), updated);
    assert.equal(read(repo, "src/add.mjs"), "export const add = (a, b) => String(a + b);\n");
    assert.equal(outcome.status, "completed", outcome.failure ?? "");
    assert.match(answer, /the original ones fail\. It changes these tests: test\/add\.test\.mjs\.\*\n\nadd returns text now/);
  });

  it("says so when a planned run leaves changes to existing tests out", async () => {
    const repo = project({ "test/add.test.mjs": TEST });
    const change: Agent = (root) => {
      writeFileSync(join(root, "src/add.mjs"), FIXED);
      writeFileSync(join(root, "test/add.test.mjs"), `${TEST}// checked\n`);
      return "Fixed add and its test.";
    };
    const { view } = await run({
      repo,
      agents: { small: change, strong: change, third: change },
      config: { executionRegime: "coordinated-team", verificationPolicy: "off", maxWaves: 1 },
    });
    assert.equal(read(repo, "src/add.mjs"), FIXED);
    assert.equal(read(repo, "test/add.test.mjs"), TEST);
    assert.ok(view.blackboard.some((a) => a.content.includes("Changes to existing tests were not applied to the project: test/add.test.mjs")));
  });

  it("keeps agents in their copies when the request or the Lead names the project by its path", async () => {
    // Does what it is told, where it is told to, and says where it did it.
    const obedient: Agent = (_root, req) => {
      const named = /Fix add in (\S+?)\/src\/add\.mjs/.exec(req.prompt)?.[1];
      if (!named) return "Looked around.";
      writeFileSync(join(named, "src/add.mjs"), FIXED);
      return `Fixed ${named}/src/add.mjs`;
    };
    const agents = { small: obedient, strong: obedient, third: obedient };
    for (const planned of [false, true]) {
      const repo = project();
      const order = `Fix add in ${repo}/src/add.mjs`;
      const { view, answer } = await run({
        repo,
        agents,
        ...(planned
          ? {
              plans: [[{ agentKey: "strong", mode: "workspace-write", instructions: order }]],
              config: { executionRegime: "coordinated-team", verificationPolicy: "off", maxWaves: 1 },
            }
          : { prompt: order }),
      });
      assert.equal(read(repo, "src/add.mjs"), FIXED);
      assert.equal(view.blackboard.some((a) => a.hostEscapeDetected), false, "nobody has left a copy");
      const reports = view.blackboard.filter((a) => a.content.startsWith("Fixed "));
      assert.ok(reports.length > 0 && reports.every((a) => a.content.startsWith(`Fixed ${repo}/src/add.mjs`)), "and their reports name the project");
      if (!planned) assert.ok(answer.includes(`Fixed ${repo}/src/add.mjs`), answer);
    }
  });

  it("still points an agent to a file that git ignores, which only the project has", async () => {
    const repo = project({ ".gitignore": "data/\n" });
    mkdirSync(join(repo, "data"));
    writeFileSync(join(repo, "data/cases.csv"), "1,2,3\n");
    const seen: string[] = [];
    const look: Agent = (root, req) => {
      const [, cases, source, created] = /cases (\S+), source (\S+), new file (\S+)\./.exec(req.prompt)!;
      seen.push(readFileSync(cases!, "utf8"));
      assert.equal(source, `${root}/src/add.mjs`);
      assert.equal(created, `${root}/data/new.csv`);
      return "Looked.";
    };
    await run({
      repo,
      prompt: `Look at them: cases ${repo}/data/cases.csv, source ${repo}/src/add.mjs, new file ${repo}/data/new.csv.`,
      agents: { small: look, strong: look, third: look },
    });
    assert.ok(seen.length >= 3 && seen.every((text) => text === "1,2,3\n"));
  });

  it("lets a check run what it checks, and leaves nothing of it in the project", async () => {
    const repo = project();
    const checked: Array<{ mode: string; own: boolean; code: string; asked: string; commit: string; status: string }> = [];
    const agent: Agent = (root, req) => {
      if (!req.prompt.includes("BLINDED ADVERSARIAL VERIFICATION TARGET")) {
        writeFileSync(join(root, "src/add.mjs"), FIXED);
        return "## Key Findings\n- add in src/add.mjs adds now.";
      }
      const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
      checked.push({
        mode: req.mode, own: Boolean(req.worktreePath), code: read(root, "src/add.mjs"),
        asked: req.prompt, commit: git("show", "--name-only", "--format=", "HEAD"), status: git("status", "--porcelain"),
      });
      writeFileSync(join(root, "src/add.mjs"), "broken to see whether a test notices");
      writeFileSync(join(root, "try.mjs"), "console.log(1);");
      return "Verdict: verified";
    };
    const { view, answerPrompts } = await run({
      repo,
      plans: [[{ agentKey: "strong", mode: "workspace-write" }]],
      config: { executionRegime: "coordinated-team", verificationPolicy: "strict", executors: TEAM.slice(0, 2), maxWaves: 3 },
      agents: { strong: agent, small: agent },
    });
    const check = view.blackboard.find((a) => a.verdict === "verified");
    const own = checked.find((c) => c.mode === "workspace-write" && c.own && c.code === FIXED);
    assert.ok(own, JSON.stringify(checked));
    // What the checker is told of its copy is so, and what the author of the answer is told of the project as well.
    assert.match(own.asked, /its last commit holds the team's changes: `git show` has them, and `git status` is clean/);
    assert.match(own.commit, /^src\/add\.mjs$/m);
    assert.equal(own.status, "");
    assert.match(answerPrompts[0] ?? "", /in the files of the user's project, and nothing has been committed/);
    assert.match(execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" }), /^ M src\/add\.mjs$/m);
    assert.deepEqual(check?.filesModified, []);
    assert.match(check?.content ?? "", /The project does not have these changes: src.add\.mjs/, "and whoever reads the check knows");
    assert.equal(read(repo, "src/add.mjs"), FIXED);
    assert.equal(existsSync(join(repo, "try.mjs")), false);
  });

  it("lets a check that was planned behind a change see the change", async () => {
    const planned = (): Array<Partial<PlannedDispatch>[]> => [
      [
        { agentKey: "strong", taskTitle: "Fix add", mode: "workspace-write" },
        { agentKey: "small", taskTitle: "Try the fixed code", dependsOnDispatchIndices: [0] },
        { agentKey: "third", taskTitle: "Sum up the check", dependsOnDispatchIndices: [1] },
      ],
    ];
    const config = { executionRegime: "coordinated-team", verificationPolicy: "off", maxWaves: 1 } as const;
    const seen: string[] = [];
    const look: Agent = (root) => {
      seen.push(read(root, "src/add.mjs"));
      return "Tried it.";
    };
    const repo = project();
    const done = await run({ repo, plans: planned(), config, agents: { strong: edit("src/add.mjs", FIXED), small: look, third: look } });
    assert.deepEqual(seen, [FIXED, FIXED]);
    assert.deepEqual(done.view.waves.map((w) => w.dispatches.map((d) => d.agentKey)), [["strong"], ["small", "third"]]);
    const [check, summary] = done.view.waves[1]!.dispatches;
    assert.deepEqual(check!.dependsOnArtifacts, ["A1"], "it reads the report on the change");
    assert.deepEqual(summary!.dependsOnDispatchIds, [check!.dispatchId], "and is still followed by its own successor");
    assert.equal(done.leadCalls.filter((kind) => kind !== "synthesize").length, 1, "the plan was made once");

    // Nothing to check when the change failed.
    seen.length = 0;
    const failed = await run({ repo: project(), plans: planned(), config, agents: { strong: refuse, small: look, third: look } });
    assert.equal(failed.requests.some((req) => req.taskTitle === "Try the fixed code"), false);
  });

  it("does not hold a test that failed before the run against anyone", async () => {
    const failing = `import { test } from "node:test";\ntest("not ready", () => { throw new Error("known"); });\n`;
    const repo = project({ "test/add.test.mjs": TEST, "test/known.test.mjs": failing });
    const fix = edit("src/add.mjs", FIXED, "Fixed add.");
    const { outcome, requests, answer } = await run({ repo, agents: { small: fix, strong: fix, third: fix } });
    assert.equal(read(repo, "src/add.mjs"), FIXED);
    assert.equal(outcome.status, "completed", outcome.failure ?? "");
    assert.equal(requests.length, 3, "nobody is sent back to repair it");
    assert.match(answer, /fail, as they did before anyone changed anything\.\*\n\nFixed add\./);
  });

  it("sends an agent back when its change broke a test, and trusts its version least", async () => {
    const repo = project({ "test/add.test.mjs": TEST, "src/add.mjs": FIXED });
    const turns: string[] = [];
    let start = "";
    const { outcome, answer } = await run({
      repo,
      prompt: "Tidy add.",
      agents: {
        small: edit("src/add.mjs", `// tidy\n${FIXED}`, "small"),
        strong: (root, req) => {
          turns.push(req.prompt);
          writeFileSync(join(root, "src/add.mjs"), `${ADD}// try ${turns.length}\n`);
          return "strong";
        },
        third: edit("src/add.mjs", `// tidy\n${FIXED}`, "third"),
        lead: (root) => {
          start = read(root, "src/add.mjs");
          return "Tidied.";
        },
      },
    });
    assert.ok(turns.length > 1, "it was told");
    assert.match(turns[1]!, /These tests passed before your changes/);
    assert.equal(start, `// tidy\n${FIXED}`);
    assert.equal(answer, "Tidied.");
    assert.equal(outcome.status, "completed", outcome.failure ?? "");
  });

  it("prefers a version that passes the project's tests to a settled result that breaks them", async () => {
    const repo = project({ "test/add.test.mjs": TEST, "src/add.mjs": FIXED });
    const { outcome, answer } = await run({
      repo,
      prompt: "Tidy add.",
      agents: {
        small: edit("src/add.mjs", `// small\n${FIXED}`, "small"),
        strong: edit("src/add.mjs", `// strong\n${FIXED}`, "strong"),
        third: () => "third",
        lead: edit("src/add.mjs", ADD, "Settled, but wrong."),
      },
    });
    assert.equal(read(repo, "src/add.mjs"), `// strong\n${FIXED}`);
    assert.match(answer, /The settled result broke the project's own tests, so this is .+ own\.\*\n\nstrong$/);
    assert.equal(outcome.status, "partial");
  });

  it("never overwrites what the user changed meanwhile, and hands the result over instead", async () => {
    const agents = (userEdit: () => void): Record<string, Agent> => ({
      small: edit("src/add.mjs", FIXED, "small"),
      strong: (root) => {
        userEdit();
        return edit("src/add.mjs", FIXED, "strong")(root, undefined as never);
      },
      third: edit("src/add.mjs", FIXED, "third"),
    });
    const elsewhere = project();
    const applied = await run({ repo: elsewhere, agents: agents(() => writeFileSync(join(elsewhere, "src/other.mjs"), "mine\n")) });
    assert.equal(read(elsewhere, "src/add.mjs"), FIXED, "an edit to another file does not cost the team its result");
    assert.equal(read(elsewhere, "src/other.mjs"), "mine\n");
    assert.match(applied.answer, /^strong\n\n> \*Files in the project changed while the agents worked/);

    const same = project();
    const kept = await run({ repo: same, agents: agents(() => writeFileSync(join(same, "src/add.mjs"), "mine\n")) });
    assert.equal(read(same, "src/add.mjs"), "mine\n");
    assert.equal(kept.outcome.status, "partial");
    assert.match(kept.answer, /The changes were not applied to the project: [\s\S]*~~~~diff\n[\s\S]*\+export const add = \(a, b\) => a \+ b;/);
    const folder = /They are kept in (.+?)\.\*/.exec(kept.answer)![1]!;
    assert.equal(readFileSync(join(folder, "files", "src", "add.mjs"), "utf8"), FIXED);
    assert.ok(existsSync(join(folder, "changes.patch")));
  });

  it("changes nothing after the user stops the run", async () => {
    const repo = project();
    const { requests, answer, outcome } = await run({
      repo,
      stopAfterFirstWave: true,
      agents: { small: edit("src/add.mjs", "a\n", "small"), strong: edit("src/add.mjs", FIXED, "strong"), third: () => "third" },
    });
    assert.equal(requests.length, 3);
    assert.equal(read(repo, "src/add.mjs"), ADD);
    assert.equal(outcome.status, "partial");
    assert.match(answer, /not applied to the project: the run was stopped/);
  });

  it("starts an interrupted run over when its changes were still held back", async () => {
    const repo = project();
    const agents = { small: edit("src/add.mjs", FIXED, "small"), strong: edit("src/add.mjs", FIXED, "strong"), third: edit("src/add.mjs", FIXED, "third") };
    const interrupted = await run({ repo, agents, stopAfterFirstWave: true });
    assert.equal(interrupted.view.versions?.appliedArtifactId, null);
    assert.equal(read(repo, "src/add.mjs"), ADD);

    const resumed = await run({ repo, agents, resumeFromView: interrupted.view });
    assert.equal(resumed.requests.length, 3, "the copies are gone, so the work is done again");
    assert.equal(read(repo, "src/add.mjs"), FIXED);
    assert.equal(resumed.outcome.status, "completed", resumed.outcome.failure ?? "");

    const applied = resumed.saved.find((view) => view.status === "running" && view.versions?.appliedArtifactId);
    assert.ok(applied, "that the result was applied is saved before anything else can go wrong");
    const done = await run({ repo, agents, resumeFromView: { ...applied, status: "interrupted" } });
    assert.equal(done.requests.length, 0, "applied changes are not made twice");
    assert.equal(done.outcome.status, "completed", done.outcome.failure ?? "");
  });

  it("lets the team start again when it was cut off before anyone had finished", async () => {
    const repo = project();
    const agents = { small: edit("src/add.mjs", FIXED, "small"), strong: edit("src/add.mjs", FIXED, "strong"), third: edit("src/add.mjs", FIXED, "third") };
    const first = await run({ repo: project(), agents });
    const begun = first.saved.find((view) => view.waves.length === 1 && view.blackboard.length === 0)!;
    const resumed = await run({ repo, agents, resumeFromView: { ...begun, status: "interrupted" } });
    assert.deepEqual(resumed.leadCalls, [], "no Lead plans it instead");
    assert.deepEqual(resumed.requests.map((r) => [r.wave, r.mode]), Array(3).fill([2, "workspace-write"]));
    assert.equal(read(repo, "src/add.mjs"), FIXED);
    assert.equal(resumed.outcome.status, "completed", resumed.outcome.failure ?? "");

    const failing = await run({ repo: project(), agents: { small: refuse, strong: refuse, third: refuse } });
    assert.equal(failing.outcome.status, "failed");
    assert.equal(failing.requests.length, 3, "agents that fail are not sent off again and again");
    const later = await run({ repo: project(), agents, resumeFromView: failing.view });
    assert.equal(later.outcome.status, "completed", later.outcome.failure ?? "");
  });

  it("leaves a run that a Lead had planned with its Lead", async () => {
    const look = { small: () => "add subtracts", strong: () => "add subtracts", third: () => "add subtracts" };
    const planned = await run({ repo: project(), agents: look, config: { executionRegime: "coordinated-team", verificationPolicy: "off", maxWaves: 1 } });
    assert.equal(planned.view.versions, undefined);
    const resumed = await run({ repo: project(), agents: look, resumeFromView: { ...planned.view, status: "interrupted" }, config: { verificationPolicy: "off" } });
    assert.ok(resumed.leadCalls.includes("plan"));
    assert.equal(resumed.view.versions, undefined);
  });

  it("does what the user adds while the team works, whenever it comes", async () => {
    for (const when of ["small", "lead"]) {
      const repo = project();
      const changes = new OrchestratorChangeChannel();
      const prompts: Record<string, string[]> = {};
      const agent = (key: string, body: string): Agent => (root, req) => {
        (prompts[key] ??= []).push(req.prompt);
        if (key === when && prompts[key]!.length === 1) changes.push(added("Also add subtract."));
        const more = req.prompt.includes("Also add subtract.") ? "export const subtract = (a, b) => a - b;\n" : "";
        writeFileSync(join(root, "src/add.mjs"), `${body}${more}`);
        return `${key} did it`;
      };
      const { outcome, answer } = await run({
        repo,
        changes,
        // All agree at first, so only the addition calls for another round.
        agents: { small: agent("small", FIXED), strong: agent("strong", when === "lead" ? `// strong\n${FIXED}` : FIXED), third: agent("third", FIXED), lead: agent("lead", FIXED) },
      });
      assert.match(read(repo, "src/add.mjs"), /subtract/, when);
      assert.equal(answer, "lead did it");
      assert.match(prompts["lead"]!.at(-1)!, /The user has added since:\n- Also add subtract\.[\s\S]*The user added the end of the request after this work had begun\./);
      assert.equal(prompts["small"]!.length, 1, "nobody starts from scratch for it");
      assert.equal(outcome.status, "completed", outcome.failure ?? "");
    }
  });

  it("goes on when packages or the branch change in the project meanwhile", async () => {
    const repo = project();
    const changes = new OrchestratorChangeChannel();
    const seen = (premiseId: string): OrchestratorChangeEvent => ({ ...added(premiseId), kind: "evidence", action: "update", premiseId, affectedFiles: ["src/add.mjs"] });
    const { requests, outcome } = await run({
      repo,
      changes,
      agents: {
        small: (root, req) => {
          changes.push(seen("workspace:lockfile"));
          return edit("src/add.mjs", FIXED, "small")(root, req);
        },
        strong: edit("src/add.mjs", FIXED, "strong"),
        third: (root, req) => {
          changes.push(seen("git:head"));
          return edit("src/add.mjs", FIXED, "third")(root, req);
        },
      },
    });
    assert.equal(requests.length, 3);
    assert.equal(outcome.status, "completed", outcome.failure ?? "");
    assert.equal(read(repo, "src/add.mjs"), FIXED);
  });

  it("does not blame a version for what the user does while its tests run, or for tests that cannot be counted", async () => {
    const slow = TEST.replace('test("adds", () =>', 'test("adds", async () => { await new Promise((r) => setTimeout(r, 700));').replace("5));", "5); });");
    const repo = project({ "test/add.test.mjs": slow, "src/add.mjs": FIXED });
    let saved = false;
    const { answer, outcome } = await run({
      repo,
      prompt: "Tidy add.",
      onUpdate: (view) => {
        if (saved || !/E_strict/.test(view.waves[1]?.dispatches[0]?.activity ?? "")) return;
        saved = true;
        setTimeout(() => writeFileSync(join(repo, "src/other.mjs"), "mine\n"), 300);
      },
      agents: {
        small: edit("src/add.mjs", `// small\n${FIXED}`, "small"),
        strong: edit("src/add.mjs", `// strong\n${FIXED}`, "strong"),
        third: () => "third",
        lead: edit("src/add.mjs", `// settled\n${FIXED}`, "Settled."),
      },
    });
    assert.ok(saved);
    assert.equal(read(repo, "src/add.mjs"), `// settled\n${FIXED}`);
    assert.match(answer, /^Settled\./);
    assert.equal(outcome.status, "completed", outcome.failure ?? "");
    assert.ok(outcome.view.blackboard.some((a) => a.hostEscapeDetected), "the run knows that the project changed");
    assert.equal(outcome.view.waves[1]!.dispatches[0]!.activity, "Completed (E_strict ✓)", "and calls nobody's work blocked for it");
    assert.match(outcome.view.harborSummary?.outputExcerpt ?? "", /^(?!.*ESCAPE).*adds/s, "nor does what an agent is given to repair its version by");

    const uncounted = project({ "package.json": '{"scripts":{"test":"node -e 0"}}\n', "test/add.test.mjs": TEST });
    const fix = edit("src/add.mjs", FIXED, "Fixed.");
    const quiet = await run({ repo: uncounted, agents: { small: fix, strong: fix, third: fix } });
    assert.equal(quiet.answer, "Fixed.");
    assert.equal(quiet.outcome.status, "completed", quiet.outcome.failure ?? "");
  });

  it("says what the agents wrote that never reaches the project", async () => {
    const repo = project({ ".gitignore": ".env\nbuild/\n" });
    const agent: Agent = (root) => {
      writeFileSync(join(root, ".env"), "PORT=4000\n");
      mkdirSync(join(root, "build"), { recursive: true });
      writeFileSync(join(root, "build", "out.js"), "1;\n");
      writeFileSync(join(root, "src/add.mjs"), FIXED);
      return "Fixed add, set the port in .env and ran the build.";
    };
    const { answer, outcome } = await run({ repo, agents: { small: agent, strong: agent, third: agent } });
    assert.equal(read(repo, "src/add.mjs"), FIXED);
    assert.equal(existsSync(join(repo, ".env")), false);
    assert.match(answer, /^> \*Not copied into the project, because git ignores it or it may hold secrets or build output: \.env\.\*\n\nFixed add/);
    assert.equal(outcome.status, "partial");
  });

  it("hands over an ignored file only if an agent says that it is part of the result, and tells so", async () => {
    const makes = (says: boolean): Agent => (root, req) => {
      assert.equal(existsSync(join(root, ".env")), false, "agents do not get to see the user's");
      assert.match(req.prompt, /write their paths into `\.ancilla-tmp\/hand-over\.txt`, one on a line/);
      writeFileSync(join(root, ".env"), "PORT=4000\n");
      writeFileSync(join(root, "data.db"), "scratch\n");
      writeFileSync(join(root, "src/add.mjs"), FIXED);
      if (says) writeFileSync(join(root, ".ancilla-tmp/hand-over.txt"), "./.env\n../outside\nnot there\n");
      return "Created .env and fixed add.";
    };
    const prompt = "Create a .env file that sets PORT to 4000, and fix add.";
    for (const useGit of [true, false]) {
      const repo = project({ ".gitignore": ".env\n*.db\n" });
      if (!useGit) rmSync(join(repo, ".git"), { recursive: true });
      const silent = { small: makes(false), strong: makes(false), third: makes(false) };
      const kept = await run({ repo, prompt, agents: silent });
      assert.deepEqual([kept.outcome.status, existsSync(join(repo, ".env")), read(repo, "src/add.mjs")], ["partial", false, FIXED]);
      assert.match(kept.answer, /^> \*Not copied into the project, because git ignores it or it may hold secrets or build output: \.env\.\*\n/);

      // The one that settles starts from a version that has it, and changes something else.
      const lead: Agent = (root) => {
        assert.equal(readFileSync(join(root, ".env"), "utf8"), "PORT=4000\n");
        writeFileSync(join(root, "src/other.mjs"), "settled\n");
        return "Created .env.";
      };
      const differs: Agent = (root, req) => {
        const text = makes(true)(root, req);
        writeFileSync(join(root, "src/other.mjs"), "another\n");
        return text;
      };
      if (!useGit) rmSync(join(repo, "data.db"), { force: true });
      const made = await run({ repo, prompt, agents: { small: differs, strong: makes(true), third: makes(true), lead } });
      assert.deepEqual([read(repo, ".env"), read(repo, "src/other.mjs"), existsSync(join(repo, "data.db"))], ["PORT=4000\n", "settled\n", !useGit]);
      assert.equal(made.answer, useGit ? "> *Also new in your project, where git ignores it: .env.*\n\nCreated .env." : "Created .env.");
      assert.equal(made.outcome.status, "completed", made.outcome.failure ?? "");

      writeFileSync(join(repo, ".env"), "PORT=3000\nKEY=mine\n");
      writeFileSync(join(repo, "src/add.mjs"), ADD);
      const there = await run({ repo, prompt, agents: { small: makes(true), strong: makes(true), third: makes(true) } });
      assert.deepEqual([there.outcome.status, read(repo, ".env"), read(repo, "src/add.mjs")], ["partial", "PORT=3000\nKEY=mine\n", FIXED]);
    }
  });

  it("hands over a build that was asked for, but does not mix it with one that is there", async () => {
    const prompt = "Run the build, so that dist/ has the pages.";
    const build = (listed: boolean): Agent => (root) => {
      mkdirSync(join(root, "dist"));
      for (const page of ["index.html", "about.html"]) writeFileSync(join(root, "dist", page), "new\n");
      if (listed) writeFileSync(join(root, ".ancilla-tmp/hand-over.txt"), "dist/index.html\ndist/about.html\n");
      return "`dist/` has both pages.";
    };
    // One of the team does not say that they are part of the result.
    const agents = { small: build(false), strong: build(true), third: build(true), lead: () => "`dist/` has both pages." };
    const repo = project({ ".gitignore": "dist\n" });
    const first = await run({ repo, prompt, agents });
    assert.equal(first.answer, "> *Also new in your project, where git ignores it: dist/index.html, dist/about.html.*\n\n`dist/` has both pages.");
    assert.deepEqual([first.outcome.status, readdirSync(join(repo, "dist")).sort()], ["completed", ["about.html", "index.html"]]);

    rmSync(join(repo, "dist"), { recursive: true });
    mkdirSync(join(repo, "dist"));
    writeFileSync(join(repo, "dist", "index.html"), "old\n");
    const again = await run({ repo, prompt, agents });
    assert.match(again.answer, /^> \*Not copied into the project, because git ignores it or it may hold secrets or build output: dist\/\.\*\n\n`dist/);
    assert.deepEqual([again.outcome.status, readdirSync(join(repo, "dist")), read(repo, "dist/index.html")], ["partial", ["index.html"], "old\n"]);
  });

  it("says what is still to be done by the user: installing packages, and changes to a submodule", async () => {
    const repo = project({ ".gitignore": "node_modules\n", "package.json": '{"dependencies":{"old":"1"}}\n', "node_modules/old/index.js": "1;\n" });
    mkdirSync(join(repo, "lib"));
    execFileSync("git", ["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},lib`], { cwd: repo });
    const agent = (more?: (root: string) => void): Agent => (root) => {
      for (const name of ["new", "needed-by-new"]) {
        mkdirSync(join(root, "node_modules", name), { recursive: true });
        writeFileSync(join(root, "node_modules", name, "index.js"), "1;\n");
      }
      writeFileSync(join(root, "package.json"), '{"dependencies":{"old":"1","new":"1"}}\n');
      more?.(root);
      return "Uses new.";
    };
    const { answer, outcome } = await run({ repo, agents: { small: agent(), strong: agent(), third: agent() } });
    assert.equal(answer, "> *The result needs packages that are still to be installed in your project, as agents install them only in their own copies: new.*\n\nUses new.");
    assert.equal(outcome.status, "completed", outcome.failure ?? "");

    const inLib = agent((root) => writeFileSync(join(root, "lib", "part.c"), "1;\n"));
    const other = await run({ repo, agents: { small: inLib, strong: inLib, third: inLib } });
    assert.match(other.answer, /^> \*Not copied into the project, because it belongs to a repository of its own or to installed packages: lib\/\.\*/);
    assert.equal(other.outcome.status, "partial");
  });

  it("tells agents which submodules they have, and that changes there are for the user to make", async () => {
    const [library, repo] = [project({ "src/add.mjs": FIXED }), project({ "src/add.mjs": 'export { add } from "../lib/src/add.mjs";\n' })];
    const git = (...args: string[]): string => execFileSync("git", [...GIT_TXN_FLAGS, "-c", "protocol.file.allow=always", ...args], { cwd: repo, encoding: "utf8" });
    for (const path of ["lib", "broken"]) git("submodule", "--quiet", "add", library, path);
    git("commit", "-q", "-m", "libraries");
    rmSync(join(repo, "broken/.git"));
    const agent = (content: string): Agent => (root) => {
      assert.equal(read(root, "lib/src/add.mjs").trim(), FIXED.trim());
      assert.deepEqual(readdirSync(join(root, "broken")), []);
      writeFileSync(join(root, "src/other.mjs"), content);
      writeFileSync(join(root, "lib/src/other.mjs"), content);
      return "Changed both.";
    };
    const agents = { small: agent("1;\n"), strong: agent("2;\n"), third: agent("2;\n"), lead: () => "Settled." };
    const { answer, outcome, requests } = await run({ repo, agents });
    assert.deepEqual(requests.map((r) => r.executor.agentKey).sort(), ["lead", "small", "strong", "third"]);
    for (const { prompt } of requests) {
      assert.match(prompt, /The project has submodules, which are repositories of their own: `lib\/`\. .*give it in your answer as a patch/);
      assert.match(prompt, /could not be copied, .*although the user has files in them: `broken\/`\./);
    }
    assert.match(answer, /^> \*Not copied into the project, because it belongs to a repository of its own or to installed packages: lib\/\.\*\n\nSettled\.$/);
    assert.equal(outcome.status, "partial");
    assert.equal(read(repo, "src/other.mjs"), "2;\n");
    assert.match(read(repo, "lib/src/other.mjs"), /other = 1/);

    const planned = await run({
      repo,
      agents: { strong: () => "Nothing to do." },
      config: { executionRegime: "coordinated-team", verificationPolicy: "off", maxWaves: 1 },
      plans: [[{ agentKey: "strong", mode: "workspace-write" }]],
    });
    assert.match(planned.requests[0]!.prompt, /The project has submodules, which are repositories of their own: `lib\/`\./);
  });

  it("keeps the output of a notebook that git does not have, and says that it is from before", async () => {
    const cells = (outputs: Array<string | null>, code = ["net()", "vat(32)", "gross()"]): string =>
      `${JSON.stringify({ cells: code.map((source, i) => ({ cell_type: "code", metadata: {}, outputs: outputs[i] ? [{ output_type: "stream", text: [outputs[i]] }] : [], source: [source] })), nbformat: 4 }, null, 1)}\n`;
    const repo = project({ "strip.mjs": 'import { readFileSync } from "node:fs";\nconst book = JSON.parse(readFileSync(0, "utf8"));\nfor (const cell of book.cells) cell.outputs = [];\nconsole.log(JSON.stringify(book, null, 1));\n' });
    execFileSync("git", ["config", "filter.strip.clean", "node ./strip.mjs"], { cwd: repo });
    writeFileSync(join(repo, ".gitattributes"), "*.ipynb filter=strip\n");
    writeFileSync(join(repo, "report.ipynb"), cells(["3500", "1120", "4620"]));
    const agent: Agent = (root) => {
      assert.equal(readFileSync(join(root, "report.ipynb"), "utf8"), cells([null, null, null]), "agents see it as git has it");
      writeFileSync(join(root, "report.ipynb"), cells([null, null, null], ["net()", "vat(23)", "gross()"]));
      return "Corrected the rate.";
    };
    const { answer, outcome } = await run({ repo, agents: { small: agent, strong: agent, third: agent } });
    assert.equal(read(repo, "report.ipynb"), cells(["3500", null, "4620"], ["net()", "vat(23)", "gross()"]));
    const kept = /^> \*The output in report\.ipynb is from before these changes, and where code has changed it is gone, so run the notebook again\.\*\n\n> \*A copy of the file from before is in (.+)\.\*\n\nCorrected the rate\.$/.exec(answer)?.[1];
    assert.equal(readFileSync(join(kept!, "report.ipynb"), "utf8"), cells(["3500", "1120", "4620"]));
    assert.equal(outcome.status, "completed", outcome.failure ?? "");
  });

  it("does not call a run partial for build output that the agents made to check their work, or were given", async () => {
    const files = { ".gitignore": "dist/\n", "packages/ui/package.json": '{"name":"ui"}\n', "packages/ui/dist/ui.js": "built earlier\n" };
    const fix = (more?: (root: string) => void): Agent => (root) => {
      assert.equal(readFileSync(join(root, "packages/ui/dist/ui.js"), "utf8"), "built earlier\n");
      writeFileSync(join(root, "src/add.mjs"), FIXED);
      more?.(root);
      return "Fixed add. `packages/ui/dist/` is what the build writes.";
    };
    const untouched = await run({ repo: project(files), agents: { small: fix(), strong: fix(), third: fix() } });
    assert.deepEqual([untouched.outcome.status, untouched.answer], ["completed", "Fixed add. `packages/ui/dist/` is what the build writes."]);

    const build = fix((root) => writeFileSync(join(root, "packages/ui/dist/ui.js"), "built again\n"));
    const repo = project(files);
    const built = await run({ repo, agents: { small: build, strong: build, third: build } });
    assert.equal(built.outcome.status, "completed", built.outcome.failure ?? "");
    assert.match(built.answer, /^> \*Not copied into the project, .*: packages\/ui\/dist\/\.\*/);
    assert.equal(read(repo, "packages/ui/dist/ui.js"), "built earlier\n");
  });

  it("says that commits stay in the copies when a commit was asked for", async () => {
    const agent: Agent = (root) => {
      writeFileSync(join(root, "src/add.mjs"), FIXED);
      execFileSync("git", [...GIT_TXN_FLAGS, "commit", "-q", "-am", "Fix add"], { cwd: root });
      return "Fixed add and committed it.";
    };
    const repo = project();
    const { answer, outcome, view } = await run({ repo, prompt: "Fix add and commit it.", agents: { small: agent, strong: agent, third: agent } });
    assert.deepEqual([view.settledBy, view.convergence?.status], ["agreement", "converged"], "the team agrees, whatever is left to the user");
    assert.equal(read(repo, "src/add.mjs"), FIXED);
    assert.match(answer, /^> \*Commits, branches and tags that agents make stay in their copies: .*nothing was committed\.\*\n\nFixed add/);
    assert.equal(outcome.status, "partial");
    const edited = project();
    const refused = await run({
      repo: edited,
      prompt: "Fix add and commit it.",
      agents: { small: agent, third: agent, strong: (root, req) => { writeFileSync(join(edited, "src/add.mjs"), "mine\n"); return agent(root, req); } },
    });
    assert.match(refused.answer, /not applied to the project: [\s\S]*\n\n> \*Commits, branches and tags that agents make stay in their copies\.\*/);
    const unasked = await run({ repo: project(), agents: { small: agent, strong: agent, third: agent } });
    assert.match(unasked.answer, /^> \*Commits, /);
    assert.equal(unasked.outcome.status, "completed", unasked.outcome.failure ?? "");
  });

  it("makes a change that the user asks for once a question is answered", async () => {
    const changes = new OrchestratorChangeChannel();
    const repo = project();
    let asked = false;
    const { answer, outcome, requests } = await run({
      repo,
      prompt: "What does add do?",
      changes,
      agents: {
        small: () => "It adds.",
        strong: () => "It subtracts.",
        third: () => "It adds.",
        lead: (root, req) => {
          if (!asked) {
            asked = true;
            changes.push(added("Fix it, too."));
            return "It subtracts.";
          }
          assert.match(req.prompt, /Fix it, too\./);
          writeFileSync(join(root, "src/add.mjs"), FIXED);
          return "It subtracted, and now it adds.";
        },
      },
    });
    assert.deepEqual(requests.slice(3).map((r) => r.mode), ["read-only", "workspace-write"]);
    assert.equal(answer, "It subtracted, and now it adds.");
    assert.equal(outcome.status, "completed", outcome.failure ?? "");
    assert.equal(read(repo, "src/add.mjs"), FIXED);
  });

  it("goes on from the work of agents that were cut off, and keeps it if nobody can finish it", async () => {
    const begun: Agent = (root) => {
      writeFileSync(join(root, "src/half.mjs"), "half\n");
      rmSync(join(root, "src/other.mjs"));
      return { cutOffAfter: "I have written half of it and was about to go on with the rest." };
    };
    const team = { small: begun, strong: begun, third: begun };
    const repo = project();
    const finished = await run({
      repo,
      agents: {
        ...team,
        lead: (root, req) => {
          assert.equal(existsSync(join(root, "src/half.mjs")), false, "it takes over what is right itself");
          assert.match(req.prompt, /cut off before the end[\s\S]*## Report of an engineer who was cut off \(files in `\.ancilla-tmp\/versions\/1`; deleted: `src\/other\.mjs`\)/);
          writeFileSync(join(root, "src/half.mjs"), `${readFileSync(join(root, ".ancilla-tmp/versions/1/src/half.mjs"), "utf8")}other half\n`);
          return "All done.";
        },
      },
    });
    assert.equal(finished.answer, "All done.");
    assert.equal(read(repo, "src/half.mjs"), "half\nother half\n");
    assert.ok(existsSync(join(repo, "src/other.mjs")));

    const other = project();
    const none = await run({ repo: other, agents: { ...team, lead: begun } });
    assert.equal(existsSync(join(other, "src/half.mjs")), false, "nothing unfinished reaches the project");
    assert.equal(none.outcome.status, "partial");
    const folder = /^> \*No agent had finished its changes when it was cut off, so your project was left as it is\. What .+ had done until then is kept in (.+?)\.\*/.exec(none.answer)?.[1];
    assert.equal(readFileSync(join(folder!, "files", "src", "half.mjs"), "utf8"), "half\n");

    // One that found nothing to do does not outweigh the others' work.
    const nobody = await run({ repo: project(), agents: { ...team, small: () => "Nothing to do here.", lead: begun } });
    assert.match(nobody.answer, /^> \*No agent had finished its changes [^\n]*\*\n\nNothing to do here\.$/);

    const third = project();
    const oneFinished = await run({ repo: third, agents: { ...team, small: edit("src/add.mjs", FIXED, "Finished in time.") } });
    assert.equal(oneFinished.requests.length, 3, "nothing to settle");
    assert.equal(oneFinished.answer, "Finished in time.");
    assert.deepEqual([read(third, "src/add.mjs"), existsSync(join(third, "src/half.mjs"))], [FIXED, false]);
  });

  it("changes nothing for a question, whatever an agent that was cut off has left in its copy", async () => {
    const cutOff: Agent = (root) => {
      writeFileSync(join(root, "try.mjs"), "scratch\n");
      writeFileSync(join(root, "src/add.mjs"), `console.log("debug");\n${ADD}`);
      return { cutOffAfter: "I was trying it out with a script of my own, to see what add returns for some numbers." };
    };
    const says: Agent = () => "`add` subtracts.";
    const repo = project();
    const { answer } = await run({ repo, prompt: "What does add do?", agents: { small: says, strong: says, third: cutOff, lead: says } });
    assert.equal(execFileSync("git", ["status", "--short"], { cwd: repo, encoding: "utf8" }), "");
    const folder = /^> \*.+ was cut off while it was changing files\. Nothing of that is in your project; it is kept in (.+?)\.\*\n\n`add` subtracts\.$/.exec(answer)?.[1];
    assert.equal(readFileSync(join(folder!, "files", "try.mjs"), "utf8"), "scratch\n");
  });

  it("shows agents the stash if the conversation is about it", async () => {
    const repo = project();
    writeFileSync(join(repo, "src/add.mjs"), FIXED);
    execFileSync("git", [...GIT_TXN_FLAGS, "stash"], { cwd: repo, stdio: "ignore" });
    const pop: Agent = (root) => {
      execFileSync("git", [...GIT_TXN_FLAGS, "stash", "pop"], { cwd: root, stdio: "ignore" });
      return "Applied.";
    };
    const { outcome } = await run({ repo, prompt: "Good, apply it.", threadContext: "User: What is in my stash?\nAssistant: A fix of add.", agents: { small: pop, strong: pop, third: pop } });
    assert.equal(outcome.status, "completed", outcome.failure ?? "");
    assert.equal(read(repo, "src/add.mjs"), FIXED);
  });

  it("says that a server which an agent has left running is gone", async () => {
    const programs: ChildProcess[] = [];
    const serve = (alsoFix: boolean, saysWhere = true): Agent => async (root) => {
      writeFileSync(join(root, ".ancilla-tmp/serve.mjs"), 'import { createServer } from "node:http";\nconst server = createServer().listen(0, "127.0.0.1", () => console.log(server.address().port));\n');
      const program = spawn(process.execPath, [join(root, ".ancilla-tmp/serve.mjs")], { cwd: root, detached: true, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
      programs.push(program);
      const [port] = (await once(program.stdout, "data")) as [Buffer];
      if (alsoFix) writeFileSync(join(root, "src/add.mjs"), FIXED);
      return saysWhere ? `It is running at http://localhost:${String(port).trim()}.` : "Fixed add and started the server. It is running now.";
    };
    try {
      const silent = serve(true, false);
      const note = "> *Servers that agents start end with their work, so none of theirs is running now. To have it running, start it in your project.*\n\n";
      for (const [prompt, told] of [["Fix add and start the server.", note], ["Fix add.", ""]] as const) {
        const { answer } = await run({ repo: project(), prompt, agents: { strong: silent, small: silent, third: silent } });
        assert.equal(answer, `${told}Fixed add and started the server. It is running now.`);
      }
      for (const alsoFix of [false, true]) {
        // Whoever sums it up goes by what the others say.
        const lead: Agent = (_root, req) => `It is running at ${/http:\/\/localhost:\d+/.exec(req.prompt)![0]}.`;
        const agents = { strong: serve(alsoFix), small: serve(alsoFix), third: serve(alsoFix), lead };
        const { answer, outcome } = await run({ repo: project(), prompt: "Start the server.", agents });
        const [, gone, said] = /^> \*Servers that agents start end with their work, so none of theirs is running on port (\d+) now\. To have it running, start it in your project\.\*\n\nIt is running at http:\/\/localhost:(\d+)\.$/.exec(answer) ?? [];
        assert.ok(gone, answer);
        assert.equal(gone, said);
        assert.equal(outcome.status, "completed", outcome.failure ?? "");
      }
    } finally {
      for (const program of programs) program.kill("SIGKILL");
    }
  });

  it("saves at once that the result is applied, and tells it also when the user stops the run at that moment", async () => {
    const repo = project();
    const agent = edit("src/add.mjs", FIXED, "Fixed.");
    const { answer, outcome, durable } = await run({ repo, stopWhileApplying: true, agents: { small: agent, strong: agent, third: agent } });
    assert.equal(read(repo, "src/add.mjs"), FIXED);
    assert.deepEqual([outcome.status, answer], ["completed", "Fixed."]);
    assert.equal(durable.length, 1);
    assert.ok(durable[0]!.versions?.appliedArtifactId);
  });

  it("records the changes of a planned round as soon as they are in the project, and takes them back if it cannot", async () => {
    const config = { executionRegime: "coordinated-team", verificationPolicy: "off", maxWaves: 1, executors: TEAM.slice(0, 2) } as const;
    const agents = { strong: edit("src/add.mjs", FIXED), small: edit("src/other.mjs", "export const other = 2;\n") };
    const team = (repo: string, cannotSave = false) =>
      run({ repo, agents, config, cannotSave, plans: [[{ agentKey: "strong", mode: "workspace-write" }, { agentKey: "small", mode: "workspace-write" }]] });

    const repo = project();
    const { durable } = await team(repo);
    assert.deepEqual([read(repo, "src/add.mjs"), read(repo, "src/other.mjs")], [FIXED, "export const other = 2;\n"]);
    assert.deepEqual(durable.map((view) => view.waves.map((w) => [w.changedProject, w.endedAt !== null])), [[[true, false]], [[true, true]]]);

    const other = project();
    const { view } = await team(other, true);
    assert.deepEqual([read(other, "src/add.mjs"), read(other, "src/other.mjs")], [ADD, "export const other = 1;\n"]);
    assert.equal(view.waves[0]!.changedProject, undefined);
    assert.ok(view.blackboard.every((a) => a.content.includes("the state of the run could not be saved (database or disk is full)")));
  });

  it("leaves the project as it was when it cannot save that the result is applied", async () => {
    const repo = project();
    const agent = edit("src/add.mjs", FIXED, "Fixed.");
    const { answer, outcome, view } = await run({ repo, cannotSave: true, agents: { small: agent, strong: agent, third: agent } });
    assert.equal(read(repo, "src/add.mjs"), ADD);
    assert.deepEqual([outcome.status, view.versions?.appliedArtifactId], ["partial", null]);
    assert.match(answer, /^> \*The changes were not applied to the project: the state of the run could not be saved \(database or disk is full\)\. They are kept in /);
  });
});
