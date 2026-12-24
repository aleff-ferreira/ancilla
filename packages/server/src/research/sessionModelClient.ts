import {
  ResearchFailure,
  type ModelClient,
  type ModelRequest,
  type ModelResponse,
  type ModelRole,
  type OrchestratorAgentSelection,
  type PlacementCoordinator,
  type PlacementLeaseGrant,
  type PlacementLeaseOutcome,
  type ProviderId,
  type ResearchModelIds,
  type TokenUsage,
} from "@ancilla/daemon";
import { isNonRetryable409Body } from "../voice/brain.js";
import { maxExecPromptChars, modelIdForRole } from "./execModelClient.js";
import { DEFAULT_RESEARCH_STARTUP_MS, describeMs, raceStartup } from "./startup.js";
import { failureKindOf, kindOfTurnError, planApproval, runTurn, type SessionNotificationHandler, type TurnClock, type TurnSession } from "./turn.js";

/**
 * Appended to every prompt sent through a control session. A serve session has Muse's tools, and the completions
 * the engine asks for are tool-less by design: the answer must come in the message itself.
 */
export const CONTROL_TURN_INSTRUCTION =
  "Answer directly in this message with the requested output and nothing else. Do not use any tools: do not search " +
  "the web, do not read or write files, do not run commands, and do not ask questions. Everything you need is above.";

/** What a denied control-session approval tells the model. */
export const CONTROL_DENY_FEEDBACK = "Answer directly from the material in the prompt; tools are not available for this call.";

/** Why a control session declines a user-input prompt. */
export const CONTROL_INPUT_DECLINED = "This call runs unattended; answer from the prompt alone.";

/** What the client needs from the server: a control session on the thread's host, and its notifications. */
export interface ControlSessionHost {
  /**
   * Starts a control session for one model, recorded archived under `research-worker` so it never reaches the
   * sidebar. `giveUp` is aborted when the caller stopped waiting for the start (a stop, or the startup allowance),
   * so the host side knows the session it is still opening has no one behind it.
   */
  startControlSession(
    modelId: string | null,
    giveUp?: AbortSignal,
    override?: { providerId?: ProviderId; accountId?: string | null; gpuIds?: readonly number[] },
  ): Promise<TurnSession>;
  resolveEndpointForAccount?(providerId: ProviderId, accountId: string | null): DirectControlEndpoint | null;
  /** Delivers that session's host notifications until the returned function is called. */
  subscribe(sessionId: string, handler: SessionNotificationHandler): () => void;
  log?(message: string): void;
}

export const BRIEF_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["research_brief"],
  properties: {
    research_brief: { type: "string" },
    input_language: { type: ["string", "null"] },
    target_language: { type: ["string", "null"] },
  },
} as const;

export const SUPERVISOR_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "delegations"],
  properties: {
    reflection: { type: "string" },
    verdict: { type: "string", enum: ["CONTINUE_RESEARCH", "RESEARCH_COMPLETE"] },
    delegations: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["topic"],
        properties: {
          topic: { type: "string" },
          discovery: { type: "boolean" },
          max_reads: { type: ["integer", "null"] },
        },
      },
    },
  },
} as const;

export interface DirectControlEndpoint {
  baseUrl: string;
  apiKey?: string | null;
  local?: boolean;
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
}

export interface MuseSessionModelClientOptions {
  host: ControlSessionHost;
  /** Per-role model ids from the run's config; a null falls back to `fallbackModelId`, then to Muse's default. */
  models: ResearchModelIds;
  /** The thread's model. */
  fallbackModelId: string | null;
  clock?: TurnClock;
  cancelGraceMs?: number;
  /** How long a session start may take, in milliseconds or as a function read at each call; two minutes unless given. */
  startupMs?: number | (() => number);
  /** Optional tool-less OpenAI-compatible endpoint for control completions (`brief`/`supervisor` GBNF JSON schema + `enable_thinking: false`). */
  directEndpoint?: DirectControlEndpoint | null;
  /** Optional placement coordinator wiring for GPU residency/VRAM/Tailnet peer overflow. */
  placement?: {
    coordinator: PlacementCoordinator;
    runId?: string;
    providerId: ProviderId;
    preferredAccountId: string | null;
    resolveCandidates: (modelId: string | null) => OrchestratorAgentSelection[];
    leaseTimeoutMs?: number;
  } | null;
  /** Optional retry delays for direct control completions on 503 / retryable 409. */
  directRetryDelaysMs?: readonly number[];
}

