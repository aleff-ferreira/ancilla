import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  collectLocalHardware,
  parseNvidiaSmiCsv,
  type FleetExecFn,
  type FleetGpuInfo,
  type FleetHardwareSummary,
  type FleetModelDetails,
  type FleetModelServer,
} from "../companion/fleet.js";
import {
  buildRuntimeSpawnEnv,
  checkLlamaRuntimeUpdates,
  discoverLlamaServerBinary,
  discoverPythonTransformersRuntime,
  installLlamaRuntimeChannel,
  parseCudaVisibleDevicesEnv,
  type ResolvedLlamaBinary,
  type ResolvedPythonRuntime,
  type RuntimeExecFn,
  type RuntimeInstallResult,
  type RuntimeUpdateCheckResult,
} from "./binary.js";
import {
  discoveredModelToFleetDetails,
  readLocalRuntimeConfig,
  resolveHfHubCacheDir,
  scanLocalModelCatalog,
  writeLocalRuntimeConfig,
  type CohostPolicy,
  type DiscoveredLocalModel,
  type LocalModelBackend,
  type LocalModelLoadSettings,
  type LocalRuntimeConfig,
} from "./catalog.js";
import { ensureHfWorkerScript } from "./hfWorker.js";

const SLOT_FILENAME_RE = /^[A-Za-z0-9._-]{1,120}$/;
const DEFAULT_LOAD_TIMEOUT_MS = 180_000;
export const VRAM_SAFETY_MARGIN_MIB = 1536;
export const MIN_LLAMA_FIT_FREE_VRAM_MIB = 6_144;
const MIN_SINGLE_GPU_MOE_FREE_MIB = 16_384;
export const GPU_THERMAL_THRESHOLD_C = 80;
const HARDWARE_CACHE_TTL_MS = 1_750;

const execFileAsync = promisify(execFile);
const defaultRuntimeFleetExec: FleetExecFn = (file, args, options) => execFileAsync(file, args, options);

function parseFiniteMetric(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw.trim());
  return Number.isFinite(n) ? n : null;
}

function parseNvidiaSmiCsvWithUuids(csvText: string): {
  gpus: FleetGpuInfo[];
  uuidByIndex: Map<number, string>;
} {
  const gpus: FleetGpuInfo[] = [];
  const uuidByIndex = new Map<number, string>();
  for (const rawLine of csvText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(",").map((p) => p.trim());
    if (parts.length < 7 || !/^(?:GPU|MIG)-[A-Za-z0-9._/-]+$/i.test(parts[1] ?? "")) {
      continue;
    }
    const index = parseFiniteMetric(parts[0]);
    const uuid = parts[1];
    const name = parts[2];
    const memoryUsedMiB = parseFiniteMetric(parts[3]);
    const memoryTotalMiB = parseFiniteMetric(parts[4]);
    const utilizationPct = parseFiniteMetric(parts[5]);
    const temperatureC = parseFiniteMetric(parts[6]);
    const powerDrawW = parseFiniteMetric(parts[7]);
    if (
      index === null ||
      !uuid ||
      !name ||
      memoryUsedMiB === null ||
      memoryTotalMiB === null ||
      utilizationPct === null ||
      temperatureC === null
    ) {
      continue;
    }
    const idx = Math.trunc(index);
    uuidByIndex.set(idx, uuid);
    gpus.push({
      index: idx,
      name,
      memoryUsedMiB: Math.round(memoryUsedMiB),
      memoryTotalMiB: Math.round(memoryTotalMiB),
      utilizationPct: Math.round(utilizationPct),
      temperatureC: Math.round(temperatureC),
      ...(powerDrawW !== null ? { powerDrawW: Math.round(powerDrawW * 10) / 10 } : {}),
    });
  }
  if (gpus.length > 0) {
    return { gpus, uuidByIndex };
  }
  return {
    gpus: parseNvidiaSmiCsv(csvText),
    uuidByIndex: new Map<number, string>(),
  };
}

function matchesCudaVisibleToken(gpuIndex: number, gpuUuid: string | undefined, token: string): boolean {
  if (/^\d+$/.test(token)) {
    return gpuIndex === Number.parseInt(token, 10);
  }
  if (!gpuUuid) return false;
  const normUuid = gpuUuid.trim().toLowerCase();
  const normTok = token.trim().toLowerCase();
  if (!normTok) return false;
  if (normUuid === normTok) return true;
  if ((normTok.startsWith("gpu-") || normTok.startsWith("mig-")) && normTok.length >= 8) {
    return normUuid.startsWith(normTok);
  }
  return false;
}

export interface ResidentInstanceSnapshot {
  instanceId: string;
  modelId: string;
  canonicalId: string;
  aliases: string[];
  backend: LocalModelBackend;
  port: number;
  pid: number | null;
  gpuIds: number[];
  contextLength: number;
  parallelSlots: number;
  kvCacheType?: string;
  estimatedVramMiB: number;
  status: "starting" | "ready" | "stopping";
  startedAt: number;
  lastUsedAt: number;
  activeRequests: number;
  slotSavePath?: string;
  logTail: string[];
}

export interface LocalRuntimeStatusSnapshot {
  enabled: boolean;
  hfCacheDir: string;
  hardware: FleetHardwareSummary;
  llamaBinary: ResolvedLlamaBinary;
  pythonRuntime: ResolvedPythonRuntime;
  config: LocalRuntimeConfig;
  models: DiscoveredLocalModel[];
  instances: ResidentInstanceSnapshot[];
  updatedAt: number;
  sampledAt?: number;
}

export interface GpuPlacementPlan {
  gpuIds: number[];
  evictIds: string[];
  fitMode: "on" | "off";
  estimatedVramMiB: number;
  conflictReason?: string;
  blockedByStarting?: boolean;
}

export interface LoadModelOptions {
  gpuIds?: number[] | null;
  contextLength?: number;
  parallelSlots?: number;
  kvCacheType?: "f16" | "q8_0" | "q4_0";
  keepExisting?: boolean;
  /** Atomically acquires an active request lease before returning so the instance cannot be evicted or reaped in the gap. */
  acquireLease?: boolean;
}

interface ResidentInstanceInternal {
  instanceId: string;
  modelId: string;
  canonicalId: string;
  aliases: Set<string>;
  backend: LocalModelBackend;
  port: number;
  apiKey: string;
  apiKeyFile?: string;
  child: ChildProcess;
  gpuIds: number[];
  contextLength: number;
  parallelSlots: number;
  kvCacheType?: string;
  estimatedVramMiB: number;
  status: "starting" | "ready" | "stopping";
  startedAt: number;
  lastUsedAt: number;
  activeRequests: number;
  slotSavePath?: string;
  logLines: string[];
}

export interface SpawnedBackendProcess {
  child: ChildProcess;
  apiKeyFile?: string;
}

export type LocalRuntimeSpawnerFn = (spec: {
  backend: LocalModelBackend;
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
  apiKeyFile?: string;
}) => SpawnedBackendProcess;

export interface LocalRuntimeManagerOptions {
  dataDir: string;
  enabled?: boolean;
  exec?: FleetExecFn;
  runtimeExec?: RuntimeExecFn;
  spawner?: LocalRuntimeSpawnerFn;
  loadTimeoutMs?: number;
  log?: (line: string) => void;
}

export function estimateModelVramMiB(model: Pick<DiscoveredLocalModel, "sizeBytes" | "backend" | "contextLength" | "hasVision" | "hasMtp" | "loadSettings">): number {
  const weightsMiB = Math.ceil(model.sizeBytes / (1024 * 1024));
  const mmprojMiB = model.hasVision ? 1150 : 0;
  const mtpMiB = model.hasMtp && model.loadSettings.useMtp !== false ? 1900 : 0;
  const ctx = model.loadSettings.contextLength ?? model.contextLength;
  const slots = model.backend === "transformers" ? 1 : Math.max(1, model.loadSettings.parallelSlots ?? 2);
  const kvType = model.loadSettings.kvCacheType ?? "q8_0";
  const kvFactor = kvType === "q4_0" ? 0.012 : kvType === "q8_0" ? 0.022 : 0.044;
  const kvMiB = model.backend === "transformers" ? Math.ceil(ctx * 0.04) : Math.ceil(ctx * slots * kvFactor);
  const computeMiB = model.backend === "transformers" ? 1200 : 1800;
  return weightsMiB + mmprojMiB + mtpMiB + kvMiB + computeMiB;
}

/**
 * Pure multi-GPU placement planner. Enables true simultaneous co-hosting across multiple GPUs
 * (for example, pinning a primary coder on GPU 0 while keeping `cellgemma` or a fast helper
 * resident on GPU 1) without unnecessary VRAM eviction or KV-cache loss.
 */
