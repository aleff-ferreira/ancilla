import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHeldoutTempDir, getHeldoutTempBase, removeHeldoutDirSafe } from "./tasks.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "../..");
export const DEFAULT_LIVE_URL = "http://127.0.0.1:8787";
export const LIVE_AUTH_TOKEN_PATH = join(homedir(), ".local/share/ancilla-server/auth.token");

const PROXY_ENV_VARS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "http_proxy",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
];

export function scrubLoopbackProxyEnv(envObj = process.env) {
  for (const key of PROXY_ENV_VARS) {
    delete envObj[key];
  }
  const existing = String(envObj.NO_PROXY || envObj.no_proxy || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const merged = new Set(["127.0.0.1", "127.0.0.2", "localhost", "::1", ...existing]);
  const val = [...merged].join(",");
  envObj.NO_PROXY = val;
  envObj.no_proxy = val;
  return envObj;
}

scrubLoopbackProxyEnv(process.env);

export function loadLiveAuthToken(tokenPath = LIVE_AUTH_TOKEN_PATH) {
  if (process.env.ANCILLA_HELDOUT_TOKEN?.trim()) return process.env.ANCILLA_HELDOUT_TOKEN.trim();
  if (process.env.ANCILLA_E2E_TOKEN?.trim()) return process.env.ANCILLA_E2E_TOKEN.trim();
  if (!existsSync(tokenPath)) return null;
  const raw = readFileSync(tokenPath, "utf8").trim();
  return raw.length > 0 ? raw : null;
}

export function createApiClient({ baseUrl = DEFAULT_LIVE_URL, token = null } = {}) {
  const normalizedBase = baseUrl.replace(/\/+$/, "");

  async function request(path, { method = "GET", body, headers = {}, timeoutMs = 30_000, signal } = {}) {
    scrubLoopbackProxyEnv(process.env);
    const url = path.startsWith("http") ? path : `${normalizedBase}${path.startsWith("/") ? "" : "/"}${path}`;
    const reqHeaders = {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    };
    const ctrl = new AbortController();
    const timer = timeoutMs
      ? setTimeout(() => ctrl.abort(new Error(`Request timeout (${timeoutMs}ms): ${method} ${path}`)), timeoutMs)
      : null;
    if (signal) {
      if (signal.aborted) ctrl.abort(signal.reason);
      else signal.addEventListener("abort", () => ctrl.abort(signal.reason), { once: true });
    }
    try {
      const resp = await fetch(url, {
        method,
        headers: reqHeaders,
        body: body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
        signal: ctrl.signal,
      });
      const text = await resp.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return {
        status: resp.status,
        ok: resp.ok,
        headers: Object.fromEntries(resp.headers.entries()),
        text,
        json,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function mustOk(path, opts, label) {
    const r = await request(path, opts);
    if (!r.ok) {
      throw new Error(`${label || path} failed (${r.status}): ${r.text}`);
    }
    return r.json;
  }

  return {
    baseUrl: normalizedBase,
    request,
    getHealth: () => mustOk("/api/health", { method: "GET" }, "GET /api/health"),
    getLocalRuntime: ({ refresh = false } = {}) =>
      mustOk(`/api/local-runtime${refresh ? "?refresh=1" : ""}`, { method: "GET" }, "GET /api/local-runtime"),
    getOrchestratorModels: ({ refresh = true, timeoutMs = 30_000 } = {}) =>
      mustOk(`/api/orchestrator/models${refresh ? "?refresh=1" : ""}`, { method: "GET", timeoutMs }, "GET /api/orchestrator/models"),
    getFleet: ({ refresh = false, timeoutMs = 15_000 } = {}) =>
      mustOk(`/api/companion/fleet${refresh ? "?refresh=1" : ""}`, { method: "GET", timeoutMs }, "GET /api/companion/fleet"),
    patchTitleSettings: (payload = { enabled: false }) =>
      mustOk("/api/title-settings", { method: "PATCH", body: payload }, "PATCH /api/title-settings"),
    createProject: ({ cwd, create = false }) =>
      mustOk("/api/projects", { method: "POST", body: { cwd, create } }, "POST /api/projects"),
    deleteProject: (cwd) =>
      request(`/api/projects?cwd=${encodeURIComponent(cwd)}`, { method: "DELETE" }),
    createSession: ({ cwd, scope = "project", providerId = "codex", accountId = null, modelId = null, approvalMode = "allowAll" }) =>
      mustOk(
        "/api/sessions",
        {
          method: "POST",
          timeoutMs: 60_000,
          body: {
            scope,
            ...(cwd ? { cwd } : {}),
            ...(providerId ? { providerId } : {}),
            ...(accountId !== undefined ? { accountId } : {}),
            ...(modelId ? { modelId } : {}),
            ...(approvalMode ? { approvalMode } : {}),
          },
        },
        "POST /api/sessions",
      ).then((j) => j?.session ?? j),
    deleteSession: (sessionId) =>
      request(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }),
    startRun: (payload) =>
      mustOk("/api/orchestrator/runs", { method: "POST", body: payload, timeoutMs: 30_000 }, "POST /api/orchestrator/runs"),
    getRun: (runId) =>
      mustOk(`/api/orchestrator/runs/${encodeURIComponent(runId)}`, { method: "GET" }, "GET /api/orchestrator/runs/:id"),
    stopRun: (runId, { writeSynthesis = false } = {}) =>
      mustOk(`/api/orchestrator/runs/${encodeURIComponent(runId)}/stop`, { method: "POST", body: { writeSynthesis } }, "POST /api/orchestrator/runs/:id/stop"),
    async waitForRunTerminal(runId, { timeoutMs = 660_000, pollIntervalMs = 750, label = runId } = {}) {
      const started = Date.now();
      const terminal = new Set(["completed", "partial", "failed", "cancelled", "interrupted"]);
      let lastRun = null;
      let lastProgressAt = 0;
      while (Date.now() - started < timeoutMs) {
        const res = await mustOk(`/api/orchestrator/runs/${encodeURIComponent(runId)}`, { method: "GET" }, "GET /api/orchestrator/runs/:id");
        lastRun = res?.run ?? res;
        if (lastRun && terminal.has(lastRun.status)) {
          return { run: lastRun, elapsedMs: Date.now() - started };
        }
        const now = Date.now();
        if (now - lastProgressAt >= 20_000) {
          lastProgressAt = now;
          const activeDispatches = (lastRun?.waves ?? [])
            .flatMap((w) => w.dispatches ?? [])
            .map((d) => `${d.modelId}:${d.status}(${d.activity || ""})`)
            .join(", ");
          console.error(`[heldout-eval] ${label} elapsed=${Math.round((now - started) / 1000)}s phase=${lastRun?.phase} [${activeDispatches}]`);
        }
        await new Promise((r) => setTimeout(r, pollIntervalMs));
      }
      const activeDispatches = (lastRun?.waves ?? [])
        .flatMap((w) => w.dispatches ?? [])
        .map((d) => `${d.modelId}:${d.status}(${d.activity || ""})`)
        .join(", ");
      throw new Error(`Timed out after ${timeoutMs}ms waiting for run ${runId} (${label}, status=${lastRun?.status}, phase=${lastRun?.phase}, dispatches=[${activeDispatches}])`);
    },
  };
}

/**
 * Ensures live :8787 has no resident GPU 0 instances before local GPU runs start,
 * preventing cross-daemon VRAM contention on 1x24GB GPU 0.
 */
export async function assertLiveGpu0Idle({ targetUrl = DEFAULT_LIVE_URL, token = null } = {}) {
  const effectiveToken = token ?? loadLiveAuthToken();
  if (!effectiveToken) return { checked: false, reason: "no-live-token" };
  const client = createApiClient({ baseUrl: targetUrl, token: effectiveToken });
  try {
    const lr = await client.getLocalRuntime({ refresh: false });
    const instances = Array.isArray(lr?.instances) ? lr.instances : [];
    if (instances.length > 0) {
      throw new Error(
        `GPU 0 contention detected on ${targetUrl}: ${instances.length} active instance(s): ${instances.map((i) => i.modelId || i.id).join(", ")}`,
      );
    }
    return { checked: true, instances: [] };
  } catch (err) {
    if (String(err?.message || "").includes("GPU 0 contention")) throw err;
    return { checked: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

const activeChildren = new Set();
process.once("exit", () => {
  for (const child of activeChildren) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }
  activeChildren.clear();
});

/**
 * Spawns an isolated built M2+M3 server (`packages/server/dist/src/cli.js`) on 127.0.0.1:0
 * using REAL $HOME so `codex`, `muse`, and `ancilla-local:runtime` are discovered without polluting live DB.
 */
export async function spawnHeldoutServer({
  workspaceRoot = null,
  realHome = process.env.HOME || homedir(),
  startupTimeoutMs = 30_000,
  modelPollTimeoutMs = 30_000,
} = {}) {
  const cliPath = join(REPO_ROOT, "packages/server/dist/src/cli.js");
  if (!existsSync(cliPath)) {
    throw new Error(`Compiled server cli.js not found at ${cliPath}`);
  }

  await assertLiveGpu0Idle();

  const rootTmp = createHeldoutTempDir("heldout-srv-");
  const dataDir = join(rootTmp, "data");
  const wsDir = workspaceRoot || getHeldoutTempBase();
  const token = randomBytes(24).toString("hex");
  const args = [
    cliPath,
    "--host",
    "127.0.0.1",
    "--port",
    "0",
    "--data-dir",
    dataDir,
    "--token",
    token,
    "--no-mdns",
    "--close-on-stdin-eof",
    "--workspace-root",
    wsDir,
  ];
  const env = scrubLoopbackProxyEnv({
    ...process.env,
    HOME: realHome,
  });

  const proc = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  activeChildren.add(proc);

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    activeChildren.delete(proc);
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.stdin?.end();
      } catch {
        /* ignore */
      }
      proc.kill("SIGTERM");
      await new Promise((resolveExit) => {
        const timer = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
            /* ignore */
          }
          resolveExit();
        }, 5_000);
        proc.once("exit", () => {
          clearTimeout(timer);
          resolveExit();
        });
      });
    }
    removeHeldoutDirSafe(rootTmp);
  }

  let stdout = "";
  let stderr = "";
  let baseUrl;
  try {
    baseUrl = await new Promise((resolveReady, rejectReady) => {
      const timer = setTimeout(() => {
        rejectReady(new Error(`cli.js timed out waiting for listening URL.\nstdout=${stdout}\nstderr=${stderr}`));
      }, startupTimeoutMs);
      proc.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
        const m = /ancilla-server listening on (http:\/\/[^\s]+)/.exec(stdout);
        if (m) {
          clearTimeout(timer);
          resolveReady(m[1]);
        }
      });
      proc.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });
      proc.once("exit", (code, sig) => {
        clearTimeout(timer);
        rejectReady(new Error(`cli.js exited early (code=${code}, sig=${sig}).\nstdout=${stdout}\nstderr=${stderr}`));
      });
    });

    const client = createApiClient({ baseUrl, token });
    await client.patchTitleSettings({ enabled: false });

    // Poll /api/orchestrator/models?refresh=1 until both local qwen4 and codex are available
    const pollStart = Date.now();
    let readyCatalog = null;
    while (Date.now() - pollStart < modelPollTimeoutMs) {
      const cat = await client.getOrchestratorModels({ refresh: true }).catch(() => null);
      const models = Array.isArray(cat?.models) ? cat.models : [];
      const hasQwen = models.some((m) => m.available !== false && m.modelId === "qwen4" && m.locality === "local");
      const hasCodex = models.some((m) => m.available !== false && m.providerId === "codex");
      if (hasQwen && hasCodex) {
        readyCatalog = cat;
        break;
      }
      await new Promise((r) => setTimeout(r, 1_000));
    }
    if (!readyCatalog) {
      throw new Error(`Timed out waiting for qwen4 + codex models on isolated server ${baseUrl}`);
    }

    return {
      baseUrl,
      token,
      dataDir,
      client,
      catalog: readyCatalog,
      get stdout() {
        return stdout;
      },
      get stderr() {
        return stderr;
      },
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}

export async function withTargetServer({ targetUrl = null, token = null } = {}, fn) {
  if (targetUrl) {
    const effectiveToken = token ?? loadLiveAuthToken();
    if (!effectiveToken) {
      throw new Error("Target URL specified without --token and live auth.token was not found.");
    }
    const client = createApiClient({ baseUrl: targetUrl, token: effectiveToken });
    const health = await client.getHealth();
    if (!health?.ok) throw new Error(`Target server ${targetUrl} unhealthy`);
    const catalog = await client.getOrchestratorModels({ refresh: true });
    return fn({ baseUrl: targetUrl, token: effectiveToken, client, catalog, isolated: false });
  }

  const srv = await spawnHeldoutServer();
  try {
    return await fn({ baseUrl: srv.baseUrl, token: srv.token, client: srv.client, catalog: srv.catalog, isolated: true });
  } finally {
    await srv.close();
  }
}
