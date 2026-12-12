import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { ServeExit, ServeTarget } from "../mspHost.js";
import {
  REASONING_EFFORTS,
  type ApprovalMode,
  type CommandConnection,
  type ReasoningEffort,
  type SubscriptionExtraLimit,
  type SubscriptionUsage,
  type UsageWindow,
} from "../sessions.js";
import {
  CanonicalSessionRuntime,
  type CanonicalSessionState,
  type CanonicalTurnContext,
} from "./canonicalRuntime.js";
import { StdioJsonRpcPeer, type StdioJsonRpcPeerOptions } from "./jsonRpcStdio.js";
import {
  CODEX_CAPABILITIES,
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

function mapCodexApprovalPolicy(mode: ApprovalMode): string {
  switch (mode) {
    case "allowAll":
      return "never";
    case "denyUnmatched":
      return "untrusted";
    case "onRequest":
    case "promptUnmatched":
    default:
      return "on-request";
  }
}

interface CodexModelCatalog {
  models: Record<string, unknown>[];
  source: string;
}

interface ActiveCodexTurn {
  canonicalTurnId: string;
  externalTurnId: string | null;
  startedAtMs: number;
  lastUsageAtMs: number;
  itemMap: Map<string, string>;
  resolve: () => void;
  reject: (err: Error) => void;
}

export interface CodexAppServerHostOptions extends StdioJsonRpcPeerOptions {
  journal?: SessionJournal;
}

/**
 * OpenAI Codex CLI (`codex app-server --listen stdio://`) host over JSON-RPC 2.0 JSONL.
 * Supports ChatGPT Plus, Pro, Team, Edu, and Enterprise logins via `codex login`.
 */
export class CodexAppServerHost implements AgentHost {
  readonly providerId = "codex" as const;
  readonly capabilities: ProviderCapabilities = CODEX_CAPABILITIES;
  private catalogRequest: Promise<CodexModelCatalog | null> | null = null;
  private effortCatalog: { catalog: CodexModelCatalog | null; expiresAt: number } | null = null;
  private readonly peer: StdioJsonRpcPeer;
  private readonly runtime: CanonicalSessionRuntime;
  private readonly activeTurns = new Map<string, ActiveCodexTurn>();

  constructor(
    target: ServeTarget,
    options: CodexAppServerHostOptions = {},
  ) {
    this.peer = new StdioJsonRpcPeer(target, options);
    this.runtime = new CanonicalSessionRuntime({
      providerId: this.providerId,
      capabilities: this.capabilities,
      journal: options.journal,
      onStartSession: (opts) => this.handleStartSession(opts),
      onResumeSession: (session) => this.handleResumeSession(session),
      onRunTurn: (ctx) => this.handleRunTurn(ctx),
      onSteerTurn: (session, _turnId, text) => this.handleSteerTurn(session, text),
      onInterruptTurn: (session) => this.handleInterruptTurn(session),
      onListModels: () => this.handleListModels(),
      onCompactSession: (session) => this.handleCompactSession(session),
      onForkSession: (source) => this.handleForkSession(source),
      onReadUsage: () => this.refreshRateLimits(),
    });

    this.peer.onProtocolError((err) => this.runtime.reportProtocolError(err));
    this.peer.onNotification((method, params) => this.handleNotification(method, params));
    this.peer.onRequest((method, params) => this.handleServerRequest(method, params));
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
          clientInfo: {
            name: "ancilla",
            title: "Ancilla",
            version: clientVersion,
          },
          capabilities: {
            experimentalApi: true,
          },
        },
        this.peer.startTimeoutMs,
      );
      this.peer.notify("initialized", {});
      void this.refreshRateLimits();
      const record = asRecord(initResult);
      return {
        initializeResult: {
          ...record,
          serverInfo: {
            name: "codex-app-server",
            version: str(record?.["userAgent"]) ?? "codex",
          },
        },
        fingerprintWarning: null,
      };
    } catch (error) {
      await this.peer.close().catch(() => undefined);
      throw error;
    }
  }

  close(): Promise<ServeExit> {
    for (const [threadId, active] of this.activeTurns) {
      this.activeTurns.delete(threadId);
      active.reject(new Error("Codex app-server host closed."));
    }
    return this.peer.close();
  }

  forgetSession(sessionId: string): void {
    const existing = this.runtime.getSession(sessionId);
    if (existing?.externalSessionId) {
      this.activeTurns.delete(existing.externalSessionId);
    }
    this.runtime.forgetSession(sessionId);
  }

  // ------------------------------------------------------------------ Session & Turn Hooks

  private async handleStartSession(opts: {
    sessionId: string;
    workspaceRoot: string;
    approvalMode: ApprovalMode;
    modelId: string | null;
    sessionPolicy?: SessionExecutionPolicy;
  }): Promise<{ externalSessionId?: string | null; modelId?: string | null }> {
    const startParams: Record<string, unknown> = {
      cwd: opts.workspaceRoot,
      approvalPolicy: mapCodexApprovalPolicy(opts.approvalMode),
      ...(opts.modelId ? { model: opts.modelId } : {}),
    };
    if (opts.sessionPolicy) {
      startParams["ephemeral"] = opts.sessionPolicy.ephemeral ?? true;
      startParams["sandbox"] = opts.sessionPolicy.mode === "workspace-write" ? "workspace-write" : "read-only";
    }
    const res = asRecord(await this.peer.request("thread/start", startParams));
    const thread = asRecord(res?.["thread"]);
    const threadId = str(thread?.["id"]) ?? str(res?.["threadId"]);
    const model = str(res?.["model"]) ?? opts.modelId;
    return { externalSessionId: threadId, modelId: model };
  }

  private async handleResumeSession(
    session: CanonicalSessionState,
  ): Promise<{ externalSessionId?: string | null; modelId?: string | null }> {
    if (session.externalSessionId) {
      try {
        const res = asRecord(
          await this.peer.request("thread/resume", {
            threadId: session.externalSessionId,
          }),
        );
        const thread = asRecord(res?.["thread"]);
        return {
          externalSessionId: str(thread?.["id"]) ?? session.externalSessionId,
          modelId: str(res?.["model"]) ?? session.modelId,
        };
      } catch {
        /* Fall back to starting a fresh thread */
      }
    }
    return this.handleStartSession({
      sessionId: session.sessionId,
      workspaceRoot: session.workspaceRoot,
      approvalMode: session.approvalMode,
      modelId: session.modelId,
      ...(session.sessionPolicy ? { sessionPolicy: session.sessionPolicy } : {}),
    });
  }

  private async handleForkSession(source: CanonicalSessionState): Promise<{ externalSessionId?: string | null }> {
    if (source.externalSessionId) {
      try {
        const res = asRecord(
          await this.peer.request("thread/fork", {
            threadId: source.externalSessionId,
          }),
        );
        const thread = asRecord(res?.["thread"]);
        return { externalSessionId: str(thread?.["id"]) };
      } catch {
        /* Fall back to fresh thread */
      }
    }
    const created = await this.handleStartSession({
      sessionId: randomUUID(),
      workspaceRoot: source.workspaceRoot,
      approvalMode: source.approvalMode,
      modelId: source.modelId,
    });
    return { externalSessionId: created.externalSessionId };
  }

  private async handleCompactSession(session: CanonicalSessionState): Promise<unknown> {
    if (!session.externalSessionId) {
      return { ok: true };
    }
    return this.peer.request("thread/compact/start", { threadId: session.externalSessionId });
  }

  private handleListModels(): Promise<CodexModelCatalog | null> {
    if (!this.catalogRequest) {
      this.catalogRequest = this.readModelCatalog().then(catalog => {
        this.effortCatalog = { catalog, expiresAt: Date.now() + (catalog ? 60_000 : 5_000) };
        return catalog;
      }).finally(() => { this.catalogRequest = null; });
    }
    return this.catalogRequest;
  }

  private async effortForTurn(modelId: string | null, requested: ReasoningEffort | null): Promise<ReasoningEffort | undefined> {
    if (!modelId || !requested) return undefined;
    const cached = this.effortCatalog;
    let catalog = cached?.catalog;
    if (!cached || cached.expiresAt <= Date.now()) {
      // A slow catalog can finish in the background for later turns.
      const deadline = new AbortController();
      try {
        catalog = await Promise.race([
          this.handleListModels(),
          delay(750, null, { signal: deadline.signal, ref: false }),
        ]);
      } finally {
        deadline.abort();
      }
    }

    const model = catalog?.models.find(row => row["modelId"] === modelId);
    const efforts = model?.["supportedReasoningEfforts"];
    if (!Array.isArray(efforts) || !efforts.length) return undefined;
    const allowed = REASONING_EFFORTS.filter(level => efforts.includes(level));
    const rank = REASONING_EFFORTS.indexOf(requested);
    return allowed.findLast(level => REASONING_EFFORTS.indexOf(level) <= rank) ?? allowed[0];
  }

  private async readModelCatalog(): Promise<CodexModelCatalog | null> {
    try {
      const rawEntries: Record<string, unknown>[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 5; page += 1) {
        const res = asRecord(await this.peer.request("model/list", cursor ? { cursor } : {}, 5_000));
        const rows = Array.isArray(res?.["data"])
          ? res["data"]
          : Array.isArray(res?.["models"])
            ? res["models"]
            : [];
        for (const entry of rows) {
          const m = asRecord(entry);
          if (m && m["hidden"] !== true) {
            rawEntries.push(m);
          }
        }
        const nextCursor = str(res?.["nextCursor"]);
        if (!nextCursor || nextCursor === cursor) {
          break;
        }
        cursor = nextCursor;
      }
      const anyExplicitDefault = rawEntries.some((m) => typeof m["isDefault"] === "boolean");
      const models: Record<string, unknown>[] = [];
      for (const m of rawEntries) {
        const id = str(m["model"]) ?? str(m["id"]) ?? str(m["modelId"]);
        if (!id) continue;
        const effortsRaw = Array.isArray(m["supportedReasoningEfforts"]) ? m["supportedReasoningEfforts"] : [];
        const efforts = effortsRaw
          .map((e) => {
            if (typeof e === "string") return e;
            const rec = asRecord(e);
            return str(rec?.["reasoningEffort"]) ?? str(rec?.["tier"]);
          })
          .filter((e): e is string => Boolean(e));
        const contextLimit =
          num(m["contextWindow"]) ??
          num(m["contextWindowTokens"]) ??
          num(m["contextLimit"]) ??
          num(m["maxInputTokens"]) ??
          num(m["inputTokenLimit"]);
        const outputLimit = num(m["maxOutputTokens"]) ?? num(m["outputLimit"]) ?? num(m["outputTokenLimit"]);
        models.push({
          modelId: id,
          displayLabel: str(m["displayName"]) ?? str(m["displayLabel"]) ?? id,
          description: str(m["description"]) ?? "",
          providerId: this.providerId,
          ...(anyExplicitDefault ? { isDefault: m["isDefault"] === true } : {}),
          ...(contextLimit !== null ? { contextLimit, contextWindowTokens: contextLimit } : {}),
          ...(outputLimit !== null ? { outputLimit } : {}),
          ...(efforts.length > 0 ? { variants: efforts, supportedReasoningEfforts: efforts } : {}),
          ...(str(m["defaultReasoningEffort"]) ? { defaultReasoningEffort: str(m["defaultReasoningEffort"]) } : {}),
        });
      }
      return models.length > 0 ? { models, source: "providerCatalog" } : null;
    } catch {
      return null;
    }
  }

  private async handleRunTurn(ctx: CanonicalTurnContext): Promise<void> {
    const { session, turnId, prompt, images } = ctx;
    if (!session.externalSessionId) {
      const created = await this.handleStartSession({
        sessionId: session.sessionId,
        workspaceRoot: session.workspaceRoot,
        approvalMode: session.approvalMode,
        modelId: session.modelId,
        ...(session.sessionPolicy ? { sessionPolicy: session.sessionPolicy } : {}),
      });
      session.externalSessionId = created.externalSessionId ?? null;
    }
    const threadId = session.externalSessionId;
    if (!threadId) {
      throw new Error("Codex app-server did not return a threadId.");
    }

    const input: Record<string, unknown>[] = [];
    if (prompt.length > 0) {
      input.push({ type: "text", text: prompt });
    }
    for (const img of images) {
      input.push({
        type: "image",
        url: `data:${img.mediaType};base64,${img.base64Data}`,
      });
    }

    const reasoningEffort = await this.effortForTurn(session.modelId, ctx.reasoningEffort);
    if (ctx.signal.aborted) return;

    let resolveDone!: () => void;
    let rejectDone!: (err: Error) => void;
    const done = new Promise<void>((res, rej) => {
      resolveDone = res;
      rejectDone = rej;
    });

    const startedAtMs = Date.now();
    const active: ActiveCodexTurn = {
      canonicalTurnId: turnId,
      externalTurnId: null,
      startedAtMs,
      lastUsageAtMs: startedAtMs,
      itemMap: new Map(),
      resolve: resolveDone,
      reject: rejectDone,
    };
    this.activeTurns.set(threadId, active);

    try {
      const policy = session.sessionPolicy;
      const sandboxPolicy = policy
        ? policy.mode === "workspace-write"
          ? {
              type: "workspaceWrite",
              writableRoots: [session.workspaceRoot],
              networkAccess: false,
              excludeTmpdirEnvVar: false,
              excludeSlashTmp: true,
            }
          : {
              type: "readOnly",
              networkAccess: false,
            }
        : undefined;
      const turnStartBase: Record<string, unknown> = {
        threadId,
        input,
        cwd: session.workspaceRoot,
        approvalPolicy: mapCodexApprovalPolicy(session.approvalMode),
        ...(session.modelId ? { model: session.modelId } : {}),
        ...(reasoningEffort ? { effort: reasoningEffort } : {}),
        ...(policy?.jsonSchema ? { outputSchema: policy.jsonSchema } : {}),
      };
      let replyRaw: unknown;
      try {
        replyRaw = await this.peer.request("turn/start", {
          ...turnStartBase,
          ...(sandboxPolicy ? { sandboxPolicy } : {}),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (
          sandboxPolicy &&
          process.platform === "win32" &&
          /codex-windows-sandbox|cap_sid|sandbox/i.test(msg)
        ) {
          console.warn(
            `[codex] Windows native sandbox setup unavailable (${msg}); falling back to process-mediated Tier B turn execution.`,
          );
          replyRaw = await this.peer.request("turn/start", turnStartBase);
        } else {
          throw err;
        }
      }
      const reply = asRecord(replyRaw);
      const turnObj = asRecord(reply?.["turn"]);
      active.externalTurnId = str(turnObj?.["id"]) ?? str(reply?.["turnId"]);
      if (turnObj?.["status"] === "completed") {
        active.resolve();
      } else if (turnObj?.["status"] === "failed") {
        const errMsg = str(asRecord(turnObj["error"])?.["message"]) ?? "Codex turn failed.";
        active.reject(new Error(errMsg));
      }
      await done;
    } finally {
      this.activeTurns.delete(threadId);
    }
  }

  private async handleSteerTurn(session: CanonicalSessionState, text: string): Promise<void> {
    const threadId = session.externalSessionId;
    const active = threadId ? this.activeTurns.get(threadId) : undefined;
    if (!threadId || !active?.externalTurnId) {
      throw new Error("No active Codex turn to steer.");
    }
    await this.peer.request("turn/steer", {
      threadId,
      expectedTurnId: active.externalTurnId,
      input: [{ type: "text", text }],
    });
  }

  private async handleInterruptTurn(session: CanonicalSessionState): Promise<void> {
    const threadId = session.externalSessionId;
    const active = threadId ? this.activeTurns.get(threadId) : undefined;
    if (!threadId) return;
    await this.peer
      .request("turn/interrupt", {
        threadId,
        ...(active?.externalTurnId ? { turnId: active.externalTurnId } : {}),
      })
      .catch(() => undefined);
    active?.resolve();
  }

  // ------------------------------------------------------------------ Notifications & Approvals

  private handleNotification(method: string, rawParams: unknown): void {
    const params = asRecord(rawParams) ?? {};

    if (method === "account/rateLimits/updated") {
      // Pass full params so `rateLimitsByLimitId` fallbacks and extra model-specific buckets are preserved.
      const parsed = this.parseRateLimits(params);
      if (parsed) {
        this.runtime.updateSubscriptionUsage(parsed);
      }
      return;
    }

    const threadId = str(params["threadId"]) ?? str(asRecord(params["thread"])?.["id"]);
    if (!threadId) return;
    const session = this.runtime.findByExternalSessionId(threadId);
    const active = this.activeTurns.get(threadId);
    if (!session) return;
    const turnId = active?.canonicalTurnId ?? session.activeTurnId ?? "turn";

    switch (method) {
      case "turn/started": {
        const turnObj = asRecord(params["turn"]);
        if (active && turnObj && str(turnObj["id"])) {
          active.externalTurnId = str(turnObj["id"]);
        }
        break;
      }

      case "item/started": {
        const item = asRecord(params["item"]);
        const extItemId = item ? str(item["id"]) : null;
        const itemType = item ? str(item["type"]) : null;
        if (!item || !extItemId || !itemType || !active) break;

        if (itemType === "agentMessage") {
          const canonicalId = this.runtime.startAgentMessage(session, turnId);
          active.itemMap.set(extItemId, canonicalId);
        } else if (itemType === "reasoning") {
          const canonicalId = this.runtime.startReasoning(session, turnId);
          active.itemMap.set(extItemId, canonicalId);
        } else if (itemType === "commandExecution") {
          const cmd = str(item["command"]) ?? "";
          const canonicalId = this.runtime.startToolCall(session, turnId, {
            tool: "shell",
            commandText: cmd,
            args: JSON.stringify({ command: cmd, cwd: str(item["cwd"]) }),
          });
          active.itemMap.set(extItemId, canonicalId);
        } else if (itemType === "fileChange") {
          const changes = Array.isArray(item["changes"]) ? item["changes"] : [];
          const canonicalId = this.runtime.startToolCall(session, turnId, {
            tool: "edit_file",
            args: JSON.stringify({ changes }),
          });
          active.itemMap.set(extItemId, canonicalId);
        } else if (itemType === "webSearch") {
          const query = str(item["query"]) ?? "";
          const canonicalId = this.runtime.startToolCall(session, turnId, {
            tool: "web_search",
            args: JSON.stringify({ query }),
            tainted: true,
            taintTags: ["web_search"],
          });
          active.itemMap.set(extItemId, canonicalId);
        } else if (itemType === "mcpToolCall") {
          const toolName = `${str(item["server"]) ?? "mcp"}:${str(item["tool"]) ?? "call"}`;
          const canonicalId = this.runtime.startToolCall(session, turnId, {
            tool: toolName,
            args: item["arguments"] ? JSON.stringify(item["arguments"]) : undefined,
          });
          active.itemMap.set(extItemId, canonicalId);
        }
        break;
      }

      case "item/agentMessage/delta": {
        const extItemId = str(params["itemId"]);
        const delta = typeof params["delta"] === "string" ? params["delta"] : "";
        if (!extItemId || !delta || !active) break;
        let canonicalId = active.itemMap.get(extItemId);
        if (!canonicalId) {
          canonicalId = this.runtime.startAgentMessage(session, turnId);
          active.itemMap.set(extItemId, canonicalId);
        }
        this.runtime.deltaAgentMessage(session, turnId, canonicalId, delta);
        break;
      }

      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        const extItemId = str(params["itemId"]);
        const delta = typeof params["delta"] === "string" ? params["delta"] : "";
        if (!extItemId || !delta || !active) break;
        let canonicalId = active.itemMap.get(extItemId);
        if (!canonicalId) {
          canonicalId = this.runtime.startReasoning(session, turnId);
          active.itemMap.set(extItemId, canonicalId);
        }
        this.runtime.deltaReasoning(session, turnId, canonicalId, delta);
        break;
      }

      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta": {
        const extItemId = str(params["itemId"]);
        const delta = typeof params["delta"] === "string" ? params["delta"] : "";
        if (!extItemId || !delta || !active) break;
        const canonicalId = active.itemMap.get(extItemId);
        if (canonicalId) {
          this.runtime.deltaToolOutput(session, turnId, canonicalId, delta);
        }
        break;
      }

      case "item/completed": {
        const item = asRecord(params["item"]);
        const extItemId = item ? str(item["id"]) : null;
        const itemType = item ? str(item["type"]) : null;
        if (!item || !extItemId || !itemType || !active) break;
        const canonicalId = active.itemMap.get(extItemId);

        if (itemType === "agentMessage") {
          const text = str(item["text"]);
          const id = canonicalId ?? this.runtime.startAgentMessage(session, turnId);
          this.runtime.completeAgentMessage(session, turnId, id, text ?? undefined);
        } else if (itemType === "reasoning") {
          const summary = Array.isArray(item["summary"]) ? item["summary"].map(String) : undefined;
          const id = canonicalId ?? this.runtime.startReasoning(session, turnId);
          this.runtime.completeReasoning(session, turnId, id, summary);
        } else if (itemType === "commandExecution") {
          const id = canonicalId ?? this.runtime.startToolCall(session, turnId, { tool: "shell" });
          const exitCode = num(item["exitCode"]);
          const failed = item["status"] === "failed" || item["status"] === "declined" || (exitCode !== null && exitCode !== 0);
          this.runtime.completeToolCall(session, turnId, id, {
            status: failed ? "failed" : "completed",
            output: str(item["aggregatedOutput"]) ?? undefined,
            exitCode,
            durationMs: num(item["durationMs"]) ?? undefined,
          });
        } else if (itemType === "fileChange") {
          const id = canonicalId ?? this.runtime.startToolCall(session, turnId, { tool: "edit_file" });
          const changes = Array.isArray(item["changes"]) ? item["changes"] : [];
          const diffs = changes
            .map(asRecord)
            .filter(Boolean)
            .map((c) => str(c!["diff"]) ?? `${str(c!["kind"]) ?? "edit"} ${str(c!["path"]) ?? ""}`)
            .join("\n");
          this.runtime.completeToolCall(session, turnId, id, {
            status: item["status"] === "failed" || item["status"] === "declined" ? "failed" : "completed",
            output: diffs || undefined,
          });
        } else if (itemType === "webSearch" || itemType === "mcpToolCall") {
          const isWebSearch = itemType === "webSearch";
          const id =
            canonicalId ??
            this.runtime.startToolCall(session, turnId, {
              tool: isWebSearch ? "web_search" : itemType,
              ...(isWebSearch ? { tainted: true, taintTags: ["web_search"] } : {}),
            });
          this.runtime.completeToolCall(session, turnId, id, {
            status: item["status"] === "failed" ? "failed" : "completed",
            output: item["result"] ? JSON.stringify(item["result"], null, 2) : undefined,
            ...(isWebSearch ? { tainted: true, taintTags: ["web_search"] } : {}),
          });
        }
        break;
      }

      case "turn/plan/updated": {
        const plan = Array.isArray(params["plan"]) ? params["plan"] : [];
        const items = plan
          .map(asRecord)
          .filter((p): p is Record<string, unknown> => p !== null && typeof p["step"] === "string")
          .map((p, idx) => ({
            id: `step_${idx + 1}`,
            content: String(p["step"]),
            status: str(p["status"]) ?? "pending",
          }));
        this.runtime.emitTodoList(session, turnId, items);
        break;
      }

      case "thread/tokenUsage/updated": {
        const tokenUsage = asRecord(params["tokenUsage"]);
        const last = asRecord(tokenUsage?.["last"]) ?? tokenUsage;
        if (last) {
          const inTok = num(last["inputTokens"]) ?? num(last["input_tokens"]) ?? 0;
          const outTok = num(last["outputTokens"]) ?? num(last["output_tokens"]) ?? 0;
          const rawCached =
            num(last["cachedInputTokens"]) ??
            num(last["cached_input_tokens"]) ??
            num(last["cacheReadTokens"]) ??
            0;
          const cachedTok = Math.max(0, Math.min(inTok, rawCached));
          const reasoningTok =
            num(last["reasoningOutputTokens"]) ??
            num(last["reasoning_output_tokens"]) ??
            num(last["reasoningTokens"]) ??
            0;
          const windowTok =
            num(tokenUsage?.["modelContextWindow"]) ??
            num(tokenUsage?.["model_context_window"]);
          if (inTok > 0 || outTok > 0) {
            const now = Date.now();
            const deltaMs = active ? Math.max(0, now - active.lastUsageAtMs) : null;
            if (active) {
              active.lastUsageAtMs = now;
            }
            this.runtime.recordTokenUsage(session, turnId, {
              inputTokens: Math.max(0, inTok - cachedTok),
              outputTokens: outTok,
              cacheReadTokens: cachedTok,
              reasoningTokens: reasoningTok,
              contextWindowTokens: windowTok,
              durationMs: deltaMs,
            });
          }
        }
        break;
      }

      case "turn/completed": {
        const turnObj = asRecord(params["turn"]);
        const status = str(turnObj?.["status"]) ?? "completed";
        void this.refreshRateLimits();
        if (active) {
          if (status === "failed") {
            const errMsg = str(asRecord(turnObj?.["error"])?.["message"]) ?? "Codex turn failed.";
            active.reject(new Error(errMsg));
          } else {
            active.resolve();
          }
        }
        break;
      }

      default:
        break;
    }
  }

  private async handleServerRequest(method: string, rawParams: unknown): Promise<unknown> {
    const params = asRecord(rawParams) ?? {};
    const threadId = str(params["threadId"]);
    const session = threadId ? this.runtime.findByExternalSessionId(threadId) : null;
    if (!session) {
      return { decision: "decline" };
    }
    const turnId = session.activeTurnId ?? "turn";

    if (method === "item/commandExecution/requestApproval") {
      const cmd = str(params["command"]) ?? "shell command";
      const decision = await this.runtime.requestApproval(session, turnId, {
        toolName: "commandExecution",
        rawArgs: cmd,
        forcePrompt: this.runtime.hasTaintedToolCalls(session),
        subject: { kind: "command", command: cmd, toolName: "Run command" },
      });
      return {
        decision: decision.allow ? (decision.scope === "session" ? "acceptForSession" : "accept") : "decline",
      };
    }

    if (method === "item/fileChange/requestApproval") {
      const path = str(params["grantRoot"]) ?? str(params["reason"]) ?? "workspace files";
      const decision = await this.runtime.requestApproval(session, turnId, {
        toolName: "fileChange",
        forcePrompt: this.runtime.hasTaintedToolCalls(session),
        subject: { kind: "fileWrite", path, toolName: "Modify files" },
      });
      return {
        decision: decision.allow ? (decision.scope === "session" ? "acceptForSession" : "accept") : "decline",
      };
    }

    if (method === "item/tool/requestUserInput") {
      const rawQuestions = Array.isArray(params["questions"]) ? params["questions"] : [];
      const questions = rawQuestions
        .map(asRecord)
        .filter((q): q is Record<string, unknown> => q !== null)
        .map((q, idx) => ({
          id: str(q["id"]) ?? `q_${idx + 1}`,
          header: str(q["header"]) ?? "Question",
          question: str(q["question"]) ?? "",
          options: (Array.isArray(q["options"]) ? q["options"] : [])
            .map(asRecord)
            .filter((o): o is Record<string, unknown> => o !== null && typeof o["label"] === "string")
            .map((o) => ({
              label: String(o["label"]),
              ...(str(o["description"]) ? { description: String(o["description"]) } : {}),
            })),
        }));
      const outcome = await this.runtime.requestUserInput(session, turnId, {
        toolName: "request_user_input",
        questions,
      });
      const answersMap: Record<string, { answers: string[] }> = {};
      for (const ans of outcome.answers) {
        const list = ans.selectedLabels ?? (ans.selectedLabel ? [ans.selectedLabel] : ans.freeText ? [ans.freeText] : []);
        answersMap[ans.questionId] = { answers: list };
      }
      return { answers: answersMap };
    }

    throw new Error(`Unsupported Codex server request: ${method}`);
  }

  private async refreshRateLimits(): Promise<SubscriptionUsage | null> {
    try {
      const res = asRecord(await this.peer.request("account/rateLimits/read", {}));
      const parsed = parseCodexRateLimits(res);
      if (parsed) {
        this.runtime.updateSubscriptionUsage(parsed);
      }
      return parsed;
    } catch {
      /* Not all Codex auth modes expose rate limits */
      return null;
    }
  }

  private parseRateLimits(raw: unknown): SubscriptionUsage | null {
    return parseCodexRateLimits(raw);
  }
}

