import type { TokenUsage } from "../research/types.js";
import { clipAtWordBoundary, isActionableVerificationIssue, isIndependentVerification } from "./parse.js";
import { resolveModelLineage } from "./profile.js";
import { isArtifactActive } from "./resilience.js";
import type {
  AgentFamily,
  AtomicClaim,
  ClaimClusterSummary,
  ClaimJudgment,
  ClaimPoolSummary,
  CompiledExecutorSpec,
  FaultLineRecord,
  ModelLocality,
  OrchestratorArtifact,
  OrchestratorCertaintyMetrics,
  OrchestratorTeamBlueprint,
  OrchestratorWaveRecord,
  UnsharedEvidenceItem,
} from "./types.js";
import type {
  HarborVerificationSummary,
  OrchestratorBudgetLedger,
  OrchestratorCalibrationRecord,
} from "./txnTypes.js";

/** Minimum calibrated episodes required before skipping verification on a model/domain pair. */
export const MIN_CALIBRATED_EPISODES = 25;

/** Default finite-sample conformal risk target (alpha = 0.10 => 90% coverage target). */
export const DEFAULT_CONFORMAL_ALPHA = 0.1;

export function makeCalibrationKey(providerId: string, modelId: string, domain: string): string {
  const cleanProvider = providerId.trim().toLowerCase() || "unknown";
  const cleanModel = modelId.trim().toLowerCase() || "unknown";
  const cleanDomain = domain.trim().toLowerCase() || "general";
  return `${cleanProvider}::${cleanModel}::${cleanDomain}`;
}

export function inferCalibrationDomain(mode: string, hasWorkspace: boolean, domains: readonly string[]): string {
  if (mode === "workspace-write") return "coding";
  if (domains.includes("medical") || domains.includes("biology") || domains.includes("biomedical")) {
    return "biomedical";
  }
  if (domains.includes("visual") || mode === "visual") return "visual";
  if (hasWorkspace) return "analysis";
  return "general";
}

export interface CompetencePosterior {
  /** Posterior expected probability that an unverified output is valid (0..1). */
  meanPassRate: number;
  /** Conservative finite-sample lower confidence bound on pass probability (0..1). */
  conservativePassBound: number;
  /** Mean Brier score (lower is better calibrated), or null if uncalibrated. */
  meanBrier: number | null;
  /** Effective sample count contributing to this posterior. */
  effectiveSamples: number;
  /** True when effectiveSamples < MIN_CALIBRATED_EPISODES (locks to conservative verification). */
  coldStartLocked: boolean;
}

/**
 * Computes a hierarchical empirical-Bayes competence posterior (`exact` -> `model` -> `family` -> Beta(2, 2) prior)
 * with finite-sample conservative conformal shrinkage so uncalibrated models never skip verification prematurely.
 */
export function computeCompetencePosterior(params: {
  exact?: OrchestratorCalibrationRecord | null;
  modelFallback?: OrchestratorCalibrationRecord | null;
  familyFallback?: OrchestratorCalibrationRecord | null;
  alpha?: number;
}): CompetencePosterior {
  const alpha = Math.max(0.01, Math.min(0.5, params.alpha ?? DEFAULT_CONFORMAL_ALPHA));

  // Weakly informative symmetric Beta(2, 2) prior (50% mean, 4 pseudo-observations).
  let priorAlpha = 2.0;
  let priorBeta = 2.0;

  // Shrink gently toward family -> model hierarchy when available.
  if (params.familyFallback && params.familyFallback.attempts > 0) {
    const famWeight = Math.min(4, params.familyFallback.attempts * 0.25);
    const famRate = params.familyFallback.harborPasses / params.familyFallback.attempts;
    priorAlpha += famRate * famWeight;
    priorBeta += (1 - famRate) * famWeight;
  }
  if (params.modelFallback && params.modelFallback.attempts > 0) {
    const modWeight = Math.min(6, params.modelFallback.attempts * 0.4);
    const modRate = params.modelFallback.harborPasses / params.modelFallback.attempts;
    priorAlpha += modRate * modWeight;
    priorBeta += (1 - modRate) * modWeight;
  }

  const exactAttempts = params.exact?.attempts ?? 0;
  const exactPasses = params.exact?.harborPasses ?? 0;
  const postAlpha = priorAlpha + exactPasses;
  const postBeta = priorBeta + Math.max(0, exactAttempts - exactPasses);
  const meanPassRate = postAlpha / (postAlpha + postBeta);

  // Finite-sample conservative lower confidence bound:
  // one-sided normal quantile z_(1-alpha) * posterior stdDev + 1/(n+1) conformal finite-sample margin.
  const n = exactAttempts;
  const variance = (postAlpha * postBeta) / ((postAlpha + postBeta) ** 2 * (postAlpha + postBeta + 1));
  const stdDev = Math.sqrt(Math.max(0, variance));
  // Acklam/Beasley-Springer-Moro style rational approx for one-sided z_(1-alpha) on alpha in [0.01, 0.5].
  const zScore =
    alpha <= 0.01
      ? 2.3263
      : alpha <= 0.025
        ? 1.96
        : alpha <= 0.05
          ? 1.6449
          : alpha <= 0.1
            ? 1.2816
            : alpha <= 0.2
              ? 0.8416
              : 0.5244;
  const finiteSampleMargin = 1 / (n + 1);
  const conformalPenalty = n > 0 ? Math.min(0.4, zScore * stdDev + finiteSampleMargin) : 0.35;
  const conservativePassBound = Math.max(0.05, Math.min(0.99, meanPassRate - conformalPenalty));

  const meanBrier =
    params.exact && params.exact.attempts > 0 ? params.exact.brierSum / params.exact.attempts : null;

  return {
    meanPassRate,
    conservativePassBound,
    meanBrier,
    effectiveSamples: exactAttempts,
    coldStartLocked: exactAttempts < MIN_CALIBRATED_EPISODES,
  };
}

export interface VerificationVoCInput {
  posterior: CompetencePosterior;
  certainty?: OrchestratorCertaintyMetrics | null;
  harbor?: HarborVerificationSummary | null;
  highStakes: boolean;
  isCodingWrite: boolean;
  /** True when executor did not emit token-level logprobs certainty (e.g. CLI / non-logprob API). */
  unobservedCertainty?: boolean;
  /** True when claim pooling detected open fault lines across artifacts. */
  hasOpenFaultLines?: boolean;
  /** True when the artifact carries grounded unshared Hidden-Profile evidence. */
  hasUnsharedEvidence?: boolean;
  /** Estimated verification token cost (normalized into utility units via tokenUnitCost). */
  estimatedVerifyTokens?: number;
  /** Expected probability that an independent verifier catches a latent error when one exists (default 0.72). */
  verifierDetectionPower?: number;
}

export interface VerificationVoCDecision {
  shouldVerify: boolean;
  /** Dimensionally consistent net Value of Computation in utility units (positive => verify). */
  netVoC: number;
  /** Estimated probability of latent invalidity before independent verification. */
  pInvalid: number;
  /** Expected value gain from verification (utility units). */
  expectedBenefit: number;
  /** Expected cost of verification (utility units). */
  expectedCost: number;
  rationale: string;
}

/**
 * Dimensionally consistent Bayesian Value of Computation (VoC) controller (Russell & Wefald 1991):
 *
 *   VoC(verify) = E[max_d E[U(d) | B, O]] - max_d E[U(d) | B] - C_verify
 *
 * Utility U(d) uses unified utility units with asymmetric failure loss L_fail > V_success for
 * high-stakes / coding-write tasks, avoiding double-counting and uncomputable IG terms.
 */
