/**
 * How much the interface may move and draw, as the user asked for it.
 *
 * - `auto`: the default. The GPU draws the living surfaces, quality follows the measured frame time, and a machine whose
 *   WebGL is emulated on the CPU gets the Canvas2D versions, so drawing never takes cores from local inference. One that
 *   cannot show motion at all is given `calm` for a while.
 * - `full`: the highest quality, held there, emulated WebGL included.
 * - `calm`: every surface keeps its light and depth and holds still, as with the system's reduced-motion setting.
 */
export type EffectsPreference = "auto" | "full" | "calm";

export const EFFECTS_PREFERENCES: readonly EffectsPreference[] = ["auto", "full", "calm"];

let preference: EffectsPreference = "auto";
const listeners = new Set<() => void>();

export function isEffectsPreference(value: unknown): value is EffectsPreference {
  return value === "auto" || value === "full" || value === "calm";
}

export function getEffectsPreference(): EffectsPreference {
  return preference;
}

export function setEffectsPreference(next: EffectsPreference): void {
  if (next === preference) return;
  preference = next;
  for (const listener of [...listeners]) listener();
}

export function subscribeEffectsPreference(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
