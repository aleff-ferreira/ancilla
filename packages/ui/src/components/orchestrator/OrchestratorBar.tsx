import { useMemo } from "react";
import { useApp, useController } from "../../app/context.js";
import { ORCHESTRATOR_STRATEGIES, selectionRefKey } from "../../model/orchestrator.js";
import { providerBadgeName } from "../../model/models.js";
import {
  ArrowRightIcon,
  ArrowsClockwiseIcon,
  BrainIcon,
  CpuIcon,
  LightningIcon,
  PlusIcon,
  ShieldCheckIcon,
  SlidersIcon,
  TreeStructureIcon,
  XIcon,
} from "./orchestratorIcons.js";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger, Tip } from "../ui/overlays.js";
import { Spinner, cn } from "../ui/primitives.js";

/**
 * Clean, breathable command strip mounted directly inside the Composer when Orchestrator Mode is armed.
 * Displays the chosen Lead, active Executors, compiled Topology & Synergy readout, one-click Presets,
 * and direct access to the full zero-typing Ensemble Studio.
 */
export function OrchestratorBar() {
  const controller = useController();
  const catalog = useApp((s) => s.orchestratorCatalog);
  const catalogLoading = useApp((s) => s.orchestratorCatalogLoading);
  const draft = useApp((s) => s.orchestratorDraft);
  const blueprint = useApp((s) => s.orchestratorBlueprint);

  const catalogByKey = useMemo(() => {
    const map = new Map<string, (typeof catalog extends null ? never : NonNullable<typeof catalog>["models"][number])>();
    for (const m of catalog?.models ?? []) {
      map.set(m.refKey, m);
    }
    return map;
  }, [catalog]);

  const leadEntry = draft.orchestrator ? catalogByKey.get(selectionRefKey(draft.orchestrator)) ?? null : null;
  const leadLabel = blueprint?.orchestrator.displayLabel ?? leadEntry?.displayLabel ?? draft.orchestrator?.modelId ?? "Select Lead";
  const leadProvider = draft.orchestrator ? providerBadgeName(draft.orchestrator.providerId) : null;
  const strategyLabel = ORCHESTRATOR_STRATEGIES.find((st) => st.value === draft.strategy)?.short ?? "Adaptive";
  const presets = catalog?.presets ?? [];
  const maxVisibleExecChips = 4;
  const visibleExecutors = draft.executors.slice(0, maxVisibleExecChips);
  const hiddenExecutorCount = Math.max(0, draft.executors.length - maxVisibleExecChips);

  return (
    <div
      className="orchestrator-bar flex flex-col gap-2 border-b border-cyber-line/45 px-4 py-2.5"
      data-orchestrator-bar
    >
      {/* Top row: single crisp header (left: mode + topology, right: Presets + Studio + Close) */}
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
          <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[10.5px] font-semibold tracking-[0.1em] text-brand-text uppercase">
            <span className="orchestrator-pulse-dot size-1.5 rounded-full bg-brand" aria-hidden="true" />
            Orchestrator
          </span>

          {blueprint ? (
            <button
              type="button"
              onClick={() => controller.setOrchestratorStudioOpen(true)}
              className="inline-flex h-6 min-w-0 items-center gap-1.5 rounded-full border border-cyber-line/65 bg-cyber-soft/85 px-2.5 font-mono text-[11px] font-medium text-fg/95 transition-colors hover:border-cyber"
              title={`${blueprint.topologyName} (${strategyLabel} · ${draft.verificationPolicy}) — ${blueprint.topologySummary}`}
            >
              <TreeStructureIcon size={12} className="shrink-0 text-cyber-text" />
              <span className="truncate">{blueprint.topologyName}</span>
              {blueprint.synergies.length > 0 ? (
                <span className="shrink-0 rounded bg-bg/65 px-1 text-[10px] text-brand-text tabular-nums">
                  {blueprint.synergies.length} synergy
                </span>
              ) : null}
            </button>
          ) : catalogLoading ? (
            <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-subtle">
              <Spinner size={11} /> Scanning models…
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {presets.length > 0 ? (
            <Menu>
              <MenuTrigger asChild>
                <button
                  type="button"
                  className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-line/70 bg-raised/75 px-2.5 text-xs font-medium text-muted transition-colors hover:border-brand-line/60 hover:bg-raised hover:text-fg"
                >
                  <LightningIcon size={12} className="text-brand-text" />
                  <span>Presets</span>
                </button>
              </MenuTrigger>
              <MenuContent side="top" align="end" className="w-[340px]">
                <MenuLabel>Smart Ensembles (Your Available Models)</MenuLabel>
                {presets.map((preset) => (
                  <MenuItem
                    key={preset.id}
                    icon={<TreeStructureIcon size={14} className="text-brand-text" />}
                    onSelect={() => controller.applyOrchestratorPreset(preset)}
                  >
                    <div className="flex min-w-0 flex-col">
                      <span className="truncate font-medium text-fg">{preset.name}</span>
                      <span className="truncate text-xs text-muted">{preset.tagline}</span>
                    </div>
                  </MenuItem>
                ))}
                <MenuSeparator />
                <MenuItem icon={<ArrowsClockwiseIcon size={14} />} onSelect={() => void controller.loadOrchestratorCatalog(true)}>
                  Refresh all providers &amp; GPUs
                </MenuItem>
              </MenuContent>
            </Menu>
          ) : null}

          <button
            type="button"
            onClick={() => controller.setOrchestratorStudioOpen(true)}
            className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-brand-line/55 bg-brand-soft/75 px-2.5 text-xs font-medium text-brand-text transition-colors hover:border-brand-line hover:bg-brand-soft"
          >
            <SlidersIcon size={12} />
            <span className="hidden sm:inline">Configure Ensemble</span>
            <span className="sm:hidden">Studio</span>
          </button>

          <Tip label="Exit Orchestrator Mode">
            <button
              type="button"
              aria-label="Exit Orchestrator Mode"
              onClick={() => controller.setOrchestratorMode(false)}
              className="inline-flex size-7 items-center justify-center rounded-lg text-subtle transition-colors hover:bg-hover hover:text-fg"
            >
              <XIcon size={13} />
            </button>
          </Tip>
        </div>
      </div>

      {/* Bottom row: Lead -> Executors flow pills */}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => controller.setOrchestratorStudioOpen(true)}
          className="inline-flex h-7 max-w-[240px] items-center gap-1.5 rounded-lg border border-brand-line/60 bg-raised/90 px-2.5 text-xs shadow-[var(--shadow-soft)] transition-colors hover:border-brand"
          title="Click to change Orchestrator Lead model"
        >
          <BrainIcon size={12} className="shrink-0 text-brand-text" />
          <span className="font-mono text-[10px] font-semibold tracking-wider text-brand-text uppercase">Lead</span>
          <span className="truncate font-medium text-fg">{leadLabel}</span>
          {leadProvider ? <span className="hidden shrink-0 text-[10.5px] text-subtle sm:inline">{leadProvider}</span> : null}
        </button>

        <ArrowRightIcon size={13} className="shrink-0 text-cyber-text/85" aria-hidden="true" />

        {draft.executors.length === 0 ? (
          <button
            type="button"
            onClick={() => controller.setOrchestratorStudioOpen(true)}
            className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-dashed border-line-strong px-2.5 text-xs text-muted transition-colors hover:border-cyber hover:text-fg"
          >
            <PlusIcon size={12} />
            <span>Add Executor models…</span>
          </button>
        ) : (
          <>
            {visibleExecutors.map((ex, idx) => {
              const compiled = blueprint?.executors[idx] ?? null;
              const entry = catalogByKey.get(selectionRefKey(ex)) ?? null;
              const label = compiled?.displayLabel ?? entry?.displayLabel ?? ex.modelId;
              const modeTag = compiled?.executionMode ?? ex.executionMode ?? entry?.profile.defaultExecutionMode ?? "read-only";
              const shortMode =
                modeTag === "workspace-write" ? "Write" : modeTag === "pure-inference" ? "Pure" : modeTag === "visual" ? "Visual" : "Read";

              return (
                <span
                  key={`${selectionRefKey(ex)}:${idx}`}
                  className="inline-flex h-7 max-w-[210px] items-center gap-1.5 rounded-lg border border-line/80 bg-raised/75 pr-1 pl-2 text-xs transition-colors hover:border-cyber-line"
                  title={compiled ? `${compiled.callsign} · ${compiled.role} (${compiled.accountLabel})` : label}
                >
                  <CpuIcon size={11} className="shrink-0 text-cyber-text" />
                  <span className="truncate font-medium text-fg/95">{label}</span>
                  <span className="shrink-0 rounded bg-sunken px-1 py-px font-mono text-[10px] text-subtle">{shortMode}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${label}`}
                    onClick={() => controller.removeOrchestratorExecutor(idx)}
                    className="inline-flex size-5 shrink-0 items-center justify-center rounded-md text-subtle transition-colors hover:bg-hover hover:text-fg"
                  >
                    <XIcon size={10} />
                  </button>
                </span>
              );
            })}

            {hiddenExecutorCount > 0 ? (
              <button
                type="button"
                onClick={() => controller.setOrchestratorStudioOpen(true)}
                className="inline-flex h-7 items-center rounded-lg border border-cyber-line/60 bg-cyber-soft/75 px-2 font-mono text-[11px] font-medium text-cyber-text transition-colors hover:border-cyber"
                title="View and manage all executors in Orchestrator Studio"
              >
                +{hiddenExecutorCount} more
              </button>
            ) : null}

            <button
              type="button"
              onClick={() => controller.setOrchestratorStudioOpen(true)}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-dashed border-line-strong/80 px-2 text-xs text-muted transition-colors hover:border-cyber/70 hover:bg-hover hover:text-fg"
            >
              <PlusIcon size={11} />
              <span>Add</span>
            </button>
          </>
        )}

        {blueprint?.capabilities.hasCrossFamilyVerification ? (
          <span className="ml-auto hidden items-center gap-1 font-mono text-[10.5px] text-ok-text xl:inline-flex">
            <ShieldCheckIcon size={12} />
            {blueprint.distinctFamilyCount} families · cross-verified
          </span>
        ) : null}
      </div>
    </div>
  );
}
