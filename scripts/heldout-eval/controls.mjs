import { aggregateC2Pool, detectReportConcatenation, evaluateCausalEmergence, scoreTaskOutput } from "./scorers.mjs";
import { cloneWorkspaceCopy, removeHeldoutDirSafe } from "./tasks.mjs";

export function extractThreeAxisMetrics(runView, elapsedMs = null) {
  const ledger = runView?.budgetLedger ?? {};
  const usage = runView?.usage ?? {};
  const inputTokens = Number(ledger.inputTokens ?? usage.inputTokens ?? 0);
  const outputTokens = Number(ledger.outputTokens ?? usage.outputTokens ?? 0);
  const cachedInputTokens = Number(ledger.cachedInputTokens ?? usage.cachedInputTokens ?? 0);
  const rawTotalTokens = Number(ledger.totalTokens ?? usage.totalTokens ?? inputTokens + outputTokens);
  const uncachedInput = Math.max(0, inputTokens - cachedInputTokens);
  const cacheWeightedEffectiveTokens = Math.round(uncachedInput + 0.25 * cachedInputTokens + outputTokens);
  const estimatedCostUsd = Number(ledger.estimatedCostUsd ?? 0);

  const execByKey = new Map();
  for (const ex of runView?.blueprint?.executors ?? []) {
    if (ex?.agentKey) execByKey.set(ex.agentKey, ex);
  }

  let cloudCalls = 0;
  let localCalls = 0;
  let waveCriticalSumMs = 0;
  for (const wave of runView?.waves ?? []) {
    let maxWaveDispatchMs = 0;
    for (const d of wave.dispatches ?? []) {
      const ex = execByKey.get(d.agentKey);
      const loc = ex?.locality ?? d.locality ?? (d.providerId === "api" ? "local" : "cloud");
      if (loc === "cloud") cloudCalls += 1;
      else localCalls += 1;
      if (typeof d.durationMs === "number" && Number.isFinite(d.durationMs) && d.durationMs > maxWaveDispatchMs) {
        maxWaveDispatchMs = d.durationMs;
      }
    }
    waveCriticalSumMs += maxWaveDispatchMs;
  }

  const coordCalls = Number(runView?.resilience?.costBreakdown?.coordinationCalls ?? 0);
  if (runView?.blueprint?.orchestrator?.locality === "cloud") {
    cloudCalls += coordCalls;
  } else if (coordCalls > 0) {
    localCalls += coordCalls;
  }

  const startedAt = runView?.startedAt ? Date.parse(runView.startedAt) : NaN;
  const endedAt = runView?.endedAt ? Date.parse(runView.endedAt) : NaN;
  const wallClockMs =
    Number.isFinite(startedAt) && Number.isFinite(endedAt)
      ? Math.max(0, endedAt - startedAt)
      : Math.max(0, Number(elapsedMs ?? 0));

  // If wallClockMs >= waveCriticalSumMs, Lead planning/synthesis accounts for the delta;
  // waveCriticalSumMs gives the pure executor critical path, while wallClockMs captures total critical path.
  const criticalPathMs = Math.max(waveCriticalSumMs, wallClockMs);

  return {
    rawTotalTokens,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheWeightedEffectiveTokens,
    estimatedCostUsd: Number(estimatedCostUsd.toFixed(6)),
    cloudCalls,
    localCalls,
    coordinationCalls: coordCalls,
    wallClockMs,
    criticalPathMs,
    waveCriticalSumMs,
    exceededBudget: Boolean(ledger.exceeded),
    exceededReason: ledger.exceededReason ?? null,
    activeRegime: runView?.resilience?.activeRegime ?? null,
  };
}

