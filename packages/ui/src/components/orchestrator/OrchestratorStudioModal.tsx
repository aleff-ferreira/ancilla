import { useId, useMemo, useState } from "react";
import { useApp, useController } from "../../app/context.js";
import {
  EXECUTOR_MODE_OPTIONS,
  ORCHESTRATOR_ACCESS_OPTIONS,
  ORCHESTRATOR_HEDGE_OPTIONS,
  ORCHESTRATOR_RECOVERY_OPTIONS,
  ORCHESTRATOR_REGIME_OPTIONS,
  ORCHESTRATOR_STRATEGIES,
  ORCHESTRATOR_VERIFICATION_OPTIONS,
  filterOrchestratorCatalog,
  formatContextCompact,
  groupCatalogByAccount,
  selectionRefKey,
  type CatalogFilterCategory,
  type OrchestratorDraftState,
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

/**
 * Living Neural Topology Graph illustrating the Lead -> Executors intelligence flow
 * with animated electrical filaments, photonic energy packets, synthesis feedback sparks,
 * and shimmering cross-family verification resonance arcs.
 */
export function NeuralTopologyGraph({ blueprint }: { blueprint: OrchestratorTeamBlueprint }) {
  const rawUid = useId();
  const uid = rawUid.replace(/[^a-zA-Z0-9_-]/g, "") || "topo";
  const edgeGradId = `orch-edge-grad-${uid}`;
  const glowId = `orch-topo-glow-${uid}`;
  const leadAuraId = `orch-topo-aura-${uid}`;

  const execs = blueprint.executors;
  const count = execs.length;
  const width = 500;
  const twoTier = count >= 5;
  const height = twoTier ? 236 : 172;
  const leadX = width / 2;
  const leadY = 34;
  const leadHalfW = 112;

  const topCount = twoTier ? Math.ceil(count / 2) : count;
  const maxCols = Math.max(1, topCount);
  const gapX = twoTier ? (maxCols >= 4 ? 10 : 16) : 14;
  const maxUsableW = twoTier ? 416 : 464;
  const nodeW = Math.min(
    count <= 3 ? 116 : 106,
    Math.max(72, Math.floor((maxUsableW - (maxCols - 1) * gapX) / maxCols)),
  );
  const nodeH = 28;

  const layoutRow = (rowCount: number, y: number): Array<{ x: number; y: number }> => {
    if (rowCount <= 0) return [];
    const totalW = rowCount * nodeW + (rowCount - 1) * gapX;
    const startX = (width - totalW) / 2 + nodeW / 2;
    return Array.from({ length: rowCount }, (_, i) => ({
      x: startX + i * (nodeW + gapX),
      y,
    }));
  };

  const execPositions = (() => {
    if (count === 0) return [];
    if (!twoTier) {
      const coords = layoutRow(count, 130);
      return execs.map((ex, i) => ({ ex, x: coords[i]!.x, y: coords[i]!.y, row: 0, rowIdx: i, rowLen: count, idx: i }));
    }
    const botCount = count - topCount;
    const topCoords = layoutRow(topCount, 114);
    const botCoords = layoutRow(botCount, 196);
    return execs.map((ex, i) => {
      if (i < topCount) {
        return { ex, x: topCoords[i]!.x, y: topCoords[i]!.y, row: 0, rowIdx: i, rowLen: topCount, idx: i };
      }
      const bi = i - topCount;
      return { ex, x: botCoords[bi]!.x, y: botCoords[bi]!.y, row: 1, rowIdx: bi, rowLen: botCount, idx: i };
    });
  })();

  const modeColor = (mode: OrchestratorExecutorMode): string =>
    mode === "visual"
      ? "var(--warn)"
      : mode === "pure-inference"
        ? "var(--ion)"
        : mode === "workspace-write"
          ? "var(--brand)"
          : "var(--cyber)";

  return (
    <div className="orchestrator-topology-stage relative overflow-hidden rounded-xl border border-line/70 bg-sunken/75 px-3 py-2.5">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className={cn("block w-full select-none", twoTier ? "h-[222px]" : "h-[168px]")}
        role="img"
        aria-label={`Neural topology: ${blueprint.orchestrator.displayLabel} orchestrating ${count} executor models`}
      >
        <defs>
          <linearGradient id={edgeGradId} x1="40" y1={leadY} x2={width - 40} y2={height - 20} gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--brand)" stopOpacity="0.95" />
            <stop offset="52%" stopColor="var(--cyber)" stopOpacity="0.95" />
            <stop offset="100%" stopColor="var(--brand-text)" stopOpacity="0.92" />
          </linearGradient>
          <filter id={glowId} x="-40%" y="-40%" width="180%" height="180%">
            <feGaussianBlur stdDeviation="2.4" result="blur" />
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
        </defs>

        {/* Ambient energy field around Lead Nucleus */}
        <ellipse cx={leadX} cy={leadY} rx={142} ry={30} fill={`url(#${leadAuraId})`} className="orch-nucleus-halo" />

        {/* Cross-family verification shimmering lateral resonance arcs */}
        {execPositions.length >= 2 &&
          execPositions.slice(0, -1).map((left, idx) => {
            const right = execPositions[idx + 1]!;
            if (left.row !== right.row) return null;
            if (left.ex.profile.family === right.ex.profile.family) return null;
            const x1 = left.x + nodeW / 2;
            const x2 = right.x - nodeW / 2;
            const mx = (x1 + x2) / 2;
            const arcD = `M ${x1} ${left.y} Q ${mx} ${left.y - 8}, ${x2} ${right.y}`;
            return (
              <g key={`cross-${left.ex.agentKey}-${right.ex.agentKey}`}>
                <path
                  d={arcD}
                  fill="none"
                  stroke="var(--ok)"
                  strokeOpacity="0.55"
                  strokeWidth="1.25"
                  strokeDasharray="3 3"
                  className="orch-verify-arc"
                />
                <circle cx={mx} cy={left.y - 4} r={2} fill="var(--ok)" opacity="0.8" />
              </g>
            );
          })}

        {/* Primary Lead -> Executor living electric & photonic conduits (zero row-collision lateral routing for 2-tier) */}
        {execPositions.map(({ ex, x, y, row, rowIdx, rowLen, idx }) => {
          const endY = y - nodeH / 2;
          let pathD: string;
          let viaX: number;
          let viaY: number;

          if (row === 0) {
            const startY = leadY + 16;
            const midY = (startY + endY) / 2;
            pathD = `M ${leadX} ${startY} C ${leadX} ${midY}, ${x} ${midY}, ${x} ${endY}`;
            viaX = (leadX + x) / 2;
            viaY = midY;
          } else {
            // Route Tier 2 via planar non-crossing outer silicon bus corridors around Tier 1 -> inter-tier channel -> node top
            const fromLeft = x <= leadX;
            const leftCount = execPositions.filter((p) => p.row === 1 && p.x <= leadX).length;
            const sideLanes = Math.max(1, fromLeft ? leftCount : rowLen - leftCount);
            const laneOrder = fromLeft ? rowIdx : rowLen - 1 - rowIdx;
            const laneStep = Math.min(laneOrder, 2);
            const maxStep = Math.min(sideLanes - 1, 2);
            const railX = fromLeft ? 14 + laneStep * 7 : width - 14 - laneStep * 7;
            // Planar nesting: outer rail (laneStep=0) takes lower channel & higher lead pin; inner rail takes upper channel & lower lead pin
            const channelY = sideLanes <= 1 ? 154 : 158 - laneStep * 9;
            const pinSpread = maxStep > 0 ? (laneStep - maxStep / 2) * 7 : 0;
            const startX = fromLeft ? leadX - leadHalfW : leadX + leadHalfW;
            const startY = leadY + pinSpread;
            const ctrlOutX = fromLeft ? Math.max(railX, startX - 58) : Math.min(railX, startX + 58);
            const cornerDir = fromLeft ? 1 : -1;
            const turnR = 8;
            const approachX = x - cornerDir * turnR;
            const canRoundHorizontal = fromLeft ? approachX > railX + turnR : approachX < railX - turnR;
            if (canRoundHorizontal) {
              pathD = `M ${startX} ${startY} C ${ctrlOutX} ${startY}, ${railX} ${startY + 6}, ${railX} ${startY + 42} L ${railX} ${channelY - turnR} Q ${railX} ${channelY}, ${railX + cornerDir * turnR} ${channelY} L ${approachX} ${channelY} Q ${x} ${channelY}, ${x} ${channelY + turnR} L ${x} ${endY}`;
            } else {
              pathD = `M ${startX} ${startY} C ${ctrlOutX} ${startY}, ${railX} ${startY + 6}, ${railX} ${startY + 42} L ${railX} ${channelY - turnR} C ${railX} ${channelY + 4}, ${x} ${channelY - 2}, ${x} ${endY}`;
            }
            // Place switching gate diamond cleanly on the unobstructed vertical entry into the Tier-2 node
            viaX = x;
            viaY = endY - 8;
          }

          const stroke = modeColor(ex.executionMode);
          const delay = `${(idx * 0.36).toFixed(2)}s`;
          const returnDelay = `${(idx * 0.42 + 0.9).toFixed(2)}s`;
          return (
            <g key={`edge-${ex.agentKey}`}>
              <path
                d={pathD}
                fill="none"
                stroke={`url(#${edgeGradId})`}
                strokeWidth="4.2"
                strokeOpacity={row === 1 ? "0.11" : "0.16"}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <path
                d={pathD}
                fill="none"
                stroke={`url(#${edgeGradId})`}
                strokeWidth="1.2"
                strokeOpacity={row === 1 ? "0.52" : "0.68"}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <path
                d={pathD}
                fill="none"
                stroke={`url(#${edgeGradId})`}
                strokeWidth="1.65"
                strokeLinecap="round"
                strokeLinejoin="round"
                className={cn("orch-elec-stream", idx % 2 === 1 && "orch-elec-stream-alt")}
              />
              {/* Micro-transistor switching gate via seated in clean unobstructed corridor */}
              <rect
                x={viaX - 2.2}
                y={viaY - 2.2}
                width="4.4"
                height="4.4"
                rx="0.85"
                transform={`rotate(45 ${viaX} ${viaY})`}
                fill="var(--bg-raised)"
                stroke={stroke}
                strokeWidth="1.05"
                className="orch-transistor-via"
              />
              {/* Outbound photonic packet */}
              <circle r="2.5" fill="var(--photon-core)" stroke="var(--cyber)" strokeWidth="0.85" opacity="0" filter={`url(#${glowId})`} className="orch-photon-packet">
                <animateMotion dur={row === 1 ? "2.35s" : "1.85s"} begin={delay} repeatCount="indefinite" path={pathD} />
                <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.08;0.9;1" dur={row === 1 ? "2.35s" : "1.85s"} begin={delay} repeatCount="indefinite" />
              </circle>
              {/* Return synthesis resonance spark */}
              <circle r="1.55" fill={stroke} opacity="0" className="orch-photon-packet">
                <animateMotion dur={row === 1 ? "3.4s" : "2.95s"} begin={returnDelay} repeatCount="indefinite" calcMode="linear" keyPoints="1;0" keyTimes="0;1" path={pathD} />
                <animate attributeName="opacity" values="0;0.88;0.88;0" keyTimes="0;0.1;0.9;1" dur={row === 1 ? "3.4s" : "2.95s"} begin={returnDelay} repeatCount="indefinite" />
              </circle>
            </g>
          );
        })}

        {/* Orchestrator Lead Nucleus */}
        <g transform={`translate(${leadX}, ${leadY})`}>
          <rect
            x={-115}
            y={-19}
            width={230}
            height={38}
            rx={13}
            fill="none"
            stroke="var(--brand)"
            strokeOpacity="0.34"
            strokeWidth="1.2"
            className="orch-nucleus-halo"
          />
          <rect
            x={-leadHalfW}
            y={-16}
            width={leadHalfW * 2}
            height={32}
            rx={10}
            fill="var(--bg-raised)"
            stroke="var(--brand)"
            strokeWidth="1.5"
          />
          <circle cx={-96} cy={0} r={3.5} fill="var(--brand)" filter={`url(#${glowId})`} className="orch-spark-node" />
          <text
            x={-84}
            y={4}
            fill="var(--fg)"
            fontSize="11.5"
            fontWeight="600"
            fontFamily="var(--font-mono)"
          >
            {truncateLabel(blueprint.orchestrator.displayLabel, 24)}
          </text>
          <circle cx={0} cy={16} r={2.8} fill="var(--cyber-text)" stroke="var(--bg-raised)" strokeWidth="0.7" filter={`url(#${glowId})`} />
          {twoTier ? (
            <>
              <circle cx={-leadHalfW} cy={0} r={2.6} fill="var(--cyber)" stroke="var(--bg-raised)" strokeWidth="0.7" filter={`url(#${glowId})`} />
              <circle cx={leadHalfW} cy={0} r={2.6} fill="var(--cyber)" stroke="var(--bg-raised)" strokeWidth="0.7" filter={`url(#${glowId})`} />
            </>
          ) : null}
        </g>

        {/* Executor specialist nodes */}
        {execPositions.map(({ ex, x, y }) => {
          const shortName = truncateLabel(ex.callsign, 11);
          const stroke = modeColor(ex.executionMode);
          return (
            <g key={`node-${ex.agentKey}`} transform={`translate(${x}, ${y})`}>
              <rect
                x={-nodeW / 2}
                y={-nodeH / 2}
                width={nodeW}
                height={nodeH}
                rx={8}
                fill="var(--bg-raised)"
                stroke={stroke}
                strokeWidth="1.3"
                strokeOpacity="0.88"
              />
              <circle cx={0} cy={-nodeH / 2} r={2.1} fill={stroke} />
              <circle cx={-nodeW / 2 + 10} cy={0} r={2.5} fill={stroke} filter={`url(#${glowId})`} />
              <text
                x={5}
                y={3.5}
                textAnchor="middle"
                fill="var(--fg)"
                fontSize="10"
                fontWeight="600"
                fontFamily="var(--font-mono)"
              >
                {shortName}
              </text>
            </g>
          );
        })}

        {count === 0 ? (
          <text
            x={width / 2}
            y={124}
            textAnchor="middle"
            fill="var(--fg-subtle)"
            fontSize="11.5"
            fontFamily="var(--font-sans)"
          >
            Select 1 or more Executor models on the left to form your neural mesh
          </text>
        ) : null}
      </svg>
    </div>
  );
}

