import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, it } from "node:test";
import { AncillaStore, computeContextPressure } from "@ancilla/daemon";
import { discoverLocalModelServers, extractModelMetadataFromOpenAiPayload, type FleetHttpProbeFn } from "../src/companion/fleet.js";
import { ApiAgentHost } from "../src/providers/apiAgentHost.js";
import {
  clampRoundMaxTokens,
  computeHarnessBudget,
  computeTokenCertainty,
  detectDeferredContinuation,
  estimateConversationTokens,
  estimateHistoryTokens,
  evaluateCertaintyGate,
  findSafeCompactionSplit,
  inferModelContextWindowTokens,
  inspectRasterImageBytes,
  isReadOnlyAgentTool,
  preparePrefixForSummarizer,
  pruneStaleToolImages,
  pruneStaleToolResults,
  stripResidualThinkTags,
  ToolLoopGuard,
  truncateToolOutput,
  WORKSPACE_IMAGES_PREFIX,
} from "../src/providers/localHarness.js";
import {
  CONTEXT_OVERFLOW_RE,
  extractInlineToolCalls,
  forgetToolModes,
  OpenAiCompatibleProvider,
  parseContextLimitFromError,
  repairToolCallArguments,
  ThinkTagFilter,
  type BrainEvent,
  type BrainProvider,
  type BrainRequest,
  type ChatMessage,
} from "../src/voice/brain.js";
import { waitFor } from "./harness.js";

function sseResponse(chunks: object[], status = 200): Response {
  const payload = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(payload, {
    status,
    headers: { "content-type": "text/event-stream" },
  });
}

async function collectBrain(provider: BrainProvider, req?: Partial<BrainRequest>): Promise<BrainEvent[]> {
  const events: BrainEvent[] = [];
  for await (const ev of provider.stream({
    messages: [
      { role: "system", content: "You are concise." },
      { role: "user", content: "Check files." },
    ],
    tools: [],
    signal: new AbortController().signal,
    ...req,
  })) {
    events.push(ev);
  }
  return events;
}

describe("Per-model context metadata propagation across local servers", () => {
  it("propagates context lengths across aliases and unloaded canonical repos without picking -long", () => {
    const raw = JSON.stringify({
      object: "list",
      data: [
        {
          id: "unsloth/Qwen4-35B-A3B-GGUF",
          quant: "UD-Q8_K_XL",
          display_name: "Qwen4-35B-A3B-GGUF",
        },
        {
          id: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF",
          quant: "recompute-20261205/gguf/Qwen4-35B-A3B-Uncensored-AD-Q4_K_M",
        },
        {
          id: "google/cellgemma-e4b",
          display_name: "cellgemma-e4b",
        },
        {
          id: "qwen4",
          alias_for: "unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL",
          load_settings: { max_seq_length: 65536 },
        },
        {
          id: "qwen4-long",
          alias_for: "unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL",
          load_settings: { max_seq_length: 131072 },
        },
        {
          id: "qwen4-uncensored",
          alias_for: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF:recompute-20261205/gguf/Qwen4-35B-A3B-Uncensored-AD-Q4_K_M",
          load_settings: { max_seq_length: 65536 },
        },
        {
          id: "cellgemma",
          alias_for: "google/cellgemma-e4b",
          load_settings: { max_seq_length: 16384 },
        },
      ],
    });

    const parsed = extractModelMetadataFromOpenAiPayload(raw);
    assert.equal(parsed.modelDetails["qwen4"]?.contextLength, 65536);
    assert.equal(parsed.modelDetails["qwen4-long"]?.contextLength, 131072);
    assert.equal(parsed.modelDetails["qwen4-uncensored"]?.contextLength, 65536);
    assert.equal(parsed.modelDetails["cellgemma"]?.contextLength, 16384);
    assert.equal(parsed.modelDetails["unsloth/Qwen4-35B-A3B-GGUF"]?.contextLength, 65536);
    assert.match(parsed.modelDetails["unsloth/Qwen4-35B-A3B-GGUF"]?.description ?? "", /64K ctx/);
    assert.equal(parsed.modelDetails["AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF"]?.contextLength, 65536);
    assert.equal(parsed.modelDetails["google/cellgemma-e4b"]?.contextLength, 16384);
  });

  it("extracts modelDetails including contextLength for Ollama, LM Studio, and vLLM endpoints", async () => {
    const probe: FleetHttpProbeFn = async (url) => {
      if (url === "http://127.0.0.1:1234/v1/models") {
        return {
          status: 200,
          body: JSON.stringify({
            data: [{ id: "qwen4-35b", name: "Qwen4 35B", context_length: 32768 }],
          }),
        };
      }
      if (url === "http://127.0.0.1:8000/v1/models") {
        return {
          status: 200,
          body: JSON.stringify({
            data: [{ id: "deepseek-r1-local", max_model_len: 131072 }],
          }),
        };
      }
      return null;
    };

    const servers = await discoverLocalModelServers({ probe });
    const lms = servers.find((s) => s.kind === "lmstudio");
    const vllm = servers.find((s) => s.kind === "vllm");
    assert.equal(lms?.modelDetails?.["qwen4-35b"]?.contextLength, 32768);
    assert.equal(vllm?.modelDetails?.["deepseek-r1-local"]?.contextLength, 131072);
  });
});

describe("Transport usage telemetry, local defaults, overflow classification, and tool repair", () => {
  beforeEach(() => forgetToolModes());

  it("extracts cached tokens, llama.cpp timings.cache_n, and reasoning tokens without altering basic usage shape", async () => {
    const basic = new OpenAiCompatibleProvider({
      baseUrl: "http://local.test/v1",
      model: "m1",
      local: true,
      fetchImpl: (async () =>
        sseResponse([
          { choices: [{ delta: { content: "Hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 5 } },
        ])) as unknown as typeof fetch,
    });
    const basicEv = (await collectBrain(basic)).find((e) => e.type === "usage");
    assert.deepEqual(basicEv, { type: "usage", inputTokens: 20, outputTokens: 5 });

    const detailed = new OpenAiCompatibleProvider({
      baseUrl: "http://local.test/v1",
      model: "m2",
      local: true,
      fetchImpl: (async () =>
        sseResponse([
          {
            choices: [{ delta: { content: "Done" }, finish_reason: "stop" }],
            timings: { cache_n: 1200, prompt_ms: 42 },
            usage: {
              prompt_tokens: 1500,
              completion_tokens: 90,
              completion_tokens_details: { reasoning_tokens: 65 },
            },
          },
        ])) as unknown as typeof fetch,
    });
    const detEv = (await collectBrain(detailed)).find((e) => e.type === "usage");
    assert.deepEqual(detEv, { type: "usage", inputTokens: 1500, outputTokens: 90, cachedTokens: 1200, reasoningTokens: 65 });
  });

  it("omits temperature on local models unless explicitly requested, sends reasoning_effort, and recovers from effort refusal", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_url: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      seenBodies.push(body);
      if ("reasoning_effort" in body) {
        return new Response(JSON.stringify({ error: { message: "Unknown field: reasoning_effort" } }), { status: 400 });
      }
      return sseResponse([{ choices: [{ delta: { content: "Ok" }, finish_reason: "stop" }] }]);
    }) as unknown as typeof fetch;

    const p = new OpenAiCompatibleProvider({
      baseUrl: "http://effort-reject.test/v1",
      model: "qwen4",
      local: true,
      enableThinking: true,
      localReasoningEffort: "max",
      fetchImpl,
    });
    const events = await collectBrain(p);
    assert.equal(seenBodies.length, 2);
    assert.equal("temperature" in seenBodies[0]!, false);
    assert.equal(seenBodies[0]!["reasoning_effort"], "max");
    assert.equal("reasoning_effort" in seenBodies[1]!, false);
    assert.equal(events.filter((e) => e.type === "text").map((e) => e.delta).join(""), "Ok");

    // Second request remembers reasoning_effort is unsupported and also respects explicit temperature.
    await collectBrain(p, { temperature: 0.25 });
    assert.equal(seenBodies.length, 3);
    assert.equal("reasoning_effort" in seenBodies[2]!, false);
    assert.equal(seenBodies[2]!["temperature"], 0.25);
  });

  it("classifies context-overflow errors ahead of tools-unsupported and parses token limits", async () => {
    const llamaErr = "request (18420 tokens) exceeds the available context size (16384 tokens) for tools prompt";
    assert.equal(CONTEXT_OVERFLOW_RE.test(llamaErr), true);
    assert.equal(parseContextLimitFromError(llamaErr), 16384);
    assert.equal(parseContextLimitFromError("maximum context length is 32768 tokens"), 32768);
    assert.equal(parseContextLimitFromError("n_ctx = 8192 is smaller than prompt"), 8192);

    const p = new OpenAiCompatibleProvider({
      baseUrl: "http://local-overflow.test/v1",
      model: "cellgemma",
      local: true,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ error: { message: llamaErr } }), { status: 400 })) as unknown as typeof fetch,
    });
    const events = await collectBrain(p, {
      tools: [{ name: "read_file", description: "read", parameters: { type: "object", properties: {} } }],
    });
    assert.equal(events[0]?.type, "error");
    assert.equal(events[0]?.type === "error" ? events[0].code : null, "context-overflow");
  });

  it("repairs malformed tool call JSON and recovers inline <tool_call> JSON/XML blocks", async () => {
    const valid = repairToolCallArguments('{"path":"src/app.ts"}');
    assert.equal(valid.repaired, false);
    assert.deepEqual(valid.parsed, { path: "src/app.ts" });

    const broken = '```json\n{ path: "a.txt", content: "line 1\nline 2", }\n```';
    const repaired = repairToolCallArguments(broken);
    assert.equal(repaired.repaired, true);
    assert.deepEqual(repaired.parsed, { path: "a.txt", content: "line 1\nline 2" });

    const known = new Set(["read_file", "edit_file"]);
    const xmlText =
      'Let me inspect.\n<tool_call>\n<function=read_file>\n<parameter=path>\nsrc/index.ts\n</parameter>\n<parameter=start_line>\n10\n</parameter>\n</function>\n</tool_call>\n<tool_call>{"name":"unknown_tool","arguments":{}}</tool_call>';
    const extracted = extractInlineToolCalls(xmlText, known);
    assert.equal(extracted.calls.length, 1);
    assert.equal(extracted.calls[0]?.name, "read_file");
    assert.deepEqual(JSON.parse(extracted.calls[0]!.arguments), { path: "src/index.ts", start_line: "10" });
    assert.match(extracted.cleanedText, /unknown_tool/);
    assert.doesNotMatch(extracted.cleanedText, /<function=read_file>/);

    // Streaming end-to-end recovery for inline <tool_call> when structured tool_calls are empty:
    const p = new OpenAiCompatibleProvider({
      baseUrl: "http://inline-tools.test/v1",
      model: "qwen4",
      local: true,
      fetchImpl: (async () =>
        sseResponse([
          {
            choices: [
              {
                delta: { content: 'Checking file.\n<tool_call>{"name":"read_file","arguments":{"path":"README.md"}}</tool_call>' },
                finish_reason: "stop",
              },
            ],
          },
        ])) as unknown as typeof fetch,
    });
    const evs = await collectBrain(p, {
      tools: [{ name: "read_file", description: "read", parameters: { type: "object", properties: { path: { type: "string" } } } }],
    });
    const toolEv = evs.find((e) => e.type === "tool");
    assert.equal(toolEv?.type === "tool" ? toolEv.call.name : null, "read_file");
    assert.deepEqual(evs.at(-1), { type: "done", reason: "tool" });
  });
});

