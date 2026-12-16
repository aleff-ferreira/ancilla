import assert from "node:assert/strict";
import { execFile as nodeExecFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import {
  LinuxMachineBackend,
  MachineControlService,
  MockMachineBackend,
  createRgba,
  decodePng,
  encodePng,
  type ApprovalDecision,
  type AxSnapshot,
  type BrowserOsDelegate,
  type ClipboardContent,
  type ClipboardWriteInput,
  type FsOsDelegate,
  type GuiAction,
  type MachineBackend,
  type MachineCallerContext,
  type MachineSafetyHooks,
  type ObserveScreenOptions,
  type ScreenObservation,
  type TerminalOsDelegate,
} from "../src/machine/index.js";

const execFileAsync = promisify(nodeExecFile);

function makeCtx(overrides: Partial<MachineCallerContext> = {}): MachineCallerContext {
  return {
    callerType: "thread",
    callerId: "test-caller",
    authorize: async () => ({ approved: true }),
    ...overrides,
  };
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

async function hasPythonGtkAtspi(): Promise<boolean> {
  if (process.platform !== "linux") return false;
  try {
    await execFileAsync(
      "python3",
      [
        "-c",
        "import gi; gi.require_version('Gtk', '3.0'); gi.require_version('Atspi', '2.0'); from gi.repository import Gtk, GLib, Atspi; from PIL import Image",
      ],
      { timeout: 3000 },
    );
    return true;
  } catch {
    return false;
  }
}

function pickUnusedDisplayRange130To189(): string | null {
  for (let n = 130; n <= 189; n += 1) {
    if (!existsSync(`/tmp/.X11-unix/X${n}`) && !existsSync(`/tmp/.X${n}-lock`)) {
      return `:${n}`;
    }
  }
  return null;
}

async function waitForFile(path: string, timeoutMs = 8000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const text = await fs.readFile(path, "utf8");
      if (text.trim().length > 0) return text;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for file ${path}`);
}

async function waitForCondition(
  fn: () => Promise<boolean>,
  timeoutMs = 6000,
  describeFailure?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  const detail = describeFailure ? `: ${describeFailure()}` : "";
  throw new Error(`Timed out waiting for condition${detail}`);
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

function assertSixClockTimings(timings: Record<string, number | undefined> | undefined): void {
  assert.ok(timings, "ActionReceipt must include timings");
  for (const key of ["gateMs", "leaseMs", "dispatchMs", "settleMs", "captureMs", "totalMs"]) {
    assert.equal(typeof timings[key], "number", `timings.${key} must be a number`);
    assert.ok((timings[key] as number) >= 0, `timings.${key} must be >= 0`);
  }
}

describe("MachineControlService — Suite 1 (MockMachineBackend)", () => {
  it("initializes backend via options, exposes capabilities & status, and disposes cleanly", async () => {
    const service = new MachineControlService({ backendOptions: { kind: "mock" } });
    assert.equal(service.getBackend().name, "mock");

    const caps = await service.getCapabilities();
    assert.equal(caps.ax, true);
    assert.equal(caps.hid, true);
    assert.equal(caps.screenCapture, true);
    assert.equal(caps.clipboard, true);
    assert.equal(caps.multiDisplay, true);

    await service.executeGuiAction({ kind: "hold_key", key: "Shift" });
    assert.deepEqual(service.getHeldState().keys, ["Shift"]);

    const status = await service.getStatus();
    assert.equal(status.ok, true);
    assert.equal(status.data.backend, "mock");
    assertSixClockTimings(status.receipt?.timings);

    await service.dispose();
    assert.equal((service.getBackend() as MockMachineBackend).isDisposed(), true);
    assert.deepEqual(service.getHeldState().keys, []);
  });

  it("supports F1/F3 observe: ax_only, som_visual multi-display Retina projection, diff_crop, unchanged dedup, and PNG decode fallback", async () => {
    const mock = new MockMachineBackend({ seedCanvasWindow: false });
    const service = new MachineControlService({ backend: mock });
    try {
      // 1. Rich AX skips screenshot (ax_only)
      const axOnly = await service.observe({}, makeCtx());
      assert.equal(axOnly.ok, true);
      assert.equal(axOnly.data.perceptionMode, "ax_only");
      assert.equal(axOnly.data.screenshotSkipped, true);
      assert.equal(axOnly.images?.length, 0);
      assert.ok(axOnly.text?.includes("Save"));
      assert.ok(!axOnly.text?.includes("s3cr3t-mock"));
      assert.equal(axOnly.receipt?.tier, "ax");
      assertSixClockTimings(axOnly.receipt?.timings);

      // 2. Explicit screenshot + unchanged dedup + localized diff_crop
      const fullShot = await service.observe({ includeScreenshot: true }, makeCtx());
      assert.equal(fullShot.ok, true);
      assert.equal(fullShot.images?.length, 1);
      assert.equal(fullShot.images![0]!.width, 1280);
      assert.equal(fullShot.images![0]!.height, 800);

      const unchangedDedup = await service.observe(
        { includeScreenshot: true, omitUnchangedImage: true },
        makeCtx(),
      );
      assert.equal(unchangedDedup.ok, true);
      assert.equal(unchangedDedup.data.unchanged, true);
      assert.equal(unchangedDedup.images?.length, 0);

      // Small localized UI change -> diff_crop (< 30% area)
      const searchEl = (axOnly.data.axSnapshot as AxSnapshot).elements.find((e) => e.name === "Search")!;
      await service.executeGuiAction({
        kind: "ax_type",
        ref: searchEl.ref,
        text: "abc",
      });
      const diffObs = await service.observe({ includeScreenshot: true }, makeCtx());
      assert.equal(diffObs.ok, true);
      assert.equal(diffObs.data.cropped, true);
      assert.ok(diffObs.data.cropRect);
      assert.ok(diffObs.images![0]!.width < 1280);
      assert.ok(diffObs.images![0]!.height < 800);

      // 3. Multi-display Retina SoM projection on display-1 (x=1280, scaleFactor=2, 2880x1800)
      mock.addWindow({
        id: "win-retina-canvas",
        pid: 3100,
        startTime: 1_700_000_999,
        appName: "MockCanvas",
        title: "Retina Canvas",
        displayId: "display-1",
        bounds: { x: 1400, y: 80, width: 640, height: 480 },
        minimized: false,
        maximized: false,
        visible: true,
        focused: true,
        zIndex: 999,
        sparseAx: true,
        controls: [
          {
            nodeId: "ctrl-retina-canvas",
            role: "canvas",
            name: "RetinaViewport",
            bounds: { x: 1420, y: 120, width: 600, height: 420 },
            enabled: true,
            focused: true,
            visible: true,
            actionable: true,
            actions: ["press"],
          },
        ],
      });
      const somRetina = await service.observe({ displayId: "display-1" }, makeCtx());
      assert.equal(somRetina.ok, true);
      assert.equal(somRetina.data.perceptionMode, "som_visual");
      assert.equal(somRetina.data.somApplied, true);
      assert.deepEqual(somRetina.data.somLabeledRefs, [1]);
      assert.equal(somRetina.images?.length, 1);
      assert.equal(somRetina.images![0]!.width, 2880);
      assert.equal(somRetina.images![0]!.height, 1800);
      const pill = (somRetina.data.somPillRects as Array<{ x: number; y: number }>)[0]!;
      // Global x=1420 on display-1 (origin 1280) at 2x scale => frame x = (1420-1280)*2 = 280
      assert.ok(pill.x >= 270 && pill.x <= 310, `Expected Retina SoM pill near x=280, got ${pill.x}`);

      // 4. PNG decode fallback when backend omits rawRgba
      const noRawWrapper: MachineBackend = {
        name: "mock-noraw",
        observeScreen: async (opts: ObserveScreenOptions): Promise<ScreenObservation> => {
          const obs = await mock.observeScreen(opts);
          const { rawRgba: _omit, rawWidth: _rw, rawHeight: _rh, ...rest } = obs;
          return rest;
        },
        queryAccessibility: (o) => mock.queryAccessibility(o),
        executeGuiAction: (a, o) => mock.executeGuiAction(a, o),
        listDisplays: () => mock.listDisplays(),
        listWindows: () => mock.listWindows(),
        manageWindow: (c) => mock.manageWindow(c),
        openTarget: (t, o) => mock.openTarget(t, o),
        clipboardRead: (k) => mock.clipboardRead(k),
        clipboardWrite: (c) => mock.clipboardWrite(c),
        releaseAll: (o) => mock.releaseAll(o),
        listProcesses: (f) => mock.listProcesses(f),
        inspectProcess: (p) => mock.inspectProcess(p),
        signalProcess: (p, s) => mock.signalProcess(p, s),
        getSystemInfo: () => mock.getSystemInfo(),
        getCapabilities: () => mock.getCapabilities(),
      };
      const noRawService = new MachineControlService({ backend: noRawWrapper });
      const noRawObs = await noRawService.observe({ includeScreenshot: true, displayId: "display-1" });
      assert.equal(noRawObs.ok, true);
      assert.equal(noRawObs.images?.length, 1);
      const zoomRes = await noRawService.inspect(100, 100, 200, 150, { displayId: "display-1" });
      assert.equal(zoomRes.ok, true);
      assert.ok(zoomRes.images![0]!.width > 200);
      await noRawService.dispose();
    } finally {
      await service.dispose();
    }
  });

  it("blocks sensitive/private windows from observe and inspect on the affected display while allowing safe displays", async () => {
    const mock = new MockMachineBackend();
    mock.addWindow({
      id: "win-1p",
      pid: 4444,
      startTime: 1_700_002_000,
      appName: "1Password",
      title: "1Password - Vault",
      displayId: "display-0",
      bounds: { x: 100, y: 100, width: 400, height: 300 },
      minimized: false,
      maximized: false,
      visible: true,
      focused: true,
      zIndex: 500,
      controls: [],
    });
    const service = new MachineControlService({ backend: mock });
    try {
      const blockedObs = await service.observe({ displayId: "display-0", includeScreenshot: true });
      assert.equal(blockedObs.ok, false);
      assert.equal(blockedObs.error?.code, "sensitive_window_blocked");
      assert.equal(blockedObs.data.sensitiveWindow, true);
      assert.equal(blockedObs.images?.length, 0);

      const blockedInspect = await service.inspect(0, 0, 100, 100, { displayId: "display-0" });
      assert.equal(blockedInspect.ok, false);
      assert.equal(blockedInspect.error?.code, "sensitive_window_blocked");

      // Safe secondary display still works
      const safeObs = await service.observe({ displayId: "display-1", includeScreenshot: true });
      assert.equal(safeObs.ok, true);
      assert.equal(safeObs.images?.length, 1);
    } finally {
      await service.dispose();
    }
  });

  it("inspects regions in norm1000 & global coordinates with nearbyElements and handles invalid rects cleanly", async () => {
    const mock = new MockMachineBackend();
    const service = new MachineControlService({ backend: mock });
    try {
      await service.observe({ includeScreenshot: true });

      const inspNorm = await service.inspect(80, 550, 100, 55, { coordSpace: "norm1000" });
      assert.equal(inspNorm.ok, true);
      assert.equal(inspNorm.images?.length, 1);
      assert.ok((inspNorm.data.scale as number) > 1 && (inspNorm.data.scale as number) <= 4);
      assert.ok(inspNorm.images![0]!.width <= 640);
      assert.ok(Array.isArray(inspNorm.data.nearbyElements));

      const inspGlobal = await service.inspect(104, 444, 110, 36, { coordSpace: "global" });
      assert.equal(inspGlobal.ok, true);
      const nearby = inspGlobal.data.nearbyElements as Array<{ name: string }>;
      assert.ok(nearby.some((e) => e.name === "Save"));

      const badRect = await service.inspect(10, 10, -5, 20);
      assert.equal(badRect.ok, false);
      assert.equal(badRect.error?.code, "INVALID_INSPECT_RECT");
    } finally {
      await service.dispose();
    }
  });

  it("resolves #N refs, preserves cached elements on unchanged delta, and rejects stale/drifted/PID-reused targets", async () => {
    const mock = new MockMachineBackend();
    const service = new MachineControlService({ backend: mock, staleTargetMaxAgeMs: 25 });
    try {
      // 1. axQuery filtering & password exclusion
      const qRes = await service.axQuery({ role: "button", query: "Save" });
      assert.equal(qRes.ok, true);
      const saveMatches = qRes.data.elements as Array<{ ref: number; name: string }>;
      assert.equal(saveMatches.length, 1);
      assert.equal(saveMatches[0]!.name, "Save");

      // 2. Fresh observe + immediate ax_press
      const obs = await service.observe({});
      const snap = obs.data.axSnapshot as AxSnapshot;
      const saveEl = snap.elements.find((e) => e.name === "Save")!;
      const pressOk = await service.executeGuiAction({
        kind: "ax_press",
        ref: saveEl.ref,
        tableId: snap.tableId,
      });
      assert.equal(pressOk.ok, true);
      assert.equal(mock.getClickCount("Save"), 1);
      assert.equal(pressOk.receipt?.tier, "ax");
      assert.ok(pressOk.receipt?.targetBound?.pid);

      // 3. Stale target after age > staleTargetMaxAgeMs when element moves/drifts or PID reuses
      await new Promise((r) => setTimeout(r, 40));
      // Simulate window resize/move that shifts controls > 6px
      await service.moveResizeWindow({ windowId: "win-notes", x: 300, y: 200 });
      const driftedPress = await service.executeGuiAction({
        kind: "ax_press",
        ref: saveEl.ref,
        tableId: snap.tableId,
      });
      assert.equal(driftedPress.ok, false);
      assert.equal(driftedPress.error?.code, "stale_target");

      // 4. PID reuse detection
      const freshObs = await service.observe({});
      const freshSnap = freshObs.data.axSnapshot as AxSnapshot;
      const freshSave = freshSnap.elements.find((e) => e.name === "Save")!;
      mock.simulatePidReuse(freshSnap.pid, "ImpostorApp");
      const reusedPress = await service.executeGuiAction(
        { kind: "ax_press", ref: freshSave.ref, tableId: freshSnap.tableId },
        { verifyFresh: true },
      );
      assert.equal(reusedPress.ok, false);
      assert.equal(reusedPress.error?.code, "stale_target");
    } finally {
      await service.dispose();
    }
  });

  it("handles unchanged=true delta snapshots with empty elements by hydrating cached #N refs", async () => {
    const mock = new MockMachineBackend();
    let callCount = 0;
    const deltaBackend: MachineBackend = {
      name: "mock",
      observeScreen: (o) => mock.observeScreen(o),
      queryAccessibility: async (o): Promise<AxSnapshot> => {
        callCount += 1;
        const snap = await mock.queryAccessibility(o);
        if (callCount >= 2) {
          return { ...snap, unchanged: true, elements: [] };
        }
        return snap;
      },
      executeGuiAction: (a, o) => mock.executeGuiAction(a, o),
      listDisplays: () => mock.listDisplays(),
      listWindows: () => mock.listWindows(),
      manageWindow: (c) => mock.manageWindow(c),
      openTarget: (t, o) => mock.openTarget(t, o),
      clipboardRead: (k) => mock.clipboardRead(k),
      clipboardWrite: (c) => mock.clipboardWrite(c),
      releaseAll: (o) => mock.releaseAll(o),
      listProcesses: (f) => mock.listProcesses(f),
      inspectProcess: (p) => mock.inspectProcess(p),
      signalProcess: (p, s) => mock.signalProcess(p, s),
      getSystemInfo: () => mock.getSystemInfo(),
      getCapabilities: () => mock.getCapabilities(),
    };
    const service = new MachineControlService({ backend: deltaBackend });
    try {
      const obs1 = await service.observe({});
      assert.ok((obs1.data.axSnapshot as AxSnapshot).elements.length >= 5);
      const obs2 = await service.observe({});
      const snap2 = obs2.data.axSnapshot as AxSnapshot;
      assert.equal(snap2.unchanged, true);
      assert.ok(snap2.elements.length >= 5, "Cached elements must be preserved on unchanged delta");
      const saveEl = snap2.elements.find((e) => e.name === "Save")!;
      const press = await service.executeGuiAction({ kind: "ax_press", ref: saveEl.ref, tableId: snap2.tableId });
      assert.equal(press.ok, true);
      assert.equal(mock.getClickCount("Save"), 1);
    } finally {
      await service.dispose();
    }
  });

  it("executes bulk paste fast-path on non-mock backends (ctrl+v/cmd+v, text & PNG image restore, fallback on clipboard error) and mock direct typing", async () => {
    // 1. Direct MockMachineBackend (>64 chars)
    const mock = new MockMachineBackend();
    const mockService = new MachineControlService({ backend: mock });
    try {
      const longText = "A".repeat(80);
      const res = await mockService.executeGuiAction({ kind: "type_text", text: longText });
      assert.equal(res.ok, true);
      assert.equal(res.data.pasteFastPathUsed, true);
      const snap = await mock.queryAccessibility({});
      const notes = snap.elements.find((e) => e.name === "Notes")!;
      assert.equal(notes.value, longText);
    } finally {
      await mockService.dispose();
    }

    // 2. Non-mock spy backend verifying Ctrl+V / Cmd+V, text + PNG clipboard restore, and error fallback
    const makeSpyBackend = (failWrite: boolean): {
      backend: MachineBackend;
      events: Array<{ op: string; detail?: unknown }>;
      getClip: () => ClipboardContent;
    } => {
      let clip: ClipboardContent = { kind: "empty" };
      const events: Array<{ op: string; detail?: unknown }> = [];
      const backend: MachineBackend = {
        name: "linux",
        observeScreen: (o) => mock.observeScreen(o),
        queryAccessibility: (o) => mock.queryAccessibility(o),
        executeGuiAction: async (action: GuiAction) => {
          events.push({ op: action.kind, detail: action });
          return { ok: true, action: action.kind, tier: "hid" };
        },
        listDisplays: () => mock.listDisplays(),
        listWindows: () => mock.listWindows(),
        manageWindow: (c) => mock.manageWindow(c),
        openTarget: (t, o) => mock.openTarget(t, o),
        clipboardRead: async (): Promise<ClipboardContent> => clip,
        clipboardWrite: async (content: ClipboardWriteInput) => {
          events.push({ op: "clipboardWrite", detail: content.kind });
          if (failWrite && content.kind === "text" && content.text.includes("TRIGGER_FAIL")) {
            throw new Error("clipboard busy");
          }
          if (content.kind === "text") {
            clip = { kind: "text", text: content.text };
          } else {
            const dec = decodePng(Buffer.from(content.imageBase64, "base64"));
            clip = {
              kind: "image",
              imageBase64: content.imageBase64,
              mimeType: "image/png",
              width: dec.width,
              height: dec.height,
            };
          }
          return { ok: true };
        },
        releaseAll: (o) => mock.releaseAll(o),
        listProcesses: (f) => mock.listProcesses(f),
        inspectProcess: (p) => mock.inspectProcess(p),
        signalProcess: (p, s) => mock.signalProcess(p, s),
        getSystemInfo: () => mock.getSystemInfo(),
        getCapabilities: () => mock.getCapabilities(),
      };
      return { backend, events, getClip: () => clip };
    };

    // Linux ctrl+v with prior text clipboard
    const linuxSpy = makeSpyBackend(false);
    await linuxSpy.backend.clipboardWrite({ kind: "text", text: "prior-text-value" });
    linuxSpy.events.length = 0;
    const linuxService = new MachineControlService({ backend: linuxSpy.backend, platform: "linux" });
    const pasteLinux = await linuxService.executeGuiAction({
      kind: "type_text",
      text: "line1\nline2",
      clearFirst: true,
      submit: true,
    });
    assert.equal(pasteLinux.ok, true);
    assert.equal(pasteLinux.data.pasteFastPathUsed, true);
    assert.equal(pasteLinux.data.pasteChord, "ctrl+v");
    assert.equal(pasteLinux.data.clipboardRestored, true);
    assert.equal(linuxSpy.getClip().text, "prior-text-value");
    assert.ok(
      linuxSpy.events.some(
        (e) =>
          e.op === "press_key" &&
          (e.detail as { key: string; modifiers?: string[] }).key === "v" &&
          (e.detail as { modifiers?: string[] }).modifiers?.includes("ctrl"),
      ),
    );
    await linuxService.dispose();

    // Darwin cmd+v with prior PNG image clipboard
    const macSpy = makeSpyBackend(false);
    const samplePng = encodePng(createRgba(3, 3, [10, 20, 30, 255])).toString("base64");
    await macSpy.backend.clipboardWrite({ kind: "image", imageBase64: samplePng, mimeType: "image/png" });
    const macService = new MachineControlService({ backend: macSpy.backend, platform: "darwin" });
    const pasteMac = await macService.executeGuiAction({
      kind: "type_text",
      text: "X".repeat(70),
    });
    assert.equal(pasteMac.ok, true);
    assert.equal(pasteMac.data.pasteChord, "cmd+v");
    assert.equal(macSpy.getClip().kind, "image");
    assert.equal(macSpy.getClip().imageBase64, samplePng);
    assert.ok(
      macSpy.events.some(
        (e) =>
          e.op === "press_key" &&
          (e.detail as { key: string; modifiers?: string[] }).key === "v" &&
          (e.detail as { modifiers?: string[] }).modifiers?.includes("cmd"),
      ),
    );
    await macService.dispose();

    // Clipboard write error -> graceful fallback to type_text (pasteFastPath: false)
    const errSpy = makeSpyBackend(true);
    await errSpy.backend.clipboardWrite({ kind: "text", text: "keep-me" });
    const errService = new MachineControlService({ backend: errSpy.backend, platform: "linux" });
    const fbRes = await errService.executeGuiAction({
      kind: "type_text",
      text: "TRIGGER_FAIL_" + "Y".repeat(70),
    });
    assert.equal(fbRes.ok, true);
    assert.equal(fbRes.data.pasteFallback, true);
    assert.equal(fbRes.data.pasteFastPathUsed, false);
    assert.equal(errSpy.getClip().text, "keep-me");
    await errService.dispose();
  });

  it("waits for delayed target-app paste (>50ms) before restoring prior text/PNG clipboard and supports configurable pasteRestoreSettleMs", async () => {
    const mock = new MockMachineBackend();
    const runDelayedPasteScenario = async (
      initialClip: ClipboardContent,
      serviceOpts?: { pasteRestoreSettleMs?: number },
    ): Promise<{
      res: Awaited<ReturnType<MachineControlService["executeGuiAction"]>>;
      consumedClip: ClipboardContent | null;
      finalClip: ClipboardContent;
      writeCount: number;
      pasteKeyAt: number;
      restoreAt: number | null;
    }> => {
      let clip: ClipboardContent = initialClip;
      let consumedClip: ClipboardContent | null = null;
      let pasteKeyAt = 0;
      let restoreAt: number | null = null;
      let writeCount = 0;
      let pendingConsumeTimer: NodeJS.Timeout | undefined;
      const bulkText = `DelayedLine1\nDelayedLine2\n${"q".repeat(70)}`;

      const backend: MachineBackend = {
        name: "linux",
        observeScreen: (o) => mock.observeScreen(o),
        queryAccessibility: (o) => mock.queryAccessibility(o),
        executeGuiAction: async (action) => {
          if (action.kind === "press_key" && action.key === "v" && action.modifiers?.includes("ctrl")) {
            pasteKeyAt = Date.now();
            // Simulate a GUI app main loop taking 90ms after Ctrl+V to read X11 CLIPBOARD
            pendingConsumeTimer = setTimeout(() => {
              consumedClip = { ...clip };
            }, 90);
          }
          return { ok: true, action: action.kind, tier: "hid" };
        },
        listDisplays: () => mock.listDisplays(),
        listWindows: () => mock.listWindows(),
        manageWindow: (c) => mock.manageWindow(c),
        openTarget: (t, o) => mock.openTarget(t, o),
        clipboardRead: async () => clip,
        clipboardWrite: async (content) => {
          writeCount += 1;
          if (pasteKeyAt > 0 && writeCount >= 2) {
            restoreAt = Date.now();
          }
          if (content.kind === "text") {
            clip = { kind: "text", text: content.text };
          } else {
            const dec = decodePng(Buffer.from(content.imageBase64, "base64"));
            clip = {
              kind: "image",
              imageBase64: content.imageBase64,
              mimeType: "image/png",
              width: dec.width,
              height: dec.height,
            };
          }
          return { ok: true };
        },
        releaseAll: (o) => mock.releaseAll(o),
        listProcesses: (f) => mock.listProcesses(f),
        inspectProcess: (p) => mock.inspectProcess(p),
        signalProcess: (p, s) => mock.signalProcess(p, s),
        getSystemInfo: () => mock.getSystemInfo(),
        getCapabilities: () => mock.getCapabilities(),
      };

      const service = new MachineControlService({ backend, platform: "linux", ...serviceOpts });
      try {
        const res = await service.executeGuiAction({
          kind: "type_text",
          text: bulkText,
          pasteFastPath: true,
        });
        if (pendingConsumeTimer) {
          clearTimeout(pendingConsumeTimer);
        }
        return { res, consumedClip, finalClip: clip, writeCount, pasteKeyAt, restoreAt };
      } finally {
        await service.dispose();
      }
    };

    // 1. Prior text clipboard: 90ms delayed paste receives bulk text before restore runs (~250ms default)
    const textRun = await runDelayedPasteScenario({ kind: "text", text: "prior-text-keep" });
    assert.equal(textRun.res.ok, true);
    assert.equal(textRun.res.data.pasteFastPathUsed, true);
    assert.equal(textRun.res.data.clipboardRestored, true);
    assert.equal(textRun.consumedClip?.kind, "text");
    assert.ok(textRun.consumedClip?.text?.startsWith("DelayedLine1\nDelayedLine2\n"));
    assert.equal(textRun.finalClip.kind, "text");
    assert.equal(textRun.finalClip.text, "prior-text-keep");
    assert.equal(textRun.writeCount, 2);
    assert.ok(textRun.restoreAt !== null && textRun.restoreAt - textRun.pasteKeyAt >= 200);

    // 2. Prior PNG image clipboard: 90ms delayed paste receives bulk text, then PNG is restored
    const priorPng = encodePng(createRgba(4, 4, [15, 25, 200, 255])).toString("base64");
    const imgRun = await runDelayedPasteScenario({
      kind: "image",
      imageBase64: priorPng,
      mimeType: "image/png",
      width: 4,
      height: 4,
    });
    assert.equal(imgRun.res.ok, true);
    assert.equal(imgRun.res.data.clipboardRestored, true);
    assert.equal(imgRun.consumedClip?.kind, "text");
    assert.ok(imgRun.consumedClip?.text?.startsWith("DelayedLine1\nDelayedLine2\n"));
    assert.equal(imgRun.finalClip.kind, "image");
    assert.equal(imgRun.finalClip.imageBase64, priorPng);
    assert.equal(imgRun.writeCount, 2);
    assert.ok(imgRun.restoreAt !== null && imgRun.restoreAt - imgRun.pasteKeyAt >= 200);

    // 3. Empty clipboard: no restore write needed in finally
    const emptyRun = await runDelayedPasteScenario({ kind: "empty" });
    assert.equal(emptyRun.res.ok, true);
    assert.equal(emptyRun.res.data.clipboardRestored, false);
    assert.equal(emptyRun.writeCount, 1);
    assert.equal(emptyRun.restoreAt, null);

    // 4. Configurable pasteRestoreSettleMs overrides default 250ms settle
    const customRun = await runDelayedPasteScenario(
      { kind: "text", text: "custom-settle-keep" },
      { pasteRestoreSettleMs: 320 },
    );
    assert.equal(customRun.res.ok, true);
    assert.equal(customRun.finalClip.text, "custom-settle-keep");
    assert.ok(customRun.restoreAt !== null && customRun.restoreAt - customRun.pasteKeyAt >= 290);
  });

  it("performs cancel-safe dragOrigin release on mid-drag abort, emergency stop, and denied release_mouse", async () => {
    const mock = new MockMachineBackend();
    // Wrap drag to simulate cooperative mid-drag AbortSignal check
    const abortableBackend: MachineBackend = {
      name: "mock-abortable",
      observeScreen: (o) => mock.observeScreen(o),
      queryAccessibility: (o) => mock.queryAccessibility(o),
      executeGuiAction: async (action, opts) => {
        if (action.kind === "drag") {
          await mock.executeGuiAction({ kind: "hold_mouse", x: action.fromX, y: action.fromY, button: action.button });
          await mock.executeGuiAction({ kind: "move", x: action.toX, y: action.toY });
          await new Promise((r) => setTimeout(r, 40));
          if (opts?.signal?.aborted) {
            return { ok: false, action: "drag", tier: "hid", errorCode: "aborted", error: "Action aborted" };
          }
        }
        return mock.executeGuiAction(action, opts);
      },
      listDisplays: () => mock.listDisplays(),
      listWindows: () => mock.listWindows(),
      manageWindow: (c) => mock.manageWindow(c),
      openTarget: (t, o) => mock.openTarget(t, o),
      clipboardRead: (k) => mock.clipboardRead(k),
      clipboardWrite: (c) => mock.clipboardWrite(c),
      releaseAll: (o) => mock.releaseAll(o),
      listProcesses: (f) => mock.listProcesses(f),
      inspectProcess: (p) => mock.inspectProcess(p),
      signalProcess: (p, s) => mock.signalProcess(p, s),
      getSystemInfo: () => mock.getSystemInfo(),
      getCapabilities: () => mock.getCapabilities(),
    };

    const recordedInputs: string[] = [];
    const clearedInputs: string[] = [];
    const service = new MachineControlService({
      backend: abortableBackend,
      safetyHooks: {
        recordHeldInput: (k, v) => recordedInputs.push(`${k}:${v}`),
        clearHeldInput: (k) => clearedInputs.push(k),
        evaluateAction: async (req) => {
          if (req.action === "release_mouse") {
            return { verdict: "confirm", reason: "Confirm mouse release" };
          }
          return { verdict: "allow", reason: "ok" };
        },
      },
    });

    try {
      // 1. Mid-drag AbortController abort -> returns pointer to dragOrigin (100,100), Delete Account unclicked
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 15);
      const dragAbort = await service.executeGuiAction(
        { kind: "drag", fromX: 100, fromY: 100, toX: 300, toY: 460 },
        {},
        makeCtx({ signal: ac.signal }),
      );
      assert.equal(dragAbort.ok, false);
      assert.equal(dragAbort.error?.code, "aborted");
      assert.equal(dragAbort.data.dragOriginRestored, true);
      assert.deepEqual(mock.getPointer(), { x: 100, y: 100 });
      assert.equal(mock.getHeldState().buttons.length, 0);
      assert.equal(mock.getClickCount("Delete Account"), 0);
      assert.ok(recordedInputs.includes("mouse:left"));
      assert.ok(clearedInputs.includes("mouse"));

      // 2. Denied release_mouse after hold_mouse + move over Delete Account (280, 462) -> safeReleaseAll to (100, 100)
      await service.executeGuiAction({ kind: "hold_mouse", x: 100, y: 100 }, {}, makeCtx());
      await service.executeGuiAction({ kind: "move", x: 280, y: 462 }, {}, makeCtx());
      const deniedRelease = await service.executeGuiAction(
        { kind: "release_mouse", x: 280, y: 462 },
        {},
        makeCtx({ authorize: async () => ({ approved: false, reason: "user denied" }) }),
      );
      assert.equal(deniedRelease.ok, false);
      assert.equal(deniedRelease.error?.code, "approval_denied");
      assert.deepEqual(mock.getPointer(), { x: 100, y: 100 });
      assert.equal(mock.getHeldState().buttons.length, 0);
      assert.equal(mock.getClickCount("Delete Account"), 0);
    } finally {
      await service.dispose();
    }
  });

  it("supports all 6 waitFor predicates, timeout, abort, and batch macros", async () => {
    const mock = new MockMachineBackend();
    const service = new MachineControlService({ backend: mock });
    try {
      // 1. ax_element
      setTimeout(() => {
        mock.addWindow({
          id: "win-popup",
          pid: 5001,
          startTime: 1_700_005_000,
          appName: "PopupApp",
          title: "Popup Ready",
          displayId: "display-0",
          bounds: { x: 200, y: 200, width: 300, height: 180 },
          minimized: false,
          maximized: false,
          visible: true,
          focused: true,
          zIndex: 800,
          controls: [
            {
              nodeId: "ctrl-popup-btn",
              role: "button",
              name: "ConfirmDialog",
              bounds: { x: 240, y: 260, width: 120, height: 32 },
              enabled: true,
              focused: true,
              visible: true,
              actionable: true,
              actions: ["press"],
            },
          ],
        });
      }, 60);
      const wAx = await service.waitFor(
        { kind: "ax_element", role: "button", name: "ConfirmDialog" },
        { timeoutMs: 2000, pollIntervalMs: 30 },
      );
      assert.equal(wAx.ok, true);
      assert.equal(wAx.data.matched, true);

      // 2. window
      const wWin = await service.waitFor({ kind: "window", appName: "PopupApp" }, { timeoutMs: 500, pollIntervalMs: 25 });
      assert.equal(wWin.ok, true);

      // 3. window_title (exact & substring)
      const wTitle = await service.waitFor(
        { kind: "window_title", title: "Popup Ready", exact: true },
        { timeoutMs: 500, pollIntervalMs: 25 },
      );
      assert.equal(wTitle.ok, true);

      // Close popup and focus Notes
      await service.windowState("win-popup", "close");
      await service.focusWindow({ windowId: "win-notes" });

      // 4. text (and confirm password value does NOT match)
      const wSecret = await service.waitFor(
        { kind: "text", text: "s3cr3t-mock" },
        { timeoutMs: 120, pollIntervalMs: 25 },
      );
      assert.equal(wSecret.ok, false);
      assert.equal(wSecret.error?.code, "timeout");

      setTimeout(async () => {
        const snap = await mock.queryAccessibility({});
        const notes = snap.elements.find((e) => e.name === "Notes")!;
        await mock.executeGuiAction({ kind: "ax_type", ref: notes.ref, text: "AsyncLoadedText" });
      }, 60);
      const wText = await service.waitFor({ kind: "text", text: "AsyncLoadedText" }, { timeoutMs: 2000, pollIntervalMs: 30 });
      assert.equal(wText.ok, true);

      // 5. screen_stable
      const wStable = await service.waitFor(
        { kind: "screen_stable", settleMs: 100, maxDiffRatio: 0.005 },
        { timeoutMs: 2000, pollIntervalMs: 30 },
      );
      assert.equal(wStable.ok, true);

      // 6. process_exit
      const spawned = await service.openTarget("MockSettings");
      const newPid = spawned.data.pid as number;
      setTimeout(() => mock.simulateProcessExit(newPid), 60);
      const wExit = await service.waitFor({ kind: "process_exit", pid: newPid }, { timeoutMs: 2000, pollIntervalMs: 30 });
      assert.equal(wExit.ok, true);

      // waitFor AbortSignal
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 30);
      const wAbort = await service.waitFor(
        { kind: "window_title", title: "NeverAppears" },
        { timeoutMs: 2000, pollIntervalMs: 30, signal: ac.signal },
      );
      assert.equal(wAbort.ok, false);
      assert.equal(wAbort.error?.code, "aborted");

      // batch macro: focus Notes -> type -> press Save -> observeAfter
      await service.focusWindow({ windowId: "win-notes" });
      const snap = (await service.observe({})).data.axSnapshot as AxSnapshot;
      const notesRef = snap.elements.find((e) => e.name === "Notes")!.ref;
      const saveRef = snap.elements.find((e) => e.name === "Save")!.ref;

      const batchOk = await service.batch({
        observeAfter: true,
        steps: [
          { action: { kind: "ax_focus", ref: notesRef, tableId: snap.tableId }, waitAfterMs: 10 },
          { action: { kind: "ax_type", ref: notesRef, text: "BatchedBody", clearFirst: true, tableId: snap.tableId } },
          { tool: "ax_press", args: { ref: saveRef, tableId: snap.tableId } },
        ],
      });
      assert.equal(batchOk.ok, true);
      assert.equal(batchOk.data.completedSteps, 3);
      assert.equal(batchOk.images?.length, 1);
      assert.ok(mock.getClickCount("Save") >= 1);

      // batch stopOnError: true vs false
      const batchStop = await service.batch({
        stopOnError: true,
        steps: [
          { action: { kind: "ax_press", ref: 9999 } },
          { action: { kind: "ax_press", ref: saveRef, tableId: snap.tableId } },
        ],
      });
      assert.equal(batchStop.ok, false);
      assert.equal(batchStop.data.stoppedAtIndex, 0);

      const batchContinue = await service.batch({
        stopOnError: false,
        steps: [
          { action: { kind: "ax_press", ref: 9999 } },
          { action: { kind: "move", x: 50, y: 50 } },
        ],
      });
      assert.equal(batchContinue.ok, true);
      assert.equal(batchContinue.data.completedSteps, 1);
      assert.equal(batchContinue.data.failedSteps, 1);

      // batch maxBatchSteps limit
      const batchOver = await service.batch(
        { steps: [{ action: { kind: "move", x: 1, y: 1 } }, { action: { kind: "move", x: 2, y: 2 } }] },
        makeCtx({ policy: { maxBatchSteps: 1 } }),
      );
      assert.equal(batchOver.ok, false);
      assert.equal(batchOver.error?.code, "batch_limit_exceeded");
    } finally {
      await service.dispose();
    }
  });

  it("enforces policy, M2 MachineSafetyHooks (queued:true / deny / emergency stop / lease), OS delegates, and secret redaction", async () => {
    const mock = new MockMachineBackend();
    let emergencyStopped = false;
    const leaseCalls: Array<{ mode: string; released: boolean }> = [];

    const safetyHooks: MachineSafetyHooks = {
      isEmergencyStopped: () => emergencyStopped,
      evaluateAction: async (req) => {
        if (req.action === "process_signal") return { verdict: "deny", reason: "Signal denied by policy hook" };
        if (req.action === "terminal_exec") return { verdict: "confirm", reason: "Confirm shell", riskLevel: "high" };
        return { verdict: "allow", reason: "ok" };
      },
      acquire: async (_ctx, mode) => {
        const entry = { mode, released: false };
        leaseCalls.push(entry);
        return () => {
          entry.released = true;
        };
      },
    };

    const terminal: TerminalOsDelegate = {
      exec: async (opts) => ({
        ok: true,
        exitCode: 0,
        signal: null,
        timedOut: false,
        durationMs: 12,
        cwd: opts.cwd ?? "/tmp",
        stdout: "token=sk-ant-1234567890abcdef1234",
        stderr: "",
        combined: "token=sk-ant-1234567890abcdef1234",
      }),
      startSession: async (opts) => ({
        summary: {
          id: "sess-1",
          command: opts.command,
          cwd: "/tmp",
          pty: true,
          pid: 123,
          status: "running",
          exitCode: null,
          startedAt: new Date().toISOString(),
          endedAt: null,
          bufferedChars: 0,
          totalBytes: 0,
        },
        initialOutput: "ghp_abcdefghijklmnopqrstuvwxyz123456",
      }),
      writeSession: async () => ({
        summary: {
          id: "sess-1",
          command: "bash",
          cwd: "/tmp",
          pty: true,
          pid: 123,
          status: "running",
          exitCode: null,
          startedAt: new Date().toISOString(),
          endedAt: null,
          bufferedChars: 0,
          totalBytes: 0,
        },
        output: "ok",
      }),
      readSession: async () => ({
        summary: {
          id: "sess-1",
          command: "bash",
          cwd: "/tmp",
          pty: true,
          pid: 123,
          status: "running",
          exitCode: null,
          startedAt: new Date().toISOString(),
          endedAt: null,
          bufferedChars: 0,
          totalBytes: 0,
        },
        output: "Bearer abcdefghijklmnopqrstuvwxyz12345",
      }),
      signalSession: () => ({
        id: "sess-1",
        command: "bash",
        cwd: "/tmp",
        pty: true,
        pid: 123,
        status: "running",
        exitCode: null,
        startedAt: new Date().toISOString(),
        endedAt: null,
        bufferedChars: 0,
        totalBytes: 0,
      }),
      killSession: () => ({
        id: "sess-1",
        command: "bash",
        cwd: "/tmp",
        pty: true,
        pid: 123,
        status: "exited",
        exitCode: 0,
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        bufferedChars: 0,
        totalBytes: 0,
      }),
      listSessions: () => [],
    };

    const fsDelegate: FsOsDelegate = {
      execute: async (req) => ({
        ok: true,
        text: `read ${req.path ?? ""}: password=supersecretvalue`,
      }),
    };

    const browserDelegate: BrowserOsDelegate = {
      available: async () => ({ ok: true }),
      open: async (url) => ({ url, title: "Example", snapshot: "Bearer abcdefghijklmnopqrstuvwxyz12345" }),
      snapshot: async () => ({ url: "https://example.com", title: "Example", snapshot: "ok" }),
      click: async (sel) => ({ ok: true, detail: `clicked ${sel}` }),
      type: async (sel) => ({ ok: true, detail: `typed ${sel}` }),
      evaluate: async () => ({ ok: true, value: "42" }),
      screenshot: async () => ({ ok: true, detail: "ok" }),
    };

    const service = new MachineControlService({
      backend: mock,
      safetyHooks,
      terminal,
      fs: fsDelegate,
      browser: browserDelegate,
    });

    try {
      // Clipboard read redacts secrets
      await service.clipboardWrite({ kind: "text", text: "key=sk-ant-1234567890abcdef1234" }, makeCtx());
      const clip = await service.clipboardRead("text", makeCtx());
      assert.equal(clip.ok, true);
      assert.ok(!clip.text?.includes("sk-ant-1234567890abcdef1234"));
      assert.ok(clip.text?.includes("[REDACTED API KEY]"));

      // Policy: pure-inference & read-only
      const pureBlocked = await service.observe({}, makeCtx({ policy: { mode: "pure-inference" } }));
      assert.equal(pureBlocked.ok, false);
      assert.equal(pureBlocked.error?.code, "policy_denied");

      const roWrite = await service.executeGuiAction(
        { kind: "click", x: 10, y: 10 },
        {},
        makeCtx({ policy: { readOnly: true } }),
      );
      assert.equal(roWrite.ok, false);
      assert.equal(roWrite.error?.code, "policy_read_only");

      const roFsRead = await service.fsOp({ action: "read", path: "/tmp/a" }, makeCtx({ policy: { readOnly: true } }));
      assert.equal(roFsRead.ok, true);
      assert.ok(!roFsRead.text?.includes("supersecretvalue"));

      const roUrl = await service.openTarget("https://example.com", { kind: "url" }, makeCtx({ policy: { disableWeb: true } }));
      assert.equal(roUrl.ok, false);
      assert.equal(roUrl.error?.code, "policy_denied");

      // AuthorizationHub queued:true pattern vs approved:true
      const queuedRes = await service.terminalExec(
        { command: "echo hi" },
        makeCtx({
          authorize: async (): Promise<ApprovalDecision> => ({
            approved: false,
            queued: true,
            authorizationId: "auth-123",
            message: "Queued for approval",
          }),
        }),
      );
      assert.equal(queuedRes.ok, true);
      assert.equal(queuedRes.data.queued, true);
      assert.equal(queuedRes.data.authorizationId, "auth-123");

      const execOk = await service.terminalExec({ command: "echo hi" }, makeCtx());
      assert.equal(execOk.ok, true);
      assert.ok(!execOk.text?.includes("sk-ant-1234567890abcdef1234"));

      // Browser redaction
      const bOpen = await service.browserOpen("https://example.com", makeCtx());
      assert.equal(bOpen.ok, true);
      assert.ok(!bOpen.text?.includes("abcdefghijklmnopqrstuvwxyz12345"));

      // Safety deny
      const sigDenied = await service.signalProcess(999, "SIGTERM", makeCtx());
      assert.equal(sigDenied.ok, false);
      assert.equal(sigDenied.error?.code, "safety_denied");

      // Emergency stop blocks normal actions but allows release_all, getCapabilities, getStatus
      emergencyStopped = true;
      const stoppedClick = await service.executeGuiAction({ kind: "click", x: 10, y: 10 }, {}, makeCtx());
      assert.equal(stoppedClick.ok, false);
      assert.equal(stoppedClick.error?.code, "emergency_stopped");

      const relWhenStopped = await service.releaseAll(undefined, makeCtx());
      assert.equal(relWhenStopped.ok, true);
      const statusWhenStopped = await service.getStatus();
      assert.equal(statusWhenStopped.ok, true);
      assert.equal(statusWhenStopped.data.emergencyStopped, true);
      emergencyStopped = false;

      // Verify all acquired leases were released
      assert.ok(leaseCalls.length > 0);
      assert.ok(leaseCalls.every((l) => l.released));

      // Missing delegate error
      const bareService = new MachineControlService({ backend: mock });
      const missingTerm = await bareService.terminalExec({ command: "ls" }, makeCtx());
      assert.equal(missingTerm.ok, false);
      assert.equal(missingTerm.error?.code, "delegate_unavailable");
      const missingFs = await bareService.fsOp({ action: "list", path: "." }, makeCtx());
      assert.equal(missingFs.ok, false);
      assert.equal(missingFs.error?.code, "delegate_unavailable");
      const missingBrowser = await bareService.browserSnapshot(makeCtx());
      assert.equal(missingBrowser.ok, false);
      assert.equal(missingBrowser.error?.code, "delegate_unavailable");
      await bareService.dispose();
    } finally {
      await service.dispose();
    }
  });

  it("handles batch wait_for without re-entrant lease deadlock and respects process_exit policyCategory under allowGui=false", async () => {
    const mock = new MockMachineBackend();
    let leaseHeld = false;
    let acquireCount = 0;
    let waitForEvalCount = 0;
    const service = new MachineControlService({
      backend: mock,
      safetyHooks: {
        evaluateAction: async (req) => {
          if (req.action.startsWith("wait_for")) waitForEvalCount += 1;
          return { verdict: "allow", reason: "ok" };
        },
        acquire: async () => {
          if (leaseHeld) {
            throw new Error("NON_REENTRANT_LEASE_DEADLOCK");
          }
          leaseHeld = true;
          acquireCount += 1;
          return () => {
            leaseHeld = false;
          };
        },
      },
    });
    try {
      const batchWait = await service.batch(
        {
          steps: [
            {
              tool: "wait_for",
              args: {
                predicate: { kind: "window_title", title: "MockNotes - Draft" },
                timeoutMs: 300,
                pollIntervalMs: 25,
              },
            },
          ],
        },
        makeCtx(),
      );
      assert.equal(batchWait.ok, true, `batchWait failed: ${JSON.stringify(batchWait.error)}`);
      assert.equal(batchWait.data.completedSteps, 1);
      assert.equal(acquireCount, 1);
      assert.equal(leaseHeld, false);
      assert.equal(waitForEvalCount, 1, "wait_for inside batch must evaluate safety gate exactly once");

      const spawned = await service.openTarget("MockSettings");
      const newPid = spawned.data.pid as number;
      setTimeout(() => mock.simulateProcessExit(newPid), 30);

      const batchExit = await service.batch(
        {
          steps: [
            {
              tool: "wait_for",
              args: {
                predicate: { kind: "process_exit", pid: newPid },
                timeoutMs: 1000,
                pollIntervalMs: 25,
              },
            },
          ],
        },
        makeCtx({ policy: { allowGui: false } }),
      );
      assert.equal(batchExit.ok, true, `process_exit under allowGui=false failed: ${JSON.stringify(batchExit.error)}`);
      assert.equal(batchExit.data.completedSteps, 1);
    } finally {
      await service.dispose();
    }
  });

  it("blocks axQuery and waitFor(ax_element|text) with sensitive_window_blocked on sensitive or blocked windows", async () => {
    const mock = new MockMachineBackend();
    mock.addWindow({
      id: "win-1p-ax",
      pid: 4445,
      startTime: 1_700_002_500,
      appName: "1Password",
      title: "1Password - Secrets",
      displayId: "display-0",
      bounds: { x: 100, y: 100, width: 420, height: 320 },
      minimized: false,
      maximized: false,
      visible: true,
      focused: true,
      zIndex: 999,
      controls: [
        {
          nodeId: "ctrl-1p-item",
          role: "button",
          name: "Vault Entry Corp",
          bounds: { x: 120, y: 150, width: 200, height: 32 },
          enabled: true,
          focused: false,
          visible: true,
          actionable: true,
          actions: ["press"],
        },
      ],
    });
    const service = new MachineControlService({ backend: mock });
    try {
      const qBlocked = await service.axQuery({ windowId: "win-1p-ax" }, makeCtx());
      assert.equal(qBlocked.ok, false);
      assert.equal(qBlocked.error?.code, "sensitive_window_blocked");
      assert.equal(qBlocked.data.sensitiveWindow, true);
      assert.equal(qBlocked.data.elements, undefined);

      const qFocusedBlocked = await service.axQuery({}, makeCtx());
      assert.equal(qFocusedBlocked.ok, false);
      assert.equal(qFocusedBlocked.error?.code, "sensitive_window_blocked");

      const wAxBlocked = await service.waitFor(
        { kind: "ax_element", role: "button", name: "Vault Entry Corp", windowId: "win-1p-ax" },
        { timeoutMs: 200, pollIntervalMs: 20 },
        makeCtx(),
      );
      assert.equal(wAxBlocked.ok, false);
      assert.equal(wAxBlocked.error?.code, "sensitive_window_blocked");

      const wTextBlocked = await service.waitFor(
        { kind: "text", text: "Vault Entry Corp", windowId: "win-1p-ax" },
        { timeoutMs: 200, pollIntervalMs: 20 },
        makeCtx(),
      );
      assert.equal(wTextBlocked.ok, false);
      assert.equal(wTextBlocked.error?.code, "sensitive_window_blocked");

      // Also verify backend-flagged sensitiveWindow=true without sensitive title fails closed
      const customHooksService = new MachineControlService({
        backend: {
          ...mock,
          name: "mock-sens-flag",
          observeScreen: (o) => mock.observeScreen(o),
          executeGuiAction: (a, o) => mock.executeGuiAction(a, o),
          listDisplays: () => mock.listDisplays(),
          listWindows: async () => [
            {
              id: "win-plain",
              title: "Plain App",
              appName: "PlainApp",
              pid: 5555,
              startTime: 100,
              bounds: { x: 0, y: 0, width: 300, height: 300 },
              focused: true,
              minimized: false,
              maximized: false,
              visible: true,
            },
          ],
          manageWindow: (c) => mock.manageWindow(c),
          openTarget: (t, o) => mock.openTarget(t, o),
          clipboardRead: (k) => mock.clipboardRead(k),
          clipboardWrite: (c) => mock.clipboardWrite(c),
          releaseAll: (o) => mock.releaseAll(o),
          listProcesses: (f) => mock.listProcesses(f),
          inspectProcess: (p) => mock.inspectProcess(p),
          signalProcess: (p, s) => mock.signalProcess(p, s),
          getSystemInfo: () => mock.getSystemInfo(),
          getCapabilities: () => mock.getCapabilities(),
          queryAccessibility: async () => ({
            app: "PlainApp",
            pid: 5555,
            startTime: 100,
            windowId: "win-plain",
            windowTitle: "Plain App",
            tableId: "ax-plain",
            seq: 1,
            hash: "h1",
            unchanged: false,
            sensitiveWindow: true,
            suppressedSensitiveCount: 0,
            windows: [],
            elements: [
              {
                ref: 1,
                nodeId: "n1",
                role: "button",
                name: "HiddenBankTransfer",
                bounds: { x: 10, y: 10, width: 100, height: 30 },
                enabled: true,
                focused: false,
                visible: true,
                actionable: true,
              },
            ],
          }),
        },
      });
      try {
        const qFlag = await customHooksService.axQuery({}, makeCtx());
        assert.equal(qFlag.ok, false);
        assert.equal(qFlag.error?.code, "sensitive_window_blocked");

        const wFlag = await customHooksService.waitFor(
          { kind: "text", text: "HiddenBankTransfer" },
          { timeoutMs: 100, pollIntervalMs: 20 },
          makeCtx(),
        );
        assert.equal(wFlag.ok, false);
        assert.equal(wFlag.error?.code, "sensitive_window_blocked");
      } finally {
        await customHooksService.dispose();
      }
    } finally {
      await service.dispose();
    }
  });

  it("handles verifyFresh ref-shift rejection, unchanged empty-elements hydration, and filtered axQuery preserving observe #N refs", async () => {
    // (a) #N ref-shift while nodeId & bounds match -> rejects stale_target without executing wrong ref
    const mockShift = new MockMachineBackend();
    let shifted = false;
    const executedRefs: number[] = [];
    const shiftBackend: MachineBackend = {
      name: "mock",
      observeScreen: (o) => mockShift.observeScreen(o),
      queryAccessibility: async (o): Promise<AxSnapshot> => {
        const snap = await mockShift.queryAccessibility(o);
        if (!shifted) return snap;
        const shiftedEls = [
          {
            ref: 1,
            nodeId: "ctrl-inserted",
            role: "button",
            name: "DangerReset",
            bounds: { x: 10, y: 10, width: 80, height: 24 },
            enabled: true,
            focused: false,
            visible: true,
            actionable: true,
          },
          ...snap.elements.map((el) => ({ ...el, ref: el.ref + 1 })),
        ];
        return { ...snap, elements: shiftedEls };
      },
      executeGuiAction: async (action, o) => {
        if ("ref" in action) executedRefs.push(action.ref);
        return mockShift.executeGuiAction(action, o);
      },
      listDisplays: () => mockShift.listDisplays(),
      listWindows: () => mockShift.listWindows(),
      manageWindow: (c) => mockShift.manageWindow(c),
      openTarget: (t, o) => mockShift.openTarget(t, o),
      clipboardRead: (k) => mockShift.clipboardRead(k),
      clipboardWrite: (c) => mockShift.clipboardWrite(c),
      releaseAll: (o) => mockShift.releaseAll(o),
      listProcesses: (f) => mockShift.listProcesses(f),
      inspectProcess: (p) => mockShift.inspectProcess(p),
      signalProcess: (p, s) => mockShift.signalProcess(p, s),
      getSystemInfo: () => mockShift.getSystemInfo(),
      getCapabilities: () => mockShift.getCapabilities(),
    };
    const shiftSvc = new MachineControlService({ backend: shiftBackend });
    try {
      const obs = await shiftSvc.observe({});
      const snap = obs.data.axSnapshot as AxSnapshot;
      const saveEl = snap.elements.find((e) => e.name === "Save")!;
      shifted = true;
      const pressRes = await shiftSvc.executeGuiAction(
        { kind: "ax_press", ref: saveEl.ref, tableId: snap.tableId },
        { verifyFresh: true },
      );
      assert.equal(pressRes.ok, false);
      assert.equal(pressRes.error?.code, "stale_target");
      assert.equal(pressRes.data.staleReason, "ref_shifted");
      assert.equal(executedRefs.length, 0, "Backend must NOT receive stale ref after ref shift");
    } finally {
      await shiftSvc.dispose();
    }

    // (b) verifyFresh with unchanged=true, elements=[] delta -> succeeds without spurious stale_target
    const mockDelta = new MockMachineBackend();
    let deltaCount = 0;
    const deltaSvc = new MachineControlService({
      backend: {
        name: "mock",
        observeScreen: (o) => mockDelta.observeScreen(o),
        queryAccessibility: async (o): Promise<AxSnapshot> => {
          deltaCount += 1;
          const snap = await mockDelta.queryAccessibility(o);
          if (deltaCount >= 2) {
            return { ...snap, unchanged: true, elements: [] };
          }
          return snap;
        },
        executeGuiAction: (a, o) => mockDelta.executeGuiAction(a, o),
        listDisplays: () => mockDelta.listDisplays(),
        listWindows: () => mockDelta.listWindows(),
        manageWindow: (c) => mockDelta.manageWindow(c),
        openTarget: (t, o) => mockDelta.openTarget(t, o),
        clipboardRead: (k) => mockDelta.clipboardRead(k),
        clipboardWrite: (c) => mockDelta.clipboardWrite(c),
        releaseAll: (o) => mockDelta.releaseAll(o),
        listProcesses: (f) => mockDelta.listProcesses(f),
        inspectProcess: (p) => mockDelta.inspectProcess(p),
        signalProcess: (p, s) => mockDelta.signalProcess(p, s),
        getSystemInfo: () => mockDelta.getSystemInfo(),
        getCapabilities: () => mockDelta.getCapabilities(),
      },
    });
    try {
      const obs = await deltaSvc.observe({});
      const snap = obs.data.axSnapshot as AxSnapshot;
      const saveEl = snap.elements.find((e) => e.name === "Save")!;
      const pressDelta = await deltaSvc.executeGuiAction(
        { kind: "ax_press", ref: saveEl.ref, tableId: snap.tableId },
        { verifyFresh: true },
      );
      assert.equal(pressDelta.ok, true, `verifyFresh delta failed: ${JSON.stringify(pressDelta.error)}`);
      assert.equal(mockDelta.getClickCount("Save"), 1);
    } finally {
      await deltaSvc.dispose();
    }

    // (c) filtered axQuery after observe() preserves observe()'s #N refs
    const mockQuery = new MockMachineBackend();
    const querySvc = new MachineControlService({ backend: mockQuery });
    try {
      const obs = await querySvc.observe({});
      const snap = obs.data.axSnapshot as AxSnapshot;
      const saveEl = snap.elements.find((e) => e.name === "Save")!;

      const qDelete = await querySvc.axQuery({ role: "button", query: "Delete" });
      assert.equal(qDelete.ok, true);
      assert.equal((qDelete.data.elements as Array<{ name: string }>).length, 1);

      const pressSave = await querySvc.executeGuiAction({
        kind: "ax_press",
        ref: saveEl.ref,
        tableId: snap.tableId,
      });
      assert.equal(pressSave.ok, true, `ax_press after filtered axQuery failed: ${JSON.stringify(pressSave.error)}`);
      assert.equal(mockQuery.getClickCount("Save"), 1);
    } finally {
      await querySvc.dispose();
    }
  });

  it("does not re-type text in type_text paste fast-path when press_key Return throws after ctrl+v", async () => {
    const mock = new MockMachineBackend();
    let clip: ClipboardContent = { kind: "text", text: "prior-clip" };
    let pasteCount = 0;
    let fallbackTypeCount = 0;
    const service = new MachineControlService({
      backend: {
        name: "linux",
        observeScreen: (o) => mock.observeScreen(o),
        queryAccessibility: (o) => mock.queryAccessibility(o),
        executeGuiAction: async (action) => {
          if (action.kind === "press_key" && action.key === "v") {
            pasteCount += 1;
            return { ok: true, action: "press_key", tier: "hid" };
          }
          if (action.kind === "press_key" && action.key === "Return") {
            throw new Error("Return key failed after paste");
          }
          if (action.kind === "type_text") {
            fallbackTypeCount += 1;
          }
          return { ok: true, action: action.kind, tier: "hid" };
        },
        listDisplays: () => mock.listDisplays(),
        listWindows: () => mock.listWindows(),
        manageWindow: (c) => mock.manageWindow(c),
        openTarget: (t, o) => mock.openTarget(t, o),
        clipboardRead: async () => clip,
        clipboardWrite: async (c) => {
          clip = c.kind === "text" ? { kind: "text", text: c.text } : { kind: "image", imageBase64: c.imageBase64 };
          return { ok: true };
        },
        releaseAll: (o) => mock.releaseAll(o),
        listProcesses: (f) => mock.listProcesses(f),
        inspectProcess: (p) => mock.inspectProcess(p),
        signalProcess: (p, s) => mock.signalProcess(p, s),
        getSystemInfo: () => mock.getSystemInfo(),
        getCapabilities: () => mock.getCapabilities(),
      },
      platform: "linux",
    });
    try {
      const res = await service.executeGuiAction({
        kind: "type_text",
        text: "B".repeat(75),
        submit: true,
      });
      assert.equal(res.ok, false);
      assert.equal(pasteCount, 1);
      assert.equal(fallbackTypeCount, 0, "Already-pasted text must NOT be typed again when Return throws");
      assert.equal(clip.text, "prior-clip", "Prior clipboard must still be restored in finally");
    } finally {
      await service.dispose();
    }
  });

  it("redacts window titles in observe data.windows/receipt/axSnapshot, fsOp data strings, batch clipboard_write args, and browser type args", async () => {
    const mock = new MockMachineBackend();
    mock.addWindow({
      id: "win-title-secret",
      pid: 6001,
      startTime: 1_700_006_000,
      appName: "MockEditor",
      title: "Notes - sk-ant-1234567890abcdef1234",
      displayId: "display-0",
      bounds: { x: 40, y: 40, width: 500, height: 350 },
      minimized: false,
      maximized: false,
      visible: true,
      focused: true,
      zIndex: 999,
      controls: [
        {
          nodeId: "ctrl-ed-1",
          role: "button",
          name: "Save",
          bounds: { x: 60, y: 80, width: 80, height: 28 },
          enabled: true,
          focused: false,
          visible: true,
          actionable: true,
          actions: ["press"],
        },
      ],
    });
    const evalArgsSeen: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const service = new MachineControlService({
      backend: mock,
      safetyHooks: {
        evaluateAction: async (req) => {
          evalArgsSeen.push({ tool: req.tool, args: req.args });
          return { verdict: "allow", reason: "ok" };
        },
      },
      fs: {
        execute: async () => ({
          ok: true,
          text: "Bearer abcdefghijklmnopqrstuvwxyz12345",
          data: {
            rawLine: "secret=sk-ant-1234567890abcdef1234",
            nested: { items: ["ghp_abcdefghijklmnopqrstuvwxyz123456"] },
          },
        }),
      },
      browser: {
        available: async () => ({ ok: true }),
        open: async (url) => ({ url, title: "T", snapshot: "ok" }),
        snapshot: async () => ({ url: "https://example.com", title: "T", snapshot: "ok" }),
        click: async () => ({ ok: true, detail: "ok" }),
        type: async () => ({ ok: true, detail: "ok" }),
        evaluate: async () => ({ ok: true, value: "ok" }),
        screenshot: async () => ({ ok: true, detail: "ok" }),
      },
    });
    try {
      const obs = await service.observe({ includeScreenshot: true }, makeCtx());
      assert.equal(obs.ok, true);
      const dataWins = obs.data.windows as Array<{ title: string }>;
      const axWins = (obs.data.axSnapshot as AxSnapshot).windows;
      assert.ok(dataWins.every((w) => !w.title.includes("sk-ant-1234567890abcdef1234")));
      assert.ok(axWins.every((w) => !w.title.includes("sk-ant-1234567890abcdef1234")));
      assert.ok(!obs.receipt?.activeWindow?.title.includes("sk-ant-1234567890abcdef1234"));

      const fsRes = await service.fsOp({ action: "read", path: "/tmp/secret.txt" }, makeCtx());
      assert.equal(fsRes.ok, true);
      assert.ok(!(fsRes.data.rawLine as string).includes("sk-ant-1234567890abcdef1234"));
      assert.ok(
        !((fsRes.data.nested as { items: string[] }).items[0]!).includes("ghp_abcdefghijklmnopqrstuvwxyz123456"),
      );

      await service.batch(
        {
          steps: [{ tool: "clipboard_write", args: { kind: "text", text: "super-secret-clip" } }],
        },
        makeCtx(),
      );
      const clipEval = evalArgsSeen.find((e) => e.tool === "machine_clipboard_write");
      assert.ok(clipEval);
      assert.equal(clipEval.args.text, undefined);
      assert.equal(clipEval.args.kind, "text");

      await service.browserType("#pw", "secret-browser-text", true, makeCtx());
      const browserEval = evalArgsSeen.find((e) => e.tool === "browser_type");
      assert.ok(browserEval);
      assert.equal(browserEval.args.text, "[omitted]");
      assert.equal(browserEval.args.textLength, "secret-browser-text".length);
    } finally {
      await service.dispose();
    }
  });

  it("keeps full-display FrameRing intact after observe({ region }), releases held inputs on release_mouse failure, and fails closed after dispose()", async () => {
    const mock = new MockMachineBackend();
    const clearedButtons: string[] = [];
    let failReleaseMouse = false;
    const service = new MachineControlService({
      backend: {
        name: "mock",
        observeScreen: (o) => mock.observeScreen(o),
        queryAccessibility: (o) => mock.queryAccessibility(o),
        executeGuiAction: async (a, o) => {
          if (failReleaseMouse && a.kind === "release_mouse") {
            return { ok: false, action: "release_mouse", tier: "hid", errorCode: "off_target_window", error: "Off target" };
          }
          return mock.executeGuiAction(a, o);
        },
        listDisplays: () => mock.listDisplays(),
        listWindows: () => mock.listWindows(),
        manageWindow: (c) => mock.manageWindow(c),
        openTarget: (t, o) => mock.openTarget(t, o),
        clipboardRead: (k) => mock.clipboardRead(k),
        clipboardWrite: (c) => mock.clipboardWrite(c),
        releaseAll: (o) => mock.releaseAll(o),
        listProcesses: (f) => mock.listProcesses(f),
        inspectProcess: (p) => mock.inspectProcess(p),
        signalProcess: (p, s) => mock.signalProcess(p, s),
        getSystemInfo: () => mock.getSystemInfo(),
        getCapabilities: () => mock.getCapabilities(),
      },
      safetyHooks: {
        clearHeldInput: (kind, val) => {
          if (kind === "mouse" && val) clearedButtons.push(val);
        },
      },
    });

    // 1. observe({ region }) must not corrupt subsequent inspect({ fresh: false })
    await service.observe({ includeScreenshot: true, displayId: "display-0" }, makeCtx());
    const regionObs = await service.observe(
      { includeScreenshot: true, displayId: "display-0", region: { x: 10, y: 10, width: 120, height: 80 } },
      makeCtx(),
    );
    assert.equal(regionObs.ok, true);
    assert.equal(regionObs.images![0]!.width, 120);
    const insp = await service.inspect(100, 440, 120, 40, { coordSpace: "global", fresh: false }, makeCtx());
    assert.equal(insp.ok, true);
    assert.deepEqual(insp.data.cropRect, { x: 100, y: 440, width: 120, height: 40 });

    // 2. clearHeldInput("mouse", btn) even when another button remains held, and safeReleaseAll on release_mouse failure
    await service.executeGuiAction({ kind: "hold_mouse", x: 50, y: 50, button: "left" }, {}, makeCtx());
    await service.executeGuiAction({ kind: "hold_mouse", x: 50, y: 50, button: "right" }, {}, makeCtx());
    const relRight = await service.executeGuiAction({ kind: "release_mouse", button: "right" }, {}, makeCtx());
    assert.equal(relRight.ok, true);
    assert.ok(clearedButtons.includes("right"));
    assert.deepEqual(service.getHeldState().buttons, ["left"]);

    failReleaseMouse = true;
    const relLeftFail = await service.executeGuiAction({ kind: "release_mouse", button: "left" }, {}, makeCtx());
    assert.equal(relLeftFail.ok, false);
    assert.deepEqual(service.getHeldState().buttons, []);
    assert.equal(service.getHeldState().dragOrigin, null);
    assert.equal(mock.getHeldState().buttons.length, 0);

    // 3. Post-dispose() fails closed with service_disposed without calling backend
    await service.dispose();
    const afterDispose = await service.observe({}, makeCtx());
    assert.equal(afterDispose.ok, false);
    assert.equal(afterDispose.error?.code, "service_disposed");
    const afterDisposeGui = await service.executeGuiAction({ kind: "click", x: 10, y: 10 }, {}, makeCtx());
    assert.equal(afterDisposeGui.ok, false);
    assert.equal(afterDisposeGui.error?.code, "service_disposed");
  });

  it("P8a: filtered observe() does not clobber backend #N refs on subsequent ax_press", async () => {
    const mock = new MockMachineBackend();
    const service = new MachineControlService({ backend: mock });
    try {
      const obs1 = await service.observe({ windowId: "win-notes" }, makeCtx());
      assert.equal(obs1.ok, true);
      const snap1 = obs1.data.axSnapshot as AxSnapshot;
      const searchEl = snap1.elements.find((e) => e.name === "Search")!;
      const deleteEl = snap1.elements.find((e) => e.name === "Delete Account")!;
      assert.equal(searchEl.ref, 1);
      assert.ok(deleteEl.ref > 1);

      // Filtered observe must preserve original #N refs and keep backend unfiltered table intact
      const obsFiltered = await service.observe(
        { windowId: "win-notes", role: "button", name: "Delete" },
        makeCtx(),
      );
      assert.equal(obsFiltered.ok, true);
      const filteredSnap = obsFiltered.data.axSnapshot as AxSnapshot;
      assert.equal(filteredSnap.elements.length, 1);
      assert.equal(filteredSnap.elements[0]!.name, "Delete Account");
      assert.equal(filteredSnap.elements[0]!.ref, deleteEl.ref);
      assert.ok((obsFiltered.text ?? "").includes(`#${deleteEl.ref} button "Delete Account"`));

      // Pressing #1 from obs1 must NOT click Delete Account
      const press1 = await service.executeGuiAction(
        { kind: "ax_press", ref: 1, tableId: snap1.tableId },
        {},
        makeCtx(),
      );
      assert.equal(press1.ok, true);
      assert.equal(mock.getClickCount("Delete Account"), 0);
      assert.equal((press1.data.focusedElement as { name?: string } | undefined)?.name, "Search");
    } finally {
      await service.dispose();
    }
  });

  it("P8b: waitFor(ax_element) redacts data.elements and formatBackendActionResult redacts focusedElement.name", async () => {
    const mock = new MockMachineBackend();
    const customHook: MachineSafetyHooks = {
      redactText: (text) => ({
        text: text.replace(/CUSTOM_SECRET_XYZ/g, "[REDACTED]"),
        redacted: text.includes("CUSTOM_SECRET_XYZ") ? ["custom_secret"] : [],
      }),
    };
    const secretBackend: MachineBackend = {
      name: "mock",
      observeScreen: (o) => mock.observeScreen(o),
      queryAccessibility: async (o): Promise<AxSnapshot> => {
        const base = await mock.queryAccessibility(o);
        return {
          ...base,
          elements: [
            {
              ref: 1,
              nodeId: "c-sec",
              role: "button",
              name: "Copy Key CUSTOM_SECRET_XYZ",
              bounds: { x: 20, y: 20, width: 200, height: 30 },
              center: { x: 120, y: 35 },
              enabled: true,
              focused: false,
              visible: true,
              actionable: true,
            },
          ],
        };
      },
      executeGuiAction: async (action) => ({
        ok: true,
        action: action.kind,
        tier: "ax",
        focusedElement: {
          ref: 1,
          role: "button",
          name: "Rotate CUSTOM_SECRET_XYZ",
          bounds: { x: 20, y: 20, width: 200, height: 30 },
        },
      }),
      listDisplays: () => mock.listDisplays(),
      listWindows: () => mock.listWindows(),
      manageWindow: (c) => mock.manageWindow(c),
      openTarget: (t, o) => mock.openTarget(t, o),
      clipboardRead: (k) => mock.clipboardRead(k),
      clipboardWrite: (c) => mock.clipboardWrite(c),
      releaseAll: (o) => mock.releaseAll(o),
      listProcesses: (f) => mock.listProcesses(f),
      inspectProcess: (p) => mock.inspectProcess(p),
      signalProcess: (p, s) => mock.signalProcess(p, s),
      getSystemInfo: () => mock.getSystemInfo(),
      getCapabilities: () => mock.getCapabilities(),
    };
    const service = new MachineControlService({ backend: secretBackend, safetyHooks: customHook });
    try {
      const waitRes = await service.waitFor(
        { kind: "ax_element", role: "button", name: "Copy Key" },
        { timeoutMs: 200, pollIntervalMs: 20 },
        makeCtx(),
      );
      assert.equal(waitRes.ok, true);
      const elements = waitRes.data.elements as Array<{ name: string }>;
      assert.equal(elements.length, 1);
      assert.equal(elements[0]!.name, "Copy Key [REDACTED]");
      assert.ok(!JSON.stringify(waitRes.data).includes("CUSTOM_SECRET_XYZ"));

      const pressRes = await service.executeGuiAction(
        { kind: "ax_press", ref: 1, tableId: waitRes.data.tableId as string },
        {},
        makeCtx(),
      );
      assert.equal(pressRes.ok, true);
      assert.equal((pressRes.data.focusedElement as { name?: string }).name, "Rotate [REDACTED]");
      assert.equal(pressRes.receipt?.focusedElement?.name, "Rotate [REDACTED]");
    } finally {
      await service.dispose();
    }
  });

  it("P8c: ax_press with verifyFresh=true succeeds when safetyHooks.redactText transforms element name", async () => {
    const mock = new MockMachineBackend();
    const customHook: MachineSafetyHooks = {
      redactText: (text) => ({
        text: text.replace(/CUSTOM_SECRET_XYZ/g, "[REDACTED]"),
        redacted: text.includes("CUSTOM_SECRET_XYZ") ? ["custom_secret"] : [],
      }),
    };
    const secretBackend: MachineBackend = {
      name: "mock",
      observeScreen: (o) => mock.observeScreen(o),
      queryAccessibility: async (o): Promise<AxSnapshot> => {
        const base = await mock.queryAccessibility(o);
        return {
          ...base,
          elements: [
            {
              ref: 1,
              nodeId: "c-rot",
              role: "button",
              name: "Rotate CUSTOM_SECRET_XYZ",
              bounds: { x: 20, y: 20, width: 200, height: 30 },
              center: { x: 120, y: 35 },
              enabled: true,
              focused: false,
              visible: true,
              actionable: true,
            },
          ],
        };
      },
      executeGuiAction: async (action) => ({
        ok: true,
        action: action.kind,
        tier: "ax",
        focusedElement: {
          ref: 1,
          role: "button",
          name: "Rotate CUSTOM_SECRET_XYZ",
          bounds: { x: 20, y: 20, width: 200, height: 30 },
        },
      }),
      listDisplays: () => mock.listDisplays(),
      listWindows: () => mock.listWindows(),
      manageWindow: (c) => mock.manageWindow(c),
      openTarget: (t, o) => mock.openTarget(t, o),
      clipboardRead: (k) => mock.clipboardRead(k),
      clipboardWrite: (c) => mock.clipboardWrite(c),
      releaseAll: (o) => mock.releaseAll(o),
      listProcesses: (f) => mock.listProcesses(f),
      inspectProcess: (p) => mock.inspectProcess(p),
      signalProcess: (p, s) => mock.signalProcess(p, s),
      getSystemInfo: () => mock.getSystemInfo(),
      getCapabilities: () => mock.getCapabilities(),
    };
    const service = new MachineControlService({ backend: secretBackend, safetyHooks: customHook });
    try {
      const obs = await service.observe({ axFirst: true }, makeCtx());
      assert.equal(obs.ok, true);
      const snap = obs.data.axSnapshot as AxSnapshot;
      assert.equal(snap.elements[0]!.name, "Rotate [REDACTED]");

      const pressFresh = await service.executeGuiAction(
        { kind: "ax_press", ref: 1, tableId: snap.tableId },
        { verifyFresh: true },
        makeCtx(),
      );
      assert.equal(pressFresh.ok, true, `verifyFresh failed: ${JSON.stringify(pressFresh.error)}`);
      assert.equal((pressFresh.data.focusedElement as { name?: string }).name, "Rotate [REDACTED]");
    } finally {
      await service.dispose();
    }
  });

  it("cold-cache ax_press against a sensitive/blocked window fails closed with sensitive_window_blocked without caching", async () => {
    const mock = new MockMachineBackend();
    mock.addWindow({
      id: "win-1p-cold",
      pid: 7777,
      startTime: 1_700_000_777,
      appName: "1Password",
      title: "1Password — Vault",
      displayId: "display-0",
      bounds: { x: 100, y: 100, width: 500, height: 400 },
      minimized: false,
      maximized: false,
      visible: true,
      focused: true,
      zIndex: 999,
      controls: [
        {
          nodeId: "1p-btn",
          role: "button",
          name: "Reveal Secret",
          bounds: { x: 120, y: 150, width: 120, height: 32 },
          enabled: true,
          focused: false,
          visible: true,
          actionable: true,
          clickCount: 0,
        },
      ],
    });
    let backendActionCalls = 0;
    const coldService = new MachineControlService({
      backend: {
        name: "mock",
        observeScreen: (o) => mock.observeScreen(o),
        queryAccessibility: (o) => mock.queryAccessibility(o),
        executeGuiAction: async (a, o) => {
          backendActionCalls += 1;
          return mock.executeGuiAction(a, o);
        },
        listDisplays: () => mock.listDisplays(),
        listWindows: () => mock.listWindows(),
        manageWindow: (c) => mock.manageWindow(c),
        openTarget: (t, o) => mock.openTarget(t, o),
        clipboardRead: (k) => mock.clipboardRead(k),
        clipboardWrite: (c) => mock.clipboardWrite(c),
        releaseAll: (o) => mock.releaseAll(o),
        listProcesses: (f) => mock.listProcesses(f),
        inspectProcess: (p) => mock.inspectProcess(p),
        signalProcess: (p, s) => mock.signalProcess(p, s),
        getSystemInfo: () => mock.getSystemInfo(),
        getCapabilities: () => mock.getCapabilities(),
      },
    });
    try {
      const coldNoTable = await coldService.executeGuiAction({ kind: "ax_press", ref: 1 }, {}, makeCtx());
      assert.equal(coldNoTable.ok, false);
      assert.equal(coldNoTable.error?.code, "sensitive_window_blocked");

      const coldWithTable = await coldService.executeGuiAction(
        { kind: "ax_press", ref: 1, tableId: "ax-1-win-1p-cold" },
        {},
        makeCtx(),
      );
      assert.equal(coldWithTable.ok, false);
      assert.equal(coldWithTable.error?.code, "sensitive_window_blocked");
      assert.equal(backendActionCalls, 0);
    } finally {
      await coldService.dispose();
    }

    // Also verify rawLive.sensitiveWindow = true (even when listWindows is empty) fails closed without caching
    const liveSensitiveService = new MachineControlService({
      backend: {
        name: "mock",
        observeScreen: (o) => mock.observeScreen(o),
        queryAccessibility: async () => ({
          app: "CustomApp",
          pid: 8888,
          startTime: 1_700_000_888,
          windowId: "win-sens",
          windowTitle: "Normal Looking Title",
          tableId: "ax-sens-1",
          seq: 1,
          hash: "h-sens",
          unchanged: false,
          sensitiveWindow: true,
          suppressedSensitiveCount: 0,
          windows: [],
          elements: [
            {
              ref: 1,
              nodeId: "s1",
              role: "button",
              name: "SecretAction",
              bounds: { x: 10, y: 10, width: 100, height: 30 },
              enabled: true,
              focused: false,
              visible: true,
              actionable: true,
            },
          ],
        }),
        executeGuiAction: async (a, o) => {
          backendActionCalls += 1;
          return mock.executeGuiAction(a, o);
        },
        listDisplays: () => mock.listDisplays(),
        listWindows: async () => [],
        manageWindow: (c) => mock.manageWindow(c),
        openTarget: (t, o) => mock.openTarget(t, o),
        clipboardRead: (k) => mock.clipboardRead(k),
        clipboardWrite: (c) => mock.clipboardWrite(c),
        releaseAll: (o) => mock.releaseAll(o),
        listProcesses: (f) => mock.listProcesses(f),
        inspectProcess: (p) => mock.inspectProcess(p),
        signalProcess: (p, s) => mock.signalProcess(p, s),
        getSystemInfo: () => mock.getSystemInfo(),
        getCapabilities: () => mock.getCapabilities(),
      },
    });
    try {
      const resSens = await liveSensitiveService.executeGuiAction(
        { kind: "ax_press", ref: 1, tableId: "ax-sens-1" },
        {},
        makeCtx(),
      );
      assert.equal(resSens.ok, false);
      assert.equal(resSens.error?.code, "sensitive_window_blocked");
      // Second call must also hit the blocked check (not cached!)
      const resSens2 = await liveSensitiveService.executeGuiAction(
        { kind: "ax_press", ref: 1, tableId: "ax-sens-1" },
        {},
        makeCtx(),
      );
      assert.equal(resSens2.ok, false);
      assert.equal(resSens2.error?.code, "sensitive_window_blocked");
      assert.equal(backendActionCalls, 0);
    } finally {
      await liveSensitiveService.dispose();
    }
  });
});

