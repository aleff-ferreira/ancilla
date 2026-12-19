import { useEffect, useRef, type RefObject } from "react";
import { useReducedMotionPreference } from "./capabilities.js";
import { renderScheduler } from "./scheduler.js";
import { hueToSigilPalette, oklchToCss, type SdfMood } from "./shaders.js";

export type ConduitTone = "brand" | "cyber" | "ion" | "warn" | "ok" | "danger" | "muted";
export type SynapticEdgeKind = "data" | "verify" | "debate" | "repair" | "hedge" | "canary" | "lead" | "synth";

export interface SynapticPoint {
  readonly x: number;
  readonly y: number;
}

export interface SynapticFaultLineItem {
  readonly claim: string;
  readonly from: SynapticPoint;
  readonly to: SynapticPoint;
  readonly severity: "contested" | "falsified";
}

export interface SynapticConduitItem {
  readonly from: SynapticPoint;
  readonly to: SynapticPoint;
  readonly c1?: SynapticPoint;
  readonly c2?: SynapticPoint;
  readonly tone?: ConduitTone;
  readonly kind?: SynapticEdgeKind;
  readonly active?: boolean;
  readonly abortedStale?: boolean;
  readonly bidirectional?: boolean;
  readonly weight?: number; // 0.5 .. 2.0
  readonly phaseOffset?: number;
  readonly gateAt?: number; // 0..1 parametric position of transistor gate diamond
  readonly pulseTrigger?: number; // optional burst intensity 0..1 driven by real toolCalls/token updates
  readonly burstEnergy?: number; // optional discrete delta burst 0..1
}

export interface SynapticNodeItem {
  readonly x: number;
  readonly y: number;
  readonly r?: number;
  readonly tone?: ConduitTone;
  readonly active?: boolean;
  readonly halo?: boolean;
}

export interface SynapticBridgeItem {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly active?: boolean;
  readonly tone?: ConduitTone;
}

export interface SynapticConvergenceSpec {
  readonly x: number;
  readonly y: number;
  readonly radius: number;
  readonly score: number; // 0..1
  readonly verificationCoverage?: number; // 0..1
  readonly unresolvedContradictions?: number;
  readonly passed?: boolean;
  readonly fragmentationRiskScore?: number;
  readonly unsharedEvidenceRecall?: number;
  readonly repaired?: boolean;
}

