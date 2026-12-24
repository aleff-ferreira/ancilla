/**
 * What becomes of an Orchestrator run when Ancilla closes while it is at work. Everything here runs the real job
 * manager and the real engine on a database file that is opened again, as the next start does it. Only the agents and
 * the Lead are played. Nothing waits for a deadline unless it is about one.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  AncillaStore,
  compileTeamBlueprint,
  inferAgentCapabilityProfile,
  makeModelRefKey,
  normalizeOrchestratorConfig,
  type ExecutorRunRequest,
  type OrchestratorCatalogEntry,
  type OrchestratorConfig,
  type OrchestratorControlRequest,
  type OrchestratorRunRecord,
  type OrchestratorRunView,
  type PlannedDispatch,
} from "@ancilla/daemon";
import { OrchestratorJobManager, type OrchestratorThreadContext } from "../src/orchestrator/jobManager.js";
import type { MultiProviderOrchestratorRunner } from "../src/orchestrator/runner.js";
import { GIT_TXN_FLAGS, NodeWorkspaceTxnManager } from "../src/orchestrator/workspaceTxn.js";
import { waitFor } from "./harness.js";
import { deferred, tmpDir, untilAborted } from "./lifecycle-rig.js";

const SHUT_DOWN = "The Ancilla server shut down while this orchestration run was in flight.";
const STOPPED = "Orchestration stopped by user.";
const STAYS = " Changes that had already been made to the project stay.";
/** Far more than any of this takes: no test passes or fails by how fast the machine is. */
const AMPLE_MS = 120_000;

const RUN = "run-1";
const ADD = "export const add = (a, b) => a - b;\n";
const FIXED = "export const add = (a, b) => a + b;\n";

function project(files: Record<string, string> = {}, git = true): string {
  const dir = tmpDir("ancilla-orch-shutdown-repo-");
  for (const [path, content] of Object.entries({ "src/add.mjs": ADD, "src/other.mjs": "export const other = 1;\n", ...files })) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  for (const args of git ? [["init", "-q"], ["config", "core.autocrlf", "false"], ["add", "-A"], ["commit", "-q", "-m", "start"]] : []) {
    execFileSync("git", [...GIT_TXN_FLAGS, ...args], { cwd: dir, stdio: "ignore" });
  }
  return dir;
}

const read = (root: string, path: string): string => readFileSync(join(root, path), "utf8");

function entry(providerId: OrchestratorCatalogEntry["providerId"], modelId: string): OrchestratorCatalogEntry {
  const profile = { providerId, modelId, displayLabel: modelId, contextLimit: 200_000, supportsTools: true, isConversational: true, locality: "cloud" as const };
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
    profile: inferAgentCapabilityProfile(profile),
  };
}

const CATALOG = [entry("claude", "claude-opus-5"), entry("codex", "gpt-5.4"), entry("codex", "gpt-luna"), entry("muse", "muse-spark-1.3")];
const LEAD = { providerId: "claude" as const, accountId: null, modelId: "claude-opus-5" };
const TEAM = [
  { agentKey: "small", providerId: "codex" as const, accountId: null, modelId: "gpt-luna" },
  { agentKey: "strong", providerId: "codex" as const, accountId: null, modelId: "gpt-5.4" },
  { agentKey: "third", providerId: "muse" as const, accountId: null, modelId: "muse-spark-1.3" },
];
/** A run whose rounds the Lead plans. The changes of a round reach the project when it ends. */
const PLANNED: Partial<OrchestratorConfig> = { executionRegime: "coordinated-team", verificationPolicy: "off" };

/** What an agent does, in its copy of the project if it has one, and reports in the end. Null if it was let go of before. */
type Agent = (req: ExecutorRunRequest, root: string) => Promise<string | null> | string | null;

/** An agent that is still at work when Ancilla closes. */
const atWork: Agent = async (req) => {
  await untilAborted(req.signal);
  return null;
};
const fixes: Agent = (_req, root) => {
  writeFileSync(join(root, "src/add.mjs"), FIXED);
  return "Fixed add.";
};

interface Setup {
  /** The project that the thread is in, if any. */
  repo?: string;
  config?: Partial<OrchestratorConfig>;
  agent: Agent;
  /** The rounds as the Lead plans them, one after the other. Then it asks for the answer. */
  plans?: Array<Array<Partial<PlannedDispatch>>>;
  writeAnswer?: (req: OrchestratorControlRequest) => Promise<string> | string;
}