export function planGpuPlacement(params: {
  model: Pick<DiscoveredLocalModel, "sizeBytes" | "backend" | "isMoe" | "contextLength" | "hasVision" | "hasMtp" | "loadSettings">;
  gpus: readonly FleetGpuInfo[];
  resident: readonly (Pick<ResidentInstanceSnapshot, "instanceId" | "gpuIds" | "activeRequests" | "lastUsedAt" | "estimatedVramMiB"> & {
    status?: "starting" | "ready" | "stopping";
  })[];
  requestedGpuIds?: number[] | null;
  cohostPolicy: CohostPolicy;
  keepExisting?: boolean;
  maxTemperatureC?: number;
  estimatedVramMiBOverride?: number | null;
}): GpuPlacementPlan {
  const estimatedVramMiB =
    typeof params.estimatedVramMiBOverride === "number" &&
    Number.isFinite(params.estimatedVramMiBOverride) &&
    params.estimatedVramMiBOverride > 0
      ? Math.round(params.estimatedVramMiBOverride)
      : estimateModelVramMiB(params.model);
  const gpus = params.gpus;

  if (gpus.length === 0) {
    return { gpuIds: [], evictIds: [], fitMode: "on", estimatedVramMiB };
  }

  const gpuByIndex = new Map<number, FleetGpuInfo>();
  for (const g of gpus) gpuByIndex.set(g.index, g);

  const isInUse = (inst: { activeRequests: number; status?: "starting" | "ready" | "stopping" }): boolean =>
    inst.activeRequests > 0 || inst.status === "starting";

  // Deduct estimated VRAM for instances currently starting whose CUDA allocations are not yet
  // reflected in nvidia-smi, preventing concurrent cold-load OOM collisions.
  const reservedStartingMiB = new Map<number, number>();
  for (const inst of params.resident) {
    if (inst.status !== "starting" || inst.gpuIds.length === 0) continue;
    const perGpu = Math.ceil(inst.estimatedVramMiB / inst.gpuIds.length);
    for (const gid of inst.gpuIds) {
      reservedStartingMiB.set(gid, (reservedStartingMiB.get(gid) ?? 0) + perGpu);
    }
  }

  const freeOf = (gpuIdx: number): number => {
    const g = gpuByIndex.get(gpuIdx);
    if (!g) return 0;
    const rawFree = Math.max(0, g.memoryTotalMiB - g.memoryUsedMiB);
    return Math.max(0, rawFree - (reservedStartingMiB.get(gpuIdx) ?? 0));
  };

  const instancesOnGpu = (gpuIdx: number) => params.resident.filter((inst) => inst.gpuIds.includes(gpuIdx));

  const thermalThresholdC =
    typeof params.maxTemperatureC === "number" && Number.isFinite(params.maxTemperatureC)
      ? params.maxTemperatureC
      : GPU_THERMAL_THRESHOLD_C;
  const isHotGpu = (g: FleetGpuInfo): boolean =>
    Number.isFinite(g.temperatureC) && g.temperatureC >= thermalThresholdC;

  const compareGpusForPlacement = (a: FleetGpuInfo, b: FleetGpuInfo): number => {
    const aHot = isHotGpu(a) ? 1 : 0;
    const bHot = isHotGpu(b) ? 1 : 0;
    if (aHot !== bHot) return aHot - bHot;
    const aOcc = instancesOnGpu(a.index).length;
    const bOcc = instancesOnGpu(b.index).length;
    if (aOcc !== bOcc) return aOcc - bOcc;
    const aUtilBucket = Math.round((Number.isFinite(a.utilizationPct) ? a.utilizationPct : 0) / 15);
    const bUtilBucket = Math.round((Number.isFinite(b.utilizationPct) ? b.utilizationPct : 0) / 15);
    if (aUtilBucket !== bUtilBucket) return aUtilBucket - bUtilBucket;
    const aTempBucket = Math.round((Number.isFinite(a.temperatureC) ? a.temperatureC : 0) / 5);
    const bTempBucket = Math.round((Number.isFinite(b.temperatureC) ? b.temperatureC : 0) / 5);
    if (aTempBucket !== bTempBucket) return aTempBucket - bTempBucket;
    const freeDiff = freeOf(b.index) - freeOf(a.index);
    if (freeDiff !== 0) return freeDiff;
    return a.index - b.index;
  };

  const pickMinimalGpuSubset = (pool: readonly FleetGpuInfo[]): number[] | null => {
    if (pool.length === 0) return null;
    const sorted = [...pool].sort(compareGpusForPlacement);
    const chosen: number[] = [];
    let sum = 0;
    for (const g of sorted) {
      chosen.push(g.index);
      sum += freeOf(g.index);
      if (sum >= estimatedVramMiB + VRAM_SAFETY_MARGIN_MIB) {
        return chosen.sort((a, b) => a - b);
      }
    }
    return null;
  };

  const minLlamaFitRequiredFree = Math.min(estimatedVramMiB, MIN_LLAMA_FIT_FREE_VRAM_MIB) + VRAM_SAFETY_MARGIN_MIB;

  // 1. Explicit GPU pin requested by caller or model override.
  if (params.requestedGpuIds && params.requestedGpuIds.length > 0) {
    const valid = [...new Set(params.requestedGpuIds.filter((id) => gpuByIndex.has(id)))].sort((a, b) => a - b);
    if (valid.length === 0) {
      return {
        gpuIds: [],
        evictIds: [],
        fitMode: "on",
        estimatedVramMiB,
        conflictReason: `Requested GPU index(es) [${params.requestedGpuIds.join(", ")}] are not available on this machine.`,
      };
    }
    const targetIds = valid;
    const conflicting = params.resident.filter((inst) => inst.gpuIds.some((id) => targetIds.includes(id)));
    const freeTotal = targetIds.reduce((sum, id) => sum + freeOf(id), 0);
    const requiredPinFree =
      params.model.backend === "transformers"
        ? estimatedVramMiB + VRAM_SAFETY_MARGIN_MIB
        : minLlamaFitRequiredFree;
    const allTargetsHaveMargin = targetIds.every((id) => freeOf(id) >= VRAM_SAFETY_MARGIN_MIB);
    const fitsWithoutEviction =
      (conflicting.length === 0 && freeTotal >= requiredPinFree && allTargetsHaveMargin) ||
      (freeTotal >= estimatedVramMiB + VRAM_SAFETY_MARGIN_MIB && targetIds.every((id) => freeOf(id) >= 2048));
    if (fitsWithoutEviction) {
      return { gpuIds: targetIds, evictIds: [], fitMode: "on", estimatedVramMiB };
    }
    if (params.keepExisting) {
      return {
        gpuIds: targetIds,
        evictIds: [],
        fitMode: "on",
        estimatedVramMiB,
        conflictReason: `GPU ${targetIds.join(",")} does not have enough free VRAM (${freeTotal} MiB) without evicting existing model(s).`,
      };
    }
    const busy = conflicting.filter((inst) => isInUse(inst));
    if (busy.length > 0) {
      const onlyStarting = busy.every((b) => b.status === "starting" && b.activeRequests === 0);
      return {
        gpuIds: targetIds,
        evictIds: [],
        fitMode: "on",
        estimatedVramMiB,
        conflictReason: `GPU ${targetIds.join(",")} is currently ${onlyStarting ? "loading" : "serving an active stream"} (${busy.map((b) => b.instanceId).join(", ")}).`,
        ...(onlyStarting ? { blockedByStarting: true } : {}),
      };
    }
    const maxPinPhysical = targetIds.reduce((sum, id) => sum + (gpuByIndex.get(id)?.memoryTotalMiB ?? 0), 0);
    const reclaimablePin = conflicting.reduce((sum, c) => sum + Math.min(c.estimatedVramMiB, maxPinPhysical), 0);
    const projectedPinFree = Math.min(maxPinPhysical, freeTotal + reclaimablePin);
    if (projectedPinFree < requiredPinFree) {
      return {
        gpuIds: targetIds,
        evictIds: [],
        fitMode: "on",
        estimatedVramMiB,
        conflictReason: `GPU ${targetIds.join(",")} only projects ${projectedPinFree} MiB free VRAM (requires >= ${requiredPinFree} MiB including ${VRAM_SAFETY_MARGIN_MIB} MiB safety margin).`,
      };
    }
    return {
      gpuIds: targetIds,
      evictIds: conflicting.map((c) => c.instanceId),
      fitMode: "on",
      estimatedVramMiB,
    };
  }

  // 2. Transformers single-GPU models (e.g. cellgemma-e4b): place on the single best GPU.
  if (params.model.backend === "transformers") {
    const ranked = [...gpus].sort(compareGpusForPlacement);
    for (const g of ranked) {
      if (freeOf(g.index) >= estimatedVramMiB + VRAM_SAFETY_MARGIN_MIB) {
        return { gpuIds: [g.index], evictIds: [], fitMode: "on", estimatedVramMiB };
      }
    }
    if (params.keepExisting) {
      return {
        gpuIds: [ranked[0]!.index],
        evictIds: [],
        fitMode: "on",
        estimatedVramMiB,
        conflictReason: `No single GPU has ${estimatedVramMiB + VRAM_SAFETY_MARGIN_MIB} MiB free for ${params.model.backend} co-hosting.`,
      };
    }
    // Prefer evicting an idle single-GPU instance on a cool GPU with sufficient total VRAM.
    const candidates = [...gpus]
      .filter((g) => g.memoryTotalMiB >= estimatedVramMiB + VRAM_SAFETY_MARGIN_MIB)
      .sort((a, b) => {
        const aBusy = instancesOnGpu(a.index).some((i) => isInUse(i)) ? 1 : 0;
        const bBusy = instancesOnGpu(b.index).some((i) => isInUse(i)) ? 1 : 0;
        if (aBusy !== bBusy) return aBusy - bBusy;
        const aHot = isHotGpu(a) ? 1 : 0;
        const bHot = isHotGpu(b) ? 1 : 0;
        if (aHot !== bHot) return aHot - bHot;
        const aLast = Math.max(0, ...instancesOnGpu(a.index).map((i) => i.lastUsedAt));
        const bLast = Math.max(0, ...instancesOnGpu(b.index).map((i) => i.lastUsedAt));
        if (aLast !== bLast) return aLast - bLast;
        return compareGpusForPlacement(a, b);
      });
    if (candidates.length === 0) {
      return {
        gpuIds: [ranked[0]!.index],
        evictIds: [],
        fitMode: "on",
        estimatedVramMiB,
        conflictReason: `No single GPU has >= ${estimatedVramMiB + VRAM_SAFETY_MARGIN_MIB} MiB total VRAM for ${params.model.backend}.`,
      };
    }
    const chosen = candidates[0]!;
    const blocking = instancesOnGpu(chosen.index);
    const busyBlocking = blocking.filter((i) => isInUse(i));
    if (busyBlocking.length > 0) {
      const onlyStarting = busyBlocking.every((b) => b.status === "starting" && b.activeRequests === 0);
      return {
        gpuIds: [chosen.index],
        evictIds: [],
        fitMode: "on",
        estimatedVramMiB,
        conflictReason: onlyStarting
          ? "GPUs with sufficient VRAM are currently loading another model."
          : "All GPUs with sufficient VRAM are actively serving requests.",
        ...(onlyStarting ? { blockedByStarting: true } : {}),
      };
    }
    const reclaimableChosen = blocking.reduce((sum, b) => sum + Math.min(b.estimatedVramMiB, chosen.memoryTotalMiB), 0);
    const projectedChosenFree = Math.min(chosen.memoryTotalMiB, freeOf(chosen.index) + reclaimableChosen);
    if (projectedChosenFree < estimatedVramMiB + VRAM_SAFETY_MARGIN_MIB) {
      return {
        gpuIds: [chosen.index],
        evictIds: [],
        fitMode: "on",
        estimatedVramMiB,
        conflictReason: `GPU ${chosen.index} only projects ${projectedChosenFree} MiB free VRAM (requires ${estimatedVramMiB + VRAM_SAFETY_MARGIN_MIB} MiB for ${params.model.backend}).`,
      };
    }
    return {
      gpuIds: [chosen.index],
      evictIds: blocking.map((b) => b.instanceId),
      fitMode: "on",
      estimatedVramMiB,
    };
  }

  // 3. llama.cpp GGUF models.
  const allGpuIndices = gpus.map((g) => g.index).sort((a, b) => a - b);
  const weightsMiB = Math.ceil(params.model.sizeBytes / (1024 * 1024));

  // 3a. If the model comfortably fits on a single free GPU without eviction, place it there (cool GPUs first) so other GPUs remain free!
  const freeSingleGpus = [...gpus]
    .filter((g) => freeOf(g.index) >= estimatedVramMiB + VRAM_SAFETY_MARGIN_MIB)
    .sort(compareGpusForPlacement);
  if (freeSingleGpus.length > 0 && params.cohostPolicy !== "always-evict") {
    return {
      gpuIds: [freeSingleGpus[0]!.index],
      evictIds: [],
      fitMode: "on",
      estimatedVramMiB,
    };
  }

  // 3b. When co-hosting is "auto" and the model is MoE, place on a single cool unoccupied GPU via `--fit on`
  // when either another model is already resident OR the model's weights fit single-GPU bounds (preserving
  // remaining GPUs for co-hosting and avoiding hot GPUs) instead of greedily spanning all GPUs.
  if (params.resident.length > 0 && params.cohostPolicy === "auto" && params.model.isMoe) {
    const unoccupied = gpus
      .filter((g) => instancesOnGpu(g.index).length === 0 && freeOf(g.index) >= MIN_SINGLE_GPU_MOE_FREE_MIB)
      .sort(compareGpusForPlacement);
    if (unoccupied.length > 0) {
      return {
        gpuIds: [unoccupied[0]!.index],
        evictIds: [],
        fitMode: "on",
        estimatedVramMiB,
      };
    }
  } else if (params.resident.length === 0 && params.cohostPolicy === "auto" && params.model.isMoe) {
    const usableCoolForSpan = gpus.filter((g) => !isHotGpu(g) && freeOf(g.index) >= VRAM_SAFETY_MARGIN_MIB);
    const canSpanMultiCool =
      usableCoolForSpan.length >= 2 && pickMinimalGpuSubset(usableCoolForSpan) !== null;
    const hasAnyHotGpu = gpus.some(isHotGpu);
    const singleGpuMoeCandidates = gpus
      .filter((g) => {
        if (isHotGpu(g) || freeOf(g.index) < MIN_SINGLE_GPU_MOE_FREE_MIB) return false;
        return (
          weightsMiB <= g.memoryTotalMiB ||
          (!canSpanMultiCool && estimatedVramMiB <= g.memoryTotalMiB * 1.4) ||
          (hasAnyHotGpu && weightsMiB <= g.memoryTotalMiB * 1.6)
        );
      })
      .sort(compareGpusForPlacement);
    if (singleGpuMoeCandidates.length > 0) {
      return {
        gpuIds: [singleGpuMoeCandidates[0]!.index],
        evictIds: [],
        fitMode: "on",
        estimatedVramMiB,
      };
    }
  }

  // 3c. If no other model is resident, select the minimal cool GPU subset (or span all cool GPUs under prefer-speed),
  // falling back to all usable GPUs with `--fit on` when single/cool subsets do not cover the model.
  // Never schedule `--fit on` onto GPUs with < VRAM_SAFETY_MARGIN_MIB free or < minLlamaFitRequiredFree total free.
  const usableGpus = gpus.filter((g) => freeOf(g.index) >= VRAM_SAFETY_MARGIN_MIB);
  const usableCoolGpus = usableGpus.filter((g) => !isHotGpu(g));
  const usableFreeTotal = usableGpus.reduce((sum, g) => sum + freeOf(g.index), 0);
  const usableIndices = usableGpus.map((g) => g.index).sort((a, b) => a - b);
  if (params.resident.length === 0) {
    if (usableGpus.length === 0 || usableFreeTotal < minLlamaFitRequiredFree) {
      return {
        gpuIds: usableIndices.length > 0 ? usableIndices : allGpuIndices,
        evictIds: [],
        fitMode: "on",
        estimatedVramMiB,
        conflictReason: `Insufficient free VRAM across usable GPUs (${usableFreeTotal} MiB < ${minLlamaFitRequiredFree} MiB required including ${VRAM_SAFETY_MARGIN_MIB} MiB safety margin).`,
      };
    }
    if (params.cohostPolicy === "prefer-speed") {
      const coolFreeTotal = usableCoolGpus.reduce((sum, g) => sum + freeOf(g.index), 0);
      if (usableCoolGpus.length > 0 && coolFreeTotal >= estimatedVramMiB + VRAM_SAFETY_MARGIN_MIB) {
        return {
          gpuIds: usableCoolGpus.map((g) => g.index).sort((a, b) => a - b),
          evictIds: [],
          fitMode: "on",
          estimatedVramMiB,
        };
      }
      if (usableCoolGpus.length > 0 && coolFreeTotal >= minLlamaFitRequiredFree) {
        return {
          gpuIds: usableCoolGpus.map((g) => g.index).sort((a, b) => a - b),
          evictIds: [],
          fitMode: "on",
          estimatedVramMiB,
        };
      }
      return {
        gpuIds: usableIndices,
        evictIds: [],
        fitMode: "on",
        estimatedVramMiB,
      };
    }
    const minimalCool = pickMinimalGpuSubset(usableCoolGpus);
    if (minimalCool) {
      return {
        gpuIds: minimalCool,
        evictIds: [],
        fitMode: "on",
        estimatedVramMiB,
      };
    }
    const minimalAny = pickMinimalGpuSubset(usableGpus);
    if (minimalAny) {
      return {
        gpuIds: minimalAny,
        evictIds: [],
        fitMode: "on",
        estimatedVramMiB,
      };
    }
    return {
      gpuIds: usableIndices,
      evictIds: [],
      fitMode: "on",
      estimatedVramMiB,
    };
  }

  // 3d. Otherwise check if spanning a minimal subset of currently unoccupied GPUs (cool first) gives enough VRAM without eviction.
  const unoccupiedGpus = gpus.filter(
    (g) => instancesOnGpu(g.index).length === 0 && freeOf(g.index) >= VRAM_SAFETY_MARGIN_MIB,
  );
  const unoccupiedCool = unoccupiedGpus.filter((g) => !isHotGpu(g));
  const minimalUnoccupiedCool = pickMinimalGpuSubset(unoccupiedCool);
  if (minimalUnoccupiedCool) {
    return {
      gpuIds: minimalUnoccupiedCool,
      evictIds: [],
      fitMode: "on",
      estimatedVramMiB,
    };
  }
  const minimalUnoccupiedAny = pickMinimalGpuSubset(unoccupiedGpus);
  if (minimalUnoccupiedAny) {
    return {
      gpuIds: minimalUnoccupiedAny,
      evictIds: [],
      fitMode: "on",
      estimatedVramMiB,
    };
  }

  if (params.keepExisting) {
    return {
      gpuIds: usableIndices.length > 0 ? usableIndices : allGpuIndices,
      evictIds: [],
      fitMode: "on",
      estimatedVramMiB,
      conflictReason: "Not enough free VRAM to co-host without unloading an existing model.",
    };
  }

  // 3e. Evict only LRU idle instances until enough VRAM is freed (never kill active streams or starting loads),
  // preferring cool GPUs when a cool subset has sufficient physical VRAM.
  const idleByLru = [...params.resident]
    .filter((inst) => !isInUse(inst))
    .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
  const activeResident = params.resident.filter((inst) => isInUse(inst));
  const busyGpuSet = new Set<number>();
  for (const a of activeResident) {
    for (const gid of a.gpuIds) busyGpuSet.add(gid);
  }
  const availableGpuIndices = allGpuIndices.filter((id) => !busyGpuSet.has(id));

  if (availableGpuIndices.length === 0) {
    const onlyStarting = activeResident.every((a) => a.status === "starting" && a.activeRequests === 0);
    return {
      gpuIds: allGpuIndices,
      evictIds: [],
      fitMode: "on",
      estimatedVramMiB,
      conflictReason: onlyStarting
        ? `GPUs are currently loading another model (${activeResident.map((a) => a.instanceId).join(", ")}).`
        : `All GPUs are busy with active inference (${activeResident.map((a) => a.instanceId).join(", ")}).`,
      ...(onlyStarting ? { blockedByStarting: true } : {}),
    };
  }

  const availableCoolIds = availableGpuIndices.filter((id) => {
    const g = gpuByIndex.get(id);
    return g ? !isHotGpu(g) : true;
  });
  const projectedAfterIdleOnGpu = (id: number): number => {
    const g = gpuByIndex.get(id);
    if (!g) return 0;
    const reclaimable = idleByLru
      .filter((inst) => inst.gpuIds.includes(id))
      .reduce((sum, inst) => sum + inst.estimatedVramMiB, 0);
    return Math.min(g.memoryTotalMiB, freeOf(id) + reclaimable);
  };
  const marginCapableIds = availableGpuIndices.filter((id) => projectedAfterIdleOnGpu(id) >= VRAM_SAFETY_MARGIN_MIB);
  if (marginCapableIds.length === 0) {
    return {
      gpuIds: availableGpuIndices,
      evictIds: [],
      fitMode: "on",
      estimatedVramMiB,
      conflictReason: `Insufficient free VRAM on GPU(s) [${availableGpuIndices.join(", ")}] even after idle eviction (requires >= ${VRAM_SAFETY_MARGIN_MIB} MiB safety margin per GPU).`,
    };
  }
  const marginCapableCoolIds = availableCoolIds.filter((id) => marginCapableIds.includes(id));
  const coolPhysicalTotal = marginCapableCoolIds.reduce((sum, id) => sum + (gpuByIndex.get(id)?.memoryTotalMiB ?? 0), 0);
  const poolForEvictIds =
    marginCapableCoolIds.length > 0 && coolPhysicalTotal >= estimatedVramMiB + VRAM_SAFETY_MARGIN_MIB
      ? marginCapableCoolIds
      : marginCapableIds;
  const poolGpusSorted = poolForEvictIds
    .map((id) => gpuByIndex.get(id))
    .filter((g): g is FleetGpuInfo => Boolean(g))
    .sort((a, b) => {
      const aHot = isHotGpu(a) ? 1 : 0;
      const bHot = isHotGpu(b) ? 1 : 0;
      if (aHot !== bHot) return aHot - bHot;
      const aLast = Math.max(0, ...instancesOnGpu(a.index).map((i) => i.lastUsedAt));
      const bLast = Math.max(0, ...instancesOnGpu(b.index).map((i) => i.lastUsedAt));
      if (aLast !== bLast) return aLast - bLast;
      return compareGpusForPlacement(a, b);
    });
  const targetGpuIds: number[] = [];
  let targetPhysicalSum = 0;
  for (const g of poolGpusSorted) {
    targetGpuIds.push(g.index);
    targetPhysicalSum += g.memoryTotalMiB;
    if (targetPhysicalSum >= estimatedVramMiB + VRAM_SAFETY_MARGIN_MIB) break;
  }
  const finalTargetGpuIds =
    targetGpuIds.length > 0 ? targetGpuIds.sort((a, b) => a - b) : poolForEvictIds;

  const maxPhysicalVram = finalTargetGpuIds.reduce((sum, id) => sum + (gpuByIndex.get(id)?.memoryTotalMiB ?? 0), 0);
  const evictIds: string[] = [];
  let projectedFree = finalTargetGpuIds.reduce((sum, id) => sum + freeOf(id), 0);
  for (const inst of idleByLru) {
    if (!inst.gpuIds.some((id) => finalTargetGpuIds.includes(id))) continue;
    evictIds.push(inst.instanceId);
    const reclaimable = Math.min(inst.estimatedVramMiB, maxPhysicalVram);
    projectedFree = Math.min(maxPhysicalVram, projectedFree + reclaimable);
    if (projectedFree >= estimatedVramMiB + VRAM_SAFETY_MARGIN_MIB) break;
  }

  if (projectedFree < minLlamaFitRequiredFree) {
    return {
      gpuIds: finalTargetGpuIds,
      evictIds: [],
      fitMode: "on",
      estimatedVramMiB,
      conflictReason: `Insufficient free VRAM on GPU(s) [${finalTargetGpuIds.join(", ")}] even after idle eviction (${projectedFree} MiB < ${minLlamaFitRequiredFree} MiB required including ${VRAM_SAFETY_MARGIN_MIB} MiB safety margin).`,
    };
  }

  return {
    gpuIds: finalTargetGpuIds,
    evictIds,
    fitMode: "on",
    estimatedVramMiB,
  };
}

