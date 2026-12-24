import type { SynapticEdgeKind } from "../rendering/index.js";
import type {
  ClaimClusterSummary,
  ClaimPoolSummary,
  FaultLineRecord,
  OrchestratorAgentSelection,
  OrchestratorArtifactView,
  OrchestratorCatalogEntry,
  OrchestratorCatalogSnapshot,
  OrchestratorCompiledExecutorView,
  OrchestratorDispatchView,
  OrchestratorExecutionRegime,
  OrchestratorExecutorMode,
  OrchestratorHardwareInfo,
  OrchestratorHarborSummaryView,
  OrchestratorHedgePolicy,
  OrchestratorLocality,
  OrchestratorRecoveryPolicy,
  OrchestratorRunPhase,
  OrchestratorRunStatus,
  OrchestratorRunView,
  OrchestratorStrategy,
  OrchestratorTeamBlueprint,
  OrchestratorVerificationPolicy,
  OrchestratorWaveView,
  OrchestratorWorkspaceAccess,
  ProviderId,
} from "../types.js";

export const ORCHESTRATOR_MAX_EXECUTORS = 8;

export interface OrchestratorDraftState {
  readonly orchestrator: OrchestratorAgentSelection | null;
  readonly executors: OrchestratorAgentSelection[];
  readonly strategy: OrchestratorStrategy;
  readonly verificationPolicy: OrchestratorVerificationPolicy;
  readonly workspaceAccess: OrchestratorWorkspaceAccess;
  readonly maxWaves: number;
  readonly maxParallel: number;
  readonly executionRegime?: OrchestratorExecutionRegime;
  readonly recoveryPolicy?: OrchestratorRecoveryPolicy;
  readonly hedgePolicy?: OrchestratorHedgePolicy;
}

export const ORCHESTRATOR_DRAFT_STORAGE_KEY = "ancilla:orchestrator-draft:v1";

export function defaultOrchestratorDraft(): OrchestratorDraftState {
  return {
    orchestrator: null,
    executors: [],
    strategy: "adaptive",
    verificationPolicy: "auto",
    workspaceAccess: "workspace-write",
    maxWaves: 4,
    maxParallel: 4,
  };
}

export function selectionRefKey(sel: Pick<OrchestratorAgentSelection, "providerId" | "accountId" | "modelId">): string {
  return `${sel.providerId}::${sel.accountId ?? ""}::${sel.modelId}`;
}

export function orchestratorLive(run: Pick<OrchestratorRunView, "status">): boolean {
  return run.status === "queued" || run.status === "running";
}

export function orchestratorEnded(run: Pick<OrchestratorRunView, "status">): boolean {
  return !orchestratorLive(run);
}

export const ORCHESTRATOR_STATUS_LABEL: Readonly<Record<OrchestratorRunStatus, string>> = {
  queued: "Queued",
  running: "Orchestrating",
  completed: "Synthesized",
  partial: "Partial synthesis",
  failed: "Failed",
  cancelled: "Stopped",
  interrupted: "Interrupted",
};

export const ORCHESTRATOR_PHASE_LABEL: Readonly<Record<OrchestratorRunPhase, string>> = {
  initializing: "Compiling team blueprint",
  planning: "Lead planning next wave",
  probing: "Probing premises & hedging",
  executing: "Executors running wave",
  verifying: "Cross-model verification",
  refining: "Reflexive refinement & repair",
  repairing: "Selective change recovery",
  debating: "Dialectical multi-agent debate",
  synthesizing: "Lead synthesizing emergent answer",
  done: "Complete",
};

/** Strategies whose teams work independently and then come to one result, unless the settings ask for a planned run. */
const CONVERGING_STRATEGIES: ReadonlySet<OrchestratorStrategy> = new Set(["adaptive", "parallel-consensus", "emergent-convergence"]);

/**
 * Whether the Lead is asked to plan this run's next wave. The first wave shows it. Before there is one, it follows from the
 * settings, by the rule that the engine goes by.
 */
export function leadPlans(run: OrchestratorRunView): boolean {
  if ((run.resilience?.activeRegime ?? "coordinated-team") !== "coordinated-team") return false;
  if (run.waves[0]?.dispatches.some((d) => d.independent)) {
    // Outside a project the Lead takes over if nobody has an answer that stands.
    return !run.versions && !run.blackboard.some((a) => a.verifiedArtifactId === null && artifactStands(a));
  }
  const { executors } = run.blueprint;
  return (
    run.waves.length > 0 ||
    run.config.executionRegime === "coordinated-team" ||
    !CONVERGING_STRATEGIES.has(run.config.strategy) ||
    run.config.verificationPolicy === "strict" ||
    run.txnMode === "degraded-in-place" ||
    executors.length < 2 ||
    executors.some((e) => e.executionMode === "visual")
  );
}

/** What a live run is doing. Between the waves of a team that nobody plans, it is not the Lead that is at work. */
export function orchestratorPhaseLabel(run: OrchestratorRunView): string {
  if ((run.waves.length > 0 && run.phase !== "planning") || leadPlans(run)) return ORCHESTRATOR_PHASE_LABEL[run.phase];
  // Nothing stands before the first wave, nor when a change has made void what was done: then the team starts over.
  if (!run.blackboard.some(artifactStands)) return "Preparing the team";
  return run.versions ? "Applying the result" : "Deciding the next step";
}

export const ORCHESTRATOR_STRATEGIES: ReadonlyArray<{
  value: OrchestratorStrategy;
  label: string;
  short: string;
  description: string;
}> = [
  {
    value: "adaptive",
    label: "Adaptive DAG",
    short: "Adaptive",
    description: "Each model does the whole request on its own; then what they differ on is settled into one answer or one set of project changes.",
  },
  {
    value: "repair-aware",
    label: "Repair-Aware Adaptive",
    short: "Repair-Aware",
    description: "Tracks justifications, correlation domains, and state epochs; adapts execution regime and recovers selectively when premises or permissions change.",
  },
  {
    value: "emergent-convergence",
    label: "Emergent Convergence",
    short: "Emergent",
    description: "Works like Adaptive; under Team DAG it verifies and debates until contradictions reach zero.",
  },
  {
    value: "parallel-consensus",
    label: "Parallel + Consensus",
    short: "Consensus",
    description: "Every model answers independently, then each point where they differ is settled.",
  },
  {
    value: "pipeline-verify",
    label: "Pipeline + Verify",
    short: "Pipeline",
    description: "Stages specialist handoffs sequentially with cross-family verification before synthesis.",
  },
  {
    value: "fast-delegate",
    label: "Fast Delegate",
    short: "Fast",
    description: "Single decisive parallel wave followed immediately by lead synthesis for lower latency.",
  },
];

export const ORCHESTRATOR_VERIFICATION_OPTIONS: ReadonlyArray<{
  value: OrchestratorVerificationPolicy;
  label: string;
  description: string;
}> = [
  { value: "auto", label: "Auto Cross-Check", description: "Lead triggers cross-family audits on high-stakes findings or edits." },
  { value: "strict", label: "Strict Verify", description: "Always runs an independent cross-model verification pass before finalizing." },
  { value: "off", label: "Off", description: "Skip dedicated verification waves for fastest turnaround." },
];

export const ORCHESTRATOR_ACCESS_OPTIONS: ReadonlyArray<{
  value: OrchestratorWorkspaceAccess;
  label: string;
  description: string;
}> = [
  { value: "workspace-write", label: "Workspace Edits", description: "Tool-capable executors can read, edit project files, and run project tests." },
  { value: "read-only", label: "Read-Only", description: "Executors inspect files and analyze only; no writes or mutating commands." },
  { value: "full", label: "Full Access", description: "Unrestricted tool approval inside the workspace sandbox." },
];

