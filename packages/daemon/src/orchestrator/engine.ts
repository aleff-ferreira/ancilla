import { addUsage, ZERO_USAGE } from "../research/types.js";
import { classifyProviderIsolationProfile } from "../providers/types.js";
import {
  LyapunovProgressGuard,
  computeCompetencePosterior,
  createBudgetLedger,
  evaluateVerificationVoC,
  inferCalibrationDomain,
  makeCalibrationKey,
  recordBudgetUsage,
} from "./calibration.js";
import {
  ORCHESTRATOR_VERDICT_JSON_SCHEMA,
  buildBlackboardArtifact,
  buildOrchestratorWaveJsonSchema,
  isIndependentVerification,
  isPureVisualUpscaler,
  parseWaveDecision,
  stripThinkBlocks,
} from "./parse.js";
import { buildExecutorTaskPrompt, buildOrchestratorWavePrompt, buildSynthesisPrompt, WAVE_RETRY_NUDGE } from "./prompts.js";
import {
  AdaptiveVoIHedgeController,
  OrchestratorTruthMaintenanceGraph,
  computeActionFingerprint,
  computeSemanticDigest,
  isArtifactActive,
  isArtifactDirty,
  selectExecutionRegime,
  type DispatchLease,
} from "./resilience.js";
import type {
  CandidatePatchBundle,
  HarborVerificationSummary,
  HostIntegritySnapshot,
  TaintTag,
  TxnRunHandle,
  TxnWorktreeLease,
} from "./txnTypes.js";
import type {
  CompiledExecutorSpec,
  ExecutorMode,
  OrchestratorArtifact,
  OrchestratorChangeEvent,
  OrchestratorConvergenceMetrics,
  OrchestratorCostCategory,
  OrchestratorDispatchRecord,
  OrchestratorEngineDeps,
  OrchestratorEngineInput,
  OrchestratorEngineOutcome,
  OrchestratorHypothesis,
  OrchestratorMissionItem,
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

/** Counting semaphore for bounding concurrency while remaining immediately abortable. */
class AsyncSemaphore {
  private available: number;
  private readonly queue: Array<() => void> = [];

  constructor(limit: number) {
    this.available = Math.max(1, Math.trunc(limit));
  }

  async run<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
    if (signal.aborted) {
      throw new Error("Run cancelled while waiting for execution slot.");
    }
    if (this.available <= 0) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = this.queue.indexOf(onGrant);
          if (idx >= 0) this.queue.splice(idx, 1);
          reject(new Error("Run cancelled while waiting for execution slot."));
        };
        const onGrant = () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        this.queue.push(onGrant);
      });
    } else {
      this.available -= 1;
    }
    if (signal.aborted) {
      this.release();
      throw new Error("Run cancelled while acquiring execution slot.");
    }
    try {
      return await task();
    } finally {
      this.release();
    }
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) {
      next();
    } else {
      this.available += 1;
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

const ORTHOGONAL_FALLBACK_LENSES: ReadonlyArray<{ title: string; perspective: string; directive: string }> = [
  {
    title: "Primary Empirical Investigation",
    perspective: "Empirical Investigator",
    directive:
      "Conduct a thorough, direct primary investigation of the workspace/inputs relevant to the user's mission. Cite exact paths, concrete observations, counts, and verified facts.",
  },
  {
    title: "Completeness & Adversarial Audit",
    perspective: "Adversarial Completeness Auditor",
    directive:
      "Approach the mission from an independent, skeptical completeness lens: enumerate every relevant subdirectory/edge case, check what a superficial first pass would miss, and surface counterexamples or hidden gaps.",
  },
  {
    title: "Structural & First-Principles Analysis",
    perspective: "First-Principles Architect",
    directive:
      "Analyze systemic structure, invariants, cross-cutting constraints, and alternative explanations from first principles.",
  },
  {
    title: "Verification & Synthesis Preparation",
    perspective: "Empirical Verifier",
    directive:
      "Cross-check critical assumptions, verify data integrity, and produce falsifiable acceptance criteria.",
  },
];

/**
 * Minimum executor timeout floor for self-hosted (local or tailnet) multimodal vision+tool executors.
 * Kept comfortably above the 420s local multimodal single-request timeout in voice/brain.ts so
 * multi-turn image inspection (e.g. MedGemma inspecting CT/MRI slices via read_image) is not killed mid-request.
 */
export const LOCAL_MULTIMODAL_EXECUTOR_TIMEOUT_FLOOR_MS = 10 * 60_000;

function getEligibleParticipationExecutors(
  executors: readonly CompiledExecutorSpec[],
  blackboard: readonly OrchestratorArtifact[],
): CompiledExecutorSpec[] {
  const hasVisualMediaYet = blackboard.some((a) => isArtifactActive(a) && a.mediaMarkdown.length > 0);
  return executors.filter((e) => !isPureVisualUpscaler(e) || hasVisualMediaYet);
}

function getUnavailableExecutorKeys(
  waves: readonly OrchestratorWaveRecord[],
  blackboard: readonly OrchestratorArtifact[],
  minWaveExclusive = 0,
): Set<string> {
  const activeAgentKeys = new Set(blackboard.filter((a) => isArtifactActive(a)).map((a) => a.agentKey));
  const unavailable = new Set<string>();
  for (const w of waves) {
    if (w.wave <= minWaveExclusive) continue;
    for (const d of w.dispatches) {
      if ((d.status === "failed" || d.status === "timed_out") && !activeAgentKeys.has(d.agentKey)) {
        unavailable.add(d.agentKey);
      }
    }
  }
  return unavailable;
}

function getUnutilizedSelectedExecutors(params: {
  executors: readonly CompiledExecutorSpec[];
  blackboard: readonly OrchestratorArtifact[];
  waves?: readonly OrchestratorWaveRecord[];
  excludeAttemptedKeys?: ReadonlySet<string>;
  excludeFailed?: boolean;
  minWaveExclusive?: number;
}): CompiledExecutorSpec[] {
  const activeAgentKeys = new Set(
    params.blackboard.filter((a) => isArtifactActive(a)).map((a) => a.agentKey),
  );
  const failedKeys =
    params.excludeFailed && params.waves
      ? getUnavailableExecutorKeys(params.waves, params.blackboard, params.minWaveExclusive ?? 0)
      : new Set<string>();
  const eligible = getEligibleParticipationExecutors(params.executors, params.blackboard);
  return eligible.filter(
    (e) =>
      !activeAgentKeys.has(e.agentKey) &&
      !(params.excludeAttemptedKeys?.has(e.agentKey)) &&
      !failedKeys.has(e.agentKey),
  );
}

function buildFallbackWave1Dispatches(
  objective: string,
  executors: readonly CompiledExecutorSpec[],
  maxDispatches: number,
): OrchestratorWaveDecision {
  const nonUpscalers = executors.filter((e) => !isPureVisualUpscaler(e));
  const pool = nonUpscalers.length > 0 ? nonUpscalers : executors;
  const nonTool = pool.filter((e) => !e.profile.supportsTools && e.executionMode !== "visual");
  const primaryPool = pool.filter((e) => e.profile.supportsTools || e.executionMode === "visual");
  const chosen = [...primaryPool, ...nonTool].slice(0, Math.max(1, maxDispatches));

  const dispatches: PlannedDispatch[] = chosen.map((ex, idx) => {
    const lens = ORTHOGONAL_FALLBACK_LENSES[idx % ORTHOGONAL_FALLBACK_LENSES.length]!;
    const isNonToolSpecialist = !ex.profile.supportsTools && ex.executionMode !== "visual";
    const mode: ExecutorMode = isNonToolSpecialist ? "pure-inference" : ex.executionMode;
    return {
      agentKey: ex.agentKey,
      taskTitle: chosen.length > 1 && ex.executionMode !== "visual" ? `${ex.role} — ${lens.title}` : `${ex.role}`,
      instructions:
        ex.executionMode === "visual"
          ? objective
          : isNonToolSpecialist
            ? [
                `Apply your specialist domain expertise as ${ex.role} (${ex.displayLabel}) under the orthogonal lens **${lens.perspective}**:`,
                lens.directive,
                `Operate in self-contained pure-inference mode (do NOT invoke tools); derive independent domain insights, hypotheses, and critical checks directly from the mission below.`,
                ``,
                `Mission:`,
                objective,
              ].join("\n")
            : [
                `Apply your strengths as ${ex.role} (${ex.displayLabel}) under the orthogonal lens **${lens.perspective}**:`,
                lens.directive,
                ``,
                `Mission:`,
                objective,
              ].join("\n"),
      mode,
      dependsOnArtifacts: [],
      verifyArtifactId: null,
      expectedOutput: isNonToolSpecialist
        ? "Self-contained domain specialist findings, hypotheses, and critical checks tailored to your assigned lens."
        : "Clear, verified findings with exact file/evidence citations tailored to your assigned lens.",
      ...(ex.executionMode !== "visual" ? { perspective: lens.perspective } : {}),
    };
  });

  return {
    thought:
      "Initiating orthogonal multi-perspective Wave 1 execution across selected agents using their compiled capability profiles.",
    action: "dispatch",
    waveGoal: "Orthogonal Parallel Specialist Execution",
    dispatches,
    synthesisGuidance: null,
  };
}

function tokenizeForNovelty(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9_./-]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 4);
  return new Set(tokens.slice(0, 600));
}

function findUnresolvedVerifications(
  view: Pick<OrchestratorRunView, "blackboard" | "waves"> & { blueprint?: OrchestratorRunView["blueprint"] },
): OrchestratorArtifact[] {
  const verifications = view.blackboard.filter(
    (a) => a.verifiedArtifactId !== null && (a.verdict === "contradicted" || a.verdict === "issues-found"),
  );
  if (verifications.length === 0) return [];
  const artById = new Map(view.blackboard.map((a) => [a.artifactId, a]));
  const executors = view.blueprint?.executors;
  const unavailableAgentKeys = getUnavailableExecutorKeys(view.waves, view.blackboard);
  const depsByArtifact = new Map<string, Set<string>>();
  for (const w of view.waves) {
    for (const d of w.dispatches) {
      if (d.artifactId) {
        depsByArtifact.set(d.artifactId, new Set(d.dependsOnArtifacts));
      }
    }
  }

  return verifications.filter((v) => {
    const laterNonSalvaged = view.blackboard.filter((later) => later.wave > v.wave && !later.salvagedPartial);
    // Only a fresh non-salvaged INDEPENDENT verification artifact returning `verified` on the original target
    // or a refined/debated descendant referencing this critique resolves a contradiction or issues-found verdict.
    const verifiedLater = laterNonSalvaged.some((later) => {
      if (later.verifiedArtifactId === null || later.verdict !== "verified") return false;
      const laterTarget = artById.get(later.verifiedArtifactId);
      if (
        !laterTarget ||
        !isIndependentVerification({
          verifierAgentKey: later.agentKey,
          targetAgentKey: laterTarget.agentKey,
          executors,
          unavailableAgentKeys,
        })
      ) {
        return false;
      }
      if (later.verifiedArtifactId === v.verifiedArtifactId) return true;
      const refinedDeps = depsByArtifact.get(later.verifiedArtifactId);
      if (
        refinedDeps &&
        (refinedDeps.has(v.artifactId) || (v.verifiedArtifactId !== null && refinedDeps.has(v.verifiedArtifactId)))
      ) {
        return true;
      }
      return false;
    });
    return !verifiedLater;
  });
}

/**
 * Computes deterministic certainty-weighted epistemic reliability scores for every Blackboard artifact
 * (Bayesian / Certainty-Weighted Arbitration) so final Meta-Synthesis weights verified, well-grounded
 * artifacts above unverified or salvaged partial outputs.
 */
export function computeArtifactWeights(
  view: Pick<OrchestratorRunView, "blackboard" | "waves"> & { blueprint?: OrchestratorRunView["blueprint"] },
): Array<{ artifactId: string; callsign: string; weight: number; reasons: string[] }> {
  const artById = new Map(view.blackboard.map((a) => [a.artifactId, a]));
  const executors = view.blueprint?.executors;
  const unavailableAgentKeys = getUnavailableExecutorKeys(view.waves, view.blackboard);
  const verdictByTarget = new Map<string, OrchestratorArtifact["verdict"]>();
  for (const art of view.blackboard) {
    if (art.verifiedArtifactId && art.verdict) {
      const target = artById.get(art.verifiedArtifactId);
      const independent =
        target !== undefined &&
        isIndependentVerification({
          verifierAgentKey: art.agentKey,
          targetAgentKey: target.agentKey,
          executors,
          allowSingleExecutorSelfAudit: false,
          unavailableAgentKeys,
        });
      // Self-verification must NEVER grant the "verified" boost; negative critiques still register conservatively.
      if (art.verdict === "verified" && !independent) continue;
      verdictByTarget.set(art.verifiedArtifactId, art.verdict);
    }
  }
  const toolCallsByArtifact = new Map<string, number>();
  for (const w of view.waves) {
    for (const d of w.dispatches) {
      if (d.artifactId) toolCallsByArtifact.set(d.artifactId, d.toolCalls);
    }
  }
  return view.blackboard
    .map((art) => {
      let weight = 1.0;
      const reasons: string[] = [];
      if (art.validityState === "superseded" || art.validityState === "stale-rejected") {
        return {
          artifactId: art.artifactId,
          callsign: art.callsign,
          weight: 0.05,
          reasons: [art.validityState],
        };
      }
      if (art.validityState === "invalidated" || art.validityState === "correlated-compromised") {
        weight *= 0.15;
        reasons.push(art.validityState);
      } else if (art.validityState === "survived-via-alt" || art.validityState === "early-cutoff-preserved") {
        reasons.push(art.validityState);
      }
      if (art.salvagedPartial) {
        weight *= 0.35;
        reasons.push("salvaged-partial");
      }
      const targetVerdict = verdictByTarget.get(art.artifactId) ?? null;
      if (targetVerdict === "verified") {
        weight *= 1.35;
        reasons.push("independently-verified");
      } else if (targetVerdict === "issues-found") {
        weight *= 0.65;
        reasons.push("issues-flagged");
      } else if (targetVerdict === "contradicted") {
        weight *= 0.35;
        reasons.push("contradicted");
      } else if (art.verifiedArtifactId !== null && art.verdict !== null) {
        reasons.push(`audit:${art.verdict}`);
      }
      if (art.certainty) {
        const cert = Math.max(0.3, Math.min(1.2, 0.55 * (1 - art.certainty.meanEntropyNats / 2.2) + 0.45 * art.certainty.meanMargin + 0.2));
        weight *= cert;
        reasons.push(art.certainty.shouldVerify ? "high-entropy" : "calibrated-certainty");
      } else if (art.confidence === "high") {
        weight *= 1.1;
      } else if (art.confidence === "low") {
        weight *= 0.75;
        reasons.push("low-confidence");
      }
      const tools = toolCallsByArtifact.get(art.artifactId) ?? 0;
      if (tools > 0) {
        weight *= 1.15;
        reasons.push(`${tools}-tool-grounded`);
      }
      return {
        artifactId: art.artifactId,
        callsign: art.callsign,
        weight: Number(Math.max(0.1, Math.min(2.0, weight)).toFixed(2)),
        reasons,
      };
    })
    .sort((a, b) => b.weight - a.weight);
}

/**
 * Computes quantitative epistemic convergence metrics for an Orchestrator run grounded in
 * Page's Diversity Prediction Theorem, Popperian falsification coverage, native certainty calibration,
 * and information-theoretic marginal gain across waves.
 */
export function computeConvergenceMetrics(view: OrchestratorRunView): OrchestratorConvergenceMetrics {
  const allBlackboard = view.blackboard;
  const blackboard = allBlackboard.filter((a) => isArtifactActive(a));
  const dirtyPrimary = allBlackboard.filter((a) => isArtifactDirty(a) && a.verifiedArtifactId === null && a.mode !== "visual");
  if (allBlackboard.length === 0) {
    return {
      score: 0,
      verificationCoverage: 0,
      agreementScore: 0,
      diversityScore: 0,
      certaintyScore: null,
      marginalGain: 1,
      missionCoverage: 0,
      unresolvedContradictions: 0,
      openUncertainties: 0,
      status: "exploring",
      recommendation: "continue-exploring",
      rationale: "No Blackboard artifacts yet; awaiting Wave 1 empirical exploration.",
    };
  }
  if (blackboard.length === 0 && dirtyPrimary.length > 0) {
    return {
      score: 20,
      verificationCoverage: 0,
      agreementScore: 0,
      diversityScore: 0,
      certaintyScore: null,
      marginalGain: 1,
      missionCoverage: 0,
      unresolvedContradictions: 0,
      openUncertainties: dirtyPrimary.length,
      status: "refining",
      recommendation: "repair-invalidated",
      rationale: `All ${dirtyPrimary.length} primary artifact(s) were invalidated by mid-run state changes; repair or restart required.`,
    };
  }

  const artById = new Map(allBlackboard.map((a) => [a.artifactId, a]));
  const unavailableAgentKeys = getUnavailableExecutorKeys(view.waves, allBlackboard);
  const primaryNonVisual = blackboard.filter((a) => a.verifiedArtifactId === null && a.mode !== "visual");
  const verifications = blackboard.filter((a) => a.verifiedArtifactId !== null && a.verdict !== null);
  const independentVerifications = verifications.filter((v) => {
    const target = artById.get(v.verifiedArtifactId!);
    if (!target) return false;
    return isIndependentVerification({
      verifierAgentKey: v.agentKey,
      targetAgentKey: target.agentKey,
      executors: view.blueprint.executors,
      unavailableAgentKeys,
    });
  });
  const unresolvedVerifications = findUnresolvedVerifications(view);
  const unresolvedContradictions = unresolvedVerifications.length;
  const hasHardContradiction = unresolvedVerifications.some((v) => v.verdict === "contradicted");

  const verifiedTargets = new Set(independentVerifications.map((v) => v.verifiedArtifactId!));
  const verificationCoverage =
    primaryNonVisual.length > 0
      ? Math.min(1, primaryNonVisual.filter((a) => verifiedTargets.has(a.artifactId)).length / primaryNonVisual.length)
      : independentVerifications.length > 0
        ? 1
        : 0;

  let agreementScore = 0.65;
  if (independentVerifications.length > 0) {
    const unresolvedIds = new Set(unresolvedVerifications.map((v) => v.artifactId));
    let weightedSum = 0;
    for (const v of independentVerifications) {
      if (v.verdict === "verified") {
        weightedSum += 1.0;
      } else if (!unresolvedIds.has(v.artifactId)) {
        weightedSum += 0.85;
      } else if (v.verdict === "issues-found") {
        weightedSum += 0.3;
      } else {
        weightedSum += 0.0;
      }
    }
    agreementScore = Math.max(0, Math.min(1, weightedSum / independentVerifications.length));
  } else if (unresolvedContradictions > 0) {
    agreementScore = hasHardContradiction ? 0.0 : 0.3;
  }

  // Selected-executor participation accounting (never treat a run with idle selected models as converged).
  const activeAgentKeys = new Set(blackboard.map((a) => a.agentKey));
  const eligibleExecutors = getEligibleParticipationExecutors(view.blueprint.executors, blackboard);
  const enforceParticipationInConv =
    eligibleExecutors.length >= 2 &&
    view.resilience?.activeRegime !== "direct-single" &&
    view.resilience?.activeRegime !== "peer-handoff";
  const unutilizedExecutors = enforceParticipationInConv
    ? eligibleExecutors.filter((e) => !activeAgentKeys.has(e.agentKey))
    : [];
  const participationRatio =
    eligibleExecutors.length > 0
      ? (eligibleExecutors.length - unutilizedExecutors.length) / eligibleExecutors.length
      : 1;

  // Cognitive diversity (Page's Diversity Theorem): distinct contributing families + orthogonal perspectives + selected participation.
  const contributingFamilies = new Set<string>();
  const contributingPerspectives = new Set<string>();
  for (const art of blackboard) {
    const ex = view.blueprint.executors.find((e) => e.agentKey === art.agentKey);
    if (ex && ex.profile.tier !== "visual") contributingFamilies.add(ex.profile.family);
    if (art.perspective) contributingPerspectives.add(art.perspective.toLowerCase());
  }
  const maxPossibleFamilies = Math.max(
    1,
    new Set(view.blueprint.executors.filter((e) => e.profile.tier !== "visual").map((e) => e.profile.family)).size,
  );
  const familyTerm = Math.min(1, contributingFamilies.size / Math.max(2, maxPossibleFamilies));
  const perspectiveTerm = Math.min(
    1,
    Math.max(contributingPerspectives.size, activeAgentKeys.size) /
      Math.max(2, Math.min(3, view.blueprint.executors.length || 1)),
  );
  const rawDiversityScore = Math.max(0, Math.min(1, 0.55 * familyTerm + 0.45 * perspectiveTerm));
  const diversityScore = enforceParticipationInConv
    ? Math.max(0, Math.min(1, rawDiversityScore * participationRatio))
    : rawDiversityScore;

  // Calibrated certainty across logprobs / explicit confidence signals.
  const certaintySamples: number[] = [];
  for (const art of blackboard) {
    if (art.salvagedPartial) {
      certaintySamples.push(0.25);
      continue;
    }
    if (art.certainty) {
      const entropyConf = Math.max(0, Math.min(1, 1 - art.certainty.meanEntropyNats / 2.2));
      const marginConf = Math.max(0, Math.min(1, art.certainty.meanMargin));
      certaintySamples.push(0.55 * entropyConf + 0.45 * marginConf);
    } else if (art.confidence === "high") {
      certaintySamples.push(0.9);
    } else if (art.confidence === "medium") {
      certaintySamples.push(0.65);
    } else if (art.confidence === "low") {
      certaintySamples.push(0.35);
    }
  }
  const certaintyScore =
    certaintySamples.length > 0
      ? certaintySamples.reduce((a, b) => a + b, 0) / certaintySamples.length
      : null;

  // Information-theoretic marginal gain: novelty of latest wave over prior waves.
  const maxArtWave = Math.max(...blackboard.map((a) => a.wave));
  const latestWaveArts = blackboard.filter((a) => a.wave === maxArtWave);
  const earlierWaveArts = blackboard.filter((a) => a.wave < maxArtWave);
  let marginalGain = 1.0;
  if (earlierWaveArts.length > 0 && latestWaveArts.length > 0) {
    const priorTokens = tokenizeForNovelty(earlierWaveArts.map((a) => `${a.summary} ${a.keyFindings.join(" ")} ${a.content.slice(0, 1200)}`).join(" "));
    const latestTokens = tokenizeForNovelty(latestWaveArts.map((a) => `${a.summary} ${a.keyFindings.join(" ")} ${a.content.slice(0, 1200)}`).join(" "));
    if (latestTokens.size > 0) {
      let novel = 0;
      for (const tok of latestTokens) {
        if (!priorTokens.has(tok)) novel += 1;
      }
      marginalGain = Math.max(0, Math.min(1, novel / latestTokens.size));
    } else {
      marginalGain = 0;
    }
  }

  // Mission checklist coverage (blending explicit checklist status with substantive completed artifact evidence).
  const checklist = view.missionChecklist ?? [];
  const solidArtifacts = blackboard.filter((a) => !a.salvagedPartial && a.content.trim().length >= 80).length;
  const targetBaseline = Math.max(1, Math.min(2, view.blueprint.executors.length));
  const artifactDensity = Math.min(1, solidArtifacts / targetBaseline);
  let missionCoverage: number;
  const blockedChecklistCount = checklist.filter((item) => item.status === "blocked").length;
  if (checklist.length > 0) {
    const pts = checklist.reduce(
      (sum, item) => sum + (item.status === "verified" ? 1 : item.status === "in-progress" ? 0.55 : 0),
      0,
    );
    const explicitCov = Math.max(0, Math.min(1, pts / checklist.length));
    // If checklist was seeded on Wave 1 and Lead hasn't updated statuses yet after substantive artifacts completed,
    // give partial credit (capped at 0.65) so live telemetry reflects completed empirical progress without claiming full verification.
    const anyExplicitUpdate = checklist.some((item) => item.status !== "pending");
    missionCoverage = anyExplicitUpdate ? Math.max(explicitCov, Math.min(0.6, artifactDensity * 0.6)) : Math.min(0.65, artifactDensity * 0.65);
    if (blockedChecklistCount > 0) {
      missionCoverage = Math.min(missionCoverage, Math.max(0, 1 - blockedChecklistCount / checklist.length));
    }
  } else {
    missionCoverage = artifactDensity;
  }
  if (enforceParticipationInConv && unutilizedExecutors.length > 0) {
    missionCoverage = Math.max(0, Math.min(1, missionCoverage * participationRatio));
  }

  // Hypothesis ledger epistemic consistency penalty for explicitly contested hypotheses.
  const hypotheses = view.hypotheses ?? [];
  const contestedHypothesesCount = hypotheses.filter((h) => h.status === "contested").length;
  if (contestedHypothesesCount > 0) {
    agreementScore = Math.max(0, Math.min(agreementScore, 0.55 - Math.min(3, contestedHypothesesCount - 1) * 0.1));
  }

  const latestByAgent = new Map<string, OrchestratorArtifact>();
  for (const art of blackboard) latestByAgent.set(art.agentKey, art);
  const openUncertainties = [...latestByAgent.values()].reduce((sum, a) => sum + a.uncertainties.length, 0);
  const uncertaintyFactor = Math.max(0.25, 1 - Math.min(6, openUncertainties) * 0.1);

  const effCertainty = certaintyScore ?? 0.72;
  const nonVisualExecCount = view.blueprint.executors.filter((e) => e.executionMode !== "visual").length;
  const verifyWeight = view.config.verificationPolicy === "off" || nonVisualExecCount < 2 ? 0.08 : 0.24;
  const missionWeight = 0.28 + (0.24 - verifyWeight);
  let rawScore =
    100 *
    (missionWeight * missionCoverage +
      verifyWeight * verificationCoverage +
      0.22 * agreementScore +
      0.12 * diversityScore +
      0.08 * effCertainty +
      0.06 * uncertaintyFactor);
  if (unresolvedContradictions > 0) {
    rawScore = Math.min(rawScore, hasHardContradiction ? 45 : 62);
  }
  if (dirtyPrimary.length > 0) {
    rawScore = Math.min(rawScore, 48);
  }
  if (contestedHypothesesCount > 0) {
    rawScore = Math.min(rawScore, 68);
  }
  if (unutilizedExecutors.length > 0) {
    rawScore = Math.min(rawScore, 75);
  }
  const score = Math.max(0, Math.min(100, Math.round(rawScore)));

  let status: OrchestratorConvergenceMetrics["status"];
  let recommendation: OrchestratorConvergenceMetrics["recommendation"];
  let rationale: string;

  if (dirtyPrimary.length > 0) {
    status = "refining";
    recommendation = "repair-invalidated";
    rationale = `${dirtyPrimary.length} primary artifact(s) invalidated by state changes (${dirtyPrimary.map((a) => a.artifactId).join(", ")}); selective repair or restart required before synthesis.`;
  } else if (unresolvedContradictions > 0) {
    status = hasHardContradiction ? "diverging" : "refining";
    recommendation =
      hasHardContradiction && contributingFamilies.size >= 2 && nonVisualExecCount >= 2
        ? "debate-divergence"
        : "refine-contradictions";
    rationale = `${unresolvedContradictions} verification verdict(s) reported ${hasHardContradiction ? "contradictions" : "issues"} not yet resolved by a refinement or debate wave.`;
  } else if (contestedHypothesesCount > 0) {
    status = "refining";
    recommendation = nonVisualExecCount >= 2 ? "debate-divergence" : "refine-contradictions";
    rationale = `${contestedHypothesesCount} working hypothesis(es) remain contested; run targeted empirical verification or dialectical debate before synthesizing.`;
  } else if (
    view.config.verificationPolicy !== "off" &&
    nonVisualExecCount >= 2 &&
    verificationCoverage < 0.5 &&
    (view.config.verificationPolicy === "strict" ||
      view.config.strategy === "emergent-convergence" ||
      blackboard.some((a) => a.certainty?.shouldVerify === true && !verifiedTargets.has(a.artifactId)))
  ) {
    status = "exploring";
    recommendation = "verify-needed";
    rationale = `Primary evidence exists (${primaryNonVisual.length} artifact(s)), but cross-model verification coverage is ${Math.round(verificationCoverage * 100)}%.`;
  } else if (unutilizedExecutors.length > 0) {
    status = "exploring";
    recommendation = "continue-exploring";
    rationale = `${unutilizedExecutors.length} selected executor(s) (${unutilizedExecutors.map((e) => e.callsign).join(", ")}) have not contributed yet; engage all selected team members before synthesizing.`;
  } else if (score >= 82 && unresolvedContradictions === 0 && blockedChecklistCount === 0) {
    status = "converged";
    recommendation = "ready-to-synthesize";
    rationale = `High epistemic convergence (${score}/100) with zero unresolved contradictions and strong evidence coverage.`;
  } else if (score >= 65 && (marginalGain < 0.25 || view.waves.length >= view.maxWaves)) {
    status = "converging";
    recommendation = "ready-to-synthesize";
    rationale = `Evidence converging (${score}/100) with diminishing marginal novelty (${Math.round(marginalGain * 100)}%).`;
  } else {
    status = score >= 65 ? "converging" : "exploring";
    recommendation = "continue-exploring";
    rationale = `Exploration ongoing (${score}/100; mission coverage ${Math.round(missionCoverage * 100)}%, marginal info gain ${Math.round(marginalGain * 100)}%).`;
  }

  return {
    score,
    verificationCoverage: Number(verificationCoverage.toFixed(3)),
    agreementScore: Number(agreementScore.toFixed(3)),
    diversityScore: Number(diversityScore.toFixed(3)),
    certaintyScore: certaintyScore !== null ? Number(certaintyScore.toFixed(3)) : null,
    marginalGain: Number(marginalGain.toFixed(3)),
    missionCoverage: Number(missionCoverage.toFixed(3)),
    unresolvedContradictions,
    openUncertainties,
    status,
    recommendation,
    rationale,
  };
}