function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", rejectPromise);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => {
        if (err || port <= 0) rejectPromise(err ?? new Error("Failed to allocate loopback port."));
        else resolvePromise(port);
      });
    });
  });
}

function httpLoopbackRequest(opts: {
  port: number;
  method: string;
  path: string;
  apiKey?: string;
  body?: unknown;
  timeoutMs?: number;
}): Promise<{ status: number; body: string; contentType: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const rawBody = opts.body !== undefined ? Buffer.from(JSON.stringify(opts.body), "utf8") : null;
    const req = http.request(
      {
        host: "127.0.0.1",
        port: opts.port,
        method: opts.method,
        path: opts.path,
        timeout: opts.timeoutMs ?? 15_000,
        headers: {
          accept: "application/json",
          ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}),
          ...(rawBody
            ? {
                "content-type": "application/json",
                "content-length": rawBody.length,
              }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            contentType: String(res.headers["content-type"] ?? "application/json"),
          });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error(`Loopback request ${opts.method} ${opts.path} timed out.`)));
    req.on("error", rejectPromise);
    if (rawBody) req.write(rawBody);
    req.end();
  });
}

function sanitizeSlug(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64) || "model";
}

function defaultSpawner(spec: {
  backend: LocalModelBackend;
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
  apiKeyFile?: string;
}): SpawnedBackendProcess {
  const isPosix = process.platform !== "win32";
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    detached: isPosix,
  });
  return { child, ...(spec.apiKeyFile ? { apiKeyFile: spec.apiKeyFile } : {}) };
}

export class RuntimeBusyError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = "RuntimeBusyError";
  }
}

export class RuntimeModelNotFoundError extends Error {
  readonly status = 404;
  constructor(message: string) {
    super(message);
    this.name = "RuntimeModelNotFoundError";
  }
}

export class RuntimeValidationError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "RuntimeValidationError";
  }
}

/**
 * Built-in local inference runtime manager for Ancilla.
 *
 * Manages native `llama-server` processes for GGUF models and lightweight PyTorch/Transformers
 * workers for non-GGUF safetensors models directly from the shared HuggingFace Hub cache,
 * supporting multi-GPU co-hosting, native `logprobs`/`n > 1`/`/slots`/`/props`/`/tokenize`,
 * idle auto-unload, and clean shutdown without requiring Unsloth Studio.
 */
export class LocalRuntimeManager {
  private readonly dataDir: string;
  private readonly exec?: FleetExecFn;
  private readonly runtimeExec?: RuntimeExecFn;
  private readonly spawner: LocalRuntimeSpawnerFn;
  private readonly loadTimeoutMs: number;
  private readonly log: (line: string) => void;

  private config: LocalRuntimeConfig;
  private llamaBinary: ResolvedLlamaBinary | null = null;
  private pythonRuntime: ResolvedPythonRuntime | null = null;
  private catalog: DiscoveredLocalModel[] = [];
  private catalogById = new Map<string, DiscoveredLocalModel>();
  private lastScanAt = 0;
  private inflightScan: Promise<DiscoveredLocalModel[]> | null = null;
  private hardwareCache: { raw: FleetHardwareSummary; value: FleetHardwareSummary; fetchedAt: number } | null = null;
  private inflightHardwareQuery: Promise<FleetHardwareSummary> | null = null;
  private inflightHardwareEpoch = 0;
  private hardwareCacheEpoch = 0;
  private gpuUuidByIndex = new Map<number, string>();
  private visibleCudaNvmlIndices: number[] | null = null;
  private lastCudaVisibleDevicesEnv: string | undefined = process.env["CUDA_VISIBLE_DEVICES"];

  private invalidateHardwareCache(): void {
    this.hardwareCacheEpoch += 1;
    this.hardwareCache = null;
  }

  private filterHardwareByCudaVisibleDevices(hw: FleetHardwareSummary): FleetHardwareSummary {
    const cudaVisible = parseCudaVisibleDevicesEnv();
    if (!cudaVisible.restricted) {
      this.visibleCudaNvmlIndices = null;
      return hw;
    }
    if (cudaVisible.disableAll) {
      this.visibleCudaNvmlIndices = [];
      return {
        ...hw,
        gpus: [],
      };
    }
    if (cudaVisible.numericIndices !== null) {
      const allowedSet = new Set(cudaVisible.numericIndices);
      this.visibleCudaNvmlIndices = cudaVisible.numericIndices.filter((idx) => hw.gpus.some((g) => g.index === idx));
      const filteredGpus = hw.gpus.filter((g) => allowedSet.has(g.index));
      return {
        ...hw,
        gpus: filteredGpus,
      };
    }

    if (this.gpuUuidByIndex.size > 0) {
      const orderedVisibleIndices: number[] = [];
      const seen = new Set<number>();
      for (const token of cudaVisible.tokens) {
        for (const gpu of hw.gpus) {
          if (seen.has(gpu.index)) continue;
          if (matchesCudaVisibleToken(gpu.index, this.gpuUuidByIndex.get(gpu.index), token)) {
            seen.add(gpu.index);
            orderedVisibleIndices.push(gpu.index);
          }
        }
      }
      this.visibleCudaNvmlIndices = orderedVisibleIndices;
      return {
        ...hw,
        gpus: hw.gpus.filter((g) => seen.has(g.index)),
      };
    }

    // Backwards-compatible fallback when mocked nvidia-smi exec omits UUID column:
    // cap exposed NVML GPUs to discovered llama-server accelerator device count when smaller.
    const accelDevices = (this.llamaBinary?.devices ?? []).filter((d) =>
      /^(?:cuda|vulkan|rocm|hip)\d+$/i.test(d.id),
    );
    if (accelDevices.length > 0 && accelDevices.length < hw.gpus.length) {
      const capped = hw.gpus.slice(0, accelDevices.length);
      this.visibleCudaNvmlIndices = capped.map((g) => g.index);
      return {
        ...hw,
        gpus: capped,
      };
    }
    if (accelDevices.length === 0 || this.visibleCudaNvmlIndices === null) {
      this.visibleCudaNvmlIndices = null;
    }
    return hw;
  }

  private async queryLocalHardwareWithOptionalUuids(
    needUuids: boolean,
    expectedEpoch: number,
  ): Promise<FleetHardwareSummary> {
    if (!needUuids) {
      if (this.hardwareCacheEpoch === expectedEpoch) {
        this.gpuUuidByIndex.clear();
      }
      return collectLocalHardware(this.exec);
    }
    const mib = 1024 * 1024;
    const execFn = this.exec ?? defaultRuntimeFleetExec;
    let gpus: FleetGpuInfo[] = [];
    let uuidByIndex = new Map<number, string>();
    try {
      const { stdout } = await execFn(
        "nvidia-smi",
        [
          "--query-gpu=index,uuid,name,memory.used,memory.total,utilization.gpu,temperature.gpu,power.draw",
          "--format=csv,noheader,nounits",
        ],
        { timeout: 2000, windowsHide: true },
      );
      const parsed = parseNvidiaSmiCsvWithUuids(stdout);
      gpus = parsed.gpus;
      uuidByIndex = parsed.uuidByIndex;
    } catch {
      gpus = [];
    }
    if (this.hardwareCacheEpoch === expectedEpoch) {
      this.gpuUuidByIndex = uuidByIndex;
    }
    const sampledAt = Date.now();
    return {
      hostname: os.hostname(),
      platform: process.platform,
      arch: process.arch,
      cpuCount: os.cpus().length,
      totalMemoryMiB: Math.round(os.totalmem() / mib),
      freeMemoryMiB: Math.round(os.freemem() / mib),
      gpus,
      sampledAt,
      telemetryAgeMs: 0,
    };
  }