export const ORCHESTRATOR_REGIME_OPTIONS: ReadonlyArray<{
  value: OrchestratorExecutionRegime;
  label: string;
  description: string;
}> = [
  {
    value: "auto",
    label: "Auto",
    description: "Ancilla picks: models work independently, and one of them settles their differences into one result.",
  },
  {
    value: "direct-single",
    label: "Direct Single",
    description: "Runs one strong executor directly with zero permanent Lead planning or synthesis overhead.",
  },
  {
    value: "peer-handoff",
    label: "Peer Handoff",
    description: "Coordinator-free 2-stage specialist pipeline without per-wave Lead re-planning.",
  },
  {
    value: "coordinated-team",
    label: "Team DAG",
    description: "The Lead plans every wave, with verification and debate, before writing the synthesis.",
  },
];

export const ORCHESTRATOR_RECOVERY_OPTIONS: ReadonlyArray<{
  value: OrchestratorRecoveryPolicy;
  label: string;
  description: string;
}> = [
  {
    value: "adaptive",
    label: "Adaptive",
    description: "Survives via alternative justifications, repairs locally on narrow blast, or restarts on pivots.",
  },
  {
    value: "local-repair",
    label: "Local Repair",
    description: "Selectively recomputes only invalidated artifacts while preserving unaffected work.",
  },
  {
    value: "restart",
    label: "Clean Restart",
    description: "Supersedes prior work and replans from scratch whenever a premise changes.",
  },
  {
    value: "off",
    label: "Off",
    description: "Disables mid-run recovery waves.",
  },
];

export const ORCHESTRATOR_HEDGE_OPTIONS: ReadonlyArray<{
  value: OrchestratorHedgePolicy;
  label: string;
  description: string;
}> = [
  {
    value: "adaptive-voi",
    label: "Adaptive VoI",
    description: "Buys uncorrelated backup evidence only when expected savings beat cost; auto-pauses on drift.",
  },
  {
    value: "proactive-canary",
    label: "Canary Probe",
    description: "Runs cheap pre-flight freshness probes before Wave 1 without full speculative backups.",
  },
  {
    value: "static-anticipatory",
    label: "Static Hedge",
    description: "Always pre-acquires substitutable backup evidence for volatile premises.",
  },
  {
    value: "off",
    label: "Off",
    description: "No upfront preparation; rely purely on reactive recovery.",
  },
];

export const EXECUTOR_MODE_OPTIONS: ReadonlyArray<{
  value: OrchestratorExecutorMode;
  label: string;
  short: string;
}> = [
  { value: "workspace-write", label: "Workspace Write", short: "Write" },
  { value: "read-only", label: "Read-Only Tools", short: "Read" },
  { value: "pure-inference", label: "Pure Inference", short: "Pure" },
  { value: "visual", label: "Visual Pipeline", short: "Visual" },
];

export type CatalogFilterCategory = "all" | "cloud" | "local" | "coding" | "specialists" | "visual";

export function filterOrchestratorCatalog(
  models: readonly OrchestratorCatalogEntry[],
  opts: { query: string; category: CatalogFilterCategory; includeCanonicalDuplicates?: boolean },
): OrchestratorCatalogEntry[] {
  const q = opts.query.trim().toLowerCase();
  return models.filter((m) => {
    if (!opts.includeCanonicalDuplicates && m.isCanonicalDuplicate && !q) {
      return false;
    }
    switch (opts.category) {
      case "cloud":
        if (m.locality !== "cloud") return false;
        break;
      case "local":
        if (m.locality !== "local" && m.locality !== "tailnet") return false;
        break;
      case "coding":
        if (!m.profile.domains.includes("coding") && !m.profile.domains.includes("architecture")) return false;
        break;
      case "specialists":
        if (
          m.profile.tier !== "specialist" &&
          !m.profile.domains.includes("biomedical") &&
          !m.profile.domains.includes("single-cell-biology") &&
          !m.profile.domains.includes("uncensored-analysis")
        ) {
          return false;
        }
        break;
      case "visual":
        if (m.profile.tier !== "visual" && m.profile.visualCapabilities.length === 0) return false;
        break;
      default:
        break;
    }
    if (!q) return true;
    const hay = [
      m.displayLabel,
      m.modelId,
      m.accountLabel,
      m.providerDisplayName,
      m.description ?? "",
      m.profile.family,
      m.profile.defaultRole,
      ...m.profile.domains,
    ]
      .join(" ")
      .toLowerCase();
    return hay.includes(q);
  });
}

export interface CatalogAccountGroup {
  groupKey: string;
  providerId: ProviderId;
  providerDisplayName: string;
  accountId: string | null;
  accountLabel: string;
  locality: "local" | "cloud" | "tailnet";
  models: OrchestratorCatalogEntry[];
}

export function groupCatalogByAccount(models: readonly OrchestratorCatalogEntry[]): CatalogAccountGroup[] {
  const groups = new Map<string, CatalogAccountGroup>();
  for (const m of models) {
    const key = `${m.providerId}::${m.accountId ?? ""}`;
    let grp = groups.get(key);
    if (!grp) {
      grp = {
        groupKey: key,
        providerId: m.providerId,
        providerDisplayName: m.providerDisplayName,
        accountId: m.accountId,
        accountLabel: m.accountLabel,
        locality: m.locality,
        models: [],
      };
      groups.set(key, grp);
    }
    grp.models.push(m);
  }
  return [...groups.values()];
}

/**
 * Ensures the draft has a valid Orchestrator Lead + at least one Executor from the available
 * catalog whenever the user enters Orchestrator Mode for the first time (zero typing required).
 */
export function resolveInitialOrchestratorDraft(
  catalog: OrchestratorCatalogSnapshot,
  current: OrchestratorDraftState,
): OrchestratorDraftState {
  const readyMap = new Map<string, OrchestratorCatalogEntry>();
  for (const m of catalog.models) {
    if (m.available) readyMap.set(m.refKey, m);
  }

  const currentLeadValid =
    current.orchestrator !== null &&
    readyMap.has(selectionRefKey(current.orchestrator)) &&
    readyMap.get(selectionRefKey(current.orchestrator))!.profile.canOrchestrate;

  const validCurrentExecs = current.executors.filter((e) => readyMap.has(selectionRefKey(e)));

  if (currentLeadValid && validCurrentExecs.length > 0) {
    return validCurrentExecs.length === current.executors.length ? current : { ...current, executors: validCurrentExecs };
  }

  // Prefer the #1 smart preset generated from this user's actual models!
  const firstPreset = catalog.presets[0];
  if (firstPreset && !currentLeadValid && validCurrentExecs.length === 0) {
    return {
      ...current,
      orchestrator: { ...firstPreset.orchestrator },
      executors: firstPreset.executors.map((e, idx) => ({ ...e, agentKey: `exec_${idx + 1}` })),
      strategy: firstPreset.strategy,
      verificationPolicy: firstPreset.verificationPolicy,
    };
  }

  const readyPrimary = catalog.models.filter((m) => m.available && !m.isCanonicalDuplicate);
  const leadEntry = currentLeadValid
    ? readyMap.get(selectionRefKey(current.orchestrator!))!
    : readyPrimary.find((m) => m.profile.canOrchestrate && m.profile.tier === "frontier") ??
      readyPrimary.find((m) => m.profile.canOrchestrate) ??
      null;

  if (!leadEntry) return current;

  const executors =
    validCurrentExecs.length > 0
      ? validCurrentExecs
      : (() => {
          const others = readyPrimary.filter((m) => m.refKey !== leadEntry.refKey);
          const diffFamily = others.find((m) => m.profile.family !== leadEntry.profile.family && m.profile.tier !== "visual");
          const picks = diffFamily ? [diffFamily] : others.slice(0, 1);
          if (picks.length === 0) picks.push(leadEntry);
          return picks.map((p, idx) => ({
            agentKey: `exec_${idx + 1}`,
            providerId: p.providerId,
            accountId: p.accountId,
            modelId: p.modelId,
            executionMode: p.profile.defaultExecutionMode,
          }));
        })();

  return {
    ...current,
    orchestrator: currentLeadValid
      ? current.orchestrator
      : {
          providerId: leadEntry.providerId,
          accountId: leadEntry.accountId,
          modelId: leadEntry.modelId,
        },
    executors,
  };
}

