import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { AcpAgentHost, type SessionJournal } from "@ancilla/daemon";
import { FakeConnection, get, rawRequest, send, start, waitFor } from "./harness.js";

describe("M3 server.ts: SSE replay, CORS, cookie hygiene, tri-state effort, compact contract & M1/M2b wiring", () => {
  it("records SSE replay even when sse.size === 0, emits hello instanceId/replayGap, and includes last-event-id in CORS", async () => {
    const connection = new FakeConnection();
    connection.replies.set("session/start", { session: { sessionId: "s1" } });
    const { base, server } = await start(connection, { allowOrigins: ["https://remote.example"] });

    // CORS preflight includes last-event-id
    const preflight = await rawRequest(base, "/api/events", {
      method: "OPTIONS",
      headers: { origin: "https://remote.example" },
    });
    assert.match(String(preflight.headers["access-control-allow-headers"] ?? ""), /last-event-id/i);

    // Emit an event while zero SSE clients are connected
    (server as unknown as { emit: (t: string, p: unknown) => void }).emit("ancilla", { type: "test-ping", seq: 1 });
    (server as unknown as { emit: (t: string, p: unknown) => void }).emit("ancilla", { type: "test-ping", seq: 2 });

    // Reconnect with Last-Event-ID: 1 -> receives hello(instanceId, replayGap: false) + replayed event 2
    const ac = new AbortController();
    const res = await fetch(`${base}/api/events`, {
      headers: { "last-event-id": "1" },
      signal: ac.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let collected = "";
    for (let i = 0; i < 6 && !collected.includes('"seq":2'); i += 1) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<{ value?: Uint8Array; done: boolean }>((r) => setTimeout(() => r({ done: true }), 800)),
      ]);
      if (chunk.value) collected += decoder.decode(chunk.value, { stream: true });
      if (chunk.done) break;
    }
    ac.abort();
    await reader.cancel().catch(() => undefined);

    assert.match(collected, /"type":"hello"/);
    assert.match(collected, /"instanceId":"[^"]+"/);
    assert.match(collected, /"replayGap":false/);
    assert.match(collected, /"seq":2/);

    // Reconnect with future/stale cursor after restart (> nextSseEventId) -> replayGap: true
    const acGap = new AbortController();
    const gapRes = await fetch(`${base}/api/events?lastEventId=9999`, { signal: acGap.signal });
    const gapReader = gapRes.body!.getReader();
    const firstChunk = await gapReader.read();
    acGap.abort();
    await gapReader.cancel().catch(() => undefined);
    const gapText = firstChunk.value ? decoder.decode(firstChunk.value) : "";
    assert.match(gapText, /"replayGap":true/);
  });

  it("clears raw ancilla_token cookie when issuing ancilla_session in /api/auth and serveStatic", async () => {
    const staticDir = await mkdtemp(join(tmpdir(), "ancilla-static-m3-"));
    try {
      await writeFile(join(staticDir, "index.html"), "<html>ok</html>");
      const token = "strong-server-token-123456";
      const connection = new FakeConnection();
      const { base } = await start(connection, {
        token,
        staticDir,
        hmacSessionCookies: true,
      });

      const authRes = await rawRequest(base, "/api/auth", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token, hmacSession: true }),
      });
      assert.equal(authRes.status, 200);
      const authCookies = Array.isArray(authRes.headers["set-cookie"])
        ? authRes.headers["set-cookie"]
        : [String(authRes.headers["set-cookie"] ?? "")];
      assert.match(authCookies[0] ?? "", /^ancilla_session=/);
      assert.match(authCookies[1] ?? "", /^ancilla_token=;.*Max-Age=0/i);

      const staticRes = await rawRequest(base, `/?token=${encodeURIComponent(token)}`, {
        headers: { "x-forwarded-proto": "https" },
      });
      assert.equal(staticRes.status, 200);
      const staticCookies = Array.isArray(staticRes.headers["set-cookie"])
        ? staticRes.headers["set-cookie"]
        : [String(staticRes.headers["set-cookie"] ?? "")];
      assert.match(staticCookies[0] ?? "", /^ancilla_session=.*;\s*Secure/i);
      assert.match(staticCookies[1] ?? "", /^ancilla_token=;.*Max-Age=0.*;\s*Secure/i);
    } finally {
      await rm(staticDir, { recursive: true, force: true });
    }
  });

  it("supports tri-state reasoningEffort=null on /effort & /turns, normalizes /compact payload, sets enable_thinking:false on titles, and wires dagHandlers", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "ancilla-server-m3-"));
    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-server-m3-data-"));
    const connection = new FakeConnection();
    connection.replies.set("session/start", { session: { sessionId: "s-tri" } });
    connection.replies.set("session/compact", { ok: true, outcome: "noop", tokensBefore: 50, tokensAfter: 50 });
    connection.replies.set("turn/start", { turnId: "t1", status: "accepted", disposition: "started" });

    const seenTitleBodies: Array<Record<string, unknown>> = [];
    const mockLocalApi: HttpServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.method === "GET") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "qwen4", context_length: 65536 }] }));
          return;
        }
        seenTitleBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "Short Title" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
      });
    });
    const mockUrl = await new Promise<string>((resolve) => {
      mockLocalApi.listen(0, "127.0.0.1", () => {
        const addr = mockLocalApi.address() as { port: number };
        resolve(`http://127.0.0.1:${addr.port}/v1`);
      });
    });

    let serverToClose: Awaited<ReturnType<typeof start>>["server"] | undefined;
    try {
      const { base, server } = await start(connection, { dataDir });
      serverToClose = server;
      await send(base, "/api/sessions", { cwd: workDir });

      // 1. /effort accepts null
      const effNull = await send(base, "/api/sessions/s-tri/effort", { reasoningEffort: null });
      assert.equal(effNull.status, 200);
      assert.equal(connection.of("session/setReasoningEffort").at(-1)?.params?.["reasoningEffort"], null);

      // 2. /turns accepts reasoningEffort: null and forwards null
      await send(base, "/api/sessions/s-tri/effort", { reasoningEffort: "high" });
      const turnNull = await send(base, "/api/turns", { sessionId: "s-tri", text: "Hello", reasoningEffort: null });
      assert.equal(turnNull.status, 200);
      assert.equal(connection.of("session/setReasoningEffort").at(-1)?.params?.["reasoningEffort"], null);
      assert.equal(connection.of("turn/start").at(-1)?.params?.["reasoningEffort"], null);

      // 3. /compact normalizes status & reason
      const cmp = await send(base, "/api/sessions/s-tri/compact", {});
      assert.equal(cmp.status, 200);
      assert.equal(cmp.json.result.outcome, "noop");
      assert.equal(cmp.json.result.status, "noop");
      assert.equal(cmp.json.result.reason, null);

      // 4. AssistantService receives dagHandlers wired
      await send(base, "/api/assistant/profile", { enabled: true }, "PATCH");
      const assistant = (server as unknown as { assistant: { executive?: { opts?: { dagHandlers?: Record<string, unknown> } } } | null }).assistant;
      assert.ok(assistant?.executive?.opts?.dagHandlers?.["connectorRead"]);
      assert.ok(assistant?.executive?.opts?.dagHandlers?.["browserExtract"]);
      assert.ok(assistant?.executive?.opts?.dagHandlers?.["deepResearch"]);

      // 5. generateApiThreadTitle sends enable_thinking: false on local model
      const acctRes = await send(base, "/api/providers/accounts", {
        providerId: "api",
        name: "Local Title Mock",
        apiKind: "openai",
        apiBaseUrl: mockUrl,
        defaultModelId: "qwen4",
      });
      const title = await (server as unknown as {
        generateApiThreadTitle: (s: Record<string, unknown>, text: string, m: string | null) => Promise<string | null>;
      }).generateApiThreadTitle(
        { id: "s-title", accountId: acctRes.json.account.id, modelId: "qwen4" },
        "Debug the context compaction pipeline",
        "qwen4",
      );
      assert.equal(title, "Short Title");
      assert.deepEqual(seenTitleBodies[0]?.["chat_template_kwargs"], { enable_thinking: false });

      // 6. staticModelCatalog enriches customModels and fallback seeds with extractKnownModelMeta
      const customAcctRes = await send(base, "/api/providers/accounts", {
        providerId: "api",
        name: "Static Fallback Mock",
        apiKind: "openai",
        apiBaseUrl: "http://127.0.0.1:1/v1",
        defaultModelId: "qwen4-uncensored",
        customModels: ["qwen4-uncensored", "cellgemma"],
      });
      const catalog = (server as unknown as {
        staticModelCatalog: (p: string, id: string | null) => { models: Array<Record<string, unknown>> };
      }).staticModelCatalog("api", customAcctRes.json.account.id);
      const uncensored = catalog.models.find((m) => m["modelId"] === "qwen4-uncensored");
      const cg = catalog.models.find((m) => m["modelId"] === "cellgemma");
      assert.equal(uncensored?.["contextWindowTokens"], 65536);
      assert.equal(uncensored?.["supportsTools"], true);
      assert.equal(uncensored?.["isConversational"], true);
      assert.deepEqual(uncensored?.["supportedReasoningEfforts"], ["low", "high", "xhigh"]);
      assert.equal(uncensored?.["defaultReasoningEffort"], null);
      assert.equal(uncensored?.["modelFamily"], "qwen");
      assert.equal(cg?.["contextWindowTokens"], 16384);
      assert.equal(cg?.["supportsTools"], false);
      assert.equal(cg?.["isConversational"], false);
      assert.deepEqual(cg?.["supportedReasoningEfforts"], []);
      assert.equal(cg?.["defaultReasoningEffort"], null);
      assert.equal(cg?.["modelFamily"], "cellgemma");
    } finally {
      await serverToClose?.close();
      mockLocalApi.closeAllConnections?.();
      await new Promise<void>((r) => mockLocalApi.close(() => r()));
      await rm(workDir, { recursive: true, force: true });
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("evicts detached session state on shared api host across api -> acp-custom -> api switch while another session keeps the api host bound", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "ancilla-server-evict-work-"));
    const dataDir = await mkdtemp(join(tmpdir(), "ancilla-server-evict-data-"));
    const openAiRequests: Array<{ model: string; messages: Array<{ role: string; content: string }> }> = [];
    const acpPrompts: string[] = [];

    const mockOpenAi: HttpServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.method === "GET") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "qwen4", context_length: 65536 }] }));
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
          model?: string;
          messages?: Array<{ role: string; content: string }>;
        };
        if (Array.isArray(body.messages)) {
          openAiRequests.push({ model: body.model ?? "", messages: body.messages });
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "API_OK" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
      });
    });
    const mockUrl = await new Promise<string>((resolve) => {
      mockOpenAi.listen(0, "127.0.0.1", () => {
        const addr = mockOpenAi.address() as { port: number };
        resolve(`http://127.0.0.1:${addr.port}/v1`);
      });
    });

    const createInlineAcpSpawn = () => () => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const proc = new EventEmitter() as EventEmitter & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        pid: number;
        killed: boolean;
        kill: () => boolean;
      };
      proc.stdin = stdin;
      proc.stdout = stdout;
      proc.stderr = stderr;
      proc.pid = 424242;
      proc.killed = false;
      proc.kill = () => {
        proc.killed = true;
        stdout.end();
        stderr.end();
        proc.emit("exit", 0, null);
        return true;
      };
      let buf = "";
      let seq = 0;
      const sendLine = (obj: unknown) => {
        stdout.write(`${JSON.stringify(obj)}\n`);
      };
      stdin.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        let idx = buf.indexOf("\n");
        while (idx >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          idx = buf.indexOf("\n");
          if (!line) continue;
          const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
          if (msg.method === "initialize") {
            sendLine({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: 1, agentInfo: { name: "fake-acp", version: "1.0.0" }, agentCapabilities: { loadSession: true } },
            });
          } else if (msg.method === "session/new") {
            sendLine({
              jsonrpc: "2.0",
              id: msg.id,
              result: { sessionId: `acp_${++seq}`, models: { currentModelId: "acp-model", availableModels: [{ modelId: "acp-model", name: "ACP Model" }] } },
            });
          } else if (msg.method === "session/prompt") {
            const sid = String(msg.params?.["sessionId"] ?? "");
            const blocks = Array.isArray(msg.params?.["prompt"]) ? msg.params["prompt"] : [];
            const txt = blocks
              .map((b) => (typeof b === "object" && b !== null ? String((b as Record<string, unknown>)["text"] ?? "") : ""))
              .join("\n");
            acpPrompts.push(txt);
            sendLine({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "ACP_TURN2_CONFIRMED_REPLY" },
                },
              },
            });
            sendLine({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });
          } else if (msg.id !== undefined) {
            sendLine({ jsonrpc: "2.0", id: msg.id, result: {} });
          }
        }
      });
      return proc as never;
    };

    let serverRef: Awaited<ReturnType<typeof start>>["server"] | undefined;
    try {
      const connection = new FakeConnection();
      const started = await start(connection, {
        dataDir,
        providerHostFactory: ({ providerId, target }) => {
          if (providerId !== "acp-custom") return null;
          const journal = (serverRef as unknown as { store: { sessionJournal: () => SessionJournal } }).store.sessionJournal();
          return new AcpAgentHost(target, { providerId, journal, spawnFn: createInlineAcpSpawn() });
        },
      });
      serverRef = started.server;
      const base = started.base;

      const apiAcct = await send(base, "/api/providers/accounts", {
        providerId: "api",
        name: "Shared API",
        apiKind: "openai",
        apiBaseUrl: mockUrl,
        defaultModelId: "qwen4",
      });
      assert.equal(apiAcct.status, 200);
      const apiAcctId = apiAcct.json.account.id as string;

      const acpAcct = await send(base, "/api/providers/accounts", {
        providerId: "acp-custom",
        name: "Inline ACP",
        binaryPath: "fake-acp",
        args: ["--acp"],
      });
      assert.equal(acpAcct.status, 200);
      const acpAcctId = acpAcct.json.account.id as string;

      const sessA = await send(base, "/api/sessions", { cwd: workDir, providerId: "api", accountId: apiAcctId });
      const sessB = await send(base, "/api/sessions", { cwd: workDir, providerId: "api", accountId: apiAcctId });
      const sA = sessA.json.session.sessionId as string;
      const sB = sessB.json.session.sessionId as string;

      const waitTurnDone = async (sid: string, expectedCount: number) => {
        await waitFor(async () => {
          const list = await get(base, "/api/sessions");
          const row = (list.sessions as Array<{ sessionId: string; turnCount: number; live?: { activeTurnId?: string | null } }>).find(
            (s) => s.sessionId === sid,
          );
          return Boolean(row && row.turnCount >= expectedCount && !row.live?.activeTurnId);
        }, `turn ${expectedCount} done for ${sid}`);
      };

      // Turn 1 on both sA and sB on the SAME shared ApiAgentHost
      assert.equal((await send(base, "/api/turns", { sessionId: sA, text: "A_TURN1_PROMPT" })).status, 200);
      await waitTurnDone(sA, 1);
      assert.equal((await send(base, "/api/turns", { sessionId: sB, text: "B_TURN1_PROMPT" })).status, 200);
      await waitTurnDone(sB, 1);

      // Switch sA from api -> acp-custom while sB stays bound to the api host
      const toAcp = await send(base, `/api/sessions/${sA}`, { providerId: "acp-custom", accountId: acpAcctId }, "PATCH");
      assert.equal(toAcp.status, 200);

      // Turn 2 on acp-custom
      assert.equal((await send(base, "/api/turns", { sessionId: sA, text: "A_TURN2_ACP_SECRET_CONSTRAINT" })).status, 200);
      await waitTurnDone(sA, 2);
      assert.ok(acpPrompts.some((p) => p.includes("A_TURN1_PROMPT") && p.includes("A_TURN2_ACP_SECRET_CONSTRAINT")));

      // Switch sA back from acp-custom -> api (same shared ApiAgentHost kept alive by sB!)
      const backToApi = await send(base, `/api/sessions/${sA}`, { providerId: "api", accountId: apiAcctId }, "PATCH");
      assert.equal(backToApi.status, 200);

      // Turn 3 on sA back on api -> MUST include Turn 2 executed on acp-custom
      const beforeTurn3 = openAiRequests.length;
      assert.equal((await send(base, "/api/turns", { sessionId: sA, text: "A_TURN3_PROMPT" })).status, 200);
      await waitTurnDone(sA, 3);
      const turn3Req = openAiRequests.slice(beforeTurn3).find((r) => JSON.stringify(r.messages).includes("A_TURN3_PROMPT"));
      assert.ok(turn3Req, "expected Turn 3 OpenAI request");
      const joinedMsgs = JSON.stringify(turn3Req.messages);
      assert.match(joinedMsgs, /A_TURN1_PROMPT/);
      assert.match(joinedMsgs, /A_TURN2_ACP_SECRET_CONSTRAINT/);
      assert.match(joinedMsgs, /ACP_TURN2_CONFIRMED_REPLY/);
      assert.match(joinedMsgs, /A_TURN3_PROMPT/);

      // sB remained unaffected on the same shared api host
      assert.equal((await send(base, "/api/turns", { sessionId: sB, text: "B_TURN2_PROMPT" })).status, 200);
      await waitTurnDone(sB, 2);
    } finally {
      await serverRef?.close();
      mockOpenAi.closeAllConnections?.();
      await new Promise<void>((r) => mockOpenAi.close(() => r()));
      await rm(workDir, { recursive: true, force: true });
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
