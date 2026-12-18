/**
 * The mind of a call, as an interface any model can stand behind. A provider takes the conversation so far and streams
 * back text and requests to use tools; it knows nothing of audio, of turns or of Ancilla. That is the whole contract, and
 * it is small enough that a local model behind llama.cpp, a hosted API and a Muse thread all fit it:
 *
 *   stream(messages, tools, signal) -> text deltas, tool calls, usage, and how it ended
 *
 * Aborting the signal stops the stream, and costs nothing more.
 */

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema of the arguments. */
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  /** The arguments as JSON text, as the model wrote them: they are parsed, and checked, by whoever runs the tool. */
  arguments: string;
  /** Optional provider thought signature (such as Gemini 2.5 thinking parts) preserved across tool rounds. */
  thoughtSignature?: string;
}

export interface ChatImage {
  base64Data: string;
  mediaType: string;
}

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string; rawUserText?: string; images?: readonly ChatImage[] }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[]; reasoningContent?: string }
  | { role: "tool"; toolCallId: string; name: string; content: string; spokenNarration?: string };

export interface BrainTokenLogprob {
  token: string;
  logprob: number;
  id?: number;
  topLogprobs?: Array<{ token: string; logprob: number; id?: number }>;
}

export type BrainEvent =
  | { type: "text"; delta: string }
  | { type: "thought"; delta: string }
  | { type: "tool"; call: ToolCall }
  | { type: "logprobs"; tokens: BrainTokenLogprob[] }
  | { type: "runtime_meta"; contextLength?: number; parallelSlots?: number }
  | { type: "usage"; inputTokens: number; outputTokens: number; cachedTokens?: number; reasoningTokens?: number }
  | { type: "timing"; promptMs?: number; queueMs?: number; wakeMs?: number }
  | { type: "done"; reason: "stop" | "tool" | "length" }
  /** Something the person should be told that does not stop the answer: shown on the call, the answer goes on. */
  | { type: "notice"; text: string }
  /** `code` says why, when the caller can do something about it: "tools-unsupported" or "context-overflow". */
  | { type: "error"; message: string; retryable: boolean; code?: "tools-unsupported" | "context-overflow" };

export interface BrainRequest {
  messages: ChatMessage[];
  tools: ToolSpec[];
  signal: AbortSignal;
  temperature?: number;
  maxTokens?: number;
  enableThinking?: boolean | null;
  localReasoningEffort?: string | null;
  reasoningEffort?: string | null;
  topP?: number;
  topK?: number;
  minP?: number;
  presencePenalty?: number;
  repeatPenalty?: number;
  stop?: string[];
  preserveThinking?: boolean;
  continueFinalMessage?: boolean;
  logprobs?: boolean;
  topLogprobs?: number;
  idSlot?: number;
  cachePrompt?: boolean;
  n?: number;
  requestTimeoutMs?: number;
  firstChunkTimeoutMs?: number;
  streamStallMs?: number;
}

export interface BrainCapabilities {
  /** Calls tools natively. When false, `withTextTools` can give it tools by a convention in the text. */
  tools: boolean;
  /** Cheap to start and to cancel, so a reply can be started before the person has surely finished. */
  speculative: boolean;
  /** Runs on this machine: nothing said leaves it. */
  local: boolean;
  /**
   * Starting an answer takes seconds and costs a whole agent turn (a Muse thread). Asking twice for one question is then
   * expensive, and leaves a thread holding a question nobody answered, so the call waits a little longer for the person
   * to finish before it asks, and joins what they add before the first sound to the same question instead of asking again.
   */
  slow?: boolean;
  /** Keeps what it has read of a prompt from one request to the next (llama.cpp does), so a prompt that starts the same costs nothing to read again. */
  prefixCache?: boolean;
}

export interface BrainProvider {
  readonly id: string;
  readonly label: string;
  readonly capabilities: BrainCapabilities;
  warm?(): Promise<void>;
  stream(request: BrainRequest): AsyncIterable<BrainEvent>;
}

// ---------------------------------------------------------------------------------------------------------------------
// Any server that speaks the OpenAI chat-completions protocol: OpenAI, OpenRouter, Groq, Together, Ollama, llama.cpp,
// LM Studio, vLLM and the compatibility layers of the other large providers.

export interface OpenAiOptions {
  enableThinking?: boolean | null;
  localReasoningEffort?: string | null;
  reasoningEffort?: string | null;
  preserveThinking?: boolean;
  baseUrl: string;
  model: string;
  apiKey?: string | null;
  label?: string;
  local?: boolean;
  headers?: Record<string, string>;
  /** For tests. */
  fetchImpl?: typeof fetch;
  temperature?: number;
  requestTimeoutMs?: number;
  firstChunkTimeoutMs?: number;
  streamStallMs?: number;
  retryDelaysMs?: readonly number[];
}

/**
 * How model servers say they cannot take tools: Ollama ("does not support tools"), llama.cpp ("tools param requires
 * --jinja"), vLLM ("auto tool choice requires --enable-auto-tool-choice"), OpenRouter ("support tool use"). Only a refusal
 * that says so is taken as one: a bad key or a busy server is an error as it always was.
 */
const TOOLS_NOT_TAKEN = /does not support tools?|support tool|tools? (param|parameter)|unsupported[^.]{0,30}tools?|--jinja|tool[_ -]?choice|tool[_ -]?use|tool[_ -]?call|function[_ -]?call/i;
const STREAM_OPTIONS_REFUSED = /stream[_ -]?options|include[_ -]?usage/i;
const TEMPLATE_KWARGS_REFUSED = /chat[_ -]?template[_ -]?kwargs/i;
const REASONING_EFFORT_REFUSED = /['"`]?reasoning[_ -]?effort['"`]?|unsupported\s+value:\s*['"`]?reasoning[_ -]?effort['"`]?|unknown\s+field[^.\n]{0,40}reasoning[_ -]?effort/i;
const MAX_TOKENS_REFUSED = /max_completion_tokens|['"`]?max_tokens['"`]?\s+is\s+not\s+supported/i;
const TEMPERATURE_REFUSED = /['"`]?temperature['"`]?\s+does\s+not\s+support|unsupported\s+value:\s*['"`]?temperature['"`]?|temperature[^.\n]{0,40}only[^.\n]{0,20}default/i;
const CONTINUE_FINAL_REFUSED = /continue[_ -]?final[_ -]?message/i;
const LOGPROBS_REFUSED = /['"`]?(?:top_)?logprobs['"`]?/i;
const ID_SLOT_REFUSED = /['"`]?(?:id_slot|cache_prompt)['"`]?/i;
const RESPONSES_ONLY_REFUSED = /v1\/responses|only\s+supported\s+in\s+[^\n]*responses|not\s+supported\s+in\s+[^\n]*chat\/completions/i;
export const CONTEXT_OVERFLOW_RE =
  /exceeds?\s+the\s+(?:available\s+)?context\s+(?:size|length|window)|exceed_context_size|maximum\s+context\s+(?:length|window|tokens)|context[_\s-]length[_\s-]?exceeded|max_model_len|\bn_ctx\b|prompt\s+is\s+too\s+long|exceeds?\s+the\s+maximum\s+(?:number\s+of\s+)?tokens|too\s+many\s+(?:input\s+)?tokens|input\s+tokens?[^.\n]{0,40}exceed|requested\s+\d[\d,]*\s+tokens\s+(?:in\s+the\s+messages|exceed)/i;
export const TRANSIENT_STREAM_ERROR_RE =
  /\b(?:server is shutting down|loading model|temporarily unavailable|service unavailable|overloaded|try again|local runtime is shutting down|runtime_busy|all gpus are busy|currently loading|actively serving|is no longer ready|stopped before request lease)\b/i;
const TRANSIENT_ERROR_TYPES = new Set([
  "unavailable_error",
  "overloaded_error",
  "rate_limit_error",
  "server_error",
  "service_unavailable",
  "runtime_busy",
]);
const TRANSIENT_ERROR_CODES = new Set([408, 409, 429, 502, 503, 504]);
const TRANSIENT_NETWORK_ERROR_RE =
  /\b(?:fetch failed|econnrefused|econnreset|socket hang up|epipe|econnaborted|other side closed|und_err_socket|und_err_closed|und_err_connect_timeout|terminated|premature close)\b/i;

function isTransientNetworkError(error: unknown): boolean {
  if (error instanceof RequestTimeoutError) return false;
  if (error instanceof Error && error.name === "AbortError") return false;
  type ErrShape = { message?: unknown; code?: unknown; cause?: ErrShape; errors?: unknown[] };
  const errObj = error as ErrShape | null;
  const parts: string[] = [];
  const collect = (e: ErrShape | null | undefined): void => {
    if (!e || typeof e !== "object") return;
    if (typeof e.message === "string" && e.message) parts.push(e.message);
    if (typeof e.code === "string" && e.code) parts.push(e.code);
    if (Array.isArray(e.errors)) {
      for (const inner of e.errors.slice(0, 4)) {
        if (inner && typeof inner === "object") collect(inner as ErrShape);
      }
    }
  };
  collect(errObj);
  collect(errObj?.cause);
  if (parts.length === 0) parts.push(String(error ?? ""));
  return TRANSIENT_NETWORK_ERROR_RE.test(parts.join(" "));
}

function isTransientStreamError(
  err: { message?: string; type?: string; code?: unknown } | null | undefined,
  message: string,
): boolean {
  if (CONTEXT_OVERFLOW_RE.test(message)) return false;
  if (typeof err?.type === "string" && TRANSIENT_ERROR_TYPES.has(err.type.toLowerCase())) return true;
  if (typeof err?.code === "number" && TRANSIENT_ERROR_CODES.has(err.code)) return true;
  return TRANSIENT_STREAM_ERROR_RE.test(message);
}

const TOOL_REFUSAL_STATUS = new Set([400, 404, 422, 500, 501]);
const OVERFLOW_STATUS = new Set([400, 413, 422]);
const TRANSIENT_RETRY_STATUS = new Set([429, 502, 503, 504]);
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const DEFAULT_STREAM_STALL_MS = 60_000;
const DEFAULT_LOCAL_REQUEST_TIMEOUT_MS = 300_000;
const DEFAULT_LOCAL_MULTIMODAL_REQUEST_TIMEOUT_MS = 420_000;
const DEFAULT_LOCAL_STREAM_STALL_MS = 120_000;
const DEFAULT_LOCAL_FIRST_CHUNK_TIMEOUT_MS = 240_000;
const DEFAULT_LOCAL_MULTIMODAL_FIRST_CHUNK_TIMEOUT_MS = 360_000;
const DEFAULT_REMOTE_MULTIMODAL_FIRST_CHUNK_TIMEOUT_MS = 120_000;
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [250, 750];
const MAX_RETRY_AFTER_MS = 5_000;
const streamOptionsUnsupported = new Set<string>();
const templateKwargsUnsupported = new Set<string>();
const reasoningEffortUnsupported = new Set<string>();
const maxTokensUnsupported = new Set<string>();
const temperatureUnsupported = new Set<string>();
const continueFinalUnsupported = new Set<string>();
const logprobsUnsupported = new Set<string>();
const logprobsUnsupportedWithTools = new Set<string>();
const idSlotUnsupported = new Set<string>();
const responsesOnlyModels = new Set<string>();

function capabilityCacheKey(base: string, model: string): string {
  return `${base}|${model}`;
}

class RequestTimeoutError extends Error {}
class StreamStallError extends Error {
  constructor(message: string, readonly timeoutMs: number) {
    super(message);
  }
}

function resolveTimeoutMs(requestVal: number | undefined, optionVal: number | undefined, fallback: number): number {
  if (typeof requestVal === "number" && Number.isFinite(requestVal) && requestVal > 0) return requestVal;
  if (typeof optionVal === "number" && Number.isFinite(optionVal) && optionVal > 0) return optionVal;
  return fallback;
}

function hasRequestImages(messages: readonly ChatMessage[]): boolean {
  for (const m of messages) {
    if (m.role === "user" && m.images && m.images.length > 0) return true;
  }
  return false;
}

function resolveProviderTimeouts(
  request: BrainRequest,
  options: { local?: boolean; requestTimeoutMs?: number; firstChunkTimeoutMs?: number; streamStallMs?: number },
): { requestTimeoutMs: number; firstChunkTimeoutMs: number; streamStallMs: number } {
  const isLocal = options.local === true;
  const hasImages = hasRequestImages(request.messages);
  const requestTimeoutMs = resolveTimeoutMs(
    request.requestTimeoutMs,
    options.requestTimeoutMs,
    isLocal
      ? hasImages
        ? DEFAULT_LOCAL_MULTIMODAL_REQUEST_TIMEOUT_MS
        : DEFAULT_LOCAL_REQUEST_TIMEOUT_MS
      : DEFAULT_REQUEST_TIMEOUT_MS,
  );
  const explicitStall =
    (typeof request.streamStallMs === "number" && Number.isFinite(request.streamStallMs) && request.streamStallMs > 0) ||
    (typeof options.streamStallMs === "number" && Number.isFinite(options.streamStallMs) && options.streamStallMs > 0);
  const streamStallMs = resolveTimeoutMs(
    request.streamStallMs,
    options.streamStallMs,
    isLocal ? DEFAULT_LOCAL_STREAM_STALL_MS : DEFAULT_STREAM_STALL_MS,
  );
  const defaultFirstChunk = explicitStall
    ? streamStallMs
    : isLocal
      ? hasImages
        ? DEFAULT_LOCAL_MULTIMODAL_FIRST_CHUNK_TIMEOUT_MS
        : DEFAULT_LOCAL_FIRST_CHUNK_TIMEOUT_MS
      : hasImages
        ? DEFAULT_REMOTE_MULTIMODAL_FIRST_CHUNK_TIMEOUT_MS
        : streamStallMs;
  const firstChunkTimeoutMs = resolveTimeoutMs(
    request.firstChunkTimeoutMs,
    options.firstChunkTimeoutMs,
    defaultFirstChunk,
  );
  return { requestTimeoutMs, firstChunkTimeoutMs, streamStallMs };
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

async function fetchWithAttemptTimeout(
  doFetch: typeof fetch,
  url: string,
  init: RequestInit,
  outerSignal: AbortSignal,
  timeoutMs: number,
): Promise<{ response: Response; attemptAbort: AbortController; clearHeaderTimer: () => void }> {
  const attemptAbort = new AbortController();
  let timedOut = false;
  const onOuterAbort = () => attemptAbort.abort();
  if (outerSignal.aborted) {
    attemptAbort.abort();
  } else {
    outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    attemptAbort.abort();
  }, timeoutMs);
  const clearHeaderTimer = () => {
    clearTimeout(timer);
    outerSignal.removeEventListener("abort", onOuterAbort);
  };
  try {
    const response = await doFetch(url, { ...init, signal: attemptAbort.signal });
    return { response, attemptAbort, clearHeaderTimer };
  } catch (err) {
    clearHeaderTimer();
    if (timedOut && !outerSignal.aborted) {
      throw new RequestTimeoutError(`Request timed out after ${timeoutMs}ms`);
    }
    throw err;
  }
}

async function* readSseWithStallTimeout(
  body: ReadableStream<Uint8Array>,
  attemptAbort: AbortController,
  outerSignal: AbortSignal,
  stallMs: number,
  firstChunkTimeoutMs: number = stallMs,
): AsyncGenerator<Uint8Array> {
  const iterator = (body as unknown as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
  const onOuterAbort = () => attemptAbort.abort();
  if (outerSignal.aborted) {
    attemptAbort.abort();
  } else {
    outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }

  let receivedAnyChunk = false;
  try {
    while (true) {
      const activeTimeoutMs = receivedAnyChunk ? stallMs : Math.max(stallMs, firstChunkTimeoutMs);
      let timer: ReturnType<typeof setTimeout> | null = null;
      let onAttemptAbort: (() => void) | null = null;
      let stalled = false;
      const nextPromise = iterator.next();
      nextPromise.catch(() => undefined);
      const racePromise = new Promise<IteratorResult<Uint8Array>>((_, reject) => {
        if (attemptAbort.signal.aborted) {
          reject(new Error("aborted"));
          return;
        }
        onAttemptAbort = () => {
          if (stalled && !outerSignal.aborted) {
            reject(new StreamStallError(`Stream stalled for ${activeTimeoutMs}ms`, activeTimeoutMs));
          } else {
            reject(new Error("aborted"));
          }
        };
        attemptAbort.signal.addEventListener("abort", onAttemptAbort, { once: true });
        timer = setTimeout(() => {
          stalled = true;
          if (!outerSignal.aborted) {
            reject(new StreamStallError(`Stream stalled for ${activeTimeoutMs}ms`, activeTimeoutMs));
          }
          attemptAbort.abort();
        }, activeTimeoutMs);
      });
      racePromise.catch(() => undefined);

      let step: IteratorResult<Uint8Array>;
      try {
        step = await Promise.race([nextPromise, racePromise]);
      } catch (err) {
        if (stalled && !outerSignal.aborted) {
          throw new StreamStallError(`Stream stalled for ${activeTimeoutMs}ms`, activeTimeoutMs);
        }
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
        if (onAttemptAbort) attemptAbort.signal.removeEventListener("abort", onAttemptAbort);
      }
      if (step.done) break;
      receivedAnyChunk = true;
      yield step.value;
    }
  } finally {
    outerSignal.removeEventListener("abort", onOuterAbort);
    try {
      void Promise.resolve(iterator.return?.()).catch(() => undefined);
    } catch {
      /* ignore synchronous iterator cleanup failures */
    }
  }
}

async function* iterateSseLines(
  body: ReadableStream<Uint8Array>,
  attemptAbort: AbortController,
  outerSignal: AbortSignal,
  stallMs: number,
  firstChunkTimeoutMs: number = stallMs,
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of readSseWithStallTimeout(body, attemptAbort, outerSignal, stallMs, firstChunkTimeoutMs)) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line !== "") yield line;
    }
  }
  if (outerSignal.aborted) return;
  buffer += decoder.decode();
  if (buffer.length > 0) {
    for (const rawLine of buffer.split("\n")) {
      const line = rawLine.trim();
      if (line !== "") yield line;
    }
  }
}

type FetchAttemptResult =
  | { ok: true; response: Response; attemptAbort: AbortController }
  | { ok: false; aborted: true }
  | { ok: false; aborted: false; errorEvent: BrainEvent };

async function fetchSseWithTransientRetry(opts: {
  doFetch: typeof fetch;
  url: string;
  headers: Record<string, string>;
  bodyJson: string;
  outerSignal: AbortSignal;
  requestTimeoutMs: number;
  retryDelaysMs: readonly number[];
  hasTools: boolean;
  local?: boolean;
}): Promise<FetchAttemptResult> {
  let response: Response;
  let attemptAbort: AbortController;
  let errorDetail = "";
  let rawErrorDetail = "";
  for (let transientAttempt = 0; ; transientAttempt += 1) {
    let attempt: { response: Response; attemptAbort: AbortController; clearHeaderTimer: () => void };
    try {
      attempt = await fetchWithAttemptTimeout(
        opts.doFetch,
        opts.url,
        {
          method: "POST",
          headers: opts.headers,
          body: opts.bodyJson,
        },
        opts.outerSignal,
        opts.requestTimeoutMs,
      );
    } catch (error) {
      if (opts.outerSignal.aborted) return { ok: false, aborted: true };
      if (transientAttempt > 0 && transientAttempt < opts.retryDelaysMs.length && isTransientNetworkError(error)) {
        const waitMs = opts.retryDelaysMs[transientAttempt]!;
        if (!(await sleepWithAbort(waitMs, opts.outerSignal))) {
          return { ok: false, aborted: true };
        }
        continue;
      }
      const msg =
        error instanceof RequestTimeoutError
          ? `The model request timed out after ${opts.requestTimeoutMs}ms`
          : `The model could not be reached: ${error instanceof Error ? error.message : String(error)}`;
      return { ok: false, aborted: false, errorEvent: { type: "error", message: msg, retryable: true } };
    }

    response = attempt.response;
    attemptAbort = attempt.attemptAbort;

    if (response.ok && response.body) {
      attempt.clearHeaderTimer();
      return { ok: true, response, attemptAbort };
    }

    if (
      response.status !== 503 &&
      TRANSIENT_RETRY_STATUS.has(response.status) &&
      transientAttempt < opts.retryDelaysMs.length
    ) {
      const baseDelay = opts.retryDelaysMs[transientAttempt]!;
      const retryAfterMs = parseRetryAfterMs(response.headers?.get?.("retry-after") ?? null);
      const waitMs = retryAfterMs !== null ? Math.max(baseDelay, retryAfterMs) : baseDelay;
      attempt.clearHeaderTimer();
      void response.body?.cancel?.().catch(() => undefined);
      if (!(await sleepWithAbort(waitMs, opts.outerSignal))) {
        return { ok: false, aborted: true };
      }
      continue;
    }

    try {
      rawErrorDetail = await response.text();
      errorDetail = rawErrorDetail.slice(0, 400);
    } catch {
      rawErrorDetail = "";
      errorDetail = "";
      /* the body is only for the message */
    } finally {
      attempt.clearHeaderTimer();
    }
    const isOverflowDetail = CONTEXT_OVERFLOW_RE.test(rawErrorDetail);
    if (response.status === 503 && !isOverflowDetail && transientAttempt < opts.retryDelaysMs.length) {
      const baseDelay = opts.retryDelaysMs[transientAttempt]!;
      const retryAfterMs = parseRetryAfterMs(response.headers?.get?.("retry-after") ?? null);
      const waitMs = retryAfterMs !== null ? Math.max(baseDelay, retryAfterMs) : baseDelay;
      if (!(await sleepWithAbort(waitMs, opts.outerSignal))) {
        return { ok: false, aborted: true };
      }
      continue;
    }
    const nonRetryable409 = response.status === 409 && isNonRetryable409Body(rawErrorDetail);
    if (
      response.status === 409 &&
      !isOverflowDetail &&
      !nonRetryable409 &&
      (opts.local === true || TRANSIENT_STREAM_ERROR_RE.test(rawErrorDetail)) &&
      transientAttempt < opts.retryDelaysMs.length
    ) {
      const waitMs = opts.retryDelaysMs[transientAttempt]!;
      if (!(await sleepWithAbort(waitMs, opts.outerSignal))) {
        return { ok: false, aborted: true };
      }
      continue;
    }
    break;
  }

  const detailForMatch = rawErrorDetail || errorDetail;
  const isOverflow =
    (OVERFLOW_STATUS.has(response.status) || response.status === 409 || response.status === 503) &&
    CONTEXT_OVERFLOW_RE.test(detailForMatch);
  const toolsRefused =
    !isOverflow &&
    opts.hasTools &&
    TOOL_REFUSAL_STATUS.has(response.status) &&
    TOOLS_NOT_TAKEN.test(detailForMatch);
  const isBusy409 =
    response.status === 409 &&
    !isOverflow &&
    !isNonRetryable409Body(detailForMatch) &&
    (opts.local === true || TRANSIENT_STREAM_ERROR_RE.test(detailForMatch));
  const displayDetail = formatHttpErrorDetail(errorDetail, detailForMatch, isOverflow);
  return {
    ok: false,
    aborted: false,
    errorEvent: {
      type: "error",
      message: `The model answered ${response.status}${displayDetail ? `: ${displayDetail}` : ""}`,
      retryable: !isOverflow && (isBusy409 || response.status === 408 || response.status === 429 || response.status >= 500),
      ...(isOverflow
        ? { code: "context-overflow" as const }
        : toolsRefused
          ? { code: "tools-unsupported" as const }
          : {}),
    },
  };
}

export function isNonRetryable409Body(rawDetail: string): boolean {
  if (!rawDetail) return false;
  try {
    const parsed = JSON.parse(rawDetail) as Record<string, unknown>;
    const errObj =
      parsed && typeof parsed["error"] === "object" && parsed["error"] !== null
        ? (parsed["error"] as Record<string, unknown>)
        : null;
    const detailsObj =
      parsed && typeof parsed["details"] === "object" && parsed["details"] !== null
        ? (parsed["details"] as Record<string, unknown>)
        : errObj && typeof errObj["details"] === "object" && errObj["details"] !== null
          ? (errObj["details"] as Record<string, unknown>)
          : null;
    if (
      parsed["retryable"] === false ||
      errObj?.["retryable"] === false ||
      detailsObj?.["retryable"] === false
    ) {
      return true;
    }
    if (
      parsed["reason"] === "insufficient_physical_vram" ||
      errObj?.["reason"] === "insufficient_physical_vram" ||
      detailsObj?.["reason"] === "insufficient_physical_vram"
    ) {
      return true;
    }
  } catch {
    // Fallback regex check for truncated JSON bodies
  }
  return /insufficient_physical_vram|"retryable"\s*:\s*false/i.test(rawDetail);
}

function formatHttpErrorDetail(detail: string, overflowSource: string, isOverflow: boolean): string {
  if (!isOverflow) return detail;
  const hasOverflowMatch = CONTEXT_OVERFLOW_RE.test(detail);
  const fullLimit = parseContextLimitFromError(overflowSource);
  const hasLimitMatch = fullLimit === null || parseContextLimitFromError(detail) !== null;
  if (hasOverflowMatch && hasLimitMatch) return detail;

  const parts: string[] = [];
  if (detail) {
    parts.push(detail.slice(0, 180));
  }
  const ovfMatch = CONTEXT_OVERFLOW_RE.exec(overflowSource);
  if (ovfMatch) {
    const start = Math.max(0, ovfMatch.index - 80);
    const end = Math.min(overflowSource.length, ovfMatch.index + ovfMatch[0].length + 140);
    const snippet = overflowSource.slice(start, end).trim();
    if (snippet && !parts.some((p) => p.includes(snippet))) {
      parts.push(snippet);
    }
  }
  let combined = parts.join(" ... ");
  if (!CONTEXT_OVERFLOW_RE.test(combined)) {
    combined = combined ? `${combined} (context_length_exceeded)` : "context_length_exceeded";
  }
  if (fullLimit !== null && parseContextLimitFromError(combined) === null) {
    combined = `${combined} (context_length=${fullLimit})`;
  }
  return combined;
}

export function parseContextLimitFromError(detail: string): number | null {
  if (!detail) return null;
  const patterns = [
    /(?:available\s+)?context\s+(?:size|length|window)\s*(?:is|of|:|=|\()\s*(\d[\d,]*)\s*(?:tokens?)?/i,
    /(?:n_ctx|max_model_len|context_length)\s*(?:is|of|:|=|\()\s*(\d[\d,]*)/i,
    />\s*(\d[\d,]*)\s*(?:maximum|max|limit|tokens?\s+maximum)/i,
    /maximum\s+(?:is|of|:)?\s*(\d[\d,]*)\s*tokens/i,
  ];
  for (const re of patterns) {
    const match = re.exec(detail);
    if (!match?.[1]) continue;
    const n = Number(match[1].replace(/,/g, ""));
    if (Number.isFinite(n) && n >= 1024 && n <= 2_000_000) {
      return Math.trunc(n);
    }
  }
  return null;
}

function extractFirstBalancedObject(text: string): string | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let quoteChar: '"' | "'" | null = null;
  let escaped = false;
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoteChar !== null) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === quoteChar) {
        quoteChar = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quoteChar = ch;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  return null;
}

function escapeRawControlCharsInStrings(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (!inString) {
      out += ch;
      if (ch === '"') inString = true;
      continue;
    }
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      out += ch;
      inString = false;
      continue;
    }
    if (ch === "\n") {
      out += "\\n";
    } else if (ch === "\r") {
      out += "\\r";
    } else if (ch === "\t") {
      out += "\\t";
    } else {
      out += ch;
    }
  }
  return out;
}

function tryParsePlainObject(candidate: string): Record<string, unknown> | null {
  try {
    let parsed: unknown = JSON.parse(candidate);
    if (typeof parsed === "string") {
      parsed = JSON.parse(parsed);
    }
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* keep trying repairs */
  }
  return null;
}

function quoteUnquotedKeysOutsideStrings(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let expectKey = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      expectKey = false;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "{" || ch === ",") {
      expectKey = true;
      out += ch;
      i += 1;
      continue;
    }

    if (/\s/.test(ch)) {
      out += ch;
      i += 1;
      continue;
    }

    if (expectKey && /[A-Za-z_]/.test(ch)) {
      const rest = text.slice(i);
      const match = /^([A-Za-z_][\w-]*)(\s*:)/.exec(rest);
      if (match) {
        out += `"${match[1]}"${match[2]}`;
        i += match[0].length;
        expectKey = false;
        continue;
      }
    }

    expectKey = false;
    out += ch;
    i += 1;
  }
  return out;
}

