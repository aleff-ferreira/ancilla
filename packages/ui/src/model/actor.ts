import type { ProviderAccountView, ProviderId, ProviderView, SessionSummary } from "../types.js";

export function providerBadgeName(providerId: ProviderId | string | null | undefined): string {
  switch (providerId ?? "muse") {
    case "muse":
      return "Muse";
    case "codex":
      return "Codex";
    case "claude":
      return "Claude";
    case "gemini":
      return "Gemini";
    case "copilot":
      return "Copilot";
    case "kimi":
      return "Kimi";
    case "qwen":
      return "Qwen";
    case "opencode":
      return "OpenCode";
    case "api":
      return "API";
    case "acp-custom":
      return "ACP";
    default:
      return typeof providerId === "string" && providerId.startsWith("acp:")
        ? providerId.slice("acp:".length)
        : String(providerId);
  }
}

/**
 * Classifies an HTTP(S) model endpoint URL into loopback (`local`), Tailscale (`tailnet`),
 * private LAN RFC 1918 / mDNS `.local` / IPv6 ULA (`lan`), or public (`cloud`).
 * Rejects public domains starting with numeric labels (e.g. `10.evil.com`, `192.168.evil.com`).
 */
export function classifyEndpointLocality(url: string | null | undefined): "local" | "tailnet" | "lan" | "cloud" {
  if (!url) return "cloud";
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "cloud";
    const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const host = rawHost.endsWith(".") ? rawHost.slice(0, -1) : rawHost;
    if (host === "localhost" || host === "127.0.0.1" || host === "::1") return "local";
    if (host.length > 7 && host.endsWith(".ts.net") && !host.startsWith(".") && !host.includes("..")) {
      return "tailnet";
    }
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (ipv4) {
      const a = Number(ipv4[1]);
      const b = Number(ipv4[2]);
      const c = Number(ipv4[3]);
      const d = Number(ipv4[4]);
      if (a <= 255 && b <= 255 && c <= 255 && d <= 255) {
        if (a === 100 && b >= 64 && b <= 127) return "tailnet";
        if (a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)) return "lan";
      }
      return "cloud";
    }
    if (host.length > 6 && host.endsWith(".local") && !host.startsWith(".") && !host.includes("..")) {
      return "lan";
    }
    if (host.includes(":") && /^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/i.test(host)) {
      return "lan";
    }
    return "cloud";
  } catch {
    return "cloud";
  }
}

/** True for loopback, Tailscale, or private LAN endpoints that do not require an API key by default. */
export function isLocalOrPrivateEndpointUrl(url: string | null | undefined): boolean {
  return classifyEndpointLocality(url) !== "cloud";
}

/**
 * Resolves a human-readable provider or endpoint label for model/effort UI copy.
 * For Direct API scopes (`providerId === "api"`), uses the configured endpoint name (or
 * `"the active endpoint"` when unlinked) instead of `"API"`.
 */
export function scopeProviderLabel(
  providerId: ProviderId | string | null | undefined,
  accountId?: string | null,
  providers?: readonly ProviderView[] | null,
  providerAccounts?: readonly ProviderAccountView[] | null,
): string {
  if (!providerId || providerId === "muse") {
    return "Muse";
  }
  if (providerId === "api") {
    if (accountId) {
      const fromAccounts = providerAccounts?.find((account) => account.id === accountId)?.name?.trim();
      if (fromAccounts) return fromAccounts;
      const fromProviders = providers
        ?.find((p) => p.id === "api")
        ?.accounts.find((a): a is ProviderAccountView => "providerId" in a && a.id === accountId)
        ?.name?.trim();
      if (fromProviders) return fromProviders;
      return accountId;
    }
    return "the active endpoint";
  }
  return providerBadgeName(providerId);
}

/** Sentence-initial capitalization for `scopeProviderLabel` (e.g. `"The active endpoint"`). */
export function subjectProviderLabel(label: string): string {
  return label === "the active endpoint" ? "The active endpoint" : label;
}

/** Subject-position actor label for provider-aware UI copy (e.g. "Claude", "Codex", "Muse", or "The agent"). */
export function providerActorName(
  providerId: ProviderId | string | null | undefined,
  providers?: readonly ProviderView[] | null,
): string {
  switch (providerId) {
    case "muse":
      return "Muse";
    case "codex":
      return "Codex";
    case "claude":
      return "Claude";
    case "gemini":
      return "Gemini";
    case "copilot":
      return "Copilot";
    case "kimi":
      return "Kimi";
    case "qwen":
      return "Qwen";
    case "opencode":
      return "OpenCode";
    case "api":
    case "acp-custom":
      return "The agent";
    default: {
      if (typeof providerId === "string" && providerId.startsWith("acp:")) {
        const match = providers?.find((p) => p.id === providerId);
        if (match?.displayName) return match.displayName;
        return providerId.slice("acp:".length) || "The agent";
      }
      return "The agent";
    }
  }
}

/** Mid-sentence object form: "the agent" (lowercase) vs proper provider names like "Muse", "Codex", "Claude". */
export function actorObjectName(actor: string): string {
  return actor === "The agent" ? "the agent" : actor;
}

/** Compact lead row title: "Agent" vs proper provider names like "Muse", "Codex", "Claude". */
export function actorLeadName(actor: string): string {
  return actor === "The agent" ? "Agent" : actor;
}

/** Resolves the actor label for a session summary with fallback to model hint or active default provider. */
export function sessionActorName(
  session: Pick<SessionSummary, "providerId" | "modelId"> | null | undefined,
  fallbackProviderId?: ProviderId | null,
  providers?: readonly ProviderView[] | null,
): string {
  const pid =
    session?.providerId ??
    (session?.modelId?.toLowerCase().startsWith("muse") ? "muse" : null) ??
    fallbackProviderId ??
    null;
  return providerActorName(pid, providers);
}

/**
 * Resolves a human-readable provider/endpoint display name for a session (e.g. "Claude Code",
 * "OpenAI Codex", "Ollama Local", "Direct API & Local", "Muse", or "The agent"). Never returns
 * raw internal IDs like `"api"` or `"acp-custom"`.
 */
export function sessionProviderDisplayName(
  session: Pick<SessionSummary, "providerId" | "accountId" | "modelId"> | null | undefined,
  fallbackProviderId?: ProviderId | null,
  providers?: readonly ProviderView[] | null,
  providerAccounts?: readonly ProviderAccountView[] | null,
): string {
  const pid =
    session?.providerId ??
    (session?.modelId?.toLowerCase().startsWith("muse") ? "muse" : null) ??
    fallbackProviderId ??
    null;
  if (!pid) return "The agent";
  if (pid === "muse") return "Muse";
  if (pid === "api" && session?.accountId) {
    const acct =
      providerAccounts?.find((a) => a.id === session.accountId) ??
      providers
        ?.find((p) => p.id === "api")
        ?.accounts.find((a): a is ProviderAccountView => "providerId" in a && a.id === session.accountId);
    if (acct?.name) return acct.name;
  }
  const matched = providers?.find((p) => p.id === pid)?.displayName;
  if (matched) return matched;
  if (pid === "api") return "Direct API";
  return providerActorName(pid, providers);
}
