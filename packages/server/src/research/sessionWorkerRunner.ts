import { isIP } from "node:net";
import {
  type ObservedToolCall,
  type OrchestratorAgentSelection,
  type PlacementCoordinator,
  type PlacementLeaseGrant,
  type PlacementLeaseOutcome,
  type ProviderId,
  type ResearchFailureKind,
  type ResearchModelIds,
  type SavedSource,
  type SessionManager,
  type ToolCallOutcome,
  type WorkerBudgets,
  type WorkerResult,
  type WorkerRunner,
  type WorkerSink,
  type WorkerStatus,
  type WorkerTask,
  parseFindings as parseEngineFindings,
  stripLastFencedBlock,
} from "@ancilla/daemon";
import { DEFAULT_RESEARCH_STARTUP_MS, describeMs, raceStartup } from "./startup.js";
import {
  TURN_CANCEL_GRACE_MS,
  approvalSubjectOf,
  failureKindOf,
  planApproval,
  recordOf,
  runTurn,
  type SessionNotificationHandler,
  type TurnClock,
  type TurnControl,
} from "./turn.js";

export type { SessionNotificationHandler } from "./turn.js";

/** A worker session the host started for one task: its id and the manager of the host it lives on. */
export interface WorkerSessionHandle {
  sessionId: string;
  manager: SessionManager;
}

/** How a worker's state looks to whoever keeps the rows and the live counters. */
export interface WorkerUpdate {
  runId: string;
  round: number;
  agentId: number;
  topic: string;
  discovery: boolean;
  workerSessionId: string;
  state: "working" | WorkerStatus;
  toolCalls: number;
  searches: number;
  reads: number;
  saved: number;
  startedAt: string;
  endedAt: string | null;
}

/** What the runner needs from the server: a session on the thread's host, its notifications, and a log. */
export interface WorkerRunnerHost {
  /**
   * Starts a worker session on the thread's host and records it archived; rejects when Muse cannot. `giveUp` is
   * aborted when the runner stopped waiting for the start (the run was stopped, or the startup allowance passed),
   * so the host side knows the session it is still opening has no one behind it.
   */
  startWorkerSession(
    task: WorkerTask,
    modelId: string | null,
    giveUp?: AbortSignal,
    override?: { providerId?: ProviderId; accountId?: string | null; gpuIds?: readonly number[] },
  ): Promise<WorkerSessionHandle>;
  /** Delivers that session's host notifications until the returned function is called. */
  subscribe(sessionId: string, handler: SessionNotificationHandler): () => void;
  onWorkerUpdate?(update: WorkerUpdate): void;
  log?(message: string): void;
}

/** The clock the runner measures wall time with; tests inject a fake one. */
export type WorkerClock = TurnClock;

/** How long a worker gets between `turn/interrupt` and `turn/cancel`. */
export const WORKER_CANCEL_GRACE_MS = TURN_CANCEL_GRACE_MS;

/** What a denied worker approval tells the model. */
export const WORKER_DENY_FEEDBACK = "Research workers may only use web search and fetch tools.";

/** Why a research session declines a user-input prompt. */
export const RESEARCH_INPUT_DECLINED = "Research sessions run unattended; no one can answer.";

export interface MuseSessionWorkerRunnerOptions {
  host: WorkerRunnerHost;
  models: ResearchModelIds;
  /** The thread's model, for when the config names none for workers. */
  fallbackModelId: string | null;
  clock?: WorkerClock;
  cancelGraceMs?: number;
  /** How long a session start may take, in milliseconds or as a function read at each start; two minutes unless given. */
  startupMs?: number | (() => number);
  /** Optional placement coordinator wiring for GPU residency/VRAM/Tailnet peer overflow. */
  placement?: {
    coordinator: PlacementCoordinator;
    runId?: string;
    providerId: ProviderId;
    preferredAccountId: string | null;
    resolveCandidates: (modelId: string | null) => OrchestratorAgentSelection[];
    leaseTimeoutMs?: number;
  } | null;
}

/**
 * Muse's own workspace tools whose names say "search". Its text search over files is named plain `search` (arguments
 * pattern, paths and output_mode), and what it prints is workspace text, which can hold any URL. These are no web
 * tools: they open no page, return no search results and are not approved for a worker.
 */
const EXACT_SEARCH_TOOLS = new Set([
  "web_search",
  "websearch",
  "search_web",
  "internet_search",
  "bing_search",
  "exa_search",
  "tavily_search",
  "brave_search",
  "duckduckgo_search",
  "google_search",
  "perplexity_search",
  "serp_search",
]);

