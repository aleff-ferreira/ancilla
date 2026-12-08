import assert from "node:assert/strict";
import { createServer, type Server as HttpServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  AnthropicProvider,
  GoogleGenAiProvider,
  OpenAiCompatibleProvider,
  type BrainEvent,
  type BrainRequest,
} from "../src/voice/brain.js";
import { ApiAgentHost } from "../src/providers/apiAgentHost.js";
import { buildAuthenticatedMuseFallbackCatalog, readCachedMuseCatalog } from "../src/providers/museCatalog.js";
import { createProfileManager } from "../src/profiles/manager.js";
import { defaultOpener } from "../src/server.js";
import { FakeConnection, get, send, start, waitFor } from "./harness.js";

function sseResponse(lines: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(line));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

async function collectBrainEvents(
  provider: { stream(req: BrainRequest): AsyncIterable<BrainEvent> },
  req?: Partial<BrainRequest>,
): Promise<BrainEvent[]> {
  const out: BrainEvent[] = [];
  for await (const ev of provider.stream({
    messages: [{ role: "user", content: "Hello" }],
    tools: [],
    signal: new AbortController().signal,
    maxTokens: 512,
    ...req,
  })) {
    out.push(ev);
  }
  return out;
}

describe("post-0.33.0 regressions: Windows opener, Direct API keys, Muse catalog, and duplicate WSL projects", () => {
  it("normalizes Windows reveal paths and rejects only illegal filename characters in defaultOpener", async () => {
    const winOpener = defaultOpener("win32");
    await assert.rejects(
      () => winOpener('C:\\Users\\aleff\\"injected"', "files"),
      /will not pass to the shell/i,
    );

    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-reveal-data-"));
    const realSubdir = await mkdtemp(join(tmpdir(), "ancilla-reveal-dir-"));
    const connection = new FakeConnection();
    const opened: Array<{ path: string; target: string }> = [];
    let srvRef: Awaited<ReturnType<typeof start>>["server"] | null = null;
    try {
      const { base, server } = await start(connection, {
        dataDir,
        platform: process.platform,
        opener: async (filePath, target) => {
          opened.push({ path: filePath, target });
        },
      });
      srvRef = server;

      const res = await send(base, "/api/fs/reveal", { path: realSubdir });
      assert.equal(res.status, 200);
      assert.equal(opened.length, 1);
      assert.equal(opened[0]!.target, "files");
      assert.equal(opened[0]!.path, realSubdir);
    } finally {
      await srvRef?.close();
      await rm(dataDir, { recursive: true, force: true });
      await rm(realSubdir, { recursive: true, force: true });
    }
  });

  it("supports OpenAI gpt-5.4 max_completion_tokens, parameter-refusal retries, and /v1/responses codex streaming", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const openAiFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url, body });
      return sseResponse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "ok-gpt5" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4 } })}\n\n`,
        "data: [DONE]\n\n",
      ]);
    };

    // Bare https://api.openai.com without /v1 + gpt-5.4 must hit /v1/chat/completions with max_completion_tokens and no 0.7 temperature
    const gpt5 = new OpenAiCompatibleProvider({
      baseUrl: "https://api.openai.com",
      model: "gpt-5.4",
      apiKey: "sk-test",
      fetchImpl: openAiFetch,
    });
    const gpt5Events = await collectBrainEvents(gpt5);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.openai.com/v1/chat/completions");
    assert.equal(calls[0]!.body["max_completion_tokens"], 512);
    assert.equal("max_tokens" in calls[0]!.body, false);
    assert.equal("temperature" in calls[0]!.body, false);
    assert.deepEqual(
      gpt5Events.filter((e) => e.type === "text"),
      [{ type: "text", delta: "ok-gpt5" }],
    );

    // Custom proxy that rejects max_tokens and temperature: 0.7 on first request self-heals on retry
    const proxyBodies: Record<string, unknown>[] = [];
    const strictProxyFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      proxyBodies.push(body);
      if ("max_tokens" in body) {
        return new Response(
          JSON.stringify({
            error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." },
          }),
          { status: 400 },
        );
      }
      if (body["temperature"] === 0.7) {
        return new Response(
          JSON.stringify({
            error: { message: "Unsupported value: 'temperature' does not support 0.7 with this model. Only the default (1) value is supported." },
          }),
          { status: 400 },
        );
      }
      return sseResponse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "healed" }, finish_reason: "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ]);
    };
    const proxyProvider = new OpenAiCompatibleProvider({
      baseUrl: "https://gateway.example.test/v1",
      model: "custom-o3",
      apiKey: "sk-proxy",
      fetchImpl: strictProxyFetch,
    });
    const proxyEvents = await collectBrainEvents(proxyProvider);
    assert.equal(proxyBodies.length, 3);
    assert.equal(proxyBodies[2]!["max_completion_tokens"], 512);
    assert.equal("temperature" in proxyBodies[2]!, false);
    assert.deepEqual(
      proxyEvents.filter((e) => e.type === "text"),
      [{ type: "text", delta: "healed" }],
    );

    // Responses-only model (gpt-5.3-codex) streams text and function_call tool invocations via /v1/responses
    const respUrls: string[] = [];
    const codexFetch: typeof fetch = async (input) => {
      respUrls.push(String(input));
      return sseResponse([
        `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Checking files. " })}\n\n`,
        `data: ${JSON.stringify({ type: "response.output_item.added", output_index: 1, item: { type: "function_call", call_id: "call_99", name: "list_folder", arguments: "" } })}\n\n`,
        `data: ${JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 1, delta: '{"path":"."}' })}\n\n`,
        `data: ${JSON.stringify({ type: "response.output_item.done", output_index: 1, item: { type: "function_call", call_id: "call_99", name: "list_folder", arguments: '{"path":"."}' } })}\n\n`,
        `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 25, output_tokens: 12 } } })}\n\n`,
      ]);
    };
    const codex = new OpenAiCompatibleProvider({
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-5.3-codex",
      apiKey: "sk-codex",
      fetchImpl: codexFetch,
    });
    const codexEvents = await collectBrainEvents(codex, {
      tools: [{ name: "list_folder", description: "List folder", parameters: { type: "object" } }],
    });
    assert.deepEqual(respUrls, ["https://api.openai.com/v1/responses"]);
    assert.deepEqual(codexEvents, [
      { type: "text", delta: "Checking files. " },
      { type: "tool", call: { id: "call_99", name: "list_folder", arguments: '{"path":"."}' } },
      { type: "usage", inputTokens: 25, outputTokens: 12 },
      { type: "done", reason: "tool" },
    ]);
  });

  it("normalizes Anthropic and Google Gemini base URLs when /v1 or /v1beta was omitted and reports missing API keys clearly", async () => {
    const seenUrls: string[] = [];
    const anthropic = new AnthropicProvider({
      baseUrl: "https://api.anthropic.com",
      model: "claude-sonnet-4-6",
      apiKey: "sk-ant-test",
      fetchImpl: async (input) => {
        seenUrls.push(String(input));
        return sseResponse([
          `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi-claude" } })}\n\n`,
          `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 5, output_tokens: 2 } })}\n\n`,
        ]);
      },
    });
    const antEvents = await collectBrainEvents(anthropic);
    assert.equal(seenUrls[0], "https://api.anthropic.com/v1/messages");
    assert.deepEqual(antEvents.filter((e) => e.type === "text"), [{ type: "text", delta: "hi-claude" }]);

    const google = new GoogleGenAiProvider({
      baseUrl: "https://generativelanguage.googleapis.com",
      model: "gemini-2.5-pro",
      apiKey: "AIza-test",
      fetchImpl: async (input) => {
        seenUrls.push(String(input));
        return sseResponse([
          `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "hi-gemini" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 3 } })}\n\n`,
        ]);
      },
    });
    const gemEvents = await collectBrainEvents(google);
    assert.equal(
      seenUrls[1],
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
    );
    assert.deepEqual(gemEvents.filter((e) => e.type === "text"), [{ type: "text", delta: "hi-gemini" }]);

    const host = new ApiAgentHost({
      accountName: "Unconfigured OpenAI",
      apiKind: "openai",
      baseUrl: "https://api.openai.com/v1",
      resolveApiKey: () => null,
    });
    await host.start("test");
    const started = (await host.connection.command("session/start", { workspaceRoot: process.cwd() })) as {
      session: { sessionId: string };
    };
    const errors: string[] = [];
    host.connection.onNotification((n) => {
      if (n.method === "turn/completed") {
        const params = (n.params ?? {}) as Record<string, unknown>;
        const err = (params["error"] as { message?: string } | undefined)?.message;
        if (err) errors.push(err);
      }
    });
    await host.connection.command("turn/start", {
      sessionId: started.session.sessionId,
      input: [{ type: "text", text: "Hello" }],
    });
    await waitFor(() => errors.length > 0, "missing API key turn error");
    assert.match(errors[0]!, /No API key is saved for "Unconfigured OpenAI"/);
    await host.close();
  });

  it("reads non-Meta Muse model catalogs, recognizes API-key profiles, and avoids stamping providerId=meta from fallbackCatalog", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "ancilla-muse-cat-"));
    try {
      const catDir = join(tempDir, "model-catalog");
      await mkdir(catDir, { recursive: true });
      await writeFile(
        join(catDir, "openai.json"),
        JSON.stringify({
          provider_id: "openai",
          rows: [{ model_id: "gpt-6.2-astra", display_label: "GPT 6.2 Astra", is_default: true }],
        }),
      );

      const loaded = await readCachedMuseCatalog({ modelCatalogDir: catDir, providerId: null });
      assert.ok(loaded);
      assert.equal(loaded.providerId, "openai");
      assert.equal(loaded.models[0]?.["modelId"], "gpt-6.2-astra");

      const fallback = buildAuthenticatedMuseFallbackCatalog({ providerId: "meta" });
      assert.equal(fallback.fallbackCatalog, true);

      const profilesDir = join(tempDir, "profiles");
      const mgr = createProfileManager({ profilesDir, musePath: "muse", platform: "linux", env: {} });
      const created = await mgr.createProfile("api-prof", { name: "API Profile" });
      await mkdir(join(created.roots.config, "muse"), { recursive: true });
      await writeFile(
        join(created.roots.config, "muse", "auth.json"),
        JSON.stringify({ providers: { openai: { mechanism: "api_key" } } }),
      );
      const id = await mgr.identityOf(created);
      assert.equal(id.hasLogin, true);
      assert.match(id.name ?? "", /openai/i);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("switches an open Muse thread onto a Direct API key via PATCH /api/sessions/:id and runs the next turn on the API key", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-switch-api-"));
    const workDir = await mkdtemp(join(tmpdir(), "ancilla-switch-work-"));
    const connection = new FakeConnection();
    connection.replies.set("session/start", () => ({
      session: {
        sessionId: "sess-muse-switch-1",
        modelId: "gpt-6.2-astra",
        approvalMode: { mode: "onRequest" },
        workspaceRoot: workDir,
        turnCount: 0,
      },
    }));

    const apiRequests: Record<string, unknown>[] = [];
    const mockApi: HttpServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.method === "GET") {
          res.writeHead(200, { "content-type": "application/json", connection: "close" });
          res.end(JSON.stringify({ data: [{ id: "gpt-5.4", name: "GPT-5.4" }] }));
          return;
        }
        apiRequests.push(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>);
        res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Assimilated via Direct API key." }, finish_reason: "stop" }], usage: { prompt_tokens: 18, completion_tokens: 7 } })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    const mockUrl = await new Promise<string>((resolve) => {
      mockApi.listen(0, "127.0.0.1", () => {
        const addr = mockApi.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        resolve(`http://127.0.0.1:${port}/v1`);
      });
    });

    let srvRef: Awaited<ReturnType<typeof start>>["server"] | null = null;
    try {
      const { base, server } = await start(connection, { dataDir, platform: process.platform });
      srvRef = server;

      await send(base, "/api/projects", { cwd: workDir });
      const started = await send(base, "/api/sessions", { cwd: workDir });
      assert.equal(started.status, 200);
      const sessionId = started.json.session.sessionId as string;
      assert.equal(started.json.session.providerId, "muse");

      const createdEndpoint = await send(base, "/api/providers/accounts", {
        providerId: "api",
        name: "My OpenAI Key",
        apiKind: "openai",
        apiBaseUrl: mockUrl,
        apiKey: "sk-live-working-key",
        defaultModelId: "gpt-5.4",
      });
      assert.equal(createdEndpoint.status, 200);
      const apiAccountId = createdEndpoint.json.account.id as string;

      const switched = await send(
        base,
        `/api/sessions/${encodeURIComponent(sessionId)}`,
        { providerId: "api", accountId: apiAccountId },
        "PATCH",
      );
      assert.equal(switched.status, 200);
      assert.equal(switched.json.session.providerId, "api");
      assert.equal(switched.json.session.accountId, apiAccountId);
      assert.equal(switched.json.session.modelId, "gpt-5.4");

      const turnRes = await send(base, "/api/turns", {
        sessionId,
        text: "try again its api key",
      });
      assert.equal(turnRes.status, 200);

      await waitFor(async () => {
        const resumed = await send(base, `/api/sessions/${encodeURIComponent(sessionId)}/resume`, {});
        const events = Array.isArray(resumed.json?.events)
          ? (resumed.json.events as Array<{ method?: string; params?: Record<string, unknown> }>)
          : [];
        return events.some((ev) => {
          if (ev.method !== "item/completed") return false;
          const item = ev.params?.["item"] as Record<string, unknown> | undefined;
          return item?.["kind"] === "agentMessage" && String(item["text"] ?? "").includes("Assimilated via Direct API key.");
        });
      }, "Direct API turn completion");
      assert.ok(apiRequests.length >= 1);
      assert.equal(apiRequests[0]!["model"], "gpt-5.4");
    } finally {
      await srvRef?.close();
      await new Promise<void>((r) => mockApi.close(() => r()));
      await rm(dataDir, { recursive: true, force: true });
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("reconciles and prevents duplicate WSL POSIX vs \\\\wsl.localhost project entries on Windows", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-dup-proj-"));
    const connection = new FakeConnection();
    let srvRef: Awaited<ReturnType<typeof start>>["server"] | null = null;
    try {
      const { base, server } = await start(connection, {
        dataDir,
        platform: "win32",
        distro: "Ubuntu",
      });
      srvRef = server;
      const store = (server as unknown as { store: import("@ancilla/daemon").AncillaStore }).store;

      const posixProj = store.upsertProject("/home/aleff/amazonia_river");
      store.recordSession({
        id: "sess-trees-1",
        projectId: posixProj.id,
        title: "Task: Realistic trees",
        titleSource: "user",
        turnCount: 3,
      });
      // Simulate a pre-existing duplicate added via UNC share path
      store.upsertProject("\\\\wsl.localhost\\Ubuntu\\home\\aleff\\amazonia_river");
      assert.equal(store.listProjects().length, 2);

      const listed = await get(base, "/api/projects");
      const projects = listed.projects as Array<{ cwd: string; displayName: string }>;
      assert.equal(projects.length, 1);
      assert.equal(projects[0]!.cwd, "/home/aleff/amazonia_river");

      // Re-adding via UNC path reuses the existing POSIX project row instead of creating a second row
      const reAdded = await send(base, "/api/projects", {
        cwd: "\\\\wsl.localhost\\Ubuntu\\home\\aleff\\amazonia_river",
      });
      assert.equal(reAdded.status, 200);
      assert.equal(reAdded.json.project.cwd, "/home/aleff/amazonia_river");

      const listedAfter = await get(base, "/api/projects");
      assert.equal((listedAfter.projects as unknown[]).length, 1);
    } finally {
      await srvRef?.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("allows keyless ApiAgentHost turns on Tailscale mesh URLs and streams live reasoning before text", async () => {
    const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
    const seenBodies: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (url: unknown, init?: { body?: unknown }) => {
      if (String(url).endsWith("/models")) {
        return new Response(
          JSON.stringify({ object: "list", data: [{ id: "qwen4", context_length: 65536 }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      seenBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(
        [
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "Thinking step 1. " }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Final answer." }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 6 } })}\n\n`,
          "data: [DONE]\n\n",
        ].join(""),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }) as unknown as typeof fetch;

    const host = new ApiAgentHost({
      accountName: "calderon-workstation",
      apiKind: "openai",
      baseUrl: "https://calderon-workstation.tail66f23f.ts.net:8787/api/mesh/v1",
      defaultModelId: "qwen4",
      projectForSession: () => "",
      resolveApiKey: () => null,
      fetchImpl,
    });
    await host.start("test");
    host.connection.onNotification((n) => {
      notifications.push({ method: n.method, params: (n.params ?? {}) as Record<string, unknown> });
    });

    const started = (await host.connection.command("session/start", { workspaceRoot: "" })) as {
      session: { sessionId: string };
    };
    await host.connection.command("turn/start", {
      sessionId: started.session.sessionId,
      input: [{ type: "text", text: "Say hi" }],
    });

    await waitFor(
      () => notifications.some((n) => n.method === "turn/completed"),
      "tailscale keyless ApiAgentHost turn completion",
    );

    const turnDone = notifications.find((n) => n.method === "turn/completed");
    assert.equal(turnDone?.params["error"], undefined);
    const thoughtIdx = notifications.findIndex((n) => n.method === "item/delta" && n.params["field"] === "summary.0");
    const textIdx = notifications.findIndex((n) => n.method === "item/delta" && n.params["field"] === "text");
    assert.ok(thoughtIdx >= 0, "expected live reasoning delta");
    assert.ok(textIdx > thoughtIdx, "expected agentMessage delta after reasoning delta");

    // General chats without workspaceRoot omit filesystem/shell tools to keep prompts lean
    const toolNames = ((seenBodies[0]?.["tools"] as Array<{ function?: { name?: string } }> | undefined) ?? []).map(
      (t) => t.function?.name,
    );
    assert.deepEqual(toolNames, ["web_search", "web_fetch"]);
    await host.close();
  });

  it("returns all remote models in ApiAgentHost model listing and refreshes cleanly when cache is cleared", async () => {
    let callCount = 0;
    const fetchImpl: typeof fetch = async (input) => {
      if (String(input).endsWith("/models")) {
        callCount += 1;
        return new Response(
          JSON.stringify({
            object: "list",
            data:
              callCount === 1
                ? [{ id: "qwen4", load_settings: { max_seq_length: 65536 } }]
                : [
                    { id: "qwen4", load_settings: { max_seq_length: 65536 } },
                    { id: "qwen4-long", load_settings: { max_seq_length: 131072 } },
                    { id: "cellgemma" },
                  ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected URL ${String(input)}`);
    };

    const host = new ApiAgentHost({
      accountName: "calderon-workstation",
      apiKind: "openai",
      baseUrl: "https://calderon-workstation.tail66f23f.ts.net:8787/api/mesh/v1",
      defaultModelId: "qwen4",
      resolveApiKey: () => null,
      fetchImpl,
    });
    await host.start("test");
    const first = (await host.connection.command("model/list", {})) as { models: Array<{ modelId: string; contextLimit?: number }> };
    assert.deepEqual(first.models.map((m) => m.modelId), ["qwen4"]);
    assert.equal(first.models[0]?.contextLimit, 65536);

    host.clearModelCache();
    const second = (await host.connection.command("model/list", {})) as { models: Array<{ modelId: string; contextLimit?: number }> };
    assert.deepEqual(second.models.map((m) => m.modelId), ["qwen4", "qwen4-long", "cellgemma"]);
    assert.equal(second.models[1]?.contextLimit, 131072);
    await host.close();
  });
});
