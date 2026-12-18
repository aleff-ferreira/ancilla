import { randomUUID } from "node:crypto";
import os from "node:os";
import type {
  OrchestratorAgentSelection,
  OrchestratorCatalogEntry,
  OrchestratorCatalogSnapshot,
  OrchestratorHardwareHost,
  PlacementCoordinator,
  PlacementLeaseGrant,
  PlacementLeaseOutcome,
  PlacementLeaseRequest,
} from "@ancilla/daemon";
import type { FleetGpuInfo } from "../companion/fleet.js";
import type {
  BoundedFleetPoller,
  HostCircuitBreakerRegistry,
  RegisteredMeshPeerTarget,
} from "../companion/fleetPoller.js";
import type { DiscoveredLocalModel } from "../runtime/catalog.js";
import {
  GPU_THERMAL_THRESHOLD_C,
  MIN_LLAMA_FIT_FREE_VRAM_MIB,
  VRAM_SAFETY_MARGIN_MIB,
  planGpuPlacement,
  type LocalRuntimeManager,
  type ResidentInstanceSnapshot,
} from "../runtime/manager.js";

const DEFAULT_STALE_TELEMETRY_MS = 30_000;
const LOCAL_TELEMETRY_FRESHNESS_MS = 5_000;
const DEFAULT_THERMAL_COOLDOWN_MS = 5_000;
const DEFAULT_PROBE_COOLDOWN_MS = 2_000;
const DEFAULT_LEASE_TTL_MS = 60_000;
const LEASE_SWEEP_INTERVAL_MS = 5_000;

interface ActiveLeaseRecord {
  leaseId: string;
  hostId: string;
  breakerHostId: string;
  accountId: string | null;
  canonicalKey: string;
  instanceId: string | null;
  gpuIds: number[];
  estimatedVramMiB: number;
  requiresVisionInputs: boolean;
  wasHalfOpenProbe?: boolean;
  expiresAt: number;
  released: boolean;
}

interface PoolCandidate {
  selection: OrchestratorAgentSelection;
  entry: OrchestratorCatalogEntry | null;
  hostId: string;
  locality: "local" | "tailnet";
  isManagedLocalRuntime: boolean;
  tracksGpuTelemetry: boolean;
  parallelSlots: number;
  estimatedVramMiB: number;
}

interface HostEvalResult {
  candidate: PoolCandidate;
  hostTelemetry: OrchestratorHardwareHost | null;
  fits: boolean;
  busy: boolean;
  hasCoolGpuHardware: boolean;
  hasVramHeadroom: boolean;
  isResident: boolean;
  instanceId: string | null;
  gpuIds: number[];
  slotCap: number;
  activeSlots: number;
  freeVramMiB: number;
  maxTempC: number;
  telemetryAgeMs: number;
  isStale: boolean;
  rttMs: number;
  reason: string;
}

interface LeaseWaiter {
  wake: () => void;
}

export interface ServerPlacementCoordinatorOptions {
  getCatalog(): Promise<OrchestratorCatalogSnapshot>;
  getCachedCatalog?(): OrchestratorCatalogSnapshot | null;
  localRuntime?: LocalRuntimeManager | null;
  getLocalRuntime?: () => LocalRuntimeManager | null | undefined;
  fleetPoller: BoundedFleetPoller;
  breakerRegistry: HostCircuitBreakerRegistry;
  listRegisteredPeers?: () => RegisteredMeshPeerTarget[];
  staleThresholdMs?: number;
  localFreshnessMs?: number;
  thermalThresholdC?: number;
  thermalCooldownMs?: number;
  leaseTtlMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

function normalizeHostSlug(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 48) || "local"
  );
}

function hostIdFromAccountId(accountId: string | null | undefined, localHostId: string): string {
  if (!accountId || accountId === "api-mesh-local") return localHostId;
  if (accountId.startsWith("api-mesh-")) {
    return normalizeHostSlug(accountId.slice("api-mesh-".length));
  }
  return localHostId;
}

function syntheticModelSpec(params: {
  estimatedVramMiB: number;
  hasVision: boolean;
  contextLength: number;
  isMoe?: boolean;
  backend?: "llama.cpp" | "transformers";
}): Pick<
  DiscoveredLocalModel,
  "sizeBytes" | "backend" | "isMoe" | "contextLength" | "hasVision" | "hasMtp" | "loadSettings"
> {
  return {
    sizeBytes: Math.max(1024 * 1024, params.estimatedVramMiB * 1024 * 1024),
    backend: params.backend ?? "llama.cpp",
    isMoe: params.isMoe ?? false,
    contextLength: params.contextLength,
    hasVision: params.hasVision,
    hasMtp: false,
    loadSettings: {},
  };
}

function toFleetGpus(host: OrchestratorHardwareHost | null): FleetGpuInfo[] {
  if (!host) return [];
  return host.gpus.map((g) => ({
    index: g.index,
    name: g.name,
    memoryUsedMiB: g.memoryUsedMiB,
    memoryTotalMiB: g.memoryTotalMiB,
    utilizationPct: g.utilizationPct ?? 0,
    temperatureC: g.temperatureC ?? 0,
    ...(g.powerDrawW !== undefined ? { powerDrawW: g.powerDrawW } : {}),
  }));
}

function maxTempForGpuIds(gpus: readonly FleetGpuInfo[], gpuIds: readonly number[]): number {
  if (gpus.length === 0 || gpuIds.length === 0) return 0;
  let maxT = 0;
  for (const id of gpuIds) {
    const g = gpus.find((item) => item.index === id);
    if (g && Number.isFinite(g.temperatureC) && g.temperatureC > maxT) {
      maxT = g.temperatureC;
    }
  }
  return maxT;
}

export class ServerPlacementCoordinator implements PlacementCoordinator {
  private readonly activeLeases = new Map<string, ActiveLeaseRecord>();
  private readonly waiters = new Set<LeaseWaiter>();
  private readonly lastFreshnessProbeAt = new Map<string, number>();
  private readonly staleThresholdMs: number;
  private readonly localFreshnessMs: number;
  private readonly thermalThresholdC: number;
  private readonly thermalCooldownMs: number;
  private readonly defaultLeaseTtlMs: number;
  private readonly now: () => number;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(private readonly options: ServerPlacementCoordinatorOptions) {
    this.staleThresholdMs = Math.max(1_000, options.staleThresholdMs ?? DEFAULT_STALE_TELEMETRY_MS);
    this.localFreshnessMs = Math.max(250, options.localFreshnessMs ?? LOCAL_TELEMETRY_FRESHNESS_MS);
    this.thermalThresholdC = options.thermalThresholdC ?? GPU_THERMAL_THRESHOLD_C;
    this.thermalCooldownMs = Math.max(50, options.thermalCooldownMs ?? DEFAULT_THERMAL_COOLDOWN_MS);
    this.defaultLeaseTtlMs = Math.max(5_000, options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS);
    this.now = options.now ?? (() => Date.now());
    this.sweepTimer = setInterval(() => {
      this.sweepExpiredLeases();
    }, LEASE_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  close(): void {
    this.closed = true;
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const lease of this.activeLeases.values()) {
      if (!lease.released && lease.wasHalfOpenProbe) {
        this.options.breakerRegistry.releaseHalfOpenProbe(lease.breakerHostId);
        lease.wasHalfOpenProbe = false;
      }
      lease.released = true;
    }
    this.activeLeases.clear();
    this.wakeAllWaiters();
    this.waiters.clear();
  }

  activeLeaseCount(): number {
    this.sweepExpiredLeases();
    return this.activeLeases.size;
  }

  private sweepExpiredLeases(): void {
    const now = this.now();
    let expiredAny = false;
    for (const [id, lease] of this.activeLeases.entries()) {
      if (lease.released || lease.expiresAt <= now) {
        if (!lease.released && lease.wasHalfOpenProbe) {
          this.options.breakerRegistry.releaseHalfOpenProbe(lease.breakerHostId);
          lease.wasHalfOpenProbe = false;
        }
        this.activeLeases.delete(id);
        expiredAny = true;
      }
    }
    if (expiredAny) {
      this.wakeAllWaiters();
    }
  }

  private wakeAllWaiters(): void {
    for (const waiter of this.waiters) {
      waiter.wake();
    }
  }

  private waitForChange(maxWaitMs: number, signal?: AbortSignal): Promise<void> {
    if (this.closed || signal?.aborted || maxWaitMs <= 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      const waiter: LeaseWaiter = {
        wake: () => finish(),
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        this.waiters.delete(waiter);
        resolve();
      };
      this.waiters.add(waiter);
      const timer = setTimeout(finish, Math.min(maxWaitMs, 1_000));
      signal?.addEventListener("abort", finish, { once: true });
    });
  }

  private getLocalRuntime(): LocalRuntimeManager | null {
    return this.options.getLocalRuntime ? (this.options.getLocalRuntime() ?? null) : (this.options.localRuntime ?? null);
  }

  private async getCatalogFast(): Promise<OrchestratorCatalogSnapshot> {
    const cached = this.options.getCachedCatalog?.();
    if (cached) return cached;
    return this.options.getCatalog();
  }

