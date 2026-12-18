import assert from "node:assert/strict";
import { createServer, type Server as HttpServer } from "node:http";
import { describe, it } from "node:test";
import { compileTeamBlueprint, type ModelRequest, type ModelRole } from "@ancilla/daemon";
import { MultiProviderOrchestratorRunner } from "../src/orchestrator/runner.js";
import { parseMetricScoreFromOutput, parseTestCountsFromOutput } from "../src/orchestrator/workspaceTxn.js";
import { MuseSessionModelClient } from "../src/research/sessionModelClient.js";
import type { TurnSession } from "../src/research/turn.js";

function startMockOpenAiHttpServer(
  onRequest: (req: {
    path: string;
    method: string;
    headers: Record<string, string | string[] | undefined>;
    body: Record<string, unknown>;
    callIndex: number;
  }) => Promise<{
    status?: number;
    body?: Record<string, unknown>;
  }>,
): Promise<{
  baseUrl: string;
  requests: Array<{
    path: string;
    method: string;
    headers: Record<string, string | string[] | undefined>;
    body: Record<string, unknown>;
  }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{
    path: string;
    method: string;
    headers: Record<string, string | string[] | undefined>;
    body: Record<string, unknown>;
  }> = [];
  let callIndex = 0;

  const srv: HttpServer = createServer((req, res) => {
    const path = req.url ?? "/";
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
        requests.push({ path, method: req.method ?? "POST", headers: req.headers, body });
        const idx = callIndex++;
        const reply = await onRequest({
          path,
          method: req.method ?? "POST",
          headers: req.headers,
          body,
          callIndex: idx,
        });
        const status = reply.status ?? 200;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(reply.body ?? {}));
      })().catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
        }
        res.end(JSON.stringify({ error: { message: String(err) } }));
      });
    });
  });

  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        requests,
        close: () => new Promise<void>((r) => srv.close(() => r())),
      });
    });
  });
}

function modelRequest(role: ModelRole, prompt: string, signal: AbortSignal): ModelRequest {
  return {
    role,
    prompt,
    maxOutputTokens: 256,
    timeoutMs: 10_000,
    signal,
  };
}

