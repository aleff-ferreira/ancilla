import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { AssistantReply, AssistantRequest } from "../assistant/routes.js";
import { ValidationError } from "../errors.js";
import type { LockInfo } from "./lock.js";
import { handleSentinel, isSentinelPath } from "./routes.js";
import type { SentinelService } from "./service.js";

/**
 * How the app talks to the standalone Sentinel: HTTP on this machine's loopback address, on a port the standalone process chose
 * (it is in the lock file), with a token that only the person's own account can read (a file in the Sentinel's folder, inside
 * the user's profile). The standalone answers the same requests the in-process Sentinel does, plus a stream of "something
 * changed" events and a request to stop. Every request must carry the token and a Host header naming the loopback address and
 * the port, which also refuses a web page that tricks the browser into talking to it by a name that points at 127.0.0.1.
 */

/** Bumped when the requests or the events change in a way an older app could not follow. */
export const ATTACH_PROTOCOL = 1;
export const TOKEN_FILE = "attach.token";
const BODY_MAX = 1_000_000;
const CALL_TIMEOUT_MS = 10_000;

export interface DesktopEvent {
  type: "desktop";
  reason: string;
  id?: string;
}

export class EventHub {
  private readonly listeners = new Set<(event: DesktopEvent) => void>();

  emit(event: DesktopEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        /* a listener that fails does not stop the others */
      }
    }
  }

  subscribe(listener: (event: DesktopEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export function readToken(dir: string): string | null {
  try {
    const text = readFileSync(join(dir, TOKEN_FILE), "utf8").trim();
    return /^[0-9a-f]{64}$/.test(text) ? text : null;
  } catch {
    return null;
  }
}

/** The token on file, or a new one. The file is the person's own; nobody else reads it. */
export function ensureToken(dir: string): string {
  const known = readToken(dir);
  if (known) return known;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString("hex");
  writeFileSync(join(dir, TOKEN_FILE), token, { mode: 0o600 });
  return token;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const piece = chunk as Buffer;
    size += piece.length;
    if (size > BODY_MAX) throw new ValidationError("body", "That request is too large.");
    chunks.push(piece);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ValidationError("body", "The body is not valid JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new ValidationError("body", "The body must be a JSON object.");
  return parsed as Record<string, unknown>;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

export interface AttachServerOptions {
  service: SentinelService;
  token: string;
  hub: EventHub;
  /** The app asked the standalone Sentinel to stop. */
  onStop: () => void;
}

export class AttachServer {
  private server: Server | null = null;
  private port = 0;

  constructor(private readonly options: AttachServerOptions) {}

  /** Starts listening on a free port of the loopback address; resolves with the port. */
  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => void this.handle(req, res));
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        this.server = server;
        this.port = (server.address() as AddressInfo).port;
        resolve(this.port);
      });
    });
  }

  close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return Promise.resolve();
    return new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private authorized(req: IncomingMessage): boolean {
    const header = req.headers.authorization ?? "";
    const given = header.startsWith("Bearer ") ? header.slice(7) : "";
    // Both sides are hashed so that the comparison is over equal lengths and takes the same time whatever was sent.
    return timingSafeEqual(createHash("sha256").update(given).digest(), createHash("sha256").update(this.options.token).digest());
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const host = String(req.headers.host ?? "");
      if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) return send(res, 403, { error: "This address is not allowed." });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      // The one request that needs no token: it says only that a Sentinel is here, which process it is and which protocol it speaks.
      if (req.method === "GET" && url.pathname === "/ping") return send(res, 200, { kind: "ancilla-sentinel", protocol: ATTACH_PROTOCOL, pid: process.pid });
      if (!this.authorized(req)) return send(res, 401, { error: "A token is needed." });
      if (req.method === "GET" && url.pathname === "/events") return this.stream(req, res);
      if (req.method === "POST" && url.pathname === "/stop") {
        send(res, 202, { stopping: true });
        setImmediate(() => this.options.onStop());
        return;
      }
      if (isSentinelPath(url.pathname)) {
        const request: AssistantRequest = { method: req.method ?? "GET", path: url.pathname, query: url.searchParams, body: () => readJson(req) };
        const reply = await handleSentinel(this.options.service, request);
        return send(res, reply.status, reply.body);
      }
      send(res, 404, { error: "Nothing is here." });
    } catch {
      // What went wrong stays in the Sentinel's own log; a request is not told.
      if (!res.headersSent) send(res, 500, { error: "The Sentinel could not handle that request." });
      else res.end();
    }
  }

  private stream(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    res.write(": connected\n\n");
    const off = this.options.hub.subscribe((event) => res.write(`data: ${JSON.stringify(event)}\n\n`));
    const beat = setInterval(() => res.write(": keep-alive\n\n"), 20_000);
    beat.unref();
    req.on("close", () => {
      off();
      clearInterval(beat);
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------------- client

/** The standalone Sentinel did not answer: it stopped, or it is restarting. */
export class RemoteGone extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteGone";
  }
}

export interface RemoteOptions {
  dir: string;
  holder: LockInfo;
  emit: (event: DesktopEvent) => void;
  log: (line: string) => void;
  fetch?: typeof fetch;
}

export class RemoteSentinel {
  private readonly abort = new AbortController();
  private closed = false;
  private readonly doFetch: typeof fetch;

  private constructor(
    private readonly base: string,
    private readonly token: string,
    private readonly options: RemoteOptions,
  ) {
    this.doFetch = options.fetch ?? fetch;
  }

  /** Attaches to the standalone Sentinel the lock names, or returns null when it cannot be reached or is not the one the lock says. */
  static async connect(options: RemoteOptions): Promise<RemoteSentinel | null> {
    const { holder } = options;
    if (holder.mode !== "standalone" || holder.port === null) return null;
    const token = readToken(options.dir);
    if (!token) return null;
    const remote = new RemoteSentinel(`http://127.0.0.1:${holder.port}`, token, options);
    try {
      const res = await remote.call("/ping", { headers: {} });
      const info = (await res.json()) as { kind?: unknown; protocol?: unknown; pid?: unknown };
      if (info.kind !== "ancilla-sentinel" || info.pid !== holder.pid) return null;
      if (info.protocol !== ATTACH_PROTOCOL) {
        options.log(`sentinel: the background Sentinel speaks protocol ${String(info.protocol)}, this app speaks ${ATTACH_PROTOCOL}: restart it from Settings`);
        return null;
      }
    } catch {
      return null;
    }
    remote.follow();
    return remote;
  }

  private call(path: string, init: Omit<RequestInit, "headers"> & { headers?: Record<string, string> }): Promise<Response> {
    return this.doFetch(`${this.base}${path}`, { ...init, headers: { authorization: `Bearer ${this.token}`, ...init.headers }, signal: init.signal ?? AbortSignal.timeout(CALL_TIMEOUT_MS) });
  }

  /** Sends a request to the standalone Sentinel and returns its reply. */
  async request(req: AssistantRequest): Promise<AssistantReply> {
    const body = req.method === "GET" || req.method === "DELETE" ? undefined : JSON.stringify(await req.body());
    const query = req.query.toString();
    let res: Response;
    try {
      res = await this.call(`${req.path}${query === "" ? "" : `?${query}`}`, { method: req.method, ...(body === undefined ? {} : { body, headers: { "content-type": "application/json" } }) });
    } catch (error) {
      throw new RemoteGone(error instanceof Error ? error.message : String(error));
    }
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      /* a reply with no body */
    }
    if (res.status === 401 || res.status === 403) return { status: 502, body: { error: "The Sentinel that keeps running in the background did not accept this app's token.", kind: "unavailable" } };
    return { status: res.status, body: parsed };
  }

  /** Asks the standalone Sentinel to stop. */
  async stop(): Promise<void> {
    try {
      await this.call("/stop", { method: "POST" });
    } catch {
      /* it is gone already */
    }
  }

  /** Lets go of the attachment; the standalone Sentinel keeps running. */
  close(): void {
    this.closed = true;
    this.abort.abort();
  }

  /** Relays the standalone Sentinel's change events to the app's own, and starts again after a break. */
  private follow(): void {
    void (async () => {
      let failures = 0;
      while (!this.closed) {
        try {
          const res = await this.call("/events", { signal: this.abort.signal });
          if (!res.ok || !res.body) throw new Error(`status ${res.status}`);
          failures = 0;
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
              const block = buffer.slice(0, end);
              buffer = buffer.slice(end + 2);
              for (const line of block.split("\n")) if (line.startsWith("data: ")) this.relay(line.slice(6));
            }
          }
        } catch {
          failures++;
        }
        if (this.closed || failures >= 5) return;
        await new Promise((resolve) => setTimeout(resolve, 2_000).unref());
      }
    })();
  }

  private relay(text: string): void {
    try {
      const event = JSON.parse(text) as Partial<DesktopEvent>;
      if (event.type === "desktop" && typeof event.reason === "string") this.options.emit({ type: "desktop", reason: event.reason, ...(typeof event.id === "string" ? { id: event.id } : {}) });
    } catch {
      /* a line that is not an event */
    }
  }
}
