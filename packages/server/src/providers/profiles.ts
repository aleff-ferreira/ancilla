import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
  defaultExec,
  descriptorForProvider,
  planProviderCli,
  toWslPath,
  type ExecFn,
  type MuseRuntime,
  type ProviderAccountRecord,
  type ProviderId,
} from "@ancilla/daemon";
import type { SecretStore } from "../connectors/secrets.js";
import { isLocalOrPrivateNetworkUrl } from "../companion/fleet.js";

export function isLegacyGeminiBinaryPath(binaryPath: string | null | undefined): boolean {
  if (!binaryPath || !binaryPath.trim()) return false;
  const lastSegment = binaryPath.trim().split(/[/\\]/).pop() ?? "";
  const base = lastSegment.replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
  return base === "gemini";
}

function readAntigravityNonSecretAuthState(geminiDir: string): {
  known: boolean;
  authenticated: boolean;
  email: string | null;
  authMethod: string | null;
  summary: string | null;
} {
  try {
    const acpStatePath = join(geminiDir, "antigravity-cli", "acp-auth-state.json");
    if (existsSync(acpStatePath)) {
      const raw = JSON.parse(readFileSync(acpStatePath, "utf8")) as Record<string, unknown>;
      const email =
        (typeof raw["email"] === "string" && raw["email"].trim()) ||
        (typeof raw["accountEmail"] === "string" && raw["accountEmail"].trim()) ||
        null;
      const method =
        (typeof raw["authMethod"] === "string" && raw["authMethod"].trim()) ||
        (typeof raw["methodId"] === "string" && raw["methodId"].trim()) ||
        (typeof raw["selectedType"] === "string" && raw["selectedType"].trim()) ||
        null;
      if (raw["loggedOut"] === true || raw["authenticated"] === false || raw["state"] === "unauthenticated") {
        return { known: true, authenticated: false, email: null, authMethod: null, summary: null };
      }
      if (raw["authenticated"] === true || raw["state"] === "authenticated" || method === "oauth-personal") {
        return {
          known: true,
          authenticated: true,
          email,
          authMethod: method ?? "oauth-personal",
          summary: email ? `Signed in as ${email}` : "Signed in with Google",
        };
      }
      if (method) {
        return { known: true, authenticated: true, email, authMethod: method, summary: "Configured in Antigravity CLI" };
      }
    }
  } catch {
    /* ignore malformed state file */
  }

  const settingsCandidates = [
    join(geminiDir, "antigravity-cli", "settings.json"),
  ];
  let selectedType: string | null = null;
  for (const candidate of settingsCandidates) {
    try {
      if (!existsSync(candidate)) continue;
      const raw = JSON.parse(readFileSync(candidate, "utf8")) as Record<string, unknown>;
      const security = raw["security"] as Record<string, unknown> | undefined;
      const auth = security?.["auth"] as Record<string, unknown> | undefined;
      const selected = typeof auth?.["selectedType"] === "string"
        ? auth["selectedType"].trim()
        : typeof raw["selectedAuthType"] === "string"
          ? (raw["selectedAuthType"] as string).trim()
          : "";
      if (selected) {
        selectedType = selected;
        break;
      }
    } catch {
      /* ignore */
    }
  }

  const accountsCandidates = [
    join(geminiDir, "antigravity-cli", "google_accounts.json"),
  ];
  let cachedAccount: { present: boolean; activeEmail: string | null } = { present: false, activeEmail: null };
  for (const candidate of accountsCandidates) {
    try {
      if (!existsSync(candidate)) continue;
      const raw = JSON.parse(readFileSync(candidate, "utf8")) as Record<string, unknown>;
      const active = typeof raw["active"] === "string" && raw["active"].trim() ? raw["active"].trim() : null;
      cachedAccount = { present: true, activeEmail: active };
      break;
    } catch {
      /* ignore */
    }
  }

  if (selectedType === "oauth-personal") {
    if (cachedAccount.present && !cachedAccount.activeEmail) {
      return { known: true, authenticated: false, email: null, authMethod: null, summary: null };
    }
    return {
      known: true,
      authenticated: true,
      email: cachedAccount.activeEmail,
      authMethod: "oauth-personal",
      summary: cachedAccount.activeEmail ? `Signed in as ${cachedAccount.activeEmail}` : "Signed in with Google",
    };
  }
  if (selectedType) {
    return {
      known: true,
      authenticated: true,
      email: cachedAccount.activeEmail,
      authMethod: selectedType,
      summary: "Configured in Antigravity CLI",
    };
  }

  try {
    const markerPath = join(geminiDir, ".ancilla-login-state.json");
    if (existsSync(markerPath)) {
      const raw = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
      if (raw["authenticated"] === true) {
        return {
          known: true,
          authenticated: true,
          email: null,
          authMethod: typeof raw["authMethod"] === "string" ? raw["authMethod"] : "oauth-personal",
          summary: "Signed in with Google",
        };
      }
    }
  } catch {
    /* ignore */
  }

  return { known: false, authenticated: false, email: null, authMethod: null, summary: null };
}

