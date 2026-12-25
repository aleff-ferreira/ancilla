import type { ProviderId, ProviderIsolationTier } from "../providers/types.js";
import type { ReasoningEffort } from "../sessions.js";
import type { TokenUsage } from "../research/types.js";
import type {
  HarborVerificationSummary,
  OrchestratorBudgetLedger,
  OrchestratorCalibrationRecord,
  OrchestratorCalibrationUpdate,
  OrchestratorHarborRunRecord,
  TaintTag,
  VerifiedSkillCandidate,
  WorkspaceTxnManager,
  WorkspaceTxnMode,
} from "./txnTypes.js";

export type ExecutorMode = "workspace-write" | "read-only" | "pure-inference" | "visual";
export type OrchestratorStrategy =
  | "adaptive"
  | "emergent-convergence"
  | "repair-aware"
  | "parallel-consensus"
  | "pipeline-verify"
  | "fast-delegate";
export type OrchestratorExecutionRegime =
  | "auto"
  | "direct-single"
  | "peer-handoff"
  | "coordinated-team";
export type OrchestratorRecoveryPolicy =
  | "off"
  | "restart"
  | "local-repair"
  | "adaptive";
export type OrchestratorHedgePolicy =
  | "off"
  | "static-anticipatory"
  | "proactive-canary"
  | "adaptive-voi";
export type OrchestratorVerificationPolicy = "auto" | "strict" | "off";
export type OrchestratorWorkspaceAccess = "read-only" | "workspace-write" | "full";
export type ModelLocality = "local" | "cloud" | "tailnet";

export type AgentFamily =
  | "muse"
  | "gpt"
  | "claude"
  | "gemini"
  | "qwen"
  | "gemma"
  | "medgemma"
  | "cellgemma"
  | "llama"
  | "deepseek"
  | "visual"
  | "other";

export type AgentTier = "frontier" | "balanced" | "fast" | "specialist" | "visual";

export type VisualCapability = "image-generation" | "image-editing" | "image-upscaling";

export type SynergyKind =
  | "cross-family-verification"
  | "tool-bridged-specialist"
  | "domain-specialist-fusion"
  | "context-funnel"
  | "speculative-escalation"
  | "visual-creation-loop"
  | "gpu-cohost-scheduling"
  | "hybrid-cloud-local"
  | "adversarial-dual-role"
  | "iterative-reflexion-loop"
  | "dialectical-debate"
  | "certainty-weighted-arbitration"
  | "epistemic-decomposition"
  | "recursive-refinement";

export interface AgentCapabilityProfile {
  family: AgentFamily;
  modelLineage?: AgentFamily;
  tier: AgentTier;
  domains: string[];
  contextWindowTokens: number | null;
  supportsTools: boolean;
  isConversational: boolean;
  supportsReasoning: boolean;
  supportedReasoningEfforts: ReasoningEffort[];
  defaultReasoningEffort: ReasoningEffort | null;
  hasVision: boolean;
  visualCapabilities: VisualCapability[];
  canOrchestrate: boolean;
  orchestratorWarning: string | null;
  estimatedVramMiB: number | null;
  residentGpus: number[];
  residentState?: "ready" | "starting" | "stopping" | null;
  effectiveContextLength?: number | null;
  idleEvictableVramMiB?: number | null;
  isLocalWeight: boolean;
  isMoe: boolean;
  /** Parallel inference slots exposed by the local runtime (`1` for single-slot/transformers, `2+` for multi-slot llama-server). */
  parallelSlots?: number | null;
  strengths: string[];
  constraints: string[];
  optimalPromptingStyle: string;
  defaultRole: string;
  defaultExecutionMode: ExecutorMode;
}

export interface OrchestratorCatalogEntry {
  refKey: string;
  providerId: ProviderId;
  providerDisplayName: string;
  accountId: string | null;
  accountLabel: string;
  modelId: string;
  canonicalId: string | null;
  displayLabel: string;
  description: string | null;
  locality: ModelLocality;
  available: boolean;
  unavailableReason: string | null;
  isCanonicalDuplicate: boolean;
  aliasFor: string | null;
  profile: AgentCapabilityProfile;
}

export interface OrchestratorHardwareGpu {
  index: number;
  name: string;
  memoryUsedMiB: number;
  memoryTotalMiB: number;
  utilizationPct?: number;
  temperatureC?: number;
  powerDrawW?: number;
}

export interface OrchestratorResidentInstance {
  modelId: string;
  canonicalId?: string | null;
  aliases?: string[];
  gpuIds: number[];
  requestedContextLength: number;
  effectiveContextLength: number;
  parallelSlots: number;
  estimatedVramMiB: number;
  activeRequests: number;
  status: "starting" | "ready" | "stopping";
  backend: "ancilla-local" | "unsloth" | "ollama" | "lmstudio" | "vllm" | "openai-compatible";
}

export interface OrchestratorHardwareHost {
  hostId: string;
  hostname: string;
  accountId?: string | null;
  locality: ModelLocality;
  gpuCount: number;
  totalGpuVramMiB: number;
  gpus: OrchestratorHardwareGpu[];
  residentInstances?: OrchestratorResidentInstance[];
  queueDepth?: number;
  sampledAt?: number;
  telemetryAgeMs?: number;
  circuitState?: "closed" | "open" | "half-open";
  circuitOpen?: boolean;
  online?: boolean;
  rttMs?: number;
  models?: string[];
}

export interface OrchestratorHardwareInfo {
  gpuCount: number;
  totalGpuVramMiB: number;
  gpus: OrchestratorHardwareGpu[];
  hosts?: OrchestratorHardwareHost[];
  sampledAt?: number;
  telemetryAgeMs?: number;
}

export interface OrchestratorAgentSelection {
  agentKey?: string;
  providerId: ProviderId;
  accountId: string | null;
  modelId: string;
  role?: string | null;
  executionMode?: ExecutorMode | null;
  reasoningEffort?: ReasoningEffort | null;
}

