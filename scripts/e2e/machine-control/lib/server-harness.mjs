import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import {
  LIVE_SERVER_URL,
  REPO_ROOT,
  createCleanLoopbackEnv,
  getTempBase,
  loadLiveAuthToken,
  registerCleanup,
  scrubLoopbackProxyEnv,
  trackChildPid,
  untrackChildPid,
} from "./config.mjs";
import { assertZeroSessionLeak, createSseStreamParser } from "./contracts.mjs";

export { assertZeroSessionLeak };

scrubLoopbackProxyEnv(process.env);

const require = createRequire(import.meta.url);

export function loadDaemonDist() {
  return require(join(REPO_ROOT, "packages/daemon/dist/src/index.js"));
}

export function loadDaemonModule(relPath) {
  return require(join(REPO_ROOT, "packages/daemon/dist/src", relPath));
}

export function loadServerModule(relPath) {
  const fullPath = join(REPO_ROOT, "packages/server/dist/src", relPath);
  if (!existsSync(fullPath)) {
    throw new Error(
      `Compiled server module not found at ${fullPath}. Build via: npm run build --workspace @ancilla/daemon --workspace @ancilla/ui --workspace @ancilla/server`,
    );
  }
  return require(fullPath);
}

export function createFakeMspConnection(overrides = {}) {
  const calls = [];
  const requests = [];
  const replies = new Map(Object.entries(overrides));
  let handler = null;
  const answer = (method, params) => {
    const reply = replies.get(method);
    if (reply instanceof Error) throw reply;
    if (typeof reply === "function") return reply(params);
    return reply ?? { ok: true };
  };
  return {
    calls,
    requests,
    replies,
    async command(method, params = {}) {
      calls.push({ method, params });
      return answer(method, params);
    },
    async request(method, params = {}) {
      requests.push({ method, params });
      return answer(method, params);
    },
    onNotification(fn) {
      handler = fn;
    },
    notify(method, params) {
      handler?.({ method, params });
    },
  };
}

export function createFakeHostFactory(connection = createFakeMspConnection()) {
  const targets = [];
  return {
    connection,
    targets,
    hostFactory(target) {
      targets.push(target);
      return {
        async start() {
          return { initializeResult: { serverInfo: { name: "muse", version: "1.1.1" } } };
        },
        connection,
        async close() {
          return { code: 0, signal: null };
        },
        onExit() {},
      };
    },
  };
}

