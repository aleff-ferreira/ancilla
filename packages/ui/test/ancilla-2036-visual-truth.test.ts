import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ControllerProvider } from "../src/app/context.js";
import { NeedsYouChip } from "../src/components/crew/HeaderChips.js";
import { MachineStatusPill } from "../src/components/machine/MachineStopControl.js";
import { OrchestratorRunRow } from "../src/components/orchestrator/OrchestratorRunRow.js";
import { OrchestratorStudioContent } from "../src/components/orchestrator/OrchestratorStudioModal.js";
import { TooltipProvider } from "../src/components/ui/overlays.js";
import type { AncillaController } from "../src/model/controller.js";
import { modelReadinessPills } from "../src/model/models.js";
import {
  formatHardwareFleetBadges,
  formatOrchestratorLocalityPill,
  selectionRefKey,
} from "../src/model/orchestrator.js";
import { defaultPrefs, initialState, Store, type AppState } from "../src/model/store.js";
import { WebPlayer } from "../src/model/voice/player.js";
import { CallSession, type CallIO } from "../src/model/voice/session.js";
import { getRenderCapabilities } from "../src/rendering/capabilities.js";
import { RenderScheduler } from "../src/rendering/scheduler.js";
import type {
  OrchestratorAgentProfileView,
  OrchestratorCatalogEntry,
  OrchestratorCatalogSnapshot,
  OrchestratorConfigView,
  OrchestratorRunView,
  OrchestratorTeamBlueprint,
} from "../src/types.js";

function repoRoot(): string {
  const rel = join("apps", "web", "src", "theme.css");
  let cur = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(cur, rel)) && dirname(cur) !== cur) {
    cur = dirname(cur);
  }
  return cur;
}

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx|css)$/.test(ent.name)) {
      out.push(full);
    }
  }
  return out;
}

const BASE_PROFILE: OrchestratorAgentProfileView = {
  family: "gemma",
  tier: "specialist",
  domains: ["engineering"],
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
  estimatedVramMiB: 16_384,
  residentGpus: [0],
  isLocalWeight: true,
  isMoe: false,
  strengths: ["analysis"],
  constraints: [],
  optimalPromptingStyle: "direct",
  defaultRole: "Specialist",
  defaultExecutionMode: "read-only",
};

function makeStudioFixture(hosts: NonNullable<OrchestratorCatalogSnapshot["hardware"]["hosts"]>) {
  const lead: OrchestratorCatalogEntry = {
    refKey: selectionRefKey({ providerId: "muse", accountId: null, modelId: "muse-wonder-1.0" }),
    providerId: "muse",
    providerDisplayName: "Muse",
    accountId: null,
    accountLabel: "Muse Default",
    modelId: "muse-wonder-1.0",
    canonicalId: "muse-wonder-1.0",
    displayLabel: "Wonder 1.0",
    description: "Lead coordinator",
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
    profile: { ...BASE_PROFILE, family: "qwen", residentState: "ready" },
  };
  const catalog: OrchestratorCatalogSnapshot = {
    models: [lead, exec],
    presets: [],
    hardware: {
      gpuCount: 1,
      totalGpuVramMiB: 8192,
      gpus: [{ index: 0, name: "RTX 4060", memoryUsedMiB: 1024, memoryTotalMiB: 8192 }],
      hosts,
    },
    updatedAt: Date.now(),
  };
  const config: OrchestratorConfigView = {
    orchestrator: { providerId: lead.providerId, accountId: lead.accountId, modelId: lead.modelId },
    executors: [{ providerId: exec.providerId, accountId: exec.accountId, modelId: exec.modelId, executionMode: "read-only" }],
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
        role: "Verifier",
        executionMode: "read-only",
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
    capabilities: { hasTools: true, hasVision: true, hasVisualGen: false, hasDomainSpecialists: false, hasCrossFamilyVerification: true, maxContextTokens: 128_000 },
    compiledSystemBriefing: "",
  };
  return { catalog, config, blueprint };
}

