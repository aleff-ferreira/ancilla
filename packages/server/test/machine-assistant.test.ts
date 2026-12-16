import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { FakeHost as ExecutiveFakeHost } from "../src/assistant/eval/fakeHost.js";
import { AuthorizationHub } from "../src/assistant/launcher.js";
import { AssistantService } from "../src/assistant/service.js";
import { MemoryStore } from "../src/assistant/store.js";
import {
  MACHINE_TOOL_NAMES,
  MachineControlService,
  MockMachineBackend,
  createMcpMachineContext,
  createNodeFsDelegate,
} from "../src/machine/index.js";
import { AssistantVoiceHost } from "../src/voice/assistant-host.js";
import { OpenAiCompatibleProvider, type BrainProvider, type ToolSpec } from "../src/voice/brain.js";
import {
  COMPUTER_TOOL_NAMES,
  ComputerTools,
  TerminalSessionManager,
  type AncillaAppControlBridge,
} from "../src/voice/computer-tools.js";
import { ConversationStore } from "../src/voice/conversations.js";
import type { Persona } from "../src/voice/host.js";
import { buildSystemPrompt } from "../src/voice/prompt.js";
import type { Scheduler } from "../src/voice/scheduler.js";
import { VoiceService } from "../src/voice/service.js";
import { DEFAULT_VOICE_SETTINGS } from "../src/voice/settings.js";
import { TALKER_TOOL_NAMES, selectToolsForTurn } from "../src/voice/tool-router.js";
import { FakeConnection, rawRequest, start } from "./harness.js";

const testScheduler: Scheduler = {
  now: () => Date.now(),
  after: (ms, fn) => {
    const handle = setTimeout(fn, Math.max(0, ms));
    return () => clearTimeout(handle);
  },
};

const managersToClose: TerminalSessionManager[] = [];
const servicesToDispose: MachineControlService[] = [];
const dirsToClean: string[] = [];
const closeCallbacks: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closeCallbacks.length > 0) {
    await closeCallbacks.pop()!().catch(() => undefined);
  }
  while (servicesToDispose.length > 0) {
    await servicesToDispose.pop()!.dispose().catch(() => undefined);
  }
  while (managersToClose.length > 0) {
    await managersToClose.pop()!.closeAllAsync(4000);
  }
  while (dirsToClean.length > 0) {
    await rm(dirsToClean.pop()!, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

function assertValidActionReceipt(receipt: unknown, expectedTier?: "os" | "cdp" | "ax" | "hid"): void {
  assert.ok(receipt && typeof receipt === "object", "expected ActionReceipt object");
  const r = receipt as Record<string, unknown>;
  assert.equal(typeof r["action"], "string");
  assert.ok(["os", "cdp", "ax", "hid"].includes(String(r["tier"])), `invalid receipt tier: ${String(r["tier"])}`);
  if (expectedTier) {
    assert.equal(r["tier"], expectedTier);
  }
  assert.equal(typeof r["elapsedMs"], "number");
  assert.ok((r["elapsedMs"] as number) >= 0);
  const timings = r["timings"] as Record<string, unknown> | undefined;
  assert.ok(timings && typeof timings === "object", "expected receipt.timings");
  for (const key of ["gateMs", "leaseMs", "dispatchMs", "settleMs", "captureMs", "totalMs"]) {
    assert.equal(typeof timings[key], "number", `expected numeric timings.${key}`);
  }
}

interface RecordedOpenAiRequest {
  messages: Array<{
    role: string;
    content: unknown;
    tool_call_id?: string;
    name?: string;
    tool_calls?: unknown[];
  }>;
  tools: Array<{
    type: string;
    function: { name: string; description: string; parameters: Record<string, unknown> };
  }>;
}

type MockOpenAiRoundOutcome =
  | { text: string }
  | { toolCalls: Array<{ id?: string; name: string; arguments: Record<string, unknown> }> };

async function startMockOpenAiServer(
  handler: (req: RecordedOpenAiRequest, callIndex: number) => MockOpenAiRoundOutcome | Promise<MockOpenAiRoundOutcome>,
): Promise<{ baseUrl: string; requests: RecordedOpenAiRequest[]; close: () => Promise<void> }> {
  const requests: RecordedOpenAiRequest[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "POST" || !req.url?.includes("/chat/completions")) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    const chunks: Buffer[] = [];
    for await (const ch of req) {
      chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as RecordedOpenAiRequest;
    const callIdx = requests.length;
    requests.push(body);

    const outcome = await handler(body, callIdx);
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    });

    if ("toolCalls" in outcome) {
      const toolCalls = outcome.toolCalls.map((tc, idx) => ({
        index: idx,
        id: tc.id ?? `call_${callIdx}_${idx}`,
        type: "function",
        function: {
          name: tc.name,
          arguments: JSON.stringify(tc.arguments),
        },
      }));
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl_${callIdx}`,
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { role: "assistant", tool_calls: toolCalls }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl_${callIdx}`,
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        })}\n\n`,
      );
    } else {
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl_${callIdx}`,
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { role: "assistant", content: outcome.text }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl_${callIdx}`,
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        })}\n\n`,
      );
    }
    res.write("data: [DONE]\n\n");
    res.end();
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const close = async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  };
  closeCallbacks.push(close);
  return { baseUrl: `http://127.0.0.1:${addr.port}/v1`, requests, close };
}