/** Planning the next wave and writing the answer come after the work of the waves so far. */
const PHASE_ORDER: Readonly<Record<OrchestratorRunPhase, number>> = {
  initializing: 0,
  probing: 1,
  executing: 1,
  verifying: 1,
  refining: 1,
  repairing: 1,
  debating: 1,
  planning: 2,
  synthesizing: 3,
  done: 4,
};

/**
 * How far a live run is, the most telling first. The wave it is at and an agent's tool calls are not in it: the one goes
 * back when no further wave is needed, the other when the agent starts again.
 */
function progressOf(run: OrchestratorRunView): readonly (string | number)[] {
  const moments = [run, ...run.waves, ...run.waves.flatMap((w) => w.dispatches)].flatMap((r) => [r.startedAt, r.endedAt]).filter((at) => at !== null);
  return [
    moments.reduce((latest, at) => (at > latest ? at : latest), ""),
    run.resilience?.stateEpoch ?? 1,
    // A wave and its first agent may begin within the same millisecond.
    moments.length,
    run.blackboard.length,
    run.usage.totalTokens,
    PHASE_ORDER[run.phase],
    run.versions?.appliedArtifactId ? 1 : 0,
  ];
}

/**
 * Whether `candidate` is behind `current` (e.g., an HTTP POST response returning `queued / initializing` after SSE
 * already delivered `running / planning`). `inDoubt` is the answer where nothing tells the two apart.
 */
export function isStaleRunSnapshot(current: OrchestratorRunView, candidate: OrchestratorRunView, inDoubt: boolean): boolean {
  // A run starts again when it is resumed, and may start over: then there is less of it than before, but it is newer.
  if (current.startedAt && candidate.startedAt && current.startedAt !== candidate.startedAt) {
    return candidate.startedAt < current.startedAt;
  }
  if (orchestratorEnded(current) && orchestratorLive(candidate)) {
    // Allow an explicitly resumed interrupted run to transition back to live running across HTTP & SSE updates.
    if (
      current.status === "interrupted" &&
      candidate.status === "running" &&
      candidate.waves.length >= current.waves.length &&
      candidate.blackboard.length >= current.blackboard.length
    ) {
      return false;
    }
    return (candidate.startedAt ?? "") <= (current.endedAt ?? "");
  }
  if (orchestratorLive(current) && orchestratorEnded(candidate)) return false;
  if (orchestratorEnded(current) && orchestratorEnded(candidate)) {
    // Prefer whichever terminal snapshot already carries synthesisPath or synthesis.
    if (current.synthesisPath && !candidate.synthesisPath) return true;
    if (current.synthesis && !candidate.synthesis) return true;
    return false;
  }
  const [shown, offered] = [progressOf(current), progressOf(candidate)];
  const at = shown.findIndex((fact, i) => fact !== offered[i]);
  if (at >= 0) return offered[at]! < shown[at]!;
  // While agents only make calls, none of that changes. Then the calls tell, if they all point the same way.
  const callsOf = (run: OrchestratorRunView) => run.waves.flatMap((w) => w.dispatches.map((d) => d.toolCalls));
  const [made, told] = [callsOf(current), callsOf(candidate)];
  const fewer = told.some((n, i) => n < made[i]!);
  return fewer === told.some((n, i) => n > made[i]!) ? inDoubt : fewer;
}

export function reconcileOrchestratorRuns(
  existing: readonly OrchestratorRunView[],
  incoming: readonly OrchestratorRunView[],
  replacing?: string,
): OrchestratorRunView[] {
  let changed = false;
  const byId = new Map<string, OrchestratorRunView>();
  for (const run of existing) {
    if (replacing && run.runId === replacing) {
      changed = true;
      continue;
    }
    byId.set(run.runId, run);
  }
  for (const next of incoming) {
    const prev = byId.get(next.runId);
    if (!prev) {
      byId.set(next.runId, next);
      changed = true;
      continue;
    }
    // Never let a stale queued/earlier snapshot overwrite a more progressed or finished one.
    // Where the two cannot be told apart, the stream brings what is newer.
    if (isStaleRunSnapshot(prev, next, true)) {
      continue;
    }
    byId.set(next.runId, next);
    changed = true;
  }
  if (!changed) return existing as OrchestratorRunView[];
  return [...byId.values()].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.runId.localeCompare(b.runId)));
}

export function orchestratorThreadTitle(prompt: string): string {
  const clean = prompt.replace(/\s+/g, " ").trim();
  if (!clean) return "Orchestrated Mission";
  return clean.length > 64 ? `${clean.slice(0, 61).trimEnd()}…` : clean;
}

export function loadPersistedOrchestratorDraft(): OrchestratorDraftState {
  if (typeof window === "undefined") return defaultOrchestratorDraft();
  try {
    const raw = window.localStorage.getItem(ORCHESTRATOR_DRAFT_STORAGE_KEY);
    if (!raw) return defaultOrchestratorDraft();
    const parsed = JSON.parse(raw) as Partial<OrchestratorDraftState>;
    const base = defaultOrchestratorDraft();
    return {
      orchestrator:
        parsed.orchestrator && typeof parsed.orchestrator.modelId === "string" && typeof parsed.orchestrator.providerId === "string"
          ? {
              providerId: parsed.orchestrator.providerId,
              accountId: parsed.orchestrator.accountId ?? null,
              modelId: parsed.orchestrator.modelId,
              reasoningEffort: parsed.orchestrator.reasoningEffort ?? null,
            }
          : null,
      executors: Array.isArray(parsed.executors)
        ? parsed.executors
            .filter(
              (e): e is OrchestratorAgentSelection =>
                Boolean(e && typeof e === "object" && typeof e.modelId === "string" && typeof e.providerId === "string"),
            )
            .slice(0, 8)
            .map((e, idx) => ({
              agentKey: e.agentKey || `exec_${idx + 1}`,
              providerId: e.providerId,
              accountId: e.accountId ?? null,
              modelId: e.modelId,
              role: e.role ?? null,
              executionMode: e.executionMode ?? null,
              reasoningEffort: e.reasoningEffort ?? null,
            }))
        : [],
      strategy:
        parsed.strategy === "emergent-convergence" ||
        parsed.strategy === "repair-aware" ||
        parsed.strategy === "parallel-consensus" ||
        parsed.strategy === "pipeline-verify" ||
        parsed.strategy === "fast-delegate"
          ? parsed.strategy
          : base.strategy,
      verificationPolicy:
        parsed.verificationPolicy === "strict" || parsed.verificationPolicy === "off"
          ? parsed.verificationPolicy
          : base.verificationPolicy,
      workspaceAccess:
        parsed.workspaceAccess === "read-only" || parsed.workspaceAccess === "full"
          ? parsed.workspaceAccess
          : base.workspaceAccess,
      maxWaves:
        typeof parsed.maxWaves === "number" && Number.isFinite(parsed.maxWaves)
          ? Math.max(1, Math.min(12, Math.trunc(parsed.maxWaves)))
          : base.maxWaves,
      maxParallel:
        typeof parsed.maxParallel === "number" && Number.isFinite(parsed.maxParallel)
          ? Math.max(1, Math.min(8, Math.trunc(parsed.maxParallel)))
          : base.maxParallel,
      ...(parsed.executionRegime === "auto" ||
      parsed.executionRegime === "direct-single" ||
      parsed.executionRegime === "peer-handoff" ||
      parsed.executionRegime === "coordinated-team"
        ? { executionRegime: parsed.executionRegime }
        : {}),
      ...(parsed.recoveryPolicy === "off" ||
      parsed.recoveryPolicy === "restart" ||
      parsed.recoveryPolicy === "local-repair" ||
      parsed.recoveryPolicy === "adaptive"
        ? { recoveryPolicy: parsed.recoveryPolicy }
        : {}),
      ...(parsed.hedgePolicy === "off" ||
      parsed.hedgePolicy === "static-anticipatory" ||
      parsed.hedgePolicy === "proactive-canary" ||
      parsed.hedgePolicy === "adaptive-voi"
        ? { hedgePolicy: parsed.hedgePolicy }
        : {}),
    };
  } catch {
    return defaultOrchestratorDraft();
  }
}

