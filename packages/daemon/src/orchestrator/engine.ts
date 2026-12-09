import { addUsage, ZERO_USAGE } from "../research/types.js";
import { buildBlackboardArtifact, isPureVisualUpscaler, parseWaveDecision, stripThinkBlocks } from "./parse.js";
import { buildExecutorTaskPrompt, buildOrchestratorWavePrompt, buildSynthesisPrompt, WAVE_RETRY_NUDGE } from "./prompts.js";
import type {
  CompiledExecutorSpec,
  OrchestratorArtifact,
  OrchestratorDispatchRecord,
  OrchestratorEngineDeps,
  OrchestratorEngineInput,
  OrchestratorEngineOutcome,
  OrchestratorRunView,
  OrchestratorWaveDecision,
  OrchestratorWaveRecord,
  PlannedDispatch,
} from "./types.js";

function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

function cloneView(view: OrchestratorRunView): OrchestratorRunView {
  return JSON.parse(JSON.stringify(view)) as OrchestratorRunView;
}

/** Simple async mutex to serialize workspace-write dispatches without blocking read-only peers. */
class AsyncMutex {
  private chain: Promise<void> = Promise.resolve();

  async run<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
    if (signal.aborted) {
      throw new Error("Run cancelled while waiting for workspace write lock.");
    }
    let release!: () => void;
    const prev = this.chain;
    this.chain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    if (signal.aborted) {
      release();
      throw new Error("Run cancelled while acquiring workspace write lock.");
    }
    try {
      return await task();
    } finally {
      release();
    }
  }
}

/** Runs async jobs with a bounded concurrency limit. */
async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  const cap = Math.max(1, Math.min(limit, items.length || 1));
  let cursor = 0;
  const workers = Array.from({ length: cap }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
}

function buildFallbackWave1Dispatches(
  objective: string,
  executors: readonly CompiledExecutorSpec[],
  maxParallel: number,
): OrchestratorWaveDecision {
  const nonUpscalers = executors.filter((e) => !isPureVisualUpscaler(e));
  const pool = nonUpscalers.length > 0 ? nonUpscalers : executors;
  const nonTool = pool.filter((e) => !e.profile.supportsTools && e.executionMode !== "visual");
  const primaryPool = pool.filter((e) => e.profile.supportsTools || e.executionMode === "visual");
  const chosen = (primaryPool.length > 0 ? primaryPool : nonTool).slice(0, Math.max(1, maxParallel));

  const dispatches: PlannedDispatch[] = chosen.map((ex) => ({
    agentKey: ex.agentKey,
    taskTitle: `${ex.role}`,
    instructions:
      ex.executionMode === "visual"
        ? objective
        : `Apply your strengths as ${ex.role} (${ex.displayLabel}) to analyze and address the user's mission:\n\n${objective}`,
    mode: ex.executionMode,
    dependsOnArtifacts: [],
    verifyArtifactId: null,
    expectedOutput: "Clear, verified findings and concrete deliverables tailored to your specialty.",
  }));

  return {
    thought: "Initiating complementary parallel execution across selected agents using their compiled capability profiles.",
    action: "dispatch",
    waveGoal: "Parallel Specialist Execution",
    dispatches,
    synthesisGuidance: null,
  };
}