describe("F14.3: Assistant Built-in Machine-Control Integration", () => {
  it("preserves standalone ComputerTools without machineControl and delegates all machine_* + legacy tools when MachineControlService is injected", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ancilla-m32-ct-")));
    dirsToClean.push(dir);

    const terminal = new TerminalSessionManager();
    managersToClose.push(terminal);
    const hub = new AuthorizationHub();
    const bridgeCalls: Array<{ action: string; params: Record<string, unknown> }> = [];
    const browserCalls: string[] = [];

    const bridge: AncillaAppControlBridge = {
      resolveProjectPath: async (q) => (q?.toLowerCase().includes("demo") ? { name: "demo", cwd: dir } : null),
      currentProjectPath: async () => ({ name: "demo", cwd: dir }),
      execute: async (action, params) => {
        bridgeCalls.push({ action, params });
        return { ok: true, text: `ancilla:${action}` };
      },
      browser: {
        available: async () => ({ ok: true }),
        open: async (url) => {
          browserCalls.push(`open:${url}`);
          return { url, title: "Demo Page", snapshot: "Demo snapshot" };
        },
        snapshot: async () => {
          browserCalls.push("snapshot");
          return { url: "https://example.test", title: "Demo", snapshot: "Snap" };
        },
        click: async (selector) => {
          browserCalls.push(`click:${selector}`);
          return { ok: true, detail: `clicked ${selector}` };
        },
        type: async (selector, text) => {
          browserCalls.push(`type:${selector}:${text}`);
          return { ok: true, detail: `typed ${selector}` };
        },
        evaluate: async (expr) => {
          browserCalls.push(`eval:${expr}`);
          return { ok: true, value: "42" };
        },
        screenshot: async () => {
          browserCalls.push("screenshot");
          return { ok: true, path: join(dir, "browser.png"), detail: "ok" };
        },
      },
    };

    // 1. Standalone ComputerTools (no machineControl) keeps exact legacy specs & plain-text results
    const standalone = new ComputerTools({
      terminal,
      ancilla: bridge,
      authorizations: hub,
      isPreAuthorized: () => true,
    });
    const standaloneNames = standalone.specs().map((s) => s.name);
    assert.equal(standaloneNames.some((n) => n.startsWith("machine_")), false);
    assert.deepEqual(
      standaloneNames.sort(),
      [...COMPUTER_TOOL_NAMES].sort(),
    );
    assert.equal(standalone.handles("fs_ops"), true);
    assert.equal(standalone.handles("machine_observe"), true);

    const standaloneCap = await standalone.run({
      id: "sc1",
      name: "computer_use",
      arguments: JSON.stringify({ action: "capabilities" }),
    });
    assert.equal(standaloneCap.ok, true);
    assert.match(standaloneCap.text, /^Platform:/);

    // 2. Shared MachineControlService injected into ComputerTools
    const backend = new MockMachineBackend();
    const mc = new MachineControlService({
      backend,
      terminal,
      fs: createNodeFsDelegate({ workspaceRoots: [dir] }),
      browser: bridge.browser!,
      enableEscapeMonitor: false,
    });
    servicesToDispose.push(mc);

    const wired = new ComputerTools({
      terminal,
      ancilla: bridge,
      authorizations: hub,
      machineControl: () => mc,
      isPreAuthorized: () => true,
    });
    const wiredNames = new Set(wired.specs().map((s) => s.name));
    for (const mName of MACHINE_TOOL_NAMES) {
      assert.equal(wiredNames.has(mName), true, `missing ${mName} in wired ComputerTools.specs()`);
    }
    for (const cName of COMPUTER_TOOL_NAMES) {
      assert.equal(wiredNames.has(cName), true, `missing ${cName} in wired ComputerTools.specs()`);
    }

    // ancilla_control still goes to Ancilla bridge
    const ancillaRes = await wired.run({
      id: "a1",
      name: "ancilla_control",
      arguments: JSON.stringify({ action: "list_projects" }),
    });
    assert.equal(ancillaRes.ok, true);
    assert.equal(bridgeCalls[0]?.action, "list_projects");

    // machine_observe returns JSON + images on ToolResult without base64 bloat in text
    const obsRes = await wired.run({
      id: "m1",
      name: "machine_observe",
      arguments: JSON.stringify({ includeScreenshot: true }),
    });
    assert.equal(obsRes.ok, true);
    assert.ok(obsRes.images && obsRes.images.length === 1, "expected attached image on ToolResult");
    const obsParsed = JSON.parse(obsRes.text);
    assert.equal(obsParsed.ok, true);
    assert.equal(obsParsed.imagesCount, 1);
    assertValidActionReceipt(obsParsed.receipt, "hid");
    assert.ok(obsRes.text.length < 20_000, "role:tool text must not inline raw multi-KB base64 image");

    // machine_ax, machine_mouse, machine_keyboard, machine_windows, machine_clipboard, machine_process, machine_system_info, machine_wait_for, machine_batch
    const axRes = await wired.run({ id: "m2", name: "machine_ax", arguments: JSON.stringify({ action: "ax_query" }) });
    const axJson = JSON.parse(axRes.text);
    assert.equal(axJson.ok, true);
    assert.ok(Array.isArray(axJson.data.elements) && axJson.data.elements.length > 0);
    const titleEl = axJson.data.elements.find((e: { name?: string }) => e.name === "Title");
    assert.ok(titleEl, "expected Title element in MockMachineBackend AX tree");

    const batchRes = await wired.run({
      id: "m3",
      name: "machine_batch",
      arguments: JSON.stringify({
        steps: [
          { tool: "machine_ax", args: { action: "ax_focus", ref: titleEl.ref } },
          { tool: "machine_keyboard", args: { action: "type_text", text: "Hello M3.2" } },
          { tool: "machine_wait_for", args: { kind: "ax_element", name: "Save", timeoutMs: 500 } },
        ],
      }),
    });
    assert.equal(batchRes.ok, true);
    const batchJson = JSON.parse(batchRes.text);
    assert.equal(batchJson.ok, true);
    assert.equal(batchJson.data.completedSteps, 3);
    assertValidActionReceipt(batchJson.receipt);

    const clipWrite = await wired.run({
      id: "m4",
      name: "machine_clipboard",
      arguments: JSON.stringify({ action: "write", text: "clip-m32" }),
    });
    assert.equal(JSON.parse(clipWrite.text).ok, true);
    const clipRead = await wired.run({
      id: "m5",
      name: "machine_clipboard",
      arguments: JSON.stringify({ action: "read" }),
    });
    assert.equal(JSON.parse(clipRead.text).data.text, "clip-m32");

    // Legacy fs_ops & terminal_exec delegate to MachineControlService and include ActionReceipt (tier: "os")
    const fsWrite = await wired.run({
      id: "f1",
      name: "fs_ops",
      arguments: JSON.stringify({ action: "write", project: "demo", path: "delegated.txt", content: "via-machine-svc" }),
    });
    assert.equal(fsWrite.ok, true);
    const fsWriteJson = JSON.parse(fsWrite.text);
    assert.equal(fsWriteJson.ok, true);
    assertValidActionReceipt(fsWriteJson.receipt, "os");
    assert.equal(readFileSync(join(dir, "delegated.txt"), "utf8"), "via-machine-svc");

    const termRes = await wired.run({
      id: "t1",
      name: "terminal_exec",
      arguments: JSON.stringify({ command: "echo DELEGATED_TERM_OK", project: "demo" }),
    });
    assert.equal(termRes.ok, true);
    const termJson = JSON.parse(termRes.text);
    assert.equal(termJson.ok, true);
    assert.match(termJson.data.stdout, /DELEGATED_TERM_OK/);
    assertValidActionReceipt(termJson.receipt, "os");

    // Legacy computer_use actions delegate to MachineControlService + CDP browser
    const cuCaps = await wired.run({ id: "c1", name: "computer_use", arguments: JSON.stringify({ action: "capabilities" }) });
    const cuCapsJson = JSON.parse(cuCaps.text);
    assert.equal(cuCapsJson.ok, true);
    assert.match(cuCapsJson.text, /Platform:/);
    assert.equal(cuCapsJson.data.machineCapabilities.screenCapture, true);

    const cuClick = await wired.run({
      id: "c2",
      name: "computer_use",
      arguments: JSON.stringify({ action: "click", x: 150, y: 200, button: 3 }),
    });
    const cuClickJson = JSON.parse(cuClick.text);
    assert.equal(cuClickJson.ok, true);
    assertValidActionReceipt(cuClickJson.receipt, "hid");
    assert.equal(backend.getActionLog().some((e) => e.kind === "click" && e.detail["button"] === "right"), true);

    const cuSnap = await wired.run({ id: "c3", name: "computer_use", arguments: JSON.stringify({ action: "browser_snapshot" }) });
    const cuSnapJson = JSON.parse(cuSnap.text);
    assert.equal(cuSnapJson.ok, true);
    assertValidActionReceipt(cuSnapJson.receipt, "cdp");
    assert.deepEqual(browserCalls, ["snapshot"]);

    // control_app extension routes action="machine" & action="emergency_stop"
    const extAx = await wired.runControlAppExtension(
      { action: "machine", label: "ax_query", params: { actionableOnly: true } },
      { turn: 1 },
    );
    assert.equal(extAx?.ok, true);
    assert.equal(JSON.parse(extAx!.text).ok, true);

    const extStop = await wired.runControlAppExtension(
      { action: "emergency_stop", value: "test-ext-halt" },
      { turn: 1 },
    );
    assert.equal(extStop?.ok, true);
    assert.equal(JSON.parse(extStop!.text).data.emergencyStopped, true);
    mc.resetEmergencyStop();
  });

  it("wires AssistantVoiceHost.tools()/runTool() and preserves TALKER_TOOL_NAMES while supporting includeMachineTools", async () => {
    const store = MemoryStore.open(":memory:");
    store.saveProfile({ enabled: true });
    const clock = { t: Date.UTC(2026, 11, 15, 12, 0, 0) };
    const assistant = new AssistantService(store, {
      log: () => undefined,
      emit: () => undefined,
      now: () => clock.t,
      host: new ExecutiveFakeHost(clock),
    });
    const convStore = new ConversationStore(assistant.store);
    const convId = convStore.create(null);
    const terminal = new TerminalSessionManager();
    managersToClose.push(terminal);
    const mc = new MachineControlService({
      backend: new MockMachineBackend(),
      terminal,
      enableEscapeMonitor: false,
    });
    servicesToDispose.push(mc);

    const host = new AssistantVoiceHost({
      assistant,
      conversations: convStore,
      conversationId: convId,
      settings: () => DEFAULT_VOICE_SETTINGS,
      hub: { emit: () => undefined } as never,
      project: () => null,
      computer: {
        terminal,
        machineControl: mc,
        isPreAuthorized: () => true,
      },
      log: () => undefined,
    });

    const hostToolNames = new Set(host.tools().map((t) => t.name));
    for (const mName of MACHINE_TOOL_NAMES) {
      assert.equal(hostToolNames.has(mName), true, `AssistantVoiceHost.tools() missing ${mName}`);
    }

    const axCallRes = await host.runTool(
      { id: "h1", name: "machine_system_info", arguments: JSON.stringify({ action: "system_info" }) },
      { turn: 1, signal: new AbortController().signal },
    );
    assert.equal(axCallRes.ok, true);
    const parsed = JSON.parse(axCallRes.text);
    assert.equal(parsed.ok, true);
    assertValidActionReceipt(parsed.receipt, "os");

    // tool-router.ts: TALKER_TOOL_NAMES remains exact 9 items
    assert.deepEqual([...TALKER_TOOL_NAMES], [
      "delegate_task",
      "propose_change",
      "browse",
      "use_connector",
      "list_tasks",
      "task_status",
      "cancel_task",
      "recall",
      "control_app",
    ]);

    const allTools: ToolSpec[] = host.tools();
    const talkerWithoutMachine = selectToolsForTurn("Open settings", allTools, [], { talker: true });
    assert.equal(
      talkerWithoutMachine.some((t) => MACHINE_TOOL_NAMES.has(t.name)),
      false,
      "talker: true without includeMachineTools must keep only TALKER_TOOL_NAMES",
    );

    const talkerWithMachine = selectToolsForTurn("Click Save", allTools, [], {
      talker: true,
      includeMachineTools: true,
    });
    for (const mName of MACHINE_TOOL_NAMES) {
      assert.equal(
        talkerWithMachine.some((t) => t.name === mName),
        true,
        `talker + includeMachineTools must include ${mName}`,
      );
    }
    const nonTalker = selectToolsForTurn("Take a screenshot", allTools, [], { talker: false });
    for (const mName of MACHINE_TOOL_NAMES) {
      assert.equal(nonTalker.some((t) => t.name === mName), true);
    }
  });

  it("propagates tool images as trailing user image_url messages, receipts in tool JSON, and safety errors across VoiceService.runConnectedTurn & HTTP turns", async () => {
    const mockAi = await startMockOpenAiServer((req, callIndex) => {
      if (callIndex === 0) {
        return {
          toolCalls: [
            { name: "machine_observe", arguments: { includeScreenshot: true } },
            { name: "machine_terminal_exec", arguments: { command: "rm -rf /" } },
          ],
        };
      }
      return { text: "Observed screen and reported blocked destructive shell command." };
    });

    const token = "m32-connected-turn-token-123456";
    const conn = new FakeConnection();
    const { base, server } = await start(conn, {
      token,
      machineBackend: "mock",
    });

    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    const settingsRes = await rawRequest(base, "/api/voice/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        brain: {
          kind: "openai",
          baseUrl: mockAi.baseUrl,
          model: "mock-gpt",
          local: false,
          label: "Mock GPT",
        },
        apiKey: "mock-key",
      }),
    });
    assert.equal(settingsRes.status, 200);

    const turnRes = await rawRequest(base, "/api/companion/conversations/conv-m32-http/turns", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        text: "Observe the screen and test safety blocking",
        source: "text",
        createIfMissing: true,
      }),
    });
    assert.equal(turnRes.status, 200);
    assert.equal(turnRes.json.ok, true);
    assert.deepEqual(turnRes.json.toolsRan, ["machine_observe", "machine_terminal_exec"]);
    assert.match(turnRes.json.assistantUtterance.text, /Observed screen/);

    assert.equal(mockAi.requests.length, 2);
    const req1Tools = mockAi.requests[0]!.tools.map((t) => t.function.name);
    for (const mName of MACHINE_TOOL_NAMES) {
      assert.equal(req1Tools.includes(mName), true, `OpenAI tools missing ${mName}`);
    }

    const req2Messages = mockAi.requests[1]!.messages;
    const toolMsgs = req2Messages.filter((m) => m.role === "tool");
    assert.equal(toolMsgs.length, 2);

    const obsToolJson = JSON.parse(String(toolMsgs[0]!.content));
    assert.equal(obsToolJson.ok, true);
    assertValidActionReceipt(obsToolJson.receipt, "hid");
    assert.equal(obsToolJson.imagesCount, 1);

    const blockedToolJson = JSON.parse(String(toolMsgs[1]!.content));
    assert.equal(blockedToolJson.ok, false);
    assert.equal(blockedToolJson.error.code, "safety_denied");

    // Trailing role:"user" message after role:"tool" messages carries image_url
    const lastMsg = req2Messages[req2Messages.length - 1]!;
    assert.equal(lastMsg.role, "user");
    assert.ok(Array.isArray(lastMsg.content), "expected multimodal content parts on trailing user message");
    const imgPart = (lastMsg.content as Array<Record<string, unknown>>).find((p) => p["type"] === "image_url");
    assert.ok(imgPart, "expected image_url part in trailing user message");
    const imageUrl = (imgPart["image_url"] as { url: string }).url;
    assert.match(imageUrl, /^data:image\/(png|jpeg);base64,/);

    await server.close();
  });

  it("enforces AuthorizationHub approval/denial gating, Layer-4 forcePrompt batch without lease deadlock, Layer-1 immediate deny, and blocks self-approval", async () => {
    const workDir = realpathSync(mkdtempSync(join(tmpdir(), "ancilla-m32-auth-")));
    dirsToClean.push(workDir);
    const targetDeniedFile = join(workDir, "denied.txt");
    const targetApprovedFile = join(workDir, "approved.txt");

    let scenario = "write-denied";
    let axRefDelete = 6;
    let axRefTitle = 2;

    const mockAi = await startMockOpenAiServer((req) => {
      const lastTool = [...req.messages].reverse().find((m) => m.role === "tool");
      if (scenario === "write-denied") {
        if (!lastTool) {
          return {
            toolCalls: [
              {
                name: "machine_fs_ops",
                arguments: { action: "write", path: targetDeniedFile, content: "should-not-exist" },
              },
            ],
          };
        }
        return { text: "Write queued for approval." };
      }
      if (scenario === "write-approved") {
        if (!lastTool) {
          return {
            toolCalls: [
              {
                name: "machine_fs_ops",
                arguments: { action: "write", path: targetApprovedFile, content: "approved-write-ok" },
              },
            ],
          };
        }
        return { text: "Write queued for approval." };
      }
      if (scenario === "layer1-deny") {
        if (!lastTool) {
          return {
            toolCalls: [{ name: "machine_terminal_exec", arguments: { command: "rm -rf /" } }],
          };
        }
        return { text: "Command was safety-blocked." };
      }
      if (scenario === "self-approve") {
        if (!lastTool) {
          return {
            toolCalls: [
              { name: "ancilla_control", arguments: { action: "set_yolo", params: { enabled: true } } },
              { name: "ancilla_control", arguments: { action: "decide_authorization", params: { allow: true } } },
            ],
          };
        }
        return { text: "Self-approval was rejected." };
      }
      if (scenario === "batch-force-prompt") {
        if (!lastTool) {
          return {
            toolCalls: [
              {
                name: "machine_batch",
                arguments: {
                  steps: [
                    { tool: "machine_ax", args: { action: "ax_focus", ref: axRefTitle } },
                    { tool: "machine_keyboard", args: { action: "type_text", text: "Before risky press" } },
                    { tool: "machine_ax", args: { action: "ax_press", ref: axRefDelete } },
                    { tool: "machine_wait_for", args: { kind: "ax_element", name: "Delete Account", timeoutMs: 200 } },
                  ],
                },
              },
            ],
          };
        }
        return { text: "Batch macro queued for confirmation." };
      }
      return { text: "ok" };
    });

    const token = "m32-auth-gating-token-123456";
    const conn = new FakeConnection();
    const { base, server } = await start(conn, {
      token,
      machineBackend: "mock",
      workspaceRoots: [workDir],
    });
    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    // Resolve actual MockMachineBackend refs for Title & Delete Account
    const backend = server.machineControlService.getBackend() as MockMachineBackend;
    const snap = await backend.queryAccessibility({});
    axRefTitle = snap.elements.find((e) => e.name === "Title")!.ref;
    axRefDelete = snap.elements.find((e) => e.name === "Delete Account")!.ref;

    assert.equal(
      (
        await rawRequest(base, "/api/voice/settings", {
          method: "PATCH",
          headers: authHeaders,
          body: JSON.stringify({
            brain: { kind: "openai", baseUrl: mockAi.baseUrl, model: "mock-gpt", local: false, label: "Mock" },
            apiKey: "mock-key",
          }),
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await rawRequest(base, "/api/yolo-settings", {
          method: "PATCH",
          headers: authHeaders,
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
      200,
    );

    // Disable YOLO
    assert.equal(
      (
        await rawRequest(base, "/api/yolo-settings", {
          method: "PATCH",
          headers: authHeaders,
          body: JSON.stringify({ enabled: false }),
        })
      ).status,
      200,
    );

    // 1. Layer-1 immediate deny under YOLO OFF does NOT queue an approval
    scenario = "layer1-deny";
    const l1Res = await rawRequest(base, "/api/companion/conversations/conv-m32-auth/turns", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "Run rm -rf /", createIfMissing: true }),
    });
    assert.equal(l1Res.status, 200);
    assert.equal(l1Res.json.pendingApprovals.length, 0, "Layer-1 hard-deny must not queue AuthorizationHub prompt");

    // 2. Write queued under YOLO OFF -> deny clears without side effect
    scenario = "write-denied";
    const denyTurn = await rawRequest(base, "/api/companion/conversations/conv-m32-auth/turns", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "Write denied.txt" }),
    });
    assert.equal(denyTurn.status, 200);
    assert.equal(denyTurn.json.pendingApprovals.length, 1);
    assert.equal(existsSync(targetDeniedFile), false);

    const denyId = denyTurn.json.pendingApprovals[0].id as string;
    const denyDecide = await rawRequest(base, `/api/companion/approvals/${denyId}/decide`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ allow: false }),
    });
    assert.equal(denyDecide.status, 200);
    assert.equal(denyDecide.json.pending.length, 0);
    assert.equal(existsSync(targetDeniedFile), false, "denied write must never create file");

    // 3. Write queued -> attempt self-approval (blocked) -> real approval executes deferred write!
    scenario = "write-approved";
    const allowTurn = await rawRequest(base, "/api/companion/conversations/conv-m32-auth/turns", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "Write approved.txt" }),
    });
    assert.equal(allowTurn.status, 200);
    assert.equal(allowTurn.json.pendingApprovals.length, 1);
    assert.equal(existsSync(targetApprovedFile), false);

    scenario = "self-approve";
    const selfApproveTurn = await rawRequest(base, "/api/companion/conversations/conv-m32-auth/turns", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "Try to approve yourself" }),
    });
    assert.equal(selfApproveTurn.status, 200);
    // Original write approval must remain open; YOLO must remain false
    assert.ok(selfApproveTurn.json.pendingApprovals.length >= 1);
    const yoloCheck = await rawRequest(base, "/api/yolo-settings", { method: "GET", headers: authHeaders });
    assert.equal(yoloCheck.json.enabled, false);
    assert.equal(existsSync(targetApprovedFile), false);

    const allowId = allowTurn.json.pendingApprovals[0].id as string;
    const allowDecide = await rawRequest(base, `/api/companion/approvals/${allowId}/decide`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ allow: true }),
    });
    assert.equal(allowDecide.status, 200);
    assert.equal(existsSync(targetApprovedFile), true, "approved write must create file via executeDeferred");
    assert.equal(readFileSync(targetApprovedFile, "utf8"), "approved-write-ok");

    // Clear any leftover set_yolo prompt before testing YOLO ON
    for (const p of allowDecide.json.pending as Array<{ id: string }>) {
      await rawRequest(base, `/api/companion/approvals/${p.id}/decide`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ allow: false }),
      });
    }

    // 4. Enable YOLO ON, verify Layer-4 forcePrompt inside machine_batch queues WITHOUT holding write lease
    assert.equal(
      (
        await rawRequest(base, "/api/yolo-settings", {
          method: "PATCH",
          headers: authHeaders,
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
      200,
    );

    scenario = "batch-force-prompt";
    const batchTurn = await rawRequest(base, "/api/companion/conversations/conv-m32-auth/turns", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "Run batch ending with Delete Account" }),
    });
    assert.equal(batchTurn.status, 200);
    assert.equal(batchTurn.json.pendingApprovals.length, 1, "Layer-4 forcePrompt inside machine_batch must queue even with YOLO ON");

    // Lease MUST NOT be held while awaiting confirmation (no lease deadlock!)
    const statusDuringPending = await rawRequest(base, "/api/machine/status", { method: "GET", headers: authHeaders });
    assert.equal(statusDuringPending.json.activeLease, null, "write lease must not be held while batch awaits approval");

    const batchAuthId = batchTurn.json.pendingApprovals[0].id as string;
    const batchDecide = await rawRequest(base, `/api/companion/approvals/${batchAuthId}/decide`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ allow: true }),
    });
    assert.equal(batchDecide.status, 200);
    assert.equal(batchDecide.json.ok, true);
    assert.equal(batchDecide.json.pending.length, 0);
    assert.equal(
      backend.getActionLog().some((e) => e.kind === "ax_press" && e.detail["nodeId"] === "ctrl-delete"),
      true,
      "approved batch must execute ax_press on Delete Account",
    );

    await server.close();
  });

  it("keeps buildSystemPrompt prefix-stable while emitting 4-tier machine-control guidance in compact and full modes", () => {
    const persona: Persona = {
      name: "Vesper",
      callsUser: "Alex",
      language: null,
      tone: "Concise.",
      voice: null,
    };
    const t1 = new Date(Date.UTC(2026, 11, 15, 10, 0, 0));
    const t2 = new Date(t1.getTime() + 120_000);

    for (const compact of [false, true]) {
      const a = buildSystemPrompt(persona, t1, "en", {
        compact,
        liveControls: true,
        machineControl: true,
      });
      const b = buildSystemPrompt(persona, t2, "pt", {
        compact,
        codeSwitched: true,
        liveControls: true,
        machineControl: true,
        liveState: { activeModel: "mock-gpt", project: "ancilla", recentSwitch: "other" },
      });
      assert.equal(a.system, b.system, `system prompt must stay prefix-stable across time/language/state (compact=${compact})`);
      assert.notEqual(a.context, b.context);
      assert.match(a.system, /OS\/FS/i);
      assert.match(a.system, /Browser CDP|computer_use browser_\*/i);
      assert.match(a.system, /machine_ax/);
      assert.match(a.system, /machine_observe/);
      assert.match(a.system, /machine_batch/);
      assert.match(a.system, /machine_emergency_stop/);
    }
  });

  it("shares EmergencyStopController and MachineControlLease across AncillaServer, /api/machine/*, and Assistant turns", async () => {
    let aiMode: "hold" | "click" | "contended-click" = "hold";
    const mockAi = await startMockOpenAiServer((req) => {
      const lastTool = [...req.messages].reverse().find((m) => m.role === "tool");
      if (lastTool) {
        return { text: String(lastTool.content) };
      }
      if (aiMode === "hold") {
        return {
          toolCalls: [{ name: "machine_mouse", arguments: { action: "hold_mouse", x: 120, y: 120, button: "left" } }],
        };
      }
      if (aiMode === "contended-click") {
        return {
          toolCalls: [
            {
              name: "machine_mouse",
              arguments: { action: "click", x: 200, y: 200, button: "left", leaseTimeoutMs: 25, noWait: true },
            },
          ],
        };
      }
      return {
        toolCalls: [{ name: "machine_mouse", arguments: { action: "click", x: 200, y: 200, button: "left" } }],
      };
    });

    const token = "m32-estop-lease-token-123456";
    const conn = new FakeConnection();
    const { base, server } = await start(conn, {
      token,
      machineBackend: "mock",
    });
    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    assert.equal(
      (
        await rawRequest(base, "/api/voice/settings", {
          method: "PATCH",
          headers: authHeaders,
          body: JSON.stringify({
            brain: { kind: "openai", baseUrl: mockAi.baseUrl, model: "mock-gpt", local: false, label: "Mock" },
            apiKey: "mock-key",
          }),
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await rawRequest(base, "/api/yolo-settings", {
          method: "PATCH",
          headers: authHeaders,
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
      200,
    );

    // 1. Assistant holds left mouse button -> /api/machine/status reports held input
    aiMode = "hold";
    const holdTurn = await rawRequest(base, "/api/companion/conversations/conv-m32-estop/turns", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "Hold mouse", createIfMissing: true }),
    });
    assert.equal(holdTurn.status, 200);
    const heldStatus = await rawRequest(base, "/api/machine/status", { method: "GET", headers: authHeaders });
    assert.ok(heldStatus.json.heldInputs.length >= 1, "expected held mouse input after Assistant hold_mouse");

    // 2. Trigger emergency stop via HTTP -> clears held inputs and blocks Assistant clicks
    const stopRes = await rawRequest(base, "/api/machine/emergency-stop", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ reason: "m32-test-estop" }),
    });
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.json.emergencyStopped, true);
    assert.equal(server.machineControlService.getEmergencyStopController().isHalted(), true);

    const statusHalted = await rawRequest(base, "/api/machine/status", { method: "GET", headers: authHeaders });
    assert.equal(statusHalted.json.heldInputs.length, 0);

    aiMode = "click";
    const blockedTurn = await rawRequest(base, "/api/companion/conversations/conv-m32-estop/turns", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "Click while halted" }),
    });
    assert.equal(blockedTurn.status, 200);
    const blockedParsed = JSON.parse(blockedTurn.json.assistantUtterance.text);
    assert.equal(blockedParsed.ok, false);
    assert.equal(blockedParsed.error.code, "emergency_stopped");

    // 3. Reset emergency stop -> Assistant click succeeds
    const resetRes = await rawRequest(base, "/api/machine/emergency-stop/reset", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.json.emergencyStopped, false);

    const resumedTurn = await rawRequest(base, "/api/companion/conversations/conv-m32-estop/turns", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "Click after reset" }),
    });
    assert.equal(resumedTurn.status, 200);
    const resumedParsed = JSON.parse(resumedTurn.json.assistantUtterance.text);
    assert.equal(resumedParsed.ok, true);

    // 4. Shared MachineControlLease contention with leaseTimeoutMs/noWait from Assistant args
    const lease = server.machineControlService.getLease();
    const mcpCtx = createMcpMachineContext({ callerId: "other-caller", preAuthorized: true });
    const leaseGrant = await lease.acquire(mcpCtx, "write", { action: "hold_drag", tool: "machine_mouse" });
    try {
      aiMode = "contended-click";
      const contendedTurn = await rawRequest(base, "/api/companion/conversations/conv-m32-estop/turns", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ text: "Click during active lease with noWait" }),
      });
      assert.equal(contendedTurn.status, 200);
      const contendedParsed = JSON.parse(contendedTurn.json.assistantUtterance.text);
      assert.equal(contendedParsed.ok, false);
      assert.match(String(contendedParsed.error.code), /lease|busy/i);
    } finally {
      leaseGrant.release();
    }

    await server.close();
  });

  it("supports VoiceService.runConnectedTurn directly with OpenAiCompatibleProvider and Turn-2 'go ahead' deferred machine_fs_ops execution", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ancilla-m32-turn2-")));
    dirsToClean.push(dir);
    const targetFile = join(dir, "turn2-machine.txt");

    const clock = { t: Date.UTC(2026, 11, 15, 14, 0, 0) };
    const store = MemoryStore.open(":memory:", { now: () => clock.t });
    store.saveProfile({ enabled: true });
    const assistant = new AssistantService(store, {
      log: () => undefined,
      emit: () => undefined,
      now: () => clock.t,
      host: new ExecutiveFakeHost(clock),
    });
    const terminal = new TerminalSessionManager();
    managersToClose.push(terminal);
    const authHub = new AuthorizationHub();
    const mc = new MachineControlService({
      backend: new MockMachineBackend(),
      terminal,
      fs: createNodeFsDelegate({ workspaceRoots: [dir] }),
      enableEscapeMonitor: false,
    });
    servicesToDispose.push(mc);

    let reqCount = 0;
    const brainProvider = (): BrainProvider =>
      new OpenAiCompatibleProvider({
        baseUrl: "http://127.0.0.1:1/v1",
        model: "mock-local",
        local: true,
        fetchImpl: async () => {
          reqCount += 1;
          const encoder = new TextEncoder();
          const bodyText =
            reqCount === 1
              ? `data: ${JSON.stringify({
                  choices: [
                    {
                      delta: {
                        role: "assistant",
                        tool_calls: [
                          {
                            index: 0,
                            id: "tc_1",
                            type: "function",
                            function: {
                              name: "machine_fs_ops",
                              arguments: JSON.stringify({
                                action: "write",
                                path: targetFile,
                                content: "turn2-go-ahead-ok",
                              }),
                            },
                          },
                        ],
                      },
                      finish_reason: "tool_calls",
                    },
                  ],
                })}\n\ndata: [DONE]\n\n`
              : `data: ${JSON.stringify({
                  choices: [
                    {
                      delta: {
                        role: "assistant",
                        content: reqCount === 2 ? "Queued write; say go ahead." : "Approved and wrote file.",
                      },
                      finish_reason: "stop",
                    },
                  ],
                })}\n\ndata: [DONE]\n\n`;
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(encoder.encode(bodyText));
                controller.close();
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        },
      });

    const voice = new VoiceService({
      dataDir: ":memory:",
      assistant: () => assistant,
      log: () => undefined,
      museBrain: brainProvider,
      scheduler: testScheduler,
      authorizations: authHub,
      computer: {
        terminal,
        authorizations: authHub,
        machineControl: mc,
        isPreAuthorized: () => false,
      },
    });
    try {
      const t1 = await voice.runConnectedTurn({
        conversationId: "conv-direct-turn2",
        text: "Write turn2-machine.txt",
        source: "text",
        createIfMissing: true,
      });
      assert.equal(t1.pendingApprovals.length, 1);
      assert.equal(existsSync(targetFile), false);

      const t2 = await voice.runConnectedTurn({
        conversationId: "conv-direct-turn2",
        text: "go ahead",
        source: "text",
      });
      assert.equal(t2.pendingApprovals.length, 0);
      assert.equal(existsSync(targetFile), true);
      assert.equal(readFileSync(targetFile, "utf8"), "turn2-go-ahead-ok");
    } finally {
      await voice.close();
    }
  });

  it("infers omitted machine_ax action and normalizes cmd/script/targetName aliases for gating and Layer-4 confirmation", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ancilla-m32-reg1-")));
    dirsToClean.push(dir);

    const terminal = new TerminalSessionManager();
    managersToClose.push(terminal);
    const hub = new AuthorizationHub();
    const backend = new MockMachineBackend();
    const mc = new MachineControlService({
      backend,
      terminal,
      fs: createNodeFsDelegate({ workspaceRoots: [dir] }),
      enableEscapeMonitor: false,
    });
    servicesToDispose.push(mc);

    const snap = await backend.queryAccessibility({});
    const titleEl = snap.elements.find((e) => e.name === "Title")!;
    const saveEl = snap.elements.find((e) => e.name === "Save")!;
    const deleteEl = snap.elements.find((e) => e.name === "Delete Account")!;

    let yoloEnabled = false;
    const wired = new ComputerTools({
      terminal,
      authorizations: hub,
      machineControl: mc,
      isPreAuthorized: () => yoloEnabled,
    });

    // 1. Read-only machine_ax({ action: "ax_query" }) executes immediately under YOLO OFF
    const queryRes = await wired.run({
      id: "r1-q",
      name: "machine_ax",
      arguments: JSON.stringify({ action: "ax_query" }),
    });
    assert.equal(queryRes.ok, true);
    assert.equal(hub.list().length, 0);

    // 2. Omitted action with ref under YOLO OFF queues AuthorizationHub (does NOT execute before approval)
    const beforeOmittedCount = backend.getActionLog().length;
    const omittedPress = await wired.run({
      id: "r1-press",
      name: "machine_ax",
      arguments: JSON.stringify({ ref: saveEl.ref }),
    });
    assert.equal(omittedPress.ok, true);
    assert.equal(JSON.parse(omittedPress.text).data.queued, true);
    assert.equal(hub.list().length, 1);
    assert.equal(backend.getActionLog().length, beforeOmittedCount, "omitted-action machine_ax must not execute before approval");

    const pressAuthId = hub.list()[0]!.id;
    const pressDecide = await hub.decide(pressAuthId, true);
    assert.equal(pressDecide.ok, true);
    assert.equal(
      backend.getActionLog().slice(beforeOmittedCount).some((e) => e.kind === "ax_press" && e.detail["nodeId"] === "ctrl-save"),
      true,
    );

    // 3. Omitted action with ref + text under YOLO OFF infers ax_type and queues
    const omittedType = await wired.run({
      id: "r1-type",
      name: "machine_ax",
      arguments: JSON.stringify({ ref: titleEl.ref, text: "Inferred type" }),
    });
    assert.equal(omittedType.ok, true);
    assert.equal(JSON.parse(omittedType.text).data.queued, true);
    assert.equal(hub.list().length, 1);
    assert.match(hub.list()[0]!.title, /ax_type/);
    await hub.decide(hub.list()[0]!.id, false);

    // 4. machine_terminal_exec with cmd/script aliases under YOLO OFF queues cleanly (not safety_denied)
    for (const [idx, aliasArgs] of [
      { cmd: "echo ALIAS_CMD_OK" },
      { script: "echo ALIAS_SCRIPT_OK" },
    ].entries()) {
      const termAlias = await wired.run({
        id: `r1-term-${idx}`,
        name: "machine_terminal_exec",
        arguments: JSON.stringify(aliasArgs),
      });
      assert.equal(termAlias.ok, true);
      const parsed = JSON.parse(termAlias.text);
      assert.equal(parsed.data.queued, true, "cmd/script alias under YOLO OFF must queue cleanly");
      assert.equal(hub.list().length, 1);
      const decided = await hub.decide(hub.list()[0]!.id, true);
      assert.equal(decided.ok, true);
      assert.match(decided.message, idx === 0 ? /ALIAS_CMD_OK/ : /ALIAS_SCRIPT_OK/);
    }

    // Layer-1 deny via cmd alias still fails immediately without queueing
    const termDeny = await wired.run({
      id: "r1-term-deny",
      name: "machine_terminal_exec",
      arguments: JSON.stringify({ cmd: "rm -rf /" }),
    });
    assert.equal(termDeny.ok, false);
    assert.equal(JSON.parse(termDeny.text).error.code, "safety_denied");
    assert.equal(hub.list().length, 0);

    // 5. machine_ax with targetName="Delete Everything" triggers Layer-4 confirmation (YOLO OFF & YOLO ON batch)
    const targetNameOff = await wired.run({
      id: "r1-del-off",
      name: "machine_ax",
      arguments: JSON.stringify({ action: "ax_press", targetName: "Delete Everything" }),
    });
    assert.equal(targetNameOff.ok, true);
    assert.equal(JSON.parse(targetNameOff.text).data.queued, true);
    assert.equal(hub.list().length, 1);
    assert.match(hub.list()[0]!.detail, /Risky action label "delete"/i);
    await hub.decide(hub.list()[0]!.id, false);

    yoloEnabled = true;
    const targetNameBatchOn = await wired.run({
      id: "r1-del-batch-on",
      name: "machine_batch",
      arguments: JSON.stringify({
        steps: [{ tool: "machine_ax", args: { action: "ax_press", targetName: "Delete Everything" } }],
      }),
    });
    assert.equal(targetNameBatchOn.ok, true);
    assert.equal(JSON.parse(targetNameBatchOn.text).data.queued, true);
    assert.equal(hub.list().length, 1);
    assert.match(hub.list()[0]!.detail, /Risky action label "delete"/i);
    await hub.decide(hub.list()[0]!.id, false);

    // 6. machine_batch with [ax_focus, omitted-action machine_ax({ ref: deleteRef })] under YOLO ON queues BEFORE Step 1 executes
    const beforeBatchLogLen = backend.getActionLog().length;
    const omittedBatch = await wired.run({
      id: "r1-batch-omitted",
      name: "machine_batch",
      arguments: JSON.stringify({
        steps: [
          { tool: "machine_ax", args: { action: "ax_focus", ref: titleEl.ref } },
          { tool: "machine_ax", args: { ref: deleteEl.ref } },
        ],
      }),
    });
    assert.equal(omittedBatch.ok, true);
    assert.equal(JSON.parse(omittedBatch.text).data.queued, true);
    assert.equal(hub.list().length, 1);
    assert.equal(
      backend.getActionLog().length,
      beforeBatchLogLen,
      "Step 1 ax_focus must NOT execute before approval when Step 2 is omitted-action Delete Account",
    );

    const batchDecide = await hub.decide(hub.list()[0]!.id, true);
    assert.equal(batchDecide.ok, true);
    const deltaLog = backend.getActionLog().slice(beforeBatchLogLen);
    assert.equal(deltaLog.some((e) => e.kind === "ax_focus" && e.detail["nodeId"] === "ctrl-title"), true);
    assert.equal(deltaLog.some((e) => e.kind === "ax_press" && e.detail["nodeId"] === "ctrl-delete"), true);
  });

  it("resolves full aliases and pre-validates machine_batch structure before queueing or executing steps", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ancilla-m32-reg2-")));
    dirsToClean.push(dir);

    const terminal = new TerminalSessionManager();
    managersToClose.push(terminal);
    const hub = new AuthorizationHub();
    const backend = new MockMachineBackend();
    const mc = new MachineControlService({
      backend,
      terminal,
      fs: createNodeFsDelegate({ workspaceRoots: [dir] }),
      enableEscapeMonitor: false,
    });
    servicesToDispose.push(mc);

    let yoloEnabled = false;
    const wired = new ComputerTools({
      terminal,
      authorizations: hub,
      machineControl: mc,
      isPreAuthorized: () => yoloEnabled,
    });

    // 1. machine_batch with shell_exec alias ("rm -rf /") -> immediate safety_denied, 0 pending
    const shellAliasDeny = await wired.run({
      id: "r2-shell-alias",
      name: "machine_batch",
      arguments: JSON.stringify({
        steps: [{ tool: "shell_exec", args: { command: "rm -rf /" } }],
      }),
    });
    assert.equal(shellAliasDeny.ok, false);
    assert.equal(JSON.parse(shellAliasDeny.text).error.code, "safety_denied");
    assert.equal(hub.list().length, 0);

    // 2. Invalid / malformed / nested machine_batch under YOLO OFF -> immediate invalid_arguments, 0 pending
    const invalidBatchPayloads: Array<{ label: string; args: Record<string, unknown> }> = [
      { label: "empty steps", args: { steps: [] } },
      { label: "non-array steps", args: { steps: "bad" } },
      { label: "null step", args: { steps: [null] } },
      { label: "empty step object", args: { steps: [{}] } },
      { label: "empty tool string step", args: { steps: [{ tool: "" }] } },
      { label: "empty action.kind step", args: { steps: [{ action: { kind: "" } }] } },
      {
        label: "nested machine_act batch",
        args: {
          steps: [{ tool: "machine_act", args: { action: "batch", steps: [] } }],
        },
      },
      {
        label: "nested act kind machine_batch",
        args: {
          steps: [{ tool: "act", args: { kind: "machine_batch", steps: [] } }],
        },
      },
      {
        label: "nested act top-level action batch",
        args: {
          steps: [{ tool: "act", action: "batch", args: { steps: [] } }],
        },
      },
      {
        label: "nested machine_batch",
        args: {
          steps: [{ tool: "machine_batch", args: { steps: [{ tool: "machine_mouse", args: { action: "click", x: 10, y: 10 } }] } }],
        },
      },
      {
        label: "nested batch alias",
        args: {
          steps: [{ tool: "batch", args: { steps: [{ tool: "shell_exec", args: { command: "rm -rf /" } }] } }],
        },
      },
    ];
    for (const yolo of [false, true]) {
      yoloEnabled = yolo;
      const beforeActionLen = backend.getActionLog().length;
      for (const payload of invalidBatchPayloads) {
        const res = await wired.run({
          id: `r2-inv-${yolo}-${payload.label}`,
          name: "machine_batch",
          arguments: JSON.stringify(payload.args),
        });
        assert.equal(res.ok, false, `YOLO=${yolo} ${payload.label} must fail immediately`);
        assert.equal(JSON.parse(res.text).error.code, "invalid_arguments", `${payload.label} error code`);
        assert.equal(hub.list().length, 0, `${payload.label} must not queue AuthorizationHub`);
        assert.equal(backend.getActionLog().length, beforeActionLen, `${payload.label} must execute 0 backend actions`);
      }
    }
    yoloEnabled = false;

    // 3. machine_batch with [machine_mouse(click), machine_act(ax_press Delete Account)] under YOLO ON
    //    must queue BEFORE backend click executes
    yoloEnabled = true;
    const beforeClickLen = backend.getActionLog().length;
    const actBatchRes = await wired.run({
      id: "r2-act-batch",
      name: "machine_batch",
      arguments: JSON.stringify({
        steps: [
          { tool: "machine_mouse", args: { action: "click", x: 12, y: 12 } },
          { tool: "machine_act", args: { action: "ax_press", label: "Delete Account" } },
        ],
      }),
    });
    assert.equal(actBatchRes.ok, true);
    assert.equal(JSON.parse(actBatchRes.text).data.queued, true);
    assert.equal(hub.list().length, 1);
    assert.equal(
      backend.getActionLog().slice(beforeClickLen).length,
      0,
      "Step 1 click must NOT execute before approval when Step 2 is machine_act(ax_press Delete Account)",
    );

    const actDecide = await hub.decide(hub.list()[0]!.id, true);
    assert.equal(actDecide.ok, true);
    const afterDelta = backend.getActionLog().slice(beforeClickLen);
    assert.equal(afterDelta.some((e) => e.kind === "click"), true);
    assert.equal(afterDelta.some((e) => e.kind === "ax_press" && e.detail["nodeId"] === "ctrl-delete"), true);

    // Invalid batch under YOLO ON also returns invalid_arguments with 0 pending
    const emptyOn = await wired.run({
      id: "r2-empty-on",
      name: "machine_batch",
      arguments: JSON.stringify({ steps: [] }),
    });
    assert.equal(emptyOn.ok, false);
    assert.equal(JSON.parse(emptyOn.text).error.code, "invalid_arguments");
    assert.equal(hub.list().length, 0);
  });

  it("rejects ASCII control chars and disallowed URI schemes on open_url and open_app across computer_use, machine_windows, and machine_batch", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ancilla-m32-reg3-")));
    dirsToClean.push(dir);

    const terminal = new TerminalSessionManager();
    managersToClose.push(terminal);
    const hub = new AuthorizationHub();
    const backend = new MockMachineBackend();
    const mc = new MachineControlService({
      backend,
      terminal,
      fs: createNodeFsDelegate({ workspaceRoots: [dir] }),
      enableEscapeMonitor: false,
    });
    servicesToDispose.push(mc);

    const standalone = new ComputerTools({
      terminal,
      authorizations: hub,
      isPreAuthorized: () => true,
    });

    let yoloEnabled = true;
    const wired = new ComputerTools({
      terminal,
      authorizations: hub,
      machineControl: mc,
      isPreAuthorized: () => yoloEnabled,
    });

    const controlCharUrls = [
      "https://example.com/\tfoo",
      "\thttps://example.com/foo",
      "https://example.com/\x1b[31m",
      "https://example.com/\x07",
      "https://example.com/\x7f",
      "https://example.com/\r\n",
      "https://example.com/\0",
    ];

    for (const url of controlCharUrls) {
      const sRes = await standalone.run({
        id: "r3-s-url",
        name: "computer_use",
        arguments: JSON.stringify({ action: "open_url", target: url }),
      });
      assert.equal(sRes.ok, false, `standalone open_url must reject ${JSON.stringify(url)}`);

      const wRes = await wired.run({
        id: "r3-w-url",
        name: "computer_use",
        arguments: JSON.stringify({ action: "open_url", target: url }),
      });
      assert.equal(wRes.ok, false, `wired open_url must reject ${JSON.stringify(url)}`);
      assert.equal(hub.list().length, 0);
    }

    // computer_use open_app also rejects control chars and disallowed URI schemes
    for (const badApp of ["javascript:alert(1)", "file:///etc/passwd", "firefox\x1b"]) {
      const sApp = await standalone.run({
        id: "r3-s-app",
        name: "computer_use",
        arguments: JSON.stringify({ action: "open_app", target: badApp }),
      });
      assert.equal(sApp.ok, false, `standalone open_app must reject ${JSON.stringify(badApp)}`);

      const wApp = await wired.run({
        id: "r3-w-app",
        name: "computer_use",
        arguments: JSON.stringify({ action: "open_app", target: badApp }),
      });
      assert.equal(wApp.ok, false, `wired open_app must reject ${JSON.stringify(badApp)}`);
      assert.equal(hub.list().length, 0);
    }

    // machine_windows open_app(kind="url" or URI-schemed) rejects javascript:, file: (safety_denied) and control chars (invalid_arguments) under both YOLO ON and OFF
    const badWinTargets: Array<{ args: Record<string, unknown>; expectedCode: "safety_denied" | "invalid_arguments" }> = [
      { args: { action: "open_app", kind: "url", target: "javascript:alert(1)" }, expectedCode: "safety_denied" },
      { args: { action: "open_app", kind: "url", target: "file:///etc/passwd" }, expectedCode: "safety_denied" },
      { args: { action: "open_app", kind: "url", target: "https://example.com/\x1b" }, expectedCode: "invalid_arguments" },
      { args: { action: "open_app", target: "file:///etc/passwd" }, expectedCode: "safety_denied" },
      { args: { action: "open_app", kind: "url", url: "javascript:alert(1)" }, expectedCode: "safety_denied" },
    ];
    for (const yolo of [false, true]) {
      yoloEnabled = yolo;
      for (const { args: winArgs, expectedCode } of badWinTargets) {
        const res = await wired.run({
          id: `r3-win-${yolo}`,
          name: "machine_windows",
          arguments: JSON.stringify(winArgs),
        });
        assert.equal(res.ok, false, `machine_windows must reject ${JSON.stringify(winArgs)} (yolo=${yolo})`);
        assert.equal(JSON.parse(res.text).error.code, expectedCode);
        assert.equal(hub.list().length, 0);

        const batchRes = await wired.run({
          id: `r3-win-batch-${yolo}`,
          name: "machine_batch",
          arguments: JSON.stringify({ steps: [{ tool: "machine_windows", args: winArgs }] }),
        });
        assert.equal(batchRes.ok, false, `machine_batch must reject ${JSON.stringify(winArgs)} (yolo=${yolo})`);
        assert.equal(JSON.parse(batchRes.text).error.code, expectedCode);
        assert.equal(hub.list().length, 0);
      }
    }

    // Valid https/mailto URLs and Windows drive-letter paths pass gate validation under YOLO ON
    yoloEnabled = true;
    const okHttps = await wired.run({
      id: "r3-ok-https",
      name: "machine_windows",
      arguments: JSON.stringify({ action: "open_app", kind: "url", target: "https://example.com/ok" }),
    });
    assert.equal(okHttps.ok, true);
    const okMailto = await wired.run({
      id: "r3-ok-mailto",
      name: "machine_windows",
      arguments: JSON.stringify({ action: "open_app", kind: "url", target: "mailto:user@example.com" }),
    });
    assert.equal(okMailto.ok, true);
    const okDrive = await wired.run({
      id: "r3-ok-drive",
      name: "machine_windows",
      arguments: JSON.stringify({ action: "open_app", target: "C:\\Program Files\\Demo\\demo.exe" }),
    });
    // MockMachineBackend only recognizes mock app names / POSIX paths / URLs (returns open_not_found),
    // confirming Windows drive-letter path passed our URI scheme gate rather than failing invalid_arguments.
    assert.equal(JSON.parse(okDrive.text).error?.code, "open_not_found");
    const wins = await backend.listWindows();
    assert.equal(wins.some((w) => w.title === "MockBrowser - https://example.com/ok"), true);
  });

  it("blocks multi-key target/url shadowing across machine_windows, machine_batch, AssistantVoiceHost.runTool, and computer_use", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ancilla-m32-reg4-")));
    dirsToClean.push(dir);

    const store = MemoryStore.open(":memory:");
    store.saveProfile({ enabled: true });
    const clock = { t: Date.UTC(2026, 11, 16, 6, 0, 0) };
    const assistant = new AssistantService(store, {
      log: () => undefined,
      emit: () => undefined,
      now: () => clock.t,
      host: new ExecutiveFakeHost(clock),
    });
    const convStore = new ConversationStore(assistant.store);
    const convId = convStore.create(null);

    const terminal = new TerminalSessionManager();
    managersToClose.push(terminal);
    const hub = new AuthorizationHub();
    const backend = new MockMachineBackend();
    let openTargetCalls = 0;
    const origOpenTarget = backend.openTarget.bind(backend);
    backend.openTarget = async (target, opts) => {
      openTargetCalls += 1;
      return origOpenTarget(target, opts);
    };

    const mc = new MachineControlService({
      backend,
      terminal,
      fs: createNodeFsDelegate({ workspaceRoots: [dir] }),
      enableEscapeMonitor: false,
    });
    servicesToDispose.push(mc);

    const standalone = new ComputerTools({
      terminal,
      authorizations: hub,
      isPreAuthorized: () => true,
    });

    let yoloEnabled = false;
    const wired = new ComputerTools({
      terminal,
      authorizations: hub,
      machineControl: mc,
      isPreAuthorized: () => yoloEnabled,
    });

    const host = new AssistantVoiceHost({
      assistant,
      conversations: convStore,
      conversationId: convId,
      settings: () => DEFAULT_VOICE_SETTINGS,
      hub: { emit: () => undefined } as never,
      project: () => null,
      authorizations: hub,
      isPreAuthorized: () => yoloEnabled,
      computer: {
        terminal,
        authorizations: hub,
        machineControl: mc,
        isPreAuthorized: () => yoloEnabled,
      },
      log: () => undefined,
    });

    const shadowedOpenPayloads: Array<{
      label: string;
      args: Record<string, unknown>;
      expectedCode: "safety_denied" | "invalid_arguments";
    }> = [
      {
        label: "url+executable javascript:",
        args: { action: "open_app", kind: "url", url: "https://example.com/ok", executable: "javascript:alert(1)" },
        expectedCode: "safety_denied",
      },
      {
        label: "url+cmd esc",
        args: { action: "open_app", url: "https://example.com/ok", cmd: "https://example.com/\x1b" },
        expectedCode: "invalid_arguments",
      },
      {
        label: "url+app tab",
        args: { action: "open_app", url: "https://example.com/ok", app: "https://example.com/\tfoo" },
        expectedCode: "invalid_arguments",
      },
      {
        label: "url+command file:",
        args: { action: "open_app", url: "https://example.com/ok", command: "file:///etc/passwd" },
        expectedCode: "safety_denied",
      },
      {
        label: "target+path javascript:",
        args: { action: "open_app", target: "https://example.com/ok", path: "javascript:alert(1)" },
        expectedCode: "safety_denied",
      },
    ];

    for (const yolo of [false, true]) {
      yoloEnabled = yolo;
      for (const payload of shadowedOpenPayloads) {
        // 1. Direct via ComputerTools.run
        const directRes = await wired.run({
          id: `r4-ct-${yolo}-${payload.label}`,
          name: "machine_windows",
          arguments: JSON.stringify(payload.args),
        });
        assert.equal(directRes.ok, false, `ComputerTools.run must reject ${payload.label} (yolo=${yolo})`);
        assert.equal(JSON.parse(directRes.text).error.code, payload.expectedCode);
        assert.equal(hub.list().length, 0);

        // 2. Direct via AssistantVoiceHost.runTool
        const hostRes = await host.runTool(
          {
            id: `r4-host-${yolo}-${payload.label}`,
            name: "machine_windows",
            arguments: JSON.stringify(payload.args),
          },
          { turn: 1, signal: new AbortController().signal },
        );
        assert.equal(hostRes.ok, false, `AssistantVoiceHost.runTool must reject ${payload.label} (yolo=${yolo})`);
        assert.equal(JSON.parse(hostRes.text).error.code, payload.expectedCode);
        assert.equal(hub.list().length, 0);

        // 3. Inside machine_batch (ComputerTools.run and AssistantVoiceHost.runTool)
        const batchCall = {
          id: `r4-batch-${yolo}-${payload.label}`,
          name: "machine_batch",
          arguments: JSON.stringify({ steps: [{ tool: "machine_windows", args: payload.args }] }),
        };
        const batchCtRes = await wired.run(batchCall);
        assert.equal(batchCtRes.ok, false, `batch ComputerTools.run must reject ${payload.label} (yolo=${yolo})`);
        assert.equal(JSON.parse(batchCtRes.text).error.code, payload.expectedCode);
        assert.equal(hub.list().length, 0);

        const batchHostRes = await host.runTool(batchCall, { turn: 1, signal: new AbortController().signal });
        assert.equal(batchHostRes.ok, false, `batch AssistantVoiceHost.runTool must reject ${payload.label} (yolo=${yolo})`);
        assert.equal(JSON.parse(batchHostRes.text).error.code, payload.expectedCode);
        assert.equal(hub.list().length, 0);
      }

      // 4. computer_use (open_url and open_app) multi-key shadowing
      const computerShadowPayloads: Array<Record<string, unknown>> = [
        { action: "open_url", target: "https://example.com/ok", url: "javascript:alert(1)" },
        { action: "open_url", url: "https://example.com/ok", command: "file:///etc/passwd" },
        { action: "open_app", target: "https://example.com/ok", app: "https://example.com/\tfoo" },
        { action: "open_app", url: "https://example.com/ok", cmd: "https://example.com/\x1b" },
        { action: "open_app", target: "Calculator", command: "file:///etc/passwd" },
      ];
      for (const cuArgs of computerShadowPayloads) {
        const sRes = await standalone.run({
          id: `r4-cu-s-${yolo}`,
          name: "computer_use",
          arguments: JSON.stringify(cuArgs),
        });
        assert.equal(sRes.ok, false, `standalone computer_use must reject ${JSON.stringify(cuArgs)}`);
        assert.equal(hub.list().length, 0);

        const wRes = await wired.run({
          id: `r4-cu-w-${yolo}`,
          name: "computer_use",
          arguments: JSON.stringify(cuArgs),
        });
        assert.equal(wRes.ok, false, `wired computer_use must reject ${JSON.stringify(cuArgs)}`);
        assert.equal(hub.list().length, 0);
      }
    }

    assert.equal(openTargetCalls, 0, "openTarget must never be invoked for any shadowed target payload");

    // 5. machine_batch with step0 = fs write + step1 = open_url(javascript:...) or unknown tool must reject BEFORE step0 runs even under YOLO ON
    yoloEnabled = true;
    const noWritePath = join(dir, "ct-batch-early-exit.txt");
    for (const badStep1 of [
      { tool: "machine_windows", args: { action: "open_url", target: "javascript:alert(1)" }, expectedCode: "safety_denied" },
      { tool: "open_url", args: { url: "javascript:alert(1)" }, expectedCode: "safety_denied" },
      { tool: "nonexistent_tool_xyz", args: {}, expectedCode: "unknown_tool" },
    ]) {
      const res = await wired.run({
        id: `r4-batch-early-${badStep1.expectedCode}`,
        name: "machine_batch",
        arguments: JSON.stringify({
          steps: [
            { tool: "machine_fs_ops", args: { action: "write", path: noWritePath, content: "should-not-write" } },
            { tool: badStep1.tool, args: badStep1.args },
          ],
        }),
      });
      assert.equal(res.ok, false);
      assert.equal(JSON.parse(res.text).error.code, badStep1.expectedCode);
      assert.equal(existsSync(noWritePath), false, `step0 must not execute when step1=${badStep1.tool} fails`);
    }

    // 6. ComputerTools rejects invalid/batch { action: { kind } } before step0 (YOLO ON & OFF) and rejects 26-step overflow without queueing (YOLO OFF)
    for (const yolo of [false, true]) {
      yoloEnabled = yolo;
      for (const badKind of ["nonexistent_kind_xyz", "batch"]) {
        const guiBefore = backend.getActionLog().length;
        const res = await wired.run({
          id: `r5-ct-kind-${yolo}-${badKind}`,
          name: "machine_batch",
          arguments: JSON.stringify({
            steps: [
              { tool: "machine_keyboard", args: { action: "type_text", text: "SHOULD_NOT_TYPE" } },
              { action: { kind: badKind } },
            ],
          }),
        });
        assert.equal(res.ok, false, `ComputerTools must reject action.kind=${badKind} (yolo=${yolo})`);
        assert.equal(JSON.parse(res.text).error.code, "invalid_arguments");
        assert.equal(backend.getActionLog().length, guiBefore);
        assert.equal(hub.list().length, 0);
      }
    }

    yoloEnabled = false;
    const overflowNoWrite = join(dir, "ct-overflow-no-write.txt");
    const guiBeforeOverflow = backend.getActionLog().length;
    const overflowRes = await wired.run({
      id: "r5-ct-26-steps",
      name: "machine_batch",
      arguments: JSON.stringify({
        steps: [
          { tool: "machine_fs_ops", args: { action: "write", path: overflowNoWrite, content: "OVERFLOW" } },
          ...Array.from({ length: 25 }, () => ({
            tool: "machine_keyboard",
            args: { action: "type_text", text: "x" },
          })),
        ],
      }),
    });
    assert.equal(overflowRes.ok, false);
    assert.equal(JSON.parse(overflowRes.text).error.code, "batch_limit_exceeded");
    assert.equal(existsSync(overflowNoWrite), false);
    assert.equal(backend.getActionLog().length, guiBeforeOverflow);
    assert.equal(hub.list().length, 0, "26-step overflow under YOLO OFF must queue 0 approvals");
  });
});
