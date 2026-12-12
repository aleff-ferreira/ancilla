import { useId, useMemo } from "react";
import { useApp, useController } from "../../app/context.js";
import { ORCHESTRATOR_STRATEGIES, selectionRefKey } from "../../model/orchestrator.js";
import { providerBadgeName } from "../../model/models.js";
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

interface ExecutorItem {
  key: string;
  idx: number;
  label: string;
  shortMode: string;
  tone: ModeTone;
  title: string;
}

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
 * Precision SVG Synaptic-Transistor Conduit Bus connecting the central Lead Nucleus directly
 * to 1 or 2 specialist nodes on either the left or right hemisphere.
 *
 * Geometry is locked to exact chip centers (single-row y=17; two-row y=17 and y=61 on a 78px
 * stack = 34px + 10px + 34px, with Lead centered at y=39). Every trace originates at the Lead
 * port, switches through a micro-transistor gate diamond, and terminates flush into the chip's
 * synaptic receptor pin — zero CSS seams, zero floating bridges, zero crossing gaps.
 */
function SynapseBranchBus({
  side,
  twoRow,
  topTone,
  bottomTone,
  hasBottomActive,
  empty = false,
}: {
  side: "left" | "right";
  twoRow: boolean;
  topTone: ModeTone;
  bottomTone: ModeTone | null;
  hasBottomActive: boolean;
  empty?: boolean;
}) {
  const rawUid = useId();
  const uid = rawUid.replace(/[^a-zA-Z0-9_-]/g, "") || "sbus";
  const topGradId = `orch-sb-t-${uid}`;
  const botGradId = `orch-sb-b-${uid}`;
  const glowId = `orch-sb-g-${uid}`;

  const topColor = modeStrokeVar(topTone);
  const botColor = bottomTone ? modeStrokeVar(bottomTone) : "var(--border-strong)";

  if (empty) {
    return (
      <svg
        viewBox="0 0 48 34"
        fill="none"
        aria-hidden="true"
        className="orch-flow-bus orch-synapse-bus hidden h-[34px] w-[48px] shrink-0 overflow-visible @min-[620px]:block"
      >
        <path
          d="M 0 17 L 18 17 L 24 17 L 48 17"
          stroke="var(--border-strong)"
          strokeWidth="1.25"
          strokeDasharray="3 4"
          strokeLinecap="round"
        />
        <rect
          x="21.5"
          y="14.5"
          width="5"
          height="5"
          rx="1"
          transform="rotate(45 24 17)"
          fill="var(--bg-raised)"
          stroke="var(--border-strong)"
          strokeWidth="1.1"
        />
      </svg>
    );
  }

  // Signal direction always radiates OUTWARD from the Lead Nucleus toward the specialist chip.
  const isLeft = side === "left";
  const leadX = isLeft ? 48 : 0;
  const chipX = isLeft ? 0 : 48;
  const gateX = isLeft ? 32 : 16;

  if (!twoRow) {
    // Exact height 34px -> single-row chip center is y=17
    const mainPath = `M ${leadX} 17 L ${gateX} 17 C ${isLeft ? 20 : 28} 17, ${isLeft ? 12 : 36} 17, ${chipX} 17`;
    const pcbSubPath = isLeft
      ? "M 46 20 L 34 20 L 29 17 L 2 17"
      : "M 2 20 L 14 20 L 19 17 L 46 17";
    const durOut = isLeft ? "1.62s" : "1.84s";
    const beginOut = isLeft ? "0.18s" : "0s";
    const durBack = isLeft ? "2.85s" : "3.15s";

    return (
      <svg
        viewBox="0 0 48 34"
        fill="none"
        aria-hidden="true"
        data-bus-side={side}
        className="orch-flow-bus orch-synapse-bus hidden h-[34px] w-[48px] shrink-0 overflow-visible @min-[620px]:block"
      >
        <defs>
          <linearGradient id={topGradId} x1={leadX} y1="17" x2={chipX} y2="17" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--brand)" />
            <stop offset="52%" stopColor="var(--cyber)" />
            <stop offset="100%" stopColor={topColor} />
          </linearGradient>
          <filter id={glowId} x="-50%" y="-60%" width="200%" height="220%">
            <feGaussianBlur stdDeviation="2" result="b" />
            <feMerge>
              <feMergeNode in="b" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>

        {/* Optical bloom under-trace */}
        <path d={mainPath} stroke={`url(#${topGradId})`} strokeWidth="5.2" strokeOpacity="0.16" strokeLinecap="round" />
        {/* Precision 45°-beveled secondary silicon micro-trace */}
        <path d={pcbSubPath} stroke="var(--cyber)" strokeWidth="0.7" strokeOpacity="0.28" strokeLinecap="round" strokeLinejoin="round" />
        {/* Conductive axon substrate */}
        <path d={mainPath} stroke={`url(#${topGradId})`} strokeWidth="1.2" strokeOpacity="0.68" strokeLinecap="round" />
        {/* Live flowing synaptic current stream */}
        <path d={mainPath} stroke={`url(#${topGradId})`} strokeWidth="1.75" strokeLinecap="round" className="orch-elec-stream" />

        {/* Micro-transistor switching gate via */}
        <rect
          x={gateX - 2.6}
          y={17 - 2.6}
          width="5.2"
          height="5.2"
          rx="1"
          transform={`rotate(45 ${gateX} 17)`}
          fill="var(--bg-raised)"
          stroke="var(--cyber)"
          strokeWidth="1.15"
          className="orch-transistor-via"
        />
        <circle cx={gateX} cy="17" r="1.2" fill="var(--orbit-crest)" className="orch-spark-node" />

        {/* Outbound action-potential photon (Lead -> Specialist) */}
        <circle
          r="2.4"
          fill="var(--photon-core)"
          stroke="var(--cyber)"
          strokeWidth="0.85"
          opacity="0"
          filter={`url(#${glowId})`}
          className="orch-photon-packet"
        >
          <animateMotion dur={durOut} begin={beginOut} repeatCount="indefinite" path={mainPath} />
          <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.12;0.86;1" dur={durOut} begin={beginOut} repeatCount="indefinite" />
        </circle>

        {/* Subtle return synthesis echo (Specialist -> Lead) */}
        <circle r="1.45" fill={topColor} opacity="0" className="orch-photon-packet">
          <animateMotion
            dur={durBack}
            begin="0.9s"
            repeatCount="indefinite"
            calcMode="linear"
            keyPoints="1;0"
            keyTimes="0;1"
            path={mainPath}
          />
          <animate attributeName="opacity" values="0;0.82;0.82;0" keyTimes="0;0.14;0.86;1" dur={durBack} begin="0.9s" repeatCount="indefinite" />
        </circle>
      </svg>
    );
  }

  // Two-row bilateral fanout: exact height 78px (top chip center y=17, Lead center y=39, bottom chip center y=61)
  const ctrl1X = isLeft ? 21 : 27;
  const ctrl2X = isLeft ? 21 : 27;
  const upperPath = `M ${leadX} 39 L ${gateX} 39 C ${ctrl1X} 39, ${ctrl2X} 17, ${chipX} 17`;
  const lowerPath = `M ${leadX} 39 L ${gateX} 39 C ${ctrl1X} 39, ${ctrl2X} 61, ${chipX} 61`;

  // Delicate parallel 45°-chamfered microprocessor silicon traces framing the organic axon curves
  const upperPcb = isLeft
    ? "M 46 36 L 35 36 L 21 20 L 2 20"
    : "M 2 36 L 13 36 L 27 20 L 46 20";
  const lowerPcb = isLeft
    ? "M 46 42 L 35 42 L 21 58 L 2 58"
    : "M 2 42 L 13 42 L 27 58 L 46 58";

  const durTop = isLeft ? "1.68s" : "1.82s";
  const durBot = isLeft ? "2.06s" : "1.94s";
  const beginTop = isLeft ? "0.14s" : "0s";
  const beginBot = isLeft ? "0.62s" : "0.44s";

  return (
    <svg
      viewBox="0 0 48 78"
      fill="none"
      aria-hidden="true"
      data-bus-side={side}
      className="orch-flow-bus orch-synapse-bus hidden h-[78px] w-[48px] shrink-0 overflow-visible @min-[620px]:block"
    >
      <defs>
        <linearGradient id={topGradId} x1={leadX} y1="39" x2={chipX} y2="17" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--brand)" />
          <stop offset="50%" stopColor="var(--cyber)" />
          <stop offset="100%" stopColor={topColor} />
        </linearGradient>
        <linearGradient id={botGradId} x1={leadX} y1="39" x2={chipX} y2="61" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--brand)" />
          <stop offset="50%" stopColor="var(--cyber)" />
          <stop offset="100%" stopColor={botColor} />
        </linearGradient>
        <filter id={glowId} x="-40%" y="-40%" width="180%" height="180%">
          <feGaussianBlur stdDeviation="2" result="b" />
          <feMerge>
            <feMergeNode in="b" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>

      {/* Precision 45°-beveled secondary PCB traces */}
      <path d={upperPcb} stroke="var(--cyber)" strokeWidth="0.7" strokeOpacity="0.24" strokeLinecap="round" strokeLinejoin="round" />
      {hasBottomActive ? (
        <path d={lowerPcb} stroke="var(--brand)" strokeWidth="0.7" strokeOpacity="0.24" strokeLinecap="round" strokeLinejoin="round" />
      ) : null}

      {/* Upper active synaptic conduit */}
      <path d={upperPath} stroke={`url(#${topGradId})`} strokeWidth="5" strokeOpacity="0.16" strokeLinecap="round" />
      <path d={upperPath} stroke={`url(#${topGradId})`} strokeWidth="1.2" strokeOpacity="0.68" strokeLinecap="round" />
      <path d={upperPath} stroke={`url(#${topGradId})`} strokeWidth="1.75" strokeLinecap="round" className="orch-elec-stream" />

      {/* Lower synaptic conduit (active or quiet dashed standby trace to +Add) */}
      {hasBottomActive ? (
        <>
          <path d={lowerPath} stroke={`url(#${botGradId})`} strokeWidth="5" strokeOpacity="0.16" strokeLinecap="round" />
          <path d={lowerPath} stroke={`url(#${botGradId})`} strokeWidth="1.2" strokeOpacity="0.68" strokeLinecap="round" />
          <path
            d={lowerPath}
            stroke={`url(#${botGradId})`}
            strokeWidth="1.75"
            strokeLinecap="round"
            className="orch-elec-stream orch-elec-stream-alt"
          />
        </>
      ) : (
        <path
          d={lowerPath}
          stroke="var(--border-strong)"
          strokeWidth="1.15"
          strokeOpacity="0.52"
          strokeDasharray="2.5 3.5"
          strokeLinecap="round"
        />
      )}

      {/* Micro-transistor bifurcation gate diamond */}
      <rect
        x={gateX - 3}
        y={39 - 3}
        width="6"
        height="6"
        rx="1.1"
        transform={`rotate(45 ${gateX} 39)`}
        fill="var(--bg-raised)"
        stroke="var(--cyber)"
        strokeWidth="1.2"
        className="orch-transistor-via"
      />
      <circle cx={gateX} cy="39" r="1.35" fill="var(--orbit-crest)" filter={`url(#${glowId})`} className="orch-spark-node" />

      {/* Outbound action-potential charge packets (Lead -> Top & Bottom Specialists) */}
      <circle
        r="2.45"
        fill="var(--photon-core)"
        stroke="var(--cyber)"
        strokeWidth="0.85"
        opacity="0"
        filter={`url(#${glowId})`}
        className="orch-photon-packet"
      >
        <animateMotion dur={durTop} begin={beginTop} repeatCount="indefinite" path={upperPath} />
        <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.1;0.88;1" dur={durTop} begin={beginTop} repeatCount="indefinite" />
      </circle>

      {hasBottomActive ? (
        <circle
          r="2.45"
          fill="var(--photon-core)"
          stroke="var(--cyber)"
          strokeWidth="0.85"
          opacity="0"
          filter={`url(#${glowId})`}
          className="orch-photon-packet"
        >
          <animateMotion dur={durBot} begin={beginBot} repeatCount="indefinite" path={lowerPath} />
          <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.1;0.88;1" dur={durBot} begin={beginBot} repeatCount="indefinite" />
        </circle>
      ) : null}

      {/* Return synthesis echoes (Specialists -> Lead) */}
      <circle r="1.45" fill={topColor} opacity="0" className="orch-photon-packet">
        <animateMotion
          dur="2.95s"
          begin={isLeft ? "1.25s" : "0.95s"}
          repeatCount="indefinite"
          calcMode="linear"
          keyPoints="1;0"
          keyTimes="0;1"
          path={upperPath}
        />
        <animate
          attributeName="opacity"
          values="0;0.84;0.84;0"
          keyTimes="0;0.12;0.88;1"
          dur="2.95s"
          begin={isLeft ? "1.25s" : "0.95s"}
          repeatCount="indefinite"
        />
      </circle>

      {hasBottomActive ? (
        <circle r="1.45" fill={botColor} opacity="0" className="orch-photon-packet">
          <animateMotion
            dur="3.35s"
            begin={isLeft ? "1.75s" : "1.45s"}
            repeatCount="indefinite"
            calcMode="linear"
            keyPoints="1;0"
            keyTimes="0;1"
            path={lowerPath}
          />
          <animate
            attributeName="opacity"
            values="0;0.84;0.84;0"
            keyTimes="0;0.12;0.88;1"
            dur="3.35s"
            begin={isLeft ? "1.75s" : "1.45s"}
            repeatCount="indefinite"
          />
        </circle>
      ) : null}
    </svg>
  );
}