export interface OrchestratorConfig {
  orchestrator: OrchestratorAgentSelection;
  executors: OrchestratorAgentSelection[];
  strategy: OrchestratorStrategy;
  verificationPolicy: OrchestratorVerificationPolicy;
  workspaceAccess: OrchestratorWorkspaceAccess;
  maxWaves: number;
  maxParallel: number;
  executorTimeoutMs: number;
  orchestratorTimeoutMs: number;
  /** Execution topology selection; defaults to coordinated-team unless strategy="repair-aware" or explicitly configured. */
  executionRegime?: OrchestratorExecutionRegime;
  /** How the engine responds when premises, evidence, requirements, or permissions change mid-run. */
  recoveryPolicy?: OrchestratorRecoveryPolicy;
  /** Proactive evidence/canary preparation policy. */
  hedgePolicy?: OrchestratorHedgePolicy;
  /** Invalidated active-artifact fraction (0.25..1.0) above which full restart beats incremental repair. */
  restartBlastRadiusThreshold?: number;
  /** Whether CAVEAT correlation-domain failure propagation is active (default true). */
  correlationAware?: boolean;
  /** Whether REVISE implicit-dependency auditing runs before synthesis (default true). */
  dependencyAudit?: boolean;
  /** Whether Async-RBench epoch fencing & duplicate action suppression is active (default true). */
  epochFencing?: boolean;
  /** Transactional workspace isolation mode (`auto` prefers git worktrees / nongit shadow; `off` uses in-place mutex). */
  txnIsolation?: "auto" | "worktree" | "off";
  /** Immutable E_strict Harbor policy (`auto` runs when a test suite is detected, `strict` requires Harbor pass, `off` skips). */
  harborPolicy?: "auto" | "strict" | "off";
  /** Optional explicit baseline test command override for E_strict Harbor runs. */
  harborTestCommand?: string[];
  /** Maximum warm micro-loop retries inside the same worktree on deterministic Harbor failures (0..4, default 2). */
  warmMicroLoopMaxTurns?: number;
  /** Whether Tier C custom ACP binaries may receive workspace-write dispatches (default false). */
  allowUntrustedAcpWrites?: boolean;
  /** Optional hard total token budget across planner + executor calls; gracefully triggers synthesis when reached. */
  maxTotalTokens?: number;
  /** Optional hard estimated USD cost ceiling; gracefully triggers synthesis when reached. */
  maxCostUsd?: number;
}

export interface CompiledOrchestratorSpec {
  refKey: string;
  providerId: ProviderId;
  providerDisplayName: string;
  accountId: string | null;
  accountLabel: string;
  modelId: string;
  canonicalId: string | null;
  displayLabel: string;
  locality: ModelLocality;
  reasoningEffort: ReasoningEffort | null;
  profile: AgentCapabilityProfile;
}

export interface CompiledExecutorSpec {
  agentKey: string;
  callsign: string;
  refKey: string;
  providerId: ProviderId;
  providerDisplayName: string;
  accountId: string | null;
  accountLabel: string;
  modelId: string;
  canonicalId: string | null;
  displayLabel: string;
  locality: ModelLocality;
  role: string;
  executionMode: ExecutorMode;
  reasoningEffort: ReasoningEffort | null;
  profile: AgentCapabilityProfile;
  gpuGroupKey: string | null;
  canRunInParallelWithLead: boolean;
  verifierCandidates: string[];
}

export interface SynergyMechanic {
  id: string;
  kind: SynergyKind;
  title: string;
  summary: string;
  agents: string[];
  directive: string;
}

export interface GpuScheduleGroup {
  groupId: string;
  canonicalModelId: string;
  agentKeys: string[];
  estimatedVramMiB: number;
  canCohostWithAll: boolean;
  /** Maximum concurrent dispatches allowed against this shared local model to prevent slot/vision prefill stalls. */
  maxGroupParallel?: number;
  /** Short explanation when `maxGroupParallel === 1` serializes duplicate same-model dispatches. */
  serializationReason?: string | null;
  /** Pack ID assigned by the subset co-hosting planner for host-local GPU groups. */
  cohostGroupId?: string | null;
}

export interface GpuCohostPackPlan {
  packId: string;
  groupIds: string[];
  groupKeys: string[];
  estimatedVramMiB: number;
}

export interface ExecutorPlacementHint {
  canonicalModelId: string | null;
  requiresVisionInputs: boolean;
  requiresTools?: boolean;
  estimatedVramMiB: number | null;
  preferredAccountId: string | null;
  allowCrossHostOverflow?: boolean;
}

export interface OrchestratorTeamBlueprint {
  version: 1;
  topologyId: string;
  topologyName: string;
  topologySummary: string;
  orchestrator: CompiledOrchestratorSpec;
  executors: CompiledExecutorSpec[];
  families: AgentFamily[];
  distinctFamilyCount: number;
  synergies: SynergyMechanic[];
  warnings: string[];
  gpuSchedule: {
    totalGpuVramMiB: number;
    gpuCount: number;
    cohostGroups: GpuScheduleGroup[];
    cohostPacks?: GpuCohostPackPlan[];
    localBatchingActive: boolean;
    estimatedPeakLocalVramMiB: number;
  };
  capabilities: {
    hasTools: boolean;
    hasVision: boolean;
    hasVisualGen: boolean;
    hasDomainSpecialists: boolean;
    hasCrossFamilyVerification: boolean;
    maxContextTokens: number | null;
  };
  compiledSystemBriefing: string;
}

export interface OrchestratorPreset {
  id: string;
  name: string;
  tagline: string;
  strategy: OrchestratorStrategy;
  verificationPolicy: OrchestratorVerificationPolicy;
  orchestrator: OrchestratorAgentSelection;
  executors: OrchestratorAgentSelection[];
  tags: string[];
}

export interface OrchestratorCatalogSnapshot {
  models: OrchestratorCatalogEntry[];
  presets: OrchestratorPreset[];
  hardware: OrchestratorHardwareInfo;
  updatedAt: number;
}

export type OrchestratorRunStatus =
  | "queued"
  | "running"
  | "completed"
  | "partial"
  | "failed"
  | "cancelled"
  | "interrupted";

export type OrchestratorRunPhase =
  | "initializing"
  | "planning"
  | "probing"
  | "executing"
  | "verifying"
  | "refining"
  | "repairing"
  | "debating"
  | "synthesizing"
  | "done";