  private buildPool(
    req: PlacementLeaseRequest,
    catalog: OrchestratorCatalogSnapshot,
    localHostId: string,
  ): { isCloudDirect: boolean; primaryCandidate: OrchestratorAgentSelection; pool: PoolCandidate[] } {
    const primary = req.candidates[0];
    if (!primary) {
      throw new Error("PlacementCoordinator requires at least one candidate.");
    }
    const primaryEntry =
      catalog.models.find(
        (m) =>
          m.providerId === primary.providerId &&
          m.accountId === primary.accountId &&
          m.modelId === primary.modelId,
      ) ?? null;

    if (primaryEntry?.locality === "cloud" || primary.providerId !== "api") {
      return { isCloudDirect: true, primaryCandidate: primary, pool: [] };
    }

    const targetCanonical = (req.hint.canonicalModelId ?? primaryEntry?.canonicalId ?? primary.modelId)
      .trim()
      .toLowerCase();
    const targetModelId = primary.modelId.trim().toLowerCase();
    const requiresVision = req.hint.requiresVisionInputs;
    const isVisualPipeline = primary.executionMode === "visual";
    const supportsRequiredVision = (entry: OrchestratorCatalogEntry): boolean => {
      if (!requiresVision) return true;
      if (isVisualPipeline) {
        if ((primaryEntry?.profile.visualCapabilities.length ?? 0) > 0) {
          return entry.profile.visualCapabilities.some((cap) =>
            primaryEntry!.profile.visualCapabilities.includes(cap),
          );
        }
        return entry.profile.visualCapabilities.length > 0 || entry.profile.hasVision;
      }
      return entry.profile.hasVision;
    };
    const requiresTools =
      req.hint.requiresTools !== undefined
        ? req.hint.requiresTools
        : primary.executionMode === "pure-inference" || primary.executionMode === "visual"
          ? false
          : primaryEntry?.profile.supportsTools === true ||
            primary.executionMode === "read-only" ||
            primary.executionMode === "workspace-write";
    const minContext = primaryEntry?.profile.contextWindowTokens ?? null;
    const allowOverflow = req.hint.allowCrossHostOverflow !== false;

    const pool: PoolCandidate[] = [];
    const seenAccountKey = new Set<string>();

    const addCandidate = (selection: OrchestratorAgentSelection, entry: OrchestratorCatalogEntry | null): void => {
      if (entry && (!entry.available || entry.locality === "cloud")) return;
      if (entry && !supportsRequiredVision(entry)) return;
      if (requiresTools && entry && !entry.profile.supportsTools) return;
      if (selection.providerId !== "api") return;
      const acctKey = `${selection.providerId}::${selection.accountId ?? ""}::${selection.modelId.toLowerCase()}`;
      if (seenAccountKey.has(acctKey)) return;
      seenAccountKey.add(acctKey);

      const locality: "local" | "tailnet" =
        entry?.locality === "tailnet" ||
        (Boolean(selection.accountId) &&
          selection.accountId!.startsWith("api-mesh-") &&
          selection.accountId !== "api-mesh-local")
          ? "tailnet"
          : "local";
      const isManagedLocalRuntime = Boolean(
        locality === "local" &&
          this.getLocalRuntime()?.enabled &&
          selection.accountId === "api-mesh-local",
      );
      const isMeshHostAccount =
        locality === "tailnet" ||
        selection.accountId === "api-mesh-local" ||
        selection.accountId === "api-calderon-local" ||
        (Boolean(selection.accountId) && selection.accountId!.startsWith("api-mesh-"));
      const tracksGpuTelemetry = isManagedLocalRuntime || isMeshHostAccount;
      const hostId =
        locality === "tailnet"
          ? hostIdFromAccountId(selection.accountId, localHostId)
          : tracksGpuTelemetry
            ? localHostId
            : selection.accountId
              ? `external:${selection.accountId}`
              : `external:${normalizeHostSlug(selection.modelId)}`;
      const parallelSlots = Math.max(
        1,
        entry?.profile.parallelSlots ?? (requiresVision ? 1 : 2),
      );
      const estimatedVramMiB = Math.max(
        1024,
        entry?.profile.estimatedVramMiB ?? req.hint.estimatedVramMiB ?? 8_192,
      );

      pool.push({
        selection,
        entry,
        hostId,
        locality,
        isManagedLocalRuntime,
        tracksGpuTelemetry,
        parallelSlots,
        estimatedVramMiB,
      });
    };

    // 1. Add explicitly provided candidates first.
    for (const cand of req.candidates) {
      const match =
        catalog.models.find(
          (m) =>
            m.providerId === cand.providerId &&
            m.accountId === cand.accountId &&
            m.modelId === cand.modelId,
        ) ?? null;
      addCandidate(cand, match);
    }

    // 2. Expand equivalence pool across all compatible cluster hosts when overflow is allowed.
    if (allowOverflow) {
      // Group matching catalog entries per account and pick non-duplicate/canonical-preferred match.
      const byAccount = new Map<string, OrchestratorCatalogEntry[]>();
      for (const entry of catalog.models) {
        if (entry.providerId !== "api" || entry.locality === "cloud" || !entry.available) continue;
        const entryCanon = (entry.canonicalId ?? entry.modelId).trim().toLowerCase();
        const entryModel = entry.modelId.trim().toLowerCase();
        if (entryCanon !== targetCanonical && entryModel !== targetModelId) continue;
        if (!supportsRequiredVision(entry)) continue;
        if (requiresTools && !entry.profile.supportsTools) continue;
        if (minContext && entry.profile.contextWindowTokens && entry.profile.contextWindowTokens < minContext) {
          continue;
        }
        const acct = entry.accountId ?? "";
        const list = byAccount.get(acct) ?? [];
        list.push(entry);
        byAccount.set(acct, list);
      }

      for (const list of byAccount.values()) {
        list.sort((a, b) => {
          const aExact = a.modelId.toLowerCase() === targetModelId ? 0 : 1;
          const bExact = b.modelId.toLowerCase() === targetModelId ? 0 : 1;
          if (aExact !== bExact) return aExact - bExact;
          const aDup = a.isCanonicalDuplicate ? 1 : 0;
          const bDup = b.isCanonicalDuplicate ? 1 : 0;
          return aDup - bDup;
        });
        const best = list[0];
        if (!best) continue;
        addCandidate(
          {
            ...(primary.agentKey ? { agentKey: primary.agentKey } : {}),
            providerId: best.providerId,
            accountId: best.accountId,
            modelId: best.modelId,
            ...(primary.role !== undefined ? { role: primary.role } : {}),
            ...(primary.executionMode !== undefined ? { executionMode: primary.executionMode } : {}),
            ...(primary.reasoningEffort !== undefined ? { reasoningEffort: primary.reasoningEffort } : {}),
          },
          best,
        );
      }
    }

    return { isCloudDirect: false, primaryCandidate: primary, pool };
  }

  private inferModelBackend(cand: PoolCandidate): "llama.cpp" | "transformers" {
    const localRuntime = this.getLocalRuntime();
    if (cand.isManagedLocalRuntime && localRuntime) {
      const resolved = localRuntime.resolveCatalogModel?.(cand.selection.modelId);
      if (resolved?.backend === "transformers") return "transformers";
      if (resolved?.backend === "llama.cpp") return "llama.cpp";
    }
    const idStr = `${cand.selection.modelId} ${cand.entry?.canonicalId ?? ""}`.toLowerCase();
    if (/\bcellgemma\b/.test(idStr)) return "transformers";
    return "llama.cpp";
  }

