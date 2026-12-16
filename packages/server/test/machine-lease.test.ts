import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EmergencyStopController,
  LeaseError,
  MachineControlLease,
  MachineControlService,
  MockMachineBackend,
  ProcessBindingGuard,
  RepeatLoopGuard,
  type MachineCallerContext,
} from "../src/machine/index.js";

function makeCtx(overrides: Partial<MachineCallerContext> = {}): MachineCallerContext {
  return {
    callerType: "thread",
    callerId: "lease-test-caller",
    authorize: async () => ({ approved: true }),
    ...overrides,
  };
}

describe("F13: MachineControlLease, ProcessBindingGuard & RepeatLoopGuard", () => {
  it("allows parallel reads during an active write lease, serializes FIFO writes, and honors noWait & leaseTimeoutMs", async () => {
    const estop = new EmergencyStopController();
    const lease = new MachineControlLease({ emergencyStop: estop });

    const ctxA = makeCtx({ callerType: "mcp", callerId: "caller-A" });
    const ctxB = makeCtx({ callerType: "assistant", callerId: "caller-B" });
    const ctxC = makeCtx({ callerType: "thread", callerId: "caller-C" });

    const grantA = await lease.acquire(ctxA, "write", { action: "drag" });
    assert.equal(lease.getActiveLease()?.callerId, "caller-A");

    // Parallel read succeeds immediately even while writer A is active
    const readGrant = await lease.acquire(ctxB, "read", { action: "observe" });
    assert.equal(lease.getActiveReadCount(), 1);
    readGrant.release();
    assert.equal(lease.getActiveReadCount(), 0);

    // noWait rejects immediately with lease_busy
    await assert.rejects(
      () => lease.acquire(ctxB, "write", { action: "click", noWait: true }),
      (err: unknown) => err instanceof LeaseError && err.code === "lease_busy" && err.retryable === true,
    );

    // leaseTimeoutMs rejects with lease_timeout
    await assert.rejects(
      () => lease.acquire(ctxB, "write", { action: "click", leaseTimeoutMs: 30 }),
      (err: unknown) => err instanceof LeaseError && err.code === "lease_timeout" && err.retryable === true,
    );

    // FIFO ordering of queued writers B and C
    const order: string[] = [];
    const waitB = lease.acquire(ctxB, "write", { action: "click" }).then((g) => {
      order.push("B");
      return g;
    });
    const waitC = lease.acquire(ctxC, "write", { action: "click" }).then((g) => {
      order.push("C");
      return g;
    });

    grantA.release();
    const grantB = await waitB;
    grantB.release();
    const grantC = await waitC;
    grantC.release();

    assert.deepEqual(order, ["B", "C"]);
    assert.equal(lease.getActiveLease(), null);
  });

  it("preempts queued write waiters on emergency stop or AbortSignal", async () => {
    const estop = new EmergencyStopController();
    const lease = new MachineControlLease({ emergencyStop: estop });
    const ctxA = makeCtx({ callerId: "A" });
    const ctxB = makeCtx({ callerId: "B" });

    const gA = await lease.acquire(ctxA, "write", { action: "drag" });
    const ac = new AbortController();
    const abortedWait = lease.acquire(ctxB, "write", { action: "click", signal: ac.signal });
    ac.abort();
    await assert.rejects(
      () => abortedWait,
      (err: unknown) => err instanceof LeaseError && err.code === "aborted",
    );

    const estopWait = lease.acquire(ctxB, "write", { action: "click" });
    await estop.trigger("panic");
    await assert.rejects(
      () => estopWait,
      (err: unknown) => err instanceof LeaseError && err.code === "emergency_stopped",
    );
    gA.release();
  });

  it("verifies (pid, startTime) and windowId via ProcessBindingGuard and latches broken on private target mismatch", async () => {
    const mock = new MockMachineBackend();
    const wins = await mock.listWindows();
    const notes = wins.find((w) => w.id === "win-notes")!;
    const guard = new ProcessBindingGuard();
    guard.bind({ pid: notes.pid, startTime: notes.startTime!, windowId: notes.id });

    const okRes = await guard.verifyBinding(mock, { pid: notes.pid, startTime: notes.startTime!, windowId: notes.id }, { latchPrivate: true });
    assert.equal(okRes.ok, true);
    assert.equal(guard.isBroken(), false);

    // Wrong startTime -> stale_target + broken latch
    const badStart = await guard.verifyBinding(mock, { pid: notes.pid, startTime: 1, windowId: notes.id }, { latchPrivate: true });
    assert.equal(badStart.ok, false);
    if (!badStart.ok) assert.equal(badStart.code, "stale_target");
    assert.equal(guard.isBroken(), true);

    guard.unbind();
    assert.equal(guard.isBroken(), false);
  });

  it("warns on repeat streaks 1-2, resets on progress/probeProgress, and aborts stuck at streak 3", async () => {
    const loop = new RepeatLoopGuard(3);
    const caller = "thread:loop-1";

    assert.equal((await loop.evaluateAndRecord(caller, "click:10:10")).status, "ok");
    const w1 = await loop.evaluateAndRecord(caller, "click:10:10");
    assert.equal(w1.status, "warn");
    const w2 = await loop.evaluateAndRecord(caller, "click:10:10");
    assert.equal(w2.status, "warn");

    // probeProgress returns true -> resets streak instead of aborting
    const probed = await loop.evaluateAndRecord(caller, "click:10:10", { probeProgress: async () => true });
    assert.equal(probed.status, "ok");

    // Now without progress -> warn 1, warn 2, stuck 3
    assert.equal((await loop.evaluateAndRecord(caller, "click:10:10")).status, "warn");
    assert.equal((await loop.evaluateAndRecord(caller, "click:10:10")).status, "warn");
    const stuck = await loop.evaluateAndRecord(caller, "click:10:10", { probeProgress: async () => false });
    assert.equal(stuck.status, "stuck");
    if (stuck.status === "stuck") assert.equal(stuck.code, "stuck");
  });
});

