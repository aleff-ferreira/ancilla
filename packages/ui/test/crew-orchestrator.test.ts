import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  activityView,
  canStopAgent,
  completionView,
  crewBusy,
  crewView,
  orchestratorAgentId,
  orchestratorItemId,
  orchestratorRunIdOf,
  runLive,
  sidebarCrewSummary,
  summaryLine,
  type AgentVM,
  type RunVM,
} from "../src/model/crew.js";
import { primaryRun } from "../src/components/crew/CrewCard.js";
import { panelRun } from "../src/components/crew/CrewPanel.js";
import { KpiStrip } from "../src/components/crew/KpiStrip.js";
import { timelineLayout } from "../src/components/crew/Timeline.js";
import { factsOf, lifecycleItems, ResultTab } from "../src/components/crew/InspectorSections.js";
import { applyEvents, emptyFold } from "../src/model/fold.js";
import type { OrchestratorAgentProfileView, OrchestratorRunView } from "../src/types.js";
import { appState, session, thread } from "./crew-fixtures.js";
import { renderPanel, textOf } from "./crew-panel-fixture.js";

const BASE = Date.UTC(2026, 9, 10, 12, 0, 0);
const NOW = BASE + 45_000;
const isoAt = (offsetMs: number) => new Date(BASE + offsetMs).toISOString();

const PROFILE_STUB: OrchestratorAgentProfileView = {
  family: "gemma",
  tier: "specialist",
  domains: ["vision"],
  contextWindowTokens: 128_000,
  supportsTools: true,
  isConversational: true,
  supportsReasoning: false,
  supportedReasoningEfforts: [],
  defaultReasoningEffort: null,
  hasVision: true,
  visualCapabilities: [],
  canOrchestrate: false,
  orchestratorWarning: null,
  estimatedVramMiB: 24_000,
  residentGpus: [0],
  isLocalWeight: true,
  isMoe: true,
  strengths: ["vision"],
  constraints: [],
  optimalPromptingStyle: "direct",
  defaultRole: "Specialist",
  defaultExecutionMode: "read-only",
};

