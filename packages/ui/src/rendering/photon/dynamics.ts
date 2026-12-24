import type { ConduitTone, SynapticConduitItem, SynapticEdgeKind, SynapticNodeItem, SynapticPoint } from "../opticalField.js";
import type { LinearRgb, PhotonPalette } from "./palette.js";

/**
 * What the synaptic field is doing, apart from how it is drawn. Conduits open, grow, change colour and settle; spikes
 * travel along them at a finite speed and charge the port they reach. A spike exists only because a caller launched it
 * for something that happened: there is no clock here that invents traffic. When nothing is open, growing or travelling
 * the field is `quiet`, and whoever draws it can stop until the next event.
 */

export const SPIKE_SLOTS = 6;

export interface FieldSpike {
  /** How far the front has come from its own start, css px. Negative while it waits its turn. */
  at: number;
  energy: number;
  /** Travels from the far end back to the source. */
  reverse: boolean;
  /** css px per ms. */
  speed: number;
}

export interface FieldConduit {
  readonly id: string;
  item: SynapticConduitItem;
  /** x, y pairs along the curve, evenly spaced by arc length. */
  points: Float32Array;
  length: number;
  /** How open it is now: 0 dark glass, 1 carrying work. */
  level: number;
  /** 1 while it is carrying live work, eased. */
  live: number;
  /** How much of it exists yet, from the source. */
  grow: number;
  /** 1 shown, 0 gone. */
  fade: number;
  leaving: boolean;
  color: [number, number, number];
  source: [number, number, number];
  /** What two arms that recombine give: 1 in phase, 0 cancelled, 0.5 not known. */
  phase: number;
  readonly spikes: FieldSpike[];
  readonly seed: number;
}

export interface FieldPort {
  readonly id: string;
  item: SynapticNodeItem;
  level: number;
  charge: number;
  color: [number, number, number];
}

export interface FieldInput {
  readonly conduits: readonly SynapticConduitItem[];
  readonly nodes?: readonly SynapticNodeItem[];
}

export interface PulseOptions {
  readonly reverse?: boolean;
  /** Wait this long before leaving, ms. */
  readonly delay?: number;
}

const OPEN_MS = 170;
const COLOR_MS = 210;
const FADE_MS = 190;
const CHARGE_MS = 520;
const MAX_ENERGY = 1.6;
const MERGE_PX = 24;

export function hashSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 9973) / 9973;
}

/** Travel time grows with distance but stays inside what the eye can follow. */
export function travelMs(length: number): number {
  return Math.max(260, Math.min(1100, 240 + length * 1.25));
}

/** A conduit leaves and enters square to the card it is docked on: sideways between columns, downwards when stacked. */
export function controlPoints(c: SynapticConduitItem): [SynapticPoint, SynapticPoint] {
  if (c.c1 && c.c2) return [c.c1, c.c2];
  const dx = c.to.x - c.from.x;
  const dy = c.to.y - c.from.y;
  if (c.axis === "y" || (c.axis === undefined && Math.abs(dx) < 1)) {
    const hold = dy * 0.55;
    return [c.c1 ?? { x: c.from.x, y: c.from.y + hold }, c.c2 ?? { x: c.to.x, y: c.to.y - hold }];
  }
  const hold = dx * (Math.abs(dy) > Math.abs(dx) ? 0.68 : 0.52);
  return [c.c1 ?? { x: c.from.x + hold, y: c.from.y }, c.c2 ?? { x: c.to.x - hold, y: c.to.y }];
}

/** How much light comes out of a check where its two arms meet again: more when the claim held, next to none when not. */
export function recombined(kind: SynapticEdgeKind | undefined, phase = 0.5): number {
  return kind === "verify" ? 0.06 + 1.34 * phase : 1;
}

/** Slow, small wander off the ideal curve, nothing at either end: grown rather than plotted. */
function wander(x: number, length: number, seed: number): number {
  const reach = Math.min(1.5, length * 0.011);
  const a = Math.sin(x * 5.1 + seed * 40) * 0.6 + Math.sin(x * 9.7 + seed * 93) * 0.4;
  return a * reach * Math.sin(Math.PI * x);
}

type Cubic = readonly [SynapticPoint, SynapticPoint, SynapticPoint, SynapticPoint];

/** How far beside its card a conduit has turned into the lane, css px. */
const LANE_TURN = 24;
/** How hard it turns when it goes round the end of its card, css px: it stays within three quarters of that. */
const ROUND_TURN = 16;

/**
 * One curve, or three when it passes columns by: into the lane, along it, and out to the port. One that leads to another
 * card of its own column goes round the end of the first, back through the gap beside it, and round into the other.
 */
