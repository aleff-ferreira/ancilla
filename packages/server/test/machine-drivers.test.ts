import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import {
  LinuxMachineBackend,
  MACOS_CGEVENT_TAG,
  MacosMachineBackend,
  MockMachineBackend,
  WINDOWS_SENDINPUT_TAG,
  WindowsMachineBackend,
  buildWindowsWorkerScript,
  chunkUtf16Safe,
  createMachineBackend,
  detectBackendCapabilities,
  resolveBackendKind,
  resolveMacosKeyCode,
  resolveWindowsVirtualKey,
} from "../src/machine/backends/index.js";
import type { WorkerChildLike } from "../src/machine/backends/linux.js";
import { PerceptionError, createRgba, encodePng } from "../src/machine/perception.js";

class FakeWorkerChild extends EventEmitter implements WorkerChildLike {
  pid = 42424;
  stdinBuf: string[] = [];
  stdinStream = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  killedSignals: string[] = [];
  onRequest?: (req: { id: number; op: string; params: Record<string, unknown> }, child: FakeWorkerChild) => void;

  stdin = {
    write: (chunk: string) => {
      this.stdinBuf.push(chunk);
      for (const line of chunk.split("\n")) {
        const t = line.trim();
        if (!t) continue;
        try {
          const req = JSON.parse(t) as { id: number; op: string; params: Record<string, unknown> };
          if (req.op === "shutdown") {
            this.emitJson({ id: req.id, ok: true, result: { shutdown: true } });
            this.exitCode = 0;
            this.emit("exit", 0, null);
          } else {
            this.onRequest?.(req, this);
          }
        } catch {
          /* ignore */
        }
      }
      return true;
    },
    end: () => {
      this.stdinStream.end();
    },
  };

  emitJson(obj: unknown): void {
    this.stdout.write(`${JSON.stringify(obj)}\n`);
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(String(signal ?? "SIGTERM"));
    if (this.exitCode === null) {
      this.exitCode = 0;
      this.emit("exit", 0, typeof signal === "string" ? signal : null);
    }
    return true;
  }

  crash(code = 1): void {
    if (this.exitCode === null) {
      this.exitCode = code;
      this.emit("exit", code, null);
    }
  }
}

