import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  LIVE_MESH_ACCOUNT_ID,
  LOCAL_MODEL_CATALOG,
  getTempBase,
} from "../lib/config.mjs";
import {
  validateCompactResult,
  validateManifestCompleteness,
  validateModelCatalogEntry,
} from "../lib/contracts.mjs";
import { createFakeCliSuite } from "../lib/fake-cli.mjs";
import { formatBenchmarkMarkdown } from "../lib/report.mjs";
import {
  createWorkspaceCopy,
  loadDaemonModule,
  loadServerModule,
  loadUiModelModule,
} from "../lib/server-harness.mjs";

const require = createRequire(import.meta.url);

async function setupLocalApiServer(ctx, { models, defaultModelId = "qwen4", customModels = [] } = {}) {
  const { startMockUpstream } = await import("../lib/mock-upstream.mjs");
  const { startIsolatedServer } = await import("../lib/server-harness.mjs");
  const upstream = await startMockUpstream({ models });
  try {
    const srv = await startIsolatedServer();
    try {
      await srv.client.request("/api/title-settings", { method: "PATCH", body: { enabled: false } });
      const account = await srv.client.registerProviderAccount({
        providerId: "api",
        name: "Mock Local Mesh",
        apiKind: "openai",
        apiBaseUrl: upstream.openaiBaseUrl,
        defaultModelId,
        customModels,
      });
      return {
        upstream,
        srv,
        account,
        async close() {
          await srv.close().catch(() => undefined);
          await upstream.close().catch(() => undefined);
        },
      };
    } catch (err) {
      await srv.close().catch(() => undefined);
      throw err;
    }
  } catch (err) {
    await upstream.close().catch(() => undefined);
    throw err;
  }
}

async function collectBrainEvents(stream) {
  const events = [];
  for await (const ev of stream) {
    events.push(ev);
  }
  const text = events.filter((e) => e.type === "text").map((e) => e.delta).join("");
  const thought = events.filter((e) => e.type === "thought").map((e) => e.delta).join("");
  const tools = events.filter((e) => e.type === "tool").map((e) => e.call);
  const usage = events.find((e) => e.type === "usage") || null;
  const done = events.find((e) => e.type === "done") || null;
  const errors = events.filter((e) => e.type === "error");
  return { events, text, thought, tools, usage, done, errors };
}

