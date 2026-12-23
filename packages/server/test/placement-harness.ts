import { performance } from "node:perf_hooks";
import {
  compileTeamBlueprint,
  inferAgentCapabilityProfile,
  makeModelRefKey,
  normalizeOrchestratorConfig,
  runOrchestratorEngine,
  type CompiledExecutorSpec,
  type ExecutorRunRequest,
  type ExecutorRunResult,
  type OrchestratorAgentSelection,
  type OrchestratorCatalogEntry,
  type OrchestratorConfig,
  type OrchestratorControlRequest,
  type OrchestratorControlResponse,
  type OrchestratorHardwareInfo,
  type OrchestratorRunView,
  type OrchestratorTeamBlueprint,
} from "@ancilla/daemon";
import type { FleetGpuInfo } from "../src/companion/fleet.js";
import type { DiscoveredLocalModel } from "../src/runtime/catalog.js";
import { planGpuPlacement, type ResidentInstanceSnapshot } from "../src/runtime/manager.js";

export type PlacementDesignId =
  | "design-a-static-greedy"
  | "design-b-lease-scored"
  | "design-c-unreserved-pull";

export interface ExecutorPlacementHint {
  canonicalModelId: string | null;
  requiresVisionInputs: boolean;
  estimatedVramMiB: number | null;
  preferredAccountId: string | null;
  allowCrossHostOverflow?: boolean;
}

export interface PlacementLeaseRequest {
  runId: string;
  dispatchId: string;
  epoch: number;
  hint: ExecutorPlacementHint;
  candidates: OrchestratorAgentSelection[];
  timeoutMs: number;
}

export interface PlacementLeaseGrant {
  leaseId: string;
  selected: OrchestratorAgentSelection;
  hostId: string;
  gpuIds: number[];
  placementReason?: string;
  decisionOverheadMs?: number;
  release: (outcome: "ok" | "busy" | "host-down" | "cancelled") => Promise<void>;
}

export interface PlacementDesignMetrics {
  designId: PlacementDesignId;
  validCompletion: boolean;
  atmsEpochConsistent: boolean;
  completedDispatches: number;
  failedDispatches: number;
  spurious409Count: number;
  makespanMs: number;
  throughputDispatchesPerSec: number;
  effectiveParallelSlotUtilization: number;
  thermalAvoidanceRate: number;
  hostLossRerouteLatencyMs: number | null;
  placementDecisionOverheadMs: number;
  placementDecisionCount: number;
  paidLeadCallCount: number;
  paidLeadTokens: number;
}

export interface PlacementTraceEvent {
  atMs: number;
  designId: PlacementDesignId;
  actor: string;
  event: string;
  hostId?: string;
  gpuIds?: number[];
  detail?: string;
}

export interface PlacementHarnessOptions {
  /** Which Calderon GPU experiences the Wave 2 84C thermal spike (default: 0). */
  hotGpuIndex?: 0 | 1;
  /** Override R15A22E08 simulated network RTT in ms (default: 268). */
  peerRttMs?: number;
  /** Override Wave 2 R15A22E08 hidden-busy window in ms (default: 60). */
  hiddenBusyDurationMs?: number;
  /** Override Wave 2 R15A22E08 disconnect delay from Wave 2 start in ms (default: 120). */
  hostDisconnectDelayMs?: number;
  /**
   * Override Design C's socket retry/backoff delay (ms) after peer ECONNRESET before falling back
   * to Calderon (default: 140ms = 2 unreserved 70ms poll/retry intervals).
   */
  designCHostLossRetryDelayMs?: number;
  /**
   * Override Design B's circuit-breaker requeue tick delay (ms) after peer ECONNRESET
   * (default: 1ms scheduling tick).
   */
  designBHostLossRequeueTickMs?: number;
}

export interface PlacementComparisonReport {
  generatedAt: string;
  clusterFixture: {
    hosts: Array<{
      hostId: string;
      accountId: string;
      gpus: Array<{ index: number; name: string; memoryTotalMiB: number }>;
      rttMs: number;
    }>;
    models: Array<{
      modelId: string;
      canonicalId: string;
      estimatedVramMiB: number;
      parallelSlots: number;
      hosts: string[];
    }>;
  };
  workloadSummary: {
    orchestratorDispatches: number;
    concurrentAssistantTurns: number;
    faultConditions: string[];
  };
  designs: Record<PlacementDesignId, PlacementDesignMetrics>;
  traces: Record<PlacementDesignId, PlacementTraceEvent[]>;
}

/**
 * Deterministic discrete-event virtual clock driving `runOrchestratorEngine` (`now: () => clock.nowMs`)
 * without real-time wall-clock jitter.
 */
export class VirtualEventClock {
  nowMs = 0;
  private seq = 0;
  private queue: Array<{ atMs: number; seq: number; fn: () => void }> = [];

  scheduleAt(atMs: number, fn: () => void): void {
    const target = Math.max(this.nowMs, atMs);
    this.queue.push({ atMs: target, seq: this.seq++, fn });
    this.queue.sort((a, b) => (a.atMs !== b.atMs ? a.atMs - b.atMs : a.seq - b.seq));
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new Error("Aborted"));
    }
    if (ms <= 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(new Error("Aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.scheduleAt(this.nowMs + ms, () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        resolve();
      });
    });
  }

  async runUntil<T>(promise: Promise<T>): Promise<T> {
    let settled = false;
    let resolvedValue!: T;
    let rejectedErr: unknown;
    let didReject = false;

    promise.then(
      (v) => {
        settled = true;
        resolvedValue = v;
      },
      (err) => {
        settled = true;
        didReject = true;
        rejectedErr = err;
      },
    );

    while (!settled) {
      await new Promise<void>((r) => setImmediate(r));
      if (settled) break;
      if (this.queue.length === 0) {
        await new Promise<void>((r) => setImmediate(r));
        if (settled) break;
        if (this.queue.length === 0) {
          throw new Error(`VirtualEventClock stalled at t=${this.nowMs}ms with unsettled promise.`);
        }
      }
      const next = this.queue.shift()!;
      this.nowMs = next.atMs;
      next.fn();
    }

    if (didReject) throw rejectedErr;
    return resolvedValue;
  }
}

interface SimHostGpuState {
  index: number;
  name: string;
  baseUsedMiB: number;
  memoryTotalMiB: number;
  temperatureC: number;
  utilizationPct: number;
}

interface SimResidentInstance {
  instanceId: string;
  modelId: string;
  canonicalId: string;
  backend: "llama.cpp" | "transformers";
  isMoe: boolean;
  gpuIds: number[];
  estimatedVramMiB: number;
  parallelSlots: number;
  activeRequests: number;
  lastUsedAt: number;
  status: "ready";
}

interface SimHostState {
  hostId: string;
  accountId: string;
  online: boolean;
  rttMs: number;
  telemetryAgeMs: number;
  hiddenBusyUntilMs: number;
  gpus: SimHostGpuState[];
  resident: SimResidentInstance[];
}

interface ActiveLeaseEntry {
  leaseId: string;
  instanceId: string;
  hostId: string;
  gpuIds: number[];
  canonicalId: string;
  estimatedVramMiB: number;
  startedAtMs: number;
}

interface SimModelSpec {
  modelId: string;
  canonicalId: string;
  backend: "llama.cpp" | "transformers";
  isMoe: boolean;
  sizeBytes: number;
  contextLength: number;
  hasVision: boolean;
  estimatedVramMiB: number;
  parallelSlots: number;
}

