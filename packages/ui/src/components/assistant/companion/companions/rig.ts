/**
 * What moves on a studio companion, in the 160x160 avatar box: where its eyes are, how they work and what light they give.
 * The surface maps that go with it (`relief.generated.ts`) are read on demand, so a page that never shows a companion on
 * the GPU never loads them.
 *
 * `lens` looks through a glass dome and closes its iris to blink; `lid` does the same with eyelids; `visor` slides or dims
 * its light behind a slot; `core` is a body of light that flickers; `trace` is a beam on a screen and takes the shape of
 * the voice.
 */

export type EyeKind = "lens" | "lid" | "visor" | "core" | "trace";

export interface CompanionRig {
  /** Centre, half its height, and how wide it is seen for its height. */
  readonly eyes: readonly (readonly [x: number, y: number, r: number, wide: number])[];
  readonly kind: EyeKind;
  /** How far the light moves with its gaze, in eye radii. */
  readonly slide: number;
  /** How far it can turn before its art runs out, 0..1: open rings and thin legs show their backs sooner than a shell. */
  readonly turn: number;
  /** Where it comes nearest to the ground: centre, height and width in its own art, 0..1. */
  readonly foot: readonly [x: number, y: number, width: number];
  /** The colour of its own light, linear RGB with the brightest channel at 1. */
  readonly light: readonly [number, number, number];
}

export const COMPANION_RIG: Readonly<Record<string, CompanionRig>> = {
  vesper: { eyes: [[97, 73.4, 9.8, 0.95]], kind: "lens", slide: 0.34, turn: 1, foot: [0.504, 0.938, 0.203], light: [1.0, 0.598, 0.217] },
  atlas: { eyes: [[90.6, 78.6, 16.2, 0.96]], kind: "lens", slide: 0.4, turn: 1, foot: [0.514, 0.941, 0.473], light: [0.138, 0.454, 1.0] },
  turret: { eyes: [[61.6, 74.5, 7, 1]], kind: "visor", slide: 0.95, turn: 1, foot: [0.490, 0.938, 0.512], light: [1.0, 0.1, 0.114] },
  obelisk: { eyes: [[69.5, 78.4, 10.5, 1], [94.1, 78.4, 10.5, 1]], kind: "core", slide: 0, turn: 0.85, foot: [0.518, 0.938, 0.238], light: [0.224, 0.152, 1.0] },
  probe: { eyes: [[66.8, 85.3, 9.2, 0.94]], kind: "lens", slide: 0.34, turn: 0.85, foot: [0.459, 0.871, 0.340], light: [0.205, 1.0, 0.928] },
  astrolabe: { eyes: [[80, 79, 15, 1]], kind: "core", slide: 0.1, turn: 0.42, foot: [0.498, 0.938, 0.363], light: [1.0, 0.572, 0.205] },
  phosphor: { eyes: [[91.3, 75.8, 15.5, 0.92]], kind: "trace", slide: 0.2, turn: 0.95, foot: [0.516, 0.938, 0.492], light: [0.316, 1.0, 0.516] },
  nautilus: { eyes: [[59.7, 85.9, 18.2, 0.85]], kind: "lens", slide: 0.4, turn: 1, foot: [0.484, 0.918, 0.234], light: [1.0, 0.365, 0.067] },
  strix: { eyes: [[73.3, 56, 7.9, 0.98], [47.6, 57.1, 7.3, 0.62]], kind: "lid", slide: 0.3, turn: 1, foot: [0.660, 0.938, 0.242], light: [1.0, 0.495, 0.128] },
  kitsune: { eyes: [[37.2, 50.6, 5.4, 1]], kind: "visor", slide: 0.16, turn: 0.7, foot: [0.467, 0.906, 0.520], light: [0.219, 0.986, 1.0] },
  aegis: { eyes: [[57, 79.5, 12, 1]], kind: "visor", slide: 0, turn: 1, foot: [0.330, 0.938, 0.254], light: [0.115, 0.283, 1.0] },
  lantern: { eyes: [[80.6, 84.3, 16, 1]], kind: "core", slide: 0.08, turn: 0.66, foot: [0.498, 0.934, 0.145], light: [0.704, 0.22, 1.0] },
};

let maps: Promise<Readonly<Record<string, string>>> | null = null;

/** The surface maps of one companion, as a data URL; null when it has none or they cannot be read. */
export async function loadRelief(id: string): Promise<string | null> {
  if (!COMPANION_RIG[id]) return null;
  maps ??= import("./relief.generated.js").then((module) => module.COMPANION_RELIEF);
  try {
    return (await maps)[id] ?? null;
  } catch {
    maps = null;
    return null;
  }
}
