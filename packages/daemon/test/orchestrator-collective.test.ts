import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildBlackboardArtifact,
  buildClaimJudgePrompt,
  buildConvergencePrompt,
  buildExecutorTaskPrompt,
  buildVerdictReadingPrompt,
  compileTeamBlueprint,
  evaluateSynthesisCoherence,
  inferAgentCapabilityProfile,
  isActionableVerificationIssue,
  makeModelRefKey,
  normalizeOrchestratorConfig,
  parseClaimJudgment,
  pathsOfCopy,
  poolBlackboardClaims,
  runOrchestratorEngine,
  sameResult,
  type OrchestratorArtifact,
  type ExecutorRunResult,
  type OrchestratorCatalogEntry,
  type OrchestratorConfig,
  type OrchestratorControlRequest,
  type OrchestratorEngineDeps,
  type OrchestratorMissionItem,
  type OrchestratorWaveRecord,
} from "../src/index.js";

// What a team must do to be more than its members: give every agent the whole task, keep a disagreement
// open until something settles it, ask the answer only for what was checked, and compare findings by meaning.

function entry(providerId: OrchestratorCatalogEntry["providerId"], modelId: string, contextLimit = 200_000): OrchestratorCatalogEntry {
  const profile = inferAgentCapabilityProfile({
    providerId,
    modelId,
    displayLabel: modelId,
    contextLimit,
    supportsTools: true,
    isConversational: true,
    locality: "cloud",
  });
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
    profile,
  };
}

const CATALOG = [
  entry("claude", "claude-opus-5"),
  entry("codex", "gpt-5.4"),
  entry("muse", "muse-wonder-full-1.0"),
  entry("gemini", "gemini-3-pro"),
];
const LEAD = { providerId: "claude" as const, accountId: null, modelId: "claude-opus-5" };
const TEAM = [
  { agentKey: "exec_1", providerId: "codex" as const, accountId: null, modelId: "gpt-5.4", executionMode: "pure-inference" as const },
  { agentKey: "exec_2", providerId: "muse" as const, accountId: null, modelId: "muse-wonder-full-1.0", executionMode: "pure-inference" as const },
  { agentKey: "exec_3", providerId: "gemini" as const, accountId: null, modelId: "gemini-3-pro", executionMode: "pure-inference" as const },
];

function team(overrides: Partial<OrchestratorConfig> = {}) {
  const config = normalizeOrchestratorConfig({ orchestrator: LEAD, executors: TEAM, ...overrides }, false);
  const blueprint = compileTeamBlueprint({
    orchestrator: config.orchestrator,
    executors: config.executors,
    catalog: [...CATALOG, entry("gemini", "gemini-3-flash")],
    strategy: config.strategy,
    workspaceAccess: config.workspaceAccess,
  });
  return { config, blueprint };
}

function artifact(
  id: string,
  executorIndex: number,
  rawText: string,
  extra: { wave?: number; verifies?: string; changed?: string[] } = {},
): OrchestratorArtifact {
  return buildBlackboardArtifact({
    artifactId: id,
    wave: extra.wave ?? 1,
    dispatchId: `d-${id}`,
    executor: team().blueprint.executors[executorIndex]!,
    mode: "pure-inference",
    taskTitle: "Analyze",
    rawText,
    verifyArtifactId: extra.verifies ?? null,
    extraFilesModified: extra.changed ?? [],
    createdAt: "2026-12-22T00:00:00.000Z",
  });
}

const finding = (statement: string): string => `## Key Findings\n- ${statement}`;

/** A wave record naming what each artifact was given to read. */
function reads(wave: number, seen: Record<string, string[]>): OrchestratorWaveRecord {
  return {
    wave,
    kind: "debate",
    goal: "Arbitrate",
    dispatches: Object.entries(seen).map(([artifactId, dependsOnArtifacts]) => ({ artifactId, dependsOnArtifacts })),
  } as unknown as OrchestratorWaveRecord;
}

const usage = { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, totalTokens: 150 };

/** The Lead plans every round, verifies and debates: the app's "Team DAG" regime. */
const TEAM_DAG: Partial<OrchestratorConfig> = { executionRegime: "coordinated-team" };

/** Runs the engine with a Lead that, when asked to plan, fans out once and then asks for synthesis. */
async function run(params: {
  prompt: string;
  threadContext?: string | null;
  reply: (agentKey: string, isVerify: boolean, prompt: string) => string;
  judgeClaims?: OrchestratorEngineDeps["judgeClaims"];
  readVerdict?: OrchestratorEngineDeps["readVerdict"];
  config?: Partial<OrchestratorConfig>;
  certainty?: (agentKey: string) => ExecutorRunResult["certainty"];
  lead?: (prompt: string, call: number) => string;
  missionChecklist?: OrchestratorMissionItem[];
  hasWorkspace?: boolean;
  runProgram?: OrchestratorEngineDeps["runProgram"];
}) {
  const { config, blueprint } = team(params.config);
  const executorPrompts: Array<{ agentKey: string; wave: number; prompt: string }> = [];
  const synthesisPrompts: string[] = [];
  const synthesisModels: string[] = [];
  let planCalls = 0;
  const outcome = await runOrchestratorEngine(
    {
      runId: "run-collective",
      sessionId: "s-collective",
      prompt: params.prompt,
      config,
      blueprint,
      workspaceSnapshot: null,
      threadContext: params.threadContext ?? null,
      hasWorkspace: params.hasWorkspace ?? false,
      createdAt: "2026-12-22T00:00:00.000Z",
      stopWritesSynthesis: false,
    },
    {
      now: () => 1_766_361_600_000,
      onUpdate: () => {},
      onCheckpoint: async () => {},
      ...(params.judgeClaims ? { judgeClaims: params.judgeClaims } : {}),
      ...(params.readVerdict ? { readVerdict: params.readVerdict } : {}),
      ...(params.runProgram ? { runProgram: params.runProgram } : {}),
      callOrchestrator: async (req) => {
        if (req.kind === "synthesize") {
          synthesisPrompts.push(req.prompt);
          synthesisModels.push(req.orchestrator.modelId);
          return { text: params.lead?.(req.prompt, synthesisPrompts.length) ?? "## Answer\nSee the findings.", usage };
        }
        planCalls += 1;
        const dispatches =
          planCalls === 1
            ? TEAM.map((e) => ({
                agentKey: e.agentKey,
                taskTitle: "Analyze",
                instructions: "Analyze the request and report your findings.",
                mode: "pure-inference",
                dependsOnArtifacts: [],
                verifyArtifactId: null,
                expectedOutput: "Findings",
              }))
            : [];
        return {
          text: JSON.stringify({
            thought: "Plan.",
            action: planCalls === 1 ? "dispatch" : "synthesize",
            waveGoal: "Work",
            dispatches,
            ...(params.missionChecklist ? { missionChecklist: params.missionChecklist } : {}),
          }),
          usage,
        };
      },
      runExecutor: async (req) => {
        executorPrompts.push({ agentKey: req.executor.agentKey, wave: req.wave, prompt: req.prompt });
        const isVerify = req.prompt.includes("BLINDED ADVERSARIAL VERIFICATION TARGET");
        const certainty = params.certainty?.(req.executor.agentKey) ?? null;
        return { status: "completed", text: params.reply(req.executor.agentKey, isVerify, req.prompt), usage, toolCalls: 0, error: null, certainty };
      },
    },
    new AbortController().signal,
  );
  return { outcome, executorPrompts, synthesisPrompts, synthesisModels, synthesisPrompt: synthesisPrompts[0] ?? "", planCalls };
}

