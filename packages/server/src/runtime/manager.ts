import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join } from "node:path";
import {
  collectLocalHardware,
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
const VRAM_SAFETY_MARGIN_MIB = 1536;
const MIN_SINGLE_GPU_MOE_FREE_MIB = 16_384;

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
}): GpuPlacementPlan {
  const estimatedVramMiB = estimateModelVramMiB(params.model);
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
    const fitsWithoutEviction =
      conflicting.length === 0 ||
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
    return {
      gpuIds: targetIds,
      evictIds: conflicting.map((c) => c.instanceId),
      fitMode: "on",
      estimatedVramMiB,
    };
  }

  // 2. Transformers single-GPU models (e.g. cellgemma-e4b): place on the single best GPU.
  if (params.model.backend === "transformers") {
    const ranked = [...gpus].sort((a, b) => {
      const aOccupied = instancesOnGpu(a.index).length;
      const bOccupied = instancesOnGpu(b.index).length;
      if (aOccupied !== bOccupied) return aOccupied - bOccupied;
      return freeOf(b.index) - freeOf(a.index);
    });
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
    // Prefer evicting an idle single-GPU instance on a GPU with sufficient total VRAM.
    const candidates = [...gpus]
      .filter((g) => g.memoryTotalMiB >= estimatedVramMiB + 512)
      .sort((a, b) => {
        const aBusy = instancesOnGpu(a.index).some((i) => isInUse(i)) ? 1 : 0;
        const bBusy = instancesOnGpu(b.index).some((i) => isInUse(i)) ? 1 : 0;
        if (aBusy !== bBusy) return aBusy - bBusy;
        const aLast = Math.max(0, ...instancesOnGpu(a.index).map((i) => i.lastUsedAt));
        const bLast = Math.max(0, ...instancesOnGpu(b.index).map((i) => i.lastUsedAt));
        return aLast - bLast;
      });
    const chosen = candidates[0] ?? ranked[0]!;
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
    return {
      gpuIds: [chosen.index],
      evictIds: blocking.map((b) => b.instanceId),
      fitMode: "on",
      estimatedVramMiB,
    };
  }

  // 3. llama.cpp GGUF models.
  const allGpuIndices = gpus.map((g) => g.index).sort((a, b) => a - b);

  // 3a. If the model comfortably fits on a single free GPU without eviction, place it there so other GPUs remain free!
  const freeSingleGpus = [...gpus]
    .filter((g) => freeOf(g.index) >= estimatedVramMiB + VRAM_SAFETY_MARGIN_MIB)
    .sort((a, b) => {
      const aOcc = instancesOnGpu(a.index).length;
      const bOcc = instancesOnGpu(b.index).length;
      if (aOcc !== bOcc) return aOcc - bOcc;
      return freeOf(b.index) - freeOf(a.index);
    });
  if (freeSingleGpus.length > 0 && params.cohostPolicy !== "always-evict") {
    return {
      gpuIds: [freeSingleGpus[0]!.index],
      evictIds: [],
      fitMode: "on",
      estimatedVramMiB,
    };
  }

  // 3b. If another model is already resident on a subset of GPUs and co-hosting is "auto",
  // allow an MoE GGUF model to co-host on a completely free GPU via `--fit on` rather than evicting!
  if (params.resident.length > 0 && params.cohostPolicy === "auto" && params.model.isMoe) {
    const unoccupied = gpus
      .filter((g) => instancesOnGpu(g.index).length === 0 && freeOf(g.index) >= MIN_SINGLE_GPU_MOE_FREE_MIB)
      .sort((a, b) => freeOf(b.index) - freeOf(a.index));
    if (unoccupied.length > 0) {
      return {
        gpuIds: [unoccupied[0]!.index],
        evictIds: [],
        fitMode: "on",
        estimatedVramMiB,
      };
    }
  }

  // 3c. If no other model is resident, span all available GPUs for maximum full-VRAM speed.
  if (params.resident.length === 0) {
    return {
      gpuIds: allGpuIndices,
      evictIds: [],
      fitMode: "on",
      estimatedVramMiB,
    };
  }

  // 3d. Otherwise check if spanning currently unoccupied GPUs gives enough VRAM without eviction.
  const unoccupiedGpus = gpus.filter((g) => instancesOnGpu(g.index).length === 0);
  const unoccupiedFree = unoccupiedGpus.reduce((sum, g) => sum + freeOf(g.index), 0);
  if (unoccupiedGpus.length > 0 && unoccupiedFree >= estimatedVramMiB + VRAM_SAFETY_MARGIN_MIB) {
    return {
      gpuIds: unoccupiedGpus.map((g) => g.index).sort((a, b) => a - b),
      evictIds: [],
      fitMode: "on",
      estimatedVramMiB,
    };
  }

  if (params.keepExisting) {
    return {
      gpuIds: allGpuIndices,
      evictIds: [],
      fitMode: "on",
      estimatedVramMiB,
      conflictReason: "Not enough free VRAM to co-host without unloading an existing model.",
    };
  }

  // 3e. Evict only LRU idle instances until enough VRAM is freed (never kill active streams or starting loads).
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

  const maxPhysicalVram = availableGpuIndices.reduce((sum, id) => sum + (gpuByIndex.get(id)?.memoryTotalMiB ?? 0), 0);
  const evictIds: string[] = [];
  let projectedFree = availableGpuIndices.reduce((sum, id) => sum + freeOf(id), 0);
  for (const inst of idleByLru) {
    if (!inst.gpuIds.some((id) => availableGpuIndices.includes(id))) continue;
    evictIds.push(inst.instanceId);
    const reclaimable = Math.min(inst.estimatedVramMiB, maxPhysicalVram);
    projectedFree = Math.min(maxPhysicalVram, projectedFree + reclaimable);
    if (projectedFree >= estimatedVramMiB + VRAM_SAFETY_MARGIN_MIB) break;
  }

  return {
    gpuIds: availableGpuIndices,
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

  private readonly instances = new Map<string, ResidentInstanceInternal>();
  private readonly inflightLoads = new Map<string, Promise<ResidentInstanceInternal>>();
  private readonly pendingLeases = new Map<
    string,
    {
      instanceKey: string;
      canonicalId: string;
      minContextLength: number;
      allowLargerContextReuse: boolean;
      count: number;
    }
  >();
  private placementChain: Promise<void> = Promise.resolve();
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  private addPendingLease(params: {
    instanceKey: string;
    canonicalId: string;
    minContextLength: number;
    allowLargerContextReuse: boolean;
  }): () => void {
    const mapKey = `${params.instanceKey}|${params.allowLargerContextReuse ? "reuse" : "exact"}`;
    const cur = this.pendingLeases.get(mapKey);
    if (cur) {
      cur.count += 1;
    } else {
      this.pendingLeases.set(mapKey, { ...params, count: 1 });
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
    inst: Pick<ResidentInstanceInternal, "instanceId" | "canonicalId" | "contextLength">,
  ): number {
    let total = 0;
    for (const entry of this.pendingLeases.values()) {
      if (entry.count <= 0) continue;
      if (
        entry.instanceKey === inst.instanceId ||
        (entry.allowLargerContextReuse &&
          entry.canonicalId === inst.canonicalId &&
          inst.contextLength >= entry.minContextLength)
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
    const mapped = gpuIds.map((id) => byNum.get(id)).filter((d): d is string => Boolean(d));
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
    });

    this.instances.set(inst.instanceId, inst);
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
      return;
    }
    inst.status = "stopping";
    this.instances.delete(inst.instanceId);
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
      const existing =
        this.instances.get(instanceKey) ??
        (!opts.gpuIds && !opts.contextLength
          ? this.getResidentInstance(modelId, { minContextLength: contextLength })
          : null);
      if (existing && existing.status === "ready" && this.instances.get(existing.instanceId) === existing) {
        existing.lastUsedAt = Date.now();
        if (acquireLease) {
          const releaseLease = this.acquireLeaseForInstance(existing);
          return this.wrapInstanceHandle(existing, releaseLease);
        }
        return this.wrapInstanceHandle(existing);
      }

      const releasePending = acquireLease
        ? this.addPendingLease({
            instanceKey,
            canonicalId: model.canonicalId,
            minContextLength: contextLength,
            allowLargerContextReuse: !opts.gpuIds && !opts.contextLength,
          })
        : null;
      try {
        // Deduplicate concurrent cold loads for the exact same instance key.
        let loadTask = this.inflightLoads.get(instanceKey);
        if (!loadTask) {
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
                  const already =
                    this.instances.get(instanceKey) ??
                    (!opts.gpuIds && !opts.contextLength
                      ? this.getResidentInstance(modelId, { minContextLength: contextLength })
                      : null);
                  if (already && already.status === "ready" && this.instances.get(already.instanceId) === already) {
                    return { kind: "ready" as const, inst: already };
                  }

                  const hardware = await collectLocalHardware(this.exec);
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
    const [hardware, models] = await Promise.all([
      collectLocalHardware(this.exec),
      this.ensureInitialized(opts.refresh === true),
    ]);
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