function buildAutoVerificationDecision(
  blackboard: readonly OrchestratorArtifact[],
  executors: readonly CompiledExecutorSpec[],
  opts: {
    onlyCertaintyUncertain?: boolean;
    attemptedVerifyArtifactIds?: ReadonlySet<string>;
    maxDispatches?: number;
  } = {},
): OrchestratorWaveDecision | null {
  const verifiedIds = new Set(
    blackboard.map((a) => a.verifiedArtifactId).filter((id): id is string => Boolean(id)),
  );
  const attempted = opts.attemptedVerifyArtifactIds;
  const candidates = blackboard.filter(
    (a) =>
      a.mode !== "visual" &&
      a.verdict === null &&
      !verifiedIds.has(a.artifactId) &&
      !(attempted?.has(a.artifactId)),
  );
  if (candidates.length === 0) return null;

  const pickVerifier = (
    target: OrchestratorArtifact,
    allowSameModelFallback: boolean,
    usedVerifierKeys: ReadonlySet<string>,
  ): CompiledExecutorSpec | null => {
    const targetExec = executors.find((e) => e.agentKey === target.agentKey);
    const targetFamily = targetExec?.profile.family ?? null;
    const pool = executors.filter((e) => {
      if (e.agentKey === target.agentKey || e.executionMode === "visual") return false;
      if (!allowSameModelFallback && e.modelId === target.modelId) return false;
      return true;
    });
    if (pool.length === 0) return null;
    const ranked = [...pool].sort((a, b) => {
      const aCrossFam = targetFamily === null || a.profile.family !== targetFamily ? 0 : 1;
      const bCrossFam = targetFamily === null || b.profile.family !== targetFamily ? 0 : 1;
      if (aCrossFam !== bCrossFam) return aCrossFam - bCrossFam;
      const aUnused = usedVerifierKeys.has(a.agentKey) ? 1 : 0;
      const bUnused = usedVerifierKeys.has(b.agentKey) ? 1 : 0;
      if (aUnused !== bUnused) return aUnused - bUnused;
      const aVer = a.profile.domains.includes("verification") ? 0 : 1;
      const bVer = b.profile.domains.includes("verification") ? 0 : 1;
      if (aVer !== bVer) return aVer - bVer;
      const aTier = a.profile.tier === "frontier" ? 0 : a.profile.tier === "balanced" ? 1 : 2;
      const bTier = b.profile.tier === "frontier" ? 0 : b.profile.tier === "balanced" ? 1 : 2;
      if (aTier !== bTier) return aTier - bTier;
      const aTools = a.profile.supportsTools && a.executionMode !== "pure-inference" ? 0 : 1;
      const bTools = b.profile.supportsTools && b.executionMode !== "pure-inference" ? 0 : 1;
      return aTools - bTools;
    });
    return ranked[0] ?? null;
  };

  // Prioritize unverified artifacts flagged by native token logprobs certainty gating (highest entropy first).
  const uncertainCandidates = candidates
    .filter((a) => a.certainty?.shouldVerify === true)
    .sort((a, b) => (b.certainty?.meanEntropyNats ?? 0) - (a.certainty?.meanEntropyNats ?? 0));

  const maxDispatches = Math.max(1, opts.maxDispatches ?? 4);
  const selectedPairs: Array<{ target: OrchestratorArtifact; verifier: CompiledExecutorSpec }> = [];
  const usedVerifierKeys = new Set<string>();

  for (const cand of uncertainCandidates) {
    if (selectedPairs.length >= maxDispatches) break;
    const chosen = pickVerifier(cand, !opts.onlyCertaintyUncertain, usedVerifierKeys);
    if (chosen) {
      selectedPairs.push({ target: cand, verifier: chosen });
      usedVerifierKeys.add(chosen.agentKey);
    }
  }

  if (selectedPairs.length === 0 && !opts.onlyCertaintyUncertain) {
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const cand = candidates[i]!;
      const chosen = pickVerifier(cand, true, usedVerifierKeys);
      if (chosen) {
        selectedPairs.push({ target: cand, verifier: chosen });
        break;
      }
    }
  }

  if (selectedPairs.length === 0) return null;

  const primary = selectedPairs[0]!;
  const isCertaintyGated = selectedPairs.some((p) => p.target.certainty?.shouldVerify === true);
  const dispatches: PlannedDispatch[] = selectedPairs.map(({ target, verifier }) => {
    const targetCertaintyGated = target.certainty?.shouldVerify === true;
    const certaintyDetail =
      targetCertaintyGated && target.certainty
        ? target.certainty.reasons.length > 0
          ? target.certainty.reasons.join("; ")
          : `mean entropy ${target.certainty.meanEntropyNats.toFixed(2)} nats`
        : null;
    const verifyMode =
      verifier.profile.supportsTools && verifier.executionMode !== "pure-inference" ? "read-only" : "pure-inference";
    return {
      agentKey: verifier.agentKey,
      taskTitle: `Verify ${target.artifactId} (${target.callsign})`,
      instructions: targetCertaintyGated
        ? `Independently audit Artifact ${target.artifactId} produced by ${target.callsign}. Native token-level certainty gating flagged elevated uncertainty (${certaintyDetail}). Verify every key claim, inspect edge cases or files if tools are available, and report any flaws, contradictions, or missing checks.`
        : `Independently audit Artifact ${target.artifactId} produced by ${target.callsign}. Verify key claims, inspect edge cases or files if tools are available, and report any flaws, contradictions, or missing checks.`,
      mode: verifyMode,
      dependsOnArtifacts: [target.artifactId],
      verifyArtifactId: target.artifactId,
      expectedOutput: "Explicit verdict (verified / issues-found / contradicted) with concrete evidence.",
    };
  });

  const targetIdsLabel = selectedPairs.map((p) => p.target.artifactId).join(", ");
  const primaryCertaintyDetail =
    primary.target.certainty?.shouldVerify === true && primary.target.certainty
      ? primary.target.certainty.reasons.length > 0
        ? primary.target.certainty.reasons.join("; ")
        : `mean entropy ${primary.target.certainty.meanEntropyNats.toFixed(2)} nats`
      : null;

  return {
    thought: isCertaintyGated
      ? selectedPairs.length === 1
        ? `Native token logprobs flagged elevated uncertainty on ${primary.target.artifactId} from ${primary.target.callsign} (${primaryCertaintyDetail}); dispatching certainty-gated cross-family verification via ${primary.verifier.callsign} (${primary.verifier.displayLabel}).`
        : `Native token logprobs flagged elevated uncertainty on ${selectedPairs.length} artifacts (${targetIdsLabel}); dispatching parallel certainty-gated cross-family verification.`
      : `Dispatching independent cross-model verification via ${primary.verifier.callsign} (${primary.verifier.displayLabel}) to audit ${primary.target.artifactId} from ${primary.target.callsign}.`,
    action: "verify",
    waveGoal: isCertaintyGated
      ? `Certainty-Gated Cross-Model Audit of ${targetIdsLabel}`
      : `Cross-Model Verification of ${targetIdsLabel}`,
    dispatches,
    synthesisGuidance: null,
  };
}