export function evaluateVerificationVoC(input: VerificationVoCInput): VerificationVoCDecision {
  // Hard invariant 1: Harbor tampering, host escape, or failed E_strict ALWAYS requires follow-up/verification.
  if (input.harbor?.hostEscapeDetected) {
    return {
      shouldVerify: true,
      netVoC: Number.POSITIVE_INFINITY,
      pInvalid: 1,
      expectedBenefit: 100,
      expectedCost: 0,
      rationale: "Host integrity escape detected; independent audit required.",
    };
  }
  if (input.harbor?.status === "tampered" || input.harbor?.status === "failed") {
    return {
      shouldVerify: true,
      netVoC: 50,
      pInvalid: 0.95,
      expectedBenefit: 55,
      expectedCost: 5,
      rationale: `E_strict Harbor returned "${input.harbor.status}"; verification/repair required.`,
    };
  }

  // Hard invariant 2: Token-certainty gate firing (local logprobs entropy/margin breach) always triggers verification.
  if (input.certainty?.shouldVerify) {
    return {
      shouldVerify: true,
      netVoC: 25,
      pInvalid: 0.65,
      expectedBenefit: 30,
      expectedCost: 5,
      rationale: `Local token certainty gate flagged uncertainty (${input.certainty.reasons.join("; ") || "low margin/high entropy"}).`,
    };
  }

  // Hard invariant 3: Open cross-artifact fault lines always warrant independent verification.
  if (input.hasOpenFaultLines) {
    return {
      shouldVerify: true,
      netVoC: 20,
      pInvalid: 0.6,
      expectedBenefit: 24,
      expectedCost: 4,
      rationale: "Open cross-artifact fault line detected; independent verification required.",
    };
  }

  // Base validity estimate from conservative hierarchical posterior.
  // When cold-start locked OR certainty is unobserved (CLI/non-logprob models) without a Harbor pass,
  // cap base pValid <= 0.65 so Bayesian VoC triggers independent cross-family verification unless
  // crisp native logprobs or deterministic Harbor evidence proves validity.
  const uncalibratedOrUnobserved = input.posterior.coldStartLocked || Boolean(input.unobservedCertainty);
  let pValid =
    uncalibratedOrUnobserved && input.harbor?.status !== "passed"
      ? Math.min(0.65, input.posterior.conservativePassBound)
      : input.posterior.conservativePassBound;

  // Deterministic E_strict Harbor pass substantially elevates confidence in executable correctness.
  if (input.harbor?.status === "passed" && !input.harbor.hostEscapeDetected) {
    const testedCount = input.harbor.executedTests ?? 0;
    const harborBoost = testedCount > 0 ? 0.92 : 0.85;
    pValid = 1 - (1 - pValid) * (1 - harborBoost);
  }

  // Incorporate well-calibrated local native logprobs certainty when measured and crisp:
  // direct token-level likelihood evidence elevates pValid cleanly (like a soft per-sample oracle),
  // while highStakes / coding-write cold-start guards below still enforce conservative verification.
  if (input.certainty && input.certainty.tokenCount >= 16 && !input.certainty.shouldVerify) {
    if (input.certainty.meanMargin >= 2.0 && input.certainty.lowConfidenceRatio < 0.05) {
      const certaintyBoost = input.isCodingWrite || input.highStakes ? 0.45 : 0.85;
      pValid = Math.min(0.985, 1 - (1 - pValid) * (1 - certaintyBoost));
    }
  }

  const pInvalid = Math.max(0.01, Math.min(0.99, 1 - pValid));

  // Asymmetric loss scale in unified utility units:
  // Accepting an invalid answer incurs L_fail; catching it via independent verifier prevents
  // a fraction `verifierDetectionPower` of L_fail (assuming repair/rejection avoids shipping the defect).
  const lossOnInvalid = input.highStakes ? 100 : input.isCodingWrite ? 65 : 30;
  const detectionPower = Math.max(0.1, Math.min(0.95, input.verifierDetectionPower ?? 0.72));
  const expectedBenefit = pInvalid * detectionPower * lossOnInvalid;

  // Verification cost in the same utility units (calibrated around ~1.5 utility per 1k tokens).
  const estTokens = Math.max(500, input.estimatedVerifyTokens ?? 2_500);
  const expectedCost = (estTokens / 1_000) * 1.5;

  const netVoC = expectedBenefit - expectedCost;
  const shouldVerify = netVoC > 0 || (input.posterior.coldStartLocked && input.highStakes && input.harbor?.status !== "passed");

  const rationale = shouldVerify
    ? `VoC=${netVoC.toFixed(2)} > 0 (pInvalid=${(pInvalid * 100).toFixed(1)}%, benefit=${expectedBenefit.toFixed(1)}, cost=${expectedCost.toFixed(1)}${input.posterior.coldStartLocked ? ", cold-start conservative" : ""}).`
    : `VoC=${netVoC.toFixed(2)} <= 0 (pInvalid=${(pInvalid * 100).toFixed(1)}%, benefit=${expectedBenefit.toFixed(1)}, cost=${expectedCost.toFixed(1)}; calibrated skip).`;

  return {
    shouldVerify,
    netVoC,
    pInvalid,
    expectedBenefit,
    expectedCost,
    rationale,
  };
}

/**
 * Vector Lyapunov potential for control-theoretic repair livelock preemption.
 * Tracks monotonic reduction of `(failingChecks, exitCodeNonZero, unresolvedContradictions)` and
 * detects state-hash oscillation (`diffHash` revisiting).
 */
export interface LyapunovState {
  iteration: number;
  failingChecks: number;
  exitCodeNonZero: number;
  unresolvedContradictions: number;
  diffHash: string;
  objectiveScore?: number | null;
}

export interface LyapunovCheckResult {
  continueRepair: boolean;
  livelockDetected: boolean;
  reason: string;
  potentialScore: number;
}

export class LyapunovProgressGuard {
  private readonly seenHashes = new Set<string>();
  private readonly history: Array<LyapunovState & { score: number }> = [];
  private nonDecreasingStreak = 0;

  static scoreOf(state: Omit<LyapunovState, "iteration" | "diffHash">): number {
    return state.failingChecks * 10 + state.unresolvedContradictions * 5 + state.exitCodeNonZero * 2;
  }

  observe(state: LyapunovState): LyapunovCheckResult {
    const score = LyapunovProgressGuard.scoreOf(state);

    // Zero potential means fully converged — no further repair needed.
    if (score === 0) {
      this.seenHashes.add(state.diffHash);
      this.history.push({ ...state, score });
      return {
        continueRepair: false,
        livelockDetected: false,
        reason: "Lyapunov potential reached 0 (clean).",
        potentialScore: 0,
      };
    }

    // Immediate state-cycle detection: revisiting an exact patch state signals oscillation.
    if (state.diffHash && this.seenHashes.has(state.diffHash)) {
      this.history.push({ ...state, score });
      return {
        continueRepair: false,
        livelockDetected: true,
        reason: `Repair oscillation detected: revisited diff state ${state.diffHash.slice(0, 12)} at iteration ${state.iteration}.`,
        potentialScore: score,
      };
    }
    if (state.diffHash) {
      this.seenHashes.add(state.diffHash);
    }

    const prev = this.history.length > 0 ? this.history[this.history.length - 1]! : null;
    this.history.push({ ...state, score });

    if (prev) {
      const objectiveImproved =
        typeof state.objectiveScore === "number" &&
        Number.isFinite(state.objectiveScore) &&
        typeof prev.objectiveScore === "number" &&
        Number.isFinite(prev.objectiveScore) &&
        state.objectiveScore > prev.objectiveScore;
      if (score < prev.score || objectiveImproved) {
        this.nonDecreasingStreak = 0;
      } else {
        this.nonDecreasingStreak += 1;
        if (this.nonDecreasingStreak >= 2) {
          return {
            continueRepair: false,
            livelockDetected: true,
            reason: `Repair livelock preempted: Lyapunov potential failed to decrease for ${this.nonDecreasingStreak} consecutive iterations (${prev.score} -> ${score}).`,
            potentialScore: score,
          };
        }
      }
    }

    return {
      continueRepair: true,
      livelockDetected: false,
      reason: prev
        ? `Lyapunov potential ${prev.score} -> ${score} (streak ${this.nonDecreasingStreak}).`
        : `Initial Lyapunov potential ${score}.`,
      potentialScore: score,
    };
  }