export function savePersistedOrchestratorDraft(draft: OrchestratorDraftState): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(ORCHESTRATOR_DRAFT_STORAGE_KEY, JSON.stringify(draft));
  } catch {
    // Ignore quota or storage restriction errors.
  }
}

export function formatContextCompact(tokens: number | null | undefined): string {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return "";
  if (tokens >= 900_000) return `${(tokens / 1_000_000).toFixed(tokens >= 1_000_000 ? 0 : 1)}M`;
  return `${Math.round(tokens / 1024)}K`;
}

export function shortExecutionModeLabel(mode: OrchestratorExecutorMode): string {
  if (mode === "workspace-write") return "Write";
  if (mode === "pure-inference") return "Pure";
  if (mode === "visual") return "Visual";
  return "Read";
}

export function resolveOrchestratorHasWorkspace(
  route: { kind: string; sessionId?: string; cwd?: string | null },
  sessions: Readonly<Record<string, { scope?: string; cwd?: string | null } | undefined>>,
): boolean {
  if (route.kind === "thread" && route.sessionId) {
    const sess = sessions[route.sessionId];
    return Boolean(sess && sess.scope !== "general" && sess.cwd);
  }
  if (route.kind === "new") {
    return Boolean(route.cwd);
  }
  return false;
}

export function nextExecutorExecutionMode(
  item: Pick<ResolvedEnsembleExecutor, "executionMode" | "supportsTools" | "isVisual">,
  workspaceAccess: OrchestratorWorkspaceAccess,
  hasWorkspace: boolean,
): OrchestratorExecutorMode | null {
  if (item.isVisual || !item.supportsTools) return null;
  const allowed: OrchestratorExecutorMode[] =
    workspaceAccess === "read-only" || !hasWorkspace
      ? ["read-only", "pure-inference"]
      : ["workspace-write", "read-only", "pure-inference"];
  const curIdx = allowed.indexOf(item.executionMode);
  return allowed[(curIdx + 1) % allowed.length]!;
}

export interface ResolvedEnsembleLead {
  readonly refKey: string | null;
  readonly providerId: ProviderId | null;
  readonly displayLabel: string;
  readonly modelId: string | null;
  readonly locality: OrchestratorLocality | null;
  readonly family: string | null;
}

export interface ResolvedEnsembleExecutor {
  readonly index: number;
  readonly key: string;
  readonly agentKey: string;
  readonly refKey: string;
  readonly callsign: string;
  readonly displayLabel: string;
  readonly modelId: string;
  readonly providerId: ProviderId;
  readonly accountLabel: string;
  readonly role: string;
  readonly executionMode: OrchestratorExecutorMode;
  readonly family: string;
  readonly supportsTools: boolean;
  readonly isVisual: boolean;
  readonly locality: OrchestratorLocality;
  readonly compiled: OrchestratorCompiledExecutorView | null;
}

export interface ResolvedOrchestratorEnsemble {
  readonly lead: ResolvedEnsembleLead;
  readonly executors: readonly ResolvedEnsembleExecutor[];
  readonly blueprintMatchesDraft: boolean;
  readonly strategy: OrchestratorStrategy;
  readonly distinctFamilyCount: number;
  readonly maxContextTokens: number | null;
}

