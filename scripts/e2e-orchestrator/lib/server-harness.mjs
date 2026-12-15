import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  FIXTURE_WORKSPACE_DIR,
  LIVE_SERVER_URL,
  REPO_ROOT,
  copyFixtureWorkspace,
  createCleanLoopbackEnv,
  createTempDir,
  loadLiveAuthToken,
  registerCleanup,
  removeDirSafe,
  scrubLoopbackProxyEnv,
} from "./config.mjs";
import { createSseStreamParser } from "./contracts.mjs";
import { GateTestError } from "./report.mjs";

scrubLoopbackProxyEnv(process.env);

const activeChildren = new Set();

function cleanupAllActiveChildren() {
  for (const child of activeChildren) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }
  activeChildren.clear();
}

process.once("exit", cleanupAllActiveChildren);

export function createApiClient({ baseUrl = LIVE_SERVER_URL, token = null } = {}) {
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

  async function getHealth() {
    return mustOk("/api/health", { method: "GET" }, "GET /api/health");
  }

  async function patchTitleSettings(payload = { enabled: false }) {
    return mustOk("/api/title-settings", { method: "PATCH", body: payload }, "PATCH /api/title-settings");
  }

  async function createProject({ cwd, create = false } = {}) {
    return mustOk("/api/projects", { method: "POST", body: { cwd, create } }, "POST /api/projects");
  }

  async function createSession({
    cwd,
    scope = "project",
    providerId = "api",
    accountId = null,
    modelId = null,
    approvalMode = "allowAll",
  } = {}) {
    const body = {
      scope,
      ...(cwd ? { cwd } : {}),
      ...(providerId ? { providerId } : {}),
      ...(accountId !== undefined ? { accountId } : {}),
      ...(modelId ? { modelId } : {}),
      ...(approvalMode ? { approvalMode } : {}),
    };
    const json = await mustOk("/api/sessions", { method: "POST", body }, "POST /api/sessions");
    return json?.session ?? json;
  }

  async function deleteSession(sessionId) {
    return request(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
  }

  async function upsertProviderAccount(payload) {
    const body = payload.id && payload.upsert === undefined ? { upsert: true, ...payload } : payload;
    const json = await mustOk("/api/providers/accounts", { method: "POST", body }, "POST /api/providers/accounts");
    return json?.account ?? json;
  }

  async function deleteProviderAccount(accountId) {
    return mustOk(`/api/providers/accounts/${encodeURIComponent(accountId)}`, { method: "DELETE" }, "DELETE /api/providers/accounts");
  }

  async function getProviders({ refresh = false } = {}) {
    return mustOk(`/api/providers${refresh ? "?refresh=1" : ""}`, { method: "GET" }, "GET /api/providers");
  }

  async function getOrchestratorModels({ refresh = true, timeoutMs } = {}) {
    return mustOk(
      `/api/orchestrator/models${refresh ? "?refresh=1" : ""}`,
      { method: "GET", ...(timeoutMs ? { timeoutMs } : {}) },
      "GET /api/orchestrator/models",
    );
  }

  async function compileBlueprint(payload) {
    return mustOk("/api/orchestrator/blueprint", { method: "POST", body: payload }, "POST /api/orchestrator/blueprint");
  }

  async function startRun(payload) {
    return mustOk("/api/orchestrator/runs", { method: "POST", body: payload }, "POST /api/orchestrator/runs");
  }

  async function getRun(runId) {
    return mustOk(`/api/orchestrator/runs/${encodeURIComponent(runId)}`, { method: "GET" }, "GET /api/orchestrator/runs/:id");
  }

  async function listRuns(sessionId) {
    return mustOk(
      `/api/orchestrator/runs?sessionId=${encodeURIComponent(sessionId)}`,
      { method: "GET" },
      "GET /api/orchestrator/runs",
    );
  }

  async function stopRun(runId, { writeSynthesis = true } = {}) {
    return mustOk(
      `/api/orchestrator/runs/${encodeURIComponent(runId)}/stop`,
      { method: "POST", body: { writeSynthesis } },
      "POST /api/orchestrator/runs/:id/stop",
    );
  }

  async function resumeRun(runId) {
    return mustOk(
      `/api/orchestrator/runs/${encodeURIComponent(runId)}/resume`,
      { method: "POST", body: {} },
      "POST /api/orchestrator/runs/:id/resume",
    );
  }

  async function getRunEvents(runId, { afterSeq = 0 } = {}) {
    return mustOk(
      `/api/orchestrator/runs/${encodeURIComponent(runId)}/events?afterSeq=${encodeURIComponent(String(afterSeq))}`,
      { method: "GET" },
      "GET /api/orchestrator/runs/:id/events",
    );
  }

  async function injectRunEvent(runId, payload) {
    return mustOk(
      `/api/orchestrator/runs/${encodeURIComponent(runId)}/events`,
      { method: "POST", body: payload },
      "POST /api/orchestrator/runs/:id/events",
    );
  }

  async function openEventsSse({ lastEventId, timeoutMs = 10_000 } = {}) {
    scrubLoopbackProxyEnv(process.env);
    const ctrl = new AbortController();
    const q = lastEventId !== undefined ? `?lastEventId=${encodeURIComponent(String(lastEventId))}` : "";
    const resp = await fetch(`${normalizedBase}/api/events${q}`, {
      method: "GET",
      headers: {
        accept: "text/event-stream",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      signal: ctrl.signal,
    });
    if (!resp.ok || !resp.body) {
      const txt = await resp.text().catch(() => "");
      throw new Error(`Failed to open SSE /api/events: HTTP ${resp.status} ${txt}`);
    }

    const parser = createSseStreamParser();
    const decoder = new TextDecoder();
    const events = [];
    const orchestratorRunEvents = [];
    const waiters = [];
    let helloSeen = false;
    let streamError = null;
    let ended = false;

    const notifyWaiters = () => {
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (w.predicate()) {
          waiters.splice(i, 1);
          w.resolve();
        }
      }
    };

    const readerTask = (async () => {
      try {
        for await (const chunk of resp.body) {
          const frames = parser.push(decoder.decode(chunk, { stream: true }));
          for (const frame of frames) {
            if (frame.event === "ping") continue;
            const entry = {
              id: frame.id,
              event: frame.event,
              data: frame.data,
              json: frame.json,
              receivedAt: Date.now(),
            };
            events.push(entry);
            if (entry.event === "ancilla" && entry.json?.type === "hello") {
              helloSeen = true;
            }
            if (entry.event === "ancilla" && entry.json?.type === "orchestrator-run") {
              orchestratorRunEvents.push(entry.json);
            }
            notifyWaiters();
          }
        }
      } catch (err) {
        if (!ctrl.signal.aborted) {
          streamError = err;
        }
      } finally {
        ended = true;
        notifyWaiters();
      }
    })();

    const waitUntil = async (predicate, waitTimeoutMs = timeoutMs, label = "SSE condition") => {
      if (predicate()) return;
      if (ended) throw new Error(`SSE stream ended before ${label}${streamError ? `: ${streamError.message}` : ""}`);
      await new Promise((resolvePromise, rejectPromise) => {
        const entry = {
          predicate: () => predicate() || ended,
          resolve: () => {
            clearTimeout(timer);
            if (predicate()) resolvePromise();
            else rejectPromise(new Error(`SSE stream ended before ${label}${streamError ? `: ${streamError.message}` : ""}`));
          },
        };
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          rejectPromise(new Error(`Timed out after ${waitTimeoutMs}ms waiting for ${label}`));
        }, waitTimeoutMs);
        waiters.push(entry);
      });
    };

    await waitUntil(() => helloSeen, timeoutMs, "SSE hello frame");

    return {
      events,
      orchestratorRunEvents,
      waitUntil,
      async close() {
        ctrl.abort();
        await readerTask.catch(() => undefined);
      },
    };
  }

  async function waitForRunTerminal(runId, { timeoutMs = 25_000, pollIntervalMs = 100 } = {}) {
    const started = Date.now();
    const terminal = new Set(["completed", "partial", "failed", "cancelled", "interrupted"]);
    let lastRun = null;
    while (Date.now() - started < timeoutMs) {
      const res = await getRun(runId);
      lastRun = res?.run ?? res;
      if (lastRun && terminal.has(lastRun.status)) {
        return { run: lastRun, elapsedMs: Date.now() - started };
      }
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
    throw new Error(
      `Timed out waiting ${timeoutMs}ms for run ${runId} terminal state (last status=${lastRun?.status}, phase=${lastRun?.phase})`,
    );
  }

  async function getFleet({ refresh = false, timeoutMs } = {}) {
    return mustOk(
      `/api/companion/fleet${refresh ? "?refresh=1" : ""}`,
      { method: "GET", ...(timeoutMs ? { timeoutMs } : {}) },
      "GET /api/companion/fleet",
    );
  }

  async function getLocalRuntime({ refresh = false } = {}) {
    return mustOk(`/api/local-runtime${refresh ? "?refresh=1" : ""}`, { method: "GET" }, "GET /api/local-runtime");
  }

  async function getUsage({ days = 1, tz } = {}) {
    const qs = new URLSearchParams();
    if (days !== undefined) qs.set("days", String(days));
    if (tz) qs.set("tz", tz);
    return mustOk(`/api/usage?${qs.toString()}`, { method: "GET" }, "GET /api/usage");
  }

  async function getMeshInfo() {
    return request("/api/mesh/info", { method: "GET" });
  }

  return {
    baseUrl: normalizedBase,
    request,
    getHealth,
    patchTitleSettings,
    createProject,
    createSession,
    deleteSession,
    upsertProviderAccount,
    deleteProviderAccount,
    getProviders,
    getOrchestratorModels,
    compileBlueprint,
    startRun,
    getRun,
    listRuns,
    stopRun,
    resumeRun,
    getRunEvents,
    injectRunEvent,
    openEventsSse,
    waitForRunTerminal,
    getFleet,
    getLocalRuntime,
    getUsage,
    getMeshInfo,
  };
}