function convertSingleQuotedStrings(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"') {
      out += ch;
      i += 1;
      let esc = false;
      while (i < text.length) {
        const c = text[i]!;
        out += c;
        i += 1;
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') break;
      }
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      let buf = "";
      let closed = false;
      while (j < text.length) {
        const c = text[j]!;
        if (c === "\\") {
          const next = text[j + 1];
          if (next === undefined) break;
          if (next === "'") buf += "'";
          else if (next === '"') buf += '"';
          else if (next === "\\") buf += "\\";
          else if (next === "/") buf += "/";
          else if (next === "n") buf += "\n";
          else if (next === "r") buf += "\r";
          else if (next === "t") buf += "\t";
          else if (next === "b") buf += "\b";
          else if (next === "f") buf += "\f";
          else if (next === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(j + 2, j + 6))) {
            buf += String.fromCharCode(Number.parseInt(text.slice(j + 2, j + 6), 16));
            j += 6;
            continue;
          } else {
            buf += `\\${next}`;
          }
          j += 2;
          continue;
        }
        if (c === "'") {
          closed = true;
          j += 1;
          break;
        }
        buf += c;
        j += 1;
      }
      if (closed) {
        out += JSON.stringify(buf);
        i = j;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function replaceGemmaStringDelimiters(raw: string): string {
  return raw.replace(/<\|"\|>([\s\S]*?)<\|"\|>/g, (_m, inner: string) => JSON.stringify(inner));
}

function normalizePythonLiteralsOutsideStrings(text: string): string {
  let out = "";
  let quoteChar: '"' | "'" | null = null;
  let escaped = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (quoteChar !== null) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === quoteChar) {
        quoteChar = null;
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quoteChar = ch;
      out += ch;
      i += 1;
      continue;
    }
    const prev = i > 0 ? text[i - 1]! : "";
    if (!/[A-Za-z0-9_$]/.test(prev)) {
      const replacement = text.startsWith("True", i)
        ? ["True", "true"]
        : text.startsWith("False", i)
          ? ["False", "false"]
          : text.startsWith("None", i)
            ? ["None", "null"]
            : null;
      if (replacement) {
        const [pyWord, jsonWord] = replacement;
        const after = text[i + pyWord!.length] ?? "";
        if (!/[A-Za-z0-9_$]/.test(after) && !/^\s*:/.test(text.slice(i + pyWord!.length))) {
          out += jsonWord!;
          i += pyWord!.length;
          continue;
        }
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Repairs near-valid JSON arguments commonly emitted by local open-weight models
 * (double-encoded JSON strings, markdown code fences, trailing commas, unquoted JS keys,
 * single-quoted strings, Python literals, and literal newlines inside strings).
 * Returns the original string intact when valid or unrecoverable.
 */
export function repairToolCallArguments(raw: string): {
  json: string;
  parsed: Record<string, unknown> | null;
  repaired: boolean;
} {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { json: "{}", parsed: {}, repaired: false };
  }
  try {
    const direct: unknown = JSON.parse(trimmed);
    if (typeof direct === "object" && direct !== null && !Array.isArray(direct)) {
      return { json: trimmed, parsed: direct as Record<string, unknown>, repaired: false };
    }
  } catch {
    /* attempt structured repair below */
  }

  let base = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const extracted = extractFirstBalancedObject(base);
  if (extracted) {
    base = extracted;
  }

  const candidates = new Set<string>();
  const pushVariant = (s: string): void => {
    candidates.add(s);
    candidates.add(s.replace(/,(\s*[}\]])/g, "$1"));
    const pyNorm = normalizePythonLiteralsOutsideStrings(s);
    if (pyNorm !== s) {
      candidates.add(pyNorm);
      candidates.add(pyNorm.replace(/,(\s*[}\]])/g, "$1"));
    }
  };

  pushVariant(base);
  const quotedKeys = quoteUnquotedKeysOutsideStrings(base);
  pushVariant(quotedKeys);
  pushVariant(escapeRawControlCharsInStrings(base));
  pushVariant(escapeRawControlCharsInStrings(quotedKeys));

  const singleQuoted = convertSingleQuotedStrings(base);
  if (singleQuoted !== base) {
    pushVariant(singleQuoted);
    const quotedKeysSingle = quoteUnquotedKeysOutsideStrings(singleQuoted);
    pushVariant(quotedKeysSingle);
    pushVariant(escapeRawControlCharsInStrings(singleQuoted));
    pushVariant(escapeRawControlCharsInStrings(quotedKeysSingle));
  }

  for (const cand of candidates) {
    const obj = tryParsePlainObject(cand);
    if (obj) {
      return { json: JSON.stringify(obj), parsed: obj, repaired: true };
    }
  }
  return { json: raw, parsed: null, repaired: false };
}

function parseXmlParamValue(raw: string): unknown {
  const stripped = raw.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
  const trimmed = stripped.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^(?:\{[\s\S]*\}|\[[\s\S]*\])$/.test(trimmed)) {
    try {
      return JSON.parse(trimmed);
    } catch {
      /* keep raw string when not valid JSON */
    }
  }
  return stripped;
}

function parseXmlFunctionArgs(fnBody: string): Record<string, unknown> {
  const argsObj: Record<string, unknown> = {};
  for (const paramMatch of fnBody.matchAll(/<parameter=([A-Za-z_][\w.-]*)>([\s\S]*?)<\/parameter>/gi)) {
    const key = paramMatch[1]!.trim();
    argsObj[key] = parseXmlParamValue(paramMatch[2] ?? "");
  }
  return argsObj;
}

function parseGemmaToolArguments(rawArgs: string): { json: string; ok: boolean } {
  const trimmed = rawArgs.trim();
  if (trimmed === "" || trimmed === "{}") {
    return { json: "{}", ok: true };
  }
  if (!trimmed.startsWith("{") && !trimmed.startsWith("```")) {
    return { json: "{}", ok: false };
  }
  const withJsonStrings = replaceGemmaStringDelimiters(trimmed);
  const repaired = repairToolCallArguments(withJsonStrings);
  if (repaired.parsed) {
    return { json: JSON.stringify(repaired.parsed), ok: true };
  }
  return { json: "{}", ok: false };
}

/**
 * Extracts inline `<tool_call>` JSON, `<function=NAME><parameter=KEY>` XML blocks, and
 * Gemma `<|tool_call>call:NAME{...}<tool_call|>` / `<|call:NAME{...}|>` blocks emitted into
 * visible text by local open-weight models when structured `tool_calls` deltas are absent.
 */
export function extractInlineToolCalls(
  text: string,
  knownTools: ReadonlySet<string>,
  nextId?: () => string,
  options?: { trim?: boolean },
): { cleanedText: string; calls: ToolCall[] } {
  const lower = toAsciiLower(text);
  if (
    !lower.includes("<tool_call>") &&
    !lower.includes("<function=") &&
    !lower.includes("<|tool_call>") &&
    !lower.includes("<|call:")
  ) {
    return { cleanedText: text, calls: [] };
  }
  const calls: ToolCall[] = [];
  let counter = 0;
  const makeId = nextId ?? (() => `inline_${++counter}`);
  const cleaned = scanInlineTextRange(text, lower, 0, text.length, knownTools, makeId, calls, 0);
  const recovered = recoverUnclosedToolCallAtEof(cleaned, knownTools, makeId, calls);
  if (calls.length === 0) {
    return { cleanedText: text, calls: [] };
  }
  const collapsed = recovered.replace(/\n{3,}/g, "\n\n");
  return {
    cleanedText: options?.trim === false ? collapsed : collapsed.trim(),
    calls,
  };
}

function normalizeOpenAiBaseUrl(rawBase: string): string {
  const cleaned = rawBase
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/(?:chat\/completions|responses)$/i, "");
  if (/^https?:\/\/api\.openai\.com$/i.test(cleaned)) {
    return `${cleaned}/v1`;
  }
  if (/^https?:\/\/openrouter\.ai(?:\/api)?$/i.test(cleaned)) {
    return "https://openrouter.ai/api/v1";
  }
  return cleaned;
}

function normalizeAnthropicBaseUrl(rawBase: string): string {
  const cleaned = rawBase.trim().replace(/\/+$/, "").replace(/\/messages$/i, "");
  if (!/\/v\d+[a-z0-9-]*$/i.test(cleaned)) {
    return `${cleaned}/v1`;
  }
  return cleaned;
}

function normalizeGoogleBaseUrl(rawBase: string): string {
  const cleaned = rawBase.trim().replace(/\/+$/, "").replace(/\/models$/i, "");
  if (!/\/v\d+[a-z0-9-]*$/i.test(cleaned)) {
    return `${cleaned}/v1beta`;
  }
  return cleaned;
}

/**
 * Reasoning models (Qwen3, DeepSeek-R1, QwQ, Nemotron) often wrap internal thoughts in `<think>...</think>` inside the
 * content stream. Speaking those thoughts aloud or showing them as answers ruins a call or a task, so this filter strips
 * them as chunks arrive while letting ordinary text pass without waiting.
 */
const THINK_TAG_PAIRS = [
  { open: "<think>", close: "</think>" },
  { open: "<|channel>thought", close: "<channel|>" },
] as const;

export class ThinkTagFilter {
  private buffer = "";
  private activeCloseTag: string | null = null;
  private trimLeading = false;

  push(delta: string): string {
    return this.pushWithThought(delta).text;
  }

  pushWithThought(delta: string): { text: string; thought: string } {
    if (delta === "") return { text: "", thought: "" };
    this.buffer += delta;
    let text = "";
    let thought = "";
    for (;;) {
      if (this.activeCloseTag !== null) {
        const closeTag = this.activeCloseTag;
        const close = this.buffer.toLowerCase().indexOf(closeTag);
        if (close < 0) {
          // Keep only a possible partial closing tag tail.
          const tail = partialTagTail(this.buffer, closeTag);
          const emitLen = this.buffer.length - tail.length;
          if (emitLen > 0) thought += this.buffer.slice(0, emitLen);
          this.buffer = tail;
          return { text, thought };
        }
        if (close > 0) thought += this.buffer.slice(0, close);
        this.buffer = this.buffer.slice(close + closeTag.length);
        this.activeCloseTag = null;
        this.trimLeading = true;
      }
      if (this.trimLeading) {
        this.buffer = this.buffer.replace(/^\s+/, "");
        if (this.buffer === "") return { text, thought };
        this.trimLeading = false;
      }
      const lower = this.buffer.toLowerCase();
      let matchedPair: (typeof THINK_TAG_PAIRS)[number] | null = null;
      let earliestOpen = -1;
      for (const pair of THINK_TAG_PAIRS) {
        const idx = lower.indexOf(pair.open);
        if (idx >= 0 && (earliestOpen < 0 || idx < earliestOpen)) {
          earliestOpen = idx;
          matchedPair = pair;
        }
      }
      if (!matchedPair || earliestOpen < 0) {
        let longestTail = "";
        for (const pair of THINK_TAG_PAIRS) {
          const tail = partialTagTail(this.buffer, pair.open);
          if (tail.length > longestTail.length) longestTail = tail;
        }
        const emitLen = this.buffer.length - longestTail.length;
        if (emitLen > 0) {
          text += this.buffer.slice(0, emitLen);
          this.buffer = longestTail;
        }
        return { text, thought };
      }
      if (earliestOpen > 0) text += this.buffer.slice(0, earliestOpen);
      this.buffer = this.buffer.slice(earliestOpen + matchedPair.open.length);
      this.activeCloseTag = matchedPair.close;
    }
  }

  finish(): string {
    return this.finishWithThought().text;
  }

  finishWithThought(): { text: string; thought: string } {
    const isThinking = this.activeCloseTag !== null;
    const text = isThinking ? "" : this.trimLeading ? this.buffer.replace(/^\s+/, "") : this.buffer;
    const thought = isThinking ? this.buffer : "";
    this.buffer = "";
    this.activeCloseTag = null;
    this.trimLeading = false;
    return { text, thought };
  }
}

function partialTagTail(text: string, tag: string): string {
  const lower = text.toLowerCase();
  const max = Math.min(lower.length, tag.length - 1);
  for (let len = max; len >= 1; len -= 1) {
    if (lower.endsWith(tag.slice(0, len))) return text.slice(text.length - len);
  }
  return "";
}

const INLINE_OPENING_TAGS = ["<tool_call>", "<function=", "<|tool_call>", "<|call:"] as const;
type InlineOpeningTag = (typeof INLINE_OPENING_TAGS)[number];
const MAX_INLINE_TOOL_BUFFER_CHARS = 65_536;
const CALL_PREFIX_CODES = [99, 97, 108, 108, 58] as const; // "call:"
const BIT_TOOL_CALL = 1;
const BIT_XML_FUNCTION = 2;
const BIT_GEMMA_TOOL_CALL = 4;
const BIT_GEMMA_COMPACT_CALL = 8;

function inlineTagBit(tag: InlineOpeningTag): number {
  switch (tag) {
    case "<tool_call>":
      return BIT_TOOL_CALL;
    case "<function=":
      return BIT_XML_FUNCTION;
    case "<|tool_call>":
      return BIT_GEMMA_TOOL_CALL;
    case "<|call:":
      return BIT_GEMMA_COMPACT_CALL;
  }
}

function toAsciiLower(text: string): string {
  if (text.length === 1) {
    const code = text.charCodeAt(0);
    return code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : text;
  }
  return !/[^\x00-\x7f]/.test(text)
    ? text.toLowerCase()
    : text.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11 || code === 160;
}

function isIdentStartCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isIdentContinueCode(code: number): boolean {
  return isIdentStartCode(code) || (code >= 48 && code <= 57) || code === 46 || code === 45;
}

function partialInlineOpeningTailLength(lower: string): number {
  let best = 0;
  for (const tag of INLINE_OPENING_TAGS) {
    const max = Math.min(lower.length, tag.length - 1);
    for (let len = max; len > best; len -= 1) {
      if (lower.endsWith(tag.slice(0, len))) {
        best = len;
        break;
      }
    }
  }
  return best;
}

function findEarliestInlineOpenInRange(
  lower: string,
  from: number,
  limit: number,
): { index: number; tag: InlineOpeningTag } | null {
  let cursor = from;
  while (cursor < limit) {
    const lt = lower.indexOf("<", cursor);
    if (lt < 0 || lt >= limit) return null;
    const ch1 = lower.charCodeAt(lt + 1);
    if (ch1 === 116 && lt + 11 <= limit && lower.startsWith("<tool_call>", lt)) {
      return { index: lt, tag: "<tool_call>" };
    }
    if (ch1 === 102 && lt + 10 <= limit && lower.startsWith("<function=", lt)) {
      return { index: lt, tag: "<function=" };
    }
    if (ch1 === 124) {
      if (lt + 12 <= limit && lower.startsWith("<|tool_call>", lt)) {
        return { index: lt, tag: "<|tool_call>" };
      }
      if (lt + 7 <= limit && lower.startsWith("<|call:", lt)) {
        return { index: lt, tag: "<|call:" };
      }
    }
    cursor = lt + 1;
  }
  return null;
}

type PrefixClassifyResult = "match" | "partial" | "mismatch";

function classifyInlineOpeningPrefixInRange(
  buffer: string,
  lower: string,
  pos: number,
  rangeEnd: number,
  tag: InlineOpeningTag,
): PrefixClassifyResult {
  if (tag === "<tool_call>") {
    return "match";
  }
  if (tag === "<|call:") {
    const p = pos + 7;
    if (p >= rangeEnd) return "partial";
    return isIdentStartCode(buffer.charCodeAt(p)) ? "match" : "mismatch";
  }
  if (tag === "<function=") {
    let p = pos + 10;
    if (p >= rangeEnd) return "partial";
    if (!isIdentStartCode(buffer.charCodeAt(p))) return "mismatch";
    p += 1;
    while (p < rangeEnd && isIdentContinueCode(buffer.charCodeAt(p))) {
      p += 1;
    }
    if (p >= rangeEnd) return "partial";
    return buffer.charCodeAt(p) === 62 ? "match" : "mismatch";
  }
  // tag === "<|tool_call>"
  let p = pos + 12;
  while (p < rangeEnd && isWhitespaceCode(buffer.charCodeAt(p))) {
    p += 1;
  }
  if (p >= rangeEnd) return "partial";
  for (let k = 0; k < 5; k += 1) {
    if (p + k >= rangeEnd) return "partial";
    if (lower.charCodeAt(p + k) !== CALL_PREFIX_CODES[k]) return "mismatch";
  }
  const nameStart = p + 5;
  if (nameStart >= rangeEnd) return "partial";
  return isIdentStartCode(buffer.charCodeAt(nameStart)) ? "match" : "mismatch";
}

function isWellFormedXmlFunctionBodyRange(
  buffer: string,
  lower: string,
  bodyStart: number,
  bodyEnd: number,
): boolean {
  let p = bodyStart;
  while (p < bodyEnd) {
    while (p < bodyEnd && isWhitespaceCode(buffer.charCodeAt(p))) {
      p += 1;
    }
    if (p >= bodyEnd) return true;
    if (p + 11 > bodyEnd || !lower.startsWith("<parameter=", p)) {
      return false;
    }
    let q = p + 11;
    if (q >= bodyEnd || !isIdentStartCode(buffer.charCodeAt(q))) {
      return false;
    }
    q += 1;
    while (q < bodyEnd && isIdentContinueCode(buffer.charCodeAt(q))) {
      q += 1;
    }
    if (q >= bodyEnd || buffer.charCodeAt(q) !== 62) {
      return false;
    }
    const pClose = lower.indexOf("</parameter>", q + 1);
    if (pClose < 0 || pClose >= bodyEnd) {
      return false;
    }
    p = pClose + 12;
  }
  return true;
}

type ParsedInlineBlock =
  | { kind: "known"; call: ToolCall }
  | { kind: "unknown" }
  | { kind: "invalid" };

interface SearchHint {
  searchedFrom: number;
  pos: number;
  clearedEnd: number;
}

function createSearchHint(): SearchHint {
  return { searchedFrom: 0, pos: -2, clearedEnd: 0 };
}

interface ScanHints {
  openToolCall: SearchHint;
  openXmlFn: SearchHint;
  openGemmaTc: SearchHint;
  openGemmaCall: SearchHint;
  closeToolCall: SearchHint;
  closeXmlFn: SearchHint;
  closeXmlParam: SearchHint;
  closePipeGt: SearchHint;
  lBrace: SearchHint;
}

function createScanHints(): ScanHints {
  return {
    openToolCall: createSearchHint(),
    openXmlFn: createSearchHint(),
    openGemmaTc: createSearchHint(),
    openGemmaCall: createSearchHint(),
    closeToolCall: createSearchHint(),
    closeXmlFn: createSearchHint(),
    closeXmlParam: createSearchHint(),
    closePipeGt: createSearchHint(),
    lBrace: createSearchHint(),
  };
}

function resetSearchHint(h: SearchHint): void {
  h.searchedFrom = 0;
  h.pos = -2;
  h.clearedEnd = 0;
}

function resetScanHints(hints: ScanHints): void {
  resetSearchHint(hints.openToolCall);
  resetSearchHint(hints.openXmlFn);
  resetSearchHint(hints.openGemmaTc);
  resetSearchHint(hints.openGemmaCall);
  resetSearchHint(hints.closeToolCall);
  resetSearchHint(hints.closeXmlFn);
  resetSearchHint(hints.closeXmlParam);
  resetSearchHint(hints.closePipeGt);
  resetSearchHint(hints.lBrace);
}

function getOpenHint(hints: ScanHints, tag: InlineOpeningTag): SearchHint {
  switch (tag) {
    case "<tool_call>":
      return hints.openToolCall;
    case "<function=":
      return hints.openXmlFn;
    case "<|tool_call>":
      return hints.openGemmaTc;
    case "<|call:":
      return hints.openGemmaCall;
  }
}

function findHinted(
  haystack: string,
  needle: string,
  hint: SearchHint,
  baseOffset: number,
  fromRel: number,
  limitRel: number,
): number {
  if (fromRel + needle.length > haystack.length) {
    return -1;
  }
  const fromAbs = baseOffset + fromRel;
  const limitAbs = baseOffset + limitRel;
  const bufEndAbs = baseOffset + haystack.length;

  if (hint.pos >= 0 && fromAbs >= hint.searchedFrom && fromAbs <= hint.pos) {
    return hint.pos < limitAbs ? hint.pos - baseOffset : -1;
  }

  if (hint.pos === -1 && fromAbs >= hint.searchedFrom) {
    if (fromAbs <= hint.clearedEnd) {
      if (limitAbs <= hint.clearedEnd) {
        return -1;
      }
      const scanStartAbs = hint.clearedEnd;
      const scanStartRel = scanStartAbs - baseOffset;
      if (scanStartRel + needle.length > haystack.length) {
        return -1;
      }
      const idx = haystack.indexOf(needle, scanStartRel);
      if (idx >= 0) {
        hint.pos = baseOffset + idx;
        hint.clearedEnd = hint.pos;
        return idx < limitRel ? idx : -1;
      }
      const newCleared = bufEndAbs - needle.length + 1;
      if (newCleared > hint.clearedEnd) {
        hint.clearedEnd = newCleared;
      }
      return -1;
    }
    if (hint.clearedEnd >= baseOffset && fromAbs - hint.clearedEnd <= 2048) {
      const scanStartRel = hint.clearedEnd - baseOffset;
      const idx = haystack.indexOf(needle, scanStartRel);
      if (idx >= 0) {
        hint.pos = baseOffset + idx;
        hint.clearedEnd = hint.pos;
        if (idx >= fromRel) {
          return idx < limitRel ? idx : -1;
        }
      } else {
        const newCleared = bufEndAbs - needle.length + 1;
        if (newCleared > hint.clearedEnd) {
          hint.clearedEnd = newCleared;
        }
        return -1;
      }
    }
  }

  const idx = haystack.indexOf(needle, fromRel);
  hint.searchedFrom = fromAbs;
  if (idx >= 0) {
    hint.pos = baseOffset + idx;
    hint.clearedEnd = hint.pos;
    return idx < limitRel ? idx : -1;
  }
  hint.pos = -1;
  const cleared = bufEndAbs - needle.length + 1;
  hint.clearedEnd = cleared > fromAbs ? cleared : fromAbs;
  return -1;
}

class BraceMemo {
  private readonly nextDrop: Int32Array;
  private readonly firstLtS0: Int32Array;
  private readonly quoteEnd: Int32Array;
  private readonly gemmaEndHint: SearchHint | null;

  constructor(
    private readonly buffer: string,
    private readonly len: number,
    private readonly useGemmaStr: boolean,
  ) {
    this.nextDrop = new Int32Array(len);
    this.nextDrop.fill(-2);
    this.firstLtS0 = new Int32Array(len);
    this.firstLtS0.fill(-1);
    this.quoteEnd = new Int32Array(len);
    this.quoteEnd.fill(-2);
    this.gemmaEndHint = useGemmaStr ? createSearchHint() : null;
  }

  findQuoteEnd(startAfterQuote: number): number {
    const len = this.len;
    if (startAfterQuote >= len) return -1;
    const cached = this.quoteEnd[startAfterQuote]!;
    if (cached !== -2) return cached;

    const unescPositions: number[] = [];
    let k = startAfterQuote;
    let esc = false;
    let result = -1;
    while (k < len) {
      if (esc) {
        esc = false;
        k += 1;
        continue;
      }
      const existing = this.quoteEnd[k]!;
      if (existing !== -2) {
        result = existing;
        break;
      }
      unescPositions.push(k);
      const ch = this.buffer.charCodeAt(k);
      if (ch === 92) {
        esc = true;
        k += 1;
        continue;
      }
      if (ch === 34) {
        result = k + 1;
        break;
      }
      k += 1;
    }
    for (let m = 0; m < unescPositions.length; m += 1) {
      this.quoteEnd[unescPositions[m]!] = result;
    }
    return result;
  }

  private ensureComputedFrom(startPos: number): void {
    if (startPos < 0 || startPos >= this.len || this.nextDrop[startPos] !== -2) return;

    const levelNodes: number[][] = [[]];
    const levelLts: number[][] = [[]];
    let k = startPos;

    while (k < this.len) {
      const top = levelNodes.length - 1;
      const existingDrop = this.nextDrop[k]!;
      if (existingDrop !== -2) {
        const existingLt = this.firstLtS0[k]!;
        const nodes = levelNodes[top]!;
        const lts = levelLts[top]!;
        let curLt = existingLt;
        for (let m = nodes.length - 1; m >= 0; m -= 1) {
          const nLt = lts[m]!;
          if (nLt >= 0) curLt = nLt;
          const p = nodes[m]!;
          this.nextDrop[p] = existingDrop;
          this.firstLtS0[p] = curLt;
        }
        levelNodes.pop();
        levelLts.pop();
        if (existingDrop < 0 || levelNodes.length === 0) {
          if (existingDrop < 0) {
            for (let d = levelNodes.length - 1; d >= 0; d -= 1) {
              const remNodes = levelNodes[d]!;
              const remLts = levelLts[d]!;
              let rLt = curLt;
              for (let m = remNodes.length - 1; m >= 0; m -= 1) {
                const nLt = remLts[m]!;
                if (nLt >= 0) rLt = nLt;
                const p = remNodes[m]!;
                this.nextDrop[p] = -1;
                this.firstLtS0[p] = rLt;
              }
              curLt = rLt;
            }
          }
          return;
        }
        const parentLts = levelLts[levelLts.length - 1]!;
        if (parentLts.length > 0 && curLt >= 0) {
          parentLts[parentLts.length - 1] = curLt;
        }
        k = existingDrop + 1;
        continue;
      }

      const ch = this.buffer.charCodeAt(k);
      if (ch === 34) {
        levelNodes[top]!.push(k);
        levelLts[top]!.push(-1);
        const qEnd = this.findQuoteEnd(k + 1);
        if (qEnd < 0) {
          k = this.len;
          break;
        }
        k = qEnd;
        continue;
      }

      if (this.useGemmaStr && ch === 60 && k + 5 <= this.len && this.buffer.startsWith('<|"|>', k)) {
        const nextG = findHinted(this.buffer, '<|"|>', this.gemmaEndHint!, 0, k + 5, this.len);
        if (nextG < 0) {
          levelNodes[top]!.push(k);
          levelLts[top]!.push(k);
          k += 5;
          continue;
        }
        levelNodes[top]!.push(k);
        levelLts[top]!.push(-1);
        k = nextG + 5;
        continue;
      }

      if (ch === 123) {
        levelNodes[top]!.push(k);
        levelLts[top]!.push(-1);
        levelNodes.push([]);
        levelLts.push([]);
        k += 1;
        continue;
      }

      if (ch === 125) {
        const nodes = levelNodes.pop()!;
        const lts = levelLts.pop()!;
        let curLt = -1;
        for (let m = nodes.length - 1; m >= 0; m -= 1) {
          const nLt = lts[m]!;
          if (nLt >= 0) curLt = nLt;
          const p = nodes[m]!;
          this.nextDrop[p] = k;
          this.firstLtS0[p] = curLt;
        }
        if (levelNodes.length === 0) {
          return;
        }
        const parentLts = levelLts[levelLts.length - 1]!;
        if (parentLts.length > 0 && curLt >= 0) {
          parentLts[parentLts.length - 1] = curLt;
        }
        k += 1;
        continue;
      }

      levelNodes[top]!.push(k);
      levelLts[top]!.push(ch === 60 ? k : -1);
      k += 1;
    }

    let curLt = -1;
    for (let d = levelNodes.length - 1; d >= 0; d -= 1) {
      const remNodes = levelNodes[d]!;
      const remLts = levelLts[d]!;
      for (let m = remNodes.length - 1; m >= 0; m -= 1) {
        const nLt = remLts[m]!;
        if (nLt >= 0) curLt = nLt;
        const p = remNodes[m]!;
        this.nextDrop[p] = -1;
        this.firstLtS0[p] = curLt;
      }
    }
  }

  findDrop(startPos: number): number {
    if (startPos < 0 || startPos >= this.len) return -1;
    if (this.nextDrop[startPos] === -2) {
      this.ensureComputedFrom(startPos);
    }
    return this.nextDrop[startPos]!;
  }

  getFirstLtS0(startPos: number): number {
    if (startPos < 0 || startPos >= this.len) return -1;
    if (this.nextDrop[startPos] === -2) {
      this.ensureComputedFrom(startPos);
    }
    return this.firstLtS0[startPos]!;
  }
}

interface JsonStringSpan {
  absStart: number;
  absEnd: number;
  closed: boolean;
}

interface ScanMemo {
  deadStarts: Map<number, number>; // inlineDeadKey(absPos, tag) -> max absRangeEnd failed
  closedSpans: Map<number, number>; // inlineDeadKey(absPos, tag) -> absCloseEnd
  jsonStrSpans: JsonStringSpan[];
  sawLargeBrace: boolean;
  braceMemo?: BraceMemo;
  sawLargeGemmaBrace: boolean;
  gemmaBraceMemo?: BraceMemo;
}

function createScanMemo(): ScanMemo {
  return {
    deadStarts: new Map<number, number>(),
    closedSpans: new Map<number, number>(),
    jsonStrSpans: [],
    sawLargeBrace: false,
    sawLargeGemmaBrace: false,
  };
}

