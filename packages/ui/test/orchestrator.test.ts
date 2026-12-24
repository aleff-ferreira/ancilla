import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ControllerProvider } from "../src/app/context.js";
import type { AncillaClient, EventHandler } from "../src/client.js";
import { OrchestratorBar } from "../src/components/orchestrator/OrchestratorBar.js";
import {
  ArtifactInspector,
  OrchestratorLiveChangeComposer,
  OrchestratorRunRow,
} from "../src/components/orchestrator/OrchestratorRunRow.js";
import {
  OrchestratorStrategyControls,
  OrchestratorStudioContent,
} from "../src/components/orchestrator/OrchestratorStudioModal.js";
import { Transcript } from "../src/components/thread/Transcript.js";
import { TooltipProvider } from "../src/components/ui/overlays.js";
import { AncillaController, type Platform } from "../src/model/controller.js";
import { emptyFold } from "../src/model/fold.js";
import { defaultPrefs, initialState, Store, type AppState, type ThreadState } from "../src/model/store.js";
import {
  defaultOrchestratorDraft,
  filterOrchestratorCatalog,
  formatDispatchPlacementLabel,
  formatHardwareFleetBadges,
  groupCatalogByAccount,
  loadPersistedOrchestratorDraft,
  ORCHESTRATOR_DRAFT_STORAGE_KEY,
  orchestratorEnded,
  orchestratorLive,
  reconcileOrchestratorRuns,
  resolveInitialOrchestratorDraft,
  savePersistedOrchestratorDraft,
  selectionRefKey,
  summarizeClaimPool,
} from "../src/model/orchestrator.js";
import type {
  AncillaEvent,
  OrchestratorCatalogEntry,
  OrchestratorCatalogSnapshot,
  OrchestratorConfigView,
  OrchestratorHardwareInfo,
  OrchestratorRunView,
  OrchestratorTeamBlueprint,
  SessionSummary,
} from "../src/types.js";

