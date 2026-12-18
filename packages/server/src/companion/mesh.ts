import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ReasoningEffort } from "@ancilla/daemon";
import { isLoopbackBind } from "../admission.js";
import {
  collectLocalHardware,
  discoverLocalModelServers,
  isLocalOrTailscaleUrl,
  type FleetExecFn,
  type FleetHardwareSummary,
  type FleetHttpProbeFn,
  type FleetModelDetails,
  type FleetModelServer,
  type FleetModelServerKind,
  type MeshResidentInstance,
} from "./fleet.js";

export type { MeshResidentInstance };
import {
  RuntimeBusyError,
  RuntimeModelNotFoundError,
  RuntimeValidationError,
  type LocalRuntimeManager,
} from "../runtime/manager.js";
import { findTailscaleBinary, matchesLocalServeTarget, parseTailscaleServeStatus, tailscaleUrlForPort } from "./tunnel.js";

const execFileAsync = promisify(execFile);
const defaultExec: FleetExecFn = (file, args, options) => execFileAsync(file, args, options);

const meshHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });
const meshHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16 });

const MESH_CATALOG_TTL_MS = 30_000;
const MESH_CATALOG_MISS_REFRESH_MS = 2_000;
const MESH_INFO_TTL_MS = 30_000;

export interface MeshCatalogResult {
  models: string[];
  routesByModel: Map<string, MeshModelRoute>;
  orderedServers: FleetModelServer[];
}

interface CachedMeshCatalog extends MeshCatalogResult {
  fetchedAt: number;
  keyFingerprint: string;
}

interface CachedMeshInfo {
  fetchedAt: number;
  keyFingerprint: string;
  value: { info: MeshInfoSnapshot; servers: FleetModelServer[]; routesByModel: Map<string, MeshModelRoute> };
}

function fingerprintBackendKeys(keys: Partial<Record<FleetModelServerKind, string>>): string {
  return VALID_BACKEND_KINDS.map((k) => `${k}:${keys[k] ? keys[k]!.length : 0}:${keys[k]?.slice(-4) ?? ""}`).join("|");
}

export class MeshCache {
  private catalog: CachedMeshCatalog | null = null;
  private inflightCatalog: Promise<CachedMeshCatalog> | null = null;
  private info: CachedMeshInfo | null = null;
  private inflightInfo: Promise<{ info: MeshInfoSnapshot; servers: FleetModelServer[]; routesByModel: Map<string, MeshModelRoute> }> | null = null;
  private infoEpoch = 0;
  private inflightInfoEpoch = 0;

  invalidate(): void {
    this.infoEpoch += 1;
    this.catalog = null;
    this.info = null;
  }

  /** Synchronously returns any model IDs previously discovered from local/mesh backends. */
  knownModelIds(): string[] {
    const out = new Set<string>();
    const collectServer = (server: FleetModelServer) => {
      for (const m of server.models) {
        if (m.trim()) out.add(m.trim());
      }
    };
    if (this.catalog) {
      for (const m of this.catalog.models) {
        if (m.trim()) out.add(m.trim());
      }
      for (const key of this.catalog.routesByModel.keys()) {
        if (key.trim()) out.add(key.trim());
      }
      for (const srv of this.catalog.orderedServers) {
        collectServer(srv);
      }
    }
    if (this.info) {
      for (const key of this.info.value.routesByModel.keys()) {
        if (key.trim()) out.add(key.trim());
      }
      for (const srv of this.info.value.servers) {
        collectServer(srv);
      }
    }
    return [...out];
  }

  async getCatalog(opts: {
    backendApiKeys?: Partial<Record<FleetModelServerKind, string>>;
    localRuntime?: LocalRuntimeManager;
    probe?: FleetHttpProbeFn;
    timeoutMs?: number;
    requestedModel?: string | null;
  }): Promise<MeshCatalogResult> {
    const keys = opts.backendApiKeys ?? {};
    const runtimeTag = opts.localRuntime?.enabled ? "rt:1" : "rt:0";
    const fingerprint = `${fingerprintBackendKeys(keys)}|${runtimeTag}`;
    const now = Date.now();
    const cur = this.catalog;
    if (cur && cur.keyFingerprint === fingerprint && now - cur.fetchedAt < MESH_CATALOG_TTL_MS) {
      if (!opts.requestedModel || cur.routesByModel.has(opts.requestedModel) || now - cur.fetchedAt < MESH_CATALOG_MISS_REFRESH_MS) {
        return cur;
      }
    }
    if (this.inflightCatalog) {
      return this.inflightCatalog;
    }
    const task = Promise.resolve(opts.localRuntime ? opts.localRuntime.asFleetModelServer() : null)
      .then((localRuntimeServer) =>
        discoverLocalModelServers({
          probe: opts.probe,
          timeoutMs: opts.timeoutMs ?? 1200,
          backendApiKeys: keys,
          localRuntimeServer,
        }),
      )
      .then((servers) => {
        const entry: CachedMeshCatalog = {
          ...buildMeshModelCatalog(servers),
          fetchedAt: Date.now(),
          keyFingerprint: fingerprint,
        };
        this.catalog = entry;
        return entry;
      })
      .finally(() => {
        this.inflightCatalog = null;
      });
    this.inflightCatalog = task;
    return task;
  }

  async getInfo(opts: {
    version: string;
    localPort?: number;
    currentRemoteUrl?: string;
    backendApiKeys?: Partial<Record<FleetModelServerKind, string>>;
    localRuntime?: LocalRuntimeManager;
    verifier?: TailscaleIdentityVerifier;
    exec?: FleetExecFn;
    probe?: FleetHttpProbeFn;
    timeoutMs?: number;
    forceRefresh?: boolean;
  }): Promise<{ info: MeshInfoSnapshot; servers: FleetModelServer[]; routesByModel: Map<string, MeshModelRoute> }> {
    const keys = opts.backendApiKeys ?? {};
    const runtimeTag = opts.localRuntime?.enabled ? "rt:1" : "rt:0";
    const fingerprint = `${fingerprintBackendKeys(keys)}|${runtimeTag}`;
    const forceRefresh = opts.forceRefresh === true;
    if (forceRefresh) {
      this.infoEpoch += 1;
      this.info = null;
    }
    const now = Date.now();
    const cur = this.info;
    if (!forceRefresh && cur && cur.keyFingerprint === fingerprint) {
      const ageMs = Math.max(0, now - cur.fetchedAt);
      if (ageMs < MESH_INFO_TTL_MS) {
        return {
          ...cur.value,
          info: {
            ...cur.value.info,
            telemetryAgeMs: ageMs,
          },
        };
      }
    }
    if (!forceRefresh && this.inflightInfo && this.inflightInfoEpoch === this.infoEpoch) {
      return this.inflightInfo;
    }
    const startEpoch = this.infoEpoch;
    const task = buildMeshInfo(opts)
      .then((value) => {
        if (this.infoEpoch === startEpoch) {
          const fetchedAt = Date.now();
          this.info = { fetchedAt, keyFingerprint: fingerprint, value };
          this.catalog = {
            models: value.info.models,
            routesByModel: value.routesByModel,
            orderedServers: value.servers,
            fetchedAt,
            keyFingerprint: fingerprint,
          };
        }
        return value;
      })
      .finally(() => {
        if (this.inflightInfo === task) {
          this.inflightInfo = null;
        }
      });
    this.inflightInfo = task;
    this.inflightInfoEpoch = startEpoch;
    return task;
  }
}

const defaultMeshCache = new MeshCache();

export const MESH_PREFIX = "/api/mesh";

export function isMeshPath(path: string): boolean {
  return path === MESH_PREFIX || path.startsWith(`${MESH_PREFIX}/`);
}

export interface MeshBackendConfig {
  backendApiKeys: Partial<Record<FleetModelServerKind, string>>;
}

const VALID_BACKEND_KINDS: readonly FleetModelServerKind[] = ["unsloth", "media", "ollama", "lmstudio", "vllm", "openai"];

