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
  token?: string | null;
  onFetch?: (method: string, url: string, body: string | null) => Response | Promise<Response>;
} = {}) {
  FakeEventSource.made = [];
  const calls: CapturedCall[] = [];
  const windowListeners = new Map<string, Set<() => void>>();
  const documentListeners = new Map<string, Set<() => void>>();
  const docObj = {
    visibilityState: "visible" as DocumentVisibilityState,
    addEventListener(type: string, fn: () => void) {
      const set = documentListeners.get(type) ?? new Set<() => void>();
      set.add(fn);
      documentListeners.set(type, set);
    },
    removeEventListener(type: string, fn: () => void) {
      documentListeners.get(type)?.delete(fn);
    },
  };
  const winObj = {
    localStorage: {
      getItem: (key: string) =>
        key === "ancilla:daemon" && options.token
          ? JSON.stringify({ base: "", token: options.token })
          : null,
      setItem: () => {},
      removeItem: () => {},
    },
    location: { search: "", pathname: "/", hash: "", origin: "http://127.0.0.1:8787", protocol: "http:" },
    history: { replaceState: () => {} },
    addEventListener(type: string, fn: () => void) {
      const set = windowListeners.get(type) ?? new Set<() => void>();
      set.add(fn);
      windowListeners.set(type, set);
    },
    removeEventListener(type: string, fn: () => void) {
      windowListeners.get(type)?.delete(fn);
    },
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

  return {
    calls,
    windowListeners,
    documentListeners,
    docObj,
    emitWindow(type: string) {
      for (const fn of [...(windowListeners.get(type) ?? [])]) fn();
    },
    emitVisibility(state: DocumentVisibilityState) {
      docObj.visibilityState = state;
      for (const fn of [...(documentListeners.get("visibilitychange") ?? [])]) fn();
    },
  };
}

let seq = 0;
async function loadFreshWebClient() {
  seq += 1;
  return (await import(`../src/webClient.js?m4=${seq}`)) as typeof import("../src/webClient.js");
}

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

afterEach(() => {
  mock.restoreAll();
  delete (globalThis as Record<string, unknown>)["document"];
});

describe("webClient M4 compaction, effort, voice auth, and SSE reconnect", () => {
  it("parses compacted, noop, and failed results from POST /api/sessions/:id/compact", async () => {
    let nextPayload: Record<string, unknown> = {
      result: {
        ok: true,
        outcome: "compacted",
        status: "compacted",
        reason: null,
        tokensBefore: 42_000,
        tokensAfter: 8_400,
      },
    };
    setupBrowserWorld({
      onFetch: () =>
        new Response(JSON.stringify(nextPayload), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    const { WebAncillaClient } = await loadFreshWebClient();
    const client = new WebAncillaClient();

    assert.deepEqual(await client.compact("s1"), {
      ok: true,
      outcome: "compacted",
      status: "compacted",
      noop: false,
      reason: null,
      tokensBefore: 42_000,
      tokensAfter: 8_400,
    });

    nextPayload = {
      result: {
        ok: true,
        outcome: "noop",
        status: "noop",
        reason: "Not enough conversation history to compact yet.",
        tokensBefore: 900,
        tokensAfter: 900,
      },
    };
    assert.deepEqual(await client.compact("s1"), {
      ok: true,
      outcome: "noop",
      status: "noop",
      noop: true,
      reason: "Not enough conversation history to compact yet.",
      tokensBefore: 900,
      tokensAfter: 900,
    });

    nextPayload = {
      result: {
        ok: false,
        outcome: "failed",
        status: "failed",
        reason: "Summarizer timed out",
        tokensBefore: 32_000,
        tokensAfter: 32_000,
      },
    };
    assert.deepEqual(await client.compact("s1"), {
      ok: false,
      outcome: "failed",
      status: "failed",
      noop: false,
      reason: "Summarizer timed out",
      tokensBefore: 32_000,
      tokensAfter: 32_000,
    });
  });

  it("serializes explicit null reasoningEffort on setReasoningEffort and sendTurn", async () => {
    const world = setupBrowserWorld();
    const { WebAncillaClient } = await loadFreshWebClient();
    const client = new WebAncillaClient();

    await client.setReasoningEffort("s1", null);
    await client.sendTurn("s1", "hello", { reasoningEffort: null });

    assert.equal(world.calls[0]?.body, JSON.stringify({ reasoningEffort: null }));
    assert.equal(world.calls[1]?.body, JSON.stringify({ sessionId: "s1", text: "hello", reasoningEffort: null }));
  });

  it("exchanges token via prepareVoiceSocket before opening a voice socket", async () => {
    const world = setupBrowserWorld({ token: "tok-voice" });
    const { WebAncillaClient } = await loadFreshWebClient();
    const client = new WebAncillaClient();

    await client.prepareVoiceSocket();
    assert.equal(world.calls.length, 1);
    assert.equal(world.calls[0]?.method, "POST");
    assert.equal(world.calls[0]?.url, "/api/auth");
    assert.equal(world.calls[0]?.body, JSON.stringify({ token: "tok-voice", hmacSession: true }));
  });

  it("reconnects on online and visibilitychange without creating duplicate streams and tears down listeners", async () => {
    const world = setupBrowserWorld();
    const { WebAncillaClient } = await loadFreshWebClient();
    const client = new WebAncillaClient();
    const events: AncillaEvent[] = [];
    const stop = client.subscribe((ev) => events.push(ev));
    await flush();

    assert.equal(FakeEventSource.made.length, 1);
    const first = FakeEventSource.made[0]!;
    assert.equal(world.windowListeners.get("online")?.size, 1);
    assert.equal(world.documentListeners.get("visibilitychange")?.size, 1);

    // Hidden visibility change should not tear down or reconnect.
    world.emitVisibility("hidden");
    await flush();
    assert.equal(FakeEventSource.made.length, 1);

    // Healthy OPEN stream on visible should not tear down.
    world.emitVisibility("visible");
    await flush();
    assert.equal(FakeEventSource.made.length, 1);

    // Simulate stream loss, then trigger online + visibilitychange in quick succession.
    first.fire("error");
    first.readyState = FakeEventSource.CLOSED;
    world.emitWindow("online");
    world.emitVisibility("visible");
    await flush();
    assert.equal(first.closed, true);
    assert.equal(FakeEventSource.made.length, 2, "only one replacement stream opened");

    stop();
    assert.equal(world.windowListeners.get("online")?.size ?? 0, 0);
    assert.equal(world.documentListeners.get("visibilitychange")?.size ?? 0, 0);
  });

  it("stops SSE reconnect loops on HTTP 401 and resumes after setDaemon updates credentials", async () => {
    let authStatus = 401;
    const world = setupBrowserWorld({
      token: "bad-token",
      onFetch: (_method, url) => {
        if (url === "/api/auth") {
          return new Response(JSON.stringify({ error: "Invalid token." }), {
            status: authStatus,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: authStatus === 401 ? 401 : 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const mod = await loadFreshWebClient();
    const client = new mod.WebAncillaClient();
    const events: AncillaEvent[] = [];
    const stop = client.subscribe((ev) => events.push(ev));
    await flush();

    assert.equal(FakeEventSource.made.length, 0, "never opens EventSource after 401 auth handshake");
    assert.deepEqual(events, [{ type: "connection", state: "lost", reason: "unauthorized" }]);

    // Subsequent online/visibility triggers stay blocked while unauthorized.
    world.emitWindow("online");
    world.emitVisibility("visible");
    await flush();
    assert.equal(FakeEventSource.made.length, 0);

    // Updating daemon credentials unblocks and establishes stream.
    authStatus = 200;
    mod.setDaemon({ base: "", token: "good-token" });
    await flush();
    assert.equal(FakeEventSource.made.length, 1);
    stop();
  });

  it("probes /api/env on closed stream error and halts reconnects when server returns 401", async () => {
    let envStatus = 401;
    setupBrowserWorld({
      onFetch: (_method, url) => {
        if (url === "/api/env") {
          return new Response(JSON.stringify({ error: "Missing token." }), {
            status: envStatus,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const mod = await loadFreshWebClient();
    const client = new mod.WebAncillaClient();
    const events: AncillaEvent[] = [];
    const stop = client.subscribe((ev) => events.push(ev));
    await flush();

    assert.equal(FakeEventSource.made.length, 1);
    const stream = FakeEventSource.made[0]!;
    stream.readyState = FakeEventSource.CLOSED;
    stream.fire("error");
    await flush();

    assert.equal(FakeEventSource.made.length, 1, "does not schedule reconnect after 401 probe");
    assert.deepEqual(events, [
      { type: "connection", state: "lost" },
      { type: "connection", state: "lost", reason: "unauthorized" },
    ]);

    envStatus = 200;
    stop();
  });

  it("clears stale lastEventId when hello signals a new instanceId or replayGap", async () => {
    const world = setupBrowserWorld();
    const { WebAncillaClient } = await loadFreshWebClient();
    const client = new WebAncillaClient();
    const events: AncillaEvent[] = [];
    const stop = client.subscribe((ev) => events.push(ev));
    await flush();

    const s1 = FakeEventSource.made[0]!;
    s1.fire("ancilla", { type: "hello", version: "0.38.2", instanceId: "inst-a", replayGap: false });
    s1.fire("ancilla", { type: "sessions-changed" }, "42");

    // Reconnect with same instanceId + replayGap: false keeps lastEventId=42
    s1.readyState = FakeEventSource.CLOSED;
    s1.fire("error");
    await flush();
    world.emitWindow("online");
    await flush();
    const s2 = FakeEventSource.made[1]!;
    assert.ok(s2.url.includes("lastEventId=42"));

    // New server instanceId resets lastEventId so next connect starts clean
    s2.fire("ancilla", { type: "hello", version: "0.38.2", instanceId: "inst-b", replayGap: true });
    s2.readyState = FakeEventSource.CLOSED;
    s2.fire("error");
    await flush();
    world.emitWindow("online");
    await flush();
    const s3 = FakeEventSource.made[2]!;
    assert.equal(s3.url, "/api/events");
    stop();
  });

  it("resubscribing after unsubscribe during an in-flight auth handshake opens one EventSource without wedging", async () => {
    let resolveAuth: ((res: Response) => void) | null = null;
    const authCalls: string[] = [];
    setupBrowserWorld({
      token: "tok-race",
      onFetch: (_method, url, body) => {
        if (url === "/api/auth") {
          authCalls.push(body ?? "");
          return new Promise<Response>((resolve) => {
            resolveAuth = resolve;
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const { WebAncillaClient } = await loadFreshWebClient();
    const client = new WebAncillaClient();
    const firstEvents: AncillaEvent[] = [];
    const secondEvents: AncillaEvent[] = [];

    const stop1 = client.subscribe((ev) => firstEvents.push(ev));
    await Promise.resolve();
    assert.equal(authCalls.length, 1);
    assert.equal(FakeEventSource.made.length, 0);

    stop1();
    const stop2 = client.subscribe((ev) => secondEvents.push(ev));
    await Promise.resolve();
    assert.equal(authCalls.length, 1, "reuses in-flight auth handshake for same credentials");
    assert.equal(FakeEventSource.made.length, 0);

    resolveAuth!(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }));
    await flush();

    assert.equal(FakeEventSource.made.length, 1, "active resubscriber opens exactly one EventSource");
    FakeEventSource.made[0]!.fire("ancilla", { type: "sessions-changed" });
    assert.deepEqual(firstEvents, []);
    assert.deepEqual(secondEvents, [{ type: "sessions-changed" }]);
    stop2();
  });

  it("ignores stale 401 auth handshakes when setDaemon updates credentials mid-flight", async () => {
    let resolveBadAuth: ((res: Response) => void) | null = null;
    let resolveGoodAuth: ((res: Response) => void) | null = null;
    const authTokens: Array<string | null> = [];
    setupBrowserWorld({
      token: "bad-tok",
      onFetch: (_method, url, body) => {
        if (url === "/api/auth") {
          const parsed = JSON.parse(body ?? "{}") as { token?: string | null };
          const token = parsed.token ?? null;
          authTokens.push(token);
          if (token === "bad-tok") {
            return new Promise<Response>((resolve) => {
              resolveBadAuth = resolve;
            });
          }
          return new Promise<Response>((resolve) => {
            resolveGoodAuth = resolve;
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const mod = await loadFreshWebClient();
    const client = new mod.WebAncillaClient();
    const events: AncillaEvent[] = [];

    const stop = client.subscribe((ev) => events.push(ev));
    await Promise.resolve();
    assert.deepEqual(authTokens, ["bad-tok"]);
    assert.equal(FakeEventSource.made.length, 0);

    mod.setDaemon({ base: "", token: "good-tok" });
    await Promise.resolve();
    assert.deepEqual(authTokens, ["bad-tok", "good-tok"]);

    // Stale 401 settles first while good-tok is in flight
    resolveBadAuth!(
      new Response(JSON.stringify({ error: "Invalid token." }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );
    await flush();
    assert.equal(FakeEventSource.made.length, 0);
    assert.deepEqual(events, [], "stale 401 must not emit unauthorized or block new credentials");

    // Good token succeeds and opens EventSource cleanly
    resolveGoodAuth!(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await flush();
    assert.equal(FakeEventSource.made.length, 1);
    assert.deepEqual(events, []);
    stop();
  });

  it("Connect sends hmacSession: true in POST /api/auth", async () => {
    const world = setupBrowserWorld();
    const fs = await import("node:fs");
    const connectSrc = fs.readFileSync(new URL("../../src/Connect.tsx", import.meta.url), "utf8");
    assert.match(connectSrc, /hmacSession:\s*true/);
    assert.ok(world.calls.length === 0);
  });

  it("handles online vs visibilitychange cleanly while EventSource is in CONNECTING (readyState === 0)", async () => {
    const world = setupBrowserWorld({
      onFetch: () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }),
    });

    const { WebAncillaClient } = await loadFreshWebClient();
    const client = new WebAncillaClient();
    const stop = client.subscribe(() => {});
    await flush();

    assert.equal(FakeEventSource.made.length, 1);
    const firstStream = FakeEventSource.made[0]!;
    // Simulate still-connecting EventSource (readyState === CONNECTING = 0)
    firstStream.readyState = FakeEventSource.CONNECTING;

    // visibilitychange when visible and readyState === CONNECTING (not CLOSED) must NOT tear down the connecting stream
    world.emitVisibility("visible");
    await flush();
    assert.equal(firstStream.closed, false);
    assert.equal(FakeEventSource.made.length, 1);

    // online while readyState !== OPEN (CONNECTING = 0) tears down stale connecting stream and establishes a fresh one
    world.emitWindow("online");
    await flush();
    assert.equal(firstStream.closed, true);
    assert.equal(FakeEventSource.made.length, 2);

    stop();
  });
});