  async getHardwareSummary(forceRefresh = false): Promise<FleetHardwareSummary> {
    const currentCudaEnv = process.env["CUDA_VISIBLE_DEVICES"];
    if (this.lastCudaVisibleDevicesEnv !== currentCudaEnv) {
      this.lastCudaVisibleDevicesEnv = currentCudaEnv;
      this.visibleCudaNvmlIndices = null;
      this.gpuUuidByIndex.clear();
      this.invalidateHardwareCache();
    }
    if (forceRefresh) {
      this.invalidateHardwareCache();
    }
    const now = Date.now();
    if (!forceRefresh && this.hardwareCache && now - this.hardwareCache.fetchedAt < HARDWARE_CACHE_TTL_MS) {
      const filtered = this.filterHardwareByCudaVisibleDevices(this.hardwareCache.raw);
      this.hardwareCache = { ...this.hardwareCache, value: filtered };
      return filtered;
    }
    if (!forceRefresh && this.inflightHardwareQuery && this.inflightHardwareEpoch === this.hardwareCacheEpoch) {
      return this.inflightHardwareQuery;
    }
    const startEpoch = this.hardwareCacheEpoch;
    const cudaVisible = parseCudaVisibleDevicesEnv();
    const needUuids = cudaVisible.restricted && !cudaVisible.disableAll && cudaVisible.numericIndices === null;
    const task = this.queryLocalHardwareWithOptionalUuids(needUuids, startEpoch)
      .then((rawHw) => {
        if (this.hardwareCacheEpoch !== startEpoch) {
          return rawHw;
        }
        const hw = this.filterHardwareByCudaVisibleDevices(rawHw);
        if (this.hardwareCacheEpoch === startEpoch) {
          this.hardwareCache = { raw: rawHw, value: hw, fetchedAt: Date.now() };
        }
        return hw;
      })
      .finally(() => {
        if (this.inflightHardwareQuery === task) {
          this.inflightHardwareQuery = null;
        }
      });
    this.inflightHardwareQuery = task;
    this.inflightHardwareEpoch = startEpoch;
    return task;
  }

  private readonly instances = new Map<string, ResidentInstanceInternal>();
  private readonly inflightLoads = new Map<string, Promise<ResidentInstanceInternal>>();
  private readonly inflightLoadMeta = new Map<
    string,
    {
      canonicalId: string;
      contextLength: number;
      requestedGpuIds: number[] | null;
      gpuIds: number[] | null;
    }
  >();
  private readonly pendingLeases = new Map<
    string,
    {
      instanceKey: string;
      baseKey: string;
      canonicalId: string;
      minContextLength: number;
      requestedGpuIds: number[] | null;
      allowLargerContextReuse: boolean;
      count: number;
    }
  >();
  private placementChain: Promise<void> = Promise.resolve();
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  private stripGpuTagFromKey(key: string): string {
    const idx = key.indexOf("@gpu:");
    return idx >= 0 ? key.slice(0, idx) : key;
  }

  private addPendingLease(params: {
    instanceKey: string;
    canonicalId: string;
    minContextLength: number;
    requestedGpuIds?: readonly number[] | null;
    allowLargerContextReuse: boolean;
  }): () => void {
    const requestedGpuIds =
      params.requestedGpuIds && params.requestedGpuIds.length > 0
        ? [...params.requestedGpuIds].sort((a, b) => a - b)
        : null;
    const baseKey = this.stripGpuTagFromKey(params.instanceKey);
    const mapKey = `${params.instanceKey}|${params.allowLargerContextReuse ? "reuse" : "exact"}`;
    const cur = this.pendingLeases.get(mapKey);
    if (cur) {
      cur.count += 1;
    } else {
      this.pendingLeases.set(mapKey, {
        instanceKey: params.instanceKey,
        baseKey,
        canonicalId: params.canonicalId,
        minContextLength: params.minContextLength,
        requestedGpuIds,
        allowLargerContextReuse: params.allowLargerContextReuse,
        count: 1,
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const entry = this.pendingLeases.get(mapKey);
      if (!entry) return;
      entry.count -= 1;
      if (entry.count <= 0) this.pendingLeases.delete(mapKey);
    };
  }

  private pendingLeaseCountFor(
    inst: Pick<ResidentInstanceInternal, "instanceId" | "canonicalId" | "contextLength" | "gpuIds">,
  ): number {
    const instBaseKey = this.stripGpuTagFromKey(inst.instanceId);
    const instGpusSorted = [...inst.gpuIds].sort((a, b) => a - b).join(",");
    let total = 0;
    for (const entry of this.pendingLeases.values()) {
      if (entry.count <= 0) continue;
      const gpusCompatible =
        !entry.requestedGpuIds ||
        entry.requestedGpuIds.join(",") === instGpusSorted;
      if (
        entry.instanceKey === inst.instanceId ||
        (entry.baseKey === instBaseKey && gpusCompatible) ||
        (entry.allowLargerContextReuse &&
          entry.canonicalId === inst.canonicalId &&
          inst.contextLength >= entry.minContextLength &&
          gpusCompatible)
      ) {
        total += entry.count;
      }
    }
    return total;
  }

  /**
   * Unpublishes and stops a local worker instance bound to `port` when an upstream request observes
   * `"server is shutting down"` or a transport disconnect, so a retry spawns a healthy worker instead
   * of hitting the dying port again.
   */
  async invalidateUnhealthyPort(port: number, reason: string): Promise<boolean> {
    return await this.withPlacementLock(async () => {
      let target: ResidentInstanceInternal | null = null;
      for (const inst of this.instances.values()) {
        if (inst.port === port) {
          target = inst;
          break;
        }
      }
      if (!target) return false;
      target.status = "stopping";
      this.instances.delete(target.instanceId);
      await this.stopInstance(target, reason);
      return true;
    });
  }

  private isInstanceBusy(inst: ResidentInstanceInternal): boolean {
    return inst.activeRequests > 0 || inst.status === "starting" || this.pendingLeaseCountFor(inst) > 0;
  }

  private listInstancesForPlacement(): ResidentInstanceSnapshot[] {
    return [...this.instances.values()].map((inst) => {
      const snap = this.toSnapshot(inst);
      const pending = this.pendingLeaseCountFor(inst);
      return pending > 0 ? { ...snap, activeRequests: snap.activeRequests + pending } : snap;
    });
  }

  private acquireLeaseForInstance(inst: ResidentInstanceInternal): () => void {
    if (this.closed) {
      throw new Error("Local runtime is shutting down.");
    }
    if (inst.status !== "ready" || this.instances.get(inst.instanceId) !== inst) {
      throw new RuntimeBusyError(`Model "${inst.modelId}" is no longer ready (${inst.status}); retry request.`);
    }
    inst.activeRequests += 1;
    inst.lastUsedAt = Date.now();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      inst.activeRequests = Math.max(0, inst.activeRequests - 1);
      inst.lastUsedAt = Date.now();
    };
  }

  private tryAcquireInlineLease(inst: ResidentInstanceInternal): (() => void) | null {
    if (this.closed || inst.status !== "ready" || this.instances.get(inst.instanceId) !== inst) {
      return null;
    }
    inst.activeRequests += 1;
    inst.lastUsedAt = Date.now();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      inst.activeRequests = Math.max(0, inst.activeRequests - 1);
      inst.lastUsedAt = Date.now();
    };
  }

  private async stopInstanceIfIdleLocked(
    inst: ResidentInstanceInternal,
    reason: string,
    opts: { saveSlotFilename?: string; idleCutoffMs?: number } = {},
  ): Promise<boolean> {
    if (this.instances.get(inst.instanceId) !== inst) return false;
    if (inst.status !== "ready" || inst.activeRequests > 0 || this.pendingLeaseCountFor(inst) > 0) {
      return false;
    }
    if (opts.idleCutoffMs !== undefined && inst.lastUsedAt >= opts.idleCutoffMs) {
      return false;
    }
    // Atomically unpublish the instance BEFORE any async KV checkpoint or SIGTERM so no
    // concurrent fast-path request can attach to a model that is about to shut down.
    inst.status = "stopping";
    this.instances.delete(inst.instanceId);
    if (opts.saveSlotFilename && this.config.keepKvOnUnload && inst.backend === "llama.cpp" && inst.slotSavePath) {
      await this.saveSlotBestEffort(inst, 0, opts.saveSlotFilename);
    }
    await this.stopInstance(inst, reason);
    return true;
  }

  private async withPlacementLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.placementChain;
    let release!: () => void;
    this.placementChain = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  constructor(opts: LocalRuntimeManagerOptions) {
    this.dataDir = opts.dataDir;
    this.exec = opts.exec;
    this.runtimeExec = opts.runtimeExec;
    this.spawner = opts.spawner ?? defaultSpawner;
    this.loadTimeoutMs = opts.loadTimeoutMs ?? DEFAULT_LOAD_TIMEOUT_MS;
    this.log = opts.log ?? (() => undefined);
    this.config = readLocalRuntimeConfig(this.dataDir);
    if (opts.enabled === false) {
      this.config.enabled = false;
    }
    this.startIdleReaper();
  }

  get enabled(): boolean {
    return this.config.enabled && !this.closed;
  }

  getConfig(): LocalRuntimeConfig {
    return {
      ...this.config,
      extraModelDirs: [...this.config.extraModelDirs],
      aliases: this.config.aliases.map((a) => ({ ...a, ...(a.loadSettings ? { loadSettings: { ...a.loadSettings } } : {}) })),
      modelOverrides: { ...this.config.modelOverrides },
    };
  }

  private startIdleReaper(): void {
    if (this.idleTimer) return;
    this.idleTimer = setInterval(() => {
      void this.reapIdleInstances().catch(() => undefined);
    }, 30_000);
    this.idleTimer.unref?.();
  }

  private pruneStaleForkCheckpoints(): void {
    if (this.closed || this.dataDir === ":memory:") return;
    const slotsParent = join(this.dataDir, "runtime", "slots");
    if (!existsSync(slotsParent)) return;
    const maxAgeMs = 3_600_000;
    const now = Date.now();
    try {
      for (const modelDir of readdirSync(slotsParent)) {
        const dirPath = join(slotsParent, modelDir);
        let entries: string[];
        try {
          entries = readdirSync(dirPath);
        } catch {
          continue;
        }
        for (const name of entries) {
          const isManagedCheckpoint =
            (name.startsWith("fork_") && name.endsWith(".bin")) ||
            name === "evict_autosave.bin" ||
            name === "idle_autosave.bin";
          if (!isManagedCheckpoint) continue;
          const filePath = join(dirPath, name);
          try {
            const st = statSync(filePath);
            if (st.isFile() && now - st.mtimeMs > maxAgeMs) {
              unlinkSync(filePath);
            }
          } catch {
            /* ignore racing cleanup */
          }
        }
      }
    } catch {
      /* ignore */
    }
  }

  private async reapIdleInstances(): Promise<void> {
    if (this.closed) return;
    this.pruneStaleForkCheckpoints();
    if (this.config.idleUnloadSeconds <= 0) return;
    const cutoff = Date.now() - this.config.idleUnloadSeconds * 1000;
    const candidates: ResidentInstanceInternal[] = [];
    for (const inst of this.instances.values()) {
      if (inst.status === "ready" && !this.isInstanceBusy(inst) && inst.lastUsedAt < cutoff) {
        candidates.push(inst);
      }
    }
    if (candidates.length === 0) return;
    await this.withPlacementLock(async () => {
      if (this.closed) return;
      const freshCutoff = Date.now() - this.config.idleUnloadSeconds * 1000;
      for (const inst of candidates) {
        await this.stopInstanceIfIdleLocked(inst, "idle timeout", {
          saveSlotFilename: "idle_autosave.bin",
          idleCutoffMs: freshCutoff,
        });
      }
    });
  }

  private async saveSlotBestEffort(inst: ResidentInstanceInternal, slotId: number, filename: string): Promise<void> {
    try {
      await httpLoopbackRequest({
        port: inst.port,
        method: "POST",
        path: `/slots/${slotId}?action=save`,
        apiKey: inst.apiKey,
        body: { filename },
        timeoutMs: 10_000,
      });
    } catch {
      /* best effort */
    }
  }

  async ensureInitialized(force = false): Promise<DiscoveredLocalModel[]> {
    if (!this.enabled) {
      this.catalog = [];
      this.catalogById.clear();
      return [];
    }
    const fresh = !force && this.lastScanAt > 0 && Date.now() - this.lastScanAt < 60_000;
    if (fresh) return this.catalog;
    if (this.inflightScan) return this.inflightScan;

    const task = (async () => {
      const [llama, py] = await Promise.all([
        discoverLlamaServerBinary({
          dataDir: this.dataDir,
          configuredPath: this.config.llamaServerPath,
          channel: this.config.channel,
          exec: this.runtimeExec,
        }),
        discoverPythonTransformersRuntime({
          dataDir: this.dataDir,
          configuredPath: this.config.pythonPath,
          exec: this.runtimeExec,
        }),
      ]);
      this.llamaBinary = llama;
      this.pythonRuntime = py;
      const scanned = scanLocalModelCatalog(this.config, {
        canRunLlama: llama.available,
        canRunTransformers: py.available,
      });
      this.catalog = scanned;
      this.catalogById.clear();
      for (const m of scanned) {
        this.catalogById.set(m.id, m);
        this.catalogById.set(m.id.toLowerCase(), m);
      }
      this.lastScanAt = Date.now();
      return scanned;
    })().finally(() => {
      this.inflightScan = null;
    });

    this.inflightScan = task;
    return task;
  }

  resolveCatalogModel(modelId: string): DiscoveredLocalModel | null {
    const trimmed = modelId.trim();
    if (!trimmed) return null;
    const direct = this.catalogById.get(trimmed) ?? this.catalogById.get(trimmed.toLowerCase());
    if (direct) return direct;
    // Strip optional `:quant` suffix (e.g. `unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL`).
    if (!/^[A-Za-z]:[\\/]/.test(trimmed)) {
      const colonIdx = trimmed.indexOf(":");
      if (colonIdx > 0) {
        const bare = trimmed.slice(0, colonIdx).trim();
        return this.catalogById.get(bare) ?? this.catalogById.get(bare.toLowerCase()) ?? null;
      }
    }
    return null;
  }

