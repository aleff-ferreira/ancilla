import { useEffect, useRef, type RefObject } from "react";
import { useReducedMotionPreference } from "./capabilities.js";
import { controlPoints, pointAt, recombined, sampleConduit } from "./photon/dynamics.js";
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
  /** Names the conduit across updates, so it keeps its light when the layout moves. */
  readonly id?: string;
  readonly from: SynapticPoint;
  readonly to: SynapticPoint;
  readonly c1?: SynapticPoint;
  readonly c2?: SynapticPoint;
  /** Which way it leaves its card: "x" sideways (the default), "y" downwards. */
  readonly axis?: "x" | "y";
  /** Runs along a shared lane at this height between its ends, for a conduit that passes whole columns by. */
  readonly lane?: number;
  readonly tone?: ConduitTone;
  /** The colour at the source end, where it differs from the far end (brand by default). */
  readonly sourceTone?: ConduitTone;
  readonly kind?: SynapticEdgeKind;
  /** The ports a spike charges when it arrives at either end. */
  readonly fromPort?: string;
  readonly toPort?: string;
  /** How open it is at rest, 0..1, when its tone does not say. */
  readonly level?: number;
  /** For a verification: 1 the claim held, 0 it was contradicted, 0.5 not known yet. */
  readonly phase?: number;
  readonly active?: boolean;
  readonly abortedStale?: boolean;
  readonly bidirectional?: boolean;
  readonly weight?: number; // 0.5 .. 2.0
  readonly phaseOffset?: number;
  readonly gateAt?: number; // 0..1 parametric position of transistor gate diamond
  /** Light left by a recent runtime event, 0..1: it brightens the conduit and moves nothing. */
  readonly burstEnergy?: number;
  /** Spikes in flight: how far along each is (0..1 from the source), how strong, and whether it runs back. */
  readonly spikes?: readonly { readonly t: number; readonly energy: number; readonly reverse?: boolean }[];
  /** How much of it has grown, 0..1 from the source. */
  readonly grown?: number;
}

