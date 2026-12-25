// Ancilla Web Demo: one orchestrated run, beat by beat
// A full collective run on made-up findings: three specialists work in parallel, check each other, disagree on one point,
// settle it and are merged. Each beat is a change a real server would report, so the interface has something true to show.
import type { OrchestratorArtifactView, OrchestratorDispatchView, OrchestratorRunView, OrchestratorWaveView } from "@ancilla/ui";
import { iso } from "./script.js";

export interface OrchestrationBeat {
  /** Milliseconds after the run began. */
  readonly at: number;
  readonly apply: (run: OrchestratorRunView, now: number) => OrchestratorRunView;
}

type Executor = OrchestratorRunView["blueprint"]["executors"][number];

const FINDINGS = [
  "A write-through cache keeps reads under 9 ms at the 99th percentile and never serves a price older than its row.",
  "Invalidation by event halves origin load, but a lost event leaves a stale price up to the 60 second limit.",
  "A request-scoped cache removes the duplicate reads inside one page and needs no invalidation at all.",
  "The replay shows 41% of reads repeat within a request, which the shared cache never sees.",
];

function dispatchOf(ex: Executor, wave: number, slot: number, now: number, extra: Partial<OrchestratorDispatchView>): OrchestratorDispatchView {
  return {
    dispatchId: `w${wave}-d${slot}`,
    wave,
    agentKey: ex.agentKey,
    callsign: ex.callsign,
    modelId: ex.modelId,
    displayLabel: ex.displayLabel,
    providerId: ex.providerId,
    accountId: ex.accountId,
    role: ex.role,
    mode: ex.executionMode,
    taskTitle: ex.role,
    instructions: "",
    dependsOnArtifacts: [],
    verifyArtifactId: null,
    expectedOutput: "Findings with evidence, confidence and edge cases",
    status: "running",
    activity: "Reading the brief",
    preview: null,
    toolCalls: 0,
    startedAt: iso(now),
    endedAt: null,
    durationMs: null,
    usage: null,
    artifactId: null,
    error: null,
    ...extra,
  };
}

const patchDispatch = (run: OrchestratorRunView, id: string, patch: (d: OrchestratorDispatchView) => Partial<OrchestratorDispatchView>): OrchestratorRunView => ({
  ...run,
  waves: run.waves.map((w) => ({ ...w, dispatches: w.dispatches.map((d) => (d.dispatchId === id ? { ...d, ...patch(d) } : d)) })),
});

const addUsage = (d: OrchestratorDispatchView, output: number): Partial<OrchestratorDispatchView> => {
  const was = d.usage ?? { inputTokens: 5_200, outputTokens: 0, cachedInputTokens: 3_100, totalTokens: 5_200 };
  return { usage: { ...was, outputTokens: was.outputTokens + output, totalTokens: was.totalTokens + output } };
};

function finish(run: OrchestratorRunView, id: string, now: number, artifact: Partial<OrchestratorArtifactView> & { artifactId: string; summary: string }): OrchestratorRunView {
  const dispatch = run.waves.flatMap((w) => w.dispatches).find((d) => d.dispatchId === id);
  if (!dispatch) return run;
  const full: OrchestratorArtifactView = {
    wave: dispatch.wave,
    dispatchId: id,
    agentKey: dispatch.agentKey,
    callsign: dispatch.callsign,
    modelId: dispatch.modelId,
    displayLabel: dispatch.displayLabel,
    providerId: dispatch.providerId,
    role: dispatch.role,
    mode: dispatch.mode,
    taskTitle: dispatch.taskTitle,
    content: `### ${dispatch.callsign}\n\n${artifact.summary}`,
    keyFindings: [artifact.summary],
    filesModified: [],
    mediaMarkdown: [],
    uncertainties: [],
    confidence: "high",
    verdict: null,
    verifiedArtifactId: null,
    createdAt: iso(now),
    ...artifact,
  };
  const next = patchDispatch(run, id, (d) => ({
    status: "completed",
    endedAt: iso(now),
    durationMs: d.startedAt ? now - Date.parse(d.startedAt) : null,
    activity: "Published to the blackboard",
    artifactId: full.artifactId,
  }));
  return { ...next, blackboard: [...next.blackboard, full] };
}

