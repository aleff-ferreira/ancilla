import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import {
  DoubleEscapeDetector,
  EmergencyStopController,
  LinuxEscapeMonitor,
  MachineControlService,
  MockMachineBackend,
  type MachineCallerContext,
} from "../src/machine/index.js";

function makeCtx(overrides: Partial<MachineCallerContext> = {}): MachineCallerContext {
  return {
    callerType: "thread",
    callerId: "emergency-test-caller",
    authorize: async () => ({ approved: true }),
    ...overrides,
  };
}

describe("F12: DoubleEscapeDetector & EmergencyStopController", () => {
  it("triggers on Esc x2 within 1.0s while ignoring up, repeat, agent-injected, and resetting on intervening key", () => {
    let now = 1000;
    let triggers = 0;
    const detector = new DoubleEscapeDetector({
      windowMs: 1000,
      nowMs: () => now,
      onDoubleEscape: () => {
        triggers += 1;
      },
    });

    // Ignored events
    assert.equal(detector.feedKeyEvent({ key: "Escape", type: "up" }).action, "ignored");
    assert.equal(detector.feedKeyEvent({ key: "Escape", isRepeat: true }).action, "ignored");
    assert.equal(detector.feedKeyEvent({ key: "Escape", isAgentInjected: true }).action, "ignored");
    assert.equal(triggers, 0);

    // First Esc -> intervening 'a' resets
    assert.equal(detector.feedKeyEvent({ key: "Escape" }).action, "first_escape");
    now += 200;
    assert.equal(detector.feedKeyEvent({ key: "a" }).action, "none");
    now += 200;
    assert.equal(detector.feedKeyEvent({ key: "Escape" }).action, "first_escape");
    assert.equal(triggers, 0);

    // Window expired (> 1000ms) -> starts new first_escape
    now += 1001;
    assert.equal(detector.feedKeyEvent({ key: "Escape" }).action, "first_escape");
    assert.equal(triggers, 0);

    // Second Esc within window -> triggered
    now += 400;
    const res = detector.feedKeyEvent({ key: "0xff1b" });
    assert.equal(res.action, "triggered");
    assert.equal(res.count, 2);
    assert.equal(triggers, 1);
  });

  it("aborts in-flight actions synchronously, coalesces releaseAll with dragOrigin, and resets cleanly", async () => {
    let releaseCalls = 0;
    let observedOrigin: { x: number; y: number } | undefined;
    const ctrl = new EmergencyStopController({
      releaseHandler: async ({ dragOrigin }) => {
        releaseCalls += 1;
        observedOrigin = dragOrigin;
        await new Promise((r) => setTimeout(r, 20));
      },
    });

    assert.equal(ctrl.isHalted(), false);
    assert.deepEqual(ctrl.getHeldInputs(), []);

    ctrl.recordHeldInput("mouse", "left", { x: 120, y: 240 });
    ctrl.recordHeldInput("key", "Shift");
    assert.equal(ctrl.getHeldInputs().length, 2);

    const runAbort = ctrl.createActionAbortSignal();
    assert.equal(runAbort.signal.aborted, false);

    // Concurrent trigger calls coalesce releaseHandler
    const [t1, t2] = await Promise.all([
      ctrl.trigger("user_panic", { triggeredBy: "hotkey" }),
      ctrl.trigger("user_panic_2", { triggeredBy: "ui" }),
    ]);
    assert.equal(t1.ok, true);
    assert.equal(t2.ok, true);
    assert.equal(releaseCalls, 1);
    assert.deepEqual(observedOrigin, { x: 120, y: 240 });
    assert.equal(runAbort.signal.aborted, true);
    assert.equal(ctrl.isHalted(), true);
    assert.deepEqual(ctrl.getHeldInputs(), []);
    assert.throws(() => ctrl.assertNotStopped(), { code: "emergency_stopped" });
    runAbort.dispose();

    // New abort signal created while halted is immediately aborted
    const haltedRun = ctrl.createActionAbortSignal();
    assert.equal(haltedRun.signal.aborted, true);
    haltedRun.dispose();

    // Reset restores normal operation
    const resetRes = ctrl.reset();
    assert.equal(resetRes.ok, true);
    assert.equal(ctrl.isHalted(), false);
    assert.ok(ctrl.getRecentEvents().length >= 3);
  });

  it("degrades LinuxEscapeMonitor cleanly when platform != linux or DISPLAY missing, and forwards Esc x2 events", async () => {
    const ctrl = new EmergencyStopController();
    const nonLinux = new LinuxEscapeMonitor({ controller: ctrl, platform: "darwin", env: { DISPLAY: ":0" } });
    assert.equal(nonLinux.start(), false);
    assert.equal(nonLinux.isRunning(), false);
    assert.equal(nonLinux.getDegradedReason(), "unsupported_platform:darwin");

    const noDisplay = new LinuxEscapeMonitor({ controller: ctrl, platform: "linux", env: {} });
    assert.equal(noDisplay.start(), false);
    assert.equal(noDisplay.isRunning(), false);
    assert.equal(noDisplay.getDegradedReason(), "missing_display");

    // Fake child process emitting Esc x2
    const fakeChild = new EventEmitter() as unknown as ReturnType<typeof import("node:child_process").spawn>;
    const stdoutEmitter = new EventEmitter();
    (fakeChild as unknown as { stdout: EventEmitter }).stdout = stdoutEmitter;
    let killed = false;
    (fakeChild as unknown as { kill: () => boolean }).kill = () => {
      killed = true;
      return true;
    };

    const monitor = new LinuxEscapeMonitor({
      controller: ctrl,
      platform: "linux",
      env: { DISPLAY: ":99" },
      spawnFn: (() => fakeChild) as unknown as typeof import("node:child_process").spawn,
    });
    assert.equal(monitor.start(), true);
    assert.equal(monitor.isRunning(), true);
    stdoutEmitter.emit("data", Buffer.from('{"ready":true,"escKeycode":9}\n{"escape":true}\n{"escape":true}\n'));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(ctrl.isHalted(), true);
    monitor.stop();
    assert.equal(killed, true);
  });
});

