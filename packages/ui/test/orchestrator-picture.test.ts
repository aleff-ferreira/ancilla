import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ControllerProvider } from "../src/app/context.js";
import type { AncillaClient } from "../src/client.js";
import { Timeline, laneBeat, timelineLayout } from "../src/components/crew/Timeline.js";
import { ArtifactInspector, OrchestratorRunRow, buildFlowTopologySpec, type FlowDispatchGeometry } from "../src/components/orchestrator/OrchestratorRunRow.js";
import { TooltipProvider } from "../src/components/ui/overlays.js";
import { AncillaController, type Platform } from "../src/model/controller.js";
import { crewView, summaryLine, type RunVM } from "../src/model/crew.js";
import { emptyFold } from "../src/model/fold.js";
import { answerAuthor, extractActiveFaultLines, hasHarborIntegrityAlert, orchestratorPhaseLabel, reconcileOrchestratorRuns } from "../src/model/orchestrator.js";
import { artifactsInAnswer, dispatchSources, fieldEventsBetween, fieldIds, wavesOnScreen, type FieldEvent } from "../src/model/orchestratorField.js";
import { defaultPrefs, initialState, Store, type AppState } from "../src/model/store.js";
import { drawSynapticField2D, type SynapticConduitItem, type SynapticConduitSpec } from "../src/rendering/opticalField.js";
import { SynapticDynamics, sampleConduit } from "../src/rendering/photon/dynamics.js";
import { fallbackPalette } from "../src/rendering/photon/palette.js";
import { MAX_ROWS } from "../src/rendering/photon/synaptic.js";
import type {
  AncillaEvent,
  ClaimClusterSummary,
  ClaimPoolSummary,
  OrchestratorArtifactView,
  OrchestratorDispatchView,
  OrchestratorHarborSummaryView,
  OrchestratorRunView,
} from "../src/types.js";
import { session } from "./crew-fixtures.js";
import { atNow, renderPanel, textOf, thread } from "./crew-panel-fixture.js";

// ---------------------------------------------------------------- runs, in the shapes that the engine reports

const T0 = Date.UTC(2026, 11, 22, 12, 0, 0);
const iso = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
const NAMES = ["GPT-5.4", "GEMINI-3-PRO", "WONDER-FULL"];

/** Work of the n-th member. */
const dispatch = (dispatchId: string, member: number, over: Partial<OrchestratorDispatchView> = {}): OrchestratorDispatchView => ({
  dispatchId,
  wave: 1,
  agentKey: `exec_${member}`,
  callsign: NAMES[member - 1] ?? `AGENT-${member}`,
  modelId: `model-${member}`,
  displayLabel: `model-${member}`,
  providerId: "codex",
  accountId: null,
  role: "Specialist",
  mode: "read-only",
  taskTitle: "Independent answer",
  instructions: "Answer the request.",
  dependsOnArtifacts: [],
  verifyArtifactId: null,
  expectedOutput: null,
  status: "running",
  activity: "Working",
  preview: null,
  toolCalls: 0,
  startedAt: iso(2),
  endedAt: null,
  durationMs: null,
  usage: null,
  artifactId: null,
  error: null,
  ...over,
});

/** The same, finished with an artifact. */
const done = (dispatchId: string, member: number, artifactId: string, over: Partial<OrchestratorDispatchView> = {}): OrchestratorDispatchView =>
  dispatch(dispatchId, member, { status: "completed", endedAt: iso(8), durationMs: 6000, artifactId, ...over });

/** What the first wave of a team looks like that nobody plans. */
const independent = { independent: true } as const;

function run(over: Partial<OrchestratorRunView>, ...waves: OrchestratorDispatchView[][]): OrchestratorRunView {
  const model = (n: number) => ({
    refKey: `codex::model-${n}`,
    providerId: "codex" as const,
    providerDisplayName: "Codex",
    accountId: null,
    accountLabel: "Default",
    modelId: `model-${n}`,
    canonicalId: `model-${n}`,
    displayLabel: `model-${n}`,
    locality: "cloud" as const,
    reasoningEffort: null,
    profile: { family: `family-${n}`, residentGpus: [], supportsTools: true } as unknown as OrchestratorRunView["blueprint"]["orchestrator"]["profile"],
  });
  const placed = waves.map((dispatches, i) => ({
    wave: i + 1,
    kind: "dispatch" as const,
    goal: "Answers",
    orchestratorThought: "",
    startedAt: iso(1),
    endedAt: null,
    dispatches: dispatches.map((d) => ({ ...d, wave: i + 1 })),
  }));
  const blackboard = placed.flatMap((w) => w.dispatches.filter((d) => d.artifactId).map((d) => artifact(d)));
  return {
    runId: "r1",
    sessionId: "s1",
    status: "running",
    phase: "executing",
    prompt: "Which services are non-compliant?",
    wave: waves.length,
    maxWaves: 4,
    blueprint: {
      version: 1,
      topologyId: "swarm",
      topologyName: "Swarm",
      topologySummary: "",
      orchestrator: { ...model(0), displayLabel: "lead-model" },
      executors: NAMES.map((callsign, i) => ({
        ...model(i + 1),
        agentKey: `exec_${i + 1}`,
        callsign,
        role: "Specialist",
        executionMode: "read-only" as const,
        gpuGroupKey: null,
        canRunInParallelWithLead: true,
        verifierCandidates: [],
      })),
      families: [],
      distinctFamilyCount: 4,
      synergies: [],
      warnings: [],
      gpuSchedule: { totalGpuVramMiB: 0, gpuCount: 0, cohostGroups: [], localBatchingActive: false, estimatedPeakLocalVramMiB: 0 },
      capabilities: { hasTools: true, hasVision: false, hasVisualGen: false, hasDomainSpecialists: false, hasCrossFamilyVerification: true, maxContextTokens: 200_000 },
      compiledSystemBriefing: "",
    },
    config: {
      orchestrator: { providerId: "codex", accountId: null, modelId: "model-0" },
      executors: [],
      strategy: "adaptive",
      verificationPolicy: "auto",
      workspaceAccess: "workspace-write",
      maxWaves: 4,
      maxParallel: 4,
      executorTimeoutMs: 60_000,
      orchestratorTimeoutMs: 60_000,
    },
    waves: placed,
    blackboard,
    synergiesTriggered: [],
    synthesis: null,
    synthesisPath: null,
    failure: null,
    usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
    createdAt: iso(0),
    startedAt: iso(0),
    endedAt: null,
    ...over,
  };
}