/** One data folder with a run in it, and what its agents and its Lead have been asked for. */
function rig(setup: Setup) {
  const { repo = null } = setup;
  const dataDir = tmpDir("ancilla-orch-shutdown-data-");
  const stageBaseDir = tmpDir("ancilla-orch-shutdown-stage-");
  const config = normalizeOrchestratorConfig({ orchestrator: LEAD, executors: TEAM, ...setup.config }, repo !== null);
  const { orchestrator, executors, strategy, workspaceAccess } = config;
  const blueprint = compileTeamBlueprint({ orchestrator, executors, catalog: CATALOG, strategy, workspaceAccess });
  const asked: ExecutorRunRequest[] = [];
  const leadPrompts: string[] = [];
  const thread: OrchestratorThreadContext = { sessionId: "s1", cwd: repo ?? "", hasWorkspace: repo !== null, workspaceSnapshot: null, threadContext: null };

  const callOrchestrator = async (req: OrchestratorControlRequest) => {
    if (req.kind === "synthesize") return { text: (await setup.writeAnswer?.(req)) ?? "Written by the Lead.", usage: null };
    leadPrompts.push(req.prompt);
    const dispatches = (setup.plans?.shift() ?? []).map((d) => ({
      taskTitle: "Work", instructions: "Do it.", mode: "read-only", dependsOnArtifacts: [], verifyArtifactId: null, expectedOutput: "Findings", ...d,
    }));
    return { text: JSON.stringify({ thought: "Plan.", action: dispatches.length > 0 ? "dispatch" : "synthesize", waveGoal: "Work", dispatches }), usage: null };
  };
  const runExecutor = async (req: ExecutorRunRequest) => {
    asked.push(req);
    const text = await setup.agent(req, req.worktreePath ?? repo ?? "");
    const result = { usage: null, toolCalls: 1, filesModified: [] };
    return text === null
      ? { ...result, status: "cancelled" as const, text: "", error: "Cancelled." }
      : { ...result, status: "completed" as const, text, error: null };
  };

  return {
    asked,
    leadPrompts,
    /** The rounds and agents that were asked since the last call. */
    askedSince: () => asked.splice(0).map((req) => `${req.wave} ${req.executor.agentKey} ${req.mode}`).sort(),
    copies: () => readdirSync(stageBaseDir).flatMap((run) => readdirSync(join(stageBaseDir, run))),
    /** A start of Ancilla. */
    open: () => {
      const store = new AncillaStore(join(dataDir, "ancilla.db"));
      const txnManager = new NodeWorkspaceTxnManager({ dataDir, stageBaseDir, store });
      const shown: OrchestratorRunView[] = [];
      const manager = new OrchestratorJobManager({
        store,
        txnManager,
        createRunner: () => ({ callOrchestrator, runExecutor }) as unknown as MultiProviderOrchestratorRunner,
        broadcast: (view) => shown.push(view),
      });
      const stored = (): OrchestratorRunRecord => store.getOrchestratorRun(RUN)!;
      const ended = (): Promise<void> => waitFor(() => !manager.isActive(RUN), "the run to end", AMPLE_MS);
      return {
        store,
        manager,
        txnManager,
        shown,
        stored,
        ended,
        /** The user asks for something. */
        start: () => {
          store.recordSession({ id: "s1", projectId: store.upsertProject(repo ?? "").id, title: "Thread", providerId: "api" });
          const createdAt = new Date().toISOString();
          const prompt = "Fix add.";
          const state: OrchestratorRunView = {
            runId: RUN, sessionId: "s1", status: "queued", phase: "initializing", prompt, wave: 0, maxWaves: config.maxWaves, blueprint, config,
            waves: [], blackboard: [], synergiesTriggered: [], synthesis: null, synthesisPath: null, failure: null,
            usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 }, createdAt, startedAt: null, endedAt: null,
          };
          manager.start(store.createOrchestratorRun({ id: RUN, sessionId: "s1", commandId: "c1", prompt, config, blueprint, state, createdAt }), thread);
        },
        close: async () => {
          await manager.close(AMPLE_MS);
          store.close();
        },
        /** What a start does with the run, and then the user, who has it resumed. */
        resume: () => {
          manager.sweepInterruptedOnBoot();
          manager.resume(stored(), thread);
        },
        end: async (): Promise<OrchestratorRunRecord> => {
          await ended();
          return stored();
        },
      };
    },
  };
}

