import assert from "node:assert/strict";
import { lstat, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  MACHINE_TOOL_NAMES,
  MachineControlService,
  MachineSafetyGate,
  MockMachineBackend,
  computeSafetyHash,
  createMcpMachineContext,
  createNodeFsDelegate,
  encodePng,
  createRgba,
  executeMachineTool,
  getMachineToolDefinitions,
  resolveOpenTargetCandidate,
  toBrainToolSpecs,
  toMcpCallResult,
  toMcpToolDefinitions,
  toOpenAiToolDefinitions,
  type MachineCallerContext,
  type TerminalExecInput,
  type TerminalExecOutput,
  type TerminalOsDelegate,
  type TerminalSessionSummaryInfo,
  type TerminalStartInput,
} from "../src/machine/index.js";

function makeCtx(overrides: Partial<MachineCallerContext> = {}): MachineCallerContext {
  return {
    callerType: "thread",
    callerId: "test-tools-caller",
    preAuthorized: true,
    authorize: async () => ({ approved: true }),
    ...overrides,
  };
}

function createFakeTerminalDelegate(): TerminalOsDelegate {
  const sessions = new Map<string, TerminalSessionSummaryInfo & { buffer: string }>();
  let nextId = 1;
  return {
    async exec(input: TerminalExecInput): Promise<TerminalExecOutput> {
      const stdout = `exec:${input.command}@${input.cwd ?? "."}`;
      return {
        ok: true,
        exitCode: 0,
        signal: null,
        timedOut: false,
        durationMs: 4,
        cwd: input.cwd ?? process.cwd(),
        stdout,
        stderr: "",
        combined: stdout,
      };
    },
    async startSession(input: TerminalStartInput) {
      const id = `term_${nextId++}`;
      const summary: TerminalSessionSummaryInfo = {
        id,
        command: input.command,
        cwd: input.cwd ?? process.cwd(),
        pty: Boolean(input.pty),
        pid: 42420 + nextId,
        status: "running",
        exitCode: null,
        startedAt: new Date().toISOString(),
        endedAt: null,
        bufferedChars: 0,
        totalBytes: 0,
      };
      sessions.set(id, { ...summary, buffer: "ready\n" });
      return { summary, initialOutput: "ready\n" };
    },
    async writeSession(id: string, input: string) {
      const s = sessions.get(id);
      if (!s) throw new Error(`Unknown session ${id}`);
      s.buffer += input;
      s.bufferedChars = s.buffer.length;
      s.totalBytes += Buffer.byteLength(input);
      return { summary: { ...s }, output: input };
    },
    async readSession(id: string) {
      const s = sessions.get(id);
      if (!s) throw new Error(`Unknown session ${id}`);
      return { summary: { ...s }, output: s.buffer };
    },
    signalSession(id: string) {
      const s = sessions.get(id);
      if (!s) throw new Error(`Unknown session ${id}`);
      return { ...s };
    },
    killSession(id: string) {
      const s = sessions.get(id);
      if (!s) throw new Error(`Unknown session ${id}`);
      s.status = "exited";
      s.exitCode = 0;
      s.endedAt = new Date().toISOString();
      return { ...s };
    },
    listSessions() {
      return [...sessions.values()].map(({ buffer: _b, ...rest }) => rest);
    },
  };
}

function assertSixClockTimings(timings: Record<string, number> | undefined): void {
  assert.ok(timings && typeof timings === "object", "Expected receipt.timings");
  for (const key of ["gateMs", "leaseMs", "dispatchMs", "settleMs", "captureMs", "totalMs"]) {
    assert.equal(typeof timings[key], "number", `Missing timing clock ${key}`);
    assert.ok(Number.isFinite(timings[key]!) && timings[key]! >= 0, `Invalid timing ${key}=${timings[key]}`);
  }
}