function lookupJsonStrSpan(spans: readonly JsonStringSpan[], absPos: number): JsonStringSpan | null {
  const n = spans.length;
  if (n === 0) return null;
  const last = spans[n - 1]!;
  if (absPos >= last.absStart) {
    return absPos < last.absEnd ? last : null;
  }
  let lo = 0;
  let hi = n - 2;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const sp = spans[mid]!;
    if (absPos < sp.absStart) {
      hi = mid - 1;
    } else if (absPos >= sp.absEnd) {
      lo = mid + 1;
    } else {
      return sp;
    }
  }
  return null;
}

function recordJsonStrSpan(
  spans: JsonStringSpan[],
  absStart: number,
  absEnd: number,
  closed: boolean,
): void {
  if (absEnd <= absStart) return;
  const n = spans.length;
  if (n > 0) {
    const last = spans[n - 1]!;
    if (absStart >= last.absEnd) {
      if (absStart === last.absEnd && !last.closed) {
        last.absEnd = absEnd;
        last.closed = closed;
        return;
      }
      spans.push({ absStart, absEnd, closed });
      return;
    }
    if (!last.closed && absStart >= last.absStart && absStart <= last.absEnd) {
      if (absEnd > last.absEnd) last.absEnd = absEnd;
      if (closed) last.closed = true;
      return;
    }
  } else {
    spans.push({ absStart, absEnd, closed });
    return;
  }

  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (spans[mid]!.absEnd < absStart) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  if (lo < n && spans[lo]!.absEnd === absStart && spans[lo]!.closed) {
    lo += 1;
  }
  let mergeStart = absStart;
  let mergeEnd = absEnd;
  let mergeClosed = closed;
  let eraseEnd = lo;
  while (eraseEnd < n) {
    const cur = spans[eraseEnd]!;
    if (cur.absStart > mergeEnd || (cur.absStart === mergeEnd && mergeClosed)) {
      break;
    }
    if (cur.absStart < mergeStart) mergeStart = cur.absStart;
    if (cur.absEnd > mergeEnd) mergeEnd = cur.absEnd;
    if (cur.closed) mergeClosed = true;
    eraseEnd += 1;
  }
  spans.splice(lo, eraseEnd - lo, { absStart: mergeStart, absEnd: mergeEnd, closed: mergeClosed });
}

function inlineDeadKey(absPos: number, tag: InlineOpeningTag): number {
  return absPos * 16 + inlineTagBit(tag);
}

function findQuoteEndDirect(buffer: string, startAfterQuote: number, limit: number): number {
  let esc = false;
  for (let i = startAfterQuote; i < limit; i += 1) {
    if (esc) {
      esc = false;
      continue;
    }
    const ch = buffer.charCodeAt(i);
    if (ch === 92) {
      esc = true;
    } else if (ch === 34) {
      return i + 1;
    }
  }
  return -1;
}

function scanBalancedBraceDirect(
  buffer: string,
  braceStart: number,
  limit: number,
  useGemmaStr = false,
): { braceEnd: number; sawLtS0: boolean } {
  let inString = false;
  let escaped = false;
  let depth = 0;
  for (let i = braceStart; i < limit; i += 1) {
    const ch = buffer.charCodeAt(i);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === 92) {
        escaped = true;
      } else if (ch === 34) {
        inString = false;
      }
      continue;
    }
    if (ch === 34) {
      inString = true;
    } else if (ch === 60) {
      if (useGemmaStr && i + 5 <= limit && buffer.startsWith('<|"|>', i)) {
        const nextG = buffer.indexOf('<|"|>', i + 5);
        if (nextG >= 0 && nextG < limit) {
          i = nextG + 4;
          continue;
        }
      }
      return { braceEnd: -1, sawLtS0: true };
    } else if (ch === 123) {
      depth += 1;
    } else if (ch === 125) {
      depth -= 1;
      if (depth === 0) {
        return { braceEnd: i, sawLtS0: false };
      }
    }
  }
  return { braceEnd: -1, sawLtS0: false };
}

function findBalancedBraceEndDirect(buffer: string, braceStart: number, limit: number): number {
  return scanBalancedBraceDirect(buffer, braceStart, limit, false).braceEnd;
}

function hasTopLevelNameKey(
  buffer: string,
  braceStart: number,
  braceEnd: number,
  braceMemo?: BraceMemo,
): boolean {
  let p = braceStart + 1;
  let expectKey = true;
  while (p < braceEnd) {
    const ch = buffer.charCodeAt(p);
    if (isWhitespaceCode(ch)) {
      p += 1;
      continue;
    }
    if (ch === 44) {
      expectKey = true;
      p += 1;
      continue;
    }
    if (ch === 34) {
      const qEnd = braceMemo ? braceMemo.findQuoteEnd(p + 1) : findQuoteEndDirect(buffer, p + 1, braceEnd);
      if (qEnd < 0 || qEnd > braceEnd) return false;
      if (expectKey) {
        if (qEnd - p === 6 && buffer.startsWith('"name"', p)) {
          return true;
        }
        if (qEnd - p <= 36) {
          const slash = buffer.indexOf("\\", p + 1);
          if (slash >= 0 && slash < qEnd - 1) {
            try {
              if (JSON.parse(buffer.slice(p, qEnd)) === "name") return true;
            } catch {
              /* ignore invalid escaped key */
            }
          }
        }
        expectKey = false;
      }
      p = qEnd;
      continue;
    }
    if (ch === 123) {
      expectKey = false;
      if (braceMemo) {
        const drop = braceMemo.findDrop(p + 1);
        if (drop < 0 || drop >= braceEnd) return false;
        p = drop + 1;
      } else {
        const subEnd = findBalancedBraceEndDirect(buffer, p, braceEnd);
        if (subEnd < 0) return false;
        p = subEnd + 1;
      }
      continue;
    }
    if (expectKey && isIdentStartCode(ch)) {
      if (p + 4 < braceEnd && buffer.startsWith("name", p) && !isIdentContinueCode(buffer.charCodeAt(p + 4))) {
        let q = p + 4;
        while (q < braceEnd && isWhitespaceCode(buffer.charCodeAt(q))) q += 1;
        if (q < braceEnd && buffer.charCodeAt(q) === 58) {
          return true;
        }
      }
      expectKey = false;
      p += 1;
      while (p < braceEnd && isIdentContinueCode(buffer.charCodeAt(p))) p += 1;
      continue;
    }
    expectKey = false;
    p += 1;
  }
  return false;
}

function findGemmaToolCloseTagLen(lower: string, idx: number, closeEnd: number): number {
  if (closeEnd - idx >= 13 && lower.startsWith("<|tool_call|>", closeEnd - 13)) return 13;
  if (closeEnd - idx >= 12 && lower.startsWith("<tool_call|>", closeEnd - 12)) return 12;
  if (closeEnd - idx >= 12 && lower.startsWith("<|tool_call>", closeEnd - 12)) return 12;
  if (closeEnd - idx >= 7 && lower.startsWith("<|end|>", closeEnd - 7)) return 7;
  return 0;
}

function rejectLargeGemmaBraceEarly(
  buffer: string,
  argStart: number,
  argEnd: number,
  memo?: ScanMemo,
): boolean {
  if (buffer.lastIndexOf("}", argEnd - 1) < argStart) {
    return true;
  }
  const spanLen = argEnd - argStart;
  if (spanLen <= 256) return false;

  let useMemo = false;
  if (memo) {
    if (memo.gemmaBraceMemo) {
      useMemo = true;
    } else if (memo.sawLargeGemmaBrace) {
      memo.gemmaBraceMemo = new BraceMemo(buffer, buffer.length, true);
      useMemo = true;
    } else {
      memo.sawLargeGemmaBrace = true;
    }
  }

  if (useMemo && memo?.gemmaBraceMemo) {
    const braceEnd = memo.gemmaBraceMemo.findDrop(argStart + 1);
    if (braceEnd < 0 || braceEnd >= argEnd) return true;
    const firstLt = memo.gemmaBraceMemo.getFirstLtS0(argStart + 1);
    if (firstLt >= 0 && firstLt <= braceEnd) return true;
    return false;
  }

  const { braceEnd, sawLtS0 } = scanBalancedBraceDirect(buffer, argStart, argEnd, true);
  return braceEnd < 0 || sawLtS0;
}

function tryParseInlineBlockRange(
  buffer: string,
  lower: string,
  idx: number,
  closeEnd: number,
  tag: InlineOpeningTag,
  knownTools: ReadonlySet<string>,
  makeId: () => string,
  memo?: ScanMemo,
): ParsedInlineBlock {
  if (tag === "<tool_call>") {
    let first = idx + 11;
    const contentEnd = closeEnd - 12;
    while (first < contentEnd && isWhitespaceCode(buffer.charCodeAt(first))) first += 1;
    if (first >= contentEnd) return { kind: "invalid" };
    let last = contentEnd - 1;
    while (last > first && isWhitespaceCode(buffer.charCodeAt(last))) last -= 1;

    const firstCh = buffer.charCodeAt(first);
    if (
      firstCh === 60 &&
      last + 1 - first >= 23 &&
      lower.startsWith("<function=", first) &&
      lower.startsWith("</function>", last - 10)
    ) {
      let p = first + 10;
      if (p <= last - 11 && isIdentStartCode(buffer.charCodeAt(p))) {
        p += 1;
        while (p <= last - 11 && isIdentContinueCode(buffer.charCodeAt(p))) p += 1;
        if (p <= last - 11 && buffer.charCodeAt(p) === 62) {
          const name = buffer.slice(first + 10, p);
          const bodyStart = p + 1;
          const bodyEnd = last - 10;
          if (knownTools.has(name)) {
            return {
              kind: "known",
              call: {
                id: makeId(),
                name,
                arguments: JSON.stringify(parseXmlFunctionArgs(buffer.slice(bodyStart, bodyEnd))),
              },
            };
          }
          return isWellFormedXmlFunctionBodyRange(buffer, lower, bodyStart, bodyEnd)
            ? { kind: "unknown" }
            : { kind: "invalid" };
        }
      }
    }

    if (firstCh !== 123 && firstCh !== 96 && firstCh !== 60) return { kind: "invalid" };
    const lastCh = buffer.charCodeAt(last);
    if (lastCh !== 125 && lastCh !== 96 && lastCh !== 62) return { kind: "invalid" };

    let braceStart = -1;
    if (firstCh === 123) {
      braceStart = first;
    } else if (firstCh === 96 && first + 3 <= last + 1 && buffer.startsWith("```", first)) {
      let p = first + 3;
      if (p + 4 <= last + 1 && lower.startsWith("json", p)) p += 4;
      while (p <= last && isWhitespaceCode(buffer.charCodeAt(p))) p += 1;
      if (p <= last) {
        braceStart = buffer.charCodeAt(p) === 123 ? p : buffer.indexOf("{", p);
        if (braceStart > last) braceStart = -1;
      }
    } else {
      const bIdx = buffer.indexOf("{", first);
      if (bIdx >= 0 && bIdx <= last && findEarliestInlineOpenInRange(lower, first, bIdx) === null) {
        braceStart = bIdx;
      }
    }
    if (braceStart < 0 || braceStart >= last) return { kind: "invalid" };
    if (buffer.lastIndexOf("}", last) < braceStart) return { kind: "invalid" };

    let braceEnd = -1;
    let sawLtS0 = false;
    const limit = last + 1;
    let useMemo = false;
    if (memo && limit - braceStart > 256) {
      if (memo.braceMemo) {
        useMemo = true;
      } else if (memo.sawLargeBrace) {
        memo.braceMemo = new BraceMemo(buffer, buffer.length, false);
        useMemo = true;
      } else {
        memo.sawLargeBrace = true;
      }
    }
    if (useMemo && memo?.braceMemo) {
      braceEnd = memo.braceMemo.findDrop(braceStart + 1);
      if (braceEnd >= limit) braceEnd = -1;
      const firstLt = braceEnd >= 0 ? memo.braceMemo.getFirstLtS0(braceStart + 1) : -1;
      sawLtS0 = firstLt >= 0 && firstLt <= braceEnd;
      if (braceEnd < 0 || sawLtS0 || !hasTopLevelNameKey(buffer, braceStart, braceEnd, memo.braceMemo)) {
        return { kind: "invalid" };
      }
    } else {
      const scan = scanBalancedBraceDirect(buffer, braceStart, limit, false);
      braceEnd = scan.braceEnd;
      sawLtS0 = scan.sawLtS0;
      if (braceEnd < 0 || sawLtS0 || !hasTopLevelNameKey(buffer, braceStart, braceEnd, undefined)) {
        return { kind: "invalid" };
      }
    }

    const repaired = repairToolCallArguments(buffer.slice(braceStart, braceEnd + 1));
    if (!repaired.parsed) return { kind: "invalid" };
    const name = typeof repaired.parsed["name"] === "string" ? repaired.parsed["name"].trim() : "";
    if (!name) return { kind: "invalid" };
    if (!knownTools.has(name)) return { kind: "unknown" };
    const rawArgs = repaired.parsed["arguments"] ?? repaired.parsed["parameters"] ?? {};
    let argJson = "{}";
    if (typeof rawArgs === "string") {
      const checked = repairToolCallArguments(rawArgs);
      argJson = checked.parsed ? JSON.stringify(checked.parsed) : checked.json;
    } else if (typeof rawArgs === "object" && rawArgs !== null && !Array.isArray(rawArgs)) {
      argJson = JSON.stringify(rawArgs);
    }
    return {
      kind: "known",
      call: { id: makeId(), name, arguments: argJson },
    };
  }

  if (tag === "<function=") {
    if (closeEnd - idx < 23 || !lower.startsWith("</function>", closeEnd - 11)) {
      return { kind: "invalid" };
    }
    let p = idx + 10;
    const bodyEnd = closeEnd - 11;
    if (p >= bodyEnd || !isIdentStartCode(buffer.charCodeAt(p))) return { kind: "invalid" };
    p += 1;
    while (p < bodyEnd && isIdentContinueCode(buffer.charCodeAt(p))) p += 1;
    if (p >= bodyEnd || buffer.charCodeAt(p) !== 62) return { kind: "invalid" };
    const name = buffer.slice(idx + 10, p);
    const bodyStart = p + 1;
    if (knownTools.has(name)) {
      return {
        kind: "known",
        call: {
          id: makeId(),
          name,
          arguments: JSON.stringify(parseXmlFunctionArgs(buffer.slice(bodyStart, bodyEnd))),
        },
      };
    }
    return isWellFormedXmlFunctionBodyRange(buffer, lower, bodyStart, bodyEnd)
      ? { kind: "unknown" }
      : { kind: "invalid" };
  }

  if (tag === "<|tool_call>") {
    const closeLen = findGemmaToolCloseTagLen(lower, idx, closeEnd);
    if (closeLen === 0) return { kind: "invalid" };
    const closeStart = closeEnd - closeLen;
    let p = idx + 12;
    while (p < closeStart && isWhitespaceCode(buffer.charCodeAt(p))) p += 1;
    if (p + 5 > closeStart) return { kind: "invalid" };
    for (let k = 0; k < 5; k += 1) {
      if (lower.charCodeAt(p + k) !== CALL_PREFIX_CODES[k]) return { kind: "invalid" };
    }
    p += 5;
    const nameStart = p;
    if (p >= closeStart || !isIdentStartCode(buffer.charCodeAt(p))) return { kind: "invalid" };
    p += 1;
    while (p < closeStart && isIdentContinueCode(buffer.charCodeAt(p))) p += 1;
    const name = buffer.slice(nameStart, p);

    let argStart = p;
    while (argStart < closeStart && isWhitespaceCode(buffer.charCodeAt(argStart))) argStart += 1;
    let argEnd = closeStart;
    while (argEnd > argStart && isWhitespaceCode(buffer.charCodeAt(argEnd - 1))) argEnd -= 1;

    if (argStart === argEnd || (argEnd - argStart === 2 && buffer.charCodeAt(argStart) === 123 && buffer.charCodeAt(argStart + 1) === 125)) {
      if (!knownTools.has(name)) return { kind: "unknown" };
      return { kind: "known", call: { id: makeId(), name, arguments: "{}" } };
    }
    const firstArgCh = buffer.charCodeAt(argStart);
    if (firstArgCh !== 123 && firstArgCh !== 96) return { kind: "invalid" };
    if (firstArgCh === 123 && rejectLargeGemmaBraceEarly(buffer, argStart, argEnd, memo)) {
      return { kind: "invalid" };
    }
    const parsed = parseGemmaToolArguments(buffer.slice(argStart, argEnd));
    if (!parsed.ok) return { kind: "invalid" };
    if (!knownTools.has(name)) return { kind: "unknown" };
    return { kind: "known", call: { id: makeId(), name, arguments: parsed.json } };
  }

  // tag === "<|call:"
  if (closeEnd - idx < 10 || buffer.charCodeAt(closeEnd - 2) !== 124 || buffer.charCodeAt(closeEnd - 1) !== 62) {
    return { kind: "invalid" };
  }
  const closeStart = closeEnd - 2;
  let p = idx + 7;
  const nameStart = p;
  if (p >= closeStart || !isIdentStartCode(buffer.charCodeAt(p))) return { kind: "invalid" };
  p += 1;
  while (p < closeStart && isIdentContinueCode(buffer.charCodeAt(p))) p += 1;
  const name = buffer.slice(nameStart, p);

  let argStart = p;
  while (argStart < closeStart && isWhitespaceCode(buffer.charCodeAt(argStart))) argStart += 1;
  let argEnd = closeStart;
  while (argEnd > argStart && isWhitespaceCode(buffer.charCodeAt(argEnd - 1))) argEnd -= 1;

  if (argStart === argEnd || (argEnd - argStart === 2 && buffer.charCodeAt(argStart) === 123 && buffer.charCodeAt(argStart + 1) === 125)) {
    if (!knownTools.has(name)) return { kind: "unknown" };
    return { kind: "known", call: { id: makeId(), name, arguments: "{}" } };
  }
  const firstArgCh = buffer.charCodeAt(argStart);
  if (firstArgCh !== 123 && firstArgCh !== 96) return { kind: "invalid" };
  if (firstArgCh === 123 && rejectLargeGemmaBraceEarly(buffer, argStart, argEnd, memo)) {
    return { kind: "invalid" };
  }
  const parsed = parseGemmaToolArguments(buffer.slice(argStart, argEnd));
  if (!parsed.ok) return { kind: "invalid" };
  if (!knownTools.has(name)) return { kind: "unknown" };
  return { kind: "known", call: { id: makeId(), name, arguments: parsed.json } };
}

function tryParseWellFormedToolCallSpan(
  buffer: string,
  lower: string,
  start: number,
  end: number,
  knownTools: ReadonlySet<string>,
  lBraceHint: SearchHint,
  baseOffset: number,
  memo?: ScanMemo,
): boolean {
  let first = start + 11;
  const contentEnd = end - 12;
  while (first < contentEnd && isWhitespaceCode(buffer.charCodeAt(first))) {
    first += 1;
  }
  if (first >= contentEnd) return false;
  const firstCh = buffer.charCodeAt(first);
  if (firstCh !== 123 && firstCh !== 96 && firstCh !== 60) {
    return false;
  }
  let last = contentEnd - 1;
  while (last > first && isWhitespaceCode(buffer.charCodeAt(last))) {
    last -= 1;
  }
  const lastCh = buffer.charCodeAt(last);
  if (lastCh !== 125 && lastCh !== 96 && lastCh !== 62) {
    return false;
  }

  let braceStart = -1;
  if (firstCh === 60) {
    if (
      last + 1 - first >= 23 &&
      lower.startsWith("<function=", first) &&
      lower.startsWith("</function>", last - 10)
    ) {
      let p = first + 10;
      if (p <= last - 11 && isIdentStartCode(buffer.charCodeAt(p))) {
        p += 1;
        while (p <= last - 11 && isIdentContinueCode(buffer.charCodeAt(p))) p += 1;
        if (p <= last - 11 && buffer.charCodeAt(p) === 62) {
          const name = buffer.slice(first + 10, p);
          if (knownTools.has(name)) return true;
          return isWellFormedXmlFunctionBodyRange(buffer, lower, p + 1, last - 10);
        }
      }
    }
    const bIdx = findHinted(buffer, "{", lBraceHint, baseOffset, first, last + 1);
    if (bIdx < 0) return false;
    if (findEarliestInlineOpenInRange(lower, first, bIdx) !== null) return false;
    braceStart = bIdx;
  } else if (firstCh === 96) {
    if (first + 3 <= last + 1 && buffer.startsWith("```", first)) {
      let p = first + 3;
      if (p + 4 <= last + 1 && lower.startsWith("json", p)) p += 4;
      while (p <= last && isWhitespaceCode(buffer.charCodeAt(p))) p += 1;
      if (p > last) return false;
      braceStart =
        buffer.charCodeAt(p) === 123 ? p : findHinted(buffer, "{", lBraceHint, baseOffset, p, last + 1);
      if (braceStart < 0) return false;
    } else {
      braceStart = findHinted(buffer, "{", lBraceHint, baseOffset, first, last + 1);
      if (braceStart < 0) return false;
      if (findEarliestInlineOpenInRange(lower, first, braceStart) !== null) return false;
    }
  } else {
    braceStart = first;
  }

  const limit = last + 1;
  if (braceStart + 1 >= limit) return false;
  if (buffer.lastIndexOf("}", last) < braceStart) return false;

  let k = braceStart + 1;
  while (k < limit && isWhitespaceCode(buffer.charCodeAt(k))) k += 1;
  if (k >= limit) return false;
  const kCh = buffer.charCodeAt(k);
  if (kCh !== 34 && kCh !== 125 && !isIdentStartCode(kCh)) return false;

  let braceEnd = -1;
  let useMemo = false;
  if (memo && limit - braceStart > 256) {
    if (memo.braceMemo) {
      useMemo = true;
    } else if (memo.sawLargeBrace) {
      memo.braceMemo = new BraceMemo(buffer, buffer.length, false);
      useMemo = true;
    } else {
      memo.sawLargeBrace = true;
    }
  }
  if (useMemo && memo?.braceMemo) {
    braceEnd = memo.braceMemo.findDrop(braceStart + 1);
    if (braceEnd < 0 || braceEnd >= limit) return false;
    const firstLt = memo.braceMemo.getFirstLtS0(braceStart + 1);
    if (firstLt >= 0 && firstLt <= braceEnd) return false;
    if (!hasTopLevelNameKey(buffer, braceStart, braceEnd, memo.braceMemo)) return false;
  } else {
    const scan = scanBalancedBraceDirect(buffer, braceStart, limit, false);
    braceEnd = scan.braceEnd;
    if (braceEnd < 0 || scan.sawLtS0) return false;
    if (!hasTopLevelNameKey(buffer, braceStart, braceEnd, undefined)) return false;
  }

  const repaired = repairToolCallArguments(buffer.slice(braceStart, braceEnd + 1));
  if (!repaired.parsed) return false;
  const name = typeof repaired.parsed["name"] === "string" ? repaired.parsed["name"].trim() : "";
  return name !== "";
}

interface ScanFrame {
  tag: InlineOpeningTag;
  start: number;
  scanPos: number;
  searchCloseFrom: number;
  inJsonStr: boolean;
  inGemmaStr: boolean;
  escaped: boolean;
  paramScanPos: number;
  paramValid: boolean;
  waitingForLookahead: boolean;
  checkedClosePos: number;
  hadStringBeforeChild: boolean;
  hadSkippedOpenBeforeChild: boolean;
  markedDeadEnd: number;
  skippedCallStarts: number[] | null;
  skippedCallHead: number;
  firstHazardPos: number;
  hazardPositions: number[] | null;
  hazardHead: number;
}

interface SavedTail {
  frames: ScanFrame[];
  head: number;
}

function createScanFrame(
  buffer: string,
  tag: InlineOpeningTag,
  start: number,
  rangeEnd: number,
): ScanFrame {
  let scanPos = start + tag.length;
  if (tag === "<function=") {
    const gt = buffer.indexOf(">", start + 10);
    if (gt >= 0 && gt < rangeEnd) {
      scanPos = gt + 1;
    }
  }
  return {
    tag,
    start,
    scanPos,
    searchCloseFrom: scanPos,
    inJsonStr: false,
    inGemmaStr: false,
    escaped: false,
    paramScanPos: scanPos,
    paramValid: true,
    waitingForLookahead: false,
    checkedClosePos: -1,
    hadStringBeforeChild: false,
    hadSkippedOpenBeforeChild: false,
    markedDeadEnd: -1,
    skippedCallStarts: null,
    skippedCallHead: 0,
    firstHazardPos: -1,
    hazardPositions: null,
    hazardHead: 0,
  };
}

function recordCallHazard(frame: ScanFrame, pos: number): void {
  if (frame.firstHazardPos < 0) {
    frame.firstHazardPos = pos;
  }
  if (!frame.hazardPositions) {
    frame.hazardPositions = [pos];
    return;
  }
  const prev = frame.hazardPositions[frame.hazardPositions.length - 1]!;
  if (pos > prev) {
    frame.hazardPositions.push(pos);
  }
}

function advanceHazardPast(frame: ScanFrame, pos: number): void {
  if (frame.hazardPositions) {
    while (frame.hazardHead < frame.hazardPositions.length && frame.hazardPositions[frame.hazardHead]! < pos) {
      frame.hazardHead += 1;
    }
    frame.firstHazardPos =
      frame.hazardHead < frame.hazardPositions.length ? frame.hazardPositions[frame.hazardHead]! : -1;
  } else {
    frame.firstHazardPos = -1;
  }
}

function isWellFormedXmlFunctionBodyIncremental(
  frame: ScanFrame,
  buffer: string,
  lower: string,
  fnClose: number,
  paramCloseHint: SearchHint,
  baseOffset: number,
): boolean {
  if (!frame.paramValid) return false;
  let p = frame.paramScanPos;
  while (p < fnClose) {
    while (p < fnClose && isWhitespaceCode(buffer.charCodeAt(p))) {
      p += 1;
    }
    if (p >= fnClose) {
      frame.paramScanPos = p;
      return true;
    }
    if (p + 11 > fnClose || !lower.startsWith("<parameter=", p)) {
      frame.paramValid = false;
      return false;
    }
    let q = p + 11;
    if (q >= fnClose || !isIdentStartCode(buffer.charCodeAt(q))) {
      frame.paramValid = false;
      return false;
    }
    q += 1;
    while (q < fnClose && isIdentContinueCode(buffer.charCodeAt(q))) {
      q += 1;
    }
    if (q >= fnClose || buffer.charCodeAt(q) !== 62) {
      frame.paramValid = false;
      return false;
    }
    const pClose = findHinted(lower, "</parameter>", paramCloseHint, baseOffset, q + 1, fnClose);
    if (pClose < 0 || pClose >= fnClose) {
      frame.paramScanPos = p;
      return false;
    }
    p = pClose + 12;
  }
  frame.paramScanPos = p;
  return true;
}

const GEMMA_LT_TAILS = [
  '<|"|>',
  "<tool_call>",
  "<function=",
  "<|tool_call>",
  "<|call:",
  "<tool_call|>",
  "<|tool_call|>",
  "<|end|>",
] as const;

function isPartialGemmaLtTail(lowerTail: string, isGemmaToolCall: boolean, inStr: boolean): boolean {
  if (inStr) {
    return '<|"|>'.startsWith(lowerTail);
  }
  for (let k = 0; k < GEMMA_LT_TAILS.length; k += 1) {
    if (!isGemmaToolCall && k >= 5) break;
    if (GEMMA_LT_TAILS[k]!.startsWith(lowerTail)) return true;
  }
  return false;
}

const CLOSE_ADOPT_SAVED_TAIL = -2;

