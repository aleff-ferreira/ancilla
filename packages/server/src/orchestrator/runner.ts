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
import { computeTokenCertainty, evaluateCertaintyGate } from "../providers/localHarness.js";
import { describeMs, raceStartup } from "../research/startup.js";
import { approvalSubjectOf, planApproval, recordOf, runTurn, type SessionNotificationHandler, type TurnClock, type TurnSession } from "../research/turn.js";
import { workerApprovalAllowed } from "../research/sessionWorkerRunner.js";
import type { BrainTokenLogprob } from "../voice/brain.js";

const DEFAULT_STARTUP_MS = 90_000;
const VISUAL_ENDPOINT_TIMEOUT_MS = 600_000;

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
    kind: "plan" | "synthesize" | "executor";
  }): void;
  fetchImpl?: typeof fetch;
  clock?: TurnClock;
  startupMs?: number;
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

function summarizeToolActivity(item: Record<string, unknown>): string {
  const tool = typeof item["tool"] === "string" ? item["tool"] : "tool";
  let subject = "";
  if (typeof item["args"] === "string") {
    try {
      const parsed = recordOf(JSON.parse(item["args"]));
      const val =
        parsed?.["path"] ??
        parsed?.["directory"] ??
        parsed?.["folder"] ??
        (Array.isArray(parsed?.["paths"]) && typeof parsed["paths"][0] === "string"
          ? `${parsed["paths"][0]}${parsed["paths"].length > 1 ? ` (+${parsed["paths"].length - 1})` : ""}`
          : undefined) ??
        parsed?.["pattern"] ??
        parsed?.["query"] ??
        parsed?.["command"] ??
        parsed?.["url"];
      if (typeof val === "string") subject = val.trim().slice(0, 60);
    } catch {
      // ignore
    }
  }
  return subject ? `${tool}: ${subject}` : `Running ${tool}`;
}

