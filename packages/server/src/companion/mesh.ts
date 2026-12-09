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
} from "./fleet.js";
import { findTailscaleBinary, matchesLocalServeTarget, parseTailscaleServeStatus, tailscaleUrlForPort } from "./tunnel.js";

const execFileAsync = promisify(execFile);
const defaultExec: FleetExecFn = (file, args, options) => execFileAsync(file, args, options);

const meshHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });
const meshHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16 });

const MESH_CATALOG_TTL_MS = 30_000;
const MESH_CATALOG_MISS_REFRESH_MS = 2_000;
const MESH_INFO_TTL_MS = 30_000;
const MESH_INFO_STALE_TTL_MS = 300_000;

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

  async getCatalog(opts: {
    backendApiKeys?: Partial<Record<FleetModelServerKind, string>>;
    probe?: FleetHttpProbeFn;
    timeoutMs?: number;
    requestedModel?: string | null;
  }): Promise<MeshCatalogResult> {
    const keys = opts.backendApiKeys ?? {};
    const fingerprint = fingerprintBackendKeys(keys);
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
    const task = discoverLocalModelServers({
      probe: opts.probe,
      timeoutMs: opts.timeoutMs ?? 1200,
      backendApiKeys: keys,
    })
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
    verifier?: TailscaleIdentityVerifier;
    exec?: FleetExecFn;
    probe?: FleetHttpProbeFn;
    timeoutMs?: number;
  }): Promise<{ info: MeshInfoSnapshot; servers: FleetModelServer[]; routesByModel: Map<string, MeshModelRoute> }> {
    const keys = opts.backendApiKeys ?? {};
    const fingerprint = fingerprintBackendKeys(keys);
    const now = Date.now();
    const cur = this.info;
    if (cur && cur.keyFingerprint === fingerprint) {
      const ageMs = now - cur.fetchedAt;
      if (ageMs < MESH_INFO_TTL_MS) {
        return cur.value;
      }
      if (ageMs < MESH_INFO_STALE_TTL_MS) {
        if (!this.inflightInfo) {
          const refreshTask = buildMeshInfo(opts)
            .then((value) => {
              this.info = { fetchedAt: Date.now(), keyFingerprint: fingerprint, value };
              this.catalog = {
                models: value.info.models,
                routesByModel: value.routesByModel,
                orderedServers: value.servers,
                fetchedAt: Date.now(),
                keyFingerprint: fingerprint,
              };
              return value;
            })
            .finally(() => {
              this.inflightInfo = null;
            });
          this.inflightInfo = refreshTask;
          void refreshTask.catch(() => undefined);
        }
        return cur.value;
      }
    }
    if (this.inflightInfo) {
      return this.inflightInfo;
    }
    const task = buildMeshInfo(opts)
      .then((value) => {
        this.info = { fetchedAt: Date.now(), keyFingerprint: fingerprint, value };
        this.catalog = {
          models: value.info.models,
          routesByModel: value.routesByModel,
          orderedServers: value.servers,
          fetchedAt: Date.now(),
          keyFingerprint: fingerprint,
        };
        return value;
      })
      .finally(() => {
        this.inflightInfo = null;
      });
    this.inflightInfo = task;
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
  capabilities?: string[];
  ready?: boolean;
  supportedReasoningEfforts?: ReasoningEffort[];
  defaultReasoningEffort?: ReasoningEffort | null;
  supportsTools?: boolean;
  isConversational?: boolean;
  modelFamily?: string;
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
  backends: { kind: FleetModelServerKind; label: string; models: string[] }[];
  openaiBaseUrl?: string;
  updatedAt: number;
}

