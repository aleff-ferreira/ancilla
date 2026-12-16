import { afterEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import type { AncillaEvent } from "@ancilla/ui";

class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static made: FakeEventSource[] = [];

  readonly listeners = new Map<string, ((event: unknown) => void)[]>();
  closed = false;
  readyState = FakeEventSource.OPEN;

  constructor(readonly url: string) {
    FakeEventSource.made.push(this);
  }

  addEventListener(type: string, handler: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), handler]);
  }

  close(): void {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }

  fire(type: string, data?: unknown, lastEventId?: string): void {
    const payload =
      data === undefined
        ? {}
        : {
            data: typeof data === "string" ? data : JSON.stringify(data),
            ...(lastEventId ? { lastEventId } : {}),
          };
    for (const handler of this.listeners.get(type) ?? []) {
      handler(payload);
    }
  }
}

interface CapturedCall {
  method: string;
  url: string;
  body: string | null;
}

function setupBrowserWorld(options: {
  onFetch?: (method: string, url: string, body: string | null) => Response | Promise<Response>;
} = {}) {
  FakeEventSource.made = [];
  const calls: CapturedCall[] = [];
  const docObj = {
    visibilityState: "visible" as DocumentVisibilityState,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const winObj = {
    localStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
    location: { search: "", pathname: "/", hash: "", origin: "http://127.0.0.1:8787", protocol: "http:" },
    history: { replaceState: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const globals = globalThis as Record<string, unknown>;
  globals["window"] = winObj;
  globals["document"] = docObj;
  globals["EventSource"] = FakeEventSource;
  globals["fetch"] = async (target: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const url = String(target);
    const body = typeof init?.body === "string" ? init.body : null;
    calls.push({ method, url, body });
    if (options.onFetch) {
      return options.onFetch(method, url, body);
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  return { calls };
}

let seq = 0;
async function loadFreshWebClient() {
  seq += 1;
  return (await import(`../src/webClient.js?machine=${seq}`)) as typeof import("../src/webClient.js");
}

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

afterEach(() => {
  mock.restoreAll();
  delete (globalThis as Record<string, unknown>)["document"];
});

describe("webClient machine-control and companion endpoints", () => {
  it("calls machine status, emergency-stop, reset, and safety/check routes with exact payloads", async () => {
    const { calls } = setupBrowserWorld({
      onFetch: (_method, url) => {
        if (url === "/api/machine/status") {
          return new Response(JSON.stringify({
            ok: true,
            backend: "linux",
            capabilities: { ax: true, hid: true, screenCapture: true, clipboard: true, windowManage: true, multiDisplay: true },
            emergencyStopped: false,
            emergencyState: { halted: false, haltedAt: null, reason: null, triggeredBy: null, triggerCount: 0, lastResetAt: null, lastReleasedInputs: [] },
            heldInputs: [],
            activeLease: null,
            recentSafetyEvents: [],
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url === "/api/machine/emergency-stop") {
          return new Response(JSON.stringify({ ok: true, haltedAt: 100, reason: "ui_test", releasedInputs: [], emergencyStopped: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url === "/api/machine/emergency-stop/reset") {
          return new Response(JSON.stringify({ ok: true, resetAt: 200, emergencyStopped: false }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url === "/api/machine/safety/check") {
          return new Response(JSON.stringify({
            ok: true, verdict: "allow", decision: "allow", blocked: false, requiresConfirmation: false,
            flagged: false, homoglyphDetected: false, fastPath: true, forcePrompt: false,
            layer: 3, riskLevel: "low", riskScore: 0, reason: "ok",
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });

    const { WebAncillaClient } = await loadFreshWebClient();
    const client = new WebAncillaClient();

    const status = await client.getMachineStatus();
    assert.equal(status.backend, "linux");
    assert.equal(status.emergencyStopped, false);

    const stopRes = await client.triggerMachineEmergencyStop("ui_test");
    assert.equal(stopRes.emergencyStopped, true);
    assert.equal(stopRes.reason, "ui_test");

    const resetRes = await client.resetMachineEmergencyStop();
    assert.equal(resetRes.emergencyStopped, false);

    const checkRes = await client.checkMachineSafety({ action: "click", tier: "hid" });
    assert.equal(checkRes.verdict, "allow");

    assert.deepEqual(calls, [
      { method: "GET", url: "/api/machine/status", body: null },
      { method: "POST", url: "/api/machine/emergency-stop", body: JSON.stringify({ reason: "ui_test" }) },
      { method: "POST", url: "/api/machine/emergency-stop/reset", body: JSON.stringify({}) },
      { method: "POST", url: "/api/machine/safety/check", body: JSON.stringify({ action: "click", tier: "hid" }) },
    ]);
  });

  it("calls companion connected-turn, approval decide, and sync endpoints and forwards machine/companion SSE events", async () => {
    const { calls } = setupBrowserWorld({
      onFetch: (_method, url) => {
        if (url.includes("/turns")) {
          return new Response(JSON.stringify({
            ok: true,
            conversationId: "cv_1",
            turn: 1,
            userUtterance: { id: 1, turn: 1, text: "hello", serverSeq: 1 },
            assistantUtterance: { id: 2, turn: 1, text: "hi", serverSeq: 2 },
            serverSeq: 2,
            toolsRan: ["machine_observe"],
            pendingApprovals: [],
            deduplicated: false,
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.includes("/approvals/")) {
          return new Response(JSON.stringify({ ok: true, message: "Allowed", pending: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.startsWith("/api/companion/sync")) {
          return new Response(JSON.stringify({
            pendingApprovals: [{
              id: "ap_1",
              kind: "muse-approval",
              title: "Confirm click",
              detail: "click (10, 20)",
              allowLabel: "Allow",
              denyLabel: "Cancel",
              createdAt: 1,
              createdTurn: 1,
            }],
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });

    const { WebAncillaClient } = await loadFreshWebClient();
    const client = new WebAncillaClient();

    const turnRes = await client.sendCompanionTurn("cv_1", { text: "hello", source: "text", createIfMissing: true });
    assert.equal(turnRes.conversationId, "cv_1");
    assert.deepEqual(turnRes.toolsRan, ["machine_observe"]);

    const decideRes = await client.decideCompanionApproval("ap_1", true);
    assert.equal(decideRes.ok, true);

    const pending = await client.listCompanionApprovals();
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.id, "ap_1");

    assert.equal(calls[0]?.method, "POST");
    assert.equal(calls[0]?.url, "/api/companion/conversations/cv_1/turns");
    assert.equal(calls[1]?.method, "POST");
    assert.equal(calls[1]?.url, "/api/companion/approvals/ap_1/decide");
    assert.equal(calls[1]?.body, JSON.stringify({ allow: true }));
    assert.equal(calls[2]?.method, "GET");
    assert.ok(calls[2]?.url.startsWith("/api/companion/sync?sinceSeq=9007199254740991"));

    // SSE pass-through verification
    const received: AncillaEvent[] = [];
    const unsubscribe = client.subscribe((ev) => received.push(ev));
    await flush();

    const stream = FakeEventSource.made[0];
    assert.ok(stream);
    stream.fire("ancilla", {
      type: "machine-emergency-stop",
      halted: true,
      emergencyStopped: true,
      state: { halted: true, haltedAt: 1, reason: "esc", triggeredBy: "hotkey", triggerCount: 1, lastResetAt: null, lastReleasedInputs: [] },
      event: { id: 1, type: "emergency_triggered", timestampMs: 1 },
      at: 1,
    });
    stream.fire("ancilla", { type: "companion-approval", current: null, pending: [] });
    assert.equal(received.some((e) => e.type === "machine-emergency-stop"), true);
    assert.equal(received.some((e) => e.type === "companion-approval"), true);
    unsubscribe();
  });
});
