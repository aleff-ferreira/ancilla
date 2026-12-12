import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  AcpAgentHost,
  CanonicalSessionRuntime,
  ClaudeCliStreamHost,
  CodexAppServerHost,
  SessionManager,
  isProtectedProjectPath,
  killProcessTree,
  probeBwrapAvailability,
  type MspNotification,
  type SpawnStdioFn,
} from "../src/index.js";
import { createFakeClaudeSpawn } from "./fakes/fakeClaudeStream.js";
import { createFakeCodexSpawn } from "./fakes/fakeCodexAppServer.js";
import { createFakeStdioHarness } from "./fakes/fakeStdioProc.js";

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start <= timeoutMs) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return predicate();
}

function waitForNotification(
  notifications: MspNotification[],
  predicate: (n: MspNotification) => boolean,
  timeoutMs = 3000,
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

function createInspectableAcpSpawn(options: {
  availableModes?: string[];
  onSetMode?: (params: Record<string, unknown>) => void;
  onPrompt?: (ctx: {
    sessionId: string;
    promptText: string;
    requestClient: (method: string, params: Record<string, unknown>) => Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string }>;
  }) => Promise<string | void> | string | void;
}): SpawnStdioFn {
  return () => {
    const harness = createFakeStdioHarness();
    let sessionSeq = 0;
    let reqId = 2000;
    const pendingReqs = new Map<number, (reply: { ok: boolean; result?: Record<string, unknown>; error?: string }) => void>();

    const requestClient = (
      method: string,
      params: Record<string, unknown>,
    ): Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string }> =>
      new Promise((resolve) => {
        const id = ++reqId;
        pendingReqs.set(id, resolve);
        harness.sendLine({ jsonrpc: "2.0", id, method, params });
      });

    harness.onClientLine((line) => {
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (("result" in msg || "error" in msg) && typeof msg["id"] === "number") {
        const resolver = pendingReqs.get(msg["id"]);
        if (resolver) {
          pendingReqs.delete(msg["id"]);
          if ("error" in msg && msg["error"] && typeof msg["error"] === "object") {
            const errObj = msg["error"] as Record<string, unknown>;
            resolver({ ok: false, error: String(errObj["message"] ?? "RPC error") });
          } else {
            resolver({ ok: true, result: (msg["result"] as Record<string, unknown>) ?? {} });
          }
        }
        return;
      }

      if (typeof msg["method"] !== "string") return;
      const id = msg["id"];
      const params = (msg["params"] as Record<string, unknown>) ?? {};

      void (async () => {
        switch (msg["method"]) {
          case "initialize":
            harness.sendLine({
              jsonrpc: "2.0",
              id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: "custom-acp", version: "1.0.0" },
                agentCapabilities: { loadSession: true },
              },
            });
            break;

          case "session/new": {
            const sessionId = `acp_ext_${++sessionSeq}`;
            const modeIds = options.availableModes ?? ["build", "plan", "yolo"];
            harness.sendLine({
              jsonrpc: "2.0",
              id,
              result: {
                sessionId,
                modes: {
                  currentModeId: modeIds[0],
                  availableModes: modeIds.map((m) => ({ id: m, name: m })),
                },
                models: {
                  currentModelId: "gemini-2.5-pro",
                  availableModels: [{ modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro", contextWindow: 1_000_000 }],
                },
              },
            });
            break;
          }

          case "session/set_mode":
            options.onSetMode?.(params);
            harness.sendLine({ jsonrpc: "2.0", id, result: {} });
            break;

          case "session/prompt": {
            const sessionId = String(params["sessionId"]);
            const blocks = Array.isArray(params["prompt"]) ? params["prompt"] : [];
            const promptText = blocks
              .map((b) => (typeof b === "object" && b !== null ? String((b as Record<string, unknown>)["text"] ?? "") : ""))
              .join("\n");
            const replyText = (await options.onPrompt?.({ sessionId, promptText, requestClient })) ?? `done:${promptText}`;
            harness.sendLine({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: replyText },
                },
              },
            });
            harness.sendLine({
              jsonrpc: "2.0",
              id,
              result: { stopReason: "end_turn", usage: { inputTokens: 15, outputTokens: 8 } },
            });
            break;
          }

          default:
            if (id !== undefined) {
              harness.sendLine({ jsonrpc: "2.0", id, result: {} });
            }
            break;
        }
      })();
    });

    return harness.proc;
  };
}

