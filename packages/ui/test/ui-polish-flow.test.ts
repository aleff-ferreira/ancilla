import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ControllerProvider } from "../src/app/context.js";
import { Composer } from "../src/components/composer/Composer.js";
import { AgentName as CompactAgentName } from "../src/components/crew/AgentName.js";
import { CrewCard, CrewDockCard } from "../src/components/crew/CrewCard.js";
import { CrewPanel } from "../src/components/crew/CrewPanel.js";
import { KpiStrip } from "../src/components/crew/KpiStrip.js";
import { PhaseRail } from "../src/components/crew/PhaseRail.js";
import { Roster } from "../src/components/crew/Roster.js";
import { AgentName as RosterAgentName, ROSTER_COLUMNS } from "../src/components/crew/RosterRow.js";
import { timelineLayout } from "../src/components/crew/Timeline.js";
import { rosterEntries } from "../src/components/crew/panel.js";
import { OrchestratorBar } from "../src/components/orchestrator/OrchestratorBar.js";
import { OrchestratorRunRow } from "../src/components/orchestrator/OrchestratorRunRow.js";
import { NeuralTopologyGraph } from "../src/components/orchestrator/OrchestratorStudioModal.js";
import { StatusGlyph } from "../src/components/ui/StatusGlyph.js";
import { TooltipProvider } from "../src/components/ui/overlays.js";
import { PixelLoader } from "../src/components/ui/sourced.js";
import type { AncillaController } from "../src/model/controller.js";
import { crewView, type PhaseVM } from "../src/model/crew.js";
import { emptyFold } from "../src/model/fold.js";
import { selectionRefKey } from "../src/model/orchestrator.js";
import { defaultPrefs, initialState, Store, type AppState } from "../src/model/store.js";
import type {
  OrchestratorAgentProfileView,
  OrchestratorCatalogEntry,
  OrchestratorCatalogSnapshot,
  OrchestratorConfigView,
  OrchestratorRunView,
  OrchestratorTeamBlueprint,
  SessionSummary,
} from "../src/types.js";

function loadThemeCss(): string {
  const rel = join("apps", "web", "src", "theme.css");
  let cur = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(cur, rel)) && dirname(cur) !== cur) {
    cur = dirname(cur);
  }
  return readFileSync(join(cur, rel), "utf-8");
}

const PROFILE: OrchestratorAgentProfileView = {
  family: "gemma",
  tier: "specialist",
  domains: ["biomedical"],
  contextWindowTokens: 128_000,
  supportsTools: true,
  isConversational: true,
  supportsReasoning: true,
  supportedReasoningEfforts: ["medium", "high"],
  defaultReasoningEffort: "high",
  hasVision: true,
  visualCapabilities: [],
  canOrchestrate: true,
  orchestratorWarning: null,
  estimatedVramMiB: 24_000,
  residentGpus: [0],
  isLocalWeight: true,
  isMoe: false,
  strengths: ["analysis"],
  constraints: [],
  optimalPromptingStyle: "direct",
  defaultRole: "Specialist",
  defaultExecutionMode: "read-only",
};

function makeCatalogEntries(count: number): OrchestratorCatalogEntry[] {
  const modes = ["workspace-write", "pure-inference", "read-only", "visual"] as const;
  return Array.from({ length: count }, (_, i) => {
    const mode = modes[i % modes.length]!;
    const providerId = i === 0 ? "codex" : "api";
    const modelId = `model-${i + 1}`;
    return {
      refKey: selectionRefKey({ providerId, accountId: i === 0 ? null : "cw", modelId }),
      providerId,
      providerDisplayName: i === 0 ? "Codex" : "Workstation",
      accountId: i === 0 ? null : "cw",
      accountLabel: i === 0 ? "Codex" : "Workstation",
      modelId,
      canonicalId: modelId,
      displayLabel: i === 0 ? "GPT-6.3-Astra" : `Specialist-${i}`,
      description: "Test model",
      locality: i === 0 ? "cloud" : "local",
      available: true,
      unavailableReason: null,
      isCanonicalDuplicate: false,
      aliasFor: null,
      profile: {
        ...PROFILE,
        family: i % 2 === 0 ? "openai" : "gemma",
        defaultExecutionMode: mode,
      },
    };
  });
}