export function createApiClient({ baseUrl = LIVE_SERVER_URL, token = null, mcpToken = null } = {}) {
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const createdSessions = new Set();
  const createdProjects = new Set();
  const createdTempDirs = new Set();

  async function request(path, { method = "GET", body, headers = {}, timeoutMs = 30_000, signal, skipAuth = false } = {}) {
    scrubLoopbackProxyEnv(process.env);
    const url = path.startsWith("http")
      ? path
      : `${normalizedBase}${path.startsWith("/") ? "" : "/"}${path}`;

    const hasExplicitAuth = Object.keys(headers).some(
      (k) => k.toLowerCase() === "authorization" || k.toLowerCase() === "x-ancilla-mcp-token",
    );
    const reqHeaders = {
      ...(!skipAuth && !hasExplicitAuth && token ? { authorization: `Bearer ${token}` } : {}),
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

  async function openEventStream({ lastEventId, timeoutMs = 10_000 } = {}) {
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
            if (entry.json?.type === "hello") helloSeen = true;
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
      waitUntil,
      async close() {
        ctrl.abort();
        await readerTask.catch(() => undefined);
      },
    };
  }

  async function getSessions(query = "") {
    const r = await request(`/api/sessions${query}`);
    if (!r.ok) throw new Error(`GET /api/sessions failed (${r.status}): ${r.text}`);
    return r.json?.sessions || [];
  }

  async function getProviders(refresh = false) {
    const r = await request(`/api/providers${refresh ? "?refresh=1" : ""}`);
    if (!r.ok) throw new Error(`GET /api/providers failed (${r.status}): ${r.text}`);
    return r.json;
  }

  async function getModels({ providerId, accountId, sessionId, refresh = false } = {}) {
    const params = new URLSearchParams();
    if (providerId) params.set("providerId", providerId);
    if (accountId) params.set("accountId", accountId);
    if (sessionId) params.set("sessionId", sessionId);
    if (refresh) params.set("refresh", "1");
    const qs = params.toString();
    const r = await request(`/api/models${qs ? `?${qs}` : ""}`);
    if (!r.ok) throw new Error(`GET /api/models failed (${r.status}): ${r.text}`);
    return r.json;
  }

  async function registerProviderAccount(payload) {
    const r = await request("/api/providers/accounts", { method: "POST", body: payload });
    if (!r.ok) throw new Error(`POST /api/providers/accounts failed (${r.status}): ${r.text}`);
    return r.json?.account;
  }

  async function registerOpenAiAccount({
    name = "E2E Mock OpenAI",
    apiBaseUrl,
    defaultModelId = "mock-gpt",
    customModels,
    id,
    apiKey,
  } = {}) {
    if (!apiBaseUrl) throw new Error("registerOpenAiAccount requires apiBaseUrl");
    return registerProviderAccount({
      providerId: "api",
      apiKind: "openai",
      name,
      apiBaseUrl,
      defaultModelId,
      ...(customModels !== undefined ? { customModels } : {}),
      ...(id ? { id } : {}),
      ...(apiKey !== undefined ? { apiKey } : {}),
    });
  }

  async function configureAssistantBrain({
    baseUrl,
    model = "mock-gpt",
    local = false,
    apiKey = local ? undefined : "mock-key",
    label = "E2E Mock",
    defaultProject,
  } = {}) {
    if (!baseUrl) throw new Error("configureAssistantBrain requires baseUrl");
    const payload = {
      brain: {
        kind: "openai",
        baseUrl,
        model,
        local,
        label,
      },
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(defaultProject !== undefined ? { defaultProject } : {}),
    };
    const r = await request("/api/voice/settings", { method: "PATCH", body: payload });
    if (!r.ok) throw new Error(`PATCH /api/voice/settings failed (${r.status}): ${r.text}`);
    return r.json;
  }

  async function sendAssistantTurn(
    conversationId = "e2e-machine-conv",
    {
      text,
      source = "text",
      project,
      activeSessionId,
      createIfMissing = true,
      clientTurnId,
      deviceId,
      title,
      timeoutMs = 60_000,
    } = {},
  ) {
    const r = await request(`/api/companion/conversations/${encodeURIComponent(conversationId)}/turns`, {
      method: "POST",
      timeoutMs,
      body: {
        text,
        source,
        createIfMissing,
        ...(project !== undefined ? { project } : {}),
        ...(activeSessionId !== undefined ? { activeSessionId } : {}),
        ...(clientTurnId !== undefined ? { clientTurnId } : {}),
        ...(deviceId !== undefined ? { deviceId } : {}),
        ...(title !== undefined ? { title } : {}),
      },
    });
    return r;
  }

  async function getCompanionSync({ sinceSeq = 0, sessionCursor = 0, limit = 500 } = {}) {
    const qs = new URLSearchParams({
      sinceSeq: String(sinceSeq),
      sessionCursor: String(sessionCursor),
      limit: String(limit),
    }).toString();
    return request(`/api/companion/sync?${qs}`);
  }

  async function decideCompanionApproval(approvalId, allow) {
    return request(`/api/companion/approvals/${encodeURIComponent(approvalId)}/decide`, {
      method: "POST",
      body: { allow: Boolean(allow) },
    });
  }

  async function createTempWorkspace(prefix = "ancilla-e2e-mc-proj-") {
    const dir = await mkdtemp(join(getTempBase(), prefix));
    createdTempDirs.add(dir);
    return dir;
  }

  async function createTempSession({
    cwd,
    scope = "project",
    providerId = "api",
    accountId,
    modelId,
    approvalMode = "allowAll",
    createWorkspace = false,
  } = {}) {
    let effectiveCwd = cwd;
    if (scope === "project" && (!effectiveCwd || createWorkspace)) {
      effectiveCwd = effectiveCwd || (await createTempWorkspace());
      await mkdir(effectiveCwd, { recursive: true });
      createdProjects.add(effectiveCwd);
    }
    const payload = {
      scope,
      ...(scope === "project" ? { cwd: effectiveCwd } : {}),
      providerId,
      ...(accountId ? { accountId } : {}),
      ...(modelId ? { modelId } : {}),
      ...(approvalMode ? { approvalMode } : {}),
    };
    const r = await request("/api/sessions", { method: "POST", body: payload });
    if (!r.ok) throw new Error(`POST /api/sessions failed (${r.status}): ${r.text}`);
    const session = r.json?.session;
    const sessionId = session?.sessionId || session?.id;
    if (sessionId) createdSessions.add(sessionId);
    return { session, sessionId, cwd: session?.cwd || effectiveCwd || null };
  }

  async function setModel(sessionId, modelId) {
    const r = await request(`/api/sessions/${encodeURIComponent(sessionId)}/model`, {
      method: "POST",
      body: { model: { modelId } },
    });
    if (!r.ok) throw new Error(`POST /model failed (${r.status}): ${r.text}`);
    return r.json;
  }

  async function setEffort(sessionId, reasoningEffort) {
    return request(`/api/sessions/${encodeURIComponent(sessionId)}/effort`, {
      method: "POST",
      body: { reasoningEffort },
    });
  }

  async function compactSession(sessionId, { timeoutMs = 120_000 } = {}) {
    return request(`/api/sessions/${encodeURIComponent(sessionId)}/compact`, {
      method: "POST",
      body: {},
      timeoutMs,
    });
  }

  async function decideApproval({ sessionId, approvalId, requirementId = null, choiceId, feedback }) {
    return request("/api/approvals/decide", {
      method: "POST",
      body: {
        sessionId,
        approvalId,
        requirementId,
        choiceId,
        ...(feedback !== undefined ? { feedback } : {}),
      },
    });
  }

  async function resumeSession(sessionId, refresh = false) {
    return request(`/api/sessions/${encodeURIComponent(sessionId)}/resume`, {
      method: "POST",
      body: { refresh },
    });
  }

  async function interruptTurn(sessionId, turnId) {
    return request("/api/turns/interrupt", {
      method: "POST",
      body: { sessionId, ...(turnId ? { turnId } : {}) },
    });
  }

  async function deleteSession(sessionId) {
    let r = await request(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
    if (r.status === 409) {
      await interruptTurn(sessionId).catch(() => undefined);
      await new Promise((res) => setTimeout(res, 400));
      r = await request(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
    }
    if (r.ok || r.status === 404) {
      createdSessions.delete(sessionId);
    }
    return r;
  }

  async function deleteProject(cwd) {
    if (!cwd) return null;
    const r = await request(`/api/projects?cwd=${encodeURIComponent(cwd)}`, { method: "DELETE" });
    if (r.ok || r.status === 404) createdProjects.delete(cwd);
    return r;
  }

  async function runTurnAndWait(
    sessionId,
    { text, reasoningEffort, ifBusy, timeoutMs = 90_000, onApproval } = {},
  ) {
    const sse = await openEventStream({ timeoutMs: 15_000 });
    const startIdx = sse.events.length;
    try {
      const dispatchAt = Date.now();
      const postRes = await request("/api/turns", {
        method: "POST",
        body: {
          sessionId,
          text,
          ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
          ...(ifBusy ? { ifBusy } : {}),
        },
        timeoutMs: 30_000,
      });
      if (!postRes.ok) {
        throw new Error(`POST /api/turns failed (${postRes.status}): ${postRes.text}`);
      }
      const turnId = postRes.json?.turnId;

      const handledApprovals = new Set();
      let completedEv = null;
      const deadline = Date.now() + timeoutMs;

      while (!completedEv) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`Turn ${turnId} on session ${sessionId} timed out after ${timeoutMs}ms`);
        }

        const relevant = sse.events
          .slice(startIdx)
          .filter((e) => e.json?.type === "msp" && e.json?.sessionId === sessionId);

        for (const ev of relevant) {
          const { method, params } = ev.json;
          if (method === "approval/requested" && onApproval) {
            const approvalId = params?.approvalId;
            if (approvalId && !handledApprovals.has(approvalId)) {
              handledApprovals.add(approvalId);
              const choice = await onApproval(params);
              if (choice) {
                await decideApproval({
                  sessionId,
                  approvalId,
                  requirementId: params.requirementId ?? null,
                  choiceId: choice.choiceId || choice,
                  feedback: choice.feedback,
                });
              }
            }
          }
          if (method === "turn/completed" && (!turnId || params?.turnId === turnId)) {
            completedEv = ev;
          }
        }
        if (completedEv) break;

        const seenCount = sse.events.length;
        await sse
          .waitUntil(() => sse.events.length > seenCount, Math.min(remaining, 5_000), "next SSE event")
          .catch(() => undefined);
      }

      const turnEvents = sse.events
        .slice(startIdx)
        .filter((e) => e.json?.type === "msp" && e.json?.sessionId === sessionId);

      let turnStartedAt = dispatchAt;
      let firstTokenAt = null;
      let textOut = "";
      let reasoningOut = "";
      const items = [];
      const approvals = [];

      for (const ev of turnEvents) {
        const { method, params } = ev.json;
        if (method === "turn/started" && (!turnId || params?.turnId === turnId)) {
          turnStartedAt = ev.receivedAt;
        } else if (method === "item/delta") {
          if (firstTokenAt === null && (params?.delta || params?.text)) {
            firstTokenAt = ev.receivedAt;
          }
          if (params?.kind === "reasoning") {
            reasoningOut += String(params?.delta ?? "");
          } else if (typeof params?.delta === "string") {
            textOut += params.delta;
          }
        } else if (method === "item/completed") {
          const item = params?.item ?? params;
          items.push(item);
          if (item?.kind === "agentMessage" && !textOut && typeof item?.text === "string") {
            textOut = item.text;
          }
        } else if (method === "approval/requested") {
          approvals.push(params);
        }
      }

      return {
        turnId,
        status:
          completedEv.json?.params?.terminal ||
          completedEv.json?.params?.status ||
          (completedEv.json?.params?.error ? "failed" : "completed"),
        error: completedEv.json?.params?.error || null,
        turnStartedAt,
        firstTokenAt,
        ttftMs: firstTokenAt !== null ? Math.max(0, firstTokenAt - turnStartedAt) : null,
        totalMs: completedEv.receivedAt - turnStartedAt,
        text: textOut,
        reasoningText: reasoningOut,
        items,
        approvals,
        events: turnEvents,
      };
    } finally {
      await sse.close();
    }
  }

  async function mcpRequest(payload, options = {}) {
    const {
      useMcpToken = true,
      authToken,
      useXHeader = false,
      timeoutMs = 30_000,
      skipAuth: explicitSkipAuth = false,
    } = options;
    const skipAuth = Boolean(explicitSkipAuth) || authToken === null || authToken === "";
    const activeToken = skipAuth
      ? null
      : authToken !== undefined
        ? authToken
        : useMcpToken
          ? (mcpToken ?? token)
          : token;
    const headers = {};
    if (activeToken) {
      if (useXHeader) headers["x-ancilla-mcp-token"] = activeToken;
      else headers.authorization = `Bearer ${activeToken}`;
    }
    return request("/api/assistant/mcp", {
      method: "POST",
      headers,
      body: payload,
      timeoutMs,
      skipAuth,
    });
  }

  async function mcpInitialize(opts = {}) {
    const initResp = await mcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "e2e-machine-control", version: "1.0.0" },
        },
      },
      opts,
    );
    if (!initResp.ok) {
      throw new Error(`MCP initialize failed (${initResp.status}): ${initResp.text}`);
    }
    const notifResp = await mcpRequest(
      {
        jsonrpc: "2.0",
        method: "notifications/initialized",
        params: {},
      },
      opts,
    );
    return { initialize: initResp.json, initializedStatus: notifResp.status };
  }

  async function mcpListTools(opts = {}) {
    const r = await mcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, opts);
    if (!r.ok) {
      throw new Error(`MCP tools/list failed (${r.status}): ${r.text}`);
    }
    return {
      raw: r.json,
      tools: Array.isArray(r.json?.result?.tools) ? r.json.result.tools : [],
    };
  }

  async function mcpCallTool(name, args = {}, opts = {}) {
    const r = await mcpRequest(
      {
        jsonrpc: "2.0",
        id: opts.id ?? 3,
        method: "tools/call",
        params: { name, arguments: args },
      },
      opts,
    );
    if (!r.ok) {
      throw new Error(`MCP tools/call(${name}) failed (${r.status}): ${r.text}`);
    }
    const content = Array.isArray(r.json?.result?.content) ? r.json.result.content : [];
    const text = content
      .filter((c) => c?.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n");
    let parsedJson = null;
    if (text) {
      try {
        parsedJson = JSON.parse(text);
      } catch {
        parsedJson = null;
      }
    }
    return {
      raw: r.json,
      result: r.json?.result ?? null,
      error: r.json?.error ?? null,
      text,
      parsedJson,
    };
  }

  async function getMachineStatus() {
    return request("/api/machine/status");
  }

  async function triggerEmergencyStop(reason = "e2e-test") {
    return request("/api/machine/emergency-stop", {
      method: "POST",
      body: { reason },
    });
  }

  async function resetEmergencyStop() {
    return request("/api/machine/emergency-stop/reset", {
      method: "POST",
      body: {},
    });
  }

  async function cleanupAll({ beforeSessions = null } = {}) {
    const errors = [];
    for (const sid of [...createdSessions]) {
      try {
        await deleteSession(sid);
      } catch (err) {
        errors.push(`deleteSession(${sid}): ${err.message}`);
      }
    }
    for (const cwd of [...createdProjects]) {
      try {
        await deleteProject(cwd);
      } catch (err) {
        errors.push(`deleteProject(${cwd}): ${err.message}`);
      }
    }
    for (const dir of [...createdTempDirs]) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      createdTempDirs.delete(dir);
    }
    if (beforeSessions !== null) {
      const afterSessions = await getSessions();
      assertZeroSessionLeak(beforeSessions, afterSessions, [...createdSessions]);
    }
    if (errors.length > 0) {
      throw new Error(`Cleanup encountered errors: ${errors.join("; ")}`);
    }
  }

  return {
    baseUrl: normalizedBase,
    request,
    openEventStream,
    getSessions,
    getProviders,
    getModels,
    registerProviderAccount,
    registerOpenAiAccount,
    configureAssistantBrain,
    sendAssistantTurn,
    getCompanionSync,
    decideCompanionApproval,
    createTempWorkspace,
    createTempSession,
    setModel,
    setEffort,
    compactSession,
    decideApproval,
    resumeSession,
    interruptTurn,
    deleteSession,
    deleteProject,
    runTurnAndWait,
    mcpRequest,
    mcpInitialize,
    mcpListTools,
    mcpCallTool,
    getMachineStatus,
    triggerEmergencyStop,
    resetEmergencyStop,
    cleanupAll,
    assertZeroSessionLeak: (before, after, created = [...createdSessions]) =>
      assertZeroSessionLeak(before, after, created),
    get trackedSessionIds() {
      return [...createdSessions];
    },
  };
}