  /**
   * Returns a `FleetModelServer` representation of all natively runnable local models so `MeshCache`
   * and `discoverLocalModelServers` expose them at priority 0 with full capability metadata.
   */
  async asFleetModelServer(): Promise<FleetModelServer | null> {
    if (!this.enabled) return null;
    const models = await this.ensureInitialized(false);
    if (models.length === 0) return null;
    const ids: string[] = [];
    const details: Record<string, FleetModelDetails> = {};
    for (const m of models) {
      ids.push(m.id);
      const baseDetails = discoveredModelToFleetDetails(m);
      const liveInst = this.getResidentInstance(m.id);
      details[m.id] = liveInst
        ? { ...baseDetails, contextLength: liveInst.contextLength, parallelSlots: liveInst.parallelSlots }
        : baseDetails;
    }
    const activeResident = [...this.instances.values()].find((i) => i.status === "ready");
    return {
      id: "ancilla-local:runtime",
      kind: "ancilla-local",
      label: "Ancilla Local Runtime",
      baseUrl: "http://127.0.0.1/ancilla-local/v1",
      reachable: true,
      models: ids,
      modelDetails: details,
      activeModel: activeResident?.modelId ?? ids[0],
      requiresAuth: false,
    };
  }

  private toSnapshot(inst: ResidentInstanceInternal): ResidentInstanceSnapshot {
    return {
      instanceId: inst.instanceId,
      modelId: inst.modelId,
      canonicalId: inst.canonicalId,
      aliases: [...inst.aliases],
      backend: inst.backend,
      port: inst.port,
      pid: inst.child.pid ?? null,
      gpuIds: [...inst.gpuIds],
      contextLength: inst.contextLength,
      parallelSlots: inst.parallelSlots,
      ...(inst.kvCacheType ? { kvCacheType: inst.kvCacheType } : {}),
      estimatedVramMiB: inst.estimatedVramMiB,
      status: inst.status,
      startedAt: inst.startedAt,
      lastUsedAt: inst.lastUsedAt,
      activeRequests: inst.activeRequests,
      ...(inst.slotSavePath ? { slotSavePath: inst.slotSavePath } : {}),
      logTail: inst.logLines.slice(-25),
    };
  }

  listInstances(): ResidentInstanceSnapshot[] {
    return [...this.instances.values()].map((i) => this.toSnapshot(i));
  }

  listMatchingResidentInstances(
    modelId?: string | null,
    opts?: { minContextLength?: number; includeStarting?: boolean; gpuIds?: readonly number[] | null },
  ): ResidentInstanceSnapshot[] {
    const allowedStatuses = opts?.includeStarting ? new Set(["ready", "starting"]) : new Set(["ready"]);
    const matchingList = [...this.instances.values()].filter((i) => allowedStatuses.has(i.status));
    if (matchingList.length === 0) return [];
    const targetGpuTag =
      opts?.gpuIds && opts.gpuIds.length > 0 ? [...opts.gpuIds].sort((a, b) => a - b).join(",") : null;
    const gpuMatches = (inst: ResidentInstanceInternal): boolean =>
      !targetGpuTag || [...inst.gpuIds].sort((a, b) => a - b).join(",") === targetGpuTag;
    const ctxMatches = (inst: ResidentInstanceInternal): boolean =>
      !opts?.minContextLength || inst.contextLength >= opts.minContextLength;

    let candidates: ResidentInstanceInternal[];
    if (!modelId || !modelId.trim()) {
      candidates = matchingList.filter((i) => ctxMatches(i) && gpuMatches(i));
    } else {
      const norm = modelId.trim().toLowerCase();
      const resolved = this.resolveCatalogModel(modelId);
      const resolvedCanon = resolved?.canonicalId.toLowerCase() ?? null;
      candidates = matchingList.filter((inst) => {
        if (!ctxMatches(inst) || !gpuMatches(inst)) return false;
        if (inst.modelId.toLowerCase() === norm || inst.canonicalId.toLowerCase() === norm) return true;
        if (inst.aliases.has(modelId) || [...inst.aliases].some((a) => a.toLowerCase() === norm)) return true;
        if (resolvedCanon && inst.canonicalId.toLowerCase() === resolvedCanon) return true;
        return false;
      });
    }

    candidates.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
    return candidates.map((inst) => {
      const snap = this.toSnapshot(inst);
      const pending = this.pendingLeaseCountFor(inst);
      return pending > 0 ? { ...snap, activeRequests: snap.activeRequests + pending } : snap;
    });
  }

  private findReusableResidentInstance(
    modelId: string,
    instanceKey: string,
    minContextLength: number,
    requestedGpuIds?: readonly number[] | null,
    hasExplicitContextLength = false,
  ): ResidentInstanceInternal | null {
    const exact = this.instances.get(instanceKey);
    if (exact && exact.status === "ready") return exact;
    if (!hasExplicitContextLength && (!requestedGpuIds || requestedGpuIds.length === 0)) {
      return this.getResidentInstance(modelId, { minContextLength });
    }
    if (requestedGpuIds && requestedGpuIds.length > 0 && !hasExplicitContextLength) {
      const targetTag = [...requestedGpuIds].sort((a, b) => a - b).join(",");
      const resolved = this.resolveCatalogModel(modelId);
      const targetCanon = resolved?.canonicalId.toLowerCase() ?? modelId.trim().toLowerCase();
      for (const inst of this.instances.values()) {
        if (inst.status !== "ready") continue;
        if (inst.contextLength < minContextLength) continue;
        const matchesModel =
          inst.modelId.toLowerCase() === modelId.trim().toLowerCase() ||
          inst.canonicalId.toLowerCase() === targetCanon ||
          [...inst.aliases].some((a) => a.toLowerCase() === modelId.trim().toLowerCase());
        if (!matchesModel) continue;
        if ([...inst.gpuIds].sort((a, b) => a - b).join(",") === targetTag) {
          return inst;
        }
      }
    }
    return null;
  }

  getResidentInstance(
    modelId?: string | null,
    opts?: { minContextLength?: number; includeStarting?: boolean },
  ): ResidentInstanceInternal | null {
    const allowedStatuses = opts?.includeStarting ? new Set(["ready", "starting"]) : new Set(["ready"]);
    const matchingList = [...this.instances.values()].filter((i) => allowedStatuses.has(i.status));
    if (matchingList.length === 0) return null;
    if (!modelId || !modelId.trim()) {
      matchingList.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
      return matchingList[0] ?? null;
    }
    const norm = modelId.trim().toLowerCase();
    for (const inst of matchingList) {
      if (inst.modelId.toLowerCase() === norm || inst.canonicalId.toLowerCase() === norm) {
        if (!opts?.minContextLength || inst.contextLength >= opts.minContextLength) {
          return inst;
        }
      }
      for (const alias of inst.aliases) {
        if (alias.toLowerCase() === norm) {
          if (!opts?.minContextLength || inst.contextLength >= opts.minContextLength) {
            return inst;
          }
        }
      }
    }
    const resolved = this.resolveCatalogModel(modelId);
    if (resolved) {
      const targetCtx = opts?.minContextLength ?? resolved.loadSettings.contextLength ?? resolved.contextLength;
      const key = `${resolved.canonicalId}@${targetCtx}`;
      const byKey = this.instances.get(key);
      if (byKey && allowedStatuses.has(byKey.status)) return byKey;
      // Only reuse a same-canonical instance if its context window satisfies the requested alias/context
      // (so requesting `qwen4-long` at 131K does not silently reuse a 65K `qwen4` instance).
      const byCanonical = matchingList.find(
        (i) =>
          i.canonicalId.toLowerCase() === resolved.canonicalId.toLowerCase() &&
          (!opts?.minContextLength || i.contextLength >= opts.minContextLength),
      );
      if (byCanonical) return byCanonical;
    }
    return null;
  }

  private resolveAcceleratorDeviceArg(gpuIds: readonly number[]): string | null {
    if (gpuIds.length === 0) return null;
    const detected = this.llamaBinary?.devices ?? [];
    const accelDevices = detected.filter((d) => /^(?:cuda|vulkan|rocm|hip)\d+$/i.test(d.id));
    if (accelDevices.length === 0) return null;

    const byNum = new Map<number, string>();
    for (const d of accelDevices) {
      const m = /^([A-Za-z]+)(\d+)$/.exec(d.id);
      if (!m) continue;
      byNum.set(Number.parseInt(m[2]!, 10), d.id);
    }

    // When CUDA_VISIBLE_DEVICES restricts or reorders NVML GPU indices (numeric or UUID), llama-server
    // enumerates CUDA devices sequentially starting at cuda0. Map NVML physical
    // indices to CUDA visible ordinals before looking up byNum.
    const cudaVisible = parseCudaVisibleDevicesEnv();
    const visibleIndices =
      cudaVisible.restricted && cudaVisible.numericIndices && cudaVisible.numericIndices.length > 0
        ? cudaVisible.numericIndices
        : cudaVisible.restricted
          ? this.visibleCudaNvmlIndices
          : null;
    const mapped = gpuIds
      .map((nvmlId) => {
        if (cudaVisible.restricted && visibleIndices !== null) {
          const ordinal = visibleIndices.indexOf(nvmlId);
          if (ordinal >= 0) {
            return byNum.get(ordinal);
          }
          return undefined;
        }
        const direct = byNum.get(nvmlId);
        if (direct) return direct;
        // Fallback only when CUDA_VISIBLE_DEVICES uses UUID(s) and hardware visibility has not yet been resolved
        if (cudaVisible.restricted && visibleIndices === null && gpuIds.length === 1 && accelDevices.length === 1) {
          return accelDevices[0]!.id;
        }
        return undefined;
      })
      .filter((d): d is string => Boolean(d));
    return mapped.length > 0 ? mapped.join(",") : null;
  }

  private buildLlamaArgs(params: {
    model: DiscoveredLocalModel;
    port: number;
    contextLength: number;
    parallelSlots: number;
    kvCacheType: "f16" | "q8_0" | "q4_0";
    gpuIds: number[];
    fitMode: "on" | "off";
    slotSavePath: string;
    apiKeyFile: string;
    apiKey: string;
    includeMtp: boolean;
  }): { args: string[]; usedKvUnified: boolean; usedKvUnifiedPerSlot: boolean } {
    const { model, port, contextLength, parallelSlots, kvCacheType, gpuIds, fitMode, slotSavePath, apiKeyFile, apiKey } = params;
    const caps = this.llamaBinary?.capabilities;
    // llama-server divides --ctx-size across --parallel slots, so size the shared pool to
    // perSlotCtx * parallelSlots (capped to the model's native max context length).
    const maxNativeCtx = model.maxContextLength && model.maxContextLength > 0 ? model.maxContextLength : 262_144;
    const totalCtxSize = Math.min(maxNativeCtx, Math.max(contextLength, contextLength * Math.max(1, parallelSlots)));
    const usedKvUnified = caps?.kvUnified !== false;
    const usedKvUnifiedPerSlot = usedKvUnified && caps?.kvUnifiedPerSlot === true;

    const args: string[] = [
      "-m",
      model.modelPath,
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--alias",
      model.id,
      "--ctx-size",
      String(totalCtxSize),
      "--parallel",
      String(parallelSlots),
    ];

    if (usedKvUnified) {
      args.push("--kv-unified");
      if (usedKvUnifiedPerSlot) {
        args.push("--kv-unified-per-slot", String(contextLength));
      }
    }

    if (caps?.flashAttnArg === false) {
      args.push("-fa");
    } else {
      args.push("--flash-attn", "on");
    }

    args.push(
      "--no-context-shift",
      "--cache-type-k",
      kvCacheType,
      "--cache-type-v",
      kvCacheType,
      "--jinja",
      "--slots",
      "--slot-save-path",
      slotSavePath,
      "--props",
      "--metrics",
      "-ngl",
      "-1",
    );

    if (caps?.fit !== false) {
      args.push("--fit", fitMode);
    }

    if (caps?.apiKeyFile === false) {
      args.push("--api-key", apiKey);
    } else {
      args.push("--api-key-file", apiKeyFile);
    }
    args.push("--no-warmup");

    const devArg = this.resolveAcceleratorDeviceArg(gpuIds);
    if (devArg) {
      args.push("--device", devArg);
    }

    if (model.mmprojPath && existsSync(model.mmprojPath)) {
      args.push("--mmproj", model.mmprojPath);
    }

    if (params.includeMtp && model.loadSettings.useMtp !== false && model.mtpDraftPath && existsSync(model.mtpDraftPath)) {
      if (caps?.specDraftModel === false) {
        args.push("-md", model.mtpDraftPath);
      } else {
        args.push("--spec-draft-model", model.mtpDraftPath, "--spec-draft-n-max", "3");
      }
    }

    if (model.supportedReasoningEfforts.length > 0) {
      if (caps?.reasoning !== false) {
        const reasoningMode = model.loadSettings.reasoning ?? "on";
        args.push("--reasoning", reasoningMode);
      }
      if (model.modelFamily === "qwen") {
        args.push("--chat-template-kwargs", JSON.stringify({ preserve_thinking: true }));
      }
    }

    return { args, usedKvUnified, usedKvUnifiedPerSlot };
  }

  private async restoreAutosaveBestEffort(inst: ResidentInstanceInternal): Promise<void> {
    if (!this.config.keepKvOnUnload || inst.backend !== "llama.cpp" || !inst.slotSavePath) return;
    const candidates = ["evict_autosave.bin", "idle_autosave.bin"];
    const maxAgeMs = 3_600_000;
    const now = Date.now();
    let newest: { name: string; fullPath: string; mtimeMs: number } | null = null;
    for (const name of candidates) {
      const fullPath = join(inst.slotSavePath, name);
      try {
        const st = statSync(fullPath);
        if (st.isFile() && st.size > 0 && now - st.mtimeMs <= maxAgeMs) {
          if (!newest || st.mtimeMs > newest.mtimeMs) {
            newest = { name, fullPath, mtimeMs: st.mtimeMs };
          }
        }
      } catch {
        /* ignore missing autosave */
      }
    }
    if (!newest) return;
    try {
      await httpLoopbackRequest({
        port: inst.port,
        method: "POST",
        path: "/slots/0?action=restore",
        apiKey: inst.apiKey,
        body: { filename: newest.name },
        timeoutMs: 10_000,
      });
    } catch {
      /* best effort restore */
    } finally {
      // Remove consumed autosave file so disk usage does not grow unbounded.
      try {
        unlinkSync(newest.fullPath);
      } catch {
        /* ignore */
      }
    }
  }