function CapabilityPills({ entry }: { entry: OrchestratorCatalogEntry }) {
  const ctx = formatContextCompact(entry.profile.contextWindowTokens);
  const pills: Array<{ label: string; tone?: "brand" | "cyber" | "warn" | "neutral" }> = [];
  if (ctx) pills.push({ label: `${ctx} ctx`, tone: "neutral" });
  if (entry.locality === "local") {
    pills.push({
      label: entry.profile.residentGpus.length > 0 ? `GPU ${entry.profile.residentGpus.join(",")} · Live` : "Local GPU",
      tone: entry.profile.residentGpus.length > 0 ? "brand" : "cyber",
    });
  } else if (entry.locality === "tailnet") {
    pills.push({ label: "Tailnet", tone: "cyber" });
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

  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
      {pills.slice(0, 5).map((p) => (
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
  const catalog = useApp((s) => s.orchestratorCatalog);
  const catalogLoading = useApp((s) => s.orchestratorCatalogLoading);
  const catalogError = useApp((s) => s.orchestratorCatalogError);
  const draft = useApp((s) => s.orchestratorDraft);
  const blueprint = useApp((s) => s.orchestratorBlueprint);
  const blueprintLoading = useApp((s) => s.orchestratorBlueprintLoading);
  const hasWorkspace = useApp((s) => {
    if (s.route.kind === "thread") {
      const sess = s.sessions[s.route.sessionId];
      return Boolean(sess && sess.scope !== "general" && sess.cwd);
    }
    if (s.route.kind === "new") return Boolean(s.route.cwd);
    return false;
  });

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
  const presets = catalog?.presets ?? [];

  const cycleExecutorMode = (index: number, currentMode: OrchestratorExecutorMode, supportsTools: boolean, isVisual: boolean) => {
    if (isVisual || !supportsTools) return;
    const allowed: OrchestratorExecutorMode[] = ["workspace-write", "read-only", "pure-inference"];
    const nextIdx = (allowed.indexOf(currentMode) + 1) % allowed.length;
    controller.updateOrchestratorExecutor(index, { executionMode: allowed[nextIdx]! });
  };

  return (
    <Modal
      open={isOpen}
      onOpenChange={(next) => controller.setOrchestratorStudioOpen(next)}
      title="Orchestrator Ensemble Studio"
      hideTitle
      bare
      className="orchestrator-studio top-[5vh] flex max-h-[90vh] w-[min(1120px,calc(100vw-32px))] flex-col overflow-hidden"
    >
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
                                disabled={!entry.available}
                                onClick={() => controller.addOrchestratorExecutor(entry)}
                                title={`Add ${entry.displayLabel} as an Executor agent`}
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
                    {blueprint?.topologyName ?? "Choose Lead & Executors"}
                  </h3>
                  {blueprint ? (
                    <p className="mt-1 text-xs leading-relaxed text-muted">{blueprint.topologySummary}</p>
                  ) : null}
                </div>
                {blueprintLoading ? <Spinner size={14} className="mt-1 shrink-0 text-brand-text" /> : null}
              </div>

              {blueprint ? <NeuralTopologyGraph blueprint={blueprint} /> : null}

              {blueprint ? (
                <div className="grid grid-cols-3 gap-2">
                  <div className="rounded-xl border border-line/70 bg-raised/70 px-3 py-2">
                    <div className="font-mono text-[10px] text-subtle uppercase">Families</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold text-fg tabular-nums">
                      {blueprint.distinctFamilyCount}
                    </div>
                  </div>
                  <div className="rounded-xl border border-line/70 bg-raised/70 px-3 py-2">
                    <div className="font-mono text-[10px] text-subtle uppercase">Synergies</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold text-brand-text tabular-nums">
                      {blueprint.synergies.length}
                    </div>
                  </div>
                  <div className="rounded-xl border border-line/70 bg-raised/70 px-3 py-2">
                    <div className="font-mono text-[10px] text-subtle uppercase">Max Context</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold text-cyber-text tabular-nums">
                      {formatContextCompact(blueprint.capabilities.maxContextTokens) || "Auto"}
                    </div>
                  </div>
                </div>
              ) : null}
            </div>

            {/* Active Roster (Editable Mode & Role) */}
            <div className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between">
                <span className="font-mono text-[10.5px] font-semibold tracking-[0.08em] text-subtle uppercase">
                  Active Executor Roster ({draft.executors.length}/8)
                </span>
                {draft.executors.length > 0 ? (
                  <span className="text-2xs text-subtle">Click mode pill to cycle</span>
                ) : null}
              </div>

              {draft.executors.length === 0 ? (
                <div className="rounded-xl border border-dashed border-line-strong/80 px-4 py-5 text-center text-xs text-muted">
                  Click <strong>+ Executor</strong> on any models on the left to build your team.
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {draft.executors.map((ex, idx) => {
                    const compiled = blueprint?.executors[idx] ?? null;
                    const mode = compiled?.executionMode ?? ex.executionMode ?? "read-only";
                    const modeMeta = EXECUTOR_MODE_OPTIONS.find((o) => o.value === mode) ?? EXECUTOR_MODE_OPTIONS[1]!;
                    const canCycleMode = Boolean(compiled?.profile.supportsTools && compiled?.profile.tier !== "visual");

                    return (
                      <div
                        key={`${selectionRefKey(ex)}:${idx}`}
                        className="flex items-center justify-between gap-3 rounded-xl border border-line/75 bg-raised/80 px-3.5 py-2.5"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="rounded bg-cyber-soft px-1.5 py-0.5 font-mono text-[10px] font-semibold text-cyber-text">
                              {compiled?.callsign ?? `EXEC-${idx + 1}`}
                            </span>
                            <span className="truncate text-xs font-semibold text-fg">
                              {compiled?.displayLabel ?? ex.modelId}
                            </span>
                          </div>
                          <div className="mt-1 flex items-center gap-2">
                            <input
                              type="text"
                              value={ex.role ?? compiled?.role ?? ""}
                              onChange={(e) => controller.updateOrchestratorExecutor(idx, { role: e.currentTarget.value })}
                              aria-label={`Role for ${compiled?.callsign ?? ex.modelId}`}
                              placeholder="Auto-assigned role"
                              className="h-6 min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-1 text-xs text-muted outline-none hover:border-line/70 focus:border-brand-line focus:bg-sunken focus:text-fg"
                            />
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            disabled={!canCycleMode}
                            onClick={() =>
                              cycleExecutorMode(
                                idx,
                                mode,
                                compiled?.profile.supportsTools ?? true,
                                compiled?.profile.tier === "visual",
                              )
                            }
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
                            aria-label={`Remove executor ${idx + 1}`}
                            onClick={() => controller.removeOrchestratorExecutor(idx)}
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
            {blueprint && blueprint.synergies.length > 0 ? (
              <div className="flex flex-col gap-2">
                <span className="font-mono text-[10.5px] font-semibold tracking-[0.08em] text-subtle uppercase">
                  Emergent Synergy Mechanics Active
                </span>
                <div className="flex flex-col gap-2">
                  {blueprint.synergies.map((syn) => (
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
            {blueprint && blueprint.warnings.length > 0 ? (
              <div className="flex flex-col gap-1.5 rounded-xl border border-warn-line/55 bg-warn-soft/50 px-3.5 py-3">
                {blueprint.warnings.map((w) => (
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
            {blueprint ? (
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
                    {blueprint.compiledSystemBriefing}
                  </pre>
                ) : null}
              </div>
            ) : null}
          </div>
        </section>
      </div>

      {/* Clean Spacious Footer */}
      <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-line/80 bg-sunken/40 px-6 py-3.5">
        <div className="flex items-center gap-2 text-xs text-muted">
          {blueprint ? (
            <>
              <span className="size-2 rounded-full bg-brand" aria-hidden="true" />
              <span>
                <strong>{blueprint.orchestrator.displayLabel}</strong> leading{" "}
                <strong>{blueprint.executors.length}</strong> executor{blueprint.executors.length === 1 ? "" : "s"} ·{" "}
                {blueprint.topologyName}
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
    </Modal>
  );
}
