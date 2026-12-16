import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import type { ServeExit, ServeTarget } from "../mspHost.js";
import type { ApprovalMode, CommandConnection, ReasoningEffort } from "../sessions.js";
import {
  CanonicalSessionRuntime,
  type CanonicalSessionState,
  type CanonicalTurnContext,
} from "./canonicalRuntime.js";
import {
  defaultSpawnStdio,
  type SpawnStdioFn,
  type SpawnedStdioProcess,
} from "./jsonRpcStdio.js";
import { isProtectedProjectPath, killProcessTree } from "./processTree.js";
import {
  CLAUDE_CAPABILITIES,
  type AgentHost,
  type AgentHostStartResult,
  type ProviderCapabilities,
  type SessionExecutionPolicy,
  type SessionJournal,
} from "./types.js";

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

interface SessionProcessState {
  child: SpawnedStdioProcess;
  stdoutBuffer: string;
  stderrTail: string[];
  sawProtocolEvent: boolean;
  spawnedEffort: string | null;
  settingsFilePath: string | null;
  mcpConfigFilePath: string | null;
  activeTurn: {
    turnId: string;
    startedAtMs: number;
    messageItemId: string | null;
    reasoningItemId: string | null;
    blockItems: Map<number, { kind: "text" | "thinking" | "tool"; itemId: string; toolId?: string; toolName?: string; inputJson: string }>;
    toolUseItems: Map<string, string>;
    resolve: () => void;
    reject: (err: Error) => void;
  } | null;
}

function addBooleanFlagOnce(args: string[], flag: string): void {
  if (!args.includes(flag)) {
    args.push(flag);
  }
}

function writeClaudeSettingsTempFile(sessionId: string, patch: Record<string, unknown>, existingArgs: readonly string[]): string {
  let merged: Record<string, unknown> = { ...patch };
  for (let i = 0; i < existingArgs.length; i += 1) {
    const arg = existingArgs[i]!;
    const raw =
      arg === "--settings" && i + 1 < existingArgs.length
        ? existingArgs[i + 1]!
        : arg.startsWith("--settings=")
          ? arg.slice("--settings=".length)
          : null;
    if (raw && raw.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          merged = { ...(parsed as Record<string, unknown>), ...patch };
        }
      } catch {
        /* ignore invalid inline JSON */
      }
      break;
    }
  }
  const filePath = join(tmpdir(), `ancilla-claude-settings-${sessionId.slice(0, 12)}-${randomUUID().slice(0, 8)}.json`);
  writeFileSync(filePath, JSON.stringify(merged), { encoding: "utf8", mode: 0o600 });
  try {
    if (process.platform !== "win32") chmodSync(filePath, 0o600);
  } catch {
    /* ignore */
  }
  return filePath;
}

