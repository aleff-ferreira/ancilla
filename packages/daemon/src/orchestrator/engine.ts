import { addUsage, ZERO_USAGE } from "../research/types.js";
import { buildBlackboardArtifact, isPureVisualUpscaler, parseWaveDecision, stripThinkBlocks } from "./parse.js";
import { buildExecutorTaskPrompt, buildOrchestratorWavePrompt, buildSynthesisPrompt, WAVE_RETRY_NUDGE } from "./prompts.js";
import type {
  CompiledExecutorSpec,
  OrchestratorArtifact,
  OrchestratorConvergenceMetrics,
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

  const dispatches: PlannedDispatch[] = chosen.map((ex, idx) => {
    const lens = ORTHOGONAL_FALLBACK_LENSES[idx % ORTHOGONAL_FALLBACK_LENSES.length]!;
    return {
      agentKey: ex.agentKey,
      taskTitle: chosen.length > 1 && ex.executionMode !== "visual" ? `${ex.role} — ${lens.title}` : `${ex.role}`,
      instructions:
        ex.executionMode === "visual"
          ? objective
          : [
              `Apply your strengths as ${ex.role} (${ex.displayLabel}) under the orthogonal lens **${lens.perspective}**:`,
              lens.directive,
              ``,
              `Mission:`,
              objective,
            ].join("\n"),
      mode: ex.executionMode,
      dependsOnArtifacts: [],
      verifyArtifactId: null,
      expectedOutput: "Clear, verified findings with exact file/evidence citations tailored to your assigned lens.",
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

function findUnresolvedVerifications(view: Pick<OrchestratorRunView, "blackboard" | "waves">): OrchestratorArtifact[] {
  const verifications = view.blackboard.filter(
    (a) => a.verifiedArtifactId !== null && (a.verdict === "contradicted" || a.verdict === "issues-found"),
  );
  if (verifications.length === 0) return [];
  const waveKindByNumber = new Map<number, OrchestratorWaveRecord["kind"]>();
  for (const w of view.waves) {
    waveKindByNumber.set(w.wave, w.kind);
  }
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
    // 1. Explicitly verified cleanly in a subsequent wave (either original target or a refined descendant)
    const verifiedLater = laterNonSalvaged.some((later) => {
      if (later.verdict !== "verified") return false;
      if (later.verifiedArtifactId === v.verifiedArtifactId) return true;
      if (later.verifiedArtifactId) {
        const refinedDeps = depsByArtifact.get(later.verifiedArtifactId);
        if (refinedDeps && (refinedDeps.has(v.artifactId) || (v.verifiedArtifactId !== null && refinedDeps.has(v.verifiedArtifactId)))) {
          return true;
        }
      }
      return false;
    });
    if (verifiedLater) return false;

    // 2. Resolved by a later clean debate wave with >= 2 non-salvaged participating agents (none returning contradicted/issues-found)
    const debateWaves = new Set<number>();
    for (const later of laterNonSalvaged) {
      if (waveKindByNumber.get(later.wave) !== "debate") continue;
      const deps = depsByArtifact.get(later.artifactId);
      if (deps && (deps.has(v.artifactId) || (v.verifiedArtifactId !== null && deps.has(v.verifiedArtifactId)))) {
        debateWaves.add(later.wave);
      }
    }
    for (const dw of debateWaves) {
      const debateArts = laterNonSalvaged.filter((a) => a.wave === dw);
      const hasNegativeVerdict = debateArts.some((a) => a.verdict === "contradicted" || a.verdict === "issues-found");
      if (!hasNegativeVerdict && debateArts.length >= 2) {
        return false;
      }
    }

    // 3. Resolved by a later clean non-salvaged refine wave artifact referencing this verification (that did not itself fail verification)
    const cleanRefines = laterNonSalvaged.filter((later) => {
      if (waveKindByNumber.get(later.wave) !== "refine") return false;
      const deps = depsByArtifact.get(later.artifactId);
      return Boolean(deps && (deps.has(v.artifactId) || (v.verifiedArtifactId !== null && deps.has(v.verifiedArtifactId))));
    });
    if (cleanRefines.length > 0) {
      const latestRefine = cleanRefines[cleanRefines.length - 1]!;
      const refineContradicted = laterNonSalvaged.some(
        (later) =>
          later.wave > latestRefine.wave &&
          later.verifiedArtifactId === latestRefine.artifactId &&
          (later.verdict === "contradicted" || later.verdict === "issues-found"),
      );
      if (!refineContradicted) return false;
    }

    return true;
  });
}

/**
 * Computes deterministic certainty-weighted epistemic reliability scores for every Blackboard artifact
 * (Bayesian / Certainty-Weighted Arbitration) so final Meta-Synthesis weights verified, well-grounded
 * artifacts above unverified or salvaged partial outputs.
 */
export function computeArtifactWeights(
  view: Pick<OrchestratorRunView, "blackboard" | "waves">,
): Array<{ artifactId: string; callsign: string; weight: number; reasons: string[] }> {
  const verdictByTarget = new Map<string, OrchestratorArtifact["verdict"]>();
  for (const art of view.blackboard) {
    if (art.verifiedArtifactId && art.verdict) {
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
  const blackboard = view.blackboard;
  if (blackboard.length === 0) {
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

  const primaryNonVisual = blackboard.filter((a) => a.verifiedArtifactId === null && a.mode !== "visual");
  const verifications = blackboard.filter((a) => a.verifiedArtifactId !== null && a.verdict !== null);
  const unresolvedVerifications = findUnresolvedVerifications(view);
  const unresolvedContradictions = unresolvedVerifications.length;
  const hasHardContradiction = unresolvedVerifications.some((v) => v.verdict === "contradicted");

  const verifiedTargets = new Set(verifications.map((v) => v.verifiedArtifactId!));
  const verificationCoverage =
    primaryNonVisual.length > 0
      ? Math.min(1, primaryNonVisual.filter((a) => verifiedTargets.has(a.artifactId)).length / primaryNonVisual.length)
      : verifications.length > 0
        ? 1
        : 0;

  let agreementScore = 0.65;
  if (verifications.length > 0) {
    const unresolvedIds = new Set(unresolvedVerifications.map((v) => v.artifactId));
    let weightedSum = 0;
    for (const v of verifications) {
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
    agreementScore = Math.max(0, Math.min(1, weightedSum / verifications.length));
  }

  // Cognitive diversity (Page's Diversity Theorem): distinct contributing families + orthogonal perspectives.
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
  const perspectiveTerm = Math.min(1, Math.max(contributingPerspectives.size, new Set(blackboard.map((a) => a.agentKey)).size) / Math.max(2, Math.min(3, view.blueprint.executors.length || 1)));
  const diversityScore = Math.max(0, Math.min(1, 0.55 * familyTerm + 0.45 * perspectiveTerm));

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
  if (contestedHypothesesCount > 0) {
    rawScore = Math.min(rawScore, 68);
  }
  const score = Math.max(0, Math.min(100, Math.round(rawScore)));

  let status: OrchestratorConvergenceMetrics["status"];
  let recommendation: OrchestratorConvergenceMetrics["recommendation"];
  let rationale: string;

  if (unresolvedContradictions > 0) {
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

  // Pick a capable builder to refine (prefer original author if tool-capable/non-visual, else best non-verifier executor).
  const builder =
    (origExec && origExec.executionMode !== "visual" ? origExec : null) ??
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
    return {
      addressedVerificationId: targetVer.artifactId,
      decision: {
        thought: `Verification artifact ${targetVer.artifactId} (${targetVer.callsign}) contradicted ${origArtifact?.artifactId ?? "prior findings"}; initiating dialectical debate wave to reconcile opposing evidence before synthesis.`,
        action: "debate",
        waveGoal: `Dialectical Resolution of ${origArtifact?.artifactId ?? "Conflict"} vs ${targetVer.artifactId}`,
        dispatches: [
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
        ],
        synthesisGuidance: null,
      },
    };
  }

  return {
    addressedVerificationId: targetVer.artifactId,
    decision: {
      thought: `Verification artifact ${targetVer.artifactId} (${targetVer.callsign}) returned ${targetVer.verdict?.toUpperCase()} on ${origArtifact?.artifactId ?? "prior work"}; triggering closed-loop reflexive refinement via ${builder.callsign} before synthesis.`,
      action: "refine",
      waveGoal: `Reflexive Refinement Addressing ${targetVer.artifactId}`,
      dispatches: [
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
      ],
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
  const recentIds = view.blackboard.slice(-3).map((a) => a.artifactId);
  const focus = contested.slice(0, 2);
  const summary = focus.map((h) => `- ${h.id}: ${h.statement}`).join("\n");
  const chosen = nonVisual.slice(0, Math.min(2, Math.max(1, maxDispatches)));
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

function isRetryableTransientError(errText: string | null): boolean {
  if (!errText) return false;
  return /stalled|timed?\s*out|could not be reached|econnreset|socket hang up|empty response|502|503|429/i.test(errText);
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
    convergence: null,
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

  const emitUpdate = (): void => {
    view.convergence = computeConvergenceMetrics(view);
    view.synergiesTriggered = computeTriggeredSynergies(view);
    deps.onUpdate(cloneView(view));
  };

  const checkpoint = async (): Promise<void> => {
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
  const attemptedVerifyArtifactIds = new Set<string>();
  const attemptedRefineVerificationIds = new Set<string>();
  let attemptedHypothesisResolution = false;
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
        convergence: view.convergence,
        missionChecklist: view.missionChecklist,
        hypotheses: view.hypotheses,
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
          // Deterministic Convergence Controller fallback: if Lead planning JSON fails on Wave 2+ while
          // high-value verification or contradiction resolution is pending, execute it cleanly rather than aborting!
          let deterministicFallback: OrchestratorWaveDecision | null = null;
          if (config.verificationPolicy !== "off" && view.blackboard.length > 0 && waveNum <= config.maxWaves) {
            const autoRefine = buildAutoRefinementDecision(view, blueprint.executors, attemptedRefineVerificationIds, {
              includeIssuesFound: config.strategy === "emergent-convergence" || config.verificationPolicy === "strict",
              maxDispatches: config.maxParallel,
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
                maxDispatches: config.maxParallel,
              });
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

      // Persist Lead's live mission checklist and Popperian hypothesis ledger across waves.
      if (decision.missionChecklist && decision.missionChecklist.length > 0) {
        view.missionChecklist = mergeMissionChecklist(view.missionChecklist, decision.missionChecklist);
      }
      if (decision.hypotheses && decision.hypotheses.length > 0) {
        view.hypotheses = mergeHypotheses(view.hypotheses, decision.hypotheses);
      }

      // Enforce cross-model verification AND closed-loop reflexive refinement/debate before synthesizing:
      // 1. `verificationPolicy === "strict"` or `strategy === "emergent-convergence"` without a verification wave yet, OR
      // 2. `verificationPolicy !== "off"` and a completed artifact triggered native logprobs certainty gating (`shouldVerify`), OR
      // 3. Unresolved `contradicted` verdict (any non-off policy) or `issues-found` verdict (`strict` / `emergent-convergence`), OR
      // 4. Explicitly contested working hypotheses under `emergent-convergence`.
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
        (((config.verificationPolicy === "strict" || config.strategy === "emergent-convergence") && !hasVerificationWave) ||
          hasUnauditedUncertainArtifact)
      ) {
        const onlyCertaintyUncertain =
          (config.verificationPolicy !== "strict" && config.strategy !== "emergent-convergence") || hasVerificationWave;
        const autoVerify = buildAutoVerificationDecision(view.blackboard, blueprint.executors, {
          onlyCertaintyUncertain,
          attemptedVerifyArtifactIds,
          maxDispatches: config.maxParallel,
        });
        if (autoVerify) {
          decision = autoVerify;
        }
      }

      if (
        decision.action === "synthesize" &&
        config.verificationPolicy !== "off" &&
        view.blackboard.length > 0 &&
        waveNum <= config.maxWaves
      ) {
        const autoRefine = buildAutoRefinementDecision(view, blueprint.executors, attemptedRefineVerificationIds, {
          includeIssuesFound: config.strategy === "emergent-convergence" || config.verificationPolicy === "strict",
          maxDispatches: config.maxParallel,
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
        const autoHyp = buildAutoHypothesisResolutionDecision(view, blueprint.executors, config.maxParallel);
        if (autoHyp) {
          attemptedHypothesisResolution = true;
          decision = autoHyp;
        }
      }

      if (decision.action === "synthesize") {
        synthesisGuidance = decision.synthesisGuidance;
        if (waveNum === 1 && view.blackboard.length === 0) {
          // Ensure at least one executor contributes when the user explicitly ran Orchestrator Mode.
          decision = buildFallbackWave1Dispatches(input.prompt, blueprint.executors, config.maxParallel);
        } else {
          view.wave = view.waves.length;
          break;
        }
      }

      const waveKind: OrchestratorWaveRecord["kind"] =
        decision.action === "verify" || decision.dispatches.some((d) => d.verifyArtifactId !== null)
          ? "verify"
          : decision.action === "refine"
            ? "refine"
            : decision.action === "debate"
              ? "debate"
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
            ...(d.perspective ? { perspective: d.perspective } : {}),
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
          : waveKind === "refine"
            ? "refining"
            : waveKind === "debate"
              ? "debating"
              : "executing";
      await checkpoint();

      const partialSalvageCandidates = new Map<string, { text: string; toolTrace: string[]; filesModified?: string[]; mediaMarkdown?: string[] }>();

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
          const t0 = deps.now();
          rec.status = "running";
          rec.startedAt = isoAt(t0);
          rec.error = null;
          rec.activity = isSerialRetry
            ? "Retrying serially (contended slot recovery)"
            : rec.mode === "visual"
              ? "Synthesizing visual media"
              : "Starting executor";
          if (isSerialRetry) rec.retried = true;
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
            waveKind,
            perspective: rec.perspective ?? null,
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
            rec.durationMs = (isSerialRetry && rec.durationMs ? rec.durationMs : 0) + Math.max(0, t1 - t0);
            const prevToolCalls = isSerialRetry ? rec.toolCalls : 0;
            rec.toolCalls = result.status === "completed" ? result.toolCalls : Math.max(prevToolCalls, result.toolCalls);
            if (result.usage) {
              rec.usage = rec.usage ? addUsage(rec.usage, result.usage) : result.usage;
              view.usage = addUsage(view.usage, result.usage);
            }

            if (result.status === "completed" && result.text.trim()) {
              partialSalvageCandidates.delete(rec.dispatchId);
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
                perspective: rec.perspective ?? null,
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
                    filesModified: result.filesModified,
                    mediaMarkdown: result.mediaMarkdown,
                  });
                }
              }
            }
          } catch (err) {
            const t1 = deps.now();
            rec.endedAt = isoAt(t1);
            rec.durationMs = (isSerialRetry && rec.durationMs ? rec.durationMs : 0) + Math.max(0, t1 - t0);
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
        // Cohostable local groups, distinct Tailscale peer groups, and cloud lane execute concurrently
        // with zero head-of-line blocking, while same-model dispatches are bounded by `maxGroupParallel`.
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

      // Salvage partial tool/text findings for any dispatch that still failed after retry so work isn't lost.
      for (const rec of waveRecord.dispatches) {
        if (rec.artifactId || rec.status === "completed" || rec.status === "cancelled") continue;
        const salvage = partialSalvageCandidates.get(rec.dispatchId);
        if (!salvage) continue;
        const ex = executorByKey.get(rec.agentKey)!;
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
          perspective: rec.perspective ?? null,
          salvagedPartial: true,
          createdAt: rec.endedAt ?? isoAt(deps.now()),
        });
        view.blackboard.push(artifact);
        rec.artifactId = artifactId;
        rec.preview = artifact.summary;
      }

      waveRecord.endedAt = isoAt(deps.now());
      await checkpoint();

      // Never advance into Wave 2 planning on a completely empty Blackboard when Wave 1 yielded zero artifacts.
      if (waveNum === 1 && view.blackboard.length === 0) {
        break;
      }

      if (config.strategy === "fast-delegate") {
        break;
      }
    }

    if (view.wave > view.waves.length) {
      view.wave = view.waves.length;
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

    const artifactWeights = computeArtifactWeights(view);
    const synthesisPrompt = buildSynthesisPrompt({
      blueprint,
      objective: input.prompt,
      waves: view.waves,
      blackboard: view.blackboard,
      synthesisGuidance,
      partialReason,
      convergence: view.convergence,
      missionChecklist: view.missionChecklist,
      hypotheses: view.hypotheses,
      artifactWeights,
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
    } else {
      // Preserve any verified Blackboard visual media links verbatim if the Lead omitted them.
      const missingMedia = [...new Set(view.blackboard.flatMap((a) => a.mediaMarkdown))].filter(
        (md) => !finalSynthesis!.includes(md),
      );
      if (missingMedia.length > 0) {
        finalSynthesis = `${finalSynthesis.trimEnd()}\n\n### Visual Deliverables\n${missingMedia.join("\n")}`;
      }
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
