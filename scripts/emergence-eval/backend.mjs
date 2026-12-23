// Model calls for the emergence evaluation: a headless model CLI or any OpenAI-compatible endpoint (for
// local models). Replies are cached on disk by their exact input, so a rerun only pays for prompts that
// changed, and every paid call is metered.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_SYSTEM = "You are a careful, precise analyst. Follow the task instructions exactly.";

/** @param {{ kind?: "claude-cli" | "openai"; cacheDir: string; concurrency?: number; baseUrl?: string; apiKey?: string }} options */
export function createBackend({ kind = "claude-cli", cacheDir, concurrency = 6, baseUrl, apiKey }) {
  mkdirSync(cacheDir, { recursive: true });
  const isolatedCwd = join(tmpdir(), "ancilla-emergence-eval-cwd");
  mkdirSync(isolatedCwd, { recursive: true });
  const ledger = { calls: 0, cachedCalls: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, byModel: {} };
  let active = 0;
  const waiting = [];
  const acquire = () => new Promise((resolve) => (active < concurrency ? (active++, resolve()) : waiting.push(resolve)));
  const release = () => (waiting.length > 0 ? waiting.shift()() : active--);

  /**
   * @param {{ model: string; prompt: string; system?: string; schema?: object | null; sample?: number;
   *   tools?: string[]; cwd?: string; workspaceDigest?: string; effort?: string; thinking?: boolean; signal?: AbortSignal }} request
   */
  async function call(request) {
    const key = createHash("sha256")
      .update(
        JSON.stringify([kind, request.model, request.system ?? "", request.prompt, request.schema ?? null, request.sample ?? 0,
          request.tools ?? null, request.workspaceDigest ?? null, request.effort ?? null, request.thinking ?? null]),
      )
      .digest("hex");
    const path = join(cacheDir, `${key}.json`);
    if (existsSync(path)) {
      const hit = JSON.parse(readFileSync(path, "utf8"));
      ledger.cachedCalls += 1;
      return { ...hit, cached: true };
    }
    await acquire();
    try {
      let lastError;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          const reply = kind === "openai" ? await callOpenAi(request) : await callClaudeCli(request);
          const tmp = `${path}.${process.pid}.tmp`;
          writeFileSync(tmp, JSON.stringify(reply));
          renameSync(tmp, path);
          meter(request.model, reply);
          return { ...reply, cached: false };
        } catch (error) {
          lastError = error;
          if (request.signal?.aborted) break;
          await new Promise((r) => setTimeout(r, 5_000 * (attempt + 1)));
        }
      }
      throw lastError;
    } finally {
      release();
    }
  }

  function meter(model, reply) {
    const entry = (ledger.byModel[model] ??= { calls: 0, costUsd: 0, inputTokens: 0, outputTokens: 0 });
    for (const target of [ledger, entry]) {
      target.calls += 1;
      target.costUsd += reply.costUsd;
      target.inputTokens += reply.usage.inputTokens;
      target.outputTokens += reply.usage.outputTokens;
    }
  }

  function callClaudeCli(request) {
    const args = [
      "-p",
      "--model", request.model,
      "--output-format", "json",
      "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
      "--setting-sources", "",
      "--no-session-persistence",
      "--system-prompt", request.system ?? DEFAULT_SYSTEM,
    ];
    if (request.effort) args.push("--effort", request.effort);
    if (request.tools?.length) {
      args.push("--tools", request.tools.join(","), "--allowedTools", request.tools.join(","), "--add-dir", request.cwd);
    } else {
      args.push("--tools", "");
    }
    if (request.schema) args.push("--json-schema", JSON.stringify(request.schema));
    return new Promise((resolve, reject) => {
      // Turning thinking off makes a member behave like a fast, small model.
      const env = request.thinking === false ? { ...process.env, MAX_THINKING_TOKENS: "0" } : process.env;
      const child = spawn("claude", args, { cwd: request.cwd ?? isolatedCwd, env, stdio: ["pipe", "pipe", "pipe"], signal: request.signal });
      const stdout = [];
      const stderr = [];
      const timer = setTimeout(() => child.kill("SIGKILL"), 10 * 60_000);
      child.stdout.on("data", (d) => stdout.push(d));
      child.stderr.on("data", (d) => stderr.push(d));
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        const out = Buffer.concat(stdout).toString("utf8");
        let data;
        try {
          data = JSON.parse(out);
        } catch {
          return reject(new Error(`CLI exit ${code}: ${Buffer.concat(stderr).toString("utf8").slice(0, 400)} ${out.slice(0, 400)}`));
        }
        if (data.is_error || data.terminal_reason === "api_error") return reject(new Error(String(data.result).slice(0, 400)));
        const u = data.usage ?? {};
        const inputTokens = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
        const outputTokens = u.output_tokens ?? 0;
        resolve({
          text: data.structured_output ? JSON.stringify(data.structured_output) : String(data.result ?? ""),
          usage: { inputTokens, outputTokens, cachedInputTokens: u.cache_read_input_tokens ?? 0, totalTokens: inputTokens + outputTokens },
          costUsd: data.total_cost_usd ?? 0,
          turns: data.num_turns ?? 1,
        });
      });
      child.stdin.end(request.prompt);
    });
  }

  async function callOpenAi(request) {
    const response = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({
        model: request.model,
        messages: [
          { role: "system", content: request.system ?? DEFAULT_SYSTEM },
          { role: "user", content: request.prompt },
        ],
        ...(request.schema
          ? { response_format: { type: "json_schema", json_schema: { name: "reply", strict: true, schema: request.schema } } }
          : {}),
        ...(request.sample ? { seed: request.sample } : {}),
      }),
      signal: request.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 400)}`);
    const data = await response.json();
    const inputTokens = data.usage?.prompt_tokens ?? 0;
    const outputTokens = data.usage?.completion_tokens ?? 0;
    return {
      text: data.choices?.[0]?.message?.content ?? "",
      usage: { inputTokens, outputTokens, cachedInputTokens: 0, totalTokens: inputTokens + outputTokens },
      costUsd: 0,
      turns: 1,
    };
  }

  return { call, ledger };
}