/**
 * Spawns an isolated packages/server/dist/src/cli.js instance on 127.0.0.1:0.
 * Never touches live ~/.local/share/ancilla-server or --tunnel.
 */
export async function spawnIsolatedServer(options = {}) {
  const cliPath = join(REPO_ROOT, "packages/server/dist/src/cli.js");
  if (!existsSync(cliPath)) {
    throw new Error(`Compiled cli.js not found at ${cliPath}. Run workspace builds first.`);
  }

  const rootTmp = createTempDir("ancilla-e2e-orch-srv-");
  const dataDir = options.dataDir || join(rootTmp, "data");
  const homeDir = options.homeDir || join(rootTmp, "home");
  const workspaceDir = options.workspaceDir || (await copyFixtureWorkspace(FIXTURE_WORKSPACE_DIR));
  const ownsWorkspace = !options.workspaceDir;
  const token = options.token ?? randomBytes(24).toString("hex");

  const args = [
    cliPath,
    "--port",
    String(options.port ?? 0),
    "--host",
    options.host ?? "127.0.0.1",
    "--data-dir",
    dataDir,
    "--token",
    token,
    "--no-mdns",
    "--close-on-stdin-eof",
    "--workspace-root",
    workspaceDir,
  ];
  if (Array.isArray(options.extraArgs)) {
    args.push(...options.extraArgs);
  }

  const basePath = process.env.PATH || "/usr/local/bin:/usr/bin:/bin";
  const effectivePath = options.fakeBinDir ? `${options.fakeBinDir}:${basePath}` : basePath;
  const env = createCleanLoopbackEnv({
    HOME: homeDir,
    PATH: effectivePath,
    ...(options.env || {}),
  });

  const proc = spawn(process.execPath, args, {
    cwd: options.cwd || REPO_ROOT,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  activeChildren.add(proc);
  registerCleanup(closeServer);
  let closed = false;
  async function closeServer() {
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
        const killTimer = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
            /* ignore */
          }
          resolveExit();
        }, 5_000);
        proc.once("exit", () => {
          clearTimeout(killTimer);
          resolveExit();
        });
      });
    }
    removeDirSafe(rootTmp);
    if (ownsWorkspace) {
      removeDirSafe(workspaceDir);
    }
  }

  let stdout = "";
  let stderr = "";
  let listeningUrl;
  try {
    listeningUrl = await new Promise((resolveReady, rejectReady) => {
      const timer = setTimeout(() => {
        rejectReady(new Error(`cli.js timed out waiting for listening URL.\nstdout=${stdout}\nstderr=${stderr}`));
      }, options.startupTimeoutMs ?? 20_000);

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
  } catch (err) {
    closed = true;
    activeChildren.delete(proc);
    try {
      proc.kill("SIGKILL");
    } catch {
      /* ignore */
    }
    removeDirSafe(rootTmp);
    if (ownsWorkspace) removeDirSafe(workspaceDir);
    throw err;
  }

  const client = createApiClient({ baseUrl: listeningUrl, token });
  if (options.disableTitleGeneration !== false) {
    await client.patchTitleSettings({ enabled: false });
  }

  const parsedUrl = new URL(listeningUrl);

  return {
    proc,
    baseUrl: listeningUrl,
    port: Number(parsedUrl.port),
    token,
    dataDir,
    homeDir,
    workspaceDir,
    client,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    close: closeServer,
  };
}

/**
 * Read-only, non-mutating hardware/catalog probes for `--mode live`.
 */
export async function probeLiveReadOnly({ targetUrl = LIVE_SERVER_URL, token = null } = {}) {
  const effectiveToken = token ?? loadLiveAuthToken();
  if (!effectiveToken) {
    throw new GateTestError("Live server auth token not found; supply --token or ANCILLA_E2E_TOKEN.");
  }
  const client = createApiClient({ baseUrl: targetUrl, token: effectiveToken });
  let health;
  try {
    health = await client.getHealth();
  } catch (err) {
    throw new GateTestError(`Live server unreachable at ${targetUrl}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!health?.ok) {
    throw new GateTestError(`Live server at ${targetUrl} did not report ok: true`);
  }
  const fleetStarted = Date.now();
  const [fleet, models, localRuntime] = await Promise.all([
    client
      .getFleet({ refresh: false })
      .then((snap) => ({ snap, durationMs: Date.now() - fleetStarted }))
      .catch((err) => ({ snap: { error: err.message }, durationMs: Date.now() - fleetStarted })),
    client.getOrchestratorModels({ refresh: false }).catch((err) => ({ error: err.message })),
    client.getLocalRuntime({ refresh: false }).catch((err) => ({ error: err.message })),
  ]);
  return {
    targetUrl,
    health,
    fleet: fleet.snap,
    fleetDurationMs: fleet.durationMs,
    models,
    localRuntime,
  };
}