describe("Local harness context budgeting, observation masking, splitting, and loop detection", () => {
  it("computes context-scaled budgets across 16K, 64K, and 128K models and clamps round max_tokens", () => {
    const b16 = computeHarnessBudget(16_384, { thinkingEnabled: true, effort: "max" });
    assert.equal(b16.maxOutputTokens, 4096);
    assert.ok(b16.pruneTriggerTokens < b16.compactTriggerTokens);
    assert.ok(b16.compactTriggerTokens <= 16_384 - b16.maxOutputTokens - 1024);
    assert.equal(b16.keepRecentToolMessages, 2);
    assert.equal(clampRoundMaxTokens(4096, 16_384, 14_000), 1872);

    const b128 = computeHarnessBudget(131_072, { thinkingEnabled: true, effort: "max" });
    assert.equal(b128.maxOutputTokens, 12_288);
    assert.equal(b128.keepRecentToolMessages, 4);
    assert.equal(b128.maxImagesPerCall, 24);
    assert.equal(b128.maxActiveToolImages, 48);

    const b256 = computeHarnessBudget(262_144, { thinkingEnabled: true, effort: "max" });
    assert.equal(b256.maxOutputTokens, 24_576);
    assert.equal(b256.keepRecentToolMessages, 8);
    assert.equal(b256.maxReadChars, 128_000);
    assert.equal(b256.maxImagesPerCall, 32);
    assert.equal(b256.maxActiveToolImages, 80);
    assert.equal(b256.maxActiveToolImageBatches, 8);
    assert.equal(b256.maxBatchImageBytes, 48 * 1024 * 1024);

    const b1m = computeHarnessBudget(1_048_576, { thinkingEnabled: true, effort: "high" });
    assert.equal(b1m.maxImagesPerCall, 48);
    assert.equal(b1m.maxActiveToolImages, 128);

    assert.equal(inferModelContextWindowTokens("gemini-2.5-pro"), 1_000_000);
    assert.equal(inferModelContextWindowTokens("gpt-4.1"), 1_000_000);
    assert.equal(inferModelContextWindowTokens("gpt-5"), 400_000);
    assert.equal(inferModelContextWindowTokens("o3"), 400_000);
    assert.equal(inferModelContextWindowTokens("claude-sonnet-4-20250514"), 200_000);
    assert.equal(inferModelContextWindowTokens("medgemma"), 262_144);
    assert.equal(inferModelContextWindowTokens("unsloth/medgemma-2-26b-a4b-it-gguf:UD-Q8_K_XL"), 262_144);
    assert.equal(inferModelContextWindowTokens("qwen4-long"), 262_144);
    assert.equal(inferModelContextWindowTokens("kimi-k2.5"), 262_144);
    assert.equal(inferModelContextWindowTokens("gemma-4-26b-a4b"), 262_144);
    assert.equal(inferModelContextWindowTokens("cellgemma"), 131_072);
    assert.equal(inferModelContextWindowTokens("unknown-custom-model"), null);

    assert.equal(computeContextPressure(96_000, 100_000), "blocked");
    assert.equal(computeContextPressure(80_000, 100_000), "warning");
    assert.equal(computeContextPressure(50_000, 100_000), "normal");
  });

  it("preserves head+tail context on oversized tool outputs and prunes only stale tool observations", () => {
    const bigLog = `START LINE\n${"x".repeat(800)}\nTAIL ERROR: assertion failed`;
    const cmdCut = truncateToolOutput(bigLog, 500, "command");
    assert.match(cmdCut, /^START LINE/);
    assert.match(cmdCut, /TAIL ERROR: assertion failed$/);
    assert.match(cmdCut, /omitted/);

    const history: ChatMessage[] = [
      { role: "user", content: "Inspect codebase" },
      { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "read_file", arguments: '{"path":"a.ts"}' }] },
      { role: "tool", toolCallId: "t1", name: "read_file", content: "A".repeat(2000) },
      { role: "assistant", content: "", toolCalls: [{ id: "t2", name: "read_file", arguments: '{"path":"b.ts"}' }] },
      { role: "tool", toolCallId: "t2", name: "read_file", content: "B".repeat(2000) },
      { role: "assistant", content: "", toolCalls: [{ id: "t3", name: "read_file", arguments: '{"path":"c.ts"}' }] },
      { role: "tool", toolCallId: "t3", name: "read_file", content: "C".repeat(2000) },
    ];
    const pruned = pruneStaleToolResults(history, { keepRecentToolMessages: 2, minChars: 600 });
    assert.equal(pruned.prunedCount, 1);
    assert.match(pruned.history[2]!.content, /^\[Pruned older read_file output/);
    assert.equal(pruned.history[4]!.content, "B".repeat(2000));
    assert.equal(pruned.history[6]!.content, "C".repeat(2000));

    // Re-running leaves the already-pruned tombstone untouched for prefix-cache stability.
    const second = pruneStaleToolResults(pruned.history, { keepRecentToolMessages: 2, minChars: 600 });
    assert.equal(second.prunedCount, 0);
  });

  it("splits single-turn multi-tool histories safely and bounds summarizer payloads", () => {
    const history: ChatMessage[] = [
      { role: "user", content: "Inspect everything carefully" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read_file", arguments: '{"path":"one.ts"}' }] },
      { role: "tool", toolCallId: "c1", name: "read_file", content: "1".repeat(4000) },
      { role: "assistant", content: "", toolCalls: [{ id: "c2", name: "read_file", arguments: '{"path":"two.ts"}' }] },
      { role: "tool", toolCallId: "c2", name: "read_file", content: "2".repeat(4000) },
      { role: "assistant", content: "", toolCalls: [{ id: "c3", name: "read_file", arguments: '{"path":"three.ts"}' }] },
      { role: "tool", toolCallId: "c3", name: "read_file", content: "3".repeat(4000) },
    ];
    const split = findSafeCompactionSplit(history, 2, false);
    assert.ok(split);
    assert.notEqual(split.tail[0]?.role, "tool", "never leaves an orphan tool message in tail");
    assert.ok(split.prefix.length >= 3);

    const summarizerMsgs = preparePrefixForSummarizer(history, 1500);
    assert.ok(estimateConversationTokens("", [], summarizerMsgs) <= 1500);
  });

  it("strips leaked think tags and triggers loop warnings only without intervening writes", () => {
    assert.equal(stripResidualThinkTags("<think>secret</think>\nFinal answer"), "Final answer");
    assert.equal(stripResidualThinkTags("Partial <think>unclosed"), "Partial");

    const guard = new ToolLoopGuard();
    assert.equal(guard.record("read_file", { path: "x.ts" }, false), null);
    assert.equal(guard.record("read_file", { path: "x.ts" }, false), null);
    assert.match(guard.record("read_file", { path: "x.ts" }, false) ?? "", /Loop warning/);

    // Successful edit resets read counters.
    assert.equal(guard.record("edit_file", { path: "x.ts" }, false), null);
    assert.equal(guard.record("read_file", { path: "x.ts" }, false), null);

    // Repeating failing call warns on 2nd failure.
    assert.equal(guard.record("shell", { command: "bad" }, true), null);
    assert.match(guard.record("shell", { command: "bad" }, true) ?? "", /failed 2 times/);
  });
});

