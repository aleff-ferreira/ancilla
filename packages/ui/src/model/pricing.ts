/**
 * Pricing rates and cost calculation across AI models and providers.
 * Translates token usage metrics into currency representations.
 */

export interface TokenPrice {
  input: number;
  output: number;
  cached: number;
  currency: string;
}

const DEFAULT_CURRENCY = "USD";

export const NO_PRICE_REASON = "Meta publishes no price for this model";
export const LOCAL_MODEL_PRICE_REASON = "Local model ($0 API cost)";
export const GENERIC_NO_PRICE_REASON = "No published API price for this model";

const SPARK_PREFIX = "muse-spark-";

/** Base catalog rates per million tokens. */
const BASE_RATES: Record<string, TokenPrice> = {
  "muse-spark-1.1": { input: 1.25, output: 4.25, cached: 0.15, currency: DEFAULT_CURRENCY },
  "muse-spark-1.2": { input: 1.25, output: 4.25, cached: 0.15, currency: DEFAULT_CURRENCY },
  "muse-spark-1.3": { input: 1.25, output: 4.25, cached: 0.15, currency: DEFAULT_CURRENCY },
  "muse-spark-1.2-contributor": { input: 0.1, output: 0.2, cached: 0.002, currency: DEFAULT_CURRENCY },
  "muse-spark-1.3-contributor": { input: 0.1, output: 0.2, cached: 0.002, currency: DEFAULT_CURRENCY },
  "muse-ember-1.0": { input: 0.1, output: 0.5, cached: 0.004, currency: DEFAULT_CURRENCY },
  "muse-ember-1.1": { input: 0.07, output: 0.35, cached: 0.002, currency: DEFAULT_CURRENCY },
  "muse-wonder-1.0": { input: 4.0, output: 20.0, cached: 0.2, currency: DEFAULT_CURRENCY },
};

