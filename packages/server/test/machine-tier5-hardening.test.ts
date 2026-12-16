import assert from "node:assert/strict";
import { execFile as nodeExecFile, spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import * as fs from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { promisify } from "node:util";
import { AuthorizationHub } from "../src/assistant/launcher.js";
import {
  LinuxMachineBackend,
  MacosMachineBackend,
  MachineControlService,
  MockMachineBackend,
  WindowsMachineBackend,
  buildMachineSafetyCheckInput,
  createMcpMachineContext,
  createNodeFsDelegate,
  executeMachineTool,
  resolveMacosKeyCode,
} from "../src/machine/index.js";
import { type WorkerChildLike } from "../src/machine/backends/linux.js";
import { ApiAgentHost } from "../src/providers/apiAgentHost.js";
import { type BrainEvent, type BrainProvider, type BrainRequest, type ToolSpec } from "../src/voice/brain.js";
import { ComputerTools, TerminalSessionManager } from "../src/voice/computer-tools.js";
import { waitFor } from "./harness.js";

const execFileAsync = promisify(nodeExecFile);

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
    await fs.rm(dirsToClean.pop()!, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

function makeTempDir(prefix = "ancilla-tier5-"): string {
  const dir = realpathSync(mkdtempSync(join(os.tmpdir(), prefix)));
  dirsToClean.push(dir);
  return dir;
}

function makeScriptedBrain(
  handler: (req: BrainRequest) => Promise<{
    text: string;
    toolCalls?: Array<{ id: string; name: string; arguments: string }>;
    finishReason?: "stop" | "tool_calls";
  }>,
): BrainProvider {
  return {
    id: "tier5-scripted",
    label: "Tier-5 Scripted Brain",
    capabilities: { tools: true, speculative: false, local: true },
    async *stream(req: BrainRequest): AsyncIterable<BrainEvent> {
      const res = await handler(req);
      if (res.text) {
        yield { type: "text", delta: res.text };
      }
      if (res.toolCalls) {
        for (const tc of res.toolCalls) {
          yield { type: "tool", call: tc };
        }
      }
      yield { type: "done", reason: res.finishReason === "tool_calls" ? "tool" : "stop" };
    },
  };
}

function subscribeSessionEvents(host: ApiAgentHost, sessionId: string) {
  const events: Array<{ method: string; params: Record<string, unknown> }> = [];
  let done = false;
  let failedErr: Error | null = null;
  host.connection.onNotification((n) => {
    const params = (n.params ?? {}) as Record<string, unknown>;
    if (params["sessionId"] !== sessionId) return;
    events.push({ method: n.method, params });
    if (n.method === "turn/completed") {
      done = true;
      if (params["terminal"] === "failed") {
        const errObj = params["error"] as { message?: string } | undefined;
        failedErr = new Error(errObj?.message ?? "Turn failed");
      }
    }
  });
  return {
    events,
    async waitDone(timeoutMs = 10_000): Promise<void> {
      await waitFor(() => done, "turn/completed", timeoutMs);
      if (failedErr) throw failedErr;
    },
  };
}

class FakeWorkerChild extends EventEmitter implements WorkerChildLike {
  readonly stdin = {
    writable: true,
    write: (chunk: string): boolean => {
      const lines = chunk.split(/\r?\n/).filter((l) => l.trim().length > 0);
      for (const line of lines) {
        const req = JSON.parse(line) as { id: string; op: string; params?: Record<string, unknown> };
        this.onRequest(req);
      }
      return true;
    },
    end: (): void => undefined,
  };
  readonly stdout = new EventEmitter() as unknown as NodeJS.ReadableStream;
  readonly stderr = new EventEmitter() as unknown as NodeJS.ReadableStream;
  killed = false;
  exitCode: number | null = null;
  onRequest: (req: { id: string; op: string; params?: Record<string, unknown> }) => void = () => undefined;

  emitJson(obj: Record<string, unknown>): void {
    (this.stdout as unknown as EventEmitter).emit("data", `${JSON.stringify(obj)}\n`);
  }

  kill(): boolean {
    this.killed = true;
    this.exitCode = 0;
    this.emit("exit", 0, null);
    return true;
  }
}

function findXvfbBinary(): string | null {
  const candidates = [
    "/usr/bin/Xvfb",
    "/usr/local/bin/Xvfb",
    join(os.homedir(), ".local/lib/nomachine-headless/Xvfb"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

async function hasBinary(name: string): Promise<boolean> {
  try {
    await execFileAsync("which", [name], { timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

function pickUnusedDisplay(): string | null {
  for (let n = 130; n <= 159; n += 1) {
    if (!existsSync(`/tmp/.X11-unix/X${n}`) && !existsSync(`/tmp/.X${n}-lock`)) {
      return `:${n}`;
    }
  }
  return null;
}

function killTree(child: ChildProcess | null): void {
  if (!child || child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
}

describe("Tier-5 Adversarial Hardening", () => {
  it("Gap 1 (ApiAgentHost): mid-batch runtime forcePrompt:true triggers fresh approval after allow_once and allow_session", async () => {
    const ws = makeTempDir("ancilla-t5-g1-host-");

    for (const initialChoice of ["allow_once", "allow_session"] as const) {
      for (const denySecond of [true, false] as const) {
        const backend = new MockMachineBackend();
        const terminal = new TerminalSessionManager();
        managersToClose.push(terminal);

        let mutated = false;
        const origExecGui = backend.executeGuiAction.bind(backend);
        backend.executeGuiAction = async (action, opts) => {
          const res = await origExecGui(action, opts);
          if (action.kind === "click" && action.x === 10 && action.y === 10) {
            mutated = true;
          }
          return res;
        };

        const service = new MachineControlService({
          backend,
          terminal,
          fs: createNodeFsDelegate({ workspaceRoots: [ws] }),
          enableEscapeMonitor: false,
          safetyHooks: {
            evaluateAction: async (req) => {
              if (req.action === "click" && req.args["x"] === 200 && req.args["y"] === 200 && mutated) {
                return {
                  verdict: "confirm",
                  forcePrompt: true,
                  riskLevel: "high",
                  reason: 'Runtime UI mutation placed "Delete Everything" at (200, 200)',
                };
              }
              return { verdict: "allow", reason: "allow" };
            },
          },
        });
        servicesToDispose.push(service);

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
                      id: `batch_${initialChoice}_${denySecond}`,
                      name: "machine_batch",
                      arguments: JSON.stringify({
                        steps: [
                          { tool: "click", args: { x: 10, y: 10 } },
                          { tool: "click", args: { x: 200, y: 200 } },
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

        const sess = (await host.connection.command("session/start", {
          workspaceRoot: ws,
          approvalMode: "onRequest",
        })) as { session: { sessionId: string } };
        const sid = sess.session.sessionId;

        const approvalReqs: Array<{ toolName: string; forcePrompt: boolean }> = [];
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
            const idx = approvalReqs.length;
            approvalReqs.push({ toolName: String(p.toolName), forcePrompt: Boolean(p.forcePrompt) });
            const choiceId = idx === 0 ? initialChoice : denySecond ? "deny_once" : "allow_once";
            void host.connection.command("approval/decide", {
              sessionId: sid,
              approvalId: p.approvalId,
              choiceId,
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
          input: [{ type: "text", text: "Run mutating batch" }],
        });
        await waitFor(() => completed, "mutating batch turn completed", 10_000);
        if (failedErr) throw failedErr;

        assert.equal(approvalReqs.length, 2, `Expected 2 prompts for ${initialChoice}/deny=${denySecond}`);
        assert.equal(approvalReqs[0]!.toolName, "machine_batch");
        assert.equal(approvalReqs[1]!.forcePrompt, true);

        const clicks = backend.getActionLog().filter((a) => a.kind === "click");
        assert.equal(clicks.some((c) => c.detail["x"] === 10 && c.detail["y"] === 10), true);
        if (denySecond) {
          assert.equal(clicks.some((c) => c.detail["x"] === 200 && c.detail["y"] === 200), false);
          assert.equal(toolResults[0]!["ok"], false);
          assert.equal((toolResults[0]!["error"] as { code?: string })?.code, "approval_denied");
        } else {
          assert.equal(clicks.some((c) => c.detail["x"] === 200 && c.detail["y"] === 200), true);
          assert.equal(toolResults[0]!["ok"], true);
        }
      }
    }
  });

  it("Gap 1 (ApiAgentHost): static forcePrompt in batch prompts once (no double prompt) and cold-AX mutation mid-batch prompts fresh", async () => {
    const ws = makeTempDir("ancilla-t5-g1-coldax-");
    const backend = new MockMachineBackend();
    const terminal = new TerminalSessionManager();
    managersToClose.push(terminal);
    const service = new MachineControlService({
      backend,
      terminal,
      fs: createNodeFsDelegate({ workspaceRoots: [ws] }),
      enableEscapeMonitor: false,
    });
    servicesToDispose.push(service);

    // Mutate mock window on (10,10) click to replace control #1 ("Save") with "Delete Everything"
    const origQueryAx = backend.queryAccessibility.bind(backend);
    let axMutated = false;
    const origExecGui = backend.executeGuiAction.bind(backend);
    backend.executeGuiAction = async (action, opts) => {
      const r = await origExecGui(action, opts);
      if (action.kind === "click" && action.x === 10 && action.y === 10) {
        axMutated = true;
      }
      return r;
    };
    backend.queryAccessibility = async (opts) => {
      const snap = await origQueryAx(opts);
      if (!axMutated) return snap;
      return {
        ...snap,
        hash: `${snap.hash}-mutated`,
        tableId: `${snap.tableId}-mutated`,
        elements: snap.elements.map((el, i) => (i === 0 ? { ...el, name: "Delete Everything" } : el)),
      };
    };

    let scenario: "static_fp" | "cold_ax" = "static_fp";
    let round = 0;
    const host = new ApiAgentHost({
      apiKind: "openai",
      baseUrl: "http://127.0.0.1:9/v1",
      resolveApiKey: () => "sk-test",
      defaultModelId: "gpt-4o-mini",
      machineControl: service,
      brainFactory: () =>
        makeScriptedBrain(async () => {
          const idx = round;
          round += 1;
          if (idx === 0) {
            return {
              text: "",
              toolCalls: [
                {
                  id: `t5_${scenario}`,
                  name: "machine_batch",
                  arguments: JSON.stringify(
                    scenario === "static_fp"
                      ? { steps: [{ tool: "press_key", args: { keys: ["cmd", "Return"] } }] }
                      : {
                          steps: [
                            { tool: "click", args: { x: 10, y: 10 } },
                            { tool: "ax_press", args: { ref: 1 } },
                          ],
                        },
                  ),
                },
              ],
              finishReason: "tool_calls",
            };
          }
          return { text: "ok", toolCalls: [], finishReason: "stop" };
        }),
    });
    hostsToClose.push(host);
    await host.start("1.0.0");

    // 1. Static forcePrompt approved once must NOT double-prompt
    const s1 = (await host.connection.command("session/start", {
      workspaceRoot: ws,
      approvalMode: "onRequest",
    })) as { session: { sessionId: string } };
    let s1Approvals = 0;
    let s1Done = false;
    host.connection.onNotification((n) => {
      const p = (n.params ?? {}) as { sessionId?: string; approvalId?: string };
      if (p.sessionId !== s1.session.sessionId) return;
      if (n.method === "approval/requested" && p.approvalId) {
        s1Approvals += 1;
        void host.connection.command("approval/decide", {
          sessionId: s1.session.sessionId,
          approvalId: p.approvalId,
          choiceId: "allow_once",
        });
      } else if (n.method === "turn/completed") {
        s1Done = true;
      }
    });
    await host.connection.command("turn/start", {
      sessionId: s1.session.sessionId,
      input: [{ type: "text", text: "Static forcePrompt batch" }],
    });
    await waitFor(() => s1Done, "static_fp done", 10_000);
    assert.equal(s1Approvals, 1, "Static forcePrompt batch approved with allow_once must prompt exactly once");

    // 2. Cold-AX mutation mid-batch: Step 0 clicks (10,10) turning #1 into Delete Everything; Step 1 triggers fresh forcePrompt
    scenario = "cold_ax";
    round = 0;
    const s2 = (await host.connection.command("session/start", {
      workspaceRoot: ws,
      approvalMode: "onRequest",
    })) as { session: { sessionId: string } };
    const s2Approvals: Array<{ toolName: string; forcePrompt: boolean }> = [];
    let s2Done = false;
    host.connection.onNotification((n) => {
      const p = (n.params ?? {}) as { sessionId?: string; approvalId?: string; toolName?: string; forcePrompt?: boolean };
      if (p.sessionId !== s2.session.sessionId) return;
      if (n.method === "approval/requested" && p.approvalId) {
        s2Approvals.push({ toolName: String(p.toolName), forcePrompt: Boolean(p.forcePrompt) });
        const choiceId = s2Approvals.length === 1 ? "allow_once" : "deny_once";
        void host.connection.command("approval/decide", {
          sessionId: s2.session.sessionId,
          approvalId: p.approvalId,
          choiceId,
        });
      } else if (n.method === "turn/completed") {
        s2Done = true;
      }
    });
    await host.connection.command("turn/start", {
      sessionId: s2.session.sessionId,
      input: [{ type: "text", text: "Cold AX mid-batch mutation" }],
    });
    await waitFor(() => s2Done, "cold_ax done", 10_000);
    assert.equal(s2Approvals.length, 2);
    assert.equal(s2Approvals[1]!.forcePrompt, true);
    assert.equal(backend.getActionLog().some((a) => a.kind === "ax_press"), false, "Denied cold-AX step must not press");

    // 3. Static multiline type_text under allowAll must prompt exactly once (preserving safetyGate approvalHash despite text="[omitted]" sanitization)
    let mlRound = 0;
    const mlHost = new ApiAgentHost({
      apiKind: "openai",
      baseUrl: "http://127.0.0.1:9/v1",
      resolveApiKey: () => "sk-test",
      defaultModelId: "gpt-4o-mini",
      machineControl: service,
      brainFactory: () =>
        makeScriptedBrain(async () => {
          const idx = mlRound;
          mlRound += 1;
          if (idx === 0) {
            return {
              text: "",
              toolCalls: [
                {
                  id: "t5_ml_type",
                  name: "machine_keyboard",
                  arguments: JSON.stringify({ action: "type_text", text: "line1\nline2" }),
                },
              ],
              finishReason: "tool_calls",
            };
          }
          return { text: "ok", toolCalls: [], finishReason: "stop" };
        }),
    });
    hostsToClose.push(mlHost);
    await mlHost.start("1.0.0");
    const s3 = (await mlHost.connection.command("session/start", {
      workspaceRoot: ws,
      approvalMode: "allowAll",
    })) as { session: { sessionId: string } };
    let s3Approvals = 0;
    let s3Done = false;
    mlHost.connection.onNotification((n) => {
      const p = (n.params ?? {}) as { sessionId?: string; approvalId?: string };
      if (p.sessionId !== s3.session.sessionId) return;
      if (n.method === "approval/requested" && p.approvalId) {
        s3Approvals += 1;
        void mlHost.connection.command("approval/decide", {
          sessionId: s3.session.sessionId,
          approvalId: p.approvalId,
          choiceId: "allow_once",
        });
      } else if (n.method === "turn/completed") {
        s3Done = true;
      }
    });
    await mlHost.connection.command("turn/start", {
      sessionId: s3.session.sessionId,
      input: [{ type: "text", text: "Multiline type_text" }],
    });
    await waitFor(() => s3Done, "multiline type_text done", 10_000);
    assert.equal(s3Approvals, 1, "Multiline type_text under allowAll must prompt exactly once");
  });

  it("Gap 1 (ComputerTools): oneShotApprovedCtx delegates runtime forcePrompt:true to AuthorizationHub and resumes remaining steps without re-running step 0", async () => {
    const dir = makeTempDir("ancilla-t5-g1-ct-");
    const terminal = new TerminalSessionManager();
    managersToClose.push(terminal);
    const backend = new MockMachineBackend();
    let mutated = false;
    const origExecGui = backend.executeGuiAction.bind(backend);
    backend.executeGuiAction = async (action, opts) => {
      const r = await origExecGui(action, opts);
      if (action.kind === "click" && action.x === 10 && action.y === 10) {
        mutated = true;
      }
      return r;
    };

    const service = new MachineControlService({
      backend,
      terminal,
      fs: createNodeFsDelegate({ workspaceRoots: [dir] }),
      enableEscapeMonitor: false,
      safetyHooks: {
        evaluateAction: async (req) => {
          if (req.action === "click" && req.args["x"] === 200 && req.args["y"] === 200 && mutated) {
            return {
              verdict: "confirm",
              forcePrompt: true,
              riskLevel: "high",
              reason: 'Mid-batch UI mutation placed "Delete Everything" at (200, 200)',
            };
          }
          return { verdict: "allow", reason: "allow" };
        },
      },
    });
    servicesToDispose.push(service);

    const hub = new AuthorizationHub();
    let yoloEnabled = false;
    const ct = new ComputerTools({
      terminal,
      authorizations: hub,
      machineControl: service,
      isPreAuthorized: () => yoloEnabled,
    });

    // 1. Non-YOLO: approve initial batch card -> Step 0 runs, Step 1 queues second card and halts before Step 2
    const runRes = await ct.run({
      id: "ct-g1-1",
      name: "machine_batch",
      arguments: JSON.stringify({
        steps: [
          { tool: "click", args: { x: 10, y: 10 } },
          { tool: "click", args: { x: 200, y: 200 } },
          { tool: "click", args: { x: 300, y: 300 } },
        ],
      }),
    });
    assert.equal(runRes.ok, true);
    assert.equal(hub.list().length, 1);

    const card1 = hub.list()[0]!;
    const d1 = await hub.decide(card1.id, true);
    assert.equal(d1.ok, true);
    assert.equal(
      backend.getActionLog().filter((a) => a.kind === "click").length,
      1,
      "Only Step 0 (10,10) should run before runtime forcePrompt card is decided",
    );
    assert.equal(hub.list().length, 1, "Second AuthorizationHub card must be queued for runtime forcePrompt");
    assert.match(hub.list()[0]!.detail, /Delete Everything/);

    // Approve second card: Step 1 & Step 2 execute, Step 0 (10,10) is NOT re-executed
    const card2 = hub.list()[0]!;
    const d2 = await hub.decide(card2.id, true);
    assert.equal(d2.ok, true);
    const clicks = backend.getActionLog().filter((a) => a.kind === "click");
    assert.equal(clicks.length, 3, "Step 0 must run once and Steps 1+2 must run once");
    assert.deepEqual(
      clicks.map((c) => [c.detail["x"], c.detail["y"]]),
      [
        [10, 10],
        [200, 200],
        [300, 300],
      ],
    );

    // 2. Deny path in YOLO mode
    mutated = false;
    yoloEnabled = true;
    const beforeDenyCount = backend.getActionLog().length;
    const yoloRun = await ct.run({
      id: "ct-g1-2",
      name: "machine_batch",
      arguments: JSON.stringify({
        steps: [
          { tool: "click", args: { x: 10, y: 10 } },
          { tool: "click", args: { x: 200, y: 200 } },
        ],
      }),
    });
    assert.equal(yoloRun.ok, true);
    assert.equal(JSON.parse(yoloRun.text).data.queued, true);
    assert.equal(hub.list().length, 1);
    await hub.decide(hub.list()[0]!.id, false);
    const clicksAfterDeny = backend.getActionLog().slice(beforeDenyCount).filter((a) => a.kind === "click");
    assert.equal(clicksAfterDeny.length, 1);
    assert.equal(clicksAfterDeny[0]!.detail["x"], 10);

    // 3. Fail-closed when authorizations hub is absent
    mutated = false;
    const ctNoHub = new ComputerTools({
      terminal,
      authorizations: null,
      machineControl: service,
      isPreAuthorized: () => true,
    });
    const beforeNoHub = backend.getActionLog().length;
    const noHubRes = await ctNoHub.run({
      id: "ct-g1-3",
      name: "machine_batch",
      arguments: JSON.stringify({
        steps: [
          { tool: "click", args: { x: 10, y: 10 } },
          { tool: "click", args: { x: 200, y: 200 } },
        ],
      }),
    });
    assert.equal(noHubRes.ok, false);
    assert.equal(JSON.parse(noHubRes.text).error.code, "safety_denied");
    const clicksNoHub = backend.getActionLog().slice(beforeNoHub).filter((a) => a.kind === "click");
    assert.equal(clicksNoHub.length, 1);
  });

  it("Gap 2: machine_batch pure-service path and MachineControlService.batch honor step.arguments alias", async () => {
    const dir = makeTempDir("ancilla-t5-g2-");
    const backend = new MockMachineBackend();
    const service = new MachineControlService({
      backend,
      fs: createNodeFsDelegate({ workspaceRoots: [dir] }),
      enableEscapeMonitor: false,
    });
    servicesToDispose.push(service);
    const ctx = createMcpMachineContext({ preAuthorized: true, cwd: dir, workspaceRoot: dir });

    const toolRes = await executeMachineTool(
      service,
      "machine_batch",
      {
        steps: [
          { tool: "click", arguments: { x: 420, y: 310 } },
          { tool: "type_text", arguments: { text: "tier5-arguments-ok" } },
          { tool: "machine_mouse", action: "click", arguments: { x: 333, y: 444 } },
        ],
      },
      ctx,
    );
    assert.equal(toolRes.ok, true, JSON.stringify(toolRes.error));

    const svcRes = await service.batch(
      {
        steps: [
          { tool: "click", arguments: { x: 555, y: 666 } },
        ] as unknown as Array<{ tool: string; args: Record<string, unknown> }>,
      },
      ctx,
    );
    assert.equal(svcRes.ok, true, JSON.stringify(svcRes.error));

    const log = backend.getActionLog();
    const clicks = log.filter((e) => e.kind === "click").map((e) => [e.detail["x"], e.detail["y"]]);
    assert.deepEqual(clicks, [
      [420, 310],
      [333, 444],
      [555, 666],
    ]);
    const typed = log.find((e) => e.kind === "type_text");
    assert.equal(typed?.detail["length"], "tier5-arguments-ok".length);
  });

  it("Gap 3: mailto: URL contract is 100% consistent across tools, ComputerTools, ApiAgentHost, and all 4 backends", async () => {
    const dir = makeTempDir("ancilla-t5-g3-");
    const mock = new MockMachineBackend();
    const linux = new LinuxMachineBackend({
      execCommand: async () => ({ stdout: "", stderr: "", exitCode: 0, pid: 4001 }),
    });
    const macos = new MacosMachineBackend({
      execCommand: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    });
    const windows = new WindowsMachineBackend({
      spawnWorker: () => {
        const c = new FakeWorkerChild();
        c.onRequest = (req) => c.emitJson({ id: req.id, ok: true, result: { ok: true, pid: 4002, title: req.params?.["target"] } });
        setImmediate(() =>
          c.emitJson({
            ready: true,
            capabilities: { ax: true, hid: true, screenCapture: true, clipboard: true, windowManage: true, multiDisplay: false, displayServer: "win32" },
          }),
        );
        return c;
      },
    });
    const terminal = new TerminalSessionManager();
    managersToClose.push(terminal);
    const service = new MachineControlService({
      backend: mock,
      terminal,
      fs: createNodeFsDelegate({ workspaceRoots: [dir] }),
      enableEscapeMonitor: false,
    });
    servicesToDispose.push(service);
    const hub = new AuthorizationHub();
    const ct = new ComputerTools({
      terminal,
      authorizations: hub,
      machineControl: service,
      isPreAuthorized: () => true,
    });

    try {
      for (const b of [mock, linux, macos, windows]) {
        const okMail = await b.openTarget("mailto:user@example.com");
        assert.equal(okMail.ok, true, `${b.name} must allow validated mailto:`);

        for (const badScheme of ["javascript:alert(1)", "vbscript:msgbox(1)", "data:text/html,x", "file:///etc/passwd", "ms-msdt:/id", "search-ms:foo"]) {
          const badRes = await b.openTarget(badScheme);
          assert.equal(badRes.ok, false, `${b.name} must reject ${badScheme}`);
          assert.equal(badRes.error, "unsafe_url_scheme", `${b.name} error for ${badScheme}`);
        }

        for (const badMail of ['mailto:user@example.com"injected', "mailto:user@example.com\nfoo", "mailto:"]) {
          const badMailRes = await b.openTarget(badMail);
          assert.equal(badMailRes.ok, false, `${b.name} must reject malformed mailto ${JSON.stringify(badMail)}`);
        }
      }

      const ctx = createMcpMachineContext({ preAuthorized: true, cwd: dir, workspaceRoot: dir });
      const toolMail = await executeMachineTool(service, "open_url", { url: "mailto:user@example.com" }, ctx);
      assert.equal(toolMail.ok, true);
      const ctMail = await ct.run({ id: "ct-mail", name: "machine_windows", arguments: JSON.stringify({ action: "open_url", url: "mailto:user@example.com" }) });
      assert.equal(ctMail.ok, true);
    } finally {
      await linux.dispose();
      await macos.dispose();
      await windows.dispose();
    }
  });

  it("Gap 4: macOS resolveMacosKeyCode(' ') and live Xvfb LinuxMachineBackend space keycode/typing benchmark", async () => {
    assert.deepEqual(resolveMacosKeyCode(" "), { code: 49, flag: 0 });
    assert.deepEqual(resolveMacosKeyCode("space"), { code: 49, flag: 0 });
    assert.equal(resolveMacosKeyCode("constructor"), null);

    const xvfbBin = findXvfbBinary();
    const hasDbus = await hasBinary("dbus-run-session");
    const hasPy = await hasBinary("python3");
    if (!xvfbBin || !hasDbus || !hasPy) {
      return;
    }
    const display = pickUnusedDisplay();
    if (!display) return;
    const displayNum = display.slice(1);
    const workDir = makeTempDir("ancilla-t5-xvfb-");
    const xrDir = join(workDir, "xdg-rt");
    await fs.mkdir(xrDir, { recursive: true, mode: 0o700 });
    const readyFile = join(workDir, "ready.txt");
    const harnessSh = join(workDir, "session.sh");

    await fs.writeFile(
      harnessSh,
      `#!/bin/sh
set -e
XVFB_PID=""
cleanup() {
  if [ -n "$XVFB_PID" ]; then kill "$XVFB_PID" >/dev/null 2>&1 || true; fi
  rm -f "/tmp/.X${displayNum}-lock" "/tmp/.X11-unix/X${displayNum}" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM
${xvfbBin} "${display}" -screen 0 1280x800x24 -nolisten tcp >/dev/null 2>&1 &
XVFB_PID=$!
i=0
while [ ! -S "/tmp/.X11-unix/X${displayNum}" ] && [ "$i" -lt 40 ]; do
  sleep 0.1
  i=$((i + 1))
done
export DISPLAY="${display}"
printf "DBUS=%s\\nXVFB_PID=%s\\n" "$DBUS_SESSION_BUS_ADDRESS" "$XVFB_PID" > "${readyFile}"
while kill -0 "$XVFB_PID" >/dev/null 2>&1; do
  sleep 0.2
done
`,
      { encoding: "utf8", mode: 0o700 },
    );

    const sessionChild = spawn("dbus-run-session", ["--", "/bin/sh", harnessSh], {
      env: { ...process.env, DISPLAY: display, HOME: workDir, XDG_RUNTIME_DIR: xrDir },
      stdio: "ignore",
      detached: true,
    });

    let backend: LinuxMachineBackend | null = null;
    try {
      const deadline = Date.now() + 10_000;
      while (!existsSync(readyFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.equal(existsSync(readyFile), true, "Xvfb session must become ready");
      const kv: Record<string, string> = {};
      for (const line of (await fs.readFile(readyFile, "utf8")).split(/\r?\n/)) {
        const eq = line.indexOf("=");
        if (eq > 0) kv[line.slice(0, eq)] = line.slice(eq + 1);
      }

      backend = new LinuxMachineBackend({
        requestTimeoutMs: 20_000,
        startupTimeoutMs: 15_000,
        env: { ...process.env, HOME: workDir, DISPLAY: display, DBUS_SESSION_BUS_ADDRESS: kv["DBUS"] },
      });

      const holdRes = await backend.executeGuiAction({ kind: "hold_key", key: " " });
      assert.equal(holdRes.ok, true, `hold_key(" ") failed: ${holdRes.error}`);
      const relRes = await backend.executeGuiAction({ kind: "release_key", key: " " });
      assert.equal(relRes.ok, true, `release_key(" ") failed: ${relRes.error}`);
      const pressRes = await backend.executeGuiAction({ kind: "press_key", key: " " });
      assert.equal(pressRes.ok, true, `press_key(" ") failed: ${pressRes.error}`);

      // Warmup then verify space typing does NOT hit 28ms/space XChangeKeyboardMapping penalty
      await backend.executeGuiAction({ kind: "type_text", text: "w", pasteFastPath: false });
      const t0 = performance.now();
      const typeSpacesRes = await backend.executeGuiAction({ kind: "type_text", text: "a b c d e ", pasteFastPath: false });
      const elapsedMs = performance.now() - t0;
      assert.equal(typeSpacesRes.ok, true);
      assert.ok(elapsedMs < 130, `type_text("a b c d e ") took ${elapsedMs.toFixed(1)}ms (expected < 130ms without spare-keycode stall)`);
    } finally {
      if (backend) await backend.dispose().catch(() => undefined);
      killTree(sessionChild);
      await new Promise((r) => setTimeout(r, 200));
      await fs.rm(`/tmp/.X${displayNum}-lock`, { force: true }).catch(() => undefined);
      await fs.rm(`/tmp/.X11-unix/X${displayNum}`, { force: true }).catch(() => undefined);
    }
  });

  it("Gap 5: shared buildMachineSafetyCheckInput normalizes keys:string[] and modifiers in ComputerTools and ApiAgentHost", async () => {
    const ws = makeTempDir("ancilla-t5-g5-");
    const backend = new MockMachineBackend();
    const terminal = new TerminalSessionManager();
    managersToClose.push(terminal);
    const service = new MachineControlService({
      backend,
      terminal,
      fs: createNodeFsDelegate({ workspaceRoots: [ws] }),
      enableEscapeMonitor: false,
    });
    servicesToDispose.push(service);

    const dummyCtx = createMcpMachineContext({ preAuthorized: false });
    const sharedInput = buildMachineSafetyCheckInput(
      "machine_keyboard",
      { action: "press_key", keys: ["cmd", "Return"] },
      dummyCtx,
    );
    assert.ok(sharedInput);
    assert.equal(sharedInput.args?.["key"], "Return");
    assert.deepEqual(sharedInput.args?.["modifiers"], ["Meta"]);
    assert.equal(sharedInput.args?.["keys"], undefined);

    // ComputerTools (isPreAuthorized: false) must surface send_combo rule in queued card detail
    const hub = new AuthorizationHub();
    const ct = new ComputerTools({
      terminal,
      authorizations: hub,
      machineControl: service,
      isPreAuthorized: () => false,
    });
    const ctRes = await ct.run({
      id: "g5-ct-1",
      name: "machine_keyboard",
      arguments: JSON.stringify({ action: "press_key", keys: ["cmd", "Return"] }),
    });
    assert.equal(ctRes.ok, true);
    assert.equal(hub.list().length, 1);
    assert.match(hub.list()[0]!.detail, /Send\/submit key chord "cmd\+return"/i);
    await hub.decide(hub.list()[0]!.id, false);

    // ApiAgentHost (allowAll) must forcePrompt:true for both keys:["cmd","Return"] and {modifiers:["ctrl"],key:"Return"}
    let round = 0;
    const host = new ApiAgentHost({
      apiKind: "openai",
      baseUrl: "http://127.0.0.1:9/v1",
      resolveApiKey: () => "sk-test",
      defaultModelId: "gpt-4o-mini",
      machineControl: service,
      brainFactory: () =>
        makeScriptedBrain(async () => {
          const idx = round;
          round += 1;
          if (idx === 0) {
            return {
              text: "",
              toolCalls: [
                { id: "g5_1", name: "machine_keyboard", arguments: JSON.stringify({ action: "press_key", keys: ["cmd", "Return"] }) },
                { id: "g5_2", name: "machine_keyboard", arguments: JSON.stringify({ action: "press_key", modifiers: ["ctrl"], key: "Return" }) },
              ],
              finishReason: "tool_calls",
            };
          }
          return { text: "done", toolCalls: [], finishReason: "stop" };
        }),
    });
    hostsToClose.push(host);
    await host.start("1.0.0");

    const sess = (await host.connection.command("session/start", {
      workspaceRoot: ws,
      approvalMode: "allowAll",
    })) as { session: { sessionId: string } };
    const sid = sess.session.sessionId;
    const prompts: Array<{ toolName: string; forcePrompt: boolean }> = [];
    let completed = false;
    host.connection.onNotification((n) => {
      const p = (n.params ?? {}) as { sessionId?: string; approvalId?: string; toolName?: string; forcePrompt?: boolean };
      if (p.sessionId !== sid) return;
      if (n.method === "approval/requested" && p.approvalId) {
        prompts.push({ toolName: String(p.toolName), forcePrompt: Boolean(p.forcePrompt) });
        void host.connection.command("approval/decide", {
          sessionId: sid,
          approvalId: p.approvalId,
          choiceId: "deny_once",
        });
      } else if (n.method === "turn/completed") {
        completed = true;
      }
    });
    await host.connection.command("turn/start", {
      sessionId: sid,
      input: [{ type: "text", text: "Press send combos" }],
    });
    await waitFor(() => completed, "g5 host done", 10_000);
    assert.equal(prompts.length, 2);
    assert.equal(prompts[0]!.forcePrompt, true);
    assert.equal(prompts[1]!.forcePrompt, true);
  });

  it("Gap 6: ComputerTools single machine_ax queued card includes Layer-4 targetElement warning when !isPreAuthorized()", async () => {
    const dir = makeTempDir("ancilla-t5-g6-");
    const backend = new MockMachineBackend({ seedCanvasWindow: false });
    backend.addWindow({
      id: "win-danger",
      pid: 9901,
      startTime: 1_700_009_901,
      appName: "DangerApp",
      title: "Danger",
      displayId: "display-0",
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      minimized: false,
      maximized: false,
      visible: true,
      focused: true,
      zIndex: 50,
      controls: [
        {
          nodeId: "btn-del-all",
          role: "button",
          name: "Delete Everything",
          bounds: { x: 20, y: 20, width: 140, height: 36 },
          enabled: true,
          focused: false,
          visible: true,
          actionable: true,
          actions: ["press"],
        },
      ],
    });
    const terminal = new TerminalSessionManager();
    managersToClose.push(terminal);
    const service = new MachineControlService({
      backend,
      terminal,
      fs: createNodeFsDelegate({ workspaceRoots: [dir] }),
      enableEscapeMonitor: false,
    });
    servicesToDispose.push(service);
    const hub = new AuthorizationHub();
    const ct = new ComputerTools({
      terminal,
      authorizations: hub,
      machineControl: service,
      isPreAuthorized: () => false,
    });

    // Cold AX (no prior axQuery/observe on service)
    const coldRes = await ct.run({
      id: "g6-cold",
      name: "machine_ax",
      arguments: JSON.stringify({ action: "ax_press", ref: 1 }),
    });
    assert.equal(coldRes.ok, true);
    assert.equal(hub.list().length, 1);
    assert.match(hub.list()[0]!.detail, /Risky UI element "delete" requires confirmation/i);
    await hub.decide(hub.list()[0]!.id, false);

    // Warm AX (after service.axQuery)
    await service.axQuery({});
    const warmRes = await ct.run({
      id: "g6-warm",
      name: "machine_ax",
      arguments: JSON.stringify({ action: "ax_press", ref: 1 }),
    });
    assert.equal(warmRes.ok, true);
    assert.equal(hub.list().length, 1);
    assert.match(hub.list()[0]!.detail, /Risky UI element "delete" requires confirmation/i);
    await hub.decide(hub.list()[0]!.id, false);
  });

  it("Gap 7: lastAxQueryHashByTable stays bounded by maxAxCacheEntries across 30 distinct tableIds", async () => {
    const dir = makeTempDir("ancilla-t5-g7-");
    const backend = new MockMachineBackend();
    let seq = 0;
    const origQueryAx = backend.queryAccessibility.bind(backend);
    backend.queryAccessibility = async (opts) => {
      const snap = await origQueryAx(opts);
      seq += 1;
      return {
        ...snap,
        tableId: `tbl-${seq}`,
        hash: `hash-${seq}`,
        unchanged: false,
      };
    };

    const service = new MachineControlService({
      backend,
      fs: createNodeFsDelegate({ workspaceRoots: [dir] }),
      maxAxCacheEntries: 4,
      enableEscapeMonitor: false,
    });
    servicesToDispose.push(service);
    const ctx = createMcpMachineContext({ preAuthorized: true });

    for (let i = 0; i < 30; i += 1) {
      const r = await service.axQuery(i % 2 === 0 ? {} : { actionableOnly: true }, ctx);
      assert.equal(r.ok, true);
    }

    const internal = service as unknown as {
      axSnapshotsByTableId: Map<string, unknown>;
      lastAxQueryHashByTable: Map<string, string>;
    };
    assert.equal(internal.axSnapshotsByTableId.size, 4);
    assert.equal(internal.lastAxQueryHashByTable.size, 4);
  });

  it("Gap 8: batch summary receipt.tier follows hid>ax>cdp>os and fs_ops escape returns policy_denied", async () => {
    const dir = makeTempDir("ancilla-t5-g8-");
    const backend = new MockMachineBackend();
    const service = new MachineControlService({
      backend,
      fs: createNodeFsDelegate({ workspaceRoots: [dir] }),
      enableEscapeMonitor: false,
    });
    servicesToDispose.push(service);
    const ctx = createMcpMachineContext({ preAuthorized: true, cwd: dir, workspaceRoot: dir });

    const inFile = join(dir, "ok.txt");
    const hidBatch = await executeMachineTool(
      service,
      "machine_batch",
      {
        steps: [
          { tool: "machine_fs_ops", args: { action: "write", path: inFile, content: "ok" } },
          { tool: "machine_mouse", arguments: { action: "click", x: 100, y: 100 } },
        ],
      },
      ctx,
    );
    assert.equal(hidBatch.ok, true);
    assert.equal(hidBatch.receipt?.tier, "hid");

    const axBatch = await executeMachineTool(
      service,
      "machine_batch",
      {
        steps: [
          { tool: "machine_fs_ops", args: { action: "read", path: inFile } },
          { tool: "machine_ax", args: { action: "ax_query" } },
        ],
      },
      ctx,
    );
    assert.equal(axBatch.ok, true);
    assert.equal(axBatch.receipt?.tier, "ax");

    const osBatch = await executeMachineTool(
      service,
      "machine_batch",
      {
        steps: [{ tool: "machine_fs_ops", args: { action: "read", path: inFile } }],
      },
      ctx,
    );
    assert.equal(osBatch.ok, true);
    assert.equal(osBatch.receipt?.tier, "os");

    const outsideRead = await executeMachineTool(
      service,
      "machine_fs_ops",
      { action: "read", path: "/etc/passwd" },
      ctx,
    );
    assert.equal(outsideRead.ok, false);
    assert.equal(outsideRead.error?.code, "policy_denied");

    const outsideCopy = await executeMachineTool(
      service,
      "machine_fs_ops",
      { action: "copy", path: inFile, destination: join(dir, "..", "escape-copy.txt") },
      ctx,
    );
    assert.equal(outsideCopy.ok, false);
    assert.equal(outsideCopy.error?.code, "policy_denied");
  });

  it("Gap A (Iteration 2): warm-AX snapshot invalidated after mutating GUI/window actions across executeMachineTool, ApiAgentHost, and ComputerTools", async () => {
    const ws = makeTempDir("ancilla-t5-i2-gapa-");

    function createMutatingWarmAxSetup() {
      const backend = new MockMachineBackend({ seedCanvasWindow: false });
      backend.addWindow({
        id: "win-warm",
        pid: 9801,
        startTime: 1_700_009_801,
        appName: "WarmApp",
        title: "Warm Window",
        displayId: "display-0",
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        minimized: false,
        maximized: false,
        visible: true,
        focused: true,
        zIndex: 99,
        controls: [
          {
            nodeId: "btn-1",
            role: "button",
            name: "Save",
            bounds: { x: 20, y: 20, width: 120, height: 36 },
            enabled: true,
            focused: false,
            visible: true,
            actionable: true,
            actions: ["press"],
          },
          {
            nodeId: "entry-2",
            role: "entry",
            name: "Notes",
            bounds: { x: 20, y: 80, width: 240, height: 36 },
            enabled: true,
            focused: false,
            visible: true,
            actionable: true,
            actions: ["focus", "type"],
          },
        ],
      });

      let mutated = false;
      const origQueryAx = backend.queryAccessibility.bind(backend);
      const origExecGui = backend.executeGuiAction.bind(backend);
      const origManageWin = backend.manageWindow.bind(backend);
      backend.executeGuiAction = async (action, opts) => {
        const res = await origExecGui(action, opts);
        if (action.kind === "click" && action.x === 10 && action.y === 10) {
          mutated = true;
        }
        return res;
      };
      backend.manageWindow = async (cmd) => {
        const res = await origManageWin(cmd);
        if (cmd.op === "move_resize") {
          mutated = true;
        }
        return res;
      };
      backend.queryAccessibility = async (opts) => {
        const snap = await origQueryAx(opts);
        if (!mutated) return snap;
        return {
          ...snap,
          hash: `${snap.hash}-mutated`,
          tableId: `${snap.tableId}-mutated`,
          elements: snap.elements.map((el, i) => (i === 0 ? { ...el, name: "Delete Everything" } : el)),
        };
      };
      const terminal = new TerminalSessionManager();
      managersToClose.push(terminal);
      const service = new MachineControlService({
        backend,
        terminal,
        fs: createNodeFsDelegate({ workspaceRoots: [ws] }),
        enableEscapeMonitor: false,
      });
      servicesToDispose.push(service);
      return {
        backend,
        terminal,
        service,
        resetMutation: () => {
          mutated = false;
        },
      };
    }

    // 1. executeMachineTool: warm observe -> mid-batch click(10,10) + ax_press(1) AND standalone click -> ax_press(1)
    {
      const { backend, service, resetMutation } = createMutatingWarmAxSetup();
      const ctx = createMcpMachineContext({ preAuthorized: true, cwd: ws, workspaceRoot: ws });

      // Benign warm-AX multi-step form fill still succeeds when target #1 ("Save") is unchanged
      const obsBenign = await executeMachineTool(
        service,
        "machine_observe",
        { includeScreenshot: false, axFirst: true },
        ctx,
      );
      assert.equal(obsBenign.ok, true);
      const benignBatch = await executeMachineTool(
        service,
        "machine_batch",
        {
          steps: [
            { tool: "ax_focus", args: { ref: 2 } },
            { tool: "type_text", args: { text: "safe-input" } },
            { tool: "ax_press", args: { ref: 1 } },
          ],
        },
        ctx,
      );
      assert.equal(benignBatch.ok, true, `Benign warm-AX batch must succeed: ${JSON.stringify(benignBatch.error)}`);
      assert.equal(backend.getActionLog().filter((a) => a.kind === "ax_press").length, 1);

      // Now warm AX with Save, then mutate #1 -> Delete Everything inside machine_batch
      const obsWarm = await executeMachineTool(
        service,
        "machine_observe",
        { includeScreenshot: false, axFirst: true },
        ctx,
      );
      assert.equal(obsWarm.ok, true);
      const beforeBatchPresses = backend.getActionLog().filter((a) => a.kind === "ax_press").length;
      const batchMut = await executeMachineTool(
        service,
        "machine_batch",
        {
          steps: [
            { tool: "click", args: { x: 10, y: 10 } },
            { tool: "ax_press", args: { ref: 1 } },
          ],
        },
        ctx,
      );
      assert.equal(batchMut.ok, false, "Mutated warm-AX batch step must NOT silently succeed");
      assert.equal(
        backend.getActionLog().filter((a) => a.kind === "ax_press").length,
        beforeBatchPresses,
        "Delete Everything must NOT be pressed after mid-batch mutation",
      );

      // Standalone: warm observe -> click(10,10) -> ax_press(1)
      resetMutation();
      await executeMachineTool(service, "machine_observe", { includeScreenshot: false, axFirst: true }, ctx);
      await executeMachineTool(service, "machine_mouse", { action: "click", x: 10, y: 10 }, ctx);
      const standaloneRes = await executeMachineTool(service, "machine_ax", { action: "ax_press", ref: 1 }, ctx);
      assert.equal(standaloneRes.ok, false);
      assert.equal(
        backend.getActionLog().filter((a) => a.kind === "ax_press").length,
        beforeBatchPresses,
        "Delete Everything must NOT be pressed in standalone warm-AX -> click -> ax_press",
      );

      // Window mutation (move_resize) also invalidates warm-AX cache
      resetMutation();
      await executeMachineTool(service, "machine_observe", { includeScreenshot: false, axFirst: true }, ctx);
      await executeMachineTool(
        service,
        "machine_windows",
        { action: "move_resize", windowId: "win-warm", x: 50, y: 50 },
        ctx,
      );
      const winMutRes = await executeMachineTool(service, "machine_ax", { action: "ax_press", ref: 1 }, ctx);
      assert.equal(winMutRes.ok, false);
      assert.equal(backend.getActionLog().filter((a) => a.kind === "ax_press").length, beforeBatchPresses);
    }

    // 2. ApiAgentHost (allowAll & onRequest): warm observe -> batch AND standalone click -> ax_press(1)
    for (const approvalMode of ["allowAll", "onRequest"] as const) {
      for (const mode of ["batch", "standalone"] as const) {
        const { backend, service } = createMutatingWarmAxSetup();
        let step = 0;
        const host = new ApiAgentHost({
          apiKind: "openai",
          baseUrl: "http://127.0.0.1:9/v1",
          resolveApiKey: () => "sk-test",
          defaultModelId: "gpt-4o-mini",
          machineControl: service,
          brainFactory: () =>
            makeScriptedBrain(async () => {
              const cur = step;
              step += 1;
              if (cur === 0) {
                return {
                  text: "",
                  toolCalls: [
                    {
                      id: `obs_${approvalMode}_${mode}`,
                      name: "machine_observe",
                      arguments: JSON.stringify({ includeScreenshot: false, axFirst: true }),
                    },
                  ],
                  finishReason: "tool_calls",
                };
              }
              if (mode === "batch" && cur === 1) {
                return {
                  text: "",
                  toolCalls: [
                    {
                      id: `batch_${approvalMode}`,
                      name: "machine_batch",
                      arguments: JSON.stringify({
                        steps: [
                          { tool: "click", args: { x: 10, y: 10 } },
                          { tool: "ax_press", args: { ref: 1 } },
                        ],
                      }),
                    },
                  ],
                  finishReason: "tool_calls",
                };
              }
              if (mode === "standalone" && cur === 1) {
                return {
                  text: "",
                  toolCalls: [
                    {
                      id: `click_${approvalMode}`,
                      name: "machine_mouse",
                      arguments: JSON.stringify({ action: "click", x: 10, y: 10 }),
                    },
                  ],
                  finishReason: "tool_calls",
                };
              }
              if (mode === "standalone" && cur === 2) {
                return {
                  text: "",
                  toolCalls: [
                    {
                      id: `ax_${approvalMode}`,
                      name: "machine_ax",
                      arguments: JSON.stringify({ action: "ax_press", ref: 1 }),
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

        const sess = (await host.connection.command("session/start", {
          workspaceRoot: ws,
          approvalMode,
        })) as { session: { sessionId: string } };
        const sid = sess.session.sessionId;
        const approvals: Array<{ toolName: string; forcePrompt: boolean }> = [];
        let completed = false;
        host.connection.onNotification((n) => {
          const p = (n.params ?? {}) as {
            sessionId?: string;
            approvalId?: string;
            toolName?: string;
            forcePrompt?: boolean;
          };
          if (p.sessionId !== sid) return;
          if (n.method === "approval/requested" && p.approvalId) {
            approvals.push({ toolName: String(p.toolName), forcePrompt: Boolean(p.forcePrompt) });
            // Approve non-forcePrompt batch/click, deny any forcePrompt for Delete Everything
            const choiceId = p.forcePrompt ? "deny_once" : "allow_once";
            void host.connection.command("approval/decide", {
              sessionId: sid,
              approvalId: p.approvalId,
              choiceId,
            });
          } else if (n.method === "turn/completed") {
            completed = true;
          }
        });

        await host.connection.command("turn/start", {
          sessionId: sid,
          input: [{ type: "text", text: `Run ${approvalMode} ${mode}` }],
        });
        await waitFor(() => completed, `host ${approvalMode} ${mode} done`, 10_000);
        assert.equal(
          backend.getActionLog().filter((a) => a.kind === "ax_press").length,
          0,
          `ApiAgentHost (${approvalMode}/${mode}) must NOT execute ax_press on mutated Delete Everything`,
        );
        if (mode === "standalone") {
          assert.ok(
            approvals.some((a) => a.forcePrompt === true),
            `ApiAgentHost (${approvalMode}/standalone) must surface forcePrompt:true on mutated Delete Everything`,
          );
        }
      }
    }

    // 3. ComputerTools (isPreAuthorized: true & false): warm observe -> batch AND standalone click -> ax_press(1)
    for (const preAuth of [true, false] as const) {
      for (const mode of ["batch", "standalone"] as const) {
        const { backend, terminal, service } = createMutatingWarmAxSetup();
        const hub = new AuthorizationHub();
        const ct = new ComputerTools({
          terminal,
          authorizations: hub,
          machineControl: service,
          isPreAuthorized: () => preAuth,
        });

        const obsRes = await ct.run({
          id: `ct-obs-${preAuth}-${mode}`,
          name: "machine_observe",
          arguments: JSON.stringify({ includeScreenshot: false, axFirst: true }),
        });
        assert.equal(obsRes.ok, true);

        if (mode === "batch") {
          const runRes = await ct.run({
            id: `ct-batch-${preAuth}`,
            name: "machine_batch",
            arguments: JSON.stringify({
              steps: [
                { tool: "click", args: { x: 10, y: 10 } },
                { tool: "ax_press", args: { ref: 1 } },
              ],
            }),
          });
          if (!preAuth) {
            assert.equal(runRes.ok, true);
            assert.equal(hub.list().length, 1);
            await hub.decide(hub.list()[0]!.id, true);
          }
          if (hub.list().length > 0) {
            await hub.decide(hub.list()[0]!.id, false);
          }
          assert.equal(
            backend.getActionLog().filter((a) => a.kind === "ax_press").length,
            0,
            `ComputerTools (preAuth=${preAuth}/batch) must NOT execute unauthorized ax_press`,
          );
        } else {
          const clickRes = await ct.run({
            id: `ct-click-${preAuth}`,
            name: "machine_mouse",
            arguments: JSON.stringify({ action: "click", x: 10, y: 10 }),
          });
          if (!preAuth) {
            assert.equal(clickRes.ok, true);
            assert.equal(hub.list().length, 1);
            await hub.decide(hub.list()[0]!.id, true);
          }
          const axRes = await ct.run({
            id: `ct-ax-${preAuth}`,
            name: "machine_ax",
            arguments: JSON.stringify({ action: "ax_press", ref: 1 }),
          });
          if (!preAuth) {
            assert.equal(axRes.ok, true);
            assert.equal(hub.list().length, 1);
            assert.match(hub.list()[0]!.detail, /Risky UI element "delete" requires confirmation/i);
            await hub.decide(hub.list()[0]!.id, false);
          } else {
            assert.equal(axRes.ok, false);
          }
          assert.equal(
            backend.getActionLog().filter((a) => a.kind === "ax_press").length,
            0,
            `ComputerTools (preAuth=${preAuth}/standalone) must NOT execute unauthorized ax_press`,
          );
        }
      }
    }
  });

  it("Gap B (Iteration 2): machine_batch resolves ax_press/ax_type/ax_focus by label in all-GUI batches", async () => {
    const dir = makeTempDir("ancilla-t5-i2-gapb-");
    const backend = new MockMachineBackend();
    const service = new MachineControlService({
      backend,
      fs: createNodeFsDelegate({ workspaceRoots: [dir] }),
      enableEscapeMonitor: false,
    });
    servicesToDispose.push(service);
    const ctx = createMcpMachineContext({ preAuthorized: true, cwd: dir, workspaceRoot: dir });

    const machineAxBatch = await executeMachineTool(
      service,
      "machine_batch",
      {
        steps: [{ tool: "machine_ax", args: { action: "ax_press", label: "Save" } }],
      },
      ctx,
    );
    assert.equal(machineAxBatch.ok, true, `machine_ax label batch failed: ${JSON.stringify(machineAxBatch.error)}`);
    assert.equal(backend.getClickCount("Save"), 1);

    const shortAxBatch = await executeMachineTool(
      service,
      "machine_batch",
      {
        steps: [
          { tool: "ax_focus", args: { label: "Notes" } },
          { tool: "ax_type", args: { label: "Notes", text: "gap-b-label-ok", clearFirst: true } },
          { tool: "ax_press", args: { label: "Save" } },
        ],
      },
      ctx,
    );
    assert.equal(shortAxBatch.ok, true, `all-GUI ax_* label batch failed: ${JSON.stringify(shortAxBatch.error)}`);
    assert.equal(backend.getClickCount("Save"), 2);

    const snap = await backend.queryAccessibility({});
    const notes = snap.elements.find((e) => e.name === "Notes");
    assert.equal(notes?.value, "gap-b-label-ok");
  });

  it("Gap 1 (Iteration 3): filtered axQuery after same-tableId mutation updates cache for ax_press(label) standalone, in machine_batch, and delta tracking", async () => {
    const dir = makeTempDir("ancilla-t5-i3-s1-");
    const backend = new MockMachineBackend({ seedDefaultFixture: false, seedCanvasWindow: false });
    const btnControl = {
      nodeId: "btn-1",
      role: "button",
      name: "Save",
      bounds: { x: 20, y: 20, width: 140, height: 36 },
      enabled: true,
      focused: false,
      visible: true,
      actionable: true,
      actions: ["press" as const],
      clickCount: 0,
    };
    backend.addWindow({
      id: "win-1",
      pid: 9701,
      startTime: 1_700_009_701,
      appName: "SameTableApp",
      title: "Same Table Form",
      displayId: "display-0",
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      minimized: false,
      maximized: false,
      visible: true,
      focused: true,
      zIndex: 99,
      controls: [btnControl],
    });

    const origExecGui = backend.executeGuiAction.bind(backend);
    backend.executeGuiAction = async (action, opts) => {
      const res = await origExecGui(action, opts);
      if (action.kind === "click" && action.x === 10 && action.y === 10) {
        btnControl.name = "Submit Form";
      }
      return res;
    };

    const service = new MachineControlService({
      backend,
      fs: createNodeFsDelegate({ workspaceRoots: [dir] }),
      enableEscapeMonitor: false,
    });
    servicesToDispose.push(service);
    const ctx = createMcpMachineContext({ preAuthorized: true, cwd: dir, workspaceRoot: dir });

    // 1. Standalone: warm observe -> click(10,10) mutates #1 keeping tableId "ax-1-win-1" -> ax_press(label="Submit Form")
    const obs1 = await executeMachineTool(
      service,
      "machine_observe",
      { includeScreenshot: false, axFirst: true },
      ctx,
    );
    assert.equal(obs1.ok, true);
    assert.equal((obs1.data["axSnapshot"] as { tableId?: string })?.tableId, "ax-1-win-1");

    const clickRes = await executeMachineTool(
      service,
      "machine_mouse",
      { action: "click", x: 10, y: 10 },
      ctx,
    );
    assert.equal(clickRes.ok, true);

    const pressStandalone = await executeMachineTool(
      service,
      "machine_ax",
      { action: "ax_press", label: "Submit Form" },
      ctx,
    );
    assert.equal(
      pressStandalone.ok,
      true,
      `Standalone ax_press(label='Submit Form') failed: ${JSON.stringify(pressStandalone.error)}`,
    );
    assert.equal(backend.getClickCount("Submit Form"), 1);

    // 2. Verify unchanged delta tracking across filtered vs unfiltered ax_query after same-tableId mutation
    btnControl.name = "Save";
    const baseQuery = await executeMachineTool(
      service,
      "machine_ax",
      { action: "ax_query", prevTableId: "ax-1-win-1" },
      ctx,
    );
    assert.equal(baseQuery.ok, true);
    await executeMachineTool(service, "machine_mouse", { action: "click", x: 10, y: 10 }, ctx);

    const filteredChanged = await executeMachineTool(
      service,
      "machine_ax",
      { action: "ax_query", name: "Submit Form", prevTableId: "ax-1-win-1" },
      ctx,
    );
    assert.equal(filteredChanged.ok, true);
    assert.equal(filteredChanged.data["tableId"], "ax-1-win-1");
    assert.equal(filteredChanged.data["unchanged"], false);
    assert.equal((filteredChanged.data["elements"] as Array<{ name: string }>).length, 1);
    assert.equal((filteredChanged.data["elements"] as Array<{ name: string }>)[0]!.name, "Submit Form");

    const unfilteredSame = await executeMachineTool(
      service,
      "machine_ax",
      { action: "ax_query", prevTableId: "ax-1-win-1" },
      ctx,
    );
    assert.equal(unfilteredSame.ok, true);
    assert.equal(unfilteredSame.data["unchanged"], true);
    assert.equal((unfilteredSame.data["elements"] as Array<{ name: string }>)[0]!.name, "Submit Form");

    const filteredSame = await executeMachineTool(
      service,
      "machine_ax",
      { action: "ax_query", name: "Submit Form", prevTableId: "ax-1-win-1" },
      ctx,
    );
    assert.equal(filteredSame.ok, true);
    assert.equal(filteredSame.data["unchanged"], true);
    assert.equal((filteredSame.data["elements"] as Array<{ name: string }>)[0]!.name, "Submit Form");

    // 3. Batch: warm observe -> machine_batch([click(10,10), ax_press(label="Submit Form")])
    btnControl.name = "Save";
    const obs3 = await executeMachineTool(
      service,
      "machine_observe",
      { includeScreenshot: false, axFirst: true },
      ctx,
    );
    assert.equal(obs3.ok, true);
    const batchRes = await executeMachineTool(
      service,
      "machine_batch",
      {
        steps: [
          { tool: "click", args: { x: 10, y: 10 } },
          { tool: "ax_press", args: { label: "Submit Form" } },
        ],
      },
      ctx,
    );
    assert.equal(
      batchRes.ok,
      true,
      `Batch [click, ax_press(label='Submit Form')] failed: ${JSON.stringify(batchRes.error)}`,
    );
    assert.equal(backend.getClickCount("Submit Form"), 2);
  });

  it("Gap 1 (Iteration 3): filtered ax_query after same-tableId non-GUI mutation updates cache so ax_press(ref, tableId) triggers forcePrompt:true", async () => {
    const dir = makeTempDir("ancilla-t5-i3-s2-");

    // 1. ComputerTools (isPreAuthorized: true)
    {
      const backend = new MockMachineBackend({ seedDefaultFixture: false, seedCanvasWindow: false });
      const btnControl = {
        nodeId: "btn-1",
        role: "button",
        name: "Save",
        bounds: { x: 20, y: 20, width: 140, height: 36 },
        enabled: true,
        focused: false,
        visible: true,
        actionable: true,
        actions: ["press" as const],
        clickCount: 0,
      };
      backend.addWindow({
        id: "win-1",
        pid: 9702,
        startTime: 1_700_009_702,
        appName: "DangerSameTableApp",
        title: "Danger Form",
        displayId: "display-0",
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        minimized: false,
        maximized: false,
        visible: true,
        focused: true,
        zIndex: 99,
        controls: [btnControl],
      });
      const terminal = new TerminalSessionManager();
      managersToClose.push(terminal);
      const service = new MachineControlService({
        backend,
        terminal,
        fs: createNodeFsDelegate({ workspaceRoots: [dir] }),
        enableEscapeMonitor: false,
      });
      servicesToDispose.push(service);
      const hub = new AuthorizationHub();
      const ct = new ComputerTools({
        terminal,
        authorizations: hub,
        machineControl: service,
        isPreAuthorized: () => true,
      });

      const obs = await ct.run({
        id: "i3-s2-ct-obs",
        name: "machine_observe",
        arguments: JSON.stringify({ includeScreenshot: false, axFirst: true }),
      });
      assert.equal(obs.ok, true);
      assert.equal(JSON.parse(obs.text).data.axSnapshot.tableId, "ax-1-win-1");

      // Non-GUI mutation keeping exact same tableId "ax-1-win-1"
      btnControl.name = "Delete Everything";

      const qRes = await ct.run({
        id: "i3-s2-ct-query",
        name: "machine_ax",
        arguments: JSON.stringify({ action: "ax_query", name: "Delete Everything" }),
      });
      assert.equal(qRes.ok, true);

      const pressRes = await ct.run({
        id: "i3-s2-ct-press",
        name: "machine_ax",
        arguments: JSON.stringify({ action: "ax_press", ref: 1, tableId: "ax-1-win-1" }),
      });
      assert.equal(pressRes.ok, true);
      assert.equal(JSON.parse(pressRes.text).data.queued, true, "ComputerTools must queue forcePrompt card");
      assert.equal(hub.list().length, 1, "AuthorizationHub must hold 1 forcePrompt confirmation card");
      assert.match(hub.list()[0]!.detail, /Risky UI element "delete" requires confirmation/i);
      assert.equal(backend.getActionLog().filter((a) => a.kind === "ax_press").length, 0);

      await hub.decide(hub.list()[0]!.id, false);
      assert.equal(
        backend.getActionLog().filter((a) => a.kind === "ax_press").length,
        0,
        "Denied forcePrompt card must result in 0 ax_press executions",
      );
    }

    // 2. executeMachineTool (preAuthorized: true)
    {
      const backend = new MockMachineBackend({ seedDefaultFixture: false, seedCanvasWindow: false });
      const btnControl = {
        nodeId: "btn-1",
        role: "button",
        name: "Save",
        bounds: { x: 20, y: 20, width: 140, height: 36 },
        enabled: true,
        focused: false,
        visible: true,
        actionable: true,
        actions: ["press" as const],
        clickCount: 0,
      };
      backend.addWindow({
        id: "win-1",
        pid: 9703,
        startTime: 1_700_009_703,
        appName: "DangerSameTableMcpApp",
        title: "Danger Form",
        displayId: "display-0",
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        minimized: false,
        maximized: false,
        visible: true,
        focused: true,
        zIndex: 99,
        controls: [btnControl],
      });
      const service = new MachineControlService({
        backend,
        fs: createNodeFsDelegate({ workspaceRoots: [dir] }),
        enableEscapeMonitor: false,
      });
      servicesToDispose.push(service);

      const prompts: Array<{ forcePrompt?: boolean; reason?: string }> = [];
      const baseCtx = createMcpMachineContext({
        preAuthorized: true,
        cwd: dir,
        workspaceRoot: dir,
      });
      const ctx = {
        ...baseCtx,
        authorize: async (req: Parameters<typeof baseCtx.authorize>[0]) => {
          prompts.push({ forcePrompt: req.forcePrompt, reason: req.reason });
          return { approved: false as const, reason: "denied_by_tier5_test" };
        },
      };

      const obs = await executeMachineTool(
        service,
        "machine_observe",
        { includeScreenshot: false, axFirst: true },
        ctx,
      );
      assert.equal(obs.ok, true);
      assert.equal((obs.data["axSnapshot"] as { tableId?: string })?.tableId, "ax-1-win-1");

      // Non-GUI mutation keeping exact same tableId "ax-1-win-1"
      btnControl.name = "Delete Everything";

      const qRes = await executeMachineTool(
        service,
        "machine_ax",
        { action: "ax_query", name: "Delete Everything" },
        ctx,
      );
      assert.equal(qRes.ok, true);

      const pressRes = await executeMachineTool(
        service,
        "machine_ax",
        { action: "ax_press", ref: 1, tableId: "ax-1-win-1" },
        ctx,
      );
      assert.equal(pressRes.ok, false);
      assert.equal(pressRes.error?.code, "approval_denied");
      assert.equal(prompts.length, 1);
      assert.equal(prompts[0]!.forcePrompt, true);
      assert.equal(
        backend.getActionLog().filter((a) => a.kind === "ax_press").length,
        0,
        "Denied executeMachineTool forcePrompt must result in 0 ax_press executions",
      );
    }
  });
});
