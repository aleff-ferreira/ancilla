import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ControllerProvider } from "../src/app/context.js";
import type { AncillaClient, EventHandler } from "../src/client.js";
import { OrchestratorBar } from "../src/components/orchestrator/OrchestratorBar.js";
import { OrchestratorRunRow } from "../src/components/orchestrator/OrchestratorRunRow.js";
import { Transcript } from "../src/components/thread/Transcript.js";
import { TooltipProvider } from "../src/components/ui/overlays.js";
import { AncillaController, type Platform } from "../src/model/controller.js";
import { emptyFold } from "../src/model/fold.js";
import { defaultPrefs, initialState, Store, type AppState, type ThreadState } from "../src/model/store.js";
import {
  defaultOrchestratorDraft,
  filterOrchestratorCatalog,
  groupCatalogByAccount,
  orchestratorEnded,
  orchestratorLive,
  reconcileOrchestratorRuns,
  resolveInitialOrchestratorDraft,
  selectionRefKey,
} from "../src/model/orchestrator.js";
import type {
  AncillaEvent,
  OrchestratorCatalogEntry,
  OrchestratorCatalogSnapshot,
  OrchestratorConfigView,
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
  });
});