function makeOrchestratorRun(patch: Partial<OrchestratorRunView> = {}): OrchestratorRunView {
  return {
    runId: "orch-1",
    sessionId: "s1",
    status: "running",
    phase: "executing",
    prompt: "Analyze all images in the Rosalva project folder down to atomic detail",
    wave: 1,
    maxWaves: 4,
    blueprint: {
      version: 1,
      topologyId: "cross-family-mesh",
      topologyName: "Cross-Family Specialist Mesh",
      topologySummary: "Lead GPT-5.4 paired with MedGemma vision and Sonnet verifier",
      orchestrator: {
        refKey: "codex::gpt-5.4",
        providerId: "codex",
        providerDisplayName: "Codex",
        accountId: null,
        accountLabel: "Default",
        modelId: "gpt-5.4",
        canonicalId: "gpt-5.4",
        displayLabel: "GPT-5.4",
        locality: "cloud",
        reasoningEffort: "high",
        profile: { ...PROFILE_STUB, family: "openai", hasVision: false, isLocalWeight: false },
      },
      executors: [
        {
          agentKey: "medgemma",
          callsign: "MEDGEMMA",
          refKey: "api::medgemma",
          providerId: "api",
          providerDisplayName: "calderon-workstation",
          accountId: "calderon",
          accountLabel: "calderon-workstation",
          modelId: "medgemma",
          canonicalId: "medgemma",
          displayLabel: "medgemma",
          locality: "tailnet",
          role: "Biomedical Specialist",
          executionMode: "read-only",
          reasoningEffort: null,
          profile: PROFILE_STUB,
          gpuGroupKey: "gpu0",
          canRunInParallelWithLead: true,
          verifierCandidates: ["SONNET"],
        },
        {
          agentKey: "sonnet",
          callsign: "SONNET",
          refKey: "claude::claude-sonnet-4-6",
          providerId: "claude",
          providerDisplayName: "Claude",
          accountId: null,
          accountLabel: "Default",
          modelId: "claude-sonnet-4-6",
          canonicalId: "claude-sonnet-4-6",
          displayLabel: "Claude Sonnet 4.6",
          locality: "cloud",
          role: "Independent Verifier",
          executionMode: "read-only",
          reasoningEffort: "high",
          profile: { ...PROFILE_STUB, family: "claude" },
          gpuGroupKey: null,
          canRunInParallelWithLead: true,
          verifierCandidates: ["MEDGEMMA"],
        },
      ],
      families: ["openai", "gemma", "claude"],
      distinctFamilyCount: 3,
      synergies: [],
      warnings: [],
      gpuSchedule: {
        totalGpuVramMiB: 49152,
        gpuCount: 2,
        cohostGroups: [],
        localBatchingActive: false,
        estimatedPeakLocalVramMiB: 24000,
      },
      capabilities: {
        hasTools: true,
        hasVision: true,
        hasVisualGen: false,
        hasDomainSpecialists: true,
        hasCrossFamilyVerification: true,
        maxContextTokens: 128_000,
      },
      compiledSystemBriefing: "brief",
    },
    config: {
      orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-5.4" },
      executors: [],
      strategy: "adaptive",
      verificationPolicy: "auto",
      workspaceAccess: "read-only",
      maxWaves: 4,
      maxParallel: 3,
      executorTimeoutMs: 60_000,
      orchestratorTimeoutMs: 60_000,
    },
    waves: [
      {
        wave: 1,
        kind: "dispatch",
        goal: "Inspect CT chest images",
        orchestratorThought: "Dispatch MedGemma to inspect images",
        startedAt: isoAt(5_000),
        endedAt: null,
        dispatches: [
          {
            dispatchId: "d1",
            wave: 1,
            agentKey: "medgemma",
            callsign: "MEDGEMMA",
            modelId: "medgemma",
            displayLabel: "medgemma",
            providerId: "api",
            accountId: "calderon",
            role: "Biomedical Specialist",
            mode: "read-only",
            taskTitle: "Inspect CT chest slices",
            instructions: "Read JPEGs and inspect",
            dependsOnArtifacts: [],
            verifyArtifactId: null,
            expectedOutput: null,
            status: "completed",
            activity: "read_image(3)",
            preview: "Found clean bilateral parenchyma",
            toolCalls: 4,
            startedAt: isoAt(6_000),
            endedAt: isoAt(20_000),
            durationMs: 14_000,
            usage: { inputTokens: 1200, outputTokens: 300, cachedInputTokens: 0, totalTokens: 1500 },
            artifactId: "art-1",
            error: null,
          },
          {
            dispatchId: "d2",
            wave: 1,
            agentKey: "sonnet",
            callsign: "SONNET",
            modelId: "claude-sonnet-4-6",
            displayLabel: "Claude Sonnet 4.6",
            providerId: "claude",
            accountId: null,
            role: "Independent Verifier",
            mode: "read-only",
            taskTitle: "Verify slice counts",
            instructions: "Cross-check slice inventory",
            dependsOnArtifacts: ["art-1"],
            verifyArtifactId: "art-1",
            expectedOutput: null,
            status: "running",
            activity: "Read /work/rosalva",
            preview: null,
            toolCalls: 2,
            startedAt: isoAt(21_000),
            endedAt: null,
            durationMs: null,
            usage: null,
            artifactId: null,
            error: null,
          },
        ],
      },
    ],
    blackboard: [
      {
        artifactId: "art-1",
        wave: 1,
        dispatchId: "d1",
        agentKey: "medgemma",
        callsign: "MEDGEMMA",
        modelId: "medgemma",
        displayLabel: "medgemma",
        providerId: "api",
        role: "Biomedical Specialist",
        mode: "read-only",
        taskTitle: "Inspect CT chest slices",
        summary: "Reviewed 8 chest slices with bilateral symmetry",
        content: "Detailed findings...",
        keyFindings: ["Symmetrical lung fields"],
        filesModified: ["findings.md"],
        mediaMarkdown: [],
        uncertainties: [],
        confidence: "high",
        verdict: "verified",
        verifiedArtifactId: null,
        createdAt: isoAt(20_000),
      },
    ],
    synergiesTriggered: ["cross-family-verification"],
    budgetLedger: {
      maxTotalTokens: null,
      maxCostUsd: null,
      totalTokens: 2500,
      inputTokens: 1900,
      outputTokens: 600,
      cachedInputTokens: 0,
      estimatedCostUsd: 0.04,
      exceeded: false,
      exceededReason: null,
    },
    synthesis: null,
    synthesisPath: null,
    failure: null,
    usage: { inputTokens: 1900, outputTokens: 600, cachedInputTokens: 0, totalTokens: 2500 },
    createdAt: isoAt(0),
    startedAt: isoAt(1_000),
    endedAt: null,
    ...patch,
  };
}

