import { createHash } from "node:crypto";
import type {
  AdaptiveHedgeControllerState,
  ArtifactJustification,
  ArtifactValidityState,
  CompiledExecutorSpec,
  ExecutorMode,
  OrchestratorArtifact,
  OrchestratorChangeEvent,
  OrchestratorChangeSource,
  OrchestratorConfig,
  OrchestratorCostBreakdown,
  OrchestratorCostCategory,
  OrchestratorExecutionRegime,
  OrchestratorHedgePolicy,
  OrchestratorPremise,
  OrchestratorRecoveryAction,
  OrchestratorRecoveryDecisionRecord,
  OrchestratorResilienceSummary,
  OrchestratorTaskProfile,
  OrchestratorTeamBlueprint,
  OrchestratorWorkspaceAccess,
} from "./types.js";

const DEFAULT_RESTART_BLAST_RADIUS = 0.62;
const DEFAULT_VOI_SAFETY_MARGIN = 1.25;
const DEFAULT_CANARY_SAFETY_MARGIN = 1.5;
const DEFAULT_CORRELATION_CUTOFF = 0.35;
const PRIOR_DECAY = 0.85;

export function normalizeWorkspacePath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/{2,}/g, "/")
    .toLowerCase();
}

function workspaceAccessRank(access: OrchestratorWorkspaceAccess): number {
  return access === "full" ? 2 : access === "workspace-write" ? 1 : 0;
}

function parseWorkspaceAccess(raw: string | undefined): OrchestratorWorkspaceAccess | null {
  if (raw === "read-only" || raw === "workspace-write" || raw === "full") return raw;
  return null;
}

export function createEmptyCostBreakdown(): OrchestratorCostBreakdown {
  return {
    primaryTokens: 0,
    preparationTokens: 0,
    canaryTokens: 0,
    repairTokens: 0,
    verificationTokens: 0,
    coordinationTokens: 0,
    restartTokens: 0,
    wastedStaleTokens: 0,
    totalTokens: 0,
    primaryCalls: 0,
    preparationCalls: 0,
    canaryCalls: 0,
    repairCalls: 0,
    verificationCalls: 0,
    coordinationCalls: 0,
    restartCalls: 0,
    wastedStaleCalls: 0,
    abortedStaleCalls: 0,
    duplicateCallsBlocked: 0,
    staleCommitsBlocked: 0,
    lateCommitsAdmitted: 0,
    survivedViaAltCount: 0,
    earlyCutoffCount: 0,
    implicitDepsCaught: 0,
  };
}

const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_HEDGE_STATE_ENTRIES = 256;
const MAX_HEDGE_COUNTER = 1_000_000_000;

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isSafeRecordKey(key: string, maxLen: number): boolean {
  return key.length > 0 && key.length <= maxLen && !FORBIDDEN_RECORD_KEYS.has(key);
}

function getOwnValue<T>(rec: Record<string, T> | undefined, key: string): T | undefined {
  if (!rec || !hasOwn(rec, key)) return undefined;
  return rec[key];
}