function writeClaudeMcpConfigTempFile(sessionId: string, mcpUrl: string, mcpToken: string): string {
  const payload = {
    mcpServers: {
      "ancilla-assistant": {
        type: "http",
        url: mcpUrl,
        headers: {
          Authorization: `Bearer ${mcpToken}`,
        },
      },
    },
  };
  const filePath = join(tmpdir(), `ancilla-claude-mcp-${sessionId.slice(0, 12)}-${randomUUID().slice(0, 8)}.json`);
  writeFileSync(filePath, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
  try {
    if (process.platform !== "win32") chmodSync(filePath, 0o600);
  } catch {
    /* ignore */
  }
  return filePath;
}

function safeUnlinkFile(path: string | null | undefined): void {
  if (!path) return;
  try {
    unlinkSync(path);
  } catch {
    /* ignore */
  }
}

export interface ClaudeCliStreamHostOptions {
  spawnFn?: SpawnStdioFn;
  journal?: SessionJournal;
  onStderr?: (chunk: string) => void;
  initTimeoutMs?: number;
  platform?: NodeJS.Platform;
}

const CLAUDE_CLI_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const CLAUDE_CATALOG_TTL_MS = 5 * 60_000;
const CLAUDE_READ_ONLY_TOOLS = new Set(["read", "glob", "grep", "ls", "listdir", "list_dir", "view", "notebookread"]);
const CLAUDE_PURE_INFERENCE_DISALLOWED = [
  "Bash", "PowerShell", "Edit", "Write", "NotebookEdit",
  "Read", "Glob", "Grep", "LS", "WebFetch", "WebSearch", "Task", "Agent",
] as const;
const CLAUDE_READ_ONLY_DISALLOWED = [
  "Edit", "Write", "NotebookEdit", "Bash", "PowerShell", "WebFetch", "WebSearch",
] as const;
const OPTIONAL_CLAUDE_POLICY_FLAGS = [
  "--restricted",
  "--permission-prompts",
  "--effort",
  "--json-schema",
  "--mcp-config",
  "--strict-mcp-config",
  "--disable-slash-commands",
  "--no-session-persistence",
  "--tools",
] as const;
const VALUE_TAKING_OPTIONAL_FLAGS = new Set(["--permission-prompts", "--effort", "--json-schema", "--mcp-config", "--tools"]);
const CLI_FLAG_ERROR_RE = /unknown\s+option|unrecognized\s+(?:option|argument|flag)|invalid\s+option|unexpected\s+(?:argument|option|flag)/i;

function detectRejectedCliFlags(stderrText: string): string[] {
  if (!stderrText.trim()) return [];
  const rejected = new Set<string>();
  const lines = stderrText.split(/\r?\n/);
  const fullMatchesError = CLI_FLAG_ERROR_RE.test(stderrText);
  for (const flag of OPTIONAL_CLAUDE_POLICY_FLAGS) {
    const lineHit = lines.some((l) => CLI_FLAG_ERROR_RE.test(l) && l.includes(flag));
    if (lineHit || (fullMatchesError && stderrText.includes(flag))) {
      rejected.add(flag);
    }
  }
  return [...rejected];
}

function stripUnsupportedCliFlags(args: string[], unsupported: ReadonlySet<string>): void {
  if (unsupported.size === 0) return;
  for (let i = 0; i < args.length; ) {
    const arg = args[i]!;
    const matchedFlag = [...unsupported].find((f) => arg === f || arg.startsWith(`${f}=`));
    if (!matchedFlag) {
      i += 1;
      continue;
    }
    const takesValue = VALUE_TAKING_OPTIONAL_FLAGS.has(matchedFlag);
    if (arg === matchedFlag && takesValue && i + 1 < args.length) {
      args.splice(i, 2);
    } else {
      args.splice(i, 1);
    }
  }
}

function isWslServeTarget(target: ServeTarget, platform: NodeJS.Platform): boolean {
  return platform === "win32" && /(?:^|[\\/])wsl(?:\.exe)?$/i.test(target.command);
}

function isCmdServeTarget(target: ServeTarget, platform: NodeJS.Platform): boolean {
  if (platform !== "win32") return false;
  return /(?:^|[\\/])cmd(?:\.exe)?$/i.test(target.command) || /\.(?:cmd|bat)$/i.test(target.command);
}

function injectWslWorkingDirectory(args: string[], workspaceRoot: string): void {
  if (!workspaceRoot.startsWith("/") || args.includes("--cd")) return;
  const dashDashIdx = args.indexOf("--");
  if (dashDashIdx >= 0) {
    args.splice(dashDashIdx, 0, "--cd", workspaceRoot);
    return;
  }
  const cmdIdx = args.findIndex((a) => /(?:^|\/)claude$/i.test(a));
  if (cmdIdx >= 0) {
    args.splice(cmdIdx, 0, "--cd", workspaceRoot);
  }
}

function isLexicallyWithin(target: string, root: string, sepChar: string): boolean {
  const prefix = root.endsWith(sepChar) ? root : `${root}${sepChar}`;
  return target === root || target.startsWith(prefix);
}

function resolveRealpathOrAncestor(target: string, pathApi: typeof posix | typeof import("node:path")): string | null {
  try {
    return realpathSync(target);
  } catch {
    let cursor = target;
    const tail: string[] = [];
    for (let depth = 0; depth < 64; depth += 1) {
      const parent = pathApi.dirname(cursor);
      if (parent === cursor) break;
      tail.unshift(pathApi.basename(cursor));
      cursor = parent;
      try {
        const realBase = realpathSync(cursor);
        return pathApi.resolve(realBase, ...tail);
      } catch {
        continue;
      }
    }
    return null;
  }
}

function isReadOnlyPathAllowed(
  session: CanonicalSessionState,
  rawPath: string,
  hostPlatform: NodeJS.Platform,
): { allow: boolean; reason?: string } {
  const wsRoot = session.workspaceRoot;
  if (!wsRoot) return { allow: true };
  const usePosix = wsRoot.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(wsRoot);
  const pathApi = usePosix ? posix : { resolve, relative, isAbsolute, sep, dirname, basename };
  const sepChar = usePosix ? "/" : sep;
  const root = pathApi.resolve(wsRoot);
  const resolvedTarget = pathApi.isAbsolute(rawPath) ? pathApi.resolve(rawPath) : pathApi.resolve(root, rawPath);
  const relToRoot = pathApi.relative(root, resolvedTarget);
  const lexicallyInRoot = relToRoot !== ".." && !relToRoot.startsWith(`..${sepChar}`) && !pathApi.isAbsolute(relToRoot);

  if (lexicallyInRoot && relToRoot.length > 0) {
    const protectedReason = isProtectedProjectPath(relToRoot);
    if (protectedReason) {
      return { allow: false, reason: `Read access blocked on protected path (${protectedReason}).` };
    }
  }

  const allowedRoots = session.sessionPolicy?.allowedReadOnlyLinkRoots ?? [];
  const maskDir = session.sessionPolicy?.maskDataDir;
  const resolvedMask = maskDir ? pathApi.resolve(maskDir) : null;
  if (resolvedMask && isLexicallyWithin(resolvedTarget, resolvedMask, sepChar)) {
    return { allow: false, reason: "Read access blocked on restricted Ancilla data directory." };
  }

  const lexicallyAllowed =
    lexicallyInRoot ||
    allowedRoots.some((allowed) => isLexicallyWithin(resolvedTarget, pathApi.resolve(allowed), sepChar));
  if (!lexicallyAllowed) {
    return { allow: false, reason: `Path "${rawPath}" is outside workspace "${root}".` };
  }

  // On host platforms matching the path semantics, also inspect realpath/symlinks.
  const canInspectFs = !(hostPlatform === "win32" && usePosix);
  if (canInspectFs) {
    const realRoot = resolveRealpathOrAncestor(root, pathApi as typeof posix) ?? root;
    const realTarget = resolveRealpathOrAncestor(resolvedTarget, pathApi as typeof posix);
    if (realTarget) {
      if (resolvedMask) {
        const realMask = resolveRealpathOrAncestor(resolvedMask, pathApi as typeof posix) ?? resolvedMask;
        if (isLexicallyWithin(realTarget, realMask, sepChar)) {
          return { allow: false, reason: "Read access blocked on restricted Ancilla data directory." };
        }
      }
      const realAllowed =
        isLexicallyWithin(realTarget, realRoot, sepChar) ||
        allowedRoots.some((allowed) => {
          const realAllowedRoot = resolveRealpathOrAncestor(pathApi.resolve(allowed), pathApi as typeof posix) ?? pathApi.resolve(allowed);
          return isLexicallyWithin(realTarget, realAllowedRoot, sepChar);
        });
      if (!realAllowed) {
        return { allow: false, reason: `Path "${rawPath}" resolves via symlink outside allowed roots.` };
      }
      const relRealRoot = pathApi.relative(realRoot, realTarget);
      if (relRealRoot && !relRealRoot.startsWith("..") && !pathApi.isAbsolute(relRealRoot)) {
        const protectedRealReason = isProtectedProjectPath(relRealRoot);
        if (protectedRealReason) {
          return { allow: false, reason: `Read access blocked on protected path (${protectedRealReason}).` };
        }
      }
    }
    try {
      const info = lstatSync(resolvedTarget);
      if (info.isSymbolicLink() && !realTarget) {
        return { allow: false, reason: `Symlink "${rawPath}" could not be verified inside workspace.` };
      }
    } catch {
      /* path may be virtual/non-existent in Glob/Grep or unit tests */
    }
  }

  return { allow: true };
}

function upsertCliFlag(args: string[], flag: string, value: string | null): void {
  const prefix = `${flag}=`;
  for (let i = args.length - 1; i >= 0; i -= 1) {
    const arg = args[i]!;
    if (arg === flag) {
      args.splice(i, i + 1 < args.length ? 2 : 1);
    } else if (arg.startsWith(prefix)) {
      args.splice(i, 1);
    }
  }
  if (value !== null) {
    args.push(flag, value);
  }
}

function upsertClaudeSettings(args: string[], patch: Record<string, unknown>): void {
  let existingRaw: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--settings" && i + 1 < args.length) {
      existingRaw = args[i + 1]!;
      break;
    }
    if (arg.startsWith("--settings=")) {
      existingRaw = arg.slice("--settings=".length);
      break;
    }
  }
  if (existingRaw && existingRaw.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(existingRaw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        upsertCliFlag(args, "--settings", JSON.stringify({ ...(parsed as Record<string, unknown>), ...patch }));
        return;
      }
    } catch {
      /* fall through to appending JSON settings */
    }
  }
  args.push("--settings", JSON.stringify(patch));
}

function resolveClaudeEffortState(effort: string | null | undefined): {
  spawnedEffort: string | null;
  cliEffort: string | null;
  disableThinking: boolean;
} {
  if (effort === "none") {
    return { spawnedEffort: "none", cliEffort: null, disableThinking: true };
  }
  if (!effort) {
    return { spawnedEffort: null, cliEffort: null, disableThinking: false };
  }
  if (effort === "minimal") {
    return { spawnedEffort: "low", cliEffort: "low", disableThinking: false };
  }
  if (effort === "ultra") {
    return { spawnedEffort: "max", cliEffort: "max", disableThinking: false };
  }
  if (CLAUDE_CLI_EFFORTS.has(effort)) {
    return { spawnedEffort: effort, cliEffort: effort, disableThinking: false };
  }
  return { spawnedEffort: null, cliEffort: null, disableThinking: false };
}

function normalizeClaudeToolName(name: string): string {
  switch (name) {
    case "Bash":
      return "shell";
    case "WebSearch":
      return "web_search";
    case "WebFetch":
      return "web_fetch";
    case "Edit":
    case "MultiEdit":
    case "Write":
      return "edit_file";
    default:
      return name;
  }
}