export type OrchestratorPremiseKind = "evidence" | "assumption" | "requirement" | "permission";
export type OrchestratorPremiseStatus = "valid" | "invalidated" | "superseded" | "revoked";

export interface OrchestratorPremise {
  id: string;
  kind: OrchestratorPremiseKind;
  label: string;
  version: number;
  epoch: number;
  status: OrchestratorPremiseStatus;
  digest: string;
  /** CAVEAT common-cause failure domain (e.g. `family:gpt`, `snapshot:repo`, `source:api-a`). */
  correlationGroup: string;
  /** Optional hint that this premise is volatile and candidate for proactive monitoring/hedging. */
  volatile?: boolean;
  /** Optional prior probability of invalidation (0..1) when known from history or task metadata. */
  failurePrior?: number;
  /** Optional alternative premise ID in a disjoint correlation group that can justify decisions if primary fails. */
  substitutablePremiseId?: string | null;
  /** Optional estimated downstream blast-radius cost (tokens) if this premise invalidates mid-run. */
  estimatedBlastCostTokens?: number;
  updatedAt: string;
}

export interface OrchestratorChangeEvent {
  eventId: string;
  kind: OrchestratorPremiseKind;
  premiseId: string;
  action: "update" | "invalidate" | "revoke" | "add";
  summary: string;
  newDigest?: string;
  correlationGroup?: string;
  /** `"group"` triggers CAVEAT correlated-domain invalidation across all justifications sharing `correlationGroup`. */
  correlationScope?: "premise-only" | "group";
  newWorkspaceAccess?: OrchestratorWorkspaceAccess;
  affectedFiles?: string[];
  timestamp: string;
}

export type ArtifactJustificationKind = "primary" | "alternative" | "anticipatory-hedge" | "repaired";
export type ArtifactJustificationStatus = "valid" | "invalidated" | "correlated-compromised";

export interface ArtifactJustification {
  justificationId: string;
  premiseIds: string[];
  premiseVersions: Record<string, number>;
  correlationGroups: string[];
  sourceArtifactIds: string[];
  kind: ArtifactJustificationKind;
  status: ArtifactJustificationStatus;
  invalidationReason?: string | null;
}

export type ArtifactValidityState =
  | "valid"
  | "survived-via-alt"
  | "early-cutoff-preserved"
  | "invalidated"
  | "correlated-compromised"
  | "stale-rejected"
  | "superseded";

export type OrchestratorCostCategory =
  | "primary"
  | "preparation"
  | "canary"
  | "repair"
  | "verification"
  | "coordination"
  | "restart";

export interface OrchestratorCostBreakdown {
  primaryTokens: number;
  preparationTokens: number;
  canaryTokens: number;
  repairTokens: number;
  verificationTokens: number;
  coordinationTokens: number;
  restartTokens: number;
  wastedStaleTokens: number;
  totalTokens: number;
  primaryCalls: number;
  preparationCalls: number;
  canaryCalls: number;
  repairCalls: number;
  verificationCalls: number;
  coordinationCalls: number;
  restartCalls: number;
  wastedStaleCalls: number;
  abortedStaleCalls: number;
  duplicateCallsBlocked: number;
  staleCommitsBlocked: number;
  lateCommitsAdmitted: number;
  survivedViaAltCount: number;
  earlyCutoffCount: number;
  implicitDepsCaught: number;
}

export type OrchestratorRecoveryAction =
  | "survive-alt"
  | "early-cutoff"
  | "local-repair"
  | "simplify-single"
  | "full-restart"
  | "midflight-abort"
  | "stale-reject"
  | "duplicate-reject"
  | "late-admit"
  | "hedge-acquire"
  | "hedge-skip-correlated"
  | "hedge-skip-voi"
  | "hedge-skip-drift"
  | "canary-probe"
  | "implicit-dep-caught";

export interface OrchestratorRecoveryDecisionRecord {
  epoch: number;
  action: OrchestratorRecoveryAction;
  triggerEventId?: string | null;
  blastRadius: number;
  affectedArtifactIds: string[];
  preservedArtifactIds: string[];
  rationale: string;
  timestamp: string;
}

export interface OrchestratorResilienceSummary {
  stateEpoch: number;
  activeRegime: Exclude<OrchestratorExecutionRegime, "auto">;
  regimeRationale: string;
  effectiveWorkspaceAccess: OrchestratorWorkspaceAccess;
  premises: OrchestratorPremise[];
  changeEvents: OrchestratorChangeEvent[];
  recoveryDecisions: OrchestratorRecoveryDecisionRecord[];
  costBreakdown: OrchestratorCostBreakdown;
  validUnderLatestState: boolean;
  staleIssues: string[];
  hedgeDriftSuspended: boolean;
}

export interface OrchestratorTaskProfile {
  coupling: "sequential" | "decomposable" | "complementary-evidence" | "parallel-independent";
  expectedSteps?: number;
  highStakes?: boolean;
  requiresTools?: boolean;
  requiresSpecialist?: boolean;
  /** Optional explicit task nodes/edges for deterministic planner or benchmark worlds. */
  subtasks?: Array<{
    id: string;
    title: string;
    premiseIds: string[];
    dependsOnSubtasks?: string[];
    mode?: ExecutorMode;
    filesRead?: string[];
    filesWrite?: string[];
    preferredAgentKey?: string;
    alternativePremiseId?: string | null;
    alternativeCorrelationGroup?: string | null;
    hedgeCostTokens?: number;
    estimatedCostTokens?: number;
  }>;
}

export interface AdaptiveHedgeControllerState {
  /** Per-premise-id or per-kind exponentially decayed failure counts (Beta posterior). */
  premiseHazard: Record<string, { alpha: number; beta: number }>;
  /** Observed co-failure rate between ordered pairs of correlation groups `g1|g2`. */
  groupCorrelation: Record<string, { coFail: number; total: number }>;
  /** Rolling Page-Hinkley / EWMA regret tracker for distribution shift detection. */
  hedgesBought: number;
  hedgesUsed: number;
  hedgesWasted: number;
  consecutiveWastedHedges: number;
  phStat: number;
  hedgingSuspended: boolean;
  cooldownRemaining: number;
  episodesObserved: number;
}

export interface OrchestratorChangeSource {
  subscribe(listener: (event: OrchestratorChangeEvent) => void): () => void;
  drainPending(): OrchestratorChangeEvent[];
}