export function fallbackExecutorCallsign(
  modelId: string,
  family: string,
  index: number,
  usedCallsigns: Set<string>,
): string {
  const leaf = modelId
    .split("/")
    .pop()!
    .replace(/-gguf$/i, "")
    .trim();

  let base: string;
  if (family === "cellgemma") base = "CELLGEMMA";
  else if (family === "medgemma") base = "MEDGEMMA";
  else if (/qwen4-uncensored/i.test(leaf)) base = "QWEN4-RED";
  else if (/qwen4-long/i.test(leaf)) base = "QWEN4-LONG";
  else if (/qwen4/i.test(leaf)) base = "QWEN4";
  else if (/sensenova/i.test(leaf)) base = "SENSENOVA";
  else if (/nemotron/i.test(leaf)) base = "NEMOTRON";
  else if (/kandinsky/i.test(leaf)) base = "KANDINSKY";
  else if (/flux/i.test(leaf)) base = "FLUX-1";
  else if (/wonder-full/i.test(leaf)) base = "WONDER-FULL";
  else if (/wonder/i.test(leaf)) base = "WONDER";
  else if (/ember/i.test(leaf)) {
    const ver = /ember[-_]?(\d+(?:\.\d+)?)/i.exec(leaf)?.[1];
    base = ver ? `EMBER-${ver}` : "EMBER";
  } else if (/spark/i.test(leaf)) base = "SPARK";
  else if (/astra/i.test(leaf)) base = "ASTRA";
  else if (/terra/i.test(leaf)) base = "TERRA";
  else if (/luna/i.test(leaf)) base = "LUNA";
  else if (/gpt[-_]?(\d+(?:\.\d+)?)[-_]?sol/i.test(leaf)) base = "GPT-SOL";
  else if (/opus/i.test(leaf)) base = "OPUS";
  else if (/sonnet/i.test(leaf)) base = "SONNET";
  else if (/haiku/i.test(leaf)) base = "HAIKU";
  else {
    const cleaned = leaf
      .replace(/[^a-z0-9.]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .toUpperCase();
    base = cleaned.slice(0, 12).replace(/-+$/, "") || `AGENT-${index + 1}`;
  }

  if (!usedCallsigns.has(base)) {
    usedCallsigns.add(base);
    return base;
  }
  let suffix = 2;
  const trimmedBase = base.slice(0, 9).replace(/-+$/, "");
  while (usedCallsigns.has(`${trimmedBase}-${suffix}`)) suffix += 1;
  const candidate = `${trimmedBase}-${suffix}`;
  usedCallsigns.add(candidate);
  return candidate;
}

function clampClientExecutorMode(
  requested: OrchestratorExecutorMode | null | undefined,
  opts: {
    supportsTools: boolean;
    isVisual: boolean;
    hasVisualCapabilities: boolean;
    defaultMode: OrchestratorExecutorMode;
    workspaceAccess: OrchestratorWorkspaceAccess;
    hasWorkspace: boolean;
  },
): OrchestratorExecutorMode {
  if (opts.isVisual) return "visual";
  if (!opts.supportsTools) return "pure-inference";
  const base = requested ?? opts.defaultMode;
  if (base === "visual") return opts.hasVisualCapabilities ? "visual" : "read-only";
  if (base === "workspace-write" && (opts.workspaceAccess === "read-only" || !opts.hasWorkspace)) {
    return "read-only";
  }
  return base;
}

/**
 * Resolves the single authoritative Lead + Executor roster directly from the user's current
 * draft, enriched by catalog metadata and slot-validated blueprint entries. Prevents stale
 * blueprint index mismatches while compiling and guarantees identical agent lists, callsigns,
 * modes, and ordering across Composer Bar, Ensemble Studio, and Roster views.
 */
export function resolveOrchestratorEnsemble(params: {
  draft: OrchestratorDraftState;
  blueprint: OrchestratorTeamBlueprint | null;
  catalog: OrchestratorCatalogSnapshot | null;
  hasWorkspace?: boolean;
}): ResolvedOrchestratorEnsemble {
  const { draft, blueprint, catalog } = params;
  const hasWorkspace = params.hasWorkspace ?? true;
  const catalogByKey = new Map<string, OrchestratorCatalogEntry>();
  for (const m of catalog?.models ?? []) {
    catalogByKey.set(m.refKey, m);
  }

  const leadRefKey = draft.orchestrator ? selectionRefKey(draft.orchestrator) : null;
  const leadEntry = leadRefKey ? catalogByKey.get(leadRefKey) ?? null : null;
  const leadMatchesBlueprint = Boolean(blueprint && leadRefKey && blueprint.orchestrator.refKey === leadRefKey);
  const effectiveWorkspaceAccess: OrchestratorWorkspaceAccess = !hasWorkspace ? "read-only" : draft.workspaceAccess;

  const blueprintMatchesDraft = Boolean(
    leadMatchesBlueprint &&
      blueprint &&
      blueprint.executors.length === draft.executors.length &&
      draft.executors.every((ex, idx) => blueprint.executors[idx]?.refKey === selectionRefKey(ex)),
  );

  const lead: ResolvedEnsembleLead = {
    refKey: leadRefKey,
    providerId: draft.orchestrator?.providerId ?? null,
    displayLabel:
      (leadMatchesBlueprint ? blueprint?.orchestrator.displayLabel : null) ??
      leadEntry?.displayLabel ??
      draft.orchestrator?.modelId ??
      "Select Lead",
    modelId: draft.orchestrator?.modelId ?? null,
    locality:
      (leadMatchesBlueprint ? blueprint?.orchestrator.locality : null) ??
      leadEntry?.locality ??
      null,
    family:
      (leadMatchesBlueprint ? blueprint?.orchestrator.profile.family : null) ??
      leadEntry?.profile.family ??
      null,
  };

  // Match blueprint compiled executors strictly by refKey (prefer exact slot index first) so
  // removing or editing one executor never maps another model's compiled metadata onto it.
  const bpExecs = blueprint?.executors ?? [];
  const usedBpIdx = new Set<number>();
  const matchedCompiled: Array<OrchestratorCompiledExecutorView | null> = draft.executors.map((ex, idx) => {
    const rk = selectionRefKey(ex);
    if (bpExecs[idx]?.refKey === rk && !usedBpIdx.has(idx)) {
      usedBpIdx.add(idx);
      return bpExecs[idx]!;
    }
    return null;
  });
  draft.executors.forEach((ex, idx) => {
    if (matchedCompiled[idx]) return;
    const rk = selectionRefKey(ex);
    const foundIdx = bpExecs.findIndex((cand, cIdx) => !usedBpIdx.has(cIdx) && cand.refKey === rk);
    if (foundIdx !== -1) {
      usedBpIdx.add(foundIdx);
      matchedCompiled[idx] = bpExecs[foundIdx]!;
    }
  });

  const usedCallsigns = new Set<string>();
  const executors: ResolvedEnsembleExecutor[] = draft.executors.map((ex, idx) => {
    const rk = selectionRefKey(ex);
    const compiled = matchedCompiled[idx] ?? null;
    const entry = catalogByKey.get(rk) ?? null;
    const profile = compiled?.profile ?? entry?.profile ?? null;
    const family = profile?.family ?? "other";
    const supportsTools = profile ? profile.supportsTools : true;
    const isVisual = profile ? profile.tier === "visual" : ex.executionMode === "visual";
    const hasVisualCapabilities = profile ? profile.visualCapabilities.length > 0 : isVisual;
    const defaultMode = profile?.defaultExecutionMode ?? compiled?.executionMode ?? "read-only";
    // Never inherit a previously workspace-clamped compiled.executionMode when the draft leaves
    // executionMode unset (auto); always resolve from draft.executionMode ?? model's intrinsic defaultMode.
    const requestedMode = ex.executionMode ?? undefined;
    const executionMode = clampClientExecutorMode(requestedMode, {
      supportsTools,
      isVisual,
      hasVisualCapabilities,
      defaultMode,
      workspaceAccess: effectiveWorkspaceAccess,
      hasWorkspace,
    });

    const callsign =
      blueprintMatchesDraft && compiled
        ? (usedCallsigns.add(compiled.callsign), compiled.callsign)
        : fallbackExecutorCallsign(ex.modelId, family, idx, usedCallsigns);

    const displayLabel = compiled?.displayLabel ?? entry?.displayLabel ?? ex.modelId;
    const role = (ex.role && ex.role.trim()) || compiled?.role || entry?.profile.defaultRole || "Specialist";
    const accountLabel = compiled?.accountLabel ?? entry?.accountLabel ?? ex.accountId ?? ex.providerId;
    const locality = compiled?.locality ?? entry?.locality ?? "cloud";

    return {
      index: idx,
      key: `${rk}:${idx}`,
      agentKey: ex.agentKey?.trim() || compiled?.agentKey || `exec_${idx + 1}`,
      refKey: rk,
      callsign,
      displayLabel,
      modelId: ex.modelId,
      providerId: ex.providerId,
      accountLabel,
      role,
      executionMode,
      family,
      supportsTools,
      isVisual,
      locality,
      compiled,
    };
  });

  const families = new Set<string>();
  if (lead.family) families.add(lead.family);
  for (const ex of executors) {
    if (ex.executionMode !== "visual") families.add(ex.family);
  }
  const distinctFamilyCount = blueprintMatchesDraft && blueprint ? blueprint.distinctFamilyCount : Math.max(1, families.size);

  const contextCandidates: number[] = [];
  const leadCtx =
    (leadMatchesBlueprint ? blueprint?.orchestrator.profile.contextWindowTokens : null) ??
    leadEntry?.profile.contextWindowTokens ??
    null;
  if (leadCtx && Number.isFinite(leadCtx) && leadCtx > 0) contextCandidates.push(leadCtx);
  for (const ex of executors) {
    const entry = catalogByKey.get(ex.refKey) ?? null;
    const ctx = ex.compiled?.profile.contextWindowTokens ?? entry?.profile.contextWindowTokens ?? null;
    if (ctx && Number.isFinite(ctx) && ctx > 0) contextCandidates.push(ctx);
  }
  const maxContextTokens =
    blueprintMatchesDraft && blueprint
      ? blueprint.capabilities.maxContextTokens
      : contextCandidates.length > 0
        ? Math.max(...contextCandidates)
        : null;

  return {
    lead,
    executors,
    blueprintMatchesDraft,
    strategy: draft.strategy,
    distinctFamilyCount,
    maxContextTokens,
  };
}

/**
 * Converts a standalone compiled OrchestratorTeamBlueprint into a ResolvedOrchestratorEnsemble
 * for direct graph rendering without requiring draft/catalog context.
 */
export function ensembleFromBlueprint(
  blueprint: OrchestratorTeamBlueprint,
  strategy: OrchestratorStrategy = "adaptive",
): ResolvedOrchestratorEnsemble {
  return {
    lead: {
      refKey: blueprint.orchestrator.refKey,
      providerId: blueprint.orchestrator.providerId,
      displayLabel: blueprint.orchestrator.displayLabel,
      modelId: blueprint.orchestrator.modelId,
      locality: blueprint.orchestrator.locality,
      family: blueprint.orchestrator.profile.family,
    },
    executors: blueprint.executors.map((ex, idx) => ({
      index: idx,
      key: `${ex.refKey}:${idx}`,
      agentKey: ex.agentKey,
      refKey: ex.refKey,
      callsign: ex.callsign,
      displayLabel: ex.displayLabel,
      modelId: ex.modelId,
      providerId: ex.providerId,
      accountLabel: ex.accountLabel,
      role: ex.role,
      executionMode: ex.executionMode,
      family: ex.profile.family,
      supportsTools: ex.profile.supportsTools,
      isVisual: ex.profile.tier === "visual",
      locality: ex.locality,
      compiled: ex,
    })),
    blueprintMatchesDraft: true,
    strategy,
    distinctFamilyCount: blueprint.distinctFamilyCount,
    maxContextTokens: blueprint.capabilities.maxContextTokens,
  };
}

/**
 * Stably orders a wave's dispatches to match the user's configured blueprint executor order,
 * preserving relative order for multiple dispatches assigned to the same agent or unmapped keys.
 */
export function orderDispatchesByBlueprint(
  dispatches: readonly OrchestratorDispatchView[],
  executors: readonly Pick<OrchestratorCompiledExecutorView, "agentKey" | "callsign">[],
): OrchestratorDispatchView[] {
  if (dispatches.length <= 1 || executors.length === 0) return [...dispatches];
  const byAgentKey = new Map<string, number>();
  const byCallsign = new Map<string, number>();
  executors.forEach((ex, idx) => {
    if (ex.agentKey && !byAgentKey.has(ex.agentKey)) byAgentKey.set(ex.agentKey, idx);
    if (ex.callsign && !byCallsign.has(ex.callsign)) byCallsign.set(ex.callsign, idx);
  });
  const rankOf = (d: OrchestratorDispatchView): number => {
    const byKey = byAgentKey.get(d.agentKey);
    if (byKey !== undefined) return byKey;
    const byCs = byCallsign.get(d.callsign);
    if (byCs !== undefined) return byCs;
    return executors.length;
  };
  return dispatches
    .map((d, origIdx) => ({ d, rank: rankOf(d), origIdx }))
    .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.origIdx - b.origIdx))
    .map((x) => x.d);
}