  getHistory(): ReadonlyArray<LyapunovState & { score: number }> {
    return this.history;
  }
}

export interface CrossInhibitoryWaveState {
  wave: number;
  openFaultLines: number;
  marginalNovelty: number;
  newEvidenceSourcesCount: number;
  polarityFlips: number;
  hasPendingVerification?: boolean;
  unresolvedCriteriaCount?: number;
  diffHash?: string;
}

export interface CrossInhibitoryStopDecision {
  shouldStop: boolean;
  reason: string;
  zeroDeltaStreak: number;
}

/**
 * Cross-inhibitory optimal stopping controller extending LyapunovProgressGuard.
 * Never halts while open fault lines or pending verification remain; halts cleanly
 * once open fault lines reach 0 and marginal novelty or delta across waves plateaus.
 */
export class CrossInhibitoryStoppingGuard extends LyapunovProgressGuard {
  private zeroDeltaStreak = 0;

  observeWave(state: CrossInhibitoryWaveState): CrossInhibitoryStopDecision {
    this.observe({
      iteration: state.wave,
      failingChecks: state.hasPendingVerification ? 1 : 0,
      exitCodeNonZero: 0,
      unresolvedContradictions: state.openFaultLines,
      diffHash: state.diffHash ?? `wave-${state.wave}`,
    });

    const unresolvedCriteria = state.unresolvedCriteriaCount ?? 0;
    if (state.openFaultLines > 0 || state.hasPendingVerification || unresolvedCriteria > 0) {
      this.zeroDeltaStreak = 0;
      return {
        shouldStop: false,
        reason:
          state.openFaultLines > 0
            ? `Continue: ${state.openFaultLines} open fault line(s) require resolution.`
            : state.hasPendingVerification
              ? "Continue: pending cross-family verification."
              : `Continue: ${unresolvedCriteria} unresolved binary rubric criterion/criteria remain.`,
        zeroDeltaStreak: this.zeroDeltaStreak,
      };
    }

    if (state.newEvidenceSourcesCount === 0 && state.polarityFlips === 0) {
      this.zeroDeltaStreak += 1;
    } else {
      this.zeroDeltaStreak = 0;
    }

    if (state.marginalNovelty < 0.12) {
      return {
        shouldStop: true,
        reason: `Cross-inhibitory stop: open fault lines = 0 and marginal novelty ${(state.marginalNovelty * 100).toFixed(1)}% < 12%.`,
        zeroDeltaStreak: this.zeroDeltaStreak,
      };
    }

    if (this.zeroDeltaStreak >= 2) {
      return {
        shouldStop: true,
        reason: `Cross-inhibitory stop: ${this.zeroDeltaStreak} consecutive waves added 0 new evidence sources and 0 polarity flips with 0 open fault lines.`,
        zeroDeltaStreak: this.zeroDeltaStreak,
      };
    }

    return {
      shouldStop: false,
      reason: `Continue: marginal novelty ${(state.marginalNovelty * 100).toFixed(1)}% (zero-delta streak ${this.zeroDeltaStreak}).`,
      zeroDeltaStreak: this.zeroDeltaStreak,
    };
  }
}

const POOL_STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "but",
  "of",
  "in",
  "on",
  "at",
  "to",
  "for",
  "with",
  "by",
  "from",
  "as",
  "that",
  "this",
  "these",
  "those",
  "it",
  "its",
  "be",
  "are",
  "was",
  "were",
  "been",
  "being",
  "have",
  "has",
  "had",
  "do",
  "does",
  "did",
  "will",
  "would",
  "should",
  "could",
  "may",
  "might",
  "can",
  "than",
  "then",
  "when",
  "where",
  "which",
  "who",
  "whom",
  "positive",
  "negative",
  "upregulated",
  "downregulated",
  "markers",
  "marker",
]);

const POOL_NEGATION_WORDS = new Set([
  "not",
  "never",
  "no",
  "none",
  "neither",
  "nor",
  "cannot",
  "cant",
  "doesnt",
  "didnt",
  "isnt",
  "arent",
  "wasnt",
  "werent",
  "false",
  "refute",
  "refutes",
  "refuted",
  "contradict",
  "contradicts",
  "contradicted",
  "absent",
  "without",
]);