function makeBlueprintFor(execCount: number): {
  catalog: OrchestratorCatalogSnapshot;
  config: OrchestratorConfigView;
  blueprint: OrchestratorTeamBlueprint;
} {
  const models = makeCatalogEntries(Math.max(2, execCount + 1));
  const lead = models[0]!;
  const execModels = models.slice(1, 1 + execCount);
  const catalog: OrchestratorCatalogSnapshot = {
    models,
    presets: [],
    hardware: { gpuCount: 1, totalGpuVramMiB: 24_576, gpus: [] },
    updatedAt: Date.now(),
  };
  const config: OrchestratorConfigView = {
    orchestrator: { providerId: lead.providerId, accountId: lead.accountId, modelId: lead.modelId },
    executors: execModels.map((m) => ({
      providerId: m.providerId,
      accountId: m.accountId,
      modelId: m.modelId,
      executionMode: m.profile.defaultExecutionMode,
    })),
    strategy: "adaptive",
    verificationPolicy: "auto",
    workspaceAccess: "workspace-write",
    maxWaves: 4,
    maxParallel: 4,
    executorTimeoutMs: 60_000,
    orchestratorTimeoutMs: 60_000,
  };
  const blueprint: OrchestratorTeamBlueprint = {
    version: 1,
    topologyId: "mesh",
    topologyName: "Cross-Family Specialist Mesh",
    topologySummary: "Lead + parallel executors",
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
    executors: execModels.map((m, idx) => ({
      agentKey: `exec-${idx + 1}`,
      callsign: `SPEC-${idx + 1}`,
      refKey: m.refKey,
      providerId: m.providerId,
      providerDisplayName: m.providerDisplayName,
      accountId: m.accountId,
      accountLabel: m.accountLabel,
      modelId: m.modelId,
      canonicalId: m.canonicalId,
      displayLabel: m.displayLabel,
      locality: m.locality,
      role: m.profile.defaultRole,
      executionMode: m.profile.defaultExecutionMode,
      reasoningEffort: null,
      profile: m.profile,
      gpuGroupKey: null,
      canRunInParallelWithLead: true,
      verifierCandidates: [],
    })),
    families: ["openai", "gemma"],
    distinctFamilyCount: execCount > 0 ? 2 : 1,
    synergies: [
      {
        id: "syn-1",
        kind: "cross-family-verification",
        title: "Cross-Family Verification",
        summary: "Independent verification",
        agents: [],
        directive: "",
      },
    ],
    warnings: [],
    gpuSchedule: {
      totalGpuVramMiB: 24_576,
      gpuCount: 1,
      cohostGroups: [],
      localBatchingActive: false,
      estimatedPeakLocalVramMiB: 0,
    },
    capabilities: {
      hasTools: true,
      hasVision: true,
      hasVisualGen: false,
      hasDomainSpecialists: true,
      hasCrossFamilyVerification: execCount > 0,
      maxContextTokens: 128_000,
    },
    compiledSystemBriefing: "",
  };
  return { catalog, config, blueprint };
}

function makeRun(runId: string, status: OrchestratorRunView["status"], waveCount: number, offsetMs = 0): OrchestratorRunView {
  const base = Date.UTC(2026, 11, 12, 12, 0, 0) + offsetMs;
  const iso = (d: number) => new Date(base + d).toISOString();
  const { config, blueprint } = makeBlueprintFor(2);
  const waves: OrchestratorRunView["waves"] = Array.from({ length: waveCount }, (_, idx) => {
    const waveNum = idx + 1;
    const isLast = waveNum === waveCount;
    const liveWave = status === "running" && isLast;
    return {
      wave: waveNum,
      kind: waveNum === 1 ? "dispatch" : "verify",
      goal: `Wave ${waveNum} objective`,
      orchestratorThought: `Plan for wave ${waveNum}`,
      startedAt: iso(waveNum * 5_000),
      endedAt: liveWave ? null : iso(waveNum * 5_000 + 3_000),
      dispatches: [
        {
          dispatchId: `${runId}-w${waveNum}-d1`,
          wave: waveNum,
          agentKey: "exec-1",
          callsign: "SPEC-1",
          modelId: "model-2",
          displayLabel: "Specialist-1",
          providerId: "api",
          accountId: "cw",
          role: "Specialist",
          mode: "read-only",
          taskTitle: `Task W${waveNum}`,
          instructions: "Inspect",
          dependsOnArtifacts: waveNum > 1 ? [`A${waveNum - 1}`] : [],
          verifyArtifactId: waveNum > 1 ? `A${waveNum - 1}` : null,
          expectedOutput: null,
          status: liveWave ? "running" : status === "failed" && isLast ? "failed" : "completed",
          activity: liveWave ? "Analyzing" : "Done",
          preview: liveWave ? null : "Completed",
          toolCalls: 1,
          startedAt: iso(waveNum * 5_000 + 500),
          endedAt: liveWave ? null : iso(waveNum * 5_000 + 2_500),
          durationMs: liveWave ? null : 2_000,
          usage: null,
          artifactId: liveWave ? null : `A${waveNum}`,
          error: status === "failed" && isLast ? "boom" : null,
        },
      ],
    };
  });

  return {
    runId,
    sessionId: "s1",
    status,
    phase: status === "running" ? (waveCount === 0 ? "planning" : "executing") : "done",
    prompt: `Run ${runId}`,
    wave: waveCount,
    maxWaves: 4,
    blueprint,
    config,
    waves,
    blackboard: waves
      .flatMap((w) => w.dispatches)
      .filter((d) => d.artifactId)
      .map((d) => ({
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
        summary: "Summary",
        content: "Body",
        keyFindings: [],
        filesModified: [],
        mediaMarkdown: [],
        uncertainties: [],
        confidence: "high",
        verdict: "verified",
        verifiedArtifactId: null,
        createdAt: iso(10_000),
      })),
    synergiesTriggered: [],
    synthesis: status === "completed" ? "Synthesized conclusion" : null,
    synthesisPath: null,
    failure: status === "failed" ? "Run failed" : null,
    usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, totalTokens: 150 },
    createdAt: iso(0),
    startedAt: iso(500),
    endedAt: status === "running" ? null : iso(20_000),
  };
}