const artifact = (d: OrchestratorDispatchView, over: Partial<OrchestratorArtifactView> = {}): OrchestratorArtifactView => ({
  artifactId: d.artifactId!,
  wave: d.wave,
  dispatchId: d.dispatchId,
  agentKey: d.agentKey,
  callsign: d.callsign,
  modelId: d.modelId,
  displayLabel: d.displayLabel,
  providerId: d.providerId,
  role: d.role,
  mode: d.mode,
  taskTitle: d.taskTitle,
  summary: `Summary of ${d.callsign}`,
  content: `Answer of ${d.callsign}`,
  keyFindings: [],
  filesModified: [],
  mediaMarkdown: [],
  uncertainties: [],
  confidence: null,
  verdict: null,
  verifiedArtifactId: null,
  createdAt: iso(8),
  ...over,
});

/** `run` with some of its artifacts changed. */
const withArtifacts = (view: OrchestratorRunView, over: Record<string, Partial<OrchestratorArtifactView>>): OrchestratorRunView => ({
  ...view,
  blackboard: view.blackboard.map((a) => ({ ...a, ...over[a.artifactId] })),
});

const ended = { status: "completed", phase: "done", endedAt: iso(20), synthesis: "The answer." } as const;
const planned = { config: { ...run({}).config, verificationPolicy: "strict" as const } };
/** What the runtime puts together from the findings when no model could write the answer. */
const ASSEMBLED = "> *Problem-space extractive synthesis constructed from Blackboard claim pool (refused).*\n\n## Synthesized Findings";
const three = (over: Partial<OrchestratorDispatchView> = {}) => [done("d1", 1, "A1", over), done("d2", 2, "A2", over), done("d3", 3, "A3", over)];

const harbor = (over: Partial<OrchestratorHarborSummaryView>): OrchestratorHarborSummaryView =>
  ({ stage: "E_strict", status: "passed", executedTests: 1, passedTests: 1, tamperedPaths: [], hostEscapeDetected: false, ...over }) as OrchestratorHarborSummaryView;

/** What the runtime reports when one claim is held by some artifacts and denied by others. */
const contested = (holds: string[], against: string[], over: Partial<ClaimPoolSummary["faultLines"][number]> = {}): ClaimPoolSummary => ({
  clusters: [{ clusterId: "c1", canonicalStatement: "The service is compliant.", supportingArtifactIds: holds, challengingArtifactIds: against } as unknown as ClaimClusterSummary],
  faultLines: [{ faultLineId: "f1", topic: "The service is compliant.", claimIds: ["c1"], opposingArtifactIds: [...holds, ...against].sort(), opposingFamilies: [], severity: "medium", status: "open", ...over }],
  unsharedEvidence: [],
  totalClaims: 1,
  effectiveIndependentFamilies: 3,
} as unknown as ClaimPoolSummary);

const converged = (over: object = {}) => ({ score: 100, status: "converged", unresolvedContradictions: 0, verificationCoverage: 0, ...over }) as unknown as NonNullable<OrchestratorRunView["convergence"]>;

function card(view: OrchestratorRunView): string {
  const store = new Store<AppState>({ ...initialState(defaultPrefs(iso(0))), connection: "open" });
  return renderToStaticMarkup(
    createElement(ControllerProvider, {
      controller: { store } as unknown as AncillaController,
      children: createElement(TooltipProvider, { children: createElement(OrchestratorRunRow, { run: view, sessionId: "s1", latest: true }) }),
    }),
  );
}

const crewOf = (view: OrchestratorRunView): RunVM => crewView(emptyFold(), null, T0 + 30_000, { orchestratorRuns: [view] }).runs[0]!;
const panelOf = (view: OrchestratorRunView): string => textOf(renderPanel({ fold: emptyFold(), thread: { orchestratorRuns: [view] } }, T0 + 30_000));

