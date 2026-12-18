import type { ProviderIsolationTier } from "../providers/types.js";

export type WorkspaceTxnMode = "git-worktree" | "nongit-shadow" | "degraded-in-place";

export type HarborStatus = "passed" | "failed" | "tampered" | "skipped" | "error";

export type HarborStage = "E_strict" | "E_candidate";

export type TaintTag = "trusted:user" | "trusted:workspace" | `external:${string}`;

export interface HarborVerificationSummary {
  id: string;
  stage: HarborStage;
  status: HarborStatus;
  isolationTier: ProviderIsolationTier;
  exitCode: number | null;
  executedTests: number | null;
  passedTests: number | null;
  baselineTests: number | null;
  tamperedPaths: string[];
  suspiciousTestPatterns?: string[];
  hostEscapeDetected: boolean;
  durationMs: number;
  command: string[];
  outputExcerpt?: string;
  objectiveScore?: number | null;
  metricDelta?: number | null;
  digest: string;
}

export interface OrchestratorBudgetLedger {
  maxTotalTokens: number | null;
  maxCostUsd: number | null;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  estimatedCostUsd: number;
  exceeded: boolean;
  exceededReason: string | null;
}

export interface HostIntegritySnapshot {
  mode: "git" | "nongit";
  capturedAt: string;
  gitHead: string | null;
  gitStatusHash: string | null;
  gitIndexHash: string | null;
  nodeModulesLockHash: string | null;
  nodeModulesMtimeDigest: string | null;
  fileManifestHash: string | null;
}

export interface HostIntegrityCheckResult {
  intact: boolean;
  violations: string[];
}

export interface TxnRunHandle {
  runId: string;
  repoRoot: string;
  txnMode: WorkspaceTxnMode;
  gitCommonDir: string | null;
  baseCommit: string | null;
  baseTree: string | null;
  vaultDir: string | null;
  baselineTestManifest: Record<string, string>;
  baselineTestCount: number | null;
  baselinePackageScriptsDigest: string | null;
  /** Baseline `"scripts"` digests for root + workspace subpackage `package.json` files pinned under E_strict. */
  baselinePackageScriptsMap?: Record<string, { digest: string; scripts: Record<string, unknown> }>;
  baselineFileHashes: Record<string, string> | null;
  isPnpm: boolean;
  createdAt: string;
}

export interface TxnWorktreeLease {
  leaseId: string;
  runId: string;
  slot: string;
  worktreePath: string;
  tmpDir: string;
  txnMode: WorkspaceTxnMode;
  linksManifest: string[];
  preserveSymlinks: boolean;
  allowedReadOnlyLinkRoots: string[];
  createdAt: string;
}

export interface CandidatePatchBundle {
  leaseId: string;
  slot: string;
  filesModified: string[];
  filesAdded: string[];
  filesDeleted: string[];
  patchBytes: string;
  nonTestPatchBytes: string;
  candidateTree: string | null;
  /** Git tree SHA for candidate with baseline test paths reverted to baseTree (used for E_strict batch merge). */
  nonTestCandidateTree?: string | null;
  touchedBaselineTests: string[];
  suspiciousTestPatterns: string[];
  diffHash: string;
  /** Used in nongit-shadow mode for promotion without git apply: relative path -> UTF-8/base64 payload or null for deletion. */
  shadowChanges?: Array<{
    relPath: string;
    action: "modify" | "add" | "delete";
    contentBase64: string | null;
  }>;
}

export interface HarborCheckSpec {
  run: TxnRunHandle;
  candidate: CandidatePatchBundle;
  stage: HarborStage;
  command?: readonly string[];
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface HarborCheckOutcome extends HarborVerificationSummary {}

export interface PromotionResult {
  promoted: boolean;
  filesPromoted: string[];
  conflicts: string[];
  reason?: string;
}

export interface MergeCompatibilityResult {
  compatible: boolean;
  conflicts: string[];
}

export interface WorkspaceTxnManager {
  beginRun(params: {
    runId: string;
    repoRoot: string;
    preferredMode?: "auto" | WorkspaceTxnMode;
    baselineTestCommand?: readonly string[];
    signal?: AbortSignal;
  }): Promise<TxnRunHandle>;
  acquireWorktree(run: TxnRunHandle, slot: string): Promise<TxnWorktreeLease>;
  extractCandidatePatch(run: TxnRunHandle, lease: TxnWorktreeLease): Promise<CandidatePatchBundle>;
  snapshotHostIntegrity(repoRoot: string): Promise<HostIntegritySnapshot>;
  verifyHostIntegrity(repoRoot: string, before: HostIntegritySnapshot): Promise<HostIntegrityCheckResult>;
  runHarborCheck(spec: HarborCheckSpec): Promise<HarborCheckOutcome>;
  checkMergeCompatibility(run: TxnRunHandle, candidates: readonly CandidatePatchBundle[]): Promise<MergeCompatibilityResult>;
  promoteCandidate(
    run: TxnRunHandle,
    candidate: CandidatePatchBundle,
    options?: { stripBaselineTests?: boolean },
  ): Promise<PromotionResult>;
  /** Atomically merges and promotes a compatible batch of wave candidates (including non-overlapping same-file edits). */
  promoteBatch?(
    run: TxnRunHandle,
    candidates: readonly CandidatePatchBundle[],
    options?: { stripBaselineTests?: boolean },
  ): Promise<PromotionResult>;
  /** Re-snapshots M's updated working tree for subsequent waves while preserving the original Wave-0 immutable Vault. */
  refreshBaseSnapshot?(run: TxnRunHandle, signal?: AbortSignal): Promise<TxnRunHandle>;
  releaseWorktree(lease: TxnWorktreeLease): Promise<void>;
  endRun(run: TxnRunHandle): Promise<void>;
  reapOrphanedLeases(): Promise<{ reaped: number; failed: number }>;
  isBwrapAvailable(): boolean;
}

export interface OrchestratorTxnLeaseRecord {
  leaseId: string;
  runId: string;
  repoRoot: string;
  gitCommonDir: string | null;
  txnMode: WorkspaceTxnMode;
  worktreePath: string;
  linksManifest: string[];
  baseCommit: string | null;
  status: "active" | "releasing" | "cleaned" | "orphan-failed";
  createdAt: string;
  cleanedAt: string | null;
}

export interface OrchestratorHarborRunRecord {
  id: string;
  runId: string;
  artifactId: string;
  stage: HarborStage;
  isolationTier: ProviderIsolationTier;
  status: HarborStatus;
  exitCode: number | null;
  executedTests: number | null;
  passedTests: number | null;
  baselineTests: number | null;
  tamperedPaths: string[];
  hostEscapeDetected: boolean;
  durationMs: number;
  createdAt: string;
}

export interface OrchestratorCalibrationRecord {
  key: string;
  attempts: number;
  harborPasses: number;
  brierSum: number;
  meanTokens: number;
  updatedAt: string;
}

export interface OrchestratorCalibrationUpdate {
  key: string;
  passed: boolean;
  predictedConfidence: number;
  tokens: number;
  updatedAt: string;
}

export interface OrchestratorEventRecord {
  runId: string;
  seq: number;
  kind: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface VerifiedSkillCandidate {
  runId: string;
  sessionId: string;
  repoRoot: string | null;
  prompt: string;
  strategy: string;
  topologyId: string;
  harborDigest: string;
  isolationTier: ProviderIsolationTier;
  verifiedChecks: string[];
  steps: Array<{ title: string; stepKind?: string; prompt?: string | null; verifier?: unknown }>;
  createdAt: string;
}