function piecesOf(c: SynapticConduitItem): readonly Cubic[] {
  const [c1, c2] = controlPoints(c);
  if (c.lane === undefined || Math.abs(c.to.x - c.from.x) < LANE_TURN * 2.4) return [[c.from, c1, c2, c.to]];
  const along = (a: SynapticPoint, b: SynapticPoint): Cubic => [a, { x: a.x + (b.x - a.x) / 3, y: a.y }, { x: a.x + ((b.x - a.x) * 2) / 3, y: b.y }, b];
  if (c.to.x < c.from.x) {
    const a = { x: c.from.x, y: c.lane };
    const b = { x: c.to.x, y: c.lane };
    return [
      [c.from, { x: a.x + ROUND_TURN, y: c.from.y }, { x: a.x + ROUND_TURN, y: a.y }, a],
      along(a, b),
      [b, { x: b.x - ROUND_TURN, y: b.y }, { x: b.x - ROUND_TURN, y: c.to.y }, c.to],
    ];
  }
  const a = { x: c.from.x + LANE_TURN, y: c.lane };
  const b = { x: c.to.x - LANE_TURN, y: c.lane };
  const bend = LANE_TURN * 0.62;
  return [
    [c.from, { x: c.from.x + bend, y: c.from.y }, { x: a.x - bend, y: a.y }, a],
    along(a, b),
    [b, { x: b.x + bend, y: b.y }, { x: c.to.x - bend, y: c.to.y }, c.to],
  ];
}

/** The curve resampled at equal steps of arc length, so light moves along it at one speed. */
export function sampleConduit(c: SynapticConduitItem, seed = 0): { points: Float32Array; length: number } {
  const pieces = piecesOf(c);
  const each = pieces.length > 1 ? 32 : 72;
  const fine = each * pieces.length;
  const xs = new Float32Array(fine + 1);
  const ys = new Float32Array(fine + 1);
  const run = new Float32Array(fine + 1);
  for (let i = 0; i <= fine; i += 1) {
    const piece = Math.min(pieces.length - 1, Math.floor(i / each));
    const [p0, p1, p2, p3] = pieces[piece] as Cubic;
    const t = (i - piece * each) / each;
    const u = 1 - t;
    const a = u * u * u;
    const b = 3 * u * u * t;
    const d = 3 * u * t * t;
    const e = t * t * t;
    xs[i] = a * p0.x + b * p1.x + d * p2.x + e * p3.x;
    ys[i] = a * p0.y + b * p1.y + d * p2.y + e * p3.y;
    run[i] = i === 0 ? 0 : (run[i - 1] as number) + Math.hypot((xs[i] as number) - (xs[i - 1] as number), (ys[i] as number) - (ys[i - 1] as number));
  }
  const length = Math.max(1, run[fine] as number);
  // Round the end of a card the turns are tight.
  const step = c.to.x < c.from.x ? 3 : 6;
  const n = Math.max(8, Math.min(c.lane === undefined ? 64 : 110, Math.ceil(length / step)));
  const points = new Float32Array((n + 1) * 2);
  let j = 0;
  for (let i = 0; i <= n; i += 1) {
    const want = (length * i) / n;
    while (j < fine - 1 && (run[j + 1] as number) < want) j += 1;
    const span = Math.max(1e-6, (run[j + 1] as number) - (run[j] as number));
    const f = Math.max(0, Math.min(1, (want - (run[j] as number)) / span));
    const tx = ((xs[j + 1] as number) - (xs[j] as number)) / span;
    const ty = ((ys[j + 1] as number) - (ys[j] as number)) / span;
    // Conduits that share a lane must lie on it exactly, so only the free ones wander.
    const off = seed > 0 && c.lane === undefined ? wander(i / n, length, seed) : 0;
    points[i * 2] = (xs[j] as number) + ((xs[j + 1] as number) - (xs[j] as number)) * f - ty * off;
    points[i * 2 + 1] = (ys[j] as number) + ((ys[j + 1] as number) - (ys[j] as number)) * f + tx * off;
  }
  return { points, length };
}

export function pointAt(conduit: Pick<FieldConduit, "points">, t: number): SynapticPoint {
  const n = conduit.points.length / 2 - 1;
  const f = Math.max(0, Math.min(1, t)) * n;
  const i = Math.min(n - 1, Math.floor(f));
  const k = f - i;
  const p = conduit.points;
  return {
    x: (p[i * 2] as number) + ((p[i * 2 + 2] as number) - (p[i * 2] as number)) * k,
    y: (p[i * 2 + 1] as number) + ((p[i * 2 + 3] as number) - (p[i * 2 + 1] as number)) * k,
  };
}

function toneOf(palette: PhotonPalette, tone: ConduitTone | undefined, fallback: ConduitTone): LinearRgb {
  return palette.tones[tone ?? fallback];
}