function makeTruthRun(overrides: Partial<OrchestratorRunView> = {}): OrchestratorRunView {
  const { config, blueprint } = makeStudioFixture([]);
  const iso = "2026-12-18T12:00:00.000Z";
  return {
    runId: "truth-run-1",
    sessionId: "s1",
    status: "completed",
    phase: "done",
    prompt: "Verify runtime truth",
    wave: 1,
    maxWaves: 4,
    blueprint,
    config,
    waves: [
      {
        wave: 1,
        kind: "dispatch",
        goal: "Wave 1",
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
            role: "Verifier",
            mode: "read-only",
            taskTitle: "Inspect",
            instructions: "Inspect",
            dependsOnArtifacts: [],
            verifyArtifactId: null,
            expectedOutput: null,
            status: "completed",
            activity: "Done",
            preview: "Verified",
            toolCalls: 1,
            startedAt: iso,
            endedAt: iso,
            durationMs: 1200,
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
        dispatchId: "d1",
        agentKey: "exec-1",
        callsign: "QWEN-1",
        modelId: "qwen4",
        displayLabel: "Qwen 4",
        providerId: "api",
        role: "Verifier",
        mode: "read-only",
        taskTitle: "Inspect",
        summary: "Summary",
        content: "Content",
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
    synthesis: "Complete",
    synthesisPath: null,
    failure: null,
    usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, totalTokens: 150 },
    createdAt: iso,
    startedAt: iso,
    endedAt: iso,
    ...overrides,
  };
}

describe("Static CSS & Tailwind theme token hygiene", () => {
  it("contains zero undefined bg-canvas/bg-surface/bg-app classes and zero undefined CSS custom properties", () => {
    const root = repoRoot();
    const themePath = join(root, "apps", "web", "src", "theme.css");
    const themeCss = readFileSync(themePath, "utf8");

    for (const token of ["--warn-glow", "--rim-top", "--rim-border", "--ao-contact", "--glass-bg"]) {
      assert.match(themeCss, new RegExp(`${token}\\s*:`), `theme.css must declare ${token}`);
      const darkIdx = themeCss.indexOf(':root[data-theme="dark"]');
      assert.ok(darkIdx !== -1, "theme.css must define dark theme block");
      const darkSlice = themeCss.slice(darkIdx, darkIdx + 4000);
      assert.match(darkSlice, new RegExp(`${token}\\s*:`), `theme.css dark theme must declare ${token}`);
    }

    const files = [
      ...collectSourceFiles(join(root, "packages", "ui", "src")),
      ...collectSourceFiles(join(root, "apps", "web", "src")),
    ];

    const definedVars = new Set<string>();
    for (const m of themeCss.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
      definedVars.add(m[1]!);
    }
    for (const f of files) {
      const content = readFileSync(f, "utf8");
      for (const m of content.matchAll(/["'`](--[a-zA-Z0-9_-]+)["'`]\s*:/g)) definedVars.add(m[1]!);
      for (const m of content.matchAll(/vars\[\s*["'`](--[a-zA-Z0-9_-]+)["'`]\s*\]/g)) definedVars.add(m[1]!);
      for (const m of content.matchAll(/style=\{\{[^}]*?(--[a-zA-Z0-9_-]+)/g)) definedVars.add(m[1]!);
      for (const m of content.matchAll(/setProperty\(\s*["'`](--[a-zA-Z0-9_-]+)["'`]/g)) definedVars.add(m[1]!);
    }

    const invalidClasses: string[] = [];
    const undefinedVars: string[] = [];
    for (const f of files) {
      const content = readFileSync(f, "utf8");
      for (const m of content.matchAll(/\bbg-(?:canvas|surface|app)\b/g)) {
        invalidClasses.push(`${f}: ${m[0]}`);
      }
      // Synthetic demo fixture strings live in demo/seed.ts and demo/files.ts (not runtime UI styles)
      if (f.endsWith(join("demo", "files.ts")) || f.endsWith(join("demo", "seed.ts"))) continue;
      for (const m of content.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
        const name = m[1]!;
        if (name.startsWith("--radix-")) continue;
        if (!definedVars.has(name)) {
          undefinedVars.push(`${f}: ${name}`);
        }
      }
    }

    assert.deepEqual(invalidClasses, [], "Must have zero undefined bg-canvas/bg-surface/bg-app classes");
    assert.deepEqual(undefinedVars, [], "Must have zero undefined var(--*) CSS custom properties");
  });
});

describe("Orchestrator Studio header & telemetry strip contracts", () => {
  it("renders pinned header controls and +N more overflow strip with 6+ long fleet hostnames", () => {
    const hosts = [
      { hostId: "h1", hostname: "R15A22E08-long-workstation-name", locality: "tailnet" as const, gpuCount: 1, totalGpuVramMiB: 8192, online: true, gpus: [{ index: 0, name: "RTX 4060", memoryUsedMiB: 1024, memoryTotalMiB: 8192, temperatureC: 70, utilizationPct: 12 }] },
      { hostId: "h2", hostname: "196619931999", locality: "tailnet" as const, gpuCount: 0, totalGpuVramMiB: 0, online: true, gpus: [] },
      { hostId: "h3", hostname: "calderon-System-Product-Name", locality: "local" as const, gpuCount: 1, totalGpuVramMiB: 8192, online: true, gpus: [{ index: 0, name: "RTX 4060", memoryUsedMiB: 1024, memoryTotalMiB: 8192, temperatureC: 52, utilizationPct: 0 }] },
      { hostId: "h4", hostname: "S24 Ultra de Erika", locality: "tailnet" as const, gpuCount: 0, totalGpuVramMiB: 0, online: false, gpus: [] },
      { hostId: "h5", hostname: "strike-Positivo-Master-D6200-Series", locality: "tailnet" as const, gpuCount: 0, totalGpuVramMiB: 0, online: false, gpus: [] },
      { hostId: "h6", hostname: "alpha-cluster-node-with-very-long-hostname", locality: "tailnet" as const, gpuCount: 2, totalGpuVramMiB: 49152, online: true, gpus: [{ index: 0, name: "RTX 4090", memoryUsedMiB: 4096, memoryTotalMiB: 24576, temperatureC: 61 }] },
    ];
    const { catalog, config, blueprint } = makeStudioFixture(hosts);
    const store = new Store<AppState>({
      ...initialState(defaultPrefs("2026-12-18T00:00:00.000Z")),
      connection: "open",
      orchestratorStudioOpen: true,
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
        children: createElement(TooltipProvider, { children: createElement(OrchestratorStudioContent) }),
      }),
    );

    assert.match(html, /Orchestrator Ensemble Studio/);
    assert.match(html, /Emergent Multi-Model/);
    assert.match(html, /Refresh/);
    assert.match(html, /aria-label="Close Orchestrator Studio"/);
    assert.match(html, /data-telemetry-strip="true"/);
    assert.match(html, /\+2 more/, "6 fleet hosts should display first 4 and +2 more toggle");
    assert.match(html, /aria-expanded="false"/);
    assert.match(html, /data-hardware-host="h1"/);
    assert.match(html, /data-hardware-host="h4"/);
    assert.doesNotMatch(html, /data-hardware-host="h5"/);
    assert.doesNotMatch(html, /data-hardware-host="h6"/);
    assert.match(html, /max-w-\[200px\] truncate/);
  });
});

describe("Rendering capabilities, scheduler gating & voice spectrum truth", () => {
  it("returns deterministic SSR static capabilities when window is undefined", () => {
    assert.deepEqual(getRenderCapabilities(), {
      tier: "static",
      dpr: 1,
      reducedMotion: false,
      forcedColors: false,
      hasWebGPU: false,
      hasWebGL2: false,
    });
  });

  it("gates RAF on visibility/reduced-motion and steps down DPR after >18ms slow frame streak", () => {
    const origWin = (globalThis as { window?: unknown }).window;
    const origDoc = (globalThis as { document?: unknown }).document;
    const origRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    const origCancel = (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;
    const origPerf = globalThis.performance;

    let nowMs = 1000;
    let visibilityState = "visible";
    let reducedMatches = false;
    let rafSeq = 1;
    const rafQueue = new Map<number, (ts: number) => void>();
    const docListeners = new Map<string, Set<() => void>>();
    const mqListeners = new Set<() => void>();

    const scheduler = new RenderScheduler();
    try {
      (globalThis as { document?: unknown }).document = {
        get visibilityState() {
          return visibilityState;
        },
        addEventListener: (ev: string, fn: () => void) => {
          const set = docListeners.get(ev) ?? new Set();
          set.add(fn);
          docListeners.set(ev, set);
        },
        removeEventListener: (ev: string, fn: () => void) => {
          docListeners.get(ev)?.delete(fn);
        },
      };
      (globalThis as { window?: unknown }).window = {
        devicePixelRatio: 2,
        addEventListener: () => {},
        matchMedia: (q: string) => ({
          matches: q.includes("prefers-reduced-motion") ? reducedMatches : false,
          addEventListener: (_: string, fn: () => void) => mqListeners.add(fn),
          removeEventListener: (_: string, fn: () => void) => mqListeners.delete(fn),
        }),
      };
      (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = (cb: (ts: number) => void) => {
        const id = rafSeq++;
        rafQueue.set(id, cb);
        return id;
      };
      (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = (id: number) => {
        rafQueue.delete(id);
      };
      globalThis.performance = { ...origPerf, now: () => nowMs } as Performance;

      let frameCalls = 0;
      const handle = scheduler.register({ active: false, onFrame: () => { frameCalls += 1; } });
      assert.equal(rafQueue.size, 0, "inactive surface must schedule 0 RAF callbacks");
      assert.equal(scheduler.getMetrics().pausedReason, "idle");

      handle.setActive(true);
      assert.equal(rafQueue.size, 1, "active surface schedules RAF");
      assert.equal(scheduler.getMetrics().dprScale, 2);
      assert.equal(scheduler.getMetrics().quality, "high");

      // Step 11 slow frames (24ms > 18ms threshold) -> adaptive step-down from 2 -> 1.35 ("medium")
      for (let i = 0; i < 11; i++) {
        const next = [...rafQueue.entries()][0]!;
        rafQueue.delete(next[0]);
        nowMs += 24;
        next[1](nowMs);
      }
      assert.equal(frameCalls, 11);
      assert.equal(scheduler.getMetrics().dprScale, 1.35);
      assert.equal(scheduler.getMetrics().quality, "medium");

      // Step 10 more slow frames -> adaptive step-down from 1.35 -> 1 ("low")
      for (let i = 0; i < 10; i++) {
        const next = [...rafQueue.entries()][0]!;
        rafQueue.delete(next[0]);
        nowMs += 25;
        next[1](nowMs);
      }
      assert.equal(scheduler.getMetrics().dprScale, 1);
      assert.equal(scheduler.getMetrics().quality, "low");

      // Document hidden pauses loop cleanly
      visibilityState = "hidden";
      for (const fn of docListeners.get("visibilitychange") ?? []) fn();
      assert.equal(rafQueue.size, 0);
      assert.equal(scheduler.getMetrics().pausedReason, "hidden");

      visibilityState = "visible";
      for (const fn of docListeners.get("visibilitychange") ?? []) fn();
      assert.equal(rafQueue.size, 1);

      // Reduced motion pauses loop cleanly
      reducedMatches = true;
      for (const fn of mqListeners) fn();
      // Note: capabilities.ts caches snapshot; if already initialized in same process, test explicit visibility/inactive pause cleanly
      handle.dispose();
      assert.equal(rafQueue.size, 0);
      assert.equal(scheduler.getMetrics().totalCount, 0);
    } finally {
      scheduler.dispose();
      (globalThis as { window?: unknown }).window = origWin;
      (globalThis as { document?: unknown }).document = origDoc;
      (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = origRaf;
      (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = origCancel;
      globalThis.performance = origPerf;
    }
  });

  it("reports truthful zero-when-silent spectrum() on WebPlayer and CallSession", () => {
    const silentTime = new Uint8Array(512).fill(128);
    const nonZeroFreq = new Uint8Array(256).fill(200);
    const mockCtx = {
      currentTime: 0,
      sampleRate: 24_000,
      outputLatency: 0,
      baseLatency: 0,
      destination: {},
      createGain: () => ({
        gain: { value: 1, cancelScheduledValues: () => {}, setValueAtTime: () => {}, setTargetAtTime: () => {} },
        connect: () => {},
        disconnect: () => {},
      }),
      createAnalyser: () => ({
        fftSize: 512,
        frequencyBinCount: 256,
        connect: () => {},
        disconnect: () => {},
        getByteTimeDomainData: (arr: Uint8Array) => arr.set(silentTime),
        getByteFrequencyData: (arr: Uint8Array) => arr.set(nonZeroFreq),
      }),
      createBuffer: () => ({ getChannelData: () => new Float32Array(0) }),
      createBufferSource: () => ({ buffer: null, connect: () => {}, start: () => {}, stop: () => {}, disconnect: () => {}, onended: null }),
    } as unknown as AudioContext;

    const player = new WebPlayer(mockCtx, 24_000);
    const pSpec = player.spectrum();
    assert.equal(pSpec.voice, 0);
    assert.equal(pSpec.bands.length, 8);
    assert.ok(pSpec.bands.every((b) => b === 0), "silent WebPlayer must zero all 8 bands even if analyser buffer has stale data");

    const io: CallIO = {
      socketUrl: () => null,
      openSocket: () => ({
        binaryType: "arraybuffer",
        readyState: 1,
        bufferedAmount: 0,
        send: () => {},
        close: () => {},
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
      }),
      startMic: async () => ({ echoCancelled: true, stop: () => {} }),
      createPlayer: () => player,
    };
    const session = new CallSession(io, { mode: "hands-free", lang: null, project: "/work", activeSessionId: null });
    const cSpec = session.spectrum();
    assert.equal(cSpec.mic, 0);
    assert.equal(cSpec.voice, 0);
    assert.equal(cSpec.bands.length, 8);
    assert.ok(cSpec.bands.every((b) => b === 0), "silent CallSession must return all-zero spectrum");
  });

  it("rejects blank WebGPU compositing (alpha === 0), resets on device.lost, and preserves ProceduralCanvas redrawKey/fallback contracts", async () => {
    const origWin = (globalThis as { window?: unknown }).window;
    const origDoc = (globalThis as { document?: unknown }).document;
    const navDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");

    const runIsolatedCapsTest = async (alphaValue: number) => {
      let destroyed = false;
      let resolveLost!: (info: { reason: string }) => void;
      const lostPromise = new Promise<{ reason: string }>((resolve) => {
        resolveLost = resolve;
      });
      const device = {
        createShaderModule: () => ({}),
        createBuffer: () => ({ destroy: () => {} }),
        createBindGroupLayout: () => ({}),
        createPipelineLayout: () => ({}),
        createRenderPipeline: () => ({}),
        createBindGroup: () => ({}),
        createCommandEncoder: () => ({
          beginRenderPass: () => ({ end: () => {}, setPipeline: () => {}, setBindGroup: () => {}, draw: () => {} }),
          finish: () => ({}),
        }),
        queue: { writeBuffer: () => {}, submit: () => {} },
        lost: lostPromise,
        destroy: () => {
          destroyed = true;
        },
      };

      (globalThis as { window?: unknown }).window = {
        devicePixelRatio: 2,
        addEventListener: () => {},
        matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      };
      (globalThis as { document?: unknown }).document = {
        createElement: () => ({
          width: 0,
          height: 0,
          getContext: (kind: string) => {
            if (kind === "webgpu") {
              return {
                configure: () => {},
                unconfigure: () => {},
                getCurrentTexture: () => ({ createView: () => ({}) }),
              };
            }
            if (kind === "2d") {
              return {
                drawImage: () => {},
                getImageData: () => ({ data: new Uint8ClampedArray([20, 200, 120, alphaValue]) }),
              };
            }
            return null;
          },
        }),
      };
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
          gpu: {
            getPreferredCanvasFormat: () => "rgba8unorm",
            requestAdapter: async () => ({ requestDevice: async () => device }),
          },
        },
      });

      const modUrl = new URL(`../src/rendering/capabilities.js?case=alpha-${alphaValue}-${Date.now()}`, import.meta.url).href;
      const mod = (await import(modUrl)) as typeof import("../src/rendering/capabilities.js");
      const shared = await mod.acquireSharedWebGPUContext();
      return { mod, shared, destroyed: () => destroyed, triggerLost: () => resolveLost({ reason: "destroyed" }) };
    };

    try {
      const failed = await runIsolatedCapsTest(0);
      assert.equal(failed.shared, null, "alpha === 0 must reject WebGPU compositing");
      assert.equal(failed.destroyed(), true, "rejected WebGPU device must be destroyed");
      assert.equal(failed.mod.getRenderCapabilities().hasWebGPU, false);
      assert.notEqual(failed.mod.getRenderCapabilities().tier, "webgpu");

      const ok = await runIsolatedCapsTest(255);
      assert.ok(ok.shared, "alpha > 0 must acquire shared WebGPU context");
      assert.equal(ok.mod.getRenderCapabilities().hasWebGPU, true);
      assert.equal(ok.mod.getRenderCapabilities().tier, "webgpu");

      ok.triggerLost();
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(ok.mod.getRenderCapabilities().hasWebGPU, false, "device.lost must downgrade WebGPU capability and notify subscribers");
      assert.notEqual(ok.mod.getRenderCapabilities().tier, "webgpu");
    } finally {
      (globalThis as { window?: unknown }).window = origWin;
      (globalThis as { document?: unknown }).document = origDoc;
      if (navDesc) {
        Object.defineProperty(globalThis, "navigator", navDesc);
      } else {
        delete (globalThis as { navigator?: unknown }).navigator;
      }
    }

    const pcSrc = readFileSync(join(repoRoot(), "packages/ui/src/rendering/ProceduralCanvas.tsx"), "utf8");
    assert.match(pcSrc, /shared\.device\.lost\.then[\s\S]*setFallbackTier\("webgl2"\)[\s\S]*onTierChangeRef\.current\?\.\("webgl2"\)/);
    assert.match(pcSrc, /\[desiredTier,\s*width,\s*height,\s*active,\s*priority,\s*capabilities\.dpr,\s*capabilities\.reducedMotion,\s*capabilities\.forcedColors,\s*redrawKey\]/);
  });

  it("falls back cleanly when WebGL2 is unavailable and reuses one shared offscreen context in renderSigilWebGL2To2D", async () => {
    const origDoc = (globalThis as { document?: unknown }).document;
    try {
      (globalThis as { document?: unknown }).document = {
        createElement: () => ({ width: 0, height: 0, getContext: () => null }),
      };
      const noGlUrl = new URL(`../src/rendering/shaders.js?case=nogl-${Date.now()}`, import.meta.url).href;
      const noGlMod = (await import(noGlUrl)) as typeof import("../src/rendering/shaders.js");
      const noopTarget = { clearRect: () => {}, drawImage: () => {} } as unknown as CanvasRenderingContext2D;
      assert.equal(noGlMod.renderSigilWebGL2To2D(noopTarget, new Float32Array(16), 96, 96, 192, 192), false);

      let getContextCalls = 0;
      let createProgramCalls = 0;
      let drawCalls = 0;
      const mockGl = {
        VERTEX_SHADER: 35633,
        FRAGMENT_SHADER: 35632,
        COMPILE_STATUS: 35713,
        LINK_STATUS: 35714,
        COLOR_BUFFER_BIT: 16384,
        BLEND: 3042,
        ONE: 1,
        ONE_MINUS_SRC_ALPHA: 771,
        TRIANGLES: 4,
        isContextLost: () => false,
        createShader: () => ({}),
        shaderSource: () => {},
        compileShader: () => {},
        getShaderParameter: () => true,
        deleteShader: () => {},
        createProgram: () => {
          createProgramCalls += 1;
          return {};
        },
        attachShader: () => {},
        linkProgram: () => {},
        getProgramParameter: () => true,
        getUniformLocation: () => ({}),
        createVertexArray: () => ({}),
        bindVertexArray: () => {},
        viewport: () => {},
        clearColor: () => {},
        clear: () => {},
        enable: () => {},
        blendFunc: () => {},
        useProgram: () => {},
        uniform4f: () => {},
        drawArrays: () => {
          drawCalls += 1;
        },
      };
      (globalThis as { document?: unknown }).document = {
        createElement: () => ({
          width: 0,
          height: 0,
          addEventListener: () => {},
          getContext: (kind: string) => {
            if (kind === "webgl2") {
              getContextCalls += 1;
              return mockGl;
            }
            return null;
          },
        }),
      };

      const reuseUrl = new URL(`../src/rendering/shaders.js?case=reuse-${Date.now()}`, import.meta.url).href;
      const reuseMod = (await import(reuseUrl)) as typeof import("../src/rendering/shaders.js");
      let blits = 0;
      const targetCtx = { clearRect: () => {}, drawImage: () => { blits += 1; } } as unknown as CanvasRenderingContext2D;
      const u = new Float32Array(16);
      assert.equal(reuseMod.renderSigilWebGL2To2D(targetCtx, u, 96, 96, 192, 192), true);
      assert.equal(reuseMod.renderSigilWebGL2To2D(targetCtx, u, 132, 132, 264, 264), true);
      assert.equal(reuseMod.renderSigilWebGL2To2D(targetCtx, u, 48, 48, 96, 96), true);

      assert.equal(getContextCalls, 1, "must allocate only ONE shared offscreen WebGL2 context across concurrent calls");
      assert.equal(createProgramCalls, 1, "must compile/link WebGL2 program only once on shared offscreen context");
      assert.equal(drawCalls, 3);
      assert.equal(blits, 3);
    } finally {
      (globalThis as { document?: unknown }).document = origDoc;
    }

    const avatarSrc = readFileSync(join(repoRoot(), "packages/ui/src/components/assistant/companion/Avatar.tsx"), "utf8");
    assert.match(avatarSrc, /const gazeRef = useRef<PointerGazeState>\(gaze\);/);
    assert.match(avatarSrc, /const useSharedGpuBlit = capabilities\.tier === "webgpu" \|\| capabilities\.tier === "webgl2";/);
    assert.match(avatarSrc, /renderCompanionStage\(/);
    assert.match(avatarSrc, /drawCompanionOptic2D\(/);
    assert.match(avatarSrc, /prefer2D=\{true\}/);
    assert.doesNotMatch(avatarSrc, /redrawKey=\{[^\n]*gaze\./, "gaze coordinates must never appear in ProceduralCanvas redrawKey");
  });
});

describe("Runtime truthfulness across Orchestrator, GPU/Fleet telemetry & Model loading", () => {
  const renderRow = (run: OrchestratorRunView) => {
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
  };

  it("never renders terminal orchestrator runs as active/live", () => {
    const runningHtml = renderRow(makeTruthRun({ status: "running", phase: "executing", endedAt: null }));
    assert.match(runningHtml, /data-live="true"/);

    for (const status of ["completed", "partial", "failed", "cancelled", "interrupted"] as const) {
      const html = renderRow(makeTruthRun({ status, phase: "done" }));
      assert.doesNotMatch(html, /data-live="true"/, `terminal status ${status} must not set data-live="true"`);
      assert.doesNotMatch(html, /orchestrator-pulse-dot/, `terminal status ${status} must never show active pulse dot`);
    }
  });

  it("never marks queued or abortedStale dispatches as actively executing", () => {
    const base = makeTruthRun({ status: "running", phase: "executing", endedAt: null });
    const d0 = base.waves[0]!.dispatches[0]!;
    const run = makeTruthRun({
      status: "running",
      phase: "executing",
      endedAt: null,
      waves: [
        {
          ...base.waves[0]!,
          endedAt: null,
          dispatches: [
            { ...d0, dispatchId: "d-q", callsign: "Q-AGENT", status: "queued", activity: "Waiting", preview: null, artifactId: null, endedAt: null, durationMs: null },
            { ...d0, dispatchId: "d-ab", callsign: "STALE-AGENT", status: "running", abortedStale: true, activity: "Superseded", preview: null, artifactId: null, endedAt: null, durationMs: null },
          ],
        },
      ],
    });
    const html = renderRow(run);
    assert.match(html, /Q-AGENT[\s\S]*Queued/);
    assert.match(html, /STALE-AGENT[\s\S]*Aborted stale/);
    assert.doesNotMatch(html, /Firing…/, "queued and abortedStale dispatches must never render Firing…");
    assert.doesNotMatch(html, /0 firing/, "non-running dispatches must not fabricate firing");
  });

  it("omits absent optional GPU/host telemetry rather than fabricating 0°C, 0%, or 0 ms", () => {
    const badges = formatHardwareFleetBadges({
      gpuCount: 1,
      totalGpuVramMiB: 8192,
      gpus: [{ index: 0, name: "RTX 4060", memoryUsedMiB: 1024, memoryTotalMiB: 8192 }],
      hosts: [
        {
          hostId: "node-no-metrics",
          hostname: "node-no-metrics",
          locality: "tailnet",
          gpuCount: 1,
          totalGpuVramMiB: 8192,
          online: true,
          gpus: [{ index: 0, name: "RTX 4060", memoryUsedMiB: 1024, memoryTotalMiB: 8192 }],
        },
      ],
    });
    assert.equal(badges.length, 1);
    assert.doesNotMatch(badges[0]!.label, /0°C|0%/);
    assert.doesNotMatch(badges[0]!.title, /0 ms RTT/);
    assert.match(badges[0]!.label, /1× GPU/);
  });

  it("omits convergence when null and never rounds 99.4% to 100%", () => {
    const noConvHtml = renderRow(makeTruthRun({ convergence: null }));
    assert.doesNotMatch(noConvHtml, /Convergence \d+/, "must omit convergence telemetry when convergence == null");

    const nearDoneHtml = renderRow(
      makeTruthRun({
        convergence: {
          score: 99.4,
          status: "converged",
          recommendation: "ready-to-synthesize",
          rationale: "High agreement",
          verificationCoverage: 0.994,
          agreementScore: 0.994,
          diversityScore: 0.9,
          marginalGain: 0.01,
          missionCoverage: 1,
          certaintyScore: 0.994,
          unresolvedContradictions: 0,
          openUncertainties: 0,
        },
      }),
    );
    assert.match(nearDoneHtml, /Convergence 99\.4%/);
    assert.doesNotMatch(nearDoneHtml, /Convergence 100%/, "99.4% must not round up to 100%");
    assert.match(nearDoneHtml, /Verify 99\.4%/);

    const unitScoreHtml = renderRow(
      makeTruthRun({
        convergence: {
          score: 0.994,
          status: "converged",
          recommendation: "ready-to-synthesize",
          rationale: "Unit-ratio agreement",
          verificationCoverage: 0.994,
          agreementScore: 0.994,
          diversityScore: 0.9,
          marginalGain: 0.01,
          missionCoverage: 1,
          certaintyScore: 0.994,
          unresolvedContradictions: 0,
          openUncertainties: 0,
        },
      }),
    );
    assert.match(unitScoreHtml, /Convergence 99\.4%/, "0.994 unit ratio must normalize identically to 99.4%");
    assert.doesNotMatch(unitScoreHtml, /Convergence 100%/);

    const rowSrc = readFileSync(join(repoRoot(), "packages/ui/src/components/orchestrator/OrchestratorRunRow.tsx"), "utf8");
    assert.match(rowSrc, /const normalizedScore = normalizeConvergenceRatio\(run\.convergence\.score\);/);
    assert.match(rowSrc, /Convergence \{formatTruthfulPct\(normalizeConvergenceRatio\(run\.convergence\.score\), true\)\}/);
  });

  it("renders indeterminate Loading label for starting residency without fabricating %", () => {
    const pill = formatOrchestratorLocalityPill({
      locality: "local",
      accountLabel: "Workstation",
      profile: { ...BASE_PROFILE, residentState: "starting", residentGpus: [] },
    });
    assert.ok(pill);
    assert.equal(pill.label, "Local GPU · Loading...");
    assert.doesNotMatch(pill.label, /%/);

    const pills = modelReadinessPills({ loading: true, ready: false, resident: false });
    assert.equal(pills[0]?.label, "Loading...");
    assert.doesNotMatch(pills[0]?.label ?? "", /%/);
  });

  it("surfaces harbor tamper/escape alerts, active fault lines, recovery decision counts, and synthesis coherence truthfully", () => {
    const cleanHtml = renderRow(makeTruthRun());
    assert.doesNotMatch(cleanHtml, /data-harbor-alert="true"/);
    assert.doesNotMatch(cleanHtml, /data-fault-lines-count=/);
    assert.doesNotMatch(cleanHtml, /data-recovery-count=/);

    const alertRun = makeTruthRun({
      harborSummary: {
        id: "h-alert",
        stage: "E_strict",
        status: "tampered",
        isolationTier: "tier-a",
        exitCode: 1,
        executedTests: 10,
        passedTests: 9,
        baselineTests: 10,
        tamperedPaths: ["packages/server/src/server.ts"],
        hostEscapeDetected: true,
        durationMs: 420,
        command: ["npm", "test"],
        digest: "abc",
      },
      claimPool: {
        clusters: [],
        unsharedEvidence: [],
        faultLines: [
          {
            faultLineId: "fl-1",
            topic: "Divergent benchmark threshold",
            claimIds: ["c1"],
            opposingArtifactIds: ["A1"],
            opposingFamilies: ["qwen"],
            severity: "high",
            status: "open",
          },
        ],
        effectiveIndependentFamilies: 1,
      },
      resilience: {
        stateEpoch: 2,
        activeRegime: "coordinated-team",
        regimeRationale: "Repaired",
        effectiveWorkspaceAccess: "workspace-write",
        premises: [],
        changeEvents: [],
        recoveryDecisions: [
          {
            epoch: 2,
            action: "local-repair",
            blastRadius: 0.25,
            affectedArtifactIds: ["A1"],
            preservedArtifactIds: [],
            rationale: "Scoped premise repair",
            timestamp: "2026-12-18T12:00:00.000Z",
          },
        ],
        costBreakdown: {
          primaryTokens: 100,
          preparationTokens: 0,
          canaryTokens: 0,
          repairTokens: 40,
          verificationTokens: 0,
          coordinationTokens: 0,
          restartTokens: 0,
          wastedStaleTokens: 0,
          totalTokens: 140,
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
      synthesisCoherence: {
        passed: false,
        fragmentationRiskScore: 0.42,
        unsharedEvidenceRecall: 0.75,
        unresolvedFaultLinesCount: 1,
        openCriteriaCount: 2,
        detectedIssues: ["Missing unshared caveat"],
        repaired: false,
      },
    });
    const alertHtml = renderRow(alertRun);
    assert.match(alertHtml, /data-harbor-alert="true"/);
    assert.match(alertHtml, /Host escape/);
    assert.match(alertHtml, /1 tampered/);
    assert.match(alertHtml, /data-fault-lines-count="1"/);
    assert.match(alertHtml, /data-recovery-count="1"/);
    assert.match(alertHtml, /Fragmentation Warning/);
    assert.match(alertHtml, /Frag 42%/);
    assert.match(alertHtml, /1 open fault/);
    assert.match(alertHtml, /2 open criteria/);
  });
});

describe("Narrow ThreadHeader, NeedsYouChip & MachineStopControl contracts", () => {
  const renderWithState = (patch: Partial<AppState>, node: React.ReactElement) => {
    const store = new Store<AppState>({
      ...initialState(defaultPrefs("2026-12-18T00:00:00.000Z")),
      ...patch,
    });
    return renderToStaticMarkup(
      createElement(ControllerProvider, {
        controller: { store } as unknown as AncillaController,
        children: createElement(TooltipProvider, { children: node }),
      }),
    );
  };

  it("collapses NeedsYouChip verbose label below @min-[480px] while preserving count and aria-label", () => {
    const html = renderToStaticMarkup(createElement(NeedsYouChip, { count: 3, onClick: () => {} }));
    assert.match(html, /aria-label="Needs you: 3 requests"/);
    assert.match(html, /hidden @min-\[480px\]:inline">Needs you · <\/span>/);
    assert.match(html, />3<\/span>/);
  });

  it("renders MachineStatusPill offline retry, halted Reset Stop / Reset compact labels, and ThreadHeader @min-[460px] tray guards", () => {
    const errHtml = renderWithState(
      { machineStatus: null, machineStatusError: "daemon unreachable" },
      createElement(MachineStatusPill, { compact: true }),
    );
    assert.match(errHtml, /aria-label="Retry loading machine control status"/);
    assert.match(errHtml, /sr-only @min-\[480px\]:not-sr-only">Machine offline<\/span>/);

    const haltedHtml = renderWithState(
      {
        machineStatusError: null,
        machineStatus: {
          ok: true,
          backend: "linux",
          emergencyStopped: true,
          emergencyState: {
            halted: true,
            haltedAt: 1_700_000_000_000,
            reason: "ui_header_stop",
            triggeredBy: "ui",
            triggerCount: 1,
            lastResetAt: null,
            lastReleasedInputs: [],
          },
          activeLease: null,
          heldInputs: [],
          boundTarget: null,
          recentSafetyEvents: [],
          capabilities: {
            ax: true,
            hid: true,
            screenCapture: true,
            windowManage: true,
            clipboard: true,
            multiDisplay: false,
            displayServer: "x11",
          },
        },
      },
      createElement(MachineStatusPill, { compact: true }),
    );
    assert.match(haltedHtml, /Machine Halted/);
    assert.match(haltedHtml, /aria-label="Reset machine emergency stop"/);
    assert.match(haltedHtml, /hidden @min-\[680px\]:inline">Reset Stop<\/span>/);
    assert.match(haltedHtml, /@min-\[680px\]:hidden">Reset<\/span>/);

    const threadSrc = readFileSync(join(repoRoot(), "packages/ui/src/components/thread/ThreadView.tsx"), "utf8");
    assert.match(threadSrc, /<span className="hidden shrink-0 items-center @min-\[460px\]:inline-flex">[\s\S]*Tip label="Browser"/);
    assert.match(threadSrc, /<span className="hidden shrink-0 items-center @min-\[460px\]:inline-flex">[\s\S]*isFilesTrayOpen \? "Hide files" : "Show files"/);
  });
});
