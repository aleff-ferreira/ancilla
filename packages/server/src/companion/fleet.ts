import { execFile } from "node:child_process";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import { promisify } from "node:util";
import { isReasoningEffort, type ReasoningEffort } from "@ancilla/daemon";
import { findTailscaleBinary, matchesLocalServeTarget, parseTailscaleServeStatus, tailscaleUrlForPort } from "./tunnel.js";

const execFileAsync = promisify(execFile);

export type FleetExecFn = (
  file: string,
  args: string[],
  options: { timeout: number; windowsHide: boolean },
) => Promise<{ stdout: string; stderr: string }>;

export interface FleetHttpProbeResponse {
  status: number;
  body: string;
  headers?: Record<string, string>;
}

export type FleetHttpProbeFn = (
  url: string,
  timeoutMs: number,
  extraHeaders?: Record<string, string>,
) => Promise<FleetHttpProbeResponse | null>;

export function isLocalOrTailscaleUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const host = rawHost.endsWith(".") ? rawHost.slice(0, -1) : rawHost;
    if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
    if (host.length > 7 && host.endsWith(".ts.net") && !host.startsWith(".") && !host.includes("..")) return true;
    const cgnat = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (cgnat) {
      const octet2 = Number(cgnat[1]);
      const octet3 = Number(cgnat[2]);
      const octet4 = Number(cgnat[3]);
      return octet2 >= 64 && octet2 <= 127 && octet3 <= 255 && octet4 <= 255;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Returns true for self-hosted model endpoint URLs on loopback, Tailscale, private LAN RFC 1918
 * IPv4 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), mDNS `*.local`, or private IPv6 ULA /
 * link-local ranges. Rejects public domains that merely start with numeric labels (e.g. `10.evil.com`).
 *
 * NOTE: Keep `isLocalOrTailscaleUrl` (loopback + Tailscale only) for fail-closed Tailscale mesh
 * peer origin filtering in `companion/mesh.ts`.
 */
export function isLocalOrPrivateNetworkUrl(url: string | null | undefined): boolean {
  if (isLocalOrTailscaleUrl(url)) return true;
  if (!url) return false;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const host = rawHost.endsWith(".") ? rawHost.slice(0, -1) : rawHost;
    if (host.length > 6 && host.endsWith(".local") && !host.startsWith(".") && !host.includes("..")) {
      return true;
    }
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (ipv4) {
      const a = Number(ipv4[1]);
      const b = Number(ipv4[2]);
      const c = Number(ipv4[3]);
      const d = Number(ipv4[4]);
      if (a <= 255 && b <= 255 && c <= 255 && d <= 255) {
        if (a === 10) return true;
        if (a === 192 && b === 168) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
      }
      return false;
    }
    if (host.includes(":") && /^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/i.test(host)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export interface FleetGpuInfo {
  index: number;
  name: string;
  memoryUsedMiB: number;
  memoryTotalMiB: number;
  utilizationPct: number;
  temperatureC: number;
  powerDrawW?: number;
}

export interface FleetHardwareSummary {
  hostname: string;
  platform: string;
  arch: string;
  cpuCount: number;
  totalMemoryMiB: number;
  freeMemoryMiB: number;
  gpus: FleetGpuInfo[];
  sampledAt?: number;
  telemetryAgeMs?: number;
}

export type FleetModelServerKind =
  | "ancilla-local"
  | "ancilla-mesh"
  | "unsloth"
  | "media"
  | "ollama"
  | "lmstudio"
  | "vllm"
  | "openai";

export interface MeshResidentInstance {
  modelId: string;
  canonicalId?: string | null;
  aliases?: string[];
  gpuIds: number[];
  requestedContextLength: number;
  effectiveContextLength: number;
  parallelSlots: number;
  estimatedVramMiB: number;
  activeRequests: number;
  status: "starting" | "ready" | "stopping";
  backend: "ancilla-local" | "unsloth" | "ollama" | "lmstudio" | "vllm" | "openai-compatible";
}

export interface FleetModelDetails {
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
  supportedReasoningEfforts?: ReasoningEffort[];
  defaultReasoningEffort?: ReasoningEffort | null;
  supportsTools?: boolean;
  isConversational?: boolean;
  modelFamily?: string;
  hasVision?: boolean;
  isMoe?: boolean;
  parallelSlots?: number;
  estimatedVramMiB?: number;
}

export interface FleetModelServer {
  id: string;
  kind: FleetModelServerKind;
  label: string;
  baseUrl: string;
  reachable: boolean;
  models: string[];
  modelDetails?: Record<string, FleetModelDetails>;
  residentModelIds?: string[];
  activeModel?: string;
  requiresAuth?: boolean;
}

export interface FleetMachine {
  id: string;
  hostname: string;
  dnsName?: string;
  tailscaleIp?: string;
  os: string;
  online: boolean;
  isSelf: boolean;
  lastSeen?: string;
  ancillaUrl?: string;
  studioUrl?: string;
  modelServers: FleetModelServer[];
  residentInstances?: MeshResidentInstance[];
  queueDepth?: number;
  hardware?: FleetHardwareSummary;
  sampledAt?: number;
  telemetryAgeMs?: number;
  rttMs?: number;
}

export interface FleetSnapshot {
  ok: boolean;
  tailscaleConnected: boolean;
  accountLogin?: string;
  accountName?: string;
  tailnet?: string;
  selfMachineId?: string;
  localHardware: FleetHardwareSummary;
  machines: FleetMachine[];
  updatedAt: number;
  sampledAt?: number;
  telemetryAgeMs?: number;
  error?: string;
}

export interface LocalProviderDiscoverySnapshot {
  hardware: FleetHardwareSummary;
  localServers: FleetModelServer[];
  tailnetMachines: FleetMachine[];
}

const defaultExec: FleetExecFn = (file, args, options) => execFileAsync(file, args, options);

const MAX_PROBE_BYTES = 262_144;

/** Direct HTTP/HTTPS GET probe using Node built-ins to avoid HTTP_PROXY env interference on loopback/tailnet traffic. */
export function defaultHttpProbe(
  rawUrl: string,
  timeoutMs: number,
  extraHeaders?: Record<string, string>,
): Promise<FleetHttpProbeResponse | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: FleetHttpProbeResponse | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      finish(null);
      return;
    }
    const transport = parsed.protocol === "https:" ? https : parsed.protocol === "http:" ? http : null;
    if (!transport) {
      finish(null);
      return;
    }

    const req = transport.request(
      parsed,
      {
        method: "GET",
        timeout: timeoutMs,
        headers: { accept: "application/json", ...(extraHeaders ?? {}) },
      },
      (res) => {
        const contentType = String(res.headers["content-type"] ?? "").toLowerCase();
        if (/^(?:multipart|video|audio|image)\//i.test(contentType)) {
          res.destroy();
          finish(null);
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          if (total < MAX_PROBE_BYTES) {
            const remaining = MAX_PROBE_BYTES - total;
            chunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
            total += chunk.length;
          }
        });
        res.on("end", () => {
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") {
              headers[k.toLowerCase()] = v;
            } else if (Array.isArray(v) && v.length > 0) {
              headers[k.toLowerCase()] = v.join(", ");
            }
          }
          finish({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            headers,
          });
        });
        res.on("error", () => finish(null));
      },
    );

    req.setNoDelay?.(true);

    const timer = setTimeout(() => {
      req.destroy();
      finish(null);
    }, timeoutMs);
    timer.unref?.();

    req.on("timeout", () => {
      req.destroy();
      finish(null);
    });
    req.on("error", () => finish(null));
    req.end();
  });
}

function parseFiniteNumber(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw.trim());
  return Number.isFinite(n) ? n : null;
}

export function parseNvidiaSmiCsv(csvText: string): FleetGpuInfo[] {
  const gpus: FleetGpuInfo[] = [];
  for (const rawLine of csvText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(",").map((part) => part.trim());
    if (parts.length < 6) continue;
    const index = parseFiniteNumber(parts[0]);
    const name = parts[1];
    const memoryUsedMiB = parseFiniteNumber(parts[2]);
    const memoryTotalMiB = parseFiniteNumber(parts[3]);
    const utilizationPct = parseFiniteNumber(parts[4]);
    const temperatureC = parseFiniteNumber(parts[5]);
    const powerDrawW = parseFiniteNumber(parts[6]);
    if (
      index === null ||
      !name ||
      memoryUsedMiB === null ||
      memoryTotalMiB === null ||
      utilizationPct === null ||
      temperatureC === null
    ) {
      continue;
    }
    gpus.push({
      index: Math.trunc(index),
      name,
      memoryUsedMiB: Math.round(memoryUsedMiB),
      memoryTotalMiB: Math.round(memoryTotalMiB),
      utilizationPct: Math.round(utilizationPct),
      temperatureC: Math.round(temperatureC),
      ...(powerDrawW !== null ? { powerDrawW: Math.round(powerDrawW * 10) / 10 } : {}),
    });
  }
  return gpus;
}

