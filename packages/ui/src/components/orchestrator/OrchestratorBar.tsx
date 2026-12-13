import { useId, useMemo } from "react";
import { useApp, useController } from "../../app/context.js";
import {
  ORCHESTRATOR_MAX_EXECUTORS,
  ORCHESTRATOR_STRATEGIES,
  nextExecutorExecutionMode,
  resolveOrchestratorEnsemble,
  resolveOrchestratorHasWorkspace,
  shortExecutionModeLabel,
  type ResolvedEnsembleExecutor,
} from "../../model/orchestrator.js";
import { providerBadgeName } from "../../model/models.js";
import type { OrchestratorExecutorMode } from "../../types.js";
import {
  ArrowsClockwiseIcon,
  BrainIcon,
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

function modeToneFor(mode: OrchestratorExecutorMode): ModeTone {
  if (mode === "workspace-write") return "write";
  if (mode === "pure-inference") return "pure";
  if (mode === "visual") return "visual";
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
 * Precision multi-branch SVG Synaptic-Transistor Conduit Bus supporting both fan-out
 * (Lead Core -> 1..4 parallel ensemble rows) and convergence (1..4 parallel ensemble rows -> Emergence Synthesis).
 *
 * Geometry is locked to exact pixel row centers so every axon curve originates at a docked emitter pin,
 * passes through a central micro-transistor gate diamond, and terminates flush into a receptor pin
 * with zero crossing wires and zero CSS seams. Visibility is controlled solely by `className` so
 * fan-out and convergence buses can never disagree with their adjacent nuclei.
 */
function SynapseStageBus({
  direction,
  rowCenters,
  rowTones,
  totalHeight,
  empty = false,
  className = "hidden @min-[600px]:block",
}: {
  direction: "fanout" | "converge";
  rowCenters: readonly number[];
  rowTones: readonly ModeTone[];
  totalHeight: number;
  empty?: boolean;
  className?: string;
}) {
  const rawUid = useId();
  const uid = rawUid.replace(/[^a-zA-Z0-9_-]/g, "") || "sbus";
  const glowId = `orch-sb-g-${uid}`;
  const width = 28;

  if (empty) {
    const emptyMid = totalHeight / 2;
    return (
      <svg
        viewBox={`0 0 ${width} ${totalHeight}`}
        fill="none"
        aria-hidden="true"
        style={{ height: `${totalHeight}px` }}
        className={cn(
          "orch-flow-bus orch-synapse-bus w-[28px] shrink-0 overflow-visible",
          className,
        )}
      >
        <path
          d={`M 0 ${emptyMid} L ${width} ${emptyMid}`}
          stroke="var(--border-strong)"
          strokeWidth="1.25"
          strokeDasharray="3 4"
          strokeLinecap="round"
        />
        <rect
          x={width / 2 - 2.3}
          y={emptyMid - 2.3}
          width="4.6"
          height="4.6"
          rx="1"
          transform={`rotate(45 ${width / 2} ${emptyMid})`}
          fill="var(--bg-raised)"
          stroke="var(--border-strong)"
          strokeWidth="1.1"
        />
      </svg>
    );
  }

  const isFanout = direction === "fanout";
  const midY = totalHeight / 2;
  const trunkX = isFanout ? 0 : width;
  const branchX = isFanout ? width : 0;
  const gateX = isFanout ? 9 : width - 9;
  const ctrlX = isFanout ? 18 : width - 18;

  return (
    <svg
      viewBox={`0 0 ${width} ${totalHeight}`}
      fill="none"
      aria-hidden="true"
      data-bus-direction={direction}
      style={{ height: `${totalHeight}px` }}
      className={cn(
        "orch-flow-bus orch-synapse-bus w-[28px] shrink-0 overflow-visible",
        className,
      )}
    >
      <defs>
        {rowCenters.map((y, idx) => {
          const toneColor = modeStrokeVar(rowTones[idx] ?? "read");
          return (
            <linearGradient
              key={`grad-${idx}`}
              id={`orch-sb-${uid}-${idx}`}
              x1={0}
              y1={isFanout ? midY : y}
              x2={width}
              y2={isFanout ? y : midY}
              gradientUnits="userSpaceOnUse"
            >
              {isFanout ? (
                <>
                  <stop offset="0%" stopColor="var(--brand)" />
                  <stop offset="52%" stopColor="var(--cyber)" />
                  <stop offset="100%" stopColor={toneColor} />
                </>
              ) : (
                <>
                  <stop offset="0%" stopColor={toneColor} />
                  <stop offset="52%" stopColor="var(--cyber)" />
                  <stop offset="100%" stopColor="var(--ok)" />
                </>
              )}
            </linearGradient>
          );
        })}
        <filter id={glowId} x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="1.7" result="b" />
          <feMerge>
            <feMergeNode in="b" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>

      {rowCenters.map((y, idx) => {
        const toneColor = modeStrokeVar(rowTones[idx] ?? "read");
        const gradUrl = `url(#orch-sb-${uid}-${idx})`;
        // Always trace left-to-right so action-potential photons flow Lead -> Specialists -> Synthesis
        const pathD = isFanout
          ? `M ${trunkX} ${midY} L ${gateX} ${midY} C ${ctrlX} ${midY}, ${ctrlX} ${y}, ${branchX} ${y}`
          : `M ${branchX} ${y} C ${ctrlX} ${y}, ${ctrlX} ${midY}, ${gateX} ${midY} L ${trunkX} ${midY}`;
        const dur = `${(1.62 + idx * 0.19).toFixed(2)}s`;
        const begin = `${((isFanout ? 0 : 0.42) + idx * 0.24).toFixed(2)}s`;
        const echoDur = `${(2.85 + idx * 0.22).toFixed(2)}s`;
        const echoBegin = `${(0.85 + idx * 0.28).toFixed(2)}s`;

        return (
          <g key={`row-${idx}`}>
            {/* Optical bloom under-trace */}
            <path d={pathD} stroke={gradUrl} strokeWidth="4.2" strokeOpacity="0.15" strokeLinecap="round" />
            {/* Conductive axon substrate */}
            <path d={pathD} stroke={gradUrl} strokeWidth="1.2" strokeOpacity="0.68" strokeLinecap="round" />
            {/* Live flowing synaptic current stream */}
            <path
              d={pathD}
              stroke={gradUrl}
              strokeWidth="1.6"
              strokeLinecap="round"
              className={cn("orch-elec-stream", idx % 2 === 1 && "orch-elec-stream-alt")}
            />
            {/* Forward action-potential photon (Lead -> Specialists -> Synthesis) */}
            <circle
              r="2.1"
              fill="var(--photon-core)"
              stroke={isFanout ? "var(--cyber)" : "var(--ok)"}
              strokeWidth="0.75"
              opacity="0"
              filter={`url(#${glowId})`}
              className="orch-photon-packet"
            >
              <animateMotion dur={dur} begin={begin} repeatCount="indefinite" path={pathD} />
              <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.12;0.86;1" dur={dur} begin={begin} repeatCount="indefinite" />
            </circle>
            {/* Subtle return resonance spark on fan-out side */}
            {isFanout ? (
              <circle r="1.25" fill={toneColor} opacity="0" className="orch-photon-packet">
                <animateMotion
                  dur={echoDur}
                  begin={echoBegin}
                  repeatCount="indefinite"
                  calcMode="linear"
                  keyPoints="1;0"
                  keyTimes="0;1"
                  path={pathD}
                />
                <animate attributeName="opacity" values="0;0.8;0.8;0" keyTimes="0;0.14;0.86;1" dur={echoDur} begin={echoBegin} repeatCount="indefinite" />
              </circle>
            ) : null}
          </g>
        );
      })}

      {/* Central micro-transistor switching gate diamond */}
      <rect
        x={gateX - 2.5}
        y={midY - 2.5}
        width="5"
        height="5"
        rx="1"
        transform={`rotate(45 ${gateX} ${midY})`}
        fill="var(--bg-raised)"
        stroke={isFanout ? "var(--cyber)" : "var(--ok)"}
        strokeWidth="1.15"
        className="orch-transistor-via"
      />
      <circle
        cx={gateX}
        cy={midY}
        r="1.15"
        fill={isFanout ? "var(--orbit-crest)" : "var(--ok)"}
        filter={`url(#${glowId})`}
        className="orch-spark-node"
      />
    </svg>
  );
}

/**
 * Compact vertical synaptic-transistor cascade bus shown below 600px (e.g. split-pane desktop
 * with Run Monitor open, or narrow viewports), supporting both Lead -> Specialists fan-out
 * and Specialists -> Emergence Synthesis convergence with zero squishing.
 */
function VerticalSynapticBus({
  direction = "fanout",
  leftTone,
  rightTone,
  hasTwoCols,
  className,
}: {
  direction?: "fanout" | "converge";
  leftTone: ModeTone;
  rightTone: ModeTone | null;
  hasTwoCols: boolean;
  className?: string;
}) {
  const rawUid = useId();
  const uid = rawUid.replace(/[^a-zA-Z0-9_-]/g, "") || "vbus";
  const gradId = `orch-vbus-g-${uid}`;
  const isFanout = direction === "fanout";
  const leftPath = isFanout
    ? hasTwoCols
      ? "M 140 2 L 140 10 C 140 16, 70 14, 70 24"
      : "M 140 2 L 140 24"
    : hasTwoCols
      ? "M 70 2 C 70 12, 140 10, 140 16 L 140 24"
      : "M 140 2 L 140 24";
  const rightPath = isFanout
    ? "M 140 2 L 140 10 C 140 16, 210 14, 210 24"
    : "M 210 2 C 210 12, 140 10, 140 16 L 140 24";
  const gateY = isFanout ? 10 : 16;

  return (
    <svg
      viewBox="0 0 280 26"
      preserveAspectRatio="none"
      fill="none"
      aria-hidden="true"
      data-vertical-direction={direction}
      data-vertical-cols={hasTwoCols ? "2" : "1"}
      className={cn("orch-flow-bus-vertical h-[20px] w-full overflow-visible", className ?? "block @min-[600px]:hidden")}
    >
      <defs>
        <linearGradient id={gradId} x1="140" y1="2" x2="140" y2="24" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={isFanout ? "var(--brand)" : "var(--cyber)"} />
          <stop offset="100%" stopColor={isFanout ? "var(--cyber)" : "var(--ok)"} />
        </linearGradient>
      </defs>
      <path d={leftPath} stroke={`url(#${gradId})`} strokeWidth="3.8" strokeOpacity="0.16" strokeLinecap="round" />
      <path d={leftPath} stroke={isFanout ? modeStrokeVar(leftTone) : "var(--ok)"} strokeWidth="1.2" strokeOpacity="0.52" strokeLinecap="round" />
      <path d={leftPath} stroke={isFanout ? modeStrokeVar(leftTone) : "var(--ok)"} strokeWidth="1.45" strokeLinecap="round" className="orch-elec-stream" />
      <circle r="2" fill="var(--photon-core)" stroke={isFanout ? "var(--cyber)" : "var(--ok)"} strokeWidth="0.7" opacity="0" className="orch-photon-packet">
        <animateMotion dur="1.55s" repeatCount="indefinite" path={leftPath} />
        <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.14;0.86;1" dur="1.55s" repeatCount="indefinite" />
      </circle>
      <circle cx={hasTwoCols ? 70 : 140} cy={isFanout ? 24 : 2} r="2" fill={modeStrokeVar(leftTone)} />
      {hasTwoCols && rightTone ? (
        <>
          <path d={rightPath} stroke={`url(#${gradId})`} strokeWidth="3.8" strokeOpacity="0.16" strokeLinecap="round" />
          <path d={rightPath} stroke={isFanout ? modeStrokeVar(rightTone) : "var(--ok)"} strokeWidth="1.2" strokeOpacity="0.52" strokeLinecap="round" />
          <path d={rightPath} stroke={isFanout ? modeStrokeVar(rightTone) : "var(--ok)"} strokeWidth="1.45" strokeLinecap="round" className="orch-elec-stream orch-elec-stream-alt" />
          <circle r="2" fill="var(--photon-core)" stroke={isFanout ? "var(--cyber)" : "var(--ok)"} strokeWidth="0.7" opacity="0" className="orch-photon-packet">
            <animateMotion dur="1.78s" begin="0.45s" repeatCount="indefinite" path={rightPath} />
            <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.14;0.86;1" dur="1.78s" begin="0.45s" repeatCount="indefinite" />
          </circle>
          <circle cx="210" cy={isFanout ? 24 : 2} r="2" fill={modeStrokeVar(rightTone)} />
        </>
      ) : null}
      <rect
        x="137.5"
        y={gateY - 2.5}
        width="5"
        height="5"
        rx="1"
        transform={`rotate(45 140 ${gateY})`}
        fill="var(--bg-raised)"
        stroke={isFanout ? "var(--cyber)" : "var(--ok)"}
        strokeWidth="1.1"
        className="orch-transistor-via"
      />
      <circle cx="140" cy={isFanout ? 2 : 24} r="2.2" fill={isFanout ? "var(--brand)" : "var(--ok)"} className="orch-spark-node" />
    </svg>
  );
}

/**
 * Two-line Specialist Node matching Studio NeuralTopologyGraph and live OrchestratorRunRow 1-for-1:
 *   Row 1: [beacon dot] CALLSIGN ......... [Write|Read|Pure|Visual] [×]
 *   Row 2: full readable model displayLabel across the entire chip width
 */
function ExecutorChipNode({
  item,
  compact = false,
  showPorts = false,
  onCycleMode,
  onRemove,
  className,
}: {
  item: ResolvedEnsembleExecutor;
  compact?: boolean;
  showPorts?: boolean;
  onCycleMode: (item: ResolvedEnsembleExecutor) => void;
  onRemove: (idx: number) => void;
  className?: string;
}) {
  const tone = modeToneFor(item.executionMode);
  const shortMode = shortExecutionModeLabel(item.executionMode);
  const canCycle = item.supportsTools && !item.isVisual;
  const tooltip = `${item.callsign} · ${item.displayLabel} — ${item.role} (${item.accountLabel} · ${shortMode})`;

  return (
    <div
      data-mode-tone={tone}
      data-executor-key={item.agentKey}
      data-executor-callsign={item.callsign}
      className={cn(
        "orch-exec-node group relative flex min-w-0 flex-col justify-center gap-0.5 rounded-[10px] border border-line/75 bg-raised/92 px-2 transition-[border-color,background-color,box-shadow] duration-150",
        compact ? "h-[38px]" : "h-[40px] px-2.5",
        className,
      )}
      title={tooltip}
    >
      {showPorts ? (
        <>
          <span aria-hidden="true" className="orch-exec-port orch-port-left hidden @min-[600px]:block" />
          <span aria-hidden="true" className="orch-exec-port orch-port-right hidden @min-[600px]:block" />
        </>
      ) : null}
      <div className="flex min-w-0 items-center gap-1.5 leading-none">
        <span className="orch-exec-dot shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate font-mono text-[9.5px] font-semibold tracking-[0.02em] text-fg">
          {item.callsign}
        </span>
        {canCycle ? (
          <button
            type="button"
            onClick={() => onCycleMode(item)}
            title="Click to cycle execution mode (Write / Read / Pure)"
            className="orch-mode-pill shrink-0 rounded px-1.5 py-[1px] font-mono text-[8.5px] leading-tight font-semibold transition-opacity hover:opacity-85"
          >
            {shortMode}
          </button>
        ) : (
          <span className="orch-mode-pill shrink-0 rounded px-1.5 py-[1px] font-mono text-[8.5px] leading-tight font-semibold">
            {shortMode}
          </span>
        )}
        <button
          type="button"
          aria-label={`Remove ${item.displayLabel}`}
          onClick={() => onRemove(item.index)}
          className="inline-flex size-3.5 shrink-0 items-center justify-center rounded text-subtle/65 transition-colors hover:bg-hover hover:text-fg group-hover:text-subtle"
        >
          <XIcon size={9} />
        </button>
      </div>
      <div className="min-w-0 truncate pl-[11px] font-mono text-[9.5px] leading-tight text-subtle">
        {item.displayLabel}
      </div>
    </div>
  );
}

/**
 * Unified Left-to-Right Synaptic Emergence Flow strip mounted inside the Composer when
 * Orchestrator Mode is armed. Matches Orchestrator Studio and live OrchestratorRunRow 1-for-1:
 *   [LEAD CORE] ---> [ALL 1..8 SELECTED EXECUTORS in exact roster order] ---> [EMERGENCE Synthesis]
 * Sized to display the complete 3-stage flow inside Ancilla's real 712px Home / 728px ThreadView
 * composer widths and stacks cleanly with a full Lead -> Specialists -> Synthesis vertical cascade below 600px.
 */
export function OrchestratorBar() {
  const controller = useController();
  const catalog = useApp((s) => s.orchestratorCatalog);
  const catalogLoading = useApp((s) => s.orchestratorCatalogLoading);
  const draft = useApp((s) => s.orchestratorDraft);
  const blueprint = useApp((s) => s.orchestratorBlueprint);
  const blueprintLoading = useApp((s) => s.orchestratorBlueprintLoading);
  const hasWorkspace = useApp((s) => resolveOrchestratorHasWorkspace(s.route, s.sessions));

  const ensemble = useMemo(
    () => resolveOrchestratorEnsemble({ draft, blueprint, catalog, hasWorkspace }),
    [draft, blueprint, catalog, hasWorkspace],
  );

  const syncedBlueprint = ensemble.blueprintMatchesDraft ? blueprint : null;
  const leadLabel = ensemble.lead.displayLabel;
  const leadProvider = ensemble.lead.providerId ? providerBadgeName(ensemble.lead.providerId) : null;
  const strategyLabel = ORCHESTRATOR_STRATEGIES.find((st) => st.value === draft.strategy)?.short ?? "Adaptive";
  const presets = catalog?.presets ?? [];
  const executors = ensemble.executors;
  const count = executors.length;
  const canAddMore = count < ORCHESTRATOR_MAX_EXECUTORS;
  const crossVerified =
    syncedBlueprint
      ? Boolean(syncedBlueprint.capabilities.hasCrossFamilyVerification)
      : ensemble.distinctFamilyCount >= 2 && count >= 1;

  const removeExecutor = (idx: number) => controller.removeOrchestratorExecutor(idx);
  const openStudio = () => controller.setOrchestratorStudioOpen(true);
  const cycleMode = (item: ResolvedEnsembleExecutor) => {
    const nextMode = nextExecutorExecutionMode(item, draft.workspaceAccess, hasWorkspace);
    if (!nextMode) return;
    controller.updateOrchestratorExecutor(item.index, { executionMode: nextMode });
  };

  // Exact pixel-locked row geometry for the desktop left-to-right flow (matches @min-[600px] 2-col stage)
  const bankRows = count >= 3 ? Math.ceil(count / 2) : Math.max(1, count);
  const bankHeight = count <= 1 ? 40 : count === 2 ? 86 : 7 + bankRows * 43;
  const rowCenters: number[] =
    count <= 1
      ? [20]
      : count === 2
        ? [20, 66]
        : Array.from({ length: bankRows }, (_, r) => 25 + r * 43);
  const leftRowTones: ModeTone[] =
    count <= 2
      ? executors.map((ex) => modeToneFor(ex.executionMode))
      : Array.from({ length: bankRows }, (_, r) => modeToneFor((executors[r * 2] ?? executors[0]!).executionMode));
  const rightRowTones: ModeTone[] =
    count <= 2
      ? executors.map((ex) => modeToneFor(ex.executionMode))
      : Array.from({ length: bankRows }, (_, r) =>
          modeToneFor((executors[r * 2 + 1] ?? executors[r * 2] ?? executors[0]!).executionMode),
        );

  const leadNucleus = (
    <button
      type="button"
      onClick={openStudio}
      className={cn(
        "orch-flow-lead group relative flex shrink-0 items-center gap-2 rounded-xl border border-brand-line/65 bg-raised/95 px-2.5 text-left transition-[border-color,box-shadow] duration-200 hover:border-brand",
        count >= 2 ? "h-[46px] @min-[600px]:w-[126px] @min-[670px]:w-[136px]" : "h-[40px] @min-[600px]:w-[136px]",
      )}
      title={`Orchestrator Lead: ${leadLabel} — click to configure`}
    >
      <span aria-hidden="true" className="orch-lead-port orch-lead-port-r hidden @min-[600px]:block" />
      <span className="orch-nucleus-icon relative inline-flex size-5 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand-text">
        <BrainIcon size={12} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-center gap-1">
          <span className="font-mono text-[8.5px] font-semibold tracking-[0.1em] text-brand-text uppercase">Lead</span>
          {leadProvider ? (
            <span className="truncate font-mono text-[8.5px] text-subtle">{leadProvider}</span>
          ) : null}
        </span>
        <span className="truncate font-mono text-[10.5px] leading-tight font-semibold text-fg">{leadLabel}</span>
      </span>
    </button>
  );

  const synthesisNucleusDesktop = (
    <button
      type="button"
      onClick={openStudio}
      className="orch-flow-synth group relative hidden h-[46px] w-[80px] shrink-0 flex-col items-center justify-center rounded-xl border border-ok/40 bg-raised/92 px-2 text-center transition-[border-color,box-shadow] duration-200 hover:border-ok/75 @min-[600px]:flex @min-[670px]:w-[88px]"
      title={`Emergent Synthesis (${strategyLabel} · ${draft.verificationPolicy}) — click to tune strategy`}
    >
      <span aria-hidden="true" className="orch-lead-port orch-lead-port-l" />
      <span className="font-mono text-[8px] font-semibold tracking-[0.1em] text-ok-text uppercase">
        Emergence
      </span>
      <span className="truncate text-[11px] leading-tight font-semibold text-fg">Synthesis</span>
      <span className="truncate font-mono text-[8.5px] leading-tight text-subtle">{strategyLabel}</span>
    </button>
  );

  const synthesisNucleusCompact = (
    <button
      type="button"
      onClick={openStudio}
      className="orch-flow-synth flex h-[30px] items-center justify-center gap-2 rounded-xl border border-ok/35 bg-raised/90 px-3 text-center transition-[border-color,box-shadow] duration-200 hover:border-ok/70 @min-[600px]:hidden"
      title={`Emergent Synthesis (${strategyLabel} · ${draft.verificationPolicy}) — click to tune strategy`}
    >
      <span className="size-1.5 rounded-full bg-ok" aria-hidden="true" />
      <span className="font-mono text-[8.5px] font-semibold tracking-[0.1em] text-ok-text uppercase">
        Emergence
      </span>
      <span className="text-[11px] font-semibold text-fg">Synthesis</span>
      <span className="font-mono text-[9.5px] text-subtle">· {strategyLabel}</span>
    </button>
  );

  return (
    <div
      className="orchestrator-bar @container flex flex-col gap-2 border-b border-line/60 px-3 pt-2.5 pb-2.5"
      data-orchestrator-bar="true"
      data-executor-count={count}
    >
      {/* Focused header row: topology + team count left, compact controls right */}
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
          <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[10px] font-semibold tracking-[0.12em] text-brand-text uppercase">
            <span className="orchestrator-pulse-dot size-1.5 rounded-full bg-brand" aria-hidden="true" />
            Orchestrator
          </span>

          {syncedBlueprint ? (
            <button
              type="button"
              onClick={openStudio}
              className="hidden h-[22px] min-w-0 items-center gap-1.5 overflow-hidden rounded-full border border-cyber-line/40 bg-cyber-soft/45 px-2 font-mono text-[10px] font-medium text-fg/90 transition-colors hover:border-cyber/75 hover:bg-cyber-soft/75 @min-[440px]:inline-flex"
              title={`${syncedBlueprint.topologyName} (${strategyLabel} · ${draft.verificationPolicy}) — ${syncedBlueprint.topologySummary}`}
            >
              <TreeStructureIcon size={11} className="shrink-0 text-cyber-text" />
              <span className="min-w-0 truncate">{syncedBlueprint.topologyName}</span>
              {syncedBlueprint.synergies.length > 0 ? (
                <span className="hidden shrink-0 rounded-full bg-brand-soft/90 px-1.5 py-px text-[9.5px] font-semibold text-brand-text tabular-nums @min-[580px]:inline-flex">
                  {syncedBlueprint.synergies.length} synergy
                </span>
              ) : blueprintLoading ? (
                <Spinner size={9} className="shrink-0 text-cyber-text" />
              ) : null}
            </button>
          ) : blueprintLoading && draft.orchestrator ? (
            <span className="hidden h-[22px] shrink-0 items-center gap-1.5 rounded-full border border-line/70 bg-raised/70 px-2 font-mono text-[10px] text-subtle @min-[440px]:inline-flex">
              <Spinner size={9} className="shrink-0 text-cyber-text" />
              <span>Compiling topology…</span>
            </span>
          ) : catalogLoading ? (
            <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-subtle">
              <Spinner size={11} /> Scanning models…
            </span>
          ) : null}

          {crossVerified ? (
            <span
              className="hidden shrink-0 items-center gap-1 rounded-full bg-ok-soft/50 px-1.5 py-0.5 font-mono text-[9.5px] font-medium text-ok-text @min-[760px]:inline-flex"
              title={`${ensemble.distinctFamilyCount} distinct model families independently cross-verify results`}
            >
              <ShieldCheckIcon size={10} />
              <span>{ensemble.distinctFamilyCount}× verified</span>
            </span>
          ) : null}

          {count > 0 ? (
            <button
              type="button"
              onClick={openStudio}
              className="inline-flex h-[22px] shrink-0 items-center rounded-full border border-line/80 bg-raised/75 px-2 font-mono text-[10px] font-medium text-muted tabular-nums transition-colors hover:border-cyber/70 hover:text-fg"
              title={`All ${count} selected executor${count === 1 ? "" : "s"} wired in flow (max ${ORCHESTRATOR_MAX_EXECUTORS})`}
            >
              {count} agent{count === 1 ? "" : "s"}
            </button>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {presets.length > 0 ? (
            <Menu>
              <MenuTrigger asChild>
                <button
                  type="button"
                  aria-label="Orchestrator Presets"
                  title="Smart Ensembles (Presets)"
                  className="inline-flex h-[25px] items-center gap-1 rounded-lg border border-transparent px-2 text-[11.5px] font-medium text-muted transition-colors hover:border-line/70 hover:bg-hover hover:text-fg"
                >
                  <LightningIcon size={11} className="text-brand-text" />
                  <span className="hidden @min-[420px]:inline">Presets</span>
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

          {count > 0 && canAddMore ? (
            <Tip label="Add another Executor">
              <button
                type="button"
                aria-label="Add another Executor model"
                onClick={openStudio}
                className="inline-flex size-[25px] items-center justify-center rounded-lg border border-dashed border-line-strong/75 text-subtle transition-colors hover:border-cyber/75 hover:bg-hover hover:text-fg"
              >
                <PlusIcon size={12} />
              </button>
            </Tip>
          ) : null}

          <button
            type="button"
            onClick={openStudio}
            className="inline-flex h-[25px] items-center gap-1.5 rounded-lg border border-brand-line/45 bg-brand-soft/50 px-2.5 text-[11.5px] font-medium text-brand-text transition-colors hover:border-brand-line hover:bg-brand-soft"
          >
            <SlidersIcon size={11} />
            <span className="hidden @min-[580px]:inline">Configure Ensemble</span>
            <span className="@min-[580px]:hidden">Studio</span>
          </button>

          <Tip label="Exit Orchestrator Mode">
            <button
              type="button"
              aria-label="Exit Orchestrator Mode"
              onClick={() => controller.setOrchestratorMode(false)}
              className="inline-flex size-[25px] items-center justify-center rounded-lg text-subtle transition-colors hover:bg-hover hover:text-fg"
            >
              <XIcon size={12} />
            </button>
          </Tip>
        </div>
      </div>

      {/* Unified Left-to-Right Synaptic Emergence Stage: Lead -> ALL Selected Executors -> Synthesis */}
      {count === 0 ? (
        <div className="orch-flow-stage flex flex-col gap-0 @min-[600px]:flex-row @min-[600px]:items-center">
          {leadNucleus}
          <SynapseStageBus direction="fanout" rowCenters={[20]} rowTones={["read"]} totalHeight={40} empty />
          <button
            type="button"
            onClick={openStudio}
            className="mt-2 inline-flex h-[40px] items-center gap-1.5 rounded-xl border border-dashed border-line-strong/75 bg-raised/40 px-3 text-xs text-muted transition-colors hover:border-cyber hover:text-fg @min-[600px]:mt-0"
          >
            <PlusIcon size={12} />
            <span>Add Executor models…</span>
          </button>
        </div>
      ) : (
        <div className="orch-flow-stage flex flex-col gap-0 @min-[600px]:flex-row @min-[600px]:items-center">
          {/* Left: Lead Coordinator Nucleus */}
          {leadNucleus}

          {/* Desktop Fan-Out Synaptic Bus (Lead -> Specialists) */}
          <SynapseStageBus
            direction="fanout"
            rowCenters={rowCenters}
            rowTones={leftRowTones}
            totalHeight={bankHeight}
          />

          {/* Narrow / Split-Pane Vertical Fan-Out (< 600px, switches 1-branch < 400px vs 2-branch 400-599px for 3..8 grid) */}
          <VerticalSynapticBus
            direction="fanout"
            leftTone={modeToneFor(executors[0]!.executionMode)}
            rightTone={null}
            hasTwoCols={false}
            className={count >= 3 ? "block @min-[400px]:hidden" : "block @min-[600px]:hidden"}
          />
          {count >= 3 ? (
            <VerticalSynapticBus
              direction="fanout"
              leftTone={modeToneFor(executors[0]!.executionMode)}
              rightTone={modeToneFor(executors[1]!.executionMode)}
              hasTwoCols
              className="hidden @min-[400px]:block @min-[600px]:hidden"
            />
          ) : null}

          {/* Center: ALL Selected Executors (1..8) in Exact User Setup Order */}
          {count <= 2 ? (
            <div className="orch-flow-execs flex min-w-0 flex-1 flex-col gap-[6px]">
              {executors.map((item) => (
                <ExecutorChipNode
                  key={item.key}
                  item={item}
                  showPorts
                  onCycleMode={cycleMode}
                  onRemove={removeExecutor}
                />
              ))}
            </div>
          ) : (
            <div
              data-parallel-stage="true"
              className="orch-parallel-stage relative min-w-0 flex-1 rounded-xl border border-cyber/25 bg-sunken/35 p-[5px]"
            >
              {/* Border-docked bank synaptic pins aligned pixel-for-pixel with left & right SVG conduits */}
              {rowCenters.map((y, rIdx) => (
                <span
                  key={`lpin-${rIdx}`}
                  aria-hidden="true"
                  style={{ top: `${y - 1}px` }}
                  data-mode-tone={leftRowTones[rIdx]}
                  className="orch-exec-port orch-port-left hidden @min-[600px]:block"
                />
              ))}
              {rowCenters.map((y, rIdx) => (
                <span
                  key={`rpin-${rIdx}`}
                  aria-hidden="true"
                  style={{ top: `${y - 1}px` }}
                  data-mode-tone={rightRowTones[rIdx]}
                  className="orch-exec-port orch-port-right hidden @min-[600px]:block"
                />
              ))}

              <div className="orch-flow-execs grid min-w-0 grid-cols-1 gap-[5px] @min-[400px]:grid-cols-2">
                {executors.map((item, idx) => {
                  const isTrailingOdd = count % 2 === 1 && idx === count - 1;
                  return (
                    <ExecutorChipNode
                      key={item.key}
                      item={item}
                      compact
                      onCycleMode={cycleMode}
                      onRemove={removeExecutor}
                      className={isTrailingOdd ? "@min-[400px]:col-span-2" : undefined}
                    />
                  );
                })}
              </div>
            </div>
          )}

          {/* Desktop Convergence Synaptic Bus (Specialists -> Emergence Synthesis) — identical @min-[600px] visibility */}
          <SynapseStageBus
            direction="converge"
            rowCenters={rowCenters}
            rowTones={rightRowTones}
            totalHeight={bankHeight}
          />

          {/* Narrow / Split-Pane Vertical Convergence -> Synthesis (< 600px) */}
          <VerticalSynapticBus
            direction="converge"
            leftTone={modeToneFor(executors[count - 1]!.executionMode)}
            rightTone={null}
            hasTwoCols={false}
            className={count >= 4 && count % 2 === 0 ? "block @min-[400px]:hidden" : "block @min-[600px]:hidden"}
          />
          {count >= 4 && count % 2 === 0 ? (
            <VerticalSynapticBus
              direction="converge"
              leftTone={modeToneFor(executors[count - 2]!.executionMode)}
              rightTone={modeToneFor(executors[count - 1]!.executionMode)}
              hasTwoCols
              className="hidden @min-[400px]:block @min-[600px]:hidden"
            />
          ) : null}

          {/* Right (Desktop >=600px) / Bottom (Narrow <600px): Emergence Synthesis Core */}
          {synthesisNucleusDesktop}
          {synthesisNucleusCompact}
        </div>
      )}
    </div>
  );
}