/** Published API rates for third-party models (USD per million tokens). */
const EXTERNAL_PROVIDER_RATES: Record<string, TokenPrice> = {
  "gpt-6.2-astra": { input: 8.0, output: 40.0, cached: 0.4, currency: DEFAULT_CURRENCY },
  "gpt-6.2-sol": { input: 2.0, output: 10.0, cached: 0.1, currency: DEFAULT_CURRENCY },
  "gpt-6-astra": { input: 10.0, output: 50.0, cached: 1.0, currency: DEFAULT_CURRENCY },
  "gpt-5.4": { input: 2.5, output: 15.0, cached: 0.25, currency: DEFAULT_CURRENCY },
  "gpt-5.4-mini": { input: 0.75, output: 4.5, cached: 0.075, currency: DEFAULT_CURRENCY },
  "gpt-5.4-nano": { input: 0.2, output: 1.25, cached: 0.02, currency: DEFAULT_CURRENCY },
  "gpt-5.3-codex": { input: 1.75, output: 14.0, cached: 0.175, currency: DEFAULT_CURRENCY },
  "gpt-5.2": { input: 1.75, output: 14.0, cached: 0.175, currency: DEFAULT_CURRENCY },
  "gpt-5.2-codex": { input: 1.75, output: 14.0, cached: 0.175, currency: DEFAULT_CURRENCY },
  "gpt-5.2-codex-mini": { input: 0.25, output: 2.0, cached: 0.025, currency: DEFAULT_CURRENCY },
  "gpt-5.1": { input: 1.25, output: 10.0, cached: 0.125, currency: DEFAULT_CURRENCY },
  "gpt-5.1-codex": { input: 1.25, output: 10.0, cached: 0.125, currency: DEFAULT_CURRENCY },
  "gpt-5.1-codex-mini": { input: 0.25, output: 2.0, cached: 0.025, currency: DEFAULT_CURRENCY },
  "gpt-5": { input: 1.25, output: 10.0, cached: 0.125, currency: DEFAULT_CURRENCY },
  "gpt-5-codex": { input: 1.25, output: 10.0, cached: 0.125, currency: DEFAULT_CURRENCY },
  "gpt-5-mini": { input: 0.25, output: 2.0, cached: 0.025, currency: DEFAULT_CURRENCY },
  "gpt-5-nano": { input: 0.05, output: 0.4, cached: 0.005, currency: DEFAULT_CURRENCY },
  "gpt-4.1": { input: 2.0, output: 8.0, cached: 0.5, currency: DEFAULT_CURRENCY },
  "gpt-4.1-mini": { input: 0.4, output: 1.6, cached: 0.1, currency: DEFAULT_CURRENCY },
  "gpt-4.1-nano": { input: 0.1, output: 0.4, cached: 0.025, currency: DEFAULT_CURRENCY },
  "gpt-4o": { input: 2.5, output: 10.0, cached: 1.25, currency: DEFAULT_CURRENCY },
  "gpt-4o-mini": { input: 0.15, output: 0.6, cached: 0.075, currency: DEFAULT_CURRENCY },
  "o4-mini": { input: 1.1, output: 4.4, cached: 0.275, currency: DEFAULT_CURRENCY },
  "o3": { input: 2.0, output: 8.0, cached: 0.5, currency: DEFAULT_CURRENCY },
  "o3-mini": { input: 1.1, output: 4.4, cached: 0.55, currency: DEFAULT_CURRENCY },
  "o1": { input: 15.0, output: 60.0, cached: 7.5, currency: DEFAULT_CURRENCY },
  "claude-opus-5-5": { input: 5.0, output: 25.0, cached: 0.5, currency: DEFAULT_CURRENCY },
  "claude-sonnet-5-5": { input: 3.0, output: 15.0, cached: 0.3, currency: DEFAULT_CURRENCY },
  "claude-haiku-5-5": { input: 1.0, output: 5.0, cached: 0.1, currency: DEFAULT_CURRENCY },
  "claude-opus-4-7": { input: 5.0, output: 25.0, cached: 0.5, currency: DEFAULT_CURRENCY },
  "claude-opus-4-6": { input: 5.0, output: 25.0, cached: 0.5, currency: DEFAULT_CURRENCY },
  "claude-sonnet-4-6": { input: 3.0, output: 15.0, cached: 0.3, currency: DEFAULT_CURRENCY },
  "claude-opus-4-5": { input: 5.0, output: 25.0, cached: 0.5, currency: DEFAULT_CURRENCY },
  "claude-sonnet-4-5": { input: 3.0, output: 15.0, cached: 0.3, currency: DEFAULT_CURRENCY },
  "claude-haiku-4-5": { input: 1.0, output: 5.0, cached: 0.1, currency: DEFAULT_CURRENCY },
  "claude-opus-4-1": { input: 15.0, output: 75.0, cached: 1.5, currency: DEFAULT_CURRENCY },
  "claude-opus-4": { input: 15.0, output: 75.0, cached: 1.5, currency: DEFAULT_CURRENCY },
  "claude-opus-4-0": { input: 15.0, output: 75.0, cached: 1.5, currency: DEFAULT_CURRENCY },
  "claude-sonnet-4": { input: 3.0, output: 15.0, cached: 0.3, currency: DEFAULT_CURRENCY },
  "claude-sonnet-4-0": { input: 3.0, output: 15.0, cached: 0.3, currency: DEFAULT_CURRENCY },
  "claude-3-7-sonnet": { input: 3.0, output: 15.0, cached: 0.3, currency: DEFAULT_CURRENCY },
  "claude-3-5-sonnet": { input: 3.0, output: 15.0, cached: 0.3, currency: DEFAULT_CURRENCY },
  "claude-3-5-haiku": { input: 0.8, output: 4.0, cached: 0.08, currency: DEFAULT_CURRENCY },
  "gemini-3-pro": { input: 2.0, output: 12.0, cached: 0.2, currency: DEFAULT_CURRENCY },
  "gemini-3.8-flash": { input: 0.75, output: 3.75, cached: 0.075, currency: DEFAULT_CURRENCY },
  "gemini-3.6-flash": { input: 0.75, output: 3.75, cached: 0.075, currency: DEFAULT_CURRENCY },
  "gemini-2.5-pro": { input: 1.25, output: 10.0, cached: 0.125, currency: DEFAULT_CURRENCY },
  "gemini-2.5-flash": { input: 0.3, output: 2.5, cached: 0.03, currency: DEFAULT_CURRENCY },
  "gemini-2.5-flash-lite": { input: 0.1, output: 0.4, cached: 0.01, currency: DEFAULT_CURRENCY },
  "gemini-2.0-flash": { input: 0.1, output: 0.4, cached: 0.025, currency: DEFAULT_CURRENCY },
  "kimi-k2.5": { input: 0.6, output: 2.5, cached: 0.15, currency: DEFAULT_CURRENCY },
  "kimi-k2": { input: 0.6, output: 2.5, cached: 0.15, currency: DEFAULT_CURRENCY },
  "qwen3-coder-plus": { input: 1.0, output: 5.0, cached: 0.2, currency: DEFAULT_CURRENCY },
  "qwen3-max": { input: 1.2, output: 6.0, cached: 0.24, currency: DEFAULT_CURRENCY },
  "deepseek-chat": { input: 0.27, output: 1.1, cached: 0.07, currency: DEFAULT_CURRENCY },
  "deepseek-reasoner": { input: 0.55, output: 2.19, cached: 0.14, currency: DEFAULT_CURRENCY },
};