export async function collectLocalHardware(exec: FleetExecFn = defaultExec): Promise<FleetHardwareSummary> {
  const mib = 1024 * 1024;
  let gpus: FleetGpuInfo[] = [];
  try {
    const { stdout } = await exec(
      "nvidia-smi",
      [
        "--query-gpu=index,name,memory.used,memory.total,utilization.gpu,temperature.gpu,power.draw",
        "--format=csv,noheader,nounits",
      ],
      { timeout: 2000, windowsHide: true },
    );
    gpus = parseNvidiaSmiCsv(stdout);
  } catch {
    gpus = [];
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

function parseJsonSafe(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function extractModelIdsFromOpenAiPayload(rawBody: string): string[] {
  const parsed = parseJsonSafe(rawBody);
  if (!parsed || !Array.isArray(parsed["data"])) return [];
  const ids: string[] = [];
  for (const item of parsed["data"]) {
    if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
      const id = (item as { id: string }).id.trim();
      if (id && !ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

interface KnownLocalModelProfile {
  contextLength: number;
  supportsTools: boolean;
  isConversational: boolean;
  supportedReasoningEfforts: ReasoningEffort[];
  defaultReasoningEffort: ReasoningEffort | null;
  modelFamily: string;
  hasVision?: boolean;
  isMoe?: boolean;
}

function normalizeModelProfileKey(rawId: string): string {
  const trimmed = rawId.trim().toLowerCase();
  if (!trimmed || /^[a-z]:[\\/]/.test(trimmed)) return trimmed;
  const colonIdx = trimmed.indexOf(":");
  return colonIdx > 0 ? trimmed.slice(0, colonIdx).trim() : trimmed;
}

export function matchKnownLocalProfileKey(key: string): KnownLocalModelProfile | null {
  switch (key) {
    case "cellgemma":
    case "google/cellgemma-e4b":
      return {
        contextLength: 16384,
        supportsTools: false,
        isConversational: false,
        supportedReasoningEfforts: [],
        defaultReasoningEffort: null,
        modelFamily: "cellgemma",
        isMoe: false,
      };
    case "qwen4-uncensored":
    case "atomicchat/qwen4-35b-a3b-uncensored-gguf":
      return {
        contextLength: 65536,
        supportsTools: true,
        isConversational: true,
        supportedReasoningEfforts: ["low", "high", "xhigh"],
        defaultReasoningEffort: null,
        modelFamily: "qwen",
        isMoe: true,
      };
    case "qwen4-long":
      return {
        contextLength: 131072,
        supportsTools: true,
        isConversational: true,
        supportedReasoningEfforts: ["none", "low", "high", "xhigh"],
        defaultReasoningEffort: null,
        modelFamily: "qwen",
        isMoe: true,
      };
    case "qwen4":
    case "unsloth/qwen4-35b-a3b-gguf":
      return {
        contextLength: 65536,
        supportsTools: true,
        isConversational: true,
        supportedReasoningEfforts: ["none", "low", "high", "xhigh"],
        defaultReasoningEffort: null,
        modelFamily: "qwen",
        isMoe: true,
      };
    case "medgemma":
    case "unsloth/medgemma-2-26b-a4b-it-gguf":
    case "google/medgemma-2-26b-a4b-it":
      return {
        contextLength: 262144,
        supportsTools: true,
        isConversational: true,
        supportedReasoningEfforts: ["none", "low", "medium", "high", "max"],
        defaultReasoningEffort: null,
        modelFamily: "gemma4",
        hasVision: true,
        isMoe: true,
      };
    default:
      return null;
  }
}

function formatContextLabel(tokens: number): string {
  return tokens >= 1_048_576 ? `${Math.round(tokens / 1_048_576)}M ctx` : `${Math.round(tokens / 1024)}K ctx`;
}
function inferKnownLocalModelProfile(rawId: string, aliasFor?: string): KnownLocalModelProfile | null {
  const direct = matchKnownLocalProfileKey(normalizeModelProfileKey(rawId));
  if (direct) return direct;
  if (aliasFor) {
    return matchKnownLocalProfileKey(normalizeModelProfileKey(aliasFor));
  }
  return null;
}

function parseReasoningEffortsField(rec: Record<string, unknown>): ReasoningEffort[] | undefined {
  const raw =
    rec["supported_reasoning_efforts"] ??
    rec["supportedReasoningEfforts"] ??
    rec["reasoning_effort_variants"] ??
    rec["variants"];
  if (!Array.isArray(raw)) return undefined;
  const out: ReasoningEffort[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const normalized = item.trim().toLowerCase();
    if (isReasoningEffort(normalized) && !out.includes(normalized)) {
      out.push(normalized);
    }
  }
  return out;
}

function parseDefaultReasoningEffortField(rec: Record<string, unknown>): ReasoningEffort | null | undefined {
  const hasSnake = Object.prototype.hasOwnProperty.call(rec, "default_reasoning_effort");
  const hasCamel = Object.prototype.hasOwnProperty.call(rec, "defaultReasoningEffort");
  if (!hasSnake && !hasCamel) return undefined;
  const raw = hasSnake ? rec["default_reasoning_effort"] : rec["defaultReasoningEffort"];
  if (raw === null) return null;
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (isReasoningEffort(normalized)) return normalized;
  }
  return undefined;
}

/**
 * Extracts per-model display names, context lengths, capability metadata, and alias relationships from an
 * OpenAI-compatible `/v1/models` payload (such as Unsloth Studio) and prioritizes friendly aliases.
 */
export function extractModelMetadataFromOpenAiPayload(rawBody: string): {
  models: string[];
  modelDetails: Record<string, FleetModelDetails>;
} {
  const parsed = parseJsonSafe(rawBody);
  if (!parsed || !Array.isArray(parsed["data"])) return { models: [], modelDetails: {} };
  const aliases: string[] = [];
  const canonicals: string[] = [];
  const seen = new Set<string>();
  const modelDetails: Record<string, FleetModelDetails> = {};
  const metaList: Array<{ rawId: string; aliasFor?: string; descriptionParts: string[] }> = [];

  const positiveInt = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;

  for (const item of parsed["data"]) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawId = typeof rec["id"] === "string" ? rec["id"].trim() : "";
    if (!rawId || seen.has(rawId)) continue;
    seen.add(rawId);

    const aliasFor =
      typeof rec["alias_for"] === "string" && rec["alias_for"].trim()
        ? rec["alias_for"].trim()
        : typeof rec["aliasFor"] === "string" && rec["aliasFor"].trim()
          ? rec["aliasFor"].trim()
          : undefined;
    const canonicalId =
      typeof rec["canonical_id"] === "string" && rec["canonical_id"].trim()
        ? rec["canonical_id"].trim()
        : typeof rec["canonicalId"] === "string" && rec["canonicalId"].trim()
          ? rec["canonicalId"].trim()
          : undefined;
    const displayName =
      typeof rec["display_name"] === "string" && rec["display_name"].trim()
        ? rec["display_name"].trim()
        : typeof rec["name"] === "string" && rec["name"].trim()
          ? rec["name"].trim()
          : undefined;
    const quant = typeof rec["quant"] === "string" && rec["quant"].trim() ? rec["quant"].trim() : undefined;
    const loadSettings =
      rec["load_settings"] && typeof rec["load_settings"] === "object" && !Array.isArray(rec["load_settings"])
        ? (rec["load_settings"] as Record<string, unknown>)
        : null;
    const contextLength =
      positiveInt(rec["context_length"]) ??
      positiveInt(rec["contextWindowTokens"]) ??
      positiveInt(rec["context_window_tokens"]) ??
      positiveInt(rec["max_model_len"]) ??
      positiveInt(rec["context_window"]) ??
      positiveInt(rec["n_ctx"]) ??
      positiveInt(loadSettings?.["max_seq_length"]);
    const rawDescription =
      typeof rec["description"] === "string" && rec["description"].trim() ? rec["description"].trim() : undefined;
    const rawCapabilities = Array.isArray(rec["capabilities"])
      ? rec["capabilities"]
          .filter((cap): cap is string => typeof cap === "string" && cap.trim().length > 0)
          .map((cap) => cap.trim())
      : [];
    const statusStr = typeof rec["status"] === "string" ? rec["status"].trim().toLowerCase() : "";
    const loadedBool = typeof rec["loaded"] === "boolean" ? rec["loaded"] : undefined;
    const ready =
      typeof rec["ready"] === "boolean"
        ? rec["ready"]
        : loadedBool === true || statusStr === "loaded"
          ? true
          : loadedBool === false || statusStr === "unloaded"
            ? false
            : undefined;
    const loadable =
      typeof rec["loadable"] === "boolean"
        ? rec["loadable"]
        : typeof rec["onDemand"] === "boolean"
          ? rec["onDemand"]
          : typeof rec["on_demand"] === "boolean"
            ? rec["on_demand"]
            : undefined;
    const onDemand =
      typeof rec["onDemand"] === "boolean"
        ? rec["onDemand"]
        : typeof rec["on_demand"] === "boolean"
          ? rec["on_demand"]
          : loadable;
    const resident =
      typeof rec["resident"] === "boolean"
        ? rec["resident"]
        : loadedBool === true || statusStr === "loaded"
          ? true
          : loadedBool === false || statusStr === "unloaded"
            ? false
            : undefined;
    const rawResidentGpus = Array.isArray(rec["residentGpus"])
      ? rec["residentGpus"]
      : Array.isArray(rec["resident_gpus"])
        ? rec["resident_gpus"]
        : undefined;
    const residentGpus = rawResidentGpus
      ? rawResidentGpus
          .filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0)
          .map((n) => Math.trunc(n))
      : undefined;
    const activeRequests =
      typeof rec["activeRequests"] === "number" && Number.isFinite(rec["activeRequests"]) && rec["activeRequests"] >= 0
        ? Math.trunc(rec["activeRequests"])
        : typeof rec["active_requests"] === "number" &&
            Number.isFinite(rec["active_requests"]) &&
            rec["active_requests"] >= 0
          ? Math.trunc(rec["active_requests"])
          : undefined;
    const loading = typeof rec["loading"] === "boolean" ? rec["loading"] : undefined;
    const queueDepth =
      typeof rec["queueDepth"] === "number" && Number.isFinite(rec["queueDepth"]) && rec["queueDepth"] >= 0
        ? Math.trunc(rec["queueDepth"])
        : typeof rec["queue_depth"] === "number" && Number.isFinite(rec["queue_depth"]) && rec["queue_depth"] >= 0
          ? Math.trunc(rec["queue_depth"])
          : undefined;
    const effectiveContextLength =
      positiveInt(rec["effectiveContextLength"]) ?? positiveInt(rec["effective_context_length"]);
    const supportedReasoningEfforts = parseReasoningEffortsField(rec);
    const defaultReasoningEffort = parseDefaultReasoningEffortField(rec);
    const supportsTools =
      typeof rec["supports_tools"] === "boolean"
        ? rec["supports_tools"]
        : typeof rec["supportsTools"] === "boolean"
          ? rec["supportsTools"]
          : undefined;
    const isConversational =
      typeof rec["is_conversational"] === "boolean"
        ? rec["is_conversational"]
        : typeof rec["isConversational"] === "boolean"
          ? rec["isConversational"]
          : undefined;
    const modelFamily =
      typeof rec["model_family"] === "string" && rec["model_family"].trim()
        ? rec["model_family"].trim()
        : typeof rec["modelFamily"] === "string" && rec["modelFamily"].trim()
          ? rec["modelFamily"].trim()
          : undefined;
    const hasVision =
      typeof rec["has_vision"] === "boolean"
        ? rec["has_vision"]
        : typeof rec["hasVision"] === "boolean"
          ? rec["hasVision"]
          : rawCapabilities.some((c) => c === "vision" || c === "image-text-to-text")
            ? true
            : undefined;
    const isMoe =
      typeof rec["is_moe"] === "boolean"
        ? rec["is_moe"]
        : typeof rec["isMoe"] === "boolean"
          ? rec["isMoe"]
          : undefined;
    const parallelSlots = positiveInt(rec["parallel_slots"]) ?? positiveInt(rec["parallelSlots"]);
    const estimatedVramMiB = positiveInt(rec["estimatedVramMiB"]) ?? positiveInt(rec["estimated_vram_mib"]);

    const descriptionParts: string[] = [];
    if (aliasFor) descriptionParts.push(`Alias for ${aliasFor}`);
    else if (quant) descriptionParts.push(quant);
    if (contextLength) descriptionParts.push(formatContextLabel(contextLength));
    if (descriptionParts.length === 0 && rawDescription) {
      descriptionParts.push(rawDescription);
    }
    if (descriptionParts.length === 0 && rawCapabilities.length > 0) {
      descriptionParts.push(rawCapabilities.join(", "));
    }

    const details: FleetModelDetails = {};
    if (displayName) details.displayName = displayName;
    if (descriptionParts.length > 0) details.description = descriptionParts.join(" · ");
    if (contextLength !== undefined) details.contextLength = contextLength;
    if (effectiveContextLength !== undefined) details.effectiveContextLength = effectiveContextLength;
    if (canonicalId) details.canonicalId = canonicalId;
    if (aliasFor) details.aliasFor = aliasFor;
    if (rawCapabilities.length > 0) details.capabilities = rawCapabilities;
    if (ready !== undefined) details.ready = ready;
    if (loadable !== undefined) details.loadable = loadable;
    if (onDemand !== undefined) details.onDemand = onDemand;
    if (resident !== undefined) details.resident = resident;
    if (residentGpus !== undefined && residentGpus.length > 0) details.residentGpus = residentGpus;
    if (activeRequests !== undefined) details.activeRequests = activeRequests;
    if (loading !== undefined) details.loading = loading;
    if (queueDepth !== undefined) details.queueDepth = queueDepth;
    if (supportedReasoningEfforts !== undefined) details.supportedReasoningEfforts = supportedReasoningEfforts;
    if (defaultReasoningEffort !== undefined) details.defaultReasoningEffort = defaultReasoningEffort;
    if (supportsTools !== undefined) details.supportsTools = supportsTools;
    if (isConversational !== undefined) details.isConversational = isConversational;
    if (modelFamily !== undefined) details.modelFamily = modelFamily;
    if (hasVision !== undefined) details.hasVision = hasVision;
    if (isMoe !== undefined) details.isMoe = isMoe;
    if (parallelSlots !== undefined) details.parallelSlots = parallelSlots;
    if (estimatedVramMiB !== undefined) details.estimatedVramMiB = estimatedVramMiB;
    if (Object.keys(details).length > 0) {
      modelDetails[rawId] = details;
    }
    metaList.push({ rawId, ...(aliasFor ? { aliasFor } : {}), descriptionParts });

    if (aliasFor) aliases.push(rawId);
    else canonicals.push(rawId);
  }

  const canonicalSet = new Set(canonicals);
  const resolveCanonicalTarget = (target: string): string => {
    if (canonicalSet.has(target) || /^[A-Za-z]:[\\/]/.test(target)) return target;
    const colonIdx = target.indexOf(":");
    return colonIdx > 0 ? target.slice(0, colonIdx).trim() : target;
  };

  const mergeMissingFields = (
    target: FleetModelDetails,
    source: FleetModelDetails,
    descriptionParts: string[],
    opts: { includeContext?: boolean } = {},
  ): boolean => {
    let changed = false;
    if (opts.includeContext && target.contextLength === undefined && source.contextLength !== undefined) {
      target.contextLength = source.contextLength;
      descriptionParts.push(formatContextLabel(source.contextLength));
      target.description = descriptionParts.join(" · ");
      changed = true;
    }
    if (target.supportedReasoningEfforts === undefined && source.supportedReasoningEfforts !== undefined) {
      target.supportedReasoningEfforts = [...source.supportedReasoningEfforts];
      changed = true;
    }
    if (target.defaultReasoningEffort === undefined && source.defaultReasoningEffort !== undefined) {
      target.defaultReasoningEffort = source.defaultReasoningEffort;
      changed = true;
    }
    if (target.supportsTools === undefined && source.supportsTools !== undefined) {
      target.supportsTools = source.supportsTools;
      changed = true;
    }
    if (target.isConversational === undefined && source.isConversational !== undefined) {
      target.isConversational = source.isConversational;
      changed = true;
    }
    if (target.modelFamily === undefined && source.modelFamily !== undefined) {
      target.modelFamily = source.modelFamily;
      changed = true;
    }
    if (target.hasVision === undefined && source.hasVision !== undefined) {
      target.hasVision = source.hasVision;
      changed = true;
    }
    if (target.isMoe === undefined && source.isMoe !== undefined) {
      target.isMoe = source.isMoe;
      changed = true;
    }
    if (target.parallelSlots === undefined && source.parallelSlots !== undefined) {
      target.parallelSlots = source.parallelSlots;
      changed = true;
    }
    if (target.estimatedVramMiB === undefined && source.estimatedVramMiB !== undefined) {
      target.estimatedVramMiB = source.estimatedVramMiB;
      changed = true;
    }
    if (target.loadable === undefined && source.loadable !== undefined) {
      target.loadable = source.loadable;
      changed = true;
    }
    if (target.onDemand === undefined && source.onDemand !== undefined) {
      target.onDemand = source.onDemand;
      changed = true;
    }
    if (target.ready === undefined && source.ready !== undefined) {
      target.ready = source.ready;
      changed = true;
    }
    if (target.resident === undefined && source.resident !== undefined) {
      target.resident = source.resident;
      changed = true;
    }
    if (target.residentGpus === undefined && source.residentGpus !== undefined) {
      target.residentGpus = [...source.residentGpus];
      changed = true;
    }
    if (target.activeRequests === undefined && source.activeRequests !== undefined) {
      target.activeRequests = source.activeRequests;
      changed = true;
    }
    if (target.loading === undefined && source.loading !== undefined) {
      target.loading = source.loading;
      changed = true;
    }
    if (target.queueDepth === undefined && source.queueDepth !== undefined) {
      target.queueDepth = source.queueDepth;
      changed = true;
    }
    if (target.effectiveContextLength === undefined && source.effectiveContextLength !== undefined) {
      target.effectiveContextLength = source.effectiveContextLength;
      changed = true;
    }
    return changed;
  };

  // Pass 2a: an alias without explicit metadata inherits omitted fields from its canonical model.
  for (const entry of metaList) {
    if (!entry.aliasFor) continue;
    const targetId = resolveCanonicalTarget(entry.aliasFor);
    const canonicalDetails = modelDetails[targetId] ?? modelDetails[entry.aliasFor];
    const existing = modelDetails[entry.rawId];
    const next: FleetModelDetails = existing ? { ...existing } : { aliasFor: entry.aliasFor };
    let changed = false;
    if (next.canonicalId === undefined) {
      const inheritedCanonical = canonicalDetails?.canonicalId ?? targetId;
      if (inheritedCanonical) {
        next.canonicalId = inheritedCanonical;
        changed = true;
      }
    }
    if (canonicalDetails && mergeMissingFields(next, canonicalDetails, entry.descriptionParts, { includeContext: true })) {
      changed = true;
    }
    if (changed) {
      modelDetails[entry.rawId] = next;
    }
  }

  // Pass 2b: unloaded canonical models without explicit metadata inherit from pointing aliases
  // (preferring standard aliases over `-long` variants, then conservative minimum for contextLength).
  const aliasesByTarget = new Map<string, Array<{ id: string; details: FleetModelDetails }>>();
  for (const entry of metaList) {
    if (!entry.aliasFor) continue;
    const details = modelDetails[entry.rawId];
    if (!details) continue;
    const targetId = resolveCanonicalTarget(entry.aliasFor);
    const list = aliasesByTarget.get(targetId) ?? [];
    list.push({ id: entry.rawId, details });
    aliasesByTarget.set(targetId, list);
  }
  for (const entry of metaList) {
    if (entry.aliasFor) continue;
    const candidates = aliasesByTarget.get(entry.rawId);
    if (!candidates || candidates.length === 0) continue;
    const existing = modelDetails[entry.rawId];
    const next: FleetModelDetails = existing ? { ...existing } : {};
    let changed = false;

    const nonLong = candidates.filter((c) => !/-long$/i.test(c.id));
    const pool = nonLong.length > 0 ? nonLong : candidates;
    if (next.contextLength === undefined) {
      const ctxPool = pool.map((c) => c.details.contextLength).filter((n): n is number => n !== undefined);
      if (ctxPool.length > 0) {
        const minCtx = Math.min(...ctxPool);
        next.contextLength = minCtx;
        entry.descriptionParts.push(formatContextLabel(minCtx));
        next.description = entry.descriptionParts.join(" · ");
        changed = true;
      }
    }
    const primarySource = pool[0]?.details;
    if (primarySource && mergeMissingFields(next, primarySource, entry.descriptionParts, { includeContext: false })) {
      changed = true;
    }
    if (changed) {
      modelDetails[entry.rawId] = next;
    }
  }

  // Pass 3: fill known local model profiles only where fields remain undefined after explicit parsing and inheritance.
  for (const entry of metaList) {
    const profile = inferKnownLocalModelProfile(entry.rawId, entry.aliasFor);
    if (!profile) continue;
    const existing = modelDetails[entry.rawId];
    const next: FleetModelDetails = existing ? { ...existing } : {};
    let changed = false;
    if (next.contextLength === undefined) {
      next.contextLength = profile.contextLength;
      entry.descriptionParts.push(formatContextLabel(profile.contextLength));
      next.description = entry.descriptionParts.join(" · ");
      changed = true;
    }
    if (next.supportsTools === undefined) {
      next.supportsTools = profile.supportsTools;
      changed = true;
    }
    if (next.isConversational === undefined) {
      next.isConversational = profile.isConversational;
      changed = true;
    }
    if (next.supportedReasoningEfforts === undefined) {
      next.supportedReasoningEfforts = [...profile.supportedReasoningEfforts];
      changed = true;
    }
    if (next.defaultReasoningEffort === undefined) {
      next.defaultReasoningEffort = profile.defaultReasoningEffort;
      changed = true;
    }
    if (next.modelFamily === undefined) {
      next.modelFamily = profile.modelFamily;
      changed = true;
    }
    if (next.hasVision === undefined && profile.hasVision !== undefined) {
      next.hasVision = profile.hasVision;
      changed = true;
    }
    if (next.isMoe === undefined && profile.isMoe !== undefined) {
      next.isMoe = profile.isMoe;
      changed = true;
    }
    if (changed) {
      modelDetails[entry.rawId] = next;
    }
  }

  return {
    models: [...aliases, ...canonicals],
    modelDetails,
  };
}

function extractModelIdsFromOllamaTags(rawBody: string): string[] {
  const parsed = parseJsonSafe(rawBody);
  if (!parsed || !Array.isArray(parsed["models"])) return [];
  const ids: string[] = [];
  for (const item of parsed["models"]) {
    if (item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string") {
      const name = (item as { name: string }).name.trim();
      if (name && !ids.includes(name)) ids.push(name);
    }
  }
  return ids;
}

function extractExplicitResidentIdsFromUnslothPayloads(
  modelsBody: string | null,
  healthPayloads: Array<Record<string, unknown> | null>,
  knownModelIds: readonly string[],
): string[] {
  const resident = new Set<string>();
  const addMatch = (candidate: string) => {
    const trimmed = candidate.trim();
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();
    const matched = knownModelIds.find((m) => m.toLowerCase() === lower);
    resident.add(matched ?? trimmed);
  };

  if (modelsBody) {
    const parsed = parseJsonSafe(modelsBody);
    const data = parsed && Array.isArray(parsed["data"]) ? parsed["data"] : [];
    for (const item of data) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const id = typeof rec["id"] === "string" ? rec["id"].trim() : "";
      if (!id) continue;
      const status = typeof rec["status"] === "string" ? rec["status"].trim().toLowerCase() : "";
      const loadedExplicitlyFalse =
        rec["loaded"] === false || rec["resident"] === false || rec["ready"] === false || status === "unloaded";
      if (loadedExplicitlyFalse) continue;
      const hasConfirmedVram =
        (typeof rec["vramUsedMiB"] === "number" && Number.isFinite(rec["vramUsedMiB"]) && rec["vramUsedMiB"] > 0) ||
        (typeof rec["vram_used_mib"] === "number" && Number.isFinite(rec["vram_used_mib"]) && rec["vram_used_mib"] > 0) ||
        (typeof rec["memoryUsedMiB"] === "number" && Number.isFinite(rec["memoryUsedMiB"]) && rec["memoryUsedMiB"] > 0) ||
        (typeof rec["resident_vram_mib"] === "number" &&
          Number.isFinite(rec["resident_vram_mib"]) &&
          rec["resident_vram_mib"] > 0);
      if (
        rec["loaded"] === true ||
        rec["resident"] === true ||
        rec["ready"] === true ||
        status === "loaded" ||
        status === "ready" ||
        hasConfirmedVram
      ) {
        addMatch(id);
      }
    }
  }

  for (const health of healthPayloads) {
    if (!health) continue;
    for (const key of ["active_model", "activeModel", "current_model", "currentModel", "model", "loaded_model", "loadedModel"]) {
      const val = health[key];
      if (typeof val === "string" && val.trim()) {
        addMatch(val);
      } else if (val && typeof val === "object" && !Array.isArray(val)) {
        const obj = val as Record<string, unknown>;
        const id =
          typeof obj["id"] === "string"
            ? obj["id"]
            : typeof obj["model"] === "string"
              ? obj["model"]
              : typeof obj["name"] === "string"
                ? obj["name"]
                : "";
        if (id.trim() && obj["loaded"] !== false) addMatch(id);
      }
    }
    for (const listKey of ["loaded_models", "loadedModels", "resident_models", "residentModels", "active_models", "activeModels"]) {
      const arr = health[listKey];
      if (!Array.isArray(arr)) continue;
      for (const item of arr) {
        if (typeof item === "string" && item.trim()) {
          addMatch(item);
        } else if (item && typeof item === "object" && !Array.isArray(item)) {
          const obj = item as Record<string, unknown>;
          const id =
            typeof obj["id"] === "string"
              ? obj["id"]
              : typeof obj["model"] === "string"
                ? obj["model"]
                : typeof obj["name"] === "string"
                  ? obj["name"]
                  : "";
          if (id.trim() && obj["loaded"] !== false) addMatch(id);
        }
      }
    }
  }

  return [...resident];
}

async function probeUnslothEndpoint(
  rootUrl: string,
  probe: FleetHttpProbeFn,
  timeoutMs: number,
  machineLabel?: string,
  apiKey?: string,
): Promise<FleetModelServer | null> {
  const cleanRoot = rootUrl.replace(/\/+$/, "");
  const headers = apiKey ? { authorization: `Bearer ${apiKey}` } : undefined;
  const probeTimeout = Math.min(timeoutMs, 1_500);
  const [modelsRes, apiHealthRes, plainHealthRes] = await Promise.all([
    probe(`${cleanRoot}/v1/models`, probeTimeout, headers),
    probe(`${cleanRoot}/api/health`, probeTimeout),
    probe(`${cleanRoot}/health`, probeTimeout),
  ]);
  const apiHealthJson = apiHealthRes?.status === 200 ? parseJsonSafe(apiHealthRes.body) : null;
  const plainHealthJson = plainHealthRes?.status === 200 ? parseJsonSafe(plainHealthRes.body) : null;
  const serviceName = typeof apiHealthJson?.["service"] === "string" ? apiHealthJson["service"] : "";
  const isUnslothHealth =
    (apiHealthRes?.status === 200 && /unsloth/i.test(serviceName)) || plainHealthRes?.status === 200;
  const modelsAuth = modelsRes?.status === 401 || modelsRes?.status === 403;
  const modelsOk = modelsRes?.status === 200;

  if (!isUnslothHealth && !modelsOk && !modelsAuth) {
    return null;
  }
  const parsedMeta = modelsOk && modelsRes ? extractModelMetadataFromOpenAiPayload(modelsRes.body) : { models: [], modelDetails: {} };
  const models = parsedMeta.models;
  const residentModelIds = extractExplicitResidentIdsFromUnslothPayloads(
    modelsOk && modelsRes ? modelsRes.body : null,
    [apiHealthJson, plainHealthJson],
    models,
  );
  const residentSet = new Set(residentModelIds.map((m) => m.toLowerCase()));
  for (const id of models) {
    if (residentSet.has(id.toLowerCase())) {
      const existing = parsedMeta.modelDetails[id] ?? {};
      parsedMeta.modelDetails[id] = {
        ...existing,
        ready: true,
        resident: true,
      };
    } else if (parsedMeta.modelDetails[id]?.resident === undefined) {
      // Unsloth lists all downloaded models on /v1/models without marking them resident;
      // only models explicitly reported as loaded/active are considered warm/resident.
      parsedMeta.modelDetails[id] = {
        ...parsedMeta.modelDetails[id],
        resident: false,
      };
    }
  }
  const hasDetails = Object.keys(parsedMeta.modelDetails).length > 0;
  return {
    id: `unsloth:${cleanRoot}`,
    kind: "unsloth",
    label: machineLabel ? `Unsloth Studio (${machineLabel})` : "Unsloth Studio",
    baseUrl: `${cleanRoot}/v1`,
    reachable: true,
    models,
    ...(hasDetails ? { modelDetails: parsedMeta.modelDetails } : {}),
    residentModelIds,
    ...(residentModelIds[0] ? { activeModel: residentModelIds[0] } : {}),
    ...(modelsAuth && !apiKey ? { requiresAuth: true } : {}),
  };
}

async function probeOpenAiCompatibleEndpoint(opts: {
  id: string;
  kind: FleetModelServerKind;
  label: string;
  baseUrl: string;
  ollamaTagsUrl?: string;
  apiKey?: string;
  probe: FleetHttpProbeFn;
  timeoutMs: number;
}): Promise<FleetModelServer | null> {
  const cleanBase = opts.baseUrl.replace(/\/+$/, "");
  const headers = opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : undefined;
  const [modelsRes, tagsRes] = await Promise.all([
    opts.probe(`${cleanBase}/models`, opts.timeoutMs, headers),
    opts.ollamaTagsUrl ? opts.probe(opts.ollamaTagsUrl, opts.timeoutMs) : Promise.resolve(null),
  ]);
  const authRequired = modelsRes?.status === 401 || modelsRes?.status === 403;
  const openAiMeta =
    modelsRes?.status === 200
      ? extractModelMetadataFromOpenAiPayload(modelsRes.body)
      : { models: [], modelDetails: {} };
  const ollamaModels = tagsRes?.status === 200 ? extractModelIdsFromOllamaTags(tagsRes.body) : [];
  const reachable = modelsRes?.status === 200 || authRequired || tagsRes?.status === 200;
  if (!reachable) return null;
  const models = openAiMeta.models.length > 0 ? openAiMeta.models : ollamaModels;
  const hasDetails = openAiMeta.models.length > 0 && Object.keys(openAiMeta.modelDetails).length > 0;
  return {
    id: opts.id,
    kind: opts.kind,
    label: opts.label,
    baseUrl: cleanBase,
    reachable: true,
    models,
    ...(hasDetails ? { modelDetails: openAiMeta.modelDetails } : {}),
    ...(models[0] ? { activeModel: models[0] } : {}),
    ...(authRequired && !opts.apiKey ? { requiresAuth: true } : {}),
  };
}

export async function discoverLocalModelServers(opts: {
  probe?: FleetHttpProbeFn;
  timeoutMs?: number;
  backendApiKeys?: Partial<Record<FleetModelServerKind, string>>;
  localRuntimeServer?: FleetModelServer | null;
} = {}): Promise<FleetModelServer[]> {
  const probe = opts.probe ?? defaultHttpProbe;
  const timeoutMs = Math.min(opts.timeoutMs ?? 600, 1200);
  const keys = opts.backendApiKeys ?? {};

  const checks = await Promise.all([
    probeUnslothEndpoint("http://127.0.0.1:8888", probe, timeoutMs, undefined, keys.unsloth),
    probeOpenAiCompatibleEndpoint({
      id: "media:8890",
      kind: "media",
      label: "Visual Models",
      baseUrl: "http://127.0.0.1:8890/v1",
      apiKey: keys.media,
      probe,
      timeoutMs,
    }),
    probeOpenAiCompatibleEndpoint({
      id: "ollama:11434",
      kind: "ollama",
      label: "Ollama (local)",
      baseUrl: "http://127.0.0.1:11434/v1",
      ollamaTagsUrl: "http://127.0.0.1:11434/api/tags",
      apiKey: keys.ollama,
      probe,
      timeoutMs,
    }),
    probeOpenAiCompatibleEndpoint({
      id: "lmstudio:1234",
      kind: "lmstudio",
      label: "LM Studio (local)",
      baseUrl: "http://127.0.0.1:1234/v1",
      apiKey: keys.lmstudio,
      probe,
      timeoutMs,
    }),
    probeOpenAiCompatibleEndpoint({
      id: "vllm:8000",
      kind: "vllm",
      label: "vLLM / llama.cpp (local)",
      baseUrl: "http://127.0.0.1:8000/v1",
      apiKey: keys.vllm,
      probe,
      timeoutMs,
    }),
  ]);

  const discovered = checks.filter((server): server is FleetModelServer => server !== null);
  if (opts.localRuntimeServer && opts.localRuntimeServer.reachable && opts.localRuntimeServer.models.length > 0) {
    return [opts.localRuntimeServer, ...discovered];
  }
  return discovered;
}

interface RawTailscaleNode {
  ID?: string;
  UserID?: number | string;
  HostName?: string;
  DNSName?: string;
  OS?: string;
  TailscaleIPs?: string[];
  Online?: boolean;
  LastSeen?: string;
}

interface RawTailscaleStatus {
  BackendState?: string;
  CurrentTailnet?: { Name?: string; MagicDNSSuffix?: string };
  Self?: RawTailscaleNode;
  Peer?: Record<string, RawTailscaleNode>;
  User?: Record<string, { LoginName?: string; DisplayName?: string }>;
}

function firstIpv4(ips: string[] | undefined): string | undefined {
  if (!Array.isArray(ips)) return undefined;
  return ips.find((ip) => /^\d{1,3}(\.\d{1,3}){3}$/.test(ip));
}

function cleanDnsName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/\.$/, "");
  return trimmed || undefined;
}

