import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { cp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GateTestError, SkipTestError } from "./report.mjs";

export { GateTestError, SkipTestError };

export const SUITE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO_ROOT = resolve(SUITE_ROOT, "../../..");
export const FIXTURE_WORKSPACE_DIR = join(SUITE_ROOT, "fixtures", "workspace-sample");
export const GTK3_FIXTURE_SCRIPT = join(SUITE_ROOT, "fixtures", "gtk3_target_app.py");

export const LIVE_SERVER_URL = "http://127.0.0.1:8787";
export const LIVE_AUTH_TOKEN_PATH = join(homedir(), ".local/share/ancilla-server/auth.token");

export const VALID_MODES = ["mock", "live", "gui", "all"];
export const VALID_TIERS = ["1", "2", "3", "4", "all"];
export const MACHINE_FEATURES = [
  "F01", "F02", "F03", "F04", "F05",
  "F06", "F07", "F08", "F09", "F10",
];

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

const activeChildPids = new Set();
let exitSweepInstalled = false;

function ensureExitSweep() {
  if (exitSweepInstalled) return;
  exitSweepInstalled = true;
  process.once("exit", () => {
    for (const targetPid of [...activeChildPids]) {
      try {
        process.kill(targetPid, "SIGKILL");
      } catch {
        /* ignore ESRCH */
      }
    }
    activeChildPids.clear();
  });
}

export function trackChildPid(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid === 0) return;
  ensureExitSweep();
  activeChildPids.add(pid);
}

export function untrackChildPid(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid === 0) return;
  activeChildPids.delete(pid);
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

export function removeDirSafe(dirPath) {
  if (!dirPath) return;
  try {
    rmSync(dirPath, { recursive: true, force: true });
  } catch {
    /* ignore best-effort cleanup */
  }
}

export function createTempDir(prefix = "ancilla-e2e-mc-") {
  const dir = mkdtempSync(join(getTempBase(), prefix));
  registerCleanup(() => removeDirSafe(dir));
  return dir;
}

export async function copyFixtureWorkspace(srcDir = FIXTURE_WORKSPACE_DIR, prefix = "ancilla-e2e-mc-ws-") {
  const dest = createTempDir(prefix);
  await cp(resolve(srcDir), dest, { recursive: true });
  return dest;
}

export function normalizeFeatureFlag(raw) {
  const up = String(raw || "").trim().toUpperCase();
  if (/^F([1-9])$/.test(up)) return `F0${up.slice(1)}`;
  return up;
}

export function parseRunnerArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = {
    mode: "mock",
    tier: "all",
    feature: null,
    id: null,
    target: env.ANCILLA_E2E_TARGET || LIVE_SERVER_URL,
    targetExplicit: Boolean(env.ANCILLA_E2E_TARGET),
    token: null,
    tokenExplicit: Boolean(env.ANCILLA_E2E_TOKEN?.trim()),
    requireLive: false,
    list: false,
    strictParity: false,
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
    } else if (flag === "--tier") {
      opts.tier = takeValue();
    } else if (flag === "--feature") {
      opts.feature = normalizeFeatureFlag(takeValue());
    } else if (flag === "--id") {
      opts.id = takeValue();
    } else if (flag === "--target") {
      opts.target = takeValue();
      opts.targetExplicit = true;
    } else if (flag === "--token") {
      opts.token = takeValue();
      opts.tokenExplicit = true;
    } else if (flag === "--require-live") {
      rejectInline();
      opts.requireLive = true;
    } else if (flag === "--list") {
      rejectInline();
      opts.list = true;
    } else if (flag === "--strict-parity") {
      rejectInline();
      opts.strictParity = true;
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
  if (!VALID_TIERS.includes(opts.tier)) {
    throw new Error(`Invalid --tier "${opts.tier}". Expected one of: ${VALID_TIERS.join(", ")}`);
  }
  if (opts.feature && !MACHINE_FEATURES.includes(opts.feature)) {
    throw new Error(`Invalid --feature "${opts.feature}". Expected one of: ${MACHINE_FEATURES.join(", ")}`);
  }
  return opts;
}
