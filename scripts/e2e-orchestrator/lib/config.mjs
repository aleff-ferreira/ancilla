import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { cp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const cleanupScopeStorage = new AsyncLocalStorage();

export function registerCleanup(fn) {
  if (typeof fn !== "function") return;
  const list = cleanupScopeStorage.getStore();
  if (Array.isArray(list)) {
    list.push(fn);
  }
}

export async function runWithCleanupScope(fn) {
  const cleanups = [];
  return cleanupScopeStorage.run(cleanups, async () => {
    try {
      return await fn({
        onCleanup: (cb) => {
          if (typeof cb === "function") cleanups.push(cb);
        },
      });
    } finally {
      for (let i = cleanups.length - 1; i >= 0; i -= 1) {
        try {
          await cleanups[i]();
        } catch {
          /* best-effort cleanup */
        }
      }
    }
  });
}

export const SUITE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO_ROOT = resolve(SUITE_ROOT, "../..");
export const FIXTURE_WORKSPACE_DIR = join(SUITE_ROOT, "fixtures", "workspace-sample");

export const LIVE_SERVER_URL = "http://127.0.0.1:8787";
export const LIVE_AUTH_TOKEN_PATH = join(homedir(), ".local/share/ancilla-server/auth.token");

export const VALID_MODES = ["smoke", "mock", "live", "all"];
export const VALID_TIERS = ["1", "2", "3", "4", "all"];
export const VALID_TRACKS = ["all", "placement", "collective"];
export const PLACEMENT_FEATURES = ["F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11"];
export const COLLECTIVE_FEATURES = ["F12", "F13", "F14", "F15", "F16", "F17", "F18", "F19"];
export const ORCH_FEATURES = [...PLACEMENT_FEATURES, ...COLLECTIVE_FEATURES];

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
  const merged = new Set(["127.0.0.1", "127.0.0.2", "localhost", "::1", ...existing]);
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

export function getTempBase(env = process.env) {
  const base = env.ANCILLA_E2E_TMP || tmpdir();
  mkdirSync(base, { recursive: true });
  return base;
}

export function createTempDir(prefix = "ancilla-e2e-orch-") {
  const dir = mkdtempSync(join(getTempBase(), prefix));
  registerCleanup(() => removeDirSafe(dir));
  return dir;
}

export function removeDirSafe(dirPath) {
  if (!dirPath) return;
  try {
    rmSync(dirPath, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
}

export async function copyFixtureWorkspace(srcDir = FIXTURE_WORKSPACE_DIR, prefix = "ancilla-e2e-orch-ws-") {
  const dest = createTempDir(prefix);
  await cp(resolve(srcDir), dest, { recursive: true });
  return dest;
}

export function normalizeFeatureFlag(raw) {
  const up = String(raw || "").trim().toUpperCase();
  if (/^F0([3-9])$/.test(up)) return `F${up.slice(2)}`;
  return up;
}

export function getFeaturesForTrack(track = "all") {
  if (track === "all") return [...ORCH_FEATURES];
  if (track === "placement") return [...PLACEMENT_FEATURES];
  if (track === "collective") return [...COLLECTIVE_FEATURES];
  throw new Error(`Invalid --track "${track}". Expected one of: ${VALID_TRACKS.join(", ")}`);
}

export function resolveEntryTrack(entryOrFeature) {
  if (entryOrFeature && typeof entryOrFeature === "object") {
    if (typeof entryOrFeature.track === "string" && entryOrFeature.track.trim().length > 0) {
      const explicit = entryOrFeature.track.trim().toLowerCase();
      if (explicit === "placement" || explicit === "collective") return explicit;
    }
    const primary = normalizeFeatureFlag(entryOrFeature.feature);
    if (COLLECTIVE_FEATURES.includes(primary)) return "collective";
    if (PLACEMENT_FEATURES.includes(primary)) return "placement";
    if (
      Array.isArray(entryOrFeature.features) &&
      entryOrFeature.features.some((f) => COLLECTIVE_FEATURES.includes(normalizeFeatureFlag(f)))
    ) {
      return "collective";
    }
    return "placement";
  }
  const norm = normalizeFeatureFlag(entryOrFeature);
  if (COLLECTIVE_FEATURES.includes(norm)) return "collective";
  return "placement";
}

export function matchesTrackFilter(entry, track = "all") {
  if (!track || track === "all") return true;
  return resolveEntryTrack(entry) === track;
}

export function parseRunnerArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = {
    mode: "mock",
    track: "all",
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

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    let flag = raw;
    let inlineVal = null;
    if (raw.startsWith("--") && raw.includes("=")) {
      const eq = raw.indexOf("=");
      flag = raw.slice(0, eq);
      inlineVal = raw.slice(eq + 1);
    }

    const takeValue = () => {
      if (inlineVal !== null) return inlineVal;
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
      i += 1;
      return argv[i];
    };

    const rejectInline = () => {
      if (inlineVal !== null) throw new Error(`${flag} does not accept an inline value`);
    };

    if (flag === "--help" || flag === "-h") {
      rejectInline();
      opts.help = true;
    } else if (flag === "--mode") {
      opts.mode = takeValue();
    } else if (flag === "--track") {
      opts.track = takeValue();
    } else if (flag === "--tier") {
      opts.tier = takeValue();
    } else if (flag === "--feature") {
      opts.feature = normalizeFeatureFlag(takeValue());
    } else if (flag === "--id") {
      opts.id = takeValue();
    } else if (flag === "--target") {
      opts.target = takeValue();
    } else if (flag === "--token") {
      opts.token = takeValue();
    } else if (flag === "--require-live") {
      rejectInline();
      opts.requireLive = true;
    } else if (flag === "--list") {
      rejectInline();
      opts.list = true;
    } else if (flag === "--json") {
      opts.jsonPath = takeValue();
    } else if (flag === "--md") {
      opts.mdPath = takeValue();
    } else {
      throw new Error(`Unknown CLI argument: ${raw}`);
    }
  }

  if (!VALID_MODES.includes(opts.mode)) {
    throw new Error(`Invalid --mode "${opts.mode}". Expected one of: ${VALID_MODES.join(", ")}`);
  }
  if (!VALID_TRACKS.includes(opts.track)) {
    throw new Error(`Invalid --track "${opts.track}". Expected one of: ${VALID_TRACKS.join(", ")}`);
  }
  if (!VALID_TIERS.includes(opts.tier)) {
    throw new Error(`Invalid --tier "${opts.tier}". Expected one of: ${VALID_TIERS.join(", ")}`);
  }
  if (opts.feature && !ORCH_FEATURES.includes(opts.feature)) {
    throw new Error(`Invalid --feature "${opts.feature}". Expected one of: ${ORCH_FEATURES.join(", ")}`);
  }
  return opts;
}