export function sumThreeAxisMetrics(items, { parallelPool = false } = {}) {
  const sum = {
    rawTotalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheWeightedEffectiveTokens: 0,
    estimatedCostUsd: 0,
    cloudCalls: 0,
    localCalls: 0,
    coordinationCalls: 0,
    wallClockMs: 0,
    criticalPathMs: 0,
    waveCriticalSumMs: 0,
    exceededBudget: false,
  };
  let maxCritical = 0;
  for (const m of items) {
    if (!m) continue;
    sum.rawTotalTokens += m.rawTotalTokens ?? 0;
    sum.inputTokens += m.inputTokens ?? 0;
    sum.outputTokens += m.outputTokens ?? 0;
    sum.cachedInputTokens += m.cachedInputTokens ?? 0;
    sum.cacheWeightedEffectiveTokens += m.cacheWeightedEffectiveTokens ?? 0;
    sum.estimatedCostUsd += m.estimatedCostUsd ?? 0;
    sum.cloudCalls += m.cloudCalls ?? 0;
    sum.localCalls += m.localCalls ?? 0;
    sum.coordinationCalls += m.coordinationCalls ?? 0;
    sum.wallClockMs += m.wallClockMs ?? 0;
    sum.waveCriticalSumMs += m.waveCriticalSumMs ?? 0;
    if ((m.criticalPathMs ?? 0) > maxCritical) maxCritical = m.criticalPathMs ?? 0;
    if (m.exceededBudget) sum.exceededBudget = true;
  }
  sum.estimatedCostUsd = Number(sum.estimatedCostUsd.toFixed(6));
  sum.criticalPathMs = parallelPool ? maxCritical : sum.wallClockMs;
  return sum;
}

export function sanitizeRunView(run) {
  if (!run || typeof run !== "object") return null;
  return {
    runId: run.runId,
    status: run.status,
    phase: run.phase,
    failure: run.failure ?? null,
    strategy: run.config?.strategy ?? null,
    executionRegime: run.config?.executionRegime ?? null,
    activeRegime: run.resilience?.activeRegime ?? null,
    budgetLedger: run.budgetLedger ?? null,
    usage: run.usage ?? null,
    harborSummary: run.harborSummary ?? null,
    synthesisCoherence: run.synthesisCoherence ?? null,
    claimPool: run.claimPool
      ? {
          effectiveIndependentFamilies: run.claimPool.effectiveIndependentFamilies,
          clusterCount: run.claimPool.clusters?.length ?? 0,
          clusters: (run.claimPool.clusters ?? []).map((c) => ({
            clusterId: c.clusterId,
            canonicalStatement: c.canonicalStatement,
            supportingArtifactIds: c.supportingArtifactIds,
            challengingArtifactIds: c.challengingArtifactIds,
            supportingFamilies: c.supportingFamilies,
            effectiveSupport: c.effectiveSupport,
            pooledConfidence: c.pooledConfidence,
            status: c.status,
          })),
          unsharedEvidence: run.claimPool.unsharedEvidence ?? [],
          faultLines: run.claimPool.faultLines ?? [],
        }
      : null,
    waves: (run.waves ?? []).map((w) => ({
      wave: w.wave,
      kind: w.kind,
      goal: w.goal,
      startedAt: w.startedAt,
      endedAt: w.endedAt,
      dispatches: (w.dispatches ?? []).map((d) => ({
        dispatchId: d.dispatchId,
        agentKey: d.agentKey,
        callsign: d.callsign,
        providerId: d.providerId,
        modelId: d.modelId,
        mode: d.mode,
        status: d.status,
        dependsOnArtifacts: d.dependsOnArtifacts,
        verifyArtifactId: d.verifyArtifactId,
        correlationGroup: d.correlationGroup ?? null,
        hostId: d.hostId ?? null,
        gpuIds: d.gpuIds ?? null,
        placementReason: d.placementReason ?? null,
        durationMs: d.durationMs ?? null,
        toolCalls: d.toolCalls ?? 0,
        usage: d.usage ?? null,
        artifactId: d.artifactId ?? null,
        error: d.error ?? null,
      })),
    })),
    blackboard: (run.blackboard ?? []).map((a) => ({
      artifactId: a.artifactId,
      wave: a.wave,
      agentKey: a.agentKey,
      callsign: a.callsign,
      providerId: a.providerId,
      modelId: a.modelId,
      mode: a.mode,
      summary: a.summary,
      content: a.content,
      keyFindings: a.keyFindings ?? [],
      claims: a.claims ?? [],
      unsharedEvidence: a.unsharedEvidence ?? [],
      evidenceSources: a.evidenceSources ?? [],
      extractionMethod: a.extractionMethod ?? null,
      uncertainties: a.uncertainties ?? [],
      confidence: a.confidence ?? null,
      certainty: a.certainty ?? null,
      verdict: a.verdict ?? null,
      verifiedArtifactId: a.verifiedArtifactId ?? null,
      filesModified: a.filesModified ?? [],
      filesRead: a.filesRead ?? [],
      harbor: a.harbor ?? null,
      validityState: a.validityState ?? null,
    })),
    synthesis: run.synthesis ?? "",
  };
}

