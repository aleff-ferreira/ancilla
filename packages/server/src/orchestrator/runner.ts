import {
  ORCHESTRATOR_WAVE_JSON_SCHEMA,
  buildOrchestratorWaveJsonSchema,
  classifyProviderIsolationProfile,
  probeBwrapAvailability,
  type CompiledExecutorSpec,
  type CompiledOrchestratorSpec,
  type ExecutorMode,
  type ExecutorRunRequest,
  type ExecutorRunResult,
  type OrchestratorCertaintyMetrics,
  type OrchestratorControlRequest,
  type OrchestratorControlResponse,
  type OrchestratorWorkspaceAccess,
  type ProviderAccountRecord,
  type ProviderId,
  type ProviderIsolationTier,
  type ReasoningEffort,
  type SessionExecutionPolicy,
  type TaintTag,
  type TokenUsage,
} from "@ancilla/daemon";
import { isLocalOrPrivateNetworkUrl } from "../companion/fleet.js";
import { clampRoundMaxTokens, computeTokenCertainty, evaluateCertaintyGate } from "../providers/localHarness.js";
import { describeMs, raceStartup } from "../research/startup.js";
import { approvalSubjectOf, planApproval, recordOf, runTurn, type SessionNotificationHandler, type TurnClock, type TurnSession } from "../research/turn.js";
import { workerApprovalAllowed } from "../research/sessionWorkerRunner.js";
import { CONTEXT_OVERFLOW_RE, isNonRetryable409Body, type BrainTokenLogprob } from "../voice/brain.js";

const DEFAULT_STARTUP_MS = 90_000;
const VISUAL_ENDPOINT_TIMEOUT_MS = 600_000;
const DEFAULT_TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [200, 600, 1_400];
const DEFAULT_FAILOVER_BUSY_RETRY_DELAYS_MS: readonly number[] = [150, 400];
const DEFAULT_REMOTE_HEADER_TIMEOUT_MS = 45_000;
const DEFAULT_STREAM_STALL_TIMEOUT_MS = 15_000;
const MAX_RETRY_AFTER_MS = 5_000;
const MAX_TOKENS_REFUSED = /max_completion_tokens|['"`]?max_tokens['"`]?\s+is\s+not\s+supported/i;

function isOpenAiReasoningOrGptModel(baseUrl: string, modelId: string, isLocal: boolean): boolean {
  if (isLocal) return false;
  let hostname = "";
  try {
    hostname = new URL(baseUrl).hostname;
  } catch {
    return false;
  }
  const isOpenAiHost = /(?:^|\.)api\.openai\.com$/i.test(hostname);
  if (!isOpenAiHost) return false;
  const bareModel = modelId.replace(/^[^/]+\//, "");
  return /^(?:gpt-[56]|o[134]|codex)/i.test(bareModel);
}

function mergeDirectTokenUsage(a: TokenUsage | null, b: TokenUsage | null): TokenUsage | null {
  if (!a) return b;
  if (!b) return a;
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  if (!trimmed) return null;
  const sec = Number(trimmed);
  if (Number.isFinite(sec) && sec >= 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.round(sec * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, dateMs - Date.now()));
  }
  return null;
}

function isRetryableBusyResponse(status: number, body: string): boolean {
  if (CONTEXT_OVERFLOW_RE.test(body)) return false;
  if (status === 409 && isNonRetryable409Body(body)) return false;
  return status === 503 || status === 409;
}

class DirectCompletionHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly isContextOverflow = false,
  ) {
    super(message);
    this.name = "DirectCompletionHttpError";
  }
}

class DirectCompletionTransportError extends Error {
  constructor(
    message: string,
    readonly isHostDown = true,
  ) {
    super(message);
    this.name = "DirectCompletionTransportError";
  }
}

function classifyRunnerFailureKind(
  errMsg: string,
  httpStatus?: number,
  isContextOverflow = false,
  endpointIsLocalOrTailnet = false,
): "busy" | "host-down" | "timeout" | "error" {
  if (isContextOverflow || CONTEXT_OVERFLOW_RE.test(errMsg)) {
    return "error";
  }
  if (
    httpStatus === 409 ||
    /\b409\b|runtime_busy|all gpus are busy|gpus remained busy|cannot evict active model|actively serving|currently loading|stopped before request lease/i.test(
      errMsg,
    )
  ) {
    return "busy";
  }
  if (
    httpStatus === 502 ||
    httpStatus === 503 ||
    httpStatus === 504 ||
    /\b50[234]\b|econnrefused|econnreset|etimedout|enotfound|ehostunreach|epipe|fetch failed|socket hang up|other side closed|could not be reached|timed out starting session|stream stalled|headers timeout|aborted due to timeout/i.test(
      errMsg,
    )
  ) {
    return "host-down";
  }
  if (/timed out|timeout/i.test(errMsg)) {
    return endpointIsLocalOrTailnet ? "host-down" : "timeout";
  }
  return "error";
}

const REASONING_TAG_PAIRS: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [/<think>/gi, /<\/think>/i],
  [/<thought>/gi, /<\/thought>/i],
  [/<\|thought\|>/gi, /<\|\/thought\|>/i],
  [/<\|channel>thought/gi, /<channel\|>/i],
];

function stripReasoningBlocks(text: string): string {
  return text
    .replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "")
    .replace(/<thought>[\s\S]*?(?:<\/thought>|$)/gi, "")
    .replace(/<\|thought\|>[\s\S]*?(?:<\|\/thought\|>|$)/gi, "")
    .replace(/<\|channel>thought[\s\S]*?(?:<channel\|>|$)/gi, "")
    .trim();
}

function findUnclosedReasoningPair(text: string): readonly [RegExp, RegExp] | null {
  for (const pair of REASONING_TAG_PAIRS) {
    const [openReGlobal, closeRe] = pair;
    openReGlobal.lastIndex = 0;
    let lastOpenEnd = -1;
    let m: RegExpExecArray | null;
    while ((m = openReGlobal.exec(text)) !== null) {
      lastOpenEnd = m.index + m[0].length;
    }
    if (lastOpenEnd >= 0 && !closeRe.test(text.slice(lastOpenEnd))) {
      return pair;
    }
  }
  return null;
}

function hasUnclosedReasoningBlock(text: string): boolean {
  return findUnclosedReasoningPair(text) !== null;
}

function stripContinuationClosingReasoningPrefix(
  continuation: string,
  priorContent: string,
  priorReasoning = "",
): string {
  const unclosedPair = findUnclosedReasoningPair(priorContent);
  const pairsToCheck = unclosedPair
    ? [unclosedPair]
    : priorReasoning.trim().length > 0
      ? (() => {
          const fromReasoning = findUnclosedReasoningPair(priorReasoning);
          return fromReasoning ? [fromReasoning] : REASONING_TAG_PAIRS;
        })()
      : [];
  if (pairsToCheck.length === 0) return continuation;

  let earliestCut: number | null = null;
  for (const [openReGlobal, closeRe] of pairsToCheck) {
    const closeMatch = closeRe.exec(continuation);
    if (!closeMatch) continue;
    const openReSingle = new RegExp(openReGlobal.source, "i");
    const openMatch = openReSingle.exec(continuation);
    if (openMatch && openMatch.index < closeMatch.index) continue;
    const cut = closeMatch.index + closeMatch[0].length;
    if (earliestCut === null || cut < earliestCut) {
      earliestCut = cut;
    }
  }
  if (earliestCut === null) return continuation;
  return continuation.slice(earliestCut).trimStart();
}

function isQwenModelId(modelId: string): boolean {
  return /\bqwen/i.test(modelId);
}

function normalizeWireReasoningEffort(
  modelId: string,
  effort: ReasoningEffort | null | undefined,
  localEndpoint: boolean,
): string | null {
  if (!effort) return null;
  if (localEndpoint && isQwenModelId(modelId)) {
    switch (effort) {
      case "none":
        return "off";
      case "minimal":
      case "medium":
        return "low";
      case "max":
      case "ultra":
        return "xhigh";
      default:
        return effort;
    }
  }
  return effort;
}

