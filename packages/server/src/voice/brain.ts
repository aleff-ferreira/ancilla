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
  | { role: "assistant"; content: string; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string; spokenNarration?: string };

export type BrainEvent =
  | { type: "text"; delta: string }
  | { type: "thought"; delta: string }
  | { type: "tool"; call: ToolCall }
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
  enableThinking?: boolean;
  localReasoningEffort?: string | null;
  baseUrl: string;
  model: string;
  apiKey?: string | null;
  label?: string;
  local?: boolean;
  headers?: Record<string, string>;
  /** For tests. */
  fetchImpl?: typeof fetch;
  temperature?: number;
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
const RESPONSES_ONLY_REFUSED = /v1\/responses|only\s+supported\s+in\s+[^\n]*responses|not\s+supported\s+in\s+[^\n]*chat\/completions/i;
export const CONTEXT_OVERFLOW_RE =
  /exceeds?\s+the\s+(?:available\s+)?context\s+(?:size|length|window)|exceed_context_size|maximum\s+context\s+(?:length|window|tokens)|context[_\s-]length[_\s-]?exceeded|max_model_len|\bn_ctx\b|prompt\s+is\s+too\s+long|exceeds?\s+the\s+maximum\s+(?:number\s+of\s+)?tokens|too\s+many\s+(?:input\s+)?tokens|input\s+tokens?[^.\n]{0,40}exceed|requested\s+\d[\d,]*\s+tokens\s+(?:in\s+the\s+messages|exceed)/i;
const TOOL_REFUSAL_STATUS = new Set([400, 404, 422, 500, 501]);
const OVERFLOW_STATUS = new Set([400, 413, 422]);
const streamOptionsUnsupported = new Set<string>();
const templateKwargsUnsupported = new Set<string>();
const reasoningEffortUnsupported = new Set<string>();
const maxTokensUnsupported = new Set<string>();
const temperatureUnsupported = new Set<string>();
const responsesOnlyModels = new Set<string>();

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
  let inString = false;
  let escaped = false;
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]!;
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

/**
 * Repairs near-valid JSON arguments commonly emitted by local open-weight models
 * (double-encoded JSON strings, markdown code fences, trailing commas, unquoted JS keys,
 * and literal newlines inside strings). Returns the original string intact when valid or unrecoverable.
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
  };

  pushVariant(base);
  const quotedKeys = base.replace(/([{,]\s*)([A-Za-z_][\w-]*)\s*:/g, '$1"$2":');
  pushVariant(quotedKeys);
  pushVariant(escapeRawControlCharsInStrings(base));
  pushVariant(escapeRawControlCharsInStrings(quotedKeys));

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

/**
 * Extracts inline `<tool_call>` JSON or `<function=NAME><parameter=KEY>` blocks emitted into
 * visible text by local open-weight models when structured `tool_calls` deltas are absent.
 */