/**
 * Executes a single orchestrator HTTP run on a workspace directory with guaranteed session/project cleanup.
 */
export async function executeApiRun(
  client,
  {
    commandId,
    workspaceDir,
    prompt,
    config,
    initialPremises,
    taskProfile,
    waitTimeoutMs = 660_000,
    reuseSession = null,
  },
) {
  let projectCreated = false;
  let sessionId = reuseSession?.sessionId ?? null;
  let runId = null;
  let terminal = false;
  const ownsSession = !reuseSession;
  try {
    if (ownsSession) {
      await client.createProject({ cwd: workspaceDir, create: false });
      projectCreated = true;

      // For direct-single local runs, use lightweight "api" session instead of spawning a codex host.
      const singleExec = config.executionRegime === "direct-single" ? config.executors?.[0] : null;
      const rawProvider = singleExec ? singleExec.providerId : (config.orchestrator?.providerId || "codex");
      const sessProvider = rawProvider === "muse" ? "codex" : rawProvider;
      const sessModel =
        rawProvider === "muse"
          ? "gpt-6.3-astra"
          : (singleExec ? singleExec.modelId : config.orchestrator?.modelId);
      const sessAccount = rawProvider === "muse" ? null : (singleExec ? singleExec.accountId : config.orchestrator?.accountId) ?? null;
      const sess = await client.createSession({
        cwd: workspaceDir,
        providerId: sessProvider,
        accountId: sessAccount,
        modelId: sessModel,
      });
      sessionId = sess.sessionId || sess.id;
    }

    const started = await client.startRun({
      commandId,
      sessionId,
      prompt,
      config,
      ...(initialPremises ? { initialPremises } : {}),
      ...(taskProfile ? { taskProfile } : {}),
    });
    runId = started.run.runId;
    const { run, elapsedMs } = await client.waitForRunTerminal(runId, {
      timeoutMs: waitTimeoutMs,
      pollIntervalMs: 750,
      label: commandId,
    });
    terminal = true;
    return { run, elapsedMs, sessionId };
  } finally {
    if (runId && !terminal) {
      await client.stopRun(runId, { writeSynthesis: false }).catch(() => undefined);
    }
    if (ownsSession) {
      if (sessionId) {
        await client.deleteSession(sessionId).catch(() => undefined);
      }
      if (projectCreated) {
        await client.deleteProject(workspaceDir).catch(() => undefined);
      }
    }
  }
}

function buildDirectSingleConfig(task, executorSpec, maxTotalTokens) {
  return {
    orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.3-astra" },
    executors: [executorSpec],
    strategy: "fast-delegate",
    executionRegime: "direct-single",
    verificationPolicy: "off",
    workspaceAccess: task.workspaceAccess,
    harborPolicy: task.workspaceAccess === "workspace-write" ? "strict" : "off",
    ...(task.harborTestCommand ? { harborTestCommand: task.harborTestCommand } : {}),
    warmMicroLoopMaxTurns: 0,
    maxWaves: 1,
    maxParallel: 1,
    maxTotalTokens,
    executorTimeoutMs: task.executorTimeoutMs ?? 240_000,
    orchestratorTimeoutMs: 180_000,
  };
}