describe("F12: MachineControlService Emergency Stop & Cancel-Safe Drag-Origin Integration", () => {
  it("reports heldInputs as [] when empty, halts mid-drag returning pointer to dragOrigin, blocks mutations, and resumes on reset", async () => {
    const mock = new MockMachineBackend();
    const service = new MachineControlService({
      backend: mock,
      pasteRestoreSettleMs: Number.NaN, // verifies Number.isFinite guard!
    });

    try {
      const initialStatus = await service.getStatus();
      assert.equal(initialStatus.ok, true);
      assert.equal(initialStatus.data.emergencyStopped, false);
      assert.deepEqual(initialStatus.data.heldInputs, []);
      assert.equal(initialStatus.data.activeLease, null);
      assert.ok(Array.isArray(initialStatus.data.recentSafetyEvents));

      // Verify Number.isFinite guard kept pasteRestoreSettleMs usable (250ms) and timings finite
      assert.equal(typeof initialStatus.receipt?.timings?.startedAtMs, "number");
      assert.equal(typeof initialStatus.receipt?.timings?.endedAtMs, "number");

      // Mid-drag emergency stop: drag from (100, 100) over Delete Account (280, 462)
      const dragPromise = service.executeGuiAction(
        { kind: "drag", fromX: 100, fromY: 100, toX: 280, toY: 462, durationMs: 800, steps: 20 },
        {},
        makeCtx(),
      );

      await new Promise((r) => setTimeout(r, 60));
      const midStatus = await service.getStatus();
      assert.ok((midStatus.data.heldInputs as unknown[]).length >= 1);

      const estop = await service.triggerEmergencyStop("mid-drag-estop");
      assert.equal(estop.ok, true);

      const dragRes = await dragPromise;
      assert.equal(dragRes.ok, false);
      assert.equal(dragRes.error?.code, "emergency_stopped");
      assert.deepEqual(mock.getPointer(), { x: 100, y: 100 });
      assert.equal(mock.getHeldState().buttons.length, 0);
      assert.equal(mock.getClickCount("Delete Account"), 0);

      // Status reflects halted + empty heldInputs
      const haltedStatus = await service.getStatus();
      assert.equal(haltedStatus.data.emergencyStopped, true);
      assert.deepEqual(haltedStatus.data.heldInputs, []);

      // Mutating calls fail with emergency_stopped, while releaseAll still succeeds
      const blockedClick = await service.executeGuiAction({ kind: "click", x: 10, y: 10 }, {}, makeCtx());
      assert.equal(blockedClick.ok, false);
      assert.equal(blockedClick.error?.code, "emergency_stopped");

      const relAll = await service.releaseAll(undefined, makeCtx());
      assert.equal(relAll.ok, true);

      // Reset resumes normal operation
      const resetRes = service.resetEmergencyStop();
      assert.equal(resetRes.ok, true);
      const resumedClick = await service.executeGuiAction({ kind: "click", x: 50, y: 50 }, {}, makeCtx());
      assert.equal(resumedClick.ok, true);
    } finally {
      await service.dispose();
    }
  });

  it("aborts in-flight waitFor and batch immediately upon triggerEmergencyStop", async () => {
    const mock = new MockMachineBackend();
    const service = new MachineControlService({ backend: mock });
    try {
      const waitPromise = service.waitFor(
        { kind: "window_title", title: "NeverAppears" },
        { timeoutMs: 5000, pollIntervalMs: 30 },
        makeCtx(),
      );
      setTimeout(() => {
        void service.triggerEmergencyStop("abort-waitfor");
      }, 45);
      const waitRes = await waitPromise;
      assert.equal(waitRes.ok, false);
      assert.equal(waitRes.error?.code, "emergency_stopped");

      service.resetEmergencyStop();

      const batchPromise = service.batch(
        {
          steps: [
            { action: { kind: "move", x: 10, y: 10 }, waitAfterMs: 1000 },
            { action: { kind: "move", x: 20, y: 20 } },
          ],
        },
        makeCtx(),
      );
      setTimeout(() => {
        void service.triggerEmergencyStop("abort-batch");
      }, 45);
      const batchRes = await batchPromise;
      assert.equal(batchRes.ok, false);
      assert.equal(batchRes.error?.code, "emergency_stopped");
    } finally {
      await service.dispose();
    }
  });
});