/** The drawing of a run on a plain grid: a column of 100 px wide cards for each wave, 60 px from the next, 16 px between two cards. */
function drawing(view: OrchestratorRunView) {
  const shownWaves = wavesOnScreen(view.waves);
  const dispatchBoxes = new Map<string, FlowDispatchGeometry>();
  shownWaves.forEach((w, col) =>
    w.dispatches.forEach((d, row) => {
      const [x, y] = [160 + col * 160, 40 + row * 56];
      dispatchBoxes.set(d.dispatchId, { left: { x, y }, right: { x: x + 100, y }, center: { x: x + 50, y } });
    }),
  );
  const spec = buildFlowTopologySpec({
    run: view,
    live: view.status === "running",
    artifactsById: new Map(view.blackboard.map((a) => [a.artifactId, a])),
    selectedDispatchId: null,
    shownWaves,
    leadPort: { x: 100, y: 96 },
    synthPort: { x: 700, y: 96 },
    synthCenter: { x: 750, y: 96 },
    synthSize: { width: 100, height: 60 },
    dispatchBoxes,
    planBoxes: new Map(view.blueprint.executors.map((e, row) => [e.agentKey, { left: { x: 160, y: 40 + row * 56 } }])),
    leadActive: false,
    synthActive: view.phase === "synthesizing",
    synthCompleted: view.status === "completed",
    busY: 500,
  });
  const at = (p: { x: number; y: number }) => [...dispatchBoxes].find(([, box]) => (box.left.x === p.x || box.right.x === p.x) && box.left.y === p.y)?.[0] ?? null;
  return { ...spec, ids: spec.conduits.map((c) => c.id), joined: spec.faultLines.map((f) => [at(f.from), at(f.to)]) };
}
const intoAnswer = (view: OrchestratorRunView) => drawing(view).ids.filter((id) => id?.endsWith(">synth"));
const light = (events: readonly FieldEvent[]) => events.map((e) => `${e.cause} ${e.type === "pulse" ? e.conduit : e.port}`);

// ---------------------------------------------------------------- what an open window makes of the views it gets

/** A window on the thread, and every view of the run that it shows. */
function openWindow(answers: Partial<AncillaClient> = {}) {
  const client = new Proxy(answers, { get: (target, key) => Reflect.get(target, key) ?? (async () => ({})) }) as unknown as AncillaClient;
  const platform: Platform = {
    loadPrefs: () => null,
    savePrefs: () => undefined,
    readHash: () => "",
    writeHash: () => undefined,
    onHashChange: () => () => undefined,
    now: () => T0,
    schedule: () => 0,
    cancel: () => undefined,
    focused: () => true,
  };
  const controller = new AncillaController(client, platform);
  controller.store.set((s) => ({ ...s, sessions: { s1: session("s1", "Audit") }, threads: { s1: { ...thread(), orchestratorRuns: [] } } }));
  const shown: OrchestratorRunView[] = [];
  controller.store.subscribe(() => {
    const view = controller.store.get().threads["s1"]!.orchestratorRuns![0];
    if (view && view !== shown.at(-1)) shown.push(view);
  });
  return {
    controller,
    shown,
    stream: (view: OrchestratorRunView) => controller["onEvent"]({ type: "orchestrator-run", sessionId: "s1", run: view } as AncillaEvent),
  };
}