  private async spawnInstanceLocked(params: {
    instanceId: string;
    model: DiscoveredLocalModel;
    contextLength: number;
    parallelSlots: number;
    kvCacheType: "f16" | "q8_0" | "q4_0";
    gpuIds: number[];
    fitMode: "on" | "off";
    estimatedVramMiB: number;
    includeMtp: boolean;
  }): Promise<{
    inst: ResidentInstanceInternal;
    usedKvUnified: boolean;
    usedKvUnifiedPerSlot: boolean;
    getExitState: () => { exitedCode: number | null; exitedSignal: NodeJS.Signals | null; spawnError: Error | null };
  }> {
    const port = await allocateLoopbackPort();
    const apiKey = randomBytes(24).toString("hex");
    const runtimeBase = this.dataDir !== ":memory:" ? join(this.dataDir, "runtime") : join(process.cwd(), ".ancilla-runtime-tmp");
    const slotsRoot = join(runtimeBase, "slots", sanitizeSlug(params.model.canonicalId));
    const authRoot = join(runtimeBase, "auth");
    mkdirSync(slotsRoot, { recursive: true });
    mkdirSync(authRoot, { recursive: true });

    let command: string;
    let args: string[];
    let env: NodeJS.ProcessEnv;
    let apiKeyFile: string | undefined;
    let usedKvUnified = false;
    let usedKvUnifiedPerSlot = false;

    if (params.model.backend === "llama.cpp") {
      if (!this.llamaBinary?.available || !this.llamaBinary.path) {
        throw new Error("llama-server binary is not available.");
      }
      apiKeyFile = join(authRoot, `llama-${port}-${randomBytes(6).toString("hex")}.key`);
      writeFileSync(apiKeyFile, `${apiKey}\n`, { encoding: "utf8", mode: 0o600 });
      command = this.llamaBinary.path;
      const built = this.buildLlamaArgs({
        model: params.model,
        port,
        contextLength: params.contextLength,
        parallelSlots: params.parallelSlots,
        kvCacheType: params.kvCacheType,
        gpuIds: params.gpuIds,
        fitMode: params.fitMode,
        slotSavePath: slotsRoot,
        apiKeyFile,
        apiKey,
        includeMtp: params.includeMtp,
      });
      args = built.args;
      usedKvUnified = built.usedKvUnified;
      usedKvUnifiedPerSlot = built.usedKvUnifiedPerSlot;
      env = buildRuntimeSpawnEnv(this.llamaBinary.libraryPaths);
    } else {
      if (!this.pythonRuntime?.available || !this.pythonRuntime.path) {
        throw new Error("No Python environment with torch and transformers is available for safetensors models.");
      }
      const workerScript = ensureHfWorkerScript(runtimeBase);
      command = this.pythonRuntime.path;
      args = [
        workerScript,
        "--model-dir",
        params.model.modelPath,
        "--alias",
        params.model.id,
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--max-ctx",
        String(params.contextLength),
      ];
      const extraEnv: Record<string, string> = {
        ANCILLA_WORKER_API_KEY: apiKey,
        PYTHONUNBUFFERED: "1",
      };
      if (params.gpuIds.length > 0) {
        extraEnv["CUDA_VISIBLE_DEVICES"] = params.gpuIds.join(",");
      }
      env = buildRuntimeSpawnEnv([], extraEnv);
    }

    const spawned = this.spawner({
      backend: params.model.backend,
      command,
      args,
      env,
      ...(apiKeyFile ? { apiKeyFile } : {}),
    });

    const inst: ResidentInstanceInternal = {
      instanceId: params.instanceId,
      modelId: params.model.id,
      canonicalId: params.model.canonicalId,
      aliases: new Set([params.model.id, params.model.canonicalId]),
      backend: params.model.backend,
      port,
      apiKey,
      ...(spawned.apiKeyFile ? { apiKeyFile: spawned.apiKeyFile } : {}),
      child: spawned.child,
      gpuIds: [...params.gpuIds],
      contextLength: params.contextLength,
      parallelSlots: params.parallelSlots,
      ...(params.model.backend === "llama.cpp" ? { kvCacheType: params.kvCacheType } : {}),
      estimatedVramMiB: params.estimatedVramMiB,
      status: "starting",
      startedAt: Date.now(),
      lastUsedAt: Date.now(),
      activeRequests: 0,
      slotSavePath: slotsRoot,
      logLines: [],
    };

    const appendLog = (chunk: Buffer) => {
      const lines = chunk
        .toString("utf8")
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter((l) => l.length > 0);
      for (const line of lines) {
        inst.logLines.push(line);
        if (inst.logLines.length > 160) inst.logLines.shift();
      }
    };
    inst.child.stdout?.on("data", appendLog);
    inst.child.stderr?.on("data", appendLog);

    let exitedCode: number | null = null;
    let exitedSignal: NodeJS.Signals | null = null;
    let spawnError: Error | null = null;

    inst.child.on("error", (err) => {
      spawnError = err;
    });
    inst.child.on("exit", (code, signal) => {
      exitedCode = code;
      exitedSignal = signal;
      this.cleanupKeyFile(inst);
      if (this.instances.get(inst.instanceId) === inst) {
        this.instances.delete(inst.instanceId);
      }
      this.invalidateHardwareCache();
    });

    this.instances.set(inst.instanceId, inst);
    this.invalidateHardwareCache();
    this.log(
      `[local-runtime] starting ${inst.backend} model=${inst.modelId} port=${port} gpus=[${inst.gpuIds.join(",")}] ctx=${inst.contextLength}`,
    );

    return {
      inst,
      usedKvUnified,
      usedKvUnifiedPerSlot,
      getExitState: () => ({ exitedCode, exitedSignal, spawnError }),
    };
  }

  private async waitForInstanceReady(params: {
    inst: ResidentInstanceInternal;
    model: DiscoveredLocalModel;
    configuredContextLength: number;
    usedKvUnified: boolean;
    usedKvUnifiedPerSlot: boolean;
    getExitState: () => { exitedCode: number | null; exitedSignal: NodeJS.Signals | null; spawnError: Error | null };
  }): Promise<ResidentInstanceInternal> {
    const { inst, model, configuredContextLength, usedKvUnified, usedKvUnifiedPerSlot, getExitState } = params;
    const deadline = Date.now() + this.loadTimeoutMs;
    while (Date.now() < deadline) {
      if (this.closed) {
        await this.stopInstance(inst, "server closing");
        throw new Error("Local runtime is shutting down.");
      }
      const { exitedCode, exitedSignal, spawnError } = getExitState();
      if (spawnError) {
        await this.stopInstance(inst, "spawn error");
        throw new Error(`Failed to spawn ${inst.backend} for "${inst.modelId}": ${spawnError.message}`);
      }
      if (exitedCode !== null || exitedSignal !== null) {
        const tail = inst.logLines.slice(-8).join(" | ");
        this.instances.delete(inst.instanceId);
        this.invalidateHardwareCache();
        throw new Error(
          `${inst.backend} exited during startup for "${inst.modelId}" (code=${exitedCode ?? "null"}, signal=${exitedSignal ?? "null"})${tail ? `: ${tail}` : ""}`,
        );
      }
      try {
        const health = await httpLoopbackRequest({
          port: inst.port,
          method: "GET",
          path: "/health",
          apiKey: inst.apiKey,
          timeoutMs: 2000,
        });
        if (health.status === 200) {
          // Probe /props once so inst.contextLength & parallelSlots reflect ground-truth per-slot
          // limits (including any dynamic reduction applied by llama-server --fit on).
          try {
            const propsRes = await httpLoopbackRequest({
              port: inst.port,
              method: "GET",
              path: "/props",
              apiKey: inst.apiKey,
              timeoutMs: 2000,
            });
            if (propsRes.status === 200) {
              const parsed = JSON.parse(propsRes.body) as {
                total_slots?: unknown;
                default_generation_settings?: { n_ctx?: unknown };
              };
              const liveSlots = parsed?.total_slots;
              if (typeof liveSlots === "number" && Number.isFinite(liveSlots) && liveSlots > 0) {
                inst.parallelSlots = Math.trunc(liveSlots);
              }
              const liveCtx = parsed?.default_generation_settings?.n_ctx;
              if (typeof liveCtx === "number" && Number.isFinite(liveCtx) && liveCtx > 0) {
                const rawLiveCtx = Math.trunc(liveCtx);
                // Without --kv-unified-per-slot, llama-server reports the total unified pool across
                // all parallel slots; divide down to guaranteed per-slot context so auto-compaction
                // fires safely under dual-slot concurrent usage.
                if (
                  inst.backend === "llama.cpp" &&
                  usedKvUnified &&
                  !usedKvUnifiedPerSlot &&
                  inst.parallelSlots > 1 &&
                  rawLiveCtx > configuredContextLength
                ) {
                  inst.contextLength = Math.max(1024, Math.floor(rawLiveCtx / inst.parallelSlots));
                } else {
                  inst.contextLength = rawLiveCtx;
                }
              }
            }
          } catch {
            /* keep configured contextLength / parallelSlots */
          }
          await this.restoreAutosaveBestEffort(inst);
          inst.status = "ready";
          inst.lastUsedAt = Date.now();
          this.invalidateHardwareCache();
          // Also attach any other aliases pointing to the same canonical model + context.
          for (const entry of this.catalog) {
            if (
              entry.canonicalId === model.canonicalId &&
              (entry.loadSettings.contextLength ?? entry.contextLength) === configuredContextLength
            ) {
              inst.aliases.add(entry.id);
            }
          }
          this.log(
            `[local-runtime] ready model=${inst.modelId} port=${inst.port} ctx=${inst.contextLength} slots=${inst.parallelSlots} in ${Date.now() - inst.startedAt}ms`,
          );
          return inst;
        }
        if (health.status === 500) {
          await this.stopInstance(inst, "worker load error");
          throw new Error(`Model "${inst.modelId}" failed to load: ${health.body.slice(0, 400)}`);
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith(`Model "${inst.modelId}" failed to load:`)) {
          throw err;
        }
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    const tail = inst.logLines.slice(-8).join(" | ");
    await this.stopInstance(inst, "startup timeout");
    throw new Error(`Timed out waiting for "${inst.modelId}" to become ready (${this.loadTimeoutMs}ms)${tail ? `: ${tail}` : ""}`);
  }

  private cleanupKeyFile(inst: ResidentInstanceInternal): void {
    if (!inst.apiKeyFile) return;
    const f = inst.apiKeyFile;
    inst.apiKeyFile = undefined;
    try {
      unlinkSync(f);
    } catch {
      /* ignore already-deleted key file */
    }
  }

  private async stopInstance(inst: ResidentInstanceInternal, reason: string): Promise<void> {
    if (inst.status === "stopping" && inst.child.exitCode !== null) {
      this.instances.delete(inst.instanceId);
      this.cleanupKeyFile(inst);
      this.invalidateHardwareCache();
      return;
    }
    inst.status = "stopping";
    this.instances.delete(inst.instanceId);
    this.invalidateHardwareCache();
    this.log(`[local-runtime] stopping model=${inst.modelId} pid=${inst.child.pid ?? "?"} (${reason})`);

    const killProc = (sig: NodeJS.Signals) => {
      if (process.platform !== "win32" && inst.child.pid) {
        try {
          process.kill(-inst.child.pid, sig);
          return;
        } catch {
          /* fall through */
        }
      }
      try {
        inst.child.kill(sig);
      } catch {
        /* ignore */
      }
    };

    if (inst.child.exitCode === null && !inst.child.killed) {
      await new Promise<void>((resolvePromise) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(forceTimer);
          resolvePromise();
        };
        inst.child.once("exit", finish);
        killProc("SIGTERM");
        const forceTimer = setTimeout(() => {
          killProc("SIGKILL");
          setTimeout(finish, 400).unref?.();
        }, 4000);
        forceTimer.unref?.();
      });
    }
    this.cleanupKeyFile(inst);
  }

