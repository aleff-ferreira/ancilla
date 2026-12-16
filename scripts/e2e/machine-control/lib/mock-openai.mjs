import http from "node:http";
import { registerCleanup } from "./config.mjs";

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

function normalizeToolCall(tc, idx) {
  const args =
    typeof tc.arguments === "string"
      ? tc.arguments
      : JSON.stringify(tc.arguments ?? {});
  return {
    index: tc.index ?? idx,
    id: tc.id || `call_mock_${idx + 1}`,
    name: tc.name,
    arguments: args,
    splitArgsSize: tc.splitArgsSize ?? 0,
  };
}

function buildSseChunks(spec, defaultModel) {
  if (Array.isArray(spec.sseEvents)) {
    return spec.sseEvents;
  }
  const events = [];
  const id = spec.id || `chatcmpl_mock_${Date.now()}`;
  const model = spec.model || defaultModel || "mock-gpt";

  if (spec.reasoningContent) {
    const pieces = spec.splitReasoning
      ? splitStringBySize(spec.reasoningContent, spec.splitReasoning)
      : [spec.reasoningContent];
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

  const normalizedCalls = Array.isArray(spec.toolCalls)
    ? spec.toolCalls.map((tc, idx) => normalizeToolCall(tc, idx))
    : [];

  if (normalizedCalls.length > 0) {
    const hasIncremental = normalizedCalls.some((tc) => tc.splitArgsSize > 0);
    if (hasIncremental) {
      for (const tc of normalizedCalls) {
        events.push({
          id,
          object: "chat.completion.chunk",
          model,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: tc.index,
                    id: tc.id,
                    type: "function",
                    function: { name: tc.name, arguments: "" },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
        const argParts = splitStringBySize(tc.arguments, tc.splitArgsSize || tc.arguments.length);
        for (const part of argParts) {
          events.push({
            id,
            object: "chat.completion.chunk",
            model,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: tc.index,
                      function: { arguments: part },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          });
        }
      }
    } else {
      events.push({
        id,
        object: "chat.completion.chunk",
        model,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: normalizedCalls.map((tc) => ({
                index: tc.index,
                id: tc.id,
                type: "function",
                function: { name: tc.name, arguments: tc.arguments },
              })),
            },
            finish_reason: null,
          },
        ],
      });
    }
  }

  const finishReason =
    spec.finishReason ?? (normalizedCalls.length > 0 ? "tool_calls" : "stop");

  const finalChunk = {
    id,
    object: "chat.completion.chunk",
    model,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    usage: spec.usage ?? { prompt_tokens: 32, completion_tokens: 16 },
  };
  if (spec.timings) finalChunk.timings = spec.timings;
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

function buildJsonResponse(spec, defaultModel) {
  const id = spec.id || `chatcmpl_mock_${Date.now()}`;
  const model = spec.model || defaultModel || "mock-gpt";
  const normalizedCalls = Array.isArray(spec.toolCalls)
    ? spec.toolCalls.map((tc, idx) => normalizeToolCall(tc, idx))
    : [];
  const hasToolCalls = normalizedCalls.length > 0;
  const finishReason = spec.finishReason ?? (hasToolCalls ? "tool_calls" : "stop");
  const contentText = spec.inlineText ?? spec.text ?? (hasToolCalls ? null : "");

  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: contentText,
          ...(hasToolCalls
            ? {
                tool_calls: normalizedCalls.map((tc) => ({
                  id: tc.id,
                  type: "function",
                  function: { name: tc.name, arguments: tc.arguments },
                })),
              }
            : {}),
          ...(spec.reasoningContent ? { reasoning_content: spec.reasoningContent } : {}),
        },
        finish_reason: finishReason,
      },
    ],
    usage: spec.usage ?? { prompt_tokens: 32, completion_tokens: 16 },
  };
}