describe("ApiAgentHost end-to-end local-model harness and guaranteed compaction", () => {
  // The timeout is a hang guard, far above any run: nothing this test checks has a deadline.
  it("resolves context limits for every model, refreshes on setModel, records per-call usage, and runs mid-turn compaction with summary", { timeout: 300_000 }, async () => {
    const workDir = await mkdtemp(join(tmpdir(), "ancilla-harness-work-"));
    const dbPath = join(workDir, "journal.db");
    const store = new AncillaStore(dbPath);
    const journal = store.sessionJournal();
    try {
      await writeFile(join(workDir, "big-a.txt"), Array.from({ length: 120 }, (_, i) => `A line ${i + 1}: ${"alpha ".repeat(18)}`).join("\n"));
      await writeFile(join(workDir, "big-b.txt"), Array.from({ length: 120 }, (_, i) => `B line ${i + 1}: ${"beta ".repeat(18)}`).join("\n"));
      await writeFile(join(workDir, "big-c.txt"), Array.from({ length: 120 }, (_, i) => `C line ${i + 1}: ${"gamma ".repeat(18)}`).join("\n"));

      const seenRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
      let agentRound = 0;

      const fetchImpl: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url.endsWith("/models")) {
          return new Response(
            JSON.stringify({
              object: "list",
              data: [
                { id: "qwen4-long", context_length: 131072 },
                { id: "local-8k", context_length: 8192 },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seenRequests.push({ url, body });
        const hasTools = Array.isArray(body["tools"]) && body["tools"].length > 0;
        if (!hasTools) {
          return sseResponse([
            {
              choices: [
                {
                  delta: { content: "Gathered contents of big-a.txt, big-b.txt, and big-c.txt cleanly." },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 900, completion_tokens: 24 },
            },
          ]);
        }

        agentRound += 1;
        const analysisNote = (tag: string) => `${tag}: ${"verified structural note ".repeat(95)}`;
        if (agentRound === 1) {
          return sseResponse([
            {
              choices: [
                {
                  delta: {
                    content: analysisNote("Stage 1"),
                    tool_calls: [{ index: 0, id: "tc_1", function: { name: "read_file", arguments: JSON.stringify({ path: "big-a.txt" }) } }],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: { prompt_tokens: 600, completion_tokens: 720 },
            },
          ]);
        }
        if (agentRound === 2) {
          return sseResponse([
            {
              choices: [
                {
                  delta: {
                    content: analysisNote("Stage 2"),
                    tool_calls: [{ index: 0, id: "tc_2", function: { name: "read_file", arguments: JSON.stringify({ path: "big-b.txt" }) } }],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              timings: { cache_n: 500 },
              usage: { prompt_tokens: 2900, completion_tokens: 720 },
            },
          ]);
        }
        if (agentRound === 3) {
          return sseResponse([
            {
              choices: [
                {
                  delta: {
                    content: analysisNote("Stage 3"),
                    tool_calls: [{ index: 0, id: "tc_3", function: { name: "read_file", arguments: JSON.stringify({ path: "big-c.txt" }) } }],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              timings: { cache_n: 2000 },
              usage: { prompt_tokens: 5200, completion_tokens: 720 },
            },
          ]);
        }
        return sseResponse([
          {
            choices: [{ delta: { content: "All three files evaluated after mid-turn compaction." }, finish_reason: "stop" }],
            timings: { cache_n: 400 },
            usage: { prompt_tokens: 1800, completion_tokens: 30 },
          },
        ]);
      };

      const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
      const host = new ApiAgentHost({
        accountName: "calderon-workstation",
        apiKind: "openai",
        baseUrl: "http://127.0.0.1:8787/api/mesh/v1",
        defaultModelId: "qwen4-long",
        local: true,
        journal,
        workingMemoryCompactor: (_sess, msgs) => `<working-memory-packet version="1">Count:${msgs.length}</working-memory-packet>`,
        resolveApiKey: () => null,
        fetchImpl,
      });
      await host.start("test");
      let completeTurn!: () => void;
      const turnCompleted = new Promise<void>((resolve) => {
        completeTurn = resolve;
      });
      host.connection.onNotification((n) => {
        notifications.push({ method: n.method, params: (n.params ?? {}) as Record<string, unknown> });
        if (n.method === "turn/completed") completeTurn();
      });

      const started = (await host.connection.command("session/start", {
        workspaceRoot: workDir,
        modelId: "qwen4-long",
        approvalMode: "allowAll",
      })) as { session: { sessionId: string } };
      const sessionId = started.session.sessionId;

      // Switch to 8192-window model before turn and verify immediate metadata update.
      await host.connection.command("session/setModel", { sessionId, model: "local-8k" });
      await host.connection.command("turn/start", {
        sessionId,
        input: [{ type: "text", text: "Evaluate big-a, big-b, big-c and summarize." }],
        reasoningEffort: "max",
      });

      // The turn itself is awaited, with no time budget: every journal append is a SQLite commit, and on a runner with
      // a slow disk this turn's commits alone take longer than a polling deadline allows.
      await turnCompleted;

      const done = notifications.find((n) => n.method === "turn/completed");
      assert.equal(done?.params["error"], undefined);

      // Should have emitted a durable compaction item mid-turn and kept BOTH packet + LLM summary.
      const compactionCompleted = notifications.find(
        (n) =>
          n.method === "item/completed" &&
          (n.params["item"] as Record<string, unknown> | undefined)?.["kind"] === "compaction",
      );
      assert.ok(compactionCompleted, "expected durable auto-compaction item");
      const cmpItem = compactionCompleted.params["item"] as Record<string, unknown>;
      assert.equal(cmpItem["trigger"], "auto");
      assert.equal(cmpItem["outcome"], "compacted");
      assert.ok(Number(cmpItem["tokensBefore"]) > Number(cmpItem["tokensAfter"]));
      assert.match(String(cmpItem["text"]), /<working-memory-packet/);
      assert.match(String(cmpItem["text"]), /Summary:/);

      // Per-round usage events: promptTokens should match individual round prompt sizes, NOT summed cumulative total.
      const tokenEvents = notifications.filter((n) => n.method === "session/tokenUsage");
      assert.equal(tokenEvents.length, 4);
      const lastTokenEv = tokenEvents[tokenEvents.length - 1]!.params;
      assert.equal(lastTokenEv["promptTokens"], 1800);
      assert.equal(lastTokenEv["contextWindowTokens"], 8192);
      assert.equal((lastTokenEv["usage"] as Record<string, unknown>)["cacheReadTokens"], 400);

      // Verify post-compaction agent call actually saw compacted context.
      const lastAgentCall = seenRequests.at(-1)!;
      assert.ok(
        JSON.stringify(lastAgentCall.body["messages"]).includes("Gathered contents of big-a.txt"),
        "post-compaction model call receives semantic summary",
      );

      // Verify journal rebuild on a fresh ApiAgentHost instance starts from the compaction checkpoint.
      const hostReopened = new ApiAgentHost({
        accountName: "calderon-workstation",
        apiKind: "openai",
        baseUrl: "http://127.0.0.1:8787/api/mesh/v1",
        defaultModelId: "local-8k",
        local: true,
        journal,
        resolveApiKey: () => null,
        fetchImpl,
      });
      await hostReopened.start("test");
      await hostReopened.connection.command("session/resume", { sessionId, workspaceRoot: workDir });
      const reopenedHistory = (hostReopened as unknown as { histories: Map<string, ChatMessage[]> }).histories.get(sessionId) ?? [];
      assert.match(reopenedHistory[0]?.content ?? "", /\[Compacted prior context\]/);
      assert.ok(reopenedHistory.length <= 5, "journal hydration does not replay pre-compaction turns");

      await hostReopened.close();
      await host.close();
    } finally {
      store.close();
      await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("applies Tier-2 pruning and mid-turn compaction even when workingMemoryCompactor is absent, and injects loop warnings", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "ancilla-tier2-"));
    try {
      await writeFile(join(workDir, "chunk.txt"), "Z".repeat(2600));
      let round = 0;
      const seenToolBodies: Array<Array<{ role: string; name?: string; content: string }>> = [];
      const host = new ApiAgentHost({
        accountName: "local",
        apiKind: "openai",
        baseUrl: "http://127.0.0.1:9999/v1",
        defaultModelId: "qwen4",
        local: true,
        resolveApiKey: () => null,
        brainFactory: () => ({
          id: "test:tier2",
          label: "tier2",
          capabilities: { tools: true, speculative: true, local: true },
          async *stream(req) {
            if (req.tools.length === 0) {
              yield { type: "text", delta: "Summary without external compactor." };
              yield { type: "done", reason: "stop" };
              return;
            }
            round += 1;
            seenToolBodies.push(
              req.messages.map((m) => ({
                role: m.role,
                ...(m.role === "tool" ? { name: m.name } : {}),
                content: m.content,
              })),
            );
            if (round <= 4) {
              // Call identical read_file multiple times to exercise both Tier-2 pruning and ToolLoopGuard.
              yield {
                type: "tool",
                call: { id: `c_${round}`, name: "read_file", arguments: JSON.stringify({ path: "chunk.txt" }) },
              };
              yield { type: "done", reason: "tool" };
              return;
            }
            yield { type: "text", delta: "Finished after Tier-2 prune and loop warning." };
            yield { type: "done", reason: "stop" };
          },
        }),
      });
      await host.start("test");
      const evs: Array<{ method: string; params: Record<string, unknown> }> = [];
      host.connection.onNotification((n) => evs.push({ method: n.method, params: (n.params ?? {}) as Record<string, unknown> }));
      const started = (await host.connection.command("session/start", { workspaceRoot: workDir, approvalMode: "allowAll" })) as {
        session: { sessionId: string };
      };
      // Set a 4096-token window so ~2,600 chars (~760 tok) per read_file crosses Tier-2 (60% = 2457 tok) and Tier-3 cleanly.
      const runtime = (host as unknown as { runtime: { getSession: (id: string) => { contextWindowTokens: number | null } } }).runtime;
      runtime.getSession(started.session.sessionId).contextWindowTokens = 4096;

      await host.connection.command("turn/start", {
        sessionId: started.session.sessionId,
        input: [{ type: "text", text: "Keep reading chunk.txt until complete." }],
      });
      await waitFor(() => evs.some((e) => e.method === "turn/completed"), "tier-2 & loop warning turn completion");
      assert.equal(evs.find((e) => e.method === "turn/completed")?.params["error"], undefined);

      // Confirm either Tier-2 pruned tombstone OR mid-turn compaction occurred and loop warning fired on 3rd read_file.
      const sawPruneOrCompact =
        seenToolBodies.some((msgs) => msgs.some((m) => m.role === "tool" && m.content.includes("[Pruned older read_file"))) ||
        evs.some((e) => e.method === "item/completed" && (e.params["item"] as Record<string, unknown>)["kind"] === "compaction");
      assert.ok(sawPruneOrCompact, "expected Tier-2 pruning or mid-turn auto-compaction without external compactor");
      assert.ok(
        seenToolBodies.some((msgs) => msgs.some((m) => m.role === "tool" && m.content.includes("Loop warning:"))),
        "expected ToolLoopGuard warning after 3 identical read_file calls",
      );

      await host.close();
    } finally {
      await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("recovers automatically from HTTP 400 context-overflow, thinking length exhaustion, and max-round wrap-up", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "ancilla-overflow-"));
    try {
      await writeFile(join(workDir, "notes.txt"), Array.from({ length: 80 }, (_, i) => `Line ${i + 1}: important record`).join("\n"));

      // Case 1: Overflow recovery + self-calibrating limit to 8192 + read_file start_line/end_line
      let callNum = 0;
      const hostOverflow = new ApiAgentHost({
        accountName: "local",
        apiKind: "openai",
        baseUrl: "http://127.0.0.1:9999/v1",
        defaultModelId: "local-small",
        local: true,
        resolveApiKey: () => null,
        brainFactory: () => ({
          id: "test:small",
          label: "small",
          capabilities: { tools: true, speculative: true, local: true },
          async *stream(req) {
            callNum += 1;
            if (req.tools.length === 0) {
              yield { type: "text", delta: "Compacted summary of notes.txt." };
              yield { type: "done", reason: "stop" };
              return;
            }
            if (callNum === 1) {
              yield {
                type: "tool",
                call: { id: "r1", name: "read_file", arguments: JSON.stringify({ path: "notes.txt", start_line: 10, end_line: 12 }) },
              };
              yield { type: "done", reason: "tool" };
              return;
            }
            if (callNum === 2) {
              yield {
                type: "error",
                message: "The model answered 400: request (9200 tokens) exceeds the available context size (8192 tokens)",
                retryable: false,
                code: "context-overflow",
              };
              return;
            }
            yield { type: "text", delta: "Recovered smoothly after overflow compaction." };
            yield { type: "usage", inputTokens: 900, outputTokens: 20 };
            yield { type: "done", reason: "stop" };
          },
        }),
      });
      await hostOverflow.start("test");
      const evs: Array<{ method: string; params: Record<string, unknown> }> = [];
      hostOverflow.connection.onNotification((n) => evs.push({ method: n.method, params: (n.params ?? {}) as Record<string, unknown> }));
      const s1 = (await hostOverflow.connection.command("session/start", { workspaceRoot: workDir, approvalMode: "allowAll" })) as {
        session: { sessionId: string; contextWindowTokens?: number };
      };
      await hostOverflow.connection.command("turn/start", { sessionId: s1.session.sessionId, input: [{ type: "text", text: "Read lines 10-12." }] });
      await waitFor(() => evs.some((e) => e.method === "turn/completed"), "overflow recovery turn completion");

      assert.equal(evs.find((e) => e.method === "turn/completed")?.params["error"], undefined);
      const readItem = evs.find(
        (e) => e.method === "item/completed" && (e.params["item"] as Record<string, unknown>)["kind"] === "toolCall",
      )?.params["item"] as Record<string, unknown>;
      assert.match(String(readItem["visibleOutput"]), /\[notes\.txt lines 10-12 of 80\]/);
      assert.match(String(readItem["visibleOutput"]), /Line 10: important record/);
      const usageCtx = evs.filter((e) => e.method === "session/contextUsage").at(-1)?.params;
      assert.equal(usageCtx?.["windowTokens"], 8192, "overflow parser self-calibrated context window limit");

      // Case 2: finish_reason === "length" with empty text recovers via non-thinking follow-up call
      let lenCall = 0;
      const hostLen = new ApiAgentHost({
        accountName: "local",
        apiKind: "openai",
        baseUrl: "http://127.0.0.1:9999/v1",
        defaultModelId: "qwen4",
        local: true,
        resolveApiKey: () => null,
        brainFactory: () => ({
          id: "test:len",
          label: "len",
          capabilities: { tools: true, speculative: true, local: true },
          async *stream() {
            lenCall += 1;
            if (lenCall === 1) {
              yield { type: "thought", delta: "Deep thinking used full budget..." };
              yield { type: "done", reason: "length" };
              return;
            }
            yield { type: "text", delta: "Concise recovered answer." };
            yield { type: "done", reason: "stop" };
          },
        }),
      });
      await hostLen.start("test");
      const lenEvs: Array<{ method: string; params: Record<string, unknown> }> = [];
      hostLen.connection.onNotification((n) => lenEvs.push({ method: n.method, params: (n.params ?? {}) as Record<string, unknown> }));
      const s2 = (await hostLen.connection.command("session/start", { workspaceRoot: workDir })) as { session: { sessionId: string } };
      await hostLen.connection.command("turn/start", {
        sessionId: s2.session.sessionId,
        input: [{ type: "text", text: "Answer directly." }],
        reasoningEffort: "max",
      });
      await waitFor(() => lenEvs.some((e) => e.method === "turn/completed"), "length recovery turn completion");
      assert.ok(lenEvs.some((e) => e.method === "item/completed" && (e.params["item"] as Record<string, unknown>)["text"] === "Concise recovered answer."));

      // Case 3: Hitting MAX_TOOL_ROUNDS still triggers guaranteed final synthesis round with tools: []
      let stepCall = 0;
      const hostMaxRounds = new ApiAgentHost({
        accountName: "local",
        apiKind: "openai",
        baseUrl: "http://127.0.0.1:9999/v1",
        defaultModelId: "qwen4",
        local: true,
        resolveApiKey: () => null,
        brainFactory: () => ({
          id: "test:rounds",
          label: "rounds",
          capabilities: { tools: true, speculative: true, local: true },
          async *stream(req) {
            stepCall += 1;
            if (req.tools.length === 0) {
              yield { type: "text", delta: `Final synthesis after ${stepCall - 1} rounds.` };
              yield { type: "done", reason: "stop" };
              return;
            }
            yield {
              type: "tool",
              call: { id: `loop_${stepCall}`, name: "list_folder", arguments: JSON.stringify({ path: "." }) },
            };
            yield { type: "done", reason: "tool" };
          },
        }),
      });
      await hostMaxRounds.start("test");
      const maxEvs: Array<{ method: string; params: Record<string, unknown> }> = [];
      hostMaxRounds.connection.onNotification((n) => maxEvs.push({ method: n.method, params: (n.params ?? {}) as Record<string, unknown> }));
      const s3 = (await hostMaxRounds.connection.command("session/start", { workspaceRoot: workDir, approvalMode: "allowAll" })) as { session: { sessionId: string } };
      await hostMaxRounds.connection.command("turn/start", { sessionId: s3.session.sessionId, input: [{ type: "text", text: "Loop check." }] });
      await waitFor(() => maxEvs.some((e) => e.method === "turn/completed"), "max rounds final synthesis completion");
      const synthItem = maxEvs.find(
        (e) =>
          e.method === "item/completed" &&
          (e.params["item"] as Record<string, unknown>)["kind"] === "agentMessage" &&
          String((e.params["item"] as Record<string, unknown>)["text"]).includes("Final synthesis"),
      );
      assert.ok(synthItem, "expected final synthesis message after tool step limit");

      await hostMaxRounds.close();
      await hostLen.close();
      await hostOverflow.close();
    } finally {
      await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("refreshes contextWindowTokens after round 0 when an unloaded model auto-loads and begins advertising context_length", async () => {
    let completionsCalled = false;
    const fetchImpl: typeof fetch = async (input) => {
      if (String(input).endsWith("/models")) {
        return new Response(
          JSON.stringify({
            object: "list",
            data: completionsCalled
              ? [{ id: "auto-loaded-model", context_length: 16384 }]
              : [{ id: "auto-loaded-model" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      completionsCalled = true;
      return sseResponse([
        { choices: [{ delta: { content: "Auto-loaded reply." }, finish_reason: "stop" }], usage: { prompt_tokens: 400, completion_tokens: 20 } },
      ]);
    };

    const host = new ApiAgentHost({
      accountName: "local",
      apiKind: "openai",
      baseUrl: "http://127.0.0.1:8787/api/mesh/v1",
      defaultModelId: "auto-loaded-model",
      local: true,
      resolveApiKey: () => null,
      fetchImpl,
    });
    await host.start("test");
    const evs: Array<{ method: string; params: Record<string, unknown> }> = [];
    host.connection.onNotification((n) => evs.push({ method: n.method, params: (n.params ?? {}) as Record<string, unknown> }));

    const started = (await host.connection.command("session/start", { workspaceRoot: "" })) as {
      session: { sessionId: string };
    };
    await host.connection.command("turn/start", {
      sessionId: started.session.sessionId,
      input: [{ type: "text", text: "Say hello." }],
    });
    await waitFor(() => evs.some((e) => e.method === "turn/completed"), "post-load context refresh turn completion");

    const ctxEv = evs.filter((e) => e.method === "session/contextUsage").at(-1)?.params;
    assert.equal(ctxEv?.["windowTokens"], 16384);
    assert.equal(ctxEv?.["usedTokens"], 420);
    await host.close();
  });

  it("gates visual-only models with tools=[] and exposes visual generation, edit, and upscale tools to chat models", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "ancilla-visual-tools-"));
    try {
      const samplePng = Buffer.from("89504e470d0a1a0aSAMPLE", "utf8");
      await writeFile(join(workDir, "input.png"), samplePng);

      const postedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
      const seenToolNamesByCall: string[][] = [];

      const fetchImpl = (async (url: unknown, init?: { method?: string; body?: unknown }) => {
        const u = String(url);
        if (u.endsWith("/v1/models")) {
          return new Response(
            JSON.stringify({
              object: "list",
              data: [
                { id: "medgemma", context_length: 16384 },
                { id: "nemotron-image", capabilities: ["image-generation"], ready: true },
                { id: "sensenova-u1.6", capabilities: ["image-generation", "image-editing"], ready: true },
                { id: "kandinsky-imagesr", capabilities: ["image-upscaling"], ready: true },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (u.endsWith("/v1/images/generations") || u.endsWith("/v1/images/edits")) {
          const parsedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          postedRequests.push({ url: u, body: parsedBody });
          return new Response(
            JSON.stringify({
              data: [
                {
                  url: "/api/mesh/media/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png",
                  ...(parsedBody["include_b64"] ? { b64_json: samplePng.toString("base64") } : {}),
                  width: 1024,
                  height: 1024,
                  model: String(parsedBody["model"] ?? "sensenova-u1.6"),
                  elapsed_s: 1.5,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch;

      // 1. Visual-only model selected in ModelPicker must receive empty tools=[]
      let visualPromptCall = 0;
      const visualOnlyHost = new ApiAgentHost({
        accountName: "local",
        apiKind: "openai",
        baseUrl: "http://127.0.0.1:8787/api/mesh/v1",
        defaultModelId: "nemotron-image",
        local: true,
        resolveApiKey: () => null,
        fetchImpl,
        brainFactory: () => ({
          id: "test:nemotron",
          label: "nemotron-image",
          capabilities: { tools: true, speculative: false, local: true },
          async *stream(req) {
            visualPromptCall += 1;
            seenToolNamesByCall.push(req.tools.map((t) => t.name));
            yield { type: "text", delta: "![Generated image](/api/mesh/media/11111111-1111-1111-1111-111111111111.png)" };
            yield { type: "done", reason: "stop" };
          },
        }),
      });
      await visualOnlyHost.start("test");
      const vEvs: Array<{ method: string; params: Record<string, unknown> }> = [];
      visualOnlyHost.connection.onNotification((n) => vEvs.push({ method: n.method, params: (n.params ?? {}) as Record<string, unknown> }));
      const vs = (await visualOnlyHost.connection.command("session/start", { workspaceRoot: workDir, modelId: "nemotron-image" })) as {
        session: { sessionId: string };
      };
      await visualOnlyHost.connection.command("turn/start", {
        sessionId: vs.session.sessionId,
        input: [{ type: "text", text: "A clean botanical illustration" }],
      });
      await waitFor(() => vEvs.some((e) => e.method === "turn/completed"), "visual-only turn completion");
      assert.equal(visualPromptCall, 1);
      assert.deepEqual(seenToolNamesByCall[0], []);
      await visualOnlyHost.close();

      // 2. Chat model alongside visual models gets generate_image, edit_image, upscale_image & can execute them
      let chatCall = 0;
      const chatHost = new ApiAgentHost({
        accountName: "local",
        apiKind: "openai",
        baseUrl: "http://127.0.0.1:8787/api/mesh/v1",
        defaultModelId: "medgemma",
        local: true,
        resolveApiKey: () => null,
        fetchImpl,
        brainFactory: () => ({
          id: "test:medgemma",
          label: "medgemma",
          capabilities: { tools: true, speculative: false, local: true },
          async *stream(req) {
            chatCall += 1;
            seenToolNamesByCall.push(req.tools.map((t) => t.name));
            if (chatCall === 1) {
              yield {
                type: "tool",
                call: {
                  id: "vg1",
                  name: "generate_image",
                  arguments: JSON.stringify({ prompt: "fluorescent microscope cell", size: "1024x1024" }),
                },
              };
              yield {
                type: "tool",
                call: {
                  id: "ve1",
                  name: "edit_image",
                  arguments: JSON.stringify({ prompt: "increase contrast", output_path: "out/edited.png" }),
                },
              };
              yield {
                type: "tool",
                call: {
                  id: "vu1",
                  name: "upscale_image",
                  arguments: JSON.stringify({ image_path: "input.png", scale: 2, creativity: 5, output_path: "out/upscaled.png" }),
                },
              };
              yield { type: "done", reason: "tool" };
              return;
            }
            if (chatCall === 2) {
              yield { type: "text", delta: "Done generating, editing, and upscaling." };
              yield { type: "done", reason: "stop" };
              return;
            }
            // Third turn tests denyUnmatched blocking output_path write
            if (chatCall === 3) {
              yield {
                type: "tool",
                call: {
                  id: "vg_deny",
                  name: "generate_image",
                  arguments: JSON.stringify({ prompt: "should block file save", output_path: "out/blocked.png" }),
                },
              };
              yield { type: "done", reason: "tool" };
              return;
            }
            yield { type: "text", delta: "Handled denied write." };
            yield { type: "done", reason: "stop" };
          },
        }),
      });
      await chatHost.start("test");
      const cEvs: Array<{ method: string; params: Record<string, unknown> }> = [];
      chatHost.connection.onNotification((n) => cEvs.push({ method: n.method, params: (n.params ?? {}) as Record<string, unknown> }));
      const cs = (await chatHost.connection.command("session/start", {
        workspaceRoot: workDir,
        modelId: "medgemma",
        approvalMode: "allowAll",
      })) as { session: { sessionId: string } };
      await chatHost.connection.command("turn/start", {
        sessionId: cs.session.sessionId,
        input: [
          { type: "text", text: "Generate, edit attached image, and upscale input.png." },
          { type: "image", base64Data: samplePng.toString("base64"), mediaType: "image/png" },
        ],
      });
      await waitFor(() => cEvs.some((e) => e.method === "turn/completed"), "chat visual tools turn completion");

      const offered = seenToolNamesByCall[1] ?? [];
      assert.ok(offered.includes("generate_image"));
      assert.ok(offered.includes("edit_image"));
      assert.ok(offered.includes("upscale_image"));

      assert.equal(postedRequests.length, 3);
      assert.match(postedRequests[0]!.url, /\/v1\/images\/generations$/);
      assert.equal(postedRequests[0]!.body["model"], "sensenova-u1.6");
      assert.match(postedRequests[1]!.url, /\/v1\/images\/edits$/);
      assert.equal(postedRequests[1]!.body["image_b64"], samplePng.toString("base64"));
      assert.equal(postedRequests[1]!.body["include_b64"], true);
      assert.match(postedRequests[2]!.url, /\/v1\/images\/edits$/);
      assert.equal(postedRequests[2]!.body["model"], "kandinsky-imagesr");
      assert.equal(postedRequests[2]!.body["upscale_factor"], 2);
      assert.equal(postedRequests[2]!.body["creativity"], 5);

      const { readFile: fsReadFile, access: fsAccess } = await import("node:fs/promises");
      assert.deepEqual(await fsReadFile(join(workDir, "out/edited.png")), samplePng);
      assert.deepEqual(await fsReadFile(join(workDir, "out/upscaled.png")), samplePng);

      const toolOutputs = cEvs
        .filter((e) => e.method === "item/completed" && (e.params["item"] as Record<string, unknown>)["kind"] === "toolCall")
        .map((e) => String((e.params["item"] as Record<string, unknown>)["visibleOutput"]));
      assert.ok(toolOutputs.some((s) => s.includes("![Generated image](/api/mesh/media/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png)")));
      assert.ok(toolOutputs.some((s) => s.includes("Saved to out/edited.png")));
      assert.ok(toolOutputs.some((s) => s.includes("Saved to out/upscaled.png")));

      // Verify output_path requires write approval gating under denyUnmatched
      cEvs.length = 0;
      const csDeny = (await chatHost.connection.command("session/start", {
        workspaceRoot: workDir,
        modelId: "medgemma",
        approvalMode: "denyUnmatched",
      })) as { session: { sessionId: string } };
      await chatHost.connection.command("turn/start", {
        sessionId: csDeny.session.sessionId,
        input: [{ type: "text", text: "Try saving without write approval." }],
      });
      await waitFor(() => cEvs.some((e) => e.method === "turn/completed"), "denyUnmatched output_path turn completion");
      assert.equal(postedRequests.length, 3, "denied write must abort before calling image endpoint");
      await assert.rejects(() => fsAccess(join(workDir, "out/blocked.png")));
      const deniedToolOut = cEvs
        .filter((e) => e.method === "item/completed" && (e.params["item"] as Record<string, unknown>)["kind"] === "toolCall")
        .map((e) => String((e.params["item"] as Record<string, unknown>)["visibleOutput"]));
      assert.ok(deniedToolOut.some((s) => /Denied by session approval mode/.test(s)));

      await chatHost.close();
    } finally {
      await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

function makePngBuffer(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 2;
  return buf;
}

function makeJpegBuffer(width: number, height: number): Buffer {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ]);
}

function makeGifBuffer(width: number, height: number): Buffer {
  const buf = Buffer.alloc(11);
  buf.write("GIF89a", 0, "ascii");
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  buf[10] = 0x3b;
  return buf;
}

function makeWebpVp8xBuffer(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  buf[24] = wMinus1 & 0xff;
  buf[25] = (wMinus1 >> 8) & 0xff;
  buf[26] = (wMinus1 >> 16) & 0xff;
  buf[27] = hMinus1 & 0xff;
  buf[28] = (hMinus1 >> 8) & 0xff;
  buf[29] = (hMinus1 >> 16) & 0xff;
  return buf;
}

function makeWebpVp8lBuffer(width: number, height: number): Buffer {
  const buf = Buffer.alloc(25);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(17, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8L", 12, "ascii");
  buf.writeUInt32LE(5, 16);
  buf[20] = 0x2f;
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  buf.writeUInt32LE(bits >>> 0, 21);
  return buf;
}

function makeWebpVp8LossyBuffer(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8 ", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  buf[23] = 0x9d;
  buf[24] = 0x01;
  buf[25] = 0x2a;
  buf.writeUInt16LE(width & 0x3fff, 26);
  buf.writeUInt16LE(height & 0x3fff, 28);
  return buf;
}

describe("Deferred-narration continuation, raster sniffing, and workspace image viewing", () => {
  it("detects deferred future-action narration without false positives on answers, questions, or blockers", () => {
    const screenshotNarration = [
      "I have identified the image directories. I will now analyze the images across the available series: serie-01 through serie-05 within the C:\\Users\\aleff\\Exames\\Rosalva\\2026-12-07\\TC-torax-JPEG folder.",
      "",
      "I will begin by inspecting the contents of serie-01.",
    ].join("\n");
    assert.equal(detectDeferredContinuation(screenshotNarration, { hasTools: true, executedAnyTools: true }).shouldContinue, true);
    assert.equal(detectDeferredContinuation(screenshotNarration, { hasTools: false }).shouldContinue, false);

    const positives = [
      "Let me check `serie-01` and list the files inside.",
      "Next, I will inspect the remaining axial slices in serie-02.",
      "I'm going to read `packages/server/src/server.ts` now.",
      "Now proceeding to analyze the remaining series.",
      "Agora vou analisar as imagens da serie-01.",
      "Ahora voy a inspeccionar los archivos del directorio.",
      "Inspecting `serie-01`:",
      "**Next**, I will begin by examining `config.json`.",
    ];
    for (const sample of positives) {
      assert.equal(detectDeferredContinuation(sample, { hasTools: true }).shouldContinue, true, `expected continuation for: ${sample}`);
    }

    const negatives = [
      "I inspected all 5 series and found no acute pulmonary embolism.",
      "Would you like me to inspect `serie-02` next?",
      "I found the configuration files in `src/`. Let me know if you want me to analyze them.",
      "Here are the summary findings.\n\nIf you'd like, I can also inspect the other directories.",
      "I am unable to access or view image files stored in local directories. You will need to provide them directly in the chat as attachments.",
      "If tests fail, I will inspect the stderr logs.",
      "Next, you can run `npm test` to verify your changes.",
      "I would inspect `serie-01`, except that directory does not exist.",
      "I will analyze the directories below.\n\nSummary:\n- `serie-01`: normal lungs\n\nDisclaimer: I am an AI, not a physician.",
      "",
    ];
    for (const sample of negatives) {
      assert.equal(detectDeferredContinuation(sample, { hasTools: true }).shouldContinue, false, `unexpected continuation for: ${sample}`);
    }

    // Case 1 from screenshot: deferred narration followed by trailing medical/AI disclaimer
    const disclaimerWrapped = [
      "I will now proceed to inspect subsequent slices from `serie-01` to further characterize the mass.",
      "",
      "**Note:** I am an AI and cannot provide a medical diagnosis. A definitive diagnosis requires evaluation by a qualified radiologist and correlation with clinical data.",
    ].join("\n");
    assert.equal(detectDeferredContinuation(disclaimerWrapped, { hasTools: true, executedAnyTools: true }).shouldContinue, true);
    const singleNewlineDisclaimer =
      "I will now proceed to inspect subsequent slices from `serie-01`.\n**Note:** I am an AI and cannot provide a medical diagnosis.";
    assert.equal(detectDeferredContinuation(singleNewlineDisclaimer, { hasTools: true }).shouldContinue, true);

    // Case 2 from screenshot: permission pause in YOLO mode overrides confirmation gating, but yields in non-YOLO mode or on choice prompts
    const yoloPermissionPause = [
      "Yes, I can access all the images in the specified directories.",
      "",
      "I can continue the analysis by reading the images from `serie-01` through `serie-05` in batches. Would you like me to proceed with examining more slices to further characterize the mass and the surrounding anatomy?",
    ].join("\n");
    assert.deepEqual(detectDeferredContinuation(yoloPermissionPause, { hasTools: true, yoloMode: false }), {
      shouldContinue: false,
      reason: null,
    });
    assert.deepEqual(detectDeferredContinuation(yoloPermissionPause, { hasTools: true, yoloMode: true }), {
      shouldContinue: true,
      reason: "yolo-permission-pause",
    });

    for (const choicePrompt of [
      "Which series would you like me to inspect first?",
      "What format should I save the report in?",
      "I am unable to access that file because permission was denied.",
    ]) {
      assert.equal(
        detectDeferredContinuation(choicePrompt, { hasTools: true, yoloMode: true }).shouldContinue,
        false,
        `expected no YOLO auto-continue for: ${choicePrompt}`,
      );
    }
  });

  it("inspects PNG, JPEG, GIF, and WebP headers accurately and rejects non-raster bytes", () => {
    assert.deepEqual(inspectRasterImageBytes(makePngBuffer(128, 64)), { mediaType: "image/png", width: 128, height: 64 });
    assert.deepEqual(inspectRasterImageBytes(makeJpegBuffer(320, 240)), { mediaType: "image/jpeg", width: 320, height: 240 });
    assert.deepEqual(inspectRasterImageBytes(makeGifBuffer(48, 36)), { mediaType: "image/gif", width: 48, height: 36 });
    assert.deepEqual(inspectRasterImageBytes(makeWebpVp8xBuffer(512, 256)), { mediaType: "image/webp", width: 512, height: 256 });
    assert.deepEqual(inspectRasterImageBytes(makeWebpVp8lBuffer(100, 75)), { mediaType: "image/webp", width: 100, height: 75 });
    assert.deepEqual(inspectRasterImageBytes(makeWebpVp8LossyBuffer(640, 480)), { mediaType: "image/webp", width: 640, height: 480 });
    assert.equal(inspectRasterImageBytes(Buffer.from("plain text file content")), null);
    assert.equal(inspectRasterImageBytes(Buffer.from("<svg></svg>")), null);
  });

  it("slides bounded window over workspace tool images while preserving genuine user-attached images", () => {
    const sampleImg = { base64Data: "AAAA", mediaType: "image/png" };
    const history: ChatMessage[] = [
      { role: "user", content: "Compare user upload against workspace series.", images: [sampleImg] },
      { role: "user", content: `${WORKSPACE_IMAGES_PREFIX} serie-01/1.jpg, serie-01/2.jpg]\nInspect.`, images: [sampleImg, sampleImg] },
      { role: "user", content: `${WORKSPACE_IMAGES_PREFIX} serie-02/1.jpg, serie-02/2.jpg]\nInspect.`, images: [sampleImg, sampleImg] },
      { role: "user", content: `${WORKSPACE_IMAGES_PREFIX} serie-03/1.jpg]\nInspect.`, images: [sampleImg] },
    ];
    const pruned = pruneStaleToolImages(history, { maxRecentBatches: 2, maxTotalImages: 3 });
    type UserMsg = Extract<ChatMessage, { role: "user" }>;
    const m0 = pruned.history[0] as UserMsg;
    const m1 = pruned.history[1] as UserMsg;
    const m2 = pruned.history[2] as UserMsg;
    const m3 = pruned.history[3] as UserMsg;
    assert.equal(pruned.prunedBatches, 1);
    assert.equal(pruned.prunedImages, 2);
    assert.equal(m0.images?.length, 1, "must keep user-attached image");
    assert.equal(m1.images, undefined, "oldest tool image batch must be stripped");
    assert.match(m1.content, /serie-01\/1\.jpg, serie-01\/2\.jpg/);
    assert.equal(m2.images?.length, 2);
    assert.equal(m3.images?.length, 1);

    // Idempotent on re-run
    const second = pruneStaleToolImages(pruned.history, { maxRecentBatches: 2, maxTotalImages: 3 });
    assert.equal(second.prunedBatches, 0);
  });

  it("auto-continues deferred-narration pauses within one turn and bounds repeated stalls", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "ancilla-auto-continue-"));
    try {
      await mkdir(join(workDir, "serie-01"), { recursive: true });
      await writeFile(join(workDir, "serie-01", "slice.jpg"), makeJpegBuffer(256, 256));

      // 1. Reproduce screenshot flow: list_folder -> deferred narration -> harness nudges -> list_folder("serie-01") -> read_image -> final answer
      let step = 0;
      const seenUserPrompts: string[] = [];
      const host = new ApiAgentHost({
        accountName: "local",
        apiKind: "openai",
        baseUrl: "http://127.0.0.1:8888/v1",
        defaultModelId: "medgemma",
        local: true,
        resolveApiKey: () => null,
        brainFactory: () => ({
          id: "test:continue",
          label: "medgemma",
          capabilities: { tools: true, speculative: true, local: true },
          async *stream(req) {
            step += 1;
            const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
            if (lastUser) seenUserPrompts.push(lastUser.content);
            if (step === 1) {
              yield { type: "tool", call: { id: "c1", name: "list_folder", arguments: JSON.stringify({ path: "." }) } };
              yield { type: "done", reason: "tool" };
              return;
            }
            if (step === 2) {
              yield {
                type: "text",
                delta: "I have identified the image directories. I will now analyze serie-01. I will begin by inspecting the contents of serie-01.",
              };
              yield { type: "done", reason: "stop" };
              return;
            }
            if (step === 3) {
              yield { type: "tool", call: { id: "c2", name: "list_folder", arguments: JSON.stringify({ path: "serie-01" }) } };
              yield { type: "done", reason: "tool" };
              return;
            }
            if (step === 4) {
              yield { type: "tool", call: { id: "c3", name: "read_image", arguments: JSON.stringify({ path: "serie-01/slice.jpg" }) } };
              yield { type: "done", reason: "tool" };
              return;
            }
            assert.equal(lastUser?.images?.length, 1);
            assert.equal(lastUser?.images?.[0]?.mediaType, "image/jpeg");
            yield { type: "text", delta: "Complete analysis: inspected serie-01/slice.jpg (256x256 JPEG)." };
            yield { type: "done", reason: "stop" };
          },
        }),
      });
      await host.start("test");
      const evs: Array<{ method: string; params: Record<string, unknown> }> = [];
      host.connection.onNotification((n) => evs.push({ method: n.method, params: (n.params ?? {}) as Record<string, unknown> }));
      const s = (await host.connection.command("session/start", { workspaceRoot: workDir, approvalMode: "allowAll" })) as {
        session: { sessionId: string };
      };
      await host.connection.command("turn/start", {
        sessionId: s.session.sessionId,
        input: [{ type: "text", text: "Analyze the images in this workspace." }],
      });
      await waitFor(() => evs.some((e) => e.method === "turn/completed"), "auto-continued turn completion");

      assert.equal(step, 5);
      const userItems = evs.filter(
        (e) => e.method === "item/completed" && (e.params["item"] as Record<string, unknown>)["kind"] === "userMessage",
      );
      assert.equal(userItems.length, 1, "internal continuation nudges must not emit duplicate userMessage items");
      const finalMsg = evs
        .filter((e) => e.method === "item/completed" && (e.params["item"] as Record<string, unknown>)["kind"] === "agentMessage")
        .at(-1);
      assert.match(String((finalMsg?.params["item"] as Record<string, unknown>)["text"]), /Complete analysis/);
      assert.ok(seenUserPrompts.some((p) => p.includes("Do not pause to announce future steps")));

      // 2. Bounded consecutive nudges (max 2) and empty stop recovery
      let stalledCalls = 0;
      const stallHost = new ApiAgentHost({
        accountName: "local",
        apiKind: "openai",
        baseUrl: "http://127.0.0.1:8888/v1",
        defaultModelId: "qwen4",
        local: true,
        resolveApiKey: () => null,
        brainFactory: () => ({
          id: "test:stall",
          label: "qwen4",
          capabilities: { tools: true, speculative: true, local: true },
          async *stream() {
            stalledCalls += 1;
            if (stalledCalls === 1) {
              // Empty stop should trigger 1st nudge
              yield { type: "done", reason: "stop" };
              return;
            }
            yield { type: "text", delta: "I will now inspect the files next." };
            yield { type: "done", reason: "stop" };
          },
        }),
      });
      await stallHost.start("test");
      const stallEvs: Array<{ method: string; params: Record<string, unknown> }> = [];
      stallHost.connection.onNotification((n) => stallEvs.push({ method: n.method, params: (n.params ?? {}) as Record<string, unknown> }));
      const ss = (await stallHost.connection.command("session/start", { workspaceRoot: workDir, approvalMode: "allowAll" })) as {
        session: { sessionId: string };
      };
      await stallHost.connection.command("turn/start", {
        sessionId: ss.session.sessionId,
        input: [{ type: "text", text: "Check files." }],
      });
      await waitFor(() => stallEvs.some((e) => e.method === "turn/completed"), "bounded nudge termination");
      assert.equal(stalledCalls, 3, "1 initial empty + 2 consecutive nudges max");

      await stallHost.close();
      await host.close();
    } finally {
      await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("loads workspace images via read_image and read_file, prunes stale batches, and strips images on non-vision endpoints", async () => {
    assert.equal(isReadOnlyAgentTool("read_image"), true);
    const workDir = await mkdtemp(join(tmpdir(), "ancilla-read-image-"));
    try {
      await mkdir(join(workDir, "serie-01"), { recursive: true });
      for (let i = 1; i <= 7; i += 1) {
        await writeFile(join(workDir, "serie-01", `0${i}.jpg`), makeJpegBuffer(120 + i, 100));
      }
      await writeFile(join(workDir, "single.png"), makePngBuffer(64, 48));

      let turnStep = 0;
      const seenImageCountsPerRound: number[] = [];
      const host = new ApiAgentHost({
        accountName: "local",
        apiKind: "openai",
        baseUrl: "http://127.0.0.1:8888/v1",
        defaultModelId: "medgemma",
        local: true,
        resolveApiKey: () => null,
        brainFactory: () => ({
          id: "test:vision",
          label: "medgemma",
          capabilities: { tools: true, speculative: false, local: true },
          async *stream(req) {
            turnStep += 1;
            const totalImgs = req.messages.reduce((sum, m) => sum + (m.role === "user" && m.images ? m.images.length : 0), 0);
            seenImageCountsPerRound.push(totalImgs);

            if (turnStep === 1) {
              // Batch of 7 paths -> caps at 6 + defers 07.jpg
              yield {
                type: "tool",
                call: {
                  id: "ri1",
                  name: "read_image",
                  arguments: JSON.stringify({
                    paths: [
                      "serie-01/01.jpg",
                      "serie-01/02.jpg",
                      "serie-01/03.jpg",
                      "serie-01/04.jpg",
                      "serie-01/05.jpg",
                      "serie-01/06.jpg",
                      "serie-01/07.jpg",
                    ],
                  }),
                },
              };
              yield { type: "done", reason: "tool" };
              return;
            }
            if (turnStep === 2) {
              // read_file on PNG auto-attaches + path traversal blocked cleanly
              yield { type: "tool", call: { id: "rf1", name: "read_file", arguments: JSON.stringify({ path: "single.png" }) } };
              yield { type: "tool", call: { id: "ri_bad", name: "read_image", arguments: JSON.stringify({ path: "../outside.png" }) } };
              yield { type: "done", reason: "tool" };
              return;
            }
            if (turnStep === 3) {
              // Load 5 more images in another batch so total batches = 3 (> maxRecentBatches 2)
              yield {
                type: "tool",
                call: {
                  id: "ri2",
                  name: "read_image",
                  arguments: JSON.stringify({ paths: ["serie-01/02.jpg", "serie-01/03.jpg", "serie-01/04.jpg", "serie-01/05.jpg", "serie-01/07.jpg"] }),
                },
              };
              yield { type: "done", reason: "tool" };
              return;
            }
            yield { type: "text", delta: "All batches inspected successfully." };
            yield { type: "done", reason: "stop" };
          },
        }),
      });
      await host.start("test");
      const evs: Array<{ method: string; params: Record<string, unknown> }> = [];
      host.connection.onNotification((n) => evs.push({ method: n.method, params: (n.params ?? {}) as Record<string, unknown> }));

      // Run under denyUnmatched to verify read_image is read-only and needs no approval prompt,
      // and pin a 16K context window so the small-window 6-image batch cap & 2-batch pruning are exercised.
      const s = (await host.connection.command("session/start", { workspaceRoot: workDir, approvalMode: "denyUnmatched" })) as {
        session: { sessionId: string };
      };
      const runtime = (host as unknown as { runtime: { getSession: (id: string) => { contextWindowTokens: number | null } } }).runtime;
      runtime.getSession(s.session.sessionId).contextWindowTokens = 16_384;
      await host.connection.command("turn/start", {
        sessionId: s.session.sessionId,
        input: [{ type: "text", text: "Inspect all local images." }],
      });
      await waitFor(() => evs.some((e) => e.method === "turn/completed"), "workspace image inspection turn");

      assert.equal(turnStep, 4);
      assert.deepEqual(seenImageCountsPerRound, [0, 6, 7, 6]);
      const toolCalls = evs
        .filter((e) => e.method === "item/completed" && (e.params["item"] as Record<string, unknown>)["kind"] === "toolCall")
        .map((e) => e.params["item"] as Record<string, unknown>);
      const readBatchCall = toolCalls.find((tc) => tc["tool"] === "read_image" && tc["status"] === "completed");
      const readFileCall = toolCalls.find((tc) => tc["tool"] === "read_file");
      const failedTraversalCall = toolCalls.find((tc) => tc["tool"] === "read_image" && tc["status"] === "failed");
      assert.ok(readBatchCall);
      assert.ok(readFileCall);
      assert.ok(failedTraversalCall);
      assert.match(String(readBatchCall["visibleOutput"]), /Loaded 6 images[\s\S]*121×100[\s\S]*Deferred 1 additional path\(s\)[\s\S]*serie-01\/07\.jpg/);
      assert.match(String(readFileCall["visibleOutput"]), /Loaded image single\.png \(image\/png, 64×48/);
      assert.match(String(failedTraversalCall["failureReason"]), /outside/i);

      // Verify vision-unsupported HTTP error recovery strips tool images cleanly and retries once
      let nvCalls = 0;
      const nonVisionHost = new ApiAgentHost({
        accountName: "local",
        apiKind: "openai",
        baseUrl: "http://127.0.0.1:8888/v1",
        defaultModelId: "text-only-model",
        local: true,
        resolveApiKey: () => null,
        brainFactory: () => ({
          id: "test:text-only",
          label: "text-only",
          capabilities: { tools: true, speculative: true, local: true },
          async *stream(req) {
            nvCalls += 1;
            const hasImgs = req.messages.some((m) => m.role === "user" && m.images && m.images.length > 0);
            if (nvCalls === 1) {
              yield { type: "tool", call: { id: "nv1", name: "read_image", arguments: JSON.stringify({ path: "single.png" }) } };
              yield { type: "done", reason: "tool" };
              return;
            }
            if (hasImgs) {
              yield {
                type: "error",
                message: "The model answered 400: image input is not supported - missing mmproj",
                retryable: false,
              };
              return;
            }
            yield { type: "text", delta: "This model requires vision support to view local images." };
            yield { type: "done", reason: "stop" };
          },
        }),
      });
      await nonVisionHost.start("test");
      const nvEvs: Array<{ method: string; params: Record<string, unknown> }> = [];
      nonVisionHost.connection.onNotification((n) => nvEvs.push({ method: n.method, params: (n.params ?? {}) as Record<string, unknown> }));
      const nvs = (await nonVisionHost.connection.command("session/start", { workspaceRoot: workDir, approvalMode: "allowAll" })) as {
        session: { sessionId: string };
      };
      await nonVisionHost.connection.command("turn/start", {
        sessionId: nvs.session.sessionId,
        input: [{ type: "text", text: "What is in single.png?" }],
      });
      await waitFor(() => nvEvs.some((e) => e.method === "turn/completed"), "non-vision fallback turn completion");
      assert.equal(nvCalls, 3);
      assert.equal(nvEvs.some((e) => e.method === "turn/completed" && (e.params["status"] ?? "completed") === "completed"), true);

      await nonVisionHost.close();
      await host.close();
    } finally {
      await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("scales read_image batches to 256K context, paginates directories/folders, and auto-continues YOLO permission pauses", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "ancilla-fullspec-yolo-"));
    try {
      await mkdir(join(workDir, "serie-01"), { recursive: true });
      await mkdir(join(workDir, "many-files"), { recursive: true });
      await mkdir(join(workDir, "big-series"), { recursive: true });
      for (let i = 1; i <= 16; i += 1) {
        const tag = String(i).padStart(2, "0");
        await writeFile(join(workDir, "serie-01", `${tag}.png`), makePngBuffer(100 + i, 80));
      }
      for (let i = 1; i <= 205; i += 1) {
        await writeFile(join(workDir, "many-files", `f-${String(i).padStart(3, "0")}.txt`), `row ${i}\n`);
      }
      // Two 9 MiB PNGs in big-series exceed small-window 16 MiB batch byte budget together,
      // forcing contiguous pagination at offset=1 without losing slice 02.png.
      const bigPngHeader = makePngBuffer(64, 64);
      const padded9Mb = Buffer.concat([bigPngHeader, Buffer.alloc(9 * 1024 * 1024 - bigPngHeader.length)]);
      await writeFile(join(workDir, "big-series", "01.png"), padded9Mb);
      await writeFile(join(workDir, "big-series", "02.png"), padded9Mb);

      let step = 0;
      const seenPromptsAndTools: Array<{ imgs: number; sys: string; readImgDesc: string; nudged: string | null }> = [];
      const host = new ApiAgentHost({
        accountName: "local",
        apiKind: "openai",
        baseUrl: "http://127.0.0.1:8888/v1",
        defaultModelId: "medgemma",
        local: true,
        resolveApiKey: () => null,
        brainFactory: () => ({
          id: "test:medgemma-256k",
          label: "medgemma",
          capabilities: { tools: true, speculative: true, local: true },
          async *stream(req) {
            step += 1;
            const totalImgs = req.messages.reduce((sum, m) => sum + (m.role === "user" && m.images ? m.images.length : 0), 0);
            const sysMsg = req.messages.find((m) => m.role === "system")?.content ?? "";
            const readImgTool = req.tools.find((t) => t.name === "read_image");
            const lastUser = [...req.messages].reverse().find((m) => m.role === "user")?.content ?? "";
            seenPromptsAndTools.push({
              imgs: totalImgs,
              sys: sysMsg,
              readImgDesc: readImgTool?.description ?? "",
              nudged: lastUser.includes("YOLO auto-approval") ? lastUser : null,
            });
            if (step === 1) {
              yield { type: "tool", call: { id: "lf1", name: "list_folder", arguments: JSON.stringify({ path: "many-files" }) } };
              yield { type: "tool", call: { id: "lf2", name: "list_folder", arguments: JSON.stringify({ path: "many-files", offset: 200, limit: 10 }) } };
              yield { type: "tool", call: { id: "dir1", name: "read_image", arguments: JSON.stringify({ directory: "serie-01" }) } };
              yield { type: "done", reason: "tool" };
              return;
            }
            if (step === 2) {
              yield {
                type: "text",
                delta: "I can continue the analysis in batches. Would you like me to proceed with examining more slices?",
              };
              yield { type: "done", reason: "stop" };
              return;
            }
            if (step === 3) {
              yield {
                type: "tool",
                call: { id: "dir2", name: "read_image", arguments: JSON.stringify({ folder: "serie-01", offset: 0, limit: 6, sample_every: 2 }) },
              };
              yield { type: "done", reason: "tool" };
              return;
            }
            yield { type: "text", delta: "Completed full exploration across all series without artificial 6-image limits." };
            yield { type: "done", reason: "stop" };
          },
        }),
      });
      await host.start("test");
      const evs: Array<{ method: string; params: Record<string, unknown> }> = [];
      host.connection.onNotification((n) => evs.push({ method: n.method, params: (n.params ?? {}) as Record<string, unknown> }));

      const s = (await host.connection.command("session/start", { workspaceRoot: workDir, approvalMode: "allowAll" })) as {
        session: { sessionId: string };
      };
      await host.connection.command("turn/start", {
        sessionId: s.session.sessionId,
        input: [{ type: "text", text: "Explore all folders and inspect every image." }],
      });
      await waitFor(() => evs.some((e) => e.method === "turn/completed"), "256K YOLO multi-image turn");

      assert.equal(step, 4);
      assert.match(seenPromptsAndTools[0]?.readImgDesc ?? "", /up to 32 images per call/);
      assert.match(seenPromptsAndTools[0]?.sys ?? "", /YOLO auto-approval mode is active/);
      assert.ok(!seenPromptsAndTools[0]?.sys.includes("up to 6"));
      // Step 2 attached all 16 images in a single call! Step 3 stalled with permission pause -> Step 3 saw YOLO nudge.
      assert.equal(seenPromptsAndTools[1]?.imgs, 16);
      assert.ok(seenPromptsAndTools[2]?.nudged, "expected YOLO continuation nudge after permission pause");
      assert.equal(seenPromptsAndTools[3]?.imgs, 22);

      const toolCalls = evs
        .filter((e) => e.method === "item/completed" && (e.params["item"] as Record<string, unknown>)["kind"] === "toolCall")
        .map((e) => e.params["item"] as Record<string, unknown>);
      const lfAll = toolCalls.find((tc) => tc["itemId"] && String(tc["visibleOutput"]).includes("f-205.txt"));
      assert.ok(lfAll, "list_folder returns all 205 entries when limit default is 1000");
      const lfPage = toolCalls.find((tc) => String(tc["visibleOutput"]).includes("entries 201-205 of 205"));
      assert.ok(lfPage, "list_folder paginates cleanly with offset/limit");
      const dirCall1 = toolCalls.find((tc) => tc["tool"] === "read_image" && String(tc["visibleOutput"]).includes("Loaded 16 images from serie-01"));
      assert.ok(dirCall1, "read_image({ directory }) loads all 16 images in one batch at 256K");
      const dirCall2 = toolCalls.find((tc) => tc["tool"] === "read_image" && String(tc["visibleOutput"]).includes("sample_every=2"));
      assert.ok(dirCall2);
      assert.match(String(dirCall2["visibleOutput"]), /directory="serie-01", offset=12 and sample_every=2/);

      // Under approvalMode: "ask", permission pause yields back to the user without YOLO nudge
      let askCalls = 0;
      const askHost = new ApiAgentHost({
        accountName: "local",
        apiKind: "openai",
        baseUrl: "http://127.0.0.1:8888/v1",
        defaultModelId: "medgemma",
        local: true,
        resolveApiKey: () => null,
        brainFactory: () => ({
          id: "test:ask",
          label: "medgemma",
          capabilities: { tools: true, speculative: false, local: true },
          async *stream() {
            askCalls += 1;
            yield { type: "text", delta: "Would you like me to proceed with examining more slices?" };
            yield { type: "done", reason: "stop" };
          },
        }),
      });
      await askHost.start("test");
      const askEvs: Array<{ method: string; params: Record<string, unknown> }> = [];
      askHost.connection.onNotification((n) => askEvs.push({ method: n.method, params: (n.params ?? {}) as Record<string, unknown> }));
      const sAsk = (await askHost.connection.command("session/start", { workspaceRoot: workDir, approvalMode: "ask" })) as {
        session: { sessionId: string };
      };
      await askHost.connection.command("turn/start", {
        sessionId: sAsk.session.sessionId,
        input: [{ type: "text", text: "Inspect." }],
      });
      await waitFor(() => askEvs.some((e) => e.method === "turn/completed"), "non-YOLO permission pause yields");
      assert.equal(askCalls, 1);

      // Byte-budget break test: on 16K window (maxBatchImageBytes=16 MiB), two 9 MiB PNGs stop contiguously at offset=1
      let byteStep = 0;
      const byteHost = new ApiAgentHost({
        accountName: "local",
        apiKind: "openai",
        baseUrl: "http://127.0.0.1:8888/v1",
        defaultModelId: "small-vision",
        local: true,
        resolveApiKey: () => null,
        brainFactory: () => ({
          id: "test:byte",
          label: "small",
          capabilities: { tools: true, speculative: false, local: true },
          async *stream() {
            byteStep += 1;
            if (byteStep === 1) {
              yield { type: "tool", call: { id: "bd1", name: "read_image", arguments: JSON.stringify({ directory: "big-series" }) } };
              yield { type: "done", reason: "tool" };
              return;
            }
            yield { type: "text", delta: "Byte budget paginated cleanly." };
            yield { type: "done", reason: "stop" };
          },
        }),
      });
      await byteHost.start("test");
      const byteEvs: Array<{ method: string; params: Record<string, unknown> }> = [];
      byteHost.connection.onNotification((n) => byteEvs.push({ method: n.method, params: (n.params ?? {}) as Record<string, unknown> }));
      const sByte = (await byteHost.connection.command("session/start", { workspaceRoot: workDir, approvalMode: "allowAll" })) as {
        session: { sessionId: string };
      };
      const byteRuntime = (byteHost as unknown as { runtime: { getSession: (id: string) => { contextWindowTokens: number | null } } }).runtime;
      byteRuntime.getSession(sByte.session.sessionId).contextWindowTokens = 16_384;
      await byteHost.connection.command("turn/start", {
        sessionId: sByte.session.sessionId,
        input: [{ type: "text", text: "Inspect big-series." }],
      });
      await waitFor(() => byteEvs.some((e) => e.method === "turn/completed"), "byte budget pagination completion");
      const byteTool = byteEvs
        .filter((e) => e.method === "item/completed" && (e.params["item"] as Record<string, unknown>)["kind"] === "toolCall")
        .map((e) => e.params["item"] as Record<string, unknown>)
        .find((tc) => tc["tool"] === "read_image");
      assert.match(String(byteTool?.["visibleOutput"]), /Loaded 1 image from big-series[\s\S]*offset=1/);

      await byteHost.close();
      await askHost.close();
      await host.close();
    } finally {
      await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("populates specification context windows for cloud Anthropic and OpenAI models omitting context_length", async () => {
    const anthropicHost = new ApiAgentHost({
      accountName: "anthropic",
      apiKind: "anthropic",
      baseUrl: "https://api.anthropic.com",
      defaultModelId: "claude-sonnet-4-20250514",
      resolveApiKey: () => "sk-ant-test",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ data: [{ id: "claude-sonnet-4-20250514", display_name: "Claude Sonnet 4" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    await anthropicHost.start("test");
    const antModels = (await anthropicHost.connection.command("model/list", {})) as {
      models: Array<{ modelId: string; contextLimit?: number }>;
    };
    assert.equal(antModels.models[0]?.contextLimit, 200_000);
    await anthropicHost.close();

    const openaiCloudHost = new ApiAgentHost({
      accountName: "openai",
      apiKind: "openai",
      baseUrl: "https://api.openai.com/v1",
      defaultModelId: "gpt-4.1",
      resolveApiKey: () => "sk-openai-test",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ data: [{ id: "gpt-4.1" }, { id: "gpt-5" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    await openaiCloudHost.start("test");
    const oaiModels = (await openaiCloudHost.connection.command("model/list", {})) as {
      models: Array<{ modelId: string; contextLimit?: number }>;
    };
    assert.equal(oaiModels.models.find((m) => m.modelId === "gpt-4.1")?.contextLimit, 1_000_000);
    assert.equal(oaiModels.models.find((m) => m.modelId === "gpt-5")?.contextLimit, 400_000);
    await openaiCloudHost.close();
  });
});

describe("Hardened local harness compaction budget, loop guard, and token certainty gating", () => {

  it("enforces tiny maxTokens=256 in preparePrefixForSummarizer with images, preserves single tool-only history in non-emergency findSafeCompactionSplit, and triggers coarse ToolLoopGuard on shell flag-prefixed commands", () => {
    // 1. Tiny maxTokens=256 with image attachments strictly stays <= 256 tokens
    const imgPrefix: ChatMessage[] = [
      {
        role: "user",
        content: `Analyze these diagrams ${"detail ".repeat(120)}`,
        images: [{ mediaType: "image/png", base64Data: "A".repeat(4096) }],
      },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "tc1", name: "read_file", arguments: '{"path":"a.ts"}' }],
      },
      { role: "tool", toolCallId: "tc1", name: "read_file", content: "line\n".repeat(400) },
      { role: "assistant", content: `Explanation ${"word ".repeat(200)}` },
    ];
    const prepped = preparePrefixForSummarizer(imgPrefix, 256);
    assert.ok(prepped.length >= 1);
    assert.ok(estimateHistoryTokens(prepped) <= 256, `expected <= 256 tokens, got ${estimateHistoryTokens(prepped)}`);
    assert.equal(prepped.every((m) => !("images" in m && m.images && m.images.length > 0)), true);

    // 2. Single tool-only message in non-emergency findSafeCompactionSplit returns null; emergency returns split
    const singleTool: ChatMessage[] = [{ role: "tool", toolCallId: "t1", name: "shell", content: "output" }];
    assert.equal(findSafeCompactionSplit(singleTool, 2, false), null);
    const emergencySplit = findSafeCompactionSplit(singleTool, 2, true);
    assert.equal(emergencySplit?.prefix.length, 1);
    assert.equal(emergencySplit?.tail.length, 0);

    // 3. ToolLoopGuard catches shell flag-prefixed variations (git -C /dir status) on the 3rd failure
    const guard = new ToolLoopGuard();
    assert.equal(guard.record("shell", { command: "git -C /repo-a status" }, true), null);
    assert.equal(guard.record("shell", { command: "git -C /repo-b status" }, true), null);
    const warn = guard.record("shell", { command: "git -C /repo-c status" }, true);
    assert.match(warn ?? "", /Loop warning: shell failed 3 times on the same target/);
  });

  it("evaluates mathematical token certainty & uncertainty gating cleanly without false positives", () => {
    // Tight monotonic tail-entropy lower bound: diffuse tail (p1..p4 = 0.10..0.05, tail=0.70)
    // must report HIGHER entropy than concentrated 4-way split (p1..p4 = 0.25..0.15, tail=0.20).
    const concentrated = computeTokenCertainty(
      Array.from({ length: 20 }, (_, i) => ({
        token: `c${i}`,
        logprob: Math.log(0.25),
        topLogprobs: [
          { token: "a", logprob: Math.log(0.25) },
          { token: "b", logprob: Math.log(0.22) },
          { token: "c", logprob: Math.log(0.18) },
          { token: "d", logprob: Math.log(0.15) },
        ],
      })),
    )!;
    const diffuse = computeTokenCertainty(
      Array.from({ length: 20 }, (_, i) => ({
        token: `d${i}`,
        logprob: Math.log(0.1),
        topLogprobs: [
          { token: "a", logprob: Math.log(0.1) },
          { token: "b", logprob: Math.log(0.08) },
          { token: "c", logprob: Math.log(0.07) },
          { token: "d", logprob: Math.log(0.05) },
        ],
      })),
    )!;
    assert.ok(diffuse.meanEntropyNats > concentrated.meanEntropyNats, "diffuse tail must produce strictly higher entropy");
    assert.ok(diffuse.meanEntropyNats > 2.5, `expected diffuse entropy > 2.5 nats, got ${diffuse.meanEntropyNats}`);

    // 1. Null / empty / terse replies (< minTokens floor) never trigger verification.
    assert.equal(evaluateCertaintyGate(null).shouldVerify, false);
    assert.equal(
      evaluateCertaintyGate({
        tokenCount: 6,
        meanLogprob: -2.4,
        perplexity: 11,
        meanEntropyNats: 2.5,
        meanMargin: 0.1,
        lowConfidenceTokens: 6,
      }).shouldVerify,
      false,
    );

    // 2. High-certainty reply passes through untouched.
    const confident = evaluateCertaintyGate({
      tokenCount: 32,
      meanLogprob: -0.08,
      perplexity: 1.08,
      meanEntropyNats: 0.28,
      meanMargin: 3.1,
      lowConfidenceTokens: 0,
    });
    assert.equal(confident.shouldVerify, false);
    assert.deepEqual(confident.reasons, []);

    // 3. Normal moderately varied prose passes through untouched.
    const moderate = evaluateCertaintyGate({
      tokenCount: 40,
      meanLogprob: -0.45,
      perplexity: 1.57,
      meanEntropyNats: 1.05,
      meanMargin: 0.92,
      lowConfidenceTokens: 4,
    });
    assert.equal(moderate.shouldVerify, false);

    // 4. High-entropy + narrow-margin reply triggers verification with diagnostic reasons.
    const uncertain = evaluateCertaintyGate(concentrated);
    assert.equal(uncertain.shouldVerify, true);
    assert.ok(uncertain.reasons.some((r) => /mean entropy/.test(r)));
    assert.ok(uncertain.reasons.some((r) => /margin/.test(r)));

    // 5. Chosen-only logprobs (no top_logprobs -> entropy=0, margin=0): confident passes, high low-conf triggers.
    assert.equal(
      evaluateCertaintyGate({
        tokenCount: 24,
        meanLogprob: -0.2,
        perplexity: 1.22,
        meanEntropyNats: 0,
        meanMargin: 0,
        lowConfidenceTokens: 1,
      }).shouldVerify,
      false,
    );
    const chosenOnlyUncertain = evaluateCertaintyGate({
      tokenCount: 24,
      meanLogprob: -1.8,
      perplexity: 6.05,
      meanEntropyNats: 0,
      meanMargin: 0,
      lowConfidenceTokens: 10,
    });
    assert.equal(chosenOnlyUncertain.shouldVerify, true);
    assert.ok(chosenOnlyUncertain.reasons.some((r) => /low-confidence tokens/.test(r)));

    // 6. Single-candidate top_logprobs (k=1) must NOT fabricate narrowMargin=true (0.00 <= 0.65).
    const singleTopK = computeTokenCertainty(
      Array.from({ length: 20 }, (_, i) => ({
        token: `s${i}`,
        logprob: Math.log(0.25),
        topLogprobs: [{ token: `s${i}`, logprob: Math.log(0.25) }],
      })),
    )!;
    assert.equal(singleTopK.hasEntropy, true);
    assert.equal(singleTopK.hasMargin, false);
    const singleGate = evaluateCertaintyGate(singleTopK);
    assert.equal(singleGate.shouldVerify, false, "k=1 top_logprobs with no rank-2 candidate must not fabricate narrow margin");
    assert.equal(singleGate.reasons.some((r) => /margin/.test(r)), false);

    // 7. Duplicate token entries in top_logprobs must deduplicate instead of collapsing margin to 0.
    const dupTopK = computeTokenCertainty(
      Array.from({ length: 20 }, (_, i) => ({
        token: `ok${i}`,
        logprob: -0.05,
        topLogprobs: [
          { token: `ok${i}`, logprob: -0.05 },
          { token: `ok${i}`, logprob: -0.05 },
          { token: `alt${i}`, logprob: -3.5 },
        ],
      })),
    )!;
    assert.ok(dupTopK.meanMargin > 3.0, `expected deduplicated margin > 3.0, got ${dupTopK.meanMargin}`);
    assert.equal(evaluateCertaintyGate(dupTopK).shouldVerify, false);

    // 8. Non-finite metric fields degrade safely without returning NaN.
    const nanGate = evaluateCertaintyGate({
      tokenCount: 20,
      meanLogprob: -1,
      perplexity: 2.7,
      meanEntropyNats: Number.NaN,
      meanMargin: Number.NaN,
      lowConfidenceTokens: Number.NaN,
    });
    assert.equal(nanGate.shouldVerify, false);
    assert.equal(Number.isFinite(nanGate.lowConfidenceRatio), true);
    assert.equal(nanGate.lowConfidenceRatio, 0);
  });

  it("triggers a single bounded self-verification pass in ApiAgentHost on high-entropy local replies and skips confident, effort=none, or high-pressure turns", async () => {
    const makeTokens = (mode: "confident" | "uncertain", count = 24) =>
      Array.from({ length: count }, (_, i) =>
        mode === "confident"
          ? {
              token: `ok${i}`,
              logprob: -0.05,
              top_logprobs: [
                { token: `ok${i}`, logprob: -0.05 },
                { token: `alt${i}`, logprob: -3.4 },
              ],
            }
          : {
              token: `guess${i}`,
              logprob: -1.9,
              top_logprobs: [
                { token: `guess${i}`, logprob: -1.9 },
                { token: `alt1_${i}`, logprob: -2.05 },
                { token: `alt2_${i}`, logprob: -2.2 },
                { token: `alt3_${i}`, logprob: -2.4 },
              ],
            },
      );

    let mode: "confident" | "uncertain" = "uncertain";
    let thoughtMode: "confident" | "uncertain" | null = null;
    let promptTokensReport = 120;
    let isConversational = true;
    const seenBodies: Array<Record<string, unknown>> = [];

    const fetchImpl = (async (url: unknown, init?: { body?: unknown }) => {
      const u = String(url);
      if (u.endsWith("/v1/models")) {
        return new Response(
          JSON.stringify({
            object: "list",
            data: [{ id: "qwen4-local", context_length: 8192, is_conversational: isConversational }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      seenBodies.push(body);
      const roundIdx = seenBodies.length;
      const content = roundIdx === 1 ? "Initial uncertain answer." : "Verified and corrected answer.";
      const chunks: object[] = [];
      if (thoughtMode) {
        chunks.push({
          choices: [
            {
              index: 0,
              delta: { reasoning_content: "Let me explore several competing hypotheses..." },
              logprobs: { content: makeTokens(thoughtMode, 48) },
              finish_reason: null,
            },
          ],
        });
      }
      chunks.push(
        {
          choices: [
            {
              index: 0,
              delta: { content },
              logprobs: { content: makeTokens(mode, 24) },
              finish_reason: null,
            },
          ],
        },
        {
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: promptTokensReport, completion_tokens: 24 },
        },
      );
      return sseResponse(chunks);
    }) as unknown as typeof fetch;

    const host = new ApiAgentHost({
      accountName: "local",
      apiKind: "openai",
      baseUrl: "http://127.0.0.1:8787/api/mesh/v1",
      defaultModelId: "qwen4-local",
      local: true,
      resolveApiKey: () => null,
      fetchImpl,
    });
    await host.start("test");
    const evs: Array<{ method: string; params: Record<string, unknown> }> = [];
    host.connection.onNotification((n) => evs.push({ method: n.method, params: (n.params ?? {}) as Record<string, unknown> }));

    const runTurn = async (opts: {
      effort?: "none" | "medium";
      nextMode: "confident" | "uncertain";
      nextThoughtMode?: "confident" | "uncertain" | null;
      promptTokens?: number;
      conversational?: boolean;
    }) => {
      seenBodies.length = 0;
      evs.length = 0;
      mode = opts.nextMode;
      thoughtMode = opts.nextThoughtMode ?? null;
      promptTokensReport = opts.promptTokens ?? 120;
      isConversational = opts.conversational ?? true;
      host.clearModelCache();
      const started = (await host.connection.command("session/start", { workspaceRoot: "", modelId: "qwen4-local" })) as {
        session: { sessionId: string };
      };
      const sid = started.session.sessionId;
      if (opts.effort) {
        await host.connection.command("session/setReasoningEffort", { sessionId: sid, reasoningEffort: opts.effort });
      }
      await host.connection.command("turn/start", {
        sessionId: sid,
        input: [{ type: "text", text: "Compute the exact constant." }],
      });
      await waitFor(() => evs.some((e) => e.method === "turn/completed" && e.params["sessionId"] === sid), "certainty gate turn");
      return { sid, bodies: [...seenBodies] };
    };

    try {
      // 1. High-entropy reply triggers EXACTLY 1 self-verification pass (2 rounds total, even though round 2 is also uncertain!)
      //    and reuses the exact same pinned id_slot + cache_prompt: true for near-zero prefill cost.
      const r1 = await runTurn({ nextMode: "uncertain", effort: "medium" });
      assert.equal(r1.bodies.length, 2, "high-entropy reply must trigger exactly 1 bounded verification pass");
      assert.equal(r1.bodies[0]?.["logprobs"], true);
      assert.equal(r1.bodies[0]?.["top_logprobs"], 4);
      assert.equal(r1.bodies[1]?.["id_slot"], r1.bodies[0]?.["id_slot"], "verification pass must reuse pinned KV slot");
      assert.equal(r1.bodies[1]?.["cache_prompt"], true, "verification pass must keep prompt cache enabled");
      const verifyMsgs = r1.bodies[1]?.["messages"] as Array<{ role: string; content: string }>;
      assert.match(verifyMsgs[verifyMsgs.length - 1]?.content ?? "", /Self-verification check: elevated token uncertainty/);
      assert.equal(host.getLastCertaintyGate(r1.sid)?.shouldVerify, true);

      // 2. High-certainty reply passes straight through in 1 round.
      const r2 = await runTurn({ nextMode: "confident", effort: "medium" });
      assert.equal(r2.bodies.length, 1, "confident reply must not trigger extra verification round");
      assert.equal(host.getLastCertaintyGate(r2.sid)?.shouldVerify, false);

      // 3. effort === "none" skips self-verification even on high-entropy reply.
      const r3 = await runTurn({ nextMode: "uncertain", effort: "none" });
      assert.equal(r3.bodies.length, 1, "effort=none must skip uncertainty verification");

      // 4. High context pressure skips self-verification (8192 window -> pruneTriggerTokens ~ 5120).
      const r4 = await runTurn({ nextMode: "uncertain", effort: "medium", promptTokens: 6000 });
      assert.equal(r4.bodies.length, 1, "high context pressure must skip uncertainty verification");

      // 5. Non-conversational specialist model skips self-verification.
      const r5 = await runTurn({ nextMode: "uncertain", effort: "medium", conversational: false });
      assert.equal(r5.bodies.length, 1, "non-conversational model must skip uncertainty verification");

      // 6. Exploratory high-entropy <think> tokens followed by a confident visible answer must NOT false-trigger.
      const r6 = await runTurn({ nextThoughtMode: "uncertain", nextMode: "confident", effort: "medium" });
      assert.equal(r6.bodies.length, 1, "uncertain <think> must not false-trigger verification on a confident final reply");
      assert.equal(host.getLastCertaintyGate(r6.sid)?.shouldVerify, false);

      // 7. Confident <think> tokens followed by an uncertain visible answer MUST still trigger verification.
      const r7 = await runTurn({ nextThoughtMode: "confident", nextMode: "uncertain", effort: "medium" });
      assert.equal(r7.bodies.length, 2, "confident <think> must not mask an uncertain final reply");
      assert.equal(host.getLastCertaintyGate(r7.sid)?.shouldVerify, true);
    } finally {
      await host.close();
    }
  });

  it("filters Gemma 4 channel tags, caps local vision batches, skips conditional logprobs poisoning, and supports symlinked/nested read_image", async () => {
    // 1. Gemma 4 channel tags across chunks and residual stripping
    assert.equal(
      stripResidualThinkTags("<|channel>thought\nhidden cot<channel|>\n\nVisible verdict."),
      "Visible verdict.",
    );
    const filter = new ThinkTagFilter();
    let streamedText = "";
    let streamedThought = "";
    for (const chunk of ["<|chan", "nel>thought\ninter", "nal scan<chan", "nel|>\n\nClear findings."]) {
      const res = filter.pushWithThought(chunk);
      streamedText += res.text;
      streamedThought += res.thought;
    }
    const tail = filter.finishWithThought();
    streamedText += tail.text;
    streamedThought += tail.thought;
    assert.equal(streamedText, "Clear findings.");
    assert.equal(streamedThought, "\ninternal scan");

    // 2. Window-scaled vision budget caps
    const smallBudget = computeHarnessBudget(16_384, { thinkingEnabled: true });
    const medBudget = computeHarnessBudget(131_072, { thinkingEnabled: true });
    const largeBudget = computeHarnessBudget(262_144, { thinkingEnabled: true });
    assert.equal(smallBudget.maxImagesPerCall, 6);
    assert.equal(medBudget.maxImagesPerCall, 24);
    assert.equal(largeBudget.maxImagesPerCall, 32);

    // 3. Metadata propagation for has_vision and parallel_slots
    const parsedMeta = extractModelMetadataFromOpenAiPayload(
      JSON.stringify({
        object: "list",
        data: [
          { id: "medgemma", has_vision: true, parallel_slots: 2 },
          { id: "custom-vl", hasVision: true, parallelSlots: 4 },
        ],
      }),
    );
    assert.equal(parsedMeta.modelDetails["medgemma"]?.hasVision, true);
    assert.equal(parsedMeta.modelDetails["medgemma"]?.parallelSlots, 2);
    assert.equal(parsedMeta.modelDetails["custom-vl"]?.hasVision, true);
    assert.equal(parsedMeta.modelDetails["custom-vl"]?.parallelSlots, 4);

    // 4. Conditional logprobs refusal ('logprobs is not supported with tools + stream') caches per-(model, with-tools) and does NOT poison tools-free logprobs
    const sentPayloads: Array<Record<string, unknown>> = [];
    const provider = new OpenAiCompatibleProvider({
      baseUrl: "http://127.0.0.1:18080/v1",
      model: "medgemma-conditional-test",
      local: true,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        sentPayloads.push(parsed);
        if (parsed["logprobs"] && Array.isArray(parsed["tools"]) && parsed["tools"].length > 0) {
          return new Response(
            JSON.stringify({ error: { code: 400, message: "logprobs is not supported with tools + stream" } }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        return sseResponse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]);
      }) as unknown as typeof fetch,
    });
    const listTool = [{ name: "list_folder", description: "list", parameters: { type: "object", properties: {} } }];
    await collectBrain(provider, { logprobs: true, topLogprobs: 4, tools: listTool });
    assert.equal(sentPayloads[0]?.["logprobs"], true);
    assert.equal(sentPayloads[1]?.["logprobs"], undefined);
    // Subsequent call with tools skips logprobs immediately (only 1 request emitted)
    await collectBrain(provider, { logprobs: true, topLogprobs: 4, tools: listTool });
    assert.equal(sentPayloads.length, 3);
    assert.equal(sentPayloads[2]?.["logprobs"], undefined);
    // Subsequent call without tools still requests logprobs
    await collectBrain(provider, { logprobs: true, topLogprobs: 4, tools: [] });
    assert.equal(sentPayloads.length, 4);
    assert.equal(sentPayloads[3]?.["logprobs"], true, "conditional tools+stream 400 must not disable future logprobs without tools");

    // 5. ApiAgentHost mesh calls transparently recover from conditional 400 logprobs+tools, cache it for later rounds, and support subdirs, aliases, and allowedReadOnlyLinkRoots symlinks
    const rootDir = await mkdtemp(join(tmpdir(), "ancilla-medgemma-vis-"));
    const wsDir = join(rootDir, "ws");
    const extDir = join(rootDir, "ext-dicom");
    await mkdir(join(wsDir, "series01"), { recursive: true });
    await mkdir(extDir, { recursive: true });
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    await writeFile(join(wsDir, "series01", "slice_01.png"), tinyPng);
    await writeFile(join(extDir, "ext_slice.png"), tinyPng);
    await symlink(extDir, join(wsDir, "linked-scans"), process.platform === "win32" ? "junction" : "dir");

    const meshBodies: Array<Record<string, unknown>> = [];
    let meshRound = 0;
    const host = new ApiAgentHost({
      accountName: "local-medgemma",
      apiKind: "openai",
      baseUrl: "http://127.0.0.1:8787/api/mesh/v1",
      defaultModelId: "medgemma",
      local: true,
      resolveApiKey: () => null,
      fetchImpl: (async (url: unknown, init?: RequestInit) => {
        const u = String(url);
        if (u.endsWith("/models")) {
          return new Response(
            JSON.stringify({
              object: "list",
              data: [{ id: "medgemma", has_vision: true, supports_tools: true, context_length: 131072, parallel_slots: 2 }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        meshBodies.push(body);
        if (body["logprobs"] && Array.isArray(body["tools"]) && body["tools"].length > 0) {
          return new Response(
            JSON.stringify({ error: { code: 400, message: "logprobs is not supported with tools + stream" } }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        meshRound += 1;
        if (meshRound === 1) {
          return sseResponse([
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, id: "call_1", type: "function", function: { name: "read_image", arguments: JSON.stringify({ dir: "." }) } },
                    ],
                  },
                },
              ],
            },
            { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
          ]);
        }
        if (meshRound === 2) {
          return sseResponse([
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_2",
                        type: "function",
                        function: { name: "read_image", arguments: JSON.stringify({ file_path: "linked-scans/ext_slice.png" }) },
                      },
                    ],
                  },
                },
              ],
            },
            { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
          ]);
        }
        return sseResponse([{ choices: [{ delta: { content: "Inspected slice cleanly." }, finish_reason: "stop" }] }]);
      }) as unknown as typeof fetch,
    });
    await host.start("0.45.1");
    const events: Array<{ method: string; params: Record<string, unknown> }> = [];
    host.connection.onNotification((n) => events.push({ method: n.method, params: (n.params ?? {}) as Record<string, unknown> }));
    try {
      const started = (await host.connection.command("session/start", {
        workspaceRoot: wsDir,
        modelId: "medgemma",
        sessionPolicy: { mode: "read-only", allowedReadOnlyLinkRoots: [extDir] },
      })) as { session: { sessionId: string } };
      await host.connection.command("turn/start", {
        sessionId: started.session.sessionId,
        input: [{ type: "text", text: "Inspect workspace scans." }],
      });
      await waitFor(
        () => events.some((e) => e.method === "turn/completed" && e.params["sessionId"] === started.session.sessionId),
        "medgemma tool+vision turn",
      );
      assert.equal(meshBodies.length >= 4, true);
      assert.equal(meshBodies[0]?.["logprobs"], true);
      assert.equal(meshBodies[1]?.["logprobs"], undefined, "transparent retry after conditional 400 must omit logprobs");
      assert.equal(meshBodies[2]?.["logprobs"], undefined, "subsequent tool rounds must keep omitting logprobs without extra 400");
      assert.equal(meshBodies[3]?.["logprobs"], undefined);
      assert.ok(Array.isArray(meshBodies[0]?.["tools"]) && meshBodies[0]!["tools"].length > 0);
      // Confirm round 2 tool response reported subdirectory image hints (rather than throwing an error)
      const round2Msgs = meshBodies[2]?.["messages"] as Array<{ role: string; content: unknown }>;
      const toolReplyText = round2Msgs.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
      assert.match(toolReplyText, /series01/);
      // Confirm round 3 attached the symlinked PNG image
      const round3Msgs = meshBodies[3]?.["messages"] as Array<{ role: string; content: unknown }>;
      const hasAttachedImage = round3Msgs.some(
        (m) => Array.isArray(m.content) && m.content.some((part) => typeof part === "object" && part !== null && (part as Record<string, unknown>)["type"] === "image_url"),
      );
      assert.equal(hasAttachedImage, true, "read_image via file_path alias on allowedReadOnlyLinkRoots symlink must attach image");
    } finally {
      await host.close();
      await rm(rootDir, { recursive: true, force: true });
    }
  });
});
