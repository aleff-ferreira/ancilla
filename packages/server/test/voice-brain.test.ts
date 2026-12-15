import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { after, beforeEach, describe, it } from "node:test";
import { runBrainReadStep } from "../src/assistant/brain-step.js";
import { Executive, type ExecutiveHost } from "../src/assistant/executive.js";
import { MemoryStore } from "../src/assistant/store.js";
import { TaskStore } from "../src/assistant/tasks.js";
import { AnthropicProvider, CONTEXT_OVERFLOW_RE, extractInlineToolCalls, forgetToolModes, GoogleGenAiProvider, InlineToolCallFilter, OpenAiCompatibleProvider, parseContextLimitFromError, probeToolMode, repairToolCallArguments, ThinkTagFilter, withTextTools, withToolFallback, type BrainEvent, type BrainProvider, type BrainRequest } from "../src/voice/brain.js";
import { makeBrain, makeBrowseBrain, NO_BRAIN_CONTEXT } from "../src/voice/brains.js";
import { applySettingsPatch, DEFAULT_VOICE_SETTINGS, VoiceSettingsStore } from "../src/voice/settings.js";
import { prefixStableTalkerTools, TALKER_TOOL_NAMES } from "../src/voice/tool-router.js";

const PERF_BUDGET_FACTOR = process.env.CI || process.platform === "win32" ? 4 : 1;

/** An OpenAI-protocol server that answers as the handler says, and records what each request had in it. */
function server(handler: (seen: { tools: boolean; system: string }) => Response) {
  const asked: { tools: boolean; system: string }[] = [];
  const fetchImpl = (async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as { tools?: unknown[]; messages: { content: string }[] };
    const seen = { tools: Array.isArray(body.tools), system: body.messages[0]?.content ?? "" };
    asked.push(seen);
    return handler(seen);
  }) as unknown as typeof fetch;
  return { asked, fetchImpl };
}

