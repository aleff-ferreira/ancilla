import type {
  ModelLocality,
  OrchestratorHardwareGpu,
  OrchestratorHardwareHost,
  OrchestratorHardwareInfo,
} from "@ancilla/daemon";
import {
  defaultHttpProbe,
  probeRegisteredMeshPeer,
  type FleetHardwareSummary,
  type FleetHttpProbeFn,
  type FleetSnapshot,
  type MeshResidentInstance,
} from "./fleet.js";

export type HostCircuitState = "closed" | "open" | "half-open";

export interface HostCircuitStatus {
  hostId: string;
  state: HostCircuitState;
  open: boolean;
  consecutiveFailures: number;
  openedAt: number | null;
  lastFailureReason: string | null;
}

interface BreakerEntry {
  state: HostCircuitState;
  consecutiveFailures: number;
  openedAt: number | null;
  lastFailureReason: string | null;
  halfOpenProbeInFlight: boolean;
}

export class HostCircuitBreakerRegistry {
  private readonly entries = new Map<string, BreakerEntry>();
  private readonly cooldownMs: number;
  private readonly probeFailureThreshold: number;
  private readonly now: () => number;

  constructor(opts: { cooldownMs?: number; probeFailureThreshold?: number; now?: () => number } = {}) {
    this.cooldownMs = Math.max(1_000, opts.cooldownMs ?? 30_000);
    this.probeFailureThreshold = Math.max(1, opts.probeFailureThreshold ?? 2);
    this.now = opts.now ?? (() => Date.now());
  }

  private getOrCreate(hostId: string): BreakerEntry {
    const key = hostId.trim().toLowerCase();
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        state: "closed",
        consecutiveFailures: 0,
        openedAt: null,
        lastFailureReason: null,
        halfOpenProbeInFlight: false,
      };
      this.entries.set(key, entry);
    }
    return entry;
  }

  private refreshCooldown(entry: BreakerEntry): void {
    if (entry.state === "open" && entry.openedAt !== null && this.now() - entry.openedAt >= this.cooldownMs) {
      entry.state = "half-open";
      entry.halfOpenProbeInFlight = false;
    }
  }

  getStatus(hostId: string): HostCircuitStatus {
    const key = hostId.trim().toLowerCase();
    const entry = this.entries.get(key);
    if (!entry) {
      return {
        hostId,
        state: "closed",
        open: false,
        consecutiveFailures: 0,
        openedAt: null,
        lastFailureReason: null,
      };
    }
    this.refreshCooldown(entry);
    return {
      hostId,
      state: entry.state,
      open: entry.state === "open",
      consecutiveFailures: entry.consecutiveFailures,
      openedAt: entry.openedAt,
      lastFailureReason: entry.lastFailureReason,
    };
  }

  canAttempt(hostId: string): boolean {
    const entry = this.getOrCreate(hostId);
    this.refreshCooldown(entry);
    if (entry.state === "closed") return true;
    if (entry.state === "half-open") {
      return !entry.halfOpenProbeInFlight;
    }
    return false;
  }

  markHalfOpenProbeStart(hostId: string): void {
    const entry = this.getOrCreate(hostId);
    this.refreshCooldown(entry);
    if (entry.state === "half-open") {
      entry.halfOpenProbeInFlight = true;
    }
  }

  releaseHalfOpenProbe(hostId: string): void {
    const key = hostId.trim().toLowerCase();
    const entry = this.entries.get(key);
    if (!entry) return;
    if (entry.state === "half-open") {
      entry.halfOpenProbeInFlight = false;
    }
  }

  prepareHalfOpenRecovery(hostId: string): void {
    const entry = this.getOrCreate(hostId);
    if (entry.state === "open") {
      entry.state = "half-open";
      entry.halfOpenProbeInFlight = false;
    }
  }

  prepareAllHalfOpenRecovery(): void {
    for (const entry of this.entries.values()) {
      if (entry.state === "open") {
        entry.state = "half-open";
        entry.halfOpenProbeInFlight = false;
      }
    }
  }

  recordSuccess(hostId: string): void {
    const entry = this.getOrCreate(hostId);
    entry.state = "closed";
    entry.consecutiveFailures = 0;
    entry.openedAt = null;
    entry.lastFailureReason = null;
    entry.halfOpenProbeInFlight = false;
  }

  recordFailure(
    hostId: string,
    kind: "host-down" | "probe-failure" | "busy",
    reason?: string,
  ): HostCircuitStatus {
    const entry = this.getOrCreate(hostId);
    if (kind === "busy") {
      // Transient 409 busy must never trip the host-down circuit breaker.
      entry.halfOpenProbeInFlight = false;
      return this.getStatus(hostId);
    }
    entry.consecutiveFailures += 1;
    entry.lastFailureReason = reason ?? kind;
    entry.halfOpenProbeInFlight = false;

    if (kind === "host-down" || entry.state === "half-open" || entry.consecutiveFailures >= this.probeFailureThreshold) {
      entry.state = "open";
      entry.openedAt = this.now();
    }
    return this.getStatus(hostId);
  }
}