function advanceScanFrames(
  buffer: string,
  lower: string,
  frames: ScanFrame[],
  frameHead: number,
  baseOffset: number,
  rangeEnd: number,
  isFinal: boolean,
  knownTools: ReadonlySet<string>,
  hints: ScanHints,
  memo?: ScanMemo,
  savedTails?: Map<number, SavedTail>,
): number {
  const absRangeEnd = baseOffset + rangeEnd;

  const failAndMark = (lookahead: boolean): number => {
    if (frames.length > frameHead) {
      const top = frames[frames.length - 1]!;
      top.waitingForLookahead = lookahead;
      if (
        lookahead &&
        !top.inJsonStr &&
        !top.inGemmaStr &&
        (top.tag === "<|tool_call>" || top.tag === "<|call:")
      ) {
        top.searchCloseFrom = Math.max(top.searchCloseFrom, top.scanPos);
      }
    }
    if (memo && !lookahead) {
      const deepStack = frames.length - frameHead > 16;
      const markFrameDead = (fr: ScanFrame): void => {
        fr.markedDeadEnd = absRangeEnd;
        const key = inlineDeadKey(baseOffset + fr.start, fr.tag);
        const prev = memo.deadStarts.get(key);
        if (prev === undefined || prev < absRangeEnd) {
          memo.deadStarts.set(key, absRangeEnd);
        }
        if (fr.skippedCallStarts) {
          for (let s = fr.skippedCallHead; s < fr.skippedCallStarts.length; s += 1) {
            const sKey = inlineDeadKey(baseOffset + fr.skippedCallStarts[s]!, "<|call:");
            const sPrev = memo.deadStarts.get(sKey);
            if (sPrev === undefined || sPrev < absRangeEnd) {
              memo.deadStarts.set(sKey, absRangeEnd);
            }
          }
        }
      };
      for (let f = frames.length - 1; f >= frameHead; f -= 1) {
        const fr = frames[f]!;
        if (fr.markedDeadEnd >= absRangeEnd) break;
        if (
          deepStack &&
          f < frames.length - 1 &&
          f > frameHead &&
          fr.markedDeadEnd >= 0 &&
          absRangeEnd - fr.markedDeadEnd < 4096
        ) {
          const rootFr = frames[frameHead]!;
          if (rootFr.markedDeadEnd < absRangeEnd) {
            markFrameDead(rootFr);
          }
          break;
        }
        markFrameDead(fr);
      }
    }
    return -1;
  };

  const popFrameWithClose = (closeEnd: number): number => {
    const popped = frames.pop()!;
    if (memo) {
      memo.closedSpans.set(inlineDeadKey(baseOffset + popped.start, popped.tag), baseOffset + closeEnd);
    }
    if (frames.length === frameHead) return closeEnd;
    const parent = frames[frames.length - 1]!;
    parent.scanPos = closeEnd;
    parent.searchCloseFrom = Math.max(parent.searchCloseFrom, closeEnd);
    parent.hadSkippedOpenBeforeChild = true;
    return -3; // signal caller to continue outer while loop
  };

  // Returns: 0 = pushed child (continue outer while), 1 = skipped via closedSpans (continue parent), -1 = dead/fail, -2 = adopt saved tail
  const pushChildFrame = (parent: ScanFrame, childTag: InlineOpeningTag, idx: number): number => {
    if (parent.tag === "<|call:") {
      recordCallHazard(parent, idx);
    }
    if (memo) {
      const key = inlineDeadKey(baseOffset + idx, childTag);
      const deadEnd = memo.deadStarts.get(key);
      if (deadEnd !== undefined && deadEnd >= absRangeEnd) {
        return failAndMark(false);
      }
      const closedAbs = memo.closedSpans.get(key);
      if (closedAbs !== undefined && closedAbs <= absRangeEnd) {
        const closedRel = closedAbs - baseOffset;
        parent.scanPos = closedRel;
        parent.searchCloseFrom = Math.max(parent.searchCloseFrom, closedRel);
        parent.hadSkippedOpenBeforeChild = true;
        return 1;
      }
    }
    if (parent.tag === "<tool_call>" && !parent.hadSkippedOpenBeforeChild) {
      if (findHinted(lower, "<tool_call>", hints.openToolCall, baseOffset, parent.start + 11, idx) >= 0) {
        parent.hadSkippedOpenBeforeChild = true;
      }
    } else if (parent.tag === "<function=" && !parent.hadSkippedOpenBeforeChild) {
      if (findHinted(lower, "<function=", hints.openXmlFn, baseOffset, parent.start + 10, idx) >= 0) {
        parent.hadSkippedOpenBeforeChild = true;
      }
    }
    const saved = savedTails?.get(idx);
    if (saved && saved.frames[saved.head]!.tag === childTag) {
      parent.scanPos = idx;
      return CLOSE_ADOPT_SAVED_TAIL;
    }
    parent.scanPos = idx;
    frames.push(createScanFrame(buffer, childTag, idx, rangeEnd));
    return 0;
  };

  while (frames.length > frameHead) {
    const frame = frames[frames.length - 1]!;
    frame.waitingForLookahead = false;
    if (frame.tag === "<tool_call>") {
      const tcClose = findHinted(lower, "</tool_call>", hints.closeToolCall, baseOffset, frame.searchCloseFrom, rangeEnd);
      if (tcClose < 0 || tcClose >= rangeEnd) {
        if (!isFinal) {
          frame.searchCloseFrom = Math.max(frame.searchCloseFrom, rangeEnd - 11);
        }
        return failAndMark(false);
      }
      if (frame.checkedClosePos !== tcClose) {
        frame.checkedClosePos = tcClose;
        if (
          tryParseWellFormedToolCallSpan(
            buffer,
            lower,
            frame.start,
            tcClose + 12,
            knownTools,
            hints.lBrace,
            baseOffset,
            memo,
          )
        ) {
          const popped = popFrameWithClose(tcClose + 12);
          if (popped >= 0) return popped;
          continue;
        }
      }

      let pushedOrAdopted = 0;
      while (frame.scanPos < tcClose) {
        const idx0 = findHinted(lower, "<|tool_call>", hints.openGemmaTc, baseOffset, frame.scanPos, tcClose);
        const idx1 = findHinted(lower, "<|call:", hints.openGemmaCall, baseOffset, frame.scanPos, tcClose);
        const idx2 = findHinted(lower, "<function=", hints.openXmlFn, baseOffset, frame.scanPos, tcClose);
        let idx = -1;
        let childTag: InlineOpeningTag | null = null;
        if (idx0 >= 0) {
          idx = idx0;
          childTag = "<|tool_call>";
        }
        if (idx1 >= 0 && (idx < 0 || idx1 < idx)) {
          idx = idx1;
          childTag = "<|call:";
        }
        if (idx2 >= 0 && (idx < 0 || idx2 < idx)) {
          idx = idx2;
          childTag = "<function=";
        }
        if (!childTag) {
          frame.scanPos = tcClose;
          break;
        }
        const cls = classifyInlineOpeningPrefixInRange(buffer, lower, idx, rangeEnd, childTag);
        if (cls === "match") {
          const res = pushChildFrame(frame, childTag, idx);
          if (res === -1) return -1;
          if (res === CLOSE_ADOPT_SAVED_TAIL) return CLOSE_ADOPT_SAVED_TAIL;
          if (res === 1) {
            if (frame.searchCloseFrom > tcClose) {
              pushedOrAdopted = 1;
              break;
            }
            continue;
          }
          pushedOrAdopted = 1;
          break;
        }
        frame.scanPos = idx + childTag.length;
      }
      if (pushedOrAdopted === 1) continue;

      const popped = popFrameWithClose(tcClose + 12);
      if (popped >= 0) return popped;
      continue;
    }

    if (frame.tag === "<function=") {
      const fnClose = findHinted(lower, "</function>", hints.closeXmlFn, baseOffset, frame.searchCloseFrom, rangeEnd);
      if (fnClose < 0 || fnClose >= rangeEnd) {
        if (!isFinal) {
          frame.searchCloseFrom = Math.max(frame.searchCloseFrom, rangeEnd - 10);
        }
        return failAndMark(false);
      }
      if (isWellFormedXmlFunctionBodyIncremental(frame, buffer, lower, fnClose, hints.closeXmlParam, baseOffset)) {
        const popped = popFrameWithClose(fnClose + 11);
        if (popped >= 0) return popped;
        continue;
      }

      let pushedOrAdopted = 0;
      while (frame.scanPos < fnClose) {
        const idx0 = findHinted(lower, "<|tool_call>", hints.openGemmaTc, baseOffset, frame.scanPos, fnClose);
        const idx1 = findHinted(lower, "<|call:", hints.openGemmaCall, baseOffset, frame.scanPos, fnClose);
        const idx2 = findHinted(lower, "<tool_call>", hints.openToolCall, baseOffset, frame.scanPos, fnClose);
        let idx = -1;
        let childTag: InlineOpeningTag | null = null;
        if (idx0 >= 0) {
          idx = idx0;
          childTag = "<|tool_call>";
        }
        if (idx1 >= 0 && (idx < 0 || idx1 < idx)) {
          idx = idx1;
          childTag = "<|call:";
        }
        if (idx2 >= 0 && (idx < 0 || idx2 < idx)) {
          idx = idx2;
          childTag = "<tool_call>";
        }
        if (!childTag) {
          frame.scanPos = fnClose;
          break;
        }
        const cls = classifyInlineOpeningPrefixInRange(buffer, lower, idx, rangeEnd, childTag);
        if (cls === "match") {
          const res = pushChildFrame(frame, childTag, idx);
          if (res === -1) return -1;
          if (res === CLOSE_ADOPT_SAVED_TAIL) return CLOSE_ADOPT_SAVED_TAIL;
          if (res === 1) {
            if (frame.searchCloseFrom > fnClose) {
              pushedOrAdopted = 1;
              break;
            }
            continue;
          }
          pushedOrAdopted = 1;
          break;
        }
        frame.scanPos = idx + childTag.length;
      }
      if (pushedOrAdopted === 1) continue;

      const popped = popFrameWithClose(fnClose + 11);
      if (popped >= 0) return popped;
      continue;
    }

    // frame.tag === "<|tool_call>" or "<|call:"
    const isGemmaTc = frame.tag === "<|tool_call>";
    const findNextCloseCandidate = (from: number): number => {
      const validPipe = findHinted(buffer, "|>", hints.closePipeGt, baseOffset, from, rangeEnd);
      if (!isGemmaTc) return validPipe;
      const validTc = findHinted(lower, "<|tool_call>", hints.openGemmaTc, baseOffset, from, rangeEnd);
      if (validPipe < 0) return validTc;
      if (validTc < 0) return validPipe;
      return validPipe < validTc ? validPipe : validTc;
    };

    let nextCloseCandidate = -1;
    if (!frame.inJsonStr && !frame.inGemmaStr) {
      nextCloseCandidate = findNextCloseCandidate(frame.searchCloseFrom);
      if (nextCloseCandidate < 0) {
        if (!isFinal) {
          frame.searchCloseFrom = Math.max(frame.searchCloseFrom, rangeEnd - (isGemmaTc ? 11 : 1));
        }
        return failAndMark(false);
      }
    }

    let i = frame.scanPos;
    let pushedOrClosed = false;
    let nextQuote = -1;
    let nextSlash = -1;
    let nextLt = -1;
    let jsonStrAbsStart = -1;
    while (i < rangeEnd) {
      if (frame.inGemmaStr) {
        const gemmaClose = buffer.indexOf('<|"|>', i);
        if (gemmaClose < 0 || gemmaClose + 5 > rangeEnd) {
          if (!isFinal) {
            const tailStart = Math.max(i, rangeEnd - 4);
            const lastLt = buffer.lastIndexOf("<", rangeEnd - 1);
            if (lastLt >= tailStart && isPartialGemmaLtTail(lower.slice(lastLt, rangeEnd), isGemmaTc, true)) {
              frame.scanPos = lastLt;
              return failAndMark(true);
            }
          }
          i = rangeEnd;
          break;
        }
        frame.inGemmaStr = false;
        i = gemmaClose + 5;
        if (nextCloseCandidate < 0 || i > nextCloseCandidate) {
          frame.searchCloseFrom = Math.max(frame.searchCloseFrom, i);
          nextCloseCandidate = findNextCloseCandidate(frame.searchCloseFrom);
          if (nextCloseCandidate < 0) {
            frame.scanPos = i;
            if (!isFinal) {
              frame.searchCloseFrom = Math.max(frame.searchCloseFrom, rangeEnd - (isGemmaTc ? 11 : 1));
            }
            return failAndMark(false);
          }
        }
        continue;
      }

      if (frame.inJsonStr) {
        if (frame.escaped) {
          frame.escaped = false;
          i += 1;
          continue;
        }
        if (memo) {
          const span = lookupJsonStrSpan(memo.jsonStrSpans, baseOffset + i);
          if (span) {
            if (span.absEnd <= absRangeEnd) {
              if (span.closed) {
                frame.inJsonStr = false;
                jsonStrAbsStart = -1;
                i = span.absEnd - baseOffset;
                if (nextCloseCandidate < 0 || i > nextCloseCandidate) {
                  frame.searchCloseFrom = Math.max(frame.searchCloseFrom, i);
                  nextCloseCandidate = findNextCloseCandidate(frame.searchCloseFrom);
                  if (nextCloseCandidate < 0) {
                    frame.scanPos = i;
                    if (!isFinal) {
                      frame.searchCloseFrom = Math.max(frame.searchCloseFrom, rangeEnd - (isGemmaTc ? 11 : 1));
                    }
                    return failAndMark(false);
                  }
                }
                continue;
              }
              if (jsonStrAbsStart < 0) jsonStrAbsStart = span.absStart;
              i = span.absEnd - baseOffset;
              if (i >= rangeEnd) {
                jsonStrAbsStart = -1;
                break;
              }
              continue;
            }
            const jumpTo = Math.max(i, isFinal ? rangeEnd : rangeEnd - 4);
            if (jumpTo > i) {
              i = jumpTo;
              continue;
            }
          }
        }
        if (jsonStrAbsStart < 0) jsonStrAbsStart = baseOffset + i;
        if (nextQuote < i) {
          const q = buffer.indexOf('"', i);
          nextQuote = q < 0 || q >= rangeEnd ? rangeEnd : q;
        }
        if (nextSlash < i) {
          const s = buffer.indexOf("\\", i);
          nextSlash = s < 0 || s >= rangeEnd ? rangeEnd : s;
        }
        if (nextSlash < nextQuote) {
          if (nextSlash + 1 >= rangeEnd) {
            if (memo && jsonStrAbsStart >= 0 && baseOffset + nextSlash > jsonStrAbsStart) {
              recordJsonStrSpan(memo.jsonStrSpans, jsonStrAbsStart, baseOffset + nextSlash, false);
            }
            jsonStrAbsStart = -1;
            frame.escaped = true;
            i = rangeEnd;
            break;
          }
          i = nextSlash + 2;
          continue;
        }
        if (nextQuote < rangeEnd) {
          if (
            nextQuote >= i + 2 &&
            buffer.charCodeAt(nextQuote - 2) === 60 &&
            buffer.charCodeAt(nextQuote - 1) === 124
          ) {
            if (nextQuote + 3 <= rangeEnd && buffer.startsWith('<|"|>', nextQuote - 2)) {
              i = nextQuote + 3;
              continue;
            }
            if (
              !isFinal &&
              nextQuote + 3 > rangeEnd &&
              isPartialGemmaLtTail(lower.slice(nextQuote - 2, rangeEnd), isGemmaTc, true)
            ) {
              if (memo && jsonStrAbsStart >= 0 && baseOffset + (nextQuote - 2) > jsonStrAbsStart) {
                recordJsonStrSpan(memo.jsonStrSpans, jsonStrAbsStart, baseOffset + (nextQuote - 2), false);
              }
              jsonStrAbsStart = -1;
              frame.scanPos = nextQuote - 2;
              return failAndMark(true);
            }
          }
          frame.inJsonStr = false;
          i = nextQuote + 1;
          if (memo && jsonStrAbsStart >= 0) {
            recordJsonStrSpan(memo.jsonStrSpans, jsonStrAbsStart, baseOffset + i, true);
          }
          jsonStrAbsStart = -1;
          if (nextCloseCandidate < 0 || i > nextCloseCandidate) {
            frame.searchCloseFrom = Math.max(frame.searchCloseFrom, i);
            nextCloseCandidate = findNextCloseCandidate(frame.searchCloseFrom);
            if (nextCloseCandidate < 0) {
              frame.scanPos = i;
              if (!isFinal) {
                frame.searchCloseFrom = Math.max(frame.searchCloseFrom, rangeEnd - (isGemmaTc ? 11 : 1));
              }
              return failAndMark(false);
            }
          }
          continue;
        }
        if (!isFinal) {
          const tailStart = Math.max(i, rangeEnd - 4);
          const lastLt = buffer.lastIndexOf("<", rangeEnd - 1);
          if (lastLt >= tailStart && isPartialGemmaLtTail(lower.slice(lastLt, rangeEnd), isGemmaTc, true)) {
            if (memo && jsonStrAbsStart >= 0 && baseOffset + lastLt > jsonStrAbsStart) {
              recordJsonStrSpan(memo.jsonStrSpans, jsonStrAbsStart, baseOffset + lastLt, false);
            }
            jsonStrAbsStart = -1;
            frame.scanPos = lastLt;
            return failAndMark(true);
          }
        }
        if (memo && jsonStrAbsStart >= 0 && baseOffset + rangeEnd > jsonStrAbsStart) {
          recordJsonStrSpan(memo.jsonStrSpans, jsonStrAbsStart, baseOffset + rangeEnd, false);
        }
        jsonStrAbsStart = -1;
        i = rangeEnd;
        break;
      }

      if (!isGemmaTc && nextCloseCandidate < i) {
        frame.searchCloseFrom = Math.max(frame.searchCloseFrom, i);
        nextCloseCandidate = findNextCloseCandidate(frame.searchCloseFrom);
        if (nextCloseCandidate < 0) {
          frame.scanPos = i;
          if (!isFinal) {
            frame.searchCloseFrom = Math.max(frame.searchCloseFrom, rangeEnd - 1);
          }
          return failAndMark(false);
        }
      }
      if (nextQuote < i) {
        const q = buffer.indexOf('"', i);
        nextQuote = q < 0 || q >= rangeEnd ? rangeEnd : q;
      }
      if (nextLt < i) {
        const l = buffer.indexOf("<", i);
        nextLt = l < 0 || l >= rangeEnd ? rangeEnd : l;
      }
      let nextStop = nextQuote < nextLt ? nextQuote : nextLt;
      if (!isGemmaTc && nextCloseCandidate >= 0 && nextCloseCandidate < nextStop) {
        nextStop = nextCloseCandidate;
      }
      if (nextStop >= rangeEnd) {
        if (!isGemmaTc && !isFinal && rangeEnd > i && buffer.charCodeAt(rangeEnd - 1) === 124) {
          frame.scanPos = rangeEnd - 1;
          return failAndMark(true);
        }
        i = rangeEnd;
        break;
      }
      i = nextStop;
      const ch = buffer.charCodeAt(i);
      if (ch === 34) {
        frame.inJsonStr = true;
        frame.hadStringBeforeChild = true;
        if (!isGemmaTc) recordCallHazard(frame, i);
        i += 1;
        continue;
      }
      if (!isGemmaTc && ch === 124) {
        if (i + 1 >= rangeEnd) {
          if (!isFinal) {
            frame.scanPos = i;
            return failAndMark(true);
          }
          i += 1;
          continue;
        }
        if (buffer.charCodeAt(i + 1) === 62) {
          const popped = popFrameWithClose(i + 2);
          if (popped >= 0) return popped;
          pushedOrClosed = true;
          break;
        }
        i += 1;
        continue;
      }

      if (ch === 60) {
        if (!isFinal && i + 13 > rangeEnd && isPartialGemmaLtTail(lower.slice(i, rangeEnd), isGemmaTc, false)) {
          frame.scanPos = i;
          return failAndMark(true);
        }
        if (i + 5 <= rangeEnd && buffer.startsWith('<|"|>', i)) {
          frame.inGemmaStr = true;
          frame.hadStringBeforeChild = true;
          if (!isGemmaTc) recordCallHazard(frame, i);
          i += 5;
          continue;
        }
        if (i + 11 <= rangeEnd && lower.startsWith("<tool_call>", i)) {
          const res = pushChildFrame(frame, "<tool_call>", i);
          if (res === -1) return -1;
          if (res === CLOSE_ADOPT_SAVED_TAIL) return CLOSE_ADOPT_SAVED_TAIL;
          if (res === 1) {
            i = frame.scanPos;
            if (i > nextCloseCandidate) {
              nextCloseCandidate = findNextCloseCandidate(i);
              if (nextCloseCandidate < 0) {
                if (!isFinal) frame.searchCloseFrom = Math.max(frame.searchCloseFrom, rangeEnd - (isGemmaTc ? 11 : 1));
                return failAndMark(false);
              }
            }
            continue;
          }
          pushedOrClosed = true;
          break;
        }
        if (i + 10 <= rangeEnd && lower.startsWith("<function=", i)) {
          const cls = classifyInlineOpeningPrefixInRange(buffer, lower, i, rangeEnd, "<function=");
          if (cls === "partial") {
            if (!isFinal) {
              frame.scanPos = i;
              return failAndMark(true);
            }
            i += 10;
            continue;
          }
          if (cls === "match") {
            const res = pushChildFrame(frame, "<function=", i);
            if (res === -1) return -1;
            if (res === CLOSE_ADOPT_SAVED_TAIL) return CLOSE_ADOPT_SAVED_TAIL;
            if (res === 1) {
              i = frame.scanPos;
              if (i > nextCloseCandidate) {
                nextCloseCandidate = findNextCloseCandidate(i);
                if (nextCloseCandidate < 0) {
                  if (!isFinal) frame.searchCloseFrom = Math.max(frame.searchCloseFrom, rangeEnd - (isGemmaTc ? 11 : 1));
                  return failAndMark(false);
                }
              }
              continue;
            }
            pushedOrClosed = true;
            break;
          }
          i += 10;
          continue;
        }
        if (i + 7 <= rangeEnd && lower.startsWith("<|call:", i)) {
          const cls = classifyInlineOpeningPrefixInRange(buffer, lower, i, rangeEnd, "<|call:");
          if (isGemmaTc) {
            if (cls === "partial") {
              if (!isFinal) {
                frame.scanPos = i;
                return failAndMark(true);
              }
              i += 7;
              continue;
            }
            if (cls === "match") {
              const res = pushChildFrame(frame, "<|call:", i);
              if (res === -1) return -1;
              if (res === CLOSE_ADOPT_SAVED_TAIL) return CLOSE_ADOPT_SAVED_TAIL;
              if (res === 1) {
                i = frame.scanPos;
                if (i > nextCloseCandidate) {
                  nextCloseCandidate = findNextCloseCandidate(i);
                  if (nextCloseCandidate < 0) {
                    if (!isFinal) frame.searchCloseFrom = Math.max(frame.searchCloseFrom, rangeEnd - (isGemmaTc ? 11 : 1));
                    return failAndMark(false);
                  }
                }
                continue;
              }
              pushedOrClosed = true;
              break;
            }
          } else if (cls === "match") {
            frame.hadSkippedOpenBeforeChild = true;
            if (memo) {
              const key = inlineDeadKey(baseOffset + i, "<|call:");
              const deadEnd = memo.deadStarts.get(key);
              if (deadEnd !== undefined && deadEnd >= absRangeEnd) {
                return failAndMark(false);
              }
              const closedAbs = memo.closedSpans.get(key);
              if (closedAbs !== undefined && closedAbs <= absRangeEnd) {
                const popped = popFrameWithClose(closedAbs - baseOffset);
                if (popped >= 0) return popped;
                pushedOrClosed = true;
                break;
              }
            }
            const saved = savedTails?.get(i);
            if (saved && saved.frames[saved.head]!.tag === "<|call:") {
              savedTails!.delete(i);
              const adoptRoot = saved.frames[saved.head]!;
              if (!frame.skippedCallStarts) frame.skippedCallStarts = [];
              frame.skippedCallStarts.push(i);
              if (adoptRoot.skippedCallStarts) {
                for (let s = adoptRoot.skippedCallHead; s < adoptRoot.skippedCallStarts.length; s += 1) {
                  frame.skippedCallStarts.push(adoptRoot.skippedCallStarts[s]!);
                }
              }
              frame.scanPos = adoptRoot.scanPos;
              frame.searchCloseFrom = Math.max(frame.searchCloseFrom, adoptRoot.searchCloseFrom);
              frame.inJsonStr = adoptRoot.inJsonStr;
              frame.inGemmaStr = adoptRoot.inGemmaStr;
              frame.escaped = adoptRoot.escaped;
              frame.waitingForLookahead = adoptRoot.waitingForLookahead;
              if (adoptRoot.hadStringBeforeChild) frame.hadStringBeforeChild = true;
              if (adoptRoot.hazardPositions) {
                for (let h = adoptRoot.hazardHead; h < adoptRoot.hazardPositions.length; h += 1) {
                  recordCallHazard(frame, adoptRoot.hazardPositions[h]!);
                }
              } else if (frame.firstHazardPos < 0 && adoptRoot.firstHazardPos >= 0) {
                recordCallHazard(frame, adoptRoot.firstHazardPos);
              }
              if (saved.head + 1 < saved.frames.length) {
                for (let k = saved.head + 1; k < saved.frames.length; k += 1) {
                  frames.push(saved.frames[k]!);
                }
                pushedOrClosed = true;
                break;
              }
              if (frame.scanPos >= rangeEnd) {
                i = frame.scanPos;
                break;
              }
              i = frame.scanPos;
              if (!frame.inJsonStr && !frame.inGemmaStr) {
                frame.searchCloseFrom = Math.max(frame.searchCloseFrom, i);
                nextCloseCandidate = findNextCloseCandidate(frame.searchCloseFrom);
                if (nextCloseCandidate < 0) {
                  if (!isFinal) {
                    frame.searchCloseFrom = Math.max(frame.searchCloseFrom, rangeEnd - 1);
                  }
                  return failAndMark(false);
                }
              }
              continue;
            }
            if (!frame.skippedCallStarts) frame.skippedCallStarts = [];
            frame.skippedCallStarts.push(i);
          }
          i += 7;
          continue;
        }
        if (i + 12 <= rangeEnd && lower.startsWith("<|tool_call>", i)) {
          const cls = classifyInlineOpeningPrefixInRange(buffer, lower, i, rangeEnd, "<|tool_call>");
          if (cls === "partial") {
            if (!isFinal) {
              frame.scanPos = i;
              return failAndMark(true);
            }
            if (isGemmaTc) {
              const popped = popFrameWithClose(i + 12);
              if (popped >= 0) return popped;
              pushedOrClosed = true;
              break;
            }
            i += 12;
            continue;
          }
          if (cls === "match") {
            const res = pushChildFrame(frame, "<|tool_call>", i);
            if (res === -1) return -1;
            if (res === CLOSE_ADOPT_SAVED_TAIL) return CLOSE_ADOPT_SAVED_TAIL;
            if (res === 1) {
              i = frame.scanPos;
              if (i > nextCloseCandidate) {
                nextCloseCandidate = findNextCloseCandidate(i);
                if (nextCloseCandidate < 0) {
                  if (!isFinal) frame.searchCloseFrom = Math.max(frame.searchCloseFrom, rangeEnd - (isGemmaTc ? 11 : 1));
                  return failAndMark(false);
                }
              }
              continue;
            }
            pushedOrClosed = true;
            break;
          }
          if (isGemmaTc) {
            const popped = popFrameWithClose(i + 12);
            if (popped >= 0) return popped;
            pushedOrClosed = true;
            break;
          }
          i += 12;
          continue;
        }
        if (isGemmaTc) {
          let closeTagLen = 0;
          if (i + 12 <= rangeEnd && lower.startsWith("<tool_call|>", i)) {
            closeTagLen = 12;
          } else if (i + 13 <= rangeEnd && lower.startsWith("<|tool_call|>", i)) {
            closeTagLen = 13;
          } else if (i + 7 <= rangeEnd && lower.startsWith("<|end|>", i)) {
            closeTagLen = 7;
          }
          if (closeTagLen > 0) {
            const popped = popFrameWithClose(i + closeTagLen);
            if (popped >= 0) return popped;
            pushedOrClosed = true;
            break;
          }
        }
        i += 1;
        continue;
      }

      i += 1;
    }

    if (memo && frame.inJsonStr && !frame.escaped && jsonStrAbsStart >= 0 && baseOffset + i > jsonStrAbsStart) {
      recordJsonStrSpan(memo.jsonStrSpans, jsonStrAbsStart, baseOffset + i, false);
    }
    if (!pushedOrClosed) {
      frame.scanPos = i;
      frame.searchCloseFrom = Math.max(frame.searchCloseFrom, i);
      return failAndMark(false);
    }
  }
  return failAndMark(false);
}

interface ScanWorkItem {
  pos: number;
  rangeEnd: number;
  excludedMask: number;
  lastGt: number;
}