describe("A run in an open window", () => {
  const working = (toolCalls: number, over: Partial<OrchestratorRunView> = {}) => run(over, [dispatch("d1", 1, { ...independent, toolCalls }), dispatch("d2", 2, independent)]);

  it("follows the stream where the run goes back a wave, an agent starts again or everything starts over", () => {
    const interrupted = run({ status: "interrupted", phase: "done", endedAt: iso(30) }, three(independent), [dispatch("d4", 1, { status: "cancelled", startedAt: iso(9) })]);
    for (const [what, before, after] of [
      ["no further wave is needed, so the answer is written", run({ phase: "planning", wave: 2 }, three(independent)), run({ phase: "synthesizing", wave: 1 }, three(independent))],
      ["an agent counts its calls from one again", working(20), working(1)],
      ["a resumed run does its first wave again", interrupted, { ...working(0), startedAt: iso(40) }],
    ] as const) {
      const { stream, shown } = openWindow();
      stream(before);
      stream(after);
      assert.equal(shown.at(-1), after, what);
    }
  });

  it("is not taken back by an answer over HTTP that the stream has overtaken", async () => {
    let answer: (view: OrchestratorRunView) => void = () => undefined;
    const { controller, stream, shown } = openWindow({ resumeOrchestratorRun: () => new Promise((resolve) => (answer = resolve)) });
    stream(run({ status: "interrupted", phase: "done", endedAt: iso(9) }, three(independent)));
    const resumed = controller.resumeOrchestratorRun("r1");
    const end = run({ ...ended, startedAt: iso(12) }, three(independent));
    stream(end);
    answer(run({ phase: "initializing", startedAt: iso(12) }, three(independent)));
    await resumed;
    assert.equal(shown.at(-1), end, "or the run would look as if it never ended");
  });

  it("neither runs backwards nor lights anything twice when an answer over HTTP comes before the stream", () => {
    const views = [run({}, [dispatch("d1", 1, { status: "queued", startedAt: null })]), ...[0, 2, 5, 7].map((toolCalls) => run({}, [dispatch("d1", 1, { toolCalls })]))];
    const { controller, stream, shown } = openWindow();
    stream(views[0]!);
    controller["applyOrchestratorRuns"]("s1", [structuredClone(views[3]!)]);
    for (const view of views.slice(1)) stream(view);
    assert.deepEqual(shown.map((v) => v.waves[0]!.dispatches[0]!.toolCalls), [0, 5, 5, 7]);
    const lit = shown.flatMap((view, i) => (i === 0 ? [] : light(fieldEventsBetween(shown[i - 1]!, view))));
    assert.equal(lit.filter((l) => l.startsWith("dispatched")).length, 1);
    assert.equal(lit.filter((l) => l === "tool d1:in").length, 2, "once for the five calls of the answer, once for the two after it");
  });

  it("does not light twice what an answer over HTTP has shown before the stream", () => {
    const waiting = { status: "queued", startedAt: null } as const;
    const settling = (over: Partial<OrchestratorRunView>, member: Partial<OrchestratorDispatchView> = {}) => run({ versions: { wave: 1, appliedArtifactId: null }, ...over }, [done("d1", 1, "A1", independent), done("d2", 2, "A2", { ...independent, ...member })]);
    for (const [what, first, next, then, once] of [
      ["an agent began in the same moment as its wave", run({ phase: "planning" }), run({}, [dispatch("d1", 1, waiting)]), run({}, [dispatch("d1", 1, { startedAt: iso(1) })]), "dispatched lead>d1"],
      ["the result was applied", settling({}, { status: "running", endedAt: null, artifactId: null }), settling({ phase: "planning" }), settling({ phase: "planning", versions: { wave: 1, appliedArtifactId: "A1" } }), "committed d1>synth"],
    ] as const) {
      const { controller, stream, shown } = openWindow();
      stream(first);
      controller["applyOrchestratorRuns"]("s1", [structuredClone(then)]);
      stream(next);
      stream(then);
      const lit = shown.flatMap((view, i) => (i === 0 ? [] : light(fieldEventsBetween(shown[i - 1]!, view))));
      assert.equal(lit.filter((l) => l === once).length, 1, what);
    }
  });

  it("takes an answer over HTTP with more calls in it, as the stream may have been lost, and otherwise keeps what is shown", () => {
    const [shown, later] = [working(5), working(9)];
    assert.equal(reconcileOrchestratorRuns([shown], [later])[0], later);
    assert.equal(reconcileOrchestratorRuns([later], [shown])[0], later);
    assert.equal(reconcileOrchestratorRuns([shown], [working(5)])[0], shown, "nothing tells the two apart, and the stream brings what is newer");
  });
});

// ---------------------------------------------------------------- who disagrees

describe("The line of a contradiction", () => {
  it("joins one agent of each side, the nearest two, wherever the runtime names both sides in one list", () => {
    for (const [holds, against, line] of [
      [["A1", "A2"], ["A3"], ["d2", "d3"]],
      [["A1", "A3"], ["A2"], ["d1", "d2"]],
      [["A3"], ["A1"], ["d1", "d3"]],
    ] as const) {
      const { joined } = drawing(run({ claimPool: contested([...holds], [...against]) }, three()));
      assert.deepEqual(joined.map((ends) => [...ends].sort()), [line]);
    }
  });

  it("has no second end if one agent alone qualifies its claim, or the other side is no longer on screen", () => {
    assert.deepEqual(drawing(run({ claimPool: contested(["A1"], []) }, three())).joined, []);
    const later = [2, 3, 4].map((n) => [done(`d${n + 2}`, 1, `A${n + 2}`)]);
    assert.deepEqual(drawing(run({ claimPool: contested(["A1"], ["A4"]) }, three(), ...later)).joined, []);
  });

  it("is drawn for a hypothesis as long as that is open", () => {
    const hypothesis = (status: string) => run({ hypotheses: [{ id: "h1", statement: "It is the cache.", status, supportingArtifacts: ["A1", "A2"], challengingArtifacts: ["A3"] }] as unknown as OrchestratorRunView["hypotheses"] }, three());
    assert.deepEqual(drawing(hypothesis("contested")).joined.map((ends) => [...ends].sort()), [["d2", "d3"]]);
    for (const status of ["falsified", "corroborated"]) assert.deepEqual(extractActiveFaultLines(hypothesis(status)), [], `${status} is decided`);
  });

  it("bows into the gap beside a column, whatever its number and whoever stands on top", () => {
    const pool = (holds: string[], against: string[]) => contested(holds, against);
    const both = (a: ClaimPoolSummary, b: ClaimPoolSummary): ClaimPoolSummary => ({
      ...a,
      clusters: [...a.clusters, { ...b.clusters[0]!, clusterId: "c2", canonicalStatement: "It is fast." }],
      faultLines: [...a.faultLines, { ...b.faultLines[0]!, faultLineId: "f2", topic: "It is fast." }],
    });
    for (const [a, b] of [[pool(["A1"], ["A3"]), pool(["A1"], ["A2"])], [pool(["A3"], ["A1"]), pool(["A2"], ["A1"])]] as const) {
      const { faultLines } = drawing(run({ claimPool: both(a, b) }, three()));
      assert.equal(faultLines.length, 2);
      // As both renderers bow it: to the left of its direction for an even number, to the right for an odd one.
      faultLines.forEach((line, i) => assert.ok((line.from.y - line.to.y) * (i % 2 === 0 ? 1 : -1) > 0, `line ${i} would run under the cards`));
    }
  });
});

// ---------------------------------------------------------------- what the answer is made of, and whose it is