const SIM_MODELS: Readonly<Record<string, SimModelSpec>> = {
  "qwen4-uncensored": {
    modelId: "qwen4-uncensored",
    canonicalId: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF",
    backend: "llama.cpp",
    isMoe: true,
    sizeBytes: 34_800 * 1024 * 1024,
    contextLength: 65_536,
    hasVision: true,
    estimatedVramMiB: 36_792,
    parallelSlots: 2,
  },
  medgemma: {
    modelId: "medgemma",
    canonicalId: "unsloth/medgemma-2-26B-A4B-it-GGUF",
    backend: "llama.cpp",
    isMoe: true,
    sizeBytes: 24_200 * 1024 * 1024,
    contextLength: 131_072,
    hasVision: true,
    estimatedVramMiB: 26_358,
    parallelSlots: 2,
  },
  cellgemma: {
    modelId: "cellgemma",
    canonicalId: "google/cellgemma-e4b",
    backend: "transformers",
    isMoe: false,
    sizeBytes: 12_200 * 1024 * 1024,
    contextLength: 16_384,
    hasVision: false,
    estimatedVramMiB: 14_056,
    parallelSlots: 1,
  },
  "qwen4-9b": {
    modelId: "qwen4-9b",
    canonicalId: "unsloth/qwen4-9b-gguf",
    backend: "llama.cpp",
    isMoe: false,
    sizeBytes: 3_600 * 1024 * 1024,
    contextLength: 65_536,
    hasVision: false,
    estimatedVramMiB: 8_284,
    parallelSlots: 2,
  },
};

function toDiscoveredModel(spec: SimModelSpec): Pick<
  DiscoveredLocalModel,
  "sizeBytes" | "backend" | "isMoe" | "contextLength" | "hasVision" | "hasMtp" | "loadSettings"
> {
  return {
    sizeBytes: spec.sizeBytes,
    backend: spec.backend,
    isMoe: spec.isMoe,
    contextLength: spec.contextLength,
    hasVision: spec.hasVision,
    hasMtp: false,
    loadSettings: {
      contextLength: spec.contextLength,
      parallelSlots: spec.parallelSlots,
      kvCacheType: "q8_0",
      useMtp: false,
    },
  };
}

/**
 * Simulates multi-GPU + multi-host placement using the real `planGpuPlacement` planner
 * and deterministic fault injection across Designs A, B, and C.
 */
export class SimulatedClusterRuntime {
  readonly hosts: Map<string, SimHostState> = new Map();
  readonly traces: PlacementTraceEvent[] = [];
  private readonly activeLeases = new Map<string, ActiveLeaseEntry>();
  private readonly leaseWaiters: Array<() => void> = [];
  private leaseSeq = 0;

  spurious409Count = 0;
  placementDecisionOverheadMs = 0;
  placementDecisionCount = 0;
  thermalEligibleCount = 0;
  thermalAvoidedCount = 0;
  hostLossRerouteLatencyMs: number | null = null;
  completedWorkloads = 0;
  failedWorkloads = 0;
  totalActiveSlotMs = 0;
  assistantDone = false;

  private readonly peerRttMs: number;
  private readonly designCHostLossRetryDelayMs: number;
  private readonly designBHostLossRequeueTickMs: number;

  constructor(
    readonly designId: PlacementDesignId,
    readonly clock: VirtualEventClock,
    options: PlacementHarnessOptions = {},
  ) {
    this.peerRttMs = options.peerRttMs ?? 268;
    this.designCHostLossRetryDelayMs = options.designCHostLossRetryDelayMs ?? 140;
    this.designBHostLossRequeueTickMs = options.designBHostLossRequeueTickMs ?? 1;
    this.hosts.set("calderon", {
      hostId: "calderon",
      accountId: "api-mesh-local",
      online: true,
      rttMs: 0,
      telemetryAgeMs: 0,
      hiddenBusyUntilMs: 0,
      gpus: [
        { index: 0, name: "NVIDIA GeForce RTX 4090", baseUsedMiB: 18, memoryTotalMiB: 24_564, temperatureC: 51, utilizationPct: 2 },
        { index: 1, name: "NVIDIA GeForce RTX 4090", baseUsedMiB: 44, memoryTotalMiB: 24_564, temperatureC: 51, utilizationPct: 4 },
      ],
      resident: [],
    });
    this.hosts.set("r15a22e08", {
      hostId: "r15a22e08",
      accountId: "api-mesh-r15a22e08",
      online: true,
      rttMs: this.peerRttMs,
      telemetryAgeMs: 0,
      hiddenBusyUntilMs: 0,
      gpus: [
        { index: 0, name: "NVIDIA GeForce RTX 5070", baseUsedMiB: 256, memoryTotalMiB: 12_288, temperatureC: 48, utilizationPct: 3 },
      ],
      resident: [],
    });
  }

  private recordTrace(actor: string, event: string, hostId?: string, gpuIds?: number[], detail?: string): void {
    this.traces.push({
      atMs: this.clock.nowMs,
      designId: this.designId,
      actor,
      event,
      ...(hostId ? { hostId } : {}),
      ...(gpuIds ? { gpuIds: [...gpuIds] } : {}),
      ...(detail ? { detail } : {}),
    });
  }

  injectThermalSpike(hostId: string, gpuIndex: number, temperatureC: number): void {
    const h = this.hosts.get(hostId);
    const g = h?.gpus.find((x) => x.index === gpuIndex);
    if (g) {
      g.temperatureC = temperatureC;
      this.recordTrace("fault", "thermal_spike", hostId, [gpuIndex], `${temperatureC}C`);
    }
  }

  injectStaleTelemetry(hostId: string, telemetryAgeMs: number, hiddenBusyUntilMs: number): void {
    const h = this.hosts.get(hostId);
    if (h) {
      h.telemetryAgeMs = telemetryAgeMs;
      h.hiddenBusyUntilMs = hiddenBusyUntilMs;
      this.recordTrace("fault", "stale_telemetry", hostId, [0], `age=${telemetryAgeMs}ms hiddenBusyUntil=${hiddenBusyUntilMs}ms`);
    }
  }

  injectHostDisconnect(hostId: string): void {
    const h = this.hosts.get(hostId);
    if (h) {
      h.online = false;
      this.recordTrace("fault", "host_disconnect", hostId, undefined, "ECONNRESET");
    }
  }

  private currentFleetGpus(host: SimHostState, filterHotAboveC?: number): FleetGpuInfo[] {
    return host.gpus
      .filter((g) => (filterHotAboveC === undefined ? true : g.temperatureC <= filterHotAboveC))
      .map((g) => {
        const residentUsed = host.resident
          .filter((r) => r.gpuIds.includes(g.index))
          .reduce((sum, r) => sum + Math.ceil(r.estimatedVramMiB / Math.max(1, r.gpuIds.length)), 0);
        return {
          index: g.index,
          name: g.name,
          memoryUsedMiB: Math.min(g.memoryTotalMiB, g.baseUsedMiB + residentUsed),
          memoryTotalMiB: g.memoryTotalMiB,
          utilizationPct: g.utilizationPct,
          temperatureC: g.temperatureC,
        };
      });
  }

  private effectiveResidentSnapshots(
    host: SimHostState,
    respectLeases: boolean,
  ): ResidentInstanceSnapshot[] {
    const activeLeaseCountByInstance = new Map<string, number>();
    const materializedInstanceIds = new Set(host.resident.map((r) => r.instanceId));
    const pendingLeases: ActiveLeaseEntry[] = [];

    if (respectLeases) {
      for (const l of this.activeLeases.values()) {
        if (l.hostId !== host.hostId) continue;
        if (materializedInstanceIds.has(l.instanceId)) {
          activeLeaseCountByInstance.set(
            l.instanceId,
            (activeLeaseCountByInstance.get(l.instanceId) ?? 0) + 1,
          );
        } else {
          pendingLeases.push(l);
        }
      }
    }

    const snapshots: ResidentInstanceSnapshot[] = host.resident.map((r) => ({
      instanceId: r.instanceId,
      modelId: r.modelId,
      canonicalId: r.canonicalId,
      aliases: [],
      backend: r.backend,
      port: 0,
      pid: null,
      gpuIds: [...r.gpuIds],
      contextLength: 65_536,
      parallelSlots: r.parallelSlots,
      estimatedVramMiB: r.estimatedVramMiB,
      status: r.status,
      startedAt: 0,
      lastUsedAt: r.lastUsedAt,
      activeRequests: respectLeases
        ? Math.max(r.activeRequests, activeLeaseCountByInstance.get(r.instanceId) ?? 0)
        : r.activeRequests,
      logTail: [],
    }));

    for (const pending of pendingLeases) {
      snapshots.push({
        instanceId: pending.instanceId,
        modelId: pending.canonicalId,
        canonicalId: pending.canonicalId,
        aliases: [],
        backend: "llama.cpp",
        port: 0,
        pid: null,
        gpuIds: [...pending.gpuIds],
        contextLength: 65_536,
        parallelSlots: 1,
        estimatedVramMiB: pending.estimatedVramMiB,
        status: "starting",
        startedAt: pending.startedAtMs,
        lastUsedAt: pending.startedAtMs,
        activeRequests: 1,
        logTail: [],
      });
    }

    return snapshots;
  }

