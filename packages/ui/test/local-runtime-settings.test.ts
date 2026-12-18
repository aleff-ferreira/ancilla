import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { LocalRuntimeStatusView, LocalRuntimeUpdateCheckView } from "../src/client.js";
import { LocalRuntimeSection, type LocalRuntimeSectionProps } from "../src/components/settings/ProvidersSettings.js";
import { TooltipProvider } from "../src/components/ui/overlays.js";

function sampleStatus(overrides: Partial<LocalRuntimeStatusView> = {}): LocalRuntimeStatusView {
  return {
    enabled: true,
    hfCacheDir: "/home/calderon/.cache/huggingface/hub",
    hardware: {
      hostname: "calderon-workstation",
      platform: "linux",
      arch: "x64",
      cpuCount: 64,
      totalMemoryMiB: 131072,
      freeMemoryMiB: 96000,
      gpus: [
        { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 23040, memoryTotalMiB: 24564, utilizationPct: 4, temperatureC: 48 },
        { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 15360, memoryTotalMiB: 24564, utilizationPct: 2, temperatureC: 44 },
      ],
    },
    llamaBinary: {
      available: true,
      path: "/home/calderon/.unsloth/llama.cpp/build/bin/llama-server",
      source: "local-install",
      channel: "stable",
      version: "1.1.0-dev (build 12966)",
      buildNumber: 12966,
      accelerator: "cuda",
      devices: [
        { id: "CUDA0", description: "RTX 4090" },
        { id: "CUDA1", description: "RTX 4090" },
      ],
    },
    pythonRuntime: {
      available: true,
      path: "/home/calderon/.local/opt/cellgemma/.venv/bin/python",
      source: "ancilla-venv",
      torchVersion: "2.11.0+cu128",
      transformersVersion: "5.25.0",
      cudaAvailable: true,
      supportsGemma4: true,
    },
    config: {
      enabled: true,
      channel: "stable",
      llamaServerPath: null,
      pythonPath: null,
      hfCacheDir: null,
      idleUnloadSeconds: 1800,
      keepKvOnUnload: true,
      cohostPolicy: "auto",
    },
    models: [
      {
        id: "qwen4-uncensored",
        canonicalId: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF",
        aliasFor: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF:AD-Q4_K_M",
        displayName: "qwen4-uncensored",
        description: "Alias for AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF:AD-Q4_K_M · 64K ctx · 35.9 GiB · vision",
        backend: "llama.cpp",
        quantization: "AD-Q4_K_M",
        sizeBytes: 38_579_000_000,
        contextLength: 65536,
        isMoe: true,
        hasVision: true,
        hasMtp: false,
        supportsTools: true,
        isConversational: true,
      },
      {
        id: "cellgemma",
        canonicalId: "google/cellgemma-e4b",
        aliasFor: "google/cellgemma-e4b",
        displayName: "cellgemma",
        description: "Alias for google/cellgemma-e4b · 16K ctx · 14.4 GiB",
        backend: "transformers",
        sizeBytes: 15_460_000_000,
        contextLength: 16384,
        isMoe: false,
        hasVision: false,
        hasMtp: false,
        supportsTools: false,
        isConversational: false,
      },
    ],
    instances: [
      {
        instanceId: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF@65536@gpu:0",
        modelId: "qwen4-uncensored",
        canonicalId: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF",
        aliases: ["qwen4-uncensored", "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF"],
        backend: "llama.cpp",
        port: 41234,
        pid: 12345,
        gpuIds: [0],
        contextLength: 65536,
        parallelSlots: 2,
        kvCacheType: "q8_0",
        estimatedVramMiB: 22500,
        status: "ready",
        startedAt: 1000,
        lastUsedAt: 2000,
        activeRequests: 0,
      },
    ],
    updatedAt: 3000,
    ...overrides,
  };
}

function renderSection(props: Partial<LocalRuntimeSectionProps> = {}): string {
  const fullProps: LocalRuntimeSectionProps = {
    localRt: sampleStatus(),
    busy: null,
    note: null,
    updateInfo: null,
    gpuPickByModel: {},
    customBinDraft: "",
    onGpuPickChange: () => {},
    onCustomBinDraftChange: () => {},
    onScan: () => {},
    onCheckUpdates: () => {},
    onInstallUpdate: () => {},
    onLoadModel: () => {},
    onUnloadModel: () => {},
    onCohostPolicyChange: () => {},
    onChannelChange: () => {},
    onSaveCustomBinary: () => {},
    onClearCustomBinary: () => {},
    ...props,
  };
  return renderToStaticMarkup(
    createElement(TooltipProvider, {
      children: createElement(LocalRuntimeSection, fullProps),
    }),
  );
}