function makeCatalog(): OrchestratorCatalogSnapshot {
  const models: OrchestratorCatalogEntry[] = [
    {
      refKey: selectionRefKey({ providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" }),
      providerId: "muse",
      providerDisplayName: "Muse",
      accountId: null,
      accountLabel: "Muse Default",
      modelId: "muse-wonder-1.0",
      canonicalId: "muse-wonder-1.0",
      displayLabel: "Wonder 1.0",
      description: "Flagship frontier lead",
      locality: "cloud",
      available: true,
      unavailableReason: null,
      isCanonicalDuplicate: false,
      aliasFor: null,
      profile: {
        family: "muse",
        tier: "frontier",
        domains: ["general", "coding", "architecture"],
        contextWindowTokens: 1_000_000,
        supportsTools: true,
        isConversational: true,
        supportsReasoning: true,
        supportedReasoningEfforts: ["medium", "high"],
        defaultReasoningEffort: "high",
        hasVision: true,
        visualCapabilities: [],
        canOrchestrate: true,
        orchestratorWarning: null,
        estimatedVramMiB: null,
        residentGpus: [],
        isLocalWeight: false,
        isMoe: false,
        strengths: ["1M context reasoning"],
        constraints: [],
        optimalPromptingStyle: "Clear objectives",
        defaultRole: "Lead Architect",
        defaultExecutionMode: "read-only",
      },
    },
    {
      refKey: selectionRefKey({ providerId: "codex", accountId: null, modelId: "gpt-6.2-astra" }),
      providerId: "codex",
      providerDisplayName: "Codex",
      accountId: null,
      accountLabel: "Codex Default",
      modelId: "gpt-6.2-astra",
      canonicalId: "gpt-6.2-astra",
      displayLabel: "GPT-6.2 Astra",
      description: "Frontier coding specialist",
      locality: "cloud",
      available: true,
      unavailableReason: null,
      isCanonicalDuplicate: false,
      aliasFor: null,
      profile: {
        family: "gpt",
        tier: "frontier",
        domains: ["coding", "verification"],
        contextWindowTokens: 400_000,
        supportsTools: true,
        isConversational: true,
        supportsReasoning: true,
        supportedReasoningEfforts: ["medium", "high"],
        defaultReasoningEffort: "high",
        hasVision: true,
        visualCapabilities: [],
        canOrchestrate: true,
        orchestratorWarning: null,
        estimatedVramMiB: null,
        residentGpus: [],
        isLocalWeight: false,
        isMoe: false,
        strengths: ["Precision implementation"],
        constraints: [],
        optimalPromptingStyle: "Exact scopes",
        defaultRole: "Implementer",
        defaultExecutionMode: "workspace-write",
      },
    },
    {
      refKey: selectionRefKey({ providerId: "api", accountId: "local-gpu", modelId: "cellgemma" }),
      providerId: "api",
      providerDisplayName: "Local GPU",
      accountId: "local-gpu",
      accountLabel: "Workstation 2× RTX 4090",
      modelId: "cellgemma",
      canonicalId: "cellgemma",
      displayLabel: "CellGemma",
      description: "Single-cell biology specialist",
      locality: "local",
      available: true,
      unavailableReason: null,
      isCanonicalDuplicate: false,
      aliasFor: null,
      profile: {
        family: "cellgemma",
        tier: "specialist",
        domains: ["biomedical", "single-cell-biology"],
        contextWindowTokens: 16_384,
        supportsTools: false,
        isConversational: false,
        supportsReasoning: false,
        supportedReasoningEfforts: [],
        defaultReasoningEffort: null,
        hasVision: false,
        visualCapabilities: [],
        canOrchestrate: false,
        orchestratorWarning: "Non-tool pure-inference specialist",
        estimatedVramMiB: 20_480,
        residentGpus: [0],
        isLocalWeight: true,
        isMoe: false,
        strengths: ["Single-cell transcriptomics"],
        constraints: ["No tools"],
        optimalPromptingStyle: "Distilled gene lists",
        defaultRole: "Genomics Oracle",
        defaultExecutionMode: "pure-inference",
      },
    },
    {
      refKey: selectionRefKey({ providerId: "api", accountId: "local-gpu", modelId: "flux-1-dev" }),
      providerId: "api",
      providerDisplayName: "Local GPU",
      accountId: "local-gpu",
      accountLabel: "Workstation 2× RTX 4090",
      modelId: "flux-1-dev",
      canonicalId: "flux-1-dev",
      displayLabel: "FLUX.1-dev",
      description: "Image generation",
      locality: "local",
      available: true,
      unavailableReason: null,
      isCanonicalDuplicate: false,
      aliasFor: null,
      profile: {
        family: "visual",
        tier: "visual",
        domains: ["visual"],
        contextWindowTokens: null,
        supportsTools: false,
        isConversational: false,
        supportsReasoning: false,
        supportedReasoningEfforts: [],
        defaultReasoningEffort: null,
        hasVision: false,
        visualCapabilities: ["image-generation"],
        canOrchestrate: false,
        orchestratorWarning: "Visual model cannot orchestrate",
        estimatedVramMiB: 22_000,
        residentGpus: [],
        isLocalWeight: true,
        isMoe: false,
        strengths: ["Image rendering"],
        constraints: ["Visual only"],
        optimalPromptingStyle: "Image prompt",
        defaultRole: "Visual Artist",
        defaultExecutionMode: "visual",
      },
    },
  ];

  return {
    models,
    presets: [
      {
        id: "preset-triad",
        name: "Cross-Family Bio Triad",
        tagline: "Muse + Codex + CellGemma",
        strategy: "adaptive",
        verificationPolicy: "strict",
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
        executors: [
          { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", role: "Code Builder", executionMode: "workspace-write" },
          { providerId: "api", accountId: "local-gpu", modelId: "cellgemma", role: "Genomics Oracle", executionMode: "pure-inference" },
        ],
        tags: ["Cross-Family", "Bio"],
      },
    ],
    hardware: {
      gpuCount: 2,
      totalGpuVramMiB: 49_128,
      gpus: [
        { index: 0, name: "RTX 4090", memoryUsedMiB: 1000, memoryTotalMiB: 24_564 },
        { index: 1, name: "RTX 4090", memoryUsedMiB: 1000, memoryTotalMiB: 24_564 },
      ],
    },
    updatedAt: Date.now(),
  };
}

function makeBlueprint(config: OrchestratorConfigView, catalog: OrchestratorCatalogSnapshot): OrchestratorTeamBlueprint {
  const byKey = new Map(catalog.models.map((m) => [m.refKey, m]));
  const lead = byKey.get(selectionRefKey(config.orchestrator)) ?? catalog.models[0]!;
  const executors = config.executors.map((e, i) => {
    const entry = byKey.get(selectionRefKey(e)) ?? catalog.models[1]!;
    return {
      agentKey: e.agentKey ?? `exec_${i + 1}`,
      callsign: `AGENT-${i + 1}`,
      refKey: entry.refKey,
      providerId: entry.providerId,
      providerDisplayName: entry.providerDisplayName,
      accountId: entry.accountId,
      accountLabel: entry.accountLabel,
      modelId: entry.modelId,
      canonicalId: entry.canonicalId,
      displayLabel: entry.displayLabel,
      locality: entry.locality,
      role: e.role ?? entry.profile.defaultRole,
      executionMode: e.executionMode ?? entry.profile.defaultExecutionMode,
      reasoningEffort: null,
      profile: entry.profile,
      gpuGroupKey: entry.profile.isLocalWeight ? entry.modelId : null,
      canRunInParallelWithLead: true,
      verifierCandidates: [],
    };
  });
  return {
    version: 1,
    topologyId: "cross-family-triad",
    topologyName: "Cross-Family Triad",
    topologySummary: "Multi-family ensemble",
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
      reasoningEffort: null,
      profile: lead.profile,
    },
    executors,
    families: [...new Set([lead.profile.family, ...executors.map((x) => x.profile.family)])],
    distinctFamilyCount: new Set([lead.profile.family, ...executors.map((x) => x.profile.family)]).size,
    synergies: [
      {
        id: "syn-1",
        kind: "cross-family-verification",
        title: "Cross-Family Verification",
        summary: "Independent verification",
        agents: [lead.displayLabel, ...executors.map((e) => e.callsign)],
        directive: "Cross-check artifacts.",
      },
    ],
    warnings: [],
    gpuSchedule: {
      totalGpuVramMiB: 49_128,
      gpuCount: 2,
      cohostGroups: [],
      localBatchingActive: false,
      estimatedPeakLocalVramMiB: 0,
    },
    capabilities: {
      hasTools: true,
      hasVision: true,
      hasVisualGen: false,
      hasDomainSpecialists: true,
      hasCrossFamilyVerification: true,
      maxContextTokens: 1_000_000,
    },
    compiledSystemBriefing: "Compiled briefing",
  };
}

const SESSION: SessionSummary = {
  sessionId: "s-orch",
  cwd: "/work/app",
  title: "Orchestrator Thread",
  titleSource: "auto",
  turnCount: 0,
  modelId: "muse-wonder-1.0",
  origin: "ancilla",
  archived: false,
  createdAt: "2026-10-01T00:00:00.000Z",
  activityAt: "2026-10-01T00:00:00.000Z",
  settled: false,
  settledAt: null,
  unsettledAt: null,
  sandboxDisabled: false,
  accountId: null,
  live: null,
};

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

describe("orchestrator UI model helpers", () => {
  it("filters and groups catalog entries cleanly across cloud, local, specialists, and visual categories", () => {
    const catalog = makeCatalog();
    assert.equal(filterOrchestratorCatalog(catalog.models, { query: "", category: "all" }).length, 4);
    assert.equal(filterOrchestratorCatalog(catalog.models, { query: "", category: "cloud" }).length, 2);
    assert.equal(filterOrchestratorCatalog(catalog.models, { query: "", category: "local" }).length, 2);
    assert.equal(filterOrchestratorCatalog(catalog.models, { query: "", category: "visual" }).length, 1);
    assert.equal(filterOrchestratorCatalog(catalog.models, { query: "cellgemma", category: "all" }).length, 1);

    const groups = groupCatalogByAccount(catalog.models);
    assert.equal(groups.length, 3, "Muse Default, Codex Default, Workstation 2x RTX 4090");
    assert.equal(groups.find((g) => g.accountLabel.includes("4090"))?.models.length, 2);
  });

  it("resolves initial draft from smart presets when saved draft is empty", () => {
    const catalog = makeCatalog();
    const resolved = resolveInitialOrchestratorDraft(catalog, defaultOrchestratorDraft());
    assert.equal(resolved.orchestrator?.modelId, "muse-wonder-1.0");
    assert.equal(resolved.executors.length, 2);
    assert.equal(resolved.verificationPolicy, "strict");
  });

  it("reconciles orchestrator runs chronologically and tracks live vs ended status", () => {
    const catalog = makeCatalog();
    const cfg: OrchestratorConfigView = {
      orchestrator: catalog.presets[0]!.orchestrator,
      executors: catalog.presets[0]!.executors,
      strategy: "adaptive",
      verificationPolicy: "strict",
      workspaceAccess: "workspace-write",
      maxWaves: 4,
      maxParallel: 4,
      executorTimeoutMs: 360_000,
      orchestratorTimeoutMs: 180_000,
    };
    const bp = makeBlueprint(cfg, catalog);
    const run1: OrchestratorRunView = {
      runId: "r-1",
      sessionId: "s-orch",
      status: "running",
      phase: "executing",
      prompt: "First",
      wave: 1,
      maxWaves: 4,
      blueprint: bp,
      config: cfg,
      waves: [],
      blackboard: [],
      synergiesTriggered: [],
      synthesis: null,
      synthesisPath: null,
      failure: null,
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
      createdAt: "2026-10-01T00:01:00.000Z",
      startedAt: "2026-10-01T00:01:00.000Z",
      endedAt: null,
    };
    assert.equal(orchestratorLive(run1), true);
    assert.equal(orchestratorEnded(run1), false);

    const doneRun1: OrchestratorRunView = { ...run1, status: "completed", phase: "done", synthesis: "Done!", endedAt: "2026-10-01T00:02:00.000Z" };
    assert.equal(orchestratorLive(doneRun1), false);
    assert.equal(orchestratorEnded(doneRun1), true);

    const merged = reconcileOrchestratorRuns([run1], [doneRun1]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0]?.status, "completed");

    // Stale queued/initializing HTTP response must NEVER roll back a live running/planning SSE snapshot!
    const progressed: OrchestratorRunView = { ...run1, status: "running", phase: "planning", wave: 1 };
    const staleHttp: OrchestratorRunView = { ...run1, status: "queued", phase: "initializing", wave: 0 };
    const kept = reconcileOrchestratorRuns([progressed], [staleHttp]);
    assert.equal(kept[0]?.status, "running");
    assert.equal(kept[0]?.phase, "planning");
    assert.equal(kept[0]?.wave, 1);
  });
});

describe("AncillaController orchestrator mode lifecycle", () => {
  it("enforces mutual exclusivity with research mode, configures ensemble, launches run, reconciles SSE, and guards archive", async () => {
    const catalog = makeCatalog();
    const handlers = new Set<EventHandler>();
    const startedRuns: Array<{ sessionId: string; prompt: string; config: unknown }> = [];
    const stoppedRuns: Array<{ runId: string; writeSynthesis: boolean }> = [];
    const updatedSessions: Array<{ sessionId: string; patch: Record<string, unknown> }> = [];

    const fake = {
      subscribe(h: EventHandler) {
        handlers.add(h);
        return () => handlers.delete(h);
      },
      async listOrchestratorModels() {
        return catalog;
      },
      async compileOrchestratorBlueprint(payload: {
        orchestrator: OrchestratorConfigView["orchestrator"];
        executors: OrchestratorConfigView["executors"];
        strategy?: OrchestratorConfigView["strategy"];
        verificationPolicy?: OrchestratorConfigView["verificationPolicy"];
        workspaceAccess?: OrchestratorConfigView["workspaceAccess"];
        maxWaves?: number;
        maxParallel?: number;
      }) {
        const config: OrchestratorConfigView = {
          orchestrator: payload.orchestrator,
          executors: payload.executors,
          strategy: payload.strategy ?? "adaptive",
          verificationPolicy: payload.verificationPolicy ?? "auto",
          workspaceAccess: payload.workspaceAccess ?? "workspace-write",
          maxWaves: payload.maxWaves ?? 4,
          maxParallel: payload.maxParallel ?? 4,
          executorTimeoutMs: 360_000,
          orchestratorTimeoutMs: 180_000,
        };
        return { blueprint: makeBlueprint(config, catalog), config };
      },
      async startOrchestratorRun(
        sessionId: string,
        prompt: string,
        config: OrchestratorConfigView,
      ): Promise<OrchestratorRunView> {
        startedRuns.push({ sessionId, prompt, config });
        const bp = makeBlueprint(config, catalog);
        return {
          runId: "orch-live-1",
          sessionId,
          status: "running",
          phase: "planning",
          prompt,
          wave: 1,
          maxWaves: config.maxWaves ?? 4,
          blueprint: bp,
          config,
          waves: [],
          blackboard: [],
          synergiesTriggered: [],
          synthesis: null,
          synthesisPath: null,
          failure: null,
          usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
          createdAt: "2026-10-01T00:05:00.000Z",
          startedAt: "2026-10-01T00:05:00.000Z",
          endedAt: null,
        };
      },
      async stopOrchestratorRun(runId: string, writeSynthesis: boolean): Promise<OrchestratorRunView> {
        stoppedRuns.push({ runId, writeSynthesis });
        const cfg: OrchestratorConfigView = {
          orchestrator: catalog.presets[0]!.orchestrator,
          executors: catalog.presets[0]!.executors,
          strategy: "adaptive",
          verificationPolicy: "strict",
          workspaceAccess: "workspace-write",
          maxWaves: 4,
          maxParallel: 4,
          executorTimeoutMs: 360_000,
          orchestratorTimeoutMs: 180_000,
        };
        return {
          runId,
          sessionId: "s-orch",
          status: "cancelled",
          phase: "done",
          prompt: "Mission",
          wave: 1,
          maxWaves: 4,
          blueprint: makeBlueprint(cfg, catalog),
          config: cfg,
          waves: [],
          blackboard: [],
          synergiesTriggered: [],
          synthesis: null,
          synthesisPath: null,
          failure: "Stopped",
          usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
          createdAt: "2026-10-01T00:05:00.000Z",
          startedAt: "2026-10-01T00:05:00.000Z",
          endedAt: "2026-10-01T00:06:00.000Z",
        };
      },
      async updateSession(sessionId: string, patch: Record<string, unknown>) {
        updatedSessions.push({ sessionId, patch });
        return null;
      },
    };

    const client = new Proxy(fake, {
      get(target, prop, recv) {
        if (prop in target) return Reflect.get(target, prop, recv);
        return async () => ({});
      },
    }) as unknown as AncillaClient;

    const platform: Platform = {
      loadPrefs: () => null,
      savePrefs: () => {},
      readHash: () => "",
      writeHash: () => {},
      onHashChange: () => () => {},
      now: () => Date.now(),
      schedule: (fn, ms) => setTimeout(fn, ms),
      cancel: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      focused: () => true,
    };

    const ctrl = new AncillaController(client, platform);
    const thread: ThreadState = {
      load: "ready",
      error: null,
      readOnly: false,
      readOnlyReason: null,
      truncated: false,
      fold: emptyFold(),
      attachments: [],
      shellRuns: [],
      researchRuns: [],
      orchestratorRuns: [],
      stalled: false,
    };
    ctrl.store.set((s) => ({
      ...s,
      sessionsLoaded: true,
      route: { kind: "thread", sessionId: "s-orch" },
      sessions: { "s-orch": SESSION },
      threads: { "s-orch": thread },
    }));

    // Arm research mode first, then arm orchestrator mode -> research mode MUST disarm
    ctrl.setResearchMode(true);
    assert.equal(ctrl.store.get().researchMode, true);
    ctrl.setOrchestratorMode(true);
    assert.equal(ctrl.store.get().orchestratorMode, true);
    assert.equal(ctrl.store.get().researchMode, false);

    // Load catalog & verify auto-resolved draft + blueprint
    await ctrl.loadOrchestratorCatalog(true);
    assert.equal(ctrl.store.get().orchestratorDraft.orchestrator?.modelId, "muse-wonder-1.0");
    assert.equal(ctrl.store.get().orchestratorDraft.executors.length, 2);
    assert.ok(ctrl.store.get().orchestratorBlueprint);

    // Launch orchestrated run in thread
    const launched = await ctrl.orchestrate("Analyze cell clusters and write report", "s-orch");
    assert.equal(launched, true);
    assert.equal(startedRuns.length, 1);
    assert.equal(ctrl.store.get().threads["s-orch"]?.orchestratorRuns?.length, 1);
    assert.equal(ctrl.store.get().threads["s-orch"]?.orchestratorRuns?.[0]?.status, "running");

    // Attempting to archive thread while orchestrator run is live MUST be refused!
    await ctrl.archive("s-orch");
    assert.equal(updatedSessions.length, 0, "must not call server to archive thread during live orchestrator run");
    assert.ok(ctrl.store.get().sessions["s-orch"], "thread remains in sidebar");
    assert.match(ctrl.store.get().toasts.at(-1)?.detail ?? "", /orchestrated run/i);

    // Stop run via controller
    await ctrl.stopOrchestratorRun("orch-live-1", false);
    assert.deepEqual(stoppedRuns, [{ runId: "orch-live-1", writeSynthesis: false }]);

    // Simulate SSE completion event arriving
    const completedEvt: AncillaEvent = {
      type: "orchestrator-run",
      sessionId: "s-orch",
      run: {
        ...ctrl.store.get().threads["s-orch"]!.orchestratorRuns![0]!,
        status: "completed",
        phase: "done",
        synthesis: "## Complete!",
        endedAt: "2026-10-01T00:07:00.000Z",
      },
    };
    ctrl["onEvent"](completedEvt);
    assert.equal(ctrl.store.get().threads["s-orch"]?.orchestratorRuns?.[0]?.status, "completed");

    // Now archive succeeds cleanly!
    await ctrl.archive("s-orch");
    assert.equal(updatedSessions.length, 1);
    assert.equal(ctrl.store.get().sessions["s-orch"], undefined);
  });
});

describe("orchestrator React component rendering (SSR)", () => {
  it("renders OrchestratorBar with Lead, Executors, Synergy tags, and studio trigger", () => {
    const catalog = makeCatalog();
    const cfg: OrchestratorConfigView = {
      orchestrator: catalog.presets[0]!.orchestrator,
      executors: catalog.presets[0]!.executors,
      strategy: "adaptive",
      verificationPolicy: "strict",
      workspaceAccess: "workspace-write",
      maxWaves: 4,
      maxParallel: 4,
      executorTimeoutMs: 360_000,
      orchestratorTimeoutMs: 180_000,
    };
    const bp = makeBlueprint(cfg, catalog);
    const store = new Store<AppState>({
      ...initialState(defaultPrefs("2026-10-01T00:00:00.000Z")),
      connection: "open",
      orchestratorMode: true,
      orchestratorCatalog: catalog,
      orchestratorDraft: {
        orchestrator: cfg.orchestrator,
        executors: cfg.executors,
        strategy: cfg.strategy,
        verificationPolicy: cfg.verificationPolicy,
        workspaceAccess: cfg.workspaceAccess,
        maxWaves: cfg.maxWaves,
        maxParallel: cfg.maxParallel,
      },
      orchestratorBlueprint: bp,
    });
    const controller = { store } as unknown as AncillaController;
    const html = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller,
        children: createElement(TooltipProvider, { children: createElement(OrchestratorBar) }),
      }),
    );
    assert.match(html, /data-orchestrator-bar="true"/);
    assert.match(html, /Wonder 1\.0/);
    assert.match(html, /GPT-6\.2 Astra/);
    assert.match(html, /CellGemma/);
    assert.match(html, /Cross-Family Triad/);
    assert.match(html, /1 synergy/);
    assert.match(html, /Configure Ensemble/);
  });

  it("renders OrchestratorRunRow inside Transcript for both live and completed runs with Blackboard & synthesis", () => {
    const catalog = makeCatalog();
    const cfg: OrchestratorConfigView = {
      orchestrator: catalog.presets[0]!.orchestrator,
      executors: catalog.presets[0]!.executors,
      strategy: "adaptive",
      verificationPolicy: "strict",
      workspaceAccess: "workspace-write",
      maxWaves: 3,
      maxParallel: 4,
      executorTimeoutMs: 360_000,
      orchestratorTimeoutMs: 180_000,
    };
    const bp = makeBlueprint(cfg, catalog);

    const completedRun: OrchestratorRunView = {
      runId: "orch-ssr-1",
      sessionId: "s-orch",
      status: "completed",
      phase: "done",
      prompt: "Classify CD8+ T cell signatures",
      wave: 2,
      maxWaves: 3,
      blueprint: bp,
      config: cfg,
      waves: [
        {
          wave: 1,
          kind: "dispatch",
          goal: "Extract marker table",
          orchestratorThought: "Use Astra first, then CellGemma",
          startedAt: "2026-10-01T00:01:00.000Z",
          endedAt: "2026-10-01T00:01:20.000Z",
          dispatches: [
            {
              dispatchId: "w1-d1",
              wave: 1,
              agentKey: "exec_1",
              callsign: "AGENT-1",
              modelId: "gpt-6.2-astra",
              displayLabel: "GPT-6.2 Astra",
              providerId: "codex",
              accountId: null,
              role: "Code Builder",
              mode: "workspace-write",
              taskTitle: "Extract gene markers",
              instructions: "Parse CSV",
              dependsOnArtifacts: [],
              verifyArtifactId: null,
              expectedOutput: null,
              status: "completed",
              activity: "Completed",
              preview: "CD3D, CD8A",
              toolCalls: 2,
              startedAt: "2026-10-01T00:01:00.000Z",
              endedAt: "2026-10-01T00:01:20.000Z",
              durationMs: 20_000,
              usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, totalTokens: 150 },
              artifactId: "A1",
              error: null,
            },
          ],
        },
      ],
      blackboard: [
        {
          artifactId: "A1",
          wave: 1,
          dispatchId: "w1-d1",
          agentKey: "exec_1",
          callsign: "AGENT-1",
          modelId: "gpt-6.2-astra",
          displayLabel: "GPT-6.2 Astra",
          providerId: "codex",
          role: "Code Builder",
          mode: "workspace-write",
          taskTitle: "Extract gene markers",
          summary: "Extracted CD3D, CD8A, NKG7",
          content: "### Key Findings\n- CD3D, CD8A, NKG7",
          keyFindings: ["CD3D, CD8A, NKG7"],
          filesModified: ["analysis.py"],
          mediaMarkdown: [],
          uncertainties: [],
          confidence: "high",
          verdict: "verified",
          verifiedArtifactId: null,
          createdAt: "2026-10-01T00:01:20.000Z",
        },
      ],
      synergiesTriggered: ["Cross-Family Verification"],
      synthesis: "## Emergent Ensemble Result\n\nConfirmed **CD8+ cytotoxic T cells** with independent cross-family verification.",
      synthesisPath: ".ancilla/orchestrator/orch-ssr-1/synthesis.md",
      failure: null,
      usage: { inputTokens: 200, outputTokens: 120, cachedInputTokens: 0, totalTokens: 320 },
      createdAt: "2026-10-01T00:01:00.000Z",
      startedAt: "2026-10-01T00:01:00.000Z",
      endedAt: "2026-10-01T00:02:00.000Z",
    };

    const thread: ThreadState = {
      load: "ready",
      error: null,
      readOnly: false,
      readOnlyReason: null,
      truncated: false,
      fold: emptyFold(),
      attachments: [],
      shellRuns: [],
      researchRuns: [],
      orchestratorRuns: [completedRun],
      stalled: false,
    };
    const store = new Store<AppState>({
      ...initialState(defaultPrefs("2026-10-01T00:00:00.000Z")),
      connection: "open",
      sessions: { "s-orch": SESSION },
      threads: { "s-orch": thread },
    });
    const controller = { store } as unknown as AncillaController;

    const transcriptHtml = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller,
        children: createElement(TooltipProvider, { children: createElement(Transcript, { sessionId: "s-orch", thread }) }),
      }),
    );
    assert.doesNotMatch(transcriptHtml, /A clean slate/, "thread with orchestrator run must not look empty");
    assert.match(transcriptHtml, /data-orchestrator-status="completed"/);
    assert.match(transcriptHtml, /Classify CD8\+ T cell signatures/);
    assert.match(transcriptHtml, /CD8\+ cytotoxic T cells/);
    assert.match(transcriptHtml, /Extract gene markers/);

    const liveRun: OrchestratorRunView = {
      ...completedRun,
      runId: "orch-ssr-live",
      status: "running",
      phase: "executing",
      synthesis: null,
      endedAt: null,
    };
    const liveHtml = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller,
        children: createElement(TooltipProvider, {
          children: createElement(OrchestratorRunRow, { run: liveRun, sessionId: "s-orch", latest: true }),
        }),
      }),
    );
    assert.match(liveHtml, /data-live="true"/);
    assert.match(liveHtml, /data-orchestrator-status="running"/);

    const uncertainRun: OrchestratorRunView = {
      ...completedRun,
      runId: "orch-ssr-uncertain",
      blackboard: [
        {
          ...completedRun.blackboard[0]!,
          confidence: "low",
          certainty: {
            tokenCount: 24,
            meanLogprob: -1.65,
            perplexity: 5.21,
            meanEntropyNats: 1.62,
            meanMargin: 0.18,
            lowConfidenceTokens: 12,
            lowConfidenceRatio: 0.5,
            shouldVerify: true,
            reasons: ["mean entropy 1.62 nats >= 1.35"],
          },
        },
      ],
      synergiesTriggered: ["Certainty-Gated Cross-Model Audit"],
    };
    const uncertainHtml = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller,
        children: createElement(TooltipProvider, {
          children: createElement(OrchestratorRunRow, { run: uncertainRun, sessionId: "s-orch", latest: true }),
        }),
      }),
    );
    assert.match(uncertainHtml, /whitespace-nowrap[^>]*>Low certainty</);
    assert.match(uncertainHtml, /Certainty-Gated Cross-Model Audit/);
    assert.doesNotMatch(transcriptHtml, /Low certainty/, "confident artifacts must not display Low certainty badge");

    // Convergence telemetry strip + Refine/Debate wave badges + phantom-wave clamping
    const convergedRun: OrchestratorRunView = {
      ...completedRun,
      runId: "orch-ssr-converged",
      wave: 3,
      maxWaves: 6,
      waves: [
        ...completedRun.waves,
        {
          ...completedRun.waves[0]!,
          wave: 2,
          kind: "debate",
          goal: "Dialectical conflict resolution",
          dispatches: [
            {
              ...completedRun.waves[0]!.dispatches[0]!,
              dispatchId: "d2",
              wave: 2,
              perspective: "Dialectical Falsifier",
              retried: true,
            },
          ],
        },
      ],
      convergence: {
        score: 91,
        verificationCoverage: 1,
        agreementScore: 1,
        diversityScore: 0.85,
        certaintyScore: 0.9,
        marginalGain: 0.18,
        missionCoverage: 1,
        unresolvedContradictions: 0,
        openUncertainties: 0,
        status: "converged",
        recommendation: "ready-to-synthesize",
        rationale: "High epistemic convergence with zero unresolved contradictions.",
      },
      missionChecklist: [{ id: "M1", label: "Verify markers", status: "verified" }],
    };
    const convergedHtml = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller,
        children: createElement(TooltipProvider, {
          children: createElement(OrchestratorRunRow, { run: convergedRun, sessionId: "s-orch", latest: true }),
        }),
      }),
    );
    assert.match(convergedHtml, /Convergence 91% · converged/);
    assert.match(convergedHtml, /Wave 2 · Debate/);
    assert.match(convergedHtml, /Dialectical Falsifier/);
    assert.match(convergedHtml, /Serial recovery/);
    assert.match(convergedHtml, /Checklist 1\/1/);
    // Finished run with wave: 3 but waves.length: 2 clamps display to W2/6 instead of phantom W3/6
    assert.match(convergedHtml, /W2\/6/);

    // Repair-Aware Resilience telemetry strip + Repair / Restart / Hedge wave badges
    const resilientRun: OrchestratorRunView = {
      ...completedRun,
      runId: "orch-ssr-resilient",
      config: {
        ...completedRun.config,
        strategy: "repair-aware",
        executionRegime: "auto",
        recoveryPolicy: "adaptive",
        hedgePolicy: "adaptive-voi",
      },
      waves: [
        ...completedRun.waves,
        {
          ...completedRun.waves[0]!,
          wave: 2,
          kind: "repair",
          goal: "Selective local repair of A1",
        },
        {
          ...completedRun.waves[0]!,
          wave: 3,
          kind: "hedge",
          goal: "Anticipatory backup evidence",
        },
      ],
      resilience: {
        stateEpoch: 3,
        activeRegime: "coordinated-team",
        regimeRationale: "Complementary evidence team active.",
        effectiveWorkspaceAccess: "read-only",
        premises: [],
        changeEvents: [
          {
            eventId: "ev-1",
            kind: "evidence",
            premiseId: "ev:api-spec",
            action: "invalidate",
            summary: "Primary spec invalidated",
            timestamp: "2026-12-10T00:00:02.000Z",
          },
        ],
        recoveryDecisions: [],
        costBreakdown: {
          primaryTokens: 2000,
          preparationTokens: 650,
          canaryTokens: 140,
          repairTokens: 850,
          verificationTokens: 0,
          coordinationTokens: 1000,
          restartTokens: 0,
          wastedStaleTokens: 350,
          totalTokens: 4990,
          abortedStaleCalls: 1,
          duplicateCallsBlocked: 2,
          staleCommitsBlocked: 1,
          lateCommitsAdmitted: 1,
          survivedViaAltCount: 1,
          earlyCutoffCount: 2,
          implicitDepsCaught: 1,
        },
        validUnderLatestState: true,
        staleIssues: [],
        hedgeDriftSuspended: false,
      },
    };
    const resilientHtml = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller,
        children: createElement(TooltipProvider, {
          children: createElement(OrchestratorRunRow, { run: resilientRun, sessionId: "s-orch", latest: true }),
        }),
      }),
    );
    assert.match(resilientHtml, /Epoch E3/);
    assert.match(resilientHtml, /Valid Latest State/);
    assert.match(resilientHtml, /Alt-Survived 1/);
    assert.match(resilientHtml, /Early-Cutoff 2/);
    assert.match(resilientHtml, /Stale Blocked 2/);
    assert.match(resilientHtml, /Dup Blocked 2/);
    assert.match(resilientHtml, /Wave 2 · Repair/);
    assert.match(resilientHtml, /Wave 3 · Hedge/);
  });

  it("persists repair-aware draft strategy, prevents stateEpoch regression in reconcileOrchestratorRuns, and wires controller.injectOrchestratorChange", async () => {
    // 1. Persisted draft must preserve strategy="repair-aware" across page reloads!
    const storage = new Map<string, string>();
    const prevWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
      },
    };
    try {
      const draft = { ...defaultOrchestratorDraft(), strategy: "repair-aware" as const };
      savePersistedOrchestratorDraft(draft);
      assert.ok(storage.has(ORCHESTRATOR_DRAFT_STORAGE_KEY));
      const reloaded = loadPersistedOrchestratorDraft();
      assert.equal(reloaded.strategy, "repair-aware");
    } finally {
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWindow;
    }

    // 2. reconcileOrchestratorRuns must refuse delayed lower-stateEpoch snapshots and accept higher-stateEpoch recovery snapshots!
    const catalog = makeCatalog();
    const cfg: OrchestratorConfigView = {
      orchestrator: catalog.presets[0]!.orchestrator,
      executors: catalog.presets[0]!.executors,
      strategy: "repair-aware",
      verificationPolicy: "off",
      workspaceAccess: "workspace-write",
      maxWaves: 6,
      maxParallel: 4,
      executorTimeoutMs: 360_000,
      orchestratorTimeoutMs: 180_000,
    };
    const bp = makeBlueprint(cfg, catalog);
    const makeLiveRun = (epoch: number, phase: OrchestratorRunView["phase"]): OrchestratorRunView => ({
      runId: "orch-epoch-1",
      sessionId: "s-orch",
      status: "running",
      phase,
      prompt: "Epoch test",
      wave: 2,
      maxWaves: 6,
      blueprint: bp,
      config: cfg,
      waves: [],
      blackboard: [],
      synergiesTriggered: [],
      resilience: {
        stateEpoch: epoch,
        activeRegime: "coordinated-team",
        regimeRationale: "Team",
        effectiveWorkspaceAccess: epoch >= 2 ? "read-only" : "workspace-write",
        premises: [],
        changeEvents: [],
        recoveryDecisions: [],
        costBreakdown: {
          primaryTokens: 0,
          preparationTokens: 0,
          canaryTokens: 0,
          repairTokens: 0,
          verificationTokens: 0,
          coordinationTokens: 0,
          restartTokens: 0,
          wastedStaleTokens: 0,
          totalTokens: 0,
          abortedStaleCalls: 0,
          duplicateCallsBlocked: 0,
          staleCommitsBlocked: 0,
          lateCommitsAdmitted: 0,
          survivedViaAltCount: 0,
          earlyCutoffCount: 0,
          implicitDepsCaught: 0,
        },
        validUnderLatestState: true,
        staleIssues: [],
        hedgeDriftSuspended: false,
      },
      synthesis: null,
      synthesisPath: null,
      failure: null,
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
      createdAt: "2026-10-01T00:05:00.000Z",
      startedAt: "2026-10-01T00:05:00.000Z",
      endedAt: null,
    });

    const atEpoch2 = makeLiveRun(2, "repairing");
    const staleEpoch1 = makeLiveRun(1, "synthesizing");
    const kept = reconcileOrchestratorRuns([atEpoch2], [staleEpoch1]);
    assert.equal(kept[0]?.resilience?.stateEpoch, 2, "Stale lower-epoch snapshot must not overwrite newer epoch");

    const epoch3Reopen = makeLiveRun(3, "planning");
    const advanced = reconcileOrchestratorRuns([makeLiveRun(2, "synthesizing")], [epoch3Reopen]);
    assert.equal(advanced[0]?.resilience?.stateEpoch, 3, "Higher-epoch recovery snapshot must supersede mid-synthesis snapshot");
    assert.equal(advanced[0]?.phase, "planning");

    // 3. AncillaController.injectOrchestratorChange calls client and reconciles run state!
    const injectedCalls: Array<{ runId: string; change: unknown }> = [];
    const client = new Proxy(
      {
        subscribe: () => () => {},
        async injectOrchestratorChange(runId: string, change: unknown) {
          injectedCalls.push({ runId, change });
          return { accepted: true, run: makeLiveRun(2, "repairing") };
        },
      },
      {
        get(target, prop, recv) {
          if (prop in target) return Reflect.get(target, prop, recv);
          return async () => ({});
        },
      },
    ) as unknown as AncillaClient;
    const platform: Platform = {
      loadPrefs: () => null,
      savePrefs: () => {},
      readHash: () => "",
      writeHash: () => {},
      onHashChange: () => () => {},
      now: () => Date.now(),
      schedule: (fn, ms) => setTimeout(fn, ms),
      cancel: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      focused: () => true,
    };
    const ctrl = new AncillaController(client, platform);
    ctrl.store.set((s) => ({
      ...s,
      sessionsLoaded: true,
      route: { kind: "thread", sessionId: "s-orch" },
      sessions: { "s-orch": SESSION },
      threads: {
        "s-orch": {
          load: "ready",
          error: null,
          readOnly: false,
          readOnlyReason: null,
          truncated: false,
          fold: emptyFold(),
          attachments: [],
          shellRuns: [],
          researchRuns: [],
          orchestratorRuns: [makeLiveRun(1, "executing")],
          stalled: false,
        },
      },
    }));
    const accepted = await ctrl.injectOrchestratorChange("orch-epoch-1", {
      kind: "permission",
      action: "revoke",
      premiseId: "perm:workspace",
      summary: "Freeze writes",
      newWorkspaceAccess: "read-only",
    });
    assert.equal(accepted, true);
    assert.equal(injectedCalls.length, 1);
    assert.equal(ctrl.store.get().threads["s-orch"]?.orchestratorRuns?.[0]?.resilience?.stateEpoch, 2);
    assert.equal(ctrl.store.get().threads["s-orch"]?.orchestratorRuns?.[0]?.resilience?.effectiveWorkspaceAccess, "read-only");
  });

  it("renders repair-aware Studio strategy overrides, forwards them through controller, and renders RunRow recoveryDecisions inspector + quick live change composer", async () => {
    const catalog = makeCatalog();

    // 1. OrchestratorStrategyControls hides overrides under "adaptive" and shows them with sane defaults under "repair-aware"
    const adaptiveDraft = { ...defaultOrchestratorDraft(), strategy: "adaptive" as const };
    const adaptiveHtml = renderToStaticMarkup(
      createElement(OrchestratorStrategyControls, {
        draft: adaptiveDraft,
        hasWorkspace: true,
        onUpdate: () => {},
      }),
    );
    assert.match(adaptiveHtml, /Repair-Aware Adaptive/);
    assert.doesNotMatch(adaptiveHtml, /data-repair-aware-controls="true"/, "Non-repair-aware strategies must stay uncluttered");

    const repairDraft = {
      ...defaultOrchestratorDraft(),
      strategy: "repair-aware" as const,
      executionRegime: "peer-handoff" as const,
      recoveryPolicy: "local-repair" as const,
      hedgePolicy: "proactive-canary" as const,
    };
    const repairHtml = renderToStaticMarkup(
      createElement(OrchestratorStrategyControls, {
        draft: repairDraft,
        hasWorkspace: true,
        onUpdate: () => {},
      }),
    );
    assert.match(repairHtml, /data-repair-aware-controls="true"/);
    assert.match(repairHtml, /Execution Regime/);
    assert.match(repairHtml, /Recovery Policy/);
    assert.match(repairHtml, /Anticipatory Preparation/);
    assert.match(repairHtml, /aria-pressed="true"[^>]*>Peer Handoff</);
    assert.match(repairHtml, /aria-pressed="true"[^>]*>Local Repair</);
    assert.match(repairHtml, /aria-pressed="true"[^>]*>Canary Probe</);

    // 2. Persisted draft round-trips optional regime/recovery/hedge overrides and ignores invalid values
    const storage = new Map<string, string>();
    const prevWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
      },
    };
    try {
      savePersistedOrchestratorDraft(repairDraft);
      const reloaded = loadPersistedOrchestratorDraft();
      assert.equal(reloaded.strategy, "repair-aware");
      assert.equal(reloaded.executionRegime, "peer-handoff");
      assert.equal(reloaded.recoveryPolicy, "local-repair");
      assert.equal(reloaded.hedgePolicy, "proactive-canary");

      storage.set(
        ORCHESTRATOR_DRAFT_STORAGE_KEY,
        JSON.stringify({
          ...repairDraft,
          executionRegime: "bogus",
          recoveryPolicy: "invalid",
          hedgePolicy: 123,
        }),
      );
      const cleaned = loadPersistedOrchestratorDraft();
      assert.equal(cleaned.executionRegime, undefined);
      assert.equal(cleaned.recoveryPolicy, undefined);
      assert.equal(cleaned.hedgePolicy, undefined);
    } finally {
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWindow;
    }

    // 3. Controller forwards repair-aware overrides to compileOrchestratorBlueprint & startOrchestratorRun (and omits them for adaptive)
    const blueprintPayloads: Array<Record<string, unknown>> = [];
    const startedConfigs: Array<Record<string, unknown>> = [];
    const fakeClient = new Proxy(
      {
        subscribe: () => () => {},
        async listOrchestratorModels() {
          return catalog;
        },
        async compileOrchestratorBlueprint(payload: Record<string, unknown>) {
          blueprintPayloads.push(payload);
          const cfg: OrchestratorConfigView = {
            orchestrator: payload.orchestrator as OrchestratorConfigView["orchestrator"],
            executors: payload.executors as OrchestratorConfigView["executors"],
            strategy: (payload.strategy as OrchestratorConfigView["strategy"]) ?? "adaptive",
            verificationPolicy: (payload.verificationPolicy as OrchestratorConfigView["verificationPolicy"]) ?? "auto",
            workspaceAccess: (payload.workspaceAccess as OrchestratorConfigView["workspaceAccess"]) ?? "workspace-write",
            maxWaves: Number(payload.maxWaves ?? 4),
            maxParallel: Number(payload.maxParallel ?? 4),
            executorTimeoutMs: 360_000,
            orchestratorTimeoutMs: 180_000,
            ...(payload.executionRegime ? { executionRegime: payload.executionRegime as OrchestratorConfigView["executionRegime"] } : {}),
            ...(payload.recoveryPolicy ? { recoveryPolicy: payload.recoveryPolicy as OrchestratorConfigView["recoveryPolicy"] } : {}),
            ...(payload.hedgePolicy ? { hedgePolicy: payload.hedgePolicy as OrchestratorConfigView["hedgePolicy"] } : {}),
          };
          return { blueprint: makeBlueprint(cfg, catalog), config: cfg };
        },
        async startOrchestratorRun(sessionId: string, prompt: string, config: Record<string, unknown>) {
          startedConfigs.push(config);
          const cfg = config as unknown as OrchestratorConfigView;
          return {
            runId: `run-${startedConfigs.length}`,
            sessionId,
            status: "completed",
            phase: "done",
            prompt,
            wave: 1,
            maxWaves: cfg.maxWaves ?? 4,
            blueprint: makeBlueprint(cfg, catalog),
            config: cfg,
            waves: [],
            blackboard: [],
            synergiesTriggered: [],
            synthesis: "Done",
            synthesisPath: null,
            failure: null,
            usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
            createdAt: "2026-10-01T00:05:00.000Z",
            startedAt: "2026-10-01T00:05:00.000Z",
            endedAt: "2026-10-01T00:05:05.000Z",
          } as OrchestratorRunView;
        },
      },
      {
        get(target, prop, recv) {
          if (prop in target) return Reflect.get(target, prop, recv);
          return async () => ({});
        },
      },
    ) as unknown as AncillaClient;

    const platform: Platform = {
      loadPrefs: () => null,
      savePrefs: () => {},
      readHash: () => "",
      writeHash: () => {},
      onHashChange: () => () => {},
      now: () => Date.now(),
      schedule: (fn, ms) => setTimeout(fn, ms),
      cancel: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      focused: () => true,
    };
    const ctrl = new AncillaController(fakeClient, platform);
    ctrl.store.set((s) => ({
      ...s,
      sessionsLoaded: true,
      route: { kind: "thread", sessionId: "s-orch" },
      sessions: { "s-orch": SESSION },
      threads: {
        "s-orch": {
          load: "ready",
          error: null,
          readOnly: false,
          readOnlyReason: null,
          truncated: false,
          fold: emptyFold(),
          attachments: [],
          shellRuns: [],
          researchRuns: [],
          orchestratorRuns: [],
          stalled: false,
        },
      },
    }));
    await ctrl.loadOrchestratorCatalog(true);

    // Choose repair-aware without explicit overrides -> sane defaults ("auto", "adaptive", "adaptive-voi")
    ctrl.updateOrchestratorOptions({ strategy: "repair-aware" });
    await ctrl.startOrchestratorRun("s-orch", "Default repair-aware run");
    assert.equal(startedConfigs[0]?.["strategy"], "repair-aware");
    assert.equal(startedConfigs[0]?.["executionRegime"], "auto");
    assert.equal(startedConfigs[0]?.["recoveryPolicy"], "adaptive");
    assert.equal(startedConfigs[0]?.["hedgePolicy"], "adaptive-voi");

    // Apply explicit overrides
    ctrl.updateOrchestratorOptions({
      executionRegime: "direct-single",
      recoveryPolicy: "restart",
      hedgePolicy: "off",
    });
    await ctrl.startOrchestratorRun("s-orch", "Overridden repair-aware run");
    assert.equal(startedConfigs[1]?.["executionRegime"], "direct-single");
    assert.equal(startedConfigs[1]?.["recoveryPolicy"], "restart");
    assert.equal(startedConfigs[1]?.["hedgePolicy"], "off");
    assert.equal(blueprintPayloads.at(-1)?.["executionRegime"], "direct-single");

    // Switching back to adaptive must NOT leak repair-aware overrides
    ctrl.updateOrchestratorOptions({ strategy: "adaptive" });
    await ctrl.startOrchestratorRun("s-orch", "Back to adaptive");
    assert.equal(startedConfigs[2]?.["strategy"], "adaptive");
    assert.equal(startedConfigs[2]?.["executionRegime"], undefined);
    assert.equal(startedConfigs[2]?.["recoveryPolicy"], undefined);
    assert.equal(startedConfigs[2]?.["hedgePolicy"], undefined);

    // 4. OrchestratorRunRow renders collapsed recoveryDecisions drawer, stale issues, drift-paused, and dispatch badges
    const cfg: OrchestratorConfigView = {
      orchestrator: catalog.presets[0]!.orchestrator,
      executors: catalog.presets[0]!.executors,
      strategy: "repair-aware",
      executionRegime: "auto",
      recoveryPolicy: "adaptive",
      hedgePolicy: "adaptive-voi",
      verificationPolicy: "off",
      workspaceAccess: "workspace-write",
      maxWaves: 6,
      maxParallel: 4,
      executorTimeoutMs: 360_000,
      orchestratorTimeoutMs: 180_000,
    };
    const bp = makeBlueprint(cfg, catalog);
    const runWithDecisions: OrchestratorRunView = {
      runId: "orch-decisions-1",
      sessionId: "s-orch",
      status: "completed",
      phase: "done",
      prompt: "Inspect recovery log",
      wave: 2,
      maxWaves: 6,
      blueprint: bp,
      config: cfg,
      waves: [
        {
          wave: 1,
          kind: "dispatch",
          goal: "Primary work",
          orchestratorThought: "Dispatch work",
          startedAt: "2026-10-01T00:01:00.000Z",
          endedAt: "2026-10-01T00:01:10.000Z",
          dispatches: [
            {
              dispatchId: "w1-d1",
              wave: 1,
              agentKey: "exec_1",
              callsign: "AGENT-1",
              modelId: "gpt-6.2-astra",
              displayLabel: "GPT-6.2 Astra",
              providerId: "codex",
              accountId: null,
              role: "Implementer",
              mode: "read-only",
              taskTitle: "Inspect primary spec",
              instructions: "Inspect",
              dependsOnArtifacts: [],
              verifyArtifactId: null,
              expectedOutput: null,
              lateAdmitted: true,
              status: "completed",
              activity: "Completed",
              preview: "Done",
              toolCalls: 1,
              startedAt: "2026-10-01T00:01:00.000Z",
              endedAt: "2026-10-01T00:01:10.000Z",
              durationMs: 10_000,
              usage: null,
              artifactId: "A1",
              error: null,
            },
          ],
        },
      ],
      blackboard: [
        {
          artifactId: "A1",
          wave: 1,
          dispatchId: "w1-d1",
          agentKey: "exec_1",
          callsign: "AGENT-1",
          modelId: "gpt-6.2-astra",
          displayLabel: "GPT-6.2 Astra",
          providerId: "codex",
          role: "Implementer",
          mode: "read-only",
          taskTitle: "Inspect primary spec",
          summary: "Survived via backup",
          content: "Survived via backup",
          keyFindings: ["Backup held"],
          filesModified: [],
          mediaMarkdown: [],
          uncertainties: [],
          confidence: "high",
          verdict: null,
          verifiedArtifactId: null,
          validityState: "survived-via-alt",
          createdAt: "2026-10-01T00:01:10.000Z",
        },
      ],
      synergiesTriggered: [],
      resilience: {
        stateEpoch: 2,
        activeRegime: "coordinated-team",
        regimeRationale: "Team active",
        effectiveWorkspaceAccess: "read-only",
        premises: [
          {
            id: "ev:api-spec",
            kind: "evidence",
            label: "API spec",
            version: 2,
            epoch: 2,
            status: "invalidated",
            correlationGroup: "domain:api",
          },
        ],
        changeEvents: [
          {
            eventId: "chg-1",
            kind: "evidence",
            premiseId: "ev:api-spec",
            action: "invalidate",
            summary: "Primary spec invalidated",
            timestamp: "2026-10-01T00:01:05.000Z",
          },
        ],
        recoveryDecisions: [
          {
            epoch: 2,
            action: "survive-alt",
            blastRadius: 0.25,
            affectedArtifactIds: ["A1"],
            preservedArtifactIds: ["A1"],
            rationale: "Artifact A1 survived via uncorrelated backup justification.",
            timestamp: "2026-10-01T00:01:06.000Z",
          },
          {
            epoch: 2,
            action: "hedge-skip-drift",
            blastRadius: 0,
            affectedArtifactIds: [],
            preservedArtifactIds: [],
            rationale: "Drift circuit-breaker paused speculative hedges after shift.",
            timestamp: "2026-10-01T00:01:07.000Z",
          },
        ],
        costBreakdown: {
          primaryTokens: 1000,
          preparationTokens: 300,
          canaryTokens: 0,
          repairTokens: 0,
          verificationTokens: 0,
          coordinationTokens: 500,
          restartTokens: 0,
          wastedStaleTokens: 0,
          totalTokens: 1800,
          abortedStaleCalls: 0,
          duplicateCallsBlocked: 0,
          staleCommitsBlocked: 0,
          lateCommitsAdmitted: 1,
          survivedViaAltCount: 1,
          earlyCutoffCount: 0,
          implicitDepsCaught: 0,
        },
        validUnderLatestState: true,
        staleIssues: [],
        hedgeDriftSuspended: true,
      },
      synthesis: "Done cleanly.",
      synthesisPath: null,
      failure: null,
      usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, totalTokens: 150 },
      createdAt: "2026-10-01T00:01:00.000Z",
      startedAt: "2026-10-01T00:01:00.000Z",
      endedAt: "2026-10-01T00:01:20.000Z",
    };

    const rowStore = new Store<AppState>({
      ...initialState(defaultPrefs("2026-10-01T00:00:00.000Z")),
      connection: "open",
      sessions: { "s-orch": SESSION },
    });
    const rowHtml = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller: { store: rowStore } as unknown as AncillaController,
        children: createElement(TooltipProvider, {
          children: createElement(OrchestratorRunRow, { run: runWithDecisions, sessionId: "s-orch", latest: true }),
        }),
      }),
    );
    assert.match(rowHtml, /Drift-Paused/);
    assert.match(rowHtml, /data-recovery-decisions="true"/);
    assert.match(rowHtml, /Recovery decisions \(2\)/);
    assert.match(rowHtml, /survive-alt/);
    assert.match(rowHtml, /blast 25%/);
    assert.match(rowHtml, /Artifact A1 survived via uncorrelated backup justification/);
    assert.match(rowHtml, /hedge-skip-drift/);
    assert.match(rowHtml, /Late admitted/);
    assert.match(rowHtml, /Alt-survived/);
    assert.match(rowHtml, /State Change Events \(1\)/);
    assert.match(rowHtml, /Primary spec invalidated/);

    // 5. OrchestratorLiveChangeComposer renders quick change injection controls cleanly and prioritizes custom premises over system defaults
    const composerHtml = renderToStaticMarkup(
      createElement(OrchestratorLiveChangeComposer, {
        premises: [
          {
            id: "req:mission",
            kind: "requirement",
            label: "Mission",
            version: 1,
            epoch: 1,
            status: "valid",
            correlationGroup: "req:root",
          },
          {
            id: "perm:workspace",
            kind: "permission",
            label: "Workspace",
            version: 1,
            epoch: 1,
            status: "valid",
            correlationGroup: "perm:workspace",
          },
          ...runWithDecisions.resilience!.premises,
          {
            id: "ev:custom-live",
            kind: "evidence",
            label: "Live telemetry",
            version: 1,
            epoch: 1,
            status: "valid",
            correlationGroup: "domain:telemetry",
          },
        ],
        currentAccess: "workspace-write",
        onSubmit: () => {},
        onCancel: () => {},
      }),
    );
    assert.match(composerHtml, /data-live-change-composer="true"/);
    assert.match(composerHtml, /Inject Live State Change/);
    assert.match(composerHtml, /ev:api-spec/);
    assert.match(composerHtml, /ev:custom-live/);
    assert.ok(
      composerHtml.indexOf("ev:custom-live") < composerHtml.indexOf("req:mission"),
      "Custom active premises must appear before system req:mission / perm:workspace quick-pills",
    );
    assert.match(composerHtml, /Apply change/);

    // 6. CALM-V OrchestratorRunRow renders txnMode, E_strict Harbor summary, budgetLedger, and Resume control + controller.resumeOrchestratorRun
    const interruptedCalmRun: OrchestratorRunView = {
      ...runWithDecisions,
      runId: "orch-calmv-interrupted",
      status: "interrupted",
      phase: "done",
      txnMode: "git-worktree",
      harborSummary: {
        id: "hrb-ui-1",
        stage: "E_strict",
        status: "passed",
        isolationTier: "tier-a",
        exitCode: 0,
        executedTests: 14,
        passedTests: 14,
        baselineTests: 14,
        tamperedPaths: [],
        hostEscapeDetected: false,
        durationMs: 320,
        command: ["npm", "test"],
        digest: "sha256-ui-1",
      },
      budgetLedger: {
        maxTotalTokens: 100_000,
        maxCostUsd: 1.5,
        totalTokens: 12_500,
        inputTokens: 10_000,
        outputTokens: 2_500,
        cachedInputTokens: 0,
        estimatedCostUsd: 0.125,
        exceeded: false,
        exceededReason: null,
      },
    };
    const calmRowHtml = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller: { store: rowStore } as unknown as AncillaController,
        children: createElement(TooltipProvider, {
          children: createElement(OrchestratorRunRow, { run: interruptedCalmRun, sessionId: "s-orch", latest: true }),
        }),
      }),
    );
    assert.match(calmRowHtml, />In copies</, "OrchestratorRunRow must say where the agents work");
    assert.match(calmRowHtml, /E_strict.*14\/14/, "OrchestratorRunRow must render E_strict Harbor pass badge with counts");
    assert.match(calmRowHtml, /\$0\.125\/\$1\.50/, "OrchestratorRunRow must render USD budget ledger badge");
    assert.match(calmRowHtml, /Resume/, "OrchestratorRunRow must render Resume button for interrupted runs");

    const resumedIds: string[] = [];
    const resumeClient = new Proxy(
      {
        subscribe: () => () => {},
        async resumeOrchestratorRun(runId: string) {
          resumedIds.push(runId);
          return { ...interruptedCalmRun, runId, status: "running", phase: "initializing" } as OrchestratorRunView;
        },
      },
      {
        get(target, prop, recv) {
          if (prop in target) return Reflect.get(target, prop, recv);
          return async () => ({});
        },
      },
    ) as unknown as AncillaClient;
    const resumeCtrl = new AncillaController(resumeClient, platform);
    resumeCtrl.store.set((s) => ({
      ...s,
      sessionsLoaded: true,
      route: { kind: "thread", sessionId: "s-orch" },
      sessions: { "s-orch": SESSION },
      threads: {
        "s-orch": {
          load: "ready",
          error: null,
          readOnly: false,
          readOnlyReason: null,
          truncated: false,
          fold: emptyFold(),
          attachments: [],
          shellRuns: [],
          researchRuns: [],
          orchestratorRuns: [interruptedCalmRun],
          stalled: false,
        },
      },
    }));
    const okResume = await resumeCtrl.resumeOrchestratorRun("orch-calmv-interrupted");
    assert.equal(okResume, true);
    assert.deepEqual(resumedIds, ["orch-calmv-interrupted"]);
    assert.equal(resumeCtrl.store.get().threads["s-orch"]?.orchestratorRuns?.[0]?.status, "running");

    // SSE reconciliation must also allow an interrupted run to resume cleanly to live running (e.g. second browser tab).
    const sseResumed = reconcileOrchestratorRuns(
      [interruptedCalmRun],
      [{ ...interruptedCalmRun, status: "running", phase: "planning", endedAt: null }],
    );
    assert.equal(sseResumed[0]?.status, "running");

    // A resumed run may start over, so that there is less of it than before. What it says is newer all the same, and what
    // was said before does not come back, whether the page still shows the run as interrupted or as resumed.
    const shownBefore: OrchestratorRunView = { ...interruptedCalmRun, startedAt: "2026-12-24T10:00:00.000Z" };
    const startsOver: OrchestratorRunView = { ...shownBefore, status: "running", phase: "planning", startedAt: "2026-12-24T11:00:00.000Z", endedAt: null, wave: 0, waves: [], blackboard: [] };
    assert.ok(shownBefore.waves.length > 0);
    for (const shown of [shownBefore, { ...shownBefore, status: "running" as const, phase: "initializing" as const, endedAt: null }]) {
      assert.equal(reconcileOrchestratorRuns([shown], [startsOver])[0], startsOver);
      assert.equal(reconcileOrchestratorRuns([startsOver], [shown])[0], startsOver);
    }

    // Navigating between a General/Home route (hasWorkspace=false) and a Project workspace thread (hasWorkspace=true)
    // must automatically recompile the orchestrator blueprint with the new route's hasWorkspace context.
    const compileCalls: boolean[] = [];
    const routeClient = new Proxy(
      {
        subscribe: () => () => {},
        async compileOrchestratorBlueprint(req: { hasWorkspace?: boolean }) {
          compileCalls.push(Boolean(req.hasWorkspace));
          return { blueprint: bp, config: cfg };
        },
        async readThread() {
          return { items: [], closed: false, truncated: false, attachments: [], shellRuns: [], researchRuns: [], orchestratorRuns: [] };
        },
      },
      {
        get(target, prop, recv) {
          if (prop in target) return Reflect.get(target, prop, recv);
          return async () => ({});
        },
      },
    ) as unknown as AncillaClient;
    const routeCtrl = new AncillaController(routeClient, platform);
    routeCtrl.store.set((s) => ({
      ...s,
      sessionsLoaded: true,
      route: { kind: "home" },
      sessions: { "s-orch": SESSION },
      orchestratorMode: true,
      orchestratorCatalog: catalog,
      orchestratorBlueprint: bp,
      orchestratorDraft: {
        orchestrator: cfg.orchestrator,
        executors: cfg.executors,
        strategy: cfg.strategy,
        verificationPolicy: cfg.verificationPolicy,
        workspaceAccess: cfg.workspaceAccess,
        maxWaves: cfg.maxWaves,
        maxParallel: cfg.maxParallel,
      },
    }));
    routeCtrl.openThread("s-orch");
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(compileCalls, [true], "navigating from Home to Workspace thread must recompile blueprint with hasWorkspace=true");
    routeCtrl.navigate({ kind: "home" });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(compileCalls, [true, false], "navigating back to Home must recompile blueprint with hasWorkspace=false");

    // Failed blueprint compilation must clear stale orchestratorBlueprint so old agents never linger
    const failClient = new Proxy(
      {
        subscribe: () => () => {},
        async compileOrchestratorBlueprint() {
          throw new Error("503 unavailable");
        },
      },
      {
        get(target, prop, recv) {
          if (prop in target) return Reflect.get(target, prop, recv);
          return async () => ({});
        },
      },
    ) as unknown as AncillaClient;
    const failCtrl = new AncillaController(failClient, platform);
    failCtrl.store.set((s) => ({
      ...s,
      orchestratorMode: true,
      orchestratorCatalog: catalog,
      orchestratorBlueprint: bp,
      orchestratorDraft: {
        orchestrator: cfg.orchestrator,
        executors: cfg.executors,
        strategy: cfg.strategy,
        verificationPolicy: cfg.verificationPolicy,
        workspaceAccess: cfg.workspaceAccess,
        maxWaves: cfg.maxWaves,
        maxParallel: cfg.maxParallel,
      },
    }));
    await failCtrl.refreshOrchestratorBlueprint();
    assert.equal(failCtrl.store.get().orchestratorBlueprint, null, "failed compile must clear stale orchestratorBlueprint");
    assert.equal(failCtrl.store.get().orchestratorBlueprintLoading, false);
  });
});