/** Published catalog order for Muse Code models. */
const PUBLISHED_MUSE_MODELS = [
  "muse-wonder-1.0",
  "muse-wonder-full-1.0",
  "muse-ember-1.0",
  "muse-spark-1.3",
  "muse-spark-1.2",
] as const;

export function publishedModelIds(): string[] {
  return Array.from(PUBLISHED_MUSE_MODELS);
}

const LOCAL_MODEL_ID_RE =
  /(?:^|[-_./:])(gguf|ggml|exl2|mlx|ollama|awq|gptq|qwen4|qwen38|qwen3\.8|nariq|inkling|cellgemma|medgemma|flux-1-dev|kandinsky-imagesr)(?:$|[-_./:])|^(?:ancilla-|unsloth\/|mlx-community\/|lmstudio-community\/|bartowski\/|atomicchat\/|nari-labs\/|thinkingmachines\/)/i;
const CLOUD_QWEN3_ID_RE =
  /^(?:(?:alibaba|qwen|dashscope)\/)?qwen3(?:\.\d+)?-(?:max|plus|turbo|flash|coder-plus|coder-flash)(?:$|[-_./:])/i;
const LOCAL_QWEN3_ID_RE = /(?:^|[-_./:])qwen3(?:$|[-_./:])/i;

/** Identifies self-hosted/local/GGUF models billed at $0 API cost rather than missing cloud prices. */
export function isLocalModel(
  modelId: string | null | undefined,
  providerId?: string | null,
  localFlag?: boolean,
): boolean {
  if (localFlag === true) return true;
  if (localFlag === false) return false;
  if (providerId && providerId !== "api" && providerId !== "muse") return false;
  if (!modelId) return false;
  const trimmed = modelId.trim();
  if (!trimmed) return false;
  if (LOCAL_MODEL_ID_RE.test(trimmed)) {
    return true;
  }
  if (LOCAL_QWEN3_ID_RE.test(trimmed) && !CLOUD_QWEN3_ID_RE.test(trimmed)) {
    return true;
  }
  return false;
}

export type ModelVendor =
  | "meta"
  | "openai"
  | "anthropic"
  | "google"
  | "copilot"
  | "moonshot"
  | "qwen"
  | "deepseek"
  | "mistral"
  | "xai"
  | "generic";