function sameUserId(a: number | string | undefined, b: number | string | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  return String(a) === String(b);
}

function isMobileOs(osName: string): boolean {
  const lower = osName.toLowerCase();
  return lower === "android" || lower === "ios";
}

export function parseTelemetryAgeMsFromProbe(
  res: FleetHttpProbeResponse | null | undefined,
  meshData: Record<string, unknown> | null | undefined,
  now = Date.now(),
): number {
  const rawHeader = res?.headers?.["x-ancilla-telemetry-age-ms"];
  if (rawHeader !== undefined) {
    const parsedHeader = Number(rawHeader.trim());
    if (Number.isFinite(parsedHeader) && parsedHeader >= 0) {
      return Math.round(parsedHeader);
    }
  }
  const meshAge = meshData?.["telemetryAgeMs"];
  if (typeof meshAge === "number" && Number.isFinite(meshAge) && meshAge >= 0) {
    return Math.round(meshAge);
  }
  const rawHw = meshData?.["hardware"];
  if (rawHw && typeof rawHw === "object" && !Array.isArray(rawHw)) {
    const hwAge = (rawHw as Record<string, unknown>)["telemetryAgeMs"];
    if (typeof hwAge === "number" && Number.isFinite(hwAge) && hwAge >= 0) {
      return Math.round(hwAge);
    }
  }
  const updatedAt = meshData?.["updatedAt"];
  if (typeof updatedAt === "number" && Number.isFinite(updatedAt) && updatedAt > 0) {
    return Math.max(0, Math.round(now - updatedAt));
  }
  const sampledAt = meshData?.["sampledAt"];
  if (typeof sampledAt === "number" && Number.isFinite(sampledAt) && sampledAt > 0) {
    return Math.max(0, Math.round(now - sampledAt));
  }
  return 0;
}

