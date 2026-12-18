import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ControllerProvider } from "../src/app/context.js";
import type { AncillaClient, EventHandler, LocalRuntimeStatusView } from "../src/client.js";
import { ModelPicker, resolveModelChoiceReadinessPills } from "../src/components/composer/Composer.js";
import { OrchestratorStudioContent } from "../src/components/orchestrator/OrchestratorStudioModal.js";
import { TooltipProvider } from "../src/components/ui/overlays.js";
import { AncillaController, type Platform } from "../src/model/controller.js";
import { modelMenu } from "../src/model/models.js";
import { formatOrchestratorLocalityPill, selectionRefKey } from "../src/model/orchestrator.js";
import { defaultPrefs, initialState, Store, type AppState } from "../src/model/store.js";
import type { AncillaEvent, ModelOption, OrchestratorCatalogEntry, OrchestratorCatalogSnapshot } from "../src/types.js";

function createTestPlatform(): Platform {
  return {
    loadPrefs: () => defaultPrefs("2026-12-17T00:00:00.000Z"),
    savePrefs: () => {},
    readHash: () => "",
    writeHash: () => {},
    onHashChange: () => () => {},
    now: () => 1_700_000_000_000,
    schedule: () => 1,
    cancel: () => {},
    focused: () => true,
  };
}

function makeRuntimeStatus(overrides: Partial<LocalRuntimeStatusView> = {}): LocalRuntimeStatusView {
  return {
    enabled: true,
    hfCacheDir: "/tmp/hf-cache",
    hardware: {
      platform: "linux",
      arch: "x64",
      hostname: "workstation",
      cpuCount: 16,
      totalMemoryMiB: 65536,
      freeMemoryMiB: 48000,
      gpus: [
        {
          index: 0,
          name: "RTX 4090",
          memoryTotalMiB: 24576,
          memoryUsedMiB: 16384,
          utilizationPct: 20,
          temperatureC: 55,
        },
      ],
    },
    llamaBinary: {
      available: true,
      path: "/usr/local/bin/llama-server",
      source: "managed",
      channel: "stable",
      accelerator: "cuda",
      devices: [{ id: "CUDA0", description: "RTX 4090", totalMiB: 24576, freeMiB: 8192 }],
    },
    pythonRuntime: {
      available: true,
      path: "/usr/bin/python3",
      source: "managed",
    },
    config: {
      enabled: true,
      channel: "stable",
      idleUnloadSeconds: 600,
      keepKvOnUnload: true,
      cohostPolicy: "auto",
    },
    models: [
      {
        id: "qwen4",
        canonicalId: "unsloth/Qwen3.5-35B-A3B-GGUF",
        displayName: "Qwen 4",
        description: "Local Qwen",
        backend: "llama.cpp",
        sizeBytes: 18_000_000_000,
        contextLength: 65536,
        isMoe: true,
        hasVision: false,
        hasMtp: true,
        supportsTools: true,
        isConversational: true,
      },
    ],
    instances: [
      {
        instanceId: "inst-qwen4",
        modelId: "qwen4",
        canonicalId: "unsloth/Qwen3.5-35B-A3B-GGUF",
        aliases: ["qwen4-long"],
        backend: "llama.cpp",
        port: 41234,
        pid: 12345,
        gpuIds: [0],
        contextLength: 32768,
        requestedContextLength: 65536,
        effectiveContextLength: 32768,
        fitAdjusted: true,
        parallelSlots: 2,
        estimatedVramMiB: 16384,
        status: "ready",
        startedAt: 1000,
        lastUsedAt: 2000,
        activeRequests: 0,
      },
    ],
    queueDepth: 0,
    updatedAt: 5000,
    ...overrides,
  };
}

