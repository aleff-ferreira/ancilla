import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ControllerProvider } from "../src/app/context.js";
import { CrewPanel } from "../src/components/crew/CrewPanel.js";
import { PhaseRail } from "../src/components/crew/PhaseRail.js";
import { Sigil } from "../src/components/crew/Sigil.js";
import {
  OrchestratorRunRow,
  buildFlowTopologySpec,
  type FlowDispatchGeometry,
} from "../src/components/orchestrator/OrchestratorRunRow.js";
import { TooltipProvider } from "../src/components/ui/overlays.js";
import type { AncillaController } from "../src/model/controller.js";
import {
  TELEMETRY_BURST_DECAY_MS,
  computeTelemetryBurstEnergy,
  extractActiveFaultLines,
  hasHarborIntegrityAlert,
  selectionRefKey,
  waveKindToSynapticEdgeKind,
} from "../src/model/orchestrator.js";
import { defaultPrefs, initialState, Store, type AppState } from "../src/model/store.js";
import { emptyFold } from "../src/model/fold.js";
import { renderPanel } from "./crew-panel-fixture.js";
import type {
  OrchestratorAgentProfileView,
  OrchestratorArtifactView,
  OrchestratorCatalogEntry,
  OrchestratorCatalogSnapshot,
  OrchestratorConfigView,
  OrchestratorRunView,
  OrchestratorTeamBlueprint,
} from "../src/types.js";

const BASE_PROFILE: OrchestratorAgentProfileView = {
  family: "qwen",
  tier: "balanced",
  domains: ["engineering"],
  contextWindowTokens: 128_000,
  supportsTools: true,
  isConversational: true,
  supportsReasoning: true,
  supportedReasoningEfforts: ["high"],
  defaultReasoningEffort: "high",
  hasVision: false,
  visualCapabilities: [],
  canOrchestrate: true,
  orchestratorWarning: null,
  estimatedVramMiB: 12_000,
  residentGpus: [0],
  isLocalWeight: true,
  isMoe: false,
  strengths: ["analysis"],
  constraints: [],
  optimalPromptingStyle: "direct",
  defaultRole: "Specialist",
  defaultExecutionMode: "workspace-write",
};