export interface CriterionEvaluationRecord {
  criterionId: string;
  satisfied: boolean;
  rationale: string;
  evidenceSource?: string | null;
  /** The wave of the check that said so. */
  wave?: number;
}

export interface OrchestratorMissionItem {
  id: string;
  label: string;
  checkableCriterion?: string;
  kind?: "constraint" | "evidence" | "method" | "analysis";
  status: "pending" | "in-progress" | "verified" | "blocked";
  evidenceArtifactIds?: string[];
  criterionResults?: CriterionEvaluationRecord[];
}

export interface OrchestratorHypothesis {
  id: string;
  statement: string;
  status: "proposed" | "corroborated" | "contested" | "falsified";
  supportingArtifacts?: string[];
  challengingArtifacts?: string[];
}

export type OrchestratorConvergenceStatus =
  | "diverging"
  | "exploring"
  | "refining"
  | "converging"
  | "converged";

export type OrchestratorConvergenceRecommendation =
  | "continue-exploring"
  | "verify-needed"
  | "refine-contradictions"
  | "debate-divergence"
  | "repair-invalidated"
  | "ready-to-synthesize";

export interface OrchestratorConvergenceMetrics {
  /** Composite epistemic convergence score from 0 to 100. */
  score: number;
  /** Fraction (0..1) of substantive primary artifacts independently verified. */
  verificationCoverage: number;
  /** Fraction (0..1) of verification verdicts free of contradictions/unresolved issues. */
  agreementScore: number;
  /** Cognitive diversity index (0..1) per Page's Diversity Prediction Theorem. */
  diversityScore: number;
  /** Mean calibrated certainty (0..1) when logprobs/confidence are available, else null. */
  certaintyScore: number | null;
  /** Information-theoretic novelty / marginal gain (0..1) of the most recent wave over earlier waves. */
  marginalGain: number;
  /** Fraction (0..1) of mission checklist items verified (or artifact completeness proxy when checklist empty). */
  missionCoverage: number;
  /** Number of verification verdicts currently contradicted or issues-found without subsequent refinement. */
  unresolvedContradictions: number;
  /** Number of open uncertainties across latest non-superseded artifacts. */
  openUncertainties: number;
  status: OrchestratorConvergenceStatus;
  recommendation: OrchestratorConvergenceRecommendation;
  rationale: string;
}

export type OrchestratorDispatchStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "timed_out"
  | "cancelled";

export type VerificationVerdict = "verified" | "issues-found" | "contradicted";
/** What the Lead reads in a check that did not state its verdict. */
export type VerdictReading = VerificationVerdict | "none";

export interface OrchestratorCertaintyMetrics {
  tokenCount: number;
  meanLogprob: number;
  perplexity: number;
  meanEntropyNats: number;
  meanMargin: number;
  lowConfidenceTokens: number;
  lowConfidenceRatio: number;
  shouldVerify: boolean;
  reasons: string[];
}

export interface EvidenceSourceRef {
  sourceId: string;
  kind: "file" | "tool" | "harbor" | "citation" | "data-token" | "reasoning";
  locator: string;
  snippet: string;
  verifiedByTool: boolean;
}

export interface AtomicClaim {
  claimId: string;
  artifactId: string;
  agentKey: string;
  canonicalModelId?: string | null;
  correlationGroup: string;
  statement: string;
  polarity: "assert" | "caveat" | "refute";
  confidence: "high" | "medium" | "low" | null;
  evidenceSourceIds: string[];
  isUnshared: boolean;
  weight?: number;
}

export interface UnsharedEvidenceItem {
  evidenceId: string;
  artifactId: string;
  agentKey: string;
  callsign: string;
  summary: string;
  sourceLocators: string[];
  corroborationStatus: "unverified" | "verified" | "contested" | "falsified";
}

export interface FaultLineRecord {
  faultLineId: string;
  topic: string;
  claimIds: string[];
  opposingArtifactIds: string[];
  opposingFamilies: string[];
  severity: "high" | "medium" | "low";
  status: "open" | "arbitrating" | "resolved";
  resolutionSummary?: string | null;
}

export interface ClaimClusterSummary {
  clusterId: string;
  canonicalStatement: string;
  supportingArtifactIds: string[];
  challengingArtifactIds: string[];
  supportingFamilies: string[];
  effectiveSupport: number;
  pooledConfidence: number;
  status: "corroborated" | "unshared-grounded" | "contested" | "falsified";
}

/** Which reported findings agree or cannot both be true, as the Lead judged them by meaning. */
export interface ClaimJudgment {
  /** Claim IDs the judgment covered; other claims are matched by their wording. */
  judged: string[];
  same: Array<[string, string]>;
  conflicts: Array<[string, string]>;
}

export interface ClaimPoolSummary {
  clusters: ClaimClusterSummary[];
  unsharedEvidence: UnsharedEvidenceItem[];
  faultLines: FaultLineRecord[];
  effectiveIndependentFamilies: number;
}

export interface SynthesisCoherenceReport {
  /** The text holds together. */
  passed: boolean;
  /** Checkable criteria that nobody has confirmed; absent when there are none. */
  openCriteriaCount?: number;
  fragmentationRiskScore: number;
  unsharedEvidenceRecall: number;
  unresolvedFaultLinesCount: number;
  detectedIssues: string[];
  repaired: boolean;
}