function scanInlineTextRange(
  buffer: string,
  lower: string,
  rangeStart: number,
  rangeEnd: number,
  knownTools: ReadonlySet<string>,
  makeId: () => string,
  calls: ToolCall[],
  excludedMask: number,
  sharedMemo?: ScanMemo,
  baseOffset = 0,
  sharedHints?: ScanHints,
): string {
  let out = "";
  const hints = sharedHints ?? createScanHints();
  const memo = sharedMemo ?? (rangeEnd - rangeStart > 0 ? createScanMemo() : undefined);
  const workStack: ScanWorkItem[] = [
    {
      pos: rangeStart,
      rangeEnd,
      excludedMask,
      lastGt: rangeEnd - rangeStart > 64 ? buffer.lastIndexOf(">", rangeEnd - 1) : rangeEnd - 1,
    },
  ];

  while (workStack.length > 0) {
    const item = workStack[workStack.length - 1]!;
    if (item.pos >= item.rangeEnd) {
      workStack.pop();
      continue;
    }

    const match = findEarliestInlineOpenInRange(lower, item.pos, item.rangeEnd);
    if (!match) {
      out += buffer.slice(item.pos, item.rangeEnd);
      workStack.pop();
      continue;
    }
    if (match.index > item.pos) {
      out += buffer.slice(item.pos, match.index);
    }
    const idx = match.index;
    const tag = match.tag;
    if (item.lastGt < idx + tag.length) {
      out += buffer.slice(idx, item.rangeEnd);
      workStack.pop();
      continue;
    }
    if ((item.excludedMask & inlineTagBit(tag)) !== 0) {
      out += buffer.slice(idx, idx + tag.length);
      item.pos = idx + tag.length;
      continue;
    }
    const cls = classifyInlineOpeningPrefixInRange(buffer, lower, idx, item.rangeEnd, tag);
    if (cls !== "match") {
      out += buffer.slice(idx, idx + tag.length);
      item.pos = idx + tag.length;
      continue;
    }

    let closeEnd = -1;
    if (memo) {
      const key = inlineDeadKey(baseOffset + idx, tag);
      const deadEnd = memo.deadStarts.get(key);
      if (deadEnd !== undefined && deadEnd >= baseOffset + item.rangeEnd) {
        out += buffer.slice(idx, idx + tag.length);
        item.pos = idx + tag.length;
        continue;
      }
      const cachedCloseAbs = memo.closedSpans.get(key);
      if (cachedCloseAbs !== undefined && cachedCloseAbs <= baseOffset + item.rangeEnd) {
        closeEnd = cachedCloseAbs - baseOffset;
      }
    }

    if (closeEnd < 0) {
      const frames = [createScanFrame(buffer, tag, idx, item.rangeEnd)];
      closeEnd = advanceScanFrames(
        buffer,
        lower,
        frames,
        0,
        baseOffset,
        item.rangeEnd,
        true,
        knownTools,
        hints,
        memo,
        undefined,
      );
    }

    if (closeEnd < 0) {
      out += buffer.slice(idx, idx + tag.length);
      item.pos = idx + tag.length;
      continue;
    }

    const parsed = tryParseInlineBlockRange(buffer, lower, idx, closeEnd, tag, knownTools, makeId, memo);
    if (parsed.kind === "known") {
      calls.push(parsed.call);
      item.pos = closeEnd;
    } else if (parsed.kind === "unknown") {
      out += buffer.slice(idx, closeEnd);
      item.pos = closeEnd;
    } else {
      out += buffer.slice(idx, idx + tag.length);
      item.pos = closeEnd;
      const childStart = idx + tag.length;
      if (childStart < closeEnd) {
        const childExcluded = tag === "<|tool_call>" ? item.excludedMask : item.excludedMask | inlineTagBit(tag);
        workStack.push({
          pos: childStart,
          rangeEnd: closeEnd,
          excludedMask: childExcluded,
          lastGt: closeEnd - childStart > 64 ? buffer.lastIndexOf(">", closeEnd - 1) : closeEnd - 1,
        });
      }
    }
  }
  return out;
}

function canDeltaWakeActiveFrame(
  delta: string,
  prevCharCode: number,
  activeFrame: ScanFrame,
  pendingWithDeltaLen: number,
): boolean {
  if (activeFrame.inJsonStr) {
    return activeFrame.waitingForLookahead || delta.includes('"');
  }
  if (activeFrame.inGemmaStr) {
    return (delta.charCodeAt(0) === 62 && prevCharCode === 124) || delta.includes("|>");
  }
  if (activeFrame.waitingForLookahead) {
    return pendingWithDeltaLen >= 6 || delta.includes(">");
  }
  if (delta.length === 1) {
    if (delta.charCodeAt(0) !== 62) return false; // '>'
    switch (activeFrame.tag) {
      case "<|call:":
        return prevCharCode === 124; // '|'
      case "<tool_call>":
        return prevCharCode === 108 || prevCharCode === 76; // 'l' | 'L'
      case "<function=":
        return prevCharCode === 110 || prevCharCode === 78; // 'n' | 'N'
      case "<|tool_call>":
        return prevCharCode === 124 || prevCharCode === 108 || prevCharCode === 76;
    }
  }
  if (!delta.includes(">")) return false;
  const firstIsGt = delta.charCodeAt(0) === 62;
  switch (activeFrame.tag) {
    case "<|call:":
      return (firstIsGt && prevCharCode === 124) || delta.includes("|>");
    case "<tool_call>":
      return (
        (firstIsGt && (prevCharCode === 108 || prevCharCode === 76)) ||
        delta.includes("l>") ||
        delta.includes("L>")
      );
    case "<function=":
      return (
        (firstIsGt && (prevCharCode === 110 || prevCharCode === 78)) ||
        delta.includes("n>") ||
        delta.includes("N>")
      );
    case "<|tool_call>":
      return (
        (firstIsGt && (prevCharCode === 124 || prevCharCode === 108 || prevCharCode === 76)) ||
        delta.includes("|>") ||
        delta.includes("l>") ||
        delta.includes("L>")
      );
  }
}

function shiftScanFrame(fr: ScanFrame, shift: number): void {
  fr.start -= shift;
  fr.scanPos -= shift;
  fr.searchCloseFrom -= shift;
  fr.paramScanPos -= shift;
  if (fr.checkedClosePos >= 0) fr.checkedClosePos -= shift;
  if (fr.firstHazardPos >= 0) fr.firstHazardPos -= shift;
  if (fr.hazardPositions) {
    if (fr.hazardHead >= 1024) {
      fr.hazardPositions = fr.hazardPositions.slice(fr.hazardHead);
      fr.hazardHead = 0;
    }
    for (let h = fr.hazardHead; h < fr.hazardPositions.length; h += 1) {
      fr.hazardPositions[h]! -= shift;
    }
  }
  if (fr.skippedCallStarts) {
    if (fr.skippedCallHead >= 1024) {
      fr.skippedCallStarts = fr.skippedCallStarts.slice(fr.skippedCallHead);
      fr.skippedCallHead = 0;
    }
    for (let s = fr.skippedCallHead; s < fr.skippedCallStarts.length; s += 1) {
      fr.skippedCallStarts[s]! -= shift;
    }
  }
}

/**
 * Buffers potential inline tool-call markup (`<tool_call>`, bare `<function=...>`, Gemma `<|tool_call>` / `<|call:`)
 * at stream time so valid calls for known tools are suppressed from visible text deltas and recovered at stream end,
 * while unknown tools or unclosed tags flush as plain text.
 */
export class InlineToolCallFilter {
  private buffer = "";
  private lowerBuffer = "";
  private tail = "";
  private lowerTail = "";
  private bufStart = 0;
  private baseOffset = 0;
  private pendingChunks: string[] = [];
  private pendingLen = 0;
  private lastCharCode = -1;
  private lastGtPos = -1;
  private frames: ScanFrame[] = [];
  private frameHead = 0;
  private readonly savedTails = new Map<number, SavedTail>();
  private readonly hints: ScanHints = createScanHints();
  private overflowMemo: ScanMemo | null = null;
  private readonly calls: ToolCall[] = [];
  private counter = 0;

  constructor(private readonly knownTools: ReadonlySet<string>) {}

  private mergeTail(): void {
    if (this.tail === "") return;
    this.buffer += this.tail;
    this.lowerBuffer += this.lowerTail;
    this.tail = "";
    this.lowerTail = "";
    if (this.overflowMemo) {
      this.overflowMemo.sawLargeBrace = false;
      this.overflowMemo.braceMemo = undefined;
      this.overflowMemo.sawLargeGemmaBrace = false;
      this.overflowMemo.gemmaBraceMemo = undefined;
    }
  }

  private flushPending(): void {
    if (this.pendingChunks.length === 0) return;
    const joined = this.pendingChunks.length === 1 ? this.pendingChunks[0]! : this.pendingChunks.join("");
    this.pendingChunks.length = 0;
    this.pendingLen = 0;
    const gt = joined.lastIndexOf(">");
    if (gt >= 0) {
      this.lastGtPos = this.buffer.length + this.tail.length + gt;
    }
    this.tail += joined;
    this.lowerTail += toAsciiLower(joined);
    if (this.tail.length >= 1024) {
      this.mergeTail();
    }
  }

  private resetFrames(): void {
    this.frames = [];
    this.frameHead = 0;
  }

  private invalidateSavedTailIfPassed(posRel: number): void {
    if (this.savedTails.size === 0) return;
    for (const key of this.savedTails.keys()) {
      if (key < posRel) {
        this.savedTails.delete(key);
      }
    }
  }

  private hasSavedTailAtOrAfter(minRel: number): boolean {
    if (this.savedTails.size === 0) return false;
    for (const key of this.savedTails.keys()) {
      if (key >= minRel) return true;
    }
    return false;
  }

  private compactBufferIfNeeded(): void {
    if (this.bufStart < 32_768 && this.frameHead < 4096) return;
    this.mergeTail();
    const shift = this.bufStart;
    if (shift > 0) {
      this.buffer = this.buffer.slice(shift);
      this.lowerBuffer = this.lowerBuffer.slice(shift);
      this.baseOffset += shift;
      this.bufStart = 0;
      this.lastGtPos = this.lastGtPos >= shift ? this.lastGtPos - shift : -1;
      this.lastCharCode = this.buffer.length > 0 ? this.buffer.charCodeAt(this.buffer.length - 1) : -1;
      for (let f = this.frameHead; f < this.frames.length; f += 1) {
        shiftScanFrame(this.frames[f]!, shift);
      }
      if (this.savedTails.size > 0) {
        const shiftedTails = new Map<number, SavedTail>();
        for (const [key, entry] of this.savedTails) {
          const newKey = key - shift;
          if (newKey < 0) continue;
          for (let f = entry.head; f < entry.frames.length; f += 1) {
            shiftScanFrame(entry.frames[f]!, shift);
          }
          shiftedTails.set(newKey, entry);
        }
        this.savedTails.clear();
        for (const [k, v] of shiftedTails) {
          this.savedTails.set(k, v);
        }
      }
      if (this.overflowMemo) {
        this.overflowMemo.sawLargeBrace = false;
        this.overflowMemo.braceMemo = undefined;
        this.overflowMemo.sawLargeGemmaBrace = false;
        this.overflowMemo.gemmaBraceMemo = undefined;
        for (const key of this.overflowMemo.deadStarts.keys()) {
          if (Math.floor(key / 16) < this.baseOffset) {
            this.overflowMemo.deadStarts.delete(key);
          }
        }
        for (const key of this.overflowMemo.closedSpans.keys()) {
          if (Math.floor(key / 16) < this.baseOffset) {
            this.overflowMemo.closedSpans.delete(key);
          }
        }
        const spans = this.overflowMemo.jsonStrSpans;
        let drop = 0;
        while (drop < spans.length && spans[drop]!.absEnd <= this.baseOffset) {
          drop += 1;
        }
        if (drop > 0) {
          this.overflowMemo.jsonStrSpans = spans.slice(drop);
        }
      }
    }
    if (this.frameHead > 0) {
      this.frames = this.frames.slice(this.frameHead);
      this.frameHead = 0;
    }
  }

  private tryAdvanceInTail(activeFrame: ScanFrame): boolean {
    const tailBase = Math.max(this.bufStart, this.buffer.length - 32);
    if (!activeFrame.inJsonStr && !activeFrame.inGemmaStr && activeFrame.searchCloseFrom < tailBase) return false;

    const fullLen = this.buffer.length + this.tail.length;
    if (activeFrame.inJsonStr && activeFrame.scanPos >= this.buffer.length) {
      const isGemmaTc = activeFrame.tag === "<|tool_call>";
      const limit = this.tail.length;
      let k = activeFrame.scanPos - this.buffer.length;
      let escaped = activeFrame.escaped;
      let inJsonStr = true;
      let nextQuote = -1;
      let nextSlash = -1;
      while (k < limit) {
        if (escaped) {
          escaped = false;
          k += 1;
          continue;
        }
        if (nextQuote < k) {
          const q = this.tail.indexOf('"', k);
          nextQuote = q < 0 ? limit : q;
        }
        if (nextSlash < k) {
          const s = this.tail.indexOf("\\", k);
          nextSlash = s < 0 ? limit : s;
        }
        if (nextSlash < nextQuote) {
          if (nextSlash + 1 >= limit) {
            escaped = true;
            k = limit;
            break;
          }
          k = nextSlash + 2;
          continue;
        }
        if (nextQuote < limit) {
          if (
            nextQuote >= k + 2 &&
            this.tail.charCodeAt(nextQuote - 2) === 60 &&
            this.tail.charCodeAt(nextQuote - 1) === 124
          ) {
            if (nextQuote + 3 <= limit && this.tail.startsWith('<|"|>', nextQuote - 2)) {
              k = nextQuote + 3;
              continue;
            }
            if (
              nextQuote + 3 > limit &&
              isPartialGemmaLtTail(this.lowerTail.slice(nextQuote - 2, limit), isGemmaTc, true)
            ) {
              activeFrame.scanPos = this.buffer.length + (nextQuote - 2);
              activeFrame.escaped = false;
              activeFrame.waitingForLookahead = true;
              return true;
            }
          }
          inJsonStr = false;
          k = nextQuote + 1;
          break;
        }
        const tailStart = Math.max(k, limit - 4);
        const lastLt = this.tail.lastIndexOf("<", limit - 1);
        if (lastLt >= tailStart && isPartialGemmaLtTail(this.lowerTail.slice(lastLt, limit), isGemmaTc, true)) {
          activeFrame.scanPos = this.buffer.length + lastLt;
          activeFrame.escaped = false;
          activeFrame.waitingForLookahead = true;
          return true;
        }
        k = limit;
        break;
      }
      if (inJsonStr) {
        activeFrame.scanPos = fullLen;
        activeFrame.escaped = escaped;
        activeFrame.waitingForLookahead = false;
        return true;
      }
      const tailOffset = this.baseOffset + this.buffer.length;
      const fromRel = Math.max(activeFrame.searchCloseFrom - this.buffer.length, k);
      const hasCandidate = isGemmaTc
        ? findHinted(this.tail, "|>", this.hints.closePipeGt, tailOffset, fromRel, limit) >= 0 ||
          findHinted(this.lowerTail, "<|tool_call>", this.hints.openGemmaTc, tailOffset, fromRel, limit) >= 0
        : findHinted(this.tail, "|>", this.hints.closePipeGt, tailOffset, fromRel, limit) >= 0;
      if (hasCandidate) return false;
      const tailReserve = isGemmaTc ? 11 : 1;
      activeFrame.inJsonStr = false;
      activeFrame.escaped = false;
      activeFrame.scanPos = this.buffer.length + k;
      activeFrame.searchCloseFrom = Math.max(activeFrame.searchCloseFrom, fullLen - tailReserve);
      activeFrame.waitingForLookahead = false;
      return true;
    }
    if (activeFrame.inGemmaStr && activeFrame.scanPos >= this.buffer.length) {
      const isGemmaTc = activeFrame.tag === "<|tool_call>";
      const limit = this.tail.length;
      const k0 = activeFrame.scanPos - this.buffer.length;
      const gemmaClose = this.tail.indexOf('<|"|>', k0);
      if (gemmaClose < 0 || gemmaClose + 5 > limit) {
        const tailStart = Math.max(k0, limit - 4);
        const lastLt = this.tail.lastIndexOf("<", limit - 1);
        if (lastLt >= tailStart && isPartialGemmaLtTail(this.lowerTail.slice(lastLt, limit), isGemmaTc, true)) {
          activeFrame.scanPos = this.buffer.length + lastLt;
          activeFrame.waitingForLookahead = true;
          return true;
        }
        activeFrame.scanPos = fullLen;
        activeFrame.waitingForLookahead = false;
        return true;
      }
      const tailOffset = this.baseOffset + this.buffer.length;
      const k = gemmaClose + 5;
      const fromRel = Math.max(activeFrame.searchCloseFrom - this.buffer.length, k);
      const hasCandidate = isGemmaTc
        ? findHinted(this.tail, "|>", this.hints.closePipeGt, tailOffset, fromRel, limit) >= 0 ||
          findHinted(this.lowerTail, "<|tool_call>", this.hints.openGemmaTc, tailOffset, fromRel, limit) >= 0
        : findHinted(this.tail, "|>", this.hints.closePipeGt, tailOffset, fromRel, limit) >= 0;
      if (hasCandidate) return false;
      const tailReserve = isGemmaTc ? 11 : 1;
      activeFrame.inGemmaStr = false;
      activeFrame.scanPos = this.buffer.length + k;
      activeFrame.searchCloseFrom = Math.max(activeFrame.searchCloseFrom, fullLen - tailReserve);
      activeFrame.waitingForLookahead = false;
      return true;
    }

    const tailWindow = this.buffer.slice(tailBase) + this.tail;
    const lowerTailWindow = this.lowerBuffer.slice(tailBase) + this.lowerTail;
    const tailOffset = this.baseOffset + tailBase;

    const canRunTailFrames =
      activeFrame.scanPos >= tailBase &&
      activeFrame.searchCloseFrom >= tailBase &&
      (activeFrame.start >= tailBase || activeFrame.tag === "<|tool_call>" || activeFrame.tag === "<|call:");
    if (!canRunTailFrames) {
      if (activeFrame.inJsonStr && activeFrame.scanPos >= tailBase) {
        const isGemmaTc = activeFrame.tag === "<|tool_call>";
        const limit = tailWindow.length;
        let k = activeFrame.scanPos - tailBase;
        let escaped = activeFrame.escaped;
        let inJsonStr = true;
        let nextQuote = -1;
        let nextSlash = -1;
        while (k < limit) {
          if (escaped) {
            escaped = false;
            k += 1;
            continue;
          }
          if (nextQuote < k) {
            const q = tailWindow.indexOf('"', k);
            nextQuote = q < 0 ? limit : q;
          }
          if (nextSlash < k) {
            const s = tailWindow.indexOf("\\", k);
            nextSlash = s < 0 ? limit : s;
          }
          if (nextSlash < nextQuote) {
            if (nextSlash + 1 >= limit) {
              escaped = true;
              k = limit;
              break;
            }
            k = nextSlash + 2;
            continue;
          }
          if (nextQuote < limit) {
            if (
              nextQuote >= k + 2 &&
              tailWindow.charCodeAt(nextQuote - 2) === 60 &&
              tailWindow.charCodeAt(nextQuote - 1) === 124
            ) {
              if (nextQuote + 3 <= limit && tailWindow.startsWith('<|"|>', nextQuote - 2)) {
                k = nextQuote + 3;
                continue;
              }
              if (
                nextQuote + 3 > limit &&
                isPartialGemmaLtTail(lowerTailWindow.slice(nextQuote - 2, limit), isGemmaTc, true)
              ) {
                activeFrame.scanPos = tailBase + (nextQuote - 2);
                activeFrame.escaped = false;
                activeFrame.waitingForLookahead = true;
                return true;
              }
            }
            inJsonStr = false;
            k = nextQuote + 1;
            break;
          }
          const tailStart = Math.max(k, limit - 4);
          const lastLt = tailWindow.lastIndexOf("<", limit - 1);
          if (
            lastLt >= tailStart &&
            isPartialGemmaLtTail(lowerTailWindow.slice(lastLt, limit), isGemmaTc, true)
          ) {
            activeFrame.scanPos = tailBase + lastLt;
            activeFrame.escaped = false;
            activeFrame.waitingForLookahead = true;
            return true;
          }
          k = limit;
          break;
        }
        if (inJsonStr) {
          activeFrame.scanPos = fullLen;
          activeFrame.escaped = escaped;
          activeFrame.waitingForLookahead = false;
          return true;
        }
        const fromRel = Math.max(activeFrame.searchCloseFrom - tailBase, k);
        const hasCandidate = isGemmaTc
          ? findHinted(tailWindow, "|>", this.hints.closePipeGt, tailOffset, fromRel, limit) >= 0 ||
            findHinted(lowerTailWindow, "<|tool_call>", this.hints.openGemmaTc, tailOffset, fromRel, limit) >= 0
          : findHinted(tailWindow, "|>", this.hints.closePipeGt, tailOffset, fromRel, limit) >= 0;
        if (hasCandidate) return false;
        const tailReserve = isGemmaTc ? 11 : 1;
        activeFrame.inJsonStr = false;
        activeFrame.escaped = false;
        activeFrame.scanPos = tailBase + k;
        activeFrame.searchCloseFrom = Math.max(activeFrame.searchCloseFrom, fullLen - tailReserve);
        activeFrame.waitingForLookahead = false;
        return true;
      }
      if (activeFrame.inGemmaStr && activeFrame.scanPos >= tailBase) {
        const isGemmaTc = activeFrame.tag === "<|tool_call>";
        const limit = tailWindow.length;
        const k0 = activeFrame.scanPos - tailBase;
        const gemmaClose = tailWindow.indexOf('<|"|>', k0);
        if (gemmaClose < 0 || gemmaClose + 5 > limit) {
          const tailStart = Math.max(k0, limit - 4);
          const lastLt = tailWindow.lastIndexOf("<", limit - 1);
          if (
            lastLt >= tailStart &&
            isPartialGemmaLtTail(lowerTailWindow.slice(lastLt, limit), isGemmaTc, true)
          ) {
            activeFrame.scanPos = tailBase + lastLt;
            activeFrame.waitingForLookahead = true;
            return true;
          }
          activeFrame.scanPos = fullLen;
          activeFrame.waitingForLookahead = false;
          return true;
        }
        const k = gemmaClose + 5;
        const fromRel = Math.max(activeFrame.searchCloseFrom - tailBase, k);
        const hasCandidate = isGemmaTc
          ? findHinted(tailWindow, "|>", this.hints.closePipeGt, tailOffset, fromRel, limit) >= 0 ||
            findHinted(lowerTailWindow, "<|tool_call>", this.hints.openGemmaTc, tailOffset, fromRel, limit) >= 0
          : findHinted(tailWindow, "|>", this.hints.closePipeGt, tailOffset, fromRel, limit) >= 0;
        if (hasCandidate) return false;
        const tailReserve = isGemmaTc ? 11 : 1;
        activeFrame.inGemmaStr = false;
        activeFrame.scanPos = tailBase + k;
        activeFrame.searchCloseFrom = Math.max(activeFrame.searchCloseFrom, fullLen - tailReserve);
        activeFrame.waitingForLookahead = false;
        return true;
      }
      if (activeFrame.inJsonStr || activeFrame.inGemmaStr) return false;
      const fromRel = activeFrame.searchCloseFrom - tailBase;
      const limitRel = tailWindow.length;
      let hasCandidate = false;
      if (activeFrame.tag === "<tool_call>") {
        hasCandidate =
          findHinted(lowerTailWindow, "</tool_call>", this.hints.closeToolCall, tailOffset, fromRel, limitRel) >= 0;
      } else if (activeFrame.tag === "<function=") {
        hasCandidate =
          findHinted(lowerTailWindow, "</function>", this.hints.closeXmlFn, tailOffset, fromRel, limitRel) >= 0;
      } else if (activeFrame.tag === "<|call:") {
        hasCandidate =
          findHinted(tailWindow, "|>", this.hints.closePipeGt, tailOffset, fromRel, limitRel) >= 0;
      } else {
        hasCandidate =
          findHinted(tailWindow, "|>", this.hints.closePipeGt, tailOffset, fromRel, limitRel) >= 0 ||
          findHinted(lowerTailWindow, "<|tool_call>", this.hints.openGemmaTc, tailOffset, fromRel, limitRel) >= 0;
      }
      if (hasCandidate) return false;
      const tailReserve = activeFrame.tag === "<|call:" ? 1 : activeFrame.tag === "<function=" ? 10 : 11;
      activeFrame.searchCloseFrom = Math.max(activeFrame.searchCloseFrom, fullLen - tailReserve);
      activeFrame.waitingForLookahead = false;
      return true;
    }

    const shiftedFrame: ScanFrame = {
      tag: activeFrame.tag,
      start: Math.max(0, activeFrame.start - tailBase),
      scanPos: activeFrame.scanPos - tailBase,
      searchCloseFrom: activeFrame.searchCloseFrom - tailBase,
      inJsonStr: activeFrame.inJsonStr,
      inGemmaStr: activeFrame.inGemmaStr,
      escaped: activeFrame.escaped,
      paramScanPos: activeFrame.paramScanPos - tailBase,
      paramValid: activeFrame.paramValid,
      waitingForLookahead: activeFrame.waitingForLookahead,
      checkedClosePos: activeFrame.checkedClosePos >= 0 ? activeFrame.checkedClosePos - tailBase : -1,
      hadStringBeforeChild: activeFrame.hadStringBeforeChild,
      hadSkippedOpenBeforeChild: activeFrame.hadSkippedOpenBeforeChild,
      markedDeadEnd: activeFrame.markedDeadEnd,
      skippedCallStarts: null,
      skippedCallHead: 0,
      firstHazardPos: -1,
      hazardPositions: null,
      hazardHead: 0,
    };
    const tailFrames = [shiftedFrame];
    const tailClose = advanceScanFrames(
      tailWindow,
      lowerTailWindow,
      tailFrames,
      0,
      tailOffset,
      tailWindow.length,
      false,
      this.knownTools,
      this.hints,
      undefined,
      undefined,
    );
    if (tailClose !== -1 || tailFrames.length === 0) {
      return false;
    }
    const updated0 = tailFrames[0]!;
    activeFrame.scanPos = updated0.scanPos + tailBase;
    activeFrame.searchCloseFrom = updated0.searchCloseFrom + tailBase;
    activeFrame.inJsonStr = updated0.inJsonStr;
    activeFrame.inGemmaStr = updated0.inGemmaStr;
    activeFrame.escaped = updated0.escaped;
    activeFrame.paramScanPos = updated0.paramScanPos + tailBase;
    activeFrame.paramValid = updated0.paramValid;
    activeFrame.waitingForLookahead = updated0.waitingForLookahead;
    activeFrame.checkedClosePos = updated0.checkedClosePos >= 0 ? updated0.checkedClosePos + tailBase : -1;
    activeFrame.hadStringBeforeChild = updated0.hadStringBeforeChild;
    activeFrame.hadSkippedOpenBeforeChild = updated0.hadSkippedOpenBeforeChild;
    if (updated0.hazardPositions) {
      for (let h = updated0.hazardHead; h < updated0.hazardPositions.length; h += 1) {
        recordCallHazard(activeFrame, updated0.hazardPositions[h]! + tailBase);
      }
    } else if (updated0.firstHazardPos >= 0) {
      recordCallHazard(activeFrame, updated0.firstHazardPos + tailBase);
    }
    if (updated0.skippedCallStarts) {
      if (!activeFrame.skippedCallStarts) activeFrame.skippedCallStarts = [];
      for (let s = updated0.skippedCallHead; s < updated0.skippedCallStarts.length; s += 1) {
        activeFrame.skippedCallStarts.push(updated0.skippedCallStarts[s]! + tailBase);
      }
    }
    for (let k = 1; k < tailFrames.length; k += 1) {
      const tf = tailFrames[k]!;
      let shiftedSkipped: number[] | null = null;
      if (tf.skippedCallStarts && tf.skippedCallHead < tf.skippedCallStarts.length) {
        shiftedSkipped = [];
        for (let s = tf.skippedCallHead; s < tf.skippedCallStarts.length; s += 1) {
          shiftedSkipped.push(tf.skippedCallStarts[s]! + tailBase);
        }
      }
      let shiftedHazards: number[] | null = null;
      if (tf.hazardPositions && tf.hazardHead < tf.hazardPositions.length) {
        shiftedHazards = [];
        for (let h = tf.hazardHead; h < tf.hazardPositions.length; h += 1) {
          shiftedHazards.push(tf.hazardPositions[h]! + tailBase);
        }
      }
      this.frames.push({
        tag: tf.tag,
        start: tf.start + tailBase,
        scanPos: tf.scanPos + tailBase,
        searchCloseFrom: tf.searchCloseFrom + tailBase,
        inJsonStr: tf.inJsonStr,
        inGemmaStr: tf.inGemmaStr,
        escaped: tf.escaped,
        paramScanPos: tf.paramScanPos + tailBase,
        paramValid: tf.paramValid,
        waitingForLookahead: tf.waitingForLookahead,
        checkedClosePos: tf.checkedClosePos >= 0 ? tf.checkedClosePos + tailBase : -1,
        hadStringBeforeChild: tf.hadStringBeforeChild,
        hadSkippedOpenBeforeChild: tf.hadSkippedOpenBeforeChild,
        markedDeadEnd: tf.markedDeadEnd,
        skippedCallStarts: shiftedSkipped,
        skippedCallHead: 0,
        firstHazardPos: tf.firstHazardPos >= 0 ? tf.firstHazardPos + tailBase : -1,
        hazardPositions: shiftedHazards,
        hazardHead: 0,
      });
    }
    return true;
  }