/** Rejects with `cancelled` when `signal` fires while `started()` is still false; settles with `call` otherwise. */
function abandonWhileQueued<T>(call: Promise<T>, signal: AbortSignal, started: () => boolean): Promise<T> {
  if (signal.aborted) {
    return call;
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      if (!started()) {
        reject(new ResearchFailure("cancelled", "The run was stopped while the model call waited for its turn."));
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    call.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

const MAX_TOKENS_REFUSED = /max_completion_tokens|['"`]?max_tokens['"`]?\s+is\s+not\s+supported/i;
const TEMPLATE_KWARGS_REFUSED = /chat_template_kwargs|enable_thinking/i;

function isOpenAiReasoningOrGptModel(baseUrl: string, modelId: string | null, isLocal: boolean): boolean {
  if (isLocal || !modelId) return false;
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

/**
 * Tool-less completions as turns in a research control session: the transport for prompts a command line cannot
 * carry (see `MAX_EXEC_PROMPT_CHARS_*`). Every call opens a session of its own and runs one `turn/start` in it,
 * whose final agent message is the answer and whose `session/tokenUsage` is the usage. A session is never reused:
 * a reused one can still deliver the late output or terminal of an earlier call, which an unbound turn would take
 * for its own, so the answer to one request could become another's (and the supervisor and the writer would share
 * one history). Calls run one after another, in the order they were made. Approvals are denied and user-input
 * prompts declined, since the answer is meant to come without tools; a session Muse closes ends its call, and the
 * next call opens another. Starting a session is bounded by `startupMs` and by the run's stop, like every other
 * wait the engine has, so a Muse that never opens a session cannot hold a run (or Stop) hostage.
 */
export class MuseSessionModelClient implements ModelClient {
  /** Calls run one after another: a call that is waiting its turn is the one a stop reaches first. */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly maxTokensUnsupportedModels = new Set<string>();
  private readonly templateKwargsUnsupportedModels = new Set<string>();

  constructor(private readonly options: MuseSessionModelClientOptions) {}

  async complete(request: ModelRequest): Promise<ModelResponse> {
    if (request.signal.aborted) {
      throw new ResearchFailure("cancelled", "The run was stopped before the model call started.");
    }
    const modelId = modelIdForRole(request.role, this.options.models, this.options.fallbackModelId);
    let started = false;
    const call = this.queue.then(() => {
      started = true;
      return this.turn(request, modelId);
    });
    this.queue = call.catch(() => undefined);
    return abandonWhileQueued(call, request.signal, () => started);
  }

  private startupMs(): number {
    const configured = this.options.startupMs;
    const value = typeof configured === "function" ? configured() : configured;
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : DEFAULT_RESEARCH_STARTUP_MS;
  }

  private schemaForRole(role: ModelRole): Record<string, unknown> | null {
    if (role === "brief") return BRIEF_JSON_SCHEMA as unknown as Record<string, unknown>;
    if (role === "supervisor") return SUPERVISOR_JSON_SCHEMA as unknown as Record<string, unknown>;
    return null;
  }

  private async directComplete(
    endpoint: DirectControlEndpoint,
    request: ModelRequest,
    modelId: string | null,
  ): Promise<ModelResponse> {
    const doFetch = endpoint.fetchImpl ?? fetch;
    const timeout = AbortSignal.timeout(request.timeoutMs);
    const signal = AbortSignal.any([request.signal, timeout]);
    const schema = this.schemaForRole(request.role);
    const modelKey = `${endpoint.baseUrl}::${modelId ?? ""}`;
    let useMaxCompletionTokens =
      (endpoint.local === false && isOpenAiReasoningOrGptModel(endpoint.baseUrl, modelId, false)) ||
      this.maxTokensUnsupportedModels.has(modelKey);
    let useTemplateKwargs =
      endpoint.local !== false && !this.templateKwargsUnsupportedModels.has(modelKey);
    const buildBody = (): Record<string, unknown> => ({
      ...(modelId ? { model: modelId } : {}),
      messages: [{ role: "user", content: `${request.prompt}\n\n${CONTROL_TURN_INSTRUCTION}` }],
      [useMaxCompletionTokens ? "max_completion_tokens" : "max_tokens"]: request.maxOutputTokens,
      ...(schema
        ? {
            response_format: {
              type: "json_schema",
              json_schema: { name: `research_${request.role}`, strict: true, schema },
            },
          }
        : {}),
      ...(useTemplateKwargs ? { chat_template_kwargs: { enable_thinking: false } } : {}),
    });
    const retryDelays = this.options.directRetryDelaysMs ?? [250, 750];
    const maxParamRetries = 2;
    let busyAttempt = 0;
    let paramRetries = 0;
    let response!: Response;
    for (;;) {
      try {
        response = await doFetch(`${endpoint.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(endpoint.apiKey ? { authorization: `Bearer ${endpoint.apiKey}` } : {}),
            ...(endpoint.headers ?? {}),
          },
          body: JSON.stringify(buildBody()),
          redirect: "manual",
          signal,
        });
      } catch (error) {
        if (request.signal.aborted) {
          throw new ResearchFailure("cancelled", "The run was stopped during the control call.");
        }
        if (timeout.aborted) {
          throw new ResearchFailure("timeout", "The direct control endpoint did not answer in time.");
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new ResearchFailure(failureKindOf(message) === "other" ? "unavailable" : failureKindOf(message), message);
      }
      if (response.ok) break;
      const detail = await response.text().catch(() => "");
      const retryableBusy =
        response.status === 503 ||
        (response.status === 409 && !isNonRetryable409Body(detail));
      if (retryableBusy && busyAttempt < retryDelays.length && !signal.aborted) {
        const waitMs = retryDelays[busyAttempt] ?? 250;
        busyAttempt += 1;
        await new Promise<void>((resolve) => {
          if (waitMs <= 0) {
            resolve();
            return;
          }
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          }, waitMs);
          signal.addEventListener("abort", onAbort, { once: true });
        });
        if (request.signal.aborted) {
          throw new ResearchFailure("cancelled", "The run was stopped during the control call.");
        }
        if (timeout.aborted) {
          throw new ResearchFailure("timeout", "The direct control endpoint did not answer in time.");
        }
        continue;
      }
      if ((response.status === 400 || response.status === 422) && paramRetries < maxParamRetries) {
        const maxTokensRefused = !useMaxCompletionTokens && MAX_TOKENS_REFUSED.test(detail);
        const kwargsRefused = useTemplateKwargs && TEMPLATE_KWARGS_REFUSED.test(detail);
        if (maxTokensRefused || kwargsRefused) {
          paramRetries += 1;
          if (maxTokensRefused) {
            useMaxCompletionTokens = true;
            this.maxTokensUnsupportedModels.add(modelKey);
          }
          if (kwargsRefused) {
            useTemplateKwargs = false;
            this.templateKwargsUnsupportedModels.add(modelKey);
          }
          continue;
        }
      }
      if (response.status === 401 || response.status === 403) {
        throw new ResearchFailure("auth", `control endpoint refused (${response.status}): ${detail.slice(0, 200)}`);
      }
      if (response.status === 429) {
        throw new ResearchFailure("rate_limited", `control endpoint rate-limited (${response.status}): ${detail.slice(0, 200)}`);
      }
      if (response.status === 402) {
        throw new ResearchFailure("quota", `control endpoint quota (${response.status}): ${detail.slice(0, 200)}`);
      }
      const kind = failureKindOf(`${response.status} ${detail}`);
      throw new ResearchFailure(kind === "other" ? "unavailable" : kind, `control endpoint answered ${response.status}: ${detail.slice(0, 200)}`);
    }
    const payload = (await response.json()) as {
      model?: string;
      choices?: Array<{ message?: { content?: string | null } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
    };
    const content = payload.choices?.[0]?.message?.content ?? "";
    if (!content.trim()) {
      throw new ResearchFailure("invalid_output", "the direct control endpoint gave no answer.");
    }
    let usage: TokenUsage | null = null;
    if (payload.usage && (typeof payload.usage.prompt_tokens === "number" || typeof payload.usage.completion_tokens === "number")) {
      const inputTokens = payload.usage.prompt_tokens ?? 0;
      const outputTokens = payload.usage.completion_tokens ?? 0;
      usage = {
        inputTokens,
        outputTokens,
        cachedInputTokens: payload.usage.prompt_tokens_details?.cached_tokens ?? 0,
        totalTokens: payload.usage.total_tokens ?? inputTokens + outputTokens,
      };
    }
    return { text: content, usage, modelId: payload.model ?? modelId };
  }

  private async turn(request: ModelRequest, modelId: string | null): Promise<ModelResponse> {
    if (request.signal.aborted) {
      throw new ResearchFailure("cancelled", "The run was stopped before the model call started.");
    }
    const placement = this.options.placement;
    if (!placement || placement.providerId !== "api") {
      return this.executePlacedTurn(request, modelId, undefined);
    }

    const excludeHostIds: string[] = [];
    const excludeAccountIds: (string | null)[] = [];
    const maxAttempts = 2;
    let lastError: unknown = null;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (request.signal.aborted) {
        throw new ResearchFailure("cancelled", "The run was stopped before the model call started.");
      }
      const candidates = placement.resolveCandidates(modelId);
      const effectiveCandidates: OrchestratorAgentSelection[] =
        candidates.length > 0
          ? candidates
          : [{ providerId: placement.providerId, accountId: placement.preferredAccountId, modelId: modelId ?? "" }];
      let grant: PlacementLeaseGrant;
      try {
        grant = await placement.coordinator.acquireLease({
          runId: placement.runId ?? "research",
          dispatchId: `research:${request.role}:${Date.now()}:${attempt}`,
          epoch: 0,
          hint: {
            canonicalModelId: modelId,
            requiresVisionInputs: false,
            requiresTools: false,
            estimatedVramMiB: null,
            preferredAccountId: placement.preferredAccountId,
            allowCrossHostOverflow: true,
          },
          candidates: effectiveCandidates,
          timeoutMs: placement.leaseTimeoutMs ?? Math.min(request.timeoutMs, 30_000),
          excludeHostIds,
          excludeAccountIds,
          signal: request.signal,
        });
      } catch (leaseErr) {
        if (lastError) throw lastError;
        if (request.signal.aborted) {
          throw new ResearchFailure("cancelled", "The run was stopped while waiting for placement.");
        }
        const msg = leaseErr instanceof Error ? leaseErr.message : String(leaseErr);
        throw new ResearchFailure("unavailable", msg);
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
        const res = await this.executePlacedTurn(request, grant.selected.modelId || modelId, {
          providerId: grant.selected.providerId,
          accountId: grant.selected.accountId,
          gpuIds: grant.gpuIds,
        });
        return res;
      } catch (err) {
        lastError = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (request.signal.aborted || (err instanceof ResearchFailure && err.kind === "cancelled")) {
          outcome = "cancelled";
          throw err;
        }
        const isBusy = /\b409\b|runtime_busy|insufficient_physical_vram|all gpus are busy|actively serving/i.test(msg);
        const isHostDown =
          err instanceof ResearchFailure && err.kind === "unavailable"
            ? !isBusy
            : /econnrefused|econnreset|etimedout|fetch failed|\b50[234]\b/i.test(msg);
        outcome = isBusy ? "busy" : isHostDown ? "host-down" : "ok";
        const canFailover = (outcome === "busy" || outcome === "host-down") && attempt + 1 < maxAttempts;
        if (!canFailover) {
          throw err;
        }
        if (!excludeHostIds.includes(grant.hostId)) excludeHostIds.push(grant.hostId);
        if (!excludeAccountIds.includes(grant.selected.accountId)) excludeAccountIds.push(grant.selected.accountId);
      } finally {
        await grant.release(outcome).catch(() => undefined);
      }
    }
    throw lastError ?? new ResearchFailure("unavailable", "Research placement failed.");
  }

  private async executePlacedTurn(
    request: ModelRequest,
    modelId: string | null,
    override: { providerId?: ProviderId; accountId?: string | null; gpuIds?: readonly number[] } | undefined,
  ): Promise<ModelResponse> {
    if (request.signal.aborted) {
      throw new ResearchFailure("cancelled", "The run was stopped before the model call started.");
    }
    const sameAsInitialAccount =
      override === undefined ||
      ((override.providerId ?? "api") === "api" &&
        override.accountId === (this.options.placement?.preferredAccountId ?? override.accountId));
    const baseDirect =
      override?.accountId !== undefined && this.options.host.resolveEndpointForAccount
        ? (this.options.host.resolveEndpointForAccount(
            override.providerId ?? "api",
            override.accountId,
          ) ?? (sameAsInitialAccount ? (this.options.directEndpoint ?? null) : null))
        : (sameAsInitialAccount ? (this.options.directEndpoint ?? null) : null);
    if (baseDirect) {
      const gpuHeaders =
        override?.gpuIds && override.gpuIds.length > 0
          ? { "x-ancilla-gpu-ids": override.gpuIds.join(",") }
          : undefined;
      const endpoint: DirectControlEndpoint = gpuHeaders
        ? { ...baseDirect, headers: { ...(baseDirect.headers ?? {}), ...gpuHeaders } }
        : baseDirect;
      return this.directComplete(endpoint, request, modelId);
    }
    const log = (message: string): void => this.options.host.log?.(message);
    const allowance = this.startupMs();
    const opened = await raceStartup(
      (giveUp) => this.options.host.startControlSession(modelId, giveUp, override),
      {
        signal: request.signal,
        ...(this.options.clock ? { clock: this.options.clock } : {}),
        timeoutMs: allowance,
        onLate: (late) => log(`research: control (${request.role}) session ${late.sessionId} opened after the call gave up on it; it stays idle.`),
      },
    );
    if (opened.kind === "aborted") {
      throw new ResearchFailure("cancelled", "The run was stopped while the control session was starting.");
    }
    if (opened.kind === "timed_out") {
      log(`research: control (${request.role}) session did not open within ${describeMs(allowance)}; giving up on it.`);
      throw new ResearchFailure("unavailable", `could not start the research control session: the provider host did not open it within ${describeMs(allowance)}.`);
    }
    if (opened.kind === "failed") {
      const message = opened.error instanceof Error ? opened.error.message : String(opened.error);
      const kind = failureKindOf(message);
      throw new ResearchFailure(kind === "other" ? "unavailable" : kind, `could not start the research control session: ${message}`);
    }
    const session: TurnSession = opened.value;
    const { sessionId, manager } = session;
    const outcome = await runTurn(session, `${request.prompt}\n\n${CONTROL_TURN_INSTRUCTION}`, {
      timeoutMs: request.timeoutMs,
      signal: request.signal,
      subscribe: (id, handler) => this.options.host.subscribe(id, handler),
      ...(this.options.clock ? { clock: this.options.clock } : {}),
      ...(this.options.cancelGraceMs !== undefined ? { cancelGraceMs: this.options.cancelGraceMs } : {}),
      label: `control (${request.role})`,
      kind: "control",
      reasoningEffort: "none",
      log,
      onNotification: (method, params, control) => {
        switch (method) {
          case "approval/requested": {
            const plan = planApproval(params, false, CONTROL_DENY_FEEDBACK);
            if (!plan) {
              log(`research: control (${request.role}) approval offers no deny choice; interrupting.`);
              control.stop("failed", "invalid_output: the model asked for a tool approval that offers no deny choice.");
              return;
            }
            log(`research: control (${request.role}) approval ${plan.approvalId} ${plan.decision} (${plan.choiceId}).`);
            control.defer(() =>
              manager.decideApproval({ sessionId, approvalId: plan.approvalId, requirementId: plan.requirementId, choiceId: plan.choiceId, feedback: plan.feedback }).then(
                () => undefined,
                (error: unknown) => log(`research: control (${request.role}) approval decision failed: ${error instanceof Error ? error.message : String(error)}`),
              ),
            );
            return;
          }
          case "userInput/requested": {
            const userInputId = typeof params["userInputId"] === "string" ? params["userInputId"] : null;
            if (!userInputId) {
              return;
            }
            log(`research: control (${request.role}) asked for user input (${userInputId}); declining and interrupting.`);
            control.defer(() =>
              manager.cancelUserInput(sessionId, userInputId, CONTROL_INPUT_DECLINED).then(
                () => undefined,
                (error: unknown) => log(`research: control (${request.role}) declining user input failed: ${error instanceof Error ? error.message : String(error)}`),
              ),
            );
            // A question instead of an answer is an invalid answer; a second identical call would ask again.
            control.stop("failed", "invalid_output: the model asked for user input instead of answering.");
            return;
          }
          default:
            return;
        }
      },
    });
    if (outcome.status === "completed") {
      if (!outcome.text.trim()) {
        throw new ResearchFailure("invalid_output", "the research control session gave no answer.");
      }
      return { text: outcome.text, usage: outcome.usage, modelId };
    }
    throw new ResearchFailure(kindOfTurnError(outcome.error, outcome.status), outcome.error ?? `${outcome.status}: the control turn did not complete.`);
  }
}

export interface MuseModelClientOptions {
  /** The `muse exec` path: one process per call, the prompt as an argument. */
  exec: ModelClient;
  /** The control-session path: one turn per call in a session of its own. */
  session: ModelClient;
  platform?: string;
  log?(message: string): void;
}

/**
 * The model client the server hands the engine: `muse exec` while the prompt fits the platform's command line
 * (`maxExecPromptChars`), a control-session turn when it does not. The choice is logged per call, so a run's log
 * says which transport answered each role.
 */
export class MuseModelClient implements ModelClient {
  constructor(private readonly options: MuseModelClientOptions) {}

  async complete(request: ModelRequest): Promise<ModelResponse> {
    const limit = maxExecPromptChars(this.options.platform);
    const transport = request.prompt.length <= limit ? "exec" : "session";
    this.options.log?.(`research: ${request.role} prompt is ${request.prompt.length} chars (exec limit ${limit}); using the ${transport} transport.`);
    return transport === "exec" ? this.options.exec.complete(request) : this.options.session.complete(request);
  }
}