export interface SynapticConduitSpec {
  readonly width: number;
  readonly height: number;
  readonly timeSec: number;
  readonly conduits: readonly SynapticConduitItem[];
  readonly nodes?: readonly SynapticNodeItem[];
  readonly bridges?: readonly SynapticBridgeItem[];
  readonly faultLines?: readonly SynapticFaultLineItem[];
  readonly harborAlert?: boolean;
  readonly convergence?: SynapticConvergenceSpec | null;
  readonly darkTheme?: boolean;
  readonly reducedMotion?: boolean;
  readonly showGrid?: boolean;
  readonly quality?: "high" | "medium" | "low";
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function toneRgb(tone: ConduitTone, darkTheme: boolean): [number, number, number] {
  switch (tone) {
    case "brand":
      return darkTheme ? [52, 211, 153] : [16, 152, 110];
    case "cyber":
      return darkTheme ? [56, 206, 232] : [14, 148, 178];
    case "ion":
      return darkTheme ? [156, 142, 245] : [108, 92, 212];
    case "warn":
      return darkTheme ? [242, 178, 72] : [196, 128, 22];
    case "ok":
      return darkTheme ? [74, 214, 136] : [22, 158, 88];
    case "danger":
      return darkTheme ? [240, 108, 98] : [206, 54, 48];
    case "muted":
    default:
      return darkTheme ? [136, 156, 152] : [102, 118, 114];
  }
}

function rgba([r, g, b]: [number, number, number], a: number): string {
  return `rgba(${r}, ${g}, ${b}, ${clamp01(a).toFixed(3)})`;
}

function cubicPoint(
  p0: SynapticPoint,
  c1: SynapticPoint,
  c2: SynapticPoint,
  p3: SynapticPoint,
  t: number,
): SynapticPoint {
  const u = 1 - t;
  const uu = u * u;
  const tt = t * t;
  const uuu = uu * u;
  const ttt = tt * t;
  return {
    x: uuu * p0.x + 3 * uu * t * c1.x + 3 * u * tt * c2.x + ttt * p3.x,
    y: uuu * p0.y + 3 * uu * t * c1.y + 3 * u * tt * c2.y + ttt * p3.y,
  };
}

function resolveControlPoints(c: SynapticConduitItem): [SynapticPoint, SynapticPoint] {
  if (c.c1 && c.c2) return [c.c1, c.c2];
  const mx = (c.from.x + c.to.x) * 0.5;
  const my = (c.from.y + c.to.y) * 0.5;
  const dx = Math.abs(c.to.x - c.from.x);
  const dy = Math.abs(c.to.y - c.from.y);
  if (dx >= dy) {
    return [
      c.c1 ?? { x: mx, y: c.from.y },
      c.c2 ?? { x: mx, y: c.to.y },
    ];
  }
  return [
    c.c1 ?? { x: c.from.x, y: my },
    c.c2 ?? { x: c.to.x, y: my },
  ];
}

/**
 * Renders anti-aliased Bezier synaptic conduits, micro-transistor gate diamonds, Fresnel node halos,
 * phase-locked action-potential packets, and convergence crest arcs on Canvas2D without SVG blur filters.
 */
export function drawSynapticField2D(ctx: CanvasRenderingContext2D, state: SynapticConduitSpec): void {
  const { width, height, timeSec, conduits } = state;
  if (width <= 0 || height <= 0) return;

  const dark = state.darkTheme ?? true;
  const reduced = state.reducedMotion ?? false;
  const quality = state.quality ?? "high";

  ctx.save();
  ctx.clearRect(0, 0, width, height);

  if (state.showGrid) {
    const step = 18;
    ctx.fillStyle = dark ? "rgba(56, 206, 232, 0.11)" : "rgba(16, 152, 110, 0.09)";
    for (let x = step * 0.5; x < width; x += step) {
      for (let y = step * 0.5; y < height; y += step) {
        ctx.fillRect(x - 0.5, y - 0.5, 1.1, 1.1);
      }
    }
  }

  // Cross-family verification bridges
  if (state.bridges) {
    for (const bridge of state.bridges) {
      const rgb = toneRgb(bridge.tone ?? "ok", dark);
      ctx.save();
      ctx.strokeStyle = rgba(rgb, bridge.active ? 0.58 : 0.28);
      ctx.lineWidth = 1.25;
      ctx.setLineDash([2.5, 3]);
      if (bridge.active && !reduced) {
        ctx.lineDashOffset = -timeSec * 14;
      }
      ctx.beginPath();
      ctx.moveTo(bridge.x1, bridge.y1);
      ctx.lineTo(bridge.x2, bridge.y2);
      ctx.stroke();
      ctx.setLineDash([]);

      const mx = (bridge.x1 + bridge.x2) * 0.5;
      const my = (bridge.y1 + bridge.y2) * 0.5;
      ctx.fillStyle = rgba(rgb, bridge.active ? 0.9 : 0.45);
      ctx.beginPath();
      ctx.arc(mx, my, bridge.active ? 2 : 1.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  // Primary synaptic conduits
  for (let i = 0; i < conduits.length; i++) {
    const conduit = conduits[i]!;
    const [c1, c2] = resolveControlPoints(conduit);
    const aborted = Boolean(conduit.abortedStale);
    const kind = conduit.kind ?? "data";
    const tone = aborted ? "warn" : (conduit.tone ?? "cyber");
    const rgb = toneRgb(tone, dark);
    const active = Boolean(conduit.active) && !aborted;
    const weight = conduit.weight ?? 1;

    // Soft under-trace (zero blur filter cost)
    if ((quality !== "low" || active) && !aborted) {
      ctx.strokeStyle = rgba(rgb, active ? (dark ? 0.2 : 0.16) : 0.07);
      ctx.lineWidth = (active ? 4.4 : 2.8) * weight;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(conduit.from.x, conduit.from.y);
      ctx.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, conduit.to.x, conduit.to.y);
      ctx.stroke();
    }

    // Core conductive axon (with semantic edge-kind cadence)
    ctx.save();
    if (aborted) {
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = rgba(rgb, 0.52);
    } else {
      if (kind === "hedge" || kind === "canary") {
        ctx.setLineDash([5, 3]);
      } else if (kind === "debate") {
        ctx.setLineDash([3, 2]);
      }
      const grad = ctx.createLinearGradient(conduit.from.x, conduit.from.y, conduit.to.x, conduit.to.y);
      const brandRgb = toneRgb("brand", dark);
      grad.addColorStop(0, rgba(brandRgb, active ? 0.78 : 0.32));
      grad.addColorStop(0.5, rgba(rgb, active ? 0.88 : 0.38));
      grad.addColorStop(1, rgba(rgb, active ? 0.92 : 0.34));
      ctx.strokeStyle = grad;
    }
    ctx.lineWidth = (active ? 1.55 : 1.1) * weight;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(conduit.from.x, conduit.from.y);
    ctx.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, conduit.to.x, conduit.to.y);
    ctx.stroke();
    ctx.restore();

    // Secondary verification/repair/debate edge-kind signature (zero noise)
    if (!aborted && (kind === "verify" || kind === "repair" || kind === "debate")) {
      const mid = cubicPoint(conduit.from, c1, c2, conduit.to, 0.5);
      const prev = cubicPoint(conduit.from, c1, c2, conduit.to, 0.45);
      const dx = mid.x - prev.x;
      const dy = mid.y - prev.y;
      const angle = Math.atan2(dy, dx);
      ctx.save();
      ctx.translate(mid.x, mid.y);
      ctx.rotate(angle);
      ctx.strokeStyle = rgba(rgb, active ? 0.85 : 0.48);
      ctx.lineWidth = 1.15;
      if (kind === "verify") {
        // Double cross-check bars perpendicular to verification beam
        ctx.beginPath();
        ctx.moveTo(-2.2, -3.2);
        ctx.lineTo(-2.2, 3.2);
        ctx.moveTo(2.2, -3.2);
        ctx.lineTo(2.2, 3.2);
        ctx.stroke();
      } else if (kind === "repair") {
        // Mend chevron
        ctx.beginPath();
        ctx.moveTo(-3, -2.8);
        ctx.lineTo(1.5, 0);
        ctx.lineTo(-3, 2.8);
        ctx.stroke();
      } else {
        // Opposing phase chevrons for debate
        ctx.beginPath();
        ctx.moveTo(-2.5, -2.6);
        ctx.lineTo(-0.5, 0);
        ctx.lineTo(-2.5, 2.6);
        ctx.moveTo(2.5, -2.6);
        ctx.lineTo(0.5, 0);
        ctx.lineTo(2.5, 2.6);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Distinct amber/slate slashed stall marker for abortedStale dispatches
    if (aborted) {
      const sp = cubicPoint(conduit.from, c1, c2, conduit.to, 0.5);
      ctx.save();
      ctx.translate(sp.x, sp.y);
      ctx.fillStyle = dark ? "#0f1716" : "#ffffff";
      ctx.strokeStyle = rgba(rgb, 0.88);
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.arc(0, 0, 4.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-2.4, 2.4);
      ctx.lineTo(2.4, -2.4);
      ctx.stroke();
      ctx.restore();
    }

    // Micro-transistor switching gate diamond
    if (conduit.gateAt !== undefined && !aborted) {
      const gp = cubicPoint(conduit.from, c1, c2, conduit.to, clamp01(conduit.gateAt));
      const r = active ? 2.8 : 2.2;
      ctx.save();
      ctx.translate(gp.x, gp.y);
      ctx.rotate(Math.PI / 4);
      ctx.fillStyle = dark ? "#0f1716" : "#ffffff";
      ctx.strokeStyle = rgba(rgb, active ? 0.9 : 0.45);
      ctx.lineWidth = 1.15;
      ctx.beginPath();
      ctx.rect(-r, -r, r * 2, r * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();

      if (active) {
        const pulse = reduced ? 0.85 : 0.65 + 0.35 * Math.sin(timeSec * 3.2 + (conduit.phaseOffset ?? i * 0.4));
        ctx.fillStyle = dark ? rgba([255, 255, 255], pulse) : rgba(rgb, pulse);
        ctx.beginPath();
        ctx.arc(gp.x, gp.y, 1.15, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Phase-locked neural/photon packet pulses (strictly only when active, non-stale & motion allowed)
    if (active && !reduced) {
      const phase = conduit.phaseOffset ?? i * 0.27;
      const burst = Math.max(clamp01(conduit.pulseTrigger ?? 0), clamp01(conduit.burstEnergy ?? 0));
      const speed = 0.56 + burst * 0.35;
      const t = (timeSec * speed + phase) % 1;
      const pt = cubicPoint(conduit.from, c1, c2, conduit.to, t);
      const wakeT = Math.max(0, t - (0.08 + burst * 0.04));
      const wakePt = cubicPoint(conduit.from, c1, c2, conduit.to, wakeT);

      const envelope = Math.sin(Math.min(1, t / 0.14) * (Math.PI / 2)) * Math.sin(Math.min(1, (1 - t) / 0.14) * (Math.PI / 2));

      // Tapered wake
      const wakeGrad = ctx.createLinearGradient(wakePt.x, wakePt.y, pt.x, pt.y);
      wakeGrad.addColorStop(0, rgba(rgb, 0));
      wakeGrad.addColorStop(1, rgba(rgb, (0.68 + burst * 0.22) * envelope));
      ctx.strokeStyle = wakeGrad;
      ctx.lineWidth = (2.3 + burst * 0.8) * weight;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(wakePt.x, wakePt.y);
      ctx.lineTo(pt.x, pt.y);
      ctx.stroke();

      // Photon core
      const haloR = 5.2 + burst * 3.0;
      const glowGrad = ctx.createRadialGradient(pt.x, pt.y, 0.4, pt.x, pt.y, haloR);
      glowGrad.addColorStop(0, rgba([255, 255, 255], 0.95 * envelope));
      glowGrad.addColorStop(0.42, rgba(rgb, 0.65 * envelope));
      glowGrad.addColorStop(1, rgba(rgb, 0));
      ctx.fillStyle = glowGrad;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, haloR, 0, Math.PI * 2);
      ctx.fill();

      if (conduit.bidirectional || kind === "debate") {
        const revT = 1 - ((timeSec * 0.42 + phase + 0.5) % 1);
        const revPt = cubicPoint(conduit.from, c1, c2, conduit.to, revT);
        ctx.fillStyle = rgba(rgb, 0.75);
        ctx.beginPath();
        ctx.arc(revPt.x, revPt.y, 1.4, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  // ClaimPool fault lines (contested / falsified tension arcs — strictly 0 when empty/absent)
  if (state.faultLines && state.faultLines.length > 0) {
    for (let i = 0; i < state.faultLines.length; i++) {
      const fl = state.faultLines[i]!;
      const isFalsified = fl.severity === "falsified";
      const flRgb = toneRgb(isFalsified ? "danger" : "warn", dark);
      const dx = fl.to.x - fl.from.x;
      const dy = fl.to.y - fl.from.y;
      const len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len;
      const ny = dx / len;
      const bow = Math.min(26, Math.max(10, len * 0.16)) * (i % 2 === 0 ? 1 : -1);
      const ctrl = {
        x: (fl.from.x + fl.to.x) * 0.5 + nx * bow,
        y: (fl.from.y + fl.to.y) * 0.5 + ny * bow,
      };
      const mid = {
        x: 0.25 * fl.from.x + 0.5 * ctrl.x + 0.25 * fl.to.x,
        y: 0.25 * fl.from.y + 0.5 * ctrl.y + 0.25 * fl.to.y,
      };

      ctx.save();
      ctx.strokeStyle = rgba(flRgb, isFalsified ? 0.82 : 0.68);
      ctx.lineWidth = isFalsified ? 1.5 : 1.25;
      ctx.setLineDash(isFalsified ? [4, 2.5] : [3, 3]);
      if (!reduced) {
        ctx.lineDashOffset = -timeSec * 10;
      }
      ctx.beginPath();
      ctx.moveTo(fl.from.x, fl.from.y);
      ctx.quadraticCurveTo(ctrl.x, ctrl.y, fl.to.x, fl.to.y);
      ctx.stroke();
      ctx.setLineDash([]);

      // Central fault diamond
      ctx.translate(mid.x, mid.y);
      ctx.rotate(Math.PI / 4);
      ctx.fillStyle = dark ? "#140d0e" : "#ffffff";
      ctx.strokeStyle = rgba(flRgb, 0.95);
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.rect(-3.2, -3.2, 6.4, 6.4);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
  }

  // Fresnel node halos
  if (state.nodes) {
    for (let i = 0; i < state.nodes.length; i++) {
      const node = state.nodes[i]!;
      const r = node.r ?? 4;
      const rgb = toneRgb(node.tone ?? "cyber", dark);
      const active = node.active ?? false;
      const breathe = active && !reduced ? 0.8 + 0.2 * Math.sin(timeSec * 2.8 + i * 0.6) : 1;

      if (node.halo !== false) {
        const haloR = r * (active ? 3.2 : 2.1);
        const grad = ctx.createRadialGradient(node.x, node.y, r * 0.3, node.x, node.y, haloR);
        grad.addColorStop(0, rgba(rgb, (active ? 0.38 : 0.14) * breathe));
        grad.addColorStop(1, rgba(rgb, 0));
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(node.x, node.y, haloR, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.fillStyle = active ? rgba([255, 255, 255], 0.92) : rgba(rgb, 0.55);
      ctx.strokeStyle = rgba(rgb, active ? 0.95 : 0.6);
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.arc(node.x, node.y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }

  // Convergence crest arcs (strictly rendered only when convergence is non-null)
  if (state.convergence) {
    const conv = state.convergence;
    const score = clamp01(conv.score);
    const cov = clamp01(conv.verificationCoverage ?? score);
    const startAngle = -Math.PI / 2;
    const fragRisk = clamp01(conv.fragmentationRiskScore ?? 0);
    const hasConflicts =
      (conv.unresolvedContradictions ?? 0) > 0 ||
      conv.passed === false ||
      (fragRisk > 0.35 && !conv.repaired);
    const okRgb = toneRgb(hasConflicts ? "warn" : conv.repaired ? "brand" : "ok", dark);
    const cyberRgb = toneRgb("cyber", dark);

    // Track ring
    ctx.strokeStyle = dark ? "rgba(255, 255, 255, 0.08)" : "rgba(0, 0, 0, 0.08)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(conv.x, conv.y, conv.radius, 0, Math.PI * 2);
    ctx.stroke();

    // Primary convergence score arc
    if (score > 0.005) {
      ctx.save();
      ctx.strokeStyle = rgba(okRgb, 0.9);
      ctx.lineWidth = 2.2;
      ctx.lineCap = "round";
      if (hasConflicts && fragRisk > 0.35) {
        ctx.setLineDash([6, 3]);
      }
      ctx.beginPath();
      ctx.arc(conv.x, conv.y, conv.radius, startAngle, startAngle + Math.PI * 2 * score);
      ctx.stroke();
      ctx.restore();
    }

    // Inner verification coverage arc
    if (cov > 0.005) {
      ctx.strokeStyle = rgba(cyberRgb, 0.78);
      ctx.lineWidth = 1.35;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(conv.x, conv.y, Math.max(4, conv.radius - 4), startAngle, startAngle + Math.PI * 2 * cov);
      ctx.stroke();
    }

    // Unshared evidence recall inner lattice arc (when reported)
    if (conv.unsharedEvidenceRecall !== undefined) {
      const recall = clamp01(conv.unsharedEvidenceRecall);
      if (recall > 0.005) {
        const recallRgb = toneRgb(conv.repaired ? "ok" : recall < 0.5 ? "warn" : "ion", dark);
        ctx.strokeStyle = rgba(recallRgb, 0.72);
        ctx.lineWidth = 1.1;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.arc(conv.x, conv.y, Math.max(3, conv.radius - 7.5), startAngle, startAngle + Math.PI * 2 * recall);
        ctx.stroke();
      }
    }
  }

  // Harbor integrity tamper / host-escape alert framing
  if (state.harborAlert) {
    const alertRgb = toneRgb("danger", dark);
    const pulse = reduced ? 0.72 : 0.55 + 0.3 * Math.sin(timeSec * 4.0);
    const pad = 3;
    const arm = 10;
    ctx.strokeStyle = rgba(alertRgb, pulse);
    ctx.lineWidth = 1.75;
    ctx.lineCap = "round";
    ctx.beginPath();
    // Top-left bracket
    ctx.moveTo(pad, pad + arm);
    ctx.lineTo(pad, pad);
    ctx.lineTo(pad + arm, pad);
    // Top-right bracket
    ctx.moveTo(width - pad - arm, pad);
    ctx.lineTo(width - pad, pad);
    ctx.lineTo(width - pad, pad + arm);
    // Bottom-left bracket
    ctx.moveTo(pad, height - pad - arm);
    ctx.lineTo(pad, height - pad);
    ctx.lineTo(pad + arm, height - pad);
    // Bottom-right bracket
    ctx.moveTo(width - pad - arm, height - pad);
    ctx.lineTo(width - pad, height - pad);
    ctx.lineTo(width - pad, height - pad - arm);
    ctx.stroke();
  }

  ctx.restore();
}

export interface CompanionOpticSpec {
  readonly width: number;
  readonly height: number;
  readonly timeSec: number;
  readonly hueDeg: number;
  readonly glow: number; // 0..1
  readonly mood: SdfMood;
  readonly gazeX?: number; // -1..1
  readonly gazeY?: number; // -1..1
  readonly micRms?: number; // 0..1
  readonly voiceRms?: number; // 0..1
  readonly bands?: ArrayLike<number>;
  readonly optic?: { readonly cx: number; readonly cy: number; readonly r: number };
  readonly form?: "halo" | "optic" | "cipher" | "companion";
  readonly detail?: number;
  readonly stage?: boolean;
  readonly darkTheme?: boolean;
  readonly reducedMotion?: boolean;
}

/**
 * Renders 2.5D companion optical reticles, iris blades, volumetric pedestal stage reflections,
 * audio-coupled telemetry coronas, and Canvas2D fallback geometric sigils (`halo`, `optic`, `cipher`).
 */
export function drawCompanionOptic2D(ctx: CanvasRenderingContext2D, spec: CompanionOpticSpec): void {
  const { width, height, timeSec, hueDeg, glow, mood } = spec;
  if (width <= 0 || height <= 0) return;

  const dark = spec.darkTheme ?? true;
  const reduced = spec.reducedMotion ?? false;
  const palette = hueToSigilPalette(hueDeg, glow, dark);
  const mic = clamp01(spec.micRms ?? 0);
  const voice = clamp01(spec.voiceRms ?? 0);
  const audio = Math.max(mic, voice);
  const gx = Math.max(-1, Math.min(1, spec.gazeX ?? 0));
  const gy = Math.max(-1, Math.min(1, spec.gazeY ?? 0));
  const scale = Math.min(width, height) / 160;

  ctx.save();
  ctx.clearRect(0, 0, width, height);
  ctx.scale(scale, scale);

  // Volumetric pedestal contact shadow + hue-tinted Fresnel floor specular
  if (spec.stage || spec.form === "companion") {
    const floorY = 145;
    const contactGrad = ctx.createRadialGradient(80, floorY, 4, 80, floorY, 48 + audio * 12);
    contactGrad.addColorStop(0, oklchToCss(0.68, 0.14, hueDeg, 0.34 + audio * 0.25));
    contactGrad.addColorStop(0.55, oklchToCss(0.45, 0.08, hueDeg, 0.12));
    contactGrad.addColorStop(1, "rgba(0, 0, 0, 0)");
    ctx.save();
    ctx.translate(80, floorY);
    ctx.scale(1, 0.22);
    ctx.translate(-80, -floorY);
    ctx.fillStyle = contactGrad;
    ctx.beginPath();
    ctx.arc(80, floorY, 54 + audio * 12, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // Real audio-coupled concentric acoustic corona + 8-band harmonic arcs (strictly 0 when silent)
  if (audio > 0.004) {
    const baseR = 58 + audio * 11;
    const ringGrad = ctx.createRadialGradient(80, 80, baseR * 0.65, 80, 80, baseR + 12);
    ringGrad.addColorStop(0, "rgba(0, 0, 0, 0)");
    ringGrad.addColorStop(0.7, oklchToCss(0.78, 0.16, voice >= mic ? hueDeg : 204, 0.28 + audio * 0.42));
    ringGrad.addColorStop(1, "rgba(0, 0, 0, 0)");
    ctx.fillStyle = ringGrad;
    ctx.beginPath();
    ctx.arc(80, 80, baseR + 12, 0, Math.PI * 2);
    ctx.fill();

    if (spec.bands && spec.bands.length > 0) {
      const bandCount = Math.min(8, spec.bands.length);
      ctx.strokeStyle = oklchToCss(0.84, 0.15, voice >= mic ? hueDeg : 204, 0.42 + audio * 0.35);
      ctx.lineWidth = 1.35;
      ctx.lineCap = "round";
      for (let b = 0; b < bandCount; b++) {
        const amp = clamp01(spec.bands[b] ?? 0);
        if (amp <= 0.02) continue;
        const a0 = -Math.PI / 2 + (b * Math.PI * 2) / bandCount + 0.08;
        const a1 = a0 + (Math.PI * 2) / bandCount - 0.16;
        const r = baseR + 2 + amp * 8;
        ctx.beginPath();
        ctx.arc(80, 80, r, a0, a1);
        ctx.stroke();
      }
    }
  }

  if (spec.form === "halo") {
    const rings = spec.detail === 0 ? 2 : spec.detail === 3 ? 4 : 3;
    const radii = [58, 46, 34, 24].slice(0, rings);
    const speed = mood === "working" ? 1.55 : mood === "asleep" ? 0.2 : 0.6;
    const t = reduced ? 0.4 : timeSec * speed;

    for (let i = 0; i < radii.length; i++) {
      const r = radii[i]!;
      const tilt = 0.72 + Math.sin(t * (0.4 + i * 0.17) + i) * 0.28;
      ctx.save();
      ctx.translate(80 + gx * (1.8 - i * 0.35), 80 + gy * (1.8 - i * 0.35));
      ctx.rotate(t * (i % 2 === 0 ? 0.42 : -0.58) + i * 0.8);
      ctx.scale(1, tilt);
      ctx.strokeStyle = i === 0 ? palette.primary : palette.secondary;
      ctx.lineWidth = i === 0 ? 2.4 : 1.7;
      ctx.globalAlpha = 0.78 + glow * 0.2;
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.stroke();

      // Rim specular highlight
      ctx.strokeStyle = palette.rim;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(0, 0, r, -Math.PI * 0.85, -Math.PI * 0.25);
      ctx.stroke();
      ctx.restore();
    }

    const coreR = 13 * (1 + audio * 0.18 + (reduced ? 0 : Math.sin(timeSec * 2.2) * 0.04));
    const coreGrad = ctx.createRadialGradient(80 - 3, 80 - 4, 1.5, 80, 80, coreR);
    coreGrad.addColorStop(0, palette.hot);
    coreGrad.addColorStop(0.6, palette.primary);
    coreGrad.addColorStop(1, palette.secondary);
    ctx.fillStyle = coreGrad;
    ctx.beginPath();
    ctx.arc(80, 80, coreR, 0, Math.PI * 2);
    ctx.fill();
  } else if (spec.form === "cipher") {
    const sides = [3, 4, 5, 6][spec.detail ?? 2] ?? 5;
    const t = reduced ? 0.2 : timeSec * (mood === "working" ? 1.2 : 0.45);
    const drawPoly = (r: number, angleOffset: number, stroke: string, lw: number) => {
      ctx.save();
      ctx.translate(80 + gx * 1.6, 80 + gy * 1.6);
      ctx.rotate(angleOffset);
      ctx.strokeStyle = stroke;
      ctx.lineWidth = lw;
      ctx.beginPath();
      for (let i = 0; i < sides; i++) {
        const a = -Math.PI / 2 + (i * Math.PI * 2) / sides;
        const px = Math.cos(a) * r;
        const py = Math.sin(a) * r;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.stroke();
      ctx.restore();
    };
    drawPoly(56, t, palette.primary, 2.1);
    drawPoly(34, -t * 1.3 + Math.PI / sides, palette.secondary, 1.5);
    ctx.fillStyle = palette.hot;
    ctx.beginPath();
    ctx.arc(80 + gx * 2.5, 80 + gy * 2.5, 5.2 * (1 + audio * 0.22), 0, Math.PI * 2);
    ctx.fill();
  } else {
    // Companion optic reticle / Optic sigil iris
    const cx = spec.optic?.cx ?? 80;
    const cy = spec.optic?.cy ?? 80;
    const baseR = spec.optic?.r ?? 26;
    const px = cx + gx * Math.min(4.5, baseR * 0.26);
    const py = cy + gy * Math.min(4.5, baseR * 0.26);

    // Outer optical glow
    const opticGlow = ctx.createRadialGradient(px, py, baseR * 0.15, px, py, baseR * 1.9);
    opticGlow.addColorStop(0, oklchToCss(0.95, 0.05, hueDeg, 0.72 + audio * 0.25));
    opticGlow.addColorStop(0.5, oklchToCss(0.74, 0.15, hueDeg, 0.34 + glow * 0.22));
    opticGlow.addColorStop(1, "rgba(0, 0, 0, 0)");
    ctx.fillStyle = opticGlow;
    ctx.beginPath();
    ctx.arc(px, py, baseR * 1.9, 0, Math.PI * 2);
    ctx.fill();

    // Articulated iris blades
    const blades = [6, 8, 10, 12][spec.detail ?? 1] ?? 8;
    const aperture = mood === "asleep" ? 0.18 : mood === "delight" ? 1.15 : 0.85 + audio * 0.32;
    const spin = reduced ? 0 : timeSec * (mood === "working" ? 1.4 : 0.24);

    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(spin);
    ctx.strokeStyle = palette.rim;
    ctx.lineWidth = 1.15;
    for (let i = 0; i < blades; i++) {
      const a = (i * Math.PI * 2) / blades;
      const rIn = baseR * 0.38 * aperture;
      const rOut = baseR * 0.96;
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * rIn, Math.sin(a) * rIn);
      ctx.lineTo(Math.cos(a + 0.24) * rOut, Math.sin(a + 0.24) * rOut);
      ctx.stroke();
    }
    ctx.restore();

    // Working harmonic rotor ticks
    if (mood === "working" && !reduced) {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(-timeSec * 1.1);
      ctx.strokeStyle = palette.primary;
      ctx.lineWidth = 1.4;
      ctx.setLineDash([4, 6]);
      ctx.beginPath();
      ctx.arc(0, 0, baseR * 1.25, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // Attention / concern pulse ring
    if ((mood === "attention" || mood === "concern") && !reduced) {
      const phase = (timeSec * 0.9) % 1;
      const pulseR = baseR * (1 + phase * 0.95);
      ctx.strokeStyle = oklchToCss(0.78, 0.16, mood === "concern" ? 28 : hueDeg, (1 - phase) * 0.75);
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(cx, cy, pulseR, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Specular catchlight at 135 deg upper-left
    ctx.fillStyle = "rgba(255, 255, 255, 0.88)";
    ctx.beginPath();
    ctx.arc(px - baseR * 0.26, py - baseR * 0.26, Math.max(1.2, baseR * 0.16), 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.restore();
}

export interface PointerGazeState {
  x: number;
  y: number;
  readonly current: { readonly x: number; readonly y: number };
  targetX?: number;
  targetY?: number;
  active?: boolean;
}

/**
 * Smooth spring-damped pointer-tracking gaze/parallax offset without per-frame layout reads.
 * Updates `--lx` and `--ly` on `ref.current` and exposes live `{ x, y }` without triggering React re-renders.
 * Pauses cleanly when settled, disabled, or when `prefers-reduced-motion: reduce` is active.
 */
export function usePointerGaze(ref: RefObject<Element | null>, enabled = true): PointerGazeState {
  const reducedMotion = useReducedMotionPreference();
  const stateRef = useRef<PointerGazeState | null>(null);
  if (!stateRef.current) {
    const obj: PointerGazeState = {
      x: 0,
      y: 0,
      targetX: 0,
      targetY: 0,
      active: false,
      get current() {
        return obj;
      },
    };
    stateRef.current = obj;
  }

  useEffect(() => {
    const el = ref.current;
    const state = stateRef.current!;
    const setCss = (x: number, y: number) => {
      state.x = x;
      state.y = y;
      if (el && "style" in el) {
        const s = (el as HTMLElement | SVGElement).style;
        s.setProperty("--lx", x.toFixed(3));
        s.setProperty("--ly", y.toFixed(3));
      }
    };

    if (!enabled || reducedMotion || !el || typeof window === "undefined") {
      state.targetX = 0;
      state.targetY = 0;
      state.active = false;
      setCss(0, 0);
      return undefined;
    }

    let cachedCenterX = 0;
    let cachedCenterY = 0;
    let rectValid = false;
    const refreshRect = () => {
      const box = el.getBoundingClientRect();
      cachedCenterX = box.left + box.width * 0.5;
      cachedCenterY = box.top + box.height * 0.5;
      rectValid = box.width > 0 && box.height > 0;
    };
    refreshRect();

    let tx = 0;
    let ty = 0;
    let vx = 0;
    let vy = 0;

    const task = renderScheduler.register({
      element: el,
      priority: 1,
      active: false,
      onFrame: (dt) => {
        const step = Math.min(0.05, dt / 1000);
        const stiffness = 140;
        const damping = 18;
        const ax = (tx - state.x) * stiffness - vx * damping;
        const ay = (ty - state.y) * stiffness - vy * damping;
        vx += ax * step;
        vy += ay * step;
        const nx = state.x + vx * step;
        const ny = state.y + vy * step;
        setCss(nx, ny);

        if (Math.abs(tx - nx) < 0.002 && Math.abs(ty - ny) < 0.002 && Math.abs(vx) < 0.004 && Math.abs(vy) < 0.004) {
          setCss(tx, ty);
          vx = 0;
          vy = 0;
          state.active = false;
          task.setActive(false);
        }
      },
    });

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        rectValid = false;
      });
      resizeObserver.observe(el);
    }

    const onScrollOrResize = () => {
      rectValid = false;
    };

    const onMove = (event: PointerEvent) => {
      if (!rectValid) refreshRect();
      const dx = event.clientX - cachedCenterX;
      const dy = event.clientY - cachedCenterY;
      const distance = Math.hypot(dx, dy) || 1;
      const reach = Math.min(1, distance / 240);
      tx = (dx / distance) * reach;
      ty = (dy / distance) * reach;
      state.targetX = tx;
      state.targetY = ty;
      state.active = true;
      task.setActive(true);
    };

    const onLeave = () => {
      tx = 0;
      ty = 0;
      state.targetX = 0;
      state.targetY = 0;
      state.active = true;
      task.setActive(true);
    };

    window.addEventListener("pointermove", onMove, { passive: true });
    window.addEventListener("resize", onScrollOrResize, { passive: true });
    window.addEventListener("scroll", onScrollOrResize, { passive: true, capture: true });
    document.addEventListener("mouseleave", onLeave);

    return () => {
      task.dispose();
      resizeObserver?.disconnect();
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("scroll", onScrollOrResize, true);
      document.removeEventListener("mouseleave", onLeave);
    };
  }, [ref, enabled, reducedMotion]);

  return stateRef.current;
}

export interface AcousticRibbonPalette {
  readonly width: number;
  readonly height: number;
  readonly darkTheme?: boolean;
  readonly micColor?: string;
  readonly voiceColor?: string;
  readonly baselineColor?: string;
  readonly phaseSec?: number;
  readonly reducedMotion?: boolean;
}

/**
 * Draws a crisp 24-band interpolated acoustic resonance ribbon driven strictly by live mic & voice FFT/RMS energy.
 * Renders a calm hairline baseline when silent (`0` fabricated waves).
 */
export function drawAcousticRibbon2D(
  ctx: CanvasRenderingContext2D,
  bands: ArrayLike<number>,
  micRms: number,
  voiceRms: number,
  palette: AcousticRibbonPalette,
): void {
  const { width, height } = palette;
  if (width <= 0 || height <= 0) return;

  const dark = palette.darkTheme ?? true;
  const mic = clamp01(micRms);
  const voice = clamp01(voiceRms);
  const midY = height * 0.5;

  let bandPeak = 0;
  const nIn = bands.length;
  for (let i = 0; i < nIn; i++) {
    const v = clamp01(bands[i] ?? 0);
    if (v > bandPeak) bandPeak = v;
  }

  const totalEnergy = Math.max(mic, voice, bandPeak);
  const baseLine = palette.baselineColor ?? (dark ? "rgba(255, 255, 255, 0.14)" : "rgba(0, 0, 0, 0.14)");

  ctx.save();
  ctx.clearRect(0, 0, width, height);

  // When silent, render only the calm precision hairline baseline (strictly 0 fabricated activity)
  if (totalEnergy <= 0.004) {
    ctx.strokeStyle = baseLine;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(width, midY);
    ctx.stroke();
    ctx.restore();
    return;
  }

  const bins = 24;
  const samples = new Float32Array(bins);
  for (let i = 0; i < bins; i++) {
    const u = i / (bins - 1);
    const windowWeight = Math.sin(Math.PI * u); // smooth taper at edges
    let energy = totalEnergy * 0.45;
    if (nIn > 0) {
      const fIdx = u * (nIn - 1);
      const i0 = Math.floor(fIdx);
      const i1 = Math.min(nIn - 1, i0 + 1);
      const frac = fIdx - i0;
      const b0 = clamp01(bands[i0] ?? 0);
      const b1 = clamp01(bands[i1] ?? 0);
      const interp = b0 + (b1 - b0) * frac;
      energy = Math.max(interp, totalEnergy * 0.25);
    }
    const harmonic = palette.reducedMotion ? 1 : 0.88 + 0.12 * Math.sin((palette.phaseSec ?? 0) * 5.2 + i * 0.55);
    samples[i] = Math.min(1, energy * harmonic) * windowWeight;
  }

  const maxAmp = Math.max(2, height * 0.42);
  const voiceDominant = voice >= mic;
  const primaryColor = voiceDominant
    ? (palette.voiceColor ?? (dark ? "rgba(52, 211, 153, 0.92)" : "rgba(16, 152, 110, 0.92)"))
    : (palette.micColor ?? (dark ? "rgba(56, 206, 232, 0.92)" : "rgba(14, 148, 178, 0.92)"));
  const fillGrad = ctx.createLinearGradient(0, midY - maxAmp, 0, midY + maxAmp);
  if (voiceDominant) {
    fillGrad.addColorStop(0, dark ? "rgba(52, 211, 153, 0.34)" : "rgba(16, 152, 110, 0.28)");
    fillGrad.addColorStop(0.5, dark ? "rgba(56, 206, 232, 0.16)" : "rgba(14, 148, 178, 0.14)");
    fillGrad.addColorStop(1, dark ? "rgba(52, 211, 153, 0.34)" : "rgba(16, 152, 110, 0.28)");
  } else {
    fillGrad.addColorStop(0, dark ? "rgba(56, 206, 232, 0.36)" : "rgba(14, 148, 178, 0.30)");
    fillGrad.addColorStop(0.5, dark ? "rgba(52, 211, 153, 0.14)" : "rgba(16, 152, 110, 0.12)");
    fillGrad.addColorStop(1, dark ? "rgba(56, 206, 232, 0.36)" : "rgba(14, 148, 178, 0.30)");
  }

  // Bilateral symmetric acoustic ribbon body
  const stepX = width / (bins - 1);
  ctx.beginPath();
  ctx.moveTo(0, midY);
  for (let i = 0; i < bins; i++) {
    const x = i * stepX;
    const y = midY - samples[i]! * maxAmp;
    if (i === 0) ctx.lineTo(x, y);
    else {
      const px = (i - 1) * stepX;
      const py = midY - samples[i - 1]! * maxAmp;
      const cx = (px + x) * 0.5;
      ctx.quadraticCurveTo(px, py, cx, (py + y) * 0.5);
    }
  }
  ctx.lineTo(width, midY);
  for (let i = bins - 1; i >= 0; i--) {
    const x = i * stepX;
    const y = midY + samples[i]! * maxAmp * 0.85;
    if (i === bins - 1) ctx.lineTo(x, y);
    else {
      const nx = (i + 1) * stepX;
      const ny = midY + samples[i + 1]! * maxAmp * 0.85;
      const cx = (nx + x) * 0.5;
      ctx.quadraticCurveTo(nx, ny, cx, (ny + y) * 0.5);
    }
  }
  ctx.closePath();
  ctx.fillStyle = fillGrad;
  ctx.fill();

  // Crisp upper resonance crest
  ctx.strokeStyle = primaryColor;
  ctx.lineWidth = 1.35;
  ctx.lineCap = "round";
  ctx.beginPath();
  for (let i = 0; i < bins; i++) {
    const x = i * stepX;
    const y = midY - samples[i]! * maxAmp;
    if (i === 0) ctx.moveTo(x, y);
    else {
      const px = (i - 1) * stepX;
      const py = midY - samples[i - 1]! * maxAmp;
      const cx = (px + x) * 0.5;
      ctx.quadraticCurveTo(px, py, cx, (py + y) * 0.5);
    }
  }
  ctx.lineTo(width, midY);
  ctx.stroke();

  ctx.restore();
}
