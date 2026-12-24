import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, type Server as HttpServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  AncillaStore,
  CanonicalSessionRuntime,
  capabilitiesForProvider,
  type ProviderId,
} from "@ancilla/daemon";
import { DB_FILE, type LoginChild } from "../src/server.js";
import { FakeConnection, followEvents, get, send, start, waitFor } from "./harness.js";

function startMockOpenAiServer(
  responder: (body: Record<string, unknown>, callIndex: number) => Record<string, unknown>[],
): Promise<{ url: string; close: () => Promise<void>; requests: Record<string, unknown>[] }> {
  const requests: Record<string, unknown>[] = [];
  let callIndex = 0;
  const srv: HttpServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      requests.push(parsed);
      const idx = callIndex++;
      const sseFrames = responder(parsed, idx);
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "close",
      });
      for (const frame of sseFrames) {
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        requests,
        close: () => new Promise<void>((r) => srv.close(() => r())),
      });
    });
  });
}

describe("conversation scope and provider routing", () => {
  it("sends prior user and assistant messages exactly once after reopening an API chat", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-api-chat-history-"));
    const host = await startMockOpenAiServer(() => [
      { choices: [{ delta: { content: "Previous answer." }, finish_reason: "stop" }] },
    ]);
    let runtime = await start(new FakeConnection(), { dataDir });
    try {
      const account = await send(runtime.base, "/api/providers/accounts", {
        name: "Local", providerId: "api", apiKind: "openai", apiBaseUrl: host.url, defaultModelId: "local-test",
      });
      assert.equal(account.status, 200);
      const created = await send(runtime.base, "/api/sessions", {
        scope: "general", providerId: "api", accountId: account.json.account.id,
      });
      assert.equal(created.status, 200);
      const sessionId = created.json.session.sessionId as string;
      const submit = async (text: string) => {
        const before = host.requests.length;
        const response = await send(runtime.base, "/api/turns", { sessionId, text });
        assert.equal(response.status, 200);
        await waitFor(() => runtime.server["store"].listSessionEvents(sessionId).some(event =>
          event.method === "turn/completed" && event.params.turnId === response.json.turnId
        ), "turn written to the journal");
        const request = host.requests.slice(before).find(row => Array.isArray(row.tools) && Array.isArray(row.messages));
        assert.ok(request);
        return (request.messages as { role: string; content: string }[]).filter(message => message.role !== "system");
      };

      const question = { role: "user", content: "Repeat this question." };
      const answer = { role: "assistant", content: "Previous answer." };
      assert.deepEqual(await submit(question.content), [question]);

      await runtime.server.close();
      runtime = await start(new FakeConnection(), { dataDir });
      const reopened = await send(runtime.base, `/api/sessions/${sessionId}/resume`, {});
      assert.equal(reopened.status, 200);
      assert.deepEqual(await submit(question.content), [question, answer, question]);

      await runtime.server.close();
      runtime = await start(new FakeConnection(), { dataDir });
      const next = { role: "user", content: "Continue the conversation." };
      assert.deepEqual(await submit(next.content), [question, answer, question, answer, next]);
    } finally {
      await runtime.server.close();
      await host.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("keeps the chosen endpoint, workspace, history and retrieved memories together across a restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "ancilla-thread-routing-"));
    const atlas = join(root, "Atlas");
    const dataDir = join(root, "data");
    await mkdir(atlas);
    await mkdir(dataDir);
    await writeFile(join(atlas, "project-only.txt"), "Atlas");
    const reply = () => [{ choices: [{ delta: { content: "Received." }, finish_reason: "stop" }] }];
    const generalHost = await startMockOpenAiServer(reply);
    const atlasHost = await startMockOpenAiServer(reply);
    let runtime = await start(new FakeConnection(), { dataDir });
    try {
      const { base } = runtime;
      const createAccount = async (name: string, url: string) => {
        const r = await send(base, "/api/providers/accounts", { name, providerId: "api", apiKind: "openai", apiBaseUrl: url, defaultModelId: name });
        assert.ok(r.status < 300, JSON.stringify(r.json));
        return r.json.account.id as string;
      };
      const general = { providerId: "api", accountId: await createAccount("general-model", generalHost.url) };
      const project = { providerId: "api", accountId: await createAccount("project-model", atlasHost.url) };
      const setting = "/api/settings/thread-provider";
      assert.deepEqual((await send(base, setting, general, "PATCH")).json, general);
      assert.equal((await send(base, setting, { ...general, providerId: "claude" }, "PATCH")).status, 400);
      assert.deepEqual(await get(base, setting), general);
      const create = async (body: object) => {
        const r = await send(base, "/api/sessions", body);
        assert.equal(r.status, 200, JSON.stringify(r.json));
        return r.json.session;
      };
      const draft = await create({ scope: "general" }); // works before adding any project
      assert.deepEqual((await get(base, "/api/projects")).projects, []);
      assert.equal((await send(base, "/api/sessions", { scope: "general", providerId: "api", accountId: null })).status, 400);
      const second = await create({ scope: "general" });
      assert.equal(draft.cwd, "");
      assert.equal(draft.scope, "general");
      assert.equal(draft.accountId, general.accountId);
      const workdir = runtime.server["store"].findSession(draft.sessionId)!.cwd;
      assert.notEqual(workdir, runtime.server["store"].findSession(second.sessionId)!.cwd);
      if (process.platform !== "win32") assert.equal((await stat(workdir)).mode & 0o077, 0);
      await assert.rejects(stat(join(workdir, "project-only.txt")), { code: "ENOENT" });
      assert.equal((await send(base, "/api/sessions", { scope: "general", cwd: atlas })).status, 400);
      assert.equal((await create({ cwd: atlas })).accountId, general.accountId);
      assert.equal((await send(base, "/api/projects/default-account", { cwd: atlas, ...project }, "PATCH")).status, 200);
      assert.equal((await send(base, "/api/sessions", { cwd: atlas, ...general, useThreadDefault: true })).status, 409);
      const scoped = await create({ cwd: atlas, ...project, useThreadDefault: true });
      assert.equal(scoped.scope, "project");
      assert.equal(scoped.cwd, atlas);
      assert.equal(scoped.accountId, project.accountId);
      const reopened = await runtime.server["voiceMuseHost"]().openSession!(scoped.sessionId, { providerId: "api", account: project.accountId, project: null });
      assert.deepEqual(reopened, { ok: false, modelId: null }, "a legacy voice link cannot reopen a project host in General");
      assert.equal((await send(base, "/api/assistant/profile", { enabled: true }, "PATCH")).status, 200);
      const turn = async (sid: string, text: string, host: typeof generalHost, model: string) => {
        const before = host.requests.length;
        const response = await send(runtime.base, "/api/turns", { sessionId: sid, text });
        assert.equal(response.status, 200, JSON.stringify(response.json));
        const matches = () => host.requests.slice(before).find(r => r.model === model && Array.isArray(r.tools) && JSON.stringify(r.messages).includes(text));
        await waitFor(() => Boolean(matches()), "turn arriving at the selected endpoint");
        await waitFor(async () => (await get(runtime.base, "/api/sessions")).sessions.find((s: {sessionId: string}) => s.sessionId === sid)?.live?.lastTerminal === "completed", "turn completing");
        return JSON.stringify(matches()!.messages);
      };
      const projectNote = "Remember that in this project the release color is cobaltslate.";
      await turn(scoped.sessionId, projectNote, atlasHost, "project-model");
      const generalNote = "Remember that for this conversation the release color is amberdawn.";
      await turn(draft.sessionId, generalNote, generalHost, "general-model");
      const projectMemories = await get(base, "/api/assistant/memories?q=cobaltslate");
      assert.deepEqual(projectMemories.items[0]?.scope, { kind: "project", key: atlas });
      const generalMemories = await get(base, "/api/assistant/memories?q=amberdawn");
      assert.deepEqual(generalMemories.items[0]?.scope, { kind: "thread", key: draft.sessionId });
      const question = "What is the release color?";
      const neutralPrompt = await turn(second.sessionId, question, generalHost, "general-model");
      assert.doesNotMatch(neutralPrompt, /cobaltslate|amberdawn/);
      const atlasPrompt = await turn(scoped.sessionId, question, atlasHost, "project-model");
      assert.match(atlasPrompt, /cobaltslate/);
      assert.doesNotMatch(atlasPrompt, /amberdawn/);
      const scopeIds = async (query: string) => (await get(base, "/api/sessions?" + query)).sessions.map((s: {sessionId: string}) => s.sessionId);
      assert.deepEqual(new Set(await scopeIds("scope=general")), new Set([draft.sessionId, second.sessionId]));
      assert.ok(!(await scopeIds("cwd=" + encodeURIComponent(atlas))).includes(draft.sessionId));
      assert.equal((await send(base, "/api/projects/default-account", { cwd: atlas, inherit: true }, "PATCH")).status, 200);
      assert.equal((await create({ cwd: atlas })).accountId, general.accountId);
      await runtime.server.close();
      runtime = await start(new FakeConnection(), { dataDir });
      assert.deepEqual(await get(runtime.base, setting), general);
      assert.equal(runtime.server["store"].findSession(draft.sessionId)!.cwd, workdir);
      assert.deepEqual((await send(runtime.base, setting, project, "PATCH")).json, project);
      await turn(draft.sessionId, "Continue the general conversation.", generalHost, "general-model");
    } finally {
      await runtime.server.close();
      await Promise.all([atlasHost.close(), generalHost.close()]);
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("multi-provider catalog, account CRUD, and AGPL source offer", () => {
  it("lists all built-in providers, manages BYOK & custom ACP accounts, and persists project defaultProviderId", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-mp-crud-"));
    const workDir = await mkdtemp(join(tmpdir(), "ancilla-mp-work-"));
    const connection = new FakeConnection();
    let srvRef: Awaited<ReturnType<typeof start>>["server"] | null = null;
    try {
      const { base, server } = await start(connection, { dataDir });
      srvRef = server;

      const initialCatalog = await get(base, "/api/providers");
      assert.equal(initialCatalog.license, "AGPL-3.0-only");
      assert.equal(initialCatalog.sourceOfferUrl, "https://github.com/aleff-ferreira/ancilla");
      assert.equal(initialCatalog.remoteDeployment, false);
      const ids = (initialCatalog.providers as { id: string }[]).map((p) => p.id);
      for (const expected of ["muse", "codex", "claude", "gemini", "copilot", "kimi", "qwen", "opencode", "acp-custom", "api"]) {
        assert.ok(ids.includes(expected), `missing provider ${expected} in /api/providers`);
      }

      const secretKey = "sk-test-never-returned-in-http-json";
      const createdApi = await send(base, "/api/providers/accounts", {
        providerId: "api",
        name: "OpenRouter Pro",
        apiKind: "openai",
        apiBaseUrl: "https://openrouter.ai/api/v1",
        apiKey: secretKey,
        defaultModelId: "openai/gpt-5.4",
        customModels: ["openai/gpt-5.4", "anthropic/claude-sonnet-4-6"],
      });
      assert.equal(createdApi.status, 200);
      assert.equal(createdApi.json.account.providerId, "api");
      assert.equal(createdApi.json.account.hasApiKey, true);
      assert.equal(JSON.stringify(createdApi.json).includes(secretKey), false);

      const createdAcp = await send(base, "/api/providers/accounts", {
        providerId: "acp:goose",
        name: "Goose ACP",
        binaryPath: "/usr/local/bin/goose",
        customArgs: ["acp"],
      });
      assert.equal(createdAcp.status, 200);
      assert.equal(createdAcp.json.account.providerId, "acp:goose");

      const updatedCatalog = await get(base, "/api/providers");
      assert.ok((updatedCatalog.providers as { id: string }[]).some((p) => p.id === "acp:goose"));

      await send(base, "/api/projects", { cwd: workDir });
      const patchedProject = await send(
        base,
        "/api/projects/default-account",
        {
          cwd: workDir,
          providerId: "api",
          accountId: createdApi.json.account.id,
        },
        "PATCH",
      );
      assert.equal(patchedProject.status, 200);
      assert.equal(patchedProject.json.defaultProviderId, "api");
      assert.equal(patchedProject.json.defaultAccountId, createdApi.json.account.id);

      const deleted = await send(base, `/api/providers/accounts/${encodeURIComponent(createdApi.json.account.id)}`, undefined, "DELETE");
      assert.equal(deleted.status, 200);

      const projectsAfterDelete = await get(base, "/api/projects");
      const proj = (projectsAfterDelete.projects as { cwd: string; defaultProviderId: string; defaultAccountId: string | null }[])
        .find((p) => p.cwd === workDir);
      assert.ok(proj);
      assert.equal(proj.defaultProviderId, "muse");
      assert.equal(proj.defaultAccountId, null);
    } finally {
      await srvRef?.close().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe("end-to-end built-in API agent host (ApiAgentHost)", () => {
  it("streams turns, gates write_file behind interactive approval, journals events, forks, compacts, and rejects unsupported capabilities", async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-mp-api-data-"));
    const workDir = await mkdtemp(join(tmpdir(), "ancilla-mp-api-work-"));
    const mockLlm = await startMockOpenAiServer((body) => {
      const hasTools = Array.isArray(body["tools"]) && (body["tools"] as unknown[]).length > 0;
      if (!hasTools) {
        return [
          { choices: [{ delta: { content: "Write hello file" }, finish_reason: null }] },
          { choices: [{ delta: {}, finish_reason: "stop" }] },
        ];
      }
      const messages = Array.isArray(body["messages"]) ? (body["messages"] as { role?: string }[]) : [];
      const hasToolResult = messages.some((m) => m.role === "tool");
      if (!hasToolResult) {
        return [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_write_1",
                      type: "function",
                      function: {
                        name: "write_file",
                        arguments: JSON.stringify({ path: "hello.txt", content: "Created via API host\n" }),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          {
            choices: [{ delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 45, completion_tokens: 18 },
          },
        ];
      }
      return [
        {
          choices: [{ delta: { content: "Wrote hello.txt cleanly." }, finish_reason: null }],
        },
        {
          choices: [{ delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 72, completion_tokens: 9 },
        },
      ];
    });

    const connection = new FakeConnection();
    let srvRef: Awaited<ReturnType<typeof start>>["server"] | null = null;
    let events: Awaited<ReturnType<typeof followEvents>> | null = null;
    try {
      const { base, server } = await start(connection, { dataDir });
      srvRef = server;
      events = await followEvents(base, {}, t.signal);

      const acctRes = await send(base, "/api/providers/accounts", {
        providerId: "api",
        name: "Local Mock OpenAI",
        apiKind: "openai",
        apiBaseUrl: mockLlm.url,
        defaultModelId: "gpt-5.4",
        customModels: ["gpt-5.4", "gpt-5-mini"],
      });
      assert.equal(acctRes.status, 200);
      const accountId = acctRes.json.account.id as string;

      const modelsRes = await get(base, `/api/models?providerId=api&accountId=${encodeURIComponent(accountId)}`);
      const listedModels = Array.isArray(modelsRes.models)
        ? modelsRes.models
        : (modelsRes.models?.models ?? []);
      assert.ok((listedModels as { modelId: string }[]).some((m) => m.modelId === "gpt-5.4"));

      const started = await send(base, "/api/sessions", {
        cwd: workDir,
        providerId: "api",
        accountId,
        modelId: "gpt-5.4",
      });
      assert.equal(started.status, 200);
      const sessionId = started.json.session.sessionId as string;
      assert.equal(started.json.session.providerId, "api");
      assert.equal(started.json.session.capabilities.supportsGoals, false);

      const turnRes = await send(base, "/api/turns", {
        sessionId,
        text: "Please write hello.txt",
      });
      assert.equal(turnRes.status, 200);

      const sessionEvent = (...methods: string[]) => (event: { type: string; sessionId?: string; method?: string }) =>
        event.type === "msp" && event.sessionId === sessionId && methods.includes(event.method ?? "");

      // The host asks for approval, or the turn ends without asking; then the resume transcript holds the request.
      const asked = await events.next(sessionEvent("approval/requested", "turn/completed"), "approval/requested from ApiAgentHost");
      assert.equal(asked.method, "approval/requested", `Turn completed early without approval: ${JSON.stringify(asked.params)}`);
      const waiting = await send(base, `/api/sessions/${encodeURIComponent(sessionId)}/resume`, {});
      const approval = waiting.json.pending?.approvals?.[0] as { approvalId: string; currentRequirementId: unknown; availableChoices: { choiceId: string; decision: string }[] };
      assert.ok(approval, "the resume transcript lists the pending approval");

      const approveChoice = approval.availableChoices.find((c) => c.decision === "approved") ?? approval.availableChoices[0]!;
      const approved = await send(base, "/api/approvals/decide", {
        sessionId,
        approvalId: approval.approvalId,
        requirementId: approval.currentRequirementId,
        choiceId: approveChoice.choiceId,
      });
      assert.equal(approved.status, 200);

      await events.next(sessionEvent("turn/completed"), "turn/completed after approval");
      const finished = await send(base, `/api/sessions/${encodeURIComponent(sessionId)}/resume`, {});
      assert.ok(
        (finished.json.events as { method: string }[]).some((e) => e.method === "turn/completed"),
        "the resume transcript records the completed turn",
      );

      const written = await readFile(join(workDir, "hello.txt"), "utf8");
      assert.equal(written, "Created via API host\n");

      // Goal mode is unsupported on `api` -> returns 400 unsupportedCapability
      const goalRes = await send(base, `/api/sessions/${encodeURIComponent(sessionId)}/goal`, {
        action: "set",
        objective: "Run forever",
      });
      assert.equal(goalRes.status, 400);
      assert.equal(goalRes.json.kind, "unsupportedCapability");

      // Forking and compacting work via CanonicalSessionRuntime + SessionJournal
      const forked = await send(base, `/api/sessions/${encodeURIComponent(sessionId)}/fork`, {});
      assert.equal(forked.status, 200);
      assert.equal(forked.json.session.providerId, "api");

      const compacted = await send(base, `/api/sessions/${encodeURIComponent(sessionId)}/compact`, {});
      assert.equal(compacted.status, 200);

      // Usage ledger recorded tokens attributed to providerId = "api"
      const usage = await get(base, "/api/usage?days=7");
      assert.ok((usage.threads as { sessionId: string; providerId: string }[]).some(
        (t) => t.sessionId === sessionId && t.providerId === "api",
      ));
    } finally {
      await events?.close();
      await srvRef?.close().catch(() => undefined);
      await mockLlm.close();
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe("multi-provider host pool isolation and Codex subscription quota forwarding", () => {
  it("runs Muse, Codex, and Gemini sessions side by side in the same folder and surfaces Codex providerQuotas", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-mp-pool-"));
    const workDir = await mkdtemp(join(tmpdir(), "ancilla-mp-pool-work-"));
    const museConn = new FakeConnection();
    museConn.replies.set("session/start", () => ({ session: { sessionId: "muse-sess-1" } }));

    const spawnedProviders: { providerId: ProviderId; accountId: string | null }[] = [];
    const runtimes = new Map<string, CanonicalSessionRuntime>();
    let srvRef: Awaited<ReturnType<typeof start>>["server"] | null = null;

    try {
      const { base, server } = await start(museConn, {
        dataDir,
        providerHostFactory: ({ providerId, accountId }) => {
          spawnedProviders.push({ providerId, accountId });
          const caps = capabilitiesForProvider(providerId);
          const runtime = new CanonicalSessionRuntime({
            providerId,
            capabilities: caps,
            journal: server["store"].sessionJournal(),
            onListModels: async () => ({
              models: [{ modelId: `${providerId}-flagship`, displayLabel: `${providerId} Flagship`, isDefault: true }],
              source: "providerCatalog",
            }),
            onRunTurn: async (ctx, rt) => {
              const itemId = rt.startAgentMessage(ctx.session, ctx.turnId);
              rt.deltaAgentMessage(ctx.session, ctx.turnId, itemId, `Reply from ${providerId}`);
              rt.completeAgentMessage(ctx.session, ctx.turnId, itemId, `Reply from ${providerId}`);
            },
          });
          runtimes.set(`${providerId}::${accountId ?? "default"}`, runtime);
          return {
            capabilities: caps,
            connection: runtime,
            start: async () => ({ serverInfo: { name: providerId, version: "1.0.0" } }),
            close: async () => ({ code: 0, signal: null }),
          };
        },
      });
      srvRef = server;

      const museStart = await send(base, "/api/sessions", { cwd: workDir, providerId: "muse" });
      const codexStart = await send(base, "/api/sessions", { cwd: workDir, providerId: "codex" });
      const geminiStart = await send(base, "/api/sessions", { cwd: workDir, providerId: "gemini" });

      assert.equal(museStart.status, 200);
      assert.equal(codexStart.status, 200);
      assert.equal(geminiStart.status, 200);
      assert.equal(museStart.json.session.providerId, "muse");
      assert.equal(codexStart.json.session.providerId, "codex");
      assert.equal(geminiStart.json.session.providerId, "gemini");
      assert.deepEqual(spawnedProviders, [
        { providerId: "codex", accountId: null },
        { providerId: "gemini", accountId: null },
      ]);

      // Emit Codex subscription rate-limit windows over canonical usage/changed
      const codexRuntime = runtimes.get("codex::default")!;
      const nowMs = Date.now();
      codexRuntime.updateSubscriptionUsage({
        tier: "chatgpt_pro",
        observedAtMs: nowMs,
        window: { usedPercent: 18, resetsAtMs: nowMs + 7_200_000, windowDurationMins: 300 },
        weekly: { usedPercent: 42, resetsAtMs: nowMs + 259_200_000, windowDurationMins: 10080 },
      });

      const planUsage = await get(base, "/api/plan-usage");
      assert.ok(Array.isArray(planUsage.providerQuotas));
      const codexQuota = (planUsage.providerQuotas as { providerId: string; usage: { tier: string; window: { usedPercent: number }; weekly: { usedPercent: number } } | null }[])
        .find((q) => q.providerId === "codex");
      assert.ok(codexQuota?.usage);
      assert.equal(codexQuota.usage.tier, "chatgpt_pro");
      assert.equal(codexQuota.usage.window.usedPercent, 18);
      assert.equal(codexQuota.usage.weekly.usedPercent, 42);
    } finally {
      await srvRef?.close().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe("live model catalog discovery and immediate post-login refresh", () => {
  it("fetches live chat models from remote GET /v1/models on ApiAgentHost and filters utility models", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-api-models-"));
    const srv: HttpServer = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "openai/gpt-5.4", name: "GPT-5.4", context_length: 400_000 },
              { id: "anthropic/claude-opus-4-6", name: "Claude Opus 4.6", context_length: 1_000_000 },
              { id: "text-embedding-3-small", name: "Embedding" },
              { id: "whisper-1", name: "Whisper" },
            ],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    const baseUrl = await new Promise<string>((resolve) => {
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        resolve(`http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`);
      });
    });

    let srvRef: Awaited<ReturnType<typeof start>>["server"] | null = null;
    try {
      const { base, server } = await start(new FakeConnection(), { dataDir });
      srvRef = server;
      const created = await send(base, "/api/providers/accounts", {
        providerId: "api",
        name: "Live OpenRouter",
        apiKind: "openai",
        apiBaseUrl: baseUrl,
        apiKey: "sk-live-test",
        defaultModelId: "anthropic/claude-opus-4-6",
      });
      assert.equal(created.status, 200);
      const accountId = created.json.account.id as string;

      const res = await get(base, `/api/models?providerId=api&accountId=${encodeURIComponent(accountId)}`);
      assert.equal(res.models.source, "providerCatalog");
      const rows = res.models.models as { modelId: string; isDefault: boolean; contextLimit: number | null }[];
      assert.deepEqual(
        rows.map((m) => [m.modelId, m.isDefault, m.contextLimit]),
        [
          ["anthropic/claude-opus-4-6", true, 1_000_000],
          ["openai/gpt-5.4", false, 400_000],
        ],
      );
    } finally {
      await srvRef?.close().catch(() => undefined);
      await new Promise<void>((r) => srv.close(() => r()));
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("refreshes subscription models immediately after login completes, even while pre-login hosts have running work", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-post-login-"));
    const workDir = await mkdtemp(join(tmpdir(), "ancilla-post-login-work-"));
    let loggedIn = false;
    let spawnedHosts = 0;

    class StubLoginChild extends EventEmitter {
      stdout = new EventEmitter();
      stderr = new EventEmitter();
      kill(): boolean {
        return true;
      }
      finish(code: number): void {
        this.emit("close", code);
      }
    }

    let pendingLogin: StubLoginChild | null = null;
    let srvRef: Awaited<ReturnType<typeof start>>["server"] | null = null;
    try {
      const { base, server } = await start(new FakeConnection(), {
        dataDir,
        hostFactory: () => {
          spawnedHosts += 1;
          const snapshotSignedIn = loggedIn;
          const conn = new FakeConnection();
          conn.replies.set("session/start", () => ({ session: { sessionId: "muse-busy-1" } }));
          conn.replies.set("turn/start", () => {
            conn.notify("turn/started", { sessionId: "muse-busy-1", turnId: "turn-busy-1" });
            return { turnId: "turn-busy-1", disposition: "started" };
          });
          conn.replies.set("model/list", () =>
            snapshotSignedIn
              ? {
                  source: "providerCatalog",
                  providerId: "meta",
                  models: [
                    { modelId: "muse-wonder-1.0", displayLabel: "Muse Wonder", isDefault: false, contextLimit: 1_048_576 },
                    { modelId: "muse-spark-1.3", displayLabel: "Muse Spark 1.3", isDefault: true, contextLimit: 1_000_000 },
                  ],
                }
              : {
                  source: "bundledCatalog",
                  providerId: "meta",
                  models: [],
                },
          );
          return {
            start: async () => ({ initializeResult: { serverInfo: { name: "muse", version: "1.4.15" } } }),
            connection: conn as never,
            close: async () => ({ code: 0, signal: null }),
            onExit: () => {},
          };
        },
        loginSpawn: () => {
          const child = new StubLoginChild();
          pendingLogin = child;
          setImmediate(() => {
            child.stdout.emit("data", "Open https://auth.meta.com/oauth/device/?code=SIGN-IN99\n");
          });
          return child as unknown as LoginChild;
        },
      });
      srvRef = server;

      // 1. Pre-login: Muse 1.4.15 returns empty bundledCatalog on the listing host AND a busy turn starts
      const preLoginModels = await get(base, "/api/models");
      assert.equal(preLoginModels.models.source, "bundledCatalog");
      assert.deepEqual(preLoginModels.models.models, []);
      assert.equal(preLoginModels.hostVersion, "1.4.15");

      // Keep the listing host busy by attaching an active turn directly or via a session on the default login
      const sess = await send(base, "/api/sessions", { cwd: workDir });
      assert.equal(sess.status, 200);
      await send(base, "/api/turns", { sessionId: sess.json.session.sessionId, text: "keep running" });

      // 2. Complete device-code login while work is still running
      const loginStart = await send(base, "/api/login", undefined);
      assert.equal(loginStart.status, 200);
      assert.equal(loginStart.json.code, "SIGN-IN99");
      loggedIn = true;
      pendingLogin!.finish(0);

      await waitFor(async () => {
        const progress = await get(base, `/api/login?loginId=${encodeURIComponent(loginStart.json.loginId)}`);
        return progress.status === "done";
      }, "login completion");

      // 3. Immediately query /api/models: must return the live providerCatalog from a fresh post-login host!
      const postLoginModels = await get(base, "/api/models");
      assert.equal(postLoginModels.models.source, "providerCatalog");
      assert.deepEqual(
        (postLoginModels.models.models as { modelId: string }[]).map((m) => m.modelId),
        ["muse-wonder-1.0", "muse-spark-1.3"],
      );
      assert.ok(spawnedHosts >= 3, "spawned a fresh post-login host to read live subscription models");
    } finally {
      await srvRef?.close().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe("multi-provider quota normalization, restart persistence, refresh probe, and local model tagging", () => {
  it("normalizes quotaSupport to windows/ledger-only, restores saved Codex quota across restarts, supports refresh=1 probe, and tags local API usage", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-quota-persist-"));
    const nowMs = Date.now();
    const resetMs = nowMs + 86_400_000 * 6;
    let probePct = 44;

    // Seed SQLite with a saved Codex single-window quota, a local API account, a cloud API account, and usage rows
    {
      const seedStore = new AncillaStore(join(dataDir, DB_FILE));
      try {
        seedStore.setSubscriptionUsage(
          "provider-quota:codex:default",
          {
            tier: "prolite",
            observedAtMs: nowMs - 120_000,
            window: { usedPercent: 43, resetsAtMs: resetMs, windowDurationMins: 10080 },
            weekly: { usedPercent: 43, resetsAtMs: resetMs, windowDurationMins: 10080 },
          },
          nowMs,
        );
        seedStore.upsertProviderAccount({
          id: "api-mesh-local",
          providerId: "api",
          name: "calderon-workstation",
          apiKind: "openai",
          apiBaseUrl: "http://127.0.0.1:8080/v1",
          defaultModelId: "qwen4",
        });
        seedStore.upsertProviderAccount({
          id: "api-cloud-openai",
          providerId: "api",
          name: "OpenAI Cloud",
          apiKind: "openai",
          apiBaseUrl: "https://api.openai.com/v1",
          defaultModelId: "gpt-4o",
        });

        const proj = seedStore.upsertProject("/work/demo");
        seedStore.recordSession({
          id: "sess-local",
          projectId: proj.id,
          title: "Local Qwen",
          providerId: "api",
          accountId: "api-mesh-local",
          modelId: "qwen4",
        });
        seedStore.recordSession({
          id: "sess-cloud",
          projectId: proj.id,
          title: "Cloud OpenAI",
          providerId: "api",
          accountId: "api-cloud-openai",
          modelId: "gpt-4o",
        });
        seedStore.recordSession({
          id: "sess-codex",
          projectId: proj.id,
          title: "Codex work",
          providerId: "codex",
          modelId: "gpt-6.2-sol",
        });

        const at = new Date(nowMs - 60_000).toISOString();
        seedStore.recordUsage({
          key: "u-local-1",
          sessionId: "sess-local",
          turnId: "t1",
          modelId: "qwen4",
          providerId: "api",
          promptTokens: 2000,
          outputTokens: 400,
          inputTokens: 2000,
          cachedTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          durationMs: 1200,
          at,
          atSource: "live",
        });
        // Orphan session row for a deleted local GGUF thread
        seedStore.recordUsage({
          key: "u-orphan-gguf",
          sessionId: "deleted-session-id",
          turnId: "t1",
          modelId: "unsloth/Qwen4-35B-A3B-GGUF",
          providerId: "api",
          promptTokens: 5000,
          outputTokens: 600,
          inputTokens: 5000,
          cachedTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          durationMs: 2000,
          at,
          atSource: "live",
        });
        seedStore.recordUsage({
          key: "u-cloud-1",
          sessionId: "sess-cloud",
          turnId: "t1",
          modelId: "gpt-4o",
          providerId: "api",
          promptTokens: 1000,
          outputTokens: 200,
          inputTokens: 1000,
          cachedTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          durationMs: 500,
          at,
          atSource: "live",
        });
        seedStore.recordUsage({
          key: "u-codex-1",
          sessionId: "sess-codex",
          turnId: "t1",
          modelId: "gpt-6.2-sol",
          providerId: "codex",
          promptTokens: 9000,
          outputTokens: 900,
          inputTokens: 9000,
          cachedTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          durationMs: 1800,
          at,
          atSource: "live",
        });
      } finally {
        seedStore.close();
      }
    }

    let srvRef: Awaited<ReturnType<typeof start>>["server"] | null = null;
    try {
      const { base, server } = await start(new FakeConnection(), {
        dataDir,
        readCodexQuota: async () => ({
          tier: "prolite",
          observedAtMs: Date.now(),
          window: { usedPercent: probePct, resetsAtMs: resetMs, windowDurationMins: 10080 },
          weekly: { usedPercent: probePct, resetsAtMs: resetMs, windowDurationMins: 10080 },
        }),
      });
      srvRef = server;

      // 1. /api/providers normalizes quotaSupport to UI contract ("windows" / "ledger-only")
      const providersRes = await get(base, "/api/providers");
      const codexDesc = (providersRes.providers as { id: string; capabilities: { quotaSupport: string } }[]).find(
        (p) => p.id === "codex",
      );
      const apiDesc = (providersRes.providers as { id: string; capabilities: { quotaSupport: string } }[]).find(
        (p) => p.id === "api",
      );
      assert.equal(codexDesc?.capabilities.quotaSupport, "windows");
      assert.equal(apiDesc?.capabilities.quotaSupport, "ledger-only");

      // 2. /api/plan-usage restores Codex without any active host, runs live probe (44%), and marks local API endpoint
      const planUsage = await get(base, "/api/plan-usage");
      const quotas = planUsage.providerQuotas as Array<{
        providerId: string;
        accountId: string | null;
        quotaSupport: string;
        local?: boolean;
        usage: { tier: string; window: { usedPercent: number; windowDurationMins: number | null } } | null;
      }>;
      const codex = quotas.find((q) => q.providerId === "codex" && q.accountId === null);
      assert.ok(codex, "Codex quota must appear after restart even with zero active hosts");
      assert.equal(codex.quotaSupport, "windows");
      assert.equal(codex.usage?.tier, "prolite");
      assert.equal(codex.usage?.window.usedPercent, 44);
      assert.equal(codex.usage?.window.windowDurationMins, 10080);

      const localApi = quotas.find((q) => q.providerId === "api" && q.accountId === "api-mesh-local");
      const cloudApi = quotas.find((q) => q.providerId === "api" && q.accountId === "api-cloud-openai");
      assert.equal(localApi?.quotaSupport, "ledger-only");
      assert.equal(localApi?.local, true);
      assert.equal(cloudApi?.quotaSupport, "ledger-only");
      assert.equal(cloudApi?.local, undefined);

      // 3. ?refresh=1 bypasses the 30s Codex probe cache and picks up the new percentage
      probePct = 49;
      const cachedRes = await get(base, "/api/plan-usage");
      const cachedCodex = (cachedRes.providerQuotas as typeof quotas).find((q) => q.providerId === "codex");
      assert.equal(cachedCodex?.usage?.window.usedPercent, 44, "cached within 30s without refresh=1");

      const refreshedRes = await get(base, "/api/plan-usage?refresh=1");
      const refreshedCodex = (refreshedRes.providerQuotas as typeof quotas).find((q) => q.providerId === "codex");
      assert.equal(refreshedCodex?.usage?.window.usedPercent, 49, "refresh=1 forces live Codex probe");

      // 4. /api/usage tags local API and orphan GGUF buckets as local: true, explicit cloud API as local: false, and Codex as undefined
      const usageRes = await get(base, "/api/usage?days=7");
      const buckets = usageRes.buckets as Array<{ modelId: string; providerId: string; local?: boolean }>;
      assert.equal(buckets.find((b) => b.modelId === "qwen4")?.local, true);
      assert.equal(buckets.find((b) => b.modelId === "unsloth/Qwen4-35B-A3B-GGUF")?.local, true);
      assert.equal(buckets.find((b) => b.modelId === "gpt-4o")?.local, false);
      assert.equal(buckets.find((b) => b.modelId === "gpt-6.2-sol")?.local, undefined);
    } finally {
      await srvRef?.close().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("classifies orch-direct usage by its own accountId (not parent session) and validates signed windows-private-wifi.ps1", async () => {
    const { createHash } = await import("node:crypto");
    const { readFileSync } = await import("node:fs");
    const { stripAuthenticodeSignatureBlock } = await import("../src/companion/privateWifi.js");

    // 1. Authenticode signature block on windows-private-wifi.ps1 preserves exact SHA-256 digest while rejecting tampering
    const rawWifi = readFileSync(join(process.cwd(), "sidecars/windows-private-wifi.ps1"), "utf8");
    const crlfWifi = rawWifi.replace(/\r?\n/g, "\r\n");
    const unsignedHash = createHash("sha256").update(stripAuthenticodeSignatureBlock(rawWifi)).digest("hex");
    assert.equal(
      createHash("sha256").update(stripAuthenticodeSignatureBlock(crlfWifi)).digest("hex"),
      unsignedHash,
      "CRLF checkout must preserve SHA-256 of script body",
    );
    const signedWifi =
      "\uFEFF" +
      crlfWifi +
      "\r\n# SIG # Begin signature block\r\n# MIIF/AYJKoZIhvcNAQcCoIIF7TCCBekCAQExDzANBglghkgBZQMEAgEFADB5Bgor\r\n# BgEEAYI3AgEEoGswaTA0BgorBgEEAYI3AgEeMCYCAwEAAAQQH8w7YFlLCE63JNLG\r\n# SIG # End signature block\r\n";
    assert.equal(
      createHash("sha256").update(stripAuthenticodeSignatureBlock(signedWifi)).digest("hex"),
      unsignedHash,
      "signed script must preserve SHA-256 of script body",
    );
    const tamperedAfterSig = `${signedWifi}Write-Output 'injected'\r\n`;
    assert.notEqual(
      createHash("sha256").update(stripAuthenticodeSignatureBlock(tamperedAfterSig)).digest("hex"),
      unsignedHash,
      "trailing code after signature block must fail digest check",
    );

    // 2. orch-direct calls classify local vs cloud by their own accountId even when triggered from opposite-type thread
    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-orch-acct-"));
    const nowMs = Date.now();
    const at = new Date(nowMs - 30_000).toISOString();
    {
      const seedStore = new AncillaStore(join(dataDir, DB_FILE));
      try {
        seedStore.upsertProviderAccount({
          id: "api-mesh-local",
          providerId: "api",
          name: "Local GPU",
          apiKind: "openai",
          apiBaseUrl: "http://127.0.0.1:8080/v1",
          defaultModelId: "qwen4",
        });
        seedStore.upsertProviderAccount({
          id: "api-cloud-openai",
          providerId: "api",
          name: "OpenAI Cloud",
          apiKind: "openai",
          apiBaseUrl: "https://api.openai.com/v1",
          defaultModelId: "gpt-4o",
        });
        const proj = seedStore.upsertProject("/work/cross");
        seedStore.recordSession({
          id: "sess-local-parent",
          projectId: proj.id,
          title: "Local parent",
          providerId: "api",
          accountId: "api-mesh-local",
          modelId: "qwen4",
        });
        seedStore.recordSession({
          id: "sess-cloud-parent",
          projectId: proj.id,
          title: "Cloud parent",
          providerId: "api",
          accountId: "api-cloud-openai",
          modelId: "gpt-4o",
        });
        // Local parent calls cloud OpenAI via orchestrator direct call
        seedStore.recordUsage({
          key: "orch-direct:api-cloud-openai:call-1",
          sessionId: "sess-local-parent",
          turnId: null,
          modelId: "gpt-4o",
          providerId: "api",
          promptTokens: 2000,
          outputTokens: 300,
          inputTokens: 2000,
          cachedTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          durationMs: 400,
          at,
          atSource: "live",
        });
        // Cloud parent calls local custom model via orchestrator direct call
        seedStore.recordUsage({
          key: "orch-direct:api-mesh-local:call-2",
          sessionId: "sess-cloud-parent",
          turnId: null,
          modelId: "my-custom-local-ckpt",
          providerId: "api",
          promptTokens: 3000,
          outputTokens: 500,
          inputTokens: 3000,
          cachedTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          durationMs: 600,
          at,
          atSource: "live",
        });
      } finally {
        seedStore.close();
      }
    }

    let srvRef: Awaited<ReturnType<typeof start>>["server"] | null = null;
    try {
      const { base, server } = await start(new FakeConnection(), { dataDir });
      srvRef = server;
      const usageRes = await get(base, "/api/usage?days=7");
      const buckets = usageRes.buckets as Array<{ modelId: string; providerId: string; local?: boolean }>;
      assert.equal(
        buckets.find((b) => b.modelId === "gpt-4o")?.local,
        false,
        "cloud orchestrator call under a local thread must stay explicitly non-local",
      );
      assert.equal(
        buckets.find((b) => b.modelId === "my-custom-local-ckpt")?.local,
        true,
        "local orchestrator call under a cloud thread must be tagged local",
      );
    } finally {
      await srvRef?.close().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("recognizes broader orphan local models and legacy DEFAULT 'muse' rows while keeping cloud API accounts non-local", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-local-broad-"));
    const at = new Date(Date.now() - 30_000).toISOString();
    {
      const seedStore = new AncillaStore(join(dataDir, DB_FILE));
      try {
        seedStore.upsertProviderAccount({
          id: "api-cloud-together",
          providerId: "api",
          name: "Together Cloud",
          apiKind: "openai",
          apiBaseUrl: "https://api.together.xyz/v1",
          defaultModelId: "qwen3-coder-plus",
        });
        seedStore.upsertProviderAccount({
          id: "api-lan-ollama",
          providerId: "api",
          name: "LAN GPU Box",
          apiKind: "openai",
          apiBaseUrl: "http://192.168.1.50:11434/v1",
          defaultModelId: "custom-lan-model",
        });
        const proj = seedStore.upsertProject("/work/broad");
        seedStore.recordSession({
          id: "sess-together",
          projectId: proj.id,
          title: "Together cloud",
          providerId: "api",
          accountId: "api-cloud-together",
          modelId: "qwen3:8b",
        });
        seedStore.recordSession({
          id: "sess-lan",
          projectId: proj.id,
          title: "LAN Ollama",
          providerId: "api",
          accountId: "api-lan-ollama",
          modelId: "custom-lan-model",
        });

        const orphanLocals = [
          "qwen3",
          "qwen3:8b",
          "flux-1-dev",
          "kandinsky-imagesr",
          "unsloth/Llama-3.3-70B-Instruct",
          "mlx-community/Qwen2.5-Coder-32B-4bit",
          "lmstudio-community/Meta-Llama-3.1-8B",
          "bartowski/Mistral-Small-24B",
          "org/custom-awq",
          "org/custom-gptq",
        ];
        for (const [idx, modelId] of orphanLocals.entries()) {
          seedStore.recordUsage({
            key: `orphan-local-${idx}`,
            sessionId: `deleted-local-${idx}`,
            turnId: "t1",
            modelId,
            providerId: "api",
            promptTokens: 500 + idx,
            outputTokens: 50,
            inputTokens: 500 + idx,
            cachedTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            durationMs: 200,
            at,
            atSource: "live",
          });
        }
        // Paid cloud qwen3 model on orphan api row stays non-local
        seedStore.recordUsage({
          key: "orphan-cloud-qwen3",
          sessionId: "deleted-cloud-qwen3",
          turnId: "t1",
          modelId: "qwen3-coder-plus",
          providerId: "api",
          promptTokens: 600,
          outputTokens: 80,
          inputTokens: 600,
          cachedTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          durationMs: 250,
          at,
          atSource: "live",
        });
        // Explicit cloud API account stays strictly non-local even for a local-looking model name
        seedStore.recordUsage({
          key: "explicit-cloud-local-name",
          sessionId: "sess-together",
          turnId: "t1",
          modelId: "qwen3:8b",
          providerId: "api",
          promptTokens: 700,
          outputTokens: 90,
          inputTokens: 700,
          cachedTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          durationMs: 300,
          at,
          atSource: "live",
        });
        // Private LAN API account (192.168.x.x) is recognized as local even for custom model names
        seedStore.recordUsage({
          key: "lan-ollama-custom",
          sessionId: "sess-lan",
          turnId: "t1",
          modelId: "custom-lan-model",
          providerId: "api",
          promptTokens: 750,
          outputTokens: 95,
          inputTokens: 750,
          cachedTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          durationMs: 310,
          at,
          atSource: "live",
        });
        // Legacy DEFAULT 'muse' orphan rows infer true provider & local status
        seedStore.recordUsage({
          key: "legacy-muse-qwen4",
          sessionId: "deleted-legacy-qwen4",
          turnId: "t1",
          modelId: "qwen4",
          providerId: "muse",
          promptTokens: 900,
          outputTokens: 100,
          inputTokens: 900,
          cachedTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          durationMs: 350,
          at,
          atSource: "live",
        });
        seedStore.recordUsage({
          key: "legacy-muse-inkling",
          sessionId: "deleted-legacy-inkling",
          turnId: "t1",
          modelId: "ancilla-inkling",
          providerId: "muse",
          promptTokens: 320,
          outputTokens: 40,
          inputTokens: 320,
          cachedTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          durationMs: 120,
          at,
          atSource: "live",
        });
        seedStore.recordUsage({
          key: "legacy-muse-nariq",
          sessionId: "deleted-legacy-nariq",
          turnId: "t1",
          modelId: "ancilla-qwen38-nariq-25",
          providerId: "muse",
          promptTokens: 340,
          outputTokens: 45,
          inputTokens: 340,
          cachedTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          durationMs: 130,
          at,
          atSource: "live",
        });
        seedStore.recordUsage({
          key: "legacy-muse-codex",
          sessionId: "deleted-legacy-codex",
          turnId: "t1",
          modelId: "gpt-6.2-sol",
          providerId: "muse",
          promptTokens: 950,
          outputTokens: 110,
          inputTokens: 950,
          cachedTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          durationMs: 360,
          at,
          atSource: "live",
        });
      } finally {
        seedStore.close();
      }
    }

    let srvRef: Awaited<ReturnType<typeof start>>["server"] | null = null;
    try {
      const { base, server } = await start(new FakeConnection(), { dataDir });
      srvRef = server;
      const usageRes = await get(base, "/api/usage?days=7");
      const buckets = usageRes.buckets as Array<{ modelId: string; providerId: string; local?: boolean }>;

      for (const expectedLocal of [
        "qwen3",
        "flux-1-dev",
        "kandinsky-imagesr",
        "unsloth/Llama-3.3-70B-Instruct",
        "mlx-community/Qwen2.5-Coder-32B-4bit",
        "lmstudio-community/Meta-Llama-3.1-8B",
        "bartowski/Mistral-Small-24B",
        "org/custom-awq",
        "org/custom-gptq",
      ]) {
        assert.equal(
          buckets.find((b) => b.modelId === expectedLocal)?.local,
          true,
          `orphan ${expectedLocal} should be classified as local`,
        );
      }

      // qwen3:8b has BOTH a local orphan bucket AND an explicit cloud account bucket (local: false so UI never overrides)
      assert.ok(buckets.some((b) => b.modelId === "qwen3:8b" && b.local === true));
      assert.ok(
        buckets.some((b) => b.modelId === "qwen3:8b" && b.local === false),
        "explicit cloud API account must emit local: false so UI model-ID heuristics never flip it to local",
      );
      assert.equal(
        buckets.find((b) => b.modelId === "custom-lan-model")?.local,
        true,
        "private LAN (192.168.x.x) API account should be classified as local",
      );

      assert.equal(buckets.find((b) => b.modelId === "qwen3-coder-plus")?.local, undefined);
      const legacyQwen = buckets.find((b) => b.modelId === "qwen4");
      assert.equal(legacyQwen?.providerId, "api");
      assert.equal(legacyQwen?.local, true);
      const legacyInkling = buckets.find((b) => b.modelId === "ancilla-inkling");
      assert.equal(legacyInkling?.providerId, "api");
      assert.equal(legacyInkling?.local, true);
      const legacyNariq = buckets.find((b) => b.modelId === "ancilla-qwen38-nariq-25");
      assert.equal(legacyNariq?.providerId, "api");
      assert.equal(legacyNariq?.local, true);
      const legacyCodex = buckets.find((b) => b.modelId === "gpt-6.2-sol");
      assert.equal(legacyCodex?.providerId, "codex");
      assert.equal(legacyCodex?.local, undefined);
    } finally {
      await srvRef?.close().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