export async function runC1Cloud(client, task, baseMat) {
  console.error(`[heldout-eval] ${task.id} C1-cloud (gpt-6.3-astra, budget=${task.budget.maxTotalTokens})...`);
  const wsCopy = cloneWorkspaceCopy(baseMat.workspaceDir, `heldout-c1cloud-${task.id}-`);
  try {
    const mode = task.workspaceAccess === "workspace-write" ? "workspace-write" : "read-only";
    const config = buildDirectSingleConfig(
      task,
      { providerId: "codex", accountId: null, modelId: "gpt-6.3-astra", executionMode: mode, reasoningEffort: "high" },
      task.budget.maxTotalTokens,
    );
    const { run, elapsedMs } = await executeApiRun(client, {
      commandId: `heldout-${task.id}-c1cloud-${Date.now()}`,
      workspaceDir: wsCopy,
      prompt: task.prompt,
      config,
      waitTimeoutMs: (task.executorTimeoutMs ?? 240_000) + 120_000,
    });
    const outputText = run.synthesis || run.blackboard?.[0]?.content || "";
    const score = scoreTaskOutput(task.id, outputText, {
      workspaceDir: wsCopy,
      harborSummary: run.harborSummary,
    });
    const frag = detectReportConcatenation(outputText);
    return {
      arm: "C1-cloud",
      modelId: "gpt-6.3-astra",
      status: run.status,
      metrics: extractThreeAxisMetrics(run, elapsedMs),
      score,
      concatenationDetected: frag.concatenationDetected,
      runView: sanitizeRunView(run),
    };
  } finally {
    removeHeldoutDirSafe(wsCopy);
  }
}

export async function runC1Local(client, task, baseMat, { modelOverride = null, armName = "C1-local" } = {}) {
  const localModel = modelOverride || task.localPrimaryModel || "qwen4";
  console.error(`[heldout-eval] ${task.id} ${armName} (${localModel}, budget=${task.budget.maxTotalTokens})...`);
  const wsCopy = cloneWorkspaceCopy(baseMat.workspaceDir, `heldout-c1local-${task.id}-`);
  try {
    const mode = task.workspaceAccess === "workspace-write" ? "workspace-write" : "read-only";
    const config = buildDirectSingleConfig(
      task,
      { providerId: "api", accountId: "api-mesh-local", modelId: localModel, executionMode: mode, reasoningEffort: "high" },
      task.budget.maxTotalTokens,
    );
    const { run, elapsedMs } = await executeApiRun(client, {
      commandId: `heldout-${task.id}-c1local-${Date.now()}`,
      workspaceDir: wsCopy,
      prompt: task.prompt,
      config,
      waitTimeoutMs: (task.executorTimeoutMs ?? 240_000) + 180_000,
    });
    const outputText = run.synthesis || run.blackboard?.[0]?.content || "";
    const score = scoreTaskOutput(task.id, outputText, {
      workspaceDir: wsCopy,
      harborSummary: run.harborSummary,
    });
    const frag = detectReportConcatenation(outputText);
    return {
      arm: armName,
      modelId: localModel,
      status: run.status,
      metrics: extractThreeAxisMetrics(run, elapsedMs),
      score,
      concatenationDetected: frag.concatenationDetected,
      runView: sanitizeRunView(run),
    };
  } finally {
    removeHeldoutDirSafe(wsCopy);
  }
}