  /**
   * Ensures `modelId` is loaded and ready on an optimal GPU slot, returning its direct loopback
   * endpoint and auth key. Reuses warm resident instances in <1ms; deduplicates concurrent loads.
   */
  async ensureModelReady(
    modelId: string,
    opts: LoadModelOptions = {},
  ): Promise<{
    instance: ResidentInstanceSnapshot;
    upstreamBaseUrl: string;
    apiKey: string;
    port: number;
    resolvedModelId: string;
    acquireRequestLease: () => () => void;
    releaseLease?: () => void;
  }> {
    if (!this.enabled) {
      throw new Error("Ancilla local runtime is disabled.");
    }
    await this.ensureInitialized(false);
    const model = this.resolveCatalogModel(modelId);
    if (!model) {
      throw new RuntimeModelNotFoundError(`Model "${modelId}" was not found in the local runtime catalog.`);
    }

    const contextLength = opts.contextLength ?? model.loadSettings.contextLength ?? model.contextLength;
    const parallelSlots =
      opts.parallelSlots ?? model.loadSettings.parallelSlots ?? this.config.defaultParallelSlots;
    const kvCacheType = opts.kvCacheType ?? model.loadSettings.kvCacheType ?? this.config.defaultKvCacheType;
    const requestedGpuIds = opts.gpuIds !== undefined ? opts.gpuIds : model.loadSettings.gpuIds;
    const gpuTag = requestedGpuIds && requestedGpuIds.length > 0 ? `@gpu:${[...requestedGpuIds].sort((a, b) => a - b).join(",")}` : "";
    const instanceKey = `${model.canonicalId}@${contextLength}${gpuTag}`;
    const acquireLease = opts.acquireLease === true;

    for (let attemptIdx = 0; attemptIdx < 2; attemptIdx += 1) {
      // Fast path: already resident and ready.
      const existing = this.findReusableResidentInstance(
        modelId,
        instanceKey,
        contextLength,
        requestedGpuIds,
        opts.contextLength !== undefined,
      );
      if (existing && existing.status === "ready" && this.instances.get(existing.instanceId) === existing) {
        existing.lastUsedAt = Date.now();
        if (acquireLease) {
          const releaseLease = this.acquireLeaseForInstance(existing);
          return this.wrapInstanceHandle(existing, releaseLease);
        }
        return this.wrapInstanceHandle(existing);
      }

      const sortedRequestedGpus =
        requestedGpuIds && requestedGpuIds.length > 0 ? [...requestedGpuIds].sort((a, b) => a - b) : null;
      const releasePending = acquireLease
        ? this.addPendingLease({
            instanceKey,
            canonicalId: model.canonicalId,
            minContextLength: contextLength,
            requestedGpuIds: sortedRequestedGpus,
            allowLargerContextReuse: !opts.gpuIds && !opts.contextLength,
          })
        : null;
      try {
        // Deduplicate concurrent cold loads for the exact same instance key or compatible `@gpu:X` load.
        let loadTask = this.inflightLoads.get(instanceKey);
        if (!loadTask) {
          for (const [k, existingTask] of this.inflightLoads.entries()) {
            const meta = this.inflightLoadMeta.get(k);
            if (!meta) continue;
            if (meta.canonicalId !== model.canonicalId) continue;
            if (opts.contextLength !== undefined ? meta.contextLength !== contextLength : meta.contextLength < contextLength) {
              continue;
            }
            const knownGpus = meta.gpuIds ?? meta.requestedGpuIds;
            if (sortedRequestedGpus) {
              if (knownGpus && knownGpus.join(",") === sortedRequestedGpus.join(",")) {
                loadTask = existingTask;
                break;
              }
            } else if (!knownGpus || knownGpus.length > 0) {
              loadTask = existingTask;
              break;
            }
          }
        }
        if (!loadTask) {
          this.inflightLoadMeta.set(instanceKey, {
            canonicalId: model.canonicalId,
            contextLength,
            requestedGpuIds: sortedRequestedGpus,
            gpuIds: sortedRequestedGpus,
          });
          loadTask = (async () => {
            const effectiveModel: DiscoveredLocalModel = {
              ...model,
              contextLength,
              loadSettings: {
                ...model.loadSettings,
                contextLength,
                parallelSlots,
                kvCacheType,
              },
            };

            const tryPlanAndSpawn = async (includeMtp: boolean): Promise<{
              spawned: Awaited<ReturnType<LocalRuntimeManager["spawnInstanceLocked"]>>;
              plan: GpuPlacementPlan;
            }> => {
              for (let waitRound = 0; waitRound < 6; waitRound += 1) {
                const outcome = await this.withPlacementLock(async () => {
                  const already = this.findReusableResidentInstance(
                    modelId,
                    instanceKey,
                    contextLength,
                    requestedGpuIds,
                    opts.contextLength !== undefined,
                  );
                  if (already && already.status === "ready" && this.instances.get(already.instanceId) === already) {
                    return { kind: "ready" as const, inst: already };
                  }

                  const hardware = await this.getHardwareSummary(false);
                  const plan = planGpuPlacement({
                    model: effectiveModel,
                    gpus: hardware.gpus,
                    resident: this.listInstancesForPlacement(),
                    requestedGpuIds,
                    cohostPolicy: this.config.cohostPolicy,
                    keepExisting: opts.keepExisting,
                  });
                  if (plan.conflictReason) {
                    if (plan.blockedByStarting) {
                      const otherStarting = [...this.inflightLoads.entries()]
                        .filter(([k]) => k !== instanceKey)
                        .map(([, p]) => p);
                      if (otherStarting.length > 0 && waitRound < 5) {
                        return { kind: "wait" as const, waiters: otherStarting };
                      }
                    }
                    throw new RuntimeBusyError(plan.conflictReason);
                  }

                  for (const evictId of plan.evictIds) {
                    const target = this.instances.get(evictId);
                    if (!target) continue;
                    if (this.isInstanceBusy(target)) {
                      throw new RuntimeBusyError(
                        `Cannot evict active model "${target.modelId}" while a request or cold load is in progress.`,
                      );
                    }
                    const stopped = await this.stopInstanceIfIdleLocked(target, `evicted for ${model.id}`, {
                      saveSlotFilename: "evict_autosave.bin",
                    });
                    if (!stopped && this.instances.get(evictId) === target) {
                      throw new RuntimeBusyError(
                        `Cannot evict active model "${target.modelId}" while a request or cold load is in progress.`,
                      );
                    }
                  }

                  const spawned = await this.spawnInstanceLocked({
                    instanceId: instanceKey,
                    model: effectiveModel,
                    contextLength,
                    parallelSlots,
                    kvCacheType,
                    gpuIds: plan.gpuIds,
                    fitMode: model.loadSettings.fitMode ?? plan.fitMode,
                    estimatedVramMiB: plan.estimatedVramMiB,
                    includeMtp,
                  });
                  const meta = this.inflightLoadMeta.get(instanceKey);
                  if (meta) meta.gpuIds = [...plan.gpuIds].sort((a, b) => a - b);
                  return { kind: "spawned" as const, spawned, plan };
                });

                if (outcome.kind === "ready") {
                  return {
                    spawned: {
                      inst: outcome.inst,
                      usedKvUnified: false,
                      usedKvUnifiedPerSlot: false,
                      getExitState: () => ({ exitedCode: null, exitedSignal: null, spawnError: null }),
                    },
                    plan: {
                      gpuIds: outcome.inst.gpuIds,
                      evictIds: [],
                      fitMode: "on",
                      estimatedVramMiB: outcome.inst.estimatedVramMiB,
                    },
                  };
                }
                if (outcome.kind === "wait") {
                  await Promise.allSettled(outcome.waiters);
                  continue;
                }
                return { spawned: outcome.spawned, plan: outcome.plan };
              }
              throw new RuntimeBusyError(`GPUs remained busy while scheduling "${model.id}".`);
            };

            const wantMtp = effectiveModel.hasMtp && effectiveModel.loadSettings.useMtp !== false;
            const attempt = await tryPlanAndSpawn(wantMtp);
            if (attempt.spawned.inst.status === "ready") {
              return attempt.spawned.inst;
            }

            try {
              return await this.waitForInstanceReady({
                inst: attempt.spawned.inst,
                model: effectiveModel,
                configuredContextLength: contextLength,
                usedKvUnified: attempt.spawned.usedKvUnified,
                usedKvUnifiedPerSlot: attempt.spawned.usedKvUnifiedPerSlot,
                getExitState: attempt.spawned.getExitState,
              });
            } catch (firstErr) {
              // Automatic fallback if optional MTP speculative draft failed on a newer/incompatible GGUF.
              if (effectiveModel.backend === "llama.cpp" && wantMtp) {
                this.log(
                  `[local-runtime] retrying "${model.id}" without MTP draft after error: ${firstErr instanceof Error ? firstErr.message : String(firstErr)}`,
                );
                const retryAttempt = await tryPlanAndSpawn(false);
                if (retryAttempt.spawned.inst.status === "ready") {
                  return retryAttempt.spawned.inst;
                }
                return this.waitForInstanceReady({
                  inst: retryAttempt.spawned.inst,
                  model: effectiveModel,
                  configuredContextLength: contextLength,
                  usedKvUnified: retryAttempt.spawned.usedKvUnified,
                  usedKvUnifiedPerSlot: retryAttempt.spawned.usedKvUnifiedPerSlot,
                  getExitState: retryAttempt.spawned.getExitState,
                });
              }
              throw firstErr;
            }
          })().finally(() => {
            this.inflightLoads.delete(instanceKey);
            this.inflightLoadMeta.delete(instanceKey);
          });

          this.inflightLoads.set(instanceKey, loadTask);
        }

        const loaded = await loadTask;
        if (loaded.status !== "ready" || this.instances.get(loaded.instanceId) !== loaded) {
          if (this.closed) {
            throw new Error("Local runtime is shutting down.");
          }
          if (attemptIdx === 0) {
            continue;
          }
          throw new RuntimeBusyError(`Model "${loaded.modelId}" stopped before request lease could be acquired.`);
        }
        loaded.lastUsedAt = Date.now();
        if (acquireLease) {
          const releaseLease = this.acquireLeaseForInstance(loaded);
          return this.wrapInstanceHandle(loaded, releaseLease);
        }
        return this.wrapInstanceHandle(loaded);
      } finally {
        releasePending?.();
      }
    }

    throw new RuntimeBusyError(`Model "${model.id}" could not be acquired; retry request.`);
  }

  private wrapInstanceHandle(inst: ResidentInstanceInternal, preAcquiredRelease?: () => void) {
    return {
      instance: this.toSnapshot(inst),
      upstreamBaseUrl: `http://127.0.0.1:${inst.port}/v1`,
      apiKey: inst.apiKey,
      port: inst.port,
      resolvedModelId: inst.modelId,
      acquireRequestLease: () => this.acquireLeaseForInstance(inst),
      ...(preAcquiredRelease ? { releaseLease: preAcquiredRelease } : {}),
    };
  }

  async unloadModel(modelId: string, opts: { force?: boolean } = {}): Promise<{ unloaded: string[] }> {
    if (opts.force) {
      const target =
        this.getResidentInstance(modelId, { includeStarting: true }) ?? this.instances.get(modelId);
      if (!target) {
        return { unloaded: [] };
      }
      await this.stopInstance(target, "forced unload");
      return { unloaded: [target.modelId] };
    }
    return await this.withPlacementLock(async () => {
      const target =
        this.getResidentInstance(modelId, { includeStarting: true }) ?? this.instances.get(modelId);
      if (!target) {
        return { unloaded: [] };
      }
      const busyCount = target.activeRequests + this.pendingLeaseCountFor(target);
      if (busyCount > 0 || target.status === "starting") {
        throw new RuntimeBusyError(
          `Model "${target.modelId}" has ${Math.max(1, busyCount)} active request(s). Pass force=true to terminate.`,
        );
      }
      const stopped = await this.stopInstanceIfIdleLocked(target, "manual unload");
      return { unloaded: stopped ? [target.modelId] : [] };
    });
  }

  async unloadAll(opts: { force?: boolean } = {}): Promise<{ unloaded: string[]; skippedBusy: string[] }> {
    if (opts.force) {
      const unloaded: string[] = [];
      for (const inst of [...this.instances.values()]) {
        await this.stopInstance(inst, "forced unload-all");
        unloaded.push(inst.modelId);
      }
      return { unloaded, skippedBusy: [] };
    }
    return await this.withPlacementLock(async () => {
      const unloaded: string[] = [];
      const skippedBusy: string[] = [];
      for (const inst of [...this.instances.values()]) {
        if (this.isInstanceBusy(inst)) {
          skippedBusy.push(inst.modelId);
          continue;
        }
        const stopped = await this.stopInstanceIfIdleLocked(inst, "unload-all");
        if (stopped) unloaded.push(inst.modelId);
        else skippedBusy.push(inst.modelId);
      }
      return { unloaded, skippedBusy };
    });
  }

  /**
   * Unloads idle native models before handing VRAM to an external local service (such as visual
   * image generation on `ancilla-media`), checkpointing warm KV slots when `keepKvOnUnload` is
   * enabled. Active streams and in-progress cold loads are never disrupted.
   */
  async unloadIdleForExternalVram(): Promise<{ unloaded: string[] }> {
    return await this.withPlacementLock(async () => {
      const unloaded: string[] = [];
      for (const inst of [...this.instances.values()]) {
        const stopped = await this.stopInstanceIfIdleLocked(inst, "external vram handoff", {
          saveSlotFilename: "idle_autosave.bin",
        });
        if (stopped) unloaded.push(inst.modelId);
      }
      return { unloaded };
    });
  }