function readGeminiSelectedAuthType(homeRoot: string): string | null {
  try {
    const settingsPath = join(homeRoot, ".gemini", "settings.json");
    if (!existsSync(settingsPath)) return null;
    const raw = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    const security = raw["security"] as Record<string, unknown> | undefined;
    const auth = security?.["auth"] as Record<string, unknown> | undefined;
    const selected = typeof auth?.["selectedType"] === "string"
      ? auth["selectedType"].trim()
      : typeof raw["selectedAuthType"] === "string"
        ? (raw["selectedAuthType"] as string).trim()
        : "";
    return selected || null;
  } catch {
    return null;
  }
}

/**
 * Reads Gemini CLI's plain non-secret active-account email cache (`google_accounts.json`, containing only email strings).
 * Returns `{ present: false, activeEmail: null }` if absent, `{ present: true, activeEmail: null }` if explicitly logged out,
 * or `{ present: true, activeEmail }` when signed in. Never touches any OAuth credential file.
 */
function readGeminiCachedAccountEmail(homeRoot: string): { present: boolean; activeEmail: string | null } {
  try {
    const accountsPath = join(homeRoot, ".gemini", "google_accounts.json");
    if (!existsSync(accountsPath)) return { present: false, activeEmail: null };
    const raw = JSON.parse(readFileSync(accountsPath, "utf8")) as Record<string, unknown>;
    const active = typeof raw["active"] === "string" && raw["active"].trim() ? raw["active"].trim() : null;
    return { present: true, activeEmail: active };
  } catch {
    return { present: false, activeEmail: null };
  }
}

function windowsToWslPath(p: string): string | null {
  try {
    return toWslPath(p);
  } catch {
    return null;
  }
}

export interface ProviderAuthStatus {
  state: "authenticated" | "unauthenticated" | "ready" | "missing-key" | "unknown";
  summary: string | null;
  email: string | null;
  planTier: string | null;
  authMethod: string | null;
}

export function detectAmbientKeyOverrides(
  providerId: ProviderId,
  baseEnv: NodeJS.ProcessEnv = process.env,
): string[] {
  const descriptor = descriptorForProvider(providerId);
  return descriptor.ambientApiKeyEnvVars.filter((name) => {
    const val = baseEnv[name];
    return typeof val === "string" && val.trim().length > 0;
  });
}

function sanitizeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "default";
}

function appendWslEnvVar(existingWslEnv: string | undefined, varName: string): string {
  const entries = (existingWslEnv ?? "")
    .split(":")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!entries.some((e) => e === varName || e.startsWith(`${varName}/`))) {
    entries.push(varName);
  }
  return entries.join(":");
}

function removeFromWslEnv(existingWslEnv: string | undefined, blockedVars: ReadonlySet<string>): string | undefined {
  if (!existingWslEnv) return existingWslEnv;
  const kept = existingWslEnv
    .split(":")
    .map((s) => s.trim())
    .filter((entry) => {
      if (!entry) return false;
      const base = entry.split("/")[0] ?? "";
      return !blockedVars.has(base);
    });
  return kept.length > 0 ? kept.join(":") : undefined;
}

export class ProfileIsolator {
  private readonly agyAuthCache = new Map<string, { at: number; status: ProviderAuthStatus }>();

  constructor(
    private readonly dataDir: string | null,
    private readonly secrets: SecretStore | null = null,
  ) {}

  invalidateAuthCache(): void {
    this.agyAuthCache.clear();
  }

