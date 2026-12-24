import { useMemo, useState } from "react";
import { useApp, useController } from "../../app/context.js";
import {
  EXECUTOR_MODE_OPTIONS,
  ORCHESTRATOR_ACCESS_OPTIONS,
  ORCHESTRATOR_HEDGE_OPTIONS,
  ORCHESTRATOR_MAX_EXECUTORS,
  ORCHESTRATOR_RECOVERY_OPTIONS,
  ORCHESTRATOR_REGIME_OPTIONS,
  ORCHESTRATOR_STRATEGIES,
  ORCHESTRATOR_VERIFICATION_OPTIONS,
  filterOrchestratorCatalog,
  formatContextCompact,
  formatHardwareFleetBadges,
  formatOrchestratorLocalityPill,
  groupCatalogByAccount,
  nextExecutorExecutionMode,
  resolveOrchestratorEnsemble,
  resolveOrchestratorHasWorkspace,
  selectionRefKey,
  type CatalogFilterCategory,
  type OrchestratorDraftState,
} from "../../model/orchestrator.js";
import type {
  OrchestratorCatalogEntry,
  OrchestratorExecutorMode,
} from "../../types.js";
import {
  ArrowsClockwiseIcon,
  BrainIcon,
  CaretDownIcon,
  CaretRightIcon,
  CheckIcon,
  CpuIcon,
  EyeIcon,
  LightningIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  ShieldCheckIcon,
  TreeStructureIcon,
  WarningCircleIcon,
  XIcon,
} from "./orchestratorIcons.js";
import { Modal } from "../ui/overlays.js";
import { Button, Spinner, cn } from "../ui/primitives.js";
import { NeuralTopologyGraph } from "./NeuralTopologyGraph.js";

export { NeuralTopologyGraph };

const MAX_INLINE_FLEET_BADGES = 4;

const FILTER_TABS: ReadonlyArray<{ id: CatalogFilterCategory; label: string }> = [
  { id: "all", label: "All Models" },
  { id: "cloud", label: "Cloud" },
  { id: "local", label: "Local GPU" },
  { id: "coding", label: "Coding" },
  { id: "specialists", label: "Specialists" },
  { id: "visual", label: "Visual" },
];

function CapabilityPills({ entry }: { entry: OrchestratorCatalogEntry }) {
  const effectiveCtx = entry.profile.effectiveContextLength ?? entry.profile.contextWindowTokens;
  const ctx = formatContextCompact(effectiveCtx);
  const pills: Array<{ label: string; tone?: "brand" | "cyber" | "warn" | "neutral" }> = [];
  if (ctx) pills.push({ label: `${ctx} ctx`, tone: "neutral" });
  const localityPill = formatOrchestratorLocalityPill(entry);
  if (localityPill) {
    pills.push(localityPill);
  }
  if ((entry.profile.activeRequests ?? 0) > 0) {
    pills.push({ label: `Busy (${entry.profile.activeRequests} active)`, tone: "warn" });
  } else if ((entry.profile.queueDepth ?? 0) > 0) {
    pills.push({ label: `Queued (${entry.profile.queueDepth})`, tone: "warn" });
  }
  if (entry.profile.tier === "visual") {
    pills.push({ label: entry.profile.visualCapabilities.join(" · ") || "Visual", tone: "warn" });
  } else if (!entry.profile.supportsTools) {
    pills.push({ label: "Pure Inference", tone: "warn" });
  } else {
    pills.push({ label: "Tools", tone: "neutral" });
  }
  if (entry.profile.hasVision && entry.profile.tier !== "visual") {
    pills.push({ label: "Vision", tone: "neutral" });
  }
  if (entry.profile.domains.includes("single-cell-biology")) {
    pills.push({ label: "Single-Cell Bio", tone: "brand" });
  } else if (entry.profile.domains.includes("biomedical")) {
    pills.push({ label: "Biomedical", tone: "brand" });
  }
  if (entry.profile.domains.includes("uncensored-analysis")) {
    pills.push({ label: "Uncensored", tone: "warn" });
  }
  if ((entry.locality === "local" || entry.locality === "tailnet") && (entry.profile.parallelSlots ?? 0) >= 2) {
    pills.push({ label: `${entry.profile.parallelSlots} slots`, tone: "cyber" });
  }

  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
      {pills.slice(0, 6).map((p) => (
        <span
          key={p.label}
          className={cn(
            "inline-flex items-center rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums",
            p.tone === "brand"
              ? "border-brand-line/35 bg-brand-soft text-brand-text"
              : p.tone === "cyber"
                ? "border-cyber-line/35 bg-cyber-soft text-cyber-text"
                : p.tone === "warn"
                  ? "border-warn-line/40 bg-warn-soft text-warn-text"
                  : "border-line/60 bg-sunken text-subtle",
          )}
        >
          {p.label}
        </span>
      ))}
    </div>
  );
}

/**
 * Execution strategy, verification, access, wave-depth, and optional repair-aware
 * resilience overrides (topology regime, recovery policy, and anticipatory preparation).
 */