  private notifyWaiters(): void {
    const waiters = this.leaseWaiters.splice(0, this.leaseWaiters.length);
    for (const w of waiters) w();
  }

  private waitForLeaseChange(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.leaseWaiters.push(resolve);
    });
  }

  private hostForAccount(accountId: string | null): SimHostState | null {
    for (const h of this.hosts.values()) {
      if (h.accountId === accountId) return h;
    }
    return null;
  }

  private tryAllocateOnHost(
    host: SimHostState,
    spec: SimModelSpec,
    opts: { avoidHotAboveC?: number; respectLeases?: boolean },
  ): { ok: true; gpuIds: number[]; resident: SimResidentInstance } | { ok: false; reason: string; status: 409 | 503 } {
    if (!host.online) {
      return { ok: false, reason: `Host ${host.hostId} unreachable (ECONNRESET)`, status: 503 };
    }
    if (this.clock.nowMs < host.hiddenBusyUntilMs) {
      return { ok: false, reason: `Host ${host.hostId} busy with hidden workload`, status: 409 };
    }

    const respectLeases = Boolean(opts.respectLeases);
    const snapshots = this.effectiveResidentSnapshots(host, respectLeases);
    const allGpus = this.currentFleetGpus(host);
    const coolGpus =
      opts.avoidHotAboveC !== undefined ? this.currentFleetGpus(host, opts.avoidHotAboveC) : allGpus;

    // Check already-resident slot availability; only avoid reusing an over-temperature GPU
    // when a cool GPU subset can actually accommodate the model without evicting active work.
    const existing = host.resident.find((r) => r.canonicalId === spec.canonicalId);
    const existingHasHotGpu =
      opts.avoidHotAboveC !== undefined &&
      existing !== undefined &&
      existing.gpuIds.some((gid) => (host.gpus.find((g) => g.index === gid)?.temperatureC ?? 0) > opts.avoidHotAboveC!);
    let existingOnHotGpu = false;
    if (existingHasHotGpu && coolGpus.length > 0) {
      const coolRelocatePlan = planGpuPlacement({
        model: toDiscoveredModel(spec),
        gpus: coolGpus,
        resident: snapshots,
        cohostPolicy: "auto",
        keepExisting: false,
      });
      existingOnHotGpu = !coolRelocatePlan.conflictReason && coolRelocatePlan.gpuIds.length > 0;
    }

    if (existing && !existingOnHotGpu) {
      const effectiveSlots =
        this.designId === "design-a-static-greedy" && spec.hasVision ? 1 : existing.parallelSlots;
      const effectiveActive = snapshots.find((s) => s.instanceId === existing.instanceId)?.activeRequests ?? existing.activeRequests;
      if (effectiveActive < effectiveSlots) {
        existing.activeRequests += 1;
        existing.lastUsedAt = this.clock.nowMs;
        return { ok: true, gpuIds: [...existing.gpuIds], resident: existing };
      }
      if (respectLeases) {
        return { ok: false, reason: `Model ${spec.modelId} slots saturated on ${host.hostId}`, status: 409 };
      }
    }

    // Evaluate real planGpuPlacement with per-GPU & per-instance lease-aware snapshots!
    // When a cool GPU on the host has enough total VRAM for a single-GPU model, restrict
    // placement to cool GPUs (avoiding >80C thermal spikes rather than spilling onto hot GPUs).
    // For multi-GPU / MoE models that cannot fit on a single GPU, prefer cool GPUs first and
    // fall back to all GPUs when cool GPUs are occupied by active workloads.
    const modelSpec = toDiscoveredModel(spec);
    const fitsSingleGpuOnCoolHost = coolGpus.some((g) => g.memoryTotalMiB >= spec.estimatedVramMiB + 1536);
    const restrictToCoolGpus = opts.avoidHotAboveC !== undefined && fitsSingleGpuOnCoolHost && coolGpus.length > 0;
    const initialGpus = opts.avoidHotAboveC !== undefined && coolGpus.length > 0 ? coolGpus : allGpus;
    const planGpus =
      this.designId === "design-a-static-greedy"
        ? initialGpus.map((g) => ({ ...g, temperatureC: 50, utilizationPct: 0 }))
        : initialGpus;
    let plan = planGpuPlacement({
      model: modelSpec,
      gpus: planGpus,
      resident: snapshots,
      cohostPolicy: "auto",
      keepExisting: false,
    });
    if (
      this.designId === "design-a-static-greedy" &&
      snapshots.length === 0 &&
      modelSpec.backend === "llama.cpp" &&
      modelSpec.isMoe &&
      !planGpus.some((g) => g.memoryTotalMiB >= spec.estimatedVramMiB + 1536)
    ) {
      plan = {
        gpuIds: planGpus.map((g) => g.index).sort((a, b) => a - b),
        evictIds: [],
        fitMode: "on",
        estimatedVramMiB: plan.estimatedVramMiB,
      };
    }

    if (!restrictToCoolGpus && initialGpus !== allGpus && (plan.conflictReason || plan.gpuIds.length === 0)) {
      plan = planGpuPlacement({
        model: modelSpec,
        gpus: this.designId === "design-a-static-greedy"
          ? allGpus.map((g) => ({ ...g, temperatureC: 50, utilizationPct: 0 }))
          : allGpus,
        resident: snapshots,
        cohostPolicy: "auto",
        keepExisting: false,
      });
    }

    if (plan.conflictReason || plan.gpuIds.length === 0) {
      return { ok: false, reason: plan.conflictReason ?? "Insufficient VRAM", status: 409 };
    }

    // Evict idle instances if real planGpuPlacement requested evictIds (never evict active or leased instances)
    if (plan.evictIds.length > 0) {
      for (const eid of plan.evictIds) {
        const snap = snapshots.find((s) => s.instanceId === eid);
        const target = host.resident.find((r) => r.instanceId === eid);
        if ((snap && (snap.activeRequests > 0 || snap.status === "starting")) || (target && target.activeRequests > 0)) {
          return { ok: false, reason: `Cannot evict busy/leased instance ${eid}`, status: 409 };
        }
      }
      host.resident = host.resident.filter((r) => !plan.evictIds.includes(r.instanceId));
    }

    const inst: SimResidentInstance = {
      instanceId: `${host.hostId}:${spec.modelId}:${this.leaseSeq + 1}`,
      modelId: spec.modelId,
      canonicalId: spec.canonicalId,
      backend: spec.backend,
      isMoe: spec.isMoe,
      gpuIds: [...plan.gpuIds],
      estimatedVramMiB: spec.estimatedVramMiB,
      parallelSlots: spec.parallelSlots,
      activeRequests: 1,
      lastUsedAt: this.clock.nowMs,
      status: "ready",
    };
    host.resident.push(inst);
    return { ok: true, gpuIds: [...inst.gpuIds], resident: inst };
  }

  private releaseResident(host: SimHostState, resident: SimResidentInstance): void {
    resident.activeRequests = Math.max(0, resident.activeRequests - 1);
    resident.lastUsedAt = this.clock.nowMs;
    this.notifyWaiters();
  }

  private recordThermalMetric(host: SimHostState, spec: SimModelSpec, placedGpuIds: number[]): void {
    const fitsSingleGpu = host.gpus.some((g) => g.memoryTotalMiB >= spec.estimatedVramMiB + 1536);
    if (!fitsSingleGpu) return;
    const hasHotGpu = host.gpus.some((g) => g.temperatureC > 80);
    const hasCoolGpu = host.gpus.some((g) => g.temperatureC <= 80);
    if (!hasHotGpu || !hasCoolGpu) return;

    this.thermalEligibleCount += 1;
    const landedOnHot = placedGpuIds.some((gid) => (host.gpus.find((g) => g.index === gid)?.temperatureC ?? 0) > 80);
    if (!landedOnHot) {
      this.thermalAvoidedCount += 1;
    }
  }

  private scoreHostCandidate(host: SimHostState, spec: SimModelSpec): number {
    if (!host.online) return -Infinity;
    const residentMatch = host.resident.some((r) => r.canonicalId === spec.canonicalId) ? 250 : 0;
    const freeVram = host.gpus.reduce((sum, g) => {
      const used = host.resident
        .filter((r) => r.gpuIds.includes(g.index))
        .reduce((s, r) => s + Math.ceil(r.estimatedVramMiB / Math.max(1, r.gpuIds.length)), 0);
      return sum + Math.max(0, g.memoryTotalMiB - g.baseUsedMiB - used);
    }, 0);
    const headroomScore = Math.min(200, freeVram / 200);
    const maxTemp = Math.max(...host.gpus.map((g) => g.temperatureC));
    const thermalPenalty = maxTemp > 80 ? 180 : Math.max(0, maxTemp - 55) * 2;
    const stalenessPenalty = host.telemetryAgeMs > 30_000 ? 150 : 0;
    const rttPenalty = host.rttMs * 0.25;
    return residentMatch + headroomScore - thermalPenalty - stalenessPenalty - rttPenalty;
  }

  /**
   * Acquires a placement lease according to the active design (`design-a-static-greedy`,
   * `design-b-lease-scored`, or `design-c-unreserved-pull`), recording real CPU decision overhead.
   */
  async requestPlacementLease(req: PlacementLeaseRequest): Promise<{
    grant: PlacementLeaseGrant;
    host: SimHostState;
    resident: SimResidentInstance;
    spec: SimModelSpec;
  }> {
    const modelId = req.candidates[0]?.modelId ?? req.hint.canonicalModelId ?? "qwen4-9b";
    const spec = SIM_MODELS[modelId] ?? SIM_MODELS["qwen4-9b"]!;

    // DESIGN A: Static greedy pinning, no thermal gating, blind 300s stale cache, no 409 retry on assistant/direct.
    if (this.designId === "design-a-static-greedy") {
      const t0 = performance.now();
      const targetHost = this.hostForAccount(req.hint.preferredAccountId) ?? this.hosts.get("calderon")!;
      this.placementDecisionOverheadMs += performance.now() - t0;
      this.placementDecisionCount += 1;

      if (!targetHost.online) {
        throw new Error(`Pinned host ${targetHost.hostId} offline (ECONNRESET).`);
      }

      // Static greedy hits immediate 409 when busy or stale-hidden busy
      const attempt = this.tryAllocateOnHost(targetHost, spec, { respectLeases: false });
      if (!attempt.ok) {
        if (attempt.status === 409) {
          this.spurious409Count += 1;
          this.recordTrace(req.dispatchId, "http_409_collision", targetHost.hostId, undefined, attempt.reason);
        }
        throw new Error(`Endpoint returned HTTP ${attempt.status}: ${attempt.reason}`);
      }

      this.recordThermalMetric(targetHost, spec, attempt.gpuIds);
      this.recordTrace(req.dispatchId, "placed_static", targetHost.hostId, attempt.gpuIds);
      const leaseId = `lease-a-${++this.leaseSeq}`;
      return {
        host: targetHost,
        resident: attempt.resident,
        spec,
        grant: {
          leaseId,
          selected: req.candidates[0]!,
          hostId: targetHost.hostId,
          gpuIds: attempt.gpuIds,
          placementReason: "static-account-pin",
          release: async () => {
            this.releaseResident(targetHost, attempt.resident);
          },
        },
      };
    }

    // DESIGN C: 2-slot & canonical equivalence enabled, but NO short-TTL PlacementLease locks or freshness gating.
    if (this.designId === "design-c-unreserved-pull") {
      while (true) {
        const t0 = performance.now();
        const preferred = this.hostForAccount(req.hint.preferredAccountId);
        const candidates = [...this.hosts.values()].filter((h) => {
          if (!h.online) return false;
          if (h.hostId === "r15a22e08" && spec.modelId !== "qwen4-9b") return false;
          return true;
        });
        candidates.sort((a, b) => {
          const aPref = preferred && a.hostId === preferred.hostId ? 1 : 0;
          const bPref = preferred && b.hostId === preferred.hostId ? 1 : 0;
          if (aPref !== bPref) return bPref - aPref;
          return this.scoreHostCandidate(b, spec) - this.scoreHostCandidate(a, spec);
        });
        const chosen = candidates[0];
        this.placementDecisionOverheadMs += performance.now() - t0;
        this.placementDecisionCount += 1;

        if (!chosen) {
          throw new Error("No online host available.");
        }

        const attempt = this.tryAllocateOnHost(chosen, spec, {
          avoidHotAboveC: 80,
          respectLeases: false,
        });
        if (attempt.ok) {
          this.recordThermalMetric(chosen, spec, attempt.gpuIds);
          this.recordTrace(req.dispatchId, "placed_unreserved", chosen.hostId, attempt.gpuIds);
          const leaseId = `lease-c-${++this.leaseSeq}`;
          return {
            host: chosen,
            resident: attempt.resident,
            spec,
            grant: {
              leaseId,
              selected:
                req.candidates.find((c) => c.accountId === chosen.accountId) ?? req.candidates[0]!,
              hostId: chosen.hostId,
              gpuIds: attempt.gpuIds,
              placementReason: "unreserved-pull",
              release: async () => {
                this.releaseResident(chosen, attempt.resident);
              },
            },
          };
        }

        if (attempt.status === 409) {
          this.spurious409Count += 1;
          this.recordTrace(req.dispatchId, "http_409_collision", chosen.hostId, undefined, attempt.reason);
        }
        // Unreserved pull retries on polling backoff (70ms peer/local poll)
        await this.clock.sleep(70);
      }
    }

    // DESIGN B: Lease- & Reservation-Aware Scored Push
    let probeAbortDisconnectAt: number | null = null;
    while (true) {
      const t0 = performance.now();
      const preferred = this.hostForAccount(req.hint.preferredAccountId);

      // Freshness gating: probe stale telemetry using the peer's simulated RTT, aborting immediately on ECONNRESET
      if (preferred && preferred.online && preferred.telemetryAgeMs > 30_000) {
        const probeStart = performance.now();
        this.placementDecisionOverheadMs += probeStart - t0;
        const probeRttMs = Math.max(1, preferred.rttMs);
        const probeEndAt = this.clock.nowMs + probeRttMs;
        const probePollMs = 5;
        let probeDisconnected = false;
        while (this.clock.nowMs < probeEndAt) {
          if (!preferred.online) {
            probeDisconnected = true;
            break;
          }
          await this.clock.sleep(Math.min(probePollMs, probeEndAt - this.clock.nowMs));
        }
        if (!preferred.online || probeDisconnected) {
          probeAbortDisconnectAt = this.clock.nowMs;
          preferred.resident = [];
          this.recordTrace(
            req.dispatchId,
            "freshness_probe_econnreset",
            preferred.hostId,
            undefined,
            `ECONNRESET after ${probeRttMs - Math.max(0, probeEndAt - this.clock.nowMs)}ms of ${probeRttMs}ms RTT probe`,
          );
          this.recordTrace(req.dispatchId, "circuit_breaker_tripped", preferred.hostId, undefined, "probe-host-down");
          this.notifyWaiters();
          await this.clock.sleep(this.designBHostLossRequeueTickMs);
        } else {
          preferred.telemetryAgeMs = 0;
          this.recordTrace(
            req.dispatchId,
            "freshness_probe",
            preferred.hostId,
            undefined,
            `refreshed >30s stale snapshot (${probeRttMs}ms RTT)`,
          );
          if (this.clock.nowMs < preferred.hiddenBusyUntilMs) {
            const remaining = preferred.hiddenBusyUntilMs - this.clock.nowMs;
            this.recordTrace(req.dispatchId, "lease_wait_peer_busy", preferred.hostId, undefined, `wait ${remaining}ms`);
            await this.clock.sleep(remaining);
          }
        }
      }

      const tScore = performance.now();
      const eligibleHosts = [...this.hosts.values()].filter((h) => {
        if (!h.online) return false;
        if (h.hostId === "r15a22e08" && spec.modelId !== "qwen4-9b") return false;
        return true;
      });
      eligibleHosts.sort((a, b) => {
        const aPref = preferred && a.hostId === preferred.hostId && a.online ? 300 : 0;
        const bPref = preferred && b.hostId === preferred.hostId && b.online ? 300 : 0;
        return bPref + this.scoreHostCandidate(b, spec) - (aPref + this.scoreHostCandidate(a, spec));
      });
      this.placementDecisionOverheadMs += performance.now() - tScore;
      this.placementDecisionCount += 1;

      let acquired: { host: SimHostState; gpuIds: number[]; resident: SimResidentInstance } | null = null;
      for (const candidateHost of eligibleHosts) {
        const res = this.tryAllocateOnHost(candidateHost, spec, {
          avoidHotAboveC: 80,
          respectLeases: true,
        });
        if (res.ok) {
          acquired = { host: candidateHost, gpuIds: res.gpuIds, resident: res.resident };
          break;
        }
      }

      if (acquired) {
        if (probeAbortDisconnectAt !== null && this.hostLossRerouteLatencyMs === null) {
          this.hostLossRerouteLatencyMs = this.clock.nowMs - probeAbortDisconnectAt;
        }
        const leaseId = `lease-b-${++this.leaseSeq}`;
        const leaseEntry: ActiveLeaseEntry = {
          leaseId,
          instanceId: acquired.resident.instanceId,
          hostId: acquired.host.hostId,
          gpuIds: acquired.gpuIds,
          canonicalId: spec.canonicalId,
          estimatedVramMiB: spec.estimatedVramMiB,
          startedAtMs: this.clock.nowMs,
        };
        this.activeLeases.set(leaseId, leaseEntry);
        this.recordThermalMetric(acquired.host, spec, acquired.gpuIds);
        this.recordTrace(req.dispatchId, "lease_acquired", acquired.host.hostId, acquired.gpuIds, leaseId);

        const boundHost = acquired.host;
        const boundResident = acquired.resident;
        return {
          host: boundHost,
          resident: boundResident,
          spec,
          grant: {
            leaseId,
            selected:
              req.candidates.find((c) => c.accountId === boundHost.accountId) ?? req.candidates[0]!,
            hostId: boundHost.hostId,
            gpuIds: acquired.gpuIds,
            placementReason: `lease-scored:${boundHost.hostId}:gpu[${acquired.gpuIds.join(",")}]`,
            decisionOverheadMs: this.placementDecisionOverheadMs,
            release: async (outcome) => {
              this.activeLeases.delete(leaseId);
              if (outcome === "host-down") {
                boundHost.online = false;
                boundHost.resident = [];
                this.recordTrace(req.dispatchId, "circuit_breaker_tripped", boundHost.hostId, undefined, leaseId);
                this.notifyWaiters();
                return;
              }
              this.releaseResident(boundHost, boundResident);
            },
          },
        };
      }

      // Clean lease wait (no 409 collision sent to runtime!)
      this.recordTrace(req.dispatchId, "lease_queued", undefined, undefined, `waiting for ${spec.modelId}`);
      await this.waitForLeaseChange();
    }
  }

  async runConcurrentAssistantTurn(): Promise<void> {
    const req: PlacementLeaseRequest = {
      runId: "assistant-turn",
      dispatchId: "assistant-cellgemma",
      epoch: 1,
      hint: {
        canonicalModelId: "google/cellgemma-e4b",
        requiresVisionInputs: false,
        estimatedVramMiB: SIM_MODELS["cellgemma"]!.estimatedVramMiB,
        preferredAccountId: "api-mesh-local",
      },
      candidates: [
        {
          agentKey: "assistant",
          providerId: "api",
          accountId: "api-mesh-local",
          modelId: "cellgemma",
        },
      ],
      timeoutMs: 10_000,
    };

    try {
      if (this.designId === "design-a-static-greedy") {
        for (let attempt = 0; attempt < 20; attempt += 1) {
          try {
            const acquired = await this.requestPlacementLease(req);
            await this.clock.sleep(600);
            this.totalActiveSlotMs += 600;
            this.completedWorkloads += 1;
            await acquired.grant.release("ok");
            return;
          } catch {
            // Design A hits 409 on assistant arrival; back off and retry
            await this.clock.sleep(250);
          }
        }
        this.failedWorkloads += 1;
        return;
      }

      const acquired = await this.requestPlacementLease(req);
      await this.clock.sleep(600);
      this.totalActiveSlotMs += 600;
      this.completedWorkloads += 1;
      await acquired.grant.release("ok");
    } finally {
      this.assistantDone = true;
    }
  }
}