describe("CALM-V Phase 1 daemon & driver security hardening", () => {
  it("isProtectedProjectPath blocks .git, .githooks, and .env* while allowing safe templates and normal paths", () => {
    assert.ok(isProtectedProjectPath(".git/config")?.includes(".git"));
    assert.ok(isProtectedProjectPath("packages/app/.git/HEAD")?.includes(".git"));
    assert.ok(isProtectedProjectPath(".git\\hooks\\pre-commit")?.includes(".git"));
    assert.ok(isProtectedProjectPath(".githooks/pre-commit")?.includes(".githooks"));
    assert.ok(isProtectedProjectPath(".env")?.includes(".env"));
    assert.ok(isProtectedProjectPath(".ENV")?.includes(".env"));
    assert.ok(isProtectedProjectPath(".env.local")?.includes(".env"));
    assert.ok(isProtectedProjectPath("deploy/.env.production")?.includes(".env"));

    assert.equal(isProtectedProjectPath(".env.example"), null);
    assert.equal(isProtectedProjectPath(".env.sample"), null);
    assert.equal(isProtectedProjectPath("config/.env.template"), null);
    assert.equal(isProtectedProjectPath("src/index.ts"), null);
  });

  it("killProcessTree terminates a POSIX detached process group including spawned grandchildren", {
    skip: process.platform === "win32",
  }, async () => {
    const script = [
      'const { spawn } = require("node:child_process");',
      'const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
      'process.stdout.write(String(gc.pid) + "\\n");',
      "setInterval(() => {}, 1000);",
    ].join(" ");
    const child = spawn(process.execPath, ["-e", script], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });

    const grandchildPid = await new Promise<number>((resolve, reject) => {
      let buf = "";
      const timeout = setTimeout(() => reject(new Error("Timed out waiting for grandchild PID")), 3000);
      child.stdout?.on("data", (chunk: Buffer | string) => {
        buf += chunk.toString();
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          clearTimeout(timeout);
          const pid = Number(buf.slice(0, nl).trim());
          if (!Number.isInteger(pid) || pid <= 0) {
            reject(new Error(`Invalid grandchild pid output: ${buf}`));
            return;
          }
          resolve(pid);
        }
      });
      child.on("error", (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });

    try {
      assert.ok(child.pid && isPidAlive(child.pid), "parent child must be alive before killProcessTree");
      assert.ok(isPidAlive(grandchildPid), "grandchild must be alive before killProcessTree");

      await killProcessTree(child, { detached: true, graceMs: 150 });
      const gcDead = await waitForCondition(() => !isPidAlive(grandchildPid), 1500);
      assert.equal(gcDead, true, "grandchild process must exit after process-group termination");
      assert.equal(child.exitCode !== null || child.signalCode !== null, true, "child must report exited or signaled");
    } finally {
      if (isPidAlive(grandchildPid)) {
        try {
          process.kill(grandchildPid, "SIGKILL");
        } catch {
          /* ignore */
        }
      }
    }
  });

  it("CodexAppServerHost forwards sessionPolicy ephemeral, sandbox, sandboxPolicy, and outputSchema", async () => {
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const host = new CodexAppServerHost(
      { command: "codex", args: ["app-server", "--listen", "stdio://"], cwd: "/tmp" },
      {
        spawnFn: createFakeCodexSpawn({
          onClientRequest: (method, params) => {
            rpcCalls.push({ method, params });
          },
        }),
      },
    );
    await host.start("0.44.0");
    try {
      const manager = new SessionManager(host.connection, {
        providerId: host.providerId,
        capabilities: host.capabilities,
      });
      const notifications: MspNotification[] = [];
      manager.onNotification((n) => notifications.push(n));

      const schema = {
        type: "object",
        properties: { verdict: { type: "string" } },
        required: ["verdict"],
      };
      const roSession = await manager.startSession({
        workspaceRoot: "/tmp/ws-ro",
        approvalMode: "denyUnmatched",
        sessionPolicy: { mode: "read-only", ephemeral: true, jsonSchema: schema },
      });
      await manager.sendTurn(roSession.sessionId, "audit");
      await waitForNotification(
        notifications,
        (n) => n.method === "turn/completed" && (n.params as Record<string, unknown>)?.["sessionId"] === roSession.sessionId,
      );

      const rwSession = await manager.startSession({
        workspaceRoot: "/tmp/ws-rw",
        approvalMode: "allowAll",
        sessionPolicy: { mode: "workspace-write", ephemeral: false },
      });
      await manager.sendTurn(rwSession.sessionId, "edit");
      await waitForNotification(
        notifications,
        (n) => n.method === "turn/completed" && (n.params as Record<string, unknown>)?.["sessionId"] === rwSession.sessionId,
      );

      const threadStarts = rpcCalls.filter((c) => c.method === "thread/start");
      assert.equal(threadStarts.length, 2);
      assert.equal(threadStarts[0]!.params["ephemeral"], true);
      assert.equal(threadStarts[0]!.params["sandbox"], "read-only");
      assert.equal(threadStarts[1]!.params["ephemeral"], false);
      assert.equal(threadStarts[1]!.params["sandbox"], "workspace-write");

      const turnStarts = rpcCalls.filter((c) => c.method === "turn/start");
      assert.equal(turnStarts.length, 2);
      assert.deepEqual(turnStarts[0]!.params["sandboxPolicy"], {
        type: "readOnly",
        networkAccess: false,
      });
      assert.deepEqual(turnStarts[0]!.params["outputSchema"], schema);
      assert.deepEqual(turnStarts[1]!.params["sandboxPolicy"], {
        type: "workspaceWrite",
        writableRoots: ["/tmp/ws-rw"],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: true,
      });
      assert.equal("outputSchema" in turnStarts[1]!.params, false);
    } finally {
      await host.close();
    }
  });

  it("ClaudeCliStreamHost applies sessionPolicy flags and cleans up temp settings file on forgetSessionAsync", async () => {
    const spawns: Array<{ args: string[]; exited: boolean }> = [];
    const baseSpawn = createFakeClaudeSpawn();
    const spySpawn: SpawnStdioFn = (target) => {
      const child = baseSpawn(target);
      const entry = { args: [...target.args], exited: false };
      spawns.push(entry);
      child.on("exit", () => {
        entry.exited = true;
      });
      return child;
    };

    const host = new ClaudeCliStreamHost(
      { command: "claude", args: ["--print", "--input-format", "stream-json", "--output-format", "stream-json"], cwd: "/tmp" },
      { spawnFn: spySpawn },
    );
    await host.start("0.44.0");
    try {
      const manager = new SessionManager(host.connection, {
        providerId: host.providerId,
        capabilities: host.capabilities,
      });
      const notifications: MspNotification[] = [];
      manager.onNotification((n) => notifications.push(n));

      const pureSess = await manager.startSession({
        workspaceRoot: "/tmp",
        approvalMode: "denyUnmatched",
        sessionPolicy: { mode: "pure-inference", ephemeral: true },
      });
      await manager.sendTurn(pureSess.sessionId, "reason only");
      await waitForNotification(
        notifications,
        (n) => n.method === "turn/completed" && (n.params as Record<string, unknown>)?.["sessionId"] === pureSess.sessionId,
      );

      const pureArgs = spawns[0]!.args;
      assert.ok(pureArgs.includes("--no-session-persistence"));
      assert.ok(pureArgs.includes("--strict-mcp-config"));
      assert.ok(pureArgs.includes("--disable-slash-commands"));
      assert.equal(pureArgs[pureArgs.indexOf("--tools") + 1], "");
      assert.equal(pureArgs[pureArgs.indexOf("--permission-prompts") + 1], "none");
      assert.equal(pureArgs.includes("--permission-mode"), false);

      const roSess = await manager.startSession({
        workspaceRoot: "/tmp",
        approvalMode: "denyUnmatched",
        sessionPolicy: { mode: "read-only" },
      });
      await manager.sendTurn(roSess.sessionId, "inspect");
      await waitForNotification(
        notifications,
        (n) => n.method === "turn/completed" && (n.params as Record<string, unknown>)?.["sessionId"] === roSess.sessionId,
      );
      const roArgs = spawns[1]!.args;
      assert.ok(roArgs.includes("--restricted"));
      assert.ok(roArgs[roArgs.indexOf("--disallowedTools") + 1]?.includes("Bash"));
      assert.ok(roArgs[roArgs.indexOf("--disallowedTools") + 1]?.includes("WebFetch"));

      const schema = { type: "object", properties: { answer: { type: "string" } } };
      const rwSess = await manager.startSession({
        workspaceRoot: "/tmp",
        approvalMode: "allowAll",
        sessionPolicy: { mode: "workspace-write", jsonSchema: schema },
      });
      await manager.sendTurn(rwSess.sessionId, "write code");
      await waitForNotification(
        notifications,
        (n) => n.method === "turn/completed" && (n.params as Record<string, unknown>)?.["sessionId"] === rwSess.sessionId,
      );
      const rwArgs = spawns[2]!.args;
      assert.equal(rwArgs[rwArgs.indexOf("--disallowedTools") + 1], "WebFetch,WebSearch");
      assert.equal(rwArgs.includes("--permission-mode"), false);
      if (process.platform !== "win32") {
        assert.equal(rwArgs[rwArgs.indexOf("--json-schema") + 1], JSON.stringify(schema));
        const settingsIdx = rwArgs.indexOf("--settings");
        assert.ok(settingsIdx >= 0, "POSIX workspace-write must pass file-backed --settings");
        const settingsPath = rwArgs[settingsIdx + 1]!;
        assert.equal(existsSync(settingsPath), true, "settings temp file exists while session lives");
        const parsedSettings = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
        assert.deepEqual(parsedSettings["sandbox"], {
          enabled: true,
          autoAllowBashIfSandboxed: false,
          network: { allowedDomains: [] },
        });
        await host.forgetSessionAsync(rwSess.sessionId);
        assert.equal(existsSync(settingsPath), false, "forgetSessionAsync must unlink temp settings file");
        assert.equal(spawns[2]!.exited, true, "forgetSessionAsync must terminate Claude session child process");
      }
    } finally {
      await host.close();
    }
  });

  it("AcpAgentHost enforces dynamic modes, protected paths, read-only/pure-inference gates, symlink read roots, terminal cleanup, and fork history seeding", async () => {
    const baseDir = makeTempDir("ancilla-acp-calm-v-");
    const extDir = join(baseDir, "external-docs");
    const realWs = join(baseDir, "real-ws");
    const wsAlias = join(baseDir, "ws-alias");
    mkdirSync(join(extDir, "sub"), { recursive: true });
    mkdirSync(join(realWs, ".git", "hooks"), { recursive: true });
    mkdirSync(join(realWs, ".githooks"), { recursive: true });
    mkdirSync(join(realWs, "src"), { recursive: true });
    writeFileSync(join(extDir, "guide.md"), "external readable doc\n", "utf8");
    writeFileSync(join(extDir, "sub", ".env"), "EXT_SECRET=123\n", "utf8");
    writeFileSync(join(realWs, ".git", "config"), "[core]\n", "utf8");
    writeFileSync(join(realWs, ".githooks", "pre-commit"), "echo hook\n", "utf8");
    writeFileSync(join(realWs, ".env"), "API_KEY=secret\n", "utf8");
    writeFileSync(join(realWs, ".env.example"), "API_KEY=\n", "utf8");
    writeFileSync(join(realWs, "src", "index.ts"), "export const ok = true;\n", "utf8");
    symlinkSync(extDir, join(realWs, "ext-link"));
    symlinkSync(realWs, wsAlias);

    const setModes: Record<string, unknown>[] = [];
    const seenPrompts: Array<{ sessionId: string; promptText: string }> = [];
    let spawnedTerminalPid: number | null = null;
    const clientOutcomes: Record<string, unknown> = {};

    const host = new AcpAgentHost(
      { command: "copilot", args: ["--acp", "--stdio"], cwd: wsAlias },
      {
        providerId: "copilot",
        spawnFn: createInspectableAcpSpawn({
          availableModes: ["build", "plan", "yolo"],
          onSetMode: (p) => setModes.push(p),
          onPrompt: async ({ sessionId, promptText, requestClient }) => {
            seenPrompts.push({ sessionId, promptText });
            if (promptText.includes("PROBE_RO")) {
              clientOutcomes["roReadExample"] = await requestClient("fs/read_text_file", {
                sessionId,
                path: ".env.example",
              });
              clientOutcomes["roReadExtDoc"] = await requestClient("fs/read_text_file", {
                sessionId,
                path: "ext-link/guide.md",
              });
              clientOutcomes["roReadGit"] = await requestClient("fs/read_text_file", {
                sessionId,
                path: ".git/config",
              });
              clientOutcomes["roReadEnv"] = await requestClient("fs/read_text_file", {
                sessionId,
                path: ".env",
              });
              clientOutcomes["roReadExtEnv"] = await requestClient("fs/read_text_file", {
                sessionId,
                path: "ext-link/sub/.env",
              });
              clientOutcomes["roWrite"] = await requestClient("fs/write_text_file", {
                sessionId,
                path: "src/blocked.txt",
                content: "no",
              });
              clientOutcomes["roTerm"] = await requestClient("terminal/create", {
                sessionId,
                command: process.execPath,
                args: ["-e", "console.log('nope')"],
              });
            } else if (promptText.includes("PROBE_PURE")) {
              clientOutcomes["pureRead"] = await requestClient("fs/read_text_file", {
                sessionId,
                path: "src/index.ts",
              });
              clientOutcomes["pureWrite"] = await requestClient("fs/write_text_file", {
                sessionId,
                path: "src/blocked.txt",
                content: "no",
              });
              clientOutcomes["pureTerm"] = await requestClient("terminal/create", {
                sessionId,
                command: process.execPath,
                args: ["-e", "console.log('nope')"],
              });
            } else if (promptText.includes("PROBE_RW")) {
              clientOutcomes["rwWriteExtLink"] = await requestClient("fs/write_text_file", {
                sessionId,
                path: "ext-link/pwned.txt",
                content: "escape",
              });
              clientOutcomes["rwWriteGitHook"] = await requestClient("fs/write_text_file", {
                sessionId,
                path: ".git/hooks/pre-commit",
                content: "evil",
              });
              clientOutcomes["rwWriteEnv"] = await requestClient("fs/write_text_file", {
                sessionId,
                path: ".env",
                content: "EVIL=1",
              });
              clientOutcomes["rwWriteSafe"] = await requestClient("fs/write_text_file", {
                sessionId,
                path: "src/created.txt",
                content: "safe write",
              });
              const termRes = await requestClient("terminal/create", {
                sessionId,
                command: process.execPath,
                args: ["-e", 'process.stdout.write("PID:" + process.pid + "\\n"); setInterval(() => {}, 1000);'],
              });
              clientOutcomes["rwTerm"] = termRes;
              const termId = String(termRes.result?.["terminalId"] ?? "");
              for (let i = 0; i < 40; i += 1) {
                const out = await requestClient("terminal/output", { terminalId: termId });
                const text = String(out.result?.["output"] ?? "");
                const m = /PID:(\d+)/.exec(text);
                if (m) {
                  spawnedTerminalPid = Number(m[1]);
                  break;
                }
                await new Promise((r) => setTimeout(r, 25));
              }
            }
            return `replied:${promptText.split(/\s+/)[0]}`;
          },
        }),
      },
    );
    await host.start("0.44.0");
    try {
      const manager = new SessionManager(host.connection, {
        providerId: host.providerId,
        capabilities: host.capabilities,
      });
      const notifications: MspNotification[] = [];
      manager.onNotification((n) => notifications.push(n));

      // 1. Read-only with allowedReadOnlyLinkRoots and symlinked workspaceRoot alias
      const roSess = await manager.startSession({
        workspaceRoot: wsAlias,
        approvalMode: "denyUnmatched",
        sessionPolicy: { mode: "read-only", allowedReadOnlyLinkRoots: [extDir] },
      });
      assert.equal(setModes.at(-1)?.["modeId"], "plan", "read-only must map to advertised 'plan' mode");
      await manager.sendTurn(roSess.sessionId, "PROBE_RO");
      await waitForNotification(
        notifications,
        (n) => n.method === "turn/completed" && (n.params as Record<string, unknown>)?.["sessionId"] === roSess.sessionId,
      );
      assert.deepEqual(clientOutcomes["roReadExample"], { ok: true, result: { content: "API_KEY=\n" } });
      assert.deepEqual(clientOutcomes["roReadExtDoc"], { ok: true, result: { content: "external readable doc\n" } });
      assert.match(String((clientOutcomes["roReadGit"] as { error?: string }).error), /\.git/);
      assert.match(String((clientOutcomes["roReadEnv"] as { error?: string }).error), /\.env/);
      assert.match(String((clientOutcomes["roReadExtEnv"] as { error?: string }).error), /\.env/);
      assert.match(String((clientOutcomes["roWrite"] as { error?: string }).error), /read-only/i);
      assert.match(String((clientOutcomes["roTerm"] as { error?: string }).error), /read-only/i);

      // 2. Pure-inference blocks even workspace reads
      const pureSess = await manager.startSession({
        workspaceRoot: wsAlias,
        approvalMode: "denyUnmatched",
        sessionPolicy: { mode: "pure-inference" },
      });
      assert.equal(setModes.at(-1)?.["modeId"], "plan");
      await manager.sendTurn(pureSess.sessionId, "PROBE_PURE");
      await waitForNotification(
        notifications,
        (n) => n.method === "turn/completed" && (n.params as Record<string, unknown>)?.["sessionId"] === pureSess.sessionId,
      );
      assert.match(String((clientOutcomes["pureRead"] as { error?: string }).error), /Pure-inference/i);
      assert.match(String((clientOutcomes["pureWrite"] as { error?: string }).error), /pure-inference/i);
      assert.match(String((clientOutcomes["pureTerm"] as { error?: string }).error), /pure-inference/i);

      // 3. Workspace-write + allowAll maps to advertised 'yolo' (never hardcoded bypassPermissions),
      //    blocks writes through read-only link symlinks and protected files, and forgetSessionAsync kills extId terminals.
      const rwSess = await manager.startSession({
        workspaceRoot: wsAlias,
        approvalMode: "allowAll",
        sessionPolicy: { mode: "workspace-write", allowedReadOnlyLinkRoots: [extDir] },
      });
      await manager.setSessionApprovalMode(rwSess.sessionId, "allowAll");
      assert.equal(setModes.at(-1)?.["modeId"], "yolo", "must map allowAll to advertised 'yolo' mode");

      await manager.sendTurn(rwSess.sessionId, "PROBE_RW");
      await waitForNotification(
        notifications,
        (n) => n.method === "turn/completed" && (n.params as Record<string, unknown>)?.["sessionId"] === rwSess.sessionId,
      );
      assert.match(String((clientOutcomes["rwWriteExtLink"] as { error?: string }).error), /outside workspace/i);
      assert.match(String((clientOutcomes["rwWriteGitHook"] as { error?: string }).error), /\.git/);
      assert.match(String((clientOutcomes["rwWriteEnv"] as { error?: string }).error), /\.env/);
      assert.equal((clientOutcomes["rwWriteSafe"] as { ok?: boolean }).ok, true);
      assert.equal(readFileSync(join(realWs, "src", "created.txt"), "utf8"), "safe write");
      assert.ok(spawnedTerminalPid && isPidAlive(spawnedTerminalPid), "terminal child must still be alive before forgetSessionAsync");

      // 4. Fork seeds history on forked newSessionId (not source sessionId)
      const forked = await manager.forkSession(roSess.sessionId);
      await manager.sendTurn(forked.sessionId, "FORK_FOLLOWUP");
      await waitForNotification(
        notifications,
        (n) => n.method === "turn/completed" && (n.params as Record<string, unknown>)?.["sessionId"] === forked.sessionId,
      );
      const forkPrompt = seenPrompts.at(-1)!;
      assert.match(forkPrompt.promptText, /\[Prior conversation context\]/, "forked session turn must receive seeded history recap");
      assert.match(forkPrompt.promptText, /PROBE_RO/, "forked session recap must carry parent conversation text");

      await host.forgetSessionAsync(rwSess.sessionId);
      const termKilled = await waitForCondition(() => !isPidAlive(spawnedTerminalPid!), 1500);
      assert.equal(termKilled, true, "forgetSessionAsync must kill ManagedTerminal registered under external sessionId");
    } finally {
      if (spawnedTerminalPid && isPidAlive(spawnedTerminalPid)) {
        try {
          process.kill(spawnedTerminalPid, "SIGKILL");
        } catch {
          /* ignore */
        }
      }
      await host.close();
    }
  });

  it("CanonicalSessionRuntime preserves disableNetwork, worktreeTmpDir, preserveSymlinks, maskDataDir, and gitCommonDir and activates Linux bwrap on ACP terminals", async () => {
    const rt = new CanonicalSessionRuntime({ providerId: "api", onRunTurn: async () => {} });
    const started = (await rt.request("session/start", {
      workspaceRoot: "/tmp/wt",
      sessionPolicy: {
        mode: "workspace-write",
        disableWeb: true,
        disableNetwork: true,
        worktreeTmpDir: "/tmp/wt/.ancilla-tmp",
        preserveSymlinks: true,
        maskDataDir: "/tmp/ancilla-data",
        gitCommonDir: "/tmp/repo/.git",
        allowedReadOnlyLinkRoots: ["/tmp/repo/node_modules"],
      },
    })) as { session: { sessionId: string } };
    const sess = rt.getSession(started.session.sessionId);
    assert.ok(sess?.sessionPolicy);
    assert.equal(sess!.sessionPolicy!.disableNetwork, true);
    assert.equal(sess!.sessionPolicy!.worktreeTmpDir, "/tmp/wt/.ancilla-tmp");
    assert.equal(sess!.sessionPolicy!.preserveSymlinks, true);
    assert.equal(sess!.sessionPolicy!.maskDataDir, "/tmp/ancilla-data");
    assert.equal(sess!.sessionPolicy!.gitCommonDir, "/tmp/repo/.git");

    if (process.platform === "linux" && probeBwrapAvailability()) {
      const ws = makeTempDir("ancilla-acp-bwrap-ws-");
      const wtTmp = join(ws, ".ancilla-tmp");
      mkdirSync(wtTmp, { recursive: true });
      const dataDir = makeTempDir("ancilla-acp-bwrap-data-");
      writeFileSync(join(dataDir, "auth.token"), "TOP_SECRET_TOKEN\n", "utf8");
      const outside = makeTempDir("ancilla-acp-bwrap-out-");
      const outsideProbe = join(outside, "escaped.txt");

      let termOutput = "";
      const host = new AcpAgentHost(
        { command: "fake-acp", args: [], cwd: ws },
        {
          providerId: "acp-custom",
          spawnFn: createInspectableAcpSpawn({
            onPrompt: async ({ sessionId, requestClient }) => {
              const created = await requestClient("terminal/create", {
                sessionId,
                command: process.execPath,
                args: [
                  "-e",
                  `const fs = require("node:fs");
                   let outBlocked = false;
                   try { fs.writeFileSync(${JSON.stringify(outsideProbe)}, "pwned"); } catch { outBlocked = true; }
                   const tokenVisible = fs.existsSync(${JSON.stringify(join(dataDir, "auth.token"))});
                   console.log(JSON.stringify({ outBlocked, tokenVisible, preserve: process.env.NODE_PRESERVE_SYMLINKS, tmpdir: process.env.TMPDIR, offline: process.env.npm_config_offline }));`,
                ],
              });
              assert.equal(created.ok, true, created.error);
              const tid = String(created.result?.["terminalId"]);
              await requestClient("terminal/wait_for_exit", { sessionId, terminalId: tid });
              const outRes = await requestClient("terminal/output", { sessionId, terminalId: tid });
              termOutput = String(outRes.result?.["output"] ?? "");
              await requestClient("terminal/release", { sessionId, terminalId: tid });
              return "bwrap probed";
            },
          }),
        },
      );
      await host.start("0.45.0");
      try {
        const manager = new SessionManager(host.connection);
        const notifications: MspNotification[] = [];
        manager.onNotification((n) => notifications.push(n));
        const s = await manager.startSession({
          workspaceRoot: ws,
          approvalMode: "allowAll",
          sessionPolicy: {
            mode: "workspace-write",
            disableNetwork: true,
            worktreeTmpDir: wtTmp,
            preserveSymlinks: true,
            maskDataDir: dataDir,
          },
        });
        await manager.sendTurn(s.sessionId, "RUN_BWRAP");
        await waitForNotification(
          notifications,
          (n) => n.method === "turn/completed" && (n.params as Record<string, unknown>)?.["sessionId"] === s.sessionId,
        );
        const parsed = JSON.parse(termOutput.trim()) as {
          outBlocked: boolean;
          tokenVisible: boolean;
          preserve: string;
          tmpdir: string;
          offline: string;
        };
        assert.equal(parsed.outBlocked, true, "Linux bwrap must block writes outside writableRoot");
        assert.equal(parsed.tokenVisible, false, "Linux bwrap must mask maskDataDir so auth.token is invisible");
        assert.equal(parsed.preserve, "1", "preserveSymlinks must inject NODE_PRESERVE_SYMLINKS=1");
        assert.equal(parsed.tmpdir, wtTmp, "worktreeTmpDir must inject TMPDIR");
        assert.equal(parsed.offline, "true", "disableNetwork must inject npm_config_offline=true");
        assert.equal(existsSync(outsideProbe), false);
      } finally {
        await host.close();
      }
    }
  });
});