function buildFallbackSynthesisFromBlackboard(
  objective: string,
  blackboard: readonly OrchestratorArtifact[],
  reason: string,
): string {
  const lines: string[] = [
    `> *Synthesized directly from completed team Blackboard artifacts (${reason}).*`,
    ``,
    `## Summary for: ${objective.slice(0, 140)}`,
  ];
  for (const art of blackboard) {
    lines.push(``);
    lines.push(`### ${art.artifactId} · ${art.callsign} (${art.displayLabel} — ${art.role})`);
    lines.push(art.content.trim());
  }
  return lines.join("\n");
}

function computeTriggeredSynergies(view: OrchestratorRunView): string[] {
  const tags: string[] = [];
  const contributingExecKeys = new Set(view.blackboard.map((a) => a.agentKey));
  const contributingFamilies = new Set<string>([view.blueprint.orchestrator.profile.family]);
  for (const art of view.blackboard) {
    const ex = view.blueprint.executors.find((e) => e.agentKey === art.agentKey);
    if (ex && ex.profile.tier !== "visual") {
      contributingFamilies.add(ex.profile.family);
    }
  }
  if (contributingFamilies.size >= 2 && view.blackboard.length > 0) {
    tags.push(`Cross-Family Collaboration (${contributingFamilies.size} families)`);
  }
  if (view.blackboard.some((a) => a.verifiedArtifactId !== null)) {
    tags.push("Adversarial Cross-Verification");
  }
  const uncertainById = new Map<string, OrchestratorArtifact>(
    view.blackboard.filter((a) => a.certainty?.shouldVerify === true).map((a) => [a.artifactId, a]),
  );
  if (
    uncertainById.size > 0 &&
    view.blackboard.some((a) => {
      if (a.verifiedArtifactId === null) return false;
      const target = uncertainById.get(a.verifiedArtifactId);
      if (!target) return false;
      return a.agentKey !== target.agentKey && a.modelId !== target.modelId;
    })
  ) {
    tags.push("Certainty-Gated Cross-Model Audit");
  }
  const chainedCount = view.waves.reduce(
    (sum, w) => sum + w.dispatches.filter((d) => d.dependsOnArtifacts.length > 0 && d.status === "completed").length,
    0,
  );
  if (chainedCount > 0) {
    tags.push(`Blackboard Handoffs (${chainedCount})`);
  }
  const hasPureSpecialist = view.blackboard.some((a) => a.mode === "pure-inference");
  const hasToolAgent = view.blackboard.some((a) => a.mode === "read-only" || a.mode === "workspace-write");
  if (hasPureSpecialist && hasToolAgent) {
    tags.push("Tool-Bridged Specialist Amplification");
  }
  if (view.blackboard.some((a) => a.mediaMarkdown.length > 0 || a.mode === "visual")) {
    tags.push("Multimodal Visual Synthesis");
  }
  if (view.blueprint.gpuSchedule.localBatchingActive && contributingExecKeys.size >= 2) {
    tags.push("VRAM-Aware GPU Batching");
  }
  return tags;
}