export interface SynapticNodeItem {
  readonly id?: string;
  readonly x: number;
  readonly y: number;
  readonly r?: number;
  readonly tone?: ConduitTone;
  readonly active?: boolean;
  readonly halo?: boolean;
  /** A small port on a specialist, drawn a little under the two cores' own. */
  readonly quiet?: boolean;
  /** Light still held from a spike that arrived, 0..1. */
  readonly charge?: number;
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
  readonly faultLines?: readonly SynapticFaultLineItem[];
  readonly harborAlert?: boolean;
  readonly convergence?: SynapticConvergenceSpec | null;
  readonly darkTheme?: boolean;
  readonly reducedMotion?: boolean;
  readonly showGrid?: boolean;
  readonly quality?: "high" | "medium" | "low";
  /** Cards the field passes behind, css px. */
  readonly cards?: readonly { readonly x: number; readonly y: number; readonly w: number; readonly h: number; readonly r?: number }[];
  /** Where the field's own zero sits in the canvas. */
  readonly origin?: SynapticPoint;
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

/**
 * The synaptic field on Canvas2D: what is drawn where WebGL is missing or emulated, and in the same language as the GPU
 * version (glass sheath, guided core, gates, ports). A packet is drawn only for a spike it is given, so a conduit that is
 * merely open is lit and still.
 */
export function drawSynapticField2D(ctx: CanvasRenderingContext2D, state: SynapticConduitSpec): void {
  const { width, height, timeSec, conduits } = state;
  if (width <= 0 || height <= 0) return;

  const dark = state.darkTheme ?? true;
  const reduced = state.reducedMotion ?? false;
  const quality = state.quality ?? "high";

  ctx.save();
  ctx.clearRect(0, 0, width, height);
  if (state.origin) ctx.translate(state.origin.x, state.origin.y);
  const cards = state.cards ?? [];
  if (cards.length > 0 && typeof ctx.clip === "function") {
    // Everything but the cards: the field runs behind them.
    ctx.beginPath();
    ctx.rect(-(state.origin?.x ?? 0), -(state.origin?.y ?? 0), width, height);
    for (const card of cards) ctx.rect(card.x + 1, card.y + 1, Math.max(0, card.w - 2), Math.max(0, card.h - 2));
    ctx.clip("evenodd");
  }

  if (state.showGrid) {
    const step = 18;
    ctx.fillStyle = dark ? "rgba(56, 206, 232, 0.11)" : "rgba(16, 152, 110, 0.09)";
    for (let x = step * 0.5; x < width; x += step) {
      for (let y = step * 0.5; y < height; y += step) {
        ctx.fillRect(x - 0.5, y - 0.5, 1.1, 1.1);
      }
    }
  }

  // Primary synaptic conduits
  for (let i = 0; i < conduits.length; i++) {
    const conduit = conduits[i]!;
    const [c1, c2] = controlPoints(conduit);
    const sampled = conduit.lane === undefined ? null : sampleConduit(conduit);
    const at = (t: number): SynapticPoint => (sampled ? pointAt(sampled, t) : cubicPoint(conduit.from, c1, c2, conduit.to, t));
    const aborted = Boolean(conduit.abortedStale);
    const kind = conduit.kind ?? "data";
    const tone = aborted ? "warn" : (conduit.tone ?? "cyber");
    const rgb = toneRgb(tone, dark);
    const active = Boolean(conduit.active) && !aborted;
    const weight = conduit.weight ?? 1;
    const lift = clamp01(conduit.burstEnergy ?? 0);
    const grown = clamp01(conduit.grown ?? 1);
    const settled = conduit.level === undefined ? tone === "ok" || tone === "brand" : conduit.level > 0.3;
    const trace = () => {
      ctx.beginPath();
      ctx.moveTo(conduit.from.x, conduit.from.y);
      if (grown >= 0.999 && !sampled) {
        ctx.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, conduit.to.x, conduit.to.y);
        return;
      }
      const steps = sampled ? sampled.points.length / 2 - 1 : 20;
      for (let k = 1; k <= steps; k++) {
        const p = at((grown * k) / steps);
        ctx.lineTo(p.x, p.y);
      }
    };

    // The glass sheath, and a haze round it only while it carries work
    if (!aborted) {
      ctx.lineCap = "round";
      if (active && quality !== "low") {
        ctx.strokeStyle = rgba(rgb, (dark ? 0.09 : 0.08) + lift * 0.07);
        ctx.lineWidth = 9 * weight;
        trace();
        ctx.stroke();
      }
      ctx.strokeStyle = rgba(rgb, active ? 0.24 : 0.15);
      ctx.lineWidth = 4 * weight;
      trace();
      ctx.stroke();
    }

    // The core, with the dash of its edge kind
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
      const brandRgb = toneRgb(conduit.sourceTone ?? "brand", dark);
      const near = (active ? 0.7 : settled ? 0.42 : 0.28) + lift * 0.25;
      // What is left of a check at its far end says how it came out.
      const far = ((active ? 0.86 : settled ? 0.5 : 0.32) + lift * 0.14) * (active ? 1 : recombined(kind, conduit.phase));
      grad.addColorStop(0, rgba(brandRgb, near));
      grad.addColorStop(0.5, rgba(rgb, (near + far) / 2));
      grad.addColorStop(1, rgba(rgb, far));
      ctx.strokeStyle = grad;
    }
    ctx.lineWidth = (active ? 1.35 : 1.05) * weight;
    ctx.lineCap = "round";
    trace();
    ctx.stroke();
    ctx.restore();

    // Secondary verification/repair/debate edge-kind signature (zero noise)
    if (!aborted && grown > 0.6 && (kind === "verify" || kind === "repair" || kind === "debate")) {
      const mid = at(0.5);
      const prev = at(0.45);
      const angle = Math.atan2(mid.y - prev.y, mid.x - prev.x);
      ctx.save();
      ctx.translate(mid.x, mid.y);
      ctx.rotate(angle);
      ctx.strokeStyle = rgba(rgb, active ? 0.85 : 0.48);
      ctx.lineWidth = 1.15;
      ctx.beginPath();
      if (kind === "verify") {
        // Double cross-check bars perpendicular to verification beam
        ctx.moveTo(-2.2, -3.2);
        ctx.lineTo(-2.2, 3.2);
        ctx.moveTo(2.2, -3.2);
        ctx.lineTo(2.2, 3.2);
      } else if (kind === "repair") {
        // Mend chevron
        ctx.moveTo(-3, -2.8);
        ctx.lineTo(1.5, 0);
        ctx.lineTo(-3, 2.8);
      } else {
        // Opposing phase chevrons for debate
        ctx.moveTo(-2.5, -2.6);
        ctx.lineTo(-0.5, 0);
        ctx.lineTo(-2.5, 2.6);
        ctx.moveTo(2.5, -2.6);
        ctx.lineTo(0.5, 0);
        ctx.lineTo(2.5, 2.6);
      }
      ctx.stroke();
      ctx.restore();
    }