describe("Orchestrator Runner & SessionModelClient M1 fixes", () => {
  it("falls back from max_tokens to max_completion_tokens on HTTP 400 synthesis calls, caches per endpoint+model, and respects non-OpenAI/local guards", async () => {
    const srv = await startMockOpenAiHttpServer(async ({ body }) => {
      if ("max_tokens" in body) {
        return {
          status: 400,
          body: {
            error: {
              message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
            },
          },
        };
      }
      assert.equal(typeof body["max_completion_tokens"], "number");
      assert.equal("max_tokens" in body, false);
      return {
        status: 200,
        body: {
          choices: [{ index: 0, message: { role: "assistant", content: "## Synthesis\nAll findings reconciled." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
        },
      };
    });

    try {
      const runner = new MultiProviderOrchestratorRunner({
        startSession: async () => {
          throw new Error("not used");
        },
        subscribe: () => () => {},
        getDirectOpenAiEndpoint: () => ({
          baseUrl: srv.baseUrl,
          apiKey: "sk-test",
          local: false,
        }),
      });

      const bp = compileTeamBlueprint({
        orchestrator: { providerId: "api", accountId: "acct-1", modelId: "gpt-6.3-astra-healthcare" },
        executors: [{ providerId: "api", accountId: "acct-1", modelId: "gpt-6.3-astra-healthcare", executionMode: "pure-inference" }],
        catalog: [],
      });

      // Call 1: non-OpenAI host (127.0.0.1) MUST start with max_tokens, get 400, then retry with max_completion_tokens.
      const synth1 = await runner.callOrchestrator({
        kind: "synthesize",
        prompt: "Synthesize findings",
        orchestrator: bp.orchestrator,
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      });
      assert.match(synth1.text, /All findings reconciled/);
      assert.equal(srv.requests.length, 2);
      assert.equal("max_tokens" in srv.requests[0]!.body, true);
      assert.equal("max_completion_tokens" in srv.requests[0]!.body, false);
      assert.equal("max_completion_tokens" in srv.requests[1]!.body, true);
      assert.equal("max_tokens" in srv.requests[1]!.body, false);

      // Call 2: cached on endpoint+model, so first request directly sends max_completion_tokens without a 400 round-trip.
      const synth2 = await runner.callOrchestrator({
        kind: "synthesize",
        prompt: "Synthesize again",
        orchestrator: bp.orchestrator,
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      });
      assert.match(synth2.text, /All findings reconciled/);
      assert.equal(srv.requests.length, 3);
      assert.equal("max_completion_tokens" in srv.requests[2]!.body, true);
      assert.equal("max_tokens" in srv.requests[2]!.body, false);
    } finally {
      await srv.close();
    }

    // Proactive OpenAI host + model guard vs local/non-OpenAI guards
    const proactiveCases: Array<{
      label: string;
      baseUrl: string;
      local: boolean;
      modelId: string;
      expectProactiveMaxCompletionTokens: boolean;
    }> = [
      {
        label: "OpenAI host + provider-prefixed gpt-6 model + non-local -> proactive",
        baseUrl: "https://api.openai.com/v1",
        local: false,
        modelId: "openai/gpt-6.3-astra-healthcare",
        expectProactiveMaxCompletionTokens: true,
      },
      {
        label: "OpenAI host + o3 model + non-local -> proactive",
        baseUrl: "https://api.openai.com/v1",
        local: false,
        modelId: "o3-mini",
        expectProactiveMaxCompletionTokens: true,
      },
      {
        label: "OpenAI host + codex model + non-local -> proactive",
        baseUrl: "https://api.openai.com/v1",
        local: false,
        modelId: "codex-mini",
        expectProactiveMaxCompletionTokens: true,
      },
      {
        label: "OpenAI host + gpt-5 model + local:true -> guarded to max_tokens",
        baseUrl: "https://api.openai.com/v1",
        local: true,
        modelId: "gpt-5",
        expectProactiveMaxCompletionTokens: false,
      },
      {
        label: "Non-OpenAI proxy host + gpt-6 model + non-local -> guarded to max_tokens",
        baseUrl: "https://proxy.example.com/v1",
        local: false,
        modelId: "gpt-6.3-astra-healthcare",
        expectProactiveMaxCompletionTokens: false,
      },
      {
        label: "OpenAI host + gpt-4o model + non-local -> guarded to max_tokens",
        baseUrl: "https://api.openai.com/v1",
        local: false,
        modelId: "gpt-4o",
        expectProactiveMaxCompletionTokens: false,
      },
    ];

    for (const tc of proactiveCases) {
      const seenBodies: Array<Record<string, unknown>> = [];
      const runner = new MultiProviderOrchestratorRunner({
        startSession: async () => {
          throw new Error("not used");
        },
        subscribe: () => () => {},
        getDirectOpenAiEndpoint: () => ({
          baseUrl: tc.baseUrl,
          apiKey: "sk-test",
          local: tc.local,
        }),
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          seenBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return new Response(
            JSON.stringify({
              choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }) as typeof fetch,
      });
      const bp = compileTeamBlueprint({
        orchestrator: { providerId: "api", accountId: "acct-guard", modelId: tc.modelId },
        executors: [{ providerId: "api", accountId: "acct-guard", modelId: tc.modelId, executionMode: "pure-inference" }],
        catalog: [],
      });
      await runner.callOrchestrator({
        kind: "synthesize",
        prompt: "Test guard",
        orchestrator: bp.orchestrator,
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      });
      assert.equal(seenBodies.length, 1, tc.label);
      assert.equal("max_completion_tokens" in seenBodies[0]!, tc.expectProactiveMaxCompletionTokens, tc.label);
      assert.equal("max_tokens" in seenBodies[0]!, !tc.expectProactiveMaxCompletionTokens, tc.label);
    }

    // Opaque 400 on synthesis must break cleanly without speculatively flipping to max_completion_tokens
    const opaqueBodies: Array<Record<string, unknown>> = [];
    const opaqueRunner = new MultiProviderOrchestratorRunner({
      startSession: async () => {
        throw new Error("not used");
      },
      subscribe: () => () => {},
      getDirectOpenAiEndpoint: () => ({
        baseUrl: "https://proxy.example.com/v1",
        apiKey: "sk-test",
        local: false,
      }),
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        opaqueBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify({ error: { message: "Invalid prompt payload" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });
    const opaqueBp = compileTeamBlueprint({
      orchestrator: { providerId: "api", accountId: "acct-opaque", modelId: "gpt-6.3-astra" },
      executors: [{ providerId: "api", accountId: "acct-opaque", modelId: "gpt-6.3-astra", executionMode: "pure-inference" }],
      catalog: [],
    });
    await assert.rejects(
      opaqueRunner.callOrchestrator({
        kind: "synthesize",
        prompt: "Bad input",
        orchestrator: opaqueBp.orchestrator,
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      }),
      /HTTP 400/,
    );
    assert.equal(opaqueBodies.length, 1, "opaque 400 synthesis call must break without speculative max_completion_tokens retry");
    assert.equal("max_tokens" in opaqueBodies[0]!, true);

    // Continuation/reasoning recovery preserves useMaxCompletionTokens after a 400 fallback
    const recoveryBodies: Array<Record<string, unknown>> = [];
    const recoveryRunner = new MultiProviderOrchestratorRunner({
      startSession: async () => {
        throw new Error("not used");
      },
      subscribe: () => () => {},
      getDirectOpenAiEndpoint: () => ({
        baseUrl: "http://127.0.0.1:41599/v1",
        apiKey: null,
        local: true,
      }),
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        recoveryBodies.push(body);
        if ("max_tokens" in body) {
          return new Response(JSON.stringify({ error: { message: "Use max_completion_tokens instead of max_tokens" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        }
        if (recoveryBodies.length === 2) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: "<think>still thinking", reasoning_content: "partial reasoning" },
                  finish_reason: "length",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [{ index: 0, message: { role: "assistant", content: "</think>Final recovered answer." }, finish_reason: "stop" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    const recoveryBp = compileTeamBlueprint({
      orchestrator: { providerId: "api", accountId: "acct-rec", modelId: "qwen4" },
      executors: [{ providerId: "api", accountId: "acct-rec", modelId: "qwen4", executionMode: "pure-inference" }],
      catalog: [],
    });
    const recRes = await recoveryRunner.runExecutor({
      runId: "r-rec",
      wave: 1,
      dispatchId: "d-rec",
      executor: recoveryBp.executors[0]!,
      mode: "pure-inference",
      workspaceAccess: "read-only",
      taskTitle: "Reason",
      prompt: "Solve carefully",
      rawInstructions: "Solve carefully",
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });
    assert.equal(recRes.status, "completed");
    assert.equal(recRes.text, "Final recovered answer.");
    assert.equal(recoveryBodies.length, 3);
    assert.equal("max_tokens" in recoveryBodies[0]!, true);
    assert.equal("max_completion_tokens" in recoveryBodies[1]!, true);
    assert.equal("max_completion_tokens" in recoveryBodies[2]!, true, "continuation recovery must preserve max_completion_tokens");
    assert.equal("max_tokens" in recoveryBodies[2]!, false);
  });

  it("MuseSessionModelClient falls back on 400/422 max_tokens and chat_template_kwargs, caches both, separates busy retries, and enforces proactive guard", async () => {
    let phase = 0;
    const srv = await startMockOpenAiHttpServer(async ({ body }) => {
      phase += 1;
      if (phase === 1) {
        return { status: 503, body: { error: { message: "Server busy" } } };
      }
      if ("max_tokens" in body) {
        return {
          status: 400,
          body: { error: { message: "Unsupported parameter: 'max_tokens' is not supported; use max_completion_tokens" } },
        };
      }
      if ("chat_template_kwargs" in body) {
        return {
          status: 422,
          body: { detail: "Unknown parameter chat_template_kwargs / enable_thinking" },
        };
      }
      return {
        status: 200,
        body: {
          choices: [{ message: { content: JSON.stringify({ research_brief: "Brief OK", input_language: "en", target_language: "en" }) } }],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        },
      };
    });

    try {
      const client = new MuseSessionModelClient({
        host: {
          startControlSession: async () => {
            throw new Error("not used");
          },
          subscribe: () => () => {},
        },
        models: { supervisor: "gpt-6.3-astra", worker: "gpt-6.3-astra", writer: "gpt-6.3-astra" },
        fallbackModelId: "gpt-6.3-astra",
        directRetryDelaysMs: [1, 1],
        directEndpoint: {
          baseUrl: srv.baseUrl,
          local: true,
        },
      });

      const ac = new AbortController();
      // Call 1: 503 (busy retry) -> 400 max_tokens -> 422 chat_template_kwargs -> 200
      const res1 = await client.complete(modelRequest("brief", "Scope topic", ac.signal));
      assert.match(res1.text, /Brief OK/);
      assert.equal(srv.requests.length, 4);
      assert.equal("max_tokens" in srv.requests[0]!.body, true);
      assert.ok(srv.requests[0]!.body["chat_template_kwargs"]);
      assert.equal("max_completion_tokens" in srv.requests[2]!.body, true);
      assert.ok(srv.requests[2]!.body["chat_template_kwargs"]);
      assert.equal("max_completion_tokens" in srv.requests[3]!.body, true);
      assert.equal("chat_template_kwargs" in srv.requests[3]!.body, false);

      // Call 2: both caches hit on first request (no 400/422 retries)
      const res2 = await client.complete(modelRequest("brief", "Scope again", ac.signal));
      assert.match(res2.text, /Brief OK/);
      assert.equal(srv.requests.length, 5);
      assert.equal("max_completion_tokens" in srv.requests[4]!.body, true);
      assert.equal("max_tokens" in srv.requests[4]!.body, false);
      assert.equal("chat_template_kwargs" in srv.requests[4]!.body, false);
    } finally {
      await srv.close();
    }

    // Proactive guard check: requires endpoint.local === false AND api.openai.com host AND gpt-[56]/o[134]/codex
    const proactiveTests: Array<{
      label: string;
      baseUrl: string;
      local?: boolean;
      modelId: string;
      expectProactiveMaxCompletionTokens: boolean;
    }> = [
      {
        label: "local:false + api.openai.com + stripped gpt-6 -> proactive max_completion_tokens",
        baseUrl: "https://api.openai.com/v1",
        local: false,
        modelId: "openai/gpt-6.3-astra",
        expectProactiveMaxCompletionTokens: true,
      },
      {
        label: "local undefined + api.openai.com + gpt-5 -> guarded (not local === false)",
        baseUrl: "https://api.openai.com/v1",
        modelId: "gpt-5",
        expectProactiveMaxCompletionTokens: false,
      },
      {
        label: "local:false + non-OpenAI host + gpt-5 -> guarded",
        baseUrl: "http://127.0.0.1:18080/v1",
        local: false,
        modelId: "gpt-5",
        expectProactiveMaxCompletionTokens: false,
      },
    ];

    for (const tc of proactiveTests) {
      const seenBodies: Array<Record<string, unknown>> = [];
      const client = new MuseSessionModelClient({
        host: {
          startControlSession: async () => {
            throw new Error("not used");
          },
          subscribe: () => () => {},
        },
        models: { supervisor: tc.modelId, worker: tc.modelId, writer: tc.modelId },
        fallbackModelId: tc.modelId,
        directEndpoint: {
          baseUrl: tc.baseUrl,
          ...(tc.local !== undefined ? { local: tc.local } : {}),
          fetchImpl: async (_url, init) => {
            seenBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
            return new Response(
              JSON.stringify({
                choices: [{ message: { content: JSON.stringify({ research_brief: "Ok" }) } }],
              }),
              { status: 200 },
            );
          },
        },
      });
      await client.complete(modelRequest("brief", "Check", new AbortController().signal));
      assert.equal(seenBodies.length, 1, tc.label);
      assert.equal("max_completion_tokens" in seenBodies[0]!, tc.expectProactiveMaxCompletionTokens, tc.label);
      assert.equal("max_tokens" in seenBodies[0]!, !tc.expectProactiveMaxCompletionTokens, tc.label);
    }
  });

  it("forwards x-ancilla-gpu-ids in runVisualExecutor only for local endpoints with non-empty placement.gpuIds", async () => {
    const capturedHeaders: Array<{ url: string; gpuHeader: string | null }> = [];
    let isLocal = true;

    const srv = await startMockOpenAiHttpServer(async ({ path, headers }) => {
      const rawGpu = headers["x-ancilla-gpu-ids"];
      capturedHeaders.push({
        url: path,
        gpuHeader: typeof rawGpu === "string" ? rawGpu : Array.isArray(rawGpu) ? rawGpu.join(",") : null,
      });
      return {
        status: 200,
        body: { data: [{ b64_json: Buffer.from("png").toString("base64"), width: 512, height: 512 }] },
      };
    });

    try {
      const runner = new MultiProviderOrchestratorRunner({
        startSession: async () => {
          throw new Error("not used");
        },
        subscribe: () => () => {},
        getDirectOpenAiEndpoint: () => ({
          baseUrl: srv.baseUrl,
          apiKey: "mesh-tok",
          local: isLocal,
        }),
      });

      const bp = compileTeamBlueprint({
        orchestrator: { providerId: "api", accountId: "acct-vis", modelId: "gpt-6.2-astra" },
        executors: [{ providerId: "api", accountId: "acct-vis", modelId: "flux-dev", executionMode: "visual" }],
        catalog: [],
      });

      // 1. Local + non-empty gpuIds -> header forwarded
      isLocal = true;
      const resLocal = await runner.runExecutor({
        runId: "r-vis-1",
        wave: 1,
        dispatchId: "d-vis-1",
        executor: bp.executors[0]!,
        mode: "visual",
        workspaceAccess: "read-only",
        taskTitle: "Render diagram",
        prompt: "Render diagram",
        rawInstructions: "Render diagram",
        placement: { leaseId: "lease-1", hostId: "local", gpuIds: [0, 2] },
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      });
      assert.equal(resLocal.status, "completed");
      assert.equal(capturedHeaders[0]?.gpuHeader, "0,2");

      // 2. Non-local + non-empty gpuIds -> header NOT forwarded
      isLocal = false;
      const resRemote = await runner.runExecutor({
        runId: "r-vis-2",
        wave: 1,
        dispatchId: "d-vis-2",
        executor: bp.executors[0]!,
        mode: "visual",
        workspaceAccess: "read-only",
        taskTitle: "Render remote",
        prompt: "Render remote",
        rawInstructions: "Render remote",
        placement: { leaseId: "lease-2", hostId: "remote", gpuIds: [1] },
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      });
      assert.equal(resRemote.status, "completed");
      assert.equal(capturedHeaders[1]?.gpuHeader, null);

      // 3. Local + empty gpuIds -> header NOT forwarded
      isLocal = true;
      const resEmpty = await runner.runExecutor({
        runId: "r-vis-3",
        wave: 1,
        dispatchId: "d-vis-3",
        executor: bp.executors[0]!,
        mode: "visual",
        workspaceAccess: "read-only",
        taskTitle: "Render empty",
        prompt: "Render empty",
        rawInstructions: "Render empty",
        placement: { leaseId: "lease-3", hostId: "local", gpuIds: [] },
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      });
      assert.equal(resEmpty.status, "completed");
      assert.equal(capturedHeaders[2]?.gpuHeader, null);
    } finally {
      await srv.close();
    }
  });

  it("omits 'Running <tool>' placeholders from toolTrace while preserving them for onProgress and allowing completed overwrites at size 20", async () => {
    const subscribers = new Map<string, Set<(method: string, params: Record<string, unknown>) => void>>();
    const progressActivities: string[] = [];

    const emit = (sid: string, method: string, params: Record<string, unknown>) => {
      for (const h of subscribers.get(sid) ?? []) h(method, params);
    };

    const runner = new MultiProviderOrchestratorRunner({
      getDirectOpenAiEndpoint: () => null,
      subscribe: (sid, handler) => {
        const set = subscribers.get(sid) ?? new Set();
        set.add(handler);
        subscribers.set(sid, set);
        return () => set.delete(handler);
      },
      cleanupSession: () => {},
      startSession: async () => {
        const sid = "cli-trace-1";
        return {
          sessionId: sid,
          manager: {
            sendTurn: async () => {
              const turnId = "turn-trace-1";
              queueMicrotask(() => {
                emit(sid, "turn/started", { turnId });

                // Empty-args tool that starts and completes without output -> UI gets "Running web_search", toolTrace omits it
                emit(sid, "item/started", { item: { itemId: "t-empty", kind: "toolCall", tool: "web_search" } });
                emit(sid, "item/completed", { item: { itemId: "t-empty", kind: "toolCall", tool: "web_search" } });

                // Empty-args tool that starts with "Running shell" and completes with output -> toolTrace records "shell => ok 12 tests"
                emit(sid, "item/started", { item: { itemId: "t-out", kind: "toolCall", tool: "shell" } });
                emit(sid, "item/completed", {
                  item: { itemId: "t-out", kind: "toolCall", tool: "shell", output: "ok 12 tests" },
                });

                // Tool with subject starting with "Running " on start -> omitted until item/completed
                emit(sid, "item/started", {
                  item: { itemId: "t-run-subj", kind: "toolCall", tool: "web_search", args: JSON.stringify({ query: "Running tests" }) },
                });
                emit(sid, "item/completed", {
                  item: {
                    itemId: "t-run-subj",
                    kind: "toolCall",
                    tool: "web_search",
                    args: JSON.stringify({ query: "Running tests" }),
                    output: "2 matches",
                  },
                });

                // First item with clean subject started, then 17 more completed items fill toolTraceById to 20, then first item completes
                emit(sid, "item/started", {
                  item: { itemId: "t-first", kind: "toolCall", tool: "read_file", args: JSON.stringify({ path: "src/first.ts" }) },
                });
                // 20 empty-args started events must NOT fill or lock out toolTraceById
                for (let k = 0; k < 20; k += 1) {
                  emit(sid, "item/started", { item: { itemId: `t-pending-${k}`, kind: "toolCall", tool: "grep" } });
                }
                for (let i = 0; i < 17; i += 1) {
                  emit(sid, "item/completed", {
                    item: {
                      itemId: `t-fill-${i}`,
                      kind: "toolCall",
                      tool: "read_file",
                      args: JSON.stringify({ path: `src/f${i}.ts` }),
                      output: `ok ${i}`,
                    },
                  });
                }
                // Now toolTraceById has 20 entries (t-out, t-run-subj, t-first, t-fill-0..16); t-first completion must still overwrite!
                emit(sid, "item/completed", {
                  item: {
                    itemId: "t-first",
                    kind: "toolCall",
                    tool: "read_file",
                    args: JSON.stringify({ path: "src/first.ts" }),
                    output: "export const first = true;",
                  },
                });

                emit(sid, "item/completed", {
                  item: { itemId: "msg-final", kind: "agentMessage", text: "Done." },
                });
                emit(sid, "turn/completed", { turnId, terminal: "completed" });
              });
              return { turnId };
            },
            decideApproval: async () => {},
            cancelUserInput: async () => {},
            interruptTurn: async () => {},
            cancelTurn: async () => {},
          } as unknown as TurnSession["manager"],
        };
      },
    });

    const bp = compileTeamBlueprint({
      orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.2-astra" },
      executors: [{ providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" }],
      catalog: [],
    });

    const res = await runner.runExecutor({
      runId: "r-trace",
      wave: 1,
      dispatchId: "d-trace",
      executor: bp.executors[0]!,
      mode: "read-only",
      workspaceAccess: "read-only",
      taskTitle: "Inspect files",
      prompt: "Inspect files",
      rawInstructions: "Inspect files",
      timeoutMs: 10_000,
      signal: new AbortController().signal,
      onProgress: (u) => {
        if (u.activity) progressActivities.push(u.activity);
      },
    });

    assert.equal(res.status, "completed");
    assert.ok(progressActivities.includes("Running web_search"), "onProgress keeps 'Running <tool>' UI feedback");
    assert.ok(progressActivities.includes("Running shell"), "onProgress keeps 'Running shell' UI feedback");

    const trace = res.toolTrace ?? [];
    assert.equal(trace.length, 20);
    assert.equal(
      trace.some((entry) => entry.startsWith("Running ")),
      false,
      `toolTrace must never contain 'Running <tool>' placeholders: ${JSON.stringify(trace)}`,
    );
    assert.ok(trace.includes("shell => ok 12 tests"));
    assert.ok(trace.includes("web_search: Running tests => 2 matches"));
    assert.ok(trace.includes("read_file: src/first.ts => export const first = true;"));
  });

  it("parseMetricScoreFromOutput parses ANCILLA_METRIC_SCORE and pass-ratio fallback while keeping parseTestCountsFromOutput invariant", () => {
    const cases: Array<{
      label: string;
      output: string;
      expectedScore: number | null;
      expectedCounts: ReturnType<typeof parseTestCountsFromOutput>;
    }> = [
      {
        label: "explicit ANCILLA_METRIC_SCORE overrides pass ratio and strips ANSI codes",
        output: "\u001B[32mANCILLA_METRIC_SCORE = 0.875\u001B[0m\n# tests 12\n# pass 11\n# fail 1\n# skipped 0\n",
        expectedScore: 0.875,
        expectedCounts: { executedTests: 12, passedTests: 11, failedTests: 1, skippedTests: 0 },
      },
      {
        label: "multiple ANCILLA_METRIC_SCORE lines use latest finite value (including scientific notation)",
        output: "ANCILLA_METRIC_SCORE=0.40\nANCILLA_METRIC_SCORE=9.25e-1\n",
        expectedScore: 0.925,
        expectedCounts: { executedTests: null, passedTests: null, failedTests: null, skippedTests: null },
      },
      {
        label: "falls back to passedTests / executedTests when ANCILLA_METRIC_SCORE is absent",
        output: "test result: ok. 8 passed; 2 failed; 0 ignored;\n",
        expectedScore: 0.8,
        expectedCounts: { executedTests: 10, passedTests: 8, failedTests: 2, skippedTests: 0 },
      },
      {
        label: "returns null when neither metric token nor numeric test counts exist",
        output: "All checks completed with no numeric counts.\n",
        expectedScore: null,
        expectedCounts: { executedTests: null, passedTests: null, failedTests: null, skippedTests: null },
      },
    ];

    for (const tc of cases) {
      assert.deepEqual(parseTestCountsFromOutput(tc.output), tc.expectedCounts, `${tc.label}: counts invariance`);
      assert.equal(parseMetricScoreFromOutput(tc.output), tc.expectedScore, `${tc.label}: metric score`);
    }
  });
});