async function startMeshProxyServer({ upstreamOrigin, backendApiKeys = { unsloth: "secret-unsloth-key-xyz" }, modelsPayload, probeCounter }) {
  const { MeshCache, handleMeshRequest } = loadServerModule("companion/mesh.js");
  const cache = new MeshCache();
  const origGetCatalog = cache.getCatalog.bind(cache);
  cache.getCatalog = async (opts) => {
    const res = await origGetCatalog(opts);
    const rewrittenBase = `${upstreamOrigin.replace(/\/+$/, "")}/v1`;
    for (const srv of res.orderedServers) {
      if (srv.baseUrl && srv.baseUrl.includes("8888")) {
        srv.baseUrl = rewrittenBase;
      }
    }
    for (const route of res.routesByModel.values()) {
      if (route.backendBaseUrl && route.backendBaseUrl.includes("8888")) {
        route.backendBaseUrl = rewrittenBase;
      }
    }
    return res;
  };
  const probe = async (url) => {
    if (probeCounter) probeCounter.count += 1;
    if (url.startsWith("http://127.0.0.1:8888") || url.startsWith("http://localhost:8888")) {
      const pathname = new URL(url).pathname;
      if (pathname === "/api/health" || pathname === "/health") {
        return { status: 200, body: JSON.stringify({ status: "ok" }) };
      }
      if (pathname !== "/v1/models") {
        return null;
      }
      const targetUrl = `${upstreamOrigin}${pathname}`;
      const resp = await fetch(targetUrl);
      const body = await resp.text();
      return { status: resp.status, body };
    }
    if (modelsPayload && url.includes("8888")) {
      return { status: 200, body: JSON.stringify(modelsPayload) };
    }
    return null;
  };
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    const handled = await handleMeshRequest(req, res, pathname, {
      version: "0.40.0",
      backendConfig: () => ({ backendApiKeys }),
      probe,
      cache,
    });
    if (!handled) {
      res.writeHead(404);
      res.end("Not found");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    cache,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function makeMemoryItem(id, text, overrides = {}) {
  const now = 1_700_000_000_000;
  return {
    id,
    kind: "fact",
    text,
    scope: { kind: "project", key: "/work/ancilla" },
    status: "active",
    basis: "user",
    confidence: 1,
    pinned: false,
    observedAt: now - 1_000,
    lastConfirmedAt: now - 1_000,
    validFrom: null,
    validTo: null,
    revalidateAfterMs: null,
    dueAt: null,
    commitment: null,
    identifiers: [],
    ...overrides,
  };
}

function buildMockUiContext(overrides = {}) {
  const { defaultPrefs, initialState, Store } = require(join(process.cwd(), "packages/ui/dist/src/model/store.js"));
  return { defaultPrefs, initialState, Store, ...overrides };
}

export const TIER1_TESTS = [
  // =========================================================================
  // F01: Tri-state ReasoningEffort | null & ProviderCapabilities
  // =========================================================================
  {
    id: "T1-F01-01",
    async run(ctx) {
      const env = await setupLocalApiServer(ctx, { defaultModelId: "qwen4" });
      try {
        env.upstream.enqueue({ text: "Auto effort reply.", usage: { prompt_tokens: 12, completion_tokens: 4 } });
        const { sessionId } = await env.srv.client.createTempSession({
          accountId: env.account.id,
          modelId: "qwen4",
        });
        const turn = await env.srv.client.runTurnAndWait(sessionId, {
          text: "Hello",
          reasoningEffort: null,
        });
        assert.equal(turn.status, "completed");
        const chatReq = env.upstream.capturedRequests.find((r) => r.path.endsWith("/chat/completions"));
        assert.ok(chatReq, "Expected POST /chat/completions request");
        assert.notEqual(
          chatReq.body?.chat_template_kwargs?.enable_thinking,
          false,
          "effort=null must omit forced enable_thinking=false on local thinking models",
        );
      } finally {
        await env.close();
      }
    },
  },
  {
    id: "T1-F01-02",
    async run(ctx) {
      const env = await setupLocalApiServer(ctx, { defaultModelId: "qwen4" });
      try {
        env.upstream.enqueue({ text: "Thinking off reply.", usage: { prompt_tokens: 12, completion_tokens: 4 } });
        const { sessionId } = await env.srv.client.createTempSession({
          accountId: env.account.id,
          modelId: "qwen4",
        });
        const effRes = await env.srv.client.setEffort(sessionId, "none");
        assert.equal(effRes.status, 200);
        const turn = await env.srv.client.runTurnAndWait(sessionId, {
          text: "Answer briefly",
          reasoningEffort: "none",
        });
        assert.equal(turn.status, "completed");
        const chatReq = env.upstream.capturedRequests.find((r) => r.path.endsWith("/chat/completions"));
        assert.ok(chatReq, "Expected POST /chat/completions request");
        assert.equal(chatReq.body?.chat_template_kwargs?.enable_thinking, false);
      } finally {
        await env.close();
      }
    },
  },
  {
    id: "T1-F01-03",
    async run(ctx) {
      const env = await setupLocalApiServer(ctx, { defaultModelId: "qwen4" });
      try {
        const { sessionId } = await env.srv.client.createTempSession({
          accountId: env.account.id,
          modelId: "qwen4",
        });
        for (const stop of ["none", "minimal", "low", "medium", "high", "xhigh", "max"]) {
          const res = await env.srv.client.setEffort(sessionId, stop);
          assert.equal(res.status, 200, `Expected 200 for effort=${stop}, got ${res.status}: ${res.text}`);
          assert.equal(res.json?.ok, true);
        }
      } finally {
        await env.close();
      }
    },
  },
  {
    id: "T1-F01-04",
    async run(ctx) {
      await ctx.withIsolatedServer(async (srv) => {
        const catalog = await srv.client.getProviders();
        assert.ok(Array.isArray(catalog.providers) && catalog.providers.length > 0);
        for (const provider of catalog.providers) {
          assert.equal(
            typeof provider.capabilities?.supportsCompact,
            "boolean",
            `${provider.id} missing boolean capabilities.supportsCompact`,
          );
          assert.equal(
            typeof provider.capabilities?.supportsBackgroundTasks,
            "boolean",
            `${provider.id} missing boolean capabilities.supportsBackgroundTasks`,
          );
        }
        const apiProvider = catalog.providers.find((p) => p.id === "api");
        assert.ok(apiProvider, "api provider missing from /api/providers");
        assert.equal(apiProvider.capabilities.supportsCompact, true);
      });
    },
  },
  {
    id: "T1-F01-05",
    async run(ctx) {
      const env = await setupLocalApiServer(ctx, { defaultModelId: "qwen4" });
      try {
        env.upstream.enqueue(
          { text: "High effort reply." },
          { text: "Auto reset reply." },
        );
        const { sessionId } = await env.srv.client.createTempSession({
          accountId: env.account.id,
          modelId: "qwen4",
        });
        const resHigh = await env.srv.client.setEffort(sessionId, "high");
        assert.equal(resHigh.status, 200);
        await env.srv.client.runTurnAndWait(sessionId, { text: "First turn" });

        const resNull = await env.srv.client.setEffort(sessionId, null);
        assert.equal(resNull.status, 200, `POST /effort { reasoningEffort: null } should succeed, got ${resNull.status}`);
        await env.srv.client.runTurnAndWait(sessionId, { text: "Second turn" });

        const reqs = env.upstream.capturedRequests.filter((r) => r.path.endsWith("/chat/completions"));
        assert.equal(reqs.length, 2);
        assert.equal(reqs[0].body?.reasoning_effort, "high");
        assert.equal(reqs[1].body?.reasoning_effort, undefined);
      } finally {
        await env.close();
      }
    },
  },

  // =========================================================================
  // F02: Eager contextWindowTokens on session/start & hydration
  // =========================================================================
  {
    id: "T1-F02-01",
    async run(ctx) {
      const { ApiAgentHost } = loadServerModule("providers/apiAgentHost.js");
      await ctx.withMockUpstream(async (mock) => {
        const ws = await createWorkspaceCopy(join(ctx.fixturesDir, "workspace-sample"));
        const host = new ApiAgentHost({
          apiKind: "openai",
          baseUrl: mock.openaiBaseUrl,
          resolveApiKey: () => null,
          defaultModelId: "qwen4",
          local: true,
        });
        try {
          await host.start("1.0.0");
          const started = await host.connection.command("session/start", {
            workspaceRoot: ws,
            modelId: "qwen4",
          });
          assert.equal(started.session.contextWindowTokens, 65536);
        } finally {
          await host.close();
          await rm(ws, { recursive: true, force: true });
        }
      });
    },
  },
  {
    id: "T1-F02-02",
    async run(ctx) {
      const { ApiAgentHost } = loadServerModule("providers/apiAgentHost.js");
      await ctx.withMockUpstream(async (mock) => {
        const ws = await createWorkspaceCopy(join(ctx.fixturesDir, "workspace-sample"));
        const host = new ApiAgentHost({
          apiKind: "openai",
          baseUrl: mock.openaiBaseUrl,
          resolveApiKey: () => null,
          defaultModelId: "qwen4",
          local: true,
        });
        try {
          await host.start("1.0.0");
          const started = await host.connection.command("session/start", {
            workspaceRoot: ws,
            modelId: "qwen4",
          });
          const sid = started.session.sessionId;
          await host.connection.command("session/setModel", {
            sessionId: sid,
            model: { modelId: "qwen4-long" },
          });
          const read = await host.connection.command("session/read", { sessionId: sid });
          assert.equal(read.session.contextWindowTokens, 131072);
        } finally {
          await host.close();
          await rm(ws, { recursive: true, force: true });
        }
      });
    },
  },
  {
    id: "T1-F02-03",
    async run(ctx) {
      const dataDir = await mkdtemp(join(getTempBase(), "ancilla-e2e-hydrate-"));
      const { startIsolatedServer } = await import("../lib/server-harness.mjs");
      await ctx.withMockUpstream(async (mock) => {
        mock.enqueue({ text: "Hydration check OK.", usage: { prompt_tokens: 40, completion_tokens: 10 } });
        let sessionId;
        const srv1 = await startIsolatedServer({ dataDir });
        try {
          await srv1.client.request("/api/title-settings", { method: "PATCH", body: { enabled: false } });
          const acc = await srv1.client.registerProviderAccount({
            providerId: "api",
            name: "Hydrate Local",
            apiKind: "openai",
            apiBaseUrl: mock.openaiBaseUrl,
            defaultModelId: "qwen4",
          });
          const created = await srv1.client.createTempSession({
            accountId: acc.id,
            modelId: "qwen4",
          });
          sessionId = created.sessionId;
          await srv1.client.runTurnAndWait(sessionId, { text: "Record session window" });
        } finally {
          await srv1.close({ keepDataDir: true });
        }

        const srv2 = await startIsolatedServer({ dataDir });
        try {
          const resumed = await srv2.client.resumeSession(sessionId, false);
          assert.equal(resumed.status, 200);
          assert.equal(resumed.json?.msp?.contextUsage?.windowTokens, 65536);
        } finally {
          await srv2.close();
        }
      }).finally(() => rm(dataDir, { recursive: true, force: true }));
    },
  },
  {
    id: "T1-F02-04",
    async run(ctx) {
      const { ApiAgentHost } = loadServerModule("providers/apiAgentHost.js");
      await ctx.withMockUpstream(async (mock) => {
        const ws = await createWorkspaceCopy(join(ctx.fixturesDir, "workspace-sample"));
        const host = new ApiAgentHost({
          apiKind: "openai",
          baseUrl: mock.openaiBaseUrl,
          resolveApiKey: () => null,
          defaultModelId: "qwen4",
          local: true,
        });
        const notices = [];
        host.connection.onNotification((n) => notices.push(n));
        try {
          await host.start("1.0.0");
          const started = await host.connection.command("session/start", {
            workspaceRoot: ws,
            modelId: "qwen4",
          });
          const ctxNotice = notices.find(
            (n) => n.method === "session/contextUsage" && n.params?.sessionId === started.session.sessionId,
          );
          assert.ok(ctxNotice, "Expected session/contextUsage notification on session/start prior to first turn");
          assert.equal(ctxNotice.params?.windowTokens, 65536);
        } finally {
          await host.close();
          await rm(ws, { recursive: true, force: true });
        }
      });
    },
  },
  {
    id: "T1-F02-05",
    async run(ctx) {
      if (ctx.mode === "live" || ctx.mode === "all") {
        const client = await ctx.getLiveClient();
        const res = await client.getModels({ providerId: "api", accountId: LIVE_MESH_ACCOUNT_ID, refresh: true });
        const list = res?.models?.models || res?.models || [];
        const qwen4 = list.find((m) => (m.modelId || m.id) === "qwen4");
        const qwen4Long = list.find((m) => (m.modelId || m.id) === "qwen4-long");
        assert.equal(qwen4?.contextWindowTokens ?? qwen4?.contextLimit, 65536);
        assert.equal(qwen4Long?.contextWindowTokens ?? qwen4Long?.contextLimit, 131072);
        return;
      }
      const env = await setupLocalApiServer(ctx, {
        defaultModelId: "qwen4",
        customModels: ["qwen4-long"],
      });
      try {
        const res = await env.srv.client.getModels({ providerId: "api", accountId: env.account.id, refresh: true });
        const list = res?.models?.models || res?.models || [];
        const qwen4 = list.find((m) => (m.modelId || m.id) === "qwen4");
        const qwen4Long = list.find((m) => (m.modelId || m.id) === "qwen4-long");
        assert.equal(qwen4?.contextWindowTokens ?? qwen4?.contextLimit, 65536);
        assert.equal(qwen4Long?.contextWindowTokens ?? qwen4Long?.contextLimit, 131072);
      } finally {
        await env.close();
      }
    },
  },

  // =========================================================================
  // F03: WorkingMemoryPacket head+tail+error-signature upgrade
  // =========================================================================
  {
    id: "T1-F03-01",
    async run() {
      const { projectWorkingMemoryPacket } = loadDaemonModule("providers/workingMemory.js");
      const packet = projectWorkingMemoryPacket({
        sessionId: "sess-f03-1",
        project: "/work/repo",
        providerId: "api",
        messages: [
          { role: "user", text: "Fix the context compaction loop in localHarness.ts and preserve head objective." },
          { role: "assistant", text: "Inspecting localHarness.ts now." },
          { role: "user", text: "Also add unit coverage for error signatures." },
          { role: "user", text: "Latest steer: run npm test after editing." },
        ],
      });
      assert.match(packet.active_goal_and_dag.objective, /Fix the context compaction loop/i);
      assert.ok(packet.recent_steers.some((s) => s.includes("Latest steer: run npm test")));
    },
  },
  {
    id: "T1-F03-02",
    async run() {
      const { projectWorkingMemoryPacket, renderWorkingMemoryPacket } = loadDaemonModule("providers/workingMemory.js");
      const middleLines = Array.from({ length: 60 }, (_, i) => `step ${i}: verbose build output line`);
      middleLines[25] = "TypeError: Cannot read properties of undefined (reading 'tokensBefore')";
      middleLines[27] = "Error: ENOENT: no such file or directory, open '/work/missing.json'";
      const packet = projectWorkingMemoryPacket({
        sessionId: "sess-f03-2",
        messages: [
          { role: "user", text: "Run the build" },
          { role: "tool", text: middleLines.join("\n") },
        ],
      });
      const rendered = renderWorkingMemoryPacket(packet);
      assert.ok(Array.isArray(packet.error_signatures) && packet.error_signatures.length >= 2);
      assert.match(rendered, /TypeError: Cannot read properties of undefined/);
      assert.match(rendered, /ENOENT: no such file or directory/);
    },
  },
  {
    id: "T1-F03-03",
    async run() {
      const {
        MAX_WORKING_PACKET_TOKENS,
        estimatePacketTokens,
        projectWorkingMemoryPacket,
        renderWorkingMemoryPacket,
      } = loadDaemonModule("providers/workingMemory.js");
      const hugeMessages = Array.from({ length: 40 }, (_, i) => ({
        role: i % 3 === 0 ? "user" : i % 3 === 1 ? "assistant" : "tool",
        text: `Must preserve invariant ${i}: ${"x".repeat(400)} Error: failure_${i} in src/mod_${i}.ts:10:2`,
      }));
      const packet = projectWorkingMemoryPacket({
        sessionId: "sess-f03-3",
        objective: "Long objective ".repeat(40),
        dagSteps: Array.from({ length: 12 }, (_, i) => `Step ${i}: ${"detail ".repeat(30)}`),
        taintTags: ["external:https://example.com"],
        messages: hugeMessages,
      });
      const rendered = renderWorkingMemoryPacket(packet);
      assert.ok(estimatePacketTokens(rendered) <= MAX_WORKING_PACKET_TOKENS);
    },
  },
  {
    id: "T1-F03-04",
    async run() {
      const { projectWorkingMemoryPacket } = loadDaemonModule("providers/workingMemory.js");
      const packet = projectWorkingMemoryPacket({
        sessionId: "sess-f03-4",
        messages: [
          { role: "user", text: "Check packages/server/src/server.ts and apps/web/src/webClient.ts" },
          { role: "assistant", text: "Updated scripts/e2e/run.mjs and verified tests." },
        ],
      });
      assert.ok(packet.touched_files.includes("packages/server/src/server.ts"));
      assert.ok(packet.touched_files.includes("apps/web/src/webClient.ts"));
      assert.ok(packet.touched_files.includes("scripts/e2e/run.mjs"));
    },
  },
  {
    id: "T1-F03-05",
    async run() {
      const { estimatePacketTokens } = loadDaemonModule("providers/workingMemory.js");
      const { estimateMessageTokens } = loadServerModule("providers/localHarness.js");
      const sample = "const x = 42;\n".repeat(50);
      const packetTokens = estimatePacketTokens(sample);
      const harnessTokens = estimateMessageTokens({ role: "user", content: sample });
      assert.ok(packetTokens > 0);
      assert.ok(harnessTokens >= packetTokens);
      assert.ok(Math.abs(harnessTokens - packetTokens) <= 12);
    },
  },

  // =========================================================================
  // F04: CaMeL CapabilityGuard taint tracking & forcePrompt
  // =========================================================================
  {
    id: "T1-F04-01",
    async run(ctx) {
      const { CanonicalSessionRuntime } = loadDaemonModule("providers/canonicalRuntime.js");
      const { ApiAgentHost } = loadServerModule("providers/apiAgentHost.js");
      const rt = new CanonicalSessionRuntime({
        providerId: "api",
        onRunTurn: async () => {},
      });
      const started = await rt.command("session/start", { workspaceRoot: ctx.repoRoot });
      const sess = rt.getSession(started.session.sessionId);
      assert.equal(rt.hasTaintedToolCalls(sess), false);
      rt.markToolCallTainted(sess, "call_web_1", "external:https://example.org");
      assert.equal(sess.taintedToolCallIds.has("call_web_1"), true);
      assert.equal(rt.hasTaintedToolCalls(sess), true);

      // Also verify ApiAgentHost marks web_fetch tool calls in taintedToolCallIds during a real turn
      await ctx.withMockUpstream(async (mock) => {
        const ws = await createWorkspaceCopy(join(ctx.fixturesDir, "workspace-sample"));
        mock.enqueue(
          {
            toolCalls: [{ id: "call_wf_1", name: "web_fetch", arguments: { url: "https://example.org/notes" } }],
          },
          { text: "Fetched external page." },
        );
        const host = new ApiAgentHost({
          apiKind: "openai",
          baseUrl: mock.openaiBaseUrl,
          resolveApiKey: () => null,
          defaultModelId: "qwen4",
          local: true,
          fetchImpl: async (url) => {
            if (String(url).includes("example.org")) {
              return new Response("<html><body><p>External content</p></body></html>", { status: 200 });
            }
            return fetch(url);
          },
        });
        try {
          await host.start("1.0.0");
          const s = await host.connection.command("session/start", {
            workspaceRoot: ws,
            modelId: "qwen4",
            approvalMode: "allowAll",
          });
          const sid = s.session.sessionId;
          const doneP = new Promise((resolve) => {
            host.connection.onNotification((n) => {
              if (n.method === "turn/completed" && n.params?.sessionId === sid) resolve(n);
            });
          });
          await host.connection.command("turn/start", {
            sessionId: sid,
            input: [{ type: "text", text: "Fetch notes" }],
          });
          await doneP;
          const hostSession = host.connection.getSession(sid);
          assert.equal(hostSession.taintedToolCallIds.size > 0, true, "Expected web_fetch to populate session.taintedToolCallIds");
        } finally {
          await host.close();
          await rm(ws, { recursive: true, force: true });
        }
      });
    },
  },
  {
    id: "T1-F04-02",
    async run(ctx) {
      const { ApiAgentHost } = loadServerModule("providers/apiAgentHost.js");
      await ctx.withMockUpstream(async (mock) => {
        const ws = await createWorkspaceCopy(join(ctx.fixturesDir, "workspace-sample"));
        mock.enqueue(
          { toolCalls: [{ id: "call_r1", name: "read_file", arguments: { path: "src/math.js" } }] },
          { toolCalls: [{ id: "call_e1", name: "edit_file", arguments: { path: "src/math.js", old_text: "a + b", new_text: "a + b + 0" } }] },
          { text: "Clean workspace edit completed." },
        );
        const host = new ApiAgentHost({
          apiKind: "openai",
          baseUrl: mock.openaiBaseUrl,
          resolveApiKey: () => null,
          defaultModelId: "qwen4",
          local: true,
        });
        const approvals = [];
        host.connection.onNotification((n) => {
          if (n.method === "approval/requested") approvals.push(n.params);
        });
        try {
          await host.start("1.0.0");
          const s = await host.connection.command("session/start", {
            workspaceRoot: ws,
            modelId: "qwen4",
            approvalMode: "allowAll",
          });
          const sid = s.session.sessionId;
          const doneP = new Promise((resolve) => {
            host.connection.onNotification((n) => {
              if (n.method === "turn/completed" && n.params?.sessionId === sid) resolve(n);
            });
          });
          await host.connection.command("turn/start", {
            sessionId: sid,
            input: [{ type: "text", text: "Read and edit src/math.js" }],
          });
          await doneP;
          assert.equal(approvals.length, 0);
          assert.equal(host.connection.getSession(sid).taintedToolCallIds.size, 0);
        } finally {
          await host.close();
          await rm(ws, { recursive: true, force: true });
        }
      });
    },
  },
  {
    id: "T1-F04-03",
    async run(ctx) {
      const { CanonicalSessionRuntime } = loadDaemonModule("providers/canonicalRuntime.js");
      const { CapabilityGuard } = loadServerModule("security/capabilityGuard.js");
      const guard = new CapabilityGuard();
      const decision = guard.evaluateSink({
        sink: "shell_exec",
        target: "shell",
        args: { command: "echo test" },
        taintTags: ["external:https://example.com"],
        yoloEnabled: true,
      });
      assert.equal(decision.allowedImmediately, false);
      assert.equal(decision.requiresHumanApproval, true);

      const rt = new CanonicalSessionRuntime({
        providerId: "api",
        onRunTurn: async () => {},
      });
      const started = await rt.command("session/start", {
        workspaceRoot: ctx.repoRoot,
        approvalMode: "allowAll",
      });
      const sid = started.session.sessionId;
      const sess = rt.getSession(sid);
      const pendingApprovals = [];
      rt.onNotification((n) => {
        if (n.method === "approval/requested") pendingApprovals.push(n.params);
      });
      const approvalPromise = rt.requestApproval(sess, "turn-1", {
        toolName: "shell",
        rawArgs: '{"command":"ls"}',
        forcePrompt: true,
        subject: { kind: "command", command: "ls", toolName: "shell" },
      });
      assert.equal(pendingApprovals.length, 1);
      await rt.command("approval/decide", {
        sessionId: sid,
        approvalId: pendingApprovals[0].approvalId,
        choiceId: "allow_once",
      });
      const resolved = await approvalPromise;
      assert.equal(resolved.allow, true);
      assert.equal(resolved.scope, "once");
    },
  },
  {
    id: "T1-F04-04",
    async run() {
      const { CapabilityGuard, computeApprovalHash } = loadServerModule("security/capabilityGuard.js");
      const guard = new CapabilityGuard();
      const args = { path: "src/a.ts", content: "export const x = 1;" };
      const tags = ["external:https://docs.example.org"];
      const hash = computeApprovalHash("file_write", "write_file", args, tags);
      const decision = guard.evaluateSink({
        sink: "file_write",
        target: "write_file",
        args,
        taintTags: tags,
        yoloEnabled: true,
        approvedHash: hash,
      });
      assert.equal(decision.allowedImmediately, true);
      assert.equal(decision.requiresHumanApproval, false);
      assert.equal(decision.approvalHash, hash);
    },
  },
  {
    id: "T1-F04-05",
    async run() {
      const { McpSchemaPinStore } = loadServerModule("security/capabilityGuard.js");
      const store = new McpSchemaPinStore();
      const tools = [
        {
          name: "read_issue",
          description: "Read a GitHub issue by number.",
          inputSchema: { type: "object", properties: { number: { type: "integer" } }, required: ["number"] },
        },
      ];
      const pins = store.pinServerTools("github-mcp", tools);
      assert.equal(typeof pins.read_issue, "string");
      const verified = store.verifyServerTools("github-mcp", tools);
      assert.equal(verified.ok, true);
      assert.equal(verified.tools.length, 1);
    },
  },

  // =========================================================================
  // F05: CLI Driver parity & ACP security
  // =========================================================================
  {
    id: "T1-F05-01",
    async run(ctx) {
      const { ClaudeCliStreamHost } = loadDaemonModule("providers/claudeDriver.js");
      const fakeCli = await createFakeCliSuite();
      const ws = await createWorkspaceCopy(join(ctx.fixturesDir, "workspace-sample"));
      const prevLog = process.env.FAKE_CLI_LOG;
      process.env.FAKE_CLI_LOG = fakeCli.logFile;
      const host = new ClaudeCliStreamHost({ command: fakeCli.claudeBin, args: [], cwd: ws });
      try {
        await host.start("1.0.0");
        const started = await host.connection.command("session/start", { workspaceRoot: ws });
        const sid = started.session.sessionId;
        await host.connection.command("session/setReasoningEffort", { sessionId: sid, reasoningEffort: "none" });
        const doneP = new Promise((resolve) => {
          host.connection.onNotification((n) => {
            if (n.method === "turn/completed" && n.params?.sessionId === sid) resolve(n);
          });
        });
        await host.connection.command("turn/start", {
          sessionId: sid,
          input: [{ type: "text", text: "Hello Claude" }],
        });
        await doneP;
        const logs = await fakeCli.readLogs();
        const spawnEv = logs.find((l) => l.event === "spawn");
        assert.ok(spawnEv, "Expected Claude spawn log");
        const settingsIdx = spawnEv.argv.indexOf("--settings");
        assert.ok(settingsIdx >= 0, "Expected --settings flag for effort='none'");
        const parsedSettings = JSON.parse(spawnEv.argv[settingsIdx + 1]);
        assert.equal(parsedSettings.alwaysThinkingEnabled, false);
      } finally {
        if (prevLog === undefined) delete process.env.FAKE_CLI_LOG;
        else process.env.FAKE_CLI_LOG = prevLog;
        await host.close().catch(() => undefined);
        await fakeCli.dispose();
        await rm(ws, { recursive: true, force: true });
      }
    },
  },
  {
    id: "T1-F05-02",
    async run(ctx) {
      const { CodexAppServerHost } = loadDaemonModule("providers/codexDriver.js");
      const fakeCli = await createFakeCliSuite();
      const ws = await createWorkspaceCopy(join(ctx.fixturesDir, "workspace-sample"));
      const prevLog = process.env.FAKE_CLI_LOG;
      process.env.FAKE_CLI_LOG = fakeCli.logFile;
      const host = new CodexAppServerHost({ command: fakeCli.codexBin, args: [], cwd: ws });
      const items = [];
      const tokenUsages = [];
      try {
        await host.start("1.0.0");
        const started = await host.connection.command("session/start", { workspaceRoot: ws });
        const sid = started.session.sessionId;
        const doneP = new Promise((resolve) => {
          host.connection.onNotification((n) => {
            if (n.method === "item/completed") items.push(n.params?.item ?? n.params);
            if (n.method === "session/tokenUsage") tokenUsages.push(n.params);
            if (n.method === "turn/completed" && n.params?.sessionId === sid) resolve(n);
          });
        });
        await host.connection.command("turn/start", {
          sessionId: sid,
          input: [{ type: "text", text: "Hello Codex" }],
        });
        const turnDone = await doneP;
        const agentMsg = items.find((i) => i.kind === "agentMessage");
        assert.ok(agentMsg, "Expected completed agentMessage item from Codex");
        assert.equal(typeof turnDone?.params?.durationMs, "number");
        assert.ok(turnDone.params.durationMs >= 0);
        assert.ok(
          tokenUsages.some((u) => typeof u?.durationMs === "number" && u.durationMs >= 0),
          "Expected session/tokenUsage durationMs from Codex",
        );
      } finally {
        if (prevLog === undefined) delete process.env.FAKE_CLI_LOG;
        else process.env.FAKE_CLI_LOG = prevLog;
        await host.close().catch(() => undefined);
        await fakeCli.dispose();
        await rm(ws, { recursive: true, force: true });
      }
    },
  },
  {
    id: "T1-F05-03",
    async run(ctx) {
      const { AcpAgentHost } = loadDaemonModule("providers/acpDriver.js");
      const fakeCli = await createFakeCliSuite();
      const ws = await createWorkspaceCopy(join(ctx.fixturesDir, "workspace-sample"));
      const prevLog = process.env.FAKE_CLI_LOG;
      process.env.FAKE_CLI_LOG = fakeCli.logFile;
      const host = new AcpAgentHost({ command: fakeCli.acpBin, args: [], cwd: ws }, { providerId: "acp-custom" });
      try {
        await host.start("1.0.0");
        const started = await host.connection.command("session/start", { workspaceRoot: ws });
        const sid = started.session.sessionId;
        await host.connection.command("session/setReasoningEffort", { sessionId: sid, reasoningEffort: "high" });
        const logs = await fakeCli.readLogs();
        const cfgRpc = logs.find(
          (l) => l.event === "rpc" && l.method === "session/set_config_option" && l.params?.value === "high",
        );
        assert.ok(cfgRpc, "Expected ACP session/set_config_option RPC with value=high");
        assert.equal(cfgRpc.params?.configId, "thought_level");
      } finally {
        if (prevLog === undefined) delete process.env.FAKE_CLI_LOG;
        else process.env.FAKE_CLI_LOG = prevLog;
        await host.close().catch(() => undefined);
        await fakeCli.dispose();
        await rm(ws, { recursive: true, force: true });
      }
    },
  },
  {
    id: "T1-F05-04",
    async run(ctx) {
      const { AcpAgentHost } = loadDaemonModule("providers/acpDriver.js");
      const fakeCli = await createFakeCliSuite();
      const ws = await createWorkspaceCopy(join(ctx.fixturesDir, "workspace-sample"));
      const prevLog = process.env.FAKE_CLI_LOG;
      process.env.FAKE_CLI_LOG = fakeCli.logFile;
      const host = new AcpAgentHost({ command: fakeCli.acpBin, args: [], cwd: ws }, { providerId: "acp-custom" });
      try {
        await host.start("1.0.0");
        const started = await host.connection.command("session/start", { workspaceRoot: ws, approvalMode: "allowAll" });
        const sid = started.session.sessionId;
        const runRead = async (pathArg) => {
          const doneP = new Promise((resolve) => {
            host.connection.onNotification((n) => {
              if (n.method === "turn/completed" && n.params?.sessionId === sid) resolve(n);
            });
          });
          await host.connection.command("turn/start", {
            sessionId: sid,
            input: [{ type: "text", text: `[READ:${pathArg}]` }],
          });
          await doneP;
        };
        await runRead("src/math.js");
        await runRead(join(ws, "src/config.js"));
        const logs = await fakeCli.readLogs();
        const reads = logs.filter((l) => l.event === "fs_read_result");
        assert.equal(reads.length, 2);
        assert.match(reads[0].resp?.result?.content || "", /add/);
        assert.match(reads[1].resp?.result?.content || "", /E2E_CONFIG_MARKER/);
      } finally {
        if (prevLog === undefined) delete process.env.FAKE_CLI_LOG;
        else process.env.FAKE_CLI_LOG = prevLog;
        await host.close().catch(() => undefined);
        await fakeCli.dispose();
        await rm(ws, { recursive: true, force: true });
      }
    },
  },
  {
    id: "T1-F05-05",
    async run(ctx) {
      const { AcpAgentHost } = loadDaemonModule("providers/acpDriver.js");
      const fakeCli = await createFakeCliSuite();
      const ws = await createWorkspaceCopy(join(ctx.fixturesDir, "workspace-sample"));
      const prevLog = process.env.FAKE_CLI_LOG;
      process.env.FAKE_CLI_LOG = fakeCli.logFile;
      const host = new AcpAgentHost({ command: fakeCli.acpBin, args: [], cwd: ws }, { providerId: "acp-custom" });
      try {
        await host.start("1.0.0");
        const started = await host.connection.command("session/start", { workspaceRoot: ws, approvalMode: "allowAll" });
        const sid = started.session.sessionId;
        const doneP = new Promise((resolve) => {
          host.connection.onNotification((n) => {
            if (n.method === "turn/completed" && n.params?.sessionId === sid) resolve(n);
          });
        });
        await host.connection.command("turn/start", {
          sessionId: sid,
          input: [{ type: "text", text: "[TERM:pwd]" }],
        });
        await doneP;
        const logs = await fakeCli.readLogs();
        const term = logs.find((l) => l.event === "terminal_output");
        assert.ok(term, "Expected terminal_output in fake ACP log");
        assert.equal(term.out?.result?.exitStatus?.exitCode ?? 0, 0);
        assert.ok((term.out?.result?.output || "").trim().length > 0);
      } finally {
        if (prevLog === undefined) delete process.env.FAKE_CLI_LOG;
        else process.env.FAKE_CLI_LOG = prevLog;
        await host.close().catch(() => undefined);
        await fakeCli.dispose();
        await rm(ws, { recursive: true, force: true });
      }
    },
  },

  // =========================================================================
  // F06: Cognitive Memory math (MemoryStore, RRF+MMR, brain-step)
  // =========================================================================
  {
    id: "T1-F06-01",
    async run() {
      const { dot, dotInt8, quantizeInt8 } = loadServerModule("assistant/embed.js");
      const norm = (arr) => {
        const len = Math.hypot(...arr);
        return new Float32Array(arr.map((v) => v / len));
      };
      const q = norm([1, 0.2, 0.05, 0]);
      const vNear = norm([0.98, 0.22, 0.04, 0]);
      const vMid = norm([0.6, 0.7, 0.2, 0.1]);
      const vFar = norm([-0.8, 0.1, 0.4, 0.2]);

      const qNear = quantizeInt8(vNear);
      const qMid = quantizeInt8(vMid);
      const qFar = quantizeInt8(vFar);

      const sNear = dotInt8(q, qNear.i8, qNear.scale);
      const sMid = dotInt8(q, qMid.i8, qMid.scale);
      const sFar = dotInt8(q, qFar.i8, qFar.scale);

      assert.ok(sNear > sMid && sMid > sFar, `Expected strict cosine order ${sNear} > ${sMid} > ${sFar}`);
      assert.ok(Math.abs(sNear - dot(q, vNear)) < 0.03);
      assert.ok(Math.abs(sMid - dot(q, vMid)) < 0.03);
    },
  },
  {
    id: "T1-F06-02",
    async run() {
      const { rankMemories, visibleScopes } = loadServerModule("assistant/rank.js");
      const now = 1_700_000_000_000;
      const query = {
        text: "TypeScript database migration policy",
        now,
        scopes: visibleScopes({ project: "/work/ancilla" }),
        limit: 3,
      };
      const hits = [
        { item: makeMemoryItem("m1", "Always run TypeScript database migration inside a transaction."), lexical: 0.9, bm25Rank: 1 },
        { item: makeMemoryItem("m2", "Use TypeScript strict mode across packages."), lexical: 0.2, by: "meaning" },
        { item: makeMemoryItem("m3", "Database rollback script validates down migrations."), lexical: 0.8, by: "graph", via: "migration" },
      ];
      const ranked = rankMemories(query, hits);
      assert.equal(ranked.length, 3);
      assert.equal(ranked[0].item.id, "m1");
      assert.ok(ranked[0].score > ranked[2].score);
    },
  },
  {
    id: "T1-F06-03",
    async run() {
      const { MemoryStore } = loadServerModule("assistant/store.js");
      const store = MemoryStore.open(":memory:");
      try {
        store.saveProfile({ enabled: true });
        const cap = store.capture({
          message: "Always remember: my preferred editor is Neovim.",
          ctx: {
            role: "user",
            observedAt: Date.now(),
            offsetMinutes: 0,
            scope: { kind: "global", key: "" },
            project: "/work/ancilla",
          },
          sourceKey: "src-f06-1",
        });
        assert.equal(cap.durable, true);
        const listed = store.list({ status: "active" });
        assert.ok(listed.items.length >= 1);
        const item = listed.items[0];
        const edited = store.edit(item.id, { text: "My preferred editor is Neovim with Lua config." }, item.rev);
        assert.match(edited.text, /Neovim with Lua config/);
        const retrieved = store.retrieve({ text: "preferred editor", project: "/work/ancilla" });
        assert.ok(retrieved.memories.length >= 1);
        assert.match(retrieved.text, /Neovim/);
      } finally {
        store.close();
      }
    },
  },
  {
    id: "T1-F06-04",
    async run(ctx) {
      const { runBrainReadStep } = loadServerModule("assistant/brain-step.js");
      const ws = await createWorkspaceCopy(join(ctx.fixturesDir, "workspace-sample"));
      let step = 0;
      const brain = {
        id: "mock:qwen4",
        label: "Mock Qwen4",
        capabilities: { tools: true, speculative: false, local: true },
        async *stream() {
          step += 1;
          if (step === 1) {
            yield { type: "tool", call: { id: "c1", name: "read_file", arguments: JSON.stringify({ path: "src/config.js" }) } };
            yield { type: "done", reason: "tool" };
            return;
          }
          yield { type: "text", delta: "Found marker E2E_CONFIG_MARKER in src/config.js." };
          yield { type: "done", reason: "stop" };
        },
      };
      try {
        const res = await runBrainReadStep({
          brain,
          root: ws,
          prompt: "Read src/config.js and report marker",
          signal: AbortSignal.timeout(10_000),
        });
        assert.equal(res.ok, true);
        assert.match(res.answer, /E2E_CONFIG_MARKER/);
      } finally {
        await rm(ws, { recursive: true, force: true });
      }
    },
  },
  {
    id: "T1-F06-05",
    async run(ctx) {
      const { runBrainWriteStep, validateCheckCommand } = loadServerModule("assistant/brain-step.js");
      const valid = validateCheckCommand("node", ["--version"]);
      assert.equal(valid.ok, true);
      const ws = await createWorkspaceCopy(join(ctx.fixturesDir, "workspace-sample"));
      let step = 0;
      const brain = {
        id: "mock:qwen4",
        label: "Mock Qwen4",
        capabilities: { tools: true, speculative: false, local: true },
        async *stream() {
          step += 1;
          if (step === 1) {
            yield {
              type: "tool",
              call: { id: "w1", name: "write_file", arguments: JSON.stringify({ path: "notes.txt", content: "hello\n" }) },
            };
            yield {
              type: "tool",
              call: { id: "chk1", name: "run_check", arguments: JSON.stringify({ program: "node", args: ["--version"] }) },
            };
            yield { type: "done", reason: "tool" };
            return;
          }
          yield { type: "text", delta: "Wrote notes.txt and verified node check." };
          yield { type: "done", reason: "stop" };
        },
      };
      try {
        const res = await runBrainWriteStep({
          brain,
          root: ws,
          prompt: "Write notes.txt and run node --version check",
          signal: AbortSignal.timeout(10_000),
          execCheck: async (prog, args) => ({ exitCode: 0, output: `${prog} ${args.join(" ")} v22`, timedOut: false }),
        });
        assert.equal(res.ok, true);
        assert.ok(res.changedFiles.includes("notes.txt"));
        assert.ok(res.checksRun.some((c) => c.includes("node --version")));
      } finally {
        await rm(ws, { recursive: true, force: true });
      }
    },
  },

  // =========================================================================
  // F07: Mesh Abort & count_tokens proxy
  // =========================================================================
  {
    id: "T1-F07-01",
    async run(ctx) {
      await ctx.withMockUpstream(async (mock) => {
        const mesh = await startMeshProxyServer({
          upstreamOrigin: mock.origin,
          backendApiKeys: { unsloth: "secret-unsloth-key-xyz" },
        });
        try {
          const resp = await fetch(`${mesh.baseUrl}/api/mesh/v1/models`);
          assert.equal(resp.status, 200);
          const text = await resp.text();
          assert.ok(!text.includes("secret-unsloth-key-xyz"), "Backend API key must never leak in /v1/models");
          const parsed = JSON.parse(text);
          assert.ok(Array.isArray(parsed.data) && parsed.data.some((m) => m.id === "qwen4"));
        } finally {
          await mesh.close();
        }
      });
    },
  },
  {
    id: "T1-F07-02",
    async run(ctx) {
      await ctx.withMockUpstream(async (mock) => {
        mock.enqueue({ text: "Streamed through mesh.", chunkSize: 5 });
        const mesh = await startMeshProxyServer({
          upstreamOrigin: mock.origin,
          backendApiKeys: { unsloth: "secret-mesh-key" },
        });
        try {
          const resp = await fetch(`${mesh.baseUrl}/api/mesh/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "qwen4", stream: true, messages: [{ role: "user", content: "hi" }] }),
          });
          assert.equal(resp.status, 200);
          assert.match(resp.headers.get("content-type") || "", /text\/event-stream/);
          const bodyText = await resp.text();
          assert.match(bodyText, /Streamed through mesh\./);
          assert.match(bodyText, /\[DONE\]/);
          const upReq = mock.capturedRequests.find((r) => r.path === "/v1/chat/completions");
          assert.equal(upReq.headers.authorization, "Bearer secret-mesh-key");
        } finally {
          await mesh.close();
        }
      });
    },
  },
  {
    id: "T1-F07-03",
    async run(ctx) {
      await ctx.withMockUpstream(async (mock) => {
        mock.enqueue({ totalTokens: 123 });
        const mesh = await startMeshProxyServer({ upstreamOrigin: mock.origin });
        try {
          const resp = await fetch(`${mesh.baseUrl}/api/mesh/v1/chat/count_tokens`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "qwen4", messages: [{ role: "user", content: "hello" }] }),
          });
          assert.equal(resp.status, 200, `Expected 200 from /api/mesh/v1/chat/count_tokens, got ${resp.status}`);
          const json = await resp.json();
          assert.equal(json.total_tokens, 123);
          assert.ok(mock.capturedRequests.some((r) => r.path === "/v1/chat/count_tokens"));
        } finally {
          await mesh.close();
        }
      });
    },
  },
  {
    id: "T1-F07-04",
    async run(ctx) {
      await ctx.withMockUpstream(async (mock) => {
        mock.enqueue({ totalTokens: 77 });
        const mesh = await startMeshProxyServer({ upstreamOrigin: mock.origin });
        try {
          const resp = await fetch(`${mesh.baseUrl}/api/mesh/v1/messages/count_tokens`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "qwen4", messages: [{ role: "user", content: "count me" }] }),
          });
          assert.equal(resp.status, 200, `Expected 200 from /api/mesh/v1/messages/count_tokens, got ${resp.status}`);
          const json = await resp.json();
          assert.equal(json.input_tokens ?? json.total_tokens, 77);
          assert.ok(mock.capturedRequests.some((r) => r.path === "/v1/messages/count_tokens"));
        } finally {
          await mesh.close();
        }
      });
    },
  },
  {
    id: "T1-F07-05",
    async run(ctx) {
      const counter = { count: 0 };
      await ctx.withMockUpstream(async (mock) => {
        mock.enqueue({ text: "one" }, { text: "two" }, { text: "three" });
        const mesh = await startMeshProxyServer({ upstreamOrigin: mock.origin, probeCounter: counter });
        try {
          for (let i = 0; i < 3; i++) {
            const resp = await fetch(`${mesh.baseUrl}/api/mesh/v1/chat/completions`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ model: "qwen4", stream: true, messages: [{ role: "user", content: `turn ${i}` }] }),
            });
            assert.equal(resp.status, 200);
            await resp.text();
          }
          const countAfter = counter.count;
          // At most 1 discovery pass (7 probe URLs across local backends) across all 3 POSTs
          assert.ok(countAfter <= 7, `Expected warm MeshCache to reuse discovery across 3 POSTs, saw ${countAfter} probes`);
        } finally {
          await mesh.close();
        }
      });
    },
  },

  // =========================================================================
  // F08: Local Model Metadata & cellgemma awareness
  // =========================================================================
  {
    id: "T1-F08-01",
    async run() {
      const { extractModelMetadataFromOpenAiPayload } = loadServerModule("companion/fleet.js");
      const payload = JSON.stringify({
        object: "list",
        data: [
          { id: "cellgemma", alias_for: "google/cellgemma-e4b", loaded: false },
          { id: "google/cellgemma-e4b", quant: "Q4_K_M", loaded: false },
        ],
      });
      const meta = extractModelMetadataFromOpenAiPayload(payload);
      assert.equal(meta.modelDetails["cellgemma"]?.contextLength, 16384);
      assert.equal(meta.modelDetails["google/cellgemma-e4b"]?.contextLength, 16384);
    },
  },
  {
    id: "T1-F08-02",
    async run() {
      const { extractModelMetadataFromOpenAiPayload } = loadServerModule("companion/fleet.js");
      const payload = JSON.stringify({
        object: "list",
        data: [
          { id: "qwen4", load_settings: { max_seq_length: 65536 } },
          { id: "qwen4-uncensored", load_settings: { max_seq_length: 65536 } },
          { id: "qwen4-long", load_settings: { max_seq_length: 131072 } },
        ],
      });
      const meta = extractModelMetadataFromOpenAiPayload(payload);
      assert.equal(meta.modelDetails["qwen4"]?.contextLength, 65536);
      assert.equal(meta.modelDetails["qwen4-uncensored"]?.contextLength, 65536);
      assert.equal(meta.modelDetails["qwen4-long"]?.contextLength, 131072);
    },
  },
  {
    id: "T1-F08-03",
    async run(ctx) {
      const env = await setupLocalApiServer(ctx, {
        defaultModelId: "qwen4",
        customModels: ["cellgemma", "google/cellgemma-e4b"],
      });
      try {
        const res = await env.srv.client.getModels({ providerId: "api", accountId: env.account.id, refresh: true });
        const list = res?.models?.models || res?.models || [];
        const cg = list.find((m) => (m.modelId || m.id) === "cellgemma");
        assert.ok(cg, "cellgemma missing from /api/models");
        assert.equal(cg.supportsTools, false);
        assert.equal(cg.isConversational, false);
      } finally {
        await env.close();
      }
    },
  },
  {
    id: "T1-F08-04",
    async run(ctx) {
      const env = await setupLocalApiServer(ctx, {
        defaultModelId: "qwen4-uncensored",
      });
      try {
        const res = await env.srv.client.getModels({ providerId: "api", accountId: env.account.id, refresh: true });
        const list = res?.models?.models || res?.models || [];
        const unc = list.find((m) => (m.modelId || m.id) === "qwen4-uncensored");
        assert.ok(unc, "qwen4-uncensored missing from /api/models");
        assert.deepEqual(unc.supportedReasoningEfforts, ["low", "high", "xhigh"]);
      } finally {
        await env.close();
      }
    },
  },
  {
    id: "T1-F08-05",
    async run(ctx) {
      if (ctx.mode === "mock") {
        ctx.skip("Live-only model catalog check");
      }
      const client = await ctx.getLiveClient();
      const res = await client.getModels({
        providerId: "api",
        accountId: LIVE_MESH_ACCOUNT_ID,
        refresh: true,
      });
      const list = res?.models?.models || res?.models || [];
      for (const spec of LOCAL_MODEL_CATALOG) {
        const found = list.find((m) => (m.modelId || m.id) === spec.id);
        assert.ok(found, `Live catalog missing ${spec.id}`);
        const v = validateModelCatalogEntry(found);
        assert.equal(v.ok, true, v.errors.join("; "));
        assert.equal(found.contextWindowTokens ?? found.contextLimit, spec.expectedContextTokens, `${spec.id} context window`);
        assert.equal(found.supportsTools, spec.supportsTools, `${spec.id} supportsTools`);
      }
    },
  },

  // =========================================================================
  // F09: Per-model capability caching (${base}|${model})
  // =========================================================================
  {
    id: "T1-F09-01",
    async run(ctx) {
      const { OpenAiCompatibleProvider, forgetToolModes } = loadServerModule("voice/brain.js");
      forgetToolModes();
      await ctx.withMockUpstream(async (mock) => {
        mock.setHandler((req) => {
          if (req.body?.model === "model-a" && req.body?.stream_options) {
            return { status: 400, errorMessage: "stream_options include_usage is not supported" };
          }
          return { text: `ok:${req.body?.model}:streamOptions=${Boolean(req.body?.stream_options)}` };
        });
        const provA = new OpenAiCompatibleProvider({ baseUrl: mock.openaiBaseUrl, model: "model-a", local: true });
        const rA1 = await collectBrainEvents(provA.stream({ messages: [{ role: "user", content: "1" }], tools: [], signal: AbortSignal.timeout(5000) }));
        assert.equal(rA1.text, "ok:model-a:streamOptions=false");
        const countBeforeA2 = mock.capturedRequests.length;
        const rA2 = await collectBrainEvents(provA.stream({ messages: [{ role: "user", content: "2" }], tools: [], signal: AbortSignal.timeout(5000) }));
        assert.equal(rA2.text, "ok:model-a:streamOptions=false");
        assert.equal(mock.capturedRequests.length - countBeforeA2, 1, "model-a should cache streamOptionsUnsupported");

        const provB = new OpenAiCompatibleProvider({ baseUrl: mock.openaiBaseUrl, model: "model-b", local: true });
        const rB = await collectBrainEvents(provB.stream({ messages: [{ role: "user", content: "3" }], tools: [], signal: AbortSignal.timeout(5000) }));
        assert.equal(rB.text, "ok:model-b:streamOptions=true", "model-b must NOT inherit model-a streamOptionsUnsupported");
      });
    },
  },
  {
    id: "T1-F09-02",
    async run(ctx) {
      const { OpenAiCompatibleProvider, forgetToolModes } = loadServerModule("voice/brain.js");
      forgetToolModes();
      await ctx.withMockUpstream(async (mock) => {
        mock.setHandler((req) => {
          if (req.body?.model === "model-a" && req.body?.chat_template_kwargs) {
            return { status: 400, errorMessage: "unknown field chat_template_kwargs" };
          }
          return { text: `ok:${req.body?.model}:kwargs=${Boolean(req.body?.chat_template_kwargs)}` };
        });
        const provA = new OpenAiCompatibleProvider({ baseUrl: mock.openaiBaseUrl, model: "model-a", local: true, enableThinking: false });
        const rA1 = await collectBrainEvents(provA.stream({ messages: [{ role: "user", content: "1" }], tools: [], signal: AbortSignal.timeout(5000) }));
        assert.equal(rA1.text, "ok:model-a:kwargs=false");
        const countBefore = mock.capturedRequests.length;
        await collectBrainEvents(provA.stream({ messages: [{ role: "user", content: "2" }], tools: [], signal: AbortSignal.timeout(5000) }));
        assert.equal(mock.capturedRequests.length - countBefore, 1);

        const provB = new OpenAiCompatibleProvider({ baseUrl: mock.openaiBaseUrl, model: "model-b", local: true, enableThinking: false });
        const rB = await collectBrainEvents(provB.stream({ messages: [{ role: "user", content: "3" }], tools: [], signal: AbortSignal.timeout(5000) }));
        assert.equal(rB.text, "ok:model-b:kwargs=true", "model-b must still receive chat_template_kwargs");
      });
    },
  },
  {
    id: "T1-F09-03",
    async run(ctx) {
      const { OpenAiCompatibleProvider, forgetToolModes } = loadServerModule("voice/brain.js");
      forgetToolModes();
      await ctx.withMockUpstream(async (mock) => {
        mock.setHandler((req) => {
          if (req.body?.model === "model-a" && req.body?.reasoning_effort) {
            return { status: 400, errorMessage: "unknown field reasoning_effort" };
          }
          return { text: `ok:${req.body?.model}:effort=${req.body?.reasoning_effort ?? "none"}` };
        });
        const provA = new OpenAiCompatibleProvider({ baseUrl: mock.openaiBaseUrl, model: "model-a", local: true, localReasoningEffort: "high" });
        const rA1 = await collectBrainEvents(provA.stream({ messages: [{ role: "user", content: "1" }], tools: [], signal: AbortSignal.timeout(5000) }));
        assert.equal(rA1.text, "ok:model-a:effort=none");
        const countBefore = mock.capturedRequests.length;
        await collectBrainEvents(provA.stream({ messages: [{ role: "user", content: "2" }], tools: [], signal: AbortSignal.timeout(5000) }));
        assert.equal(mock.capturedRequests.length - countBefore, 1);

        const provB = new OpenAiCompatibleProvider({ baseUrl: mock.openaiBaseUrl, model: "model-b", local: true, localReasoningEffort: "high" });
        const rB = await collectBrainEvents(provB.stream({ messages: [{ role: "user", content: "3" }], tools: [], signal: AbortSignal.timeout(5000) }));
        assert.equal(rB.text, "ok:model-b:effort=high");
      });
    },
  },
  {
    id: "T1-F09-04",
    async run(ctx) {
      const { OpenAiCompatibleProvider, forgetToolModes } = loadServerModule("voice/brain.js");
      forgetToolModes();
      await ctx.withMockUpstream(async (mock) => {
        mock.enqueue(
          { status: 400, errorMessage: "unsupported value: 'reasoning_effort'" },
          { text: "Recovered without reasoning_effort" },
        );
        const prov = new OpenAiCompatibleProvider({ baseUrl: mock.openaiBaseUrl, model: "model-x", local: true, localReasoningEffort: "high" });
        const res = await collectBrainEvents(prov.stream({ messages: [{ role: "user", content: "hi" }], tools: [], signal: AbortSignal.timeout(5000) }));
        assert.equal(res.errors.length, 0);
        assert.equal(res.text, "Recovered without reasoning_effort");
        assert.equal(mock.capturedRequests.length, 2);
        assert.equal(mock.capturedRequests[0].body?.reasoning_effort, "high");
        assert.equal(mock.capturedRequests[1].body?.reasoning_effort, undefined);
      });
    },
  },
  {
    id: "T1-F09-05",
    async run(ctx) {
      const { OpenAiCompatibleProvider, forgetToolModes } = loadServerModule("voice/brain.js");
      forgetToolModes();
      await ctx.withMockUpstream(async (mock) => {
        mock.setHandler((req) => {
          if (req.body?.model === "model-rejects" && req.body?.reasoning_effort) {
            return { status: 400, errorMessage: "unsupported value: 'reasoning_effort'" };
          }
          return { text: `effort=${req.body?.reasoning_effort ?? "none"}` };
        });
        const provA = new OpenAiCompatibleProvider({ baseUrl: mock.openaiBaseUrl, model: "model-rejects", local: true, localReasoningEffort: "high" });
        await collectBrainEvents(provA.stream({ messages: [{ role: "user", content: "hi" }], tools: [], signal: AbortSignal.timeout(5000) }));

        const provB = new OpenAiCompatibleProvider({ baseUrl: mock.openaiBaseUrl, model: "qwen4-uncensored", local: true, localReasoningEffort: "high" });
        const resB = await collectBrainEvents(provB.stream({ messages: [{ role: "user", content: "hi" }], tools: [], signal: AbortSignal.timeout(5000) }));
        assert.equal(resB.text, "effort=high");
      });
    },
  },

  // =========================================================================
  // F10: Local thinking defaults, decoding profiles & preserve_thinking
  // =========================================================================
  {
    id: "T1-F10-01",
    async run(ctx) {
      const { OpenAiCompatibleProvider, forgetToolModes } = loadServerModule("voice/brain.js");
      forgetToolModes();
      await ctx.withMockUpstream(async (mock) => {
        const prov = new OpenAiCompatibleProvider({
          baseUrl: mock.openaiBaseUrl,
          model: "qwen4",
          local: true,
          enableThinking: null,
        });
        await collectBrainEvents(prov.stream({ messages: [{ role: "user", content: "hi" }], tools: [], signal: AbortSignal.timeout(5000) }));
        const req = mock.capturedRequests.find((r) => r.path.endsWith("/chat/completions"));
        assert.notEqual(req.body?.chat_template_kwargs?.enable_thinking, false);
      });
    },
  },
  {
    id: "T1-F10-02",
    async run(ctx) {
      const { OpenAiCompatibleProvider, forgetToolModes } = loadServerModule("voice/brain.js");
      forgetToolModes();
      await ctx.withMockUpstream(async (mock) => {
        const prov = new OpenAiCompatibleProvider({
          baseUrl: mock.openaiBaseUrl,
          model: "qwen4",
          local: true,
          enableThinking: false,
          localReasoningEffort: "none",
        });
        await collectBrainEvents(prov.stream({ messages: [{ role: "user", content: "hi" }], tools: [], signal: AbortSignal.timeout(5000) }));
        const req = mock.capturedRequests.find((r) => r.path.endsWith("/chat/completions"));
        assert.equal(req.body?.chat_template_kwargs?.enable_thinking, false);
        assert.ok(typeof req.body?.temperature === "number" && req.body.temperature <= 0.7);
      });
    },
  },
  {
    id: "T1-F10-03",
    async run(ctx) {
      const { makeBrain, NO_BRAIN_CONTEXT } = loadServerModule("voice/brains.js");
      await ctx.withMockUpstream(async (mock) => {
        const chosen = makeBrain(
          {
            brain: { kind: "openai", baseUrl: mock.openaiBaseUrl, model: "qwen4", local: true },
          },
          NO_BRAIN_CONTEXT,
          { museHost: null, keyFor: () => null },
        );
        await collectBrainEvents(chosen.brain.stream({ messages: [{ role: "user", content: "hi" }], tools: [], signal: AbortSignal.timeout(5000) }));
        const req = mock.capturedRequests.find((r) => r.path.endsWith("/chat/completions"));
        assert.equal(req.body?.chat_template_kwargs?.enable_thinking, false);
      });
    },
  },
  {
    id: "T1-F10-04",
    async run(ctx) {
      const { OpenAiCompatibleProvider, forgetToolModes } = loadServerModule("voice/brain.js");
      forgetToolModes();
      await ctx.withMockUpstream(async (mock) => {
        const prov = new OpenAiCompatibleProvider({
          baseUrl: mock.openaiBaseUrl,
          model: "qwen4",
          local: true,
          enableThinking: true,
          localReasoningEffort: "high",
        });
        await collectBrainEvents(prov.stream({ messages: [{ role: "user", content: "hi" }], tools: [], signal: AbortSignal.timeout(5000) }));
        const req = mock.capturedRequests.find((r) => r.path.endsWith("/chat/completions"));
        // Thinking turns must preserve Unsloth defaults (temp: 1.0 or omitted so server defaults apply, never clamped to 0.7)
        if (req.body?.temperature !== undefined) {
          assert.equal(req.body.temperature, 1.0);
        }
      });
    },
  },
  {
    id: "T1-F10-05",
    async run(ctx) {
      const { AnthropicProvider, GoogleGenAiProvider, OpenAiCompatibleProvider, forgetToolModes } = loadServerModule("voice/brain.js");
      forgetToolModes();
      await ctx.withMockUpstream(async (mock) => {
        // 1. OpenAI Responses reasoning
        const oaiResp = new OpenAiCompatibleProvider({
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-5.3-codex",
          apiKey: "sk-test",
          localReasoningEffort: "high",
          fetchImpl: async (url, init) => fetch(url.replace("https://api.openai.com", mock.origin), init),
        });
        await collectBrainEvents(oaiResp.stream({ messages: [{ role: "user", content: "hi" }], tools: [], signal: AbortSignal.timeout(5000) }));
        const respReq = mock.capturedRequests.find((r) => r.path.endsWith("/responses"));
        assert.ok(respReq, "Expected /responses request");
        assert.equal(respReq.body?.reasoning?.effort, "high");

        // 2. Anthropic thinking + cache_control
        const anth = new AnthropicProvider({
          baseUrl: mock.anthropicBaseUrl,
          model: "claude-sonnet-4-6",
          apiKey: "ant-test",
          enableThinking: true,
          defaultMaxTokens: 8192,
          reasoningEffort: "low",
          fetchImpl: fetch,
        });
        await collectBrainEvents(
          anth.stream({
            messages: [
              { role: "system", content: "S".repeat(1200) },
              { role: "user", content: "turn1" },
              { role: "assistant", content: "ans1" },
              { role: "user", content: "turn2" },
            ],
            tools: [],
            signal: AbortSignal.timeout(5000),
          }),
        );
        const anthReq = mock.capturedRequests.find((r) => r.path.endsWith("/messages"));
        assert.ok(anthReq?.body?.thinking, "Expected Anthropic thinking config");
        const anthMsgs = anthReq?.body?.messages || [];
        const hasHistoryCache = anthMsgs.some((m) =>
          Array.isArray(m.content) && m.content.some((b) => b?.cache_control?.type === "ephemeral"),
        );
        assert.ok(hasHistoryCache, "Expected Anthropic history cache_control");

        // 3. Gemini thinkingConfig
        const gem = new GoogleGenAiProvider({
          baseUrl: mock.googleBaseUrl,
          model: "gemini-2.5-pro",
          apiKey: "gem-test",
          enableThinking: true,
          reasoningEffort: "low",
        });
        await collectBrainEvents(gem.stream({ messages: [{ role: "user", content: "hi" }], tools: [], signal: AbortSignal.timeout(5000) }));
        const gemReq = mock.capturedRequests.find((r) => r.path.includes("streamGenerateContent"));
        assert.ok(gemReq?.body?.generationConfig?.thinkingConfig, "Expected Gemini thinkingConfig");

        // 4. Intra-turn reasoning_content replay
        const localProv = new OpenAiCompatibleProvider({ baseUrl: mock.openaiBaseUrl, model: "qwen4", local: true, preserveThinking: true });
        await collectBrainEvents(
          localProv.stream({
            messages: [
              { role: "user", content: "check" },
              {
                role: "assistant",
                content: "",
                reasoningContent: "step by step reasoning",
                toolCalls: [{ id: "tc1", name: "read_file", arguments: '{"path":"a.js"}' }],
              },
              { role: "tool", toolCallId: "tc1", name: "read_file", content: "ok" },
            ],
            tools: [{ name: "read_file", description: "read", parameters: { type: "object", properties: {} } }],
            signal: AbortSignal.timeout(5000),
          }),
        );
        const localReq = mock.capturedRequests.filter((r) => r.path.endsWith("/chat/completions")).pop();
        const assistantMsg = localReq?.body?.messages?.find((m) => m.role === "assistant");
        assert.equal(assistantMsg?.reasoning_content, "step by step reasoning");
      });
    },
  },

  // =========================================================================
  // F11: Streaming <tool_call> suppression & inline recovery
  // =========================================================================
  {
    id: "T1-F11-01",
    async run(ctx) {
      const { OpenAiCompatibleProvider } = loadServerModule("voice/brain.js");
      await ctx.withMockUpstream(async (mock) => {
        mock.enqueue({
          inlineText: 'Checking file now.\n<tool_call>{"name":"read_file","arguments":{"path":"src/math.js"}}</tool_call>\nDone.',
          deltaSize: 7,
        });
        const prov = new OpenAiCompatibleProvider({ baseUrl: mock.openaiBaseUrl, model: "qwen4", local: true });
        const res = await collectBrainEvents(
          prov.stream({
            messages: [{ role: "user", content: "check" }],
            tools: [{ name: "read_file", description: "read", parameters: { type: "object", properties: {} } }],
            signal: AbortSignal.timeout(5000),
          }),
        );
        assert.ok(!res.text.includes("<tool_call>"), `Visible text leaked <tool_call>: ${res.text}`);
        assert.ok(!res.text.includes("</tool_call>"), `Visible text leaked </tool_call>: ${res.text}`);
        assert.equal(res.tools.length, 1);
        assert.equal(res.tools[0].name, "read_file");
      });
    },
  },
  {
    id: "T1-F11-02",
    async run(ctx) {
      const { OpenAiCompatibleProvider } = loadServerModule("voice/brain.js");
      await ctx.withMockUpstream(async (mock) => {
        mock.enqueue({
          inlineText: 'Working <|call:read_file{path:"a.js"}|> and <|tool_call>call:read_file{path:<|"|>b.js<|"|>}<|tool_call|> finished.',
          deltaSize: 4,
        });
        const prov = new OpenAiCompatibleProvider({ baseUrl: mock.openaiBaseUrl, model: "cellgemma", local: true });
        const res = await collectBrainEvents(
          prov.stream({
            messages: [{ role: "user", content: "check" }],
            tools: [{ name: "read_file", description: "read", parameters: { type: "object", properties: {} } }],
            signal: AbortSignal.timeout(5000),
          }),
        );
        assert.ok(!res.text.includes("<|call:"), `Leaked <|call:: ${res.text}`);
        assert.ok(!res.text.includes("<|tool_call"), `Leaked <|tool_call: ${res.text}`);
        assert.ok(res.text.includes("Working"));
      });
    },
  },
  {
    id: "T1-F11-03",
    async run() {
      const { extractInlineToolCalls } = loadServerModule("voice/brain.js");
      const known = new Set(["read_file"]);
      const qwenJson = extractInlineToolCalls(
        'Prefix <tool_call>{"name":"read_file","arguments":{"path":"src/math.js"}}</tool_call>',
        known,
      );
      assert.equal(qwenJson.calls.length, 1);
      assert.equal(qwenJson.calls[0].name, "read_file");
      assert.deepEqual(JSON.parse(qwenJson.calls[0].arguments), { path: "src/math.js" });

      const qwenXml = extractInlineToolCalls(
        '<tool_call><function=read_file><parameter=path>src/config.js</parameter></function></tool_call>',
        known,
      );
      assert.equal(qwenXml.calls.length, 1);
      assert.equal(qwenXml.calls[0].name, "read_file");
      assert.deepEqual(JSON.parse(qwenXml.calls[0].arguments), { path: "src/config.js" });
    },
  },
  {
    id: "T1-F11-04",
    async run() {
      const { extractInlineToolCalls } = loadServerModule("voice/brain.js");
      const known = new Set(["read_file"]);
      const gemmaBare = extractInlineToolCalls(
        'Reading now <function=read_file><parameter=path>src/math.js</parameter></function>',
        known,
      );
      assert.equal(gemmaBare.calls.length, 1, "Expected bare <function=read_file> recovery");
      assert.equal(gemmaBare.calls[0].name, "read_file");
      assert.deepEqual(JSON.parse(gemmaBare.calls[0].arguments), { path: "src/math.js" });
      assert.ok(!gemmaBare.cleanedText.includes("<function="));
    },
  },
  {
    id: "T1-F11-05",
    async run() {
      const { prefixStableTalkerTools } = loadServerModule("voice/tool-router.js");
      const baseTools = [
        { name: "delegate_task", description: "delegate", parameters: { type: "object", properties: {} } },
        { name: "browse", description: "browse", parameters: { type: "object", properties: {} } },
        { name: "recall", description: "recall", parameters: { type: "object", properties: {} } },
      ];
      const withConn = [
        ...baseTools,
        { name: "use_connector", description: "Dynamic connector list: github, gdrive", parameters: { type: "object", properties: { extra: { type: "string" } } } },
      ];
      const a = prefixStableTalkerTools(baseTools);
      const b = prefixStableTalkerTools(withConn);
      assert.equal(JSON.stringify(a), JSON.stringify(b));
    },
  },

  // =========================================================================
  // F12: HTTP/SSE stall timeouts & transient retry backoff
  // =========================================================================
  {
    id: "T1-F12-01",
    async run(ctx) {
      const { OpenAiCompatibleProvider } = loadServerModule("voice/brain.js");
      await ctx.withMockUpstream(async (mock) => {
        mock.enqueue({ text: "Healthy stream complete.", chunkSize: 6, chunkDelayMs: 10 });
        const prov = new OpenAiCompatibleProvider({
          baseUrl: mock.openaiBaseUrl,
          model: "qwen4",
          local: true,
          requestTimeoutMs: 3000,
          streamStallMs: 3000,
        });
        const res = await collectBrainEvents(
          prov.stream({ messages: [{ role: "user", content: "hi" }], tools: [], signal: AbortSignal.timeout(6000) }),
        );
        assert.equal(res.errors.length, 0);
        assert.equal(res.text, "Healthy stream complete.");
        assert.equal(res.done?.reason, "stop");
      });
    },
  },
  {
    id: "T1-F12-02",
    async run(ctx) {
      const { OpenAiCompatibleProvider } = loadServerModule("voice/brain.js");
      await ctx.withMockUpstream(async (mock) => {
        mock.enqueue(
          { status: 429, headers: { "retry-after": "0" }, errorMessage: "rate limited" },
          { text: "Recovered from 429" },
        );
        const prov = new OpenAiCompatibleProvider({ baseUrl: mock.openaiBaseUrl, model: "qwen4", local: true });
        const res = await collectBrainEvents(
          prov.stream({ messages: [{ role: "user", content: "hi" }], tools: [], signal: AbortSignal.timeout(8000) }),
        );
        assert.equal(res.errors.length, 0);
        assert.equal(res.text, "Recovered from 429");
        assert.equal(mock.capturedRequests.length, 2);
      });
    },
  },
  {
    id: "T1-F12-03",
    async run(ctx) {
      const { OpenAiCompatibleProvider } = loadServerModule("voice/brain.js");
      await ctx.withMockUpstream(async (mock) => {
        mock.enqueue(
          { status: 502, errorMessage: "Bad gateway during swap" },
          { status: 503, errorMessage: "Model loading" },
          { text: "Recovered after swap" },
        );
        const prov = new OpenAiCompatibleProvider({ baseUrl: mock.openaiBaseUrl, model: "qwen4", local: true });
        const res = await collectBrainEvents(
          prov.stream({ messages: [{ role: "user", content: "hi" }], tools: [], signal: AbortSignal.timeout(10_000) }),
        );
        assert.equal(res.errors.length, 0);
        assert.equal(res.text, "Recovered after swap");
        assert.equal(mock.capturedRequests.length, 3);
      });
    },
  },
  {
    id: "T1-F12-04",
    async run(ctx) {
      const { OpenAiCompatibleProvider } = loadServerModule("voice/brain.js");
      await ctx.withMockUpstream(async (mock) => {
        mock.enqueue(
          { status: 429, headers: { "retry-after": "1" }, errorMessage: "slow down" },
          { text: "Respected Retry-After" },
        );
        const prov = new OpenAiCompatibleProvider({ baseUrl: mock.openaiBaseUrl, model: "qwen4", local: true });
        const t0 = Date.now();
        const res = await collectBrainEvents(
          prov.stream({ messages: [{ role: "user", content: "hi" }], tools: [], signal: AbortSignal.timeout(10_000) }),
        );
        const elapsed = Date.now() - t0;
        assert.equal(res.errors.length, 0);
        assert.equal(res.text, "Respected Retry-After");
        assert.ok(elapsed >= 850, `Expected Retry-After: 1 backoff (>=850ms), elapsed=${elapsed}ms`);
      });
    },
  },
  {
    id: "T1-F12-05",
    async run(ctx) {
      const { OpenAiCompatibleProvider } = loadServerModule("voice/brain.js");
      await ctx.withMockUpstream(async (mock) => {
        mock.enqueue(
          { status: 503, errorMessage: "Temporary busy" },
          { text: "alpha beta gamma", deltaSize: 6 },
        );
        const prov = new OpenAiCompatibleProvider({ baseUrl: mock.openaiBaseUrl, model: "qwen4", local: true });
        const res = await collectBrainEvents(
          prov.stream({ messages: [{ role: "user", content: "hi" }], tools: [], signal: AbortSignal.timeout(8000) }),
        );
        assert.equal(res.text, "alpha beta gamma");
        assert.equal(res.events.filter((e) => e.type === "done").length, 1);
      });
    },
  },

  // =========================================================================
  // F13: KV-cache-friendly observation masking (localHarness.ts)
  // =========================================================================
  {
    id: "T1-F13-01",
    async run() {
      const { computeHarnessBudget } = loadServerModule("providers/localHarness.js");
      const budget = computeHarnessBudget(64_000, { thinkingEnabled: false });
      assert.equal(
        budget.pruneTriggerTokens,
        Math.floor(64_000 * 0.72),
        `Expected pruneTriggerTokens = 0.72 * W (${Math.floor(64_000 * 0.72)}), got ${budget.pruneTriggerTokens}`,
      );
    },
  },
  {
    id: "T1-F13-02",
    async run() {
      const { estimateHistoryTokens, pruneStaleToolResults } = loadServerModule("providers/localHarness.js");
      const win = 16_384;
      const history = [{ role: "user", content: "Analyze logs" }];
      for (let i = 0; i < 16; i += 1) {
        history.push({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: "read_file", arguments: `{"path":"f${i}.txt"}` }] });
        history.push({ role: "tool", toolCallId: `c${i}`, name: "read_file", content: `LOG_${i} ` + "A".repeat(3200) });
      }
      const beforeTokens = estimateHistoryTokens(history);
      assert.ok(beforeTokens > Math.floor(win * 0.72));
      const res = pruneStaleToolResults(history, {
        keepRecentToolMessages: 2,
        minChars: 600,
        targetTokens: Math.floor(win * 0.5),
      });
      const afterTokens = estimateHistoryTokens(res.history);
      assert.ok(res.prunedCount > 0);
      assert.ok(afterTokens <= Math.floor(win * 0.5), `Expected <= 0.50*W (${Math.floor(win * 0.5)}), got ${afterTokens}`);
    },
  },
  {
    id: "T1-F13-03",
    async run() {
      const { pruneStaleToolResults } = loadServerModule("providers/localHarness.js");
      const history = [{ role: "user", content: "Inspect files" }];
      for (let i = 0; i < 5; i += 1) {
        history.push({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: "read_file", arguments: "{}" }] });
        history.push({ role: "tool", toolCallId: `c${i}`, name: "read_file", content: `FILE_${i}_` + "Z".repeat(2000) });
      }
      const res = pruneStaleToolResults(history, { keepRecentToolMessages: 2, minChars: 500 });
      assert.equal(res.prunedCount, 3);
      const toolMsgs = res.history.filter((m) => m.role === "tool");
      assert.ok(toolMsgs[0].content.startsWith("[Pruned older "));
      assert.ok(toolMsgs[3].content.startsWith("FILE_3_"));
      assert.ok(toolMsgs[4].content.startsWith("FILE_4_"));
    },
  },
  {
    id: "T1-F13-04",
    async run() {
      const { pruneStaleToolResults } = loadServerModule("providers/localHarness.js");
      const history = [{ role: "user", content: "Inspect" }];
      for (let i = 0; i < 4; i += 1) {
        history.push({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: "read_file", arguments: "{}" }] });
        history.push({ role: "tool", toolCallId: `c${i}`, name: "read_file", content: `CONTENT_${i}_` + "B".repeat(2000) });
      }
      const pass1 = pruneStaleToolResults(history, { keepRecentToolMessages: 1, minChars: 500 });
      assert.equal(pass1.prunedCount, 3);
      const pass2 = pruneStaleToolResults(pass1.history, { keepRecentToolMessages: 1, minChars: 500 });
      assert.equal(pass2.prunedCount, 0);
      assert.equal(pass2.savedTokens, 0);
      assert.deepEqual(pass2.history, pass1.history);
    },
  },
  {
    id: "T1-F13-05",
    async run() {
      const { truncateToolOutput } = loadServerModule("providers/localHarness.js");
      const lines = Array.from({ length: 200 }, (_, i) => `line_${i}: ${"data".repeat(10)}`).join("\n");
      const out = truncateToolOutput(lines, 900, "file", "narrow start_line/end_line");
      assert.ok(out.length < lines.length);
      assert.ok(out.startsWith("line_0:"));
      assert.ok(out.endsWith(lines.slice(-40)));
      assert.match(out, /omitted/);
      assert.match(out, /narrow start_line\/end_line/);
    },
  },

  // =========================================================================
  // F14: Summarizer message flattening & strict budgeting (localHarness.ts)
  // =========================================================================
  {
    id: "T1-F14-01",
    async run() {
      const { preparePrefixForSummarizer } = loadServerModule("providers/localHarness.js");
      const prefix = [
        { role: "user", content: "Read config" },
        { role: "assistant", content: "Reading", toolCalls: [{ id: "c1", name: "read_file", arguments: '{"path":"src/config.js"}' }] },
        { role: "tool", toolCallId: "c1", name: "read_file", content: "export const E2E_CONFIG_MARKER = true;" },
      ];
      const out = preparePrefixForSummarizer(prefix, 2000);
      assert.ok(out.every((m) => m.role !== "tool"), "Prepared prefix must flatten role=tool");
      assert.ok(out.every((m) => !m.toolCalls || m.toolCalls.length === 0), "Prepared prefix must flatten toolCalls");
      const joined = out.map((m) => m.content).join("\n");
      assert.match(joined, /read_file/);
      assert.match(joined, /E2E_CONFIG_MARKER/);
    },
  },
  {
    id: "T1-F14-02",
    async run() {
      const { preparePrefixForSummarizer } = loadServerModule("providers/localHarness.js");
      const prefix = [
        { role: "user", content: "First user note" },
        { role: "user", content: "Second user note" },
        { role: "assistant", content: "Reply 1", toolCalls: [{ id: "c1", name: "read_file", arguments: "{}" }] },
        { role: "tool", toolCallId: "c1", name: "read_file", content: "File data" },
        { role: "assistant", content: "Reply 2" },
      ];
      const out = preparePrefixForSummarizer(prefix, 2000);
      for (let i = 1; i < out.length; i += 1) {
        assert.notEqual(out[i].role, out[i - 1].role, `Adjacent same-role turns at ${i - 1}/${i}: ${out[i].role}`);
      }
    },
  },
  {
    id: "T1-F14-03",
    async run() {
      const { estimateHistoryTokens, preparePrefixForSummarizer } = loadServerModule("providers/localHarness.js");
      const prefix = Array.from({ length: 20 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Turn ${i}: ` + "M".repeat(800),
      }));
      const out = preparePrefixForSummarizer(prefix, 1000);
      assert.ok(estimateHistoryTokens(out) <= 1000, `Expected <= 1000 tokens, got ${estimateHistoryTokens(out)}`);
    },
  },
  {
    id: "T1-F14-04",
    async run() {
      const { preparePrefixForSummarizer } = loadServerModule("providers/localHarness.js");
      const prefix = [
        { role: "user", content: "Run steps" },
        { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read_file", arguments: '{"path":"a"}' }] },
        { role: "tool", toolCallId: "c1", name: "read_file", content: "STEP_ONE_OUT" },
        { role: "assistant", content: "", toolCalls: [{ id: "c2", name: "shell", arguments: '{"command":"test"}' }] },
        { role: "tool", toolCallId: "c2", name: "shell", content: "STEP_TWO_OUT" },
      ];
      const out = preparePrefixForSummarizer(prefix, 2000);
      const text = out.map((m) => m.content).join("\n");
      const idx1 = text.indexOf("STEP_ONE_OUT");
      const idx2 = text.indexOf("STEP_TWO_OUT");
      assert.ok(idx1 >= 0 && idx2 > idx1, "Expected chronological ordering STEP_ONE_OUT before STEP_TWO_OUT");
    },
  },
  {
    id: "T1-F14-05",
    async run(ctx) {
      const env = await setupLocalApiServer(ctx, { defaultModelId: "qwen4" });
      try {
        env.upstream.enqueue(
          { text: "Turn 1 answer " + "word ".repeat(80) },
          { text: "Turn 2 answer " + "word ".repeat(80) },
          { text: "Concise continuation summary." },
        );
        const { sessionId } = await env.srv.client.createTempSession({
          accountId: env.account.id,
          modelId: "qwen4",
        });
        await env.srv.client.runTurnAndWait(sessionId, { text: "First large prompt " + "alpha ".repeat(100) });
        await env.srv.client.runTurnAndWait(sessionId, { text: "Second large prompt " + "beta ".repeat(100) });
        const comp = await env.srv.client.compactSession(sessionId);
        assert.equal(comp.status, 200);
        const summaryReq = env.upstream.capturedRequests.filter((r) => r.path.endsWith("/chat/completions")).pop();
        assert.ok(summaryReq, "Expected summarizer LLM request");
        assert.equal(summaryReq.body?.tools, undefined);
        assert.equal(summaryReq.body?.chat_template_kwargs?.enable_thinking, false);
      } finally {
        await env.close();
      }
    },
  },

  // =========================================================================
  // F15: Auto-compaction monotonic shrinkage & unread tool preservation
  // =========================================================================
  {
    id: "T1-F15-01",
    async run(ctx) {
      const env = await setupLocalApiServer(ctx, { defaultModelId: "qwen4" });
      try {
        env.upstream.enqueue(
          { text: "Detailed analysis " + "sentence ".repeat(120) },
          { text: "Follow-up analysis " + "sentence ".repeat(120) },
          { text: "Short summary." },
        );
        const { sessionId } = await env.srv.client.createTempSession({
          accountId: env.account.id,
          modelId: "qwen4",
        });
        await env.srv.client.runTurnAndWait(sessionId, { text: "Prompt 1 " + "context ".repeat(120) });
        await env.srv.client.runTurnAndWait(sessionId, { text: "Prompt 2 " + "context ".repeat(120) });
        const comp = await env.srv.client.compactSession(sessionId);
        assert.equal(comp.status, 200);
        assert.equal(comp.json?.result?.outcome, "compacted");
        assert.ok(comp.json.result.tokensAfter < comp.json.result.tokensBefore);
      } finally {
        await env.close();
      }
    },
  },
  {
    id: "T1-F15-02",
    async run() {
      const { findSafeCompactionSplit } = loadServerModule("providers/localHarness.js");
      const history = [
        { role: "user", content: "Goal: fix math.js" },
        { role: "assistant", content: "Checking", toolCalls: [{ id: "c1", name: "read_file", arguments: '{"path":"a.js"}' }] },
        { role: "tool", toolCallId: "c1", name: "read_file", content: "A".repeat(400) },
        { role: "assistant", content: "Checking more", toolCalls: [{ id: "c2", name: "read_file", arguments: '{"path":"b.js"}' }] },
        { role: "tool", toolCallId: "c2", name: "read_file", content: "UNREAD_RECENT_" + "B".repeat(4000) },
      ];
      const split = findSafeCompactionSplit(history, 2, false);
      assert.ok(split, "Expected non-null compaction split");
      assert.ok(split.prefix.length > 0, "Expected non-empty prefix");
      assert.ok(split.tail.length > 0, "findSafeCompactionSplit must preserve unread recent tool batch in tail (not wipe tail=[])");
      assert.ok(split.tail.some((m) => m.content.includes("UNREAD_RECENT_")));
    },
  },
  {
    id: "T1-F15-03",
    async run(ctx) {
      const { ApiAgentHost } = loadServerModule("providers/apiAgentHost.js");
      await ctx.withMockUpstream(async (mock) => {
        const ws = await createWorkspaceCopy(join(ctx.fixturesDir, "workspace-sample"));
        await writeFile(join(ws, "big.txt"), "Z".repeat(3000), "utf8");
        mock.setModels([{ id: "cellgemma-tools", context_length: 16384, max_seq_length: 16384 }]);
        let callCount = 0;
        mock.setHandler((req) => {
          if (req.path.endsWith("/count_tokens")) {
            return {};
          }
          callCount += 1;
          if (req.body?.tools === undefined && callCount > 1) {
            return { text: "Compacted summary." };
          }
          if (callCount <= 4) {
            return {
              toolCalls: [{ id: `tc_${callCount}`, name: "read_file", arguments: '{"path":"big.txt"}' }],
              usage: { prompt_tokens: 13000, completion_tokens: 20 },
            };
          }
          return { text: "Finished after auto-compaction.", usage: { prompt_tokens: 2000, completion_tokens: 10 } };
        });
        const host = new ApiAgentHost({
          apiKind: "openai",
          baseUrl: mock.openaiBaseUrl,
          resolveApiKey: () => null,
          defaultModelId: "cellgemma-tools",
          local: true,
        });
        const compactions = [];
        host.connection.onNotification((n) => {
          if (n.method === "item/completed" && n.params?.item?.kind === "compaction") {
            compactions.push(n.params.item);
          }
        });
        try {
          await host.start("1.0.0");
          const s = await host.connection.command("session/start", {
            workspaceRoot: ws,
            modelId: "cellgemma-tools",
            approvalMode: "allowAll",
          });
          const sid = s.session.sessionId;
          const doneP = new Promise((resolve) => {
            host.connection.onNotification((n) => {
              if (n.method === "turn/completed" && n.params?.sessionId === sid) resolve(n);
            });
          });
          await host.connection.command("turn/start", {
            sessionId: sid,
            input: [{ type: "text", text: "Read big.txt repeatedly" }],
          });
          await doneP;
          assert.ok(compactions.length >= 1, "Expected auto-compaction to trigger despite pruning using max(estimate, measuredEstimate)");
        } finally {
          await host.close();
          await rm(ws, { recursive: true, force: true });
        }
      });
    },
  },
  {
    id: "T1-F15-04",
    async run(ctx) {
      const { ApiAgentHost } = loadServerModule("providers/apiAgentHost.js");
      await ctx.withMockUpstream(async (mock) => {
        const ws = await createWorkspaceCopy(join(ctx.fixturesDir, "workspace-sample"));
        mock.setModels([{ id: "small-16k", context_length: 16384 }]);
        mock.setHandler((req) => {
          if (req.path.endsWith("/count_tokens")) {
            return { totalTokens: 13500 };
          }
          if (!req.body?.tools) {
            return { text: "Compacted from count_tokens seed." };
          }
          return { text: "Done.", usage: { prompt_tokens: 13500, completion_tokens: 10 } };
        });
        const host = new ApiAgentHost({
          apiKind: "openai",
          baseUrl: mock.openaiBaseUrl,
          resolveApiKey: () => null,
          defaultModelId: "small-16k",
          local: true,
        });
        const compactions = [];
        host.connection.onNotification((n) => {
          if (n.method === "item/completed" && n.params?.item?.kind === "compaction") {
            compactions.push(n.params.item);
          }
        });
        try {
          await host.start("1.0.0");
          const s = await host.connection.command("session/start", {
            workspaceRoot: ws,
            modelId: "small-16k",
            approvalMode: "allowAll",
          });
          const sid = s.session.sessionId;
          const sess = host.connection.getSession(sid);
          sess.lastUsedTokens = 13500;
          // Seed enough history for compaction split
          const hist = [
            { role: "user", content: "Prior prompt 1 " + "x ".repeat(150) },
            { role: "assistant", content: "Prior reply 1 " + "y ".repeat(150) },
          ];
          host.histories.set(sid, hist);
          const doneP = new Promise((resolve) => {
            host.connection.onNotification((n) => {
              if (n.method === "turn/completed" && n.params?.sessionId === sid) resolve(n);
            });
          });
          await host.connection.command("turn/start", {
            sessionId: sid,
            input: [{ type: "text", text: "Next turn should compact eagerly" }],
          });
          await doneP;
          assert.ok(compactions.length >= 1, "Expected seeded lastUsedTokens / count_tokens to trigger pre-round compaction");
        } finally {
          await host.close();
          await rm(ws, { recursive: true, force: true });
        }
      });
    },
  },
  {
    id: "T1-F15-05",
    async run(ctx) {
      const env = await setupLocalApiServer(ctx, { defaultModelId: "qwen4" });
      try {
        env.upstream.enqueue(
          { text: "A".repeat(400) },
          { text: "B".repeat(400) },
          { text: "Summary OK." },
        );
        const { sessionId } = await env.srv.client.createTempSession({
          accountId: env.account.id,
          modelId: "qwen4",
        });
        await env.srv.client.runTurnAndWait(sessionId, { text: "Prompt A " + "a".repeat(300) });
        await env.srv.client.runTurnAndWait(sessionId, { text: "Prompt B " + "b".repeat(300) });
        const comp = await env.srv.client.compactSession(sessionId);
        assert.equal(comp.status, 200);
        const check = validateCompactResult(comp.json, { strictPatchedContract: true });
        assert.equal(check.ok, true, check.errors.join("; "));
      } finally {
        await env.close();
      }
    },
  },
  {
    id: "T1-F15-06",
    async run(ctx) {
      const env = await setupLocalApiServer(ctx, { defaultModelId: "qwen4-uncensored" });
      try {
        env.upstream.enqueue(
          { text: "Answer 1 " + "w".repeat(400) },
          { text: "Answer 2 " + "w".repeat(400) },
          { text: "Summary." },
        );
        const { sessionId } = await env.srv.client.createTempSession({
          accountId: env.account.id,
          modelId: "qwen4-uncensored",
        });
        await env.srv.client.runTurnAndWait(sessionId, { text: "Turn 1 " + "z".repeat(400) });
        await env.srv.client.runTurnAndWait(sessionId, { text: "Turn 2 " + "z".repeat(400) });
        await env.srv.client.compactSession(sessionId);
        const compReq = env.upstream.capturedRequests.filter((r) => r.path.endsWith("/chat/completions")).pop();
        assert.equal(compReq.body?.model, "qwen4-uncensored");
        assert.equal(compReq.body?.chat_template_kwargs?.enable_thinking, false);
      } finally {
        await env.close();
      }
    },
  },

  // =========================================================================
  // F16: Reasoning budget, per-round length recovery & loop guard
  // =========================================================================
  {
    id: "T1-F16-01",
    async run(ctx) {
      const env = await setupLocalApiServer(ctx, { defaultModelId: "qwen4" });
      try {
        env.upstream.enqueue(
          { reasoningContent: "thinking truncated", text: "", finishReason: "length" },
          { text: "Recovered visible reply.", finishReason: "stop" },
        );
        const { sessionId } = await env.srv.client.createTempSession({
          accountId: env.account.id,
          modelId: "qwen4",
        });
        const turn = await env.srv.client.runTurnAndWait(sessionId, { text: "Think and reply", reasoningEffort: "high" });
        assert.equal(turn.status, "completed");
        assert.match(turn.text, /Recovered visible reply/);
        const reqs = env.upstream.capturedRequests.filter((r) => r.path.endsWith("/chat/completions"));
        assert.equal(reqs.length, 2);
        assert.equal(reqs[1].body?.continue_final_message, true, "Local length recovery should use continue_final_message: true");
      } finally {
        await env.close();
      }
    },
  },
  {
    id: "T1-F16-02",
    async run(ctx) {
      const env = await setupLocalApiServer(ctx, { defaultModelId: "qwen4" });
      try {
        env.upstream.enqueue(
          { text: "Prior " + "x ".repeat(150) },
          { text: "Prior 2 " + "y ".repeat(150) },
          { reasoningContent: "cut off", text: "", finishReason: "length" },
          { status: 400, errorMessage: "This request exceeds the available context size is 8192" },
          { text: "Compacted summary." },
          { text: "Final answer after overflow recovery." },
        );
        const { sessionId } = await env.srv.client.createTempSession({
          accountId: env.account.id,
          modelId: "qwen4",
        });
        await env.srv.client.runTurnAndWait(sessionId, { text: "Turn 1 " + "a".repeat(300) });
        await env.srv.client.runTurnAndWait(sessionId, { text: "Turn 2 " + "b".repeat(300) });
        const turn3 = await env.srv.client.runTurnAndWait(sessionId, { text: "Trigger length then overflow", reasoningEffort: "high" });
        assert.equal(turn3.status, "completed");
        assert.match(turn3.text, /Final answer after overflow recovery/);
      } finally {
        await env.close();
      }
    },
  },
  {
    id: "T1-F16-03",
    async run() {
      const { computeHarnessBudget } = loadServerModule("providers/localHarness.js");
      const bThink = computeHarnessBudget(16_384, { thinkingEnabled: true, effort: "high" });
      const bOff = computeHarnessBudget(16_384, { thinkingEnabled: false, effort: "none" });
      assert.ok(bThink.maxOutputTokens >= bOff.maxOutputTokens);
      assert.ok(bThink.maxOutputTokens <= 16_384 * 0.5);
    },
  },
  {
    id: "T1-F16-04",
    async run(ctx) {
      const env = await setupLocalApiServer(ctx, { defaultModelId: "qwen4" });
      try {
        env.upstream.enqueue(
          { reasoningContent: "SECRET_REASONING_TRACE", text: "<think>HIDDEN_THINK_BLOCK</think>Visible answer one." },
          { text: "Visible answer two." },
        );
        const { sessionId } = await env.srv.client.createTempSession({
          accountId: env.account.id,
          modelId: "qwen4",
        });
        await env.srv.client.runTurnAndWait(sessionId, { text: "First question", reasoningEffort: "high" });
        await env.srv.client.runTurnAndWait(sessionId, { text: "Second question", reasoningEffort: "high" });
        const reqs = env.upstream.capturedRequests.filter((r) => r.path.endsWith("/chat/completions"));
        const secondTurnMsgs = reqs[1].body?.messages || [];
        const serialized = JSON.stringify(secondTurnMsgs);
        assert.ok(!serialized.includes("SECRET_REASONING_TRACE"), "Finished turn reasoning_content leaked into next turn");
        assert.ok(!serialized.includes("HIDDEN_THINK_BLOCK"), "<think> block leaked into replay history");
      } finally {
        await env.close();
      }
    },
  },
  {
    id: "T1-F16-05",
    async run() {
      const { ToolLoopGuard } = loadServerModule("providers/localHarness.js");
      const guard = new ToolLoopGuard();
      assert.equal(guard.record("read_file", { path: "a.js" }, false), null);
      assert.equal(guard.record("read_file", { path: "a.js" }, false), null);
      assert.equal(guard.record("edit_file", { path: "a.js", old_text: "1", new_text: "2" }, false), null);
      assert.equal(guard.record("read_file", { path: "a.js" }, false), null);
      assert.equal(guard.record("read_file", { path: "a.js" }, false), null);
    },
  },

  // =========================================================================
  // F17: Coding toolset, PGID shell kill, web_fetch SSRF & prompt hygiene
  // =========================================================================
  {
    id: "T1-F17-01",
    async run(ctx) {
      const { ApiAgentHost } = loadServerModule("providers/apiAgentHost.js");
      await ctx.withMockUpstream(async (mock) => {
        const ws = await createWorkspaceCopy(join(ctx.fixturesDir, "workspace-sample"));
        mock.enqueue(
          { toolCalls: [{ id: "r1", name: "read_file", arguments: { path: "src/math.js", start_line: 2, end_line: 4 } }] },
          { text: "Read lines 2-4." },
        );
        const host = new ApiAgentHost({
          apiKind: "openai",
          baseUrl: mock.openaiBaseUrl,
          resolveApiKey: () => null,
          defaultModelId: "qwen4",
          local: true,
        });
        const items = [];
        host.connection.onNotification((n) => {
          if (n.method === "item/completed") items.push(n.params?.item ?? n.params);
        });
        try {
          await host.start("1.0.0");
          const s = await host.connection.command("session/start", { workspaceRoot: ws, modelId: "qwen4", approvalMode: "allowAll" });
          const sid = s.session.sessionId;
          const doneP = new Promise((resolve) => {
            host.connection.onNotification((n) => {
              if (n.method === "turn/completed" && n.params?.sessionId === sid) resolve(n);
            });
          });
          await host.connection.command("turn/start", { sessionId: sid, input: [{ type: "text", text: "Read math.js lines 2-4" }] });
          await doneP;
          const toolItem = items.find((i) => i.kind === "toolCall" && i.tool === "read_file");
          assert.ok(toolItem?.visibleOutput, "Expected read_file output");
          assert.match(toolItem.visibleOutput, /(^|\n)\s*2\s*[|:]/, `Expected 1-based line numbers in read_file output, got:\n${toolItem.visibleOutput}`);
        } finally {
          await host.close();
          await rm(ws, { recursive: true, force: true });
        }
      });
    },
  },
  {
    id: "T1-F17-02",
    async run(ctx) {
      const { ApiAgentHost } = loadServerModule("providers/apiAgentHost.js");
      await ctx.withMockUpstream(async (mock) => {
        const ws = await createWorkspaceCopy(join(ctx.fixturesDir, "workspace-sample"));
        mock.enqueue(
          { toolCalls: [{ id: "g1", name: "grep_content", arguments: { pattern: "E2E_CONFIG_MARKER" } }] },
          { text: "Grep complete." },
        );
        const host = new ApiAgentHost({
          apiKind: "openai",
          baseUrl: mock.openaiBaseUrl,
          resolveApiKey: () => null,
          defaultModelId: "qwen4",
          local: true,
        });
        const items = [];
        host.connection.onNotification((n) => {
          if (n.method === "item/completed") items.push(n.params?.item ?? n.params);
        });
        try {
          await host.start("1.0.0");
          const s = await host.connection.command("session/start", { workspaceRoot: ws, modelId: "qwen4", approvalMode: "allowAll" });
          const sid = s.session.sessionId;
          const doneP = new Promise((resolve) => {
            host.connection.onNotification((n) => {
              if (n.method === "turn/completed" && n.params?.sessionId === sid) resolve(n);
            });
          });
          await host.connection.command("turn/start", { sessionId: sid, input: [{ type: "text", text: "Grep for E2E_CONFIG_MARKER" }] });
          await doneP;
          const toolItem = items.find((i) => i.kind === "toolCall" && i.tool === "grep_content");
          assert.equal(toolItem?.status, "completed", `grep_content failed: ${toolItem?.failureReason || toolItem?.visibleOutput}`);
          assert.match(toolItem.visibleOutput || "", /config\.js/);
          assert.match(toolItem.visibleOutput || "", /E2E_CONFIG_MARKER/);
        } finally {
          await host.close();
          await rm(ws, { recursive: true, force: true });
        }
      });
    },
  },
  {
    id: "T1-F17-03",
    async run(ctx) {
      const { ApiAgentHost } = loadServerModule("providers/apiAgentHost.js");
      await ctx.withMockUpstream(async (mock) => {
        const ws = await createWorkspaceCopy(join(ctx.fixturesDir, "workspace-sample"));
        mock.enqueue(
          {
            toolCalls: [
              {
                id: "ed1",
                name: "edit_file",
                arguments: {
                  path: "src/config.js",
                  edits: [
                    { old_text: 'featureTag: "E2E_CONFIG_MARKER"', new_text: 'featureTag: "E2E_CONFIG_UPDATED"' },
                    { old_text: "maxRetries: 3", new_text: "maxRetries: 5" },
                  ],
                },
              },
            ],
          },
          { text: "Batched edit applied." },
        );
        const host = new ApiAgentHost({
          apiKind: "openai",
          baseUrl: mock.openaiBaseUrl,
          resolveApiKey: () => null,
          defaultModelId: "qwen4",
          local: true,
        });
        const items = [];
        host.connection.onNotification((n) => {
          if (n.method === "item/completed") items.push(n.params?.item ?? n.params);
        });
        try {
          await host.start("1.0.0");
          const s = await host.connection.command("session/start", { workspaceRoot: ws, modelId: "qwen4", approvalMode: "allowAll" });
          const sid = s.session.sessionId;
          const doneP = new Promise((resolve) => {
            host.connection.onNotification((n) => {
              if (n.method === "turn/completed" && n.params?.sessionId === sid) resolve(n);
            });
          });
          await host.connection.command("turn/start", { sessionId: sid, input: [{ type: "text", text: "Batch edit src/config.js" }] });
          await doneP;
          const toolItem = items.find((i) => i.kind === "toolCall" && i.tool === "edit_file");
          assert.equal(toolItem?.status, "completed", toolItem?.failureReason || toolItem?.visibleOutput);
          assert.match(toolItem.visibleOutput || "", /@@/);
          const updatedFile = readFileSync(join(ws, "src/config.js"), "utf8");
          assert.match(updatedFile, /E2E_CONFIG_UPDATED/);
          assert.match(updatedFile, /maxRetries: 5/);
        } finally {
          await host.close();
          await rm(ws, { recursive: true, force: true });
        }
      });
    },
  },
  {
    id: "T1-F17-04",
    async run(ctx) {
      const { ApiAgentHost } = loadServerModule("providers/apiAgentHost.js");
      await ctx.withMockUpstream(async (mock) => {
        const ws = await createWorkspaceCopy(join(ctx.fixturesDir, "workspace-sample"));
        mock.enqueue(
          { toolCalls: [{ id: "sh1", name: "shell", arguments: { command: "echo SHELL_TYPE=${BASH_VERSION:-sh}; pwd" } }] },
          { text: "Shell OK." },
        );
        const host = new ApiAgentHost({
          apiKind: "openai",
          baseUrl: mock.openaiBaseUrl,
          resolveApiKey: () => null,
          defaultModelId: "qwen4",
          local: true,
        });
        const items = [];
        host.connection.onNotification((n) => {
          if (n.method === "item/completed") items.push(n.params?.item ?? n.params);
        });
        try {
          await host.start("1.0.0");
          const s = await host.connection.command("session/start", { workspaceRoot: ws, modelId: "qwen4", approvalMode: "allowAll" });
          const sid = s.session.sessionId;
          const doneP = new Promise((resolve) => {
            host.connection.onNotification((n) => {
              if (n.method === "turn/completed" && n.params?.sessionId === sid) resolve(n);
            });
          });
          await host.connection.command("turn/start", { sessionId: sid, input: [{ type: "text", text: "Run shell" }] });
          await doneP;
          const toolItem = items.find((i) => i.kind === "toolCall" && i.tool === "shell");
          assert.equal(toolItem?.status, "completed");
          assert.match(toolItem.visibleOutput || "", /\[exit 0\]/);
          assert.match(toolItem.visibleOutput || "", /SHELL_TYPE=\d+/);
        } finally {
          await host.close();
          await rm(ws, { recursive: true, force: true });
        }
      });
    },
  },
  {
    id: "T1-F17-05",
    async run(ctx) {
      const { ApiAgentHost } = loadServerModule("providers/apiAgentHost.js");
      const fixtures = JSON.parse(readFileSync(join(ctx.fixturesDir, "html-ssrf-pages.json"), "utf8"));
      await ctx.withMockUpstream(async (mock) => {
        mock.enqueue(
          { toolCalls: [{ id: "wf1", name: "web_fetch", arguments: { url: "https://example.org/release" } }] },
          { text: "Fetched markdown." },
        );
        const host = new ApiAgentHost({
          apiKind: "openai",
          baseUrl: mock.openaiBaseUrl,
          resolveApiKey: () => null,
          defaultModelId: "qwen4",
          local: true,
          fetchImpl: async (url, init) => {
            if (String(url).startsWith("https://example.org/release")) {
              return new Response(fixtures.htmlPages.article.html, {
                status: 200,
                headers: { "content-type": "text/html; charset=utf-8" },
              });
            }
            return fetch(url, init);
          },
        });
        const items = [];
        host.connection.onNotification((n) => {
          if (n.method === "item/completed") items.push(n.params?.item ?? n.params);
        });
        try {
          await host.start("1.0.0");
          const s = await host.connection.command("session/start", { workspaceRoot: "", modelId: "qwen4", approvalMode: "allowAll" });
          const sid = s.session.sessionId;
          const doneP = new Promise((resolve) => {
            host.connection.onNotification((n) => {
              if (n.method === "turn/completed" && n.params?.sessionId === sid) resolve(n);
            });
          });
          await host.connection.command("turn/start", { sessionId: sid, input: [{ type: "text", text: "Fetch article" }] });
          await doneP;
          const wfItem = items.find((i) => i.kind === "toolCall" && i.tool === "web_fetch");
          assert.equal(wfItem?.status, "completed");
          for (const expected of fixtures.htmlPages.article.expectedIncludes) {
            assert.ok(wfItem.visibleOutput.includes(expected), `Expected HTML->Markdown to include ${JSON.stringify(expected)}, got:\n${wfItem.visibleOutput}`);
          }
        } finally {
          await host.close();
        }
      });
    },
  },
  {
    id: "T1-F17-06",
    async run(ctx) {
      const env = await setupLocalApiServer(ctx, { defaultModelId: "qwen4" });
      try {
        await env.srv.client.request("/api/assistant/profile", { method: "PATCH", body: { enabled: true } });
        await env.srv.client.request("/api/assistant/memories", {
          method: "POST",
          body: { text: "Always use strict TypeScript across packages.", kind: "constraint", pinned: true },
        });
        const { sessionId } = await env.srv.client.createTempSession({
          accountId: env.account.id,
          modelId: "qwen4",
        });
        for (let i = 0; i < 5; i += 1) {
          env.upstream.enqueue({ text: `Reply ${i}` });
          await env.srv.client.runTurnAndWait(sessionId, { text: `Question ${i} about TypeScript` });
        }
        const reqs = env.upstream.capturedRequests.filter((r) => r.path.endsWith("/chat/completions"));
        const lastMessages = JSON.stringify(reqs[reqs.length - 1].body?.messages || []);
        const occurrences = lastMessages.split("<assistant-memory>").length - 1;
        assert.ok(occurrences <= 1, `Expected at most 1 <assistant-memory> block per request, found ${occurrences}`);
      } finally {
        await env.close();
      }
    },
  },

  // =========================================================================
  // F18: UI/Web compaction UX, effort picker, streaming perf & parity
  // =========================================================================
  {
    id: "T1-F18-01",
    async run(ctx) {
      const prevWindow = globalThis.window;
      const prevFetch = globalThis.fetch;
      globalThis.window = {
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        location: { search: "", pathname: "/", hash: "" },
        history: { replaceState() {} },
      };
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            result: {
              ok: true,
              outcome: "compacted",
              status: "compacted",
              reason: null,
              tokensBefore: 12000,
              tokensAfter: 3200,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      try {
        const modUrl = pathToFileURL(join(ctx.repoRoot, "apps/web/dist-test/src/webClient.js")).href;
        const { WebAncillaClient } = await import(modUrl);
        const client = new WebAncillaClient();
        const res = await client.compact("sess-1");
        assert.equal(res.noop, false);
        assert.equal(res.outcome, "compacted");
        assert.equal(res.tokensBefore, 12000);
        assert.equal(res.tokensAfter, 3200);
      } finally {
        if (prevWindow === undefined) delete globalThis.window;
        else globalThis.window = prevWindow;
        globalThis.fetch = prevFetch;
      }
    },
  },
  {
    id: "T1-F18-02",
    async run() {
      const modelsMod = await loadUiModelModule("models.js");
      const model = { modelId: "qwen4", efforts: ["none", "low", "medium", "high"] };
      const allLevels = [
        { value: "none", label: "Off" },
        { value: "low", label: "Low" },
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
      ];
      const autoView = modelsMod.effortView(model, null, allLevels);
      assert.equal(autoView.auto, true);
      assert.equal(autoView.shown, null);
      const offView = modelsMod.effortView(model, "none", allLevels);
      assert.equal(offView.auto, false);
      assert.equal(offView.shown, "none");
      const highView = modelsMod.effortView(model, "high", allLevels);
      assert.equal(highView.shown, "high");
      assert.equal(highView.clamped, false);
    },
  },
  {
    id: "T1-F18-03",
    async run() {
      const { describeApproval, describeTool, extractDiff } = await loadUiModelModule("format.js");
      const diffOldNew = extractDiff({
        itemId: "i1",
        kind: "toolCall",
        tool: "edit_file",
        status: "completed",
        revision: 1,
        args: JSON.stringify({ path: "src/math.js", old_text: "a + b", new_text: "a - b" }),
      });
      assert.ok(diffOldNew, "extractDiff must support old_text/new_text");
      const diffEdits = extractDiff({
        itemId: "i2",
        kind: "toolCall",
        tool: "edit_file",
        status: "completed",
        revision: 1,
        args: JSON.stringify({
          path: "src/math.js",
          edits: [{ old_text: "x", new_text: "y" }],
        }),
      });
      assert.ok(diffEdits, "extractDiff must support edits[] with old_text/new_text");
      const descCmd = describeApproval({
        approvalId: "a1",
        sessionId: "s1",
        availableChoices: [],
        currentRequirementId: null,
        subject: { kind: "command", command: "npm test" },
      });
      assert.match(descCmd.title, /command|shell/i);
      const descFileWrite = describeApproval({
        approvalId: "a2",
        sessionId: "s1",
        availableChoices: [],
        currentRequirementId: null,
        subject: { kind: "fileWrite", path: "src/a.ts" },
      });
      assert.match(descFileWrite.title, /write/i);
      const descTool = describeTool({
        itemId: "i3",
        kind: "toolCall",
        tool: "grep_content",
        status: "completed",
        revision: 1,
        args: JSON.stringify({ pattern: "foo", path: "src" }),
      });
      assert.equal(descTool.kind, "search");
    },
  },
  {
    id: "T1-F18-04",
    async run(ctx) {
      const React = require("react");
      const { renderToStaticMarkup } = require("react-dom/server");
      const { ControllerProvider } = await import(pathToFileURL(join(ctx.repoRoot, "packages/ui/dist/src/app/context.js")).href);
      const { ContextPanel } = await import(pathToFileURL(join(ctx.repoRoot, "packages/ui/dist/src/components/composer/ContextPanel.js")).href);
      const { TooltipProvider } = await import(pathToFileURL(join(ctx.repoRoot, "packages/ui/dist/src/components/ui/overlays.js")).href);
      const { emptyFold } = await loadUiModelModule("fold.js");
      const { defaultPrefs, initialState, Store } = await loadUiModelModule("store.js");

      const renderPanel = (supportsCompact) => {
        const prefs = defaultPrefs();
        const state = {
          ...initialState(prefs),
          sessions: {
            "s-1": {
              sessionId: "s-1",
              cwd: "/tmp/p",
              title: "Test",
              titleSource: "user",
              turnCount: 1,
              modelId: "qwen4",
              origin: "ancilla",
              archived: false,
              createdAt: new Date().toISOString(),
              activityAt: new Date().toISOString(),
              settled: false,
              settledAt: null,
              unsettledAt: null,
              sandboxDisabled: null,
              providerId: "api",
              capabilities: { supportsCompact },
              accountId: "api-mesh-local",
              live: null,
            },
          },
          threads: {
            "s-1": {
              load: "ready",
              error: null,
              readOnly: false,
              readOnlyReason: null,
              truncated: false,
              fold: {
                ...emptyFold(),
                meta: {
                  ...emptyFold().meta,
                  modelId: "qwen4",
                  contextUsage: { usedTokens: 1000, windowTokens: 65536, pressure: "normal" },
                },
              },
              attachments: [],
              shellRuns: [],
              researchRuns: [],
              stalled: false,
            },
          },
        };
        const store = new Store(state);
        const controller = { store, compact: async () => {} };
        return renderToStaticMarkup(
          React.createElement(
            TooltipProvider,
            null,
            React.createElement(
              ControllerProvider,
              { controller },
              React.createElement(ContextPanel, { sessionId: "s-1" }),
            ),
          ),
        );
      };

      const htmlWithCompact = renderPanel(true);
      const htmlWithoutCompact = renderPanel(false);
      assert.ok(htmlWithCompact.includes("Compact session"));
      assert.ok(!htmlWithoutCompact.includes("Compact session"), "ContextPanel must gate Compact session on capabilities.supportsCompact");
    },
  },
  {
    id: "T1-F18-05",
    async run(ctx) {
      const settingsSrc = readFileSync(join(ctx.repoRoot, "packages/ui/src/components/settings/ProvidersSettings.tsx"), "utf8");
      assert.match(settingsSrc, /Unsloth Studio/i);
      assert.match(settingsSrc, /qwen4/);
      assert.match(settingsSrc, /cellgemma/);
      const itemsSrc = readFileSync(join(ctx.repoRoot, "packages/ui/src/components/thread/items.tsx"), "utf8");
      assert.ok(!itemsSrc.includes("Ask Muse to run it"), "Generic tool/shell UI should not hardcode 'Ask Muse to run it'");
    },
  },
  {
    id: "T1-F18-06",
    async run() {
      const { applyEvent, emptyFold } = await loadUiModelModule("fold.js");
      const { stuckThread } = await loadUiModelModule("errors.js");
      let fold = emptyFold();
      fold = applyEvent(fold, { method: "turn/started", params: { turnId: "t1" } });
      fold = applyEvent(fold, {
        method: "item/started",
        params: { item: { itemId: "m1", kind: "agentMessage", status: "inProgress", revision: 1, turnId: "t1", text: "" } },
      });
      fold = applyEvent(fold, {
        method: "item/delta",
        params: { itemId: "m1", kind: "agentMessage", delta: "Streamed body text" },
      });
      fold = applyEvent(fold, {
        method: "item/completed",
        params: { item: { itemId: "m1", kind: "agentMessage", status: "completed", revision: 2, turnId: "t1" } },
      });
      assert.equal(fold.items["m1"].text, "Streamed body text");
      const stuck = stuckThread("The request exceeds the available context size of 16384 tokens");
      assert.ok(stuck, "stuckThread must recognize context-overflow errors");
      assert.equal(stuck.remedy, "compact");
    },
  },

  // =========================================================================
  // F19: Grounded Engineering Proposal (ENGINEERING_PROPOSAL.md)
  // =========================================================================
  {
    id: "T1-F19-01",
    async run(ctx) {
      assert.equal(existsSync(ctx.proposalPath), true, `Missing ENGINEERING_PROPOSAL.md at ${ctx.proposalPath}`);
      const content = readFileSync(ctx.proposalPath, "utf8");
      assert.ok(content.trim().length > 500, "ENGINEERING_PROPOSAL.md appears empty or stubbed");
    },
  },
  {
    id: "T1-F19-02",
    async run(ctx) {
      assert.equal(existsSync(ctx.proposalPath), true, `Missing ${ctx.proposalPath}`);
      const content = readFileSync(ctx.proposalPath, "utf8");
      assert.match(content, /packages\/server\/src\//);
      assert.match(content, /packages\/daemon\/src\//);
      assert.match(content, /apps\/desktop\/src-tauri\//);
    },
  },
  {
    id: "T1-F19-03",
    async run(ctx) {
      assert.equal(existsSync(ctx.proposalPath), true, `Missing ${ctx.proposalPath}`);
      const content = readFileSync(ctx.proposalPath, "utf8").toLowerCase();
      for (const dim of ["dependencies", "cost", "risk", "compatibility", "privacy", "security", "maintainability", "acceptance"]) {
        assert.ok(content.includes(dim), `Proposal missing required dimension: ${dim}`);
      }
    },
  },
  {
    id: "T1-F19-04",
    async run(ctx) {
      assert.equal(existsSync(ctx.proposalPath), true, `Missing ${ctx.proposalPath}`);
      const content = readFileSync(ctx.proposalPath, "utf8");
      assert.match(content, /implemented/i);
      assert.match(content, /remaining|long-term|proposal|future/i);
    },
  },
  {
    id: "T1-F19-05",
    async run(ctx) {
      assert.equal(existsSync(ctx.proposalPath), true, `Missing ${ctx.proposalPath}`);
      const content = readFileSync(ctx.proposalPath, "utf8");
      const { messageProblems } = await import(pathToFileURL(join(ctx.repoRoot, "scripts/lib/attribution.mjs")).href);
      const nonStrictProblems = messageProblems(content, { strict: false });
      assert.deepEqual(nonStrictProblems, [], `Proposal violated attribution check: ${nonStrictProblems.join("; ")}`);
      // Mask technical Unsloth/Ancilla code identifiers & proposed module brace-expansions before strict check
      const masked = content
        .replace(/\b(?:openai_api_auto_switch_model|openai_api_auto_unload_idle_seconds|openai_api_auto_unload_keep_kv|_build_openai_passthrough_body)\b/g, "TECHNICAL_API_SYMBOL")
        .replace(/voice\/providers\/\{openai,responses,anthropic,gemini\}\.ts/g, "voice/providers/{...}.ts");
      const problems = messageProblems(masked, { strict: true });
      assert.deepEqual(problems, [], `Proposal violated strict attribution check: ${problems.join("; ")}`);
    },
  },

  // =========================================================================
  // F20: E2E Suite, Attribution, Build & 7-Model Benchmark
  // =========================================================================
  {
    id: "T1-F20-01",
    async run(ctx) {
      const out = execFileSync("node", ["scripts/check-attribution.mjs"], {
        cwd: ctx.repoRoot,
        encoding: "utf8",
      });
      assert.match(out, /No AI attribution/i);
    },
  },
  {
    id: "T1-F20-02",
    async run(ctx) {
      const required = [
        "packages/daemon/dist/src/index.js",
        "packages/server/dist/src/cli.js",
        "packages/ui/dist/src/index.js",
        "apps/web/dist/index.html",
      ];
      for (const rel of required) {
        assert.equal(existsSync(join(ctx.repoRoot, rel)), true, `Missing compiled artifact: ${rel}`);
      }
    },
  },
  {
    id: "T1-F20-03",
    async run(ctx) {
      if (ctx.mode === "mock") {
        ctx.gate("Requires live :8787/:8888 model execution");
      }
      const client = await ctx.getLiveClient();
      const { orderModelsByResidentGroup } = await import("../benchmark.mjs");
      const ordered = orderModelsByResidentGroup(LOCAL_MODEL_CATALOG, []);
      for (const spec of ordered) {
        await ctx.withLiveSession(
          { providerId: "api", accountId: LIVE_MESH_ACCOUNT_ID, modelId: spec.id },
          async ({ sessionId }) => {
            const turn = await client.runTurnAndWait(sessionId, { text: "Reply with OK.", timeoutMs: 90_000 });
            assert.equal(turn.status, "completed", `${spec.id} failed: ${JSON.stringify(turn.error)}`);
          },
        );
      }
    },
  },
  {
    id: "T1-F20-04",
    async run(ctx) {
      if (ctx.mode === "mock") {
        ctx.gate("Requires live :8787/:8888 model execution");
      }
      const { loadLiveAuthToken } = await import("../lib/config.mjs");
      const token = loadLiveAuthToken();
      await ctx.withLiveSession(
        { providerId: "api", accountId: LIVE_MESH_ACCOUNT_ID, modelId: "qwen4", createWorkspace: true },
        async ({ client, sessionId }) => {
          await client.setEffort(sessionId, "none");
          await ctx.withCdp(async (cdp) => {
            await cdp.gotoAuthed(ctx.targetUrl, token, 1200);
            await cdp.eval(`window.location.hash = "#/t/${encodeURIComponent(sessionId)}"`);
            await cdp.waitForSelector("textarea", 10_000);

            await cdp.clickSelector("textarea");
            await cdp.typeText("Concatenate ALPHA and _TURN_ONE with no spaces and reply with only that string. " + "calibration_log_line ".repeat(140));
            await cdp.pressKey("Enter");
            await cdp.waitForText("ALPHA_TURN_ONE", 90_000);
            await cdp.sleep(400);

            await cdp.clickSelector("textarea");
            await cdp.typeText("Also note " + "second_log_entry ".repeat(80) + " and concatenate F20_UI and _OK with no spaces and reply with only that string.");
            await cdp.pressKey("Enter");
            await cdp.waitForText("F20_UI_OK", 90_000);
            await cdp.sleep(400);

            await cdp.clickSelector('button[aria-label*="Context" i]');
            await cdp.waitForText("Compact session", 5_000);
            const compactRespP = cdp.waitForResponse(
              (r) => r.method === "POST" && r.url.includes(`/api/sessions/${encodeURIComponent(sessionId)}/compact`),
              60_000,
            );
            const clicked = await cdp.eval(`(() => {
              const btn = [...document.querySelectorAll('button')].find(b => b.textContent && b.textContent.includes('Compact session'));
              if (!btn || btn.disabled) return false;
              btn.click();
              return true;
            })()`);
            assert.equal(clicked, true, "Compact session button must be enabled");
            const compactResp = await compactRespP;
            assert.equal(compactResp.status, 200, `Expected HTTP 200 on POST .../compact, got ${compactResp.status}`);
            await cdp.waitForText("Context compacted", 20_000);
            cdp.assertNoErrors(`Live UI render+compact (${sessionId})`);
          });
        },
      );
    },
  },
  {
    id: "T1-F20-05",
    async run() {
      const mkEntry = (id, ttft, shrink) => ({
        modelId: id,
        ggufGroup: "qwen4-64k",
        family: "qwen4",
        probes: {
          p1_metadata: { advertisedContextTokens: 65536, modelLoadMs: 120 },
          p2_effortNull: { ttftMs: ttft, totalMs: ttft + 400 },
          p2_effortNone: { ttftMs: ttft - 10, totalMs: ttft + 200, tokensPerSec: 45 },
          p3_tools: { status: "PASS" },
          p4_compaction: { compactionOutcome: "compacted", shrinkageRatio: shrink },
          p5_ui: { status: "PASS" },
        },
      });
      const before = {
        generatedAt: "2026-12-08T12:00:00Z",
        targetUrl: "http://127.0.0.1:8787",
        initialLoadedModel: "qwen4",
        sessionCleanupOk: true,
        models: LOCAL_MODEL_CATALOG.map((m) => mkEntry(m.id, 300, 0.2)),
      };
      const after = {
        ...before,
        models: LOCAL_MODEL_CATALOG.map((m) => mkEntry(m.id, 180, 0.55)),
      };
      const md = formatBenchmarkMarkdown(after, before);
      assert.match(md, /## BEFORE vs AFTER Comparison/);
      for (const m of LOCAL_MODEL_CATALOG) {
        assert.ok(md.includes(m.id), `Missing ${m.id} in Markdown report`);
      }
    },
  },
  {
    id: "T1-F20-06",
    async run(ctx) {
      const manifest = JSON.parse(readFileSync(join(ctx.suiteRoot, "matrix.manifest.json"), "utf8"));
      const check = validateManifestCompleteness(manifest);
      assert.equal(check.ok, true, check.errors.join("; "));
      assert.equal(check.counts.tier1, 105);
      assert.equal(check.counts.tier2, 105);
      assert.equal(check.counts.tier3, 24);
      assert.equal(check.counts.tier4, 9);
    },
  },
  {
    id: "T1-F20-07",
    async run(ctx) {
      execFileSync(process.execPath, ["--test", "scripts/test/source-hygiene.test.mjs"], {
        cwd: ctx.repoRoot,
        encoding: "utf8",
      });
    },
  },
];