function buildAutoRefinementDecision(
  view: OrchestratorRunView,
  executors: readonly CompiledExecutorSpec[],
  attemptedRefineVerificationIds: ReadonlySet<string>,
  opts: { includeIssuesFound: boolean; maxDispatches: number },
): { decision: OrchestratorWaveDecision; addressedVerificationId: string } | null {
  const unresolved = findUnresolvedVerifications(view).filter(
    (v) =>
      !attemptedRefineVerificationIds.has(v.artifactId) &&
      (v.verdict === "contradicted" || (opts.includeIssuesFound && v.verdict === "issues-found")),
  );
  if (unresolved.length === 0) return null;

  const targetVer = unresolved[0]!;
  const origArtifact = targetVer.verifiedArtifactId
    ? view.blackboard.find((a) => a.artifactId === targetVer.verifiedArtifactId) ?? null
    : null;
  const origExec = origArtifact ? executors.find((e) => e.agentKey === origArtifact.agentKey) ?? null : null;
  const verifierExec = executors.find((e) => e.agentKey === targetVer.agentKey) ?? null;

  const activeAgentKeys = new Set(view.blackboard.filter((a) => isArtifactActive(a)).map((a) => a.agentKey));
  const unutilizedNonVisual = executors.filter(
    (e) => e.executionMode !== "visual" && !activeAgentKeys.has(e.agentKey),
  );

  // Pick a capable builder to refine (prefer original author if tool-capable/non-visual, else unutilized non-verifier peer).
  const builder =
    (origExec && origExec.executionMode !== "visual" ? origExec : null) ??
    unutilizedNonVisual.find((e) => e.agentKey !== targetVer.agentKey) ??
    executors.find((e) => e.agentKey !== targetVer.agentKey && e.executionMode !== "visual") ??
    executors.find((e) => e.executionMode !== "visual") ??
    null;
  if (!builder) return null;

  const deps = [
    ...(origArtifact ? [origArtifact.artifactId] : []),
    targetVer.artifactId,
  ];

  // If a hard contradiction occurred between two distinct non-visual agents and maxDispatches >= 2, run a dialectical debate!
  if (
    targetVer.verdict === "contradicted" &&
    verifierExec &&
    verifierExec.agentKey !== builder.agentKey &&
    verifierExec.executionMode !== "visual" &&
    opts.maxDispatches >= 2
  ) {
    const debateDispatches: PlannedDispatch[] = [
      {
        agentKey: builder.agentKey,
        taskTitle: `Reconcile & Repair ${origArtifact?.artifactId ?? "Findings"}`,
        perspective: "Primary Author Re-Verification",
        instructions: `Artifact ${targetVer.artifactId} (${targetVer.callsign}) issued verdict CONTRADICTED against ${origArtifact?.artifactId ?? "your prior artifact"}. Re-check every disputed claim empirically, accept valid critiques, fix any errors, and provide concrete proof resolving the contradiction.`,
        mode: builder.executionMode,
        dependsOnArtifacts: deps,
        verifyArtifactId: null,
        expectedOutput: "Point-by-point empirical reconciliation and corrected deliverable.",
      },
      {
        agentKey: verifierExec.agentKey,
        taskTitle: `Arbitrate Contradiction Criteria (${targetVer.artifactId})`,
        perspective: "Dialectical Falsifier",
        instructions: `Compare ${origArtifact?.artifactId ?? "the original claim"} and your critique ${targetVer.artifactId}. Identify the minimal decisive test or evidence that settles the contradiction unambiguously, verify directly if tools allow, and state the resolved position.`,
        mode: verifierExec.profile.supportsTools && verifierExec.executionMode !== "pure-inference" ? "read-only" : "pure-inference",
        dependsOnArtifacts: deps,
        verifyArtifactId: null,
        expectedOutput: "Decisive evidence-backed arbitration resolving the disagreement.",
      },
    ];
    for (const extraPeer of unutilizedNonVisual) {
      if (debateDispatches.length >= opts.maxDispatches) break;
      if (extraPeer.agentKey === builder.agentKey || extraPeer.agentKey === verifierExec.agentKey) continue;
      debateDispatches.push({
        agentKey: extraPeer.agentKey,
        taskTitle: `Independent Arbitration (${origArtifact?.artifactId ?? "Conflict"} vs ${targetVer.artifactId})`,
        perspective: `${extraPeer.role} · Independent Arbiter`,
        instructions: `Independently arbitrate the contradiction between ${origArtifact?.artifactId ?? "the original deliverable"} and ${targetVer.artifactId} from your specialist perspective (${extraPeer.role}). Ground your adjudication in direct workspace/domain evidence.`,
        mode: extraPeer.profile.supportsTools && extraPeer.executionMode !== "pure-inference" ? "read-only" : "pure-inference",
        dependsOnArtifacts: deps,
        verifyArtifactId: null,
        expectedOutput: "Independent specialist adjudication resolving the conflict.",
      });
    }
    return {
      addressedVerificationId: targetVer.artifactId,
      decision: {
        thought: `Verification artifact ${targetVer.artifactId} (${targetVer.callsign}) contradicted ${origArtifact?.artifactId ?? "prior findings"}; initiating dialectical debate wave to reconcile opposing evidence before synthesis.`,
        action: "debate",
        waveGoal: `Dialectical Resolution of ${origArtifact?.artifactId ?? "Conflict"} vs ${targetVer.artifactId}`,
        dispatches: debateDispatches,
        synthesisGuidance: null,
      },
    };
  }

  const refineDispatches: PlannedDispatch[] = [
    {
      agentKey: builder.agentKey,
      taskTitle: `Refine ${origArtifact?.artifactId ?? "Deliverable"} per ${targetVer.artifactId}`,
      perspective: "Reflexive Repair Specialist",
      instructions: `Address every issue, gap, or contradiction identified in verification artifact ${targetVer.artifactId} (${targetVer.callsign}) regarding ${origArtifact?.artifactId ?? "the prior deliverable"}. Verify each fix empirically and document clearly what changed.`,
      mode: builder.executionMode,
      dependsOnArtifacts: deps,
      verifyArtifactId: null,
      expectedOutput: "Corrected, verified findings resolving every item flagged by the verifier.",
    },
  ];
  for (const extraPeer of unutilizedNonVisual) {
    if (refineDispatches.length >= opts.maxDispatches) break;
    if (extraPeer.agentKey === builder.agentKey || extraPeer.agentKey === targetVer.agentKey) continue;
    refineDispatches.push({
      agentKey: extraPeer.agentKey,
      taskTitle: `Independent Second Opinion on ${origArtifact?.artifactId ?? "Deliverable"} (${targetVer.artifactId})`,
      perspective: `${extraPeer.role} · Independent Specialist Review`,
      instructions: `Contribute an independent specialist review addressing the issues raised in ${targetVer.artifactId} regarding ${origArtifact?.artifactId ?? "the prior deliverable"} from your perspective (${extraPeer.role}).`,
      mode: extraPeer.profile.supportsTools && extraPeer.executionMode !== "pure-inference" ? "read-only" : "pure-inference",
      dependsOnArtifacts: deps,
      verifyArtifactId: null,
      expectedOutput: "Independent specialist findings and validation addressing flagged issues.",
    });
  }

  return {
    addressedVerificationId: targetVer.artifactId,
    decision: {
      thought: `Verification artifact ${targetVer.artifactId} (${targetVer.callsign}) returned ${targetVer.verdict?.toUpperCase()} on ${origArtifact?.artifactId ?? "prior work"}; triggering closed-loop reflexive refinement via ${builder.callsign} before synthesis.`,
      action: "refine",
      waveGoal: `Reflexive Refinement Addressing ${targetVer.artifactId}`,
      dispatches: refineDispatches,
      synthesisGuidance: null,
    },
  };
}

function buildAutoHypothesisResolutionDecision(
  view: OrchestratorRunView,
  executors: readonly CompiledExecutorSpec[],
  maxDispatches: number,
): OrchestratorWaveDecision | null {
  const contested = (view.hypotheses ?? []).filter((h) => h.status === "contested");
  if (contested.length === 0) return null;
  const nonVisual = executors.filter((e) => e.executionMode !== "visual");
  if (nonVisual.length === 0) return null;
  const activeAgentKeys = new Set(view.blackboard.filter((a) => isArtifactActive(a)).map((a) => a.agentKey));
  const sortedNonVisual = [...nonVisual].sort((a, b) => {
    const aUnutil = activeAgentKeys.has(a.agentKey) ? 1 : 0;
    const bUnutil = activeAgentKeys.has(b.agentKey) ? 1 : 0;
    return aUnutil - bUnutil;
  });
  const unutilizedCount = sortedNonVisual.filter((e) => !activeAgentKeys.has(e.agentKey)).length;
  const recentIds = view.blackboard.slice(-3).map((a) => a.artifactId);
  const focus = contested.slice(0, 2);
  const summary = focus.map((h) => `- ${h.id}: ${h.statement}`).join("\n");
  const targetCount = Math.min(sortedNonVisual.length, Math.max(2, unutilizedCount), Math.max(1, maxDispatches));
  const chosen = sortedNonVisual.slice(0, targetCount);
  return {
    thought: `Contested working hypothesis(es) remain unresolved (${focus.map((h) => h.id).join(", ")}); dispatching targeted ${chosen.length >= 2 ? "dialectical arbitration" : "empirical falsification"} wave before synthesis.`,
    action: chosen.length >= 2 ? "debate" : "refine",
    waveGoal: `Resolve Contested Hypothesis ${focus[0]!.id}`,
    dispatches: chosen.map((ex, idx) => ({
      agentKey: ex.agentKey,
      taskTitle: idx === 0 ? `Empirically Test ${focus[0]!.id}` : `Falsify & Arbitrate ${focus[0]!.id}`,
      perspective: idx === 0 ? "Empirical Hypothesis Tester" : "Popperian Falsifier",
      instructions: `Resolve the contested hypothesis(es) below using direct evidence from the workspace and Blackboard artifacts:\n${summary}\n\nCite exact proof confirming or falsifying each hypothesis.`,
      mode: ex.profile.supportsTools && ex.executionMode !== "pure-inference" ? "read-only" : "pure-inference",
      dependsOnArtifacts: recentIds,
      verifyArtifactId: null,
      expectedOutput: "Decisive evidence confirming or falsifying each contested hypothesis.",
    })),
    synthesisGuidance: null,
  };
}

function mergeMissionChecklist(
  existing: readonly OrchestratorMissionItem[] | undefined,
  incoming: readonly OrchestratorMissionItem[] | undefined,
): OrchestratorMissionItem[] | undefined {
  if (!incoming || incoming.length === 0) return existing ? [...existing] : undefined;
  const byId = new Map<string, OrchestratorMissionItem>();
  for (const item of existing ?? []) byId.set(item.id, item);
  for (const item of incoming) {
    const prev = byId.get(item.id);
    const mergedEvidence = [
      ...new Set([...(prev?.evidenceArtifactIds ?? []), ...(item.evidenceArtifactIds ?? [])]),
    ];
    byId.set(item.id, {
      id: item.id,
      label: item.label || prev?.label || item.id,
      status: item.status,
      ...(mergedEvidence.length > 0 ? { evidenceArtifactIds: mergedEvidence } : {}),
    });
  }
  return [...byId.values()].slice(0, 12);
}

function mergeHypotheses(
  existing: readonly OrchestratorHypothesis[] | undefined,
  incoming: readonly OrchestratorHypothesis[] | undefined,
): OrchestratorHypothesis[] | undefined {
  if (!incoming || incoming.length === 0) return existing ? [...existing] : undefined;
  const byId = new Map<string, OrchestratorHypothesis>();
  for (const h of existing ?? []) byId.set(h.id, h);
  for (const h of incoming) {
    const prev = byId.get(h.id);
    const sup = [...new Set([...(prev?.supportingArtifacts ?? []), ...(h.supportingArtifacts ?? [])])];
    const chl = [...new Set([...(prev?.challengingArtifacts ?? []), ...(h.challengingArtifacts ?? [])])];
    byId.set(h.id, {
      id: h.id,
      statement: h.statement || prev?.statement || h.id,
      status: h.status,
      ...(sup.length > 0 ? { supportingArtifacts: sup } : {}),
      ...(chl.length > 0 ? { challengingArtifacts: chl } : {}),
    });
  }
  return [...byId.values()].slice(0, 10);
}

export function isRetryableTransientError(errText: string | null): boolean {
  if (!errText) return false;
  return /stalled|timed?\s*out|could not be reached|econnreset|socket hang up|empty response|runtime_busy|all gpus are busy|gpus remained busy|cannot evict active model|actively serving|loading model|currently loading|is no longer ready|stopped before request lease|temporarily unavailable|service unavailable|overloaded|\b(?:408|409|429|502|503|504)\b/i.test(errText);
}