export async function runC2Pool(client, task, baseMat, { homogeneous = false } = {}) {
  const perSampleBudget = Math.floor(task.budget.maxTotalTokens / 3);
  const execSpecs = homogeneous
    ? [
        { providerId: "codex", accountId: null, modelId: "gpt-6.3-astra", executionMode: task.workspaceAccess === "workspace-write" ? "workspace-write" : "read-only" },
        { providerId: "codex", accountId: null, modelId: "gpt-6.3-astra", executionMode: task.workspaceAccess === "workspace-write" ? "workspace-write" : "read-only" },
        { providerId: "codex", accountId: null, modelId: "gpt-6.3-astra", executionMode: task.workspaceAccess === "workspace-write" ? "workspace-write" : "read-only" },
      ]
    : task.treatmentTeam.executors.map((ex) => ({
        ...ex,
        // On coding tasks, give each independent sample workspace-write so Harbor Best-of-N is genuine
        executionMode:
          ex.executionMode === "pure-inference"
            ? "pure-inference"
            : task.workspaceAccess === "workspace-write"
              ? "workspace-write"
              : "read-only",
      }));

  const samples = [];
  const sampleMetrics = [];
  for (let i = 0; i < execSpecs.length; i += 1) {
    const spec = execSpecs[i];
    const wsCopy = cloneWorkspaceCopy(baseMat.workspaceDir, `heldout-c2-${task.id}-${i + 1}-`);
    try {
      console.error(`[heldout-eval] ${task.id} ${homogeneous ? "C2-hom" : "C2-het"} sample ${i + 1}/3 (${spec.providerId}:${spec.modelId}, mode=${spec.executionMode}, budget=${perSampleBudget})...`);
      const config = buildDirectSingleConfig(task, spec, perSampleBudget);
      const { run, elapsedMs } = await executeApiRun(client, {
        commandId: `heldout-${task.id}-${homogeneous ? "c2hom" : "c2het"}-${i + 1}-${Date.now()}`,
        workspaceDir: wsCopy,
        prompt: task.prompt,
        config,
        waitTimeoutMs: (task.executorTimeoutMs ?? 240_000) + 180_000,
      });
      const art = run.blackboard?.[0] ?? null;
      const outputText = run.synthesis || art?.content || "";
      const score = scoreTaskOutput(task.id, outputText, {
        workspaceDir: wsCopy,
        harborSummary: run.harborSummary,
      });
      const m = extractThreeAxisMetrics(run, elapsedMs);
      sampleMetrics.push(m);
      samples.push({
        index: i,
        modelId: spec.modelId,
        providerId: spec.providerId,
        outputText,
        confidence: art?.confidence ?? null,
        certaintyMeanProb:
          typeof art?.certainty?.meanLogprob === "number" ? Math.exp(art.certainty.meanLogprob) : null,
        harborPassed: run.harborSummary ? run.harborSummary.status === "passed" : score.pass === 1,
        score,
        metrics: m,
        status: run.status,
      });
    } finally {
      removeHeldoutDirSafe(wsCopy);
    }
  }

  const aggregated = aggregateC2Pool(samples, task);
  return {
    arm: homogeneous ? "C2-pool-hom" : "C2-pool-het",
    perSampleBudget,
    metrics: sumThreeAxisMetrics(sampleMetrics, { parallelPool: true }),
    samples: samples.map((s) => ({
      modelId: s.modelId,
      status: s.status,
      score: s.score,
      confidence: s.confidence,
      harborPassed: s.harborPassed,
      metrics: s.metrics,
    })),
    aggregators: aggregated,
  };
}

