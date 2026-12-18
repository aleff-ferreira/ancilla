import { useId, useMemo, useState } from "react";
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
  ensembleFromBlueprint,
  filterOrchestratorCatalog,
  formatContextCompact,
  formatHardwareFleetBadges,
  formatOrchestratorLocalityPill,
  groupCatalogByAccount,
  nextExecutorExecutionMode,
  resolveOrchestratorEnsemble,
  resolveOrchestratorHasWorkspace,
  selectionRefKey,
  shortExecutionModeLabel,
  type CatalogFilterCategory,
  type OrchestratorDraftState,
  type ResolvedOrchestratorEnsemble,
} from "../../model/orchestrator.js";
import type {
  OrchestratorCatalogEntry,
  OrchestratorExecutorMode,
  OrchestratorTeamBlueprint,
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

const FILTER_TABS: ReadonlyArray<{ id: CatalogFilterCategory; label: string }> = [
  { id: "all", label: "All Models" },
  { id: "cloud", label: "Cloud" },
  { id: "local", label: "Local GPU" },
  { id: "coding", label: "Coding" },
  { id: "specialists", label: "Specialists" },
  { id: "visual", label: "Visual" },
];

function truncateLabel(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1).replace(/[-_\s]+$/, "")}…`;
}

function evalHorizontalCubic(
  sx: number,
  sy: number,
  cx: number,
  ex: number,
  ey: number,
  t: number,
): { x: number; y: number } {
  const u = 1 - t;
  const x = u * u * u * sx + 3 * u * u * t * cx + 3 * u * t * t * cx + t * t * t * ex;
  const y = u * u * u * sy + 3 * u * u * t * sy + 3 * u * t * t * ey + t * t * t * ey;
  return { x, y };
}

/**
 * Unified Left-to-Right Living Neural Topology Graph illustrating the exact flow across all panels:
 *   [LEAD CORE] ---> [ALL 1..8 SELECTED EXECUTORS in exact user roster order] ---> [EMERGENCE Synthesis]
 *
 * 100% planar at every ensemble size (1..8) with zero tier-splitting, zero crossing wires,
 * non-colliding staggered micro-transistor switching gates, photonic energy packets, and
 * cross-family verification resonance links.
 */
export function NeuralTopologyGraph({
  blueprint,
  ensemble,
  strategyLabel,
}: {
  blueprint?: OrchestratorTeamBlueprint | null;
  ensemble?: ResolvedOrchestratorEnsemble | null;
  strategyLabel?: string;
}) {
  const rawUid = useId();
  const uid = rawUid.replace(/[^a-zA-Z0-9_-]/g, "") || "topo";
  const edgeGradId = `orch-edge-grad-${uid}`;
  const convGradId = `orch-conv-grad-${uid}`;
  const glowId = `orch-topo-glow-${uid}`;
  const leadAuraId = `orch-topo-aura-${uid}`;
  const synthAuraId = `orch-topo-synth-${uid}`;
  const gridPatId = `orch-topo-grid-${uid}`;

  const resolved = ensemble ?? (blueprint ? ensembleFromBlueprint(blueprint) : null);
  if (!resolved) return null;

  const execs = resolved.executors;
  const count = execs.length;
  const width = 580;
  const dense = count >= 6;
  const nodeH = dense ? 34 : 38;
  const rowPitch = dense ? 40 : 46;
  const topPad = 30;
  const botPad = 18;
  const height = Math.max(138, topPad + botPad + Math.max(1, count) * rowPitch);
  const midY = height / 2;

  const leadW = 128;
  const leadX = 72; // x: 8..136
  const execW = 216;
  const centerX = 294; // x: 186..402
  const synthW = 120;
  const synthX = 512; // x: 452..572

  const totalStackH = Math.max(0, (count - 1) * rowPitch);
  const startY = midY - totalStackH / 2;

  const execPositions = execs.map((ex, idx) => ({
    ex,
    idx,
    x: centerX,
    y: startY + idx * rowPitch,
  }));

  const modeColor = (mode: OrchestratorExecutorMode): string =>
    mode === "visual"
      ? "var(--warn)"
      : mode === "pure-inference"
        ? "var(--ion)"
        : mode === "workspace-write"
          ? "var(--brand)"
          : "var(--cyber)";

  const resolvedStrategyShort =
    strategyLabel ??
    ORCHESTRATOR_STRATEGIES.find((s) => s.value === resolved.strategy)?.short ??
    "Adaptive";

  return (
    <div
      className="orchestrator-topology-stage relative overflow-hidden rounded-xl border border-line/70 bg-sunken/75 px-3 py-2.5"
      data-topology-orientation="left-to-right"
      data-topology-executor-count={count}
    >
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="block h-auto w-full select-none"
        role="img"
        aria-label={`Neural topology: ${resolved.lead.displayLabel} orchestrating ${count} executor model${count === 1 ? "" : "s"} into Synthesis`}
      >
        <defs>
          <pattern id={gridPatId} width="18" height="18" patternUnits="userSpaceOnUse">
            <circle cx="9" cy="9" r="0.65" fill="var(--cyber)" opacity="0.13" />
          </pattern>
          <linearGradient id={edgeGradId} x1={leadX + leadW / 2} y1={midY} x2={centerX - execW / 2} y2={midY} gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--brand)" stopOpacity="0.95" />
            <stop offset="52%" stopColor="var(--cyber)" stopOpacity="0.95" />
            <stop offset="100%" stopColor="var(--brand-text)" stopOpacity="0.92" />
          </linearGradient>
          <linearGradient id={convGradId} x1={centerX + execW / 2} y1={midY} x2={synthX - synthW / 2} y2={midY} gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--cyber)" stopOpacity="0.88" />
            <stop offset="58%" stopColor="var(--ok)" stopOpacity="0.92" />
            <stop offset="100%" stopColor="var(--brand-text)" stopOpacity="0.95" />
          </linearGradient>
          <filter id={glowId} x="-40%" y="-40%" width="180%" height="180%">
            <feGaussianBlur stdDeviation="2.2" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
          <radialGradient id={leadAuraId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--brand)" stopOpacity="0.26" />
            <stop offset="62%" stopColor="var(--cyber)" stopOpacity="0.08" />
            <stop offset="100%" stopColor="var(--brand)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={synthAuraId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--ok)" stopOpacity="0.24" />
            <stop offset="62%" stopColor="var(--cyber)" stopOpacity="0.08" />
            <stop offset="100%" stopColor="var(--ok)" stopOpacity="0" />
          </radialGradient>
        </defs>

        {/* Subtle silicon-die micro-substrate */}
        <rect x="0" y="0" width={width} height={height} fill={`url(#${gridPatId})`} opacity="0.72" />

        {/* Ambient energy fields around Lead & Emergence nuclei */}
        <ellipse cx={leadX} cy={midY} rx={leadW * 0.68} ry={34} fill={`url(#${leadAuraId})`} className="orch-nucleus-halo" />
        <ellipse cx={synthX} cy={midY} rx={synthW * 0.68} ry={32} fill={`url(#${synthAuraId})`} />

        {/* Center stage column caption */}
        <text
          x={centerX}
          y={14}
          textAnchor="middle"
          fill="var(--fg-subtle)"
          fontSize="8.5"
          fontWeight="600"
          letterSpacing="0.07em"
          fontFamily="var(--font-mono)"
        >
          {count > 0 ? `ENSEMBLE SPECIALISTS (${count})` : "ENSEMBLE SPECIALISTS"}
        </text>

        {/* Cross-family verification vertical micro-resonance bridges between adjacent distinct-family specialists */}
        {execPositions.length >= 2 &&
          execPositions.slice(0, -1).map((top, idx) => {
            const bot = execPositions[idx + 1]!;
            if (top.ex.executionMode === "visual" || bot.ex.executionMode === "visual") return null;
            if (top.ex.family === bot.ex.family) return null;
            const y1 = top.y + nodeH / 2;
            const y2 = bot.y - nodeH / 2;
            const my = (y1 + y2) / 2;
            return (
              <g key={`cross-${top.ex.key}-${bot.ex.key}`}>
                <line
                  x1={centerX}
                  y1={y1}
                  x2={centerX}
                  y2={y2}
                  stroke="var(--ok)"
                  strokeOpacity="0.6"
                  strokeWidth="1.25"
                  strokeDasharray="2 2"
                  className="orch-verify-arc"
                />
                <circle cx={centerX} cy={my} r={1.8} fill="var(--ok)" opacity="0.88" />
              </g>
            );
          })}

        {/* Primary Planar Conduits: Lead -> Executor (fan-out) and Executor -> Synthesis (convergence) */}
        {execPositions.map(({ ex, x, y, idx }) => {
          const sx = leadX + leadW / 2;
          const exLeft = x - execW / 2;
          const cx = (sx + exLeft) / 2;
          const fanoutPath = `M ${sx} ${midY} C ${cx} ${midY}, ${cx} ${y}, ${exLeft} ${y}`;

          const sx2 = x + execW / 2;
          const exSynth = synthX - synthW / 2;
          const cx2 = (sx2 + exSynth) / 2;
          const convergePath = `M ${sx2} ${y} C ${cx2} ${y}, ${cx2} ${midY}, ${exSynth} ${midY}`;

          // Place switching gate diamonds in a clean planar transistor column inside the open left corridor [136..186]
          // where the cubic Bezier fanout has already separated (>25px spacing even at 8 executors)
          const gateT = count === 1 ? 0.5 : 0.64;
          const viaPt = evalHorizontalCubic(sx, midY, cx, exLeft, y, gateT);

          const stroke = modeColor(ex.executionMode);
          const delay = `${(idx * 0.28).toFixed(2)}s`;
          const convDelay = `${(idx * 0.28 + 0.55).toFixed(2)}s`;
          const returnDelay = `${(idx * 0.34 + 1.05).toFixed(2)}s`;

          return (
            <g key={`edge-${ex.key}`}>
              {/* Left Fan-Out Conduit (Lead -> Specialist) */}
              <path
                d={fanoutPath}
                fill="none"
                stroke={`url(#${edgeGradId})`}
                strokeWidth="4.2"
                strokeOpacity="0.15"
                strokeLinecap="round"
              />
              <path
                d={fanoutPath}
                fill="none"
                stroke={`url(#${edgeGradId})`}
                strokeWidth="1.2"
                strokeOpacity="0.68"
                strokeLinecap="round"
              />
              <path
                d={fanoutPath}
                fill="none"
                stroke={`url(#${edgeGradId})`}
                strokeWidth="1.65"
                strokeLinecap="round"
                className={cn("orch-elec-stream", idx % 2 === 1 && "orch-elec-stream-alt")}
              />

              {/* Micro-transistor switching gate diamond seated in unobstructed left conduit corridor */}
              <rect
                x={viaPt.x - 2.2}
                y={viaPt.y - 2.2}
                width="4.4"
                height="4.4"
                rx="0.85"
                transform={`rotate(45 ${viaPt.x} ${viaPt.y})`}
                fill="var(--bg-raised)"
                stroke={stroke}
                strokeWidth="1.05"
                className="orch-transistor-via"
              />

              {/* Outbound photonic packet (Lead -> Specialist) */}
              <circle
                r="2.4"
                fill="var(--photon-core)"
                stroke="var(--cyber)"
                strokeWidth="0.85"
                opacity="0"
                filter={`url(#${glowId})`}
                className="orch-photon-packet"
              >
                <animateMotion dur="1.8s" begin={delay} repeatCount="indefinite" path={fanoutPath} />
                <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.1;0.88;1" dur="1.8s" begin={delay} repeatCount="indefinite" />
              </circle>

              {/* Return feedback resonance spark (Specialist -> Lead) */}
              <circle r="1.45" fill={stroke} opacity="0" className="orch-photon-packet">
                <animateMotion
                  dur="3.0s"
                  begin={returnDelay}
                  repeatCount="indefinite"
                  calcMode="linear"
                  keyPoints="1;0"
                  keyTimes="0;1"
                  path={fanoutPath}
                />
                <animate attributeName="opacity" values="0;0.84;0.84;0" keyTimes="0;0.12;0.88;1" dur="3.0s" begin={returnDelay} repeatCount="indefinite" />
              </circle>

              {/* Right Convergence Conduit (Specialist -> Synthesis) */}
              <path
                d={convergePath}
                fill="none"
                stroke={`url(#${convGradId})`}
                strokeWidth="3.6"
                strokeOpacity="0.12"
                strokeLinecap="round"
              />
              <path
                d={convergePath}
                fill="none"
                stroke={`url(#${convGradId})`}
                strokeWidth="1.15"
                strokeOpacity="0.58"
                strokeLinecap="round"
              />
              <path
                d={convergePath}
                fill="none"
                stroke={`url(#${convGradId})`}
                strokeWidth="1.5"
                strokeLinecap="round"
                className={cn("orch-elec-stream", idx % 2 === 0 && "orch-elec-stream-alt")}
              />
              <circle
                r="2.0"
                fill="var(--photon-core)"
                stroke="var(--ok)"
                strokeWidth="0.75"
                opacity="0"
                filter={`url(#${glowId})`}
                className="orch-photon-packet"
              >
                <animateMotion dur="2.1s" begin={convDelay} repeatCount="indefinite" path={convergePath} />
                <animate attributeName="opacity" values="0;0.95;0.95;0" keyTimes="0;0.12;0.88;1" dur="2.1s" begin={convDelay} repeatCount="indefinite" />
              </circle>
            </g>
          );
        })}

        {/* Left: Sculpted Silicon-Neural Lead Coordinator Nucleus */}
        <g transform={`translate(${leadX}, ${midY})`}>
          <title>{`Orchestrator Lead: ${resolved.lead.displayLabel}`}</title>
          <rect
            x={-leadW / 2 - 3}
            y={-23}
            width={leadW + 6}
            height={46}
            rx={13}
            fill="none"
            stroke="var(--brand)"
            strokeOpacity="0.34"
            strokeWidth="1.2"
            className="orch-nucleus-halo"
          />
          <line x1={-16} y1={-22.5} x2={-16} y2={-19.5} stroke="var(--brand)" strokeOpacity="0.48" strokeWidth="1.2" strokeLinecap="round" />
          <line x1={0} y1={-22.5} x2={0} y2={-19.5} stroke="var(--cyber)" strokeOpacity="0.48" strokeWidth="1.2" strokeLinecap="round" />
          <line x1={16} y1={-22.5} x2={16} y2={-19.5} stroke="var(--brand)" strokeOpacity="0.48" strokeWidth="1.2" strokeLinecap="round" />
          <line x1={-16} y1={19.5} x2={-16} y2={22.5} stroke="var(--brand)" strokeOpacity="0.48" strokeWidth="1.2" strokeLinecap="round" />
          <line x1={0} y1={19.5} x2={0} y2={22.5} stroke="var(--cyber)" strokeOpacity="0.48" strokeWidth="1.2" strokeLinecap="round" />
          <line x1={16} y1={19.5} x2={16} y2={22.5} stroke="var(--brand)" strokeOpacity="0.48" strokeWidth="1.2" strokeLinecap="round" />
          <rect
            x={-leadW / 2}
            y={-20}
            width={leadW}
            height={40}
            rx={10}
            fill="var(--bg-raised)"
            stroke="var(--brand)"
            strokeWidth="1.45"
          />
          <circle cx={-leadW / 2 + 12} cy={-6.5} r={2.6} fill="var(--brand)" filter={`url(#${glowId})`} className="orch-spark-node" />
          <text x={-leadW / 2 + 20} y={-3.5} fill="var(--brand-text)" fontSize="8.8" fontWeight="700" letterSpacing="0.06em" fontFamily="var(--font-mono)">
            LEAD CORE
          </text>
          <text x={-leadW / 2 + 11} y={12} fill="var(--fg)" fontSize="10.4" fontWeight="600" fontFamily="var(--font-mono)">
            {truncateLabel(resolved.lead.displayLabel, 15)}
          </text>
          <circle cx={leadW / 2} cy={0} r={2.9} fill="var(--brand)" stroke="var(--bg-raised)" strokeWidth="0.8" filter={`url(#${glowId})`} />
        </g>

        {/* Center: ALL Selected Executor Specialist Nodes (1..8 in exact user setup order) */}
        {execPositions.map(({ ex, x, y }) => {
          const stroke = modeColor(ex.executionMode);
          const shortMode = shortExecutionModeLabel(ex.executionMode);
          const topTextY = dense ? -3 : -3.5;
          const botTextY = dense ? 10.5 : 11.5;
          const dotY = dense ? -6 : -6.5;
          return (
            <g
              key={`node-${ex.key}`}
              transform={`translate(${x}, ${y})`}
              data-topology-node-callsign={ex.callsign}
            >
              <title>{`${ex.callsign} · ${ex.displayLabel} (${ex.role} · ${shortMode})`}</title>
              <rect
                x={-execW / 2}
                y={-nodeH / 2}
                width={execW}
                height={nodeH}
                rx={8.5}
                fill="var(--bg-raised)"
                stroke={stroke}
                strokeWidth="1.25"
                strokeOpacity="0.9"
              />
              {/* Docked left input & right output synaptic terminals */}
              <circle cx={-execW / 2} cy={0} r={2.2} fill={stroke} stroke="var(--bg-raised)" strokeWidth="0.6" />
              <circle cx={execW / 2} cy={0} r={2.2} fill={stroke} stroke="var(--bg-raised)" strokeWidth="0.6" />

              {/* Top row: mode beacon + Callsign left, Mode tag right */}
              <circle cx={-execW / 2 + 11} cy={dotY} r={2.4} fill={stroke} filter={`url(#${glowId})`} />
              <text
                x={-execW / 2 + 19}
                y={topTextY}
                fill="var(--fg)"
                fontSize={dense ? "9.6" : "10.2"}
                fontWeight="600"
                fontFamily="var(--font-mono)"
              >
                {truncateLabel(ex.callsign, 18)}
              </text>
              <text
                x={execW / 2 - 9}
                y={topTextY}
                textAnchor="end"
                fill={stroke}
                fontSize="8.6"
                fontWeight="600"
                fontFamily="var(--font-mono)"
              >
                {shortMode}
              </text>

              {/* Bottom row: model displayLabel */}
              <text
                x={-execW / 2 + 11}
                y={botTextY}
                fill="var(--fg-subtle)"
                fontSize={dense ? "8.6" : "9"}
                fontWeight="500"
                fontFamily="var(--font-mono)"
              >
                {truncateLabel(ex.displayLabel, 29)}
              </text>
            </g>
          );
        })}

        {/* Right: Sculpted Emergent Synthesis Core */}
        <g transform={`translate(${synthX}, ${midY})`}>
          <title>{`Emergent Synthesis (${resolvedStrategyShort})`}</title>
          <line x1={-16} y1={-22.5} x2={-16} y2={-19.5} stroke="var(--ok)" strokeOpacity="0.44" strokeWidth="1.2" strokeLinecap="round" />
          <line x1={0} y1={-22.5} x2={0} y2={-19.5} stroke="var(--brand)" strokeOpacity="0.44" strokeWidth="1.2" strokeLinecap="round" />
          <line x1={16} y1={-22.5} x2={16} y2={-19.5} stroke="var(--ok)" strokeOpacity="0.44" strokeWidth="1.2" strokeLinecap="round" />
          <line x1={-16} y1={19.5} x2={-16} y2={22.5} stroke="var(--ok)" strokeOpacity="0.44" strokeWidth="1.2" strokeLinecap="round" />
          <line x1={0} y1={19.5} x2={0} y2={22.5} stroke="var(--brand)" strokeOpacity="0.44" strokeWidth="1.2" strokeLinecap="round" />
          <line x1={16} y1={19.5} x2={16} y2={22.5} stroke="var(--ok)" strokeOpacity="0.44" strokeWidth="1.2" strokeLinecap="round" />
          <rect
            x={-synthW / 2}
            y={-20}
            width={synthW}
            height={40}
            rx={10}
            fill="var(--bg-raised)"
            stroke={count > 0 ? "var(--ok)" : "var(--border-strong)"}
            strokeWidth={count > 0 ? "1.35" : "1.15"}
            strokeDasharray={count === 0 ? "3 3" : undefined}
          />
          <circle
            cx={-synthW / 2}
            cy={0}
            r={2.8}
            fill={count > 0 ? "var(--ok)" : "var(--border-strong)"}
            stroke="var(--bg-raised)"
            strokeWidth="0.8"
            filter={count > 0 ? `url(#${glowId})` : undefined}
          />
          <text
            x={0}
            y={-3.5}
            textAnchor="middle"
            fill={count > 0 ? "var(--ok-text)" : "var(--fg-subtle)"}
            fontSize="8.8"
            fontWeight="700"
            letterSpacing="0.06em"
            fontFamily="var(--font-mono)"
          >
            EMERGENCE
          </text>
          <text
            x={0}
            y={12}
            textAnchor="middle"
            fill={count > 0 ? "var(--fg)" : "var(--fg-muted)"}
            fontSize="10.4"
            fontWeight="600"
            fontFamily="var(--font-mono)"
          >
            {count > 0 ? "Synthesis" : "Standby"}
          </text>
        </g>

        {count === 0 ? (
          <text
            x={centerX}
            y={midY + 4}
            textAnchor="middle"
            fill="var(--fg-subtle)"
            fontSize="10.5"
            fontFamily="var(--font-sans)"
          >
            Select 1+ Executor models on the left
          </text>
        ) : null}
      </svg>
    </div>
  );
}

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
            "inline-flex items-center rounded-md px-1.5 py-0.5 font-mono text-[10px] font-medium",
            p.tone === "brand"
              ? "bg-brand-soft text-brand-text"
              : p.tone === "cyber"
                ? "bg-cyber-soft text-cyber-text"
                : p.tone === "warn"
                  ? "bg-warn-soft text-warn-text"
                  : "bg-sunken text-subtle",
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
    <div className="flex flex-col gap-3.5 rounded-xl border border-line/70 bg-raised/60 p-4">
      <div className="flex flex-col gap-1.5">
        <span className="font-mono text-[10.5px] font-semibold tracking-[0.08em] text-subtle uppercase">
          Orchestration Strategy
        </span>
        <div className="grid grid-cols-2 gap-1.5">
          {ORCHESTRATOR_STRATEGIES.map((st) => (
            <button
              key={st.value}
              type="button"
              onClick={() => onUpdate({ strategy: st.value })}
              title={st.description}
              className={cn(
                "rounded-lg border px-2.5 py-2 text-left transition-colors",
                draft.strategy === st.value
                  ? "border-brand-line bg-brand-soft/65 text-fg"
                  : "border-line/70 bg-sunken/50 text-muted hover:border-line-strong hover:text-fg",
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
          className="flex flex-col gap-2.5 rounded-xl border border-cyber-line/45 bg-sunken/45 p-3"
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

      <div className="flex items-center justify-between border-t border-line/60 pt-3">
        <div>
          <div className="text-xs font-medium text-fg">Maximum Coordination Waves</div>
          <div className="text-2xs text-subtle">Adaptive multi-wave depth before final synthesis</div>
        </div>
        <div className="flex items-center gap-1.5">
          {[1, 2, 3, 4, 6, 8, 12].map((n) => (
            <button
              key={n}
              type="button"
              onClick={() => onUpdate({ maxWaves: n })}
              className={cn(
                "inline-flex size-7 items-center justify-center rounded-lg border font-mono text-xs font-semibold transition-colors",
                draft.maxWaves === n
                  ? "border-brand bg-brand text-brand-fg"
                  : "border-line/70 bg-sunken/60 text-muted hover:text-fg",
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
      className="orchestrator-studio top-[5vh] flex max-h-[90vh] w-[min(1120px,calc(100vw-32px))] flex-col overflow-hidden"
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
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-line/80 bg-sunken/40 px-5 py-3.5 sm:px-6">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <div className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-brand-line/50 bg-brand-soft/80 text-brand-text shadow-[var(--shadow-soft)]">
            <TreeStructureIcon size={18} />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate text-base font-semibold tracking-[-0.015em] text-fg">
                Orchestrator Ensemble Studio
              </h2>
              <span className="hidden rounded-full border border-brand-line/40 bg-brand-soft/60 px-2 py-0.5 font-mono text-[10px] font-semibold tracking-wider text-brand-text uppercase sm:inline-flex">
                Emergent Multi-Model
              </span>
            </div>
            <p className="mt-0.5 truncate text-xs text-muted">
              Pick any model as Lead and pair complementary Executors. Ancilla compiles a tailored Team Synergy Blueprint automatically.
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {hardware && hardware.gpuCount > 0 ? (
            <span className="hidden items-center gap-1.5 rounded-lg border border-cyber-line/60 bg-cyber-soft/75 px-2.5 py-1 font-mono text-[11px] text-cyber-text md:inline-flex">
              <CpuIcon size={12} className="text-cyber-text" />
              {hardware.gpuCount}× GPU · {(hardware.totalGpuVramMiB / 1024).toFixed(0)} GiB
            </span>
          ) : null}
          {fleetBadges.length > 0 ? (
            <div className="hidden items-center gap-1.5 md:flex">
              {fleetBadges.map((badge) => (
                <span
                  key={badge.hostId}
                  data-hardware-host={badge.hostId}
                  data-hardware-tone={badge.tone}
                  title={badge.title}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-lg border px-2 py-1 font-mono text-[10.5px] font-medium",
                    badge.tone === "danger"
                      ? "border-danger/45 bg-danger-soft/75 text-danger-text"
                      : badge.tone === "warn"
                        ? "border-warn-line/60 bg-warn-soft/75 text-warn-text"
                        : badge.tone === "ok"
                          ? "border-ok-text/30 bg-ok-soft/65 text-ok-text"
                          : "border-line/70 bg-sunken/75 text-muted",
                  )}
                >
                  {badge.label}
                </span>
              ))}
            </div>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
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
            className="inline-flex size-8 items-center justify-center rounded-lg text-subtle transition-colors hover:bg-hover hover:text-fg"
          >
            <XIcon size={16} />
          </button>
        </div>
      </header>

      {/* Responsive Narrow-Viewport Pane Switcher (< 1024px) */}
      <div className="flex shrink-0 items-center gap-1.5 border-b border-line/70 bg-sunken/30 px-5 py-2 lg:hidden">
        <button
          type="button"
          onClick={() => setMobilePane("models")}
          className={cn(
            "flex-1 rounded-lg py-1.5 text-xs font-semibold transition-colors",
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
            "flex-1 rounded-lg py-1.5 text-xs font-semibold transition-colors",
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
          <div className="flex shrink-0 flex-col gap-2.5 border-b border-line/60 px-5 py-3 sm:px-6">
            <div className="relative flex items-center">
              <MagnifyingGlassIcon size={14} className="pointer-events-none absolute left-3 text-subtle" />
              <input
                type="text"
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.currentTarget.value)}
                placeholder="Filter available models by name, provider, or specialty…"
                className="h-9 w-full rounded-xl border border-line/80 bg-sunken/70 pr-8 pl-9 text-xs text-fg outline-none placeholder:text-subtle focus-visible:border-brand-line focus-visible:ring-2 focus-visible:ring-focus"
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
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 sm:px-6">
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
                      className="group flex flex-col items-start gap-1 rounded-xl border border-line/75 bg-raised/75 px-3.5 py-2.5 text-left transition-[border-color,background-color,box-shadow] duration-150 hover:border-brand-line hover:bg-raised hover:shadow-[var(--shadow-soft)]"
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
                          <span key={t} className="rounded bg-sunken px-1.5 py-px font-mono text-[10px] text-subtle">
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
                      <span className="font-mono text-[10.5px] text-subtle">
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
                                  "inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40",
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
                                  "inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40",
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
            "min-h-0 flex-1 flex-col overflow-y-auto bg-sunken/20 px-5 py-5 sm:px-6",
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
                  <div className="rounded-xl border border-line/70 bg-raised/70 px-3 py-2">
                    <div className="font-mono text-[10px] text-subtle uppercase">Families</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold text-fg tabular-nums">
                      {ensemble.distinctFamilyCount}
                    </div>
                  </div>
                  <div className="rounded-xl border border-line/70 bg-raised/70 px-3 py-2">
                    <div className="font-mono text-[10px] text-subtle uppercase">Synergies</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold text-brand-text tabular-nums">
                      {syncedBlueprint ? syncedBlueprint.synergies.length : blueprintLoading ? "…" : "0"}
                    </div>
                  </div>
                  <div className="rounded-xl border border-line/70 bg-raised/70 px-3 py-2">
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
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-cyber-line/45 bg-cyber-soft/45 px-3 py-2 text-xs text-cyber-text"
                  title={syncedBlueprint.gpuSchedule.cohostPacks!
                    .map((p) => `${p.packId}: ${p.groupKeys.join(" + ")} (${(p.estimatedVramMiB / 1024).toFixed(1)} GiB)`)
                    .join(" | ")}
                >
                  <span className="font-mono text-[10.5px] font-semibold uppercase">
                    {syncedBlueprint.gpuSchedule.cohostPacks!.length} Co-Host Packs
                  </span>
                  <span className="font-mono text-[10.5px] text-muted">
                    {syncedBlueprint.gpuSchedule.cohostPacks!
                      .map((p) => `${p.groupKeys.join("+")} (${(p.estimatedVramMiB / 1024).toFixed(1)} GiB)`)
                      .join(" · ")}
                  </span>
                </div>
              ) : null}
            </div>

            {/* Active Roster (Editable Mode & Role) */}
            <div className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between">
                <span className="font-mono text-[10.5px] font-semibold tracking-[0.08em] text-subtle uppercase">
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
                        className="flex items-center justify-between gap-3 rounded-xl border border-line/75 bg-raised/80 px-3.5 py-2.5"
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
                      className="rounded-xl border border-brand-line/35 bg-raised/70 px-3.5 py-2.5"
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
      <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-line/80 bg-sunken/40 px-6 py-3.5">
        <div className="flex items-center gap-2 text-xs text-muted">
          {draft.orchestrator ? (
            <>
              <span className="size-2 rounded-full bg-brand" aria-hidden="true" />
              <span>
                <strong>{ensemble.lead.displayLabel}</strong> leading{" "}
                <strong>{ensemble.executors.length}</strong> executor{ensemble.executors.length === 1 ? "" : "s"}
                {syncedBlueprint ? ` · ${syncedBlueprint.topologyName}` : blueprintLoading ? " · Compiling…" : ""}
              </span>
            </>
          ) : (
            <span>Select a Lead and at least one Executor to arm Orchestrator Mode.</span>
          )}
        </div>

        <div className="flex items-center gap-2">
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
