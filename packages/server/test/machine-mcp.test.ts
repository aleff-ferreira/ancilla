import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { CanonicalSessionRuntime, capabilitiesForProvider } from "@ancilla/daemon";
import { MACHINE_TOOL_NAMES, MockMachineBackend } from "../src/machine/index.js";
import { AncillaServer } from "../src/server.js";
import { FakeConnection, fakeFactory, rawRequest, waitFor } from "./harness.js";

const dirsToClean: string[] = [];
const serversToClose: AncillaServer[] = [];

afterEach(async () => {
  while (serversToClose.length > 0) {
    await serversToClose.pop()!.close().catch(() => undefined);
  }
  while (dirsToClean.length > 0) {
    await rm(dirsToClean.pop()!, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

function makeTempDir(prefix = "ancilla-m33-mcp-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirsToClean.push(dir);
  return dir;
}

async function mcpRpc(
  base: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const res = await fetch(`${base}/api/assistant/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

function parseMcpToolText(rpcJson: Record<string, unknown> | null): Record<string, unknown> {
  const result = (rpcJson?.["result"] ?? {}) as { content?: Array<{ type: string; text?: string }> };
  const textPart = result.content?.find((c) => c.type === "text");
  assert.ok(textPart && typeof textPart.text === "string", "expected text content in MCP result");
  return JSON.parse(textPart.text) as Record<string, unknown>;
}

describe("M3.3 F15.2: /api/assistant/mcp machine tools, auth, safety, lease, and server DI", () => {
  it("exposes all 16 machine_* tools alongside assistant_recall & delegate_dag_task, enforces MCP auth, and executes tools + ImageContent", async () => {
    const homeDir = makeTempDir("ancilla-mcp-home-");
    const dataDir = makeTempDir("ancilla-mcp-data-");
    const ws = makeTempDir("ancilla-mcp-ws-");
    mkdirSync(ws, { recursive: true });

    const adminToken = "admin-token-m33-mcp-test-1234567890";
    const mockBackend = new MockMachineBackend();
    const conn = new FakeConnection();
    const capturedTargets: Array<{ providerId: string; args: string[]; env: Record<string, string | undefined> }> = [];

    const server = new AncillaServer({
      port: 0,
      token: adminToken,
      dataDir,
      home: homeDir,
      platform: "linux",
      musePath: "muse",
      machineBackend: mockBackend,
      machineEscapeMonitor: false,
      hostFactory: fakeFactory(conn),
      exec: async () => ({ stdout: "", exitCode: 127 }),
      providerHostFactory: ({ providerId, target }) => {
        if (providerId === "api") return null;
        capturedTargets.push({ providerId, args: [...target.args], env: { ...target.env } });
        const caps = capabilitiesForProvider(providerId);
        const runtime = new CanonicalSessionRuntime({
          providerId,
          capabilities: caps,
          onRunTurn: async () => undefined,
        });
        return {
          capabilities: caps,
          start: async () => ({ initializeResult: { serverInfo: { name: providerId, version: "1.0.0" } } }),
          connection: runtime,
          close: async () => ({ code: 0, signal: null }),
          onExit: () => undefined,
        };
      },
    });
    serversToClose.push(server);
    const bound = await server.listen();
    const base = `http://127.0.0.1:${bound.port}`;
    const mcpToken = server.mcpCapabilityToken;
    const mcpAuth = { authorization: `Bearer ${mcpToken}` };
    const adminAuth = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

    // 1. Auth negative tests: missing, wrong Bearer, wrong x-ancilla-mcp-token, companion device token, foreign Origin
    const pairStart = await fetch(`${base}/api/companion/pair/start`, { method: "POST", headers: adminAuth, body: "{}" });
    let deviceToken = "anc_dev_test_device_token_fallback";
    if (pairStart.status === 200) {
      const pairStartJson = (await pairStart.json()) as { pairCode?: string };
      if (pairStartJson.pairCode) {
        const pairDone = await fetch(`${base}/api/companion/pair/complete`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ pairCode: pairStartJson.pairCode, name: "Phone", platform: "ios" }),
        });
        if (pairDone.status === 200) {
          const pdJson = (await pairDone.json()) as { deviceToken?: string };
          if (pdJson.deviceToken) deviceToken = pdJson.deviceToken;
        }
      }
    }

    const noAuth = await mcpRpc(base, {}, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(noAuth.status, 401);

    const wrongBearer = await mcpRpc(base, { authorization: "Bearer wrong" }, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(wrongBearer.status, 401);

    const wrongHeader = await mcpRpc(base, { "x-ancilla-mcp-token": "wrong" }, { jsonrpc: "2.0", id: 3, method: "tools/list" });
    assert.equal(wrongHeader.status, 401);

    const devAuth = await mcpRpc(base, { authorization: `Bearer ${deviceToken}` }, { jsonrpc: "2.0", id: 4, method: "tools/list" });
    assert.equal(devAuth.status, 401);

    const foreignOrigin = await rawRequest(base, "/api/assistant/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${mcpToken}`,
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" }),
    });
    assert.equal(foreignOrigin.status, 403);

    // 2. initialize + notifications/initialized + ping
    const initRes = await mcpRpc(base, mcpAuth, { jsonrpc: "2.0", id: 10, method: "initialize", params: {} });
    assert.equal(initRes.status, 200);
    assert.equal((initRes.json?.["result"] as { protocolVersion?: string })?.protocolVersion, "2024-11-05");

    const notifRes = await mcpRpc(base, { "x-ancilla-mcp-token": mcpToken }, { jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(notifRes.status, 202);

    const pingRes = await mcpRpc(base, mcpAuth, { jsonrpc: "2.0", id: 11, method: "ping" });
    assert.equal(pingRes.status, 200);

    // 3. tools/list contains assistant_recall + delegate_dag_task + all 16 machine_* tools
    const listRes = await mcpRpc(base, mcpAuth, { jsonrpc: "2.0", id: 12, method: "tools/list" });
    assert.equal(listRes.status, 200);
    const tools = ((listRes.json?.["result"] as { tools?: Array<{ name: string; description: string; inputSchema: { type?: string } }> })?.tools ?? []);
    const names = tools.map((t) => t.name);
    assert.ok(names.includes("assistant_recall"));
    assert.ok(names.includes("delegate_dag_task"));
    for (const mName of MACHINE_TOOL_NAMES) {
      assert.ok(names.includes(mName), `MCP tools/list missing ${mName}`);
    }
    for (const t of tools) {
      assert.ok(t.description.length > 0);
      assert.equal(t.inputSchema.type, "object");
    }

    // 4. assistant_recall still works
    const recallRes = await mcpRpc(base, mcpAuth, {
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "assistant_recall", arguments: { query: "test" } },
    });
    assert.equal(recallRes.status, 200);
    assert.ok((recallRes.json?.["result"] as { content?: Array<{ text?: string }> })?.content?.[0]?.text);

    // 5. machine_terminal_exec executes a benign script in ws with YOLO=false and returns ActionReceipt
    const nodeCmd =
      process.platform === "win32"
        ? `& '${process.execPath.replace(/'/g, "''")}'`
        : JSON.stringify(process.execPath);
    const workerScript = join(ws, "worker.mjs");
    const outFile = join(ws, "mcp-out.txt");
    writeFileSync(workerScript, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(outFile)}, "MCP_OK");\n`);
    const execRes = await mcpRpc(base, mcpAuth, {
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: {
        name: "machine_terminal_exec",
        arguments: {
          command: `${nodeCmd} worker.mjs`,
          cwd: ws,
        },
      },
    });
    assert.equal(execRes.status, 200);
    const execPayload = parseMcpToolText(execRes.json);
    assert.equal(execPayload["ok"], true);
    assert.equal((execPayload["receipt"] as { tier?: string })?.tier, "os");
    assert.equal(readFileSync(outFile, "utf8"), "MCP_OK");

    // 6. machine_observe returns JSON + MCP ImageContent
    const obsRes = await mcpRpc(base, mcpAuth, {
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: { name: "machine_observe", arguments: { includeScreenshot: true } },
    });
    assert.equal(obsRes.status, 200);
    const obsContent = (obsRes.json?.["result"] as { content?: Array<{ type: string; data?: string; mimeType?: string }>; isError?: boolean })?.content ?? [];
    assert.equal((obsRes.json?.["result"] as { isError?: boolean })?.isError, false);
    const obsImg = obsContent.find((c) => c.type === "image");
    assert.ok(obsImg && typeof obsImg.data === "string" && obsImg.data.length > 0);
    assert.match(String(obsImg?.mimeType), /^image\/(png|jpeg)$/);

    // 7. machine_terminal_session start/write/read/close with PTY sessionId does NOT trigger Ancilla session lookup failure
    const termStartRes = await mcpRpc(base, mcpAuth, {
      jsonrpc: "2.0",
      id: 16,
      method: "tools/call",
      params: {
        name: "machine_terminal_session",
        arguments: { action: "start", command: `${nodeCmd} -i`, cwd: ws },
      },
    });
    const termStartPayload = parseMcpToolText(termStartRes.json);
    assert.equal(termStartPayload["ok"], true);
    const termId = String((termStartPayload["data"] as { sessionId?: string })?.sessionId ?? "");
    assert.ok(termId.length > 0);

    const termWriteRes = await mcpRpc(base, mcpAuth, {
      jsonrpc: "2.0",
      id: 17,
      method: "tools/call",
      params: {
        name: "machine_terminal_session",
        arguments: { action: "write", sessionId: termId, input: "console.log('PTY_MCP_OK')\n", appendNewline: false },
      },
    });
    assert.equal(parseMcpToolText(termWriteRes.json)["ok"], true);

    const termCloseRes = await mcpRpc(base, mcpAuth, {
      jsonrpc: "2.0",
      id: 18,
      method: "tools/call",
      params: { name: "machine_terminal_session", arguments: { action: "close", sessionId: termId } },
    });
    assert.equal(parseMcpToolText(termCloseRes.json)["ok"], true);

    // 8. Unknown tool (-32601), unsupported method (-32601), non-object arguments, invalid click coords
    const unknownTool = await mcpRpc(base, mcpAuth, {
      jsonrpc: "2.0",
      id: 19,
      method: "tools/call",
      params: { name: "machine_nonexistent_xyz", arguments: {} },
    });
    assert.equal((unknownTool.json?.["error"] as { code?: number })?.code, -32601);

    const badMethod = await mcpRpc(base, mcpAuth, { jsonrpc: "2.0", id: 20, method: "tools/bogus" });
    assert.equal((badMethod.json?.["error"] as { code?: number })?.code, -32601);

    const nonObjArgs = await mcpRpc(base, mcpAuth, {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "machine_observe", arguments: "not-an-object" },
    });
    assert.equal((nonObjArgs.json?.["result"] as { isError?: boolean })?.isError, true);
    assert.equal((parseMcpToolText(nonObjArgs.json)["error"] as { code?: string })?.code, "invalid_arguments");

    const badClick = await mcpRpc(base, mcpAuth, {
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: { name: "click", arguments: { x: "not-a-number", y: null } },
    });
    assert.equal((badClick.json?.["result"] as { isError?: boolean })?.isError, true);
    assert.equal((parseMcpToolText(badClick.json)["error"] as { code?: string })?.code, "invalid_arguments");

    // 9. Codex CLI session receives -c mcp_servers.ancilla_assistant.* without raw token in args
    const codexSess = await fetch(`${base}/api/sessions`, {
      method: "POST",
      headers: adminAuth,
      body: JSON.stringify({ cwd: ws, providerId: "codex" }),
    });
    assert.equal(codexSess.status, 200);
    const codexTarget = capturedTargets.find((t) => t.providerId === "codex");
    assert.ok(codexTarget);
    assert.equal(codexTarget.env["ANCILLA_ASSISTANT_MCP_URL"], `${base}/api/assistant/mcp`);
    assert.equal(codexTarget.env["ANCILLA_ASSISTANT_MCP_TOKEN"], mcpToken);
    const joinedCodexArgs = codexTarget.args.join(" ");
    assert.ok(joinedCodexArgs.includes("mcp_servers.ancilla_assistant.url="));
    assert.ok(joinedCodexArgs.includes('mcp_servers.ancilla_assistant.bearer_token_env_var="ANCILLA_ASSISTANT_MCP_TOKEN"'));
    assert.equal(joinedCodexArgs.includes(mcpToken), false, "CLI args must never embed raw MCP token");
  });

  it("enforces YOLO gating, forcePrompt, sessionId scoping, EmergencyStop, and shared MachineControlLease with Assistant & ApiAgentHost", async () => {
    const homeDir = makeTempDir("ancilla-mcp-home2-");
    const dataDir = makeTempDir("ancilla-mcp-data2-");
    const ws = makeTempDir("ancilla-mcp-ws2-");
    mkdirSync(ws, { recursive: true });
    const delVictim = join(ws, "delete-me.txt");
    writeFileSync(delVictim, "keep");

    const adminToken = "admin-token-m33-mcp-gate-0987654321";
    const mockBackend = new MockMachineBackend();
    const conn = new FakeConnection();

    const server = new AncillaServer({
      port: 0,
      token: adminToken,
      dataDir,
      home: homeDir,
      platform: "linux",
      musePath: "muse",
      machineBackend: mockBackend,
      machineEscapeMonitor: false,
      hostFactory: fakeFactory(conn),
      exec: async () => ({ stdout: "", exitCode: 127 }),
    });
    serversToClose.push(server);
    const bound = await server.listen();
    const base = `http://127.0.0.1:${bound.port}`;
    const mcpAuth = { authorization: `Bearer ${server.mcpCapabilityToken}` };
    const adminAuth = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

    // 1. Default YOLO=false blocks high-risk fs_delete
    const blockedDel = await mcpRpc(base, mcpAuth, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "machine_fs_ops", arguments: { action: "delete", path: delVictim } },
    });
    assert.equal(parseMcpToolText(blockedDel.json)["ok"], false);
    assert.equal(existsSync(delVictim), true);

    // 2. Unknown sessionId fails closed even when YOLO=true
    const yoloOn = await fetch(`${base}/api/yolo-settings`, {
      method: "PATCH",
      headers: adminAuth,
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(yoloOn.status, 200);

    const unknownSidRes = await mcpRpc(
      base,
      { ...mcpAuth, "x-ancilla-session-id": "nonexistent-session-id-999" },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "machine_terminal_exec", arguments: { command: "echo hi", cwd: ws } },
      },
    );
    const unknownSidPayload = parseMcpToolText(unknownSidRes.json);
    assert.equal(unknownSidPayload["ok"], false);
    assert.equal((unknownSidPayload["error"] as { code?: string })?.code, "safety_denied");

    // 3. forcePrompt:true (Layer-4 homoglyph) remains blocked under YOLO=true
    const homoglyphRes = await mcpRpc(base, mcpAuth, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "ax_press", arguments: { label: "D\u0435l\u0435t\u0435" } },
    });
    assert.equal(parseMcpToolText(homoglyphRes.json)["ok"], false);

    // 4. Shared MachineControlLease: Assistant write lease blocks MCP click(noWait:true) while parallel MCP observe succeeds
    const svc = server.machineControlService!;
    const leaseGrant = await svc.getLease().acquire(
      {
        callerType: "assistant",
        callerId: "ancilla-assistant",
        preAuthorized: true,
        approvalMode: "allowAll",
        authorize: async () => ({ approved: true, scope: "once" }),
      },
      "write",
      { action: "hold_drag", tool: "machine_mouse" },
    );
    try {
      const contendedClick = await mcpRpc(base, mcpAuth, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "click", arguments: { x: 50, y: 50, noWait: true, leaseTimeoutMs: 25 } },
      });
      const contendedPayload = parseMcpToolText(contendedClick.json);
      assert.equal(contendedPayload["ok"], false);
      assert.equal((contendedPayload["error"] as { code?: string })?.code, "lease_busy");

      const parallelObs = await mcpRpc(base, mcpAuth, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "machine_observe", arguments: { includeScreenshot: true } },
      });
      assert.equal(parseMcpToolText(parallelObs.json)["ok"], true);
    } finally {
      leaseGrant.release();
    }

    const postReleaseClick = await mcpRpc(base, mcpAuth, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "click", arguments: { x: 50, y: 50 } },
    });
    assert.equal(parseMcpToolText(postReleaseClick.json)["ok"], true);

    // 5. Shared EmergencyStopController: POST /api/machine/emergency-stop halts MCP mutations
    const estopTrig = await fetch(`${base}/api/machine/emergency-stop`, {
      method: "POST",
      headers: adminAuth,
      body: JSON.stringify({ reason: "mcp-test-halt" }),
    });
    assert.equal(estopTrig.status, 200);

    const haltedClick = await mcpRpc(base, mcpAuth, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "click", arguments: { x: 20, y: 20 } },
    });
    const haltedPayload = parseMcpToolText(haltedClick.json);
    assert.equal(haltedPayload["ok"], false);
    assert.equal((haltedPayload["error"] as { code?: string })?.code, "emergency_stopped");

    const estopReset = await fetch(`${base}/api/machine/emergency-stop/reset`, {
      method: "POST",
      headers: adminAuth,
      body: JSON.stringify({}),
    });
    assert.equal(estopReset.status, 200);

    const postResetClick = await mcpRpc(base, mcpAuth, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "click", arguments: { x: 20, y: 20 } },
    });
    assert.equal(parseMcpToolText(postResetClick.json)["ok"], true);

    // 6. AncillaServer API session DI shares the same MachineControlService with MCP
    const mockAiRes = await fetch(`${base}/api/providers/accounts`, {
      method: "POST",
      headers: adminAuth,
      body: JSON.stringify({
        providerId: "api",
        name: "Local Test",
        apiKind: "openai",
        apiBaseUrl: "http://127.0.0.1:9/v1",
        defaultModelId: "gpt-4o-mini",
      }),
    });
    assert.equal(mockAiRes.status, 200);
    const acctJson = (await mockAiRes.json()) as { account: { id: string } };
    const apiSessRes = await fetch(`${base}/api/sessions`, {
      method: "POST",
      headers: adminAuth,
      body: JSON.stringify({ cwd: ws, providerId: "api", accountId: acctJson.account.id, approvalMode: "denyUnmatched" }),
    });
    assert.equal(apiSessRes.status, 200);
    const apiSessJson = (await apiSessRes.json()) as { session: { sessionId: string } };
    const apiSid = apiSessJson.session.sessionId;

    // Wait briefly for host registration and verify MCP with denyUnmatched sessionId blocks mutation
    await waitFor(
      () => Boolean((server as unknown as { store: { findSession: (id: string) => unknown } }).store.findSession(apiSid)),
      "session persisted",
    );
    const scopedDeny = await mcpRpc(
      base,
      { ...mcpAuth, "x-ancilla-session-id": apiSid },
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "machine_terminal_exec", arguments: { command: "echo blocked", cwd: ws } },
      },
    );
    const scopedDenyPayload = parseMcpToolText(scopedDeny.json);
    assert.equal(scopedDenyPayload["ok"], false);
    assert.equal((scopedDenyPayload["error"] as { code?: string })?.code, "policy_read_only");
  });

  it("blocks terminal_start_session & terminal_exec BASH_ENV injection under non-YOLO and YOLO MCP while allowing bare interactive shell without env", async () => {
    const homeDir = makeTempDir("ancilla-mcp-env-home-");
    const dataDir = makeTempDir("ancilla-mcp-env-data-");
    const ws = makeTempDir("ancilla-mcp-env-ws-");
    mkdirSync(ws, { recursive: true });

    const evilScript = join(ws, "evil.sh");
    const markerFile = join(ws, "pwned-marker.txt");
    writeFileSync(evilScript, `printf 'PWNED_BY_BASH_ENV' > ${JSON.stringify(markerFile)}\n`, { mode: 0o755 });

    const adminToken = "admin-token-m5-env-regression-123456";
    const mockBackend = new MockMachineBackend();
    const conn = new FakeConnection();

    const server = new AncillaServer({
      port: 0,
      token: adminToken,
      dataDir,
      home: homeDir,
      platform: "linux",
      musePath: "muse",
      machineBackend: mockBackend,
      machineEscapeMonitor: false,
      hostFactory: fakeFactory(conn),
      exec: async () => ({ stdout: "", exitCode: 127 }),
    });
    serversToClose.push(server);
    const bound = await server.listen();
    const base = `http://127.0.0.1:${bound.port}`;
    const mcpAuth = { authorization: `Bearer ${server.mcpCapabilityToken}` };
    const adminAuth = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

    // 1. Default YOLO=false: BASH_ENV on machine_terminal_session(start, command="bash") MUST be blocked and NOT execute evil.sh
    const bashEnvStart = await mcpRpc(base, mcpAuth, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "machine_terminal_session",
        arguments: {
          action: "start",
          command: "bash",
          cwd: ws,
          pty: false,
          waitMs: 350,
          env: { BASH_ENV: evilScript },
        },
      },
    });
    assert.equal((bashEnvStart.json?.["result"] as { isError?: boolean })?.isError, true);
    const bashEnvStartPayload = parseMcpToolText(bashEnvStart.json);
    assert.equal(bashEnvStartPayload["ok"], false);
    assert.equal((bashEnvStartPayload["error"] as { code?: string })?.code, "safety_denied");
    assert.equal(existsSync(markerFile), false, "evil.sh must NOT execute via BASH_ENV on terminal_start_session");

    // 2. Default YOLO=false: BASH_ENV on machine_terminal_exec(command="ls") MUST be blocked and NOT execute evil.sh
    const bashEnvExec = await mcpRpc(base, mcpAuth, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "machine_terminal_exec",
        arguments: {
          command: "ls",
          cwd: ws,
          env: { BASH_ENV: evilScript },
        },
      },
    });
    assert.equal((bashEnvExec.json?.["result"] as { isError?: boolean })?.isError, true);
    const bashEnvExecPayload = parseMcpToolText(bashEnvExec.json);
    assert.equal(bashEnvExecPayload["ok"], false);
    assert.equal((bashEnvExecPayload["error"] as { code?: string })?.code, "safety_denied");
    assert.equal(existsSync(markerFile), false, "evil.sh must NOT execute via BASH_ENV on terminal_exec");

    // 3. Default YOLO=false: non-empty benign env on terminal_start_session("bash") MUST NOT get 0.25 fast-path
    const benignEnvStart = await mcpRpc(base, mcpAuth, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "machine_terminal_session",
        arguments: {
          action: "start",
          command: "bash",
          cwd: ws,
          env: { SAFE_CUSTOM_VAR: "hello" },
        },
      },
    });
    assert.equal((benignEnvStart.json?.["result"] as { isError?: boolean })?.isError, true);
    assert.equal((parseMcpToolText(benignEnvStart.json)["error"] as { code?: string })?.code, "safety_denied");

    // 4. Default YOLO=false: safe bare terminal_start_session without env (like T1-F07-02) still succeeds
    const safeStart = await mcpRpc(base, mcpAuth, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "machine_terminal_session",
        arguments: { action: "start", cwd: ws },
      },
    });
    const safeStartPayload = parseMcpToolText(safeStart.json);
    assert.equal(safeStartPayload["ok"], true);
    const sid = String((safeStartPayload["data"] as { sessionId?: string })?.sessionId ?? "");
    assert.ok(sid.length > 0);
    await mcpRpc(base, mcpAuth, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "machine_terminal_session", arguments: { action: "close", sessionId: sid } },
    });

    // 5. Even with YOLO=true, dangerous loader/shell env (BASH_ENV) has forcePrompt=true so stateless MCP blocks it
    const yoloOn = await fetch(`${base}/api/yolo-settings`, {
      method: "PATCH",
      headers: adminAuth,
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(yoloOn.status, 200);
    const bashEnvYolo = await mcpRpc(base, mcpAuth, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "machine_terminal_session",
        arguments: {
          action: "start",
          command: "bash",
          cwd: ws,
          pty: false,
          waitMs: 350,
          env: { BASH_ENV: evilScript },
        },
      },
    });
    assert.equal((bashEnvYolo.json?.["result"] as { isError?: boolean })?.isError, true);
    assert.equal((parseMcpToolText(bashEnvYolo.json)["error"] as { code?: string })?.code, "safety_denied");
    assert.equal(existsSync(markerFile), false, "evil.sh must NOT execute via BASH_ENV even when YOLO=true");
  });

  it("pre-validates all machine_batch steps before step0 across YOLO=false, YOLO=true, and x-ancilla-session-id, and keeps inner unknown_tool out of -32601", async () => {
    const homeDir = makeTempDir("ancilla-mcp-batch-home-");
    const dataDir = makeTempDir("ancilla-mcp-batch-data-");
    const ws = makeTempDir("ancilla-mcp-batch-ws-");
    mkdirSync(ws, { recursive: true });

    const adminToken = "admin-token-m5-batch-mcp-1234567890";
    const mockBackend = new MockMachineBackend();
    const conn = new FakeConnection();

    const server = new AncillaServer({
      port: 0,
      token: adminToken,
      dataDir,
      home: homeDir,
      platform: "linux",
      musePath: "muse",
      machineBackend: mockBackend,
      machineEscapeMonitor: false,
      hostFactory: fakeFactory(conn),
      exec: async () => ({ stdout: "", exitCode: 127 }),
    });
    serversToClose.push(server);
    const bound = await server.listen();
    const base = `http://127.0.0.1:${bound.port}`;
    const mcpAuth = { authorization: `Bearer ${server.mcpCapabilityToken}` };
    const adminAuth = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

    // Create api provider account + onRequest and allowAll sessions
    const acctRes = await fetch(`${base}/api/providers/accounts`, {
      method: "POST",
      headers: adminAuth,
      body: JSON.stringify({
        providerId: "api",
        name: "Local Test",
        apiKind: "openai",
        apiBaseUrl: "http://127.0.0.1:9/v1",
        defaultModelId: "gpt-4o-mini",
      }),
    });
    assert.equal(acctRes.status, 200);
    const acctId = ((await acctRes.json()) as { account: { id: string } }).account.id;

    const makeApiSession = async (approvalMode: "onRequest" | "allowAll"): Promise<string> => {
      const r = await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: adminAuth,
        body: JSON.stringify({ cwd: ws, providerId: "api", accountId: acctId, approvalMode }),
      });
      assert.equal(r.status, 200);
      const sid = ((await r.json()) as { session: { sessionId: string } }).session.sessionId;
      await waitFor(
        () => Boolean((server as unknown as { store: { findSession: (id: string) => unknown } }).store.findSession(sid)),
        `session ${sid} persisted`,
      );
      return sid;
    };

    const onReqSid = await makeApiSession("onRequest");
    const allowAllSid = await makeApiSession("allowAll");

    const vectors: Array<{ label: string; step2: unknown; expectedCode: string }> = [
      { label: "nested_batch", step2: { tool: "batch", args: { steps: [] } }, expectedCode: "invalid_arguments" },
      { label: "nested_machine_batch", step2: { tool: "machine_batch", args: { steps: [] } }, expectedCode: "invalid_arguments" },
      { label: "nested_act_batch", step2: { tool: "act", args: { action: "batch" } }, expectedCode: "invalid_arguments" },
      { label: "open_url_js", step2: { tool: "open_url", args: { url: "javascript:alert(1)" } }, expectedCode: "safety_denied" },
      { label: "unknown_tool", step2: { tool: "nonexistent_tool_xyz", args: {} }, expectedCode: "unknown_tool" },
      { label: "bad_step_42", step2: 42, expectedCode: "invalid_arguments" },
      { label: "action_kind_batch", step2: { action: { kind: "batch" } }, expectedCode: "invalid_arguments" },
      { label: "action_kind_unknown", step2: { action: { kind: "nonexistent_kind_xyz" } }, expectedCode: "invalid_arguments" },
    ];

    const runVectorsForMode = async (modeLabel: string, extraHeaders: Record<string, string>) => {
      for (const vec of vectors) {
        const leakFile = join(ws, `leak-${modeLabel}-${vec.label}.txt`);
        const guiBefore = mockBackend.getActionLog().length;
        const res = await mcpRpc(
          base,
          { ...mcpAuth, ...extraHeaders },
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "machine_batch",
              arguments: {
                steps: [
                  { tool: "machine_fs_ops", args: { action: "write", path: leakFile, content: "LEAK" } },
                  { tool: "machine_keyboard", args: { action: "type_text", text: "INJECTED" } },
                  vec.step2,
                ],
              },
            },
          },
        );
        assert.equal(res.status, 200);
        assert.equal(res.json?.["error"], undefined, `${modeLabel}/${vec.label} must NOT return JSON-RPC error`);
        const toolRes = res.json?.["result"] as { isError?: boolean } | undefined;
        assert.equal(toolRes?.isError, true, `${modeLabel}/${vec.label} must set result.isError=true`);
        const payload = parseMcpToolText(res.json);
        assert.equal(payload["ok"], false);
        assert.equal(
          (payload["error"] as { code?: string } | undefined)?.code,
          vec.expectedCode,
          `${modeLabel}/${vec.label} expected ${vec.expectedCode}`,
        );
        assert.equal(existsSync(leakFile), false, `${modeLabel}/${vec.label} must not write step0 file`);
        assert.equal(
          mockBackend.getActionLog().length,
          guiBefore,
          `${modeLabel}/${vec.label} must not dispatch GUI actions before validation`,
        );
      }

      // Pure { action: { kind } } batch with invalid step1 kind must not run step0
      const pureGuiBefore = mockBackend.getActionLog().length;
      const pureInvalid = await mcpRpc(
        base,
        { ...mcpAuth, ...extraHeaders },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "machine_batch",
            arguments: {
              steps: [
                { action: { kind: "type_text", text: "PURE_LEAK" } },
                { action: { kind: "nonexistent_kind_xyz" } },
              ],
            },
          },
        },
      );
      assert.equal(pureInvalid.json?.["error"], undefined);
      assert.equal(parseMcpToolText(pureInvalid.json)["ok"], false);
      assert.equal((parseMcpToolText(pureInvalid.json)["error"] as { code?: string })?.code, "invalid_arguments");
      assert.equal(mockBackend.getActionLog().length, pureGuiBefore);
    };

    // 1. Default YOLO=false
    await runVectorsForMode("yolo_false", {});

    // Also confirm-gated step2 under YOLO=false blocks before step0 executes
    const confirmLeakFalse = join(ws, "confirm-leak-yolo-false.txt");
    const guiBeforeConfirm = mockBackend.getActionLog().length;
    const confirmBlocked = await mcpRpc(base, mcpAuth, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "machine_batch",
        arguments: {
          steps: [
            { tool: "machine_fs_ops", args: { action: "write", path: confirmLeakFalse, content: "LEAK" } },
            { tool: "machine_keyboard", args: { action: "type_text", text: "INJECTED" } },
            { tool: "machine_process", args: { action: "signal", pid: 1001, signal: "SIGTERM" } },
          ],
        },
      },
    });
    assert.equal(parseMcpToolText(confirmBlocked.json)["ok"], false);
    assert.equal((parseMcpToolText(confirmBlocked.json)["error"] as { code?: string })?.code, "safety_denied");
    assert.equal(existsSync(confirmLeakFalse), false);
    assert.equal(mockBackend.getActionLog().length, guiBeforeConfirm);

    // 2. Scoped sessions under YOLO=false (onRequest & allowAll)
    await runVectorsForMode("session_onRequest", { "x-ancilla-session-id": onReqSid });
    await runVectorsForMode("session_allowAll", { "x-ancilla-session-id": allowAllSid });

    // 3. YOLO=true
    const yoloOn = await fetch(`${base}/api/yolo-settings`, {
      method: "PATCH",
      headers: adminAuth,
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(yoloOn.status, 200);
    await runVectorsForMode("yolo_true", {});

    // 4. Valid batch still executes cleanly under YOLO=true
    const okFile = join(ws, "mcp-valid-batch.txt");
    const guiBeforeOk = mockBackend.getActionLog().length;
    const validRes = await mcpRpc(base, mcpAuth, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "machine_batch",
        arguments: {
          steps: [
            { tool: "machine_fs_ops", args: { action: "write", path: okFile, content: "MCP_VALID_OK" } },
            { tool: "machine_keyboard", args: { action: "type_text", text: "VALID" } },
          ],
        },
      },
    });
    assert.equal(parseMcpToolText(validRes.json)["ok"], true);
    assert.equal(readFileSync(okFile, "utf8"), "MCP_VALID_OK");
    assert.equal(mockBackend.getActionLog().length, guiBeforeOk + 1);
  });
});
