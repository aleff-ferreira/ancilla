import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { ValidationError } from "./profile.js";

/**
 * Notes found by what they mean, not only by the words they share. An embedding model (any server that speaks the common
 * `/embeddings` protocol: llama.cpp, Ollama, LM Studio, a hosted one) turns a note and a question into vectors, and the
 * notes nearest the question in meaning are added to the candidates the ordinary retrieval ranks. It is off until the
 * user names a model, and then it is the only thing that sends the text of notes anywhere: to the address they gave.
 * Measured, with a real model, in docs/assistant-evaluation.md.
 */

export interface Embedder {
  /** Names what made the vectors (the model and the address it was asked at): vectors of another id are not comparable. */
  readonly id: string;
  /** The vectors of some texts (notes), in the order given. */
  embed(texts: readonly string[], signal?: AbortSignal): Promise<Float32Array[]>;
  /** The vector of a question: models that want a question marked as one are told so here. */
  query(text: string, signal?: AbortSignal): Promise<Float32Array>;
}

export interface EmbeddingSettings {
  baseUrl: string;
  model: string;
  /** Put before a question and not before a note, for models that were trained to tell them apart. */
  queryPrefix: string;
  /** The name of an environment variable that holds a key, when the server wants one. */
  apiKeyEnv: string | null;
  /** A note at least this close in meaning (cosine) is added, nearest first. */
  minCosine: number;
  /**
   * The nearest note is also added when it is at least this close and `standoutLead` ahead of the next nearest: the note
   * that stands out. Null leaves this reason out. It finds the answer to a question that no note is very near to.
   */
  standoutCosine: number | null;
  standoutLead: number;
  /** At most this many notes are added by meaning. */
  most: number;
}

/**
 * Measured with Qwen3-Embedding-0.6B (docs/assistant-evaluation.md): a note at least 0.65 close, or the nearest when at
 * least 0.5 close and 0.15 ahead of the next, two notes at most. Chosen on the development questions as the setting that
 * finds the most for a loss of precision within the adoption rule's two points, and then confirmed on the held-out ones.
 * Another model scores nearness on another scale: these numbers are a start for it, not a finding about it.
 */
export const DEFAULT_EMBEDDING_SETTINGS: Omit<EmbeddingSettings, "baseUrl" | "model"> = { queryPrefix: "", apiKeyEnv: null, minCosine: 0.65, standoutCosine: 0.5, standoutLead: 0.15, most: 2 };

export const EMBEDDING_FILE = "embeddings.json";

/** Explicit allowlist of environment variable names permitted for embedding provider auth headers. */
export const ALLOWED_EMBEDDING_API_KEY_ENVS: ReadonlySet<string> = new Set([
  "OPENAI_API_KEY",
  "EMBEDDING_API_KEY",
  "EMBEDDINGS_API_KEY",
  "ANCILLA_EMBEDDING_API_KEY",
  "ANCILLA_UNSLOTH_API_KEY",
  "VOYAGE_API_KEY",
  "COHERE_API_KEY",
  "JINA_API_KEY",
  "MISTRAL_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "TOGETHER_API_KEY",
  "FIREWORKS_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "HUGGINGFACE_API_KEY",
  "HF_TOKEN",
  "OLLAMA_API_KEY",
]);

const INTERNAL_HOST_SUFFIXES = [".local", ".internal", ".arpa", ".ts.net"];

export function isExplicitLoopbackHostname(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, "").trim().toLowerCase().replace(/\.$/, "");
  return clean === "127.0.0.1" || clean === "::1" || clean === "localhost";
}

