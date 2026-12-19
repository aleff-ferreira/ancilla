import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ORCHESTRATOR_STRATEGIES,
  ensembleFromBlueprint,
  shortExecutionModeLabel,
  type ResolvedOrchestratorEnsemble,
} from "../../model/orchestrator.js";
import {
  ProceduralCanvas,
  drawSynapticField2D,
  isDarkThemeActive,
  useReducedMotionPreference,
  useRenderCapabilities,
  type ConduitTone,
  type ProceduralCanvasFrame,
  type SynapticBridgeItem,
  type SynapticConduitItem,
  type SynapticNodeItem,
} from "../../rendering/index.js";
import type {
  OrchestratorExecutorMode,
  OrchestratorTeamBlueprint,
} from "../../types.js";
import { cn } from "../ui/primitives.js";

function modeToneFor(mode: OrchestratorExecutorMode): ConduitTone {
  switch (mode) {
    case "visual":
      return "warn";
    case "pure-inference":
      return "ion";
    case "workspace-write":
      return "brand";
    default:
      return "cyber";
  }
}

function modeColorVar(mode: OrchestratorExecutorMode): string {
  switch (mode) {
    case "visual":
      return "var(--warn)";
    case "pure-inference":
      return "var(--ion)";
    case "workspace-write":
      return "var(--brand)";
    default:
      return "var(--cyber)";
  }
}

function modeBadgeStyle(mode: OrchestratorExecutorMode): string {
  switch (mode) {
    case "visual":
      return "bg-warn-soft/85 text-warn-text";
    case "pure-inference":
      return "bg-ion-soft/85 text-ion-text";
    case "workspace-write":
      return "bg-brand-soft/85 text-brand-text";
    default:
      return "bg-cyber-soft/85 text-cyber-text";
  }
}

function modeBorderStyle(mode: OrchestratorExecutorMode): string {
  switch (mode) {
    case "visual":
      return "border-warn-line/80";
    case "pure-inference":
      return "border-ion-line/80";
    case "workspace-write":
      return "border-brand-line/80";
    default:
      return "border-cyber-line/80";
  }
}

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

interface TopologyCanvasLayout {
  readonly conduits: readonly SynapticConduitItem[];
  readonly nodes: readonly SynapticNodeItem[];
  readonly bridges: readonly SynapticBridgeItem[];
}