export interface RunParticipationSummary {
  readonly totalSelected: number;
  readonly hasDispatches: boolean;
  readonly participatedKeys: ReadonlySet<string>;
  readonly participatedCount: number;
  readonly standbyExecutors: readonly OrchestratorCompiledExecutorView[];
}

/**
 * Audits which user-selected blueprint executors have been dispatched across all waves of a run
 * versus which remain standing by for upcoming waves.
 */
export function summarizeRunParticipation(
  run: Pick<OrchestratorRunView, "blueprint" | "waves">,
): RunParticipationSummary {
  const seenAgentKeys = new Set<string>();
  const seenCallsigns = new Set<string>();
  let hasDispatches = false;
  for (const wave of run.waves) {
    for (const d of wave.dispatches) {
      hasDispatches = true;
      if (d.agentKey) seenAgentKeys.add(d.agentKey);
      if (d.callsign) seenCallsigns.add(d.callsign);
    }
  }
  const participatedKeys = new Set<string>();
  const standbyExecutors: OrchestratorCompiledExecutorView[] = [];
  for (const ex of run.blueprint.executors) {
    if (seenAgentKeys.has(ex.agentKey) || seenCallsigns.has(ex.callsign)) {
      participatedKeys.add(ex.agentKey);
    } else {
      standbyExecutors.push(ex);
    }
  }
  return {
    totalSelected: run.blueprint.executors.length,
    hasDispatches,
    participatedKeys,
    participatedCount: participatedKeys.size,
    standbyExecutors,
  };
}

const STALE_TELEMETRY_AGE_MS = 30_000;
const HOT_GPU_TEMP_C = 80;

export interface HardwareFleetBadge {
  hostId: string;
  label: string;
  tone: "ok" | "warn" | "danger" | "neutral";
  title: string;
}

/**
 * Formats a compact dispatch placement label (`<hostId> · GPU 0,1`) for UI pills and inspectors.
 * Returns `null` when no placement host is recorded.
 */
export function formatDispatchPlacementLabel(
  d: Pick<OrchestratorDispatchView, "hostId" | "gpuIds" | "providerId"> | null | undefined,
): string | null {
  if (!d) return null;
  const host = typeof d.hostId === "string" ? d.hostId.trim() : "";
  if (!host) return null;
  const gpuIds = Array.isArray(d.gpuIds)
    ? d.gpuIds.filter((g): g is number => typeof g === "number" && Number.isFinite(g))
    : [];
  return gpuIds.length > 0 ? `${host} · GPU ${gpuIds.join(",")}` : host;
}

/**
 * Summarizes per-host fleet health, thermal headroom (>=80°C), utilization, circuit breaker
 * state, and telemetry freshness (>30s stale) into compact status badges.
 */