export function inferModelVendor(modelId: string | null | undefined, providerId?: string | null): ModelVendor {
  if (providerId === "codex") return "openai";
  if (providerId === "claude") return "anthropic";
  if (providerId === "gemini") return "google";
  if (providerId === "copilot") return "copilot";
  if (providerId === "kimi") return "moonshot";
  if (providerId === "qwen") return "qwen";

  const trimmed = (modelId ?? "").trim().toLowerCase();
  if (trimmed.startsWith("muse-")) return "meta";
  if (/^(?:openai\/)?(?:gpt-|o[134](?:-|$)|codex)/.test(trimmed)) return "openai";
  if (/^(?:anthropic\/)?claude-/.test(trimmed)) return "anthropic";
  if (/^(?:google\/)?(?:gemini-|gemma-)/.test(trimmed)) return "google";
  if (/^(?:moonshot(?:ai)?\/)?kimi-/.test(trimmed)) return "moonshot";
  if (/^(?:alibaba\/|qwen\/)?qwen/.test(trimmed)) return "qwen";
  if (/^(?:deepseek\/)?deepseek-/.test(trimmed)) return "deepseek";
  if (/^(?:mistralai\/)?(?:mistral-|codestral|devstral|mixtral-)/.test(trimmed)) return "mistral";
  if (/^(?:x-ai\/|xai\/)?grok-/.test(trimmed)) return "xai";
  if (
    /^(?:openrouter|meta-llama|cohere|perplexity|nvidia|together|fireworks|groq|huggingface)\//.test(trimmed) ||
    /^(?:llama-|command-r|nemotron|phi-\d|sonar-)/.test(trimmed)
  ) {
    return "generic";
  }

  // Check `providerId === "muse"` only after model inference so legacy SQLite `DEFAULT 'muse'` rows
  // carrying non-Muse models never misattribute pricing to Meta.
  if (providerId === "muse") return "meta";
  return "generic";
}

function reasonForVendor(vendor: ModelVendor): string {
  switch (vendor) {
    case "meta":
      return NO_PRICE_REASON;
    case "openai":
      return "OpenAI publishes no list price for this model";
    case "anthropic":
      return "Anthropic publishes no list price for this model";
    case "google":
      return "Google publishes no list price for this model";
    case "copilot":
      return "GitHub Copilot publishes no per-token list price for this model";
    case "moonshot":
      return "Moonshot AI publishes no list price for this model";
    case "qwen":
      return "Alibaba Qwen publishes no list price for this model";
    case "deepseek":
      return "DeepSeek publishes no list price for this model";
    case "mistral":
      return "Mistral publishes no list price for this model";
    case "xai":
      return "xAI publishes no list price for this model";
    case "generic":
    default:
      return GENERIC_NO_PRICE_REASON;
  }
}

/** Provider-accurate explanation for why a model has no cloud list price. */
export function noPriceReasonFor(
  modelId: string | null | undefined,
  providerId?: string | null,
  localFlag?: boolean,
): string {
  if (isLocalModel(modelId, providerId, localFlag)) {
    return LOCAL_MODEL_PRICE_REASON;
  }
  return reasonForVendor(inferModelVendor(modelId, providerId));
}

function normalizeProviderToVendor(token: string): ModelVendor {
  switch (token) {
    case "muse":
    case "meta":
      return "meta";
    case "codex":
    case "openai":
      return "openai";
    case "claude":
    case "anthropic":
      return "anthropic";
    case "gemini":
    case "google":
      return "google";
    case "copilot":
      return "copilot";
    case "kimi":
    case "moonshot":
      return "moonshot";
    case "qwen":
      return "qwen";
    case "deepseek":
      return "deepseek";
    case "mistral":
      return "mistral";
    case "xai":
      return "xai";
    default:
      return "generic";
  }
}

/** Aggregate explanation across one or more providers/vendors when unpriced calls are combined in a summary. */
export function noPriceReasonForProviders(providers?: readonly string[]): string {
  if (providers === undefined) {
    return NO_PRICE_REASON;
  }
  const uniqueVendors = [...new Set(providers.filter(Boolean).map(normalizeProviderToVendor))];
  if (uniqueVendors.length === 0) {
    return GENERIC_NO_PRICE_REASON;
  }
  if (uniqueVendors.length === 1) {
    return reasonForVendor(uniqueVendors[0]!);
  }
  return "Some models have no published API list price";
}