describe("F13: MachineControlService Lease Serialization, Binding & Stuck Loop Integration", () => {
  it("runs parallel reads during active drag, serializes exclusive HID writes with non-overlapping startedAtMs/endedAtMs, and enforces targetBind", async () => {
    const mock = new MockMachineBackend();
    const service = new MachineControlService({ backend: mock });

    try {
      const ctxA = makeCtx({ callerType: "mcp", callerId: "mcp-A" });
      const ctxB = makeCtx({ callerType: "assistant", callerId: "assistant-B" });

      // Start a 250ms drag by caller A
      const dragP = service.executeGuiAction(
        { kind: "drag", fromX: 20, fromY: 20, toX: 180, toY: 180, durationMs: 250, steps: 6 },
        {},
        ctxA,
      );
      await new Promise((r) => setTimeout(r, 30));

      // Parallel reads succeed while drag holds write lease; noWait write is rejected with lease_busy
      const [sysRes, obsRes, busyClick, queuedClick] = await Promise.all([
        service.getSystemInfo(ctxB),
        service.observe({}, ctxB),
        service.executeGuiAction({ kind: "click", x: 10, y: 10 }, {}, makeCtx({ callerId: "nowait-C", noWait: true })),
        service.executeGuiAction({ kind: "click", x: 20, y: 20 }, {}, ctxB),
      ]);

      assert.equal(sysRes.ok, true);
      assert.equal(obsRes.ok, true);
      assert.equal(busyClick.ok, false);
      assert.equal(busyClick.error?.code, "lease_busy");

      const dragRes = await dragP;
      assert.equal(dragRes.ok, true);
      assert.equal(queuedClick.ok, true);

      // Non-overlapping critical section timestamps
      const s1 = dragRes.receipt!.timings!.startedAtMs!;
      const e1 = dragRes.receipt!.timings!.endedAtMs!;
      const s2 = queuedClick.receipt!.timings!.startedAtMs!;
      const e2 = queuedClick.receipt!.timings!.endedAtMs!;
      assert.ok(e1 <= s2 + 1 || e2 <= s1 + 1, `Expected serialized lease intervals: [${s1},${e1}] vs [${s2},${e2}]`);

      // Invalid targetBind -> stale_target
      const staleClick = await service.executeGuiAction(
        { kind: "click", x: 10, y: 10 },
        { targetBind: { pid: 999999, startTime: 1 } },
        ctxA,
      );
      assert.equal(staleClick.ok, false);
      assert.equal(staleClick.error?.code, "stale_target");

      // Private target binding on Notes window -> breaks permanently if window closes
      const wins = await mock.listWindows();
      const notes = wins.find((w) => w.id === "win-notes")!;
      service.bindPrivateTarget({ pid: notes.pid, startTime: notes.startTime!, windowId: notes.id });
      const okMove = await service.executeGuiAction({ kind: "move", x: 30, y: 30 }, {}, ctxA);
      assert.equal(okMove.ok, true);

      mock.simulateProcessExit(notes.pid);
      const brokenMove = await service.executeGuiAction({ kind: "move", x: 35, y: 35 }, {}, ctxA);
      assert.equal(brokenMove.ok, false);
      assert.equal(brokenMove.error?.code, "stale_target");
      assert.equal(service.getLease().isBindingBroken(), true);
      service.unbindPrivateTarget();
    } finally {
      await service.dispose();
    }
  });

  it("aborts repeated identical background clicks as stuck within 12 iterations while keeping observe functional (T2-F03-05)", async () => {
    const mock = new MockMachineBackend();
    const service = new MachineControlService({ backend: mock });
    const ctx = makeCtx({ callerType: "mcp", callerId: "loop-caller" });

    try {
      const initObs = await service.observe({ includeScreenshot: true }, ctx);
      assert.equal(initObs.ok, true);

      // Click empty background (1200, 750) repeatedly without calling observe()
      let stuckErrorCode: string | undefined;
      let attempts = 0;
      for (let i = 0; i < 12; i += 1) {
        attempts += 1;
        const res = await service.executeGuiAction(
          { kind: "click", x: 1200, y: 750, button: "left", coordSpace: "frame" },
          {},
          ctx,
        );
        if (!res.ok) {
          stuckErrorCode = res.error?.code;
          break;
        }
      }
      assert.equal(stuckErrorCode, "stuck");
      assert.ok(attempts <= 5, `Expected stuck within 5 attempts, got ${attempts}`);

      // Distinct coordinates are NOT blocked by the same signature
      const otherClick = await service.executeGuiAction(
        { kind: "click", x: 1180, y: 740, button: "left", coordSpace: "frame" },
        {},
        ctx,
      );
      assert.equal(otherClick.ok, true);

      // observe remains functional after stuck guard
      const afterObs = await service.observe({}, ctx);
      assert.equal(afterObs.ok, true);
    } finally {
      await service.dispose();
    }
  });
});