describe("What runs into the answer", () => {
  const versions = (appliedArtifactId: string | null) => ({ wave: 1, appliedArtifactId });
  const settling = (over: Partial<OrchestratorRunView>, settler: OrchestratorDispatchView) => run(over, three(independent), [settler]);

  it("is only the result that a team in a project came to, not the versions that were set aside", () => {
    const work = { dependsOnArtifacts: ["A1", "A2", "A3"] };
    assert.deepEqual(intoAnswer(settling({ versions: versions(null) }, dispatch("d4", 1, work))), [], "nothing while the versions are held back");
    assert.deepEqual(intoAnswer(settling({ ...ended, versions: versions("A4"), settledBy: "agent" }, done("d4", 1, "A4", work))), ["d4>synth"]);
    assert.deepEqual(intoAnswer(run({ ...ended, versions: versions("A2"), settledBy: "agreement" }, three(independent))), ["d2>synth"]);
  });

  it("is what every agent handed in where a model reconciles it, and never what was made void", () => {
    const view = run({ phase: "synthesizing" }, three(independent));
    assert.deepEqual(intoAnswer(view), ["d1>synth", "d2>synth", "d3>synth"]);
    assert.deepEqual(intoAnswer(withArtifacts(view, { A1: { validityState: "superseded" }, A3: { validityState: "invalidated" } })), ["d2>synth"]);
  });

  it("gets its light when it becomes part of the answer, and again when that is written", () => {
    const held = run({ versions: versions(null) }, [done("d1", 1, "A1"), dispatch("d2", 2)]);
    const both = run({ versions: versions(null) }, [done("d1", 1, "A1"), done("d2", 2, "A2")]);
    assert.ok(!light(fieldEventsBetween(held, both)).some((l) => l.endsWith(">synth")), "a version held back goes nowhere yet");
    const applied = { ...both, versions: versions("A2") };
    assert.deepEqual(light(fieldEventsBetween(both, applied)), ["committed d2>synth"]);
    const free = run({}, [done("d1", 1, "A1"), done("d2", 2, "A2")]);
    const writing = { ...withArtifacts(free, { A1: { validityState: "superseded" } }), phase: "synthesizing" as const };
    assert.deepEqual(light(fieldEventsBetween(free, writing)), ["merging d2>synth"]);
    assert.deepEqual([...artifactsInAnswer(writing)], ["A2"]);
  });
});

describe("Whose answer it is", () => {
  const heading = (view: OrchestratorRunView) => /Emergent Synthesis( · [^<]*)?</.exec(card(view).slice(card(view).lastIndexOf("Emergent Synthesis")))?.[1]?.slice(3) ?? null;

  it("names the member who wrote it, the agents who agreed, or else the Lead", () => {
    for (const [over, author] of [
      [{ finalAnswerAuthor: "GPT-5.4", settledBy: "agreement" }, "GPT-5.4"],
      [{ settledBy: "agreement", agreeingAgents: 2 }, "agreed by 2 agents"],
      [{ settledBy: "writer" }, "lead-model"],
      [{}, null],
    ] as const) {
      const view = run({ ...ended, ...over }, three(independent));
      assert.equal(answerAuthor(view), author);
      assert.equal(heading(view), author);
    }
    assert.equal(answerAuthor(run({ ...ended, ...planned }, three())), "lead-model", "a planned run is written by its Lead");
    assert.equal(heading(run({ ...ended, ...planned, status: "partial", synthesis: ASSEMBLED }, three())), null, "unless it could not write it");
  });

  it("puts nobody on the Crew list who was not called", () => {
    const names = (over: Partial<OrchestratorRunView>) => crewOf(run({ ...ended, ...over }, three(independent))).agents.map((a) => a.name.split(" · ")[0]);
    assert.deepEqual(names({ settledBy: "agreement", agreeingAgents: 2 }), NAMES);
    assert.deepEqual(names({ settledBy: "agreement", versions: { wave: 1, appliedArtifactId: "A1" }, finalAnswerAuthor: "GPT-5.4" }), NAMES);
    assert.deepEqual(names({ settledBy: "writer" }), [...NAMES, "lead-model"]);
    assert.deepEqual(names({ settledBy: "writer", finalAnswerAuthor: "GEMINI-3-PRO" }), [...NAMES, "model-2"], "a member that wrote in the Lead's place is named");
  });

  it("does not list the answer as done by a Lead that could not write it", () => {
    const writer = (over: Partial<OrchestratorRunView>) => {
      const { state, failure } = crewOf(run({ ...ended, ...planned, ...over }, three())).agents.at(-1)!;
      return [state, failure?.text];
    };
    assert.deepEqual(writer({}), ["done", undefined]);
    assert.deepEqual(writer({ status: "partial", synthesis: ASSEMBLED, failure: "refused" }), ["failed", "refused"]);
  });
});

// ---------------------------------------------------------------- how it ended