describe("crewView and Thread Activity with orchestratorRuns", () => {
  const SESS = session("s1", "Rosalva CT Review", { providerId: "codex", modelId: "gpt-5.4" });

  it("projects initial zero-wave planning as a live Lead Plan run with drawable timeline", () => {
    const planningRun = makeOrchestratorRun({
      config: { ...makeOrchestratorRun().config, verificationPolicy: "strict" },
      phase: "planning",
      wave: 0,
      waves: [],
      blackboard: [],
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
    });
    const view = crewView(emptyFold(), SESS, NOW, { orchestratorRuns: [planningRun] });
    assert.equal(view.runs.length, 1);
    const run = view.runs[0]!;
    assert.equal(run.kind, "orchestrator");
    assert.equal(run.itemId, orchestratorItemId("orch-1"));
    assert.equal(orchestratorRunIdOf(run.itemId), "orch-1");
    assert.equal(run.status, "running");
    assert.equal(runLive(run), true);
    assert.equal(run.agents.length, 1);
    assert.equal(run.agents[0]!.id, orchestratorAgentId("orch-1", "lead-plan"));
    assert.equal(run.agents[0]!.state, "working");
    assert.equal(canStopAgent(run.agents[0]!), false);
    assert.equal(crewBusy(emptyFold(), undefined, [planningRun]), true);

    const layout = timelineLayout(run, 360);
    assert.ok(
      layout !== null &&
        layout.lanes >= 1 &&
        layout.phases.some((p) => p.rows.some((r) => r.kind === "lane" && r.id === run.agents[0]!.id)),
    );
  });

  // Closing Ancilla leaves the agents of a run on record as they were, so that the run can be resumed.
  for (const status of ["interrupted", "failed"] as const) {
    it(`shows no agent of a run that was cut off (${status}) as still at work`, () => {
      const [wave] = makeOrchestratorRun().waves;
      const waiting = { ...wave!.dispatches[1]!, dispatchId: "d3", status: "queued" as const, startedAt: null, activity: null };
      const live = makeOrchestratorRun({ waves: [{ ...wave!, dispatches: [...wave!.dispatches, waiting] }] });
      const stateOf = (run: OrchestratorRunView, now: number) =>
        crewView(emptyFold(), SESS, now, { orchestratorRuns: [run] }).runs[0]!;
      assert.deepEqual(stateOf(live, NOW).agents.map((a) => a.state), ["done", "working", "scheduled"]);

      const anHourLater = NOW + 3_600_000;
      const run = stateOf({ ...live, status, phase: "done", endedAt: isoAt(30_000), failure: "The Ancilla server shut down." }, anHourLater);
      assert.deepEqual(run.agents.map((a) => a.state), ["done", "skipped", "skipped"]);
      assert.equal(run.counts.working, 0);
      const [, cutOff, neverStarted] = run.agents;
      assert.equal(cutOff!.durationMs, 9_000, "its clock stopped with the run");
      assert.equal(cutOff!.orchestrator?.activity, null);
      assert.equal(neverStarted!.startedAt, null);
      assert.equal(neverStarted!.durationMs, null);
      assert.equal(runLive(run), false);
    });
  }

  it("projects waves, dispatches, synthesis, KPIs, Inspector facts, CompletionReport, Sidebar, and Activity", () => {
    const completedRun = makeOrchestratorRun({
      status: "completed",
      phase: "done",
      wave: 2,
      waves: [
        makeOrchestratorRun().waves[0]!,
        {
          wave: 2,
          kind: "verify",
          goal: "Independent cross-family audit",
          orchestratorThought: "Verify findings",
          startedAt: isoAt(20_500),
          endedAt: isoAt(35_000),
          dispatches: [
            {
              ...makeOrchestratorRun().waves[0]!.dispatches[1]!,
              dispatchId: "d3",
              wave: 2,
              status: "completed",
              activity: null,
              preview: "Verified",
              toolCalls: 3,
              startedAt: isoAt(21_000),
              endedAt: isoAt(34_000),
              durationMs: 13_000,
              usage: { inputTokens: 800, outputTokens: 200, cachedInputTokens: 0, totalTokens: 1000 },
              artifactId: "art-1",
            },
          ],
        },
      ],
      synthesis: "## Clinical Findings\nAll lobes appear clear.",
      endedAt: isoAt(40_000),
    });

    const olderStoppedTurnFold = applyEvents(emptyFold(), [
      { method: "turn/started", at: BASE - 20_000, params: { turnId: "old-t", threadId: "s1" } },
      { method: "turn/completed", at: BASE - 5_000, params: { turnId: "old-t", status: "cancelled" } },
    ]);

    const view = crewView(olderStoppedTurnFold, SESS, NOW, { orchestratorRuns: [completedRun] });
    const chosen = panelRun(view.runs);
    assert.equal(chosen?.kind, "orchestrator", "newer orchestrator run must not be shadowed by older stopped turn");
    const dockChosen = primaryRun(view, "s1", BASE + 41_000, []);
    assert.equal(dockChosen?.kind, "orchestrator");

    const run = chosen!;
    assert.equal(run.phases.length, 3, "Wave 1 + Wave 2 + Synthesis");
    assert.equal(run.phases[2]!.name, "Synthesis");
    assert.equal(run.tokens?.total, 2500);
    assert.equal(run.cost?.usd, 0.04);

    const kpiHtml = textOf(renderToStaticMarkup(createElement(KpiStrip, { run })));
    assert.match(kpiHtml, /2\.5k/);
    assert.match(kpiHtml, /\$0\.04/);
    assert.match(kpiHtml, /39s/);

    const medgemmaAgent: AgentVM = run.agents[0]!;
    const factKeys = factsOf(medgemmaAgent, run, "gpt-5.4").map((f) => `${f.key}:${f.value}`);
    assert.ok(factKeys.some((entry) => entry === "model:medgemma"));
    assert.ok(factKeys.some((entry) => entry === "tool-calls:4"));
    assert.ok(factKeys.some((entry) => entry === "verdict:verified"));
    assert.ok(factKeys.some((entry) => entry === "files:findings.md"));
    assert.ok(lifecycleItems(medgemmaAgent, run).some((item) => item.glyph === "done"));

    const resultText = textOf(renderToStaticMarkup(createElement(ResultTab, { agent: medgemmaAgent, run })));
    assert.match(resultText, /Reviewed 8 chest slices/);

    const completion = completionView(run);
    assert.ok(completion !== null && completion.fingerprint.lanes.length > 0);
    assert.match(summaryLine(makeOrchestratorRun() ? run : run).progress, /Done ·/);

    const sidebar = sidebarCrewSummary(olderStoppedTurnFold, null, NOW, {
      sessionId: "s1",
      orchestratorRuns: [completedRun],
    });
    assert.ok(sidebar !== null && sidebar.endedAt === BASE + 40_000);

    const state = appState({
      sessions: { s1: SESS },
      threads: {
        s1: thread(olderStoppedTurnFold, { orchestratorRuns: [makeOrchestratorRun()] }),
      },
    });
    const drawer = activityView(state, NOW);
    assert.ok(drawer.working.some((item) => item.itemId === orchestratorItemId("orch-1")));

    const panelMarkup = renderPanel({
      fold: olderStoppedTurnFold,
      session: { ...SESS, live: { activeTurnId: null, turnStartedAt: null, pendingApprovals: 0, pendingInputs: 0, lastTerminal: null, lastError: null } },
      thread: { orchestratorRuns: [makeOrchestratorRun()] },
      panel: { mode: "roster", timelineOpen: true, filter: "all", query: "", openPhases: [], inspectId: null },
    }, NOW);
    assert.doesNotMatch(panelMarkup, /Times are not loaded for this run/);
    assert.match(panelMarkup, /MEDGEMMA/);
  });
});
