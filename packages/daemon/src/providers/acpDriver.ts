import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ServeExit, ServeTarget } from "../mspHost.js";
import { REASONING_EFFORTS, type ApprovalMode, type CommandConnection, type ReasoningEffort } from "../sessions.js";
import {
  CanonicalSessionRuntime,
  type CanonicalSessionState,
  type CanonicalTurnContext,
} from "./canonicalRuntime.js";
import { StdioJsonRpcPeer, type StdioJsonRpcPeerOptions } from "./jsonRpcStdio.js";
import { buildBwrapArgs, isProtectedProjectPath, killProcessTree, probeBwrapAvailability } from "./processTree.js";
import {
  projectWorkingMemoryPacket,
  renderWorkingMemoryPacket,
  type WorkingPacketMessage,
} from "./workingMemory.js";
import {
  ACP_CAPABILITIES,
  type AgentHost,
  type AgentHostStartResult,
  type ProviderCapabilities,
  type ProviderId,
  type SessionExecutionPolicy,
  type SessionJournal,
} from "./types.js";

const ACP_PROTOCOL_VERSION = 1;
const MAX_TERMINAL_BUFFER = 256 * 1024;

interface ManagedTerminal {
  id: string;
  sessionId: string;
  canonicalSessionId: string;
  child: ChildProcess;
  output: string;
  truncated: boolean;
  exitCode: number | null;
  signal: string | null;
  requestedSignal: string | null;
  exited: Promise<{ exitCode: number | null; signal: string | null }>;
}

interface ActiveAcpTurn {
  turnId: string;
  messageItemId: string | null;
  reasoningItemId: string | null;
  toolItems: Map<string, string>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

const SENSITIVE_TERMINAL_ENV_RE =
  /(?:^ANCILLA_|_API_KEY$|_API_TOKEN$|_SECRET$|_SECRET_ACCESS_KEY$|_SESSION_TOKEN$|_AUTH_TOKEN$|_ACCESS_TOKEN$|_REFRESH_TOKEN$|_PRIVATE_KEY$|_PASSWORD$|^GH_TOKEN$|^GITHUB_TOKEN$|^COPILOT_GITHUB_TOKEN$|^HF_TOKEN$|^NPM_TOKEN$)/i;

function scrubbedTerminalEnv(
  policy?: SessionExecutionPolicy,
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (SENSITIVE_TERMINAL_ENV_RE.test(key)) continue;
    clean[key] = value;
  }
  if (policy?.preserveSymlinks) {
    clean["NODE_PRESERVE_SYMLINKS"] = "1";
    clean["NODE_PRESERVE_SYMLINKS_MAIN"] = "1";
  }
  if (policy?.worktreeTmpDir) {
    clean["TMPDIR"] = policy.worktreeTmpDir;
    clean["TEMP"] = policy.worktreeTmpDir;
    clean["TMP"] = policy.worktreeTmpDir;
    const prevCount = Number(clean["GIT_CONFIG_COUNT"] ?? 0);
    const idx = Number.isInteger(prevCount) && prevCount >= 0 ? prevCount : 0;
    clean["GIT_CONFIG_COUNT"] = String(idx + 1);
    clean[`GIT_CONFIG_KEY_${idx}`] = "core.fsmonitor";
    clean[`GIT_CONFIG_VALUE_${idx}`] = "false";
  }
  if (policy?.disableNetwork || policy?.worktreeTmpDir) {
    clean["npm_config_offline"] = "true";
  }
  return clean;
}