export interface OrchestratorArtifact {
  artifactId: string;
  wave: number;
  dispatchId: string;
  agentKey: string;
  callsign: string;
  modelId: string;
  displayLabel: string;
  providerId: ProviderId;
  role: string;
  mode: ExecutorMode;
  taskTitle: string;
  summary: string;
  content: string;
  keyFindings: string[];
  claims?: string[];
  atomicClaims?: AtomicClaim[];
  unsharedEvidence?: string[];
  evidenceSources?: EvidenceSourceRef[];
  extractionMethod?: "json-block" | "headings" | "prose-fallback";
  filesModified: string[];
  filesRead?: string[];
  mediaMarkdown: string[];
  uncertainties: string[];
  confidence: "high" | "medium" | "low" | null;
  certainty?: OrchestratorCertaintyMetrics | null;
  /** The program that computed this answer when it was run on the request; `content` is what it returned. */
  program?: string;
  /** Checks of its own that the program reported as failed; empty when it makes checks and all of them held. */
  programNotes?: string[];
  verdict: VerificationVerdict | null;
  verifiedArtifactId: string | null;
  perspective?: string | null;
  salvagedPartial?: boolean;
  epoch?: number;
  validityState?: ArtifactValidityState;
  justifications?: ArtifactJustification[];
  decisionDigest?: string;
  supersedesArtifactId?: string | null;
  actionFingerprint?: string;
  costCategory?: OrchestratorCostCategory;
  harbor?: HarborVerificationSummary | null;
  taintTags?: TaintTag[];
  isolationTier?: ProviderIsolationTier;
  hostEscapeDetected?: boolean;
  verdictParseFallback?: boolean;
  verdictParseAmbiguous?: boolean;
  rubricScore?: number | null;
  criterionResults?: CriterionEvaluationRecord[];
  createdAt: string;
}

export interface OrchestratorDispatchRecord {
  /** The agent does the whole request by itself and is told nothing of the team. */
  independent?: boolean;
  dispatchId: string;
  wave: number;
  agentKey: string;
  callsign: string;
  modelId: string;
  displayLabel: string;
  providerId: ProviderId;
  accountId: string | null;
  role: string;
  mode: ExecutorMode;
  taskTitle: string;
  instructions: string;
  dependsOnArtifacts: string[];
  dependsOnDispatchIds?: string[];
  verifyArtifactId: string | null;
  expectedOutput: string | null;
  perspective?: string | null;
  premiseIds?: string[];
  correlationGroup?: string;
  supersedesArtifactId?: string | null;
  hedgeForArtifactId?: string | null;
  startEpoch?: number;
  premiseSnapshot?: Record<string, number>;
  actionFingerprint?: string;
  costCategory?: OrchestratorCostCategory;
  abortedStale?: boolean;
  duplicateRejected?: boolean;
  staleRejected?: boolean;
  lateAdmitted?: boolean;
  retried?: boolean;
  worktreeSlot?: string | null;
  warmTurnIndex?: number;
  isolationTier?: ProviderIsolationTier;
  requiresVisionInputs?: boolean;
  hostId?: string;
  gpuIds?: number[];
  placementReason?: string;
  decisionOverheadMs?: number;
  status: OrchestratorDispatchStatus;
  activity: string | null;
  preview: string | null;
  toolCalls: number;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  usage: TokenUsage | null;
  artifactId: string | null;
  error: string | null;
}

export interface OrchestratorWaveRecord {
  wave: number;
  kind: "dispatch" | "verify" | "refine" | "debate" | "hedge" | "canary" | "repair" | "restart";
  goal: string;
  orchestratorThought: string;
  startedAt: string;
  endedAt: string | null;
  dispatches: OrchestratorDispatchRecord[];
  /**
   * What agents changed in this wave is in the project: it was applied once they were done, or one of them had no copy
   * and worked in the project itself.
   */
  changedProject?: boolean;
}