export function readMeshBackendConfig(dataDir: string): MeshBackendConfig {
  const keys: Partial<Record<FleetModelServerKind, string>> = {};
  if (dataDir && dataDir !== ":memory:") {
    const filePath = join(dataDir, "mesh-backends.json");
    if (existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const kind of VALID_BACKEND_KINDS) {
            const entry = parsed[kind];
            if (entry && typeof entry === "object" && !Array.isArray(entry)) {
              const rawKey = (entry as { apiKey?: unknown }).apiKey;
              if (typeof rawKey === "string" && rawKey.trim().length > 0) {
                keys[kind] = rawKey.trim();
              }
            } else if (typeof entry === "string" && entry.trim().length > 0) {
              keys[kind] = entry.trim();
            }
          }
        }
      } catch {
        // Ignore malformed local backend credential file so mesh stays fail-closed without crashing startup.
      }
    }
  }
  const envUnsloth = process.env["ANCILLA_UNSLOTH_API_KEY"]?.trim();
  if (envUnsloth) {
    keys.unsloth = envUnsloth;
  }
  return { backendApiKeys: keys };
}

interface CachedTailscaleIdentity {
  fetchedAt: number;
  running: boolean;
  selfLogin: string | null;
  accountName?: string;
  selfDnsName?: string;
  selfIp?: string;
  allowedIps: Set<string>;
}

interface RawIdentityNode {
  UserID?: number | string;
  DNSName?: string;
  TailscaleIPs?: string[];
}

function firstHeaderValue(req: IncomingMessage, name: string): string | null {
  const raw = req.headers[name.toLowerCase()];
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed || null;
  }
  if (Array.isArray(raw) && typeof raw[0] === "string") {
    const trimmed = raw[0].trim();
    return trimmed || null;
  }
  return null;
}

function normalizeClientIp(rawIp: string | undefined | null): string {
  if (!rawIp) return "";
  return rawIp
    .trim()
    .replace(/^\[|\]$/g, "")
    .replace(/^::ffff:/i, "")
    .split("%")[0]
    ?.trim() ?? "";
}

export class TailscaleIdentityVerifier {
  private cache: CachedTailscaleIdentity | null = null;
  private inflight: Promise<CachedTailscaleIdentity> | null = null;
  private readonly exec: FleetExecFn;
  private readonly now: () => number;

  constructor(opts: { exec?: FleetExecFn; now?: () => number } = {}) {
    this.exec = opts.exec ?? defaultExec;
    this.now = opts.now ?? (() => Date.now());
  }

  async snapshot(forceRefresh = false): Promise<CachedTailscaleIdentity> {
    const current = this.cache;
    const nowMs = this.now();
    if (!forceRefresh && current && nowMs - current.fetchedAt < 15_000) {
      return current;
    }
    if (this.inflight) {
      return this.inflight;
    }
    const task = this.loadIdentity().finally(() => {
      this.inflight = null;
    });
    this.inflight = task;
    return task;
  }

  private async loadIdentity(): Promise<CachedTailscaleIdentity> {
    const fetchedAt = this.now();
    const bin = findTailscaleBinary();
    const empty: CachedTailscaleIdentity = {
      fetchedAt,
      running: false,
      selfLogin: null,
      allowedIps: new Set<string>(),
    };
    if (!bin) {
      this.cache = empty;
      return empty;
    }
    try {
      const { stdout } = await this.exec(bin, ["status", "--json"], { timeout: 3000, windowsHide: true });
      const parsed = JSON.parse(stdout) as {
        BackendState?: string;
        CurrentTailnet?: { Name?: string };
        Self?: RawIdentityNode;
        Peer?: Record<string, RawIdentityNode>;
        User?: Record<string, { LoginName?: string; DisplayName?: string }>;
      };
      if (parsed.BackendState !== "Running" || !parsed.Self) {
        this.cache = empty;
        return empty;
      }
      const selfUserId = parsed.Self.UserID;
      const userInfo = selfUserId !== undefined ? parsed.User?.[String(selfUserId)] : undefined;
      const rawLogin = userInfo?.LoginName || parsed.CurrentTailnet?.Name || "";
      const selfLogin = rawLogin.trim().toLowerCase() || null;
      const allowedIps = new Set<string>();
      const addNodeIps = (node: RawIdentityNode | undefined) => {
        if (!node || !Array.isArray(node.TailscaleIPs)) return;
        for (const ip of node.TailscaleIPs) {
          const clean = normalizeClientIp(ip);
          if (clean) allowedIps.add(clean);
        }
      };
      addNodeIps(parsed.Self);
      for (const peer of Object.values(parsed.Peer ?? {})) {
        if (peer && selfUserId !== undefined && String(peer.UserID ?? "") === String(selfUserId)) {
          addNodeIps(peer);
        }
      }
      const selfDnsName = parsed.Self.DNSName?.trim().replace(/\.$/, "") || undefined;
      const selfIp = parsed.Self.TailscaleIPs?.find((ip) => /^\d{1,3}(\.\d{1,3}){3}$/.test(ip));
      const result: CachedTailscaleIdentity = {
        fetchedAt,
        running: true,
        selfLogin,
        ...(userInfo?.DisplayName ? { accountName: userInfo.DisplayName } : {}),
        ...(selfDnsName ? { selfDnsName } : {}),
        ...(selfIp ? { selfIp } : {}),
        allowedIps,
      };
      this.cache = result;
      return result;
    } catch {
      this.cache = empty;
      return empty;
    }
  }

  async verifyRequest(req: IncomingMessage): Promise<{ ok: boolean; userLogin?: string; peerIp?: string }> {
    const remoteIp = normalizeClientIp(req.socket?.remoteAddress);
    if (!remoteIp || !isLoopbackBind(remoteIp)) {
      return { ok: false };
    }
    const tsUser = firstHeaderValue(req, "tailscale-user-login")?.toLowerCase() ?? null;
    const xff = firstHeaderValue(req, "x-forwarded-for");
    const peerIp = xff ? normalizeClientIp(xff.split(",")[0]) : "";
    if (!tsUser || !peerIp) {
      return { ok: false };
    }

    let id = await this.snapshot(false);
    if ((!id.running || !id.allowedIps.has(peerIp)) && this.now() - id.fetchedAt > 2_000) {
      id = await this.snapshot(true);
    }
    if (!id.running || !id.selfLogin || tsUser !== id.selfLogin || !id.allowedIps.has(peerIp)) {
      return { ok: false };
    }
    return { ok: true, userLogin: id.selfLogin, peerIp };
  }
}

export interface MeshModelRoute {
  id: string;
  backendKind: FleetModelServerKind;
  backendLabel: string;
  backendBaseUrl: string;
  displayName?: string;
  description?: string;
  contextLength?: number;
  effectiveContextLength?: number;
  canonicalId?: string;
  aliasFor?: string;
  capabilities?: string[];
  ready?: boolean;
  loadable?: boolean;
  onDemand?: boolean;
  resident?: boolean;
  residentGpus?: number[];
  activeRequests?: number;
  loading?: boolean;
  queueDepth?: number;
  estimatedVramMiB?: number;
  supportedReasoningEfforts?: ReasoningEffort[];
  defaultReasoningEffort?: ReasoningEffort | null;
  supportsTools?: boolean;
  isConversational?: boolean;
  modelFamily?: string;
  hasVision?: boolean;
  isMoe?: boolean;
  parallelSlots?: number;
}

export interface MeshInfoSnapshot {
  ok: true;
  version: string;
  hostname: string;
  dnsName?: string;
  tailscaleIp?: string;
  accountLogin?: string;
  accountName?: string;
  hardware: FleetHardwareSummary;
  models: string[];
  modelDetails?: Record<string, FleetModelDetails>;
  residentInstances?: MeshResidentInstance[];
  queueDepth?: number;
  backends: { kind: FleetModelServerKind; label: string; models: string[] }[];
  openaiBaseUrl?: string;
  updatedAt: number;
  sampledAt?: number;
  telemetryAgeMs?: number;
}

function backendPriority(kind: FleetModelServerKind): number {
  switch (kind) {
    case "ancilla-local":
      return 0;
    case "unsloth":
      return 1;
    case "media":
      return 2;
    case "lmstudio":
      return 3;
    case "ollama":
      return 4;
    case "vllm":
      return 5;
    default:
      return 6;
  }
}

function isServerModelWarm(srv: FleetModelServer, modelId: string): boolean {
  const detail = srv.modelDetails?.[modelId];
  if (detail?.ready === true || detail?.resident === true) return true;
  if (srv.residentModelIds && srv.residentModelIds.some((id) => id.toLowerCase() === modelId.toLowerCase())) {
    return true;
  }
  return false;
}