function makeRun(overrides: Partial<OrchestratorRunView> = {}): OrchestratorRunView {
  const iso = "2026-12-18T12:00:00.000Z";
  const lead: OrchestratorCatalogEntry = {
    refKey: selectionRefKey({ providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" }),
    providerId: "muse",
    providerDisplayName: "Muse",
    accountId: null,
    accountLabel: "Muse Default",
    modelId: "muse-wonder-1.0",
    canonicalId: "muse-wonder-1.0",
    displayLabel: "Wonder 1.0",
    description: "Lead",
    locality: "cloud",
    available: true,
    unavailableReason: null,
    isCanonicalDuplicate: false,
    aliasFor: null,
    profile: { ...BASE_PROFILE, family: "muse", isLocalWeight: false, residentGpus: [] },
  };
  const exec: OrchestratorCatalogEntry = {
    refKey: selectionRefKey({ providerId: "api", accountId: "local", modelId: "qwen4" }),
    providerId: "api",
    providerDisplayName: "Workstation",
    accountId: "local",
    accountLabel: "Workstation",
    modelId: "qwen4",
    canonicalId: "qwen4",
    displayLabel: "Qwen 4",
    description: "Local executor",
    locality: "local",
    available: true,
    unavailableReason: null,
    isCanonicalDuplicate: false,
    aliasFor: null,
    profile: BASE_PROFILE,
  };
  const config: OrchestratorConfigView = {
    orchestrator: { providerId: lead.providerId, accountId: lead.accountId, modelId: lead.modelId },
    executors: [{ agentKey: "exec-1", providerId: exec.providerId, accountId: exec.accountId, modelId: exec.modelId, executionMode: "workspace-write" }],
    strategy: "repair-aware",
    verificationPolicy: "strict",
    workspaceAccess: "workspace-write",
    maxWaves: 4,
    maxParallel: 4,
    executorTimeoutMs: 60_000,
    orchestratorTimeoutMs: 60_000,
  };
  const blueprint: OrchestratorTeamBlueprint = {
    version: 1,
    topologyId: "mesh",
    topologyName: "Cross-Family Mesh",
    topologySummary: "Lead + local executor",
    orchestrator: {
      refKey: lead.refKey,
      providerId: lead.providerId,
      providerDisplayName: lead.providerDisplayName,
      accountId: lead.accountId,
      accountLabel: lead.accountLabel,
      modelId: lead.modelId,
      canonicalId: lead.canonicalId,
      displayLabel: lead.displayLabel,
      locality: lead.locality,
      reasoningEffort: "high",
      profile: lead.profile,
    },
    executors: [
      {
        agentKey: "exec-1",
        callsign: "QWEN-1",
        refKey: exec.refKey,
        providerId: exec.providerId,
        providerDisplayName: exec.providerDisplayName,
        accountId: exec.accountId,
        accountLabel: exec.accountLabel,
        modelId: exec.modelId,
        canonicalId: exec.canonicalId,
        displayLabel: exec.displayLabel,
        locality: exec.locality,
        role: "Builder",
        executionMode: "workspace-write",
        reasoningEffort: null,
        profile: exec.profile,
        gpuGroupKey: null,
        canRunInParallelWithLead: true,
        verifierCandidates: [],
      },
    ],
    families: ["muse", "qwen"],
    distinctFamilyCount: 2,
    synergies: [],
    warnings: [],
    gpuSchedule: { totalGpuVramMiB: 8192, gpuCount: 1, cohostGroups: [], localBatchingActive: false, estimatedPeakLocalVramMiB: 0 },
    capabilities: { hasTools: true, hasVision: false, hasVisualGen: false, hasDomainSpecialists: false, hasCrossFamilyVerification: true, maxContextTokens: 128_000 },
    compiledSystemBriefing: "",
  };
  const catalog: OrchestratorCatalogSnapshot = {
    models: [lead, exec],
    presets: [],
    hardware: { gpuCount: 1, totalGpuVramMiB: 8192, gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24576 }] },
    updatedAt: Date.now(),
  };
  void catalog;

  return {
    runId: "truth-vis-1",
    sessionId: "s1",
    status: "running",
    phase: "executing",
    prompt: "Audit runtime event truthfulness",
    wave: 2,
    maxWaves: 4,
    blueprint,
    config,
    waves: [
      {
        wave: 1,
        kind: "dispatch",
        goal: "Primary pass",
        orchestratorThought: "Dispatch",
        startedAt: iso,
        endedAt: iso,
        dispatches: [
          {
            dispatchId: "d1",
            wave: 1,
            agentKey: "exec-1",
            callsign: "QWEN-1",
            modelId: "qwen4",
            displayLabel: "Qwen 4",
            providerId: "api",
            accountId: "local",
            role: "Builder",
            mode: "workspace-write",
            taskTitle: "Inspect",
            instructions: "Inspect",
            dependsOnArtifacts: [],
            verifyArtifactId: null,
            expectedOutput: null,
            status: "completed",
            activity: "Done",
            preview: "Ready",
            toolCalls: 2,
            startedAt: iso,
            endedAt: iso,
            durationMs: 800,
            usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, totalTokens: 150 },
            artifactId: "A1",
            error: null,
          },
        ],
      },
      {
        wave: 2,
        kind: "verify",
        goal: "Verify A1",
        orchestratorThought: "Verify",
        startedAt: iso,
        endedAt: null,
        dispatches: [
          {
            dispatchId: "d2",
            wave: 2,
            agentKey: "exec-1",
            callsign: "QWEN-1",
            modelId: "qwen4",
            displayLabel: "Qwen 4",
            providerId: "api",
            accountId: "local",
            role: "Verifier",
            mode: "read-only",
            taskTitle: "Verify A1",
            instructions: "Audit A1",
            dependsOnArtifacts: ["A1"],
            verifyArtifactId: "A1",
            expectedOutput: null,
            status: "running",
            activity: "Auditing",
            preview: null,
            toolCalls: 1,
            startedAt: iso,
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
        artifactId: "A1",
        wave: 1,
        dispatchId: "d1",
        agentKey: "exec-1",
        callsign: "QWEN-1",
        modelId: "qwen4",
        displayLabel: "Qwen 4",
        providerId: "api",
        role: "Builder",
        mode: "workspace-write",
        taskTitle: "Inspect",
        summary: "Summary",
        content: "Body",
        keyFindings: [],
        filesModified: [],
        mediaMarkdown: [],
        uncertainties: [],
        confidence: "high",
        verdict: "verified",
        verifiedArtifactId: null,
        createdAt: iso,
      },
    ],
    synergiesTriggered: [],
    synthesis: null,
    synthesisPath: null,
    failure: null,
    usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, totalTokens: 150 },
    createdAt: iso,
    startedAt: iso,
    endedAt: null,
    ...overrides,
  };
}

