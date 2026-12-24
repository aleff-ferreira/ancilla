import type { ProviderIsolationTier } from "../providers/types.js";
import type { ChangedFiles } from "./versions.js";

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
  /** What the test command reported as ANCILLA_METRIC_SCORE, or else the share of tests that passed. */
  objectiveScore?: number | null;
  digest: string;
  /** What the tests themselves show, whatever else changed in the project while they ran. */
  testStatus?: HarborStatus;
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
  /** In a git project, an index that matches the project as the run found it: it tells which files changed since. */
  baseIndex?: string | null;
  /**
   * In a plain folder, a copy of the project as the run found it. In a git project, the run's own repository, which
   * reads the user's and holds everything that is recorded for the run.
   */
  baseDir?: string | null;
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
  /** What the agent wrote that never reaches the project, because git ignores it or it holds secrets or build output. */
  leftOut?: string[];
  /** Files among the changes that git ignores, or that may hold secrets, and that the agent has handed over on purpose. */
  handedOver?: string[];
  /** Submodules and committed packages that the agent has worked in. That stays in its copy, and is always to be told. */
  notCarried?: string[];
  /** Packages that the agent has installed and the project does not have. */
  installed?: string[];
  /** The agent committed, or made a branch, a tag or a repository. Its copy has a history of its own, so that ends there. */
  usedGit?: boolean;
  /** Used in nongit-shadow mode for promotion without git apply: relative path -> UTF-8/base64 payload or null for deletion. */
  shadowChanges?: Array<{
    relPath: string;
    action: "modify" | "add" | "delete";
    contentBase64: string | null;
    executable?: boolean;
    /** The file went along with its folder. */
    folderGone?: boolean;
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

/** A server that an agent had left running in its copy, and that has ended with it. */
export interface EndedServer {
  command: string;
  ports: number[];
}

export interface PromotionResult {
  promoted: boolean;
  filesPromoted: string[];
  conflicts: string[];
  reason?: string;
  /**
   * Files of the user's as they were, because they held something that is neither in git nor in the result, such as
   * output of notebook cells that have changed.
   */
  before?: { folder: string; files: string[] };
}

export interface PromotionOptions {
  stripBaselineTests?: boolean;
  /**
   * Called when everything is in place, to record it. If it fails, or the process ends before it has recorded
   * anything, the project goes back to what it was: so the record and the project always agree.
   */
  whenApplied?: () => Promise<void>;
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
    /** The request is about what the user has in git's stash, which agents do not get to see otherwise. */
    showStash?: boolean;
    signal?: AbortSignal;
  }): Promise<TxnRunHandle>;
  acquireWorktree(run: TxnRunHandle, slot: string): Promise<TxnWorktreeLease>;
  /** Collects what an agent has made of its copy. Once `signal` is aborted, that may only take a moment. */
  extractCandidatePatch(run: TxnRunHandle, lease: TxnWorktreeLease, signal?: AbortSignal): Promise<CandidatePatchBundle>;
  snapshotHostIntegrity(repoRoot: string): Promise<HostIntegritySnapshot>;
  /** What a candidate makes of every file it changes, so that equal results are recognised without a model. */
  changedFiles?(run: TxnRunHandle, candidate: CandidatePatchBundle): Promise<ChangedFiles>;
  /**
   * Prepares a fresh worktree for settling versions: `start` is applied to it as ordinary uncommitted edits, and
   * each entry of `others` gets a folder with the listed files as that version left them, next to its whole patch.
   * The folders lie in the worktree's private folder, which no patch ever includes. Returns their relative paths.
   */
  layOutVersions?(
    run: TxnRunHandle,
    lease: TxnWorktreeLease,
    start: CandidatePatchBundle | null,
    others: ReadonlyArray<{ name: string; candidate: CandidatePatchBundle | null; files: readonly string[] }>,
  ): Promise<string[]>;
  verifyHostIntegrity(repoRoot: string, before: HostIntegritySnapshot): Promise<HostIntegrityCheckResult>;
  runHarborCheck(spec: HarborCheckSpec): Promise<HarborCheckOutcome>;
  checkMergeCompatibility(run: TxnRunHandle, candidates: readonly CandidatePatchBundle[]): Promise<MergeCompatibilityResult>;
  promoteCandidate(
    run: TxnRunHandle,
    candidate: CandidatePatchBundle,
    options?: PromotionOptions,
  ): Promise<PromotionResult>;
  /** Saves a result that could not be applied where the user finds it, and returns the folder. */
  keepResult?(run: TxnRunHandle, candidate: CandidatePatchBundle): Promise<string>;
  /** Atomically merges and promotes a compatible batch of wave candidates (including non-overlapping same-file edits). */
  promoteBatch?(
    run: TxnRunHandle,
    candidates: readonly CandidatePatchBundle[],
    options?: PromotionOptions,
  ): Promise<PromotionResult>;
  /** Re-snapshots M's updated working tree for subsequent waves while preserving the original Wave-0 immutable Vault. */
  refreshBaseSnapshot?(run: TxnRunHandle, signal?: AbortSignal): Promise<TxnRunHandle>;
  releaseWorktree(lease: TxnWorktreeLease): Promise<EndedServer[]>;
  endRun(run: TxnRunHandle): Promise<void>;
  /** Tidies up after a crash. `wasApplied` tells whether a run's record says that its changes are in the project. */
  reapOrphanedLeases(wasApplied?: (runId: string) => boolean): Promise<{ reaped: number; failed: number }>;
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