function backendPriority(kind: FleetModelServerKind): number {
  switch (kind) {
    case "unsloth":
      return 0;
    case "media":
      return 1;
    case "lmstudio":
      return 2;
    case "ollama":
      return 3;
    case "vllm":
      return 4;
    default:
      return 5;
  }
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
  for (const srv of orderedServers) {
    for (const modelId of srv.models) {
      if (!routesByModel.has(modelId)) {
        const detail = srv.modelDetails?.[modelId];
        models.push(modelId);
        routesByModel.set(modelId, {
          id: modelId,
          backendKind: srv.kind,
          backendLabel: srv.label,
          backendBaseUrl: srv.baseUrl.replace(/\/+$/, ""),
          ...(detail?.displayName ? { displayName: detail.displayName } : {}),
          ...(detail?.description ? { description: detail.description } : {}),
          ...(detail?.contextLength !== undefined ? { contextLength: detail.contextLength } : {}),
          ...(detail?.capabilities ? { capabilities: detail.capabilities } : {}),
          ...(detail?.ready !== undefined ? { ready: detail.ready } : {}),
          ...(detail?.supportedReasoningEfforts !== undefined
            ? { supportedReasoningEfforts: detail.supportedReasoningEfforts }
            : {}),
          ...(detail?.defaultReasoningEffort !== undefined
            ? { defaultReasoningEffort: detail.defaultReasoningEffort }
            : {}),
          ...(detail?.supportsTools !== undefined ? { supportsTools: detail.supportsTools } : {}),
          ...(detail?.isConversational !== undefined ? { isConversational: detail.isConversational } : {}),
          ...(detail?.modelFamily !== undefined ? { modelFamily: detail.modelFamily } : {}),
        });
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
  verifier?: TailscaleIdentityVerifier;
  exec?: FleetExecFn;
  probe?: FleetHttpProbeFn;
  timeoutMs?: number;
}): Promise<{ info: MeshInfoSnapshot; servers: FleetModelServer[]; routesByModel: Map<string, MeshModelRoute> }> {
  const exec = opts.exec ?? defaultExec;
  const bin = findTailscaleBinary();
  const verifier = opts.verifier ?? new TailscaleIdentityVerifier({ exec });

  const [hardware, rawServers, identity, serveResult] = await Promise.all([
    collectLocalHardware(exec),
    discoverLocalModelServers({
      probe: opts.probe,
      timeoutMs: opts.timeoutMs ?? 1200,
      backendApiKeys: opts.backendApiKeys,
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
  for (const srv of orderedServers) {
    if (!srv.modelDetails) continue;
    for (const [id, detail] of Object.entries(srv.modelDetails)) {
      if (!modelDetails[id]) modelDetails[id] = detail;
    }
  }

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
      backends: orderedServers.map((srv) => ({
        kind: srv.kind,
        label: srv.label,
        models: srv.models,
      })),
      ...(openaiBaseUrl ? { openaiBaseUrl } : {}),
      updatedAt: Date.now(),
    },
    servers: orderedServers,
    routesByModel,
  };
}

const MAX_MESH_BODY_BYTES = 96 * 1024 * 1024;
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
        cleanup();
        reject(new PayloadTooLargeError("Request body too large."));
        req.destroy();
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

function writeJsonResponse(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(payload);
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
    verifier?: TailscaleIdentityVerifier;
    exec?: FleetExecFn;
    probe?: FleetHttpProbeFn;
    timeoutMs?: number;
    cache?: MeshCache;
  },
): Promise<boolean> {
  if (!isMeshPath(path)) return false;
  const sub = path.slice(MESH_PREFIX.length);
  const method = (req.method ?? "GET").toUpperCase();
  const { backendApiKeys } = opts.backendConfig();
  const cache = opts.cache ?? (opts.probe || opts.exec ? new MeshCache() : defaultMeshCache);

  if (method === "GET" && sub.startsWith("/media/")) {
    const filename = sub.slice("/media/".length);
    if (!MESH_MEDIA_FILENAME_RE.test(filename)) {
      writeJsonResponse(res, 400, { error: { message: "Invalid media filename." } });
      return true;
    }

    const { orderedServers } = await cache.getCatalog({
      backendApiKeys,
      probe: opts.probe,
      timeoutMs: opts.timeoutMs,
    });
    const mediaServers = orderedServers.filter((srv) => srv.kind === "media");
    for (const srv of mediaServers) {
      const root = srv.baseUrl.replace(/\/+$/, "").replace(/\/v1$/i, "");
      const headers = backendApiKeys.media ? { authorization: `Bearer ${backendApiKeys.media}` } : undefined;
      const fetched = await fetchMeshMediaBuffer(`${root}/v1/media/${filename}`, headers);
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

    writeJsonResponse(res, 404, { error: { message: "Media file not found." } });
    return true;
  }

  if (method === "GET" && sub === "/info") {
    const { info } = await cache.getInfo({
      version: opts.version,
      localPort: opts.localPort,
      currentRemoteUrl: opts.currentRemoteUrl,
      backendApiKeys,
      verifier: opts.verifier,
      exec: opts.exec,
      probe: opts.probe,
      timeoutMs: opts.timeoutMs,
    });
    writeJsonResponse(res, 200, info);
    return true;
  }

  if (method === "GET" && sub === "/v1/models") {
    const { models, routesByModel } = await cache.getCatalog({
      backendApiKeys,
      probe: opts.probe,
      timeoutMs: opts.timeoutMs,
    });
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
          ...(route?.capabilities ? { capabilities: route.capabilities } : {}),
          ...(route?.ready !== undefined ? { ready: route.ready } : {}),
          ...(route?.supportedReasoningEfforts !== undefined
            ? { supported_reasoning_efforts: route.supportedReasoningEfforts }
            : {}),
          ...(route?.defaultReasoningEffort !== undefined
            ? { default_reasoning_effort: route.defaultReasoningEffort }
            : {}),
          ...(route?.supportsTools !== undefined ? { supports_tools: route.supportsTools } : {}),
          ...(route?.isConversational !== undefined ? { is_conversational: route.isConversational } : {}),
          ...(route?.modelFamily !== undefined ? { model_family: route.modelFamily } : {}),
        };
      }),
    });
    return true;
  }

  if (method === "POST" && ALLOWED_PROXY_POST_PATHS.has(sub)) {
    let rawBody: Buffer;
    try {
      rawBody = await readRawRequestBody(req);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        if (!res.headersSent && !res.destroyed && !res.writableEnded) {
          writeJsonResponse(res, 413, { error: { message: "Request body exceeds maximum size." } });
        }
      } else if (err instanceof RequestAbortedError || res.destroyed || res.writableEnded) {
        if (!res.destroyed && !res.writableEnded) res.end();
      } else if (!res.headersSent) {
        writeJsonResponse(res, 400, { error: { message: "Failed to read request body." } });
      }
      return true;
    }

    if (res.destroyed || res.writableEnded) {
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

    let requestedModel: string | null = null;
    try {
      const parsed = JSON.parse(rawBody.toString("utf8")) as { model?: unknown };
      if (typeof parsed?.model === "string" && parsed.model.trim()) {
        requestedModel = parsed.model.trim();
      }
    } catch {
      requestedModel = null;
    }

    let catalog: MeshCatalogResult;
    try {
      catalog = await cache.getCatalog({
        backendApiKeys,
        probe: opts.probe,
        timeoutMs: opts.timeoutMs,
        requestedModel,
      });
    } catch (err) {
      res.removeListener("close", onResClose);
      if (clientAborted || res.destroyed || res.writableEnded) return true;
      throw err;
    }

    if (clientAborted || abortController.signal.aborted || res.destroyed || res.writableEnded) {
      res.removeListener("close", onResClose);
      return true;
    }

    const { orderedServers, routesByModel } = catalog;
    const route = requestedModel ? routesByModel.get(requestedModel) : undefined;
    const fallbackServer =
      (sub.startsWith("/v1/images/") ? orderedServers.find((s) => s.kind === "media") : undefined) ?? orderedServers[0];
    const targetKind = route?.backendKind ?? fallbackServer?.kind;
    const targetBaseUrl = route?.backendBaseUrl ?? fallbackServer?.baseUrl?.replace(/\/+$/, "");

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

    // Target URL is `${targetBaseUrl}${sub.slice('/v1'.length)}` (since targetBaseUrl already ends with /v1).
    const suffix = sub.slice("/v1".length);
    let upstreamUrl: URL;
    try {
      upstreamUrl = new URL(`${targetBaseUrl.replace(/\/v1$/i, "")}/v1${suffix}`);
    } catch {
      res.removeListener("close", onResClose);
      writeJsonResponse(res, 502, { error: { message: "Invalid upstream model server URL." } });
      return true;
    }

    const localApiKey = backendApiKeys[targetKind];
    const upstreamHeaders: Record<string, string | number> = {
      "content-type": typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : "application/json",
      "content-length": rawBody.length,
      accept: typeof req.headers["accept"] === "string" ? req.headers["accept"] : "application/json, text/event-stream",
      ...(localApiKey ? { authorization: `Bearer ${localApiKey}` } : {}),
    };

    res.socket?.setNoDelay?.(true);

    await new Promise<void>((resolve) => {
      let settled = false;
      let pausedForDrain = false;
      let upstreamResRef: IncomingMessage | null = null;
      let upstreamReqRef: http.ClientRequest | null = null;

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
        settle();
      };
      const settle = () => {
        if (settled) return;
        settled = true;
        res.removeListener("close", onResClose);
        res.removeListener("drain", onDrain);
        res.removeListener("error", onResError);
        abortController.signal.removeEventListener("abort", onAbort);
        resolve();
      };

      if (clientAborted || abortController.signal.aborted || res.destroyed || res.writableEnded) {
        settle();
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
          if (clientAborted || abortController.signal.aborted || res.destroyed || res.writableEnded) {
            upstreamRes.destroy();
            settle();
            return;
          }
          const contentType = upstreamRes.headers["content-type"] ?? "application/json; charset=utf-8";
          res.writeHead(upstreamRes.statusCode ?? 502, {
            "content-type": contentType,
            "cache-control": "no-store",
            "x-accel-buffering": "no",
          });
          res.flushHeaders?.();
          upstreamRes.on("data", (chunk: Buffer) => {
            if (clientAborted || abortController.signal.aborted || res.destroyed || res.writableEnded) {
              upstreamRes.destroy();
              settle();
              return;
            }
            const ok = res.write(chunk);
            if (!ok && !pausedForDrain) {
              pausedForDrain = true;
              upstreamRes.pause();
            }
          });
          upstreamRes.on("end", () => {
            if (!res.writableEnded && !res.destroyed) res.end();
            settle();
          });
          upstreamRes.on("error", () => {
            if (!res.writableEnded && !res.destroyed) res.end();
            settle();
          });
          upstreamRes.on("close", () => {
            if (!res.writableEnded && !res.destroyed) res.end();
            settle();
          });
        },
      );
      upstreamReqRef = upstreamReq;
      upstreamReq.setNoDelay?.(true);

      upstreamReq.on("timeout", () => {
        upstreamReq.destroy();
        if (!clientAborted && !res.headersSent && !res.destroyed && !res.writableEnded) {
          writeJsonResponse(res, 504, { error: { message: "Upstream model server timed out." } });
        } else if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
        settle();
      });

      upstreamReq.on("error", (err) => {
        if (clientAborted || abortController.signal.aborted) {
          settle();
          return;
        }
        if (!res.headersSent && !res.destroyed && !res.writableEnded) {
          writeJsonResponse(res, 502, {
            error: { message: `Upstream model server error: ${err instanceof Error ? err.message : String(err)}` },
          });
        } else if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
        settle();
      });

      upstreamReq.end(rawBody);
    });
    return true;
  }

  writeJsonResponse(res, 404, { error: { message: "Unknown mesh endpoint." } });
  return true;
}