export async function startMockOpenAi(options = {}) {
  const requests = [];
  const queue = [];
  const waiters = [];

  let models = options.models || [
    { id: "mock-gpt", object: "model", context_length: 65536 },
    { id: "qwen4", object: "model", context_length: 65536 },
  ];
  let customHandler = typeof options.handler === "function" ? options.handler : null;

  if (Array.isArray(options.turns)) {
    queue.push(...options.turns);
  } else if (Array.isArray(options)) {
    queue.push(...options);
  }

  const notifyWaiters = () => {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const w = waiters[i];
      const match = requests.find((r) => w.predicate(r));
      if (match) {
        waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(match);
      }
    }
  };

  const server = http.createServer(async (req, res) => {
    const abortCtrl = new AbortController();
    let entry = null;

    res.once("close", () => {
      if (!res.writableEnded) {
        abortCtrl.abort();
        if (entry) entry.aborted = true;
      }
    });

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

    if (req.method === "GET" && (path === "/v1/models" || path === "/models")) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ object: "list", data: models }));
      return;
    }

    const tools = Array.isArray(body?.tools) ? body.tools : [];
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    entry = {
      index: requests.length,
      method: req.method || "POST",
      path,
      query: Object.fromEntries(parsedUrl.searchParams.entries()),
      headers: { ...req.headers },
      rawBody,
      body,
      model: body?.model ?? null,
      stream: body?.stream === true,
      messages,
      tools,
      toolNames: tools.map((t) => t?.function?.name ?? t?.name).filter(Boolean),
      receivedAt: Date.now(),
      aborted: false,
    };
    requests.push(entry);
    notifyWaiters();

    if (req.method !== "POST" || (path !== "/v1/chat/completions" && path !== "/chat/completions")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Unsupported mock OpenAI route: ${req.method} ${path}` } }));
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
      spec = { text: "Mock OpenAI OK.", usage: { prompt_tokens: 32, completion_tokens: 8 } };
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

    const isStreaming = body?.stream === true && spec.forceJson !== true;
    if (!isStreaming) {
      const payload = buildJsonResponse(spec, entry.model);
      res.writeHead(spec.status || 200, { "content-type": "application/json", ...(spec.headers || {}) });
      res.end(JSON.stringify(payload));
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      ...(spec.headers || {}),
    });

    const sseEvents = buildSseChunks(spec, entry.model);
    const lines = [];
    for (const ev of sseEvents) {
      if (typeof ev === "string") {
        lines.push(ev);
      } else {
        lines.push(`data: ${JSON.stringify(ev)}\n\n`);
      }
    }
    if (spec.omitDone !== true) {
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
  let closed = false;

  const instance = {
    port,
    origin,
    baseUrl: `${origin}/v1`,
    openaiBaseUrl: `${origin}/v1`,
    requests,
    setModels(nextModels) {
      models = nextModels;
    },
    setHandler(fn) {
      customHandler = fn;
    },
    enqueue(...specs) {
      queue.push(...specs);
    },
    enqueueTurn(...specs) {
      queue.push(...specs);
    },
    enqueueToolRound(toolCalls, opts = {}) {
      const list = Array.isArray(toolCalls) ? toolCalls : [toolCalls];
      queue.push({ ...opts, toolCalls: list });
    },
    enqueueText(text, opts = {}) {
      queue.push({ ...opts, text });
    },
    waitForRequest(predicate = () => true, timeoutMs = 10_000) {
      const existing = requests.find((r) => predicate(r));
      if (existing) return Promise.resolve(existing);
      if (closed) {
        return Promise.reject(new Error("Mock OpenAI server closed before matching request arrived"));
      }
      return new Promise((resolvePromise, rejectPromise) => {
        const entry = {
          predicate,
          resolve: resolvePromise,
          reject: rejectPromise,
          timer: setTimeout(() => {
            const idx = waiters.indexOf(entry);
            if (idx >= 0) waiters.splice(idx, 1);
            rejectPromise(new Error(`Timed out after ${timeoutMs}ms waiting for mock OpenAI request`));
          }, timeoutMs),
        };
        waiters.push(entry);
      });
    },
    reset() {
      requests.length = 0;
      queue.length = 0;
      customHandler = typeof options.handler === "function" ? options.handler : null;
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const w of waiters.splice(0)) {
        clearTimeout(w.timer);
        w.reject(new Error("Mock OpenAI server closed before matching request arrived"));
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };

  registerCleanup(() => instance.close());
  return instance;
}
