import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { AcpAgentHost, ClaudeCliStreamHost, type SpawnStdioFn } from "../src/index.js";
import { createFakeStdioHarness } from "./fakes/fakeStdioProc.js";

const dirsToClean: string[] = [];
const hostsToClose: Array<{ close: () => Promise<unknown> }> = [];

afterEach(async () => {
  while (hostsToClose.length > 0) {
    await hostsToClose.pop()!.close().catch(() => undefined);
  }
  while (dirsToClean.length > 0) {
    await rm(dirsToClean.pop()!, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

function makeTempDir(prefix = "ancilla-m33-drivers-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirsToClean.push(dir);
  return dir;
}

describe("M3.3 F15.2: CLI driver MCP config wiring (ClaudeCliStreamHost & AcpAgentHost)", () => {
  it("ClaudeCliStreamHost attaches 0o600 --mcp-config temp file when ANCILLA_ASSISTANT_MCP_* is set & policy allows, cleans up on exit, and omits in restricted modes", async () => {
    const ws = makeTempDir();
    const capturedSpawns: Array<{ args: string[]; mcpConfigContent: string | null; mcpConfigPath: string | null }> = [];
    let rejectMcpFlagOnce = false;

    const spawnFn: SpawnStdioFn = (opts) => {
      const harness = createFakeStdioHarness();
      const idx = opts.args.indexOf("--mcp-config");
      const mcpConfigPath = idx >= 0 && idx + 1 < opts.args.length ? opts.args[idx + 1]! : null;
      let mcpConfigContent: string | null = null;
      if (mcpConfigPath && existsSync(mcpConfigPath)) {
        mcpConfigContent = readFileSync(mcpConfigPath, "utf8");
        if (process.platform !== "win32") {
          const mode = statSync(mcpConfigPath).mode & 0o777;
          assert.equal(mode, 0o600, "temp --mcp-config file must have 0o600 permissions");
        }
      }
      capturedSpawns.push({ args: [...opts.args], mcpConfigContent, mcpConfigPath });

      harness.onClientLine((line) => {
        const msg = JSON.parse(line) as { type?: string };
        if (msg.type === "user") {
          if (rejectMcpFlagOnce && mcpConfigPath !== null) {
            rejectMcpFlagOnce = false;
            harness.sendStderr("error: unknown option '--mcp-config'\n");
            harness.exit(2);
            return;
          }
          harness.sendLine({ type: "system", subtype: "init", session_id: "c-ext-1" });
          harness.sendLine({
            type: "assistant",
            message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
          });
          harness.sendLine({ type: "result", subtype: "success", result: "ok" });
        }
      });
      return harness.proc;
    };

    const mcpHost = new ClaudeCliStreamHost(
      {
        command: "claude",
        args: ["-p", "--input-format", "stream-json", "--output-format", "stream-json"],
        cwd: ws,
        env: {
          ...process.env,
          ANCILLA_ASSISTANT_MCP_URL: "http://127.0.0.1:41234/api/assistant/mcp",
          ANCILLA_ASSISTANT_MCP_TOKEN: "tok-claude-secret",
        },
      },
      { spawnFn },
    );
    hostsToClose.push(mcpHost);
    await mcpHost.start("1.0.0");

    // 1. Coding thread (no policy): receives --mcp-config temp file, and forgets cleanly
    const s1 = (await mcpHost.connection.command("session/start", { cwd: ws, approvalMode: "allowAll" })) as {
      session: { sessionId: string };
    };
    await mcpHost.connection.command("turn/start", { sessionId: s1.session.sessionId, input: [{ type: "text", text: "hi" }] });
    await new Promise((r) => setTimeout(r, 30));
    const spawn1 = capturedSpawns[0]!;
    assert.ok(spawn1.mcpConfigPath);
    assert.ok(spawn1.mcpConfigContent);
    const parsedMcp = JSON.parse(spawn1.mcpConfigContent!) as {
      mcpServers: { "ancilla-assistant": { type: string; url: string; headers: { Authorization: string } } };
    };
    assert.equal(parsedMcp.mcpServers["ancilla-assistant"].type, "http");
    assert.equal(parsedMcp.mcpServers["ancilla-assistant"].url, "http://127.0.0.1:41234/api/assistant/mcp");
    assert.equal(parsedMcp.mcpServers["ancilla-assistant"].headers.Authorization, "Bearer tok-claude-secret");

    await mcpHost.forgetSessionAsync(s1.session.sessionId);
    assert.equal(existsSync(spawn1.mcpConfigPath!), false, "temp --mcp-config file must be unlinked on forgetSessionAsync");

    // 2. Restricted policies (read-only, pure-inference, disableNetwork) omit --mcp-config
    for (const policy of [
      { mode: "read-only" as const },
      { mode: "pure-inference" as const },
      { mode: "workspace-write" as const, disableNetwork: true },
    ]) {
      const sx = (await mcpHost.connection.command("session/start", {
        cwd: ws,
        approvalMode: "denyUnmatched",
        sessionPolicy: policy,
      })) as { session: { sessionId: string } };
      await mcpHost.connection.command("turn/start", { sessionId: sx.session.sessionId, input: [{ type: "text", text: "hi" }] });
      await new Promise((r) => setTimeout(r, 20));
      const last = capturedSpawns[capturedSpawns.length - 1]!;
      assert.equal(last.args.includes("--mcp-config"), false, `policy ${JSON.stringify(policy)} must omit --mcp-config`);
      await mcpHost.forgetSessionAsync(sx.session.sessionId);
    }

    // 3. Fallback retry when an older Claude CLI rejects --mcp-config
    rejectMcpFlagOnce = true;
    const sRetry = (await mcpHost.connection.command("session/start", { cwd: ws, approvalMode: "allowAll" })) as {
      session: { sessionId: string };
    };
    await mcpHost.connection.command("turn/start", {
      sessionId: sRetry.session.sessionId,
      input: [{ type: "text", text: "retry" }],
    });
    await new Promise((r) => setTimeout(r, 40));
    const retryLast = capturedSpawns[capturedSpawns.length - 1]!;
    assert.equal(retryLast.args.includes("--mcp-config"), false, "rejected --mcp-config should be stripped on retry");
    await mcpHost.forgetSessionAsync(sRetry.session.sessionId);
  });

  it("AcpAgentHost forwards HTTP mcpServers when agentCapabilities.mcpCapabilities.http===true, falls back cleanly on rejection, and preserves terminal env scrubbing", async () => {
    const ws = makeTempDir();
    const seenSessionNewMcp: unknown[] = [];
    const seenSessionLoadMcp: unknown[] = [];
    const seenTerminalOutputs: string[] = [];
    let rejectNonEmptyMcpOnce = false;
    let activePromptReqId: string | number | undefined;
    let activeTermId: string | null = null;

    const buildAcpSpawn = (httpSupported: boolean): SpawnStdioFn => {
      return () => {
        const harness = createFakeStdioHarness();
        harness.onClientLine((line) => {
          const req = JSON.parse(line) as {
            id?: string | number;
            method?: string;
            params?: Record<string, unknown>;
            result?: Record<string, unknown>;
          };
          if (req.id === "term_probe_1" && req.result) {
            activeTermId = String(req.result["terminalId"] ?? "");
            harness.sendLine({
              jsonrpc: "2.0",
              id: "term_wait_1",
              method: "terminal/wait_for_exit",
              params: { sessionId: "acp-ext-1", terminalId: activeTermId },
            });
            return;
          }
          if (req.id === "term_wait_1" && req.result && activeTermId) {
            harness.sendLine({
              jsonrpc: "2.0",
              id: "term_out_1",
              method: "terminal/output",
              params: { sessionId: "acp-ext-1", terminalId: activeTermId },
            });
            return;
          }
          if (req.id === "term_out_1" && req.result) {
            seenTerminalOutputs.push(String(req.result["output"] ?? ""));
            if (activePromptReqId !== undefined) {
              harness.sendLine({
                jsonrpc: "2.0",
                id: activePromptReqId,
                result: { stopReason: "end_turn" },
              });
              activePromptReqId = undefined;
            }
            return;
          }
          if (req.id === undefined) return;
          if (req.method === "initialize") {
            harness.sendLine({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: "fake-acp", version: "1.0" },
                agentCapabilities: {
                  loadSession: true,
                  mcpCapabilities: { http: httpSupported },
                },
              },
            });
            return;
          }
          if (req.method === "session/new") {
            const mcp = req.params?.["mcpServers"];
            seenSessionNewMcp.push(mcp);
            if (rejectNonEmptyMcpOnce && Array.isArray(mcp) && mcp.length > 0) {
              rejectNonEmptyMcpOnce = false;
              harness.sendLine({
                jsonrpc: "2.0",
                id: req.id,
                error: { code: -32602, message: "mcpServers http unsupported" },
              });
              return;
            }
            harness.sendLine({
              jsonrpc: "2.0",
              id: req.id,
              result: { sessionId: "acp-ext-1", models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "M1" }] } },
            });
            return;
          }
          if (req.method === "session/load") {
            seenSessionLoadMcp.push(req.params?.["mcpServers"]);
            harness.sendLine({
              jsonrpc: "2.0",
              id: req.id,
              result: { sessionId: req.params?.["sessionId"], models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "M1" }] } },
            });
            return;
          }
          if (req.method === "session/prompt") {
            activePromptReqId = req.id;
            harness.sendLine({
              jsonrpc: "2.0",
              id: "term_probe_1",
              method: "terminal/create",
              params: {
                sessionId: "acp-ext-1",
                command: process.execPath,
                args: ["-e", "process.stdout.write(String(process.env.ANCILLA_ASSISTANT_MCP_TOKEN || 'SCRUBBED'))"],
              },
            });
            return;
          }
          harness.sendLine({ jsonrpc: "2.0", id: req.id, result: {} });
        });
        return harness.proc;
      };
    };

    // 1. Agent supports HTTP MCP
    const prevTok = process.env["ANCILLA_ASSISTANT_MCP_TOKEN"];
    process.env["ANCILLA_ASSISTANT_MCP_TOKEN"] = "ambient-secret-must-scrub";
    try {
      const host = new AcpAgentHost(
        {
          command: "fake-acp",
          args: ["--acp"],
          cwd: ws,
          env: {
            ...process.env,
            ANCILLA_ASSISTANT_MCP_URL: "http://127.0.0.1:41234/api/assistant/mcp",
            ANCILLA_ASSISTANT_MCP_TOKEN: "tok-acp-secret",
          },
        },
        { spawnFn: buildAcpSpawn(true) },
      );
      hostsToClose.push(host);
      await host.start("1.0.0");

      const s1 = (await host.connection.command("session/start", { cwd: ws, approvalMode: "allowAll" })) as {
        session: { sessionId: string };
      };
      assert.equal((seenSessionNewMcp[0] as unknown[]).length, 1);
      assert.deepEqual((seenSessionNewMcp[0] as Array<Record<string, unknown>>)[0], {
        name: "ancilla-assistant",
        type: "http",
        url: "http://127.0.0.1:41234/api/assistant/mcp",
        headers: [{ name: "Authorization", value: "Bearer tok-acp-secret" }],
      });

      // Turn runs terminal/create and must scrub ANCILLA_ASSISTANT_MCP_TOKEN from child shell
      await host.connection.command("turn/start", { sessionId: s1.session.sessionId, input: [{ type: "text", text: "probe" }] });
      for (let i = 0; i < 60 && seenTerminalOutputs.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(seenTerminalOutputs[0], "SCRUBBED");

      // model/list probe before session/start models are cached still passes mcpServers: []
      // Reset or probe via fresh host before session/start:
      const probeHost = new AcpAgentHost(
        {
          command: "fake-acp",
          args: ["--acp"],
          cwd: ws,
          env: {
            ...process.env,
            ANCILLA_ASSISTANT_MCP_URL: "http://127.0.0.1:41234/api/assistant/mcp",
            ANCILLA_ASSISTANT_MCP_TOKEN: "tok-acp-secret",
          },
        },
        { spawnFn: buildAcpSpawn(true) },
      );
      hostsToClose.push(probeHost);
      await probeHost.start("1.0.0");
      await probeHost.connection.command("model/list", {});
      assert.deepEqual(seenSessionNewMcp[seenSessionNewMcp.length - 1], []);

      // read-only policy omits mcpServers
      await host.connection.command("session/start", {
        cwd: ws,
        approvalMode: "denyUnmatched",
        sessionPolicy: { mode: "read-only" },
      });
      assert.deepEqual(seenSessionNewMcp[seenSessionNewMcp.length - 1], []);

      // Fallback retry with mcpServers: [] when session/new rejects non-empty mcpServers
      rejectNonEmptyMcpOnce = true;
      await host.connection.command("session/start", { cwd: ws, approvalMode: "allowAll" });
      assert.equal((seenSessionNewMcp[seenSessionNewMcp.length - 2] as unknown[]).length, 1);
      assert.deepEqual(seenSessionNewMcp[seenSessionNewMcp.length - 1], []);

      // session/load forwards mcpServers when HTTP supported
      await host.connection.command("session/resume", { sessionId: s1.session.sessionId });
      assert.equal((seenSessionLoadMcp[0] as unknown[]).length, 1);

      // 2. Agent without mcpCapabilities.http keeps mcpServers: []
      const hostNoHttp = new AcpAgentHost(
        {
          command: "fake-acp",
          args: ["--acp"],
          cwd: ws,
          env: {
            ...process.env,
            ANCILLA_ASSISTANT_MCP_URL: "http://127.0.0.1:41234/api/assistant/mcp",
            ANCILLA_ASSISTANT_MCP_TOKEN: "tok-acp-secret",
          },
        },
        { spawnFn: buildAcpSpawn(false) },
      );
      hostsToClose.push(hostNoHttp);
      await hostNoHttp.start("1.0.0");
      await hostNoHttp.connection.command("session/start", { cwd: ws, approvalMode: "allowAll" });
      assert.deepEqual(seenSessionNewMcp[seenSessionNewMcp.length - 1], []);
    } finally {
      if (prevTok === undefined) delete process.env["ANCILLA_ASSISTANT_MCP_TOKEN"];
      else process.env["ANCILLA_ASSISTANT_MCP_TOKEN"] = prevTok;
    }
  });
});
