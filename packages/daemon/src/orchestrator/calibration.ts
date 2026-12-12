import type { TokenUsage } from "../research/types.js";
import type {
  AgentFamily,
  ModelLocality,
  OrchestratorCertaintyMetrics,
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

  // Base validity estimate from conservative hierarchical posterior.
  let pValid = input.posterior.coldStartLocked
    ? Math.min(0.75, input.posterior.conservativePassBound)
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
      if (score < prev.score) {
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