function planReasoningEffortFor(spec: CompiledOrchestratorSpec): ReasoningEffort | null | undefined {
  const supported = spec.profile.supportedReasoningEfforts;
  if (supported.includes("low")) return "low";
  if (supported.includes("minimal")) return "minimal";
  if (supported.includes("medium")) return "medium";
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
    timeoutMs: number;
    signal: AbortSignal;
  }): Promise<{ text: string; usage: TokenUsage | null; certainty: OrchestratorCertaintyMetrics | null }> {
    const v1Base = /\/v\d+[a-z0-9-]*$/i.test(params.endpoint.baseUrl.replace(/\/+$/, ""))
      ? params.endpoint.baseUrl.replace(/\/+$/, "")
      : `${params.endpoint.baseUrl.replace(/\/+$/, "")}/v1`;
    const url = `${v1Base}/chat/completions`;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(params.endpoint.apiKey ? { authorization: `Bearer ${params.endpoint.apiKey}` } : {}),
    };

    const postCompletion = async (opts: {
      maxTokens: number;
      useSchema: boolean;
      useTemplateKwargs: boolean;
      useLogprobs: boolean;
      useReasoningEffort: boolean;
      useCachePrompt: boolean;
      timeoutMs: number;
    }): Promise<Response> => {
      const body: Record<string, unknown> = {
        model: params.modelId,
        messages: [{ role: "user", content: params.prompt }],
        max_tokens: opts.maxTokens,
        ...(opts.useSchema && params.jsonSchema
          ? {
              response_format: {
                type: "json_schema",
                json_schema: { name: "orchestrator_wave", strict: true, schema: params.jsonSchema },
              },
            }
          : {}),
        ...(opts.useTemplateKwargs && params.endpoint.local
          ? { chat_template_kwargs: { enable_thinking: false } }
          : {}),
        ...(opts.useReasoningEffort && params.reasoningEffort && params.reasoningEffort !== "none"
          ? { reasoning_effort: params.reasoningEffort }
          : {}),
        ...(opts.useLogprobs && params.endpoint.local
          ? { logprobs: true, top_logprobs: 4 }
          : {}),
        ...(opts.useCachePrompt && params.endpoint.local
          ? { cache_prompt: true }
          : {}),
      };
      return this.doFetch()(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.any([params.signal, AbortSignal.timeout(opts.timeoutMs)]),
      });
    };

    const sendWithFallback = async (opts: {
      maxTokens: number;
      useSchema: boolean;
      useTemplateKwargs: boolean;
      useLogprobs: boolean;
      useReasoningEffort: boolean;
      useCachePrompt: boolean;
      timeoutMs: number;
    }): Promise<Response> => {
      let resp = await postCompletion(opts);
      if (
        (resp.status === 400 || resp.status === 422) &&
        (opts.useSchema || opts.useTemplateKwargs || opts.useLogprobs || opts.useReasoningEffort || opts.useCachePrompt)
      ) {
        // Drain body before retrying without provider-specific structured/thinking/logprobs/cache extensions.
        const errBody = await resp.text().catch(() => "");
        if (
          opts.useLogprobs &&
          !/logprob/i.test(errBody) &&
          ((opts.useTemplateKwargs || opts.useReasoningEffort) &&
            /chat_template_kwargs|enable_thinking|reasoning_effort/i.test(errBody) ||
            (opts.useCachePrompt && /cache_prompt/i.test(errBody)))
        ) {
          resp = await postCompletion({
            ...opts,
            useSchema: false,
            useTemplateKwargs: false,
            useReasoningEffort: false,
            useCachePrompt: /cache_prompt/i.test(errBody) ? false : opts.useCachePrompt,
          });
          if (resp.status === 400 || resp.status === 422) {
            await resp.text().catch(() => "");
            resp = await postCompletion({
              ...opts,
              useSchema: false,
              useTemplateKwargs: false,
              useLogprobs: false,
              useReasoningEffort: false,
              useCachePrompt: false,
            });
          }
        } else {
          resp = await postCompletion({
            ...opts,
            useSchema: false,
            useTemplateKwargs: false,
            useLogprobs: false,
            useReasoningEffort: false,
            useCachePrompt: false,
          });
        }
      }
      return resp;
    };

    const wantSchema = Boolean(params.jsonSchema);
    const wantTemplateKwargs = Boolean(params.suppressThinking && params.endpoint.local);
    const wantLogprobs = Boolean(params.requestLogprobs && params.endpoint.local);
    const wantReasoningEffort = Boolean(params.reasoningEffort && params.reasoningEffort !== "none");
    const wantCachePrompt = params.endpoint.local === true;

    const resp = await sendWithFallback({
      maxTokens: params.maxTokens,
      useSchema: wantSchema,
      useTemplateKwargs: wantTemplateKwargs,
      useLogprobs: wantLogprobs,
      useReasoningEffort: wantReasoningEffort,
      useCachePrompt: wantCachePrompt,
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

    const rawText = await resp.text();
    if (!resp.ok) {
      throw new Error(`Endpoint returned HTTP ${resp.status}: ${rawText.slice(0, 260)}`);
    }
    const initial = parseCompletionPayload(rawText);
    const initialUsage = initial.parsed ? parseDirectUsage(initial.parsed) : null;

    let effectiveChoice = initial.first;
    let effectiveContent = initial.content;
    let effectiveReasoning = initial.reasoningContent;
    let effectiveUsage = initialUsage;

    // One-shot recovery when a local thinking model burns its output budget before emitting final answer text
    // OR truncates a structured JSON schema completion at finish_reason="length".
    const finishReason = typeof effectiveChoice?.["finish_reason"] === "string" ? effectiveChoice["finish_reason"] : "";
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
      ((!effectiveContent.trim() && effectiveReasoning.trim().length > 0 && !params.suppressThinking && params.endpoint.local) ||
        truncatedSchemaJson) &&
      !params.signal.aborted
    ) {
      const retryMaxTokens = truncatedSchemaJson
        ? Math.min(12_288, Math.max(params.maxTokens + 2048, 8192))
        : Math.min(params.maxTokens, 4096);
      this.host.log?.(
        truncatedSchemaJson
          ? `orchestrator: model "${params.modelId}" truncated structured JSON at ${params.maxTokens} tokens; retrying once with max_tokens=${retryMaxTokens}.`
          : `orchestrator: model "${params.modelId}" exhausted reasoning budget; retrying once with enable_thinking=false.`,
      );
      const retryResp = await sendWithFallback({
        maxTokens: retryMaxTokens,
        useSchema: truncatedSchemaJson ? wantSchema : false,
        useTemplateKwargs: params.endpoint.local,
        useLogprobs: wantLogprobs,
        useReasoningEffort: false,
        useCachePrompt: wantCachePrompt,
        timeoutMs: Math.min(params.timeoutMs, 120_000),
      });
      if (retryResp.ok) {
        const retryRaw = await retryResp.text();
        try {
          const retried = parseCompletionPayload(retryRaw);
          if (retried.content.trim()) {
            effectiveChoice = retried.first;
            effectiveContent = retried.content;
            effectiveReasoning = "";
            effectiveUsage = (retried.parsed ? parseDirectUsage(retried.parsed) : null) ?? initialUsage;
          }
        } catch {
          // Fall through to report the original reasoning exhaustion error
        }
      } else {
        await retryResp.text().catch(() => "");
      }
    }

    if (!effectiveContent.trim()) {
      const hasReasoningOnly = effectiveReasoning.trim().length > 0;
      throw new Error(
        hasReasoningOnly
          ? `Model "${params.modelId}" exhausted its token budget inside reasoning before emitting a final response.`
          : `Model "${params.modelId}" returned an empty completion.`,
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
    disableWeb?: boolean;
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
    try {
      outcome = await runTurn(session, params.prompt, {
        timeoutMs: params.timeoutMs,
        signal: params.signal,
        subscribe: (sid, handler) => this.host.subscribe(sid, handler),
        ...(this.host.clock ? { clock: this.host.clock } : {}),
        label: params.label,
        kind: params.control ? "control" : "worker",
        ...(params.reasoningEffort !== undefined ? { reasoningEffort: params.reasoningEffort } : {}),
        ...(ignoreTurnIds && ignoreTurnIds.size > 0 ? { ignoreTurnIds } : {}),
        log: this.host.log,
        onNotification: (method, notif, control) => {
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
              const activity = summarizeToolActivity(item);
              if (method === "item/completed" && toolTraceById.size < 20) {
                const rawOut = typeof item["output"] === "string" ? item["output"].replace(/\s+/g, " ").trim() : "";
                const outSnippet = rawOut ? ` => ${rawOut.slice(0, 180)}` : "";
                toolTraceById.set(itemId, `${activity}${outSnippet}`);
              } else if (!toolTraceById.has(itemId) && toolTraceById.size < 20) {
                toolTraceById.set(itemId, activity);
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
              if (changed.length > 0 && toolTraceById.size < 20) {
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
      if (!keepWarm) {
        if (warmKey) this.warmSessions.delete(warmKey);
        await this.cleanupSessionNow(session.sessionId, params.control);
      }
    }

    // For control planning calls, if the final message has no JSON object but an earlier agentMessage did,
    // combine them so multi-message CLI leads don't lose their JSON decision to trailing prose.
    let finalText = outcome.text;
    if (params.control && agentMessages.length > 1 && !finalText.includes("{")) {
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
    const planJsonSchema =
      req.kind === "plan" && req.expectJsonSchema
        ? (req.jsonSchema ??
          (req.executors && req.executors.length > 0
            ? buildOrchestratorWaveJsonSchema(req.executors)
            : (ORCHESTRATOR_WAVE_JSON_SCHEMA as unknown as Record<string, unknown>)))
        : null;

    const direct = this.host.getDirectOpenAiEndpoint(req.orchestrator.providerId, req.orchestrator.accountId);
    if (direct) {
      const isPlan = req.kind === "plan";
      const startedAtMs = Date.now();
      const result = await this.directChatCompletion({
        endpoint: direct,
        modelId: req.orchestrator.modelId,
        prompt: req.prompt,
        maxTokens: isPlan ? 6144 : 10240,
        jsonSchema: planJsonSchema,
        suppressThinking: isPlan,
        timeoutMs: req.timeoutMs,
        signal: req.signal,
      });
      if (result.usage) {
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

    const res = await this.runSessionTurn({
      providerId: req.orchestrator.providerId,
      accountId: req.orchestrator.accountId,
      modelId: req.orchestrator.modelId,
      title: `Orchestrator ${req.kind}`,
      control: true,
      mode: "pure-inference",
      workspaceAccess: "read-only",
      jsonSchema: planJsonSchema,
      disableWeb: true,
      prompt: req.prompt,
      reasoningEffort: req.kind === "plan" ? planReasoningEffortFor(req.orchestrator) : req.orchestrator.reasoningEffort,
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      label: `orchestrator (${req.kind})`,
    });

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
        return { status: "failed", text: "", usage: null, toolCalls: 1, error: `Visual endpoint HTTP ${resp.status}: ${detail}` };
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
      return {
        status: "failed",
        text: "",
        usage: null,
        toolCalls: 0,
        error: err instanceof Error ? err.message : String(err),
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
        try {
          const supportedEfforts = req.executor.profile.supportedReasoningEfforts;
          const effectiveReasoningEffort: ReasoningEffort | null =
            req.executor.reasoningEffort !== null && req.executor.reasoningEffort !== undefined
              ? req.executor.reasoningEffort
              : direct.local && req.executor.profile.supportsReasoning
                ? supportedEfforts.includes("medium")
                  ? "medium"
                  : supportedEfforts.includes("low")
                    ? "low"
                    : null
                : null;
          const suppressThinking = !req.executor.profile.supportsReasoning || effectiveReasoningEffort === "none";
          const ctxTokens = req.executor.profile.contextWindowTokens;
          const maxTokens =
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
          const startedAtMs = Date.now();
          const res = await this.directChatCompletion({
            endpoint: direct,
            modelId: req.executor.modelId,
            prompt: req.prompt,
            maxTokens,
            jsonSchema: req.expectJsonSchema ?? null,
            suppressThinking,
            reasoningEffort: effectiveReasoningEffort,
            requestLogprobs: direct.local === true,
            timeoutMs: req.timeoutMs,
            signal: req.signal,
          });
          if (res.usage) {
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
            return { status: "cancelled", text: "", usage: null, toolCalls: 0, error: "Cancelled." };
          }
          return {
            status: "failed",
            text: "",
            usage: null,
            toolCalls: 0,
            error: err instanceof Error ? err.message : String(err),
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