/** How open a conduit is when it is still: carrying work, settled after it, or only wired. */
export function levelFor(item: SynapticConduitItem): number {
  if (item.abortedStale) return 0.16;
  if (item.active) return 1;
  if (item.level !== undefined) return Math.max(0, Math.min(1, item.level));
  return item.tone === "ok" || item.tone === "brand" ? 0.36 : item.tone === "danger" || item.tone === "warn" ? 0.4 : 0.26;
}

function idOf(item: SynapticConduitItem, index: number): string {
  return item.id ?? `${item.kind ?? "data"}#${index}`;
}

const near = (a: number, b: number, eps = 0.004) => Math.abs(a - b) < eps;

function ease(current: number, target: number, dt: number, tau: number): number {
  return near(current, target, 0.0015) ? target : current + (target - current) * (1 - Math.exp(-dt / tau));
}

function easeColor(current: [number, number, number], target: LinearRgb, dt: number): boolean {
  let still = true;
  for (let i = 0; i < 3; i += 1) {
    const next = ease(current[i] as number, target[i] as number, dt, COLOR_MS);
    if (next !== target[i]) still = false;
    current[i] = next;
  }
  return still;
}

export class SynapticDynamics {
  readonly conduits = new Map<string, FieldConduit>();
  readonly ports = new Map<string, FieldPort>();
  private palette: PhotonPalette;
  private synced = false;
  private still = false;

  constructor(palette: PhotonPalette) {
    this.palette = palette;
  }

  /** True when nothing will change until something new happens. */
  get quiet(): boolean {
    return this.still;
  }

  /** True while a spike is on its way or a port is still lit by one. */
  get busy(): boolean {
    for (const c of this.conduits.values()) if (c.spikes.length > 0 || c.grow < 1) return true;
    for (const p of this.ports.values()) if (p.charge > 0.01) return true;
    return false;
  }

  setPalette(palette: PhotonPalette): void {
    if (palette === this.palette) return;
    this.palette = palette;
    this.still = false;
  }

  /**
   * Takes the topology as it is now. A conduit seen for the first time grows from its source, except on the first call,
   * where what is already there is simply there (`grow` asks for it to be drawn in).
   */
  sync(input: FieldInput, options: { grow?: boolean } = {}): void {
    const first = !this.synced;
    this.synced = true;
    this.still = false;
    const seen = new Set<string>();
    input.conduits.forEach((item, index) => {
      const id = idOf(item, index);
      seen.add(id);
      const existing = this.conduits.get(id);
      if (existing) {
        const moved =
          existing.item.from.x !== item.from.x || existing.item.from.y !== item.from.y || existing.item.to.x !== item.to.x || existing.item.to.y !== item.to.y || existing.item.lane !== item.lane;
        existing.item = item;
        existing.leaving = false;
        if (moved) {
          const { points, length } = sampleConduit(item, existing.seed);
          const ratio = length / existing.length;
          for (const spike of existing.spikes) {
            spike.at *= ratio;
            spike.speed *= ratio;
          }
          existing.points = points;
          existing.length = length;
        }
        return;
      }
      const seed = hashSeed(id);
      const { points, length } = sampleConduit(item, seed);
      const color = toneOf(this.palette, item.abortedStale ? "warn" : item.tone, "cyber");
      const source = toneOf(this.palette, item.sourceTone ?? "brand", "brand");
      const arrive = first && !options.grow;
      this.conduits.set(id, {
        id,
        item,
        points,
        length,
        level: arrive ? levelFor(item) : 0.1,
        live: arrive && item.active ? 1 : 0,
        grow: arrive ? 1 : 0,
        fade: 1,
        leaving: false,
        color: [color[0], color[1], color[2]],
        source: [source[0], source[1], source[2]],
        phase: item.phase ?? 0.5,
        spikes: [],
        seed,
      });
    });
    for (const [id, c] of this.conduits) if (!seen.has(id)) c.leaving = true;

    const portsSeen = new Set<string>();
    (input.nodes ?? []).forEach((item, index) => {
      const id = item.id ?? `port#${index}`;
      portsSeen.add(id);
      const existing = this.ports.get(id);
      if (existing) {
        existing.item = item;
        return;
      }
      const color = toneOf(this.palette, item.tone, "cyber");
      this.ports.set(id, { id, item, level: first && !options.grow ? (item.active ? 1 : 0.3) : 0, charge: 0, color: [color[0], color[1], color[2]] });
    });
    for (const id of [...this.ports.keys()]) if (!portsSeen.has(id)) this.ports.delete(id);
  }