describe("MachineControlService — Suite 2 (Live LinuxMachineBackend in isolated Xvfb)", () => {
  it("runs ax_only observe, password exclusion, ax_press #N, multiline paste with PNG clipboard restore, waitFor, batch, and aborted drag in Xvfb", async (t) => {
    const xvfbBin = findXvfbBinary();
    const hasDbus = await hasBinary("dbus-run-session");
    const hasGtkAtspi = await hasPythonGtkAtspi();
    const hasXfwm4 = await hasBinary("xfwm4");
    const display = pickUnusedDisplayRange130To189();
    if (!xvfbBin || !hasDbus || !hasGtkAtspi || !display) {
      t.skip("Xvfb, dbus-run-session, Python GTK3/AT-SPI runtime, or unused display (:130..:189) unavailable");
      return;
    }

    const displayNum = display.slice(1);
    const xrDir = await fs.mkdtemp(join(os.tmpdir(), "axr-svc-"));
    await fs.chmod(xrDir, 0o700);
    const workDir = await fs.mkdtemp(join(os.tmpdir(), "axv-svc-"));
    const cacheDir = join(workDir, "cache");
    const configDir = join(workDir, "config");
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    const readyFile = join(workDir, "session.ready");
    const logFile = join(workDir, "app.log");
    const appPy = join(workDir, "gtk_app.py");
    const harnessSh = join(workDir, "run_session.sh");

    await fs.writeFile(
      appPy,
      `import gi
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk, GLib

log_path = ${JSON.stringify(logFile)}
def log(msg):
    with open(log_path, 'a', encoding='utf-8') as f:
        f.write(msg + '\\n')
        f.flush()

win = Gtk.Window(title='AncillaServiceXvfbTarget')
win.set_default_size(380, 280)
win.move(100, 80)

box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
safe_btn = Gtk.Button(label='SafeBtn')
safe_btn.connect('clicked', lambda _w: log('SAFE_BTN_CLICKED'))

btn = Gtk.Button(label='ActionBtn')
btn.connect('clicked', lambda _w: log('CLICKED'))

del_btn = Gtk.Button(label='DeleteAccountBtn')
del_btn.connect('clicked', lambda _w: log('DELETE_BTN_CLICKED'))

entry = Gtk.Entry()
entry.set_placeholder_text('InputField')
entry.connect('changed', lambda w: log('ENTRY=' + w.get_text()))

tv = Gtk.TextView()
tv.set_size_request(340, 80)
buf = tv.get_buffer()
def on_buf_changed(b):
    start, end = b.get_bounds()
    log('TEXTVIEW=' + repr(b.get_text(start, end, False)))
buf.connect('changed', on_buf_changed)

pw = Gtk.Entry()
pw.set_visibility(False)
pw.set_text('SuperSecretXvfb99')

box.pack_start(safe_btn, False, False, 0)
box.pack_start(btn, False, False, 0)
box.pack_start(del_btn, False, False, 0)
box.pack_start(entry, False, False, 0)
box.pack_start(tv, False, False, 0)
box.pack_start(pw, False, False, 0)
win.add(box)
win.connect('destroy', Gtk.main_quit)
win.show_all()
GLib.timeout_add(150, lambda: (log('APP_READY'), False)[1])
Gtk.main()
`,
      "utf8",
    );

    const xfwmLine = hasXfwm4 ? `xfwm4 --display="${display}" --daemon >/dev/null 2>&1 || true` : "";
    await fs.writeFile(
      harnessSh,
      `#!/bin/sh
set -e
XVFB_PID=""
APP_PID=""
cleanup() {
  if [ -n "$APP_PID" ]; then kill "$APP_PID" >/dev/null 2>&1 || true; fi
  if [ -n "$XVFB_PID" ]; then kill "$XVFB_PID" >/dev/null 2>&1 || true; fi
  rm -f "/tmp/.X${displayNum}-lock" "/tmp/.X11-unix/X${displayNum}" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM
${xvfbBin} "${display}" -screen 0 1024x768x24 -nolisten tcp >/dev/null 2>&1 &
XVFB_PID=$!
i=0
while [ ! -S "/tmp/.X11-unix/X${displayNum}" ] && [ "$i" -lt 40 ]; do
  sleep 0.1
  i=$((i + 1))
done
export DISPLAY="${display}"
${xfwmLine}
dbus-send --session --dest=org.a11y.Bus --type=method_call --print-reply /org/a11y/bus org.freedesktop.DBus.Properties.Set string:org.a11y.Status string:IsEnabled variant:boolean:true >/dev/null 2>&1 || true
AT_ADDR=$(gdbus call --session --dest org.a11y.Bus --object-path /org/a11y/bus --method org.a11y.Bus.GetAddress 2>/dev/null | sed -n "s/.*'\\([^']*\\)'.*/\\1/p")
python3 "${appPy}" &
APP_PID=$!
printf "DBUS=%s\\nATSPI=%s\\nAPP_PID=%s\\nXVFB_PID=%s\\n" "$DBUS_SESSION_BUS_ADDRESS" "$AT_ADDR" "$APP_PID" "$XVFB_PID" > "${readyFile}"
wait "$APP_PID" || true
`,
      { encoding: "utf8", mode: 0o700 },
    );

    const sessionEnv: NodeJS.ProcessEnv = {
      ...process.env,
      DISPLAY: display,
      HOME: workDir,
      XDG_CACHE_HOME: cacheDir,
      XDG_CONFIG_HOME: configDir,
      XDG_RUNTIME_DIR: xrDir,
      GIO_USE_VFS: "local",
      GSETTINGS_BACKEND: "memory",
      GTK_MODULES: "gail:atk-bridge",
      NO_AT_BRIDGE: "0",
    };
    delete sessionEnv.SESSION_MANAGER;
    delete sessionEnv.DESKTOP_AUTOSTART_ID;
    delete sessionEnv.AT_SPI_BUS_ADDRESS;

    const sessionChild = spawn("dbus-run-session", ["--", "/bin/sh", harnessSh], {
      env: sessionEnv,
      stdio: "ignore",
      detached: true,
    });

    let service: MachineControlService | null = null;
    try {
      const infoRaw = await waitForFile(readyFile, 12000);
      await waitForCondition(
        async () => existsSync(logFile) && (await fs.readFile(logFile, "utf8")).includes("APP_READY"),
        8000,
      );

      const kv: Record<string, string> = {};
      for (const line of infoRaw.split(/\r?\n/)) {
        const eq = line.indexOf("=");
        if (eq > 0) kv[line.slice(0, eq)] = line.slice(eq + 1);
      }
      const appPid = Number(kv.APP_PID);
      assert.ok(appPid > 0);

      const backend = new LinuxMachineBackend({
        requestTimeoutMs: 30_000,
        startupTimeoutMs: 20_000,
        env: {
          ...process.env,
          HOME: workDir,
          XDG_CACHE_HOME: cacheDir,
          XDG_CONFIG_HOME: configDir,
          DISPLAY: display,
          DBUS_SESSION_BUS_ADDRESS: kv.DBUS,
          ...(kv.ATSPI ? { AT_SPI_BUS_ADDRESS: kv.ATSPI } : {}),
          XDG_RUNTIME_DIR: xrDir,
          GIO_USE_VFS: "local",
          GSETTINGS_BACKEND: "memory",
          NO_AT_BRIDGE: "1",
        },
      });
      service = new MachineControlService({ backend, platform: "linux" });

      const caps = await service.getCapabilities();
      assert.equal(caps.ax, true, `Expected AT-SPI ax=true in isolated Xvfb, got degradedReasons=${JSON.stringify(caps.degradedReasons)}`);

      // 1. Focus window & observe (ax_only + password exclusion)
      const waitWin = await service.waitFor(
        { kind: "window_title", title: "AncillaServiceXvfbTarget" },
        { timeoutMs: 8000, pollIntervalMs: 50 },
      );
      assert.equal(waitWin.ok, true, `waitWin failed: ${JSON.stringify(waitWin.error)}`);
      await service.focusWindow({ pid: appPid });
      let lastQ: unknown = null;
      await waitForCondition(
        async () => {
          const q = await service!.axQuery({ pid: appPid, actionableOnly: true });
          lastQ = q;
          if (q.ok && Array.isArray(q.data.elements) && q.data.elements.length >= 3) {
            return true;
          }
          await new Promise((r) => setTimeout(r, 150));
          return false;
        },
        35_000,
        () => `AT-SPI registration incomplete (caps=${JSON.stringify(caps)}, lastQ=${JSON.stringify(lastQ)})`,
      );

      const obsAx = await service.observe({ axFirst: true, pid: appPid });
      assert.equal(obsAx.ok, true, `obsAx failed: ${JSON.stringify(obsAx.error)}`);
      assert.equal(obsAx.data.perceptionMode, "ax_only");
      assert.equal(obsAx.data.screenshotSkipped, true);
      assert.ok(!JSON.stringify(obsAx.data).includes("SuperSecretXvfb99"));

      const snap = obsAx.data.axSnapshot as AxSnapshot;
      const btnEl = snap.elements.find((e) => e.role === "button" && e.name.includes("ActionBtn"));
      assert.ok(btnEl, "Expected ActionBtn in AT-SPI tree");

      // P8a live Xvfb check: filtered observe must NOT clobber #1 (SafeBtn) into DeleteAccountBtn
      const safeBtnEl = snap.elements.find((e) => e.name.includes("SafeBtn"));
      const delBtnEl = snap.elements.find((e) => e.name.includes("DeleteAccountBtn"));
      assert.ok(safeBtnEl && delBtnEl, "Expected SafeBtn and DeleteAccountBtn in AT-SPI tree");
      assert.equal(safeBtnEl.ref, 1);
      assert.ok(delBtnEl.ref > 1);

      const obsFiltered = await service.observe({
        axFirst: true,
        pid: appPid,
        role: "push_button",
        name: "DeleteAccountBtn",
      });
      assert.equal(obsFiltered.ok, true);
      const filteredSnap = obsFiltered.data.axSnapshot as AxSnapshot;
      assert.equal(filteredSnap.elements.length, 1);
      assert.ok(filteredSnap.elements[0]!.name.includes("DeleteAccountBtn"));
      assert.equal(filteredSnap.elements[0]!.ref, delBtnEl.ref);

      const pressSafeRes = await service.executeGuiAction({
        kind: "ax_press",
        ref: safeBtnEl.ref,
        tableId: snap.tableId,
      });
      assert.equal(pressSafeRes.ok, true);
      await waitForCondition(async () => (await fs.readFile(logFile, "utf8")).includes("SAFE_BTN_CLICKED"), 4000);
      assert.equal((await fs.readFile(logFile, "utf8")).includes("DELETE_BTN_CLICKED"), false);

      // 2. ax_press #N
      const pressRes = await service.executeGuiAction({ kind: "ax_press", ref: btnEl.ref, tableId: snap.tableId });
      assert.equal(pressRes.ok, true);
      assert.equal(pressRes.receipt?.tier, "ax");
      assertSixClockTimings(pressRes.receipt?.timings);
      await waitForCondition(async () => (await fs.readFile(logFile, "utf8")).includes("CLICKED"), 4000);

      // 3. Multiline bulk paste fast-path into TextView while preserving prior PNG clipboard
      const priorPng = encodePng(createRgba(5, 5, [0, 120, 240, 255]), { colorType: "auto", filter: "none" });
      await service.clipboardWrite({ kind: "image", imageBase64: priorPng.toString("base64"), mimeType: "image/png" });

      const textEls = snap.elements.filter((e) => e.role === "text_field" || e.role === "textfield" || e.role === "textarea" || e.role === "entry" || e.role === "text");
      const tvEl = textEls[textEls.length - 1];
      assert.ok(tvEl, `Expected TextView in ${JSON.stringify(snap.elements)}`);

      const focusRes = await service.executeGuiAction({ kind: "ax_focus", ref: tvEl.ref, tableId: snap.tableId });
      assert.equal(focusRes.ok, true, `ax_focus failed: ${JSON.stringify(focusRes.error)}`);
      const bulkText = `Line1\nLine2\n${"z".repeat(75)}`;
      const pasteRes = await service.executeGuiAction({
        kind: "type_text",
        text: bulkText,
        pasteFastPath: true,
      });
      assert.equal(pasteRes.ok, true);
      assert.equal(pasteRes.data.pasteFastPathUsed, true);
      assert.equal(pasteRes.data.clipboardRestored, true);

      await waitForCondition(
        async () => (await fs.readFile(logFile, "utf8")).includes("Line1\\nLine2"),
        4000,
      );

      // Verify prior PNG image clipboard was restored
      const clipAfter = await service.clipboardRead("image");
      assert.equal(clipAfter.ok, true);
      assert.equal((clipAfter.data.clipboard as ClipboardContent).kind, "image");
      assert.equal((clipAfter.data.clipboard as ClipboardContent).width, 5);

      // 4. waitFor text & screen_stable
      const waitText = await service.waitFor({ kind: "text", text: "Line1", windowId: snap.windowId }, { timeoutMs: 4000 });
      assert.equal(waitText.ok, true);

      const waitStable = await service.waitFor(
        { kind: "screen_stable", settleMs: 200, maxDiffRatio: 0.005 },
        { timeoutMs: 4000, pollIntervalMs: 40 },
      );
      assert.equal(waitStable.ok, true);

      // 5. batch macro
      const entryEl = textEls[0]!;
      const batchRes = await service.batch({
        observeAfter: true,
        steps: [
          { action: { kind: "ax_focus", ref: entryEl.ref, tableId: snap.tableId } },
          { action: { kind: "ax_type", ref: entryEl.ref, tableId: snap.tableId, text: "BatchEntry", clearFirst: true } },
          { action: { kind: "ax_press", ref: btnEl.ref, tableId: snap.tableId } },
        ],
      });
      assert.equal(batchRes.ok, true);
      assert.equal(batchRes.data.completedSteps, 3);
      assert.equal(batchRes.images?.length, 1);
      await waitForCondition(
        async () => (await fs.readFile(logFile, "utf8")).includes("ENTRY=BatchEntry"),
        4000,
      );

      // 6. Mid-drag abort returns pointer to dragOrigin (120, 120) with button mask 0
      const dragAc = new AbortController();
      setTimeout(() => dragAc.abort(), 90);
      const dragRes = await service.executeGuiAction(
        { kind: "drag", fromX: 120, fromY: 120, toX: 520, toY: 420, durationMs: 1200, steps: 20 },
        {},
        makeCtx({ signal: dragAc.signal }),
      );
      assert.equal(dragRes.ok, false);
      assert.equal(dragRes.error?.code, "aborted");

      const ptrRes = await execFileAsync(
        "python3",
        [
          "-c",
          [
            "import ctypes, ctypes.util, os",
            "x11 = ctypes.CDLL(ctypes.util.find_library('X11') or 'libX11.so.6')",
            "x11.XOpenDisplay.restype = ctypes.c_void_p",
            "x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]",
            "x11.XDefaultRootWindow.restype = ctypes.c_ulong",
            "dpy = x11.XOpenDisplay(os.environ['DISPLAY'].encode())",
            "root = x11.XDefaultRootWindow(dpy)",
            "rr = ctypes.c_ulong(); cr = ctypes.c_ulong()",
            "rx = ctypes.c_int(); ry = ctypes.c_int(); wx = ctypes.c_int(); wy = ctypes.c_int(); mask = ctypes.c_uint()",
            "x11.XQueryPointer(dpy, root, ctypes.byref(rr), ctypes.byref(cr), ctypes.byref(rx), ctypes.byref(ry), ctypes.byref(wx), ctypes.byref(wy), ctypes.byref(mask))",
            "print(f'{rx.value} {ry.value} {mask.value}')",
          ].join("; "),
        ],
        { env: { ...process.env, DISPLAY: display }, timeout: 3000 },
      );
      assert.equal(ptrRes.stdout.trim(), "120 120 0", "Aborted drag must return pointer to (120, 120) with mask 0");
    } finally {
      if (service) {
        await service.dispose().catch(() => undefined);
      }
      killTree(sessionChild);
      await new Promise((r) => setTimeout(r, 200));
      await fs.rm(`/tmp/.X${displayNum}-lock`, { force: true }).catch(() => undefined);
      await fs.rm(`/tmp/.X11-unix/X${displayNum}`, { force: true }).catch(() => undefined);
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      await fs.rm(xrDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

describe("MachineControlService — M5 Tier 2 Hardening & Validation", () => {
  it("enforces type_text 16KB cap, clipboard 4 MiB/base64 guards, conjunctive window focus, failedStepIndex, and signalProcess dead-PID vs live-PID security order", async () => {
    const mock = new MockMachineBackend();
    const service = new MachineControlService({ backend: mock, enableEscapeMonitor: false });
    try {
      // 1. Direct service type_text > 16384 rejected with invalid_arguments
      const hugeType = await service.executeGuiAction({ kind: "type_text", text: "A".repeat(20_000) }, {}, makeCtx());
      assert.equal(hugeType.ok, false);
      assert.equal(hugeType.error?.code, "invalid_arguments");

      // 2. Direct service clipboardWrite > 4 MiB and invalid base64 rejected
      const hugeClip = await service.clipboardWrite({ kind: "text", text: "X".repeat(4 * 1024 * 1024 + 1) }, makeCtx());
      assert.equal(hugeClip.ok, false);
      assert.equal(hugeClip.error?.code, "invalid_arguments");

      const badClip = await service.clipboardWrite({ kind: "image", imageBase64: "!!!bad!!!" }, makeCtx());
      assert.equal(badClip.ok, false);
      assert.equal(badClip.error?.code, "invalid_arguments");

      // 3. Conjunctive window focus matching in MockMachineBackend
      const badFocus = await mock.manageWindow({ op: "focus", title: "MockNotes", appName: "OtherApp" });
      assert.equal("ok" in badFocus && badFocus.ok === false, true);
      const goodFocus = await mock.manageWindow({ op: "focus", title: "MockNotes", appName: "MockNotes" });
      assert.equal("id" in goodFocus && goodFocus.id === "win-notes", true);

      // 4. batch failure includes failedStepIndex alongside stoppedAtIndex
      const batchFail = await service.batch(
        {
          stopOnError: true,
          steps: [
            { action: { kind: "move", x: 10, y: 10 } },
            { action: { kind: "ax_press", ref: 999999 } },
          ],
        },
        makeCtx(),
      );
      assert.equal(batchFail.ok, false);
      assert.equal(batchFail.data.stoppedAtIndex, 1);
      assert.equal(batchFail.data.failedStepIndex, 1);

      // 5. signalProcess security order under non-preAuthorized fail-closed context
      const mcpCtx: MachineCallerContext = {
        callerType: "mcp",
        callerId: "mcp-test",
        preAuthorized: false,
        authorize: async () => ({ approved: false, blocked: true, reason: "MCP requires interactive approval" }),
      };

      // allowProcessSignal=false policy denies before PID lookup
      const policyDenied = await service.signalProcess(999999, "SIGTERM", {
        ...mcpCtx,
        policy: { allowProcessSignal: false },
      });
      assert.equal(policyDenied.ok, false);
      assert.equal(policyDenied.error?.code, "policy_denied");

      // Invalid signal rejected before PID lookup
      const badSig = await service.signalProcess(999999, "SIGBOGUS", mcpCtx);
      assert.equal(badSig.ok, false);
      assert.equal(badSig.error?.code, "invalid_arguments");

      // Protected PID (pid=1) blocked at Layer 1 before PID lookup
      const protPid = await service.signalProcess(1, "SIGTERM", mcpCtx);
      assert.equal(protPid.ok, false);
      assert.equal(protPid.error?.code, "safety_denied");

      // Dead PID (not in mock) returns process_not_found without triggering forcePrompt
      const deadPid = await service.signalProcess(999999, "SIGTERM", mcpCtx);
      assert.equal(deadPid.ok, false);
      assert.equal(deadPid.error?.code, "process_not_found");

      // Live PID (pid=1001 in mock) STILL enforces forcePrompt: true -> fails closed on MCP
      const livePid = await service.signalProcess(1001, "SIGTERM", mcpCtx);
      assert.equal(livePid.ok, false);
      assert.equal(livePid.error?.code, "safety_denied");

      // 6. Direct service.batch() pre-validates all steps before executing step 0 or prompting user
      const preValBatches = [
        [
          { action: { kind: "click" as const, x: 100, y: 100 } },
          { action: { kind: "type_text" as const, text: "a".repeat(16_385) } },
        ],
        [
          { action: { kind: "click" as const, x: 100, y: 100 } },
          { action: { kind: "press_key" as const, key: "NONEXISTENT_KEY_XYZ_999" } },
        ],
        [
          { action: { kind: "click" as const, x: 100, y: 100 } },
          { action: { kind: "press_key" as const, key: "BogusMod+a" } },
        ],
        [
          { action: { kind: "click" as const, x: 100, y: 100 } },
          { tool: "clipboard_write", args: { kind: "image", imageBase64: "not!valid!base64$$" } },
        ],
        [
          { action: { kind: "click" as const, x: 100, y: 100 } },
          { tool: "clipboard_write", args: { kind: "text", text: "🚀".repeat(1_100_000) } },
        ],
      ];
      for (const steps of preValBatches) {
        const logBefore = mock.getActionLog().length;
        const res = await service.batch({ steps }, makeCtx());
        assert.equal(res.ok, false);
        assert.equal(res.error?.code, "invalid_arguments");
        assert.equal(mock.getActionLog().length, logBefore, "direct service.batch() must not execute step 0 on invalid later step");
      }

      let promptCount = 0;
      const logBeforeConfirm = mock.getActionLog().length;
      const confirmPreVal = await service.batch(
        {
          steps: [
            { action: { kind: "type_text", text: "line1\nline2" } },
            { action: { kind: "type_text", text: "a".repeat(16_385) } },
          ],
        },
        makeCtx({
          preAuthorized: false,
          authorize: async () => {
            promptCount += 1;
            return { approved: true };
          },
        }),
      );
      assert.equal(confirmPreVal.ok, false);
      assert.equal(confirmPreVal.error?.code, "invalid_arguments");
      assert.equal(promptCount, 0, "invalid later step must reject before prompting for step 0");
      assert.equal(mock.getActionLog().length, logBeforeConfirm);

      // 7. focus_window inside batch cannot override op to state/close or bogus
      for (const badOpArgs of [
        { op: "state", state: "close", windowId: "win-notes" },
        { op: "bogus" },
      ]) {
        let focusPrompts = 0;
        const logBeforeFocus = mock.getActionLog().length;
        const focusBypassRes = await service.batch(
          {
            steps: [
              { action: { kind: "type_text", text: "line1\nline2" } },
              { tool: "focus_window", args: badOpArgs },
            ],
          },
          makeCtx({
            preAuthorized: false,
            authorize: async () => {
              focusPrompts += 1;
              return { approved: true };
            },
          }),
        );
        assert.equal(focusBypassRes.ok, false);
        assert.equal(focusBypassRes.error?.code, "invalid_arguments");
        assert.equal(focusPrompts, 0);
        assert.equal(mock.getActionLog().length, logBeforeFocus);
        assert.ok((await mock.listWindows()).some((w) => w.id === "win-notes"));
      }

      const focusCaseOk = await service.batch(
        { steps: [{ tool: "focus_window", args: { op: "FOCUS", windowId: "win-notes" } }] },
        makeCtx(),
      );
      assert.equal(focusCaseOk.ok, true);

      // 8. manage_window / manageWindow uppercase state: "CLOSE" triggers Layer 2 forcePrompt and executes cleanly when approved
      let closeDirectPrompts = 0;
      const directCloseDenied = await service.manageWindow(
        { op: "state", state: "CLOSE" as "close", windowId: "win-notes" },
        makeCtx({
          preAuthorized: true,
          authorize: async () => {
            closeDirectPrompts += 1;
            return { approved: false, reason: "Declined close" };
          },
        }),
      );
      assert.equal(directCloseDenied.ok, false);
      assert.equal(directCloseDenied.error?.code, "approval_denied");
      assert.equal(closeDirectPrompts, 1);
      assert.ok((await mock.listWindows()).some((w) => w.id === "win-notes"));

      let closeBatchPrompts = 0;
      const logBeforeCloseBatch = mock.getActionLog().length;
      const batchCloseDenied = await service.batch(
        {
          steps: [
            { action: { kind: "click", x: 100, y: 100 } },
            { tool: "manage_window", args: { op: "state", state: "CLOSE", windowId: "win-notes" } },
          ],
        },
        makeCtx({
          preAuthorized: true,
          authorize: async () => {
            closeBatchPrompts += 1;
            return { approved: false, reason: "Declined batch close" };
          },
        }),
      );
      assert.equal(batchCloseDenied.ok, false);
      assert.equal(batchCloseDenied.error?.code, "approval_denied");
      assert.equal(closeBatchPrompts, 1);
      assert.equal(mock.getActionLog().length, logBeforeCloseBatch, "Pass 2 denial must block step 0 execution");

      let closeApprovedPrompts = 0;
      const batchCloseApproved = await service.batch(
        { steps: [{ tool: "manage_window", args: { op: "STATE", state: " CLOSE ", windowId: "win-notes" } }] },
        makeCtx({
          preAuthorized: false,
          authorize: async () => {
            closeApprovedPrompts += 1;
            return { approved: true };
          },
        }),
      );
      assert.equal(batchCloseApproved.ok, true);
      assert.equal(closeApprovedPrompts, 1, "Pass 2 approval must be consumed in Pass 3 without double prompting");
      assert.equal((await mock.listWindows()).some((w) => w.id === "win-notes"), false);

      // 9. Trailing/empty chord segments rejected in Pass 1; keys array with literal space accepted
      for (const badChord of ["ctrl+", "+a", "ctrl++", "ctrl+ "]) {
        let chordPrompts = 0;
        const logBeforeChord = mock.getActionLog().length;
        const res = await service.batch(
          {
            steps: [
              { action: { kind: "type_text", text: "line1\nline2" } },
              { action: { kind: "press_key", key: badChord } },
            ],
          },
          makeCtx({
            preAuthorized: false,
            authorize: async () => {
              chordPrompts += 1;
              return { approved: true };
            },
          }),
        );
        assert.equal(res.ok, false, `Expected invalid_arguments for chord ${JSON.stringify(badChord)}`);
        assert.equal(res.error?.code, "invalid_arguments");
        assert.equal(chordPrompts, 0);
        assert.equal(mock.getActionLog().length, logBeforeChord);
      }

      const spaceArrayBatch = await service.batch(
        { steps: [{ tool: "press_key", args: { keys: ["Control", " "] } }] },
        makeCtx(),
      );
      assert.equal(spaceArrayBatch.ok, true);

      // 10. clipboard_write base64 alias works cleanly in both direct and batch calls
      const validPngB64 = encodePng(createRgba(2, 2, [10, 20, 30, 255])).toString("base64");
      const directAliasClip = await service.clipboardWrite(
        { kind: "image", base64: validPngB64 } as unknown as { kind: "image"; imageBase64: string },
        makeCtx(),
      );
      assert.equal(directAliasClip.ok, true);

      const batchAliasClip = await service.batch(
        { steps: [{ tool: "clipboard_write", args: { kind: "image", base64: validPngB64 } }] },
        makeCtx(),
      );
      assert.equal(batchAliasClip.ok, true);

      const missingB64Clip = await service.batch(
        { steps: [{ tool: "clipboard_write", args: { kind: "image" } }] },
        makeCtx(),
      );
      assert.equal(missingB64Clip.ok, false);
      assert.equal(missingB64Clip.error?.code, "invalid_arguments");
    } finally {
      await service.dispose();
    }
  });

  it("preserves axQuery(prevTableId) delta baseline across intervening observe() calls", async () => {
    const mock = new MockMachineBackend({ seedCanvasWindow: false });
    const service = new MachineControlService({ backend: mock, enableEscapeMonitor: false });
    try {
      await service.observe({}, makeCtx());
      const q1 = await service.axQuery({}, makeCtx());
      assert.equal(q1.ok, true);
      assert.equal(q1.data.unchanged, false);
      const tableId = String(q1.data.tableId);

      const q2 = await service.axQuery({ prevTableId: tableId }, makeCtx());
      assert.equal(q2.ok, true);
      assert.equal(q2.data.unchanged, true);

      const searchEl = (q1.data.elements as Array<{ ref: number; name: string }>).find((e) => e.name === "Search")!;
      assert.ok(searchEl);
      await service.executeGuiAction({ kind: "ax_type", ref: searchEl.ref, text: "delta-test" }, {}, makeCtx());

      // Intervening observe() refreshes backend AX cache, but must not clobber axQuery's prevTableId baseline
      await service.observe({ diffAgainstPrev: true }, makeCtx());

      const q3 = await service.axQuery({ prevTableId: tableId }, makeCtx());
      assert.equal(q3.ok, true);
      assert.equal(q3.data.unchanged, false, "axQuery(prevTableId) must report unchanged=false after UI mutation even if observe() ran first");

      const q4 = await service.axQuery({ prevTableId: tableId }, makeCtx());
      assert.equal(q4.ok, true);
      assert.equal(q4.data.unchanged, true);
    } finally {
      await service.dispose();
    }
  });
});