/** Looks up rate card from model identifier, handling family fallbacks and provider mappings. */
export function listedPrice(modelId: string | null): TokenPrice | null {
  if (!modelId) {
    return null;
  }

  if (Object.hasOwn(BASE_RATES, modelId)) {
    return BASE_RATES[modelId];
  }

  if (Object.hasOwn(EXTERNAL_PROVIDER_RATES, modelId)) {
    return EXTERNAL_PROVIDER_RATES[modelId];
  }

  const strippedPrefix = modelId.includes("/") ? modelId.substring(modelId.lastIndexOf("/") + 1) : modelId;
  const cleanedTag = strippedPrefix.replace(/\[[^\]]+\]$/g, "").replace(/:(?:free|extended|thinking|exacto)$/i, "");
  const withoutDate = cleanedTag
    .replace(/-(?:preview(?:-\d{2}-\d{2})?|latest|20\d{2}-?\d{2}-?\d{2}|00\d)$/i, "")
    .replace(/-preview$/i, "");

  for (const candidate of [strippedPrefix, cleanedTag, withoutDate]) {
    if (Object.hasOwn(EXTERNAL_PROVIDER_RATES, candidate)) {
      return EXTERNAL_PROVIDER_RATES[candidate];
    }
    const lower = candidate.toLowerCase();
    if (Object.hasOwn(EXTERNAL_PROVIDER_RATES, lower)) {
      return EXTERNAL_PROVIDER_RATES[lower];
    }
    const dashed = lower.replace(/\./g, "-");
    if (Object.hasOwn(EXTERNAL_PROVIDER_RATES, dashed)) {
      return EXTERNAL_PROVIDER_RATES[dashed];
    }
  }

  if (!modelId.startsWith(SPARK_PREFIX)) {
    return null;
  }

  const isContributorTier = /contributor/i.test(modelId);
  const fallbackKey = Object.keys(BASE_RATES).find(
    (key) => key.startsWith(SPARK_PREFIX) && /contributor/i.test(key) === isContributorTier,
  );

  return fallbackKey ? BASE_RATES[fallbackKey] : null;
}

/** Resolves model pricing by checking catalog definitions first, falling back to published rate tables. */
export function priceOf(
  modelId: string | null | undefined,
  models: readonly { modelId: string; cost: { input: number; output: number; cached: number; currency: string | null } | null }[],
): TokenPrice | null {
  if (!modelId || modelId === "unknown") {
    return null;
  }

  const matched = models.find((entry) => entry.modelId === modelId);
  if (matched?.cost) {
    const { input, output, cached, currency } = matched.cost;
    return { input, output, cached, currency: currency || DEFAULT_CURRENCY };
  }

  return listedPrice(modelId);
}

/** Computes dollar cost for token usage according to rate card per million tokens. */
export function costOf(
  rateCard: TokenPrice,
  usageCounts: { promptTokens: number; outputTokens: number; cachedTokens?: number },
): number {
  const totalPrompts = Math.max(0, usageCounts.promptTokens || 0);
  const cachedAmount = Math.max(0, Math.min(usageCounts.cachedTokens || 0, totalPrompts));
  const freshAmount = Math.max(0, totalPrompts - cachedAmount);
  const generatedTokens = Math.max(0, usageCounts.outputTokens || 0);

  const promptExpense = freshAmount * rateCard.input + cachedAmount * rateCard.cached;
  const outputExpense = generatedTokens * rateCard.output;

  return (promptExpense + outputExpense) / 1_000_000;
}

/** Formats numeric expense into currency string with adaptive precision. */
export function formatCost(amount: number, currency: string = DEFAULT_CURRENCY): string {
  const prefix = currency === DEFAULT_CURRENCY ? "$" : `${currency} `;
  if (!amount || Math.abs(amount) < 1e-9) {
    return `${prefix}0`;
  }

  const sign = amount < 0 ? "-" : "";
  const abs = Math.abs(amount);

  const rounded4 = Number(abs.toFixed(4));
  if (rounded4 < 0.01) {
    return `${sign}${prefix}${abs.toFixed(4)}`;
  }

  const rounded3 = Number(abs.toFixed(3));
  if (rounded3 < 1.0) {
    return `${sign}${prefix}${abs.toFixed(3)}`;
  }

  return `${sign}${prefix}${abs.toFixed(2)}`;
}