  push(delta: string): string {
    if (delta === "") return "";
    const prevCharCode = this.lastCharCode;
    this.lastCharCode = delta.charCodeAt(delta.length - 1);

    if (
      this.frames.length > this.frameHead &&
      this.buffer.length + this.tail.length - this.bufStart + this.pendingLen + delta.length <=
        MAX_INLINE_TOOL_BUFFER_CHARS &&
      !canDeltaWakeActiveFrame(
        delta,
        prevCharCode,
        this.frames[this.frames.length - 1]!,
        this.pendingLen + delta.length,
      )
    ) {
      this.pendingChunks.push(delta);
      this.pendingLen += delta.length;
      return "";
    }

    this.flushPending();
    const gt = delta.lastIndexOf(">");
    if (gt >= 0) {
      this.lastGtPos = this.buffer.length + this.tail.length + gt;
    }
    this.tail += delta;
    this.lowerTail += toAsciiLower(delta);
    if (this.tail.length >= 1024) {
      this.mergeTail();
    }

    let out = "";
    let overflowRescanNeeded = false;
    const makeId = () => `inline_${++this.counter}`;

    for (;;) {
      if (overflowRescanNeeded && !this.overflowMemo) {
        this.overflowMemo = createScanMemo();
      }
      const activeMemo = this.overflowMemo ?? undefined;
      let closeEnd = -1;

      if (this.frames.length === this.frameHead) {
        let match = findEarliestInlineOpenInRange(this.lowerBuffer, this.bufStart, this.buffer.length);
        if (!match && this.tail !== "") {
          const preEmitEnd = this.buffer.length - 16;
          if (preEmitEnd > this.bufStart) {
            out += this.buffer.slice(this.bufStart, preEmitEnd);
            this.bufStart = preEmitEnd;
            this.invalidateSavedTailIfPassed(this.bufStart);
          }
          if (this.bufStart >= 256 && this.buffer.length - this.bufStart <= 16 && this.savedTails.size === 0) {
            const shift = this.bufStart;
            this.buffer = this.buffer.slice(shift);
            this.lowerBuffer = this.lowerBuffer.slice(shift);
            this.baseOffset += shift;
            this.bufStart = 0;
            this.lastGtPos = this.lastGtPos >= shift ? this.lastGtPos - shift : -1;
            if (this.overflowMemo) {
              this.overflowMemo.sawLargeBrace = false;
              this.overflowMemo.braceMemo = undefined;
              this.overflowMemo.sawLargeGemmaBrace = false;
              this.overflowMemo.gemmaBraceMemo = undefined;
              for (const key of this.overflowMemo.deadStarts.keys()) {
                if (Math.floor(key / 16) < this.baseOffset) {
                  this.overflowMemo.deadStarts.delete(key);
                }
              }
              for (const key of this.overflowMemo.closedSpans.keys()) {
                if (Math.floor(key / 16) < this.baseOffset) {
                  this.overflowMemo.closedSpans.delete(key);
                }
              }
              const spans = this.overflowMemo.jsonStrSpans;
              let drop = 0;
              while (drop < spans.length && spans[drop]!.absEnd <= this.baseOffset) {
                drop += 1;
              }
              if (drop > 0) {
                this.overflowMemo.jsonStrSpans = spans.slice(drop);
              }
            }
          } else {
            this.compactBufferIfNeeded();
          }
          this.mergeTail();
          match = findEarliestInlineOpenInRange(this.lowerBuffer, this.bufStart, this.buffer.length);
        }
        if (!match) {
          const tailLen = partialInlineOpeningTailLength(
            this.lowerBuffer.slice(Math.max(this.bufStart, this.buffer.length - 16)),
          );
          const emitEnd = this.buffer.length - tailLen;
          if (emitEnd > this.bufStart) {
            out += this.buffer.slice(this.bufStart, emitEnd);
            this.bufStart = emitEnd;
            this.invalidateSavedTailIfPassed(this.bufStart);
          }
          this.compactBufferIfNeeded();
          return out;
        }
        if (match.index > this.bufStart) {
          out += this.buffer.slice(this.bufStart, match.index);
          this.bufStart = match.index;
          this.invalidateSavedTailIfPassed(this.bufStart);
        }

        const savedAtStart = this.savedTails.get(this.bufStart);
        if (savedAtStart && savedAtStart.frames[savedAtStart.head]!.tag === match.tag) {
          this.frames = savedAtStart.frames;
          this.frameHead = savedAtStart.head;
          this.savedTails.delete(this.bufStart);
        } else {
          let cls = classifyInlineOpeningPrefixInRange(
            this.buffer,
            this.lowerBuffer,
            this.bufStart,
            this.buffer.length,
            match.tag,
          );
          if (cls === "partial" && this.tail !== "") {
            this.mergeTail();
            cls = classifyInlineOpeningPrefixInRange(
              this.buffer,
              this.lowerBuffer,
              this.bufStart,
              this.buffer.length,
              match.tag,
            );
          }
          if (cls === "mismatch") {
            out += this.buffer.slice(this.bufStart, this.bufStart + match.tag.length);
            this.bufStart += match.tag.length;
            this.invalidateSavedTailIfPassed(this.bufStart);
            continue;
          }
          if (cls === "partial") {
            if (this.buffer.length - this.bufStart > MAX_INLINE_TOOL_BUFFER_CHARS) {
              out += this.buffer.slice(this.bufStart, this.bufStart + match.tag.length);
              this.bufStart += match.tag.length;
              this.invalidateSavedTailIfPassed(this.bufStart);
              continue;
            }
            this.compactBufferIfNeeded();
            return out;
          }
          if (activeMemo) {
            const key = inlineDeadKey(this.baseOffset + this.bufStart, match.tag);
            const deadEnd = activeMemo.deadStarts.get(key);
            if (deadEnd !== undefined && deadEnd >= this.baseOffset + this.buffer.length + this.tail.length) {
              out += this.buffer.slice(this.bufStart, this.bufStart + match.tag.length);
              this.bufStart += match.tag.length;
              this.invalidateSavedTailIfPassed(this.bufStart);
              continue;
            }
            const closedAbs = activeMemo.closedSpans.get(key);
            if (closedAbs !== undefined && closedAbs <= this.baseOffset + this.buffer.length) {
              closeEnd = closedAbs - this.baseOffset;
            }
          }
          if (closeEnd < 0) {
            this.frames.push(createScanFrame(this.buffer, match.tag, this.bufStart, this.buffer.length));
          }
        }
      }

      const rootTag =
        this.frames.length > this.frameHead ? this.frames[this.frameHead]!.tag : (null as InlineOpeningTag | null);

      if (closeEnd < 0) {
        const activeFrame = this.frames[this.frames.length - 1]!;
        const tailBase = Math.max(this.bufStart, this.buffer.length - 32);
        if (
          !activeFrame.waitingForLookahead &&
          !activeFrame.inJsonStr &&
          !activeFrame.inGemmaStr &&
          this.lastGtPos < activeFrame.searchCloseFrom
        ) {
          const tailReserve =
            activeFrame.tag === "<|call:" ? 1 : activeFrame.tag === "<function=" ? 10 : 11;
          activeFrame.searchCloseFrom = Math.max(
            activeFrame.searchCloseFrom,
            this.buffer.length + this.tail.length - tailReserve,
          );
          activeFrame.waitingForLookahead = false;
        } else if (
          this.tail !== "" &&
          !this.hasSavedTailAtOrAfter(tailBase) &&
          this.tryAdvanceInTail(activeFrame)
        ) {
          closeEnd = -1;
        } else if (this.tail !== "" && activeFrame.scanPos < this.buffer.length) {
          closeEnd = advanceScanFrames(
            this.buffer,
            this.lowerBuffer,
            this.frames,
            this.frameHead,
            this.baseOffset,
            this.buffer.length,
            false,
            this.knownTools,
            this.hints,
            activeMemo,
            this.savedTails.size > 0 ? this.savedTails : undefined,
          );
          if (closeEnd === -1 && this.frames.length > this.frameHead) {
            const af2 = this.frames[this.frames.length - 1]!;
            if (
              !af2.waitingForLookahead &&
              !af2.inJsonStr &&
              !af2.inGemmaStr &&
              this.lastGtPos < af2.searchCloseFrom
            ) {
              const tailReserve =
                af2.tag === "<|call:" ? 1 : af2.tag === "<function=" ? 10 : 11;
              af2.searchCloseFrom = Math.max(
                af2.searchCloseFrom,
                this.buffer.length + this.tail.length - tailReserve,
              );
              af2.waitingForLookahead = false;
            } else if (
              !this.hasSavedTailAtOrAfter(tailBase) &&
              this.tryAdvanceInTail(af2)
            ) {
              closeEnd = -1;
            } else {
              this.mergeTail();
              closeEnd = advanceScanFrames(
                this.buffer,
                this.lowerBuffer,
                this.frames,
                this.frameHead,
                this.baseOffset,
                this.buffer.length,
                false,
                this.knownTools,
                this.hints,
                activeMemo,
                this.savedTails.size > 0 ? this.savedTails : undefined,
              );
            }
          }
        } else {
          this.mergeTail();
          closeEnd = advanceScanFrames(
            this.buffer,
            this.lowerBuffer,
            this.frames,
            this.frameHead,
            this.baseOffset,
            this.buffer.length,
            false,
            this.knownTools,
            this.hints,
            activeMemo,
            this.savedTails.size > 0 ? this.savedTails : undefined,
          );
        }
        if (closeEnd === CLOSE_ADOPT_SAVED_TAIL) {
          const adoptIdx = this.frames[this.frames.length - 1]!.scanPos;
          const saved = this.savedTails.get(adoptIdx)!;
          this.savedTails.delete(adoptIdx);
          for (let k = saved.head; k < saved.frames.length; k += 1) {
            this.frames.push(saved.frames[k]!);
          }
          continue;
        }
      }

      if (closeEnd < 0) {
        const curFullLen = this.buffer.length + this.tail.length;
        if (curFullLen - this.bufStart > MAX_INLINE_TOOL_BUFFER_CHARS) {
          while (
            curFullLen - this.bufStart > MAX_INLINE_TOOL_BUFFER_CHARS &&
            this.frames.length > this.frameHead
          ) {
            const root = this.frames[this.frameHead]!;
            const activeCount = this.frames.length - this.frameHead;
            if (activeCount >= 2 && !root.hadStringBeforeChild && !root.hadSkippedOpenBeforeChild) {
              const nextFrame = this.frames[this.frameHead + 1]!;
              if (nextFrame.start > this.buffer.length) this.mergeTail();
              out += this.buffer.slice(this.bufStart, nextFrame.start);
              this.bufStart = nextFrame.start;
              this.invalidateSavedTailIfPassed(this.bufStart);
              this.frameHead += 1;
              continue;
            }
            if (
              root.tag === "<|call:" &&
              root.skippedCallStarts !== null &&
              root.skippedCallHead < root.skippedCallStarts.length &&
              (activeCount === 1 || root.skippedCallStarts[root.skippedCallHead]! < this.frames[this.frameHead + 1]!.start)
            ) {
              const nextCallPos = root.skippedCallStarts[root.skippedCallHead]!;
              root.skippedCallHead += 1;
              const hadHazardBeforeNext = root.firstHazardPos >= 0 && root.firstHazardPos < nextCallPos;
              advanceHazardPast(root, nextCallPos);
              if (activeCount === 1 && !hadHazardBeforeNext) {
                if (nextCallPos > this.buffer.length) this.mergeTail();
                out += this.buffer.slice(this.bufStart, nextCallPos);
                this.bufStart = nextCallPos;
                root.start = nextCallPos;
                root.hadStringBeforeChild = root.firstHazardPos >= 0;
                root.hadSkippedOpenBeforeChild =
                  root.firstHazardPos >= 0 || root.skippedCallHead < root.skippedCallStarts.length;
                this.invalidateSavedTailIfPassed(this.bufStart);
                continue;
              }
              if (this.bufStart + root.tag.length > this.buffer.length) this.mergeTail();
              out += this.buffer.slice(this.bufStart, this.bufStart + root.tag.length);
              this.bufStart += root.tag.length;
              root.start = nextCallPos;
              if (activeCount >= 2) {
                const nextChildStart = this.frames[this.frameHead + 1]!.start;
                const hazardBeforeChild = root.firstHazardPos >= 0 && root.firstHazardPos < nextChildStart;
                const skippedBeforeChild =
                  root.skippedCallHead < root.skippedCallStarts.length &&
                  root.skippedCallStarts[root.skippedCallHead]! < nextChildStart;
                root.hadStringBeforeChild = hazardBeforeChild;
                root.hadSkippedOpenBeforeChild = hazardBeforeChild || skippedBeforeChild;
              } else {
                root.hadStringBeforeChild = root.firstHazardPos >= 0;
                root.hadSkippedOpenBeforeChild =
                  root.firstHazardPos >= 0 || root.skippedCallHead < root.skippedCallStarts.length;
              }
              root.markedDeadEnd = -1;
              this.savedTails.set(nextCallPos, { frames: this.frames, head: this.frameHead });
              this.frames = [];
              this.frameHead = 0;
              this.invalidateSavedTailIfPassed(this.bufStart);
              overflowRescanNeeded = true;
              break;
            }
            if (activeCount >= 2) {
              const nextFrame = this.frames[this.frameHead + 1]!;
              if (this.bufStart + root.tag.length > this.buffer.length) this.mergeTail();
              out += this.buffer.slice(this.bufStart, this.bufStart + root.tag.length);
              this.bufStart += root.tag.length;
              this.invalidateSavedTailIfPassed(this.bufStart);
              this.savedTails.set(nextFrame.start, { frames: this.frames, head: this.frameHead + 1 });
              this.frames = [];
              this.frameHead = 0;
              overflowRescanNeeded = true;
              break;
            }
            if (this.bufStart + root.tag.length > this.buffer.length) this.mergeTail();
            out += this.buffer.slice(this.bufStart, this.bufStart + root.tag.length);
            this.bufStart += root.tag.length;
            this.invalidateSavedTailIfPassed(this.bufStart);
            this.resetFrames();
            overflowRescanNeeded = true;
            break;
          }
          continue;
        }
        this.compactBufferIfNeeded();
        return out;
      }

      this.mergeTail();
      const currentTag =
        rootTag ??
        findEarliestInlineOpenInRange(this.lowerBuffer, this.bufStart, closeEnd)!.tag;
      const blockStart = this.bufStart;
      this.invalidateSavedTailIfPassed(closeEnd);
      const parsed = tryParseInlineBlockRange(
        this.buffer,
        this.lowerBuffer,
        blockStart,
        closeEnd,
        currentTag,
        this.knownTools,
        makeId,
        activeMemo,
      );
      if (parsed.kind === "known") {
        this.calls.push(parsed.call);
      } else if (parsed.kind === "unknown") {
        out += this.buffer.slice(blockStart, closeEnd);
      } else {
        out += this.buffer.slice(blockStart, blockStart + currentTag.length);
        const childExcluded = currentTag === "<|tool_call>" ? 0 : inlineTagBit(currentTag);
        out += scanInlineTextRange(
          this.buffer,
          this.lowerBuffer,
          blockStart + currentTag.length,
          closeEnd,
          this.knownTools,
          makeId,
          this.calls,
          childExcluded,
          activeMemo,
          this.baseOffset,
          this.hints,
        );
      }
      this.bufStart = closeEnd;
      this.resetFrames();
    }
  }

  finish(): { text: string; calls: ToolCall[] } {
    this.flushPending();
    this.mergeTail();
    const start = this.bufStart;
    const remaining = this.buffer;
    const remainingLower = this.lowerBuffer;
    const end = remaining.length;
    this.buffer = "";
    this.lowerBuffer = "";
    this.bufStart = 0;
    this.baseOffset = 0;
    this.lastCharCode = -1;
    this.lastGtPos = -1;
    this.resetFrames();
    this.savedTails.clear();
    resetScanHints(this.hints);
    this.overflowMemo = null;
    if (start >= end) {
      return { text: "", calls: this.calls.splice(0) };
    }
    const text = scanInlineTextRange(
      remaining,
      remainingLower,
      start,
      end,
      this.knownTools,
      () => `inline_${++this.counter}`,
      this.calls,
      0,
    );
    const recoveredText = recoverUnclosedToolCallAtEof(
      text,
      this.knownTools,
      () => `inline_${++this.counter}`,
      this.calls,
    );
    return { text: recoveredText, calls: this.calls.splice(0) };
  }
}

function recoverUnclosedToolCallAtEof(
  text: string,
  knownTools: ReadonlySet<string>,
  makeId: () => string,
  calls: ToolCall[],
): string {
  if (knownTools.size === 0 || !text) return text;
  const lower = text.toLowerCase();
  const openIdx = lower.lastIndexOf("<tool_call>");
  if (openIdx < 0) return text;
  if (lower.indexOf("</tool_call>", openIdx + 11) >= 0) return text;
  let braceStart = openIdx + 11;
  while (braceStart < text.length && isWhitespaceCode(text.charCodeAt(braceStart))) {
    braceStart += 1;
  }
  if (braceStart >= text.length || text.charCodeAt(braceStart) !== 123) return text;
  const scan = scanBalancedBraceDirect(text, braceStart, text.length, false);
  if (scan.braceEnd < 0 || scan.sawLtS0) return text;
  if (text.slice(scan.braceEnd + 1).trim().length > 0) return text;
  const repaired = repairToolCallArguments(text.slice(braceStart, scan.braceEnd + 1));
  if (!repaired.parsed) return text;
  const name = typeof repaired.parsed["name"] === "string" ? repaired.parsed["name"].trim() : "";
  if (!name || !knownTools.has(name)) return text;
  const rawArgs = repaired.parsed["arguments"] ?? repaired.parsed["parameters"] ?? {};
  let argJson = "{}";
  if (typeof rawArgs === "string") {
    const checked = repairToolCallArguments(rawArgs);
    argJson = checked.parsed ? JSON.stringify(checked.parsed) : checked.json;
  } else if (typeof rawArgs === "object" && rawArgs !== null && !Array.isArray(rawArgs)) {
    argJson = JSON.stringify(rawArgs);
  }
  calls.push({ id: makeId(), name, arguments: argJson });
  return text.slice(0, openIdx);
}

interface WireToolCall {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

function formatToolContent(m: Extract<ChatMessage, { role: "tool" }>): string {
  return m.spokenNarration
    ? `${m.content}\n[Already spoken aloud: "${m.spokenNarration}" — do not repeat this confirmation unless adding new facts.]`
    : m.content;
}

function wireMessages(messages: ChatMessage[], options?: { preserveThinking?: boolean }): unknown[] {
  return messages.map((m) => {
    switch (m.role) {
      case "user":
        if (m.images && m.images.length > 0) {
          const parts: Array<Record<string, unknown>> = [];
          if (m.content !== "") parts.push({ type: "text", text: m.content });
          for (const img of m.images) {
            parts.push({
              type: "image_url",
              image_url: { url: `data:${img.mediaType};base64,${img.base64Data}` },
            });
          }
          return { role: "user", content: parts };
        }
        return { role: "user", content: m.content };
      case "assistant": {
        const msg: Record<string, unknown> =
          m.toolCalls && m.toolCalls.length > 0
            ? { role: "assistant", content: m.content === "" ? null : m.content, tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } })) }
            : { role: "assistant", content: m.content };
        if (options?.preserveThinking === true && typeof m.reasoningContent === "string" && m.reasoningContent !== "") {
          msg["reasoning_content"] = m.reasoningContent;
        }
        return msg;
      }
      case "tool":
        return { role: "tool", tool_call_id: m.toolCallId, content: formatToolContent(m) };
      default:
        return { role: m.role, content: m.content };
    }
  });
}

export class OpenAiCompatibleProvider implements BrainProvider {
  readonly id: string;
  readonly label: string;
  readonly capabilities: BrainCapabilities;

  constructor(private readonly options: OpenAiOptions) {
    this.id = `openai:${options.model}`;
    this.label = options.label ?? options.model;
    this.capabilities = { tools: true, speculative: options.local === true, local: options.local === true, ...(options.local === true ? { prefixCache: true } : {}) };
  }