interface ParsedCodexBucket {
  limitId: string | null;
  limitName: string | null;
  tier: string;
  window: UsageWindow;
  weekly: UsageWindow;
  dualWindow: boolean;
}

function parseCodexWindow(raw: unknown): { usedPercent: number; resetsAtMs: number; durationMins: number | null } | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const used = num(rec["usedPercent"]) ?? num(rec["used_percent"]);
  const rawReset =
    num(rec["resetsAt"]) ??
    num(rec["resets_at"]) ??
    num(rec["resetsAtMs"]) ??
    num(rec["resets_at_ms"]);
  if (used === null || rawReset === null) return null;
  const resetsAtMs = rawReset < 10_000_000_000 ? rawReset * 1000 : rawReset;
  const rawDur = num(rec["windowDurationMins"]) ?? num(rec["window_duration_mins"]);
  const durationMins = rawDur !== null && rawDur > 0 ? rawDur : null;
  return { usedPercent: used, resetsAtMs, durationMins };
}

function parseCodexBucket(
  raw: unknown,
  keyHint: string | null,
  fallbackTier: string | null,
): ParsedCodexBucket | null {
  const r = asRecord(raw);
  if (!r) return null;

  const p = parseCodexWindow(r["primary"]);
  const s = parseCodexWindow(r["secondary"]);
  if (!p && !s) return null;

  const dualWindow = p !== null && s !== null;
  let first = p ?? s!;
  let second = s ?? p!;

  if (dualWindow && first.durationMins !== null && second.durationMins !== null && first.durationMins > second.durationMins) {
    const tmp = first;
    first = second;
    second = tmp;
  }

  const singleSecondaryDefault = !dualWindow && p === null && s !== null ? 10_080 : null;
  const primaryDuration = first.durationMins ?? (dualWindow ? 300 : singleSecondaryDefault);
  const secondaryDuration = dualWindow ? second.durationMins : primaryDuration;

  const limitId = str(r["limitId"]) ?? str(r["limit_id"]) ?? keyHint;
  const limitName = str(r["limitName"]) ?? str(r["limit_name"]) ?? null;
  const tier = str(r["planType"]) ?? str(r["plan_type"]) ?? fallbackTier ?? limitName ?? "chatgpt";

  return {
    limitId,
    limitName,
    tier,
    dualWindow,
    window: {
      usedPercent: first.usedPercent,
      resetsAtMs: first.resetsAtMs,
      windowDurationMins: primaryDuration,
    },
    weekly: {
      usedPercent: second.usedPercent,
      resetsAtMs: second.resetsAtMs,
      windowDurationMins: secondaryDuration,
    },
  };
}