function buildClusterCatalog(): {
  catalog: OrchestratorCatalogEntry[];
  hardware: OrchestratorHardwareInfo;
  orchestrator: OrchestratorAgentSelection;
  executors: OrchestratorAgentSelection[];
} {
  const mkEntry = (params: {
    providerId: "muse" | "codex" | "api";
    accountId: string | null;
    accountLabel: string;
    modelId: string;
    canonicalId: string | null;
    locality: "cloud" | "local" | "tailnet";
    estimatedVramMiB?: number;
    parallelSlots?: number;
    supportsTools?: boolean;
    isConversational?: boolean;
    isMoe?: boolean;
    hasVision?: boolean;
  }): OrchestratorCatalogEntry => {
    const profile = inferAgentCapabilityProfile({
      providerId: params.providerId,
      modelId: params.modelId,
      locality: params.locality,
      estimatedVramMiB: params.estimatedVramMiB ?? null,
      parallelSlots: params.parallelSlots ?? null,
      supportsTools: params.supportsTools,
      isConversational: params.isConversational,
      isMoe: params.isMoe,
      hasVision: params.hasVision,
    });
    return {
      refKey: makeModelRefKey(params.providerId, params.accountId, params.modelId),
      providerId: params.providerId,
      providerDisplayName: params.providerId === "api" ? "Ancilla Mesh" : params.providerId,
      accountId: params.accountId,
      accountLabel: params.accountLabel,
      modelId: params.modelId,
      canonicalId: params.canonicalId,
      displayLabel: `${params.modelId} (${params.accountLabel})`,
      description: null,
      locality: params.locality,
      available: true,
      unavailableReason: null,
      isCanonicalDuplicate: false,
      aliasFor: null,
      profile,
    };
  };

  const catalog: OrchestratorCatalogEntry[] = [
    mkEntry({
      providerId: "muse",
      accountId: null,
      accountLabel: "Muse Cloud",
      modelId: "muse-wonder-full-1.0",
      canonicalId: "muse-wonder-full-1.0",
      locality: "cloud",
    }),
    mkEntry({
      providerId: "codex",
      accountId: null,
      accountLabel: "Cloud Codex",
      modelId: "gpt-6.2-astra",
      canonicalId: "gpt-6.2-astra",
      locality: "cloud",
    }),
    mkEntry({
      providerId: "api",
      accountId: "api-mesh-local",
      accountLabel: "Calderon Local",
      modelId: "qwen4-uncensored",
      canonicalId: SIM_MODELS["qwen4-uncensored"]!.canonicalId,
      locality: "local",
      estimatedVramMiB: SIM_MODELS["qwen4-uncensored"]!.estimatedVramMiB,
      parallelSlots: 2,
      isMoe: true,
      hasVision: true,
    }),
    mkEntry({
      providerId: "api",
      accountId: "api-mesh-local",
      accountLabel: "Calderon Local",
      modelId: "medgemma",
      canonicalId: SIM_MODELS["medgemma"]!.canonicalId,
      locality: "local",
      estimatedVramMiB: SIM_MODELS["medgemma"]!.estimatedVramMiB,
      parallelSlots: 2,
      isMoe: true,
      hasVision: true,
    }),
    mkEntry({
      providerId: "api",
      accountId: "api-mesh-local",
      accountLabel: "Calderon Local",
      modelId: "cellgemma",
      canonicalId: SIM_MODELS["cellgemma"]!.canonicalId,
      locality: "local",
      estimatedVramMiB: SIM_MODELS["cellgemma"]!.estimatedVramMiB,
      parallelSlots: 1,
      supportsTools: false,
      isConversational: false,
      hasVision: false,
    }),
    mkEntry({
      providerId: "api",
      accountId: "api-mesh-local",
      accountLabel: "Calderon Local",
      modelId: "qwen4-9b",
      canonicalId: SIM_MODELS["qwen4-9b"]!.canonicalId,
      locality: "local",
      estimatedVramMiB: SIM_MODELS["qwen4-9b"]!.estimatedVramMiB,
      parallelSlots: 2,
      hasVision: false,
    }),
    mkEntry({
      providerId: "api",
      accountId: "api-mesh-r15a22e08",
      accountLabel: "R15A22E08 Tailnet",
      modelId: "qwen4-9b",
      canonicalId: SIM_MODELS["qwen4-9b"]!.canonicalId,
      locality: "tailnet",
      estimatedVramMiB: SIM_MODELS["qwen4-9b"]!.estimatedVramMiB,
      parallelSlots: 2,
      hasVision: false,
    }),
  ];

  const hardware: OrchestratorHardwareInfo = {
    gpuCount: 2,
    totalGpuVramMiB: 49_128,
    gpus: [
      { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 18, memoryTotalMiB: 24_564 },
      { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 44, memoryTotalMiB: 24_564 },
    ],
  };

  const orchestrator: OrchestratorAgentSelection = {
    providerId: "muse",
    accountId: null,
    modelId: "muse-wonder-full-1.0",
  };

  const executors: OrchestratorAgentSelection[] = [
    { agentKey: "exec_qwen4", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-uncensored", executionMode: "pure-inference" },
    { agentKey: "exec_medgemma", providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "pure-inference" },
    { agentKey: "exec_cellgemma", providerId: "api", accountId: "api-mesh-local", modelId: "cellgemma", executionMode: "pure-inference" },
    { agentKey: "exec_qwen9b_local", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-9b", executionMode: "pure-inference" },
    { agentKey: "exec_qwen9b_peer", providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4-9b", executionMode: "pure-inference" },
    { agentKey: "exec_astra", providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
  ];

  return { catalog, hardware, orchestrator, executors };
}

function adaptBlueprintForDesign(
  baseline: OrchestratorTeamBlueprint,
  designId: PlacementDesignId,
): OrchestratorTeamBlueprint {
  if (designId === "design-a-static-greedy") {
    // Pin Design A to 3e02b96 baseline semantics (static hasVision=1 slot cap & coarse localBatchingActive)
    // so M2+ upgrades in compileTeamBlueprint do not silently mutate the historical baseline.
    const pinned: OrchestratorTeamBlueprint = structuredClone(baseline);
    for (const grp of pinned.gpuSchedule.cohostGroups) {
      if (
        grp.canonicalModelId.includes("Qwen4-35B") ||
        grp.canonicalModelId.includes("medgemma")
      ) {
        grp.maxGroupParallel = 1;
        grp.serializationReason = "multimodal vision encoder & KV prefill contention on shared local model";
      }
      grp.canCohostWithAll = false;
      grp.cohostGroupId = null;
    }
    pinned.gpuSchedule.localBatchingActive = true;
    delete pinned.gpuSchedule.cohostPacks;
    return pinned;
  }
  // Designs B and C decouple static hasVision tag from text-only slot concurrency (F3)
  // and delegate subset co-hosting & slot admission to the cluster placement layer (F4/F8).
  const cloned: OrchestratorTeamBlueprint = structuredClone(baseline);
  for (const grp of cloned.gpuSchedule.cohostGroups) {
    if (
      grp.canonicalModelId.includes("Qwen4-35B") ||
      grp.canonicalModelId.includes("medgemma") ||
      grp.canonicalModelId.includes("qwen4-9b")
    ) {
      grp.maxGroupParallel = 2;
      grp.serializationReason = null;
    }
    grp.canCohostWithAll = true;
  }
  cloned.gpuSchedule.localBatchingActive = false;
  return cloned;
}

async function runSingleDesign(
  designId: PlacementDesignId,
  options: PlacementHarnessOptions = {},
): Promise<{
  metrics: PlacementDesignMetrics;
  traces: PlacementTraceEvent[];
}> {
  const hotGpuIndex = options.hotGpuIndex ?? 0;
  const hiddenBusyDurationMs = options.hiddenBusyDurationMs ?? 60;
  const hostDisconnectDelayMs = options.hostDisconnectDelayMs ?? 120;
  const clock = new VirtualEventClock();
  const sim = new SimulatedClusterRuntime(designId, clock, options);
  const { catalog, hardware, orchestrator, executors } = buildClusterCatalog();

  const baselineBlueprint = compileTeamBlueprint({
    orchestrator,
    executors,
    catalog,
    hardware,
    strategy: "adaptive",
    workspaceAccess: "read-only",
  });
  const blueprint = adaptBlueprintForDesign(baselineBlueprint, designId);

  const config: OrchestratorConfig = normalizeOrchestratorConfig(
    {
      orchestrator,
      executors,
      strategy: "adaptive",
      // The designs compare placement of Lead-planned waves, so the Lead plans them.
      executionRegime: "coordinated-team",
      verificationPolicy: "off",
      workspaceAccess: "read-only",
      maxWaves: 4,
      maxParallel: 6,
      executorTimeoutMs: 60_000,
      orchestratorTimeoutMs: 60_000,
      harborPolicy: "off",
      txnIsolation: "off",
    },
    false,
  );

  // Schedule concurrent assistant arrival at t = 50ms (Condition b)
  let assistantPromise: Promise<void> | null = null;
  clock.scheduleAt(50, () => {
    assistantPromise = sim.runConcurrentAssistantTurn();
  });

  let planCalls = 0;
  let paidLeadCallCount = 0;
  let paidLeadTokens = 0;
  let latestView: OrchestratorRunView | null = null;

  const enginePromise = runOrchestratorEngine(
    {
      runId: `run-${designId}`,
      sessionId: `sess-${designId}`,
      prompt: "Run mixed multi-GPU & Tailnet biological and coding synthesis.",
      config,
      blueprint,
      workspaceSnapshot: null,
      threadContext: null,
      hasWorkspace: false,
      createdAt: "2026-12-13T00:00:00.000Z",
      stopWritesSynthesis: false,
    },
    {
      now: () => clock.nowMs,
      onUpdate: (view) => {
        latestView = view;
      },
      onCheckpoint: async (view) => {
        latestView = view;
      },
      callOrchestrator: async (req: OrchestratorControlRequest): Promise<OrchestratorControlResponse> => {
        paidLeadCallCount += 1;
        await clock.sleep(20, req.signal);
        if (req.kind === "synthesize") {
          const usage = { inputTokens: 900, outputTokens: 320, cachedInputTokens: 0, totalTokens: 1220 };
          paidLeadTokens += usage.totalTokens;
          return {
            text: "## Final Synthesis\nCombined multi-GPU and cloud executor outputs.",
            usage,
          };
        }

        planCalls += 1;
        const usage = { inputTokens: 600, outputTokens: 180, cachedInputTokens: 0, totalTokens: 780 };
        paidLeadTokens += usage.totalTokens;

        if (planCalls === 1) {
          return {
            usage,
            text: JSON.stringify({
              thought: "Wave 1: run 2 text-only qwen4-uncensored dispatches + 1 cloud gpt-6.2-astra dispatch.",
              action: "dispatch",
              waveGoal: "Wave 1 parallel text + cloud extraction",
              dispatches: [
                {
                  agentKey: "exec_qwen4",
                  taskTitle: "Qwen4 text shard A",
                  instructions: "Analyze cohort A pathways (text-only).",
                  mode: "pure-inference",
                },
                {
                  agentKey: "exec_qwen4",
                  taskTitle: "Qwen4 text shard B",
                  instructions: "Analyze cohort B pathways (text-only).",
                  mode: "pure-inference",
                },
                {
                  agentKey: "exec_astra",
                  taskTitle: "Cloud code audit",
                  instructions: "Audit evaluation pipeline invariants.",
                  mode: "read-only",
                },
              ],
            }),
          };
        }

        if (planCalls === 2) {
          // Inject Wave 2 faults at Wave 2 launch boundary!
          const tW2 = clock.nowMs;
          sim.injectThermalSpike("calderon", hotGpuIndex, 84);
          sim.injectStaleTelemetry("r15a22e08", 120_000, tW2 + hiddenBusyDurationMs);
          clock.scheduleAt(tW2 + hostDisconnectDelayMs, () => {
            sim.injectHostDisconnect("r15a22e08");
          });

          return {
            usage,
            text: JSON.stringify({
              thought: "Wave 2: run cellgemma, local + peer qwen4-9b, and 2 text-only medgemma dispatches.",
              action: "dispatch",
              waveGoal: "Wave 2 co-hosted specialists & cross-host overflow",
              dispatches: [
                {
                  agentKey: "exec_cellgemma",
                  taskTitle: "CellGemma cluster annotation",
                  instructions: "Annotate single-cell markers.",
                  mode: "pure-inference",
                },
                {
                  agentKey: "exec_qwen9b_local",
                  taskTitle: "Qwen4-9B local summary",
                  instructions: "Summarize protocol delta on Calderon.",
                  mode: "pure-inference",
                },
                {
                  agentKey: "exec_qwen9b_peer",
                  taskTitle: "Qwen4-9B peer task",
                  instructions: "Summarize remote cohort metrics on R15A22E08.",
                  mode: "pure-inference",
                },
                {
                  agentKey: "exec_medgemma",
                  taskTitle: "MedGemma clinical review 1",
                  instructions: "Review clinical study arm 1 (text-only).",
                  mode: "pure-inference",
                },
                {
                  agentKey: "exec_medgemma",
                  taskTitle: "MedGemma clinical review 2",
                  instructions: "Review clinical study arm 2 (text-only).",
                  mode: "pure-inference",
                },
              ],
            }),
          };
        }

        return {
          usage,
          text: JSON.stringify({
            thought: "All waves complete; synthesize.",
            action: "synthesize",
            waveGoal: "Final synthesis",
            dispatches: [],
            synthesisGuidance: "Merge findings cleanly.",
          }),
        };
      },
      runExecutor: async (req: ExecutorRunRequest): Promise<ExecutorRunResult> => {
        // Cloud executor
        if (req.executor.locality === "cloud") {
          await clock.sleep(250, req.signal);
          sim.totalActiveSlotMs += 250;
          sim.completedWorkloads += 1;
          return {
            status: "completed",
            text: "### Key Findings\n- Cloud audit verified.\n### Confidence\nhigh",
            usage: { inputTokens: 300, outputTokens: 120, cachedInputTokens: 0, totalTokens: 420 },
            toolCalls: 1,
            error: null,
          };
        }

        const durationMs =
          req.executor.modelId === "qwen4-uncensored"
            ? 800
            : req.executor.modelId === "medgemma"
              ? 700
              : req.executor.modelId === "cellgemma"
                ? 600
                : 500;

        const makeLeaseReq = (preferredAccountId: string | null): PlacementLeaseRequest => ({
          runId: req.runId,
          dispatchId: req.dispatchId,
          epoch: req.startEpoch ?? 1,
          hint: {
            canonicalModelId: req.executor.canonicalId,
            requiresVisionInputs: false,
            estimatedVramMiB: req.executor.profile.estimatedVramMiB,
            preferredAccountId,
            allowCrossHostOverflow: designId !== "design-a-static-greedy",
          },
          candidates: [
            {
              agentKey: req.executor.agentKey,
              providerId: req.executor.providerId,
              accountId: req.executor.accountId,
              modelId: req.executor.modelId,
            },
            ...(req.executor.modelId === "qwen4-9b"
              ? [
                  {
                    agentKey: req.executor.agentKey,
                    providerId: "api" as const,
                    accountId: "api-mesh-local",
                    modelId: "qwen4-9b",
                  },
                ]
              : []),
          ],
          timeoutMs: req.timeoutMs,
        });

        try {
          const executeWithTransportAndDisconnect = async (
            execHost: SimHostState,
          ): Promise<{ outcome: "completed" } | { outcome: "host-down"; disconnectAt: number }> => {
            const totalPhaseMs = durationMs + execHost.rttMs;
            if (execHost.hostId !== "r15a22e08" && execHost.rttMs === 0) {
              await clock.sleep(totalPhaseMs, req.signal);
              return { outcome: "completed" };
            }
            const targetEnd = clock.nowMs + totalPhaseMs;
            const disconnectPollMs = 5;
            while (clock.nowMs < targetEnd) {
              if (!execHost.online) {
                return { outcome: "host-down", disconnectAt: clock.nowMs };
              }
              await clock.sleep(Math.min(disconnectPollMs, targetEnd - clock.nowMs), req.signal);
            }
            if (!execHost.online) {
              return { outcome: "host-down", disconnectAt: clock.nowMs };
            }
            return { outcome: "completed" };
          };

          const acquired = await sim.requestPlacementLease(makeLeaseReq(req.executor.accountId));
          const execResult = await executeWithTransportAndDisconnect(acquired.host);

          if (execResult.outcome === "host-down") {
            const { disconnectAt } = execResult;
            if (designId === "design-a-static-greedy") {
              await acquired.grant.release("host-down");
              sim.failedWorkloads += 1;
              return {
                status: "failed",
                text: "",
                usage: null,
                toolCalls: 0,
                error: "fetch failed: ECONNRESET from R15A22E08",
              };
            }
            if (designId === "design-c-unreserved-pull") {
              await acquired.grant.release("host-down");
              // Unreserved pull lacks shared circuit breaker and retries dead peer socket via bounded backoff
              await clock.sleep(options.designCHostLossRetryDelayMs ?? 140, req.signal);
              const rerouteAcquired = await sim.requestPlacementLease(makeLeaseReq("api-mesh-local"));
              sim.hostLossRerouteLatencyMs = clock.nowMs - disconnectAt;
              await clock.sleep(durationMs + rerouteAcquired.host.rttMs, req.signal);
              sim.totalActiveSlotMs += durationMs;
              sim.completedWorkloads += 1;
              await rerouteAcquired.grant.release("ok");
              return {
                status: "completed",
                text: "### Key Findings\n- Rerouted after peer socket retry backoff.\n### Confidence\nhigh",
                usage: { inputTokens: 250, outputTokens: 90, cachedInputTokens: 0, totalTokens: 340 },
                toolCalls: 0,
                error: null,
              };
            }
            // Design B: immediate release("host-down") trips circuit breaker & requeues locally on Calderon
            await acquired.grant.release("host-down");
            await clock.sleep(options.designBHostLossRequeueTickMs ?? 1, req.signal);
            const rerouteAcquired = await sim.requestPlacementLease(makeLeaseReq("api-mesh-local"));
            sim.hostLossRerouteLatencyMs = clock.nowMs - disconnectAt;
            await clock.sleep(durationMs + rerouteAcquired.host.rttMs, req.signal);
            sim.totalActiveSlotMs += durationMs;
            sim.completedWorkloads += 1;
            await rerouteAcquired.grant.release("ok");
            return {
              status: "completed",
              text: "### Key Findings\n- Rerouted via PlacementLease circuit breaker.\n### Confidence\nhigh",
              usage: { inputTokens: 250, outputTokens: 90, cachedInputTokens: 0, totalTokens: 340 },
              toolCalls: 0,
              error: null,
            };
          }

          sim.totalActiveSlotMs += durationMs;
          sim.completedWorkloads += 1;
          await acquired.grant.release("ok");
          return {
            status: "completed",
            text: `### Key Findings\n- Completed ${req.taskTitle} on ${acquired.host.hostId}.\n### Confidence\nhigh`,
            usage: { inputTokens: 280, outputTokens: 100, cachedInputTokens: 0, totalTokens: 380 },
            toolCalls: 0,
            error: null,
          };
        } catch (err) {
          sim.failedWorkloads += 1;
          return {
            status: "failed",
            text: "",
            usage: null,
            toolCalls: 0,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },
    },
    new AbortController().signal,
  );

  const combined = Promise.all([
    enginePromise,
    (async () => {
      // Wait for assistant turn to settle if scheduled
      while (!sim.assistantDone) {
        await clock.sleep(5);
      }
      if (assistantPromise) await assistantPromise;
    })(),
  ]);

  const [outcome] = await clock.runUntil(combined);
  const makespanMs = Math.max(1, clock.nowMs);
  const view = latestView ?? outcome.view;

  // Verify ATMS epoch consistency: no invalidated or stale-rejected artifacts remaining active
  const allDispatches = view.waves.flatMap((w) => w.dispatches);
  const failedEngineDispatches = allDispatches.filter((d) => d.status !== "completed").length;
  const completedEngineDispatches = allDispatches.filter((d) => d.status === "completed").length;
  const atmsEpochConsistent =
    view.blackboard.every((a) => (a.epoch ?? 1) >= 1 && a.validityState !== "stale-rejected") &&
    allDispatches.every((d) => !d.staleRejected && !d.duplicateRejected);

  // Feasible concurrent slot ceiling across the cluster (2 qwen4/medgemma slots or 3 heterogeneous slots) = 3
  const feasibleClusterSlots = 3;
  const effectiveParallelSlotUtilization = Number(
    (sim.totalActiveSlotMs / (feasibleClusterSlots * makespanMs)).toFixed(4),
  );
  const thermalAvoidanceRate =
    sim.thermalEligibleCount > 0 ? Number((sim.thermalAvoidedCount / sim.thermalEligibleCount).toFixed(4)) : 1;

  const validCompletion =
    outcome.status === "completed" && failedEngineDispatches === 0 && sim.failedWorkloads === 0 && atmsEpochConsistent;

  return {
    traces: sim.traces,
    metrics: {
      designId,
      validCompletion,
      atmsEpochConsistent,
      completedDispatches: completedEngineDispatches,
      failedDispatches: failedEngineDispatches,
      spurious409Count: sim.spurious409Count,
      makespanMs,
      throughputDispatchesPerSec: Number(((sim.completedWorkloads * 1000) / makespanMs).toFixed(3)),
      effectiveParallelSlotUtilization,
      thermalAvoidanceRate,
      hostLossRerouteLatencyMs: sim.hostLossRerouteLatencyMs,
      placementDecisionOverheadMs: Number(sim.placementDecisionOverheadMs.toFixed(3)),
      placementDecisionCount: sim.placementDecisionCount,
      paidLeadCallCount,
      paidLeadTokens,
    },
  };
}

/**
 * Executes the discriminating multi-GPU & multi-host placement experiment across
 * Design A (static greedy), Design B (lease- & reservation-aware scored push), and
 * Design C (unreserved pull) over the identical cluster fixture, workload, and fault timeline.
 */
export async function runPlacementDiscriminatingSuite(
  options: PlacementHarnessOptions = {},
): Promise<PlacementComparisonReport> {
  const hotGpuIndex = options.hotGpuIndex ?? 0;
  const peerRttMs = options.peerRttMs ?? 268;
  const hiddenBusyDurationMs = options.hiddenBusyDurationMs ?? 60;
  const hostDisconnectDelayMs = options.hostDisconnectDelayMs ?? 120;

  const [resA, resB, resC] = await Promise.all([
    runSingleDesign("design-a-static-greedy", options),
    runSingleDesign("design-b-lease-scored", options),
    runSingleDesign("design-c-unreserved-pull", options),
  ]);

  return {
    generatedAt: new Date().toISOString(),
    clusterFixture: {
      hosts: [
        {
          hostId: "calderon",
          accountId: "api-mesh-local",
          gpus: [
            { index: 0, name: "NVIDIA GeForce RTX 4090", memoryTotalMiB: 24_564 },
            { index: 1, name: "NVIDIA GeForce RTX 4090", memoryTotalMiB: 24_564 },
          ],
          rttMs: 0,
        },
        {
          hostId: "r15a22e08",
          accountId: "api-mesh-r15a22e08",
          gpus: [{ index: 0, name: "NVIDIA GeForce RTX 5070", memoryTotalMiB: 12_288 }],
          rttMs: peerRttMs,
        },
      ],
      models: [
        {
          modelId: "qwen4-uncensored",
          canonicalId: SIM_MODELS["qwen4-uncensored"]!.canonicalId,
          estimatedVramMiB: SIM_MODELS["qwen4-uncensored"]!.estimatedVramMiB,
          parallelSlots: 2,
          hosts: ["calderon"],
        },
        {
          modelId: "medgemma",
          canonicalId: SIM_MODELS["medgemma"]!.canonicalId,
          estimatedVramMiB: SIM_MODELS["medgemma"]!.estimatedVramMiB,
          parallelSlots: 2,
          hosts: ["calderon"],
        },
        {
          modelId: "cellgemma",
          canonicalId: SIM_MODELS["cellgemma"]!.canonicalId,
          estimatedVramMiB: SIM_MODELS["cellgemma"]!.estimatedVramMiB,
          parallelSlots: 1,
          hosts: ["calderon"],
        },
        {
          modelId: "qwen4-9b",
          canonicalId: SIM_MODELS["qwen4-9b"]!.canonicalId,
          estimatedVramMiB: SIM_MODELS["qwen4-9b"]!.estimatedVramMiB,
          parallelSlots: 2,
          hosts: ["calderon", "r15a22e08"],
        },
      ],
    },
    workloadSummary: {
      orchestratorDispatches: 8,
      concurrentAssistantTurns: 1,
      faultConditions: [
        "(a) qwen4 & medgemma 2-slot text-only concurrency + GPU co-hosting",
        "(b) t=50ms concurrent assistant turn (cellgemma) contention",
        `(c) Wave 2 t+0ms thermal spike (Calderon GPU ${hotGpuIndex} = 84C > 80C)`,
        `(d) Wave 2 t+0ms stale telemetry (R15A22E08 age=120_000ms hiding ${hiddenBusyDurationMs}ms busy job)`,
        `(e) Wave 2 t+${hostDisconnectDelayMs}ms R15A22E08 host disconnect (ECONNRESET)`,
      ],
    },
    designs: {
      "design-a-static-greedy": resA.metrics,
      "design-b-lease-scored": resB.metrics,
      "design-c-unreserved-pull": resC.metrics,
    },
    traces: {
      "design-a-static-greedy": resA.traces,
      "design-b-lease-scored": resB.traces,
      "design-c-unreserved-pull": resC.traces,
    },
  };
}

export function formatPlacementComparisonMarkdown(report: PlacementComparisonReport): string {
  const lines: string[] = [
    `# Ancilla Orchestrator Placement Discriminating Benchmark (${report.generatedAt})`,
    "",
    "| Design | Valid | ATMS | Done/Fail | 409s | Makespan(ms) | Thruput(d/s) | SlotUtil | ThermalAvoid | HostReroute(ms) | CPU Overhead(ms) | LeadCalls | LeadTokens |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  ];
  const order: PlacementDesignId[] = [
    "design-a-static-greedy",
    "design-b-lease-scored",
    "design-c-unreserved-pull",
  ];
  for (const id of order) {
    const m = report.designs[id];
    lines.push(
      `| ${m.designId} | ${m.validCompletion ? "YES" : "NO"} | ${m.atmsEpochConsistent ? "YES" : "NO"} | ${m.completedDispatches}/${m.failedDispatches} | ${m.spurious409Count} | ${m.makespanMs} | ${m.throughputDispatchesPerSec.toFixed(2)} | ${(m.effectiveParallelSlotUtilization * 100).toFixed(1)}% | ${(m.thermalAvoidanceRate * 100).toFixed(0)}% | ${m.hostLossRerouteLatencyMs ?? "null"} | ${m.placementDecisionOverheadMs.toFixed(3)} | ${m.paidLeadCallCount} | ${m.paidLeadTokens} |`,
    );
  }
  return lines.join("\n");
}