export function OrchestratorStrategyControls({
  draft,
  hasWorkspace,
  onUpdate,
}: {
  draft: OrchestratorDraftState;
  hasWorkspace: boolean;
  onUpdate: (
    patch: Partial<
      Pick<
        OrchestratorDraftState,
        | "strategy"
        | "verificationPolicy"
        | "workspaceAccess"
        | "maxWaves"
        | "maxParallel"
        | "executionRegime"
        | "recoveryPolicy"
        | "hedgePolicy"
      >
    >,
  ) => void;
}) {
  const activeRegime = draft.executionRegime ?? "auto";
  const activeRecovery = draft.recoveryPolicy ?? "adaptive";
  const activeHedge = draft.hedgePolicy ?? "adaptive-voi";

  return (
    <div className="flex flex-col gap-3.5 rounded-xl border border-line/75 bg-raised/70 p-4 shadow-[inset_0_1px_0_oklch(1_0_0/0.05)]">
      <div className="flex flex-col gap-1.5">
        <span className="font-mono text-[10.5px] font-semibold tracking-[0.08em] text-subtle uppercase">
          Orchestration Strategy
        </span>
        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
          {ORCHESTRATOR_STRATEGIES.map((st) => (
            <button
              key={st.value}
              type="button"
              onClick={() => onUpdate({ strategy: st.value })}
              title={st.description}
              className={cn(
                "rounded-lg border px-2.5 py-2 text-left transition-[background-color,border-color,color,transform] duration-150 ease-out active:scale-[0.985]",
                draft.strategy === st.value
                  ? "border-brand-line bg-brand-soft/65 text-fg shadow-[inset_0_1px_0_oklch(1_0_0/0.06)]"
                  : "border-line/70 bg-sunken/50 text-muted hover:border-line-strong hover:bg-sunken/80 hover:text-fg",
              )}
            >
              <div className="text-xs font-semibold">{st.label}</div>
              <div className="mt-0.5 line-clamp-1 text-[10.5px] opacity-80">{st.description}</div>
            </button>
          ))}
        </div>
      </div>

      {draft.strategy === "repair-aware" ? (
        <div
          className="flex flex-col gap-2.5 rounded-xl border border-cyber-line/45 bg-sunken/45 p-3 shadow-well"
          data-repair-aware-controls="true"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-[10px] font-semibold tracking-[0.08em] text-cyber-text uppercase">
              Repair-Aware Resilience Policy
            </span>
            <span className="text-[10.5px] text-subtle">Optional overrides (defaults tuned)</span>
          </div>

          <div className="flex flex-col gap-1">
            <span className="font-mono text-[10px] font-medium text-subtle uppercase">Execution Regime</span>
            <div className="flex flex-wrap gap-1">
              {ORCHESTRATOR_REGIME_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  title={opt.description}
                  aria-pressed={activeRegime === opt.value}
                  onClick={() => onUpdate({ executionRegime: opt.value })}
                  className={cn(
                    "h-6 rounded-md border px-2 text-[11px] font-medium transition-colors",
                    activeRegime === opt.value
                      ? "border-cyber-line bg-cyber-soft/80 text-cyber-text"
                      : "border-line/70 bg-raised/50 text-muted hover:text-fg",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <span className="font-mono text-[10px] font-medium text-subtle uppercase">Recovery Policy</span>
            <div className="flex flex-wrap gap-1">
              {ORCHESTRATOR_RECOVERY_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  title={opt.description}
                  aria-pressed={activeRecovery === opt.value}
                  onClick={() => onUpdate({ recoveryPolicy: opt.value })}
                  className={cn(
                    "h-6 rounded-md border px-2 text-[11px] font-medium transition-colors",
                    activeRecovery === opt.value
                      ? "border-brand-line bg-brand-soft/65 text-brand-text"
                      : "border-line/70 bg-raised/50 text-muted hover:text-fg",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <span className="font-mono text-[10px] font-medium text-subtle uppercase">Anticipatory Preparation</span>
            <div className="flex flex-wrap gap-1">
              {ORCHESTRATOR_HEDGE_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  title={opt.description}
                  aria-pressed={activeHedge === opt.value}
                  onClick={() => onUpdate({ hedgePolicy: opt.value })}
                  className={cn(
                    "h-6 rounded-md border px-2 text-[11px] font-medium transition-colors",
                    activeHedge === opt.value
                      ? "border-brand-line bg-brand-soft/65 text-brand-text"
                      : "border-line/70 bg-raised/50 text-muted hover:text-fg",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <span className="font-mono text-[10.5px] font-semibold tracking-[0.08em] text-subtle uppercase">
            Cross-Verification
          </span>
          <div className="flex flex-wrap gap-1">
            {ORCHESTRATOR_VERIFICATION_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                title={opt.description}
                onClick={() => onUpdate({ verificationPolicy: opt.value })}
                className={cn(
                  "h-7 rounded-lg border px-2 text-xs font-medium transition-colors",
                  draft.verificationPolicy === opt.value
                    ? "border-brand-line bg-brand-soft/65 text-brand-text"
                    : "border-line/70 bg-sunken/50 text-muted hover:text-fg",
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-[10.5px] font-semibold tracking-[0.08em] text-subtle uppercase">
              Workspace Access
            </span>
            {!hasWorkspace ? (
              <span className="font-mono text-[10px] text-warn-text">General · Read-Only</span>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-1">
            {ORCHESTRATOR_ACCESS_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                title={opt.description}
                onClick={() => onUpdate({ workspaceAccess: opt.value })}
                className={cn(
                  "h-7 rounded-lg border px-2 text-xs font-medium transition-colors",
                  draft.workspaceAccess === opt.value
                    ? "border-brand-line bg-brand-soft/65 text-brand-text"
                    : "border-line/70 bg-sunken/50 text-muted hover:text-fg",
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line/60 pt-3">
        <div className="min-w-0">
          <div className="text-xs font-medium text-fg">Maximum Coordination Waves</div>
          <div className="text-2xs text-subtle">Adaptive multi-wave depth before final synthesis</div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {[1, 2, 3, 4, 6, 8, 12].map((n) => (
            <button
              key={n}
              type="button"
              onClick={() => onUpdate({ maxWaves: n })}
              className={cn(
                "inline-flex size-7 items-center justify-center rounded-lg border font-mono text-xs font-semibold tabular-nums transition-[background-color,border-color,color,transform] duration-150 active:scale-[0.95]",
                draft.maxWaves === n
                  ? "border-brand bg-brand text-brand-fg shadow-sm"
                  : "border-line/70 bg-sunken/60 text-muted hover:border-line-strong hover:text-fg",
              )}
            >
              {n}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

/**
 * Wide, breathable, zero-typing Orchestrator Ensemble Studio.
 * Lets the user click ANY available model across all providers/accounts/GPUs as Orchestrator Lead
 * or Executors, with instant real-time Team Synergy Blueprint compilation and strategy controls.
 */
export function OrchestratorStudioModal() {
  const controller = useController();
  const isOpen = useApp((s) => s.orchestratorStudioOpen);

  return (
    <Modal
      open={isOpen}
      onOpenChange={(next) => controller.setOrchestratorStudioOpen(next)}
      title="Orchestrator Ensemble Studio"
      hideTitle
      bare
      className="orchestrator-studio top-[12px] flex max-h-[calc(100dvh-24px)] w-[min(1120px,calc(100dvw-24px))] flex-col overflow-hidden sm:top-[max(12px,4dvh)]"
    >
      <OrchestratorStudioContent />
    </Modal>
  );
}

export function OrchestratorStudioContent() {
  const controller = useController();
  const catalog = useApp((s) => s.orchestratorCatalog);
  const catalogLoading = useApp((s) => s.orchestratorCatalogLoading);
  const catalogError = useApp((s) => s.orchestratorCatalogError);
  const draft = useApp((s) => s.orchestratorDraft);
  const blueprint = useApp((s) => s.orchestratorBlueprint);
  const blueprintLoading = useApp((s) => s.orchestratorBlueprintLoading);
  const hasWorkspace = useApp((s) => resolveOrchestratorHasWorkspace(s.route, s.sessions));

  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<CatalogFilterCategory>("all");
  const [showBriefing, setShowBriefing] = useState(false);
  const [mobilePane, setMobilePane] = useState<"models" | "blueprint">("models");
  const [fleetExpanded, setFleetExpanded] = useState(false);

  const filteredModels = useMemo(
    () => filterOrchestratorCatalog(catalog?.models ?? [], { query, category }),
    [catalog?.models, query, category],
  );
  const groupedModels = useMemo(() => groupCatalogByAccount(filteredModels), [filteredModels]);

  const leadRefKey = draft.orchestrator ? selectionRefKey(draft.orchestrator) : null;
  const executorCountByRef = useMemo(() => {
    const counts = new Map<string, number>();
    for (const ex of draft.executors) {
      const k = selectionRefKey(ex);
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    return counts;
  }, [draft.executors]);

  const hardware = catalog?.hardware;
  const fleetBadges = useMemo(() => (hardware ? formatHardwareFleetBadges(hardware) : []), [hardware]);
  const hasLocalGpu = Boolean(hardware && hardware.gpuCount > 0);
  const localGpuVramLabel =
    hardware && typeof hardware.totalGpuVramMiB === "number" && Number.isFinite(hardware.totalGpuVramMiB) && hardware.totalGpuVramMiB > 0
      ? ` · ${(hardware.totalGpuVramMiB / 1024).toFixed(0)} GiB`
      : "";
  const localGpuSummary = hasLocalGpu ? `${hardware!.gpuCount}× GPU${localGpuVramLabel}` : null;
  const visibleFleetBadges = fleetExpanded ? fleetBadges : fleetBadges.slice(0, MAX_INLINE_FLEET_BADGES);
  const hiddenFleetCount = Math.max(0, fleetBadges.length - MAX_INLINE_FLEET_BADGES);
  const showTelemetryStrip = fleetBadges.length > 0 || hasLocalGpu;
  const presets = catalog?.presets ?? [];
  const strategyLabel = ORCHESTRATOR_STRATEGIES.find((st) => st.value === draft.strategy)?.short ?? "Adaptive";
  const ensemble = useMemo(
    () => resolveOrchestratorEnsemble({ draft, blueprint, catalog, hasWorkspace }),
    [draft, blueprint, catalog, hasWorkspace],
  );
  const syncedBlueprint = ensemble.blueprintMatchesDraft ? blueprint : null;
  const briefingSyncedBlueprint =
    syncedBlueprint &&
    ensemble.executors.every((ex, idx) => {
      const compiledEx = syncedBlueprint.executors[idx];
      if (!compiledEx || compiledEx.executionMode !== ex.executionMode) return false;
      const explicitRole = draft.executors[idx]?.role?.trim();
      if (explicitRole && compiledEx.role.trim() !== explicitRole) return false;
      return true;
    })
      ? syncedBlueprint
      : null;
  const atMaxExecutors = draft.executors.length >= ORCHESTRATOR_MAX_EXECUTORS;

  const cycleExecutorMode = (index: number, currentMode: OrchestratorExecutorMode, supportsTools: boolean, isVisual: boolean) => {
    const nextMode = nextExecutorExecutionMode(
      { executionMode: currentMode, supportsTools, isVisual },
      draft.workspaceAccess,
      hasWorkspace,
    );
    if (!nextMode) return;
    controller.updateOrchestratorExecutor(index, { executionMode: nextMode });
  };

  return (
    <>
      {/* Top Studio Header */}
      <header className="flex shrink-0 flex-col gap-2.5 border-b border-line/80 bg-sunken/45 px-4 py-3 shadow-[inset_0_1px_0_oklch(1_0_0/0.06)] sm:px-6 sm:py-3.5">
        {/* Row 1: Pinned Title Bar */}
        <div className="flex min-w-0 items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-brand-line/50 bg-brand-soft/80 text-brand-text shadow-[var(--shadow-soft)]">
              <TreeStructureIcon size={19} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2">
                <h2 className="min-w-0 truncate text-sm font-semibold tracking-[-0.015em] text-fg sm:text-base">
                  Orchestrator Ensemble Studio
                </h2>
                <span className="hidden shrink-0 items-center rounded-full border border-brand-line/40 bg-brand-soft/60 px-2 py-0.5 font-mono text-[10px] font-semibold tracking-wider whitespace-nowrap text-brand-text uppercase sm:inline-flex">
                  Emergent Multi-Model
                </span>
              </div>
              <p className="mt-0.5 line-clamp-1 text-xs text-muted">
                Pick any model as Lead and pair complementary Executors. Ancilla compiles a tailored Team Synergy Blueprint automatically.
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {localGpuSummary ? (
              <span className="hidden shrink-0 items-center gap-1.5 rounded-lg border border-cyber-line/60 bg-cyber-soft/75 px-2.5 py-1 font-mono text-[11px] whitespace-nowrap text-cyber-text tabular-nums sm:inline-flex">
                <CpuIcon size={12} className="shrink-0 text-cyber-text" />
                {localGpuSummary}
              </span>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              className="shrink-0"
              disabled={catalogLoading}
              onClick={() => void controller.loadOrchestratorCatalog(true)}
            >
              <ArrowsClockwiseIcon size={13} className={cn(catalogLoading && "animate-spin")} />
              <span className="hidden sm:inline">Refresh</span>
            </Button>
            <button
              type="button"
              aria-label="Close Orchestrator Studio"
              onClick={() => controller.setOrchestratorStudioOpen(false)}
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-subtle transition-[background-color,color,transform] duration-150 hover:bg-hover hover:text-fg active:scale-[0.94]"
            >
              <XIcon size={16} />
            </button>
          </div>
        </div>

        {/* Row 2: Dedicated Fleet & Telemetry Strip */}
        {showTelemetryStrip ? (
          <div
            data-telemetry-strip="true"
            className={cn(
              "flex flex-wrap items-center gap-1.5 border-t border-line/50 pt-2.5",
              fleetBadges.length === 0 && "sm:hidden",
            )}
          >
            {localGpuSummary ? (
              <span className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-cyber-line/60 bg-cyber-soft/75 px-2 py-0.5 font-mono text-[10.5px] whitespace-nowrap text-cyber-text tabular-nums sm:hidden">
                <CpuIcon size={11} className="shrink-0 text-cyber-text" />
                {localGpuSummary}
              </span>
            ) : null}
            {visibleFleetBadges.map((badge) => (
              <span
                key={badge.hostId}
                data-hardware-host={badge.hostId}
                data-hardware-tone={badge.tone}
                title={badge.title}
                className={cn(
                  "inline-flex max-w-full min-w-0 items-center gap-1 rounded-lg border px-2 py-0.5 font-mono text-[10.5px] font-medium tabular-nums",
                  badge.tone === "danger"
                    ? "border-danger/45 bg-danger-soft/75 text-danger-text"
                    : badge.tone === "warn"
                      ? "border-warn-line/60 bg-warn-soft/75 text-warn-text"
                      : badge.tone === "ok"
                        ? "border-ok-text/30 bg-ok-soft/65 text-ok-text"
                        : "border-line/70 bg-sunken/75 text-muted",
                )}
              >
                <span className="max-w-[200px] truncate">{badge.label}</span>
              </span>
            ))}
            {hiddenFleetCount > 0 ? (
              <button
                type="button"
                aria-expanded={fleetExpanded}
                onClick={() => setFleetExpanded((v) => !v)}
                className="inline-flex shrink-0 items-center rounded-lg border border-line/75 bg-raised/75 px-2 py-0.5 font-mono text-[10.5px] font-medium text-muted tabular-nums transition-[background-color,border-color,color,transform] duration-150 hover:border-line-strong hover:bg-hover hover:text-fg active:scale-[0.97]"
              >
                {fleetExpanded ? "Show less" : `+${hiddenFleetCount} more`}
              </button>
            ) : null}
          </div>
        ) : null}
      </header>

      {/* Responsive Narrow-Viewport Pane Switcher (< 1024px) */}
      <div className="flex shrink-0 items-center gap-1.5 border-b border-line/70 bg-sunken/30 px-4 py-2 sm:px-5 lg:hidden">
        <button
          type="button"
          onClick={() => setMobilePane("models")}
          className={cn(
            "flex-1 rounded-lg py-1.5 text-xs font-semibold tabular-nums transition-[background-color,color,box-shadow] duration-150",
            mobilePane === "models"
              ? "bg-brand-soft text-brand-text shadow-[inset_0_0_0_1px_var(--brand-line)]"
              : "text-muted hover:bg-hover hover:text-fg",
          )}
        >
          Available Models ({filteredModels.length})
        </button>
        <button
          type="button"
          onClick={() => setMobilePane("blueprint")}
          className={cn(
            "flex-1 rounded-lg py-1.5 text-xs font-semibold tabular-nums transition-[background-color,color,box-shadow] duration-150",
            mobilePane === "blueprint"
              ? "bg-cyber-soft text-cyber-text shadow-[inset_0_0_0_1px_var(--cyber-line)]"
              : "text-muted hover:bg-hover hover:text-fg",
          )}
        >
          Team Blueprint ({draft.executors.length})
        </button>
      </div>

      {/* Main Spacious 2-Column Body (Desktop) / Full-Height Tabbed Pane (Narrow) */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden lg:grid lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] lg:divide-x lg:divide-line/70">
        {/* LEFT PANE: Universal Zero-Typing Model Matrix */}
        <section
          className={cn(
            "min-h-0 flex-1 flex-col overflow-hidden",
            mobilePane === "models" ? "flex" : "hidden lg:flex",
          )}
        >
          {/* Sticky Filter & Search Bar (optional filter — all models visible immediately) */}
          <div className="flex shrink-0 flex-col gap-2.5 border-b border-line/60 px-4 py-3 sm:px-6">
            <div className="relative flex items-center">
              <MagnifyingGlassIcon size={14} className="pointer-events-none absolute left-3 text-subtle" />
              <input
                type="text"
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.currentTarget.value)}
                placeholder="Filter available models by name, provider, or specialty…"
                className="h-9 w-full rounded-xl border border-line/80 bg-sunken/70 pr-8 pl-9 text-xs text-fg outline-none placeholder:text-subtle focus-visible:border-brand-line focus-visible:ring-2 focus-visible:ring-focus shadow-well"
              />
              {query ? (
                <button
                  type="button"
                  aria-label="Clear filter"
                  onClick={() => setQuery("")}
                  className="absolute right-2.5 text-subtle hover:text-fg"
                >
                  <XIcon size={13} />
                </button>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {FILTER_TABS.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setCategory(tab.id)}
                  className={cn(
                    "h-7 rounded-lg px-2.5 text-xs font-medium transition-colors",
                    category === tab.id
                      ? "bg-brand-soft text-brand-text shadow-[inset_0_0_0_1px_var(--brand-line)]"
                      : "text-muted hover:bg-hover hover:text-fg",
                  )}
                >
                  {tab.label}
                </button>
              ))}
              <span className="ml-auto font-mono text-[11px] text-subtle tabular-nums">
                {filteredModels.length} ready
              </span>
            </div>
          </div>

          {/* Scrollable Presets + All-Available-Models List */}
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6">
            {presets.length > 0 && !query.trim() && category === "all" ? (
              <div className="mb-5">
                <div className="mb-2 flex items-center justify-between">
                  <span className="font-mono text-[10.5px] font-semibold tracking-[0.08em] text-subtle uppercase">
                    One-Click High-Synergy Presets
                  </span>
                  <span className="text-2xs text-subtle">Built from your live models</span>
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {presets.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => controller.applyOrchestratorPreset(preset)}
                      className="group flex flex-col items-start gap-1 rounded-xl border border-line/75 bg-raised/75 px-3.5 py-2.5 text-left shadow-[var(--rim-top)] transition-[border-color,background-color,box-shadow] duration-150 hover:border-brand-line hover:bg-raised hover:shadow-[var(--ao-contact)]"
                    >
                      <div className="flex w-full items-center justify-between gap-2">
                        <span className="truncate text-xs font-semibold text-fg group-hover:text-brand-text">
                          {preset.name}
                        </span>
                        <LightningIcon size={12} className="shrink-0 text-brand-text opacity-75 group-hover:opacity-100" />
                      </div>
                      <span className="line-clamp-1 text-2xs text-muted">{preset.tagline}</span>
                      <div className="mt-0.5 flex flex-wrap gap-1">
                        {preset.tags.map((t) => (
                          <span key={t} className="rounded bg-sunken px-1.5 py-px font-mono text-[10px] text-subtle shadow-tag">
                            {t}
                          </span>
                        ))}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
            {catalogLoading && !catalog ? (
              <div className="flex flex-col items-center justify-center gap-2.5 py-16 text-sm text-muted">
                <Spinner size={18} />
                <span>Discovering all available models across providers &amp; local GPUs…</span>
              </div>
            ) : catalogError && !catalog ? (
              <div className="rounded-xl border border-danger/40 bg-danger-soft p-4 text-xs text-danger-text">
                Could not load available models: {catalogError}
              </div>
            ) : groupedModels.length === 0 ? (
              <div className="py-12 text-center text-sm text-muted">
                No models match this filter. Try switching back to <strong>All Models</strong> or refreshing providers.
              </div>
            ) : (
              <div className="flex flex-col gap-6">
                {groupedModels.map((group) => (
                  <div key={group.groupKey} className="flex flex-col gap-2.5">
                    <div className="flex items-center gap-2">
                      <span
                        className={cn(
                          "size-1.5 rounded-full",
                          group.locality === "local" ? "bg-cyber" : "bg-brand",
                        )}
                        aria-hidden="true"
                      />
                      <h3 className="font-mono text-[11px] font-semibold tracking-[0.07em] text-muted uppercase">
                        {group.accountLabel}
                      </h3>
                      <span className="font-mono text-[10.5px] text-subtle tabular-nums">
                        ({group.models.length})
                      </span>
                    </div>

                    <div className="flex flex-col gap-2">
                      {group.models.map((entry) => {
                        const isLead = leadRefKey === entry.refKey;
                        const execCount = executorCountByRef.get(entry.refKey) ?? 0;

                        return (
                          <div
                            key={entry.refKey}
                            className={cn(
                              "flex flex-col gap-2.5 rounded-xl border p-3.5 transition-[border-color,background-color,box-shadow] duration-150 sm:flex-row sm:items-center sm:justify-between",
                              isLead
                                ? "border-brand-line bg-brand-soft/45 shadow-[var(--shadow-soft)]"
                                : execCount > 0
                                  ? "border-cyber/45 bg-cyber-soft/35"
                                  : "border-line/70 bg-raised/65 hover:border-line-strong hover:bg-raised",
                            )}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="truncate text-sm font-semibold text-fg">
                                  {entry.displayLabel}
                                </span>
                                <span className="text-2xs text-subtle">
                                  {entry.profile.defaultRole}
                                </span>
                              </div>
                              {entry.description ? (
                                <p className="mt-0.5 line-clamp-1 text-xs text-muted">
                                  {entry.description}
                                </p>
                              ) : null}
                              <CapabilityPills entry={entry} />
                            </div>

                            <div className="flex shrink-0 items-center gap-2">
                              <button
                                type="button"
                                disabled={!entry.available || !entry.profile.canOrchestrate}
                                onClick={() => controller.setOrchestratorLead(entry)}
                                title={
                                  !entry.profile.canOrchestrate
                                    ? entry.profile.orchestratorWarning ?? "Visual-only model cannot orchestrate"
                                    : isLead
                                      ? "Active Orchestrator Lead"
                                      : `Set ${entry.displayLabel} as Orchestrator Lead`
                                }
                                className={cn(
                                  "inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-[background-color,border-color,color,transform] duration-150 active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-40",
                                  isLead
                                    ? "border-brand bg-brand text-brand-fg shadow-sm"
                                    : "border-line/80 bg-raised text-muted hover:border-brand-line hover:text-fg",
                                )}
                              >
                                {isLead ? <CheckIcon size={12} /> : <BrainIcon size={12} />}
                                <span>{isLead ? "Lead" : "Set Lead"}</span>
                              </button>

                              <button
                                type="button"
                                disabled={!entry.available || atMaxExecutors}
                                onClick={() => controller.addOrchestratorExecutor(entry)}
                                title={
                                  atMaxExecutors
                                    ? `Maximum ${ORCHESTRATOR_MAX_EXECUTORS} executors per ensemble`
                                    : `Add ${entry.displayLabel} as an Executor agent`
                                }
                                className={cn(
                                  "inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium tabular-nums transition-[background-color,border-color,color,transform] duration-150 active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-40",
                                  execCount > 0
                                    ? "border-cyber/70 bg-cyber-soft text-fg hover:border-cyber"
                                    : "border-line/80 bg-raised text-muted hover:border-cyber/60 hover:text-fg",
                                )}
                              >
                                <PlusIcon size={12} />
                                <span>{execCount > 0 ? `Exec ×${execCount}` : "Executor"}</span>
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        {/* RIGHT PANE: Live Synergy Blueprint, Roster & Execution Strategy */}
        <section
          className={cn(
            "min-h-0 flex-1 flex-col overflow-y-auto bg-sunken/20 px-4 py-4 sm:px-6 sm:py-5",
            mobilePane === "blueprint" ? "flex" : "hidden lg:flex",
          )}
        >
          <div className="flex flex-col gap-5">
            {/* Topology Header & SVG Graph */}
            <div className="flex flex-col gap-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <span className="font-mono text-[10.5px] font-semibold tracking-[0.08em] text-brand-text uppercase">
                    Compiled Synergy Topology
                  </span>
                  <h3 className="mt-0.5 text-base font-semibold tracking-[-0.015em] text-fg">
                    {syncedBlueprint?.topologyName ??
                      (blueprintLoading && draft.orchestrator
                        ? "Compiling Synergy Topology…"
                        : draft.orchestrator && ensemble.executors.length > 0
                          ? `${ensemble.executors.length}-Agent Ensemble`
                          : "Choose Lead & Executors")}
                  </h3>
                  {syncedBlueprint ? (
                    <p className="mt-1 text-xs leading-relaxed text-muted">{syncedBlueprint.topologySummary}</p>
                  ) : blueprintLoading && draft.orchestrator ? (
                    <p className="mt-1 text-xs leading-relaxed text-subtle">
                      Recompiling synergy topology &amp; command briefing for your {ensemble.executors.length} selected executor
                      {ensemble.executors.length === 1 ? "" : "s"}…
                    </p>
                  ) : null}
                </div>
                {blueprintLoading ? <Spinner size={14} className="mt-1 shrink-0 text-brand-text" /> : null}
              </div>

              {draft.orchestrator || blueprint ? (
                <NeuralTopologyGraph blueprint={blueprint} ensemble={ensemble} strategyLabel={strategyLabel} />
              ) : null}

              {draft.orchestrator || blueprint ? (
                <div className="grid grid-cols-3 gap-2">
                  <div className="rounded-xl border border-line/70 bg-raised/75 px-3 py-2 shadow-[var(--ao-contact)]">
                    <div className="font-mono text-[10px] text-subtle uppercase">Families</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold text-fg tabular-nums">
                      {ensemble.distinctFamilyCount}
                    </div>
                  </div>
                  <div className="rounded-xl border border-line/70 bg-raised/75 px-3 py-2 shadow-[var(--ao-contact)]">
                    <div className="font-mono text-[10px] text-subtle uppercase">Synergies</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold text-brand-text tabular-nums">
                      {syncedBlueprint ? syncedBlueprint.synergies.length : blueprintLoading ? "…" : "0"}
                    </div>
                  </div>
                  <div className="rounded-xl border border-line/70 bg-raised/75 px-3 py-2 shadow-[var(--ao-contact)]">
                    <div className="font-mono text-[10px] text-subtle uppercase">Max Context</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold text-cyber-text tabular-nums">
                      {formatContextCompact(ensemble.maxContextTokens) || "Auto"}
                    </div>
                  </div>
                </div>
              ) : null}

              {syncedBlueprint && (syncedBlueprint.gpuSchedule.cohostPacks?.length ?? 0) > 1 ? (
                <div
                  data-cohost-packs={syncedBlueprint.gpuSchedule.cohostPacks!.length}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-cyber-line/45 bg-cyber-soft/45 px-3 py-2 text-xs text-cyber-text tabular-nums"
                  title={syncedBlueprint.gpuSchedule.cohostPacks!
                    .map((p) =>
                      typeof p.estimatedVramMiB === "number" && Number.isFinite(p.estimatedVramMiB) && p.estimatedVramMiB > 0
                        ? `${p.packId}: ${p.groupKeys.join(" + ")} (${(p.estimatedVramMiB / 1024).toFixed(1)} GiB)`
                        : `${p.packId}: ${p.groupKeys.join(" + ")}`,
                    )
                    .join(" | ")}
                >
                  <span className="font-mono text-[10.5px] font-semibold uppercase">
                    {syncedBlueprint.gpuSchedule.cohostPacks!.length} Co-Host Packs
                  </span>
                  <span className="font-mono text-[10.5px] text-muted">
                    {syncedBlueprint.gpuSchedule.cohostPacks!
                      .map((p) =>
                        typeof p.estimatedVramMiB === "number" && Number.isFinite(p.estimatedVramMiB) && p.estimatedVramMiB > 0
                          ? `${p.groupKeys.join("+")} (${(p.estimatedVramMiB / 1024).toFixed(1)} GiB)`
                          : p.groupKeys.join("+"),
                      )
                      .join(" · ")}
                  </span>
                </div>
              ) : null}
            </div>

            {/* Active Roster (Editable Mode & Role) */}
            <div className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[10.5px] font-semibold tracking-[0.08em] text-subtle tabular-nums uppercase">
                  Active Executor Roster ({ensemble.executors.length}/{ORCHESTRATOR_MAX_EXECUTORS})
                </span>
                {ensemble.executors.length > 0 ? (
                  <span className="text-2xs text-subtle">Click mode pill to cycle</span>
                ) : null}
              </div>

              {ensemble.executors.length === 0 ? (
                <div className="rounded-xl border border-dashed border-line-strong/80 px-4 py-5 text-center text-xs text-muted">
                  Click <strong>+ Executor</strong> on any models on the left to build your team.
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {ensemble.executors.map((item) => {
                    const draftEx = draft.executors[item.index];
                    const mode = item.executionMode;
                    const modeMeta = EXECUTOR_MODE_OPTIONS.find((o) => o.value === mode) ?? EXECUTOR_MODE_OPTIONS[1]!;
                    const canCycleMode = item.supportsTools && !item.isVisual;

                    return (
                      <div
                        key={item.key}
                        className="flex items-center justify-between gap-3 rounded-xl border border-line/75 bg-raised/80 px-3.5 py-2.5 shadow-[var(--ao-contact)]"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="rounded bg-cyber-soft px-1.5 py-0.5 font-mono text-[10px] font-semibold text-cyber-text">
                              {item.callsign}
                            </span>
                            <span className="truncate text-xs font-semibold text-fg">
                              {item.displayLabel}
                            </span>
                          </div>
                          <div className="mt-1 flex items-center gap-2">
                            <input
                              type="text"
                              value={draftEx?.role ?? item.role}
                              onChange={(e) => controller.updateOrchestratorExecutor(item.index, { role: e.currentTarget.value })}
                              aria-label={`Role for ${item.callsign}`}
                              placeholder="Auto-assigned role"
                              className="h-6 min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-1 text-xs text-muted outline-none hover:border-line/70 focus:border-brand-line focus:bg-sunken focus:text-fg"
                            />
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            disabled={!canCycleMode}
                            onClick={() => cycleExecutorMode(item.index, mode, item.supportsTools, item.isVisual)}
                            title={
                              canCycleMode
                                ? "Click to switch between Workspace Write, Read-Only Tools, and Pure Inference"
                                : "Mode locked to model capability"
                            }
                            className={cn(
                              "h-7 rounded-lg border px-2 font-mono text-[10.5px] font-medium transition-colors",
                              mode === "workspace-write"
                                ? "border-brand-line/60 bg-brand-soft/60 text-brand-text"
                                : mode === "visual"
                                  ? "border-warn-line/60 bg-warn-soft text-warn-text"
                                  : mode === "pure-inference"
                                    ? "border-ion-line/60 bg-ion-soft text-ion-text"
                                    : "border-line/80 bg-sunken text-muted",
                              canCycleMode && "hover:border-fg/40",
                            )}
                          >
                            {modeMeta.short}
                          </button>
                          <button
                            type="button"
                            aria-label={`Remove executor ${item.index + 1}`}
                            onClick={() => controller.removeOrchestratorExecutor(item.index)}
                            className="inline-flex size-7 items-center justify-center rounded-lg text-subtle transition-colors hover:bg-hover hover:text-danger-text"
                          >
                            <XIcon size={13} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Active Synergy Mechanics */}
            {syncedBlueprint && syncedBlueprint.synergies.length > 0 ? (
              <div className="flex flex-col gap-2">
                <span className="font-mono text-[10.5px] font-semibold tracking-[0.08em] text-subtle uppercase">
                  Emergent Synergy Mechanics Active
                </span>
                <div className="flex flex-col gap-2">
                  {syncedBlueprint.synergies.map((syn) => (
                    <div
                      key={syn.id}
                      className="rounded-xl border border-brand-line/35 bg-raised/70 px-3.5 py-2.5 shadow-[var(--rim-top)]"
                    >
                      <div className="flex items-center gap-2 text-xs font-semibold text-fg">
                        <ShieldCheckIcon size={13} className="shrink-0 text-brand-text" />
                        <span>{syn.title}</span>
                      </div>
                      <p className="mt-1 text-xs leading-relaxed text-muted">{syn.summary}</p>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {/* Warnings / Hardware Guardrails */}
            {syncedBlueprint && syncedBlueprint.warnings.length > 0 ? (
              <div className="flex flex-col gap-1.5 rounded-xl border border-warn-line/55 bg-warn-soft/50 px-3.5 py-3">
                {syncedBlueprint.warnings.map((w) => (
                  <p key={w} className="flex items-start gap-2 text-xs leading-relaxed text-warn-text">
                    <WarningCircleIcon size={14} className="mt-0.5 shrink-0" />
                    <span>{w}</span>
                  </p>
                ))}
              </div>
            ) : null}

            {/* Execution Strategy Controls */}
            <OrchestratorStrategyControls
              draft={draft}
              hasWorkspace={hasWorkspace}
              onUpdate={(patch) => controller.updateOrchestratorOptions(patch)}
            />

            {/* Collapsible Compiled Briefing Inspector */}
            {briefingSyncedBlueprint ? (
              <div className="rounded-xl border border-line/70 bg-raised/50">
                <button
                  type="button"
                  onClick={() => setShowBriefing((v) => !v)}
                  className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs font-medium text-muted transition-colors hover:text-fg"
                >
                  <span className="flex items-center gap-2">
                    <EyeIcon size={13} className="text-brand-text" />
                    <span>Inspect Compiled Orchestrator Briefing</span>
                  </span>
                  {showBriefing ? <CaretDownIcon size={12} /> : <CaretRightIcon size={12} />}
                </button>
                {showBriefing ? (
                  <pre className="max-h-[260px] overflow-auto border-t border-line/60 bg-sunken/80 p-3.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-muted">
                    {briefingSyncedBlueprint.compiledSystemBriefing}
                  </pre>
                ) : null}
              </div>
            ) : blueprintLoading && draft.orchestrator ? (
              <div className="flex items-center gap-2 rounded-xl border border-line/60 bg-raised/40 px-3.5 py-2.5 text-xs text-subtle">
                <Spinner size={12} className="shrink-0 text-brand-text" />
                <span>Updating compiled orchestrator briefing for current setup…</span>
              </div>
            ) : null}
          </div>
        </section>
      </div>

      {/* Clean Spacious Footer */}
      <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-line/80 bg-sunken/45 px-4 py-3 shadow-[inset_0_1px_0_oklch(1_0_0/0.04)] sm:px-6 sm:py-3.5">
        <div className="flex min-w-0 flex-1 items-center gap-2 text-xs text-muted">
          {draft.orchestrator ? (
            <>
              <span className="size-2 shrink-0 rounded-full bg-brand" aria-hidden="true" />
              <span className="truncate tabular-nums">
                <strong>{ensemble.lead.displayLabel}</strong> leading{" "}
                <strong>{ensemble.executors.length}</strong> executor{ensemble.executors.length === 1 ? "" : "s"}
                {syncedBlueprint ? ` · ${syncedBlueprint.topologyName}` : blueprintLoading ? " · Compiling…" : ""}
              </span>
            </>
          ) : (
            <span className="truncate">Select a Lead and at least one Executor to arm Orchestrator Mode.</span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Button variant="ghost" size="sm" onClick={() => controller.setOrchestratorStudioOpen(false)}>
            Close
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={!draft.orchestrator || draft.executors.length === 0}
            onClick={() => {
              controller.setOrchestratorMode(true);
              controller.setOrchestratorStudioOpen(false);
            }}
          >
            Arm Ensemble
          </Button>
        </div>
      </footer>
    </>
  );
}