  private async maybeRefreshStalePeers(
    pool: readonly PoolCandidate[],
    hwInfo: { hosts?: OrchestratorHardwareHost[]; telemetryAgeMs?: number },
    opts: { bypassCooldown?: boolean } = {},
  ): Promise<void> {
    const now = this.now();
    const peersToProbe: RegisteredMeshPeerTarget[] = [];
    const registered = this.options.listRegisteredPeers?.() ?? [];
    let shouldRefreshLocal = false;

    if (pool.some((c) => c.locality === "local" && c.tracksGpuTelemetry)) {
      const localHost = (hwInfo.hosts ?? []).find((h) => h.locality === "local");
      const localAgeMs =
        localHost?.telemetryAgeMs ??
        (localHost?.sampledAt !== undefined ? Math.max(0, now - localHost.sampledAt) : hwInfo.telemetryAgeMs ?? Infinity);
      const localMissingGpus = !localHost || localHost.gpus.length === 0;
      const lastLocalProbe = this.lastFreshnessProbeAt.get("__local__") ?? 0;
      const cooldownOk = opts.bypassCooldown || localMissingGpus || now - lastLocalProbe >= DEFAULT_PROBE_COOLDOWN_MS;
      if (
        cooldownOk &&
        (opts.bypassCooldown ||
          localMissingGpus ||
          localAgeMs > Math.min(this.staleThresholdMs, this.localFreshnessMs))
      ) {
        this.lastFreshnessProbeAt.set("__local__", now);
        shouldRefreshLocal = true;
      }
    }

    for (const cand of pool) {
      if (cand.locality !== "tailnet") continue;
      const host = (hwInfo.hosts ?? []).find(
        (h) => h.hostId.toLowerCase() === cand.hostId.toLowerCase() || h.accountId === cand.selection.accountId,
      );
      const ageMs =
        host?.telemetryAgeMs ??
        (host?.sampledAt !== undefined ? Math.max(0, now - host.sampledAt) : 0);
      if (ageMs <= this.staleThresholdMs && !opts.bypassCooldown) continue;
      const lastProbed = this.lastFreshnessProbeAt.get(cand.hostId.toLowerCase()) ?? 0;
      if (!opts.bypassCooldown && now - lastProbed < DEFAULT_PROBE_COOLDOWN_MS) continue;
      const target = registered.find(
        (p) => p.hostId.toLowerCase() === cand.hostId.toLowerCase() || p.accountId === cand.selection.accountId,
      );
      if (target && !peersToProbe.some((p) => p.hostId === target.hostId)) {
        this.lastFreshnessProbeAt.set(cand.hostId.toLowerCase(), now);
        peersToProbe.push(target);
      }
    }

    const tasks: Promise<unknown>[] = [];
    if (shouldRefreshLocal) {
      const pollerWithLocal = this.options.fleetPoller as BoundedFleetPoller & {
        refreshLocalHardware?: (forceRefresh?: boolean) => Promise<unknown>;
      };
      if (typeof pollerWithLocal.refreshLocalHardware === "function") {
        tasks.push(pollerWithLocal.refreshLocalHardware(true).catch(() => null));
      }
    }
    for (const t of peersToProbe) {
      const pollPeerFn = this.options.fleetPoller.pollPeer.bind(this.options.fleetPoller) as (
        target: RegisteredMeshPeerTarget,
        allowHalfOpenRecovery?: boolean,
        forceRefresh?: boolean,
      ) => Promise<unknown>;
      tasks.push(pollPeerFn(t, false, true).catch(() => null));
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  private getCandidatePhysicalVramMiB(
    cand: PoolCandidate,
    hwInfo: { hosts?: OrchestratorHardwareHost[]; gpus: OrchestratorHardwareHost["gpus"] },
  ): number {
    if (!cand.tracksGpuTelemetry) {
      return 0;
    }
    const hostTelemetry =
      (hwInfo.hosts ?? []).find(
        (h) =>
          h.hostId.toLowerCase() === cand.hostId.toLowerCase() ||
          (cand.locality === "local" && h.locality === "local") ||
          (cand.selection.accountId !== null && h.accountId === cand.selection.accountId),
      ) ?? null;
    const fleetGpus = toFleetGpus(
      hostTelemetry ??
        (cand.locality === "local"
          ? {
              hostId: cand.hostId,
              hostname: cand.hostId,
              locality: "local",
              gpuCount: hwInfo.gpus.length,
              totalGpuVramMiB: hwInfo.gpus.reduce((s, g) => s + g.memoryTotalMiB, 0),
              gpus: hwInfo.gpus,
            }
          : null),
    );
    return fleetGpus.reduce((s, g) => s + g.memoryTotalMiB, 0);
  }

  private evaluateCandidate(
    cand: PoolCandidate,
    req: PlacementLeaseRequest,
    hwInfo: { hosts?: OrchestratorHardwareHost[]; gpus: OrchestratorHardwareHost["gpus"]; telemetryAgeMs?: number },
    restrictToCoolGpus: boolean,
    enforceVramHeadroom = true,
    maxPoolPhysicalVramMiB = 0,
  ): HostEvalResult {
    const now = this.now();
    const hostTelemetry = cand.tracksGpuTelemetry
      ? ((hwInfo.hosts ?? []).find(
          (h) =>
            h.hostId.toLowerCase() === cand.hostId.toLowerCase() ||
            (cand.locality === "local" && h.locality === "local") ||
            (cand.selection.accountId !== null && h.accountId === cand.selection.accountId),
        ) ?? null)
      : null;

    const fleetGpus = cand.tracksGpuTelemetry
      ? toFleetGpus(
          hostTelemetry ??
            (cand.locality === "local"
              ? {
                  hostId: cand.hostId,
                  hostname: cand.hostId,
                  locality: "local",
                  gpuCount: hwInfo.gpus.length,
                  totalGpuVramMiB: hwInfo.gpus.reduce((s, g) => s + g.memoryTotalMiB, 0),
                  gpus: hwInfo.gpus,
                }
              : null),
        )
      : [];
    const coolGpus = fleetGpus.filter((g) => g.temperatureC < this.thermalThresholdC);
    const hasCoolGpuHardware = fleetGpus.length === 0 || coolGpus.length > 0;
    const rawFreeOfGpu = (g: FleetGpuInfo): number => Math.max(0, g.memoryTotalMiB - g.memoryUsedMiB);
    const modelBackend = this.inferModelBackend(cand);
    const requiredFullHeadroom = cand.estimatedVramMiB;
    const requiredMinFitFloor =
      modelBackend === "transformers"
        ? cand.estimatedVramMiB
        : Math.min(cand.estimatedVramMiB, MIN_LLAMA_FIT_FREE_VRAM_MIB) + VRAM_SAFETY_MARGIN_MIB;
    const requiredTargetHeadroom = enforceVramHeadroom ? requiredFullHeadroom : requiredMinFitFloor;
    const placementPool = restrictToCoolGpus && fleetGpus.length > 0 ? coolGpus : fleetGpus;
    const vramSafePool = placementPool.filter((g) => rawFreeOfGpu(g) >= VRAM_SAFETY_MARGIN_MIB);
    const placementVramSafeFree = vramSafePool.reduce((s, g) => s + rawFreeOfGpu(g), 0);
    const poolHasVramHeadroom =
      fleetGpus.length === 0 ||
      (vramSafePool.length > 0 && placementVramSafeFree >= requiredFullHeadroom);
    const telemetryAgeMs =
      hostTelemetry?.telemetryAgeMs ??
      (hostTelemetry?.sampledAt !== undefined ? Math.max(0, now - hostTelemetry.sampledAt) : hwInfo.telemetryAgeMs ?? 0);
    const isStale = telemetryAgeMs > this.staleThresholdMs;
    const rttMs = hostTelemetry?.rttMs ?? (cand.locality === "local" ? 0 : 40);
    const totalFreeVram = (restrictToCoolGpus && fleetGpus.length > 0 ? coolGpus : fleetGpus).reduce(
      (sum, g) => sum + rawFreeOfGpu(g),
      0,
    );

    if (restrictToCoolGpus && fleetGpus.length > 0 && coolGpus.length === 0) {
      return {
        candidate: cand,
        hostTelemetry,
        fits: false,
        busy: false,
        hasCoolGpuHardware: false,
        hasVramHeadroom: false,
        isResident: false,
        instanceId: null,
        gpuIds: [],
        slotCap: cand.parallelSlots,
        activeSlots: 0,
        freeVramMiB: 0,
        maxTempC: Math.max(...fleetGpus.map((g) => g.temperatureC)),
        telemetryAgeMs,
        isStale,
        rttMs,
        reason: "all-gpus-hot",
      };
    }

    const leasesOnHost = [...this.activeLeases.values()].filter(
      (l) => !l.released && l.expiresAt > now && l.hostId.toLowerCase() === cand.hostId.toLowerCase(),
    );
    const canonicalKey = (req.hint.canonicalModelId ?? cand.entry?.canonicalId ?? cand.selection.modelId)
      .trim()
      .toLowerCase();

    // Case A: Managed LocalRuntimeManager host (inspect ALL matching resident instances per M1 Challenger Guardrail)
    const rt = this.getLocalRuntime();
    if (cand.isManagedLocalRuntime && rt) {
      const matchingInstances = rt.listMatchingResidentInstances(cand.selection.modelId, {
        minContextLength: cand.entry?.profile.contextWindowTokens ?? undefined,
        includeStarting: true,
      });

      interface RankedInst {
        inst: ResidentInstanceSnapshot;
        effectiveActive: number;
        slotCap: number;
        maxTempC: number;
        isCool: boolean;
      }
      const gpuKeyOf = (ids: readonly number[]): string => [...ids].sort((a, b) => a - b).join(",");
      const rankedResident: RankedInst[] = [];
      for (const inst of matchingInstances) {
        const instGpuKey = gpuKeyOf(inst.gpuIds);
        const leasesOnInst = leasesOnHost.filter((l) => l.instanceId === inst.instanceId);
        const unassignedOnInst = leasesOnHost.filter(
          (l) => !l.instanceId && l.canonicalKey === canonicalKey && gpuKeyOf(l.gpuIds) === instGpuKey,
        );
        const activeVisionOnInst =
          leasesOnInst.filter((l) => l.requiresVisionInputs).length +
          unassignedOnInst.filter((l) => l.requiresVisionInputs).length;
        const effectiveActive = Math.max(inst.activeRequests, leasesOnInst.length + unassignedOnInst.length);
        const slotCap = Math.max(1, inst.parallelSlots);
        const visionBlocked = activeVisionOnInst > 0 || (req.hint.requiresVisionInputs && effectiveActive > 0);
        if (visionBlocked || effectiveActive >= slotCap) continue;

        const maxTemp = maxTempForGpuIds(fleetGpus, inst.gpuIds);
        const isCool = maxTemp < this.thermalThresholdC;
        if (restrictToCoolGpus && fleetGpus.length > 0 && !isCool) continue;

        rankedResident.push({ inst, effectiveActive, slotCap, maxTempC: maxTemp, isCool });
      }

      rankedResident.sort((a, b) => {
        if (a.isCool !== b.isCool) return a.isCool ? -1 : 1;
        const aBusy = a.effectiveActive / a.slotCap;
        const bBusy = b.effectiveActive / b.slotCap;
        if (aBusy !== bBusy) return aBusy - bBusy;
        if (a.maxTempC !== b.maxTempC) return a.maxTempC - b.maxTempC;
        return b.inst.lastUsedAt - a.inst.lastUsedAt;
      });

      const bestInst = rankedResident[0];
      if (bestInst) {
        return {
          candidate: cand,
          hostTelemetry,
          fits: true,
          busy: false,
          hasCoolGpuHardware,
          hasVramHeadroom: true,
          isResident: true,
          instanceId: bestInst.inst.instanceId,
          gpuIds: [...bestInst.inst.gpuIds],
          slotCap: bestInst.slotCap,
          activeSlots: bestInst.effectiveActive,
          freeVramMiB: totalFreeVram,
          maxTempC: bestInst.maxTempC,
          telemetryAgeMs,
          isStale,
          rttMs,
          reason: "resident-slot",
        };
      }

      // Share pending cold-start loads of the same canonical model on this host up to parallelSlots
      // before attempting scale-out or falling back to vram-safety-margin / queuing.
      const residentGpuKeys = new Set(matchingInstances.map((inst) => gpuKeyOf(inst.gpuIds)));
      const pendingSameModelLeases = leasesOnHost.filter(
        (l) => !l.instanceId && l.canonicalKey === canonicalKey && !residentGpuKeys.has(gpuKeyOf(l.gpuIds)),
      );
      if (pendingSameModelLeases.length > 0) {
        const slotCap = req.hint.requiresVisionInputs ? 1 : Math.max(1, cand.parallelSlots);
        const pendingByGpuGroup = new Map<string, ActiveLeaseRecord[]>();
        for (const l of pendingSameModelLeases) {
          const gk = gpuKeyOf(l.gpuIds);
          const group = pendingByGpuGroup.get(gk) ?? [];
          group.push(l);
          pendingByGpuGroup.set(gk, group);
        }
        for (const group of pendingByGpuGroup.values()) {
          const activeVisionInGroup = group.filter((l) => l.requiresVisionInputs).length;
          const groupBusy =
            activeVisionInGroup > 0 ||
            (req.hint.requiresVisionInputs && group.length > 0) ||
            group.length >= slotCap;
          if (groupBusy) continue;
          const rep = group[0]!;
          const maxTemp = maxTempForGpuIds(fleetGpus, rep.gpuIds);
          const isCool = !restrictToCoolGpus || fleetGpus.length === 0 || maxTemp < this.thermalThresholdC;
          if (!isCool) continue;
          return {
            candidate: cand,
            hostTelemetry,
            fits: true,
            busy: false,
            hasCoolGpuHardware,
            hasVramHeadroom: true,
            isResident: false,
            instanceId: null,
            gpuIds: [...rep.gpuIds],
            slotCap,
            activeSlots: group.length,
            freeVramMiB: totalFreeVram,
            maxTempC: maxTemp,
            telemetryAgeMs,
            isStale,
            rttMs,
            reason: "shared-pending-load",
          };
        }
      }

      // Guardrail 1b: Fall through to planGpuPlacement multi-instance scale-out (and idle-model eviction)
      // on cool GPUs before queueing. Merge active leases into matching runtime instances first so idle
      // instances with 0 active requests/leases can be evicted while leased instances remain protected.
      const allRuntimeInsts = rt.listInstances();
      const matchedLeaseIds = new Set<string>();
      const effectiveRuntimeInsts = allRuntimeInsts.map((ri) => {
        const riGpuKey = gpuKeyOf(ri.gpuIds);
        const matchingLeases = leasesOnHost.filter((l) => {
          if (l.instanceId) return l.instanceId === ri.instanceId;
          return (
            gpuKeyOf(l.gpuIds) === riGpuKey &&
            (ri.canonicalId.toLowerCase() === l.canonicalKey ||
              ri.modelId.toLowerCase() === l.canonicalKey ||
              ri.aliases.some((a) => a.toLowerCase() === l.canonicalKey))
          );
        });
        for (const ml of matchingLeases) matchedLeaseIds.add(ml.leaseId);
        const mergedActive = Math.max(ri.activeRequests, matchingLeases.length);
        return mergedActive !== ri.activeRequests ? { ...ri, activeRequests: mergedActive } : ri;
      });

      const syntheticByModelGpu = new Map<
        string,
        {
          instanceId: string;
          gpuIds: number[];
          activeRequests: number;
          lastUsedAt: number;
          estimatedVramMiB: number;
          status: "starting";
        }
      >();
      for (const l of leasesOnHost) {
        if (matchedLeaseIds.has(l.leaseId)) continue;
        const dedupKey = `${l.canonicalKey}::${gpuKeyOf(l.gpuIds)}`;
        const existing = syntheticByModelGpu.get(dedupKey);
        if (existing) {
          existing.activeRequests += 1;
        } else {
          syntheticByModelGpu.set(dedupKey, {
            instanceId: `lease:${l.canonicalKey}:${gpuKeyOf(l.gpuIds)}`,
            gpuIds: [...l.gpuIds],
            activeRequests: 1,
            lastUsedAt: now,
            estimatedVramMiB: l.estimatedVramMiB,
            status: "starting",
          });
        }
      }
      const syntheticExtra = [...syntheticByModelGpu.values()];
      const combinedResident = [...effectiveRuntimeInsts, ...syntheticExtra];

      const idleReclaimableOnGpu = (gpuIdx: number): number =>
        effectiveRuntimeInsts
          .filter(
            (inst) =>
              inst.status !== "starting" &&
              inst.activeRequests === 0 &&
              inst.gpuIds.includes(gpuIdx),
          )
          .reduce((sum, inst) => sum + inst.estimatedVramMiB, 0);

      const evictCapablePool = placementPool.filter(
        (g) => Math.min(g.memoryTotalMiB, rawFreeOfGpu(g) + idleReclaimableOnGpu(g.index)) >= VRAM_SAFETY_MARGIN_MIB,
      );

      if (fleetGpus.length > 0 && vramSafePool.length === 0 && evictCapablePool.length === 0) {
        return {
          candidate: cand,
          hostTelemetry,
          fits: false,
          busy: false,
          hasCoolGpuHardware,
          hasVramHeadroom: false,
          isResident: false,
          instanceId: null,
          gpuIds: [],
          slotCap: cand.parallelSlots,
          activeSlots: cand.parallelSlots,
          freeVramMiB: totalFreeVram,
          maxTempC: Math.max(...fleetGpus.map((g) => g.temperatureC)),
          telemetryAgeMs,
          isStale,
          rttMs,
          reason: "vram-safety-margin",
        };
      }

      const synthModel = syntheticModelSpec({
        estimatedVramMiB: cand.estimatedVramMiB,
        hasVision: cand.entry?.profile.hasVision ?? req.hint.requiresVisionInputs,
        contextLength: cand.entry?.profile.contextWindowTokens ?? 32_768,
        isMoe: cand.entry?.profile.isMoe,
        backend: modelBackend,
      });
      const cohostPolicy = rt.getConfig().cohostPolicy;

      const evaluatePlanEffectiveFree = (p: ReturnType<typeof planGpuPlacement>, pool: readonly FleetGpuInfo[]): number => {
        const rawSum = p.gpuIds.reduce((sum, gid) => {
          const g = pool.find((item) => item.index === gid);
          return sum + (g ? rawFreeOfGpu(g) : 0);
        }, 0);
        const physicalSum = p.gpuIds.reduce((sum, gid) => {
          const g = pool.find((item) => item.index === gid);
          return sum + (g ? g.memoryTotalMiB : 0);
        }, 0);
        const evictedReclaim = effectiveRuntimeInsts
          .filter((ri) => p.evictIds.includes(ri.instanceId))
          .reduce((sum, ri) => sum + ri.estimatedVramMiB, 0);
        return Math.min(physicalSum, rawSum + evictedReclaim);
      };

      let activePool = vramSafePool;
      let plan =
        vramSafePool.length > 0
          ? planGpuPlacement({
              model: synthModel,
              gpus: vramSafePool,
              resident: combinedResident,
              cohostPolicy,
              keepExisting: true,
              maxTemperatureC: this.thermalThresholdC,
              estimatedVramMiBOverride: cand.estimatedVramMiB,
            })
          : null;

      if (
        enforceVramHeadroom &&
        poolHasVramHeadroom &&
        vramSafePool.length >= 2 &&
        plan &&
        !plan.conflictReason &&
        evaluatePlanEffectiveFree(plan, vramSafePool) < requiredFullHeadroom
      ) {
        const multiSpanPlan = planGpuPlacement({
          model: synthModel,
          gpus: vramSafePool,
          resident: combinedResident,
          cohostPolicy: "prefer-speed",
          keepExisting: true,
          maxTemperatureC: this.thermalThresholdC,
          estimatedVramMiBOverride: cand.estimatedVramMiB,
        });
        if (
          !multiSpanPlan.conflictReason &&
          multiSpanPlan.gpuIds.length > 1 &&
          evaluatePlanEffectiveFree(multiSpanPlan, vramSafePool) >= requiredFullHeadroom
        ) {
          plan = multiSpanPlan;
        }
      }

      const keepRawFree = plan ? evaluatePlanEffectiveFree(plan, vramSafePool) : 0;
      const shouldTryEvict =
        evictCapablePool.length > 0 &&
        (!plan ||
          Boolean(plan.conflictReason) ||
          plan.gpuIds.length === 0 ||
          keepRawFree < requiredTargetHeadroom);

      if (shouldTryEvict) {
        const evictPlan = planGpuPlacement({
          model: synthModel,
          gpus: evictCapablePool,
          resident: combinedResident,
          cohostPolicy,
          keepExisting: false,
          maxTemperatureC: this.thermalThresholdC,
          estimatedVramMiBOverride: cand.estimatedVramMiB,
        });
        if (!evictPlan.conflictReason && evictPlan.gpuIds.length > 0) {
          plan = evictPlan;
          activePool = evictCapablePool;
        } else if (!plan) {
          plan = evictPlan;
          activePool = evictCapablePool;
        }
      }

      const coolTotalPhysical = coolGpus.reduce((s, g) => s + g.memoryTotalMiB, 0);
      const oversizedUndersizedInPass2 =
        !enforceVramHeadroom &&
        fleetGpus.length > 0 &&
        cand.estimatedVramMiB > 24_576 &&
        maxPoolPhysicalVramMiB >= Math.min(cand.estimatedVramMiB, 16_384) &&
        coolTotalPhysical < Math.min(cand.estimatedVramMiB * 0.65, 16_384);
      const coolInsufficientForOversized =
        restrictToCoolGpus &&
        coolGpus.length < fleetGpus.length &&
        coolTotalPhysical < cand.estimatedVramMiB;
      const chosenEffectiveFree = plan ? evaluatePlanEffectiveFree(plan, activePool) : 0;
      const effectivePoolHeadroom =
        fleetGpus.length === 0 ||
        evictCapablePool.reduce(
          (s, g) => s + Math.min(g.memoryTotalMiB, rawFreeOfGpu(g) + idleReclaimableOnGpu(g.index)),
          0,
        ) >= requiredFullHeadroom;
      const hasVramHeadroom =
        !oversizedUndersizedInPass2 &&
        (fleetGpus.length === 0 ||
          (plan && !plan.conflictReason && !coolInsufficientForOversized
            ? plan.gpuIds.length > 0 && chosenEffectiveFree >= requiredFullHeadroom
            : poolHasVramHeadroom || effectivePoolHeadroom));
      const vramInsufficient =
        fleetGpus.length > 0 && chosenEffectiveFree < requiredTargetHeadroom;
      const missingGpuAssignment = fleetGpus.length > 0 && (!plan || plan.gpuIds.length === 0);

      if (
        plan &&
        !plan.conflictReason &&
        !coolInsufficientForOversized &&
        !oversizedUndersizedInPass2 &&
        !vramInsufficient &&
        !missingGpuAssignment
      ) {
        return {
          candidate: cand,
          hostTelemetry,
          fits: true,
          busy: false,
          hasCoolGpuHardware,
          hasVramHeadroom,
          isResident: false,
          instanceId: null,
          gpuIds: [...plan.gpuIds],
          slotCap: cand.parallelSlots,
          activeSlots: 0,
          freeVramMiB: totalFreeVram,
          maxTempC: maxTempForGpuIds(fleetGpus, plan.gpuIds),
          telemetryAgeMs,
          isStale,
          rttMs,
          reason: "scale-out",
        };
      }

      return {
        candidate: cand,
        hostTelemetry,
        fits: false,
        busy: Boolean(plan?.conflictReason),
        hasCoolGpuHardware,
        hasVramHeadroom,
        isResident: false,
        instanceId: null,
        gpuIds: [],
        slotCap: cand.parallelSlots,
        activeSlots: cand.parallelSlots,
        freeVramMiB: totalFreeVram,
        maxTempC: fleetGpus.length > 0 ? Math.max(...fleetGpus.map((g) => g.temperatureC)) : 0,
        telemetryAgeMs,
        isStale,
        rttMs,
        reason: coolInsufficientForOversized
          ? "cool-insufficient-oversized"
          : oversizedUndersizedInPass2
            ? "insufficient-free-vram"
            : (plan?.conflictReason ?? (vramInsufficient ? "insufficient-free-vram" : "runtime-slots-busy")),
      };
    }

    // Case B: External / OpenAI / Tailnet Peer host
    const peerResidentInstances = hostTelemetry?.residentInstances ?? [];
    const matchKeys = new Set(
      [canonicalKey, cand.selection.modelId, cand.entry?.canonicalId ?? null, cand.entry?.aliasFor ?? null]
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => v.trim().toLowerCase()),
    );
    const reqCtxTokens = cand.entry?.profile.contextWindowTokens ?? null;
    const matchesPeerInstance = (inst: NonNullable<OrchestratorHardwareHost["residentInstances"]>[number]): boolean => {
      if (inst.status === "stopping") return false;
      const idMatch =
        matchKeys.has(inst.modelId.toLowerCase()) ||
        (typeof inst.canonicalId === "string" && matchKeys.has(inst.canonicalId.toLowerCase())) ||
        (inst.aliases ?? []).some((a) => matchKeys.has(a.toLowerCase()));
      if (!idMatch) return false;
      if (reqCtxTokens && reqCtxTokens > 0 && (inst.effectiveContextLength > 0 || inst.requestedContextLength > 0)) {
        // Honor --fit on shrunk effectiveContextLength when the instance was requested at >= reqCtxTokens.
        return inst.effectiveContextLength >= reqCtxTokens || inst.requestedContextLength >= reqCtxTokens;
      }
      return true;
    };
    const gpuKeyOf = (ids: readonly number[]): string =>
      [...ids].sort((a, b) => a - b).join(",");
    const matchingPeerInsts = peerResidentInstances.filter(matchesPeerInstance);

    const slotCap = req.hint.requiresVisionInputs ? 1 : Math.max(1, cand.parallelSlots);
    const leasesOnModel = leasesOnHost.filter((l) => l.canonicalKey === canonicalKey);
    const activeVisionOnModel = leasesOnModel.filter((l) => l.requiresVisionInputs).length;
    const slotsBusy =
      activeVisionOnModel > 0 ||
      (req.hint.requiresVisionInputs && leasesOnModel.length > 0) ||
      leasesOnModel.length >= slotCap;

    if (matchingPeerInsts.length > 0) {
      const rankedPeerResident = matchingPeerInsts
        .map((inst, idx) => {
          const instGpuKey = gpuKeyOf(inst.gpuIds);
          const matchingLeases = leasesOnHost.filter(
            (l) => l.canonicalKey === canonicalKey && (inst.gpuIds.length === 0 || gpuKeyOf(l.gpuIds) === instGpuKey),
          );
          const instSlotCap = req.hint.requiresVisionInputs
            ? 1
            : Math.max(1, inst.parallelSlots || cand.parallelSlots);
          const effectiveActive = Math.max(inst.activeRequests, matchingLeases.length);
          const activeVision = matchingLeases.filter((l) => l.requiresVisionInputs).length;
          const slotBlocked =
            activeVision > 0 ||
            (req.hint.requiresVisionInputs && effectiveActive > 0) ||
            effectiveActive >= instSlotCap;
          const maxTempC =
            inst.gpuIds.length > 0 ? maxTempForGpuIds(fleetGpus, inst.gpuIds) : 0;
          const cool =
            !restrictToCoolGpus ||
            fleetGpus.length === 0 ||
            inst.gpuIds.length === 0 ||
            maxTempC < this.thermalThresholdC;
          return { inst, idx, instSlotCap, effectiveActive, slotBlocked, maxTempC, cool };
        })
        .filter((entry) => !entry.slotBlocked && entry.cool)
        .sort((a, b) => {
          if (a.inst.status !== b.inst.status) return a.inst.status === "ready" ? -1 : 1;
          const aLoad = a.effectiveActive / a.instSlotCap;
          const bLoad = b.effectiveActive / b.instSlotCap;
          if (aLoad !== bLoad) return aLoad - bLoad;
          return a.maxTempC - b.maxTempC;
        });

      const bestPeerInst = rankedPeerResident[0];
      if (bestPeerInst) {
        // Warm peer reuse: weights are already loaded in peer VRAM, so extra load VRAM cost is 0 MiB
        // and we grant a slot lease up to parallelSlots without rejecting on vram-safety-margin.
        return {
          candidate: cand,
          hostTelemetry,
          fits: true,
          busy: false,
          hasCoolGpuHardware,
          hasVramHeadroom: true,
          isResident: true,
          instanceId: `peer:${cand.hostId}:${bestPeerInst.idx}:${bestPeerInst.inst.modelId}`,
          gpuIds: [...bestPeerInst.inst.gpuIds],
          slotCap: bestPeerInst.instSlotCap,
          activeSlots: bestPeerInst.effectiveActive,
          freeVramMiB: totalFreeVram,
          maxTempC: bestPeerInst.maxTempC,
          telemetryAgeMs,
          isStale,
          rttMs,
          reason: "resident-slot",
        };
      }
      if (slotsBusy) {
        return {
          candidate: cand,
          hostTelemetry,
          fits: false,
          busy: true,
          hasCoolGpuHardware,
          hasVramHeadroom: true,
          isResident: true,
          instanceId: null,
          gpuIds: [],
          slotCap,
          activeSlots: leasesOnModel.length,
          freeVramMiB: totalFreeVram,
          maxTempC: fleetGpus.length > 0 ? Math.min(...fleetGpus.map((g) => g.temperatureC)) : 0,
          telemetryAgeMs,
          isStale,
          rttMs,
          reason: "slots-saturated",
        };
      }
    }

    if (slotsBusy) {
      return {
        candidate: cand,
        hostTelemetry,
        fits: false,
        busy: true,
        hasCoolGpuHardware,
        hasVramHeadroom: poolHasVramHeadroom,
        isResident: leasesOnModel.length > 0,
        instanceId: null,
        gpuIds: [],
        slotCap,
        activeSlots: leasesOnModel.length,
        freeVramMiB: totalFreeVram,
        maxTempC: fleetGpus.length > 0 ? Math.min(...fleetGpus.map((g) => g.temperatureC)) : 0,
        telemetryAgeMs,
        isStale,
        rttMs,
        reason: "slots-saturated",
      };
    }

    if (fleetGpus.length === 0) {
      return {
        candidate: cand,
        hostTelemetry,
        fits: true,
        busy: false,
        hasCoolGpuHardware: true,
        hasVramHeadroom: true,
        isResident: leasesOnModel.length > 0,
        instanceId: null,
        gpuIds: [],
        slotCap,
        activeSlots: leasesOnModel.length,
        freeVramMiB: 0,
        maxTempC: 0,
        telemetryAgeMs,
        isStale,
        rttMs,
        reason: "slot-only",
      };
    }

    // If same model already has an active lease on this host, reuse its GPUs if cool
    if (leasesOnModel.length > 0) {
      const existingCool = leasesOnModel.find((l) => {
        if (!restrictToCoolGpus) return true;
        return maxTempForGpuIds(fleetGpus, l.gpuIds) < this.thermalThresholdC;
      });
      if (existingCool) {
        return {
          candidate: cand,
          hostTelemetry,
          fits: true,
          busy: false,
          hasCoolGpuHardware,
          hasVramHeadroom: true,
          isResident: true,
          instanceId: null,
          gpuIds: [...existingCool.gpuIds],
          slotCap,
          activeSlots: leasesOnModel.length,
          freeVramMiB: totalFreeVram,
          maxTempC: maxTempForGpuIds(fleetGpus, existingCool.gpuIds),
          telemetryAgeMs,
          isStale,
          rttMs,
          reason: "shared-model-slot",
        };
      }
    }

    // Account for peer resident instances (idle evictable vs active busy) alongside coordinator leases.
    const defaultPeerGpus = fleetGpus.length > 0 ? [fleetGpus[0]!.index] : [];
    const matchedLeaseIds = new Set<string>();
    const peerResidentEntries = peerResidentInstances
      .filter((inst) => inst.status !== "stopping")
      .map((inst, idx) => {
        const instGpus = inst.gpuIds.length > 0 ? [...inst.gpuIds] : defaultPeerGpus;
        const instGpuKey = gpuKeyOf(instGpus);
        const instKeys = new Set(
          [inst.modelId, inst.canonicalId ?? null, ...(inst.aliases ?? [])]
            .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
            .map((v) => v.trim().toLowerCase()),
        );
        const matchingLeases = leasesOnHost.filter((l) => {
          if (instKeys.has(l.canonicalKey)) return true;
          return instGpuKey.length > 0 && gpuKeyOf(l.gpuIds) === instGpuKey;
        });
        for (const ml of matchingLeases) matchedLeaseIds.add(ml.leaseId);
        const effectiveActive = Math.max(inst.activeRequests, matchingLeases.length);
        return {
          instanceId: `peer-inst:${idx}:${inst.modelId}`,
          gpuIds: instGpus,
          activeRequests: effectiveActive,
          lastUsedAt: 0,
          estimatedVramMiB: Math.max(0, inst.estimatedVramMiB),
          status: inst.status as "starting" | "ready" | "stopping",
        };
      });

    // Deduplicate other active coordinator leases not already covered by a reported peer resident instance
    const residentByModel = new Map<
      string,
      {
        instanceId: string;
        gpuIds: number[];
        activeRequests: number;
        lastUsedAt: number;
        estimatedVramMiB: number;
        status: "starting" | "ready" | "stopping";
      }
    >();
    for (const l of leasesOnHost) {
      if (l.canonicalKey === canonicalKey || matchedLeaseIds.has(l.leaseId)) continue;
      if (!residentByModel.has(l.canonicalKey)) {
        residentByModel.set(l.canonicalKey, {
          instanceId: `model:${l.canonicalKey}`,
          gpuIds: [...l.gpuIds],
          activeRequests: 1,
          lastUsedAt: now,
          estimatedVramMiB: l.estimatedVramMiB,
          status: "starting",
        });
      }
    }
    const residentValues = [...peerResidentEntries, ...residentByModel.values()];

    const idleReclaimableOnGpu = (gpuIdx: number): number =>
      peerResidentEntries
        .filter((inst) => inst.status === "ready" && inst.activeRequests === 0 && inst.gpuIds.includes(gpuIdx))
        .reduce((sum, inst) => {
          const shareCount = Math.max(1, inst.gpuIds.length);
          return sum + Math.floor(inst.estimatedVramMiB / shareCount);
        }, 0);

    const effectiveFreeOfGpu = (g: FleetGpuInfo): number =>
      Math.min(g.memoryTotalMiB, rawFreeOfGpu(g) + idleReclaimableOnGpu(g.index));

    const evictCapablePool = placementPool.filter(
      (g) => effectiveFreeOfGpu(g) >= VRAM_SAFETY_MARGIN_MIB,
    );
    const recoverablePeerVramMiB = placementPool.reduce((sum, g) => sum + effectiveFreeOfGpu(g), 0);

    if (vramSafePool.length === 0 && evictCapablePool.length === 0) {
      return {
        candidate: cand,
        hostTelemetry,
        fits: false,
        busy: false,
        hasCoolGpuHardware,
        hasVramHeadroom: false,
        isResident: false,
        instanceId: null,
        gpuIds: [],
        slotCap,
        activeSlots: leasesOnModel.length,
        freeVramMiB: Math.max(totalFreeVram, recoverablePeerVramMiB),
        maxTempC: Math.max(...fleetGpus.map((g) => g.temperatureC)),
        telemetryAgeMs,
        isStale,
        rttMs,
        reason: "vram-safety-margin",
      };
    }

    const synthSpec = syntheticModelSpec({
      estimatedVramMiB: cand.estimatedVramMiB,
      hasVision: cand.entry?.profile.hasVision ?? req.hint.requiresVisionInputs,
      contextLength: cand.entry?.profile.contextWindowTokens ?? 32_768,
      isMoe: cand.entry?.profile.isMoe,
      backend: modelBackend,
    });

    const computeChosenAvailableFree = (
      gpuIds: readonly number[],
      pool: readonly FleetGpuInfo[],
      evictIds: readonly string[],
    ): number => {
      const chosenRawFree = gpuIds.reduce((sum, gid) => {
        const g = pool.find((item) => item.index === gid);
        return sum + (g ? rawFreeOfGpu(g) : 0);
      }, 0);
      const physicalSum = gpuIds.reduce((sum, gid) => {
        const g = pool.find((item) => item.index === gid);
        return sum + (g ? g.memoryTotalMiB : 0);
      }, 0);
      const reclaimedFromEvict = peerResidentEntries
        .filter((inst) => evictIds.includes(inst.instanceId))
        .reduce((sum, inst) => {
          const overlap = inst.gpuIds.filter((gid) => gpuIds.includes(gid)).length;
          if (overlap === 0 || inst.gpuIds.length === 0) return sum;
          return sum + Math.floor((inst.estimatedVramMiB * overlap) / inst.gpuIds.length);
        }, 0);
      const reservedUnreclaimedActive = residentValues.reduce((sum, res) => {
        if (evictIds.includes(res.instanceId)) return sum;
        // Peer instances already occupying physical GPU memory are accounted for in rawFreeOfGpu
        if (res.instanceId.startsWith("peer-inst:")) return sum;
        const overlap = res.gpuIds.filter((gid) => gpuIds.includes(gid)).length;
        if (overlap === 0 || res.gpuIds.length === 0) return sum;
        return sum + Math.ceil((res.estimatedVramMiB * overlap) / res.gpuIds.length);
      }, 0);
      return Math.min(physicalSum, Math.max(0, chosenRawFree + reclaimedFromEvict - reservedUnreclaimedActive));
    };

    let activePool = vramSafePool.length > 0 ? vramSafePool : evictCapablePool;
    let plan = planGpuPlacement({
      model: synthSpec,
      gpus: activePool,
      resident: residentValues,
      cohostPolicy: "auto",
      keepExisting: true,
      maxTemperatureC: this.thermalThresholdC,
      estimatedVramMiBOverride: cand.estimatedVramMiB,
    });

    if (
      evictCapablePool.length > 0 &&
      (Boolean(plan.conflictReason) ||
        plan.gpuIds.length === 0 ||
        computeChosenAvailableFree(plan.gpuIds, activePool, plan.evictIds) < requiredTargetHeadroom)
    ) {
      const evictPlan = planGpuPlacement({
        model: synthSpec,
        gpus: evictCapablePool,
        resident: residentValues,
        cohostPolicy: "auto",
        keepExisting: false,
        maxTemperatureC: this.thermalThresholdC,
        estimatedVramMiBOverride: cand.estimatedVramMiB,
      });
      if (
        !evictPlan.conflictReason &&
        evictPlan.gpuIds.length > 0 &&
        computeChosenAvailableFree(evictPlan.gpuIds, evictCapablePool, evictPlan.evictIds) >= requiredTargetHeadroom
      ) {
        activePool = evictCapablePool;
        plan = evictPlan;
      } else if (vramSafePool.length === 0) {
        activePool = evictCapablePool;
        plan = evictPlan;
      }
    }

    if (
      enforceVramHeadroom &&
      (poolHasVramHeadroom || recoverablePeerVramMiB >= requiredFullHeadroom) &&
      activePool.length >= 2 &&
      !plan.conflictReason &&
      computeChosenAvailableFree(plan.gpuIds, activePool, plan.evictIds) < requiredFullHeadroom
    ) {
      const multiSpanPlan = planGpuPlacement({
        model: synthSpec,
        gpus: activePool,
        resident: residentValues,
        cohostPolicy: "prefer-speed",
        keepExisting: true,
        maxTemperatureC: this.thermalThresholdC,
        estimatedVramMiBOverride: cand.estimatedVramMiB,
      });
      if (
        !multiSpanPlan.conflictReason &&
        multiSpanPlan.gpuIds.length > 1 &&
        computeChosenAvailableFree(multiSpanPlan.gpuIds, activePool, multiSpanPlan.evictIds) >= requiredFullHeadroom
      ) {
        plan = multiSpanPlan;
      }
    }

    const coolTotalPhysical = coolGpus.reduce((s, g) => s + g.memoryTotalMiB, 0);
    const oversizedUndersizedInPass2 =
      !enforceVramHeadroom &&
      fleetGpus.length > 0 &&
      cand.estimatedVramMiB > 24_576 &&
      maxPoolPhysicalVramMiB >= Math.min(cand.estimatedVramMiB, 16_384) &&
      coolTotalPhysical < Math.min(cand.estimatedVramMiB * 0.65, 16_384);
    const coolInsufficientForOversized =
      restrictToCoolGpus &&
      coolGpus.length < fleetGpus.length &&
      coolTotalPhysical < cand.estimatedVramMiB;
    const chosenAvailableFree = computeChosenAvailableFree(plan.gpuIds, activePool, plan.evictIds);
    const hasVramHeadroom =
      !oversizedUndersizedInPass2 &&
      (!plan.conflictReason && !coolInsufficientForOversized
        ? plan.gpuIds.length > 0 && chosenAvailableFree >= requiredFullHeadroom
        : poolHasVramHeadroom || recoverablePeerVramMiB >= requiredFullHeadroom);
    const vramInsufficient = chosenAvailableFree < requiredTargetHeadroom;
    const missingGpuAssignment = plan.gpuIds.length === 0;
    const hasActivePeerContention =
      peerResidentEntries.some((e) => e.activeRequests > 0 || e.status === "starting") ||
      leasesOnHost.length > 0;
    const peerBusy =
      Boolean(plan.blockedByStarting) ||
      (hasActivePeerContention &&
        (Boolean(plan.conflictReason) || vramInsufficient || missingGpuAssignment) &&
        coolTotalPhysical >= requiredTargetHeadroom);

    if (
      !plan.conflictReason &&
      !coolInsufficientForOversized &&
      !oversizedUndersizedInPass2 &&
      !vramInsufficient &&
      !missingGpuAssignment
    ) {
      return {
        candidate: cand,
        hostTelemetry,
        fits: true,
        busy: false,
        hasCoolGpuHardware,
        hasVramHeadroom,
        isResident: false,
        instanceId: null,
        gpuIds: [...plan.gpuIds],
        slotCap,
        activeSlots: leasesOnModel.length,
        freeVramMiB: Math.max(totalFreeVram, chosenAvailableFree),
        maxTempC: maxTempForGpuIds(fleetGpus, plan.gpuIds),
        telemetryAgeMs,
        isStale,
        rttMs,
        reason:
          plan.evictIds.length > 0
            ? "evict-idle"
            : plan.gpuIds.length > 1
              ? "multi-gpu-span"
              : "single-gpu-fit",
      };
    }

    return {
      candidate: cand,
      hostTelemetry,
      fits: false,
      busy: peerBusy,
      hasCoolGpuHardware,
      hasVramHeadroom,
      isResident: false,
      instanceId: null,
      gpuIds: [],
      slotCap,
      activeSlots: leasesOnModel.length,
      freeVramMiB: Math.max(totalFreeVram, recoverablePeerVramMiB),
      maxTempC: Math.max(...fleetGpus.map((g) => g.temperatureC)),
      telemetryAgeMs,
      isStale,
      rttMs,
      reason: coolInsufficientForOversized
        ? "cool-insufficient-oversized"
        : oversizedUndersizedInPass2
          ? "insufficient-free-vram"
          : (plan.conflictReason ?? (peerBusy ? "active-peer-busy" : vramInsufficient ? "insufficient-free-vram" : "vram-busy")),
    };
  }

  private scoreEval(ev: HostEvalResult): number {
    const residentWarmBonus = ev.isResident ? 250 : 0;
    const freeVramScore = Math.min(200, ev.freeVramMiB / 200);
    const slotHeadroom = 50 * ((ev.slotCap - ev.activeSlots) / Math.max(1, ev.slotCap));
    const thermalPenalty = ev.maxTempC >= this.thermalThresholdC ? 300 : Math.max(0, ev.maxTempC - 60) * 1.5;
    const stalenessPenalty = ev.isStale ? 150 : 0;
    const rttPenalty = ev.rttMs * 0.25;
    return residentWarmBonus + freeVramScore + slotHeadroom - thermalPenalty - stalenessPenalty - rttPenalty;
  }

  async tryAcquireLease(req: PlacementLeaseRequest): Promise<PlacementLeaseGrant | null> {
    return this.acquireLeaseInternal(req, false);
  }

  async acquireLease(req: PlacementLeaseRequest): Promise<PlacementLeaseGrant> {
    const grant = await this.acquireLeaseInternal(req, true);
    if (!grant) {
      throw new Error(
        `Timed out waiting for placement slot for "${req.hint.canonicalModelId ?? req.candidates[0]?.modelId ?? "unknown"}".`,
      );
    }
    return grant;
  }

  private async acquireLeaseInternal(
    req: PlacementLeaseRequest,
    waitForSlot: boolean,
  ): Promise<PlacementLeaseGrant | null> {
    if (this.closed) {
      throw new Error("PlacementCoordinator is closed.");
    }
    if (req.signal?.aborted) {
      throw new Error("Placement request cancelled.");
    }

    const deadline = this.now() + Math.max(500, req.timeoutMs);
    const catalog = await this.getCatalogFast();
    const hwBaseline = this.options.fleetPoller.getClusterHardwareInfo();
    const localHostId =
      hwBaseline.hosts?.find((h) => h.locality === "local")?.hostId ??
      normalizeHostSlug(os.hostname() || "local");

    const { isCloudDirect, primaryCandidate, pool } = this.buildPool(req, catalog, localHostId);
    if (isCloudDirect) {
      const tStart = performance.now();
      const cloudHostId = primaryCandidate.accountId ? `cloud:${primaryCandidate.accountId}` : "cloud";
      const overheadMs = Number(Math.max(0, performance.now() - tStart).toFixed(3));
      return {
        leaseId: `lease-${randomUUID().slice(0, 12)}`,
        selected: primaryCandidate,
        hostId: cloudHostId,
        gpuIds: [],
        placementReason: "cloud-direct",
        decisionOverheadMs: overheadMs,
        release: async () => undefined,
      };
    }

    const excludeHosts = new Set((req.excludeHostIds ?? []).map((h) => h.toLowerCase()));
    const excludeAccounts = new Set(
      (req.excludeAccountIds ?? []).filter((a): a is string => typeof a === "string" && a.length > 0),
    );

    const filterEligible = (hosts: OrchestratorHardwareHost[] | undefined): PoolCandidate[] =>
      pool.filter((cand) => {
        if (excludeHosts.has(cand.hostId.toLowerCase())) return false;
        if (cand.selection.accountId && excludeAccounts.has(cand.selection.accountId)) return false;
        const ht = cand.tracksGpuTelemetry
          ? (hosts ?? []).find(
              (h) =>
                h.hostId.toLowerCase() === cand.hostId.toLowerCase() ||
                (cand.locality === "local" && h.locality === "local") ||
                (cand.selection.accountId !== null && h.accountId === cand.selection.accountId),
            )
          : null;
        if (!this.options.breakerRegistry.canAttempt(ht?.hostId ?? cand.hostId)) return false;
        if (ht && ht.online === false) return false;
        return true;
      });

    // Coalesced bounded freshness probe if local hardware is empty/stale or any eligible peer telemetry is >30s old.
    const initialEligible = filterEligible(hwBaseline.hosts);
    if (initialEligible.length > 0 || !hwBaseline.hosts || hwBaseline.hosts.length === 0) {
      await this.maybeRefreshStalePeers(initialEligible.length > 0 ? initialEligible : pool, hwBaseline);
    }

    let thermalWaitDeadline: number | null = null;
    let lastWaitThermalRefreshAt = 0;

    while (true) {
      if (this.closed) {
        throw new Error("PlacementCoordinator is closed.");
      }
      if (req.signal?.aborted) {
        throw new Error("Placement request cancelled.");
      }

      this.sweepExpiredLeases();
      const tScoreStart = performance.now();
      const hwNow = this.options.fleetPoller.getClusterHardwareInfo();
      const eligible = filterEligible(hwNow.hosts);

      if (eligible.length === 0) {
        throw new Error(
          `No eligible healthy hosts available for model "${req.hint.canonicalModelId ?? primaryCandidate.modelId}".`,
        );
      }

      const maxPoolPhysicalVramMiB = eligible.reduce(
        (max, cand) => Math.max(max, this.getCandidatePhysicalVramMiB(cand, hwNow)),
        0,
      );

      // Pass 1: Enforce cool-GPU headroom (<80C) and free-VRAM headroom across all eligible hosts.
      const pass1 = eligible.map((cand) =>
        this.evaluateCandidate(cand, req, hwNow, true, true, maxPoolPhysicalVramMiB),
      );
      let fitting = pass1.filter((e) => e.fits);

      // F9 Guardrails:
      // - Only relax free-VRAM headroom (for single-host `--fit on` oversized models like huge54g
      //   above MIN_LLAMA_FIT_FREE_VRAM_MIB) when cool GPU hardware exists and NO cool host has full VRAM headroom.
      // - Enforce the 80°C thermal ceiling strictly even in 1-GPU degraded mode: NEVER silently drop
      //   restrictToCoolGpus onto an >=80°C GPU; instead wait within a bounded cooldown window and fail
      //   explicitly if all eligible GPUs remain above the thermal ceiling.
      const anyCoolHostExists = pass1.some((e) => e.hasCoolGpuHardware);
      const anyCoolAndVramHostExists = pass1.some((e) => !e.busy && e.hasCoolGpuHardware && e.hasVramHeadroom);
      if (anyCoolHostExists) {
        thermalWaitDeadline = null;
      }
      if (fitting.length === 0 && anyCoolHostExists && !anyCoolAndVramHostExists) {
        const pass2 = eligible.map((cand) =>
          this.evaluateCandidate(cand, req, hwNow, true, false, maxPoolPhysicalVramMiB),
        );
        fitting = pass2.filter((e) => e.fits);
      } else if (fitting.length === 0 && !anyCoolHostExists) {
        if (!waitForSlot) {
          return null;
        }
        const nowTs = this.now();
        if (thermalWaitDeadline === null) {
          thermalWaitDeadline = Math.min(deadline, nowTs + this.thermalCooldownMs);
        }
        if (nowTs >= thermalWaitDeadline || nowTs >= deadline) {
          const hotSummary = pass1.map((e) => `${e.candidate.hostId}:${e.maxTempC}C`).join(", ");
          throw new Error(
            `All eligible GPUs exceed ${this.thermalThresholdC}°C thermal ceiling (${hotSummary}) for "${req.hint.canonicalModelId ?? primaryCandidate.modelId}".`,
          );
        }
        const waitMs = Math.max(25, Math.min(80, thermalWaitDeadline - nowTs, deadline - nowTs));
        await this.waitForChange(waitMs, req.signal);
        await this.maybeRefreshStalePeers(eligible, hwNow, { bypassCooldown: true });
        continue;
      }

      if (fitting.length > 0) {
        const freshFitting = fitting.filter((e) => !e.isStale);
        const tier = freshFitting.length > 0 ? freshFitting : fitting;

        const preferredAcc = req.hint.preferredAccountId;
        const preferredFit = preferredAcc
          ? tier.find((e) => e.candidate.selection.accountId === preferredAcc)
          : undefined;

        let chosen: HostEvalResult;
        let reasonPrefix: string;
        if (preferredFit) {
          chosen = preferredFit;
          reasonPrefix = chosen.isStale ? "preferred-stale" : "preferred-healthy";
        } else {
          tier.sort((a, b) => this.scoreEval(b) - this.scoreEval(a));
          chosen = tier[0]!;
          reasonPrefix =
            excludeHosts.size > 0 || excludeAccounts.size > 0
              ? "failover-breaker"
              : chosen.isStale
                ? "overflow-stale"
                : "overflow-scored";
        }

        const leaseId = `lease-${randomUUID().slice(0, 12)}`;
        const ttlMs = Math.max(this.defaultLeaseTtlMs, req.timeoutMs);
        const canonicalKey = (req.hint.canonicalModelId ?? chosen.candidate.entry?.canonicalId ?? chosen.candidate.selection.modelId)
          .trim()
          .toLowerCase();
        const breakerHostId = chosen.hostTelemetry?.hostId ?? chosen.candidate.hostId;
        const record: ActiveLeaseRecord = {
          leaseId,
          hostId: chosen.candidate.hostId,
          breakerHostId,
          accountId: chosen.candidate.selection.accountId,
          canonicalKey,
          instanceId: chosen.instanceId,
          gpuIds: [...chosen.gpuIds],
          estimatedVramMiB: chosen.candidate.estimatedVramMiB,
          requiresVisionInputs: req.hint.requiresVisionInputs,
          expiresAt: this.now() + ttlMs,
          released: false,
        };
        this.activeLeases.set(leaseId, record);

        const breakerStatus = this.options.breakerRegistry.getStatus(breakerHostId);
        if (breakerStatus.state === "half-open") {
          record.wasHalfOpenProbe = true;
          this.options.breakerRegistry.markHalfOpenProbeStart(breakerHostId);
        }

        const decisionOverheadMs = Number(Math.max(0, performance.now() - tScoreStart).toFixed(3));
        const gpuLabel = chosen.gpuIds.length > 0 ? chosen.gpuIds.join(",") : "slot";
        const placementReason = `${reasonPrefix}:${chosen.candidate.hostId}:gpu[${gpuLabel}](${chosen.reason})`;

        return {
          leaseId,
          selected: chosen.candidate.selection,
          hostId: chosen.candidate.hostId,
          gpuIds: [...chosen.gpuIds],
          placementReason,
          decisionOverheadMs,
          release: async (outcome: PlacementLeaseOutcome) => {
            if (record.released) return;
            record.released = true;
            this.activeLeases.delete(leaseId);
            if (outcome === "ok") {
              this.options.breakerRegistry.recordSuccess(record.breakerHostId);
            } else if (outcome === "host-down") {
              this.options.breakerRegistry.recordFailure(record.breakerHostId, "host-down", "Dispatch failed with host-down");
            } else if (outcome === "busy") {
              this.options.breakerRegistry.recordFailure(record.breakerHostId, "busy", "Dispatch returned 409 busy");
              if (record.accountId !== "api-mesh-local") {
                this.options.fleetPoller.invalidatePeer?.(record.breakerHostId);
                if (record.accountId) this.options.fleetPoller.invalidatePeer?.(record.accountId);
              }
            } else if (record.wasHalfOpenProbe) {
              this.options.breakerRegistry.releaseHalfOpenProbe(record.breakerHostId);
            }
            this.wakeAllWaiters();
          },
        };
      }

      if (!waitForSlot) {
        return null;
      }

      // All eligible hosts are currently busy or waiting on partial-host thermal cooling —
      // wait until a lease releases/expires, thermal telemetry cools, or deadline hits.
      const remaining = deadline - this.now();
      if (remaining <= 0) {
        throw new Error(
          `Timed out waiting for placement slot for "${req.hint.canonicalModelId ?? primaryCandidate.modelId}".`,
        );
      }
      const thermalBlockedInWait = pass1.some(
        (e) => e.reason === "all-gpus-hot" || e.reason === "cool-insufficient-oversized",
      );
      if (thermalBlockedInWait) {
        const thermalPollIntervalMs = Math.min(1_000, Math.max(60, Math.floor(this.thermalCooldownMs / 4)));
        const waitMs = Math.max(25, Math.min(remaining, thermalPollIntervalMs));
        await this.waitForChange(waitMs, req.signal);
        const nowAfterWait = this.now();
        if (nowAfterWait - lastWaitThermalRefreshAt >= Math.min(waitMs, thermalPollIntervalMs)) {
          lastWaitThermalRefreshAt = nowAfterWait;
          await this.maybeRefreshStalePeers(eligible, hwNow, { bypassCooldown: true });
        }
      } else {
        await this.waitForChange(remaining, req.signal);
      }
    }
  }
}