const VALID_RESIDENT_STATUSES = new Set(["starting", "ready", "stopping"]);
const VALID_RESIDENT_BACKENDS = new Set([
  "ancilla-local",
  "unsloth",
  "ollama",
  "lmstudio",
  "vllm",
  "openai-compatible",
]);

export function parseMeshResidentInstances(raw: unknown): MeshResidentInstance[] {
  if (!Array.isArray(raw)) return [];
  const out: MeshResidentInstance[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const modelId = typeof rec["modelId"] === "string" ? rec["modelId"].trim() : "";
    if (!modelId) continue;
    const canonicalId =
      typeof rec["canonicalId"] === "string" && rec["canonicalId"].trim()
        ? rec["canonicalId"].trim()
        : rec["canonicalId"] === null
          ? null
          : undefined;
    const aliases = Array.isArray(rec["aliases"])
      ? rec["aliases"]
          .filter((a): a is string => typeof a === "string" && a.trim().length > 0)
          .map((a) => a.trim())
      : undefined;
    const gpuIds = Array.isArray(rec["gpuIds"])
      ? rec["gpuIds"]
          .filter((g): g is number => typeof g === "number" && Number.isFinite(g) && g >= 0)
          .map((g) => Math.trunc(g))
      : [];
    const requestedContextLength =
      typeof rec["requestedContextLength"] === "number" &&
      Number.isFinite(rec["requestedContextLength"]) &&
      rec["requestedContextLength"] >= 0
        ? Math.trunc(rec["requestedContextLength"])
        : 0;
    const effectiveContextLength =
      typeof rec["effectiveContextLength"] === "number" &&
      Number.isFinite(rec["effectiveContextLength"]) &&
      rec["effectiveContextLength"] >= 0
        ? Math.trunc(rec["effectiveContextLength"])
        : requestedContextLength;
    const parallelSlots =
      typeof rec["parallelSlots"] === "number" && Number.isFinite(rec["parallelSlots"]) && rec["parallelSlots"] >= 1
        ? Math.trunc(rec["parallelSlots"])
        : 1;
    const estimatedVramMiB =
      typeof rec["estimatedVramMiB"] === "number" &&
      Number.isFinite(rec["estimatedVramMiB"]) &&
      rec["estimatedVramMiB"] >= 0
        ? Math.trunc(rec["estimatedVramMiB"])
        : 0;
    const activeRequests =
      typeof rec["activeRequests"] === "number" &&
      Number.isFinite(rec["activeRequests"]) &&
      rec["activeRequests"] >= 0
        ? Math.trunc(rec["activeRequests"])
        : 0;
    const rawStatus = typeof rec["status"] === "string" ? rec["status"].trim() : "";
    const status = (VALID_RESIDENT_STATUSES.has(rawStatus) ? rawStatus : "ready") as MeshResidentInstance["status"];
    const rawBackend = typeof rec["backend"] === "string" ? rec["backend"].trim() : "";
    const backend = (VALID_RESIDENT_BACKENDS.has(rawBackend)
      ? rawBackend
      : "ancilla-local") as MeshResidentInstance["backend"];
    out.push({
      modelId,
      ...(canonicalId !== undefined ? { canonicalId } : {}),
      ...(aliases && aliases.length > 0 ? { aliases } : {}),
      gpuIds,
      requestedContextLength,
      effectiveContextLength,
      parallelSlots,
      estimatedVramMiB,
      activeRequests,
      status,
      backend,
    });
  }
  return out;
}

