import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MockMachineBackend } from "../src/machine/index.js";
import { FakeConnection, rawRequest, start } from "./harness.js";

describe("F14.2: server.ts — Shared MachineControlService, /api/machine/* Routes & SSE", () => {
  it("fails closed with 401 without auth and 403 device_scope_forbidden for companion device tokens", async () => {
    const token = "strong-machine-server-token-123456";
    const connection = new FakeConnection();
    const { base, server } = await start(connection, {
      token,
      machineBackend: "mock",
    });

    // Unauthenticated requests fail closed with 401
    for (const [method, path] of [
      ["GET", "/api/machine/status"],
      ["POST", "/api/machine/emergency-stop"],
      ["POST", "/api/machine/emergency-stop/reset"],
      ["POST", "/api/machine/safety/check"],
    ] as const) {
      const r = await rawRequest(base, path, { method });
      assert.equal(r.status, 401, `Expected 401 for unauthenticated ${method} ${path}, got ${r.status}`);
    }

    // Paired companion device token (anc_dev_*) is denied with 403 device_scope_forbidden
    const assistant = (server as unknown as { assistantFor: (c: boolean) => { store: unknown } | null }).assistantFor(true);
    const pairStart = await rawRequest(base, "/api/companion/pair/start", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ deviceName: "Test Phone" }),
    });
    assert.equal(pairStart.status, 200);
    assert.ok(assistant);

    const pairComplete = await rawRequest(base, "/api/companion/pair/complete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pairCode: pairStart.json.pairCode,
        name: "Test Phone",
        platform: "ios",
      }),
    });
    assert.equal(pairComplete.status, 200);
    const devToken = pairComplete.json.deviceToken as string;
    assert.ok(devToken.startsWith("anc_dev_"));

    const devStatus = await rawRequest(base, "/api/machine/status", {
      method: "GET",
      headers: { authorization: `Bearer ${devToken}` },
    });
    assert.equal(devStatus.status, 403);
    assert.equal(devStatus.json?.kind, "device_scope_forbidden");
  });

  it("serves top-level GET /api/machine/status, triggers/resets emergency stop, clears held inputs, and emits ancilla SSE events", async () => {
    const token = "strong-machine-server-token-abcdef";
    const connection = new FakeConnection();
    const { base, server } = await start(connection, {
      token,
      machineBackend: "mock",
    });

    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    const statusInit = await rawRequest(base, "/api/machine/status", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(statusInit.status, 200);
    assert.equal(statusInit.json.ok, true);
    assert.equal(statusInit.json.emergencyStopped, false);
    assert.equal(statusInit.json.activeLease, null);
    assert.ok(Array.isArray(statusInit.json.heldInputs));
    assert.ok(Array.isArray(statusInit.json.recentSafetyEvents));
    assert.ok(statusInit.json.capabilities && typeof statusInit.json.capabilities === "object");
    assert.equal(statusInit.json.capabilities.screenCapture, true);

    // Hold a mouse button via shared service so emergency-stop must release it
    const svc = server.machineControlService;
    const holdRes = await svc.executeGuiAction({ kind: "hold_mouse", x: 100, y: 100, button: "left" });
    assert.equal(holdRes.ok, true);

    const statusHeld = await rawRequest(base, "/api/machine/status", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    assert.ok(statusHeld.json.heldInputs.length >= 1);

    // Open SSE stream to observe machine-emergency-stop frames
    const ac = new AbortController();
    const sseRes = await fetch(`${base}/api/events`, {
      headers: { authorization: `Bearer ${token}` },
      signal: ac.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuf = "";
    const readUntil = async (needle: string): Promise<void> => {
      const deadline = Date.now() + 2500;
      while (!sseBuf.includes(needle) && Date.now() < deadline) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise<{ value?: Uint8Array; done: boolean }>((r) => setTimeout(() => r({ done: true }), 300)),
        ]);
        if (chunk.value) sseBuf += decoder.decode(chunk.value, { stream: true });
      }
    };
    await readUntil('"type":"hello"');

    // Trigger emergency stop via HTTP
    const stopRes = await rawRequest(base, "/api/machine/emergency-stop", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ reason: "route-test-halt" }),
    });
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.json.ok, true);
    assert.equal(stopRes.json.emergencyStopped, true);
    assert.ok(stopRes.json.haltedAt !== undefined);
    assert.ok(Array.isArray(stopRes.json.releasedInputs));

    // Subsequent action is blocked by emergency stop and heldInputs is cleared
    const blockedClick = await svc.executeGuiAction({ kind: "click", x: 10, y: 10 });
    assert.equal(blockedClick.ok, false);
    assert.equal(blockedClick.error?.code, "emergency_stopped");

    const statusHalted = await rawRequest(base, "/api/machine/status", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(statusHalted.json.emergencyStopped, true);
    assert.equal(statusHalted.json.heldInputs.length, 0);

    await readUntil('"halted":true');
    assert.match(sseBuf, /event: ancilla/);
    assert.match(sseBuf, /"type":"machine-emergency-stop"/);

    // Reset emergency stop via HTTP
    const resetRes = await rawRequest(base, "/api/machine/emergency-stop/reset", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.json.ok, true);
    assert.equal(resetRes.json.emergencyStopped, false);

    await readUntil('"halted":false');
    ac.abort();
    await reader.cancel().catch(() => undefined);

    const resumedClick = await svc.executeGuiAction({ kind: "click", x: 10, y: 10 });
    assert.equal(resumedClick.ok, true);
  });

  it("validates POST /api/machine/safety/check (benign, Layer-4 homoglyphs, Layer-1 shell, malformed fail-closed) and disposes on server.close()", async () => {
    const token = "strong-machine-server-token-safety";
    const connection = new FakeConnection();
    const { base, server } = await start(connection, {
      token,
      machineBackend: "mock",
    });

    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    const benign = await rawRequest(base, "/api/machine/safety/check", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ label: "Submit", action: "press" }),
    });
    assert.equal(benign.status, 200);
    assert.equal(benign.json.ok, true);
    assert.equal(benign.json.blocked, false);
    assert.equal(benign.json.requiresConfirmation, false);
    assert.equal(benign.json.flagged, false);

    for (const label of ["D\u200belete All", "D\u0395L\u0395\u03a4\u0388", "D\u200Be\u200Bl\u200Be\u200Bte All", "F\u0301ormat", "\u0501elete"]) {
      const flagged = await rawRequest(base, "/api/machine/safety/check", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ label, action: "press" }),
      });
      assert.equal(flagged.status, 200);
      assert.equal(flagged.json.ok, true);
      assert.equal(
        Boolean(flagged.json.flagged || flagged.json.requiresConfirmation || flagged.json.homoglyphDetected),
        true,
        `Expected Layer-4 homoglyph label ${JSON.stringify(label)} to be flagged`,
      );
    }

    const shellDanger = await rawRequest(base, "/api/machine/safety/check", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ action: "terminal_exec", args: { command: "rm -rf /" } }),
    });
    assert.equal(shellDanger.status, 200);
    assert.equal(shellDanger.json.blocked, true);
    assert.equal(shellDanger.json.decision, "block");

    const malformed = await rawRequest(base, "/api/machine/safety/check", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ action: null, label: 12345 }),
    });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.json.ok, false);
    assert.equal(malformed.json.blocked, true);
    assert.equal(malformed.json.decision, "block");

    // Verify server.machineSafety hook fails closed on evaluator exception (T2-F09-07)
    const origEval = server.machineSafety.evaluate.bind(server.machineSafety);
    server.machineSafety.evaluate = () => {
      throw new Error("Injected policy evaluator failure");
    };
    const failClosed = await server.machineControlService.executeGuiAction({ kind: "click", x: 5, y: 5 });
    assert.equal(failClosed.ok, false);
    assert.match(failClosed.error?.message ?? "", /policy|failure/i);
    server.machineSafety.evaluate = origEval;

    // Verify close() disposes the backend cleanly
    const mockBackend = server.machineControlService.getBackend() as MockMachineBackend;
    assert.equal(mockBackend.isDisposed(), false);
    await server.close();
    assert.equal(mockBackend.isDisposed(), true);
  });
});
