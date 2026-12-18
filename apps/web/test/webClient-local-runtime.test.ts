import { describe, it } from "node:test";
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
  const globals = globalThis as Record<string, unknown>;
  globals["window"] = {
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
  globals["document"] = {
    visibilityState: "visible" as DocumentVisibilityState,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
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
  return (await import(`../src/webClient.js?localrt=${seq}`)) as typeof import("../src/webClient.js");
}

const flush = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

describe("webClient local runtime methods, readiness catalog, and SSE forwarding", () => {
  it("calls local-runtime status, load, and unload endpoints with expected query and JSON bodies", async () => {
    const env = setupBrowserWorld({
      onFetch: async (_method, url) => {
        if (url.includes("/api/local-runtime/status")) {
          return new Response(
            JSON.stringify({
              enabled: true,
              hfCacheDir: "/tmp/hf",
              hardware: { platform: "linux", arch: "x64", hostname: "box", cpuCount: 8, totalMemoryMiB: 32768, freeMemoryMiB: 24000, gpus: [] },
              llamaBinary: { available: true, path: "/usr/bin/llama-server", source: "managed", channel: "stable", accelerator: "cuda", devices: [] },
              pythonRuntime: { available: false, path: null, source: "none" },
              config: { enabled: true, channel: "stable", idleUnloadSeconds: 600, keepKvOnUnload: true, cohostPolicy: "auto" },
              models: [],
              instances: [],
              queueDepth: 1,
              updatedAt: 1000,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true, unloaded: 1 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const { WebAncillaClient, setDaemon } = await loadFreshWebClient();
    setDaemon({ base: "", token: "tok" });
    const client = new WebAncillaClient();

    const status = await client.getLocalRuntimeStatus({ refresh: true });
    assert.equal(status.queueDepth, 1);

    await client.loadLocalModel({ model: "qwen4", gpuIds: [0, 1], contextLength: 32768 });
    await client.unloadLocalModel({ model: "qwen4" });

    assert.equal(env.calls[0]?.method, "GET");
    assert.equal(env.calls[0]?.url, "/api/local-runtime/status?refresh=1");
    assert.equal(env.calls[1]?.method, "POST");
    assert.equal(env.calls[1]?.url, "/api/local-runtime/load");
    assert.deepEqual(JSON.parse(env.calls[1]?.body ?? "{}"), {
      model: "qwen4",
      gpuIds: [0, 1],
      contextLength: 32768,
    });
    assert.equal(env.calls[2]?.method, "POST");
    assert.equal(env.calls[2]?.url, "/api/local-runtime/unload");
    assert.deepEqual(JSON.parse(env.calls[2]?.body ?? "{}"), { model: "qwen4" });
  });

  it("preserves model readiness metadata in listModelCatalog and forwards local-runtime-changed SSE events", async () => {
    setupBrowserWorld({
      onFetch: async (_method, url) => {
        if (url.startsWith("/api/models")) {
          return new Response(
            JSON.stringify({
              source: "providerCatalog",
              models: [
                {
                  modelId: "qwen4",
                  displayLabel: "Qwen 4",
                  ready: true,
                  resident: true,
                  residentGpus: [0],
                  activeRequests: 1,
                  loading: false,
                  queueDepth: 0,
                  effectiveContextLength: 32768,
                  estimatedVramMiB: 16384,
                  peerHostname: "tower",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const { WebAncillaClient, setDaemon } = await loadFreshWebClient();
    setDaemon({ base: "", token: "tok" });
    const client = new WebAncillaClient();

    const catalog = await client.listModelCatalog(undefined, "api-mesh-tower", "api");
    assert.equal(catalog.models[0]?.ready, true);
    assert.equal(catalog.models[0]?.resident, true);
    assert.deepEqual(catalog.models[0]?.residentGpus, [0]);
    assert.equal(catalog.models[0]?.activeRequests, 1);
    assert.equal(catalog.models[0]?.effectiveContextLength, 32768);
    assert.equal(catalog.models[0]?.estimatedVramMiB, 16384);
    assert.equal(catalog.models[0]?.peerHostname, "tower");

    const seen: AncillaEvent[] = [];
    const unsub = client.subscribe((ev) => seen.push(ev));
    await flush();
    const es = FakeEventSource.made[0];
    assert.ok(es, "should open EventSource");
    es.fire("ancilla", { type: "local-runtime-changed", fleetInvalidated: true, status: { queueDepth: 0 } }, "ev-1");
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0], {
      type: "local-runtime-changed",
      fleetInvalidated: true,
      status: { queueDepth: 0 },
    });
    unsub();
  });
});