describe("LocalRuntimeSection settings UI", () => {
  it("renders multi-GPU status, resident instances, model load/unload controls, and runtime channel picker", () => {
    const html = renderSection();
    assert.match(html, /Local inference runtime \(built-in\)/);
    assert.match(html, /CUDA · b12966/);
    assert.match(html, /Transformers 5\.25\.0/);
    assert.match(html, /GPU 0: RTX 4090/);
    assert.match(html, /GPU 1: RTX 4090/);
    assert.match(html, /Resident GPU instances/);
    assert.match(html, /22\.0 GB · 64K eff ctx · 2 slots · :41234/);
    assert.match(html, /Loaded · GPU 0/);
    assert.match(html, /Cold \(auto-loads\)/);
    assert.match(html, /cellgemma/);
    assert.match(html, /Stable \(pinned\)/);
    assert.match(html, /Auto co-host \(preserve KV\)/);
    assert.match(html, /Rescan cache/);
    assert.match(html, /Check updates/);
    assert.match(html, /Unload all/);
  });

  it("renders custom binary override input when custom channel is selected", () => {
    const html = renderSection({
      localRt: sampleStatus({
        config: {
          ...sampleStatus().config,
          channel: "custom",
          llamaServerPath: "/opt/llama/llama-server",
        },
      }),
      customBinDraft: "/opt/llama/llama-server",
    });
    assert.match(html, /Custom llama-server binary path/);
    assert.match(html, /\/opt\/llama\/llama-server/);
    assert.match(html, /Save path/);
    assert.match(html, /Clear/);
  });

  it("renders release link and Install button when an update is available", () => {
    const updateInfo: LocalRuntimeUpdateCheckView = {
      ok: true,
      channel: "stable",
      currentVersion: "1.1.0-dev (build 12966)",
      currentBuild: 12966,
      pinnedTag: "b13097",
      latestTag: "b13097",
      latestBuild: 13097,
      updateAvailable: true,
      recommendedAssetName: "llama-b13097-bin-ubuntu-cuda-13.5-x64.tar.gz",
      recommendedAssetUrl: "https://github.com/ggml-org/llama.cpp/releases/download/b13097/llama-b13097-bin-ubuntu-cuda-13.5-x64.tar.gz",
      releaseUrl: "https://github.com/ggml-org/llama.cpp/releases/tag/b13097",
      accelerator: "cuda",
    };
    const html = renderSection({ updateInfo, note: "Update available: b13097" });
    assert.match(html, /llama-b13097-bin-ubuntu-cuda-13\.5-x64\.tar\.gz/);
    assert.match(html, /Install b13097/);
    assert.match(html, /Update available: b13097/);
  });

  it("renders loading, busy, queued, and fit-adjusted context readiness pills", () => {
    const html = renderSection({
      localRt: sampleStatus({
        queueDepth: 2,
        instances: [
          {
            instanceId: "inst-1",
            modelId: "qwen4",
            canonicalId: "unsloth/Qwen3.5-35B-A3B-GGUF",
            aliases: [],
            backend: "llama.cpp",
            port: 41234,
            pid: 9999,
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
            activeRequests: 2,
            sharedSibling: true,
          },
          {
            instanceId: "inst-2",
            modelId: "cellgemma",
            canonicalId: "unsloth/CellGemma-27B",
            aliases: [],
            backend: "transformers",
            port: 41235,
            pid: 9998,
            gpuIds: [1],
            contextLength: 8192,
            effectiveContextLength: 8192,
            parallelSlots: 1,
            estimatedVramMiB: 18432,
            status: "starting",
            startedAt: 1500,
            lastUsedAt: 1500,
            activeRequests: 0,
          },
        ],
      }),
    });
    assert.match(html, /2 queued/);
    assert.match(html, /Busy \(2 active\)/);
    assert.match(html, /Loading\.\.\./);
    assert.match(html, /Shared/);
    assert.match(html, /32K eff ctx \(fit from 64K\)/);
  });
});