  async *stream(request: BrainRequest): AsyncGenerator<BrainEvent> {
    const o = this.options;
    const doFetch = o.fetchImpl ?? fetch;
    let base = normalizeOpenAiBaseUrl(o.baseUrl);
    const bareModel = o.model.replace(/^[^/]+\//, "");
    const isOpenAiHost = /api\.openai\.com/i.test(base);
    const isOpenAiReasoningOrGpt5 = isOpenAiHost && /^(gpt-5|o1|o3|o4|codex)/i.test(bareModel);
    const initialModelKey = capabilityCacheKey(base, o.model);

    if (responsesOnlyModels.has(initialModelKey) || (isOpenAiHost && /^(gpt-5\.3-codex|codex-mini)/i.test(bareModel))) {
      yield* this.streamResponses(base, request);
      return;
    }

    const { requestTimeoutMs, firstChunkTimeoutMs, streamStallMs } = resolveProviderTimeouts(request, o);
    const retryDelays = o.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;

    const effectiveEnableThinking =
      request.enableThinking !== undefined ? request.enableThinking : o.enableThinking;
    const effectiveEffort =
      request.localReasoningEffort !== undefined
        ? request.localReasoningEffort
        : request.reasoningEffort !== undefined
          ? request.reasoningEffort
          : o.localReasoningEffort !== undefined
            ? o.localReasoningEffort
            : o.reasoningEffort;
    const trimmedEffort = typeof effectiveEffort === "string" ? effectiveEffort.trim() : "";
    const effectiveTemperature = request.temperature !== undefined ? request.temperature : o.temperature;
    const preserveThinking = request.preserveThinking ?? o.preserveThinking;

    let useKwargs = o.local === true && !templateKwargsUnsupported.has(initialModelKey);
    let useContinueFinal = o.local === true && !continueFinalUnsupported.has(initialModelKey);
    const hasRequestTools = request.tools.length > 0;
    let useLogprobs =
      request.logprobs === true &&
      !logprobsUnsupported.has(initialModelKey) &&
      !(hasRequestTools && logprobsUnsupportedWithTools.has(initialModelKey));
    let useSlotPinning = o.local === true && !idSlotUnsupported.has(initialModelKey);
    let useReasoningEffort =
      trimmedEffort !== "" &&
      !(o.local === true && trimmedEffort.toLowerCase() === "none") &&
      (o.local === true || request.reasoningEffort !== undefined || o.reasoningEffort !== undefined) &&
      !reasoningEffortUnsupported.has(initialModelKey);
    let usedStreamOptions = !streamOptionsUnsupported.has(initialModelKey);
    let useMaxCompletionTokens = isOpenAiReasoningOrGpt5 || maxTokensUnsupported.has(initialModelKey);
    const localThinkingDisabled =
      o.local === true && (effectiveEnableThinking === false || trimmedEffort.toLowerCase() === "none");
    let omitTemperature =
      (((o.local === true && !localThinkingDisabled) || isOpenAiReasoningOrGpt5) &&
        effectiveTemperature === undefined) ||
      temperatureUnsupported.has(initialModelKey);

    const buildBody = (): Record<string, unknown> => {
      let chatTemplateKwargs: Record<string, unknown> | undefined;
      if (useKwargs) {
        if (o.model === "ancilla-inkling") {
          chatTemplateKwargs = { reasoning_effort: trimmedEffort || "minimal" };
        } else if (o.model === "ancilla-qwen38-nariq-25") {
          chatTemplateKwargs = {
            enable_thinking:
              effectiveEnableThinking === false
                ? false
                : Boolean(trimmedEffort) && !["none", "minimal"].includes(trimmedEffort.toLowerCase()),
          };
        } else if (effectiveEnableThinking === false || trimmedEffort.toLowerCase() === "none") {
          chatTemplateKwargs = { enable_thinking: false };
        } else if (effectiveEnableThinking === true) {
          chatTemplateKwargs = { enable_thinking: true };
        }
      }

      const body: Record<string, unknown> = {
        model: o.model,
        messages: wireMessages(request.messages, { preserveThinking }),
        stream: true,
        ...(usedStreamOptions ? { stream_options: { include_usage: true } } : {}),
        ...(chatTemplateKwargs ? { chat_template_kwargs: chatTemplateKwargs } : {}),
        ...(useReasoningEffort && trimmedEffort !== "" ? { reasoning_effort: trimmedEffort } : {}),
        ...(!omitTemperature ? { temperature: effectiveTemperature ?? 0.7 } : {}),
      };
      if (!isOpenAiReasoningOrGpt5) {
        if (typeof request.topP === "number" && Number.isFinite(request.topP)) body["top_p"] = request.topP;
        if (typeof request.presencePenalty === "number" && Number.isFinite(request.presencePenalty)) {
          body["presence_penalty"] = request.presencePenalty;
        }
        if (Array.isArray(request.stop) && request.stop.length > 0) body["stop"] = request.stop;
      }
      if (o.local === true) {
        if (typeof request.topK === "number" && Number.isFinite(request.topK)) body["top_k"] = Math.trunc(request.topK);
        if (typeof request.minP === "number" && Number.isFinite(request.minP)) body["min_p"] = request.minP;
        if (typeof request.repeatPenalty === "number" && Number.isFinite(request.repeatPenalty)) {
          body["repeat_penalty"] = request.repeatPenalty;
        }
        if (useSlotPinning) {
          if (typeof request.idSlot === "number" && Number.isInteger(request.idSlot) && request.idSlot >= 0) {
            body["id_slot"] = request.idSlot;
          }
          if (typeof request.cachePrompt === "boolean") {
            body["cache_prompt"] = request.cachePrompt;
          }
        }
      }
      if (useLogprobs) {
        body["logprobs"] = true;
        if (typeof request.topLogprobs === "number" && Number.isInteger(request.topLogprobs) && request.topLogprobs > 0) {
          body["top_logprobs"] = Math.min(20, request.topLogprobs);
        }
      }
      if (typeof request.n === "number" && Number.isInteger(request.n) && request.n > 1) {
        body["n"] = request.n;
      }
      if (request.maxTokens) {
        body[useMaxCompletionTokens ? "max_completion_tokens" : "max_tokens"] = request.maxTokens;
      }
      const lastMessage = request.messages[request.messages.length - 1];
      if (o.local === true && useContinueFinal && request.continueFinalMessage === true && lastMessage?.role === "assistant") {
        body["continue_final_message"] = true;
      }
      if (request.tools.length > 0) {
        body["tools"] = request.tools.map((t) => ({
          type: "function",
          function: { name: t.name, description: t.description, parameters: t.parameters },
        }));
      }
      return body;
    };

    let transientAttempt = 0;
    for (;;) {
      let response: Response;
      let attemptAbort: AbortController;
      let errorDetail: string | null = null;
      let rawErrorDetail: string | null = null;
      let paramAttempts = 0;
      for (;;) {
        let attempt: { response: Response; attemptAbort: AbortController; clearHeaderTimer: () => void };
        try {
          attempt = await fetchWithAttemptTimeout(
            doFetch,
            `${base}/chat/completions`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                accept: "text/event-stream",
                ...(o.apiKey ? { authorization: `Bearer ${o.apiKey}` } : {}),
                ...(o.headers ?? {}),
              },
              body: JSON.stringify(buildBody()),
            },
            request.signal,
            requestTimeoutMs,
          );
        } catch (error) {
          if (request.signal.aborted) return;
          if (transientAttempt > 0 && transientAttempt < retryDelays.length && isTransientNetworkError(error)) {
            const waitMs = retryDelays[transientAttempt]!;
            transientAttempt += 1;
            if (!(await sleepWithAbort(waitMs, request.signal))) return;
            continue;
          }
          const msg =
            error instanceof RequestTimeoutError
              ? `The model request timed out after ${requestTimeoutMs}ms`
              : `The model could not be reached: ${error instanceof Error ? error.message : String(error)}`;
          yield { type: "error", message: msg, retryable: true };
          return;
        }

        response = attempt.response;
        attemptAbort = attempt.attemptAbort;

        if (response.ok && response.body) {
          attempt.clearHeaderTimer();
          errorDetail = null;
          rawErrorDetail = null;
          break;
        }

        if (
          response.status !== 503 &&
          TRANSIENT_RETRY_STATUS.has(response.status) &&
          transientAttempt < retryDelays.length
        ) {
          const baseDelay = retryDelays[transientAttempt]!;
          const retryAfterMs = parseRetryAfterMs(response.headers?.get?.("retry-after") ?? null);
          const waitMs = retryAfterMs !== null ? Math.max(baseDelay, retryAfterMs) : baseDelay;
          transientAttempt += 1;
          attempt.clearHeaderTimer();
          void response.body?.cancel?.().catch(() => undefined);
          if (!(await sleepWithAbort(waitMs, request.signal))) return;
          continue;
        }

        let rawDetail = "";
        let detail = "";
        try {
          rawDetail = await response.text();
          detail = rawDetail.slice(0, 500);
        } catch {
          /* the body is only for the message */
        } finally {
          attempt.clearHeaderTimer();
        }
        errorDetail = detail;
        rawErrorDetail = rawDetail;

        const isOverflowDetail = CONTEXT_OVERFLOW_RE.test(rawDetail);
        if (response.status === 503 && !isOverflowDetail && transientAttempt < retryDelays.length) {
          const baseDelay = retryDelays[transientAttempt]!;
          const retryAfterMs = parseRetryAfterMs(response.headers?.get?.("retry-after") ?? null);
          const waitMs = retryAfterMs !== null ? Math.max(baseDelay, retryAfterMs) : baseDelay;
          transientAttempt += 1;
          if (!(await sleepWithAbort(waitMs, request.signal))) return;
          continue;
        }

        const nonRetryable409 = response.status === 409 && isNonRetryable409Body(rawDetail);
        if (
          response.status === 409 &&
          !isOverflowDetail &&
          !nonRetryable409 &&
          (o.local === true || TRANSIENT_STREAM_ERROR_RE.test(rawDetail)) &&
          transientAttempt < retryDelays.length
        ) {
          const waitMs = retryDelays[transientAttempt]!;
          transientAttempt += 1;
          if (!(await sleepWithAbort(waitMs, request.signal))) return;
          continue;
        }

        const modelKey = capabilityCacheKey(base, o.model);
        if (
          (response.status === 400 || response.status === 404 || response.status === 422) &&
          RESPONSES_ONLY_REFUSED.test(detail)
        ) {
          responsesOnlyModels.add(modelKey);
          yield* this.streamResponses(base, request);
          return;
        }

        if (paramAttempts < 6 && response.status === 404 && !o.local && !/\/v\d+[a-z0-9-]*$/i.test(base)) {
          paramAttempts += 1;
          base = `${base}/v1`;
          const nextKey = capabilityCacheKey(base, o.model);
          if (responsesOnlyModels.has(nextKey)) {
            yield* this.streamResponses(base, request);
            return;
          }
          useKwargs = false;
          useReasoningEffort =
            trimmedEffort !== "" &&
            (request.reasoningEffort !== undefined || o.reasoningEffort !== undefined) &&
            !reasoningEffortUnsupported.has(nextKey);
          usedStreamOptions = !streamOptionsUnsupported.has(nextKey);
          useMaxCompletionTokens = isOpenAiReasoningOrGpt5 || maxTokensUnsupported.has(nextKey);
          omitTemperature =
            (isOpenAiReasoningOrGpt5 && effectiveTemperature === undefined) ||
            temperatureUnsupported.has(nextKey);
          continue;
        }

        if (paramAttempts < 6 && (response.status === 400 || response.status === 422)) {
          const kwargsRefused = useKwargs && TEMPLATE_KWARGS_REFUSED.test(detail);
          const effortRefused = useReasoningEffort && REASONING_EFFORT_REFUSED.test(detail);
          const optionsRefused = usedStreamOptions && STREAM_OPTIONS_REFUSED.test(detail);
          const maxTokensRefused = !useMaxCompletionTokens && Boolean(request.maxTokens) && MAX_TOKENS_REFUSED.test(detail);
          const tempRefused = !omitTemperature && TEMPERATURE_REFUSED.test(detail);
          const continueFinalRefused =
            useContinueFinal && request.continueFinalMessage === true && CONTINUE_FINAL_REFUSED.test(detail);
          const logprobsRefused = useLogprobs && LOGPROBS_REFUSED.test(detail);
          const slotRefused =
            useSlotPinning && (request.idSlot !== undefined || request.cachePrompt !== undefined) && ID_SLOT_REFUSED.test(detail);
          if (
            kwargsRefused ||
            effortRefused ||
            optionsRefused ||
            maxTokensRefused ||
            tempRefused ||
            continueFinalRefused ||
            logprobsRefused ||
            slotRefused
          ) {
            paramAttempts += 1;
            if (kwargsRefused) {
              templateKwargsUnsupported.add(modelKey);
              useKwargs = false;
            }
            if (effortRefused) {
              reasoningEffortUnsupported.add(modelKey);
              useReasoningEffort = false;
            }
            if (optionsRefused) {
              streamOptionsUnsupported.add(modelKey);
              usedStreamOptions = false;
            }
            if (maxTokensRefused) {
              maxTokensUnsupported.add(modelKey);
              useMaxCompletionTokens = true;
            }
            if (tempRefused) {
              temperatureUnsupported.add(modelKey);
              omitTemperature = true;
            }
            if (continueFinalRefused) {
              continueFinalUnsupported.add(modelKey);
              useContinueFinal = false;
            }
            if (logprobsRefused) {
              if (hasRequestTools && /\bwith\s+tools\b|tools\s*\+\s*stream|\btools\b.*\bstream\b/i.test(detail)) {
                logprobsUnsupportedWithTools.add(modelKey);
              } else {
                logprobsUnsupported.add(modelKey);
              }
              useLogprobs = false;
            }
            if (slotRefused) {
              idSlotUnsupported.add(modelKey);
              useSlotPinning = false;
            }
            continue;
          }
        }
        break;
      }

      if (!response.ok || !response.body) {
        const detail = (errorDetail ?? "").slice(0, 400);
        const overflowSource = rawErrorDetail ?? detail;
        const isOverflow =
          (OVERFLOW_STATUS.has(response.status) || response.status === 409 || response.status === 503) &&
          CONTEXT_OVERFLOW_RE.test(overflowSource);
        const toolsRefused =
          !isOverflow &&
          request.tools.length > 0 &&
          TOOL_REFUSAL_STATUS.has(response.status) &&
          TOOLS_NOT_TAKEN.test(overflowSource);
        const isBusy409 =
          response.status === 409 &&
          !isOverflow &&
          !isNonRetryable409Body(overflowSource) &&
          (o.local === true || TRANSIENT_STREAM_ERROR_RE.test(overflowSource));
        const displayDetail = formatHttpErrorDetail(detail, overflowSource, isOverflow);
        yield {
          type: "error",
          message: `The model answered ${response.status}${displayDetail ? `: ${displayDetail}` : ""}`,
          retryable: !isOverflow && (isBusy409 || response.status === 408 || response.status === 429 || response.status >= 500),
          ...(isOverflow
            ? { code: "context-overflow" as const }
            : toolsRefused
              ? { code: "tools-unsupported" as const }
              : {}),
        };
        return;
      }
      const hdrCtxRaw = response.headers?.get?.("x-ancilla-context-length");
      const hdrSlotsRaw = response.headers?.get?.("x-ancilla-parallel-slots");
      const hdrCtx = hdrCtxRaw ? Number.parseInt(hdrCtxRaw, 10) : NaN;
      const hdrSlots = hdrSlotsRaw ? Number.parseInt(hdrSlotsRaw, 10) : NaN;
      if ((Number.isFinite(hdrCtx) && hdrCtx > 0) || (Number.isFinite(hdrSlots) && hdrSlots > 0)) {
        yield {
          type: "runtime_meta",
          ...(Number.isFinite(hdrCtx) && hdrCtx > 0 ? { contextLength: hdrCtx } : {}),
          ...(Number.isFinite(hdrSlots) && hdrSlots > 0 ? { parallelSlots: hdrSlots } : {}),
        };
      }
      const calls = new Map<number, { id: string; name: string; args: string }>();
      let finish: string | null = null;
      let usage: { inputTokens: number; outputTokens: number; cachedTokens?: number; reasoningTokens?: number } | null = null;
      let lastCacheN = 0;
      let emittedOutput = false;
      let retryPreOutputSse = false;
      const think = new ThinkTagFilter();
      const inlineFilter =
        request.tools.length > 0 ? new InlineToolCallFilter(new Set(request.tools.map((t) => t.name))) : null;
      try {
        for await (const line of iterateSseLines(response.body, attemptAbort, request.signal, streamStallMs, firstChunkTimeoutMs)) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "" || data === "[DONE]") continue;
          let json: {
            error?: string | { message?: string; type?: string; code?: unknown };
            choices?: Array<{
              delta?: {
                content?: string | null;
                reasoning_content?: string | null;
                reasoning?: string | null;
                tool_calls?: WireToolCall[];
              };
              logprobs?: {
                content?: Array<{
                  id?: number;
                  token?: string;
                  logprob?: number;
                  top_logprobs?: Array<{ id?: number; token?: string; logprob?: number }>;
                }>;
              } | null;
              finish_reason?: string | null;
            }>;
            timings?: { prompt_ms?: number; queue_ms?: number; wake_ms?: number; cache_n?: number };
            usage?: {
              prompt_tokens?: number;
              completion_tokens?: number;
              prompt_tokens_details?: { cached_tokens?: number };
              completion_tokens_details?: { reasoning_tokens?: number };
            };
          };
          try {
            json = JSON.parse(data);
          } catch {
            continue;
          }
          const rawErr = json.error;
          const errObj = typeof rawErr === "string" ? { message: rawErr } : rawErr;
          if (errObj?.message) {
            const errMsg = errObj.message;
            const retryable = isTransientStreamError(errObj, errMsg);
            if (retryable && !emittedOutput && calls.size === 0 && transientAttempt < retryDelays.length) {
              const waitMs = retryDelays[transientAttempt]!;
              transientAttempt += 1;
              if (!(await sleepWithAbort(waitMs, request.signal))) return;
              retryPreOutputSse = true;
              break;
            }
            yield {
              type: "error",
              message: `The model stopped answering: ${errMsg}`,
              retryable,
              ...(CONTEXT_OVERFLOW_RE.test(errMsg) ? { code: "context-overflow" as const } : {}),
            };
            return;
          }
          if (json.timings) {
            const finiteMs = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
            if (finiteMs(json.timings.cache_n)) {
              lastCacheN = Math.trunc(json.timings.cache_n!);
            }
            yield { type: "timing", ...(finiteMs(json.timings.prompt_ms) ? { promptMs: json.timings.prompt_ms! } : {}),
              ...(finiteMs(json.timings.queue_ms) ? { queueMs: json.timings.queue_ms! } : {}),
              ...(finiteMs(json.timings.wake_ms) ? { wakeMs: json.timings.wake_ms! } : {}) };
          }
          if (json.usage) {
            const cachedDetails =
              typeof json.usage.prompt_tokens_details?.cached_tokens === "number" && Number.isFinite(json.usage.prompt_tokens_details.cached_tokens)
                ? Math.max(0, Math.trunc(json.usage.prompt_tokens_details.cached_tokens))
                : 0;
            const cachedTokens = cachedDetails > 0 ? cachedDetails : lastCacheN;
            const reasoningTokens =
              typeof json.usage.completion_tokens_details?.reasoning_tokens === "number" && Number.isFinite(json.usage.completion_tokens_details.reasoning_tokens)
                ? Math.max(0, Math.trunc(json.usage.completion_tokens_details.reasoning_tokens))
                : 0;
            usage = {
              inputTokens: json.usage.prompt_tokens ?? 0,
              outputTokens: json.usage.completion_tokens ?? 0,
              ...(cachedTokens > 0 ? { cachedTokens } : {}),
              ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
            };
          }
          const choice = json.choices?.[0];
          if (!choice) continue;
          if (choice.logprobs && Array.isArray(choice.logprobs.content) && choice.logprobs.content.length > 0) {
            const parsedTokens: BrainTokenLogprob[] = [];
            for (const entry of choice.logprobs.content) {
              if (!entry || typeof entry.token !== "string" || typeof entry.logprob !== "number" || !Number.isFinite(entry.logprob)) {
                continue;
              }
              const topList = Array.isArray(entry.top_logprobs)
                ? entry.top_logprobs
                    .filter(
                      (t): t is { token: string; logprob: number; id?: number } =>
                        Boolean(t && typeof t.token === "string" && typeof t.logprob === "number" && Number.isFinite(t.logprob)),
                    )
                    .map((t) => ({
                      token: t.token,
                      logprob: t.logprob,
                      ...(typeof t.id === "number" ? { id: t.id } : {}),
                    }))
                : undefined;
              parsedTokens.push({
                token: entry.token,
                logprob: entry.logprob,
                ...(typeof entry.id === "number" ? { id: entry.id } : {}),
                ...(topList && topList.length > 0 ? { topLogprobs: topList } : {}),
              });
            }
            if (parsedTokens.length > 0) {
              yield { type: "logprobs", tokens: parsedTokens };
            }
          }
          const delta = choice.delta;
          const reasoningDelta = delta?.reasoning_content || delta?.reasoning;
          if (typeof reasoningDelta === "string" && reasoningDelta !== "") {
            emittedOutput = true;
            yield { type: "thought", delta: reasoningDelta };
          }
          if (delta?.content) {
            const { text: visible, thought } = think.pushWithThought(delta.content);
            if (thought !== "") {
              emittedOutput = true;
              yield { type: "thought", delta: thought };
            }
            if (visible !== "") {
              if (inlineFilter) {
                const filtered = inlineFilter.push(visible);
                if (filtered !== "") {
                  emittedOutput = true;
                  yield { type: "text", delta: filtered };
                }
              } else {
                emittedOutput = true;
                yield { type: "text", delta: visible };
              }
            }
          }
          for (const tc of delta?.tool_calls ?? []) {
            const i = tc.index ?? 0;
            const have = calls.get(i) ?? { id: "", name: "", args: "" };
            if (tc.id) have.id = tc.id;
            if (tc.function?.name) have.name += tc.function.name;
            if (tc.function?.arguments) have.args += tc.function.arguments;
            calls.set(i, have);
          }
          if (choice.finish_reason) finish = choice.finish_reason;
        }
      } catch (error) {
        if (request.signal.aborted) return;
        if (
          !(error instanceof StreamStallError) &&
          !emittedOutput &&
          calls.size === 0 &&
          transientAttempt < retryDelays.length &&
          isTransientNetworkError(error)
        ) {
          const waitMs = retryDelays[transientAttempt]!;
          transientAttempt += 1;
          if (!(await sleepWithAbort(waitMs, request.signal))) return;
          retryPreOutputSse = true;
        } else {
          const msg =
            error instanceof StreamStallError
              ? `The model stream stalled without sending data for ${error.timeoutMs}ms`
              : `The model stopped answering: ${error instanceof Error ? error.message : String(error)}`;
          yield { type: "error", message: msg, retryable: true };
          return;
        }
      }
      if (retryPreOutputSse) continue;
      if (request.signal.aborted) return;
      const tail = think.finishWithThought();
      if (tail.thought !== "") yield { type: "thought", delta: tail.thought };
      if (tail.text !== "") {
        if (inlineFilter) {
          const filtered = inlineFilter.push(tail.text);
          if (filtered !== "") yield { type: "text", delta: filtered };
        } else {
          yield { type: "text", delta: tail.text };
        }
      }
      const emittedCalls: ToolCall[] = [];
      for (const [, c] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
        if (c.name !== "") {
          emittedCalls.push({
            id: c.id || `call_${Math.random().toString(36).slice(2, 10)}`,
            name: c.name,
            arguments: c.args === "" ? "{}" : c.args,
          });
        }
      }
      if (inlineFilter) {
        const rest = inlineFilter.finish();
        if (rest.text !== "") yield { type: "text", delta: rest.text };
        if (emittedCalls.length === 0) {
          emittedCalls.push(...rest.calls);
        }
      }
      for (const call of emittedCalls) {
        yield { type: "tool", call };
      }
      if (usage) {
        if ((usage.cachedTokens ?? 0) === 0 && lastCacheN > 0) {
          usage = { ...usage, cachedTokens: lastCacheN };
        }
        yield { type: "usage", ...usage };
      }
      yield { type: "done", reason: emittedCalls.length > 0 ? "tool" : finish === "length" ? "length" : "stop" };
      return;
    }
  }

  private async *streamResponses(base: string, request: BrainRequest): AsyncGenerator<BrainEvent> {
    const o = this.options;
    const doFetch = o.fetchImpl ?? fetch;
    const { requestTimeoutMs, firstChunkTimeoutMs, streamStallMs } = resolveProviderTimeouts(request, o);
    const retryDelays = o.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    const instructions: string[] = [];
    const input: Record<string, unknown>[] = [];

    for (const m of request.messages) {
      if (m.role === "system") {
        if (m.content.trim() !== "") instructions.push(m.content);
      } else if (m.role === "user") {
        if (m.images && m.images.length > 0) {
          const content: Record<string, unknown>[] = [];
          if (m.content !== "") content.push({ type: "input_text", text: m.content });
          for (const img of m.images) {
            content.push({ type: "input_image", image_url: `data:${img.mediaType};base64,${img.base64Data}` });
          }
          input.push({ role: "user", content });
        } else {
          input.push({ role: "user", content: m.content });
        }
      } else if (m.role === "assistant") {
        if (m.content !== "") {
          input.push({ role: "assistant", content: [{ type: "output_text", text: m.content }] });
        }
        for (const tc of m.toolCalls ?? []) {
          input.push({
            type: "function_call",
            call_id: tc.id,
            name: tc.name,
            arguments: tc.arguments || "{}",
          });
        }
      } else if (m.role === "tool") {
        input.push({
          type: "function_call_output",
          call_id: m.toolCallId,
          output: formatToolContent(m),
        });
      }
    }

    const effectiveEffort =
      request.reasoningEffort !== undefined
        ? request.reasoningEffort
        : request.localReasoningEffort !== undefined
          ? request.localReasoningEffort
          : o.reasoningEffort ?? o.localReasoningEffort;
    const trimmedEffort = typeof effectiveEffort === "string" ? effectiveEffort.trim().toLowerCase() : "";

    const body: Record<string, unknown> = {
      model: o.model,
      input: input.length > 0 ? input : [{ role: "user", content: "Continue." }],
      stream: true,
      ...(instructions.length > 0 ? { instructions: instructions.join("\n\n") } : {}),
      ...(request.maxTokens ? { max_output_tokens: request.maxTokens } : {}),
      ...(trimmedEffort !== "" ? { reasoning: { effort: trimmedEffort === "max" ? "xhigh" : trimmedEffort } } : {}),
    };
    if (request.tools.length > 0) {
      body["tools"] = request.tools.map((t) => ({
        type: "function",
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
    }

    const fetched = await fetchSseWithTransientRetry({
      doFetch,
      url: `${base}/responses`,
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        ...(o.apiKey ? { authorization: `Bearer ${o.apiKey}` } : {}),
        ...(o.headers ?? {}),
      },
      bodyJson: JSON.stringify(body),
      outerSignal: request.signal,
      requestTimeoutMs,
      retryDelaysMs: retryDelays,
      hasTools: request.tools.length > 0,
      local: o.local === true,
    });
    if (!fetched.ok) {
      if (!fetched.aborted) yield fetched.errorEvent;
      return;
    }
    const { response, attemptAbort } = fetched;

    const calls = new Map<number, { id: string; name: string; args: string }>();
    let incomplete = false;
    let usage: { inputTokens: number; outputTokens: number; cachedTokens?: number; reasoningTokens?: number } | null = null;
    const think = new ThinkTagFilter();

    try {
      for await (const line of iterateSseLines(response.body!, attemptAbort, request.signal, streamStallMs, firstChunkTimeoutMs)) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "" || data === "[DONE]") continue;
          let evt: Record<string, unknown>;
          try {
            evt = JSON.parse(data) as Record<string, unknown>;
          } catch {
            continue;
          }
          const type = evt["type"];
          if (type === "response.output_text.delta" && typeof evt["delta"] === "string") {
            const { text: visible, thought } = think.pushWithThought(evt["delta"]);
            if (thought !== "") yield { type: "thought", delta: thought };
            if (visible !== "") yield { type: "text", delta: visible };
          } else if (
            (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") &&
            typeof evt["delta"] === "string" &&
            evt["delta"] !== ""
          ) {
            yield { type: "thought", delta: evt["delta"] };
          } else if (type === "response.output_item.added") {
            const idx = typeof evt["output_index"] === "number" ? evt["output_index"] : calls.size;
            const item = evt["item"] as { type?: string; call_id?: string; id?: string; name?: string; arguments?: string } | undefined;
            if (item?.type === "function_call") {
              calls.set(idx, {
                id: item.call_id ?? item.id ?? "",
                name: item.name ?? "",
                args: typeof item.arguments === "string" ? item.arguments : "",
              });
            }
          } else if (type === "response.function_call_arguments.delta" && typeof evt["delta"] === "string") {
            const idx = typeof evt["output_index"] === "number" ? evt["output_index"] : 0;
            const have = calls.get(idx);
            if (have) have.args += evt["delta"];
          } else if (type === "response.output_item.done") {
            const idx = typeof evt["output_index"] === "number" ? evt["output_index"] : calls.size;
            const item = evt["item"] as { type?: string; call_id?: string; id?: string; name?: string; arguments?: string } | undefined;
            if (item?.type === "function_call") {
              const have = calls.get(idx);
              calls.set(idx, {
                id: item.call_id ?? item.id ?? have?.id ?? "",
                name: item.name ?? have?.name ?? "",
                args: typeof item.arguments === "string" && item.arguments !== "" ? item.arguments : (have?.args ?? ""),
              });
            }
          } else if (type === "response.completed" || type === "response.incomplete") {
            const resp = evt["response"] as {
              status?: string;
              usage?: {
                input_tokens?: number;
                output_tokens?: number;
                input_tokens_details?: { cached_tokens?: number };
                output_tokens_details?: { reasoning_tokens?: number };
              };
            } | undefined;
            if (resp?.status === "incomplete" || type === "response.incomplete") {
              incomplete = true;
            }
            if (resp?.usage) {
              const cachedTokens =
                typeof resp.usage.input_tokens_details?.cached_tokens === "number" &&
                Number.isFinite(resp.usage.input_tokens_details.cached_tokens)
                  ? Math.max(0, Math.trunc(resp.usage.input_tokens_details.cached_tokens))
                  : 0;
              const reasoningTokens =
                typeof resp.usage.output_tokens_details?.reasoning_tokens === "number" &&
                Number.isFinite(resp.usage.output_tokens_details.reasoning_tokens)
                  ? Math.max(0, Math.trunc(resp.usage.output_tokens_details.reasoning_tokens))
                  : 0;
              usage = {
                inputTokens: resp.usage.input_tokens ?? 0,
                outputTokens: resp.usage.output_tokens ?? 0,
                ...(cachedTokens > 0 ? { cachedTokens } : {}),
                ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
              };
            }
          } else if (type === "response.failed" || type === "error") {
            const respErr = (evt["response"] as { error?: { message?: string; type?: string; code?: unknown } } | undefined)?.error;
            const directErr = evt["error"] as { message?: string; type?: string; code?: unknown } | undefined;
            const errObj = respErr ?? directErr;
            const msg = errObj?.message ?? (typeof evt["message"] === "string" ? evt["message"] : "stream error");
            yield {
              type: "error",
              message: `The model stopped answering: ${msg}`,
              retryable: isTransientStreamError(errObj, msg),
              ...(CONTEXT_OVERFLOW_RE.test(msg) ? { code: "context-overflow" as const } : {}),
            };
            return;
          }
      }
    } catch (error) {
      if (request.signal.aborted) return;
      const msg =
        error instanceof StreamStallError
          ? `The model stream stalled without sending data for ${error.timeoutMs}ms`
          : `The model stopped answering: ${error instanceof Error ? error.message : String(error)}`;
      yield {
        type: "error",
        message: msg,
        retryable: true,
      };
      return;
    }

    if (request.signal.aborted) return;
    const tail = think.finishWithThought();
    if (tail.thought !== "") yield { type: "thought", delta: tail.thought };
    if (tail.text !== "") yield { type: "text", delta: tail.text };
    for (const [, c] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
      if (c.name !== "") {
        yield {
          type: "tool",
          call: {
            id: c.id || `call_${Math.random().toString(36).slice(2, 10)}`,
            name: c.name,
            arguments: c.args === "" ? "{}" : c.args,
          },
        };
      }
    }
    if (usage) yield { type: "usage", ...usage };
    yield { type: "done", reason: calls.size > 0 ? "tool" : incomplete ? "length" : "stop" };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Any server that speaks the Messages API (`/v1/messages` with `x-api-key` and `anthropic-version`): Anthropic itself,
// local servers that expose `/v1/messages` (such as Ollama 0.14+), and compatible gateways.

export interface AnthropicOptions {
  baseUrl?: string;
  model: string;
  apiKey?: string | null;
  label?: string;
  local?: boolean;
  headers?: Record<string, string>;
  /** For tests. */
  fetchImpl?: typeof fetch;
  temperature?: number;
  defaultMaxTokens?: number;
  enableThinking?: boolean | null;
  reasoningEffort?: string | null;
  requestTimeoutMs?: number;
  firstChunkTimeoutMs?: number;
  streamStallMs?: number;
  retryDelaysMs?: readonly number[];
}

type AnthropicBlock =
  | { type: "text"; text: string; cache_control?: { type: "ephemeral" } }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string }; cache_control?: { type: "ephemeral" } }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown>; cache_control?: { type: "ephemeral" } }
  | { type: "tool_result"; tool_use_id: string; content: string; cache_control?: { type: "ephemeral" } };

function parseObjectArgs(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    /* keep an empty object when the stored JSON was malformed */
  }
  return {};
}

function anthropicMessages(messages: ChatMessage[]): { system: string | null; messages: Array<{ role: "user" | "assistant"; content: AnthropicBlock[] }> } {
  const systems: string[] = [];
  const out: Array<{ role: "user" | "assistant"; content: AnthropicBlock[] }> = [];
  const push = (role: "user" | "assistant", blocks: AnthropicBlock[]): void => {
    if (blocks.length === 0) return;
    const prev = out[out.length - 1];
    if (prev && prev.role === role) prev.content.push(...blocks);
    else out.push({ role, content: [...blocks] });
  };
  for (const m of messages) {
    if (m.role === "system") {
      if (m.content.trim() !== "") systems.push(m.content);
    } else if (m.role === "user") {
      const blocks: AnthropicBlock[] = [];
      for (const img of m.images ?? []) {
        blocks.push({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.base64Data } });
      }
      if (m.content !== "") blocks.push({ type: "text", text: m.content });
      push("user", blocks);
    } else if (m.role === "assistant") {
      const blocks: AnthropicBlock[] = [];
      if (m.content !== "") blocks.push({ type: "text", text: m.content });
      for (const tc of m.toolCalls ?? []) blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: parseObjectArgs(tc.arguments) });
      push("assistant", blocks);
    } else if (m.role === "tool") {
      push("user", [{ type: "tool_result", tool_use_id: m.toolCallId, content: formatToolContent(m) }]);
    }
  }
  if (out.length === 0 || out[0]?.role !== "user") out.unshift({ role: "user", content: [{ type: "text", text: "Continue." }] });
  return { system: systems.length > 0 ? systems.join("\n\n") : null, messages: out };
}

export class AnthropicProvider implements BrainProvider {
  readonly id: string;
  readonly label: string;
  readonly capabilities: BrainCapabilities;

  constructor(private readonly options: AnthropicOptions) {
    this.id = `anthropic:${options.model}`;
    this.label = options.label ?? options.model;
    this.capabilities = { tools: true, speculative: options.local === true, local: options.local === true };
  }

  async *stream(request: BrainRequest): AsyncGenerator<BrainEvent> {
    const o = this.options;
    const doFetch = o.fetchImpl ?? fetch;
    const base = normalizeAnthropicBaseUrl(o.baseUrl ?? "https://api.anthropic.com/v1");
    const { requestTimeoutMs, firstChunkTimeoutMs, streamStallMs } = resolveProviderTimeouts(request, o);
    const retryDelays = o.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    const shaped = anthropicMessages(request.messages);

    if (shaped.messages.length >= 3) {
      const penult = shaped.messages[shaped.messages.length - 2]!;
      if (penult.content.length > 0) {
        const lastIdx = penult.content.length - 1;
        penult.content[lastIdx] = { ...penult.content[lastIdx]!, cache_control: { type: "ephemeral" } };
      }
    }

    const effectiveEnableThinking =
      request.enableThinking !== undefined ? request.enableThinking : o.enableThinking;
    const effectiveEffort =
      request.reasoningEffort !== undefined
        ? request.reasoningEffort
        : request.localReasoningEffort !== undefined
          ? request.localReasoningEffort
          : o.reasoningEffort;
    const trimmedEffort = typeof effectiveEffort === "string" ? effectiveEffort.trim().toLowerCase() : "";
    const thinkingRequested =
      effectiveEnableThinking !== false &&
      trimmedEffort !== "none" &&
      (effectiveEnableThinking === true || trimmedEffort !== "");
    const maxTokens = request.maxTokens ?? o.defaultMaxTokens ?? (thinkingRequested ? 4096 : 1024);

    let thinkingBudget: number | null = null;
    if (effectiveEnableThinking !== false && trimmedEffort !== "none" && maxTokens > 1024) {
      if (trimmedEffort === "minimal") thinkingBudget = 1024;
      else if (trimmedEffort === "low") thinkingBudget = 2048;
      else if (trimmedEffort === "medium") thinkingBudget = 4096;
      else if (trimmedEffort === "high") thinkingBudget = 8192;
      else if (trimmedEffort === "xhigh" || trimmedEffort === "max" || trimmedEffort === "ultra") thinkingBudget = 16384;
      else if (effectiveEnableThinking === true) thinkingBudget = 4096;
    }

    const body: Record<string, unknown> = {
      model: o.model,
      messages: shaped.messages,
      max_tokens: maxTokens,
      stream: true,
      ...(thinkingBudget !== null
        ? { thinking: { type: "enabled", budget_tokens: Math.max(1024, Math.min(thinkingBudget, maxTokens - 1)) } }
        : { temperature: request.temperature ?? o.temperature ?? 0.7 }),
    };
    if (shaped.system) {
      body["system"] =
        shaped.system.length >= 1024
          ? [{ type: "text", text: shaped.system, cache_control: { type: "ephemeral" } }]
          : shaped.system;
    }
    if (request.tools.length > 0) {
      body["tools"] = request.tools.map((t, idx) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
        ...(request.tools.length >= 2 && idx === request.tools.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
      }));
    }