export interface RegisteredMeshPeerProbeResult {
  origin: string;
  reachable: boolean;
  status: number;
  rttMs: number;
  sampledAt: number;
  telemetryAgeMs: number;
  hostname?: string;
  hardware?: FleetHardwareSummary;
  models: string[];
  modelDetails?: Record<string, FleetModelDetails>;
  residentInstances?: MeshResidentInstance[];
  queueDepth?: number;
  openaiBaseUrl?: string;
}

export async function probeRegisteredMeshPeer(
  origin: string,
  probe: FleetHttpProbeFn = defaultHttpProbe,
  timeoutMs = 1_800,
  extraHeaders?: Record<string, string>,
  forceRefresh = false,
): Promise<RegisteredMeshPeerProbeResult> {
  const cleanOrigin = origin.replace(/\/+$/, "");
  const startedMs = performance.now();
  const res = await probe(
    forceRefresh ? `${cleanOrigin}/api/mesh/info?refresh=1` : `${cleanOrigin}/api/mesh/info`,
    timeoutMs,
    extraHeaders,
  );
  const rttMs = Math.max(0, Math.round(performance.now() - startedMs));
  const now = Date.now();
  if (!res || res.status !== 200) {
    return {
      origin: cleanOrigin,
      reachable: false,
      status: res?.status ?? 0,
      rttMs,
      sampledAt: now,
      telemetryAgeMs: 0,
      models: [],
    };
  }
  const meshData = parseJsonSafe(res.body);
  if (!meshData || meshData["ok"] !== true) {
    return {
      origin: cleanOrigin,
      reachable: false,
      status: res.status,
      rttMs,
      sampledAt: now,
      telemetryAgeMs: 0,
      models: [],
    };
  }
  const telemetryAgeMs = parseTelemetryAgeMsFromProbe(res, meshData, now);
  const sampledAt = Math.max(0, now - telemetryAgeMs);
  const parsedHardware = parseHardwareSummary(meshData["hardware"]);
  const hardware = parsedHardware
    ? {
        ...parsedHardware,
        sampledAt,
        telemetryAgeMs,
      }
    : undefined;
  const rawModels = Array.isArray(meshData["models"]) ? meshData["models"] : [];
  const models = rawModels.filter((m): m is string => typeof m === "string" && m.trim().length > 0);
  const rawDetails = meshData["modelDetails"];
  const modelDetails =
    rawDetails && typeof rawDetails === "object" && !Array.isArray(rawDetails)
      ? (rawDetails as Record<string, FleetModelDetails>)
      : undefined;
  const residentInstances = Array.isArray(meshData["residentInstances"])
    ? parseMeshResidentInstances(meshData["residentInstances"])
    : undefined;
  const queueDepth =
    typeof meshData["queueDepth"] === "number" &&
    Number.isFinite(meshData["queueDepth"]) &&
    meshData["queueDepth"] >= 0
      ? Math.trunc(meshData["queueDepth"])
      : undefined;
  const rawOpenAiUrl = typeof meshData["openaiBaseUrl"] === "string" ? meshData["openaiBaseUrl"].trim() : "";
  const openaiBaseUrl = rawOpenAiUrl ? rawOpenAiUrl.replace(/\/+$/, "") : `${cleanOrigin}/api/mesh/v1`;
  const hostname = typeof meshData["hostname"] === "string" && meshData["hostname"].trim() ? meshData["hostname"].trim() : undefined;
  return {
    origin: cleanOrigin,
    reachable: true,
    status: res.status,
    rttMs,
    sampledAt,
    telemetryAgeMs,
    ...(hostname ? { hostname } : {}),
    ...(hardware ? { hardware } : {}),
    models,
    ...(modelDetails ? { modelDetails } : {}),
    ...(residentInstances ? { residentInstances } : {}),
    ...(queueDepth !== undefined ? { queueDepth } : {}),
    openaiBaseUrl,
  };
}

