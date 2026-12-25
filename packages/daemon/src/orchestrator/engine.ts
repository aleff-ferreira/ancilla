import { addUsage, ZERO_USAGE } from "../research/types.js";
import { classifyProviderIsolationProfile } from "../providers/types.js";
import { pathsOfCopy } from "./copyPaths.js";
import {
  CrossInhibitoryStoppingGuard,
  LyapunovProgressGuard,
  collectJudgeableClaims,
  computeCompetencePosterior,
  foundationsOf,
  createBudgetLedger,
  evaluateVerificationVoC,
  inferCalibrationDomain,
  makeCalibrationKey,
  poolBlackboardClaims,
  recordBudgetUsage,
} from "./calibration.js";
import {
  ORCHESTRATOR_CLAIM_JUDGMENT_JSON_SCHEMA,
  ORCHESTRATOR_VERDICT_JSON_SCHEMA,
  buildBlackboardArtifact,
  buildOrchestratorWaveJsonSchema,
  containsJsonAnswer,
  isActionableVerificationIssue,
  isIndependentVerification,
  isPureVisualUpscaler,
  parseClaimJudgment,
  parseWaveDecision,
  sanitizeToolTraceLocator,
  stripThinkBlocks,
} from "./parse.js";
import { LEAD_AGENT_KEY, leadAsExecutor, planLocalGpuCohostPacks, resolveModelLineage, type LocalGpuPackGroupInput } from "./profile.js";
import { PROGRAM_OPTION, checksItself, computeAnswer, sameResult, type ComputedAnswer } from "./programs.js";
import {
  INDEPENDENT_PROJECT_INSTRUCTIONS,
  INDEPENDENT_SOLUTION_INSTRUCTIONS,
  buildClaimJudgePrompt,
  buildConvergencePrompt,
  buildExecutorTaskPrompt,
  buildFinishWorkPrompt,
  buildIndependentPrompt,
  buildOrchestratorWavePrompt,
  buildSettleAnswersPrompt,
  buildSettleVersionsPrompt,
  GIT_HISTORY_WORDS,
  buildSynthesisPrompt,
  correctsReport,
  extractSalientExcerpts,
  describeSubmodules,
  WAVE_RETRY_NUDGE,
} from "./prompts.js";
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
import { STOPPED_BY_USER, endedEarly } from "./types.js";
import type {
  CandidatePatchBundle,
  EndedServer,
  HarborVerificationSummary,
  HostIntegritySnapshot,
  PromotionResult,
  TaintTag,
  TxnRunHandle,
  TxnWorktreeLease,
} from "./txnTypes.js";
import type {
  ClaimJudgment,
  ClaimPoolSummary,
  CompiledExecutorSpec,
  CompiledOrchestratorSpec,
  CriterionEvaluationRecord,
  ExecutorMode,
  ExecutorPlacementHint,
  ExecutorRunRequest,
  ExecutorRunResult,
  FaultLineRecord,
  ModelLocality,
  OrchestratorAgentSelection,
  OrchestratorArtifact,
  OrchestratorChangeEvent,
  OrchestratorControlResponse,
  OrchestratorConvergenceMetrics,
  OrchestratorCostCategory,
  OrchestratorDispatchRecord,
  OrchestratorEngineDeps,
  OrchestratorEngineInput,
  OrchestratorEngineOutcome,
  OrchestratorHypothesis,
  OrchestratorMissionItem,
  OrchestratorResilienceSummary,
  OrchestratorRunView,
  OrchestratorStrategy,
  OrchestratorTeamBlueprint,
  OrchestratorWaveDecision,
  OrchestratorWaveRecord,
  PlacementLeaseGrant,
  PlacementLeaseOutcome,
  PlacementLeaseRequest,
  PlannedDispatch,
  SynthesisCoherenceReport,
} from "./types.js";
import type { OrchestratorBudgetLedger } from "./txnTypes.js";
import { compareVersions, describeDifferences, type ChangedFiles } from "./versions.js";

function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

function cloneView(view: OrchestratorRunView): OrchestratorRunView {
  return JSON.parse(JSON.stringify(view)) as OrchestratorRunView;
}

export interface HarborCandidateLike {
  harbor?: HarborVerificationSummary | null;
  hostEscapeDetected?: boolean;
}

function isHarborCandidateValid(candidate: HarborCandidateLike): boolean {
  return Boolean(
    !candidate.hostEscapeDetected &&
      candidate.harbor &&
      candidate.harbor.status === "passed" &&
      !candidate.harbor.hostEscapeDetected &&
      candidate.harbor.tamperedPaths.length === 0,
  );
}

function harborCandidateScoreMetrics(candidate: HarborCandidateLike): {
  valid: number;
  objectiveScore: number | null;
  passRatio: number | null;
  failureCount: number;
  passedTests: number;
} {
  const h = candidate.harbor;
  const valid = isHarborCandidateValid(candidate) ? 1 : 0;
  const objectiveScore =
    h && typeof h.objectiveScore === "number" && Number.isFinite(h.objectiveScore)
      ? h.objectiveScore
      : null;
  const passRatio =
    h && h.executedTests !== null && h.executedTests > 0 && h.passedTests !== null
      ? h.passedTests / h.executedTests
      : null;
  const failureCount =
    h && h.executedTests !== null && h.passedTests !== null
      ? Math.max(0, h.executedTests - h.passedTests)
      : h?.exitCode
        ? 1
        : 0;
  const passedTests = h?.passedTests ?? 0;
  return { valid, objectiveScore, passRatio, failureCount, passedTests };
}

function compareHarborCandidates(a: HarborCandidateLike, b: HarborCandidateLike): number {
  const sa = harborCandidateScoreMetrics(a);
  const sb = harborCandidateScoreMetrics(b);
  if (sb.valid !== sa.valid) return sb.valid - sa.valid;
  if (sa.objectiveScore !== null && sb.objectiveScore !== null) {
    if (sb.objectiveScore !== sa.objectiveScore) return sb.objectiveScore - sa.objectiveScore;
  } else if (sa.objectiveScore !== null || sb.objectiveScore !== null) {
    const effA = sa.objectiveScore ?? sa.passRatio ?? 0;
    const effB = sb.objectiveScore ?? sb.passRatio ?? 0;
    if (effB !== effA) return effB - effA;
  }
  if (sa.passRatio !== null && sb.passRatio !== null) {
    if (sb.passRatio !== sa.passRatio) return sb.passRatio - sa.passRatio;
  } else if (sa.passRatio !== null || sb.passRatio !== null) {
    return sb.passRatio !== null ? 1 : -1;
  }
  if (sa.failureCount !== sb.failureCount) return sa.failureCount - sb.failureCount;
  if (sb.passedTests !== sa.passedTests) return sb.passedTests - sa.passedTests;
  return 0;
}

/**
 * Bounded Best@k Harbor candidate selector: chooses the highest-scoring
 * (`objectiveScore` > `passedTests / executedTests` > lowest failure count)
 * Harbor-`passed`, tamper-free, host-escape-free candidate.
 */
export function selectBestHarborCandidate<T extends HarborCandidateLike>(candidates: readonly T[]): T | null {
  const valid = candidates.filter((c) => isHarborCandidateValid(c));
  if (valid.length === 0) return null;
  return [...valid].sort(compareHarborCandidates)[0] ?? null;
}

function resolveRootLineageId(
  artifactId: string,
  blackboard: readonly OrchestratorArtifact[],
): string {
  const byId = new Map(blackboard.map((a) => [a.artifactId, a]));
  const visited = new Set<string>();
  let cur = artifactId;
  while (cur && !visited.has(cur)) {
    visited.add(cur);
    const art = byId.get(cur);
    if (!art) break;
    const parentId = art.supersedesArtifactId ?? art.verifiedArtifactId ?? null;
    if (!parentId || !byId.has(parentId)) break;
    cur = parentId;
  }
  return cur;
}

const MAX_REPAIRS_PER_ROOT_PER_EPOCH = 2;

function getRepairAttemptsForRoot(
  repairAttemptsByRoot: ReadonlyMap<string, { count: number; lastEpoch: number }> | undefined,
  rootId: string,
  epoch: number,
): number {
  const entry = repairAttemptsByRoot?.get(rootId);
  if (!entry || entry.lastEpoch !== epoch) return 0;
  return entry.count;
}

function recordRepairAttemptForRoot(
  repairAttemptsByRoot: Map<string, { count: number; lastEpoch: number }> | undefined,
  rootId: string,
  epoch: number,
): void {
  if (!repairAttemptsByRoot) return;
  const entry = repairAttemptsByRoot.get(rootId);
  if (!entry || entry.lastEpoch !== epoch) {
    repairAttemptsByRoot.set(rootId, { count: 1, lastEpoch: epoch });
  } else {
    entry.count += 1;
  }
}

/** Whether a criterion is met: every check of its latest round has to say so. Null while nobody has checked it. */
function metByLastChecks(results: readonly CriterionEvaluationRecord[] | undefined): boolean | null {
  if (!results || results.length === 0) return null;
  const last = Math.max(...results.map((r) => r.wave ?? 0));
  return results.every((r) => (r.wave ?? 0) < last || r.satisfied);
}

/** Enters what an independent check found. What agents say of their own work is no check. */
export function enterCriterionChecks(
  checklist: readonly OrchestratorMissionItem[],
  results: readonly CriterionEvaluationRecord[],
  wave: number,
): OrchestratorMissionItem[] {
  return checklist.map((item) => {
    const found = results.filter((r) => r.criterionId === item.id);
    if (found.length === 0) return item;
    const criterionResults = [...(item.criterionResults ?? []), ...found.map((r) => ({ ...r, wave }))];
    const status = metByLastChecks(criterionResults) ? "verified" : item.status === "blocked" ? "blocked" : "in-progress";
    return { ...item, status, criterionResults };
  });
}

/** The checkable criteria that are still open. Tests that ran outrank them. */
function openCriteria(
  missionChecklist: readonly OrchestratorMissionItem[] | undefined,
  harborSummary: HarborVerificationSummary | null | undefined,
): OrchestratorMissionItem[] {
  if (harborSummary && harborSummary.status !== "skipped" && harborSummary.status !== "error") return [];
  return (missionChecklist ?? []).filter((item) => item.checkableCriterion?.trim() && item.status !== "verified");
}

/**
 * Adds to a report on the text what the agents left open. It says nothing against the text: writing that anew cannot
 * confirm a criterion, so it must neither cost another call nor replace a good answer.
 */
export function withOpenCriteria(
  report: SynthesisCoherenceReport,
  missionChecklist: readonly OrchestratorMissionItem[] | undefined,
  harborSummary: HarborVerificationSummary | null | undefined,
): SynthesisCoherenceReport {
  const open = openCriteria(missionChecklist, harborSummary);
  if (open.length === 0) return report;
  return {
    ...report,
    openCriteriaCount: open.length,
    detectedIssues: [
      ...report.detectedIssues,
      `${open.length} unresolved binary checkable criteri${open.length === 1 ? "on" : "a"} (${open.map((c) => c.id).slice(0, 4).join(", ")}).`,
    ],
  };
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

const NEGATED_VISION_PHRASE_RE =
  /\b(?:0|zero|no|without)\s+(?:images?|pictures?|photos?|scans?|visuals?|screenshots?|diagrams?|charts?|x-?rays?|radiographs?|slices?)\b|\btext[- ]only\b/gi;
const EXPLICIT_IMAGE_REF_RE =
  /\.(?:png|jpe?g|webp|gif|bmp|tiff?|dicom|dcm)\b|\/api\/mesh\/media\/|data:image\/|!\[[^\]]*\]\([^)]+\)|\bread_image\b/i;
const POSITIVE_VISUAL_CUE_RE =
  /\b(?:image|images|screenshot|screenshots|diagram|diagrams|chart|charts|xray|x-rays?|radiograph|radiographs|ct\s*scans?|mri|histopathology|slice|slices|visually|visual\s+(?:inspect|inspection|review|audit|analysis)|photo|photos|picture|pictures)\b/i;

export function inferDispatchRequiresVisionInputs(params: {
  mode: ExecutorMode;
  hasVision: boolean;
  taskTitle: string;
  instructions: string;
  inputMedia?: readonly string[];
}): boolean {
  if (params.mode === "visual") return true;
  if (!params.hasVision) return false;
  if ((params.inputMedia?.length ?? 0) > 0) return true;
  const combined = `${params.taskTitle}\n${params.instructions}`;
  if (/\/api\/mesh\/media\/|data:image\/|!\[[^\]]*\]\([^)]+\)/i.test(combined)) return true;
  if (params.mode === "pure-inference") return false;
  const scrubbed = combined.replace(NEGATED_VISION_PHRASE_RE, " ");
  if (EXPLICIT_IMAGE_REF_RE.test(scrubbed)) return true;
  return POSITIVE_VISUAL_CUE_RE.test(scrubbed);
}

export function buildExecutorPlacementHint(
  executor: CompiledExecutorSpec,
  requiresVisionInputs: boolean,
  allowCrossHostOverflow = true,
  requiresTools?: boolean,
): ExecutorPlacementHint {
  return {
    canonicalModelId: executor.canonicalId ?? executor.modelId,
    requiresVisionInputs,
    ...(requiresTools !== undefined ? { requiresTools } : {}),
    estimatedVramMiB: executor.profile.estimatedVramMiB ?? null,
    preferredAccountId: executor.accountId,
    allowCrossHostOverflow,
  };
}

export const CONTEXT_OVERFLOW_RE =
  /exceeds?\s+(?:the\s+)?(?:available\s+)?context\s+(?:size|length|window)|exceeds?\s+available\s+context|insufficient\s+context\s+window|exceed_context_size|maximum\s+context\s+(?:length|window|tokens)|context[_\s-]length[_\s-]?exceeded|max_model_len|\bn_ctx(?:_seq)?\b|prompt\s+is\s+too\s+long|exceeds?\s+the\s+maximum\s+(?:number\s+of\s+)?tokens|too\s+many\s+(?:input\s+)?tokens|input\s+(?:length|tokens?)[^.\n]{0,40}exceed|requested\s+\d[\d,]*\s+tokens\s+(?:in\s+the\s+messages|exceed)/i;