const sse = (chunks: object[]): Response => new Response(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`, { status: 200 });
const says = (text: string): Response => sse([{ choices: [{ delta: { content: text }, finish_reason: null }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }]);
const callsPing = (): Response => sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "ping", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }]);
const refuses = (status: number, message: string): Response => new Response(JSON.stringify({ error: { message } }), { status });

const PING = { name: "ping", description: "d", parameters: { type: "object", properties: {} } };
const request = (withTools: boolean): BrainRequest => ({ messages: [{ role: "system", content: "You are a test." }, { role: "user", content: "hello" }], tools: withTools ? [PING] : [], signal: new AbortController().signal });

async function collect(brain: BrainProvider, req: BrainRequest): Promise<BrainEvent[]> {
  const events: BrainEvent[] = [];
  for await (const event of brain.stream(req)) events.push(event);
  return events;
}

const provider = (fetchImpl: typeof fetch, key: string) => withToolFallback(new OpenAiCompatibleProvider({ baseUrl: "http://models.test/v1", model: "m", fetchImpl }), { key });

describe("a model server that cannot take tools", () => {
  beforeEach(() => forgetToolModes());

  it("is given its tools through text, and is not asked the built-in way again", async () => {
    const { asked, fetchImpl } = server((seen) => (seen.tools ? refuses(400, "registry.ollama.ai/library/tiny does not support tools") : says("[[ping {}]]")));
    const brain = provider(fetchImpl, "a");
    const first = await collect(brain, request(true));
    assert.deepEqual(first.map((e) => e.type), ["tool", "done"]);
    const call = first[0];
    assert.equal(call?.type === "tool" ? call.call.name : null, "ping");
    assert.deepEqual(asked.map((a) => a.tools), [true, false]);
    assert.match(asked[1]?.system ?? "", /\[\[tool_name/, "the text convention is written into the system message");
    assert.equal(brain.toolMode(), "text");
    await collect(brain, request(true));
    assert.deepEqual(asked.map((a) => a.tools), [true, false, false], "what was learned is used: no second try of the built-in way");
  });

  it("is asked the built-in way again after a while, in case the server was set up since", async () => {
    let clock = 0;
    const { asked, fetchImpl } = server((seen) => (seen.tools ? refuses(400, "does not support tools") : says("[[ping {}]]")));
    const brain = withToolFallback(new OpenAiCompatibleProvider({ baseUrl: "http://models.test/v1", model: "m", fetchImpl }), { key: "ttl", now: () => clock });
    await collect(brain, request(true));
    clock += 11 * 60_000;
    assert.equal(brain.toolMode(), "native");
    await collect(brain, request(true));
    assert.deepEqual(asked.map((a) => a.tools), [true, false, true, false]);
  });

  it("is not mistaken for one when the error is about something else", async () => {
    const { asked, fetchImpl } = server(() => refuses(401, "invalid api key"));
    const brain = provider(fetchImpl, "b");
    const events = await collect(brain, request(true));
    assert.equal(events.length, 1);
    const error = events[0];
    assert.equal(error?.type, "error");
    assert.equal(error?.type === "error" ? error.code : "?", undefined);
    assert.equal(asked.length, 1, "no second request");
    assert.equal(brain.toolMode(), "native");
  });

  it("is never retried for a request that had no tools in it", async () => {
    const { asked, fetchImpl } = server(() => refuses(400, "does not support tools"));
    const events = await collect(provider(fetchImpl, "c"), request(false));
    assert.equal(events[0]?.type, "error");
    assert.equal(events[0]?.type === "error" ? events[0].code : "?", undefined);
    assert.equal(asked.length, 1);
  });

  it("is recognised by the ways servers say so, and only by those", async () => {
    const says4 = async (status: number, message: string): Promise<string | undefined> => {
      const { fetchImpl } = server(() => refuses(status, message));
      const events = await collect(new OpenAiCompatibleProvider({ baseUrl: "http://models.test/v1", model: "m", fetchImpl }), request(true));
      const error = events[0];
      return error?.type === "error" ? error.code : "not an error";
    };
    assert.equal(await says4(400, "registry.ollama.ai/library/x does not support tools"), "tools-unsupported");
    assert.equal(await says4(500, "tools param requires --jinja flag"), "tools-unsupported");
    assert.equal(await says4(400, '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set'), "tools-unsupported");
    assert.equal(await says4(404, "No endpoints found that support tool use"), "tools-unsupported");
    assert.equal(await says4(401, "does not support tools"), undefined, "a refused key is not a refusal of tools");
    assert.equal(await says4(429, "rate limit reached for tool calls"), undefined, "nor is a busy server");
    assert.equal(await says4(500, "out of memory"), undefined);
  });
});

describe("finding out how a model takes tools", () => {
  beforeEach(() => forgetToolModes());
  const signal = () => new AbortController().signal;

  it("says built in when the model calls the tool", async () => {
    const { fetchImpl } = server((seen) => (seen.tools ? callsPing() : says("no")));
    assert.equal(await probeToolMode(provider(fetchImpl, "p1"), signal()), "native");
  });

  it("tries text when the model ignores the built-in way, and keeps what works", async () => {
    const { fetchImpl } = server((seen) => (seen.tools ? says("I will not call it") : says("[[ping {}]]")));
    const brain = provider(fetchImpl, "p2");
    assert.equal(await probeToolMode(brain, signal()), "text");
    assert.equal(brain.toolMode(), "text", "the calls that follow use it");
  });

  it("says none when neither way works, and leaves things as they were", async () => {
    const { fetchImpl } = server(() => says("hello"));
    const brain = provider(fetchImpl, "p3");
    assert.equal(await probeToolMode(brain, signal()), "none");
    assert.equal(brain.toolMode(), "native");
  });
});

describe("stripping reasoning tags and strict OpenAI-compatible servers", () => {
  beforeEach(() => forgetToolModes());

  it("strips <think>...</think> blocks across chunk boundaries without delaying ordinary text", async () => {
    const filter = new ThinkTagFilter();
    assert.equal(filter.push("Hello "), "Hello ");
    assert.equal(filter.push("a < b and <thi"), "a < b and ");
    assert.equal(filter.push("nk>internal plan\nstep 1</th"), "");
    assert.equal(filter.push("ink>\n\nReal answer."), "Real answer.");
    assert.equal(filter.finish(), "");

    const chunks = [
      { choices: [{ delta: { content: "<thi" }, finish_reason: null }] },
      { choices: [{ delta: { content: "nk>chain of thought</thi" }, finish_reason: null }] },
      { choices: [{ delta: { content: "nk>\nSpoken reply." }, finish_reason: "stop" }] },
    ];
    const p = new OpenAiCompatibleProvider({ baseUrl: "http://local.test/v1", model: "qwen3:4b", local: true, fetchImpl: (async () => sse(chunks)) as unknown as typeof fetch });
    const events = await collect(p, request(false));
    const text = events.filter((e) => e.type === "text").map((e) => e.delta).join("");
    assert.equal(text, "Spoken reply.");
  });

  it("retries without stream_options when a strict OpenAI-compatible server rejects stream_options", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = (async (_url: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      if ("stream_options" in body) return refuses(400, "Unknown field: stream_options");
      return says("Works now.");
    }) as unknown as typeof fetch;

    const p = new OpenAiCompatibleProvider({ baseUrl: "http://strict-server.test/v1", model: "llama", local: true, fetchImpl });
    const first = await collect(p, request(false));
    assert.equal(first.filter((e) => e.type === "text").map((e) => e.delta).join(""), "Works now.");
    assert.equal(bodies.length, 2);
    assert.equal("stream_options" in (bodies[0] ?? {}), true);
    assert.equal("stream_options" in (bodies[1] ?? {}), false);

    await collect(p, request(false));
    assert.equal(bodies.length, 3, "remembered that this server rejects stream_options");
  });
});

describe("the native Messages API provider", () => {
  beforeEach(() => forgetToolModes());

  it("sends system, alternating user/assistant messages, tool_use/tool_result blocks and streams replies and tool calls", async () => {
    let seenUrl = "";
    let seenHeaders: Record<string, string> = {};
    let seenBody: Record<string, unknown> = {};
    const anthropicSse = [
      { type: "message_start", message: { usage: { input_tokens: 42, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "secret reasoning" } },
      { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Checking now." } },
      { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_1", name: "ping" } },
      { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"ok":' } },
      { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "true}" } },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 19 } },
    ];
    const fetchImpl = (async (url: unknown, init?: { headers?: Record<string, string>; body?: unknown }) => {
      seenUrl = String(url);
      seenHeaders = init?.headers ?? {};
      seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(anthropicSse.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { status: 200 });
    }) as unknown as typeof fetch;

    const p = new AnthropicProvider({ baseUrl: "https://api.messages.test/v1/", model: "sonnet-test", apiKey: "sk-ant-123", fetchImpl });
    const events = await collect(p, {
      messages: [
        { role: "system", content: "Be concise." },
        { role: "user", content: "Check status." },
        { role: "assistant", content: "One moment.", toolCalls: [{ id: "t0", name: "ping", arguments: "{}" }] },
        { role: "tool", toolCallId: "t0", name: "ping", content: "pong" },
        { role: "user", content: "Now again." },
      ],
      tools: [PING],
      signal: new AbortController().signal,
    });

    assert.equal(seenUrl, "https://api.messages.test/v1/messages");
    assert.equal(seenHeaders["x-api-key"], "sk-ant-123");
    assert.equal(seenHeaders["anthropic-version"], "2023-06-01");
    assert.equal(seenBody["system"], "Be concise.");
    const msgs = seenBody["messages"] as Array<{ role: string; content: unknown[] }>;
    assert.deepEqual(msgs.map((m) => m.role), ["user", "assistant", "user"], "tool result and user follow-up coalesce into one user turn");
    assert.equal(events.filter((e) => e.type === "text").map((e) => e.delta).join(""), "Checking now.", "thinking blocks are never emitted as text");
    const toolEvt = events.find((e) => e.type === "tool");
    assert.deepEqual(toolEvt, { type: "tool", call: { id: "toolu_1", name: "ping", arguments: '{"ok":true}' } });
    const usageEvt = events.find((e) => e.type === "usage");
    assert.deepEqual(usageEvt, { type: "usage", inputTokens: 42, outputTokens: 19 });
    assert.deepEqual(events[events.length - 1], { type: "done", reason: "tool" });
  });

  it("stores keys and builds brains for the Messages API setting", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ancilla-ant-settings-"));
    after(() => rm(dir, { recursive: true, force: true }));
    const store = new VoiceSettingsStore(dir);
    const patched = applySettingsPatch(DEFAULT_VOICE_SETTINGS, { brain: { kind: "anthropic", model: "sonnet-test", apiKeyEnv: "TEST_MSG_KEY" } });
    assert.equal(patched.brain.kind, "anthropic");
    store.update({ brain: { kind: "anthropic", baseUrl: "https://api.messages.test/v1", model: "sonnet-test", local: false }, apiKey: "msg-secret" });
    assert.equal(store.view().hasKey, true);
    assert.equal(store.keyFor(store.get().brain), "msg-secret");
    assert.equal(makeBrain(store.get(), NO_BRAIN_CONTEXT, { museHost: null, keyFor: (b) => store.keyFor(b) }).problem, null);
    assert.match(makeBrowseBrain(store.get(), { keyFor: () => null, museExec: null, log: () => undefined }).problem ?? "", /No key is set/);
  });
});

describe("provider-independent project read steps when Muse CLI is unreachable", () => {
  it("inspects project files with read-only tools and completes a task step without Muse", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ancilla-brain-step-"));
    after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, "README.md"), "# Atlas Service\nPort: 4321\n");

    let round = 0;
    const fakeBrain: BrainProvider = {
      id: "test:local",
      label: "Local Test",
      capabilities: { tools: true, speculative: true, local: true },
      async *stream() {
        round += 1;
        if (round === 1) {
          yield { type: "tool", call: { id: "c1", name: "read_file", arguments: JSON.stringify({ path: "README.md" }) } };
          yield { type: "done", reason: "tool" };
        } else {
          yield { type: "text", delta: "Atlas Service listens on port 4321." };
          yield { type: "done", reason: "stop" };
        }
      },
    };

    const direct = await runBrainReadStep({ brain: fakeBrain, root: dir, prompt: "What port does Atlas listen on?", signal: new AbortController().signal });
    assert.deepEqual(direct, { ok: true, answer: "Atlas Service listens on port 4321." });

    // Also verify Executive fallback when Muse is unavailable:
    const mem = MemoryStore.open(":memory:");
    after(() => mem.close());
    const tasks = new TaskStore(mem, () => 1000);
    const noMuseHost: ExecutiveHost = {
      now: () => 1000,
      projectKey: (cwd) => cwd,
      hostAvailable: async () => ({ ok: false, reason: "Muse is not installed" }),
      startSession: async () => {
        throw new Error("unreachable");
      },
      startTurn: async () => {
        throw new Error("unreachable");
      },
      interruptTurn: async () => undefined,
      turnState: async () => "absent",
      readProjectFile: async () => ({ exists: true, text: "# Atlas Service\nPort: 4321\n", size: 27 }),
      needsUser: () => false,
      watch: () => () => undefined,
      log: () => undefined,
    };
    round = 0;
    const exec = new Executive(tasks, noMuseHost, {
      profile: () => ({ ...mem.getProfile(), enabled: true }),
      memory: () => null,
      changed: () => undefined,
      fallbackRead: {
        available: () => ({ ok: true, label: "Local Test" }),
        run: ({ cwd, prompt, signal }) => runBrainReadStep({ brain: fakeBrain, root: cwd, prompt, signal }),
      },
    });
    const created = exec.create({
      title: "Check port",
      goal: "Find the Atlas port",
      goalId: null,
      cwd: dir,
      project: dir,
      account: null,
      allowWrites: false,
      maxTurns: 5,
      maxMinutes: 10,
      origin: "user",
      scheduleId: null,
      steps: [{ title: "Read README", prompt: "What port does Atlas listen on?", effect: "read", verifier: { type: "file_contains", path: "README.md", text: "4321" } }],
    });
    await exec.tick();
    await new Promise((r) => setTimeout(r, 60));
    const finished = tasks.require(created.id);
    assert.equal(finished.status, "completed");
    assert.match(finished.result, /4321/);
    exec.close();
  });
});

describe("M1 inference transport hardening: capability isolation, thinking/decoding, cloud parity, inline suppression, timeouts and retries", () => {
  beforeEach(() => forgetToolModes());

  it("isolates capability refusals per base|model key and clears all six sets in forgetToolModes", async () => {
    const seenByModel: Record<string, Array<Record<string, unknown>>> = {};
    const fetchImpl = (async (_url: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const m = String(body["model"]);
      (seenByModel[m] ??= []).push(body);
      if (m === "strict-model") {
        if ("chat_template_kwargs" in body) return refuses(400, "Unknown field: chat_template_kwargs");
        if ("reasoning_effort" in body) return refuses(400, "Unknown field: reasoning_effort");
        if ("stream_options" in body) return refuses(400, "Unknown field: stream_options");
        if ("max_tokens" in body) return refuses(400, "'max_tokens' is not supported");
        if ("temperature" in body) return refuses(400, "'temperature' does not support 0.2");
      }
      return says("ok");
    }) as unknown as typeof fetch;

    const strict = new OpenAiCompatibleProvider({
      baseUrl: "http://shared-gateway.test/v1",
      model: "strict-model",
      local: true,
      enableThinking: false,
      localReasoningEffort: "low",
      fetchImpl,
    });
    const evA = await collect(strict, { ...request(false), maxTokens: 64, temperature: 0.2 });
    assert.equal(evA.filter((e) => e.type === "text").map((e) => e.delta).join(""), "ok");

    const qwen = new OpenAiCompatibleProvider({
      baseUrl: "http://shared-gateway.test/v1",
      model: "qwen4",
      local: true,
      enableThinking: true,
      localReasoningEffort: "high",
      fetchImpl,
    });
    const evB = await collect(qwen, { ...request(false), maxTokens: 64, temperature: 0.2 });
    assert.equal(evB.filter((e) => e.type === "text").map((e) => e.delta).join(""), "ok");
    const qwenBody = seenByModel["qwen4"]?.[0] ?? {};
    assert.deepEqual(qwenBody["chat_template_kwargs"], { enable_thinking: true });
    assert.equal(qwenBody["reasoning_effort"], "high");
    assert.deepEqual(qwenBody["stream_options"], { include_usage: true });
    assert.equal(qwenBody["max_tokens"], 64);
    assert.equal(qwenBody["temperature"], 0.2);

    forgetToolModes();
    const countBefore = seenByModel["strict-model"]!.length;
    await collect(strict, { ...request(false), maxTokens: 64, temperature: 0.2 });
    assert.equal("chat_template_kwargs" in seenByModel["strict-model"]![countBefore]!, true);
    assert.equal("max_tokens" in seenByModel["strict-model"]![countBefore]!, true);
    assert.equal("temperature" in seenByModel["strict-model"]![countBefore]!, true);
  });

  it("handles tri-state thinking, decoding profiles, reasoning_content replay, and omits reasoning_effort=none locally", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_url: unknown, init?: { body?: unknown }) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return says("done");
    }) as unknown as typeof fetch;

    const p = new OpenAiCompatibleProvider({
      baseUrl: "http://local-qwen.test/v1",
      model: "qwen4",
      local: true,
      fetchImpl,
    });

    // 1. Auto (null / undefined): omits chat_template_kwargs & temperature, sends sampling params.
    await collect(p, {
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hmm", reasoningContent: "chain of thought", toolCalls: [{ id: "c1", name: "ping", arguments: "{}" }] },
        { role: "tool", toolCallId: "c1", name: "ping", content: "pong" },
      ],
      tools: [PING],
      signal: new AbortController().signal,
      enableThinking: null,
      topP: 0.95,
      topK: 20,
      minP: 0.05,
      presencePenalty: 1.1,
      repeatPenalty: 1.05,
      stop: ["<|end|>"],
    });
    assert.equal("chat_template_kwargs" in bodies[0]!, false);
    assert.equal("temperature" in bodies[0]!, false);
    assert.equal(bodies[0]!["top_p"], 0.95);
    assert.equal(bodies[0]!["top_k"], 20);
    assert.equal(bodies[0]!["min_p"], 0.05);
    assert.equal(bodies[0]!["presence_penalty"], 1.1);
    assert.equal(bodies[0]!["repeat_penalty"], 1.05);
    assert.deepEqual(bodies[0]!["stop"], ["<|end|>"]);
    const msgsWithoutPreserve = bodies[0]!["messages"] as Array<Record<string, unknown>>;
    assert.equal("reasoning_content" in msgsWithoutPreserve[1]!, false);

    // 2. Explicit "none" + preserveThinking: true -> enable_thinking: false, no reasoning_effort: "none", replays reasoning_content.
    await collect(p, {
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hmm", reasoningContent: "chain of thought", toolCalls: [{ id: "c1", name: "ping", arguments: "{}" }] },
        { role: "tool", toolCallId: "c1", name: "ping", content: "pong" },
      ],
      tools: [PING],
      signal: new AbortController().signal,
      localReasoningEffort: "none",
      preserveThinking: true,
    });
    assert.deepEqual(bodies[1]!["chat_template_kwargs"], { enable_thinking: false });
    assert.equal("reasoning_effort" in bodies[1]!, false);
    const msgsWithPreserve = bodies[1]!["messages"] as Array<Record<string, unknown>>;
    assert.equal(msgsWithPreserve[1]!["reasoning_content"], "chain of thought");
  });

  it("wires reasoning effort, cache breakpoints, and cached/reasoning tokens on OpenAI Responses, Anthropic, and Google Gemini", async () => {
    // 1. OpenAI Responses
    let respBody: Record<string, unknown> = {};
    const respProvider = new OpenAiCompatibleProvider({
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-5.3-codex",
      apiKey: "sk-test",
      fetchImpl: (async (_url: unknown, init?: { body?: unknown }) => {
        respBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return sse([
          { type: "response.output_text.delta", delta: "ok" },
          {
            type: "response.completed",
            response: {
              status: "completed",
              usage: {
                input_tokens: 120,
                output_tokens: 30,
                input_tokens_details: { cached_tokens: 80 },
                output_tokens_details: { reasoning_tokens: 12 },
              },
            },
          },
        ]);
      }) as unknown as typeof fetch,
    });
    const respEvents = await collect(respProvider, { ...request(false), reasoningEffort: "max" });
    assert.deepEqual(respBody["reasoning"], { effort: "xhigh" });
    assert.deepEqual(respEvents.find((e) => e.type === "usage"), {
      type: "usage",
      inputTokens: 120,
      outputTokens: 30,
      cachedTokens: 80,
      reasoningTokens: 12,
    });

    // 2. Anthropic thinking + history cache_control + cache token totals
    let antBody: Record<string, unknown> = {};
    const antProvider = new AnthropicProvider({
      baseUrl: "https://api.anthropic.com/v1",
      model: "claude-sonnet-4-6",
      apiKey: "sk-ant",
      fetchImpl: (async (_url: unknown, init?: { body?: unknown }) => {
        antBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return sse([
          { type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 200, cache_creation_input_tokens: 50, output_tokens: 1 } } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
          { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 9 } },
        ]);
      }) as unknown as typeof fetch,
    });
    const antEvents = await collect(antProvider, {
      messages: [
        { role: "user", content: "turn 1" },
        { role: "assistant", content: "reply 1" },
        { role: "user", content: "turn 2" },
      ],
      tools: [],
      signal: new AbortController().signal,
      maxTokens: 8192,
      reasoningEffort: "medium",
    });
    assert.deepEqual(antBody["thinking"], { type: "enabled", budget_tokens: 4096 });
    assert.equal("temperature" in antBody, false, "temperature must be omitted when Anthropic thinking is enabled");
    const antMsgs = antBody["messages"] as Array<{ content: Array<Record<string, unknown>> }>;
    assert.deepEqual(antMsgs[1]?.content[0]?.["cache_control"], { type: "ephemeral" });
    assert.deepEqual(antEvents.find((e) => e.type === "usage"), {
      type: "usage",
      inputTokens: 260,
      outputTokens: 9,
      cachedTokens: 200,
    });

    // 3. Google Gemini 2.5 + 3.x thinkingConfig + cached/thoughts usage
    const geminiBodies: Array<Record<string, unknown>> = [];
    const gem25 = new GoogleGenAiProvider({
      model: "gemini-2.5-pro",
      apiKey: "g-key",
      fetchImpl: (async (_url: unknown, init?: { body?: unknown }) => {
        geminiBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return sse([
          {
            candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 25, cachedContentTokenCount: 60, thoughtsTokenCount: 14 },
          },
        ]);
      }) as unknown as typeof fetch,
    });
    const gem25Events = await collect(gem25, { ...request(false), reasoningEffort: "high" });
    assert.deepEqual((geminiBodies[0]!["generationConfig"] as Record<string, unknown>)["thinkingConfig"], { thinkingBudget: 16384 });
    assert.deepEqual(gem25Events.find((e) => e.type === "usage"), {
      type: "usage",
      inputTokens: 100,
      outputTokens: 25,
      cachedTokens: 60,
      reasoningTokens: 14,
    });

    const gem3 = new GoogleGenAiProvider({
      model: "gemini-3-flash-preview",
      apiKey: "g-key",
      fetchImpl: (async (_url: unknown, init?: { body?: unknown }) => {
        geminiBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return sse([{ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] }]);
      }) as unknown as typeof fetch,
    });
    await collect(gem3, { ...request(false), reasoningEffort: "low" });
    assert.deepEqual((geminiBodies[1]!["generationConfig"] as Record<string, unknown>)["thinkingConfig"], { thinkingLevel: "low" });
  });

  it("suppresses chunk-split <tool_call>, bare <function=...>, and Gemma <|tool_call> from text deltas while recovering calls and flushing unknown/unclosed text", async () => {
    const readTool = { name: "read_file", description: "read", parameters: { type: "object", properties: { path: { type: "string" } } } };
    const editTool = { name: "edit_file", description: "edit", parameters: { type: "object", properties: {} } };

    // 1. Chunk-split Gemma tool call with <|"|> containing colons and commas
    const gemmaChunks = [
      { choices: [{ delta: { content: "Checking " }, finish_reason: null }] },
      { choices: [{ delta: { content: "now.\n<|tool" }, finish_reason: null }] },
      { choices: [{ delta: { content: "_call>call:edit_file{path:<|\"|>src/a:b, c.ts<|\"|>,line:12}<tool_call|>" }, finish_reason: "stop" }] },
    ];
    const pGemma = new OpenAiCompatibleProvider({
      baseUrl: "http://local-gemma.test/v1",
      model: "gemma",
      local: true,
      fetchImpl: (async () => sse(gemmaChunks)) as unknown as typeof fetch,
    });
    const gemmaEvents = await collect(pGemma, { messages: [{ role: "user", content: "edit" }], tools: [editTool], signal: new AbortController().signal });
    const gemmaText = gemmaEvents.filter((e) => e.type === "text").map((e) => e.delta).join("");
    assert.equal(gemmaText, "Checking now.\n");
    assert.doesNotMatch(gemmaText, /tool_call/);
    const gemmaCall = gemmaEvents.find((e) => e.type === "tool");
    assert.equal(gemmaCall?.type === "tool" ? gemmaCall.call.name : null, "edit_file");
    assert.deepEqual(JSON.parse(gemmaCall?.type === "tool" ? gemmaCall.call.arguments : "{}"), { path: "src/a:b, c.ts", line: 12 });
    assert.deepEqual(gemmaEvents.at(-1), { type: "done", reason: "tool" });

    // 2. Bare <function=...> across chunks + <think><tool_call>...</think> stays thought + unknown_tool flushes as text
    const mixedChunks = [
      { choices: [{ delta: { content: "<think><tool_call>{\"name\":\"read_file\",\"arguments\":{\"path\":\"secret\"}}</tool_call></think>" }, finish_reason: null }] },
      { choices: [{ delta: { content: "Visible <function=unknown_tool><parameter=x>1</parameter></function> and <func" }, finish_reason: null }] },
      { choices: [{ delta: { content: "tion=read_file><parameter=path>README.md</parameter></function>" }, finish_reason: "stop" }] },
    ];
    const pMixed = new OpenAiCompatibleProvider({
      baseUrl: "http://local-qwen.test/v1",
      model: "qwen4",
      local: true,
      fetchImpl: (async () => sse(mixedChunks)) as unknown as typeof fetch,
    });
    const mixedEvents = await collect(pMixed, { messages: [{ role: "user", content: "read" }], tools: [readTool], signal: new AbortController().signal });
    const mixedText = mixedEvents.filter((e) => e.type === "text").map((e) => e.delta).join("");
    const mixedThought = mixedEvents.filter((e) => e.type === "thought").map((e) => e.delta).join("");
    const mixedTools = mixedEvents.filter((e) => e.type === "tool");
    assert.match(mixedThought, /secret/);
    assert.match(mixedText, /unknown_tool/);
    assert.doesNotMatch(mixedText, /read_file/);
    assert.equal(mixedTools.length, 1);
    assert.equal(mixedTools[0]?.type === "tool" ? mixedTools[0].call.name : null, "read_file");
    assert.deepEqual(JSON.parse(mixedTools[0]?.type === "tool" ? mixedTools[0].call.arguments : "{}"), { path: "README.md" });

    // 3. Direct extractInlineToolCalls for compact <|call:NAME{...}|> and unclosed tag fallback during streaming
    const direct = extractInlineToolCalls('<|call:read_file{path:<|"|>pkg/a.ts<|"|>}|>', new Set(["read_file"]));
    assert.equal(direct.calls.length, 1);
    assert.equal(direct.cleanedText, "");
    assert.deepEqual(JSON.parse(direct.calls[0]!.arguments), { path: "pkg/a.ts" });

    const pUnclosed = new OpenAiCompatibleProvider({
      baseUrl: "http://local-unclosed.test/v1",
      model: "qwen4",
      local: true,
      fetchImpl: (async () =>
        sse([{ choices: [{ delta: { content: "Plain <tool_call>unclosed" }, finish_reason: "stop" }] }])) as unknown as typeof fetch,
    });
    const unclosedEvents = await collect(pUnclosed, { messages: [{ role: "user", content: "hi" }], tools: [readTool], signal: new AbortController().signal });
    assert.equal(unclosedEvents.filter((e) => e.type === "text").map((e) => e.delta).join(""), "Plain <tool_call>unclosed");
    assert.equal(unclosedEvents.filter((e) => e.type === "tool").length, 0);

    // 4. Gemma <|tool_call> closing delimiter search is string-aware for <|"|>...<|"|> and supports <|tool_call|>
    const writeTool = { name: "write_file", description: "write", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } } };
    const literalEndInline = '<|tool_call>call:write_file{path:<|"|>a.txt<|"|>,content:<|"|>hi <|end|> there<|"|>}<tool_call|>';
    const gemmaStrRes = extractInlineToolCalls(literalEndInline, new Set(["write_file"]));
    assert.equal(gemmaStrRes.cleanedText, "");
    assert.equal(gemmaStrRes.calls.length, 1);
    assert.equal(gemmaStrRes.calls[0]?.name, "write_file");
    assert.deepEqual(JSON.parse(gemmaStrRes.calls[0]?.arguments ?? "{}"), { path: "a.txt", content: "hi <|end|> there" });

    const gemmaPipeClose = '<|tool_call>call:write_file{path:<|"|>b.txt<|"|>,content:<|"|>with <|tool_call|> and <|end|><|"|>}<|tool_call|>';
    const pGemmaPipe = new OpenAiCompatibleProvider({
      baseUrl: "http://local-gemma-pipe.test/v1",
      model: "gemma",
      local: true,
      fetchImpl: (async () =>
        sse([
          { choices: [{ delta: { content: "Before\n" }, finish_reason: null }] },
          { choices: [{ delta: { content: gemmaPipeClose.slice(0, 40) }, finish_reason: null }] },
          { choices: [{ delta: { content: gemmaPipeClose.slice(40) }, finish_reason: "stop" }] },
        ])) as unknown as typeof fetch,
    });
    const gemmaPipeEv = await collect(pGemmaPipe, { messages: [{ role: "user", content: "write" }], tools: [writeTool], signal: new AbortController().signal });
    assert.equal(gemmaPipeEv.filter((e) => e.type === "text").map((e) => e.delta).join(""), "Before\n");
    const pipeCall = gemmaPipeEv.find((e) => e.type === "tool");
    assert.equal(pipeCall?.type === "tool" ? pipeCall.call.name : null, "write_file");
    assert.deepEqual(JSON.parse(pipeCall?.type === "tool" ? pipeCall.call.arguments : "{}"), {
      path: "b.txt",
      content: "with <|tool_call|> and <|end|>",
    });
  });

  it("maintains InlineToolCallFilter and extractInlineToolCalls parity across stray openers while preserving unknown-tool, prose, and unclosed invariants", () => {
    const known = new Set(["write_file", "read_file"]);
    const runStream = (input: string, chunkSize: number) => {
      const filter = new InlineToolCallFilter(known);
      let text = "";
      for (let i = 0; i < input.length; i += chunkSize) {
        text += filter.push(input.slice(i, i + chunkSize));
      }
      const fin = filter.finish();
      text += fin.text;
      return { text, calls: fin.calls };
    };

    const cases = [
      {
        label: "stray <|tool_call> before <|tool_call>call:write_file",
        input: 'Oops <|tool_call> not a call <|tool_call>call:write_file{path:<|"|>a.txt<|"|>,content:<|"|>hi<|"|>}<tool_call|>',
        expectedTrimmedText: "Oops <|tool_call> not a call",
        expectedName: "write_file",
        expectedArgs: { path: "a.txt", content: "hi" },
      },
      {
        label: "stray <|tool_call> before <tool_call> JSON",
        input: 'Oops <|tool_call> not a call <tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</tool_call>',
        expectedTrimmedText: "Oops <|tool_call> not a call",
        expectedName: "read_file",
        expectedArgs: { path: "a.ts" },
      },
      {
        label: "stray <|tool_call> with unclosed quote before <|tool_call>call:write_file",
        input: 'Oops <|tool_call> "unclosed quote <|tool_call>call:write_file{path:<|"|>a.txt<|"|>,content:<|"|>hi<|"|>}<tool_call|>',
        expectedTrimmedText: 'Oops <|tool_call> "unclosed quote',
        expectedName: "write_file",
        expectedArgs: { path: "a.txt", content: "hi" },
      },
      {
        label: "unclosed <tool_call> before <|tool_call>call:write_file",
        input: 'Oops <tool_call> unclosed <|tool_call>call:write_file{path:<|"|>a.txt<|"|>,content:<|"|>hi<|"|>}<tool_call|>',
        expectedTrimmedText: "Oops <tool_call> unclosed",
        expectedName: "write_file",
        expectedArgs: { path: "a.txt", content: "hi" },
      },
      {
        label: "stray <function= before <function=read_file>",
        input: "Oops <function= not a fn <function=read_file><parameter=path>a.ts</parameter></function>",
        expectedTrimmedText: "Oops <function= not a fn",
        expectedName: "read_file",
        expectedArgs: { path: "a.ts" },
      },
      {
        label: "stray <|call: before <|call:read_file",
        input: 'Oops <|call: not a call <|call:read_file{path:<|"|>a.ts<|"|>}|>',
        expectedTrimmedText: "Oops <|call: not a call",
        expectedName: "read_file",
        expectedArgs: { path: "a.ts" },
      },
    ];

    for (const tc of cases) {
      const direct = extractInlineToolCalls(tc.input, known);
      assert.equal(direct.calls.length, 1, `${tc.label} (direct call count)`);
      assert.equal(direct.calls[0]?.name, tc.expectedName, `${tc.label} (direct name)`);
      assert.deepEqual(JSON.parse(direct.calls[0]?.arguments ?? "{}"), tc.expectedArgs, `${tc.label} (direct args)`);
      assert.equal(direct.cleanedText, tc.expectedTrimmedText, `${tc.label} (direct text)`);

      for (const chunkSize of [1, 2, tc.input.length]) {
        const streamed = runStream(tc.input, chunkSize);
        assert.equal(streamed.calls.length, 1, `${tc.label} (chunk=${chunkSize} call count)`);
        assert.equal(streamed.calls[0]?.name, tc.expectedName, `${tc.label} (chunk=${chunkSize} name)`);
        assert.deepEqual(JSON.parse(streamed.calls[0]?.arguments ?? "{}"), tc.expectedArgs, `${tc.label} (chunk=${chunkSize} args)`);
        assert.equal(streamed.text.trim(), tc.expectedTrimmedText, `${tc.label} (chunk=${chunkSize} text)`);
      }
    }

    // Invariants preserved: unknown tools across all 4 formats, normal `<` prose, and unclosed trailing tags
    const invariantInputs = [
      '<tool_call>{"name":"unknown_tool","arguments":{"x":1}}</tool_call>',
      "<function=unknown_tool><parameter=x>1</parameter></function>",
      '<|tool_call>call:unknown_tool{x:<|"|>1<|"|>}<tool_call|>',
      '<|call:unknown_tool{x:<|"|>1<|"|>}|>',
      "Prose with a < b and <html> tags.",
      "Plain <tool_call>unclosed",
    ];
    for (const input of invariantInputs) {
      const direct = extractInlineToolCalls(input, known);
      assert.equal(direct.calls.length, 0, `direct should extract 0 calls for: ${input}`);
      assert.equal(direct.cleanedText, input, `direct should preserve text for: ${input}`);
      for (const chunkSize of [1, 2, input.length]) {
        const streamed = runStream(input, chunkSize);
        assert.equal(streamed.calls.length, 0, `stream(${chunkSize}) should extract 0 calls for: ${input}`);
        assert.equal(streamed.text, input, `stream(${chunkSize}) should preserve text for: ${input}`);
      }
    }
  });

  it("preserves visible prose and unparsed blocks in InlineToolCallFilter.push when unclosed openers span valid inline calls", () => {
    const known = new Set(["read_file", "search", "list_dir"]);
    const runStream = (input: string, chunkSize: number) => {
      const filter = new InlineToolCallFilter(known);
      let text = "";
      for (let i = 0; i < input.length; i += chunkSize) {
        text += filter.push(input.slice(i, i + chunkSize));
      }
      const fin = filter.finish();
      text += fin.text;
      return { text, calls: fin.calls };
    };

    const cases = [
      {
        label: "unclosed <tool_call> spanning Gemma <|tool_call> before hello and unknown <tool_call>",
        input: '<tool_call>unclosed <|tool_call>call:read_file{path:<|"|>a<|"|>}<tool_call|> hello <tool_call>{"name":"unknown","arguments":{}}</tool_call>',
        expectedNames: ["read_file"],
        mustContain: ["hello", '<tool_call>{"name":"unknown","arguments":{}}</tool_call>'],
      },
      {
        label: "unclosed <function=foo> spanning <tool_call> before hello and unknown <function=unknown>",
        input: '<function=foo>unclosed <tool_call>{"name":"read_file","arguments":{"path":"a"}}</tool_call> hello <function=unknown><parameter=x>1</parameter></function>',
        expectedNames: ["read_file"],
        mustContain: ["hello", "<function=unknown><parameter=x>1</parameter></function>"],
      },
      {
        label: "unclosed <tool_call> spanning <|call:search|> and <function=list_dir> before hello and trailing <tool_call>",
        input: '<tool_call>unclosed <|call:search{q:"c |> d"}|> <function=list_dir><parameter=dir>.</parameter></function> hello <tool_call>{"name":"read_file","arguments":{"path":"a"}}</tool_call> ',
        expectedNames: ["list_dir", "search"],
        mustContain: ["hello", '<tool_call>{"name":"read_file","arguments":{"path":"a"}}</tool_call>'],
      },
    ];

    for (const tc of cases) {
      const direct = extractInlineToolCalls(tc.input, known);
      assert.deepEqual(direct.calls.map((c) => c.name).sort(), [...tc.expectedNames].sort(), `${tc.label} (direct calls)`);
      for (const fragment of tc.mustContain) {
        assert.ok(direct.cleanedText.includes(fragment), `${tc.label} (direct missing ${fragment}): ${direct.cleanedText}`);
      }

      for (const chunkSize of [1, 2]) {
        const streamed = runStream(tc.input, chunkSize);
        assert.deepEqual(streamed.calls.map((c) => c.name).sort(), [...tc.expectedNames].sort(), `${tc.label} (chunk=${chunkSize} calls)`);
        for (const fragment of tc.mustContain) {
          assert.ok(streamed.text.includes(fragment), `${tc.label} (chunk=${chunkSize} missing ${fragment}): ${streamed.text}`);
        }
        assert.equal(streamed.text.trim(), direct.cleanedText, `${tc.label} (chunk=${chunkSize} cleanedText parity)`);
      }
    }
  });

  it("recovers nested XML <tool_call> after unclosed <function=...> and preserves separating spaces at mid-stream block boundaries", () => {
    const known = new Set(["read_file", "search", "list_dir"]);
    const runStream = (input: string, chunkSize: number) => {
      const filter = new InlineToolCallFilter(known);
      let text = "";
      for (let i = 0; i < input.length; i += chunkSize) {
        text += filter.push(input.slice(i, i + chunkSize));
      }
      const fin = filter.finish();
      text += fin.text;
      return { text, calls: fin.calls };
    };

    const callDropInput = "<function=foo>unclosed <tool_call><function=search><parameter=q>foo</parameter></function></tool_call>";
    const callDropDirect = extractInlineToolCalls(callDropInput, known);
    assert.deepEqual(
      callDropDirect.calls.map((c) => `${c.name}:${c.arguments}`),
      ['search:{"q":"foo"}'],
    );
    assert.equal(callDropDirect.cleanedText, "<function=foo>unclosed");

    const spaceDropInput = '<|call:bar hello <|tool_call>call:read_file{path:<|"|>a<|"|>}<|end|>world';
    const spaceDropDirect = extractInlineToolCalls(spaceDropInput, known);
    assert.deepEqual(
      spaceDropDirect.calls.map((c) => `${c.name}:${c.arguments}`),
      ['read_file:{"path":"a"}'],
    );
    assert.equal(spaceDropDirect.cleanedText, "<|call:bar hello world");

    const parityCases = [
      {
        label: "callDrop: unclosed <function=foo> before <tool_call><function=search>",
        input: callDropInput,
        exactText: null as string | null,
      },
      {
        label: "spaceDrop: unclosed <|call:bar before <|tool_call>...<|end|>world",
        input: spaceDropInput,
        exactText: "<|call:bar hello world",
      },
      {
        label: "unknown <|tool_call> spanning <function=search> across <|tool_call|>",
        input: "<|tool_call>call:unknown{x:1}<function=search><|tool_call|><parameter=q>foo</parameter></function>",
        exactText: null as string | null,
      },
      {
        label: "unclosed <|call:bar spanning <function=search> containing |>",
        input: "<|call:bar <function=search><parameter=q>a |> b</parameter></function>",
        exactText: null as string | null,
      },
      {
        label: "unclosed <function=foo> before <function=search> preserves extractInlineToolCalls empty-calls parity",
        input: "<function=foo>unclosed <function=search><parameter=q>foo</parameter></function>",
        exactText: "<function=foo>unclosed <function=search><parameter=q>foo</parameter></function>",
      },
      {
        label: "unknown <tool_call> with </tool_call> inside JSON string preserves empty-calls parity",
        input: '<tool_call>{"name":"unknown","arguments":{"q":"</tool_call>"}}</tool_call>',
        exactText: '<tool_call>{"name":"unknown","arguments":{"q":"</tool_call>"}}</tool_call>',
      },
      {
        label: 'repro_tool_call_gemma_str: unclosed <tool_call> before Gemma <|tool_call> with </tool_call> in <|"|>',
        input: '<tool_call>unclosed <|tool_call>call:read_file{q:<|"|>a</tool_call>b<|"|>}<tool_call|>',
        exactText: null as string | null,
      },
      {
        label: "repro_tool_call_json_str: unclosed <tool_call> before Gemma <|tool_call> with </tool_call> in JSON string",
        input: '<tool_call>unclosed <|tool_call>call:read_file{q:"a</tool_call>b"}<|end|>',
        exactText: null as string | null,
      },
      {
        label: 'repro_function_gemma_str: unclosed <function=foo> before Gemma <|tool_call> with </function> in <|"|>',
        input: '<function=foo>unclosed <|tool_call>call:search{q:<|"|></function><|"|>}<|end|>',
        exactText: null as string | null,
      },
      {
        label: 'repro_function_compact_call_gemma_str: unclosed <function=foo> before compact <|call: with </function> in <|"|>',
        input: '<function=foo>unclosed <|call:search{q:<|"|></function><|"|>}|>',
        exactText: null as string | null,
      },
      {
        label: "stray <|tool_call> before valid <|call: inside unclosed <tool_call>",
        input: '<tool_call>unclosed <|tool_call> stray <|call:read_file{q:<|"|>a</tool_call>b<|"|>}|> hello',
        exactText: null as string | null,
      },
      {
        label: "unclosed <function=foo> with nested <tool_call> and Gemma <|tool_call> containing </function>",
        input: '<function=foo>unclosed <|tool_call>call:search{q:<|"|><tool_call></function><|"|>}<tool_call|> ok',
        exactText: null as string | null,
      },
    ];

    for (const tc of parityCases) {
      const direct = extractInlineToolCalls(tc.input, known);
      const expectedCalls = direct.calls.map((c) => `${c.name}:${c.arguments}`).sort();
      for (const chunkSize of [1, 2, tc.input.length]) {
        const streamed = runStream(tc.input, chunkSize);
        assert.deepEqual(
          streamed.calls.map((c) => `${c.name}:${c.arguments}`).sort(),
          expectedCalls,
          `${tc.label} (chunk=${chunkSize} calls)`,
        );
        assert.equal(streamed.text.trim(), direct.cleanedText, `${tc.label} (chunk=${chunkSize} trimmed text)`);
        if (tc.exactText !== null) {
          assert.equal(streamed.text, tc.exactText, `${tc.label} (chunk=${chunkSize} exact text)`);
        }
      }
    }

    // 5,000-input randomized parity fuzz check (including </tool_call> and </function> inside Gemma string args)
    let rng = 0x5eed1234;
    const nextInt = (max: number): number => {
      rng = (rng ^ (rng << 13)) >>> 0;
      rng = (rng ^ (rng >>> 17)) >>> 0;
      rng = (rng ^ (rng << 5)) >>> 0;
      return rng % max;
    };
    const pick = <T>(arr: readonly T[]): T => arr[nextInt(arr.length)]!;
    const fragments = [
      "hello ",
      "world ",
      "a < b ",
      "<tool_call>unclosed ",
      "<function=foo>unclosed ",
      "<|tool_call> stray ",
      "<|call:bar ",
      '<tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</tool_call>',
      '<tool_call>{"name":"unknown","arguments":{"q":"</tool_call>"}}</tool_call>',
      '<tool_call><function=search><parameter=q>foo</parameter></function></tool_call>',
      "<function=list_dir><parameter=dir>.</parameter></function>",
      "<function=unknown><parameter=x>1</parameter></function>",
      '<|tool_call>call:read_file{q:<|"|>a</tool_call>b<|"|>}<tool_call|>',
      '<|tool_call>call:read_file{q:"a</tool_call>b"}<|end|>',
      '<|tool_call>call:search{q:<|"|></function><|"|>}<|tool_call|>',
      '<|tool_call>call:search{q:"</function>"}<|end|>',
      '<|call:search{q:<|"|></function><|"|>}|>',
      '<|call:read_file{q:"</tool_call>"}|>',
      '<|tool_call>call:unknown{q:<|"|></tool_call></function><|"|>}<tool_call|>',
      '<|call:unknown{q:"</function>"}|>',
    ] as const;

    for (let i = 0; i < 5000; i += 1) {
      const partCount = 2 + nextInt(4);
      let input = "";
      for (let p = 0; p < partCount; p += 1) {
        input += pick(fragments);
      }
      const direct = extractInlineToolCalls(input, known);
      const expectedCalls = direct.calls.map((c) => `${c.name}:${c.arguments}`).sort();
      for (const chunkSize of [1, 2]) {
        const streamed = runStream(input, chunkSize);
        assert.deepEqual(
          streamed.calls.map((c) => `${c.name}:${c.arguments}`).sort(),
          expectedCalls,
          `fuzz #${i} call mismatch at chunkSize=${chunkSize} for: ${input}`,
        );
        const normalizedText = direct.calls.length === 0 ? streamed.text : streamed.text.replace(/\n{3,}/g, "\n\n").trim();
        assert.equal(
          normalizedText,
          direct.cleanedText,
          `fuzz #${i} text mismatch at chunkSize=${chunkSize} for: ${input}`,
        );
      }
    }

    // Plain closed unknown <function=unknown> with no nested opening tag flushes immediately on push()
    const unknownFilter = new InlineToolCallFilter(known);
    const unknownXml = "<function=unknown><parameter=x>1</parameter></function>";
    const flushed = unknownFilter.push(unknownXml);
    const finished = unknownFilter.finish();
    assert.equal(flushed, unknownXml);
    assert.equal(finished.text, "");
    assert.equal(finished.calls.length, 0);

    // Default extractInlineToolCalls still trims for batch callers, while { trim: false } preserves whitespace
    const padded = '  <|tool_call>call:read_file{path:<|"|>a<|"|>}<|end|>  ';
    assert.equal(extractInlineToolCalls(padded, known).cleanedText, "");
    assert.equal(extractInlineToolCalls(padded, known, undefined, { trim: false }).cleanedText, "    ");
  });

  it("maintains appearance-order parity when tool arguments contain inline openers and scales linearly on 64 KiB streams", () => {
    const known = new Set(["read_file", "search", "list_dir", "write_file"]);
    const runStream = (input: string, chunkSize: number) => {
      const filter = new InlineToolCallFilter(known);
      let text = "";
      for (let i = 0; i < input.length; i += chunkSize) {
        text += filter.push(input.slice(i, i + chunkSize));
      }
      const fin = filter.finish();
      text += fin.text;
      return { text, calls: fin.calls };
    };

    const nestedOpenerCases = [
      {
        label: "B1: XML <function=read_file> with <|tool_call>call:search{} inside parameter before second Gemma call",
        input: '<function=read_file><parameter=q><|tool_call>call:search{}</parameter></function><|tool_call>call:search{q:<|"|></function><|"|>}<|end|>hello',
        expectedCalls: ['read_file:{"q":"<|tool_call>call:search{}"}', 'search:{"q":"</function>"}'],
        expectedTrimmed: "hello",
      },
      {
        label: "B2: <tool_call> JSON with unclosed <|call:foo inside string closes at </tool_call> before 66 KB prose",
        input: '<tool_call>{"name":"read_file","arguments":{"q":"<|call:foo"}}</tool_call> ' + "x".repeat(66000),
        expectedCalls: ['read_file:{"q":"<|call:foo"}'],
        expectedTrimmed: "x".repeat(66000),
      },
      {
        label: "B3: <|call:read_file with <tool_call> in JSON string followed by <tool_call> search in appearance order",
        input: '<|call:read_file{q:"<tool_call>hi"}|><tool_call>{"name":"search","arguments":{"p":"a"}}</tool_call>',
        expectedCalls: ['read_file:{"q":"<tool_call>hi"}', 'search:{"p":"a"}'],
        expectedTrimmed: "",
      },
      {
        label: "Reviewer Finding 2: unclosed <tool_call> skipping nested <function=search> containing </tool_call>",
        input: "<tool_call>unclosed <function=search><parameter=q>a</tool_call>b</parameter></function>",
        expectedCalls: ['search:{"q":"a</tool_call>b"}'],
        expectedTrimmed: "<tool_call>unclosed",
      },
      {
        label: "unclosed <|tool_call> does not close on subsequent valid <|tool_call>call:... opener",
        input: '<|tool_call>call:foo <|"|>hi<|"|><|tool_call>call:read_file{path:<|"|>a<|"|>}<|end|>',
        expectedCalls: ['read_file:{"path":"a"}'],
        expectedTrimmed: '<|tool_call>call:foo <|"|>hi<|"|>',
      },
    ];

    for (const tc of nestedOpenerCases) {
      const direct = extractInlineToolCalls(tc.input, known);
      assert.deepEqual(
        direct.calls.map((c) => `${c.name}:${c.arguments}`),
        tc.expectedCalls,
        `${tc.label} (direct calls)`,
      );
      assert.equal(direct.cleanedText, tc.expectedTrimmed, `${tc.label} (direct text)`);

      const chunkSizes = tc.input.length > 1000 ? [4096, tc.input.length] : [1, 2, tc.input.length];
      for (const cs of chunkSizes) {
        const streamed = runStream(tc.input, cs);
        assert.deepEqual(
          streamed.calls.map((c) => `${c.name}:${c.arguments}`),
          tc.expectedCalls,
          `${tc.label} (cs=${cs} calls)`,
        );
        assert.equal(
          streamed.text.replace(/\n{3,}/g, "\n\n").trim(),
          tc.expectedTrimmed,
          `${tc.label} (cs=${cs} text)`,
        );
      }
    }

    // 5,000-input adversarial fuzz including inline openers inside valid tool arguments
    let rng = 0xdeadbeef;
    const nextInt = (max: number): number => {
      rng = (rng ^ (rng << 13)) >>> 0;
      rng = (rng ^ (rng >>> 17)) >>> 0;
      rng = (rng ^ (rng << 5)) >>> 0;
      return rng % max;
    };
    const pick = <T>(arr: readonly T[]): T => arr[nextInt(arr.length)]!;
    const argOpenersFragments = [
      "hello ",
      "world ",
      "a < b ",
      "<tool_call>unclosed ",
      "<function=foo>unclosed ",
      "<|tool_call> stray ",
      "<|call:bar ",
      '<tool_call>{"name":"read_file","arguments":{"q":"<|call:foo"}}</tool_call>',
      '<tool_call>{"name":"read_file","arguments":{"q":"<|tool_call>call:search{}"}}</tool_call>',
      '<tool_call>{"name":"unknown","arguments":{"q":"<|call:read_file{}|>"}}</tool_call>',
      "<function=read_file><parameter=q><|tool_call>call:search{}</parameter></function>",
      "<function=search><parameter=q>a</tool_call>b</parameter></function>",
      "<function=unknown><parameter=q><|call:read_file{}|></parameter></function>",
      '<|tool_call>call:search{q:<|"|></function><tool_call><|"|>}<|end|>',
      '<|tool_call>call:read_file{q:"<tool_call><function=x>"}<tool_call|>',
      '<|call:read_file{q:"<tool_call>hi"}|>',
      '<|call:search{q:<|"|></function><|"|>}|>',
      '<|tool_call>call:unknown{q:<|"|></tool_call></function><|"|>}<tool_call|>',
    ] as const;

    for (let i = 0; i < 5000; i += 1) {
      const partCount = 2 + nextInt(4);
      let input = "";
      for (let p = 0; p < partCount; p += 1) {
        input += pick(argOpenersFragments);
      }
      const direct = extractInlineToolCalls(input, known);
      const expectedCalls = direct.calls.map((c) => `${c.name}:${c.arguments}`);
      for (const cs of [1, 2]) {
        const streamed = runStream(input, cs);
        assert.deepEqual(
          streamed.calls.map((c) => `${c.name}:${c.arguments}`),
          expectedCalls,
          `arg-opener fuzz #${i} call mismatch at cs=${cs} for: ${input}`,
        );
        const normalizedText = direct.calls.length === 0 ? streamed.text : streamed.text.replace(/\n{3,}/g, "\n\n").trim();
        assert.equal(
          normalizedText,
          direct.cleanedText,
          `arg-opener fuzz #${i} text mismatch at cs=${cs} for: ${input}`,
        );
      }
    }

    // Wall-clock linear O(N) performance assertions (< 250ms each at chunkSize=1 and 4 across 23-70 KiB pathological streams)
    const pathologicalInputs = [
      { label: "unclosed_compact_plain", input: "<|call:foo " + "a".repeat(65536) },
      { label: "repeated_compact_openers", input: "<|call:foo ".repeat(6500) },
      { label: "unclosed_compact_json_str", input: '<|call:foo{"q":"' + "a".repeat(65536) },
      { label: "unclosed_gemma_nested_tc", input: "<|tool_call>call:a " + "<tool_call></tool_call>".repeat(1000) },
      {
        label: "nested_gemma_in_tc_with_str",
        input: "<tool_call>" + '<|tool_call>call:read_file{q:<|"|>a<|"|>}<|end|>'.repeat(200) + '<|call:foo "</tool_call>' + "a".repeat(50000),
      },
    ];

    for (const { label, input } of pathologicalInputs) {
      for (const cs of [1, 4]) {
        const filter = new InlineToolCallFilter(known);
        const t0 = performance.now();
        for (let i = 0; i < input.length; i += cs) {
          filter.push(input.slice(i, i + cs));
        }
        filter.finish();
        const elapsedMs = performance.now() - t0;
        assert.ok(elapsedMs < 250 * PERF_BUDGET_FACTOR, `${label} (len=${input.length}, cs=${cs}) took ${elapsedMs.toFixed(1)}ms`);
      }
    }
  });

  it("enforces O(N) performance (<250ms) and exact parity across multi-depth patterns, >64KiB overflow, deep invalid nesting, UTF-8, and delayed-close streaming", () => {
    const known = new Set(["read_file", "search", "list_dir", "write_file"]);
    const runStream = (input: string, chunkSize: number) => {
      const filter = new InlineToolCallFilter(known);
      let text = "";
      for (let i = 0; i < input.length; i += chunkSize) {
        text += filter.push(input.slice(i, i + chunkSize));
      }
      const fin = filter.finish();
      text += fin.text;
      return { text, calls: fin.calls };
    };

    const matrixCases: Array<{ label: string; input: string }> = [
      { label: "pattern_a_gemma_openers_57k", input: "<|tool_call>call:a ".repeat(3000) },
      { label: "pattern_a_gemma_openers_66k", input: "<|tool_call>call:a ".repeat(3500) },
      { label: "gemma_overflow_72k", input: "<|tool_call>call:a ".repeat(3800) },
      {
        label: "gemma_overflow_85k_trailing_call",
        input: "<|tool_call>call:a ".repeat(4500) + '<|tool_call>call:read_file{path:<|"|>a<|"|>}<|end|>',
      },
      { label: "gemma_overflow_130k", input: "<|tool_call>call:a ".repeat(6850) },
      { label: "alternating_gemma_56k_quoted_pipe_gt", input: '<|tool_call>call:a <|call:b '.repeat(2000) + ' "|>' },
      { label: "alternating_gemma_overflow_84k", input: '<|tool_call>call:a <|call:b '.repeat(3000) + ' "|>' },
      {
        label: "pattern_b_json_prefix_fn_66k",
        input: '<tool_call>{"a":1} <function=a>x '.repeat(2000) + "</function></tool_call>",
      },
      {
        label: "pattern_b2_unclosed_brace_fn_66k",
        input: '<tool_call>{"a": <function=a>x '.repeat(2000) + "}</function></tool_call>",
      },
      {
        label: "pattern_b3_balanced_brace_fn_66k",
        input: '<tool_call>{"a": <function=a>x '.repeat(2000) + "}".repeat(2000) + "</function></tool_call>",
      },
      { label: "pattern_c_xml_fn_65k", input: "<tool_call>x <function=a>x ".repeat(2400) + "</function></tool_call>" },
      { label: "pattern_c_overflow_81k", input: "<tool_call>x <function=a>x ".repeat(3000) + "</function></tool_call>" },
      { label: "overflow_single_tc_80k", input: "<tool_call>x ".repeat(6200) },
      { label: "overflow_single_fn_84k", input: "<function=a>x ".repeat(6000) },
      { label: "overflow_compact_with_gt_84k", input: "<|call:foo > ".repeat(6500) },
      {
        label: "overflow_tc_before_fn_74k",
        input: "<tool_call>x ".repeat(3000) + "<function=a>x ".repeat(2500) + "</tool_call>",
      },
      {
        label: "skipped_opener_overflow_90k",
        input: "<tool_call><tool_call>x <function=a>x ".repeat(2500) + "</function></tool_call>",
      },
      { label: "closed_invalid_gemma_nested_65k", input: "<|tool_call>call:a ".repeat(2500) + "<|end|>".repeat(2500) },
      { label: "closed_invalid_gemma_brace_65k", input: "<|tool_call>call:a{bad ".repeat(2000) + "<|end|>".repeat(2000) },
      {
        label: "closed_invalid_gemma_with_valid_inner",
        input: '<|tool_call>call:a <|tool_call>call:read_file{path:<|"|>x<|"|>}<|end|><|end|>',
      },
      { label: "string_lgt_wakeup_60k", input: '<|tool_call>call:a {"q":"' + "l>".repeat(30000) },
    ];

    for (const { label, input } of matrixCases) {
      const t0 = performance.now();
      const direct = extractInlineToolCalls(input, known);
      const directMs = performance.now() - t0;
      assert.ok(directMs < 250 * PERF_BUDGET_FACTOR, `${label} direct (len=${input.length}) took ${directMs.toFixed(1)}ms`);

      const expectedCalls = direct.calls.map((c) => `${c.name}:${c.arguments}`);
      for (const cs of [1, 4, 4096]) {
        const t1 = performance.now();
        const streamed = runStream(input, cs);
        const filterMs = performance.now() - t1;
        assert.ok(filterMs < 250 * PERF_BUDGET_FACTOR, `${label} filter cs=${cs} (len=${input.length}) took ${filterMs.toFixed(1)}ms`);
        assert.deepEqual(
          streamed.calls.map((c) => `${c.name}:${c.arguments}`),
          expectedCalls,
          `${label} calls mismatch at cs=${cs}`,
        );
        const normalizedText =
          direct.calls.length === 0 ? streamed.text : streamed.text.replace(/\n{3,}/g, "\n\n").trim();
        assert.equal(normalizedText, direct.cleanedText, `${label} text mismatch at cs=${cs}`);
      }
    }

    // Deeply nested closed-invalid <|tool_call> (15,000 levels) must unwrap iteratively without V8 stack overflow
    const deepNested = "<|tool_call>call:a ".repeat(15000) + "<|end|>".repeat(15000);
    const tDeep0 = performance.now();
    const deepDirect = extractInlineToolCalls(deepNested, known);
    const deepDirectMs = performance.now() - tDeep0;
    assert.ok(deepDirectMs < 250 * PERF_BUDGET_FACTOR, `deepNested direct took ${deepDirectMs.toFixed(1)}ms`);
    assert.equal(deepDirect.calls.length, 0);
    assert.equal(deepDirect.cleanedText, deepNested);
    const deepStreamed = runStream(deepNested, 4096);
    assert.equal(deepStreamed.calls.length, 0);
    assert.equal(deepStreamed.text, deepNested);

    // UTF-8 / surrogate / case-expansion parity across arbitrary chunk sizes
    const utf8Inputs = [
      'Prefix \u0130\u212a\u00df\u03a3 \u{1F680} <|tool_call>call:read_file{path:<|"|>\u0130stanbul/\u{1F680}.ts<|"|>}<|end|> suffix',
      '<TOOL_CALL>{"name":"read_file","arguments":{"path":"\u0130/\u212a/\u{1F680}"}}</TOOL_CALL> <FUNCTION=search><PARAMETER=q>\u00df\u03a3</PARAMETER></FUNCTION>',
      '<|CALL:write_file{path:<|"|>a\u0130b<|"|>,content:<|"|>\u{1F680}<|"|>}|> tail',
    ];
    for (const input of utf8Inputs) {
      const direct = extractInlineToolCalls(input, known);
      const expectedCalls = direct.calls.map((c) => `${c.name}:${c.arguments}`);
      for (const cs of [1, 2, 3, 4, 4096]) {
        const streamed = runStream(input, cs);
        assert.deepEqual(
          streamed.calls.map((c) => `${c.name}:${c.arguments}`),
          expectedCalls,
          `utf8 calls mismatch at cs=${cs}`,
        );
        assert.equal(
          streamed.text.replace(/\n{3,}/g, "\n\n").trim(),
          direct.cleanedText,
          `utf8 text mismatch at cs=${cs}`,
        );
      }
    }

    // Delayed-close streaming soundness (< 65_536 and > 65_536): earlier unclosed chunks must never prevent closing later
    for (const repeatCount of [3400, 4500]) {
      const prefix = "<|tool_call>call:a ".repeat(repeatCount);
      const trailingCall = '<|tool_call>call:read_file{path:<|"|>ok<|"|>}<|end|>';
      const fullInput = prefix + trailingCall;
      const direct = extractInlineToolCalls(fullInput, known);
      assert.equal(direct.calls.length, 1);
      assert.equal(direct.calls[0]?.name, "read_file");

      for (const cs of [1, 4, 4096]) {
        const filter = new InlineToolCallFilter(known);
        const t0 = performance.now();
        let out = "";
        for (let i = 0; i < prefix.length; i += cs) {
          out += filter.push(prefix.slice(i, i + cs));
        }
        for (let i = 0; i < trailingCall.length; i += cs) {
          out += filter.push(trailingCall.slice(i, i + cs));
        }
        const fin = filter.finish();
        out += fin.text;
        const elapsedMs = performance.now() - t0;
        assert.ok(elapsedMs < 250 * PERF_BUDGET_FACTOR, `delayed-close (n=${repeatCount}, cs=${cs}) took ${elapsedMs.toFixed(1)}ms`);
        assert.deepEqual(
          fin.calls.map((c) => `${c.name}:${c.arguments}`),
          ['read_file:{"path":"ok"}'],
          `delayed-close missing read_file (n=${repeatCount}, cs=${cs})`,
        );
        assert.equal(
          out.replace(/\n{3,}/g, "\n\n").trim(),
          direct.cleanedText,
          `delayed-close text parity (n=${repeatCount}, cs=${cs})`,
        );
      }
    }
  });

  it("enforces O(N) <|call: scanning, savedTails/closedSpans overflow parity, immediate inJsonStr flush, and escaped-quote tail fast path", () => {
    const known = new Set(["read_file", "search", "list_dir", "write_file"]);
    const runStream = (input: string, chunkSize: number) => {
      const filter = new InlineToolCallFilter(known);
      let text = "";
      for (let i = 0; i < input.length; i += chunkSize) {
        text += filter.push(input.slice(i, i + chunkSize));
      }
      const fin = filter.finish();
      text += fin.text;
      return { text, calls: fin.calls };
    };

    // 1. Bug #1 <|call: O(N^2) variants & closed-invalid <|call: (< 250ms across direct and cs = 1, 4, 10, 4096)
    const callCases: Array<{ label: string; input: string; expectedCallCount: number }> = [
      {
        label: "v1_call_quoted_pipe_66k",
        input: "<|call:a ".repeat(4000) + '"|>' + "x".repeat(30000),
        expectedCallCount: 0,
      },
      {
        label: "v1_call_quoted_pipe_132k",
        input: "<|call:a ".repeat(8000) + '"|>' + "x".repeat(60000),
        expectedCallCount: 0,
      },
      {
        label: "v2_call_gemma_str_pipe_66k",
        input: "<|call:a ".repeat(4000) + '<|"|>|>' + "x".repeat(30000),
        expectedCallCount: 0,
      },
      {
        label: "gemma_tc_nested_call_quoted_pipe_65k",
        input: "<|tool_call>call:a ".repeat(100) + "<|call:b ".repeat(3500) + '"|>' + "x".repeat(30000),
        expectedCallCount: 0,
      },
      {
        label: "v6_tc_wrap_call_65k",
        input: "<tool_call>" + "<|call:a ".repeat(4000) + '"|>' + "x".repeat(25000) + "</tool_call>",
        expectedCallCount: 0,
      },
      {
        label: "v7_closed_invalid_gemma_wrap_call_65k",
        input: "<|tool_call>call:x " + "<|call:a ".repeat(4000) + '"|>' + "x".repeat(25000) + "<|end|>",
        expectedCallCount: 0,
      },
      {
        label: "v8_closed_invalid_call_trailing_valid_overflow",
        input: "<|call:a ".repeat(5100) + '"|>' + "x".repeat(25000) + '"|> <|call:read_file{path:<|"|>ok<|"|>}|>',
        expectedCallCount: 1,
      },
      {
        label: "overflow_call_7000_mid_quoted_pipe_call_7000",
        input: "<|call:a ".repeat(7000) + '"|>' + "<|call:a ".repeat(7000),
        expectedCallCount: 0,
      },
      {
        label: "interleaved_parity_track_overflow",
        input: '<|call:a "<|call:b" '.repeat(4000) + '"|>' + "x".repeat(30000),
        expectedCallCount: 0,
      },
      {
        label: "string_lt_heavy_call",
        input: '<|call:a "' + "<".repeat(60000),
        expectedCallCount: 0,
      },
      {
        label: "string_backslash_heavy_call",
        input: '<|call:a "' + "\\x".repeat(30000),
        expectedCallCount: 0,
      },
    ];

    for (const { label, input, expectedCallCount } of callCases) {
      const t0 = performance.now();
      const direct = extractInlineToolCalls(input, known);
      const directMs = performance.now() - t0;
      assert.ok(directMs < 250 * PERF_BUDGET_FACTOR, `${label} direct took ${directMs.toFixed(1)}ms`);
      assert.equal(direct.calls.length, expectedCallCount, `${label} direct call count`);
      const expectedCalls = direct.calls.map((c) => `${c.name}:${c.arguments}`);
      for (const cs of [1, 4, 10, 4096]) {
        const t1 = performance.now();
        const streamed = runStream(input, cs);
        const filterMs = performance.now() - t1;
        assert.ok(filterMs < 250 * PERF_BUDGET_FACTOR, `${label} cs=${cs} took ${filterMs.toFixed(1)}ms`);
        assert.deepEqual(
          streamed.calls.map((c) => `${c.name}:${c.arguments}`),
          expectedCalls,
          `${label} calls mismatch at cs=${cs}`,
        );
        const normalizedText =
          direct.calls.length === 0 ? streamed.text : streamed.text.replace(/\n{3,}/g, "\n\n").trim();
        assert.equal(normalizedText, direct.cleanedText, `${label} text mismatch at cs=${cs}`);
      }
    }

    // 2. Bug #2 savedTails / hadSkippedOpenBeforeChild parity & deterministic >65_536 overflow fuzz
    const minRepro2 =
      "<tool_call>x ".repeat(5100) +
      '<tool_call>{"name":"read_file","arguments":{"path":"ok"}} <function=a></tool_call>' +
      " <|call:x </function><function=b>|>";
    const minRepro2Fn =
      "<function=x> ".repeat(5100) +
      "<function=read_file><parameter=path><tool_call></parameter></function>" +
      " <|call:x </tool_call><function=b>|>";

    for (const [label, input, expected] of [
      ["bug2_tc_savedTailAnchor", minRepro2, ['read_file:{"path":"ok"}']],
      ["bug2_fn_savedTailAnchor", minRepro2Fn, ['read_file:{"path":"<tool_call>"}']],
    ] as const) {
      const direct = extractInlineToolCalls(input, known);
      assert.deepEqual(
        direct.calls.map((c) => `${c.name}:${c.arguments}`),
        expected,
        `${label} direct calls`,
      );
      for (const cs of [1, 4, 17, 1024, 4096, input.length]) {
        const streamed = runStream(input, cs);
        assert.deepEqual(
          streamed.calls.map((c) => `${c.name}:${c.arguments}`),
          expected,
          `${label} calls mismatch at cs=${cs}`,
        );
        assert.equal(
          streamed.text.replace(/\n{3,}/g, "\n\n").trim(),
          direct.cleanedText,
          `${label} text mismatch at cs=${cs}`,
        );
      }
    }

    let ovSeed = 0x517cc1b7;
    const ovNextInt = (n: number) => {
      ovSeed = (ovSeed * 1664525 + 1013904223) >>> 0;
      return ovSeed % n;
    };
    const ovPick = <T>(arr: readonly T[]): T => arr[ovNextInt(arr.length)]!;
    const ovPrefixes = ["<tool_call>x ", "<function=x> ", "<|tool_call>call:x ", "<|call:x ", '<|call:a "<|call:b" '];
    const ovMiddles = [
      "<function=a></tool_call>",
      "<tool_call></function>",
      '<tool_call>{"name":"read_file","arguments":{"path":"ok"}} <function=a></tool_call>',
      "<function=read_file><parameter=path><tool_call></parameter></function>",
      `<tool_call>{"name":"read_file","arguments":{"path":"${"a".repeat(300)}"}}</tool_call>`,
      '<|call:read_file{path:<|"|>ok<|"|>}|>',
      '<|tool_call>call:read_file{path:<|"|>ok<|"|>}<|end|>',
      '"|> ',
      '<|"|>|> ',
    ];
    const ovTails = [
      " <|call:x </function><function=b>|>",
      ' <|tool_call>call:read_file{path:<|"|>t<|"|>}<|end|>',
      ' <tool_call>{"name":"read_file","arguments":{"path":"t"}}</tool_call>',
      " x".repeat(400),
    ];
    for (let i = 0; i < 200; i += 1) {
      const input =
        ovPick(ovPrefixes).repeat(4800 + ovNextInt(600)) +
        ovPick(ovMiddles) +
        " " +
        ovPick(ovMiddles) +
        ovPick(ovTails);
      const direct = extractInlineToolCalls(input, known);
      const expectedCalls = direct.calls.map((c) => `${c.name}:${c.arguments}`);
      for (const cs of [17, 1024, 4096]) {
        const streamed = runStream(input, cs);
        assert.deepEqual(
          streamed.calls.map((c) => `${c.name}:${c.arguments}`),
          expectedCalls,
          `overflow fuzz #${i} calls mismatch at cs=${cs}`,
        );
        const normalizedText =
          direct.calls.length === 0 ? streamed.text : streamed.text.replace(/\n{3,}/g, "\n\n").trim();
        assert.equal(normalizedText, direct.cleanedText, `overflow fuzz #${i} text mismatch at cs=${cs}`);
      }
    }

    // 3. Bug #3 closedSpans jump past tcClose / fnClose parity
    const bug3Cases: Array<{ label: string; input: string; expectedCalls: string[] }> = [
      {
        label: "bug3_tc_closedSpans_jump_60k",
        input:
          "<tool_call>x <tool_call>y <tool_call>w <function=a></tool_call></function> " +
          "z ".repeat(30000) +
          '<tool_call>{"name":"read_file","arguments":{"path":"ok"}}</tool_call>',
        expectedCalls: [],
      },
      {
        label: "bug3_fn_closedSpans_jump_60k",
        input:
          "<function=x>a <function=y>b <function=w>c <tool_call></function></tool_call> " +
          "z ".repeat(30000) +
          "<function=read_file><parameter=path>ok</parameter></function>",
        expectedCalls: [],
      },
      {
        label: "bug3_tc_closedSpans_overflow_70k",
        input:
          "<tool_call>x <tool_call>y <tool_call>w <function=a></tool_call></function> " +
          "z ".repeat(35000) +
          ' <function=b> <tool_call>{"name":"read_file","arguments":{"path":"ok"}}</tool_call>',
        expectedCalls: ['read_file:{"path":"ok"}'],
      },
      {
        label: "bug3_fn_closedSpans_overflow_70k",
        input:
          "<function=x>a <function=y>b <function=w>c <tool_call></function></tool_call> " +
          "z ".repeat(35000) +
          " <tool_call> <function=read_file><parameter=path>ok</parameter></function>",
        expectedCalls: ['read_file:{"path":"ok"}'],
      },
    ];
    for (const { label, input, expectedCalls } of bug3Cases) {
      const direct = extractInlineToolCalls(input, known);
      assert.deepEqual(
        direct.calls.map((c) => `${c.name}:${c.arguments}`),
        expectedCalls,
        `${label} direct calls`,
      );
      for (const cs of [1, 4, 17, 4096, input.length]) {
        const streamed = runStream(input, cs);
        assert.deepEqual(
          streamed.calls.map((c) => `${c.name}:${c.arguments}`),
          expectedCalls,
          `${label} calls mismatch at cs=${cs}`,
        );
        const normalizedText =
          direct.calls.length === 0 ? streamed.text : streamed.text.replace(/\n{3,}/g, "\n\n").trim();
        assert.equal(normalizedText, direct.cleanedText, `${label} text mismatch at cs=${cs}`);
      }
    }

    // 4. Reviewer minor finding: immediate push() flush when JSON string contains '>' and closes with '"' without '>'
    for (const chunks of [
      ['<|call:read_file{q:"a|>b', '"', "}|>", "Hello world"],
      ['<|tool_call>call:read_file{q:"a|>b', '"', "}<|end|>", "Hello world"],
      ['<|call:read_file{q:"<|"', ",p:1}|>", "Hello world"],
      ['<|call:read_file{q:"<|', 'x"}|>', "Hello world"],
    ]) {
      const filter = new InlineToolCallFilter(known);
      const outs = chunks.map((c) => filter.push(c));
      assert.equal(outs[outs.length - 1], "Hello world", `immediate push flush failed for ${chunks.join("|")}`);
      const fin = filter.finish();
      assert.equal(fin.text, "");
      assert.equal(fin.calls.length, 1);
      assert.equal(fin.calls[0]?.name, "read_file");
    }

    // 5. Escaped-quote and repeated-quote 64 KiB inJsonStr tail fast path (< 250ms at cs = 1, 2)
    for (const [label, input] of [
      ["inJsonStr_escaped_quotes_64k", '<|tool_call>call:a {"q":"' + '\\"'.repeat(32000)],
      ["inJsonStr_tail_quotes_65k", '<|tool_call>call:a {"q":"a>b' + '""'.repeat(16000)],
    ] as const) {
      for (const cs of [1, 2]) {
        const t0 = performance.now();
        const streamed = runStream(input, cs);
        const elapsedMs = performance.now() - t0;
        assert.ok(elapsedMs < 250 * PERF_BUDGET_FACTOR, `${label} cs=${cs} took ${elapsedMs.toFixed(1)}ms`);
        assert.equal(streamed.calls.length, 0);
        assert.equal(streamed.text, input);
      }
    }
  });

  it("enforces findHinted invariant, BraceMemo/reuse hygiene, deferred mergeTail O(N) overflow, and inGemmaStr/inJsonStr tail fast paths", () => {
    const known = new Set(["read_file", "search", "list_dir", "write_file"]);
    const runChunks = (chunks: readonly string[]) => {
      const filter = new InlineToolCallFilter(known);
      let text = "";
      for (let i = 0; i < chunks.length; i += 1) {
        text += filter.push(chunks[i]!);
      }
      const fin = filter.finish();
      text += fin.text;
      return { text, calls: fin.calls };
    };
    const sliceChunks = (input: string, chunkSize: number): string[] => {
      const out: string[] = [];
      for (let i = 0; i < input.length; i += chunkSize) {
        out.push(input.slice(i, i + chunkSize));
      }
      return out;
    };
    const assertParity = (label: string, input: string, chunkSizes: readonly number[]) => {
      const direct = extractInlineToolCalls(input, known);
      const expectedCalls = direct.calls.map((c) => `${c.name}:${c.arguments}`);
      for (const cs of chunkSizes) {
        const streamed = runChunks(sliceChunks(input, cs));
        assert.deepEqual(
          streamed.calls.map((c) => `${c.name}:${c.arguments}`),
          expectedCalls,
          `${label} calls mismatch at cs=${cs}`,
        );
        const normalizedText =
          direct.calls.length === 0 ? streamed.text : streamed.text.replace(/\n{3,}/g, "\n\n").trim();
        assert.equal(normalizedText, direct.cleanedText, `${label} text mismatch at cs=${cs}`);
      }
    };

    // 1. Bug #1: 97-byte & 65,537-byte findHinted gap regressions across chunk sizes
    const minHead =
      '<|call:n<tool_call>}</tool_call><|"|><function=read_file><|"|><|call:e<function=n>|></function>|>';
    assert.equal(minHead.length, 97);
    assertParity("bug1_findHinted_97b", minHead, [1, 2, 4, 17, 1024, 4096]);
    const minHead65k = minHead + "x".repeat(65442);
    assertParity("bug1_findHinted_65k", minHead65k, [1, 4, 17, 1024, 4096]);

    // 2. BraceMemo.gemmaEndHint gap regression (>256-byte <|call:a {...} with repeated Gemma brace lookups + unclosed <|"|>)
    const gemmaGapInput =
      "<|call:a {x:<|call:b {y:" +
      "z".repeat(280) +
      ',k:<|"|>inner<|"|>}|><|call:c {z:' +
      "w".repeat(280) +
      '<|"|>unclosed|> ' +
      '<|call:read_file{path:<|"|>ok<|"|>}|>';
    assertParity("braceMemo_gemmaEndHint_gap", gemmaGapInput, [1, 4, 17, 1024, 4096]);

    // 3. InlineToolCallFilter reuse after finish() (hints + overflowMemo reset)
    const reuseFilter = new InlineToolCallFilter(known);
    const reuseStreams = [
      minHead,
      "<|call:a ".repeat(8000) + '"|> ' + '<|call:read_file{path:<|"|>first<|"|>}|>',
      '<tool_call>{"name":"read_file","arguments":{"path":"second"}}</tool_call> tail',
      minHead65k,
    ];
    for (let sIdx = 0; sIdx < reuseStreams.length; sIdx += 1) {
      const input = reuseStreams[sIdx]!;
      const direct = extractInlineToolCalls(input, known);
      let out = "";
      for (const ch of sliceChunks(input, 17)) {
        out += reuseFilter.push(ch);
      }
      const fin = reuseFilter.finish();
      out += fin.text;
      assert.deepEqual(
        fin.calls.map((c) => `${c.name}:${c.arguments}`),
        direct.calls.map((c) => `${c.name}:${c.arguments}`),
        `reuse stream #${sIdx} calls mismatch`,
      );
      const norm = direct.calls.length === 0 ? out : out.replace(/\n{3,}/g, "\n\n").trim();
      assert.equal(norm, direct.cleanedText, `reuse stream #${sIdx} text mismatch`);
    }

    // 4. Post-boundary overflow fuzz (pad = 70_000..70_400) across chunk sizes
    let fSeed = 0x9e3779b9;
    const fNext = (n: number) => {
      fSeed = (fSeed * 1664525 + 1013904223) >>> 0;
      return fSeed % n;
    };
    const fPick = <T>(arr: readonly T[]): T => arr[fNext(arr.length)]!;
    const ovHeads = [
      minHead,
      "<tool_call>x ",
      "<function=x> ",
      "<|tool_call>call:x ",
      "<|call:x ",
    ];
    const ovMids = [
      "<function=a></tool_call>",
      "<tool_call></function>",
      '<|"|> ',
      '"|> ',
      '<|call:e<function=n>|></function>',
    ];
    const ovTails = [
      '<|call:read_file{path:<|"|>ok<|"|>}|>',
      '<|tool_call>call:read_file{path:<|"|>ok<|"|>}<|end|>',
      '<tool_call>{"name":"read_file","arguments":{"path":"ok"}}</tool_call>',
      "<function=read_file><parameter=path>ok</parameter></function>",
      "plain tail",
    ];
    for (let i = 0; i < 40; i += 1) {
      const pad = 70_000 + fNext(401);
      const input = fPick(ovHeads) + fPick(ovMids) + "x".repeat(pad) + fPick(ovTails);
      let ref: { calls: string[]; text: string } | null = null;
      for (const cs of [4, 17, 1024, 4096]) {
        const streamed = runChunks(sliceChunks(input, cs));
        const cur = {
          calls: streamed.calls.map((c) => `${c.name}:${c.arguments}`),
          text: streamed.text,
        };
        if (!ref) {
          ref = cur;
        } else {
          assert.deepEqual(cur, ref, `post-boundary overflow fuzz #${i} mismatch at cs=${cs}`);
        }
      }
    }

    // 5. Bug #2: pLt39 / pLt29 / pTcQuoted / |> variants (O(N) wall-clock bounds with GC/CI headroom: 64 KiB < 200ms, 132 KiB < 300ms, 198 KiB < 450ms)
    const pLt39 = '<|call:x"<|call:y"' + "<".repeat(20) + ">";
    const pLt29 = '<|call:x"<|call:y"' + "<".repeat(10) + ">";
    const pTcQuoted = '<|call:x"<|tool_call>call:y"' + "<".repeat(20) + ">";
    const bug2PerfCases: Array<{
      label: string;
      input: string;
      chunkSizes: readonly number[];
      maxMs: number;
    }> = [
      {
        label: "pLt39_132k",
        input: pLt39.repeat(Math.ceil(132_000 / pLt39.length)),
        chunkSizes: [1, 4, 17, 39, 4096],
        maxMs: 300,
      },
      {
        label: "pLt39_198k",
        input: pLt39.repeat(Math.ceil(198_000 / pLt39.length)),
        chunkSizes: [1, 4, 17, 39, 4096],
        maxMs: 450,
      },
      {
        label: "pLt39_trailing_pipeGt_132k",
        input: pLt39.repeat(Math.ceil(132_000 / pLt39.length)) + '"|>',
        chunkSizes: [1, 4, 17, 4096],
        maxMs: 300,
      },
      {
        label: "pLt39_periodic_pipeGt_132k",
        input: (pLt39.repeat(200) + '"|> ').repeat(18),
        chunkSizes: [1, 4, 17, 4096],
        maxMs: 300,
      },
      {
        label: "pLt29_132k",
        input: pLt29.repeat(Math.ceil(132_000 / pLt29.length)),
        chunkSizes: [1, 4, 17, 29, 4096],
        maxMs: 300,
      },
      {
        label: "pLt29_198k",
        input: pLt29.repeat(Math.ceil(198_000 / pLt29.length)),
        chunkSizes: [1, 4, 17, 29, 4096],
        maxMs: 450,
      },
      {
        label: "pTcQuoted_132k",
        input: pTcQuoted.repeat(Math.ceil(132_000 / pTcQuoted.length)),
        chunkSizes: [1, 4, 17, 49, 4096],
        maxMs: 300,
      },
      {
        label: "pTcQuoted_198k",
        input: pTcQuoted.repeat(Math.ceil(198_000 / pTcQuoted.length)),
        chunkSizes: [1, 4, 17, 49, 4096],
        maxMs: 450,
      },
      {
        label: "hugeEsc_midPipeGt_130k",
        input: '<|call:a "' + '<|call:b \\"'.repeat(5900) + "|> " + '<|call:b \\"'.repeat(5900) + '"|>',
        chunkSizes: [1, 4, 17, 4096],
        maxMs: 300,
      },
      {
        label: "hugeEsc_3x65k_195k",
        input: '<|call:a "' + '<|call:b \\"'.repeat(17700) + '"|>',
        chunkSizes: [1, 4, 17, 4096],
        maxMs: 450,
      },
      {
        label: "advHazard_after_67k",
        input: "<|call:a ".repeat(7500) + '"x" ' + "<|call:b ".repeat(7500),
        chunkSizes: [1, 4, 17, 4096],
        maxMs: 300,
      },
      {
        label: "inGemmaStr_pipeGt_64k",
        input: '<|call:a <|"|>' + "|>".repeat(32000),
        chunkSizes: [1, 2, 4, 4096],
        maxMs: 200,
      },
      {
        label: "inGemmaStr_pipeGt_128k",
        input: '<|call:a <|"|>' + "|>".repeat(64000),
        chunkSizes: [1, 2, 4, 4096],
        maxMs: 300,
      },
      {
        label: "inJsonStr_initialPipeGt_64k",
        input: '<|call:a "|>' + '\\"'.repeat(32000),
        chunkSizes: [1, 2, 4, 4096],
        maxMs: 200,
      },
    ];

    for (const { label, input, chunkSizes, maxMs } of bug2PerfCases) {
      const direct = extractInlineToolCalls(input, known);
      const expectedCalls = direct.calls.map((c) => `${c.name}:${c.arguments}`);
      for (const cs of chunkSizes) {
        const chunks = sliceChunks(input, cs);
        const t0 = performance.now();
        const streamed = runChunks(chunks);
        const elapsedMs = performance.now() - t0;
        const limitMs = maxMs * PERF_BUDGET_FACTOR;
        assert.ok(elapsedMs < limitMs, `${label} cs=${cs} took ${elapsedMs.toFixed(1)}ms (limit ${limitMs}ms)`);
        assert.deepEqual(
          streamed.calls.map((c) => `${c.name}:${c.arguments}`),
          expectedCalls,
          `${label} calls mismatch at cs=${cs}`,
        );
        const norm = direct.calls.length === 0 ? streamed.text : streamed.text.replace(/\n{3,}/g, "\n\n").trim();
        assert.equal(norm, direct.cleanedText, `${label} text mismatch at cs=${cs}`);
      }
    }

    // 6. Trailing valid call parity after hugeEsc, advHazard, and inGemmaStr initial-|>
    assertParity(
      "hugeEsc_trailing_call",
      '<|call:a "' + '<|call:b \\"'.repeat(6500) + '"|> <|call:read_file{path:<|"|>ok<|"|>}|>',
      [1, 4, 17, 4096],
    );
    assertParity(
      "advHazard_trailing_call",
      "<|call:a ".repeat(7500) + '"x" ' + "<|call:b ".repeat(7500) + '|> <|call:read_file{path:<|"|>ok<|"|>}|>',
      [1, 4, 17, 4096],
    );
    assertParity(
      "inGemmaStr_initial_pipeGt_trailing_call",
      '<|call:a <|"|>|><|"|> <|call:read_file{path:<|"|>ok<|"|>}|>',
      [1, 2, 4, 4096],
    );
  });

  it("preserves searchCloseFrom across >=256B and 32K compactions and checks hazards before advanceHazardPast on >65K eviction", () => {
    const known = new Set(["read_file", "search", "list_dir", "write_file"]);
    const chunkSizes = [1, 4, 17, 64, 1024, 4096] as const;
    const assertParity = (label: string, input: string, sizes: readonly number[] = chunkSizes) => {
      const direct = extractInlineToolCalls(input, known);
      const expectedCalls = direct.calls.map((c) => `${c.name}:${c.arguments}`);
      for (const cs of sizes) {
        const filter = new InlineToolCallFilter(known);
        let text = "";
        for (let i = 0; i < input.length; i += cs) {
          text += filter.push(input.slice(i, i + cs));
        }
        const fin = filter.finish();
        text += fin.text;
        assert.deepEqual(
          fin.calls.map((c) => `${c.name}:${c.arguments}`),
          expectedCalls,
          `${label} calls mismatch at cs=${cs}`,
        );
        const normalizedText =
          direct.calls.length === 0 ? text : text.replace(/\n{3,}/g, "\n\n").trim();
        assert.equal(normalizedText, direct.cleanedText, `${label} text mismatch at cs=${cs}`);
      }
    };

    // 1. Finding 1: residual (>=256B) and 32,768B compaction parity across all 4 inline tag formats
    const compactionCases: Array<{ label: string; input: string }> = [
      {
        label: "compact_256_tool_call_two_calls",
        input:
          "a".repeat(262) +
          '<tool_call>{"name":"read_file","arguments":{"path":"m"}}</tool_call>' +
          "b".repeat(300) +
          '<tool_call>{"name":"read_file","arguments":{"path":"n"}}</tool_call>',
      },
      {
        label: "compact_256_xml_function_two_calls",
        input:
          "a".repeat(263) +
          "<function=read_file><parameter=path>m</parameter></function>" +
          "b".repeat(300) +
          "<function=read_file><parameter=path>n</parameter></function>",
      },
      {
        label: "compact_256_gemma_call_two_calls",
        input:
          "a".repeat(266) +
          '<|call:read_file{"path":"m"}|>' +
          "b".repeat(300) +
          '<|call:read_file{"path":"n"}|>',
      },
      {
        label: "compact_256_gemma_tc_overflow",
        input:
          "a".repeat(261) +
          '<|tool_call>call:read_file{path:"m"}<|end|>' +
          "b".repeat(70_000),
      },
      {
        label: "compact_256_mixed_multi_call",
        input:
          "a".repeat(262) +
          '<tool_call>{"name":"read_file","arguments":{"path":"a"}}</tool_call>' +
          "<function=read_file><parameter=path>b</parameter></function>" +
          '<|call:read_file{"path":"c"}|>' +
          '<|tool_call>call:read_file{path:"d"}<|end|>' +
          '<tool_call>{"name":"read_file","arguments":{"path":"e"}}</tool_call>' +
          '<tool_call>{"name":"read_file","arguments":{"path":"f"}}</tool_call>',
      },
      {
        label: "compact_32k_tool_call_two_calls",
        input:
          "a".repeat(32_768) +
          '<tool_call>{"name":"read_file","arguments":{"path":"m"}}</tool_call>' +
          "b".repeat(300) +
          '<tool_call>{"name":"read_file","arguments":{"path":"n"}}</tool_call>',
      },
      {
        label: "compact_32k_xml_function_two_calls",
        input:
          "a".repeat(32_797) +
          "<function=read_file><parameter=path>m</parameter></function>" +
          "b".repeat(300) +
          "<function=read_file><parameter=path>n</parameter></function>",
      },
      {
        label: "compact_32k_gemma_call_two_calls",
        input:
          "a".repeat(32_805) +
          '<|call:read_file{"path":"m"}|>' +
          "b".repeat(300) +
          '<|call:read_file{"path":"n"}|>',
      },
      {
        label: "compact_32k_gemma_tc_two_calls",
        input:
          "a".repeat(32_768) +
          '<|tool_call>call:read_file{path:"m"}<|end|>' +
          "b".repeat(300) +
          '<|tool_call>call:read_file{path:"n"}<|end|>',
      },
      {
        label: "mode0_ov_7_70k_pad",
        input:
          "a".repeat(70_149) +
          '<|call:unknown{x:1}|> mid <tool_call>{"name":"read_file","arguments":{"path":"m"}}</tool_call>' +
          "b".repeat(70_197),
      },
    ];
    for (const { label, input } of compactionCases) {
      assertParity(label, input);
    }

    // 2. Finding 2: closed child block or quoted string before nextCallPos on >65,536 eviction
    assertParity(
      "finding2_closed_child_before_nextCallPos",
      '<|call:a <tool_call>{"name":"read_file","arguments":{"path":"ok"}}</tool_call> <|call:b "hello |> ' +
        "x".repeat(70_000),
    );
    assertParity(
      "finding2_quoted_child_before_nextCallPos",
      '<|call:a " <tool_call>{"name":"read_file","arguments":{"path":"ok"}}</tool_call> " <|call:b "hello |> ' +
        "x".repeat(70_000),
    );
    // Hazard after nextCallPos followed by a second chunk pushing an unclosed child (activeCount === 2)
    {
      const part1 =
        '<|call:a <|call:b " <tool_call>{"name":"read_file","arguments":{"path":"ok"}}</tool_call> " ' +
        "x".repeat(65_445);
      const part2 = '<tool_call>{"name":"read_file","arguments":{"path":"two"}}</tool_call>';
      const full = part1 + part2;
      const direct = extractInlineToolCalls(full, known);
      const filter = new InlineToolCallFilter(known);
      let out = filter.push(part1);
      out += filter.push(part2);
      const fin = filter.finish();
      out += fin.text;
      assert.deepEqual(
        fin.calls.map((c) => `${c.name}:${c.arguments}`),
        direct.calls.map((c) => `${c.name}:${c.arguments}`),
      );
      assert.equal(out.replace(/\n{3,}/g, "\n\n").trim(), direct.cleanedText);
    }
  });

  it("applies late timings.cache_n, retries transient 503/429, aborts hung requests/stalls, and honors AbortSignal during backoff", async () => {
    // 1. Late timings.cache_n arriving in chunk AFTER usage chunk
    const lateCacheProvider = new OpenAiCompatibleProvider({
      baseUrl: "http://local-cache.test/v1",
      model: "qwen4",
      local: true,
      fetchImpl: (async () =>
        sse([
          { choices: [{ delta: { content: "Hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 500, completion_tokens: 10 } },
          { choices: [], timings: { cache_n: 420, prompt_ms: 12 } },
        ])) as unknown as typeof fetch,
    });
    const lateEv = await collect(lateCacheProvider, request(false));
    assert.deepEqual(lateEv.find((e) => e.type === "usage"), {
      type: "usage",
      inputTokens: 500,
      outputTokens: 10,
      cachedTokens: 420,
    });

    // 2. Transient 503 + 429 retry succeeds on 3rd attempt
    let tries = 0;
    const retryProvider = new OpenAiCompatibleProvider({
      baseUrl: "http://local-retry.test/v1",
      model: "qwen4",
      local: true,
      retryDelaysMs: [10, 15],
      fetchImpl: (async () => {
        tries += 1;
        if (tries === 1) return refuses(503, "loading model");
        if (tries === 2) return new Response(JSON.stringify({ error: { message: "busy" } }), { status: 429, headers: { "retry-after": "0" } });
        return says("recovered");
      }) as unknown as typeof fetch,
    });
    const retryEv = await collect(retryProvider, request(false));
    assert.equal(tries, 3);
    assert.equal(retryEv.filter((e) => e.type === "text").map((e) => e.delta).join(""), "recovered");

    // 3. AbortSignal during backoff sleep cancels cleanly without emitting error
    const ac = new AbortController();
    const cancelDuringBackoff = new OpenAiCompatibleProvider({
      baseUrl: "http://local-abort.test/v1",
      model: "qwen4",
      local: true,
      retryDelaysMs: [500],
      fetchImpl: (async () => {
        setTimeout(() => ac.abort(), 15);
        return refuses(503, "loading");
      }) as unknown as typeof fetch,
    });
    const abortEv = await collect(cancelDuringBackoff, { ...request(false), signal: ac.signal });
    assert.deepEqual(abortEv, []);

    // 4. Hung fetch aborts on requestTimeoutMs
    const hungFetchProvider = new OpenAiCompatibleProvider({
      baseUrl: "http://local-hung-fetch.test/v1",
      model: "qwen4",
      local: true,
      requestTimeoutMs: 25,
      fetchImpl: ((_url: unknown, init?: { signal?: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        })) as unknown as typeof fetch,
    });
    const timeoutEv = await collect(hungFetchProvider, request(false));
    assert.equal(timeoutEv[0]?.type, "error");
    assert.match(timeoutEv[0]?.type === "error" ? timeoutEv[0].message : "", /timed out/i);

    // 5. Stalled SSE stream aborts on streamStallMs
    const stallProvider = new OpenAiCompatibleProvider({
      baseUrl: "http://local-stall.test/v1",
      model: "qwen4",
      local: true,
      streamStallMs: 30,
      fetchImpl: (async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "part" } }] })}\n\n`));
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }) as unknown as typeof fetch,
    });
    const stallEv = await collect(stallProvider, request(false));
    assert.equal(stallEv[0]?.type, "text");
    assert.equal(stallEv[1]?.type, "error");
    assert.match(stallEv[1]?.type === "error" ? stallEv[1].message : "", /stalled/i);

    // 6. Real HTTP server + native fetch() SSE stall detection across all 4 streaming paths
    const openServerRes: http.ServerResponse[] = [];
    const stallServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (d) => chunks.push(d as Buffer));
      req.on("end", () => {
        const url = req.url ?? "/";
        if (url === "/v1/chat/completions") {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model?: string };
          if (body.model === "responses-stall-model") {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "only supported in v1/responses" } }));
            return;
          }
          res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`);
          openServerRes.push(res);
          return;
        }
        if (url === "/v1/responses") {
          res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
          res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "hi" })}\n\n`);
          openServerRes.push(res);
          return;
        }
        if (url === "/v1/messages") {
          res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
          res.write(`data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } })}\n\n`);
          openServerRes.push(res);
          return;
        }
        if (url.includes(":streamGenerateContent")) {
          res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
          res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "hi" }] } }] })}\n\n`);
          openServerRes.push(res);
          return;
        }
        res.writeHead(404).end();
      });
    });
    await new Promise<void>((resolve) => stallServer.listen(0, "127.0.0.1", () => resolve()));
    const stallPort = (stallServer.address() as { port: number }).port;
    const stallBase = `http://127.0.0.1:${stallPort}/v1`;
    try {
      const chatRealStall = new OpenAiCompatibleProvider({
        baseUrl: stallBase,
        model: "chat-stall-model",
        apiKey: "test",
        streamStallMs: 80,
      });
      const responsesRealStall = new OpenAiCompatibleProvider({
        baseUrl: stallBase,
        model: "responses-stall-model",
        apiKey: "test",
        streamStallMs: 80,
      });
      const anthropicRealStall = new AnthropicProvider({
        baseUrl: stallBase,
        model: "claude-sonnet-4-6",
        apiKey: "test",
        streamStallMs: 80,
      });
      const geminiRealStall = new GoogleGenAiProvider({
        baseUrl: `http://127.0.0.1:${stallPort}/v1beta`,
        model: "gemini-2.5-pro",
        apiKey: "test",
        streamStallMs: 80,
      });

      for (const [label, prov] of [
        ["OpenAiCompatibleProvider", chatRealStall],
        ["streamResponses", responsesRealStall],
        ["AnthropicProvider", anthropicRealStall],
        ["GoogleGenAiProvider", geminiRealStall],
      ] as const) {
        const events = await collect(prov, request(false));
        const err = events.find((e) => e.type === "error");
        assert.ok(err && err.type === "error", `${label} should yield an error event on real SSE stall`);
        assert.match(err.message, /stalled without sending data for 80ms/, `${label} stall error mismatch: ${err.message}`);
      }
    } finally {
      for (const r of openServerRes) r.destroy();
      stallServer.closeAllConnections?.();
      await new Promise<void>((resolve) => stallServer.close(() => resolve()));
    }
  });

  it("emits continue_final_message only when local && continueFinalMessage && trailing assistant, and caches refusal", async () => {
    forgetToolModes();
    const seenBodies: Array<Record<string, unknown>> = [];
    let rejectContinueFinal = false;
    const fetchImpl: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      seenBodies.push(body);
      if (rejectContinueFinal && body["continue_final_message"] === true) {
        return new Response(JSON.stringify({ error: { message: "Unknown field: continue_final_message" } }), { status: 400 });
      }
      const payload = `data: ${JSON.stringify({ choices: [{ delta: { content: "continued" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
      return new Response(payload, { status: 200, headers: { "content-type": "text/event-stream" } });
    };

    const localProv = new OpenAiCompatibleProvider({
      baseUrl: "http://127.0.0.1:8888/v1",
      model: "qwen4",
      local: true,
      fetchImpl,
    });
    const cloudProv = new OpenAiCompatibleProvider({
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-5.4",
      local: false,
      apiKey: "sk-test",
      fetchImpl,
    });

    // 1. Local + continueFinalMessage + trailing assistant => emits continue_final_message: true
    await collect(localProv, {
      ...request(false),
      messages: [
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Partial..." },
      ],
      continueFinalMessage: true,
    });
    assert.equal(seenBodies[0]!["continue_final_message"], true);

    // 2. Local + continueFinalMessage + trailing user => omits continue_final_message
    await collect(localProv, {
      ...request(false),
      messages: [{ role: "user", content: "Hi" }],
      continueFinalMessage: true,
    });
    assert.equal("continue_final_message" in seenBodies[1]!, false);

    // 3. Cloud + continueFinalMessage + trailing assistant => omits continue_final_message
    await collect(cloudProv, {
      ...request(false),
      messages: [
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Partial..." },
      ],
      continueFinalMessage: true,
    });
    assert.equal("continue_final_message" in seenBodies[2]!, false);

    // 4. Backend HTTP 400 rejecting continue_final_message falls back and remembers per-model
    rejectContinueFinal = true;
    const rejectEvents = await collect(localProv, {
      ...request(false),
      messages: [
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Partial..." },
      ],
      continueFinalMessage: true,
    });
    assert.equal(seenBodies[3]!["continue_final_message"], true);
    assert.equal("continue_final_message" in seenBodies[4]!, false);
    assert.equal(rejectEvents.find((e) => e.type === "text")?.type, "text");

    await collect(localProv, {
      ...request(false),
      messages: [
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Partial..." },
      ],
      continueFinalMessage: true,
    });
    assert.equal("continue_final_message" in seenBodies[5]!, false);
    forgetToolModes();
  });

  it("covers M6 Type A fixes: local non-thinking temperature, Anthropic default thinking maxTokens, single-quote JSON repair, EOF balanced tool recovery, and stable use_connector ordering", async () => {
    // 1. Single-quote JSON repair
    const repaired = repairToolCallArguments("{'path':'src/math.js','replace_all':true}");
    assert.deepEqual(repaired.parsed, { path: "src/math.js", replace_all: true });

    // 2. Local non-thinking emits bounded temperature, while thinking omits it
    const bodies: Array<Record<string, unknown>> = [];
    const capFetch = (async (_url: unknown, init?: { body?: unknown }) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return says("ok");
    }) as unknown as typeof fetch;
    const localOff = new OpenAiCompatibleProvider({
      baseUrl: "http://127.0.0.1:8888/v1",
      model: "qwen4",
      local: true,
      enableThinking: false,
      localReasoningEffort: "none",
      fetchImpl: capFetch,
    });
    await collect(localOff, request(false));
    assert.equal(typeof bodies[0]!["temperature"], "number");
    assert.ok((bodies[0]!["temperature"] as number) <= 0.7);

    const localOn = new OpenAiCompatibleProvider({
      baseUrl: "http://127.0.0.1:8888/v1",
      model: "qwen4",
      local: true,
      enableThinking: true,
      fetchImpl: capFetch,
    });
    await collect(localOn, request(false));
    assert.equal("temperature" in bodies[1]!, false);

    // 3. AnthropicProvider with enableThinking: true without explicit maxTokens bumps max_tokens >= 4096
    const antBodies: Array<Record<string, unknown>> = [];
    const antProv = new AnthropicProvider({
      baseUrl: "https://api.anthropic.com/v1",
      model: "claude-sonnet-4-6",
      apiKey: "ant-test",
      enableThinking: true,
      fetchImpl: (async (_url: unknown, init?: { body?: unknown }) => {
        antBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response("event: message_stop\ndata: {}\n\n", { status: 200 });
      }) as unknown as typeof fetch,
    });
    await collect(antProv, request(false));
    assert.ok((antBodies[0]!["max_tokens"] as number) >= 4096);
    assert.equal((antBodies[0]!["thinking"] as { type?: string })?.type, "enabled");

    // 4. prefixStableTalkerTools places use_connector in canonical slot regardless of input order
    const mk = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } });
    const withoutConn = prefixStableTalkerTools([mk("delegate_task"), mk("browse"), mk("recall")]);
    const withTrailingConn = prefixStableTalkerTools([mk("delegate_task"), mk("browse"), mk("recall"), mk("use_connector")]);
    assert.deepEqual(
      withoutConn.map((t) => t.name),
      withTrailingConn.map((t) => t.name),
    );
    assert.equal(withoutConn[2]?.name, "use_connector");

    // 5. InlineToolCallFilter recovers balanced known-tool JSON at EOF while keeping plain unclosed text
    const filter = new InlineToolCallFilter(new Set(["read_file"]));
    let outText = filter.push('Before <tool_call>{"name":"read_file","arguments":{"path":"a.js"}}');
    const fin = filter.finish();
    outText += fin.text;
    assert.equal(outText, "Before ");
    assert.equal(fin.calls.length, 1);
    assert.equal(fin.calls[0]?.name, "read_file");
  });

  it("handles single-quoted braces, Python literals, unicode/unrecognized escapes in repairToolCallArguments, and canonical permutation invariance in prefixStableTalkerTools", () => {
    // 1. Single-quoted string containing '}' must not truncate balanced object extraction
    const braceInSingleQuote = repairToolCallArguments("{'pattern': 'foo}', 'path': 'a.js'}");
    assert.deepEqual(braceInSingleQuote.parsed, { pattern: "foo}", path: "a.js" });

    // 2. Python bare literals True / False / None normalized outside string literals
    const pyLiterals = repairToolCallArguments("{'flag': True, 'off': False, 'empty': None, 'note': 'True False None'}");
    assert.deepEqual(pyLiterals.parsed, { flag: true, off: false, empty: null, note: "True False None" });

    // 3. Unicode escapes (\u0041) decoded and unrecognized escapes (\d) keep their backslash cleanly
    const escapes = repairToolCallArguments("{'char': '\\u0041', 'regex': '\\d+'}");
    assert.deepEqual(escapes.parsed, { char: "A", regex: "\\d+" });

    // 4. prefixStableTalkerTools produces byte-identical arrays across canonical, reversed, and rotated permutations
    const mk = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } });
    const canonicalTools = TALKER_TOOL_NAMES.map(mk);
    const reversedTools = [...canonicalTools].reverse();
    const rotatedTools = [...canonicalTools.slice(3), ...canonicalTools.slice(0, 3)];
    const canonOut = prefixStableTalkerTools(canonicalTools);
    const revOut = prefixStableTalkerTools(reversedTools);
    const rotOut = prefixStableTalkerTools(rotatedTools);
    assert.equal(JSON.stringify(revOut), JSON.stringify(canonOut));
    assert.equal(JSON.stringify(rotOut), JSON.stringify(canonOut));
  });

  it("flushes trailing SSE data lines lacking final newline across all 4 decoders, injects withTextTools without leading system message, and matches batch/stream EOF inline tool recovery", async () => {
    const chunkedResponse = (chunks: string[]): Response =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            const enc = new TextEncoder();
            for (const c of chunks) controller.enqueue(enc.encode(c));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );

    // 1. OpenAiCompatibleProvider chat completions without trailing \n
    const oaChat = new OpenAiCompatibleProvider({
      baseUrl: "http://models.test/v1",
      model: "m",
      fetchImpl: (async () =>
        chunkedResponse([
          'data: {"choices":[{"delta":{"content":"hello "}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"WORLD"},"finish_reason":"stop"}]}',
        ])) as unknown as typeof fetch,
    });
    const oaEvents = await collect(oaChat, request(false));
    assert.equal(oaEvents.filter((e) => e.type === "text").map((e) => e.delta).join(""), "hello WORLD");

    // 2. OpenAiCompatibleProvider Responses API without trailing \n
    const oaResp = new OpenAiCompatibleProvider({
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-5.3-codex",
      apiKey: "k",
      fetchImpl: (async () =>
        chunkedResponse([
          'data: {"type":"response.output_text.delta","delta":"hi "}\n\n',
          'data: {"type":"response.output_text.delta","delta":"RESP"}',
        ])) as unknown as typeof fetch,
    });
    const respEvents = await collect(oaResp, request(false));
    assert.equal(respEvents.filter((e) => e.type === "text").map((e) => e.delta).join(""), "hi RESP");

    // 3. AnthropicProvider without trailing \n
    const ant = new AnthropicProvider({
      baseUrl: "https://api.anthropic.com/v1",
      model: "claude-sonnet-4-6",
      apiKey: "k",
      fetchImpl: (async () =>
        chunkedResponse([
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi "}}\n\n',
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ANT"}}',
        ])) as unknown as typeof fetch,
    });
    const antEvents = await collect(ant, request(false));
    assert.equal(antEvents.filter((e) => e.type === "text").map((e) => e.delta).join(""), "hi ANT");

    // 4. GoogleGenAiProvider without trailing \n
    const gem = new GoogleGenAiProvider({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      model: "gemini-2.5-flash",
      apiKey: "k",
      fetchImpl: (async () =>
        chunkedResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"hi "}]}}]}\n\n',
          'data: {"candidates":[{"content":{"parts":[{"text":"GEM"}]}}]}',
        ])) as unknown as typeof fetch,
    });
    const gemEvents = await collect(gem, request(false));
    assert.equal(gemEvents.filter((e) => e.type === "text").map((e) => e.delta).join(""), "hi GEM");

    // 5. withTextTools injects hint even when messages has no leading system message or system is non-leading
    const seenMessages: BrainRequest["messages"][] = [];
    const innerNoTools: BrainProvider = {
      id: "no-tools",
      label: "NoTools",
      capabilities: { tools: false, speculative: false, local: false },
      async *stream(req) {
        seenMessages.push(req.messages);
        yield { type: "text", delta: '[[ping {"ok":true}]]' };
        yield { type: "done", reason: "stop" };
      },
    };
    const wrapped = withTextTools(innerNoTools);
    const evNoSys = await collect(wrapped, {
      messages: [{ role: "user", content: "Call ping" }],
      tools: [PING],
      signal: new AbortController().signal,
    });
    assert.equal(seenMessages[0]?.[0]?.role, "system");
    assert.match(seenMessages[0]?.[0]?.content ?? "", /You can use tools/);
    assert.equal(seenMessages[0]?.[1]?.role, "user");
    assert.equal(evNoSys.some((e) => e.type === "tool" && e.call.name === "ping"), true);

    await collect(wrapped, {
      messages: [
        { role: "user", content: "Call ping" },
        { role: "system", content: "Existing system." },
      ],
      tools: [PING],
      signal: new AbortController().signal,
    });
    assert.equal(seenMessages[1]?.[1]?.role, "system");
    assert.match(seenMessages[1]?.[1]?.content ?? "", /^Existing system\./);
    assert.match(seenMessages[1]?.[1]?.content ?? "", /You can use tools/);

    // 6. extractInlineToolCalls matches InlineToolCallFilter on unclosed EOF <tool_call>
    const payload = 'Before <tool_call>{"name":"read_file","arguments":{"path":"a.js"}}';
    const toolsSet = new Set(["read_file"]);
    const batchOut = extractInlineToolCalls(payload, toolsSet, undefined, { trim: false });
    const streamFilter = new InlineToolCallFilter(toolsSet);
    const streamHead = streamFilter.push(payload);
    const streamTail = streamFilter.finish();
    assert.equal(batchOut.cleanedText, streamHead + streamTail.text);
    assert.equal(batchOut.calls.length, 1);
    assert.equal(streamTail.calls.length, 1);
    assert.equal(batchOut.calls[0]?.name, streamTail.calls[0]?.name);
    assert.equal(batchOut.calls[0]?.arguments, streamTail.calls[0]?.arguments);
  });

  it("Tier 5 G3: OpenAiCompatibleProvider and AnthropicProvider (local: true) retry non-overflow 409 contention and fail fast on 409/503 overflow", async () => {
    // 1. OpenAiCompatibleProvider (local: true) retries 409 "transient thermal contention" and empty 409
    for (const bodyText of [
      JSON.stringify({ error: { message: "transient thermal contention" } }),
      "",
    ]) {
      let attempts = 0;
      const p = new OpenAiCompatibleProvider({
        baseUrl: "http://local-409.test/v1",
        model: "qwen4",
        local: true,
        retryDelaysMs: [5, 5],
        fetchImpl: (async () => {
          attempts += 1;
          if (attempts === 1) {
            return new Response(bodyText, { status: 409, headers: { "content-type": "application/json" } });
          }
          return says("ok-after-409");
        }) as unknown as typeof fetch,
      });
      const ev = await collect(p, request(false));
      assert.equal(attempts, 2);
      assert.equal(ev.filter((e) => e.type === "text").map((e) => e.delta).join(""), "ok-after-409");
    }

    // 2. OpenAiCompatibleProvider fails fast in 1 attempt on 409/503 context overflow
    for (const status of [409, 503] as const) {
      let attempts = 0;
      const p = new OpenAiCompatibleProvider({
        baseUrl: "http://local-overflow.test/v1",
        model: "qwen4",
        local: true,
        retryDelaysMs: [5, 5],
        fetchImpl: (async () => {
          attempts += 1;
          return refuses(status, "This request exceeds the available context size of 16384 tokens");
        }) as unknown as typeof fetch,
      });
      const ev = await collect(p, request(false));
      assert.equal(attempts, 1, `status ${status} overflow must fail fast without retrying`);
      assert.equal(ev[0]?.type, "error");
      if (ev[0]?.type === "error") {
        assert.equal(ev[0].code, "context-overflow");
        assert.equal(ev[0].retryable, false);
      }
    }

    // 3. Non-local OpenAiCompatibleProvider does NOT retry arbitrary non-matching 409
    {
      let attempts = 0;
      const p = new OpenAiCompatibleProvider({
        baseUrl: "http://remote-409.test/v1",
        model: "gpt-5",
        local: false,
        retryDelaysMs: [5, 5],
        fetchImpl: (async () => {
          attempts += 1;
          return refuses(409, "conflict with existing resource");
        }) as unknown as typeof fetch,
      });
      const ev = await collect(p, request(false));
      assert.equal(attempts, 1);
      assert.equal(ev[0]?.type, "error");
      if (ev[0]?.type === "error") {
        assert.equal(ev[0].retryable, false);
      }
    }

    // 4. AnthropicProvider (local: true via fetchSseWithTransientRetry) retries 409 "slot contention burst" and fails fast on 409/503 overflow
    {
      let attempts = 0;
      const ant = new AnthropicProvider({
        baseUrl: "http://local-ant-409.test/v1",
        model: "qwen4",
        local: true,
        retryDelaysMs: [5, 5],
        fetchImpl: (async () => {
          attempts += 1;
          if (attempts === 1) {
            return refuses(409, "slot contention burst");
          }
          return new Response(
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ant-recovered"}}\n\n',
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }) as unknown as typeof fetch,
      });
      const ev = await collect(ant, request(false));
      assert.equal(attempts, 2);
      assert.equal(ev.filter((e) => e.type === "text").map((e) => e.delta).join(""), "ant-recovered");
    }

    for (const status of [409, 503] as const) {
      let attempts = 0;
      const ant = new AnthropicProvider({
        baseUrl: "http://local-ant-ovf.test/v1",
        model: "qwen4",
        local: true,
        retryDelaysMs: [5, 5],
        fetchImpl: (async () => {
          attempts += 1;
          return refuses(status, "context_length_exceeded: maximum context length exceeded");
        }) as unknown as typeof fetch,
      });
      const ev = await collect(ant, request(false));
      assert.equal(attempts, 1, `Anthropic local ${status} overflow must fail fast`);
      assert.equal(ev[0]?.type, "error");
      if (ev[0]?.type === "error") {
        assert.equal(ev[0].code, "context-overflow");
        assert.equal(ev[0].retryable, false);
      }
    }
  });

  it("Tier 5 G11: >450-char padded 409/503 context-overflow responses preserve overflow phrase and context limit in errorEvent.message", async () => {
    const paddedBody = JSON.stringify({
      error: {
        detail: "z".repeat(450),
        message: "Prompt exceeds the available context size of 16384 tokens.",
      },
    });
    for (const status of [409, 503] as const) {
      let chatAttempts = 0;
      const oai = new OpenAiCompatibleProvider({
        baseUrl: "http://local-g11-oai.test/v1",
        model: "qwen4",
        local: true,
        retryDelaysMs: [5, 5],
        fetchImpl: (async () => {
          chatAttempts += 1;
          return new Response(paddedBody, { status, headers: { "content-type": "application/json" } });
        }) as unknown as typeof fetch,
      });
      const oaiEv = await collect(oai, request(false));
      assert.equal(chatAttempts, 1, `OpenAiCompatibleProvider padded ${status} overflow must fail fast in 1 attempt`);
      assert.equal(oaiEv[0]?.type, "error");
      if (oaiEv[0]?.type === "error") {
        assert.equal(oaiEv[0].code, "context-overflow");
        assert.equal(oaiEv[0].retryable, false);
        assert.equal(CONTEXT_OVERFLOW_RE.test(oaiEv[0].message), true, "errorEvent.message must preserve CONTEXT_OVERFLOW_RE phrase");
        assert.equal(parseContextLimitFromError(oaiEv[0].message), 16384, "errorEvent.message must preserve numeric context limit");
      }

      let antAttempts = 0;
      const ant = new AnthropicProvider({
        baseUrl: "http://local-g11-ant.test/v1",
        model: "qwen4",
        local: true,
        retryDelaysMs: [5, 5],
        fetchImpl: (async () => {
          antAttempts += 1;
          return new Response(paddedBody, { status, headers: { "content-type": "application/json" } });
        }) as unknown as typeof fetch,
      });
      const antEv = await collect(ant, request(false));
      assert.equal(antAttempts, 1, `AnthropicProvider padded ${status} overflow must fail fast in 1 attempt`);
      assert.equal(antEv[0]?.type, "error");
      if (antEv[0]?.type === "error") {
        assert.equal(antEv[0].code, "context-overflow");
        assert.equal(antEv[0].retryable, false);
        assert.equal(CONTEXT_OVERFLOW_RE.test(antEv[0].message), true, "fetchSseWithTransientRetry errorEvent.message must preserve CONTEXT_OVERFLOW_RE phrase");
        assert.equal(parseContextLimitFromError(antEv[0].message), 16384, "fetchSseWithTransientRetry errorEvent.message must preserve numeric context limit");
      }
    }
  });
});