/**
 * Unified Left-to-Right Living Neural Topology Graph illustrating the configured blueprint flow:
 *   [LEAD CORE] ---> [ALL 1..8 SELECTED EXECUTORS in exact user roster order] ---> [EMERGENCE Synthesis]
 *
 * Uses a hybrid ProceduralCanvas (Canvas2D optical conduits & Fresnel terminals via RenderScheduler)
 * layered cleanly behind crisp DOM node cards for zero SVG blur/SMIL overhead and collision-free typography.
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
  const reducedMotion = useReducedMotionPreference();
  const capabilities = useRenderCapabilities();
  const resolved = ensemble ?? (blueprint ? ensembleFromBlueprint(blueprint) : null);

  const stageRef = useRef<HTMLDivElement>(null);
  const leadRef = useRef<HTMLDivElement>(null);
  const synthRef = useRef<HTMLDivElement>(null);
  const execRefs = useRef<Array<HTMLDivElement | null>>([]);
  const layoutRef = useRef<TopologyCanvasLayout>({ conduits: [], nodes: [], bridges: [] });
  const [staticRedrawTick, setStaticRedrawTick] = useState(0);

  const execs = resolved?.executors ?? [];
  const count = execs.length;
  const dense = count >= 6;
  const execSignature = execs.map((e) => `${e.key}:${e.executionMode}:${e.family}`).join("|");

  const measureGeometry = useCallback(() => {
    const stageEl = stageRef.current;
    const leadEl = leadRef.current;
    const synthEl = synthRef.current;
    if (!stageEl || !leadEl || !synthEl) return;

    const stageBox = stageEl.getBoundingClientRect();
    if (stageBox.width <= 0 || stageBox.height <= 0) return;

    const leadBox = leadEl.getBoundingClientRect();
    const synthBox = synthEl.getBoundingClientRect();
    const leadPort = {
      x: leadBox.right - stageBox.left,
      y: leadBox.top + leadBox.height * 0.5 - stageBox.top,
    };
    const synthPort = {
      x: synthBox.left - stageBox.left,
      y: synthBox.top + synthBox.height * 0.5 - stageBox.top,
    };

    const conduits: SynapticConduitItem[] = [];
    const nodes: SynapticNodeItem[] = [
      { x: leadPort.x, y: leadPort.y, r: 2.8, tone: "brand", active: count > 0, halo: count > 0 },
      { x: synthPort.x, y: synthPort.y, r: 2.8, tone: count > 0 ? "ok" : "muted", active: count > 0, halo: count > 0 },
    ];
    const bridges: SynapticBridgeItem[] = [];
    const execBoxes: Array<{
      cx: number;
      top: number;
      bottom: number;
      leftX: number;
      rightX: number;
      midY: number;
      mode: OrchestratorExecutorMode;
      family: string;
    }> = [];

    const gateT = count === 1 ? 0.5 : 0.64;

    for (let i = 0; i < execs.length; i += 1) {
      const ex = execs[i]!;
      const el = execRefs.current[i];
      if (!el) continue;
      const box = el.getBoundingClientRect();
      const leftX = box.left - stageBox.left;
      const rightX = box.right - stageBox.left;
      const midY = box.top + box.height * 0.5 - stageBox.top;
      const tone = modeToneFor(ex.executionMode);

      execBoxes.push({
        cx: (leftX + rightX) * 0.5,
        top: box.top - stageBox.top,
        bottom: box.bottom - stageBox.top,
        leftX,
        rightX,
        midY,
        mode: ex.executionMode,
        family: ex.family,
      });

      nodes.push({ x: leftX, y: midY, r: 2.1, tone, active: true, halo: false });
      nodes.push({ x: rightX, y: midY, r: 2.1, tone, active: true, halo: false });

      conduits.push({
        from: leadPort,
        to: { x: leftX, y: midY },
        kind: "lead",
        tone,
        active: true,
        bidirectional: true,
        phaseOffset: i * 0.22,
        gateAt: gateT,
      });
      conduits.push({
        from: { x: rightX, y: midY },
        to: synthPort,
        kind: "synth",
        tone: "ok",
        active: true,
        phaseOffset: i * 0.22 + 0.38,
      });
    }

    for (let i = 0; i + 1 < execBoxes.length; i += 1) {
      const top = execBoxes[i]!;
      const bot = execBoxes[i + 1]!;
      if (top.mode === "visual" || bot.mode === "visual") continue;
      if (top.family === bot.family) continue;
      bridges.push({
        x1: top.cx,
        y1: top.bottom,
        x2: bot.cx,
        y2: bot.top,
        active: true,
        tone: "ok",
      });
    }

    layoutRef.current = { conduits, nodes, bridges };
  }, [count, execs]);

  useIsomorphicLayoutEffect(() => {
    measureGeometry();
    if (count === 0 || reducedMotion) {
      setStaticRedrawTick((n) => (n + 1) % 1000);
    }

    const stageEl = stageRef.current;
    if (!stageEl || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => {
      measureGeometry();
      if (count === 0 || reducedMotion) {
        setStaticRedrawTick((n) => (n + 1) % 1000);
      }
    });
    observer.observe(stageEl);
    return () => observer.disconnect();
  }, [measureGeometry, execSignature, count, reducedMotion]);

  const onDrawCanvas2D = useCallback(
    (ctx: CanvasRenderingContext2D, frame: ProceduralCanvasFrame) => {
      const { conduits, nodes, bridges } = layoutRef.current;
      drawSynapticField2D(ctx, {
        width: frame.width,
        height: frame.height,
        timeSec: frame.elapsedSec,
        conduits,
        nodes,
        bridges,
        darkTheme: isDarkThemeActive(),
        reducedMotion: frame.reducedMotion,
        showGrid: true,
        quality: frame.quality,
      });
    },
    [],
  );

  const resolvedStrategyShort = useMemo(
    () =>
      strategyLabel ??
      (resolved
        ? ORCHESTRATOR_STRATEGIES.find((s) => s.value === resolved.strategy)?.short ?? "Adaptive"
        : "Adaptive"),
    [resolved, strategyLabel],
  );

  if (!resolved) return null;

  const isAnimating = count > 0 && !reducedMotion;

  return (
    <div
      ref={stageRef}
      className="orchestrator-topology-stage @container relative overflow-hidden rounded-xl border border-line/70 bg-sunken/75 px-2.5 py-3 shadow-[var(--ao-contact)] sm:px-3"
      data-topology-orientation="left-to-right"
      data-topology-executor-count={count}
    >
      <ProceduralCanvas
        prefer2D
        active={isAnimating}
        priority={isAnimating ? 1 : (staticRedrawTick % 2) * 0.001}
        label={`Neural topology: ${resolved.lead.displayLabel} orchestrating ${count} executor model${count === 1 ? "" : "s"} into Synthesis`}
        onDrawCanvas2D={onDrawCanvas2D}
        className="pointer-events-none absolute inset-0 size-full"
      />

      {capabilities.tier === "static" && count > 0 ? (
        <svg
          aria-hidden="true"
          viewBox="0 0 580 120"
          preserveAspectRatio="none"
          className="pointer-events-none absolute inset-0 size-full opacity-45"
        >
          <line x1="120" y1="60" x2="460" y2="60" stroke="var(--cyber)" strokeWidth="1.2" strokeDasharray="3 4" />
        </svg>
      ) : null}

      <div className="relative z-[1] grid min-w-0 grid-cols-[minmax(76px,0.76fr)_minmax(132px,1.52fr)_minmax(72px,0.72fr)] items-center gap-2 @min-[360px]:grid-cols-[minmax(96px,0.8fr)_minmax(150px,1.48fr)_minmax(86px,0.72fr)] @min-[360px]:gap-3 sm:gap-5">
        {/* Left: Sculpted Silicon-Neural Lead Coordinator Nucleus */}
        <div
          ref={leadRef}
          title={`Orchestrator Lead: ${resolved.lead.displayLabel}`}
          className="relative min-w-0 overflow-hidden rounded-xl border border-brand-line/85 bg-raised/95 px-2 py-1.5 shadow-[var(--ao-contact)]"
        >
          <span
            aria-hidden="true"
            className="absolute top-1/2 right-0 size-2 translate-x-1/2 -translate-y-1/2 rounded-full border border-bg-raised bg-brand"
          />
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              aria-hidden="true"
              className="size-2 shrink-0 rounded-full bg-brand shadow-[0_0_6px_color-mix(in_oklch,var(--brand)_60%,transparent)]"
            />
            <span className="truncate font-mono text-[9px] font-bold tracking-[0.06em] text-brand-text uppercase">
              LEAD CORE
            </span>
          </div>
          <div className="mt-0.5 truncate pl-3 font-mono text-[10px] font-semibold text-fg">
            {resolved.lead.displayLabel}
          </div>
        </div>

        {/* Center: ALL Selected Executor Specialist Nodes (1..8 in exact user setup order) */}
        <div className="flex min-w-0 flex-col">
          <div className="mb-1.5 truncate text-center font-mono text-[8.5px] font-semibold tracking-[0.06em] whitespace-nowrap text-subtle uppercase">
            {count > 0 ? `ENSEMBLE SPECIALISTS (${count})` : "ENSEMBLE SPECIALISTS"}
          </div>
          {count === 0 ? (
            <div className="flex min-h-[42px] items-center justify-center rounded-lg border border-dashed border-line-strong/70 bg-raised/45 px-3 text-center text-[11px] text-subtle">
              Select 1+ Executor models on the left
            </div>
          ) : (
            <div className={cn("flex min-w-0 flex-col", dense ? "gap-1.5" : "gap-2")}>
              {execs.map((ex, idx) => {
                const stroke = modeColorVar(ex.executionMode);
                const shortMode = shortExecutionModeLabel(ex.executionMode);
                return (
                  <div
                    key={ex.key}
                    ref={(el) => {
                      execRefs.current[idx] = el;
                    }}
                    data-topology-node-callsign={ex.callsign}
                    title={`${ex.callsign} · ${ex.displayLabel} (${ex.role} · ${shortMode})`}
                    className={cn(
                      "relative min-w-0 overflow-hidden rounded-[9px] border bg-raised/95 px-2 shadow-[var(--ao-contact)]",
                      dense ? "py-1" : "py-1.5",
                      modeBorderStyle(ex.executionMode),
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className="absolute top-1/2 left-0 size-[7px] -translate-x-1/2 -translate-y-1/2 rounded-full border border-bg-raised"
                      style={{ backgroundColor: stroke }}
                    />
                    <span
                      aria-hidden="true"
                      className="absolute top-1/2 right-0 size-[7px] translate-x-1/2 -translate-y-1/2 rounded-full border border-bg-raised"
                      style={{ backgroundColor: stroke }}
                    />
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span
                        aria-hidden="true"
                        className="size-2 shrink-0 rounded-full"
                        style={{ backgroundColor: stroke }}
                      />
                      <span className="min-w-0 flex-1 truncate font-mono text-[10px] font-semibold text-fg">
                        {ex.callsign}
                      </span>
                      <span
                        className={cn(
                          "shrink-0 rounded px-1 py-px font-mono text-[8.5px] font-semibold",
                          modeBadgeStyle(ex.executionMode),
                        )}
                      >
                        {shortMode}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate pl-3.5 font-mono text-[9px] font-medium text-subtle">
                      {ex.displayLabel}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Right: Sculpted Emergent Synthesis Core */}
        <div
          ref={synthRef}
          title={`Emergent Synthesis (${resolvedStrategyShort})`}
          className={cn(
            "relative min-w-0 overflow-hidden rounded-xl border px-2 py-1.5 text-center shadow-[var(--ao-contact)]",
            count > 0
              ? "border-ok/70 bg-raised/95"
              : "border-dashed border-line-strong bg-raised/70",
          )}
        >
          <span
            aria-hidden="true"
            className={cn(
              "absolute top-1/2 left-0 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full border border-bg-raised",
              count > 0 ? "bg-ok" : "bg-border-strong",
            )}
          />
          <div
            className={cn(
              "truncate font-mono text-[9px] font-bold tracking-[0.06em] uppercase",
              count > 0 ? "text-ok-text" : "text-subtle",
            )}
          >
            EMERGENCE
          </div>
          <div
            className={cn(
              "mt-0.5 truncate font-mono text-[10.5px] font-semibold",
              count > 0 ? "text-fg" : "text-muted",
            )}
          >
            {count > 0 ? "Synthesis" : "Standby"}
          </div>
        </div>
      </div>
    </div>
  );
}
