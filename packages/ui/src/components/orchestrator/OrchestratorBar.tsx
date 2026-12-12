import { useId, useMemo } from "react";
import { useApp, useController } from "../../app/context.js";
import { ORCHESTRATOR_STRATEGIES, selectionRefKey } from "../../model/orchestrator.js";
import { providerBadgeName } from "../../model/models.js";
import {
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

type ModeTone = "write" | "read" | "pure" | "visual";

function modeToneFor(modeTag: string): ModeTone {
  if (modeTag === "workspace-write") return "write";
  if (modeTag === "pure-inference") return "pure";
  if (modeTag === "visual") return "visual";
  return "read";
}

function modeStrokeVar(tone: ModeTone): string {
  switch (tone) {
    case "write":
      return "var(--brand)";
    case "pure":
      return "var(--ion)";
    case "visual":
      return "var(--warn)";
    default:
      return "var(--cyber)";
  }
}

/**
 * Animated SVG Neural Conduit Bus fanning living electrical filaments and photonic intelligence
 * pulses from the Lead Coordinator Nucleus out to parallel Executor tiers.
 */
function OrchestratorNeuralBus({
  twoRow,
  hasCol2,
  topTone,
  bottomTone,
  crossVerified,
  empty,
}: {
  twoRow: boolean;
  hasCol2: boolean;
  topTone: ModeTone;
  bottomTone: ModeTone;
  crossVerified: boolean;
  empty: boolean;
}) {
  const rawUid = useId();
  const uid = rawUid.replace(/[^a-zA-Z0-9_-]/g, "") || "bus";
  const topGradId = `orch-bus-top-${uid}`;
  const botGradId = `orch-bus-bot-${uid}`;
  const glowId = `orch-bus-glow-${uid}`;

  const topColor = modeStrokeVar(topTone);
  const botColor = modeStrokeVar(bottomTone);

  if (empty) {
    return (
      <svg
        viewBox="0 0 48 34"
        fill="none"
        aria-hidden="true"
        className="orch-flow-bus hidden h-[34px] w-[48px] shrink-0 overflow-visible sm:block"
      >
        <path
          d="M 2 17 L 46 17"
          stroke="var(--border-strong)"
          strokeWidth="1.25"
          strokeDasharray="3 4"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (!twoRow) {
    const singlePath = "M 2 18 C 16 18, 34 18, 48 18";
    const arcSpark = "M 6 18 Q 18 13, 28 18 T 46 18";
    return (
      <svg
        viewBox="0 0 50 36"
        fill="none"
        aria-hidden="true"
        className="orch-flow-bus hidden h-[36px] w-[50px] shrink-0 overflow-visible sm:block"
      >
        <defs>
          <linearGradient id={topGradId} x1="0" y1="18" x2="50" y2="18" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--brand)" />
            <stop offset="55%" stopColor="var(--cyber)" />
            <stop offset="100%" stopColor={topColor} />
          </linearGradient>
          <filter id={glowId} x="-40%" y="-60%" width="180%" height="220%">
            <feGaussianBlur stdDeviation="2.1" result="b" />
            <feMerge>
              <feMergeNode in="b" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>

        <path d={singlePath} stroke={`url(#${topGradId})`} strokeWidth="4.5" strokeOpacity="0.18" strokeLinecap="round" />
        <path d={singlePath} stroke={`url(#${topGradId})`} strokeWidth="1.25" strokeOpacity="0.68" strokeLinecap="round" />
        <path d={arcSpark} stroke="var(--cyber-text)" strokeWidth="0.9" strokeOpacity="0.4" strokeLinecap="round" className="orch-elec-stream-alt" />
        <path
          d={singlePath}
          stroke={`url(#${topGradId})`}
          strokeWidth="1.7"
          strokeLinecap="round"
          className="orch-elec-stream"
        />
        <circle cx="2" cy="18" r="2.7" fill="var(--brand)" filter={`url(#${glowId})`} className="orch-spark-node" />
        <circle cx="48" cy="18" r="2.2" fill={topColor} opacity="0.92" />
        <circle r="2.4" fill="#ffffff" opacity="0" filter={`url(#${glowId})`} className="orch-photon-packet">
          <animateMotion dur="1.65s" repeatCount="indefinite" path={singlePath} />
          <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.1;0.88;1" dur="1.65s" repeatCount="indefinite" />
        </circle>
        <circle r="1.5" fill="var(--brand-text)" opacity="0" className="orch-photon-packet">
          <animateMotion dur="2.5s" begin="0.8s" repeatCount="indefinite" keyPoints="1;0" keyTimes="0;1" path={singlePath} />
          <animate attributeName="opacity" values="0;0.85;0.85;0" keyTimes="0;0.12;0.88;1" dur="2.5s" begin="0.8s" repeatCount="indefinite" />
        </circle>
      </svg>
    );
  }

  const upperPath = "M 2 39 C 17 39, 19 17, 48 17";
  const lowerPath = "M 2 39 C 17 39, 19 61, 48 61";
  const centerTrunk = "M 2 39 L 50 39";
  const bridgePath = "M 39 21 Q 30 39, 39 57";

  return (
    <svg
      viewBox="0 0 50 78"
      fill="none"
      aria-hidden="true"
      className="orch-flow-bus hidden h-[78px] w-[50px] shrink-0 overflow-visible sm:block"
    >
      <defs>
        <linearGradient id={topGradId} x1="0" y1="39" x2="50" y2="17" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--brand)" />
          <stop offset="52%" stopColor="var(--cyber)" />
          <stop offset="100%" stopColor={topColor} />
        </linearGradient>
        <linearGradient id={botGradId} x1="0" y1="39" x2="50" y2="61" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--brand)" />
          <stop offset="52%" stopColor="var(--cyber)" />
          <stop offset="100%" stopColor={botColor} />
        </linearGradient>
        <filter id={glowId} x="-40%" y="-40%" width="180%" height="180%">
          <feGaussianBlur stdDeviation="2.1" result="b" />
          <feMerge>
            <feMergeNode in="b" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>

      {/* Cross-family verification resonance arc between parallel tiers */}
      {crossVerified ? (
        <path
          d={bridgePath}
          stroke="var(--ok)"
          strokeWidth="1.1"
          strokeOpacity="0.52"
          strokeDasharray="2 3"
          strokeLinecap="round"
          className="orch-verify-arc"
        />
      ) : null}

      {/* Soft optical bloom under-fibers */}
      <path d={upperPath} stroke={`url(#${topGradId})`} strokeWidth="4.4" strokeOpacity="0.16" strokeLinecap="round" />
      <path d={lowerPath} stroke={`url(#${botGradId})`} strokeWidth="4.4" strokeOpacity="0.16" strokeLinecap="round" />

      {/* Center backbone trunk feeding the secondary column */}
      {hasCol2 ? (
        <>
          <path d={centerTrunk} stroke="var(--cyber)" strokeWidth="3.2" strokeOpacity="0.14" strokeLinecap="round" />
          <path d={centerTrunk} stroke="var(--cyber)" strokeWidth="1.1" strokeOpacity="0.58" strokeLinecap="round" />
          <path d={centerTrunk} stroke="var(--cyber-text)" strokeWidth="1.45" strokeLinecap="round" className="orch-elec-stream" />
        </>
      ) : null}

      {/* Precision conductive base fibers */}
      <path d={upperPath} stroke={`url(#${topGradId})`} strokeWidth="1.2" strokeOpacity="0.64" strokeLinecap="round" />
      <path d={lowerPath} stroke={`url(#${botGradId})`} strokeWidth="1.2" strokeOpacity="0.64" strokeLinecap="round" />

      {/* Live flowing electric current streams */}
      <path
        d={upperPath}
        stroke={`url(#${topGradId})`}
        strokeWidth="1.65"
        strokeLinecap="round"
        className="orch-elec-stream"
      />
      <path
        d={lowerPath}
        stroke={`url(#${botGradId})`}
        strokeWidth="1.65"
        strokeLinecap="round"
        className="orch-elec-stream orch-elec-stream-alt"
      />

      {/* Synaptic emitter & splitter nodes */}
      <circle cx="2" cy="39" r="2.8" fill="var(--brand)" filter={`url(#${glowId})`} className="orch-spark-node" />
      <circle cx="14" cy="39" r="1.9" fill="var(--cyber-text)" opacity="0.92" />
      <circle cx="48" cy="17" r="2.1" fill={topColor} opacity="0.92" />
      <circle cx="48" cy="61" r="2.1" fill={botColor} opacity="0.92" />

      {/* Outbound photonic intelligence packets (Lead -> Executors, opacity gated so nothing parks at 0,0) */}
      <circle r="2.5" fill="#ffffff" opacity="0" filter={`url(#${glowId})`} className="orch-photon-packet">
        <animateMotion dur="1.75s" repeatCount="indefinite" path={upperPath} />
        <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.1;0.88;1" dur="1.75s" repeatCount="indefinite" />
      </circle>
      <circle r="2.5" fill="#ffffff" opacity="0" filter={`url(#${glowId})`} className="orch-photon-packet">
        <animateMotion dur="2.15s" begin="0.58s" repeatCount="indefinite" path={lowerPath} />
        <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.1;0.88;1" dur="2.15s" begin="0.58s" repeatCount="indefinite" />
      </circle>
      {hasCol2 ? (
        <circle r="2.1" fill="var(--cyber-text)" opacity="0" filter={`url(#${glowId})`} className="orch-photon-packet">
          <animateMotion dur="1.55s" begin="0.28s" repeatCount="indefinite" path={centerTrunk} />
          <animate attributeName="opacity" values="0;0.95;0.95;0" keyTimes="0;0.12;0.88;1" dur="1.55s" begin="0.28s" repeatCount="indefinite" />
        </circle>
      ) : null}

      {/* Subtle return synthesis feedback sparks (Executors -> Lead) */}
      <circle r="1.5" fill="var(--brand-text)" opacity="0" className="orch-photon-packet">
        <animateMotion dur="2.9s" begin="1.1s" repeatCount="indefinite" keyPoints="1;0" keyTimes="0;1" path={upperPath} />
        <animate attributeName="opacity" values="0;0.85;0.85;0" keyTimes="0;0.12;0.88;1" dur="2.9s" begin="1.1s" repeatCount="indefinite" />
      </circle>
      <circle r="1.5" fill="var(--cyber-text)" opacity="0" className="orch-photon-packet">
        <animateMotion dur="3.3s" begin="1.8s" repeatCount="indefinite" keyPoints="1;0" keyTimes="0;1" path={lowerPath} />
        <animate attributeName="opacity" values="0;0.85;0.85;0" keyTimes="0;0.12;0.88;1" dur="3.3s" begin="1.8s" repeatCount="indefinite" />
      </circle>
    </svg>
  );
}