describe("The core of the drawing", () => {
  const core = (view: OrchestratorRunView) => /Emergent Synthesis \(([^)]+)\)"[^>]*data-node="([^"]+)"/.exec(card(view))!.slice(1);

  it("says converged only of a run that converged, and conflicted only where somebody says the contrary", () => {
    const exploring = converged({ score: 38, status: "exploring" });
    assert.deepEqual(core(run({ ...ended, convergence: converged() }, three())), ["CONVERGED", "done"]);
    assert.deepEqual(core(run({ ...ended, convergence: exploring }, three())), ["FINISHED", "done"]);
    const open = (over: Partial<OrchestratorRunView>) => run({ ...ended, convergence: exploring, ...over }, three());
    const denied = open({ claimPool: contested(["A1"], ["A3"], { severity: "high" }) });
    const doubted = open({ hypotheses: [{ id: "h1", statement: "It leaks.", status: "contested", supportingArtifacts: ["A1"], challengingArtifacts: ["A3"] }] });
    for (const view of [denied, doubted]) assert.deepEqual(core(view), ["CONFLICTED", "warn"]);
    // The runtime also opens a fault line between two findings that are much alike and equally sure.
    const competing = open({ claimPool: contested(["A1"], [], { opposingArtifactIds: ["A1", "A3"] }) });
    assert.deepEqual(core(competing), ["FINISHED", "done"]);
    for (const view of [denied, doubted, competing]) assert.equal(drawing(view).convergence?.unresolvedContradictions, 1, "the ring counts every line that is open");
  });

  it("does not look like it never began when a run ends partial with an answer", () => {
    assert.deepEqual(core(run({ ...ended, status: "partial" }, three())), ["PARTIAL", "warn"]);
    assert.deepEqual(core(run({ ...ended, status: "partial", synthesis: null }, three())), ["PARTIAL", "queued"]);
  });
});

describe("A change in the project during a run", () => {
  const versions = { wave: 1, appliedArtifactId: "A1" };

  it("is no alarm where agents work on versions of it, but is said; tampering is one everywhere", () => {
    const changed = harbor({ hostEscapeDetected: true });
    assert.equal(hasHarborIntegrityAlert(changed), true);
    assert.equal(hasHarborIntegrityAlert(changed, true), false);
    assert.equal(hasHarborIntegrityAlert(harbor({ status: "tampered" }), true), true);

    const edited = run({ ...ended, versions, settledBy: "agreement", finalAnswerAuthor: "GPT-5.4", harborSummary: changed }, three(independent));
    const text = textOf(card(edited));
    assert.match(text, /Project changed meanwhile/);
    assert.doesNotMatch(text, /escape/i);
    assert.equal(drawing(edited).harborAlert, false);
    assert.match(panelOf(edited), /Project changed meanwhile/);
    assert.doesNotMatch(panelOf(edited), /escape|tampered/i);
  });

  it("is said too when only an agent's own check saw it, and stays an alarm in a run without versions", () => {
    const seen = withArtifacts(run({ ...ended, versions }, three(independent)), { A2: { hostEscapeDetected: true } });
    assert.match(textOf(card(seen)), /Project changed meanwhile/);
    const escaped = textOf(card(run({ ...ended, ...planned, harborSummary: harbor({ hostEscapeDetected: true }) }, three())));
    assert.match(escaped, /Host escape/);
    assert.doesNotMatch(escaped, /Project changed meanwhile/);
  });
});

// ---------------------------------------------------------------- who is at work

describe("A team that nobody plans", () => {
  const words = (view: OrchestratorRunView) => orchestratorPhaseLabel(view);
  const lit = (view: OrchestratorRunView) => /data-node="lead" data-active="true"/.test(card(view));

  it("is prepared and has its result applied, without the Lead being shown at work", () => {
    const before = run({ phase: "planning", wave: 1 });
    assert.equal(words(before), "Preparing the team");
    assert.doesNotMatch(textOf(card(before)), /lead-model is analyzing/);
    assert.equal(crewOf(before).agents.length, 0);
    assert.match(panelOf(before), /No agents\./, "nobody has searched for one, so it is not that none matches");
    assert.equal(summaryLine(crewOf(before)).progress, "Starting · no agents scheduled yet");
    const settled = run({ phase: "planning", wave: 3, versions: { wave: 1, appliedArtifactId: null } }, three(independent), [done("d4", 1, "A4")]);
    assert.equal(words(settled), "Applying the result");
    for (const view of [before, settled, run({}, [dispatch("d1", 1, independent)])]) assert.equal(lit(view), false);
    const startsOver = run({ phase: "planning", wave: 2, versions: { wave: 1, appliedArtifactId: null } }, [dispatch("d1", 1, { ...independent, status: "cancelled", abortedStale: true })]);
    assert.equal(words(startsOver), "Preparing the team", "a change has made void what was done, so there is no result to apply");
  });

  it("has its Lead lit while that writes, or plans because nobody's answer stands", () => {
    assert.equal(lit(run({ phase: "synthesizing" }, three(independent))), true);
    const cutOff = run({ phase: "planning", wave: 2 }, [dispatch("d1", 1, { ...independent, status: "cancelled" })]);
    assert.deepEqual([words(cutOff), lit(cutOff)], ["Lead planning next wave", true]);
  });

  it("leaves the words and the light of a planned run as they are", () => {
    const before = run({ ...planned, phase: "planning", wave: 1 });
    assert.deepEqual([words(before), lit(before)], ["Lead planning next wave", true]);
    assert.deepEqual(crewOf(before).agents.map((a) => a.name), ["lead-model · Plan"]);
    assert.equal(lit(run(planned, [dispatch("d1", 1)])), false, "the agents work now");
  });
});

// ---------------------------------------------------------------- light and paths

describe("Light and paths between agents", () => {
  it("counts only sources on screen, so that work which reaches further back is lit from the Lead", () => {
    const later = (status: "queued" | "running") => run(planned, three(), [done("d4", 1, "A4")], [done("d5", 2, "A5")], [dispatch("d6", 3, { status, dependsOnArtifacts: ["A1", "A3"] })]);
    assert.deepEqual(light(fieldEventsBetween(later("queued"), later("running"))), ["dispatched lead>d6"]);
    assert.ok(drawing(later("running")).ids.includes("lead>d6"), "where there is a path to carry it");
  });

  it("sends a change to the agents only when it is one that reaches them", () => {
    const at = (stateEpoch: number, effectiveWorkspaceAccess: string) => run({ resilience: { stateEpoch, effectiveWorkspaceAccess } as unknown as OrchestratorRunView["resilience"] }, [dispatch("d1", 1), dispatch("d2", 2)]);
    assert.deepEqual(light(fieldEventsBetween(at(1, "workspace-write"), at(2, "workspace-write"))), [`epoch ${fieldIds.lead}`]);
    assert.deepEqual(light(fieldEventsBetween(at(1, "workspace-write"), at(2, "read-only"))), ["epoch lead>d1", "epoch lead>d2"]);
  });

  it("answers the calls of an agent that starts again", () => {
    const at = (toolCalls: number, over: Partial<OrchestratorDispatchView> = {}) => run({}, [dispatch("d1", 1, { toolCalls, ...over })]);
    assert.deepEqual(light(fieldEventsBetween(at(20), at(2))), ["tool d1:in", "tool d1:out"]);
    const end = at(3, { status: "completed" });
    assert.deepEqual(light(fieldEventsBetween(at(20), end)), [], "the count at its end is no new call");
  });

  it("shows who waited for whom inside one wave, along the gaps between the cards", () => {
    const view = run(planned, [done("d1", 1, "A1"), dispatch("d2", 2), dispatch("d3", 3, { dependsOnArtifacts: ["A1"], dependsOnDispatchIds: ["d1"] })]);
    assert.deepEqual(dispatchSources(view, view.waves[0]!.dispatches[2]!), [{ id: "d1", verifies: false }]);
    const { conduits, ids } = drawing(view);
    assert.ok(ids.includes("d1>d3") && !ids.includes("lead>d3"));
    const { points } = sampleConduit(conduits.find((c) => c.id === "d1>d3")!);
    let heading: number | null = null;
    for (let i = 0; i < points.length; i += 2) {
      const [x, y] = [points[i]!, points[i + 1]!];
      const inside = [40, 96, 152].some((cy) => x > 162 && x < 258 && Math.abs(y - cy) < 20);
      assert.ok(!inside, `runs over a card at ${x.toFixed(0)}, ${y.toFixed(0)}`);
      if (i === 0) continue;
      const next = Math.atan2(y - points[i - 1]!, x - points[i - 2]!);
      assert.ok(heading === null || Math.cos(next - heading) > 0.7, `turns on the spot at ${x.toFixed(0)}, ${y.toFixed(0)}`);
      heading = next;
    }
  });

  it("keeps the way to agents that were not asked yet or were stopped dimmer than the way to finished ones", () => {
    const view = run({ status: "cancelled", phase: "done", endedAt: iso(9) }, [done("d1", 1, "A1"), dispatch("d2", 2, { status: "cancelled", mode: "workspace-write" }), dispatch("d3", 3, { status: "queued" })]);
    const field = new SynapticDynamics(fallbackPalette(true));
    const { conduits, nodes } = drawing(view);
    field.sync({ conduits, nodes });
    const [finished, stopped, waiting] = ["d1", "d2", "d3"].map((id) => field.conduits.get(`lead>${id}`)!.level);
    assert.ok(finished! > stopped! && stopped === waiting);
    const [plainFinished, plainStopped, plainWaiting] = ["d1", "d2", "d3"].map((id) => drawn({ conduits: conduits.filter((c) => c.id === `lead>${id}`) }).alpha);
    assert.ok(plainFinished! > plainStopped! && plainStopped === plainWaiting, "in the plain drawing too");
  });

  it("has room on the GPU for the largest team over three waves", () => {
    const wave = (n: number) => Array.from({ length: 8 }, (_, i) => done(`d${n}${i}`, i + 1, `A${n}${i}`, { dependsOnArtifacts: n > 1 ? Array.from({ length: 8 }, (_x, k) => `A${n - 1}${k}`) : [] }));
    const { conduits, faultLines } = drawing(run({ ...planned, claimPool: contested(["A30"], ["A37"]) }, wave(1), wave(2), wave(3)));
    assert.equal(conduits.length, 8 + 64 + 64 + 24);
    assert.ok(conduits.length + faultLines.length <= MAX_ROWS);
  });
});

/** What Canvas2D is asked for: the points it moves and draws to, the last colour stop of every gradient, and how faintly it draws at the least. */
function drawn(spec: Partial<SynapticConduitSpec>) {
  const points: { x: number; y: number }[] = [];
  const far: string[] = [];
  let dimmest = 1;
  const to = (x: number, y: number) => void points.push({ x, y });
  const gradient = { addColorStop: (at: number, colour: string) => void (at === 1 && far.push(colour)) };
  const known: Record<string, unknown> = { moveTo: to, lineTo: to, createLinearGradient: () => gradient, createRadialGradient: () => ({ addColorStop: () => undefined }) };
  const set = (_t: object, key: string | symbol, value: unknown) => {
    if (key === "globalAlpha") dimmest = Math.min(dimmest, value as number);
    return true;
  };
  const ctx = new Proxy({}, { get: (_t, key) => known[key as string] ?? (() => undefined), set }) as unknown as CanvasRenderingContext2D;
  drawSynapticField2D(ctx, { width: 400, height: 200, timeSec: 0, conduits: [], ...spec });
  return { points, dimmest, alpha: Number(/([\d.]+)\)$/.exec(far[0] ?? "")?.[1]) };
}