function parseHardwareSummary(raw: unknown): FleetHardwareSummary | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (typeof rec["hostname"] !== "string" || typeof rec["totalMemoryMiB"] !== "number") return undefined;
  const rawGpus = Array.isArray(rec["gpus"]) ? rec["gpus"] : [];
  const gpus: FleetGpuInfo[] = [];
  for (const item of rawGpus) {
    if (!item || typeof item !== "object") continue;
    const g = item as Record<string, unknown>;
    if (
      typeof g["index"] === "number" &&
      typeof g["name"] === "string" &&
      typeof g["memoryUsedMiB"] === "number" &&
      typeof g["memoryTotalMiB"] === "number" &&
      typeof g["utilizationPct"] === "number" &&
      typeof g["temperatureC"] === "number"
    ) {
      gpus.push({
        index: g["index"],
        name: g["name"],
        memoryUsedMiB: g["memoryUsedMiB"],
        memoryTotalMiB: g["memoryTotalMiB"],
        utilizationPct: g["utilizationPct"],
        temperatureC: g["temperatureC"],
        ...(typeof g["powerDrawW"] === "number" ? { powerDrawW: g["powerDrawW"] } : {}),
      });
    }
  }
  return {
    hostname: rec["hostname"],
    platform: typeof rec["platform"] === "string" ? rec["platform"] : "unknown",
    arch: typeof rec["arch"] === "string" ? rec["arch"] : "unknown",
    cpuCount: typeof rec["cpuCount"] === "number" ? rec["cpuCount"] : 1,
    totalMemoryMiB: rec["totalMemoryMiB"],
    freeMemoryMiB: typeof rec["freeMemoryMiB"] === "number" ? rec["freeMemoryMiB"] : 0,
    gpus,
    ...(typeof rec["sampledAt"] === "number" ? { sampledAt: rec["sampledAt"] } : {}),
    ...(typeof rec["telemetryAgeMs"] === "number" ? { telemetryAgeMs: rec["telemetryAgeMs"] } : {}),
  };
}