function buildRouteFromServer(srv: FleetModelServer, modelId: string): MeshModelRoute {
  const detail = srv.modelDetails?.[modelId];
  const warm = isServerModelWarm(srv, modelId);
  return {
    id: modelId,
    backendKind: srv.kind,
    backendLabel: srv.label,
    backendBaseUrl: srv.baseUrl.replace(/\/+$/, ""),
    ...(detail?.displayName ? { displayName: detail.displayName } : {}),
    ...(detail?.description ? { description: detail.description } : {}),
    ...(detail?.contextLength !== undefined ? { contextLength: detail.contextLength } : {}),
    ...(detail?.effectiveContextLength !== undefined ? { effectiveContextLength: detail.effectiveContextLength } : {}),
    ...(detail?.canonicalId ? { canonicalId: detail.canonicalId } : {}),
    ...(detail?.aliasFor ? { aliasFor: detail.aliasFor } : {}),
    ...(detail?.capabilities ? { capabilities: detail.capabilities } : {}),
    ...(detail?.ready !== undefined ? { ready: detail.ready } : warm ? { ready: true } : {}),
    ...(detail?.loadable !== undefined
      ? { loadable: detail.loadable }
      : srv.kind === "ancilla-local"
        ? { loadable: true }
        : {}),
    ...(detail?.onDemand !== undefined
      ? { onDemand: detail.onDemand }
      : srv.kind === "ancilla-local"
        ? { onDemand: true }
        : {}),
    ...(detail?.resident !== undefined ? { resident: detail.resident } : warm ? { resident: true } : {}),
    ...(detail?.residentGpus ? { residentGpus: detail.residentGpus } : {}),
    ...(detail?.activeRequests !== undefined ? { activeRequests: detail.activeRequests } : {}),
    ...(detail?.loading !== undefined ? { loading: detail.loading } : {}),
    ...(detail?.queueDepth !== undefined ? { queueDepth: detail.queueDepth } : {}),
    ...(detail?.estimatedVramMiB !== undefined ? { estimatedVramMiB: detail.estimatedVramMiB } : {}),
    ...(detail?.supportedReasoningEfforts !== undefined
      ? { supportedReasoningEfforts: detail.supportedReasoningEfforts }
      : {}),
    ...(detail?.defaultReasoningEffort !== undefined
      ? { defaultReasoningEffort: detail.defaultReasoningEffort }
      : {}),
    ...(detail?.supportsTools !== undefined ? { supportsTools: detail.supportsTools } : {}),
    ...(detail?.isConversational !== undefined ? { isConversational: detail.isConversational } : {}),
    ...(detail?.modelFamily !== undefined ? { modelFamily: detail.modelFamily } : {}),
    ...(detail?.hasVision !== undefined ? { hasVision: detail.hasVision } : {}),
    ...(detail?.isMoe !== undefined ? { isMoe: detail.isMoe } : {}),
    ...(detail?.parallelSlots !== undefined ? { parallelSlots: detail.parallelSlots } : {}),
  };
}

export function buildMeshModelCatalog(servers: FleetModelServer[]): {
  models: string[];
  routesByModel: Map<string, MeshModelRoute>;
  orderedServers: FleetModelServer[];
} {
  const orderedServers = [...servers]
    .filter((s) => s.reachable)
    .sort((a, b) => backendPriority(a.kind) - backendPriority(b.kind));

  const models: string[] = [];
  const routesByModel = new Map<string, MeshModelRoute>();
  const warmSelected = new Set<string>();
  for (const srv of orderedServers) {
    for (const modelId of srv.models) {
      const warm = isServerModelWarm(srv, modelId);
      if (!routesByModel.has(modelId)) {
        models.push(modelId);
        routesByModel.set(modelId, buildRouteFromServer(srv, modelId));
        if (warm) warmSelected.add(modelId);
      } else if (warm && !warmSelected.has(modelId)) {
        // Prefer whichever local backend already holds this model warm (e.g. Unsloth :8888)
        // over a cold on-disk entry in a higher-priority backend.
        routesByModel.set(modelId, buildRouteFromServer(srv, modelId));
        warmSelected.add(modelId);
      }
    }
  }
  return { models, routesByModel, orderedServers };
}

export async function buildMeshInfo(opts: {
  version: string;
  localPort?: number;
  currentRemoteUrl?: string;
  backendApiKeys?: Partial<Record<FleetModelServerKind, string>>;
  localRuntime?: LocalRuntimeManager;
  verifier?: TailscaleIdentityVerifier;
  exec?: FleetExecFn;
  probe?: FleetHttpProbeFn;
  timeoutMs?: number;
}): Promise<{ info: MeshInfoSnapshot; servers: FleetModelServer[]; routesByModel: Map<string, MeshModelRoute> }> {
  const exec = opts.exec ?? defaultExec;
  const bin = findTailscaleBinary();
  const verifier = opts.verifier ?? new TailscaleIdentityVerifier({ exec });
  const localRuntimeServer = opts.localRuntime ? await opts.localRuntime.asFleetModelServer() : null;

  const [hardware, rawServers, identity, serveResult] = await Promise.all([
    collectLocalHardware(exec),
    discoverLocalModelServers({
      probe: opts.probe,
      timeoutMs: opts.timeoutMs ?? 1200,
      backendApiKeys: opts.backendApiKeys,
      localRuntimeServer,
    }),
    verifier.snapshot(false),
    bin
      ? exec(bin, ["serve", "status", "--json"], { timeout: 3000, windowsHide: true }).catch(() => null)
      : Promise.resolve(null),
  ]);

  const { models, routesByModel, orderedServers } = buildMeshModelCatalog(rawServers);

  let openaiBaseUrl = opts.currentRemoteUrl ? `${opts.currentRemoteUrl.replace(/\/+$/, "")}${MESH_PREFIX}/v1` : undefined;
  if (!openaiBaseUrl && identity.selfDnsName) {
    const serveState = parseTailscaleServeStatus(serveResult?.stdout ?? "", identity.selfDnsName);
    const route =
      opts.localPort !== undefined
        ? serveState.routes.find((r) => matchesLocalServeTarget(r.proxyTarget, opts.localPort!))
        : undefined;
    if (route) {
      openaiBaseUrl = `${route.url.replace(/\/+$/, "")}${MESH_PREFIX}/v1`;
    } else if (opts.localPort !== undefined) {
      openaiBaseUrl = `${tailscaleUrlForPort(identity.selfDnsName, opts.localPort)}${MESH_PREFIX}/v1`;
    }
  }

  const modelDetails: Record<string, FleetModelDetails> = {};
  for (const [id, route] of routesByModel.entries()) {
    const selectedServer = orderedServers.find(
      (srv) => srv.kind === route.backendKind && srv.baseUrl.replace(/\/+$/, "") === route.backendBaseUrl,
    );
    const detail = selectedServer?.modelDetails?.[id];
    if (detail) {
      modelDetails[id] = detail;
    }
  }
  for (const srv of orderedServers) {
    if (!srv.modelDetails) continue;
    for (const [id, detail] of Object.entries(srv.modelDetails)) {
      if (!modelDetails[id]) modelDetails[id] = detail;
    }
  }

  const residentInstances: MeshResidentInstance[] = [];
  let queueDepth = 0;
  if (opts.localRuntime) {
    const runtimeStatus =
      typeof opts.localRuntime.status === "function"
        ? await opts.localRuntime.status({ refresh: false }).catch(() => null)
        : null;
    const rawInstances =
      runtimeStatus?.instances ??
      (typeof opts.localRuntime.listInstances === "function" ? opts.localRuntime.listInstances() : []);
    if (typeof runtimeStatus?.queueDepth === "number" && Number.isFinite(runtimeStatus.queueDepth)) {
      queueDepth += Math.max(0, Math.trunc(runtimeStatus.queueDepth));
    }
    for (const inst of rawInstances) {
      residentInstances.push({
        modelId: inst.modelId,
        canonicalId: inst.canonicalId ?? null,
        aliases: [...(inst.aliases ?? [])],
        gpuIds: [...inst.gpuIds],
        requestedContextLength: inst.requestedContextLength ?? inst.contextLength,
        effectiveContextLength: inst.effectiveContextLength ?? inst.contextLength,
        parallelSlots: inst.parallelSlots,
        estimatedVramMiB: inst.estimatedVramMiB,
        activeRequests: inst.activeRequests,
        status: inst.status,
        backend: "ancilla-local",
      });
    }
  }
  for (const srv of orderedServers) {
    if (srv.kind === "ancilla-local") continue;
    const warmIds = new Set<string>(srv.residentModelIds ?? []);
    for (const [id, detail] of Object.entries(srv.modelDetails ?? {})) {
      if (detail.resident === true || detail.ready === true) warmIds.add(id);
    }
    const backend: MeshResidentInstance["backend"] =
      srv.kind === "unsloth" || srv.kind === "ollama" || srv.kind === "lmstudio" || srv.kind === "vllm"
        ? srv.kind
        : "openai-compatible";
    for (const id of warmIds) {
      const detail = srv.modelDetails?.[id];
      const alreadyTracked = residentInstances.some(
        (r) =>
          r.modelId.toLowerCase() === id.toLowerCase() ||
          (detail?.canonicalId && r.canonicalId?.toLowerCase() === detail.canonicalId.toLowerCase()),
      );
      if (alreadyTracked) continue;
      residentInstances.push({
        modelId: id,
        ...(detail?.canonicalId ? { canonicalId: detail.canonicalId } : {}),
        gpuIds: detail?.residentGpus ? [...detail.residentGpus] : [],
        requestedContextLength: detail?.contextLength ?? 0,
        effectiveContextLength: detail?.effectiveContextLength ?? detail?.contextLength ?? 0,
        parallelSlots: detail?.parallelSlots ?? 1,
        estimatedVramMiB: detail?.estimatedVramMiB ?? 0,
        activeRequests: detail?.activeRequests ?? 0,
        status: detail?.loading ? "starting" : "ready",
        backend,
      });
    }
  }

  const sampledAt = hardware.sampledAt ?? Date.now();
  return {
    info: {
      ok: true,
      version: opts.version,
      hostname: hardware.hostname,
      ...(identity.selfDnsName ? { dnsName: identity.selfDnsName } : {}),
      ...(identity.selfIp ? { tailscaleIp: identity.selfIp } : {}),
      ...(identity.selfLogin ? { accountLogin: identity.selfLogin } : {}),
      ...(identity.accountName ? { accountName: identity.accountName } : {}),
      hardware,
      models,
      ...(Object.keys(modelDetails).length > 0 ? { modelDetails } : {}),
      residentInstances,
      queueDepth,
      backends: orderedServers.map((srv) => ({
        kind: srv.kind,
        label: srv.label,
        models: srv.models,
      })),
      ...(openaiBaseUrl ? { openaiBaseUrl } : {}),
      updatedAt: sampledAt,
      sampledAt,
      telemetryAgeMs: 0,
    },
    servers: orderedServers,
    routesByModel,
  };
}