export function formatHardwareFleetBadges(
  hardware: OrchestratorHardwareInfo | null | undefined,
): HardwareFleetBadge[] {
  if (!hardware || !Array.isArray(hardware.hosts) || hardware.hosts.length === 0) {
    return [];
  }

  return hardware.hosts.map((host) => {
    const hostId = (host.hostId || host.hostname || "host").trim();
    const displayHost = (host.hostname || host.hostId || "host").trim();
    const isOffline = host.online === false;
    const isCircuitOpen = host.circuitOpen === true || host.circuitState === "open";
    const isHalfOpen = host.circuitState === "half-open";

    const ageMs =
      typeof host.telemetryAgeMs === "number" && Number.isFinite(host.telemetryAgeMs)
        ? Math.max(0, host.telemetryAgeMs)
        : typeof hardware.telemetryAgeMs === "number" && Number.isFinite(hardware.telemetryAgeMs)
          ? Math.max(0, hardware.telemetryAgeMs)
          : null;
    const isStale = ageMs !== null && ageMs > STALE_TELEMETRY_AGE_MS;

    const gpus = Array.isArray(host.gpus) ? host.gpus : [];
    const safeGpuCount =
      typeof host.gpuCount === "number" && Number.isFinite(host.gpuCount) && host.gpuCount >= 0
        ? Math.trunc(host.gpuCount)
        : gpus.length;
    const temps = gpus
      .map((g) => g.temperatureC)
      .filter((t): t is number => typeof t === "number" && Number.isFinite(t));
    const utils = gpus
      .map((g) => g.utilizationPct)
      .filter((u): u is number => typeof u === "number" && Number.isFinite(u));
    const peakTempC = temps.length > 0 ? Math.max(...temps) : null;
    const peakUtilPct = utils.length > 0 ? Math.max(...utils) : null;
    const isHot = peakTempC !== null && peakTempC >= HOT_GPU_TEMP_C;

    const tone: HardwareFleetBadge["tone"] =
      isOffline || isCircuitOpen
        ? "danger"
        : isHalfOpen || isHot || isStale
          ? "warn"
          : safeGpuCount > 0 || host.online === true
            ? "ok"
            : "neutral";

    let label: string;
    if (isOffline) {
      label = `${displayHost} · offline`;
    } else if (isCircuitOpen) {
      label = `${displayHost} · circuit open`;
    } else {
      const parts: string[] = [displayHost];
      if (isHalfOpen) parts.push("half-open");
      if (safeGpuCount > 0) {
        if (peakTempC !== null) parts.push(`${Math.round(peakTempC)}°C`);
        if (peakUtilPct !== null) parts.push(`${Math.round(peakUtilPct)}%`);
        if (peakTempC === null && peakUtilPct === null) parts.push(`${safeGpuCount}× GPU`);
      }
      if (isStale) parts.push("stale");
      label = parts.join(" · ");
    }

    const totalVramGiB =
      typeof host.totalGpuVramMiB === "number" && Number.isFinite(host.totalGpuVramMiB) && host.totalGpuVramMiB >= 0
        ? `${(host.totalGpuVramMiB / 1024).toFixed(0)} GiB`
        : null;
    const titleParts: string[] = [
      `${displayHost} (${hostId}) · ${host.locality}`,
      totalVramGiB ? `${safeGpuCount}× GPU · ${totalVramGiB}` : `${safeGpuCount}× GPU`,
    ];
    if (isOffline) {
      titleParts.push("offline");
    } else if (isCircuitOpen) {
      titleParts.push("circuit open");
    } else if (isHalfOpen) {
      titleParts.push("circuit half-open");
    } else if (host.circuitState) {
      titleParts.push(`circuit ${host.circuitState}`);
    }
    if (typeof host.rttMs === "number" && Number.isFinite(host.rttMs)) {
      titleParts.push(`${Math.round(host.rttMs)} ms RTT`);
    }
    if (ageMs !== null) {
      titleParts.push(`telemetry ${Math.round(ageMs / 1000)}s old${isStale ? " (stale)" : ""}`);
    }
    if (gpus.length > 0) {
      const gpuDetails = gpus
        .map((g) => {
          const stats: string[] = [];
          if (
            typeof g.memoryUsedMiB === "number" &&
            Number.isFinite(g.memoryUsedMiB) &&
            g.memoryUsedMiB >= 0 &&
            typeof g.memoryTotalMiB === "number" &&
            Number.isFinite(g.memoryTotalMiB) &&
            g.memoryTotalMiB >= 0
          ) {
            stats.push(`${Math.round(g.memoryUsedMiB)}/${Math.round(g.memoryTotalMiB)} MiB`);
          } else if (
            typeof g.memoryTotalMiB === "number" &&
            Number.isFinite(g.memoryTotalMiB) &&
            g.memoryTotalMiB >= 0
          ) {
            stats.push(`${Math.round(g.memoryTotalMiB)} MiB total`);
          }
          if (typeof g.utilizationPct === "number" && Number.isFinite(g.utilizationPct)) {
            stats.push(`${Math.round(g.utilizationPct)}% util`);
          }
          if (typeof g.temperatureC === "number" && Number.isFinite(g.temperatureC)) {
            stats.push(`${Math.round(g.temperatureC)}°C${g.temperatureC >= HOT_GPU_TEMP_C ? " hot" : ""}`);
          }
          if (typeof g.powerDrawW === "number" && Number.isFinite(g.powerDrawW)) {
            stats.push(`${Math.round(g.powerDrawW)}W`);
          }
          const gpuIdx = typeof g.index === "number" && Number.isFinite(g.index) ? String(Math.trunc(g.index)) : "?";
          return stats.length > 0 ? `GPU${gpuIdx} ${g.name} (${stats.join(", ")})` : `GPU${gpuIdx} ${g.name}`;
        })
        .join("; ");
      titleParts.push(gpuDetails);
    }

    return {
      hostId,
      label,
      tone,
      title: titleParts.join(" · "),
    };
  });
}

export interface ClaimPoolSummaryStats {
  clusterCount: number;
  unsharedCount: number;
  openFaultLines: number;
  resolvedFaultLines: number;
  effectiveIndependentFamilies: number;
}

/**
 * Summarizes collective-intelligence claim pool counts for compact UI telemetry pills.
 * Returns `null` when `claimPool` is absent (e.g. legacy persisted runs).
 */
function isResolvedFaultStatus(status: unknown): boolean {
  return typeof status === "string" && status.trim().toLowerCase() === "resolved";
}

export function summarizeClaimPool(
  claimPool: ClaimPoolSummary | null | undefined,
): ClaimPoolSummaryStats | null {
  if (!claimPool) return null;
  const faultLines = Array.isArray(claimPool.faultLines) ? claimPool.faultLines : [];
  const openFaultLines = faultLines.filter((f) => Boolean(f) && !isResolvedFaultStatus(f.status)).length;
  const resolvedFaultLines = faultLines.filter((f) => Boolean(f) && isResolvedFaultStatus(f.status)).length;
  return {
    clusterCount: Array.isArray(claimPool.clusters) ? claimPool.clusters.length : 0,
    unsharedCount: Array.isArray(claimPool.unsharedEvidence) ? claimPool.unsharedEvidence.length : 0,
    openFaultLines,
    resolvedFaultLines,
    effectiveIndependentFamilies: claimPool.effectiveIndependentFamilies,
  };
}

/**
 * Canonical participation badge copy shared across OrchestratorLiveFlow, Desktop Run Monitor,
 * and mirrored on Android Companion Run Monitor.
 */
export function orchestratorParticipationBadgeText(summary: RunParticipationSummary): string {
  if (summary.totalSelected === 0) return "0 agents";
  if (!summary.hasDispatches) return `${summary.totalSelected}/${summary.totalSelected} armed`;
  if (summary.standbyExecutors.length === 0) return `${summary.participatedCount}/${summary.totalSelected} agents`;
  return `${summary.participatedCount}/${summary.totalSelected} active · ${summary.standbyExecutors.length} standby`;
}

export interface OrchestratorLocalityPill {
  label: string;
  tone: "brand" | "cyber" | "warn" | "neutral";
}

function extractPeerNodeLabel(accountLabel: string | null | undefined): string {
  const trimmed = (accountLabel ?? "").trim();
  if (!trimmed) return "Tailnet peer";
  const meshMatch = /^Ancilla Mesh \((.+)\)$/i.exec(trimmed);
  return meshMatch?.[1]?.trim() || trimmed;
}

export function formatOrchestratorLocalityPill(
  entry: Pick<OrchestratorCatalogEntry, "locality" | "accountLabel" | "profile">,
): OrchestratorLocalityPill | null {
  const gpus = entry.profile.residentGpus ?? [];
  const state = entry.profile.residentState;
  if (entry.locality === "local") {
    if (state === "starting") {
      return { label: "Local GPU · Loading...", tone: "warn" };
    }
    if (gpus.length > 0) {
      return { label: `GPU ${gpus.join(",")} · Live`, tone: "brand" };
    }
    return { label: "Local GPU", tone: "cyber" };
  }
  if (entry.locality === "tailnet") {
    const peerLabel = extractPeerNodeLabel(entry.accountLabel);
    if (state === "starting") {
      return { label: `Peer: ${peerLabel} · Loading...`, tone: "warn" };
    }
    if (gpus.length > 0) {
      return { label: `Peer: ${peerLabel} GPU ${gpus.join(",")} · Live`, tone: "brand" };
    }
    return { label: `Peer: ${peerLabel}`, tone: "cyber" };
  }
  return null;
}

export const TELEMETRY_BURST_DECAY_MS = 600;