export function extractInlineToolCalls(
  text: string,
  knownTools: ReadonlySet<string>,
): { cleanedText: string; calls: ToolCall[] } {
  if (!text.includes("<tool_call>")) {
    return { cleanedText: text, calls: [] };
  }
  const calls: ToolCall[] = [];
  let counter = 0;

  const cleaned = text.replace(/<tool_call>([\s\S]*?)<\/tool_call>/gi, (fullMatch, innerRaw: string) => {
    const inner = innerRaw.trim();
    const fnMatch = /^<function=([A-Za-z_][\w.-]*)>([\s\S]*?)<\/function>$/i.exec(inner);
    if (fnMatch) {
      const name = fnMatch[1]!.trim();
      if (!knownTools.has(name)) {
        return fullMatch;
      }
      const argsObj: Record<string, unknown> = {};
      const fnBody = fnMatch[2] ?? "";
      for (const paramMatch of fnBody.matchAll(/<parameter=([A-Za-z_][\w.-]*)>([\s\S]*?)<\/parameter>/gi)) {
        const key = paramMatch[1]!.trim();
        argsObj[key] = parseXmlParamValue(paramMatch[2] ?? "");
      }
      calls.push({
        id: `inline_${++counter}`,
        name,
        arguments: JSON.stringify(argsObj),
      });
      return "";
    }

    const repaired = repairToolCallArguments(inner);
    if (repaired.parsed) {
      const name = typeof repaired.parsed["name"] === "string" ? repaired.parsed["name"].trim() : "";
      if (!name || !knownTools.has(name)) {
        return fullMatch;
      }
      const rawArgs = repaired.parsed["arguments"] ?? repaired.parsed["parameters"] ?? {};
      let argJson = "{}";
      if (typeof rawArgs === "string") {
        const checked = repairToolCallArguments(rawArgs);
        argJson = checked.parsed ? JSON.stringify(checked.parsed) : checked.json;
      } else if (typeof rawArgs === "object" && rawArgs !== null && !Array.isArray(rawArgs)) {
        argJson = JSON.stringify(rawArgs);
      }
      calls.push({
        id: `inline_${++counter}`,
        name,
        arguments: argJson,
      });
      return "";
    }
    return fullMatch;
  });

  if (calls.length === 0) {
    return { cleanedText: text, calls: [] };
  }
  return {
    cleanedText: cleaned.replace(/\n{3,}/g, "\n\n").trim(),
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
export class ThinkTagFilter {
  private buffer = "";
  private thinking = false;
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
      if (this.thinking) {
        const close = this.buffer.toLowerCase().indexOf("</think>");
        if (close < 0) {
          // Keep only a possible partial `</think>` tail.
          const tail = partialTagTail(this.buffer, "</think>");
          const emitLen = this.buffer.length - tail.length;
          if (emitLen > 0) thought += this.buffer.slice(0, emitLen);
          this.buffer = tail;
          return { text, thought };
        }
        if (close > 0) thought += this.buffer.slice(0, close);
        this.buffer = this.buffer.slice(close + "</think>".length);
        this.thinking = false;
        this.trimLeading = true;
      }
      if (this.trimLeading) {
        this.buffer = this.buffer.replace(/^\s+/, "");
        if (this.buffer === "") return { text, thought };
        this.trimLeading = false;
      }
      const open = this.buffer.toLowerCase().indexOf("<think>");
      if (open < 0) {
        const tail = partialTagTail(this.buffer, "<think>");
        const emitLen = this.buffer.length - tail.length;
        if (emitLen > 0) {
          text += this.buffer.slice(0, emitLen);
          this.buffer = tail;
        }
        return { text, thought };
      }
      if (open > 0) text += this.buffer.slice(0, open);
      this.buffer = this.buffer.slice(open + "<think>".length);
      this.thinking = true;
    }
  }

  finish(): string {
    return this.finishWithThought().text;
  }

  finishWithThought(): { text: string; thought: string } {
    const text = this.thinking ? "" : this.trimLeading ? this.buffer.replace(/^\s+/, "") : this.buffer;
    const thought = this.thinking ? this.buffer : "";
    this.buffer = "";
    this.thinking = false;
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

function wireMessages(messages: ChatMessage[]): unknown[] {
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
      case "assistant":
        return m.toolCalls && m.toolCalls.length > 0
          ? { role: "assistant", content: m.content === "" ? null : m.content, tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } })) }
          : { role: "assistant", content: m.content };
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
    const initialModelKey = `${base}|${o.model}`;

    if (responsesOnlyModels.has(initialModelKey) || (isOpenAiHost && /^(gpt-5\.3-codex|codex-mini)/i.test(bareModel))) {
      yield* this.streamResponses(base, request);
      return;
    }

    // A model of this computer that thinks first (Qwen3.5 does) is told not to: a voice that thinks for seconds is no voice. A server that does not know the field ignores it, and one that refuses it is not sent it again.
    let useKwargs = o.local === true && !templateKwargsUnsupported.has(base);
    let useReasoningEffort =
      o.local === true && typeof o.localReasoningEffort === "string" && o.localReasoningEffort.trim() !== "" && !reasoningEffortUnsupported.has(base);
    let usedStreamOptions = !streamOptionsUnsupported.has(base);
    let useMaxCompletionTokens = isOpenAiReasoningOrGpt5 || maxTokensUnsupported.has(initialModelKey);
    let omitTemperature =
      ((o.local === true || isOpenAiReasoningOrGpt5) && request.temperature === undefined && o.temperature === undefined) ||
      temperatureUnsupported.has(initialModelKey);

    const send = async (): Promise<Response> => {
      const body: Record<string, unknown> = {
        model: o.model,
        messages: wireMessages(request.messages),
        stream: true,
        ...(usedStreamOptions ? { stream_options: { include_usage: true } } : {}),
        ...(useKwargs ? { chat_template_kwargs: o.model === "ancilla-inkling"
          ? { reasoning_effort: o.localReasoningEffort ?? "minimal" }
          : { enable_thinking: o.model === "ancilla-qwen38-nariq-25"
              ? !!o.localReasoningEffort && !["none", "minimal"].includes(o.localReasoningEffort)
              : o.enableThinking ?? false } } : {}),
        ...(useReasoningEffort && o.localReasoningEffort ? { reasoning_effort: o.localReasoningEffort } : {}),
        ...(!omitTemperature ? { temperature: request.temperature ?? o.temperature ?? 0.7 } : {}),
      };
      if (request.maxTokens) {
        body[useMaxCompletionTokens ? "max_completion_tokens" : "max_tokens"] = request.maxTokens;
      }
      if (request.tools.length > 0) {
        body["tools"] = request.tools.map((t) => ({
          type: "function",
          function: { name: t.name, description: t.description, parameters: t.parameters },
        }));
      }
      return doFetch(`${base}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          ...(o.apiKey ? { authorization: `Bearer ${o.apiKey}` } : {}),
          ...(o.headers ?? {}),
        },
        body: JSON.stringify(body),
        signal: request.signal,
      });
    };

    let response: Response;
    let errorDetail: string | null = null;
    for (let attempt = 0; ; attempt += 1) {
      try {
        response = await send();
      } catch (error) {
        if (request.signal.aborted) return;
        yield {
          type: "error",
          message: `The model could not be reached: ${error instanceof Error ? error.message : String(error)}`,
          retryable: true,
        };
        return;
      }

      if (response.ok && response.body) {
        errorDetail = null;
        break;
      }

      let detail = "";
      try {
        detail = (await response.text()).slice(0, 500);
      } catch {
        /* the body is only for the message */
      }
      errorDetail = detail;

      const modelKey = `${base}|${o.model}`;
      if (
        (response.status === 400 || response.status === 404 || response.status === 422) &&
        RESPONSES_ONLY_REFUSED.test(detail)
      ) {
        responsesOnlyModels.add(modelKey);
        yield* this.streamResponses(base, request);
        return;
      }

      if (attempt < 4 && response.status === 404 && !o.local && !/\/v\d+[a-z0-9-]*$/i.test(base)) {
        base = `${base}/v1`;
        continue;
      }

      if (attempt < 4 && (response.status === 400 || response.status === 422)) {
        const kwargsRefused = useKwargs && TEMPLATE_KWARGS_REFUSED.test(detail);
        const effortRefused = useReasoningEffort && REASONING_EFFORT_REFUSED.test(detail);
        const optionsRefused = usedStreamOptions && STREAM_OPTIONS_REFUSED.test(detail);
        const maxTokensRefused = !useMaxCompletionTokens && Boolean(request.maxTokens) && MAX_TOKENS_REFUSED.test(detail);
        const tempRefused = !omitTemperature && TEMPERATURE_REFUSED.test(detail);
        if (kwargsRefused || effortRefused || optionsRefused || maxTokensRefused || tempRefused) {
          if (kwargsRefused) {
            templateKwargsUnsupported.add(base);
            useKwargs = false;
          }
          if (effortRefused) {
            reasoningEffortUnsupported.add(base);
            useReasoningEffort = false;
          }
          if (optionsRefused) {
            streamOptionsUnsupported.add(base);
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
          continue;
        }
      }
      break;
    }

    if (!response.ok || !response.body) {
      const detail = (errorDetail ?? "").slice(0, 400);
      const isOverflow = OVERFLOW_STATUS.has(response.status) && CONTEXT_OVERFLOW_RE.test(detail);
      const toolsRefused =
        !isOverflow &&
        request.tools.length > 0 &&
        TOOL_REFUSAL_STATUS.has(response.status) &&
        TOOLS_NOT_TAKEN.test(detail);
      yield {
        type: "error",
        message: `The model answered ${response.status}${detail ? `: ${detail}` : ""}`,
        retryable: !isOverflow && (response.status === 408 || response.status === 429 || response.status >= 500),
        ...(isOverflow
          ? { code: "context-overflow" as const }
          : toolsRefused
            ? { code: "tools-unsupported" as const }
            : {}),
      };
      return;
    }
    const calls = new Map<number, { id: string; name: string; args: string }>();
    let finish: string | null = null;
    let usage: { inputTokens: number; outputTokens: number; cachedTokens?: number; reasoningTokens?: number } | null = null;
    let lastCacheN = 0;
    let accumulatedText = "";
    const think = new ThinkTagFilter();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "" || data === "[DONE]") continue;
          let json: {
            error?: { message?: string };
            choices?: Array<{
              delta?: {
                content?: string | null;
                reasoning_content?: string | null;
                reasoning?: string | null;
                tool_calls?: WireToolCall[];
              };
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
          if (json.error?.message) {
            const errMsg = json.error.message;
            yield {
              type: "error",
              message: `The model stopped answering: ${errMsg}`,
              retryable: false,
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
          const delta = choice.delta;
          const reasoningDelta = delta?.reasoning_content || delta?.reasoning;
          if (typeof reasoningDelta === "string" && reasoningDelta !== "") {
            yield { type: "thought", delta: reasoningDelta };
          }
          if (delta?.content) {
            const { text: visible, thought } = think.pushWithThought(delta.content);
            if (thought !== "") yield { type: "thought", delta: thought };
            if (visible !== "") {
              if (request.tools.length > 0) accumulatedText += visible;
              yield { type: "text", delta: visible };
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
      }
    } catch (error) {
      if (request.signal.aborted) return;
      yield { type: "error", message: `The model stopped answering: ${error instanceof Error ? error.message : String(error)}`, retryable: true };
      return;
    }
    if (request.signal.aborted) return;
    const tail = think.finishWithThought();
    if (tail.thought !== "") yield { type: "thought", delta: tail.thought };
    if (tail.text !== "") {
      if (request.tools.length > 0) accumulatedText += tail.text;
      yield { type: "text", delta: tail.text };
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
    if (emittedCalls.length === 0 && request.tools.length > 0 && accumulatedText.includes("<tool_call>")) {
      const recovered = extractInlineToolCalls(accumulatedText, new Set(request.tools.map((t) => t.name)));
      emittedCalls.push(...recovered.calls);
    }
    for (const call of emittedCalls) {
      yield { type: "tool", call };
    }
    if (usage) yield { type: "usage", ...usage };
    yield { type: "done", reason: emittedCalls.length > 0 ? "tool" : finish === "length" ? "length" : "stop" };
  }

  private async *streamResponses(base: string, request: BrainRequest): AsyncGenerator<BrainEvent> {
    const o = this.options;
    const doFetch = o.fetchImpl ?? fetch;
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

    const body: Record<string, unknown> = {
      model: o.model,
      input: input.length > 0 ? input : [{ role: "user", content: "Continue." }],
      stream: true,
      ...(instructions.length > 0 ? { instructions: instructions.join("\n\n") } : {}),
      ...(request.maxTokens ? { max_output_tokens: request.maxTokens } : {}),
    };
    if (request.tools.length > 0) {
      body["tools"] = request.tools.map((t) => ({
        type: "function",
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
    }

    let response: Response;
    try {
      response = await doFetch(`${base}/responses`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          ...(o.apiKey ? { authorization: `Bearer ${o.apiKey}` } : {}),
          ...(o.headers ?? {}),
        },
        body: JSON.stringify(body),
        signal: request.signal,
      });
    } catch (error) {
      if (request.signal.aborted) return;
      yield {
        type: "error",
        message: `The model could not be reached: ${error instanceof Error ? error.message : String(error)}`,
        retryable: true,
      };
      return;
    }

    if (!response.ok || !response.body) {
      let detail = "";
      try {
        detail = (await response.text()).slice(0, 400);
      } catch {
        /* the body is only for the message */
      }
      const isOverflow = OVERFLOW_STATUS.has(response.status) && CONTEXT_OVERFLOW_RE.test(detail);
      const toolsRefused =
        !isOverflow &&
        request.tools.length > 0 &&
        TOOL_REFUSAL_STATUS.has(response.status) &&
        TOOLS_NOT_TAKEN.test(detail);
      yield {
        type: "error",
        message: `The model answered ${response.status}${detail ? `: ${detail}` : ""}`,
        retryable: !isOverflow && (response.status === 408 || response.status === 429 || response.status >= 500),
        ...(isOverflow
          ? { code: "context-overflow" as const }
          : toolsRefused
            ? { code: "tools-unsupported" as const }
            : {}),
      };
      return;
    }

    const calls = new Map<number, { id: string; name: string; args: string }>();
    let incomplete = false;
    let usage: { inputTokens: number; outputTokens: number } | null = null;
    const think = new ThinkTagFilter();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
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
              usage?: { input_tokens?: number; output_tokens?: number };
            } | undefined;
            if (resp?.status === "incomplete" || type === "response.incomplete") {
              incomplete = true;
            }
            if (resp?.usage) {
              usage = {
                inputTokens: resp.usage.input_tokens ?? 0,
                outputTokens: resp.usage.output_tokens ?? 0,
              };
            }
          } else if (type === "response.failed" || type === "error") {
            const respErr = (evt["response"] as { error?: { message?: string } } | undefined)?.error;
            const directErr = evt["error"] as { message?: string } | undefined;
            const msg = respErr?.message ?? directErr?.message ?? (typeof evt["message"] === "string" ? evt["message"] : "stream error");
            yield {
              type: "error",
              message: `The model stopped answering: ${msg}`,
              retryable: false,
              ...(CONTEXT_OVERFLOW_RE.test(msg) ? { code: "context-overflow" as const } : {}),
            };
            return;
          }
        }
      }
    } catch (error) {
      if (request.signal.aborted) return;
      yield {
        type: "error",
        message: `The model stopped answering: ${error instanceof Error ? error.message : String(error)}`,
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
}

type AnthropicBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string };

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
    const shaped = anthropicMessages(request.messages);
    const body: Record<string, unknown> = {
      model: o.model,
      messages: shaped.messages,
      max_tokens: request.maxTokens ?? o.defaultMaxTokens ?? 1024,
      stream: true,
      temperature: request.temperature ?? o.temperature ?? 0.7,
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

    let response: Response;
    try {
      response = await doFetch(`${base}/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          "anthropic-version": "2023-06-01",
          ...(o.apiKey ? { "x-api-key": o.apiKey } : {}),
          ...(o.headers ?? {}),
        },
        body: JSON.stringify(body),
        signal: request.signal,
      });
    } catch (error) {
      if (request.signal.aborted) return;
      yield { type: "error", message: `The model could not be reached: ${error instanceof Error ? error.message : String(error)}`, retryable: true };
      return;
    }

    if (!response.ok || !response.body) {
      let detail = "";
      try {
        detail = (await response.text()).slice(0, 400);
      } catch {
        /* the body is only for the message */
      }
      const isOverflow = OVERFLOW_STATUS.has(response.status) && CONTEXT_OVERFLOW_RE.test(detail);
      const toolsRefused =
        !isOverflow &&
        request.tools.length > 0 &&
        TOOL_REFUSAL_STATUS.has(response.status) &&
        TOOLS_NOT_TAKEN.test(detail);
      yield {
        type: "error",
        message: `The model answered ${response.status}${detail ? `: ${detail}` : ""}`,
        retryable: !isOverflow && (response.status === 408 || response.status === 429 || response.status >= 500),
        ...(isOverflow
          ? { code: "context-overflow" as const }
          : toolsRefused
            ? { code: "tools-unsupported" as const }
            : {}),
      };
      return;
    }

    const calls = new Map<number, { id: string; name: string; args: string }>();
    let stopReason: string | null = null;
    let inputTokens = 0;
    let outputTokens = 0;
    let sawUsage = false;
    const think = new ThinkTagFilter();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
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
            const msg = evt["message"] as { usage?: { input_tokens?: number; output_tokens?: number } } | undefined;
            if (msg?.usage) {
              inputTokens = msg.usage.input_tokens ?? inputTokens;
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
            const u = evt["usage"] as { input_tokens?: number; output_tokens?: number } | undefined;
            if (u) {
              if (typeof u.input_tokens === "number") inputTokens = u.input_tokens;
              if (typeof u.output_tokens === "number") outputTokens = u.output_tokens;
              sawUsage = true;
            }
          } else if (type === "error") {
            const err = evt["error"] as { type?: string; message?: string } | undefined;
            const errMsg = err?.message ?? "stream error";
            yield {
              type: "error",
              message: `The model stopped answering: ${errMsg}`,
              retryable: err?.type === "overloaded_error" || err?.type === "rate_limit_error",
              ...(CONTEXT_OVERFLOW_RE.test(errMsg) ? { code: "context-overflow" as const } : {}),
            };
            return;
          }
        }
      }
    } catch (error) {
      if (request.signal.aborted) return;
      yield { type: "error", message: `The model stopped answering: ${error instanceof Error ? error.message : String(error)}`, retryable: true };
      return;
    }

    if (request.signal.aborted) return;
    const tail = think.finishWithThought();
    if (tail.thought !== "") yield { type: "thought", delta: tail.thought };
    if (tail.text !== "") yield { type: "text", delta: tail.text };
    for (const [, c] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
      if (c.name !== "") yield { type: "tool", call: { id: c.id || `toolu_${Math.random().toString(36).slice(2, 10)}`, name: c.name, arguments: c.args === "" ? "{}" : c.args } };
    }
    if (sawUsage) yield { type: "usage", inputTokens, outputTokens };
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
    const shaped = geminiMessages(request.messages);

    const body: Record<string, unknown> = {
      contents: shaped.contents,
      generationConfig: {
        temperature: request.temperature ?? o.temperature ?? 0.7,
        ...(request.maxTokens || o.defaultMaxTokens ? { maxOutputTokens: request.maxTokens ?? o.defaultMaxTokens } : {}),
        ...(/^gemini-2\.5-flash/i.test(bareModel) ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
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

    let response: Response;
    try {
      response = await doFetch(`${base}/${modelPath}:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          ...(o.apiKey ? { "x-goog-api-key": o.apiKey } : {}),
          ...(o.headers ?? {}),
        },
        body: JSON.stringify(body),
        signal: request.signal,
      });
    } catch (error) {
      if (request.signal.aborted) return;
      yield {
        type: "error",
        message: `The model could not be reached: ${error instanceof Error ? error.message : String(error)}`,
        retryable: true,
      };
      return;
    }

    if (!response.ok || !response.body) {
      let detail = "";
      try {
        detail = (await response.text()).slice(0, 400);
      } catch {
        /* the body is only for the message */
      }
      const isOverflow = OVERFLOW_STATUS.has(response.status) && CONTEXT_OVERFLOW_RE.test(detail);
      const toolsRefused =
        !isOverflow &&
        request.tools.length > 0 &&
        TOOL_REFUSAL_STATUS.has(response.status) &&
        TOOLS_NOT_TAKEN.test(detail);
      yield {
        type: "error",
        message: `The model answered ${response.status}${detail ? `: ${detail}` : ""}`,
        retryable: !isOverflow && (response.status === 408 || response.status === 429 || response.status >= 500),
        ...(isOverflow
          ? { code: "context-overflow" as const }
          : toolsRefused
            ? { code: "tools-unsupported" as const }
            : {}),
      };
      return;
    }

    const calls: ToolCall[] = [];
    let finishReason: string | null = null;
    let inputTokens = 0;
    let outputTokens = 0;
    let sawUsage = false;
    const think = new ThinkTagFilter();
    const decoder = new TextDecoder();
    let buffer = "";
    let callIdx = 0;

    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "" || data === "[DONE]") continue;
          let evt: Record<string, unknown>;
          try {
            evt = JSON.parse(data) as Record<string, unknown>;
          } catch {
            continue;
          }
          const usageMeta = evt["usageMetadata"] as { promptTokenCount?: number; candidatesTokenCount?: number } | undefined;
          if (usageMeta) {
            if (typeof usageMeta.promptTokenCount === "number") inputTokens = usageMeta.promptTokenCount;
            if (typeof usageMeta.candidatesTokenCount === "number") outputTokens = usageMeta.candidatesTokenCount;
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
      }
    } catch (error) {
      if (request.signal.aborted) return;
      yield {
        type: "error",
        message: `The model stopped answering: ${error instanceof Error ? error.message : String(error)}`,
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
    if (sawUsage) yield { type: "usage", inputTokens, outputTokens };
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
      const messages = request.messages.map((m, i) => (i === 0 && m.role === "system" && hint !== "" ? { ...m, content: `${m.content}\n\n${hint}` } : m));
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