function renderRunRow(run: OrchestratorRunView): string {
  const store = new Store<AppState>({
    ...initialState(defaultPrefs("2026-12-18T00:00:00.000Z")),
    connection: "open",
  });
  return renderToStaticMarkup(
    createElement(ControllerProvider, {
      controller: { store } as unknown as AncillaController,
      children: createElement(TooltipProvider, {
        children: createElement(OrchestratorRunRow, { run, sessionId: "s1", latest: true }),
      }),
    }),
  );
}

describe("Orchestrator & Crew §2.3 runtime-event truthfulness", () => {
  it("maps wave kinds, dependsOnArtifacts, and verifyArtifactId to SynapticEdgeKind with zero fabricated fallback edges", () => {
    assert.equal(waveKindToSynapticEdgeKind("dispatch"), "data");
    assert.equal(waveKindToSynapticEdgeKind("dispatch", { fromLead: true }), "lead");
    assert.equal(waveKindToSynapticEdgeKind("verify"), "verify");
    assert.equal(waveKindToSynapticEdgeKind("refine"), "repair");
    assert.equal(waveKindToSynapticEdgeKind("repair"), "repair");
    assert.equal(waveKindToSynapticEdgeKind("debate"), "debate");
    assert.equal(waveKindToSynapticEdgeKind("hedge"), "hedge");
    assert.equal(waveKindToSynapticEdgeKind("canary"), "canary");
    assert.equal(waveKindToSynapticEdgeKind("restart"), "lead");

    const run = makeRun();
    const artifactsById = new Map<string, OrchestratorArtifactView>(
      run.blackboard.map((a) => [a.artifactId, a]),
    );
    const dispatchBoxes = new Map<string, FlowDispatchGeometry>([
      ["d1", { left: { x: 160, y: 60 }, right: { x: 260, y: 60 }, center: { x: 210, y: 60 } }],
      ["d2", { left: { x: 320, y: 60 }, right: { x: 420, y: 60 }, center: { x: 370, y: 60 } }],
    ]);

    const spec = buildFlowTopologySpec({
      run,
      live: true,
      artifactsById,
      selectedDispatchId: null,
      shownWaves: run.waves,
      leadPort: { x: 110, y: 60 },
      synthPort: { x: 480, y: 60 },
      synthCenter: { x: 520, y: 60 },
      synthSize: { width: 80, height: 50 },
      dispatchBoxes,
      planBoxes: new Map(),
      leadActive: true,
      synthActive: false,
      synthCompleted: false,
    });

    assert.ok(spec.conduits.some((c) => c.kind === "lead" && c.from.x === 110 && c.to.x === 160));
    assert.ok(
      spec.conduits.some((c) => c.kind === "verify" && c.from.x === 260 && c.to.x === 320),
      "verifyArtifactId must produce a verify conduit between d1 and d2",
    );
    assert.ok(spec.conduits.some((c) => c.kind === "synth" && c.from.x === 260 && c.to.x === 480));

    // Zero fabricated fallback edges when wave 2 has dependsOnArtifacts: [] and verifyArtifactId: null
    const baseW2 = run.waves[1]!;
    const independentRun = makeRun({
      waves: [
        run.waves[0]!,
        {
          ...baseW2,
          kind: "dispatch",
          dispatches: [
            {
              ...baseW2.dispatches[0]!,
              dependsOnArtifacts: [],
              verifyArtifactId: null,
            },
          ],
        },
      ],
    });
    const noDepSpec = buildFlowTopologySpec({
      run: independentRun,
      live: true,
      artifactsById,
      selectedDispatchId: null,
      shownWaves: independentRun.waves,
      leadPort: { x: 110, y: 60 },
      synthPort: { x: 480, y: 60 },
      synthCenter: { x: 520, y: 60 },
      synthSize: { width: 80, height: 50 },
      dispatchBoxes,
      planBoxes: new Map(),
      leadActive: true,
      synthActive: false,
      synthCompleted: false,
    });
    assert.equal(
      noDepSpec.conduits.some((c) => c.from.x === 260 && c.to.x === 320),
      false,
      "must never fabricate inter-wave edge when dependsOnArtifacts and verifyArtifactId are absent",
    );
    assert.ok(
      noDepSpec.conduits.some((c) => c.kind === "lead" && c.from.x === 110 && c.to.x === 320),
      "independent wave-2 dispatch wires truthfully from Lead",
    );
  });

  it("propagates abortedStale, restart markers, 600ms telemetry burst decay, faultLines, convergence, and harborAlert", () => {
    assert.equal(TELEMETRY_BURST_DECAY_MS, 600);
    assert.equal(computeTelemetryBurstEnergy(1000, 1600), 1);
    assert.equal(computeTelemetryBurstEnergy(1300, 1600), 0.5);
    assert.equal(computeTelemetryBurstEnergy(1600, 1600), 0);
    assert.equal(computeTelemetryBurstEnergy(2000, 1600), 0);

    assert.equal(hasHarborIntegrityAlert(null), false);
    assert.equal(
      hasHarborIntegrityAlert({ status: "passed", hostEscapeDetected: false, tamperedPaths: [] }),
      false,
    );
    assert.equal(
      hasHarborIntegrityAlert({ status: "passed", hostEscapeDetected: false, tamperedPaths: ["src/a.ts"] }),
      true,
    );
    assert.equal(
      hasHarborIntegrityAlert({ status: "passed", hostEscapeDetected: true, tamperedPaths: [] }),
      true,
    );

    const run = makeRun({
      waves: [
        makeRun().waves[0]!,
        {
          ...makeRun().waves[1]!,
          kind: "restart",
          dispatches: [
            {
              ...makeRun().waves[1]!.dispatches[0]!,
              dispatchId: "d2",
              abortedStale: true,
              status: "running",
              dependsOnArtifacts: ["A1"],
              verifyArtifactId: null,
              artifactId: "A2",
            },
          ],
        },
      ],
      blackboard: [makeRun().blackboard[0]!, { ...makeRun().blackboard[0]!, artifactId: "A2", wave: 2, dispatchId: "d2" }],
      claimPool: {
        clusters: [],
        unsharedEvidence: [],
        faultLines: [
          {
            faultLineId: "fl-1",
            topic: "Conflicting latency measurement",
            claimIds: ["c1"],
            opposingArtifactIds: ["A1", "A2"],
            opposingFamilies: ["qwen"],
            severity: "high",
            status: "open",
          },
          {
            faultLineId: "fl-resolved",
            topic: "Already resolved",
            claimIds: ["c2"],
            opposingArtifactIds: ["A1"],
            opposingFamilies: ["qwen"],
            severity: "low",
            status: "resolved",
          },
        ],
        effectiveIndependentFamilies: 2,
      },
      hypotheses: [
        { id: "h1", statement: "Memory leak in worker", status: "contested", supportingArtifacts: ["A1"], challengingArtifacts: ["A2"] },
        { id: "h2", statement: "Disproved cache bug", status: "falsified", challengingArtifacts: ["A1"] },
        { id: "h3", statement: "Confirmed fix", status: "corroborated", supportingArtifacts: ["A1"] },
      ],
      convergence: {
        score: 0.994,
        verificationCoverage: 0.994,
        agreementScore: 0.9,
        diversityScore: 0.8,
        certaintyScore: 0.95,
        marginalGain: 0.02,
        missionCoverage: 1,
        unresolvedContradictions: 0,
        openUncertainties: 0,
        status: "converging",
        recommendation: "refine-contradictions",
        rationale: "Pending fault line",
      },
      synthesisCoherence: {
        passed: true,
        fragmentationRiskScore: 0.18,
        unsharedEvidenceRecall: 0.95,
        unresolvedFaultLinesCount: 0,
        detectedIssues: [],
        repaired: true,
      },
      harborSummary: {
        id: "h1",
        stage: "E_strict",
        status: "tampered",
        isolationTier: "tier-a",
        exitCode: 1,
        executedTests: 10,
        passedTests: 8,
        baselineTests: 10,
        tamperedPaths: ["src/auth.ts"],
        hostEscapeDetected: false,
        durationMs: 300,
        command: ["npm", "test"],
        digest: "deadbeef",
      },
    });

    const activeFaults = extractActiveFaultLines(run);
    assert.equal(activeFaults.length, 2, "resolved faultLines and hypotheses that are decided either way must be excluded");
    assert.equal(activeFaults[0]!.severity, "falsified");
    assert.equal(activeFaults[1]!.severity, "contested");

    const artifactsById = new Map<string, OrchestratorArtifactView>(run.blackboard.map((a) => [a.artifactId, a]));
    const dispatchBoxes = new Map<string, FlowDispatchGeometry>([
      ["d1", { left: { x: 160, y: 60 }, right: { x: 260, y: 60 }, center: { x: 210, y: 60 } }],
      ["d2", { left: { x: 320, y: 60 }, right: { x: 420, y: 60 }, center: { x: 370, y: 60 } }],
    ]);

    const spec = buildFlowTopologySpec({
      run,
      live: true,
      artifactsById,
      selectedDispatchId: null,
      shownWaves: run.waves,
      leadPort: { x: 110, y: 60 },
      synthPort: { x: 480, y: 60 },
      synthCenter: { x: 520, y: 60 },
      synthSize: { width: 80, height: 50 },
      dispatchBoxes,
      planBoxes: new Map(),
      leadActive: true,
      synthActive: false,
      synthCompleted: false,
    });

    assert.equal(spec.harborAlert, true);
    assert.equal(spec.faultLines.length, 2);
    assert.equal(spec.convergence?.score, 0.994);
    assert.equal(spec.convergence?.repaired, true);
    assert.equal(spec.convergence?.fragmentationRiskScore, 0.18);
    assert.ok(spec.conduits.some((c) => c.abortedStale === true && c.active === false));

    const html = renderRunRow(run);
    assert.match(html, /data-aborted-stale="true"/);
    assert.match(html, /data-wave-restart="true"[^>]*>RESET</);
    assert.match(html, /data-harbor-alert="true"/);
    assert.match(html, /1 tampered/);
    assert.match(html, /data-fault-lines-count="2"/);
    assert.match(html, /data-synthesis-convergence="true"[^>]*>99\.4%</);
    assert.match(html, /data-synthesis-coherence="true"[^>]*>Repaired</);
  });

  it("renders harbor alerts in CrewPanel ensemble strip while preserving Sigil 5x5 viewBox and PhaseRail bridges", () => {
    const sigilHtml = renderToStaticMarkup(createElement(Sigil, { name: "qwen-4", state: "working", size: 24 }));
    assert.match(sigilHtml, /viewBox="0 0 5 5"/);
    assert.match(sigilHtml, /class="crew-sigil s24 work"/);
    assert.ok(CrewPanel);

    const panelHtml = renderPanel({
      fold: emptyFold(),
      thread: {
        orchestratorRuns: [
          makeRun({
            harborSummary: {
              id: "h-panel",
              stage: "E_strict",
              status: "tampered",
              isolationTier: "tier-a",
              exitCode: 1,
              executedTests: 10,
              passedTests: 9,
              baselineTests: 10,
              tamperedPaths: ["packages/ui/src/a.ts"],
              hostEscapeDetected: true,
              durationMs: 250,
              command: ["npm", "test"],
              digest: "deadbeef",
            },
          }),
        ],
      },
    });
    assert.match(panelHtml, /data-monitor-ensemble="true"/);
    assert.match(panelHtml, /data-harbor-alert="true"/);
    assert.match(panelHtml, /Host escape/);

    const railHtml = renderToStaticMarkup(
      createElement(PhaseRail, {
        phases: [
          {
            name: "Wave 1",
            state: "done",
            agents: [],
            counts: { total: 1, done: 1, working: 0, finishing: 0, noUpdate: 0, waiting: 0, failed: 0, skipped: 0, scheduled: 0, planned: 0, unknown: 0 },
            startedAt: 1000,
            endedAt: 1500,
            durationMs: 500,
            tokens: 100,
          },
          {
            name: "Wave 2",
            state: "live",
            agents: [],
            counts: { total: 1, done: 0, working: 1, finishing: 0, noUpdate: 0, waiting: 0, failed: 0, skipped: 0, scheduled: 0, planned: 0, unknown: 0 },
            startedAt: 1500,
            endedAt: null,
            durationMs: null,
            tokens: null,
          },
        ],
        openPhase: "Wave 2",
        finale: false,
        stale: false,
        onOpen: () => {},
      }),
    );
    assert.match(railHtml, /data-bridge-state="live"/);
    assert.match(railHtml, /crew-rail-bridge live/);
  });
});
