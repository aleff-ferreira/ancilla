import http from "node:http";

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

function splitStringBySize(str, size) {
  if (!size || size <= 0 || size >= str.length) return [str];
  const out = [];
  for (let i = 0; i < str.length; i += size) {
    out.push(str.slice(i, i + size));
  }
  return out;
}

function buildOpenAiSseEvents(spec) {
  if (Array.isArray(spec.sseEvents)) {
    return spec.sseEvents;
  }
  const events = [];
  const id = spec.id || `chatcmpl_mock_${Date.now()}`;
  const model = spec.model || "mock-model";

  if (spec.reasoningContent) {
    const pieces = spec.splitReasoning ? splitStringBySize(spec.reasoningContent, spec.splitReasoning) : [spec.reasoningContent];
    for (const piece of pieces) {
      events.push({
        id,
        object: "chat.completion.chunk",
        model,
        choices: [{ index: 0, delta: { reasoning_content: piece }, finish_reason: null }],
      });
    }
  }

  const contentText = spec.inlineText ?? spec.text ?? "";
  if (contentText !== "") {
    const step = spec.deltaSize || contentText.length;
    for (const piece of splitStringBySize(contentText, step)) {
      events.push({
        id,
        object: "chat.completion.chunk",
        model,
        choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
      });
    }
  }

  if (Array.isArray(spec.toolCalls) && spec.toolCalls.length > 0) {
    events.push({
      id,
      object: "chat.completion.chunk",
      model,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: spec.toolCalls.map((tc, idx) => ({
              index: tc.index ?? idx,
              id: tc.id || `call_mock_${idx + 1}`,
              type: "function",
              function: {
                name: tc.name,
                arguments: typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments ?? {}),
              },
            })),
          },
          finish_reason: null,
        },
      ],
    });
  }

  const finishReason =
    spec.finishReason ?? (Array.isArray(spec.toolCalls) && spec.toolCalls.length > 0 ? "tool_calls" : "stop");

  const finalChunk = {
    id,
    object: "chat.completion.chunk",
    model,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
  };
  if (spec.timings) finalChunk.timings = spec.timings;
  if (spec.usage) finalChunk.usage = spec.usage;
  events.push(finalChunk);

  if (spec.usageOnlyChunk) {
    events.push({
      id,
      object: "chat.completion.chunk",
      model,
      choices: [],
      usage: spec.usageOnlyChunk,
    });
  }
  return events;
}

function buildResponsesSseEvents(spec) {
  if (Array.isArray(spec.sseEvents)) return spec.sseEvents;
  const events = [];
  if (spec.reasoningContent) {
    events.push({ type: "response.reasoning_summary_text.delta", delta: spec.reasoningContent });
  }
  if (spec.text) {
    const step = spec.deltaSize || spec.text.length;
    for (const piece of splitStringBySize(spec.text, step)) {
      events.push({ type: "response.output_text.delta", delta: piece });
    }
  }
  if (Array.isArray(spec.toolCalls)) {
    spec.toolCalls.forEach((tc, idx) => {
      events.push({
        type: "response.output_item.done",
        output_index: idx,
        item: {
          type: "function_call",
          call_id: tc.id || `call_resp_${idx + 1}`,
          name: tc.name,
          arguments: typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments ?? {}),
        },
      });
    });
  }
  const incomplete = spec.finishReason === "length" || spec.finishReason === "incomplete";
  events.push({
    type: incomplete ? "response.incomplete" : "response.completed",
    response: {
      status: incomplete ? "incomplete" : "completed",
      ...(spec.usage ? { usage: spec.usage } : {}),
    },
  });
  return events;
}