describe("F14.1: machine/tools.ts — Unified Tool Definitions, Normalizers, Validation & NodeFsDelegate", () => {
  const tempDirs: string[] = [];
  const services: MachineControlService[] = [];

  afterEach(async () => {
    while (services.length > 0) {
      await services.pop()!.dispose().catch(() => undefined);
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  function createTestService(opts: { workspaceRoots?: string[] } = {}) {
    const backend = new MockMachineBackend();
    const service = new MachineControlService({
      backend,
      terminal: createFakeTerminalDelegate(),
      fs: createNodeFsDelegate({ workspaceRoots: opts.workspaceRoots }),
      enableEscapeMonitor: false,
    });
    services.push(service);
    return { backend, service };
  }

  it("exposes all 16 canonical tools with valid schemas and filters accurately by policy options", () => {
    const all = getMachineToolDefinitions();
    assert.equal(all.length, 16);
    assert.equal(MACHINE_TOOL_NAMES.size, 16);
    for (const def of all) {
      assert.ok(MACHINE_TOOL_NAMES.has(def.name));
      assert.ok(def.description.length > 10);
      assert.equal(def.parameters.type, "object");
      assert.equal(def.inputSchema.type, "object");
      assert.deepEqual(def.parameters, def.inputSchema);
    }

    const mcpDefs = toMcpToolDefinitions(all);
    const brainDefs = toBrainToolSpecs(all);
    const openAiDefs = toOpenAiToolDefinitions(all);
    assert.equal(mcpDefs.length, 16);
    assert.equal(brainDefs.length, 16);
    assert.equal(openAiDefs.length, 16);
    assert.equal(openAiDefs[0]!.type, "function");
    assert.equal(openAiDefs[0]!.function.parameters.type, "object");

    const ro = getMachineToolDefinitions({ readOnly: true });
    const roNames = new Set(ro.map((d) => d.name));
    assert.equal(roNames.has("machine_mouse"), false);
    assert.equal(roNames.has("machine_keyboard"), false);
    assert.equal(roNames.has("machine_batch"), false);
    assert.equal(roNames.has("machine_terminal_exec"), false);
    assert.equal(roNames.has("machine_terminal_session"), false);
    assert.equal(roNames.has("machine_observe"), true);
    assert.equal(roNames.has("machine_ax"), true);
    assert.deepEqual((ro.find((d) => d.name === "machine_ax")!.parameters.properties["action"] as { enum: string[] }).enum, ["ax_query"]);
    assert.deepEqual((ro.find((d) => d.name === "machine_windows")!.parameters.properties["action"] as { enum: string[] }).enum, ["list_windows"]);
    assert.deepEqual((ro.find((d) => d.name === "machine_clipboard")!.parameters.properties["action"] as { enum: string[] }).enum, ["read"]);
    assert.deepEqual((ro.find((d) => d.name === "machine_process")!.parameters.properties["action"] as { enum: string[] }).enum, ["list", "inspect"]);
    assert.deepEqual((ro.find((d) => d.name === "machine_emergency_stop")!.parameters.properties["action"] as { enum: string[] }).enum, ["trigger", "status"]);
    assert.deepEqual((ro.find((d) => d.name === "machine_fs_ops")!.parameters.properties["action"] as { enum: string[] }).enum, ["list", "stat", "read", "grep", "find"]);

    const noShell = getMachineToolDefinitions({ allowShell: false });
    assert.equal(noShell.some((d) => d.name === "machine_terminal_exec"), false);
    assert.equal(noShell.some((d) => d.name === "machine_terminal_session"), false);

    const noSig = getMachineToolDefinitions({ allowProcessSignal: false });
    assert.deepEqual((noSig.find((d) => d.name === "machine_process")!.parameters.properties["action"] as { enum: string[] }).enum, ["list", "inspect"]);

    const noGui = getMachineToolDefinitions({ allowGui: false });
    assert.equal(noGui.some((d) => d.name === "machine_observe"), false);
    assert.equal(noGui.some((d) => d.name === "machine_mouse"), false);
    assert.equal(noGui.some((d) => d.name === "machine_process"), true);
    assert.deepEqual((noGui.find((d) => d.name === "machine_wait_for")!.parameters.properties["kind"] as { enum: string[] }).enum, ["process_exit"]);

    const noEstop = getMachineToolDefinitions({ includeEmergencyStop: false });
    assert.equal(noEstop.some((d) => d.name === "machine_emergency_stop"), false);
  });

  it("handles machine_observe defaults, diff full-frame preservation, machine_inspect region, norm1000 pixel echo, and machine_ax normalization", async () => {
    const { service, backend } = createTestService();
    const ctx = makeCtx();

    const obsFull = await executeMachineTool(service, "machine_observe", {}, ctx);
    assert.equal(obsFull.ok, true);
    assert.equal(obsFull.images?.length, 1);
    assert.equal(obsFull.images![0]!.width, 1280);
    assert.equal(obsFull.images![0]!.height, 800);
    assertSixClockTimings(obsFull.receipt?.timings as Record<string, number>);

    const obsAxOnly = await executeMachineTool(service, "machine_observe", { axFirst: true }, ctx);
    assert.equal(obsAxOnly.ok, true);
    assert.equal(obsAxOnly.images?.length ?? 0, 0);
    assert.equal(obsAxOnly.data["screenshotSkipped"], true);

    // Mutate mock screen via type_text and observe with diff: true -> full frame + changedRect
    const moveRes = await executeMachineTool(service, "machine_mouse", { action: "move", x: 500, y: 250, coordSpace: "norm1000" }, ctx);
    assert.equal(moveRes.ok, true);
    assert.equal(moveRes.data["x"], 640);
    assert.equal(moveRes.data["y"], 200);
    assert.equal(moveRes.data["pixelX"], 640);
    assert.equal(moveRes.data["pixelY"], 200);

    const moveZero = await executeMachineTool(service, "machine_mouse", { action: "move", x: 0, y: 0, coordSpace: "norm1000" }, ctx);
    assert.equal(moveZero.ok, true);
    assert.equal(moveZero.data["x"], 0);
    assert.equal(moveZero.data["y"], 0);

    const axQ = await executeMachineTool(service, "machine_ax", { action: "ax_query" }, ctx);
    assert.equal(axQ.ok, true);
    const tableId = String(axQ.data["tableId"]);
    const elements = axQ.data["elements"] as Array<{ ref: number; name: string; isPassword?: boolean }>;
    assert.ok(elements.length >= 3);
    assert.equal(elements.some((e) => e.name.includes("Vault Passphrase") && e.isPassword), false);
    const saveEl = elements.find((e) => e.name === "Save");
    assert.ok(saveEl);

    const axPress = await executeMachineTool(service, "machine_ax", { action: "ax_press", ref: `#${saveEl.ref}`, tableId }, ctx);
    assert.equal(axPress.ok, true);

    const notesEl = elements.find((e) => e.name === "Notes");
    assert.ok(notesEl);
    const axType = await executeMachineTool(service, "machine_ax", { action: "ax_type", ref: `#${notesEl.ref}`, tableId, text: "Diff check update" }, ctx);
    assert.equal(axType.ok, true);

    const obsDiff = await executeMachineTool(service, "machine_observe", { diff: true }, ctx);
    assert.equal(obsDiff.ok, true);
    assert.equal(obsDiff.images?.length, 1);
    assert.equal(obsDiff.images![0]!.width, 1280);
    assert.equal(obsDiff.images![0]!.height, 800);
    assert.ok(obsDiff.data["changedRect"], "Expected changedRect on diff: true after mutation");

    const insp = await executeMachineTool(service, "machine_inspect", { region: { x: 10, y: 10, width: 120, height: 80 } }, ctx);
    assert.equal(insp.ok, true);
    assert.equal(insp.images?.length, 1);
    assert.ok(insp.data["region"]);
    assert.equal(backend.getActionLog().length > 0, true);
  });

  it("rejects malformed arguments, NaN/null coords, deep nesting, lone surrogates, and unknown tools fail-closed", async () => {
    const { service } = createTestService();
    const ctx = makeCtx();

    const nonObj = await executeMachineTool(service, "machine_observe", "bad" as unknown, ctx);
    assert.equal(nonObj.ok, false);
    assert.equal(nonObj.error?.code, "invalid_arguments");

    const nanClick = await executeMachineTool(service, "machine_mouse", { action: "click", x: "NaN", y: null }, ctx);
    assert.equal(nanClick.ok, false);
    assert.equal(nanClick.error?.code, "invalid_arguments");

    let deep: Record<string, unknown> = { leaf: "x" };
    for (let i = 0; i < 30; i += 1) deep = { nested: deep };
    const deepRes = await executeMachineTool(service, "machine_mouse", { action: "click", x: deep, y: 10 }, ctx);
    assert.equal(deepRes.ok, false);
    assert.equal(deepRes.error?.code, "invalid_arguments");

    const surrogateRes = await executeMachineTool(service, "machine_terminal_exec", { command: `echo ${String.fromCharCode(0xd800)}` }, ctx);
    assert.equal(surrogateRes.ok, false);
    assert.equal(surrogateRes.error?.code, "invalid_arguments");

    const nullCmd = await executeMachineTool(service, "machine_terminal_exec", { command: null }, ctx);
    assert.equal(nullCmd.ok, false);
    assert.equal(nullCmd.error?.code, "invalid_arguments");

    const unknown = await executeMachineTool(service, "machine_nonexistent", {}, ctx);
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error?.code, "unknown_tool");
  });

  it("supports keyboard chords, window ops, clipboard text/image + redaction, process/system/env, wait_for, batch, emergency stop & aliases", async () => {
    const tmpDir = await mkdtemp(join(os.tmpdir(), "ancilla-m31-tools-"));
    tempDirs.push(tmpDir);
    const { service } = createTestService({ workspaceRoots: [tmpDir] });
    const ctx = makeCtx();

    // Keyboard chord normalization
    const keyRes = await executeMachineTool(service, "machine_keyboard", { action: "press_key", key: "ctrl+c" }, ctx);
    assert.equal(keyRes.ok, true);
    const keysArrRes = await executeMachineTool(service, "machine_keyboard", { action: "press_key", keys: ["Control", "Shift", "k"] }, ctx);
    assert.equal(keysArrRes.ok, true);

    // Windows
    const wins = await executeMachineTool(service, "machine_windows", { action: "list_windows" }, ctx);
    assert.equal(wins.ok, true);
    const winList = wins.data["windows"] as Array<{ id: string }>;
    assert.ok(winList.length >= 1);
    const mr = await executeMachineTool(service, "machine_windows", {
      action: "move_resize_window",
      windowId: winList[0]!.id,
      bounds: { x: 20, y: 30, width: 800, height: 600 },
    }, ctx);
    assert.equal(mr.ok, true);

    // Clipboard text + secret redaction + image roundtrip
    const fakeTok = "ghp_FakeSecretToken1234567890abcdefg";
    const cw = await executeMachineTool(service, "machine_clipboard", { action: "write", kind: "text", text: `TOKEN=${fakeTok}` }, ctx);
    assert.equal(cw.ok, true);
    const cr = await executeMachineTool(service, "machine_clipboard", { action: "read", kind: "text" }, ctx);
    assert.equal(cr.ok, true);
    assert.equal(String(cr.data["text"]).includes(fakeTok), false);
    assert.match(String(cr.data["text"]), /REDACTED/i);

    const pngB64 = encodePng(createRgba(16, 16, [10, 20, 30, 255])).toString("base64");
    const cwi = await executeMachineTool(service, "machine_clipboard", { action: "write", kind: "image", imageBase64: pngB64, mimeType: "image/png" }, ctx);
    assert.equal(cwi.ok, true);
    const cri = await executeMachineTool(service, "machine_clipboard", { action: "read", kind: "image" }, ctx);
    assert.equal(cri.ok, true);
    assert.equal(cri.images?.length, 1);

    // System & env info
    const sys = await executeMachineTool(service, "machine_system_info", {}, ctx);
    assert.equal(sys.ok, true);
    assert.equal(typeof sys.data["platform"], "string");
    assert.ok(sys.data["system"]);
    const envRes = await executeMachineTool(service, "machine_system", { action: "env_info" }, ctx);
    assert.equal(envRes.ok, true);
    assert.ok(envRes.data["env"]);

    // Wait for (flat, nested, ax alias)
    const wf = await executeMachineTool(service, "machine_wait", { kind: "ax", name: "Save", timeoutMs: 2000 }, ctx);
    assert.equal(wf.ok, true);
    assert.equal(wf.data["matched"], true);

    // Pure-GUI batch
    const guiBatch = await executeMachineTool(service, "machine_batch", {
      steps: [
        { tool: "machine_mouse", action: "click", args: { action: "click", x: 100, y: 100, button: "left" } },
        { tool: "machine_keyboard", action: "type_text", args: { action: "type_text", text: "hi" } },
      ],
    }, ctx);
    assert.equal(guiBatch.ok, true);
    assert.equal((guiBatch.data["stepReceipts"] as unknown[]).length, 2);
    assert.equal((guiBatch.data["results"] as unknown[]).length, 2);

    // Mixed OS batch (fs_ops + terminal_exec)
    const notePath = join(tmpDir, "batch.txt");
    const mixedBatch = await executeMachineTool(service, "machine_batch", {
      steps: [
        { tool: "machine_fs_ops", args: { action: "write", path: notePath, content: "hello-batch", cwd: tmpDir } },
        { tool: "machine_terminal_exec", args: { command: "echo ok", cwd: tmpDir } },
      ],
    }, ctx);
    assert.equal(mixedBatch.ok, true);
    assert.equal(await readFile(notePath, "utf8"), "hello-batch");
    assert.equal((mixedBatch.data["stepReceipts"] as unknown[]).length, 2);
    assertSixClockTimings(mixedBatch.receipt?.timings as Record<string, number>);

    // Aliases
    const aliasClick = await executeMachineTool(service, "click", { x: 120, y: 120, button: "left" }, ctx);
    assert.equal(aliasClick.ok, true);
    const aliasAct = await executeMachineTool(service, "machine_act", { action: "move", x: 10, y: 10 }, ctx);
    assert.equal(aliasAct.ok, true);

    // Emergency stop trigger -> blocks -> reset -> resumes
    const estop = await executeMachineTool(service, "machine_emergency_stop", { action: "trigger", reason: "test-halt" }, ctx);
    assert.equal(estop.ok, true);
    assert.equal(estop.data["emergencyStopped"], true);
    const blockedWhileHalted = await executeMachineTool(service, "machine_mouse", { action: "click", x: 10, y: 10 }, ctx);
    assert.equal(blockedWhileHalted.ok, false);
    assert.equal(blockedWhileHalted.error?.code, "emergency_stopped");

    const reset = await executeMachineTool(service, "machine_emergency_stop", { action: "reset" }, ctx);
    assert.equal(reset.ok, true);
    assert.equal(reset.data["emergencyStopped"], false);
    const resumed = await executeMachineTool(service, "machine_mouse", { action: "click", x: 10, y: 10 }, ctx);
    assert.equal(resumed.ok, true);

    // MCP Call Result serialization
    const mcpObs = await executeMachineTool(service, "machine_observe", {}, ctx);
    const mcpRes = toMcpCallResult(mcpObs);
    assert.equal(mcpRes.isError, false);
    assert.equal(mcpRes.content[0]!.type, "text");
    assert.equal(mcpRes.content[1]!.type, "image");
    assert.equal(JSON.parse((mcpRes.content[0] as { type: "text"; text: string }).text).ok, true);
  });

  it("enforces canonical symlink & traversal containment in createNodeFsDelegate and policy restrictions across callers", async () => {
    const base = await mkdtemp(join(os.tmpdir(), "ancilla-m31-fs-"));
    tempDirs.push(base);
    const ws = join(base, "ws");
    const outside = join(base, "outside");
    await mkdir(ws, { recursive: true });
    await mkdir(outside, { recursive: true });
    const outsideSecret = join(outside, "secret.txt");
    await writeFile(outsideSecret, "OUTSIDE_SECRET", "utf8");
    const linkPath = join(ws, "escape-link.txt");
    await symlink(outsideSecret, linkPath);

    const { service } = createTestService();
    const ctx = makeCtx();

    // Traversal read & write blocked
    const travRead = await executeMachineTool(service, "fs_ops", { action: "read", path: "../../etc/passwd", cwd: ws }, ctx);
    assert.equal(travRead.ok, false);
    assert.match(travRead.error?.message ?? "", /denied|policy/i);

    const travWrite = await executeMachineTool(service, "machine_fs_ops", { action: "write", path: "../evil.txt", content: "pwn", cwd: ws }, ctx);
    assert.equal(travWrite.ok, false);

    // Symlink escape blocked
    const symRead = await executeMachineTool(service, "machine_fs_ops", { action: "read", path: linkPath, cwd: ws }, ctx);
    assert.equal(symRead.ok, false);
    assert.match(symRead.error?.message ?? "", /denied|policy/i);

    // In-workspace CRUD works and populates structured data (entries, size, content)
    const targetFile = join(ws, "hello.txt");
    const w = await executeMachineTool(service, "machine_fs_ops", { action: "write", path: targetFile, content: "line1\nline2", cwd: ws }, ctx);
    assert.equal(w.ok, true);
    const st = await executeMachineTool(service, "machine_fs_ops", { action: "stat", path: targetFile, cwd: ws }, ctx);
    assert.equal(st.ok, true);
    assert.ok(Number(st.data["size"]) > 0);
    const ls = await executeMachineTool(service, "machine_fs_ops", { action: "list", path: ws, cwd: ws }, ctx);
    assert.equal(ls.ok, true);
    assert.ok(Array.isArray(ls.data["entries"]));

    // Read-only policy blocks writes while permitting reads
    const roCtx = makeCtx({ policy: { mode: "read-only", readOnly: true } });
    const roRead = await executeMachineTool(service, "machine_observe", {}, roCtx);
    assert.equal(roRead.ok, true);
    const roWrite = await executeMachineTool(service, "machine_mouse", { action: "click", x: 10, y: 10 }, roCtx);
    assert.equal(roWrite.ok, false);
    assert.equal(roWrite.error?.code, "policy_read_only");

    // Non-preauthorized MCP context fails closed on confirm-gated actions
    const unauthMcpCtx = createMcpMachineContext({ preAuthorized: false });
    const blockedSig = await executeMachineTool(service, "machine_process", { action: "signal", pid: 1001, signal: "SIGTERM" }, unauthMcpCtx);
    assert.equal(blockedSig.ok, false);
    assert.equal(blockedSig.error?.code, "safety_denied");
  });

  it("rejects Object.prototype property names as action/kind/modifier across all tools without fallthrough", async () => {
    const { service, backend } = createTestService();
    const ctx = makeCtx();
    const protoKeys = ["constructor", "__proto__", "toString", "valueOf", "hasOwnProperty"];

    for (const key of protoKeys) {
      const mRes = await executeMachineTool(service, "machine_mouse", { action: key }, ctx);
      assert.equal(mRes.ok, false, `machine_mouse(${key}) must fail`);
      assert.equal(mRes.error?.code, "invalid_arguments");

      const kRes = await executeMachineTool(service, "machine_keyboard", { action: key, key: "a" }, ctx);
      assert.equal(kRes.ok, false, `machine_keyboard(${key}) must fail`);
      assert.equal(kRes.error?.code, "invalid_arguments");

      const wRes = await executeMachineTool(service, "machine_windows", { action: key, target: "nonexistent" }, ctx);
      assert.equal(wRes.ok, false, `machine_windows(${key}) must fail`);
      assert.equal(wRes.error?.code, "invalid_arguments");

      const wfRes = await executeMachineTool(service, "machine_wait_for", { kind: key, pid: 999999 }, ctx);
      assert.equal(wfRes.ok, false, `machine_wait_for(${key}) must fail`);
      assert.equal(wfRes.error?.code, "invalid_arguments");

      const axRes = await executeMachineTool(service, "machine_ax", { action: key }, ctx);
      assert.equal(axRes.ok, false, `machine_ax(${key}) must fail`);
      assert.equal(axRes.error?.code, "invalid_arguments");
      assert.equal(axRes.error?.message.includes("[native code]"), false);

      const sysRes = await executeMachineTool(service, "machine_system_info", { action: key }, ctx);
      assert.equal(sysRes.ok, false, `machine_system_info(${key}) must fail`);
      assert.equal(sysRes.error?.code, "invalid_arguments");

      const actRes = await executeMachineTool(service, "machine_act", { action: key }, ctx);
      assert.equal(actRes.ok, false, `machine_act(${key}) must fail`);
      assert.equal(actRes.error?.code, "invalid_arguments");
    }

    assert.equal(backend.getActionLog().length, 0, "Rejected prototype actions must not reach backend");
  });

  it("enforces checkSensitiveConsent on canonical symlink targets across fs_ops and avoids following external symlinks in list", async () => {
    const base = await mkdtemp(join(os.tmpdir(), "ancilla-m31-sym-"));
    tempDirs.push(base);
    const ws = join(base, "ws");
    const outside = join(base, "outside");
    await mkdir(join(ws, ".ssh"), { recursive: true });
    await mkdir(join(ws, "sub"), { recursive: true });
    await mkdir(outside, { recursive: true });

    await writeFile(join(ws, ".env"), "API_KEY=supersecret\n", "utf8");
    await writeFile(join(ws, ".ssh", "id_rsa"), "-----BEGIN OPENSSH PRIVATE KEY-----\nfakekey\n", "utf8");
    await writeFile(join(ws, "sub", "normal.txt"), "hello normal\n", "utf8");
    const outsideSecret = join(outside, "external_secret.txt");
    await writeFile(outsideSecret, "X".repeat(2048), "utf8");

    const envAlias = join(ws, "harmless_alias.txt");
    const keyAlias = join(ws, "public_readme.txt");
    const sshDirAlias = join(ws, "dir_alias");
    const outFileLink = join(ws, "link_outside_file.txt");
    const outDirLink = join(ws, "link_outside_dir");
    await symlink(join(ws, ".env"), envAlias);
    await symlink(join(ws, ".ssh", "id_rsa"), keyAlias);
    await symlink(join(ws, ".ssh"), sshDirAlias);
    await symlink(outsideSecret, outFileLink);
    await symlink(outside, outDirLink);

    const { service } = createTestService({ workspaceRoots: [ws] });
    const authTargets: string[] = [];
    const denyCtx = makeCtx({
      preAuthorized: false,
      policy: { workspaceRoot: ws },
      authorize: async (req) => {
        if (req.targetPath) authTargets.push(req.targetPath);
        return { approved: false, reason: "Denied in test" };
      },
    });

    // Symlink -> .env / .ssh/id_rsa / .ssh must trigger consent and fail closed with safety_denied
    for (const [action, extra] of [
      ["read", { path: "harmless_alias.txt" }],
      ["read", { path: "public_readme.txt" }],
      ["stat", { path: "harmless_alias.txt" }],
      ["write", { path: "harmless_alias.txt", content: "overwrite" }],
      ["edit", { path: "harmless_alias.txt", oldText: "API_KEY", newText: "X" }],
      ["move", { path: "harmless_alias.txt", destination: "moved.txt" }],
      ["move", { path: "sub/normal.txt", destination: "harmless_alias.txt" }],
      ["copy", { path: "public_readme.txt", destination: "copied.txt" }],
      ["mkdir", { path: "dir_alias/nested" }],
      ["grep", { path: "harmless_alias.txt", query: "API_KEY" }],
      ["find", { path: "dir_alias", query: "id_rsa" }],
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await executeMachineTool(service, "machine_fs_ops", { action, cwd: ws, ...extra }, denyCtx);
      assert.equal(res.ok, false, `Expected ${action} on symlinked sensitive target to fail`);
      assert.equal(res.error?.code, "safety_denied", `Expected safety_denied for ${action}: ${JSON.stringify(res.error)}`);
    }
    const delToolRes = await executeMachineTool(
      service,
      "machine_fs_ops",
      { action: "delete", path: "public_readme.txt", cwd: ws },
      { ...denyCtx, authorize: async (req) => ({ ...(await denyCtx.authorize(req)), blocked: true }) },
    );
    assert.equal(delToolRes.ok, false);
    assert.equal(delToolRes.error?.code, "safety_denied");

    const directDelegate = createNodeFsDelegate({ workspaceRoots: [ws] });
    const delDirect = await directDelegate.execute({ action: "delete", path: "public_readme.txt", cwd: ws }, denyCtx);
    assert.equal(delDirect.ok, false);
    assert.equal(delDirect.data?.["blocked"], true);
    assert.equal(delDirect.data?.["errorCode"], "safety_denied");
    assert.ok(authTargets.some((p) => p.endsWith(".env")), "Expected authorize targetPath to include canonical .env");
    assert.ok(authTargets.some((p) => p.endsWith("id_rsa")), "Expected authorize targetPath to include canonical id_rsa");

    // Explicit approval allows reading through the symlink
    const approveCtx = makeCtx({
      preAuthorized: false,
      policy: { workspaceRoot: ws },
      authorize: async () => ({ approved: true }),
    });
    const approvedRead = await executeMachineTool(service, "machine_fs_ops", { action: "read", path: "harmless_alias.txt", cwd: ws }, approveCtx);
    assert.equal(approvedRead.ok, true);

    // list uses lstat on symlinks (reports kind: "symlink", not external target size/type)
    const lsRes = await executeMachineTool(service, "machine_fs_ops", { action: "list", path: ws, cwd: ws }, denyCtx);
    assert.equal(lsRes.ok, true);
    const entries = lsRes.data["entries"] as Array<{ name: string; kind: string; size?: number }>;
    const fileLinkEntry = entries.find((e) => e.name === "link_outside_file.txt");
    const dirLinkEntry = entries.find((e) => e.name === "link_outside_dir");
    assert.ok(fileLinkEntry);
    assert.ok(dirLinkEntry);
    assert.equal(fileLinkEntry.kind, "symlink");
    assert.equal(dirLinkEntry.kind, "symlink");
    const expectedLinkSize = (await lstat(outFileLink)).size;
    assert.equal(fileLinkEntry.size, expectedLinkSize);
    assert.notEqual(fileLinkEntry.size, 2048);
  });

  it("resolves relative cwd against workspaceRoot in terminal_exec and terminal_session while blocking escapes", async () => {
    const base = await mkdtemp(join(os.tmpdir(), "ancilla-m31-cwd-"));
    tempDirs.push(base);
    const ws = join(base, "ws");
    const sub = join(ws, "sub");
    const outside = join(base, "outside");
    await mkdir(sub, { recursive: true });
    await mkdir(outside, { recursive: true });
    await symlink(outside, join(ws, "escape-dir"));

    const { service } = createTestService({ workspaceRoots: [ws] });
    const ctx = makeCtx({ policy: { workspaceRoot: ws } });
    const canonWs = await realpath(ws);
    const canonSub = await realpath(sub);

    const dotExec = await executeMachineTool(service, "machine_terminal_exec", { command: "pwd", cwd: "." }, ctx);
    assert.equal(dotExec.ok, true, `cwd "." failed: ${JSON.stringify(dotExec.error)}`);
    assert.equal(await realpath(String(dotExec.data["cwd"])), canonWs);

    const subExec = await executeMachineTool(service, "machine_terminal_exec", { command: "pwd", cwd: "sub" }, ctx);
    assert.equal(subExec.ok, true);
    assert.equal(await realpath(String(subExec.data["cwd"])), canonSub);

    const escExec = await executeMachineTool(service, "machine_terminal_exec", { command: "pwd", cwd: "../outside" }, ctx);
    assert.equal(escExec.ok, false);
    assert.equal(escExec.error?.code, "policy_denied");

    const symEscExec = await executeMachineTool(service, "machine_terminal_exec", { command: "pwd", cwd: "escape-dir" }, ctx);
    assert.equal(symEscExec.ok, false);
    assert.equal(symEscExec.error?.code, "policy_denied");

    const sessDot = await executeMachineTool(service, "machine_terminal_session", { action: "start", command: "bash", cwd: "." }, ctx);
    assert.equal(sessDot.ok, true);
    const summary = sessDot.data["summary"] as { cwd: string };
    assert.equal(await realpath(summary.cwd), canonWs);

    const sessEsc = await executeMachineTool(service, "machine_terminal_session", { action: "start", command: "bash", cwd: "../outside" }, ctx);
    assert.equal(sessEsc.ok, false);
    assert.equal(sessEsc.error?.code, "policy_denied");
  });

  it("disallows nested machine_batch steps, wakes waitAfterMs immediately on emergency stop/abort, and releases held inputs on stopOnError", async () => {
    const base = await mkdtemp(join(os.tmpdir(), "ancilla-m31-batch-"));
    tempDirs.push(base);
    const { service, backend } = createTestService({ workspaceRoots: [base] });

    // 1. Nested machine_batch / batch inside mixed batch cannot bypass maxBatchSteps
    const limitedCtx = makeCtx({ policy: { workspaceRoot: base, maxBatchSteps: 4 } });
    const nestedRes = await executeMachineTool(
      service,
      "machine_batch",
      {
        steps: [
          { tool: "machine_fs_ops", args: { action: "stat", path: base, cwd: base } },
          {
            tool: "machine_batch",
            args: {
              steps: [
                { tool: "machine_mouse", action: "move", args: { x: 10, y: 10 } },
                { tool: "machine_mouse", action: "move", args: { x: 20, y: 20 } },
                { tool: "machine_mouse", action: "move", args: { x: 30, y: 30 } },
                { tool: "machine_mouse", action: "move", args: { x: 40, y: 40 } },
              ],
            },
          },
          {
            tool: "batch",
            args: {
              steps: [{ tool: "machine_mouse", action: "move", args: { x: 50, y: 50 } }],
            },
          },
        ],
      },
      limitedCtx,
    );
    assert.equal(nestedRes.ok, false);
    assert.equal(nestedRes.error?.code, "invalid_arguments");
    assert.equal(backend.getActionLog().length, 0);

    // 2. Mixed batch waitAfterMs wakes immediately on emergency stop and skips observeAfter
    const ctx = makeCtx({ policy: { workspaceRoot: base } });
    setTimeout(() => {
      void service.triggerEmergencyStop("immediate-wake-test", { triggeredBy: "test" });
    }, 50);
    const t0 = Date.now();
    const estopBatch = await executeMachineTool(
      service,
      "machine_batch",
      {
        observeAfter: true,
        steps: [
          { tool: "machine_fs_ops", args: { action: "stat", path: base, cwd: base }, waitAfterMs: 3000 },
          { tool: "machine_fs_ops", args: { action: "stat", path: base, cwd: base } },
        ],
      },
      ctx,
    );
    const elapsedMs = Date.now() - t0;
    assert.equal(estopBatch.ok, false);
    assert.equal(estopBatch.error?.code, "emergency_stopped");
    assert.ok(elapsedMs < 1000, `Expected immediate wake on emergency stop, took ${elapsedMs}ms`);
    assert.equal(estopBatch.data["observation"], undefined);

    service.resetEmergencyStop();

    // 3. Mixed batch waitAfterMs wakes immediately on AbortSignal
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("user cancel")), 50);
    const tAbort = Date.now();
    const abortBatch = await executeMachineTool(
      service,
      "machine_batch",
      {
        steps: [
          { tool: "machine_fs_ops", args: { action: "stat", path: base, cwd: base }, waitAfterMs: 3000 },
          { tool: "machine_fs_ops", args: { action: "stat", path: base, cwd: base } },
        ],
      },
      makeCtx({ policy: { workspaceRoot: base }, signal: ac.signal }),
    );
    const abortElapsed = Date.now() - tAbort;
    assert.equal(abortBatch.ok, false);
    assert.equal(abortBatch.error?.code, "aborted");
    assert.ok(abortElapsed < 1000, `Expected immediate wake on abort, took ${abortElapsed}ms`);

    // 4. Mid-batch failure with stopOnError: true releases held inputs
    const failReleaseBatch = await executeMachineTool(
      service,
      "machine_batch",
      {
        stopOnError: true,
        steps: [
          { tool: "machine_mouse", action: "hold_mouse", args: { action: "hold_mouse", x: 100, y: 100, button: "left" } },
          { tool: "machine_fs_ops", args: { action: "read", path: join(base, "does-not-exist.txt"), cwd: base } },
        ],
      },
      ctx,
    );
    assert.equal(failReleaseBatch.ok, false);
    assert.equal(service.getEmergencyStopController().getHeldInputs().length, 0);
  });

  it("resolves relative cwd ('.', 'sub') against effective workspaceRoot in machine_fs_ops while blocking escapes and symlinks", async () => {
    const base = await mkdtemp(join(os.tmpdir(), "ancilla-m31-fs-relcwd-"));
    tempDirs.push(base);
    const ws = join(base, "ws");
    const sub = join(ws, "sub");
    const outside = join(base, "outside");
    await mkdir(sub, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(ws, "a.txt"), "alpha-content\n", "utf8");
    await writeFile(join(sub, "b.txt"), "beta-content\n", "utf8");
    await writeFile(join(outside, "outside.txt"), "secret-outside\n", "utf8");
    await symlink(join(outside, "outside.txt"), join(ws, "escape-file.txt"));
    await symlink(outside, join(ws, "escape-dir"));

    assert.notEqual(await realpath(ws), await realpath(process.cwd()));

    const { service } = createTestService({ workspaceRoots: [ws] });
    const ctx = makeCtx({ policy: { workspaceRoot: ws } });

    // cwd: "." across read, list, write, stat, grep, find
    const dotRead = await executeMachineTool(service, "machine_fs_ops", { action: "read", path: "a.txt", cwd: "." }, ctx);
    assert.equal(dotRead.ok, true, `dotRead failed: ${JSON.stringify(dotRead.error)}`);
    assert.match(String(dotRead.data["content"]), /alpha-content/);

    const dotList = await executeMachineTool(service, "machine_fs_ops", { action: "list", cwd: "." }, ctx);
    assert.equal(dotList.ok, true, `dotList failed: ${JSON.stringify(dotList.error)}`);
    const dotEntries = dotList.data["entries"] as Array<{ name: string }>;
    assert.equal(dotEntries.some((e) => e.name === "a.txt"), true);

    const dotWrite = await executeMachineTool(service, "machine_fs_ops", { action: "write", path: "written-dot.txt", content: "dot-write-ok", cwd: "." }, ctx);
    assert.equal(dotWrite.ok, true, `dotWrite failed: ${JSON.stringify(dotWrite.error)}`);
    assert.equal(await readFile(join(ws, "written-dot.txt"), "utf8"), "dot-write-ok");

    const dotStat = await executeMachineTool(service, "machine_fs_ops", { action: "stat", path: "a.txt", cwd: "." }, ctx);
    assert.equal(dotStat.ok, true);

    const dotGrep = await executeMachineTool(service, "machine_fs_ops", { action: "grep", path: ".", query: "alpha-content", cwd: "." }, ctx);
    assert.equal(dotGrep.ok, true);
    assert.equal(Number(dotGrep.data["count"]) >= 1, true);

    const dotFind = await executeMachineTool(service, "machine_fs_ops", { action: "find", path: ".", query: "b.txt", cwd: "." }, ctx);
    assert.equal(dotFind.ok, true);
    assert.equal(Number(dotFind.data["count"]) >= 1, true);

    // cwd: "sub" across read, list, write, stat, grep, find
    const subRead = await executeMachineTool(service, "machine_fs_ops", { action: "read", path: "b.txt", cwd: "sub" }, ctx);
    assert.equal(subRead.ok, true, `subRead failed: ${JSON.stringify(subRead.error)}`);
    assert.match(String(subRead.data["content"]), /beta-content/);

    const subList = await executeMachineTool(service, "machine_fs_ops", { action: "list", cwd: "sub" }, ctx);
    assert.equal(subList.ok, true, `subList failed: ${JSON.stringify(subList.error)}`);
    const subEntries = subList.data["entries"] as Array<{ name: string }>;
    assert.equal(subEntries.some((e) => e.name === "b.txt"), true);

    const subWrite = await executeMachineTool(service, "machine_fs_ops", { action: "write", path: "c.txt", content: "sub-write-ok", cwd: "sub" }, ctx);
    assert.equal(subWrite.ok, true, `subWrite failed: ${JSON.stringify(subWrite.error)}`);
    assert.equal(await readFile(join(sub, "c.txt"), "utf8"), "sub-write-ok");

    const subStat = await executeMachineTool(service, "machine_fs_ops", { action: "stat", path: "b.txt", cwd: "sub" }, ctx);
    assert.equal(subStat.ok, true);

    const subGrep = await executeMachineTool(service, "machine_fs_ops", { action: "grep", path: ".", query: "beta-content", cwd: "sub" }, ctx);
    assert.equal(subGrep.ok, true);
    assert.equal(Number(subGrep.data["count"]) >= 1, true);

    const subFind = await executeMachineTool(service, "machine_fs_ops", { action: "find", path: ".", query: "c.txt", cwd: "sub" }, ctx);
    assert.equal(subFind.ok, true);
    assert.equal(Number(subFind.data["count"]) >= 1, true);

    // Relative ctx.cwd also resolves against workspaceRoot
    const relCtxCwd = makeCtx({ cwd: "sub", policy: { workspaceRoot: ws } });
    const relCtxRead = await executeMachineTool(service, "machine_fs_ops", { action: "read", path: "b.txt" }, relCtxCwd);
    assert.equal(relCtxRead.ok, true);
    assert.match(String(relCtxRead.data["content"]), /beta-content/);

    // Traversal and escaping symlinks still fail closed with policy denial
    const escCwd = await executeMachineTool(service, "machine_fs_ops", { action: "read", path: "outside.txt", cwd: "../outside" }, ctx);
    assert.equal(escCwd.ok, false);
    assert.match(escCwd.error?.message ?? "", /denied|policy/i);

    const escPath = await executeMachineTool(service, "machine_fs_ops", { action: "read", path: "../outside/outside.txt", cwd: "." }, ctx);
    assert.equal(escPath.ok, false);
    assert.match(escPath.error?.message ?? "", /denied|policy/i);

    const escSymFile = await executeMachineTool(service, "machine_fs_ops", { action: "read", path: "escape-file.txt", cwd: "." }, ctx);
    assert.equal(escSymFile.ok, false);
    assert.match(escSymFile.error?.message ?? "", /denied|policy/i);

    const escSymDir = await executeMachineTool(service, "machine_fs_ops", { action: "read", path: "outside.txt", cwd: "escape-dir" }, ctx);
    assert.equal(escSymDir.ok, false);
    assert.match(escSymDir.error?.message ?? "", /denied|policy/i);

    // Relative ctx.policy.workspaceRoot and ctx.workspaceRoot ("sub") resolve only once against workspaceRoots[0]
    const nested = join(sub, "nested");
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, "d.txt"), "delta-content\n", "utf8");
    const canonSub = await realpath(sub);

    for (const relWsCtx of [
      makeCtx({ policy: { workspaceRoot: "sub" } }),
      makeCtx({ workspaceRoot: "sub" }),
    ]) {
      const readBare = await executeMachineTool(service, "machine_fs_ops", { action: "read", path: "b.txt" }, relWsCtx);
      assert.equal(readBare.ok, true, `relative workspaceRoot read('b.txt') failed: ${JSON.stringify(readBare.error)}`);
      assert.match(String(readBare.data["content"]), /beta-content/);

      const readDot = await executeMachineTool(service, "machine_fs_ops", { action: "read", path: "b.txt", cwd: "." }, relWsCtx);
      assert.equal(readDot.ok, true, `relative workspaceRoot read('b.txt', { cwd: '.' }) failed: ${JSON.stringify(readDot.error)}`);
      assert.match(String(readDot.data["content"]), /beta-content/);

      const readParentDot = await executeMachineTool(service, "machine_fs_ops", { action: "read", path: "../a.txt", cwd: "." }, relWsCtx);
      assert.equal(readParentDot.ok, false);
      assert.ok(
        (readParentDot.error?.message ?? "").includes(canonSub) || /escapes workspace root/i.test(readParentDot.error?.message ?? ""),
        `Expected containment failure against ${canonSub}, got: ${readParentDot.error?.message}`,
      );

      const readParentBare = await executeMachineTool(service, "machine_fs_ops", { action: "read", path: "../a.txt" }, relWsCtx);
      assert.equal(readParentBare.ok, false);
      assert.match(readParentBare.error?.message ?? "", /escapes workspace root|denied|policy/i);
    }

    const bothCtx = makeCtx({ policy: { workspaceRoot: "sub" }, cwd: "nested" });
    const bothReadNested = await executeMachineTool(service, "machine_fs_ops", { action: "read", path: "d.txt" }, bothCtx);
    assert.equal(bothReadNested.ok, true, `workspaceRoot+cwd read('d.txt') failed: ${JSON.stringify(bothReadNested.error)}`);
    assert.match(String(bothReadNested.data["content"]), /delta-content/);
    const bothReadDot = await executeMachineTool(service, "machine_fs_ops", { action: "read", path: "b.txt", cwd: "." }, bothCtx);
    assert.equal(bothReadDot.ok, true, `workspaceRoot+cwd read('b.txt', { cwd: '.' }) failed: ${JSON.stringify(bothReadDot.error)}`);
    const bothEscape = await executeMachineTool(service, "machine_fs_ops", { action: "read", path: "../a.txt", cwd: "." }, bothCtx);
    assert.equal(bothEscape.ok, false);
  });

  it("rejects non-string action on machine_clipboard, machine_process, machine_emergency_stop, machine_system_info, and machine_fs_ops without triggering side effects", async () => {
    const tmpDir = await mkdtemp(join(os.tmpdir(), "ancilla-m31-nonstring-"));
    tempDirs.push(tmpDir);
    await writeFile(join(tmpDir, "sample.txt"), "sample-text\n", "utf8");
    const { service } = createTestService({ workspaceRoots: [tmpDir] });
    const ctx = makeCtx({ policy: { workspaceRoot: tmpDir } });

    for (const badAction of [123, null, true, { kind: "trigger" }, ["read"]]) {
      const clipRes = await executeMachineTool(service, "machine_clipboard", { action: badAction }, ctx);
      assert.equal(clipRes.ok, false, `machine_clipboard(${JSON.stringify(badAction)}) must fail`);
      assert.equal(clipRes.error?.code, "invalid_arguments");

      const procRes = await executeMachineTool(service, "machine_process", { action: badAction }, ctx);
      assert.equal(procRes.ok, false, `machine_process(${JSON.stringify(badAction)}) must fail`);
      assert.equal(procRes.error?.code, "invalid_arguments");

      const sysRes = await executeMachineTool(service, "machine_system_info", { action: badAction }, ctx);
      assert.equal(sysRes.ok, false, `machine_system_info(${JSON.stringify(badAction)}) must fail`);
      assert.equal(sysRes.error?.code, "invalid_arguments");

      const fsRes = await executeMachineTool(service, "machine_fs_ops", { action: badAction, path: "sample.txt" }, ctx);
      assert.equal(fsRes.ok, false, `machine_fs_ops(action=${JSON.stringify(badAction)}) must fail`);
      assert.equal(fsRes.error?.code, "invalid_arguments");

      const estopRes = await executeMachineTool(service, "machine_emergency_stop", { action: badAction }, ctx);
      assert.equal(estopRes.ok, false, `machine_emergency_stop(${JSON.stringify(badAction)}) must fail`);
      assert.equal(estopRes.error?.code, "invalid_arguments");
      assert.equal(service.getEmergencyStopController().isHalted(), false, "Non-string action must not trigger emergency stop");
    }

    const fsNullWithOp = await executeMachineTool(service, "machine_fs_ops", { action: null, op: "read", path: "sample.txt" }, ctx);
    assert.equal(fsNullWithOp.ok, false);
    assert.equal(fsNullWithOp.error?.code, "invalid_arguments");

    const fsArrOp = await executeMachineTool(service, "machine_fs_ops", { op: ["read"], path: "sample.txt" }, ctx);
    assert.equal(fsArrOp.ok, false);
    assert.equal(fsArrOp.error?.code, "invalid_arguments");

    const fsNullOperation = await executeMachineTool(service, "machine_fs_ops", { operation: null, path: "sample.txt" }, ctx);
    assert.equal(fsNullOperation.ok, false);
    assert.equal(fsNullOperation.error?.code, "invalid_arguments");

    // Valid op fallback still works when action is omitted
    const fsOpFallback = await executeMachineTool(service, "machine_fs_ops", { op: "read", path: "sample.txt" }, ctx);
    assert.equal(fsOpFallback.ok, true);

    // Omitted action still defaults cleanly
    const defaultClip = await executeMachineTool(service, "machine_clipboard", {}, ctx);
    assert.equal(defaultClip.ok, true);
    const defaultProc = await executeMachineTool(service, "machine_process", {}, ctx);
    assert.equal(defaultProc.ok, true);
    const defaultSys = await executeMachineTool(service, "machine_system_info", {}, ctx);
    assert.equal(defaultSys.ok, true);
    const defaultEstop = await executeMachineTool(service, "machine_emergency_stop", {}, ctx);
    assert.equal(defaultEstop.ok, true);
    assert.equal(defaultEstop.data["emergencyStopped"], true);
    assert.equal(service.getEmergencyStopController().isHalted(), true);
  });

  it("rejects non-plain objects (Map, Set, Date) as env on machine_terminal_exec and machine_terminal_session", async () => {
    let execCalled = 0;
    let startCalled = 0;
    const baseTerminal = createFakeTerminalDelegate();
    const service = new MachineControlService({
      backend: new MockMachineBackend(),
      terminal: {
        ...baseTerminal,
        exec: async (input) => {
          execCalled += 1;
          return baseTerminal.exec(input);
        },
        startSession: async (input) => {
          startCalled += 1;
          return baseTerminal.startSession(input);
        },
      },
      fs: createNodeFsDelegate({}),
      enableEscapeMonitor: false,
    });
    services.push(service);
    const ctx = makeCtx();

    for (const badEnv of [new Map([["BASH_ENV", "/tmp/evil.sh"]]), new Set(["BASH_ENV"]), new Date()]) {
      const execRes = await executeMachineTool(service, "machine_terminal_exec", { command: "ls", env: badEnv }, ctx);
      assert.equal(execRes.ok, false);
      assert.equal(execRes.error?.code, "invalid_arguments");

      const sessRes = await executeMachineTool(
        service,
        "machine_terminal_session",
        { action: "start", command: "bash", env: badEnv },
        ctx,
      );
      assert.equal(sessRes.ok, false);
      assert.equal(sessRes.error?.code, "invalid_arguments");
    }
    assert.equal(execCalled, 0);
    assert.equal(startCalled, 0);
  });

  it("pre-validates all machine_batch & service.batch steps before step0 and authorizes confirm steps once", async () => {
    const base = await mkdtemp(join(os.tmpdir(), "ancilla-m5-batch-preval-"));
    tempDirs.push(base);
    const { service, backend } = createTestService({ workspaceRoots: [base] });

    // 1. Direct service.batch rejects invalid/nested action.kind before step0
    for (const badKind of ["batch", "machine_batch", "nonexistent_kind_xyz"]) {
      const guiBefore = backend.getActionLog().length;
      const res = await service.batch(
        {
          steps: [
            { action: { kind: "type_text", text: "SHOULD_NOT_RUN" } },
            { action: { kind: badKind } as never },
          ],
        },
        makeCtx({ policy: { workspaceRoot: base } }),
      );
      assert.equal(res.ok, false, `service.batch must reject kind=${badKind}`);
      assert.equal(res.error?.code, "invalid_arguments");
      assert.equal(backend.getActionLog().length, guiBefore, `service.batch must not run step0 for kind=${badKind}`);
    }

    // 2. executeMachineTool("machine_batch") rejects invalid/unsafe/unknown/policy-denied step1 before step0
    for (const preAuth of [false, true]) {
      for (const tc of [
        { label: "nested_batch", step2: { tool: "batch", args: { steps: [] } }, code: "invalid_arguments" },
        { label: "open_url_js", step2: { tool: "open_url", args: { url: "javascript:alert(1)" } }, code: "safety_denied" },
        { label: "unknown_tool", step2: { tool: "nonexistent_tool_xyz", args: {} }, code: "unknown_tool" },
        { label: "non_obj_42", step2: 42, code: "invalid_arguments" },
        { label: "action_kind_unknown", step2: { action: { kind: "nonexistent_kind_xyz" } }, code: "invalid_arguments" },
      ]) {
        const leakFile = join(base, `leak-${preAuth}-${tc.label}.txt`);
        const guiBefore = backend.getActionLog().length;
        const ctx = makeCtx({ preAuthorized: preAuth, policy: { workspaceRoot: base } });
        const res = await executeMachineTool(
          service,
          "machine_batch",
          {
            steps: [
              { tool: "machine_fs_ops", args: { action: "write", path: leakFile, content: "LEAK" } },
              { tool: "machine_keyboard", args: { action: "type_text", text: "LEAK_KEY" } },
              tc.step2,
            ],
          },
          ctx,
        );
        assert.equal(res.ok, false);
        assert.equal(res.error?.code, tc.code);
        assert.equal(lstat(leakFile).then(() => true, () => false) instanceof Promise, true);
        await assert.rejects(() => readFile(leakFile, "utf8"));
        assert.equal(backend.getActionLog().length, guiBefore);
      }
    }

    // 3. disableWeb blocks step1 executable:"https://example.com" before step0
    const webLeak = join(base, "web-leak.txt");
    const webRes = await executeMachineTool(
      service,
      "machine_batch",
      {
        steps: [
          { tool: "machine_fs_ops", args: { action: "write", path: webLeak, content: "LEAK" } },
          { tool: "machine_windows", args: { action: "open_app", executable: "https://example.com" } },
        ],
      },
      makeCtx({ preAuthorized: true, policy: { workspaceRoot: base, disableWeb: true } }),
    );
    assert.equal(webRes.ok, false);
    assert.equal(webRes.error?.code, "policy_denied");
    await assert.rejects(() => readFile(webLeak, "utf8"));

    // 4. Confirm-gated step1 blocks before step0 when authorize denies, and invokes authorize only once when approved
    const authDenyLeak = join(base, "auth-deny-leak.txt");
    const delTarget = join(base, "confirm-delete-target.txt");
    await writeFile(delTarget, "KEEP_ME", "utf8");
    const guiBeforeDeny = backend.getActionLog().length;
    const denyRes = await executeMachineTool(
      service,
      "machine_batch",
      {
        steps: [
          { tool: "machine_fs_ops", args: { action: "write", path: authDenyLeak, content: "LEAK" } },
          { tool: "machine_fs_ops", args: { action: "delete", path: delTarget, cwd: base } },
        ],
      },
      makeCtx({
        preAuthorized: false,
        policy: { workspaceRoot: base },
        authorize: async () => ({ approved: false, reason: "Denied in test" }),
      }),
    );
    assert.equal(denyRes.ok, false);
    assert.equal(denyRes.error?.code, "approval_denied");
    await assert.rejects(() => readFile(authDenyLeak, "utf8"));
    assert.equal(await readFile(delTarget, "utf8"), "KEEP_ME");
    assert.equal(backend.getActionLog().length, guiBeforeDeny);

    let authCalls = 0;
    const authOkFile = join(base, "auth-ok.txt");
    const okRes = await executeMachineTool(
      service,
      "machine_batch",
      {
        steps: [
          { tool: "machine_fs_ops", args: { action: "write", path: authOkFile, content: "AUTH_OK" } },
          { tool: "machine_fs_ops", args: { action: "delete", path: delTarget, cwd: base } },
        ],
      },
      makeCtx({
        preAuthorized: false,
        policy: { workspaceRoot: base },
        authorize: async () => {
          authCalls += 1;
          return { approved: true, scope: "once" };
        },
      }),
    );
    assert.equal(okRes.ok, true);
    assert.equal(authCalls, 1, "authorize must be called once for the confirming step");
    assert.equal(await readFile(authOkFile, "utf8"), "AUTH_OK");
    await assert.rejects(() => readFile(delTarget, "utf8"));
  });

  it("canonicalizes computeSafetyHash and prompts exactly once for pure and mixed confirm-gated GUI machine_batch forms", async () => {
    const h1 = computeSafetyHash("press_key", { key: "F4", modifiers: ["alt"], kind: "press_key" });
    const h2 = computeSafetyHash("press_key", { modifiers: ["alt"], action: "press_key", key: "F4" });
    const h3 = computeSafetyHash("press_key", { modifiers: ["alt"], key: "F4" });
    assert.equal(h1, h2);
    assert.equal(h2, h3);

    const clipTextHash = computeSafetyHash("clipboard_write", { kind: "text" });
    const clipImgHash = computeSafetyHash("clipboard_write", { kind: "image" });
    assert.notEqual(clipTextHash, clipImgHash, "semantic kind values like clipboard_write kind must not be stripped");

    const base = await mkdtemp(join(os.tmpdir(), "ancilla-m5-batch-hash-"));
    tempDirs.push(base);
    const { service } = createTestService({ workspaceRoots: [base] });

    const pureCases: Array<{ label: string; step: Record<string, unknown> }> = [
      { label: "tool_keyboard_multiline", step: { tool: "machine_keyboard", args: { action: "type_text", text: "line1\nline2" } } },
      { label: "tool_type_text_multiline", step: { tool: "type_text", args: { text: "line1\nline2" } } },
      { label: "action_kind_multiline", step: { action: { kind: "type_text", text: "line1\nline2" } } },
      { label: "tool_keyboard_return", step: { tool: "machine_keyboard", args: { action: "press_key", key: "Return" } } },
      { label: "tool_press_key_return", step: { tool: "press_key", args: { key: "Return" } } },
      { label: "action_kind_return", step: { action: { kind: "press_key", key: "Return" } } },
      { label: "tool_keyboard_alt_f4", step: { tool: "machine_keyboard", args: { action: "press_key", key: "F4", modifiers: ["alt"] } } },
      { label: "tool_press_key_alt_f4", step: { tool: "press_key", args: { key: "F4", modifiers: ["alt"] } } },
      { label: "action_kind_alt_f4", step: { action: { kind: "press_key", key: "F4", modifiers: ["alt"] } } },
      { label: "tool_keyboard_keys_alt_f4", step: { tool: "machine_keyboard", args: { action: "press_key", keys: ["alt", "F4"] } } },
    ];

    for (const tc of pureCases) {
      let authCalls = 0;
      const seenHashes: Array<string | undefined> = [];
      const res = await executeMachineTool(
        service,
        "machine_batch",
        { steps: [tc.step] },
        makeCtx({
          callerId: `pure-${tc.label}`,
          preAuthorized: false,
          policy: { workspaceRoot: base },
          authorize: async (req) => {
            authCalls += 1;
            seenHashes.push(req.approvalHash);
            return { approved: true, scope: "once" };
          },
        }),
      );
      assert.equal(res.ok, true, `pure case ${tc.label} should succeed: ${JSON.stringify(res.error)}`);
      assert.equal(authCalls, 1, `pure case ${tc.label} must prompt exactly once (got ${authCalls}, hashes=${JSON.stringify(seenHashes)})`);
    }

    for (const tc of pureCases) {
      let authCalls = 0;
      const seenHashes: Array<string | undefined> = [];
      const outPath = join(base, `mixed-${tc.label}.txt`);
      const res = await executeMachineTool(
        service,
        "machine_batch",
        {
          steps: [
            { tool: "machine_fs_ops", args: { action: "write", path: outPath, content: "MIXED_OK" } },
            tc.step,
          ],
        },
        makeCtx({
          callerId: `mixed-${tc.label}`,
          preAuthorized: false,
          policy: { workspaceRoot: base },
          authorize: async (req) => {
            authCalls += 1;
            seenHashes.push(req.approvalHash);
            return { approved: true, scope: "once" };
          },
        }),
      );
      assert.equal(res.ok, true, `mixed case ${tc.label} should succeed: ${JSON.stringify(res.error)}`);
      assert.equal(authCalls, 1, `mixed case ${tc.label} must prompt exactly once (got ${authCalls}, hashes=${JSON.stringify(seenHashes)})`);
      assert.equal(await readFile(outPath, "utf8"), "MIXED_OK");
    }
  });

  it("blocks stale action-only cache bypass when safetyHooks omit approvalHash and consumes scope=once per step", async () => {
    const base = await mkdtemp(join(os.tmpdir(), "ancilla-m5-batch-cache-"));
    tempDirs.push(base);

    // 1. Reviewer r5 scenario: ax_press(ref=1, "Delete") -> click -> ax_press(ref=2, "Save")
    //    when safetyHooks.evaluateAction confirms "Save" without approvalHash.
    const axBackend = new MockMachineBackend();
    axBackend.addWindow({
      id: "win-ax-cache",
      pid: 9101,
      startTime: 1_700_009_101,
      appName: "CacheTestApp",
      title: "Document",
      displayId: "display-0",
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      minimized: false,
      maximized: false,
      visible: true,
      focused: true,
      zIndex: 10,
      controls: [
        {
          nodeId: "btn-delete",
          role: "button",
          name: "Delete",
          bounds: { x: 20, y: 20, width: 100, height: 32 },
          enabled: true,
          focused: false,
          visible: true,
          actionable: true,
          actions: ["press"],
        },
        {
          nodeId: "btn-save",
          role: "button",
          name: "Save",
          bounds: { x: 140, y: 20, width: 100, height: 32 },
          enabled: true,
          focused: false,
          visible: true,
          actionable: true,
          actions: ["press"],
        },
      ],
    });
    const gateForHook = new MachineSafetyGate();
    const axHookSvc = new MachineControlService({
      backend: axBackend,
      fs: createNodeFsDelegate({ workspaceRoots: [base] }),
      enableEscapeMonitor: false,
      safetyHooks: {
        evaluateAction: async (req) => {
          if (req.action === "ax_press" && req.targetElement?.name === "Save") {
            return { verdict: "confirm", forcePrompt: true, reason: "hook confirm Save without hash" };
          }
          return gateForHook.evaluateAction(req);
        },
      },
    });
    services.push(axHookSvc);

    let axAuthCalls = 0;
    const axRes = await executeMachineTool(
      axHookSvc,
      "machine_batch",
      {
        steps: [
          { tool: "ax_press", args: { ref: 1, label: "Delete" } },
          { tool: "click", args: { x: 10, y: 10 } },
          { tool: "ax_press", args: { ref: 2, label: "Save" } },
        ],
      },
      makeCtx({
        preAuthorized: false,
        policy: { workspaceRoot: base },
        authorize: async () => {
          axAuthCalls += 1;
          return { approved: true, scope: "once" };
        },
      }),
    );
    assert.equal(axRes.ok, true);
    assert.equal(axAuthCalls, 2, "step2 Save without approvalHash must not be bypassed by step0 Delete approval");

    // 2. Challenger r5 scenario: type_text multiline step0 -> type_text "send" step1 (forcePrompt: true, no approvalHash)
    const typeBackend = new MockMachineBackend();
    const typeHookSvc = new MachineControlService({
      backend: typeBackend,
      fs: createNodeFsDelegate({ workspaceRoots: [base] }),
      enableEscapeMonitor: false,
      safetyHooks: {
        evaluateAction: async (req) => {
          if (req.action === "type_text" && req.args["textLength"] === 4) {
            return { verdict: "confirm", forcePrompt: true, reason: "hook confirm send without hash" };
          }
          return { verdict: "allow", reason: "hook allow" };
        },
      },
    });
    services.push(typeHookSvc);

    let typeAuthCalls = 0;
    const typeDeniedRes = await executeMachineTool(
      typeHookSvc,
      "machine_batch",
      {
        steps: [
          { tool: "type_text", args: { text: "line1\nline2" } },
          { tool: "type_text", args: { text: "send" } },
        ],
      },
      makeCtx({
        preAuthorized: false,
        policy: { workspaceRoot: base },
        authorize: async (req) => {
          typeAuthCalls += 1;
          if (req.reason?.includes("send")) {
            return { approved: false, reason: "Denied send in test" };
          }
          return { approved: true, scope: "once" };
        },
      }),
    );
    assert.equal(typeDeniedRes.ok, false);
    assert.equal(typeDeniedRes.error?.code, "approval_denied");
    assert.equal(typeAuthCalls, 2);
    const typedSendActions = typeBackend
      .getActionLog()
      .filter((a) => a.kind === "type_text" && a.detail["text"] === "send");
    assert.equal(typedSendActions.length, 0, "denied 'send' step must never execute");

    // 3. Repeated identical-args steps with scope: "once": step0's approval is consumed once and does not cover step1
    const repeatBackend = new MockMachineBackend();
    let repeatHookCalls = 0;
    const repeatSvc = new MachineControlService({
      backend: repeatBackend,
      fs: createNodeFsDelegate({ workspaceRoots: [base] }),
      enableEscapeMonitor: false,
      safetyHooks: {
        evaluateAction: async (req) => {
          if (req.action === "click") {
            repeatHookCalls += 1;
            if (repeatHookCalls === 2) {
              return { verdict: "confirm", forcePrompt: true, reason: "second identical click needs fresh approval" };
            }
            return { verdict: "confirm", forcePrompt: true, reason: "first identical click needs approval" };
          }
          return { verdict: "allow", reason: "allow" };
        },
      },
    });
    services.push(repeatSvc);

    let repeatAuthCalls = 0;
    const repeatRes = await executeMachineTool(
      repeatSvc,
      "machine_batch",
      {
        steps: [
          { tool: "click", args: { x: 50, y: 50 } },
          { tool: "click", args: { x: 50, y: 50 } },
        ],
      },
      makeCtx({
        preAuthorized: false,
        policy: { workspaceRoot: base },
        authorize: async () => {
          repeatAuthCalls += 1;
          if (repeatAuthCalls === 2) {
            return { approved: false, reason: "Denied second click" };
          }
          return { approved: true, scope: "once" };
        },
      }),
    );
    assert.equal(repeatRes.ok, false);
    assert.equal(repeatRes.error?.code, "approval_denied");
    assert.equal(repeatAuthCalls, 2, "scope=once approval on step0 must be consumed once and not cover step1");

    // Also verify pre-check repeated identical confirm steps prompt per step (not shared)
    let preCheckRepeatCalls = 0;
    const { service: stdSvc } = createTestService({ workspaceRoots: [base] });
    const preCheckRepeatRes = await executeMachineTool(
      stdSvc,
      "machine_batch",
      {
        steps: [
          { tool: "type_text", args: { text: "line1\nline2" } },
          { tool: "type_text", args: { text: "line1\nline2" } },
        ],
      },
      makeCtx({
        preAuthorized: false,
        policy: { workspaceRoot: base },
        authorize: async () => {
          preCheckRepeatCalls += 1;
          if (preCheckRepeatCalls === 2) {
            return { approved: false, reason: "Denied second identical multiline step" };
          }
          return { approved: true, scope: "once" };
        },
      }),
    );
    assert.equal(preCheckRepeatRes.ok, false);
    assert.equal(preCheckRepeatRes.error?.code, "approval_denied");
    assert.equal(preCheckRepeatCalls, 2);
  });

  it("M5 Tier 2 boundaries: enforces type_text 16KB cap, key/modifier validation, open_target safety/existence, clipboard 4 MiB & base64, and signal allowlist", async () => {
    const { service } = createTestService();
    const ctx = makeCtx();

    // 1. type_text 16,384-char cap (direct + batch)
    const hugeType = await executeMachineTool(
      service,
      "machine_keyboard",
      { action: "type_text", text: "A".repeat(20_000) },
      ctx,
    );
    assert.equal(hugeType.ok, false);
    assert.equal(hugeType.error?.code, "invalid_arguments");
    assert.match(hugeType.error?.message ?? "", /16384/);

    const hugeBatchType = await executeMachineTool(
      service,
      "machine_batch",
      { steps: [{ tool: "type_text", args: { text: "B".repeat(16_385) } }] },
      ctx,
    );
    assert.equal(hugeBatchType.ok, false);
    assert.equal(hugeBatchType.error?.code, "invalid_arguments");

    const maxOkType = await executeMachineTool(
      service,
      "machine_keyboard",
      { action: "type_text", text: "C".repeat(16_384) },
      ctx,
    );
    assert.equal(maxOkType.ok, true);

    // 2. Unknown key / modifier validation
    for (const badArgs of [
      { action: "press_key", key: "NONEXISTENT_KEY_XYZ_999" },
      { action: "press_key", key: "KeyDoesNotExist", modifiers: ["Control", "Shift"] },
      { action: "press_key", key: "a", modifiers: ["BOGUS_MOD"] },
      { action: "hold_key", key: "NONEXISTENT_HOLD_KEY" },
      { action: "release_key", key: "NONEXISTENT_REL_KEY" },
    ]) {
      const res = await executeMachineTool(service, "machine_keyboard", badArgs, ctx);
      assert.equal(res.ok, false, `Expected error for ${JSON.stringify(badArgs)}`);
      assert.equal(res.error?.code, "invalid_arguments");
    }
    for (const goodArgs of [
      { action: "press_key", key: "Return" },
      { action: "press_key", key: "F12" },
      { action: "press_key", key: "XF86AudioRaiseVolume" },
      { action: "press_key", key: "KP_Enter" },
      { action: "press_key", key: "é" },
      { action: "hold_key", key: "Shift_L" },
      { action: "release_key", key: "Shift_L" },
    ]) {
      const res = await executeMachineTool(service, "machine_keyboard", goodArgs, ctx);
      assert.equal(res.ok, true, `Expected valid key ${JSON.stringify(goodArgs)} to succeed: ${JSON.stringify(res.error)}`);
    }

    // 3. open_target nonexistent path & shell safety block
    const missingApp = await executeMachineTool(
      service,
      "machine_windows",
      { action: "open_app", target: "/nonexistent/ancilla-no-such-bin-9999" },
      ctx,
    );
    assert.equal(missingApp.ok, false);
    assert.equal(missingApp.error?.code, "open_not_found");

    const blockedShellApp = await executeMachineTool(
      service,
      "machine_windows",
      { action: "open_app", target: "rm -rf /" },
      ctx,
    );
    assert.equal(blockedShellApp.ok, false);
    assert.equal(blockedShellApp.error?.code, "safety_denied");

    // 4. clipboard_write 4 MiB cap & base64 validation
    const hugeClipText = await executeMachineTool(
      service,
      "machine_clipboard",
      { action: "write", kind: "text", text: "X".repeat(5 * 1024 * 1024) },
      ctx,
    );
    assert.equal(hugeClipText.ok, false);
    assert.equal(hugeClipText.error?.code, "invalid_arguments");

    const badB64Clip = await executeMachineTool(
      service,
      "machine_clipboard",
      { action: "write", kind: "image", imageBase64: "!!!not-base64!!!", mimeType: "image/png" },
      ctx,
    );
    assert.equal(badB64Clip.ok, false);
    assert.equal(badB64Clip.error?.code, "invalid_arguments");

    const hugeB64Clip = await executeMachineTool(
      service,
      "machine_clipboard",
      {
        action: "write",
        kind: "image",
        imageBase64: Buffer.alloc(4 * 1024 * 1024 + 8).toString("base64"),
        mimeType: "image/png",
      },
      ctx,
    );
    assert.equal(hugeB64Clip.ok, false);
    assert.equal(hugeB64Clip.error?.code, "invalid_arguments");

    // 5. process_signal invalid signal rejected with invalid_arguments before PID lookup
    const badSig = await executeMachineTool(
      service,
      "machine_process",
      { action: "signal", pid: 999999, signal: "SIGBOGUS" },
      ctx,
    );
    assert.equal(badSig.ok, false);
    assert.equal(badSig.error?.code, "invalid_arguments");

    // 6. Malformed trailing/empty chord segments rejected & literal space in key / keys array supported
    for (const badChord of ["ctrl+", "+a", "ctrl++", "ctrl+ "]) {
      const badKeyRes = await executeMachineTool(
        service,
        "machine_keyboard",
        { action: "press_key", key: badChord },
        ctx,
      );
      assert.equal(badKeyRes.ok, false);
      assert.equal(badKeyRes.error?.code, "invalid_arguments");

      const badKeysStrRes = await executeMachineTool(
        service,
        "machine_keyboard",
        { action: "press_key", keys: badChord },
        ctx,
      );
      assert.equal(badKeysStrRes.ok, false);
      assert.equal(badKeysStrRes.error?.code, "invalid_arguments");
    }

    const spaceKeyRes = await executeMachineTool(
      service,
      "machine_keyboard",
      { action: "press_key", key: " " },
      ctx,
    );
    assert.equal(spaceKeyRes.ok, true);

    const ctrlSpaceArrRes = await executeMachineTool(
      service,
      "machine_keyboard",
      { action: "press_key", keys: ["Control", " "] },
      ctx,
    );
    assert.equal(ctrlSpaceArrRes.ok, true);

    // 7. machine_batch rejects malformed chords, focus_window op overrides, and handles clipboard base64 & CLOSE state
    let batchPrompts = 0;
    const batchChordFail = await executeMachineTool(
      service,
      "machine_batch",
      {
        steps: [
          { action: { kind: "type_text", text: "line1\nline2" } },
          { action: { kind: "press_key", key: "ctrl+" } },
        ],
      },
      makeCtx({
        preAuthorized: false,
        authorize: async () => {
          batchPrompts += 1;
          return { approved: true };
        },
      }),
    );
    assert.equal(batchChordFail.ok, false);
    assert.equal(batchChordFail.error?.code, "invalid_arguments");
    assert.equal(batchPrompts, 0);

    const batchFocusFail = await executeMachineTool(
      service,
      "machine_batch",
      {
        steps: [
          { action: { kind: "click", x: 50, y: 50 } },
          { tool: "focus_window", args: { op: "state", state: "close", windowId: "win-notes" } },
        ],
      },
      ctx,
    );
    assert.equal(batchFocusFail.ok, false);
    assert.equal(batchFocusFail.error?.code, "invalid_arguments");

    const validPngB64 = encodePng(createRgba(2, 2, [10, 20, 30, 255])).toString("base64");
    const batchClipAlias = await executeMachineTool(
      service,
      "machine_batch",
      { steps: [{ tool: "clipboard_write", args: { kind: "image", base64: validPngB64 } }] },
      ctx,
    );
    assert.equal(batchClipAlias.ok, true);

    let closePrompts = 0;
    const batchCloseUpper = await executeMachineTool(
      service,
      "machine_batch",
      { steps: [{ tool: "window_state", args: { state: "CLOSE", windowId: "win-notes" } }] },
      makeCtx({
        preAuthorized: true,
        authorize: async () => {
          closePrompts += 1;
          return { approved: false, reason: "Denied" };
        },
      }),
    );
    assert.equal(batchCloseUpper.ok, false);
    assert.equal(batchCloseUpper.error?.code, "approval_denied");
    assert.equal(closePrompts, 1);

    let winClosePrompts = 0;
    const batchWinCloseUpper = await executeMachineTool(
      service,
      "machine_batch",
      { steps: [{ tool: "machine_windows", args: { action: "window_state", state: "CLOSE", windowId: "win-notes" } }] },
      makeCtx({
        preAuthorized: true,
        authorize: async () => {
          winClosePrompts += 1;
          return { approved: false, reason: "Denied" };
        },
      }),
    );
    assert.equal(batchWinCloseUpper.ok, false);
    assert.equal(batchWinCloseUpper.error?.code, "approval_denied");
    assert.equal(winClosePrompts, 1);
  });

  it("canonicalizes machine_windows inside machine_batch so approved steps prompt once and declined steps execute zero actions", async () => {
    // 1. Single-step & mixed-batch window_state CLOSE -> promptCount === 1 when approved, 0 actions when declined
    for (const steps of [
      [{ tool: "machine_windows", args: { action: "window_state", windowId: "win-notes", state: "CLOSE" } }],
      [
        { tool: "machine_system_info", args: { action: "system_info" } },
        { tool: "machine_windows", args: { action: "window_state", windowId: "win-notes", state: "CLOSE" } },
      ],
      [{ tool: "machine_windows", args: { action: "close", windowId: "win-notes" } }],
      [{ tool: "machine_windows", args: { action: "state", windowId: "win-notes", state: " close " } }],
      [{ tool: "window_state", args: { windowId: "win-notes", state: "CLOSE" } }],
      [{ tool: "machine_windows", args: { action: "window_state", title: "Notes", state: "close" } }],
    ]) {
      // Approved path -> promptCount === 1 and window closed
      const backendOk = new MockMachineBackend();
      const serviceOk = new MachineControlService({ backend: backendOk, enableEscapeMonitor: false });
      try {
        let approvedPrompts = 0;
        const okRes = await executeMachineTool(
          serviceOk,
          "machine_batch",
          { steps },
          makeCtx({
            preAuthorized: true,
            authorize: async () => {
              approvedPrompts += 1;
              return { approved: true };
            },
          }),
        );
        assert.equal(okRes.ok, true, `expected batch approve success for ${JSON.stringify(steps)}`);
        assert.equal(approvedPrompts, 1, `expected single prompt for ${JSON.stringify(steps)}`);
        const remainingWins = await backendOk.listWindows();
        assert.equal(
          remainingWins.some((w) => w.id === "win-notes"),
          false,
          `expected win-notes closed for ${JSON.stringify(steps)}`,
        );
      } finally {
        await serviceOk.dispose();
      }

      // Declined path -> promptCount === 1 and 0 backend executions
      const backendDeny = new MockMachineBackend();
      const serviceDeny = new MachineControlService({ backend: backendDeny, enableEscapeMonitor: false });
      try {
        let deniedPrompts = 0;
        const denyRes = await executeMachineTool(
          serviceDeny,
          "machine_batch",
          { steps },
          makeCtx({
            preAuthorized: true,
            authorize: async () => {
              deniedPrompts += 1;
              return { approved: false, reason: "Declined close" };
            },
          }),
        );
        assert.equal(denyRes.ok, false);
        assert.equal(denyRes.error?.code, "approval_denied");
        assert.equal(deniedPrompts, 1);
        assert.equal(backendDeny.getActionLog().length, 0);
        assert.equal((await backendDeny.listWindows()).some((w) => w.id === "win-notes"), true);
      } finally {
        await serviceDeny.dispose();
      }
    }

    // 2. focus_window, move_resize_window, minimize/maximize/restore, open_app, open_url inside machine_batch when safetyGate confirms -> promptCount === 1 each
    const confirmingCases: Array<{ label: string; steps: Array<Record<string, unknown>> }> = [
      { label: "machine_windows focus_window", steps: [{ tool: "machine_windows", args: { action: "focus_window", windowId: "win-notes" } }] },
      { label: "alias focus_window", steps: [{ tool: "focus_window", args: { windowId: "win-notes" } }] },
      {
        label: "machine_windows move_resize_window by id",
        steps: [{ tool: "machine_windows", args: { action: "move_resize_window", windowId: "win-notes", x: 40, y: 50, width: 500, height: 400 } }],
      },
      {
        label: "machine_windows move_resize_window by title",
        steps: [{ tool: "machine_windows", args: { action: "move_resize_window", title: "Notes", bounds: { x: 20, y: 30, width: 640, height: 480 } } }],
      },
      { label: "machine_windows minimize", steps: [{ tool: "machine_windows", args: { action: "minimize", windowId: "win-notes" } }] },
      { label: "machine_windows maximize", steps: [{ tool: "machine_windows", args: { action: "maximize", windowId: "win-notes" } }] },
      { label: "machine_windows restore", steps: [{ tool: "machine_windows", args: { action: "restore", windowId: "win-notes" } }] },
      { label: "machine_windows open_url", steps: [{ tool: "machine_windows", args: { action: "open_url", url: "https://example.com" } }] },
      { label: "machine_windows open_app", steps: [{ tool: "machine_windows", args: { action: "open_app", executable: "MockNotes" } }] },
    ];

    for (const tc of confirmingCases) {
      const backend = new MockMachineBackend();
      const gate = new MachineSafetyGate({ riskScorer: async () => 0.9 });
      const svc = new MachineControlService({ backend, safetyGate: gate, enableEscapeMonitor: false });
      try {
        let prompts = 0;
        const res = await executeMachineTool(
          svc,
          "machine_batch",
          { steps: tc.steps },
          makeCtx({
            preAuthorized: false,
            authorize: async () => {
              prompts += 1;
              return { approved: true };
            },
          }),
        );
        assert.equal(res.ok, true, `${tc.label} failed: ${JSON.stringify(res.error)}`);
        assert.equal(prompts, 1, `${tc.label} expected promptCount === 1, got ${prompts}`);
      } finally {
        await svc.dispose();
      }
    }

    // 3. Multi-step confirmation: step 0 approved, step 1 declined -> step 0 MUST NOT execute
    const backendMulti = new MockMachineBackend();
    await backendMulti.openTarget("MockCanvas");
    const svcMulti = new MachineControlService({ backend: backendMulti, enableEscapeMonitor: false });
    try {
      const initialWins = await backendMulti.listWindows();
      const otherWin = initialWins.find((w) => w.id !== "win-notes");
      assert.ok(otherWin, "expected at least two mock windows");
      let multiPrompts = 0;
      const multiDeny = await executeMachineTool(
        svcMulti,
        "machine_batch",
        {
          steps: [
            { tool: "machine_windows", args: { action: "window_state", windowId: "win-notes", state: "CLOSE" } },
            { tool: "machine_windows", args: { action: "window_state", windowId: otherWin.id, state: "close" } },
          ],
        },
        makeCtx({
          preAuthorized: true,
          authorize: async () => {
            multiPrompts += 1;
            return multiPrompts === 1 ? { approved: true } : { approved: false, reason: "Deny step 1" };
          },
        }),
      );
      assert.equal(multiDeny.ok, false);
      assert.equal(multiDeny.error?.code, "approval_denied");
      assert.equal(multiPrompts, 2);
      assert.equal((await backendMulti.listWindows()).some((w) => w.id === "win-notes"), true);
    } finally {
      await svcMulti.dispose();
    }
  });

  it("supports machine_windows action aliases (set_window_state, activate_window, resize_window, move_window) standalone and inside machine_batch, and skips empty target fallback", async () => {
    // 1. Standalone aliases via executeMachineTool
    const backend = new MockMachineBackend();
    const service = new MachineControlService({ backend, enableEscapeMonitor: false });
    try {
      const ctx = makeCtx({ preAuthorized: true });
      const actRes = await executeMachineTool(
        service,
        "machine_windows",
        { action: "activate_window", windowId: "win-notes" },
        ctx,
      );
      assert.equal(actRes.ok, true, `activate_window failed: ${JSON.stringify(actRes.error)}`);

      const resizeRes = await executeMachineTool(
        service,
        "machine_windows",
        { action: "resize_window", windowId: "win-notes", width: 720, height: 520 },
        ctx,
      );
      assert.equal(resizeRes.ok, true, `resize_window failed: ${JSON.stringify(resizeRes.error)}`);

      const moveRes = await executeMachineTool(
        service,
        "machine_windows",
        { action: "move_window", windowId: "win-notes", x: 120, y: 90 },
        ctx,
      );
      assert.equal(moveRes.ok, true, `move_window failed: ${JSON.stringify(moveRes.error)}`);

      const stateMin = await executeMachineTool(
        service,
        "machine_windows",
        { action: "set_window_state", windowId: "win-notes", state: "minimize" },
        ctx,
      );
      assert.equal(stateMin.ok, true, `set_window_state minimize failed: ${JSON.stringify(stateMin.error)}`);

      // Empty target with dangerous executable fallback must return safety_denied under both preAuthorized true & false
      for (const preAuthorized of [false, true]) {
        const denyFallback = await executeMachineTool(
          service,
          "machine_windows",
          { action: "open_app", target: "", executable: "rm -rf /" },
          makeCtx({ preAuthorized }),
        );
        assert.equal(denyFallback.ok, false);
        assert.equal(
          denyFallback.error?.code,
          "safety_denied",
          `expected safety_denied for empty target + dangerous executable (preAuthorized=${preAuthorized})`,
        );

        const denyBatchFallback = await executeMachineTool(
          service,
          "machine_batch",
          { steps: [{ tool: "machine_windows", args: { action: "open_app", target: "   ", executable: "rm -rf /" } }] },
          makeCtx({ preAuthorized }),
        );
        assert.equal(denyBatchFallback.ok, false);
        assert.equal(
          denyBatchFallback.error?.code,
          "safety_denied",
          `expected safety_denied in batch for whitespace target + dangerous executable (preAuthorized=${preAuthorized})`,
        );
      }

      // Empty target without fallback keys still returns invalid_arguments
      const emptyOnly = await executeMachineTool(
        service,
        "machine_windows",
        { action: "open_app", target: "" },
        ctx,
      );
      assert.equal(emptyOnly.ok, false);
      assert.equal(emptyOnly.error?.code, "invalid_arguments");
    } finally {
      await service.dispose();
    }

    // 2. Inside machine_batch with confirmation gate (1x prompt for set_window_state CLOSE and safetyGate confirm aliases)
    const backendClose = new MockMachineBackend();
    const svcClose = new MachineControlService({ backend: backendClose, enableEscapeMonitor: false });
    try {
      let prompts = 0;
      const batchClose = await executeMachineTool(
        svcClose,
        "machine_batch",
        { steps: [{ tool: "machine_windows", args: { action: "set_window_state", windowId: "win-notes", state: "CLOSE" } }] },
        makeCtx({
          preAuthorized: true,
          authorize: async () => {
            prompts += 1;
            return { approved: true };
          },
        }),
      );
      assert.equal(batchClose.ok, true, `set_window_state CLOSE batch failed: ${JSON.stringify(batchClose.error)}`);
      assert.equal(prompts, 1);
      assert.equal((await backendClose.listWindows()).some((w) => w.id === "win-notes"), false);
    } finally {
      await svcClose.dispose();
    }

    for (const stepArgs of [
      { action: "activate_window", windowId: "win-notes" },
      { action: "resize_window", windowId: "win-notes", width: 640, height: 480 },
      { action: "move_window", windowId: "win-notes", x: 50, y: 60 },
      { action: "set_window_state", windowId: "win-notes", state: "minimize" },
    ]) {
      const b = new MockMachineBackend();
      const gate = new MachineSafetyGate({ riskScorer: async () => 0.9 });
      const svc = new MachineControlService({ backend: b, safetyGate: gate, enableEscapeMonitor: false });
      try {
        let prompts = 0;
        const res = await executeMachineTool(
          svc,
          "machine_batch",
          { steps: [{ tool: "machine_windows", args: stepArgs }] },
          makeCtx({
            preAuthorized: false,
            authorize: async () => {
              prompts += 1;
              return { approved: true };
            },
          }),
        );
        assert.equal(res.ok, true, `batch ${stepArgs.action} failed: ${JSON.stringify(res.error)}`);
        assert.equal(prompts, 1, `expected 1 prompt for batch ${stepArgs.action}`);
      } finally {
        await svc.dispose();
      }
    }
  });

  it("prioritizes executable/command/cmd ahead of target when non-empty args array is provided in open_app", () => {
    assert.equal(
      resolveOpenTargetCandidate({
        target: "python3 /tmp/script.py",
        command: "python3",
        args: ["/tmp/script.py"],
      }),
      "python3",
    );
    assert.equal(
      resolveOpenTargetCandidate({
        target: "python3 /tmp/script.py",
        executable: "/usr/bin/python3",
        command: "python3",
        args: ["/tmp/script.py"],
      }),
      "/usr/bin/python3",
    );
    assert.equal(
      resolveOpenTargetCandidate({
        target: "python3",
        args: ["/tmp/script.py"],
      }),
      "python3",
    );
    assert.equal(
      resolveOpenTargetCandidate({
        target: "https://example.com",
        command: "firefox",
      }),
      "https://example.com",
    );
  });
});
