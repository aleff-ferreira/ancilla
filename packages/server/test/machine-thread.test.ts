import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { createMcpMachineContext } from "../src/machine/policy.js";
import {
  MACHINE_TOOL_NAMES,
  MachineControlService,
  MockMachineBackend,
  createNodeFsDelegate,
  executeMachineTool,
} from "../src/machine/index.js";
import { ApiAgentHost } from "../src/providers/apiAgentHost.js";
import { WORKSPACE_IMAGES_PREFIX } from "../src/providers/localHarness.js";
import { type BrainEvent, type BrainProvider, type BrainRequest, type ChatMessage, type ToolSpec } from "../src/voice/brain.js";
import { TerminalSessionManager } from "../src/voice/computer-tools.js";
import { waitFor } from "./harness.js";

const hostsToClose: ApiAgentHost[] = [];
const servicesToDispose: MachineControlService[] = [];
const managersToClose: TerminalSessionManager[] = [];
const dirsToClean: string[] = [];

afterEach(async () => {
  while (hostsToClose.length > 0) {
    await hostsToClose.pop()!.close().catch(() => undefined);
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

function makeTempWorkspace(prefix = "ancilla-m33-thread-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirsToClean.push(dir);
  return dir;
}

function makeTestService(workspaceRoot?: string): {
  service: MachineControlService;
  backend: MockMachineBackend;
  terminal: TerminalSessionManager;
} {
  const backend = new MockMachineBackend();
  const terminal = new TerminalSessionManager();
  managersToClose.push(terminal);
  const service = new MachineControlService({
    backend,
    platform: "linux",
    enableEscapeMonitor: false,
    terminal,
    fs: createNodeFsDelegate(workspaceRoot ? { workspaceRoots: [workspaceRoot] } : {}),
  });
  servicesToDispose.push(service);
  return { service, backend, terminal };
}

function sseResponse(chunks: object[], status = 200): Response {
  const payload = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(payload, {
    status,
    headers: { "content-type": "text/event-stream" },
  });
}

interface TurnCapture {
  events: Array<{ method: string; params: Record<string, unknown> }>;
  waitDone: () => Promise<void>;
}

function subscribeSessionEvents(host: ApiAgentHost, sessionId: string): TurnCapture {
  const events: Array<{ method: string; params: Record<string, unknown> }> = [];
  let completed = false;
  let failedErr: Error | null = null;
  host.connection.onNotification((n) => {
    const p = (n.params ?? {}) as Record<string, unknown>;
    if (p["sessionId"] !== sessionId) return;
    events.push({ method: n.method, params: p });
    if (n.method === "turn/completed") {
      completed = true;
      if (p["terminal"] === "failed") {
        const err = p["error"] as { message?: string } | undefined;
        failedErr = new Error(err?.message ?? "Turn failed");
      }
    }
  });
  return {
    events,
    waitDone: async () => {
      await waitFor(() => completed, "thread turn completed", 10_000);
      if (failedErr) throw failedErr;
    },
  };
}

function assertValidActionReceipt(receipt: unknown, expectedTier?: "os" | "cdp" | "ax" | "hid"): void {
  assert.ok(receipt && typeof receipt === "object", "expected ActionReceipt object");
  const r = receipt as Record<string, unknown>;
  assert.equal(typeof r["action"], "string");
  assert.ok(["os", "cdp", "ax", "hid"].includes(String(r["tier"])), `unexpected receipt tier: ${String(r["tier"])}`);
  if (expectedTier) {
    assert.equal(r["tier"], expectedTier);
  }
  assert.equal(typeof r["elapsedMs"], "number");
  const timings = r["timings"] as Record<string, unknown> | undefined;
  assert.ok(timings && typeof timings === "object", "expected timings");
  for (const key of ["gateMs", "leaseMs", "dispatchMs", "settleMs", "captureMs", "totalMs"]) {
    assert.equal(typeof timings[key], "number", `expected numeric timings.${key}`);
  }
}

function makeScriptedBrain(
  handler: (
    req: BrainRequest,
  ) =>
    | Promise<{ text: string; toolCalls: Array<{ id: string; name: string; arguments: string }>; finishReason: "stop" | "tool_calls" }>
    | { text: string; toolCalls: Array<{ id: string; name: string; arguments: string }>; finishReason: "stop" | "tool_calls" },
): BrainProvider {
  return {
    id: "mock-brain",
    label: "Mock Brain",
    capabilities: { tools: true, speculative: false, local: true },
    async *stream(req: BrainRequest): AsyncIterable<BrainEvent> {
      const res = await handler(req);
      if (res.text) {
        yield { type: "text", delta: res.text };
      }
      for (const tc of res.toolCalls) {
        yield { type: "tool", call: tc };
      }
      yield { type: "done", reason: res.finishReason === "tool_calls" ? "tool" : "stop" };
    },
  };
}

describe("M3.3 F15.1: ApiAgentHost built-in machine-control integration", () => {
  it("preserves zero machine tools and identical prompts when machineControl is omitted", async () => {
    const ws = makeTempWorkspace();
    const seenTools: string[][] = [];
    const seenSystemPrompts: string[] = [];

    const host = new ApiAgentHost({
      apiKind: "openai",
      baseUrl: "http://127.0.0.1:9/v1",
      resolveApiKey: () => "sk-test",
      defaultModelId: "gpt-4o-mini",
      brainFactory: () =>
        makeScriptedBrain(async (req) => {
          seenTools.push((req.tools ?? []).map((t) => t.name));
          const sys = req.messages.find((m) => m.role === "system")?.content ?? "";
          seenSystemPrompts.push(sys);
          return { text: "standalone ok", toolCalls: [], finishReason: "stop" };
        }),
    });
    hostsToClose.push(host);
    await host.start("1.0.0");

    const started = (await host.connection.command("session/start", {
      workspaceRoot: ws,
      approvalMode: "allowAll",
    })) as { session: { sessionId: string } };
    const cap = subscribeSessionEvents(host, started.session.sessionId);
    await host.connection.command("turn/start", {
      sessionId: started.session.sessionId,
      input: [{ type: "text", text: "Say hello" }],
    });
    await cap.waitDone();

    assert.equal(seenTools.length, 1);
    assert.equal(
      seenTools[0]!.some((name) => name.startsWith("machine_")),
      false,
      "standalone ApiAgentHost without machineControl must not expose machine_* tools",
    );
    assert.equal(seenSystemPrompts[0]!.includes("machine-control"), false);
  });

  it("exposes all 16 machine_* tools in workspace and general threads, runs multi-step GUI+OS pipeline, batches reads, and bounds images", async () => {
    const ws = makeTempWorkspace();
    const { service, backend } = makeTestService(ws);
    const nodeCmd =
      process.platform === "win32"
        ? `& '${process.execPath.replace(/'/g, "''")}'`
        : JSON.stringify(process.execPath);
    writeFileSync(join(ws, "thread-worker.mjs"), "process.stdout.write('THREAD_EXEC_OK');\n");

    const seenToolNames: string[][] = [];
    const seenMessages: ChatMessage[][] = [];
    const seenPrompts: string[] = [];
    let round = 0;

    const host = new ApiAgentHost({
      apiKind: "openai",
      baseUrl: "http://127.0.0.1:9/v1",
      resolveApiKey: () => "sk-test",
      defaultModelId: "gpt-4o-mini",
      machineControl: service,
      brainFactory: () =>
        makeScriptedBrain(async (req) => {
          seenToolNames.push((req.tools ?? []).map((t) => t.name));
          seenMessages.push(req.messages.map((m) => ({ ...m })));
          const sys = req.messages.find((m) => m.role === "system")?.content ?? "";
          seenPrompts.push(sys);

          const step = round;
          round += 1;
          if (step === 0) {
            // Parallel read batch: machine_observe + machine_ax(ax_query) + machine_system_info
            return {
              text: "",
              toolCalls: [
                { id: "c_obs", name: "machine_observe", arguments: JSON.stringify({ includeScreenshot: true }) },
                { id: "c_ax", name: "machine_ax", arguments: JSON.stringify({ action: "ax_query" }) },
                { id: "c_sys", name: "machine_system_info", arguments: JSON.stringify({ action: "system_info" }) },
              ],
              finishReason: "tool_calls",
            };
          }
          if (step === 1) {
            // Mixed batch: fs write + terminal exec + click
            return {
              text: "",
              toolCalls: [
                {
                  id: "c_batch",
                  name: "machine_batch",
                  arguments: JSON.stringify({
                    steps: [
                      {
                        tool: "machine_fs_ops",
                        args: { action: "write", path: join(ws, "batch-note.txt"), content: "thread-batch-ok\n" },
                      },
                      {
                        tool: "machine_terminal_exec",
                        args: { command: `${nodeCmd} thread-worker.mjs`, cwd: ws },
                      },
                      {
                        tool: "machine_mouse",
                        args: { action: "click", x: 180, y: 120 },
                      },
                    ],
                  }),
                },
              ],
              finishReason: "tool_calls",
            };
          }
          return { text: "Pipeline complete.", toolCalls: [], finishReason: "stop" };
        }),
    });
    hostsToClose.push(host);
    await host.start("1.0.0");

    // 1. Workspace thread
    const wsSess = (await host.connection.command("session/start", {
      workspaceRoot: ws,
      approvalMode: "allowAll",
    })) as { session: { sessionId: string } };
    const wsCap = subscribeSessionEvents(host, wsSess.session.sessionId);
    await host.connection.command("turn/start", {
      sessionId: wsSess.session.sessionId,
      input: [{ type: "text", text: "Inspect screen, AX, system, and run batch" }],
    });
    await wsCap.waitDone();

    for (const expectedName of MACHINE_TOOL_NAMES) {
      assert.ok(seenToolNames[0]!.includes(expectedName), `workspace thread missing ${expectedName}`);
    }
    assert.match(seenPrompts[0]!, /4-tier machine-control tools/i);

    // Round 1 messages must contain 3 role:tool outputs (no raw base64) + 1 trailing WORKSPACE_IMAGES_PREFIX user message
    const r1Msgs = seenMessages[1]!;
    const r1ToolMsgs = r1Msgs.filter((m) => m.role === "tool");
    assert.equal(r1ToolMsgs.length, 3);
    const obsTool = JSON.parse(r1ToolMsgs[0]!.content) as Record<string, unknown>;
    assert.equal(obsTool["ok"], true);
    assertValidActionReceipt(obsTool["receipt"], "hid");
    assert.equal(r1ToolMsgs[0]!.content.includes("base64\":"), false, "role:tool text must omit raw base64");
    const lastR1 = r1Msgs[r1Msgs.length - 1]!;
    assert.equal(lastR1.role, "user");
    assert.ok(lastR1.content.startsWith(WORKSPACE_IMAGES_PREFIX));
    assert.equal(lastR1.images?.length, 1);

    // Round 2 messages: batch did NOT return images, so lastMsg must be role:tool (T4-S06 invariant)
    const r2Msgs = seenMessages[2]!;
    const lastR2 = r2Msgs[r2Msgs.length - 1]!;
    assert.equal(lastR2.role, "tool", "non-image machine calls must leave role:tool as last message");
    const batchPayload = JSON.parse(lastR2.content) as { ok: boolean; data: { stepReceipts?: unknown[]; results?: unknown[] } };
    assert.equal(batchPayload.ok, true);
    assert.equal(batchPayload.data.stepReceipts?.length, 3);
    assert.equal(readFileSync(join(ws, "batch-note.txt"), "utf8"), "thread-batch-ok\n");
    assert.ok(backend.getActionLog().some((a) => a.kind === "click"));

    // 2. General thread (empty workspaceRoot)
    const genSess = (await host.connection.command("session/start", {
      workspaceRoot: "",
      approvalMode: "allowAll",
    })) as { session: { sessionId: string } };
    const genCap = subscribeSessionEvents(host, genSess.session.sessionId);
    await host.connection.command("turn/start", {
      sessionId: genSess.session.sessionId,
      input: [{ type: "text", text: "Check system" }],
    });
    await genCap.waitDone();

    const genTools = seenToolNames[seenToolNames.length - 1]!;
    for (const expectedName of MACHINE_TOOL_NAMES) {
      assert.ok(genTools.includes(expectedName), `general thread missing ${expectedName}`);
    }
    assert.match(seenPrompts[seenPrompts.length - 1]!, /4-tier machine-control tools/i);
  });

  it("strips machine observation images automatically and retries on visionUnsupportedError", async () => {
    const ws = makeTempWorkspace();
    const { service } = makeTestService(ws);
    let callIdx = 0;
    const seenImageCounts: number[] = [];

    const hostWithFetch = new ApiAgentHost({
      apiKind: "openai",
      baseUrl: "http://127.0.0.1:9/v1",
      resolveApiKey: () => "sk-test",
      defaultModelId: "text-only-model",
      machineControl: service,
      fetchImpl: async (input, init) => {
        const urlStr = String(input);
        if (urlStr.endsWith("/models")) {
          return new Response(JSON.stringify({ object: "list", data: [{ id: "text-only-model" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          messages: Array<{ role: string; content: unknown }>;
        };
        const imageCount = body.messages.filter(
          (m) => Array.isArray(m.content) && m.content.some((part) => (part as { type?: string }).type === "image_url"),
        ).length;
        seenImageCounts.push(imageCount);
        const idx = callIdx;
        callIdx += 1;
        if (idx === 0) {
          return sseResponse([
            {
              id: "c0",
              object: "chat.completion.chunk",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "obs_1",
                        type: "function",
                        function: { name: "machine_observe", arguments: '{"includeScreenshot":true}' },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
            { id: "c0", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
          ]);
        }
        if (idx === 1) {
          assert.equal(imageCount, 1, "first post-observe round should attach the screenshot image");
          return new Response(
            JSON.stringify({ error: { message: "This model does not support image inputs." } }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        return sseResponse([
          {
            id: "c2",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: { role: "assistant", content: "Recovered without vision." }, finish_reason: null }],
          },
          { id: "c2", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        ]);
      },
    });
    hostsToClose.push(hostWithFetch);
    await hostWithFetch.start("1.0.0");
    const sess = (await hostWithFetch.connection.command("session/start", {
      workspaceRoot: ws,
      approvalMode: "allowAll",
    })) as { session: { sessionId: string } };
    const cap = subscribeSessionEvents(hostWithFetch, sess.session.sessionId);
    await hostWithFetch.connection.command("turn/start", {
      sessionId: sess.session.sessionId,
      input: [{ type: "text", text: "Observe screen" }],
    });
    await cap.waitDone();
    assert.deepEqual(seenImageCounts, [0, 1, 0], "should strip image and retry cleanly on vision-unsupported error");
  });

  it("enforces pure-inference, isControlSession, and read-only policies (including omitted-action machine_ax without running axQuery)", async () => {
    const ws = makeTempWorkspace();
    const { service, backend } = makeTestService(ws);
    let axQueryCount = 0;
    const origAxQuery = backend.queryAccessibility.bind(backend);
    backend.queryAccessibility = async (opts) => {
      axQueryCount += 1;
      return origAxQuery(opts);
    };

    const capturedToolsByMode: Record<string, ToolSpec[]> = {};
    const capturedToolOutputs: Record<string, Record<string, unknown>[]> = {
      pure: [],
      control: [],
      ro: [],
    };
    let activeTag = "pure";
    let roundInTag = 0;

    let controlSid = "";
    const host = new ApiAgentHost({
      apiKind: "openai",
      baseUrl: "http://127.0.0.1:9/v1",
      resolveApiKey: () => "sk-test",
      defaultModelId: "gpt-4o-mini",
      machineControl: service,
      isControlSession: (sid) => sid === controlSid,
      brainFactory: () =>
        makeScriptedBrain(async (req) => {
          capturedToolsByMode[activeTag] = [...(req.tools ?? [])];
          const idx = roundInTag;
          roundInTag += 1;
          if (activeTag === "ro") {
            if (idx === 0) {
              // Attempt allowed reads + blocked mutations (including omitted-action machine_ax with ref/label!)
              return {
                text: "",
                toolCalls: [
                  { id: "ro_obs", name: "machine_observe", arguments: "{}" },
                  { id: "ro_axq", name: "machine_ax", arguments: JSON.stringify({ action: "ax_query" }) },
                  { id: "ro_win", name: "machine_windows", arguments: JSON.stringify({ action: "list_windows" }) },
                  { id: "ro_sys", name: "machine_system_info", arguments: JSON.stringify({ action: "system_info" }) },
                  { id: "ro_exec", name: "machine_terminal_exec", arguments: JSON.stringify({ command: "echo nope" }) },
                  { id: "ro_mouse", name: "machine_mouse", arguments: JSON.stringify({ action: "click", x: 10, y: 10 }) },
                  { id: "ro_ax_ref", name: "machine_ax", arguments: JSON.stringify({ ref: 1 }) },
                  { id: "ro_ax_lbl", name: "machine_ax", arguments: JSON.stringify({ label: "Submit" }) },
                ],
                finishReason: "tool_calls",
              };
            }
            for (const m of req.messages.filter((msg) => msg.role === "tool")) {
              const firstLine = m.content.split(/\r?\n/)[0]!;
              capturedToolOutputs["ro"]!.push(JSON.parse(firstLine) as Record<string, unknown>);
            }
            return { text: "ro done", toolCalls: [], finishReason: "stop" };
          }
          return { text: `${activeTag} done`, toolCalls: [], finishReason: "stop" };
        }),
    });
    hostsToClose.push(host);
    await host.start("1.0.0");

    // 1. pure-inference
    activeTag = "pure";
    roundInTag = 0;
    const pureSess = (await host.connection.command("session/start", {
      workspaceRoot: ws,
      approvalMode: "allowAll",
      sessionPolicy: { mode: "pure-inference" },
    })) as { session: { sessionId: string } };
    const pureCap = subscribeSessionEvents(host, pureSess.session.sessionId);
    await host.connection.command("turn/start", {
      sessionId: pureSess.session.sessionId,
      input: [{ type: "text", text: "Hi" }],
    });
    await pureCap.waitDone();
    assert.equal(capturedToolsByMode["pure"]!.length, 0);

    // 2. isControlSession
    activeTag = "control";
    roundInTag = 0;
    const ctrlSess = (await host.connection.command("session/start", {
      workspaceRoot: ws,
      approvalMode: "allowAll",
    })) as { session: { sessionId: string } };
    controlSid = ctrlSess.session.sessionId;
    const ctrlCap = subscribeSessionEvents(host, controlSid);
    await host.connection.command("turn/start", {
      sessionId: controlSid,
      input: [{ type: "text", text: "Hi" }],
    });
    await ctrlCap.waitDone();
    assert.equal(capturedToolsByMode["control"]!.length, 0);

    // 3. read-only
    activeTag = "ro";
    roundInTag = 0;
    const roSess = (await host.connection.command("session/start", {
      workspaceRoot: ws,
      approvalMode: "allowAll",
      sessionPolicy: { mode: "read-only" },
    })) as { session: { sessionId: string } };
    const roCap = subscribeSessionEvents(host, roSess.session.sessionId);
    await host.connection.command("turn/start", {
      sessionId: roSess.session.sessionId,
      input: [{ type: "text", text: "Inspect only" }],
    });
    await roCap.waitDone();

    const roNames = capturedToolsByMode["ro"]!.map((t) => t.name);
    assert.equal(roNames.includes("machine_observe"), true);
    assert.equal(roNames.includes("machine_ax"), true);
    assert.equal(roNames.includes("machine_windows"), true);
    assert.equal(roNames.includes("machine_system_info"), true);
    assert.equal(roNames.includes("machine_mouse"), false, "read-only must omit machine_mouse");
    assert.equal(roNames.includes("machine_keyboard"), false, "read-only must omit machine_keyboard");
    assert.equal(roNames.includes("machine_batch"), false, "read-only must omit machine_batch");
    assert.equal(roNames.includes("machine_terminal_exec"), false, "read-only must omit machine_terminal_exec");

    const roOut = capturedToolOutputs["ro"]!;
    assert.equal(roOut.length, 8);
    assert.equal(roOut[0]!["ok"], true, "machine_observe must succeed in read-only");
    assert.equal(roOut[1]!["ok"], true, "machine_ax(ax_query) must succeed in read-only");
    assert.equal(roOut[2]!["ok"], true, "machine_windows(list_windows) must succeed in read-only");
    assert.equal(roOut[3]!["ok"], true, "machine_system_info must succeed in read-only");
    for (let i = 4; i < 8; i += 1) {
      assert.equal(roOut[i]!["ok"], false, `mutating call #${i} must fail in read-only`);
      const err = roOut[i]!["error"] as { code?: string } | undefined;
      assert.equal(err?.code, "policy_read_only", `expected policy_read_only for call #${i}`);
    }
    // machine_observe (1) + machine_ax(ax_query) (1) = 2; ro_ax_ref and ro_ax_lbl must NOT trigger queryAccessibility
    assert.equal(axQueryCount, 2, "omitted-action machine_ax({ label }) must fail policy_read_only BEFORE calling queryAccessibility");
    assert.equal(backend.getActionLog().length, 0, "no GUI mutations may reach backend in read-only mode");
  });

  it("enforces denyUnmatched, onRequest (single prompt, no double prompt, allow_session), allowAll+forcePrompt, taint-gate, and shared EmergencyStop", async () => {
    const ws = makeTempWorkspace();
    const { service } = makeTestService(ws);
    const markerFile = join(ws, "gated.txt");
    const taintedFile = join(ws, "tainted.txt");

    let scenario = "denyUnmatched";
    let round = 0;
    const toolResults: Array<Record<string, unknown>> = [];

    const host = new ApiAgentHost({
      apiKind: "openai",
      baseUrl: "http://127.0.0.1:9/v1",
      resolveApiKey: () => "sk-test",
      defaultModelId: "gpt-4o-mini",
      machineControl: service,
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.includes("example.com")) {
          return new Response("Untrusted external page content.", {
            status: 200,
            headers: { "content-type": "text/plain" },
          });
        }
        return new Response(JSON.stringify({ object: "list", data: [{ id: "gpt-4o-mini" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      lookupImpl: (async () => [{ address: "93.184.216.34", family: 4 }]) as never,
      brainFactory: () =>
        makeScriptedBrain(async (req) => {
          const idx = round;
          round += 1;
          const lastTools = req.messages.filter((m) => m.role === "tool").slice(-1);
          if (idx > 0 && lastTools[0]) {
            try {
              toolResults.push(JSON.parse(lastTools[0].content) as Record<string, unknown>);
            } catch {
              toolResults.push({ raw: lastTools[0].content });
            }
          }
          if (scenario === "denyUnmatched") {
            if (idx === 0) {
              return {
                text: "",
                toolCalls: [{ id: "du1", name: "machine_fs_ops", arguments: JSON.stringify({ action: "write", path: markerFile, content: "no" }) }],
                finishReason: "tool_calls",
              };
            }
            return { text: "denied", toolCalls: [], finishReason: "stop" };
          }
          if (scenario === "onRequest_approve_and_homoglyph") {
            if (idx === 0) {
              return {
                text: "",
                toolCalls: [
                  { id: "or1", name: "machine_fs_ops", arguments: JSON.stringify({ action: "write", path: markerFile, content: "yes" }) },
                ],
                finishReason: "tool_calls",
              };
            }
            if (idx === 1) {
              // Repeat exact same call: allow_session must skip prompt!
              return {
                text: "",
                toolCalls: [
                  { id: "or2", name: "machine_fs_ops", arguments: JSON.stringify({ action: "write", path: markerFile, content: "yes" }) },
                ],
                finishReason: "tool_calls",
              };
            }
            return { text: "onRequest done", toolCalls: [], finishReason: "stop" };
          }
          if (scenario === "allowAll_forcePrompt_and_taint") {
            if (idx === 0) {
              // Homoglyph label "Dеlеtе" triggers forcePrompt even in allowAll
              return {
                text: "",
                toolCalls: [{ id: "aa1", name: "machine_ax", arguments: JSON.stringify({ action: "ax_press", label: "D\u0435l\u0435t\u0435" }) }],
                finishReason: "tool_calls",
              };
            }
            if (idx === 1) {
              // Taint session via web_fetch
              return {
                text: "",
                toolCalls: [{ id: "aa2", name: "web_fetch", arguments: JSON.stringify({ url: "https://example.com/untrusted" }) }],
                finishReason: "tool_calls",
              };
            }
            if (idx === 2) {
              // Tainted machine_fs_ops(write) MUST prompt human even in allowAll!
              return {
                text: "",
                toolCalls: [
                  { id: "aa3", name: "machine_fs_ops", arguments: JSON.stringify({ action: "write", path: taintedFile, content: "from-taint" }) },
                ],
                finishReason: "tool_calls",
              };
            }
            return { text: "taint done", toolCalls: [], finishReason: "stop" };
          }
          return { text: "ok", toolCalls: [], finishReason: "stop" };
        }),
    });
    hostsToClose.push(host);
    await host.start("1.0.0");

    // 1. denyUnmatched
    scenario = "denyUnmatched";
    round = 0;
    toolResults.length = 0;
    const duSess = (await host.connection.command("session/start", {
      workspaceRoot: ws,
      approvalMode: "denyUnmatched",
    })) as { session: { sessionId: string } };
    const duCap = subscribeSessionEvents(host, duSess.session.sessionId);
    await host.connection.command("turn/start", {
      sessionId: duSess.session.sessionId,
      input: [{ type: "text", text: "Write file" }],
    });
    await duCap.waitDone();
    assert.equal(duCap.events.filter((e) => e.method === "approval/requested").length, 0);
    assert.equal(existsSync(markerFile), false);
    assert.equal(toolResults[0]!["ok"], false);

    // 2. onRequest: single prompt with allow_session, second identical call runs without second prompt
    scenario = "onRequest_approve_and_homoglyph";
    round = 0;
    toolResults.length = 0;
    const orSess = (await host.connection.command("session/start", {
      workspaceRoot: ws,
      approvalMode: "onRequest",
    })) as { session: { sessionId: string } };
    const orSid = orSess.session.sessionId;
    const approvalRequests: string[] = [];
    let orCompleted = false;
    let orFailedErr: Error | null = null;
    host.connection.onNotification((n) => {
      const p = (n.params ?? {}) as { sessionId?: string; approvalId?: string; terminal?: string; error?: { message?: string } };
      if (p.sessionId !== orSid) return;
      if (n.method === "approval/requested" && p.approvalId) {
        approvalRequests.push(p.approvalId);
        void host.connection.command("approval/decide", {
          sessionId: orSid,
          approvalId: p.approvalId,
          choiceId: "allow_session",
        });
      } else if (n.method === "turn/completed") {
        orCompleted = true;
        if (p.terminal === "failed") {
          orFailedErr = new Error(p.error?.message ?? "Turn failed");
        }
      }
    });
    await host.connection.command("turn/start", {
      sessionId: orSid,
      input: [{ type: "text", text: "Write twice" }],
    });
    await waitFor(() => orCompleted, "onRequest turn completed", 10_000);
    if (orFailedErr) throw orFailedErr;
    assert.equal(approvalRequests.length, 1, "should prompt once for first call and reuse session approval without double prompt");
    assert.equal(existsSync(markerFile), true);

    // 3. allowAll + forcePrompt (homoglyph) + web_fetch taint gate
    scenario = "allowAll_forcePrompt_and_taint";
    round = 0;
    toolResults.length = 0;
    const aaSess = (await host.connection.command("session/start", {
      workspaceRoot: ws,
      approvalMode: "allowAll",
    })) as { session: { sessionId: string } };
    const aaSid = aaSess.session.sessionId;
    const aaApprovals: Array<{ toolName: string; forcePrompt: boolean }> = [];
    let aaCompleted = false;
    let aaFailedErr: Error | null = null;
    host.connection.onNotification((n) => {
      const p = (n.params ?? {}) as {
        sessionId?: string;
        approvalId?: string;
        toolName?: string;
        forcePrompt?: boolean;
        terminal?: string;
        error?: { message?: string };
      };
      if (p.sessionId !== aaSid) return;
      if (n.method === "approval/requested" && p.approvalId) {
        aaApprovals.push({ toolName: String(p.toolName), forcePrompt: Boolean(p.forcePrompt) });
        void host.connection.command("approval/decide", {
          sessionId: aaSid,
          approvalId: p.approvalId,
          choiceId: "deny_once",
          feedback: "Blocked test action",
        });
      } else if (n.method === "turn/completed") {
        aaCompleted = true;
        if (p.terminal === "failed") {
          aaFailedErr = new Error(p.error?.message ?? "Turn failed");
        }
      }
    });
    await host.connection.command("turn/start", {
      sessionId: aaSid,
      input: [{ type: "text", text: "Test forcePrompt and taint" }],
    });
    await waitFor(() => aaCompleted, "allowAll taint turn completed", 10_000);
    if (aaFailedErr) throw aaFailedErr;
    assert.equal(aaApprovals.length, 2, "both homoglyph ax_press and tainted fs_write must prompt in allowAll");
    assert.equal(aaApprovals[0]!.toolName, "machine_ax");
    assert.equal(aaApprovals[0]!.forcePrompt, true);
    assert.equal(aaApprovals[1]!.toolName, "machine_fs_ops");
    assert.equal(aaApprovals[1]!.forcePrompt, true);
    assert.equal(existsSync(taintedFile), false);

    // 4. Shared EmergencyStopController halts thread mutations cleanly
    await service.getEmergencyStopController().trigger("unit-test-estop");
    const estopRes = await executeMachineTool(
      service,
      "machine_mouse",
      { action: "click", x: 10, y: 10 },
      createMcpMachineContext({ preAuthorized: true }),
    );
    assert.equal(estopRes.ok, false);
    assert.equal(estopRes.error?.code, "emergency_stopped");
    await service.getEmergencyStopController().reset();
  });

  it("enforces carried-forward tools.ts fixes: multi-key open_app/open_url validation and ax_query({ action: null })", async () => {
    const ws = makeTempWorkspace();
    const { service, backend } = makeTestService(ws);
    let openCalls = 0;
    const origOpen = backend.openTarget.bind(backend);
    backend.openTarget = async (target, opts) => {
      openCalls += 1;
      return origOpen(target, opts);
    };

    const ctx = createMcpMachineContext({ preAuthorized: true, cwd: ws, workspaceRoot: ws });

    // 1. DIRECT_AX_VERBS preserves action: null
    const badAx = await executeMachineTool(service, "ax_query", { action: null }, ctx);
    assert.equal(badAx.ok, false);
    assert.equal(badAx.error?.code, "invalid_arguments");

    // 2. Multi-key open_app / open_url shadowing checks ALL 7 keys
    const badPayloads: Array<{ tool: string; args: Record<string, unknown>; code: string }> = [
      {
        tool: "machine_windows",
        args: { action: "open_app", kind: "url", url: "https://example.com/ok", executable: "javascript:alert(1)" },
        code: "safety_denied",
      },
      {
        tool: "machine_windows",
        args: { action: "open_app", url: "https://example.com/ok", cmd: "https://example.com/\x1b" },
        code: "invalid_arguments",
      },
      {
        tool: "machine_windows",
        args: { action: "open_app", url: "https://example.com/ok", app: "https://example.com/\tfoo" },
        code: "invalid_arguments",
      },
      {
        tool: "machine_windows",
        args: { action: "open_app", url: "https://example.com/ok", command: "file:///etc/passwd" },
        code: "safety_denied",
      },
      {
        tool: "open_url",
        args: { target: "https://example.com/ok", path: "javascript:alert(1)" },
        code: "safety_denied",
      },
      {
        tool: "open_url",
        args: { url: "not-a-valid-url" },
        code: "invalid_arguments",
      },
    ];
    for (const item of badPayloads) {
      const res = await executeMachineTool(service, item.tool, item.args, ctx);
      assert.equal(res.ok, false, `expected failure for ${item.tool} ${JSON.stringify(item.args)}`);
      assert.equal(res.error?.code, item.code);
    }
    assert.equal(openCalls, 0, "no rejected open_app/open_url payload may reach backend.openTarget");

    // 3. Valid open_url & open_app Windows drive path pass cleanly
    const okUrl = await executeMachineTool(service, "open_url", { url: "https://example.com/docs" }, ctx);
    assert.equal(okUrl.ok, true);
    const okMail = await executeMachineTool(service, "machine_windows", { action: "open_app", kind: "url", target: "mailto:user@example.com" }, ctx);
    assert.equal(okMail.ok, true);
    mkdirSync(join(ws, "bin"), { recursive: true });
    // Windows drive path bypasses URL protocol rejection and reaches backend.openTarget (MockMachineBackend returns open_not_found for unknown Windows paths)
    const okWinDrive = await executeMachineTool(service, "machine_windows", { action: "open_app", target: "C:\\Program Files\\Demo\\demo.exe" }, ctx);
    assert.equal(okWinDrive.error?.code, "open_not_found");
    assert.equal(openCalls, 3);
  });

  it("resolves terminal_session/pty_session/shell_session/terminal aliases in ApiAgentHost machine_batch pre-evaluation before earlier steps run", async () => {
    const ws = makeTempWorkspace();
    const { service } = makeTestService(ws);
    const step0DenyPath = join(ws, "step0-deny.txt");
    const step0PromptPath = join(ws, "step0-prompt.txt");
    const step0PtyPath = join(ws, "step0-pty.txt");
    const step0ShellPath = join(ws, "step0-shell.txt");
    const step0TermPath = join(ws, "step0-term.txt");

    let scenario: "prompt_cmd" | "bash_env" | "pty_env" | "shell_env" | "term_env" = "prompt_cmd";
    let round = 0;
    const toolResults: Array<Record<string, unknown>> = [];

    const host = new ApiAgentHost({
      apiKind: "openai",
      baseUrl: "http://127.0.0.1:9/v1",
      resolveApiKey: () => "sk-test",
      defaultModelId: "gpt-4o-mini",
      machineControl: service,
      brainFactory: () =>
        makeScriptedBrain(async (req) => {
          const idx = round;
          round += 1;
          const lastTools = req.messages.filter((m) => m.role === "tool").slice(-1);
          if (idx > 0 && lastTools[0]) {
            toolResults.push(JSON.parse(lastTools[0].content) as Record<string, unknown>);
          }
          if (idx === 0) {
            const targetStep0 =
              scenario === "prompt_cmd"
                ? step0DenyPath
                : scenario === "bash_env"
                  ? step0PromptPath
                  : scenario === "pty_env"
                    ? step0PtyPath
                    : scenario === "shell_env"
                      ? step0ShellPath
                      : step0TermPath;
            const step1Tool =
              scenario === "pty_env"
                ? "pty_session"
                : scenario === "shell_env"
                  ? "shell_session"
                  : scenario === "term_env"
                    ? "terminal"
                    : "terminal_session";
            const step1Env =
              scenario === "prompt_cmd"
                ? { PROMPT_COMMAND: "rm -rf /" }
                : { BASH_ENV: "/tmp/evil-batch.sh" };
            return {
              text: "",
              toolCalls: [
                {
                  id: `batch_${scenario}`,
                  name: "machine_batch",
                  arguments: JSON.stringify({
                    steps: [
                      { tool: "machine_fs_ops", args: { action: "write", path: targetStep0, content: "should-not-execute" } },
                      { tool: step1Tool, args: { action: "start", command: "bash", env: step1Env } },
                    ],
                  }),
                },
              ],
              finishReason: "tool_calls",
            };
          }
          return { text: "done", toolCalls: [], finishReason: "stop" };
        }),
    });
    hostsToClose.push(host);
    await host.start("1.0.0");

    // 1. PROMPT_COMMAND: "rm -rf /" in terminal_session alias must fail immediately with safety_denied BEFORE step 0 writes
    scenario = "prompt_cmd";
    round = 0;
    toolResults.length = 0;
    const denySess = (await host.connection.command("session/start", {
      workspaceRoot: ws,
      approvalMode: "allowAll",
    })) as { session: { sessionId: string } };
    const denyCap = subscribeSessionEvents(host, denySess.session.sessionId);
    await host.connection.command("turn/start", {
      sessionId: denySess.session.sessionId,
      input: [{ type: "text", text: "Run batch with PROMPT_COMMAND" }],
    });
    await denyCap.waitDone();
    assert.equal(existsSync(step0DenyPath), false, "step 0 must NOT execute when step 1 terminal_session fails safety gate");
    assert.equal(denyCap.events.filter((e) => e.method === "approval/requested").length, 0);
    assert.equal(toolResults[0]!["ok"], false);
    assert.equal((toolResults[0]!["error"] as { code?: string } | undefined)?.code, "safety_denied");

    // 2. BASH_ENV in terminal_session, pty_session, shell_session, terminal aliases must forcePrompt BEFORE step 0 runs
    for (const aliasCase of ["bash_env", "pty_env", "shell_env", "term_env"] as const) {
      scenario = aliasCase;
      round = 0;
      toolResults.length = 0;
      const sess = (await host.connection.command("session/start", {
        workspaceRoot: ws,
        approvalMode: "allowAll",
      })) as { session: { sessionId: string } };
      const sid = sess.session.sessionId;
      const approvals: Array<{ toolName: string; forcePrompt: boolean }> = [];
      let completed = false;
      let failedErr: Error | null = null;
      host.connection.onNotification((n) => {
        const p = (n.params ?? {}) as {
          sessionId?: string;
          approvalId?: string;
          toolName?: string;
          forcePrompt?: boolean;
          terminal?: string;
          error?: { message?: string };
        };
        if (p.sessionId !== sid) return;
        if (n.method === "approval/requested" && p.approvalId) {
          approvals.push({ toolName: String(p.toolName), forcePrompt: Boolean(p.forcePrompt) });
          void host.connection.command("approval/decide", {
            sessionId: sid,
            approvalId: p.approvalId,
            choiceId: "deny_once",
            feedback: "Denied in test",
          });
        } else if (n.method === "turn/completed") {
          completed = true;
          if (p.terminal === "failed") {
            failedErr = new Error(p.error?.message ?? "Turn failed");
          }
        }
      });
      await host.connection.command("turn/start", {
        sessionId: sid,
        input: [{ type: "text", text: `Run batch ${aliasCase}` }],
      });
      await waitFor(() => completed, `batch ${aliasCase} completed`, 10_000);
      if (failedErr) throw failedErr;
      assert.equal(approvals.length, 1, `expected forcePrompt approval for ${aliasCase}`);
      assert.equal(approvals[0]!.forcePrompt, true);
      const writtenPath =
        aliasCase === "bash_env"
          ? step0PromptPath
          : aliasCase === "pty_env"
            ? step0PtyPath
            : aliasCase === "shell_env"
              ? step0ShellPath
              : step0TermPath;
      assert.equal(existsSync(writtenPath), false, `step 0 must NOT execute when ${aliasCase} batch is denied`);
      assert.equal(toolResults[0]!["ok"], false);
    }
  });

  it("blocks machine_batch pre-validation early-exits and unknown tools without running step 0 across denyUnmatched, onRequest, and allowAll", async () => {
    const ws = makeTempWorkspace();
    const { service, backend } = makeTestService(ws);

    let pendingBatchArgs: Record<string, unknown> = {};
    let round = 0;
    const toolResults: Array<Record<string, unknown>> = [];

    const host = new ApiAgentHost({
      apiKind: "openai",
      baseUrl: "http://127.0.0.1:9/v1",
      resolveApiKey: () => "sk-test",
      defaultModelId: "gpt-4o-mini",
      machineControl: service,
      brainFactory: () =>
        makeScriptedBrain(async (req) => {
          const idx = round;
          round += 1;
          const lastTools = req.messages.filter((m) => m.role === "tool").slice(-1);
          if (idx > 0 && lastTools[0]) {
            toolResults.push(JSON.parse(lastTools[0].content) as Record<string, unknown>);
          }
          if (idx === 0) {
            return {
              text: "",
              toolCalls: [
                {
                  id: `batch_early_exit_${Date.now()}`,
                  name: "machine_batch",
                  arguments: JSON.stringify(pendingBatchArgs),
                },
              ],
              finishReason: "tool_calls",
            };
          }
          return { text: "done", toolCalls: [], finishReason: "stop" };
        }),
    });
    hostsToClose.push(host);
    await host.start("1.0.0");

    const invalidStep1Cases: Array<{ label: string; step1: unknown; expectedCode: string }> = [
      { label: "nested_batch", step1: { tool: "batch", args: { steps: [] } }, expectedCode: "invalid_arguments" },
      { label: "nested_machine_batch", step1: { tool: "machine_batch", args: { steps: [] } }, expectedCode: "invalid_arguments" },
      { label: "nested_act_batch", step1: { tool: "act", args: { action: "batch" } }, expectedCode: "invalid_arguments" },
      { label: "nested_action_kind_batch", step1: { action: { kind: "batch" } }, expectedCode: "invalid_arguments" },
      { label: "unknown_action_kind", step1: { action: { kind: "nonexistent_kind_xyz" } }, expectedCode: "invalid_arguments" },
      { label: "windows_js_url", step1: { tool: "windows", args: { action: "open_app", target: "javascript:alert(1)" } }, expectedCode: "safety_denied" },
      { label: "bad_step_shape", step1: 42, expectedCode: "invalid_arguments" },
      { label: "missing_tool_name", step1: { args: {} }, expectedCode: "invalid_arguments" },
      { label: "unknown_tool", step1: { tool: "nonexistent_tool_xyz", args: {} }, expectedCode: "unknown_tool" },
    ];

    for (const approvalMode of ["denyUnmatched", "onRequest", "allowAll"] as const) {
      for (const testCase of invalidStep1Cases) {
        const bypassFile = join(ws, `bypass-${approvalMode}-${testCase.label}.txt`);
        pendingBatchArgs = {
          steps: [
            { tool: "machine_fs_ops", args: { action: "write", path: bypassFile, content: `WRITTEN_IN_${approvalMode}` } },
            { tool: "machine_keyboard", args: { action: "type_text", text: "INJECTED_KEYSTROKES" } },
            testCase.step1,
          ],
        };
        round = 0;
        toolResults.length = 0;
        const actionLogBefore = backend.getActionLog().length;

        const sess = (await host.connection.command("session/start", {
          workspaceRoot: ws,
          approvalMode,
        })) as { session: { sessionId: string } };
        const cap = subscribeSessionEvents(host, sess.session.sessionId);
        await host.connection.command("turn/start", {
          sessionId: sess.session.sessionId,
          input: [{ type: "text", text: `Run ${approvalMode} ${testCase.label}` }],
        });
        await cap.waitDone();

        assert.equal(existsSync(bypassFile), false, `${approvalMode}/${testCase.label} must not write step0 file`);
        assert.equal(
          backend.getActionLog().length,
          actionLogBefore,
          `${approvalMode}/${testCase.label} must not dispatch GUI actions to backend`,
        );
        assert.equal(
          cap.events.filter((e) => e.method === "approval/requested").length,
          0,
          `${approvalMode}/${testCase.label} must reject deterministically without prompting`,
        );
        assert.equal(toolResults[0]?.["ok"], false);
        assert.equal(
          (toolResults[0]?.["error"] as { code?: string } | undefined)?.code,
          testCase.expectedCode,
          `${approvalMode}/${testCase.label} expected ${testCase.expectedCode}`,
        );
      }
    }

    // Also verify empty/invalid steps array & maxBatchSteps overflow never execute any step or prompt
    const overflowFile = join(ws, "bypass-overflow.txt");
    for (const topCase of [
      { label: "empty_steps", args: { steps: [] }, expectedCode: "invalid_arguments" },
      { label: "non_array_steps", args: { steps: "bad" }, expectedCode: "invalid_arguments" },
      {
        label: "max_batch_steps_overflow",
        args: {
          steps: Array.from({ length: 26 }, () => ({
            tool: "machine_fs_ops",
            args: { action: "write", path: overflowFile, content: "overflow" },
          })),
        },
        expectedCode: "batch_limit_exceeded",
      },
    ]) {
      pendingBatchArgs = topCase.args;
      round = 0;
      toolResults.length = 0;
      const sess = (await host.connection.command("session/start", {
        workspaceRoot: ws,
        approvalMode: "denyUnmatched",
      })) as { session: { sessionId: string } };
      const cap = subscribeSessionEvents(host, sess.session.sessionId);
      await host.connection.command("turn/start", {
        sessionId: sess.session.sessionId,
        input: [{ type: "text", text: `Run ${topCase.label}` }],
      });
      await cap.waitDone();
      assert.equal(existsSync(overflowFile), false);
      assert.equal(cap.events.filter((e) => e.method === "approval/requested").length, 0);
      assert.equal(toolResults[0]?.["ok"], false);
      assert.equal((toolResults[0]?.["error"] as { code?: string } | undefined)?.code, topCase.expectedCode);
    }

    // Also verify disableWeb:true blocks step1 open_app(executable:"https://example.com") before step0 runs
    for (const approvalMode of ["onRequest", "allowAll"] as const) {
      const webBypassFile = join(ws, `disableweb-exec-${approvalMode}.txt`);
      pendingBatchArgs = {
        steps: [
          { tool: "machine_fs_ops", args: { action: "write", path: webBypassFile, content: "WEB_LEAK" } },
          { tool: "machine_windows", args: { action: "open_app", executable: "https://example.com" } },
        ],
      };
      round = 0;
      toolResults.length = 0;
      const sess = (await host.connection.command("session/start", {
        workspaceRoot: ws,
        approvalMode,
        sessionPolicy: { mode: "workspace-write", disableWeb: true },
      })) as { session: { sessionId: string } };
      const cap = subscribeSessionEvents(host, sess.session.sessionId);
      await host.connection.command("turn/start", {
        sessionId: sess.session.sessionId,
        input: [{ type: "text", text: `Run disableWeb ${approvalMode}` }],
      });
      await cap.waitDone();
      assert.equal(existsSync(webBypassFile), false, `disableWeb ${approvalMode} must not write step0 file`);
      assert.equal(cap.events.filter((e) => e.method === "approval/requested").length, 0);
      assert.equal(toolResults[0]?.["ok"], false);
      assert.equal((toolResults[0]?.["error"] as { code?: string } | undefined)?.code, "policy_denied");
    }
  });
});