/**
 * Compact vertical synaptic-transistor cascade bus shown below 620px (e.g. split-pane desktop
 * with sidebar + monitor open, or narrow viewports), firing clean beveled neural pathways
 * from the Lead down to the responsive specialist grid with zero squishing.
 */
function VerticalSynapticBus({
  leftTone,
  rightTone,
  hasTwoCols,
  className,
}: {
  leftTone: ModeTone;
  rightTone: ModeTone | null;
  hasTwoCols: boolean;
  className?: string;
}) {
  const rawUid = useId();
  const uid = rawUid.replace(/[^a-zA-Z0-9_-]/g, "") || "vbus";
  const gradId = `orch-vbus-g-${uid}`;
  const leftPath = hasTwoCols ? "M 140 2 L 140 11 C 140 17, 70 15, 70 26" : "M 140 2 L 140 26";
  const rightPath = "M 140 2 L 140 11 C 140 17, 210 15, 210 26";

  return (
    <svg
      viewBox="0 0 280 28"
      preserveAspectRatio="none"
      fill="none"
      aria-hidden="true"
      data-vertical-cols={hasTwoCols ? "2" : "1"}
      className={cn("orch-flow-bus-vertical h-[24px] w-full overflow-visible", className ?? "block @min-[620px]:hidden")}
    >
      <defs>
        <linearGradient id={gradId} x1="140" y1="2" x2="140" y2="26" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--brand)" />
          <stop offset="100%" stopColor="var(--cyber)" />
        </linearGradient>
      </defs>
      <path d={leftPath} stroke={`url(#${gradId})`} strokeWidth="4" strokeOpacity="0.16" strokeLinecap="round" />
      <path d={leftPath} stroke={modeStrokeVar(leftTone)} strokeWidth="1.25" strokeOpacity="0.45" strokeLinecap="round" />
      <path d={leftPath} stroke={modeStrokeVar(leftTone)} strokeWidth="1.5" strokeLinecap="round" className="orch-elec-stream" />
      <circle r="2.2" fill="var(--photon-core)" stroke="var(--cyber)" strokeWidth="0.7" opacity="0" className="orch-photon-packet">
        <animateMotion dur="1.55s" repeatCount="indefinite" path={leftPath} />
        <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.14;0.86;1" dur="1.55s" repeatCount="indefinite" />
      </circle>
      <circle cx={hasTwoCols ? 70 : 140} cy="26" r="2.1" fill={modeStrokeVar(leftTone)} />
      {hasTwoCols && rightTone ? (
        <>
          <path d={rightPath} stroke={`url(#${gradId})`} strokeWidth="4" strokeOpacity="0.16" strokeLinecap="round" />
          <path d={rightPath} stroke={modeStrokeVar(rightTone)} strokeWidth="1.25" strokeOpacity="0.45" strokeLinecap="round" />
          <path d={rightPath} stroke={modeStrokeVar(rightTone)} strokeWidth="1.5" strokeLinecap="round" className="orch-elec-stream orch-elec-stream-alt" />
          <circle r="2.2" fill="var(--photon-core)" stroke="var(--cyber)" strokeWidth="0.7" opacity="0" className="orch-photon-packet">
            <animateMotion dur="1.78s" begin="0.45s" repeatCount="indefinite" path={rightPath} />
            <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.14;0.86;1" dur="1.78s" begin="0.45s" repeatCount="indefinite" />
          </circle>
          <circle cx="210" cy="26" r="2.1" fill={modeStrokeVar(rightTone)} />
        </>
      ) : null}
      <rect
        x="137.4"
        y="8.4"
        width="5.2"
        height="5.2"
        rx="1"
        transform="rotate(45 140 11)"
        fill="var(--bg-raised)"
        stroke="var(--cyber)"
        strokeWidth="1.15"
        className="orch-transistor-via"
      />
      <circle cx="140" cy="2" r="2.3" fill="var(--brand)" className="orch-spark-node" />
    </svg>
  );
}