describe("UI aesthetic polish, infinite perimeter glow, photonic orb, wave rail, and neural flow", () => {
  it("defines infinite continuous orbiting perimeter light without abrupt top-edge cutoffs", () => {
    const css = loadThemeCss();
    assert.match(css, /@property --ancilla-orbit\s*\{[\s\S]*syntax:\s*"<angle>"/);
    assert.match(css, /@keyframes ancilla-perimeter-orbit\s*\{[\s\S]*--ancilla-orbit:\s*360deg/);

    for (const selector of [
      ".run-card[data-live=\"true\"]::after",
      ".orchestrator-card[data-live=\"true\"]::before",
      ".composer-surface[data-running=\"true\"]::after",
    ]) {
      const idx = css.indexOf(selector);
      assert.ok(idx !== -1, `Expected selector ${selector}`);
      const end = css.indexOf("}", idx);
      assert.ok(end !== -1, `Expected closing brace for ${selector}`);
      const block = css.slice(idx, end + 1);
      assert.match(block, /conic-gradient\([\s\S]*from var\(--ancilla-orbit\)/, `${selector} must orbit around the full perimeter`);
      assert.match(block, /ancilla-perimeter-orbit/, `${selector} must animate --ancilla-orbit`);
    }

    // Orphan collapsed grey diamond must be gone: active segment indicator only applies when card is expanded
    assert.doesNotMatch(css, /\.crew-seg\.open::after\s*\{[^}]*rotate\(45deg\)/);
    assert.match(css, /\.crew-card\[data-open="true"\] \.crew-seg\.open::after/);

    // Wave rail live cells must use Ancilla's emerald-cyan tokens, not legacy blue var(--accent)
    const railWorkIdx = css.indexOf(".crew-strip.rail .crew-cell.work::before");
    assert.ok(railWorkIdx !== -1);
    const railWorkBlock = css.slice(railWorkIdx, railWorkIdx + 600);
    assert.match(railWorkBlock, /var\(--brand\)/);
    assert.match(railWorkBlock, /var\(--cyber\)/);
    assert.doesNotMatch(railWorkBlock, /var\(--accent\)/);

    // Theme-aware photonic crest & spark tokens prevent light-mode white holes and mid-bar resets
    assert.match(css, /--orbit-crest:/);
    assert.match(css, /--photon-core:/);
    assert.doesNotMatch(css, /\.orch-center-backbone/, "fragile CSS backbone hack must stay removed");
    assert.match(css, /\.orch-lead-port-l/);
    assert.match(css, /\.orch-transistor-via/);
    assert.match(css, /\.monitor-progress-track/);
    assert.match(css, /\.monitor-progress-live/);
    assert.match(css, /\.monitor-share-live/);
    assert.match(css, /\.crew-rail\[data-wrap="true"\]\s*\{[\s\S]*display:\s*grid/);
    assert.match(css, /\.crew-wave-beacon::before/);
    assert.match(css, /\.composer-shell\s*\{[\s\S]*overflow:\s*hidden/);
  });

  it("renders Synaptic Silicon Neural Orb with hexagonal die, 6 dendritic-transistor traces, igniting terminals, and zero atom ellipses", () => {
    const html = renderToStaticMarkup(createElement(PixelLoader));
    assert.match(html, /viewBox="0 0 32 32"/);
    assert.doesNotMatch(html, /<ellipse/, "loading orb must be synaptic-transistor inspired rather than Bohr atom ellipses");
    for (const cls of [
      "pixel-loader-halo",
      "pixel-loader-ripple",
      "pixel-loader-ripple-b",
      "pixel-loader-ring",
      "pixel-loader-perim-cw",
      "pixel-loader-perim-ccw",
      "pixel-loader-lattice",
      "pixel-loader-synapse-net",
      "pixel-loader-trace-0",
      "pixel-loader-trace-5",
      "pixel-loader-impulses",
      "pixel-loader-terminals",
      "pixel-loader-node-0",
      "pixel-loader-node-5",
      "pixel-loader-gate",
      "pixel-loader-core",
    ]) {
      assert.match(html, new RegExp(`class="[^"]*${cls}`), `Missing synaptic orb layer ${cls}`);
    }
    // Every traveling charge packet starts hidden at opacity="0" so nothing parks at SVG (0,0)
    const impulseCircles = html.match(/<circle[^>]*class="pixel-loader-impulse"[^>]*>/g) ?? [];
    assert.ok(impulseCircles.length >= 6, "synaptic orb should animate at least 6 axonal charge packets");
    for (const circleTag of impulseCircles) {
      assert.match(circleTag, /opacity="0"/, `orb impulse must start hidden before animateMotion: ${circleTag}`);
    }
    // Incandescent soma core uses its dedicated centered radial gradient
    assert.match(html, /id="ancilla-pl-st-[^"]+"/);
    assert.match(html, /fill="url\(#ancilla-pl-st-[^"]+\)"/);
  });

  it("renders wave-to-wave flow bridges in PhaseRail and collapses older ended runs in CrewDockCard", () => {
    const mkPhase = (name: string, state: PhaseVM["state"], failed = 0): PhaseVM => ({
      name,
      state,
      counts: {
        total: 1,
        done: state === "done" && failed === 0 ? 1 : 0,
        working: state === "live" ? 1 : 0,
        finishing: 0,
        noUpdate: 0,
        waiting: 0,
        failed,
        skipped: 0,
        scheduled: 0,
        planned: state === "planned" ? 1 : 0,
        unknown: 0,
      },
      agents: [
        {
          id: `${name}-a`,
          kind: "orchestrator",
          name: "SPEC-1",
          label: "SPEC-1",
          display: { prefix: null, short: "SPEC-1" },
          phase: name,
          state: state === "live" ? "working" : failed > 0 ? "failed" : state === "planned" ? "planned" : "done",
          attempt: 1,
          attempts: [],
          runningMs: null,
          durationMs: null,
          silenceMs: null,
          lastEventAt: null,
          startedAt: null,
          endedAt: null,
          approx: false,
          tokens: null,
          toolCalls: null,
          task: null,
          shareOfLongest: null,
          failure: null,
          needs: null,
          quiet: null,
          skippedBy: null,
          pending: null,
          runItemId: null,
          workflowRunId: null,
          sourceTurnId: null,
        },
      ],
      startedAt: null,
      endedAt: null,
      durationMs: null,
      tokens: null,
    });

    const singleHtml = renderToStaticMarkup(
      createElement(PhaseRail, { phases: [mkPhase("Wave 1 · Dispatch", "live")], openPhase: null, finale: false, stale: false, onOpen: () => {} }),
    );
    assert.doesNotMatch(singleHtml, /crew-rail-bridge/, "single-wave rail should have no inter-wave bridge");

    const multiHtml = renderToStaticMarkup(
      createElement(PhaseRail, {
        phases: [mkPhase("Wave 1 · Dispatch", "done"), mkPhase("Wave 2 · Verify", "live"), mkPhase("Wave 3 · Audit", "planned")],
        openPhase: "Wave 2 · Verify",
        finale: false,
        stale: false,
        onOpen: () => {},
      }),
    );
    assert.match(multiHtml, /crew-rail-bridge live/);
    assert.match(multiHtml, /crew-wave-beacon/);
    assert.equal((multiHtml.match(/crew-rail-bridge/g) ?? []).length, 2);

    // 4+ wave rail switches to balanced grid wrapping with zero dangling inline bridges
    const sixWaveHtml = renderToStaticMarkup(
      createElement(PhaseRail, {
        phases: [
          mkPhase("Wave 1 · Plan", "done"),
          mkPhase("Wave 2 · Dispatch", "done"),
          mkPhase("Wave 3 · Analyze", "live"),
          mkPhase("Wave 4 · Verify", "planned"),
          mkPhase("Wave 5 · Refine", "planned"),
          mkPhase("Wave 6 · Audit", "planned"),
        ],
        openPhase: "Wave 3 · Analyze",
        finale: false,
        stale: false,
        onOpen: () => {},
      }),
    );
    assert.match(sixWaveHtml, /data-wrap="true"/);
    assert.doesNotMatch(sixWaveHtml, /crew-rail-bridge/, "4+ wrapped grid rail must not emit dangling bridges");

    // CrewDockCard keeps 1 live run primary and tucks 2 ended earlier runs behind crew-history-toggle
    const oldDone = makeRun("r-old-1", "completed", 1, -60_000);
    const oldFail = makeRun("r-old-2", "failed", 1, -30_000);
    const liveNow = makeRun("r-live", "running", 2, 0);
    const sess: SessionSummary = {
      sessionId: "s1", cwd: "/work", title: "Test", titleSource: "user", turnCount: 1,
      modelId: "gpt-6.3-astra", origin: "ancilla", archived: false,
      createdAt: "2026-12-12T12:00:00.000Z", activityAt: "2026-12-12T12:01:00.000Z",
      settled: false, settledAt: null, unsettledAt: null, sandboxDisabled: false, accountId: null, live: null,
    };
    const vm = crewView(emptyFold(), sess, Date.UTC(2026, 11, 12, 12, 1, 0), { orchestratorRuns: [oldDone, oldFail, liveNow] });
    const store = new Store<AppState>({
      ...initialState(defaultPrefs("2026-12-12T00:00:00.000Z")),
      connection: "open",
      sessions: { s1: sess },
    });
    const dockHtml = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller: { store } as unknown as AncillaController,
        children: createElement(TooltipProvider, {
          children: createElement(CrewDockCard, { sessionId: "s1", view: vm, stale: false, readOnly: false, compact: false }),
        }),
      }),
    );
    assert.match(dockHtml, /crew-history-toggle/);
    assert.match(dockHtml, /2 earlier runs/);
    assert.doesNotMatch(dockHtml, /class="crew-line folded"/, "ended earlier runs stay collapsed until expanded");

    // CrewCard direct prop still renders explicit earlierRunsCount toggle when passed
    const directCardHtml = renderToStaticMarkup(
      createElement(TooltipProvider, {
        children: createElement(CrewCard, {
          sessionId: "s1", run: vm.runs[2]!, tasks: [], expanded: false, readOnly: false,
          openPhase: null, selectedId: null, completion: null, sinceYouLeft: null,
          earlierRunsCount: 3, earlierRunsOpen: false, earlierRunsSummary: "2 done · 1 stopped",
          onToggleEarlierRuns: () => {},
          onToggle: () => {}, onOpenPhase: () => {}, onInspect: () => {}, onOpenPanel: () => {},
          onAction: () => {}, onStopRun: () => {}, onDismissReport: () => {}, onDismissRecap: () => {}, onReview: () => {},
        }),
      }),
    );
    assert.match(directCardHtml, /3 earlier runs/);
    assert.match(directCardHtml, /2 done · 1 stopped/);
  });

  it("renders OrchestratorBar bilateral synaptic-transistor topology cleanly across 0, 1, 2, 3, 4, and 6 executors with zero stray wires or photons", () => {
    for (const count of [0, 1, 2, 3, 4, 6]) {
      const { catalog, config, blueprint } = makeBlueprintFor(count);
      const store = new Store<AppState>({
        ...initialState(defaultPrefs("2026-12-12T00:00:00.000Z")),
        connection: "open",
        orchestratorMode: true,
        orchestratorCatalog: catalog,
        orchestratorBlueprint: blueprint,
        orchestratorDraft: {
          orchestrator: config.orchestrator,
          executors: config.executors,
          strategy: config.strategy,
          verificationPolicy: config.verificationPolicy,
          workspaceAccess: config.workspaceAccess,
          maxWaves: config.maxWaves,
          maxParallel: config.maxParallel,
        },
      });
      const html = renderToStaticMarkup(
        createElement(ControllerProvider, {
          controller: { store } as unknown as AncillaController,
          children: createElement(TooltipProvider, { children: createElement(OrchestratorBar) }),
        }),
      );
      assert.match(html, /data-orchestrator-bar="true"/);
      assert.match(html, /orch-flow-bus/);
      assert.doesNotMatch(html, /orch-center-backbone/, "broken HTML center backbone must never reappear");
      if (count === 0) {
        assert.match(html, /Add Executor models/);
      } else {
        assert.match(html, /orch-synapse-bus/);
        assert.match(html, /orch-transistor-via/);
        assert.match(html, /orch-elec-stream/);
        assert.match(html, /orch-flow-bus-vertical/, "OrchestratorBar must provide vertical synaptic bus for narrow split-pane containers");
        assert.match(html, /orch-lead-port-r/);
        assert.match(html, /orch-port-left/);
      }
      if (count >= 2) {
        assert.match(html, /orch-lead-port-l/, `count=${count} uses bilateral hemispheres radiating left and right from Lead Nucleus`);
        assert.match(html, /orch-port-right/);
      }
      if (count === 6) {
        assert.match(html, /\+2 more/, "overflow executors must show +2 more badge");
      }
      // Every animated photon circle must start at opacity="0" so nothing parks visibly at SVG (0,0)
      const photonCircles = html.match(/<circle[^>]*class="orch-photon-packet"[^>]*>/g) ?? [];
      for (const circleTag of photonCircles) {
        assert.match(circleTag, /opacity="0"/, `photon packet must start hidden before animateMotion: ${circleTag}`);
      }
    }
  });

  it("streamlines Composer toolbar in Orchestrator mode and renders unmistakable Prompt Well", () => {
    const { catalog, config, blueprint } = makeBlueprintFor(3);
    const baseState: AppState = {
      ...initialState(defaultPrefs("2026-12-12T00:00:00.000Z")),
      connection: "open",
      orchestratorCatalog: catalog,
      orchestratorBlueprint: blueprint,
      orchestratorDraft: {
        orchestrator: config.orchestrator,
        executors: config.executors,
        strategy: config.strategy,
        verificationPolicy: config.verificationPolicy,
        workspaceAccess: config.workspaceAccess,
        maxWaves: config.maxWaves,
        maxParallel: config.maxParallel,
      },
    };

    const orchStore = new Store<AppState>({ ...baseState, orchestratorMode: true });
    const orchComposer = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller: { store: orchStore } as unknown as AncillaController,
        children: createElement(TooltipProvider, {
          children: createElement(Composer, { sessionId: null, cwd: "/work", running: false, readOnly: false, variant: "thread" }),
        }),
      }),
    );
    assert.match(orchComposer, /composer-shell overflow-hidden rounded-\[20px\]/);
    assert.match(orchComposer, /composer-prompt-well/);
    assert.match(orchComposer, /composer-prompt-chevron/);
    assert.match(orchComposer, /Describe the mission for your ensemble/);
    assert.match(orchComposer, /Orchestrate/);
    assert.doesNotMatch(orchComposer, /aria-label="Research mode"/, "Orchestrator mode hides redundant Research trigger from toolbar");

    const normalStore = new Store<AppState>({ ...baseState, orchestratorMode: false });
    const normalComposer = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller: { store: normalStore } as unknown as AncillaController,
        children: createElement(TooltipProvider, {
          children: createElement(Composer, { sessionId: null, cwd: "/work", running: false, readOnly: false, variant: "thread" }),
        }),
      }),
    );
    assert.match(normalComposer, /composer-shell overflow-hidden rounded-\[20px\]/);
    assert.match(normalComposer, /composer-prompt-well/);
    assert.match(normalComposer, /aria-label="Research mode"/, "Normal mode preserves full toolbar controls");
  });

  it("renders OrchestratorRunRow live emergence flow across 0, 2, and 4 waves with clamped indicator and wave connectors", () => {
    const store = new Store<AppState>({
      ...initialState(defaultPrefs("2026-12-12T00:00:00.000Z")),
      connection: "open",
    });
    const renderRow = (run: OrchestratorRunView) =>
      renderToStaticMarkup(
        createElement(ControllerProvider, {
          controller: { store } as unknown as AncillaController,
          children: createElement(TooltipProvider, {
            children: createElement(OrchestratorRunRow, { run, sessionId: "s1", latest: true }),
          }),
        }),
      );

    const zeroWave = renderRow(makeRun("r0", "running", 0));
    assert.match(zeroWave, /data-orchestrator-flow="true"/);
    assert.match(zeroWave, /pixel-loader/);
    assert.match(zeroWave, /ENSEMBLE SPECIALISTS/);

    const twoWave = renderRow(makeRun("r2", "running", 2));
    assert.match(twoWave, /data-orchestrator-flow="true"/);
    assert.match(twoWave, /orch-wave-connector/);
    assert.match(twoWave, /orch-transistor-via/, "live orchestrator flow should show midpoint micro-transistor vias");
    assert.match(twoWave, /class="block h-auto w-full select-none"/, "live orchestrator SVG should preserve natural aspect ratio");
    assert.match(twoWave, /WAVE 1/);
    assert.match(twoWave, /WAVE 2/);

    const fourWave = renderRow(makeRun("r4", "completed", 4));
    assert.match(fourWave, /\+1 prior wave/);
    assert.match(fourWave, /CONVERGED/);
  });

  it("prevents Run Monitor name collisions, compacts wave gutter labels cleanly, and aligns PhaseHead onto ROSTER_COLUMNS", () => {
    // 1. AgentName separates non-punctuated prefix and short name (e.g. GPT-6.3-Astra · Synthesis)
    const orchAgent = {
      name: "GPT-6.3-Astra · Synthesis",
      kind: "orchestrator" as const,
      display: { prefix: "GPT-6.3-Astra", short: "Synthesis" },
    };
    const rosterNameHtml = renderToStaticMarkup(createElement(RosterAgentName, { agent: orchAgent }));
    assert.match(rosterNameHtml, />GPT-6\.3-Astra<\/span><span[^>]*>·<\/span>Synthesis/);
    const compactNameHtml = renderToStaticMarkup(createElement(CompactAgentName, { agent: orchAgent }));
    assert.match(compactNameHtml, />GPT-6\.3-Astra<\/span><span[^>]*>·<\/span>Synthesis/);

    // Workflow prefix ending in ":" must not gain a duplicate separator
    const wfAgent = {
      name: "research:field-notes",
      kind: "workflow" as const,
      display: { prefix: "research:", short: "field-notes" },
    };
    const wfHtml = renderToStaticMarkup(createElement(RosterAgentName, { agent: wfAgent }));
    assert.match(wfHtml, />research:<\/span>field-notes/);
    assert.doesNotMatch(wfHtml, />·<\/span>/);

    // 2. Timeline compacts multi-wave orchestrator labels cleanly without ugly ellipsis
    const sess: SessionSummary = {
      sessionId: "s1", cwd: "/work", title: "Test", titleSource: "user", turnCount: 1,
      modelId: "gpt-6.3-astra", origin: "ancilla", archived: false,
      createdAt: "2026-12-12T12:00:00.000Z", activityAt: "2026-12-12T12:02:00.000Z",
      settled: false, settledAt: null, unsettledAt: null, sandboxDisabled: false, accountId: null, live: null,
    };
    const orchRun = makeRun("r-waves", "running", 3);
    const vm = crewView(emptyFold(), sess, Date.UTC(2026, 11, 12, 12, 2, 0), { orchestratorRuns: [orchRun] });
    const run = vm.runs[0]!;
    const layout = timelineLayout(run, 488);
    assert.ok(layout, "layout should compute for orchestrator run");
    const waveLabels = layout.phases.map((p) => p.label);
    assert.ok(waveLabels.includes("W1 Dispatch"), `expected compact W1 Dispatch, got ${JSON.stringify(waveLabels)}`);
    assert.ok(waveLabels.includes("W2 Verify"), `expected compact W2 Verify, got ${JSON.stringify(waveLabels)}`);
    assert.ok(waveLabels.includes("W3 Verify"), `expected compact W3 Verify, got ${JSON.stringify(waveLabels)}`);
    for (const lbl of waveLabels) {
      assert.doesNotMatch(lbl, /…/, `wave gutter label should not truncate with ellipsis: ${lbl}`);
    }

    // 3. Roster PhaseHead uses ROSTER_COLUMNS grid with aligned Tokens (col-start-7), Time (col-start-9), and Share bar (col-start-11)
    const entries = rosterEntries(run, { query: "", filter: "all", sort: "order", openPhases: [], unfolded: new Set() });
    const rosterHtml = renderToStaticMarkup(
      createElement(Roster, {
        entries,
        sort: "order",
        onSort: () => {},
        focusId: null,
        onFocus: () => {},
        run,
        onInspect: () => {},
        readOnly: false,
        onAction: () => {},
        onConfirm: () => {},
        stale: false,
        onTogglePhase: () => {},
        finale: false,
        onUnfold: () => {},
        confirm: null,
        onReview: () => {},
        register: () => {},
      }),
    );
    const firstPhaseRow = rosterHtml.match(/<div[^>]*id="crew-row-phase:[^"]*"[\s\S]*?<\/div>/)?.[0] ?? "";
    assert.ok(firstPhaseRow.includes(ROSTER_COLUMNS), "PhaseHead must share exact ROSTER_COLUMNS grid template");
    assert.match(firstPhaseRow, /col-start-7/);
    assert.match(firstPhaseRow, /col-start-9/);
    assert.match(firstPhaseRow, /col-start-11/);
    assert.match(firstPhaseRow, /monitor-share-track/);
  });

  it("enforces seam-free synaptic orb paths, collision-free 2-tier Studio topology, balanced 5-cell KPIs, and truthful live progress sweeps", () => {
    const css = loadThemeCss();
    assert.match(css, /--hatch:\s*color-mix\(in oklch, var\(--cyber\)/, "--hatch must use cyber token rather than legacy blue accent");
    assert.match(css, /\.monitor-progress-spark/);
    assert.match(css, /\.monitor-share-sweep/);

    // 1. PixelLoader uses pathLength="100" seam-free perimeter & axonal traces + synchronized terminal r animations
    const orbHtml = renderToStaticMarkup(createElement(PixelLoader));
    assert.match(orbHtml, /pathLength="100"/);
    assert.match(orbHtml, /<radialGradient id="ancilla-pl-tc-[^"]+" cx="16" cy="16" r="14" gradientUnits="userSpaceOnUse"/);
    assert.match(orbHtml, /attributeName="r"/);

    // 2. NeuralTopologyGraph routes 2-tier (count=6,8) via lateral outer corridors with zero vias inside Tier-1 box band (y=100..128)
    for (const count of [1, 3, 5, 6, 8]) {
      const { blueprint } = makeBlueprintFor(count);
      const graphHtml = renderToStaticMarkup(createElement(NeuralTopologyGraph, { blueprint }));
      assert.match(graphHtml, /orch-transistor-via/);
      const viaMatches = [...graphHtml.matchAll(/transform="rotate\(45 ([\d.]+) ([\d.]+)\)"/g)];
      assert.equal(viaMatches.length, count, `count=${count} must place one switching via per executor`);
      for (const m of viaMatches) {
        const vy = Number(m[2]);
        if (count >= 5) {
          assert.ok(vy < 98 || vy > 132, `count=${count} via y=${vy} must not collide with Tier-1 boxes (y=100..128)`);
        }
      }
    }

    // 3. OrchestratorBar switches vertical synaptic bus between 1-col (<420px) and 2-col (420-619px)
    const { catalog, config, blueprint } = makeBlueprintFor(3);
    const barStore = new Store<AppState>({
      ...initialState(defaultPrefs("2026-12-12T00:00:00.000Z")),
      connection: "open",
      orchestratorMode: true,
      orchestratorCatalog: catalog,
      orchestratorBlueprint: blueprint,
      orchestratorDraft: {
        orchestrator: config.orchestrator,
        executors: config.executors,
        strategy: config.strategy,
        verificationPolicy: config.verificationPolicy,
        workspaceAccess: config.workspaceAccess,
        maxWaves: config.maxWaves,
        maxParallel: config.maxParallel,
      },
    });
    const barHtml = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller: { store: barStore } as unknown as AncillaController,
        children: createElement(TooltipProvider, { children: createElement(OrchestratorBar) }),
      }),
    );
    assert.match(barHtml, /data-vertical-cols="1"/);
    assert.match(barHtml, /data-vertical-cols="2"/);

    // 4. 5-cell KpiStrip (slots=null) uses balanced 6-track (3x2 + 2x3) -> 5-track grid with zero bottom-right empty void
    const sess: SessionSummary = {
      sessionId: "s1", cwd: "/work", title: "Test", titleSource: "user", turnCount: 1,
      modelId: "gpt-6.3-astra", origin: "ancilla", archived: false,
      createdAt: "2026-12-12T12:00:00.000Z", activityAt: "2026-12-12T12:02:00.000Z",
      settled: false, settledAt: null, unsettledAt: null, sandboxDisabled: false, accountId: null, live: null,
    };
    const run10 = makeRun("r10", "running", 10);
    const vm10 = crewView(emptyFold(), sess, Date.UTC(2026, 11, 12, 12, 5, 0), { orchestratorRuns: [run10] });
    const runNoSlots = { ...vm10.runs[0]!, slots: null };
    const kpi5Html = renderToStaticMarkup(createElement(KpiStrip, { run: runNoSlots }));
    assert.match(kpi5Html, /grid-cols-6 @min-\[740px\]:grid-cols-5/);
    assert.match(kpi5Html, /col-span-2 @min-\[740px\]:col-span-1/);
    assert.match(kpi5Html, /col-span-3 @min-\[740px\]:col-span-1/);

    // 5. Timeline keeps gutter=74 and compacts 2-digit waves ("Wave 10 · Verify") cleanly without ellipsis
    const layout10 = timelineLayout(vm10.runs[0]!, 488);
    assert.ok(layout10);
    assert.equal(layout10.gutter, 74);
    for (const ph of layout10.phases) {
      assert.doesNotMatch(ph.label, /…/, `2-digit wave gutter label must not truncate: ${ph.label}`);
    }

    // 6. StatusGlyph uses Ancilla's emerald-cyan tokens (not legacy blue accent)
    const runGlyph = renderToStaticMarkup(createElement(StatusGlyph, { status: "running" }));
    assert.match(runGlyph, /text-cyber-text/);
    assert.doesNotMatch(runGlyph, /text-accent/);
    const unreadGlyph = renderToStaticMarkup(createElement(StatusGlyph, { status: "unread" }));
    assert.match(unreadGlyph, /bg-brand/);
    assert.doesNotMatch(unreadGlyph, /bg-accent/);

    // 7. CrewPanel responsive footer hints must never mix bare inline-flex with hidden @min-[...]:inline-flex,
    //    and live RunProgressConduit + live 0/1 Synthesis phase render frontier spark & gliding sweep
    const run10Synth: OrchestratorRunView = { ...run10, status: "running", phase: "synthesizing" };
    const panelStore = new Store<AppState>({
      ...initialState(defaultPrefs("2026-12-12T00:00:00.000Z")),
      connection: "open",
      sessions: { s1: sess },
      threads: {
        s1: {
          load: "ready",
          error: null,
          readOnly: false,
          readOnlyReason: null,
          truncated: false,
          fold: emptyFold(),
          attachments: [],
          shellRuns: [],
          researchRuns: [],
          orchestratorRuns: [run10Synth],
          stalled: false,
        },
      },
    });
    const panelHtml = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller: { store: panelStore } as unknown as AncillaController,
        children: createElement(TooltipProvider, {
          children: createElement(CrewPanel, { sessionId: "s1" }),
        }),
      }),
    );
    assert.doesNotMatch(
      panelHtml,
      /class="[^"]*\binline-flex\b[^"]*\bhidden\b[^"]*"/,
      "responsive footer hints must not carry conflicting bare inline-flex alongside hidden",
    );
    assert.match(panelHtml, /monitor-progress-spark/, "live RunProgressConduit must render luminous frontier spark");
    assert.match(panelHtml, /monitor-share-sweep/, "live 0%-done phase must render animated sweep bar instead of 100% solid fill");
  });
});