describe("closing Ancilla while an Orchestrator run is at work", () => {
  it("interrupts a run in its first round, as its last checkpoint left it, and the next start can resume it", async () => {
    const repo = project();
    let closed = false;
    // Two agents have handed in their work. The third does so too, but in the moment that everything ends.
    const app = rig({
      repo,
      agent: async (req, root) => {
        if (req.executor.agentKey === "third" && !closed) await atWork(req, root);
        return fixes(req, root);
      },
    });
    const first = app.open();
    first.start();
    await waitFor(() => first.manager.view(first.stored()).blackboard.length === 2 && app.asked.length === 3, "two of three agents", AMPLE_MS);
    const before = first.stored().state;
    const eventsBefore = first.store.listOrchestratorEvents(RUN);
    assert.deepEqual([before.waves.length, before.blackboard.length], [1, 0]);

    await first.manager.close(AMPLE_MS);
    const { status, failure, endedAt, state } = first.stored();
    assert.deepEqual([status, failure], ["interrupted", SHUT_DOWN]);
    assert.deepEqual([state.status, state.failure, state.phase, state.endedAt], ["interrupted", SHUT_DOWN, "done", endedAt]);
    assert.ok(endedAt);
    assert.deepEqual([state.waves, state.blackboard], [before.waves, before.blackboard], "nothing of how the engine wound down");
    assert.deepEqual(first.store.listOrchestratorEvents(RUN), eventsBefore);
    assert.equal(first.store.getOrchestratorHedgeState("s1"), null, "nothing is learned from a run that goes on");
    assert.equal(first.shown.at(-1)?.status, "interrupted");
    assert.deepEqual(app.copies(), [], "no agent's copy is left behind");
    assert.equal(read(repo, "src/add.mjs"), ADD);
    first.store.close();

    closed = true;
    app.askedSince();
    const next = app.open();
    next.resume();
    const done = await next.end();
    assert.deepEqual([done.status, done.failure, done.synthesis], ["completed", null, "Fixed add."]);
    assert.deepEqual(app.askedSince(), ["2 small workspace-write", "2 strong workspace-write", "2 third workspace-write"]);
    assert.equal(read(repo, "src/add.mjs"), FIXED);
    await next.close();
  });

  it("interrupts a run in a later round, and the changes of the rounds before stay in the project and on record", async () => {
    const repo = project();
    let closed = false;
    const app = rig({
      repo,
      config: PLANNED,
      plans: [[{ agentKey: "strong", mode: "workspace-write" }], [{ agentKey: "small" }], [{ agentKey: "small" }], [{ agentKey: "small" }, { agentKey: "third" }]],
      agent: (req, root) => (req.executor.agentKey === "strong" ? fixes(req, root) : closed ? "It adds now." : atWork(req, root)),
    });
    const first = app.open();
    first.start();
    await waitFor(() => app.asked.some((req) => req.wave === 2), "the second round", AMPLE_MS);
    const before = first.stored().state;
    await first.manager.close(AMPLE_MS);
    const { status, failure, state } = first.stored();
    assert.deepEqual([status, failure], ["interrupted", SHUT_DOWN + STAYS]);
    assert.deepEqual([state.waves, state.blackboard], [before.waves, before.blackboard]);
    assert.deepEqual(state.blackboard.map((a) => [a.agentKey, a.filesModified]), [["strong", ["src/add.mjs"]]]);
    assert.equal(read(repo, "src/add.mjs"), FIXED);
    assert.deepEqual(app.copies(), []);
    first.store.close();

    // And if it is cut off once more, in a round that changes nothing.
    const second = app.open();
    second.resume();
    await waitFor(() => app.asked.some((req) => req.wave === 3), "the third round", AMPLE_MS);
    await second.manager.close(AMPLE_MS);
    assert.deepEqual([second.stored().status, second.stored().failure], ["interrupted", SHUT_DOWN + STAYS]);
    second.store.close();

    closed = true;
    app.askedSince();
    const next = app.open();
    next.resume();
    const done = await next.end();
    assert.deepEqual([done.status, done.failure], ["completed", null]);
    assert.deepEqual(app.askedSince(), ["4 small read-only", "4 third read-only"], "the change is not made again");
    assert.match(app.leadPrompts.at(-1)!, /Fixed add\./, "and the Lead knows of it");
    await next.close();
  });

  it("does the same while the team's versions are being settled, and nothing has reached the project", async () => {
    const repo = project();
    let closed = false;
    const app = rig({
      repo,
      agent: (req, root) => {
        const { agentKey } = req.executor;
        if (agentKey === "lead") return closed ? fixes(req, root) : atWork(req, root);
        writeFileSync(join(root, "src/add.mjs"), `// ${agentKey}\n${FIXED}`);
        return `${agentKey} fixed it.`;
      },
    });
    const first = app.open();
    first.start();
    await waitFor(() => app.asked.some((req) => req.wave === 2), "the second round", AMPLE_MS);
    await first.manager.close(AMPLE_MS);
    assert.deepEqual([first.stored().status, first.stored().failure], ["interrupted", SHUT_DOWN]);
    assert.equal(read(repo, "src/add.mjs"), ADD);
    first.store.close();

    closed = true;
    const next = app.open();
    next.resume();
    const done = await next.end();
    assert.deepEqual([done.status, done.synthesis], ["completed", "Fixed add."]);
    assert.equal(read(repo, "src/add.mjs"), FIXED);
    await next.close();
  });

  it("goes on with the answer if that was all that was missing", async () => {
    let closed = false;
    const writing = deferred();
    const app = rig({
      agent: (req) => `${req.executor.agentKey} says that it adds.`,
      writeAnswer: async (req) => {
        if (closed) return "It adds.";
        writing.resolve();
        await untilAborted(req.signal);
        throw new Error("cut off");
      },
    });
    const first = app.open();
    first.start();
    await writing.promise;
    await first.manager.close(AMPLE_MS);
    assert.deepEqual([first.stored().status, first.stored().failure, first.stored().synthesis], ["interrupted", SHUT_DOWN, null]);
    assert.equal(first.stored().state.blackboard.length, 3);
    first.store.close();

    closed = true;
    app.askedSince();
    const next = app.open();
    next.resume();
    const done = await next.end();
    assert.deepEqual([done.status, done.synthesis, app.askedSince()], ["completed", "It adds.", []]);
    await next.close();
  });

  it("gives a run back the round that it lost, even if it has only that one", async () => {
    for (const config of [{ strategy: "fast-delegate" }, { maxWaves: 1 }] satisfies Array<Partial<OrchestratorConfig>>) {
      let closed = false;
      const everyone = TEAM.map(({ agentKey }) => ({ agentKey }));
      const app = rig({ config, plans: [everyone, everyone], agent: (req, root) => (closed ? `Answer of ${req.executor.agentKey}.` : atWork(req, root)) });
      // Closed twice in the same round: that one still counts for nothing.
      for (const lost of [1, 2]) {
        const start = app.open();
        if (lost === 1) start.start();
        else start.resume();
        await waitFor(() => app.asked.filter((req) => req.wave === lost).length === TEAM.length || !start.manager.isActive(RUN), "the round", AMPLE_MS);
        assert.ok(start.manager.isActive(RUN), start.stored().failure ?? "");
        await start.close();
      }
      closed = true;
      app.askedSince();
      const last = app.open();
      last.resume();
      const done = await last.end();
      assert.deepEqual([done.status, done.failure, done.synthesis], ["completed", null, "Written by the Lead."]);
      assert.deepEqual(app.askedSince(), ["3 small read-only", "3 strong read-only", "3 third read-only"]);
      await last.close();
    }
  });

  it("keeps what the user has told a run since its last checkpoint, and a run that may only read does not write again", async () => {
    const repo = project();
    let closed = false;
    const app = rig({
      repo,
      config: PLANNED,
      plans: [[{ agentKey: "strong", mode: "workspace-write" }], [{ agentKey: "strong", mode: "workspace-write" }]],
      agent: (req, root) => (closed ? "Looked at it." : atWork(req, root)),
    });
    const first = app.open();
    first.start();
    await waitFor(() => app.asked.length === 1, "the first round", AMPLE_MS);
    first.manager.injectChange(RUN, { kind: "requirement", action: "add", premiseId: "req:more", summary: "Also add subtract." });
    first.manager.injectChange(RUN, { kind: "permission", action: "revoke", premiseId: "perm:workspace", summary: "Only read from now on.", newWorkspaceAccess: "read-only" });
    await first.manager.close(AMPLE_MS);
    assert.equal(first.manager.injectChange(RUN, { kind: "requirement", action: "add", premiseId: "req:late", summary: "Too late." }), null);
    const { resilience } = first.stored().state;
    assert.equal(resilience?.effectiveWorkspaceAccess, "read-only");
    first.store.close();

    closed = true;
    app.askedSince();
    const next = app.open();
    next.resume();
    const done = await next.end();
    assert.deepEqual(app.asked.filter((req) => req.mode !== "read-only"), []);
    assert.ok(app.asked.length > 0);
    assert.match(app.leadPrompts.at(-1)!, /Also add subtract\./);
    assert.deepEqual(
      done.state.resilience?.changeEvents.map((ev) => ev.summary),
      ["Also add subtract.", "Only read from now on."],
      "still on record, for the case that it is cut off again",
    );
    await next.close();
  });

  it("leaves a run cancelled that the user has stopped, with or without an answer, also if Ancilla closes right after", async () => {
    for (const writeAnswer of [false, true]) {
      const writing = deferred();
      const app = rig({
        agent: (req, root) => (req.executor.agentKey === "third" ? atWork(req, root) : "It adds."),
        writeAnswer: async (req) => {
          writing.resolve();
          await untilAborted(req.signal);
          throw new Error("cut off");
        },
      });
      const { manager, store, stored, start } = app.open();
      start();
      await waitFor(() => manager.view(stored()).blackboard.length === 2, "two of three answers", AMPLE_MS);
      assert.equal(manager.stop(RUN, writeAnswer), true);
      if (writeAnswer) await writing.promise;
      const closing = manager.close(AMPLE_MS);
      assert.equal(manager.stop(RUN, true), true, "a stop during the close changes nothing");
      await closing;
      assert.deepEqual([stored().status, stored().failure, stored().synthesis], ["cancelled", STOPPED, null]);
      store.close();
      const next = app.open();
      assert.equal(next.manager.sweepInterruptedOnBoot(), 0);
      assert.equal(next.stored().status, "cancelled");
      await next.close();
    }
  });

  it("stores how a run ends that an agent holds up, and lets nothing take that back", async () => {
    for (const stop of [false, true]) {
      // The rest of Ancilla goes on closing after the runs have been given up on, so the agent may let go before or after.
      for (const afterAll of [false, true]) {
        const letGo = deferred();
        const app = rig({
          agent: async () => {
            await letGo.promise;
            return "Done at last.";
          },
        });
        const { manager, store, stored, start, ended } = app.open();
        start();
        await waitFor(() => app.asked.length === 3, "the agents", AMPLE_MS);
        if (stop) manager.stop(RUN, false);
        await (afterAll ? manager.close(20) : manager.beginClose(20));
        const { status, failure, state, endedAt } = stored();
        assert.deepEqual([status, failure], stop ? ["cancelled", STOPPED] : ["interrupted", SHUT_DOWN]);
        if (stop) assert.deepEqual(state.waves[0]!.dispatches.map((d) => d.status), ["cancelled", "cancelled", "cancelled"]);

        const written: unknown[] = [];
        const update = store.updateOrchestratorRun.bind(store);
        store.updateOrchestratorRun = (id, patch, options) => {
          written.push(patch.status);
          return update(id, patch, options);
        };
        letGo.resolve();
        await ended();
        assert.deepEqual(written.filter((other) => other !== status), []);
        assert.deepEqual([stored().status, stored().failure], [status, failure]);
        if (afterAll) assert.deepEqual([written.length, stored().endedAt], [0, endedAt]);
        await manager.close(AMPLE_MS);
        store.close();
      }
    }
  });

  it("does not copy the project for a run that is over before its first agent starts", async () => {
    const repo = project();
    const app = rig({ repo, agent: atWork });
    const { manager, store, txnManager, stored, start } = app.open();
    const beginRun = txnManager.beginRun.bind(txnManager);
    let closing: Promise<void> | undefined;
    let copied = false;
    txnManager.beginRun = async (params) => {
      closing = manager.close(AMPLE_MS);
      const run = await beginRun(params);
      copied = true;
      return run;
    };
    start();
    await waitFor(() => closing !== undefined, "the run to begin", AMPLE_MS);
    await closing;
    assert.deepEqual([stored().status, stored().failure], ["interrupted", SHUT_DOWN]);
    assert.deepEqual([copied, app.copies(), app.asked], [false, [], []]);
    store.close();
  });

  it("starts and resumes nothing once the close has begun", async () => {
    const app = rig({ agent: atWork });
    const first = app.open();
    first.start();
    await waitFor(() => app.asked.length === 3, "the agents", AMPLE_MS);
    await first.close();
    const next = app.open();
    void next.manager.beginClose();
    const thread = { sessionId: "s1", cwd: "", hasWorkspace: false, workspaceSnapshot: null, threadContext: null };
    assert.throws(() => next.manager.resume(next.stored(), thread), /shutting down/);
    assert.throws(() => next.manager.start(next.stored(), thread), /shutting down/);
    assert.equal(next.stored().status, "interrupted", "and it can still be resumed later");
    await next.close();
  });
});