/**
 * Pure, dependency-injected multi-wave emergent orchestration engine.
 * Coordinates any Orchestrator model over any set of heterogeneous Executor models across
 * providers, with Blackboard artifact chaining, cross-family adversarial verification,
 * workspace write serialization, and VRAM-aware local GPU wave scheduling.
 */
export async function runOrchestratorEngine(
  input: OrchestratorEngineInput,
  deps: OrchestratorEngineDeps,
  signal: AbortSignal,
  hardStopSignal: AbortSignal = signal,
): Promise<OrchestratorEngineOutcome> {
  const { config, blueprint } = input;
  const executorByKey = new Map<string, CompiledExecutorSpec>();
  for (const ex of blueprint.executors) {
    executorByKey.set(ex.agentKey, ex);
  }

  const startedAt = isoAt(deps.now());
  const view: OrchestratorRunView = {
    runId: input.runId,
    sessionId: input.sessionId,
    status: "running",
    phase: "initializing",
    prompt: input.prompt,
    wave: 0,
    maxWaves: config.maxWaves,
    blueprint,
    config,
    waves: [],
    blackboard: [],
    synergiesTriggered: [],
    synthesis: null,
    synthesisPath: null,
    failure: null,
    usage: { ...ZERO_USAGE },
    createdAt: input.createdAt,
    startedAt,
    endedAt: null,
  };

  const emitUpdate = (): void => {
    view.synergiesTriggered = computeTriggeredSynergies(view);
    deps.onUpdate(cloneView(view));
  };

  const checkpoint = async (): Promise<void> => {
    view.synergiesTriggered = computeTriggeredSynergies(view);
    const snap = cloneView(view);
    deps.onUpdate(snap);
    await deps.onCheckpoint(snap);
  };

  if (blueprint.executors.length === 0) {
    view.status = "failed";
    view.phase = "done";
    view.failure = "At least one executor model is required to run Orchestrator Mode.";
    view.endedAt = isoAt(deps.now());
    await checkpoint();
    return { status: "failed", view: cloneView(view), synthesis: null, failure: view.failure };
  }

  const writeMutex = new AsyncMutex();
  const attemptedVerifyArtifactIds = new Set<string>();
  let nextArtifactNumber = 1;
  let nextDispatchNumber = 1;
  let synthesisGuidance: string | null = null;
  let hasVerificationWave = false;
  let partialReason: string | null = null;

  await checkpoint();

  try {
    for (let waveNum = 1; waveNum <= config.maxWaves; waveNum += 1) {
      if (signal.aborted) {
        partialReason = "Run stopped by user.";
        break;
      }

      view.wave = waveNum;
      view.phase = "planning";
      emitUpdate();

      const knownArtifactIds = new Set(view.blackboard.map((a) => a.artifactId));
      const planPrompt = buildOrchestratorWavePrompt({
        blueprint,
        config,
        objective: input.prompt,
        waveNumber: waveNum,
        maxWaves: config.maxWaves,
        waves: view.waves,
        blackboard: view.blackboard,
        workspaceSnapshot: input.workspaceSnapshot,
        threadContext: input.threadContext,
        hasVerified: hasVerificationWave,
      });

      let decision: OrchestratorWaveDecision | null = null;
      let planError: string | null = null;

      try {
        const firstRes = await deps.callOrchestrator({
          kind: "plan",
          prompt: planPrompt,
          orchestrator: blueprint.orchestrator,
          timeoutMs: config.orchestratorTimeoutMs,
          signal,
          expectJsonSchema: true,
        });
        if (firstRes.usage) view.usage = addUsage(view.usage, firstRes.usage);

        const parsedFirst = parseWaveDecision(firstRes.text, {
          executors: blueprint.executors,
          knownArtifactIds,
          workspaceAccess: config.workspaceAccess,
          maxDispatches: config.maxParallel,
        });
        if (parsedFirst.ok) {
          decision = parsedFirst.value;
        } else {
          deps.log?.(`orchestrator: wave ${waveNum} plan parse failed (${parsedFirst.reason}); retrying with nudge.`);
          const retryRes = await deps.callOrchestrator({
            kind: "plan",
            prompt: `${planPrompt}\n\n${WAVE_RETRY_NUDGE}\nRejection reason: ${parsedFirst.reason}`,
            orchestrator: blueprint.orchestrator,
            timeoutMs: config.orchestratorTimeoutMs,
            signal,
            expectJsonSchema: true,
          });
          if (retryRes.usage) view.usage = addUsage(view.usage, retryRes.usage);
          const parsedRetry = parseWaveDecision(retryRes.text, {
            executors: blueprint.executors,
            knownArtifactIds,
            workspaceAccess: config.workspaceAccess,
            maxDispatches: config.maxParallel,
          });
          if (parsedRetry.ok) {
            decision = parsedRetry.value;
          } else {
            planError = parsedRetry.reason;
          }
        }
      } catch (err) {
        if (signal.aborted) {
          partialReason = "Run stopped during wave planning.";
          break;
        }
        planError = err instanceof Error ? err.message : String(err);
        deps.log?.(`orchestrator: wave ${waveNum} planning call error: ${planError}`);
      }

      if (signal.aborted) {
        partialReason = "Run stopped by user.";
        break;
      }

      if (!decision) {
        if (waveNum === 1) {
          deps.log?.(`orchestrator: falling back to complementary Wave 1 fan-out (${planError ?? "invalid plan"}).`);
          decision = buildFallbackWave1Dispatches(input.prompt, blueprint.executors, config.maxParallel);
        } else {
          partialReason = `Wave ${waveNum} planning failed (${planError ?? "invalid JSON"}); proceeding to synthesis.`;
          break;
        }
      }

      // Enforce cross-model verification before synthesizing when:
      // 1. `verificationPolicy === "strict"` and no verification wave has run yet, OR
      // 2. `verificationPolicy !== "off"` and a completed artifact triggered native logprobs
      //    certainty gating (`certainty.shouldVerify === true`) without yet being audited.
      const hasUnauditedUncertainArtifact = view.blackboard.some(
        (a) =>
          a.mode !== "visual" &&
          a.verdict === null &&
          a.certainty?.shouldVerify === true &&
          !attemptedVerifyArtifactIds.has(a.artifactId) &&
          !view.blackboard.some((v) => v.verifiedArtifactId === a.artifactId),
      );
      if (
        decision.action === "synthesize" &&
        config.verificationPolicy !== "off" &&
        view.blackboard.length > 0 &&
        waveNum <= config.maxWaves &&
        ((config.verificationPolicy === "strict" && !hasVerificationWave) || hasUnauditedUncertainArtifact)
      ) {
        const onlyCertaintyUncertain = config.verificationPolicy !== "strict" || hasVerificationWave;
        const autoVerify = buildAutoVerificationDecision(view.blackboard, blueprint.executors, {
          onlyCertaintyUncertain,
          attemptedVerifyArtifactIds,
          maxDispatches: config.maxParallel,
        });
        if (autoVerify) {
          decision = autoVerify;
        }
      }

      if (decision.action === "synthesize") {
        synthesisGuidance = decision.synthesisGuidance;
        if (waveNum === 1 && view.blackboard.length === 0) {
          // Ensure at least one executor contributes when the user explicitly ran Orchestrator Mode.
          decision = buildFallbackWave1Dispatches(input.prompt, blueprint.executors, config.maxParallel);
        } else {
          break;
        }
      }

      const waveKind: "dispatch" | "verify" =
        decision.action === "verify" || decision.dispatches.some((d) => d.verifyArtifactId !== null)
          ? "verify"
          : "dispatch";
      if (waveKind === "verify") hasVerificationWave = true;
      for (const d of decision.dispatches) {
        if (d.verifyArtifactId) attemptedVerifyArtifactIds.add(d.verifyArtifactId);
      }

      const waveRecord: OrchestratorWaveRecord = {
        wave: waveNum,
        kind: waveKind,
        goal: decision.waveGoal,
        orchestratorThought: decision.thought,
        startedAt: isoAt(deps.now()),
        endedAt: null,
        dispatches: decision.dispatches.map((d) => {
          const ex = executorByKey.get(d.agentKey)!;
          const dispatchId = `d${nextDispatchNumber++}`;
          return {
            dispatchId,
            wave: waveNum,
            agentKey: ex.agentKey,
            callsign: ex.callsign,
            modelId: ex.modelId,
            displayLabel: ex.displayLabel,
            providerId: ex.providerId,
            accountId: ex.accountId,
            role: ex.role,
            mode: d.mode,
            taskTitle: d.taskTitle,
            instructions: d.instructions,
            dependsOnArtifacts: [...d.dependsOnArtifacts],
            verifyArtifactId: d.verifyArtifactId,
            expectedOutput: d.expectedOutput,
            status: "queued",
            activity: "Queued",
            preview: null,
            toolCalls: 0,
            startedAt: null,
            endedAt: null,
            durationMs: null,
            usage: null,
            artifactId: null,
            error: null,
          };
        }),
      };

      view.waves.push(waveRecord);
      view.phase = waveKind === "verify" ? "verifying" : "executing";
      await checkpoint();

      const executeSingleDispatch = async (rec: OrchestratorDispatchRecord): Promise<void> => {
        const ex = executorByKey.get(rec.agentKey)!;
        if (signal.aborted) {
          rec.status = "cancelled";
          rec.activity = "Cancelled";
          rec.endedAt = isoAt(deps.now());
          emitUpdate();
          return;
        }

        const runCore = async (): Promise<void> => {
          const t0 = deps.now();
          rec.status = "running";
          rec.startedAt = isoAt(t0);
          rec.activity = rec.mode === "visual" ? "Synthesizing visual media" : "Starting executor";
          emitUpdate();

          const referencedArtifacts = rec.dependsOnArtifacts
            .map((id) => view.blackboard.find((a) => a.artifactId === id))
            .filter((a): a is OrchestratorArtifact => Boolean(a));
          const verifyArtifact = rec.verifyArtifactId
            ? (view.blackboard.find((a) => a.artifactId === rec.verifyArtifactId) ?? null)
            : null;

          const promptText = buildExecutorTaskPrompt({
            executor: ex,
            orchestratorLabel: blueprint.orchestrator.displayLabel,
            topologyName: blueprint.topologyName,
            mode: rec.mode,
            objective: input.prompt,
            taskTitle: rec.taskTitle,
            instructions: rec.instructions,
            expectedOutput: rec.expectedOutput,
            referencedArtifacts,
            verifyArtifact,
            isVisual: rec.mode === "visual",
          });

          try {
            const inputMedia = referencedArtifacts.flatMap((a) => a.mediaMarkdown);
            const result = await deps.runExecutor({
              runId: input.runId,
              wave: waveNum,
              dispatchId: rec.dispatchId,
              executor: ex,
              mode: rec.mode,
              workspaceAccess: config.workspaceAccess,
              taskTitle: rec.taskTitle,
              prompt: promptText,
              rawInstructions: rec.instructions,
              ...(inputMedia.length > 0 ? { inputMedia } : {}),
              timeoutMs: config.executorTimeoutMs,
              signal,
              onProgress: (upd) => {
                if (rec.status !== "running") return;
                if (upd.activity !== undefined) rec.activity = upd.activity;
                if (upd.preview !== undefined) rec.preview = upd.preview;
                if (upd.toolCalls !== undefined) rec.toolCalls = upd.toolCalls;
                emitUpdate();
              },
            });

            const t1 = deps.now();
            rec.endedAt = isoAt(t1);
            rec.durationMs = Math.max(0, t1 - t0);
            rec.toolCalls = result.toolCalls;
            if (result.usage) {
              rec.usage = result.usage;
              view.usage = addUsage(view.usage, result.usage);
            }

            if (result.status === "completed" && result.text.trim()) {
              const artifactId = `A${nextArtifactNumber++}`;
              const artifact = buildBlackboardArtifact({
                artifactId,
                wave: waveNum,
                dispatchId: rec.dispatchId,
                executor: ex,
                mode: rec.mode,
                taskTitle: rec.taskTitle,
                rawText: result.text,
                verifyArtifactId: rec.verifyArtifactId,
                extraMediaMarkdown: result.mediaMarkdown,
                extraFilesModified: result.filesModified,
                certainty: result.certainty ?? null,
                createdAt: rec.endedAt,
              });
              view.blackboard.push(artifact);
              rec.artifactId = artifactId;
              rec.status = "completed";
              rec.activity = artifact.verdict
                ? `Verdict: ${artifact.verdict}`
                : artifact.certainty?.shouldVerify
                  ? "Completed (low token certainty)"
                  : "Completed";
              rec.preview = artifact.summary;
            } else {
              rec.status = result.status === "completed" ? "failed" : result.status;
              rec.error = result.error ?? (result.status === "completed" ? "Executor returned an empty response." : `Executor ${result.status}.`);
              rec.activity = rec.status === "cancelled" ? "Cancelled" : "Failed";
            }
          } catch (err) {
            const t1 = deps.now();
            rec.endedAt = isoAt(t1);
            rec.durationMs = Math.max(0, t1 - t0);
            rec.status = signal.aborted ? "cancelled" : "failed";
            rec.error = err instanceof Error ? err.message : String(err);
            rec.activity = rec.status === "cancelled" ? "Cancelled" : "Failed";
          }
          emitUpdate();
        };

        if (rec.mode === "workspace-write") {
          rec.activity = "Waiting for workspace write slot";
          emitUpdate();
          try {
            await writeMutex.run(signal, runCore);
          } catch (err) {
            rec.status = signal.aborted ? "cancelled" : "failed";
            rec.activity = signal.aborted ? "Cancelled" : "Failed";
            rec.error = err instanceof Error ? err.message : String(err);
            rec.endedAt = isoAt(deps.now());
            emitUpdate();
          }
        } else {
          await runCore();
        }
      };

      // Schedule wave dispatches with VRAM-aware local weight batching + full cloud parallelism.
      if (blueprint.gpuSchedule.localBatchingActive) {
        const cloudLane: OrchestratorDispatchRecord[] = [];
        const localGroups = new Map<string, OrchestratorDispatchRecord[]>();
        for (const rec of waveRecord.dispatches) {
          const ex = executorByKey.get(rec.agentKey)!;
          if (ex.gpuGroupKey) {
            const bucket = localGroups.get(ex.gpuGroupKey) ?? [];
            bucket.push(rec);
            localGroups.set(ex.gpuGroupKey, bucket);
          } else {
            cloudLane.push(rec);
          }
        }

        const runCloud = runWithConcurrency(cloudLane, config.maxParallel, executeSingleDispatch);
        const runLocalSequenced = (async () => {
          for (const groupRecs of localGroups.values()) {
            if (signal.aborted) {
              const nowIsoStr = isoAt(deps.now());
              for (const rec of groupRecs) {
                if (rec.status === "queued") {
                  rec.status = "cancelled";
                  rec.activity = "Cancelled";
                  rec.endedAt = nowIsoStr;
                }
              }
              emitUpdate();
              continue;
            }
            await runWithConcurrency(groupRecs, config.maxParallel, executeSingleDispatch);
          }
        })();
        await Promise.all([runCloud, runLocalSequenced]);
      } else {
        await runWithConcurrency(waveRecord.dispatches, config.maxParallel, executeSingleDispatch);
      }

      waveRecord.endedAt = isoAt(deps.now());
      await checkpoint();

      if (config.strategy === "fast-delegate") {
        break;
      }
    }

    // Handle cancellation before synthesis.
    if (signal.aborted && (!input.stopWritesSynthesis || view.blackboard.length === 0)) {
      view.status = "cancelled";
      view.phase = "done";
      view.failure = "Orchestration stopped by user.";
      view.endedAt = isoAt(deps.now());
      await checkpoint();
      return { status: "cancelled", view: cloneView(view), synthesis: null, failure: view.failure };
    }

    if (view.blackboard.length === 0) {
      const firstError =
        view.waves
          .flatMap((w) => w.dispatches)
          .find((d) => d.error)?.error ?? "No executor produced a completed artifact.";
      view.status = "failed";
      view.phase = "done";
      view.failure = firstError;
      view.endedAt = isoAt(deps.now());
      await checkpoint();
      return { status: "failed", view: cloneView(view), synthesis: null, failure: view.failure };
    }

    // Final Emergent Synthesis Phase.
    view.phase = "synthesizing";
    await checkpoint();

    const synthesisPrompt = buildSynthesisPrompt({
      blueprint,
      objective: input.prompt,
      waves: view.waves,
      blackboard: view.blackboard,
      synthesisGuidance,
      partialReason,
    });

    let finalSynthesis: string | null = null;
    try {
      const synthRes = await deps.callOrchestrator({
        kind: "synthesize",
        prompt: synthesisPrompt,
        orchestrator: blueprint.orchestrator,
        timeoutMs: config.orchestratorTimeoutMs,
        signal: hardStopSignal,
        expectJsonSchema: false,
      });
      if (synthRes.usage) view.usage = addUsage(view.usage, synthRes.usage);
      const cleaned = stripThinkBlocks(synthRes.text);
      finalSynthesis = cleaned || synthRes.text.trim() || null;
    } catch (err) {
      if (hardStopSignal.aborted && !input.stopWritesSynthesis) {
        view.status = "cancelled";
        view.phase = "done";
        view.failure = "Orchestration stopped by user.";
        view.endedAt = isoAt(deps.now());
        await checkpoint();
        return { status: "cancelled", view: cloneView(view), synthesis: null, failure: view.failure };
      }
      const msg = err instanceof Error ? err.message : String(err);
      deps.log?.(`orchestrator: synthesis call failed (${msg}); building Blackboard fallback synthesis.`);
      if (!partialReason) partialReason = `Orchestrator synthesis fallback: ${msg}`;
    }

    if (hardStopSignal.aborted && !input.stopWritesSynthesis) {
      view.status = "cancelled";
      view.phase = "done";
      view.failure = "Orchestration stopped by user.";
      view.endedAt = isoAt(deps.now());
      await checkpoint();
      return { status: "cancelled", view: cloneView(view), synthesis: null, failure: view.failure };
    }

    if (!finalSynthesis) {
      finalSynthesis = buildFallbackSynthesisFromBlackboard(
        input.prompt,
        view.blackboard,
        partialReason ?? "synthesis returned empty output",
      );
    }

    const hadFailures = view.waves.some((w) => w.dispatches.some((d) => d.status === "failed" || d.status === "timed_out"));
    const finalStatus: "completed" | "partial" = partialReason || hadFailures ? "partial" : "completed";
    view.synthesis = finalSynthesis;
    view.status = finalStatus;
    view.phase = "done";
    view.failure = partialReason;
    view.endedAt = isoAt(deps.now());
    await checkpoint();

    return {
      status: finalStatus,
      view: cloneView(view),
      synthesis: finalSynthesis,
      failure: partialReason,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    view.status = signal.aborted ? "cancelled" : "failed";
    view.phase = "done";
    view.failure = message;
    view.endedAt = isoAt(deps.now());
    await checkpoint();
    return {
      status: view.status,
      view: cloneView(view),
      synthesis: view.synthesis,
      failure: message,
    };
  }
}
