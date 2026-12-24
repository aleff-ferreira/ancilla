import { useEffect, useState } from "react";
import { orchestratorLive } from "../model/orchestrator.js";
import type { AppState } from "../model/store.js";
import { renderScheduler, setEffectsPreference, type EffectsPreference, type RenderQuality } from "../rendering/index.js";
import { useApp } from "./context.js";

/** Whether this machine is running a model right now: one loading, one answering, one with a queue, or a run placed on its GPUs. */
export function localInferenceBusy(state: Pick<AppState, "localRuntime" | "threads">): boolean {
  const runtime = state.localRuntime;
  if (runtime) {
    const answering = runtime.answering ?? runtime.instances.some((i) => i.activeRequests > 0);
    if (answering || (runtime.queueDepth ?? 0) > 0 || runtime.instances.some((i) => i.status === "starting")) return true;
  }
  for (const thread of Object.values(state.threads)) {
    for (const run of thread.orchestratorRuns ?? []) {
      if (!orchestratorLive(run)) continue;
      if (run.waves.some((w) => w.dispatches.some((d) => d.status === "running" && (d.gpuIds?.length ?? 0) > 0))) return true;
    }
  }
  return false;
}

/** What the stylesheet may spend. A local model at work, or frames that keep coming late, take the blur behind windows and the idle sheen. */
export function sheetQuality(effects: EffectsPreference, busy: boolean, pace: RenderQuality): RenderQuality {
  if (effects === "full") return "high";
  return busy ? "low" : pace;
}

/** Hands the renderer what it must respect: the effects the user chose, and local inference, which comes first. */
export function LightGovernor(): null {
  const chosen = useApp((s) => s.prefs.visualEffects);
  const busy = useApp(localInferenceBusy);
  const [still, setStill] = useState(false);
  // Where even the lowest quality only stutters, holding still is what is left.
  const effects = chosen === "auto" && still ? "calm" : chosen;

  useEffect(() => renderScheduler.subscribeStill(setStill), []);

  useEffect(() => {
    setEffectsPreference(effects);
    document.documentElement.dataset.effects = effects;
  }, [effects]);

  useEffect(() => {
    renderScheduler.setYielding(busy);
    return () => renderScheduler.setYielding(false);
  }, [busy]);

  useEffect(() => {
    const root = document.documentElement;
    const stop = renderScheduler.subscribeQuality((pace) => {
      root.dataset.quality = sheetQuality(effects, busy, pace);
    });
    return () => {
      stop();
      delete root.dataset.quality;
    };
  }, [effects, busy]);

  return null;
}