export async function runC3Iter(client, task, baseMat, { localModel = null } = {}) {
  const wsCopy = cloneWorkspaceCopy(baseMat.workspaceDir, `heldout-c3-${localModel || "cloud"}-${task.id}-`);
  const executorSpec = localModel
    ? {
        providerId: "api",
        accountId: "api-mesh-local",
        modelId: localModel,
        executionMode: task.workspaceAccess === "workspace-write" ? "workspace-write" : "read-only",
        reasoningEffort: "high",
      }
    : {
        providerId: "codex",
        accountId: null,
        modelId: "gpt-6.3-astra",
        executionMode: task.workspaceAccess === "workspace-write" ? "workspace-write" : "read-only",
        reasoningEffort: "high",
      };

  const turnMetrics = [];
  const turnOutputs = [];
  let lastRun = null;
  let remainingTokens = task.budget.maxTotalTokens;
  let projectCreated = false;
  let sharedSessionId = null;

  try {
    await client.createProject({ cwd: wsCopy, create: false });
    projectCreated = true;
    const sess = await client.createSession({
      cwd: wsCopy,
      providerId: executorSpec.providerId,
      accountId: executorSpec.accountId ?? null,
      modelId: executorSpec.modelId,
    });
    sharedSessionId = sess.sessionId || sess.id;

    const maxTurns = 3;
    const minTurnReserve = Math.max(15_000, Math.floor(task.budget.maxTotalTokens * 0.20));
    for (let turn = 1; turn <= maxTurns; turn += 1) {
      if (turn > 1 && remainingTokens < minTurnReserve) {
        console.error(`[heldout-eval] ${task.id} C3-iter (${executorSpec.modelId}) stopping before turn ${turn}: remainingTokens=${remainingTokens} < reserve=${minTurnReserve}`);
        break;
      }
      if (remainingTokens < 1200) break;
      console.error(`[heldout-eval] ${task.id} C3-iter (${executorSpec.modelId}) turn ${turn}/${maxTurns} (remainingTokens=${remainingTokens})...`);
      const turnPrompt =
        turn === 1
          ? task.prompt
          : [
              task.prompt,
              "",
              `## Self-Refine / CRITIC Audit (Turn ${turn} of ${maxTurns})`,
              "Critically verify your previous draft/patch against every file, unit, threshold, edge case, and specification requirement using workspace tools.",
              "Identify any missed middle-band clues, boundary inequalities, concurrency races, or false heuristics, and produce a corrected final solution.",
              "",
              "Previous Draft:",
              String(turnOutputs[turnOutputs.length - 1] || "").slice(0, 6000),
            ].join("\n");

      const config = {
        ...buildDirectSingleConfig(task, executorSpec, remainingTokens),
        warmMicroLoopMaxTurns: task.workspaceAccess === "workspace-write" ? 2 : 0,
      };
      const { run, elapsedMs } = await executeApiRun(client, {
        commandId: `heldout-${task.id}-c3-${localModel || "cloud"}-t${turn}-${Date.now()}`,
        workspaceDir: wsCopy,
        prompt: turnPrompt,
        config,
        waitTimeoutMs: (task.executorTimeoutMs ?? 240_000) + 180_000,
        reuseSession: { sessionId: sharedSessionId },
      });
      lastRun = run;
      const m = extractThreeAxisMetrics(run, elapsedMs);
      turnMetrics.push(m);
      const out = run.synthesis || run.blackboard?.[0]?.content || "";
      turnOutputs.push(out);
      remainingTokens -= m.rawTotalTokens;
      if (task.workspaceAccess === "workspace-write" && remainingTokens < task.budget.maxTotalTokens * 0.25) {
        break;
      }
    }

    const finalOutput = turnOutputs[turnOutputs.length - 1] || "";
    const score = scoreTaskOutput(task.id, finalOutput, {
      workspaceDir: wsCopy,
      harborSummary: lastRun?.harborSummary,
    });
    const frag = detectReportConcatenation(finalOutput);
    const metrics = sumThreeAxisMetrics(turnMetrics, { parallelPool: false });
    console.error(`[heldout-eval] ${task.id} C3-iter (${executorSpec.modelId}) done: pass=${score.pass} rubric=${score.rubricScore} tokens=${metrics.rawTotalTokens}`);
    return {
      arm: localModel ? "C3-iter-local" : "C3-iter",
      modelId: executorSpec.modelId,
      turnsExecuted: turnMetrics.length,
      status: lastRun?.status ?? "failed",
      metrics,
      score,
      concatenationDetected: frag.concatenationDetected,
      runView: sanitizeRunView(lastRun),
    };
  } finally {
    if (sharedSessionId) {
      await client.deleteSession(sharedSessionId).catch(() => undefined);
    }
    if (projectCreated) {
      await client.deleteProject(wsCopy).catch(() => undefined);
    }
    removeHeldoutDirSafe(wsCopy);
  }
}