function ExecutorChipNode({
  item,
  portSide,
  onRemove,
  className,
}: {
  item: ExecutorItem;
  portSide: "left" | "right";
  onRemove: (idx: number) => void;
  className?: string;
}) {
  return (
    <span
      data-mode-tone={item.tone}
      data-port-side={portSide}
      className={cn(
        "orch-exec-node group relative inline-flex h-[34px] min-w-0 items-center gap-1.5 rounded-xl border border-line/75 bg-raised/90 px-2.5 text-xs transition-[border-color,background-color,box-shadow] duration-150",
        className,
      )}
      title={item.title}
    >
      {/* Docked synaptic receptor pin positioned flush on the border facing the SVG conduit */}
      <span
        aria-hidden="true"
        className={cn(
          "orch-exec-port hidden @min-[620px]:block",
          portSide === "right" ? "orch-port-right" : "orch-port-left",
        )}
      />
      {/* Compact internal tone indicator dot for narrow grid layout (< 620px) */}
      <span className="orch-exec-dot shrink-0 @min-[620px]:hidden" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate font-medium tracking-[-0.005em] text-fg/95">{item.label}</span>
      <span className="orch-mode-pill shrink-0 rounded-md px-1.5 py-px font-mono text-[9.5px] font-medium">
        {item.shortMode}
      </span>
      <button
        type="button"
        aria-label={`Remove ${item.label}`}
        onClick={() => onRemove(item.idx)}
        className="inline-flex size-4 shrink-0 items-center justify-center rounded-md text-subtle/60 transition-colors hover:bg-hover hover:text-fg group-hover:text-subtle"
      >
        <XIcon size={10} />
      </button>
    </span>
  );
}