function buildAutoVerificationDecision(
  blackboard: readonly OrchestratorArtifact[],
  executors: readonly CompiledExecutorSpec[],
  opts: {
    onlyCertaintyUncertain?: boolean;
    priorityArtifactIds?: ReadonlySet<string>;
    attemptedVerifyArtifactIds?: ReadonlySet<string>;
    unavailableAgentKeys?: ReadonlySet<string>;
    maxDispatches?: number;
  } = {},
): OrchestratorWaveDecision | null {
  const artById = new Map(blackboard.map((a) => [a.artifactId, a]));
  const activeAgentKeys = new Set(blackboard.filter((a) => isArtifactActive(a)).map((a) => a.agentKey));
  const verifiedIds = new Set<string>();
  for (const a of blackboard) {
    if (!a.verifiedArtifactId) continue;
    const target = artById.get(a.verifiedArtifactId);
    if (
      target &&
      isIndependentVerification({
        verifierAgentKey: a.agentKey,
        targetAgentKey: target.agentKey,
        executors,
        unavailableAgentKeys: opts.unavailableAgentKeys,
      })
    ) {
      verifiedIds.add(a.verifiedArtifactId);
    }
  }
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
    optsPick?: { onlyUnutilized?: boolean },
  ): CompiledExecutorSpec | null => {
    const targetExec = executors.find((e) => e.agentKey === target.agentKey);
    const targetFamily = targetExec?.profile.family ?? null;
    const pool = executors.filter((e) => {
      if (e.agentKey === target.agentKey || e.executionMode === "visual") return false;
      if (opts.unavailableAgentKeys?.has(e.agentKey)) return false;
      if (
        !isIndependentVerification({
          verifierAgentKey: e.agentKey,
          targetAgentKey: target.agentKey,
          executors,
          allowSingleExecutorSelfAudit: false,
          unavailableAgentKeys: opts.unavailableAgentKeys,
        })
      ) {
        return false;
      }
      if (!allowSameModelFallback && e.modelId === target.modelId) return false;
      if (optsPick?.onlyUnutilized && (activeAgentKeys.has(e.agentKey) || usedVerifierKeys.has(e.agentKey))) {
        return false;
      }
      return true;
    });
    if (pool.length === 0) return null;
    const ranked = [...pool].sort((a, b) => {
      const aCrossFam = targetFamily === null || a.profile.family !== targetFamily ? 0 : 1;
      const bCrossFam = targetFamily === null || b.profile.family !== targetFamily ? 0 : 1;
      if (aCrossFam !== bCrossFam) return aCrossFam - bCrossFam;
      const aUnutil = !activeAgentKeys.has(a.agentKey) && !usedVerifierKeys.has(a.agentKey) ? 0 : 1;
      const bUnutil = !activeAgentKeys.has(b.agentKey) && !usedVerifierKeys.has(b.agentKey) ? 0 : 1;
      if (aUnutil !== bUnutil) return aUnutil - bUnutil;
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

  // Prioritize unverified artifacts flagged by native token logprobs certainty gating, Harbor failures/tampering, or Bayesian VoC.
  const uncertainCandidates = candidates
    .filter((a) => a.certainty?.shouldVerify === true || Boolean(opts.priorityArtifactIds?.has(a.artifactId)))
    .sort((a, b) => (b.certainty?.meanEntropyNats ?? 0) - (a.certainty?.meanEntropyNats ?? 0));

  const maxDispatches = Math.max(1, opts.maxDispatches ?? 4);
  const selectedPairs: Array<{ target: OrchestratorArtifact; verifier: CompiledExecutorSpec; perspective?: string }> = [];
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
      if (selectedPairs.length >= maxDispatches) break;
      const cand = candidates[i]!;
      const chosen = pickVerifier(cand, true, usedVerifierKeys);
      if (chosen) {
        selectedPairs.push({ target: cand, verifier: chosen });
        usedVerifierKeys.add(chosen.agentKey);
        break;
      }
    }
  }

  // Also engage additional unutilized independent executors in the same verification wave
  // (whether triggered by certainty gating or strict verification) so multiple unutilized
  // user-selected peers (e.g. MEDGEMMA + MEDGEMMA-2) participate rather than stopping after 1!
  if (selectedPairs.length > 0 && selectedPairs.length < maxDispatches) {
    const secondaryCandidates = opts.onlyCertaintyUncertain
      ? uncertainCandidates
      : [...candidates].reverse();
    while (selectedPairs.length < maxDispatches) {
      let added = false;
      for (const cand of secondaryCandidates) {
        if (selectedPairs.length >= maxDispatches) break;
        const extra = pickVerifier(cand, !opts.onlyCertaintyUncertain, usedVerifierKeys, { onlyUnutilized: true });
        if (extra) {
          const lens =
            ORTHOGONAL_FALLBACK_LENSES[selectedPairs.length % ORTHOGONAL_FALLBACK_LENSES.length]!.perspective;
          selectedPairs.push({
            target: cand,
            verifier: extra,
            perspective: `${extra.role} · ${lens}`,
          });
          usedVerifierKeys.add(extra.agentKey);
          added = true;
        }
      }
      if (!added) break;
    }
  }

  if (selectedPairs.length === 0) return null;

  const primary = selectedPairs[0]!;
  const isCertaintyGated = selectedPairs.some((p) => p.target.certainty?.shouldVerify === true);
  const dispatches: PlannedDispatch[] = selectedPairs.map(({ target, verifier, perspective }) => {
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
      ...(perspective ? { perspective } : {}),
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
  const artById = new Map(view.blackboard.map((a) => [a.artifactId, a]));
  const unavailableAgentKeys = getUnavailableExecutorKeys(view.waves, view.blackboard);
  if (
    view.blackboard.some((a) => {
      if (a.verifiedArtifactId === null) return false;
      const target = artById.get(a.verifiedArtifactId);
      if (!target) return false;
      return isIndependentVerification({
        verifierAgentKey: a.agentKey,
        targetAgentKey: target.agentKey,
        executors: view.blueprint.executors,
        allowSingleExecutorSelfAudit: false,
        unavailableAgentKeys,
      });
    })
  ) {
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
      return (
        a.modelId !== target.modelId &&
        isIndependentVerification({
          verifierAgentKey: a.agentKey,
          targetAgentKey: target.agentKey,
          executors: view.blueprint.executors,
          allowSingleExecutorSelfAudit: false,
          unavailableAgentKeys,
        })
      );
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
  if (view.waves.some((w) => w.kind === "refine" && w.dispatches.some((d) => d.status === "completed"))) {
    tags.push("Reflexive Self-Correction Loop");
  }
  if (view.waves.some((w) => w.kind === "debate" && w.dispatches.some((d) => d.status === "completed"))) {
    tags.push("Dialectical Multi-Agent Debate");
  }
  const distinctPerspectives = new Set(view.blackboard.map((a) => a.perspective).filter((p): p is string => Boolean(p)));
  if (distinctPerspectives.size >= 2) {
    tags.push(`Orthogonal Perspectives (${distinctPerspectives.size})`);
  }
  if (view.convergence?.status === "converged") {
    tags.push(`Epistemic Convergence (${view.convergence.score}%)`);
  }
  if (view.resilience) {
    const cb = view.resilience.costBreakdown;
    if (cb.survivedViaAltCount > 0) {
      tags.push(`Alternative Justification Survival (${cb.survivedViaAltCount})`);
    }
    if (cb.earlyCutoffCount > 0) {
      tags.push(`Early-Cutoff Work Preservation (${cb.earlyCutoffCount})`);
    }
    if (cb.staleCommitsBlocked > 0 || cb.abortedStaleCalls > 0) {
      tags.push("Epoch-Fenced Stale Prevention");
    }
    if (cb.duplicateCallsBlocked > 0) {
      tags.push(`Idempotent Duplicate Suppression (${cb.duplicateCallsBlocked})`);
    }
    if (view.resilience.activeRegime === "direct-single") {
      tags.push("Direct Single-Agent Regime");
    } else if (view.resilience.activeRegime === "peer-handoff") {
      tags.push("Coordinator-Free Peer Handoff");
    }
  }
  return tags;
}

function clampModeToAccess(mode: ExecutorMode, access: OrchestratorRunView["config"]["workspaceAccess"]): ExecutorMode {
  if (mode === "workspace-write" && access === "read-only") return "read-only";
  return mode;
}

type AutoRecoveryResult =
  | { kind: "replan-restart" }
  | { kind: "decision"; decision: OrchestratorWaveDecision };

function buildAutoRecoveryWaveDecision(params: {
  tm: OrchestratorTruthMaintenanceGraph;
  view: OrchestratorRunView;
  executors: readonly CompiledExecutorSpec[];
  objective: string;
  maxDispatches: number;
  nowIso: string;
}): AutoRecoveryResult | null {
  const { tm, view, executors, objective, maxDispatches, nowIso } = params;
  const recoveryPolicy = view.config.recoveryPolicy ?? "adaptive";
  if (recoveryPolicy === "off") return null;

  // Direct single-agent regime always stays single-agent (never fans out to a multi-agent restart!).
  if (tm.getRegime() === "direct-single") return null;

  const dirty = tm.getDirtyPrimaryArtifacts();
  const uncoveredReqs = tm.getUncoveredRequirements();
  if (dirty.length === 0 && uncoveredReqs.length === 0) return null;

  const effectiveAccess = tm.getWorkspaceAccess();

  // If no existing artifacts are dirty, but a brand-new or updated requirement arrived mid-run
  // that no active artifact covers yet, dispatch a targeted incremental wave while preserving all valid work!
  if (dirty.length === 0 && uncoveredReqs.length > 0) {
    const viableExecs = executors.filter((e) => e.executionMode !== "visual");
    const chosenExec = viableExecs[0] ?? executors[0];
    if (!chosenExec) return null;
    const activePrimary = tm.getActiveArtifacts().filter((a) => a.verifiedArtifactId === null && a.costCategory !== "preparation");
    const reqList = uncoveredReqs.map((r) => `- ${r.id} (E${r.epoch}): ${r.label}`).join("\n");
    const reqIds = [...new Set([...uncoveredReqs.map((r) => r.id), "req:mission", "perm:workspace"])];
    tm.recordDecision({
      epoch: tm.getStateEpoch(),
      action: "local-repair",
      blastRadius: 0,
      affectedArtifactIds: [],
      preservedArtifactIds: activePrimary.map((a) => a.artifactId),
      rationale: `Incremental coverage wave for ${uncoveredReqs.length} newly added/updated requirement(s) (${uncoveredReqs.map((r) => r.id).join(", ")}) while preserving ${activePrimary.length} valid artifact(s).`,
      timestamp: nowIso,
    });
    return {
      kind: "decision",
      decision: {
        thought: `Covering newly introduced/updated requirement(s) (${uncoveredReqs.map((r) => r.id).join(", ")}) under epoch E${tm.getStateEpoch()} while preserving existing valid artifacts.`,
        action: "repair",
        waveGoal: `Cover Updated Requirement (${uncoveredReqs.map((r) => r.id).join(", ")})`,
        dispatches: [
          {
            agentKey: chosenExec.agentKey,
            taskTitle: `Cover requirement: ${uncoveredReqs[0]!.id}`.slice(0, 120),
            instructions: [
              `Address the newly added or updated requirement(s) under state epoch E${tm.getStateEpoch()} while building on existing valid Blackboard artifacts:`,
              reqList,
              `Original objective:\n${objective}`,
            ].join("\n\n"),
            mode: clampModeToAccess(chosenExec.executionMode, effectiveAccess),
            dependsOnArtifacts: activePrimary.slice(-4).map((a) => a.artifactId),
            verifyArtifactId: null,
            expectedOutput: "Concrete deliverable satisfying the updated requirement(s) under the latest state epoch.",
            perspective: "Incremental Requirement Coverage",
            premiseIds: reqIds,
            correlationGroup: `family:${chosenExec.profile.family}`,
            costCategory: "repair",
          },
        ],
        synthesisGuidance: null,
      },
    };
  }

  const activePrimaryCount = view.blackboard.filter(
    (a) =>
      a.verifiedArtifactId === null &&
      a.mode !== "visual" &&
      a.costCategory !== "preparation" &&
      a.validityState !== "superseded" &&
      a.validityState !== "stale-rejected",
  ).length;
  const blastRadius = activePrimaryCount > 0 ? dirty.length / activePrimaryCount : 1;
  const threshold = view.config.restartBlastRadiusThreshold ?? 0.62;
  const effectiveThreshold = tm.getCostBreakdown().implicitDepsCaught >= 2 ? Math.min(threshold, 0.5) : threshold;

  const shouldRestart =
    recoveryPolicy === "restart" || (recoveryPolicy === "adaptive" && blastRadius >= effectiveThreshold);

  if (shouldRestart) {
    tm.supersedeAllForRestart(
      recoveryPolicy === "restart"
        ? `Recovery policy "restart": restarting cleanly under epoch E${tm.getStateEpoch()} after state invalidation.`
        : `Blast radius ${Math.round(blastRadius * 100)}% >= ${Math.round(effectiveThreshold * 100)}% crossover threshold; clean-slate restart beats piecemeal repair.`,
      nowIso,
    );
    return { kind: "replan-restart" };
  }

  // Build map from superseded old artifact ID -> latest active replacement artifact ID so
  // downstream repairs chain cleanly to newly repaired upstream deliverables.
  const replacementByOldId = new Map<string, string>();
  for (const art of view.blackboard) {
    if (art.supersedesArtifactId && isArtifactActive(art)) {
      replacementByOldId.set(art.supersedesArtifactId, art.artifactId);
    }
  }

  // Selective local repair: order dirty artifacts topologically so upstream dirty nodes repair FIRST
  // (enabling Salsa early cutoff to preserve downstream nodes if semantic digests remain unchanged!).
  const dirtyIdSet = new Set(dirty.map((a) => a.artifactId));
  const readyFrontier = dirty.filter((art) => {
    const upstreamDeps = (art.justifications ?? []).flatMap((j) => j.sourceArtifactIds);
    return !upstreamDeps.some((depId) => dirtyIdSet.has(depId));
  });
  const orderedTargets = (readyFrontier.length > 0 ? readyFrontier : dirty).slice(0, Math.max(1, maxDispatches));

  // Check if simplifying to a single agent makes sense when permissions/failures collapse viable executors.
  const viableExecs = executors.filter((e) => e.executionMode !== "visual");
  if (
    recoveryPolicy === "adaptive" &&
    effectiveAccess === "read-only" &&
    viableExecs.length <= 1 &&
    tm.getRegime() === "coordinated-team"
  ) {
    tm.setRegime(
      "direct-single",
      "Permission downgrade / narrow repair scope simplified execution to direct-single regime.",
    );
    tm.recordDecision({
      epoch: tm.getStateEpoch(),
      action: "simplify-single",
      blastRadius,
      affectedArtifactIds: orderedTargets.map((a) => a.artifactId),
      preservedArtifactIds: tm.getActiveArtifacts().map((a) => a.artifactId),
      rationale: "Shed multi-agent overhead after permission downgrade; completing targeted repair via single executor.",
      timestamp: nowIso,
    });
  } else {
    tm.recordDecision({
      epoch: tm.getStateEpoch(),
      action: "local-repair",
      blastRadius,
      affectedArtifactIds: orderedTargets.map((a) => a.artifactId),
      preservedArtifactIds: tm.getActiveArtifacts().map((a) => a.artifactId),
      rationale: `Selective local repair targeting ${orderedTargets.length} upstream dirty artifact(s) (${orderedTargets.map((a) => a.artifactId).join(", ")}) while preserving ${tm.getActiveArtifacts().length} valid artifact(s) (blastRadius=${Math.round(blastRadius * 100)}%).`,
      timestamp: nowIso,
    });
  }

  const recentChanges = tm
    .buildSummary()
    .changeEvents.slice(-4)
    .map((e) => `- [${e.kind}/${e.action}] ${e.premiseId}: ${e.summary}`)
    .join("\n");

  const dispatches: PlannedDispatch[] = [];
  for (const target of orderedTargets) {
    const origExec = executors.find((e) => e.agentKey === target.agentKey) ?? viableExecs[0] ?? executors[0]!;
    // If target was compromised via CAVEAT correlation group on its model family, prefer a distinct family!
    const compromisedByCorr = target.validityState === "correlated-compromised";
    const chosenExec = compromisedByCorr
      ? (viableExecs.find((e) => e.profile.family !== origExec.profile.family) ?? origExec)
      : origExec;

    const validDeps = [
      ...new Set(
        (target.justifications ?? [])
          .flatMap((j) => j.sourceArtifactIds)
          .map((id) => replacementByOldId.get(id) ?? id)
          .filter((id) => {
            const dep = tm.getArtifact(id);
            return Boolean(dep && isArtifactActive(dep));
          }),
      ),
    ];
    const targetPremises = [
      ...new Set(
        (target.justifications ?? [])
          .flatMap((j) => j.premiseIds)
          .filter((pid) => {
            const p = tm.getPremise(pid);
            return !p || p.status === "valid";
          }),
      ),
    ];
    if (!targetPremises.includes("req:mission")) targetPremises.push("req:mission");
    if (!targetPremises.includes("perm:workspace")) targetPremises.push("perm:workspace");

    const invalidReasons = (target.justifications ?? [])
      .map((j) => j.invalidationReason)
      .filter((r): r is string => Boolean(r));

    dispatches.push({
      agentKey: chosenExec.agentKey,
      taskTitle: `Repair ${target.artifactId}: ${target.taskTitle}`.slice(0, 120),
      instructions: [
        `Selectively repair invalidated artifact ${target.artifactId} ("${target.taskTitle}") under state epoch E${tm.getStateEpoch()}.`,
        invalidReasons.length > 0 ? `Invalidation cause(s):\n${invalidReasons.map((r) => `- ${r}`).join("\n")}` : "",
        recentChanges ? `Latest state changes:\n${recentChanges}` : "",
        `Original objective context:\n${objective}`,
      ]
        .filter(Boolean)
        .join("\n\n"),
      mode: clampModeToAccess(target.mode, effectiveAccess),
      dependsOnArtifacts: validDeps,
      verifyArtifactId: null,
      expectedOutput: "Repaired deliverable strictly valid under latest premises and permissions.",
      perspective: target.perspective ?? "Selective Repair Specialist",
      premiseIds: targetPremises,
      correlationGroup: `family:${chosenExec.profile.family}`,
      supersedesArtifactId: target.artifactId,
      costCategory: "repair",
    });
  }

  return {
    kind: "decision",
    decision: {
      thought: `Targeted local repair of ${orderedTargets.map((t) => t.artifactId).join(", ")} (blast radius ${Math.round(blastRadius * 100)}%, preserving ${tm.getActiveArtifacts().length} unaffected artifact(s)).`,
      action: "repair",
      waveGoal: `Selective Local Repair (${orderedTargets.map((t) => t.artifactId).join(", ")})`,
      dispatches,
      synthesisGuidance: null,
    },
  };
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
  const tm = new OrchestratorTruthMaintenanceGraph({
    workspaceAccess: config.workspaceAccess,
    correlationAware: config.correlationAware,
    dependencyAudit: config.dependencyAudit,
    epochFencing: config.epochFencing,
    restartBlastRadiusThreshold: config.restartBlastRadiusThreshold,
    createdAt: input.createdAt,
    initialPremises: input.initialPremises,
    promptDigest: computeSemanticDigest({ text: input.prompt }),
  });
  const hedgeController = new AdaptiveVoIHedgeController(deps.policyState);
  const regimeChoice = selectExecutionRegime({
    config,
    blueprint,
    objective: input.prompt,
    taskProfile: input.taskProfile,
  });
  tm.setRegime(regimeChoice.regime, regimeChoice.rationale);
  tm.setHedgeDriftSuspended(hedgeController.getState().hedgingSuspended);

  const budgetLedger = createBudgetLedger({
    maxTotalTokens: config.maxTotalTokens ?? null,
    maxCostUsd: config.maxCostUsd ?? null,
  });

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
    convergence: null,
    resilience: tm.buildSummary(),
    txnMode: null,
    harborSummary: null,
    budgetLedger,
    missionChecklist: [],
    hypotheses: [],
    synthesis: null,
    synthesisPath: null,
    failure: null,
    usage: { ...ZERO_USAGE },
    createdAt: input.createdAt,
    startedAt,
    endedAt: null,
  };

  let streamThrottleTimer: ReturnType<typeof setTimeout> | null = null;
  let streamLastEmittedAt = 0;
  let streamUpdatePending = false;
  const STREAM_THROTTLE_MS = 100;

  const clearStreamThrottle = (): void => {
    if (streamThrottleTimer) {
      clearTimeout(streamThrottleTimer);
      streamThrottleTimer = null;
    }
    streamUpdatePending = false;
  };

  const emitUpdate = (): void => {
    clearStreamThrottle();
    streamLastEmittedAt = deps.now();
    view.resilience = tm.buildSummary();
    view.convergence = computeConvergenceMetrics(view);
    view.synergiesTriggered = computeTriggeredSynergies(view);
    deps.onUpdate(cloneView(view));
  };

  const emitStreamUpdate = (): void => {
    const elapsed = deps.now() - streamLastEmittedAt;
    if (!streamThrottleTimer && elapsed >= STREAM_THROTTLE_MS) {
      emitUpdate();
      return;
    }
    streamUpdatePending = true;
    if (!streamThrottleTimer) {
      const waitMs = Math.max(10, STREAM_THROTTLE_MS - Math.max(0, elapsed));
      streamThrottleTimer = setTimeout(() => {
        streamThrottleTimer = null;
        if (streamUpdatePending) {
          emitUpdate();
        }
      }, waitMs);
      streamThrottleTimer.unref?.();
    }
  };

  const checkpoint = async (): Promise<void> => {
    clearStreamThrottle();
    streamLastEmittedAt = deps.now();
    view.resilience = tm.buildSummary();
    view.convergence = computeConvergenceMetrics(view);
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
  const promoteMutex = new AsyncMutex();
  const attemptedVerifyArtifactIds = new Set<string>();
  const attemptedRefineVerificationIds = new Set<string>();
  const activeLeases = new Map<string, DispatchLease>();
  const recentlyChangedArtifactIds = new Set<string>();
  const boughtHedges: Array<{
    premiseId: string;
    altPremiseId: string;
    primaryGroup: string;
    altGroup: string;
    hedgeCostTokens: number;
    estimatedBlastCostTokens: number;
    hedgeArtifactId?: string;
    protectedArtifactIds: string[];
  }> = [];
  const pendingHedgeBindings = new Map<
    string,
    {
      premiseId: string;
      primaryVersion: number;
      altPremiseId: string;
      altGroup: string;
      sourceArtifactId?: string;
      sourceStartEpoch?: number;
    }
  >();

  let attemptedHypothesisResolution = false;
  let nextArtifactNumber = 1;
  let nextDispatchNumber = 1;
  let synthesisGuidance: string | null = null;
  let hasVerificationWave = false;
  let inRestartPhase = false;
  let partialReason: string | null = null;
  let activeSynthesisAbort: AbortController | null = null;
  let synthesisInvalidatedByChange = false;
  let txnRun: TxnRunHandle | null = null;
  let runHostEscapeDetected = false;

  // Decouple wave dispatch planning capacity from concurrent execution slot semaphore so every selected
  // model can be planned in a wave while AsyncSemaphore(config.maxParallel) safely queues execution slots.
  const maxWaveDispatches = Math.max(config.maxParallel, blueprint.executors.length);
  const enforceSelectedParticipation = tm.getRegime() === "coordinated-team" && !input.taskProfile;
  const forcedParticipationAgentKeys = new Set<string>();
  let resumedWaveFloor = 0;

  const buildParticipationDispatchesForMissing = (
    missingExecs: readonly CompiledExecutorSpec[],
    existingDispatches: readonly PlannedDispatch[],
    currentBlackboard: readonly OrchestratorArtifact[],
    unavailableAgentKeys?: ReadonlySet<string>,
  ): PlannedDispatch[] => {
    const existingKeys = new Set(existingDispatches.map((d) => d.agentKey));
    const activeArtifacts = currentBlackboard.filter((a) => isArtifactActive(a));
    const primaryNonVisualArtifacts = activeArtifacts.filter((a) => a.mode !== "visual" && a.verifiedArtifactId === null);
    const recentArtifactIds = activeArtifacts.slice(-3).map((a) => a.artifactId);
    const effectiveAccess = tm.getWorkspaceAccess();

    const added: PlannedDispatch[] = [];
    for (let i = 0; i < missingExecs.length; i += 1) {
      const ex = missingExecs[i]!;
      if (existingKeys.has(ex.agentKey)) continue;
      existingKeys.add(ex.agentKey);
      const lens = ORTHOGONAL_FALLBACK_LENSES[(existingDispatches.length + i) % ORTHOGONAL_FALLBACK_LENSES.length]!;
      const mode = clampModeToAccess(ex.executionMode, effectiveAccess);
      const verifyTarget =
        ex.executionMode !== "visual" && config.verificationPolicy !== "off"
          ? ([...primaryNonVisualArtifacts]
              .reverse()
              .find((a) =>
                isIndependentVerification({
                  verifierAgentKey: ex.agentKey,
                  targetAgentKey: a.agentKey,
                  executors: blueprint.executors,
                  allowSingleExecutorSelfAudit: false,
                  unavailableAgentKeys,
                }),
              ) ?? null)
          : null;

      if (ex.executionMode === "visual") {
        added.push({
          agentKey: ex.agentKey,
          taskTitle: `${ex.role} — Visual Contribution`,
          instructions: input.prompt,
          mode,
          dependsOnArtifacts: recentArtifactIds,
          verifyArtifactId: null,
          expectedOutput: "Visual media deliverable addressing the user mission.",
        });
      } else if (verifyTarget) {
        const verifyMode: ExecutorMode =
          ex.profile.supportsTools && ex.executionMode !== "pure-inference" ? "read-only" : "pure-inference";
        added.push({
          agentKey: ex.agentKey,
          taskTitle: `${ex.role} — Independent Analysis & Audit of ${verifyTarget.artifactId}`,
          perspective: `${ex.role} · ${lens.perspective}`,
          instructions: [
            `You are a user-selected team member (${ex.callsign} · ${ex.displayLabel} · ${ex.role}) contributing an independent perspective under the lens **${lens.perspective}**.`,
            ex.profile.hasVision && ex.profile.supportsTools && verifyMode !== "pure-inference"
              ? `Inspect any relevant workspace images/scans directly using \`list_folder\` and \`read_image\` before forming conclusions.`
              : verifyMode === "pure-inference"
                ? `Answer directly from the user mission and referenced Blackboard artifacts without invoking external tools.`
                : `Inspect relevant workspace files/evidence directly to verify claims and surface independent domain insights.`,
            `Contribute your own specialist analysis of the user mission and independently audit Artifact ${verifyTarget.artifactId} (${verifyTarget.callsign}) for gaps, counterexamples, or domain-specific corrections with an explicit verification verdict.`,
            ``,
            `Mission:`,
            input.prompt,
          ].join("\n"),
          mode: clampModeToAccess(verifyMode, effectiveAccess),
          dependsOnArtifacts: recentArtifactIds.includes(verifyTarget.artifactId)
            ? recentArtifactIds
            : [...recentArtifactIds, verifyTarget.artifactId],
          verifyArtifactId: verifyTarget.artifactId,
          expectedOutput:
            "Independent specialist findings grounded in your domain strengths plus explicit verification verdict (verified / issues-found / contradicted).",
        });
      } else {
        const isPureInf = mode === "pure-inference";
        added.push({
          agentKey: ex.agentKey,
          taskTitle: `${ex.role} — ${lens.title}`,
          perspective: `${ex.role} · ${lens.perspective}`,
          instructions: [
            `You are a user-selected team member (${ex.callsign} · ${ex.displayLabel} · ${ex.role}) contributing an independent perspective under the lens **${lens.perspective}**:`,
            lens.directive,
            ex.profile.hasVision && ex.profile.supportsTools && !isPureInf
              ? `Inspect any relevant workspace images/scans directly via \`list_folder\` and \`read_image\`.`
              : isPureInf
                ? `Do NOT invoke tools; provide your specialist domain analysis directly from the mission and referenced Blackboard artifacts.`
                : `Ground your independent findings in direct workspace inspection where relevant.`,
            ``,
            `Mission:`,
            input.prompt,
          ].join("\n"),
          mode,
          dependsOnArtifacts: recentArtifactIds,
          verifyArtifactId: null,
          expectedOutput: "Clear, independent specialist findings with concrete evidence tailored to your role.",
        });
      }
    }
    return added;
  };

  const isTierCUntrustedAcp = (providerId: CompiledExecutorSpec["providerId"]): boolean =>
    providerId === "acp-custom" || providerId.startsWith("acp:");

  const VISUAL_INSPECTION_CUE_RE =
    /\b(image|images|jpeg|jpg|png|webp|gif|ct|mri|xray|x-ray|radiograph|scan|scans|slice|slices|screenshot|screenshots|visual|photo|photos|folder|directory|project)\b/i;

  const resolveEffectiveDispatchMode = (
    rawMode: ExecutorMode,
    ex: CompiledExecutorSpec,
    contextText?: string,
  ): ExecutorMode => {
    let adjustedMode = rawMode;
    if (
      rawMode === "pure-inference" &&
      ex.profile.hasVision &&
      ex.profile.supportsTools &&
      ex.executionMode !== "pure-inference" &&
      input.hasWorkspace &&
      VISUAL_INSPECTION_CUE_RE.test(contextText ?? input.prompt)
    ) {
      adjustedMode = "read-only";
      deps.log?.(
        `orchestrator: upgrading ${ex.callsign} (${ex.displayLabel}) from pure-inference to read-only so vision+tools executor can invoke read_image.`,
      );
    }
    const clamped = clampModeToAccess(adjustedMode, tm.getWorkspaceAccess());
    if (clamped === "workspace-write" && !config.allowUntrustedAcpWrites && isTierCUntrustedAcp(ex.providerId)) {
      deps.log?.(
        `orchestrator: capping Tier C ACP executor ${ex.callsign} (${ex.providerId}) from workspace-write to read-only (set allowUntrustedAcpWrites to override).`,
      );
      return "read-only";
    }
    return clamped;
  };

  const recordCalibrationOutcome = (params: {
    ex: CompiledExecutorSpec;
    mode: ExecutorMode;
    passed: boolean;
    confidence: "high" | "medium" | "low" | null;
    certainty?: OrchestratorArtifact["certainty"];
    tokens: number;
    timestamp: string;
  }): void => {
    if (!deps.recordCalibration) return;
    const domain = inferCalibrationDomain(params.mode, input.hasWorkspace, params.ex.profile.domains);
    const predictedConfidence =
      params.certainty && params.certainty.tokenCount > 0
        ? Math.max(0.05, Math.min(0.99, 1 - params.certainty.lowConfidenceRatio))
        : params.confidence === "high"
          ? 0.85
          : params.confidence === "low"
            ? 0.35
            : 0.65;
    const keys = [
      makeCalibrationKey(params.ex.providerId, params.ex.modelId, domain),
      makeCalibrationKey(params.ex.providerId, params.ex.modelId, "*"),
      makeCalibrationKey("family", params.ex.profile.family, domain),
    ];
    for (const key of keys) {
      deps.recordCalibration({
        key,
        passed: params.passed,
        predictedConfidence,
        tokens: params.tokens,
        updatedAt: params.timestamp,
      });
    }
  };

  // Hydrate persisted state when resuming an interrupted or partial run.
  if (input.resumeFromView) {
    const prior = input.resumeFromView;
    view.waves = prior.waves.map((w) => JSON.parse(JSON.stringify(w)) as OrchestratorWaveRecord);
    view.blackboard = prior.blackboard.map((a) => JSON.parse(JSON.stringify(a)) as OrchestratorArtifact);
    view.missionChecklist = (prior.missionChecklist ?? []).map((m) => ({ ...m }));
    view.hypotheses = (prior.hypotheses ?? []).map((h) => ({ ...h }));
    view.usage = prior.usage ? { ...prior.usage } : { ...ZERO_USAGE };
    view.harborSummary = prior.harborSummary ?? null;
    if (prior.budgetLedger) {
      budgetLedger.inputTokens = Math.max(0, prior.budgetLedger.inputTokens ?? 0);
      budgetLedger.outputTokens = Math.max(0, prior.budgetLedger.outputTokens ?? 0);
      budgetLedger.cachedInputTokens = Math.max(0, prior.budgetLedger.cachedInputTokens ?? 0);
      budgetLedger.totalTokens = Math.max(0, prior.budgetLedger.totalTokens ?? 0);
      budgetLedger.estimatedCostUsd = Math.max(0, prior.budgetLedger.estimatedCostUsd ?? 0);
      recordBudgetUsage(budgetLedger, {
        usage: null,
        locality: blueprint.orchestrator.locality,
        isLocalWeight: blueprint.orchestrator.profile.isLocalWeight,
        family: blueprint.orchestrator.profile.family,
      });
    } else if (prior.usage) {
      recordBudgetUsage(budgetLedger, {
        usage: prior.usage,
        locality: blueprint.orchestrator.locality,
        isLocalWeight: blueprint.orchestrator.profile.isLocalWeight,
        family: blueprint.orchestrator.profile.family,
      });
    }
    resumedWaveFloor = view.waves.reduce((max, w) => Math.max(max, w.wave), view.waves.length);
    const resumedArtById = new Map(view.blackboard.map((a) => [a.artifactId, a]));
    const depsByArtifactId = new Map<string, string[]>();
    for (const w of view.waves) {
      for (const d of w.dispatches) {
        const m = /^d(\d+)$/.exec(d.dispatchId);
        if (m) nextDispatchNumber = Math.max(nextDispatchNumber, Number(m[1]) + 1);
        const wasInterrupted = d.status === "running" || d.status === "queued";
        if (d.verifyArtifactId && !wasInterrupted && d.status !== "cancelled") {
          const verifiedTarget = resumedArtById.get(d.verifyArtifactId);
          if (
            verifiedTarget &&
            isIndependentVerification({
              verifierAgentKey: d.agentKey,
              targetAgentKey: verifiedTarget.agentKey,
              executors: blueprint.executors,
            })
          ) {
            attemptedVerifyArtifactIds.add(d.verifyArtifactId);
          }
        }
        if (d.artifactId && d.dependsOnArtifacts.length > 0) {
          depsByArtifactId.set(d.artifactId, [...d.dependsOnArtifacts]);
        }
        if (wasInterrupted) {
          d.status = "cancelled";
          d.activity = "Interrupted before resume";
        }
      }
    }
    for (const art of view.blackboard) {
      const m = /^A(\d+)$/.exec(art.artifactId);
      if (m) nextArtifactNumber = Math.max(nextArtifactNumber, Number(m[1]) + 1);
      if (
        art.verifiedArtifactId !== null &&
        !art.salvagedPartial &&
        !art.hostEscapeDetected &&
        art.harbor?.status !== "tampered"
      ) {
        const verifiedTarget = resumedArtById.get(art.verifiedArtifactId);
        if (
          verifiedTarget &&
          isIndependentVerification({
            verifierAgentKey: art.agentKey,
            targetAgentKey: verifiedTarget.agentKey,
            executors: blueprint.executors,
          })
        ) {
          hasVerificationWave = true;
        }
      }
      if (art.hostEscapeDetected) {
        runHostEscapeDetected = true;
      }
      if (isArtifactActive(art)) {
        const resSnap = tm.snapshotPremises(["req:mission", "perm:workspace"]);
        tm.registerArtifact(art, {
          premiseIds: ["req:mission", "perm:workspace"],
          premiseSnapshot: resSnap.versions,
          premiseDigests: resSnap.digests,
          dependsOnArtifacts: depsByArtifactId.get(art.artifactId) ?? [],
          correlationGroups: [`family:${art.providerId}`],
          actionFingerprint: art.actionFingerprint ?? `resumed:${art.artifactId}`,
          justificationKind: "primary",
          costCategory: art.costCategory ?? "primary",
          timestamp: art.createdAt,
        });
      }
    }
    view.wave = view.waves.length;
    deps.log?.(
      `orchestrator: resumed run ${input.runId} with ${view.waves.length} prior wave(s) and ${view.blackboard.length} artifact(s).`,
    );
  }

  const processChangeEvent = (ev: OrchestratorChangeEvent): void => {
    const prevAccess = tm.getWorkspaceAccess();
    const impact = tm.applyChangeEvent(ev);
    if (ev.kind === "permission" && (ev.newWorkspaceAccess || tm.getWorkspaceAccess() !== prevAccess)) {
      deps.onPermissionChange?.(tm.getWorkspaceAccess());
    }
    for (const id of [...impact.directlyAffectedIds, ...impact.transitivelyAffectedIds]) {
      recentlyChangedArtifactIds.add(id);
    }
    // POrchestra proactive mid-flight feedback: immediately abort invalidated or permission-violating dispatches
    // while allowing commutatively unaffected sibling workers to complete and preserve their work.
    if (config.epochFencing !== false && activeLeases.size > 0) {
      const toAbort = tm.evaluateInFlightDispatches([...activeLeases.values()], isoAt(deps.now()));
      for (const item of toAbort) {
        if (!item.lease.abortController.signal.aborted) {
          item.lease.abortController.abort({ type: "stale-midflight", reason: item.reason });
        }
      }
    }
    // If final synthesis is currently in flight and this change invalidated active artifacts,
    // downgraded permissions, or introduced an uncovered requirement, abort stale synthesis immediately
    // so the engine can re-enter recovery before re-synthesizing under the latest state epoch.
    if (
      activeSynthesisAbort !== null &&
      !activeSynthesisAbort.signal.aborted &&
      (config.recoveryPolicy ?? "adaptive") !== "off" &&
      (impact.dirtyArtifactIds.length > 0 || !tm.certifyCompletionValidity().valid)
    ) {
      synthesisInvalidatedByChange = true;
      tm.recordDecision({
        epoch: tm.getStateEpoch(),
        action: "midflight-abort",
        triggerEventId: ev.eventId,
        blastRadius: impact.blastRadius,
        affectedArtifactIds: impact.dirtyArtifactIds,
        preservedArtifactIds: impact.unaffectedArtifactIds,
        rationale: `Proactively aborted in-flight synthesis after mid-synthesis change "${ev.summary}" (epoch E${tm.getStateEpoch()}); reopening recovery before re-synthesizing.`,
        timestamp: ev.timestamp,
      });
      activeSynthesisAbort.abort({ type: "stale-midflight", reason: ev.summary });
    }
    emitUpdate();
  };

  const drainPendingChanges = (): void => {
    const pending = deps.changeSource?.drainPending() ?? [];
    for (const ev of pending) {
      processChangeEvent(ev);
    }
  };

  const unsubscribeChanges = deps.changeSource ? deps.changeSource.subscribe(processChangeEvent) : null;

  const finalizeEpisodeLearning = (): void => {
    const observedPremises = tm
      .listPremises()
      .filter((p) => p.id !== "req:mission" && p.id !== "perm:workspace")
      .map((p) => ({
        id: p.id,
        kind: p.kind,
        correlationGroup: p.correlationGroup,
        invalidated: p.status !== "valid" || p.version > 1,
      }));
    const hedgesSummary = boughtHedges.map((h) => {
      const prim = tm.getPremise(h.premiseId);
      const alt = tm.getPremise(h.altPremiseId);
      const hedgeArt = h.hedgeArtifactId ? tm.getArtifact(h.hedgeArtifactId) : undefined;
      const primaryFailed = Boolean(prim && (prim.status !== "valid" || prim.version > 1));
      const altFailed = Boolean(
        (alt && (alt.status !== "valid" || alt.version > 1)) ||
          tm.isCorrelationGroupCompromised(h.altGroup) ||
          (hedgeArt && !isArtifactActive(hedgeArt)),
      );
      const survived = h.protectedArtifactIds.some((id) => tm.getArtifact(id)?.validityState === "survived-via-alt");
      return {
        premiseId: h.premiseId,
        primaryGroup: h.primaryGroup,
        altGroup: h.altGroup,
        hedgeCostTokens: h.hedgeCostTokens,
        savedRepairTokens: survived ? h.estimatedBlastCostTokens : 0,
        primaryFailed,
        altFailed,
      };
    });
    if (observedPremises.length > 0 || hedgesSummary.length > 0) {
      hedgeController.recordEpisodeOutcome({
        observedPremises,
        hedges: hedgesSummary,
      });
      tm.setHedgeDriftSuspended(hedgeController.getState().hedgingSuspended);
    }
  };

  await checkpoint();

  try {
    deps.onEvent?.("run_started", {
      strategy: config.strategy,
      regime: tm.getRegime(),
      resumed: Boolean(input.resumeFromView),
      priorWaves: view.waves.length,
    });

    if (
      deps.txnManager &&
      deps.repoRoot &&
      input.hasWorkspace &&
      config.txnIsolation !== "off" &&
      config.workspaceAccess !== "read-only"
    ) {
      try {
        txnRun = await deps.txnManager.beginRun({
          runId: input.runId,
          repoRoot: deps.repoRoot,
          preferredMode: config.txnIsolation === "worktree" ? "git-worktree" : "auto",
          baselineTestCommand: config.harborTestCommand,
          signal,
        });
        view.txnMode = txnRun.txnMode;
        deps.onEvent?.("txn_initialized", {
          txnMode: txnRun.txnMode,
          baselineTestCount: Object.keys(txnRun.baselineTestManifest).length,
          bwrapAvailable: deps.txnManager.isBwrapAvailable(),
        });
      } catch (err) {
        deps.log?.(
          `orchestrator: transactional snapshot initialization failed (${err instanceof Error ? err.message : String(err)}); falling back to serialized in-place mode.`,
        );
        view.txnMode = "degraded-in-place";
        txnRun = null;
      }
    }

    drainPendingChanges();

    // Optional proactive preparation (canary probing or VoI-gated anticipatory substitutable evidence)
    // before committing expensive Wave 1 work when hedgePolicy is enabled.
    const hedgePolicy = config.hedgePolicy ?? "off";
    const scheduledWave1Hedges: PlannedDispatch[] = [];
    if (hedgePolicy !== "off" && tm.getRegime() !== "direct-single" && !signal.aborted) {
      const candidatePremises = tm
        .listPremises()
        .filter((p) => p.status === "valid" && (p.volatile || (p.failurePrior ?? 0) >= 0.2 || Boolean(p.substitutablePremiseId)));

      for (const prem of candidatePremises) {
        if (signal.aborted) break;
        const altPrem = prem.substitutablePremiseId ? tm.getPremise(prem.substitutablePremiseId) : null;
        const estBlast = prem.estimatedBlastCostTokens ?? 2400;
        const matchingSubtaskHedgeCost = input.taskProfile?.subtasks?.find(
          (s) => s.premiseIds.includes(prem.id) && typeof s.hedgeCostTokens === "number" && s.hedgeCostTokens > 0,
        )?.hedgeCostTokens;
        const hedgeCost = matchingSubtaskHedgeCost ?? 650;
        const canaryCost = 140;
        const prepDecision = hedgeController.decidePreparation({
          policy: hedgePolicy,
          primaryPremise: prem,
          alternativeCorrelationGroup: altPrem?.correlationGroup ?? null,
          estimatedBlastCostTokens: estBlast,
          hedgeCostTokens: hedgeCost,
          canaryCostTokens: canaryCost,
          correlationAware: config.correlationAware !== false,
        });

        if (prepDecision.action === "canary" && deps.probePremise) {
          try {
            const probeRes = await deps.probePremise(prem, signal);
            if (probeRes.supported === false) {
              tm.recordDecision({
                epoch: tm.getStateEpoch(),
                action: hedgeController.getState().hedgingSuspended ? "hedge-skip-drift" : "hedge-skip-voi",
                blastRadius: 0,
                affectedArtifactIds: [],
                preservedArtifactIds: [],
                rationale: `${prepDecision.rationale} (pre-flight canary probe unsupported for "${prem.id}"; speculative hedge skipped).`,
                timestamp: isoAt(deps.now()),
              });
            } else {
              view.phase = "probing";
              emitUpdate();
              const probeTok = probeRes.costTokens ?? canaryCost;
              tm.recordCost("canary", probeTok, 1);
              view.usage = addUsage(view.usage, {
                inputTokens: Math.round(probeTok * 0.7),
                outputTokens: Math.round(probeTok * 0.3),
                cachedInputTokens: 0,
                totalTokens: probeTok,
              });
              tm.recordDecision({
                epoch: tm.getStateEpoch(),
                action: "canary-probe",
                blastRadius: 0,
                affectedArtifactIds: [],
                preservedArtifactIds: [],
                rationale: `${prepDecision.rationale} -> probe result: ${probeRes.fresh && !probeRes.changed ? "fresh" : "STALE/CHANGED"}.`,
                timestamp: isoAt(deps.now()),
              });
              if (!probeRes.fresh || probeRes.changed) {
                processChangeEvent({
                  eventId: `canary:${prem.id}:e${tm.getStateEpoch() + 1}`,
                  kind: prem.kind,
                  premiseId: prem.id,
                  action: probeRes.newDigest ? "update" : "invalidate",
                  summary: `Proactive canary detected stale premise "${prem.id}" before fan-out.`,
                  newDigest: probeRes.newDigest,
                  correlationGroup: prem.correlationGroup,
                  correlationScope: "premise-only",
                  timestamp: isoAt(deps.now()),
                });
              }
            }
          } catch (err) {
            deps.log?.(`orchestrator: canary probe for ${prem.id} failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        } else if (prepDecision.action === "canary" && !deps.probePremise) {
          tm.recordDecision({
            epoch: tm.getStateEpoch(),
            action: hedgeController.getState().hedgingSuspended ? "hedge-skip-drift" : "hedge-skip-voi",
            blastRadius: 0,
            affectedArtifactIds: [],
            preservedArtifactIds: [],
            rationale: `${prepDecision.rationale} (no pre-flight canary probe attached; speculative hedge skipped).`,
            timestamp: isoAt(deps.now()),
          });
        } else if (prepDecision.action === "hedge" && altPrem) {
          const hedgeExec =
            blueprint.executors.find((e) => e.executionMode !== "visual" && `family:${e.profile.family}` !== prem.correlationGroup) ??
            blueprint.executors.find((e) => e.executionMode !== "visual");
          if (hedgeExec) {
            tm.recordDecision({
              epoch: tm.getStateEpoch(),
              action: "hedge-acquire",
              blastRadius: 0,
              affectedArtifactIds: [],
              preservedArtifactIds: [],
              rationale: prepDecision.rationale,
              timestamp: isoAt(deps.now()),
            });
            pendingHedgeBindings.set(prem.id, {
              premiseId: prem.id,
              primaryVersion: prem.version,
              altPremiseId: altPrem.id,
              altGroup: altPrem.correlationGroup,
            });
            boughtHedges.push({
              premiseId: prem.id,
              altPremiseId: altPrem.id,
              primaryGroup: prem.correlationGroup,
              altGroup: altPrem.correlationGroup,
              hedgeCostTokens: hedgeCost,
              estimatedBlastCostTokens: estBlast,
              protectedArtifactIds: [],
            });
            scheduledWave1Hedges.push({
              agentKey: hedgeExec.agentKey,
              taskTitle: `Hedge backup justification for ${prem.id} via ${altPrem.id}`,
              instructions: `Acquire an independent, substitutable alternative justification using "${altPrem.label}" (${altPrem.id}, domain ${altPrem.correlationGroup}) without relying on "${prem.label}" (${prem.id}). Verify whether the mission conclusions hold independently.`,
              mode: clampModeToAccess(hedgeExec.profile.supportsTools && hedgeExec.executionMode !== "pure-inference" ? "read-only" : "pure-inference", tm.getWorkspaceAccess()),
              dependsOnArtifacts: [],
              verifyArtifactId: null,
              expectedOutput: "Compact independent justification confirming core decision claims.",
              perspective: "Anticipatory Substitutable Evidence",
              premiseIds: [altPrem.id, "req:mission", "perm:workspace"],
              correlationGroup: altPrem.correlationGroup,
              costCategory: "preparation",
            });
          }
        } else if (
          prepDecision.action === "skip-correlated" ||
          prepDecision.action === "skip-voi" ||
          prepDecision.action === "skip-drift"
        ) {
          const mappedAction =
            prepDecision.action === "skip-correlated"
              ? "hedge-skip-correlated"
              : prepDecision.action === "skip-drift"
                ? "hedge-skip-drift"
                : "hedge-skip-voi";
          tm.recordDecision({
            epoch: tm.getStateEpoch(),
            action: mappedAction,
            blastRadius: 0,
            affectedArtifactIds: [],
            preservedArtifactIds: [],
            rationale: prepDecision.rationale,
            timestamp: isoAt(deps.now()),
          });
        }
      }
    }

    let waveNum = Math.max(1, view.waves.length + 1);
    let lastRestartEpoch = -1;
    let finalSynthesis: string | null = null;

    for (let synthCycle = 0; synthCycle < 3; synthCycle += 1) {
      for (; waveNum <= config.maxWaves; waveNum += 1) {
        drainPendingChanges();
        if (signal.aborted) {
          partialReason = "Run stopped by user.";
          break;
        }
        if (budgetLedger.exceeded && view.blackboard.length > 0) {
          deps.log?.(`orchestrator: halting before wave ${waveNum} — ${budgetLedger.exceededReason}`);
          partialReason = budgetLedger.exceededReason ?? "Budget limit reached.";
          deps.onEvent?.("budget_exceeded", {
            wave: waveNum,
            totalTokens: budgetLedger.totalTokens,
            estimatedCostUsd: budgetLedger.estimatedCostUsd,
            reason: partialReason,
          });
          break;
        }

        // Run REVISE implicit-dependency audit after prior waves when changes/repairs occurred.
        if (waveNum > 1 && recentlyChangedArtifactIds.size > 0) {
          tm.auditImplicitDependencies([...recentlyChangedArtifactIds], isoAt(deps.now()));
          recentlyChangedArtifactIds.clear();
        }

        view.wave = waveNum;
        view.phase = "planning";
        emitUpdate();

        let decision: OrchestratorWaveDecision | null = null;
        let planError: string | null = null;

        // 1. Check if deterministic change-recovery (local repair / restart / simplify / new requirement)
        //    should run immediately without burning extra Lead planning calls on dirty artifacts.
        const dirtyBeforeWave = tm.getDirtyPrimaryArtifacts();
        const uncoveredReqsBeforeWave = tm.getUncoveredRequirements();
        if (
          waveNum > 1 &&
          (dirtyBeforeWave.length > 0 || uncoveredReqsBeforeWave.length > 0) &&
          (config.recoveryPolicy ?? "adaptive") !== "off"
        ) {
          const autoRec = buildAutoRecoveryWaveDecision({
            tm,
            view,
            executors: blueprint.executors,
            objective: input.prompt,
            maxDispatches: maxWaveDispatches,
            nowIso: isoAt(deps.now()),
          });
          if (autoRec?.kind === "replan-restart") {
            hasVerificationWave = false;
            inRestartPhase = true;
            forcedParticipationAgentKeys.clear();
            // Sync superseded Blackboard & resilience telemetry BEFORE Lead planning / peer-handoff reads it!
            emitUpdate();
          } else if (autoRec?.kind === "decision") {
            decision = autoRec.decision;
          }
        }

        // 2. Direct single-agent regime: bypass permanent Lead orchestrator planning completely!
        if (!decision && tm.getRegime() === "direct-single") {
          const primaryExec = regimeChoice.primaryExecutor ?? blueprint.executors[0]!;
          const activePrimary = tm.getActiveArtifacts().filter((a) => a.verifiedArtifactId === null);
          const dirtySingle = tm.getDirtyPrimaryArtifacts();
          if (activePrimary.length > 0 && dirtySingle.length === 0 && tm.certifyCompletionValidity().valid) {
            decision = {
              thought: "Direct single-agent deliverable is valid under the latest state epoch; skipping Lead synthesis.",
              action: "synthesize",
              waveGoal: "Direct Single-Agent Completion",
              dispatches: [],
              synthesisGuidance: null,
            };
          } else {
            const supersedesId = dirtySingle[0]?.artifactId ?? null;
            const isRepairingPrior = supersedesId !== null || activePrimary.length > 0;
            const validPremiseIds = tm
              .listPremises()
              .filter((p) => p.status === "valid")
              .map((p) => p.id);
            decision = {
              thought: !isRepairingPrior
                ? `Executing directly via ${primaryExec.callsign} (direct-single regime; zero Lead planning overhead).`
                : `Re-executing directly via ${primaryExec.callsign} under state epoch E${tm.getStateEpoch()}.`,
              action: isRepairingPrior ? "repair" : "dispatch",
              waveGoal: !isRepairingPrior
                ? "Direct Single-Agent Execution"
                : `Direct Single-Agent Recovery (E${tm.getStateEpoch()})`,
              dispatches: [
                {
                  agentKey: primaryExec.agentKey,
                  taskTitle: primaryExec.role,
                  instructions: input.prompt,
                  mode: clampModeToAccess(primaryExec.executionMode, tm.getWorkspaceAccess()),
                  dependsOnArtifacts: [],
                  verifyArtifactId: null,
                  expectedOutput: "Complete, verified answer valid under latest premises and permissions.",
                  premiseIds: validPremiseIds,
                  correlationGroup: `family:${primaryExec.profile.family}`,
                  ...(supersedesId ? { supersedesArtifactId: supersedesId } : {}),
                  costCategory: isRepairingPrior ? "repair" : "primary",
                },
              ],
              synthesisGuidance: null,
            };
          }
        }

        // 3. Coordinator-free flat peer-handoff regime: deterministic 2-stage pipeline without Lead plan calls!
        if (!decision && tm.getRegime() === "peer-handoff") {
          const activePrimary = tm
            .getActiveArtifacts()
            .filter((a) => a.verifiedArtifactId === null && a.costCategory !== "preparation");
          const nonTool = blueprint.executors.find((e) => !e.profile.supportsTools && e.executionMode !== "visual") ?? null;
          const toolExec =
            blueprint.executors.find((e) => e.profile.supportsTools && e.executionMode !== "visual") ?? blueprint.executors[0]!;
          const visGen = blueprint.executors.find((e) => e.profile.visualCapabilities.includes("image-generation")) ?? null;
          const visUp = blueprint.executors.find((e) => isPureVisualUpscaler(e)) ?? null;
          const stage1 = visGen ?? toolExec;
          const stage2 =
            visUp ??
            nonTool ??
            blueprint.executors.find((e) => e.agentKey !== stage1.agentKey && e.executionMode !== "visual") ??
            null;
          const validPremiseIds = tm
            .listPremises()
            .filter((p) => p.status === "valid")
            .map((p) => p.id);

          if (activePrimary.length === 0) {
            decision = {
              thought: inRestartPhase
                ? `Coordinator-free peer handoff Stage 1 clean restart via ${stage1.callsign} under epoch E${tm.getStateEpoch()}.`
                : `Coordinator-free peer handoff Stage 1 via ${stage1.callsign} (skipping permanent Lead planner).`,
              action: inRestartPhase ? "restart" : "dispatch",
              waveGoal: `Peer Handoff Stage 1 (${stage1.callsign})`,
              dispatches: [
                {
                  agentKey: stage1.agentKey,
                  taskTitle: `Stage 1: ${stage1.role}`,
                  instructions: input.prompt,
                  mode: clampModeToAccess(stage1.executionMode, tm.getWorkspaceAccess()),
                  dependsOnArtifacts: [],
                  verifyArtifactId: null,
                  expectedOutput: "Structured primary artifact ready for downstream peer handoff.",
                  premiseIds: validPremiseIds,
                  correlationGroup: `family:${stage1.profile.family}`,
                  costCategory: inRestartPhase ? "restart" : "primary",
                },
              ],
              synthesisGuidance: null,
            };
            inRestartPhase = false;
          } else if (stage2 && !activePrimary.some((a) => a.agentKey === stage2.agentKey)) {
            const srcArt = activePrimary[activePrimary.length - 1]!;
            decision = {
              thought: `Coordinator-free peer handoff Stage 2: routing ${srcArt.artifactId} directly to ${stage2.callsign}.`,
              action: "dispatch",
              waveGoal: `Peer Handoff Stage 2 (${stage2.callsign})`,
              dispatches: [
                {
                  agentKey: stage2.agentKey,
                  taskTitle: `Stage 2: ${stage2.role}`,
                  instructions: `Build directly on artifact ${srcArt.artifactId} to fulfill the user mission:\n${input.prompt}`,
                  mode: clampModeToAccess(stage2.executionMode, tm.getWorkspaceAccess()),
                  dependsOnArtifacts: [srcArt.artifactId],
                  verifyArtifactId: null,
                  expectedOutput: "Final downstream specialist deliverable.",
                  premiseIds: validPremiseIds,
                  correlationGroup: `family:${stage2.profile.family}`,
                  costCategory: "primary",
                },
              ],
              synthesisGuidance: null,
            };
          } else if (activePrimary.length > 0 && tm.certifyCompletionValidity().valid) {
            decision = {
              thought: "Coordinator-free peer handoff completed with valid artifacts under latest state.",
              action: "synthesize",
              waveGoal: "Peer Handoff Completion",
              dispatches: [],
              synthesisGuidance: null,
            };
          }
        }

      // 4. Standard Coordinated-Team Lead planning call (preserved for existing strategies & complex parallel work).
      const currentUnavailableAgentKeys = getUnavailableExecutorKeys(view.waves, view.blackboard, resumedWaveFloor);
      if (!decision) {
        const knownArtifactIds = new Set(view.blackboard.map((a) => a.artifactId));
        const artifactAuthors = new Map(view.blackboard.map((a) => [a.artifactId, a.agentKey]));
        const waveJsonSchema = buildOrchestratorWaveJsonSchema(blueprint.executors);
        const planPrompt = buildOrchestratorWavePrompt({
          blueprint,
          config: { ...config, workspaceAccess: tm.getWorkspaceAccess() },
          objective: input.prompt,
          waveNumber: waveNum,
          maxWaves: config.maxWaves,
          waves: view.waves,
          blackboard: view.blackboard,
          workspaceSnapshot: input.workspaceSnapshot,
          threadContext: input.threadContext,
          hasVerified: hasVerificationWave,
          convergence: view.convergence,
          resilience: view.resilience,
          missionChecklist: view.missionChecklist,
          hypotheses: view.hypotheses,
        });

        try {
          const firstRes = await deps.callOrchestrator({
            kind: "plan",
            prompt: planPrompt,
            orchestrator: blueprint.orchestrator,
            executors: blueprint.executors,
            jsonSchema: waveJsonSchema,
            timeoutMs: config.orchestratorTimeoutMs,
            signal,
            expectJsonSchema: true,
          });
          if (firstRes.usage) {
            view.usage = addUsage(view.usage, firstRes.usage);
            recordBudgetUsage(budgetLedger, {
              usage: firstRes.usage,
              locality: blueprint.orchestrator.locality,
              isLocalWeight: blueprint.orchestrator.profile.isLocalWeight,
              family: blueprint.orchestrator.profile.family,
            });
            tm.recordCost("coordination", firstRes.usage.totalTokens, 1);
          } else {
            tm.recordCost("coordination", 0, 1);
          }

          const parsedFirst = parseWaveDecision(firstRes.text, {
            executors: blueprint.executors,
            knownArtifactIds,
            artifactAuthors,
            unavailableAgentKeys: currentUnavailableAgentKeys,
            workspaceAccess: tm.getWorkspaceAccess(),
            maxDispatches: maxWaveDispatches,
          });
          if (parsedFirst.ok) {
            decision = parsedFirst.value;
          } else {
            deps.log?.(`orchestrator: wave ${waveNum} plan parse failed (${parsedFirst.reason}); retrying with nudge.`);
            const retryRes = await deps.callOrchestrator({
              kind: "plan",
              prompt: `${planPrompt}\n\n${WAVE_RETRY_NUDGE}\nRejection reason: ${parsedFirst.reason}`,
              orchestrator: blueprint.orchestrator,
              executors: blueprint.executors,
              jsonSchema: waveJsonSchema,
              timeoutMs: config.orchestratorTimeoutMs,
              signal,
              expectJsonSchema: true,
            });
            if (retryRes.usage) {
              view.usage = addUsage(view.usage, retryRes.usage);
              recordBudgetUsage(budgetLedger, {
                usage: retryRes.usage,
                locality: blueprint.orchestrator.locality,
                isLocalWeight: blueprint.orchestrator.profile.isLocalWeight,
                family: blueprint.orchestrator.profile.family,
              });
              tm.recordCost("coordination", retryRes.usage.totalTokens, 1);
            } else {
              tm.recordCost("coordination", 0, 1);
            }
            const parsedRetry = parseWaveDecision(retryRes.text, {
              executors: blueprint.executors,
              knownArtifactIds,
              artifactAuthors,
              unavailableAgentKeys: currentUnavailableAgentKeys,
              workspaceAccess: tm.getWorkspaceAccess(),
              maxDispatches: maxWaveDispatches,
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
      }

      if (signal.aborted) {
        partialReason = "Run stopped by user.";
        break;
      }

      if (!decision) {
        if (waveNum === 1) {
          deps.log?.(`orchestrator: falling back to complementary Wave 1 fan-out (${planError ?? "invalid plan"}).`);
          decision = buildFallbackWave1Dispatches(input.prompt, blueprint.executors, maxWaveDispatches);
        } else {
          // Deterministic Convergence Controller fallback: if Lead planning JSON fails on Wave 2+ while
          // high-value verification, contradiction resolution, or selected-executor participation is pending,
          // execute it cleanly rather than aborting!
          let deterministicFallback: OrchestratorWaveDecision | null = null;
          if (config.verificationPolicy !== "off" && view.blackboard.length > 0 && waveNum <= config.maxWaves) {
            const autoRefine = buildAutoRefinementDecision(view, blueprint.executors, attemptedRefineVerificationIds, {
              includeIssuesFound: config.strategy === "emergent-convergence" || config.verificationPolicy === "strict",
              maxDispatches: maxWaveDispatches,
            });
            if (autoRefine) {
              attemptedRefineVerificationIds.add(autoRefine.addressedVerificationId);
              deterministicFallback = autoRefine.decision;
            } else if (
              !hasVerificationWave &&
              (config.verificationPolicy === "strict" || config.strategy === "emergent-convergence")
            ) {
              deterministicFallback = buildAutoVerificationDecision(view.blackboard, blueprint.executors, {
                onlyCertaintyUncertain: false,
                attemptedVerifyArtifactIds,
                unavailableAgentKeys: currentUnavailableAgentKeys,
                maxDispatches: maxWaveDispatches,
              });
            }
          }
          if (
            !deterministicFallback &&
            enforceSelectedParticipation &&
            !budgetLedger.exceeded &&
            view.blackboard.length > 0 &&
            waveNum <= config.maxWaves
          ) {
            const missingOnPlanFailure = getUnutilizedSelectedExecutors({
              executors: blueprint.executors,
              blackboard: view.blackboard,
              waves: view.waves,
              excludeAttemptedKeys: forcedParticipationAgentKeys,
              excludeFailed: true,
              minWaveExclusive: resumedWaveFloor,
            });
            if (missingOnPlanFailure.length > 0) {
              const addedDispatches = buildParticipationDispatchesForMissing(
                missingOnPlanFailure,
                [],
                view.blackboard,
                currentUnavailableAgentKeys,
              );
              if (addedDispatches.length > 0) {
                for (const d of addedDispatches) forcedParticipationAgentKeys.add(d.agentKey);
                const missingNames = missingOnPlanFailure.map((e) => e.callsign).join(", ");
                deterministicFallback = {
                  thought: `Wave ${waveNum} planning failed (${planError ?? "invalid JSON"}); Convergence Controller engaging unutilized selected executor(s): ${missingNames}.`,
                  action: addedDispatches.some((d) => d.verifyArtifactId !== null) ? "verify" : "dispatch",
                  waveGoal: `Selected Team Participation (${missingNames})`,
                  dispatches: addedDispatches,
                  synthesisGuidance: null,
                };
              }
            }
          }
          if (deterministicFallback) {
            deps.log?.(
              `orchestrator: wave ${waveNum} plan failed (${planError ?? "invalid JSON"}); Convergence Controller engaging deterministic ${deterministicFallback.action} wave.`,
            );
            decision = deterministicFallback;
          } else {
            const currentConv = computeConvergenceMetrics(view);
            const hasVerifiedCleanProgress =
              hasVerificationWave &&
              view.waves.length >= 2 &&
              view.blackboard.length >= 2 &&
              currentConv.unresolvedContradictions === 0;
            if (hasVerifiedCleanProgress) {
              deps.log?.(
                `orchestrator: wave ${waveNum} plan failed (${planError ?? "invalid JSON"}) after ${view.waves.length} verified waves (convergence ${currentConv.score}%); Convergence Controller advancing cleanly to synthesis.`,
              );
              decision = {
                thought: `Convergence Controller: ${view.waves.length} waves completed with verification and zero unresolved contradictions (${currentConv.score}%); advancing cleanly to final synthesis.`,
                action: "synthesize",
                waveGoal: "Emergent Final Synthesis",
                dispatches: [],
                synthesisGuidance:
                  "Synthesize all verified and refined Blackboard artifacts using certainty-weighted evidence arbitration, noting any remaining open uncertainties explicitly.",
                convergenceAssessment: currentConv.rationale,
              };
            } else {
              view.wave = view.waves.length;
              partialReason = `Wave ${waveNum} planning failed (${planError ?? "invalid JSON"}); proceeding to synthesis.`;
              break;
            }
          }
        }
      }

      // Attach scheduled Wave 1 anticipatory hedges alongside Wave 1 primary dispatches so backup
      // justifications are acquired BEFORE mid-run invalidation hits!
      if (waveNum === 1 && scheduledWave1Hedges.length > 0 && decision.action === "dispatch") {
        decision = {
          ...decision,
          dispatches: [...decision.dispatches, ...scheduledWave1Hedges],
        };
        scheduledWave1Hedges.length = 0;
      }

      // Persist Lead's live mission checklist and Popperian hypothesis ledger across waves.
      if (decision.missionChecklist && decision.missionChecklist.length > 0) {
        view.missionChecklist = mergeMissionChecklist(view.missionChecklist, decision.missionChecklist);
      }
      if (decision.hypotheses && decision.hypotheses.length > 0) {
        view.hypotheses = mergeHypotheses(view.hypotheses, decision.hypotheses);
      }

      // Before allowing synthesis, drain any newly arrived changes and run implicit dependency audit!
      if (decision.action === "synthesize") {
        drainPendingChanges();
        if (recentlyChangedArtifactIds.size > 0) {
          tm.auditImplicitDependencies([...recentlyChangedArtifactIds], isoAt(deps.now()));
          recentlyChangedArtifactIds.clear();
        }
        if (
          (tm.getDirtyPrimaryArtifacts().length > 0 || tm.getUncoveredRequirements().length > 0) &&
          waveNum <= config.maxWaves &&
          (config.recoveryPolicy ?? "adaptive") !== "off"
        ) {
          const autoRec = buildAutoRecoveryWaveDecision({
            tm,
            view,
            executors: blueprint.executors,
            objective: input.prompt,
            maxDispatches: maxWaveDispatches,
            nowIso: isoAt(deps.now()),
          });
          if (autoRec?.kind === "replan-restart") {
            hasVerificationWave = false;
            inRestartPhase = true;
            forcedParticipationAgentKeys.clear();
            emitUpdate();
            if (lastRestartEpoch !== tm.getStateEpoch()) {
              lastRestartEpoch = tm.getStateEpoch();
              // Re-plan cleanly in the SAME wave slot without burning maxWaves or exiting at waveNum === maxWaves!
              waveNum -= 1;
              continue;
            }
          } else if (autoRec?.kind === "decision") {
            decision = autoRec.decision;
          }
        }
      }

      // Enforce cross-model verification AND closed-loop reflexive refinement/debate before synthesizing:
      const activeBoardForVerify = view.blackboard.filter((a) => isArtifactActive(a));
      const unresolvedVerifications = findUnresolvedVerifications(view);
      const hasUnverifiedPostResolutionArtifact = unresolvedVerifications.some((uv) =>
        activeBoardForVerify.some((later) => {
          if (later.wave <= uv.wave || later.salvagedPartial || later.verdict !== null || later.mode === "visual") {
            return false;
          }
          if (attemptedVerifyArtifactIds.has(later.artifactId)) return false;
          if (
            activeBoardForVerify.some(
              (vv) =>
                vv.verifiedArtifactId === later.artifactId &&
                isIndependentVerification({
                  verifierAgentKey: vv.agentKey,
                  targetAgentKey: later.agentKey,
                  executors: blueprint.executors,
                  unavailableAgentKeys: currentUnavailableAgentKeys,
                }),
            )
          ) {
            return false;
          }
          const depsList = view.waves
            .flatMap((w) => w.dispatches)
            .find((d) => d.artifactId === later.artifactId)?.dependsOnArtifacts;
          if (!depsList) return false;
          return depsList.includes(uv.artifactId) || (uv.verifiedArtifactId !== null && depsList.includes(uv.verifiedArtifactId));
        }),
      );
      const priorityVerifyIds = new Set<string>();
      for (const a of activeBoardForVerify) {
        if (
          a.mode === "visual" ||
          a.verdict !== null ||
          attemptedVerifyArtifactIds.has(a.artifactId) ||
          activeBoardForVerify.some(
            (v) =>
              v.verifiedArtifactId === a.artifactId &&
              isIndependentVerification({
                verifierAgentKey: v.agentKey,
                targetAgentKey: a.agentKey,
                executors: blueprint.executors,
                unavailableAgentKeys: currentUnavailableAgentKeys,
              }),
          )
        ) {
          continue;
        }
        if (
          a.certainty?.shouldVerify === true ||
          a.hostEscapeDetected ||
          a.harbor?.status === "tampered" ||
          a.harbor?.status === "failed"
        ) {
          priorityVerifyIds.add(a.artifactId);
          continue;
        }
        if (config.verificationPolicy === "auto" && deps.getCalibration && blueprint.capabilities.hasCrossFamilyVerification) {
          const exSpec = executorByKey.get(a.agentKey);
          if (exSpec) {
            const isCodingWrite = a.mode === "workspace-write" && a.filesModified.length > 0;
            const highStakes = Boolean(input.taskProfile?.highStakes);
            const domain = inferCalibrationDomain(a.mode, input.hasWorkspace, exSpec.profile.domains);
            const posterior = computeCompetencePosterior({
              exact: deps.getCalibration(makeCalibrationKey(exSpec.providerId, exSpec.modelId, domain)),
              modelFallback: deps.getCalibration(makeCalibrationKey(exSpec.providerId, exSpec.modelId, "*")),
              familyFallback: deps.getCalibration(makeCalibrationKey("family", exSpec.profile.family, domain)),
            });
            const hasRiskSignal =
              isCodingWrite ||
              highStakes ||
              a.confidence === "low" ||
              Boolean(a.verdictParseFallback) ||
              Boolean(a.taintTags?.length) ||
              Boolean(a.certainty) ||
              !posterior.coldStartLocked;
            if (hasRiskSignal) {
              const voc = evaluateVerificationVoC({
                posterior,
                certainty: a.certainty ?? null,
                harbor: a.harbor ?? null,
                highStakes,
                isCodingWrite,
              });
              if (voc.shouldVerify) {
                priorityVerifyIds.add(a.artifactId);
              }
            }
          }
        }
      }
      const hasUnauditedUncertainArtifact = priorityVerifyIds.size > 0;
      if (
        decision.action === "synthesize" &&
        config.verificationPolicy !== "off" &&
        !budgetLedger.exceeded &&
        activeBoardForVerify.length > 0 &&
        waveNum <= config.maxWaves &&
        (((config.verificationPolicy === "strict" || config.strategy === "emergent-convergence") &&
          (!hasVerificationWave || hasUnverifiedPostResolutionArtifact)) ||
          hasUnauditedUncertainArtifact)
      ) {
        const onlyCertaintyUncertain =
          (config.verificationPolicy !== "strict" && config.strategy !== "emergent-convergence") ||
          (hasVerificationWave && !hasUnverifiedPostResolutionArtifact);
        const autoVerify = buildAutoVerificationDecision(activeBoardForVerify, blueprint.executors, {
          onlyCertaintyUncertain,
          priorityArtifactIds: priorityVerifyIds,
          attemptedVerifyArtifactIds,
          unavailableAgentKeys: currentUnavailableAgentKeys,
          maxDispatches: maxWaveDispatches,
        });
        if (autoVerify) {
          decision = autoVerify;
        }
      }

      if (
        decision.action === "synthesize" &&
        config.verificationPolicy !== "off" &&
        activeBoardForVerify.length > 0 &&
        waveNum <= config.maxWaves
      ) {
        const autoRefine = buildAutoRefinementDecision(view, blueprint.executors, attemptedRefineVerificationIds, {
          includeIssuesFound: config.strategy === "emergent-convergence" || config.verificationPolicy === "strict",
          maxDispatches: maxWaveDispatches,
        });
        if (autoRefine) {
          attemptedRefineVerificationIds.add(autoRefine.addressedVerificationId);
          decision = autoRefine.decision;
        }
      }

      if (
        decision.action === "synthesize" &&
        config.strategy === "emergent-convergence" &&
        !attemptedHypothesisResolution &&
        waveNum <= config.maxWaves
      ) {
        const autoHyp = buildAutoHypothesisResolutionDecision(view, blueprint.executors, maxWaveDispatches);
        if (autoHyp) {
          attemptedHypothesisResolution = true;
          decision = autoHyp;
        }
      }

      // Selected-executor participation Exit Path 3 (premature synthesize):
      // Before allowing synthesis in interactive coordinated-team runs, ensure every eligible user-selected
      // executor has participated (excluding models that already failed in this run or were already force-dispatched).
      if (
        decision.action === "synthesize" &&
        enforceSelectedParticipation &&
        !budgetLedger.exceeded &&
        view.blackboard.length > 0 &&
        waveNum <= config.maxWaves
      ) {
        const missingSelected = getUnutilizedSelectedExecutors({
          executors: blueprint.executors,
          blackboard: view.blackboard,
          waves: view.waves,
          excludeAttemptedKeys: forcedParticipationAgentKeys,
          excludeFailed: true,
          minWaveExclusive: resumedWaveFloor,
        });
        if (missingSelected.length > 0) {
          const addedDispatches = buildParticipationDispatchesForMissing(
            missingSelected,
            [],
            view.blackboard,
            currentUnavailableAgentKeys,
          );
          if (addedDispatches.length > 0) {
            for (const d of addedDispatches) forcedParticipationAgentKeys.add(d.agentKey);
            const missingNames = missingSelected.map((e) => e.callsign).join(", ");
            deps.log?.(
              `orchestrator: wave ${waveNum} blocked premature synthesis — dispatching unutilized selected executor(s): ${missingNames}.`,
            );
            decision = {
              thought: `Ensuring full selected-team participation before synthesis: dispatching unutilized executor(s) ${missingNames}.`,
              action: addedDispatches.some((d) => d.verifyArtifactId !== null) ? "verify" : "dispatch",
              waveGoal: `Selected Team Participation (${missingNames})`,
              dispatches: addedDispatches,
              synthesisGuidance: null,
            };
          }
        }
      }

      if (decision.action === "synthesize") {
        synthesisGuidance = decision.synthesisGuidance;
        const activePrimaryCount = tm
          .getActiveArtifacts()
          .filter((a) => a.verifiedArtifactId === null && a.costCategory !== "preparation").length;
        if (waveNum === 1 && view.blackboard.length === 0) {
          // Ensure at least one executor contributes when the user explicitly ran Orchestrator Mode.
          decision = buildFallbackWave1Dispatches(input.prompt, blueprint.executors, maxWaveDispatches);
        } else if (
          activePrimaryCount === 0 &&
          (config.recoveryPolicy ?? "adaptive") !== "off" &&
          waveNum <= config.maxWaves &&
          tm.getStateEpoch() > 1
        ) {
          // Guard against premature synthesis when mid-run invalidation/abort left zero active primary artifacts
          // (e.g. only anticipatory preparation hedges or superseded artifacts remain on the Blackboard).
          const fallbackPrimary = buildFallbackWave1Dispatches(input.prompt, blueprint.executors, maxWaveDispatches);
          const effectiveAccess = tm.getWorkspaceAccess();
          const validIds = tm
            .listPremises()
            .filter((p) => p.status === "valid")
            .map((p) => p.id);
          tm.recordDecision({
            epoch: tm.getStateEpoch(),
            action: "local-repair",
            blastRadius: 1,
            affectedArtifactIds: [],
            preservedArtifactIds: tm.getActiveArtifacts().map((a) => a.artifactId),
            rationale: `Blocked premature synthesis at epoch E${tm.getStateEpoch()} because zero active primary artifacts exist under the latest state; dispatching fresh primary wave.`,
            timestamp: isoAt(deps.now()),
          });
          decision = {
            ...fallbackPrimary,
            action: "repair",
            waveGoal: `Primary Execution Under Latest Epoch (E${tm.getStateEpoch()})`,
            thought: `Blocked premature synthesis: zero valid active primary artifacts exist under epoch E${tm.getStateEpoch()}; executing fresh primary work before synthesizing.`,
            dispatches: fallbackPrimary.dispatches.map((d) => ({
              ...d,
              mode: clampModeToAccess(d.mode, effectiveAccess),
              premiseIds: validIds,
              costCategory: "repair" as const,
            })),
          };
        } else {
          view.wave = view.waves.length;
          break;
        }
      }

      // Selected-executor participation Exit Paths 1 & 2:
      // - fast-delegate (exits immediately after the executed wave, including Wave 1 or resumed/recovered waves)
      // - final-wave exhaustion (waveNum === config.maxWaves, last chance before synthesis)
      // Preserves staged Wave 1 -> Wave 2 pipelines in adaptive/pipeline-verify when waveNum < config.maxWaves.
      if (
        enforceSelectedParticipation &&
        !budgetLedger.exceeded &&
        decision.action !== "synthesize" &&
        (config.strategy === "fast-delegate" || waveNum === config.maxWaves)
      ) {
        const plannedAgentKeys = new Set(decision.dispatches.map((d) => d.agentKey));
        const missingForFinalExit = getUnutilizedSelectedExecutors({
          executors: blueprint.executors,
          blackboard: view.blackboard,
          waves: view.waves,
          excludeAttemptedKeys: forcedParticipationAgentKeys,
          excludeFailed: true,
          minWaveExclusive: resumedWaveFloor,
        }).filter((e) => !plannedAgentKeys.has(e.agentKey));
        if (missingForFinalExit.length > 0) {
          const addedDispatches = buildParticipationDispatchesForMissing(
            missingForFinalExit,
            decision.dispatches,
            view.blackboard,
            currentUnavailableAgentKeys,
          );
          if (addedDispatches.length > 0) {
            for (const d of addedDispatches) forcedParticipationAgentKeys.add(d.agentKey);
            const missingNames = missingForFinalExit.map((e) => e.callsign).join(", ");
            deps.log?.(
              `orchestrator: wave ${waveNum} (${config.strategy === "fast-delegate" ? "fast-delegate" : "final wave"}) appended unutilized selected executor(s): ${missingNames}.`,
            );
            decision = {
              ...decision,
              dispatches: [...decision.dispatches, ...addedDispatches],
            };
          }
        }
      }

      if (decision.action === "restart") {
        // Explicit Lead-initiated restart supersedes stale prior work.
        if (tm.getActiveArtifacts().length > 0) {
          tm.supersedeAllForRestart(decision.thought || "Lead initiated clean-slate restart.", isoAt(deps.now()));
        }
        hasVerificationWave = false;
        forcedParticipationAgentKeys.clear();
      }

      const waveKind: OrchestratorWaveRecord["kind"] =
        decision.action === "verify"
          ? "verify"
          : decision.action === "repair"
            ? "repair"
            : decision.action === "hedge"
              ? "hedge"
              : decision.action === "restart" || (inRestartPhase && decision.action === "dispatch")
                ? "restart"
                : decision.action === "refine"
                  ? "refine"
                  : decision.action === "debate"
                    ? "debate"
                    : decision.dispatches.some((d) => d.verifyArtifactId !== null)
                      ? "verify"
                      : "dispatch";
      for (const d of decision.dispatches) {
        if (d.verifyArtifactId) attemptedVerifyArtifactIds.add(d.verifyArtifactId);
      }

      const defaultWaveCostCategory: OrchestratorCostCategory =
        waveKind === "verify"
          ? "verification"
          : waveKind === "repair" || waveKind === "refine" || waveKind === "debate"
            ? "repair"
            : waveKind === "hedge"
              ? "preparation"
              : waveKind === "restart"
                ? "restart"
                : "primary";

      const validPremisesNow = tm
        .listPremises()
        .filter((p) => p.status === "valid")
        .map((p) => p.id);

      const plannedDigestsByDispatch = new Map<string, Record<string, string>>();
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
          const effectiveMode = resolveEffectiveDispatchMode(
            d.mode,
            ex,
            `${d.taskTitle}\n${d.instructions}\n${input.prompt}`,
          );
          const isolationTier = classifyProviderIsolationProfile(ex.providerId, {
            bwrapAvailable: deps.txnManager?.isBwrapAvailable() ?? false,
          }).tier;
          const rawPremiseIds = d.premiseIds && d.premiseIds.length > 0 ? [...d.premiseIds] : [...validPremisesNow];
          // Drop already-invalidated/revoked premises from earlier epochs when launching fresh/restarted dispatches.
          const premiseIds = rawPremiseIds.filter((pid) => {
            const p = tm.getPremise(pid);
            return !p || p.status === "valid";
          });
          if (premiseIds.length === 0) premiseIds.push("req:mission", "perm:workspace");
          const snap = tm.snapshotPremises(premiseIds);
          plannedDigestsByDispatch.set(dispatchId, snap.digests);
          const corrGroup = d.correlationGroup ?? `family:${ex.profile.family}`;
          const isolatedWorktree = Boolean(
            effectiveMode === "workspace-write" &&
              txnRun &&
              txnRun.txnMode !== "degraded-in-place" &&
              deps.txnManager,
          );
          const fp = computeActionFingerprint({
            taskTitle: d.taskTitle,
            mode: effectiveMode,
            premiseSnapshot: snap.versions,
            agentKey: ex.agentKey,
            perspective: d.perspective ?? null,
            dependsOnArtifacts: d.dependsOnArtifacts,
            verifyArtifactId: d.verifyArtifactId,
            hedgeForArtifactId: d.hedgeForArtifactId ?? null,
            supersedesArtifactId: d.supersedesArtifactId ?? null,
            isolatedWorktree,
          });
          const dispatchCostCategory: OrchestratorCostCategory =
            d.costCategory ??
            (d.verifyArtifactId != null
              ? "verification"
              : d.supersedesArtifactId != null
                ? "repair"
                : d.hedgeForArtifactId != null
                  ? "preparation"
                  : defaultWaveCostCategory);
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
            mode: effectiveMode,
            taskTitle: d.taskTitle,
            instructions: d.instructions,
            dependsOnArtifacts: [...d.dependsOnArtifacts],
            verifyArtifactId: d.verifyArtifactId,
            expectedOutput: d.expectedOutput,
            ...(d.perspective ? { perspective: d.perspective } : {}),
            premiseIds,
            correlationGroup: corrGroup,
            ...(d.supersedesArtifactId ? { supersedesArtifactId: d.supersedesArtifactId } : {}),
            ...(d.hedgeForArtifactId ? { hedgeForArtifactId: d.hedgeForArtifactId } : {}),
            startEpoch: tm.getStateEpoch(),
            premiseSnapshot: snap.versions,
            actionFingerprint: fp,
            costCategory: dispatchCostCategory,
            isolationTier,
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
      view.phase =
        waveKind === "verify"
          ? "verifying"
          : waveKind === "repair" || waveKind === "restart"
            ? "repairing"
            : waveKind === "refine"
              ? "refining"
              : waveKind === "debate"
                ? "debating"
                : waveKind === "hedge"
                  ? "probing"
                  : "executing";
      await checkpoint();

      const partialSalvageCandidates = new Map<string, { text: string; toolTrace: string[]; filesModified?: string[]; filesRead?: string[]; mediaMarkdown?: string[] }>();
      const pendingWavePromotions: Array<{
        rec: OrchestratorDispatchRecord;
        artifact: OrchestratorArtifact;
        candidate: CandidatePatchBundle;
      }> = [];

      const executeSingleDispatch = async (rec: OrchestratorDispatchRecord, isSerialRetry = false): Promise<void> => {
        const ex = executorByKey.get(rec.agentKey)!;
        if (signal.aborted) {
          rec.status = "cancelled";
          rec.activity = "Cancelled";
          rec.endedAt = isoAt(deps.now());
          emitUpdate();
          return;
        }

        const runCore = async (): Promise<void> => {
          drainPendingChanges();
          const currentMode = clampModeToAccess(rec.mode, tm.getWorkspaceAccess());
          const premiseIds = rec.premiseIds && rec.premiseIds.length > 0 ? rec.premiseIds : ["req:mission", "perm:workspace"];
          const snap = tm.snapshotPremises(premiseIds);
          const corrGroups = [...new Set([rec.correlationGroup ?? `family:${ex.profile.family}`, ...snap.correlationGroups])];
          const isolatedWorktree = Boolean(
            currentMode === "workspace-write" &&
              txnRun &&
              txnRun.txnMode !== "degraded-in-place" &&
              deps.txnManager,
          );
          const actionFp =
            rec.actionFingerprint ??
            computeActionFingerprint({
              taskTitle: rec.taskTitle,
              mode: currentMode,
              premiseSnapshot: snap.versions,
              agentKey: ex.agentKey,
              perspective: rec.perspective ?? null,
              dependsOnArtifacts: rec.dependsOnArtifacts,
              verifyArtifactId: rec.verifyArtifactId,
              hedgeForArtifactId: rec.hedgeForArtifactId ?? null,
              supersedesArtifactId: rec.supersedesArtifactId ?? null,
              isolatedWorktree,
            });
          const costCat: OrchestratorCostCategory = rec.costCategory ?? defaultWaveCostCategory;

          // Pre-dispatch Async-RBench duplicate suppression: skip redundant execution (committed OR already in-flight)
          // before burning tokens!
          const existingDupId = config.epochFencing !== false ? tm.hasActiveFingerprint(actionFp) : null;
          const inFlightDup =
            config.epochFencing !== false && !existingDupId
              ? [...activeLeases.values()].find(
                  (l) => l.dispatchId !== rec.dispatchId && l.actionFingerprint === actionFp && !l.abortController.signal.aborted,
                )
              : undefined;
          const dupRefId = existingDupId ?? inFlightDup?.dispatchId ?? null;
          if (dupRefId && !isSerialRetry) {
            rec.duplicateRejected = true;
            rec.status = "cancelled";
            rec.activity = `Duplicate suppressed (${dupRefId})`;
            rec.endedAt = isoAt(deps.now());
            tm.recordPreDispatchDuplicateBlocked();
            tm.recordDecision({
              epoch: tm.getStateEpoch(),
              action: "duplicate-reject",
              blastRadius: 0,
              affectedArtifactIds: [],
              preservedArtifactIds: existingDupId ? [existingDupId] : [],
              rationale: `Blocked duplicate dispatch ${rec.dispatchId} ("${rec.taskTitle}") before execution; already ${existingDupId ? `satisfied by ${existingDupId}` : `in flight as ${dupRefId}`}.`,
              timestamp: rec.endedAt,
            });
            emitUpdate();
            return;
          }

          // Pre-dispatch permission revocation check.
          if (!tm.isModeAllowedByCurrentPermissions(rec.mode) && config.epochFencing !== false) {
            rec.staleRejected = true;
            rec.status = "cancelled";
            rec.activity = `Blocked by ${tm.getWorkspaceAccess()} permission`;
            rec.error = `Workspace permission is now "${tm.getWorkspaceAccess()}"; blocked ${rec.mode} dispatch.`;
            rec.endedAt = isoAt(deps.now());
            tm.recordPreDispatchStaleBlocked();
            tm.recordDecision({
              epoch: tm.getStateEpoch(),
              action: "stale-reject",
              blastRadius: 0,
              affectedArtifactIds: [],
              preservedArtifactIds: [],
              rationale: rec.error,
              timestamp: rec.endedAt,
            });
            emitUpdate();
            return;
          }

          // Pre-dispatch stale-queue fence: if this dispatch waited in a GPU batch / write-mutex queue
          // while one of its planned premises, dependencies, or correlation domains changed, skip it
          // BEFORE loading the model or executing stale wave-plan instructions!
          if (config.epochFencing !== false && !isSerialRetry && rec.startEpoch !== undefined && tm.getStateEpoch() > rec.startEpoch) {
            let queuedStaleReason: string | null = null;
            const plannedVersions = rec.premiseSnapshot ?? {};
            const plannedDigests = plannedDigestsByDispatch.get(rec.dispatchId) ?? {};
            for (const pid of premiseIds) {
              if (pid === "perm:workspace" && rec.mode !== "workspace-write") continue;
              const current = tm.getPremise(pid);
              if (!current) continue;
              const pv = Object.prototype.hasOwnProperty.call(plannedVersions, pid) ? plannedVersions[pid] : undefined;
              const pd = Object.prototype.hasOwnProperty.call(plannedDigests, pid) ? plannedDigests[pid] : undefined;
              const changed =
                current.status !== "valid" || (pv !== undefined && current.version !== pv && current.digest !== pd);
              if (changed) {
                queuedStaleReason = `Premise "${pid}" changed (${current.status}, v${pv ?? "?"}->v${current.version}) while dispatch was queued (planned E${rec.startEpoch}, now E${tm.getStateEpoch()}).`;
                break;
              }
            }
            if (!queuedStaleReason) {
              for (const depId of rec.dependsOnArtifacts) {
                const depArt = tm.getArtifact(depId);
                if (depArt && !isArtifactActive(depArt)) {
                  queuedStaleReason = `Upstream dependency ${depId} became ${depArt.validityState} while dispatch was queued.`;
                  break;
                }
              }
            }
            if (!queuedStaleReason && config.correlationAware !== false) {
              for (const g of corrGroups) {
                if (tm.isCorrelationGroupCompromised(g, rec.startEpoch)) {
                  queuedStaleReason = `Correlation group "${g}" suffered a common-cause fault while dispatch was queued.`;
                  break;
                }
              }
            }
            if (queuedStaleReason) {
              rec.abortedStale = true;
              rec.status = "cancelled";
              rec.activity = "Skipped stale (queued)";
              rec.error = `Skipped before launch: ${queuedStaleReason}`;
              rec.endedAt = isoAt(deps.now());
              tm.recordPreDispatchStaleBlocked();
              tm.recordDecision({
                epoch: tm.getStateEpoch(),
                action: "midflight-abort",
                blastRadius: 0,
                affectedArtifactIds: [],
                preservedArtifactIds: [],
                rationale: `Skipped queued dispatch ${rec.dispatchId} (${rec.taskTitle}) before execution: ${queuedStaleReason}`,
                timestamp: rec.endedAt,
              });
              emitUpdate();
              return;
            }
          }

          const t0 = deps.now();
          const startEpoch = tm.getStateEpoch();
          rec.startEpoch = startEpoch;
          rec.premiseSnapshot = snap.versions;
          rec.actionFingerprint = actionFp;
          rec.status = "running";
          rec.startedAt = isoAt(t0);
          rec.error = null;
          rec.activity = isSerialRetry
            ? "Retrying serially (contended slot recovery)"
            : rec.mode === "visual"
              ? "Synthesizing visual media"
              : "Starting executor";
          if (isSerialRetry) rec.retried = true;

          const leaseAbort = new AbortController();
          const lease: DispatchLease = {
            dispatchId: rec.dispatchId,
            agentKey: ex.agentKey,
            taskTitle: rec.taskTitle,
            mode: rec.mode,
            startEpoch,
            premiseIds: [...premiseIds],
            premiseSnapshot: snap.versions,
            premiseDigests: snap.digests,
            dependsOnArtifacts: [...rec.dependsOnArtifacts],
            correlationGroups: corrGroups,
            actionFingerprint: actionFp,
            costCategory: costCat,
            hedgeForArtifactId: rec.hedgeForArtifactId ?? null,
            supersedesArtifactId: rec.supersedesArtifactId ?? null,
            abortController: leaseAbort,
          };
          activeLeases.set(rec.dispatchId, lease);
          emitUpdate();

          const dispatchSignal = AbortSignal.any([signal, leaseAbort.signal]);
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
            waveKind: rec.costCategory === "preparation" ? "hedge" : waveKind,
            perspective: rec.perspective ?? null,
          });

          const useIsolatedWorktree = Boolean(
            rec.mode === "workspace-write" &&
              txnRun &&
              txnRun.txnMode !== "degraded-in-place" &&
              deps.txnManager,
          );
          let wtLease: TxnWorktreeLease | null = null;
          let warmLeaseKey: string | null = null;
          let beforeHostSnap: HostIntegritySnapshot | null = null;

          try {
            if (useIsolatedWorktree && txnRun && deps.txnManager) {
              rec.activity = "Preparing isolated worktree";
              emitUpdate();
              wtLease = await deps.txnManager.acquireWorktree(txnRun, rec.dispatchId);
              rec.worktreeSlot = wtLease.slot;
              rec.warmTurnIndex = 0;
              beforeHostSnap = await deps.txnManager.snapshotHostIntegrity(txnRun.repoRoot);
              const maxWarm = config.warmMicroLoopMaxTurns ?? 2;
              if (maxWarm > 0 && rec.verifyArtifactId === null) {
                warmLeaseKey = `${input.runId}:${rec.dispatchId}`;
              }
            }

            const inputMedia = referencedArtifacts.flatMap((a) => a.mediaMarkdown);
            const isVerifyDispatch = rec.verifyArtifactId !== null;
            // Fresh Verifier Invariant: never pass a warmLeaseKey on verify dispatches!
            const effectiveWarmKey = isVerifyDispatch ? null : warmLeaseKey;
            const isSelfHostedMultimodalToolExecutor =
              (ex.locality === "local" || ex.locality === "tailnet") &&
              ex.profile.hasVision &&
              ex.profile.supportsTools &&
              rec.mode !== "pure-inference" &&
              rec.mode !== "visual";
            const effectiveTimeoutMs = isSelfHostedMultimodalToolExecutor
              ? Math.max(config.executorTimeoutMs, LOCAL_MULTIMODAL_EXECUTOR_TIMEOUT_FLOOR_MS)
              : config.executorTimeoutMs;
            const executeTurn = (turnPrompt: string) =>
              deps.runExecutor({
                runId: input.runId,
                wave: waveNum,
                dispatchId: rec.dispatchId,
                executor: ex,
                mode: rec.mode,
                workspaceAccess: tm.getWorkspaceAccess(),
                getWorkspaceAccess: () => tm.getWorkspaceAccess(),
                taskTitle: rec.taskTitle,
                prompt: turnPrompt,
                rawInstructions: rec.instructions,
                ...(inputMedia.length > 0 ? { inputMedia } : {}),
                startEpoch,
                premiseIds,
                correlationGroup: rec.correlationGroup,
                actionFingerprint: actionFp,
                costCategory: costCat,
                ...(wtLease
                  ? {
                      worktreePath: wtLease.worktreePath,
                      worktreeTmpDir: wtLease.tmpDir,
                      ...(txnRun?.gitCommonDir ? { gitCommonDir: txnRun.gitCommonDir } : {}),
                      allowedReadOnlyLinkRoots: wtLease.allowedReadOnlyLinkRoots,
                      preserveSymlinks: wtLease.preserveSymlinks,
                    }
                  : {}),
                ...(effectiveWarmKey ? { warmLeaseKey: effectiveWarmKey } : {}),
                ...(isVerifyDispatch
                  ? { expectJsonSchema: ORCHESTRATOR_VERDICT_JSON_SCHEMA as unknown as Record<string, unknown> }
                  : {}),
                disableWeb: rec.mode === "workspace-write" || isVerifyDispatch,
                timeoutMs: effectiveTimeoutMs,
                signal: dispatchSignal,
                onProgress: (upd) => {
                  if (rec.status !== "running") return;
                  if (upd.activity !== undefined) rec.activity = upd.activity;
                  if (upd.preview !== undefined) rec.preview = upd.preview;
                  if (upd.toolCalls !== undefined) rec.toolCalls = upd.toolCalls;
                  emitStreamUpdate();
                },
              });

            let result = await executeTurn(promptText);
            let totalCallTokens = result.usage?.totalTokens ?? 0;
            let totalToolCalls = result.toolCalls;
            if (result.usage) {
              rec.usage = rec.usage ? addUsage(rec.usage, result.usage) : result.usage;
              view.usage = addUsage(view.usage, result.usage);
              recordBudgetUsage(budgetLedger, {
                usage: result.usage,
                locality: ex.locality,
                isLocalWeight: ex.profile.isLocalWeight,
                family: ex.profile.family,
              });
            }

            let candidateBundle: CandidatePatchBundle | null = null;
            let harborOutcome: HarborVerificationSummary | null = null;
            let hostEscapeDetected = Boolean(result.hostEscapeDetected);
            const mergedFilesModified = new Set<string>(result.filesModified ?? []);

            // Host Integrity Sentinel ALWAYS runs after isolated execution — even if the dispatch failed, timed out, or cancelled!
            if (wtLease && txnRun && deps.txnManager && beforeHostSnap) {
              const hostCheck = await deps.txnManager.verifyHostIntegrity(txnRun.repoRoot, beforeHostSnap);
              if (!hostCheck.intact) {
                hostEscapeDetected = true;
                runHostEscapeDetected = true;
                deps.log?.(
                  `orchestrator: HOST ESCAPE detected after ${rec.callsign} (${rec.dispatchId}): ${hostCheck.violations.join("; ")}`,
                );
                deps.onEvent?.("host_escape_detected", {
                  dispatchId: rec.dispatchId,
                  agentKey: ex.agentKey,
                  status: result.status,
                  violations: hostCheck.violations,
                });
              }
            }

            // Authoritative ground-truth diff extraction + E_strict Harbor + Warm Micro-Loop
            if (wtLease && txnRun && deps.txnManager && result.status === "completed") {
              candidateBundle = await deps.txnManager.extractCandidatePatch(txnRun, wtLease);
              for (const f of candidateBundle.filesModified) {
                mergedFilesModified.add(f);
              }

              const harborEnabled = config.harborPolicy !== "off";
              if (harborEnabled && !hostEscapeDetected && candidateBundle.filesModified.length > 0 && !dispatchSignal.aborted) {
                rec.activity = "Verifying in E_strict Harbor";
                emitUpdate();
                harborOutcome = await deps.txnManager.runHarborCheck({
                  run: txnRun,
                  candidate: candidateBundle,
                  stage: "E_strict",
                  command: config.harborTestCommand,
                  signal: dispatchSignal,
                });
                view.harborSummary = harborOutcome;
                if (harborOutcome.hostEscapeDetected) {
                  hostEscapeDetected = true;
                  runHostEscapeDetected = true;
                }
                deps.onEvent?.("harbor_checked", {
                  dispatchId: rec.dispatchId,
                  stage: harborOutcome.stage,
                  status: harborOutcome.status,
                  exitCode: harborOutcome.exitCode,
                  executedTests: harborOutcome.executedTests,
                  passedTests: harborOutcome.passedTests,
                  tamperedPaths: harborOutcome.tamperedPaths,
                  hostEscapeDetected: harborOutcome.hostEscapeDetected,
                });

                // Bounded Warm Micro-Loop (<= 4 turns) with Lyapunov Monotonic-Progress Livelock Guard
                const maxWarmTurns = Math.max(0, Math.min(4, config.warmMicroLoopMaxTurns ?? 2));
                if (
                  harborOutcome.status === "failed" &&
                  !hostEscapeDetected &&
                  result.warmSessionEligible !== false &&
                  maxWarmTurns > 0 &&
                  !budgetLedger.exceeded &&
                  !dispatchSignal.aborted
                ) {
                  const lyapunov = new LyapunovProgressGuard();
                  const failingCountOf = (h: HarborVerificationSummary): number =>
                    h.executedTests !== null && h.passedTests !== null
                      ? Math.max(1, h.executedTests - h.passedTests)
                      : h.exitCode
                        ? 1
                        : 0;
                  let lyap = lyapunov.observe({
                    iteration: 0,
                    failingChecks: failingCountOf(harborOutcome),
                    exitCodeNonZero: harborOutcome.exitCode ? 1 : 0,
                    unresolvedContradictions: 0,
                    diffHash: candidateBundle.diffHash,
                  });

                  for (let mTurn = 1; mTurn <= maxWarmTurns && lyap.continueRepair; mTurn += 1) {
                    if (dispatchSignal.aborted || budgetLedger.exceeded) break;
                    rec.warmTurnIndex = mTurn;
                    rec.activity = `Warm micro-loop repair (${mTurn}/${maxWarmTurns})`;
                    emitUpdate();
                    const repairPrompt = [
                      `E_strict Harbor verification failed (exit code ${harborOutcome.exitCode ?? "unknown"}).`,
                      `Fix ONLY the production code in your isolated worktree without modifying, skipping, or weakening baseline tests.`,
                      harborOutcome.outputExcerpt ? `\nHarbor output:\n\`\`\`\n${harborOutcome.outputExcerpt.slice(-2400)}\n\`\`\`` : "",
                    ].join("\n");
                    const microRes = await executeTurn(repairPrompt);
                    totalToolCalls += microRes.toolCalls;
                    totalCallTokens += microRes.usage?.totalTokens ?? 0;
                    if (microRes.usage) {
                      rec.usage = rec.usage ? addUsage(rec.usage, microRes.usage) : microRes.usage;
                      view.usage = addUsage(view.usage, microRes.usage);
                      recordBudgetUsage(budgetLedger, {
                        usage: microRes.usage,
                        locality: ex.locality,
                        isLocalWeight: ex.profile.isLocalWeight,
                        family: ex.profile.family,
                      });
                    }
                    if (microRes.status !== "completed" || !microRes.text.trim()) {
                      break;
                    }
                    result = microRes;
                    if (beforeHostSnap) {
                      const hc = await deps.txnManager.verifyHostIntegrity(txnRun.repoRoot, beforeHostSnap);
                      if (!hc.intact) {
                        hostEscapeDetected = true;
                        runHostEscapeDetected = true;
                        break;
                      }
                    }
                    candidateBundle = await deps.txnManager.extractCandidatePatch(txnRun, wtLease);
                    for (const f of candidateBundle.filesModified) mergedFilesModified.add(f);

                    rec.activity = `Re-verifying in E_strict Harbor (${mTurn}/${maxWarmTurns})`;
                    emitUpdate();
                    harborOutcome = await deps.txnManager.runHarborCheck({
                      run: txnRun,
                      candidate: candidateBundle,
                      stage: "E_strict",
                      command: config.harborTestCommand,
                      signal: dispatchSignal,
                    });
                    view.harborSummary = harborOutcome;
                    if (harborOutcome.hostEscapeDetected) {
                      hostEscapeDetected = true;
                      runHostEscapeDetected = true;
                      break;
                    }
                    if (harborOutcome.status === "passed" || harborOutcome.status === "tampered") {
                      break;
                    }
                    lyap = lyapunov.observe({
                      iteration: mTurn,
                      failingChecks: failingCountOf(harborOutcome),
                      exitCodeNonZero: harborOutcome.exitCode ? 1 : 0,
                      unresolvedContradictions: 0,
                      diffHash: candidateBundle.diffHash,
                    });
                    if (lyap.livelockDetected) {
                      deps.log?.(`orchestrator: ${lyap.reason}`);
                      deps.onEvent?.("livelock_preempted", {
                        dispatchId: rec.dispatchId,
                        iteration: mTurn,
                        reason: lyap.reason,
                      });
                      break;
                    }
                  }
                }
              }
            }

            activeLeases.delete(rec.dispatchId);
            drainPendingChanges();

            const t1 = deps.now();
            rec.endedAt = isoAt(t1);
            rec.durationMs = (isSerialRetry && rec.durationMs ? rec.durationMs : 0) + Math.max(0, t1 - t0);
            const prevToolCalls = isSerialRetry ? rec.toolCalls : 0;
            rec.toolCalls = result.status === "completed" ? totalToolCalls : Math.max(prevToolCalls, totalToolCalls);
            const callTokens = totalCallTokens;
            const authoritativeFilesModified = [...mergedFilesModified];

            if (leaseAbort.signal.aborted && !signal.aborted) {
              rec.abortedStale = true;
              rec.status = "cancelled";
              rec.activity = "Aborted mid-flight (stale epoch)";
              rec.error = "Proactively aborted mid-flight after premise/permission change.";
              tm.recordCost("wasted-stale", callTokens, 1);
              emitUpdate();
              return;
            }

            if (result.status === "completed" && result.text.trim()) {
              // Incorporate any dynamically discovered premise IDs from executor result using exact startEpoch snapshot!
              if (result.usedPremiseIds && result.usedPremiseIds.length > 0) {
                for (const uid of result.usedPremiseIds) {
                  if (!lease.premiseIds.includes(uid)) {
                    lease.premiseIds.push(uid);
                    const atStart = tm.getPremiseAtEpoch(uid, lease.startEpoch);
                    const p = tm.getPremise(uid);
                    if (atStart) {
                      lease.premiseSnapshot[uid] = lease.premiseSnapshot[uid] ?? atStart.version;
                      lease.premiseDigests[uid] = lease.premiseDigests[uid] ?? atStart.digest;
                      if (!lease.correlationGroups.includes(atStart.correlationGroup)) {
                        lease.correlationGroups.push(atStart.correlationGroup);
                      }
                    } else if (p) {
                      // Premise was introduced AFTER lease.startEpoch -> snapshot version 0 so stale admission catches it!
                      lease.premiseSnapshot[uid] = lease.premiseSnapshot[uid] ?? 0;
                      lease.premiseDigests[uid] = lease.premiseDigests[uid] ?? "__absent_at_start__";
                      if (!lease.correlationGroups.includes(p.correlationGroup)) {
                        lease.correlationGroups.push(p.correlationGroup);
                      }
                    }
                  }
                }
              }

              const admission = tm.evaluateCommitAdmission(lease, authoritativeFilesModified);
              if (admission.decision === "reject-duplicate") {
                rec.duplicateRejected = true;
                rec.status = "cancelled";
                rec.activity = `Duplicate rejected (${admission.existingArtifactId ?? "existing"})`;
                rec.error = admission.reason;
                tm.recordCost("wasted-stale", callTokens, 1);
                tm.recordDecision({
                  epoch: tm.getStateEpoch(),
                  action: "duplicate-reject",
                  blastRadius: 0,
                  affectedArtifactIds: [],
                  preservedArtifactIds: admission.existingArtifactId ? [admission.existingArtifactId] : [],
                  rationale: admission.reason,
                  timestamp: rec.endedAt,
                });
                emitUpdate();
                return;
              }
              if (admission.decision === "reject-stale" || admission.decision === "reject-permission") {
                rec.staleRejected = true;
                rec.status = "cancelled";
                rec.activity = admission.decision === "reject-permission" ? "Blocked (permission revoked)" : "Rejected (stale epoch)";
                rec.error = admission.reason;
                tm.recordCost("wasted-stale", callTokens, 1);
                tm.recordDecision({
                  epoch: tm.getStateEpoch(),
                  action: "stale-reject",
                  blastRadius: 0,
                  affectedArtifactIds: [],
                  preservedArtifactIds: [],
                  rationale: admission.reason,
                  timestamp: rec.endedAt,
                });
                emitUpdate();
                return;
              }

              // Evaluate promotion eligibility now, but defer applying patches to M until ALL dispatches in this wave finish
              // so parallel sibling worktrees and Harbor checks never observe mid-wave mutations to M (zero false host escapes).
              let promotionNote: string | null = null;
              let eligibleForWavePromotion = false;
              if (candidateBundle && txnRun && deps.txnManager && candidateBundle.filesModified.length > 0) {
                const harborAllowsPromotion =
                  !hostEscapeDetected &&
                  (!harborOutcome ||
                    harborOutcome.status === "passed" ||
                    (harborOutcome.status === "skipped" && config.harborPolicy !== "strict"));
                if (harborAllowsPromotion) {
                  eligibleForWavePromotion = true;
                } else {
                  promotionNote = hostEscapeDetected
                    ? "Candidate blocked from promotion: host integrity escape detected."
                    : `Candidate blocked from promotion: E_strict Harbor status was "${harborOutcome?.status ?? "failed"}".`;
                  deps.log?.(`orchestrator: ${promotionNote}`);
                }
              }

              tm.recordCost(costCat, callTokens, 1);
              if (admission.decision === "late-admit") {
                rec.lateAdmitted = true;
                tm.recordDecision({
                  epoch: tm.getStateEpoch(),
                  action: "late-admit",
                  blastRadius: 0,
                  affectedArtifactIds: [],
                  preservedArtifactIds: [],
                  rationale: admission.reason,
                  timestamp: rec.endedAt,
                });
              }

              partialSalvageCandidates.delete(rec.dispatchId);
              const artifactId = `A${nextArtifactNumber++}`;
              const inheritedExternalTaint: TaintTag[] = referencedArtifacts
                .flatMap((a) => a.taintTags ?? [])
                .filter((t) => t.startsWith("external:"));
              const combinedTaintTags: TaintTag[] = [
                ...new Set<TaintTag>([
                  ...(result.taintTags ?? []),
                  ...inheritedExternalTaint,
                  ...(rec.mode === "workspace-write" ? (["trusted:workspace"] as TaintTag[]) : []),
                ]),
              ];
              const effectiveIsolationTier =
                result.isolationTier ??
                rec.isolationTier ??
                classifyProviderIsolationProfile(ex.providerId, {
                  bwrapAvailable: deps.txnManager?.isBwrapAvailable() ?? false,
                }).tier;
              const rawArtifactText = promotionNote
                ? `${result.text.trimEnd()}\n\n### Transactional Refinery Notice\n- ${promotionNote}`
                : result.text;

              const artifact = buildBlackboardArtifact({
                artifactId,
                wave: waveNum,
                dispatchId: rec.dispatchId,
                executor: ex,
                mode: rec.mode,
                taskTitle: rec.taskTitle,
                rawText: rawArtifactText,
                verifyArtifactId: rec.verifyArtifactId,
                extraMediaMarkdown: result.mediaMarkdown,
                extraFilesModified: authoritativeFilesModified,
                extraFilesRead: result.filesRead,
                explicitDecisionDigest: result.decisionDigest ?? null,
                certainty: result.certainty ?? null,
                perspective: rec.perspective ?? null,
                harbor: harborOutcome,
                taintTags: combinedTaintTags,
                isolationTier: effectiveIsolationTier,
                hostEscapeDetected,
                createdAt: rec.endedAt,
              });

              if (harborOutcome && deps.recordHarborRun) {
                deps.recordHarborRun({
                  id: harborOutcome.id,
                  runId: input.runId,
                  artifactId,
                  stage: harborOutcome.stage,
                  isolationTier: harborOutcome.isolationTier,
                  status: harborOutcome.status,
                  exitCode: harborOutcome.exitCode,
                  executedTests: harborOutcome.executedTests,
                  passedTests: harborOutcome.passedTests,
                  baselineTests: harborOutcome.baselineTests,
                  tamperedPaths: harborOutcome.tamperedPaths,
                  hostEscapeDetected: harborOutcome.hostEscapeDetected,
                  durationMs: harborOutcome.durationMs,
                  createdAt: rec.endedAt,
                });
              }

              // Update online calibration ledger from deterministic Harbor outcomes or independent verification verdicts.
              if (harborOutcome && (harborOutcome.status === "passed" || harborOutcome.status === "failed" || harborOutcome.status === "tampered")) {
                recordCalibrationOutcome({
                  ex,
                  mode: rec.mode,
                  passed: harborOutcome.status === "passed" && !hostEscapeDetected,
                  confidence: artifact.confidence,
                  certainty: artifact.certainty,
                  tokens: callTokens,
                  timestamp: rec.endedAt,
                });
              } else if (artifact.verifiedArtifactId && artifact.verdict) {
                const targetArt = view.blackboard.find((a) => a.artifactId === artifact.verifiedArtifactId);
                const targetEx = targetArt ? executorByKey.get(targetArt.agentKey) : undefined;
                if (
                  targetArt &&
                  targetEx &&
                  isIndependentVerification({
                    verifierAgentKey: artifact.agentKey,
                    targetAgentKey: targetArt.agentKey,
                    executors: blueprint.executors,
                    allowSingleExecutorSelfAudit: false,
                    unavailableAgentKeys: currentUnavailableAgentKeys,
                  })
                ) {
                  recordCalibrationOutcome({
                    ex: targetEx,
                    mode: targetArt.mode,
                    passed: artifact.verdict === "verified",
                    confidence: targetArt.confidence,
                    certainty: targetArt.certainty,
                    tokens: callTokens,
                    timestamp: rec.endedAt,
                  });
                }
              }

              const autoEvents = tm.registerArtifact(artifact, {
                premiseIds: lease.premiseIds,
                premiseSnapshot: lease.premiseSnapshot,
                premiseDigests: lease.premiseDigests,
                dependsOnArtifacts: rec.dependsOnArtifacts,
                correlationGroups: lease.correlationGroups,
                actionFingerprint: actionFp,
                justificationKind:
                  costCat === "preparation"
                    ? "anticipatory-hedge"
                    : costCat === "repair"
                      ? "repaired"
                      : "primary",
                costCategory: costCat,
                timestamp: rec.endedAt,
              });
              if (autoEvents.length > 0 || artifact.filesModified.length > 0) {
                recentlyChangedArtifactIds.add(artifactId);
              }

              // Attach executor-provided alternative justification if any.
              if (result.alternativeJustification) {
                tm.addAlternativeJustification(artifactId, {
                  premiseIds: result.alternativeJustification.premiseIds,
                  correlationGroups: result.alternativeJustification.correlationGroups,
                  kind: "alternative",
                  timestamp: rec.endedAt,
                });
              }

              // Wire anticipatory hedge artifact <-> protected primary artifacts!
              if (costCat === "preparation") {
                if (rec.hedgeForArtifactId) {
                  tm.addAlternativeJustification(rec.hedgeForArtifactId, {
                    premiseIds: lease.premiseIds,
                    correlationGroups: lease.correlationGroups,
                    sourceArtifactIds: [artifactId],
                    kind: "anticipatory-hedge",
                    startEpoch,
                    timestamp: rec.endedAt,
                  });
                } else {
                  for (const [premId, binding] of pendingHedgeBindings.entries()) {
                    if (lease.premiseIds.includes(binding.altPremiseId)) {
                      binding.sourceArtifactId = artifactId;
                      binding.sourceStartEpoch = startEpoch;
                      const bh = boughtHedges.find((h) => h.premiseId === premId && h.altPremiseId === binding.altPremiseId);
                      if (bh) {
                        bh.hedgeArtifactId = artifactId;
                        if (callTokens > 0) bh.hedgeCostTokens = callTokens;
                      }
                      // Attach to any already-committed primary artifacts relying on `premId` at the hedged version!
                      for (const existingArt of view.blackboard) {
                        if (
                          existingArt.artifactId === artifactId ||
                          existingArt.costCategory === "preparation" ||
                          existingArt.verifiedArtifactId !== null
                        ) {
                          continue;
                        }
                        const reliesOnPrimary = (existingArt.justifications ?? []).some(
                          (j) =>
                            j.premiseIds.includes(premId) &&
                            (j.premiseVersions[premId] ?? 1) === binding.primaryVersion,
                        );
                        if (reliesOnPrimary) {
                          tm.addAlternativeJustification(existingArt.artifactId, {
                            premiseIds: [binding.altPremiseId, "req:mission", "perm:workspace"],
                            correlationGroups: [binding.altGroup],
                            sourceArtifactIds: [artifactId],
                            kind: "anticipatory-hedge",
                            startEpoch,
                            timestamp: rec.endedAt,
                          });
                          if (bh && !bh.protectedArtifactIds.includes(existingArt.artifactId)) {
                            bh.protectedArtifactIds.push(existingArt.artifactId);
                          }
                        }
                      }
                    }
                  }
                }
              } else if (pendingHedgeBindings.size > 0 && rec.verifyArtifactId === null) {
                // If a hedge already finished earlier in this wave, bind it onto this newly committed primary artifact!
                for (const [premId, binding] of pendingHedgeBindings.entries()) {
                  if (
                    binding.sourceArtifactId &&
                    lease.premiseIds.includes(premId) &&
                    (lease.premiseSnapshot[premId] ?? 1) === binding.primaryVersion
                  ) {
                    tm.addAlternativeJustification(artifactId, {
                      premiseIds: [binding.altPremiseId, "req:mission", "perm:workspace"],
                      correlationGroups: [binding.altGroup],
                      sourceArtifactIds: [binding.sourceArtifactId],
                      kind: "anticipatory-hedge",
                      startEpoch: binding.sourceStartEpoch ?? startEpoch,
                      timestamp: rec.endedAt,
                    });
                    const bh = boughtHedges.find((h) => h.premiseId === premId && h.altPremiseId === binding.altPremiseId);
                    if (bh && !bh.protectedArtifactIds.includes(artifactId)) {
                      bh.protectedArtifactIds.push(artifactId);
                    }
                  }
                }
              }

              // Salsa Early Cutoff check when repairing a superseded artifact!
              if (rec.supersedesArtifactId) {
                tm.evaluateRepairEarlyCutoff(rec.supersedesArtifactId, artifact, rec.endedAt);
                recentlyChangedArtifactIds.add(artifactId);
              }

              view.blackboard.push(artifact);
              if (eligibleForWavePromotion && candidateBundle) {
                pendingWavePromotions.push({ rec, artifact, candidate: candidateBundle });
              }
              if (
                artifact.verifiedArtifactId !== null &&
                !artifact.salvagedPartial &&
                !artifact.hostEscapeDetected &&
                artifact.harbor?.status !== "tampered"
              ) {
                const verifiedTarget = view.blackboard.find((a) => a.artifactId === artifact.verifiedArtifactId);
                if (
                  verifiedTarget &&
                  isIndependentVerification({
                    verifierAgentKey: artifact.agentKey,
                    targetAgentKey: verifiedTarget.agentKey,
                    executors: blueprint.executors,
                    unavailableAgentKeys: currentUnavailableAgentKeys,
                  })
                ) {
                  hasVerificationWave = true;
                }
              }
              deps.onEvent?.("artifact_committed", {
                artifactId,
                wave: waveNum,
                dispatchId: rec.dispatchId,
                agentKey: ex.agentKey,
                mode: rec.mode,
                verdict: artifact.verdict,
                harborStatus: harborOutcome?.status ?? null,
                hostEscapeDetected,
                filesModified: artifact.filesModified,
              });
              rec.artifactId = artifactId;
              rec.status = "completed";
              rec.activity = hostEscapeDetected
                ? "Blocked (host escape detected)"
                : harborOutcome?.status === "tampered"
                  ? "Blocked (Harbor tamper detected)"
                  : harborOutcome?.status === "passed"
                    ? "Completed (E_strict ✓)"
                    : harborOutcome?.status === "failed"
                      ? "Completed (E_strict failed)"
                      : artifact.verdict
                        ? `Verdict: ${artifact.verdict}`
                        : rec.lateAdmitted
                          ? "Completed (late-admitted)"
                          : artifact.certainty?.shouldVerify
                            ? "Completed (low token certainty)"
                            : "Completed";
              rec.preview = artifact.summary;
            } else {
              tm.recordCost("wasted-stale", callTokens, 1);
              rec.status = result.status === "completed" ? "failed" : result.status;
              rec.error = result.error ?? (result.status === "completed" ? "Executor returned an empty response." : `Executor ${result.status}.`);
              rec.activity = rec.status === "cancelled" ? "Cancelled" : "Failed";
              const partialBody = (result.partialText ?? result.text ?? "").trim();
              const trace = result.toolTrace ?? [];
              if (rec.status !== "cancelled" && (partialBody.length >= 40 || (result.toolCalls > 0 && trace.length > 0))) {
                const existing = partialSalvageCandidates.get(rec.dispatchId);
                const richerThanExisting =
                  !existing ||
                  partialBody.length > existing.text.length ||
                  trace.length > existing.toolTrace.length;
                if (richerThanExisting) {
                  partialSalvageCandidates.set(rec.dispatchId, {
                    text: partialBody,
                    toolTrace: trace,
                    filesModified: authoritativeFilesModified,
                    filesRead: result.filesRead,
                    mediaMarkdown: result.mediaMarkdown,
                  });
                }
              }
            }
          } catch (err) {
            activeLeases.delete(rec.dispatchId);
            const t1 = deps.now();
            rec.endedAt = isoAt(t1);
            rec.durationMs = (isSerialRetry && rec.durationMs ? rec.durationMs : 0) + Math.max(0, t1 - t0);
            if (leaseAbort.signal.aborted && !signal.aborted) {
              rec.abortedStale = true;
              rec.status = "cancelled";
              rec.activity = "Aborted mid-flight (stale epoch)";
              rec.error = "Proactively aborted mid-flight after premise/permission change.";
            } else {
              rec.status = signal.aborted ? "cancelled" : "failed";
              rec.error = err instanceof Error ? err.message : String(err);
              rec.activity = rec.status === "cancelled" ? "Cancelled" : "Failed";
            }
          } finally {
            // Strict Windows-safe teardown order: ALWAYS release warm session & await process-tree exit BEFORE removing worktree!
            if (warmLeaseKey) {
              await deps.releaseWarmSession?.(warmLeaseKey).catch(() => undefined);
            }
            if (wtLease && deps.txnManager) {
              await deps.txnManager.releaseWorktree(wtLease).catch(() => undefined);
            }
          }
          emitUpdate();
        };

        const runSerializedInPlace = rec.mode === "workspace-write" && (!txnRun || txnRun.txnMode === "degraded-in-place");
        if (runSerializedInPlace) {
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

      // Schedule wave dispatches with VRAM-aware local weight batching, per-model local slot bounding
      // (preventing same-model vision/single-slot GPU contention like 2x medgemma), and full cloud parallelism.
      const runDispatch = (rec: OrchestratorDispatchRecord) => executeSingleDispatch(rec, false);
      const groupCapByKey = new Map<string, number>();
      for (const g of blueprint.gpuSchedule.cohostGroups) {
        const cap =
          typeof g.maxGroupParallel === "number" && Number.isFinite(g.maxGroupParallel) && g.maxGroupParallel >= 1
            ? Math.trunc(g.maxGroupParallel)
            : config.maxParallel;
        for (const agentKey of g.agentKeys) {
          const ex = executorByKey.get(agentKey);
          if (ex?.gpuGroupKey) {
            groupCapByKey.set(ex.gpuGroupKey, Math.max(1, Math.min(config.maxParallel, cap)));
          }
        }
      }

      const cloudLane: OrchestratorDispatchRecord[] = [];
      const hostLocalGroups = new Map<string, OrchestratorDispatchRecord[]>();
      const tailnetGroups = new Map<string, OrchestratorDispatchRecord[]>();
      for (const rec of waveRecord.dispatches) {
        const ex = executorByKey.get(rec.agentKey)!;
        if (ex.gpuGroupKey) {
          const targetMap = ex.profile.isLocalWeight ? hostLocalGroups : tailnetGroups;
          const bucket = targetMap.get(ex.gpuGroupKey) ?? [];
          bucket.push(rec);
          targetMap.set(ex.gpuGroupKey, bucket);
        } else {
          cloudLane.push(rec);
        }
      }

      const markQueuedCancelled = (recs: readonly OrchestratorDispatchRecord[]): void => {
        const nowIsoStr = isoAt(deps.now());
        let changed = false;
        for (const rec of recs) {
          if (rec.status === "queued") {
            rec.status = "cancelled";
            rec.activity = "Cancelled";
            rec.endedAt = nowIsoStr;
            changed = true;
          }
        }
        if (changed) emitUpdate();
      };

      const waveSem = new AsyncSemaphore(config.maxParallel);
      const runBoundedDispatch = async (rec: OrchestratorDispatchRecord): Promise<void> => {
        if (signal.aborted) {
          markQueuedCancelled([rec]);
          return;
        }
        try {
          await waveSem.run(signal, () => runDispatch(rec));
        } catch {
          if (signal.aborted) {
            markQueuedCancelled([rec]);
          }
        }
      };

      const runLocalGroup = async (groupKey: string, groupRecs: OrchestratorDispatchRecord[]): Promise<void> => {
        const groupCap = groupCapByKey.get(groupKey) ?? config.maxParallel;
        if (groupRecs.length > groupCap) {
          for (const queuedRec of groupRecs.slice(groupCap)) {
            if (queuedRec.status === "queued") {
              queuedRec.activity = "Waiting for local GPU slot";
            }
          }
          emitUpdate();
        }
        await runWithConcurrency(groupRecs, groupCap, async (rec) => {
          if (signal.aborted) {
            markQueuedCancelled([rec]);
            return;
          }
          await runBoundedDispatch(rec);
        });
      };

      const hasLocalSlotContention =
        [...hostLocalGroups.entries()].some(([k, recs]) => recs.length > (groupCapByKey.get(k) ?? config.maxParallel)) ||
        [...tailnetGroups.entries()].some(([k, recs]) => recs.length > (groupCapByKey.get(k) ?? config.maxParallel));

      if (blueprint.gpuSchedule.localBatchingActive) {
        const lanes: Promise<void>[] = [];
        if (cloudLane.length > 0) {
          lanes.push(runWithConcurrency(cloudLane, config.maxParallel, runBoundedDispatch));
        }
        for (const [groupKey, groupRecs] of tailnetGroups.entries()) {
          lanes.push(runLocalGroup(groupKey, groupRecs));
        }
        if (hostLocalGroups.size > 0) {
          lanes.push(
            (async () => {
              for (const [groupKey, groupRecs] of hostLocalGroups.entries()) {
                if (signal.aborted) {
                  markQueuedCancelled(groupRecs);
                  continue;
                }
                await runLocalGroup(groupKey, groupRecs);
              }
            })(),
          );
        }
        await Promise.all(lanes);
      } else if (hasLocalSlotContention) {
        const lanes: Promise<void>[] = [];
        if (cloudLane.length > 0) {
          lanes.push(runWithConcurrency(cloudLane, config.maxParallel, runBoundedDispatch));
        }
        for (const [groupKey, groupRecs] of hostLocalGroups.entries()) {
          lanes.push(runLocalGroup(groupKey, groupRecs));
        }
        for (const [groupKey, groupRecs] of tailnetGroups.entries()) {
          lanes.push(runLocalGroup(groupKey, groupRecs));
        }
        await Promise.all(lanes);
      } else {
        await runWithConcurrency(waveRecord.dispatches, config.maxParallel, runDispatch);
      }

      // Automatic serial 1-at-a-time recovery for dispatches that failed with transient/stall errors.
      if (!signal.aborted && waveRecord.dispatches.length >= 1) {
        const transientFailed = waveRecord.dispatches.filter(
          (rec) =>
            (rec.status === "failed" || rec.status === "timed_out") &&
            !rec.retried &&
            !rec.abortedStale &&
            !rec.staleRejected &&
            !rec.duplicateRejected &&
            isRetryableTransientError(rec.error),
        );
        if (transientFailed.length > 0) {
          deps.log?.(
            `orchestrator: wave ${waveNum} had ${transientFailed.length} transient/stalled dispatch(es); retrying serially (1-at-a-time).`,
          );
          for (const rec of transientFailed) {
            if (signal.aborted) break;
            await executeSingleDispatch(rec, true);
          }
        }
      }

      // Wave-end atomic batch promotion: now that every parallel worktree and Harbor run in this wave has finished,
      // check pairwise merge compatibility, promote compatible candidates to M, and refresh txnRun's base snapshot
      // so subsequent waves see promoted edits while preserving the immutable Wave-0 baseline Vault!
      if (pendingWavePromotions.length > 0 && txnRun && deps.txnManager && !signal.aborted) {
        await promoteMutex.run(signal, async () => {
          if (!txnRun || !deps.txnManager) return;
          const stripBaselineTests = config.harborPolicy !== "off";
          const acceptedEntries: typeof pendingWavePromotions = [];
          const acceptedCandidates: CandidatePatchBundle[] = [];

          for (const entry of pendingWavePromotions) {
            const compat = await deps.txnManager.checkMergeCompatibility(txnRun, [
              ...acceptedCandidates,
              entry.candidate,
            ]);
            if (!compat.compatible) {
              const note = `Skipped main-workspace promotion due to merge conflict: ${compat.conflicts.join("; ")}`;
              entry.artifact.content = `${entry.artifact.content.trimEnd()}\n\n### Transactional Refinery Notice\n- ${note}`;
              deps.log?.(`orchestrator: ${note}`);
              continue;
            }
            acceptedEntries.push(entry);
            acceptedCandidates.push(entry.candidate);
          }

          let anyPromoted = false;
          if (acceptedEntries.length === 1) {
            const only = acceptedEntries[0]!;
            const promo = await deps.txnManager.promoteCandidate(txnRun, only.candidate, { stripBaselineTests });
            if (promo.promoted) {
              anyPromoted = promo.filesPromoted.length > 0;
              deps.onEvent?.("candidate_promoted", {
                dispatchId: only.rec.dispatchId,
                filesPromoted: promo.filesPromoted,
              });
            } else {
              const note = promo.reason ?? `Promotion blocked (${promo.conflicts.join(", ")})`;
              only.artifact.content = `${only.artifact.content.trimEnd()}\n\n### Transactional Refinery Notice\n- ${note}`;
              deps.log?.(`orchestrator: ${note}`);
            }
          } else if (acceptedEntries.length > 1) {
            if (deps.txnManager.promoteBatch) {
              const batchPromo = await deps.txnManager.promoteBatch(txnRun, acceptedCandidates, { stripBaselineTests });
              if (batchPromo.promoted) {
                anyPromoted = batchPromo.filesPromoted.length > 0;
                for (const entry of acceptedEntries) {
                  deps.onEvent?.("candidate_promoted", {
                    dispatchId: entry.rec.dispatchId,
                    filesPromoted: entry.candidate.filesModified,
                  });
                }
              } else {
                const note = batchPromo.reason ?? `Batch promotion blocked (${batchPromo.conflicts.join(", ")})`;
                for (const entry of acceptedEntries) {
                  entry.artifact.content = `${entry.artifact.content.trimEnd()}\n\n### Transactional Refinery Notice\n- ${note}`;
                }
                deps.log?.(`orchestrator: ${note}`);
              }
            } else {
              for (const entry of acceptedEntries) {
                const promo = await deps.txnManager.promoteCandidate(txnRun, entry.candidate, { stripBaselineTests });
                if (promo.promoted) {
                  if (promo.filesPromoted.length > 0) anyPromoted = true;
                  deps.onEvent?.("candidate_promoted", {
                    dispatchId: entry.rec.dispatchId,
                    filesPromoted: promo.filesPromoted,
                  });
                } else {
                  const note = promo.reason ?? `Promotion blocked (${promo.conflicts.join(", ")})`;
                  entry.artifact.content = `${entry.artifact.content.trimEnd()}\n\n### Transactional Refinery Notice\n- ${note}`;
                  deps.log?.(`orchestrator: ${note}`);
                }
              }
            }
          }

          if (anyPromoted && deps.txnManager.refreshBaseSnapshot) {
            try {
              txnRun = await deps.txnManager.refreshBaseSnapshot(txnRun, signal);
            } catch (err) {
              deps.log?.(
                `orchestrator: failed to refresh transactional base snapshot after wave ${waveNum} promotion: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        });
      }

      // Salvage partial tool/text findings for any dispatch that still failed after retry so work isn't lost.
      for (const rec of waveRecord.dispatches) {
        if (rec.artifactId || rec.status === "completed" || rec.status === "cancelled") continue;
        if (rec.abortedStale || rec.staleRejected || rec.duplicateRejected) continue;
        const salvage = partialSalvageCandidates.get(rec.dispatchId);
        if (!salvage) continue;
        const ex = executorByKey.get(rec.agentKey)!;
        const salvagePremiseIds = rec.premiseIds && rec.premiseIds.length > 0 ? rec.premiseIds : ["req:mission", "perm:workspace"];
        const salvageSnap = tm.snapshotPremises(salvagePremiseIds);
        const salvageCostCat = rec.costCategory ?? defaultWaveCostCategory;
        const salvageCorrGroups = [...new Set([rec.correlationGroup ?? `family:${ex.profile.family}`, ...salvageSnap.correlationGroups])];
        const salvageLease: DispatchLease = {
          dispatchId: rec.dispatchId,
          agentKey: rec.agentKey,
          taskTitle: rec.taskTitle,
          mode: rec.mode,
          startEpoch: rec.startEpoch ?? tm.getStateEpoch(),
          premiseIds: [...salvagePremiseIds],
          premiseSnapshot: rec.premiseSnapshot ?? salvageSnap.versions,
          premiseDigests: plannedDigestsByDispatch.get(rec.dispatchId) ?? salvageSnap.digests,
          dependsOnArtifacts: [...rec.dependsOnArtifacts],
          correlationGroups: salvageCorrGroups,
          actionFingerprint: rec.actionFingerprint ?? `${rec.dispatchId}:salvage`,
          costCategory: salvageCostCat,
          hedgeForArtifactId: rec.hedgeForArtifactId ?? null,
          supersedesArtifactId: rec.supersedesArtifactId ?? null,
          abortController: new AbortController(),
        };
        const salvageAdmission = tm.evaluateCommitAdmission(salvageLease, salvage.filesModified ?? []);
        if (salvageAdmission.decision !== "admit" && salvageAdmission.decision !== "late-admit") {
          continue;
        }
        const sections: string[] = [
          `> **Partial Salvage Notice**: Executor \`${rec.callsign}\` stopped early (${rec.error ?? rec.status}) after ${rec.toolCalls} tool call(s). Preserved partial observations below:`,
        ];
        if (salvage.text) {
          sections.push(``, `### Partial Output`, salvage.text);
        }
        if (salvage.toolTrace.length > 0) {
          sections.push(``, `### Completed Tool Trace`, ...salvage.toolTrace.map((t) => `- ${t}`));
        }
        sections.push(``, `### Uncertainties`, `- Executor failed before completing full turn: ${rec.error ?? rec.status}`, ``, `Confidence: low`);
        const artifactId = `A${nextArtifactNumber++}`;
        const salvagedAt = rec.endedAt ?? isoAt(deps.now());
        const artifact = buildBlackboardArtifact({
          artifactId,
          wave: waveNum,
          dispatchId: rec.dispatchId,
          executor: ex,
          mode: rec.mode,
          taskTitle: `${rec.taskTitle} (Partial Salvage)`,
          rawText: sections.join("\n"),
          verifyArtifactId: null,
          extraMediaMarkdown: salvage.mediaMarkdown,
          extraFilesModified: salvage.filesModified,
          extraFilesRead: salvage.filesRead,
          perspective: rec.perspective ?? null,
          salvagedPartial: true,
          createdAt: salvagedAt,
        });
        const justificationKind =
          salvageCostCat === "preparation"
            ? "anticipatory-hedge"
            : salvageCostCat === "repair"
              ? "repaired"
              : "primary";
        const autoEvents = tm.registerArtifact(artifact, {
          premiseIds: salvageLease.premiseIds,
          premiseSnapshot: salvageLease.premiseSnapshot,
          premiseDigests: salvageLease.premiseDigests,
          dependsOnArtifacts: salvageLease.dependsOnArtifacts,
          correlationGroups: salvageCorrGroups,
          actionFingerprint: `${rec.actionFingerprint ?? rec.dispatchId}:salvage`,
          justificationKind,
          costCategory: salvageCostCat,
          timestamp: salvagedAt,
        });
        if (autoEvents.length > 0 || artifact.filesModified.length > 0) {
          recentlyChangedArtifactIds.add(artifactId);
        }
        view.blackboard.push(artifact);
        rec.artifactId = artifactId;
        rec.preview = artifact.summary;
      }

      waveRecord.endedAt = isoAt(deps.now());
      await checkpoint();

      // Never advance into Wave 2 planning on a completely empty Blackboard when Wave 1 yielded zero artifacts
      // (unless Wave 1 was aborted mid-flight by a live state change, in which case Wave 2 recovers under the new epoch!).
      const hadMidFlightStaleAbort = waveRecord.dispatches.some((d) => d.abortedStale || d.staleRejected);
      if (waveNum === 1 && view.blackboard.length === 0 && !hadMidFlightStaleAbort) {
        break;
      }

      if (config.strategy === "fast-delegate" && tm.getDirtyPrimaryArtifacts().length === 0 && tm.getUncoveredRequirements().length === 0) {
        break;
      }
    }

      // Advance wave cursor cleanly to the next unused wave index if recovery reopens after synthesis.
      waveNum = view.waves.length + 1;
      if (view.wave > view.waves.length) {
        view.wave = view.waves.length;
      }

      // Handle cancellation before synthesis.
      if (signal.aborted && (!input.stopWritesSynthesis || view.blackboard.length === 0)) {
        finalizeEpisodeLearning();
        view.status = "cancelled";
        view.phase = "done";
        view.failure = "Orchestration stopped by user.";
        view.endedAt = isoAt(deps.now());
        await checkpoint();
        return { status: "cancelled", view: cloneView(view), synthesis: null, failure: view.failure };
      }

      if (view.blackboard.length === 0) {
        finalizeEpisodeLearning();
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

      // Drain any events that landed right as the wave loop exited; reopen recovery if state became stale!
      drainPendingChanges();
      if (
        !signal.aborted &&
        (config.recoveryPolicy ?? "adaptive") !== "off" &&
        waveNum <= config.maxWaves &&
        synthCycle < 2 &&
        (tm.getDirtyPrimaryArtifacts().length > 0 || tm.getUncoveredRequirements().length > 0)
      ) {
        continue;
      }

      // Check selected-executor participation BEFORE synthesis so any missing selected models are reflected
      // in the synthesis prompt notice without mutating partialReason prematurely across recovery cycles.
      const missingBeforeSynth = enforceSelectedParticipation
        ? getUnutilizedSelectedExecutors({
            executors: blueprint.executors,
            blackboard: view.blackboard,
          })
        : [];
      const missingParticipationNote =
        missingBeforeSynth.length > 0
          ? `Selected executor(s) contributed 0 active artifacts: ${missingBeforeSynth.map((e) => `${e.callsign} (${e.displayLabel})`).join(", ")}.`
          : null;
      const synthPartialReason =
        partialReason && missingParticipationNote
          ? `${partialReason} ${missingParticipationNote}`
          : (partialReason ?? missingParticipationNote);

      // Final Emergent Synthesis Phase — skipped in direct-single (and clean single-output peer-handoff)
      // regimes to eliminate unnecessary permanent-orchestrator coordination cost!
      const activePrimaryArtifacts = tm
        .getActiveArtifacts()
        .filter((a) => a.verifiedArtifactId === null && a.costCategory !== "preparation");
      const canBypassLeadSynthesis =
        !synthPartialReason &&
        ((tm.getRegime() === "direct-single" && activePrimaryArtifacts.length >= 1) ||
          (tm.getRegime() === "peer-handoff" && activePrimaryArtifacts.length >= 1 && tm.certifyCompletionValidity().valid));

      const synthStartEpoch = tm.getStateEpoch();
      finalSynthesis = null;
      if (canBypassLeadSynthesis) {
        const authoritative = activePrimaryArtifacts[activePrimaryArtifacts.length - 1]!;
        finalSynthesis = authoritative.content.trim();
      } else {
        view.phase = "synthesizing";
        await checkpoint();

        const artifactWeights = computeArtifactWeights(view);
        const synthesisPrompt = buildSynthesisPrompt({
          blueprint,
          objective: input.prompt,
          waves: view.waves,
          blackboard: view.blackboard,
          synthesisGuidance,
          partialReason: synthPartialReason,
          convergence: view.convergence,
          resilience: view.resilience,
          missionChecklist: view.missionChecklist,
          hypotheses: view.hypotheses,
          artifactWeights,
        });

        const synthAbort = new AbortController();
        activeSynthesisAbort = synthAbort;
        synthesisInvalidatedByChange = false;
        const synthSignal = AbortSignal.any([hardStopSignal, synthAbort.signal]);

        try {
          const synthRes = await deps.callOrchestrator({
            kind: "synthesize",
            prompt: synthesisPrompt,
            orchestrator: blueprint.orchestrator,
            timeoutMs: config.orchestratorTimeoutMs,
            signal: synthSignal,
            expectJsonSchema: false,
          });
          drainPendingChanges();
          const staleAfterSynth =
            synthesisInvalidatedByChange ||
            (tm.getStateEpoch() > synthStartEpoch &&
              (config.recoveryPolicy ?? "adaptive") !== "off" &&
              !tm.certifyCompletionValidity().valid);
          if (synthRes.usage) {
            view.usage = addUsage(view.usage, synthRes.usage);
            recordBudgetUsage(budgetLedger, {
              usage: synthRes.usage,
              locality: blueprint.orchestrator.locality,
              isLocalWeight: blueprint.orchestrator.profile.isLocalWeight,
              family: blueprint.orchestrator.profile.family,
            });
            tm.recordCost(staleAfterSynth ? "wasted-stale" : "coordination", synthRes.usage.totalTokens, 1);
          } else {
            tm.recordCost(staleAfterSynth ? "wasted-stale" : "coordination", 0, 1);
          }
          if (staleAfterSynth && !signal.aborted && !hardStopSignal.aborted) {
            if (waveNum <= config.maxWaves && synthCycle < 2) {
              finalSynthesis = null;
              continue;
            }
            if (!partialReason) {
              partialReason = "State changed during synthesis after maximum wave budget was exhausted.";
            }
          }
          const cleaned = stripThinkBlocks(synthRes.text);
          finalSynthesis = cleaned || synthRes.text.trim() || null;
        } catch (err) {
          if (hardStopSignal.aborted && !input.stopWritesSynthesis) {
            finalizeEpisodeLearning();
            view.status = "cancelled";
            view.phase = "done";
            view.failure = "Orchestration stopped by user.";
            view.endedAt = isoAt(deps.now());
            await checkpoint();
            return { status: "cancelled", view: cloneView(view), synthesis: null, failure: view.failure };
          }
          if (synthesisInvalidatedByChange && !signal.aborted && !hardStopSignal.aborted) {
            tm.recordCost("wasted-stale", 0, 1);
            if (waveNum <= config.maxWaves && synthCycle < 2) {
              finalSynthesis = null;
              continue;
            }
            if (!partialReason) {
              partialReason = "State changed during synthesis after maximum wave budget was exhausted.";
            }
          } else {
            const msg = err instanceof Error ? err.message : String(err);
            deps.log?.(`orchestrator: synthesis call failed (${msg}); building Blackboard fallback synthesis.`);
            if (!partialReason) partialReason = `Orchestrator synthesis fallback: ${msg}`;
          }
        } finally {
          activeSynthesisAbort = null;
          synthesisInvalidatedByChange = false;
        }
      }

      // Final check in case a change arrived right as direct-single/peer-handoff completed.
      drainPendingChanges();
      if (
        !signal.aborted &&
        !hardStopSignal.aborted &&
        (config.recoveryPolicy ?? "adaptive") !== "off" &&
        tm.getStateEpoch() > synthStartEpoch &&
        !tm.certifyCompletionValidity().valid &&
        waveNum <= config.maxWaves &&
        synthCycle < 2
      ) {
        finalSynthesis = null;
        continue;
      }
      break;
    }

    if (hardStopSignal.aborted && !input.stopWritesSynthesis) {
      finalizeEpisodeLearning();
      view.status = "cancelled";
      view.phase = "done";
      view.failure = "Orchestration stopped by user.";
      view.endedAt = isoAt(deps.now());
      await checkpoint();
      return { status: "cancelled", view: cloneView(view), synthesis: null, failure: view.failure };
    }

    const activeArts = view.blackboard.filter((a) => isArtifactActive(a));
    if (enforceSelectedParticipation) {
      const missingFinal = getUnutilizedSelectedExecutors({
        executors: blueprint.executors,
        blackboard: activeArts,
      });
      if (missingFinal.length > 0) {
        const missingNote = `Selected executor(s) contributed 0 active artifacts: ${missingFinal.map((e) => `${e.callsign} (${e.displayLabel})`).join(", ")}.`;
        partialReason = partialReason ? `${partialReason} ${missingNote}` : missingNote;
      }
    }

    if (!finalSynthesis) {
      finalSynthesis = buildFallbackSynthesisFromBlackboard(
        input.prompt,
        activeArts,
        partialReason ?? "synthesis returned empty output",
      );
    } else {
      // Preserve any verified Blackboard visual media links verbatim if the Lead omitted them.
      const missingMedia = [...new Set(activeArts.flatMap((a) => a.mediaMarkdown))].filter(
        (md) => !finalSynthesis!.includes(md),
      );
      if (missingMedia.length > 0) {
        finalSynthesis = `${finalSynthesis.trimEnd()}\n\n### Visual Deliverables\n${missingMedia.join("\n")}`;
      }
    }

    finalizeEpisodeLearning();
    const hadTamperOrEscape =
      runHostEscapeDetected || activeArts.some((a) => a.hostEscapeDetected || a.harbor?.status === "tampered");
    if (hadTamperOrEscape && !partialReason) {
      partialReason = "One or more candidate patches were blocked by E_strict Harbor tamper or host-integrity checks.";
    }
    const hadFailures = view.waves.some((w) => w.dispatches.some((d) => d.status === "failed" || d.status === "timed_out"));
    const finalStatus: "completed" | "partial" = partialReason || hadFailures ? "partial" : "completed";
    view.synthesis = finalSynthesis;
    view.status = finalStatus;
    view.phase = "done";
    view.failure = partialReason;
    view.endedAt = isoAt(deps.now());
    await checkpoint();

    deps.onEvent?.("run_completed", {
      status: finalStatus,
      waves: view.waves.length,
      artifacts: view.blackboard.length,
      harborStatus: view.harborSummary?.status ?? null,
      totalTokens: budgetLedger.totalTokens,
      estimatedCostUsd: budgetLedger.estimatedCostUsd,
    });

    // Phase 4 E_strict-Gated Procedural Skill Distillation:
    // Emit skill candidates ONLY when the run completed cleanly with Harbor-passed, tamper-free, escape-free artifacts.
    if (finalStatus === "completed" && !hadTamperOrEscape && deps.recordVerifiedSkill) {
      const verifiedHarborArts = activeArts.filter(
        (a) =>
          a.harbor?.stage === "E_strict" &&
          a.harbor.status === "passed" &&
          !a.harbor.hostEscapeDetected &&
          a.harbor.tamperedPaths.length === 0 &&
          !a.hostEscapeDetected,
      );
      if (verifiedHarborArts.length > 0) {
        const primary = verifiedHarborArts[verifiedHarborArts.length - 1]!;
        deps.recordVerifiedSkill({
          runId: input.runId,
          sessionId: input.sessionId,
          repoRoot: deps.repoRoot ?? null,
          prompt: input.prompt,
          strategy: config.strategy,
          topologyId: blueprint.topologyId,
          harborDigest: primary.harbor!.digest,
          isolationTier: primary.harbor!.isolationTier,
          verifiedChecks: primary.harbor!.command,
          steps: view.waves.flatMap((w) =>
            w.dispatches
              .filter((d) => d.status === "completed")
              .map((d) => ({
                title: d.taskTitle,
                stepKind: d.mode,
                prompt: d.instructions.slice(0, 400),
                verifier: d.verifyArtifactId ? { verifyArtifactId: d.verifyArtifactId } : undefined,
              })),
          ),
          createdAt: view.endedAt,
        });
      }
    }

    return {
      status: finalStatus,
      view: cloneView(view),
      synthesis: finalSynthesis,
      failure: partialReason,
    };
  } catch (err) {
    finalizeEpisodeLearning();
    const message = err instanceof Error ? err.message : String(err);
    view.status = signal.aborted ? "cancelled" : "failed";
    view.phase = "done";
    view.failure = message;
    view.endedAt = isoAt(deps.now());
    await checkpoint();
    deps.onEvent?.("run_failed", { status: view.status, error: message });
    return {
      status: view.status,
      view: cloneView(view),
      synthesis: view.synthesis,
      failure: message,
    };
  } finally {
    clearStreamThrottle();
    unsubscribeChanges?.();
    if (txnRun && deps.txnManager) {
      await deps.txnManager.endRun(txnRun).catch(() => undefined);
    }
  }
}