  recordProfileLoginConfirmed(providerId: ProviderId, accountId: string | null, authMethod = "oauth-personal"): void {
    this.agyAuthCache.clear();
    if (providerId !== "gemini" || !accountId || !this.dataDir) {
      return;
    }
    const dir = this.profileDir(providerId, accountId);
    if (!dir) return;
    try {
      writeFileSync(
        join(dir, ".ancilla-login-state.json"),
        `${JSON.stringify({ authenticated: true, authMethod, completedAt: new Date().toISOString() }, null, 2)}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
    } catch {
      /* ignore non-critical marker write failure */
    }
  }

  /** Directory owned by Ancilla for isolating a named CLI profile (`<dataDir>/profiles/<provider>/<account>`). */
  profileDir(providerId: ProviderId, accountId: string): string | null {
    if (!this.dataDir) return null;
    const dir = join(
      this.dataDir,
      "profiles",
      sanitizeSegment(providerId),
      sanitizeSegment(accountId),
    );
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /** Secret key identifier in `FileSecretStore` for an `api` provider account. */
  secretKeyForAccount(accountId: string): string {
    return `provider:api:${accountId}`;
  }

  resolveApiKey(account: ProviderAccountRecord | null): string | null {
    if (!account || !this.secrets) return null;
    const keyId = account.secretKeyId ?? this.secretKeyForAccount(account.id);
    return this.secrets.get(keyId);
  }

  setApiKey(accountId: string, apiKey: string): string {
    if (!this.secrets) {
      throw new Error("Secret storage is unavailable.");
    }
    const keyId = this.secretKeyForAccount(accountId);
    this.secrets.set(keyId, apiKey.trim());
    return keyId;
  }

  deleteApiKey(account: ProviderAccountRecord | null): void {
    if (!account || !this.secrets) return;
    const keyId = account.secretKeyId ?? this.secretKeyForAccount(account.id);
    this.secrets.delete(keyId);
  }

  /** Lists ambient API-key env vars currently present in `baseEnv` for a subscription CLI provider. */
  detectAmbientKeyOverrides(
    providerId: ProviderId,
    baseEnv: NodeJS.ProcessEnv = process.env,
  ): string[] {
    const descriptor = descriptorForProvider(providerId);
    return descriptor.ambientApiKeyEnvVars.filter((name) => {
      const val = baseEnv[name];
      return typeof val === "string" && val.trim().length > 0;
    });
  }

  /**
   * Builds a clean child-process environment for spawning a CLI provider (`serve` or `login` or status probe).
   * - Isolates named accounts (`accountId !== null`) using official CLI home env vars (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, etc.).
   * - Strips ambient pay-per-token API keys when `stripAmbientKeys` is enabled so subscription turns never silently bill API keys.
   */
  buildCliEnv(options: {
    providerId: ProviderId;
    accountId: string | null;
    account?: ProviderAccountRecord | null;
    viaWsl?: boolean;
    baseEnv?: NodeJS.ProcessEnv;
  }): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...(options.baseEnv ?? process.env) };
    const descriptor = descriptorForProvider(options.providerId);
    const stripAmbient = options.account ? options.account.stripAmbientKeys : true;

    if (stripAmbient && descriptor.ambientApiKeyEnvVars.length > 0) {
      const blocked = new Set(descriptor.ambientApiKeyEnvVars);
      for (const key of blocked) {
        delete env[key];
      }
      const cleanedWslEnv = removeFromWslEnv(env["WSLENV"], blocked);
      if (cleanedWslEnv === undefined) {
        delete env["WSLENV"];
      } else {
        env["WSLENV"] = cleanedWslEnv;
      }
    }

    if (!options.viaWsl) {
      const nodeDir = dirname(process.execPath);
      const pathKey = "PATH" in env ? "PATH" : "Path" in env ? "Path" : "PATH";
      const existingPath = env[pathKey] ?? "";
      const pathEntries = existingPath.split(delimiter).filter(Boolean);
      if (nodeDir && !pathEntries.includes(nodeDir)) {
        env[pathKey] = existingPath ? `${nodeDir}${delimiter}${existingPath}` : nodeDir;
      }
      env["ANCILLA_NODE"] = process.execPath;
    }

    if (!options.accountId || options.providerId === "muse" || options.providerId === "api") {
      return env;
    }

    const hostDir = this.profileDir(options.providerId, options.accountId);
    if (!hostDir) {
      return env;
    }

    const targetDir = options.viaWsl ? (windowsToWslPath(hostDir) ?? hostDir) : hostDir;
    const setIsolatedVar = (varName: string, value: string): void => {
      env[varName] = value;
      if (options.viaWsl) {
        env["WSLENV"] = appendWslEnvVar(env["WSLENV"], varName);
      }
    };

    switch (options.providerId) {
      case "codex":
        setIsolatedVar("CODEX_HOME", targetDir);
        break;
      case "claude":
        setIsolatedVar("CLAUDE_CONFIG_DIR", targetDir);
        break;
      case "gemini": {
        if (isLegacyGeminiBinaryPath(options.account?.binaryPath)) {
          setIsolatedVar("GEMINI_CLI_HOME", targetDir);
        } else {
          setIsolatedVar("ANTIGRAVITY_GEMINI_DIR", targetDir);
          delete env["ANTIGRAVITY_APP_DATA_DIR"];
          const cfg = join(hostDir, "xdg-config");
          mkdirSync(cfg, { recursive: true, mode: 0o700 });
          setIsolatedVar("XDG_CONFIG_HOME", options.viaWsl ? (windowsToWslPath(cfg) ?? cfg) : cfg);
        }
        break;
      }
      case "copilot": {
        const cfg = join(hostDir, "config");
        const state = join(hostDir, "state");
        mkdirSync(cfg, { recursive: true, mode: 0o700 });
        mkdirSync(state, { recursive: true, mode: 0o700 });
        setIsolatedVar("COPILOT_HOME", targetDir);
        setIsolatedVar("XDG_CONFIG_HOME", options.viaWsl ? (windowsToWslPath(cfg) ?? cfg) : cfg);
        setIsolatedVar("XDG_STATE_HOME", options.viaWsl ? (windowsToWslPath(state) ?? state) : state);
        break;
      }
      default: {
        const cfg = join(hostDir, "config");
        const state = join(hostDir, "state");
        const data = join(hostDir, "data");
        mkdirSync(cfg, { recursive: true, mode: 0o700 });
        mkdirSync(state, { recursive: true, mode: 0o700 });
        mkdirSync(data, { recursive: true, mode: 0o700 });
        setIsolatedVar("XDG_CONFIG_HOME", options.viaWsl ? (windowsToWslPath(cfg) ?? cfg) : cfg);
        setIsolatedVar("XDG_STATE_HOME", options.viaWsl ? (windowsToWslPath(state) ?? state) : state);
        setIsolatedVar("XDG_DATA_HOME", options.viaWsl ? (windowsToWslPath(data) ?? data) : data);
        break;
      }
    }

    return env;
  }

  /**
   * Probes non-Muse provider sign-in state strictly through official CLI status subcommands or API key presence.
   * Never reads, opens, or parses third-party OAuth credential files (`auth.json`, `.credentials.json`, `oauth_creds.json`).
   */
  async probeAuthStatus(options: {
    providerId: ProviderId;
    accountId: string | null;
    account?: ProviderAccountRecord | null;
    binaryAvailable: boolean;
    binaryPath?: string | null;
    nodeEntryPath?: string | null;
    runtime?: MuseRuntime | "builtin";
    distro?: string | null;
    platform?: string;
    exec?: ExecFn;
    refresh?: boolean;
  }): Promise<ProviderAuthStatus> {
    const { providerId, accountId, account } = options;

    if (providerId === "api") {
      if (!account) {
        return {
          state: "missing-key",
          summary: "Add an API or local endpoint in Settings -> Providers.",
          email: null,
          planTier: null,
          authMethod: "api-key",
        };
      }
      const baseUrl = account.apiBaseUrl ?? "";
      const isLocal = account.id === "api-mesh-local" || isLocalOrPrivateNetworkUrl(baseUrl);
      const hasKey = this.resolveApiKey(account) !== null;
      if (hasKey || isLocal) {
        return {
          state: "ready",
          summary: isLocal && !hasKey ? "Local or private network endpoint (no key required)" : "API key stored locally",
          email: null,
          planTier: account.apiKind ?? "openai",
          authMethod: isLocal && !hasKey ? "local" : "api-key",
        };
      }
      return {
        state: "missing-key",
        summary: "API key not configured",
        email: null,
        planTier: account.apiKind ?? "openai",
        authMethod: "api-key",
      };
    }

    if (!options.binaryAvailable) {
      const descriptor = descriptorForProvider(providerId);
      if (descriptor.npmPackage || descriptor.binaryInstaller) {
        return {
          state: "unauthenticated",
          summary: `Sign in with ${descriptor.vendorName} — Ancilla sets up everything automatically.`,
          email: null,
          planTier: null,
          authMethod: null,
        };
      }
      return {
        state: "unknown",
        summary: "CLI not installed",
        email: null,
        planTier: null,
        authMethod: null,
      };
    }

    const exec = options.exec ?? defaultExec;
    const viaWsl = (options.platform ?? process.platform) === "win32" && options.runtime === "wsl";
    const env = this.buildCliEnv({ providerId, accountId, account, viaWsl });
    const runtime = options.runtime === "builtin" ? undefined : options.runtime;

    if (providerId === "claude") {
      try {
        const plan = planProviderCli({
          providerId: "claude",
          platform: options.platform,
          runtime,
          distro: options.distro,
          binaryPath: account?.binaryPath ?? options.binaryPath,
          nodeEntryPath: options.nodeEntryPath,
          args: ["auth", "status", "--json"],
        });
        const res = await exec(plan.command, plan.args, { env, timeoutMs: 6_000 });
        if (res.stdout.trim().startsWith("{")) {
          const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
          const loggedIn = parsed["loggedIn"] === true;
          const email = typeof parsed["email"] === "string" && parsed["email"].trim() ? parsed["email"].trim() : null;
          const subType =
            typeof parsed["subscriptionType"] === "string" && parsed["subscriptionType"].trim()
              ? parsed["subscriptionType"].trim()
              : null;
          const authMethod =
            typeof parsed["authMethod"] === "string" && parsed["authMethod"].trim()
              ? parsed["authMethod"].trim()
              : null;
          return {
            state: loggedIn ? "authenticated" : "unauthenticated",
            summary: loggedIn ? `Signed in${subType ? ` (${subType})` : ""}` : "Sign in to connect Claude Code",
            email,
            planTier: subType,
            authMethod,
          };
        }
      } catch {
        /* fall through to unknown */
      }
    }

    if (providerId === "codex") {
      try {
        const plan = planProviderCli({
          providerId: "codex",
          platform: options.platform,
          runtime,
          distro: options.distro,
          binaryPath: account?.binaryPath ?? options.binaryPath,
          nodeEntryPath: options.nodeEntryPath,
          args: ["login", "status"],
        });
        const res = await exec(plan.command, plan.args, { env, timeoutMs: 6_000 });
        const combined = `${res.stdout}\n${res.stderr}`.trim();
        if (res.exitCode === 0 && !/not logged in/i.test(combined)) {
          return {
            state: "authenticated",
            summary: combined.split("\n")[0]?.trim() || "Signed in to Codex",
            email: null,
            planTier: null,
            authMethod: /chatgpt/i.test(combined) ? "chatgpt" : "cli",
          };
        }
        if (/not logged in/i.test(combined) || res.exitCode !== 0) {
          return {
            state: "unauthenticated",
            summary: "Sign in to connect your ChatGPT subscription",
            email: null,
            planTier: null,
            authMethod: null,
          };
        }
      } catch {
        /* fall through */
      }
    }

    if (providerId === "gemini") {
      const effectiveBin = account?.binaryPath ?? options.binaryPath ?? null;
      if (isLegacyGeminiBinaryPath(effectiveBin)) {
        if (viaWsl && !accountId) {
          if (env["GEMINI_API_KEY"]?.trim() || env["GOOGLE_API_KEY"]?.trim()) {
            return {
              state: "ready",
              summary: "Using ambient Google API key",
              email: null,
              planTier: null,
              authMethod: "api-key",
            };
          }
          return {
            state: "unknown",
            summary: "Legacy Gemini CLI detected in WSL",
            email: null,
            planTier: null,
            authMethod: "cli",
          };
        }
        const geminiHome = accountId
          ? (this.profileDir("gemini", accountId) ?? env["GEMINI_CLI_HOME"]?.trim() ?? homedir())
          : homedir();
        const selectedType = readGeminiSelectedAuthType(geminiHome);
        const cachedAccount = readGeminiCachedAccountEmail(geminiHome);
        if (selectedType === "oauth-personal") {
          if (cachedAccount.present && !cachedAccount.activeEmail) {
            return {
              state: "unauthenticated",
              summary: "Sign in with Google to use AI Pro, AI Ultra, or Gemini Code Assist",
              email: null,
              planTier: null,
              authMethod: null,
            };
          }
          return {
            state: "authenticated",
            summary: cachedAccount.activeEmail ? `Signed in as ${cachedAccount.activeEmail}` : "Signed in with Google",
            email: cachedAccount.activeEmail,
            planTier: null,
            authMethod: "oauth-personal",
          };
        }
        if (selectedType) {
          return {
            state: "ready",
            summary: "Configured in Gemini CLI",
            email: null,
            planTier: null,
            authMethod: selectedType,
          };
        }
        if (env["GEMINI_API_KEY"]?.trim() || env["GOOGLE_API_KEY"]?.trim()) {
          return {
            state: "ready",
            summary: "Using ambient Google API key",
            email: null,
            planTier: null,
            authMethod: "api-key",
          };
        }
        return {
          state: "unauthenticated",
          summary: "Sign in with Google to use AI Pro, AI Ultra, or Gemini Code Assist",
          email: null,
          planTier: null,
          authMethod: null,
        };
      }

      // Note: `agy` (1.5.32+) ignores `ANTIGRAVITY_GEMINI_DIR` on `agy models` and `agy acp` without `--gemini-dir`,
      // always reading `$HOME/.gemini`. Named profiles use `--gemini-dir <profileDir>`, while the default account
      // (`accountId === null`) maps to `join(homedir(), ".gemini")` on native/POSIX or probes inside WSL when `viaWsl`.
      const geminiDir = accountId
        ? this.profileDir("gemini", accountId)
        : (viaWsl ? null : join(homedir(), ".gemini"));
      if (geminiDir) {
        const state = readAntigravityNonSecretAuthState(geminiDir);
        if (state.known) {
          if (!state.authenticated) {
            return {
              state: "unauthenticated",
              summary: "Sign in with Google to use AI Pro, AI Ultra, or Gemini Code Assist",
              email: null,
              planTier: null,
              authMethod: null,
            };
          }
          return {
            state: state.authMethod === "oauth-personal" || !state.authMethod ? "authenticated" : "ready",
            summary: state.summary,
            email: state.email,
            planTier: null,
            authMethod: state.authMethod,
          };
        }
      }
      if (env["GEMINI_API_KEY"]?.trim() || env["GOOGLE_API_KEY"]?.trim()) {
        return {
          state: "ready",
          summary: "Using ambient Google API key",
          email: null,
          planTier: null,
          authMethod: "api-key",
        };
      }
      if (accountId === null && (viaWsl || (geminiDir && existsSync(join(geminiDir, "antigravity-cli"))))) {
        const cacheKey = viaWsl
          ? `wsl:${options.distro ?? ""}:${effectiveBin ?? ""}`
          : `${geminiDir}:${effectiveBin ?? ""}`;
        const cached = this.agyAuthCache.get(cacheKey);
        const now = Date.now();
        if (!options.refresh && cached && now - cached.at < 30_000) {
          return cached.status;
        }
        try {
          const plan = planProviderCli({
            providerId: "gemini",
            platform: options.platform,
            runtime,
            distro: options.distro,
            binaryPath: effectiveBin,
            nodeEntryPath: options.nodeEntryPath,
            args: ["models"],
          });
          const res = await exec(plan.command, plan.args, { env, timeoutMs: 6_000 });
          const combined = `${res.stdout}\n${res.stderr}`;
          const status: ProviderAuthStatus =
            res.exitCode === 0 && !/please\s+sign\s+in|not\s+logged\s+in|authentication\s+required/i.test(combined)
              ? {
                  state: "authenticated",
                  summary: "Signed in with Google",
                  email: null,
                  planTier: null,
                  authMethod: "oauth-personal",
                }
              : {
                  state: "unauthenticated",
                  summary: "Sign in with Google to use AI Pro, AI Ultra, or Gemini Code Assist",
                  email: null,
                  planTier: null,
                  authMethod: null,
                };
          this.agyAuthCache.set(cacheKey, { at: now, status });
          return status;
        } catch {
          /* fall through to unauthenticated */
        }
      }
      return {
        state: "unauthenticated",
        summary: "Sign in with Google to use AI Pro, AI Ultra, or Gemini Code Assist",
        email: null,
        planTier: null,
        authMethod: null,
      };
    }

    // For ACP CLIs without a non-interactive JSON status flag, check only directory emptiness on named profiles
    // without ever opening or reading any credential files.
    if (accountId && this.dataDir) {
      const dir = this.profileDir(providerId, accountId);
      if (dir) {
        try {
          const entries = readdirSync(dir);
          if (entries.length === 0) {
            return {
              state: "unknown",
              summary: "Profile created; sign in via CLI if prompted",
              email: null,
              planTier: null,
              authMethod: null,
            };
          }
        } catch {
          /* ignore */
        }
      }
    }

    return {
      state: "ready",
      summary: "CLI detected (uses official CLI login)",
      email: null,
      planTier: null,
      authMethod: "cli",
    };
  }
}