function makeSamplePng(width = 8, height = 8): Buffer {
  return encodePng(createRgba(width, height, [12, 120, 210, 255]), { colorType: "auto", filter: "none" });
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempProcRoot(pid: number, startTicks: number, btimeSec: number): Promise<string> {
  const dir = await fs.mkdtemp(join(os.tmpdir(), "ancilla-proc-test-"));
  tempDirs.push(dir);
  await fs.writeFile(join(dir, "stat"), `cpu  1 0 1 10 0 0 0 0 0 0\nbtime ${btimeSec}\n`, "utf8");
  await fs.writeFile(join(dir, "meminfo"), "MemTotal:       16384000 kB\nMemAvailable:    8192000 kB\n", "utf8");
  const pDir = join(dir, String(pid));
  await fs.mkdir(pDir, { recursive: true });
  // Fields after "(name) ": [0]=state [1]=ppid ... [11]=utime [12]=stime ... [19]=starttime ... [21]=rss
  const fields = new Array(24).fill("0");
  fields[0] = "S";
  fields[1] = "1";
  fields[11] = "25";
  fields[12] = "10";
  fields[19] = String(startTicks);
  fields[21] = "1024";
  await fs.writeFile(join(pDir, "stat"), `${pid} (fakeapp) ${fields.join(" ")}\n`, "utf8");
  await fs.writeFile(join(pDir, "status"), `Name:\tfakeapp\nUid:\t1000\t1000\t1000\t1000\n`, "utf8");
  await fs.writeFile(join(pDir, "cmdline"), `/usr/bin/fakeapp\0--flag\0`, "utf8");
  return dir;
}

describe("machine backends factory (backends/index.ts)", () => {
  it("resolves backend kinds across platforms and rejects unsupported platforms", async () => {
    assert.equal(resolveBackendKind("auto", "linux"), "linux");
    assert.equal(resolveBackendKind("auto", "darwin"), "macos");
    assert.equal(resolveBackendKind("auto", "win32"), "windows");
    assert.equal(resolveBackendKind("mock", "freebsd" as NodeJS.Platform), "mock");
    assert.throws(() => resolveBackendKind("auto", "freebsd" as NodeJS.Platform), /Unsupported platform/);

    const mockBackend = createMachineBackend({ kind: "mock" });
    assert.ok(mockBackend instanceof MockMachineBackend);
    assert.equal(mockBackend.name, "mock");
    const caps = await detectBackendCapabilities({ kind: "mock" });
    assert.equal(caps.ax, true);
    assert.equal(caps.displayServer, "mock");

    const unsupportedCaps = await detectBackendCapabilities({ kind: "auto", platform: "aix" as NodeJS.Platform });
    assert.equal(unsupportedCaps.ax, false);
    assert.ok((unsupportedCaps.degradedReasons ?? []).length > 0);
  });
});

describe("LinuxMachineBackend (DI unit & contract tests)", () => {
  it("handles chunked NDJSON framing, request correlation, timeouts, AbortSignal, and crash auto-restart", async () => {
    let spawnCount = 0;
    const spawned: FakeWorkerChild[] = [];
    const backend = new LinuxMachineBackend({
      requestTimeoutMs: 120,
      maxBackoffMs: 10,
      spawnWorker: () => {
        spawnCount += 1;
        const child = new FakeWorkerChild();
        spawned.push(child);
        child.onRequest = (req, c) => {
          if (req.op === "list_displays") {
            const payload = JSON.stringify({
              id: req.id,
              ok: true,
              result: {
                displays: [
                  {
                    id: "display-0",
                    primary: true,
                    bounds: { x: 0, y: 0, width: 1000, height: 500 },
                    scaleFactor: 2,
                    width: 2000,
                    height: 1000,
                  },
                ],
              },
            });
            // Split response across chunks to test framing
            c.stdout.write(payload.slice(0, 20));
            setTimeout(() => c.stdout.write(`${payload.slice(20)}\n`), 5);
          } else if (req.op === "list_windows") {
            // Never respond to test timeout
          }
        };
        setImmediate(() => child.emitJson({ ready: true, capabilities: { ax: true, hid: true, screenCapture: true, clipboard: true, windowManage: true, multiDisplay: false, displayServer: "x11" } }));
        return child;
      },
    });

    const displays = await backend.listDisplays();
    assert.equal(displays.length, 1);
    assert.equal(spawnCount, 1);

    // AbortSignal rejection
    const ac = new AbortController();
    ac.abort();
    const aborted = await backend.executeGuiAction({ kind: "move", x: 10, y: 10 }, { signal: ac.signal });
    assert.equal(aborted.ok, false);
    assert.equal(aborted.errorCode, "aborted");

    // Timeout test
    await assert.rejects(() => backend.listWindows(), /timed out/);

    // Crash recovery test
    spawned[0]!.crash(139);
    const displaysAfterCrash = await backend.listDisplays();
    assert.equal(displaysAfterCrash.length, 1);
    assert.equal(spawnCount, 2);

    await backend.dispose();
    assert.equal(spawned[1]!.exitCode, 0);
  });

  it("enforces observeScreen coordSpaces, rawRgba, regionPt, INVALID_INSPECT_RECT, and atomic manageWindow validation", async () => {
    const samplePng = makeSamplePng(100, 50);
    const workerCalls: Array<{ op: string; params: Record<string, unknown> }> = [];
    const backend = new LinuxMachineBackend({
      spawnWorker: () => {
        const child = new FakeWorkerChild();
        child.onRequest = (req, c) => {
          workerCalls.push({ op: req.op, params: req.params });
          if (req.op === "list_displays") {
            c.emitJson({
              id: req.id,
              ok: true,
              result: {
                displays: [
                  {
                    id: "display-0",
                    primary: true,
                    bounds: { x: 100, y: 50, width: 1000, height: 500 },
                    scaleFactor: 2,
                    width: 2000,
                    height: 1000,
                  },
                ],
              },
            });
          } else if (req.op === "observe_screen") {
            c.emitJson({
              id: req.id,
              ok: true,
              result: {
                width: 100,
                height: 50,
                bufferBase64: samplePng.toString("base64"),
                mimeType: "image/png",
              },
            });
          } else if (req.op === "list_windows") {
            c.emitJson({
              id: req.id,
              ok: true,
              result: {
                windows: [
                  {
                    id: "0x001",
                    title: "Editor",
                    appName: "editor",
                    pid: 500,
                    startTime: 1000,
                    bounds: { x: 120, y: 80, width: 400, height: 300 },
                    displayId: "display-0",
                    focused: true,
                    minimized: false,
                    maximized: false,
                    visible: true,
                  },
                ],
              },
            });
          } else if (req.op === "manage_window") {
            c.emitJson({
              id: req.id,
              ok: true,
              result: {
                id: "0x001",
                title: "Editor",
                appName: "editor",
                pid: 500,
                bounds: { x: req.params.x, y: req.params.y, width: req.params.width, height: req.params.height },
                focused: true,
                minimized: false,
                maximized: false,
                visible: true,
              },
            });
          }
        };
        setImmediate(() => child.emitJson({ ready: true, capabilities: { ax: true, hid: true, screenCapture: true, clipboard: true, windowManage: true, multiDisplay: false, displayServer: "x11" } }));
        return child;
      },
    });

    await assert.rejects(
      () => backend.observeScreen({ region: { x: 0, y: 0, width: 0, height: 10 }, coordSpace: "frame" }),
      (e: unknown) => e instanceof PerceptionError && e.code === "INVALID_INSPECT_RECT",
    );
    await assert.rejects(
      () => backend.observeScreen({ region: { x: 5000, y: 5000, width: 10, height: 10 }, coordSpace: "frame" }),
      (e: unknown) => e instanceof PerceptionError && e.code === "INVALID_INSPECT_RECT",
    );

    const obs = await backend.observeScreen({
      region: { x: 100, y: 200, width: 200, height: 100 },
      coordSpace: "norm1000",
    });
    assert.ok(obs.regionPt);
    assert.equal(obs.regionPt.x, 100);
    assert.equal(obs.regionPt.y, 100);
    assert.ok(obs.rawRgba && obs.rawRgba.length === 100 * 50 * 4);

    const obsHidden = await backend.observeScreen({ includeImage: false });
    assert.equal(obsHidden.buffer.length, 0);

    // Atomic upfront validation for manageWindow move_resize
    const callsBefore = workerCalls.length;
    for (const space of ["global", "display", "frame", "norm1000"] as const) {
      await assert.rejects(
        () => backend.manageWindow({ op: "move_resize", windowId: "0x001", x: 10, y: 10, width: 0, height: 50, coordSpace: space }),
        (e: unknown) => e instanceof PerceptionError && e.code === "INVALID_COORDINATE",
      );
    }
    assert.equal(workerCalls.length, callsBefore, "worker must not be called on invalid move_resize");

    const moved = await backend.manageWindow({
      op: "move_resize",
      windowId: "0x001",
      x: 50,
      y: 25,
      width: 300,
      height: 200,
      coordSpace: "display",
    });
    assert.ok("bounds" in moved);
    assert.equal(moved.bounds.x, 150);
    assert.equal(moved.bounds.y, 75);

    await backend.dispose();
  });

  it("enforces ProcessBind, AX password/disabled guards, releaseAll({dragOrigin}), clipboard redaction, openTarget & signalProcess", async () => {
    const pid = 5555;
    const btimeSec = 1700000000;
    const startTicks = 2500;
    const expectedStartTime = Math.round((btimeSec + startTicks / 100) * 1000);
    const procRoot = await makeTempProcRoot(pid, startTicks, btimeSec);
    const workerOps: Array<{ op: string; params: Record<string, unknown> }> = [];
    const execCalls: Array<{ file: string; args: string[] }> = [];

    const backend = new LinuxMachineBackend({
      procRoot,
      execCommand: async (file, args) => {
        execCalls.push({ file, args });
        if (file === "nvidia-smi") {
          return { stdout: "0, NVIDIA GeForce RTX 4090, 500, 24564, 12, 48\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0, pid: 7777 };
      },
      spawnWorker: () => {
        const child = new FakeWorkerChild();
        child.onRequest = (req, c) => {
          workerOps.push({ op: req.op, params: req.params });
          if (req.op === "list_displays") {
            c.emitJson({
              id: req.id,
              ok: true,
              result: {
                displays: [
                  { id: "display-0", primary: true, bounds: { x: 0, y: 0, width: 1280, height: 800 }, scaleFactor: 1, width: 1280, height: 800 },
                ],
              },
            });
          } else if (req.op === "list_windows") {
            c.emitJson({
              id: req.id,
              ok: true,
              result: {
                windows: [
                  {
                    id: "0xabc",
                    title: "AppWin",
                    appName: "fakeapp",
                    pid,
                    bounds: { x: 10, y: 10, width: 600, height: 400 },
                    displayId: "display-0",
                    focused: true,
                    minimized: false,
                    maximized: false,
                    visible: true,
                  },
                ],
              },
            });
          } else if (req.op === "query_ax") {
            c.emitJson({
              id: req.id,
              ok: true,
              result: {
                app: "fakeapp",
                pid,
                windowTitle: "AppWin",
                elements: [
                  {
                    ref: 1,
                    nodeId: "0.0",
                    role: "button",
                    name: "Save",
                    bounds: { x: 20, y: 20, width: 80, height: 30 },
                    enabled: true,
                    focused: false,
                    visible: true,
                    actionable: true,
                    actions: ["press"],
                  },
                  {
                    ref: 2,
                    nodeId: "0.1",
                    role: "button",
                    name: "DisabledBtn",
                    bounds: { x: 20, y: 60, width: 80, height: 30 },
                    enabled: false,
                    focused: false,
                    visible: true,
                    actionable: true,
                    actions: ["press"],
                  },
                  {
                    ref: 3,
                    nodeId: "0.2",
                    role: "password",
                    roleCode: 40,
                    name: "Pass",
                    value: "hunter2",
                    bounds: { x: 20, y: 100, width: 120, height: 30 },
                    enabled: true,
                    focused: false,
                    visible: true,
                    actionable: true,
                    isPassword: true,
                  },
                  {
                    ref: 4,
                    nodeId: "0.2.0",
                    parentId: "0.2",
                    role: "button",
                    name: "Show Password",
                    bounds: { x: 150, y: 100, width: 30, height: 30 },
                    enabled: true,
                    focused: false,
                    visible: true,
                    actionable: true,
                  },
                ],
              },
            });
          } else if (req.op === "clipboard_read") {
            c.emitJson({ id: req.id, ok: true, result: { kind: "text", text: "token=sk-1234567890abcdef12345" } });
          } else if (req.op === "clipboard_write") {
            c.emitJson({ id: req.id, ok: true, result: { ok: true } });
          } else {
            c.emitJson({ id: req.id, ok: true, result: { ok: true } });
          }
        };
        setImmediate(() => child.emitJson({ ready: true, capabilities: { ax: true, hid: true, screenCapture: true, clipboard: true, windowManage: true, multiDisplay: false, displayServer: "x11" } }));
        return child;
      },
    });

    // Process inspection & ProcessBind
    const inspected = await backend.inspectProcess(pid);
    assert.ok(inspected);
    assert.equal(inspected.startTime, expectedStartTime);

    const stale = await backend.executeGuiAction(
      { kind: "move", x: 50, y: 50 },
      { targetBind: { pid, startTime: expectedStartTime + 999 } },
    );
    assert.equal(stale.ok, false);
    assert.equal(stale.errorCode, "stale_target");

    const offWin = await backend.executeGuiAction(
      { kind: "move", x: 50, y: 50 },
      { targetBind: { pid, startTime: expectedStartTime, windowId: "0xdead" } },
    );
    assert.equal(offWin.ok, false);
    assert.equal(offWin.errorCode, "off_target_window");

    // AX password exclusion & per-filter dedup
    const ax1 = await backend.queryAccessibility({});
    assert.equal(ax1.suppressedSensitiveCount, 2);
    assert.equal(ax1.elements.length, 2);
    assert.equal(ax1.unchanged, false);

    const disabledRes = await backend.executeGuiAction({ kind: "ax_press", ref: 2, tableId: ax1.tableId });
    assert.equal(disabledRes.ok, false);
    assert.equal(disabledRes.errorCode, "element_disabled");

    const axFiltered = await backend.queryAccessibility({ name: "Save" });
    assert.equal(axFiltered.unchanged, false);
    const axFiltered2 = await backend.queryAccessibility({ name: "Save" });
    assert.equal(axFiltered2.unchanged, true);
    const axBackToAll = await backend.queryAccessibility({});
    assert.equal(axBackToAll.unchanged, false);
    assert.equal(axBackToAll.elements.length, 2);

    // Drag-origin releaseAll
    await backend.executeGuiAction({ kind: "hold_mouse", x: 300, y: 200, button: "left" });
    await backend.executeGuiAction({ kind: "hold_key", key: "Shift" });
    await backend.releaseAll({ dragOrigin: { x: 120, y: 140 } });
    const relCall = workerOps.find((c) => c.op === "hid_release_all");
    assert.ok(relCall);
    assert.deepEqual(relCall.params.dragOrigin, { x: 120, y: 140 });
    assert.deepEqual(relCall.params.buttons, ["left"]);
    assert.deepEqual(relCall.params.keys, ["Shift"]);

    // Clipboard redaction & PNG validation
    const clip = await backend.clipboardRead("text");
    assert.equal(clip.kind, "text");
    assert.ok(!clip.text?.includes("sk-1234567890"));
    assert.ok((clip.redacted ?? []).length > 0);
    await assert.rejects(() => backend.clipboardWrite({ kind: "image", imageBase64: "bm90LXBuZw==" }), PerceptionError);

    // openTarget validation
    assert.equal((await backend.openTarget("javascript:alert(1)")).ok, false);
    assert.equal((await backend.openTarget("foo\nbar")).ok, false);
    assert.equal((await backend.openTarget("https://example.com")).ok, true);
    assert.equal(execCalls.some((c) => c.file === "xdg-open" && c.args[0] === "https://example.com"), true);

    // signalProcess protections
    assert.deepEqual(await backend.signalProcess(1, "SIGTERM"), { ok: false, error: "protected_pid" });
    assert.deepEqual(await backend.signalProcess(process.pid, "SIGTERM"), { ok: false, error: "protected_pid" });
    assert.deepEqual(await backend.signalProcess(99999999, "SIGTERM"), { ok: false, error: "process_not_found" });

    // SystemInfo GPU parsing
    const sys = await backend.getSystemInfo();
    assert.equal(sys.gpus?.[0]?.name, "NVIDIA GeForce RTX 4090");

    await backend.dispose();
  });

  it("rejects immediately with 0 stdin writes when AbortSignal fires during ensureWorker() startup and supports cooperative drag abort", async () => {
    const spawnedChildren: FakeWorkerChild[] = [];
    const workerOps: Array<{ op: string; params: Record<string, unknown> }> = [];
    const startupBackend = new LinuxMachineBackend({
      spawnWorker: () => {
        const child = new FakeWorkerChild();
        spawnedChildren.push(child);
        // Delay ready signal beyond abort trigger
        setTimeout(
          () =>
            child.emitJson({
              ready: true,
              capabilities: { ax: true, hid: true, screenCapture: true, clipboard: true, windowManage: true, multiDisplay: false, displayServer: "x11" },
            }),
          150,
        );
        return child;
      },
    });

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    const t0 = Date.now();
    await assert.rejects(
      () => startupBackend.executeGuiAction({ kind: "move", x: 55, y: 66 }, { signal: ac.signal }),
      /aborted/,
    );
    assert.ok(Date.now() - t0 < 120, "Abort during ensureWorker must reject immediately without waiting for ready");
    assert.equal(spawnedChildren.length, 1);
    assert.equal(spawnedChildren[0]!.stdinBuf.length, 0, "Zero worker stdin writes when aborted during startup");
    await startupBackend.dispose();

    const dragBackend = new LinuxMachineBackend({
      spawnWorker: () => {
        const child = new FakeWorkerChild();
        child.onRequest = (req, c) => {
          workerOps.push({ op: req.op, params: req.params });
          c.emitJson({ id: req.id, ok: true, result: { ok: true } });
        };
        setImmediate(() =>
          child.emitJson({
            ready: true,
            capabilities: { ax: true, hid: true, screenCapture: true, clipboard: true, windowManage: true, multiDisplay: false, displayServer: "x11" },
          }),
        );
        return child;
      },
    });

    const dragAc = new AbortController();
    setTimeout(() => dragAc.abort(), 60);
    const dragStart = Date.now();
    const dragRes = await dragBackend.executeGuiAction(
      { kind: "drag", fromX: 10, fromY: 20, toX: 300, toY: 400, durationMs: 800, steps: 20 },
      { signal: dragAc.signal },
    );
    assert.equal(dragRes.ok, false);
    assert.equal(dragRes.errorCode, "aborted");
    assert.ok(Date.now() - dragStart < 300);
    assert.ok(!workerOps.some((c) => c.op === "hid_release_mouse"), "Aborted drag must not drop at destination");
    await dragBackend.releaseAll();
    const relCall = workerOps.find((c) => c.op === "hid_release_all");
    assert.ok(relCall);
    assert.deepEqual(relCall.params.dragOrigin, { x: 10, y: 20 });
    assert.deepEqual(relCall.params.buttons, ["left"]);
    await dragBackend.dispose();
  });
});

describe("MacosMachineBackend (DI unit & contract tests)", () => {
  it("chunks UTF-16 safely without splitting surrogate pairs and resolves keycodes", () => {
    const emojiText = "hello 🚀🌟 world 1234567890";
    const chunks = chunkUtf16Safe(emojiText, 16);
    assert.ok(chunks.length >= 2);
    for (const c of chunks) {
      assert.ok(c.length <= 16);
      assert.equal(Buffer.from(c, "utf8").toString("utf8"), c);
    }
    assert.equal(chunks.join(""), emojiText);
    assert.equal(resolveMacosKeyCode("Return")?.code, 36);
    assert.equal(resolveMacosKeyCode("cmd")?.code, 55);
  });

  it("verifies screencapture, CGEvent tag, dragOrigin releaseAll, clipboard UTF-8 + PNG, atomic manageWindow, and ps parsing", async () => {
    const samplePng = makeSamplePng(40, 20);
    const invocations: Array<{ file: string; args: string[]; input?: string; lcAll?: string }> = [];

    const backend = new MacosMachineBackend({
      execCommand: async (file, args, opts) => {
        invocations.push({ file, args, input: opts?.input, lcAll: opts?.env?.LC_ALL });
        if (file === "osascript") {
          const src = opts?.input ?? "";
          if (src.includes("CGGetActiveDisplayList") && src.includes("NSScreen")) {
            return {
              stdout: JSON.stringify([
                {
                  id: "display-1",
                  name: "Built-in",
                  primary: true,
                  bounds: { x: 0, y: 0, width: 1440, height: 900 },
                  workArea: { x: 0, y: 25, width: 1440, height: 875 },
                  scaleFactor: 2,
                  width: 2880,
                  height: 1800,
                  dpi: 144,
                },
              ]),
              stderr: "",
              exitCode: 0,
            };
          }
          if (src.includes("AXIsProcessTrusted")) {
            return { stdout: JSON.stringify({ ax: false, screenCapture: true, displayCount: 1 }), stderr: "", exitCode: 0 };
          }
          if (src.includes("CGWindowListCopyWindowInfo")) {
            return {
              stdout: JSON.stringify([
                {
                  id: "101",
                  title: "Notes",
                  appName: "Notes",
                  pid: 333,
                  bounds: { x: 100, y: 100, width: 500, height: 400 },
                  focused: true,
                  minimized: false,
                  maximized: false,
                  visible: true,
                },
              ]),
              stderr: "",
              exitCode: 0,
            };
          }
          if (src.includes("AXUIElementCreateApplication") && src.includes("function walk(")) {
            return {
              stdout: JSON.stringify({
                app: "Notes",
                pid: 333,
                windowTitle: "Notes",
                elements: [
                  { ref: 1, nodeId: "0.0", role: "AXButton", name: "New", bounds: { x: 120, y: 120, width: 60, height: 24 }, enabled: true, focused: false, visible: true, actionable: true, actions: ["press"] },
                  { ref: 2, nodeId: "0.1", role: "AXSecureTextField", name: "Secret", bounds: { x: 120, y: 160, width: 120, height: 24 }, enabled: true, focused: false, visible: true, actionable: true, isPassword: true },
                ],
              }),
              stderr: "",
              exitCode: 0,
            };
          }
          if (src.includes("NSPasteboardTypePNG")) {
            return { stdout: JSON.stringify({ hasImage: false }), stderr: "", exitCode: 0 };
          }
          return { stdout: JSON.stringify({ ok: true }), stderr: "", exitCode: 0 };
        }
        if (file === "screencapture") {
          const outPath = args[args.length - 1]!;
          await fs.writeFile(outPath, samplePng);
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (file === "ps") {
          return {
            stdout: "  333     1  1.2  32768 Tue Dec 15 19:20:00 2026 testuser /Applications/Notes.app/Contents/MacOS/Notes\n",
            stderr: "",
            exitCode: 0,
          };
        }
        if (file === "pbpaste") {
          return { stdout: "ghp_abcdefghijklmnopqrstuvwxyz1234567890", stderr: "", exitCode: 0 };
        }
        if (file === "pbcopy" || file === "open") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });

    const caps = await backend.getCapabilities();
    assert.equal(caps.ax, false);
    assert.ok(caps.degradedReasons?.includes("accessibility_permission_denied"));

    const obs = await backend.observeScreen({
      region: { x: 0, y: 0, width: 500, height: 500 },
      coordSpace: "norm1000",
    });
    assert.ok(obs.rawRgba && obs.rawRgba.length === 40 * 20 * 4);
    assert.ok(invocations.some((i) => i.file === "screencapture" && i.args.includes("-R")));

    const ax = await backend.queryAccessibility({});
    assert.equal(ax.suppressedSensitiveCount, 1);
    assert.equal(ax.elements.length, 1);

    await backend.executeGuiAction({ kind: "hold_mouse", x: 200, y: 300, button: "left" });
    await backend.executeGuiAction({ kind: "hold_key", key: "shift" });
    await backend.releaseAll({ dragOrigin: { x: 50, y: 60 } });

    const cgScripts = invocations.filter((i) => i.file === "osascript" && i.input?.includes(String(MACOS_CGEVENT_TAG)));
    assert.ok(cgScripts.length >= 3);
    assert.ok(cgScripts.some((s) => s.input?.includes('"kind":"move"') && s.input?.includes('"x":50,"y":60')));

    await assert.rejects(
      () => backend.manageWindow({ op: "move_resize", windowId: "101", x: Number.NaN, width: 200, height: 200 }),
      (e: unknown) => e instanceof PerceptionError && e.code === "INVALID_COORDINATE",
    );

    const clip = await backend.clipboardRead("text");
    assert.equal(clip.kind, "text");
    assert.ok(!clip.text?.includes("ghp_"));
    assert.equal(invocations.find((i) => i.file === "pbpaste")?.lcAll, "en_US.UTF-8");

    assert.equal((await backend.openTarget("vbscript:msgbox(1)")).ok, false);
    assert.equal((await backend.openTarget("TextEdit")).ok, true);
    assert.deepEqual(await backend.signalProcess(1, "SIGTERM"), { ok: false, error: "protected_pid" });
    assert.deepEqual(await backend.signalProcess(99999999, "SIGTERM"), { ok: false, error: "process_not_found" });

    // ProcessBind & ax_press / ax_type
    const proc333 = await backend.inspectProcess(333);
    assert.ok(proc333?.startTime);
    const staleMac = await backend.executeGuiAction(
      { kind: "move", x: 10, y: 10 },
      { targetBind: { pid: 333, startTime: proc333.startTime! + 500 } },
    );
    assert.equal(staleMac.errorCode, "stale_target");

    const axPressMac = await backend.executeGuiAction(
      { kind: "ax_press", ref: 1, tableId: ax.tableId },
      { targetBind: { pid: 333, startTime: proc333.startTime!, windowId: "101" } },
    );
    assert.equal(axPressMac.ok, true);
    assert.equal(axPressMac.tier, "ax");

    // Clipboard PNG write validation
    await backend.clipboardWrite({ kind: "image", imageBase64: samplePng.toString("base64"), mimeType: "image/png" });
    await assert.rejects(() => backend.clipboardWrite({ kind: "image", imageBase64: "bm90LXBuZw==" }), PerceptionError);

    // AXWindows[0] fallback in manageWindow(state: "restore" / "move_resize") and press_key modifiers/repeat fallback
    await backend.manageWindow({ op: "state", windowId: "101", state: "restore" });
    await backend.manageWindow({ op: "move_resize", windowId: "101", x: 10, y: 20, width: 300, height: 200 });
    assert.ok(invocations.some((i) => i.file === "osascript" && i.input?.includes('"AXWindows"')));

    await backend.executeGuiAction({ kind: "press_key", key: "é", modifiers: ["cmd", "shift"], repeat: 2 });
    const unicodeFallback = invocations.find(
      (i) => i.file === "osascript" && i.input?.includes('"kind":"type_unicode_chunks"') && i.input?.includes('"repeat":2'),
    );
    assert.ok(unicodeFallback, "press_key fallback must preserve modifiers and repeat");
  });
});

describe("WindowsMachineBackend (DI unit & contract tests)", () => {
  it("launches PowerShell worker via RemoteSigned -File with -Sta, DPI awareness, DefinePInvokeMethod, 0x414E434C tag, DWM & UIA guards, and cleans up temp script", async () => {
    let capturedArgs: string[] = [];
    let workerChild: FakeWorkerChild | null = null;
    const samplePng = makeSamplePng(16, 16);

    const backend = new WindowsMachineBackend({
      spawnWorker: (_cmd, args) => {
        capturedArgs = args;
        const child = new FakeWorkerChild();
        workerChild = child;
        child.onRequest = (req, c) => {
          if (req.op === "list_displays") {
            c.emitJson({
              id: req.id,
              ok: true,
              result: {
                displays: [
                  { id: "display-0", primary: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1.5, width: 1920, height: 1080, dpi: 144 },
                ],
              },
            });
          } else if (req.op === "observe_screen") {
            c.emitJson({
              id: req.id,
              ok: true,
              result: { width: 16, height: 16, bufferBase64: samplePng.toString("base64"), mimeType: "image/png" },
            });
          } else if (req.op === "list_windows") {
            c.emitJson({
              id: req.id,
              ok: true,
              result: {
                windows: [
                  { id: "0x1020", title: "Notepad", appName: "notepad", pid: 4040, startTime: 1700000000000, bounds: { x: 10, y: 10, width: 600, height: 400 }, focused: true, minimized: false, maximized: false, visible: true },
                ],
              },
            });
          } else if (req.op === "query_ax") {
            c.emitJson({
              id: req.id,
              ok: true,
              result: {
                app: "notepad",
                pid: 4040,
                windowTitle: "Notepad",
                elements: [
                  { ref: 1, nodeId: "0.0", role: "Button", name: "OK", bounds: { x: 20, y: 20, width: 60, height: 24 }, enabled: true, focused: false, visible: true, actionable: true, actions: ["press"] },
                  { ref: 2, nodeId: "0.1", role: "Edit", name: "Secret", bounds: { x: 20, y: 60, width: 120, height: 24 }, enabled: true, focused: false, visible: true, actionable: true, isPassword: true },
                ],
              },
            });
          } else if (req.op === "list_processes") {
            c.emitJson({
              id: req.id,
              ok: true,
              result: { processes: [{ pid: 4040, ppid: 1, name: "notepad.exe", command: "notepad.exe", startTime: 1700000000000, status: "running" }] },
            });
          } else if (req.op === "clipboard_read") {
            c.emitJson({ id: req.id, ok: true, result: { kind: "text", text: "Bearer abcdefghijklmnopqrstuvwxyz12345" } });
          } else {
            c.emitJson({ id: req.id, ok: true, result: { ok: true } });
          }
        };
        setImmediate(() => child.emitJson({ ready: true, capabilities: { ax: true, hid: true, screenCapture: true, clipboard: true, windowManage: true, multiDisplay: false, displayServer: "win32" } }));
        return child;
      },
    });

    const obs = await backend.observeScreen({ region: { x: 0, y: 0, width: 100, height: 100 }, coordSpace: "frame" });
    assert.ok(obs.rawRgba && obs.rawRgba.length === 16 * 16 * 4);

    assert.ok(capturedArgs.includes("-Sta"));
    const epIdx = capturedArgs.indexOf("-ExecutionPolicy");
    assert.ok(epIdx >= 0);
    assert.equal(capturedArgs[epIdx + 1], "RemoteSigned");
    const fileIdx = capturedArgs.indexOf("-File");
    assert.ok(fileIdx >= 0);
    const workerScriptPath = capturedArgs[fileIdx + 1]!;
    assert.ok(existsSync(workerScriptPath), "Temp worker.ps1 should exist while worker is running");
    const workerScript = readFileSync(workerScriptPath, "utf8");
    assert.ok(workerScript.startsWith("\uFEFF"), "worker.ps1 must begin with UTF-8 BOM");
    assert.ok(workerScript.includes("SetProcessDpiAwarenessContext"));
    assert.ok(workerScript.includes("DefinePInvokeMethod"));
    assert.ok(workerScript.includes("0x414E434C"));
    assert.ok(workerScript.includes("UTF8Encoding"));
    assert.ok(workerScript.includes("IsPassword"));
    assert.ok(workerScript.includes("Control]::MouseButtons"));
    for (const forbidden of [
      /DllImport/i,
      /Add-Type.{0,120}(MemberDefinition|TypeDefinition|Language\s+CSharp)/i,
      /ExecutionPolicy.{0,20}Bypass/i,
      /-EncodedCommand\b/i,
      /\bGetAsyncKeyState\b/,
    ]) {
      assert.doesNotMatch(workerScript, forbidden);
      assert.doesNotMatch(capturedArgs.join(" "), forbidden);
    }
    assert.equal(WINDOWS_SENDINPUT_TAG, 0x414e434c);
    assert.equal(resolveWindowsVirtualKey("Return")?.vk, 0x0d);

    const ax = await backend.queryAccessibility({});
    assert.equal(ax.suppressedSensitiveCount, 1);
    assert.equal(ax.elements.length, 1);

    await assert.rejects(
      () => backend.manageWindow({ op: "move_resize", windowId: "0x1020", width: -5, height: 100 }),
      (e: unknown) => e instanceof PerceptionError && e.code === "INVALID_COORDINATE",
    );

    const clip = await backend.clipboardRead("text");
    assert.equal(clip.kind, "text");
    assert.ok(clip.text?.includes("[REDACTED]"));

    assert.deepEqual(await backend.signalProcess(4, "SIGTERM"), { ok: false, error: "protected_pid" });
    assert.deepEqual(await backend.signalProcess(process.pid, "SIGTERM"), { ok: false, error: "protected_pid" });
    assert.equal((await backend.openTarget("data:text/html,hi")).ok, false);
    assert.equal((await backend.openTarget("notepad.exe")).ok, true);

    // ProcessBind & releaseAll({ dragOrigin })
    const staleWin = await backend.executeGuiAction(
      { kind: "move", x: 10, y: 10 },
      { targetBind: { pid: 4040, startTime: 1600000000000 } },
    );
    assert.equal(staleWin.errorCode, "stale_target");
    await backend.executeGuiAction({ kind: "hold_mouse", x: 100, y: 100, button: "left" });
    await backend.executeGuiAction({ kind: "hold_key", key: "ctrl" });
    await backend.releaseAll({ dragOrigin: { x: 42, y: 84 } });

    assert.ok(workerChild);
    await backend.dispose();
    assert.equal(existsSync(workerScriptPath), false, "Temp worker.ps1 must be deleted on dispose()");
    assert.equal(existsSync(dirname(workerScriptPath)), false, "Temp worker directory must be deleted on dispose()");
  });

  it("verifies PowerShell worker script structure, AbortSignal during startup, openTarget URI guard, HiDPI includeImage:false, and drag abort", async () => {
    const decodedPs = buildWindowsWorkerScript().replace(/\r\n/g, "\n");

    // 1. hid_type_text PowerShell backtick newline & no literal CR
    assert.ok(!decodedPs.includes("\r"), "PowerShell worker script must not contain literal CR characters");
    assert.ok(!decodedPs.includes('[char]"\\n"'), "Must not emit [char]\"\\n\"");
    assert.ok(!decodedPs.includes('-replace "\\r\\n", "\\n"'), "Must not emit -replace \"\\r\\n\", \"\\n\"");
    assert.ok(decodedPs.includes('-replace "\\r\\n", "`n"'));
    assert.ok(decodedPs.includes('[char]"`n"'));

    // 2. Invoke-Sta uses STA apartment check or Runspace + PowerShell, never bare ThreadStart ScriptBlock
    assert.ok(!decodedPs.includes("ThreadStart"), "Must not invoke ScriptBlock on a bare ThreadStart without Runspace");
    assert.ok(decodedPs.includes("GetApartmentState()"));
    assert.ok(decodedPs.includes("[runspacefactory]::CreateRunspace()"));
    assert.ok(decodedPs.includes("[powershell]::Create()"));

    // 3. list_processes avoids boolean -or, wraps @(...), and aligns startTime with Get-ProcessStartTimeMs
    assert.ok(!decodedPs.includes("$_.CommandLine -or"), "Must not use boolean -or for process command");
    assert.ok(decodedPs.includes("@(Get-CimInstance Win32_Process"));
    assert.ok(decodedPs.includes("if ($_.CommandLine) { [string]$_.CommandLine } else { [string]$_.Name }"));
    assert.ok(decodedPs.includes("Get-ProcessStartTimeMs"));

    // 4. Send-MouseAbs uses BitConverter.ToUInt32 instead of checked [uint32]$mouseData and writes 0x414E434C extra info
    assert.ok(!decodedPs.includes("[uint32]$mouseData"), "Must not cast negative mouseData with checked [uint32]");
    assert.ok(decodedPs.includes("[BitConverter]::ToUInt32([BitConverter]::GetBytes([int]$mouseData), 0)"));
    assert.ok(decodedPs.includes("Write-MouseInput"));
    assert.ok(decodedPs.includes("Write-KeyInput"));
    assert.ok(decodedPs.includes("0x414E434C"));

    // 5. Resolve-Vk covers all WINDOWS_VK_MAP keys (F1..F12, PageUp/Down, Home/End, Insert/Delete, Arrows, Space)
    const allMapKeys = [
      "backspace", "tab", "return", "enter", "shift", "ctrl", "control", "alt", "option",
      "escape", "esc", "space", " ", "pageup", "page_up", "pagedown", "page_down",
      "end", "home", "left", "arrowleft", "up", "arrowup", "right", "arrowright",
      "down", "arrowdown", "insert", "delete", "del", "win", "meta", "super", "cmd",
      "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
    ];
    for (const k of allMapKeys) {
      assert.ok(resolveWindowsVirtualKey(k) !== null, `resolveWindowsVirtualKey missing ${k}`);
      if (k !== " ") {
        assert.ok(decodedPs.includes(`"${k}"`), `PowerShell Resolve-Vk missing "${k}"`);
      }
    }

    // 6. AbortSignal fired DURING ensureWorker() startup rejects immediately with 0 stdin writes
    const startupChildren: FakeWorkerChild[] = [];
    const startupWin = new WindowsMachineBackend({
      spawnWorker: () => {
        const c = new FakeWorkerChild();
        startupChildren.push(c);
        setTimeout(
          () =>
            c.emitJson({
              ready: true,
              capabilities: { ax: true, hid: true, screenCapture: true, clipboard: true, windowManage: true, multiDisplay: false, displayServer: "win32" },
            }),
          150,
        );
        return c;
      },
    });
    const acStartup = new AbortController();
    setTimeout(() => acStartup.abort(), 15);
    const t0 = Date.now();
    await assert.rejects(
      () => startupWin.executeGuiAction({ kind: "move", x: 10, y: 20 }, { signal: acStartup.signal }),
      /aborted/,
    );
    assert.ok(Date.now() - t0 < 120);
    assert.equal(startupChildren.length, 1);
    assert.equal(startupChildren[0]!.stdinBuf.length, 0, "Zero worker stdin writes when aborted during Windows startup");
    await startupWin.dispose();

    // 7. openTarget URI scheme filtering, HiDPI observeScreen(includeImage:false), inspectProcess startTime fallback, releaseAll keys, and drag abort
    const winOps: Array<{ op: string; params: Record<string, unknown> }> = [];
    const winBackend = new WindowsMachineBackend({
      spawnWorker: () => {
        const c = new FakeWorkerChild();
        c.onRequest = (req, child) => {
          winOps.push({ op: req.op, params: req.params });
          if (req.op === "list_displays") {
            child.emitJson({
              id: req.id,
              ok: true,
              result: {
                displays: [
                  { id: "display-0", primary: true, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2, width: 2880, height: 1800, dpi: 192 },
                ],
              },
            });
          } else if (req.op === "list_windows") {
            child.emitJson({
              id: req.id,
              ok: true,
              result: {
                windows: [
                  { id: "0x2001", title: "App", appName: "app", pid: 7777, bounds: { x: 0, y: 0, width: 500, height: 400 }, focused: true, minimized: false, maximized: false, visible: true },
                ],
              },
            });
          } else if (req.op === "list_processes") {
            child.emitJson({
              id: req.id,
              ok: true,
              result: {
                processes: [
                  { pid: 7777, ppid: 1, name: "app.exe", command: "C:\\app.exe", startTime: 1700001234567, status: "running" },
                ],
              },
            });
          } else if (req.op === "query_ax") {
            child.emitJson({
              id: req.id,
              ok: true,
              result: { app: "app", pid: 7777, windowTitle: "App", elements: [] },
            });
          } else {
            child.emitJson({ id: req.id, ok: true, result: { ok: true, pid: 100 } });
          }
        };
        setImmediate(() =>
          c.emitJson({
            ready: true,
            capabilities: { ax: true, hid: true, screenCapture: true, clipboard: true, windowManage: true, multiDisplay: false, displayServer: "win32" },
          }),
        );
        return c;
      },
    });

    // openTarget blocks unsafe Windows protocol URIs while permitting drive/UNC paths, https, and validated mailto
    assert.deepEqual(await winBackend.openTarget("ms-msdt:/id PCWDiagnostic /skip force"), { ok: false, error: "unsafe_url_scheme" });
    assert.deepEqual(await winBackend.openTarget("search-ms:displayname=Foo&crumb=location:C:\\"), { ok: false, error: "unsafe_url_scheme" });
    assert.deepEqual(await winBackend.openTarget("file:///C:/Windows/System32/cmd.exe"), { ok: false, error: "unsafe_url_scheme" });
    assert.equal((await winBackend.openTarget("mailto:user@example.com")).ok, true);
    assert.equal((await winBackend.openTarget("C:\\Windows\\notepad.exe")).ok, true);
    assert.equal((await winBackend.openTarget("\\\\server\\share\\tool.exe")).ok, true);
    assert.equal((await winBackend.openTarget("https://example.com")).ok, true);

    // HiDPI scaleFactor=2 observeScreen(includeImage: false) returns physical pixels
    const obsNoImg = await winBackend.observeScreen({ displayId: "display-0", includeImage: false });
    assert.equal(obsNoImg.width, 2880);
    assert.equal(obsNoImg.height, 1800);
    const obsRegNoImg = await winBackend.observeScreen({
      displayId: "display-0",
      includeImage: false,
      region: { x: 0, y: 0, width: 500, height: 500 },
      coordSpace: "norm1000",
    });
    assert.equal(obsRegNoImg.width, 1440);
    assert.equal(obsRegNoImg.height, 900);

    // queryAccessibility falls back to inspectProcess startTime when window omits startTime
    const axSnap = await winBackend.queryAccessibility({});
    assert.equal(axSnap.startTime, 1700001234567);

    // releaseAll sends resolved { key, vk, ext } entries for F5/PageUp/ArrowLeft
    await winBackend.executeGuiAction({ kind: "hold_key", key: "F5" });
    await winBackend.executeGuiAction({ kind: "hold_key", key: "PageUp" });
    await winBackend.executeGuiAction({ kind: "hold_key", key: "ArrowLeft" });
    await winBackend.releaseAll();
    const relWinCall = winOps.find((o) => o.op === "hid_release_all");
    assert.ok(relWinCall);
    assert.deepEqual(relWinCall.params.keys, [
      { key: "F5", vk: 0x74, ext: false },
      { key: "PageUp", vk: 0x21, ext: true },
      { key: "ArrowLeft", vk: 0x25, ext: true },
    ]);

    // Cooperative drag abort keeps dragOrigin and buttons for releaseAll
    winOps.length = 0;
    const winDragAc = new AbortController();
    setTimeout(() => winDragAc.abort(), 60);
    const winDragRes = await winBackend.executeGuiAction(
      { kind: "drag", fromX: 50, fromY: 75, toX: 500, toY: 500, durationMs: 800, steps: 20 },
      { signal: winDragAc.signal },
    );
    assert.equal(winDragRes.ok, false);
    assert.equal(winDragRes.errorCode, "aborted");
    assert.ok(!winOps.some((o) => o.op === "hid_release_mouse"));
    await winBackend.releaseAll();
    const relDragWin = winOps.find((o) => o.op === "hid_release_all");
    assert.ok(relDragWin);
    assert.deepEqual(relDragWin.params.dragOrigin, { x: 50, y: 75 });
    assert.deepEqual(relDragWin.params.buttons, ["left"]);

    await winBackend.dispose();
  });
});