  /** Launches one spike along a conduit. Two that would leave together become one brighter one. */
  pulse(id: string, energy: number, options: PulseOptions = {}): boolean {
    const c = this.conduits.get(id);
    if (!c || c.leaving || c.item.abortedStale || !(energy > 0)) return false;
    const speed = c.length / travelMs(c.length);
    const at = -(options.delay ?? 0) * speed;
    const reverse = Boolean(options.reverse);
    const e = Math.min(MAX_ENERGY, energy);
    const twin = c.spikes.find((s) => s.reverse === reverse && Math.abs(s.at - at) < MERGE_PX);
    if (twin) twin.energy = Math.min(MAX_ENERGY, twin.energy + e * 0.6);
    else {
      if (c.spikes.length >= SPIKE_SLOTS) c.spikes.shift();
      c.spikes.push({ at, energy: e, reverse, speed });
    }
    this.still = false;
    return true;
  }

  /** Lights a port in place, for work that happens at a node and goes nowhere. */
  charge(portId: string, energy: number): void {
    const p = this.ports.get(portId);
    if (!p || !(energy > 0)) return;
    p.charge = Math.min(1.4, Math.max(p.charge, 0) * 0.5 + energy);
    this.still = false;
  }

  /** Advances by `dt` ms. */
  step(dtMs: number): void {
    const dt = Math.max(0, Math.min(64, dtMs));
    let still = true;
    for (const [id, c] of this.conduits) {
      if (c.leaving) {
        c.fade = Math.max(0, c.fade - dt / FADE_MS);
        if (c.fade <= 0) {
          this.conduits.delete(id);
          continue;
        }
        still = false;
      } else if (c.fade < 1) {
        c.fade = Math.min(1, c.fade + dt / FADE_MS);
        still = false;
      }
      const target = levelFor(c.item);
      if (c.grow < 1) {
        const time = travelMs(c.length) * 0.92;
        c.grow = Math.min(1, c.grow + dt / time);
        still = false;
        if (c.grow >= 1 && c.item.toPort) this.charge(c.item.toPort, 0.55);
      }
      const opened = ease(c.level, target, dt, OPEN_MS);
      const live = ease(c.live, c.item.active && !c.item.abortedStale ? 1 : 0, dt, OPEN_MS * 1.4);
      const phase = ease(c.phase, c.item.phase ?? 0.5, dt, 260);
      if (opened !== target || live !== (c.item.active && !c.item.abortedStale ? 1 : 0) || phase !== (c.item.phase ?? 0.5)) still = false;
      c.level = opened;
      c.live = live;
      c.phase = phase;
      if (!easeColor(c.color, toneOf(this.palette, c.item.abortedStale ? "warn" : c.item.tone, "cyber"), dt)) still = false;
      if (!easeColor(c.source, toneOf(this.palette, c.item.sourceTone ?? "brand", "brand"), dt)) still = false;
      if (live > 0) still = false;
      for (let i = c.spikes.length - 1; i >= 0; i -= 1) {
        const s = c.spikes[i] as FieldSpike;
        const before = s.at;
        s.at += s.speed * dt;
        if (before < c.length && s.at >= c.length) {
          const port = s.reverse ? c.item.fromPort : c.item.toPort;
          if (port) this.charge(port, s.reverse ? s.energy : s.energy * recombined(c.item.kind, c.phase));
        }
        // The wake leaves after the front: it is gone once its tail has cleared the end.
        if (s.at > c.length + 90) c.spikes.splice(i, 1);
        still = false;
      }
    }
    for (const p of this.ports.values()) {
      const target = p.item.active ? 1 : 0.3;
      p.level = ease(p.level, target, dt, OPEN_MS);
      if (p.level !== target) still = false;
      if (!easeColor(p.color, toneOf(this.palette, p.item.tone, "cyber"), dt)) still = false;
      if (p.charge > 0) {
        p.charge = p.charge < 0.006 ? 0 : p.charge * Math.exp(-dt / CHARGE_MS);
        still = false;
      }
    }
    this.still = still;
  }

  /** Jumps to where everything is heading, with nothing in flight: the still frame for reduced motion. */
  settle(): void {
    for (const [id, c] of this.conduits) {
      if (c.leaving) {
        this.conduits.delete(id);
        continue;
      }
      c.fade = 1;
      c.grow = 1;
      c.level = levelFor(c.item);
      c.live = c.item.active && !c.item.abortedStale ? 1 : 0;
      c.phase = c.item.phase ?? 0.5;
      const color = toneOf(this.palette, c.item.abortedStale ? "warn" : c.item.tone, "cyber");
      const source = toneOf(this.palette, c.item.sourceTone ?? "brand", "brand");
      for (let i = 0; i < 3; i += 1) {
        c.color[i] = color[i] as number;
        c.source[i] = source[i] as number;
      }
      c.spikes.length = 0;
    }
    for (const p of this.ports.values()) {
      p.level = p.item.active ? 1 : 0.3;
      p.charge = 0;
      const color = toneOf(this.palette, p.item.tone, "cyber");
      for (let i = 0; i < 3; i += 1) p.color[i] = color[i] as number;
    }
    this.still = true;
  }
}