function escapeControlCharsInsideJsonStrings(raw: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }
    if (escaped) {
      escaped = false;
      out += ch;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = false;
      out += ch;
      continue;
    }
    if (ch === "\n") {
      out += "\\n";
    } else if (ch === "\r") {
      out += "\\r";
    } else if (ch === "\t") {
      out += "\\t";
    } else if (ch.charCodeAt(0) < 0x20) {
      out += `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function tryParseJsonObjectCandidate(candidate: string): string | null {
  const attempts = [candidate, escapeControlCharsInsideJsonStrings(candidate)];
  for (const base of attempts) {
    try {
      const parsed = JSON.parse(base);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return JSON.stringify(parsed);
      }
    } catch {
      // Try closing up to 3 unclosed delimiters if truncated at end
      let inStr = false;
      let esc = false;
      const stack: string[] = [];
      for (let i = 0; i < base.length; i += 1) {
        const c = base[i]!;
        if (inStr) {
          if (esc) esc = false;
          else if (c === "\\") esc = true;
          else if (c === '"') inStr = false;
          continue;
        }
        if (c === '"') inStr = true;
        else if (c === "{") stack.push("}");
        else if (c === "[") stack.push("]");
        else if ((c === "}" || c === "]") && stack[stack.length - 1] === c) stack.pop();
      }
      if (!inStr && stack.length > 0 && stack.length <= 3) {
        const repaired = base.replace(/,\s*$/, "") + stack.reverse().join("");
        try {
          const parsed = JSON.parse(repaired);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return JSON.stringify(parsed);
          }
        } catch {
          // ignore
        }
      }
    }
  }
  return null;
}

function isControlJsonObject(jsonStr: string): boolean {
  try {
    const parsed = JSON.parse(jsonStr) as Record<string, unknown>;
    return (
      typeof parsed["action"] === "string" ||
      typeof parsed["decision"] === "string" ||
      Array.isArray(parsed["dispatches"]) ||
      Array.isArray(parsed["assignments"]) ||
      typeof parsed["synthesisNote"] === "string" ||
      typeof parsed["synthesisGuidance"] === "string"
    );
  } catch {
    return false;
  }
}

function extractBalancedJsonObjectSpans(text: string): { validBalanced: string[]; unclosedStarts: number[] } {
  const validBalanced: string[] = [];
  const unclosedStarts: number[] = [];
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf("{", i);
    if (start < 0) break;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let matchedEnd = -1;
    for (let j = start; j < text.length; j += 1) {
      const ch = text[j]!;
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') {
        inStr = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          matchedEnd = j;
          break;
        }
      }
    }
    if (matchedEnd > start) {
      const parsed = tryParseJsonObjectCandidate(text.slice(start, matchedEnd + 1));
      if (parsed) {
        validBalanced.push(parsed);
        i = matchedEnd + 1;
      } else {
        i = start + 1;
      }
    } else {
      unclosedStarts.push(start);
      i = start + 1;
    }
  }
  return { validBalanced, unclosedStarts };
}

function pickJsonCandidatesFromText(text: string): { control: string | null; fallback: string | null } {
  const direct = tryParseJsonObjectCandidate(text);
  if (direct && isControlJsonObject(direct)) {
    return { control: direct, fallback: direct };
  }

  const { validBalanced, unclosedStarts } = extractBalancedJsonObjectSpans(text);
  let control: string | null = null;
  for (let i = validBalanced.length - 1; i >= 0; i -= 1) {
    if (isControlJsonObject(validBalanced[i]!)) {
      control = validBalanced[i]!;
      break;
    }
  }

  let fallbackOpenTail: string | null = null;
  for (let i = unclosedStarts.length - 1; i >= 0; i -= 1) {
    const tail = tryParseJsonObjectCandidate(text.slice(unclosedStarts[i]!));
    if (!tail) continue;
    if (!control && isControlJsonObject(tail)) {
      control = tail;
    }
    if (!fallbackOpenTail) fallbackOpenTail = tail;
  }

  const balancedFallback = validBalanced.length > 0 ? validBalanced[validBalanced.length - 1]! : null;
  return {
    control,
    fallback: direct ?? balancedFallback ?? fallbackOpenTail,
  };
}

export function extractValidControlJsonObject(raw: string): string | null {
  const stripped = stripReasoningBlocks(raw);
  if (!stripped) return null;
  const direct = tryParseJsonObjectCandidate(stripped);
  if (direct && isControlJsonObject(direct)) return direct;

  const fenceMatches = [...stripped.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/gi)];
  let fallbackFenced: string | null = null;
  for (let i = fenceMatches.length - 1; i >= 0; i -= 1) {
    const block = fenceMatches[i]?.[1]?.trim();
    if (!block) continue;
    const candidate = pickJsonCandidatesFromText(block);
    if (candidate.control) return candidate.control;
    if (!fallbackFenced && candidate.fallback) fallbackFenced = candidate.fallback;
  }

  const strippedCandidates = pickJsonCandidatesFromText(stripped);
  if (strippedCandidates.control) return strippedCandidates.control;
  return fallbackFenced ?? strippedCandidates.fallback ?? direct;
}

const READ_ONLY_TOOL_NAMES = new Set([
  "list_folder",
  "read_file",
  "read_image",
  "search_files",
  "grep_content",
  "read",
  "glob",
  "grep",
  "search",
  "ls",
  "list",
  "view_file",
  "find_files",
  "web_search",
  "web_fetch",
]);

const WRITE_TOOL_NAMES = new Set([
  "write_file",
  "edit_file",
  "patch",
  "apply_patch",
  "create_file",
  "delete_file",
  "move_file",
  "write",
  "edit",
]);

const PS_CRADLE_PARTS: readonly (readonly string[])[] = [
  ["-", "Encoded", "Command"],
  ["\\bInvoke-", "Expression"],
  ["\\bDownload", "String"],
  ["\\bNet\\.", "WebClient"],
  ["\\bExecution", "Policy\\s+Bypass"],
  ["\\birm\\b[^|\\n]*\\|\\s*", "iex"],
];

const PS_CRADLE_RE = new RegExp(`(?:${PS_CRADLE_PARTS.map((p) => p.join("")).join("|")})\\b`, "i");

const BLOCKED_ORCHESTRATOR_SHELL_PATTERNS: readonly RegExp[] = [
  /\b(?:mkfs\.|dd\s+if=|shutdown\b|reboot\b|poweroff\b|:\(\)\{\s*:\|:&\s*\};:)/i,
  /\brm\s+-[a-z]*r[a-z]*f?\s+(?:\/(?:\s|$)|~|\.(?:\s|$|\/)|\*)/i,
  /\bRemove-Item\b[^\n]*-Recurse\b[^\n]*(?:C:\\|\\|\/)/i,
  /\bgit\s+(?:push|reset\s+--hard|clean\s+-[a-z]*f|remote\s+(?:add|set-url))\b/i,
  /\.git[/\\]hooks\b/i,
  /(?:curl|wget|iwr|Invoke-WebRequest)\b[^|\n]*\|\s*(?:sh|bash|zsh|pwsh|powershell|python|node)\b/i,
  /\b(?:curl|wget)\b[^&\n]*(?:\s-d\b|--data\b|--upload-file\b|\s-T\b|\s-F\b)/i,
  /(?:^|[;&|]\s*)(?:env|printenv)\s*(?:\||>)/i,
  /~?[/\\]\.(?:ssh|aws|gnupg)\b|ancilla-server[/\\]auth\.token|ANCILLA_ASSISTANT_MCP_TOKEN/i,
  /\b(?:npm|pnpm|yarn)\s+(?:install|i|add)\b|\bpip(?:3)?\s+install\b/i,
  PS_CRADLE_RE,
];

function isBlockedOrchestratorShell(command: string): boolean {
  return BLOCKED_ORCHESTRATOR_SHELL_PATTERNS.some((pattern) => pattern.test(command));
}

function normalizeToolName(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[\s-]+/g, "_")
    .toLowerCase();
}

const WEB_TOOL_NAMES = new Set([
  "web_search",
  "websearch",
  "search_web",
  "internet_search",
  "web_fetch",
  "webfetch",
  "fetch_url",
  "read_url",
  "open_url",
  "get_url",
  "web_get",
]);

export function decideExecutorApproval(params: {
  notification: Record<string, unknown>;
  mode: ExecutorMode;
  workspaceAccess: OrchestratorWorkspaceAccess;
  disableWeb?: boolean;
}): { allow: boolean; feedback: string } {
  const { notification, mode, workspaceAccess } = params;
  if (mode === "pure-inference") {
    return {
      allow: false,
      feedback: "Pure-inference delegation: answer directly from the provided prompt without calling tools.",
    };
  }

  const info = approvalSubjectOf(notification);
  const subject = recordOf(notification["subject"]);
  const normTool = normalizeToolName(info.toolName);
  const access = typeof subject?.["access"] === "string" ? subject["access"].toLowerCase() : null;
  const effectiveDisableWeb = params.disableWeb ?? mode === "workspace-write";
  const isWebAction =
    WEB_TOOL_NAMES.has(normTool) || workerApprovalAllowed(info.kind, info.toolName, subject);

  if (effectiveDisableWeb && isWebAction) {
    return {
      allow: false,
      feedback:
        "Blocked by Multi-CaMeL reader/writer split: web search/fetch tools are disabled inside workspace-write and blinded verification sessions.",
    };
  }

  const rawCommand =
    (typeof subject?.["command"] === "string" ? subject["command"] : null) ??
    (typeof notification["rawArgs"] === "string" ? notification["rawArgs"] : "");
  const isShellAction = info.kind === "command" || info.kind === "shell" || normTool === "shell" || normTool === "bash";
  if (workspaceAccess !== "full" && rawCommand && isBlockedOrchestratorShell(rawCommand)) {
    return {
      allow: false,
      feedback: "Blocked potentially destructive, secret-exfiltrating, or network-installer shell command under workspace-write policy.",
    };
  }

  const isReadOnlyFileOrSearch =
    (READ_ONLY_TOOL_NAMES.has(normTool) && !isWebAction) ||
    (info.kind === "file" && access === "read");
  const isReadOnlyAction = isReadOnlyFileOrSearch || (!effectiveDisableWeb && isWebAction);

  if (notification["forcePrompt"] === true && (!isReadOnlyFileOrSearch || isShellAction || isWebAction)) {
    return {
      allow: false,
      feedback:
        "Blocked by CaMeL taint guard (forcePrompt): a tainted or flagged session cannot auto-approve mutating file, shell, or web actions.",
    };
  }

  if (mode === "read-only" || workspaceAccess === "read-only") {
    if (isReadOnlyAction) {
      return { allow: true, feedback: "" };
    }
    return {
      allow: false,
      feedback: "Read-only executor delegation: inspect and analyze only; do not edit files or execute mutating shell commands.",
    };
  }

  // workspace-write or full mode
  if (isReadOnlyAction) {
    return { allow: true, feedback: "" };
  }

  if (workspaceAccess === "full") {
    return { allow: true, feedback: "" };
  }

  // Allow workspace-scoped file edits/writes and standard development shell commands.
  if (
    info.kind === "file" ||
    info.kind === "fileWrite" ||
    info.kind === "command" ||
    info.kind === "shell" ||
    info.kind === "tool" ||
    WRITE_TOOL_NAMES.has(normTool)
  ) {
    return { allow: true, feedback: "" };
  }

  return {
    allow: false,
    feedback: "Blocked non-workspace action under workspace-write policy.",
  };
}

export interface DirectOpenAiAccountConfig {
  baseUrl: string;
  apiKey: string | null;
  local: boolean;
}

export interface OrchestratorRunnerHost {
  startSession(spec: {
    providerId: ProviderId;
    accountId: string | null;
    modelId: string;
    title: string;
    control: boolean;
    mode?: ExecutorMode;
    worktreePath?: string | null;
    gpuIds?: readonly number[];
    sessionPolicy?: SessionExecutionPolicy;
    giveUp?: AbortSignal;
  }): Promise<TurnSession>;
  cleanupSession?(sessionId: string, control: boolean): void;
  cleanupSessionAsync?(sessionId: string, control: boolean): Promise<void>;
  getSessionCertainty?(sessionId: string): OrchestratorCertaintyMetrics | null;
  subscribe(sessionId: string, handler: SessionNotificationHandler): () => void;
  getDirectOpenAiEndpoint(providerId: ProviderId, accountId: string | null): DirectOpenAiAccountConfig | null;
  resolveAccount?(accountId: string | null): ProviderAccountRecord | null;
  readWorkspaceImageBase64?(relativePath: string): Promise<string | null>;
  localServerBaseUrl?(): string | null;
  localServerAuthToken?(): string | null;
  recordDirectUsage?(entry: {
    providerId: ProviderId;
    accountId: string | null;
    modelId: string;
    usage: TokenUsage;
    durationMs: number;
    kind: "plan" | "synthesize" | "judge-claims" | "executor";
  }): void;
  fetchImpl?: typeof fetch;
  clock?: TurnClock;
  startupMs?: number;
  transientRetryDelaysMs?: readonly number[];
  headerTimeoutMs?: number;
  streamStallMs?: number;
  controlStallMs?: number;
  log?(message: string): void;
}

function parseDirectUsage(payload: Record<string, unknown>): TokenUsage | null {
  const u = recordOf(payload["usage"]);
  if (!u) return null;
  const inputTokens = typeof u["prompt_tokens"] === "number" ? u["prompt_tokens"] : 0;
  const outputTokens = typeof u["completion_tokens"] === "number" ? u["completion_tokens"] : 0;
  if (inputTokens === 0 && outputTokens === 0) return null;
  const details = recordOf(u["prompt_tokens_details"]);
  const cachedInputTokens = typeof details?.["cached_tokens"] === "number" ? details["cached_tokens"] : 0;
  const totalTokens = typeof u["total_tokens"] === "number" ? u["total_tokens"] : inputTokens + outputTokens;
  return { inputTokens, outputTokens, cachedInputTokens, totalTokens };
}

function extractEditedPathFromToolItem(item: Record<string, unknown>): string | null {
  const tool = normalizeToolName(typeof item["tool"] === "string" ? item["tool"] : "");
  if (!WRITE_TOOL_NAMES.has(tool)) return null;
  const rawArgs = item["args"];
  let parsed: Record<string, unknown> | null = null;
  if (typeof rawArgs === "string") {
    try {
      parsed = recordOf(JSON.parse(rawArgs));
    } catch {
      parsed = null;
    }
  } else {
    parsed = recordOf(rawArgs);
  }
  const candidate = parsed?.["path"] ?? parsed?.["file_path"] ?? parsed?.["filePath"] ?? parsed?.["target"];
  return typeof candidate === "string" && candidate.trim() ? candidate.trim() : null;
}

function extractReadPathsFromToolItem(item: Record<string, unknown>): string[] {
  const tool = normalizeToolName(typeof item["tool"] === "string" ? item["tool"] : "");
  if (!READ_ONLY_TOOL_NAMES.has(tool)) return [];
  const rawArgs = item["args"];
  let parsed: Record<string, unknown> | null = null;
  if (typeof rawArgs === "string") {
    try {
      parsed = recordOf(JSON.parse(rawArgs));
    } catch {
      parsed = null;
    }
  } else {
    parsed = recordOf(rawArgs);
  }
  const out: string[] = [];
  const candidate = parsed?.["path"] ?? parsed?.["file_path"] ?? parsed?.["filePath"] ?? parsed?.["target"] ?? parsed?.["file"];
  if (typeof candidate === "string" && candidate.trim()) {
    out.push(candidate.trim());
  }
  if (Array.isArray(parsed?.["paths"])) {
    for (const p of parsed["paths"]) {
      if (typeof p === "string" && p.trim()) out.push(p.trim());
    }
  }
  return out;
}

function extractEditedPathsFromItem(item: Record<string, unknown>): string[] {
  const paths: string[] = [];
  if (item["kind"] === "fileChange") {
    const direct = item["path"] ?? item["filePath"] ?? item["file_path"];
    if (typeof direct === "string" && direct.trim()) paths.push(direct.trim());
    if (Array.isArray(item["changes"])) {
      for (const ch of item["changes"]) {
        const rec = recordOf(ch);
        const p = rec?.["path"] ?? rec?.["filePath"] ?? rec?.["file_path"];
        if (typeof p === "string" && p.trim()) paths.push(p.trim());
      }
    }
    return paths;
  }
  const single = extractEditedPathFromToolItem(item);
  if (single) paths.push(single);
  return paths;
}

const MARKDOWN_IMAGE_URL_RE = /!\[[^\]]*\]\(([^)\s]+)\)/;
const RAW_MESH_MEDIA_IN_TEXT_RE = /(?:^|[\s(`"'[])(\/api\/mesh\/media\/[A-Za-z0-9._-]+\.(?:png|jpe?g|webp))(?=$|[\s)`"'\],;])/i;
const WORKSPACE_IMAGE_PATH_RE = /\b([A-Za-z0-9_./-]+\.(?:png|jpe?g|webp|bmp))\b/i;
const SAFE_MESH_MEDIA_PATH_RE = /^\/api\/mesh\/media\/[A-Za-z0-9._-]+\.(?:png|jpe?g|webp)$/i;
const SAFE_DIRECT_MEDIA_PATH_RE = /^\/(?:api\/mesh\/media|v\d+\/media|media)\/[A-Za-z0-9._-]+\.(?:png|jpe?g|webp)$/i;
const SAFE_WORKSPACE_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|bmp)$/i;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|webp|bmp);base64,/i;
const ALLOWED_RASTER_CONTENT_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/bmp",
  "application/octet-stream",
]);
const CONTROL_OR_SPACE_RE = /[\s\u0000-\u001f\u007f]/;
const URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const MAX_INPUT_IMAGE_BYTES = 20 * 1024 * 1024;