function buildAnthropicSseEvents(spec) {
  if (Array.isArray(spec.sseEvents)) return spec.sseEvents;
  const events = [];
  const usage = spec.usage || { input_tokens: 12, output_tokens: 8 };
  events.push({
    type: "message_start",
    message: { id: spec.id || "msg_mock_1", type: "message", role: "assistant", usage },
  });
  let idx = 0;
  if (spec.reasoningContent) {
    events.push({ type: "content_block_start", index: idx, content_block: { type: "thinking", thinking: "" } });
    events.push({ type: "content_block_delta", index: idx, delta: { type: "thinking_delta", thinking: spec.reasoningContent } });
    events.push({ type: "content_block_stop", index: idx });
    idx += 1;
  }
  if (spec.text) {
    events.push({ type: "content_block_start", index: idx, content_block: { type: "text", text: "" } });
    const step = spec.deltaSize || spec.text.length;
    for (const piece of splitStringBySize(spec.text, step)) {
      events.push({ type: "content_block_delta", index: idx, delta: { type: "text_delta", text: piece } });
    }
    events.push({ type: "content_block_stop", index: idx });
    idx += 1;
  }
  if (Array.isArray(spec.toolCalls)) {
    for (const tc of spec.toolCalls) {
      const id = tc.id || `toolu_${idx + 1}`;
      const argsJson = typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments ?? {});
      events.push({ type: "content_block_start", index: idx, content_block: { type: "tool_use", id, name: tc.name, input: {} } });
      events.push({ type: "content_block_delta", index: idx, delta: { type: "input_json_delta", partial_json: argsJson } });
      events.push({ type: "content_block_stop", index: idx });
      idx += 1;
    }
  }
  events.push({
    type: "message_delta",
    delta: {
      stop_reason:
        spec.finishReason === "length"
          ? "max_tokens"
          : Array.isArray(spec.toolCalls) && spec.toolCalls.length > 0
            ? "tool_use"
            : "end_turn",
    },
    usage,
  });
  events.push({ type: "message_stop" });
  return events;
}

function buildGeminiSseEvents(spec) {
  if (Array.isArray(spec.sseEvents)) return spec.sseEvents;
  const parts = [];
  if (spec.reasoningContent) {
    parts.push({ text: spec.reasoningContent, thought: true });
  }
  if (spec.text) {
    parts.push({ text: spec.text });
  }
  if (Array.isArray(spec.toolCalls)) {
    for (const tc of spec.toolCalls) {
      const argsObj =
        typeof tc.arguments === "string"
          ? JSON.parse(tc.arguments || "{}")
          : (tc.arguments ?? {});
      parts.push({
        functionCall: { name: tc.name, args: argsObj },
        ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
      });
    }
  }
  const chunk = {
    candidates: [
      {
        content: { role: "model", parts },
        finishReason: spec.finishReason === "length" ? "MAX_TOKENS" : "STOP",
      },
    ],
    ...(spec.usage ? { usageMetadata: spec.usage } : {}),
  };
  return [chunk];
}