const openWave = (run: OrchestratorRunView, wave: OrchestratorWaveView): OrchestratorRunView => ({ ...run, phase: "executing", wave: wave.wave, waves: [...run.waves, wave] });

const convergence = (score: number, coverage: number, open: number): NonNullable<OrchestratorRunView["convergence"]> => ({
  score,
  verificationCoverage: coverage,
  agreementScore: score,
  diversityScore: 0.82,
  certaintyScore: 0.9,
  marginalGain: 0.08,
  missionCoverage: 1,
  unresolvedContradictions: open,
  openUncertainties: open,
  status: open > 0 ? "diverging" : score >= 0.82 ? "converged" : "converging",
  recommendation: open > 0 ? "refine-contradictions" : "ready-to-synthesize",
  rationale: open > 0 ? "Two findings cannot both hold." : "The findings agree.",
});

/** The run's beats, in order. With one specialist there is nobody to check or to disagree with, and it says so by being short. */
export function orchestrationBeats(run: OrchestratorRunView): OrchestrationBeat[] {
  const team = run.blueprint.executors;
  const beats: OrchestrationBeat[] = [];
  const beat = (at: number, apply: OrchestrationBeat["apply"]) => beats.push({ at, apply });
  const first = Math.max(1, team.length);
  const instructions = `Answer "${run.prompt}" from your own specialty and show the evidence.`;

  beat(1_100, (r, now) =>
    openWave(
      { ...r, synergiesTriggered: r.blueprint.synergies.map((s) => s.title) },
      {
        wave: 1,
        kind: "dispatch",
        goal: `Ask ${team.length} specialist${team.length === 1 ? "" : "s"} for independent findings`,
        orchestratorThought: "Each works alone first, so that agreement later means something.",
        startedAt: iso(now),
        endedAt: null,
        dispatches: team.map((ex, i) => dispatchOf(ex, 1, i + 1, now, { instructions })),
      },
    ));
  const doneAt = team.map((_, i) => 4_400 + ((i * 733) % 1_900));
  team.forEach((ex, i) => {
    const id = `w1-d${i + 1}`;
    const until = doneAt[i] as number;
    for (let k = 0; ; k += 1) {
      const at = 1_650 + i * 190 + k * (430 + ((i * 97) % 160));
      if (at > until - 260) break;
      const usesTool = ex.profile.supportsTools && k % 3 === 0;
      beat(at, (r) =>
        patchDispatch(r, id, (d) => ({
          ...(usesTool ? { toolCalls: d.toolCalls + 1, activity: "Reading the traffic replay" } : { activity: "Writing up the finding" }),
          ...addUsage(d, usesTool ? 24 : 90 + ((k * 53 + i * 31) % 160)),
        })));
    }
    beat(until, (r, now) => finish(r, id, now, { artifactId: `A${i + 1}`, summary: FINDINGS[i % FINDINGS.length] as string }));
  });
  let clock = Math.max(...doneAt);
  if (first >= 2) {
    const a = team[0] as Executor;
    const b = team[1] as Executor;
    beat(clock + 500, (r, now) =>
      openWave(
        { ...r, convergence: convergence(0.58, 0, 0) },
        {
          wave: 2,
          kind: "verify",
          goal: "Check the two strongest findings across model families",
          orchestratorThought: "Neither checks its own work.",
          startedAt: iso(now),
          endedAt: null,
          dispatches: [
            dispatchOf(b, 2, 1, now, { taskTitle: `Check ${a.callsign}`, dependsOnArtifacts: ["A1"], verifyArtifactId: "A1", activity: "Replaying the measurement" }),
            dispatchOf(a, 2, 2, now, { taskTitle: `Check ${b.callsign}`, dependsOnArtifacts: ["A2"], verifyArtifactId: "A2", activity: "Looking for a counter-example" }),
          ],
        },
      ));
    for (let k = 0; k < 4; k += 1) {
      beat(clock + 1_050 + k * 460, (r) => patchDispatch(r, "w2-d1", (d) => ({ toolCalls: d.toolCalls + (k % 2), ...addUsage(d, 110) })));
      beat(clock + 1_240 + k * 510, (r) => patchDispatch(r, "w2-d2", (d) => ({ toolCalls: d.toolCalls + ((k + 1) % 2), ...addUsage(d, 140) })));
    }
    beat(clock + 3_100, (r, now) => ({
      ...finish(r, "w2-d1", now, { artifactId: "V1", summary: "The latency figure holds on a second replay.", verdict: "verified", verifiedArtifactId: "A1" }),
      convergence: convergence(0.7, 0.5, 0),
    }));
    beat(clock + 3_700, (r, now) => ({
      ...finish(r, "w2-d2", now, { artifactId: "V2", summary: "A dropped event leaves a stale price for 60 seconds, not the 5 claimed.", verdict: "contradicted", verifiedArtifactId: "A2" }),
      convergence: convergence(0.61, 1, 1),
      claimPool: {
        clusters: [],
        unsharedEvidence: [],
        faultLines: [{ faultLineId: "f1", topic: "How long a stale price can be served", claimIds: ["c1", "c2"], opposingArtifactIds: ["A2", "V2"], opposingFamilies: [], severity: "high", status: "open" }],
        effectiveIndependentFamilies: Math.min(3, team.length),
      },
    }));
    beat(clock + 5_300, (r, now) =>
      openWave(r, {
        wave: 3,
        kind: "refine",
        goal: "Settle how long a stale price can last",
        orchestratorThought: "One point is open. Give both sides to one specialist.",
        startedAt: iso(now),
        endedAt: null,
        dispatches: [dispatchOf(team[team.length - 1] as Executor, 3, 1, now, { taskTitle: "Settle the open point", dependsOnArtifacts: ["V1", "V2"], activity: "Reading both sides" })],
      }));
    for (let k = 0; k < 4; k += 1) beat(clock + 5_850 + k * 420, (r) => patchDispatch(r, "w3-d1", (d) => ({ toolCalls: d.toolCalls + (k === 1 ? 1 : 0), ...addUsage(d, 180) })));
    beat(clock + 7_700, (r, now) => {
      const settled = finish(r, "w3-d1", now, { artifactId: "R1", summary: "Bound staleness at 60 seconds and add a version check on write." });
      const pool = settled.claimPool;
      return {
        ...settled,
        convergence: convergence(0.93, 1, 0),
        ...(pool ? { claimPool: { ...pool, faultLines: pool.faultLines.map((f) => ({ ...f, status: "resolved" as const })) } } : {}),
      };
    });
    clock += 7_700;
  }
  beat(clock + 500, (r) => ({ ...r, phase: "synthesizing" }));
  beat(clock + 3_300, (r, now) => ({
    ...r,
    status: "completed",
    phase: "done",
    endedAt: iso(now),
    waves: r.waves.map((w) => ({ ...w, endedAt: w.endedAt ?? iso(now) })),
    synthesis: [
      `## ${r.prompt}`,
      "",
      "Use a **request-scoped cache** first and a **write-through cache** behind it, with staleness bounded by a version check.",
      "",
      "### Where the specialists agreed",
      ...r.blackboard.filter((a) => a.wave === 1).map((a) => `- **${a.callsign}** (${a.displayLabel}): ${a.summary}`),
      "",
      ...(team.length >= 2 ? ["### The point they settled", "- Event invalidation alone can serve a stale price for 60 seconds. A version check on write closes the gap."] : []),
    ].join("\n"),
  }));
  return beats.sort((x, y) => x.at - y.at);
}