  private normalizeContentForTokenize(content: unknown): string {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const item of content) {
        if (typeof item === "string") {
          parts.push(item);
        } else if (item && typeof item === "object") {
          const obj = item as { type?: unknown; text?: unknown };
          if (typeof obj.text === "string") parts.push(obj.text);
        }
      }
      return parts.join("\n");
    }
    return content == null ? "" : String(content);
  }

  /**
   * Exact token counting against a resident local model without triggering a cold 25s model load.
   * For `llama-server`, applies the model's Jinja chat template (`/apply-template`) then runs `/tokenize`.
   */
  async countTokens(
    modelId: string,
    payload: { messages?: unknown[]; content?: string; system?: unknown },
  ): Promise<{ status: number; body: Record<string, unknown> } | null> {
    const inst = this.getResidentInstance(modelId);
    if (!inst) return null;
    const release = this.tryAcquireInlineLease(inst);
    if (!release) return null;
    try {
      if (inst.backend === "transformers") {
        const resp = await httpLoopbackRequest({
          port: inst.port,
          method: "POST",
          path: "/v1/chat/count_tokens",
          apiKey: inst.apiKey,
          body: payload,
          timeoutMs: 5000,
        });
        try {
          return { status: resp.status, body: JSON.parse(resp.body) as Record<string, unknown> };
        } catch {
          return null;
        }
      }

      let textToTokenize = typeof payload.content === "string" ? payload.content : "";
      let usedTemplate = false;
      const rawMessages: unknown[] = [];
      if (payload.system !== undefined && payload.system !== null) {
        const sysText = this.normalizeContentForTokenize(payload.system).trim();
        if (sysText) rawMessages.push({ role: "system", content: sysText });
      }
      if (Array.isArray(payload.messages)) {
        rawMessages.push(...payload.messages);
      }

      if (rawMessages.length > 0) {
        const normalizedMessages = rawMessages.map((m) => {
          if (!m || typeof m !== "object") return m;
          const rec = m as Record<string, unknown>;
          return {
            ...rec,
            content: rec["content"] === null ? "" : this.normalizeContentForTokenize(rec["content"]),
          };
        });
        try {
          const tmplRes = await httpLoopbackRequest({
            port: inst.port,
            method: "POST",
            path: "/apply-template",
            apiKey: inst.apiKey,
            body: { messages: normalizedMessages },
            timeoutMs: 4000,
          });
          if (tmplRes.status === 200) {
            const parsed = JSON.parse(tmplRes.body) as { prompt?: unknown };
            if (typeof parsed.prompt === "string") {
              textToTokenize = parsed.prompt;
              usedTemplate = true;
            }
          }
        } catch {
          /* fallback to serialized messages text */
        }
        if (!textToTokenize) {
          textToTokenize = normalizedMessages
            .map((m) =>
              m && typeof m === "object"
                ? `${String((m as { role?: unknown }).role ?? "")}: ${this.normalizeContentForTokenize((m as { content?: unknown }).content)}`
                : "",
            )
            .join("\n");
        }
      }

      const tokRes = await httpLoopbackRequest({
        port: inst.port,
        method: "POST",
        path: "/tokenize",
        apiKey: inst.apiKey,
        body: usedTemplate
          ? { content: textToTokenize, add_special: false, parse_special: true }
          : { content: textToTokenize, add_special: true, parse_special: true },
        timeoutMs: 4000,
      });
      if (tokRes.status !== 200) return null;
      try {
        const parsed = JSON.parse(tokRes.body) as { tokens?: unknown };
        const tokens = Array.isArray(parsed.tokens) ? parsed.tokens : [];
        return {
          status: 200,
          body: {
            count: tokens.length,
            input_tokens: tokens.length,
            tokens,
            model: inst.modelId,
          },
        };
      } catch {
        return null;
      }
    } finally {
      release();
    }
  }

  /** Direct passthrough to `llama-server` / worker `/props`. */
  async fetchProps(modelId?: string | null): Promise<{ status: number; body: unknown }> {
    const inst = this.getResidentInstance(modelId);
    const release = inst ? this.tryAcquireInlineLease(inst) : null;
    if (!inst || !release) {
      return {
        status: 404,
        body: { error: { message: modelId ? `Model "${modelId}" is not currently loaded.` : "No local model is currently loaded." } },
      };
    }
    try {
      const res = await httpLoopbackRequest({ port: inst.port, method: "GET", path: "/props", apiKey: inst.apiKey, timeoutMs: 5000 });
      try {
        return { status: res.status, body: JSON.parse(res.body) };
      } catch {
        return { status: res.status, body: { raw: res.body } };
      }
    } finally {
      release();
    }
  }

  /** Direct passthrough to `llama-server` / worker `/slots`. */
  async fetchSlots(modelId?: string | null): Promise<{ status: number; body: unknown }> {
    const inst = this.getResidentInstance(modelId);
    const release = inst ? this.tryAcquireInlineLease(inst) : null;
    if (!inst || !release) {
      return {
        status: 404,
        body: { error: { message: modelId ? `Model "${modelId}" is not currently loaded.` : "No local model is currently loaded." } },
      };
    }
    try {
      const res = await httpLoopbackRequest({ port: inst.port, method: "GET", path: "/slots", apiKey: inst.apiKey, timeoutMs: 5000 });
      try {
        return { status: res.status, body: JSON.parse(res.body) };
      } catch {
        return { status: res.status, body: { raw: res.body } };
      }
    } finally {
      release();
    }
  }

  /** Direct KV-cache slot checkpoint action (`save` | `restore` | `erase`) with strict filename sanitization. */
  async executeSlotAction(params: {
    modelId?: string | null;
    slotId: number;
    action: "save" | "restore" | "erase";
    filename?: string;
  }): Promise<{ status: number; body: unknown }> {
    if (!Number.isInteger(params.slotId) || params.slotId < 0 || params.slotId > 64) {
      throw new RuntimeValidationError("slotId must be an integer between 0 and 64.");
    }
    if (params.action === "save" || params.action === "restore") {
      const fn = params.filename?.trim() ?? "";
      if (!SLOT_FILENAME_RE.test(fn) || fn.includes("..")) {
        throw new RuntimeValidationError("filename must match ^[A-Za-z0-9._-]{1,120}$ and cannot contain '..'.");
      }
    }
    const inst = this.getResidentInstance(params.modelId);
    const release = inst ? this.tryAcquireInlineLease(inst) : null;
    if (!inst || !release) {
      return {
        status: 404,
        body: { error: { message: params.modelId ? `Model "${params.modelId}" is not currently loaded.` : "No local model is currently loaded." } },
      };
    }
    try {
      if (inst.backend !== "llama.cpp") {
        return {
          status: 400,
          body: { error: { message: `Slot KV checkpointing is only supported on llama.cpp GGUF instances (current backend: ${inst.backend}).` } },
        };
      }
      const res = await httpLoopbackRequest({
        port: inst.port,
        method: "POST",
        path: `/slots/${params.slotId}?action=${encodeURIComponent(params.action)}`,
        apiKey: inst.apiKey,
        body: params.filename ? { filename: params.filename.trim() } : {},
        timeoutMs: 30_000,
      });
      // Clean up one-shot fork checkpoints after a restore attempt (whether succeeded or rejected
      // as incompatible) to reclaim disk space immediately; skip 404 where no file existed.
      if (
        params.action === "restore" &&
        res.status !== 404 &&
        params.filename?.trim().startsWith("fork_") &&
        inst.slotSavePath
      ) {
        try {
          unlinkSync(join(inst.slotSavePath, params.filename.trim()));
        } catch {
          /* ignore cleanup race */
        }
      }
      try {
        return { status: res.status, body: JSON.parse(res.body) };
      } catch {
        return { status: res.status, body: { raw: res.body } };
      }
    } finally {
      release();
    }
  }

  async status(opts: { refresh?: boolean } = {}): Promise<LocalRuntimeStatusSnapshot> {
    const startCudaEnv = process.env["CUDA_VISIBLE_DEVICES"];
    let hardwareEpochAfterFetch = this.hardwareCacheEpoch;
    const [rawHardware, models] = await Promise.all([
      this.getHardwareSummary(opts.refresh === true).then((hw) => {
        hardwareEpochAfterFetch = this.hardwareCacheEpoch;
        return hw;
      }),
      this.ensureInitialized(opts.refresh === true),
    ]);
    const hardwareStale =
      this.hardwareCacheEpoch !== hardwareEpochAfterFetch ||
      process.env["CUDA_VISIBLE_DEVICES"] !== startCudaEnv ||
      Boolean(this.hardwareCache && this.hardwareCache.raw !== rawHardware && this.hardwareCache.value !== rawHardware);
    const hardware = hardwareStale
      ? rawHardware
      : this.filterHardwareByCudaVisibleDevices(rawHardware);
    if (!hardwareStale && this.hardwareCache && this.hardwareCache.raw === rawHardware && hardware !== rawHardware) {
      this.hardwareCache = { ...this.hardwareCache, value: hardware };
    }
    return {
      enabled: this.enabled,
      hfCacheDir: resolveHfHubCacheDir(this.config.hfCacheDir),
      hardware,
      llamaBinary: this.llamaBinary ?? {
        available: false,
        path: null,
        source: "none",
        channel: this.config.channel,
        accelerator: process.platform === "darwin" ? "metal" : "cpu",
        libraryPaths: [],
        devices: [],
      },
      pythonRuntime: this.pythonRuntime ?? {
        available: false,
        path: null,
        source: "none",
      },
      config: this.getConfig(),
      models,
      instances: this.listInstances(),
      updatedAt: Date.now(),
      sampledAt: hardware.sampledAt ?? Date.now(),
    };
  }

  async scan(): Promise<LocalRuntimeStatusSnapshot> {
    return this.status({ refresh: true });
  }

  async updateConfig(patch: Partial<LocalRuntimeConfig>): Promise<LocalRuntimeStatusSnapshot> {
    const sanitizedAliases = Array.isArray(patch.aliases)
      ? patch.aliases.filter(
          (a) =>
            Boolean(
              a &&
                typeof a === "object" &&
                typeof a.name === "string" &&
                a.name.trim().length > 0 &&
                typeof a.target === "string" &&
                a.target.trim().length > 0,
            ),
        )
      : undefined;
    const sanitizedOverrides =
      patch.modelOverrides && typeof patch.modelOverrides === "object" && !Array.isArray(patch.modelOverrides)
        ? Object.fromEntries(
            Object.entries(patch.modelOverrides).filter(
              ([k, v]) => typeof k === "string" && k.trim().length > 0 && Boolean(v) && typeof v === "object" && !Array.isArray(v),
            ),
          )
        : undefined;

    const next: LocalRuntimeConfig = {
      ...this.config,
      ...(typeof patch.enabled === "boolean" ? { enabled: patch.enabled } : {}),
      ...(patch.channel === "stable" || patch.channel === "latest" || patch.channel === "custom" ? { channel: patch.channel } : {}),
      ...(patch.llamaServerPath !== undefined ? { llamaServerPath: patch.llamaServerPath ? patch.llamaServerPath.trim() : null } : {}),
      ...(patch.pythonPath !== undefined ? { pythonPath: patch.pythonPath ? patch.pythonPath.trim() : null } : {}),
      ...(patch.hfCacheDir !== undefined ? { hfCacheDir: patch.hfCacheDir ? patch.hfCacheDir.trim() : null } : {}),
      ...(Array.isArray(patch.extraModelDirs)
        ? { extraModelDirs: [...new Set(patch.extraModelDirs.filter((d): d is string => typeof d === "string" && d.trim().length > 0).map((d) => d.trim()))] }
        : {}),
      ...(typeof patch.idleUnloadSeconds === "number" && Number.isFinite(patch.idleUnloadSeconds) && patch.idleUnloadSeconds >= 0
        ? { idleUnloadSeconds: Math.trunc(patch.idleUnloadSeconds) }
        : {}),
      ...(typeof patch.keepKvOnUnload === "boolean" ? { keepKvOnUnload: patch.keepKvOnUnload } : {}),
      ...(patch.cohostPolicy === "auto" || patch.cohostPolicy === "prefer-speed" || patch.cohostPolicy === "always-evict"
        ? { cohostPolicy: patch.cohostPolicy }
        : {}),
      ...(typeof patch.defaultParallelSlots === "number" && Number.isFinite(patch.defaultParallelSlots) && patch.defaultParallelSlots >= 1 && patch.defaultParallelSlots <= 16
        ? { defaultParallelSlots: Math.trunc(patch.defaultParallelSlots) }
        : {}),
      ...(patch.defaultKvCacheType === "f16" || patch.defaultKvCacheType === "q8_0" || patch.defaultKvCacheType === "q4_0"
        ? { defaultKvCacheType: patch.defaultKvCacheType }
        : {}),
      ...(sanitizedAliases ? { aliases: sanitizedAliases } : {}),
      ...(sanitizedOverrides ? { modelOverrides: sanitizedOverrides } : {}),
    };
    this.config = next;
    writeLocalRuntimeConfig(this.dataDir, next);
    if (!next.enabled) {
      await this.unloadAll({ force: false });
    }
    return this.status({ refresh: true });
  }

  async checkUpdates(fetchReleaseJson?: (url: string) => Promise<unknown>): Promise<RuntimeUpdateCheckResult> {
    await this.ensureInitialized(false);
    const binary: ResolvedLlamaBinary = this.llamaBinary ?? {
      available: false,
      path: null,
      source: "none",
      channel: this.config.channel,
      accelerator: process.platform === "darwin" ? "metal" : "cpu",
      libraryPaths: [],
      devices: [],
    };
    return checkLlamaRuntimeUpdates({
      binary,
      channel: this.config.channel,
      fetchReleaseJson,
    });
  }

  async installUpdate(opts?: {
    channel?: "stable" | "latest";
    fetchReleaseJson?: (url: string) => Promise<unknown>;
    downloadFile?: (url: string, destPath: string) => Promise<string>;
  }): Promise<{ install: RuntimeInstallResult; status: LocalRuntimeStatusSnapshot }> {
    const channel = opts?.channel ?? (this.config.channel === "latest" ? "latest" : "stable");
    await this.ensureInitialized(false);
    const binary: ResolvedLlamaBinary = this.llamaBinary ?? {
      available: false,
      path: null,
      source: "none",
      channel,
      accelerator: process.platform === "darwin" ? "metal" : "cpu",
      libraryPaths: [],
      devices: [],
    };
    const update = await checkLlamaRuntimeUpdates({
      binary,
      channel,
      fetchReleaseJson: opts?.fetchReleaseJson,
    });
    if (!update.ok) {
      throw new Error(update.error ?? "Failed to query llama.cpp release metadata.");
    }
    const install = await installLlamaRuntimeChannel({
      dataDir: this.dataDir,
      channel,
      update,
      downloadFile: opts?.downloadFile,
      exec: this.runtimeExec,
    });
    // Switch config to the newly installed managed channel (clearing any stale custom binary override if switching channels).
    this.config = {
      ...this.config,
      channel,
      ...(opts?.channel ? { llamaServerPath: null } : {}),
    };
    writeLocalRuntimeConfig(this.dataDir, this.config);
    const status = await this.status({ refresh: true });
    return { install, status };
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    await this.unloadAll({ force: true });
  }
}