describe("Orchestrator collective reasoning", () => {
  it("gives every executor the whole request and the conversation it follows up on", async () => {
    const requirements = Array.from({ length: 20 }, (_, i) => {
      const setting = `ZZ-${1000 + i}`;
      return `R${i + 1}. Module ${i + 1} must honour setting ${setting}.\n\nBackground: the team discussed this flow at length and agreed that the screen should stay simple, consistent with the rest of the product, and documented before release.`;
    });
    const prompt = `List every requirement that is not yet covered.\n\n${requirements.join("\n\n")}`;
    const params = {
      prompt,
      threadContext: "Assistant listed two problems; the second is the ZZ-THREAD scheduler race.",
      reply: (_agent: string, isVerify: boolean) => (isVerify ? "Verdict: verified" : finding("Coverage looks incomplete.")),
    };
    const converging = await run(params);
    const planned = await run({ ...params, config: TEAM_DAG });

    assert.ok(planned.executorPrompts.some((p) => p.wave > 1), "a verification wave ran");
    const sent = [...converging.executorPrompts, ...planned.executorPrompts].map((p) => p.prompt);
    for (const text of [...sent, converging.synthesisPrompt]) {
      assert.equal(new Set(text.match(/ZZ-10\d\d/g)).size, 20, "all 20 requirements reach it");
      assert.match(text, /ZZ-THREAD scheduler race/);
    }
  });

  it("keeps a small-context executor within its prompt ceiling", () => {
    const small = compileTeamBlueprint({
      orchestrator: LEAD,
      executors: [{ agentKey: "exec_1", providerId: "codex", accountId: null, modelId: "tiny", executionMode: "pure-inference" }],
      catalog: [...CATALOG, entry("codex", "tiny", 16_000)],
    }).executors[0]!;
    const prompt = buildExecutorTaskPrompt({
      executor: small,
      orchestratorLabel: "Lead",
      topologyName: "Team",
      mode: "pure-inference",
      objective: "Requirement line that must be read. ".repeat(2_000),
      taskTitle: "Analyze",
      instructions: "Analyze.",
      expectedOutput: null,
      referencedArtifacts: [],
      verifyArtifact: null,
      isVisual: false,
      threadContext: "Earlier turn. ".repeat(500),
    });
    assert.ok(prompt.length <= 8_000, `prompt is ${prompt.length} chars`);
  });

  it("fits the reconciliation into a small context window", () => {
    const author = compileTeamBlueprint({
      orchestrator: { providerId: "codex", accountId: null, modelId: "tiny" },
      executors: TEAM,
      catalog: [...CATALOG, entry("codex", "tiny", 16_000)],
    }).orchestrator;
    const prompt = buildConvergencePrompt({
      author,
      objective: "Requirement line that must be read. ".repeat(900),
      threadContext: "Earlier turn. ".repeat(500),
      answers: [{ text: "A".repeat(40_000) }, { text: "B".repeat(40_000), program: "P".repeat(40_000) }, { text: "C".repeat(40_000) }],
      mayCompute: true,
    });

    // About 70% of the window at 3 characters per token.
    assert.ok(prompt.length <= 33_600, `prompt is ${prompt.length} chars`);
    for (const part of ["Requirement line", "AAAA", "BBBB", "PPPP", "CCCC", "GIVE THE ANSWER"]) assert.ok(prompt.includes(part), part);
  });

  it("keeps a contradiction open until a verdict bears on it", () => {
    const { blueprint } = team();
    const safe = artifact("A1", 0, finding("The session store is thread-safe under concurrent writes."));
    const unsafe = artifact("A2", 1, finding("The session store is not thread-safe under concurrent writes."));
    const other = artifact("A3", 2, finding("Log rotation runs daily."));
    const status = (board: OrchestratorArtifact[], waves: OrchestratorWaveRecord[] = []) =>
      poolBlackboardClaims({ blackboard: board, blueprint, waves }).faultLines.find((f) => f.severity === "high")?.status;
    const verdict = (id: string, by: number, target: string, v = "verified") =>
      artifact(id, by, `Verdict: ${v}`, { wave: 2, verifies: target });

    assert.equal(status([safe, unsafe, other]), "open");
    assert.equal(status([safe, unsafe, other, verdict("V3", 0, "A3")]), "open", "a verdict on something else");
    assert.equal(status([safe, unsafe, verdict("V1", 2, "A1"), verdict("V2", 2, "A2")]), "open", "each side approved alone");
    assert.equal(
      status([safe, unsafe, verdict("V1", 2, "A1"), verdict("V2", 2, "A2", "contradicted")]),
      "resolved",
      "one side accepted, the other contradicted",
    );

    const selfQualified = artifact("A5", 2, "## Key Findings\n- The index is safe during rebuild.\n- The index is not safe during rebuild.");
    assert.equal(status([selfQualified, other]), undefined, "one agent qualifying itself is no team conflict");

    const arbiter = artifact("A4", 2, finding("A mutex guards every write path."), { wave: 3 });
    const sawBoth = [reads(3, { A4: ["A1", "A2"] })];
    assert.equal(status([safe, unsafe, arbiter], sawBoth), "open", "an unchecked arbiter");
    assert.equal(status([safe, unsafe, arbiter, verdict("V4", 0, "A4")], sawBoth), "resolved");
  });

  it("speaks of the project in terms of an agent's copy, and back", () => {
    const { into, outOf } = pathsOfCopy(["/home/me/shop"], "/tmp/anc/d1");
    assert.equal(into("Fix /home/me/shop/src/a.ts in /home/me/shop."), "Fix /tmp/anc/d1/src/a.ts in /tmp/anc/d1.");
    assert.equal(into("See file:///home/me/shop/a.ts"), "See file:///tmp/anc/d1/a.ts");
    for (const other of ["/home/me/shop-old/a.ts", "/home/me/shop.bak/a.ts", "/mnt/home/me/shop/a.ts", "/home/me/shopping"]) {
      assert.equal(into(`Leave ${other} alone.`), `Leave ${other} alone.`);
    }
    assert.equal(outOf("Fixed /tmp/anc/d1/src/a.ts:12"), "Fixed /home/me/shop/src/a.ts:12");

    const windows = pathsOfCopy(["C:\\Users\\me\\shop"], "D:\\tmp\\d1");
    assert.equal(windows.into("Fix c:\\users\\me\\shop\\a.ts and C:/Users/me/shop/b.ts"), "Fix D:\\tmp\\d1\\a.ts and D:/tmp/d1/b.ts");
    const report = JSON.stringify({ verdict: "verified", evidenceSource: "D:\\tmp\\d1\\src\\a.ts" });
    assert.deepEqual(JSON.parse(windows.outOf(report)), { verdict: "verified", evidenceSource: "C:\\Users\\me\\shop\\src\\a.ts" });
  });

  it("does not take before and after a change for a contradiction", () => {
    const { blueprint } = team();
    const conflict = (before: string, after: string, ...changes: OrchestratorArtifact[]) =>
      poolBlackboardClaims({
        blackboard: [artifact("A1", 0, finding(before)), ...changes, artifact("A9", 1, finding(after), { wave: 3 })],
        blueprint,
        judgment: { judged: ["A1:C1", "A9:C1"], same: [], conflicts: [["A1:C1", "A9:C1"]] },
      }).faultLines.some((f) => f.severity === "high" && f.status === "open");
    const changed = (file: string, wave = 2) => artifact("A5", 2, finding("Rewrote it."), { wave, changed: [file] });
    const broken = "Writes in src/store.ts take no lock.";
    const fixed = "Writes in src/store.ts take the lock.";

    assert.equal(conflict(broken, fixed), true, "nothing has changed: they disagree");
    assert.equal(conflict(broken, fixed, changed("src/store.ts")), false, "it was repaired in between");
    assert.equal(conflict("Every call of `store` fails.", "No call of `store` fails.", changed("src/store.ts")), false, "named without its ending");
    assert.equal(conflict("The project has no fixes.", "All fixes are in place.", changed("src/store.ts")), false, "about the project as a whole");
    assert.equal(conflict(broken, fixed, changed("src/log.ts")), true, "another file was changed");
    assert.equal(conflict(broken, fixed, changed("src/store.ts", 3)), true, "a change beside the later finding is not in it yet");
  });

  it("asks the answer only for single-source findings that were checked", () => {
    const { blueprint } = team();
    const claims = [
      "The overflow happens in src/pager.ts:88 because the offset is multiplied twice.",
      "The overflow is caused by the locale formatter in src/format.ts:12 truncating decimals.",
      "The overflow comes from a stale websocket heartbeat in src/live.ts:301.",
    ];
    const arts = claims.map((claim, i) => artifact(`A${i + 1}`, i, finding(claim)));
    const onlyFirst = `## Root cause\n${claims[0]}`;
    const check = (synthesisText: string, board: OrchestratorArtifact[]) =>
      evaluateSynthesisCoherence({
        synthesisText,
        claimPool: poolBlackboardClaims({ blackboard: board, blueprint }),
        blackboard: board,
        blueprint,
      });

    assert.equal(check(onlyFirst, arts).passed, true, "unchecked claims may be left out");
    const audit = artifact("V1", 0, "Verdict: verified", { wave: 2, verifies: "A2" });
    const report = check(onlyFirst, [...arts, audit]);
    assert.equal(report.passed, false, "a checked finding may not be dropped");
    assert.equal(report.unsharedEvidenceRecall, 0);
  });

  it("keeps a finished answer when all that is open is a criterion", async () => {
    // The two sides stay in conflict and the answer says so; nobody has confirmed the criterion.
    const answer = "## Answer\nWhether the session store is thread-safe under concurrent writes is disputed; guard it with a lock.";
    const { outcome, synthesisPrompts } = await run({
      prompt: "Is the session store safe to share?",
      config: { ...TEAM_DAG, verificationPolicy: "off" },
      reply: (agent) =>
        finding(
          agent === "exec_1"
            ? "The session store is thread-safe under concurrent writes."
            : agent === "exec_2"
              ? "The session store is not thread-safe under concurrent writes."
              : "Log rotation runs daily.",
        ),
      missionChecklist: [
        { id: "M1", label: "Locking", checkableCriterion: "Every write path takes the lock", kind: "constraint", status: "pending" },
      ],
      lead: () => answer,
    });

    assert.equal(outcome.view.synthesisCoherence?.unresolvedFaultLinesCount, 1, "the conflict is open");
    assert.ok(outcome.synthesis?.startsWith(answer), outcome.synthesis ?? "no answer");
    assert.equal(synthesisPrompts.length, 1, "writing the text anew cannot confirm a criterion");
    assert.equal(outcome.view.synthesisCoherence?.passed, true);
    assert.equal(outcome.view.synthesisCoherence?.openCriteriaCount, 1, "and the run says so");
  });

  it("has the author repair its work, in full, and credits whoever found the fault", async () => {
    const config = normalizeOrchestratorConfig(
      {
        ...TEAM_DAG,
        orchestrator: LEAD,
        executors: [
          { ...TEAM[0]!, executionMode: "workspace-write" },
          { ...TEAM[1]!, executionMode: "read-only" },
        ],
        workspaceAccess: "workspace-write",
        txnIsolation: "off",
        harborPolicy: "off",
        maxWaves: 3,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({ ...config, catalog: CATALOG });
    const sent: Array<{ agentKey: string; prompt: string }> = [];
    let plans = 0;
    const outcome = await runOrchestratorEngine(
      {
        runId: "run-repair",
        sessionId: "s-repair",
        prompt: "Make the session store safe to share.",
        config,
        blueprint,
        workspaceSnapshot: null,
        threadContext: null,
        hasWorkspace: true,
        createdAt: "2026-12-22T00:00:00.000Z",
        stopWritesSynthesis: false,
      },
      {
        now: () => 1_766_361_600_000,
        onUpdate: () => {},
        onCheckpoint: async () => {},
        // Two tries say little about a model: one failed check must not hand its work to whoever failed less often.
        getCalibration: (key) => ({
          key,
          attempts: 2,
          harborPasses: key.includes("gpt") ? 0 : 2,
          brierSum: 0.5,
          meanTokens: 100,
          updatedAt: "2026-12-22T00:00:00.000Z",
        }),
        callOrchestrator: async (req) => ({
          text:
            req.kind === "synthesize"
              ? "## Answer\nGuard it with a lock."
              : JSON.stringify({
                  thought: "Plan.",
                  action: ++plans === 1 ? "dispatch" : "synthesize",
                  waveGoal: "Work",
                  dispatches:
                    plans === 1
                      ? [{ agentKey: "exec_1", taskTitle: "Fix", instructions: "Fix it.", mode: "workspace-write", dependsOnArtifacts: [], verifyArtifactId: null, expectedOutput: "Findings" }]
                      : [],
                }),
          usage,
        }),
        runExecutor: async (req) => {
          sent.push({ agentKey: req.executor.agentKey, prompt: req.prompt });
          const checks = req.prompt.includes("BLINDED ADVERSARIAL VERIFICATION TARGET");
          return {
            status: "completed",
            text: checks
              ? "Verdict: issues-found\n\n## Counterexamples\n- Two writers lose an update in src/store.ts:12."
              : `${finding("Writes in src/store.ts take the lock.")}\n\n## Files Modified\n- src/store.ts`,
            usage,
            toolCalls: 1,
            error: null,
            // A repair changes the file that the check has read, and with that the check no longer stands.
            ...(checks ? { filesRead: ["src/store.ts"] } : { filesModified: ["src/store.ts"] }),
          };
        },
      },
      new AbortController().signal,
    );

    assert.deepEqual(outcome.view.waves.map((w) => w.kind), ["dispatch", "verify", "refine", "verify", "refine"]);
    assert.deepEqual(sent.map((c) => c.agentKey), ["exec_1", "exec_2", "exec_1", "exec_2", "exec_1"]);
    assert.match(sent[2]!.prompt, /takes the place of A1: give again everything in it that still holds/);
    assert.equal(outcome.view.blackboard.find((a) => a.artifactId === "A1")?.validityState, "superseded");
    assert.doesNotMatch(outcome.failure ?? "", /contributed 0/, "its objection is why there is a repair");
    assert.match(outcome.failure ?? "", /Unresolved contradiction/, "nobody has checked the last repair, and the run says so");
  });

  for (const leadRepairs of [false, true]) it(`goes from audits to a confirmed second repair without starting over${leadRepairs ? ", if the Lead plans the first" : ""}`, async () => {
    const config = normalizeOrchestratorConfig(
      {
        ...TEAM_DAG,
        orchestrator: LEAD,
        executors: [
          { ...TEAM[0]!, executionMode: "workspace-write" },
          { ...TEAM[1]!, executionMode: "read-only" },
        ],
        workspaceAccess: "workspace-write",
        txnIsolation: "off",
        harborPolicy: "off",
        maxWaves: 8,
      },
      true,
    );
    const blueprint = compileTeamBlueprint({ ...config, catalog: CATALOG });
    const file = "src/store.ts";
    const objections = ["Two writers lose an update in src/store.ts:12.", "The lock in src/store.ts:30 is never released."];
    const sent: Array<{ agentKey: string; prompt: string }> = [];
    let plans = 0;
    let versions = 0;
    const plan = (agentKey: string, mode: string, dependsOnArtifacts: string[], verifyArtifactId: string | null = null) => ({
      agentKey, taskTitle: "Work", instructions: "Do it.", mode, dependsOnArtifacts, verifyArtifactId, expectedOutput: "Findings",
    });
    // As a Lead plans it: two audits, a fix that follows one of them, a check of the fix, and then the answer.
    const planned = [
      [plan("exec_1", "read-only", []), plan("exec_2", "read-only", [])],
      [plan("exec_1", "workspace-write", ["A1"])],
      [plan("exec_2", "read-only", ["A3"], "A3")],
      ...(leadRepairs ? [[plan("exec_1", "workspace-write", ["A3", "A4"])]] : []),
    ];
    const outcome = await runOrchestratorEngine(
      {
        runId: "run-cycle",
        sessionId: "s-cycle",
        prompt: "Make the session store safe to share.",
        config,
        blueprint,
        workspaceSnapshot: null,
        threadContext: null,
        hasWorkspace: true,
        createdAt: "2026-12-22T00:00:00.000Z",
        stopWritesSynthesis: false,
      },
      {
        now: () => 1_766_361_600_000,
        onUpdate: () => {},
        onCheckpoint: async () => {},
        callOrchestrator: async (req) => {
          if (req.kind === "synthesize") return { text: "## Answer\nThe store takes a lock and releases it.", usage };
          const dispatches = planned[plans++] ?? [];
          const action = dispatches.length === 0 ? "synthesize" : dispatches[0]!.verifyArtifactId ? "verify" : "dispatch";
          return { text: JSON.stringify({ thought: "Plan.", action, waveGoal: "Work", dispatches }), usage };
        },
        runExecutor: async (req) => {
          sent.push({ agentKey: req.executor.agentKey, prompt: req.prompt });
          const done = { status: "completed" as const, usage, toolCalls: 1, error: null };
          if (req.prompt.includes("BLINDED ADVERSARIAL VERIFICATION TARGET")) {
            const objection = objections[Number(/version (\d)/.exec(req.prompt)?.[1] ?? 9) - 1];
            return { ...done, text: objection ? `Verdict: issues-found\n\n## Counterexamples\n- ${objection}` : "Verdict: verified", filesRead: [file] };
          }
          return req.mode === "read-only"
            ? { ...done, text: finding(`${req.executor.agentKey} read src/store.ts: writes take no lock.`), filesRead: [file] }
            : { ...done, text: `${finding(`Writes in src/store.ts take the lock (version ${++versions}).`)}\n\n## Files Modified\n- ${file}`, filesRead: [file], filesModified: [file] };
        },
      },
      new AbortController().signal,
    );

    assert.deepEqual(outcome.view.resilience?.recoveryDecisions.map((d) => d.action).filter((a) => a === "full-restart"), []);
    const repairs = outcome.view.waves.filter((w) => w.kind === "refine").flatMap((w) => w.dispatches);
    assert.equal(repairs.length, leadRepairs ? 1 : 2);
    const orders = sent.filter((c) => c.prompt.includes("Address every issue"));
    const last = orders[orders.length - 1]!.prompt;
    assert.ok(last.includes(objections[1]!), "the second repair answers the latest objection");
    if (!leadRepairs) {
      assert.ok(orders[0]!.prompt.includes(objections[0]!));
      assert.equal(repairs[1]!.supersedesArtifactId, repairs[0]!.artifactId, "and improves on the first repair");
    }
    assert.equal(outcome.failure, null, "the check of the last version settles the earlier objections too");
    assert.equal(outcome.status, "completed");
  });

  it("asks a checker for a verdict on the files, not on the wording of the report", () => {
    const { blueprint } = team({ executors: [{ ...TEAM[0]!, executionMode: "workspace-write" }, TEAM[1]!], workspaceAccess: "workspace-write" });
    const ask = (mode: "workspace-write" | "pure-inference", changed: string[]) =>
      buildExecutorTaskPrompt({
        executor: blueprint.executors[0]!,
        orchestratorLabel: "Lead",
        topologyName: "Team",
        mode,
        objective: "Make the session store safe to share.",
        taskTitle: "Check A1",
        instructions: "Check it.",
        expectedOutput: null,
        referencedArtifacts: [],
        verifyArtifact: artifact("A1", 1, finding("Writes in src/store.ts take the lock."), { changed }),
        isVisual: false,
      });
    const onFiles = /something in them has to change[^]*the verdict is `verified`[^]*"Corrections to the report"/;
    assert.match(ask("workspace-write", ["src/store.ts"]), onFiles);
    assert.doesNotMatch(ask("workspace-write", []), onFiles, "of an analysis, the text is the work");
    assert.doesNotMatch(ask("pure-inference", ["src/store.ts"]), onFiles, "who cannot see the files has only the report");
  });

  for (const corrects of [true, false]) it(`${corrects ? "has the final answer follow a check that corrects a report, instead of passing the report on" : "passes a report on that a check has confirmed"}`, async () => {
    const config = normalizeOrchestratorConfig(
      {
        orchestrator: LEAD,
        executors: TEAM.slice(0, 2).map((e) => ({ ...e, executionMode: "workspace-write" as const })),
        executionRegime: "peer-handoff",
        verificationPolicy: "strict",
        workspaceAccess: "workspace-write",
        txnIsolation: "off",
        harborPolicy: "off",
      },
      true,
    );
    const correction = "### Corrections to the report\n- src/store.ts:12 changes two functions, not one.";
    const answers: string[] = [];
    const outcome = await runOrchestratorEngine(
      {
        runId: "run-corrects",
        sessionId: "s-corrects",
        prompt: "Make the session store safe to share.",
        config,
        blueprint: compileTeamBlueprint({ ...config, catalog: CATALOG }),
        workspaceSnapshot: null,
        threadContext: null,
        hasWorkspace: true,
        createdAt: "2026-12-22T00:00:00.000Z",
        stopWritesSynthesis: false,
      },
      {
        now: () => 1_766_361_600_000,
        onUpdate: () => {},
        onCheckpoint: async () => {},
        callOrchestrator: async (req) => {
          if (req.kind === "synthesize") answers.push(req.prompt);
          return { text: "## Answer\nThe store takes a lock in both functions (src/store.ts:12).", usage };
        },
        runExecutor: async (req) => {
          const done = { status: "completed" as const, usage, toolCalls: 1, error: null, filesRead: ["src/store.ts"] };
          return req.prompt.includes("BLINDED ADVERSARIAL VERIFICATION TARGET")
            ? { ...done, text: `Verdict: verified${corrects ? `\n\n${correction}` : ""}` }
            : { ...done, text: `${finding("One function in src/store.ts:12 takes the lock now.")}\n\n## Files Modified\n- src/store.ts`, filesModified: ["src/store.ts"] };
        },
      },
      new AbortController().signal,
    );

    assert.ok(outcome.view.blackboard.some((a) => a.verdict === "verified"), "there was a check");
    assert.equal(outcome.status, "completed", outcome.failure ?? "");
    assert.equal(answers.length > 0, corrects);
    if (corrects) {
      assert.match(answers[0]!, /changes two functions, not one/);
      assert.match(answers[0]!, /do not repeat what the report got wrong/);
      assert.doesNotMatch(answers[0]!, /worked in copies/, "these agents changed the project itself");
      assert.match(outcome.synthesis ?? "", /both functions/);
    } else {
      assert.match(outcome.synthesis ?? "", /One function in src\/store\.ts/);
    }
  });

  it("matches findings by meaning when the Lead judged them, and by wording otherwise", () => {
    const { blueprint } = team();
    const pool = (a: string, b: string, judgment?: { same?: boolean; conflict?: boolean }) =>
      poolBlackboardClaims({
        blackboard: [artifact("A1", 0, finding(a)), artifact("A2", 1, finding(b))],
        blueprint,
        judgment: judgment
          ? {
              judged: ["A1:C1", "A2:C1"],
              same: judgment.same ? [["A1:C1", "A2:C1"]] : [],
              conflicts: judgment.conflict ? [["A1:C1", "A2:C1"]] : [],
            }
          : null,
      });

    const growth = [
      "The job queue keeps every finished task object, so heap usage grows without bound.",
      "Memory climbs steadily because completed jobs are retained forever.",
    ] as const;
    assert.equal(pool(...growth).unsharedEvidence.length, 2);
    assert.equal(pool(...growth, { same: true }).clusters.length, 1);
    assert.equal(pool(...growth, { same: true }).unsharedEvidence.length, 0);

    const cache = [
      "The cache is invalidated whenever a record is written.",
      "Writes leave stale entries behind since nothing ever clears cached rows.",
    ] as const;
    assert.equal(pool(...cache).faultLines.length, 0);
    assert.equal(pool(...cache, { conflict: true }).faultLines[0]?.severity, "high");

    const quotes = [
      "The CSV parser handles nested quotes correctly on import.",
      "The CSV parser does not crash on nested quotes on import.",
    ] as const;
    assert.equal(pool(...quotes).faultLines.length, 1);
    assert.equal(pool(...quotes, {}).faultLines.length, 0, "the judge saw no conflict");

    const negated = [
      "The session store is thread-safe under concurrent writes.",
      "The session store is not thread-safe under concurrent writes.",
    ] as const;
    assert.equal(pool(...negated, {}).faultLines.length, 1, "a lax judge cannot lose a plain negation");
  });

  it("tells the Lead what changed between the findings that it compares", () => {
    const claims = [{ claimId: "A1:C1", statement: "Every call fails." }, { claimId: "A3:C1", statement: "No call fails." }];
    const audits = [artifact("A1", 0, finding("Every call fails.")), artifact("A3", 1, finding("No call fails."), { wave: 3 })];
    const fix = artifact("A2", 2, finding("Fixed it."), { wave: 2, changed: ["src/store.ts"] });

    const prompt = buildClaimJudgePrompt("Fix the store.", claims, [audits[0]!, fix, audits[1]!]);
    assert.match(prompt, /A1: round 1\nA2: round 2, changed src\/store\.ts\nA3: round 3\n/);
    assert.match(prompt, /A fault said to be repaired, and a later finding that it is still there, are one\./);
    assert.doesNotMatch(buildClaimJudgePrompt("Compare the stores.", claims, audits), /round|repaired/, "nothing changed, nothing to tell");
  });

  it("reads only usable claim judgments", () => {
    const claims = [
      { claimId: "A1:C1", artifactId: "A1" },
      { claimId: "A1:C2", artifactId: "A1" },
      { claimId: "A2:C1", artifactId: "A2" },
      { claimId: "A3:C1", artifactId: "A3" },
    ];
    assert.equal(parseClaimJudgment("I could not compare them.", claims), null);
    const judgment = parseClaimJudgment(
      '```json\n{"same": [["A1:C1", "A2:C1", "A9:C1"], ["A1:C1", "A1:C2"], ["A1:C2", "A3:C1"]], "conflicts": [["A3:C1", "A1:C2"]]}\n```',
      claims,
    );
    assert.deepEqual(judgment?.same, [["A1:C1", "A2:C1"]], "unknown ids, same-artifact pairs and conflicts are dropped");
    assert.deepEqual(judgment?.conflicts, [["A3:C1", "A1:C2"]]);
    assert.equal(judgment?.judged.length, 4);
  });

  it("asks the Lead to compare findings during a run, and carries on if that fails", async () => {
    const reply = (agent: string, isVerify: boolean) =>
      isVerify
        ? "Verdict: verified"
        : finding(
            agent === "exec_1"
              ? "The queue keeps every finished task, so heap usage grows."
              : agent === "exec_2"
                ? "Completed jobs are retained forever and memory climbs."
                : "Retries have no backoff.",
          );
    const asked: OrchestratorControlRequest[] = [];
    const judged = await run({
      prompt: "Why does the worker run out of memory?",
      config: TEAM_DAG,
      reply,
      judgeClaims: async (req) => {
        asked.push(req);
        const ids = [...req.prompt.matchAll(/^\[(A\d+:C\d+)\] (?:The queue keeps|Completed jobs)/gm)].map((m) => m[1]!);
        return { text: JSON.stringify({ same: [ids], conflicts: [] }), usage };
      },
    });
    assert.equal(asked.length, 1, "one judgment per new set of findings");
    assert.equal(asked[0]?.kind, "judge-claims");
    const corroborated = judged.outcome.view.claimPool?.clusters.find((c) => c.supportingArtifactIds.length === 2);
    assert.ok(corroborated, "the reworded finding is one corroborated claim");

    const failed = await run({
      prompt: "Why does the worker run out of memory?",
      config: TEAM_DAG,
      reply,
      judgeClaims: async () => {
        throw new Error("provider down");
      },
    });
    assert.ok(failed.outcome.synthesis);
    assert.equal(failed.outcome.view.claimPool?.clusters.length, 3);
  });

  // The words of a check say nothing: whoever confirms a repair writes about the fault that it removed.
  const CONFIRMS_A_REPAIR = [
    "**Before (incorrect):** the chain began with the second stone, which was used twice.",
    "**After:** every stone is used once, and all seven cases pass.",
    "**Verdict:** The repair is verified. It removes the original bug.",
  ].join("\n\n");
  const repairAndCheck = {
    prompt: "Repair the chain builder.",
    config: TEAM_DAG,
    reply: (agent: string, isVerify: boolean) => (isVerify ? CONFIRMS_A_REPAIR : finding(`The chain now begins with the first stone (${agent}).`)),
  };
  const checksOf = (outcome: { view: { blackboard: OrchestratorArtifact[] } }) => outcome.view.blackboard.filter((a) => a.verifiedArtifactId !== null);

  it("has the Lead read a check that does not state its verdict", async () => {
    const asked: OrchestratorControlRequest[] = [];
    const { outcome } = await run({
      ...repairAndCheck,
      readVerdict: async (req) => {
        asked.push(req);
        return { text: '{"objection":"","verdict":"verified"}', usage };
      },
    });
    const checks = checksOf(outcome);
    assert.ok(checks.length > 0);
    assert.ok(checks.every((a) => a.verdict === "verified" && !a.verdictParseFallback), checks.map((a) => a.verdict).join(", "));
    assert.equal(asked.length, checks.length, "once for each check");
    assert.equal(asked[0]!.kind, "read-verdict");
    assert.match(asked[0]!.prompt, /The repair is verified\. It removes the original bug\./);
    assert.ok(outcome.view.waves.every((w) => w.kind !== "debate" && w.kind !== "refine"), "and no round goes to an objection that nobody raised");
    assert.equal(outcome.status, "completed");
  });

  it("goes by the words of a check only if the Lead cannot say what it concludes", async () => {
    const unusable: Array<OrchestratorEngineDeps["readVerdict"]> = [
      undefined,
      async () => ({ text: "Hard to say.", usage: null }),
      async () => {
        throw new Error("provider down");
      },
    ];
    for (const readVerdict of unusable) {
      const { outcome } = await run({ ...repairAndCheck, ...(readVerdict ? { readVerdict } : {}) });
      assert.equal(checksOf(outcome)[0]!.verdict, "contradicted");
      assert.ok(outcome.synthesis);
    }
    const broken = await run({ ...repairAndCheck, readVerdict: async () => ({ text: '{"verdict":"none"}', usage }) });
    const check = checksOf(broken.outcome)[0]!;
    assert.deepEqual([check.verdict, check.verdictParseAmbiguous], ["issues-found", true], "a check without a conclusion confirms nothing");
    assert.equal(isActionableVerificationIssue(check), false, "and objects to nothing");
  });

  it("does not ask the Lead about a check that states its verdict", async () => {
    let asked = 0;
    const { outcome } = await run({
      ...repairAndCheck,
      reply: (agent, isVerify) => (isVerify ? "Verdict: verified" : finding(`The chain now begins with the first stone (${agent}).`)),
      readVerdict: async () => {
        asked += 1;
        return { text: '{"verdict":"contradicted"}', usage };
      },
    });
    assert.ok(checksOf(outcome).every((a) => a.verdict === "verified"));
    assert.equal(asked, 0);
  });

  it("shows the Lead how a long check begins and ends", () => {
    const prompt = buildVerdictReadingPrompt(`FIRST LINE\n${"x".repeat(40_000)}\nLAST LINE`, { taskTitle: "Check the repair" });
    assert.ok(prompt.length < 15_000);
    assert.match(prompt, /Check the repair[\s\S]*FIRST LINE[\s\S]*\[\.\.\.\][\s\S]*LAST LINE/);
  });

  it("debates an unsettled contradiction once and reports it as open", async () => {
    const { outcome, synthesisPrompt } = await run({
      prompt: "Is the session store safe to share between threads?",
      config: TEAM_DAG,
      reply: (agent, isVerify) =>
        isVerify
          ? "Verdict: verified"
          : finding(
              agent === "exec_1"
                ? "The session store is thread-safe under concurrent writes."
                : agent === "exec_2"
                  ? "The session store is not thread-safe under concurrent writes."
                  : "Log rotation runs daily.",
            ),
    });
    assert.equal(outcome.view.waves.filter((w) => w.kind === "debate").length, 1);
    assert.match(synthesisPrompt, /\[HIGH · open\]/);
    assert.equal(outcome.status, "partial");
    assert.equal(outcome.view.synthesisCoherence?.passed, false, "the answer says nothing of it");
    assert.equal(outcome.synthesis, "## Answer\nSee the findings.", "but the user gets what the Lead wrote, not a list of claims");
    assert.match(outcome.failure ?? "", /open high-severity fault line/);
  });

  const answerOf = (agent: string): string => `Analysis by ${agent}.\n\nANSWER-${agent.toUpperCase()}\n{"items": ["${agent}"]}`;

  it("converges a run without a workspace: whole request to every member, one reconciliation", async () => {
    const { outcome, executorPrompts, synthesisPrompts, planCalls } = await run({
      prompt: "Which services are non-compliant?",
      reply: (agent) => answerOf(agent),
    });

    assert.equal(planCalls, 0, "no Lead planning");
    assert.deepEqual(outcome.view.waves.map((w) => w.kind), ["dispatch"]);
    assert.equal(executorPrompts.length, 3);
    for (const { prompt } of executorPrompts) assert.match(prompt, /Solve the complete request yourself/);
    assert.equal(synthesisPrompts.length, 1);
    for (const agent of ["EXEC_1", "EXEC_2", "EXEC_3"]) assert.match(synthesisPrompts[0]!, new RegExp(`ANSWER-${agent}`));
    assert.match(synthesisPrompts[0]!, /decide on the facts, not on how many analysts said it/);
    assert.equal(outcome.status, "completed");
  });

  it("reconciles the answers it has when the budget runs out", async () => {
    const { outcome, synthesisPrompt } = await run({
      prompt: "Which services are non-compliant?",
      config: { maxTotalTokens: 300 },
      reply: (agent) => answerOf(agent),
    });

    assert.match(synthesisPrompt, /GIVE THE ANSWER[\s\S]*ANSWER-EXEC_1[\s\S]*The run stopped early \(Token budget/);
    assert.equal(outcome.status, "partial");
  });

  it("keeps Lead-planned waves for Team DAG and strict verification", async () => {
    for (const params of [{ config: TEAM_DAG }, { config: { verificationPolicy: "strict" as const } }, { config: TEAM_DAG, hasWorkspace: true }]) {
      const { planCalls, outcome } = await run({
        prompt: "Audit the module.",
        ...params,
        reply: (_agent, isVerify) => (isVerify ? "Verdict: verified" : finding("Looks fine.")),
      });
      assert.ok(planCalls > 0, JSON.stringify(params));
      assert.ok(outcome.view.waves.some((w) => w.kind === "verify"), JSON.stringify(params));
    }
  });

  it("lets a frontier member write the final answer when the Lead is not a frontier model", async () => {
    const params = { prompt: "Which services are non-compliant?", reply: (agent: string) => answerOf(agent) };
    const smallLead = await run({ ...params, config: { orchestrator: { providerId: "gemini", accountId: null, modelId: "gemini-3-flash" } } });
    assert.deepEqual(smallLead.synthesisModels, ["gpt-5.4"]);
    assert.ok(smallLead.outcome.view.synergiesTriggered.some((tag) => tag.startsWith("Final answer by ")));

    const memberDown = await run({
      ...params,
      config: { orchestrator: { providerId: "gemini", accountId: null, modelId: "gemini-3-flash" } },
      lead: (_prompt, call) => (call === 1 ? "" : "## Answer\nWritten by the Lead."),
    });
    assert.deepEqual(memberDown.synthesisModels, ["gpt-5.4", "gemini-3-flash"], "the Lead writes if the member cannot");
    assert.equal(memberDown.outcome.view.finalAnswerAuthor, undefined);
    assert.match(memberDown.outcome.synthesis ?? "", /Written by the Lead/);

    const leadDown = await run({ ...params, lead: (_prompt, call) => (call === 1 ? "" : "## Answer\nStood in.") });
    assert.deepEqual(leadDown.synthesisModels, ["claude-opus-5", "gpt-5.4"], "a member stands in for the Lead");
    assert.ok(leadDown.outcome.view.finalAnswerAuthor);

    const bothDown = await run({ ...params, lead: () => "" });
    assert.match(bothDown.outcome.synthesis ?? "", /one analyst's own answer[\s\S]*ANSWER-EXEC_1/);
    assert.equal(bothDown.outcome.status, "partial");

    const frontierLead = await run(params);
    assert.deepEqual(frontierLead.synthesisModels, ["claude-opus-5"]);
    assert.equal(frontierLead.outcome.view.finalAnswerAuthor, undefined);
  });

  it("counts a difference as open until the team has its one answer", async () => {
    const params = {
      prompt: "Is the session store safe under concurrent writes?",
      reply: (agent: string) => finding(`The session store is ${agent === "exec_1" ? "not " : ""}thread-safe under concurrent writes.`),
    };
    const settled = (await run(params)).outcome.view;
    assert.equal(settled.settledBy, "writer");
    assert.deepEqual(settled.claimPool?.faultLines.map((f) => f.status), ["resolved"]);
    assert.equal(settled.synthesisCoherence?.unresolvedFaultLinesCount, 0);
    assert.equal(settled.convergence?.status, "converged");

    const unsettled = (await run({ ...params, lead: () => "" })).outcome.view;
    assert.equal(unsettled.settledBy, undefined);
    assert.deepEqual(unsettled.claimPool?.faultLines.map((f) => f.status), ["open"]);
  });

  it("audits an answer its author was uncertain about, and tells the Lead", async () => {
    const uncertain = {
      shouldVerify: true,
      reasons: ["high entropy"],
      tokenCount: 64,
      meanEntropyNats: 1.4,
      meanMargin: 0.2,
      perplexity: 3.1,
      lowConfidenceRatio: 0.4,
      meanLogprob: -1.4,
      lowConfidenceTokens: 25,
    };
    const { outcome, synthesisPrompt } = await run({
      prompt: "Which services are non-compliant?",
      certainty: (agent) => (agent === "exec_2" ? uncertain : null),
      reply: (agent, isVerify) => (isVerify ? "Verdict: issues-found\n\nAUDIT-NOTE: SVC-7 is compliant." : answerOf(agent)),
    });

    assert.deepEqual(outcome.view.waves.map((w) => w.kind), ["dispatch", "verify"]);
    assert.match(synthesisPrompt, /## Independent audit of Analyst 2: issues-found[\s\S]*AUDIT-NOTE/);
    assert.equal(outcome.status, "completed", "the audit was settled in the final answer");
    const { convergence } = outcome.view;
    assert.deepEqual([convergence?.status, convergence?.unresolvedContradictions], ["converged", 0], "so nothing of it is left open");
  });

  it("repairs a fragmented report from the whole draft and never loses its answer", async () => {
    const draft = [
      "### A1 · first agent",
      "x".repeat(7_000),
      "### A2 · second agent",
      "Details.",
      '{"items": ["kept-answer"]}',
    ].join("\n\n");
    const { outcome, synthesisPrompts } = await run({
      prompt: "Which services are non-compliant?",
      config: TEAM_DAG,
      reply: (_agent, isVerify) => (isVerify ? "Verdict: verified" : finding("Looks fine.")),
      lead: (_prompt, call) => (call === 1 ? draft : "## Findings\nRewritten without the list."),
    });

    assert.equal(synthesisPrompts.length, 2, "one repair");
    assert.match(synthesisPrompts[1]!, /kept-answer/, "the repair sees the end of the draft");
    assert.match(outcome.synthesis ?? "", /kept-answer/, "a repair that drops the answer is not used");
  });

  describe("answers that are computed", () => {
    /** Stands in for the sandbox: a program `returns <text>`, `doubts <text>` (a check of its own failed) or `fails <reason>`. */
    const runProgram: OrchestratorEngineDeps["runProgram"] = async ({ code, input }) => {
      assert.equal(input, "Sum the 200 rows.");
      const [, kind, text] = /(returns|doubts|fails) (.*) \*\//.exec(code)!;
      return kind === "fails" ? { ok: false, error: text! } : { ok: true, output: text!, notes: kind === "doubts" ? ["example 2 differs"] : [] };
    };
    const program = (does: string): string => `Working it out.\n\n\`\`\`compute\nfunction solve(INPUT) { /* ${does} */ }\n\`\`\``;
    const params = { prompt: "Sum the 200 rows.", runProgram };

    it("takes a result that separate programs agree on, without asking a model to write it again", async () => {
      const { outcome, executorPrompts, synthesisPrompts } = await run({
        ...params,
        reply: (agent) => (agent === "exec_3" ? "About 4,000." : program(agent === "exec_1" ? "returns 4117" : "returns  4117")),
      });
      assert.equal(outcome.synthesis, "4117");
      assert.equal(outcome.status, "completed");
      assert.equal(synthesisPrompts.length, 0);
      assert.equal(executorPrompts.length, 3);
      assert.match(executorPrompts[0]!.prompt, /```compute and defines the JavaScript function `solve\(INPUT\)`/);
      assert.ok(outcome.view.synergiesTriggered.includes("Same result from 2 agents"));
      assert.deepEqual([outcome.view.settledBy, outcome.view.convergence?.status, outcome.view.convergence?.score], ["agreement", "converged", 100]);

      const byHand = await run({ ...params, reply: (agent) => (agent === "exec_1" ? program("returns 4117") : agent === "exec_2" ? "4117" : "4090") });
      assert.equal(byHand.outcome.synthesis, "4117", "worked out by hand counts too, and one dissenter does not undo it");
      const table = "north 12\nsouth 7\neast 9";
      const typed = await run({ ...params, reply: (agent) => (agent === "exec_3" ? "I am not sure." : table) });
      assert.equal(typed.outcome.synthesis, table);
      assert.equal(typed.synthesisPrompts.length, 0);

      const stockPhrase = await run({ ...params, reply: () => "Sorry, I cannot help with that." });
      assert.equal(stockPhrase.synthesisPrompts.length, 1);
      const weakPair = await run({
        ...params,
        config: { executors: [TEAM[0]!, { ...TEAM[1]!, providerId: "gemini", modelId: "gemini-3-flash" }, { ...TEAM[2]!, modelId: "gemini-3-flash" }] },
        reply: (agent) => program(agent === "exec_1" ? "returns 4117" : "returns 4090"),
      });
      assert.equal(weakPair.synthesisPrompts.length, 1, "two weak models do not outvote the strongest");
    });

    it("shows the writer what each program returned, and lets it adopt one result unchanged", async () => {
      const { outcome, synthesisPrompt } = await run({
        ...params,
        reply: (agent) => program(agent === "exec_2" ? "returns 4117" : agent === "exec_1" ? "returns 4090" : "returns 4080"),
        lead: () => "The third rule excludes refunds, and only Analyst 2 does that.\n\nUSE ANALYST 2",
      });
      assert.match(synthesisPrompt, /## Analyst 2\nThis analyst answered with a program\. Run on the request, it returned:\n4117\n\nThe program:/);
      assert.equal(outcome.synthesis, "4117");
    });

    it("runs the writer's own program, corrects it once, and falls back to a computed answer", async () => {
      const reply = (agent: string): string => (agent === "exec_1" ? "Roughly 4,000." : program(agent === "exec_2" ? "returns 4117" : "returns 4090"));
      const corrected = await run({ ...params, reply, lead: (prompt) => program(prompt.includes("Running it on the request failed:\nrow 7") ? "returns 4120" : "fails row 7") });
      assert.equal(corrected.outcome.synthesis, "4120");
      assert.equal(corrected.synthesisPrompts.length, 2);

      const broken = await run({ ...params, reply, lead: () => program("fails always") });
      assert.match(broken.outcome.synthesis ?? "", /could not be reconciled[\s\S]*\n\n4117$/, "a computed result before one worked out by hand");
      assert.equal(broken.outcome.status, "partial");
    });

    it("has an agent correct a program that fails, once", async () => {
      const { executorPrompts, synthesisPrompt } = await run({
        ...params,
        reply: (agent, _verify, prompt) => {
          if (agent === "exec_1") return program(prompt.includes("Running it on the request failed:\nno header") ? "returns 1" : "fails no header");
          return agent === "exec_2" ? program("fails always") : program("returns 2");
        },
      });
      assert.equal(executorPrompts.length, 5);
      assert.match(synthesisPrompt, /it returned:\n1\n/);
      assert.match(synthesisPrompt, /\[Run on the request, this program failed: always\]/);
    });

    it("counts results as the same only if all of them is", () => {
      const same: Array<[string, string]> = [
        ["1 2  3\n4 5 6\n", "1 2 3\n\n4 5 6"],
        ['{"a": 1, "b": [2, 3]}', '```json\n{"b":[2,3],"a":1}\n```'],
        ['[{"id":1},{"id":2}]', '[ {"id": 1}, {"id": 2} ]'],
      ];
      const different: Array<[string, string]> = [
        ["1 2 3\n4 5 6", "1 2\n3 4\n5 6"],
        ['[{"id":1,"total":100},{"id":2,"total":7}]', '[{"id":1,"total":999},{"id":2,"total":7}]'],
        ['{"id":1}\n{"id":3}', '{"id":2}\n{"id":3}'],
        ['Total: 100\n{"unit":"EUR"}', 'Total: 999\n{"unit":"EUR"}'],
      ];
      for (const [a, b] of same) assert.ok(sameResult(a, b), a);
      for (const [a, b] of different) assert.ok(!sameResult(a, b), a);
    });

    it("trusts what an answer rests on before who gave it", async () => {
      const checked = (does: string): string => program(does).replace("/*", "note('sum differs') /*");
      const small = { ...TEAM[2]!, modelId: "gemini-3-flash" };
      const { outcome, synthesisPrompts } = await run({
        ...params,
        config: { executors: [TEAM[0]!, TEAM[1]!, small] },
        reply: (agent) => (agent === "exec_1" ? "By hand: 4090" : agent === "exec_2" ? "4117" : checked("returns 4117")),
      });
      assert.equal(outcome.synthesis, "4117", "a small model's checked program, confirmed by an equal of the strongest");
      assert.equal(synthesisPrompts.length, 0);

      const unwritten = await run({
        ...params,
        config: { executors: [TEAM[0]!, TEAM[1]!, small] },
        reply: (agent) => (agent === "exec_3" ? checked("returns 4117") : `By hand: ${agent}`),
        lead: () => "",
      });
      assert.match(unwritten.outcome.synthesis ?? "", /could not be reconciled[\s\S]*\n\n4117$/);
    });

    it("takes an author's answer in words over the output of its program that failed a check", async () => {
      const { synthesisPrompt } = await run({
        ...params,
        reply: (agent, _verify, prompt) => {
          if (agent !== "exec_1") return agent === "exec_2" ? "By hand: 4090" : "By hand: 4091";
          return prompt.includes("failed checks") ? "On reflection, 4117: refunds do not count." : program("doubts 4100");
        },
      });
      assert.match(synthesisPrompt, /## Analyst 1\nOn reflection, 4117/);
      assert.doesNotMatch(synthesisPrompt, /4100/);
    });

    it("keeps a result whose own check failed as evidence, not as a vote", async () => {
      const { outcome, executorPrompts, synthesisPrompt } = await run({
        ...params,
        reply: (agent, _verify, prompt) => {
          if (agent !== "exec_1") return program("returns 4090");
          return prompt.includes("It ran, but reported these failed checks:\n- example 2 differs\n\nIt returned:\n4117") ? program("fails worse") : program("doubts 4117");
        },
        lead: () => "USE ANALYST 1",
      });
      assert.equal(executorPrompts.length, 4, "its author had one chance to correct it");
      assert.equal(outcome.synthesis, "4090", "two sound programs agree");

      const doubted = await run({ ...params, reply: (agent) => program(agent === "exec_3" ? "returns 4090" : "doubts 4117"), lead: () => "USE ANALYST 1" });
      assert.equal(doubted.outcome.synthesis, "4117");
      assert.match(doubted.synthesisPrompt, /## Analyst 1\n[^\n]*it returned:\n4117\n\nChecks of its own that failed: example 2 differs\n/);
      assert.doesNotMatch(synthesisPrompt, /./, "no writer was needed for the first");
    });

    it("leaves code that was asked for alone, and offers nothing without a sandbox", async () => {
      const code = "Here it is:\n\n```js\nexport function solve(board) {\n  return board;\n}\n```";
      const asked = await run({ ...params, reply: () => code, runProgram: () => assert.fail("must not run") });
      assert.equal(asked.outcome.synthesis, code);

      const without = await run({ prompt: params.prompt, reply: () => program("returns 1") });
      assert.doesNotMatch(without.executorPrompts[0]!.prompt, /INPUT/);
      assert.doesNotMatch(without.synthesisPrompt, /COMPUTING THE ANSWER/);
    });
  });
});
