import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  AcpAgentHost,
  AncillaStore,
  ClaudeCliStreamHost,
  CodexAppServerHost,
  SessionManager,
  UnsupportedCapabilityError,
  parseCodexRateLimits,
  planProviderCli,
  planProviderServe,
  probeProviderBinary,
  type MspNotification,
} from "../src/index.js";
import { createFakeAcpSpawn } from "./fakes/fakeAcpAgent.js";
import { createFakeClaudeSpawn } from "./fakes/fakeClaudeStream.js";
import { createFakeCodexSpawn } from "./fakes/fakeCodexAppServer.js";
import { createFakeStdioHarness } from "./fakes/fakeStdioProc.js";

function waitForNotification(
  notifications: MspNotification[],
  predicate: (n: MspNotification) => boolean,
  timeoutMs = 2000,
): Promise<MspNotification> {
  const found = notifications.find(predicate);
  if (found) return Promise.resolve(found);
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      const match = notifications.find(predicate);
      if (match) {
        clearInterval(timer);
        resolve(match);
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`Timed out waiting for notification; saw: ${notifications.map((n) => n.method).join(", ")}`));
      }
    }, 10);
  });
}

describe("ACP driver conformance (Gemini / Copilot / Custom ACP)", () => {
  it("streams thoughts, tool calls, messages, approvals, usage, and hydrates from journal across restarts", async () => {
    const store = new AncillaStore(":memory:");
    const journal = store.sessionJournal();
    const host = new AcpAgentHost(
      { command: "gemini", args: ["--acp"], cwd: "/tmp" },
      { providerId: "gemini", spawnFn: createFakeAcpSpawn({ requirePermissionForPrompt: "NEEDS_PERM" }), journal },
    );
    await host.start("0.27.3");

    const manager = new SessionManager(host.connection, {
      providerId: host.providerId,
      capabilities: host.capabilities,
    });
    const notifications: MspNotification[] = [];
    manager.onNotification((n) => notifications.push(n));

    const started = await manager.startSession({ workspaceRoot: "/tmp" });
    assert.ok(started.sessionId);

    const models = (await manager.listModels()) as { models: { modelId: string }[] };
    assert.ok(models.models.some((m) => m.modelId === "gemini-2.5-pro"));

    await manager.sendTurn(started.sessionId, "hello acp");
    await waitForNotification(
      notifications,
      (n) => n.method === "turn/completed" && (n.params as Record<string, unknown>)?.["sessionId"] === started.sessionId,
    );

    assert.ok(
      notifications.some(
        (n) => n.method === "item/delta" && (n.params as Record<string, unknown>)?.["field"] === "summary.0",
      ),
    );
    assert.ok(
      notifications.some(
        (n) => n.method === "item/delta" && (n.params as Record<string, unknown>)?.["field"] === "text",
      ),
    );
    assert.ok(notifications.some((n) => n.method === "session/tokenUsage"));

    // Interactive permission prompt -> Ancilla approval decision
    const beforePermCount = notifications.filter((n) => n.method === "turn/completed").length;
    await manager.sendTurn(started.sessionId, "NEEDS_PERM run suite");
    const approvalReq = await waitForNotification(notifications, (n) => n.method === "approval/requested");
    const reqParams = approvalReq.params as Record<string, unknown>;
    await manager.decideApproval({
      sessionId: started.sessionId,
      approvalId: String(reqParams["approvalId"]),
      requirementId: reqParams["requirementId"],
      choiceId: "allow",
    });
    await waitForNotification(
      notifications,
      () => notifications.filter((n) => n.method === "turn/completed").length > beforePermCount,
    );

    // Unsupported capability throws UnsupportedCapabilityError cleanly
    await assert.rejects(
      () => manager.goal(started.sessionId, "set", "ship feature"),
      (err: unknown) => err instanceof UnsupportedCapabilityError && err.status === 400,
    );

    await host.close();

    // Reopen a fresh host over the same SQLite journal and verify full transcript replay
    const reopenedHost = new AcpAgentHost(
      { command: "gemini", args: ["--acp"], cwd: "/tmp" },
      { providerId: "gemini", spawnFn: createFakeAcpSpawn(), journal },
    );
    await reopenedHost.start("0.27.3");
    const reopenedManager = new SessionManager(reopenedHost.connection, {
      providerId: reopenedHost.providerId,
      capabilities: reopenedHost.capabilities,
    });
    await reopenedManager.resumeSession(started.sessionId, true);
    const page = await reopenedManager.pageView(started.sessionId, { direction: "backward", limit: 200 });
    assert.ok(page.events.length > 0, "journal events replayed on reopened host");
    await reopenedHost.close();
    store.close();
  });

  it("discovers live subscription models via session/new probe before startSession and supports ACP configOptions", async () => {
    const configCalls: Record<string, unknown>[] = [];
    const host = new AcpAgentHost(
      { command: "copilot", args: ["--acp", "--stdio"], cwd: "/tmp" },
      {
        providerId: "copilot",
        spawnFn: createFakeAcpSpawn({
          useConfigOptionsForModels: true,
          onSetConfigOption: (params) => configCalls.push(params),
        }),
      },
    );
    await host.start("0.27.3");
    const manager = new SessionManager(host.connection, {
      providerId: host.providerId,
      capabilities: host.capabilities,
    });

    // Called BEFORE startSession — should probe session/new and parse grouped configOptions
    const catalog = (await manager.listModels()) as {
      source: string;
      models: { modelId: string; displayLabel: string; isDefault: boolean; variants?: string[] }[];
    };
    assert.equal(catalog.source, "providerCatalog");
    assert.deepEqual(
      catalog.models.map((m) => [m.modelId, m.isDefault]),
      [
        ["claude-opus-4.6", false],
        ["claude-sonnet-4.6", true],
      ],
    );
    assert.deepEqual(catalog.models[0]?.variants, ["low", "medium", "high"]);

    const started = await manager.startSession({ workspaceRoot: "/tmp" });
    assert.equal((started.raw as { session?: { modelId?: string } }).session?.modelId, "claude-sonnet-4.6");
    await manager.setSessionModel(started.sessionId, "claude-opus-4.6");
    assert.ok(configCalls.some((c) => c["configId"] === "model_choice" && c["value"] === "claude-opus-4.6"));

    await manager.setReasoningEffort(started.sessionId, "high");
    assert.ok(configCalls.some((c) => c["configId"] === "thought_level" && c["value"] === "high"));

    await host.close();
  });

  it("blocks symlink escapes in confinePath and scrubs ANCILLA_* / credential env vars in terminal/create", async () => {
    const root = mkdtempSync(join(tmpdir(), "ancilla-acp-sec-root-"));
    const outside = mkdtempSync(join(tmpdir(), "ancilla-acp-sec-out-"));
    const prevAncillaTok = process.env["ANCILLA_SERVER_TOKEN"];
    const prevMcpTok = process.env["ANCILLA_ASSISTANT_MCP_TOKEN"];
    const prevApiKey = process.env["OPENAI_API_KEY"];
    const prevApiToken = process.env["CLOUDFLARE_API_TOKEN"];
    process.env["ANCILLA_SERVER_TOKEN"] = "secret-server-token";
    process.env["ANCILLA_ASSISTANT_MCP_TOKEN"] = "secret-mcp-token";
    process.env["OPENAI_API_KEY"] = "sk-secret-openai-key";
    process.env["CLOUDFLARE_API_TOKEN"] = "cf-secret-api-token";

    try {
      mkdirSync(join(root, "sub"), { recursive: true });
      writeFileSync(join(root, "inside.txt"), "safe-content");
      writeFileSync(join(root, "..notes.txt"), "double-dot-filename");
      writeFileSync(join(outside, "secret.txt"), "outside-secret");
      symlinkSync(outside, join(root, "escape-dir"), "dir");
      symlinkSync(join(outside, "secret.txt"), join(root, "escape-file.txt"), "file");

      let agentSend!: (msg: unknown) => void;
      const clientResponses = new Map<number, Record<string, unknown>>();
      const spawnFn = () => {
        let onData!: (chunk: Buffer) => void;
        const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
        const emit = (ev: string, ...args: unknown[]) => {
          for (const h of handlers.get(ev) ?? []) h(...args);
        };
        agentSend = (msg: unknown) => {
          onData(Buffer.from(`${JSON.stringify(msg)}\n`, "utf8"));
        };
        const proc = {
          stdin: {
            write(chunk: string) {
              for (const line of chunk.split("\n")) {
                if (!line.trim()) continue;
                const msg = JSON.parse(line) as Record<string, unknown>;
                if (msg["method"] === "initialize") {
                  agentSend({
                    jsonrpc: "2.0",
                    id: msg["id"],
                    result: { protocolVersion: 1, agentInfo: { name: "sec-acp", version: "1" }, agentCapabilities: {} },
                  });
                } else if (msg["method"] === "session/new") {
                  agentSend({ jsonrpc: "2.0", id: msg["id"], result: { sessionId: "acp_sec_1" } });
                } else if ("id" in msg && typeof msg["id"] === "number" && ("result" in msg || "error" in msg)) {
                  clientResponses.set(msg["id"], msg);
                }
              }
              return true;
            },
            end() {},
          },
          stdout: {
            on(ev: string, cb: (chunk: Buffer) => void) {
              if (ev === "data") onData = cb;
            },
          },
          stderr: { on() {} },
          on(ev: string, cb: (...args: unknown[]) => void) {
            const list = handlers.get(ev) ?? [];
            list.push(cb);
            handlers.set(ev, list);
          },
          kill() {
            emit("exit", 0, null);
          },
        };
        return proc as unknown as ReturnType<ReturnType<typeof createFakeAcpSpawn>>;
      };

      const host = new AcpAgentHost({ command: "gemini", args: ["--acp"], cwd: root }, { providerId: "gemini", spawnFn });
      await host.start("0.27.3");
      const manager = new SessionManager(host.connection, { providerId: host.providerId, capabilities: host.capabilities });
      const started = await manager.startSession({ workspaceRoot: root, approvalMode: "allowAll" });
      assert.ok(started.sessionId);

      const askAgent = async (id: number, method: string, params: Record<string, unknown>) => {
        agentSend({ jsonrpc: "2.0", id, method, params });
        const deadline = Date.now() + 2000;
        while (!clientResponses.has(id) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
        return clientResponses.get(id)!;
      };

      const readSafe = await askAgent(101, "fs/read_text_file", { sessionId: "acp_sec_1", path: "inside.txt" });
      assert.equal((readSafe["result"] as { content: string }).content, "safe-content");

      const readDoubleDot = await askAgent(108, "fs/read_text_file", { sessionId: "acp_sec_1", path: "..notes.txt" });
      assert.equal((readDoubleDot["result"] as { content: string }).content, "double-dot-filename");

      const readParentTraversal = await askAgent(109, "fs/read_text_file", {
        sessionId: "acp_sec_1",
        path: "../outside.txt",
      });
      assert.ok(readParentTraversal["error"], "parent directory traversal must still be rejected");

      const readEscape = await askAgent(102, "fs/read_text_file", { sessionId: "acp_sec_1", path: "escape-file.txt" });
      assert.ok(readEscape["error"], "symlink read escape must be rejected");

      const writeEscape = await askAgent(103, "fs/write_text_file", {
        sessionId: "acp_sec_1",
        path: "escape-dir/new-pwn.txt",
        content: "bad",
      });
      assert.ok(writeEscape["error"], "new file inside symlinked dir must be rejected");
      assert.throws(() => readFileSync(join(outside, "new-pwn.txt"), "utf8"));

      const termEscape = await askAgent(104, "terminal/create", {
        sessionId: "acp_sec_1",
        command: process.execPath,
        args: ["-e", "console.log('ok')"],
        cwd: "escape-dir",
      });
      assert.ok(termEscape["error"], "terminal/create symlink cwd escape must be rejected");

      const termOk = await askAgent(105, "terminal/create", {
        sessionId: "acp_sec_1",
        command: process.execPath,
        args: [
          "-e",
          "console.log(JSON.stringify({ a: process.env.ANCILLA_SERVER_TOKEN ?? null, m: process.env.ANCILLA_ASSISTANT_MCP_TOKEN ?? null, k: process.env.OPENAI_API_KEY ?? null, t: process.env.CLOUDFLARE_API_TOKEN ?? null }))",
        ],
      });
      const termId = (termOk["result"] as { terminalId: string }).terminalId;
      await askAgent(106, "terminal/wait_for_exit", { terminalId: termId });
      const outRes = await askAgent(107, "terminal/output", { terminalId: termId });
      const parsedEnv = JSON.parse((outRes["result"] as { output: string }).output.trim()) as Record<string, unknown>;
      assert.deepEqual(parsedEnv, { a: null, m: null, k: null, t: null });

      await host.close();
    } finally {
      if (prevAncillaTok === undefined) delete process.env["ANCILLA_SERVER_TOKEN"];
      else process.env["ANCILLA_SERVER_TOKEN"] = prevAncillaTok;
      if (prevMcpTok === undefined) delete process.env["ANCILLA_ASSISTANT_MCP_TOKEN"];
      else process.env["ANCILLA_ASSISTANT_MCP_TOKEN"] = prevMcpTok;
      if (prevApiKey === undefined) delete process.env["OPENAI_API_KEY"];
      else process.env["OPENAI_API_KEY"] = prevApiKey;
      if (prevApiToken === undefined) delete process.env["CLOUDFLARE_API_TOKEN"];
      else process.env["CLOUDFLARE_API_TOKEN"] = prevApiToken;
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("OpenAI Codex app-server driver conformance", () => {
  it("supports thread start, rate limits, models, approvals, interactive questions, fork, and compact", async () => {
    const host = new CodexAppServerHost(
      { command: "codex", args: ["app-server", "--listen", "stdio://"], cwd: "/tmp" },
      {
        spawnFn: createFakeCodexSpawn({
          requireApprovalOnPrompt: "CHECK_GIT",
          requireQuestionOnPrompt: "ASK_ENV",
        }),
      },
    );
    await host.start("0.27.3");
    const manager = new SessionManager(host.connection, {
      providerId: host.providerId,
      capabilities: host.capabilities,
    });
    const notifications: MspNotification[] = [];
    manager.onNotification((n) => notifications.push(n));

    const started = await manager.startSession({ workspaceRoot: "/tmp" });

    // Rate-limit window read
    await waitForNotification(notifications, (n) => n.method === "usage/changed");
    const subUsage = await manager.readSubscriptionUsage();
    assert.ok(subUsage);
    assert.equal(subUsage.tier, "pro");
    assert.equal(subUsage.window.usedPercent, 22.5);

    // Model list
    const models = (await manager.listModels()) as { models: { modelId: string }[] };
    assert.ok(models.models.some((m) => m.modelId === "gpt-5.3-codex"));

    // Turn with both approval & interactive userInput question
    await manager.sendTurn(started.sessionId, "CHECK_GIT and ASK_ENV");
    const approvalReq = await waitForNotification(notifications, (n) => n.method === "approval/requested");
    const apParams = approvalReq.params as Record<string, unknown>;
    await manager.decideApproval({
      sessionId: started.sessionId,
      approvalId: String(apParams["approvalId"]),
      requirementId: apParams["requirementId"],
      choiceId: "allow",
    });

    const qReq = await waitForNotification(notifications, (n) => n.method === "userInput/requested");
    const qParams = qReq.params as Record<string, unknown>;
    await manager.answerUserInput(started.sessionId, String(qParams["userInputId"]), [
      { questionId: "q_env", selectedLabel: "staging" },
    ]);

    await waitForNotification(notifications, (n) => n.method === "turn/completed");
    const page = await manager.pageView(started.sessionId, { direction: "forward", limit: 100 });
    const completedText = JSON.stringify(page.events);
    assert.ok(completedText.includes("[env=staging]"));

    const forked = await manager.forkSession(started.sessionId);
    assert.notEqual(forked.sessionId, started.sessionId);
    await manager.compactSession(started.sessionId);

    await host.close();
  });

  it("paginates model/list, filters hidden models, preserves subscription isDefault, and exposes reasoning efforts", async () => {
    const host = new CodexAppServerHost(
      { command: "codex", args: ["app-server", "--listen", "stdio://"], cwd: "/tmp" },
      {
        spawnFn: createFakeCodexSpawn({
          defaultThreadModel: "gpt-5.4",
          modelPages: [
            {
              data: [
                {
                  id: "gpt-5.2-codex",
                  displayName: "GPT-5.2 Codex",
                  hidden: false,
                  isDefault: false,
                  inputTokenLimit: 272_000,
                  supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }],
                },
                {
                  id: "gpt-internal-hidden",
                  displayName: "Hidden Internal",
                  hidden: true,
                  isDefault: false,
                },
              ],
              nextCursor: "1",
            },
            {
              data: [
                {
                  id: "gpt-5.4",
                  displayName: "GPT-5.4",
                  description: "Latest frontier agentic model",
                  hidden: false,
                  isDefault: true,
                  inputTokenLimit: 400_000,
                  supportedReasoningEfforts: [
                    { reasoningEffort: "low" },
                    { reasoningEffort: "medium" },
                    { reasoningEffort: "high" },
                    { reasoningEffort: "xhigh" },
                  ],
                },
              ],
              nextCursor: null,
            },
          ],
        }),
      },
    );
    await host.start("0.27.3");
    const manager = new SessionManager(host.connection, {
      providerId: host.providerId,
      capabilities: host.capabilities,
    });

    const catalog = (await manager.listModels()) as {
      source: string;
      models: { modelId: string; isDefault: boolean; contextLimit: number | null; variants?: string[] }[];
    };
    assert.equal(catalog.source, "providerCatalog");
    assert.deepEqual(
      catalog.models.map((m) => [m.modelId, m.isDefault, m.contextLimit]),
      [
        ["gpt-5.2-codex", false, 272_000],
        ["gpt-5.4", true, 400_000],
      ],
    );
    assert.deepEqual(catalog.models[1]?.variants, ["low", "medium", "high", "xhigh"]);

    // Starting a default session without specifying modelId uses Codex's real subscription default, not seedModels[0]
    const started = await manager.startSession({ workspaceRoot: "/tmp" });
    assert.equal((started.raw as { session?: { modelId?: string } }).session?.modelId, "gpt-5.4");

    await host.close();
  });

  it("validates a saved effort for each model on the first turn and on retries", async () => {
    const requests: { model: unknown; effort: unknown }[] = [];
    let catalogReads = 0;
    const host = new CodexAppServerHost({ command: "codex", args: ["app-server"], cwd: "/tmp" }, {
      spawnFn: createFakeCodexSpawn({
        modelPages: [{ data: [
          { model: "restricted", supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "low" }] },
          { model: "accepts-minimal", supportedReasoningEfforts: ["minimal", "high"] },
          { model: "without-efforts" },
        ] }],
        onClientRequest(method, params) {
          if (method === "model/list") catalogReads++;
          if (method === "turn/start") requests.push({ model: params.model, effort: params.effort });
        },
      }),
    });
    try {
      await host.start("test");
      const manager = new SessionManager(host.connection, { providerId: host.providerId, capabilities: host.capabilities });
      const events: MspNotification[] = [];
      manager.onNotification(event => events.push(event));
      const send = async (sessionId: string, effort?: string) => {
        const turn = await manager.sendTurn(sessionId, "Hello", { reasoningEffort: effort });
        await waitForNotification(events, event => event.method === "turn/completed" && (event.params as { turnId: string }).turnId === turn.turnId);
      };
      const session = async (modelId: string) => (await manager.startSession({ workspaceRoot: "/tmp", modelId })).sessionId;
      const limited = await session("restricted");
      const accepts = await session("accepts-minimal");
      await send(limited);
      assert.equal(catalogReads, 0, "automatic effort leaves the provider default alone");
      await manager.setReasoningEffort(limited, "minimal");
      await Promise.all([send(limited), send(accepts, "minimal")]);
      await send(limited);
      await send(limited, "high");
      await send(await session("without-efforts"), "minimal");
      await send(await session("unlisted"), "high");
      assert.deepEqual(requests.filter(row => row.model === "restricted").map(row => row.effort), [undefined, "low", "low", "high"]);
      assert.deepEqual(requests.filter(row => row.model === "accepts-minimal").map(row => row.effort), ["minimal"]);
      assert.equal(requests.find(row => row.model === "without-efforts")?.effort, undefined);
      assert.equal(requests.find(row => row.model === "unlisted")?.effort, undefined);
      assert.equal(requests.length, 7, "each user send starts one provider turn");
      assert.equal(catalogReads, 1, "simultaneous and repeated turns reuse the same host's catalog");
    } finally {
      await host.close();
    }
  });

  it("uses the provider default while a login's catalog is unavailable", async () => {
    let releaseCatalog!: () => void;
    const waiting = new Promise<void>(resolve => { releaseCatalog = resolve; });
    const efforts: unknown[] = [];
    const host = new CodexAppServerHost({ command: "codex", args: ["app-server"], cwd: "/tmp" }, {
      spawnFn: createFakeCodexSpawn({
        modelPages: [{ data: [{ model: "restricted", supportedReasoningEfforts: ["minimal"] }] }],
        onClientRequest(method, params) {
          if (method === "model/list") return waiting;
          if (method === "turn/start") efforts.push(params.effort);
        },
      }),
    });
    try {
      await host.start("test");
      const manager = new SessionManager(host.connection, { providerId: host.providerId, capabilities: host.capabilities });
      const events: MspNotification[] = [];
      manager.onNotification(event => events.push(event));
      const { sessionId } = await manager.startSession({ workspaceRoot: "/tmp", modelId: "restricted" });
      const send = async () => {
        const turn = await manager.sendTurn(sessionId, "Hello", { reasoningEffort: "minimal" });
        await waitForNotification(events, event => event.method === "turn/completed" && (event.params as { turnId: string }).turnId === turn.turnId, 8_000);
      };
      await send();
      assert.deepEqual(efforts, [undefined]);
      releaseCatalog();
      await manager.listModels();
      await send();
      assert.deepEqual(efforts, [undefined, "minimal"]);
    } finally {
      releaseCatalog();
      await host.close();
    }
  });

  it("computes linear per-step delta durationMs across multi-step thread/tokenUsage/updated notifications", async () => {
    const baseSpawn = createFakeCodexSpawn();
    let sendUsage!: (threadId: string, inTok: number, outTok: number) => void;
    let completeTurn!: (threadId: string, turnId: string) => void;

    const host = new CodexAppServerHost(
      { command: "codex", args: ["app-server", "--listen", "stdio://"], cwd: "/tmp" },
      {
        spawnFn: (opts) => {
          const proc = baseSpawn(opts);
          const origWrite = proc.stdin.write.bind(proc.stdin);
          const listeners: Array<(buf: Buffer) => void> = [];
          const origOn = proc.stdout.on.bind(proc.stdout);
          proc.stdout.on = ((ev: string, cb: (buf: Buffer) => void) => {
            if (ev === "data") listeners.push(cb);
            return origOn(ev, cb);
          }) as typeof proc.stdout.on;
          const emit = (obj: unknown) => {
            const buf = Buffer.from(`${JSON.stringify(obj)}\n`, "utf8");
            for (const l of listeners) l(buf);
          };
          sendUsage = (threadId: string, inputTokens: number, outputTokens: number) => {
            emit({
              jsonrpc: "2.0",
              method: "thread/tokenUsage/updated",
              params: { threadId, tokenUsage: { last: { inputTokens, outputTokens } } },
            });
          };
          completeTurn = (threadId: string, turnId: string) => {
            emit({
              jsonrpc: "2.0",
              method: "turn/completed",
              params: { threadId, turn: { id: turnId, status: "completed" } },
            });
          };
          proc.stdin.write = ((chunk: string | Uint8Array) => {
            const s = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
            const msg = JSON.parse(s.trim()) as Record<string, unknown>;
            if (msg["method"] === "turn/start") {
              const p = msg["params"] as Record<string, unknown>;
              const threadId = String(p["threadId"]);
              const turnId = "codex_multi_turn";
              emit({ jsonrpc: "2.0", id: msg["id"], result: { turn: { id: turnId, status: "inProgress" } } });
              void (async () => {
                await new Promise((r) => setTimeout(r, 25));
                sendUsage(threadId, 10, 5);
                await new Promise((r) => setTimeout(r, 25));
                sendUsage(threadId, 12, 6);
                await new Promise((r) => setTimeout(r, 25));
                sendUsage(threadId, 14, 7);
                completeTurn(threadId, turnId);
              })();
              return true;
            }
            return origWrite(chunk);
          }) as typeof proc.stdin.write;
          return proc;
        },
      },
    );

    await host.start("0.27.3");
    const manager = new SessionManager(host.connection, { providerId: host.providerId, capabilities: host.capabilities });
    const events: MspNotification[] = [];
    manager.onNotification((n) => events.push(n));

    const started = await manager.startSession({ workspaceRoot: "/tmp" });
    const t0 = Date.now();
    await manager.sendTurn(started.sessionId, "multi step");
    await waitForNotification(events, (n) => n.method === "turn/completed");
    const elapsed = Date.now() - t0;

    const usageEvents = events.filter((n) => n.method === "session/tokenUsage");
    assert.equal(usageEvents.length, 3);
    const durations = usageEvents.map((e) => Number((e.params as Record<string, unknown>)["durationMs"] ?? 0));
    const sumDurations = durations.reduce((a, b) => a + b, 0);
    assert.ok(sumDurations <= elapsed + 20, `sumDurations=${sumDurations} should not accumulate quadratically past elapsed=${elapsed}`);
    assert.ok(durations.every((d) => d >= 15), `each step delta (${durations.join(",")}) should reflect its own interval`);

    await host.close();
  });
});

describe("Anthropic Claude stream-json driver conformance", () => {
  it("streams thinking + text blocks, bridges can_use_tool permission requests, and records usage", async () => {
    const host = new ClaudeCliStreamHost(
      { command: "claude", args: ["-p", "--input-format", "stream-json"], cwd: "/tmp" },
      { spawnFn: createFakeClaudeSpawn({ requireApprovalOnPrompt: "RUN_BASH" }) },
    );
    await host.start("0.27.3");
    const manager = new SessionManager(host.connection, {
      providerId: host.providerId,
      capabilities: host.capabilities,
    });
    const notifications: MspNotification[] = [];
    manager.onNotification((n) => notifications.push(n));

    const started = await manager.startSession({ workspaceRoot: "/tmp", modelId: "claude-sonnet-4-6" });
    await manager.sendTurn(started.sessionId, "RUN_BASH check files");

    const approvalReq = await waitForNotification(notifications, (n) => n.method === "approval/requested");
    const apParams = approvalReq.params as Record<string, unknown>;
    await manager.decideApproval({
      sessionId: started.sessionId,
      approvalId: String(apParams["approvalId"]),
      requirementId: apParams["requirementId"],
      choiceId: "deny",
      feedback: "Read-only check please",
    });

    await waitForNotification(notifications, (n) => n.method === "turn/completed");
    const view = await manager.pageView(started.sessionId, { direction: "forward", limit: 100 });
    assert.ok(JSON.stringify(view.events).includes("Read-only check please"));

    await host.close();
  });

  it("discovers live Claude Code subscription models via stream-json control_request initialize", async () => {
    const host = new ClaudeCliStreamHost(
      { command: "claude", args: ["-p", "--input-format", "stream-json"], cwd: "/tmp" },
      {
        spawnFn: createFakeClaudeSpawn({
          tokenSource: "oauth",
          models: [
            {
              value: "default",
              resolvedModel: "claude-fable-1m",
              displayName: "Default (recommended)",
              description: "Recommended for your Max plan",
            },
            {
              value: "fable[1m]",
              resolvedModel: "claude-fable-1m",
              displayName: "Opus (1M context)",
              description: "Opus 4.6 with 1M context window",
              supportedEffortLevels: ["low", "medium", "high", "max"],
              supportsThinkingOff: true,
            },
            {
              value: "sonnet",
              resolvedModel: "claude-sonnet-4-6",
              displayName: "Sonnet",
              description: "Sonnet 4.6 · Best for everyday tasks",
              supportedEffortLevels: ["low", "medium", "high"],
            },
          ],
        }),
      },
    );
    await host.start("0.27.3");
    const manager = new SessionManager(host.connection, {
      providerId: host.providerId,
      capabilities: host.capabilities,
    });

    const catalog = (await manager.listModels()) as {
      source: string;
      models: { modelId: string; displayLabel: string; isDefault: boolean; contextLimit: number | null; variants?: string[] }[];
    };
    assert.equal(catalog.source, "providerCatalog");
    assert.deepEqual(
      catalog.models.map((m) => [m.modelId, m.displayLabel, m.isDefault, m.contextLimit ?? null]),
      [
        ["fable[1m]", "Opus (1M context)", true, 1_000_000],
        ["sonnet", "Sonnet", false, null],
      ],
    );
    assert.deepEqual(catalog.models[0]?.variants, ["none", "low", "medium", "high", "max"]);

    await host.close();
  });

  it("does not cache unauthenticated bundledCatalog so post-login listModels immediately returns live subscription models", async () => {
    let loggedIn = false;
    const host = new ClaudeCliStreamHost(
      { command: "claude", args: ["-p", "--input-format", "stream-json"], cwd: "/tmp" },
      {
        spawnFn: (opts) =>
          createFakeClaudeSpawn({
            tokenSource: loggedIn ? "oauth" : "none",
            models: loggedIn
              ? [
                  { value: "default", resolvedModel: "claude-opus-5-5" },
                  { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus" },
                  { value: "fable[1m]", resolvedModel: "claude-fable-5-1", displayName: "Fable" },
                ]
              : [{ value: "sonnet", resolvedModel: "claude-sonnet-4-6", displayName: "Sonnet" }],
          })(opts),
      },
    );
    await host.start("0.28.0");
    const manager = new SessionManager(host.connection, {
      providerId: host.providerId,
      capabilities: host.capabilities,
    });

    const preLogin = (await manager.listModels()) as { source: string; models: { modelId: string }[] };
    assert.equal(preLogin.source, "bundledCatalog");

    loggedIn = true;
    const postLogin = (await manager.listModels()) as { source: string; models: { modelId: string }[] };
    assert.equal(postLogin.source, "providerCatalog");
    assert.deepEqual(
      postLogin.models.map((m) => m.modelId),
      ["opus", "fable[1m]"],
    );

    await host.close();
  });

  it("handles none via --settings alwaysThinkingEnabled=false, null without --effort, live args upsert, and skips unnecessary idle recycles", async () => {
    const spawnedArgs: string[][] = [];
    const baseSpawn = createFakeClaudeSpawn();

    const host = new ClaudeCliStreamHost(
      {
        command: "claude",
        args: ["-p", "--effort=high", "--model", "old-model", "--settings", '{"theme":"dark"}'],
        cwd: "/tmp",
      },
      {
        spawnFn: (opts) => {
          spawnedArgs.push([...opts.args]);
          return baseSpawn(opts);
        },
      },
    );

    await host.start("0.28.0");
    const manager = new SessionManager(host.connection, { providerId: host.providerId, capabilities: host.capabilities });
    const notifications: MspNotification[] = [];
    manager.onNotification((n) => notifications.push(n));

    const started = await manager.startSession({ workspaceRoot: "/tmp", modelId: "claude-sonnet-4-6" });

    // 1) "none" effort removes pre-existing --effort=high, upserts --model, and merges alwaysThinkingEnabled:false into --settings
    await manager.setReasoningEffort(started.sessionId, "none");
    await manager.sendTurn(started.sessionId, "turn with none");
    await waitForNotification(notifications, (n) => n.method === "turn/completed");

    assert.equal(spawnedArgs.length, 1);
    const args1 = spawnedArgs[0]!;
    assert.equal(args1.some((a) => a === "--effort" || a.startsWith("--effort=")), false);
    assert.deepEqual(args1.filter((a) => a === "--model"), ["--model"]);
    assert.equal(args1[args1.indexOf("--model") + 1], "claude-sonnet-4-6");
    const settingsIdx = args1.indexOf("--settings");
    assert.ok(settingsIdx >= 0);
    assert.deepEqual(JSON.parse(args1[settingsIdx + 1]!), { theme: "dark", alwaysThinkingEnabled: false });

    // 2) Setting effort to "none" again when already spawned with "none" must NOT recycle the idle process
    await manager.setReasoningEffort(started.sessionId, "none");
    await manager.sendTurn(started.sessionId, "second none turn");
    await waitForNotification(
      notifications,
      (n) => n.method === "turn/completed" && notifications.filter((x) => x.method === "turn/completed").length >= 2,
    );
    assert.equal(spawnedArgs.length, 1);

    // 3) Resetting to null (Auto) recycles and omits both --effort and alwaysThinkingEnabled:false
    await manager.setReasoningEffort(started.sessionId, null);
    await manager.sendTurn(started.sessionId, "auto turn");
    await waitForNotification(
      notifications,
      (n) => n.method === "turn/completed" && notifications.filter((x) => x.method === "turn/completed").length >= 3,
    );
    assert.equal(spawnedArgs.length, 2);
    const args2 = spawnedArgs[1]!;
    assert.equal(args2.some((a) => a === "--effort" || a.startsWith("--effort=")), false);
    assert.equal(args2.includes("alwaysThinkingEnabled"), false);

    // 4) Switching to "medium" recycles and passes --effort medium
    await manager.setReasoningEffort(started.sessionId, "medium");
    await manager.sendTurn(started.sessionId, "medium turn");
    await waitForNotification(
      notifications,
      (n) => n.method === "turn/completed" && notifications.filter((x) => x.method === "turn/completed").length >= 4,
    );
    assert.equal(spawnedArgs.length, 3);
    const args3 = spawnedArgs[2]!;
    assert.equal(args3[args3.indexOf("--effort") + 1], "medium");

    await host.close();
  });
});

describe("AncillaStore provider accounts & runtime planning", () => {
  it("persists provider_accounts, project defaultProviderId, session providerId, and plans CLI targets", async () => {
    const store = new AncillaStore(":memory:");
    const project = store.upsertProject("/work/demo");
    assert.equal(project.defaultProviderId, "muse");

    const account = store.upsertProviderAccount({
      id: "codex-work",
      providerId: "codex",
      name: "Work ChatGPT Pro",
      stripAmbientKeys: true,
    });
    assert.equal(account.providerId, "codex");
    assert.equal(account.stripAmbientKeys, true);

    store.setDefaultProvider("/work/demo", "codex", "codex-work");
    const updated = store.getProject("/work/demo")!;
    assert.equal(updated.defaultProviderId, "codex");
    assert.equal(updated.defaultAccountId, "codex-work");

    const session = store.recordSession({
      id: "sess_codex_1",
      projectId: updated.id,
      providerId: "codex",
      accountId: "codex-work",
    });
    assert.equal(session.providerId, "codex");
    assert.equal(session.accountId, "codex-work");

    store.deleteProviderAccount("codex-work");
    assert.equal(store.getProject("/work/demo")!.defaultAccountId, null);

    // Runtime planning across POSIX and WSL2
    const posixPlan = planProviderServe({
      providerId: "codex",
      platform: "linux",
      cwd: "/work/demo",
      binaryPath: "/usr/local/bin/codex",
    });
    assert.equal(posixPlan.command, "/usr/local/bin/codex");
    assert.deepEqual(posixPlan.args, ["app-server", "--listen", "stdio://"]);

    const wslPlan = planProviderCli({
      providerId: "claude",
      platform: "win32",
      distro: "Ubuntu",
      runtime: "wsl",
      binaryPath: "/home/u/.local/bin/claude",
      args: ["auth", "status", "--json"],
    });
    assert.equal(wslPlan.command, "wsl");
    assert.deepEqual(wslPlan.args, ["-d", "Ubuntu", "-e", "/home/u/.local/bin/claude", "auth", "status", "--json"]);

    const probe = await probeProviderBinary("gemini", {
      platform: "linux",
      exec: async (_cmd, args) => {
        if (args.join(" ").includes("command -v")) {
          return { stdout: "/usr/bin/gemini\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "0.9.1\n", stderr: "", exitCode: 0 };
      },
    });
    assert.equal(probe.available, true);
    assert.equal(probe.binaryPath, "/usr/bin/gemini");
    assert.equal(probe.version, "0.9.1");

    store.close();
  });

  it("preserves assistant-reported errors and kind=error items across >12 items on switch to AcpAgentHost", async () => {
    const store = new AncillaStore(":memory:");
    const journal = store.sessionJournal();
    const sid = "sess_acp_error_handoff";
    const now = new Date().toISOString();

    journal.append(sid, "session/started", {
      sessionId: sid,
      session: {
        sessionId: sid,
        providerId: "api",
        workspaceRoot: "/tmp",
        modelId: "qwen4",
        approvalMode: { mode: "allowAll" },
        turnCount: 8,
        createdAt: now,
        updatedAt: now,
      },
    }, now);
    journal.append(sid, "item/completed", {
      sessionId: sid,
      item: { itemId: "u1", kind: "userMessage", text: "Check config loading." },
    }, now);
    journal.append(sid, "item/completed", {
      sessionId: sid,
      item: { itemId: "a1", kind: "agentMessage", text: "Error: ENOENT missing config.json in app.js." },
    }, now);
    journal.append(sid, "item/completed", {
      sessionId: sid,
      item: { itemId: "e1", kind: "error", message: "ERR_CONFIG_MISSING in bootstrap.ts:14:2" },
    }, now);
    journal.append(sid, "turn/completed", { sessionId: sid, turnId: "t1", terminal: "completed" }, now);
    for (let i = 2; i <= 8; i += 1) {
      journal.append(sid, "item/completed", {
        sessionId: sid,
        item: { itemId: `u${i}`, kind: "userMessage", text: `Routine turn ${i} question.` },
      }, now);
      journal.append(sid, "item/completed", {
        sessionId: sid,
        item: { itemId: `a${i}`, kind: "agentMessage", text: `Routine turn ${i} answer.` },
      }, now);
      journal.append(sid, "turn/completed", { sessionId: sid, turnId: `t${i}`, terminal: "completed" }, now);
    }
    journal.append(sid, "session/providerChanged", {
      sessionId: sid,
      providerId: "acp-custom",
      accountId: null,
      modelId: null,
    }, now);

    const seenPrompts: string[] = [];
    const acpHost = new AcpAgentHost(
      { command: "fake-acp", args: ["--acp"], cwd: "/tmp" },
      {
        providerId: "acp-custom",
        journal,
        spawnFn: createFakeAcpSpawn({
          onPrompt: (params) => {
            const blocks = Array.isArray(params["prompt"]) ? params["prompt"] : [];
            const txt = blocks
              .map((b) => (typeof b === "object" && b !== null ? String((b as Record<string, unknown>)["text"] ?? "") : ""))
              .join("\n");
            seenPrompts.push(txt);
          },
        }),
      },
    );
    await acpHost.start("0.38.2");
    const manager = new SessionManager(acpHost.connection, {
      providerId: acpHost.providerId,
      capabilities: acpHost.capabilities,
    });
    const notifications: MspNotification[] = [];
    manager.onNotification((n) => notifications.push(n));

    await manager.resumeSession(sid, true);
    await manager.sendTurn(sid, "Continue debugging");
    await waitForNotification(
      notifications,
      (n) => n.method === "turn/completed" && (n.params as Record<string, unknown>)?.["sessionId"] === sid,
    );

    assert.equal(seenPrompts.length, 1);
    assert.match(seenPrompts[0]!, /ENOENT missing config\.json/);
    assert.match(seenPrompts[0]!, /ERR_CONFIG_MISSING in bootstrap\.ts:14:2/);

    await acpHost.close();
    store.close();
  });

  it("enforces confinePath on chained/internal dangling symlinks, handles terminal/kill, release & MAX_TERMINAL_BUFFER truncation, and propagates tainted_session in buildHistoryRecap", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "ancilla-acp-adv-"));
    const outsideDir = mkdtempSync(join(tmpdir(), "ancilla-acp-adv-out-"));
    try {
      mkdirSync(join(workDir, "sub"), { recursive: true });
      // Chained multi-hop dangling symlink escaping workspace
      symlinkSync(join("..", "..", outsideDir.split("/").pop()!, "escaped.txt"), join(workDir, "sub", "hop2.txt"));
      symlinkSync(join("sub", "hop2.txt"), join(workDir, "hop1.txt"));
      // Internal dangling symlink staying inside workspace
      symlinkSync(join("sub", "created-inside.txt"), join(workDir, "internal-dangling.txt"));

      const clientResults: Record<string, unknown> = {};
      const acpHost = new AcpAgentHost(
        { command: "fake-acp", args: ["--acp"], cwd: workDir },
        {
          providerId: "acp-custom",
          spawnFn: () => {
            const harness = createFakeStdioHarness();
            let reqId = 500;
            const pending = new Map<number, (frame: Record<string, unknown>) => void>();
            const callClient = (method: string, params: Record<string, unknown>) =>
              new Promise<Record<string, unknown>>((resolve) => {
                const id = ++reqId;
                pending.set(id, resolve);
                harness.sendLine({ jsonrpc: "2.0", id, method, params });
              });

            harness.onClientLine((line) => {
              const msg = JSON.parse(line) as Record<string, unknown>;
              if (typeof msg["id"] === "number" && ("result" in msg || "error" in msg) && !msg["method"]) {
                const resFn = pending.get(msg["id"]);
                if (resFn) {
                  pending.delete(msg["id"]);
                  resFn(msg);
                }
                return;
              }
              const id = msg["id"];
              const params = (msg["params"] as Record<string, unknown>) ?? {};
              void (async () => {
                if (msg["method"] === "initialize") {
                  harness.sendLine({
                    jsonrpc: "2.0",
                    id,
                    result: { protocolVersion: 1, agentInfo: { name: "fake-acp", version: "1.0.0" }, agentCapabilities: { loadSession: true } },
                  });
                } else if (msg["method"] === "session/new") {
                  harness.sendLine({ jsonrpc: "2.0", id, result: { sessionId: "acp_adv_1" } });
                } else if (msg["method"] === "session/prompt") {
                  const sid = String(params["sessionId"]);
                  // 1) Chained dangling escape via fs/write_text_file must fail confinement
                  clientResults["escapeWrite"] = await callClient("fs/write_text_file", {
                    sessionId: sid,
                    path: "hop1.txt",
                    content: "evil",
                  });
                  // 2) Internal dangling symlink also fails closed in confinePath, while a regular missing leaf inside workspace succeeds
                  clientResults["danglingInternalWrite"] = await callClient("fs/write_text_file", {
                    sessionId: sid,
                    path: "internal-dangling.txt",
                    content: "blocked-dangling",
                  });
                  clientResults["internalWrite"] = await callClient("fs/write_text_file", {
                    sessionId: sid,
                    path: "sub/created-inside.txt",
                    content: "safe-inside",
                  });
                  // 3) Terminal truncation (> 256 KiB) + release
                  const bigTerm = await callClient("terminal/create", {
                    sessionId: sid,
                    command: process.execPath,
                    args: ["-e", "process.stdout.write('A'.repeat(270000))"],
                  });
                  const bigId = String((bigTerm["result"] as Record<string, unknown>)?.["terminalId"]);
                  await callClient("terminal/wait_for_exit", { terminalId: bigId });
                  clientResults["bigOut"] = await callClient("terminal/output", { terminalId: bigId });
                  clientResults["released"] = await callClient("terminal/release", { terminalId: bigId });
                  clientResults["afterRelease"] = await callClient("terminal/output", { terminalId: bigId });

                  // 4) Long-running terminal killed via terminal/kill
                  const killTerm = await callClient("terminal/create", {
                    sessionId: sid,
                    command: process.execPath,
                    args: ["-e", "setInterval(() => {}, 1000)"],
                  });
                  const killId = String((killTerm["result"] as Record<string, unknown>)?.["terminalId"]);
                  clientResults["killed"] = await callClient("terminal/kill", { terminalId: killId });
                  clientResults["killedWait"] = await callClient("terminal/wait_for_exit", { terminalId: killId });
                  await callClient("terminal/release", { terminalId: killId });

                  harness.sendLine({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
                }
              })();
            });
            return harness.proc;
          },
        },
      );

      await acpHost.start("0.38.2");
      const manager = new SessionManager(acpHost.connection, {
        providerId: acpHost.providerId,
        capabilities: acpHost.capabilities,
      });
      const notifications: MspNotification[] = [];
      manager.onNotification((n) => notifications.push(n));

      const { session } = (await acpHost.connection.command("session/start", {
        workspaceRoot: workDir,
        approvalMode: "allowAll",
      })) as { session: { sessionId: string } };
      await acpHost.connection.command("turn/start", {
        sessionId: session.sessionId,
        input: [{ type: "text", text: "Test ACP fs & terminal edges" }],
      });
      await waitForNotification(
        notifications,
        (n) => n.method === "turn/completed" && (n.params as Record<string, unknown>)?.["sessionId"] === session.sessionId,
        5000,
      );

      const escErr = (clientResults["escapeWrite"] as Record<string, unknown>)?.["error"] as { message?: string } | undefined;
      assert.match(escErr?.message ?? "", /outside workspace/);
      const dangErr = (clientResults["danglingInternalWrite"] as Record<string, unknown>)?.["error"] as { message?: string } | undefined;
      assert.match(dangErr?.message ?? "", /outside workspace/);
      assert.equal("error" in (clientResults["internalWrite"] as Record<string, unknown>), false);
      assert.equal(readFileSync(join(workDir, "sub", "created-inside.txt"), "utf8"), "safe-inside");

      const bigOutRes = (clientResults["bigOut"] as Record<string, unknown>)?.["result"] as { output?: string; truncated?: boolean };
      assert.equal(bigOutRes.truncated, true);
      assert.equal(bigOutRes.output?.length, 256 * 1024);
      const afterReleaseErr = (clientResults["afterRelease"] as Record<string, unknown>)?.["error"] as { message?: string } | undefined;
      assert.match(afterReleaseErr?.message ?? "", /Unknown terminalId/);

      const killedWaitRes = (clientResults["killedWait"] as Record<string, unknown>)?.["result"] as { signal?: string | null };
      assert.equal(killedWaitRes.signal, "SIGTERM");

      await acpHost.close();

      // 5) buildHistoryRecap propagates tainted_session tag & error items across provider switch
      const store = new AncillaStore(":memory:");
      const journal = store.sessionJournal();
      const sidTaint = "sess_acp_tainted_switch";
      const now = new Date().toISOString();
      journal.append(sidTaint, "session/started", {
        sessionId: sidTaint,
        session: {
          sessionId: sidTaint,
          providerId: "api",
          workspaceRoot: workDir,
          modelId: "qwen4",
          approvalMode: { mode: "allowAll" },
          turnCount: 1,
          createdAt: now,
          updatedAt: now,
        },
      }, now);
      journal.append(sidTaint, "item/completed", {
        sessionId: sidTaint,
        item: { itemId: "u1", kind: "userMessage", text: "Fetch docs" },
      }, now);
      journal.append(sidTaint, "item/completed", {
        sessionId: sidTaint,
        item: { itemId: "tc_web", kind: "toolCall", toolName: "web_fetch", tainted: true, taintTags: ["external:web"], visibleOutput: "Fetched page" },
      }, now);
      journal.append(sidTaint, "item/completed", {
        sessionId: sidTaint,
        item: { itemId: "err_1", kind: "error", message: "Upstream parse failed" },
      }, now);
      journal.append(sidTaint, "turn/completed", { sessionId: sidTaint, turnId: "t1", terminal: "completed" }, now);
      journal.append(sidTaint, "session/providerChanged", { sessionId: sidTaint, providerId: "acp-custom", accountId: null, modelId: null }, now);

      const seenPrompts: string[] = [];
      const taintHost = new AcpAgentHost(
        { command: "fake-acp", args: ["--acp"], cwd: workDir },
        {
          providerId: "acp-custom",
          journal,
          spawnFn: createFakeAcpSpawn({
            onPrompt: (p) => {
              const blocks = Array.isArray(p["prompt"]) ? p["prompt"] : [];
              seenPrompts.push(blocks.map((b) => String((b as Record<string, unknown>)?.["text"] ?? "")).join("\n"));
            },
          }),
        },
      );
      await taintHost.start("0.38.2");
      const tNotifs: MspNotification[] = [];
      taintHost.connection.onNotification((n) => tNotifs.push(n));
      const tMgr = new SessionManager(taintHost.connection, { providerId: taintHost.providerId, capabilities: taintHost.capabilities });
      await tMgr.resumeSession(sidTaint, true);
      await tMgr.sendTurn(sidTaint, "Proceed");
      await waitForNotification(tNotifs, (n) => n.method === "turn/completed");
      assert.equal(seenPrompts.length, 1);
      assert.match(seenPrompts[0]!, /tainted_session/);
      assert.match(seenPrompts[0]!, /Upstream parse failed/);

      await taintHost.close();
      store.close();
    } finally {
      rmSync(workDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe("Multi-provider quota parsing, live refresh, ACP token accounting, and store persistence", () => {
  it("parseCodexRateLimits preserves single-window weekly plans (prolite), dual-window plans, and rateLimitsByLimitId", () => {
    const fixedNow = 1_796_284_217_000;
    const single = parseCodexRateLimits(
      {
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 44, windowDurationMins: 10080, resetsAt: 1796889017 },
          secondary: null,
          planType: "prolite",
        },
      },
      fixedNow,
    );
    assert.ok(single);
    assert.equal(single.tier, "prolite");
    assert.equal(single.observedAtMs, fixedNow);
    assert.equal(single.window.usedPercent, 44);
    assert.equal(single.window.windowDurationMins, 10080);
    assert.equal(single.window.resetsAtMs, 1796889017000);
    assert.equal(single.weekly.usedPercent, 44);
    assert.equal(single.weekly.windowDurationMins, 10080);
    assert.equal(single.weekly.resetsAtMs, 1796889017000);

    const dual = parseCodexRateLimits(
      {
        rateLimitsByLimitId: {
          codex: {
            plan_type: "plus",
            primary: { used_percent: 31, window_duration_mins: 300, resets_at: 1796300000 },
            secondary: { used_percent: 12, window_duration_mins: 10080, resets_at: 1796800000 },
          },
        },
      },
      fixedNow,
    );
    assert.ok(dual);
    assert.equal(dual.tier, "plus");
    assert.equal(dual.window.usedPercent, 31);
    assert.equal(dual.window.windowDurationMins, 300);
    assert.equal(dual.weekly.usedPercent, 12);
    assert.equal(dual.weekly.windowDurationMins, 10080);

    assert.equal(parseCodexRateLimits({ rateLimits: { primary: null, secondary: null } }), null);
    assert.equal(parseCodexRateLimits(null), null);

    // Falls through when outer rateLimits has null windows but rateLimitsByLimitId holds a valid bucket,
    // normalizes inverted window durations (shorter -> window, longer -> weekly), and keeps extraLimits.
    const multiLimit = parseCodexRateLimits(
      {
        rateLimits: {
          limitId: "codex",
          planType: "pro",
          primary: { usedPercent: 25, windowDurationMins: 10080, resetsAt: 1796800000 },
          secondary: { usedPercent: 18, windowDurationMins: 300, resetsAt: 1796300000 },
        },
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            planType: "pro",
            primary: { usedPercent: 25, windowDurationMins: 10080, resetsAt: 1796800000 },
            secondary: { usedPercent: 18, windowDurationMins: 300, resetsAt: 1796300000 },
          },
          codex_spark: {
            limitId: "codex_spark",
            limitName: "GPT-5.3-Codex-Spark",
            primary: { usedPercent: 61, windowDurationMins: 300, resetsAt: 1796310000 },
            secondary: null,
          },
        },
      },
      fixedNow,
    );
    assert.ok(multiLimit);
    assert.equal(multiLimit.tier, "pro");
    assert.equal(multiLimit.window.windowDurationMins, 300, "shorter rolling window sorted first");
    assert.equal(multiLimit.window.usedPercent, 18);
    assert.equal(multiLimit.weekly.windowDurationMins, 10080, "longer weekly window sorted second");
    assert.equal(multiLimit.weekly.usedPercent, 25);
    assert.equal(multiLimit.extraLimits?.length, 1);
    assert.equal(multiLimit.extraLimits?.[0]?.id, "codex_spark");
    assert.equal(multiLimit.extraLimits?.[0]?.name, "GPT-5.3-Codex-Spark");
    assert.equal(multiLimit.extraLimits?.[0]?.window.usedPercent, 61);

    const fallbackToById = parseCodexRateLimits(
      {
        rateLimits: { limitId: "codex", planType: "prolite", primary: null, secondary: null },
        rateLimitsByLimitId: {
          codex: { limitId: "codex", primary: null, secondary: null },
          codex_spark: {
            limitId: "codex_spark",
            limitName: "GPT-5.3-Codex-Spark",
            primary: { usedPercent: 52, windowDurationMins: 10080, resetsAt: 1796889017 },
            secondary: null,
          },
        },
      },
      fixedNow,
    );
    assert.ok(fallbackToById);
    assert.equal(fallbackToById.tier, "prolite");
    assert.equal(fallbackToById.window.usedPercent, 52);
    assert.equal(fallbackToById.window.windowDurationMins, 10080);

    // Secondary-only bucket without windowDurationMins defaults to weekly (10080), and identical default alias is deduplicated.
    const secondaryOnly = parseCodexRateLimits(
      {
        rateLimits: {
          limitName: "Codex",
          planType: "pro",
          primary: null,
          secondary: { usedPercent: 33, resetsAt: 1796889017 },
        },
        rateLimitsByLimitId: {
          default: {
            limitId: "default",
            limitName: "Codex",
            primary: null,
            secondary: { usedPercent: 33, resetsAt: 1796889017 },
          },
        },
      },
      fixedNow,
    );
    assert.ok(secondaryOnly);
    assert.equal(secondaryOnly.window.windowDurationMins, 10080);
    assert.equal(secondaryOnly.weekly.windowDurationMins, 10080);
    assert.equal(secondaryOnly.extraLimits, undefined, "duplicate default bucket must not appear in extraLimits");
  });

  it("CodexAppServerHost preserves rateLimitsByLimitId and extraLimits on live account/rateLimits/updated notifications", async () => {
    const resetSec = Math.floor(Date.now() / 1000) + 86_400 * 5;
    const host = new CodexAppServerHost(
      { command: "codex", args: ["app-server"], cwd: "/tmp" },
      {
        spawnFn: createFakeCodexSpawn({
          getRateLimits: () => ({ rateLimits: { primary: null, secondary: null } }),
          rateLimitNotification: {
            rateLimits: { primary: null, secondary: null, planType: "pro" },
            rateLimitsByLimitId: {
              codex: {
                limitId: "codex",
                primary: { usedPercent: 27, windowDurationMins: 300, resetsAt: resetSec },
                secondary: { usedPercent: 14, windowDurationMins: 10080, resetsAt: resetSec + 86_400 },
              },
              codex_spark: {
                limitId: "codex_spark",
                limitName: "GPT-5.3-Codex-Spark",
                primary: { usedPercent: 72, windowDurationMins: 300, resetsAt: resetSec },
                secondary: null,
              },
            },
          },
        }),
      },
    );
    await host.start("0.41.0");
    try {
      const notifications: MspNotification[] = [];
      const mgr = new SessionManager(host.connection, {
        providerId: host.providerId,
        capabilities: host.capabilities,
      });
      mgr.onNotification((n) => notifications.push(n));
      const started = await mgr.startSession({ workspaceRoot: "/tmp" });
      await mgr.sendTurn(started.sessionId, "check live rate limit push");
      await waitForNotification(notifications, (n) => n.method === "turn/completed");

      const usageNotif = notifications.find((n) => n.method === "usage/changed");
      assert.ok(usageNotif, "account/rateLimits/updated must fall through to rateLimitsByLimitId");
      const u = usageNotif.params as {
        tier: string;
        window: { usedPercent: number };
        weekly: { usedPercent: number };
        extraLimits?: Array<{ id: string; name: string; window: { usedPercent: number } }>;
      };
      assert.equal(u.tier, "pro");
      assert.equal(u.window.usedPercent, 27);
      assert.equal(u.weekly.usedPercent, 14);
      assert.equal(u.extraLimits?.length, 1);
      assert.equal(u.extraLimits?.[0]?.id, "codex_spark");
      assert.equal(u.extraLimits?.[0]?.window.usedPercent, 72);
    } finally {
      await host.close();
    }
  });

  it("ClaudeCliStreamHost attributes multi-model modelUsage tokens accurately per model and resolves primary context window", async () => {
    const host = new ClaudeCliStreamHost(
      { command: "claude", args: ["-p", "--input-format", "stream-json"], cwd: "/tmp" },
      {
        spawnFn: createFakeClaudeSpawn({
          initModel: null,
          resultUsage: {
            input_tokens: 1500,
            output_tokens: 350,
            cache_read_input_tokens: 5000,
            cache_creation_input_tokens: 200,
          },
          resultModelUsage: {
            "claude-haiku-4-5-20251001": {
              inputTokens: 300,
              outputTokens: 50,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
              contextWindow: 200_000,
            },
            "claude-opus-4-6": {
              inputTokens: 1200,
              outputTokens: 300,
              cacheReadInputTokens: 5000,
              cacheCreationInputTokens: 200,
              contextWindow: 1_000_000,
            },
          },
        }),
      },
    );
    await host.start("0.41.0");
    try {
      const notifications: MspNotification[] = [];
      const mgr = new SessionManager(host.connection, {
        providerId: host.providerId,
        capabilities: host.capabilities,
      });
      mgr.onNotification((n) => notifications.push(n));
      const started = await mgr.startSession({ workspaceRoot: "/tmp" });
      await mgr.sendTurn(started.sessionId, "run opus and haiku");
      await waitForNotification(notifications, (n) => n.method === "turn/completed");

      const tokenEvents = notifications
        .filter((n) => n.method === "session/tokenUsage")
        .map(
          (n) =>
            n.params as {
              modelId: string;
              promptTokens: number;
              durationMs: number | null;
              contextWindowTokens?: number;
              usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
            },
        );
      assert.equal(tokenEvents.length, 2, "must emit separate tokenUsage events per model in modelUsage");
      assert.equal(tokenEvents[0]?.modelId, "claude-haiku-4-5-20251001");
      assert.equal(tokenEvents[0]?.usage.inputTokens, 300);
      assert.equal(tokenEvents[0]?.usage.outputTokens, 50);
      assert.equal(tokenEvents[0]?.durationMs, null, "auxiliary model must not double-count turn duration");

      assert.equal(tokenEvents[1]?.modelId, "claude-opus-4-6", "primary model emitted last");
      assert.equal(tokenEvents[1]?.usage.inputTokens, 1200);
      assert.equal(tokenEvents[1]?.usage.outputTokens, 300);
      assert.equal(tokenEvents[1]?.usage.cacheReadTokens, 5000);
      assert.equal(tokenEvents[1]?.usage.cacheWriteTokens, 200);
      assert.equal(tokenEvents[1]?.durationMs, 95);
      assert.equal(tokenEvents[1]?.contextWindowTokens, 1_000_000);

      const lastCtx = notifications
        .filter((n) => n.method === "session/contextUsage")
        .map((n) => n.params as { windowTokens: number })
        .at(-1);
      assert.equal(lastCtx?.windowTokens, 1_000_000, "context window must reflect Opus, not Haiku");
    } finally {
      await host.close();
    }
  });

  it("CodexAppServerHost refreshes live rate limits on usage/read instead of returning stale cache", async () => {
    let pct = 43;
    const resetSec = Math.floor(Date.now() / 1000) + 86_400 * 6;
    const host = new CodexAppServerHost(
      { command: "codex", args: ["app-server"], cwd: "/tmp" },
      {
        spawnFn: createFakeCodexSpawn({
          getRateLimits: () => ({
            rateLimits: {
              planType: "prolite",
              primary: { usedPercent: pct, windowDurationMins: 10080, resetsAt: resetSec },
              secondary: null,
            },
          }),
        }),
      },
    );
    await host.start("0.41.0");
    try {
      const mgr = new SessionManager(host.connection, {
        providerId: host.providerId,
        capabilities: host.capabilities,
      });
      const first = await mgr.readSubscriptionUsage();
      assert.equal(first?.window.usedPercent, 43);
      assert.equal(first?.window.windowDurationMins, 10080);
      assert.equal(first?.weekly.windowDurationMins, 10080);

      pct = 48;
      const refreshed = await mgr.readSubscriptionUsage();
      assert.equal(refreshed?.window.usedPercent, 48);
      assert.equal(refreshed?.weekly.usedPercent, 48);
    } finally {
      await host.close();
    }
  });

  it("AcpAgentHost does not double-count cachedReadTokens and forwards ACP usage_update context windows", async () => {
    const host = new AcpAgentHost(
      { command: "gemini", args: ["--acp"], cwd: "/tmp" },
      {
        providerId: "gemini",
        spawnFn: createFakeAcpSpawn({
          usageReply: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 600, totalTokens: 1200 },
          emitUsageUpdate: { used: 12_345, size: 128_000 },
        }),
      },
    );
    await host.start("0.41.0");
    try {
      const notifications: MspNotification[] = [];
      const mgr = new SessionManager(host.connection, {
        providerId: host.providerId,
        capabilities: host.capabilities,
      });
      mgr.onNotification((n) => notifications.push(n));
      const started = await mgr.startSession({ workspaceRoot: "/tmp" });
      await mgr.sendTurn(started.sessionId, "check tokens");
      await waitForNotification(notifications, (n) => n.method === "turn/completed");

      const tokNotif = notifications.find((n) => n.method === "session/tokenUsage");
      assert.ok(tokNotif);
      const p = tokNotif.params as {
        promptTokens: number;
        totalTokens: number;
        usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number };
      };
      assert.equal(p.promptTokens, 1000, "promptTokens must not double-count cachedReadTokens");
      assert.equal(p.usage.inputTokens, 400);
      assert.equal(p.usage.cacheReadTokens, 600);
      assert.equal(p.usage.outputTokens, 200);
      assert.equal(p.totalTokens, 1200);

      const ctxNotifs = notifications
        .filter((n) => n.method === "session/contextUsage")
        .map((n) => n.params as { usedTokens: number; windowTokens: number });
      assert.ok(
        ctxNotifs.some((c) => c.usedTokens === 12_345 && c.windowTokens === 128_000),
        `usage_update should emit session/contextUsage(12345, 128000); saw ${JSON.stringify(ctxNotifs)}`,
      );
    } finally {
      await host.close();
    }
  });

  it("AcpAgentHost does not double-count cachedReadTokens when thoughtTokens are also counted in totalTokens", async () => {
    const host = new AcpAgentHost(
      { command: "gemini", args: ["--acp"], cwd: "/tmp" },
      {
        providerId: "gemini",
        spawnFn: createFakeAcpSpawn({
          // Gemini inclusive inputTokens (1000 includes 600 cached) + 200 output + 700 thought = 1900 totalTokens
          usageReply: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 600, thoughtTokens: 700, totalTokens: 1900 },
        }),
      },
    );
    await host.start("0.41.0");
    try {
      const notifications: MspNotification[] = [];
      const mgr = new SessionManager(host.connection, {
        providerId: host.providerId,
        capabilities: host.capabilities,
      });
      mgr.onNotification((n) => notifications.push(n));
      const started = await mgr.startSession({ workspaceRoot: "/tmp" });
      await mgr.sendTurn(started.sessionId, "think with cache");
      await waitForNotification(notifications, (n) => n.method === "turn/completed");

      const tokNotif = notifications.find((n) => n.method === "session/tokenUsage");
      assert.ok(tokNotif);
      const p = tokNotif.params as {
        promptTokens: number;
        usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; reasoningTokens: number };
      };
      assert.equal(p.promptTokens, 1000, "cachedReadTokens must not be double-counted when thoughtTokens inflate totalTokens");
      assert.equal(p.usage.inputTokens, 400);
      assert.equal(p.usage.cacheReadTokens, 600);
      assert.equal(p.usage.outputTokens, 200);
      assert.equal(p.usage.reasoningTokens, 700);
    } finally {
      await host.close();
    }
  });

  it("AncillaStore lists provider-quota snapshots by prefix and preserves explicit non-Muse usage.provider_id", () => {
    const store = new AncillaStore(":memory:");
    try {
      const now = Date.now();
      const mk = (pct: number, observedAtMs: number) => ({
        tier: "prolite",
        observedAtMs,
        window: { usedPercent: pct, resetsAtMs: observedAtMs + 86_400_000, windowDurationMins: 10080 },
        weekly: { usedPercent: pct, resetsAtMs: observedAtMs + 86_400_000, windowDurationMins: 10080 },
      });
      store.setSubscriptionUsage("muse-scope-1", mk(5, now - 1000), now);
      store.setSubscriptionUsage("provider-quota:codex:default", mk(44, now), now);
      store.setSubscriptionUsage("provider-quota:codex:work", mk(19, now - 500), now);

      const listed = store.listSubscriptionUsage("provider-quota:");
      assert.deepEqual(
        listed.map((r) => [r.scope, r.usage.window.usedPercent]),
        [
          ["provider-quota:codex:default", 44],
          ["provider-quota:codex:work", 19],
        ],
      );

      // Direct-API orchestrator subcall recorded against a Muse thread retains providerId="api"
      const proj = store.upsertProject("/work/orch");
      store.recordSession({
        id: "s-muse-parent",
        projectId: proj.id,
        title: "Orchestrator thread",
        providerId: "muse",
      });
      store.recordUsage({
        key: "orch-direct:1",
        sessionId: "s-muse-parent",
        turnId: null,
        modelId: "qwen4",
        providerId: "api",
        promptTokens: 500,
        outputTokens: 100,
        inputTokens: 500,
        cachedTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: 250,
        at: new Date().toISOString(),
        atSource: "live",
      });
      const rows = store.listUsage();
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.providerId, "api");

      // Legacy migrated orphan rows (missing session, DEFAULT 'muse') infer true non-Muse providers from model_id
      const at = new Date().toISOString();
      const legacyOrphans: Array<[string, string]> = [
        ["gpt-6.2-sol", "codex"],
        ["claude-opus-4-6", "claude"],
        ["gemini-2.5-pro", "gemini"],
        ["qwen4", "api"],
        ["unsloth/Qwen4-35B-A3B-GGUF", "api"],
        ["cellgemma", "api"],
        ["medgemma", "api"],
        ["flux-1-dev", "api"],
        ["kandinsky-imagesr", "api"],
        ["ancilla-inkling", "api"],
        ["ancilla-qwen38-nariq-25", "api"],
        ["qwen3:8b", "api"],
        ["qwen3-coder-plus", "qwen"],
        ["muse-wonder-full-1.0", "muse"],
      ];
      for (const [idx, [modelId]] of legacyOrphans.entries()) {
        store.recordUsage({
          key: `legacy-orphan-${idx}`,
          sessionId: `deleted-legacy-${idx}`,
          turnId: "t1",
          modelId,
          providerId: "muse",
          promptTokens: 100 + idx,
          outputTokens: 20,
          inputTokens: 100 + idx,
          cachedTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          durationMs: 100,
          at,
          atSource: "live",
        });
      }
      const listedRows = store.listUsage();
      for (const [modelId, expectedProvider] of legacyOrphans) {
        const found = listedRows.find((r) => r.modelId === modelId);
        assert.equal(found?.providerId, expectedProvider, `orphan legacy row ${modelId} should infer ${expectedProvider}`);
      }

      // Multi-model turn with identical token counts & null durationMs for two distinct models keeps BOTH rows
      store.recordUsage({
        key: "mm-1",
        sessionId: "s-muse-parent",
        turnId: "t-mm",
        modelId: "claude-opus-4-6",
        providerId: "claude",
        promptTokens: 400,
        outputTokens: 50,
        inputTokens: 400,
        cachedTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: null,
        at,
        atSource: "live",
      });
      store.recordUsage({
        key: "mm-2",
        sessionId: "s-muse-parent",
        turnId: "t-mm",
        modelId: "claude-haiku-4-5-20251001",
        providerId: "claude",
        promptTokens: 400,
        outputTokens: 50,
        inputTokens: 400,
        cachedTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        durationMs: null,
        at,
        atSource: "live",
      });
      const mmRows = store.listUsage().filter((r) => r.turnId === "t-mm");
      assert.equal(mmRows.length, 2, "distinct models in same turn with equal tokens must not collide as twins");

      // extraLimits survive SQLite subscription_usage round-trip
      store.setSubscriptionUsage(
        "provider-quota:codex:multi",
        {
          ...mk(35, now),
          extraLimits: [
            {
              id: "codex_spark",
              name: "GPT-5.3-Codex-Spark",
              window: { usedPercent: 60, resetsAtMs: now + 3_600_000, windowDurationMins: 300 },
              weekly: { usedPercent: 60, resetsAtMs: now + 3_600_000, windowDurationMins: 300 },
            },
          ],
        },
        now,
      );
      const restored = store.getSubscriptionUsage("provider-quota:codex:multi");
      assert.equal(restored?.extraLimits?.length, 1);
      assert.equal(restored?.extraLimits?.[0]?.name, "GPT-5.3-Codex-Spark");
    } finally {
      store.close();
    }
  });

  it("plans Google Antigravity CLI (agy acp) for gemini provider and maps Antigravity/legacy auth errors clearly", async () => {
    const servePlan = planProviderServe({
      providerId: "gemini",
      platform: "linux",
      runtime: "posix",
      cwd: "/tmp",
    });
    assert.equal(servePlan.command, "agy");
    assert.deepEqual(servePlan.args, ["acp"]);

    const cliPlan = planProviderCli({
      providerId: "gemini",
      platform: "linux",
      runtime: "posix",
      args: ["acp", "--login"],
    });
    assert.equal(cliPlan.command, "sh");
    assert.ok(cliPlan.args.join(" ").includes("exec agy"));

    const mkErrHost = (errMsg: string) =>
      new AcpAgentHost(
        { command: "agy", args: ["acp"], cwd: "/tmp" },
        {
          providerId: "gemini",
          spawnFn: () => {
            let onData!: (chunk: Buffer) => void;
            const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
            const emit = (ev: string, ...args: unknown[]) => {
              for (const h of handlers.get(ev) ?? []) h(...args);
            };
            const send = (msg: unknown) => onData(Buffer.from(`${JSON.stringify(msg)}\n`, "utf8"));
            return {
              stdin: {
                write(chunk: string) {
                  for (const line of chunk.split("\n")) {
                    if (!line.trim()) continue;
                    const msg = JSON.parse(line) as { id?: number; method?: string };
                    if (msg.method === "initialize") {
                      send({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.32" }, agentCapabilities: {} },
                      });
                    } else if (msg.method === "session/new") {
                      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: errMsg } });
                    }
                  }
                  return true;
                },
                end() {},
              },
              stdout: {
                on(ev: string, cb: (chunk: Buffer) => void) {
                  if (ev === "data") onData = cb;
                },
              },
              stderr: { on() {} },
              on(ev: string, cb: (...args: unknown[]) => void) {
                const list = handlers.get(ev) ?? [];
                list.push(cb);
                handlers.set(ev, list);
              },
              kill() {
                emit("exit", 0, null);
              },
            } as unknown as ReturnType<ReturnType<typeof createFakeAcpSpawn>>;
          },
        },
      );

    const unauthHost = mkErrHost("You are not logged into Antigravity");
    await unauthHost.start("0.50.0");
    try {
      const mgr = new SessionManager(unauthHost.connection, {
        providerId: unauthHost.providerId,
        capabilities: unauthHost.capabilities,
      });
      await assert.rejects(() => mgr.startSession({ workspaceRoot: "/tmp" }), /Sign in with your Google account/);
    } finally {
      await unauthHost.close();
    }

    const legacyErrHost = mkErrHost("This client is no longer supported for Gemini Code Assist for individuals.");
    await legacyErrHost.start("0.50.0");
    try {
      const mgr = new SessionManager(legacyErrHost.connection, {
        providerId: legacyErrHost.providerId,
        capabilities: legacyErrHost.capabilities,
      });
      await assert.rejects(() => mgr.startSession({ workspaceRoot: "/tmp" }), /Google Antigravity.*GOOGLE_CLOUD_PROJECT/);
    } finally {
      await legacyErrHost.close();
    }
  });
});
