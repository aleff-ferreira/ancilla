import { existsSync, readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SUITE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO_ROOT = resolve(SUITE_ROOT, "../..");

export const LIVE_SERVER_URL = "http://127.0.0.1:8787";
export const LIVE_UNSLOTH_URL = "http://127.0.0.1:8888";
export const LIVE_AUTH_TOKEN_PATH = join(homedir(), ".local/share/ancilla-server/auth.token");
export const LIVE_MESH_BACKENDS_PATH = join(homedir(), ".local/share/ancilla-server/mesh-backends.json");
export const LIVE_MESH_ACCOUNT_ID = "api-mesh-local";

export const VALID_MODES = ["mock", "live", "ui", "all"];
export const VALID_TIERS = ["1", "2", "3", "4", "all"];

export const PROXY_ENV_VARS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "http_proxy",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
];

/**
 * Scrub ambient HTTP/HTTPS proxy env vars and pin NO_PROXY for loopback traffic
 * so Node fetch() and spawned child processes never route 127.0.0.1 through a proxy.
 */
export function scrubLoopbackProxyEnv(envObj = process.env) {
  for (const key of PROXY_ENV_VARS) {
    delete envObj[key];
  }
  const existing = String(envObj.NO_PROXY || envObj.no_proxy || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const merged = new Set(["127.0.0.1", "localhost", "::1", ...existing]);
  const value = [...merged].join(",");
  envObj.NO_PROXY = value;
  envObj.no_proxy = value;
  return envObj;
}

scrubLoopbackProxyEnv(process.env);

export function createCleanLoopbackEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  return scrubLoopbackProxyEnv(env);
}

export function loadLiveAuthToken(tokenPath = LIVE_AUTH_TOKEN_PATH) {
  if (process.env.ANCILLA_E2E_TOKEN?.trim()) {
    return process.env.ANCILLA_E2E_TOKEN.trim();
  }
  if (!existsSync(tokenPath)) return null;
  const raw = readFileSync(tokenPath, "utf8").trim();
  return raw.length > 0 ? raw : null;
}

export function loadUnslothApiKey(meshBackendsPath = LIVE_MESH_BACKENDS_PATH) {
  if (process.env.ANCILLA_UNSLOTH_API_KEY?.trim()) {
    return process.env.ANCILLA_UNSLOTH_API_KEY.trim();
  }
  if (!existsSync(meshBackendsPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(meshBackendsPath, "utf8"));
    const entry = parsed?.unsloth;
    if (typeof entry === "string" && entry.trim()) return entry.trim();
    if (entry && typeof entry.apiKey === "string" && entry.apiKey.trim()) return entry.apiKey.trim();
  } catch {
    return null;
  }
  return null;
}

export const LOCAL_MODEL_CATALOG = [
  {
    id: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF",
    ggufGroup: "qwen4-uncensored-64k",
    family: "qwen4-uncensored",
    expectedContextTokens: 65536,
    supportsTools: true,
    isConversational: true,
    supportedReasoningEfforts: ["low", "high", "xhigh"],
  },
  {
    id: "qwen4-uncensored",
    ggufGroup: "qwen4-uncensored-64k",
    family: "qwen4-uncensored",
    expectedContextTokens: 65536,
    supportsTools: true,
    isConversational: true,
    supportedReasoningEfforts: ["low", "high", "xhigh"],
  },
  {
    id: "qwen4",
    ggufGroup: "qwen4-64k",
    family: "qwen4",
    expectedContextTokens: 65536,
    supportsTools: true,
    isConversational: true,
    supportedReasoningEfforts: ["none", "minimal", "low", "medium", "high", "xhigh"],
  },
  {
    id: "unsloth/Qwen4-35B-A3B-GGUF",
    ggufGroup: "qwen4-64k",
    family: "qwen4",
    expectedContextTokens: 65536,
    supportsTools: true,
    isConversational: true,
    supportedReasoningEfforts: ["none", "minimal", "low", "medium", "high", "xhigh"],
  },
  {
    id: "qwen4-long",
    ggufGroup: "qwen4-128k",
    family: "qwen4",
    expectedContextTokens: 131072,
    supportsTools: true,
    isConversational: true,
    supportedReasoningEfforts: ["none", "minimal", "low", "medium", "high", "xhigh"],
  },
  {
    id: "cellgemma",
    ggufGroup: "cellgemma-16k",
    family: "cellgemma",
    expectedContextTokens: 16384,
    supportsTools: false,
    isConversational: false,
    supportedReasoningEfforts: [],
  },
  {
    id: "google/cellgemma-e4b",
    ggufGroup: "cellgemma-16k",
    family: "cellgemma",
    expectedContextTokens: 16384,
    supportsTools: false,
    isConversational: false,
    supportedReasoningEfforts: [],
  },
];

