import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
type Agent = (root: string, req: ExecutorRunRequest) => string | { cutOffAfter: string };
const edit = (path: string, content: string, report = "Fixed."): Agent => (root) => {
  writeFileSync(join(root, path), content);
  return report;
};

async function run(params: {
  repo: string;
  agents: Record<string, Agent>;
  prompt?: string;
  config?: Partial<OrchestratorConfig>;
  writer?: string;
  stopAfterFirstWave?: boolean;
  resumeFromView?: OrchestratorRunView;
  onUpdate?: (view: OrchestratorRunView) => void;
  changes?: OrchestratorChangeChannel;
  /** The user stops the run, without wanting an answer, while its result is being applied. */
  stopWhileApplying?: boolean;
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
      threadContext: null,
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
        if (options?.durable) durable.push(structuredClone(view));
        if (params.stopAfterFirstWave && view.waves.length === 1 && view.waves[0]!.endedAt) stop.abort();
      },
      repoRoot: params.repo,
      txnManager,
      callOrchestrator: async (req) => {
        leadCalls.push(req.kind);
        return { text: params.writer ?? "Written by the Lead.", usage: null };
      },
      runExecutor: async (req) => {
        requests.push(req);
        const agent = params.agents[req.executor.agentKey];
        try {
          assert.ok(agent, `no script for ${req.executor.agentKey}`);
          const text = agent(req.worktreePath ?? params.repo, req);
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
  return { outcome, requests, leadCalls, saved, durable, view: outcome.view, answer: outcome.synthesis ?? "" };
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
    assert.match(prompt, /Where they say nothing about it, or can be read either way, what the original did stays/);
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
    const { answer, outcome } = await run({ repo, prompt: "Fix add and commit it.", agents: { small: agent, strong: agent, third: agent } });
    assert.equal(read(repo, "src/add.mjs"), FIXED);
    assert.match(answer, /^> \*Commits, branches and tags that agents make stay in their copies: .*nothing was committed\.\*\n\nFixed add/);
    assert.equal(outcome.status, "partial");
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
      return { cutOffAfter: "I have written half of it and was about to go on with the rest." };
    };
    const team = { small: begun, strong: begun, third: begun };
    const repo = project();
    const finished = await run({
      repo,
      agents: {
        ...team,
        lead: (root, req) => {
          assert.equal(readFileSync(join(root, "src/half.mjs"), "utf8"), "half\n");
          assert.match(req.prompt, /cut off before it was finished[\s\S]*do whatever is still missing/);
          writeFileSync(join(root, "src/half.mjs"), "whole\n");
          return "All done.";
        },
      },
    });
    assert.equal(finished.answer, "All done.");
    assert.equal(read(repo, "src/half.mjs"), "whole\n");

    const other = project();
    const none = await run({ repo: other, agents: { ...team, lead: begun } });
    assert.equal(existsSync(join(other, "src/half.mjs")), false, "nothing unfinished reaches the project");
    assert.equal(none.outcome.status, "partial");
    const folder = /^> \*No agent had finished when it was cut off, so your project was left as it is\. What .+ had done until then is kept in (.+?)\.\*/.exec(none.answer)?.[1];
    assert.equal(readFileSync(join(folder!, "files", "src", "half.mjs"), "utf8"), "half\n");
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
});