export async function probeRemotePeer(
  node: { hostname: string; dnsName: string; tailscaleIp?: string },
  probe: FleetHttpProbeFn,
  timeoutMs: number,
  remoteMeshTimeoutMs = Math.max(timeoutMs, 3500),
  skipFallbackOnMeshTimeout = false,
): Promise<{
  ancillaUrl?: string;
  studioUrl?: string;
  hardware?: FleetHardwareSummary;
  sampledAt?: number;
  telemetryAgeMs?: number;
  rttMs?: number;
  modelServers: FleetModelServer[];
}> {
  const meshTimeoutMs = remoteMeshTimeoutMs;
  const startedMs = performance.now();
  const [mesh8787, mesh443] = await Promise.all([
    probe(`https://${node.dnsName}:8787/api/mesh/info`, meshTimeoutMs),
    probe(`https://${node.dnsName}/api/mesh/info`, meshTimeoutMs),
  ]);
  const rttMs = Math.max(0, Math.round(performance.now() - startedMs));

  let meshOrigin: string | undefined;
  let meshData: Record<string, unknown> | null = null;
  let meshRes: FleetHttpProbeResponse | null = null;
  for (const candidate of [
    { res: mesh8787, origin: `https://${node.dnsName}:8787` },
    { res: mesh443, origin: `https://${node.dnsName}` },
  ]) {
    if (candidate.res?.status === 200) {
      const parsed = parseJsonSafe(candidate.res.body);
      if (parsed?.["ok"] === true) {
        meshOrigin = candidate.origin;
        meshData = parsed;
        meshRes = candidate.res;
        break;
      }
    }
  }

  const now = Date.now();
  const telemetryAgeMs = meshData ? parseTelemetryAgeMsFromProbe(meshRes, meshData, now) : undefined;
  const sampledAt = telemetryAgeMs !== undefined ? Math.max(0, now - telemetryAgeMs) : undefined;
  const parsedHardware = meshData ? parseHardwareSummary(meshData["hardware"]) : undefined;
  const hardware = parsedHardware
    ? {
        ...parsedHardware,
        ...(sampledAt !== undefined ? { sampledAt } : {}),
        ...(telemetryAgeMs !== undefined ? { telemetryAgeMs } : {}),
      }
    : undefined;
  const modelServers: FleetModelServer[] = [];

  if (meshData && meshOrigin) {
    const rawModels = Array.isArray(meshData["models"]) ? meshData["models"] : [];
    const models = rawModels.filter((m): m is string => typeof m === "string" && m.trim().length > 0);
    const rawDetails = meshData["modelDetails"];
    const modelDetails =
      rawDetails && typeof rawDetails === "object" && !Array.isArray(rawDetails)
        ? (rawDetails as Record<string, FleetModelDetails>)
        : undefined;
    const residentInstances = Array.isArray(meshData["residentInstances"])
      ? parseMeshResidentInstances(meshData["residentInstances"])
      : undefined;
    const queueDepth =
      typeof meshData["queueDepth"] === "number" &&
      Number.isFinite(meshData["queueDepth"]) &&
      meshData["queueDepth"] >= 0
        ? Math.trunc(meshData["queueDepth"])
        : undefined;
    const rawOpenAiUrl = typeof meshData["openaiBaseUrl"] === "string" ? meshData["openaiBaseUrl"].trim() : "";
    const meshBaseUrl = rawOpenAiUrl ? rawOpenAiUrl.replace(/\/+$/, "") : `${meshOrigin}/api/mesh/v1`;
    if (models.length > 0) {
      modelServers.push({
        id: `ancilla-mesh:${node.dnsName}`,
        kind: "ancilla-mesh",
        label: `Ancilla Mesh (${node.hostname})`,
        baseUrl: meshBaseUrl,
        reachable: true,
        models,
        ...(modelDetails ? { modelDetails } : {}),
        activeModel: models[0],
        requiresAuth: false,
      });
      return {
        ancillaUrl: meshOrigin,
        ...(hardware ? { hardware } : {}),
        ...(residentInstances ? { residentInstances } : {}),
        ...(queueDepth !== undefined ? { queueDepth } : {}),
        ...(sampledAt !== undefined ? { sampledAt } : {}),
        ...(telemetryAgeMs !== undefined ? { telemetryAgeMs } : {}),
        rttMs,
        modelServers,
      };
    }
  }

  // When bounded poller mode is active and neither /api/mesh/info probe returned a valid ok:true mesh response
  // (including HTTP 502/503/404 from Tailscale Serve as well as null timeout), avoid a second round of slow probes.
  if (skipFallbackOnMeshTimeout && !meshOrigin) {
    return {
      rttMs,
      modelServers,
    };
  }

  const [studioRemote, ancilla8787, ancilla443] = await Promise.all([
    probeUnslothEndpoint(`https://${node.dnsName}:8888`, probe, timeoutMs, node.hostname),
    meshOrigin ? Promise.resolve(null) : probe(`https://${node.dnsName}:8787/api/health`, timeoutMs),
    meshOrigin ? Promise.resolve(null) : probe(`https://${node.dnsName}/api/health`, timeoutMs),
  ]);

  let ancillaUrl: string | undefined = meshOrigin;
  if (!ancillaUrl) {
    for (const candidate of [
      { res: ancilla8787, url: `https://${node.dnsName}:8787` },
      { res: ancilla443, url: `https://${node.dnsName}` },
    ]) {
      if (candidate.res?.status === 200) {
        const parsed = parseJsonSafe(candidate.res.body);
        if (parsed?.["ok"] === true && typeof parsed?.["version"] === "string") {
          ancillaUrl = candidate.url;
          break;
        }
      }
    }
  }

  if (modelServers.length === 0 && studioRemote) {
    modelServers.push(studioRemote);
  }
  return {
    ...(ancillaUrl ? { ancillaUrl } : {}),
    ...(studioRemote ? { studioUrl: `https://${node.dnsName}:8888` } : {}),
    ...(hardware ? { hardware } : {}),
    ...(sampledAt !== undefined ? { sampledAt } : {}),
    ...(telemetryAgeMs !== undefined ? { telemetryAgeMs } : {}),
    rttMs,
    modelServers,
  };
}

function mapLocalServersForTailnet(
  localServers: FleetModelServer[],
  serveRoutes: { port: number; proxyTarget: string; url: string }[],
  selfDnsName: string | undefined,
): { servers: FleetModelServer[]; studioUrl?: string } {
  let studioUrl: string | undefined;
  const mapped = localServers.map((server) => {
    let urlPort: number | null = null;
    try {
      const u = new URL(server.baseUrl);
      urlPort = Number(u.port || (u.protocol === "https:" ? 443 : 80));
    } catch {
      urlPort = null;
    }
    if (urlPort !== null) {
      const route = serveRoutes.find((r) => matchesLocalServeTarget(r.proxyTarget, urlPort));
      if (route) {
        const cleanRouteUrl = route.url.replace(/\/+$/, "");
        if (server.kind === "unsloth") studioUrl = cleanRouteUrl;
        return {
          ...server,
          baseUrl: `${cleanRouteUrl}/v1`,
        };
      }
    }
    if (server.kind === "unsloth" && selfDnsName) {
      return server;
    }
    return server;
  });
  return { servers: mapped, ...(studioUrl ? { studioUrl } : {}) };
}