const EXACT_FETCH_TOOLS = new Set([
  "web_fetch",
  "webfetch",
  "fetch_url",
  "read_url",
  "open_url",
  "get_url",
  "web_get",
  "webget",
  "web_read",
  "web_open",
  "browse",
  "browser_fetch",
  "browse_url",
]);

function normalizeToolName(tool: string): string {
  return tool
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[\s-]+/g, "_")
    .toLowerCase();
}

/** Explicit read-only web tool classification: non-allowlisted tools classify as `other`. */
export function classifyTool(tool: string): ObservedToolCall["kind"] {
  const norm = normalizeToolName(tool);
  if (EXACT_SEARCH_TOOLS.has(norm)) {
    return "search";
  }
  if (EXACT_FETCH_TOOLS.has(norm)) {
    return "fetch";
  }
  return "other";
}

/** Whether a tool name is an allowlisted read-only web tool, the only kind a worker is allowed to be approved for. */
export function isWebTool(tool: string | null | undefined): boolean {
  return typeof tool === "string" && classifyTool(tool) !== "other";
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

function isRestrictedHost(rawHost: string): boolean {
  const clean = rawHost.replace(/^\[|\]$/g, "").trim().toLowerCase().replace(/\.$/, "");
  if (!clean) return true;
  if (
    clean === "localhost" ||
    clean.endsWith(".localhost") ||
    clean.endsWith(".local") ||
    clean.endsWith(".internal") ||
    clean.endsWith(".arpa") ||
    clean.endsWith(".ts.net")
  ) {
    return true;
  }
  const ip = clean.split("%")[0] ?? "";
  if (isIP(ip) === 4) {
    const [a = 0, b = 0, c = 0] = ip.split(".").map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 198 && b === 51 && c === 100) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    if (a >= 224) return true;
    return false;
  }
  const groups = parseIpv6Hextets(ip);
  if (groups) {
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
    // Reject all IPv4-compatible IPv6 (::/96, including :: and ::1) and check IPv4-mapped IPv6 (::ffff:0:0/96)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
      return isRestrictedHost(`${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`);
    }
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
      return isRestrictedHost(`${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`);
    }
    if ((g0 & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
    if ((g0 & 0xffc0) === 0xfe80) return true; // Link-local fe80::/10
    if ((g0 & 0xff00) === 0xff00) return true; // Multicast ff00::/8
    if (g0 === 0x0064 && g1 === 0xff9b && (g2 === 0 || g2 === 1)) return true; // NAT64 64:ff9b::/96 & 64:ff9b:1::/48
    return false;
  }
  return false;
}

function subjectAllowedForWorker(subject?: Record<string, unknown> | null): boolean {
  if (!subject) return true;
  const rawMethod = subject["method"] ?? subject["httpMethod"];
  if (typeof rawMethod === "string" && rawMethod.trim()) {
    const method = rawMethod.trim().toUpperCase();
    if (method !== "GET" && method !== "HEAD") return false;
  }
  const rawUrl = subject["url"] ?? subject["uri"] ?? subject["target"] ?? subject["endpoint"];
  if (typeof rawUrl === "string" && rawUrl.trim()) {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      return false;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    if (isRestrictedHost(parsed.hostname)) return false;
  }
  const rawHost = subject["host"] ?? subject["hostname"];
  if (typeof rawHost === "string" && rawHost.trim()) {
    const trimmed = rawHost.trim();
    const hostOnly = trimmed.startsWith("[")
      ? trimmed.slice(1, trimmed.indexOf("]") > 0 ? trimmed.indexOf("]") : undefined)
      : isIP(trimmed.split("%")[0] ?? "") === 6
        ? trimmed
        : trimmed.replace(/:\d+$/, "");
    if (isRestrictedHost(hostOnly)) return false;
  }
  return true;
}

/**
 * Whether a worker may have an approval: read-only public-host network access with no tool named or an allowlisted
 * web tool, or a tool request naming an allowlisted web tool. Everything else (shell, files, mutating HTTP,
 * private/loopback/metadata targets, non-allowlisted tools) is denied.
 */
export function workerApprovalAllowed(kind: string, toolName: string | null, subject?: Record<string, unknown> | null): boolean {
  if (kind === "network") {
    return (toolName === null || isWebTool(toolName)) && subjectAllowedForWorker(subject);
  }
  return kind === "tool" && isWebTool(toolName) && subjectAllowedForWorker(subject);
}