describe("closing Ancilla while changes are being applied to the project", () => {
  /** Closes Ancilla the moment that changes are about to be applied. With `patience`, the close waits no longer than that. */
  function closesWhileApplying(open: ReturnType<ReturnType<typeof rig>["open"]>, patience?: number): () => Promise<void> {
    const { manager, txnManager } = open;
    const promote = txnManager.promoteCandidate.bind(txnManager);
    let closing: Promise<void> | undefined;
    txnManager.promoteCandidate = async (...args) => {
      closing = manager.close(patience ?? AMPLE_MS);
      if (patience !== undefined) await closing;
      return promote(...args);
    };
    return async () => {
      await waitFor(() => closing !== undefined, "the changes to be applied", AMPLE_MS);
      await closing;
    };
  }

  it("keeps the team's one result, and the answer that goes with it", async () => {
    const repo = project();
    const app = rig({ repo, agent: fixes });
    const open = app.open();
    const closed = closesWhileApplying(open);
    open.start();
    await closed();
    const { status, failure, synthesis, state } = open.stored();
    assert.equal(read(repo, "src/add.mjs"), FIXED);
    assert.deepEqual([status, failure, synthesis], ["completed", null, "Fixed add."]);
    assert.ok(state.versions?.appliedArtifactId);
    assert.deepEqual(app.copies(), []);
    open.store.close();
  });

  it("knows that the result is in the project also if the close does not wait for the answer", async () => {
    const repo = project();
    const app = rig({ repo, agent: fixes });
    const { manager, store, txnManager, stored, start, ended } = app.open();
    const [applied, letGo] = [deferred(), deferred()];
    const promote = txnManager.promoteCandidate.bind(txnManager);
    txnManager.promoteCandidate = async (...args) => {
      const result = await promote(...args);
      applied.resolve();
      await letGo.promise;
      return result;
    };
    start();
    await applied.promise;
    await manager.close(20);
    assert.deepEqual([stored().status, stored().failure], ["interrupted", SHUT_DOWN + STAYS]);
    assert.equal(read(repo, "src/add.mjs"), FIXED);
    letGo.resolve();
    await ended();
    store.close();

    app.askedSince();
    const next = app.open();
    next.resume();
    const done = await next.end();
    assert.deepEqual([done.status, done.synthesis, app.askedSince()], ["completed", "Fixed add.", []], "it is not made twice");
    await next.close();
  });

  it("keeps the end of a run whose copies take longer to remove than the close waits", async () => {
    const app = rig({ repo: project(), agent: fixes });
    const { manager, store, txnManager, stored, start, ended } = app.open();
    const [ending, letGo] = [deferred(), deferred()];
    txnManager.endRun = () => {
      ending.resolve();
      return letGo.promise;
    };
    start();
    await ending.promise;
    await manager.close(20);
    const atClose = stored();
    assert.deepEqual([atClose.status, atClose.failure, atClose.synthesis], ["completed", null, "Fixed add."]);
    letGo.resolve();
    await ended();
    assert.deepEqual(stored(), atClose);
    store.close();
  });

  it("records the changes of a round that the Lead has planned, with what was left out of them", async () => {
    const test = `import { test } from "node:test";\ntest("adds", () => {});\n`;
    const repo = project({ "test/add.test.mjs": test });
    const app = rig({
      repo,
      config: PLANNED,
      plans: [[{ agentKey: "strong", mode: "workspace-write" }], [{ agentKey: "small" }, { agentKey: "third" }]],
      agent: (req, root) => {
        if (req.executor.agentKey !== "strong") return "It adds now.";
        writeFileSync(join(root, "test/add.test.mjs"), `${test}// checked\n`);
        return fixes(req, root);
      },
    });
    const open = app.open();
    const closed = closesWhileApplying(open);
    open.start();
    await closed();
    const { status, failure, state } = open.stored();
    assert.equal(read(repo, "src/add.mjs"), FIXED);
    assert.deepEqual([status, failure], ["interrupted", SHUT_DOWN + STAYS]);
    assert.deepEqual(state.waves.map((w) => [w.changedProject, w.dispatches.map((d) => d.status)]), [[true, ["completed"]]]);
    assert.match(state.blackboard[0]!.content, /Fixed add\.[\s\S]*Changes to existing tests were not applied to the project: test\/add\.test\.mjs/);
    assert.ok(open.store.listOrchestratorEvents(RUN).some((ev) => ev.kind === "candidate_promoted"));
    open.store.close();

    app.askedSince();
    const next = app.open();
    next.resume();
    const done = await next.end();
    assert.deepEqual([done.status, app.askedSince()], ["completed", ["2 small read-only", "2 third read-only"]]);
    await next.close();
  });

  it("puts the project back if there is nobody left to record the change", async () => {
    for (const planned of [false, true]) {
      for (const git of [true, false]) {
        const repo = project({}, git);
        const app = rig({
          repo,
          agent: fixes,
          ...(planned ? { config: PLANNED, plans: [[{ agentKey: "strong", mode: "workspace-write" as const }]] } : {}),
        });
        const open = app.open();
        const closed = closesWhileApplying(open, 1);
        open.start();
        await closed();
        await open.ended();
        const { status, failure, state } = open.stored();
        assert.equal(read(repo, "src/add.mjs"), ADD, `planned: ${planned}, git: ${git}`);
        assert.deepEqual([status, failure], ["interrupted", SHUT_DOWN]);
        assert.deepEqual([state.versions?.appliedArtifactId ?? null, state.waves[0]!.changedProject], [null, undefined]);
        open.store.close();
      }
    }
  });

  it("tells of changes that an agent without a copy has made in the project itself, whether it was done or not", async () => {
    for (const done of [true, false]) {
      const repo = project();
      const app = rig({
        repo,
        config: { ...PLANNED, txnIsolation: "off" },
        plans: [[{ agentKey: "strong", mode: "workspace-write" }, { agentKey: "small" }]],
        agent: (req, root) => {
          const report = req.mode === "workspace-write" ? fixes(req, root) : null;
          return done && report ? report : atWork(req, root);
        },
      });
      const { manager, store, stored, start } = app.open();
      start();
      const handedIn = (): number => manager.view(stored()).blackboard.length;
      await waitFor(() => app.asked.length === 2 && handedIn() === (done ? 1 : 0), "the agents", AMPLE_MS);
      await manager.close(AMPLE_MS);
      assert.equal(read(repo, "src/add.mjs"), FIXED);
      assert.deepEqual([stored().status, stored().failure], ["interrupted", SHUT_DOWN + STAYS]);
      assert.deepEqual(stored().state.blackboard.map((a) => a.agentKey), done ? ["strong"] : [], "whoever was done is on record");
      store.close();
    }
  });

  it("tells a start after a crash which changes were on record", async () => {
    const app = rig({ agent: atWork });
    const { manager, store, txnManager, stored, start } = app.open();
    start();
    await waitFor(() => app.asked.length === 3, "the agents", AMPLE_MS);
    let wasApplied: (runId: string) => boolean = () => assert.fail("not asked");
    txnManager.reapOrphanedLeases = async (ask) => {
      wasApplied = ask!;
      return { reaped: 0, failed: 0 };
    };
    await manager.reapOrphanedTxnLeases();
    const [round] = stored().state.waves;
    const says = (state: Partial<OrchestratorRunView>): boolean => {
      store.updateOrchestratorRun(RUN, { state: { ...stored().state, versions: undefined, ...state } });
      return wasApplied(RUN);
    };
    assert.equal(says({ waves: [round!] }), false);
    assert.equal(says({ waves: [{ ...round!, changedProject: true }] }), true);
    assert.equal(says({ waves: [{ ...round!, changedProject: true }, round!] }), false, "the round before is not the one that was cut off");
    assert.equal(says({ versions: { wave: 1, appliedArtifactId: null } }), false);
    assert.equal(says({ versions: { wave: 1, appliedArtifactId: "A1" } }), true);
    assert.equal(wasApplied("another"), false);
    await manager.close(AMPLE_MS);
    store.close();
  });
});