export interface RegisteredMeshPeerTarget {
  accountId: string;
  hostId: string;
  hostname: string;
  origin: string;
  apiKey?: string | null;
}

export interface ClusterHostTelemetry extends OrchestratorHardwareHost {
  sampledAt: number;
  telemetryAgeMs: number;
  online: boolean;
  circuitState: HostCircuitState;
  circuitOpen: boolean;
  lastProbedAt: number;
}

export interface ClusterTelemetrySnapshot {
  sampledAt: number;
  localHost: ClusterHostTelemetry;
  peerHosts: ClusterHostTelemetry[];
  fleetSnapshot: FleetSnapshot | null;
}

export interface BoundedFleetPollerOptions {
  getLocalHardware(forceRefresh: boolean): Promise<FleetHardwareSummary>;
  getLocalResidency?(): { residentInstances?: MeshResidentInstance[]; queueDepth?: number };
  discoverFleet?(opts: {
    forceRefresh: boolean;
    timeoutMs: number;
    skipPeerHostIds?: Set<string>;
  }): Promise<FleetSnapshot | null>;
  listRegisteredMeshPeers(): RegisteredMeshPeerTarget[];
  breakerRegistry: HostCircuitBreakerRegistry;
  probe?: FleetHttpProbeFn;
  pollIntervalMs?: number;
  peerTimeoutMs?: number;
  maxPeers?: number;
  now?: () => number;
  log?: (message: string) => void;
  onSnapshot?: (snapshot: ClusterTelemetrySnapshot) => void;
  onPeerResidencyChange?: (changedHostIds: string[], snapshot: ClusterTelemetrySnapshot) => void;
}