describe("The trace of a check", () => {
  const check = (phase: number): SynapticConduitItem => ({ id: "a>b", fromPort: "a", toPort: "b", from: { x: 0, y: 0 }, to: { x: 200, y: 0 }, kind: "verify", tone: "ok", phase });

  it("ends the darker the worse the check came out, in the plain drawing as on the GPU", () => {
    const [held, issues, contradicted] = [1, 0.22, 0].map((phase) => drawn({ conduits: [check(phase)] }).alpha);
    assert.ok(held! > issues! && issues! > contradicted!);
    const light = (phase: number, t: number) => drawn({ conduits: [{ ...check(phase), spikes: [{ t, energy: 1 }] }] }).dimmest;
    assert.equal(light(0, 0.5), 1, "light on its way there does not know yet");
    assert.ok(light(1, 0.9) === 1 && light(0.22, 0.9) < 1 && light(0, 0.9) < light(0.22, 0.9));

    const arrives = (phase: number) => {
      const field = new SynapticDynamics(fallbackPalette(true));
      field.sync({ conduits: [check(phase)], nodes: [{ id: "a", x: 0, y: 0, r: 2, tone: "brand" }, { id: "b", x: 200, y: 0, r: 2, tone: "ok" }] });
      field.pulse("a>b", 1);
      let most = 0;
      for (let i = 0; i < 200; i += 1) {
        field.step(16);
        most = Math.max(most, field.ports.get("b")!.charge);
      }
      return most;
    };
    assert.ok(arrives(1) > arrives(0.22) && arrives(0.22) > arrives(0));
  });
});