export async function discoverTailnetFleet(opts: {
  localPort?: number;
  currentRemoteUrl?: string;
  exec?: FleetExecFn;
  probe?: FleetHttpProbeFn;
  timeoutMs?: number;
  remoteTimeoutMs?: number;
  skipFallbackOnMeshTimeout?: boolean;
  skipPeerHostIds?: Set<string> | readonly string[];
  preloadedServers?: FleetModelServer[] | Promise<FleetModelServer[]>;
  localRuntimeServer?: FleetModelServer | null;
  localResidentInstances?: MeshResidentInstance[];
  localQueueDepth?: number;
  backendApiKeys?: Partial<Record<FleetModelServerKind, string>>;
} = {}): Promise<FleetSnapshot> {
  const exec = opts.exec ?? defaultExec;
  const probe = opts.probe ?? defaultHttpProbe;
  const timeoutMs = opts.timeoutMs ?? 1200;
  const remoteTimeoutMs = opts.remoteTimeoutMs ?? Math.max(timeoutMs, 3500);
  const skipFallbackOnMeshTimeout = opts.skipFallbackOnMeshTimeout === true;
  const bin = findTailscaleBinary();

  const localServersPromise = opts.preloadedServers
    ? Promise.resolve(opts.preloadedServers)
    : discoverLocalModelServers({
        probe,
        timeoutMs,
        backendApiKeys: opts.backendApiKeys,
        localRuntimeServer: opts.localRuntimeServer,
      });

  const [localHardware, statusResult, serveResult] = await Promise.all([
    collectLocalHardware(exec),
    bin
      ? exec(bin, ["status", "--json"], { timeout: 3000, windowsHide: true }).catch(() => null)
      : Promise.resolve(null),
    bin
      ? exec(bin, ["serve", "status", "--json"], { timeout: 3000, windowsHide: true }).catch(() => null)
      : Promise.resolve(null),
  ]);

  const buildFallbackSelf = async (): Promise<FleetMachine> => {
    const servers = await localServersPromise;
    return {
      id: "self",
      hostname: localHardware.hostname,
      os: localHardware.platform,
      online: true,
      isSelf: true,
      modelServers: servers,
      ...(opts.localResidentInstances ? { residentInstances: opts.localResidentInstances } : {}),
      ...(opts.localQueueDepth !== undefined ? { queueDepth: opts.localQueueDepth } : {}),
      hardware: localHardware,
      sampledAt: localHardware.sampledAt ?? Date.now(),
      telemetryAgeMs: localHardware.telemetryAgeMs ?? 0,
      rttMs: 0,
    };
  };

  if (!statusResult) {
    const now = Date.now();
    return {
      ok: true,
      tailscaleConnected: false,
      localHardware,
      machines: [await buildFallbackSelf()],
      updatedAt: now,
      sampledAt: localHardware.sampledAt ?? now,
      telemetryAgeMs: localHardware.telemetryAgeMs ?? 0,
    };
  }

  let parsedStatus: RawTailscaleStatus | null = null;
  try {
    parsedStatus = JSON.parse(statusResult.stdout) as RawTailscaleStatus;
  } catch {
    return {
      ok: true,
      tailscaleConnected: false,
      localHardware,
      machines: [await buildFallbackSelf()],
      updatedAt: Date.now(),
      error: "Unable to parse tailscale status output.",
    };
  }

  if (parsedStatus.BackendState !== "Running" || !parsedStatus.Self) {
    return {
      ok: true,
      tailscaleConnected: false,
      localHardware,
      machines: [await buildFallbackSelf()],
      updatedAt: Date.now(),
      error: `Tailscale backend state is ${parsedStatus.BackendState ?? "unknown"}.`,
    };
  }

  const selfNode = parsedStatus.Self;
  const selfDns = cleanDnsName(selfNode.DNSName);
  const serveState = parseTailscaleServeStatus(serveResult?.stdout ?? "", selfDns);
  const selfUserId = selfNode.UserID;
  const userInfo = selfUserId !== undefined ? parsedStatus.User?.[String(selfUserId)] : undefined;
  const accountLogin = userInfo?.LoginName || parsedStatus.CurrentTailnet?.Name;
  const accountName = userInfo?.DisplayName;
  const tailnet = parsedStatus.CurrentTailnet?.MagicDNSSuffix;

  const peersRaw = Object.values(parsedStatus.Peer ?? {}).filter(
    (peer) => peer && (!selfUserId || sameUserId(peer.UserID, selfUserId)),
  );

  const onlineDesktopPeers = peersRaw
    .filter((peer) => peer.Online === true && !isMobileOs(peer.OS ?? "") && cleanDnsName(peer.DNSName))
    .slice(0, 12);

  const probedById = new Map<
    string,
    {
      ancillaUrl?: string;
      studioUrl?: string;
      hardware?: FleetHardwareSummary;
      residentInstances?: MeshResidentInstance[];
      queueDepth?: number;
      sampledAt?: number;
      telemetryAgeMs?: number;
      rttMs?: number;
      modelServers: FleetModelServer[];
    }
  >();
  const skipSet = new Set(
    (opts.skipPeerHostIds ? [...opts.skipPeerHostIds] : []).map((s) => s.trim().toLowerCase()),
  );
  const peerPromises = onlineDesktopPeers.map(async (peer) => {
    const dnsName = cleanDnsName(peer.DNSName);
    const id = peer.ID ?? dnsName ?? "";
    if (!dnsName || !id) return;
    const slug = (peer.HostName?.trim() || dnsName)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 48);
    if (skipSet.has(id.toLowerCase()) || (slug && skipSet.has(slug)) || skipSet.has(dnsName.toLowerCase())) {
      return;
    }
    const result = await probeRemotePeer(
      {
        hostname: peer.HostName?.trim() || dnsName,
        dnsName,
        tailscaleIp: firstIpv4(peer.TailscaleIPs),
      },
      probe,
      timeoutMs,
      remoteTimeoutMs,
      skipFallbackOnMeshTimeout,
    );
    probedById.set(id, result);
  });

  const [localServers] = await Promise.all([localServersPromise, ...peerPromises]);

  const { servers: selfModelServers, studioUrl } = mapLocalServersForTailnet(localServers, serveState.routes, selfDns);
  const servedAncillaRoute =
    opts.localPort !== undefined
      ? serveState.routes.find((r) => matchesLocalServeTarget(r.proxyTarget, opts.localPort!))
      : undefined;
  const ancillaUrl = opts.currentRemoteUrl ?? servedAncillaRoute?.url;

  const selfMachine: FleetMachine = {
    id: selfNode.ID ?? "self",
    hostname: selfNode.HostName?.trim() || localHardware.hostname,
    ...(selfDns ? { dnsName: selfDns } : {}),
    ...(firstIpv4(selfNode.TailscaleIPs) ? { tailscaleIp: firstIpv4(selfNode.TailscaleIPs) } : {}),
    os: selfNode.OS ?? localHardware.platform,
    online: selfNode.Online !== false,
    isSelf: true,
    ...(ancillaUrl ? { ancillaUrl } : {}),
    ...(studioUrl ? { studioUrl } : {}),
    modelServers: selfModelServers,
    ...(opts.localResidentInstances ? { residentInstances: opts.localResidentInstances } : {}),
    ...(opts.localQueueDepth !== undefined ? { queueDepth: opts.localQueueDepth } : {}),
    hardware: localHardware,
    sampledAt: localHardware.sampledAt ?? Date.now(),
    telemetryAgeMs: localHardware.telemetryAgeMs ?? 0,
    rttMs: 0,
  };

  const peerMachines: FleetMachine[] = peersRaw.map((peer) => {
    const dnsName = cleanDnsName(peer.DNSName);
    const id = peer.ID ?? dnsName ?? peer.HostName ?? "peer";
    const probed = probedById.get(id);
    const lastSeen =
      peer.LastSeen && !peer.LastSeen.startsWith("0001-01-01") ? peer.LastSeen : undefined;
    return {
      id,
      hostname: peer.HostName?.trim() || dnsName || id,
      ...(dnsName ? { dnsName } : {}),
      ...(firstIpv4(peer.TailscaleIPs) ? { tailscaleIp: firstIpv4(peer.TailscaleIPs) } : {}),
      os: peer.OS ?? "unknown",
      online: peer.Online === true,
      isSelf: false,
      ...(lastSeen ? { lastSeen } : {}),
      ...(probed?.ancillaUrl ? { ancillaUrl: probed.ancillaUrl } : {}),
      ...(probed?.studioUrl ? { studioUrl: probed.studioUrl } : {}),
      ...(probed?.hardware ? { hardware: probed.hardware } : {}),
      ...(probed?.residentInstances ? { residentInstances: probed.residentInstances } : {}),
      ...(probed?.queueDepth !== undefined ? { queueDepth: probed.queueDepth } : {}),
      ...(probed?.sampledAt !== undefined ? { sampledAt: probed.sampledAt } : {}),
      ...(probed?.telemetryAgeMs !== undefined ? { telemetryAgeMs: probed.telemetryAgeMs } : {}),
      ...(probed?.rttMs !== undefined ? { rttMs: probed.rttMs } : {}),
      modelServers: probed?.modelServers ?? [],
    };
  });

  peerMachines.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.hostname.localeCompare(b.hostname);
  });

  const now = Date.now();
  return {
    ok: true,
    tailscaleConnected: true,
    ...(accountLogin ? { accountLogin } : {}),
    ...(accountName ? { accountName } : {}),
    ...(tailnet ? { tailnet } : {}),
    selfMachineId: selfMachine.id,
    localHardware,
    machines: [selfMachine, ...peerMachines],
    updatedAt: now,
    sampledAt: localHardware.sampledAt ?? now,
    telemetryAgeMs: localHardware.telemetryAgeMs ?? 0,
  };
}

export async function discoverProvidersSnapshot(opts: {
  localPort?: number;
  currentRemoteUrl?: string;
  exec?: FleetExecFn;
  probe?: FleetHttpProbeFn;
  timeoutMs?: number;
  remoteTimeoutMs?: number;
  skipFallbackOnMeshTimeout?: boolean;
  skipPeerHostIds?: Set<string> | readonly string[];
  localRuntimeServer?: FleetModelServer | null;
  localResidentInstances?: MeshResidentInstance[];
  localQueueDepth?: number;
  backendApiKeys?: Partial<Record<FleetModelServerKind, string>>;
} = {}): Promise<LocalProviderDiscoverySnapshot> {
  const localServersPromise = discoverLocalModelServers({
    probe: opts.probe,
    timeoutMs: opts.timeoutMs,
    backendApiKeys: opts.backendApiKeys,
    localRuntimeServer: opts.localRuntimeServer,
  });
  const [localServers, fleet] = await Promise.all([
    localServersPromise,
    discoverTailnetFleet({
      ...opts,
      preloadedServers: localServersPromise,
      skipFallbackOnMeshTimeout: opts.skipFallbackOnMeshTimeout ?? false,
      remoteTimeoutMs: Math.min(opts.remoteTimeoutMs ?? opts.timeoutMs ?? 1_800, 1_800),
    }),
  ]);
  const tailnetMachines = fleet.machines.filter((m) => !m.isSelf && m.online && m.modelServers.length > 0);
  return {
    hardware: fleet.localHardware,
    localServers,
    tailnetMachines,
  };
}