export async function startMockUpstream(options = {}) {
  const capturedRequests = [];
  const queue = [];
  let models = options.models || [
    { id: "qwen4", context_length: 65536, max_seq_length: 65536, loaded: true, status: { value: "loaded" } },
    { id: "qwen4-long", context_length: 131072, max_seq_length: 131072, loaded: false, status: { value: "unloaded" } },
    { id: "qwen4-uncensored", context_length: 65536, max_seq_length: 65536, loaded: false, status: { value: "unloaded" } },
    { id: "cellgemma", loaded: false, status: { value: "unloaded" } },
  ];
  let customHandler = options.handler || null;

  const server = http.createServer(async (req, res) => {
    const abortCtrl = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        abortCtrl.abort();
        if (entry) entry.aborted = true;
      }
    };
    res.once("close", onClose);

    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    const path = parsedUrl.pathname;
    let body = null;
    if (rawBody.trim()) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = null;
      }
    }

    const entry = {
      index: capturedRequests.length,
      method: req.method || "GET",
      path,
      query: Object.fromEntries(parsedUrl.searchParams.entries()),
      headers: { ...req.headers },
      rawBody,
      body,
      receivedAt: Date.now(),
      aborted: false,
    };
    capturedRequests.push(entry);

    if (req.method === "GET" && (path === "/v1/models" || path === "/models")) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ object: "list", data: models }));
      return;
    }

    let spec = null;
    if (queue.length > 0) {
      const next = queue.shift();
      spec = typeof next === "function" ? await next(entry) : next;
    } else if (customHandler) {
      spec = await customHandler(entry);
    }

    if (!spec) {
      if (path.endsWith("/count_tokens")) {
        const approx = Math.max(1, Math.ceil(rawBody.length / 4));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ total_tokens: approx, input_tokens: approx, count: approx }));
        return;
      }
      if (path.endsWith("/embeddings")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }] }));
        return;
      }
      spec = { text: "Mock upstream OK.", usage: { prompt_tokens: 16, completion_tokens: 4 } };
    }

    if (spec.stallHeadersMs) {
      await sleep(spec.stallHeadersMs, abortCtrl.signal);
      if (abortCtrl.signal.aborted) return;
    }

    if (spec.status && spec.status >= 400) {
      const errHeaders = { "content-type": "application/json", ...(spec.headers || {}) };
      const errPayload =
        spec.errorBody !== undefined
          ? typeof spec.errorBody === "string"
            ? spec.errorBody
            : JSON.stringify(spec.errorBody)
          : JSON.stringify({
              error: {
                message: spec.errorMessage || `Mock HTTP ${spec.status}`,
                type: spec.errorType || "invalid_request_error",
                code: spec.errorCode || null,
              },
            });
      res.writeHead(spec.status, errHeaders);
      res.end(errPayload);
      return;
    }

    if (spec.jsonBody !== undefined) {
      res.writeHead(spec.status || 200, { "content-type": "application/json", ...(spec.headers || {}) });
      res.end(typeof spec.jsonBody === "string" ? spec.jsonBody : JSON.stringify(spec.jsonBody));
      return;
    }

    if (path.endsWith("/count_tokens")) {
      const approx = spec.totalTokens ?? Math.max(1, Math.ceil(rawBody.length / 4));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total_tokens: approx, input_tokens: approx, count: approx }));
      return;
    }

    const isAnthropic = path.endsWith("/messages");
    const isResponses = path.endsWith("/responses");
    const isGeminiStream = /:streamGenerateContent$/i.test(path);
    const isGeminiSync = /:generateContent$/i.test(path);

    if (isGeminiSync) {
      const evs = buildGeminiSseEvents(spec);
      res.writeHead(200, { "content-type": "application/json", ...(spec.headers || {}) });
      res.end(JSON.stringify(evs[0]));
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      ...(spec.headers || {}),
    });

    const sseEvents = isAnthropic
      ? buildAnthropicSseEvents(spec)
      : isResponses
        ? buildResponsesSseEvents(spec)
        : isGeminiStream
          ? buildGeminiSseEvents(spec)
          : buildOpenAiSseEvents(spec);

    const lines = [];
    for (const ev of sseEvents) {
      if (typeof ev === "string") {
        lines.push(ev);
      } else if (isAnthropic && ev?.type) {
        lines.push(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
      } else {
        lines.push(`data: ${JSON.stringify(ev)}\n\n`);
      }
    }
    if (!isAnthropic && !isResponses && !isGeminiStream && spec.omitDone !== true) {
      lines.push("data: [DONE]\n\n");
    }

    const rawSse = lines.join("");
    const wireChunks =
      spec.rawChunks ||
      (spec.chunkSize ? splitStringBySize(rawSse, spec.chunkSize) : lines);

    for (let i = 0; i < wireChunks.length; i += 1) {
      if (abortCtrl.signal.aborted || res.writableEnded) return;
      res.write(wireChunks[i]);
      if (i === 0 && spec.stallAfterFirstChunkMs) {
        await sleep(spec.stallAfterFirstChunkMs, abortCtrl.signal);
        if (abortCtrl.signal.aborted) return;
      } else if (spec.chunkDelayMs) {
        await sleep(spec.chunkDelayMs, abortCtrl.signal);
      }
    }
    if (!res.writableEnded) {
      res.end();
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const origin = `http://127.0.0.1:${port}`;

  return {
    port,
    origin,
    openaiBaseUrl: `${origin}/v1`,
    anthropicBaseUrl: `${origin}/v1`,
    googleBaseUrl: `${origin}/v1beta`,
    capturedRequests,
    setModels(nextModels) {
      models = nextModels;
    },
    setHandler(fn) {
      customHandler = fn;
    },
    enqueue(...specs) {
      queue.push(...specs);
    },
    reset() {
      capturedRequests.length = 0;
      queue.length = 0;
      customHandler = options.handler || null;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