function peerResidencySignature(peer: Pick<ClusterHostTelemetry, "residentInstances" | "queueDepth">): string {
  const instances = (peer.residentInstances ?? [])
    .map(
      (i) =>
        `${i.modelId}:${i.status}:${i.gpuIds.join(",")}:${i.effectiveContextLength}:${i.activeRequests > 0 ? 1 : 0}`,
    )
    .sort()
    .join("|");
  return `${instances}#q=${peer.queueDepth ?? 0}`;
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

function toHardwareGpus(hw: FleetHardwareSummary | undefined): OrchestratorHardwareGpu[] {
  if (!hw) return [];
  return hw.gpus.map((g) => ({
    index: g.index,
    name: g.name,
    memoryUsedMiB: g.memoryUsedMiB,
    memoryTotalMiB: g.memoryTotalMiB,
    utilizationPct: g.utilizationPct,
    temperatureC: g.temperatureC,
    ...(g.powerDrawW !== undefined ? { powerDrawW: g.powerDrawW } : {}),
  }));
}

export function extractOriginFromApiBaseUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export class BoundedFleetPoller {
  private readonly breakerRegistry: HostCircuitBreakerRegistry;
  private readonly probe: FleetHttpProbeFn;
  private readonly pollIntervalMs: number;
  private readonly peerTimeoutMs: number;
  private readonly maxPeers: number;
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private inflightPoll: Promise<ClusterTelemetrySnapshot> | null = null;
  private inflightForcePoll: Promise<ClusterTelemetrySnapshot> | null = null;
  private inflightForceRecovery = false;
  private inflightLocalRefresh: Promise<ClusterHostTelemetry> | null = null;
  private pollEpoch = 0;
  private readonly inflightPeerProbes = new Map<string, Promise<ClusterHostTelemetry | null>>();
  private readonly peerProbeEpochs = new Map<string, number>();
  private latestSnapshot: ClusterTelemetrySnapshot | null = null;
  private readonly peerTelemetryCache = new Map<string, ClusterHostTelemetry>();
  private readonly lastPeerResidencySig = new Map<string, string>();

  constructor(private readonly options: BoundedFleetPollerOptions) {
    this.breakerRegistry = options.breakerRegistry;
    this.probe = options.probe ?? defaultHttpProbe;
    this.pollIntervalMs = Math.max(2_000, options.pollIntervalMs ?? 15_000);
    this.peerTimeoutMs = Math.max(250, Math.min(5_000, options.peerTimeoutMs ?? 1_800));
    this.maxPeers = Math.max(1, options.maxPeers ?? 12);
    this.now = options.now ?? (() => Date.now());
  }

  start(): void {
    if (this.stopped || this.timer) return;
    this.timer = setInterval(() => {
      if (this.stopped) return;
      void this.pollNow({ forceRefresh: false }).catch(() => undefined);
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    this.pollEpoch += 1;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.inflightPeerProbes.clear();
    this.peerProbeEpochs.clear();
  }

  isStopped(): boolean {
    return this.stopped;
  }

  getLatestSnapshot(): ClusterTelemetrySnapshot | null {
    return this.latestSnapshot;
  }

  getClusterHardwareInfo(fallbackLocal?: FleetHardwareSummary | null): OrchestratorHardwareInfo {
    const now = this.now();
    const snap = this.latestSnapshot;
    const localHw = snap?.localHost ?? (fallbackLocal ? this.buildLocalHostTelemetry(fallbackLocal, now) : null);
    const localGpus = localHw ? localHw.gpus : [];
    const localTotalVram = localGpus.reduce((sum, g) => sum + g.memoryTotalMiB, 0);
    const localSampledAt = localHw?.sampledAt ?? now;
    const localAgeMs = Math.max(0, now - localSampledAt);

    const hosts: OrchestratorHardwareHost[] = [];
    if (localHw) {
      const status = this.breakerRegistry.getStatus(localHw.hostId);
      hosts.push({
        ...localHw,
        sampledAt: localSampledAt,
        telemetryAgeMs: localAgeMs,
        circuitState: status.state,
        circuitOpen: status.open,
      });
    }
    if (snap) {
      for (const peer of snap.peerHosts) {
        const status = this.breakerRegistry.getStatus(peer.hostId);
        const ageMs = Math.max(0, now - peer.sampledAt);
        hosts.push({
          ...peer,
          telemetryAgeMs: ageMs,
          circuitState: status.state,
          circuitOpen: status.open,
        });
      }
    }

    return {
      gpuCount: localGpus.length,
      totalGpuVramMiB: localTotalVram,
      gpus: localGpus,
      hosts,
      sampledAt: localSampledAt,
      telemetryAgeMs: localAgeMs,
    };
  }

  async refreshLocalHardware(forceRefresh = true): Promise<ClusterHostTelemetry> {
    if (!forceRefresh && this.inflightLocalRefresh) {
      return this.inflightLocalRefresh;
    }
    const task = (async (): Promise<ClusterHostTelemetry> => {
      const localHw = await this.options.getLocalHardware(forceRefresh);
      const now = this.now();
      const localHost = this.buildLocalHostTelemetry(localHw, now);
      if (!this.stopped) {
        if (this.latestSnapshot) {
          this.latestSnapshot = {
            ...this.latestSnapshot,
            sampledAt: now,
            localHost,
          };
        } else {
          this.latestSnapshot = {
            sampledAt: now,
            localHost,
            peerHosts: [...this.peerTelemetryCache.values()],
            fleetSnapshot: null,
          };
        }
        this.options.onSnapshot?.(this.latestSnapshot);
      }
      return localHost;
    })().finally(() => {
      if (this.inflightLocalRefresh === task) {
        this.inflightLocalRefresh = null;
      }
    });
    this.inflightLocalRefresh = task;
    return task;
  }

  invalidatePeer(hostIdOrAccountId: string): void {
    const needle = hostIdOrAccountId.trim().toLowerCase();
    if (!needle) return;
    for (const [key, entry] of this.peerTelemetryCache.entries()) {
      if (
        key === needle ||
        entry.hostId.toLowerCase() === needle ||
        entry.hostname.toLowerCase() === needle ||
        entry.accountId?.toLowerCase() === needle
      ) {
        this.peerTelemetryCache.delete(key);
      }
    }
    if (this.latestSnapshot) {
      for (const peer of this.latestSnapshot.peerHosts) {
        if (
          peer.hostId.toLowerCase() === needle ||
          peer.hostname.toLowerCase() === needle ||
          peer.accountId?.toLowerCase() === needle
        ) {
          peer.sampledAt = 0;
          peer.telemetryAgeMs = Math.max(peer.telemetryAgeMs, 120_000);
          peer.lastProbedAt = 0;
          delete peer.residentInstances;
        }
      }
    }
  }

  private buildLocalHostTelemetry(hw: FleetHardwareSummary, now: number): ClusterHostTelemetry {
    const gpus = toHardwareGpus(hw);
    const totalGpuVramMiB = gpus.reduce((sum, g) => sum + g.memoryTotalMiB, 0);
    const sampledAt = hw.sampledAt ?? now;
    const telemetryAgeMs = hw.telemetryAgeMs ?? Math.max(0, now - sampledAt);
    const hostId = normalizeHostSlug(hw.hostname || "local");
    const breaker = this.breakerRegistry.getStatus(hostId);
    const residency = this.options.getLocalResidency?.();
    return {
      hostId,
      hostname: hw.hostname || "local",
      accountId: "api-mesh-local",
      locality: "local",
      gpuCount: gpus.length,
      totalGpuVramMiB,
      gpus,
      ...(residency?.residentInstances ? { residentInstances: residency.residentInstances } : {}),
      ...(residency?.queueDepth !== undefined ? { queueDepth: residency.queueDepth } : {}),
      sampledAt,
      telemetryAgeMs,
      circuitState: breaker.state,
      circuitOpen: breaker.open,
      online: true,
      rttMs: 0,
      lastProbedAt: now,
    };
  }

  async pollPeer(
    target: RegisteredMeshPeerTarget,
    allowHalfOpenRecovery = false,
    forceRefresh = false,
  ): Promise<ClusterHostTelemetry | null> {
    if (this.stopped) return null;
    const key = target.hostId.toLowerCase();
    const forceFresh = allowHalfOpenRecovery || forceRefresh;
    if (!forceFresh) {
      const existing = this.inflightPeerProbes.get(key);
      if (existing) return existing;
    }

    const probeEpoch = (this.peerProbeEpochs.get(key) ?? 0) + 1;
    this.peerProbeEpochs.set(key, probeEpoch);

    const task = (async (): Promise<ClusterHostTelemetry | null> => {
      if (allowHalfOpenRecovery) {
        this.breakerRegistry.prepareHalfOpenRecovery(target.hostId);
      }
      const headers = target.apiKey ? { authorization: `Bearer ${target.apiKey}` } : undefined;
      const probed = await probeRegisteredMeshPeer(
        target.origin,
        this.probe,
        this.peerTimeoutMs,
        headers,
        forceRefresh,
      ).catch(() => null);
      if (this.stopped) return null;
      if (this.peerProbeEpochs.get(key) !== probeEpoch) {
        return this.peerTelemetryCache.get(key) ?? null;
      }
      const now = this.now();
      const prev = this.peerTelemetryCache.get(key);

      if (!probed || !probed.reachable) {
        const failureStatus = probed?.status ?? 0;
        const breaker = this.breakerRegistry.recordFailure(
          target.hostId,
          "probe-failure",
          failureStatus > 0 ? `Mesh probe HTTP ${failureStatus}` : "Mesh probe unreachable/timeout",
        );
        const gpus = prev?.gpus ?? [];
        const entry: ClusterHostTelemetry = {
          hostId: target.hostId,
          hostname: prev?.hostname ?? target.hostname,
          accountId: target.accountId,
          locality: "tailnet",
          gpuCount: gpus.length,
          totalGpuVramMiB: gpus.reduce((sum, g) => sum + g.memoryTotalMiB, 0),
          gpus,
          sampledAt: prev?.sampledAt ?? now,
          telemetryAgeMs: prev ? Math.max(0, now - prev.sampledAt) : 0,
          circuitState: breaker.state,
          circuitOpen: breaker.open,
          online: false,
          rttMs: probed?.rttMs ?? prev?.rttMs ?? this.peerTimeoutMs,
          ...(prev?.models ? { models: prev.models } : {}),
          lastProbedAt: now,
        };
        this.peerTelemetryCache.set(key, entry);
        this.updateLatestPeer(entry);
        return entry;
      }

      this.breakerRegistry.recordSuccess(target.hostId);
      const breaker = this.breakerRegistry.getStatus(target.hostId);
      const gpus = toHardwareGpus(probed.hardware);
      const totalGpuVramMiB = gpus.reduce((sum, g) => sum + g.memoryTotalMiB, 0);
      const entry: ClusterHostTelemetry = {
        hostId: target.hostId,
        hostname: probed.hostname ?? target.hostname,
        accountId: target.accountId,
        locality: "tailnet" as ModelLocality,
        gpuCount: gpus.length,
        totalGpuVramMiB,
        gpus,
        ...(probed.residentInstances ? { residentInstances: probed.residentInstances } : {}),
        ...(probed.queueDepth !== undefined ? { queueDepth: probed.queueDepth } : {}),
        sampledAt: probed.sampledAt,
        telemetryAgeMs: probed.telemetryAgeMs,
        circuitState: breaker.state,
        circuitOpen: breaker.open,
        online: true,
        rttMs: probed.rttMs,
        models: probed.models,
        lastProbedAt: now,
      };
      this.peerTelemetryCache.set(key, entry);
      this.updateLatestPeer(entry);
      return entry;
    })().finally(() => {
      if (this.inflightPeerProbes.get(key) === task) {
        this.inflightPeerProbes.delete(key);
      }
    });

    this.inflightPeerProbes.set(key, task);
    return task;
  }

  private updateLatestPeer(entry: ClusterHostTelemetry): void {
    if (!this.latestSnapshot) return;
    const idx = this.latestSnapshot.peerHosts.findIndex(
      (p) => p.hostId.toLowerCase() === entry.hostId.toLowerCase() || p.accountId === entry.accountId,
    );
    if (idx >= 0) {
      this.latestSnapshot.peerHosts[idx] = entry;
    } else {
      this.latestSnapshot.peerHosts.push(entry);
    }
  }

  async pollNow(opts: { forceRefresh?: boolean; allowHalfOpenRecovery?: boolean } = {}): Promise<ClusterTelemetrySnapshot> {
    const forceRefresh = opts.forceRefresh === true;
    const allowHalfOpenRecovery = opts.allowHalfOpenRecovery === true;
    if (forceRefresh && this.inflightForcePoll && (!allowHalfOpenRecovery || this.inflightForceRecovery)) {
      return this.inflightForcePoll;
    }
    if (!forceRefresh && this.inflightPoll) {
      return this.inflightPoll;
    }

    const myPollEpoch = ++this.pollEpoch;
    const task = (async (): Promise<ClusterTelemetrySnapshot> => {
      if (allowHalfOpenRecovery) {
        this.breakerRegistry.prepareAllHalfOpenRecovery();
      }
      const registeredPeers = this.options.listRegisteredMeshPeers().slice(0, this.maxPeers);
      const skipPeerHostIds = new Set<string>();
      const peersToProbe: RegisteredMeshPeerTarget[] = [];
      const skippedPeers: ClusterHostTelemetry[] = [];
      for (const peer of registeredPeers) {
        const cached = this.peerTelemetryCache.get(peer.hostId.toLowerCase());
        const shouldSkipOpenCircuit =
          !forceRefresh &&
          !allowHalfOpenRecovery &&
          Boolean(cached) &&
          !this.breakerRegistry.canAttempt(peer.hostId);
        if (shouldSkipOpenCircuit && cached) {
          skipPeerHostIds.add(peer.hostId.toLowerCase());
          const breaker = this.breakerRegistry.getStatus(peer.hostId);
          const nowTs = this.now();
          skippedPeers.push({
            ...cached,
            telemetryAgeMs: Math.max(0, nowTs - cached.sampledAt),
            circuitState: breaker.state,
            circuitOpen: breaker.open,
            online: false,
          });
        } else {
          peersToProbe.push(peer);
        }
      }
      if (!forceRefresh && !allowHalfOpenRecovery) {
        for (const cached of this.peerTelemetryCache.values()) {
          if (!this.breakerRegistry.canAttempt(cached.hostId)) {
            skipPeerHostIds.add(cached.hostId.toLowerCase());
          }
        }
      }

      const [localHw, fleetSnap, probedPeers] = await Promise.all([
        this.options.getLocalHardware(forceRefresh),
        this.options.discoverFleet
          ? this.options.discoverFleet({
              forceRefresh,
              timeoutMs: this.peerTimeoutMs,
              ...(skipPeerHostIds.size > 0 ? { skipPeerHostIds } : {}),
            }).catch(() => null)
          : Promise.resolve(null),
        Promise.all(peersToProbe.map((peer) => this.pollPeer(peer, allowHalfOpenRecovery, forceRefresh))),
      ]);
      const allPeerResults = [...skippedPeers, ...probedPeers];

      const now = this.now();
      const localHost = this.buildLocalHostTelemetry(localHw, now);
      const peerByHostId = new Map<string, ClusterHostTelemetry>();
      const isLatestPoll = !this.stopped && this.pollEpoch === myPollEpoch;

      if (fleetSnap) {
        for (const m of fleetSnap.machines) {
          if (m.isSelf) continue;
          const slug = normalizeHostSlug(m.hostname || m.id);
          const accountId = `api-mesh-${slug}`;
          const gpus = toHardwareGpus(m.hardware);
          const sampledAt = m.sampledAt ?? m.hardware?.sampledAt ?? fleetSnap.updatedAt ?? now;
          const telemetryAgeMs = m.telemetryAgeMs ?? Math.max(0, now - sampledAt);
          if (isLatestPoll && m.online && m.modelServers.length > 0) {
            this.breakerRegistry.recordSuccess(slug);
          }
          const breaker = this.breakerRegistry.getStatus(slug);
          const models = m.modelServers.flatMap((s) => s.models);
          peerByHostId.set(slug.toLowerCase(), {
            hostId: slug,
            hostname: m.hostname,
            accountId,
            locality: "tailnet",
            gpuCount: gpus.length,
            totalGpuVramMiB: gpus.reduce((sum, g) => sum + g.memoryTotalMiB, 0),
            gpus,
            ...(m.residentInstances ? { residentInstances: m.residentInstances } : {}),
            ...(m.queueDepth !== undefined ? { queueDepth: m.queueDepth } : {}),
            sampledAt,
            telemetryAgeMs,
            circuitState: breaker.state,
            circuitOpen: breaker.open,
            online: m.online,
            ...(m.rttMs !== undefined ? { rttMs: m.rttMs } : {}),
            ...(models.length > 0 ? { models: [...new Set(models)] } : {}),
            lastProbedAt: now,
          });
        }
      }

      for (const peer of allPeerResults) {
        if (!peer) continue;
        const key = peer.hostId.toLowerCase();
        const cached = this.peerTelemetryCache.get(key);
        const effectivePeer = cached && cached.lastProbedAt > peer.lastProbedAt ? cached : peer;
        peerByHostId.set(key, effectivePeer);
      }

      const snapshot: ClusterTelemetrySnapshot = {
        sampledAt: now,
        localHost,
        peerHosts: [...peerByHostId.values()],
        fleetSnapshot: fleetSnap,
      };
      if (isLatestPoll) {
        const changedHostIds: string[] = [];
        for (const peer of snapshot.peerHosts) {
          const key = peer.hostId.toLowerCase();
          const nextSig = peerResidencySignature(peer);
          const prevSig = this.lastPeerResidencySig.get(key);
          this.lastPeerResidencySig.set(key, nextSig);
          if (prevSig !== undefined && prevSig !== nextSig) {
            changedHostIds.push(peer.hostId);
          } else if (prevSig === undefined && (peer.residentInstances?.length ?? 0) > 0) {
            changedHostIds.push(peer.hostId);
          }
        }
        this.latestSnapshot = snapshot;
        this.options.onSnapshot?.(snapshot);
        if (changedHostIds.length > 0) {
          this.options.onPeerResidencyChange?.(changedHostIds, snapshot);
        }
      }
      return snapshot;
    })().finally(() => {
      if (this.inflightPoll === task) this.inflightPoll = null;
      if (this.inflightForcePoll === task) {
        this.inflightForcePoll = null;
        this.inflightForceRecovery = false;
      }
    });

    this.inflightPoll = task;
    if (forceRefresh) {
      this.inflightForcePoll = task;
      this.inflightForceRecovery = allowHalfOpenRecovery;
    }
    return task;
  }
}
