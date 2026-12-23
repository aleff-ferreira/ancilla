import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildBlackboardArtifact,
  buildConvergencePrompt,
  buildExecutorTaskPrompt,
  compileTeamBlueprint,
  evaluateSynthesisCoherence,
  inferAgentCapabilityProfile,
  makeModelRefKey,
  normalizeOrchestratorConfig,
  parseClaimJudgment,
  poolBlackboardClaims,
  runOrchestratorEngine,
  type OrchestratorArtifact,
  type ExecutorRunResult,
  type OrchestratorCatalogEntry,
  type OrchestratorConfig,
  type OrchestratorControlRequest,
  type OrchestratorEngineDeps,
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
  extra: { wave?: number; verifies?: string } = {},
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
  config?: Partial<OrchestratorConfig>;
  certainty?: (agentKey: string) => ExecutorRunResult["certainty"];
  lead?: (prompt: string, call: number) => string;
  hasWorkspace?: boolean;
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
          text: JSON.stringify({ thought: "Plan.", action: planCalls === 1 ? "dispatch" : "synthesize", waveGoal: "Work", dispatches }),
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
      answers: ["A".repeat(40_000), "B".repeat(40_000), "C".repeat(40_000)],
    });

    // About 70% of the window at 3 characters per token.
    assert.ok(prompt.length <= 33_600, `prompt is ${prompt.length} chars`);
    for (const part of ["Requirement line", "AAAA", "BBBB", "CCCC", "GIVE THE ANSWER"]) assert.ok(prompt.includes(part), part);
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

  it("keeps Lead-planned waves for Team DAG, strict verification and workspace runs", async () => {
    for (const params of [{ config: TEAM_DAG }, { config: { verificationPolicy: "strict" as const } }, { hasWorkspace: true }]) {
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
});