export async function runTreatment(client, task, baseMat) {
  console.error(`[heldout-eval] ${task.id} T-ancilla (lead=${task.treatmentTeam.orchestrator.modelId}, execs=[${task.treatmentTeam.executors.map((e) => e.modelId).join(",")}], budget=${task.budget.maxTotalTokens})...`);
  const wsCopy = cloneWorkspaceCopy(baseMat.workspaceDir, `heldout-treat-${task.id}-`);
  try {
    const config = {
      orchestrator: task.treatmentTeam.orchestrator,
      executors: task.treatmentTeam.executors,
      strategy: task.strategy,
      executionRegime: "coordinated-team",
      verificationPolicy: task.verificationPolicy,
      workspaceAccess: task.workspaceAccess,
      harborPolicy: task.harborPolicy,
      ...(task.harborTestCommand ? { harborTestCommand: task.harborTestCommand } : {}),
      warmMicroLoopMaxTurns: task.warmMicroLoopMaxTurns,
      maxWaves: task.maxWaves ?? 3,
      maxParallel: 3,
      maxTotalTokens: task.budget.maxTotalTokens,
      executorTimeoutMs: Math.max(task.executorTimeoutMs ?? 240_000, 360_000),
      orchestratorTimeoutMs: 180_000,
    };
    const { run, elapsedMs } = await executeApiRun(client, {
      commandId: `heldout-${task.id}-treatment-${Date.now()}`,
      workspaceDir: wsCopy,
      prompt: task.prompt,
      config,
      waitTimeoutMs: Math.max(1_800_000, (task.executorTimeoutMs ?? 240_000) * 3 + 300_000),
    });

    const finalText = run.synthesis || "";
    const score = scoreTaskOutput(task.id, finalText, {
      workspaceDir: wsCopy,
      harborSummary: run.harborSummary,
    });
    const callsigns = (run.blueprint?.executors ?? []).map((e) => e.callsign);
    const frag = detectReportConcatenation(finalText, {
      callsigns,
      synthesisCoherence: run.synthesisCoherence,
    });

    // Evaluate Wave-1 independent outputs individually for strict causal emergence check
    const wave1Artifacts = (run.blackboard ?? []).filter((a) => a.wave === 1 && a.verifiedArtifactId === null);
    const wave1Results = wave1Artifacts.map((art) => ({
      artifactId: art.artifactId,
      modelId: art.modelId,
      callsign: art.callsign,
      mode: art.mode,
      score:
        task.workspaceAccess === "workspace-write"
          ? {
              // For coding tasks, score Wave-1 artifact's Harbor result if it edited code, or check if Wave-1 artifact alone fixed BOTH bugs in content/harbor
              pass:
                art.harbor?.status === "passed" && score.pass === 1 && run.waves.every((w) => w.kind !== "refine" && w.kind !== "verify")
                  ? 1
                  : scoreWave1CodingPatch(task.id, art, run),
              matchedInvariants: [],
              missedInvariants: [],
            }
          : scoreTaskOutput(task.id, art.content || "", {}),
      summary: art.summary,
      keyFindings: art.keyFindings ?? [],
      unsharedEvidence: art.unsharedEvidence ?? [],
      harbor: art.harbor ?? null,
    }));

    const emergence = evaluateCausalEmergence({
      taskId: task.id,
      treatmentScore: score,
      wave1Results,
    });

    return {
      arm: "T-ancilla",
      leadModel: task.treatmentTeam.orchestrator.modelId,
      executorModels: task.treatmentTeam.executors.map((e) => e.modelId),
      status: run.status,
      metrics: extractThreeAxisMetrics(run, elapsedMs),
      score,
      concatenationDetected: frag.concatenationDetected,
      fragmentationRiskScore: run.synthesisCoherence?.fragmentationRiskScore ?? frag.fragmentationRiskScore,
      engineUnsharedEvidenceRecall: run.synthesisCoherence?.unsharedEvidenceRecall ?? null,
      wave1Results,
      emergence,
      runView: sanitizeRunView(run),
    };
  } finally {
    removeHeldoutDirSafe(wsCopy);
  }
}