const MAX_MESH_BODY_BYTES = 96 * 1024 * 1024;
const MESH_PAYLOAD_TOO_LARGE_GRACE_MS = 250;
const MESH_MEDIA_FILENAME_RE = /^[a-f0-9-]+\.(?:png|jpe?g|webp)$/i;
const ALLOWED_PROXY_POST_PATHS = new Set([
  "/v1/chat/completions",
  "/v1/responses",
  "/v1/completions",
  "/v1/embeddings",
  "/v1/images/generations",
  "/v1/images/edits",
  "/v1/chat/count_tokens",
  "/v1/messages/count_tokens",
]);

function fetchMeshMediaBuffer(
  rawUrl: string,
  extraHeaders?: Record<string, string>,
  maxBytes = MAX_MESH_BODY_BYTES,
): Promise<{ status: number; contentType: string; body: Buffer } | null> {
  return new Promise((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      resolve(null);
      return;
    }
    const transport = parsed.protocol === "https:" ? https : parsed.protocol === "http:" ? http : null;
    if (!transport) {
      resolve(null);
      return;
    }
    const agent = parsed.protocol === "https:" ? meshHttpsAgent : meshHttpAgent;
    const req = transport.request(
      parsed,
      {
        method: "GET",
        agent,
        timeout: 15_000,
        headers: { accept: "image/*,*/*;q=0.8", ...(extraHeaders ?? {}) },
      },
      (res) => {
        const status = res.statusCode ?? 502;
        if (status !== 200) {
          res.resume();
          resolve(null);
          return;
        }
        const rawType = typeof res.headers["content-type"] === "string" ? res.headers["content-type"].trim() : "";
        const contentType = /^image\//i.test(rawType) ? rawType : "image/png";
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            res.destroy();
            resolve(null);
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolve({ status, contentType, body: Buffer.concat(chunks) }));
        res.on("error", () => resolve(null));
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.on("error", () => resolve(null));
    req.end();
  });
}

class PayloadTooLargeError extends Error {}
class RequestAbortedError extends Error {}

function readRawRequestBody(req: IncomingMessage, maxBytes = MAX_MESH_BODY_BYTES): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      reject(new PayloadTooLargeError("Request body too large."));
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
      req.removeListener("close", onClose);
    };
    const onData = (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.pause();
        cleanup();
        reject(new PayloadTooLargeError("Request body too large."));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onClose = () => {
      if (settled) return;
      if (!req.complete) {
        settled = true;
        cleanup();
        reject(new RequestAbortedError("Client closed request before body completed."));
      }
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("close", onClose);
  });
}

function writeJsonResponse(
  res: ServerResponse,
  status: number,
  body: unknown,
  opts?: { headers?: Record<string, string>; onEnd?: () => void },
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload)),
    "cache-control": "no-store",
    ...opts?.headers,
  });
  res.end(payload, opts?.onEnd);
}

function sendPayloadTooLargeResponse(req: IncomingMessage, res: ServerResponse): void {
  const socket = res.socket ?? req.socket;
  const origDestroySoon = socket && typeof socket.destroySoon === "function" ? socket.destroySoon : null;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  let cleanedUp = false;
  let resFinished = false;

  const clearGraceTimer = () => {
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
  };

  const cleanupListeners = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    clearGraceTimer();
    req.removeListener("end", onReqDone);
    req.removeListener("close", onReqDone);
    req.removeListener("error", onDrainError);
  };

  const restoreAndDestroySoon = () => {
    if (!socket || socket.destroyed) return;
    if (origDestroySoon) {
      socket.destroySoon = origDestroySoon;
    }
    if (resFinished) {
      socket.destroySoon();
    }
  };

  const onDrainError = () => {
    cleanupListeners();
    restoreAndDestroySoon();
  };

  const onReqDone = () => {
    cleanupListeners();
    restoreAndDestroySoon();
  };

  // Prevent Node's resOnFinish (`connection: close`) from calling socket.destroy()
  // immediately on socket finish while unread bytes remain in kernel SO_RCVBUF.
  if (socket && origDestroySoon) {
    socket.destroySoon = function (this: typeof socket) {
      if (this.writable && !this.writableEnded) {
        this.end();
      }
    };
  }

  req.on("error", onDrainError);
  req.once("end", onReqDone);
  req.once("close", onReqDone);
  // Drain incoming body bytes without buffering so TCP close does not emit RST.
  req.resume();

  if (!res.headersSent && !res.closed && !res.destroyed && !res.writableEnded) {
    writeJsonResponse(
      res,
      413,
      { error: { message: "Request body exceeds maximum size." } },
      {
        headers: { connection: "close" },
        onEnd: () => {
          resFinished = true;
          if (socket && !socket.destroyed && !socket.writableEnded) {
            socket.end();
          }
          if (req.complete || req.destroyed || cleanedUp) {
            cleanupListeners();
            restoreAndDestroySoon();
            return;
          }
          if (!graceTimer && socket && !socket.destroyed) {
            graceTimer = setTimeout(() => {
              cleanupListeners();
              if (!socket.destroyed) {
                socket.destroy();
              }
            }, MESH_PAYLOAD_TOO_LARGE_GRACE_MS);
            graceTimer.unref();
          }
        },
      },
    );
  } else {
    cleanupListeners();
    if (socket && !socket.destroyed) {
      socket.destroy();
    }
  }
}