/** Parentheses are allowed inside a URL (Wikipedia titles); the trailing punctuation of prose is not. */
const URL_PATTERN = /https?:\/\/[^\s"'<>[\]]+/g;

function unbalancedTrailing(url: string): string {
  let text = url;
  for (;;) {
    const trimmed = text.replace(/[.,;:!?]+$/, "");
    let opens = 0;
    let closes = 0;
    for (const char of trimmed) {
      if (char === "(") {
        opens += 1;
      } else if (char === ")") {
        closes += 1;
      }
    }
    // A closing parenthesis with no opening one belongs to the prose around the URL, not to the URL.
    const next = closes > opens && trimmed.endsWith(")") ? trimmed.slice(0, -1) : trimmed;
    if (next === text) {
      return next;
    }
    text = next;
  }
}

/** The URLs in a text, in order, once each; balanced parentheses stay, an unbalanced trailing one goes. */
export function extractUrls(text: string): string[] {
  const seen = new Set<string>();
  for (const match of text.match(URL_PATTERN) ?? []) {
    const url = unbalancedTrailing(match);
    if (url.length > 0) {
      seen.add(url);
    }
  }
  return [...seen];
}

function parseJson(text: string | null | undefined): unknown {
  if (!text) {
    return null;
  }
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    /* fall through to the object inside */
  }
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  return null;
}

