import { useEffect } from "react";
import { orchestratorLive } from "../model/orchestrator.js";
import type { AppState } from "../model/store.js";
import { renderScheduler, setEffectsPreference } from "../rendering/index.js";
import { useApp } from "./context.js";

/** Whether this machine is running a model right now: one loading, one answering, one with a queue, or a run placed on its GPUs. */
export function localInferenceBusy(state: Pick<AppState, "localRuntime" | "threads">): boolean {
  const runtime = state.localRuntime;
  if (runtime && ((runtime.queueDepth ?? 0) > 0 || runtime.instances.some((i) => i.status === "starting" || i.activeRequests > 0))) return true;
  for (const thread of Object.values(state.threads)) {
    for (const run of thread.orchestratorRuns ?? []) {
      if (!orchestratorLive(run)) continue;
      if (run.waves.some((w) => w.dispatches.some((d) => d.status === "running" && (d.gpuIds?.length ?? 0) > 0))) return true;
    }
  }
  return false;
}

/** Hands the renderer what it must respect: the effects the user chose, and local inference, which comes first. */
export function LightGovernor(): null {
  const effects = useApp((s) => s.prefs.visualEffects);
  const busy = useApp(localInferenceBusy);

  useEffect(() => {
    setEffectsPreference(effects);
    document.documentElement.dataset.effects = effects;
  }, [effects]);

  useEffect(() => {
    renderScheduler.setYielding(busy);
    return () => renderScheduler.setYielding(false);
  }, [busy]);

  return null;
}