const POOL_NEGATION_RE =
  /\b(?:not|never|no|none|neither|nor|cannot|can't|doesn't|does not|didn't|did not|isn't|is not|aren't|wasn't|weren't|false|refutes?|contradict\w*|absent|fails?\s+to)\b/i;

const POOL_SIGNED_TOKEN_RE = /(?:^|[\s(,;\[])([+-][A-Za-z][A-Za-z0-9_-]{1,24})\b/g;

const POOL_DOWNREGULATION_CUE_RE =
  /\b(?:downregulat\w*|inhibit\w*|suppress\w*|repress\w*|deplet\w*|silenc\w*|knocked\s+out|ablat\w*|negative\s+for)\b/i;

const POOL_DIRECTIONAL_WORDS = new Set([
  "positive",
  "negative",
  "upregulated",
  "downregulated",
  "activated",
  "inhibited",
  "suppressed",
  "repressed",
  "depleted",
  "elevated",
  "decreased",
  "reduced",
  "silenced",
]);

function extractPoolSignedStems(statement: string): { pos: Set<string>; neg: Set<string> } {
  const pos = new Set<string>();
  const neg = new Set<string>();
  POOL_SIGNED_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = POOL_SIGNED_TOKEN_RE.exec(statement)) !== null) {
    const tok = m[1]!;
    const stem = tok.slice(1).toLowerCase();
    if (tok.startsWith("+")) pos.add(stem);
    else if (tok.startsWith("-")) neg.add(stem);
  }
  return { pos, neg };
}

function normalizeClaimTopicTokens(statement: string): Set<string> {
  const cleaned = statement
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/(^|[\s(,;\[])[+-]([a-z][a-z0-9_-]{1,24})\b/gi, "$1$2")
    .replace(/\b(?:positive|negative)\/(?:upregulated|downregulated)\b/gi, " ")
    .replace(/[^a-z0-9_./:-]+/g, " ");
  const out = new Set<string>();
  for (const rawTok of cleaned.split(/\s+/)) {
    const tok = rawTok.replace(/^[:./-]+|[:./-]+$/g, "");
    if (tok.length < 2) continue;
    if (POOL_STOPWORDS.has(tok) || POOL_NEGATION_WORDS.has(tok) || POOL_DIRECTIONAL_WORDS.has(tok)) continue;
    const stemmed = tok.length > 4 && tok.endsWith("s") && !tok.endsWith("ss") ? tok.slice(0, -1) : tok;
    out.add(stemmed);
  }
  return out;
}

function tokenJaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const tok of a) {
    if (b.has(tok)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function effectiveClaimPolarity(claim: Pick<AtomicClaim, "polarity" | "statement">): "assert" | "refute" | "caveat" {
  if (claim.polarity === "refute") return "refute";
  if (/^Negative\/downregulated markers:/i.test(claim.statement)) return "refute";
  if (POOL_NEGATION_RE.test(claim.statement)) return "refute";
  const { pos, neg } = extractPoolSignedStems(claim.statement);
  if (neg.size > 0 && pos.size === 0) return "refute";
  if (POOL_DOWNREGULATION_CUE_RE.test(claim.statement)) return "refute";
  return claim.polarity;
}

function logitOf(p: number): number {
  const clamped = Math.max(0.05, Math.min(0.95, p));
  return Math.log(clamped / (1 - clamped));
}

function sigmoid(x: number): number {
  if (x >= 20) return 0.999;
  if (x <= -20) return 0.001;
  return 1 / (1 + Math.exp(-x));
}

/** The claims an artifact contributes to pooling, under the IDs a judgment refers to. */
export function claimStatementsFor(art: OrchestratorArtifact): Array<{ claimId: string; statement: string }> {
  if (art.atomicClaims && art.atomicClaims.length > 0) {
    return art.atomicClaims.map((c) => ({ claimId: c.claimId, statement: c.statement }));
  }
  const texts = art.claims && art.claims.length > 0 ? art.claims : art.keyFindings;
  return texts.map((text, idx) => ({ claimId: `${art.artifactId}:C${idx + 1}`, statement: clipAtWordBoundary(text, 480) }));
}

/** Most claims one judgment covers. */
const MAX_JUDGED_CLAIMS = 60;

/** Claims of the active primary artifacts, taken in turns so that every agent is represented under the cap. */
export function collectJudgeableClaims(
  blackboard: readonly OrchestratorArtifact[],
): Array<{ claimId: string; artifactId: string; statement: string }> {
  const perArtifact = blackboard
    .filter((a) => isArtifactActive(a) && a.verifiedArtifactId === null && a.mode !== "visual")
    .map((a) => claimStatementsFor(a).map((c) => ({ ...c, artifactId: a.artifactId })));
  const claims: Array<{ claimId: string; artifactId: string; statement: string }> = [];
  for (let i = 0; claims.length < MAX_JUDGED_CLAIMS && perArtifact.some((list) => i < list.length); i += 1) {
    for (const list of perArtifact) {
      if (list[i] && claims.length < MAX_JUDGED_CLAIMS) claims.push(list[i]!);
    }
  }
  return claims;
}

/**
 * Correlation-discounted log-odds / Dawid-Skene / Stasser-Titus Hidden-Profile claim pooling.
 *
 * - With a `judgment`, claims it covered are merged and set against each other by meaning. Claims it did
 *   not cover are matched by wording: partitioned by polarity BEFORE topic merging (`>= 0.42` Jaccard).
 * - Tracks `canonicalModelId`, `correlationGroup` (`family:<modelLineage>`), and normalized
 *   `evidenceSource` locators across distinct families (`rho_same-model = 0.80`,
 *   `rho_same-family = 0.65`, `rho_cross-family-shared-locator = 0.50`, `rho_disjoint = 0.0`).
 * - Isolates single-artifact Hidden-Profile `unsharedEvidence` and protects tool/Harbor-grounded
 *   minority findings (`unshared-grounded`).
 */
/** Everything that an artifact was built on, directly or through others, by the dispatches that made it. */
export function foundationsOf(waves: readonly OrchestratorWaveRecord[], artifactId: string): Set<string> {
  const made = new Map(waves.flatMap((w) => w.dispatches.flatMap((d) => (d.artifactId ? [[d.artifactId, d] as const] : []))));
  const found = new Set<string>();
  const open = [artifactId];
  for (let id = open.pop(); id !== undefined; id = open.pop()) {
    const d = made.get(id);
    for (const source of d ? [...d.dependsOnArtifacts, d.verifyArtifactId, d.supersedesArtifactId] : []) {
      if (!source || found.has(source)) continue;
      found.add(source);
      open.push(source);
    }
  }
  return found;
}

/**
 * The files that the team changed between two findings: after what the earlier agent could see, up to the later one.
 * Changes reach the project when their wave ends; an agent sees its own at once.
 */
function filesChangedBetween(early: OrchestratorArtifact, late: OrchestratorArtifact, blackboard: readonly OrchestratorArtifact[]): string[] {
  if (early.wave === late.wave) return [];
  return blackboard
    .filter((art) => art !== early && art.wave >= early.wave && (art === late || art.wave < late.wave))
    .flatMap((art) => art.filesModified);
}

/** A file name, and not "e.g." or "1.2". */
const FILE_NAME = /[\w-]{2,}\.[a-z]\w{0,5}\b/i;

/** Whether a finding is about one of these files, or names none and so speaks of the project as a whole. */
function isAbout(statement: string, locators: Iterable<string>, files: readonly string[]): boolean {
  const text = [statement, ...locators].join(" ").toLowerCase();
  const names = files.map((f) => f.toLowerCase().split("/").pop()!);
  const stems = names.map((n) => n.replace(/\.[^.]*$/, "")).filter((s) => s.length >= 4);
  if ([...names, ...stems].some((n) => new RegExp(`(?<![\\w-])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).test(text))) return true;
  return !FILE_NAME.test(text);
}

export function poolBlackboardClaims(params: {
  blackboard: readonly OrchestratorArtifact[];
  blueprint?: OrchestratorTeamBlueprint | null;
  executors?: readonly CompiledExecutorSpec[];
  waves?: readonly OrchestratorWaveRecord[];
  getCalibration?: (key: string) => OrchestratorCalibrationRecord | null;
  hasWorkspace?: boolean;
  judgment?: ClaimJudgment | null;
}): ClaimPoolSummary {
  const executors = params.executors ?? params.blueprint?.executors ?? [];
  const execByKey = new Map(executors.map((e) => [e.agentKey, e]));
  const activeArtifacts = params.blackboard.filter((a) => isArtifactActive(a));
  const activePrimary = activeArtifacts.filter((a) => a.verifiedArtifactId === null && a.mode !== "visual");
  const artById = new Map(params.blackboard.map((a) => [a.artifactId, a]));

  if (activePrimary.length === 0) {
    return {
      clusters: [],
      unsharedEvidence: [],
      faultLines: [],
      effectiveIndependentFamilies: 0,
    };
  }

  // Track latest verification outcomes & whether a subsequent refine/debate/verify resolved them.
  const verificationArts = activeArtifacts.filter((a) => a.verifiedArtifactId !== null && a.verdict !== null);
  const depsByArtifact = new Map<string, Set<string>>();
  for (const w of params.waves ?? []) {
    for (const d of w.dispatches) {
      if (d.artifactId) depsByArtifact.set(d.artifactId, new Set(d.dependsOnArtifacts));
    }
  }
  const isVerificationResolvedLater = (v: OrchestratorArtifact): boolean => {
    return activeArtifacts.some((later) => {
      if (later.wave <= v.wave || later.salvagedPartial) return false;
      if (later.verifiedArtifactId === null || later.verdict !== "verified") return false;
      if (later.verifiedArtifactId === v.verifiedArtifactId) return true;
      const deps = depsByArtifact.get(later.verifiedArtifactId);
      if (deps && (deps.has(v.artifactId) || (v.verifiedArtifactId !== null && deps.has(v.verifiedArtifactId)))) return true;
      return foundationsOf(params.waves ?? [], later.verifiedArtifactId).has(v.artifactId);
    });
  };

  const activeTargetVerdicts = new Map<string, { verdict: OrchestratorArtifact["verdict"]; resolved: boolean; verifierArt: OrchestratorArtifact }>();
  for (const v of verificationArts) {
    if (!v.verifiedArtifactId) continue;
    activeTargetVerdicts.set(v.verifiedArtifactId, {
      verdict: v.verdict,
      resolved: v.verdict === "verified" ? true : isVerificationResolvedLater(v),
      verifierArt: v,
    });
  }

  // What has actually been checked: verdicts from independent verifiers, and deterministic test passes.
  // An agent having used a tool grounds its claim but does not check it.
  const independentAudits = verificationArts.filter((v) => {
    const target = v.verifiedArtifactId ? artById.get(v.verifiedArtifactId) : undefined;
    return Boolean(
      target &&
        !v.salvagedPartial &&
        isIndependentVerification({ verifierAgentKey: v.agentKey, targetAgentKey: target.agentKey, executors }),
    );
  });
  const endorsed = new Set(independentAudits.filter((v) => v.verdict === "verified").map((v) => v.verifiedArtifactId!));
  const rejected = new Set(independentAudits.filter((v) => v.verdict === "contradicted").map((v) => v.verifiedArtifactId!));
  const isChecked = (art: OrchestratorArtifact): boolean =>
    endorsed.has(art.artifactId) ||
    Boolean(art.harbor?.status === "passed" && !art.hostEscapeDetected && art.harbor.tamperedPaths.length === 0);

  // Compute base epistemic reliability probability per active primary artifact.
  const artifactReliability = new Map<string, number>();
  const artifactLineage = new Map<string, AgentFamily>();
  const artifactCanonicalModel = new Map<string, string>();
  const artifactLocators = new Map<string, Set<string>>();

  for (const art of activePrimary) {
    const ex = execByKey.get(art.agentKey);
    const lineage =
      ex?.profile.modelLineage ??
      resolveModelLineage(ex?.profile.family ?? "other", art.modelId, ex?.canonicalId ?? null);
    artifactLineage.set(art.artifactId, lineage);
    artifactCanonicalModel.set(art.artifactId, (ex?.canonicalId ?? art.modelId).trim().toLowerCase());

    let pBase = 0.55;
    if (params.getCalibration && ex) {
      const domain = inferCalibrationDomain(art.mode, Boolean(params.hasWorkspace), ex.profile.domains);
      const posterior = computeCompetencePosterior({
        exact: params.getCalibration(makeCalibrationKey(ex.providerId, ex.modelId, domain)),
        modelFallback: params.getCalibration(makeCalibrationKey(ex.providerId, ex.modelId, "*")),
        familyFallback: params.getCalibration(makeCalibrationKey("family", ex.profile.family, domain)),
      });
      pBase = posterior.coldStartLocked
        ? Math.max(0.45, Math.min(0.65, posterior.meanPassRate))
        : posterior.conservativePassBound;
    }
    if (art.certainty?.shouldVerify) {
      pBase = Math.min(pBase, 0.4);
    } else if (art.confidence === "low" || art.salvagedPartial) {
      pBase = Math.min(pBase, art.salvagedPartial ? 0.3 : 0.42);
    } else if (art.confidence === "high" && !art.certainty?.shouldVerify) {
      pBase = Math.max(pBase, 0.58);
    }

    let logit = logitOf(pBase);
    if (art.harbor?.status === "passed" && !art.hostEscapeDetected && art.harbor.tamperedPaths.length === 0) {
      logit += 0.25;
    } else if (art.harbor?.status === "failed" || art.harbor?.status === "tampered" || art.hostEscapeDetected) {
      logit -= 1.0;
    }
    if (art.evidenceSources?.some((s) => s.verifiedByTool)) {
      logit += 0.15;
    }
    const targetVer = activeTargetVerdicts.get(art.artifactId);
    if (targetVer && targetVer.verdict === "verified") {
      logit += 0.35;
    } else if (targetVer && !targetVer.resolved) {
      logit -= targetVer.verdict === "contradicted" ? 1.4 : 0.45;
    }
    artifactReliability.set(art.artifactId, Math.max(0.08, Math.min(0.95, sigmoid(logit))));

    const locs = new Set<string>();
    for (const src of art.evidenceSources ?? []) {
      const normLoc = src.locator.trim().toLowerCase();
      if (normLoc && !normLoc.startsWith("harbor:")) locs.add(normLoc);
    }
    for (const f of [...(art.filesRead ?? []), ...art.filesModified]) {
      const norm = f.trim().toLowerCase();
      if (norm) locs.add(norm);
    }
    artifactLocators.set(art.artifactId, locs);
  }

  // Extract normalized claims from every active primary artifact.
  interface CandidateEntry {
    claim: AtomicClaim;
    artifact: OrchestratorArtifact;
    polarityBucket: "assert" | "refute" | "caveat";
    posSignedStems: Set<string>;
    negSignedStems: Set<string>;
    tokens: Set<string>;
    locators: Set<string>;
    lineage: AgentFamily;
    correlationGroup: string;
    canonicalModelId: string;
    reliability: number;
    hasToolOrHarborGrounding: boolean;
  }

  const hasSignedMarkerConflict = (a: CandidateEntry, b: CandidateEntry): boolean => {
    for (const s of a.posSignedStems) {
      if (b.negSignedStems.has(s)) return true;
    }
    for (const s of a.negSignedStems) {
      if (b.posSignedStems.has(s)) return true;
    }
    return false;
  };

  const entries: CandidateEntry[] = [];
  for (const art of activePrimary) {
    const lineage = artifactLineage.get(art.artifactId)!;
    const correlationGroup = `family:${lineage}`;
    const canonicalModelId = artifactCanonicalModel.get(art.artifactId)!;
    const reliability = artifactReliability.get(art.artifactId)!;
    const artToolOrHarbor =
      Boolean(art.harbor?.status === "passed" && !art.hostEscapeDetected) ||
      Boolean(art.evidenceSources?.some((s) => s.verifiedByTool)) ||
      art.filesModified.length > 0;

    const rawClaims: AtomicClaim[] =
      art.atomicClaims && art.atomicClaims.length > 0
        ? art.atomicClaims.map((c) => ({
            ...c,
            canonicalModelId: c.canonicalModelId ?? canonicalModelId,
            correlationGroup: c.correlationGroup || correlationGroup,
          }))
        : claimStatementsFor(art).map(({ claimId, statement }) => ({
            claimId,
            artifactId: art.artifactId,
            agentKey: art.agentKey,
            canonicalModelId,
            correlationGroup,
            statement,
            polarity: effectiveClaimPolarity({ polarity: "assert", statement }),
            confidence: art.confidence,
            evidenceSourceIds: [],
            isUnshared: false,
          }));

    const sourceLocById = new Map((art.evidenceSources ?? []).map((s) => [s.sourceId, s.locator.trim().toLowerCase()]));
    for (const claim of rawClaims) {
      const polarityBucket = effectiveClaimPolarity(claim);
      const { pos: posSignedStems, neg: negSignedStems } = extractPoolSignedStems(claim.statement);
      const tokens = normalizeClaimTopicTokens(claim.statement);
      const claimLocs = new Set<string>();
      for (const sid of claim.evidenceSourceIds) {
        const l = sourceLocById.get(sid);
        if (l && !l.startsWith("harbor:")) claimLocs.add(l);
      }
      if (claimLocs.size === 0) {
        for (const l of artifactLocators.get(art.artifactId) ?? []) {
          if (claim.statement.toLowerCase().includes(l.replace(/:\d+(?:-\d+)?$/, ""))) {
            claimLocs.add(l);
          }
        }
      }
      const claimToolGrounded =
        artToolOrHarbor ||
        claim.evidenceSourceIds.some((sid) => art.evidenceSources?.find((s) => s.sourceId === sid)?.verifiedByTool);

      entries.push({
        claim,
        artifact: art,
        polarityBucket,
        posSignedStems,
        negSignedStems,
        tokens,
        locators: claimLocs,
        lineage,
        correlationGroup,
        canonicalModelId,
        reliability,
        hasToolOrHarborGrounding: Boolean(claimToolGrounded),
      });
    }
  }

  const pairOf = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const judged = new Set(params.judgment?.judged ?? []);
  const judgedSame = new Set((params.judgment?.same ?? []).map(([a, b]) => pairOf(a, b)));
  const judgedConflicts = new Set((params.judgment?.conflicts ?? []).map(([a, b]) => pairOf(a, b)));
  const isJudgedPair = (a: CandidateEntry, b: CandidateEntry): boolean =>
    a.artifact.artifactId !== b.artifact.artifactId && judged.has(a.claim.claimId) && judged.has(b.claim.claimId);
  // Near-identical wording is decisive on its own, so a lax judge cannot lose "X is safe" / "X is not safe".
  const isRestatement = (a: CandidateEntry, b: CandidateEntry): boolean =>
    a.polarityBucket === b.polarityBucket && tokenJaccard(a.tokens, b.tokens) >= 0.9;
  const isJudgedConflict = (a: CandidateEntry, b: CandidateEntry): boolean =>
    isJudgedPair(a, b) &&
    (judgedConflicts.has(pairOf(a.claim.claimId, b.claim.claimId)) ||
      (a.polarityBucket !== b.polarityBucket &&
        a.polarityBucket !== "caveat" &&
        b.polarityBucket !== "caveat" &&
        tokenJaccard(a.tokens, b.tokens) >= 0.9));

  // Cluster entries. Claims the judge did not compare are partitioned by polarityBucket BEFORE Jaccard/locator
  // merging (>= 0.42).
  interface MutableCluster {
    clusterId: string;
    polarityBucket: "assert" | "refute" | "caveat";
    canonicalStatement: string;
    tokens: Set<string>;
    entries: CandidateEntry[];
  }
  const clustersAcc: MutableCluster[] = [];

  for (const entry of entries) {
    let bestCluster: MutableCluster | null = null;
    let bestSim = 0;
    for (const cl of clustersAcc) {
      // Hardening Note #3: never merge claims in conflict or opposing signed markers into the same cluster!
      if (cl.entries.some((e) => hasSignedMarkerConflict(e, entry) || isJudgedConflict(e, entry))) continue;
      const compared = cl.entries.filter((e) => isJudgedPair(e, entry));
      let sim: number;
      if (compared.length > 0) {
        const agrees = compared.some(
          (e) => judgedSame.has(pairOf(e.claim.claimId, entry.claim.claimId)) || isRestatement(e, entry),
        );
        sim = agrees ? 1 : 0;
      } else {
        if (cl.polarityBucket !== entry.polarityBucket) continue;
        const jacc = tokenJaccard(cl.tokens, entry.tokens);
        const sharedLoc =
          entry.locators.size > 0 &&
          cl.entries.some((e) => {
            for (const l of entry.locators) if (e.locators.has(l)) return true;
            return false;
          });
        sim = sharedLoc ? Math.max(jacc, jacc + 0.15) : jacc;
      }
      if (sim >= 0.42 && sim > bestSim) {
        bestSim = sim;
        bestCluster = cl;
      }
    }
    if (bestCluster) {
      bestCluster.entries.push(entry);
      for (const tok of entry.tokens) bestCluster.tokens.add(tok);
    } else {
      clustersAcc.push({
        clusterId: `CL${clustersAcc.length + 1}`,
        polarityBucket: entry.polarityBucket,
        canonicalStatement: entry.claim.statement,
        tokens: new Set(entry.tokens),
        entries: [entry],
      });
    }
  }

  // Compute correlation-discounted effectiveSupport & pooledConfidence per cluster (Hardening Note #4).
  const claimClusters: ClaimClusterSummary[] = [];
  const unsharedEvidence: UnsharedEvidenceItem[] = [];
  const seenUnsharedArtifactKeys = new Set<string>();

  for (const cl of clustersAcc) {
    // Deduplicate to at most 1 endorsement per primary artifact inside the cluster.
    const byArtifact = new Map<string, CandidateEntry>();
    for (const e of cl.entries) {
      if (!byArtifact.has(e.artifact.artifactId)) {
        byArtifact.set(e.artifact.artifactId, e);
      }
    }
    const endorsements = [...byArtifact.values()];

    const seenCanonicalModels = new Map<string, number>();
    const seenGroups = new Map<string, number>();
    const seenLocators = new Set<string>();

    let effectiveSupport = 0;
    let logitSum = 0;

    for (let i = 0; i < endorsements.length; i += 1) {
      const end = endorsements[i]!;
      const modelCount = seenCanonicalModels.get(end.canonicalModelId) ?? 0;
      const groupCount = seenGroups.get(end.correlationGroup) ?? 0;

      const endLocs = end.locators.size > 0 ? end.locators : (artifactLocators.get(end.artifact.artifactId) ?? new Set<string>());
      let sharedLocator = false;
      if (i > 0 && endLocs.size > 0) {
        for (const loc of endLocs) {
          if (seenLocators.has(loc)) {
            sharedLocator = true;
            break;
          }
        }
      }

      let weight = 1.0;
      if (i > 0) {
        if (modelCount > 0) {
          // Same canonical model (rho = 0.80 -> w = 0.20)
          weight = Math.pow(1 - 0.8, modelCount);
        } else if (groupCount > 0) {
          // Same lineage (rho = 0.65 -> w = 0.35; additional 0.85x if also sharing a locator)
          weight = Math.pow(1 - 0.65, groupCount) * (sharedLocator ? 0.85 : 1.0);
        } else if (sharedLocator) {
          // Cross-family shared locator (rho = 0.50 -> w = 0.50): strictly > same-lineage (0.35) and < disjoint (1.00)
          weight = 1 - 0.5;
        }
      }

      effectiveSupport += weight;
      logitSum += weight * logitOf(end.reliability);

      seenCanonicalModels.set(end.canonicalModelId, modelCount + 1);
      seenGroups.set(end.correlationGroup, groupCount + 1);
      for (const loc of endLocs) seenLocators.add(loc);
    }

    const pooledConfidence = Number(sigmoid(logitSum).toFixed(3));
    const supportingArtifactIds = endorsements.map((e) => e.artifact.artifactId);
    const supportingFamilies = [...new Set(endorsements.map((e) => e.lineage))];

    const hasFalsified = endorsements.some((e) => {
      const ver = activeTargetVerdicts.get(e.artifact.artifactId);
      return ver && !ver.resolved && ver.verdict === "contradicted";
    });
    const hasContested = endorsements.some((e) => {
      const ver = activeTargetVerdicts.get(e.artifact.artifactId);
      return ver && !ver.resolved && ver.verdict === "issues-found";
    });
    const anyGrounded = endorsements.some((e) => e.hasToolOrHarborGrounding);

    let status: ClaimClusterSummary["status"] = "corroborated";
    if (hasFalsified) {
      status = "falsified";
    } else if (hasContested) {
      status = "contested";
    } else if (supportingArtifactIds.length === 1) {
      status = anyGrounded ? "unshared-grounded" : "contested";
    }

    claimClusters.push({
      clusterId: cl.clusterId,
      canonicalStatement: cl.canonicalStatement,
      supportingArtifactIds,
      challengingArtifactIds: [],
      supportingFamilies,
      effectiveSupport: Number(effectiveSupport.toFixed(3)),
      pooledConfidence,
      status,
    });

    // Hidden-Profile Stasser-Titus unshared evidence isolation
    if (supportingArtifactIds.length === 1) {
      const sole = endorsements[0]!;
      sole.claim.isUnshared = true;
      const targetVer = activeTargetVerdicts.get(sole.artifact.artifactId);
      const corroborationStatus: UnsharedEvidenceItem["corroborationStatus"] =
        targetVer && !targetVer.resolved && targetVer.verdict === "contradicted"
          ? "falsified"
          : targetVer && !targetVer.resolved && targetVer.verdict === "issues-found"
            ? "contested"
            : isChecked(sole.artifact)
              ? "verified"
              : "unverified";

      const locs = [...(sole.locators.size > 0 ? sole.locators : (artifactLocators.get(sole.artifact.artifactId) ?? []))].slice(0, 6);
      const dedupKey = `${sole.artifact.artifactId}:${sole.claim.statement.toLowerCase().slice(0, 80)}`;
      if (!seenUnsharedArtifactKeys.has(dedupKey)) {
        seenUnsharedArtifactKeys.add(dedupKey);
        unsharedEvidence.push({
          evidenceId: `UE${unsharedEvidence.length + 1}`,
          artifactId: sole.artifact.artifactId,
          agentKey: sole.artifact.agentKey,
          callsign: sole.artifact.callsign,
          summary: sole.claim.statement,
          sourceLocators: locs,
          corroborationStatus,
        });
      }
    }
  }

  // Also preserve explicit Tier-1 unsharedEvidence items from artifacts if not already captured.
  for (const art of activePrimary) {
    for (const ue of art.unsharedEvidence ?? []) {
      const dedupKey = `${art.artifactId}:${ue.toLowerCase().slice(0, 80)}`;
      if (seenUnsharedArtifactKeys.has(dedupKey)) continue;
      seenUnsharedArtifactKeys.add(dedupKey);
      const targetVer = activeTargetVerdicts.get(art.artifactId);
      unsharedEvidence.push({
        evidenceId: `UE${unsharedEvidence.length + 1}`,
        artifactId: art.artifactId,
        agentKey: art.agentKey,
        callsign: art.callsign,
        summary: clipAtWordBoundary(ue, 400),
        sourceLocators: [...(artifactLocators.get(art.artifactId) ?? [])].slice(0, 6),
        corroborationStatus:
          targetVer && !targetVer.resolved && targetVer.verdict === "contradicted"
            ? "falsified"
            : targetVer && !targetVer.resolved && targetVer.verdict === "issues-found"
              ? "contested"
              : isChecked(art)
                ? "verified"
                : "unverified",
      });
    }
  }

  // A conflict is settled only by a verdict that bears on it: a verified artifact that had both positions in
  // front of it, or verification that accepts one side and contradicts every artifact on the other. Two sides
  // each verified on their own, or a verdict about something else, settle nothing.
  const conflictSettlement = (sideA: readonly string[], sideB: readonly string[]): string | null => {
    const onlyA = sideA.filter((id) => !sideB.includes(id));
    const onlyB = sideB.filter((id) => !sideA.includes(id));

    const arbiters = activeArtifacts.filter((r) => {
      const seen = depsByArtifact.get(r.artifactId);
      const saw = (side: readonly string[]) => side.some((id) => id !== r.artifactId && seen?.has(id));
      return (
        r.verifiedArtifactId === null &&
        !r.salvagedPartial &&
        endorsed.has(r.artifactId) &&
        !rejected.has(r.artifactId) &&
        saw(onlyA.length > 0 ? onlyA : sideA) &&
        saw(onlyB.length > 0 ? onlyB : sideB)
      );
    });
    if (arbiters.length > 0) {
      const split = arbiters.some((r) => onlyA.includes(r.artifactId)) && arbiters.some((r) => onlyB.includes(r.artifactId));
      return split
        ? null
        : `Settled by ${arbiters.map((r) => r.artifactId).join(", ")}, which weighed both positions and was independently verified.`;
    }
    // Verdicts choose only between sides that each have an artifact of their own.
    if (onlyA.length === 0 || onlyB.length === 0) return null;

    const accepted = (side: readonly string[], other: readonly string[]) =>
      independentAudits.find(
        (v) =>
          v.verdict === "verified" &&
          side.includes(v.verifiedArtifactId!) &&
          !rejected.has(v.verifiedArtifactId!) &&
          (other.every((id) => rejected.has(id) && !endorsed.has(id)) ||
            other.some((id) => depsByArtifact.get(v.artifactId)?.has(id))),
      );
    const winA = accepted(onlyA, onlyB);
    const winB = accepted(onlyB, onlyA);
    const winner = winA && !winB ? winA : winB && !winA ? winB : null;
    return winner ? `Settled by verification ${winner.artifactId}, which accepted ${winner.verifiedArtifactId}.` : null;
  };

  // Emit FaultLineRecords:
  // 1. Opposing polarity clusters on overlapping topic (>= 0.42)
  // 2. Unresolved verification verdicts (issues-found / contradicted)
  // 3. Close competing hypotheses across distinct artifacts (< 0.15 pooledConfidence delta)
  const faultLines: FaultLineRecord[] = [];
  const seenFaultPairKeys = new Set<string>();
  const known = { files: new Map<string, string[]>(), movedOn: new Map<string, boolean>() };
  const remember = <T>(found: Map<string, T>, key: string, find: () => T): T => {
    if (!found.has(key)) found.set(key, find());
    return found.get(key)!;
  };
  const movedOn = (a: CandidateEntry, b: CandidateEntry): boolean => {
    const [early, late] = a.artifact.wave <= b.artifact.wave ? [a, b] : [b, a];
    const [from, to] = [early.artifact.artifactId, late.artifact.artifactId];
    const files = remember(known.files, `${from} ${to}`, () => filesChangedBetween(early.artifact, late.artifact, params.blackboard));
    return files.length > 0 && remember(known.movedOn, `${early.claim.claimId} ${to}`, () => isAbout(early.claim.statement, early.locators, files));
  };

  for (let i = 0; i < clustersAcc.length; i += 1) {
    for (let j = i + 1; j < clustersAcc.length; j += 1) {
      const cA = clustersAcc[i]!;
      const cB = clustersAcc[j]!;
      const sumA = claimClusters[i]!;
      const sumB = claimClusters[j]!;
      const overlap = tokenJaccard(cA.tokens, cB.tokens);
      // "It crashes" and, after the repair, "it does not": the project has moved on, and nobody disagrees.
      const sameState = cA.entries.some((eA) => cB.entries.some((eB) => !movedOn(eA, eB)));
      if (!sameState) continue;
      // Wording decides only where the judge did not compare every pair.
      const allJudged = cA.entries.every((eA) => cB.entries.every((eB) => isJudgedPair(eA, eB)));
      const judgedOpposed = cA.entries.some((eA) => cB.entries.some((eB) => isJudgedConflict(eA, eB)));
      const isOpposingPolarity =
        !allJudged &&
        ((cA.polarityBucket === "assert" && cB.polarityBucket === "refute") ||
          (cA.polarityBucket === "refute" && cB.polarityBucket === "assert"));
      const isSignedMarkerConflict = cA.entries.some((eA) =>
        cB.entries.some((eB) => hasSignedMarkerConflict(eA, eB)),
      );
      const isDirectConflict = judgedOpposed || isOpposingPolarity || isSignedMarkerConflict;
      const isCloseCompetition =
        !allJudged &&
        !isDirectConflict &&
        overlap >= 0.35 &&
        overlap < 0.95 &&
        sumA.pooledConfidence >= 0.35 &&
        sumB.pooledConfidence >= 0.35 &&
        Math.abs(sumA.pooledConfidence - sumB.pooledConfidence) < 0.15 &&
        sumA.supportingArtifactIds.some((id) => !sumB.supportingArtifactIds.includes(id));

      if (
        judgedOpposed ||
        (isOpposingPolarity && overlap >= 0.42) ||
        (isSignedMarkerConflict && overlap >= 0.3) ||
        isCloseCompetition
      ) {
        const oppArts = [...new Set([...sumA.supportingArtifactIds, ...sumB.supportingArtifactIds])].sort();
        const pairKey = `clusters:${oppArts.join(",")}:${cA.clusterId}:${cB.clusterId}`;
        if (seenFaultPairKeys.has(pairKey)) continue;
        seenFaultPairKeys.add(pairKey);

        if (isDirectConflict) {
          sumA.challengingArtifactIds = [...new Set([...sumA.challengingArtifactIds, ...sumB.supportingArtifactIds])];
          sumB.challengingArtifactIds = [...new Set([...sumB.challengingArtifactIds, ...sumA.supportingArtifactIds])];
          sumA.status = "contested";
          sumB.status = "contested";
        }

        const oppFamilies = [...new Set([...sumA.supportingFamilies, ...sumB.supportingFamilies])];
        const settlement = conflictSettlement(sumA.supportingArtifactIds, sumB.supportingArtifactIds);
        faultLines.push({
          faultLineId: `FL${faultLines.length + 1}`,
          topic: cA.canonicalStatement.slice(0, 140),
          claimIds: [
            ...cA.entries.map((e) => e.claim.claimId),
            ...cB.entries.map((e) => e.claim.claimId),
          ].slice(0, 8),
          opposingArtifactIds: oppArts,
          opposingFamilies: oppFamilies,
          // One artifact qualifying its own claim is not a conflict between agents: nothing could settle it.
          severity: isDirectConflict && oppArts.length > 1 ? "high" : "medium",
          status: settlement ? "resolved" : "open",
          ...(settlement ? { resolutionSummary: settlement } : {}),
        });
      }
    }
  }

  for (const v of verificationArts) {
    if (v.verdict !== "issues-found" && v.verdict !== "contradicted") continue;
    // Skip unformatted/control-JSON fallback artifacts that did not emit a real critique or uncertainty.
    if (!isActionableVerificationIssue(v)) continue;
    const resolved = isVerificationResolvedLater(v);
    const targetId = v.verifiedArtifactId;
    const targetArt = targetId ? artById.get(targetId) : null;
    const oppArts = [v.artifactId, ...(targetId ? [targetId] : [])];
    const vExec = execByKey.get(v.agentKey);
    const tExec = targetArt ? execByKey.get(targetArt.agentKey) : undefined;
    const oppFamilies = [
      ...new Set(
        [
          vExec?.profile.modelLineage ?? vExec?.profile.family,
          tExec?.profile.modelLineage ?? tExec?.profile.family,
        ].filter((f): f is AgentFamily => Boolean(f)),
      ),
    ];
    faultLines.push({
      faultLineId: `FL${faultLines.length + 1}`,
      topic: (v.keyFindings[0] ?? v.summary ?? `${v.verdict} on ${targetId ?? "target"}`).slice(0, 140),
      claimIds: (v.atomicClaims ?? []).map((c) => c.claimId).slice(0, 6),
      opposingArtifactIds: oppArts,
      opposingFamilies: oppFamilies,
      severity: v.verdict === "contradicted" ? "high" : "medium",
      status: resolved ? "resolved" : "open",
      ...(resolved ? { resolutionSummary: "Addressed by subsequent verified refinement/debate." } : {}),
    });
  }

  // Distinct model lineages across active primary artifacts
  const uniqueLineages = new Set<string>([...artifactLineage.values()]);
  const effectiveIndependentFamilies = uniqueLineages.size;

  return {
    clusters: claimClusters,
    unsharedEvidence,
    faultLines,
    effectiveIndependentFamilies,
  };
}

/** Conservative per-million-token blended fallback USD rates for cloud models when exact billing rates are unavailable. */
const FAMILY_USD_PER_M_TOKENS: Readonly<Record<AgentFamily, { input: number; output: number }>> = {
  muse: { input: 2.0, output: 8.0 },
  gpt: { input: 2.5, output: 10.0 },
  claude: { input: 3.0, output: 15.0 },
  gemini: { input: 1.25, output: 5.0 },
  qwen: { input: 0.6, output: 2.4 },
  gemma: { input: 0.2, output: 0.6 },
  medgemma: { input: 0.0, output: 0.0 },
  cellgemma: { input: 0.0, output: 0.0 },
  llama: { input: 0.4, output: 1.2 },
  deepseek: { input: 0.55, output: 2.2 },
  visual: { input: 0.0, output: 0.0 },
  other: { input: 1.5, output: 6.0 },
};

export function estimateTokenCostUsd(params: {
  usage: TokenUsage | null | undefined;
  locality: ModelLocality;
  isLocalWeight?: boolean;
  family: AgentFamily;
}): number {
  if (!params.usage) return 0;
  // Local weights & local/tailnet endpoints are strictly $0 API cost.
  if (params.locality === "local" || params.locality === "tailnet" || params.isLocalWeight) {
    return 0;
  }
  const rates = FAMILY_USD_PER_M_TOKENS[params.family] ?? FAMILY_USD_PER_M_TOKENS.other;
  const cachedIn = Math.max(0, params.usage.cachedInputTokens ?? 0);
  const uncachedIn = Math.max(0, (params.usage.inputTokens ?? 0) - cachedIn);
  const out = Math.max(0, params.usage.outputTokens ?? 0);
  // Cached input tokens typically cost ~25% of uncached input.
  const cost = ((uncachedIn + cachedIn * 0.25) / 1_000_000) * rates.input + (out / 1_000_000) * rates.output;
  return Number.isFinite(cost) && cost > 0 ? cost : 0;
}

export function createBudgetLedger(limits: {
  maxTotalTokens?: number | null;
  maxCostUsd?: number | null;
}): OrchestratorBudgetLedger {
  const maxTotalTokens =
    typeof limits.maxTotalTokens === "number" && Number.isFinite(limits.maxTotalTokens) && limits.maxTotalTokens > 0
      ? Math.trunc(limits.maxTotalTokens)
      : null;
  const maxCostUsd =
    typeof limits.maxCostUsd === "number" && Number.isFinite(limits.maxCostUsd) && limits.maxCostUsd > 0
      ? Number(limits.maxCostUsd)
      : null;
  return {
    maxTotalTokens,
    maxCostUsd,
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    estimatedCostUsd: 0,
    exceeded: false,
    exceededReason: null,
  };
}

export function recordBudgetUsage(
  ledger: OrchestratorBudgetLedger,
  params: {
    usage: TokenUsage | null | undefined;
    locality: ModelLocality;
    isLocalWeight?: boolean;
    family: AgentFamily;
  },
): OrchestratorBudgetLedger {
  if (params.usage) {
    ledger.inputTokens += Math.max(0, params.usage.inputTokens ?? 0);
    ledger.outputTokens += Math.max(0, params.usage.outputTokens ?? 0);
    ledger.cachedInputTokens += Math.max(0, params.usage.cachedInputTokens ?? 0);
    ledger.totalTokens += Math.max(0, params.usage.totalTokens ?? 0);
    const deltaCost = estimateTokenCostUsd(params);
    ledger.estimatedCostUsd = Number((ledger.estimatedCostUsd + deltaCost).toFixed(6));
  }
  if (!ledger.exceeded) {
    if (ledger.maxTotalTokens !== null && ledger.totalTokens >= ledger.maxTotalTokens) {
      ledger.exceeded = true;
      ledger.exceededReason = `Token budget reached (${ledger.totalTokens.toLocaleString()} / ${ledger.maxTotalTokens.toLocaleString()} tokens).`;
    } else if (ledger.maxCostUsd !== null && ledger.estimatedCostUsd >= ledger.maxCostUsd) {
      ledger.exceeded = true;
      ledger.exceededReason = `Cost budget reached ($${ledger.estimatedCostUsd.toFixed(4)} / $${ledger.maxCostUsd.toFixed(2)} USD).`;
    }
  }
  return ledger;
}