async function isPathWithinRoots(candidateReal: string, allowedRoots: readonly string[]): Promise<boolean> {
  for (const allowed of allowedRoots) {
    const allowedReal = await realpath(resolve(allowed)).catch(() => null);
    if (!allowedReal) continue;
    const prefix = allowedReal.endsWith(sep) ? allowedReal : `${allowedReal}${sep}`;
    if (candidateReal === allowedReal || candidateReal.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

async function confinePath(
  workspaceRoot: string,
  targetPath: string,
  options: { allowMissingLeaf?: boolean; allowedReadOnlyLinkRoots?: readonly string[] } = {},
): Promise<string> {
  const root = resolve(workspaceRoot);
  const resolved = isAbsolute(targetPath) ? resolve(targetPath) : resolve(root, targetPath);
  const rel = relative(root, resolved);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Path "${targetPath}" is outside workspace "${root}".`);
  }

  const realRoot = await realpath(root).catch(() => root);
  const realRootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  const readOnlyLinkRoots = !options.allowMissingLeaf ? (options.allowedReadOnlyLinkRoots ?? []) : [];

  const segments = rel ? rel.split(sep).filter((s) => s.length > 0 && s !== ".") : [];
  let cursor = root;
  for (const segment of segments) {
    cursor = resolve(cursor, segment);
    const info = await lstat(cursor).catch(() => null);
    if (!info) continue;
    if (info.isSymbolicLink()) {
      const targetReal = await realpath(cursor).catch(() => null);
      if (
        !targetReal ||
        (targetReal !== realRoot &&
          !targetReal.startsWith(realRootPrefix) &&
          !(await isPathWithinRoots(targetReal, readOnlyLinkRoots)))
      ) {
        throw new Error(`Path "${targetPath}" resolves outside workspace "${realRoot}".`);
      }
    }
  }

  if (!options.allowMissingLeaf) {
    const realTarget = await realpath(resolved);
    if (
      realTarget !== realRoot &&
      !realTarget.startsWith(realRootPrefix) &&
      !(await isPathWithinRoots(realTarget, readOnlyLinkRoots))
    ) {
      throw new Error(`Path "${targetPath}" resolves outside workspace "${realRoot}".`);
    }
    return realTarget;
  }

  let probe = resolved;
  const missingTail: string[] = [];
  while (true) {
    const info = await lstat(probe).catch(() => null);
    if (info) {
      const realAncestor = await realpath(probe);
      if (realAncestor !== realRoot && !realAncestor.startsWith(realRootPrefix)) {
        throw new Error(`Path "${targetPath}" resolves outside workspace "${realRoot}".`);
      }
      return missingTail.length > 0 ? join(realAncestor, ...missingTail) : realAncestor;
    }
    if (probe === root) {
      return resolved;
    }
    const parent = dirname(probe);
    if (parent === probe) {
      throw new Error(`Path "${targetPath}" is outside workspace "${realRoot}".`);
    }
    missingTail.unshift(basename(probe));
    probe = parent;
  }
}

export interface AcpAgentHostOptions extends StdioJsonRpcPeerOptions {
  providerId?: ProviderId;
  journal?: SessionJournal;
}

/**
 * Generic Agent Client Protocol (ACP) host over stdio JSON-RPC 2.0.
 * Drives `agy acp` (and legacy `gemini --acp`), `copilot --acp --stdio`, `kimi acp`, `qwen --acp`, `opencode acp`,
 * and user-registered custom ACP agents.
 */
export class AcpAgentHost implements AgentHost {
  readonly providerId: ProviderId;
  readonly capabilities: ProviderCapabilities = ACP_CAPABILITIES;
  private readonly peer: StdioJsonRpcPeer;
  private readonly runtime: CanonicalSessionRuntime;
  private agentLoadSessionSupported = false;
  private agentMcpHttpSupported = false;
  private readonly discoveredModels = new Map<string, Record<string, unknown>>();
  private modelConfigOptionId: string | null = null;
  private thoughtLevelConfigOptionId: string | null = null;
  private discoveredEfforts: string[] = [];
  private availableModes: string[] = [];
  private modelProbeInFlight: Promise<void> | null = null;
  private readonly activeTurns = new Map<string, ActiveAcpTurn>();
  private readonly terminals = new Map<string, ManagedTerminal>();
  private readonly needsHistorySeed = new Set<string>();

  constructor(
    private readonly target: ServeTarget,
    options: AcpAgentHostOptions = {},
  ) {
    this.providerId = options.providerId ?? "acp-custom";
    this.peer = new StdioJsonRpcPeer(target, options);
    this.runtime = new CanonicalSessionRuntime({
      providerId: this.providerId,
      capabilities: this.capabilities,
      journal: options.journal,
      onStartSession: (opts) => this.handleStartSession(opts),
      onResumeSession: (session) => this.handleResumeSession(session),
      onRunTurn: (ctx) => this.handleRunTurn(ctx),
      onInterruptTurn: (session) => this.handleInterruptTurn(session),
      onListModels: (session) => this.handleListModels(session),
      onSetModel: (session, modelId) => this.handleSetModel(session, modelId),
      onSetApprovalMode: (session, mode) => this.handleSetApprovalMode(session, mode),
      onSetReasoningEffort: (session, effort) => this.handleSetReasoningEffort(session, effort),
      onForkSession: (source, newSessionId) => this.handleForkSession(source, newSessionId),
    });

    this.peer.onProtocolError((err) => this.runtime.reportProtocolError(err));
    this.peer.onNotification((method, params) => this.handleNotification(method, params));
    this.peer.onRequest((method, params) => this.handleAgentRequest(method, params));
  }

  get connection(): CommandConnection {
    return this.runtime;
  }

  get recentStderr(): string {
    return this.peer.recentStderr;
  }

  onExit(handler: (exit: ServeExit) => void): void {
    this.peer.onExit(handler);
  }

  async start(clientVersion: string): Promise<AgentHostStartResult> {
    this.peer.spawn();
    try {
      const initResult = await this.peer.request<Record<string, unknown>>(
        "initialize",
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientInfo: {
            name: "ancilla",
            title: "Ancilla",
            version: clientVersion,
          },
          clientCapabilities: {
            fs: {
              readTextFile: true,
              writeTextFile: true,
            },
            terminal: true,
          },
        },
        this.peer.startTimeoutMs,
      );
      const record = asRecord(initResult);
      const agentCaps = asRecord(record?.["agentCapabilities"]);
      this.agentLoadSessionSupported = agentCaps?.["loadSession"] === true;
      const mcpCaps = asRecord(agentCaps?.["mcpCapabilities"]);
      this.agentMcpHttpSupported = mcpCaps?.["http"] === true;
      const agentInfo = asRecord(record?.["agentInfo"]);
      return {
        initializeResult: {
          ...record,
          serverInfo: {
            name: str(agentInfo?.["name"]) ?? String(this.providerId),
            version: str(agentInfo?.["version"]) ?? "acp-1",
          },
        },
        fingerprintWarning: null,
      };
    } catch (error) {
      await this.peer.close().catch(() => undefined);
      throw error;
    }
  }

  async close(): Promise<ServeExit> {
    const kills: Promise<void>[] = [];
    for (const term of this.terminals.values()) {
      kills.push(killProcessTree(term.child, { detached: process.platform !== "win32" }));
    }
    this.terminals.clear();
    await Promise.allSettled(kills);
    return this.peer.close();
  }

  private collectSessionTerminals(sessionId: string): ManagedTerminal[] {
    const existing = this.runtime.getSession(sessionId);
    const extId = existing?.externalSessionId ?? null;
    const matched: ManagedTerminal[] = [];
    for (const [termId, term] of this.terminals) {
      if (term.canonicalSessionId === sessionId || term.sessionId === sessionId || (extId !== null && term.sessionId === extId)) {
        this.terminals.delete(termId);
        matched.push(term);
      }
    }
    return matched;
  }

  forgetSession(sessionId: string): void {
    const existing = this.runtime.getSession(sessionId);
    if (existing?.externalSessionId) {
      this.activeTurns.delete(existing.externalSessionId);
    }
    this.needsHistorySeed.delete(sessionId);
    for (const term of this.collectSessionTerminals(sessionId)) {
      void killProcessTree(term.child, { detached: process.platform !== "win32" });
    }
    this.runtime.forgetSession(sessionId);
  }

  async forgetSessionAsync(sessionId: string): Promise<void> {
    const existing = this.runtime.getSession(sessionId);
    if (existing?.externalSessionId) {
      this.activeTurns.delete(existing.externalSessionId);
    }
    this.needsHistorySeed.delete(sessionId);
    const matched = this.collectSessionTerminals(sessionId);
    await Promise.allSettled(matched.map((term) => killProcessTree(term.child, { detached: process.platform !== "win32" })));
    this.runtime.forgetSession(sessionId);
  }

  // ------------------------------------------------------------------ Session & Turn Hooks

  private mcpServersForSession(sessionPolicy?: SessionExecutionPolicy): Record<string, unknown>[] {
    if (!this.agentMcpHttpSupported) return [];
    if (sessionPolicy && (sessionPolicy.mode !== "workspace-write" || sessionPolicy.disableNetwork)) {
      return [];
    }
    const mcpUrl = str(this.target.env?.["ANCILLA_ASSISTANT_MCP_URL"]);
    const mcpToken = str(this.target.env?.["ANCILLA_ASSISTANT_MCP_TOKEN"]);
    if (!mcpUrl || !mcpToken) return [];
    return [
      {
        name: "ancilla-assistant",
        type: "http",
        url: mcpUrl,
        headers: [{ name: "Authorization", value: `Bearer ${mcpToken}` }],
      },
    ];
  }

  private async handleStartSession(opts: {
    sessionId: string;
    workspaceRoot: string;
    approvalMode: ApprovalMode;
    modelId: string | null;
    sessionPolicy?: SessionExecutionPolicy;
  }): Promise<{ externalSessionId?: string | null; modelId?: string | null }> {
    let rawRes: unknown;
    const mcpServers = this.mcpServersForSession(opts.sessionPolicy);
    try {
      rawRes = await this.peer.request("session/new", {
        cwd: opts.workspaceRoot,
        mcpServers,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (
        this.providerId === "gemini" &&
        /Gemini API key is missing|Authentication required|Please set an Auth method|You are not logged into Antigravity|invalid_grant|token.*expired|re-?authenticate|credentials.*expired|no longer supported for Gemini Code Assist/i.test(msg)
      ) {
        if (/no longer supported for Gemini Code Assist/i.test(msg)) {
          throw new Error(
            "Legacy Gemini CLI is no longer supported for individual Gemini Code Assist accounts. Clear any custom Gemini binary path in Settings -> Providers to use Google Antigravity, or set GOOGLE_CLOUD_PROJECT for Enterprise accounts.",
          );
        }
        throw new Error(
          "Sign in with your Google account in Settings -> Providers (Gemini CLI) to use Google AI Pro, AI Ultra, or Gemini Code Assist.",
        );
      }
      if (mcpServers.length > 0) {
        rawRes = await this.peer.request("session/new", {
          cwd: opts.workspaceRoot,
          mcpServers: [],
        });
      } else {
        throw error;
      }
    }
    const res = asRecord(rawRes);
    const extId = str(res?.["sessionId"]);
    const currentModel = this.captureModelsFromSessionReply(res);
    const chosenModel = opts.modelId ?? currentModel;
    if (extId && opts.modelId && opts.modelId !== currentModel) {
      await this.peer.request("session/set_model", { sessionId: extId, modelId: opts.modelId }).catch(() => undefined);
    }
    if (
      extId &&
      (opts.approvalMode === "denyUnmatched" ||
        opts.sessionPolicy?.mode === "read-only" ||
        opts.sessionPolicy?.mode === "pure-inference")
    ) {
      const targetModeId = this.resolveModeForPolicy(opts.approvalMode, opts.sessionPolicy);
      if (targetModeId) {
        await this.peer.request("session/set_mode", { sessionId: extId, modeId: targetModeId }).catch(() => undefined);
      }
    }
    return {
      externalSessionId: extId,
      modelId: chosenModel,
    };
  }

  private async handleResumeSession(
    session: CanonicalSessionState,
  ): Promise<{ externalSessionId?: string | null; modelId?: string | null }> {
    if (session.externalSessionId && this.agentLoadSessionSupported) {
      const mcpServers = this.mcpServersForSession(session.sessionPolicy);
      try {
        const res = asRecord(
          await this.peer.request("session/load", {
            sessionId: session.externalSessionId,
            cwd: session.workspaceRoot,
            mcpServers,
          }),
        );
        const model = this.captureModelsFromSessionReply(res);
        return { externalSessionId: session.externalSessionId, modelId: model ?? session.modelId };
      } catch {
        if (mcpServers.length > 0) {
          try {
            const res = asRecord(
              await this.peer.request("session/load", {
                sessionId: session.externalSessionId,
                cwd: session.workspaceRoot,
                mcpServers: [],
              }),
            );
            const model = this.captureModelsFromSessionReply(res);
            return { externalSessionId: session.externalSessionId, modelId: model ?? session.modelId };
          } catch {
            /* Fall back to creating a fresh ACP session seeded with prior history */
          }
        }
        /* Fall back to creating a fresh ACP session seeded with prior history */
      }
    }
    if (!session.externalSessionId) {
      const created = await this.handleStartSession({
        sessionId: session.sessionId,
        workspaceRoot: session.workspaceRoot,
        approvalMode: session.approvalMode,
        modelId: session.modelId,
        ...(session.sessionPolicy ? { sessionPolicy: session.sessionPolicy } : {}),
      });
      if ((session.turnCount > 0 || session.items.size > 0) && created.externalSessionId) {
        this.needsHistorySeed.add(session.sessionId);
      }
      return created;
    }
    return { externalSessionId: session.externalSessionId, modelId: session.modelId };
  }

  private async handleForkSession(
    source: CanonicalSessionState,
    newSessionId: string,
  ): Promise<{ externalSessionId?: string | null }> {
    const created = await this.handleStartSession({
      sessionId: newSessionId,
      workspaceRoot: source.workspaceRoot,
      approvalMode: source.approvalMode,
      modelId: source.modelId,
      ...(source.sessionPolicy ? { sessionPolicy: source.sessionPolicy } : {}),
    });
    if ((source.turnCount > 0 || source.items.size > 0) && created.externalSessionId) {
      this.needsHistorySeed.add(newSessionId);
    }
    return { externalSessionId: created.externalSessionId };
  }

  private async handleRunTurn(ctx: CanonicalTurnContext): Promise<void> {
    const { session, turnId, prompt, images } = ctx;
    let newlyStarted = false;
    if (!session.externalSessionId) {
      const hasPriorContext = session.turnCount > 0 || session.items.size > 0;
      const started = await this.handleStartSession({
        sessionId: session.sessionId,
        workspaceRoot: session.workspaceRoot,
        approvalMode: session.approvalMode,
        modelId: session.modelId,
        ...(session.sessionPolicy ? { sessionPolicy: session.sessionPolicy } : {}),
      });
      session.externalSessionId = started.externalSessionId ?? null;
      newlyStarted = true;
      if (hasPriorContext && session.externalSessionId) {
        this.needsHistorySeed.add(session.sessionId);
      }
    }
    const extId = session.externalSessionId;
    if (!extId) {
      throw new Error("ACP agent did not return a sessionId.");
    }
    if (newlyStarted && ctx.reasoningEffort !== null) {
      await this.handleSetReasoningEffort(session, ctx.reasoningEffort);
    }

    let effectivePrompt = prompt;
    if (this.needsHistorySeed.delete(session.sessionId)) {
      const recap = this.buildHistoryRecap(session);
      if (recap) {
        effectivePrompt = `${recap}\n\n${prompt}`;
      }
    }

    const active: ActiveAcpTurn = {
      turnId,
      messageItemId: null,
      reasoningItemId: null,
      toolItems: new Map(),
    };
    this.activeTurns.set(extId, active);

    const contentBlocks: Record<string, unknown>[] = [];
    if (effectivePrompt.length > 0) {
      contentBlocks.push({ type: "text", text: effectivePrompt });
    }
    for (const img of images) {
      contentBlocks.push({
        type: "image",
        data: img.base64Data,
        mimeType: img.mediaType,
      });
    }

    const startedAt = Date.now();
    try {
      const reply = asRecord(
        await this.peer.request("session/prompt", {
          sessionId: extId,
          prompt: contentBlocks,
        }),
      );

      if (active.reasoningItemId) {
        this.runtime.completeReasoning(session, turnId, active.reasoningItemId);
      }
      if (active.messageItemId) {
        this.runtime.completeAgentMessage(session, turnId, active.messageItemId);
      }
      for (const itemId of active.toolItems.values()) {
        const current = session.items.get(itemId);
        if (current?.["status"] === "inProgress") {
          this.runtime.completeToolCall(session, turnId, itemId, { status: "completed" });
        }
      }

      const usage = asRecord(reply?.["usage"]);
      if (usage) {
        const hasCamelInput = usage["inputTokens"] !== undefined;
        const rawIn = Number(usage["inputTokens"] ?? usage["input_tokens"] ?? 0);
        const outTok = Number(usage["outputTokens"] ?? usage["output_tokens"] ?? 0);
        const rawCached = Number(usage["cachedReadTokens"] ?? usage["cache_read_input_tokens"] ?? 0);
        const cacheWriteTok = Number(usage["cachedWriteTokens"] ?? usage["cache_creation_input_tokens"] ?? 0);
        const reasoningTok = Number(usage["thoughtTokens"] ?? usage["reasoningTokens"] ?? usage["reasoning_tokens"] ?? 0);
        const totalTok = Number(usage["totalTokens"] ?? usage["total_tokens"] ?? 0);
        const safeIn = Number.isFinite(rawIn) ? Math.max(0, rawIn) : 0;
        const safeOut = Number.isFinite(outTok) ? Math.max(0, outTok) : 0;
        const safeCached = Number.isFinite(rawCached) ? Math.max(0, rawCached) : 0;
        const safeWrite = Number.isFinite(cacheWriteTok) ? Math.max(0, cacheWriteTok) : 0;
        const safeReasoning = Number.isFinite(reasoningTok) ? Math.max(0, reasoningTok) : 0;

        // ACP camelCase `inputTokens` includes cached read tokens (OpenAI/Gemini convention) unless
        // `totalTokens` explicitly proves `inputTokens` and `cachedReadTokens` are disjoint (taking
        // `cachedWriteTokens` and `thoughtTokens`/`reasoningTokens` into account so thought tokens
        // never falsely trigger additive double-counting of cached reads).
        const inclusiveMatchesTotal =
          Number.isFinite(totalTok) &&
          totalTok > 0 &&
          (totalTok === safeIn + safeOut + safeWrite ||
            (safeReasoning > 0 && totalTok === safeIn + safeOut + safeWrite + safeReasoning));
        const additiveTotalFloor = safeIn + safeOut + safeCached + safeWrite + safeReasoning;
        const camelInputIsAdditive =
          hasCamelInput &&
          Number.isFinite(totalTok) &&
          totalTok > 0 &&
          safeCached > 0 &&
          !inclusiveMatchesTotal &&
          (totalTok === safeIn + safeOut + safeCached + safeWrite || totalTok >= additiveTotalFloor);
        const cachedIncludesInInput = hasCamelInput && !camelInputIsAdditive;
        const clampedCached = cachedIncludesInInput ? Math.min(safeIn, safeCached) : safeCached;
        const uncachedInput = cachedIncludesInInput ? Math.max(0, safeIn - clampedCached) : safeIn;

        if (uncachedInput > 0 || safeOut > 0 || clampedCached > 0 || safeWrite > 0) {
          this.runtime.recordTokenUsage(session, turnId, {
            inputTokens: uncachedInput,
            outputTokens: safeOut,
            cacheReadTokens: clampedCached,
            cacheWriteTokens: safeWrite,
            reasoningTokens: safeReasoning,
            durationMs: Date.now() - startedAt,
          });
        }
      }
    } finally {
      this.activeTurns.delete(extId);
    }
  }

  private async handleInterruptTurn(session: CanonicalSessionState): Promise<void> {
    if (session.externalSessionId) {
      this.peer.notify("session/cancel", { sessionId: session.externalSessionId });
    }
  }

  private async handleListModels(
    session: CanonicalSessionState | null,
  ): Promise<{ models: Record<string, unknown>[]; source?: string } | null> {
    if (this.discoveredModels.size === 0) {
      if (!this.modelProbeInFlight) {
        const cwd = session?.workspaceRoot || this.target.cwd;
        this.modelProbeInFlight = this.peer
          .request("session/new", { cwd, mcpServers: [] }, Math.min(this.peer.startTimeoutMs, 20_000))
          .then((res) => {
            const reply = asRecord(res);
            this.captureModelsFromSessionReply(reply);
            const probeSessionId = str(reply?.["sessionId"]);
            if (probeSessionId) {
              void this.peer.request("session/close", { sessionId: probeSessionId }, 3_000).catch(() => undefined);
            }
          })
          .catch(() => undefined)
          .finally(() => {
            this.modelProbeInFlight = null;
          });
      }
      await this.modelProbeInFlight;
    }
    if (this.discoveredModels.size === 0) {
      return null;
    }
    return {
      source: "providerCatalog",
      models: [...this.discoveredModels.values()],
    };
  }

  private async handleSetModel(session: CanonicalSessionState, modelId: string): Promise<void> {
    if (!session.externalSessionId) {
      return;
    }
    if (this.modelConfigOptionId) {
      try {
        await this.peer.request("session/set_config_option", {
          sessionId: session.externalSessionId,
          configId: this.modelConfigOptionId,
          value: modelId,
        });
        return;
      } catch {
        /* Fall back to session/set_model */
      }
    }
    await this.peer.request("session/set_model", {
      sessionId: session.externalSessionId,
      modelId,
    });
  }

  private resolveModeForPolicy(mode: ApprovalMode, policy?: SessionExecutionPolicy): string | null {
    const isRestricted =
      policy?.mode === "read-only" || policy?.mode === "pure-inference" || mode === "denyUnmatched";
    if (this.availableModes.length > 0) {
      const candidates = isRestricted
        ? ["plan", "read-only", "readonly", "default"]
        : mode === "allowAll"
          ? ["bypassPermissions", "yolo", "auto_edit", "build", "default"]
          : ["default", "ask", "build"];
      return candidates.find((c) => this.availableModes.includes(c)) ?? (isRestricted ? null : this.availableModes[0] ?? null);
    }
    return "default";
  }

  private async handleSetApprovalMode(session: CanonicalSessionState, mode: ApprovalMode): Promise<void> {
    if (!session.externalSessionId) return;
    const modeId = this.resolveModeForPolicy(mode, session.sessionPolicy);
    if (!modeId) return;
    await this.peer.request("session/set_mode", { sessionId: session.externalSessionId, modeId }).catch(() => undefined);
  }

  private async handleSetReasoningEffort(session: CanonicalSessionState, effort: ReasoningEffort | null): Promise<void> {
    if (!session.externalSessionId || !this.thoughtLevelConfigOptionId) {
      return;
    }
    let value: string | null = null;
    if (effort === null) {
      if (this.discoveredEfforts.includes("auto")) value = "auto";
      else if (this.discoveredEfforts.includes("default")) value = "default";
      else return;
    } else if (this.discoveredEfforts.length === 0 || this.discoveredEfforts.includes(effort)) {
      value = effort;
    } else {
      const allowed = REASONING_EFFORTS.filter((level) => this.discoveredEfforts.includes(level));
      if (allowed.length > 0) {
        const rank = REASONING_EFFORTS.indexOf(effort);
        value = allowed.findLast((level) => REASONING_EFFORTS.indexOf(level) <= rank) ?? allowed[0] ?? null;
      } else {
        value = effort;
      }
    }
    if (!value) return;
    await this.peer
      .request("session/set_config_option", {
        sessionId: session.externalSessionId,
        configId: this.thoughtLevelConfigOptionId,
        value,
      })
      .catch(() => undefined);
  }

  // ------------------------------------------------------------------ Incoming ACP Notifications & Requests

  private handleNotification(method: string, rawParams: unknown): void {
    if (method !== "session/update") {
      return;
    }
    const params = asRecord(rawParams);
    const extId = params ? str(params["sessionId"]) : null;
    const update = params ? asRecord(params["update"]) : null;
    if (!extId || !update) {
      return;
    }
    const session = this.runtime.findByExternalSessionId(extId);
    const kind = str(update["sessionUpdate"]);
    if (kind === "current_model_update") {
      const nextModel = str(update["currentModelId"]) ?? str(update["modelId"]);
      if (session && nextModel) {
        this.runtime.recordModelResolved(session, nextModel);
      }
      return;
    }
    if (kind === "config_option_update") {
      const current = this.captureModelsFromSessionReply({ configOptions: update["configOptions"] });
      if (session && current) {
        this.runtime.recordModelResolved(session, current);
      }
      return;
    }
    if (kind === "usage_update") {
      if (session) {
        const used = Number(update["used"]);
        const size = Number(update["size"]);
        if (Number.isFinite(used) && used >= 0) {
          this.runtime.emitContextUsage(session, used, Number.isFinite(size) && size > 0 ? size : undefined);
        }
      }
      return;
    }
    const active = this.activeTurns.get(extId);
    if (!session || !active) {
      return;
    }
    switch (kind) {
      case "agent_message_chunk": {
        const content = asRecord(update["content"]);
        const text = content && content["type"] === "text" ? str(content["text"]) : str(update["text"]);
        if (text) {
          if (!active.messageItemId) {
            active.messageItemId = this.runtime.startAgentMessage(session, active.turnId);
          }
          this.runtime.deltaAgentMessage(session, active.turnId, active.messageItemId, text);
        }
        break;
      }
      case "agent_thought_chunk": {
        const content = asRecord(update["content"]);
        const text = content && content["type"] === "text" ? str(content["text"]) : str(update["text"]);
        if (text) {
          if (!active.reasoningItemId) {
            active.reasoningItemId = this.runtime.startReasoning(session, active.turnId);
          }
          this.runtime.deltaReasoning(session, active.turnId, active.reasoningItemId, text);
        }
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        const callId = str(update["toolCallId"]) ?? randomUUID();
        const title = str(update["title"]) ?? str(update["kind"]) ?? "tool";
        const toolKind = str(update["kind"]) ?? "other";
        const statusRaw = str(update["status"]);
        const rawInput = update["rawInput"];
        const argsStr =
          rawInput !== undefined
            ? typeof rawInput === "string"
              ? rawInput
              : JSON.stringify(rawInput)
            : undefined;

        let itemId = active.toolItems.get(callId);
        if (!itemId) {
          const isTainted = toolKind === "fetch" || toolKind === "search";
          itemId = this.runtime.startToolCall(session, active.turnId, {
            tool: toolKind === "search" ? "web_search" : toolKind === "fetch" ? "web_fetch" : title,
            args: argsStr,
            tainted: isTainted,
            ...(isTainted ? { taintTags: [toolKind] } : {}),
            extra: { callId, acpKind: toolKind },
          });
          active.toolItems.set(callId, itemId);
        }

        const formattedOutput = this.extractToolContent(update["content"], update["rawOutput"]);
        if (formattedOutput) {
          this.runtime.deltaToolOutput(session, active.turnId, itemId, formattedOutput);
        }

        if (statusRaw === "completed" || statusRaw === "failed") {
          this.runtime.completeToolCall(session, active.turnId, itemId, {
            status: statusRaw === "failed" ? "failed" : "completed",
            ...(statusRaw === "failed" ? { failureReason: formattedOutput || "Tool call failed." } : {}),
          });
        }
        break;
      }
      case "plan": {
        const entries = Array.isArray(update["entries"]) ? update["entries"] : [];
        const items = entries
          .map(asRecord)
          .filter((e): e is Record<string, unknown> => e !== null && typeof e["content"] === "string")
          .map((e, idx) => ({
            id: `plan_${idx + 1}`,
            content: String(e["content"]),
            status: str(e["status"]) ?? "pending",
          }));
        this.runtime.emitTodoList(session, active.turnId, items);
        break;
      }
      default:
        break;
    }
  }

  private async handleAgentRequest(method: string, rawParams: unknown): Promise<unknown> {
    const params = asRecord(rawParams) ?? {};
    switch (method) {
      case "session/request_permission": {
        const extId = str(params["sessionId"]);
        const session = extId ? this.runtime.findByExternalSessionId(extId) : null;
        const options = Array.isArray(params["options"]) ? params["options"].map(asRecord).filter(Boolean) : [];
        if (!session) {
          return { outcome: { outcome: "cancelled" } };
        }
        const toolCall = asRecord(params["toolCall"]);
        const title = str(toolCall?.["title"]) ?? "Action";
        const toolKind = str(toolCall?.["kind"]) ?? "tool";
        const locations = Array.isArray(toolCall?.["locations"]) ? toolCall!["locations"] : [];
        const firstPath = str(asRecord(locations[0])?.["path"]);
        const rawInput = toolCall?.["rawInput"];
        const commandText = str(asRecord(rawInput)?.["command"]);

        const turnId = session.activeTurnId ?? "turn";
        const isTaintedSource = toolKind === "fetch" || toolKind === "search";
        const decision = await this.runtime.requestApproval(session, turnId, {
          toolName: title,
          rawArgs: rawInput ? JSON.stringify(rawInput) : "",
          forcePrompt: isTaintedSource || this.runtime.hasTaintedToolCalls(session),
          subject: commandText
            ? { kind: "command", command: commandText, toolName: title }
            : firstPath || toolKind === "edit" || toolKind === "delete"
              ? { kind: "fileWrite", path: firstPath ?? title, toolName: title }
              : { kind: "tool", toolName: title },
        });

        if (!decision.allow) {
          const rejectOpt =
            options.find((o) => str(o?.["kind"]) === "reject_once") ??
            options.find((o) => String(o?.["kind"] ?? "").startsWith("reject"));
          if (rejectOpt && str(rejectOpt["optionId"])) {
            return { outcome: { outcome: "selected", optionId: str(rejectOpt["optionId"]) } };
          }
          return { outcome: { outcome: "cancelled" } };
        }

        const preferredKind = decision.scope === "session" ? "allow_always" : "allow_once";
        const allowOpt =
          options.find((o) => str(o?.["kind"]) === preferredKind) ??
          options.find((o) => String(o?.["kind"] ?? "").startsWith("allow")) ??
          options[0];
        const optionId = str(allowOpt?.["optionId"]) ?? "allow-once";
        return { outcome: { outcome: "selected", optionId } };
      }

      case "fs/read_text_file": {
        const extId = str(params["sessionId"]);
        const session = extId ? this.runtime.findByExternalSessionId(extId) : null;
        if (session?.sessionPolicy?.mode === "pure-inference") {
          throw new Error("Pure-inference orchestrator session cannot read workspace files.");
        }
        const root = session?.workspaceRoot ?? this.target.cwd;
        const path = str(params["path"]);
        if (!path) throw new Error("path is required.");
        const safe = await confinePath(root, path, {
          allowedReadOnlyLinkRoots: session?.sessionPolicy?.allowedReadOnlyLinkRoots,
        });
        const realRoot = await realpath(resolve(root)).catch(() => resolve(root));
        const protectedReason = isProtectedProjectPath(relative(realRoot, safe));
        if (protectedReason) {
          throw new Error(protectedReason);
        }
        const text = await readFile(safe, "utf8");
        const line = typeof params["line"] === "number" ? Math.max(1, params["line"]) : null;
        const limit = typeof params["limit"] === "number" ? Math.max(1, params["limit"]) : null;
        if (line !== null || limit !== null) {
          const lines = text.split("\n");
          const start = (line ?? 1) - 1;
          const end = limit !== null ? start + limit : lines.length;
          return { content: lines.slice(start, end).join("\n") };
        }
        return { content: text };
      }

      case "fs/write_text_file": {
        const extId = str(params["sessionId"]);
        const session = extId ? this.runtime.findByExternalSessionId(extId) : null;
        if (
          session &&
          (session.sessionPolicy?.mode === "read-only" ||
            session.sessionPolicy?.mode === "pure-inference" ||
            session.approvalMode === "denyUnmatched")
        ) {
          throw new Error("File writes are disabled in read-only or pure-inference mode.");
        }
        const root = session?.workspaceRoot ?? this.target.cwd;
        const path = str(params["path"]);
        const content = typeof params["content"] === "string" ? params["content"] : "";
        if (!path) throw new Error("path is required.");
        const safe = await confinePath(root, path, { allowMissingLeaf: true });
        const realRoot = await realpath(resolve(root)).catch(() => resolve(root));
        const protectedReason = isProtectedProjectPath(relative(realRoot, safe));
        if (protectedReason) {
          throw new Error(protectedReason);
        }
        if (session) {
          const decision = await this.runtime.requestApproval(session, session.activeTurnId ?? "turn", {
            toolName: "fs/write_text_file",
            forcePrompt: this.runtime.hasTaintedToolCalls(session),
            subject: { kind: "fileWrite", path: safe, toolName: "Write file" },
          });
          if (!decision.allow) {
            throw new Error(decision.feedback ?? "File write denied by user.");
          }
        }
        await mkdir(dirname(safe), { recursive: true });
        await writeFile(safe, content, "utf8");
        return {};
      }

      case "terminal/create": {
        const extId = str(params["sessionId"]) ?? "";
        const session = extId ? this.runtime.findByExternalSessionId(extId) : null;
        if (
          session &&
          (session.sessionPolicy?.mode === "read-only" ||
            session.sessionPolicy?.mode === "pure-inference" ||
            session.approvalMode === "denyUnmatched")
        ) {
          throw new Error("Terminal execution is disabled in read-only or pure-inference mode.");
        }
        const root = session?.workspaceRoot ?? this.target.cwd;
        const command = str(params["command"]);
        if (!command) throw new Error("command is required.");
        const args = Array.isArray(params["args"]) ? params["args"].map(String) : [];
        const cwdParam = str(params["cwd"]);
        const cwd = cwdParam ? await confinePath(root, cwdParam) : await confinePath(root, ".");
        const fullCmd = [command, ...args].join(" ").trim();
        if (session) {
          const decision = await this.runtime.requestApproval(session, session.activeTurnId ?? "turn", {
            toolName: "terminal/create",
            rawArgs: fullCmd,
            forcePrompt: this.runtime.hasTaintedToolCalls(session),
            subject: { kind: "command", command: fullCmd, toolName: "Terminal command" },
          });
          if (!decision.allow) {
            throw new Error(decision.feedback ?? "Terminal command denied by user.");
          }
        }
        const terminalId = `term_${randomUUID()}`;
        const policy = session?.sessionPolicy;
        const useBwrap =
          process.platform === "linux" &&
          Boolean(policy?.disableNetwork || policy?.worktreeTmpDir) &&
          probeBwrapAvailability();
        const realRoot = await realpath(resolve(root)).catch(() => resolve(root));
        const spawnCmd = useBwrap ? "bwrap" : command;
        const spawnArgs = useBwrap
          ? buildBwrapArgs(
              {
                writableRoot: realRoot,
                gitCommonDir: policy?.gitCommonDir ?? null,
                roLinkRoots: policy?.allowedReadOnlyLinkRoots,
                extraWritableDirs: policy?.worktreeTmpDir ? [policy.worktreeTmpDir] : undefined,
                maskDataDir: policy?.maskDataDir ?? null,
                unshareNet: policy?.disableNetwork !== false,
                chdir: cwd,
              },
              command,
              args,
            )
          : args;
        const child = spawn(spawnCmd, spawnArgs, {
          cwd,
          env: scrubbedTerminalEnv(policy),
          windowsHide: true,
          detached: process.platform !== "win32",
        });
        let resolveExit!: (val: { exitCode: number | null; signal: string | null }) => void;
        const exited = new Promise<{ exitCode: number | null; signal: string | null }>((r) => {
          resolveExit = r;
        });
        const managed: ManagedTerminal = {
          id: terminalId,
          sessionId: extId,
          canonicalSessionId: session?.sessionId ?? extId,
          child,
          output: "",
          truncated: false,
          exitCode: null,
          signal: null,
          requestedSignal: null,
          exited,
        };
        const append = (chunk: Buffer) => {
          const text = chunk.toString("utf8");
          if (managed.output.length < MAX_TERMINAL_BUFFER) {
            const combined = managed.output + text;
            if (combined.length > MAX_TERMINAL_BUFFER) {
              managed.truncated = true;
              managed.output = combined.slice(0, MAX_TERMINAL_BUFFER);
            } else {
              managed.output = combined;
            }
          } else if (text.length > 0) {
            managed.truncated = true;
          }
        };
        child.stdout?.on("data", append);
        child.stderr?.on("data", append);
        child.on("close", (code, sig) => {
          managed.exitCode = code;
          managed.signal = sig ? String(sig) : managed.requestedSignal;
          resolveExit({ exitCode: code, signal: managed.signal });
        });
        child.on("error", (err) => {
          append(Buffer.from(`${err.message}\n`, "utf8"));
          managed.exitCode = 1;
          resolveExit({ exitCode: 1, signal: null });
        });
        this.terminals.set(terminalId, managed);
        return { terminalId };
      }

      case "terminal/output": {
        const terminalId = str(params["terminalId"]);
        const term = terminalId ? this.terminals.get(terminalId) : undefined;
        if (!term) throw new Error("Unknown terminalId.");
        return {
          output: term.output,
          truncated: term.truncated,
          ...(term.exitCode !== null || term.signal !== null
            ? { exitStatus: { exitCode: term.exitCode, signal: term.signal } }
            : {}),
        };
      }

      case "terminal/wait_for_exit": {
        const terminalId = str(params["terminalId"]);
        const term = terminalId ? this.terminals.get(terminalId) : undefined;
        if (!term) throw new Error("Unknown terminalId.");
        const status = await term.exited;
        return { exitCode: status.exitCode, signal: status.signal };
      }

      case "terminal/kill": {
        const terminalId = str(params["terminalId"]);
        const term = terminalId ? this.terminals.get(terminalId) : undefined;
        if (term) {
          term.requestedSignal = "SIGTERM";
          await killProcessTree(term.child, { detached: process.platform !== "win32" });
        }
        return {};
      }

      case "terminal/release": {
        const terminalId = str(params["terminalId"]);
        const term = terminalId ? this.terminals.get(terminalId) : undefined;
        if (term) {
          this.terminals.delete(terminalId!);
          void killProcessTree(term.child, { detached: process.platform !== "win32" });
        }
        return {};
      }

      default:
        throw new Error(`Unsupported ACP client method: ${method}`);
    }
  }

  // ------------------------------------------------------------------ Formatting Helpers

  private captureModelsFromSessionReply(reply: Record<string, unknown> | null): string | null {
    if (!reply) {
      return null;
    }
    let currentModelId: string | null = null;
    const modesBlock = asRecord(reply["modes"]);
    if (modesBlock) {
      const rawModes = Array.isArray(modesBlock["availableModes"]) ? modesBlock["availableModes"] : [];
      const nextModes: string[] = [];
      for (const entry of rawModes) {
        const rec = asRecord(entry);
        const modeId =
          str(rec?.["id"]) ??
          str(rec?.["modeId"]) ??
          (typeof entry === "string" && entry.length > 0 ? entry : null);
        if (modeId && !nextModes.includes(modeId)) {
          nextModes.push(modeId);
        }
      }
      if (nextModes.length > 0) {
        this.availableModes = nextModes;
      }
    }
    const configOptions = Array.isArray(reply["configOptions"]) ? reply["configOptions"] : [];

    // Extract reasoning / thought level stops if advertised via ACP configOptions
    const discoveredEfforts: string[] = [];
    for (const rawOpt of configOptions) {
      const opt = asRecord(rawOpt);
      if (!opt) continue;
      const cat = str(opt["category"]) ?? str(opt["id"]);
      if (cat === "thought_level" || cat === "reasoning_effort") {
        this.thoughtLevelConfigOptionId = str(opt["id"]) ?? cat;
        const optsList = Array.isArray(opt["options"]) ? opt["options"] : [];
        for (const entry of optsList) {
          const item = asRecord(entry);
          const val = str(item?.["value"]);
          if (val && !discoveredEfforts.includes(val)) {
            discoveredEfforts.push(val);
          }
        }
      }
    }
    if (discoveredEfforts.length > 0) {
      this.discoveredEfforts = discoveredEfforts;
    }

    const modelsBlock = asRecord(reply["models"]);
    if (modelsBlock) {
      currentModelId = str(modelsBlock["currentModelId"]) ?? currentModelId;
      const available = Array.isArray(modelsBlock["availableModels"]) ? modelsBlock["availableModels"] : [];
      available.forEach((entry, idx) => {
        const m = asRecord(entry);
        const id = str(m?.["modelId"]) ?? str(m?.["id"]);
        if (!m || !id) return;
        const contextLimit =
          typeof m["contextWindow"] === "number"
            ? m["contextWindow"]
            : typeof m["contextLimit"] === "number"
              ? m["contextLimit"]
              : null;
        this.discoveredModels.set(id, {
          modelId: id,
          displayLabel: str(m["name"]) ?? str(m["displayName"]) ?? str(m["displayLabel"]) ?? id,
          description: str(m["description"]) ?? "",
          providerId: this.providerId,
          isDefault: currentModelId ? id === currentModelId : idx === 0,
          ...(contextLimit !== null ? { contextLimit, contextWindowTokens: contextLimit } : {}),
          ...(discoveredEfforts.length > 0
            ? { variants: discoveredEfforts, supportedReasoningEfforts: discoveredEfforts }
            : {}),
        });
      });
    }

    for (const rawOpt of configOptions) {
      const opt = asRecord(rawOpt);
      if (!opt) continue;
      const cat = str(opt["category"]);
      const optId = str(opt["id"]);
      if (cat !== "model" && optId !== "model") {
        continue;
      }
      this.modelConfigOptionId = optId ?? "model";
      const currentVal = str(opt["currentValue"]);
      if (currentVal) {
        currentModelId = currentModelId ?? currentVal;
      }
      const rawOptions = Array.isArray(opt["options"]) ? opt["options"] : [];
      const flatOptions: Record<string, unknown>[] = [];
      for (const item of rawOptions) {
        const rec = asRecord(item);
        if (!rec) continue;
        if (Array.isArray(rec["options"])) {
          for (const sub of rec["options"]) {
            const subRec = asRecord(sub);
            if (subRec) flatOptions.push(subRec);
          }
        } else {
          flatOptions.push(rec);
        }
      }
      flatOptions.forEach((m, idx) => {
        const id = str(m["value"]) ?? str(m["modelId"]) ?? str(m["id"]);
        if (!id) return;
        this.discoveredModels.set(id, {
          modelId: id,
          displayLabel: str(m["name"]) ?? str(m["displayLabel"]) ?? id,
          description: str(m["description"]) ?? "",
          providerId: this.providerId,
          isDefault: currentVal ? id === currentVal : idx === 0,
          ...(discoveredEfforts.length > 0
            ? { variants: discoveredEfforts, supportedReasoningEfforts: discoveredEfforts }
            : {}),
        });
      });
    }

    if (currentModelId && this.discoveredModels.size > 0) {
      for (const [id, entry] of this.discoveredModels) {
        entry["isDefault"] = id === currentModelId;
      }
    }

    return currentModelId;
  }

  private extractToolContent(content: unknown, rawOutput: unknown): string {
    const parts: string[] = [];
    if (Array.isArray(content)) {
      for (const block of content) {
        const r = asRecord(block);
        if (!r) continue;
        if (r["type"] === "diff") {
          const path = str(r["path"]) ?? "file";
          const oldText = typeof r["oldText"] === "string" ? r["oldText"] : "";
          const newText = typeof r["newText"] === "string" ? r["newText"] : "";
          parts.push(`--- a/${path}\n+++ b/${path}\n-${oldText.split("\n").join("\n-")}\n+${newText.split("\n").join("\n+")}\n`);
        } else if (r["type"] === "content") {
          const inner = asRecord(r["content"]);
          if (inner && typeof inner["text"] === "string") {
            parts.push(inner["text"]);
          }
        } else if (typeof r["text"] === "string") {
          parts.push(r["text"]);
        }
      }
    }
    if (parts.length === 0 && rawOutput !== undefined && rawOutput !== null) {
      parts.push(typeof rawOutput === "string" ? rawOutput : JSON.stringify(rawOutput, null, 2));
    }
    return parts.join("\n");
  }

  private buildHistoryRecap(session: CanonicalSessionState): string | null {
    const packetMessages: WorkingPacketMessage[] = [];
    const lines: string[] = [];
    for (const item of session.items.values()) {
      if (item["kind"] === "userMessage" && typeof item["text"] === "string") {
        packetMessages.push({ role: "user", text: item["text"] });
        lines.push(`User: ${item["text"]}`);
      } else if (item["kind"] === "agentMessage" && typeof item["text"] === "string") {
        packetMessages.push({ role: "assistant", text: item["text"] });
        lines.push(`Assistant: ${item["text"]}`);
      } else if (item["kind"] === "toolCall") {
        const out =
          typeof item["visibleOutput"] === "string" && item["visibleOutput"].length > 0
            ? item["visibleOutput"]
            : typeof item["output"] === "string"
              ? item["output"]
              : typeof item["failureReason"] === "string"
                ? item["failureReason"]
                : "";
        if (out) {
          packetMessages.push({ role: "tool", text: out });
        }
      } else if (item["kind"] === "error") {
        const rawErr =
          typeof item["message"] === "string" && item["message"].trim().length > 0
            ? item["message"].trim()
            : typeof item["text"] === "string" && item["text"].trim().length > 0
              ? item["text"].trim()
              : "";
        if (rawErr) {
          const tagged = /^error\b/i.test(rawErr) ? rawErr : `Error: ${rawErr}`;
          packetMessages.push({ role: "tool", text: tagged });
          lines.push(`Error: ${rawErr}`);
        }
      }
    }
    if (packetMessages.length === 0) return null;
    const packet = projectWorkingMemoryPacket({
      sessionId: session.sessionId,
      project: session.workspaceRoot,
      providerId: this.providerId,
      reason: "provider_switch",
      messages: packetMessages,
      taintTags: session.taintedToolCallIds.size > 0 ? ["tainted_session"] : [],
    });
    const renderedPacket = renderWorkingMemoryPacket(packet);
    const recent = lines.slice(-12).join("\n\n");
    return recent
      ? `${renderedPacket}\n\n[Prior conversation context]\n${recent}\n[End of prior context]`
      : renderedPacket;
  }
}