/**
 * Secondary electric splitter feeding column-2 specialist nodes from the center horizontal backbone,
 * ensuring every parallel executor visibly receives living light & electricity from the Lead core.
 */
function SecondaryColumnBus({
  twoRow,
  topTone,
  bottomTone,
  hasBottomExec,
}: {
  twoRow: boolean;
  topTone: ModeTone;
  bottomTone: ModeTone | null;
  hasBottomExec: boolean;
}) {
  const rawUid = useId();
  const uid = rawUid.replace(/[^a-zA-Z0-9_-]/g, "") || "sbus";
  const topGradId = `orch-sbus-t-${uid}`;
  const botGradId = `orch-sbus-b-${uid}`;
  const glowId = `orch-sbus-g-${uid}`;
  const topColor = modeStrokeVar(topTone);
  const botColor = bottomTone ? modeStrokeVar(bottomTone) : "var(--border-strong)";

  if (!twoRow) {
    const p = "M 0 17 L 24 17";
    return (
      <svg viewBox="0 0 24 34" fill="none" aria-hidden="true" className="hidden h-[34px] w-[24px] shrink-0 overflow-visible sm:block">
        <defs>
          <linearGradient id={topGradId} x1="0" y1="17" x2="24" y2="17" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--cyber)" />
            <stop offset="100%" stopColor={topColor} />
          </linearGradient>
        </defs>
        <path d={p} stroke={`url(#${topGradId})`} strokeWidth="3.5" strokeOpacity="0.15" />
        <path d={p} stroke={`url(#${topGradId})`} strokeWidth="1.2" strokeOpacity="0.65" />
        <path d={p} stroke={`url(#${topGradId})`} strokeWidth="1.5" className="orch-elec-stream" />
        <circle r="2" fill="#ffffff" opacity="0" className="orch-photon-packet">
          <animateMotion dur="1.45s" begin="0.35s" repeatCount="indefinite" path={p} />
          <animate attributeName="opacity" values="0;0.95;0.95;0" keyTimes="0;0.15;0.85;1" dur="1.45s" begin="0.35s" repeatCount="indefinite" />
        </circle>
      </svg>
    );
  }

  const upperBranch = "M 0 39 C 11 39, 11 17, 26 17";
  const lowerBranch = "M 0 39 C 11 39, 11 61, 26 61";

  return (
    <svg
      viewBox="0 0 26 78"
      fill="none"
      aria-hidden="true"
      className="hidden h-[78px] w-[26px] shrink-0 overflow-visible sm:block"
    >
      <defs>
        <linearGradient id={topGradId} x1="0" y1="39" x2="26" y2="17" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--cyber)" />
          <stop offset="100%" stopColor={topColor} />
        </linearGradient>
        <linearGradient id={botGradId} x1="0" y1="39" x2="26" y2="61" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--cyber)" />
          <stop offset="100%" stopColor={botColor} />
        </linearGradient>
        <filter id={glowId} x="-50%" y="-40%" width="200%" height="180%">
          <feGaussianBlur stdDeviation="1.8" result="b" />
          <feMerge>
            <feMergeNode in="b" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>

      <path d={upperBranch} stroke={`url(#${topGradId})`} strokeWidth="3.8" strokeOpacity="0.16" strokeLinecap="round" />
      <path d={upperBranch} stroke={`url(#${topGradId})`} strokeWidth="1.2" strokeOpacity="0.68" strokeLinecap="round" />
      <path d={upperBranch} stroke={`url(#${topGradId})`} strokeWidth="1.6" strokeLinecap="round" className="orch-elec-stream orch-elec-stream-alt" />
      <circle cx="0" cy="39" r="1.7" fill="var(--cyber-text)" opacity="0.85" />
      <circle cx="25" cy="17" r="2" fill={topColor} opacity="0.92" />
      <circle r="2.2" fill="#ffffff" opacity="0" filter={`url(#${glowId})`} className="orch-photon-packet">
        <animateMotion dur="1.7s" begin="0.45s" repeatCount="indefinite" path={upperBranch} />
        <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.14;0.86;1" dur="1.7s" begin="0.45s" repeatCount="indefinite" />
      </circle>

      {hasBottomExec ? (
        <>
          <path d={lowerBranch} stroke={`url(#${botGradId})`} strokeWidth="3.8" strokeOpacity="0.16" strokeLinecap="round" />
          <path d={lowerBranch} stroke={`url(#${botGradId})`} strokeWidth="1.2" strokeOpacity="0.68" strokeLinecap="round" />
          <path d={lowerBranch} stroke={`url(#${botGradId})`} strokeWidth="1.6" strokeLinecap="round" className="orch-elec-stream" />
          <circle cx="25" cy="61" r="2" fill={botColor} opacity="0.92" />
          <circle r="2.2" fill="#ffffff" opacity="0" filter={`url(#${glowId})`} className="orch-photon-packet">
            <animateMotion dur="2.05s" begin="0.9s" repeatCount="indefinite" path={lowerBranch} />
            <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.14;0.86;1" dur="2.05s" begin="0.9s" repeatCount="indefinite" />
          </circle>
        </>
      ) : (
        <path
          d={lowerBranch}
          stroke="var(--border-strong)"
          strokeWidth="1.1"
          strokeOpacity="0.55"
          strokeDasharray="2.5 3.5"
          strokeLinecap="round"
        />
      )}
    </svg>
  );
}