function parseIpv6Hextets(ip: string): number[] | null {
  if (isIP(ip) !== 6) return null;
  const dbl = ip.indexOf("::");
  const leftRaw = dbl === -1 ? ip : ip.slice(0, dbl);
  const rightRaw = dbl === -1 ? "" : ip.slice(dbl + 2);
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1 || isIP(tok) !== 4) return null;
        const octets = tok.split(".").map(Number);
        out.push(((octets[0]! << 8) | octets[1]!) >>> 0, ((octets[2]! << 8) | octets[3]!) >>> 0);
      } else {
        const val = parseInt(tok, 16);
        if (!Number.isFinite(val) || val < 0 || val > 0xffff) return null;
        out.push(val);
      }
    }
    return out;
  };
  const left = parsePart(leftRaw);
  const right = parsePart(rightRaw);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if ((dbl === -1 && missing !== 0) || (dbl !== -1 && missing < 0)) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function parseMappedIpv4(ip: string): string | null {
  const clean = ip.split("%")[0]!.trim().toLowerCase();
  const groups = parseIpv6Hextets(clean);
  if (!groups) return null;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
  const isMapped = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff;
  const isCompat = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && !(g6 === 0 && (g7 === 0 || g7 === 1));
  const isTranslated = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0;
  if (!isMapped && !isCompat && !isTranslated) return null;
  return `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
}

function isLoopbackIp(ip: string): boolean {
  const clean = ip.split("%")[0]!.trim().toLowerCase();
  if (clean === "::1" || clean === "0:0:0:0:0:0:0:1") return true;
  if (isIP(clean) === 4) {
    const first = Number(clean.split(".")[0]);
    return first === 127;
  }
  return false;
}

export function isForbiddenEmbeddingIp(rawIp: string, opts: { allowLoopback?: boolean } = {}): boolean {
  const ip = rawIp.split("%")[0]!.trim().toLowerCase();
  if (!ip) return true;
  const mappedV4 = parseMappedIpv4(ip);
  if (mappedV4) {
    // Never permit IPv4-mapped IPv6 bypasses like ::ffff:127.0.0.1 even if allowLoopback is requested.
    return isForbiddenEmbeddingIp(mappedV4, { allowLoopback: false });
  }
  if (isIP(ip) === 4) {
    const parts = ip.split(".").map(Number);
    const [a = 0, b = 0, c = 0] = parts;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    if (a === 127) return opts.allowLoopback !== true; // 127.0.0.0/8
    if (a === 169 && b === 254) return true; // Link-local / cloud metadata 169.254.0.0/16
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 198 && (b === 18 || b === 19)) return true; // Benchmark 198.18.0.0/15
    if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
    if (a >= 224) return true; // Multicast & reserved
    return false;
  }
  const groups = parseIpv6Hextets(ip);
  if (groups) {
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0) return true; // ::
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) {
      return opts.allowLoopback !== true; // ::1
    }
    if ((g0 & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
    if ((g0 & 0xffc0) === 0xfe80) return true; // Link-local fe80::/10
    if ((g0 & 0xff00) === 0xff00) return true; // Multicast ff00::/8
    if (g0 === 0x0064 && g1 === 0xff9b && (g2 === 0 || g2 === 1)) return true; // NAT64
    return false;
  }
  return true;
}

function parseBaseUrlSyntax(baseUrl: string): { url: URL; host: string; explicitLoopback: boolean } {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new ValidationError("baseUrl", "baseUrl must be an http or https address");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ValidationError("baseUrl", "baseUrl must be an http or https address");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new ValidationError("baseUrl", "baseUrl must not include credentials, query parameters, or fragments");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").trim().toLowerCase();
  if (!host) throw new ValidationError("baseUrl", "baseUrl must include a host");
  const normalizedHost = host.replace(/\.$/, "");
  if (INTERNAL_HOST_SUFFIXES.some((sfx) => normalizedHost === sfx.slice(1) || normalizedHost.endsWith(sfx))) {
    throw new ValidationError("baseUrl", "baseUrl must not target an internal or local discovery domain");
  }
  const explicitLoopback = isExplicitLoopbackHostname(host);
  if (isIP(host) !== 0 && isForbiddenEmbeddingIp(host, { allowLoopback: explicitLoopback })) {
    throw new ValidationError("baseUrl", "baseUrl must not target a private, link-local, or restricted IP address");
  }
  return { url, host, explicitLoopback };
}

export async function validateEmbeddingTargetUrl(
  rawUrl: string,
  opts?: { lookup?: typeof dnsLookup },
): Promise<URL> {
  const { url, host, explicitLoopback } = parseBaseUrlSyntax(rawUrl.trim());
  if (isIP(host) !== 0) return url;
  const doLookup = opts?.lookup ?? dnsLookup;
  let records: Array<{ address: string; family: number }>;
  try {
    records = await doLookup(host, { all: true });
  } catch {
    throw new ValidationError("baseUrl", "embedding host could not be resolved");
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new ValidationError("baseUrl", "embedding host could not be resolved");
  }
  for (const rec of records) {
    if (explicitLoopback) {
      if (!isLoopbackIp(rec.address)) {
        throw new ValidationError("baseUrl", "localhost embedding target must resolve only to loopback addresses");
      }
    } else if (isForbiddenEmbeddingIp(rec.address, { allowLoopback: false })) {
      throw new ValidationError("baseUrl", "embedding host resolves to a private, link-local, or restricted network address");
    }
  }
  return url;
}

export function resolveAllowedEmbeddingApiKey(
  apiKeyEnv: string | null,
  env: NodeJS.ProcessEnv = process.env,
  storedKey?: string | null,
): string | null {
  if (typeof storedKey === "string" && storedKey.length > 0) return storedKey;
  if (!apiKeyEnv || !ALLOWED_EMBEDDING_API_KEY_ENVS.has(apiKeyEnv)) return null;
  const val = env[apiKeyEnv];
  return typeof val === "string" && val.length > 0 ? val : null;
}

/** The server refused a request as wrong (a 4xx): retrying the same text will not help, unlike a server that is down. */
export class EmbeddingRejected extends Error {
  constructor(readonly status: number) {
    super(`the embedding server refused the request (${status})`);
    this.name = "EmbeddingRejected";
  }
}

function normalised(values: number[]): Float32Array {
  let norm = 0;
  for (const x of values) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  return Float32Array.from(values, (x) => x / norm);
}

/** The cosine of two vectors that were normalised when they were made. */
export function dot(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let s = 0;
  for (let i = 0; i < n; i++) s += (a[i] as number) * (b[i] as number);
  return s;
}

export function toBlob(v: Float32Array): Uint8Array {
  return new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
}

export function fromBlob(b: Uint8Array): Float32Array {
  // A copy, so the floats sit at the start of a buffer of their own: a view into a larger one may not be aligned.
  const copy = new Uint8Array(b);
  return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
}

/** Symmetric Int8 scalar quantization (`~4x` RAM reduction over Float32 with `< 0.002` cosine drift). */
export function quantizeInt8(v: Float32Array): { i8: Uint8Array; scale: number } {
  let maxAbs = 0;
  for (let i = 0; i < v.length; i++) {
    const a = Math.abs(v[i] ?? 0);
    if (a > maxAbs) maxAbs = a;
  }
  const scale = maxAbs > 0 ? maxAbs / 127 : 1 / 127;
  const inv = maxAbs > 0 ? 127 / maxAbs : 0;
  const signed = new Int8Array(v.length);
  for (let i = 0; i < v.length; i++) {
    signed[i] = Math.max(-127, Math.min(127, Math.round((v[i] ?? 0) * inv)));
  }
  return { i8: new Uint8Array(signed.buffer, signed.byteOffset, signed.byteLength), scale };
}

export function dequantizeInt8(b: Uint8Array, scale: number): Float32Array {
  const signed = new Int8Array(b.buffer, b.byteOffset, b.byteLength);
  const out = new Float32Array(signed.length);
  for (let i = 0; i < signed.length; i++) {
    out[i] = (signed[i] ?? 0) * scale;
  }
  return out;
}

export function dotInt8(query: Float32Array, b: Uint8Array, scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) return 0;
  if (query.length === 0 || b.byteLength === 0 || query.length !== b.byteLength) return 0;
  const signed = new Int8Array(b.buffer, b.byteOffset, b.byteLength);
  let acc = 0;
  for (let i = 0; i < query.length; i++) {
    const q = query[i] ?? 0;
    if (!Number.isFinite(q)) return 0;
    acc += q * (signed[i] ?? 0);
  }
  const out = acc * scale;
  return Number.isFinite(out) ? out : 0;
}

/** A short name for an address that does not carry anything that was in it (a password in the URL, a key in the query). */
function addressTag(baseUrl: string): string {
  return createHash("sha256").update(baseUrl.replace(/\/+$/, "")).digest("hex").slice(0, 8);
}

export interface OpenAiEmbedderOptions {
  settings: EmbeddingSettings;
  apiKey?: string | null;
  fetchImpl?: typeof fetch;
  lookup?: typeof dnsLookup;
  /** How long one request may take. */
  timeoutMs?: number;
}

export class OpenAiEmbedder implements Embedder {
  readonly id: string;

  constructor(private readonly options: OpenAiEmbedderOptions) {
    this.id = `${options.settings.model}@${addressTag(options.settings.baseUrl)}`;
  }

  private async request(inputs: readonly string[], signal?: AbortSignal): Promise<Float32Array[]> {
    const { settings, apiKey } = this.options;
    await validateEmbeddingTargetUrl(settings.baseUrl, this.options.lookup ? { lookup: this.options.lookup } : undefined);
    const doFetch = this.options.fetchImpl ?? fetch;
    const timeout = AbortSignal.timeout(this.options.timeoutMs ?? 20_000);
    const response = await doFetch(`${settings.baseUrl.replace(/\/+$/, "")}/embeddings`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ model: settings.model, input: inputs }),
      redirect: "manual",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.status >= 300 && response.status < 400) {
      throw new Error("the embedding server returned an unexpected redirect");
    }
    if (response.status >= 400 && response.status < 500) throw new EmbeddingRejected(response.status);
    if (!response.ok) throw new Error(`the embedding server answered ${response.status}`);
    const body = (await response.json()) as { data?: Array<{ embedding?: number[]; index?: number }> };
    if (!Array.isArray(body.data) || body.data.length !== inputs.length) throw new Error("the embedding server answered with the wrong number of vectors");
    return [...body.data]
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      .map((d) => {
        if (!Array.isArray(d.embedding) || d.embedding.length === 0) throw new Error("the embedding server answered with an empty vector");
        return normalised(d.embedding);
      });
  }

  async embed(texts: readonly string[], signal?: AbortSignal): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (let from = 0; from < texts.length; from += 32) out.push(...(await this.request(texts.slice(from, from + 32), signal)));
    return out;
  }

  async query(text: string, signal?: AbortSignal): Promise<Float32Array> {
    const [vector] = await this.request([`${this.options.settings.queryPrefix}${text}`], signal);
    return vector as Float32Array;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Checks settings from the page or the file: an address that is http(s), a model name, cosines between 0.3 and 0.95, a lead of 0.02 to 0.5, one to six notes. */
export function parseEmbeddingSettings(raw: unknown): EmbeddingSettings {
  if (!isObject(raw)) throw new ValidationError("embeddings", "embeddings must be an object");
  const text = (key: string, max: number, required: boolean): string => {
    const v = raw[key];
    if (v === undefined || v === null || v === "") {
      if (required) throw new ValidationError(key, `${key} is required`);
      return "";
    }
    if (typeof v !== "string" || v.length > max) throw new ValidationError(key, `${key} must be text of at most ${max} characters`);
    return v;
  };
  const baseUrl = text("baseUrl", 300, true).trim();
  if (!/^https?:\/\/[^\s]+$/i.test(baseUrl)) throw new ValidationError("baseUrl", "baseUrl must be an http or https address");
  parseBaseUrlSyntax(baseUrl);
  const model = text("model", 200, true).trim();
  const apiKeyEnv = text("apiKeyEnv", 100, false).trim();
  if (apiKeyEnv !== "") {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) {
      throw new ValidationError("apiKeyEnv", "apiKeyEnv must be the name of an environment variable");
    }
    if (!ALLOWED_EMBEDDING_API_KEY_ENVS.has(apiKeyEnv)) {
      throw new ValidationError("apiKeyEnv", "apiKeyEnv must be an allowlisted embedding API key environment variable");
    }
  }
  const minCosine = raw["minCosine"] === undefined ? DEFAULT_EMBEDDING_SETTINGS.minCosine : raw["minCosine"];
  if (typeof minCosine !== "number" || !Number.isFinite(minCosine) || minCosine < 0.3 || minCosine > 0.95) throw new ValidationError("minCosine", "minCosine must be a number from 0.3 to 0.95");
  const standoutCosine = raw["standoutCosine"] === undefined ? DEFAULT_EMBEDDING_SETTINGS.standoutCosine : raw["standoutCosine"];
  if (standoutCosine !== null && (typeof standoutCosine !== "number" || !Number.isFinite(standoutCosine) || standoutCosine < 0.3 || standoutCosine > 0.95)) {
    throw new ValidationError("standoutCosine", "standoutCosine must be a number from 0.3 to 0.95, or null to leave this reason out");
  }
  const standoutLead = raw["standoutLead"] === undefined ? DEFAULT_EMBEDDING_SETTINGS.standoutLead : raw["standoutLead"];
  if (typeof standoutLead !== "number" || !Number.isFinite(standoutLead) || standoutLead < 0.02 || standoutLead > 0.5) throw new ValidationError("standoutLead", "standoutLead must be a number from 0.02 to 0.5");
  const most = raw["most"] === undefined ? DEFAULT_EMBEDDING_SETTINGS.most : raw["most"];
  if (typeof most !== "number" || !Number.isInteger(most) || most < 1 || most > 6) throw new ValidationError("most", "most must be a whole number from 1 to 6");
  return { baseUrl, model, queryPrefix: text("queryPrefix", 300, false), apiKeyEnv: apiKeyEnv === "" ? null : apiKeyEnv, minCosine, standoutCosine, standoutLead, most };
}

/**
 * Reads the settings the user saved, or null when meaning search is not set up. A file that cannot be understood (a typo
 * in one edited by hand, say) also gives null, and `onProblem` is told why, so that it is not simply off with no reason.
 */
export function readEmbeddingSettings(dataDir: string, onProblem?: (message: string) => void): EmbeddingSettings | null {
  if (dataDir === ":memory:") return null;
  const path = join(dataDir, EMBEDDING_FILE);
  if (!existsSync(path)) return null;
  try {
    return parseEmbeddingSettings(JSON.parse(readFileSync(path, "utf8")) as unknown);
  } catch (error) {
    onProblem?.(`${EMBEDDING_FILE} could not be used, so meaning search is off: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** Saves the settings (they hold no key, only the name of the variable that does), or removes the file when there are none. */
export function writeEmbeddingSettings(dataDir: string, settings: EmbeddingSettings | null): void {
  if (dataDir === ":memory:") return;
  const path = join(dataDir, EMBEDDING_FILE);
  if (settings === null) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(dataDir, { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

export function embedderFor(
  settings: EmbeddingSettings,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: typeof fetch,
  storedKey?: string | null,
): OpenAiEmbedder {
  const key = resolveAllowedEmbeddingApiKey(settings.apiKeyEnv, env, storedKey);
  return new OpenAiEmbedder({ settings, apiKey: key, ...(fetchImpl ? { fetchImpl } : {}) });
}

/** Whether a saved secret or the variable that should hold the key is set, without saying what it holds. */
export function keyIsSet(settings: EmbeddingSettings, env: NodeJS.ProcessEnv = process.env, storedKey?: string | null): boolean {
  if (typeof storedKey === "string" && storedKey.length > 0) return true;
  return resolveAllowedEmbeddingApiKey(settings.apiKeyEnv, env, null) !== null;
}

export type EmbeddingTest = { ok: true; dimensions: number; ms: number } | { ok: false; error: string };

/** Asks the server for one vector, to tell the person whether what they typed works. Never throws. */
export async function testEmbedding(
  settings: EmbeddingSettings,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: typeof fetch,
  storedKey?: string | null,
  lookup?: typeof dnsLookup,
): Promise<EmbeddingTest> {
  const started = Date.now();
  try {
    if (settings.apiKeyEnv !== null && !ALLOWED_EMBEDDING_API_KEY_ENVS.has(settings.apiKeyEnv)) {
      return { ok: false, error: "apiKeyEnv is not an allowlisted embedding API key environment variable" };
    }
    const embedder = new OpenAiEmbedder({
      settings,
      apiKey: resolveAllowedEmbeddingApiKey(settings.apiKeyEnv, env, storedKey),
      timeoutMs: 8000,
      ...(fetchImpl ? { fetchImpl } : {}),
      ...(lookup ? { lookup } : {}),
    });
    const [vector] = await embedder.embed(["a short sentence to try the model on"]);
    if (!vector || vector.length === 0) return { ok: false, error: "the server answered, but with no vector" };
    return { ok: true, dimensions: vector.length, ms: Date.now() - started };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // A refused connection reads "fetch failed"; the cause says what actually happened.
    const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
    return { ok: false, error: `${reason}${cause}`.slice(0, 300) };
  }
}