describe("F10 additive hardware fleet & dispatch placement visibility", () => {
  it("formats dispatch placement labels null-safely across local GPUs, cloud hosts, and missing fields", () => {
    assert.equal(formatDispatchPlacementLabel(null), null);
    assert.equal(formatDispatchPlacementLabel(undefined), null);
    assert.equal(formatDispatchPlacementLabel({ providerId: "codex" }), null);
    assert.equal(formatDispatchPlacementLabel({ providerId: "api", hostId: "   ", gpuIds: [0] }), null);
    assert.equal(formatDispatchPlacementLabel({ providerId: "codex", hostId: "cloud", gpuIds: [] }), "cloud");
    assert.equal(
      formatDispatchPlacementLabel({ providerId: "api", hostId: "calderon", gpuIds: [0] }),
      "calderon · GPU 0",
    );
    assert.equal(
      formatDispatchPlacementLabel({ providerId: "api", hostId: "calderon", gpuIds: [0, 1] }),
      "calderon · GPU 0,1",
    );
    assert.equal(
      formatDispatchPlacementLabel({ providerId: "api", hostId: "r15a22e08", gpuIds: [Number.NaN, 0] }),
      "r15a22e08 · GPU 0",
    );
  });

  it("formats hardware fleet badges across 0-GPU, cool, hot (>=80C), stale (>30s), circuit-open, half-open, and offline hosts", () => {
    assert.deepEqual(formatHardwareFleetBadges(null), []);
    assert.deepEqual(formatHardwareFleetBadges(undefined), []);
    assert.deepEqual(
      formatHardwareFleetBadges({
        gpuCount: 2,
        totalGpuVramMiB: 49_152,
        gpus: [
          { index: 0, name: "RTX 4090", memoryUsedMiB: 1024, memoryTotalMiB: 24_576 },
          { index: 1, name: "RTX 4090", memoryUsedMiB: 1024, memoryTotalMiB: 24_576 },
        ],
      }),
      [],
      "omitting hosts preserves legacy single-badge header with zero spurious fleet pills",
    );

    const mixedHardware: OrchestratorHardwareInfo = {
      gpuCount: 2,
      totalGpuVramMiB: 49_152,
      gpus: [
        { index: 0, name: "RTX 4090", memoryUsedMiB: 8192, memoryTotalMiB: 24_576, utilizationPct: 45, temperatureC: 62 },
        { index: 1, name: "RTX 4090", memoryUsedMiB: 2048, memoryTotalMiB: 24_576, utilizationPct: 12, temperatureC: 54 },
      ],
      hosts: [
        {
          hostId: "calderon",
          hostname: "calderon",
          locality: "local",
          gpuCount: 2,
          totalGpuVramMiB: 49_152,
          gpus: [
            { index: 0, name: "RTX 4090", memoryUsedMiB: 8192, memoryTotalMiB: 24_576, utilizationPct: 45, temperatureC: 62, powerDrawW: 210 },
            { index: 1, name: "RTX 4090", memoryUsedMiB: 2048, memoryTotalMiB: 24_576, utilizationPct: 12, temperatureC: 54, powerDrawW: 110 },
          ],
          telemetryAgeMs: 2_500,
          circuitState: "closed",
          circuitOpen: false,
          online: true,
        },
        {
          hostId: "hot-node",
          hostname: "hot-node",
          locality: "tailnet",
          gpuCount: 1,
          totalGpuVramMiB: 12_288,
          gpus: [
            { index: 0, name: "RTX 5070", memoryUsedMiB: 6000, memoryTotalMiB: 12_288, utilizationPct: 88, temperatureC: 84 },
          ],
          telemetryAgeMs: 4_000,
          circuitState: "closed",
          online: true,
        },
        {
          hostId: "stale-node",
          hostname: "stale-node",
          locality: "tailnet",
          gpuCount: 1,
          totalGpuVramMiB: 12_288,
          gpus: [{ index: 0, name: "RTX 5070", memoryUsedMiB: 1000, memoryTotalMiB: 12_288, temperatureC: 50 }],
          telemetryAgeMs: 45_000,
          online: true,
        },
        {
          hostId: "r15a22e08",
          hostname: "R15A22E08",
          locality: "tailnet",
          gpuCount: 1,
          totalGpuVramMiB: 12_288,
          gpus: [{ index: 0, name: "RTX 5070", memoryUsedMiB: 0, memoryTotalMiB: 12_288 }],
          circuitState: "open",
          circuitOpen: true,
          online: true,
        },
        {
          hostId: "probe-node",
          hostname: "probe-node",
          locality: "tailnet",
          gpuCount: 0,
          totalGpuVramMiB: 0,
          gpus: [],
          circuitState: "half-open",
          online: true,
        },
        {
          hostId: "offline-node",
          hostname: "offline-node",
          locality: "tailnet",
          gpuCount: 0,
          totalGpuVramMiB: 0,
          gpus: [],
          online: false,
        },
      ],
    };

    const badges = formatHardwareFleetBadges(mixedHardware);
    assert.equal(badges.length, 6);

    const calderon = badges.find((b) => b.hostId === "calderon")!;
    assert.equal(calderon.tone, "ok");
    assert.match(calderon.label, /calderon/);
    assert.match(calderon.label, /62°C/);
    assert.match(calderon.label, /45%/);
    assert.match(calderon.title, /210W/);

    const hot = badges.find((b) => b.hostId === "hot-node")!;
    assert.equal(hot.tone, "warn");
    assert.match(hot.label, /84°C/);
    assert.match(hot.title, /hot/);

    const stale = badges.find((b) => b.hostId === "stale-node")!;
    assert.equal(stale.tone, "warn");
    assert.match(stale.label, /stale/);
    assert.match(stale.title, /stale/);

    const circuitOpen = badges.find((b) => b.hostId === "r15a22e08")!;
    assert.equal(circuitOpen.tone, "danger");
    assert.match(circuitOpen.label, /R15A22E08 · circuit open/);

    const halfOpen = badges.find((b) => b.hostId === "probe-node")!;
    assert.equal(halfOpen.tone, "warn");
    assert.match(halfOpen.label, /half-open/);

    const offline = badges.find((b) => b.hostId === "offline-node")!;
    assert.equal(offline.tone, "danger");
    assert.match(offline.label, /offline-node · offline/);
  });

  it("Tier 5 G9: formatHardwareFleetBadges guards non-finite gpuCount, totalGpuVramMiB, memoryUsedMiB, and memoryTotalMiB", () => {
    const badges = formatHardwareFleetBadges({
      gpuCount: Number.NaN,
      totalGpuVramMiB: Number.POSITIVE_INFINITY,
      gpus: [],
      hosts: [
        {
          hostId: "calderon",
          hostname: "calderon",
          locality: "local",
          gpuCount: Number.NaN,
          totalGpuVramMiB: Number.NaN,
          gpus: [
            {
              index: Number.NaN,
              name: "RTX 4090",
              memoryUsedMiB: Number.NaN,
              memoryTotalMiB: Number.POSITIVE_INFINITY,
              utilizationPct: Number.NaN,
              temperatureC: Number.NEGATIVE_INFINITY,
              powerDrawW: Number.NaN,
            },
          ],
          online: true,
          circuitState: "closed",
        },
      ],
    });
    assert.equal(badges.length, 1);
    assert.doesNotMatch(badges[0]!.label, /NaN|Infinity/i);
    assert.doesNotMatch(badges[0]!.title, /NaN|Infinity/i);
    assert.match(badges[0]!.title, /1x GPU|1\u00d7 GPU/);
  });

  it("renders multi-host fleet badges, parallelSlots pills, and co-host packs in OrchestratorStudioContent SSR and omits safely when absent", () => {
    const baseCatalog = makeCatalog();
    const tailnetEntry: OrchestratorCatalogEntry = {
      ...baseCatalog.models[2]!,
      refKey: selectionRefKey({ providerId: "api", accountId: "mesh-r15", modelId: "qwen3-30b" }),
      accountId: "mesh-r15",
      accountLabel: "R15A22E08 (Tailnet)",
      modelId: "qwen3-30b",
      canonicalId: "qwen3-30b",
      displayLabel: "Qwen3 30B",
      locality: "tailnet",
      profile: {
        ...baseCatalog.models[2]!.profile,
        supportsTools: true,
        residentGpus: [0],
        parallelSlots: 4,
      },
    };
    const richCatalog: OrchestratorCatalogSnapshot = {
      ...baseCatalog,
      models: [
        // Cloud model with parallelSlots should NOT display slots pill
        { ...baseCatalog.models[0]!, profile: { ...baseCatalog.models[0]!.profile, parallelSlots: 4 } },
        baseCatalog.models[1]!,
        { ...baseCatalog.models[2]!, profile: { ...baseCatalog.models[2]!.profile, parallelSlots: 2 } },
        baseCatalog.models[3]!,
        tailnetEntry,
      ],
      hardware: {
        ...baseCatalog.hardware,
        sampledAt: 1_700_000_000_000,
        telemetryAgeMs: 1_200,
        hosts: [
          {
            hostId: "calderon",
            hostname: "calderon",
            locality: "local",
            gpuCount: 2,
            totalGpuVramMiB: 49_152,
            gpus: [
              { index: 0, name: "RTX 4090", memoryUsedMiB: 4096, memoryTotalMiB: 24_576, utilizationPct: 30, temperatureC: 58 },
              { index: 1, name: "RTX 4090", memoryUsedMiB: 0, memoryTotalMiB: 24_576, utilizationPct: 0, temperatureC: 44 },
            ],
            telemetryAgeMs: 1_200,
            circuitState: "closed",
            online: true,
          },
          {
            hostId: "r15a22e08",
            hostname: "R15A22E08",
            locality: "tailnet",
            gpuCount: 1,
            totalGpuVramMiB: 12_288,
            gpus: [
              { index: 0, name: "RTX 5070", memoryUsedMiB: 2048, memoryTotalMiB: 12_288, utilizationPct: 75, temperatureC: 83 },
            ],
            telemetryAgeMs: 45_000,
            circuitState: "open",
            circuitOpen: true,
            online: true,
          },
        ],
      },
    };

    const cfg: OrchestratorConfigView = {
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
      executors: [
        { agentKey: "exec_1", providerId: "api", accountId: "local-gpu", modelId: "cellgemma" },
        { agentKey: "exec_2", providerId: "api", accountId: "mesh-r15", modelId: "qwen3-30b" },
      ],
      strategy: "adaptive",
      verificationPolicy: "auto",
      workspaceAccess: "workspace-write",
      maxWaves: 4,
      maxParallel: 3,
      executorTimeoutMs: 120_000,
      orchestratorTimeoutMs: 120_000,
    };
    const bp = makeBlueprint(cfg, richCatalog);
    const bpWithPacks: OrchestratorTeamBlueprint = {
      ...bp,
      gpuSchedule: {
        ...bp.gpuSchedule,
        cohostGroups: [
          {
            groupId: "g1",
            canonicalModelId: "cellgemma",
            agentKeys: ["exec_1"],
            estimatedVramMiB: 20_480,
            canCohostWithAll: true,
            cohostGroupId: "pack-1",
          },
          {
            groupId: "g2",
            canonicalModelId: "qwen3-30b",
            agentKeys: ["exec_2"],
            estimatedVramMiB: 18_432,
            canCohostWithAll: true,
            cohostGroupId: "pack-2",
          },
        ],
        cohostPacks: [
          { packId: "pack-1", groupIds: ["g1"], groupKeys: ["cellgemma"], estimatedVramMiB: 20_480 },
          { packId: "pack-2", groupIds: ["g2"], groupKeys: ["qwen3-30b"], estimatedVramMiB: 18_432 },
        ],
      },
    };

    const richStore = new Store<AppState>({
      ...initialState(defaultPrefs("2026-10-01T00:00:00.000Z")),
      connection: "open",
      sessions: { "s-orch": SESSION },
      route: { kind: "thread", sessionId: "s-orch" },
      orchestratorStudioOpen: true,
      orchestratorCatalog: richCatalog,
      orchestratorBlueprint: bpWithPacks,
      orchestratorDraft: {
        orchestrator: cfg.orchestrator,
        executors: cfg.executors,
        strategy: cfg.strategy,
        verificationPolicy: cfg.verificationPolicy,
        workspaceAccess: cfg.workspaceAccess,
        maxWaves: cfg.maxWaves,
        maxParallel: cfg.maxParallel,
      },
    });

    const richHtml = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller: { store: richStore } as unknown as AncillaController,
        children: createElement(TooltipProvider, {
          children: createElement(OrchestratorStudioContent),
        }),
      }),
    );

    assert.match(richHtml, /data-hardware-host="calderon"/);
    assert.match(richHtml, /calderon · 58°C · 30%/);
    assert.match(richHtml, /data-hardware-host="r15a22e08"/);
    assert.match(richHtml, /R15A22E08 · circuit open/);
    assert.match(richHtml, /2 slots/);
    assert.match(richHtml, /4 slots/);
    assert.match(richHtml, /data-cohost-packs="2"/);
    assert.match(richHtml, /2 Co-Host Packs/);
    assert.match(richHtml, /cellgemma \(20\.0 GiB\) · qwen3-30b \(18\.0 GiB\)/);

    // Backward-compatibility: omit hosts, parallelSlots, cohostPacks
    const legacyBp = makeBlueprint(cfg, baseCatalog);
    const legacyStore = new Store<AppState>({
      ...initialState(defaultPrefs("2026-10-01T00:00:00.000Z")),
      connection: "open",
      sessions: { "s-orch": SESSION },
      route: { kind: "thread", sessionId: "s-orch" },
      orchestratorStudioOpen: true,
      orchestratorCatalog: baseCatalog,
      orchestratorBlueprint: legacyBp,
      orchestratorDraft: {
        orchestrator: cfg.orchestrator,
        executors: cfg.executors,
        strategy: cfg.strategy,
        verificationPolicy: cfg.verificationPolicy,
        workspaceAccess: cfg.workspaceAccess,
        maxWaves: cfg.maxWaves,
        maxParallel: cfg.maxParallel,
      },
    });
    const legacyHtml = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller: { store: legacyStore } as unknown as AncillaController,
        children: createElement(TooltipProvider, {
          children: createElement(OrchestratorStudioContent),
        }),
      }),
    );
    assert.match(legacyHtml, /2× GPU · 48 GiB/);
    assert.doesNotMatch(legacyHtml, /data-hardware-host=/);
    assert.doesNotMatch(legacyHtml, /\bslots</);
    assert.doesNotMatch(legacyHtml, /data-cohost-packs=/);
  });

  it("renders dispatch placement pills in WaveSection and placement metadata in ArtifactInspector while staying backward-compatible", () => {
    const catalog = makeCatalog();
    const cfg: OrchestratorConfigView = {
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
      executors: [{ agentKey: "exec_1", providerId: "api", accountId: "local-gpu", modelId: "cellgemma" }],
      strategy: "adaptive",
      verificationPolicy: "auto",
      workspaceAccess: "read-only",
      maxWaves: 3,
      maxParallel: 2,
      executorTimeoutMs: 120_000,
      orchestratorTimeoutMs: 120_000,
    };
    const bp = makeBlueprint(cfg, catalog);

    const placedDispatch: OrchestratorRunView["waves"][number]["dispatches"][number] = {
      dispatchId: "d-placed-1",
      wave: 1,
      agentKey: "exec_1",
      callsign: "CELLGEMMA",
      modelId: "cellgemma",
      displayLabel: "CellGemma",
      providerId: "api",
      accountId: "local-gpu",
      role: "Genomics Oracle",
      mode: "pure-inference",
      taskTitle: "Score marker genes",
      instructions: "Analyze marker genes",
      dependsOnArtifacts: [],
      verifyArtifactId: null,
      expectedOutput: null,
      hostId: "calderon",
      gpuIds: [0, 1],
      placementReason: "overflow-scored:calderon:gpu[0,1](fit)",
      decisionOverheadMs: 0.42,
      requiresVisionInputs: false,
      status: "completed",
      activity: "Done",
      preview: "Markers scored",
      toolCalls: 0,
      startedAt: "2026-10-01T00:01:00.000Z",
      endedAt: "2026-10-01T00:01:05.000Z",
      durationMs: 5000,
      usage: { inputTokens: 120, outputTokens: 80, cachedInputTokens: 0, totalTokens: 200 },
      artifactId: "A1",
      error: null,
    };

    const legacyDispatch: OrchestratorRunView["waves"][number]["dispatches"][number] = {
      dispatchId: "d-legacy-2",
      wave: 1,
      agentKey: "exec_1",
      callsign: "CELLGEMMA",
      modelId: "cellgemma",
      displayLabel: "CellGemma",
      providerId: "api",
      accountId: "local-gpu",
      role: "Genomics Oracle",
      mode: "pure-inference",
      taskTitle: "Legacy task",
      instructions: "Legacy instructions",
      dependsOnArtifacts: [],
      verifyArtifactId: null,
      expectedOutput: null,
      status: "completed",
      activity: "Done",
      preview: "Done",
      toolCalls: 0,
      startedAt: "2026-10-01T00:01:00.000Z",
      endedAt: "2026-10-01T00:01:05.000Z",
      durationMs: 5000,
      usage: null,
      artifactId: "A2",
      error: null,
    };

    const runWithPlacement: OrchestratorRunView = {
      runId: "orch-placed-1",
      sessionId: "s-orch",
      status: "completed",
      phase: "done",
      prompt: "Analyze clusters",
      wave: 1,
      maxWaves: 3,
      blueprint: bp,
      config: cfg,
      waves: [
        {
          wave: 1,
          kind: "dispatch",
          goal: "Analyze clusters",
          orchestratorThought: "Run CellGemma",
          startedAt: "2026-10-01T00:01:00.000Z",
          endedAt: "2026-10-01T00:01:05.000Z",
          dispatches: [placedDispatch],
        },
      ],
      blackboard: [
        {
          artifactId: "A1",
          wave: 1,
          dispatchId: "d-placed-1",
          agentKey: "exec_1",
          callsign: "CELLGEMMA",
          modelId: "cellgemma",
          displayLabel: "CellGemma",
          providerId: "api",
          role: "Genomics Oracle",
          mode: "pure-inference",
          taskTitle: "Score marker genes",
          summary: "Markers scored",
          content: "Markers scored cleanly.",
          keyFindings: [],
          filesModified: [],
          mediaMarkdown: [],
          uncertainties: [],
          confidence: "high",
          verdict: null,
          verifiedArtifactId: null,
          createdAt: "2026-10-01T00:01:05.000Z",
        },
      ],
      synergiesTriggered: [],
      synthesis: "Complete.",
      synthesisPath: null,
      failure: null,
      usage: { inputTokens: 120, outputTokens: 80, cachedInputTokens: 0, totalTokens: 200 },
      createdAt: "2026-10-01T00:01:00.000Z",
      startedAt: "2026-10-01T00:01:00.000Z",
      endedAt: "2026-10-01T00:01:06.000Z",
    };

    const rowStore = new Store<AppState>({
      ...initialState(defaultPrefs("2026-10-01T00:00:00.000Z")),
      connection: "open",
      sessions: { "s-orch": SESSION },
    });

    const placedRowHtml = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller: { store: rowStore } as unknown as AncillaController,
        children: createElement(TooltipProvider, {
          children: createElement(OrchestratorRunRow, { run: runWithPlacement, sessionId: "s-orch", latest: true }),
        }),
      }),
    );
    assert.match(placedRowHtml, /data-dispatch-placement="calderon · GPU 0,1"/);
    assert.match(placedRowHtml, /overflow-scored:calderon:gpu\[0,1\]\(fit\)/);
    assert.match(placedRowHtml, /0\.42 ms placement/);
    // WaveSection callsign shrink-0 class must remain untouched
    assert.match(placedRowHtml, /shrink-0 truncate font-mono text-\[11px\] font-semibold text-fg">CELLGEMMA<\/span>/);

    const legacyRowHtml = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller: { store: rowStore } as unknown as AncillaController,
        children: createElement(TooltipProvider, {
          children: createElement(OrchestratorRunRow, {
            run: {
              ...runWithPlacement,
              runId: "orch-legacy-1",
              waves: [{ ...runWithPlacement.waves[0]!, dispatches: [legacyDispatch] }],
            },
            sessionId: "s-orch",
            latest: true,
          }),
        }),
      }),
    );
    assert.doesNotMatch(legacyRowHtml, /data-dispatch-placement=/);

    const placedInspectorHtml = renderToStaticMarkup(
      createElement(ArtifactInspector, {
        dispatch: placedDispatch,
        artifact: runWithPlacement.blackboard[0]!,
      }),
    );
    assert.match(placedInspectorHtml, /data-inspector-placement="true"/);
    assert.match(placedInspectorHtml, /calderon · GPU 0,1/);
    assert.match(placedInspectorHtml, /overflow-scored:calderon:gpu\[0,1\]\(fit\)/);
    assert.match(placedInspectorHtml, /0\.42 ms/);

    const legacyInspectorHtml = renderToStaticMarkup(
      createElement(ArtifactInspector, {
        dispatch: legacyDispatch,
        artifact: null,
      }),
    );
    assert.doesNotMatch(legacyInspectorHtml, /data-inspector-placement=/);
  });

  it("renders M2 claimPool telemetry, Structured Claims & Evidence Sources, and synthesisCoherence gracefully when present and omits when absent", () => {
    assert.equal(summarizeClaimPool(undefined), null);
    assert.equal(summarizeClaimPool(null), null);

    const claimPoolSummary = summarizeClaimPool({
      clusters: [
        {
          clusterId: "C1",
          canonicalStatement: "Bipotent lineage marker co-expression confirmed",
          supportingArtifactIds: ["A1", "A2"],
          challengingArtifactIds: [],
          supportingFamilies: ["medgemma", "qwen4"],
          effectiveSupport: 1.45,
          pooledConfidence: 0.88,
          status: "corroborated",
        },
      ],
      unsharedEvidence: [
        {
          evidenceId: "U1",
          artifactId: "A1",
          agentKey: "medgemma",
          callsign: "MEDGEMMA",
          summary: "Unique GATA2 chromatin accessibility peak at chr3:128M",
          sourceLocators: ["analysis/atac_peaks.bed:14"],
          corroborationStatus: "unverified",
        },
      ],
      faultLines: [
        {
          faultLineId: "FL1",
          topic: "Cluster 4 trajectory polarity",
          claimIds: ["A1:C2"],
          opposingArtifactIds: ["A1", "A2"],
          opposingFamilies: ["medgemma", "qwen4"],
          severity: "high",
          status: "open",
        },
      ],
      effectiveIndependentFamilies: 2,
    });
    assert.deepEqual(claimPoolSummary, {
      clusterCount: 1,
      unsharedCount: 1,
      openFaultLines: 1,
      resolvedFaultLines: 0,
      effectiveIndependentFamilies: 2,
    });

    const m2Artifact: OrchestratorRunView["blackboard"][number] = {
      artifactId: "A1",
      wave: 1,
      dispatchId: "d-m2-1",
      agentKey: "exec_1",
      callsign: "MEDGEMMA",
      modelId: "medgemma",
      displayLabel: "MedGemma",
      providerId: "api",
      role: "Specialist",
      mode: "read-only",
      taskTitle: "Inspect marker evidence",
      summary: "Identified unshared GATA2 peak.",
      content: "### Key Findings\n- Unique GATA2 peak at analysis/atac_peaks.bed:14",
      keyFindings: ["Unique GATA2 peak at analysis/atac_peaks.bed:14"],
      filesModified: [],
      filesRead: ["analysis/atac_peaks.bed"],
      mediaMarkdown: [],
      uncertainties: [],
      confidence: "high",
      verdict: null,
      verifiedArtifactId: null,
      extractionMethod: "json-block",
      atomicClaims: [
        {
          claimId: "A1:C1",
          artifactId: "A1",
          agentKey: "exec_1",
          canonicalModelId: "medgemma-27b",
          correlationGroup: "family:gemma",
          statement: "Unique GATA2 chromatin accessibility peak at chr3:128M",
          polarity: "assert",
          confidence: "high",
          evidenceSourceIds: ["S1"],
          isUnshared: true,
        },
      ],
      evidenceSources: [
        {
          sourceId: "S1",
          kind: "tool",
          locator: "analysis/atac_peaks.bed:14",
          snippet: "chr3 128199000 128200100 GATA2",
          verifiedByTool: true,
        },
      ],
      createdAt: "2026-10-01T00:01:05.000Z",
    };

    const m2Cfg: OrchestratorConfigView = {
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" },
      executors: [{ agentKey: "exec_1", providerId: "api", accountId: "local-gpu", modelId: "cellgemma" }],
      strategy: "adaptive",
      verificationPolicy: "auto",
      workspaceAccess: "read-only",
      maxWaves: 3,
      maxParallel: 2,
      executorTimeoutMs: 120_000,
      orchestratorTimeoutMs: 120_000,
    };
    const m2Bp = makeBlueprint(m2Cfg, makeCatalog());

    const m2Run: OrchestratorRunView = {
      runId: "orch-m2-1",
      sessionId: "s-orch",
      prompt: "Analyze hidden profile markers",
      status: "completed",
      phase: "done",
      wave: 1,
      maxWaves: 3,
      config: m2Cfg,
      blueprint: m2Bp,
      waves: [
        {
          wave: 1,
          kind: "dispatch",
          goal: "Wave 1",
          orchestratorThought: "Analyze marker evidence independently",
          dispatches: [
            {
              dispatchId: "d-m2-1",
              wave: 1,
              agentKey: "exec_1",
              callsign: "MEDGEMMA",
              modelId: "medgemma",
              displayLabel: "MedGemma",
              providerId: "api",
              accountId: "local-gpu",
              role: "Specialist",
              taskTitle: "Inspect marker evidence",
              instructions: "Analyze marker evidence independently",
              mode: "read-only",
              dependsOnArtifacts: [],
              verifyArtifactId: null,
              expectedOutput: null,
              status: "completed",
              activity: "Done",
              preview: "Done",
              artifactId: "A1",
              error: null,
              toolCalls: 1,
              startedAt: "2026-10-01T00:01:01.000Z",
              endedAt: "2026-10-01T00:01:05.000Z",
              durationMs: 4000,
              usage: null,
            },
          ],
          startedAt: "2026-10-01T00:01:00.000Z",
          endedAt: "2026-10-01T00:01:06.000Z",
        },
      ],
      blackboard: [m2Artifact],
      convergence: {
        score: 78,
        status: "converged",
        verificationCoverage: 1,
        agreementScore: 0.75,
        diversityScore: 1,
        marginalGain: 0.1,
        certaintyScore: 0.9,
        missionCoverage: 1,
        openUncertainties: 0,
        unresolvedContradictions: 0,
        recommendation: "ready-to-synthesize",
        rationale: "Resolved via cross-model check.",
      },
      claimPool: {
        clusters: [
          {
            clusterId: "C1",
            canonicalStatement: "Bipotent lineage marker co-expression confirmed",
            supportingArtifactIds: ["A1"],
            challengingArtifactIds: [],
            supportingFamilies: ["medgemma"],
            effectiveSupport: 1,
            pooledConfidence: 0.85,
            status: "unshared-grounded",
          },
        ],
        unsharedEvidence: [
          {
            evidenceId: "U1",
            artifactId: "A1",
            agentKey: "medgemma",
            callsign: "MEDGEMMA",
            summary: "Unique GATA2 chromatin accessibility peak at chr3:128M",
            sourceLocators: ["analysis/atac_peaks.bed:14"],
            corroborationStatus: "unverified",
          },
        ],
        faultLines: [
          {
            faultLineId: "FL1",
            topic: "Cluster 4 trajectory polarity",
            claimIds: ["A1:C1"],
            opposingArtifactIds: ["A1", "A2"],
            opposingFamilies: ["medgemma", "qwen4"],
            severity: "high",
            status: "open",
          },
        ],
        effectiveIndependentFamilies: 2,
      },
      synthesisCoherence: {
        passed: true,
        repaired: true,
        unsharedEvidenceRecall: 1,
        unresolvedFaultLinesCount: 0,
        fragmentationRiskScore: 0.0,
        detectedIssues: [],
      },
      synergiesTriggered: [],
      synthesis: "## Integrated Findings\nGATA2 peak verified at analysis/atac_peaks.bed:14.",
      synthesisPath: null,
      failure: null,
      usage: { inputTokens: 120, outputTokens: 80, cachedInputTokens: 0, totalTokens: 200 },
      createdAt: "2026-10-01T00:01:00.000Z",
      startedAt: "2026-10-01T00:01:00.000Z",
      endedAt: "2026-10-01T00:01:06.000Z",
    };

    const rowStore = new Store<AppState>({
      ...initialState(defaultPrefs("2026-10-01T00:00:00.000Z")),
      connection: "open",
      sessions: { "s-orch": SESSION },
    });

    const m2RowHtml = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller: { store: rowStore } as unknown as AncillaController,
        children: createElement(TooltipProvider, {
          children: createElement(OrchestratorRunRow, { run: m2Run, sessionId: "s-orch", latest: true }),
        }),
      }),
    );
    assert.match(m2RowHtml, /Clusters 1/);
    assert.match(m2RowHtml, /Unshared 1/);
    assert.match(m2RowHtml, /Open Faults 1/);
    assert.match(m2RowHtml, /Effective Families 2/);
    assert.match(m2RowHtml, /Repaired/);
    assert.match(m2RowHtml, /Unshared Recall 100%/);

    const legacyRunHtml = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller: { store: rowStore } as unknown as AncillaController,
        children: createElement(TooltipProvider, {
          children: createElement(OrchestratorRunRow, {
            run: {
              ...m2Run,
              runId: "orch-legacy-no-m2",
              claimPool: undefined,
              synthesisCoherence: undefined,
            },
            sessionId: "s-orch",
            latest: true,
          }),
        }),
      }),
    );
    assert.doesNotMatch(legacyRunHtml, /Effective Families/);
    assert.doesNotMatch(legacyRunHtml, /Unshared Recall/);

    const m2InspectorHtml = renderToStaticMarkup(
      createElement(ArtifactInspector, {
        dispatch: m2Run.waves[0]!.dispatches[0]!,
        artifact: m2Artifact,
      }),
    );
    assert.match(m2InspectorHtml, /Structured Claims &amp; Evidence Sources/);
    assert.match(m2InspectorHtml, /Unique GATA2 chromatin accessibility peak at chr3:128M/);
    assert.match(m2InspectorHtml, /analysis\/atac_peaks\.bed:14/);

    const legacyArtInspectorHtml = renderToStaticMarkup(
      createElement(ArtifactInspector, {
        dispatch: m2Run.waves[0]!.dispatches[0]!,
        artifact: {
          ...m2Artifact,
          atomicClaims: undefined,
          evidenceSources: undefined,
          extractionMethod: undefined,
        },
      }),
    );
    assert.doesNotMatch(legacyArtInspectorHtml, /Structured Claims &amp; Evidence Sources/);
  });
});