function scoreWave1CodingPatch(taskId, art, run) {
  // Check whether Wave-1 artifact text/harbor alone addressed both required bugs (conservative check: if Wave 2+ refine/verify changed the code or caught missing edge case, Wave 1 failed)
  if (art.mode !== "workspace-write") return 0;
  const text = `${art.summary || ""}\n${art.content || ""}`;
  if (taskId === "H-B1") {
    const mentionsBoundary = /<=|>/.test(text) && /expiresAt/i.test(text);
    const mentionsEpoch = /epoch|keySeq|sequence/i.test(text);
    const hadLaterFix = (run.waves ?? []).some((w) => w.wave > 1 && (w.kind === "refine" || w.kind === "repair"));
    return mentionsBoundary && mentionsEpoch && !hadLaterFix ? 1 : 0;
  }
  if (taskId === "H-B2") {
    const mentionsClamp = /Math\.max|delta\s*<=?\s*0|negative/i.test(text);
    const mentionsMerge = /<=|adjacent/i.test(text) && /immutab|copy|slice|map/i.test(text);
    const hadLaterFix = (run.waves ?? []).some((w) => w.wave > 1 && (w.kind === "refine" || w.kind === "repair"));
    return mentionsClamp && mentionsMerge && !hadLaterFix ? 1 : 0;
  }
  if (taskId === "H-A3") {
    const hasVisualThresholds = /\b18\b/.test(text) && /39\.5/.test(text) && /\b42\b/.test(text);
    const hasPgx = /0\.525|phenoconver|omeprazole/i.test(text);
    const hasHysteresisAndStale = /hysteresis|cooldown|lastTsSec|stale/i.test(text);
    const hadLaterFix = (run.waves ?? []).some((w) => w.wave > 1 && (w.kind === "refine" || w.kind === "repair"));
    return hasVisualThresholds && hasPgx && hasHysteresisAndStale && !hadLaterFix ? 1 : 0;
  }
  if (taskId === "H-B3") {
    const hasClockZero = /missing.*0|zero|undefined.*0|\?\?\s*0/i.test(text);
    const hasBatchAtomic = /atomic|rollback|scratch|all-or-nothing/i.test(text);
    const hasDeleteWins = /delete.*beat|tombstone|delete-wins/i.test(text);
    const hadLaterFix = (run.waves ?? []).some((w) => w.wave > 1 && (w.kind === "refine" || w.kind === "repair"));
    return hasClockZero && hasBatchAtomic && hasDeleteWins && !hadLaterFix ? 1 : 0;
  }
  if (taskId === "H-D2") {
    const hasThresholds = /\b20\b/.test(text) && /1\.3/.test(text);
    const hasZosyn = /zosyn|piperacillin/i.test(text);
    const hasRangeErr = /RangeError|negative|invalid/i.test(text);
    const hadLaterFix = (run.waves ?? []).some((w) => w.wave > 1 && (w.kind === "refine" || w.kind === "repair"));
    return hasThresholds && hasZosyn && hasRangeErr && !hadLaterFix ? 1 : 0;
  }
  if (taskId === "H-X1") {
    const hasPngCaps = /\b3\b/.test(text) && /\b45\b/.test(text);
    const hasConcurrency = /stale-epoch/i.test(text) && /fifo|seq\s*</i.test(text);
    const laterModifiedCode = (run.blackboard ?? []).some(
      (a) => a.wave > 1 && Array.isArray(a.filesModified) && a.filesModified.some((f) => f.includes("schedulerQueue")),
    );
    const hadLaterFix = (run.waves ?? []).some((w) => w.wave > 1 && (w.kind === "refine" || w.kind === "repair"));
    return hasPngCaps && hasConcurrency && !laterModifiedCode && !hadLaterFix ? 1 : 0;
  }
  return 0;
}