describe("The alarm in the plain drawing", () => {
  it("keeps its four corners in the picture when that reaches beyond the stage", () => {
    const origin = { x: 12, y: 12 };
    const { points } = drawn({ harborAlert: true, origin });
    const [xs, ys] = [points.map((p) => p.x + origin.x), points.map((p) => p.y + origin.y)];
    assert.ok(Math.max(...xs) > 300 && Math.max(...xs) < 400 && Math.max(...ys) > 150 && Math.max(...ys) < 200);
  });
});

// ---------------------------------------------------------------- the inspector and the timeline

describe("The artifact inspector", () => {
  it("says that a program computed an answer, and which of its own checks failed", () => {
    const work = done("d3", 3, "A3");
    const shows = (over: Partial<OrchestratorArtifactView>) => textOf(renderToStaticMarkup(createElement(ArtifactInspector, { dispatch: work, artifact: artifact(work, over) })));
    assert.match(shows({ program: "print(4100)", programNotes: ["worked example 2 gives 17, not 19"] }), /Computed by a program; its own check failed: worked example 2 gives 17, not 19/);
    assert.match(shows({ program: "print(4100)" }), /Computed by a program(?!;)/);
    assert.doesNotMatch(shows({}), /Computed by a program/);
  });
});

describe("The present on the timeline", () => {
  const timeline = (view: RunVM) =>
    atNow(view.clockAt, () => renderToStaticMarkup(createElement(Timeline, { run: view, width: 488, collapsed: false, selectedId: null, onLane: () => undefined, onToggle: () => undefined })));

  it("stays in the plot until the run is laid out anew, however young that is", () => {
    for (const seconds of [2, 12, 150]) {
      const { runs } = crewView(emptyFold(), null, T0 + seconds * 1000, { orchestratorRuns: [run({}, [dispatch("d1", 1)])] });
      const layout = timelineLayout(runs[0]!, 488)!;
      assert.ok(layout.endX + 15_000 * layout.scale <= 488, `${seconds} s after it began`);
    }
  });

  it("has a front only for lanes at work, and no flare for what was reported before it was opened", () => {
    const fronts = (view: RunVM) => [...timeline(view).matchAll(/data-lane-front="([^"]+)"/g)].map((m) => m[1]);
    const view = crewOf(run({}, [dispatch("d1", 1), dispatch("d2", 2)]));
    const [first, second] = view.phases[0]!.agents;
    assert.deepEqual(fronts(view), [first!.id, second!.id]);
    const waits = { ...view, phases: [{ ...view.phases[0]!, agents: [{ ...first!, state: "waiting-on-you" as const }, second!] }] };
    assert.deepEqual(fronts(waits), [second!.id]);
    assert.doesNotMatch(timeline(view), /crew-lane-beat/);
  });

  it("tells every reported call of an Orchestrator's agent from the one before", () => {
    const beat = (toolCalls: number) => laneBeat(crewOf(run({}, [dispatch("d1", 1, { toolCalls })])).agents[0]!);
    assert.notEqual(beat(1), beat(2));
    assert.equal(beat(2), beat(2));
  });
});
