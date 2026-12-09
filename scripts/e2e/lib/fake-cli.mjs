import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getTempBase } from "./config.mjs";

const FAKE_ACP_SCRIPT = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logFile = process.env.FAKE_CLI_LOG || "";
const record = (obj) => {
  if (logFile) appendFileSync(logFile, JSON.stringify(obj) + "\\n");
};

record({
  event: "spawn",
  argv: process.argv.slice(2),
  envKeys: Object.keys(process.env).filter((k) => k.startsWith("ANCILLA_") || k === "PATH"),
  ancillaEnv: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("ANCILLA_"))),
});

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let sessionSeq = 0;
let agentReqId = 9000;
const pending = new Map();

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const requestClient = (method, params) =>
  new Promise((resolve) => {
    const id = ++agentReqId;
    pending.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });

rl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if ("result" in msg || "error" in msg) {
    const fn = pending.get(msg.id);
    if (fn) {
      pending.delete(msg.id);
      fn(msg);
    }
    return;
  }
  const { id, method, params = {} } = msg;
  record({ event: "rpc", method, params });

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-acp-e2e", version: "1.0.0" },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (method === "session/new") {
    const sessionId = "acp_e2e_" + (++sessionSeq);
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId,
        configOptions: [
          {
            id: "model_choice",
            category: "model",
            currentValue: "fake-acp-default",
            options: [{ value: "fake-acp-default", name: "Fake ACP Default" }],
          },
          {
            id: "thought_level",
            category: "thought_level",
            currentValue: "medium",
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ],
          },
        ],
      },
    });
    return;
  }

  if (method === "session/set_config_option" || method === "session/set_model" || method === "session/set_mode") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "session/prompt") {
    const extId = params.sessionId;
    const text = Array.isArray(params.prompt)
      ? params.prompt.map((p) => p?.text || "").join("\\n")
      : String(params.prompt || "");

    const readMatch = /\\[READ:([^\\]]+)\\]/.exec(text);
    if (readMatch) {
      const resp = await requestClient("fs/read_text_file", { sessionId: extId, path: readMatch[1] });
      record({ event: "fs_read_result", resp });
    }

    const termMatch = /\\[TERM:([^\\]]+)\\]/.exec(text);
    if (termMatch) {
      const created = await requestClient("terminal/create", {
        sessionId: extId,
        command: termMatch[1],
        args: [],
      });
      const termId = created?.result?.terminalId;
      if (termId) {
        await requestClient("terminal/wait_for_exit", { sessionId: extId, terminalId: termId });
        const out = await requestClient("terminal/output", { sessionId: extId, terminalId: termId });
        await requestClient("terminal/release", { sessionId: extId, terminalId: termId });
        record({ event: "terminal_output", out });
      }
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: extId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Fake ACP reply: " + text.slice(0, 80) },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id,
      result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } },
    });
    return;
  }

  send({ jsonrpc: "2.0", id, result: {} });
});
`;

const FAKE_CLAUDE_SCRIPT = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("2.1.310 (Fake Claude CLI)\\n");
  process.exit(0);
}

const logFile = process.env.FAKE_CLI_LOG || "";
const record = (obj) => {
  if (logFile) appendFileSync(logFile, JSON.stringify(obj) + "\\n");
};
record({
  event: "spawn",
  argv: args,
  ancillaEnv: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("ANCILLA_"))),
});

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const sessionId = "claude_e2e_1";

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  record({ event: "stdin", msg });
  if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
    send({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: msg.request_id,
        response: {
          models: [{ value: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6" }],
          account: { tokenSource: "oauth" },
          claude_code_version: "2.1.310",
        },
      },
    });
    return;
  }
  if (msg.type === "user") {
    send({ type: "system", subtype: "init", session_id: sessionId, model: "claude-sonnet-4-6" });
    send({
      type: "assistant",
      session_id: sessionId,
      message: { role: "assistant", content: [{ type: "text", text: "Fake Claude response OK." }] },
    });
    send({
      type: "result",
      subtype: "success",
      session_id: sessionId,
      is_error: false,
      result: "Fake Claude response OK.",
      usage: { input_tokens: 15, output_tokens: 6 },
    });
  }
});
`;