export function createLiveClient(opts = {}) {
  const token = opts.token !== undefined ? opts.token : loadLiveAuthToken();
  return createApiClient({
    baseUrl: opts.baseUrl || LIVE_SERVER_URL,
    token,
    mcpToken: opts.mcpToken ?? null,
  });
}

export async function startIsolatedServer(options = {}) {
  const { AncillaServer } = loadServerModule("server.js");
  const ownsDataDir = !options.dataDir;
  const dataDir = options.dataDir || (await mkdtemp(join(getTempBase(), "ancilla-e2e-mc-data-")));
  const ownsHomeDir = !options.home;
  const homeDir = options.home || (await mkdtemp(join(getTempBase(), "ancilla-e2e-mc-home-")));
  const fake = options.hostFactory ? null : createFakeHostFactory();
  const token = options.token === undefined ? randomBytes(24).toString("hex") : options.token;

  const server = new AncillaServer({
    port: options.port ?? 0,
    host: options.host ?? "127.0.0.1",
    dataDir,
    home: homeDir,
    platform: options.platform ?? process.platform,
    musePath: options.musePath ?? "muse",
    staticDir: options.staticDir ?? null,
    token,
    ...(token ? { hmacSessionCookies: true } : {}),
    dataDirLock: false,
    localRuntime: null,
    mdns: false,
    companionTls: false,
    hostFactory: options.hostFactory ?? fake.hostFactory,
    exec: options.exec ?? (async () => ({ stdout: "", exitCode: 127 })),
    ...(options.providerHostFactory ? { providerHostFactory: options.providerHostFactory } : {}),
    ...(options.workspaceRoots ? { workspaceRoots: options.workspaceRoots } : {}),
    ...(options.machineBackend !== undefined ? { machineBackend: options.machineBackend } : {}),
    ...(options.machineBackendOptions !== undefined ? { machineBackendOptions: options.machineBackendOptions } : {}),
    ...(options.machineEscapeMonitor !== undefined ? { machineEscapeMonitor: options.machineEscapeMonitor } : {}),
  });

  const bound = await server.listen();
  const baseUrl = `http://127.0.0.1:${bound.port}`;
  const mcpToken = server.mcpCapabilityToken ?? null;
  const client = createApiClient({ baseUrl, token, mcpToken });

  if (options.disableTitleGen !== false) {
    await client.request("/api/title-settings", {
      method: "PATCH",
      body: { enabled: false },
    }).catch(() => undefined);
  }

  let closed = false;
  const handle = {
    server,
    port: bound.port,
    baseUrl,
    token,
    mcpToken,
    dataDir,
    homeDir,
    fake,
    client,
    async close({ keepDataDir = false } = {}) {
      if (closed) return;
      closed = true;
      if (!keepDataDir) {
        await client.cleanupAll().catch(() => undefined);
      }
      await server.close().catch(() => undefined);
      if (ownsHomeDir) {
        await rm(homeDir, { recursive: true, force: true }).catch(() => undefined);
      }
      if (ownsDataDir && !keepDataDir && dataDir !== ":memory:") {
        await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };

  registerCleanup(() => handle.close());
  return handle;
}

export async function spawnCliServer(options = {}) {
  const cliPath = join(REPO_ROOT, "packages/server/dist/src/cli.js");
  if (!existsSync(cliPath)) {
    throw new Error(`Compiled cli.js not found at ${cliPath}`);
  }
  const ownsDataDir = !options.dataDir;
  const dataDir = options.dataDir || (await mkdtemp(join(getTempBase(), "ancilla-e2e-mc-cli-data-")));
  const args = [
    cliPath,
    "--host",
    options.host ?? "127.0.0.1",
    "--port",
    String(options.port ?? 0),
    "--data-dir",
    dataDir,
    "--no-mdns",
  ];
  if (options.staticDir) args.push("--static", options.staticDir);
  if (options.token) args.push("--token", options.token);
  for (const root of options.workspaceRoots || []) {
    args.push("--workspace-root", root);
  }
  if (Array.isArray(options.extraArgs)) args.push(...options.extraArgs);

  const env = createCleanLoopbackEnv({
    ...(options.home ? { HOME: options.home } : {}),
    ...(options.env || {}),
  });

  const proc = spawn(process.execPath, args, {
    cwd: options.cwd || REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (proc.pid) {
    trackChildPid(proc.pid);
    proc.once("exit", () => untrackChildPid(proc.pid));
    proc.once("close", () => untrackChildPid(proc.pid));
  }

  let stdout = "";
  let stderr = "";
  let listening;
  try {
    listening = await new Promise((resolveReady, rejectReady) => {
      const timer = setTimeout(() => {
        rejectReady(new Error(`cli.js timed out waiting for listening line.\nstdout=${stdout}\nstderr=${stderr}`));
      }, options.startupTimeoutMs ?? 15_000);

      const onData = (chunk) => {
        stdout += chunk.toString("utf8");
        const m = /ancilla-server listening on (https?:\/\/[^\s]+)/.exec(stdout);
        if (m) {
          clearTimeout(timer);
          resolveReady(m[1]);
        }
      };
      proc.stdout.on("data", onData);
      proc.stderr.on("data", (c) => {
        stderr += c.toString("utf8");
      });
      proc.once("exit", (code, sig) => {
        clearTimeout(timer);
        rejectReady(new Error(`cli.js exited early (code=${code}, sig=${sig}).\nstdout=${stdout}\nstderr=${stderr}`));
      });
    });
  } catch (err) {
    if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
      proc.kill("SIGKILL");
    }
    if (proc.pid) untrackChildPid(proc.pid);
    if (ownsDataDir && dataDir !== ":memory:") {
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
    throw err;
  }

  const parsedUrl = new URL(listening);
  const client = createApiClient({ baseUrl: listening, token: options.token ?? null });

  const handle = {
    proc,
    baseUrl: listening,
    port: Number(parsedUrl.port),
    dataDir,
    client,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    async close({ keepDataDir = false } = {}) {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGTERM");
        await new Promise((r) => {
          const t = setTimeout(() => {
            proc.kill("SIGKILL");
            r();
          }, 5_000);
          proc.once("exit", () => {
            clearTimeout(t);
            r();
          });
        });
      }
      if (proc.pid) untrackChildPid(proc.pid);
      if (ownsDataDir && !keepDataDir && dataDir !== ":memory:") {
        await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };

  registerCleanup(() => handle.close());
  return handle;
}

export async function createWorkspaceCopy(srcDir, prefix = "ancilla-e2e-mc-ws-") {
  const { cp } = await import("node:fs/promises");
  const dest = await mkdtemp(join(getTempBase(), prefix));
  await cp(resolve(srcDir), dest, { recursive: true });
  registerCleanup(() => rm(dest, { recursive: true, force: true }).catch(() => undefined));
  return dest;
}