    const fetched = await fetchSseWithTransientRetry({
      doFetch,
      url: `${base}/messages`,
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        "anthropic-version": "2023-06-01",
        ...(o.apiKey ? { "x-api-key": o.apiKey } : {}),
        ...(o.headers ?? {}),
      },
      bodyJson: JSON.stringify(body),
      outerSignal: request.signal,
      requestTimeoutMs,
      retryDelaysMs: retryDelays,
      hasTools: request.tools.length > 0,
      local: o.local === true,
    });
    if (!fetched.ok) {
      if (!fetched.aborted) yield fetched.errorEvent;
      return;
    }
    const { response, attemptAbort } = fetched;

    const calls = new Map<number, { id: string; name: string; args: string }>();
    let stopReason: string | null = null;
    let uncachedInputTokens = 0;
    let cacheReadInputTokens = 0;
    let cacheCreationInputTokens = 0;
    let outputTokens = 0;
    let sawUsage = false;
    const think = new ThinkTagFilter();

    try {
      for await (const line of iterateSseLines(response.body!, attemptAbort, request.signal, streamStallMs, firstChunkTimeoutMs)) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "" || data === "[DONE]") continue;
          let evt: Record<string, unknown>;
          try {
            evt = JSON.parse(data) as Record<string, unknown>;
          } catch {
            continue;
          }
          const type = evt["type"];
          if (type === "message_start") {
            const msg = evt["message"] as {
              usage?: {
                input_tokens?: number;
                output_tokens?: number;
                cache_read_input_tokens?: number;
                cache_creation_input_tokens?: number;
              };
            } | undefined;
            if (msg?.usage) {
              uncachedInputTokens = msg.usage.input_tokens ?? uncachedInputTokens;
              if (typeof msg.usage.cache_read_input_tokens === "number") {
                cacheReadInputTokens = msg.usage.cache_read_input_tokens;
              }
              if (typeof msg.usage.cache_creation_input_tokens === "number") {
                cacheCreationInputTokens = msg.usage.cache_creation_input_tokens;
              }
              outputTokens = msg.usage.output_tokens ?? outputTokens;
              sawUsage = true;
            }
          } else if (type === "content_block_start") {
            const index = typeof evt["index"] === "number" ? evt["index"] : 0;
            const block = evt["content_block"] as { type?: string; id?: string; name?: string; text?: string } | undefined;
            if (block?.type === "tool_use") {
              calls.set(index, { id: block.id ?? "", name: block.name ?? "", args: "" });
            } else if (block?.type === "text" && block.text) {
              const visible = think.push(block.text);
              if (visible !== "") yield { type: "text", delta: visible };
            }
          } else if (type === "content_block_delta") {
            const index = typeof evt["index"] === "number" ? evt["index"] : 0;
            const delta = evt["delta"] as { type?: string; text?: string; thinking?: string; partial_json?: string } | undefined;
            if (delta?.type === "text_delta" && delta.text) {
              const { text: visible, thought } = think.pushWithThought(delta.text);
              if (thought !== "") yield { type: "thought", delta: thought };
              if (visible !== "") yield { type: "text", delta: visible };
            } else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking !== "") {
              yield { type: "thought", delta: delta.thinking };
            } else if (delta?.type === "input_json_delta" && delta.partial_json) {
              const have = calls.get(index);
              if (have) have.args += delta.partial_json;
            }
          } else if (type === "message_delta") {
            const delta = evt["delta"] as { stop_reason?: string | null } | undefined;
            if (delta?.stop_reason) stopReason = delta.stop_reason;
            const u = evt["usage"] as {
              input_tokens?: number;
              output_tokens?: number;
              cache_read_input_tokens?: number;
              cache_creation_input_tokens?: number;
            } | undefined;
            if (u) {
              if (typeof u.input_tokens === "number") uncachedInputTokens = u.input_tokens;
              if (typeof u.cache_read_input_tokens === "number") cacheReadInputTokens = u.cache_read_input_tokens;
              if (typeof u.cache_creation_input_tokens === "number") cacheCreationInputTokens = u.cache_creation_input_tokens;
              if (typeof u.output_tokens === "number") outputTokens = u.output_tokens;
              sawUsage = true;
            }
          } else if (type === "error") {
            const err = evt["error"] as { type?: string; message?: string; code?: unknown } | undefined;
            const errMsg = err?.message ?? "stream error";
            yield {
              type: "error",
              message: `The model stopped answering: ${errMsg}`,
              retryable: isTransientStreamError(err, errMsg),
              ...(CONTEXT_OVERFLOW_RE.test(errMsg) ? { code: "context-overflow" as const } : {}),
            };
            return;
          }
      }
    } catch (error) {
      if (request.signal.aborted) return;
      const msg =
        error instanceof StreamStallError
          ? `The model stream stalled without sending data for ${error.timeoutMs}ms`
          : `The model stopped answering: ${error instanceof Error ? error.message : String(error)}`;
      yield { type: "error", message: msg, retryable: true };
      return;
    }

    if (request.signal.aborted) return;
    const tail = think.finishWithThought();
    if (tail.thought !== "") yield { type: "thought", delta: tail.thought };
    if (tail.text !== "") yield { type: "text", delta: tail.text };
    for (const [, c] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
      if (c.name !== "") yield { type: "tool", call: { id: c.id || `toolu_${Math.random().toString(36).slice(2, 10)}`, name: c.name, arguments: c.args === "" ? "{}" : c.args } };
    }
    if (sawUsage) {
      const inputTokens = uncachedInputTokens + cacheReadInputTokens + cacheCreationInputTokens;
      yield {
        type: "usage",
        inputTokens,
        outputTokens,
        ...(cacheReadInputTokens > 0 ? { cachedTokens: cacheReadInputTokens } : {}),
      };
    }
    yield { type: "done", reason: calls.size > 0 || stopReason === "tool_use" ? "tool" : stopReason === "max_tokens" ? "length" : "stop" };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Any server that speaks the Google Generative Language REST API (`/v1beta/models/{model}:streamGenerateContent?alt=sse`
// with `x-goog-api-key`): Google AI Studio / Gemini API keys and compatible proxies.

export interface GoogleGenAiOptions {
  baseUrl?: string;
  model: string;
  apiKey?: string | null;
  label?: string;
  local?: boolean;
  headers?: Record<string, string>;
  /** For tests. */
  fetchImpl?: typeof fetch;
  temperature?: number;
  defaultMaxTokens?: number;
  enableThinking?: boolean | null;
  reasoningEffort?: string | null;
  requestTimeoutMs?: number;
  firstChunkTimeoutMs?: number;
  streamStallMs?: number;
  retryDelaysMs?: readonly number[];
}

type GeminiPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }
  | { functionCall: { name: string; args: Record<string, unknown> }; thoughtSignature?: string }
  | { functionResponse: { name: string; response: Record<string, unknown> } };

function geminiMessages(messages: ChatMessage[]): {
  systemInstruction: { parts: Array<{ text: string }> } | null;
  contents: Array<{ role: "user" | "model"; parts: GeminiPart[] }>;
} {
  const systems: string[] = [];
  const contents: Array<{ role: "user" | "model"; parts: GeminiPart[] }> = [];
  const push = (role: "user" | "model", parts: GeminiPart[]): void => {
    if (parts.length === 0) return;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) prev.parts.push(...parts);
    else contents.push({ role, parts: [...parts] });
  };
  for (const m of messages) {
    if (m.role === "system") {
      if (m.content.trim() !== "") systems.push(m.content);
    } else if (m.role === "user") {
      const parts: GeminiPart[] = [];
      for (const img of m.images ?? []) {
        parts.push({ inlineData: { mimeType: img.mediaType, data: img.base64Data } });
      }
      if (m.content !== "") parts.push({ text: m.content });
      push("user", parts);
    } else if (m.role === "assistant") {
      const parts: GeminiPart[] = [];
      if (m.content !== "") parts.push({ text: m.content });
      for (const tc of m.toolCalls ?? []) {
        parts.push({
          functionCall: { name: tc.name, args: parseObjectArgs(tc.arguments) },
          ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
        });
      }
      push("model", parts);
    } else if (m.role === "tool") {
      push("user", [{ functionResponse: { name: m.name, response: { output: formatToolContent(m) } } }]);
    }
  }
  if (contents.length === 0 || contents[0]?.role !== "user") {
    contents.unshift({ role: "user", parts: [{ text: "Continue." }] });
  }
  return {
    systemInstruction: systems.length > 0 ? { parts: [{ text: systems.join("\n\n") }] } : null,
    contents,
  };
}

export class GoogleGenAiProvider implements BrainProvider {
  readonly id: string;
  readonly label: string;
  readonly capabilities: BrainCapabilities;

  constructor(private readonly options: GoogleGenAiOptions) {
    this.id = `google:${options.model}`;
    this.label = options.label ?? options.model;
    this.capabilities = { tools: true, speculative: options.local === true, local: options.local === true };
  }

  async *stream(request: BrainRequest): AsyncGenerator<BrainEvent> {
    const o = this.options;
    const doFetch = o.fetchImpl ?? fetch;
    const base = normalizeGoogleBaseUrl(o.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta");
    const bareModel = o.model.replace(/^models\//, "");
    const modelPath = o.model.startsWith("models/") ? o.model : `models/${o.model}`;
    const { requestTimeoutMs, firstChunkTimeoutMs, streamStallMs } = resolveProviderTimeouts(request, o);
    const retryDelays = o.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    const shaped = geminiMessages(request.messages);

    const effectiveEnableThinking =
      request.enableThinking !== undefined ? request.enableThinking : o.enableThinking;
    const effectiveEffort =
      request.reasoningEffort !== undefined
        ? request.reasoningEffort
        : request.localReasoningEffort !== undefined
          ? request.localReasoningEffort
          : o.reasoningEffort;
    const trimmedEffort = typeof effectiveEffort === "string" ? effectiveEffort.trim().toLowerCase() : "";

    let thinkingConfig: Record<string, unknown> | undefined;
    if (/^gemini-3/i.test(bareModel)) {
      const isFlash = /flash/i.test(bareModel);
      if (effectiveEnableThinking === false || trimmedEffort === "none") {
        thinkingConfig = { thinkingLevel: isFlash ? "minimal" : "low" };
      } else if (trimmedEffort === "minimal") {
        thinkingConfig = { thinkingLevel: isFlash ? "minimal" : "low" };
      } else if (trimmedEffort === "low") {
        thinkingConfig = { thinkingLevel: "low" };
      } else if (trimmedEffort === "medium") {
        thinkingConfig = { thinkingLevel: isFlash ? "medium" : "high" };
      } else if (trimmedEffort === "high" || trimmedEffort === "xhigh" || trimmedEffort === "max" || trimmedEffort === "ultra") {
        thinkingConfig = { thinkingLevel: "high" };
      } else if (effectiveEnableThinking === true) {
        thinkingConfig = { thinkingLevel: isFlash ? "medium" : "high" };
      }
    } else if (/^gemini-2\.5/i.test(bareModel)) {
      const isPro = /pro/i.test(bareModel);
      if (effectiveEnableThinking === false || trimmedEffort === "none") {
        thinkingConfig = { thinkingBudget: isPro ? 128 : 0 };
      } else if (trimmedEffort === "minimal") {
        thinkingConfig = { thinkingBudget: 1024 };
      } else if (trimmedEffort === "low") {
        thinkingConfig = { thinkingBudget: 2048 };
      } else if (trimmedEffort === "medium") {
        thinkingConfig = { thinkingBudget: 8192 };
      } else if (trimmedEffort === "high") {
        thinkingConfig = { thinkingBudget: 16384 };
      } else if (trimmedEffort === "xhigh" || trimmedEffort === "max" || trimmedEffort === "ultra") {
        thinkingConfig = { thinkingBudget: 24576 };
      } else if (effectiveEnableThinking === true) {
        thinkingConfig = { thinkingBudget: 8192 };
      } else if (/^gemini-2\.5-flash/i.test(bareModel)) {
        thinkingConfig = { thinkingBudget: 0 };
      }
    }

    const body: Record<string, unknown> = {
      contents: shaped.contents,
      generationConfig: {
        temperature: request.temperature ?? o.temperature ?? 0.7,
        ...(request.maxTokens || o.defaultMaxTokens ? { maxOutputTokens: request.maxTokens ?? o.defaultMaxTokens } : {}),
        ...(thinkingConfig ? { thinkingConfig } : {}),
      },
    };
    if (shaped.systemInstruction) body["systemInstruction"] = shaped.systemInstruction;
    if (request.tools.length > 0) {
      body["tools"] = [
        {
          functionDeclarations: request.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
      ];
    }

    const fetched = await fetchSseWithTransientRetry({
      doFetch,
      url: `${base}/${modelPath}:streamGenerateContent?alt=sse`,
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        ...(o.apiKey ? { "x-goog-api-key": o.apiKey } : {}),
        ...(o.headers ?? {}),
      },
      bodyJson: JSON.stringify(body),
      outerSignal: request.signal,
      requestTimeoutMs,
      retryDelaysMs: retryDelays,
      hasTools: request.tools.length > 0,
      local: o.local === true,
    });
    if (!fetched.ok) {
      if (!fetched.aborted) yield fetched.errorEvent;
      return;
    }
    const { response, attemptAbort } = fetched;

    const calls: ToolCall[] = [];
    let finishReason: string | null = null;
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let reasoningTokens = 0;
    let sawUsage = false;
    const think = new ThinkTagFilter();
    let callIdx = 0;

    try {
      for await (const line of iterateSseLines(response.body!, attemptAbort, request.signal, streamStallMs, firstChunkTimeoutMs)) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "" || data === "[DONE]") continue;
          let evt: Record<string, unknown>;
          try {
            evt = JSON.parse(data) as Record<string, unknown>;
          } catch {
            continue;
          }
          const gemErr = evt["error"] as { message?: string; status?: string; code?: unknown } | undefined;
          if (gemErr?.message) {
            const errMsg = gemErr.message;
            yield {
              type: "error",
              message: `The model stopped answering: ${errMsg}`,
              retryable: isTransientStreamError({ message: errMsg, type: gemErr.status, code: gemErr.code }, errMsg),
              ...(CONTEXT_OVERFLOW_RE.test(errMsg) ? { code: "context-overflow" as const } : {}),
            };
            return;
          }
          const usageMeta = evt["usageMetadata"] as {
            promptTokenCount?: number;
            candidatesTokenCount?: number;
            cachedContentTokenCount?: number;
            thoughtsTokenCount?: number;
          } | undefined;
          if (usageMeta) {
            if (typeof usageMeta.promptTokenCount === "number") inputTokens = usageMeta.promptTokenCount;
            if (typeof usageMeta.candidatesTokenCount === "number") outputTokens = usageMeta.candidatesTokenCount;
            if (typeof usageMeta.cachedContentTokenCount === "number" && Number.isFinite(usageMeta.cachedContentTokenCount)) {
              cachedTokens = Math.max(0, Math.trunc(usageMeta.cachedContentTokenCount));
            }
            if (typeof usageMeta.thoughtsTokenCount === "number" && Number.isFinite(usageMeta.thoughtsTokenCount)) {
              reasoningTokens = Math.max(0, Math.trunc(usageMeta.thoughtsTokenCount));
            }
            sawUsage = true;
          }
          const candidates = Array.isArray(evt["candidates"]) ? evt["candidates"] : [];
          const first = candidates[0] as {
            content?: {
              parts?: Array<{
                text?: string;
                thought?: boolean;
                thoughtSignature?: string;
                functionCall?: { name?: string; args?: unknown };
              }>;
            };
            finishReason?: string;
          } | undefined;
          if (!first) continue;
          if (first.finishReason) finishReason = first.finishReason;
          for (const part of first.content?.parts ?? []) {
            if (part.thought === true) {
              if (typeof part.text === "string" && part.text !== "") {
                yield { type: "thought", delta: part.text };
              }
              continue;
            }
            if (typeof part.text === "string" && part.text !== "") {
              const { text: visible, thought } = think.pushWithThought(part.text);
              if (thought !== "") yield { type: "thought", delta: thought };
              if (visible !== "") yield { type: "text", delta: visible };
            } else if (part.functionCall?.name) {
              calls.push({
                id: `gcall_${++callIdx}_${Math.random().toString(36).slice(2, 8)}`,
                name: part.functionCall.name,
                arguments: JSON.stringify(part.functionCall.args ?? {}),
                ...(typeof part.thoughtSignature === "string" && part.thoughtSignature !== ""
                  ? { thoughtSignature: part.thoughtSignature }
                  : {}),
              });
            }
          }
      }
    } catch (error) {
      if (request.signal.aborted) return;
      const msg =
        error instanceof StreamStallError
          ? `The model stream stalled without sending data for ${error.timeoutMs}ms`
          : `The model stopped answering: ${error instanceof Error ? error.message : String(error)}`;
      yield {
        type: "error",
        message: msg,
        retryable: true,
      };
      return;
    }

    if (request.signal.aborted) return;
    const tail = think.finishWithThought();
    if (tail.thought !== "") yield { type: "thought", delta: tail.thought };
    if (tail.text !== "") yield { type: "text", delta: tail.text };
    for (const c of calls) {
      yield { type: "tool", call: c };
    }
    if (sawUsage) {
      yield {
        type: "usage",
        inputTokens,
        outputTokens,
        ...(cachedTokens > 0 ? { cachedTokens } : {}),
        ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
      };
    }
    yield {
      type: "done",
      reason: calls.length > 0 ? "tool" : finishReason === "MAX_TOKENS" ? "length" : "stop",
    };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Tools for a model that has none: a convention in the text.

const MARKER_OPEN = "[[";
const MARKER_CLOSE = "]]";

/** The instructions that teach a model without tool calling to ask for tools in its text. */
export function textToolInstructions(tools: readonly ToolSpec[]): string {
  if (tools.length === 0) return "";
  const lines = tools.map((t) => `- ${t.name}: ${t.description} Arguments: ${JSON.stringify(t.parameters)}`);
  return [
    "You can use tools. To use one, write it on a line of its own, at the end of your reply, as [[tool_name {\"argument\": \"value\"}]] and nothing else on that line.",
    "Never say that you will use a tool without writing the line. Never write the line inside a sentence. The line is not spoken aloud.",
    "Tools:",
    ...lines,
  ].join("\n");
}

function findMarkerClose(buffer: string): number {
  let inString = false;
  let escaped = false;
  let braceDepth = 0;
  for (let i = 0; i < buffer.length; i++) {
    const ch = buffer[i] as string;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      continue;
    }
    if (ch === "}") {
      if (braceDepth > 0) braceDepth -= 1;
      continue;
    }
    if (braceDepth === 0 && ch === "]" && buffer[i + 1] === "]") {
      return i;
    }
  }
  return -1;
}

/**
 * Finds the tool lines in a stream of text and takes them out, so that they are never spoken. `push` returns the text to
 * keep; `finish` returns what is left and the calls found. A marker that never closes, or does not parse, is dropped.
 */
export class TextToolFilter {
  private buffer = "";
  private inside = false;
  private readonly calls: ToolCall[] = [];
  private counter = 0;

  constructor(private readonly knownTools?: ReadonlySet<string>) {}

  push(delta: string): string {
    this.buffer += delta;
    let out = "";
    for (;;) {
      if (!this.inside) {
        const at = this.buffer.indexOf(MARKER_OPEN);
        if (at < 0) {
          // Hold back a trailing "[" that might be the start of a marker.
          const keep = this.buffer.endsWith("[") ? 1 : 0;
          out += this.buffer.slice(0, this.buffer.length - keep);
          this.buffer = this.buffer.slice(this.buffer.length - keep);
          return out;
        }
        out += this.buffer.slice(0, at);
        this.buffer = this.buffer.slice(at + MARKER_OPEN.length);
        this.inside = true;
      }
      const end = findMarkerClose(this.buffer);
      if (end < 0) {
        // If `knownTools` is provided and the opening word after `[[` cannot possibly be a known tool, flush as plain text.
        if (this.knownTools && this.buffer.length >= 2) {
          const headMatch = /^\s*([A-Za-z_][\w.-]{0,63})\s/.exec(this.buffer);
          if (headMatch && !this.knownTools.has(headMatch[1] as string)) {
            out += MARKER_OPEN;
            this.inside = false;
            continue;
          }
          if (/^\s*[^A-Za-z_\s]/.test(this.buffer)) {
            out += MARKER_OPEN;
            this.inside = false;
            continue;
          }
        }
        if (this.buffer.length > 2400 && this.knownTools) {
          const headMatch = /^\s*([A-Za-z_][\w.-]{0,63})\b/.exec(this.buffer);
          if (!headMatch || !this.knownTools.has(headMatch[1] as string)) {
            out += MARKER_OPEN + this.buffer;
            this.buffer = "";
            this.inside = false;
          }
        }
        return out;
      }
      const candidate = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + MARKER_CLOSE.length);
      this.inside = false;
      if (!this.take(candidate)) {
        if (this.knownTools) {
          out += `${MARKER_OPEN}${candidate}${MARKER_CLOSE}`;
        }
      }
    }
  }

  drainCalls(): ToolCall[] {
    return this.calls.splice(0);
  }

  finish(): { text: string; calls: ToolCall[] } {
    let text = "";
    if (!this.inside) {
      text = this.buffer;
    } else {
      const lastClose = this.buffer.lastIndexOf(MARKER_CLOSE);
      if (lastClose >= 0 && this.take(this.buffer.slice(0, lastClose))) {
        text = this.buffer.slice(lastClose + MARKER_CLOSE.length);
      } else if (this.knownTools) {
        const headMatch = /^\s*([A-Za-z_][\w.-]{0,63})\b/.exec(this.buffer);
        if (!headMatch || !this.knownTools.has(headMatch[1] as string)) {
          text = MARKER_OPEN + this.buffer;
        }
      }
    }
    this.buffer = "";
    this.inside = false;
    return { text, calls: this.calls.splice(0) };
  }

  private take(body: string): boolean {
    const m = /^\s*([A-Za-z_][\w.-]{0,63})\s*([\s\S]*)$/.exec(body);
    if (!m) return false;
    const name = m[1] as string;
    if (this.knownTools && !this.knownTools.has(name)) return false;
    const args = (m[2] ?? "").trim();
    let json = args === "" ? "{}" : args;
    try {
      JSON.parse(json);
    } catch {
      // Models often write the arguments as a script object: bare keys, and line breaks inside a string. Mended once, then given up on.
      const keyed = json.replace(/([{,]\s*)([A-Za-z_][\w-]*)\s*:/g, '$1"$2":');
      const mended = [keyed, keyed.replace(/\r?\n/g, "\\n")].find((candidate) => {
        try {
          JSON.parse(candidate);
          return true;
        } catch {
          return false;
        }
      });
      json = mended ?? "{}";
    }
    this.calls.push({ id: `text_${++this.counter}`, name, arguments: json });
    return true;
  }
}

/** Gives a provider that cannot call tools the ability to, through the convention above. */
export function withTextTools(inner: BrainProvider): BrainProvider {
  if (inner.capabilities.tools) return inner;
  return {
    id: inner.id,
    get label() {
      return inner.label;
    },
    capabilities: { ...inner.capabilities, tools: true },
    ...(inner.warm ? { warm: () => inner.warm!() } : {}),
    async *stream(request: BrainRequest): AsyncGenerator<BrainEvent> {
      const knownTools = new Set(request.tools.map((t) => t.name));
      const filter = new TextToolFilter(knownTools);
      const hint = textToolInstructions(request.tools);
      let messages = request.messages;
      if (hint !== "") {
        const sysIdx = request.messages.findIndex((m) => m.role === "system");
        messages =
          sysIdx >= 0
            ? request.messages.map((m, i) =>
                i === sysIdx ? { ...m, content: m.content !== "" ? `${m.content}\n\n${hint}` : hint } : m,
              )
            : [{ role: "system", content: hint }, ...request.messages];
      }
      let reason: "stop" | "tool" | "length" = "stop";
      let emittedTool = false;
      for await (const event of inner.stream({ ...request, tools: [], messages })) {
        if (event.type === "text") {
          const text = filter.push(event.delta);
          if (text !== "") yield { type: "text", delta: text };
          for (const call of filter.drainCalls()) {
            emittedTool = true;
            yield { type: "tool", call };
          }
        } else if (event.type === "done") {
          reason = event.reason;
        } else {
          yield event;
        }
      }
      const rest = filter.finish();
      if (rest.text !== "") yield { type: "text", delta: rest.text };
      for (const call of rest.calls) {
        emittedTool = true;
        yield { type: "tool", call };
      }
      yield { type: "done", reason: emittedTool ? "tool" : reason };
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Servers differ in whether they take tools: a model on this computer may not. A server that turns tools down is given
// them through text instead, once, and remembered for a while, so the call works rather than failing on its first tool.

export type ToolMode = "native" | "text";

export interface ToolModeProvider extends BrainProvider {
  /** How tools reach this model now: built in, or asked for in its text. */
  toolMode(): ToolMode;
  setToolMode(mode: ToolMode): void;
}

const TOOL_MODE_TTL_MS = 10 * 60_000;
const learnedToolModes = new Map<string, { mode: ToolMode; at: number }>();

/** For tests. */
export function forgetToolModes(): void {
  learnedToolModes.clear();
  streamOptionsUnsupported.clear();
  templateKwargsUnsupported.clear();
  reasoningEffortUnsupported.clear();
  maxTokensUnsupported.clear();
  temperatureUnsupported.clear();
  continueFinalUnsupported.clear();
  logprobsUnsupported.clear();
  logprobsUnsupportedWithTools.clear();
  responsesOnlyModels.clear();
}

/** `key` names the server and model, so what was learned about one is not applied to another. */
export function withToolFallback(inner: BrainProvider, options: { key: string; now?: () => number }): ToolModeProvider {
  const now = options.now ?? Date.now;
  const viaText = withTextTools({ id: inner.id, label: inner.label, capabilities: { ...inner.capabilities, tools: false }, stream: (request) => inner.stream(request) });
  const mode = (): ToolMode => {
    const learned = learnedToolModes.get(options.key);
    return learned && now() - learned.at < TOOL_MODE_TTL_MS ? learned.mode : "native";
  };
  const set = (next: ToolMode): void => {
    if (next === "text") learnedToolModes.set(options.key, { mode: next, at: now() });
    else learnedToolModes.delete(options.key);
  };
  return {
    id: inner.id,
    label: inner.label,
    capabilities: inner.capabilities,
    ...(inner.warm ? { warm: () => inner.warm!() } : {}),
    toolMode: mode,
    setToolMode: set,
    async *stream(request: BrainRequest): AsyncGenerator<BrainEvent> {
      if (request.tools.length === 0) return yield* inner.stream(request);
      if (mode() === "text") return yield* viaText.stream(request);
      let first = true;
      for await (const event of inner.stream(request)) {
        if (first && event.type === "error" && event.code === "tools-unsupported") {
          set("text");
          return yield* viaText.stream(request);
        }
        first = false;
        yield event;
      }
    },
  };
}

export const PING_TOOL: ToolSpec = { name: "ping", description: "Call this tool to answer. It takes no arguments.", parameters: { type: "object", properties: {} } };

/**
 * Finds out how a model takes tools: built in, through text, or not at all. It asks the way that is known first and then
 * the other, and leaves the working way in place for the calls that follow (and the known way when neither works).
 */
export async function probeToolMode(brain: ToolModeProvider, signal: AbortSignal, maxTokens = 64): Promise<ToolMode | "none"> {
  const called = async (): Promise<boolean> => {
    // A system message is there for the text convention to be written into.
    const messages: ChatMessage[] = [{ role: "system", content: "You are being tested." }, { role: "user", content: "Call the ping tool now." }];
    for await (const event of brain.stream({ messages, tools: [PING_TOOL], signal, maxTokens, temperature: 0 })) {
      if (event.type === "tool" && event.call.name === PING_TOOL.name) return true;
      if (event.type === "error") return false;
    }
    return false;
  };
  const known = brain.toolMode();
  if (await called()) return brain.toolMode();
  const other: ToolMode = brain.toolMode() === "native" ? "text" : "native";
  brain.setToolMode(other);
  if (await called()) return other;
  brain.setToolMode(known);
  return "none";
}