export interface TrustedMediaFetchTarget {
  url: string;
  authToken: string | null;
}

function parseHttpOrigin(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Validates an upstream image URL candidate against strict SSRF & path-traversal rules and
 * scopes Bearer credentials strictly to the matching trusted origin (own Ancilla server or
 * configured direct visual endpoint). Never permits arbitrary private, metadata, or external hosts.
 */
export function resolveTrustedMediaFetchTargets(
  rawSrc: string,
  opts: {
    localServerBaseUrl?: string | null;
    localServerAuthToken?: string | null;
    direct: DirectOpenAiAccountConfig;
  },
): TrustedMediaFetchTarget[] {
  const src = rawSrc.trim();
  if (
    !src ||
    CONTROL_OR_SPACE_RE.test(src) ||
    src.includes("\\") ||
    src.includes("..") ||
    src.includes("?") ||
    src.includes("#") ||
    src.includes("@")
  ) {
    return [];
  }

  const localOrigin = parseHttpOrigin(opts.localServerBaseUrl);
  const directOrigin = parseHttpOrigin(opts.direct.baseUrl);

  // Relative paths are restricted strictly to `/api/mesh/media/<safe-file>.<ext>`.
  if (src.startsWith("/")) {
    if (src.startsWith("//")) return [];
    if (!SAFE_MESH_MEDIA_PATH_RE.test(src)) return [];
    const targets: TrustedMediaFetchTarget[] = [];
    if (localOrigin) {
      const token = opts.localServerAuthToken ?? (directOrigin === localOrigin ? opts.direct.apiKey : null);
      targets.push({ url: `${localOrigin}${src}`, authToken: token ?? null });
    }
    if (directOrigin && directOrigin !== localOrigin) {
      targets.push({ url: `${directOrigin}${src}`, authToken: opts.direct.apiKey ?? null });
    }
    return targets;
  }

  // Absolute HTTP(S) URLs are allowed ONLY for own `/api/mesh/media/*` or configured `direct.baseUrl` media paths.
  if (/^https?:\/\//i.test(src)) {
    let parsed: URL;
    try {
      parsed = new URL(src);
    } catch {
      return [];
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return [];
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return [];
    if (parsed.pathname.includes("..")) return [];

    if (localOrigin && parsed.origin === localOrigin) {
      if (!SAFE_MESH_MEDIA_PATH_RE.test(parsed.pathname)) return [];
      const token = opts.localServerAuthToken ?? (directOrigin === localOrigin ? opts.direct.apiKey : null);
      return [{ url: `${localOrigin}${parsed.pathname}`, authToken: token ?? null }];
    }

    if (directOrigin && parsed.origin === directOrigin) {
      if (!SAFE_DIRECT_MEDIA_PATH_RE.test(parsed.pathname)) return [];
      return [{ url: `${directOrigin}${parsed.pathname}`, authToken: opts.direct.apiKey ?? null }];
    }

    return [];
  }

  return [];
}

function findReasoningRanges(joined: string, fullContent: string, reasoningContent: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const tagPairs: ReadonlyArray<{ open: RegExp; close: RegExp; block: RegExp }> = [
    { open: /<think>/i, close: /<\/think>/i, block: /<think>[\s\S]*?(?:<\/think>|$)/gi },
    { open: /<thought>/i, close: /<\/thought>/i, block: /<thought>[\s\S]*?(?:<\/thought>|$)/gi },
    { open: /<\|thought\|>/i, close: /<\|\/thought\|>/i, block: /<\|thought\|>[\s\S]*?(?:<\|\/thought\|>|$)/gi },
    { open: /<\|channel>thought/i, close: /<channel\|>/i, block: /<\|channel>thought[\s\S]*?(?:<channel\|>|$)/gi },
  ];

  for (const pair of tagPairs) {
    let scanFrom = 0;
    const openMatch = pair.open.exec(joined);
    const closeMatch = pair.close.exec(joined);
    // Handle prompt-prefilled reasoning templates (e.g. Qwen3/Qwen4/DeepSeek where `<think>` is in the prompt
    // and generated tokens start with reasoning and emit only the closing `</think>` tag).
    if (closeMatch && (!openMatch || closeMatch.index < openMatch.index)) {
      const closeEnd = closeMatch.index + closeMatch[0].length;
      ranges.push([0, closeEnd]);
      scanFrom = closeEnd;
    }
    pair.block.lastIndex = scanFrom;
    let m: RegExpExecArray | null;
    while ((m = pair.block.exec(joined)) !== null) {
      ranges.push([m.index, m.index + m[0].length]);
    }
  }

  // Fallback for servers (e.g. llama-server `--reasoning on`) that split reasoning into `message.reasoning_content`
  // while emitting both reasoning and answer tokens without literal `<think>` delimiter tokens in `logprobs.content`.
  if (ranges.length === 0 && reasoningContent.trim().length > 0) {
    const trimmedAnswer = fullContent.trim();
    const trimmedReasoning = reasoningContent.trim();
    if (trimmedAnswer.length > 0 && joined.length > trimmedAnswer.length) {
      const tailIdx = joined.lastIndexOf(trimmedAnswer);
      if (tailIdx > 0) {
        ranges.push([0, tailIdx]);
      } else if (joined.startsWith(trimmedReasoning) && trimmedReasoning.length < joined.length) {
        ranges.push([0, trimmedReasoning.length]);
      }
    }
  }

  if (ranges.length <= 1) return ranges;
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [ranges[0]!];
  for (let i = 1; i < ranges.length; i += 1) {
    const prev = merged[merged.length - 1]!;
    const cur = ranges[i]!;
    if (cur[0] <= prev[1]) {
      prev[1] = Math.max(prev[1], cur[1]);
    } else {
      merged.push([cur[0], cur[1]]);
    }
  }
  return merged;
}

function extractAnswerLogprobs(
  tokens: readonly BrainTokenLogprob[],
  fullContent: string,
  reasoningContent = "",
): readonly BrainTokenLogprob[] {
  const joined = tokens.map((t) => t.token).join("");
  const thinkRanges = findReasoningRanges(joined, fullContent, reasoningContent);
  if (thinkRanges.length === 0) return tokens;

  const answerTokens: BrainTokenLogprob[] = [];
  let offset = 0;
  let rangeIdx = 0;
  for (const tok of tokens) {
    const start = offset;
    const end = start + tok.token.length;
    offset = end;
    while (rangeIdx < thinkRanges.length && thinkRanges[rangeIdx]![1] <= start) {
      rangeIdx += 1;
    }
    const cur = thinkRanges[rangeIdx];
    const insideThink =
      cur !== undefined &&
      (start === end ? start >= cur[0] && start < cur[1] : start < cur[1] && end > cur[0]);
    if (!insideThink) {
      answerTokens.push(tok);
    }
  }
  return answerTokens.length > 0 ? answerTokens : tokens;
}

export function parseDirectCertainty(
  choice: Record<string, unknown> | null,
  fullContent: string,
  reasoningContent = "",
): OrchestratorCertaintyMetrics | null {
  const lp = recordOf(choice?.["logprobs"]);
  const rawContent = lp?.["content"];
  if (!Array.isArray(rawContent) || rawContent.length === 0) return null;

  const tokens: BrainTokenLogprob[] = [];
  for (const raw of rawContent) {
    const entry = recordOf(raw);
    if (!entry || typeof entry["token"] !== "string" || typeof entry["logprob"] !== "number" || !Number.isFinite(entry["logprob"])) {
      continue;
    }
    let topLogprobs: Array<{ token: string; logprob: number; id?: number }> | undefined;
    if (Array.isArray(entry["top_logprobs"])) {
      topLogprobs = (entry["top_logprobs"] as unknown[])
        .map((t) => recordOf(t))
        .filter(
          (t): t is Record<string, unknown> =>
            Boolean(t && typeof t["token"] === "string" && typeof t["logprob"] === "number" && Number.isFinite(t["logprob"])),
        )
        .map((t) => ({
          token: t["token"] as string,
          logprob: t["logprob"] as number,
          ...(typeof t["id"] === "number" ? { id: t["id"] as number } : {}),
        }));
    } else {
      const topMap = recordOf(entry["top_logprobs"]);
      if (topMap) {
        topLogprobs = Object.entries(topMap)
          .filter(([, val]) => typeof val === "number" && Number.isFinite(val))
          .map(([token, val]) => ({ token, logprob: val as number }));
      }
    }
    tokens.push({
      token: entry["token"] as string,
      logprob: entry["logprob"] as number,
      ...(typeof entry["id"] === "number" ? { id: entry["id"] as number } : {}),
      ...(topLogprobs && topLogprobs.length > 0 ? { topLogprobs } : {}),
    });
  }
  if (tokens.length === 0) return null;

  const scoredTokens = extractAnswerLogprobs(tokens, fullContent, reasoningContent);
  const metrics = computeTokenCertainty(scoredTokens);
  if (!metrics) return null;
  const gate = evaluateCertaintyGate(metrics);
  return {
    tokenCount: metrics.tokenCount,
    meanLogprob: metrics.meanLogprob,
    perplexity: metrics.perplexity,
    meanEntropyNats: metrics.meanEntropyNats,
    meanMargin: metrics.meanMargin,
    lowConfidenceTokens: metrics.lowConfidenceTokens,
    lowConfidenceRatio: gate.lowConfidenceRatio,
    shouldVerify: gate.shouldVerify,
    reasons: gate.reasons,
  };
}

function parseUpscaleFactor(instructions: string): 1 | 2 | 4 {
  if (/\b4\s*x\b|4-?fold|quadruple/i.test(instructions)) return 4;
  if (/\b1\s*x\b|enhance\s+only|denoise\s+only/i.test(instructions)) return 1;
  return 2;
}

function describeToolActivity(item: Record<string, unknown>): { tool: string; subject: string; activity: string } {
  const tool = typeof item["tool"] === "string" && item["tool"].trim() ? item["tool"].trim() : "tool";
  let subject = "";
  const rawArgs = item["args"];
  let parsed: Record<string, unknown> | null = null;
  if (typeof rawArgs === "string") {
    try {
      parsed = recordOf(JSON.parse(rawArgs));
    } catch {
      parsed = null;
    }
  } else {
    parsed = recordOf(rawArgs);
  }
  if (parsed) {
    const val =
      parsed["path"] ??
      parsed["directory"] ??
      parsed["folder"] ??
      (Array.isArray(parsed["paths"]) && typeof parsed["paths"][0] === "string"
        ? `${parsed["paths"][0]}${parsed["paths"].length > 1 ? ` (+${parsed["paths"].length - 1})` : ""}`
        : undefined) ??
      parsed["pattern"] ??
      parsed["query"] ??
      parsed["command"] ??
      parsed["url"];
    if (typeof val === "string") subject = val.trim().slice(0, 60);
  }
  return {
    tool,
    subject,
    activity: subject ? `${tool}: ${subject}` : `Running ${tool}`,
  };
}

function planReasoningEffortFor(spec: CompiledOrchestratorSpec): ReasoningEffort | null | undefined {
  const supported = spec.profile.supportedReasoningEfforts;
  if (supported.includes("minimal")) return "minimal";
  if (supported.includes("low")) return "low";
  if (supported.includes("medium") && !isQwenModelId(spec.modelId)) return "medium";
  if (spec.providerId !== "api") {
    if (spec.reasoningEffort === "none" || spec.reasoningEffort === "minimal") {
      return spec.reasoningEffort;
    }
    return "low";
  }
  return spec.reasoningEffort;
}

/**
 * Executes Orchestrator control calls (`plan` & `synthesize`) and Executor dispatches across
 * every configured Ancilla provider and visual media endpoint.
 */
export class MultiProviderOrchestratorRunner {
  private readonly warmSessions = new Map<
    string,
    { session: TurnSession; completedTurnIds: Set<string>; control: boolean }
  >();
  private readonly maxTokensUnsupportedModels = new Set<string>();

  constructor(private readonly host: OrchestratorRunnerHost) {}

  private async cleanupSessionNow(sessionId: string, control: boolean): Promise<void> {
    if (this.host.cleanupSessionAsync) {
      await this.host.cleanupSessionAsync(sessionId, control).catch(() => undefined);
    } else {
      this.host.cleanupSession?.(sessionId, control);
    }
  }

  async releaseWarmSession(warmLeaseKey: string): Promise<void> {
    const entry = this.warmSessions.get(warmLeaseKey);
    if (!entry) return;
    this.warmSessions.delete(warmLeaseKey);
    await this.cleanupSessionNow(entry.session.sessionId, entry.control);
  }

  async releaseAllWarmSessions(): Promise<void> {
    const keys = [...this.warmSessions.keys()];
    for (const key of keys) {
      await this.releaseWarmSession(key);
    }
  }

  private doFetch(): typeof fetch {
    return this.host.fetchImpl ?? fetch;
  }

  private async directChatCompletion(params: {
    endpoint: DirectOpenAiAccountConfig;
    modelId: string;
    prompt: string;
    maxTokens: number;
    jsonSchema?: Record<string, unknown> | null;
    suppressThinking?: boolean;
    reasoningEffort?: ReasoningEffort | null;
    requestLogprobs?: boolean;
    gpuIds?: readonly number[];
    failoverAvailable?: boolean;
    onUsage?: (usage: TokenUsage) => void;
    timeoutMs: number;
    signal: AbortSignal;
  }): Promise<{ text: string; usage: TokenUsage | null; certainty: OrchestratorCertaintyMetrics | null }> {
    const v1Base = /\/v\d+[a-z0-9-]*$/i.test(params.endpoint.baseUrl.replace(/\/+$/, ""))
      ? params.endpoint.baseUrl.replace(/\/+$/, "")
      : `${params.endpoint.baseUrl.replace(/\/+$/, "")}/v1`;
    const url = `${v1Base}/chat/completions`;
    const isLocalMesh = params.endpoint.local && /\/api\/mesh\//i.test(v1Base);
    const isLocalOrTailnetEndpoint = params.endpoint.local || isLocalOrPrivateNetworkUrl(params.endpoint.baseUrl);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(params.endpoint.apiKey ? { authorization: `Bearer ${params.endpoint.apiKey}` } : {}),
      ...(isLocalMesh && params.gpuIds && params.gpuIds.length > 0
        ? { "x-ancilla-gpu-ids": params.gpuIds.join(",") }
        : {}),
    };

    const mergeUsage = mergeDirectTokenUsage;

    const deadlineMs = Date.now() + params.timeoutMs;
    const configuredHeaderCap =
      this.host.headerTimeoutMs ??
      (!params.endpoint.local ? DEFAULT_REMOTE_HEADER_TIMEOUT_MS : Number.POSITIVE_INFINITY);
    const configuredStallMs = Math.max(100, this.host.streamStallMs ?? DEFAULT_STREAM_STALL_TIMEOUT_MS);

    const readBodyWithStallTimeout = async (resp: Response, fallbackText?: string | null): Promise<string> => {
      if (fallbackText !== null && fallbackText !== undefined) return fallbackText;
      if (!resp.body) {
        return await resp.text();
      }
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      const chunks: string[] = [];
      try {
        while (true) {
          if (params.signal.aborted) {
            throw new Error("Aborted");
          }
          const remaining = Math.max(1, deadlineMs - Date.now());
          const chunkBudget = Math.min(configuredStallMs, remaining);
          let stallTimer: ReturnType<typeof setTimeout> | null = null;
          let timedOut = false;
          const readPromise = reader.read();
          const result = await new Promise<Awaited<typeof readPromise>>((resolve, reject) => {
            const onAbort = () => {
              if (stallTimer) clearTimeout(stallTimer);
              reject(new Error("Aborted"));
            };
            params.signal.addEventListener("abort", onAbort, { once: true });
            stallTimer = setTimeout(() => {
              timedOut = true;
              reject(
                new DirectCompletionTransportError(
                  `Direct endpoint stream stalled (ETIMEDOUT) after ${chunkBudget}ms waiting for response data.`,
                  isLocalOrTailnetEndpoint,
                ),
              );
            }, chunkBudget);
            stallTimer.unref?.();
            readPromise.then(
              (r) => {
                if (stallTimer) clearTimeout(stallTimer);
                params.signal.removeEventListener("abort", onAbort);
                resolve(r);
              },
              (err) => {
                if (stallTimer) clearTimeout(stallTimer);
                params.signal.removeEventListener("abort", onAbort);
                reject(err);
              },
            );
          }).catch((err) => {
            if (timedOut) {
              void reader.cancel("stream-stall").catch(() => undefined);
            }
            throw err;
          });
          if (result.done) break;
          if (result.value && result.value.byteLength > 0) {
            chunks.push(decoder.decode(result.value, { stream: true }));
          }
        }
        chunks.push(decoder.decode());
        return chunks.join("");
      } catch (err) {
        if (err instanceof DirectCompletionTransportError || params.signal.aborted) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        throw new DirectCompletionTransportError(
          `Direct endpoint stream reset (ECONNRESET): ${msg}`,
          isLocalOrTailnetEndpoint,
        );
      }
    };

    type PostOpts = {
      maxTokens: number;
      useMaxCompletionTokens: boolean;
      useSchema: boolean;
      useTemplateKwargs: boolean;
      useReasoningBudget: boolean;
      useLogprobs: boolean;
      useReasoningEffort: boolean;
      useCachePrompt: boolean;
      useContinueFinal: boolean;
      suppressThinkingOverride?: boolean;
      reasoningEffortOverride?: ReasoningEffort | null;
      messagesOverride?: Array<Record<string, unknown>>;
      timeoutMs: number;
    };

    const modelKey = `${params.endpoint.baseUrl}::${params.modelId}`;
    const wantMaxCompletionTokens =
      isOpenAiReasoningOrGptModel(params.endpoint.baseUrl, params.modelId, params.endpoint.local === true) ||
      this.maxTokensUnsupportedModels.has(modelKey);

    const postCompletion = async (opts: PostOpts): Promise<Response> => {
      const effectiveSuppress = opts.suppressThinkingOverride ?? Boolean(params.suppressThinking);
      const rawEffort =
        opts.reasoningEffortOverride !== undefined
          ? opts.reasoningEffortOverride
          : effectiveSuppress
            ? "none"
            : params.reasoningEffort;
      const wireEffort = normalizeWireReasoningEffort(params.modelId, rawEffort, params.endpoint.local);

      const body: Record<string, unknown> = {
        model: params.modelId,
        messages: opts.messagesOverride ?? [{ role: "user", content: params.prompt }],
        [opts.useMaxCompletionTokens ? "max_completion_tokens" : "max_tokens"]: opts.maxTokens,
        ...(opts.useSchema && params.jsonSchema
          ? {
              response_format: {
                type: "json_schema",
                json_schema: { name: "orchestrator_wave", strict: true, schema: params.jsonSchema },
              },
            }
          : {}),
        ...(opts.useTemplateKwargs && params.endpoint.local && effectiveSuppress
          ? { chat_template_kwargs: { enable_thinking: false } }
          : {}),
        ...(opts.useReasoningBudget && params.endpoint.local && effectiveSuppress
          ? { reasoning_budget_tokens: 0 }
          : {}),
        ...(opts.useReasoningEffort && wireEffort
          ? { reasoning_effort: wireEffort }
          : {}),
        ...(opts.useContinueFinal && opts.messagesOverride
          ? { continue_final_message: true, add_generation_prompt: false }
          : {}),
        ...(opts.useLogprobs && params.endpoint.local
          ? { logprobs: true, top_logprobs: 4 }
          : {}),
        ...(opts.useCachePrompt && params.endpoint.local
          ? { cache_prompt: true }
          : {}),
      };

      const headerBudgetMs = Math.max(1, Math.min(opts.timeoutMs, configuredHeaderCap));
      const reqController = new AbortController();
      let headerTimedOut = false;
      const onCallerAbort = () => reqController.abort();
      if (params.signal.aborted) {
        reqController.abort();
      } else {
        params.signal.addEventListener("abort", onCallerAbort, { once: true });
      }
      const headerTimer = setTimeout(() => {
        headerTimedOut = true;
        reqController.abort();
      }, headerBudgetMs);
      headerTimer.unref?.();

      try {
        return await this.doFetch()(url, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          redirect: "manual",
          signal: reqController.signal,
        });
      } catch (err) {
        if (params.signal.aborted) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (headerTimedOut || err instanceof DOMException && err.name === "TimeoutError" || /aborted due to timeout|headers timeout|timeout/i.test(msg)) {
          throw new DirectCompletionTransportError(
            `Direct endpoint headers/request timed out (ETIMEDOUT) after ${headerBudgetMs}ms: ${msg}`,
            isLocalOrTailnetEndpoint,
          );
        }
        throw new DirectCompletionTransportError(
          `Direct endpoint transport failure (${/econnrefused|econnreset|etimedout|enotfound|ehostunreach|epipe|fetch failed|socket hang up/i.test(msg) ? "network" : "ECONNRESET"}): ${msg}`,
          isLocalOrTailnetEndpoint,
        );
      } finally {
        clearTimeout(headerTimer);
        params.signal.removeEventListener("abort", onCallerAbort);
      }
    };

    const retryDelays =
      this.host.transientRetryDelaysMs ??
      (params.failoverAvailable ? DEFAULT_FAILOVER_BUSY_RETRY_DELAYS_MS : DEFAULT_TRANSIENT_RETRY_DELAYS_MS);
    const maxTransientRetries = retryDelays.length;
    let transientRetriesUsed = 0;

    type CompletionFetchResult = { resp: Response; drainedText: string | null };

    const postWithBusyRetry = async (opts: PostOpts): Promise<CompletionFetchResult> => {
      while (true) {
        if (params.signal.aborted) {
          throw new Error("Aborted");
        }
        const remainingMs = Math.max(1, deadlineMs - Date.now());
        const resp = await postCompletion({
          ...opts,
          timeoutMs: Math.min(opts.timeoutMs, remainingMs),
        });
        if (resp.ok || (resp.status !== 409 && resp.status !== 503)) {
          return { resp, drainedText: null };
        }
        const errBody = await readBodyWithStallTimeout(resp).catch(() => "");
        if (
          transientRetriesUsed >= maxTransientRetries ||
          params.signal.aborted ||
          !isRetryableBusyResponse(resp.status, errBody)
        ) {
          return { resp, drainedText: errBody };
        }
        const baseDelay = retryDelays[transientRetriesUsed] ?? 1_400;
        const jitterFactor = 0.75 + Math.random() * 0.5;
        const jittered = Math.max(0, Math.round(baseDelay * jitterFactor));
        const retryAfterMs = parseRetryAfterMs(resp.headers?.get?.("retry-after") ?? null);
        const waitMs = retryAfterMs !== null ? Math.max(jittered, retryAfterMs) : jittered;
        const timeLeft = deadlineMs - Date.now();
        if (timeLeft <= 50 || waitMs >= timeLeft) {
          return { resp, drainedText: errBody };
        }
        transientRetriesUsed += 1;
        const slept = await sleepWithAbort(waitMs, params.signal);
        if (!slept || params.signal.aborted) {
          throw new Error("Aborted");
        }
      }
    };

    const sendWithFallback = async (opts: PostOpts): Promise<CompletionFetchResult> => {
      let cur: PostOpts = { ...opts };
      let result = await postWithBusyRetry(cur);
      for (let stripStep = 0; stripStep < 5; stripStep += 1) {
        const hasStrippableExtension =
          cur.useSchema ||
          cur.useTemplateKwargs ||
          cur.useReasoningBudget ||
          cur.useLogprobs ||
          cur.useReasoningEffort ||
          cur.useCachePrompt ||
          cur.useContinueFinal;
        const hasExtensions = hasStrippableExtension || !cur.useMaxCompletionTokens;
        if ((result.resp.status !== 400 && result.resp.status !== 422) || !hasExtensions) {
          break;
        }
        const errBody = result.drainedText ?? (await readBodyWithStallTimeout(result.resp).catch(() => ""));
        result = { resp: result.resp, drainedText: errBody };
        let changed = false;
        const next: PostOpts = { ...cur };

        if (!cur.useMaxCompletionTokens && MAX_TOKENS_REFUSED.test(errBody)) {
          next.useMaxCompletionTokens = true;
          this.maxTokensUnsupportedModels.add(modelKey);
          changed = true;
        }
        if (cur.useContinueFinal && /continue_final_message|add_generation_prompt/i.test(errBody)) {
          next.useContinueFinal = false;
          changed = true;
        }
        if (cur.useReasoningBudget && /reasoning_budget/i.test(errBody)) {
          next.useReasoningBudget = false;
          changed = true;
        }
        if (cur.useReasoningEffort && /reasoning_effort/i.test(errBody)) {
          next.useReasoningEffort = false;
          changed = true;
        }
        if (cur.useTemplateKwargs && /chat_template_kwargs|enable_thinking/i.test(errBody)) {
          next.useTemplateKwargs = false;
          changed = true;
        }
        if (cur.useSchema && /response_format|json_schema/i.test(errBody)) {
          next.useSchema = false;
          changed = true;
        }
        if (cur.useLogprobs && /logprob/i.test(errBody)) {
          next.useLogprobs = false;
          changed = true;
        }
        if (cur.useCachePrompt && /cache_prompt/i.test(errBody)) {
          next.useCachePrompt = false;
          changed = true;
        }

        if (!changed) {
          if (!hasStrippableExtension) {
            break;
          }
          // Opaque 400/422: preserve `chat_template_kwargs` on the first strip pass unless it's the only extension left.
          const hasNonTemplateExt =
            cur.useSchema ||
            cur.useContinueFinal ||
            cur.useReasoningBudget ||
            cur.useReasoningEffort ||
            cur.useLogprobs ||
            cur.useCachePrompt;
          if (hasNonTemplateExt) {
            next.useSchema = false;
            next.useContinueFinal = false;
            next.useReasoningBudget = false;
            next.useReasoningEffort = false;
            next.useLogprobs = false;
            next.useCachePrompt = false;
          } else {
            next.useTemplateKwargs = false;
          }
        }
        cur = next;
        result = await postWithBusyRetry(cur);
      }
      return result;
    };

    const wantSchema = Boolean(params.jsonSchema);
    const wantTemplateKwargs = Boolean(params.suppressThinking && params.endpoint.local);
    const wantReasoningBudget = Boolean(params.suppressThinking && params.endpoint.local);
    const wantLogprobs = Boolean(params.requestLogprobs && params.endpoint.local);
    const wantReasoningEffort = Boolean(
      (params.reasoningEffort && params.reasoningEffort !== "none") ||
        (params.suppressThinking && params.endpoint.local),
    );
    const wantCachePrompt = params.endpoint.local === true;

    const { resp, drainedText } = await sendWithFallback({
      maxTokens: params.maxTokens,
      useMaxCompletionTokens: wantMaxCompletionTokens,
      useSchema: wantSchema,
      useTemplateKwargs: wantTemplateKwargs,
      useReasoningBudget: wantReasoningBudget,
      useLogprobs: wantLogprobs,
      useReasoningEffort: wantReasoningEffort,
      useCachePrompt: wantCachePrompt,
      useContinueFinal: false,
      timeoutMs: params.timeoutMs,
    });

    const parseCompletionPayload = (rawText: string) => {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        throw new Error(`Endpoint returned non-JSON response (${rawText.slice(0, 140)}).`);
      }
      const parsed = recordOf(parsedJson);
      const choices = Array.isArray(parsed?.["choices"]) ? (parsed["choices"] as unknown[]) : [];
      const first = recordOf(choices[0]);
      const msg = recordOf(first?.["message"]);
      const content = typeof msg?.["content"] === "string" ? msg["content"] : "";
      const reasoningContent =
        typeof msg?.["reasoning_content"] === "string"
          ? msg["reasoning_content"]
          : typeof msg?.["reasoning"] === "string"
            ? msg["reasoning"]
            : "";
      return { parsed, first, content, reasoningContent };
    };

    const rawText = await readBodyWithStallTimeout(resp, drainedText);
    if (!resp.ok) {
      throw new DirectCompletionHttpError(
        resp.status,
        `Endpoint returned HTTP ${resp.status}: ${rawText.slice(0, 260)}`,
        CONTEXT_OVERFLOW_RE.test(rawText),
      );
    }
    const initial = parseCompletionPayload(rawText);
    const initialUsage = initial.parsed ? parseDirectUsage(initial.parsed) : null;

    let effectiveChoice = initial.first;
    let effectiveContent = initial.content;
    let effectiveReasoning = initial.reasoningContent;
    let effectiveUsage = initialUsage;

    try {
      // One-shot recovery when a local thinking model burns its output budget before emitting visible answer text
      // (including unclosed `<think>` / `<|channel>thought` blocks or `reasoning_content` even if suppressThinking
      // was ignored by an upstream server) OR truncates a structured JSON schema completion at finish_reason="length".
      const finishReason = typeof effectiveChoice?.["finish_reason"] === "string" ? effectiveChoice["finish_reason"] : "";
      const visibleInitial = stripReasoningBlocks(effectiveContent);
      const reasoningExhausted =
        params.endpoint.local &&
        !visibleInitial &&
        (effectiveReasoning.trim().length > 0 ||
          hasUnclosedReasoningBlock(effectiveContent) ||
          finishReason === "length");
      const truncatedSchemaJson = Boolean(
        params.jsonSchema &&
          finishReason === "length" &&
          effectiveContent.trim().length > 0 &&
          (() => {
            try {
              JSON.parse(effectiveContent);
              return false;
            } catch {
              return true;
            }
          })(),
      );

      if (
        (reasoningExhausted || truncatedSchemaJson) &&
        !params.signal.aborted &&
        deadlineMs - Date.now() > 50
      ) {
        const retryMaxTokens = truncatedSchemaJson
          ? Math.min(12_288, Math.max(params.maxTokens + 2048, 8192))
          : Math.min(params.maxTokens, 4096);
        this.host.log?.(
          truncatedSchemaJson
            ? `orchestrator: model "${params.modelId}" truncated structured JSON at ${params.maxTokens} tokens; retrying once with max_tokens=${retryMaxTokens}.`
            : `orchestrator: model "${params.modelId}" exhausted reasoning budget; retrying with enable_thinking=false.`,
        );

        let recovered = false;
        const canContinueFinal =
          !truncatedSchemaJson &&
          reasoningExhausted &&
          (effectiveReasoning.trim().length > 0 || effectiveContent.trim().length > 0);

        if (canContinueFinal) {
          const contMessages: Array<Record<string, unknown>> = [
            { role: "user", content: params.prompt },
            {
              role: "assistant",
              content: effectiveContent,
              ...(effectiveReasoning.trim().length > 0 ? { reasoning_content: effectiveReasoning } : {}),
            },
          ];
          const { resp: contResp, drainedText: contDrained } = await sendWithFallback({
            maxTokens: retryMaxTokens,
            useMaxCompletionTokens: wantMaxCompletionTokens || this.maxTokensUnsupportedModels.has(modelKey),
            useSchema: false,
            useTemplateKwargs: true,
            useReasoningBudget: true,
            useLogprobs: wantLogprobs,
            useReasoningEffort: true,
            useCachePrompt: wantCachePrompt,
            useContinueFinal: true,
            suppressThinkingOverride: true,
            reasoningEffortOverride: "none",
            messagesOverride: contMessages,
            timeoutMs: Math.min(params.timeoutMs, 120_000, Math.max(1, deadlineMs - Date.now())),
          });
          if (contResp.ok) {
            const contRaw = await readBodyWithStallTimeout(contResp, contDrained);
            try {
              const retried = parseCompletionPayload(contRaw);
              const retryUsage = retried.parsed ? parseDirectUsage(retried.parsed) : null;
              effectiveUsage = mergeUsage(effectiveUsage, retryUsage);
              const cleanedCont = stripContinuationClosingReasoningPrefix(
                retried.content,
                effectiveContent,
                effectiveReasoning,
              );
              if (stripReasoningBlocks(cleanedCont).length > 0) {
                effectiveChoice = retried.first;
                effectiveContent = cleanedCont;
                effectiveReasoning = "";
                recovered = true;
              }
            } catch {
              // Fall through to fresh direct-answer fallback
            }
          } else {
            await readBodyWithStallTimeout(contResp, contDrained).catch(() => "");
          }
        }

        if (!recovered && !params.signal.aborted && deadlineMs - Date.now() > 50) {
          const { resp: retryResp, drainedText: retryDrained } = await sendWithFallback({
            maxTokens: retryMaxTokens,
            useMaxCompletionTokens: wantMaxCompletionTokens || this.maxTokensUnsupportedModels.has(modelKey),
            useSchema: truncatedSchemaJson ? wantSchema : false,
            useTemplateKwargs: params.endpoint.local,
            useReasoningBudget: params.endpoint.local,
            useLogprobs: wantLogprobs,
            useReasoningEffort: params.endpoint.local,
            useCachePrompt: wantCachePrompt,
            useContinueFinal: false,
            suppressThinkingOverride: true,
            reasoningEffortOverride: "none",
            timeoutMs: Math.min(params.timeoutMs, 120_000, Math.max(1, deadlineMs - Date.now())),
          });
          if (retryResp.ok) {
            const retryRaw = await readBodyWithStallTimeout(retryResp, retryDrained);
            try {
              const retried = parseCompletionPayload(retryRaw);
              const retryUsage = retried.parsed ? parseDirectUsage(retried.parsed) : null;
              effectiveUsage = mergeUsage(effectiveUsage, retryUsage);
              if (stripReasoningBlocks(retried.content).length > 0 || (truncatedSchemaJson && retried.content.trim().length > 0)) {
                effectiveChoice = retried.first;
                effectiveContent = retried.content;
                effectiveReasoning = "";
                recovered = true;
              }
            } catch {
              // Fall through to report exhaustion
            }
          } else {
            await readBodyWithStallTimeout(retryResp, retryDrained).catch(() => "");
          }
        }
      }
    } finally {
      if (effectiveUsage) {
        params.onUsage?.(effectiveUsage);
      }
    }

    if (!stripReasoningBlocks(effectiveContent) && !effectiveContent.trim()) {
      const hasReasoningOnly = effectiveReasoning.trim().length > 0 || hasUnclosedReasoningBlock(effectiveContent);
      throw new Error(
        hasReasoningOnly
          ? `Model "${params.modelId}" exhausted its token budget inside reasoning before emitting a final response.`
          : `Model "${params.modelId}" returned an empty completion.`,
      );
    }
    if (!stripReasoningBlocks(effectiveContent) && (hasUnclosedReasoningBlock(effectiveContent) || effectiveReasoning.trim().length > 0)) {
      throw new Error(
        `Model "${params.modelId}" exhausted its token budget inside reasoning before emitting a final response.`,
      );
    }
    const certainty = wantLogprobs ? parseDirectCertainty(effectiveChoice, effectiveContent, effectiveReasoning) : null;
    return {
      text: effectiveContent,
      usage: effectiveUsage,
      certainty,
    };
  }

  private async runSessionTurn(params: {
    providerId: ProviderId;
    accountId: string | null;
    modelId: string;
    title: string;
    control: boolean;
    /** Off for a control turn that may reason silently for long and is not retried: its timeout bounds it. */
    stallDetection?: boolean;
    mode: ExecutorMode;
    workspaceAccess: OrchestratorWorkspaceAccess;
    getWorkspaceAccess?: () => OrchestratorWorkspaceAccess;
    worktreePath?: string | null;
    worktreeTmpDir?: string | null;
    gitCommonDir?: string | null;
    allowedReadOnlyLinkRoots?: readonly string[];
    preserveSymlinks?: boolean;
    warmLeaseKey?: string | null;
    jsonSchema?: Record<string, unknown> | null;
    expectJsonObject?: boolean;
    disableWeb?: boolean;
    gpuIds?: readonly number[];
    prompt: string;
    reasoningEffort?: CompiledOrchestratorSpec["reasoningEffort"];
    timeoutMs: number;
    signal: AbortSignal;
    label: string;
    onProgress?: ExecutorRunRequest["onProgress"];
  }): Promise<{
    status: "completed" | "failed" | "timed_out" | "cancelled";
    text: string;
    usage: TokenUsage | null;
    toolCalls: number;
    filesModified: string[];
    filesRead: string[];
    error: string | null;
    partialText?: string;
    toolTrace?: string[];
    certainty?: OrchestratorCertaintyMetrics | null;
    taintTags?: TaintTag[];
    isolationTier?: ProviderIsolationTier;
    warmSessionEligible?: boolean;
  }> {
    const isolationTier = classifyProviderIsolationProfile(params.providerId, {
      bwrapAvailable: probeBwrapAvailability(),
    }).tier;
    const warmKey = params.warmLeaseKey ?? null;
    const existingWarm = warmKey ? this.warmSessions.get(warmKey) ?? null : null;
    let session: TurnSession;
    let ignoreTurnIds: ReadonlySet<string> | undefined;

    if (existingWarm) {
      session = existingWarm.session;
      ignoreTurnIds = existingWarm.completedTurnIds;
    } else {
      const startupAllowance = this.host.startupMs ?? DEFAULT_STARTUP_MS;
      const sessionMode = params.mode === "visual" ? "read-only" : params.mode;
      const sessionPolicy: SessionExecutionPolicy = {
        mode: sessionMode,
        disableWeb: params.disableWeb ?? sessionMode === "workspace-write",
        ephemeral: true,
        suppressSelfVerification: true,
        ...(params.jsonSchema ? { jsonSchema: params.jsonSchema } : {}),
        ...(params.allowedReadOnlyLinkRoots && params.allowedReadOnlyLinkRoots.length > 0
          ? { allowedReadOnlyLinkRoots: params.allowedReadOnlyLinkRoots }
          : {}),
        ...(params.preserveSymlinks ? { preserveSymlinks: true } : {}),
        ...(params.worktreeTmpDir ? { worktreeTmpDir: params.worktreeTmpDir } : {}),
        ...(params.gitCommonDir ? { gitCommonDir: params.gitCommonDir } : {}),
        ...(params.worktreePath ? { disableNetwork: true } : {}),
      };
      const opened = await raceStartup(
        (giveUp) =>
          this.host.startSession({
            providerId: params.providerId,
            accountId: params.accountId,
            modelId: params.modelId,
            title: params.title,
            control: params.control,
            mode: params.mode,
            ...(params.worktreePath ? { worktreePath: params.worktreePath } : {}),
            ...(params.gpuIds && params.gpuIds.length > 0 ? { gpuIds: params.gpuIds } : {}),
            sessionPolicy,
            giveUp,
          }),
        {
          signal: params.signal,
          ...(this.host.clock ? { clock: this.host.clock } : {}),
          timeoutMs: startupAllowance,
          onLate: (late) => {
            this.host.log?.(`orchestrator: late session ${late.sessionId} cleaned up after timeout.`);
            void this.cleanupSessionNow(late.sessionId, params.control);
          },
        },
      );

      if (opened.kind === "aborted") {
        return {
          status: "cancelled",
          text: "",
          usage: null,
          toolCalls: 0,
          filesModified: [],
          filesRead: [],
          error: "Cancelled while starting session.",
          isolationTier,
          warmSessionEligible: false,
        };
      }
      if (opened.kind === "timed_out") {
        return {
          status: "timed_out",
          text: "",
          usage: null,
          toolCalls: 0,
          filesModified: [],
          filesRead: [],
          error: `Timed out starting session for ${params.modelId} after ${describeMs(startupAllowance)}.`,
          isolationTier,
          warmSessionEligible: false,
        };
      }
      if (opened.kind === "failed") {
        return {
          status: "failed",
          text: "",
          usage: null,
          toolCalls: 0,
          filesModified: [],
          filesRead: [],
          error: opened.error instanceof Error ? opened.error.message : String(opened.error),
          isolationTier,
          warmSessionEligible: false,
        };
      }
      session = opened.value;
    }

    const seenToolIds = new Set<string>();
    const editedFiles = new Set<string>();
    const pendingEditedByItemId = new Map<string, string[]>();
    const readFiles = new Set<string>();
    const taintTags = new Set<TaintTag>();
    const toolTraceById = new Map<string, string>();
    const agentMessages: string[] = [];
    let streamedFull = "";
    let streamedPreview = "";

    let outcome: Awaited<ReturnType<typeof runTurn>>;
    let sessionCertainty: OrchestratorCertaintyMetrics | null = null;
    let keepWarm = false;
    const stallMs = params.control && params.stallDetection !== false
      ? (this.host.controlStallMs ??
        (params.timeoutMs >= 30_000 ? Math.min(45_000, Math.round(params.timeoutMs * 0.5)) : 0))
      : 0;
    const stallController = stallMs > 0 ? new AbortController() : null;
    let stalledOut = false;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    const resetStallTimer = (): void => {
      if (!stallController || stallMs <= 0 || stalledOut) return;
      if (stallTimer !== null) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stalledOut = true;
        stallController.abort();
      }, stallMs);
    };
    const turnSignal = stallController ? AbortSignal.any([params.signal, stallController.signal]) : params.signal;
    if (stallController) {
      resetStallTimer();
    }
    try {
      outcome = await runTurn(session, params.prompt, {
        timeoutMs: params.timeoutMs,
        signal: turnSignal,
        subscribe: (sid, handler) => this.host.subscribe(sid, handler),
        ...(this.host.clock ? { clock: this.host.clock } : {}),
        label: params.label,
        kind: params.control ? "control" : "worker",
        ...(params.reasoningEffort !== undefined ? { reasoningEffort: params.reasoningEffort } : {}),
        ...(ignoreTurnIds && ignoreTurnIds.size > 0 ? { ignoreTurnIds } : {}),
        log: this.host.log,
        onNotification: (method, notif, control) => {
          resetStallTimer();
          if (method === "approval/requested") {
            const liveAccess = params.getWorkspaceAccess ? params.getWorkspaceAccess() : params.workspaceAccess;
            const decision = params.control
              ? { allow: false, feedback: "Orchestrator control call: reply directly without calling tools." }
              : decideExecutorApproval({
                  notification: notif,
                  mode: params.mode,
                  workspaceAccess: liveAccess,
                  disableWeb: params.disableWeb ?? params.mode === "workspace-write",
                });
            const plan = planApproval(notif, decision.allow, decision.feedback);
            if (plan) {
              control.defer(async () => {
                await session.manager.decideApproval({
                  sessionId: session.sessionId,
                  approvalId: plan.approvalId,
                  requirementId: plan.requirementId,
                  choiceId: plan.choiceId,
                  ...(plan.feedback ? { feedback: plan.feedback } : {}),
                });
              });
            } else if (!decision.allow) {
              control.stop("failed", `Blocked unsupported approval for ${params.label}.`);
            }
            return;
          }

          if (method === "userInput/requested") {
            const userInputId = typeof notif["userInputId"] === "string" ? notif["userInputId"] : null;
            if (userInputId) {
              control.defer(async () => {
                await session.manager.cancelUserInput(
                  session.sessionId,
                  userInputId,
                  "Orchestrator agents run autonomously; proceed with best judgment and document assumptions.",
                );
              });
            }
            return;
          }

          if (method === "item/started" || method === "item/updated" || method === "item/completed") {
            const item = recordOf(notif["item"]);
            if (!item) return;
            if (item["kind"] === "toolCall") {
              const itemId = typeof item["itemId"] === "string" ? item["itemId"] : `${seenToolIds.size + 1}`;
              seenToolIds.add(itemId);
              const toolNameLower = typeof item["tool"] === "string" ? item["tool"].toLowerCase() : "";
              if (toolNameLower === "web_fetch" || toolNameLower === "web_search" || toolNameLower === "webfetch" || toolNameLower === "websearch") {
                taintTags.add("external:web");
              }
              const extractedEdits = extractEditedPathsFromItem(item);
              if (method === "item/completed") {
                const status = typeof item["status"] === "string" ? item["status"].toLowerCase() : "completed";
                const pending = pendingEditedByItemId.get(itemId) ?? [];
                pendingEditedByItemId.delete(itemId);
                if (status !== "failed" && status !== "cancelled" && status !== "denied") {
                  for (const p of [...pending, ...extractedEdits]) editedFiles.add(p);
                }
              } else if (extractedEdits.length > 0) {
                pendingEditedByItemId.set(itemId, extractedEdits);
              }
              for (const rp of extractReadPathsFromToolItem(item)) readFiles.add(rp);
              const { tool, subject, activity } = describeToolActivity(item);
              const hasCleanSubject = Boolean(subject) && !subject.startsWith("Running ");
              if (method === "item/completed") {
                const rawOut = typeof item["output"] === "string" ? item["output"].replace(/\s+/g, " ").trim() : "";
                const outSnippet = rawOut ? ` => ${rawOut.slice(0, 180)}` : "";
                if (subject) {
                  if (toolTraceById.has(itemId) || toolTraceById.size < 20) {
                    toolTraceById.set(itemId, `${activity}${outSnippet}`);
                  }
                } else if (outSnippet) {
                  if (toolTraceById.has(itemId) || toolTraceById.size < 20) {
                    toolTraceById.set(itemId, `${tool}${outSnippet}`);
                  }
                } else {
                  toolTraceById.delete(itemId);
                }
              } else if (hasCleanSubject) {
                if (toolTraceById.has(itemId) || toolTraceById.size < 20) {
                  toolTraceById.set(itemId, activity);
                }
              }
              params.onProgress?.({
                toolCalls: seenToolIds.size,
                activity,
              });
            } else if (item["kind"] === "fileChange") {
              const itemId = typeof item["itemId"] === "string" ? item["itemId"] : `fc-${seenToolIds.size + 1}`;
              seenToolIds.add(itemId);
              const changed = extractEditedPathsFromItem(item);
              if (method === "item/completed") {
                const status = typeof item["status"] === "string" ? item["status"].toLowerCase() : "completed";
                const pending = pendingEditedByItemId.get(itemId) ?? [];
                pendingEditedByItemId.delete(itemId);
                if (status !== "failed" && status !== "cancelled" && status !== "denied") {
                  for (const p of [...pending, ...changed]) editedFiles.add(p);
                }
              } else if (changed.length > 0) {
                pendingEditedByItemId.set(itemId, changed);
              }
              if (changed.length > 0 && (toolTraceById.has(itemId) || toolTraceById.size < 20)) {
                toolTraceById.set(itemId, `fileChange: ${changed.join(", ")}`);
              }
              params.onProgress?.({
                toolCalls: seenToolIds.size,
                activity: changed.length > 0 ? `Edited ${changed[0]}` : "Editing files",
              });
            } else if (item["kind"] === "reasoning") {
              params.onProgress?.({ activity: "Reasoning", toolCalls: seenToolIds.size });
            } else if (item["kind"] === "agentMessage" && typeof item["text"] === "string" && item["text"].trim()) {
              const cleaned = item["text"].trim();
              if (method === "item/completed") {
                agentMessages.push(cleaned);
                if (agentMessages.length > 8) agentMessages.shift();
              }
              params.onProgress?.({
                activity: "Writing findings",
                preview: cleaned.slice(-240),
                toolCalls: seenToolIds.size,
              });
            }
          } else if (method === "item/delta") {
            const field = notif["field"];
            if ((field === undefined || field === "text") && typeof notif["delta"] === "string") {
              streamedFull = (streamedFull + notif["delta"]).slice(-12_000);
              streamedPreview = (streamedPreview + notif["delta"]).slice(-280);
              params.onProgress?.({
                activity: "Streaming output",
                preview: streamedPreview.trim(),
                toolCalls: seenToolIds.size,
              });
            }
          }
        },
      });
      sessionCertainty = this.host.getSessionCertainty?.(session.sessionId) ?? null;

      const completedId = outcome.completedTurnId ?? outcome.turnId;
      if (warmKey && outcome.status === "completed" && !params.signal.aborted) {
        const entry = existingWarm ?? {
          session,
          completedTurnIds: new Set<string>(),
          control: params.control,
        };
        if (completedId) entry.completedTurnIds.add(completedId);
        this.warmSessions.set(warmKey, entry);
        keepWarm = true;
      }
    } finally {
      if (stallTimer !== null) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
      if (!keepWarm) {
        if (warmKey) this.warmSessions.delete(warmKey);
        await this.cleanupSessionNow(session.sessionId, params.control);
      }
    }

    if (stalledOut && !params.signal.aborted && outcome.status === "cancelled") {
      outcome = {
        ...outcome,
        status: "timed_out",
        error: `Control turn stalled with no activity for ${stallMs}ms.`,
      };
    }

    // For control planning calls, validate JSON and scan all agentMessages in reverse (and streamed output)
    // so multi-message or wrapped/truncated CLI control turns don't fail on trailing prose or unescaped newlines.
    let finalText = outcome.text;
    if (params.control && params.expectJsonObject) {
      const parsedFinal = extractValidControlJsonObject(finalText);
      if (parsedFinal) {
        finalText = parsedFinal;
      } else {
        let recovered: string | null = null;
        for (let i = agentMessages.length - 1; i >= 0; i -= 1) {
          recovered = extractValidControlJsonObject(agentMessages[i]!);
          if (recovered) break;
        }
        if (!recovered && agentMessages.length > 1) {
          recovered = extractValidControlJsonObject(agentMessages.join("\n\n"));
        }
        if (!recovered && streamedFull.trim()) {
          recovered = extractValidControlJsonObject(streamedFull);
        }
        if (recovered) {
          finalText = recovered;
        }
      }
    } else if (params.control && agentMessages.length > 1 && !finalText.includes("{")) {
      const joined = agentMessages.join("\n\n");
      if (joined.includes("{")) finalText = joined;
    }
    const partialText = (finalText || agentMessages.join("\n\n") || streamedFull).trim();
    const toolTrace = [...toolTraceById.values()];

    return {
      status: outcome.status,
      text: finalText,
      usage: outcome.usage,
      toolCalls: seenToolIds.size,
      filesModified: [...editedFiles],
      filesRead: [...readFiles],
      error: outcome.error,
      ...(partialText ? { partialText } : {}),
      ...(toolTrace.length > 0 ? { toolTrace } : {}),
      ...(sessionCertainty ? { certainty: sessionCertainty } : {}),
      ...(taintTags.size > 0 ? { taintTags: [...taintTags] } : {}),
      isolationTier,
      warmSessionEligible: keepWarm || outcome.status === "completed",
    };
  }

  async callOrchestrator(req: OrchestratorControlRequest): Promise<OrchestratorControlResponse> {
    // Planning and claim judgments are short structured turns: schema-enforced and without long reasoning.
    const isStructured = req.kind === "plan" || req.kind === "judge-claims";
    const controlJsonSchema =
      isStructured && req.expectJsonSchema
        ? (req.jsonSchema ??
          (req.executors && req.executors.length > 0
            ? buildOrchestratorWaveJsonSchema(req.executors)
            : (ORCHESTRATOR_WAVE_JSON_SCHEMA as unknown as Record<string, unknown>)))
        : null;

    const direct = this.host.getDirectOpenAiEndpoint(req.orchestrator.providerId, req.orchestrator.accountId);
    if (direct) {
      const startedAtMs = Date.now();
      const ctxTokens = req.orchestrator.profile.contextWindowTokens ?? 65_536;
      const maxTokens = clampRoundMaxTokens(
        req.kind === "synthesize" ? 10240 : 6144,
        ctxTokens,
        Math.ceil(req.prompt.length / 3),
      );
      const effort = isStructured ? planReasoningEffortFor(req.orchestrator) : req.orchestrator.reasoningEffort;
      let usageRecorded = false;
      const result = await this.directChatCompletion({
        endpoint: direct,
        modelId: req.orchestrator.modelId,
        prompt: req.prompt,
        maxTokens,
        jsonSchema: controlJsonSchema,
        suppressThinking: isStructured,
        reasoningEffort: effort ?? null,
        onUsage: (usage) => {
          usageRecorded = true;
          this.host.recordDirectUsage?.({
            providerId: req.orchestrator.providerId,
            accountId: req.orchestrator.accountId,
            modelId: req.orchestrator.modelId,
            usage,
            durationMs: Math.max(0, Date.now() - startedAtMs),
            kind: req.kind,
          });
        },
        timeoutMs: req.timeoutMs,
        signal: req.signal,
      });
      if (!usageRecorded && result.usage) {
        this.host.recordDirectUsage?.({
          providerId: req.orchestrator.providerId,
          accountId: req.orchestrator.accountId,
          modelId: req.orchestrator.modelId,
          usage: result.usage,
          durationMs: Math.max(0, Date.now() - startedAtMs),
          kind: req.kind,
        });
      }
      return { text: result.text, usage: result.usage };
    }

    const isPlan = req.kind === "plan";
    const expectPlanJson = isPlan && Boolean(req.expectJsonSchema);
    const startedAtMs = Date.now();
    const attempt1TimeoutMs =
      isPlan && req.timeoutMs >= 20_000
        ? Math.max(12_000, Math.round(req.timeoutMs * 0.6))
        : req.timeoutMs;

    let res = await this.runSessionTurn({
      providerId: req.orchestrator.providerId,
      accountId: req.orchestrator.accountId,
      modelId: req.orchestrator.modelId,
      title: `Orchestrator ${req.kind}`,
      control: true,
      stallDetection: req.kind !== "synthesize",
      mode: "pure-inference",
      workspaceAccess: "read-only",
      jsonSchema: controlJsonSchema,
      expectJsonObject: isStructured && Boolean(req.expectJsonSchema),
      disableWeb: true,
      prompt: req.prompt,
      reasoningEffort: isStructured ? planReasoningEffortFor(req.orchestrator) : req.orchestrator.reasoningEffort,
      timeoutMs: attempt1TimeoutMs,
      signal: req.signal,
      label: `orchestrator (${req.kind})`,
    });

    const needsPlanJson = expectPlanJson && res.status === "completed" && !extractValidControlJsonObject(res.text);
    const remainingBudgetMs = req.timeoutMs - (Date.now() - startedAtMs);
    if (
      isPlan &&
      (res.status === "timed_out" || res.status === "failed" || needsPlanJson) &&
      !req.signal.aborted &&
      remainingBudgetMs > 2_000
    ) {
      const supportedEfforts = req.orchestrator.profile.supportedReasoningEfforts;
      const retryEffort: ReasoningEffort =
        supportedEfforts.length === 0 || supportedEfforts.includes("minimal")
          ? "minimal"
          : supportedEfforts.includes("low")
            ? "low"
            : "none";
      this.host.log?.(
        `orchestrator: retrying CLI ${req.kind} turn on ${req.orchestrator.providerId}/${req.orchestrator.modelId} with reasoningEffort=${retryEffort} (${needsPlanJson ? "non-JSON output" : res.status}).`,
      );
      const retryPrompt = needsPlanJson
        ? `${req.prompt}\n\nCRITICAL: Reply immediately with ONLY a single valid JSON object matching the requested schema. No prose, no markdown wrapper, no tool calls.`
        : req.prompt;
      const retryRes = await this.runSessionTurn({
        providerId: req.orchestrator.providerId,
        accountId: req.orchestrator.accountId,
        modelId: req.orchestrator.modelId,
        title: `Orchestrator ${req.kind} (retry)`,
        control: true,
        mode: "pure-inference",
        workspaceAccess: "read-only",
        jsonSchema: controlJsonSchema,
        expectJsonObject: expectPlanJson,
        disableWeb: true,
        prompt: retryPrompt,
        reasoningEffort: retryEffort,
        timeoutMs: remainingBudgetMs,
        signal: req.signal,
        label: `orchestrator (${req.kind} retry)`,
      });
      if (retryRes.status === "completed" && retryRes.text.trim()) {
        res = retryRes;
      } else if (res.status !== "completed" || !res.text.trim()) {
        res = retryRes;
      }
    }

    if (res.status !== "completed" || !res.text.trim()) {
      throw new Error(res.error ?? `Orchestrator ${req.kind} call ended with ${res.status}.`);
    }
    return { text: res.text, usage: res.usage };
  }

  private async resolveInputImageBase64(
    req: ExecutorRunRequest,
    direct: DirectOpenAiAccountConfig,
  ): Promise<string | null> {
    const candidates: string[] = [];
    for (const md of req.inputMedia ?? []) {
      const m = MARKDOWN_IMAGE_URL_RE.exec(md);
      if (m?.[1]) candidates.push(m[1]);
    }
    const rawMeshMatch = RAW_MESH_MEDIA_IN_TEXT_RE.exec(req.rawInstructions);
    if (rawMeshMatch?.[1]) {
      candidates.push(rawMeshMatch[1]);
    } else {
      const pathMatch = WORKSPACE_IMAGE_PATH_RE.exec(req.rawInstructions);
      if (pathMatch?.[1]) candidates.push(pathMatch[1]);
    }

    const localBase = this.host.localServerBaseUrl?.() ?? null;
    const localToken = this.host.localServerAuthToken?.() ?? null;

    for (const rawSrc of candidates) {
      const src = rawSrc.trim();
      if (!src) continue;

      if (/^data:/i.test(src)) {
        if (!SAFE_DATA_IMAGE_RE.test(src)) continue;
        const comma = src.indexOf(",");
        if (comma > 0) {
          const b64 = src.slice(comma + 1).trim();
          if (b64.length > 0 && b64.length <= 28 * 1024 * 1024) return b64;
        }
        continue;
      }

      if (src.startsWith("/") || /^https?:\/\//i.test(src)) {
        const targets = resolveTrustedMediaFetchTargets(src, {
          localServerBaseUrl: localBase,
          localServerAuthToken: localToken,
          direct,
        });
        for (const target of targets) {
          try {
            const headers: Record<string, string> = { accept: "image/*,*/*;q=0.8" };
            if (target.authToken) {
              headers["authorization"] = `Bearer ${target.authToken}`;
            }
            const resp = await this.doFetch()(target.url, {
              method: "GET",
              headers,
              redirect: "manual",
              signal: AbortSignal.any([req.signal, AbortSignal.timeout(30_000)]),
            });
            if (!resp.ok) {
              void resp.body?.cancel?.();
              continue;
            }
            const rawCt = resp.headers?.get?.("content-type") ?? "";
            const mimeType = rawCt.split(";")[0]?.trim().toLowerCase() ?? "";
            if (mimeType && !ALLOWED_RASTER_CONTENT_TYPES.has(mimeType)) {
              void resp.body?.cancel?.();
              continue;
            }
            const contentLengthRaw = resp.headers?.get?.("content-length");
            if (contentLengthRaw) {
              const declared = Number(contentLengthRaw);
              if (Number.isFinite(declared) && declared > MAX_INPUT_IMAGE_BYTES) {
                void resp.body?.cancel?.();
                continue;
              }
            }
            const buf = Buffer.from(await resp.arrayBuffer());
            if (buf.length > 0 && buf.length <= MAX_INPUT_IMAGE_BYTES) {
              return buf.toString("base64");
            }
          } catch {
            // Try next trusted target or candidate
          }
        }
        continue;
      }

      // Reject any other URI scheme (file:, ftp:, etc.), traversal, or non-image workspace path
      // so untrusted markdown links like `![](.env)` can never exfiltrate non-image files.
      if (
        URI_SCHEME_RE.test(src) ||
        CONTROL_OR_SPACE_RE.test(src) ||
        src.includes("..") ||
        src.includes("\\") ||
        src.includes("?") ||
        src.includes("#") ||
        !SAFE_WORKSPACE_IMAGE_EXT_RE.test(src)
      ) {
        continue;
      }

      if (this.host.readWorkspaceImageBase64) {
        try {
          const b64 = await this.host.readWorkspaceImageBase64(src);
          if (b64) return b64;
        } catch {
          // Try next candidate
        }
      }
    }
    return null;
  }

  private async runVisualExecutor(req: ExecutorRunRequest): Promise<ExecutorRunResult> {
    const direct = this.host.getDirectOpenAiEndpoint(req.executor.providerId, req.executor.accountId);
    if (!direct) {
      return {
        status: "failed",
        text: "",
        usage: null,
        toolCalls: 0,
        error: `Visual executor "${req.executor.modelId}" requires an API/local visual endpoint.`,
      };
    }

    const rawBase = direct.baseUrl.replace(/\/+$/, "");
    const v1Base = /\/v\d+[a-z0-9-]*$/i.test(rawBase) ? rawBase : `${rawBase}/v1`;
    const isUpscaler =
      req.executor.profile.visualCapabilities.includes("image-upscaling") &&
      !req.executor.profile.visualCapabilities.includes("image-generation");
    const canEdit = req.executor.profile.visualCapabilities.includes("image-editing");

    const inputImageB64 =
      isUpscaler || (canEdit && ((req.inputMedia?.length ?? 0) > 0 || WORKSPACE_IMAGE_PATH_RE.test(req.rawInstructions)))
        ? await this.resolveInputImageBase64(req, direct)
        : null;

    if (isUpscaler && !inputImageB64) {
      return {
        status: "failed",
        text: "",
        usage: null,
        toolCalls: 0,
        error: `Upscaler "${req.executor.modelId}" requires an upstream generated image artifact (via dependsOnArtifacts) or a valid workspace image path.`,
      };
    }

    let endpoint: string;
    let payload: Record<string, unknown>;
    let actionLabel: string;

    if (isUpscaler && inputImageB64) {
      const scale = parseUpscaleFactor(req.rawInstructions);
      req.onProgress?.({ activity: `Upscaling ${scale}× via ${req.executor.displayLabel}` });
      endpoint = `${v1Base}/images/edits`;
      payload = {
        model: req.executor.modelId,
        image_b64: inputImageB64,
        upscale_factor: scale,
        creativity: 4,
      };
      actionLabel = `Upscaled ${scale}× visual asset`;
    } else if (canEdit && inputImageB64) {
      req.onProgress?.({ activity: `Editing image via ${req.executor.displayLabel}` });
      endpoint = `${v1Base}/images/edits`;
      payload = {
        model: req.executor.modelId,
        prompt: req.rawInstructions.trim() || req.prompt.trim(),
        image_b64: inputImageB64,
      };
      actionLabel = "Edited visual asset";
    } else {
      req.onProgress?.({ activity: `Generating via ${req.executor.displayLabel}` });
      endpoint = `${v1Base}/images/generations`;
      payload = {
        model: req.executor.modelId,
        prompt: req.rawInstructions.trim() || req.prompt.trim(),
      };
      actionLabel = "Visual asset synthesized";
    }

    const visualTimeoutMs = req.timeoutMs > 0 ? Math.min(Math.max(req.timeoutMs, 15_000), VISUAL_ENDPOINT_TIMEOUT_MS) : VISUAL_ENDPOINT_TIMEOUT_MS;

    try {
      const resp = await this.doFetch()(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(direct.apiKey ? { authorization: `Bearer ${direct.apiKey}` } : {}),
          ...(direct.local && req.placement?.gpuIds && req.placement.gpuIds.length > 0
            ? { "x-ancilla-gpu-ids": req.placement.gpuIds.join(",") }
            : {}),
        },
        body: JSON.stringify(payload),
        redirect: "manual",
        signal: AbortSignal.any([req.signal, AbortSignal.timeout(visualTimeoutMs)]),
      });
      const rawText = await resp.text();
      const parsed = (() => {
        try {
          return recordOf(JSON.parse(rawText));
        } catch {
          return null;
        }
      })();
      if (!resp.ok) {
        const errObj = recordOf(parsed?.["error"]);
        const detail =
          (typeof errObj?.["message"] === "string" ? errObj["message"] : null) ??
          (typeof parsed?.["detail"] === "string" ? parsed["detail"] : null) ??
          rawText.slice(0, 300);
        const error = `Visual endpoint HTTP ${resp.status}: ${detail}`;
        return {
          status: "failed",
          text: "",
          usage: null,
          toolCalls: 1,
          error,
          failureKind: classifyRunnerFailureKind(error, resp.status),
        };
      }
      const data = Array.isArray(parsed?.["data"]) ? (parsed["data"] as unknown[]) : [];
      const first = recordOf(data[0]);
      const url = typeof first?.["url"] === "string" ? first["url"].trim() : "";
      const b64 = typeof first?.["b64_json"] === "string" ? first["b64_json"].trim() : "";
      const src = url || (b64 ? `data:image/png;base64,${b64}` : "");
      if (!src) {
        return { status: "failed", text: "", usage: null, toolCalls: 1, error: "Visual endpoint returned no image data." };
      }
      const width = typeof first?.["width"] === "number" ? first["width"] : undefined;
      const height = typeof first?.["height"] === "number" ? first["height"] : undefined;
      const elapsed = typeof first?.["elapsed_s"] === "number" ? first["elapsed_s"] : undefined;
      const meta = [req.executor.modelId, width && height ? `${width}×${height}` : null, elapsed !== undefined ? `${elapsed}s` : null]
        .filter(Boolean)
        .join(" · ");
      const md = `![${req.taskTitle}](${src})`;
      return {
        status: "completed",
        text: `${md}\n\n(${meta})\n\n### Key Findings\n- ${actionLabel} via ${req.executor.displayLabel} (${meta})\n\nConfidence: high`,
        usage: null,
        toolCalls: 1,
        error: null,
        mediaMarkdown: [md],
      };
    } catch (err) {
      if (req.signal.aborted) {
        return { status: "cancelled", text: "", usage: null, toolCalls: 0, error: "Cancelled during visual synthesis." };
      }
      const error = err instanceof Error ? err.message : String(err);
      return {
        status: "failed",
        text: "",
        usage: null,
        toolCalls: 0,
        error,
        failureKind: classifyRunnerFailureKind(error),
      };
    }
  }

  async runExecutor(req: ExecutorRunRequest): Promise<ExecutorRunResult> {
    if (req.mode === "visual") {
      return this.runVisualExecutor(req);
    }

    // For pure-inference executors on compatible direct API accounts (such as single-turn specialists), call chat/completions directly
    // with zero tool schemas for optimal accuracy and speed.
    if (req.mode === "pure-inference") {
      const direct = this.host.getDirectOpenAiEndpoint(req.executor.providerId, req.executor.accountId);
      if (direct) {
        req.onProgress?.({ activity: `Inference on ${req.executor.displayLabel}` });
        const endpointIsLocalOrTailnet = direct.local || isLocalOrPrivateNetworkUrl(direct.baseUrl);
        let usageRecorded = false;
        let capturedUsage: TokenUsage | null = null;
        const startedAtMs = Date.now();
        try {
          const supportedEfforts = req.executor.profile.supportedReasoningEfforts;
          const isQwenLocal = direct.local && isQwenModelId(req.executor.modelId);
          const effectiveReasoningEffort: ReasoningEffort | null =
            req.executor.reasoningEffort !== null && req.executor.reasoningEffort !== undefined
              ? req.executor.reasoningEffort
              : direct.local && req.executor.profile.supportsReasoning
                ? isQwenLocal
                  ? supportedEfforts.includes("low")
                    ? "low"
                    : null
                  : supportedEfforts.includes("medium")
                    ? "medium"
                    : supportedEfforts.includes("low")
                      ? "low"
                      : null
                : null;
          const suppressThinking = !req.executor.profile.supportsReasoning || effectiveReasoningEffort === "none";
          const ctxTokens = req.executor.profile.contextWindowTokens;
          const desiredMaxTokens =
            req.executor.profile.isConversational === false
              ? 1024
              : ctxTokens && ctxTokens <= 20_000
                ? 2048
                : !suppressThinking && req.executor.profile.supportsReasoning
                  ? effectiveReasoningEffort === "high" ||
                    effectiveReasoningEffort === "xhigh" ||
                    effectiveReasoningEffort === "max"
                    ? 12_288
                    : ctxTokens && ctxTokens >= 32_000
                      ? 10_240
                      : 8_192
                  : 4096;
          const maxTokens = ctxTokens
            ? clampRoundMaxTokens(desiredMaxTokens, ctxTokens, Math.ceil(req.prompt.length / 3))
            : desiredMaxTokens;
          const res = await this.directChatCompletion({
            endpoint: direct,
            modelId: req.executor.modelId,
            prompt: req.prompt,
            maxTokens,
            jsonSchema: req.expectJsonSchema ?? null,
            suppressThinking,
            reasoningEffort: effectiveReasoningEffort,
            requestLogprobs: direct.local === true,
            failoverAvailable: Boolean(req.placement),
            onUsage: (usage) => {
              usageRecorded = true;
              capturedUsage = mergeDirectTokenUsage(capturedUsage, usage);
              this.host.recordDirectUsage?.({
                providerId: req.executor.providerId,
                accountId: req.executor.accountId,
                modelId: req.executor.modelId,
                usage,
                durationMs: Math.max(0, Date.now() - startedAtMs),
                kind: "executor",
              });
            },
            ...(req.placement?.gpuIds ? { gpuIds: req.placement.gpuIds } : {}),
            timeoutMs: req.timeoutMs,
            signal: req.signal,
          });
          if (!usageRecorded && res.usage) {
            this.host.recordDirectUsage?.({
              providerId: req.executor.providerId,
              accountId: req.executor.accountId,
              modelId: req.executor.modelId,
              usage: res.usage,
              durationMs: Math.max(0, Date.now() - startedAtMs),
              kind: "executor",
            });
          }
          return {
            status: "completed",
            text: res.text,
            usage: res.usage,
            toolCalls: 0,
            error: null,
            ...(res.certainty ? { certainty: res.certainty } : {}),
          };
        } catch (err) {
          if (req.signal.aborted) {
            return { status: "cancelled", text: "", usage: capturedUsage, toolCalls: 0, error: "Cancelled." };
          }
          const error = err instanceof Error ? err.message : String(err);
          const httpStatus = err instanceof DirectCompletionHttpError ? err.status : undefined;
          const isContextOverflow = err instanceof DirectCompletionHttpError ? err.isContextOverflow : false;
          const transportHostDown = err instanceof DirectCompletionTransportError && err.isHostDown;
          return {
            status: "failed",
            text: "",
            usage: capturedUsage,
            toolCalls: 0,
            error,
            failureKind: transportHostDown
              ? "host-down"
              : classifyRunnerFailureKind(error, httpStatus, isContextOverflow, endpointIsLocalOrTailnet),
          };
        }
      }
    }

    const res = await this.runSessionTurn({
      providerId: req.executor.providerId,
      accountId: req.executor.accountId,
      modelId: req.executor.modelId,
      title: `Orchestrator ${req.executor.callsign}: ${req.taskTitle.slice(0, 60)}`,
      control: req.mode === "pure-inference",
      mode: req.mode,
      workspaceAccess: req.workspaceAccess,
      ...(req.getWorkspaceAccess ? { getWorkspaceAccess: req.getWorkspaceAccess } : {}),
      ...(req.worktreePath ? { worktreePath: req.worktreePath } : {}),
      ...(req.worktreeTmpDir ? { worktreeTmpDir: req.worktreeTmpDir } : {}),
      ...(req.gitCommonDir ? { gitCommonDir: req.gitCommonDir } : {}),
      ...(req.allowedReadOnlyLinkRoots ? { allowedReadOnlyLinkRoots: req.allowedReadOnlyLinkRoots } : {}),
      ...(req.preserveSymlinks ? { preserveSymlinks: true } : {}),
      ...(req.warmLeaseKey ? { warmLeaseKey: req.warmLeaseKey } : {}),
      ...(req.expectJsonSchema ? { jsonSchema: req.expectJsonSchema } : {}),
      ...(req.disableWeb !== undefined ? { disableWeb: req.disableWeb } : {}),
      ...(req.placement?.gpuIds && req.placement.gpuIds.length > 0 ? { gpuIds: req.placement.gpuIds } : {}),
      prompt: req.prompt,
      reasoningEffort: req.executor.reasoningEffort,
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      label: `executor ${req.executor.callsign} (${req.dispatchId})`,
      onProgress: req.onProgress,
    });

    return {
      status: res.status,
      text: res.text,
      usage: res.usage,
      toolCalls: res.toolCalls,
      filesModified: res.filesModified,
      ...(res.filesRead.length > 0 ? { filesRead: res.filesRead } : {}),
      error: res.error,
      ...(res.status === "failed" || res.status === "timed_out"
        ? (() => {
            const directMeta = this.host.getDirectOpenAiEndpoint(req.executor.providerId, req.executor.accountId);
            const isLocalOrTailnet = Boolean(directMeta && (directMeta.local || isLocalOrPrivateNetworkUrl(directMeta.baseUrl)));
            return {
              failureKind:
                res.status === "timed_out"
                  ? classifyRunnerFailureKind(res.error ?? "timed out", undefined, false, isLocalOrTailnet)
                  : classifyRunnerFailureKind(res.error ?? "", undefined, false, isLocalOrTailnet),
            };
          })()
        : {}),
      ...(res.partialText ? { partialText: res.partialText } : {}),
      ...(res.toolTrace && res.toolTrace.length > 0 ? { toolTrace: res.toolTrace } : {}),
      ...(res.certainty ? { certainty: res.certainty } : {}),
      ...(res.taintTags && res.taintTags.length > 0 ? { taintTags: res.taintTags } : {}),
      ...(res.isolationTier ? { isolationTier: res.isolationTier } : {}),
      ...(res.warmSessionEligible !== undefined ? { warmSessionEligible: res.warmSessionEligible } : {}),
    };
  }
}

export function directEndpointFromAccount(
  account: ProviderAccountRecord | null,
  apiKey: string | null,
): DirectOpenAiAccountConfig | null {
  if (!account || account.providerId !== "api") return null;
  if ((account.apiKind ?? "openai") !== "openai") return null;
  const baseUrl = (account.apiBaseUrl ?? "https://api.openai.com/v1").trim();
  return {
    baseUrl,
    apiKey,
    local: account.id === "api-mesh-local" || isLocalOrPrivateNetworkUrl(baseUrl),
  };
}