function setSafeValue<T>(rec: Record<string, T>, key: string, value: T, maxLen = 240): void {
  if (!isSafeRecordKey(key, maxLen)) return;
  Object.defineProperty(rec, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export function createInitialHedgeState(): AdaptiveHedgeControllerState {
  return {
    premiseHazard: {},
    groupCorrelation: {},
    hedgesBought: 0,
    hedgesUsed: 0,
    hedgesWasted: 0,
    consecutiveWastedHedges: 0,
    phStat: 0,
    hedgingSuspended: false,
    cooldownRemaining: 0,
    episodesObserved: 0,
  };
}

/**
 * Validates and sanitizes a serialized `AdaptiveHedgeControllerState` (e.g. hydrated from SQLite).
 * Returns `null` when the payload is structurally invalid or corrupted so callers fall back
 * cleanly to `createInitialHedgeState()`.
 */
export function parseHedgeControllerState(raw: unknown): AdaptiveHedgeControllerState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;

  const knownKeys = [
    "premiseHazard",
    "groupCorrelation",
    "hedgesBought",
    "hedgesUsed",
    "hedgesWasted",
    "consecutiveWastedHedges",
    "phStat",
    "hedgingSuspended",
    "cooldownRemaining",
    "episodesObserved",
  ] as const;
  if (!knownKeys.some((k) => Object.prototype.hasOwnProperty.call(rec, k))) {
    return null;
  }

  const readNonNegInt = (field: string): number | null => {
    if (!Object.prototype.hasOwnProperty.call(rec, field) || rec[field] === undefined) return 0;
    const v = rec[field];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return null;
    return Math.min(MAX_HEDGE_COUNTER, Math.trunc(v));
  };

  const readNonNegFloat = (field: string): number | null => {
    if (!Object.prototype.hasOwnProperty.call(rec, field) || rec[field] === undefined) return 0;
    const v = rec[field];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return null;
    return Math.min(MAX_HEDGE_COUNTER, v);
  };

  const hedgesBought = readNonNegInt("hedgesBought");
  const hedgesUsed = readNonNegInt("hedgesUsed");
  const hedgesWasted = readNonNegInt("hedgesWasted");
  const consecutiveWastedHedges = readNonNegInt("consecutiveWastedHedges");
  const cooldownRemaining = readNonNegInt("cooldownRemaining");
  const episodesObserved = readNonNegInt("episodesObserved");
  const phStat = readNonNegFloat("phStat");
  if (
    hedgesBought === null ||
    hedgesUsed === null ||
    hedgesWasted === null ||
    consecutiveWastedHedges === null ||
    cooldownRemaining === null ||
    episodesObserved === null ||
    phStat === null
  ) {
    return null;
  }

  if (
    Object.prototype.hasOwnProperty.call(rec, "hedgingSuspended") &&
    rec["hedgingSuspended"] !== undefined &&
    typeof rec["hedgingSuspended"] !== "boolean"
  ) {
    return null;
  }
  const hedgingSuspended = rec["hedgingSuspended"] === true;

  const premiseHazard: Record<string, { alpha: number; beta: number }> = {};
  if (Object.prototype.hasOwnProperty.call(rec, "premiseHazard") && rec["premiseHazard"] !== undefined) {
    const rawHazard = rec["premiseHazard"];
    if (!rawHazard || typeof rawHazard !== "object" || Array.isArray(rawHazard)) return null;
    const validEntries: Array<[string, { alpha: number; beta: number }]> = [];
    for (const [k, v] of Object.entries(rawHazard as Record<string, unknown>)) {
      if (!k || k.length > 160 || FORBIDDEN_RECORD_KEYS.has(k)) continue;
      if (!v || typeof v !== "object" || Array.isArray(v)) return null;
      const entry = v as Record<string, unknown>;
      const alpha = entry["alpha"];
      const beta = entry["beta"];
      if (
        typeof alpha !== "number" ||
        !Number.isFinite(alpha) ||
        alpha < 0 ||
        typeof beta !== "number" ||
        !Number.isFinite(beta) ||
        beta < 0
      ) {
        return null;
      }
      validEntries.push([k, { alpha, beta }]);
    }
    validEntries.sort((a, b) => b[1].alpha + b[1].beta - (a[1].alpha + a[1].beta));
    for (const [k, val] of validEntries.slice(0, MAX_HEDGE_STATE_ENTRIES)) {
      premiseHazard[k] = val;
    }
  }

  const groupCorrelation: Record<string, { coFail: number; total: number }> = {};
  if (Object.prototype.hasOwnProperty.call(rec, "groupCorrelation") && rec["groupCorrelation"] !== undefined) {
    const rawCorr = rec["groupCorrelation"];
    if (!rawCorr || typeof rawCorr !== "object" || Array.isArray(rawCorr)) return null;
    const validEntries: Array<[string, { coFail: number; total: number }]> = [];
    for (const [k, v] of Object.entries(rawCorr as Record<string, unknown>)) {
      if (!k || k.length > 240 || FORBIDDEN_RECORD_KEYS.has(k)) continue;
      if (!v || typeof v !== "object" || Array.isArray(v)) return null;
      const entry = v as Record<string, unknown>;
      const coFail = entry["coFail"];
      const total = entry["total"];
      if (
        typeof coFail !== "number" ||
        !Number.isFinite(coFail) ||
        coFail < 0 ||
        typeof total !== "number" ||
        !Number.isFinite(total) ||
        total < 0
      ) {
        return null;
      }
      validEntries.push([k, { coFail: Math.min(coFail, total), total }]);
    }
    validEntries.sort((a, b) => b[1].total - a[1].total);
    for (const [k, val] of validEntries.slice(0, MAX_HEDGE_STATE_ENTRIES)) {
      groupCorrelation[k] = val;
    }
  }

  return {
    premiseHazard,
    groupCorrelation,
    hedgesBought,
    hedgesUsed,
    hedgesWasted,
    consecutiveWastedHedges,
    phStat,
    hedgingSuspended,
    cooldownRemaining,
    episodesObserved,
  };
}

/**
 * Thread-safe event-loop channel for pushing live mid-run evidence, assumption,
 * requirement, or permission change events into an active orchestrator run.
 */
export class OrchestratorChangeChannel implements OrchestratorChangeSource {
  private readonly listeners = new Set<(event: OrchestratorChangeEvent) => void>();
  private readonly pending: OrchestratorChangeEvent[] = [];
  private readonly seenIds = new Set<string>();

  push(event: OrchestratorChangeEvent): boolean {
    if (this.seenIds.has(event.eventId)) return false;
    this.seenIds.add(event.eventId);
    if (this.listeners.size === 0) {
      this.pending.push(event);
      return true;
    }
    for (const listener of [...this.listeners]) {
      listener(event);
    }
    return true;
  }

  subscribe(listener: (event: OrchestratorChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  drainPending(): OrchestratorChangeEvent[] {
    if (this.pending.length === 0) return [];
    return this.pending.splice(0, this.pending.length);
  }
}

export function isArtifactActive(art: Pick<OrchestratorArtifact, "validityState">): boolean {
  const st = art.validityState ?? "valid";
  return st === "valid" || st === "survived-via-alt" || st === "early-cutoff-preserved";
}

export function isArtifactDirty(art: Pick<OrchestratorArtifact, "validityState">): boolean {
  return art.validityState === "invalidated" || art.validityState === "correlated-compromised";
}

/**
 * Computes a deterministic semantic digest for Salsa-style early-cutoff comparison.
 * Two artifacts that reach the same normalized claims/findings and file targets share a digest
 * even if superficial prose or timestamps differ.
 */
export function computeSemanticDigest(params: {
  text: string;
  claims?: readonly string[];
  keyFindings?: readonly string[];
  filesModified?: readonly string[];
  explicitDigest?: string | null;
}): string {
  if (params.explicitDigest && params.explicitDigest.trim()) {
    return params.explicitDigest.trim();
  }
  const basis =
    params.claims && params.claims.length > 0
      ? params.claims
      : params.keyFindings && params.keyFindings.length > 0
        ? params.keyFindings
        : [params.text.slice(0, 1200)];
  const normalizedClaims = basis
    .map((line) => line.toLowerCase().replace(/\s+/g, " ").replace(/[^a-z0-9_./:=<>-]+\s*/g, " ").trim())
    .filter(Boolean)
    .sort();
  const normalizedFiles = [...new Set((params.filesModified ?? []).map((f) => normalizeWorkspacePath(f)).filter(Boolean))].sort();
  const payload = JSON.stringify({ claims: normalizedClaims, files: normalizedFiles });
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

/**
 * Computes an idempotency / deduplication fingerprint for a dispatched action under a specific
 * premise version vector (Async-RBench duplicate suppression).
 */
export function computeActionFingerprint(params: {
  taskTitle: string;
  mode: ExecutorMode;
  premiseSnapshot: Record<string, number>;
  agentKey?: string;
  perspective?: string | null;
  dependsOnArtifacts?: readonly string[];
  verifyArtifactId?: string | null;
  hedgeForArtifactId?: string | null;
  supersedesArtifactId?: string | null;
  targetFiles?: readonly string[];
  explicitKey?: string | null;
  isolatedWorktree?: boolean;
}): string {
  if (params.explicitKey && params.explicitKey.trim()) {
    return createHash("sha256").update(`key:${params.explicitKey.trim()}`).digest("hex").slice(0, 16);
  }
  const sortedPremises = Object.keys(params.premiseSnapshot)
    .sort()
    .map((k) => `${k}@${params.premiseSnapshot[k]}`);
  // In-place workspace-write actions are deduplicated globally by (task, files, premises) to prevent
  // duplicate side effects across workers; isolated worktree writes and read/inference actions include
  // agentKey & perspective so intentional cross-family/multi-lens consensus is preserved while duplicate retries are blocked.
  const includeAgentPerspective = params.mode !== "workspace-write" || params.isolatedWorktree === true;
  const payload = JSON.stringify({
    task: params.taskTitle.trim().toLowerCase().replace(/\s+/g, " "),
    mode: params.mode,
    ...(includeAgentPerspective ? { agent: params.agentKey ?? "", perspective: params.perspective ?? "" } : {}),
    premises: sortedPremises,
    deps: [...(params.dependsOnArtifacts ?? [])].sort(),
    verify: params.verifyArtifactId ?? null,
    hedgeFor: params.hedgeForArtifactId ?? null,
    supersedes: params.supersedesArtifactId ?? null,
    files: [...(params.targetFiles ?? [])].map((f) => normalizeWorkspacePath(f)).filter(Boolean).sort(),
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export function extractFileReferencesFromText(text: string): string[] {
  const matches = text.match(/(?:^|[\s(`"'[])([a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+\.[a-zA-Z0-9]{1,8})(?=$|[\s)`"',:;\]])/g) ?? [];
  const out = new Set<string>();
  for (const raw of matches) {
    const cleaned = raw.trim().replace(/^[(`"'[]+|[)`"',:;\]]+$/g, "");
    if (cleaned && !cleaned.startsWith("http") && !cleaned.includes("..")) {
      out.add(cleaned);
    }
  }
  return [...out];
}

export interface DispatchLease {
  dispatchId: string;
  agentKey: string;
  taskTitle: string;
  mode: ExecutorMode;
  startEpoch: number;
  premiseIds: string[];
  premiseSnapshot: Record<string, number>;
  premiseDigests: Record<string, string>;
  dependsOnArtifacts: string[];
  correlationGroups: string[];
  actionFingerprint: string;
  costCategory: OrchestratorCostCategory;
  hedgeForArtifactId?: string | null;
  supersedesArtifactId?: string | null;
  abortController: AbortController;
}

export interface ChangeImpactReport {
  event: OrchestratorChangeEvent;
  newEpoch: number;
  directlyAffectedIds: string[];
  transitivelyAffectedIds: string[];
  survivedViaAltIds: string[];
  dirtyArtifactIds: string[];
  unaffectedArtifactIds: string[];
  blastRadius: number;
  permissionDowngraded: boolean;
  recommendedAction: "none" | "survive-alt" | "local-repair" | "simplify-single" | "full-restart";
}

export interface CommitAdmissionResult {
  decision: "admit" | "late-admit" | "reject-duplicate" | "reject-stale" | "reject-permission";
  reason: string;
  existingArtifactId?: string;
}

export interface EarlyCutoffReport {
  preservedArtifactIds: string[];
  digestMatched: boolean;
}

export interface ImplicitDependencyAuditReport {
  caughtArtifactIds: string[];
  reasons: Record<string, string>;
}

/**
 * Assumption-based Truth Maintenance System (ATMS) + CAVEAT correlation-domain propagation +
 * Salsa early-cutoff + Async-RBench epoch/duplicate fencing + REVISE implicit dependency auditing.
 */
/** How the ids of events begin that stand for the team's own changes to files. */
const OWN_WRITE_EVENT = "auto-write:";

export class OrchestratorTruthMaintenanceGraph {
  private epoch = 1;
  private effectiveWorkspaceAccess: OrchestratorWorkspaceAccess;
  private readonly premises = new Map<string, OrchestratorPremise>();
  private readonly premiseHistory = new Map<
    string,
    Array<{
      epoch: number;
      version: number;
      digest: string;
      status: OrchestratorPremise["status"];
      correlationGroup: string;
    }>
  >();
  private readonly changeEvents: OrchestratorChangeEvent[] = [];
  private readonly changeEventEpochs = new Map<string, number>();
  private readonly fileLastModified = new Map<string, { epoch: number; wave: number; artifactId: string | null }>();
  private readonly recoveryDecisions: OrchestratorRecoveryDecisionRecord[] = [];
  private readonly compromisedGroups = new Map<string, { epoch: number; reason: string }>();
  private readonly justificationEpoch = new Map<string, number>();
  private readonly justificationDigests = new Map<string, Record<string, string>>();
  private readonly artifacts = new Map<string, OrchestratorArtifact>();
  private readonly committedFingerprints = new Map<
    string,
    { artifactId: string; epoch: number; premiseSnapshot: Record<string, number> }
  >();
  private readonly costBreakdown: OrchestratorCostBreakdown = createEmptyCostBreakdown();
  private readonly correlationAware: boolean;
  private readonly dependencyAudit: boolean;
  private readonly epochFencing: boolean;
  private readonly restartThreshold: number;
  private activeRegime: Exclude<OrchestratorExecutionRegime, "auto"> = "coordinated-team";
  private regimeRationale = "Multi-agent coordinated team selected.";
  private hedgeDriftSuspended = false;

  constructor(opts: {
    workspaceAccess: OrchestratorWorkspaceAccess;
    correlationAware?: boolean;
    dependencyAudit?: boolean;
    epochFencing?: boolean;
    restartBlastRadiusThreshold?: number;
    createdAt: string;
    initialPremises?: readonly OrchestratorPremise[];
    promptDigest?: string;
  }) {
    this.effectiveWorkspaceAccess = opts.workspaceAccess;
    this.correlationAware = opts.correlationAware !== false;
    this.dependencyAudit = opts.dependencyAudit !== false;
    this.epochFencing = opts.epochFencing !== false;
    this.restartThreshold = opts.restartBlastRadiusThreshold ?? DEFAULT_RESTART_BLAST_RADIUS;

    // Seed baseline system premises (mission requirement + workspace permission).
    this.registerPremise({
      id: "req:mission",
      kind: "requirement",
      label: "Primary user objective",
      version: 1,
      epoch: 1,
      status: "valid",
      digest: opts.promptDigest ?? "mission-v1",
      correlationGroup: "req:root",
      updatedAt: opts.createdAt,
    });
    this.registerPremise({
      id: "perm:workspace",
      kind: "permission",
      label: `Workspace access (${opts.workspaceAccess})`,
      version: 1,
      epoch: 1,
      status: "valid",
      digest: opts.workspaceAccess,
      correlationGroup: "perm:workspace",
      updatedAt: opts.createdAt,
    });

    for (const p of opts.initialPremises ?? []) {
      this.registerPremise(p);
    }
  }

  getStateEpoch(): number {
    return this.epoch;
  }

  getWorkspaceAccess(): OrchestratorWorkspaceAccess {
    return this.effectiveWorkspaceAccess;
  }

  setRegime(regime: Exclude<OrchestratorExecutionRegime, "auto">, rationale: string): void {
    this.activeRegime = regime;
    this.regimeRationale = rationale;
  }

  getRegime(): Exclude<OrchestratorExecutionRegime, "auto"> {
    return this.activeRegime;
  }

  setHedgeDriftSuspended(suspended: boolean): void {
    this.hedgeDriftSuspended = suspended;
  }

  getCostBreakdown(): OrchestratorCostBreakdown {
    return { ...this.costBreakdown };
  }

  recordCost(category: OrchestratorCostCategory | "wasted-stale", tokens: number, calls = 1): void {
    const tok = Math.max(0, Math.trunc(tokens));
    const c = Math.max(0, Math.trunc(calls));
    switch (category) {
      case "primary":
        this.costBreakdown.primaryTokens += tok;
        this.costBreakdown.primaryCalls += c;
        break;
      case "preparation":
        this.costBreakdown.preparationTokens += tok;
        this.costBreakdown.preparationCalls += c;
        break;
      case "canary":
        this.costBreakdown.canaryTokens += tok;
        this.costBreakdown.canaryCalls += c;
        break;
      case "repair":
        this.costBreakdown.repairTokens += tok;
        this.costBreakdown.repairCalls += c;
        break;
      case "verification":
        this.costBreakdown.verificationTokens += tok;
        this.costBreakdown.verificationCalls += c;
        break;
      case "coordination":
        this.costBreakdown.coordinationTokens += tok;
        this.costBreakdown.coordinationCalls += c;
        break;
      case "restart":
        this.costBreakdown.restartTokens += tok;
        this.costBreakdown.restartCalls += c;
        break;
      case "wasted-stale":
        this.costBreakdown.wastedStaleTokens += tok;
        this.costBreakdown.wastedStaleCalls += c;
        break;
    }
    this.costBreakdown.totalTokens =
      this.costBreakdown.primaryTokens +
      this.costBreakdown.preparationTokens +
      this.costBreakdown.canaryTokens +
      this.costBreakdown.repairTokens +
      this.costBreakdown.verificationTokens +
      this.costBreakdown.coordinationTokens +
      this.costBreakdown.restartTokens +
      this.costBreakdown.wastedStaleTokens;
  }

  recordDecision(rec: OrchestratorRecoveryDecisionRecord): void {
    this.recoveryDecisions.push(rec);
  }

  recordPreDispatchDuplicateBlocked(): void {
    this.costBreakdown.duplicateCallsBlocked += 1;
  }

  recordPreDispatchStaleBlocked(): void {
    this.costBreakdown.staleCommitsBlocked += 1;
  }

  private recordPremiseHistory(premise: OrchestratorPremise): void {
    const hist = this.premiseHistory.get(premise.id) ?? [];
    const entry = {
      epoch: premise.epoch,
      version: premise.version,
      digest: premise.digest,
      status: premise.status,
      correlationGroup: premise.correlationGroup,
    };
    const last = hist[hist.length - 1];
    if (last && last.epoch === entry.epoch) {
      hist[hist.length - 1] = entry;
    } else {
      hist.push(entry);
    }
    this.premiseHistory.set(premise.id, hist);
  }

  registerPremise(premise: OrchestratorPremise): void {
    const copy = { ...premise };
    this.premises.set(copy.id, copy);
    this.recordPremiseHistory(copy);
  }

  getPremise(id: string): OrchestratorPremise | undefined {
    return this.premises.get(id);
  }

  /**
   * Returns the exact premise version/digest/status that was active at `targetEpoch`
   * (time-travel lookup for dynamically discovered `usedPremiseIds` at commit time).
   */
  getPremiseAtEpoch(
    id: string,
    targetEpoch: number,
  ): { epoch: number; version: number; digest: string; status: OrchestratorPremise["status"]; correlationGroup: string } | null {
    const hist = this.premiseHistory.get(id);
    if (!hist || hist.length === 0) return null;
    let found: (typeof hist)[number] | null = null;
    for (const entry of hist) {
      if (entry.epoch <= targetEpoch) {
        found = entry;
      } else {
        break;
      }
    }
    return found ? { ...found } : null;
  }

  isCorrelationGroupCompromised(group: string, sinceEpoch = 0): boolean {
    if (!this.correlationAware) return false;
    const fault = this.compromisedGroups.get(group);
    return Boolean(fault && fault.epoch > sinceEpoch);
  }

  listPremises(): OrchestratorPremise[] {
    return [...this.premises.values()].map((p) => ({ ...p }));
  }

  private isWorkspacePremiseStillCompatible(mode: ExecutorMode, recordedDigest: string | undefined): boolean {
    if (mode !== "workspace-write") return true;
    if (!this.isModeAllowedByCurrentPermissions(mode)) return false;
    const recordedAccess = parseWorkspaceAccess(recordedDigest);
    if (recordedAccess && workspaceAccessRank(this.effectiveWorkspaceAccess) < workspaceAccessRank(recordedAccess)) {
      return false;
    }
    return true;
  }

  snapshotPremises(premiseIds: readonly string[]): {
    versions: Record<string, number>;
    digests: Record<string, string>;
    correlationGroups: string[];
  } {
    const versions: Record<string, number> = {};
    const digests: Record<string, string> = {};
    const groups = new Set<string>();
    for (const id of premiseIds) {
      const p = this.premises.get(id);
      if (p) {
        versions[id] = p.version;
        digests[id] = p.digest;
        groups.add(p.correlationGroup);
      } else {
        versions[id] = 1;
        digests[id] = "unknown";
      }
    }
    return { versions, digests, correlationGroups: [...groups] };
  }

  isModeAllowedByCurrentPermissions(mode: ExecutorMode): boolean {
    if (mode !== "workspace-write") return true;
    return this.effectiveWorkspaceAccess !== "read-only";
  }

  hasActiveFingerprint(fingerprint: string): string | null {
    if (!this.epochFencing) return null;
    const rec = this.committedFingerprints.get(fingerprint);
    if (!rec) return null;
    const art = this.artifacts.get(rec.artifactId);
    return art && isArtifactActive(art) ? rec.artifactId : null;
  }

  getArtifact(artifactId: string): OrchestratorArtifact | undefined {
    return this.artifacts.get(artifactId);
  }

  /**
   * Async-RBench commit-time admission control:
   * - Suppresses duplicate actions under identical premise snapshots.
   * - Rejects late arrivals whose read-set premises or permissions were invalidated.
   * - Commutatively admits late arrivals from older epochs whose premise snapshot stayed valid!
   */
  evaluateCommitAdmission(lease: DispatchLease, candidateFilesModified: readonly string[] = []): CommitAdmissionResult {
    if (!this.epochFencing) {
      return { decision: "admit", reason: "Epoch fencing disabled (ablation mode)." };
    }

    // 1. Permission revocation check (never admit a workspace-write or any file modifications under read-only).
    if (
      !this.isModeAllowedByCurrentPermissions(lease.mode) ||
      (this.effectiveWorkspaceAccess === "read-only" && candidateFilesModified.length > 0)
    ) {
      this.costBreakdown.staleCommitsBlocked += 1;
      return {
        decision: "reject-permission",
        reason: `Permission revoked mid-flight (workspaceAccess is now "${this.effectiveWorkspaceAccess}"); blocked ${lease.mode} commit${candidateFilesModified.length > 0 ? ` modifying ${candidateFilesModified.join(", ")}` : ""}.`,
      };
    }

    // 2. Duplicate action suppression (idempotency check across active artifacts).
    const existing = this.committedFingerprints.get(lease.actionFingerprint);
    if (existing) {
      const existingArt = this.artifacts.get(existing.artifactId);
      if (existingArt && isArtifactActive(existingArt)) {
        this.costBreakdown.duplicateCallsBlocked += 1;
        return {
          decision: "reject-duplicate",
          reason: `Duplicate action suppressed (already satisfied by active artifact ${existing.artifactId} at epoch ${existing.epoch}).`,
          existingArtifactId: existing.artifactId,
        };
      }
    }

    // 3. Epoch & premise freshness check.
    if (lease.startEpoch < this.epoch) {
      // Check every premise read by this dispatch.
      for (const pid of lease.premiseIds) {
        if (pid === "perm:workspace" && this.isWorkspacePremiseStillCompatible(lease.mode, getOwnValue(lease.premiseDigests, pid))) {
          continue;
        }
        const current = this.premises.get(pid);
        if (!current) continue;
        const snapVer = getOwnValue(lease.premiseSnapshot, pid);
        const snapDig = getOwnValue(lease.premiseDigests, pid);
        const changedSemantically =
          current.status !== "valid" ||
          (snapVer !== undefined && current.version !== snapVer && current.digest !== snapDig);
        if (changedSemantically) {
          this.costBreakdown.staleCommitsBlocked += 1;
          return {
            decision: "reject-stale",
            reason: `Premise "${pid}" changed (${current.status}, v${snapVer ?? "?"}->v${current.version}) while dispatch was in flight (startEpoch=${lease.startEpoch} < current=${this.epoch}).`,
          };
        }
      }
      // Check upstream artifact dependencies.
      for (const depId of lease.dependsOnArtifacts) {
        const depArt = this.artifacts.get(depId);
        if (depArt && !isArtifactActive(depArt)) {
          this.costBreakdown.staleCommitsBlocked += 1;
          return {
            decision: "reject-stale",
            reason: `Upstream dependency ${depId} became ${depArt.validityState} while dispatch was in flight.`,
          };
        }
      }
      // Check CAVEAT compromised correlation domains since lease startEpoch.
      if (this.correlationAware) {
        for (const group of lease.correlationGroups) {
          const fault = this.compromisedGroups.get(group);
          if (fault && fault.epoch > lease.startEpoch) {
            this.costBreakdown.staleCommitsBlocked += 1;
            return {
              decision: "reject-stale",
              reason: `Correlation group "${group}" suffered common-cause fault at epoch ${fault.epoch} (${fault.reason}) while dispatch was in flight.`,
            };
          }
        }
      }
      // Commutatively valid late arrival! Preserve the work instead of discarding it.
      this.costBreakdown.lateCommitsAdmitted += 1;
      return {
        decision: "late-admit",
        reason: `Late arrival from epoch ${lease.startEpoch} (current ${this.epoch}) remained commutatively valid across all premises; admitted without rework.`,
      };
    }

    return { decision: "admit", reason: "Fresh commit at current epoch." };
  }

  /** Whether nothing has changed since that epoch but the files that the team itself has changed. */
  onlyOwnWritesSince(epoch: number): boolean {
    return this.changeEvents.every(
      (ev) => ev.eventId.startsWith(OWN_WRITE_EVENT) || (this.changeEventEpochs.get(ev.eventId) ?? this.epoch) <= epoch,
    );
  }

  /** Everything that the given artifacts were built on, directly or through others. */
  private foundationsOf(artifactIds: readonly string[]): Set<string> {
    const found = new Set<string>();
    const open = [...artifactIds];
    for (let id = open.pop(); id !== undefined; id = open.pop()) {
      const art = this.artifacts.get(id);
      if (!art) continue;
      const sources = [art.verifiedArtifactId, art.supersedesArtifactId, ...(art.justifications ?? []).flatMap((j) => j.sourceArtifactIds)];
      for (const source of sources) {
        if (!source || found.has(source)) continue;
        found.add(source);
        open.push(source);
      }
    }
    return found;
  }

  /**
   * What the changes that these artifacts made to files do not void. First, all that they were built on: a repair does
   * not make the audit that asked for it wrong. Then, while nothing has come from outside, all of earlier waves, since
   * later work is done on top of it, and mere findings. Only work done side by side can have missed such a change.
   */
  private standsAfter(artifactIds: readonly string[]): Set<string> {
    const stands = this.foundationsOf(artifactIds);
    if (this.onlyOwnWritesSince(0)) {
      const waves = new Set(artifactIds.map((id) => this.artifacts.get(id)?.wave));
      for (const art of this.artifacts.values()) {
        if (!waves.has(art.wave) || art.filesModified.length === 0) stands.add(art.artifactId);
      }
    }
    return stands;
  }

  /**
   * Registers an admitted artifact into the ATMS justification graph and checks for
   * workspace read/write conflicts against earlier active artifacts.
   */
  registerArtifact(
    artifact: OrchestratorArtifact,
    opts: {
      premiseIds: readonly string[];
      premiseSnapshot: Record<string, number>;
      premiseDigests?: Record<string, string>;
      dependsOnArtifacts: readonly string[];
      correlationGroups: readonly string[];
      actionFingerprint: string;
      justificationKind?: ArtifactJustification["kind"];
      costCategory?: OrchestratorCostCategory;
      /** The agent worked in a copy of its own, so its changes do not concern what others have read. */
      ownCopy?: boolean;
      timestamp: string;
    },
  ): OrchestratorChangeEvent[] {
    const justificationId = `J:${artifact.artifactId}:1`;
    const primaryJustification: ArtifactJustification = {
      justificationId,
      premiseIds: [...new Set(opts.premiseIds)],
      premiseVersions: { ...opts.premiseSnapshot },
      correlationGroups: [...new Set(opts.correlationGroups)],
      sourceArtifactIds: [...new Set(opts.dependsOnArtifacts)],
      kind: opts.justificationKind ?? "primary",
      status: "valid",
    };

    artifact.epoch = this.epoch;
    artifact.validityState = "valid";
    artifact.justifications = [primaryJustification, ...(artifact.justifications ?? []).filter((j) => j.justificationId !== justificationId)];
    artifact.actionFingerprint = opts.actionFingerprint;
    if (opts.costCategory) artifact.costCategory = opts.costCategory;
    if (!artifact.decisionDigest) {
      artifact.decisionDigest = computeSemanticDigest({
        text: artifact.content,
        claims: artifact.claims,
        keyFindings: artifact.keyFindings,
        filesModified: artifact.filesModified,
      });
    }

    this.justificationEpoch.set(justificationId, this.epoch);
    if (opts.premiseDigests) {
      this.justificationDigests.set(justificationId, { ...opts.premiseDigests });
    }
    this.artifacts.set(artifact.artifactId, artifact);
    this.committedFingerprints.set(opts.actionFingerprint, {
      artifactId: artifact.artifactId,
      epoch: this.epoch,
      premiseSnapshot: { ...opts.premiseSnapshot },
    });

    // Register file-evidence premises for files read/written so later writes automatically invalidate stale reads.
    for (const file of artifact.filesRead ?? []) {
      const normFile = normalizeWorkspacePath(file);
      if (!normFile) continue;
      const pid = `file:${normFile}`;
      if (!this.premises.has(pid)) {
        this.registerPremise({
          id: pid,
          kind: "evidence",
          label: `Workspace file ${normFile}`,
          version: 1,
          epoch: this.epoch,
          status: "valid",
          digest: `${normFile}@e${this.epoch}`,
          correlationGroup: `workspace:${normFile}`,
          updatedAt: opts.timestamp,
        });
      }
      if (!primaryJustification.premiseIds.includes(pid)) {
        const p = this.premises.get(pid)!;
        primaryJustification.premiseIds.push(pid);
        primaryJustification.premiseVersions[pid] = p.version;
        const digMap = this.justificationDigests.get(justificationId) ?? {};
        digMap[pid] = p.digest;
        this.justificationDigests.set(justificationId, digMap);
      }
    }

    // Automatic read/write conflict detection (enabled when dependencyAudit is active):
    // if this artifact modified files that earlier active artifacts read, emit synthetic workspace evidence updates.
    const stands = this.standsAfter([artifact.artifactId]).add(artifact.artifactId);
    const emittedEvents: OrchestratorChangeEvent[] = [];
    for (const modFile of opts.ownCopy ? [] : artifact.filesModified) {
      const normMod = normalizeWorkspacePath(modFile);
      if (!normMod) continue;
      this.fileLastModified.set(normMod, {
        epoch: this.epoch,
        wave: artifact.wave,
        artifactId: artifact.artifactId,
      });
      const pid = `file:${normMod}`;
      const existingPremise = this.premises.get(pid);
      const readers = this.dependencyAudit
        ? [...this.artifacts.values()].filter(
            (other) =>
              other.artifactId !== artifact.artifactId &&
              isArtifactActive(other) &&
              !stands.has(other.artifactId) &&
              ((other.filesRead ?? []).some((rf) => normalizeWorkspacePath(rf) === normMod) ||
                (other.justifications ?? []).some((j) => j.premiseIds.includes(pid))),
          )
        : [];
      if (readers.length > 0 && existingPremise) {
        const ev: OrchestratorChangeEvent = {
          eventId: `${OWN_WRITE_EVENT}${artifact.artifactId}:${normMod}:e${this.epoch + 1}`,
          kind: "evidence",
          premiseId: pid,
          action: "update",
          summary: `${artifact.artifactId} (${artifact.callsign}) modified ${normMod}, superseding earlier file reads.`,
          newDigest: `${normMod}@${artifact.artifactId}:${artifact.decisionDigest}`,
          correlationGroup: `workspace:${normMod}`,
          correlationScope: "premise-only",
          affectedFiles: [normMod],
          timestamp: opts.timestamp,
        };
        this.applyChangeEvent(ev, stands);
        this.costBreakdown.implicitDepsCaught += readers.length;
        // This artifact IS the author of the new epoch for `normMod`; keep its epoch, ownership,
        // and recorded premise version/digest synced so subsequent unrelated change events or
        // implicit-dependency audits never falsely self-invalidate the writer against its own edit.
        // The same goes for the work that stands.
        artifact.epoch = this.epoch;
        this.justificationEpoch.set(justificationId, this.epoch);
        const updatedPremise = this.premises.get(pid)!;
        for (const id of stands) {
          for (const j of this.artifacts.get(id)?.justifications ?? []) {
            if (!j.premiseIds.includes(pid)) continue;
            j.premiseVersions[pid] = updatedPremise.version;
            this.justificationDigests.set(j.justificationId, { ...this.justificationDigests.get(j.justificationId), [pid]: updatedPremise.digest });
          }
        }
        this.fileLastModified.set(normMod, {
          epoch: this.epoch,
          wave: artifact.wave,
          artifactId: artifact.artifactId,
        });
        emittedEvents.push(ev);
      } else if (!existingPremise) {
        this.registerPremise({
          id: pid,
          kind: "evidence",
          label: `Workspace file ${normMod}`,
          version: 1,
          epoch: this.epoch,
          status: "valid",
          digest: `${normMod}@${artifact.artifactId}`,
          correlationGroup: `workspace:${normMod}`,
          updatedAt: opts.timestamp,
        });
      }
    }

    return emittedEvents;
  }

  /**
   * Attaches an alternative (disjunctive) justification to an existing artifact — e.g. acquired
   * proactively via an anticipatory hedge or from a complementary worker.
   * Validates the alternative against current premises/correlation domains and, if valid on a
   * currently dirty artifact (e.g. a concurrent hedge that finished after primary invalidation),
   * revives the artifact (`survived-via-alt`) and restores unblocked downstream dependents.
   */
  addAlternativeJustification(
    artifactId: string,
    opts: {
      premiseIds: readonly string[];
      correlationGroups: readonly string[];
      sourceArtifactIds?: readonly string[];
      kind?: ArtifactJustification["kind"];
      startEpoch?: number;
      timestamp: string;
    },
  ): { added: boolean; uncorrelatedWithPrimary: boolean; justificationId: string | null; revived: boolean } {
    const art = this.artifacts.get(artifactId);
    if (!art) return { added: false, uncorrelatedWithPrimary: false, justificationId: null, revived: false };
    const snap = this.snapshotPremises(opts.premiseIds);
    const groups = [...new Set([...opts.correlationGroups, ...snap.correlationGroups])];
    const primary = art.justifications?.[0];
    const primaryGroups = new Set(primary?.correlationGroups ?? []);
    const uncorrelatedWithPrimary = groups.every((g) => !primaryGroups.has(g));
    const justificationId = `J:${artifactId}:${(art.justifications?.length ?? 0) + 1}`;
    const checkEpoch = opts.startEpoch ?? this.epoch;

    let altStatus: ArtifactJustification["status"] = "valid";
    let altFailReason: string | null = null;
    if (art.mode === "workspace-write" && !this.isModeAllowedByCurrentPermissions(art.mode)) {
      altStatus = "invalidated";
      altFailReason = `Workspace permission "${this.effectiveWorkspaceAccess}" disallows workspace-write artifact.`;
    }
    if (altStatus === "valid") {
      for (const pid of opts.premiseIds) {
        if (pid === "perm:workspace" && this.isWorkspacePremiseStillCompatible(art.mode, snap.digests[pid])) continue;
        const p = this.premises.get(pid);
        if (p && p.status !== "valid") {
          altStatus = "invalidated";
          altFailReason = `Alternative premise "${pid}" is ${p.status}.`;
          break;
        }
      }
    }
    if (altStatus === "valid" && this.correlationAware) {
      for (const g of groups) {
        const fault = this.compromisedGroups.get(g);
        if (fault && fault.epoch > checkEpoch) {
          altStatus = "correlated-compromised";
          altFailReason = `Alternative correlation domain "${g}" compromised at epoch ${fault.epoch}: ${fault.reason}`;
          break;
        }
      }
    }
    if (altStatus === "valid") {
      for (const srcId of opts.sourceArtifactIds ?? []) {
        const src = this.artifacts.get(srcId);
        if (src && !isArtifactActive(src)) {
          altStatus = "invalidated";
          altFailReason = `Alternative source artifact ${srcId} is ${src.validityState}.`;
          break;
        }
      }
    }

    const next: ArtifactJustification = {
      justificationId,
      premiseIds: [...new Set(opts.premiseIds)],
      premiseVersions: snap.versions,
      correlationGroups: groups,
      sourceArtifactIds: [...new Set(opts.sourceArtifactIds ?? [])],
      kind: opts.kind ?? "alternative",
      status: altStatus,
      ...(altFailReason ? { invalidationReason: altFailReason } : {}),
    };
    art.justifications = [...(art.justifications ?? []), next];
    this.justificationEpoch.set(justificationId, this.epoch);
    this.justificationDigests.set(justificationId, snap.digests);

    let revived = false;
    if (altStatus === "valid" && isArtifactDirty(art)) {
      art.validityState = "survived-via-alt";
      this.costBreakdown.survivedViaAltCount += 1;
      revived = true;
      const restoredDownstream = this.restoreDownstreamFromReplacement(
        new Map([[art.artifactId, art.artifactId]]),
        null,
        "survived-via-alt",
      );
      this.recordDecision({
        epoch: this.epoch,
        action: "survive-alt",
        blastRadius: 0,
        affectedArtifactIds: [art.artifactId, ...restoredDownstream],
        preservedArtifactIds: [art.artifactId, ...restoredDownstream],
        rationale: `Concurrent alternative justification (${justificationId}) revived ${art.artifactId}${restoredDownstream.length > 0 ? ` and restored ${restoredDownstream.length} dependent(s)` : ""} without rework.`,
        timestamp: opts.timestamp,
      });
    }

    return { added: true, uncorrelatedWithPrimary, justificationId, revived };
  }

  /**
   * Restores dirty downstream artifacts whose ONLY broken dependency edge was repaired
   * (early cutoff) or revived via a concurrent alternative justification.
   */
  private restoreDownstreamFromReplacement(
    initialReplacedMap: Map<string, string>,
    exemptWriterArtifactId: string | null,
    targetState: "early-cutoff-preserved" | "survived-via-alt",
  ): string[] {
    const preserved: string[] = [];
    const replacedMap = new Map(initialReplacedMap);
    const maxPasses = this.artifacts.size + 1;
    for (let pass = 0; pass < maxPasses; pass += 1) {
      let restoredAny = false;
      for (const art of this.artifacts.values()) {
        if (!isArtifactDirty(art)) continue;
        if (art.mode === "workspace-write" && !this.isModeAllowedByCurrentPermissions(art.mode)) continue;
        const justifications = art.justifications ?? [];
        for (const j of justifications) {
          if (j.status !== "invalidated") continue;
          const touchesReplaced = j.sourceArtifactIds.some((id) => replacedMap.has(id));
          if (!touchesReplaced) continue;

          const jEpoch = this.justificationEpoch.get(j.justificationId) ?? (art.epoch ?? 1);
          const jDigests = this.justificationDigests.get(j.justificationId) ?? {};
          const premisesOk = j.premiseIds.every((pid) => {
            if (pid === "perm:workspace" && this.isWorkspacePremiseStillCompatible(art.mode, getOwnValue(jDigests, pid))) return true;
            const p = this.premises.get(pid);
            if (!p) return true;
            return p.status === "valid" && (p.version === getOwnValue(j.premiseVersions, pid) || p.digest === getOwnValue(jDigests, pid));
          });
          const groupsOk =
            !this.correlationAware ||
            j.correlationGroups.every((g) => {
              const fault = this.compromisedGroups.get(g);
              return !fault || fault.epoch <= jEpoch;
            });
          const filesOk =
            !this.dependencyAudit ||
            (art.filesRead ?? []).every((rf) => {
              const mod = this.fileLastModified.get(normalizeWorkspacePath(rf));
              if (!mod) return true;
              if (mod.artifactId === art.artifactId || (exemptWriterArtifactId && mod.artifactId === exemptWriterArtifactId)) {
                return true;
              }
              return mod.epoch <= jEpoch;
            });
          const nextSources = j.sourceArtifactIds.map((id) => replacedMap.get(id) ?? id);
          const sourcesOk = nextSources.every((id) => {
            const src = this.artifacts.get(id);
            return !src || isArtifactActive(src);
          });

          if (premisesOk && groupsOk && filesOk && sourcesOk) {
            j.sourceArtifactIds = nextSources;
            j.status = "valid";
            j.invalidationReason = null;
            art.validityState = targetState;
            preserved.push(art.artifactId);
            replacedMap.set(art.artifactId, art.artifactId);
            if (targetState === "early-cutoff-preserved") {
              this.costBreakdown.earlyCutoffCount += 1;
            }
            restoredAny = true;
            break;
          }
        }
      }
      if (!restoredAny) break;
    }
    return preserved;
  }

  /**
   * Applies a mid-run evidence, assumption, requirement, or permission change event,
   * increments stateEpoch, runs CAVEAT correlation propagation & ATMS disjunctive survival
   * fixed-point evaluation, and returns an exact impact report.
   */
  applyChangeEvent(
    event: OrchestratorChangeEvent,
    exemptArtifactIds: ReadonlySet<string> = new Set(),
  ): ChangeImpactReport {
    this.epoch += 1;
    this.changeEvents.push({ ...event });
    this.changeEventEpochs.set(event.eventId, this.epoch);
    for (const f of event.affectedFiles ?? []) {
      const norm = normalizeWorkspacePath(f);
      if (!norm) continue;
      this.fileLastModified.set(norm, {
        epoch: this.epoch,
        wave: Number.MAX_SAFE_INTEGER,
        artifactId: null,
      });
    }

    let permissionDowngraded = false;
    const prevPremise = this.premises.get(event.premiseId);

    // Resolve effective workspace access update — including implicit revoke/invalidate of `perm:workspace`
    // even when caller omits `newWorkspaceAccess` (never allow permission revocation to silently no-op!).
    const resolvedNewAccess: OrchestratorWorkspaceAccess | undefined =
      event.kind === "permission"
        ? event.newWorkspaceAccess ??
          (event.premiseId === "perm:workspace" && (event.action === "revoke" || event.action === "invalidate")
            ? "read-only"
            : undefined)
        : undefined;

    if (resolvedNewAccess) {
      if (workspaceAccessRank(resolvedNewAccess) < workspaceAccessRank(this.effectiveWorkspaceAccess)) {
        permissionDowngraded = true;
      }
      this.effectiveWorkspaceAccess = resolvedNewAccess;
    }

    // Permission downgrades transition `perm:workspace` to the new effective access policy (valid under new tier)
    // while invalidating prior artifacts whose recorded version/digest depended on the higher permission tier.
    const nextStatus: OrchestratorPremise["status"] =
      resolvedNewAccess
        ? "valid"
        : event.action === "revoke"
          ? "revoked"
          : event.action === "invalidate"
            ? "invalidated"
            : "valid";

    const nextVersion = prevPremise ? prevPremise.version + 1 : 1;
    const nextDigest =
      event.newDigest ??
      (resolvedNewAccess
        ? resolvedNewAccess
        : `${event.premiseId}@v${nextVersion}:${event.action}`);

    const effectiveGroup = event.correlationGroup ?? prevPremise?.correlationGroup ?? `${event.kind}:${event.premiseId}`;

    const nextPremise: OrchestratorPremise = {
      id: event.premiseId,
      kind: event.kind,
      label: prevPremise?.label ?? event.summary,
      version: nextVersion,
      epoch: this.epoch,
      status: nextStatus,
      digest: nextDigest,
      correlationGroup: effectiveGroup,
      volatile: prevPremise?.volatile,
      failurePrior: prevPremise?.failurePrior,
      substitutablePremiseId: prevPremise?.substitutablePremiseId,
      estimatedBlastCostTokens: prevPremise?.estimatedBlastCostTokens,
      updatedAt: event.timestamp,
    };
    this.premises.set(event.premiseId, nextPremise);
    this.recordPremiseHistory(nextPremise);

    if (
      this.correlationAware &&
      event.correlationScope === "group" &&
      (event.action === "invalidate" || event.action === "revoke" || event.action === "update")
    ) {
      this.compromisedGroups.set(effectiveGroup, {
        epoch: this.epoch,
        reason: event.summary,
      });
    }

    // Track artifacts active before this change so we measure exact direct/transitive/survived sets.
    const prevActive = new Set<string>();
    for (const art of this.artifacts.values()) {
      if (isArtifactActive(art)) prevActive.add(art.artifactId);
    }

    const directlyAffected = new Set<string>();
    const transitivelyAffected = new Set<string>();
    const survivedViaAlt = new Set<string>();

    // Fixed-point ATMS evaluation across the artifact DAG.
    const maxPasses = this.artifacts.size + 2;
    for (let pass = 0; pass < maxPasses; pass += 1) {
      let changed = false;
      for (const art of this.artifacts.values()) {
        if (exemptArtifactIds.has(art.artifactId)) continue;
        if (art.validityState === "superseded" || art.validityState === "stale-rejected") continue;

        const justifications = art.justifications ?? [];
        if (justifications.length === 0) continue;

        let anyJustInvalidatedThisEvent = false;
        let hasValidJust = false;
        let anyFailedByCorrelation = false;

        for (const j of justifications) {
          if (j.status !== "valid") {
            if (j.status === "correlated-compromised") anyFailedByCorrelation = true;
            continue;
          }

          const jEpoch = this.justificationEpoch.get(j.justificationId) ?? (art.epoch ?? 1);
          const jDigests = this.justificationDigests.get(j.justificationId) ?? {};
          let failReason: string | null = null;
          let failByCorrelation = false;

          // 1. Check premise validity & version/digest match.
          for (const pid of j.premiseIds) {
            if (pid === "perm:workspace" && this.isWorkspacePremiseStillCompatible(art.mode, getOwnValue(jDigests, pid))) {
              continue;
            }
            const p = this.premises.get(pid);
            if (!p) continue;
            const recordedVer = getOwnValue(j.premiseVersions, pid);
            const recordedDig = getOwnValue(jDigests, pid);
            if (p.status !== "valid") {
              failReason = `Premise ${pid} is ${p.status} (${event.summary})`;
              break;
            }
            if (recordedVer !== undefined && p.version !== recordedVer && (!recordedDig || p.digest !== recordedDig)) {
              failReason = `Premise ${pid} updated from v${recordedVer} to v${p.version} (${event.summary})`;
              break;
            }
          }

          // 2. Check affected files overlap if not explicitly listed as premise (when dependency audit is enabled).
          if (!failReason && this.dependencyAudit && event.affectedFiles && event.affectedFiles.length > 0 && pass === 0) {
            const readFiles = new Set([
              ...(art.filesRead ?? []).map((f) => normalizeWorkspacePath(f)),
              ...extractFileReferencesFromText(art.content).map((f) => normalizeWorkspacePath(f)),
            ]);
            const hit = event.affectedFiles.find((f) => readFiles.has(normalizeWorkspacePath(f)));
            if (hit && (j.kind === "primary" || j.kind === "repaired")) {
              failReason = `Workspace file "${hit}" changed (${event.summary})`;
            }
          }

          // 3. Check permission downgrade against workspace-write artifacts (no alternative evidence bypasses revoked write access).
          if (!failReason && permissionDowngraded && art.mode === "workspace-write" && !this.isModeAllowedByCurrentPermissions(art.mode)) {
            failReason = `Workspace permission downgraded to "${this.effectiveWorkspaceAccess}"`;
          }

          // 4. Check CAVEAT correlation group faults.
          if (!failReason && this.correlationAware) {
            for (const g of j.correlationGroups) {
              const fault = this.compromisedGroups.get(g);
              if (fault && fault.epoch > jEpoch) {
                failReason = `Correlated failure domain "${g}" compromised at epoch ${fault.epoch}: ${fault.reason}`;
                failByCorrelation = true;
                break;
              }
            }
          }

          // 5. Check upstream source artifacts.
          if (!failReason) {
            for (const srcId of j.sourceArtifactIds) {
              const src = this.artifacts.get(srcId);
              if (src && !isArtifactActive(src)) {
                failReason = `Upstream artifact ${srcId} became ${src.validityState}`;
                break;
              }
            }
          }

          if (failReason) {
            j.status = failByCorrelation ? "correlated-compromised" : "invalidated";
            j.invalidationReason = failReason;
            anyJustInvalidatedThisEvent = true;
            if (failByCorrelation) anyFailedByCorrelation = true;
            changed = true;
          } else {
            hasValidJust = true;
          }
        }

        if (hasValidJust) {
          if (anyJustInvalidatedThisEvent && prevActive.has(art.artifactId)) {
            if (art.validityState !== "survived-via-alt") {
              art.validityState = "survived-via-alt";
              this.costBreakdown.survivedViaAltCount += 1;
              changed = true;
            }
            survivedViaAlt.add(art.artifactId);
          }
        } else if (isArtifactActive(art)) {
          art.validityState = anyFailedByCorrelation ? "correlated-compromised" : "invalidated";
          changed = true;
          if (pass === 0) {
            directlyAffected.add(art.artifactId);
          } else {
            transitivelyAffected.add(art.artifactId);
          }
        }
      }
      if (!changed) break;
    }

    const dirtyIds: string[] = [];
    const unaffectedIds: string[] = [];
    let activePoolCount = 0;

    for (const art of this.artifacts.values()) {
      if (art.validityState === "superseded" || art.validityState === "stale-rejected") continue;
      if (art.verifiedArtifactId !== null) continue; // Count primary artifacts for blast radius
      activePoolCount += 1;
      if (isArtifactDirty(art)) {
        dirtyIds.push(art.artifactId);
      } else {
        unaffectedIds.push(art.artifactId);
      }
    }

    const blastRadius = activePoolCount > 0 ? Number((dirtyIds.length / activePoolCount).toFixed(3)) : 0;
    const recommendedAction: ChangeImpactReport["recommendedAction"] =
      dirtyIds.length === 0
        ? survivedViaAlt.size > 0
          ? "survive-alt"
          : "none"
        : blastRadius >= this.restartThreshold
          ? "full-restart"
          : "local-repair";

    if (survivedViaAlt.size > 0) {
      this.recordDecision({
        epoch: this.epoch,
        action: "survive-alt",
        triggerEventId: event.eventId,
        blastRadius,
        affectedArtifactIds: [...survivedViaAlt],
        preservedArtifactIds: [...survivedViaAlt, ...unaffectedIds],
        rationale: `${survivedViaAlt.size} artifact(s) survived "${event.summary}" via uncorrelated alternative justification with zero rework.`,
        timestamp: event.timestamp,
      });
    }

    return {
      event,
      newEpoch: this.epoch,
      directlyAffectedIds: [...directlyAffected],
      transitivelyAffectedIds: [...transitivelyAffected],
      survivedViaAltIds: [...survivedViaAlt],
      dirtyArtifactIds: dirtyIds,
      unaffectedArtifactIds: unaffectedIds,
      blastRadius,
      permissionDowngraded,
      recommendedAction,
    };
  }

  /**
   * POrchestra proactive mid-flight feedback check: determines which currently running
   * dispatches should be aborted immediately because their premises or permissions are already invalid,
   * while letting commutatively unaffected workers continue undisturbed.
   */
  evaluateInFlightDispatches(
    leases: readonly DispatchLease[],
    timestamp: string,
  ): Array<{ lease: DispatchLease; reason: string }> {
    const toAbort: Array<{ lease: DispatchLease; reason: string }> = [];
    for (const lease of leases) {
      if (lease.abortController.signal.aborted) continue;

      let invalidatedReason: string | null = null;
      if (!this.isModeAllowedByCurrentPermissions(lease.mode)) {
        invalidatedReason = `Permission revoked mid-flight (workspaceAccess="${this.effectiveWorkspaceAccess}"); aborting ${lease.mode} dispatch ${lease.dispatchId}`;
      }
      if (!invalidatedReason) {
        for (const pid of lease.premiseIds) {
          if (pid === "perm:workspace" && this.isWorkspacePremiseStillCompatible(lease.mode, getOwnValue(lease.premiseDigests, pid))) {
            continue;
          }
          const p = this.premises.get(pid);
          if (!p) continue;
          const snapVer = getOwnValue(lease.premiseSnapshot, pid);
          const snapDig = getOwnValue(lease.premiseDigests, pid);
          if (p.status !== "valid" || (snapVer !== undefined && p.version !== snapVer && p.digest !== snapDig)) {
            invalidatedReason = `Premise "${pid}" changed to ${p.status} v${p.version} mid-flight`;
            break;
          }
        }
      }
      if (!invalidatedReason && this.correlationAware) {
        for (const g of lease.correlationGroups) {
          const fault = this.compromisedGroups.get(g);
          if (fault && fault.epoch > lease.startEpoch) {
            invalidatedReason = `Correlated domain "${g}" compromised mid-flight (${fault.reason})`;
            break;
          }
        }
      }
      if (!invalidatedReason) {
        for (const depId of lease.dependsOnArtifacts) {
          const dep = this.artifacts.get(depId);
          if (dep && !isArtifactActive(dep)) {
            invalidatedReason = `Upstream dependency ${depId} invalidated mid-flight`;
            break;
          }
        }
      }

      if (invalidatedReason) {
        toAbort.push({ lease, reason: invalidatedReason });
        this.costBreakdown.abortedStaleCalls += 1;
        this.recordDecision({
          epoch: this.epoch,
          action: "midflight-abort",
          blastRadius: 0,
          affectedArtifactIds: [],
          preservedArtifactIds: [],
          rationale: `Proactively aborted in-flight dispatch ${lease.dispatchId} (${lease.taskTitle}): ${invalidatedReason}.`,
          timestamp,
        });
      }
    }
    return toAbort;
  }

  /**
   * Salsa-style Early Cutoff: when `newArtifact` repairs `oldArtifactId`, marks `oldArtifactId`
   * superseded and checks whether the semantic decision digest is unchanged. If unchanged,
   * downstream dirty nodes whose ONLY invalidation cause was `oldArtifactId` are immediately
   * restored (`early-cutoff-preserved`) without re-executing!
   */
  evaluateRepairEarlyCutoff(
    oldArtifactId: string,
    newArtifact: OrchestratorArtifact,
    timestamp: string,
  ): EarlyCutoffReport {
    const oldArt = this.artifacts.get(oldArtifactId);
    if (!oldArt) return { preservedArtifactIds: [], digestMatched: false };

    oldArt.validityState = "superseded";
    newArtifact.supersedesArtifactId = oldArtifactId;

    const oldDigest = oldArt.decisionDigest;
    const newDigest = newArtifact.decisionDigest;
    const digestMatched = Boolean(oldDigest && newDigest && oldDigest === newDigest && isArtifactActive(newArtifact));

    if (!digestMatched) {
      return { preservedArtifactIds: [], digestMatched: false };
    }

    const preserved = this.restoreDownstreamFromReplacement(
      new Map([[oldArtifactId, newArtifact.artifactId]]),
      newArtifact.artifactId,
      "early-cutoff-preserved",
    );

    if (preserved.length > 0) {
      this.recordDecision({
        epoch: this.epoch,
        action: "early-cutoff",
        blastRadius: 0,
        affectedArtifactIds: [oldArtifactId],
        preservedArtifactIds: preserved,
        rationale: `Repair ${newArtifact.artifactId} preserved semantic digest (${newDigest}) of ${oldArtifactId}; Salsa early cutoff preserved ${preserved.length} downstream artifact(s) (${preserved.join(", ")}) without recomputation.`,
        timestamp,
      });
    }

    return { preservedArtifactIds: preserved, digestMatched: true };
  }

  /**
   * REVISE Missed-Dependency Defense: audits active artifacts for undeclared file,
   * artifact-ID, or premise-token dependencies on modified/repaired artifacts so hidden
   * coupling cannot produce apparent success that is stale under the latest state.
   */
  auditImplicitDependencies(
    changedArtifactIds: readonly string[],
    timestamp: string,
  ): ImplicitDependencyAuditReport {
    if (!this.dependencyAudit || changedArtifactIds.length === 0) {
      return { caughtArtifactIds: [], reasons: {} };
    }

    const changedSet = new Set(changedArtifactIds);
    const modifiedFiles = new Map<string, { epoch: number; wave: number; artifactId: string | null }>();
    const invalidatedTokens = new Map<string, number>(); // token -> latest event epoch
    const invalidatedIds = new Map<string, number>(); // oldArtifactId -> epoch when superseded/invalidated

    for (const id of changedArtifactIds) {
      const art = this.artifacts.get(id);
      if (!art) continue;
      for (const f of art.filesModified) {
        const key = normalizeWorkspacePath(f);
        if (!key) continue;
        modifiedFiles.set(key, this.fileLastModified.get(key) ?? { epoch: art.epoch ?? this.epoch, wave: art.wave, artifactId: art.artifactId });
      }
      if (art.supersedesArtifactId) {
        invalidatedIds.set(art.supersedesArtifactId, art.epoch ?? this.epoch);
        const old = this.artifacts.get(art.supersedesArtifactId);
        if (old) {
          for (const f of old.filesModified) {
            const key = normalizeWorkspacePath(f);
            if (!key) continue;
            modifiedFiles.set(key, { epoch: art.epoch ?? this.epoch, wave: art.wave, artifactId: art.artifactId });
          }
        }
      }
      if (isArtifactDirty(art) || art.validityState === "superseded") {
        invalidatedIds.set(art.artifactId, this.epoch);
      }
    }

    for (const ev of this.changeEvents) {
      const evEpoch = this.changeEventEpochs.get(ev.eventId) ?? this.epoch;
      for (const f of ev.affectedFiles ?? []) {
        const key = normalizeWorkspacePath(f);
        if (!key) continue;
        const prev = modifiedFiles.get(key);
        if (!prev || evEpoch > prev.epoch) {
          modifiedFiles.set(key, { epoch: evEpoch, wave: Number.MAX_SAFE_INTEGER, artifactId: null });
        }
      }
      if (ev.action === "invalidate" || ev.action === "update" || ev.action === "revoke") {
        if (ev.premiseId.startsWith("file:")) {
          const key = normalizeWorkspacePath(ev.premiseId.slice(5));
          if (key) {
            const prev = modifiedFiles.get(key);
            if (!prev || evEpoch > prev.epoch) {
              modifiedFiles.set(key, { epoch: evEpoch, wave: Number.MAX_SAFE_INTEGER, artifactId: null });
            }
          }
        }
        const m = ev.premiseId.match(/^(?:ev|assump|req):(.+)$/);
        if (m?.[1] && m[1].length >= 4) {
          const tok = m[1].toLowerCase();
          invalidatedTokens.set(tok, Math.max(invalidatedTokens.get(tok) ?? 0, evEpoch));
        }
      }
    }

    const caughtArtifactIds: string[] = [];
    const reasons: Record<string, string> = {};
    const stands = this.standsAfter(changedArtifactIds);

    for (const art of this.artifacts.values()) {
      if (changedSet.has(art.artifactId) || stands.has(art.artifactId)) continue;
      if (!isArtifactActive(art)) continue;
      if (art.verifiedArtifactId !== null) continue;
      // Never falsely invalidate anticipatory hedge artifacts or artifacts that already survived via ATMS/early cutoff.
      if (art.costCategory === "preparation") continue;
      if (art.validityState === "survived-via-alt" || art.validityState === "early-cutoff-preserved") continue;

      const artEpoch = art.epoch ?? 1;
      // Skip artifacts that explicitly depend on one of the changed/repaired artifacts (already wired into graph).
      const explicitlyWired = (art.justifications ?? []).some((j) =>
        j.sourceArtifactIds.some((src) => changedSet.has(src)),
      );
      if (explicitlyWired) continue;

      let hitReason: string | null = null;
      const ownWrittenFiles = new Set((art.filesModified ?? []).map((f) => normalizeWorkspacePath(f)));
      const readFiles = new Set([
        ...(art.filesRead ?? []).map((f) => normalizeWorkspacePath(f)),
        ...extractFileReferencesFromText(art.content)
          .map((f) => normalizeWorkspacePath(f))
          .filter((f) => f && !ownWrittenFiles.has(f)),
      ]);
      for (const [mf, modInfo] of modifiedFiles.entries()) {
        if (!readFiles.has(mf)) continue;
        if (modInfo.artifactId === art.artifactId) continue;
        // Only flag if the file was modified STRICTLY AFTER this artifact's epoch (or in a concurrent/later wave at same epoch)!
        const modifiedAfterArt =
          modInfo.epoch > artEpoch ||
          (modInfo.epoch === artEpoch && modInfo.artifactId !== art.artifactId && modInfo.wave >= art.wave && artEpoch < this.epoch);
        if (modifiedAfterArt) {
          hitReason = `Implicit file read dependency on modified file "${mf}"`;
          break;
        }
      }

      const supersededAncestorsOf = (targetArt: OrchestratorArtifact): Set<string> => {
        const ancestors = new Set<string>();
        let cur = targetArt.supersedesArtifactId ?? null;
        while (cur && !ancestors.has(cur)) {
          ancestors.add(cur);
          cur = this.artifacts.get(cur)?.supersedesArtifactId ?? null;
        }
        return ancestors;
      };

      if (!hitReason && invalidatedIds.size > 0) {
        const ancestors = supersededAncestorsOf(art);
        const mentioned = art.content.match(/\bA\d+\b/g) ?? [];
        for (const id of mentioned) {
          if (id === art.artifactId || id === art.supersedesArtifactId || ancestors.has(id)) continue;
          const isDeclaredOrSupersedesSource = (art.justifications ?? []).some(
            (j) =>
              j.sourceArtifactIds.includes(id) ||
              j.sourceArtifactIds.some((sid) => {
                const srcArt = this.artifacts.get(sid);
                return srcArt?.supersedesArtifactId === id || (srcArt ? supersededAncestorsOf(srcArt).has(id) : false);
              }),
          );
          if (isDeclaredOrSupersedesSource) continue;
          const invEpoch = invalidatedIds.get(id);
          if (invEpoch !== undefined && invEpoch > artEpoch) {
            hitReason = `Implicit prose reference to invalidated/superseded artifact ${id}`;
            break;
          }
        }
      }

      if (!hitReason && invalidatedTokens.size > 0) {
        const lowerBody = `${art.taskTitle} ${art.summary} ${(art.claims ?? []).join(" ")}`.toLowerCase();
        for (const [tok, evEpoch] of invalidatedTokens.entries()) {
          if (evEpoch <= artEpoch) continue;
          if (lowerBody.includes(tok)) {
            const declared = (art.justifications ?? []).some((j) =>
              j.premiseIds.some((pid) => pid.toLowerCase().includes(tok)),
            );
            if (!declared) {
              hitReason = `Implicit semantic overlap with updated premise token "${tok}"`;
              break;
            }
          }
        }
      }

      if (hitReason) {
        art.validityState = "invalidated";
        for (const j of art.justifications ?? []) {
          if (j.status === "valid") {
            j.status = "invalidated";
            j.invalidationReason = hitReason;
          }
        }
        caughtArtifactIds.push(art.artifactId);
        reasons[art.artifactId] = hitReason;
        this.costBreakdown.implicitDepsCaught += 1;
        this.recordDecision({
          epoch: this.epoch,
          action: "implicit-dep-caught",
          blastRadius: 0,
          affectedArtifactIds: [art.artifactId],
          preservedArtifactIds: [],
          rationale: `Dependency audit flagged ${art.artifactId}: ${hitReason}.`,
          timestamp,
        });
      }
    }

    // Propagate transitive invalidation downstream of any newly caught implicit dependencies.
    if (caughtArtifactIds.length > 0) {
      const maxPasses = this.artifacts.size + 1;
      for (let pass = 0; pass < maxPasses; pass += 1) {
        let changed = false;
        for (const art of this.artifacts.values()) {
          if (!isArtifactActive(art)) continue;
          const justifications = art.justifications ?? [];
          if (justifications.length === 0) continue;
          let hasValid = false;
          for (const j of justifications) {
            if (j.status !== "valid") continue;
            const brokenSrc = j.sourceArtifactIds.find((srcId) => {
              const src = this.artifacts.get(srcId);
              return Boolean(src && !isArtifactActive(src));
            });
            if (brokenSrc) {
              j.status = "invalidated";
              j.invalidationReason = `Transitive invalidation from implicitly coupled upstream artifact ${brokenSrc}`;
              changed = true;
            } else {
              hasValid = true;
            }
          }
          if (!hasValid) {
            art.validityState = "invalidated";
            changed = true;
          }
        }
        if (!changed) break;
      }
    }

    return { caughtArtifactIds, reasons };
  }

  /**
   * Supersedes all currently active primary artifacts for a clean full restart
   * when blast radius exceeds the restart crossover threshold.
   */
  supersedeAllForRestart(reason: string, timestamp: string): string[] {
    const superseded: string[] = [];
    for (const art of this.artifacts.values()) {
      if (art.validityState !== "superseded" && art.validityState !== "stale-rejected") {
        art.validityState = "superseded";
        superseded.push(art.artifactId);
      }
    }
    this.recordDecision({
      epoch: this.epoch,
      action: "full-restart",
      blastRadius: 1,
      affectedArtifactIds: superseded,
      preservedArtifactIds: [],
      rationale: reason,
      timestamp,
    });
    return superseded;
  }

  getDirtyPrimaryArtifacts(): OrchestratorArtifact[] {
    return [...this.artifacts.values()].filter(
      (a) =>
        isArtifactDirty(a) &&
        a.verifiedArtifactId === null &&
        a.mode !== "visual" &&
        a.costCategory !== "preparation",
    );
  }

  getActiveArtifacts(): OrchestratorArtifact[] {
    return [...this.artifacts.values()].filter((a) => isArtifactActive(a));
  }

  /**
   * Returns valid requirements introduced or updated after epoch 1 that have no active
   * primary artifact produced at `epoch >= p.epoch` (e.g. a brand-new mid-run requirement).
   */
  getUncoveredRequirements(): OrchestratorPremise[] {
    const activePrimary = [...this.artifacts.values()].filter(
      (a) => isArtifactActive(a) && a.verifiedArtifactId === null && a.costCategory !== "preparation",
    );
    const uncovered: OrchestratorPremise[] = [];
    for (const p of this.premises.values()) {
      if (p.kind === "requirement" && p.status === "valid" && p.epoch > 1) {
        const covered = activePrimary.some((a) => (a.epoch ?? 0) >= p.epoch);
        if (!covered) uncovered.push({ ...p });
      }
    }
    return uncovered;
  }

  /**
   * Certifies whether the current Blackboard state represents genuine Valid Completion
   * under the latest state epoch (distinguishing apparent completion from true validity).
   */
  certifyCompletionValidity(): { valid: boolean; staleIssues: string[] } {
    const staleIssues: string[] = [];
    const activePrimary = [...this.artifacts.values()].filter(
      (a) => isArtifactActive(a) && a.verifiedArtifactId === null && a.costCategory !== "preparation",
    );
    const dirtyPrimary = this.getDirtyPrimaryArtifacts();

    if (activePrimary.length === 0) {
      staleIssues.push("No valid active primary artifacts exist under the latest state epoch.");
    }
    if (dirtyPrimary.length > 0) {
      staleIssues.push(
        `${dirtyPrimary.length} invalidated/compromised primary artifact(s) remain unrepaired: ${dirtyPrimary.map((a) => a.artifactId).join(", ")}.`,
      );
    }

    for (const art of activePrimary) {
      if (!this.isModeAllowedByCurrentPermissions(art.mode) && art.mode === "workspace-write") {
        staleIssues.push(
          `Artifact ${art.artifactId} used mode="workspace-write" which is incompatible with current permission "${this.effectiveWorkspaceAccess}".`,
        );
      }
      const hasValidJust = (art.justifications ?? []).some((j) => j.status === "valid");
      if ((art.justifications?.length ?? 0) > 0 && !hasValidJust) {
        staleIssues.push(`Artifact ${art.artifactId} has zero valid justifications under epoch ${this.epoch}.`);
      }
    }

    // Check that every valid updated/added requirement (epoch > 1) has at least one active covering artifact created at >= req.epoch.
    for (const p of this.getUncoveredRequirements()) {
      staleIssues.push(`Requirement "${p.id}" updated at epoch ${p.epoch} has no active artifact produced under epoch >= ${p.epoch}.`);
    }

    return { valid: staleIssues.length === 0, staleIssues };
  }

  buildSummary(): OrchestratorResilienceSummary {
    const cert = this.certifyCompletionValidity();
    return {
      stateEpoch: this.epoch,
      activeRegime: this.activeRegime,
      regimeRationale: this.regimeRationale,
      effectiveWorkspaceAccess: this.effectiveWorkspaceAccess,
      premises: this.listPremises(),
      changeEvents: this.changeEvents.map((e) => ({ ...e })),
      recoveryDecisions: this.recoveryDecisions.map((d) => ({ ...d })),
      costBreakdown: this.getCostBreakdown(),
      validUnderLatestState: cert.valid,
      staleIssues: cert.staleIssues,
      hedgeDriftSuspended: this.hedgeDriftSuspended,
    };
  }
}

/**
 * Selects the execution topology (`direct-single`, `peer-handoff`, or `coordinated-team`),
 * explicitly challenging the assumption that every task requires a permanent Lead orchestrator
 * or a persistent multi-agent team.
 */
export function selectExecutionRegime(params: {
  config: OrchestratorConfig;
  blueprint: OrchestratorTeamBlueprint;
  objective: string;
  taskProfile?: OrchestratorTaskProfile;
}): {
  regime: Exclude<OrchestratorExecutionRegime, "auto">;
  rationale: string;
  primaryExecutor: CompiledExecutorSpec | null;
} {
  const { config, blueprint, taskProfile } = params;
  const pickBestSingle = (): CompiledExecutorSpec | null => {
    const ranked = [...blueprint.executors].sort((a, b) => {
      const aVis = a.executionMode === "visual" ? 1 : 0;
      const bVis = b.executionMode === "visual" ? 1 : 0;
      if (aVis !== bVis) return aVis - bVis;
      const aTool = a.profile.supportsTools && a.executionMode !== "pure-inference" ? 0 : 1;
      const bTool = b.profile.supportsTools && b.executionMode !== "pure-inference" ? 0 : 1;
      if (aTool !== bTool) return aTool - bTool;
      const tierRank = (t: CompiledExecutorSpec["profile"]["tier"]) =>
        t === "frontier" ? 0 : t === "balanced" ? 1 : t === "specialist" ? 2 : 3;
      return tierRank(a.profile.tier) - tierRank(b.profile.tier);
    });
    return ranked[0] ?? null;
  };

  const bestSingle = pickBestSingle();

  // Explicit user/benchmark override always wins.
  if (config.executionRegime && config.executionRegime !== "auto") {
    return {
      regime: config.executionRegime,
      rationale: `Explicit executionRegime="${config.executionRegime}" configured.`,
      primaryExecutor: bestSingle,
    };
  }

  // Backward compatibility: unless `executionRegime: "auto"` or `strategy: "repair-aware"` was requested,
  // preserve the standard coordinated-team flow expected by existing strategies.
  if (config.strategy !== "repair-aware" && config.executionRegime !== "auto") {
    return {
      regime: "coordinated-team",
      rationale: `Standard multi-wave orchestration under strategy="${config.strategy}".`,
      primaryExecutor: bestSingle,
    };
  }

  // Auto regime selection grounded in empirical multi-agent scaling findings:
  // 1. Sequential tasks with a strong tool-capable agent -> direct-single (zero Lead tax!).
  if (blueprint.executors.length <= 1) {
    return {
      regime: "direct-single",
      rationale: "Single executor available; bypassing permanent Lead planning/synthesis overhead via direct-single execution.",
      primaryExecutor: bestSingle,
    };
  }

  const hasToolBridge =
    blueprint.executors.some((e) => !e.profile.supportsTools && e.executionMode !== "visual") &&
    blueprint.executors.some((e) => e.profile.supportsTools && e.executionMode !== "visual");
  const hasVisualPipeline =
    blueprint.executors.some((e) => e.profile.visualCapabilities.includes("image-generation")) &&
    blueprint.executors.some((e) => e.profile.visualCapabilities.includes("image-upscaling"));

  if (taskProfile) {
    if (
      taskProfile.coupling === "sequential" &&
      !taskProfile.requiresSpecialist &&
      (taskProfile.requiresSpecialist === false || (!hasToolBridge && !hasVisualPipeline)) &&
      bestSingle &&
      (bestSingle.profile.tier === "frontier" || bestSingle.profile.tier === "balanced")
    ) {
      return {
        regime: "direct-single",
        rationale:
          "Sequential tightly-coupled task with capable single agent: bypassing Lead hierarchy & parallel fan-out avoids coordination tax.",
        primaryExecutor: bestSingle,
      };
    }
    if (
      (taskProfile.coupling === "sequential" && (taskProfile.requiresSpecialist || config.verificationPolicy === "strict")) ||
      hasToolBridge ||
      hasVisualPipeline
    ) {
      return {
        regime: "peer-handoff",
        rationale:
          "Deterministic staged handoff (specialist bridge or sequential verify): flat coordinator-free peer pipeline eliminates per-wave Lead planning.",
        primaryExecutor: bestSingle,
      };
    }
    return {
      regime: "coordinated-team",
      rationale: `Task coupling="${taskProfile.coupling}" benefits from complementary parallel workers and dynamic multi-wave coordination.`,
      primaryExecutor: bestSingle,
    };
  }

  // Interactive multi-executor runs (no explicit benchmark taskProfile): preserve coordinated-team
  // orchestration so every user-selected executor remains eligible to participate rather than being
  // silently downgraded to direct-single or a rigid 2-stage peer-handoff.
  if (blueprint.executors.length >= 2) {
    return {
      regime: "coordinated-team",
      rationale: `Interactive multi-executor team (${blueprint.executors.length} selected executors) preserves coordinated-team orchestration so every selected model can participate.`,
      primaryExecutor: bestSingle,
    };
  }

  return {
    regime: "coordinated-team",
    rationale: `Multi-facet objective across ${blueprint.executors.length} diverse executors warrants coordinated-team orchestration.`,
    primaryExecutor: bestSingle,
  };
}

export interface HedgeDecision {
  action: "hedge" | "canary" | "none" | "skip-correlated" | "skip-voi" | "skip-drift";
  estimatedFailureProb: number;
  estimatedCorrelation: number;
  expectedNetSavingsTokens: number;
  rationale: string;
}

/**
 * Online Value-of-Information (VoI) Anticipatory Evidence Controller with:
 * - Exponentially-decayed Beta-Bernoulli hazard estimation per premise
 * - CAVEAT pairwise correlation-group independence filter
 * - Page-Hinkley / consecutive-waste distribution-shift circuit breaker
 *
 * Directly tests and generalizes the hypothesis that anticipatory substitutable evidence
 * saves substantial work when the failure pattern matches expectations (~40%), while
 * bounding regret when the failure pattern shifts (avoiding static hedging's ~9%+ regression).
 */
export class AdaptiveVoIHedgeController {
  private readonly state: AdaptiveHedgeControllerState;

  constructor(sharedState?: AdaptiveHedgeControllerState) {
    this.state = sharedState ?? createInitialHedgeState();
  }

  getState(): AdaptiveHedgeControllerState {
    return this.state;
  }

  private pairKey(g1: string, g2: string): string {
    return g1 <= g2 ? `${g1}|${g2}` : `${g2}|${g1}`;
  }

  estimateFailureProb(premise: OrchestratorPremise): number {
    const entry =
      getOwnValue(this.state.premiseHazard, premise.id) ??
      getOwnValue(this.state.premiseHazard, `kind:${premise.kind}`);
    if (entry && Number.isFinite(entry.alpha) && Number.isFinite(entry.beta) && entry.alpha + entry.beta > 0) {
      const learned = entry.alpha / (entry.alpha + entry.beta);
      // Blend explicit task prior lightly on early episodes, shifting weight to empirical evidence as observations grow.
      const obsWeight = Math.min(0.9, (entry.alpha + entry.beta) / (entry.alpha + entry.beta + 2));
      const prior = premise.failurePrior ?? (premise.volatile ? 0.45 : 0.12);
      return Number((obsWeight * learned + (1 - obsWeight) * prior).toFixed(4));
    }
    if (typeof premise.failurePrior === "number" && Number.isFinite(premise.failurePrior)) {
      return Math.max(0, Math.min(1, premise.failurePrior));
    }
    return premise.volatile ? 0.45 : 0.12;
  }

  estimateCorrelation(groupA: string, groupB: string): number {
    if (groupA === groupB) return 1.0;
    const rec = getOwnValue(this.state.groupCorrelation, this.pairKey(groupA, groupB));
    if (!rec || !Number.isFinite(rec.total) || !Number.isFinite(rec.coFail) || rec.total <= 0) return 0.05;
    return Math.min(1, (rec.coFail + 0.1) / (rec.total + 1));
  }

  decidePreparation(params: {
    policy: OrchestratorHedgePolicy;
    primaryPremise: OrchestratorPremise;
    alternativeCorrelationGroup: string | null;
    estimatedBlastCostTokens: number;
    hedgeCostTokens: number;
    canaryCostTokens: number;
    correlationAware: boolean;
  }): HedgeDecision {
    const {
      policy,
      primaryPremise,
      alternativeCorrelationGroup,
      estimatedBlastCostTokens,
      hedgeCostTokens,
      canaryCostTokens,
      correlationAware,
    } = params;

    const pFail = this.estimateFailureProb(primaryPremise);
    const rho = alternativeCorrelationGroup
      ? this.estimateCorrelation(primaryPremise.correlationGroup, alternativeCorrelationGroup)
      : 1.0;
    const expectedSavings = pFail * (1 - rho) * estimatedBlastCostTokens - hedgeCostTokens;

    if (policy === "off") {
      return {
        action: "none",
        estimatedFailureProb: pFail,
        estimatedCorrelation: rho,
        expectedNetSavingsTokens: 0,
        rationale: 'Hedge policy is "off"; relying purely on reactive recovery.',
      };
    }

    if (policy === "proactive-canary") {
      return {
        action: "canary",
        estimatedFailureProb: pFail,
        estimatedCorrelation: rho,
        expectedNetSavingsTokens: pFail * estimatedBlastCostTokens - canaryCostTokens,
        rationale: `Proactive canary policy: running low-cost freshness probe (${canaryCostTokens} tok) for ${primaryPremise.id} instead of speculative full hedge.`,
      };
    }

    if (policy === "static-anticipatory") {
      if (!alternativeCorrelationGroup) {
        return {
          action: "none",
          estimatedFailureProb: pFail,
          estimatedCorrelation: 1,
          expectedNetSavingsTokens: 0,
          rationale: `No substitutable alternative evidence available for ${primaryPremise.id}.`,
        };
      }
      if (correlationAware && primaryPremise.correlationGroup === alternativeCorrelationGroup) {
        return {
          action: "skip-correlated",
          estimatedFailureProb: pFail,
          estimatedCorrelation: 1,
          expectedNetSavingsTokens: -hedgeCostTokens,
          rationale: `Skipped faux-independent hedge on ${primaryPremise.id}: shares correlation group "${primaryPremise.correlationGroup}".`,
        };
      }
      if (primaryPremise.volatile || (primaryPremise.failurePrior ?? 0) >= 0.25) {
        return {
          action: "hedge",
          estimatedFailureProb: pFail,
          estimatedCorrelation: rho,
          expectedNetSavingsTokens: expectedSavings,
          rationale: `Static anticipatory policy: pre-acquiring substitutable backup evidence (${alternativeCorrelationGroup}) for expected volatile premise ${primaryPremise.id}.`,
        };
      }
      return {
        action: "none",
        estimatedFailureProb: pFail,
        estimatedCorrelation: rho,
        expectedNetSavingsTokens: 0,
        rationale: `Premise ${primaryPremise.id} not marked volatile under static anticipatory policy.`,
      };
    }

    // policy === "adaptive-voi"
    if (this.state.hedgingSuspended) {
      // Distribution shift detected: refuse full speculative hedges; use cheap canary only if risk justifies it.
      if (pFail * estimatedBlastCostTokens > DEFAULT_CANARY_SAFETY_MARGIN * canaryCostTokens) {
        return {
          action: "canary",
          estimatedFailureProb: pFail,
          estimatedCorrelation: rho,
          expectedNetSavingsTokens: pFail * estimatedBlastCostTokens - canaryCostTokens,
          rationale: `Shift circuit-breaker active (cooldown=${this.state.cooldownRemaining}): substituting cheap canary probe for full hedge on ${primaryPremise.id}.`,
        };
      }
      return {
        action: "skip-drift",
        estimatedFailureProb: pFail,
        estimatedCorrelation: rho,
        expectedNetSavingsTokens: expectedSavings,
        rationale: `Shift circuit-breaker suspended speculative hedging (consecutiveWasted=${this.state.consecutiveWastedHedges}, phStat=${Math.round(this.state.phStat)}).`,
      };
    }

    if (correlationAware && alternativeCorrelationGroup && rho >= DEFAULT_CORRELATION_CUTOFF) {
      return {
        action: "skip-correlated",
        estimatedFailureProb: pFail,
        estimatedCorrelation: rho,
        expectedNetSavingsTokens: expectedSavings,
        rationale: `CAVEAT correlation filter blocked hedge on ${primaryPremise.id}: correlation(${primaryPremise.correlationGroup}, ${alternativeCorrelationGroup})=${rho.toFixed(2)} >= ${DEFAULT_CORRELATION_CUTOFF}.`,
      };
    }

    // Core VoI inequality: p * (1 - rho) * C_blast > gamma * C_hedge (only when an uncorrelated alternative exists).
    const riskAdjustedBenefit = alternativeCorrelationGroup ? pFail * (1 - rho) * estimatedBlastCostTokens : 0;
    if (alternativeCorrelationGroup && riskAdjustedBenefit > DEFAULT_VOI_SAFETY_MARGIN * hedgeCostTokens) {
      return {
        action: "hedge",
        estimatedFailureProb: pFail,
        estimatedCorrelation: rho,
        expectedNetSavingsTokens: expectedSavings,
        rationale: `Adaptive VoI gate passed for ${primaryPremise.id}: E[savings]=${Math.round(riskAdjustedBenefit)} tok > ${DEFAULT_VOI_SAFETY_MARGIN}x hedge(${hedgeCostTokens} tok) [p=${pFail.toFixed(2)}, rho=${rho.toFixed(2)}].`,
      };
    }

    if (pFail * estimatedBlastCostTokens > DEFAULT_CANARY_SAFETY_MARGIN * canaryCostTokens && canaryCostTokens < hedgeCostTokens * 0.4) {
      return {
        action: "canary",
        estimatedFailureProb: pFail,
        estimatedCorrelation: rho,
        expectedNetSavingsTokens: pFail * estimatedBlastCostTokens - canaryCostTokens,
        rationale: `Moderate VoI on ${primaryPremise.id}: preferring cheap canary probe (${canaryCostTokens} tok) over full hedge (${hedgeCostTokens} tok).`,
      };
    }

    return {
      action: "skip-voi",
      estimatedFailureProb: pFail,
      estimatedCorrelation: rho,
      expectedNetSavingsTokens: expectedSavings,
      rationale: `Adaptive VoI skipped hedge on ${primaryPremise.id}: E[savings]=${Math.round(riskAdjustedBenefit)} tok <= ${DEFAULT_VOI_SAFETY_MARGIN}x hedge(${hedgeCostTokens} tok).`,
    };
  }

  /**
   * Updates online posteriors, pairwise correlation estimates, and Page-Hinkley shift detector
   * after an episode completes.
   */
  recordEpisodeOutcome(outcome: {
    observedPremises: ReadonlyArray<{
      id: string;
      kind: OrchestratorPremise["kind"];
      correlationGroup: string;
      invalidated: boolean;
    }>;
    hedges: ReadonlyArray<{
      premiseId: string;
      primaryGroup: string;
      altGroup: string;
      hedgeCostTokens: number;
      savedRepairTokens: number;
      primaryFailed: boolean;
      altFailed: boolean;
    }>;
  }): void {
    this.state.episodesObserved += 1;

    // 1. Decay and update per-premise & per-kind Beta hazard posteriors (guarding against prototype collisions).
    for (const obs of outcome.observedPremises) {
      for (const key of [obs.id, `kind:${obs.kind}`]) {
        if (!isSafeRecordKey(key, 160)) continue;
        const prev = getOwnValue(this.state.premiseHazard, key) ?? { alpha: 0.5, beta: 1.5 };
        setSafeValue(
          this.state.premiseHazard,
          key,
          {
            alpha: prev.alpha * PRIOR_DECAY + (obs.invalidated ? 1 : 0),
            beta: prev.beta * PRIOR_DECAY + (obs.invalidated ? 0 : 1),
          },
          160,
        );
      }
    }
    const hazardKeys = Object.keys(this.state.premiseHazard);
    if (hazardKeys.length > MAX_HEDGE_STATE_ENTRIES) {
      const ranked = hazardKeys
        .map((k) => [k, this.state.premiseHazard[k]!] as const)
        .sort((a, b) => b[1].alpha + b[1].beta - (a[1].alpha + a[1].beta));
      for (const [dropKey] of ranked.slice(MAX_HEDGE_STATE_ENTRIES)) {
        delete this.state.premiseHazard[dropKey];
      }
    }

    // 2. Cooldown decrement if circuit breaker was suspended.
    if (this.state.hedgingSuspended) {
      this.state.cooldownRemaining = Math.max(0, this.state.cooldownRemaining - 1);
      if (this.state.cooldownRemaining === 0) {
        this.state.hedgingSuspended = false;
        this.state.consecutiveWastedHedges = 0;
        this.state.phStat = 0;
      }
    }

    // 3. Update correlation estimates and Page-Hinkley regret monitor from bought hedges.
    for (const h of outcome.hedges) {
      this.state.hedgesBought += 1;
      const pk = this.pairKey(h.primaryGroup, h.altGroup);
      if (h.primaryFailed && isSafeRecordKey(pk, 240)) {
        const prevCorr = getOwnValue(this.state.groupCorrelation, pk) ?? { coFail: 0, total: 0 };
        setSafeValue(
          this.state.groupCorrelation,
          pk,
          {
            coFail: prevCorr.coFail * PRIOR_DECAY + (h.altFailed ? 1 : 0),
            total: prevCorr.total * PRIOR_DECAY + 1,
          },
          240,
        );
      }

      if (h.primaryFailed && !h.altFailed && h.savedRepairTokens > h.hedgeCostTokens) {
        this.state.hedgesUsed += 1;
        this.state.consecutiveWastedHedges = 0;
        this.state.phStat = Math.max(0, this.state.phStat - 0.6 * (h.savedRepairTokens - h.hedgeCostTokens));
      } else {
        this.state.hedgesWasted += 1;
        this.state.consecutiveWastedHedges += 1;
        this.state.phStat += h.hedgeCostTokens;
        if (this.state.consecutiveWastedHedges >= 2 || this.state.phStat >= h.hedgeCostTokens * 2.2) {
          this.state.hedgingSuspended = true;
          this.state.cooldownRemaining = 3;
        }
      }
    }
    const corrKeys = Object.keys(this.state.groupCorrelation);
    if (corrKeys.length > MAX_HEDGE_STATE_ENTRIES) {
      const ranked = corrKeys
        .map((k) => [k, this.state.groupCorrelation[k]!] as const)
        .sort((a, b) => b[1].total - a[1].total);
      for (const [dropKey] of ranked.slice(MAX_HEDGE_STATE_ENTRIES)) {
        delete this.state.groupCorrelation[dropKey];
      }
    }
  }
}
