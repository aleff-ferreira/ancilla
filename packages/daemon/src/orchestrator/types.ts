import type { ProviderId } from "../providers/types.js";
import type { ReasoningEffort } from "../sessions.js";
import type { TokenUsage } from "../research/types.js";

export type ExecutorMode = "workspace-write" | "read-only" | "pure-inference" | "visual";
export type OrchestratorStrategy =
  | "adaptive"
  | "emergent-convergence"
  | "parallel-consensus"
  | "pipeline-verify"
  | "fast-delegate";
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

export interface OrchestratorHardwareInfo {
  gpuCount: number;
  totalGpuVramMiB: number;
  gpus: Array<{
    index: number;
    name: string;
    memoryUsedMiB: number;
    memoryTotalMiB: number;
  }>;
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
  | "executing"
  | "verifying"
  | "refining"
  | "debating"
  | "synthesizing"
  | "done";

export interface OrchestratorMissionItem {
  id: string;
  label: string;
  status: "pending" | "in-progress" | "verified" | "blocked";
  evidenceArtifactIds?: string[];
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
  filesModified: string[];
  mediaMarkdown: string[];
  uncertainties: string[];
  confidence: "high" | "medium" | "low" | null;
  certainty?: OrchestratorCertaintyMetrics | null;
  verdict: VerificationVerdict | null;
  verifiedArtifactId: string | null;
  perspective?: string | null;
  salvagedPartial?: boolean;
  createdAt: string;
}

export interface OrchestratorDispatchRecord {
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
  verifyArtifactId: string | null;
  expectedOutput: string | null;
  perspective?: string | null;
  retried?: boolean;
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
  kind: "dispatch" | "verify" | "refine" | "debate";
  goal: string;
  orchestratorThought: string;
  startedAt: string;
  endedAt: string | null;
  dispatches: OrchestratorDispatchRecord[];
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
  missionChecklist?: OrchestratorMissionItem[];
  hypotheses?: OrchestratorHypothesis[];
  synthesis: string | null;
  synthesisPath: string | null;
  failure: string | null;
  usage: TokenUsage;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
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
  verifyArtifactId: string | null;
  expectedOutput: string | null;
  perspective?: string | null;
}

export interface OrchestratorWaveDecision {
  thought: string;
  action: "dispatch" | "verify" | "refine" | "debate" | "synthesize";
  waveGoal: string;
  dispatches: PlannedDispatch[];
  synthesisGuidance: string | null;
  missionChecklist?: OrchestratorMissionItem[];
  hypotheses?: OrchestratorHypothesis[];
  convergenceAssessment?: string | null;
}

export interface OrchestratorControlRequest {
  kind: "plan" | "synthesize";
  prompt: string;
  orchestrator: CompiledOrchestratorSpec;
  timeoutMs: number;
  signal: AbortSignal;
  expectJsonSchema?: boolean;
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

export interface ExecutorRunRequest {
  runId: string;
  wave: number;
  dispatchId: string;
  executor: CompiledExecutorSpec;
  mode: ExecutorMode;
  workspaceAccess: OrchestratorWorkspaceAccess;
  taskTitle: string;
  prompt: string;
  rawInstructions: string;
  inputMedia?: readonly string[];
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
  mediaMarkdown?: string[];
  filesModified?: string[];
  certainty?: OrchestratorCertaintyMetrics | null;
  partialText?: string;
  toolTrace?: string[];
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
}

export interface OrchestratorEngineDeps {
  callOrchestrator(req: OrchestratorControlRequest): Promise<OrchestratorControlResponse>;
  runExecutor(req: ExecutorRunRequest): Promise<ExecutorRunResult>;
  onUpdate(view: OrchestratorRunView): void;
  onCheckpoint(view: OrchestratorRunView): Promise<void>;
  now(): number;
  log?(message: string): void;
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
          : strategy === "emergent-convergence"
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
  };
}