/**
 * Anthropic Claude Code CLI host over official `stream-json` + `--permission-prompt-tool stdio`.
 * Uses the user's locally installed `claude` binary and official `claude auth login` state;
 * never reads or extracts OAuth credentials from `~/.claude`.
 */
export class ClaudeCliStreamHost implements AgentHost {
  readonly providerId = "claude" as const;
  readonly capabilities: ProviderCapabilities = CLAUDE_CAPABILITIES;
  private readonly spawnFn: SpawnStdioFn;
  private readonly onStderr: (chunk: string) => void;
  private readonly initTimeoutMs: number;
  private readonly hostPlatform: NodeJS.Platform;
  private readonly runtime: CanonicalSessionRuntime;
  private readonly processes = new Map<string, SessionProcessState>();
  private readonly pendingForkFrom = new Map<string, string>();
  private readonly resolvedModelMap = new Map<string, string>();
  private readonly unsupportedFlags = new Set<string>();
  private readonly stderrTail: string[] = [];
  private readonly exitHandlers: ((exit: ServeExit) => void)[] = [];
  private cachedCatalog: { models: Record<string, unknown>[]; source: string; fetchedAtMs: number } | null = null;
  private catalogInFlight: Promise<{ models: Record<string, unknown>[]; source?: string } | null> | null = null;
  private detectedVersion: string | null = null;
  private closed = false;

  constructor(
    private readonly target: ServeTarget,
    options: ClaudeCliStreamHostOptions = {},
  ) {
    this.hostPlatform = options.platform ?? process.platform;
    this.spawnFn =
      options.spawnFn ??
      ((spawnTarget) => defaultSpawnStdio(spawnTarget, { detached: this.hostPlatform !== "win32" }));
    this.onStderr = options.onStderr ?? (() => {});
    this.initTimeoutMs = options.initTimeoutMs ?? 6_000;
    this.runtime = new CanonicalSessionRuntime({
      providerId: this.providerId,
      capabilities: this.capabilities,
      journal: options.journal,
      onStartSession: async (opts) => ({
        externalSessionId: null,
        modelId: opts.modelId,
      }),
      onResumeSession: async (session) => ({
        externalSessionId: session.externalSessionId,
        modelId: session.modelId,
      }),
      onRunTurn: (ctx) => this.handleRunTurn(ctx),
      onInterruptTurn: (session) => this.handleInterruptTurn(session),
      onListModels: () => this.handleListModels(),
      onSetModel: (session, modelId) => this.handleSetModel(session, modelId),
      onSetApprovalMode: (session, mode) => this.handleSetApprovalMode(session, mode),
      onSetReasoningEffort: (session, effort) => this.handleSetReasoningEffort(session, effort),
      onCompactSession: (session) => this.handleCompactSession(session),
      onForkSession: (source, newSessionId) => this.handleForkSession(source, newSessionId),
    });
  }

  get connection(): CommandConnection {
    return this.runtime;
  }

  get recentStderr(): string {
    return this.stderrTail.join("\n").trim();
  }

  onExit(handler: (exit: ServeExit) => void): void {
    this.exitHandlers.push(handler);
  }

  async start(_clientVersion: string): Promise<AgentHostStartResult> {
    if (this.closed) {
      throw new Error("Claude host is closed.");
    }
    return {
      initializeResult: {
        serverInfo: {
          name: "claude-stream-json",
          version: this.detectedVersion ?? "cli",
        },
      },
      fingerprintWarning: null,
    };
  }

  async close(): Promise<ServeExit> {
    this.closed = true;
    const exits: Promise<void>[] = [];
    for (const [sessionId, proc] of this.processes) {
      this.processes.delete(sessionId);
      if (proc.activeTurn) {
        proc.activeTurn.reject(new Error("Claude host closed."));
        proc.activeTurn = null;
      }
      exits.push(this.terminateProcTree(proc));
    }
    await Promise.allSettled(exits);
    return { code: 0, signal: null };
  }

  forgetSession(sessionId: string): void {
    this.pendingForkFrom.delete(sessionId);
    this.recycleProcess(sessionId);
    this.runtime.forgetSession(sessionId);
  }

  async forgetSessionAsync(sessionId: string): Promise<void> {
    this.pendingForkFrom.delete(sessionId);
    const proc = this.processes.get(sessionId);
    if (proc) {
      this.processes.delete(sessionId);
      if (proc.activeTurn) {
        proc.activeTurn.reject(new Error("Claude session forgotten."));
        proc.activeTurn = null;
      }
      await this.terminateProcTree(proc);
    }
    this.runtime.forgetSession(sessionId);
  }

  private async terminateProcTree(proc: SessionProcessState): Promise<void> {
    try {
      proc.child.stdin.end();
    } catch {
      /* ignore */
    }
    try {
      await killProcessTree(proc.child, { detached: process.platform !== "win32" });
    } finally {
      safeUnlinkFile(proc.settingsFilePath);
      proc.settingsFilePath = null;
      safeUnlinkFile(proc.mcpConfigFilePath);
      proc.mcpConfigFilePath = null;
    }
  }

  // ------------------------------------------------------------------ Live Model Discovery

  private buildProbeArgs(): string[] {
    const args = [...this.target.args];
    if (!args.includes("-p") && !args.includes("--print")) {
      args.unshift("-p");
    }
    if (!args.includes("--input-format")) {
      args.push("--input-format", "stream-json");
    }
    if (!args.includes("--output-format")) {
      args.push("--output-format", "stream-json");
    }
    if (!args.includes("--verbose")) {
      args.push("--verbose");
    }
    return args;
  }

  private async handleListModels(): Promise<{ models: Record<string, unknown>[]; source?: string } | null> {
    if (this.cachedCatalog && Date.now() - this.cachedCatalog.fetchedAtMs < CLAUDE_CATALOG_TTL_MS) {
      return { models: this.cachedCatalog.models, source: this.cachedCatalog.source };
    }
    if (this.catalogInFlight) {
      return this.catalogInFlight;
    }
    const task = this.probeLiveCatalog().finally(() => {
      this.catalogInFlight = null;
    });
    this.catalogInFlight = task;
    return task;
  }