export function classifyPlacementOutcome(
  result: ExecutorRunResult | null | undefined,
  err: unknown,
  aborted: boolean,
): PlacementLeaseOutcome {
  if (aborted || result?.status === "cancelled") {
    return "cancelled";
  }
  if (result?.status === "completed" && result.text.trim().length > 0) {
    return "ok";
  }
  if (result?.failureKind === "busy") {
    return "busy";
  }
  if (result?.failureKind === "host-down") {
    return "host-down";
  }
  const errMsg = result?.error ?? (err instanceof Error ? err.message : String(err ?? ""));
  if (
    /\b409\b|runtime_busy|insufficient_physical_vram|does not physically fit|all gpus are busy|gpus remained busy|cannot evict active model|actively serving|currently loading|stopped before request lease/i.test(
      errMsg,
    ) &&
    !CONTEXT_OVERFLOW_RE.test(errMsg)
  ) {
    return "busy";
  }
  if (
    /econnrefused|econnreset|etimedout|enotfound|ehostunreach|epipe|fetch failed|socket hang up|other side closed|could not be reached|timed out starting session|\b50[234]\b/i.test(
      errMsg,
    )
  ) {
    return "host-down";
  }
  return "ok";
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

/**
 * The checks that a repair or debate has read since, whatever the Lead called its wave. What is open then is how the
 * repair fares, not the old check.
 */
function answeredVerifications(view: Pick<OrchestratorRunView, "waves" | "blackboard">): Set<string> {
  const changedFiles = new Set(view.blackboard.filter((a) => a.filesModified.length > 0).map((a) => a.artifactId));
  return new Set(
    view.waves.flatMap((w) =>
      w.dispatches
        .filter((d) => d.status === "completed" && !d.verifyArtifactId)
        .filter((d) => w.kind === "refine" || w.kind === "debate" || w.kind === "repair" || changedFiles.has(d.artifactId ?? ""))
        .flatMap((d) => d.dependsOnArtifacts),
    ),
  );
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
      // After a second repair, the check of the last version also settles what the first repair had answered.
      return foundationsOf(view.waves, later.verifiedArtifactId).has(v.artifactId);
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
  for (const a of primaryNonVisual) {
    if (verifiedTargets.has(a.artifactId)) continue;
    if (
      (a.validityState === "valid" || a.validityState === "early-cutoff-preserved") &&
      a.supersedesArtifactId
    ) {
      const oldArt = artById.get(a.supersedesArtifactId);
      if (oldArt && oldArt.decisionDigest && oldArt.decisionDigest === a.decisionDigest) {
        const oldVerifications = independentVerifications.filter(
          (v) => v.verifiedArtifactId === oldArt.artifactId,
        );
        const latestOldVer = oldVerifications[oldVerifications.length - 1];
        if (latestOldVer && latestOldVer.verdict === "verified") {
          verifiedTargets.add(a.artifactId);
        }
      }
    }
  }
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

  // The rounds that these figures weigh are those of a planned run. A converging team has converged once it has one result.
  const oneResult = view.settledBy !== undefined;
  if (oneResult) {
    status = "converged";
    recommendation = "ready-to-synthesize";
    rationale =
      view.settledBy === "agreement"
        ? "Agents reached the same result separately."
        : "What the agents differed on was settled into one result.";
  }

  return {
    score: oneResult ? 100 : score,
    verificationCoverage: Number(verificationCoverage.toFixed(3)),
    agreementScore: oneResult ? 1 : Number(agreementScore.toFixed(3)),
    diversityScore: Number(diversityScore.toFixed(3)),
    certaintyScore: certaintyScore !== null ? Number(certaintyScore.toFixed(3)) : null,
    marginalGain: Number(marginalGain.toFixed(3)),
    missionCoverage: Number(missionCoverage.toFixed(3)),
    unresolvedContradictions: oneResult ? 0 : unresolvedContradictions,
    openUncertainties,
    status,
    recommendation,
    rationale,
  };
}

function hasActionableIssues(
  view: Pick<OrchestratorRunView, "blackboard" | "waves"> & { blueprint?: OrchestratorRunView["blueprint"] },
  claimPool: ClaimPoolSummary | null | undefined,
): boolean {
  const unresolved = findUnresolvedVerifications(view);
  if (unresolved.some((v) => isActionableVerificationIssue(v))) {
    return true;
  }
  return Boolean(claimPool?.faultLines.some((f) => f.status !== "resolved"));
}

/** The files among these that lie in a folder, named from there; Ancilla's own are left out. */
function filesWithin(folder: string, paths: readonly string[]): string[] {
  const names = paths.flatMap((path) => {
    if (path.startsWith(`${folder}/`) || path.startsWith(`${folder}\\`)) return [path.slice(folder.length + 1)];
    return /^(?:[a-z]:)?[\\/]/i.test(path) ? [] : [path];
  });
  return [...new Set(names)].filter((name) => !name.startsWith(".ancilla"));
}

interface StepsAfterChanges {
  /** The wave whose steps they follow, and what it was for. */
  wave: number;
  decision: OrchestratorWaveDecision;
  steps: Array<{ step: PlannedDispatch; after: number[] }>;
}

/** Takes the steps out of a wave that follow a change to files in the same wave. Indices stay within each part. */
function splitAfterChanges(
  dispatches: readonly PlannedDispatch[],
  changesFiles: (d: PlannedDispatch) => boolean,
): { now: PlannedDispatch[]; later: StepsAfterChanges["steps"] } {
  const waits = new Set<number>();
  dispatches.forEach((d, i) => {
    if (d.dependsOnDispatchIndices?.some((j) => j < i && (waits.has(j) || changesFiles(dispatches[j]!)))) waits.add(i);
  });
  const order = [dispatches.flatMap((_, i) => (waits.has(i) ? [] : [i])), [...waits]];
  const indices = (i: number, part: number): number[] =>
    (dispatches[i]!.dependsOnDispatchIndices ?? []).map((j) => order[part]!.indexOf(j)).filter((j) => j >= 0);
  return {
    now: order[0]!.map((i) => ({ ...dispatches[i]!, dependsOnDispatchIndices: indices(i, 0) })),
    later: order[1]!.map((i) => ({ step: { ...dispatches[i]!, dependsOnDispatchIndices: indices(i, 1) }, after: indices(i, 0) })),
  };
}

/** Those steps, now that the changes they follow are in the project; null if one of the changes failed. */
function stepsThatFollow(planned: StepsAfterChanges, waves: readonly OrchestratorWaveRecord[]): OrchestratorWaveDecision | null {
  const made = waves.find((w) => w.wave === planned.wave)?.dispatches ?? [];
  const dispatches: PlannedDispatch[] = [];
  for (const { step, after } of planned.steps) {
    const read = new Set(step.dependsOnArtifacts);
    for (const i of after) {
      const artifactId = made[i]?.status === "completed" ? made[i].artifactId : null;
      if (!artifactId) return null;
      read.add(artifactId);
    }
    dispatches.push({ ...step, dependsOnArtifacts: [...read] });
  }
  return { ...planned.decision, dispatches };
}

type AutoRefinementResult =
  | { kind: "decision"; decision: OrchestratorWaveDecision; addressedVerificationId: string; repairedRootId: string }
  | { kind: "capped"; cappedRootId: string; reason: string };

function buildAutoRefinementDecision(
  view: OrchestratorRunView,
  executors: readonly CompiledExecutorSpec[],
  attemptedRefineVerificationIds: ReadonlySet<string>,
  opts: {
    includeIssuesFound: boolean;
    maxDispatches: number;
    claimPool?: ClaimPoolSummary | null;
    repairAttemptsByRoot?: Map<string, { count: number; lastEpoch: number }>;
    currentEpoch?: number;
  },
): AutoRefinementResult | null {
  const answered = answeredVerifications(view);
  const unresolved = findUnresolvedVerifications(view).filter(
    (v) =>
      !attemptedRefineVerificationIds.has(v.artifactId) &&
      !answered.has(v.artifactId) &&
      (v.verdict === "contradicted" ||
        (opts.includeIssuesFound &&
          v.verdict === "issues-found" &&
          (isActionableVerificationIssue(v) ||
            Boolean(
              opts.claimPool?.faultLines.some(
                (f) => f.status !== "resolved" && f.opposingArtifactIds.includes(v.artifactId),
              ),
            )))),
  );
  if (unresolved.length === 0) return null;

  const epoch = opts.currentEpoch ?? 1;
  const eligible: typeof unresolved = [];
  const cappedRoots: string[] = [];
  for (const v of unresolved) {
    const rootId = resolveRootLineageId(v.verifiedArtifactId ?? v.artifactId, view.blackboard);
    if (getRepairAttemptsForRoot(opts.repairAttemptsByRoot, rootId, epoch) >= MAX_REPAIRS_PER_ROOT_PER_EPOCH) {
      if (!cappedRoots.includes(rootId)) cappedRoots.push(rootId);
      continue;
    }
    eligible.push(v);
  }
  if (eligible.length === 0) {
    if (cappedRoots.length > 0) {
      return {
        kind: "capped",
        cappedRootId: cappedRoots[0]!,
        reason: `Auto-repair/refinement cap reached for lineage ${cappedRoots.join(", ")} (max ${MAX_REPAIRS_PER_ROOT_PER_EPOCH} per epoch E${epoch}).`,
      };
    }
    return null;
  }

  const targetVer = eligible[0]!;
  const repairedRootId = resolveRootLineageId(targetVer.verifiedArtifactId ?? targetVer.artifactId, view.blackboard);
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

  const hasLinkedHighFaultLine = Boolean(
    opts.claimPool?.faultLines.some(
      (f) =>
        f.status !== "resolved" &&
        f.severity === "high" &&
        targetVer.verifiedArtifactId !== null &&
        f.opposingArtifactIds.includes(targetVer.verifiedArtifactId),
    ),
  );

  // If a hard contradiction or linked high-severity fault line occurred between two distinct non-visual agents and maxDispatches >= 2, run a dialectical debate!
  if (
    (targetVer.verdict === "contradicted" || (targetVer.verdict === "issues-found" && hasLinkedHighFaultLine)) &&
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
      kind: "decision",
      addressedVerificationId: targetVer.artifactId,
      repairedRootId,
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
      instructions: `Address every issue, gap, or contradiction identified in verification artifact ${targetVer.artifactId} (${targetVer.callsign}) regarding ${origArtifact?.artifactId ?? "the prior deliverable"}. Verify each fix empirically and document clearly what changed.${origArtifact ? ` Your result takes the place of ${origArtifact.artifactId}: give again everything in it that still holds, not only the corrections.` : ""}`,
      mode: builder.executionMode,
      dependsOnArtifacts: deps,
      verifyArtifactId: null,
      supersedesArtifactId: origArtifact && isArtifactActive(origArtifact) ? origArtifact.artifactId : null,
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
    kind: "decision",
    addressedVerificationId: targetVer.artifactId,
    repairedRootId,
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
    const checkableCriterion = item.checkableCriterion ?? prev?.checkableCriterion;
    const kind = item.kind ?? prev?.kind;
    // The Lead may call a criterion met that nobody has checked, but not one that a check found unmet.
    const refuted = item.status === "verified" && metByLastChecks(prev?.criterionResults) === false;
    byId.set(item.id, {
      id: item.id,
      label: item.label || prev?.label || item.id,
      ...(checkableCriterion ? { checkableCriterion } : {}),
      ...(kind ? { kind } : {}),
      status: refuted ? "in-progress" : item.status,
      ...(mergedEvidence.length > 0 ? { evidenceArtifactIds: mergedEvidence } : {}),
      ...(prev?.criterionResults ? { criterionResults: prev.criterionResults } : {}),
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
  if (CONTEXT_OVERFLOW_RE.test(errText)) return false;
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
    /** Agents work in copies, so that a check can run what it checks without touching the project. */
    inCopies?: boolean;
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
    const targetLineage = targetExec
      ? (targetExec.profile.modelLineage ??
         resolveModelLineage(targetExec.profile.family, targetExec.modelId, targetExec.canonicalId))
      : null;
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
      const aLineage = a.profile.modelLineage ?? resolveModelLineage(a.profile.family, a.modelId, a.canonicalId);
      const bLineage = b.profile.modelLineage ?? resolveModelLineage(b.profile.family, b.modelId, b.canonicalId);
      const aCrossFam = targetLineage === null || aLineage !== targetLineage ? 0 : 1;
      const bCrossFam = targetLineage === null || bLineage !== targetLineage ? 0 : 1;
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
      !verifier.profile.supportsTools || verifier.executionMode === "pure-inference"
        ? "pure-inference"
        : opts.inCopies && verifier.executionMode === "workspace-write"
          ? "workspace-write"
          : "read-only";
    return {
      agentKey: verifier.agentKey,
      taskTitle: `Verify Candidate ${target.artifactId}`,
      ...(perspective ? { perspective } : {}),
      instructions: targetCertaintyGated
        ? `Independently audit Candidate Artifact ${target.artifactId}. Native token-level certainty gating flagged elevated uncertainty (${certaintyDetail}). Verify every key claim, inspect edge cases or files if tools are available, and report any flaws, contradictions, or missing checks.`
        : `Independently audit Candidate Artifact ${target.artifactId}. Verify key claims, inspect edge cases or files if tools are available, and report any flaws, contradictions, or missing checks.`,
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

// Strategies whose runs without a workspace converge: independent answers, then one reconciliation by the Lead.
const CONVERGING_STRATEGIES: ReadonlySet<OrchestratorStrategy> = new Set(["adaptive", "parallel-consensus", "emergent-convergence"]);

/** Wave 1 of a converging team: the whole request to every agent, with no roles that would carve it up. */
function buildIndependentSolutionWave(
  executors: readonly CompiledExecutorSpec[],
  maxDispatches: number,
  access: OrchestratorRunView["config"]["workspaceAccess"],
  instructions: string,
): OrchestratorWaveDecision {
  return {
    thought: "Every agent solves the complete request on its own; the Lead then reconciles their answers.",
    action: "dispatch",
    waveGoal: "Independent answers",
    dispatches: executors.slice(0, maxDispatches).map((ex) => ({
      agentKey: ex.agentKey,
      taskTitle: "Independent answer",
      instructions,
      independent: true,
      mode: clampModeToAccess(ex.executionMode, access),
      dependsOnArtifacts: [],
      verifyArtifactId: null,
      expectedOutput: null,
    })),
    synthesisGuidance: null,
  };
}

/** Only the top tier is trusted: the tiers below it are guesses from the model's name. */
function isFrontierModel(spec: CompiledOrchestratorSpec | CompiledExecutorSpec): boolean {
  return spec.profile.tier === "frontier" && !/(^|[-_.:/])(mini|nano)($|[-_.:])/i.test(spec.modelId);
}

/** A model that writes a converged answer: the Lead, or a member standing in. */
interface FinalWriter {
  spec: CompiledOrchestratorSpec;
  member: CompiledExecutorSpec | null;
}

/**
 * Who writes a converged answer, best first. A weaker model that re-derives a stronger member's result tends
 * to lose it, so a frontier member goes before a Lead that is not a frontier model. The second entry writes if
 * the first cannot (refused, unavailable or empty), and is never the same model.
 */
function finalAnswerWriters(blueprint: OrchestratorTeamBlueprint): FinalWriter[] {
  const lead: FinalWriter = { spec: blueprint.orchestrator, member: null };
  const members = blueprint.executors
    .filter((e) => e.executionMode !== "visual")
    .sort((a, b) => Number(isFrontierModel(b)) - Number(isFrontierModel(a)));
  const member = members.find((e) => e.modelId !== blueprint.orchestrator.modelId);
  if (!member) return [lead];
  const stand: FinalWriter = {
    member,
    spec: {
      refKey: member.refKey,
      providerId: member.providerId,
      providerDisplayName: member.providerDisplayName,
      accountId: member.accountId,
      accountLabel: member.accountLabel,
      modelId: member.modelId,
      canonicalId: member.canonicalId,
      displayLabel: member.displayLabel,
      locality: member.locality,
      reasoningEffort: member.reasoningEffort,
      profile: member.profile,
    },
  };
  return isFrontierModel(member) && !isFrontierModel(blueprint.orchestrator) ? [stand, lead] : [lead, stand];
}

/** An agent's version of the project, held back from it until the team has settled on one result. */
interface HeldVersion {
  artifact: OrchestratorArtifact;
  candidate: CandidatePatchBundle;
  files: ChangedFiles;
  checks: VersionChecks;
}

/** What the project's own tests say about a version: in words, and whether it broke something that worked. */
interface VersionChecks {
  note: string | null;
  broke: boolean;
}

/** The project as the run found it, for running its tests without anyone's changes. */
const NO_CHANGES: CandidatePatchBundle = {
  leaseId: "start",
  slot: "start",
  filesModified: [],
  filesAdded: [],
  filesDeleted: [],
  patchBytes: "",
  nonTestPatchBytes: "",
  candidateTree: null,
  touchedBaselineTests: [],
  suspiciousTestPatterns: [],
  diffHash: "",
};

/** The wave that settles a project's versions: who does it, what their copy starts from, what lies beside it. */
interface Settlement {
  wave: number;
  start: HeldVersion | null;
  others: Array<{ name: string; candidate: CandidatePatchBundle | null; files: string[] }>;
  prompt: (executor: CompiledExecutorSpec, folders: readonly string[]) => string;
}

/** Changes that a watcher sees in the project itself, as opposed to what the user tells the run. */
const SEEN_IN_PROJECT = /^(?:git:head|workspace:)/;

/** Most rounds of independent work that one process starts when changes during the run void the work before. */
const MAX_INDEPENDENT_ROUNDS = 3;

/** An agent that does a whole request, not a part of one, needs more time than a part does. */
const WHOLE_REQUEST_TIMEOUT_FLOOR_MS = 20 * 60_000;

/** Longest patch quoted in the answer when it could not be applied to the project. */
const MAX_QUOTED_PATCH_CHARS = 30_000;

/** Longest a claim judgment may run before findings are matched by wording instead. */
const CLAIM_JUDGE_TIMEOUT_MS = 120_000;

/** Identifies a conflict by who disagrees: fault-line IDs are positional and shift as claims are regrouped. */
function faultLineKey(fault: FaultLineRecord): string {
  return [...fault.opposingArtifactIds].sort().join("|");
}

/**
 * An open high-severity conflict that no debate has taken up. A conflict involving a debate's own output has
 * had its round: debating it again would repeat the same disagreement every wave.
 */
function isDebatableFaultLine(
  view: Pick<OrchestratorRunView, "waves">,
  fault: FaultLineRecord,
  attemptedFaultKeys: ReadonlySet<string>,
): boolean {
  if (fault.status === "resolved" || fault.severity !== "high" || attemptedFaultKeys.has(faultLineKey(fault))) {
    return false;
  }
  return !view.waves.some(
    (w) =>
      w.kind === "debate" &&
      w.dispatches.some((d) => d.artifactId && fault.opposingArtifactIds.includes(d.artifactId)),
  );
}

function buildAutoFaultLineDebateDecision(
  view: OrchestratorRunView,
  claimPool: ClaimPoolSummary | null | undefined,
  executors: readonly CompiledExecutorSpec[],
  attemptedFaultKeys: ReadonlySet<string>,
  maxDispatches: number,
): { decision: OrchestratorWaveDecision; addressedFaultKey: string } | null {
  if (!claimPool || maxDispatches < 2) return null;
  const nonVisual = executors.filter((e) => e.executionMode !== "visual");
  if (nonVisual.length < 2) return null;

  const unresolvedVerifyTargets = new Set(
    findUnresolvedVerifications(view)
      .filter((v) => isActionableVerificationIssue(v))
      .map((v) => v.verifiedArtifactId)
      .filter((id): id is string => Boolean(id)),
  );

  const targetFault = claimPool.faultLines.find(
    (f) =>
      isDebatableFaultLine(view, f, attemptedFaultKeys) &&
      f.opposingArtifactIds.length >= 2 &&
      !f.opposingArtifactIds.some((id) => unresolvedVerifyTargets.has(id)),
  );
  if (!targetFault) return null;

  const artById = new Map(view.blackboard.map((a) => [a.artifactId, a]));
  const oppArts = targetFault.opposingArtifactIds
    .map((id) => artById.get(id))
    .filter((a): a is OrchestratorArtifact => Boolean(a));
  if (oppArts.length < 2) return null;

  const chosenExecs: CompiledExecutorSpec[] = [];
  for (const art of oppArts) {
    const ex = nonVisual.find((e) => e.agentKey === art.agentKey);
    if (ex && !chosenExecs.some((c) => c.agentKey === ex.agentKey)) {
      chosenExecs.push(ex);
    }
  }
  for (const ex of nonVisual) {
    if (chosenExecs.length >= Math.min(3, maxDispatches)) break;
    if (!chosenExecs.some((c) => c.agentKey === ex.agentKey)) {
      chosenExecs.push(ex);
    }
  }
  if (chosenExecs.length < 2) return null;

  return {
    addressedFaultKey: faultLineKey(targetFault),
    decision: {
      thought: `Open high-severity fault line ${targetFault.faultLineId} ("${targetFault.topic}") separates ${targetFault.opposingArtifactIds.join(" vs ")}; launching targeted dialectical arbitration.`,
      action: "debate",
      waveGoal: `Arbitrate Fault Line ${targetFault.faultLineId}`,
      dispatches: chosenExecs.slice(0, maxDispatches).map((ex, idx) => ({
        agentKey: ex.agentKey,
        taskTitle: `Arbitrate ${targetFault.faultLineId} (Candidate ${idx + 1})`,
        perspective: idx === 0 ? "Empirical Claim Defender" : "Dialectical Falsifier",
        instructions: `Arbitrate the direct contradiction on "${targetFault.topic}" between Candidate 1 and Candidate 2. Steelman the opposing view, isolate the decisive empirical test or source line, and resolve the contradiction.`,
        mode: ex.profile.supportsTools && ex.executionMode !== "pure-inference" ? "read-only" : "pure-inference",
        dependsOnArtifacts: targetFault.opposingArtifactIds,
        verifyArtifactId: null,
        expectedOutput: "Decisive evidence-grounded resolution of the fault line.",
      })),
      synthesisGuidance: null,
    },
  };
}

function hasSynthesisBudgetHeadroom(
  budgetLedger: OrchestratorBudgetLedger,
  blueprint: OrchestratorTeamBlueprint,
  blackboard: readonly OrchestratorArtifact[],
): boolean {
  if (budgetLedger.exceeded) return false;
  if (budgetLedger.maxTotalTokens === null && budgetLedger.maxCostUsd === null) return true;
  const totalBBChars = blackboard.filter((a) => isArtifactActive(a)).reduce((s, a) => s + a.content.length, 0);
  const synthReserveTokens = Math.max(1500, Math.min(8000, Math.ceil(totalBBChars / 4) + 1300));
  const verifyReserveTokens = 2000;
  if (
    budgetLedger.maxTotalTokens !== null &&
    budgetLedger.totalTokens + synthReserveTokens + verifyReserveTokens > budgetLedger.maxTotalTokens
  ) {
    return false;
  }
  if (budgetLedger.maxCostUsd !== null) {
    const cloudSynthReserveUsd = blueprint.orchestrator.locality === "cloud" ? 0.025 : 0;
    const cloudVerifyReserveUsd = blueprint.executors.some((e) => e.locality === "cloud") ? 0.015 : 0;
    if (budgetLedger.estimatedCostUsd + cloudSynthReserveUsd + cloudVerifyReserveUsd > budgetLedger.maxCostUsd) {
      return false;
    }
  }
  return true;
}

function computePriorityVerificationState(params: {
  view: OrchestratorRunView;
  blackboard: readonly OrchestratorArtifact[];
  blueprint: OrchestratorTeamBlueprint;
  executorByKey: ReadonlyMap<string, CompiledExecutorSpec>;
  input: Pick<OrchestratorEngineInput, "config" | "taskProfile" | "hasWorkspace">;
  deps: Pick<OrchestratorEngineDeps, "getCalibration">;
  attemptedVerifyArtifactIds: ReadonlySet<string>;
  unavailableAgentKeys: ReadonlySet<string>;
  budgetLedger: OrchestratorBudgetLedger;
  judgment: ClaimJudgment | null;
}): {
  claimPool: ClaimPoolSummary;
  priorityVerifyIds: Set<string>;
  hasCrispCertaintyCoverage: boolean;
} {
  const {
    view,
    blackboard,
    blueprint,
    executorByKey,
    input,
    deps,
    attemptedVerifyArtifactIds,
    unavailableAgentKeys,
    budgetLedger,
    judgment,
  } = params;
  const claimPool = poolBlackboardClaims({
    blackboard: view.blackboard,
    blueprint,
    waves: view.waves,
    getCalibration: deps.getCalibration,
    hasWorkspace: input.hasWorkspace,
    judgment,
  });
  view.claimPool = claimPool;

  const hasCrispCertaintyCoverage = blackboard.some(
    (a) =>
      a.verifiedArtifactId === null &&
      a.mode !== "visual" &&
      a.certainty &&
      a.certainty.tokenCount >= 16 &&
      !a.certainty.shouldVerify &&
      a.certainty.meanMargin >= 2.0 &&
      a.certainty.lowConfidenceRatio < 0.05,
  );
  const headroomOk = hasSynthesisBudgetHeadroom(budgetLedger, blueprint, blackboard);
  const priorityVerifyIds = new Set<string>();

  for (const a of blackboard) {
    if (
      a.mode === "visual" ||
      a.verdict !== null ||
      attemptedVerifyArtifactIds.has(a.artifactId) ||
      blackboard.some(
        (v) =>
          v.verifiedArtifactId === a.artifactId &&
          isIndependentVerification({
            verifierAgentKey: v.agentKey,
            targetAgentKey: a.agentKey,
            executors: blueprint.executors,
            unavailableAgentKeys,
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
    if (input.config.verificationPolicy === "auto" && blueprint.capabilities.hasCrossFamilyVerification) {
      const exSpec = executorByKey.get(a.agentKey);
      if (exSpec) {
        const isCodingWrite = a.mode === "workspace-write" && a.filesModified.length > 0 && a.harbor?.status !== "passed";
        const highStakes = Boolean(input.taskProfile?.highStakes);
        const domain = inferCalibrationDomain(a.mode, input.hasWorkspace, exSpec.profile.domains);
        const posterior = computeCompetencePosterior({
          exact: deps.getCalibration?.(makeCalibrationKey(exSpec.providerId, exSpec.modelId, domain)),
          modelFallback: deps.getCalibration?.(makeCalibrationKey(exSpec.providerId, exSpec.modelId, "*")),
          familyFallback: deps.getCalibration?.(makeCalibrationKey("family", exSpec.profile.family, domain)),
        });
        const inOpenFaultLine = claimPool.faultLines.some(
          (f) => f.status !== "resolved" && f.opposingArtifactIds.includes(a.artifactId),
        );
        const hasGroundedUnshared = claimPool.unsharedEvidence.some(
          (u) => u.artifactId === a.artifactId && u.sourceLocators.length > 0,
        );
        const isHardRisk = Boolean(
          isCodingWrite ||
            highStakes ||
            a.confidence === "low" ||
            a.verdictParseFallback ||
            (a.taintTags && a.taintTags.length > 0) ||
            inOpenFaultLine,
        );
        const isWellCalibratedClean =
          !posterior.coldStartLocked &&
          posterior.conservativePassBound >= 0.88 &&
          claimPool.faultLines.length === 0 &&
          !hasGroundedUnshared;
        if (!isWellCalibratedClean) {
          const shouldCheckVoC =
            isHardRisk ||
            a.certainty != null ||
            ((posterior.coldStartLocked || posterior.conservativePassBound < 0.88) &&
              a.certainty == null &&
              (!hasCrispCertaintyCoverage || hasGroundedUnshared || inOpenFaultLine));
          if (shouldCheckVoC) {
            if (!isHardRisk && a.certainty == null && !headroomOk) {
              continue;
            }
            const voc = evaluateVerificationVoC({
              posterior,
              certainty: a.certainty ?? null,
              harbor: a.harbor ?? null,
              highStakes,
              isCodingWrite,
              unobservedCertainty: a.certainty == null,
              hasOpenFaultLines: inOpenFaultLine,
              hasUnsharedEvidence: hasGroundedUnshared,
            });
            if (voc.shouldVerify) {
              priorityVerifyIds.add(a.artifactId);
            }
          }
        }
      }
    }
  }

  return { claimPool, priorityVerifyIds, hasCrispCertaintyCoverage };
}

function buildExtractiveProblemSpaceFallback(params: {
  objective: string;
  blackboard: readonly OrchestratorArtifact[];
  claimPool: ClaimPoolSummary | null | undefined;
  reason: string;
}): string {
  const { objective, blackboard, claimPool, reason } = params;
  const active = blackboard.filter((a) => isArtifactActive(a));
  const pool = claimPool ?? poolBlackboardClaims({ blackboard: active });
  const lines: string[] = [
    `> *Problem-space extractive synthesis constructed from Blackboard claim pool (${reason}).*`,
    ``,
    `## Synthesized Findings: ${objective.slice(0, 140)}`,
  ];

  if (pool.clusters.length > 0) {
    lines.push(``, `### Corroborated & Grounded Claims`);
    const sorted = [...pool.clusters].sort((a, b) =>
      b.pooledConfidence !== a.pooledConfidence
        ? b.pooledConfidence - a.pooledConfidence
        : b.effectiveSupport - a.effectiveSupport,
    );
    for (const cl of sorted.slice(0, 12)) {
      lines.push(
        `- **[${cl.status} · ${Math.round(cl.pooledConfidence * 100)}%]** ${cl.canonicalStatement} (support: ${cl.supportingFamilies.join(", ")})`,
      );
    }
  } else {
    const fallbackPoints = active.flatMap((a) =>
      (a.keyFindings.length > 0 ? a.keyFindings : [extractSalientExcerpts(a.content, 240)]).slice(0, 3),
    );
    if (fallbackPoints.length > 0) {
      lines.push(``, `### Key Analytical Findings`);
      for (const pt of [...new Set(fallbackPoints)].slice(0, 10)) {
        lines.push(`- ${pt}`);
      }
    }
  }

  const nonFalsifiedUnshared = pool.unsharedEvidence.filter((u) => u.corroborationStatus !== "falsified");
  if (nonFalsifiedUnshared.length > 0) {
    lines.push(``, `### Privately Held / Unshared Evidence`);
    for (const ue of nonFalsifiedUnshared.slice(0, 10)) {
      const srcStr = ue.sourceLocators.length > 0 ? ` [${ue.sourceLocators.join(", ")}]` : "";
      lines.push(`- **[${ue.corroborationStatus}]** ${ue.summary}${srcStr}`);
    }
  }

  const allUncertainties = [...new Set(active.flatMap((a) => a.uncertainties))].slice(0, 8);
  if (pool.faultLines.length > 0 || allUncertainties.length > 0) {
    lines.push(``, `### Fault Lines & Open Uncertainties`);
    for (const fl of pool.faultLines.slice(0, 6)) {
      lines.push(
        `- **[${fl.severity.toUpperCase()} · ${fl.status}]** ${fl.topic}${fl.resolutionSummary ? ` — ${fl.resolutionSummary}` : ""}`,
      );
    }
    for (const unc of allUncertainties) {
      lines.push(`- ${unc}`);
    }
  }

  const allSources = [
    ...new Set([
      ...active.flatMap((a) => (a.evidenceSources ?? []).map((s) => s.locator)),
      ...active.flatMap((a) => a.filesModified),
    ]),
  ].slice(0, 14);
  if (allSources.length > 0) {
    lines.push(``, `### Grounded Evidence & Modified Files`);
    for (const src of allSources) {
      lines.push(`- \`${src}\``);
    }
  }

  const allMedia = [...new Set(active.flatMap((a) => a.mediaMarkdown))];
  if (allMedia.length > 0) {
    lines.push(``, `### Visual Deliverables`, ...allMedia);
  }

  const contributors = [...new Set(active.map((a) => `${a.callsign} (${a.artifactId})`))];
  lines.push(
    ``,
    `### Ensemble Synergy Summary`,
    `- Synthesized ${pool.clusters.length} claim cluster(s), ${nonFalsifiedUnshared.length} unshared item(s), ${pool.faultLines.length} fault line(s), and ${allUncertainties.length} open uncertaint${allUncertainties.length === 1 ? "y" : "ies"} across ${contributors.join(", ") || "active artifacts"}.`,
  );

  return lines.join("\n");
}

function stripSynergySummaryFooter(text: string): string {
  const match = /\n+#{1,4}\s*Ensemble Synergy Summary\b[^\n]*(?:\n|$)/i.exec(text);
  if (!match) return text;
  const afterHeading = text.slice(match.index + match[0].length);
  const nonMediaAfter = afterHeading.replace(/\n*#{1,4}\s*Visual Deliverables\b[\s\S]*$/i, "");
  if (/^#{1,4}\s+\S/m.test(nonMediaAfter) || nonMediaAfter.trim().length > 1_200) {
    return text;
  }
  return text.slice(0, match.index);
}

const RECALL_STOPWORDS = new Set([
  "about", "above", "across", "after", "against", "almost", "along", "already", "also",
  "although", "always", "among", "another", "around", "because", "before", "behind", "below",
  "between", "beyond", "both", "cannot", "could", "does", "done", "during", "each", "either",
  "enough", "every", "following", "found", "from", "further", "given", "have", "having", "here",
  "however", "including", "into", "itself", "just", "large", "less", "like", "likely", "little",
  "made", "make", "many", "more", "most", "much", "must", "near", "need", "needs", "neither",
  "never", "next", "none", "note", "noted", "only", "other", "others", "otherwise", "over",
  "part", "present", "quite", "rather", "really", "reported", "result", "results", "same",
  "several", "should", "show", "shows", "since", "small", "some", "someone", "something",
  "still", "such", "than", "that", "their", "them", "then", "there", "these", "they", "thing",
  "things", "this", "those", "though", "through", "thus", "under", "until", "upon", "used",
  "using", "very", "want", "well", "were", "what", "when", "where", "whether", "which",
  "while", "with", "within", "without", "would", "your",
]);

function isHighSpecificityToken(rawTok: string): boolean {
  const clean = rawTok.replace(/^[^a-zA-Z0-9+-]+|[^a-zA-Z0-9]+$/g, "");
  if (clean.length < 2) return false;
  return (
    /\d/.test(clean) ||
    /[_./:-]/.test(clean) ||
    /^[A-Z]{2,}[0-9]*$/.test(clean) ||
    /[a-z][A-Z]/.test(clean)
  );
}

function isTokenRecalledInText(summary: string, locators: readonly string[], lowerBody: string): boolean {
  for (const loc of locators) {
    const clean = loc.trim().toLowerCase();
    if (!clean || clean.startsWith("harbor:")) continue;
    if (lowerBody.includes(clean)) return true;
    const base = clean.replace(/:\d+(?:-\d+)?$/, "");
    if (base.length >= 5 && lowerBody.includes(base)) return true;
  }

  const bodyWordSet = new Set(
    lowerBody
      .replace(/[^a-z0-9_./:-]+/g, " ")
      .split(/\s+/)
      .filter(Boolean),
  );
  const bodyHasToken = (tok: string): boolean => {
    if (bodyWordSet.has(tok)) return true;
    if (/[_./:-]/.test(tok) || /\d/.test(tok)) return lowerBody.includes(tok);
    return false;
  };

  const rawPieces = summary.split(/\s+/).filter(Boolean);
  const specificTokens = [
    ...new Set(
      rawPieces
        .filter((p) => isHighSpecificityToken(p))
        .map((p) => p.toLowerCase().replace(/^[^a-z0-9_./:+-]+|[^a-z0-9]+$/g, ""))
        .filter((p) => p.length >= 2),
    ),
  ];
  if (specificTokens.length > 0) {
    let specHits = 0;
    for (const st of specificTokens) {
      if (bodyHasToken(st)) specHits += 1;
    }
    const requiredSpec = Math.min(specificTokens.length, Math.max(1, Math.ceil(specificTokens.length * 0.5)));
    if (specHits < requiredSpec) return false;
  }

  const allNormTokens = [
    ...new Set(
      summary
        .toLowerCase()
        .replace(/[^a-z0-9_./:-]+/g, " ")
        .split(/\s+/)
        .filter((t) => t.length >= 4),
    ),
  ];
  const contentTokens = allNormTokens.filter((t) => !RECALL_STOPWORDS.has(t));
  const activeTokens = contentTokens.length > 0 ? contentTokens : allNormTokens;
  if (activeTokens.length === 0) return true;

  let hits = 0;
  for (const t of activeTokens) {
    if (bodyHasToken(t)) hits += 1;
  }
  const required =
    activeTokens.length <= 2
      ? activeTokens.length
      : Math.max(2, Math.ceil(activeTokens.length * 0.45));
  return hits >= required;
}

const GENERIC_STATUS_STUB_RE =
  /^(?:(?:completed|finished|performed|ran|executed|rerouted|retried|recovered|done(?:\s+with)?)\b.*|\S+\s+completed(?:\s+the)?\s+assigned\s+task|.{1,100}\s+(?:complete|completed|finished|done)(?:\s+(?:cleanly|successfully|ok))?|done(?:\s+checking)?|(?:contribution|report|output|update)\s+(?:from|by)\s+\S+|stage\s+\d+\s+\w+(?:\s*\([^)]*\))?)\.?$/i;

const SUBSTANTIVE_HEADING_CUE_RE =
  /\b(?:bug\w*|flaw\w*|leak\w*|bypass\w*|race\b|contradict\w*|counterexample|error\w*|fails?|fail(?:ed|ure)|mismatch\w*|missing|dropped|drops|violat\w*|vulnerab\w*|deadlock\w*|overflow\w*|pathogenic|frameshift|variant|mutation|fusion|hotspot|drives|causes?|caused|leads?\s+to|inhibit\w*|activat\w*|suppress\w*|repress\w*|correlat\w*|elevat\w*|deplet\w*|downregulat\w*|upregulat\w*)\b|\bc\.\d+[+-]?\d*[ACGT>]+|\bchr[0-9XYM]+:\d+|\b[A-Z]{2,}[0-9]+\b|\b[A-Za-z]+-[A-Za-z0-9-]+\b|\bport\s+\d+\b|\d+(?:\.\d+)?%/i;

function isGenericStatusStub(statement: string): boolean {
  const clean = statement.trim();
  return clean.length === 0 || GENERIC_STATUS_STUB_RE.test(clean);
}

function hasSubstantiveHeadingClaim(art: OrchestratorArtifact | undefined): boolean {
  if (art?.extractionMethod !== "headings") return false;
  const claimTexts = (art.atomicClaims ?? []).map((c) => c.statement.trim()).filter(Boolean);
  return claimTexts.some(
    (s) =>
      s.length >= 12 &&
      s.split(/\s+/).length >= 3 &&
      !isGenericStatusStub(s) &&
      SUBSTANTIVE_HEADING_CUE_RE.test(s),
  );
}

export function evaluateSynthesisCoherence(params: {
  synthesisText: string;
  claimPool: ClaimPoolSummary | null | undefined;
  blackboard: readonly OrchestratorArtifact[];
  blueprint: OrchestratorTeamBlueprint;
}): SynthesisCoherenceReport {
  const { synthesisText, claimPool, blackboard, blueprint } = params;
  const bodyWithoutFooter = stripSynergySummaryFooter(synthesisText);
  const lowerBody = bodyWithoutFooter.toLowerCase();
  const detectedIssues: string[] = [];

  const artifactHeadings = bodyWithoutFooter.match(/^#{1,4}\s*A\d+\b/gm)?.length ?? 0;
  const genericAgentHeadings =
    bodyWithoutFooter.match(/^#{1,4}\s*(?:Agent\s+\d+|Executor\s+\d+|Report\s+(?:from|by)\b)/gim)?.length ?? 0;
  let callsignHeadings = 0;
  const callsignTokens = [
    ...new Set(
      [
        ...blueprint.executors.map((e) => e.callsign),
        ...blackboard.map((a) => a.callsign),
      ]
        .map((c) => c.trim())
        .filter((c) => c.length >= 3),
    ),
  ];
  const headingLines = bodyWithoutFooter.match(/^#{1,4}\s+[^\n]+$/gm) ?? [];
  for (const hl of headingLines) {
    const upperHl = hl.toUpperCase();
    if (
      callsignTokens.some((cs) =>
        new RegExp(`(?:^|[^A-Z0-9-])${cs.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^A-Z0-9-])`).test(upperHl),
      )
    ) {
      callsignHeadings += 1;
    }
  }

  const perAgentHeadingCount = Math.max(artifactHeadings, callsignHeadings, genericAgentHeadings);
  let fragmentationRiskScore = 0;
  if (perAgentHeadingCount >= 2) {
    fragmentationRiskScore = Math.min(1, 0.55 + (perAgentHeadingCount - 2) * 0.15);
    detectedIssues.push(
      `Detected ${perAgentHeadingCount} per-agent/artifact section headings instead of problem-space synthesis.`,
    );
  } else if (perAgentHeadingCount === 1) {
    fragmentationRiskScore = 0.25;
  }

  const artById = new Map(blackboard.map((a) => [a.artifactId, a]));
  // Only single-source findings that something has checked must appear. Requiring an unchecked claim would
  // push one agent's mistake into the answer; the Lead is free to leave it out.
  const requiredUnshared = (claimPool?.unsharedEvidence ?? []).filter((u) => u.corroborationStatus === "verified");
  let totalUnsharedWeight = 0;
  let recalledUnsharedWeight = 0;
  let groundedUnsharedWeight = 0;
  const missingUnshared: string[] = [];

  for (const ue of requiredUnshared) {
    const art = artById.get(ue.artifactId);
    const hasLocator = ue.sourceLocators.some((l) => !l.startsWith("harbor:"));
    const isSubstantiveHeadings =
      art?.extractionMethod === "headings" &&
      (hasSubstantiveHeadingClaim(art) || (art.atomicClaims?.length ?? 0) >= 2 || art.content.length >= 180);
    const weight =
      hasLocator || art?.extractionMethod === "json-block"
        ? 3.0
        : isSubstantiveHeadings
          ? 2.0
          : 0.5;
    totalUnsharedWeight += weight;
    if (weight >= 2.0) groundedUnsharedWeight += weight;
    if (isTokenRecalledInText(ue.summary, ue.sourceLocators, lowerBody)) {
      recalledUnsharedWeight += weight;
    } else if (weight >= 2.0) {
      missingUnshared.push(`${ue.evidenceId} (${ue.artifactId}): ${ue.summary.slice(0, 80)}`);
    }
  }

  const unsharedEvidenceRecall =
    totalUnsharedWeight > 0 ? Number((recalledUnsharedWeight / totalUnsharedWeight).toFixed(3)) : 1;
  if (groundedUnsharedWeight > 0 && unsharedEvidenceRecall < 0.5) {
    detectedIssues.push(
      `Unshared evidence recall ${(unsharedEvidenceRecall * 100).toFixed(0)}% < 50% (missed: ${missingUnshared.slice(0, 2).join("; ")}).`,
    );
  }

  const highFaultLines = (claimPool?.faultLines ?? []).filter(
    (f) => f.status !== "resolved" && f.severity === "high",
  );
  let missedHighFaults = 0;
  for (const fl of highFaultLines) {
    if (!isTokenRecalledInText(fl.topic, [], lowerBody)) {
      missedHighFaults += 1;
    }
  }
  if (missedHighFaults > 0) {
    detectedIssues.push(`${missedHighFaults} open high-severity fault line(s) not addressed in synthesis.`);
  }

  const passed =
    fragmentationRiskScore < 0.45 &&
    (groundedUnsharedWeight === 0 || unsharedEvidenceRecall >= 0.5) &&
    missedHighFaults === 0;

  return {
    passed,
    fragmentationRiskScore: Number(fragmentationRiskScore.toFixed(3)),
    unsharedEvidenceRecall,
    unresolvedFaultLinesCount: highFaultLines.length,
    detectedIssues,
    repaired: false,
  };
}

function buildFallbackSynthesisFromBlackboard(
  objective: string,
  blackboard: readonly OrchestratorArtifact[],
  reason: string,
  claimPool?: ClaimPoolSummary | null,
): string {
  return buildExtractiveProblemSpaceFallback({
    objective,
    blackboard,
    claimPool,
    reason,
  });
}

function computeTriggeredSynergies(view: OrchestratorRunView): string[] {
  const tags: string[] = [];
  if (view.finalAnswerAuthor) {
    tags.push(`Final answer by ${view.finalAnswerAuthor}`);
  }
  if (view.agreeingAgents) {
    tags.push(`Same result from ${view.agreeingAgents} agents`);
  }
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
  | { kind: "decision"; decision: OrchestratorWaveDecision; repairedRootIds: string[] }
  | { kind: "capped"; cappedRootId: string; reason: string };

function buildAutoRecoveryWaveDecision(params: {
  tm: OrchestratorTruthMaintenanceGraph;
  view: OrchestratorRunView;
  executors: readonly CompiledExecutorSpec[];
  objective: string;
  maxDispatches: number;
  nowIso: string;
  repairAttemptsByRoot?: Map<string, { count: number; lastEpoch: number }>;
}): AutoRecoveryResult | null {
  const { tm, view, executors, objective, maxDispatches, nowIso, repairAttemptsByRoot } = params;
  const recoveryPolicy = view.config.recoveryPolicy ?? "adaptive";
  if (recoveryPolicy === "off") return null;

  // Direct single-agent regime always stays single-agent (never fans out to a multi-agent restart!).
  if (tm.getRegime() === "direct-single") return null;

  const dirty = tm.getDirtyPrimaryArtifacts();
  const uncoveredReqs = tm.getUncoveredRequirements();
  if (dirty.length === 0 && uncoveredReqs.length === 0) return null;

  const effectiveAccess = tm.getWorkspaceAccess();
  const epoch = tm.getStateEpoch();

  // If no existing artifacts are dirty, but a brand-new or updated requirement arrived mid-run
  // that no active artifact covers yet, dispatch a targeted incremental wave while preserving all valid work!
  if (dirty.length === 0 && uncoveredReqs.length > 0) {
    const reqRootId = `req:${uncoveredReqs.map((r) => r.id).sort().join(",")}`;
    if (getRepairAttemptsForRoot(repairAttemptsByRoot, reqRootId, epoch) >= MAX_REPAIRS_PER_ROOT_PER_EPOCH) {
      return {
        kind: "capped",
        cappedRootId: reqRootId,
        reason: `Auto-repair/refinement cap reached for lineage ${reqRootId} (max ${MAX_REPAIRS_PER_ROOT_PER_EPOCH} per epoch E${epoch}).`,
      };
    }
    const viableExecs = executors.filter((e) => e.executionMode !== "visual");
    const chosenExec = viableExecs[0] ?? executors[0];
    if (!chosenExec) return null;
    const activePrimary = tm.getActiveArtifacts().filter((a) => a.verifiedArtifactId === null && a.costCategory !== "preparation");
    const reqList = uncoveredReqs.map((r) => `- ${r.id} (E${r.epoch}): ${r.label}`).join("\n");
    const reqIds = [...new Set([...uncoveredReqs.map((r) => r.id), "req:mission", "perm:workspace"])];
    tm.recordDecision({
      epoch,
      action: "local-repair",
      blastRadius: 0,
      affectedArtifactIds: [],
      preservedArtifactIds: activePrimary.map((a) => a.artifactId),
      rationale: `Incremental coverage wave for ${uncoveredReqs.length} newly added/updated requirement(s) (${uncoveredReqs.map((r) => r.id).join(", ")}) while preserving ${activePrimary.length} valid artifact(s).`,
      timestamp: nowIso,
    });
    return {
      kind: "decision",
      repairedRootIds: [reqRootId],
      decision: {
        thought: `Covering newly introduced/updated requirement(s) (${uncoveredReqs.map((r) => r.id).join(", ")}) under epoch E${epoch} while preserving existing valid artifacts.`,
        action: "repair",
        waveGoal: `Cover Updated Requirement (${uncoveredReqs.map((r) => r.id).join(", ")})`,
        dispatches: [
          {
            agentKey: chosenExec.agentKey,
            taskTitle: `Cover requirement: ${uncoveredReqs[0]!.id}`.slice(0, 120),
            instructions: [
              `Address the newly added or updated requirement(s) under state epoch E${epoch} while building on existing valid Blackboard artifacts:`,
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

  // A fresh start is for news from outside. What the team changed itself is its progress, and would be thrown away.
  const overtakenByOwnWork = tm.onlyOwnWritesSince(Math.min(...dirty.map((a) => a.epoch ?? 1)));
  const shouldRestart =
    recoveryPolicy === "restart" ||
    (recoveryPolicy === "adaptive" && blastRadius >= effectiveThreshold && !overtakenByOwnWork);

  if (shouldRestart) {
    tm.supersedeAllForRestart(
      recoveryPolicy === "restart"
        ? `Recovery policy "restart": restarting cleanly under epoch E${epoch} after state invalidation.`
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
  const candidateTargets = readyFrontier.length > 0 ? readyFrontier : dirty;
  const eligibleTargets: OrchestratorArtifact[] = [];
  const cappedRoots: string[] = [];
  for (const art of candidateTargets) {
    const rootId = resolveRootLineageId(art.artifactId, view.blackboard);
    if (getRepairAttemptsForRoot(repairAttemptsByRoot, rootId, epoch) >= MAX_REPAIRS_PER_ROOT_PER_EPOCH) {
      if (!cappedRoots.includes(rootId)) cappedRoots.push(rootId);
      continue;
    }
    eligibleTargets.push(art);
  }
  if (eligibleTargets.length === 0) {
    if (cappedRoots.length > 0) {
      return {
        kind: "capped",
        cappedRootId: cappedRoots[0]!,
        reason: `Auto-repair/refinement cap reached for lineage ${cappedRoots.join(", ")} (max ${MAX_REPAIRS_PER_ROOT_PER_EPOCH} per epoch E${epoch}).`,
      };
    }
    return null;
  }
  const orderedTargets = eligibleTargets.slice(0, Math.max(1, maxDispatches));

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
      epoch,
      action: "simplify-single",
      blastRadius,
      affectedArtifactIds: orderedTargets.map((a) => a.artifactId),
      preservedArtifactIds: tm.getActiveArtifacts().map((a) => a.artifactId),
      rationale: "Shed multi-agent overhead after permission downgrade; completing targeted repair via single executor.",
      timestamp: nowIso,
    });
  } else {
    tm.recordDecision({
      epoch,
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
  const repairedRootIds: string[] = [];
  for (const target of orderedTargets) {
    repairedRootIds.push(resolveRootLineageId(target.artifactId, view.blackboard));
    const origExec = executors.find((e) => e.agentKey === target.agentKey) ?? viableExecs[0] ?? executors[0]!;
    // If target was compromised via CAVEAT correlation group on its model family, prefer a distinct family!
    const compromisedByCorr = target.validityState === "correlated-compromised";
    const chosenExec = compromisedByCorr
      ? (viableExecs.find((e) => e.profile.family !== origExec.profile.family) ?? origExec)
      : origExec;

    // Whoever repairs it reads what the check found.
    const triggeringVerificationIds = view.blackboard
      .filter(
        (v) =>
          v.verifiedArtifactId === target.artifactId &&
          (v.verdict === "issues-found" || v.verdict === "contradicted") &&
          isArtifactActive(v),
      )
      .map((v) => v.artifactId);

    const validDeps = [
      ...new Set([
        ...(target.justifications ?? [])
          .flatMap((j) => j.sourceArtifactIds)
          .map((id) => replacementByOldId.get(id) ?? id)
          .filter((id) => {
            const dep = tm.getArtifact(id);
            return Boolean(dep && isArtifactActive(dep));
          }),
        ...triggeringVerificationIds,
      ]),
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
        `Selectively repair invalidated artifact ${target.artifactId} ("${target.taskTitle}") under state epoch E${epoch}.`,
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
    repairedRootIds,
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
  const resilienceBefore = input.resumeFromView?.resilience;
  const tm = new OrchestratorTruthMaintenanceGraph({
    // A run that was limited to reading does not get its writes back by being resumed.
    workspaceAccess: resilienceBefore?.effectiveWorkspaceAccess ?? config.workspaceAccess,
    correlationAware: config.correlationAware,
    dependencyAudit: config.dependencyAudit,
    epochFencing: config.epochFencing,
    restartBlastRadiusThreshold: config.restartBlastRadiusThreshold,
    createdAt: input.createdAt,
    initialPremises: input.initialPremises,
    promptDigest: computeSemanticDigest({ text: input.prompt }),
  });
  /** The state of affairs, for the Lead and for the record. What had changed before a resume stays part of it. */
  const resilienceNow = (): OrchestratorResilienceSummary => {
    const now = tm.buildSummary();
    return { ...now, changeEvents: [...(resilienceBefore?.changeEvents ?? []), ...now.changeEvents] };
  };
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
    resilience: resilienceNow(),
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

  // The Lead's latest judgment of which findings agree or conflict; wording decides wherever it is silent.
  let claimJudgment: ClaimJudgment | null = null;
  let judgedClaimsSignature = "";
  const poolClaims = (): ClaimPoolSummary => {
    const pool = poolBlackboardClaims({
      blackboard: view.blackboard,
      blueprint,
      waves: view.waves,
      getCalibration: deps.getCalibration,
      hasWorkspace: input.hasWorkspace,
      judgment: claimJudgment,
    });
    if (view.settledBy === undefined) return pool;
    // The team's one result decides whatever its agents differed on.
    return {
      ...pool,
      faultLines: pool.faultLines.map((f) =>
        f.status === "resolved" ? f : { ...f, status: "resolved", resolutionSummary: "Settled in the team's one result." },
      ),
    };
  };
  const refreshClaimJudgment = async (): Promise<void> => {
    // Only the coordinated team has agents to compare; the single and handoff regimes avoid extra Lead calls.
    // A converging run reconciles differences in its final answer, so it does not pay for a judgment.
    if (
      !deps.judgeClaims ||
      canConverge() ||
      canSettle() ||
      tm.getRegime() !== "coordinated-team" ||
      config.strategy === "fast-delegate" ||
      signal.aborted ||
      budgetLedger.exceeded
    ) {
      return;
    }
    const claims = collectJudgeableClaims(view.blackboard);
    const signature = claims.map((c) => `${c.claimId} ${c.statement}`).join("\n");
    if (new Set(claims.map((c) => c.artifactId)).size < 2 || signature === judgedClaimsSignature) return;
    judgedClaimsSignature = signature;
    try {
      const res = await deps.judgeClaims({
        kind: "judge-claims",
        prompt: buildClaimJudgePrompt(input.prompt, claims, view.blackboard),
        orchestrator: blueprint.orchestrator,
        jsonSchema: ORCHESTRATOR_CLAIM_JUDGMENT_JSON_SCHEMA as unknown as Record<string, unknown>,
        expectJsonSchema: true,
        timeoutMs: Math.min(config.orchestratorTimeoutMs, CLAIM_JUDGE_TIMEOUT_MS),
        signal,
      });
      if (res.usage) {
        view.usage = addUsage(view.usage, res.usage);
        recordBudgetUsage(budgetLedger, {
          usage: res.usage,
          locality: blueprint.orchestrator.locality,
          isLocalWeight: blueprint.orchestrator.profile.isLocalWeight,
          family: blueprint.orchestrator.profile.family,
        });
      }
      tm.recordCost("coordination", res.usage?.totalTokens ?? 0, 1);
      const parsed = parseClaimJudgment(res.text, claims);
      if (!parsed) {
        deps.log?.("orchestrator: claim judgment was unusable; matching findings by wording.");
        return;
      }
      claimJudgment = parsed;
      view.claimPool = poolClaims();
      deps.onEvent?.("claims_judged", { claims: claims.length, same: parsed.same.length, conflicts: parsed.conflicts.length });
    } catch (err) {
      deps.log?.(
        `orchestrator: claim judgment failed (${err instanceof Error ? err.message : String(err)}); matching findings by wording.`,
      );
    }
  };

  const emitUpdate = (): void => {
    clearStreamThrottle();
    streamLastEmittedAt = deps.now();
    view.resilience = resilienceNow();
    if (view.blackboard.length > 0) {
      view.claimPool = poolClaims();
    }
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

  const checkpoint = async (options: { durable?: boolean } = {}): Promise<void> => {
    clearStreamThrottle();
    streamLastEmittedAt = deps.now();
    view.resilience = resilienceNow();
    if (view.blackboard.length > 0) {
      view.claimPool = poolClaims();
    }
    view.convergence = computeConvergenceMetrics(view);
    view.synergiesTriggered = computeTriggeredSynergies(view);
    const snap = cloneView(view);
    deps.onUpdate(snap);
    await deps.onCheckpoint(snap, options);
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
  const attemptedFaultKeys = new Set<string>();
  // Set once the run has independent answers to reconcile: they are converged instead of planning, verifying
  // or debating further.
  let converging = false;
  /**
   * A team converges by default. Strict verification, an explicit coordinated-team regime ("Team DAG") and
   * benchmarks keep the Lead-planned waves with their verification and debate.
   */
  const teamConverges = (): boolean =>
    config.executionRegime !== "coordinated-team" &&
    tm.getRegime() === "coordinated-team" &&
    CONVERGING_STRATEGIES.has(config.strategy) &&
    config.verificationPolicy !== "strict" &&
    !input.taskProfile &&
    blueprint.executors.length >= 2 &&
    !blueprint.executors.some((e) => e.executionMode === "visual");
  /** Agents that change files do so in copies of their own; what they change reaches the project when the wave ends. */
  const worksInCopies = (): boolean =>
    txnRun !== null && txnRun.txnMode !== "degraded-in-place" && deps.txnManager !== undefined && tm.getWorkspaceAccess() !== "read-only";
  /** Without a project: independent answers, then one reconciliation. */
  const canConverge = (): boolean => !input.hasWorkspace && teamConverges();
  /**
   * In a project: independent versions in copies of their own, then one agent settles the differences by running
   * them. Needs those copies, unless the team may only read.
   */
  const canSettle = (): boolean =>
    input.hasWorkspace &&
    teamConverges() &&
    (config.workspaceAccess === "read-only" ||
      (txnRun !== null &&
        txnRun.txnMode !== "degraded-in-place" &&
        deps.txnManager?.changedFiles !== undefined &&
        deps.txnManager.layOutVersions !== undefined));
  /** The latest answer of each agent that still stands, in team order so that finishing order changes nothing. */
  const standingAnswers = (): OrchestratorArtifact[] => {
    const latest = new Map(
      tm
        .getActiveArtifacts()
        .filter((a) => a.verifiedArtifactId === null && a.mode !== "visual" && a.costCategory !== "preparation")
        .map((a) => [a.agentKey, a]),
    );
    return blueprint.executors.map((e) => latest.get(e.agentKey)).filter((a): a is OrchestratorArtifact => a !== undefined);
  };
  const repairAttemptsByRoot = new Map<string, { count: number; lastEpoch: number }>();
  const stoppingGuard = new CrossInhibitoryStoppingGuard();
  const seenStoppingSourceLocators = new Set<string>();
  const lastClaimPolarityByKey = new Map<string, string>();
  const MAX_CONTRADICTION_GRACE_WAVES = 2;
  let graceWavesUsed = 0;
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
  const stoppedByUser = (): string => endedEarly(STOPPED_BY_USER, view);

  // A converging project run. Every agent does the whole request in a copy of its own; nothing reaches the project
  // until one agent has settled what the versions differ on.
  const heldVersions = new Map<string, HeldVersion>();
  const settleWaves = new Set<number>();
  const triedSettlers = new Set<string>();
  let settlingWork = "";
  let settlement: Settlement | null = null;
  let independentRounds = 0;
  /** Servers that agents had left running. They have ended with the copies that they ran in. */
  const endedServers: EndedServer[] = [];

  // What the user told the run after it began, each with the state epoch from which an agent can know it.
  const userChanges: Array<{ text: string; epoch: number }> = (resilienceBefore?.changeEvents ?? [])
    .filter((ev) => ev.kind !== "permission" && !SEEN_IN_PROJECT.test(ev.premiseId))
    .map((ev) => ({ text: ev.summary, epoch: 0 }));
  /** The request, with what the user has added to it since. */
  const requestNow = (): string =>
    userChanges.length === 0
      ? input.prompt
      : `${input.prompt}\n\nThe user has added since:\n${userChanges.map((c) => `- ${c.text}`).join("\n")}`;
  /** What the user has said that some of these results cannot take into account, because work on them had begun. */
  const newsFor = (results: readonly OrchestratorArtifact[]): string[] => {
    const begun = new Map(view.waves.flatMap((w) => w.dispatches).map((d) => [d.artifactId, d.startEpoch ?? 1]));
    return userChanges.filter((c) => results.some((a) => c.epoch > (begun.get(a.artifactId) ?? 1))).map((c) => c.text);
  };

  /** What each agent last handed in for the whole request, in team order. */
  const handedIn = (): OrchestratorArtifact[] =>
    blueprint.executors.flatMap(
      (e) =>
        view.blackboard.findLast(
          (a) => a.agentKey === e.agentKey && !settleWaves.has(a.wave) && a.verifiedArtifactId === null && isArtifactActive(a),
        ) ?? [],
    );

  /** The settled result, unless an agent has handed in something newer since. */
  const settledArtifact = (): OrchestratorArtifact | null => {
    const settled = view.blackboard.findLast((a) => settleWaves.has(a.wave) && !a.salvagedPartial && isArtifactActive(a));
    return settled && handedIn().every((a) => a.wave < settled.wave) ? settled : null;
  };

  /** The team's work as it stands: the settled result, or else what each agent handed in. */
  const workSoFar = (): OrchestratorArtifact[] => {
    const settled = settledArtifact();
    return settled ? [settled] : handedIn();
  };

  /** The result already in the project; a resumed run does not make it again. */
  const appliedArtifact = (): OrchestratorArtifact | null =>
    view.blackboard.find((a) => a.artifactId === view.versions?.appliedArtifactId) ?? null;

  /** A check of a version in a copy of its own, without what the user did in the project while it ran. */
  const ofVersion = (outcome: HarborVerificationSummary): HarborVerificationSummary =>
    holdsChanges() && outcome.testStatus
      ? {
          ...outcome,
          status: outcome.testStatus,
          // The agent that repairs the version reads this, and would look for its own fault in what the user did.
          outputExcerpt: outcome.outputExcerpt?.replace(/^HOST ESCAPE DETECTED: .*\n?/m, ""),
        }
      : outcome;
  let testsAtStart: Promise<HarborVerificationSummary> | null = null;
  const judgedVersions = new Map<string, Promise<VersionChecks>>();
  const judgeVersion = (
    candidate: CandidatePatchBundle,
    outcome: HarborVerificationSummary | null,
    abort: AbortSignal,
  ): Promise<VersionChecks> => {
    const known = judgedVersions.get(candidate.diffHash);
    // A pass counts even if the same version failed before: tests may be flaky.
    if (known && outcome?.status !== "passed") return known;
    // Tests that cannot be run say nothing about the version.
    const judged = checkVersion(candidate, outcome, abort).catch((): VersionChecks => ({ note: null, broke: false }));
    judgedVersions.set(candidate.diffHash, judged);
    return judged;
  };
  /**
   * What the project's own tests say about a version. They count against it only if they did better without its
   * changes, and not if it updated them to fit a change the request may well ask for.
   */
  const checkVersion = async (
    candidate: CandidatePatchBundle,
    outcome: HarborVerificationSummary | null,
    abort: AbortSignal,
  ): Promise<VersionChecks> => {
    if (candidate.suspiciousTestPatterns.length > 0) {
      return { note: "it changes existing tests in a way that may only weaken them", broke: true };
    }
    if (outcome?.status === "passed") return { note: "the project's own tests pass", broke: false };
    const ran = (check: HarborVerificationSummary): boolean => check.status !== "error" && check.status !== "skipped";
    if (!outcome || !ran(outcome) || !txnRun || !deps.txnManager) return { note: null, broke: false };
    const run = txnRun;
    const txn = deps.txnManager;
    testsAtStart ??= txn.runHarborCheck({ run, candidate: NO_CHANGES, stage: "E_strict", command: config.harborTestCommand, signal });
    const before = await testsAtStart;
    if (!ran(before)) return { note: null, broke: false };
    const worse = (outcome.passedTests ?? 0) < (before.passedTests ?? 0);
    if (outcome.exitCode === 0) {
      // The tests succeeded, but none were counted, or not all: that may just be how this project is.
      return worse ? { note: "fewer of the project's own tests run with its changes", broke: true } : { note: null, broke: false };
    }
    if (before.exitCode !== 0 && !worse) {
      return { note: "some of the project's own tests fail, as they did before anyone changed anything", broke: false };
    }
    if (candidate.touchedBaselineTests.length > 0) {
      const updated = await txn.runHarborCheck({ run, candidate, stage: "E_candidate", command: config.harborTestCommand, signal: abort });
      if (updated.exitCode === 0) {
        return { note: "the project's tests pass as this version updated them; the original ones fail", broke: false };
      }
    }
    return { note: "the project's own tests pass without its changes and fail with them", broke: true };
  };

  /** Lower is stronger: a guess from the model's name. */
  const tierRank = (spec: CompiledOrchestratorSpec | CompiledExecutorSpec): number =>
    ({ frontier: 0, balanced: 1, specialist: 2, fast: 3, visual: 3 })[spec.profile.tier];
  /** Lower is more trusted: the stronger tier, and between equals the model the user made Lead. */
  const distrust = (spec: CompiledOrchestratorSpec | CompiledExecutorSpec): number => {
    const isLead = spec.providerId === blueprint.orchestrator.providerId && spec.modelId === blueprint.orchestrator.modelId;
    return tierRank(spec) * 2 + (isLead ? 0 : 1);
  };

  /**
   * The versions, the most trusted first: one that broke the project's tests comes last, then the model decides. What
   * agents had done when they were cut off counts only if none has finished a change.
   */
  const rankedVersions = (): HeldVersion[] => {
    const doubt = (v: HeldVersion): number => distrust(executorByKey.get(v.artifact.agentKey)!) + (v.checks.broke ? 100 : 0);
    const versions = handedIn().flatMap((a) => heldVersions.get(a.artifactId) ?? []);
    const finished = versions.filter((v) => !v.artifact.salvagedPartial);
    const begun = versions.filter((v) => v.artifact.salvagedPartial && v.candidate.filesModified.length > 0);
    const counting = begun.length > 0 && finished.every((v) => v.candidate.filesModified.length === 0) ? begun : finished;
    return counting.sort((a, b) => doubt(a) - doubt(b));
  };

  /** Agents that can settle: the Lead with tools of its own, or a member. The Lead goes before members of its tier. */
  const nextSettler = (mode: "workspace-write" | "read-only"): CompiledExecutorSpec | null => {
    const lead = leadAsExecutor(blueprint.orchestrator, tm.getWorkspaceAccess());
    return (
      [lead, ...blueprint.executors]
        .filter(
          (e) =>
            e.profile.supportsTools &&
            !triedSettlers.has(`${e.providerId}:${e.modelId}`) &&
            (mode === "read-only" ? e.executionMode !== "pure-inference" : e.executionMode === "workspace-write") &&
            resolveEffectiveDispatchMode(mode, e) === mode,
        )
        .sort((a, b) => distrust(a) - distrust(b))[0] ?? null
    );
  };

  /**
   * Answers from the most to the least trusted. What an answer rests on says more than who gave it: a program that
   * passed checks of its own comes before one that made none, that before an answer worked out in words, and last one
   * whose checks failed. Between equals, the stronger model.
   */
  const byTrust = (answers: readonly OrchestratorArtifact[]): OrchestratorArtifact[] => {
    const doubt = (a: OrchestratorArtifact): number => {
      const evidence = a.program === undefined ? 2 : a.programNotes === undefined ? 1 : a.programNotes.length === 0 ? 0 : 3;
      return evidence * 100 + distrust(executorByKey.get(a.agentKey) ?? blueprint.orchestrator);
    };
    return [...answers].sort((a, b) => doubt(a) - doubt(b));
  };

  /**
   * The most trusted answer, when another agent reached the very same one separately: two readings of a request rarely
   * go wrong in the same way. One of them must be as strong as whoever would judge it otherwise, because weak models
   * do share misreadings; and a line of prose does not count, as it may be a stock phrase.
   */
  const agreedResult = (): { text: string; agents: number } | null => {
    // An answer whose own checks failed is evidence for the writer, not a vote.
    const sound = canConverge() ? standingAnswers().filter((a) => !a.programNotes?.length && !a.salvagedPartial) : [];
    const best = byTrust(sound)[0];
    if (!best) return null;
    const agreeing = sound.filter((a) => sameResult(a.content, best.content));
    const strongest = Math.min(...agreeing.map((a) => tierRank(executorByKey.get(a.agentKey)!)));
    const substantial = agreeing.some((a) => a.program !== undefined) || best.content.trim().split("\n").length > 2;
    const complete = newsFor(agreeing).length === 0;
    return agreeing.length > 1 && substantial && complete && strongest <= tierRank(finalAnswerWriters(blueprint)[0]!.spec)
      ? { text: best.content, agents: agreeing.length }
      : null;
  };

  /** The full answers a converging team has to reconcile when no agent has settled them. */
  const teamAnswers = (): OrchestratorArtifact[] => (canConverge() ? standingAnswers() : canSettle() ? handedIn() : []);

  /**
   * Puts the team's one result into the project and returns the answer that goes with it: the settled one, the one
   * all agents reached, or else the most trusted agent's own. Null when there are only answers to reconcile.
   */
  const concludeVersions = async (): Promise<{
    text: string;
    author: string;
    settled: boolean;
    /** How the team came to one result, whatever became of it in the project. */
    settledBy: "agent" | "agreement" | null;
    partial: string | null;
  } | null> => {
    if (!view.versions) return null;
    const work = handedIn();
    let settled = appliedArtifact() ?? settledArtifact();
    if (work.length === 0 && !settled) {
      const why = "What the agents had done no longer held after the changes during the run, so the project was left as it is";
      return { text: `${why}.`, author: "", settled: false, settledBy: null, partial: `${why}.` };
    }
    const versions = rankedVersions();
    // A settled result that still breaks the project's tests gives way to a version that does not.
    const sound = versions.some((v) => v.candidate.filesModified.length > 0 && !v.checks.broke);
    const settledBroke = settled !== null && sound && heldVersions.get(settled.artifactId)?.checks.broke === true;
    if (settledBroke) settled = null;
    if (!settled && work.length > 1 && !versions.some((v) => v.candidate.filesModified.length > 0)) return null;
    // Of what nobody has finished, the agent that was to settle it got furthest.
    const hasChanges = (a: OrchestratorArtifact): boolean => (heldVersions.get(a.artifactId)?.candidate.filesModified.length ?? 0) > 0;
    const cutOff = view.blackboard.findLast((a) => settleWaves.has(a.wave) && a.salvagedPartial === true && hasChanges(a));
    const unfinished = !settled && versions.length > 0 && versions.every((v) => v.artifact.salvagedPartial);
    const chosen = settled ?? (unfinished ? cutOff : undefined) ?? versions[0]?.artifact ?? work[0]!;
    const version = heldVersions.get(chosen.artifactId);
    const notes: string[] = [];
    let partial: string | null = null;
    /** Says first what keeps the result from being all that was asked for. */
    const lacks = (sentence: string): void => {
      notes.push(sentence);
      partial = sentence;
    };
    let quotedPatch = "";

    const unanimous = versions.length > 1 && compareVersions(versions.map((v) => v.files)).differing.length === 0;
    const finished = work.filter((a) => !a.salvagedPartial);
    const apart = !settled && !unfinished && finished.length > 1 && !(unanimous && version && version.candidate.filesModified.length > 0);
    if (apart) {
      const why = settledBroke ? "The settled result broke the project's own tests" : "The team's results could not be settled into one";
      notes.push(`${why}, so this is ${chosen.callsign}'s own.`);
      partial = `${why}.`;
    }
    const late = newsFor([chosen]);
    if (late.length > 0) lacks(`This came too late to be part of the result: ${late.join("; ")}`);
    const keep = async (candidate: CandidatePatchBundle): Promise<string | null> =>
      (txnRun ? await deps.txnManager?.keepResult?.(txnRun, candidate).catch(() => null) : null) ?? null;
    if (version && unfinished) {
      const kept = await keep(version.candidate);
      lacks(`No agent had finished its changes when it was cut off, so your project was left as it is.${kept ? ` What ${chosen.callsign} had done until then is kept in ${kept}.` : ""}`);
    } else if (settled && !hasChanges(settled) && versions[0]?.artifact.salvagedPartial) {
      const kept = await keep(versions[0].candidate);
      notes.push(`${versions[0].artifact.callsign} was cut off while it was changing files. Nothing of that is in your project${kept ? `; it is kept in ${kept}` : ""}.`);
    } else if (version && version.candidate.filesModified.length > 0) {
      const weakened = version.candidate.suspiciousTestPatterns.length > 0;
      const refusal = await applyVersion(version, weakened);
      if (refusal !== null) {
        const kept = await keep(version.candidate);
        lacks(`The changes were not applied to the project: ${refusal}.${kept ? ` They are kept in ${kept}.` : ""}`);
        const patch = version.candidate.patchBytes.trim();
        if (patch && patch.length <= MAX_QUOTED_PATCH_CHARS) quotedPatch = `\n\nThe changes, as a patch:\n\n~~~~diff\n${patch}\n~~~~`;
      } else {
        const tests = version.candidate.touchedBaselineTests;
        if (weakened && tests.length > 0) {
          notes.push(`Its edits to existing tests were left out, because they may only weaken them: ${tests.join(", ")}.`);
        } else if (version.checks.note && version.artifact.harbor?.status === "failed") {
          notes.push(`On this result, ${version.checks.note}${tests.length > 0 ? `. It changes these tests: ${tests.join(", ")}` : ""}.`);
        }
        if (version.checks.broke) partial = `On this result, ${version.checks.note}.`;
        if (keptBefore) {
          const { files, folder } = keptBefore;
          const gone = new Set(version.candidate.filesDeleted);
          const notebooks = files.filter((path) => !gone.has(path));
          const others = files.filter((path) => gone.has(path));
          if (notebooks.length > 0) {
            notes.push(`The output in ${notebooks.join(", ")} is from before these changes, and where code has changed it is gone, so run ${notebooks.length === 1 ? "the notebook" : "the notebooks"} again.`);
          }
          if (others.length > 0) notes.push(`${others.join(", ")} had content that git leaves out, and not all of it has a place in the result.`);
          notes.push(`A copy of ${files.length === 1 ? "the file" : "the files"} from before is in ${folder}.`);
        }
      }
    }
    const notCarried = [...new Set([chosen, ...handedIn()].flatMap((a) => heldVersions.get(a.artifactId)?.candidate.notCarried ?? []))];
    if (notCarried.length > 0) {
      lacks(`Not copied into the project, because it belongs to a repository of its own or to installed packages: ${notCarried.slice(0, 8).join(", ")}.`);
    }
    const applied = version && view.versions.appliedArtifactId === version.artifact.artifactId ? version.candidate : null;
    const { handedOver = [], installed = [] } = applied ?? {};
    const leftOut = leftOutOf(chosen, handedOver);
    if (leftOut.length > 0) {
      const sentence = `Not copied into the project, because git ignores it or it may hold secrets or build output: ${leftOut.join(", ")}.`;
      // Build output that only the answer mentions was made to check the work. Files, or what the request names, are missing.
      if (leftOut.some((name) => !name.endsWith("/") || speaksOf(name, requestNow()))) lacks(sentence);
      else notes.push(sentence);
    }
    if (handedOver.length > 0 && txnRun?.txnMode === "git-worktree") {
      notes.push(`Also new in your project, where git ignores it: ${handedOver.slice(0, 8).join(", ")}${handedOver.length > 8 ? ` and ${handedOver.length - 8} more` : ""}.`);
    }
    if (installed.length > 0) {
      notes.push(`The result needs packages that are still to be installed in your project, as agents install them only in their own copies: ${installed.join(", ")}.`);
    }
    const spokenOf = endedServers.flatMap(({ ports }) => ports).filter((port) => new RegExp(`(?<!\\d)${port}(?!\\d)`).test(chosen.content));
    // The answer may only say that it is running. That matters if a server was asked for, perhaps as all there is to do.
    const speaksOfServers = (text: string): boolean => /serv|localhost|https?:/i.test(text);
    const awaited = endedServers.length > 0 && speaksOfServers(chosen.content) && (!hasChanges(chosen) || speaksOfServers(requestNow()));
    if (spokenOf.length > 0 || awaited) {
      const where = spokenOf.length > 0 ? ` on port ${[...new Set(spokenOf)].join(" or ")}` : "";
      notes.push(`Servers that agents start end with their work, so none of theirs is running${where} now. To have it running, start it in your project.`);
    }
    if ([chosen, ...handedIn()].some((a) => heldVersions.get(a.artifactId)?.candidate.usedGit)) {
      const [stays, however] =
        txnRun?.txnMode === "git-worktree"
          ? ["Commits, branches and tags that agents make stay in their copies", "your project has the changed files, but nothing was committed"]
          : ["A git repository that agents make stays in their copies", "your folder has the files, but it is not a repository"];
      const sentence = `${stays}${applied ? `: ${however}` : ""}.`;
      if (GIT_HISTORY_WORDS.test(requestNow())) lacks(sentence);
      else if (GIT_HISTORY_WORDS.test(chosen.content)) notes.push(sentence);
    }
    const quoted = (sentence: string): string => `> *${sentence}*`;
    const aside = runHostEscapeDetected
      ? [quoted("Files in the project changed while the agents worked. If that was not you, an agent has worked outside its own copy.")]
      : [];
    // If nobody got to finish the changes, the report of one that found none to make is still a whole answer.
    const doubt = (a: OrchestratorArtifact): number => distrust(executorByKey.get(a.agentKey)!);
    const speaker = (unfinished ? [...finished].sort((a, b) => doubt(a) - doubt(b))[0] : undefined) ?? chosen;
    const text = [...notes.map(quoted), `${speaker.content.trim()}${quotedPatch}`, ...aside].join("\n\n");
    return {
      text,
      author: speaker.agentKey === LEAD_AGENT_KEY ? "" : speaker.callsign,
      settled: settled !== null,
      settledBy: settled ? "agent" : apart || unfinished ? null : "agreement",
      partial,
    };
  };

  /**
   * What agents wrote that no copy hands over, such as an ignored `.env` or a `build` folder, if the request or the
   * answer speaks of it. Whatever else their tools left behind is nobody's concern, nor is what came with the result.
   */
  const leftOutOf = (answer: OrchestratorArtifact, handedOver: readonly string[]): string[] => {
    const candidates = [...handedIn(), answer].flatMap((a) => heldVersions.get(a.artifactId)?.candidate.leftOut ?? []);
    const came = (name: string): boolean => handedOver.some((path) => (name.endsWith("/") ? path.startsWith(name) : path === name));
    return [...new Set(candidates)].filter((name) => !came(name) && (speaksOf(name, requestNow()) || speaksOf(name, answer.content))).slice(0, 8);
  };
  const speaksOf = (name: string, text: string): boolean => {
    const literal = (part: string): string => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const bare = name.replace(/\/$/, "");
    const leaf = bare.split("/").at(-1)!;
    // A folder counts as "build/" or in code marks, not as the word "build"; a file by its name with its extension.
    return new RegExp(`(?<![\\w.-])(?:${literal(bare)}/|\`${literal(bare)}\`${leaf.includes(".") ? `|${literal(leaf)}(?![\\w-]|\\.\\w)` : ""})`).test(text);
  };

  /** Files of the user's that were kept as they were, because the result has no place for all that was in them. */
  let keptBefore: { folder: string; files: string[] } | null = null;

  /** Applies a version to the project, unless it already is; returns why not when it cannot be. */
  const applyVersion = async (version: HeldVersion, withoutTests: boolean): Promise<string | null> => {
    if (view.versions?.appliedArtifactId === version.artifact.artifactId) return null;
    if (signal.aborted) return "the run was stopped before the team had one result";
    if (tm.getWorkspaceAccess() === "read-only") return "agents may only read it now";
    if (config.harborPolicy === "strict" && version.checks.broke) return version.checks.note ?? "it does not pass the project's own tests";
    if (!txnRun || !deps.txnManager || !view.versions) return "its copies are gone";
    const versions = view.versions;
    // Saved before the changes become final: a run that is resumed after a crash must not make them twice.
    const whenApplied = async (): Promise<void> => {
      versions.appliedArtifactId = version.artifact.artifactId;
      await checkpoint({ durable: true });
    };
    const promotion = await deps.txnManager
      .promoteCandidate(txnRun, version.candidate, { stripBaselineTests: withoutTests, whenApplied })
      .catch((error: unknown): PromotionResult => ({ promoted: false, filesPromoted: [], conflicts: [], reason: error instanceof Error ? error.message : String(error) }));
    if (!promotion.promoted) {
      versions.appliedArtifactId = null;
      return (promotion.reason ?? `conflicts in ${promotion.conflicts.join(", ")}`).replace(/\.$/, "");
    }
    if (!appliedArtifact()) await whenApplied();
    keptBefore = promotion.before ?? null;
    deps.onEvent?.("candidate_promoted", { artifactId: version.artifact.artifactId, filesPromoted: promotion.filesPromoted });
    return null;
  };

  /** In a converging project run no agent's changes reach the project before the team has one result. */
  const holdsChanges = (): boolean => view.versions !== undefined;

  /** How long an agent may work on a dispatch. Its GPU is reserved for as long. */
  const dispatchTimeoutMs = (rec: Pick<OrchestratorDispatchRecord, "mode">, ex: CompiledExecutorSpec): number => {
    const usesImagesAndTools =
      ex.locality !== "cloud" && ex.profile.hasVision && ex.profile.supportsTools && rec.mode !== "pure-inference" && rec.mode !== "visual";
    return Math.max(
      config.executorTimeoutMs,
      usesImagesAndTools ? LOCAL_MULTIMODAL_EXECUTOR_TIMEOUT_FLOOR_MS : 0,
      holdsChanges() ? WHOLE_REQUEST_TIMEOUT_FLOOR_MS : 0,
    );
  };

  /**
   * The wave that settles the team's versions or answers, or does what the user has added since they were begun. Null
   * when nothing is left to do.
   */
  const planSettlement = (wave: number): OrchestratorWaveDecision | null => {
    settlement = null;
    const settled = settledArtifact();
    const work = workSoFar();
    const added = newsFor(work);
    const workId = [...work.map((a) => a.artifactId), added.length].join(" ");
    if (workId !== settlingWork) triedSettlers.clear();
    settlingWork = workId;
    if (work.length === 0 || appliedArtifact() || triedSettlers.size >= 2) return null;
    if (added.length === 0 && settled) return null;
    const ranOut = view.waves.some((w) => settleWaves.has(w.wave) && w.dispatches.some((d) => d.status === "timed_out"));
    if (ranOut) return null;
    // A settled answer has no version of its own: what was added then starts from the project as the agents had it.
    const ofSettled = settled && heldVersions.get(settled.artifactId);
    const held = ofSettled ? [ofSettled] : settled ? rankedVersions().slice(0, 1) : rankedVersions();
    const comparison = compareVersions(held.map((v) => v.files));
    // Versions that are all the same are one version.
    const versions = comparison.differing.length === 0 ? held.slice(0, 1) : held;
    const changed = versions.some((v) => v.candidate.filesModified.length > 0);
    const unfinished = versions.length > 0 && versions.every((v) => v.artifact.salvagedPartial === true);
    if (added.length === 0 && !unfinished) {
      if (work.length < 2) return null;
      if (changed && held.length > 1 && versions.length === 1) {
        deps.log?.(`orchestrator: ${held.length} agents made the same changes on their own; nothing to settle.`);
        return null;
      }
      // Agents that were cut off have nothing to set against the one version that is finished.
      if (changed && versions.length === 1 && work.every((a) => a.salvagedPartial || heldVersions.has(a.artifactId))) return null;
    }
    const mode = (changed || added.length > 0) && versions.length > 0 && tm.getWorkspaceAccess() !== "read-only" ? "workspace-write" : "read-only";
    const settler = nextSettler(mode);
    if (!settler) return null;
    triedSettlers.add(`${settler.providerId}:${settler.modelId}`);
    executorByKey.set(settler.agentKey, settler);
    settleWaves.add(wave);

    const report = (a: OrchestratorArtifact): string => {
      const caveat = a.salvagedPartial
        ? "[This agent was cut off; the report is incomplete.]\n"
        : a.certainty?.shouldVerify
          ? "[By its own token probabilities, this agent was unsure.]\n"
          : "";
      return `${caveat}${a.content}`;
    };
    const files = comparison.differing.map((d) => d.path);
    // With changes to come, there must be a version to start from, even one that has none so far.
    const [start = null, ...rest] = mode === "workspace-write" && !unfinished ? versions : [];
    // What nobody has finished is only laid beside the project, for the agent to take over what the request asks for.
    const begun = mode === "workspace-write" && unfinished ? versions : [];
    settlement = {
      wave,
      start,
      others:
        begun.length > 0
          ? begun.map((v, i) => ({ name: String(i + 1), candidate: v.candidate, files: v.candidate.filesModified }))
          : files.length > 0
            ? [
                ...rest.map((v, i) => ({ name: String(i + 2), candidate: v.candidate, files })),
                { name: "original", candidate: null, files },
              ]
            : [],
      prompt: (executor, folders) =>
        begun.length > 0
          ? buildFinishWorkPrompt({
              executor,
              objective: requestNow(),
              added,
              threadContext: input.threadContext,
              begun: begun.map((v, i) => ({ report: report(v.artifact), folder: folders[i] ?? "", deleted: v.candidate.filesDeleted })),
              finished: work.filter((a) => !a.salvagedPartial).map(report),
              submodules: describeSubmodules(txnRun),
            })
          : start
          ? buildSettleVersionsPrompt({
              executor,
              objective: requestNow(),
              added,
              threadContext: input.threadContext,
              versions: versions.map((v) => ({ report: report(v.artifact), checks: v.checks.note })),
              readers: work.filter((a) => !heldVersions.has(a.artifactId)).map(report),
              differences: describeDifferences(comparison),
              agreedFiles: comparison.agreed,
              folders: folders.slice(0, -1),
              originalFolder: folders.at(-1) ?? "",
              submodules: describeSubmodules(txnRun),
            })
          : buildSettleAnswersPrompt({
              executor,
              objective: requestNow(),
              added,
              threadContext: input.threadContext,
              answers: work.map(report),
            }),
    };
    deps.onEvent?.("versions_compared", {
      versions: versions.length,
      agreedFiles: comparison.agreed.length,
      differingFiles: comparison.differing.length,
      settler: settler.modelId,
    });
    return {
      thought:
        added.length > 0
          ? "The user added to the request; one agent does that too, on top of the team's work."
          : unfinished
            ? "No agent finished its changes; one agent goes on from what they had done."
            : start
            ? "The agents' versions of the project differ; one agent settles the differences by running them."
            : "The agents' answers are in; one agent looks their differences up in the project.",
      action: "refine",
      waveGoal: added.length > 0 ? "Do what was added" : "Settle the differences",
      dispatches: [
        {
          agentKey: settler.agentKey,
          taskTitle: "Settle the team's work into one result",
          instructions: start
            ? "Settle what the team's versions differ on by running them, and complete the request."
            : begun.length > 0
              ? "Finish the request, with what the others had done before they were cut off."
              : "Check what the team's answers differ on in the project, and write the one answer.",
          mode,
          dependsOnArtifacts: work.map((a) => a.artifactId),
          verifyArtifactId: null,
          expectedOutput: null,
        },
      ],
      synthesisGuidance: null,
    };
  };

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
        const includeVisionPrompt = inferDispatchRequiresVisionInputs({
          mode: verifyMode,
          hasVision: ex.profile.hasVision,
          taskTitle: "",
          instructions: input.prompt,
        });
        added.push({
          agentKey: ex.agentKey,
          taskTitle: `${ex.role} — Independent Analysis & Audit of ${verifyTarget.artifactId}`,
          perspective: `${ex.role} · ${lens.perspective}`,
          instructions: [
            `You are a user-selected team member (${ex.callsign} · ${ex.displayLabel} · ${ex.role}) contributing an independent perspective under the lens **${lens.perspective}**.`,
            includeVisionPrompt && ex.profile.supportsTools && verifyMode !== "pure-inference"
              ? `Inspect any relevant workspace images/scans directly using \`list_folder\` and \`read_image\` before forming conclusions.`
              : verifyMode === "pure-inference"
                ? `Answer directly from the user mission and referenced Blackboard artifacts without invoking external tools.`
                : `Inspect relevant workspace files/evidence directly to verify claims and surface independent domain insights.`,
            `Contribute your own specialist analysis of the user mission and independently audit Candidate Artifact ${verifyTarget.artifactId} for gaps, counterexamples, or domain-specific corrections with an explicit verification verdict.`,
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
        const includeVisionPrompt = inferDispatchRequiresVisionInputs({
          mode,
          hasVision: ex.profile.hasVision,
          taskTitle: "",
          instructions: input.prompt,
        });
        added.push({
          agentKey: ex.agentKey,
          taskTitle: `${ex.role} — ${lens.title}`,
          perspective: `${ex.role} · ${lens.perspective}`,
          instructions: [
            `You are a user-selected team member (${ex.callsign} · ${ex.displayLabel} · ${ex.role}) contributing an independent perspective under the lens **${lens.perspective}**:`,
            lens.directive,
            includeVisionPrompt && ex.profile.supportsTools && !isPureInf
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
    const scrubbedContext = (contextText ?? input.prompt).replace(NEGATED_VISION_PHRASE_RE, " ");
    if (
      rawMode === "pure-inference" &&
      ex.profile.hasVision &&
      ex.profile.supportsTools &&
      ex.executionMode !== "pure-inference" &&
      input.hasWorkspace &&
      VISUAL_INSPECTION_CUE_RE.test(scrubbedContext)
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
  // Changes held back in a converging project run were lost with its process: that work starts over.
  const lostVersions =
    input.resumeFromView?.versions?.appliedArtifactId === null &&
    input.resumeFromView.blackboard.some((a) => a.mode === "workspace-write" && a.filesModified.length > 0);
  if (input.resumeFromView && lostVersions) {
    view.usage = input.resumeFromView.usage ? { ...input.resumeFromView.usage } : { ...ZERO_USAGE };
    deps.log?.(`orchestrator: resumed run ${input.runId} starts over; its changes had not been applied to the project.`);
  } else if (input.resumeFromView) {
    const prior = input.resumeFromView;
    if (prior.versions) view.versions = { ...prior.versions };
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
          ownCopy: view.versions !== undefined,
          timestamp: art.createdAt,
        });
      }
    }
    view.wave = view.waves.length;
    deps.log?.(
      `orchestrator: resumed run ${input.runId} with ${view.waves.length} prior wave(s) and ${view.blackboard.length} artifact(s).`,
    );
  }

  // A wave that was cut off before anything came of it is done again, so it counts for nothing.
  const lostWaves = view.waves.filter((w) => w.endedAt === null && !view.blackboard.some((a) => a.wave === w.wave)).length;
  const firstWave = lostWaves + 1;
  const maxWaves = config.maxWaves + lostWaves;
  view.maxWaves = maxWaves;

  const processChangeEvent = (ev: OrchestratorChangeEvent): void => {
    if (holdsChanges() && SEEN_IN_PROJECT.test(ev.premiseId)) {
      // Agents in copies of their own go on. Whether their result still fits is checked file by file when it is applied.
      deps.log?.(`orchestrator: ${ev.summary}; the agents work in copies, so they go on.`);
      return;
    }
    const prevAccess = tm.getWorkspaceAccess();
    const impact = tm.applyChangeEvent(ev);
    if (ev.kind !== "permission" && !SEEN_IN_PROJECT.test(ev.premiseId) && ev.summary.trim()) {
      userChanges.push({ text: ev.summary.trim(), epoch: tm.getStateEpoch() });
    }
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
          // A follow-up such as "good, apply it" does not say it again.
          showStash: /stash/i.test(`${input.threadContext ?? ""}\n${input.prompt}`),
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
    let lastEmptyRecoveryEpoch = -1;
    let finalSynthesis: string | null = null;
    const next: { afterChanges: StepsAfterChanges | null } = { afterChanges: null };
    let concluded: Awaited<ReturnType<typeof concludeVersions>> = null;

    const buildEpochPrimaryRecoveryDecision = (reason: string): OrchestratorWaveDecision => {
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
        rationale: reason,
        timestamp: isoAt(deps.now()),
      });
      return {
        ...fallbackPrimary,
        action: "repair",
        waveGoal: `Primary Execution Under Latest Epoch (E${tm.getStateEpoch()})`,
        thought: reason,
        dispatches: fallbackPrimary.dispatches.map((d) => ({
          ...d,
          mode: clampModeToAccess(d.mode, effectiveAccess),
          premiseIds: validIds,
          costCategory: "repair" as const,
        })),
      };
    };

    const effectiveMaxWaves = () => maxWaves + graceWavesUsed;

    for (let synthCycle = 0; synthCycle < 3; synthCycle += 1) {
      for (; ; waveNum += 1) {
        // Compare the last wave's findings before anything is decided from them.
        await refreshClaimJudgment();
        if (waveNum > maxWaves && next.afterChanges) {
          view.maxWaves = Math.max(view.maxWaves, waveNum);
        } else if (waveNum > maxWaves) {
          const activeBoardForGrace = view.blackboard.filter((a) => isArtifactActive(a));
          const unresolvedForGrace = findUnresolvedVerifications(view).filter((v) =>
            isActionableVerificationIssue(v),
          );
          const hasUnverifiedPostResForGrace = unresolvedForGrace.some((uv) =>
            activeBoardForGrace.some((later) => {
              if (later.wave <= uv.wave || later.salvagedPartial || later.verdict !== null || later.mode === "visual") {
                return false;
              }
              if (attemptedVerifyArtifactIds.has(later.artifactId)) return false;
              const depsList = view.waves
                .flatMap((w) => w.dispatches)
                .find((d) => d.artifactId === later.artifactId)?.dependsOnArtifacts;
              return Boolean(
                depsList &&
                  (depsList.includes(uv.artifactId) ||
                    (uv.verifiedArtifactId !== null && depsList.includes(uv.verifiedArtifactId))),
              );
            }),
          );
          const hasOpenHighFaultGrace =
            (view.claimPool?.faultLines.some((f) => isDebatableFaultLine(view, f, attemptedFaultKeys)) ?? false);
          const epochNowForGrace = tm.getStateEpoch();
          const hasUncappedUnresolvedGrace = unresolvedForGrace.some(
            (uv) =>
              getRepairAttemptsForRoot(
                repairAttemptsByRoot,
                resolveRootLineageId(uv.verifiedArtifactId ?? uv.artifactId, view.blackboard),
                epochNowForGrace,
              ) < MAX_REPAIRS_PER_ROOT_PER_EPOCH,
          );
          const canUseContradictionGraceWave =
            graceWavesUsed < MAX_CONTRADICTION_GRACE_WAVES &&
            config.verificationPolicy !== "off" &&
            config.strategy !== "fast-delegate" &&
            !budgetLedger.exceeded &&
            !signal.aborted &&
            blueprint.executors.filter((e) => e.executionMode !== "visual").length >= 2 &&
            (hasUncappedUnresolvedGrace || hasUnverifiedPostResForGrace || hasOpenHighFaultGrace);
          if (!canUseContradictionGraceWave) {
            break;
          }
          graceWavesUsed += 1;
          view.maxWaves = Math.max(view.maxWaves, waveNum);
        }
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
          !holdsChanges() &&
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
            repairAttemptsByRoot,
          });
          if (autoRec?.kind === "capped") {
            partialReason = autoRec.reason;
            deps.log?.(`orchestrator: ${autoRec.reason}`);
            view.wave = view.waves.length;
            break;
          } else if (autoRec?.kind === "replan-restart") {
            hasVerificationWave = false;
            inRestartPhase = true;
            forcedParticipationAgentKeys.clear();
            // Sync superseded Blackboard & resilience telemetry BEFORE Lead planning / peer-handoff reads it!
            emitUpdate();
          } else if (autoRec?.kind === "decision") {
            for (const rId of autoRec.repairedRootIds) {
              recordRepairAttemptForRoot(repairAttemptsByRoot, rId, tm.getStateEpoch());
            }
            decision = autoRec.decision;
          }
        }

        // What the last plan put after its changes comes next, now that they are in the project. If one of them failed,
        // or something else comes first, the Lead plans anew.
        const following = !decision && next.afterChanges ? stepsThatFollow(next.afterChanges, view.waves) : null;
        next.afterChanges = null;
        if (following) decision = following;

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

        // 3b. Converging team: independent answers, then one reconciliation. No Lead planning.
        // A run that a Lead has planned so far, such as one begun by an earlier version, stays with its Lead.
        if (!decision && canSettle() && (holdsChanges() || waveNum === firstWave)) {
          // The work before is void if it was cut off, or if the user changed what it rested on: then it starts again,
          // from the project as it is now. Agents that failed would only fail again.
          const failed = independentRounds > 0 && view.waves.at(-1)!.dispatches.every((d) => d.status === "failed" || d.status === "timed_out");
          if (handedIn().length === 0 && !failed && independentRounds < MAX_INDEPENDENT_ROUNDS) {
            if (independentRounds > 0 && txnRun && deps.txnManager?.refreshBaseSnapshot) {
              txnRun = await deps.txnManager.refreshBaseSnapshot(txnRun, signal);
              testsAtStart = null;
              judgedVersions.clear();
            }
            independentRounds += 1;
            view.versions = { wave: waveNum, appliedArtifactId: null };
            decision = buildIndependentSolutionWave(blueprint.executors, maxWaveDispatches, tm.getWorkspaceAccess(), INDEPENDENT_PROJECT_INSTRUCTIONS);
          } else {
            converging = true;
            decision = planSettlement(waveNum) ?? {
              thought: "The team has one result.",
              action: "synthesize",
              waveGoal: "Converge",
              dispatches: [],
              synthesisGuidance: null,
            };
          }
        }
        if (!decision && canConverge()) {
          const answers = standingAnswers();
          if (waveNum === firstWave) {
            const instructions = deps.runProgram ? `${INDEPENDENT_SOLUTION_INSTRUCTIONS}\n\n${PROGRAM_OPTION}` : INDEPENDENT_SOLUTION_INSTRUCTIONS;
            decision = buildIndependentSolutionWave(blueprint.executors, maxWaveDispatches, tm.getWorkspaceAccess(), instructions);
          } else if (answers.length > 0) {
            converging = true;
            // A member's own token uncertainty still earns a targeted audit, whose verdict the Lead sees.
            const uncertain = answers.filter(
              (a) => a.certainty?.shouldVerify === true && !attemptedVerifyArtifactIds.has(a.artifactId),
            );
            const audit =
              uncertain.length > 0 && config.verificationPolicy !== "off" && !budgetLedger.exceeded
                ? buildAutoVerificationDecision(answers, blueprint.executors, {
                    onlyCertaintyUncertain: true,
                    priorityArtifactIds: new Set(uncertain.map((a) => a.artifactId)),
                    attemptedVerifyArtifactIds,
                    unavailableAgentKeys: getUnavailableExecutorKeys(view.waves, view.blackboard, resumedWaveFloor),
                    maxDispatches: maxWaveDispatches,
                  })
                : null;
            decision = audit ?? {
              thought: "The team's independent answers are in; they are reconciled into one.",
              action: "synthesize",
              waveGoal: "Converge",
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
          maxWaves: effectiveMaxWaves(),
          waves: view.waves,
          blackboard: view.blackboard,
          workspaceSnapshot: input.workspaceSnapshot,
          threadContext: input.threadContext,
          hasVerified: hasVerificationWave,
          convergence: view.convergence,
          resilience: view.resilience,
          missionChecklist: view.missionChecklist,
          hypotheses: view.hypotheses,
          claimPool: view.claimPool,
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
        if (waveNum === firstWave) {
          deps.log?.(`orchestrator: falling back to complementary Wave 1 fan-out (${planError ?? "invalid plan"}).`);
          decision = buildFallbackWave1Dispatches(input.prompt, blueprint.executors, maxWaveDispatches);
        } else {
          // Deterministic Convergence Controller fallback: if Lead planning JSON fails on Wave 2+ while
          // high-value verification, contradiction resolution, or selected-executor participation is pending,
          // execute it cleanly rather than aborting!
          let deterministicFallback: OrchestratorWaveDecision | null = null;
          if (config.verificationPolicy !== "off" && !budgetLedger.exceeded && view.blackboard.length > 0 && waveNum <= effectiveMaxWaves()) {
            const activeForPlanFail = view.blackboard.filter((a) => isArtifactActive(a));
            const verifyState = computePriorityVerificationState({
              view,
              blackboard: activeForPlanFail,
              blueprint,
              executorByKey,
              input,
              deps,
              attemptedVerifyArtifactIds,
              unavailableAgentKeys: currentUnavailableAgentKeys,
              budgetLedger,
              judgment: claimJudgment,
            });
            const autoRefine = buildAutoRefinementDecision(view, blueprint.executors, attemptedRefineVerificationIds, {
              includeIssuesFound: hasActionableIssues(view, verifyState.claimPool),
              maxDispatches: maxWaveDispatches,
              claimPool: verifyState.claimPool,
              repairAttemptsByRoot,
              currentEpoch: tm.getStateEpoch(),
            });
            if (autoRefine?.kind === "capped") {
              partialReason = autoRefine.reason;
              deps.log?.(`orchestrator: ${autoRefine.reason}`);
              view.wave = view.waves.length;
              break;
            } else if (autoRefine?.kind === "decision") {
              attemptedRefineVerificationIds.add(autoRefine.addressedVerificationId);
              recordRepairAttemptForRoot(repairAttemptsByRoot, autoRefine.repairedRootId, tm.getStateEpoch());
              deterministicFallback = autoRefine.decision;
            } else if (
              (!hasVerificationWave &&
                (config.verificationPolicy === "strict" || config.strategy === "emergent-convergence")) ||
              verifyState.priorityVerifyIds.size > 0
            ) {
              const onlyCertaintyUncertain =
                config.verificationPolicy !== "strict" && config.strategy !== "emergent-convergence";
              deterministicFallback = buildAutoVerificationDecision(activeForPlanFail, blueprint.executors, {
                inCopies: worksInCopies(),
                onlyCertaintyUncertain,
                priorityArtifactIds: verifyState.priorityVerifyIds,
                attemptedVerifyArtifactIds,
                unavailableAgentKeys: currentUnavailableAgentKeys,
                maxDispatches: maxWaveDispatches,
              });
            } else {
              const autoFaultDebate = buildAutoFaultLineDebateDecision(
                view,
                verifyState.claimPool,
                blueprint.executors,
                attemptedFaultKeys,
                maxWaveDispatches,
              );
              if (autoFaultDebate) {
                attemptedFaultKeys.add(autoFaultDebate.addressedFaultKey);
                deterministicFallback = autoFaultDebate.decision;
              }
            }
          }
          if (
            !deterministicFallback &&
            enforceSelectedParticipation &&
            !budgetLedger.exceeded &&
            view.blackboard.length > 0 &&
            waveNum <= effectiveMaxWaves()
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
          if (
            !deterministicFallback &&
            (config.recoveryPolicy ?? "adaptive") !== "off" &&
            !budgetLedger.exceeded &&
            waveNum <= maxWaves &&
            tm.getStateEpoch() > 1 &&
            lastEmptyRecoveryEpoch !== tm.getStateEpoch()
          ) {
            const activePrimaryCountOnPlanFail = tm
              .getActiveArtifacts()
              .filter((a) => a.verifiedArtifactId === null && a.costCategory !== "preparation").length;
            if (activePrimaryCountOnPlanFail === 0) {
              lastEmptyRecoveryEpoch = tm.getStateEpoch();
              deterministicFallback = buildEpochPrimaryRecoveryDecision(
                `Wave ${waveNum} planning failed (${planError ?? "invalid JSON"}) with zero valid active primary artifacts at epoch E${tm.getStateEpoch()}; dispatching fresh primary wave.`,
              );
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
      if (waveNum === firstWave && scheduledWave1Hedges.length > 0 && decision.action === "dispatch") {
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
          !holdsChanges() &&
          (tm.getDirtyPrimaryArtifacts().length > 0 || tm.getUncoveredRequirements().length > 0) &&
          !budgetLedger.exceeded &&
          waveNum <= maxWaves &&
          (config.recoveryPolicy ?? "adaptive") !== "off"
        ) {
          const autoRec = buildAutoRecoveryWaveDecision({
            tm,
            view,
            executors: blueprint.executors,
            objective: input.prompt,
            maxDispatches: maxWaveDispatches,
            nowIso: isoAt(deps.now()),
            repairAttemptsByRoot,
          });
          if (autoRec?.kind === "capped") {
            partialReason = autoRec.reason;
            deps.log?.(`orchestrator: ${autoRec.reason}`);
            view.wave = view.waves.length;
            break;
          } else if (autoRec?.kind === "replan-restart") {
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
            for (const rId of autoRec.repairedRootIds) {
              recordRepairAttemptForRoot(repairAttemptsByRoot, rId, tm.getStateEpoch());
            }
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
      const verifyState = computePriorityVerificationState({
        view,
        blackboard: activeBoardForVerify,
        blueprint,
        executorByKey,
        input,
        deps,
        attemptedVerifyArtifactIds,
        unavailableAgentKeys: currentUnavailableAgentKeys,
        budgetLedger,
        judgment: claimJudgment,
      });
      const priorityVerifyIds = verifyState.priorityVerifyIds;
      const hasUnauditedUncertainArtifact = priorityVerifyIds.size > 0;
      if (
        !converging &&
        decision.action === "synthesize" &&
        config.verificationPolicy !== "off" &&
        !budgetLedger.exceeded &&
        activeBoardForVerify.length > 0 &&
        waveNum <= effectiveMaxWaves() &&
        (((config.verificationPolicy === "strict" || config.strategy === "emergent-convergence") &&
          !hasVerificationWave) ||
          hasUnverifiedPostResolutionArtifact ||
          hasUnauditedUncertainArtifact)
      ) {
        const onlyCertaintyUncertain =
          ((config.verificationPolicy !== "strict" && config.strategy !== "emergent-convergence") ||
            hasVerificationWave) &&
          !hasUnverifiedPostResolutionArtifact;
        const autoVerify = buildAutoVerificationDecision(activeBoardForVerify, blueprint.executors, {
          inCopies: worksInCopies(),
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
        !converging &&
        decision.action === "synthesize" &&
        config.verificationPolicy !== "off" &&
        !budgetLedger.exceeded &&
        activeBoardForVerify.length > 0 &&
        waveNum <= effectiveMaxWaves()
      ) {
        const autoRefine = buildAutoRefinementDecision(view, blueprint.executors, attemptedRefineVerificationIds, {
          includeIssuesFound: hasActionableIssues(view, verifyState.claimPool),
          maxDispatches: maxWaveDispatches,
          claimPool: verifyState.claimPool,
          repairAttemptsByRoot,
          currentEpoch: tm.getStateEpoch(),
        });
        if (autoRefine?.kind === "capped") {
          partialReason = autoRefine.reason;
          deps.log?.(`orchestrator: ${autoRefine.reason}`);
          view.wave = view.waves.length;
          break;
        } else if (autoRefine?.kind === "decision") {
          attemptedRefineVerificationIds.add(autoRefine.addressedVerificationId);
          recordRepairAttemptForRoot(repairAttemptsByRoot, autoRefine.repairedRootId, tm.getStateEpoch());
          decision = autoRefine.decision;
        }
      }

      if (
        !converging &&
        decision.action === "synthesize" &&
        config.verificationPolicy !== "off" &&
        !budgetLedger.exceeded &&
        activeBoardForVerify.length > 0 &&
        waveNum <= effectiveMaxWaves()
      ) {
        const autoFaultDebate = buildAutoFaultLineDebateDecision(
          view,
          verifyState.claimPool,
          blueprint.executors,
          attemptedFaultKeys,
          maxWaveDispatches,
        );
        if (autoFaultDebate) {
          attemptedFaultKeys.add(autoFaultDebate.addressedFaultKey);
          decision = autoFaultDebate.decision;
        }
      }

      if (
        !converging &&
        decision.action === "synthesize" &&
        config.strategy === "emergent-convergence" &&
        !budgetLedger.exceeded &&
        !attemptedHypothesisResolution &&
        waveNum <= effectiveMaxWaves()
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
        waveNum <= effectiveMaxWaves()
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

      // Hardening Note #6: Evaluate CrossInhibitoryStoppingGuard strictly AFTER verification, refinement,
      // fault-line debate, hypothesis resolution, and selected-executor participation checks.
      const hasMandatoryPendingVerify = activeBoardForVerify.some(
        (a) =>
          a.mode !== "visual" &&
          a.verdict === null &&
          !attemptedVerifyArtifactIds.has(a.artifactId) &&
          !activeBoardForVerify.some(
            (v) =>
              v.verifiedArtifactId === a.artifactId &&
              isIndependentVerification({
                verifierAgentKey: v.agentKey,
                targetAgentKey: a.agentKey,
                executors: blueprint.executors,
                unavailableAgentKeys: currentUnavailableAgentKeys,
              }),
          ) &&
          (a.certainty?.shouldVerify === true ||
            a.hostEscapeDetected ||
            a.harbor?.status === "tampered" ||
            a.harbor?.status === "failed" ||
            (a.mode === "workspace-write" && a.filesModified.length > 0 && a.harbor?.status !== "passed") ||
            Boolean(input.taskProfile?.highStakes) ||
            a.confidence === "low" ||
            Boolean(a.taintTags && a.taintTags.length > 0) ||
            verifyState.claimPool.faultLines.some(
              (f) => f.status !== "resolved" && f.opposingArtifactIds.includes(a.artifactId),
            )),
      );
      const pendingVerifyBlocksStop = hasVerificationWave
        ? hasMandatoryPendingVerify || hasUnverifiedPostResolutionArtifact
        : priorityVerifyIds.size > 0;
      if (
        waveNum >= 2 &&
        !following &&
        decision.action !== "synthesize" &&
        decision.action !== "verify" &&
        decision.action !== "refine" &&
        decision.action !== "debate" &&
        decision.action !== "repair" &&
        decision.action !== "restart" &&
        tm.getRegime() === "coordinated-team" &&
        config.strategy !== "fast-delegate" &&
        !pendingVerifyBlocksStop &&
        unresolvedVerifications.length === 0 &&
        tm.certifyCompletionValidity().valid
      ) {
        const openHighFaults = verifyState.claimPool.faultLines.filter((f) =>
          isDebatableFaultLine(view, f, attemptedFaultKeys),
        ).length;
        const missingNow = enforceSelectedParticipation
          ? getUnutilizedSelectedExecutors({
              executors: blueprint.executors,
              blackboard: view.blackboard,
              waves: view.waves,
              excludeAttemptedKeys: forcedParticipationAgentKeys,
              excludeFailed: true,
              minWaveExclusive: resumedWaveFloor,
            }).length
          : 0;
        if (openHighFaults === 0 && missingNow === 0 && view.waves.length >= 2) {
          const convNow = computeConvergenceMetrics(view);
          let newSources = 0;
          let flips = 0;
          for (const art of activeBoardForVerify) {
            if (art.wave === view.waves[view.waves.length - 1]?.wave) {
              for (const s of art.evidenceSources ?? []) {
                const k = `${s.kind}:${s.locator.toLowerCase()}`;
                if (!seenStoppingSourceLocators.has(k)) newSources += 1;
              }
              for (const c of art.atomicClaims ?? []) {
                const key = c.statement.toLowerCase().slice(0, 60);
                const prevPol = lastClaimPolarityByKey.get(key);
                if (prevPol && prevPol !== c.polarity) flips += 1;
              }
            }
          }
          const stopCheck = stoppingGuard.observeWave({
            wave: waveNum - 1,
            openFaultLines: verifyState.claimPool.faultLines.filter((f) => f.status !== "resolved").length,
            marginalNovelty: convNow.marginalGain,
            newEvidenceSourcesCount: newSources,
            polarityFlips: flips,
            hasPendingVerification: false,
            unresolvedCriteriaCount: openCriteria(view.missionChecklist, view.harborSummary).length,
            diffHash: `w${waveNum - 1}-fl${openHighFaults}-ns${newSources}`,
          });
          if (stopCheck.shouldStop) {
            deps.log?.(`orchestrator: ${stopCheck.reason}`);
            decision = {
              thought: stopCheck.reason,
              action: "synthesize",
              waveGoal: "Cross-Inhibitory Optimal Convergence",
              dispatches: [],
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
        if (waveNum === firstWave && view.blackboard.length === 0) {
          // Ensure at least one executor contributes when the user explicitly ran Orchestrator Mode.
          decision = buildFallbackWave1Dispatches(input.prompt, blueprint.executors, maxWaveDispatches);
        } else if (
          activePrimaryCount === 0 &&
          !budgetLedger.exceeded &&
          (config.recoveryPolicy ?? "adaptive") !== "off" &&
          waveNum <= effectiveMaxWaves() &&
          tm.getStateEpoch() > 1 &&
          lastEmptyRecoveryEpoch !== tm.getStateEpoch()
        ) {
          // Guard against premature synthesis when mid-run invalidation/abort left zero active primary artifacts
          // (e.g. only anticipatory preparation hedges or superseded artifacts remain on the Blackboard).
          lastEmptyRecoveryEpoch = tm.getStateEpoch();
          decision = buildEpochPrimaryRecoveryDecision(
            `Blocked premature synthesis at epoch E${tm.getStateEpoch()} because zero active primary artifacts exist under the latest state; dispatching fresh primary wave.`,
          );
        } else {
          view.wave = view.waves.length;
          break;
        }
      }

      // Selected-executor participation Exit Paths 1 & 2:
      // - fast-delegate (exits immediately after the executed wave, including Wave 1 or resumed/recovered waves)
      // - final-wave exhaustion (waveNum === effectiveMaxWaves(), last chance before synthesis)
      // Preserves staged Wave 1 -> Wave 2 pipelines in adaptive/pipeline-verify when waveNum < effectiveMaxWaves().
      if (
        enforceSelectedParticipation &&
        !budgetLedger.exceeded &&
        decision.action !== "synthesize" &&
        (config.strategy === "fast-delegate" || waveNum === effectiveMaxWaves())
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

      // An agent works on a copy, and its changes reach the project when the wave ends. A step that follows them, such as
      // a check, would still look at the project without them, so it takes the next wave.
      if (worksInCopies()) {
        const { now, later } = splitAfterChanges(
          decision.dispatches,
          (d) =>
            resolveEffectiveDispatchMode(d.mode, executorByKey.get(d.agentKey)!, `${d.taskTitle}\n${d.instructions}\n${input.prompt}`) ===
            "workspace-write",
        );
        if (later.length > 0) {
          next.afterChanges = { wave: waveNum, decision, steps: later };
          decision = { ...decision, dispatches: now };
        }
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
      const plannedIds = decision.dispatches.map(() => `d${nextDispatchNumber++}`);
      const dagEdges: number[][] = decision.dispatches.map(() => []);
      const canReachIdx = (fromIdx: number, targetIdx: number, visited = new Set<number>()): boolean => {
        if (fromIdx === targetIdx) return true;
        if (visited.has(fromIdx)) return false;
        visited.add(fromIdx);
        for (const dep of dagEdges[fromIdx] ?? []) {
          if (canReachIdx(dep, targetIdx, visited)) return true;
        }
        return false;
      };
      for (let idx = 0; idx < decision.dispatches.length; idx += 1) {
        const rawIndices = decision.dispatches[idx]?.dependsOnDispatchIndices ?? [];
        for (const depIdx of rawIndices) {
          if (
            typeof depIdx === "number" &&
            Number.isInteger(depIdx) &&
            depIdx >= 0 &&
            depIdx < decision.dispatches.length &&
            depIdx !== idx &&
            !dagEdges[idx]!.includes(depIdx) &&
            !canReachIdx(depIdx, idx)
          ) {
            dagEdges[idx]!.push(depIdx);
          }
        }
      }

      const waveRecord: OrchestratorWaveRecord = {
        wave: waveNum,
        kind: waveKind,
        goal: decision.waveGoal,
        orchestratorThought: decision.thought,
        startedAt: isoAt(deps.now()),
        endedAt: null,
        dispatches: decision.dispatches.map((d, idx) => {
          const ex = executorByKey.get(d.agentKey)!;
          const dispatchId = plannedIds[idx]!;
          const dependsOnDispatchIds = dagEdges[idx]!.map((depIdx) => plannedIds[depIdx]!);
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
            ...(dependsOnDispatchIds.length > 0 ? { dependsOnDispatchIds } : {}),
            verifyArtifactId: d.verifyArtifactId,
            expectedOutput: d.expectedOutput,
            ...(d.perspective ? { perspective: d.perspective } : {}),
            premiseIds,
            correlationGroup: corrGroup,
            ...(d.supersedesArtifactId ? { supersedesArtifactId: d.supersedesArtifactId } : {}),
            ...(d.hedgeForArtifactId ? { hedgeForArtifactId: d.hedgeForArtifactId } : {}),
            ...(d.independent ? { independent: true } : {}),
            startEpoch: tm.getStateEpoch(),
            premiseSnapshot: snap.versions,
            actionFingerprint: fp,
            costCategory: dispatchCostCategory,
            isolationTier,
            status: "queued",
            activity: dependsOnDispatchIds.length > 0 ? "Waiting for upstream dependency" : "Queued",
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

      const partialSalvageCandidates = new Map<string, { text: string; toolTrace: string[]; filesModified?: string[]; filesRead?: string[]; mediaMarkdown?: string[]; candidate?: CandidatePatchBundle }>();
      const pendingWavePromotions: Array<{
        rec: OrchestratorDispatchRecord;
        artifact: OrchestratorArtifact;
        candidate: CandidatePatchBundle;
      }> = [];

      const dispatchNeedsVision = new Map<string, boolean>();
      const computeDispatchNeedsVision = (rec: OrchestratorDispatchRecord): boolean => {
        const ex = executorByKey.get(rec.agentKey)!;
        const referencedArtifacts = rec.dependsOnArtifacts
          .map((id) => view.blackboard.find((a) => a.artifactId === id))
          .filter((a): a is OrchestratorArtifact => Boolean(a));
        const inputMedia = referencedArtifacts.flatMap((a) => a.mediaMarkdown);
        const needsVision = inferDispatchRequiresVisionInputs({
          mode: rec.mode,
          hasVision: ex.profile.hasVision,
          taskTitle: rec.taskTitle,
          instructions: rec.instructions,
          inputMedia,
        });
        dispatchNeedsVision.set(rec.dispatchId, needsVision);
        rec.requiresVisionInputs = needsVision;
        return needsVision;
      };
      for (const rec of waveRecord.dispatches) {
        computeDispatchNeedsVision(rec);
      }

      const buildPlacementRequest = (
        rec: OrchestratorDispatchRecord,
        reqEpoch: number,
        reqSignal: AbortSignal,
        excludeHostIds?: readonly string[],
        excludeAccountIds?: readonly (string | null)[],
      ): PlacementLeaseRequest => {
        const ex = executorByKey.get(rec.agentKey)!;
        const dispatchVisionRequired = dispatchNeedsVision.get(rec.dispatchId) === true;
        const needsTools = rec.mode === "read-only" || rec.mode === "workspace-write";
        const hint = buildExecutorPlacementHint(ex, dispatchVisionRequired, ex.locality !== "cloud", needsTools);
        const targetCanon = (ex.canonicalId ?? ex.modelId).toLowerCase();
        const candidateSpecs = [
          ex,
          ...blueprint.executors.filter((cand) => {
            if (cand.agentKey === ex.agentKey) return false;
            const candCanon = (cand.canonicalId ?? cand.modelId).toLowerCase();
            if (candCanon !== targetCanon && cand.modelId.toLowerCase() !== ex.modelId.toLowerCase()) return false;
            if (needsTools && !cand.profile.supportsTools) return false;
            if (dispatchVisionRequired && !cand.profile.hasVision) return false;
            return true;
          }),
        ];
        const candidates: OrchestratorAgentSelection[] = candidateSpecs.map((c) => ({
          agentKey: c.agentKey,
          providerId: c.providerId,
          accountId: c.accountId,
          modelId: c.modelId,
          role: c.role,
          executionMode: c.executionMode,
          reasoningEffort: c.reasoningEffort,
        }));
        return {
          runId: input.runId,
          dispatchId: rec.dispatchId,
          epoch: reqEpoch,
          hint,
          candidates,
          timeoutMs: dispatchTimeoutMs(rec, ex),
          ...(excludeHostIds && excludeHostIds.length > 0 ? { excludeHostIds } : {}),
          ...(excludeAccountIds && excludeAccountIds.length > 0 ? { excludeAccountIds } : {}),
          signal: reqSignal,
        };
      };

      const executeSingleDispatch = async (
        rec: OrchestratorDispatchRecord,
        isSerialRetry = false,
        preacquiredLease?: PlacementLeaseGrant,
      ): Promise<void> => {
        let unconsumedPreacquiredLease = preacquiredLease;
        const ex = executorByKey.get(rec.agentKey)!;
        if (signal.aborted) {
          if (unconsumedPreacquiredLease) {
            await unconsumedPreacquiredLease.release("cancelled").catch(() => undefined);
            unconsumedPreacquiredLease = undefined;
          }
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

          // Pre-dispatch stale-queue fence: if this dispatch waited in a GPU batch / write-mutex / retry queue
          // while one of its planned premises, dependencies, or correlation domains changed, skip it
          // BEFORE loading the model or executing stale wave-plan instructions!
          if (config.epochFencing !== false && rec.startEpoch !== undefined && tm.getStateEpoch() > rec.startEpoch) {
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
          plannedDigestsByDispatch.set(rec.dispatchId, snap.digests);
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

          const settling = settlement?.wave === waveNum ? settlement : null;
          let promptText = settling
            ? settling.prompt(ex, [])
            : rec.independent
              ? buildIndependentPrompt({
                  executor: ex,
                  mode: rec.mode,
                  objective: requestNow(),
                  threadContext: input.threadContext,
                  instructions: rec.instructions,
                  submodules: describeSubmodules(txnRun),
                })
              : buildExecutorTaskPrompt({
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
            threadContext: input.threadContext,
            missionChecklist: view.missionChecklist,
            inCopies: worksInCopies(),
            submodules: describeSubmodules(txnRun),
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
              if (settling) {
                const folders = await deps.txnManager.layOutVersions!(txnRun, wtLease, settling.start?.candidate ?? null, settling.others);
                promptText = settling.prompt(ex, folders);
              }
              const maxWarm = config.warmMicroLoopMaxTurns ?? 2;
              if (maxWarm > 0 && rec.verifyArtifactId === null) {
                warmLeaseKey = `${input.runId}:${rec.dispatchId}`;
              }
            } else if (rec.mode === "workspace-write") {
              // It works in the project itself. Whatever cuts the run off from here on, its record tells so.
              waveRecord.changedProject = true;
              await checkpoint({ durable: true });
            }

            const inputMedia = referencedArtifacts.flatMap((a) => a.mediaMarkdown);
            const isVerifyDispatch = rec.verifyArtifactId !== null;
            // Fresh Verifier Invariant: never pass a warmLeaseKey on verify dispatches!
            const effectiveWarmKey = isVerifyDispatch ? null : warmLeaseKey;
            const effectiveTimeoutMs = dispatchTimeoutMs(rec, ex);
            const paths = wtLease && txnRun ? pathsOfCopy([deps.repoRoot ?? txnRun.repoRoot, txnRun.repoRoot], wtLease.worktreePath) : null;
            const executeTurn = async (
              turnPrompt: string,
              targetExecutor: CompiledExecutorSpec = ex,
              placement?: { leaseId: string; hostId: string; gpuIds: number[] },
            ): Promise<ExecutorRunResult> => {
              const result = await deps.runExecutor({
                runId: input.runId,
                wave: waveNum,
                dispatchId: rec.dispatchId,
                executor: targetExecutor,
                mode: rec.mode,
                workspaceAccess: tm.getWorkspaceAccess(),
                getWorkspaceAccess: () => tm.getWorkspaceAccess(),
                taskTitle: rec.taskTitle,
                prompt: paths ? paths.into(turnPrompt) : turnPrompt,
                rawInstructions: paths ? paths.into(rec.instructions) : rec.instructions,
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
                ...(placement ? { placement } : {}),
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
              if (!paths) return result;
              return {
                ...result,
                text: paths.outOf(result.text),
                ...(result.partialText !== undefined ? { partialText: paths.outOf(result.partialText) } : {}),
                ...(result.toolTrace ? { toolTrace: result.toolTrace.map((line) => paths.outOf(line)) } : {}),
              };
            };

            let effectiveExecutor: CompiledExecutorSpec = ex;
            let activePlacement: { leaseId: string; hostId: string; gpuIds: number[] } | undefined;
            let result!: ExecutorRunResult;
            let totalCallTokens = 0;
            let totalToolCalls = 0;

            if (deps.placementCoordinator) {
              const coordinator = deps.placementCoordinator;
              const dispatchVisionRequired = dispatchNeedsVision.get(rec.dispatchId) === true;
              const needsTools = rec.mode === "read-only" || rec.mode === "workspace-write";
              const hint = buildExecutorPlacementHint(ex, dispatchVisionRequired, ex.locality !== "cloud", needsTools);
              const maxPlacementAttempts = ex.locality === "cloud" ? 1 : 3;
              const excludeHostIds: string[] = [];
              const excludeAccountIds: (string | null)[] = [];
              let reroutingToAlternateHost = false;

              for (let attempt = 0; attempt < maxPlacementAttempts; attempt += 1) {
                if (dispatchSignal.aborted) {
                  result = { status: "cancelled", text: "", usage: null, toolCalls: 0, error: "Cancelled." };
                  break;
                }
                let placementLease: PlacementLeaseGrant;
                try {
                  if (attempt === 0 && unconsumedPreacquiredLease) {
                    placementLease = unconsumedPreacquiredLease;
                    unconsumedPreacquiredLease = undefined;
                  } else {
                    placementLease = await coordinator.acquireLease(
                      buildPlacementRequest(rec, startEpoch, dispatchSignal, excludeHostIds, excludeAccountIds),
                    );
                  }
                } catch (leaseErr) {
                  if (result) {
                    break;
                  }
                  result = {
                    status: dispatchSignal.aborted ? "cancelled" : "failed",
                    text: "",
                    usage: null,
                    toolCalls: 0,
                    error: leaseErr instanceof Error ? leaseErr.message : String(leaseErr),
                    ...(dispatchSignal.aborted ? {} : { failureKind: "host-down" as const }),
                  };
                  break;
                }

                if (
                  attempt > 0 &&
                  excludeHostIds.includes(placementLease.hostId) &&
                  excludeAccountIds.includes(placementLease.selected.accountId)
                ) {
                  await placementLease.release("cancelled").catch(() => undefined);
                  break;
                }

                let leaseOutcome: PlacementLeaseOutcome = "cancelled";
                let attemptErr: unknown = null;
                let attemptRes: ExecutorRunResult | null = null;
                try {
                  if (
                    dispatchSignal.aborted ||
                    (config.epochFencing !== false && tm.getStateEpoch() > startEpoch)
                  ) {
                    const staleAborted =
                      leaseAbort.signal.aborted ||
                      (config.epochFencing !== false && tm.getStateEpoch() > startEpoch);
                    if (staleAborted && !signal.aborted) {
                      rec.abortedStale = true;
                    }
                    leaseOutcome = "cancelled";
                    attemptRes = {
                      status: "cancelled",
                      text: "",
                      usage: null,
                      toolCalls: 0,
                      error: staleAborted
                        ? "Proactively aborted before launch after stale epoch change."
                        : "Cancelled.",
                    };
                  } else {
                    if (reroutingToAlternateHost) {
                      rec.retried = true;
                      reroutingToAlternateHost = false;
                    }
                    rec.hostId = placementLease.hostId;
                    rec.gpuIds = [...placementLease.gpuIds];
                    if (placementLease.placementReason) rec.placementReason = placementLease.placementReason;
                    if (placementLease.decisionOverheadMs !== undefined) {
                      rec.decisionOverheadMs = placementLease.decisionOverheadMs;
                    }
                    rec.providerId = placementLease.selected.providerId;
                    rec.accountId = placementLease.selected.accountId;
                    rec.modelId = placementLease.selected.modelId;
                    const selectedAccountId = placementLease.selected.accountId;
                    const matchedSpec = blueprint.executors.find(
                      (c) =>
                        c.providerId === placementLease.selected.providerId &&
                        c.accountId === selectedAccountId &&
                        c.modelId === placementLease.selected.modelId,
                    );
                    const inferredLocality: ModelLocality =
                      matchedSpec?.locality ??
                      (selectedAccountId === "api-mesh-local" || selectedAccountId === "api-calderon-local"
                        ? "local"
                        : selectedAccountId?.startsWith("api-mesh-")
                          ? "tailnet"
                          : placementLease.hostId.startsWith("cloud:")
                            ? "cloud"
                            : ex.locality);
                    effectiveExecutor = {
                      ...ex,
                      providerId: placementLease.selected.providerId,
                      accountId: selectedAccountId,
                      modelId: placementLease.selected.modelId,
                      locality: inferredLocality,
                    };
                    activePlacement = {
                      leaseId: placementLease.leaseId,
                      hostId: placementLease.hostId,
                      gpuIds: [...placementLease.gpuIds],
                    };
                    emitUpdate();

                    attemptRes = await executeTurn(promptText, effectiveExecutor, activePlacement);
                    leaseOutcome = classifyPlacementOutcome(attemptRes, null, dispatchSignal.aborted);
                  }
                } catch (err) {
                  attemptErr = err;
                  leaseOutcome = classifyPlacementOutcome(null, err, dispatchSignal.aborted);
                  attemptRes = {
                    status: dispatchSignal.aborted ? "cancelled" : "failed",
                    text: "",
                    usage: null,
                    toolCalls: 0,
                    error: err instanceof Error ? err.message : String(err),
                  };
                } finally {
                  await placementLease.release(leaseOutcome).catch(() => undefined);
                }

                result = attemptRes;
                totalCallTokens += result.usage?.totalTokens ?? 0;
                totalToolCalls += result.toolCalls;
                if (result.usage) {
                  rec.usage = rec.usage ? addUsage(rec.usage, result.usage) : result.usage;
                  view.usage = addUsage(view.usage, result.usage);
                  recordBudgetUsage(budgetLedger, {
                    usage: result.usage,
                    locality: effectiveExecutor.locality,
                    isLocalWeight: effectiveExecutor.profile.isLocalWeight,
                    family: effectiveExecutor.profile.family,
                  });
                }

                const canFailover =
                  (leaseOutcome === "host-down" || leaseOutcome === "busy") &&
                  !dispatchSignal.aborted &&
                  !isSerialRetry &&
                  attempt + 1 < maxPlacementAttempts &&
                  hint.allowCrossHostOverflow !== false;
                if (!canFailover) {
                  if (attemptErr && result.status !== "cancelled") {
                    throw attemptErr;
                  }
                  break;
                }
                if (!excludeHostIds.includes(placementLease.hostId)) excludeHostIds.push(placementLease.hostId);
                if (!excludeAccountIds.includes(placementLease.selected.accountId)) {
                  excludeAccountIds.push(placementLease.selected.accountId);
                }
                reroutingToAlternateHost = true;
                rec.activity = "Rerouting dispatch to alternate host";
                emitUpdate();
              }
            } else {
              result = await executeTurn(promptText);
              totalCallTokens = result.usage?.totalTokens ?? 0;
              totalToolCalls = result.toolCalls;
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
            }

            /** Another turn of this dispatch, with a lease of its own on a shared model server; null when it got none. */
            const followUpTurn = async (prompt: string): Promise<ExecutorRunResult | null> => {
              let microRes: ExecutorRunResult;
              if (deps.placementCoordinator) {
                let microLease: PlacementLeaseGrant;
                try {
                  const baseReq = buildPlacementRequest(rec, startEpoch, dispatchSignal);
                  const dispatchVisionRequired = dispatchNeedsVision.get(rec.dispatchId) === true;
                  const needsTools = rec.mode === "read-only" || rec.mode === "workspace-write";
                  const microReq: PlacementLeaseRequest = effectiveWarmKey
                    ? {
                        ...baseReq,
                        hint: buildExecutorPlacementHint(effectiveExecutor, dispatchVisionRequired, false, needsTools),
                        candidates: [
                          {
                            agentKey: effectiveExecutor.agentKey,
                            providerId: effectiveExecutor.providerId,
                            accountId: effectiveExecutor.accountId,
                            modelId: effectiveExecutor.modelId,
                            role: effectiveExecutor.role,
                            executionMode: effectiveExecutor.executionMode,
                            reasoningEffort: effectiveExecutor.reasoningEffort,
                          },
                        ],
                      }
                    : baseReq;
                  microLease = await deps.placementCoordinator.acquireLease(microReq);
                } catch (leaseErr) {
                  deps.log?.(
                    `orchestrator: no lease for a follow-up turn of ${rec.dispatchId}: ${leaseErr instanceof Error ? leaseErr.message : String(leaseErr)}`,
                  );
                  return null;
                }

                let microLeaseOutcome: PlacementLeaseOutcome = "cancelled";
                try {
                  if (dispatchSignal.aborted) {
                    microLeaseOutcome = "cancelled";
                    microRes = { status: "cancelled", text: "", usage: null, toolCalls: 0, error: "Cancelled." };
                  } else {
                    const microSelectedAccountId = microLease.selected.accountId;
                    const microMatchedSpec = blueprint.executors.find(
                      (c) =>
                        c.providerId === microLease.selected.providerId &&
                        c.accountId === microSelectedAccountId &&
                        c.modelId === microLease.selected.modelId,
                    );
                    const microInferredLocality: ModelLocality =
                      microMatchedSpec?.locality ??
                      (microSelectedAccountId === "api-mesh-local" || microSelectedAccountId === "api-calderon-local"
                        ? "local"
                        : microSelectedAccountId?.startsWith("api-mesh-")
                          ? "tailnet"
                          : microLease.hostId.startsWith("cloud:")
                            ? "cloud"
                            : effectiveExecutor.locality);
                    effectiveExecutor = {
                      ...effectiveExecutor,
                      providerId: microLease.selected.providerId,
                      accountId: microSelectedAccountId,
                      modelId: microLease.selected.modelId,
                      locality: microInferredLocality,
                    };
                    activePlacement = {
                      leaseId: microLease.leaseId,
                      hostId: microLease.hostId,
                      gpuIds: [...microLease.gpuIds],
                    };
                    rec.hostId = microLease.hostId;
                    rec.gpuIds = [...microLease.gpuIds];
                    if (microLease.placementReason) rec.placementReason = microLease.placementReason;
                    emitUpdate();

                    microRes = await executeTurn(prompt, effectiveExecutor, activePlacement);
                    microLeaseOutcome = classifyPlacementOutcome(microRes, null, dispatchSignal.aborted);
                  }
                } catch (microErr) {
                  microLeaseOutcome = classifyPlacementOutcome(null, microErr, dispatchSignal.aborted);
                  throw microErr;
                } finally {
                  await microLease.release(microLeaseOutcome).catch(() => undefined);
                }
              } else {
                microRes = await executeTurn(prompt, effectiveExecutor, activePlacement);
              }
              totalToolCalls += microRes.toolCalls;
              totalCallTokens += microRes.usage?.totalTokens ?? 0;
              if (microRes.usage) {
                rec.usage = rec.usage ? addUsage(rec.usage, microRes.usage) : microRes.usage;
                view.usage = addUsage(view.usage, microRes.usage);
                recordBudgetUsage(budgetLedger, {
                  usage: microRes.usage,
                  locality: effectiveExecutor.locality,
                  isLocalWeight: effectiveExecutor.profile.isLocalWeight,
                  family: effectiveExecutor.profile.family,
                });
              }
              return microRes;
            };

            // An answer given as a program is run, and what it returns is the answer.
            let computed: ComputedAnswer | null = null;
            const runProgram = canConverge() && rec.independent ? deps.runProgram : undefined;
            if (runProgram && result.status === "completed") {
              computed = await computeAnswer({
                reply: result.text,
                prompt: promptText,
                run: (code) => {
                  rec.activity = "Running its program";
                  emitUpdate();
                  return runProgram({ code, input: requestNow(), signal: dispatchSignal });
                },
                ask: async (prompt) => {
                  if (dispatchSignal.aborted || budgetLedger.exceeded) return null;
                  const again = await followUpTurn(prompt);
                  return again?.status === "completed" ? again.text : null;
                },
              });
              const failed = computed.failure ? `\n\n[Run on the request, this program failed: ${computed.failure}]` : "";
              result = { ...result, text: `${computed.text.trimEnd()}${failed}` };
            }

            let candidateBundle: CandidatePatchBundle | null = null;
            let harborOutcome: HarborVerificationSummary | null = null;
            let hostEscapeDetected = Boolean(result.hostEscapeDetected);
            // A check changes nothing: what it left in its copy goes away with it.
            const checksInCopy = wtLease !== null && rec.verifyArtifactId !== null;
            const mergedFilesModified = new Set<string>(checksInCopy ? [] : (result.filesModified ?? []));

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
            if (wtLease && txnRun && deps.txnManager && result.status === "completed" && !checksInCopy) {
              candidateBundle = await deps.txnManager.extractCandidatePatch(txnRun, wtLease, dispatchSignal);
              for (const f of candidateBundle.filesModified) {
                mergedFilesModified.add(f);
              }

              const harborEnabled = config.harborPolicy !== "off";
              if (harborEnabled && (!hostEscapeDetected || holdsChanges()) && candidateBundle.filesModified.length > 0 && !dispatchSignal.aborted) {
                rec.activity = "Verifying in E_strict Harbor";
                emitUpdate();
                harborOutcome = ofVersion(
                  await deps.txnManager.runHarborCheck({
                    run: txnRun,
                    candidate: candidateBundle,
                    stage: "E_strict",
                    command: config.harborTestCommand,
                    signal: dispatchSignal,
                  }),
                );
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
                  (holdsChanges() ? (await judgeVersion(candidateBundle, harborOutcome, dispatchSignal)).broke : !hostEscapeDetected) &&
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
                    objectiveScore: harborOutcome.objectiveScore ?? null,
                  });

                  for (let mTurn = 1; mTurn <= maxWarmTurns && lyap.continueRepair; mTurn += 1) {
                    if (dispatchSignal.aborted || budgetLedger.exceeded) break;
                    rec.warmTurnIndex = mTurn;
                    rec.activity = `Warm micro-loop repair (${mTurn}/${maxWarmTurns})`;
                    emitUpdate();
                    const repairPrompt = [
                      holdsChanges()
                        ? `The project's own tests fail with your changes (exit code ${harborOutcome.exitCode ?? "unknown"}).`
                        : `E_strict Harbor verification failed (exit code ${harborOutcome.exitCode ?? "unknown"}).`,
                      holdsChanges()
                        ? `These tests passed before your changes. If your change broke something, fix it. If the request itself changes what a test expects, update that test and say so. Then give your complete final report again.`
                        : `Fix ONLY the production code in your isolated worktree without modifying, skipping, or weakening baseline tests.`,
                      harborOutcome.outputExcerpt ? `\nHarbor output:\n\`\`\`\n${harborOutcome.outputExcerpt.slice(-2400)}\n\`\`\`` : "",
                    ].join("\n");
                    const microRes = await followUpTurn(repairPrompt);
                    if (!microRes) break;
                    if (microRes.status !== "completed" || !microRes.text.trim()) {
                      break;
                    }
                    result = microRes;
                    if (beforeHostSnap) {
                      const hc = await deps.txnManager.verifyHostIntegrity(txnRun.repoRoot, beforeHostSnap);
                      if (!hc.intact) {
                        hostEscapeDetected = true;
                        runHostEscapeDetected = true;
                        if (!holdsChanges()) break;
                      }
                    }
                    candidateBundle = await deps.txnManager.extractCandidatePatch(txnRun, wtLease, dispatchSignal);
                    for (const f of candidateBundle.filesModified) mergedFilesModified.add(f);

                    rec.activity = `Re-verifying in E_strict Harbor (${mTurn}/${maxWarmTurns})`;
                    emitUpdate();
                    harborOutcome = ofVersion(
                      await deps.txnManager.runHarborCheck({
                        run: txnRun,
                        candidate: candidateBundle,
                        stage: "E_strict",
                        command: config.harborTestCommand,
                        signal: dispatchSignal,
                      }),
                    );
                    view.harborSummary = harborOutcome;
                    if (harborOutcome.hostEscapeDetected) {
                      hostEscapeDetected = true;
                      runHostEscapeDetected = true;
                      if (!holdsChanges()) break;
                    }
                    if (harborOutcome.status === "passed" || harborOutcome.status === "tampered") {
                      break;
                    }
                    if (holdsChanges() && !(await judgeVersion(candidateBundle, harborOutcome, dispatchSignal)).broke) {
                      break;
                    }
                    lyap = lyapunov.observe({
                      iteration: mTurn,
                      failingChecks: failingCountOf(harborOutcome),
                      exitCodeNonZero: harborOutcome.exitCode ? 1 : 0,
                      unresolvedContradictions: 0,
                      diffHash: candidateBundle.diffHash,
                      objectiveScore: harborOutcome.objectiveScore ?? null,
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

            if (wtLease && txnRun && deps.txnManager && holdsChanges() && result.status !== "completed" && !signal.aborted) {
              // Cut off at its time limit or by an error, an agent may have done most of the work all the same.
              candidateBundle = await deps.txnManager.extractCandidatePatch(txnRun, wtLease, signal).catch(() => candidateBundle);
            }

            activeLeases.delete(rec.dispatchId);
            drainPendingChanges();

            const t1 = deps.now();
            rec.endedAt = isoAt(t1);
            rec.durationMs = (isSerialRetry && rec.durationMs ? rec.durationMs : 0) + Math.max(0, t1 - t0);
            const prevToolCalls = isSerialRetry ? rec.toolCalls : 0;
            rec.toolCalls = result.status === "completed" ? totalToolCalls : Math.max(prevToolCalls, totalToolCalls);
            const callTokens = totalCallTokens;
            // The captured patch says exactly what changed; what a provider reports may name the copy's own folder.
            const authoritativeFilesModified = candidateBundle ? [...candidateBundle.filesModified] : [...mergedFilesModified];

            if ((leaseAbort.signal.aborted || rec.abortedStale) && !signal.aborted) {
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
              const heldChecks =
                candidateBundle && holdsChanges() ? await judgeVersion(candidateBundle, harborOutcome, dispatchSignal) : null;
              if (heldChecks && !heldChecks.broke && harborOutcome?.status === "tampered") {
                // Tests that cannot be counted are not tests that were tampered with.
                harborOutcome = { ...harborOutcome, status: "skipped", outputExcerpt: "The test command succeeded, but no tests were counted." };
                view.harborSummary = harborOutcome;
              }
              if (candidateBundle && !heldChecks && txnRun && deps.txnManager && candidateBundle.filesModified.length > 0) {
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
                classifyProviderIsolationProfile(effectiveExecutor.providerId, {
                  bwrapAvailable: deps.txnManager?.isBwrapAvailable() ?? false,
                }).tier;
              const changedByCheck = checksInCopy ? filesWithin(wtLease!.worktreePath, result.filesModified ?? []) : [];
              const notice =
                promotionNote ??
                (changedByCheck.length > 0
                  ? `This check changed files in its own copy only. The project does not have these changes: ${changedByCheck.join(", ")}`
                  : null);
              const rawArtifactText = notice ? `${result.text.trimEnd()}\n\n### Transactional Refinery Notice\n- ${notice}` : result.text;

              const artifact = buildBlackboardArtifact({
                artifactId,
                wave: waveNum,
                dispatchId: rec.dispatchId,
                executor: effectiveExecutor,
                mode: rec.mode,
                taskTitle: rec.taskTitle,
                rawText: rawArtifactText,
                verifyArtifactId: rec.verifyArtifactId,
                extraMediaMarkdown: result.mediaMarkdown,
                extraFilesModified: authoritativeFilesModified,
                extraFilesRead: result.filesRead,
                toolTrace: result.toolTrace,
                explicitDecisionDigest: result.decisionDigest ?? null,
                certainty: result.certainty ?? null,
                perspective: rec.perspective ?? null,
                harbor: harborOutcome,
                taintTags: combinedTaintTags,
                isolationTier: effectiveIsolationTier,
                hostEscapeDetected,
                createdAt: rec.endedAt,
              });
              // What the copy shows is certain; what the report says of its files is not.
              if (candidateBundle || checksInCopy) artifact.filesModified = authoritativeFilesModified;
              if (computed?.program !== undefined) {
                artifact.program = computed.program;
                if (computed.notes.length > 0 || checksItself(computed.program)) artifact.programNotes = computed.notes;
              }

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
                  ex: effectiveExecutor,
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
                  const targetDispatch = view.waves
                    .flatMap((w) => w.dispatches)
                    .find((d) => d.artifactId === targetArt.artifactId);
                  recordCalibrationOutcome({
                    ex: targetEx,
                    mode: targetArt.mode,
                    passed: artifact.verdict === "verified",
                    confidence: targetArt.confidence,
                    certainty: targetArt.certainty,
                    tokens: targetDispatch?.usage?.totalTokens ?? 0,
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
                ownCopy: holdsChanges(),
                timestamp: rec.endedAt,
              });
              if (autoEvents.length > 0 || (artifact.filesModified.length > 0 && !holdsChanges())) {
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
              const checkedAgentKey = view.blackboard.find((a) => a.artifactId === artifact.verifiedArtifactId)?.agentKey;
              if (
                artifact.criterionResults &&
                view.missionChecklist &&
                checkedAgentKey !== undefined &&
                isIndependentVerification({
                  verifierAgentKey: artifact.agentKey,
                  targetAgentKey: checkedAgentKey,
                  executors: blueprint.executors,
                  allowSingleExecutorSelfAudit: false,
                  unavailableAgentKeys: currentUnavailableAgentKeys,
                })
              ) {
                view.missionChecklist = enterCriterionChecks(view.missionChecklist, artifact.criterionResults, artifact.wave);
              }
              if (candidateBundle && heldChecks && txnRun && deps.txnManager?.changedFiles) {
                heldVersions.set(artifactId, {
                  artifact,
                  candidate: candidateBundle,
                  files: await deps.txnManager.changedFiles(txnRun, candidateBundle),
                  checks: heldChecks,
                });
                deps.onEvent?.("version_held", {
                  artifactId,
                  agentKey: rec.agentKey,
                  modelId: effectiveExecutor.modelId,
                  tree: candidateBundle.candidateTree,
                  files: candidateBundle.filesModified,
                  checks: heldChecks.note,
                });
              } else if (eligibleForWavePromotion && candidateBundle) {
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
              // Versions that are held back do not touch the project, so what changed there blocks none of them.
              rec.activity = hostEscapeDetected && !holdsChanges()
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
              const begun = candidateBundle !== null && holdsChanges() && candidateBundle.filesModified.length > 0 ? candidateBundle : null;
              if (rec.status !== "cancelled" && (begun || partialBody.length >= 40 || (result.toolCalls > 0 && trace.length > 0))) {
                const existing = partialSalvageCandidates.get(rec.dispatchId);
                const richerThanExisting =
                  !existing ||
                  (begun !== null && !existing.candidate) ||
                  partialBody.length > existing.text.length ||
                  trace.length > existing.toolTrace.length;
                if (richerThanExisting) {
                  partialSalvageCandidates.set(rec.dispatchId, {
                    text: partialBody,
                    toolTrace: trace,
                    filesModified: authoritativeFilesModified,
                    filesRead: result.filesRead,
                    mediaMarkdown: result.mediaMarkdown,
                    ...(begun ? { candidate: begun } : existing?.candidate ? { candidate: existing.candidate } : {}),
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
              endedServers.push(...(await deps.txnManager.releaseWorktree(wtLease).catch(() => [])));
            }
          }
          // What it did in the project itself is done, so its report does not wait for the wave to end.
          if (rec.mode === "workspace-write" && !useIsolatedWorktree && rec.artifactId) await checkpoint({ durable: true });
          else emitUpdate();
        };

        const runSerializedInPlace = rec.mode === "workspace-write" && (!txnRun || txnRun.txnMode === "degraded-in-place");
        try {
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
        } finally {
          if (unconsumedPreacquiredLease) {
            await unconsumedPreacquiredLease.release("cancelled").catch(() => undefined);
            unconsumedPreacquiredLease = undefined;
          }
        }
      };

      // Schedule wave dispatches via a deadlock-free intra-wave DAG + lease/VRAM ready-queue scheduler:
      // - Eliminates wave-barrier head-of-line stalls (dependsOnDispatchIndices, non-blocking tryAcquireLease,
      //   dynamic VRAM pack release under localBatchingActive, and inline non-blocking transient retry).
      // - Preserves per-group slot caps, per-group vision serialization, per-group retry serialization,
      //   ATMS pre-dispatch stale-queue fencing, epoch fencing, Harbor isolation, and Lead bypasses.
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

      const groupPackInputByKey = new Map<string, LocalGpuPackGroupInput>();
      for (const ex of blueprint.executors) {
        if (!ex.gpuGroupKey || !ex.profile.isLocalWeight || groupPackInputByKey.has(ex.gpuGroupKey)) continue;
        const groupSpecs = blueprint.executors.filter(
          (e) => e.gpuGroupKey === ex.gpuGroupKey && e.profile.isLocalWeight,
        );
        const cohostGrp = blueprint.gpuSchedule.cohostGroups.find((g) =>
          g.agentKeys.some((k) => groupSpecs.some((e) => e.agentKey === k)),
        );
        const estimatedVramMiB =
          cohostGrp?.estimatedVramMiB ??
          Math.max(...groupSpecs.map((e) => e.profile.estimatedVramMiB ?? (e.executionMode === "visual" ? 18_000 : 12_000)));
        groupPackInputByKey.set(ex.gpuGroupKey, {
          groupId: cohostGrp?.groupId ?? ex.gpuGroupKey,
          groupKey: ex.gpuGroupKey,
          estimatedVramMiB,
          isSplittable: groupSpecs.every((e) => e.executionMode !== "visual" && e.profile.supportsTools),
        });
      }

      const localHardwareSummary =
        blueprint.gpuSchedule.gpuCount > 0 && blueprint.gpuSchedule.totalGpuVramMiB > 0
          ? {
              gpuCount: blueprint.gpuSchedule.gpuCount,
              totalGpuVramMiB: blueprint.gpuSchedule.totalGpuVramMiB,
              gpus: [],
            }
          : null;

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

      const dispatchById = new Map<string, OrchestratorDispatchRecord>();
      for (const rec of waveRecord.dispatches) {
        dispatchById.set(rec.dispatchId, rec);
      }

      const pendingDeps = new Map<string, Set<string>>();
      const dependentsById = new Map<string, string[]>();
      const readyQueue: OrchestratorDispatchRecord[] = [];
      for (const rec of waveRecord.dispatches) {
        const validDepIds = (rec.dependsOnDispatchIds ?? []).filter((id) => dispatchById.has(id));
        if (validDepIds.length > 0) {
          pendingDeps.set(rec.dispatchId, new Set(validDepIds));
          for (const depId of validDepIds) {
            const list = dependentsById.get(depId) ?? [];
            list.push(rec.dispatchId);
            dependentsById.set(depId, list);
          }
        } else {
          readyQueue.push(rec);
        }
      }

      const hydrateReadyDispatch = (rec: OrchestratorDispatchRecord): void => {
        const depIds = rec.dependsOnDispatchIds ?? [];
        if (depIds.length === 0) return;
        let addedArtifact = false;
        for (const depDispatchId of depIds) {
          const upRec = dispatchById.get(depDispatchId);
          if (upRec?.artifactId && !rec.dependsOnArtifacts.includes(upRec.artifactId)) {
            rec.dependsOnArtifacts.push(upRec.artifactId);
            addedArtifact = true;
          }
        }
        if (addedArtifact) {
          const ex = executorByKey.get(rec.agentKey)!;
          const currentMode = clampModeToAccess(rec.mode, tm.getWorkspaceAccess());
          const isolatedWorktree = Boolean(
            currentMode === "workspace-write" &&
              txnRun &&
              txnRun.txnMode !== "degraded-in-place" &&
              deps.txnManager,
          );
          rec.actionFingerprint = computeActionFingerprint({
            taskTitle: rec.taskTitle,
            mode: currentMode,
            premiseSnapshot: rec.premiseSnapshot ?? {},
            agentKey: ex.agentKey,
            perspective: rec.perspective ?? null,
            dependsOnArtifacts: rec.dependsOnArtifacts,
            verifyArtifactId: rec.verifyArtifactId,
            hedgeForArtifactId: rec.hedgeForArtifactId ?? null,
            supersedesArtifactId: rec.supersedesArtifactId ?? null,
            isolatedWorktree,
          });
          computeDispatchNeedsVision(rec);
        }
      };

      const cascadeCancelDependents = (failedRec: OrchestratorDispatchRecord): void => {
        const queue: OrchestratorDispatchRecord[] = [failedRec];
        const nowIsoStr = isoAt(deps.now());
        let changed = false;
        while (queue.length > 0) {
          const src = queue.shift()!;
          const children = dependentsById.get(src.dispatchId) ?? [];
          for (const childId of children) {
            pendingDeps.delete(childId);
            const childRec = dispatchById.get(childId);
            if (!childRec || childRec.status !== "queued") continue;
            const staleUpstream = Boolean(src.abortedStale || src.staleRejected);
            childRec.status = "cancelled";
            childRec.activity = staleUpstream ? "Skipped stale (upstream cancelled)" : "Skipped (upstream dependency failed)";
            childRec.error = `Skipped because upstream dispatch ${src.dispatchId} (${src.taskTitle}) did not complete (${src.error ?? src.status}).`;
            childRec.endedAt = nowIsoStr;
            if (staleUpstream) childRec.abortedStale = true;
            changed = true;
            queue.push(childRec);
          }
        }
        if (changed) emitUpdate();
      };

      const activeLocalUsage = new Map<
        string,
        { activeCount: number; activeVisionCount: number; hasRetryInFlight: boolean }
      >();
      const activeHostLocalKeys = new Set<string>();
      const pendingRetryIds = new Set<string>();
      const inFlightPromises = new Map<string, Promise<void>>();

      const canAdmitNonCoordinator = (
        rec: OrchestratorDispatchRecord,
        isRetry: boolean,
      ): { ok: true } | { ok: false; waitSlot: boolean } => {
        const ex = executorByKey.get(rec.agentKey)!;
        if (!ex.gpuGroupKey) return { ok: true };
        const groupKey = ex.gpuGroupKey;
        const usage = activeLocalUsage.get(groupKey) ?? {
          activeCount: 0,
          activeVisionCount: 0,
          hasRetryInFlight: false,
        };
        const groupCap = groupCapByKey.get(groupKey) ?? config.maxParallel;
        const needsVision = dispatchNeedsVision.get(rec.dispatchId) === true;
        if (usage.activeCount >= groupCap) {
          return { ok: false, waitSlot: true };
        }
        if (needsVision && usage.activeVisionCount > 0) {
          return { ok: false, waitSlot: true };
        }
        if (isRetry && usage.hasRetryInFlight) {
          return { ok: false, waitSlot: true };
        }
        if (ex.profile.isLocalWeight && blueprint.gpuSchedule.localBatchingActive) {
          if (!activeHostLocalKeys.has(groupKey) && activeHostLocalKeys.size > 0) {
            if (!blueprint.gpuSchedule.cohostPacks || blueprint.gpuSchedule.cohostPacks.length === 0) {
              return { ok: false, waitSlot: true };
            }
            const activeInputs = [...activeHostLocalKeys]
              .map((k) => groupPackInputByKey.get(k))
              .filter((x): x is LocalGpuPackGroupInput => Boolean(x));
            const candidateInput = groupPackInputByKey.get(groupKey);
            if (candidateInput) {
              const packs = planLocalGpuCohostPacks([...activeInputs, candidateInput], localHardwareSummary);
              if (packs.length > 1) {
                return { ok: false, waitSlot: true };
              }
            } else {
              return { ok: false, waitSlot: true };
            }
          }
        }
        return { ok: true };
      };

      const onDispatchSettled = (rec: OrchestratorDispatchRecord): void => {
        // An agent that ran out of time with work in its copy would only do the same again: that work is gone on from.
        const hasBegun = rec.status === "timed_out" && partialSalvageCandidates.get(rec.dispatchId)?.candidate !== undefined;
        const shouldRetryInline =
          !signal.aborted &&
          !hasBegun &&
          (rec.status === "failed" || rec.status === "timed_out") &&
          !rec.retried &&
          !rec.abortedStale &&
          !rec.staleRejected &&
          !rec.duplicateRejected &&
          isRetryableTransientError(rec.error);
        if (shouldRetryInline) {
          rec.retried = true;
          rec.status = "queued";
          rec.activity = "Retrying (transient recovery)";
          pendingRetryIds.add(rec.dispatchId);
          readyQueue.push(rec);
          deps.log?.(
            `orchestrator: wave ${waveNum} dispatch ${rec.dispatchId} (${rec.callsign}) failed transiently; re-queued inline for recovery.`,
          );
          emitUpdate();
          return;
        }

        const succeeded = rec.status === "completed" && rec.artifactId !== null;
        if (succeeded) {
          let wokeChild = false;
          for (const childId of dependentsById.get(rec.dispatchId) ?? []) {
            const depsSet = pendingDeps.get(childId);
            if (!depsSet) continue;
            depsSet.delete(rec.dispatchId);
            if (depsSet.size === 0) {
              pendingDeps.delete(childId);
              const childRec = dispatchById.get(childId);
              if (childRec && childRec.status === "queued") {
                hydrateReadyDispatch(childRec);
                childRec.activity = "Queued";
                readyQueue.push(childRec);
                wokeChild = true;
              }
            }
          }
          if (wokeChild) emitUpdate();
        } else {
          cascadeCancelDependents(rec);
        }
      };

      const launchDispatch = (
        rec: OrchestratorDispatchRecord,
        isRetry: boolean,
        preacquiredLease?: PlacementLeaseGrant,
      ): void => {
        const ex = executorByKey.get(rec.agentKey)!;
        const needsVision = dispatchNeedsVision.get(rec.dispatchId) === true;
        const trackLocalSlot = !deps.placementCoordinator && ex.gpuGroupKey !== null;
        const groupKey = ex.gpuGroupKey;
        if (trackLocalSlot && groupKey) {
          const cur = activeLocalUsage.get(groupKey) ?? {
            activeCount: 0,
            activeVisionCount: 0,
            hasRetryInFlight: false,
          };
          cur.activeCount += 1;
          if (needsVision) cur.activeVisionCount += 1;
          if (isRetry) cur.hasRetryInFlight = true;
          activeLocalUsage.set(groupKey, cur);
          if (ex.profile.isLocalWeight) {
            activeHostLocalKeys.add(groupKey);
          }
        }

        const promise = (async () => {
          try {
            await executeSingleDispatch(rec, isRetry, preacquiredLease);
          } finally {
            if (trackLocalSlot && groupKey) {
              const cur = activeLocalUsage.get(groupKey);
              if (cur) {
                cur.activeCount = Math.max(0, cur.activeCount - 1);
                if (needsVision) cur.activeVisionCount = Math.max(0, cur.activeVisionCount - 1);
                if (isRetry) cur.hasRetryInFlight = false;
                if (cur.activeCount === 0) {
                  activeLocalUsage.delete(groupKey);
                  activeHostLocalKeys.delete(groupKey);
                }
              }
            }
            inFlightPromises.delete(rec.dispatchId);
            onDispatchSettled(rec);
          }
        })();
        inFlightPromises.set(rec.dispatchId, promise);
      };

      const waitForAbortOrNextCompletion = async (): Promise<void> => {
        if (inFlightPromises.size === 0) return;
        const raceList = [...inFlightPromises.values()];
        if (signal.aborted) {
          await Promise.allSettled(raceList);
          return;
        }
        await new Promise<void>((resolve) => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            signal.removeEventListener("abort", done);
            resolve();
          };
          signal.addEventListener("abort", done, { once: true });
          void Promise.race(raceList).then(done, done);
        });
      };

      while (readyQueue.length > 0 || inFlightPromises.size > 0) {
        if (signal.aborted) {
          const waitingRecs = [
            ...readyQueue,
            ...[...pendingDeps.keys()].map((id) => dispatchById.get(id)).filter((r): r is OrchestratorDispatchRecord => Boolean(r)),
          ];
          readyQueue.length = 0;
          pendingDeps.clear();
          markQueuedCancelled(waitingRecs);
          if (inFlightPromises.size > 0) {
            await Promise.allSettled(inFlightPromises.values());
          }
          break;
        }

        if (readyQueue.length > 0 && inFlightPromises.size < config.maxParallel) {
          const snapshot = readyQueue.splice(0, readyQueue.length);
          const deferred: OrchestratorDispatchRecord[] = [];
          let markedWaiting = false;

          for (let i = 0; i < snapshot.length; i += 1) {
            const rec = snapshot[i]!;
            if (inFlightPromises.size >= config.maxParallel) {
              deferred.push(rec, ...snapshot.slice(i + 1));
              break;
            }
            if (rec.status !== "queued") continue;
            const isRetry = pendingRetryIds.has(rec.dispatchId);
            const ex = executorByKey.get(rec.agentKey)!;

            if (!deps.placementCoordinator) {
              const adm = canAdmitNonCoordinator(rec, isRetry);
              if (!adm.ok) {
                if (adm.waitSlot && rec.activity !== "Waiting for local GPU slot") {
                  rec.activity = "Waiting for local GPU slot";
                  markedWaiting = true;
                }
                deferred.push(rec);
                continue;
              }
              pendingRetryIds.delete(rec.dispatchId);
              launchDispatch(rec, isRetry);
            } else {
              const coordinator = deps.placementCoordinator;
              drainPendingChanges();
              const alreadyStale =
                config.epochFencing !== false &&
                rec.startEpoch !== undefined &&
                tm.getStateEpoch() > rec.startEpoch;
              const runSerializedInPlace =
                rec.mode === "workspace-write" && (!txnRun || txnRun.txnMode === "degraded-in-place");
              const remainingReadyCount = snapshot.length - i + deferred.length;
              const useTryProbe =
                typeof coordinator.tryAcquireLease === "function" &&
                ex.locality !== "cloud" &&
                !runSerializedInPlace &&
                !alreadyStale &&
                (remainingReadyCount > 1 || inFlightPromises.size > 0);

              if (!useTryProbe) {
                pendingRetryIds.delete(rec.dispatchId);
                launchDispatch(rec, isRetry);
              } else {
                let grant: PlacementLeaseGrant | null = null;
                let probeThrew = false;
                try {
                  grant = await coordinator.tryAcquireLease!(
                    buildPlacementRequest(rec, tm.getStateEpoch(), signal),
                  );
                } catch {
                  probeThrew = true;
                }
                if (probeThrew) {
                  // Delegate error handling to executeSingleDispatch (acquireLease failure -> fail-fast + cascade).
                  pendingRetryIds.delete(rec.dispatchId);
                  launchDispatch(rec, isRetry);
                } else if (grant !== null) {
                  pendingRetryIds.delete(rec.dispatchId);
                  launchDispatch(rec, isRetry, grant);
                } else {
                  if (rec.activity !== "Waiting for local GPU slot") {
                    rec.activity = "Waiting for local GPU slot";
                    markedWaiting = true;
                  }
                  deferred.push(rec);
                }
              }
            }
          }

          if (markedWaiting) {
            emitUpdate();
          }
          if (deferred.length > 0) {
            readyQueue.push(...deferred);
          }

          // Zero-busy-spin fallback: if nothing is currently running and all ready dispatches are waiting
          // on external GPU contention via tryAcquireLease, block on the head dispatch with acquireLease().
          if (inFlightPromises.size === 0 && readyQueue.length > 0 && !signal.aborted) {
            const head = readyQueue.shift()!;
            const headIsRetry = pendingRetryIds.delete(head.dispatchId);
            launchDispatch(head, headIsRetry);
          }
        }

        if (inFlightPromises.size > 0) {
          await waitForAbortOrNextCompletion();
        }
      }

      if (pendingDeps.size > 0) {
        const orphaned = [...pendingDeps.keys()]
          .map((id) => dispatchById.get(id))
          .filter((r): r is OrchestratorDispatchRecord => Boolean(r));
        pendingDeps.clear();
        markQueuedCancelled(orphaned);
      }

      let applied = false;
      // Wave-end atomic batch promotion: now that every parallel worktree and Harbor run in this wave has finished,
      // check pairwise merge compatibility, promote compatible candidates to M, and refresh txnRun's base snapshot
      // so subsequent waves see promoted edits while preserving the immutable Wave-0 baseline Vault!
      if (pendingWavePromotions.length > 0 && txnRun && deps.txnManager && !signal.aborted) {
        await promoteMutex.run(signal, async () => {
          if (!txnRun || !deps.txnManager) return;
          const stripBaselineTests = config.harborPolicy !== "off";
          const sayLeftOutTests = ({ artifact, candidate }: (typeof pendingWavePromotions)[number]): void => {
            if (!stripBaselineTests || candidate.touchedBaselineTests.length === 0) return;
            artifact.content = `${artifact.content.trimEnd()}\n\n### Transactional Refinery Notice\n- Changes to existing tests were not applied to the project: ${candidate.touchedBaselineTests.join(", ")}`;
          };
          const rankedPromotions = [...pendingWavePromotions].sort((a, b) =>
            compareHarborCandidates(a.artifact, b.artifact),
          );
          const acceptedEntries: typeof pendingWavePromotions = [];
          const acceptedCandidates: CandidatePatchBundle[] = [];

          for (const entry of rankedPromotions) {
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

          const bestAccepted = selectBestHarborCandidate(acceptedEntries.map((e) => e.artifact));
          if (bestAccepted?.harbor) {
            view.harborSummary = bestAccepted.harbor;
          }

          let anyPromoted = false;
          // Saved before the changes become final: the run's record and the project agree, whatever cuts the run off.
          const whenApplied = async (): Promise<void> => {
            waveRecord.changedProject = true;
            await checkpoint({ durable: true });
          };
          if (acceptedEntries.length === 1) {
            const only = acceptedEntries[0]!;
            const promo = await deps.txnManager.promoteCandidate(txnRun, only.candidate, { stripBaselineTests, whenApplied });
            if (promo.promoted) {
              sayLeftOutTests(only);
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
              const batchPromo = await deps.txnManager.promoteBatch(txnRun, acceptedCandidates, { stripBaselineTests, whenApplied });
              if (batchPromo.promoted) {
                anyPromoted = batchPromo.filesPromoted.length > 0;
                for (const entry of acceptedEntries) {
                  sayLeftOutTests(entry);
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
                const promo = await deps.txnManager.promoteCandidate(txnRun, entry.candidate, { stripBaselineTests, whenApplied });
                if (promo.promoted) {
                  sayLeftOutTests(entry);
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

          if (!anyPromoted) delete waveRecord.changedProject;
          else if (!waveRecord.changedProject) await whenApplied();
          applied = anyPromoted;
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
          const cleanedTrace = salvage.toolTrace
            .map((t) => sanitizeToolTraceLocator(t)?.snippet ?? null)
            .filter((t): t is string => Boolean(t));
          if (cleanedTrace.length > 0) {
            sections.push(``, `### Completed Tool Trace`, ...cleanedTrace.map((t) => `- ${t}`));
          }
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
          ownCopy: holdsChanges(),
        });
        if (autoEvents.length > 0 || (artifact.filesModified.length > 0 && !holdsChanges())) {
          recentlyChangedArtifactIds.add(artifactId);
        }
        view.blackboard.push(artifact);
        if (salvage.candidate && txnRun && deps.txnManager?.changedFiles) {
          heldVersions.set(artifactId, {
            artifact,
            candidate: salvage.candidate,
            files: await deps.txnManager.changedFiles(txnRun, salvage.candidate),
            checks: { note: "its author was cut off before it was finished", broke: false },
          });
        }
        rec.artifactId = artifactId;
        rec.preview = artifact.summary;
      }

      waveRecord.endedAt = isoAt(deps.now());
      for (const art of view.blackboard) {
        if (art.wave === waveNum && isArtifactActive(art)) {
          for (const s of art.evidenceSources ?? []) {
            seenStoppingSourceLocators.add(`${s.kind}:${s.locator.toLowerCase()}`);
          }
          for (const c of art.atomicClaims ?? []) {
            lastClaimPolarityByKey.set(c.statement.toLowerCase().slice(0, 60), c.polarity);
          }
        }
      }
      // Along with the wave's changes goes what was said about them, such as which edits to tests were left out.
      await checkpoint({ durable: applied });

      // Never advance into Wave 2 planning on a completely empty Blackboard when Wave 1 yielded zero artifacts
      // (unless Wave 1 was aborted mid-flight by a live state change, in which case Wave 2 recovers under the new epoch!).
      const hadMidFlightStaleAbort = waveRecord.dispatches.some((d) => d.abortedStale || d.staleRejected);
      if (waveNum === firstWave && view.blackboard.length === 0 && !hadMidFlightStaleAbort) {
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
        view.failure = stoppedByUser();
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
        waveNum <= maxWaves &&
        synthCycle < 2 &&
        (holdsChanges()
          ? newsFor(workSoFar()).length > 0 && !appliedArtifact()
          : tm.getDirtyPrimaryArtifacts().length > 0 || tm.getUncoveredRequirements().length > 0)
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
      await refreshClaimJudgment();
      const synthClaimPool = poolClaims();
      view.claimPool = synthClaimPool;

      const canBypassPeerHandoff = ((): boolean => {
        if (tm.getRegime() !== "peer-handoff" || activePrimaryArtifacts.length < 1 || !tm.certifyCompletionValidity().valid) {
          return false;
        }
        const authoritative = activePrimaryArtifacts[activePrimaryArtifacts.length - 1]!;
        // A report that a check had to correct is not the answer as it stands.
        if (tm.getActiveArtifacts().some((a) => a.verifiedArtifactId === authoritative.artifactId && correctsReport(a))) return false;
        const bypassCoherence = evaluateSynthesisCoherence({
          synthesisText: authoritative.content.trim(),
          claimPool: synthClaimPool,
          blackboard: activePrimaryArtifacts,
          blueprint,
        });
        if (bypassCoherence.fragmentationRiskScore >= 0.45 || bypassCoherence.unresolvedFaultLinesCount > 0) {
          return false;
        }
        const stage1Arts = activePrimaryArtifacts.slice(0, -1);
        const lowerAuth = authoritative.content.toLowerCase();
        const hasSubstantiveDroppedStage1Unshared = stage1Arts.some((s1) => {
          const isSubstantive =
            s1.extractionMethod === "json-block" ||
            hasSubstantiveHeadingClaim(s1) ||
            (s1.atomicClaims?.length ?? 0) >= 2 ||
            s1.content.length >= 200 ||
            (s1.evidenceSources ?? []).some(
              (src) => src.kind === "data-token" || (src.kind === "file" && /:\d+/.test(src.locator)),
            );
          if (!isSubstantive) return false;
          const stage1Unshared = synthClaimPool.unsharedEvidence.filter(
            (u) => u.artifactId === s1.artifactId && u.corroborationStatus !== "falsified",
          );
          return stage1Unshared.some((u) => !isTokenRecalledInText(u.summary, u.sourceLocators, lowerAuth));
        });
        return !hasSubstantiveDroppedStage1Unshared;
      })();

      const canBypassLeadSynthesis =
        !synthPartialReason &&
        ((tm.getRegime() === "direct-single" && activePrimaryArtifacts.length >= 1) || canBypassPeerHandoff);

      const synthStartEpoch = tm.getStateEpoch();
      finalSynthesis = null;
      delete view.agreeingAgents;
      delete view.settledBy;
      const agreed = agreedResult();
      concluded = canSettle() ? await concludeVersions() : null;
      if (agreed) {
        deps.log?.(`orchestrator: ${agreed.agents} agents reached the same result separately; that is the answer.`);
        view.agreeingAgents = agreed.agents;
        view.settledBy = "agreement";
        delete view.finalAnswerAuthor;
        finalSynthesis = agreed.text;
        view.synthesisCoherence = evaluateSynthesisCoherence({
          synthesisText: finalSynthesis,
          claimPool: poolClaims(),
          blackboard: activePrimaryArtifacts,
          blueprint,
        });
      } else if (concluded) {
        finalSynthesis = concluded.text;
        if (concluded.author) view.finalAnswerAuthor = concluded.author;
        else delete view.finalAnswerAuthor;
        if (concluded.partial && !partialReason) partialReason = concluded.partial;
        if (concluded.settledBy) view.settledBy = concluded.settledBy;
        view.synthesisCoherence = evaluateSynthesisCoherence({
          synthesisText: finalSynthesis,
          claimPool: poolClaims(),
          blackboard: activePrimaryArtifacts,
          blueprint,
        });
      } else if (canBypassLeadSynthesis) {
        const authoritative = activePrimaryArtifacts[activePrimaryArtifacts.length - 1]!;
        finalSynthesis = authoritative.content.trim();
        view.synthesisCoherence = evaluateSynthesisCoherence({
          synthesisText: finalSynthesis,
          claimPool: synthClaimPool,
          blackboard: activePrimaryArtifacts,
          blueprint,
        });
      } else {
        view.phase = "synthesizing";
        await checkpoint();

        const artifactWeights = computeArtifactWeights(view);
        // However the rounds ended (converged, budget, stop), a converging run reconciles the answers it has.
        const answers = teamAnswers();
        const writers: FinalWriter[] =
          answers.length > 0 ? finalAnswerWriters(blueprint) : [{ spec: blueprint.orchestrator, member: null }];
        let author = writers[0]!.spec;
        delete view.finalAnswerAuthor;
        const convergencePromptFor = (writer: CompiledOrchestratorSpec): string =>
          buildConvergencePrompt({
            author: writer,
            objective: requestNow(),
            threadContext: input.threadContext,
            answers: answers.map((a) => ({
              text: a.salvagedPartial ? `[This analyst was cut off; the answer is incomplete.]\n${a.content}` : a.content,
              ...(a.program === undefined ? {} : { program: a.program }),
              ...(a.programNotes === undefined ? {} : { failedChecks: a.programNotes }),
            })),
            mayCompute: deps.runProgram !== undefined && canConverge(),
            audits: view.blackboard
              .filter((v) => isArtifactActive(v) && v.verdict !== null && answers.some((a) => a.artifactId === v.verifiedArtifactId))
              .map((v) => ({
                analyst: answers.findIndex((a) => a.artifactId === v.verifiedArtifactId) + 1,
                verdict: v.verdict!,
                notes: v.content,
              })),
            partialReason: synthPartialReason,
            mediaMarkdown: [...new Set(answers.flatMap((a) => a.mediaMarkdown))],
          });
        const synthesisPrompt = answers.length > 0
          ? convergencePromptFor(author)
          : buildSynthesisPrompt({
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
          claimPool: synthClaimPool,
          inCopies: worksInCopies(),
        });

        const synthAbort = new AbortController();
        activeSynthesisAbort = synthAbort;
        synthesisInvalidatedByChange = false;
        const synthSignal = AbortSignal.any([hardStopSignal, synthAbort.signal]);

        const write = (writer: CompiledOrchestratorSpec, prompt: string) =>
          deps.callOrchestrator({
            kind: "synthesize",
            prompt,
            orchestrator: writer,
            // Writing a converged answer is answering the whole request, so it gets the time an agent gets.
            timeoutMs: answers.length > 0 ? Math.max(config.orchestratorTimeoutMs, config.executorTimeoutMs) : config.orchestratorTimeoutMs,
            signal: synthSignal,
            expectJsonSchema: false,
          });

        /** A writer's reply as the answer itself: an analyst's result it adopts, or what a program of its own returns. */
        const finishReply = async (
          reply: OrchestratorControlResponse,
          prompt: string,
          writer: CompiledOrchestratorSpec,
        ): Promise<OrchestratorControlResponse> => {
          const adopted = /(?:^|\n)[^\w\n]*USE ANALYST (\d+)[^\w\n]*$/i.exec(stripThinkBlocks(reply.text).trim());
          const chosen = adopted ? answers[Number(adopted[1]) - 1] : undefined;
          if (chosen) return { ...reply, text: chosen.content };
          const runProgram = canConverge() ? deps.runProgram : undefined;
          if (!runProgram) return reply;
          let usage = reply.usage;
          const computed = await computeAnswer({
            reply: stripThinkBlocks(reply.text),
            prompt,
            run: (code) => runProgram({ code, input: requestNow(), signal: synthSignal }),
            ask: async (repair) => {
              const again = await write(writer, repair);
              usage = usage && again.usage ? addUsage(usage, again.usage) : (again.usage ?? usage);
              return stripThinkBlocks(again.text);
            },
          });
          if (computed.failure) throw new Error(`its program failed: ${computed.failure}`);
          return { ...reply, usage, text: computed.text };
        };

        try {
          let synthRes: OrchestratorControlResponse;
          for (let attempt = 0; ; attempt += 1) {
            const { spec, member } = writers[attempt]!;
            author = spec;
            try {
              const prompt = attempt === 0 ? synthesisPrompt : convergencePromptFor(author);
              synthRes = await write(author, prompt);
              if (answers.length > 0) synthRes = await finishReply(synthRes, prompt, author);
              if (answers.length > 0 && !stripThinkBlocks(synthRes.text).trim()) throw new Error("empty reply");
              if (member) {
                view.finalAnswerAuthor = member.callsign;
                deps.log?.(`orchestrator: ${member.callsign} (${member.displayLabel}) wrote the final answer in place of the Lead.`);
                deps.onEvent?.("final_answer_author", { agentKey: member.agentKey, modelId: member.modelId });
              }
              break;
            } catch (err) {
              if (synthSignal.aborted || attempt + 1 >= writers.length) throw err;
              deps.log?.(`orchestrator: ${spec.displayLabel} could not write the final answer (${err instanceof Error ? err.message : String(err)}); ${writers[attempt + 1]!.spec.displayLabel} writes it.`);
            }
          }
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
              locality: author.locality,
              isLocalWeight: author.profile.isLocalWeight,
              family: author.profile.family,
            });
            tm.recordCost(staleAfterSynth ? "wasted-stale" : "coordination", synthRes.usage.totalTokens, 1);
          } else {
            tm.recordCost(staleAfterSynth ? "wasted-stale" : "coordination", 0, 1);
          }
          if (staleAfterSynth && !signal.aborted && !hardStopSignal.aborted) {
            if (waveNum <= maxWaves && synthCycle < 2) {
              finalSynthesis = null;
              continue;
            }
            if (!partialReason) {
              partialReason = "State changed during synthesis after maximum wave budget was exhausted.";
            }
          }
          const cleaned = stripThinkBlocks(synthRes.text);
          finalSynthesis = cleaned || synthRes.text.trim() || null;
          if (answers.length > 0 && finalSynthesis) view.settledBy = "writer";

          // Post-Synthesis Coherence Gate + at most 1 bounded repair pass (Hardening Note #7).
          if (finalSynthesis && !staleAfterSynth) {
            const activeForCoherence = view.blackboard.filter((a) => isArtifactActive(a));
            const initialCoherence = evaluateSynthesisCoherence({
              synthesisText: finalSynthesis,
              claimPool: view.settledBy === undefined ? synthClaimPool : poolClaims(),
              blackboard: activeForCoherence,
              blueprint,
            });
            view.synthesisCoherence = initialCoherence;

            // A reconciled answer is the deliverable itself; the report-shaped repair does not apply to it.
            if (
              answers.length === 0 &&
              !initialCoherence.passed &&
              !budgetLedger.exceeded &&
              !signal.aborted &&
              !hardStopSignal.aborted &&
              !synthPartialReason &&
              hasSynthesisBudgetHeadroom(budgetLedger, blueprint, activeForCoherence)
            ) {
              const repairPrompt = [
                synthesisPrompt,
                ``,
                `## COHERENCE REPAIR REQUIRED (FINAL BOUNDED PASS)`,
                `Your previous draft failed coherence validation:`,
                ...initialCoherence.detectedIssues.map((iss) => `- ${iss}`),
                ``,
                `Rewrite the synthesis strictly by problem space (eliminating per-agent/artifact headings), integrating the verified unshared evidence items named above and addressing high-severity fault lines.`,
                ``,
                `Keep the answer the request asks for, in its format.`,
                ``,
                `Previous Draft:`,
                finalSynthesis,
              ].join("\n");
              try {
                const repairRes = await deps.callOrchestrator({
                  kind: "synthesize",
                  prompt: repairPrompt,
                  orchestrator: blueprint.orchestrator,
                  timeoutMs: config.orchestratorTimeoutMs,
                  signal: synthSignal,
                  expectJsonSchema: false,
                });
                if (repairRes.usage) {
                  view.usage = addUsage(view.usage, repairRes.usage);
                  recordBudgetUsage(budgetLedger, {
                    usage: repairRes.usage,
                    locality: blueprint.orchestrator.locality,
                    isLocalWeight: blueprint.orchestrator.profile.isLocalWeight,
                    family: blueprint.orchestrator.profile.family,
                  });
                  tm.recordCost("coordination", repairRes.usage.totalTokens, 1);
                } else {
                  tm.recordCost("coordination", 0, 1);
                }
                const repairedText = stripThinkBlocks(repairRes.text) || repairRes.text.trim();
                if (repairedText) {
                  const repairedCoherence = {
                    ...evaluateSynthesisCoherence({
                      synthesisText: repairedText,
                      claimPool: synthClaimPool,
                      blackboard: activeForCoherence,
                      blueprint,
                    }),
                    repaired: true,
                  };
                  const strictlyImproved =
                    repairedCoherence.fragmentationRiskScore < initialCoherence.fragmentationRiskScore ||
                    repairedCoherence.unsharedEvidenceRecall > initialCoherence.unsharedEvidenceRecall;
                  // A repair may reorganize the report but must not lose the answer it delivers.
                  const keepsAnswer = !containsJsonAnswer(finalSynthesis) || containsJsonAnswer(repairedText);
                  const acceptRepaired =
                    keepsAnswer && (repairedCoherence.passed ||
                    (strictlyImproved &&
                      repairedCoherence.fragmentationRiskScore <= initialCoherence.fragmentationRiskScore &&
                      repairedCoherence.unsharedEvidenceRecall >= initialCoherence.unsharedEvidenceRecall &&
                      repairedCoherence.fragmentationRiskScore < 0.45));
                  if (acceptRepaired) {
                    finalSynthesis = repairedText;
                    view.synthesisCoherence = repairedCoherence;
                  } else if (
                    containsJsonAnswer(finalSynthesis) ||
                    (initialCoherence.fragmentationRiskScore < 0.45 &&
                      initialCoherence.unsharedEvidenceRecall >= 0.5 &&
                      initialCoherence.unresolvedFaultLinesCount === 0)
                  ) {
                    view.synthesisCoherence = { ...initialCoherence, repaired: true };
                  } else {
                    finalSynthesis = buildExtractiveProblemSpaceFallback({
                      objective: input.prompt,
                      blackboard: activeForCoherence,
                      claimPool: synthClaimPool,
                      reason: "coherence repair did not resolve fragmentation",
                    });
                    view.synthesisCoherence = {
                      ...evaluateSynthesisCoherence({
                        synthesisText: finalSynthesis,
                        claimPool: synthClaimPool,
                        blackboard: activeForCoherence,
                        blueprint,
                      }),
                      repaired: true,
                    };
                  }
                } else if (initialCoherence.fragmentationRiskScore >= 0.45 && !containsJsonAnswer(finalSynthesis)) {
                  finalSynthesis = buildExtractiveProblemSpaceFallback({
                    objective: input.prompt,
                    blackboard: activeForCoherence,
                    claimPool: synthClaimPool,
                    reason: "coherence repair returned empty output",
                  });
                  view.synthesisCoherence = {
                    ...evaluateSynthesisCoherence({
                      synthesisText: finalSynthesis,
                      claimPool: synthClaimPool,
                      blackboard: activeForCoherence,
                      blueprint,
                    }),
                    repaired: true,
                  };
                }
              } catch (repairErr) {
                if (hardStopSignal.aborted && !input.stopWritesSynthesis) {
                  throw repairErr;
                }
                // Hardening Note #7d: deterministic fallback if bounded repair call fails.
                if (initialCoherence.fragmentationRiskScore >= 0.45 && !containsJsonAnswer(finalSynthesis)) {
                  finalSynthesis = buildExtractiveProblemSpaceFallback({
                    objective: input.prompt,
                    blackboard: activeForCoherence,
                    claimPool: synthClaimPool,
                    reason: "coherence repair failed; deterministic problem-space fallback",
                  });
                  view.synthesisCoherence = {
                    ...evaluateSynthesisCoherence({
                      synthesisText: finalSynthesis,
                      claimPool: synthClaimPool,
                      blackboard: activeForCoherence,
                      blueprint,
                    }),
                    repaired: true,
                  };
                } else {
                  view.synthesisCoherence = { ...initialCoherence, repaired: false };
                }
              }
            }
          }
        } catch (err) {
          if (hardStopSignal.aborted && !input.stopWritesSynthesis) {
            finalizeEpisodeLearning();
            view.status = "cancelled";
            view.phase = "done";
            view.failure = stoppedByUser();
            view.endedAt = isoAt(deps.now());
            await checkpoint();
            return { status: "cancelled", view: cloneView(view), synthesis: null, failure: view.failure };
          }
          if (synthesisInvalidatedByChange && !signal.aborted && !hardStopSignal.aborted) {
            tm.recordCost("wasted-stale", 0, 1);
            if (waveNum <= maxWaves && synthCycle < 2) {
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
        waveNum <= maxWaves &&
        synthCycle < 2
      ) {
        finalSynthesis = null;
        continue;
      }
      break;
    }

    // Stopped while the one result was being applied, the run is complete, and its answer says what was done.
    if (hardStopSignal.aborted && !input.stopWritesSynthesis && !appliedArtifact()) {
      finalizeEpisodeLearning();
      view.status = "cancelled";
      view.phase = "done";
      view.failure = stoppedByUser();
      view.endedAt = isoAt(deps.now());
      await checkpoint();
      return { status: "cancelled", view: cloneView(view), synthesis: null, failure: view.failure };
    }

    const activeArts = view.blackboard.filter((a) => isArtifactActive(a));
    const finalClaimPool = view.claimPool ?? poolClaims();
    view.claimPool = finalClaimPool;

    if (enforceSelectedParticipation) {
      // A check that led to a repair no longer stands once the repair does, but its author has contributed.
      const builtOn = new Set(
        view.waves.flatMap((w) => w.dispatches.flatMap((d) => (d.status === "completed" ? d.dependsOnArtifacts : []))),
      );
      const missingFinal = getUnutilizedSelectedExecutors({
        executors: blueprint.executors,
        blackboard: activeArts,
      }).filter((e) => !view.blackboard.some((a) => a.agentKey === e.agentKey && builtOn.has(a.artifactId)));
      if (missingFinal.length > 0) {
        const missingNote = `Selected executor(s) contributed 0 active artifacts: ${missingFinal.map((e) => `${e.callsign} (${e.displayLabel})`).join(", ")}.`;
        partialReason = partialReason ? `${partialReason} ${missingNote}` : missingNote;
      }
    }

    if (!finalSynthesis) {
      // In a converging run every member answered the whole request: one full answer beats a summary of claims.
      const standing = teamAnswers();
      const own = byTrust(standing)[0];
      finalSynthesis = own
        ? `> *The team's answers could not be reconciled, so this is one analyst's own answer.*\n\n${own.content}`
        : buildFallbackSynthesisFromBlackboard(
            input.prompt,
            activeArts,
            partialReason ?? "synthesis returned empty output",
            finalClaimPool,
          );
      view.synthesisCoherence = evaluateSynthesisCoherence({
        synthesisText: finalSynthesis,
        claimPool: finalClaimPool,
        blackboard: activeArts,
        blueprint,
      });
    } else {
      // Preserve any verified Blackboard visual media links verbatim if the Lead omitted them.
      const missingMedia = [...new Set(activeArts.flatMap((a) => a.mediaMarkdown))].filter(
        (md) => !finalSynthesis!.includes(md),
      );
      if (missingMedia.length > 0) {
        finalSynthesis = `${finalSynthesis.trimEnd()}\n\n### Visual Deliverables\n${missingMedia.join("\n")}`;
      }
      if (!view.synthesisCoherence) {
        view.synthesisCoherence = evaluateSynthesisCoherence({
          synthesisText: finalSynthesis,
          claimPool: finalClaimPool,
          blackboard: activeArts,
          blueprint,
        });
      }
    }
    view.synthesisCoherence = withOpenCriteria(view.synthesisCoherence, view.missionChecklist, view.harborSummary);

    finalizeEpisodeLearning();
    // A converging project run applies one result and says in its answer what was wrong with it, if anything.
    const hadTamperOrEscape =
      !concluded &&
      (runHostEscapeDetected || activeArts.some((a) => a.hostEscapeDetected || a.harbor?.status === "tampered"));
    if (hadTamperOrEscape && !partialReason) {
      partialReason = "One or more candidate patches were blocked by E_strict Harbor tamper or host-integrity checks.";
    }
    // A converging run decides every difference, and any audit it had, in the final answer.
    const reconciled = concluded !== null || teamAnswers().length > 0;
    const unresolvedContradictionsFinal = reconciled
      ? 0
      : findUnresolvedVerifications(view).filter((v) => isActionableVerificationIssue(v)).length;
    const openHighFaultLinesFinal = reconciled
      ? 0
      : finalClaimPool.faultLines.filter((f) => f.status !== "resolved" && f.severity === "high").length;
    if (
      config.verificationPolicy !== "off" &&
      (unresolvedContradictionsFinal > 0 || openHighFaultLinesFinal > 0) &&
      !partialReason
    ) {
      partialReason = `Unresolved contradiction(s) or open high-severity fault line(s) remain (${unresolvedContradictionsFinal} verification contradiction(s), ${openHighFaultLinesFinal} open high-severity fault line(s)).`;
    }
    const hadFailures = view.waves.some(
      (w) =>
        // A second agent may settle what the first could not, and a round that started again makes up for the one before.
        !(concluded?.settled && settleWaves.has(w.wave)) &&
        !(view.versions && w.wave < view.versions.wave) &&
        w.dispatches.some((d) => d.status === "failed" || d.status === "timed_out"),
    );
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