    // Distinct amber/slate slashed stall marker for abortedStale dispatches
    if (aborted) {
      const sp = at(0.5);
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

    // Micro-transistor switching gate diamond: its channel is open while the conduit carries work
    if (conduit.gateAt !== undefined && !aborted && grown > conduit.gateAt) {
      const gp = at(clamp01(conduit.gateAt));
      const r = 2.5;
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
      if (active) {
        ctx.fillStyle = rgba(rgb, 0.7 + lift * 0.3);
        ctx.fillRect(-1.1, -1.1, 2.2, 2.2);
      }
      ctx.restore();
    }

    // Spikes: a hot crest with a wake that thins out behind it. Reduced motion holds the field still and draws none.
    if (!reduced && !aborted && conduit.spikes) {
      for (const spike of conduit.spikes) {
        const head = spike.reverse ? 1 - spike.t : spike.t;
        ctx.globalAlpha = head > 0.74 ? Math.min(1, recombined(kind, conduit.phase)) : 1;
        const wake = 0.3;
        const steps = 9;
        ctx.lineCap = "round";
        for (let k = steps; k >= 1; k--) {
          const a = spike.reverse ? head + (wake * k) / steps : head - (wake * k) / steps;
          const b = spike.reverse ? head + (wake * (k - 1)) / steps : head - (wake * (k - 1)) / steps;
          if (Math.min(a, b) < 0 || Math.max(a, b) > 1) continue;
          const pa = at(a);
          const pb = at(b);
          const f = 1 - k / (steps + 1);
          ctx.strokeStyle = rgba(rgb, 0.85 * f * f * Math.min(1, spike.energy));
          ctx.lineWidth = (1.2 + 1.3 * f) * weight;
          ctx.beginPath();
          ctx.moveTo(pa.x, pa.y);
          ctx.lineTo(pb.x, pb.y);
          ctx.stroke();
        }
        if (head < 0 || head > 1) continue;
        const pt = at(head);
        const haloR = 4.2 + Math.min(1.4, spike.energy) * 2.4;
        const glow = ctx.createRadialGradient(pt.x, pt.y, 0.3, pt.x, pt.y, haloR);
        glow.addColorStop(0, dark ? "rgba(255, 255, 255, 0.95)" : rgba(rgb, 1));
        glow.addColorStop(0.34, rgba(rgb, 0.6 * Math.min(1, spike.energy)));
        glow.addColorStop(1, rgba(rgb, 0));
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, haloR, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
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
      const charge = clamp01(node.charge ?? 0);

      if (node.halo !== false) {
        const haloR = r * ((active ? 2.6 : 2) + charge * 1.6);
        const grad = ctx.createRadialGradient(node.x, node.y, r * 0.3, node.x, node.y, haloR);
        grad.addColorStop(0, rgba(rgb, (active ? 0.3 : 0.12) + charge * 0.4));
        grad.addColorStop(1, rgba(rgb, 0));
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(node.x, node.y, haloR, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.fillStyle = active ? (dark ? "rgba(255, 255, 255, 0.92)" : rgba(rgb, 0.92)) : rgba(rgb, 0.55);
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
    const right = width - 2 * (state.origin?.x ?? 0) - pad;
    const bottom = height - 2 * (state.origin?.y ?? 0) - pad;
    ctx.strokeStyle = rgba(alertRgb, pulse);
    ctx.lineWidth = 1.75;
    ctx.lineCap = "round";
    ctx.beginPath();
    // Top-left bracket
    ctx.moveTo(pad, pad + arm);
    ctx.lineTo(pad, pad);
    ctx.lineTo(pad + arm, pad);
    // Top-right bracket
    ctx.moveTo(right - arm, pad);
    ctx.lineTo(right, pad);
    ctx.lineTo(right, pad + arm);
    // Bottom-left bracket
    ctx.moveTo(pad, bottom - arm);
    ctx.lineTo(pad, bottom);
    ctx.lineTo(pad + arm, bottom);
    // Bottom-right bracket
    ctx.moveTo(right - arm, bottom);
    ctx.lineTo(right, bottom);
    ctx.lineTo(right, bottom - arm);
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

const RIBBON_MODES = 8;
const ribbonAmps = new Float32Array(RIBBON_MODES);

/**
 * The voice as a string held at both ends. Each of the eight bands drives one of its modes, the low ones long and slow,
 * the high ones short and quick, so a vowel and a consonant bend it differently. What is drawn is what an eye would see
 * of a moving string: its last few positions, and the room it swings through. With nobody speaking it is a still line;
 * no movement is made up. Returns whether it is moving.
 */
export function drawAcousticRibbon2D(
  ctx: CanvasRenderingContext2D,
  bands: ArrayLike<number>,
  micRms: number,
  voiceRms: number,
  palette: AcousticRibbonPalette,
): boolean {
  const { width, height } = palette;
  if (width <= 0 || height <= 0) return false;
  const dark = palette.darkTheme ?? true;
  const mic = clamp01(micRms);
  const voice = clamp01(voiceRms);
  const middle = height * 0.5;

  let peak = 0;
  let sum = 0;
  for (let k = 0; k < RIBBON_MODES; k += 1) {
    const at = bands.length > 1 ? (k / (RIBBON_MODES - 1)) * (bands.length - 1) : 0;
    const i = Math.floor(at);
    const low = clamp01(bands[i] ?? 0);
    const level = low + (clamp01(bands[Math.min(bands.length - 1, i + 1)] ?? low) - low) * (at - i);
    peak = Math.max(peak, level);
    const amp = level / (1 + 0.24 * k);
    ribbonAmps[k] = amp;
    sum += amp;
  }
  const energy = Math.max(mic, voice, peak);

  ctx.save();
  ctx.clearRect(0, 0, width, height);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (energy <= 0.004) {
    ctx.strokeStyle = palette.baselineColor ?? (dark ? "rgba(255, 255, 255, 0.16)" : "rgba(0, 0, 0, 0.15)");
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, middle);
    ctx.lineTo(width, middle);
    ctx.stroke();
    ctx.restore();
    return false;
  }
  if (sum <= 0) {
    // Loudness without a spectrum moves the first mode alone.
    ribbonAmps[0] = energy;
    sum = energy;
  }

  const speaking = voice >= mic;
  // One color for each speaker, the same as the lamp and the rods beside it: the assistant's accent, the person's brand.
  const ink = speaking ? (palette.voiceColor ?? (dark ? "rgb(122, 178, 250)" : "rgb(0, 88, 196)")) : (palette.micColor ?? (dark ? "rgb(52, 211, 153)" : "rgb(10, 128, 92)"));
  // Quiet speech should still be seen to move, and a shout should not leave the frame.
  const swing = (height * 0.46 * Math.min(1, 0.22 + 0.95 * Math.sqrt(energy))) / Math.max(sum * 0.62, 0.05);
  const still = Boolean(palette.reducedMotion);
  const time = still ? 0 : (palette.phaseSec ?? 0);
  const points = Math.max(20, Math.round(width / 2.5));

  const trace = (at: number) => {
    ctx.beginPath();
    for (let i = 0; i <= points; i += 1) {
      const u = i / points;
      let y = 0;
      for (let k = 0; k < RIBBON_MODES; k += 1) {
        const amp = ribbonAmps[k] as number;
        if (amp > 0.002) y += amp * Math.sin((k + 1) * Math.PI * u) * Math.cos(2 * Math.PI * (1.7 + 1.1 * k) * at + k * 1.9);
      }
      const limit = height * 0.47;
      const place = middle - limit * Math.tanh((y * swing) / limit);
      if (i === 0) ctx.moveTo(0, place);
      else ctx.lineTo(u * width, place);
    }
  };

  // The room it swings through.
  ctx.fillStyle = ink;
  ctx.globalAlpha = dark ? 0.13 : 0.09;
  ctx.beginPath();
  for (const side of [1, -1]) {
    for (let n = 0; n <= points; n += 1) {
      const i = side > 0 ? n : points - n;
      const u = i / points;
      let power = 0;
      for (let k = 0; k < RIBBON_MODES; k += 1) power += ((ribbonAmps[k] as number) * Math.sin((k + 1) * Math.PI * u)) ** 2;
      const reach = height * 0.47 * Math.tanh((Math.sqrt(power) * swing * 1.15) / (height * 0.47));
      const x = u * width;
      if (side > 0 && n === 0) ctx.moveTo(x, middle - reach);
      else ctx.lineTo(x, middle - side * reach);
    }
  }
  ctx.closePath();
  ctx.fill();

  ctx.strokeStyle = ink;
  if (!still) {
    ctx.lineWidth = 1;
    for (let past = 3; past >= 1; past -= 1) {
      ctx.globalAlpha = 0.34 / past;
      trace(time - past * 0.012);
      ctx.stroke();
    }
  }
  trace(time);
  ctx.globalAlpha = dark ? 0.2 : 0.12;
  ctx.lineWidth = 3.6;
  ctx.stroke();
  ctx.globalAlpha = 0.95;
  ctx.lineWidth = 1.3;
  ctx.stroke();
  if (dark) {
    ctx.strokeStyle = speaking ? "rgb(236, 245, 255)" : "rgb(235, 255, 248)";
    ctx.globalAlpha = 0.55 * Math.min(1, energy * 2);
    ctx.lineWidth = 0.6;
    ctx.stroke();
  }
  ctx.restore();
  return true;
}