const FAKE_CODEX_SCRIPT = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("codex-cli 0.115.0\\n");
  process.exit(0);
}

const logFile = process.env.FAKE_CLI_LOG || "";
const record = (obj) => {
  if (logFile) appendFileSync(logFile, JSON.stringify(obj) + "\\n");
};
record({
  event: "spawn",
  argv: args,
  ancillaEnv: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("ANCILLA_"))),
});

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let threadSeq = 0;
let turnSeq = 0;

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params = {} } = msg;
  if (!method) return;
  record({ event: "rpc", method, params });

  if (method === "initialize") {
    send({ jsonrpc: "2.0", id, result: { userAgent: "codex-cli/0.115.0" } });
    return;
  }
  if (method === "account/rateLimits/read") {
    send({ jsonrpc: "2.0", id, result: { rateLimits: { planType: "pro" } } });
    return;
  }
  if (method === "model/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        data: [{ id: "gpt-5.4", displayName: "GPT-5.4", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] }],
        nextCursor: null,
      },
    });
    return;
  }
  if (method === "thread/start") {
    const threadId = "codex_thread_" + (++threadSeq);
    send({ jsonrpc: "2.0", id, result: { thread: { id: threadId }, model: "gpt-5.4" } });
    return;
  }
  if (method === "turn/start") {
    const turnId = "codex_turn_" + (++turnSeq);
    const threadId = params.threadId || "codex_thread_1";
    const itemId = "item_msg_" + turnId;
    send({ jsonrpc: "2.0", id, result: { turn: { id: turnId } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: turnId } } });
    send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId, turnId, item: { id: itemId, type: "agentMessage" } },
    });
    const burst = Number(process.env.FAKE_CODEX_DELTA_BURST || "4");
    let fullText = "";
    for (let i = 0; i < burst; i += 1) {
      const piece = "chunk" + i + " ";
      fullText += piece;
      send({
        jsonrpc: "2.0",
        method: "item/agentMessage/delta",
        params: { threadId, turnId, itemId, delta: piece },
      });
    }
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId, turnId, item: { id: itemId, type: "agentMessage", text: fullText } },
    });
    send({
      jsonrpc: "2.0",
      method: "thread/tokenUsage/updated",
      params: {
        threadId,
        turnId,
        tokenUsage: {
          modelContextWindow: 200000,
          last: { inputTokens: 120, outputTokens: 25, cachedInputTokens: 0, reasoningOutputTokens: 0 },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId, turn: { id: turnId, status: "completed" } },
    });
    return;
  }
  send({ jsonrpc: "2.0", id, result: {} });
});
`;

export async function createFakeCliSuite() {
  const dir = await mkdtemp(join(getTempBase(), "ancilla-fake-cli-"));
  const acpBin = join(dir, "fake-acp.mjs");
  const claudeBin = join(dir, "fake-claude.mjs");
  const codexBin = join(dir, "fake-codex.mjs");
  const logFile = join(dir, "events.jsonl");

  await writeFile(acpBin, FAKE_ACP_SCRIPT, "utf8");
  await writeFile(claudeBin, FAKE_CLAUDE_SCRIPT, "utf8");
  await writeFile(codexBin, FAKE_CODEX_SCRIPT, "utf8");
  await chmod(acpBin, 0o755);
  await chmod(claudeBin, 0o755);
  await chmod(codexBin, 0o755);

  return {
    dir,
    acpBin,
    claudeBin,
    codexBin,
    logFile,
    async readLogs() {
      try {
        const raw = await readFile(logFile, "utf8");
        return raw
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
      } catch {
        return [];
      }
    },
    async dispose() {
      await rm(dir, { recursive: true, force: true });
    },
  };
}