  private async probeLiveCatalog(): Promise<{ models: Record<string, unknown>[]; source?: string } | null> {
    if (this.closed) {
      return null;
    }
    let child: SpawnedStdioProcess;
    try {
      child = this.spawnFn({
        command: this.target.command,
        args: this.buildProbeArgs(),
        cwd: this.target.cwd,
        env: this.target.env,
      });
    } catch {
      return null;
    }

    const requestId = `init_${randomUUID()}`;
    return new Promise((resolve) => {
      let settled = false;
      let stdoutBuf = "";
      const finish = (result: { models: Record<string, unknown>[]; source?: string } | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          child.stdin.end();
          child.kill("SIGTERM");
        } catch {
          /* ignore */
        }
        resolve(result);
      };

      const timer = setTimeout(() => finish(null), this.initTimeoutMs);

      const handleLine = (line: string) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return;
        }
        const msg = asRecord(parsed);
        if (!msg || msg["type"] !== "control_response") {
          return;
        }
        const resp = asRecord(msg["response"]);
        if (resp?.["request_id"] && resp["request_id"] !== requestId) {
          return;
        }
        const payload = asRecord(resp?.["response"]) ?? resp;
        const version = str(payload?.["claude_code_version"]);
        if (version) {
          this.detectedVersion = version;
        }
        const rawModels = Array.isArray(payload?.["models"]) ? payload["models"] : [];
        if (rawModels.length === 0) {
          finish(null);
          return;
        }

        let defaultResolved: string | null = null;
        let defaultEntry: Record<string, unknown> | null = null;
        const concreteEntries: Record<string, unknown>[] = [];
        for (const item of rawModels) {
          const entry = asRecord(item);
          if (!entry) continue;
          const val = str(entry["value"]) ?? str(entry["modelId"]) ?? str(entry["id"]);
          if (!val) continue;
          if (val === "default") {
            defaultEntry = entry;
            defaultResolved = str(entry["resolvedModel"]);
          } else {
            concreteEntries.push(entry);
          }
        }

        const models: Record<string, unknown>[] = [];
        this.resolvedModelMap.clear();
        let matchedDefault = false;

        for (const entry of concreteEntries) {
          const id = str(entry["value"]) ?? str(entry["modelId"]) ?? str(entry["id"]);
          if (!id) continue;
          const resolved = str(entry["resolvedModel"]);
          if (resolved && !this.resolvedModelMap.has(resolved)) {
            this.resolvedModelMap.set(resolved, id);
          }
          const displayLabel = str(entry["displayName"]) ?? str(entry["displayLabel"]) ?? id;
          const description = str(entry["description"]) ?? "";
          const rawEfforts = Array.isArray(entry["supportedEffortLevels"])
            ? entry["supportedEffortLevels"]
            : Array.isArray(entry["supportedReasoningEfforts"])
              ? entry["supportedReasoningEfforts"]
              : [];
          const efforts: string[] = [];
          if (entry["supportsThinkingOff"] === true) {
            efforts.push("none");
          }
          for (const eff of rawEfforts) {
            if (typeof eff === "string" && eff.length > 0 && !efforts.includes(eff)) {
              efforts.push(eff);
            }
          }
          const contextLimit =
            num(entry["contextWindow"]) ??
            num(entry["contextWindowTokens"]) ??
            num(entry["contextLimit"]) ??
            (id.includes("[1m]") || /\b1M context\b/i.test(description) ? 1_000_000 : null);
          const isDefault = Boolean(
            entry["isDefault"] === true ||
              (defaultResolved && (id === defaultResolved || resolved === defaultResolved)),
          );
          if (isDefault) {
            matchedDefault = true;
          }
          models.push({
            modelId: id,
            displayLabel,
            description,
            providerId: this.providerId,
            isDefault,
            ...(contextLimit !== null ? { contextLimit, contextWindowTokens: contextLimit } : {}),
            ...(efforts.length > 0 ? { variants: efforts, supportedReasoningEfforts: efforts } : {}),
          });
        }

        if (defaultResolved && !matchedDefault) {
          const desc = str(defaultEntry?.["description"]) ?? "";
          models.unshift({
            modelId: defaultResolved,
            displayLabel: defaultResolved,
            description: desc,
            providerId: this.providerId,
            isDefault: true,
          });
        }

        if (models.length === 0) {
          finish(null);
          return;
        }

        const account = asRecord(payload?.["account"]);
        const tokenSource = str(account?.["tokenSource"]);
        const hasAmbientKey = Boolean(this.target.env?.["ANTHROPIC_API_KEY"]);
        const source =
          (tokenSource && tokenSource !== "none") || hasAmbientKey ? "providerCatalog" : "bundledCatalog";
        if (source === "providerCatalog") {
          this.cachedCatalog = { models, source, fetchedAtMs: Date.now() };
        }
        finish({ models, source });
      };

      child.stdout.on("data", (chunk: Buffer | string) => {
        stdoutBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        let idx = stdoutBuf.indexOf("\n");
        while (idx >= 0) {
          const line = stdoutBuf.slice(0, idx).replace(/\r$/, "").trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (line.length > 0) {
            handleLine(line);
          }
          idx = stdoutBuf.indexOf("\n");
        }
      });
      child.on("error", () => finish(null));
      child.on("exit", () => {
        if (stdoutBuf.trim().length > 0) {
          handleLine(stdoutBuf.trim());
          stdoutBuf = "";
        }
        finish(null);
      });