export function getTempBase(env = process.env) {
  return env.ANCILLA_E2E_TMP || tmpdir();
}

export function createTempDir(prefix = "ancilla-e2e-") {
  return mkdtempSync(join(getTempBase(), prefix));
}

export function removeDirSafe(dirPath) {
  if (!dirPath) return;
  try {
    rmSync(dirPath, { recursive: true, force: true });
  } catch {
    /* ignore best-effort cleanup */
  }
}

export function parseRunnerArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = {
    mode: "mock",
    tier: "all",
    feature: null,
    id: null,
    target: env.ANCILLA_E2E_TARGET || LIVE_SERVER_URL,
    token: null,
    requireLive: false,
    list: false,
    jsonPath: null,
    mdPath: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--mode") {
      opts.mode = next();
    } else if (arg === "--tier") {
      opts.tier = next();
    } else if (arg === "--feature") {
      opts.feature = next().toUpperCase();
    } else if (arg === "--id") {
      opts.id = next();
    } else if (arg === "--target") {
      opts.target = next();
    } else if (arg === "--token") {
      opts.token = next();
    } else if (arg === "--require-live") {
      opts.requireLive = true;
    } else if (arg === "--list") {
      opts.list = true;
    } else if (arg === "--json") {
      opts.jsonPath = next();
    } else if (arg === "--md") {
      opts.mdPath = next();
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (!VALID_MODES.includes(opts.mode)) {
    throw new Error(`Invalid --mode "${opts.mode}". Expected one of: ${VALID_MODES.join(", ")}`);
  }
  if (!VALID_TIERS.includes(opts.tier)) {
    throw new Error(`Invalid --tier "${opts.tier}". Expected one of: ${VALID_TIERS.join(", ")}`);
  }
  if (opts.feature && !/^F\d{2}$/.test(opts.feature)) {
    throw new Error(`Invalid --feature "${opts.feature}". Expected F01..F20.`);
  }
  return opts;
}

export function parseBenchmarkArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = {
    target: env.ANCILLA_E2E_TARGET || LIVE_SERVER_URL,
    unslothUrl: env.ANCILLA_UNSLOTH_URL || LIVE_UNSLOTH_URL,
    outPath: null,
    mdPath: null,
    comparePath: null,
    models: null,
    withUi: true,
    skipCompaction: false,
    timeoutMs: 120_000,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--target") {
      opts.target = next();
    } else if (arg === "--unsloth-url") {
      opts.unslothUrl = next();
    } else if (arg === "--out") {
      opts.outPath = next();
    } else if (arg === "--md") {
      opts.mdPath = next();
    } else if (arg === "--compare") {
      opts.comparePath = next();
    } else if (arg === "--models") {
      opts.models = next()
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--with-ui") {
      opts.withUi = true;
    } else if (arg === "--no-ui") {
      opts.withUi = false;
    } else if (arg === "--skip-compaction") {
      opts.skipCompaction = true;
    } else if (arg === "--timeout-ms") {
      const n = Number.parseInt(next(), 10);
      if (!Number.isFinite(n) || n <= 0) throw new Error("--timeout-ms must be a positive integer");
      opts.timeoutMs = n;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}
