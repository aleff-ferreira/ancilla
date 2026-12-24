import type { OrchestratorArtifactView, OrchestratorDispatchView, OrchestratorRunView } from "../types.js";

/**
 * What the Orchestrator field shows moving, derived from two snapshots of the same run. Every event has a cause that can
 * be read off the runtime's own records: a dispatch that began, a tool that was called, tokens that came back, an
 * artifact that was committed. Equal snapshots give no events, so light travels only when something happened.
 */

export type FieldCause = "dispatched" | "transferred" | "tokens" | "tool" | "committed" | "verdict" | "stopped" | "epoch" | "merging" | "finished";

export type FieldEvent =
  | { readonly type: "pulse"; readonly conduit: string; readonly energy: number; readonly reverse?: boolean; readonly cause: FieldCause }
  | { readonly type: "charge"; readonly port: string; readonly energy: number; readonly cause: FieldCause };

/** Names shared by the topology and the events that travel it. */
export const fieldIds = {
  lead: "lead",
  synth: "synth",
  fromLead: (dispatchId: string): string => `lead>${dispatchId}`,
  between: (from: string, to: string): string => `${from}>${to}`,
  toSynth: (dispatchId: string): string => `${dispatchId}>synth`,
  plan: (agentKey: string): string => `plan>${agentKey}`,
  portIn: (dispatchId: string): string => `${dispatchId}:in`,
  portOut: (dispatchId: string): string => `${dispatchId}:out`,
} as const;

/** The dispatches of earlier waves whose artifacts this one was given to read or to check, in wave order. */
export function dispatchSources(run: Pick<OrchestratorRunView, "waves">, dispatch: OrchestratorDispatchView): { readonly id: string; readonly verifies: boolean }[] {
  const wanted = new Set(dispatch.dependsOnArtifacts);
  if (dispatch.verifyArtifactId) wanted.add(dispatch.verifyArtifactId);
  if (wanted.size === 0) return [];
  const out: { id: string; verifies: boolean }[] = [];
  for (const wave of run.waves) {
    if (wave.wave >= dispatch.wave) continue;
    for (const d of wave.dispatches) {
      if (d.artifactId && wanted.has(d.artifactId)) out.push({ id: d.dispatchId, verifies: d.artifactId === dispatch.verifyArtifactId });
    }
  }
  return out;
}

/** 1 when a check held, 0 when it was contradicted, between the two when it found issues, 0.5 while nobody knows. */
export function verdictPhase(verdict: OrchestratorArtifactView["verdict"] | undefined): number {
  switch (verdict) {
    case "verified": return 1;
    case "contradicted": return 0;
    case "issues-found": return 0.22;
    default: return 0.5;
  }
}

const running = (d: OrchestratorDispatchView | undefined): boolean => d?.status === "running" && !d.abortedStale;

/** The energy of a burst of tokens: more is brighter, and a thousand is not a thousand times one. */
export function tokenEnergy(tokens: number): number {
  return tokens > 0 ? Math.min(0.9, 0.34 + Math.log10(1 + tokens) * 0.14) : 0.34;
}

export function fieldEventsBetween(before: OrchestratorRunView | null, after: OrchestratorRunView): FieldEvent[] {
  if (!before || before.runId !== after.runId) return [];
  const events: FieldEvent[] = [];
  const was = new Map<string, OrchestratorDispatchView>();
  for (const wave of before.waves) for (const d of wave.dispatches) was.set(d.dispatchId, d);
  const known = new Set(before.blackboard.map((a) => a.artifactId));
  const artifacts = new Map(after.blackboard.map((a) => [a.artifactId, a]));
  const epoch = (after.resilience?.stateEpoch ?? 1) > (before.resilience?.stateEpoch ?? 1);

  for (const wave of after.waves) {
    for (const d of wave.dispatches) {
      const prev = was.get(d.dispatchId);
      const sources = dispatchSources(after, d);
      const id = d.dispatchId;
      if (running(d) && !running(prev)) {
        if (sources.length === 0) events.push({ type: "pulse", conduit: fieldIds.fromLead(id), energy: 1.1, cause: "dispatched" });
        for (const s of sources) events.push({ type: "pulse", conduit: fieldIds.between(s.id, id), energy: 1, cause: "transferred" });
      } else if (running(d) && epoch && sources.length === 0) {
        events.push({ type: "pulse", conduit: fieldIds.fromLead(id), energy: 0.8, cause: "epoch" });
      }
      if (prev) {
        const tools = d.toolCalls - prev.toolCalls;
        if (tools > 0) {
          const energy = Math.min(1.1, 0.5 + 0.15 * tools);
          events.push({ type: "charge", port: fieldIds.portIn(id), energy, cause: "tool" }, { type: "charge", port: fieldIds.portOut(id), energy: energy * 0.7, cause: "tool" });
        }
        const tokens = (d.usage?.outputTokens ?? 0) - (prev.usage?.outputTokens ?? 0);
        const said = d.preview !== null && d.preview !== prev.preview;
        if (tokens > 0 || said) {
          const energy = tokenEnergy(Math.max(0, tokens));
          // What it writes comes back to the run through the Lead's own conduit. One fed by other agents has none.
          if (sources.length === 0) events.push({ type: "pulse", conduit: fieldIds.fromLead(id), energy, reverse: true, cause: "tokens" });
          else events.push({ type: "charge", port: fieldIds.portOut(id), energy, cause: "tokens" });
        }
        if (d.status !== prev.status && (d.status === "failed" || d.status === "timed_out")) {
          events.push({ type: "charge", port: fieldIds.portIn(id), energy: 1, cause: "stopped" });
        }
      }
      const artifact = d.artifactId ? artifacts.get(d.artifactId) : undefined;
      if (artifact && !known.has(artifact.artifactId) && !d.abortedStale) {
        events.push({ type: "pulse", conduit: fieldIds.toSynth(id), energy: 1.2, cause: "committed" });
        if (artifact.verdict) {
          for (const s of sources) if (s.verifies) events.push({ type: "pulse", conduit: fieldIds.between(s.id, id), energy: 0.9, cause: "verdict" });
        }
      }
    }
  }
  if (after.phase === "synthesizing" && before.phase !== "synthesizing") {
    for (const wave of after.waves) {
      for (const d of wave.dispatches) {
        if (d.artifactId && artifacts.has(d.artifactId) && !d.abortedStale && known.has(d.artifactId)) {
          events.push({ type: "pulse", conduit: fieldIds.toSynth(d.dispatchId), energy: 1.1, cause: "merging" });
        }
      }
    }
  }
  if (after.status === "completed" && before.status !== "completed") events.push({ type: "charge", port: fieldIds.synth, energy: 1.3, cause: "finished" });
  return events;
}