/** The search query named in a tool call's arguments, under whichever key the tool uses. */
export function queryOf(args: string | null | undefined): string | null {
  const parsed = recordOf(parseJson(args));
  if (!parsed) {
    return null;
  }
  for (const key of ["query", "q", "search", "term", "keywords", "input"]) {
    const value = parsed[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

/** The keys a web tool is given the page to open under. A URL anywhere else in the arguments (a prompt, a command, a body) names no source. */
const URL_ARGUMENT_KEYS = ["url", "urls", "href", "uri", "link"];

/** The keys a batch fetch lists its requests under. Any other object is options for the tool, not a page to open. */
const URL_BATCH_KEYS = ["requests", "pages", "items", "fetches", "calls", "targets", "inputs", "documents", "sources"];

/** How deep into the arguments a URL key is looked for: a batch fetch nests its requests one or two levels down. */
const URL_ARGUMENT_DEPTH = 3;

/**
 * The URLs a fetch was asked for: the values of the `url`, `urls`, `href`, `uri` and `link` keys of its JSON
 * arguments, taken exactly as the tool got them, so a URL with parentheses or trailing punctuation stays whole. A
 * batch fetch's requests count too, when they sit in an array or under one of the batch keys; a URL in an options
 * object, in any other field, or in arguments that are not JSON at all, is not one the call opened. Arguments that
 * are almost JSON are read for the same keys only, never for a URL anywhere in the text.
 */
export function argUrlsOf(args: string | null | undefined): string[] {
  if (!args) {
    return [];
  }
  const urls: string[] = [];
  const add = (value: unknown): void => {
    for (const entry of Array.isArray(value) ? value : [value]) {
      const url = typeof entry === "string" ? entry.trim() : "";
      if (/^https?:\/\//i.test(url) && !urls.includes(url)) {
        urls.push(url);
      }
    }
  };
  const walk = (value: unknown, depth: number): void => {
    if (depth > URL_ARGUMENT_DEPTH || value === null || typeof value !== "object") {
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        walk(entry, depth + 1);
      }
      return;
    }
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (URL_ARGUMENT_KEYS.includes(key)) {
        add(entry);
      } else if (URL_BATCH_KEYS.includes(key)) {
        walk(entry, depth + 1);
      }
    }
  };
  const parsed = parseJson(args);
  if (parsed !== null && typeof parsed === "object") {
    walk(parsed, 0);
    return urls;
  }
  for (const match of args.matchAll(/["']?(?:url|href|uri|link)["']?\s*[:=]\s*["'](https?:\/\/[^"'\s]+)["']/gi)) {
    add(match[1]);
  }
  return urls;
}

/** The terminal status Muse reported for a tool call, and what it says about how the call went. */
export function outcomeOfItem(item: Record<string, unknown>): ToolCallOutcome {
  const status = typeof item["status"] === "string" ? item["status"] : "";
  const named = (value: unknown): boolean => typeof value === "string" && value.trim().length > 0;
  switch (status) {
    case "completed":
      // A call that completed while carrying a failure class or reason is a failure: the reason is the truth.
      return named(item["failureKind"]) || named(item["failureReason"]) ? "failed" : "ok";
    case "cancelled":
      return "cancelled";
    case "failed":
    case "rejected":
    case "timedOut":
      return "failed";
    default:
      // `inProgress`, nothing, or a status this build does not know: not a success it can vouch for.
      return "unreported";
  }
}

/** The size of a call's output when the item says: its visible text, else its stored output's byte length; null when it does not. */
export function outputSizeOf(item: Record<string, unknown>): number | null {
  const visible = typeof item["visibleOutput"] === "string" ? item["visibleOutput"] : null;
  if (visible !== null && visible.length > 0) {
    return visible.length;
  }
  const ref = recordOf(item["outputRef"]);
  const stored = ref && typeof ref["byteLen"] === "number" && Number.isFinite(ref["byteLen"]) && ref["byteLen"] >= 0 ? ref["byteLen"] : null;
  if (stored !== null) {
    return stored;
  }
  return visible !== null ? 0 : null;
}

/** Results (url and title) named in a tool's output: JSON objects with both, Markdown links, or bare URLs. */
export function resultsOf(output: string): { url: string; title: string | null }[] {
  const results = new Map<string, string | null>();
  const parsed = parseJson(output);
  const walk = (value: unknown, depth: number): void => {
    if (depth > 6 || value === null || typeof value !== "object") {
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        walk(entry, depth + 1);
      }
      return;
    }
    const record = value as Record<string, unknown>;
    const url = typeof record["url"] === "string" ? record["url"] : typeof record["link"] === "string" ? record["link"] : null;
    if (url && /^https?:\/\//.test(url)) {
      const title = typeof record["title"] === "string" ? record["title"] : typeof record["name"] === "string" ? record["name"] : null;
      if (!results.has(url) || (title && !results.get(url))) {
        results.set(url, title);
      }
    }
    for (const entry of Object.values(record)) {
      walk(entry, depth + 1);
    }
  };
  walk(parsed, 0);
  // A Markdown link's URL may hold one level of balanced parentheses, as Wikipedia titles do.
  for (const match of output.matchAll(/\[([^\]\n]{1,300})\]\((https?:\/\/(?:[^()\s]|\([^()\s]*\))+)\)/g)) {
    const url = match[2] as string;
    if (!results.has(url) || !results.get(url)) {
      results.set(url, (match[1] as string).trim());
    }
  }
  for (const url of extractUrls(output)) {
    if (!results.has(url)) {
      results.set(url, null);
    }
  }
  return [...results.entries()].map(([url, title]) => ({ url, title }));
}

export interface ParsedFindings {
  findings: string;
  saved: SavedSource[];
}

function savedOf(value: unknown): SavedSource[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const saved: SavedSource[] = [];
  for (const entry of value) {
    const record = recordOf(entry);
    const url = record ? (typeof record["url"] === "string" ? record["url"] : typeof record["link"] === "string" ? record["link"] : null) : typeof entry === "string" ? entry : null;
    if (!url || !/^https?:\/\//.test(url)) {
      continue;
    }
    saved.push({
      url: url.trim(),
      title: record && typeof record["title"] === "string" ? record["title"] : null,
      reason: record && typeof record["reason"] === "string" ? record["reason"] : record && typeof record["why"] === "string" ? record["why"] : "",
      excerpt: record && typeof record["excerpt"] === "string" ? record["excerpt"] : record && typeof record["quote"] === "string" ? record["quote"] : null,
    });
  }
  return saved;
}

/**
 * The worker's final message: its findings plus a fenced `findings` block (or `<findings>` tags) with the sources
 * it kept, as JSON. Read leniently, because the block is prompt-enforced only. Without a block the whole message
 * is the findings and nothing was saved; the engine then falls back to what the worker fetched.
 */
export function parseFindings(text: string): ParsedFindings {
  // The worker prompt asks for a closing fenced JSON block with `findings` and `saved`; the engine's parser reads
  // that form (the last fenced block, whatever its tag). Prose around the block still counts as findings when the
  // block carries none of its own.
  const contract = parseEngineFindings(text);
  if (contract.ok) {
    const outside = stripLastFencedBlock(text);
    return { findings: contract.value.findings || outside, saved: contract.value.saved };
  }
  const match = /```findings[^\n]*\n([\s\S]*?)```/i.exec(text) ?? /<findings>([\s\S]*?)<\/findings>/i.exec(text);
  if (!match) {
    return { findings: text.trim(), saved: [] };
  }
  const block = recordOf(parseJson(match[1]));
  const outside = (text.slice(0, match.index) + text.slice(match.index + match[0].length)).trim();
  const inside = block && typeof block["findings"] === "string" ? block["findings"].trim() : "";
  return {
    findings: inside || outside,
    saved: savedOf(block?.["saved"] ?? block?.["sources"] ?? block?.["saved_sources"]),
  };
}

interface SeenCall {
  itemId: string;
  tool: string;
  kind: ObservedToolCall["kind"];
  query: string | null;
  /** The URLs a fetch was asked for; empty for every other kind. */
  argUrls: string[];
  /** Whether a call of the `other` kind was given a URL under one of the structured keys: a web tool this build does not know. */
  hasUrlArgument: boolean;
  at: string;
  /** The last terminal-looking sighting from `item/started` or `item/updated`: provisional until `item/completed` says it. */
  provisional: Record<string, unknown> | null;
  reported: boolean;
}

/**
 * Runs one delegated task as a Muse worker session: one `turn/start` with the task's instructions (see
 * `runTurn` for the turn itself), then the session's `item/*` events read for the tool calls Muse made (the ground
 * truth for provenance), its approvals decided by a fixed policy, its user-input prompts declined, and the final
 * agent message parsed for findings. Budgets are enforced here, not by Muse: passing the tool-call cap or the
 * wall time interrupts the turn, and `turn/cancel` follows when it is still running after the grace period. The
 * search, read and save caps are soft: the prompt states them, the counters report them, and nothing stops a
 * worker that has read one page too many.
 */
export class MuseSessionWorkerRunner implements WorkerRunner {
  /** Tool names already warned about as possible web tools this build does not classify, so each is logged once. */
  private readonly warnedTools = new Set<string>();

  constructor(private readonly options: MuseSessionWorkerRunnerOptions) {}

  private startupMs(): number {
    const configured = this.options.startupMs;
    const value = typeof configured === "function" ? configured() : configured;
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : DEFAULT_RESEARCH_STARTUP_MS;
  }

  async run(task: WorkerTask, budgets: WorkerBudgets, signal: AbortSignal, sink: WorkerSink): Promise<WorkerResult> {
    const baseModelId = this.options.models.worker ?? this.options.fallbackModelId;
    const placement = this.options.placement;
    if (!placement || placement.providerId !== "api") {
      return this.runAttempt(task, budgets, signal, sink, baseModelId, undefined);
    }

    const excludeHostIds: string[] = [];
    const excludeAccountIds: (string | null)[] = [];
    const maxAttempts = 2;
    let lastResult: WorkerResult | null = null;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (signal.aborted) {
        return {
          status: "cancelled",
          findings: "",
          saved: [],
          observed: [],
          usage: null,
          error: "cancelled: The run was stopped before the worker started.",
        };
      }
      const candidates = placement.resolveCandidates(baseModelId);
      const effectiveCandidates: OrchestratorAgentSelection[] =
        candidates.length > 0
          ? candidates
          : [{ providerId: placement.providerId, accountId: placement.preferredAccountId, modelId: baseModelId ?? "" }];
      let grant: PlacementLeaseGrant;
      try {
        grant = await placement.coordinator.acquireLease({
          runId: placement.runId ?? task.runId,
          dispatchId: `research:worker:${task.round}:${task.agentId}:${attempt}`,
          epoch: 0,
          hint: {
            canonicalModelId: baseModelId,
            requiresVisionInputs: false,
            requiresTools: true,
            estimatedVramMiB: null,
            preferredAccountId: placement.preferredAccountId,
            allowCrossHostOverflow: true,
          },
          candidates: effectiveCandidates,
          timeoutMs: placement.leaseTimeoutMs ?? Math.min(budgets.wallTimeMs, 30_000),
          excludeHostIds,
          excludeAccountIds,
          signal,
        });
      } catch (leaseErr) {
        if (lastResult) return lastResult;
        const msg = leaseErr instanceof Error ? leaseErr.message : String(leaseErr);
        return {
          status: signal.aborted ? "cancelled" : "failed",
          findings: "",
          saved: [],
          observed: [],
          usage: null,
          error: `${signal.aborted ? "cancelled" : "unavailable"}: ${msg}`,
        };
      }

      if (
        attempt > 0 &&
        excludeHostIds.includes(grant.hostId) &&
        excludeAccountIds.includes(grant.selected.accountId)
      ) {
        await grant.release("cancelled").catch(() => undefined);
        break;
      }

      let outcome: PlacementLeaseOutcome = "ok";
      try {
        const result = await this.runAttempt(task, budgets, signal, sink, grant.selected.modelId || baseModelId, {
          providerId: grant.selected.providerId,
          accountId: grant.selected.accountId,
          gpuIds: grant.gpuIds,
        });
        lastResult = result;
        if (result.status === "cancelled" || signal.aborted) {
          outcome = "cancelled";
          return result;
        }
        if (result.status === "completed") {
          outcome = "ok";
          return result;
        }
        const errMsg = result.error ?? "";
        const isBusy = /\b409\b|runtime_busy|insufficient_physical_vram|all gpus are busy|actively serving/i.test(errMsg);
        const isHostDown =
          !isBusy &&
          /econnrefused|econnreset|etimedout|fetch failed|unavailable|\b50[234]\b/i.test(errMsg);
        outcome = isBusy ? "busy" : isHostDown ? "host-down" : "ok";
        const canFailover = (outcome === "busy" || outcome === "host-down") && attempt + 1 < maxAttempts;
        if (!canFailover) {
          return result;
        }
        if (!excludeHostIds.includes(grant.hostId)) excludeHostIds.push(grant.hostId);
        if (!excludeAccountIds.includes(grant.selected.accountId)) excludeAccountIds.push(grant.selected.accountId);
      } catch (err) {
        outcome = signal.aborted ? "cancelled" : "host-down";
        throw err;
      } finally {
        await grant.release(outcome).catch(() => undefined);
      }
    }
    return (
      lastResult ?? {
        status: "failed",
        findings: "",
        saved: [],
        observed: [],
        usage: null,
        error: "unavailable: Worker placement failed.",
      }
    );
  }

  private async runAttempt(
    task: WorkerTask,
    budgets: WorkerBudgets,
    signal: AbortSignal,
    sink: WorkerSink,
    modelId: string | null,
    override: { providerId?: ProviderId; accountId?: string | null; gpuIds?: readonly number[] } | undefined,
  ): Promise<WorkerResult> {
    const observed: ObservedToolCall[] = [];
    const failed = (kind: ResearchFailureKind, message: string, status: WorkerStatus = "failed"): WorkerResult => ({
      status,
      findings: "",
      saved: [],
      observed,
      usage: null,
      error: `${kind}: ${message}`,
    });
    if (signal.aborted) {
      return failed("cancelled", "The run was stopped before the worker started.", "cancelled");
    }
    const log = (message: string): void => this.options.host.log?.(`research: worker A${task.agentId} ${message}`);
    const clock = this.options.clock;
    const allowance = this.startupMs();
    // The start is raced against the run's stop and the startup allowance: a Muse that never opens the session
    // must not hold this worker (or a worker slot, or Stop) for as long as it stays silent.
    const opened = await raceStartup(
      (giveUp) => this.options.host.startWorkerSession(task, modelId, giveUp, override),
      {
        signal,
        ...(clock ? { clock } : {}),
        timeoutMs: allowance,
        onLate: (late) => log(`session ${late.sessionId} opened after the worker gave up on it; it stays idle.`),
      },
    );
    if (opened.kind === "aborted") {
      log("was stopped while its session was starting.");
      return failed("cancelled", "The run was stopped while the worker session was starting.", "cancelled");
    }
    if (opened.kind === "timed_out") {
      log(`session did not open within ${describeMs(allowance)}; giving up on it.`);
      return failed("unavailable", `could not start a worker session: the provider host did not open it within ${describeMs(allowance)}.`);
    }
    if (opened.kind === "failed") {
      const message = opened.error instanceof Error ? opened.error.message : String(opened.error);
      log(`could not start: ${message}`);
      const kind = failureKindOf(message);
      return failed(kind === "other" ? "unavailable" : kind, `could not start a worker session: ${message}`);
    }
    const handle: WorkerSessionHandle = opened.value;
    const { sessionId, manager } = handle;
    const now = (): number => clock?.now() ?? Date.now();
    const startedAt = new Date(now()).toISOString();
    const counts = { toolCalls: 0, searches: 0, reads: 0 };
    const seen = new Map<string, SeenCall>();
    const softCapsPassed = new Set<string>();

    const report = (state: WorkerUpdate["state"], savedCount: number, endedAt: string | null): void => {
      this.options.host.onWorkerUpdate?.({
        runId: task.runId,
        round: task.round,
        agentId: task.agentId,
        topic: task.topic,
        discovery: task.discovery,
        workerSessionId: sessionId,
        state,
        toolCalls: counts.toolCalls,
        searches: counts.searches,
        reads: counts.reads,
        saved: savedCount,
        startedAt,
        endedAt,
      });
    };

    const noteCall = (item: Record<string, unknown>, at: string, control: TurnControl): SeenCall | undefined => {
      const itemId = typeof item["itemId"] === "string" ? item["itemId"] : null;
      if (!itemId) {
        return undefined;
      }
      const known = seen.get(itemId);
      if (known) {
        return known;
      }
      const tool = typeof item["tool"] === "string" ? item["tool"] : "unknown";
      const kind = classifyTool(tool);
      const args = typeof item["args"] === "string" ? item["args"] : null;
      // Only a fetch is credited with the URLs it was asked for; no other kind of call shows where a source came from.
      const urlArguments = kind === "search" ? [] : argUrlsOf(args);
      const call: SeenCall = {
        itemId,
        tool,
        kind,
        query: queryOf(args),
        argUrls: kind === "fetch" ? urlArguments : [],
        hasUrlArgument: kind === "other" && urlArguments.length > 0,
        at,
        provisional: null,
        reported: false,
      };
      seen.set(itemId, call);
      counts.toolCalls += 1;
      if (kind === "search") {
        counts.searches += 1;
      } else if (kind === "fetch") {
        counts.reads += 1;
      }
      sink.onProgress({ ...counts });
      report("working", 0, null);
      // The search and read caps are stated in the prompt and reported here; only the tool-call cap interrupts.
      if (counts.searches > budgets.maxSearches && !softCapsPassed.has("searches")) {
        softCapsPassed.add("searches");
        log(`passed its search allowance (${counts.searches} of ${budgets.maxSearches}); counting on.`);
      }
      if (counts.reads > budgets.maxReads && !softCapsPassed.has("reads")) {
        softCapsPassed.add("reads");
        log(`passed its read allowance (${counts.reads} of ${budgets.maxReads}); counting on.`);
      }
      if (counts.toolCalls > budgets.maxToolCalls) {
        log(`passed its budget (${counts.toolCalls} tool calls of ${budgets.maxToolCalls}, ${counts.searches} searches, ${counts.reads} reads); interrupting.`);
        // A budget breach still counts as a completed worker: whatever it wrote so far is its answer.
        control.stop("completed", "budget exhausted");
      }
      return call;
    };

    /**
     * Records one call from the item that ended it: how it ended, what its output was worth and the URLs it
     * credits. `item` is `item/completed`'s object (authoritative), the last terminal-looking update when the turn
     * ended before `item/completed` came (provisional), or null when the call never said it was done. Only a search
     * that ended ok lists results, only a fetch is credited with the URLs it was asked for, and a failed call
     * credits what it named and nothing it returned.
     */
    const observeCall = async (call: SeenCall, item: Record<string, unknown> | null, readStored: boolean, provisional: boolean): Promise<void> => {
      const outputSize = item ? outputSizeOf(item) : null;
      let outcome: ToolCallOutcome = item ? outcomeOfItem(item) : "unreported";
      if (provisional && outcome === "ok" && outputSize === null) {
        // A completed status on a start or an update, with no output behind it, is not proof that anything was read.
        outcome = "unreported";
      }
      const visible = item && typeof item["visibleOutput"] === "string" ? item["visibleOutput"] : null;
      const truncated = item?.["truncated"] === true;
      const ref = item ? recordOf(item["outputRef"]) : null;
      const refId = ref && typeof ref["id"] === "string" ? ref["id"] : ref && typeof ref["uri"] === "string" ? ref["uri"] : null;
      let results: { url: string; title: string | null }[] = [];
      if (call.kind === "search" && outcome === "ok") {
        if (visible && !truncated) {
          results = resultsOf(visible);
        } else if (refId && readStored) {
          try {
            const range = await manager.readItemOutput(sessionId, call.itemId, refId, { offsetBytes: 0, lengthBytes: 256 * 1024 });
            results = resultsOf(range.content);
          } catch (error) {
            log(`could not read a search output: ${error instanceof Error ? error.message : String(error)}`);
            results = visible ? resultsOf(visible) : [];
          }
        } else if (visible) {
          results = resultsOf(visible);
        }
      }
      if (call.kind !== "other") {
        const status = item && typeof item["status"] === "string" ? item["status"] : "none";
        const failureKind = item && typeof item["failureKind"] === "string" && item["failureKind"] ? `, ${item["failureKind"]}` : "";
        log(`${call.tool} ${outcome} (${status}${failureKind}), output ${outputSize ?? "unknown"}.`);
      } else if (outcome === "ok" && call.hasUrlArgument && !this.warnedTools.has(call.tool)) {
        this.warnedTools.add(call.tool);
        log(`unclassified web tool "${call.tool}" finished ok with a URL argument; it counts as no web tool, so what it opened cites nothing. Add it to classifyTool if it is one.`);
      }
      const observedCall: ObservedToolCall = {
        tool: call.tool,
        kind: call.kind,
        query: call.query,
        urls: call.kind === "search" ? results.map((r) => r.url) : call.argUrls,
        results,
        at: call.at,
        outcome,
        outputSize,
      };
      observed.push(observedCall);
      sink.onToolCall(observedCall);
    };

    /** `item/completed` is the authority on how a call ended; the work of reading its output is queued behind the turn. */
    const completeCall = (call: SeenCall, item: Record<string, unknown>, control: TurnControl): void => {
      if (call.reported) {
        return;
      }
      call.reported = true;
      control.defer(() => observeCall(call, item, true, false));
    };

    const decide = (params: Record<string, unknown>, control: TurnControl): void => {
      const { approvalId, kind, toolName } = approvalSubjectOf(params);
      if (!approvalId) {
        return;
      }
      const allow = workerApprovalAllowed(kind, toolName, recordOf(params["subject"]));
      const plan = planApproval(params, allow, WORKER_DENY_FEEDBACK);
      const subject = `${kind}${toolName ? ` ${toolName}` : ""}`;
      if (!plan) {
        // Muse rejects a choiceId it did not offer, and an approval nobody answers holds the turn forever.
        log(`approval ${approvalId} (${subject}) offers no ${allow ? "approve" : "deny"} choice; interrupting.`);
        control.stop("completed", "an approval offered no usable choice");
        return;
      }
      log(`approval ${approvalId} (${subject}) ${plan.decision} (${plan.choiceId}).`);
      control.defer(() =>
        manager.decideApproval({ sessionId, approvalId: plan.approvalId, requirementId: plan.requirementId, choiceId: plan.choiceId, feedback: plan.feedback }).then(
          () => undefined,
          (error: unknown) => {
            log(`approval decision failed: ${error instanceof Error ? error.message : String(error)}`);
          },
        ),
      );
    };

    const declineInput = (params: Record<string, unknown>, control: TurnControl): void => {
      const userInputId = typeof params["userInputId"] === "string" ? params["userInputId"] : null;
      if (!userInputId) {
        return;
      }
      // Nobody is watching a worker: the prompt is declined so the tool call resolves, and the turn is ended.
      log(`asked for user input (${userInputId}); declining and interrupting.`);
      control.defer(() =>
        manager.cancelUserInput(sessionId, userInputId, RESEARCH_INPUT_DECLINED).then(
          () => undefined,
          (error: unknown) => {
            log(`declining user input failed: ${error instanceof Error ? error.message : String(error)}`);
          },
        ),
      );
      control.stop("completed", "the worker asked for user input");
    };

    const onNotification = (method: string, params: Record<string, unknown>, control: TurnControl): void => {
      switch (method) {
        case "item/started":
        case "item/updated":
        case "item/completed": {
          const item = recordOf(params["item"]);
          if (item && item["kind"] === "toolCall") {
            const call = noteCall(item, new Date(now()).toISOString(), control);
            if (call && method === "item/completed") {
              completeCall(call, item, control);
            } else if (call && typeof item["status"] === "string" && item["status"] !== "inProgress") {
              // A terminal status seen on a start or an update is a sighting, not the verdict: the object that
              // `item/completed` carries may hold the output (and a different status) this one does not yet.
              call.provisional = item;
            }
          }
          return;
        }
        case "approval/requested":
          decide(params, control);
          return;
        case "userInput/requested":
          declineInput(params, control);
          return;
        default:
          return;
      }
    };

    report("working", 0, null);
    const turn = await runTurn(
      { sessionId, manager },
      task.instructions,
      {
        timeoutMs: budgets.wallTimeMs,
        signal,
        subscribe: (id, handler) => this.options.host.subscribe(id, handler),
        onNotification,
        ...(clock ? { clock } : {}),
        ...(this.options.cancelGraceMs !== undefined ? { cancelGraceMs: this.options.cancelGraceMs } : {}),
        label: `worker A${task.agentId}`,
        kind: "worker",
        log: (message) => this.options.host.log?.(message),
      },
    );
    // A turn can end before Muse said `item/completed` for every call (a stop, a budget interrupt, a host that went
    // quiet). Those calls are finalized now from their last terminal sighting, or as unreported when they never
    // reached one, so the record holds every call the worker made and says which ones it cannot vouch for.
    for (const call of seen.values()) {
      if (call.reported) {
        continue;
      }
      call.reported = true;
      await observeCall(call, call.provisional, turn.status === "completed" && !signal.aborted, true).catch((error: unknown) => {
        log(`could not record ${call.tool}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    const endedAt = new Date(now()).toISOString();
    if (turn.startFailed) {
      // A turn that never started because the run was stopped is a cancelled worker, not a failed one.
      if (turn.status === "cancelled") {
        report("cancelled", 0, endedAt);
        return { ...failed("cancelled", "the worker turn did not start", "cancelled"), error: turn.error };
      }
      report("failed", 0, endedAt);
      return { ...failed("unavailable", "the worker turn did not start"), error: turn.error };
    }
    const parsed = parseFindings(turn.text);
    report(turn.status, parsed.saved.length, endedAt);
    return { status: turn.status, findings: parsed.findings, saved: parsed.saved, observed, usage: turn.usage, error: turn.error };
  }
}