/**
 * Bilateral Synaptic-Transistor Flow strip mounted inside the Composer when Orchestrator Mode is armed.
 * Places the Lead Coordinator Nucleus at the luminous center radiating seamless SVG neural-transistor
 * conduits symmetrically to parallel specialist hemispheres — zero inter-card seam hacks, zero clutter,
 * and container-query responsive down to narrow split-pane widths.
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

  const executorItems: ExecutorItem[] = visibleExecutors.map((ex, idx) => {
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

  const count = executorItems.length;
  const isBilateral = count >= 2;
  const twoRow = count >= 3;
  const crossVerified = Boolean(blueprint?.capabilities.hasCrossFamilyVerification);
  const removeExecutor = (idx: number) => controller.removeOrchestratorExecutor(idx);
  const openStudio = () => controller.setOrchestratorStudioOpen(true);

  const leadNucleus = (
    <button
      type="button"
      onClick={openStudio}
      className={cn(
        "orch-flow-lead group relative flex shrink-0 items-center gap-2 rounded-xl border border-brand-line/65 bg-raised/95 px-2.5 text-left transition-[border-color,box-shadow] duration-200 hover:border-brand",
        twoRow ? "py-2 @min-[620px]:w-[172px]" : "h-[36px] @min-[620px]:max-w-[196px]",
      )}
      title="Click to change Orchestrator Lead model"
    >
      {/* Glowing left & right synaptic emitter pins docked on Lead Nucleus edges */}
      {isBilateral ? (
        <span aria-hidden="true" className="orch-lead-port orch-lead-port-l hidden @min-[620px]:block" />
      ) : null}
      <span aria-hidden="true" className="orch-lead-port orch-lead-port-r hidden @min-[620px]:block" />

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
  );

  return (
    <div
      className="orchestrator-bar @container flex flex-col gap-2 border-b border-line/60 px-3.5 pt-2.5 pb-2.5"
      data-orchestrator-bar="true"
    >
      {/* Quiet, focused header row: essential topology left, compact controls right */}
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
          <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[10px] font-semibold tracking-[0.12em] text-brand-text uppercase">
            <span className="orchestrator-pulse-dot size-1.5 rounded-full bg-brand" aria-hidden="true" />
            Orchestrator
          </span>

          {blueprint ? (
            <button
              type="button"
              onClick={openStudio}
              className="hidden h-[22px] min-w-0 items-center gap-1.5 overflow-hidden rounded-full border border-cyber-line/40 bg-cyber-soft/45 px-2 font-mono text-[10px] font-medium text-fg/90 transition-colors hover:border-cyber/75 hover:bg-cyber-soft/75 @min-[440px]:inline-flex"
              title={`${blueprint.topologyName} (${strategyLabel} · ${draft.verificationPolicy}) — ${blueprint.topologySummary}`}
            >
              <TreeStructureIcon size={11} className="shrink-0 text-cyber-text" />
              <span className="min-w-0 truncate">{blueprint.topologyName}</span>
              {blueprint.synergies.length > 0 ? (
                <span className="hidden shrink-0 rounded-full bg-brand-soft/90 px-1.5 py-px text-[9.5px] font-semibold text-brand-text tabular-nums @min-[560px]:inline-flex">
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
              className="hidden shrink-0 items-center gap-1 rounded-full bg-ok-soft/50 px-1.5 py-0.5 font-mono text-[9.5px] font-medium text-ok-text @min-[680px]:inline-flex"
              title={`${blueprint.distinctFamilyCount} distinct model families independently cross-verify results`}
            >
              <ShieldCheckIcon size={10} />
              <span>{blueprint.distinctFamilyCount}× verified</span>
            </span>
          ) : null}

          {hiddenExecutorCount > 0 ? (
            <button
              type="button"
              onClick={openStudio}
              className="inline-flex h-[22px] shrink-0 items-center rounded-full border border-cyber-line/50 bg-cyber-soft/60 px-2 font-mono text-[10px] font-medium text-cyber-text transition-colors hover:border-cyber"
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
                  className="inline-flex h-[25px] items-center gap-1 rounded-lg border border-transparent px-2 text-[11.5px] font-medium text-muted transition-colors hover:border-line/70 hover:bg-hover hover:text-fg"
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

          {count >= 2 && count !== 3 ? (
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
            <span className="hidden @min-[540px]:inline">Configure Ensemble</span>
            <span className="@min-[540px]:hidden">Studio</span>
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

      {/* Synaptic-Transistor Emergence Stage */}
      {count === 0 ? (
        <div className="orch-flow-stage flex flex-col gap-0 @min-[620px]:flex-row @min-[620px]:items-center">
          {leadNucleus}
          <SynapseBranchBus side="right" twoRow={false} topTone="read" bottomTone={null} hasBottomActive={false} empty />
          <button
            type="button"
            onClick={openStudio}
            className="mt-2 inline-flex h-[34px] items-center gap-1.5 rounded-xl border border-dashed border-line-strong/75 bg-raised/40 px-3 text-xs text-muted transition-colors hover:border-cyber hover:text-fg @min-[620px]:mt-0"
          >
            <PlusIcon size={12} />
            <span>Add Executor models…</span>
          </button>
        </div>
      ) : count === 1 ? (
        <div className="orch-flow-stage flex flex-col gap-0 @min-[620px]:flex-row @min-[620px]:items-center">
          {leadNucleus}
          <SynapseBranchBus side="right" twoRow={false} topTone={executorItems[0]!.tone} bottomTone={null} hasBottomActive={false} />
          <VerticalSynapticBus leftTone={executorItems[0]!.tone} rightTone={null} hasTwoCols={false} />
          <div className="orch-flow-execs grid min-w-0 flex-1 grid-cols-1 items-center gap-1.5 @min-[620px]:grid-cols-[minmax(0,1fr)_auto]">
            <ExecutorChipNode item={executorItems[0]!} portSide="left" onRemove={removeExecutor} />
            <button
              type="button"
              onClick={openStudio}
              className="hidden h-[34px] items-center justify-center gap-1 rounded-xl border border-dashed border-line-strong/65 bg-transparent px-2.5 text-xs text-subtle transition-colors hover:border-cyber/70 hover:bg-hover/70 hover:text-fg @min-[620px]:inline-flex"
              title="Add another Executor model"
            >
              <PlusIcon size={11} />
              <span>Add</span>
            </button>
          </div>
        </div>
      ) : count === 2 ? (
        /* 2 executors: true 50/50 bilateral horizontal symmetry [Exec 1] <-- [LEAD] --> [Exec 2] on >= 620px,
           with geometry-matched vertical cascade below 620px (2-col @ 420-619px, 1-col @ < 420px). */
        <div className="orch-flow-stage flex flex-col gap-0 @min-[620px]:flex-row @min-[620px]:items-center">
          {/* Desktop Left Hemisphere (hidden < 620px) */}
          <div className="hidden min-w-0 flex-1 @min-[620px]:flex @min-[620px]:items-center">
            <ExecutorChipNode item={executorItems[0]!} portSide="right" onRemove={removeExecutor} className="flex-1" />
            <SynapseBranchBus side="left" twoRow={false} topTone={executorItems[0]!.tone} bottomTone={null} hasBottomActive={false} />
          </div>

          {/* Center Lead Coordinator Nucleus */}
          {leadNucleus}

          {/* Desktop Right Hemisphere (hidden < 620px) */}
          <div className="hidden min-w-0 flex-1 @min-[620px]:flex @min-[620px]:items-center">
            <SynapseBranchBus side="right" twoRow={false} topTone={executorItems[1]!.tone} bottomTone={null} hasBottomActive={false} />
            <ExecutorChipNode item={executorItems[1]!} portSide="left" onRemove={removeExecutor} className="flex-1" />
          </div>

          {/* Narrow / Split-Pane Vertical Cascade (< 620px, switches 1-branch < 420px vs 2-branch 420-619px) */}
          <VerticalSynapticBus
            leftTone={executorItems[0]!.tone}
            rightTone={null}
            hasTwoCols={false}
            className="block @min-[420px]:hidden"
          />
          <VerticalSynapticBus
            leftTone={executorItems[0]!.tone}
            rightTone={executorItems[1]!.tone}
            hasTwoCols
            className="hidden @min-[420px]:block @min-[620px]:hidden"
          />
          <div className="orch-flow-execs grid min-w-0 grid-cols-1 gap-1.5 @min-[420px]:grid-cols-2 @min-[620px]:hidden">
            <ExecutorChipNode item={executorItems[0]!} portSide="left" onRemove={removeExecutor} />
            <ExecutorChipNode item={executorItems[1]!} portSide="left" onRemove={removeExecutor} />
          </div>
        </div>
      ) : (
        /* 3-4+ executors: Balanced Bilateral Neural Butterfly — [Col L] <-- [LEAD] --> [Col R] on >= 620px.
           Every specialist connects directly from the Lead Nucleus through a dedicated seamless SVG conduit. */
        <div className="orch-flow-stage flex flex-col gap-0 @min-[620px]:flex-row @min-[620px]:items-center">
          {/* Desktop Left Hemisphere: Exec 0 & Exec 2 -> Left Synaptic Bus */}
          <div className="hidden min-w-0 flex-1 @min-[620px]:flex @min-[620px]:items-center">
            <div className="flex min-w-0 flex-1 flex-col gap-[10px]">
              <ExecutorChipNode item={executorItems[0]!} portSide="right" onRemove={removeExecutor} />
              <ExecutorChipNode item={executorItems[2]!} portSide="right" onRemove={removeExecutor} />
            </div>
            <SynapseBranchBus
              side="left"
              twoRow
              topTone={executorItems[0]!.tone}
              bottomTone={executorItems[2]!.tone}
              hasBottomActive
            />
          </div>

          {/* Center Lead Coordinator Nucleus */}
          {leadNucleus}

          {/* Desktop Right Hemisphere: Right Synaptic Bus -> Exec 1 & Exec 3 (or +Add) */}
          <div className="hidden min-w-0 flex-1 @min-[620px]:flex @min-[620px]:items-center">
            <SynapseBranchBus
              side="right"
              twoRow
              topTone={executorItems[1]!.tone}
              bottomTone={executorItems[3]?.tone ?? null}
              hasBottomActive={Boolean(executorItems[3])}
            />
            <div className="flex min-w-0 flex-1 flex-col gap-[10px]">
              <ExecutorChipNode item={executorItems[1]!} portSide="left" onRemove={removeExecutor} />
              {executorItems[3] ? (
                <ExecutorChipNode item={executorItems[3]!} portSide="left" onRemove={removeExecutor} />
              ) : (
                <button
                  type="button"
                  onClick={openStudio}
                  className="inline-flex h-[34px] items-center justify-center gap-1.5 rounded-xl border border-dashed border-line-strong/65 bg-transparent px-2.5 text-xs text-subtle transition-colors hover:border-cyber/70 hover:bg-hover/70 hover:text-fg"
                  title="Add another Executor model"
                >
                  <PlusIcon size={11} />
                  <span>Add specialist</span>
                </button>
              )}
            </div>
          </div>

          {/* Narrow / Split-Pane Vertical Cascade (< 620px, geometry-matched 1-branch < 420px vs 2-branch 420-619px) */}
          <VerticalSynapticBus
            leftTone={executorItems[0]!.tone}
            rightTone={null}
            hasTwoCols={false}
            className="block @min-[420px]:hidden"
          />
          <VerticalSynapticBus
            leftTone={executorItems[0]!.tone}
            rightTone={executorItems[1]!.tone}
            hasTwoCols
            className="hidden @min-[420px]:block @min-[620px]:hidden"
          />
          <div className="orch-flow-execs grid min-w-0 grid-cols-1 gap-1.5 @min-[420px]:grid-cols-2 @min-[620px]:hidden">
            {executorItems.map((item) => (
              <ExecutorChipNode key={item.key} item={item} portSide="left" onRemove={removeExecutor} />
            ))}
            {count === 3 ? (
              <button
                type="button"
                onClick={openStudio}
                className="inline-flex h-[34px] items-center justify-center gap-1.5 rounded-xl border border-dashed border-line-strong/65 bg-transparent px-2.5 text-xs text-subtle transition-colors hover:border-cyber/70 hover:bg-hover/70 hover:text-fg"
                title="Add another Executor model"
              >
                <PlusIcon size={11} />
                <span>Add specialist</span>
              </button>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
