import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  ORCHESTRATOR_STRATEGIES,
  ensembleFromBlueprint,
  shortExecutionModeLabel,
  type ResolvedOrchestratorEnsemble,
} from "../../model/orchestrator.js";
import {
  SynapticField,
  localFrame,
  useRenderCapabilities,
  type ConduitTone,
  type SynapticConduitItem,
  type SynapticFieldHandle,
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

function modeTone(mode: OrchestratorExecutorMode): "write" | "read" | "pure" | "visual" {
  switch (mode) {
    case "visual":
      return "visual";
    case "pure-inference":
      return "pure";
    case "workspace-write":
      return "write";
    default:
      return "read";
  }
}

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

/** Wired and waiting: enough light to follow each fibre, and none of it moving, because nothing is running. */
const WIRED_LEVEL = 0.5;
const POINTED_LEVEL = 0.95;

/**
 * The team as it is configured, left to right:
 *   [LEAD CORE] ---> [ALL 1..8 SELECTED EXECUTORS in exact user roster order] ---> [EMERGENCE Synthesis]
 *
 * It is a plan, not a run, so its conduits are lit and still. A fibre grows in when a specialist joins, and the ones
 * docked on a card brighten while the card is pointed at.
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
  const capabilities = useRenderCapabilities();
  const resolved = ensemble ?? (blueprint ? ensembleFromBlueprint(blueprint) : null);

  const stageRef = useRef<HTMLDivElement>(null);
  const leadRef = useRef<HTMLDivElement>(null);
  const synthRef = useRef<HTMLDivElement>(null);
  const execRefs = useRef<Array<HTMLDivElement | null>>([]);
  const fieldRef = useRef<SynapticFieldHandle>(null);
  const [pointed, setPointed] = useState<string | null>(null);

  const execs = resolved?.executors ?? [];
  const count = execs.length;
  const dense = count >= 6;
  const execSignature = execs.map((e) => `${e.key}:${e.executionMode}:${e.family}`).join("|");

  const measureGeometry = useCallback(() => {
    const stageEl = stageRef.current;
    const leadEl = leadRef.current;
    const synthEl = synthRef.current;
    if (!stageEl || !leadEl || !synthEl) return;

    const boxOf = localFrame(stageEl);
    if (!boxOf) return;

    const leadCard = boxOf(leadEl, 12);
    const synthCard = boxOf(synthEl, 12);
    const cards = [leadCard, synthCard];
    const leadPort = { x: leadCard.x + leadCard.w, y: leadCard.y + leadCard.h / 2 };
    const synthPort = { x: synthCard.x, y: synthCard.y + synthCard.h / 2 };

    const conduits: SynapticConduitItem[] = [];
    const nodes: SynapticNodeItem[] = [
      { id: "lead", x: leadPort.x, y: leadPort.y, r: 2.8, tone: "brand", active: count > 0, halo: count > 0 },
      { id: "synth", x: synthPort.x, y: synthPort.y, r: 2.8, tone: count > 0 ? "ok" : "muted", active: count > 0, halo: count > 0 },
    ];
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
      const card = boxOf(el, 9);
      const leftX = card.x;
      const rightX = card.x + card.w;
      const midY = card.y + card.h / 2;
      const tone = modeToneFor(ex.executionMode);

      execBoxes.push({
        cx: (leftX + rightX) * 0.5,
        top: card.y,
        bottom: card.y + card.h,
        leftX,
        rightX,
        midY,
        mode: ex.executionMode,
        family: ex.family,
      });

      cards.push(card);
      const level = pointed === ex.key ? POINTED_LEVEL : WIRED_LEVEL;
      nodes.push({ id: `${ex.key}:in`, x: leftX, y: midY, r: 2.1, tone, active: pointed === ex.key, halo: false, quiet: true });
      nodes.push({ id: `${ex.key}:out`, x: rightX, y: midY, r: 2.1, tone, active: pointed === ex.key, halo: false, quiet: true });

      conduits.push({
        id: `lead>${ex.key}`,
        from: leadPort,
        to: { x: leftX, y: midY },
        kind: "lead",
        tone,
        level,
        gateAt: gateT,
        fromPort: "lead",
        toPort: `${ex.key}:in`,
      });
      conduits.push({
        id: `${ex.key}>synth`,
        from: { x: rightX, y: midY },
        to: synthPort,
        kind: "synth",
        tone: "ok",
        sourceTone: tone,
        level,
        fromPort: `${ex.key}:out`,
        toPort: "synth",
      });
    }

    for (let i = 0; i + 1 < execBoxes.length; i += 1) {
      const top = execBoxes[i]!;
      const bot = execBoxes[i + 1]!;
      if (top.mode === "visual" || bot.mode === "visual") continue;
      if (top.family === bot.family) continue;
      // Different families side by side check each other: a short dashed fibre joins them.
      conduits.push({
        id: `${execs[i]!.key}~${execs[i + 1]!.key}`,
        from: { x: top.cx, y: top.bottom },
        to: { x: bot.cx, y: bot.top },
        axis: "y",
        kind: "hedge",
        tone: "ok",
        sourceTone: "ok",
        level: 0.6,
      });
    }

    fieldRef.current?.sync({ conduits, nodes, cards });
  }, [count, execs, pointed]);

  useIsomorphicLayoutEffect(() => {
    measureGeometry();
    const stageEl = stageRef.current;
    if (!stageEl || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => measureGeometry());
    observer.observe(stageEl);
    return () => observer.disconnect();
  }, [measureGeometry, execSignature, count]);

  const resolvedStrategyShort = useMemo(
    () =>
      strategyLabel ??
      (resolved
        ? ORCHESTRATOR_STRATEGIES.find((s) => s.value === resolved.strategy)?.short ?? "Adaptive"
        : "Adaptive"),
    [resolved, strategyLabel],
  );

  if (!resolved) return null;

  return (
    <div
      ref={stageRef}
      className="orchestrator-topology-stage @container relative overflow-hidden rounded-xl border border-transparent bg-sunken/75 px-2.5 py-3 shadow-well sm:px-3"
      data-topology-orientation="left-to-right"
      data-topology-executor-count={count}
    >
      <SynapticField
        ref={fieldRef}
        lattice
        grow
        label={`Neural topology: ${resolved.lead.displayLabel} orchestrating ${count} executor model${count === 1 ? "" : "s"} into Synthesis`}
        className="pointer-events-none absolute z-[2]"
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
          className="nucleus relative min-w-0 rounded-xl px-2 py-1.5"
          data-node="lead"
        >
          <span aria-hidden="true" className="synapse-port orch-port-right" style={{ "--port": "var(--brand)" } as CSSProperties} />
          <div className="flex min-w-0 items-center gap-1.5">
            <span aria-hidden="true" className="orch-exec-dot shrink-0" style={{ "--port": "var(--brand)" } as CSSProperties} />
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
                    onPointerEnter={() => setPointed(ex.key)}
                    onPointerLeave={() => setPointed((was) => (was === ex.key ? null : was))}
                    title={`${ex.callsign} · ${ex.displayLabel} (${ex.role} · ${shortMode})`}
                    className={cn(
                      "nucleus relative min-w-0 rounded-[9px] px-2",
                      dense ? "py-1" : "py-1.5",
                    )}
                    data-mode-tone={modeTone(ex.executionMode)}
                  >
                    <span aria-hidden="true" className="synapse-port orch-port-left" style={{ "--port": stroke } as CSSProperties} />
                    <span aria-hidden="true" className="synapse-port orch-port-right" style={{ "--port": stroke } as CSSProperties} />
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span aria-hidden="true" className="orch-exec-dot shrink-0" style={{ "--port": stroke } as CSSProperties} />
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
            "nucleus relative min-w-0 rounded-xl px-2 py-1.5 text-center",
          )}
          data-node={count > 0 ? "synthesis" : "queued"}
        >
          <span aria-hidden="true" className="synapse-port orch-port-left" style={{ "--port": count > 0 ? "var(--ok)" : "var(--fg-subtle)" } as CSSProperties} />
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