function sameBucketWindows(a: ParsedCodexBucket, b: ParsedCodexBucket): boolean {
  return (
    a.window.usedPercent === b.window.usedPercent &&
    a.window.resetsAtMs === b.window.resetsAtMs &&
    a.window.windowDurationMins === b.window.windowDurationMins &&
    a.weekly.usedPercent === b.weekly.usedPercent &&
    a.weekly.resetsAtMs === b.weekly.resetsAtMs &&
    a.weekly.windowDurationMins === b.weekly.windowDurationMins
  );
}

/**
 * Parses Codex `account/rateLimits/read` and `account/rateLimits/updated` payloads into
 * canonical `SubscriptionUsage`, preserving exact `windowDurationMins` on both single-window
 * (e.g. `prolite` 7-day-only) and dual-window (5-hour + weekly) ChatGPT plans as well as
 * multi-limit `rateLimitsByLimitId` payloads (including model-specific buckets).
 */
export function parseCodexRateLimits(raw: unknown, nowMs: number = Date.now()): SubscriptionUsage | null {
  const outer = asRecord(raw);
  if (!outer) return null;

  const outerRateLimits = asRecord(outer["rateLimits"]) ?? asRecord(outer["rate_limits"]);
  const byId = asRecord(outer["rateLimitsByLimitId"]) ?? asRecord(outer["rate_limits_by_limit_id"]);
  const fallbackTier =
    str(outerRateLimits?.["planType"]) ??
    str(outerRateLimits?.["plan_type"]) ??
    str(outer["planType"]) ??
    str(outer["plan_type"]) ??
    null;

  const parsedOuter = outerRateLimits ? parseCodexBucket(outerRateLimits, null, fallbackTier) : null;
  const parsedById: Array<{ key: string; bucket: ParsedCodexBucket }> = [];
  if (byId) {
    for (const [key, value] of Object.entries(byId)) {
      const bucket = parseCodexBucket(value, key, fallbackTier);
      if (bucket) {
        parsedById.push({ key, bucket });
      }
    }
  }

  let chosen: ParsedCodexBucket | null = parsedOuter;
  let chosenKey: string | null = parsedOuter?.limitId ?? null;

  if (!chosen && parsedById.length > 0) {
    const codexEntry = parsedById.find((e) => e.key === "codex" || e.bucket.limitId === "codex");
    if (codexEntry) {
      chosen = codexEntry.bucket;
      chosenKey = codexEntry.key;
    } else {
      const ranked = [...parsedById].sort((a, b) => {
        if (a.bucket.dualWindow !== b.bucket.dualWindow) return a.bucket.dualWindow ? -1 : 1;
        const aMax = Math.max(a.bucket.window.usedPercent, a.bucket.weekly.usedPercent);
        const bMax = Math.max(b.bucket.window.usedPercent, b.bucket.weekly.usedPercent);
        return bMax - aMax;
      });
      chosen = ranked[0]!.bucket;
      chosenKey = ranked[0]!.key;
    }
  }

  if (!chosen) {
    chosen = parseCodexBucket(outer, null, fallbackTier);
  }
  if (!chosen) return null;

  const extraLimits: SubscriptionExtraLimit[] = [];
  const seenExtra = new Set<string>();
  for (const { key, bucket } of parsedById) {
    const id = bucket.limitId ?? key;
    if (chosenKey && (key === chosenKey || id === chosenKey)) continue;
    if (
      sameBucketWindows(chosen, bucket) &&
      (!bucket.limitName || bucket.limitName === chosen.limitName || key === "codex" || key === "default")
    ) {
      continue;
    }
    if (seenExtra.has(id)) continue;
    seenExtra.add(id);
    extraLimits.push({
      id,
      name: bucket.limitName ?? id,
      window: bucket.window,
      weekly: bucket.weekly,
    });
  }

  return {
    tier: chosen.tier,
    observedAtMs: nowMs,
    window: chosen.window,
    weekly: chosen.weekly,
    ...(extraLimits.length > 0 ? { extraLimits } : {}),
  };
}