      try {
        const initFrame = {
          type: "control_request",
          request_id: requestId,
          request: { subtype: "initialize" },
        };
        child.stdin.write(`${JSON.stringify(initFrame)}\n`, "utf8");
      } catch {
        finish(null);
      }
    });
  }

  // ------------------------------------------------------------------ Session Process Lifecycle

  private ensureProcess(session: CanonicalSessionState, turnEffort?: ReasoningEffort | null): SessionProcessState {
    const effectiveEffort = turnEffort !== undefined ? turnEffort : session.reasoningEffort;
    const effortState = resolveClaudeEffortState(effectiveEffort);
    const existing = this.processes.get(session.sessionId);
    if (existing) {
      if (!existing.activeTurn && existing.spawnedEffort !== effortState.spawnedEffort) {
        this.recycleProcess(session.sessionId);
      } else {
        return existing;
      }
    }

    const args = [...this.target.args];
    const isWsl = isWslServeTarget(this.target, this.hostPlatform);
    const isCmd = isCmdServeTarget(this.target, this.hostPlatform);
    if (isWsl && session.workspaceRoot) {
      injectWslWorkingDirectory(args, session.workspaceRoot);
    }

    const forkSource = this.pendingForkFrom.get(session.sessionId);
    if (forkSource) {
      this.pendingForkFrom.delete(session.sessionId);
      args.push("--resume", forkSource, "--fork-session");
    } else if (session.externalSessionId) {
      args.push("--resume", session.externalSessionId);
    }
    if (session.modelId) {
      upsertCliFlag(args, "--model", session.modelId);
    }
    upsertCliFlag(args, "--effort", effortState.cliEffort);

    const policy: SessionExecutionPolicy | undefined = session.sessionPolicy;
    let settingsFilePath: string | null = null;
    let mcpConfigFilePath: string | null = null;
    let deferredDisallowed: string[] | null = null;
    if (policy) {
      addBooleanFlagOnce(args, "--no-session-persistence");
      addBooleanFlagOnce(args, "--strict-mcp-config");
      addBooleanFlagOnce(args, "--disable-slash-commands");
      if (policy.mode === "pure-inference") {
        upsertCliFlag(args, "--permission-mode", null);
        if (isCmd) {
          upsertCliFlag(args, "--tools", null);
          deferredDisallowed = [...CLAUDE_PURE_INFERENCE_DISALLOWED];
        } else {
          upsertCliFlag(args, "--tools", "");
        }
        upsertCliFlag(args, "--permission-prompts", "none");
      } else if (policy.mode === "read-only") {
        upsertCliFlag(args, "--permission-mode", null);
        addBooleanFlagOnce(args, "--restricted");
        if (isCmd) {
          deferredDisallowed = [...CLAUDE_READ_ONLY_DISALLOWED];
        } else {
          upsertCliFlag(args, "--disallowedTools", CLAUDE_READ_ONLY_DISALLOWED.join(","));
        }
      } else if (policy.disableWeb !== false) {
        if (isCmd) {
          deferredDisallowed = ["WebFetch", "WebSearch"];
        } else {
          upsertCliFlag(args, "--disallowedTools", "WebFetch,WebSearch");
        }
      }
      const settingsPatch: Record<string, unknown> = {
        ...(effortState.disableThinking ? { alwaysThinkingEnabled: false } : {}),
        ...(policy.mode === "workspace-write" && this.hostPlatform !== "win32"
          ? {
              sandbox: {
                enabled: true,
                autoAllowBashIfSandboxed: false,
                network: { allowedDomains: [] },
              },
            }
          : {}),
      };
      if (Object.keys(settingsPatch).length > 0) {
        if (isWsl) {
          upsertClaudeSettings(args, settingsPatch);
        } else {
          settingsFilePath = writeClaudeSettingsTempFile(session.sessionId, settingsPatch, args);
          upsertCliFlag(args, "--settings", settingsFilePath);
        }
      }
      if (policy.jsonSchema && this.hostPlatform !== "win32") {
        upsertCliFlag(args, "--json-schema", JSON.stringify(policy.jsonSchema));
      }
    } else if (effortState.disableThinking) {
      upsertClaudeSettings(args, { alwaysThinkingEnabled: false });
    }

    if (!policy && session.approvalMode === "allowAll") {
      upsertCliFlag(args, "--permission-mode", "bypassPermissions");
    }

    const mcpUrl = str(this.target.env?.["ANCILLA_ASSISTANT_MCP_URL"]);
    const mcpToken = str(this.target.env?.["ANCILLA_ASSISTANT_MCP_TOKEN"]);
    const allowAssistantMcp =
      Boolean(mcpUrl && mcpToken) &&
      (!policy || (policy.mode === "workspace-write" && !policy.disableNetwork)) &&
      !args.includes("--mcp-config") &&
      !args.some((a) => a.startsWith("--mcp-config="));
    if (allowAssistantMcp && !this.unsupportedFlags.has("--mcp-config")) {
      if (isWsl) {
        upsertCliFlag(
          args,
          "--mcp-config",
          JSON.stringify({
            mcpServers: {
              "ancilla-assistant": {
                type: "http",
                url: mcpUrl,
                headers: { Authorization: `Bearer ${mcpToken}` },
              },
            },
          }),
        );
      } else {
        mcpConfigFilePath = writeClaudeMcpConfigTempFile(session.sessionId, mcpUrl!, mcpToken!);
        upsertCliFlag(args, "--mcp-config", mcpConfigFilePath);
      }
    }

    stripUnsupportedCliFlags(args, this.unsupportedFlags);
    if (deferredDisallowed && deferredDisallowed.length > 0) {
      args.push("--disallowedTools", ...deferredDisallowed);
    }

    const spawnCwd = isWsl ? this.target.cwd : (session.workspaceRoot || this.target.cwd);
    const child = this.spawnFn({
      command: this.target.command,
      args,
      cwd: spawnCwd,
      env: this.target.env,
    });

    const proc: SessionProcessState = {
      child,
      stdoutBuffer: "",
      stderrTail: [],
      sawProtocolEvent: false,
      spawnedEffort: effortState.spawnedEffort,
      settingsFilePath,
      mcpConfigFilePath,
      activeTurn: null,
    };
    this.processes.set(session.sessionId, proc);

    child.stdout.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      proc.stdoutBuffer += text;
      let idx = proc.stdoutBuffer.indexOf("\n");
      while (idx >= 0) {
        const line = proc.stdoutBuffer.slice(0, idx).replace(/\r$/, "");
        proc.stdoutBuffer = proc.stdoutBuffer.slice(idx + 1);
        if (line.trim().length > 0) {
          this.processLine(session, proc, line);
        }
        idx = proc.stdoutBuffer.indexOf("\n");
      }
    });

    child.stderr.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
      proc.stderrTail.push(...lines);
      if (proc.stderrTail.length > 32) {
        proc.stderrTail.splice(0, proc.stderrTail.length - 32);
      }
      this.rememberStderr(text);
      this.onStderr(text);
    });

    child.on("error", (err) => {
      proc.stderrTail.push(err.message);
      this.rememberStderr(err.message);
      this.processes.delete(session.sessionId);
      safeUnlinkFile(proc.settingsFilePath);
      proc.settingsFilePath = null;
      safeUnlinkFile(proc.mcpConfigFilePath);
      proc.mcpConfigFilePath = null;
      if (proc.activeTurn) {
        const active = proc.activeTurn;
        proc.activeTurn = null;
        active.reject(err);
      }
    });

    child.on("exit", (code, signal) => {
      if (proc.stdoutBuffer.trim().length > 0) {
        this.processLine(session, proc, proc.stdoutBuffer);
        proc.stdoutBuffer = "";
      }
      this.processes.delete(session.sessionId);
      safeUnlinkFile(proc.settingsFilePath);
      proc.settingsFilePath = null;
      safeUnlinkFile(proc.mcpConfigFilePath);
      proc.mcpConfigFilePath = null;
      if (proc.activeTurn) {
        const active = proc.activeTurn;
        proc.activeTurn = null;
        if (code === 0) {
          active.resolve();
        } else {
          const tail = proc.stderrTail.join("\n").trim() || this.recentStderr;
          active.reject(
            new Error(
              `Claude CLI exited (${code ?? signal ?? "unknown"})${tail ? `: ${tail}` : ""}`,
            ),
          );
        }
      }
    });

    return proc;
  }

  private async handleRunTurn(ctx: CanonicalTurnContext): Promise<void> {
    const { session, turnId, prompt, images, reasoningEffort } = ctx;
    const content: unknown =
      images.length === 0
        ? prompt
        : [
            ...(prompt.length > 0 ? [{ type: "text", text: prompt }] : []),
            ...images.map((img) => ({
              type: "image",
              source: {
                type: "base64",
                media_type: img.mediaType,
                data: img.base64Data,
              },
            })),
          ];

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const proc = this.ensureProcess(session, reasoningEffort);

      let resolveTurn!: () => void;
      let rejectTurn!: (err: Error) => void;
      const done = new Promise<void>((res, rej) => {
        resolveTurn = res;
        rejectTurn = rej;
      });

      proc.activeTurn = {
        turnId,
        startedAtMs: Date.now(),
        messageItemId: null,
        reasoningItemId: null,
        blockItems: new Map(),
        toolUseItems: new Map(),
        resolve: resolveTurn,
        reject: rejectTurn,
      };

      const userEnvelope = {
        type: "user",
        session_id: session.externalSessionId ?? "",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content,
        },
      };

      try {
        proc.child.stdin.write(`${JSON.stringify(userEnvelope)}\n`, "utf8");
        await done;
        return;
      } catch (err) {
        if (attempt === 0 && !this.closed && !proc.sawProtocolEvent) {
          const procStderr = proc.stderrTail.join("\n");
          const newlyRejected = detectRejectedCliFlags(procStderr).filter((f) => !this.unsupportedFlags.has(f));
          if (newlyRejected.length > 0) {
            for (const f of newlyRejected) {
              this.unsupportedFlags.add(f);
            }
            this.recycleProcess(session.sessionId);
            continue;
          }
        }
        throw err;
      } finally {
        if (proc.activeTurn?.turnId === turnId) {
          proc.activeTurn = null;
        }
      }
    }
  }

  private async handleInterruptTurn(session: CanonicalSessionState): Promise<void> {
    const proc = this.processes.get(session.sessionId);
    if (!proc) return;
    try {
      const interruptFrame = {
        type: "control_request",
        request_id: `int_${randomUUID()}`,
        request: { subtype: "interrupt" },
      };
      proc.child.stdin.write(`${JSON.stringify(interruptFrame)}\n`, "utf8");
    } catch {
      try {
        proc.child.kill("SIGINT");
      } catch {
        /* ignore */
      }
    }
    proc.activeTurn?.resolve();
  }

  private async handleSetModel(session: CanonicalSessionState, modelId: string): Promise<void> {
    const proc = this.processes.get(session.sessionId);
    if (!proc) return;
    if (proc.activeTurn) {
      const frame = {
        type: "control_request",
        request_id: `model_${randomUUID()}`,
        request: { subtype: "set_model", model: modelId },
      };
      proc.child.stdin.write(`${JSON.stringify(frame)}\n`, "utf8");
      return;
    }
    this.recycleProcess(session.sessionId);
  }

  private async handleSetApprovalMode(session: CanonicalSessionState, mode: ApprovalMode): Promise<void> {
    const proc = this.processes.get(session.sessionId);
    if (!proc) return;
    if (proc.activeTurn) {
      const frame = {
        type: "control_request",
        request_id: `perm_${randomUUID()}`,
        request: {
          subtype: "set_permission_mode",
          mode: mode === "allowAll" ? "bypassPermissions" : "default",
        },
      };
      proc.child.stdin.write(`${JSON.stringify(frame)}\n`, "utf8");
      return;
    }
    this.recycleProcess(session.sessionId);
  }

  private async handleSetReasoningEffort(session: CanonicalSessionState, effort: ReasoningEffort | null): Promise<void> {
    const proc = this.processes.get(session.sessionId);
    if (!proc || proc.activeTurn) {
      return;
    }
    const nextSpawned = resolveClaudeEffortState(effort).spawnedEffort;
    if (proc.spawnedEffort !== nextSpawned) {
      this.recycleProcess(session.sessionId);
    }
  }

  private async handleCompactSession(session: CanonicalSessionState): Promise<unknown> {
    await this.runtime.command("turn/start", {
      sessionId: session.sessionId,
      input: [{ type: "text", text: "/compact" }],
      displayText: "/compact",
    });
    return { ok: true };
  }

  private async handleForkSession(
    source: CanonicalSessionState,
    newSessionId: string,
  ): Promise<{ externalSessionId?: string | null }> {
    if (source.externalSessionId) {
      this.pendingForkFrom.set(newSessionId, source.externalSessionId);
    }
    return { externalSessionId: null };
  }

  private recycleProcess(sessionId: string): void {
    const proc = this.processes.get(sessionId);
    if (!proc) return;
    this.processes.delete(sessionId);
    void this.terminateProcTree(proc);
  }

  // ------------------------------------------------------------------ Stream-JSON Parser

  private processLine(session: CanonicalSessionState, proc: SessionProcessState, line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      this.runtime.reportProtocolError(error);
      return;
    }
    const msg = asRecord(parsed);
    if (!msg) return;
    proc.sawProtocolEvent = true;

    const extSid = str(msg["session_id"]);
    if (extSid && extSid !== session.externalSessionId) {
      session.externalSessionId = extSid;
    }

    const type = str(msg["type"]);
    const active = proc.activeTurn;

    if (type === "system" && msg["subtype"] === "init") {
      const model = str(msg["model"]);
      if (model && !session.modelId) {
        this.runtime.recordModelResolved(session, this.resolvedModelMap.get(model) ?? model);
      }
      return;
    }

    if (type === "control_request") {
      void this.handleControlRequest(session, proc, msg);
      return;
    }

    if (!active) {
      return;
    }

    if (type === "stream_event") {
      const ev = asRecord(msg["event"]);
      if (!ev) return;
      const evType = str(ev["type"]);
      const index = num(ev["index"]) ?? 0;

      if (evType === "content_block_start") {
        const block = asRecord(ev["content_block"]);
        const blockType = str(block?.["type"]);
        if (blockType === "text") {
          const itemId = this.runtime.startAgentMessage(session, active.turnId);
          active.messageItemId = itemId;
          active.blockItems.set(index, { kind: "text", itemId, inputJson: "" });
        } else if (blockType === "thinking") {
          const itemId = this.runtime.startReasoning(session, active.turnId);
          active.reasoningItemId = itemId;
          active.blockItems.set(index, { kind: "thinking", itemId, inputJson: "" });
        } else if (blockType === "tool_use") {
          const rawName = str(block?.["name"]) ?? "tool";
          const toolId = str(block?.["id"]) ?? randomUUID();
          const tool = normalizeClaudeToolName(rawName);
          const isTainted = tool === "web_fetch" || tool === "web_search";
          const itemId = this.runtime.startToolCall(session, active.turnId, {
            tool,
            tainted: isTainted,
            ...(isTainted ? { taintTags: [tool] } : {}),
            extra: { callId: toolId, rawToolName: rawName },
          });
          active.blockItems.set(index, { kind: "tool", itemId, toolId, toolName: rawName, inputJson: "" });
          active.toolUseItems.set(toolId, itemId);
        }
      } else if (evType === "content_block_delta") {
        const delta = asRecord(ev["delta"]);
        const deltaType = str(delta?.["type"]);
        const tracked = active.blockItems.get(index);
        if (deltaType === "text_delta" && typeof delta?.["text"] === "string") {
          const itemId = tracked?.itemId ?? active.messageItemId ?? this.runtime.startAgentMessage(session, active.turnId);
          active.messageItemId = itemId;
          this.runtime.deltaAgentMessage(session, active.turnId, itemId, delta["text"]);
        } else if (deltaType === "thinking_delta" && typeof delta?.["thinking"] === "string") {
          const itemId = tracked?.itemId ?? active.reasoningItemId ?? this.runtime.startReasoning(session, active.turnId);
          active.reasoningItemId = itemId;
          this.runtime.deltaReasoning(session, active.turnId, itemId, delta["thinking"]);
        } else if (deltaType === "input_json_delta" && typeof delta?.["partial_json"] === "string" && tracked?.kind === "tool") {
          tracked.inputJson += delta["partial_json"];
        }
      } else if (evType === "content_block_stop") {
        const tracked = active.blockItems.get(index);
        if (!tracked) return;
        if (tracked.kind === "text") {
          this.runtime.completeAgentMessage(session, active.turnId, tracked.itemId);
          if (active.messageItemId === tracked.itemId) active.messageItemId = null;
        } else if (tracked.kind === "thinking") {
          this.runtime.completeReasoning(session, active.turnId, tracked.itemId);
          if (active.reasoningItemId === tracked.itemId) active.reasoningItemId = null;
        } else if (tracked.kind === "tool" && tracked.inputJson) {
          const existing = session.items.get(tracked.itemId);
          if (existing) {
            existing["args"] = tracked.inputJson;
            try {
              const parsedArgs = JSON.parse(tracked.inputJson) as Record<string, unknown>;
              if (typeof parsedArgs["command"] === "string") {
                existing["commandText"] = parsedArgs["command"];
              }
            } catch {
              /* partial json */
            }
          }
        }
      }
      return;
    }

    if (type === "assistant") {
      const message = asRecord(msg["message"]);
      const msgModel = str(message?.["model"]);
      if (msgModel && !session.modelId) {
        this.runtime.recordModelResolved(session, this.resolvedModelMap.get(msgModel) ?? msgModel);
      }
      const content = Array.isArray(message?.["content"]) ? message!["content"] : [];
      for (const rawBlock of content) {
        const block = asRecord(rawBlock);
        if (!block) continue;
        if (block["type"] === "text" && typeof block["text"] === "string" && active.blockItems.size === 0) {
          const id = active.messageItemId ?? this.runtime.startAgentMessage(session, active.turnId);
          this.runtime.completeAgentMessage(session, active.turnId, id, block["text"]);
          active.messageItemId = null;
        } else if (block["type"] === "tool_use") {
          const toolId = str(block["id"]);
          const rawName = str(block["name"]) ?? "tool";
          if (toolId && !active.toolUseItems.has(toolId)) {
            const argsStr = block["input"] ? JSON.stringify(block["input"]) : undefined;
            const cmdText = str(asRecord(block["input"])?.["command"]) ?? undefined;
            const tool = normalizeClaudeToolName(rawName);
            const isTainted = tool === "web_fetch" || tool === "web_search";
            const itemId = this.runtime.startToolCall(session, active.turnId, {
              tool,
              args: argsStr,
              commandText: cmdText,
              tainted: isTainted,
              ...(isTainted ? { taintTags: [tool] } : {}),
              extra: { callId: toolId },
            });
            active.toolUseItems.set(toolId, itemId);
          }
        }
      }
      return;
    }

    if (type === "user") {
      const message = asRecord(msg["message"]);
      const content = Array.isArray(message?.["content"]) ? message!["content"] : [];
      for (const rawBlock of content) {
        const block = asRecord(rawBlock);
        if (!block || block["type"] !== "tool_result") continue;
        const toolUseId = str(block["tool_use_id"]);
        const itemId = toolUseId ? active.toolUseItems.get(toolUseId) : undefined;
        if (!itemId) continue;
        const isError = block["is_error"] === true;
        const out =
          typeof block["content"] === "string"
            ? block["content"]
            : Array.isArray(block["content"])
              ? block["content"]
                  .map((c) => str(asRecord(c)?.["text"]) ?? "")
                  .filter(Boolean)
                  .join("\n")
              : "";
        this.runtime.completeToolCall(session, active.turnId, itemId, {
          status: isError ? "failed" : "completed",
          output: out,
          ...(isError ? { failureReason: out || "Tool returned an error." } : {}),
        });
      }
      return;
    }

    if (type === "result") {
      if (active.reasoningItemId) {
        this.runtime.completeReasoning(session, active.turnId, active.reasoningItemId);
      }
      if (active.messageItemId) {
        this.runtime.completeAgentMessage(session, active.turnId, active.messageItemId);
      }
      for (const itemId of active.toolUseItems.values()) {
        const current = session.items.get(itemId);
        if (current?.["status"] === "inProgress") {
          this.runtime.completeToolCall(session, active.turnId, itemId, { status: "completed" });
        }
      }

      const usage = asRecord(msg["usage"]);
      const modelUsage = asRecord(msg["modelUsage"]);
      const turnDurationMs = num(msg["duration_ms"]) ?? Date.now() - active.startedAtMs;

      interface ParsedModelUsageEntry {
        modelId: string;
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
        contextWindowTokens: number | null;
      }

      const byResolvedModel = new Map<string, ParsedModelUsageEntry>();
      let fallbackResolvedModelId: string | null = null;
      let fallbackContextWindowTokens: number | null = null;

      if (modelUsage) {
        for (const [mId, rawEntry] of Object.entries(modelUsage)) {
          const entry = asRecord(rawEntry);
          const trimmedId = mId.trim();
          const resolvedId = trimmedId ? (this.resolvedModelMap.get(trimmedId) ?? trimmedId) : null;
          if (!fallbackResolvedModelId && resolvedId) {
            fallbackResolvedModelId = resolvedId;
          }
          const win = num(entry?.["contextWindow"]) ?? num(entry?.["context_window"]);
          const validWin = win && win > 0 ? win : null;
          if (validWin !== null && fallbackContextWindowTokens === null) {
            fallbackContextWindowTokens = validWin;
          }
          if (!resolvedId || !entry) continue;
          const inTok = num(entry["inputTokens"]) ?? num(entry["input_tokens"]) ?? 0;
          const outTok = num(entry["outputTokens"]) ?? num(entry["output_tokens"]) ?? 0;
          const cacheRead = num(entry["cacheReadInputTokens"]) ?? num(entry["cache_read_input_tokens"]) ?? 0;
          const cacheWrite = num(entry["cacheCreationInputTokens"]) ?? num(entry["cache_creation_input_tokens"]) ?? 0;
          if (inTok > 0 || outTok > 0 || cacheRead > 0 || cacheWrite > 0) {
            const existing = byResolvedModel.get(resolvedId);
            if (existing) {
              existing.inputTokens += inTok;
              existing.outputTokens += outTok;
              existing.cacheReadTokens += cacheRead;
              existing.cacheWriteTokens += cacheWrite;
              if (validWin !== null && (existing.contextWindowTokens === null || validWin > existing.contextWindowTokens)) {
                existing.contextWindowTokens = validWin;
              }
            } else {
              byResolvedModel.set(resolvedId, {
                modelId: resolvedId,
                inputTokens: inTok,
                outputTokens: outTok,
                cacheReadTokens: cacheRead,
                cacheWriteTokens: cacheWrite,
                contextWindowTokens: validWin,
              });
            }
          }
        }
      }

      const perModelEntries = [...byResolvedModel.values()];
      let primaryIndex = -1;
      if (perModelEntries.length > 0) {
        if (session.modelId) {
          const resolvedSessionModel = this.resolvedModelMap.get(session.modelId) ?? session.modelId;
          primaryIndex = perModelEntries.findIndex(
            (e) => e.modelId === session.modelId || e.modelId === resolvedSessionModel,
          );
        }
        if (primaryIndex < 0) {
          let bestTotal = -1;
          for (let i = 0; i < perModelEntries.length; i++) {
            const e = perModelEntries[i]!;
            const total = e.inputTokens + e.cacheReadTokens + e.cacheWriteTokens + e.outputTokens;
            if (total > bestTotal) {
              bestTotal = total;
              primaryIndex = i;
            }
          }
        }
      }

      const primaryModelId =
        primaryIndex >= 0 ? perModelEntries[primaryIndex]!.modelId : fallbackResolvedModelId;
      if (primaryModelId && !session.modelId) {
        this.runtime.recordModelResolved(session, primaryModelId);
      }

      if (perModelEntries.length > 0) {
        // Emit auxiliary models first and the primary conversation model last so
        // session.lastUsedTokens and session.contextWindowTokens reflect the main model.
        const ordered: ParsedModelUsageEntry[] = [];
        for (let i = 0; i < perModelEntries.length; i++) {
          if (i !== primaryIndex) ordered.push(perModelEntries[i]!);
        }
        if (primaryIndex >= 0) ordered.push(perModelEntries[primaryIndex]!);

        for (let i = 0; i < ordered.length; i++) {
          const item = ordered[i]!;
          const isPrimary = i === ordered.length - 1;
          this.runtime.recordTokenUsage(session, active.turnId, {
            modelId: item.modelId,
            inputTokens: item.inputTokens,
            outputTokens: item.outputTokens,
            cacheReadTokens: item.cacheReadTokens,
            cacheWriteTokens: item.cacheWriteTokens,
            contextWindowTokens: isPrimary ? (item.contextWindowTokens ?? fallbackContextWindowTokens) : null,
            durationMs: isPrimary ? turnDurationMs : null,
          });
        }
      } else if (usage) {
        const inTok = num(usage["input_tokens"]) ?? 0;
        const outTok = num(usage["output_tokens"]) ?? 0;
        const cacheRead = num(usage["cache_read_input_tokens"]) ?? 0;
        const cacheWrite = num(usage["cache_creation_input_tokens"]) ?? 0;
        if (inTok > 0 || outTok > 0 || cacheRead > 0 || cacheWrite > 0) {
          this.runtime.recordTokenUsage(session, active.turnId, {
            modelId: session.modelId ?? fallbackResolvedModelId,
            inputTokens: inTok,
            outputTokens: outTok,
            cacheReadTokens: cacheRead,
            cacheWriteTokens: cacheWrite,
            contextWindowTokens: fallbackContextWindowTokens,
            durationMs: turnDurationMs,
          });
        }
      }

      const isError = msg["is_error"] === true || String(msg["subtype"] ?? "").startsWith("error");
      if (isError) {
        const errText =
          str(msg["result"]) ??
          (Array.isArray(msg["errors"]) ? msg["errors"].map(String).join("; ") : null) ??
          "Claude Code reported a turn error.";
        active.reject(new Error(errText));
      } else {
        const resultText = str(msg["result"]);
        const hasAnyAgentMsg = [...session.items.values()].some(
          (i) => i["turnId"] === active.turnId && i["kind"] === "agentMessage",
        );
        if (resultText && !hasAnyAgentMsg) {
          const itemId = this.runtime.startAgentMessage(session, active.turnId);
          this.runtime.completeAgentMessage(session, active.turnId, itemId, resultText);
        }
        active.resolve();
      }
    }
  }

  private async handleControlRequest(
    session: CanonicalSessionState,
    proc: SessionProcessState,
    msg: Record<string, unknown>,
  ): Promise<void> {
    const requestId = str(msg["request_id"]);
    const req = asRecord(msg["request"]) ?? msg;
    const subtype = str(req["subtype"]);
    if (!requestId) return;

    if (subtype !== "can_use_tool") {
      const ack = {
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response: {},
        },
      };
      proc.child.stdin.write(`${JSON.stringify(ack)}\n`, "utf8");
      return;
    }

    const toolName = str(req["tool_name"]) ?? "Tool";
    const input = asRecord(req["input"]) ?? asRecord(req["tool_input"]) ?? {};
    const turnId = proc.activeTurn?.turnId ?? session.activeTurnId ?? "turn";

    if (toolName === "AskUserQuestion" && Array.isArray(input["questions"])) {
      const questions = input["questions"]
        .map(asRecord)
        .filter((q): q is Record<string, unknown> => q !== null)
        .map((q, idx) => ({
          id: str(q["header"]) ?? `q_${idx + 1}`,
          header: str(q["header"]) ?? "Question",
          question: str(q["question"]) ?? "",
          multiSelect: q["multiSelect"] === true,
          options: (Array.isArray(q["options"]) ? q["options"] : [])
            .map(asRecord)
            .filter((o): o is Record<string, unknown> => o !== null && typeof o["label"] === "string")
            .map((o) => ({
              label: String(o["label"]),
              ...(str(o["description"]) ? { description: String(o["description"]) } : {}),
            })),
        }));
      const outcome = await this.runtime.requestUserInput(session, turnId, {
        toolName: "AskUserQuestion",
        questions,
      });
      const answersObj: Record<string, string> = {};
      for (const ans of outcome.answers) {
        answersObj[ans.questionId] =
          ans.selectedLabels?.join(", ") ?? ans.selectedLabel ?? ans.freeText ?? "";
      }
      const reply = {
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response: {
            behavior: outcome.kind === "cancelled" ? "deny" : "allow",
            ...(outcome.kind === "cancelled"
              ? { message: outcome.reason ?? "Question cancelled by user." }
              : { updatedInput: { ...input, answers: answersObj } }),
          },
        },
      };
      proc.child.stdin.write(`${JSON.stringify(reply)}\n`, "utf8");
      return;
    }

    const commandText = str(input["command"]);
    const filePath = str(input["file_path"]) ?? str(input["path"]) ?? str(input["notebook_path"]);
    const urlText = str(input["url"]);
    const normalizedTool = normalizeClaudeToolName(toolName);
    const isReadOnlyTool = CLAUDE_READ_ONLY_TOOLS.has(toolName.trim().toLowerCase());
    const policy = session.sessionPolicy;

    const writeControlReply = (decisionPayload: Record<string, unknown>) => {
      const responseFrame = {
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response: decisionPayload,
        },
      };
      proc.child.stdin.write(`${JSON.stringify(responseFrame)}\n`, "utf8");
    };

    if (policy?.mode === "pure-inference") {
      writeControlReply({ behavior: "deny", message: "Tools are disabled in pure-inference mode." });
      return;
    }

    if (policy?.mode === "read-only") {
      if (!isReadOnlyTool) {
        writeControlReply({
          behavior: "deny",
          message: `Tool "${toolName}" is not allowed in read-only verification mode.`,
        });
        return;
      }
      if (filePath) {
        const pathCheck = isReadOnlyPathAllowed(session, filePath, this.hostPlatform);
        if (!pathCheck.allow) {
          writeControlReply({
            behavior: "deny",
            message: pathCheck.reason ?? "Read access denied outside allowed workspace roots.",
          });
          return;
        }
      }
      writeControlReply({ behavior: "allow", updatedInput: input });
      return;
    }

    const isTaintedSource = normalizedTool === "web_fetch" || normalizedTool === "web_search";
    const forcePrompt = isTaintedSource || this.runtime.hasTaintedToolCalls(session);

    const decision = await this.runtime.requestApproval(session, turnId, {
      toolName,
      rawArgs: JSON.stringify(input),
      forcePrompt,
      subject: commandText
        ? { kind: "command", command: commandText, toolName }
        : filePath
          ? { kind: isReadOnlyTool ? "fileAccess" : "fileWrite", path: filePath, toolName }
          : urlText
            ? { kind: "network", host: urlText, toolName }
            : { kind: "tool", toolName },
    });

    writeControlReply(
      decision.allow
        ? { behavior: "allow", updatedInput: input }
        : { behavior: "deny", message: decision.feedback ?? "Denied by user in Ancilla." },
    );
  }

  private rememberStderr(text: string): void {
    const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
    this.stderrTail.push(...lines);
    if (this.stderrTail.length > 16) {
      this.stderrTail.splice(0, this.stderrTail.length - 16);
    }
  }
}