export async function handleMeshRequest(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  opts: {
    version: string;
    localPort?: number;
    currentRemoteUrl?: string;
    remotePeerOrigins?: readonly string[];
    backendConfig: () => MeshBackendConfig;
    localRuntime?: LocalRuntimeManager;
    verifier?: TailscaleIdentityVerifier;
    exec?: FleetExecFn;
    probe?: FleetHttpProbeFn;
    timeoutMs?: number;
    waitTimeoutMs?: number;
    cache?: MeshCache;
    maxBodyBytes?: number;
    onLocalRuntimeChanged?: () => void;
  },
): Promise<boolean> {
  if (!isMeshPath(path)) return false;
  const sub = path.slice(MESH_PREFIX.length);
  const method = (req.method ?? "GET").toUpperCase();
  const { backendApiKeys } = opts.backendConfig();
  const cache = opts.cache ?? (opts.probe || opts.exec ? new MeshCache() : defaultMeshCache);
  const query = (() => {
    try {
      return new URL(req.url ?? path, "http://127.0.0.1").searchParams;
    } catch {
      return new URLSearchParams();
    }
  })();

  if (method === "GET" && sub.startsWith("/media/")) {
    const filename = sub.slice("/media/".length);
    if (!MESH_MEDIA_FILENAME_RE.test(filename)) {
      writeJsonResponse(res, 400, { error: { message: "Invalid media filename." } });
      return true;
    }

    const { orderedServers } = await cache.getCatalog({
      backendApiKeys,
      localRuntime: opts.localRuntime,
      probe: opts.probe,
      timeoutMs: opts.timeoutMs,
    });
    if (res.closed || res.destroyed || res.writableEnded) return true;
    const mediaServers = orderedServers.filter((srv) => srv.kind === "media");
    for (const srv of mediaServers) {
      const root = srv.baseUrl.replace(/\/+$/, "").replace(/\/v1$/i, "");
      const headers = backendApiKeys.media ? { authorization: `Bearer ${backendApiKeys.media}` } : undefined;
      const fetched = await fetchMeshMediaBuffer(`${root}/v1/media/${filename}`, headers);
      if (res.closed || res.destroyed || res.writableEnded) return true;
      if (fetched) {
        res.writeHead(200, {
          "content-type": fetched.contentType,
          "content-length": fetched.body.length,
          "cache-control": "public, max-age=86400",
        });
        res.end(fetched.body);
        return true;
      }
    }

    const peerOrigins = (opts.remotePeerOrigins ?? []).filter((origin) => isLocalOrTailscaleUrl(origin));
    for (const origin of peerOrigins) {
      const fetched = await fetchMeshMediaBuffer(`${origin.replace(/\/+$/, "")}/api/mesh/media/${filename}`);
      if (res.closed || res.destroyed || res.writableEnded) return true;
      if (fetched) {
        res.writeHead(200, {
          "content-type": fetched.contentType,
          "content-length": fetched.body.length,
          "cache-control": "public, max-age=86400",
        });
        res.end(fetched.body);
        return true;
      }
    }

    if (res.closed || res.destroyed || res.writableEnded) return true;
    writeJsonResponse(res, 404, { error: { message: "Media file not found." } });
    return true;
  }

  if (method === "GET" && sub === "/info") {
    const forceRefresh = query.get("refresh") === "1" || query.get("refresh") === "true";
    const { info } = await cache.getInfo({
      version: opts.version,
      localPort: opts.localPort,
      currentRemoteUrl: opts.currentRemoteUrl,
      backendApiKeys,
      localRuntime: opts.localRuntime,
      verifier: opts.verifier,
      exec: opts.exec,
      probe: opts.probe,
      timeoutMs: opts.timeoutMs,
      forceRefresh,
    });
    if (res.closed || res.destroyed || res.writableEnded) return true;
    const ageMs =
      typeof info.telemetryAgeMs === "number" && Number.isFinite(info.telemetryAgeMs) && info.telemetryAgeMs >= 0
        ? Math.round(info.telemetryAgeMs)
        : typeof info.sampledAt === "number"
          ? Math.max(0, Date.now() - info.sampledAt)
          : 0;
    writeJsonResponse(res, 200, info, {
      headers: {
        "x-ancilla-telemetry-age-ms": String(ageMs),
      },
    });
    return true;
  }

  if (method === "GET" && sub === "/v1/models") {
    const { models, routesByModel } = await cache.getCatalog({
      backendApiKeys,
      localRuntime: opts.localRuntime,
      probe: opts.probe,
      timeoutMs: opts.timeoutMs,
    });
    if (res.closed || res.destroyed || res.writableEnded) return true;
    writeJsonResponse(res, 200, {
      object: "list",
      data: models.map((id) => {
        const route = routesByModel.get(id);
        return {
          id,
          object: "model",
          created: 0,
          owned_by: route?.backendLabel ?? "ancilla-mesh",
          ...(route?.displayName ? { display_name: route.displayName } : {}),
          ...(route?.description ? { description: route.description } : {}),
          ...(route?.contextLength !== undefined ? { context_length: route.contextLength } : {}),
          ...(route?.canonicalId ? { canonical_id: route.canonicalId } : {}),
          ...(route?.aliasFor ? { alias_for: route.aliasFor } : {}),
          ...(route?.capabilities ? { capabilities: route.capabilities } : {}),
          ...(route?.ready !== undefined ? { ready: route.ready } : {}),
          ...(route?.loadable !== undefined ? { loadable: route.loadable } : {}),
          ...(route?.onDemand !== undefined ? { on_demand: route.onDemand } : {}),
          ...(route?.resident !== undefined ? { resident: route.resident } : {}),
          ...(route?.residentGpus ? { resident_gpus: route.residentGpus } : {}),
          ...(route?.activeRequests !== undefined ? { active_requests: route.activeRequests } : {}),
          ...(route?.loading !== undefined ? { loading: route.loading } : {}),
          ...(route?.queueDepth !== undefined ? { queue_depth: route.queueDepth } : {}),
          ...(route?.effectiveContextLength !== undefined
            ? { effective_context_length: route.effectiveContextLength }
            : {}),
          ...(route?.estimatedVramMiB !== undefined ? { estimated_vram_mib: route.estimatedVramMiB } : {}),
          ...(route?.supportedReasoningEfforts !== undefined
            ? { supported_reasoning_efforts: route.supportedReasoningEfforts }
            : {}),
          ...(route?.defaultReasoningEffort !== undefined
            ? { default_reasoning_effort: route.defaultReasoningEffort }
            : {}),
          ...(route?.supportsTools !== undefined ? { supports_tools: route.supportsTools } : {}),
          ...(route?.isConversational !== undefined ? { is_conversational: route.isConversational } : {}),
          ...(route?.modelFamily !== undefined ? { model_family: route.modelFamily } : {}),
          ...(route?.hasVision !== undefined ? { has_vision: route.hasVision } : {}),
          ...(route?.isMoe !== undefined ? { is_moe: route.isMoe } : {}),
          ...(route?.parallelSlots !== undefined ? { parallel_slots: route.parallelSlots } : {}),
        };
      }),
    });
    return true;
  }

  // Native llama.cpp introspection and KV-cache slot checkpoint endpoints.
  if (method === "GET" && sub === "/v1/props") {
    if (!opts.localRuntime?.enabled) {
      writeJsonResponse(res, 503, { error: { message: "Built-in local runtime is not enabled." } });
      return true;
    }
    const result = await opts.localRuntime.fetchProps(query.get("model"));
    if (res.closed || res.destroyed || res.writableEnded) return true;
    writeJsonResponse(res, result.status, result.body);
    return true;
  }

  if (method === "GET" && sub === "/v1/slots") {
    if (!opts.localRuntime?.enabled) {
      writeJsonResponse(res, 503, { error: { message: "Built-in local runtime is not enabled." } });
      return true;
    }
    const result = await opts.localRuntime.fetchSlots(query.get("model"));
    if (res.closed || res.destroyed || res.writableEnded) return true;
    writeJsonResponse(res, result.status, result.body);
    return true;
  }

  const slotActionMatch = /^\/v1\/slots\/(\d+)$/.exec(sub);
  if (method === "POST" && slotActionMatch) {
    if (!opts.localRuntime?.enabled) {
      writeJsonResponse(res, 503, { error: { message: "Built-in local runtime is not enabled." } });
      return true;
    }
    let rawBody: Buffer;
    try {
      rawBody = await readRawRequestBody(req, 64 * 1024);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) sendPayloadTooLargeResponse(req, res);
      else if (!res.headersSent) writeJsonResponse(res, 400, { error: { message: "Failed to read request body." } });
      return true;
    }
    if (res.closed || res.destroyed || res.writableEnded) return true;
    let parsed: Record<string, unknown> = {};
    if (rawBody.length > 0) {
      try {
        const obj = JSON.parse(rawBody.toString("utf8"));
        if (obj && typeof obj === "object" && !Array.isArray(obj)) parsed = obj as Record<string, unknown>;
      } catch {
        writeJsonResponse(res, 400, { error: { message: "Invalid JSON body." } });
        return true;
      }
    }
    const slotId = Number.parseInt(slotActionMatch[1]!, 10);
    const actionRaw = query.get("action") ?? (typeof parsed["action"] === "string" ? parsed["action"] : "");
    if (actionRaw !== "save" && actionRaw !== "restore" && actionRaw !== "erase") {
      writeJsonResponse(res, 400, { error: { message: 'action must be "save", "restore", or "erase".' } });
      return true;
    }
    const model = query.get("model") ?? (typeof parsed["model"] === "string" ? parsed["model"] : null);
    const filename = typeof parsed["filename"] === "string" ? parsed["filename"] : undefined;
    try {
      const result = await opts.localRuntime.executeSlotAction({
        modelId: model,
        slotId,
        action: actionRaw,
        ...(filename ? { filename } : {}),
      });
      if (!res.closed && !res.destroyed && !res.writableEnded) {
        writeJsonResponse(res, result.status, result.body);
      }
    } catch (err) {
      if (!res.closed && !res.destroyed && !res.writableEnded) {
        const status = err instanceof RuntimeValidationError ? err.status : 500;
        writeJsonResponse(res, status, { error: { message: err instanceof Error ? err.message : String(err) } });
      }
    }
    return true;
  }

  if (method === "POST" && sub === "/v1/tokenize") {
    if (!opts.localRuntime?.enabled) {
      writeJsonResponse(res, 503, { error: { message: "Built-in local runtime is not enabled." } });
      return true;
    }
    let rawBody: Buffer;
    try {
      rawBody = await readRawRequestBody(req);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) sendPayloadTooLargeResponse(req, res);
      else if (!res.headersSent) writeJsonResponse(res, 400, { error: { message: "Failed to read request body." } });
      return true;
    }
    if (res.closed || res.destroyed || res.writableEnded) return true;
    let parsed: Record<string, unknown> = {};
    try {
      const obj = JSON.parse(rawBody.toString("utf8"));
      if (obj && typeof obj === "object" && !Array.isArray(obj)) parsed = obj as Record<string, unknown>;
    } catch {
      writeJsonResponse(res, 400, { error: { message: "Invalid JSON body." } });
      return true;
    }
    const modelId = typeof parsed["model"] === "string" ? parsed["model"].trim() : "";
    const result = await opts.localRuntime.countTokens(modelId, {
      ...(Array.isArray(parsed["messages"]) ? { messages: parsed["messages"] as unknown[] } : {}),
      ...(typeof parsed["content"] === "string" ? { content: parsed["content"] } : {}),
      ...(parsed["system"] !== undefined ? { system: parsed["system"] } : {}),
    });
    if (res.closed || res.destroyed || res.writableEnded) return true;
    if (!result) {
      writeJsonResponse(res, 503, {
        error: { message: modelId ? `Model "${modelId}" is not currently loaded.` : "No local model is currently loaded." },
      });
      return true;
    }
    writeJsonResponse(res, result.status, result.body);
    return true;
  }

  if (method === "POST" && ALLOWED_PROXY_POST_PATHS.has(sub)) {
    let rawBody: Buffer;
    try {
      rawBody = await readRawRequestBody(req, opts.maxBodyBytes ?? MAX_MESH_BODY_BYTES);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendPayloadTooLargeResponse(req, res);
      } else if (err instanceof RequestAbortedError || res.closed || res.destroyed || res.writableEnded) {
        if (!res.destroyed) res.destroy();
        if (!req.destroyed) req.destroy();
      } else if (!res.headersSent) {
        writeJsonResponse(
          res,
          400,
          { error: { message: "Failed to read request body." } },
          {
            headers: { connection: "close" },
            onEnd: () => {
              if (!req.destroyed) req.destroy();
            },
          },
        );
      }
      return true;
    }

    if (res.closed || res.destroyed || res.writableEnded) {
      return true;
    }

    const abortController = new AbortController();
    let clientAborted = false;
    const onResClose = () => {
      if (!res.writableEnded) {
        clientAborted = true;
        abortController.abort();
      }
    };
    res.once("close", onResClose);

    let parsedBodyObj: Record<string, unknown> | null = null;
    let requestedModel: string | null = null;
    try {
      const parsed = JSON.parse(rawBody.toString("utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        parsedBodyObj = parsed as Record<string, unknown>;
        if (typeof parsedBodyObj["model"] === "string" && parsedBodyObj["model"].trim()) {
          requestedModel = parsedBodyObj["model"].trim();
        }
      }
    } catch {
      requestedModel = null;
    }

    let catalog: MeshCatalogResult;
    try {
      catalog = await cache.getCatalog({
        backendApiKeys,
        localRuntime: opts.localRuntime,
        probe: opts.probe,
        timeoutMs: opts.timeoutMs,
        requestedModel,
      });
    } catch (err) {
      res.removeListener("close", onResClose);
      if (clientAborted || res.closed || res.destroyed || res.writableEnded) return true;
      throw err;
    }

    if (clientAborted || abortController.signal.aborted || res.closed || res.destroyed || res.writableEnded) {
      res.removeListener("close", onResClose);
      return true;
    }

    const { orderedServers, routesByModel } = catalog;
    const route = requestedModel ? routesByModel.get(requestedModel) : undefined;
    const fallbackServer =
      (sub.startsWith("/v1/images/") ? orderedServers.find((s) => s.kind === "media") : undefined) ?? orderedServers[0];
    const targetKind = route?.backendKind ?? fallbackServer?.kind;
    let targetBaseUrl = route?.backendBaseUrl ?? fallbackServer?.baseUrl?.replace(/\/+$/, "");

    if (!targetBaseUrl || !targetKind) {
      res.removeListener("close", onResClose);
      writeJsonResponse(res, 503, {
        error: {
          message: "No local model server is currently reachable on this machine.",
          type: "service_unavailable",
        },
      });
      return true;
    }

    // Handle native count_tokens directly against resident llama.cpp / Transformers workers without cold-loading.
    if (
      targetKind === "ancilla-local" &&
      opts.localRuntime &&
      (sub === "/v1/chat/count_tokens" || sub === "/v1/messages/count_tokens")
    ) {
      res.removeListener("close", onResClose);
      const countRes = await opts.localRuntime.countTokens(requestedModel ?? "", {
        ...(Array.isArray(parsedBodyObj?.["messages"]) ? { messages: parsedBodyObj!["messages"] as unknown[] } : {}),
        ...(typeof parsedBodyObj?.["content"] === "string" ? { content: parsedBodyObj!["content"] } : {}),
        ...(parsedBodyObj?.["system"] !== undefined ? { system: parsedBodyObj["system"] } : {}),
      });
      if (res.closed || res.destroyed || res.writableEnded) return true;
      if (!countRes) {
        writeJsonResponse(res, 503, {
          error: { message: "Model is not loaded yet; exact token count becomes available once resident." },
        });
        return true;
      }
      writeJsonResponse(res, countRes.status, countRes.body);
      return true;
    }

    // Coordinate VRAM with external visual media workers before starting image generation/editing.
    if (targetKind === "media" && sub.startsWith("/v1/images/") && opts.localRuntime?.enabled) {
      const beforeCount = opts.localRuntime.listInstances?.().length ?? 0;
      await opts.localRuntime.unloadIdleForExternalVram().catch(() => undefined);
      const afterCount = opts.localRuntime.listInstances?.().length ?? 0;
      if (afterCount !== beforeCount) {
        cache.invalidate();
        opts.onLocalRuntimeChanged?.();
      }
      if (clientAborted || abortController.signal.aborted || res.closed || res.destroyed || res.writableEnded) {
        res.removeListener("close", onResClose);
        return true;
      }
    }

    let localApiKey = backendApiKeys[targetKind];
    let releaseLocalLease: (() => void) | null = null;
    const releaseCurrentLease = (): void => {
      const fn = releaseLocalLease;
      releaseLocalLease = null;
      fn?.();
    };
    let localRuntimeMetaHeaders: Record<string, string> | null = null;
    let lastLocalPort: number | null = null;
    let retryReason: "shutting_down" | "loading" | "error" | null = null;
    const isAncillaLocal = targetKind === "ancilla-local" && Boolean(opts.localRuntime);
    const isExternalLocalRetryable =
      targetKind === "unsloth" ||
      targetKind === "ollama" ||
      targetKind === "lmstudio" ||
      targetKind === "vllm" ||
      (targetKind as string) === "llamacpp";
    const localTargetModelId = isAncillaLocal
      ? (requestedModel ?? fallbackServer?.activeModel ?? fallbackServer?.models[0] ?? null)
      : null;

    if (isAncillaLocal && !localTargetModelId) {
      res.removeListener("close", onResClose);
      writeJsonResponse(res, 400, { error: { message: "model is required." } });
      return true;
    }

    const rawGpuHint = typeof req.headers["x-ancilla-gpu-ids"] === "string" ? req.headers["x-ancilla-gpu-ids"] : null;
    const requestedGpuIds = rawGpuHint
      ? rawGpuHint
          .split(",")
          .map((s) => Number.parseInt(s.trim(), 10))
          .filter((n) => Number.isInteger(n) && n >= 0)
      : [];

    const rawWaitTimeout =
      typeof req.headers["x-ancilla-wait-timeout-ms"] === "string"
        ? req.headers["x-ancilla-wait-timeout-ms"].trim()
        : "";
    const headerWaitTimeoutMs =
      /^\d+$/.test(rawWaitTimeout) && Number.isFinite(Number(rawWaitTimeout))
        ? Number.parseInt(rawWaitTimeout, 10)
        : undefined;
    const waitTimeoutMs = headerWaitTimeoutMs ?? opts.waitTimeoutMs;

    const acquireLocalBackend = async (): Promise<boolean> => {
      if (!isAncillaLocal || !opts.localRuntime || !localTargetModelId) return true;
      if (clientAborted || abortController.signal.aborted || res.closed || res.destroyed || res.writableEnded) {
        res.removeListener("close", onResClose);
        return false;
      }
      const beforeInstanceKey = (opts.localRuntime.listInstances?.() ?? [])
        .map((i) => `${i.instanceId}:${i.status}:${i.effectiveContextLength}`)
        .sort()
        .join("|");
      try {
        const handle = await opts.localRuntime.ensureModelReady(localTargetModelId, {
          acquireLease: true,
          ...(requestedGpuIds.length > 0 ? { gpuIds: requestedGpuIds } : {}),
          ...(waitTimeoutMs !== undefined ? { waitTimeoutMs } : {}),
          signal: abortController.signal,
        });
        releaseLocalLease = handle.releaseLease ?? handle.acquireRequestLease();
        const afterInstanceKey = (opts.localRuntime.listInstances?.() ?? [])
          .map((i) => `${i.instanceId}:${i.status}:${i.effectiveContextLength}`)
          .sort()
          .join("|");
        if (afterInstanceKey !== beforeInstanceKey) {
          cache.invalidate();
          opts.onLocalRuntimeChanged?.();
        }
        if (clientAborted || abortController.signal.aborted || res.closed || res.destroyed || res.writableEnded) {
          releaseCurrentLease();
          res.removeListener("close", onResClose);
          return false;
        }
        targetBaseUrl = handle.upstreamBaseUrl;
        localApiKey = handle.apiKey;
        lastLocalPort = typeof handle.port === "number" ? handle.port : null;
        localRuntimeMetaHeaders = {
          "x-ancilla-context-length": String(handle.instance.contextLength),
          "x-ancilla-parallel-slots": String(handle.instance.parallelSlots),
        };
        return true;
      } catch (err) {
        releaseCurrentLease();
        const afterInstanceKey = (opts.localRuntime.listInstances?.() ?? [])
          .map((i) => `${i.instanceId}:${i.status}:${i.effectiveContextLength}`)
          .sort()
          .join("|");
        if (afterInstanceKey !== beforeInstanceKey) {
          cache.invalidate();
          opts.onLocalRuntimeChanged?.();
        }
        res.removeListener("close", onResClose);
        if (clientAborted || res.closed || res.destroyed || res.writableEnded) return false;
        const status =
          err instanceof RuntimeBusyError
            ? 409
            : err instanceof RuntimeModelNotFoundError
              ? 404
              : 502;
        const busyDetails = err instanceof RuntimeBusyError ? err.details : undefined;
        const retryable = err instanceof RuntimeBusyError ? err.retryable : undefined;
        writeJsonResponse(res, status, {
          error: {
            message: err instanceof Error ? err.message : String(err),
            type: status === 409 ? "runtime_busy" : "local_runtime_error",
            ...(retryable !== undefined ? { retryable } : {}),
            ...(busyDetails?.reason ? { reason: busyDetails.reason } : {}),
            ...(busyDetails ? { details: busyDetails } : {}),
          },
        });
        return false;
      }
    };

    if (!(await acquireLocalBackend())) {
      return true;
    }

    // Target URL is `${targetBaseUrl}${sub.slice('/v1'.length)}` (since targetBaseUrl already ends with /v1).
    const suffix = sub.slice("/v1".length);
    res.socket?.setNoDelay?.(true);

    const maxProxyAttempts = (isAncillaLocal && opts.localRuntime?.enabled === true) || isExternalLocalRetryable ? 2 : 1;
    const sleepProxyBackoff = (ms: number): Promise<void> =>
      new Promise<void>((r) => {
        if (clientAborted || abortController.signal.aborted || ms <= 0) {
          r();
          return;
        }
        const onAb = () => {
          clearTimeout(t);
          r();
        };
        const t = setTimeout(() => {
          abortController.signal.removeEventListener("abort", onAb);
          r();
        }, ms);
        abortController.signal.addEventListener("abort", onAb, { once: true });
      });
    for (let proxyAttempt = 0; proxyAttempt < maxProxyAttempts; proxyAttempt += 1) {
      if (proxyAttempt > 0) {
        if (clientAborted || abortController.signal.aborted || res.closed || res.destroyed || res.writableEnded) {
          res.removeListener("close", onResClose);
          return true;
        }
        if (isAncillaLocal) {
          if ((retryReason === "shutting_down" || retryReason === "error") && lastLocalPort !== null) {
            await opts.localRuntime?.invalidateUnhealthyPort?.(
              lastLocalPort,
              retryReason === "shutting_down" ? "upstream returned 503 shutting down" : "upstream connection failed",
            ).catch(() => undefined);
            lastLocalPort = null;
          } else if (retryReason === "loading") {
            await sleepProxyBackoff(250);
          }
          retryReason = null;
          if (!(await acquireLocalBackend())) return true;
        } else {
          const waitMs = retryReason === "shutting_down" ? 400 : 250;
          retryReason = null;
          await sleepProxyBackoff(waitMs);
          if (clientAborted || abortController.signal.aborted || res.closed || res.destroyed || res.writableEnded) {
            res.removeListener("close", onResClose);
            return true;
          }
        }
      }

      let upstreamUrl: URL;
      try {
        upstreamUrl = new URL(`${targetBaseUrl.replace(/\/v1$/i, "")}/v1${suffix}`);
      } catch {
        releaseCurrentLease();
        res.removeListener("close", onResClose);
        writeJsonResponse(res, 502, { error: { message: "Invalid upstream model server URL." } });
        return true;
      }

      const upstreamHeaders: Record<string, string | number> = {
        "content-type": typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : "application/json",
        "content-length": rawBody.length,
        accept: typeof req.headers["accept"] === "string" ? req.headers["accept"] : "application/json, text/event-stream",
        ...(localApiKey ? { authorization: `Bearer ${localApiKey}` } : {}),
      };

      const canRetryLocal = isAncillaLocal && proxyAttempt + 1 < maxProxyAttempts && opts.localRuntime?.enabled === true;
      const canRetryPreHeader503 = canRetryLocal || (isExternalLocalRetryable && proxyAttempt + 1 < maxProxyAttempts);

      const outcome = await new Promise<"done" | "retry">((resolve) => {
        let settled = false;
        let pausedForDrain = false;
        let upstreamResRef: IncomingMessage | null = null;
        let upstreamReqRef: http.ClientRequest | null = null;
        let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

        const onDrain = () => {
          if (pausedForDrain) {
            pausedForDrain = false;
            upstreamResRef?.resume();
          }
        };
        const onResError = () => {
          clientAborted = true;
          abortController.abort();
        };
        const onAbort = () => {
          upstreamReqRef?.destroy();
          upstreamResRef?.destroy();
          settle("done");
        };
        const settle = (result: "done" | "retry") => {
          if (settled) return;
          settled = true;
          if (keepaliveTimer) {
            clearInterval(keepaliveTimer);
            keepaliveTimer = null;
          }
          releaseCurrentLease();
          if (result === "done") {
            res.removeListener("close", onResClose);
          }
          res.removeListener("drain", onDrain);
          res.removeListener("error", onResError);
          abortController.signal.removeEventListener("abort", onAbort);
          resolve(result);
        };

        if (clientAborted || abortController.signal.aborted || res.closed || res.destroyed || res.writableEnded) {
          settle("done");
          return;
        }

        res.on("drain", onDrain);
        res.on("error", onResError);
        abortController.signal.addEventListener("abort", onAbort, { once: true });

        const transport = upstreamUrl.protocol === "https:" ? https : http;
        const agent = upstreamUrl.protocol === "https:" ? meshHttpsAgent : meshHttpAgent;
        const upstreamReq = transport.request(
          upstreamUrl,
          {
            method: "POST",
            agent,
            headers: upstreamHeaders,
            timeout: 600_000,
            signal: abortController.signal,
          },
          (upstreamRes) => {
            upstreamResRef = upstreamRes;
            if (clientAborted || abortController.signal.aborted || res.closed || res.destroyed || res.writableEnded) {
              upstreamRes.destroy();
              settle("done");
              return;
            }
            const statusCode = upstreamRes.statusCode ?? 502;
            // If a local worker or external local backend returned 503 before any response headers were committed
            // (e.g. "server is shutting down" / "Loading model" / "unavailable"), inspect the brief body and retry once.
            if (canRetryPreHeader503 && statusCode === 503 && !res.headersSent) {
              const errChunks: Buffer[] = [];
              let errBytes = 0;
              let bodyEnded = false;
              upstreamRes.on("data", (c: Buffer) => {
                if (errBytes < 4096) {
                  errChunks.push(c);
                  errBytes += c.length;
                }
              });
              upstreamRes.on("end", () => {
                bodyEnded = true;
                const bodyText = Buffer.concat(errChunks).toString("utf8");
                if (/shutting down|loading model|unavailable/i.test(bodyText) && !clientAborted && !abortController.signal.aborted) {
                  retryReason = /shutting down/i.test(bodyText) ? "shutting_down" : "loading";
                  settle("retry");
                  return;
                }
                if (!res.headersSent && !res.closed && !res.destroyed && !res.writableEnded) {
                  res.writeHead(statusCode, {
                    "content-type": upstreamRes.headers["content-type"] ?? "application/json; charset=utf-8",
                    "cache-control": "no-store",
                    ...(localRuntimeMetaHeaders ?? {}),
                  });
                  res.end(bodyText);
                }
                settle("done");
              });
              const onAbrupt503 = () => {
                if (bodyEnded) return;
                if (canRetryPreHeader503 && !res.headersSent && !clientAborted && !abortController.signal.aborted) {
                  retryReason = "shutting_down";
                  settle("retry");
                } else {
                  settle("done");
                }
              };
              upstreamRes.on("error", onAbrupt503);
              upstreamRes.on("close", onAbrupt503);
              return;
            }

            const contentType = upstreamRes.headers["content-type"] ?? "application/json; charset=utf-8";
            const isEventStream = /text\/event-stream/i.test(String(contentType));
            res.writeHead(statusCode, {
              "content-type": contentType,
              "cache-control": "no-store",
              "x-accel-buffering": "no",
              ...(localRuntimeMetaHeaders ?? {}),
            });
            res.flushHeaders?.();
            let lastChunkAt = Date.now();
            if (isEventStream) {
              keepaliveTimer = setInterval(() => {
                if (settled || clientAborted || abortController.signal.aborted || res.closed || res.destroyed || res.writableEnded) {
                  if (keepaliveTimer) {
                    clearInterval(keepaliveTimer);
                    keepaliveTimer = null;
                  }
                  return;
                }
                if (pausedForDrain) return;
                if (Date.now() - lastChunkAt < 14_000) return;
                lastChunkAt = Date.now();
                try {
                  res.write(": keepalive\n\n");
                } catch {
                  /* ignore write race on closing socket */
                }
              }, 15_000);
              keepaliveTimer.unref?.();
            }
            upstreamRes.on("data", (chunk: Buffer) => {
              if (clientAborted || abortController.signal.aborted || res.closed || res.destroyed || res.writableEnded) {
                upstreamRes.destroy();
                settle("done");
                return;
              }
              lastChunkAt = Date.now();
              const ok = res.write(chunk);
              if (!ok && !pausedForDrain) {
                pausedForDrain = true;
                upstreamRes.pause();
              }
            });
            let upstreamEnded = false;
            upstreamRes.on("end", () => {
              upstreamEnded = true;
              if (!res.writableEnded && !res.closed && !res.destroyed) res.end();
              settle("done");
            });
            const finishAbruptStream = (reason: string) => {
              if (upstreamEnded) return;
              if (!clientAborted && !abortController.signal.aborted && !res.writableEnded && !res.closed && !res.destroyed) {
                if (isEventStream) {
                  try {
                    res.write(
                      `data: ${JSON.stringify({
                        error: {
                          code: 503,
                          message: `server is shutting down (${reason})`,
                          type: "unavailable_error",
                        },
                      })}\n\n`,
                    );
                  } catch {
                    /* ignore write race on closing socket */
                  }
                  res.end();
                } else {
                  res.destroy();
                }
              }
              settle("done");
            };
            upstreamRes.on("error", (err) => finishAbruptStream(err instanceof Error ? err.message : "upstream stream error"));
            upstreamRes.on("aborted", () => finishAbruptStream("upstream stream aborted"));
            upstreamRes.on("close", () => finishAbruptStream("upstream connection closed prematurely"));
          },
        );
        upstreamReqRef = upstreamReq;
        upstreamReq.setNoDelay?.(true);

        upstreamReq.on("timeout", () => {
          upstreamReq.destroy();
          if (!clientAborted && !res.headersSent && !res.closed && !res.destroyed && !res.writableEnded) {
            writeJsonResponse(res, 504, { error: { message: "Upstream model server timed out." } });
          } else if (!res.writableEnded && !res.closed && !res.destroyed) {
            res.end();
          }
          settle("done");
        });

        upstreamReq.on("error", (err) => {
          if (clientAborted || abortController.signal.aborted) {
            settle("done");
            return;
          }
          if (canRetryLocal && !res.headersSent) {
            retryReason = "error";
            settle("retry");
            return;
          }
          const errCode = (err as NodeJS.ErrnoException | null)?.code;
          const errMsg = err instanceof Error ? err.message : String(err);
          if (
            canRetryPreHeader503 &&
            !res.headersSent &&
            upstreamReq.reusedSocket &&
            (errCode === "ECONNRESET" || /socket hang up/i.test(errMsg))
          ) {
            retryReason = "shutting_down";
            settle("retry");
            return;
          }
          if (!res.headersSent && !res.closed && !res.destroyed && !res.writableEnded) {
            writeJsonResponse(res, 502, {
              error: { message: `Upstream model server error: ${errMsg}` },
            });
          } else if (!res.writableEnded && !res.closed && !res.destroyed) {
            res.end();
          }
          settle("done");
        });

        upstreamReq.end(rawBody);
      });

      if (outcome !== "retry") break;
    }
    return true;
  }

  if (res.closed || res.destroyed || res.writableEnded) {
    return true;
  }
  writeJsonResponse(
    res,
    404,
    { error: { message: "Unknown mesh endpoint." } },
    method !== "GET" && method !== "HEAD" && !req.complete ? { headers: { connection: "close" } } : undefined,
  );
  return true;
}
