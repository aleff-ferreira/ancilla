import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildBlackboardArtifact,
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
  type OrchestratorCatalogEntry,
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

function team() {
  const config = normalizeOrchestratorConfig({ orchestrator: LEAD, executors: TEAM }, false);
  const blueprint = compileTeamBlueprint({
    orchestrator: config.orchestrator,
    executors: config.executors,
    catalog: CATALOG,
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

/** Runs the engine with a Lead that fans out once, then asks for synthesis. */
async function run(params: {
  prompt: string;
  threadContext?: string | null;
  reply: (agentKey: string, isVerify: boolean) => string;
  judgeClaims?: OrchestratorEngineDeps["judgeClaims"];
}) {
  const { config, blueprint } = team();
  const executorPrompts: Array<{ agentKey: string; wave: number; prompt: string }> = [];
  let planCalls = 0;
  let synthesisPrompt = "";
  const outcome = await runOrchestratorEngine(
    {
      runId: "run-collective",
      sessionId: "s-collective",
      prompt: params.prompt,
      config,
      blueprint,
      workspaceSnapshot: null,
      threadContext: params.threadContext ?? null,
      hasWorkspace: false,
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
          synthesisPrompt ||= req.prompt;
          return { text: "## Answer\nSee the findings.", usage };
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
        return { status: "completed", text: params.reply(req.executor.agentKey, isVerify), usage, toolCalls: 0, error: null };
      },
    },
    new AbortController().signal,
  );
  return { outcome, executorPrompts, synthesisPrompt };
}

describe("Orchestrator collective reasoning", () => {
  it("gives every executor the whole request and the conversation it follows up on", async () => {
    const requirements = Array.from({ length: 20 }, (_, i) => {
      const setting = `ZZ-${1000 + i}`;
      return `R${i + 1}. Module ${i + 1} must honour setting ${setting}.\n\nBackground: the team discussed this flow at length and agreed that the screen should stay simple, consistent with the rest of the product, and documented before release.`;
    });
    const prompt = `List every requirement that is not yet covered.\n\n${requirements.join("\n\n")}`;
    const { executorPrompts } = await run({
      prompt,
      threadContext: "Assistant listed two problems; the second is the ZZ-THREAD scheduler race.",
      reply: (_agent, isVerify) => (isVerify ? "Verdict: verified" : finding("Coverage looks incomplete.")),
    });

    assert.ok(executorPrompts.some((p) => p.wave > 1), "a verification wave ran");
    for (const { prompt: sent } of executorPrompts) {
      assert.equal(new Set(sent.match(/ZZ-10\d\d/g)).size, 20, "all 20 requirements reach the executor");
      assert.match(sent, /ZZ-THREAD scheduler race/);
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
});