function makeCatalogEntry(overrides: Partial<OrchestratorCatalogEntry> = {}): OrchestratorCatalogEntry {
  return {
    refKey: selectionRefKey({ providerId: "api", accountId: "api-mesh-tower", modelId: "qwen4" }),
    providerId: "api",
    providerDisplayName: "Ancilla Mesh",
    accountId: "api-mesh-tower",
    accountLabel: "Ancilla Mesh (tower-gpu)",
    modelId: "qwen4",
    canonicalId: "unsloth/Qwen3.5-35B-A3B-GGUF",
    displayLabel: "Qwen 4",
    description: "Tailnet GPU model",
    locality: "tailnet",
    available: true,
    unavailableReason: null,
    isCanonicalDuplicate: false,
    aliasFor: null,
    profile: {
      family: "qwen",
      tier: "balanced",
      domains: ["general", "coding"],
      contextWindowTokens: 65536,
      supportsTools: true,
      isConversational: true,
      supportsReasoning: true,
      supportedReasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "medium",
      hasVision: false,
      visualCapabilities: [],
      canOrchestrate: true,
      orchestratorWarning: null,
      estimatedVramMiB: 16384,
      residentGpus: [0, 1],
      residentState: "ready",
      effectiveContextLength: 32768,
      activeRequests: 0,
      queueDepth: 0,
      isLocalWeight: true,
      isMoe: true,
      parallelSlots: 2,
      strengths: [],
      constraints: [],
      optimalPromptingStyle: "Direct",
      defaultRole: "Executor",
      defaultExecutionMode: "workspace-write",
    },
    ...overrides,
  };
}