/**
 * Living Neural Circuit Flow strip mounted inside the Composer when Orchestrator Mode is armed.
 * Visualizes Lead -> Parallel Executors with animated electric & photonic conduits so the
 * architecture reads at a glance while keeping the prompt well below unmistakable and spacious.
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

  const executorItems = visibleExecutors.map((ex, idx) => {
    const compiled = blueprint?.executors[idx] ?? null;
    const entry = catalogByKey.get(selectionRefKey(ex)) ?? null;
    const label = compiled?.displayLabel ?? entry?.displayLabel ?? ex.modelId;
    const modeTag = compiled?.executionMode ?? ex.executionMode ?? entry?.profile.defaultExecutionMode ?? "read-only";
    const shortMode =
      modeTag === "workspace-write" ? "Write" : modeTag === "pure-inference" ? "Pure" : modeTag === "visual" ? "Visual" : "Read";
    const tone = modeToneFor(modeTag);
    return {
      key: `${selectionRefKey(ex)}:${idx}`,
      idx,
      label,
      shortMode,
      tone,
      title: compiled ? `${compiled.callsign} · ${compiled.role} (${compiled.accountLabel})` : label,
    };
  });

  const twoRow = executorItems.length >= 3;
  const topTone: ModeTone = executorItems[0]?.tone ?? "read";
  const bottomTone: ModeTone = executorItems[2]?.tone ?? executorItems[1]?.tone ?? "pure";
  const crossVerified = Boolean(blueprint?.capabilities.hasCrossFamilyVerification);
  const showInlineAddInGrid = hiddenExecutorCount === 0 && executorItems.length < 4;

  return (
    <div
      className="orchestrator-bar flex flex-col gap-2 border-b border-line/70 px-4 pt-2.5 pb-3"
      data-orchestrator-bar
    >
      {/* Top command row: ultra-clean telemetry left, quiet actions right */}
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
          <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[10px] font-semibold tracking-[0.12em] text-brand-text uppercase">
            <span className="orchestrator-pulse-dot size-1.5 rounded-full bg-brand" aria-hidden="true" />
            Orchestrator
          </span>

          {blueprint ? (
            <button
              type="button"
              onClick={() => controller.setOrchestratorStudioOpen(true)}
              className="inline-flex h-[22px] min-w-0 items-center gap-1.5 rounded-full border border-cyber-line/45 bg-cyber-soft/55 px-2 font-mono text-[10.5px] font-medium text-fg/90 transition-colors hover:border-cyber/80 hover:bg-cyber-soft/85"
              title={`${blueprint.topologyName} (${strategyLabel} · ${draft.verificationPolicy}) — ${blueprint.topologySummary}`}
            >
              <TreeStructureIcon size={11} className="shrink-0 text-cyber-text" />
              <span className="truncate">{blueprint.topologyName}</span>
              {blueprint.synergies.length > 0 ? (
                <span className="shrink-0 rounded-full bg-brand-soft/90 px-1.5 py-px text-[9.5px] font-semibold text-brand-text tabular-nums">
                  {blueprint.synergies.length} synergy
                </span>
              ) : null}
            </button>
          ) : catalogLoading ? (
            <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-subtle">
              <Spinner size={11} /> Scanning models…
            </span>
          ) : null}

          {crossVerified && blueprint ? (
            <span
              className="hidden shrink-0 items-center gap-1 font-mono text-[10px] text-ok-text/90 lg:inline-flex"
              title="Distinct model families independently cross-verify results"
            >
              <ShieldCheckIcon size={11} />
              <span>{blueprint.distinctFamilyCount} families · cross-verified</span>
            </span>
          ) : null}

          {hiddenExecutorCount > 0 ? (
            <button
              type="button"
              onClick={() => controller.setOrchestratorStudioOpen(true)}
              className="inline-flex h-[22px] shrink-0 items-center rounded-full border border-cyber-line/55 bg-cyber-soft/65 px-2 font-mono text-[10px] font-medium text-cyber-text transition-colors hover:border-cyber"
              title="View and manage all executors in Orchestrator Studio"
            >
              +{hiddenExecutorCount} more
            </button>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {presets.length > 0 ? (
            <Menu>
              <MenuTrigger asChild>
                <button
                  type="button"
                  className="inline-flex h-[26px] items-center gap-1 rounded-lg border border-transparent px-2 text-[11.5px] font-medium text-muted transition-colors hover:border-line/75 hover:bg-hover hover:text-fg"
                >
                  <LightningIcon size={11} className="text-brand-text" />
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
            className="inline-flex h-[26px] items-center gap-1.5 rounded-lg border border-brand-line/45 bg-brand-soft/55 px-2.5 text-[11.5px] font-medium text-brand-text transition-colors hover:border-brand-line hover:bg-brand-soft"
          >
            <SlidersIcon size={11} />
            <span className="hidden sm:inline">Configure Ensemble</span>
            <span className="sm:hidden">Studio</span>
          </button>

          <Tip label="Exit Orchestrator Mode">
            <button
              type="button"
              aria-label="Exit Orchestrator Mode"
              onClick={() => controller.setOrchestratorMode(false)}
              className="inline-flex size-[26px] items-center justify-center rounded-lg text-subtle transition-colors hover:bg-hover hover:text-fg"
            >
              <XIcon size={12} />
            </button>
          </Tip>
        </div>
      </div>

      {/* Neural Emergence Flow Stage: Lead Nucleus ===[animated light & electric conduits]===> Parallel Executors */}
      <div className="orch-flow-stage flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-0">
        {/* Left: Lead Coordinator Nucleus */}
        <button
          type="button"
          onClick={() => controller.setOrchestratorStudioOpen(true)}
          className={cn(
            "orch-flow-lead group relative flex shrink-0 items-center gap-2 rounded-xl border border-brand-line/60 bg-raised/90 px-2.5 text-left transition-[border-color,box-shadow] duration-200 hover:border-brand",
            twoRow ? "py-2 sm:w-[186px]" : "h-[34px] sm:max-w-[216px]",
          )}
          title="Click to change Orchestrator Lead model"
        >
          <span className="orch-nucleus-icon relative inline-flex size-6 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand-text">
            <BrainIcon size={13} />
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="flex items-center gap-1.5">
              <span className="font-mono text-[9px] font-semibold tracking-[0.11em] text-brand-text uppercase">Lead</span>
              {leadProvider ? (
                <span className="truncate font-mono text-[9.5px] text-subtle">{leadProvider}</span>
              ) : null}
            </span>
            <span className="truncate text-xs leading-tight font-semibold text-fg">{leadLabel}</span>
          </span>
        </button>

        {/* Center: Live Electric & Photonic Branching Synapse Bus */}
        <OrchestratorNeuralBus
          twoRow={twoRow}
          hasCol2={executorItems.length >= 2}
          topTone={topTone}
          bottomTone={bottomTone}
          crossVerified={crossVerified}
          empty={executorItems.length === 0}
        />

        {/* Right: Symmetrical Parallel Specialist Executor Nodes with Live Horizontal Backbone */}
        {executorItems.length === 0 ? (
          <button
            type="button"
            onClick={() => controller.setOrchestratorStudioOpen(true)}
            className="inline-flex h-[34px] items-center gap-1.5 rounded-xl border border-dashed border-line-strong/80 bg-raised/40 px-3 text-xs text-muted transition-colors hover:border-cyber hover:text-fg"
          >
            <PlusIcon size={12} />
            <span>Add Executor models…</span>
          </button>
        ) : executorItems.length === 1 ? (
          <div className="orch-flow-execs grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-center gap-1.5">
            {executorItems.map((ex) => (
              <span
                key={ex.key}
                data-mode-tone={ex.tone}
                className="orch-exec-node group relative inline-flex h-[34px] min-w-0 items-center gap-1.5 rounded-xl border border-line/75 bg-raised/80 pr-1.5 pl-2.5 text-xs transition-[border-color,background-color,box-shadow] duration-150"
                title={ex.title}
              >
                <span className="orch-exec-port shrink-0" aria-hidden="true" />
                <CpuIcon size={11} className="orch-exec-icon shrink-0" />
                <span className="min-w-0 flex-1 truncate font-medium text-fg/95">{ex.label}</span>
                <span className="orch-mode-pill shrink-0 rounded-md px-1.5 py-px font-mono text-[9.5px] font-medium">
                  {ex.shortMode}
                </span>
                <button
                  type="button"
                  aria-label={`Remove ${ex.label}`}
                  onClick={() => controller.removeOrchestratorExecutor(ex.idx)}
                  className="inline-flex size-5 shrink-0 items-center justify-center rounded-md text-subtle/80 transition-colors hover:bg-hover hover:text-fg"
                >
                  <XIcon size={10} />
                </button>
              </span>
            ))}
            <button
              type="button"
              onClick={() => controller.setOrchestratorStudioOpen(true)}
              className="inline-flex h-[34px] items-center justify-center gap-1.5 rounded-xl border border-dashed border-line-strong/65 bg-transparent px-2.5 text-xs text-subtle transition-colors hover:border-cyber/70 hover:bg-hover/70 hover:text-fg"
              title="Add another Executor model"
            >
              <PlusIcon size={11} />
              <span>Add</span>
            </button>
          </div>
        ) : executorItems.length === 2 ? (
          <div className="orch-flow-execs flex min-w-0 flex-1 flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-0">
            {[executorItems[0]!, executorItems[1]!].map((ex, colIdx) => (
              <div key={ex.key} className="flex min-w-0 flex-1 items-center">
                {colIdx === 1 ? (
                  <SecondaryColumnBus twoRow={false} topTone={ex.tone} bottomTone={null} hasBottomExec={false} />
                ) : null}
                <span
                  data-mode-tone={ex.tone}
                  className="orch-exec-node group relative inline-flex h-[34px] min-w-0 flex-1 items-center gap-1.5 rounded-xl border border-line/75 bg-raised/80 pr-1.5 pl-2.5 text-xs transition-[border-color,background-color,box-shadow] duration-150"
                  title={ex.title}
                >
                  <span className="orch-exec-port shrink-0" aria-hidden="true" />
                  <CpuIcon size={11} className="orch-exec-icon shrink-0" />
                  <span className="min-w-0 flex-1 truncate font-medium text-fg/95">{ex.label}</span>
                  <span className="orch-mode-pill shrink-0 rounded-md px-1.5 py-px font-mono text-[9.5px] font-medium">
                    {ex.shortMode}
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove ${ex.label}`}
                    onClick={() => controller.removeOrchestratorExecutor(ex.idx)}
                    className="inline-flex size-5 shrink-0 items-center justify-center rounded-md text-subtle/80 transition-colors hover:bg-hover hover:text-fg"
                  >
                    <XIcon size={10} />
                  </button>
                </span>
              </div>
            ))}
            <button
              type="button"
              onClick={() => controller.setOrchestratorStudioOpen(true)}
              className="inline-flex h-[34px] shrink-0 items-center justify-center gap-1 rounded-xl border border-dashed border-line-strong/65 bg-transparent px-2.5 text-xs text-subtle transition-colors hover:border-cyber/70 hover:bg-hover/70 hover:text-fg sm:ml-1.5"
              title="Add another Executor model"
            >
              <PlusIcon size={11} />
              <span className="sm:hidden">Add</span>
            </button>
          </div>
        ) : (
          /* 3–4 executors: Left Column (Row 1 + Center Electric Trunk + Row 2) ===> Secondary Splitter ===> Right Column */
          <div className="orch-flow-execs flex min-w-0 flex-1 flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-0">
            {/* Column 1 with luminous horizontal electric trunk running cleanly between Row 1 & Row 2 */}
            <div className="relative flex min-w-0 flex-1 flex-col gap-[10px]">
              <span className="orch-center-backbone hidden sm:block" aria-hidden="true" />
              {[executorItems[0]!, executorItems[2]!].map((ex) => (
                <span
                  key={ex.key}
                  data-mode-tone={ex.tone}
                  className="orch-exec-node group relative inline-flex h-[34px] min-w-0 items-center gap-1.5 rounded-xl border border-line/75 bg-raised/80 pr-1.5 pl-2.5 text-xs transition-[border-color,background-color,box-shadow] duration-150"
                  title={ex.title}
                >
                  <span className="orch-exec-port shrink-0" aria-hidden="true" />
                  <CpuIcon size={11} className="orch-exec-icon shrink-0" />
                  <span className="min-w-0 flex-1 truncate font-medium text-fg/95">{ex.label}</span>
                  <span className="orch-mode-pill shrink-0 rounded-md px-1.5 py-px font-mono text-[9.5px] font-medium">
                    {ex.shortMode}
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove ${ex.label}`}
                    onClick={() => controller.removeOrchestratorExecutor(ex.idx)}
                    className="inline-flex size-5 shrink-0 items-center justify-center rounded-md text-subtle/80 transition-colors hover:bg-hover hover:text-fg"
                  >
                    <XIcon size={10} />
                  </button>
                </span>
              ))}
            </div>

            {/* Secondary Electric Splitter fanning from Center Backbone into Column 2 */}
            <SecondaryColumnBus
              twoRow
              topTone={executorItems[1]!.tone}
              bottomTone={executorItems[3]?.tone ?? null}
              hasBottomExec={Boolean(executorItems[3])}
            />

            {/* Column 2 */}
            <div className="flex min-w-0 flex-1 flex-col gap-[10px]">
              {(() => {
                const topRight = executorItems[1]!;
                return (
                  <span
                    key={topRight.key}
                    data-mode-tone={topRight.tone}
                    className="orch-exec-node group relative inline-flex h-[34px] min-w-0 items-center gap-1.5 rounded-xl border border-line/75 bg-raised/80 pr-1.5 pl-2.5 text-xs transition-[border-color,background-color,box-shadow] duration-150"
                    title={topRight.title}
                  >
                    <span className="orch-exec-port shrink-0" aria-hidden="true" />
                    <CpuIcon size={11} className="orch-exec-icon shrink-0" />
                    <span className="min-w-0 flex-1 truncate font-medium text-fg/95">{topRight.label}</span>
                    <span className="orch-mode-pill shrink-0 rounded-md px-1.5 py-px font-mono text-[9.5px] font-medium">
                      {topRight.shortMode}
                    </span>
                    <button
                      type="button"
                      aria-label={`Remove ${topRight.label}`}
                      onClick={() => controller.removeOrchestratorExecutor(topRight.idx)}
                      className="inline-flex size-5 shrink-0 items-center justify-center rounded-md text-subtle/80 transition-colors hover:bg-hover hover:text-fg"
                    >
                      <XIcon size={10} />
                    </button>
                  </span>
                );
              })()}

              {executorItems[3] ? (
                (() => {
                  const botRight = executorItems[3]!;
                  return (
                    <span
                      key={botRight.key}
                      data-mode-tone={botRight.tone}
                      className="orch-exec-node group relative inline-flex h-[34px] min-w-0 items-center gap-1.5 rounded-xl border border-line/75 bg-raised/80 pr-1.5 pl-2.5 text-xs transition-[border-color,background-color,box-shadow] duration-150"
                      title={botRight.title}
                    >
                      <span className="orch-exec-port shrink-0" aria-hidden="true" />
                      <CpuIcon size={11} className="orch-exec-icon shrink-0" />
                      <span className="min-w-0 flex-1 truncate font-medium text-fg/95">{botRight.label}</span>
                      <span className="orch-mode-pill shrink-0 rounded-md px-1.5 py-px font-mono text-[9.5px] font-medium">
                        {botRight.shortMode}
                      </span>
                      <button
                        type="button"
                        aria-label={`Remove ${botRight.label}`}
                        onClick={() => controller.removeOrchestratorExecutor(botRight.idx)}
                        className="inline-flex size-5 shrink-0 items-center justify-center rounded-md text-subtle/80 transition-colors hover:bg-hover hover:text-fg"
                      >
                        <XIcon size={10} />
                      </button>
                    </span>
                  );
                })()
              ) : hiddenExecutorCount > 0 ? (
                <button
                  type="button"
                  onClick={() => controller.setOrchestratorStudioOpen(true)}
                  className="inline-flex h-[34px] items-center justify-center gap-1.5 rounded-xl border border-cyber-line/55 bg-cyber-soft/55 px-2.5 font-mono text-[11px] font-medium text-cyber-text transition-colors hover:border-cyber hover:bg-cyber-soft"
                  title="View and manage all executors in Orchestrator Studio"
                >
                  <span>+{hiddenExecutorCount} more</span>
                </button>
              ) : showInlineAddInGrid ? (
                <button
                  type="button"
                  onClick={() => controller.setOrchestratorStudioOpen(true)}
                  className="inline-flex h-[34px] items-center justify-center gap-1.5 rounded-xl border border-dashed border-line-strong/65 bg-transparent px-2.5 text-xs text-subtle transition-colors hover:border-cyber/70 hover:bg-hover/70 hover:text-fg"
                  title="Add another Executor model"
                >
                  <PlusIcon size={11} />
                  <span>Add</span>
                </button>
              ) : null}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