/**
 * Computes discrete telemetry burst intensity (`0..1`) decaying cleanly over `600ms`
 * strictly from verified positive runtime increments (`toolCalls`, `outputTokens`, `stateEpoch`).
 */
export function computeTelemetryBurstEnergy(
  nowMs: number,
  burstUntilMs: number,
  windowMs = TELEMETRY_BURST_DECAY_MS,
): number {
  if (!Number.isFinite(nowMs) || !Number.isFinite(burstUntilMs) || windowMs <= 0) return 0;
  const remaining = burstUntilMs - nowMs;
  if (remaining <= 0) return 0;
  return Math.max(0, Math.min(1, remaining / windowMs));
}

/**
 * Maps runtime wave kind and explicit dependency/verification flags directly onto optical `SynapticEdgeKind`.
 */
export function waveKindToSynapticEdgeKind(
  waveKind: OrchestratorWaveView["kind"],
  opts: { isVerify?: boolean; fromLead?: boolean } = {},
): SynapticEdgeKind {
  if (opts.isVerify || waveKind === "verify") return "verify";
  if (waveKind === "debate") return "debate";
  if (waveKind === "repair" || waveKind === "refine") return "repair";
  if (waveKind === "hedge") return "hedge";
  if (waveKind === "canary") return "canary";
  if (opts.fromLead || waveKind === "restart") return "lead";
  return "data";
}

/**
 * Whether a check found tampering, or work outside an agent's own copy. While a team holds its versions of the project
 * back, only the tests of a version speak for or against it: what else changes in the project is most likely the user's.
 */
export function hasHarborIntegrityAlert(
  harbor: Pick<OrchestratorHarborSummaryView, "status" | "hostEscapeDetected" | "tamperedPaths"> | null | undefined,
  holdsVersions = false,
): boolean {
  if (!harbor) return false;
  const tampered = typeof harbor.status === "string" && harbor.status.trim().toLowerCase() === "tampered";
  if (holdsVersions) return tampered;
  return Boolean(
    harbor.hostEscapeDetected ||
      tampered ||
      (Array.isArray(harbor.tamperedPaths) && harbor.tamperedPaths.length > 0),
  );
}

export const PROJECT_CHANGED_NOTE = "Files in the project changed while the agents worked. If that was not you, an agent has worked outside its own copy.";

/** Whether the project changed while a team worked on versions of it. That stops nothing, but the result may miss it. */
export function projectChangedMeanwhile(run: Pick<OrchestratorRunView, "versions" | "harborSummary" | "blackboard">): boolean {
  return Boolean(run.versions && (run.harborSummary?.hostEscapeDetected || run.blackboard.some((a) => a.hostEscapeDetected)));
}

/** Whether an artifact still counts. Work that was made void or done again stays on record but feeds nothing. */
export function artifactStands(artifact: Pick<OrchestratorArtifactView, "validityState">): boolean {
  return ["valid", "survived-via-alt", "early-cutoff-preserved"].includes(artifact.validityState ?? "valid");
}

/** The artifact that is the final answer as it stands: without a whole team, nobody may need to write it anew. */
function ownAnswer(run: OrchestratorRunView): OrchestratorArtifactView | null {
  if (!run.synthesis || (run.resilience?.activeRegime ?? "coordinated-team") === "coordinated-team") return null;
  const last = run.blackboard.findLast((a) => artifactStands(a) && a.verifiedArtifactId === null);
  return last && run.synthesis.startsWith(last.content.trim()) ? last : null;
}

/** Whether a model was asked to write the final answer out of the agents' work, rather than one of their results being taken over. */
export function writerAsked(run: OrchestratorRunView): boolean {
  if (run.synthesis === null) return false;
  return run.settledBy ? run.settledBy === "writer" : !run.versions && ownAnswer(run) === null;
}

/** Whether it could not write it, so that the answer was put together from the findings without a model. Its first line says so. */
export function answerAssembled(run: OrchestratorRunView): boolean {
  return run.synthesis?.startsWith("> *Problem-space extractive synthesis") ?? false;
}

/** Whose words the final answer is. Null when the run does not say. */
export function answerAuthor(run: OrchestratorRunView): string | null {
  if (run.finalAnswerAuthor) return run.finalAnswerAuthor;
  if (run.agreeingAgents) return `agreed by ${run.agreeingAgents} agents`;
  const own = ownAnswer(run);
  if (own) return own.callsign;
  // A team that came to no one result ends with the answer of one of its agents, and the run does not name which.
  const unsettled = !run.settledBy && run.waves.some((w) => w.dispatches.some((d) => d.independent));
  return unsettled || answerAssembled(run) ? null : run.blueprint.orchestrator.displayLabel;
}

export interface TruthfulFaultLineDescriptor {
  readonly id: string;
  readonly claim: string;
  readonly severity: "contested" | "falsified";
  /** Whether somebody says the contrary. Two similar findings that merely compete are a fault line too, but no conflict. */
  readonly contradicted: boolean;
  /** The artifacts that hold the claim, and those that hold against it. */
  readonly sides: readonly [readonly string[], readonly string[]];
}

/**
 * Who holds which side of a fault line. Its record names both sides in one list, so the claim it is about has to tell them
 * apart. Without one it comes from a check, which names itself and what it objects to.
 */
function sidesOf(fault: FaultLineRecord, clusters: readonly ClaimClusterSummary[]): TruthfulFaultLineDescriptor["sides"] {
  const named = Array.isArray(fault.opposingArtifactIds) ? fault.opposingArtifactIds : [];
  const claim = clusters.find((c) => c.canonicalStatement.slice(0, 140) === fault.topic && c.supportingArtifactIds.every((id) => named.includes(id)));
  if (!claim) return [named.slice(0, 1), named.slice(1)];
  const holds = claim.supportingArtifactIds;
  const challengers = claim.challengingArtifactIds.filter((id) => named.includes(id));
  const against = challengers.length > 0 ? challengers : named.filter((id) => !holds.includes(id));
  // Whoever says both stands for a side only if nobody else does.
  const only = (side: readonly string[], other: readonly string[]) => {
    const own = side.filter((id) => !other.includes(id));
    return own.length > 0 ? own : side;
  };
  return [only(holds, against), only(against, holds)];
}

/**
 * Extracts active fault-line tension descriptors strictly from `claimPool.faultLines` (non-resolved) and `contested`
 * hypotheses. Returns `[]` when zero active disagreements exist: a falsified hypothesis is decided, and no longer one.
 */
export function extractActiveFaultLines(
  run: Pick<OrchestratorRunView, "claimPool" | "hypotheses">,
): TruthfulFaultLineDescriptor[] {
  const out: TruthfulFaultLineDescriptor[] = [];
  for (const fl of run.claimPool?.faultLines ?? []) {
    if (!fl || isResolvedFaultStatus(fl.status)) continue;
    const normalizedSeverity = typeof fl.severity === "string" ? fl.severity.trim().toLowerCase() : "";
    out.push({
      id: fl.faultLineId,
      claim: fl.topic,
      severity: normalizedSeverity === "high" ? "falsified" : "contested",
      contradicted: normalizedSeverity === "high",
      sides: sidesOf(fl, run.claimPool?.clusters ?? []),
    });
  }
  for (const hyp of run.hypotheses ?? []) {
    if (!hyp || typeof hyp.status !== "string" || hyp.status.trim().toLowerCase() !== "contested") continue;
    out.push({
      id: hyp.id,
      claim: hyp.statement,
      severity: "contested",
      contradicted: true,
      sides: [hyp.supportingArtifacts ?? [], hyp.challengingArtifacts ?? []],
    });
  }
  return out;
}