export interface OrchestratorRunView {
  runId: string;
  sessionId: string;
  status: OrchestratorRunStatus;
  phase: OrchestratorRunPhase;
  prompt: string;
  wave: number;
  maxWaves: number;
  blueprint: OrchestratorTeamBlueprint;
  config: OrchestratorConfig;
  waves: OrchestratorWaveRecord[];
  blackboard: OrchestratorArtifact[];
  synergiesTriggered: string[];
  convergence?: OrchestratorConvergenceMetrics | null;
  resilience?: OrchestratorResilienceSummary | null;
  txnMode?: WorkspaceTxnMode | null;
  harborSummary?: HarborVerificationSummary | null;
  budgetLedger?: OrchestratorBudgetLedger | null;
  missionChecklist?: OrchestratorMissionItem[];
  hypotheses?: OrchestratorHypothesis[];
  claimPool?: ClaimPoolSummary | null;
  synthesisCoherence?: SynthesisCoherenceReport | null;
  /** Callsign of the member that wrote the final answer in place of the Lead. */
  finalAnswerAuthor?: string;
  /**
   * How a converging team came to its one result: agents reached the same one, an agent settled their versions of
   * the project, or a model reconciled their answers. Absent while there is none.
   */
  settledBy?: "agreement" | "agent" | "writer";
  /** How many agents reached the same computed result separately, when that settled the answer. */
  agreeingAgents?: number;
  /**
   * A converging project run: the wave in which every agent did the whole request in its own copy, and the
   * artifact whose changes were then applied to the project (null while they are held back).
   */
  versions?: { wave: number; appliedArtifactId: string | null };
  synthesis: string | null;
  synthesisPath: string | null;
  failure: string | null;
  usage: TokenUsage;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

export const STOPPED_BY_USER = "Orchestration stopped by user.";

/** Why a run ended before its time. If agents had changed the project by then, it says that this stays. */
export function endedEarly(reason: string, run: Pick<OrchestratorRunView, "versions" | "waves">): string {
  const changed = Boolean(run.versions?.appliedArtifactId) || run.waves.some((w) => w.changedProject);
  return changed ? `${reason} Changes that had already been made to the project stay.` : reason;
}

export interface OrchestratorRunRecord {
  id: string;
  sessionId: string;
  commandId: string;
  status: OrchestratorRunStatus;
  prompt: string;
  config: OrchestratorConfig;
  blueprint: OrchestratorTeamBlueprint;
  state: OrchestratorRunView;
  synthesis: string | null;
  failure: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

export interface PlannedDispatch {
  agentKey: string;
  taskTitle: string;
  instructions: string;
  mode: ExecutorMode;
  dependsOnArtifacts: string[];
  dependsOnDispatchIndices?: number[];
  verifyArtifactId: string | null;
  expectedOutput: string | null;
  perspective?: string | null;
  premiseIds?: string[];
  correlationGroup?: string;
  supersedesArtifactId?: string | null;
  hedgeForArtifactId?: string | null;
  costCategory?: OrchestratorCostCategory;
  /** The agent does the whole request by itself and is told nothing of the team. */
  independent?: boolean;
}

export interface OrchestratorWaveDecision {
  thought: string;
  action: "dispatch" | "verify" | "refine" | "debate" | "repair" | "hedge" | "restart" | "synthesize";
  waveGoal: string;
  dispatches: PlannedDispatch[];
  synthesisGuidance: string | null;
  missionChecklist?: OrchestratorMissionItem[];
  hypotheses?: OrchestratorHypothesis[];
  convergenceAssessment?: string | null;
}

export interface OrchestratorControlRequest {
  kind: "plan" | "synthesize" | "judge-claims" | "read-verdict";
  prompt: string;
  orchestrator: CompiledOrchestratorSpec;
  timeoutMs: number;
  signal: AbortSignal;
  expectJsonSchema?: boolean;
  executors?: readonly CompiledExecutorSpec[];
  jsonSchema?: Record<string, unknown> | null;
}

export interface OrchestratorControlResponse {
  text: string;
  usage: TokenUsage | null;
}

export interface ExecutorProgressUpdate {
  activity?: string | null;
  preview?: string | null;
  toolCalls?: number;
}

export type PlacementLeaseOutcome = "ok" | "busy" | "host-down" | "cancelled";

export interface PlacementLeaseRequest {
  runId: string;
  dispatchId: string;
  epoch: number;
  hint: ExecutorPlacementHint;
  candidates: OrchestratorAgentSelection[];
  timeoutMs: number;
  excludeHostIds?: readonly string[];
  excludeAccountIds?: readonly (string | null)[];
  signal?: AbortSignal;
}

export interface PlacementLeaseGrant {
  leaseId: string;
  selected: OrchestratorAgentSelection;
  hostId: string;
  gpuIds: number[];
  placementReason?: string;
  decisionOverheadMs?: number;
  release: (outcome: PlacementLeaseOutcome) => Promise<void>;
}

export interface PlacementCoordinator {
  acquireLease(req: PlacementLeaseRequest): Promise<PlacementLeaseGrant>;
  tryAcquireLease?(req: PlacementLeaseRequest): Promise<PlacementLeaseGrant | null>;
  close?(): Promise<void> | void;
}

export interface ExecutorRunRequest {
  runId: string;
  wave: number;
  dispatchId: string;
  executor: CompiledExecutorSpec;
  mode: ExecutorMode;
  workspaceAccess: OrchestratorWorkspaceAccess;
  /** Optional live accessor consulted on every approval request so mid-run permission revocations apply immediately. */
  getWorkspaceAccess?: () => OrchestratorWorkspaceAccess;
  taskTitle: string;
  prompt: string;
  rawInstructions: string;
  inputMedia?: readonly string[];
  startEpoch?: number;
  premiseIds?: readonly string[];
  correlationGroup?: string;
  actionFingerprint?: string;
  costCategory?: OrchestratorCostCategory;
  /** Optional isolated worktree/shadow root for transactional workspace-write execution. */
  worktreePath?: string | null;
  /** Optional worktree-scoped temp directory (TMPDIR/TEMP). */
  worktreeTmpDir?: string | null;
  /** Optional git common directory for read-only bwrap binding. */
  gitCommonDir?: string | null;
  /** Read-only external symlink roots allowed when traversing worktree node_modules. */
  allowedReadOnlyLinkRoots?: readonly string[];
  /** True when worktree uses npm/yarn Shallow-Shadow hydration and requires NODE_PRESERVE_SYMLINKS=1. */
  preserveSymlinks?: boolean;
  /** Optional warm session lease key for bounded micro-loop retries inside the same worktree. */
  warmLeaseKey?: string | null;
  /** Optional JSON Schema enforced on structured verification / control outputs. */
  expectJsonSchema?: Record<string, unknown> | null;
  /** Explicitly disable web_fetch / web_search in this dispatch (Multi-CaMeL writer split). */
  disableWeb?: boolean;
  /** Optional placement lease metadata granted by PlacementCoordinator. */
  placement?: {
    leaseId: string;
    hostId: string;
    gpuIds: number[];
  };
  timeoutMs: number;
  signal: AbortSignal;
  onProgress?: (update: ExecutorProgressUpdate) => void;
}

export interface ExecutorRunResult {
  status: "completed" | "failed" | "timed_out" | "cancelled";
  text: string;
  usage: TokenUsage | null;
  toolCalls: number;
  error: string | null;
  failureKind?: "busy" | "host-down" | "timeout" | "error";
  mediaMarkdown?: string[];
  filesModified?: string[];
  filesRead?: string[];
  /** Optional explicit semantic decision digest for Salsa-style early-cutoff comparison. */
  decisionDigest?: string;
  /** Optional premise IDs actually relied upon by the executor (enables dynamic justification discovery). */
  usedPremiseIds?: string[];
  /** Optional alternative justification acquired during execution. */
  alternativeJustification?: {
    premiseIds: string[];
    correlationGroups: string[];
  };
  certainty?: OrchestratorCertaintyMetrics | null;
  partialText?: string;
  toolTrace?: string[];
  isolationTier?: ProviderIsolationTier;
  hostEscapeDetected?: boolean;
  taintTags?: TaintTag[];
  /** True when the turn completed cleanly (`terminalSeen`) and may safely continue a bounded warm micro-loop. */
  warmSessionEligible?: boolean;
}

export interface OrchestratorEngineInput {
  runId: string;
  sessionId: string;
  prompt: string;
  config: OrchestratorConfig;
  blueprint: OrchestratorTeamBlueprint;
  workspaceSnapshot: string | null;
  threadContext: string | null;
  hasWorkspace: boolean;
  createdAt: string;
  stopWritesSynthesis: boolean;
  initialPremises?: OrchestratorPremise[];
  taskProfile?: OrchestratorTaskProfile;
  /** Optional prior persisted run view when resuming an interrupted or partial run. */
  resumeFromView?: OrchestratorRunView | null;
}

export interface ProgramRunRequest {
  /** Defines `solve(INPUT)`. */
  code: string;
  input: string;
  signal: AbortSignal;
}

export type ProgramRunResult =
  /** `notes` are the checks of its own that the program reported as failed. */
  { ok: true; output: string; notes: string[] } | { ok: false; error: string };

export interface OrchestratorEngineDeps {
  callOrchestrator(req: OrchestratorControlRequest): Promise<OrchestratorControlResponse>;
  /** Lead call that matches findings by meaning; without it, or when it fails, they are matched by wording. */
  judgeClaims?(req: OrchestratorControlRequest): Promise<OrchestratorControlResponse>;
  /** Lead call that reads what a check concludes which did not state its verdict; without it, the words in it decide. */
  readVerdict?(req: OrchestratorControlRequest): Promise<OrchestratorControlResponse>;
  runExecutor(req: ExecutorRunRequest): Promise<ExecutorRunResult>;
  /**
   * Runs a program an agent wrote as its answer, cut off from files, network and processes. Without it, agents are
   * not offered to compute.
   */
  runProgram?(req: ProgramRunRequest): Promise<ProgramRunResult>;
  onUpdate(view: OrchestratorRunView): void;
  /**
   * `durable`: this state must outlast a power cut, because something outside it has changed with it. Rejects if it
   * cannot be stored any more, so that the change goes back.
   */
  onCheckpoint(view: OrchestratorRunView, options?: { durable?: boolean }): Promise<void>;
  now(): number;
  log?(message: string): void;
  /** Optional live change event channel for mid-run evidence/assumption/requirement/permission updates. */
  changeSource?: OrchestratorChangeSource;
  /** Optional callback invoked immediately when live permissions change mid-run. */
  onPermissionChange?(access: OrchestratorWorkspaceAccess): void;
  /** Optional lightweight freshness probe for POrchestra-style canary checks. */
  probePremise?(
    premise: OrchestratorPremise,
    signal: AbortSignal,
  ): Promise<{ fresh: boolean; newDigest?: string; changed?: boolean; costTokens?: number; durationMs?: number; supported?: boolean }>;
  /** Optional mutable cross-episode state for online Adaptive VoI hedging across runs. */
  policyState?: AdaptiveHedgeControllerState;
  /** Optional transactional workspace & E_strict Harbor manager (injected by @ancilla/server). */
  txnManager?: WorkspaceTxnManager;
  /** Optional absolute path to the canonical workspace root when transactional isolation is enabled. */
  repoRoot?: string | null;
  /** Release and await teardown of a warm micro-loop session lease before removing its worktree. */
  releaseWarmSession?(warmLeaseKey: string): Promise<void>;
  /** Persist an immutable E_strict / E_candidate Harbor execution record. */
  recordHarborRun?(record: OrchestratorHarborRunRecord): void;
  /** Read historical calibration statistics for a provider/model/domain key. */
  getCalibration?(key: string): OrchestratorCalibrationRecord | null;
  /** Update historical calibration statistics after verified or Harbor-checked completion. */
  recordCalibration?(update: OrchestratorCalibrationUpdate): void;
  /** Append a discrete graph-transition event to the durable event log. */
  onEvent?(kind: string, payload: Record<string, unknown>): void;
  /** Emit an E_strict-verified procedural skill candidate for background distillation. */
  recordVerifiedSkill?(candidate: VerifiedSkillCandidate): void;
  /** Optional cluster placement coordinator (Design B lease- & reservation-aware push). */
  placementCoordinator?: PlacementCoordinator | null;
}

export interface OrchestratorEngineOutcome {
  status: "completed" | "partial" | "failed" | "cancelled";
  view: OrchestratorRunView;
  synthesis: string | null;
  failure: string | null;
}

export const DEFAULT_ORCHESTRATOR_LIMITS = {
  maxWaves: 4,
  minWaves: 1,
  maxWavesCeiling: 12,
  maxParallel: 4,
  minParallel: 1,
  maxParallelCeiling: 8,
  maxExecutors: 8,
  executorTimeoutMs: 6 * 60_000,
  orchestratorTimeoutMs: 3 * 60_000,
  maxPromptChars: 32_000,
} as const;

export function makeModelRefKey(providerId: ProviderId, accountId: string | null, modelId: string): string {
  return `${providerId}::${accountId ?? ""}::${modelId}`;
}

export function normalizeOrchestratorConfig(
  raw: Partial<OrchestratorConfig> & Pick<OrchestratorConfig, "orchestrator" | "executors">,
  hasWorkspace: boolean,
): OrchestratorConfig {
  const strategy: OrchestratorStrategy =
    raw.strategy === "emergent-convergence" ||
    raw.strategy === "repair-aware" ||
    raw.strategy === "parallel-consensus" ||
    raw.strategy === "pipeline-verify" ||
    raw.strategy === "fast-delegate"
      ? raw.strategy
      : "adaptive";
  const verificationPolicy: OrchestratorVerificationPolicy =
    raw.verificationPolicy === "strict" || raw.verificationPolicy === "off" ? raw.verificationPolicy : "auto";
  const rawAccess = raw.workspaceAccess;
  const workspaceAccess: OrchestratorWorkspaceAccess = !hasWorkspace
    ? "read-only"
    : rawAccess === "read-only" || rawAccess === "full"
      ? rawAccess
      : "workspace-write";
  const maxWaves = Math.max(
    DEFAULT_ORCHESTRATOR_LIMITS.minWaves,
    Math.min(
      DEFAULT_ORCHESTRATOR_LIMITS.maxWavesCeiling,
      typeof raw.maxWaves === "number" && Number.isFinite(raw.maxWaves)
        ? Math.trunc(raw.maxWaves)
        : strategy === "fast-delegate"
          ? 1
          : strategy === "emergent-convergence" || strategy === "repair-aware"
            ? 6
            : DEFAULT_ORCHESTRATOR_LIMITS.maxWaves,
    ),
  );
  const maxParallel = Math.max(
    DEFAULT_ORCHESTRATOR_LIMITS.minParallel,
    Math.min(
      DEFAULT_ORCHESTRATOR_LIMITS.maxParallelCeiling,
      typeof raw.maxParallel === "number" && Number.isFinite(raw.maxParallel)
        ? Math.trunc(raw.maxParallel)
        : DEFAULT_ORCHESTRATOR_LIMITS.maxParallel,
    ),
  );
  const executorTimeoutMs =
    typeof raw.executorTimeoutMs === "number" && Number.isFinite(raw.executorTimeoutMs) && raw.executorTimeoutMs >= 15_000
      ? Math.min(30 * 60_000, Math.trunc(raw.executorTimeoutMs))
      : DEFAULT_ORCHESTRATOR_LIMITS.executorTimeoutMs;
  const orchestratorTimeoutMs =
    typeof raw.orchestratorTimeoutMs === "number" && Number.isFinite(raw.orchestratorTimeoutMs) && raw.orchestratorTimeoutMs >= 15_000
      ? Math.min(15 * 60_000, Math.trunc(raw.orchestratorTimeoutMs))
      : DEFAULT_ORCHESTRATOR_LIMITS.orchestratorTimeoutMs;

  const executionRegime: OrchestratorExecutionRegime | undefined =
    raw.executionRegime === "auto" ||
    raw.executionRegime === "direct-single" ||
    raw.executionRegime === "peer-handoff" ||
    raw.executionRegime === "coordinated-team"
      ? raw.executionRegime
      : strategy === "repair-aware"
        ? "auto"
        : undefined;
  const recoveryPolicy: OrchestratorRecoveryPolicy | undefined =
    raw.recoveryPolicy === "off" ||
    raw.recoveryPolicy === "restart" ||
    raw.recoveryPolicy === "local-repair" ||
    raw.recoveryPolicy === "adaptive"
      ? raw.recoveryPolicy
      : strategy === "repair-aware"
        ? "adaptive"
        : undefined;
  const hedgePolicy: OrchestratorHedgePolicy | undefined =
    raw.hedgePolicy === "off" ||
    raw.hedgePolicy === "static-anticipatory" ||
    raw.hedgePolicy === "proactive-canary" ||
    raw.hedgePolicy === "adaptive-voi"
      ? raw.hedgePolicy
      : strategy === "repair-aware"
        ? "adaptive-voi"
        : undefined;
  const restartBlastRadiusThreshold =
    typeof raw.restartBlastRadiusThreshold === "number" && Number.isFinite(raw.restartBlastRadiusThreshold)
      ? Math.max(0.25, Math.min(1.0, raw.restartBlastRadiusThreshold))
      : undefined;
  const txnIsolation: OrchestratorConfig["txnIsolation"] =
    raw.txnIsolation === "auto" || raw.txnIsolation === "worktree" || raw.txnIsolation === "off"
      ? raw.txnIsolation
      : undefined;
  const harborPolicy: OrchestratorConfig["harborPolicy"] =
    raw.harborPolicy === "auto" || raw.harborPolicy === "strict" || raw.harborPolicy === "off"
      ? raw.harborPolicy
      : undefined;
  const harborTestCommand = Array.isArray(raw.harborTestCommand)
    ? raw.harborTestCommand.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map((s) => s.trim())
    : undefined;
  const warmMicroLoopMaxTurns =
    typeof raw.warmMicroLoopMaxTurns === "number" && Number.isFinite(raw.warmMicroLoopMaxTurns)
      ? Math.max(0, Math.min(4, Math.trunc(raw.warmMicroLoopMaxTurns)))
      : undefined;
  const maxTotalTokens =
    typeof raw.maxTotalTokens === "number" && Number.isFinite(raw.maxTotalTokens) && raw.maxTotalTokens > 0
      ? Math.trunc(raw.maxTotalTokens)
      : undefined;
  const maxCostUsd =
    typeof raw.maxCostUsd === "number" && Number.isFinite(raw.maxCostUsd) && raw.maxCostUsd > 0
      ? Number(raw.maxCostUsd)
      : undefined;

  const usedAgentKeys = new Set<string>();
  const normalizedExecutors = raw.executors.slice(0, DEFAULT_ORCHESTRATOR_LIMITS.maxExecutors).map((ex, idx) => {
    let key = ex.agentKey?.trim() || `exec_${idx + 1}`;
    if (usedAgentKeys.has(key)) {
      let n = idx + 1;
      while (usedAgentKeys.has(`exec_${n}`)) n += 1;
      key = `exec_${n}`;
    }
    usedAgentKeys.add(key);
    return {
      agentKey: key,
      providerId: ex.providerId,
      accountId: ex.accountId ?? null,
      modelId: ex.modelId.trim(),
      ...(ex.role !== undefined ? { role: ex.role } : {}),
      ...(ex.executionMode !== undefined ? { executionMode: ex.executionMode } : {}),
      ...(ex.reasoningEffort !== undefined ? { reasoningEffort: ex.reasoningEffort } : {}),
    };
  });

  return {
    orchestrator: {
      providerId: raw.orchestrator.providerId,
      accountId: raw.orchestrator.accountId ?? null,
      modelId: raw.orchestrator.modelId.trim(),
      ...(raw.orchestrator.reasoningEffort !== undefined ? { reasoningEffort: raw.orchestrator.reasoningEffort } : {}),
    },
    executors: normalizedExecutors,
    strategy,
    verificationPolicy,
    workspaceAccess,
    maxWaves,
    maxParallel,
    executorTimeoutMs,
    orchestratorTimeoutMs,
    ...(executionRegime !== undefined ? { executionRegime } : {}),
    ...(recoveryPolicy !== undefined ? { recoveryPolicy } : {}),
    ...(hedgePolicy !== undefined ? { hedgePolicy } : {}),
    ...(restartBlastRadiusThreshold !== undefined ? { restartBlastRadiusThreshold } : {}),
    ...(typeof raw.correlationAware === "boolean" ? { correlationAware: raw.correlationAware } : {}),
    ...(typeof raw.dependencyAudit === "boolean" ? { dependencyAudit: raw.dependencyAudit } : {}),
    ...(typeof raw.epochFencing === "boolean" ? { epochFencing: raw.epochFencing } : {}),
    ...(txnIsolation !== undefined ? { txnIsolation } : {}),
    ...(harborPolicy !== undefined ? { harborPolicy } : {}),
    ...(harborTestCommand && harborTestCommand.length > 0 ? { harborTestCommand } : {}),
    ...(warmMicroLoopMaxTurns !== undefined ? { warmMicroLoopMaxTurns } : {}),
    ...(typeof raw.allowUntrustedAcpWrites === "boolean" ? { allowUntrustedAcpWrites: raw.allowUntrustedAcpWrites } : {}),
    ...(maxTotalTokens !== undefined ? { maxTotalTokens } : {}),
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
  };
}