const flush = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("M3 runtime readiness SSE sync & tailnet locality labels", () => {
  const controllers: AncillaController[] = [];

  afterEach(() => {
    for (const c of controllers.splice(0)) {
      c.dispose();
    }
  });

  it("updates localRuntime, refreshes local/mesh models, and refreshes orchestrator catalog on local-runtime-changed", async () => {
    const subscribers = new Set<EventHandler>();
    let statusCalls = 0;
    let modelCalls = 0;
    let catalogCalls = 0;
    let currentStatus = makeRuntimeStatus({ instances: [] });
    let currentModels: ModelOption[] = [
      {
        modelId: "qwen4",
        displayLabel: "Qwen 4",
        description: null,
        isDefault: true,
        isActive: false,
        contextLimit: 65536,
        outputLimit: 8192,
        cost: null,
        contributor: false,
        ready: false,
        resident: false,
      },
    ];

    const fakeClient = {
      subscribe: (cb: EventHandler) => {
        subscribers.add(cb);
        return () => subscribers.delete(cb);
      },
      probeEnvironment: async () => ({
        platform: "linux" as const,
        wslAvailable: false,
        defaultDistro: null,
        museFound: false,
        musePath: null,
        version: "0.50.1",
        persistent: true,
      }),
      listProjects: async () => [],
      listSessions: async () => [],
      listAccounts: async () => ({ accounts: [], metaApiKeyInherited: false }),
      listProviders: async () => ({ providers: [], accounts: [] }),
      listModels: async (): Promise<ModelOption[]> => {
        modelCalls += 1;
        return currentModels;
      },
      listModelCatalog: async () => {
        modelCalls += 1;
        return { models: currentModels, source: "providerCatalog", providerId: "api", profileId: "api-mesh-local" };
      },
      getLocalRuntimeStatus: async () => {
        statusCalls += 1;
        return currentStatus;
      },
      listOrchestratorModels: async (): Promise<OrchestratorCatalogSnapshot> => {
        catalogCalls += 1;
        return {
          models: [makeCatalogEntry()],
          presets: [],
          hardware: { gpuCount: 1, totalGpuVramMiB: 24576, gpus: [] },
          updatedAt: Date.now(),
        };
      },
      getTitleSettings: async () => ({ enabled: true, modelId: null }),
      getSandboxSettings: async () => ({ disabled: false }),
      getYoloSettings: async () => ({ enabled: false }),
      getResearchSettings: async () => ({ enabled: false, config: {} as never }),
    } as unknown as AncillaClient;

    const controller = new AncillaController(fakeClient, createTestPlatform());
    controllers.push(controller);
    controller.start();
    await flush();
    controller.store.set((s) => ({
      ...s,
      env: { platform: "linux", wslAvailable: false, defaultDistro: null, museFound: false, musePath: null, version: "0.50.1", persistent: true },
      threadProvider: { providerId: "api", accountId: "api-mesh-local" },
      orchestratorStudioOpen: true,
    }));

    // Seed initial models before SSE arrives
    await controller.refreshModels({ providerId: "api", accountId: "api-mesh-local", force: true });
    assert.equal(controller.store.get().models[0]?.ready, false);
    statusCalls = 0;
    modelCalls = 0;
    catalogCalls = 0;

    // 1. SSE with inline full status updates store immediately without redundant GET /status
    const loadedStatus = makeRuntimeStatus();
    currentModels = [
      {
        ...currentModels[0]!,
        ready: true,
        resident: true,
        residentGpus: [0],
        effectiveContextLength: 32768,
        estimatedVramMiB: 16384,
      },
    ];
    for (const emit of subscribers) {
      emit({ type: "local-runtime-changed", status: loadedStatus, fleetInvalidated: true });
    }
    await flush();

    assert.equal(controller.store.get().localRuntime?.instances.length, 1);
    assert.equal(controller.store.get().localRuntimeRev, 1);
    assert.equal(statusCalls, 0);
    assert.ok(modelCalls >= 1, "should refresh active API model list");
    assert.equal(controller.store.get().models[0]?.ready, true);
    assert.deepEqual(controller.store.get().models[0]?.residentGpus, [0]);
    assert.equal(catalogCalls, 1, "should reload orchestrator catalog when Studio is open");

    // 2. SSE with sanitized/minimal status (like device-safe frame) triggers GET /status
    currentStatus = makeRuntimeStatus({ queueDepth: 1 });
    for (const emit of subscribers) {
      emit({ type: "local-runtime-changed", status: { queueDepth: 1 }, fleetInvalidated: true });
    }
    await flush();

    assert.equal(statusCalls, 1);
    assert.equal(controller.store.get().localRuntime?.queueDepth, 1);
    assert.equal(controller.store.get().localRuntimeRev, 2);
  });

  it("labels Tailnet peer GPU residency as Peer: <node> GPU ... and never hardcodes Local GPU", () => {
    const tailnetEntry = makeCatalogEntry({
      locality: "tailnet",
      accountLabel: "Ancilla Mesh (tower-gpu)",
      profile: {
        ...makeCatalogEntry().profile,
        residentGpus: [0, 1],
        residentState: "ready",
      },
    });
    const tailnetPill = formatOrchestratorLocalityPill(tailnetEntry);
    assert.deepEqual(tailnetPill, { label: "Peer: tower-gpu GPU 0,1 · Live", tone: "brand" });

    const localLiveEntry = makeCatalogEntry({
      locality: "local",
      accountLabel: "Local Mesh",
      profile: {
        ...makeCatalogEntry().profile,
        residentGpus: [0],
      },
    });
    assert.deepEqual(formatOrchestratorLocalityPill(localLiveEntry), { label: "GPU 0 · Live", tone: "brand" });

    const localColdEntry = makeCatalogEntry({
      locality: "local",
      profile: {
        ...makeCatalogEntry().profile,
        residentGpus: [],
      },
    });
    assert.deepEqual(formatOrchestratorLocalityPill(localColdEntry), { label: "Local GPU", tone: "cyber" });

    const store = new Store<AppState>({
      ...initialState(defaultPrefs("2026-12-17T00:00:00.000Z")),
      connection: "open",
      orchestratorCatalog: {
        models: [tailnetEntry],
        presets: [],
        hardware: { gpuCount: 2, totalGpuVramMiB: 49152, gpus: [] },
        updatedAt: 1000,
      },
    });
    const controller = { store } as unknown as AncillaController;
    const html = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller,
        children: createElement(TooltipProvider, {
          children: createElement(OrchestratorStudioContent),
        }),
      }),
    );
    assert.match(html, />Peer: tower-gpu GPU 0,1 · Live<\/span>/);
    assert.match(html, />32K ctx<\/span>/);
    assert.doesNotMatch(html, /<span[^>]*>Local GPU<\/span>/);
  });

  it("computes and renders Composer model readiness pills from live metadata and localRuntime overlay", () => {
    const models: ModelOption[] = [
      {
        modelId: "qwen4",
        displayLabel: "Qwen 4",
        description: null,
        isDefault: true,
        isActive: false,
        contextLimit: 65536,
        outputLimit: 8192,
        cost: null,
        contributor: false,
        ready: true,
        resident: true,
        residentGpus: [0],
        effectiveContextLength: 32768,
        estimatedVramMiB: 16384,
      },
      {
        modelId: "cellgemma",
        displayLabel: "CellGemma",
        description: null,
        isDefault: false,
        isActive: false,
        contextLimit: 8192,
        outputLimit: 4096,
        cost: null,
        contributor: false,
        ready: false,
        resident: false,
        peerHostname: "tower-gpu",
      },
      {
        modelId: "gemma4",
        displayLabel: "Gemma 4",
        description: null,
        isDefault: false,
        isActive: false,
        contextLimit: 32768,
        outputLimit: 4096,
        cost: null,
        contributor: false,
        loading: true,
      },
      {
        modelId: "local-untagged",
        displayLabel: "Local Untagged",
        description: null,
        isDefault: false,
        isActive: false,
        contextLimit: 32768,
        outputLimit: 4096,
        cost: null,
        contributor: false,
      },
    ];
    const menu = modelMenu(
      {
        models,
        accountModels: { "prov:api:api-mesh-local": models },
        modelsStatus: {
          "prov:api:api-mesh-local": {
            status: "ready",
            error: null,
            loadedAt: 1000,
            catalog: { source: "providerCatalog", providerId: "api", profileId: "api-mesh-local", hostVersion: null },
          },
        },
        accounts: null,
      },
      {
        scope: { providerId: "api", accountId: "api-mesh-local" },
        accountId: "api-mesh-local",
        current: null,
        pref: null,
        plan: null,
      },
    );
    const localRtOverlay = makeRuntimeStatus({
      instances: [
        {
          instanceId: "inst-untagged",
          modelId: "local-untagged",
          canonicalId: "local-untagged",
          aliases: [],
          backend: "llama.cpp",
          port: 41236,
          pid: 1234,
          gpuIds: [1],
          contextLength: 16384,
          effectiveContextLength: 16384,
          parallelSlots: 1,
          estimatedVramMiB: 8192,
          status: "ready",
          startedAt: 1000,
          lastUsedAt: 2000,
          activeRequests: 0,
        },
      ],
    });
    const qwenRow = menu.rows.find((r) => r.id === "qwen4")!;
    assert.deepEqual(
      resolveModelChoiceReadinessPills(qwenRow, localRtOverlay).map((p) => p.label),
      ["Loaded · GPU 0", "16.0 GB", "32k eff ctx"],
    );
    const peerRow = menu.rows.find((r) => r.id === "cellgemma")!;
    assert.deepEqual(
      resolveModelChoiceReadinessPills(peerRow, localRtOverlay).map((p) => p.label),
      ["Peer: tower-gpu", "Cold (auto-loads)"],
    );
    const loadingRow = menu.rows.find((r) => r.id === "gemma4")!;
    assert.deepEqual(
      resolveModelChoiceReadinessPills(loadingRow, localRtOverlay).map((p) => p.label),
      ["Loading..."],
    );
    const overlayRow = menu.rows.find((r) => r.id === "local-untagged")!;
    assert.deepEqual(
      resolveModelChoiceReadinessPills(overlayRow, localRtOverlay).map((p) => p.label),
      ["Loaded · GPU 1", "8.0 GB", "16k eff ctx"],
    );

    const store = new Store<AppState>({
      ...initialState(defaultPrefs("2026-12-17T00:00:00.000Z")),
      connection: "open",
      threadProvider: { providerId: "api", accountId: "api-mesh-local" },
      models,
      accountModels: { "prov:api:api-mesh-local": models },
      modelsStatus: {
        "prov:api:api-mesh-local": {
          status: "ready",
          error: null,
          loadedAt: 1000,
          catalog: { source: "providerCatalog", providerId: "api", profileId: "api-mesh-local", hostVersion: null },
        },
      },
    });
    const controller = { store, refreshModels: async () => {}, togglePicker: () => {} } as unknown as AncillaController;
    const html = renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller,
        children: createElement(TooltipProvider, {
          children: createElement(ModelPicker, { sessionId: null, cwd: null, side: "top" }),
        }),
      }),
    );
    assert.match(html, /Model: qwen4/);
  });
});
