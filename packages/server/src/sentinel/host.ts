import type { AssistantReply, AssistantRequest } from "../assistant/routes.js";
import { ConflictError, ValidationError } from "../errors.js";
import { RemoteGone, RemoteSentinel, type DesktopEvent } from "./attach.js";
import { InstanceLock, type LockInfo } from "./lock.js";
import type { Registrar, RegistrarStatus } from "./registrar.js";
import { failure, handleSentinel } from "./routes.js";
import { savedSettings, watchWanted, type SentinelService } from "./service.js";

/**
 * Which process runs the Sentinel, seen from the app's server. Only one may (the lock): the server's own, which dies with the
 * window, or the standalone one that the person asked, in Settings, to keep running in the background. The host takes the lock
 * and runs the Sentinel in this process when nobody else has it, and otherwise attaches to the standalone one and passes the
 * requests on. It is also what the Settings switch "keep running when the window is closed" talks to: turning it on registers the
 * start at sign-in, hands the Sentinel over and attaches; turning it off does the opposite.
 */

const PREFIX = "/api/assistant/desktop";

export interface HostDeps {
  /** The Sentinel's folder, or null when the data folder is in memory: then the Sentinel stays in this process and there is no lock. */
  dir: string | null;
  makeService: () => SentinelService;
  emit: (event: DesktopEvent) => void;
  log: (line: string) => void;
  /** How the standalone Sentinel is registered; null where it cannot be (not Windows, or not the installed app). */
  registrar?: Registrar | null;
  /** Why the standalone Sentinel cannot be offered, in a sentence; null when it can. */
  unavailable?: string | null;
  /** The platform this host answers for: the process's own, unless a test says otherwise. */
  platform?: NodeJS.Platform;
  /** A test replaces these. */
  makeLock?: () => InstanceLock;
  connect?: typeof RemoteSentinel.connect;
  /** How long turning the switch on waits for the standalone Sentinel to take over, and how often it looks. */
  waitMs?: number;
  pollMs?: number;
}

export interface StandaloneView {
  available: boolean;
  /** Why not, or null. */
  reason: string | null;
  registered: boolean;
  via: RegistrarStatus["via"];
  /** Registered for another install than this one: turning the switch on again fixes it. */
  stale: boolean;
  /** Who is running the Sentinel right now. */
  owner: "this-app" | "standalone" | "other" | "nobody";
  note: string | null;
}

type Owner = { kind: "local"; service: SentinelService } | { kind: "remote"; remote: RemoteSentinel } | { kind: "held"; holder: LockInfo | null };

const NOT_AVAILABLE = "The Sentinel can be kept running in the background from the installed Ancilla app on Windows only.";

export class SentinelHost {
  private local: SentinelService | null = null;
  private lock: InstanceLock | null = null;
  private stopKeeping: (() => void) | null = null;
  private remote: RemoteSentinel | null = null;
  private pending: Promise<Owner> | null = null;
  private note: string | null = null;

  constructor(private readonly deps: HostDeps) {}

  /** At server start: takes the Sentinel over, or attaches to the standalone one, when Watch was left on. */
  async start(): Promise<void> {
    if (this.deps.dir !== null && watchWanted(this.deps.dir)) await this.owner();
  }

  close(): void {
    this.dropRemote();
    this.releaseLocal();
  }

  /** The Sentinel's requests, from whichever process runs it. */
  async handle(req: AssistantRequest): Promise<AssistantReply> {
    try {
      if (req.path === `${PREFIX}/standalone`) return await this.standaloneRoute(req);
      // What was saved can be read without starting anything. Any other request makes this process take the lock and open the history,
      // so a screen that only looks (the app at boot, Settings) asks this first and goes on only when Desktop mode is on.
      if (req.method === "GET" && req.path === `${PREFIX}/settings` && !this.local && !this.remote) {
        return { status: 200, body: { settings: savedSettings(this.deps.dir), supported: (this.deps.platform ?? process.platform) === "win32" } };
      }
      let owner = await this.owner();
      if (owner.kind === "remote") {
        try {
          return await owner.remote.request(req);
        } catch (error) {
          if (!(error instanceof RemoteGone)) throw error;
          // It stopped, or it is restarting: look again, once (this app may take the Sentinel over, or find the new process).
          this.dropRemote();
          owner = await this.owner();
        }
      }
      if (owner.kind === "local") return await handleSentinel(owner.service, req);
      if (owner.kind === "remote") {
        try {
          return await owner.remote.request(req);
        } catch (error) {
          if (!(error instanceof RemoteGone)) throw error;
          this.dropRemote();
        }
        return { status: 503, body: { error: "The Sentinel that keeps running in the background is not answering. Try again in a moment.", kind: "unavailable" } };
      }
      const who = owner.holder ? ` (process ${owner.holder.pid})` : "";
      return { status: 409, body: { error: `The Sentinel is running in another Ancilla process${who}. Close that one, or use Ancilla there.`, kind: "conflict" } };
    } catch (error) {
      return failure(error);
    }
  }

  // --------------------------------------------------------------------------------------------------------------- ownership

  private owner(): Promise<Owner> {
    if (this.remote) return Promise.resolve({ kind: "remote", remote: this.remote });
    if (this.local) return Promise.resolve({ kind: "local", service: this.local });
    this.pending ??= this.resolve().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  private async resolve(): Promise<Owner> {
    const dir = this.deps.dir;
    if (dir === null) {
      this.local = this.deps.makeService();
      return { kind: "local", service: this.local };
    }
    const lock = this.deps.makeLock?.() ?? new InstanceLock({ dir, mode: "server" });
    const got = lock.tryAcquire();
    if (got.ok) {
      try {
        const service = this.deps.makeService();
        if (watchWanted(dir)) service.start();
        this.local = service;
        this.lock = lock;
        this.stopKeeping = lock.keep(() => this.lockLost());
        return { kind: "local", service };
      } catch (error) {
        lock.release();
        throw error;
      }
    }
    if (got.holder?.mode === "standalone") {
      const remote = await (this.deps.connect ?? RemoteSentinel.connect)({ dir, holder: got.holder, emit: this.deps.emit, log: this.deps.log });
      if (remote) {
        this.remote = remote;
        return { kind: "remote", remote };
      }
    }
    return { kind: "held", holder: got.holder };
  }

  /** The lock was taken over while this process was suspended: stop acting at once; the next request looks again. */
  private lockLost(): void {
    this.deps.log("sentinel: another process took the Sentinel over, so this one stops");
    this.releaseLocal();
  }

  private releaseLocal(): void {
    this.stopKeeping?.();
    this.stopKeeping = null;
    const service = this.local;
    this.local = null;
    try {
      service?.close();
    } catch (error) {
      this.deps.log(`sentinel: closing the Sentinel failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.lock?.release();
    this.lock = null;
  }

  private dropRemote(): void {
    this.remote?.close();
    this.remote = null;
  }

  /** Who holds the lock right now, without taking it. */
  private peek(): LockInfo | null {
    const dir = this.deps.dir;
    if (dir === null) return null;
    return (this.lock ?? this.deps.makeLock?.() ?? new InstanceLock({ dir, mode: "server" })).holder();
  }

  // ------------------------------------------------------------------------------------------- "keep running when the window is closed"

  private available(): { registrar: Registrar; dir: string } | string {
    const { registrar, dir, unavailable } = this.deps;
    if (!registrar || dir === null) return unavailable ?? NOT_AVAILABLE;
    return unavailable ?? { registrar, dir };
  }

  async view(): Promise<StandaloneView> {
    const can = this.available();
    const status: RegistrarStatus = typeof can === "string" ? { registered: false, via: null, stale: false } : await can.registrar.status();
    const holder = this.peek();
    const owner: StandaloneView["owner"] = this.remote ? "standalone" : this.local ? "this-app" : holder ? (holder.mode === "standalone" ? "standalone" : "other") : "nobody";
    return { available: typeof can !== "string", reason: typeof can === "string" ? can : null, registered: status.registered, via: status.via, stale: status.stale, owner, note: this.note };
  }

  private async standaloneRoute(req: AssistantRequest): Promise<AssistantReply> {
    if (req.method === "GET") return { status: 200, body: { standalone: await this.view() } };
    if (req.method !== "POST") return { status: 404, body: { error: "Nothing is here.", kind: "not_found" } };
    const enable = (await req.body())["enable"];
    if (typeof enable !== "boolean") throw new ValidationError("enable", "say whether to turn it on or off (enable: true or false)");
    return { status: 200, body: { standalone: enable ? await this.enable() : await this.disable() } };
  }

  /** Looks until the standalone Sentinel holds the lock and answers, or `waitMs` has passed. */
  private async attachWhenReady(): Promise<RemoteSentinel | null> {
    const dir = this.deps.dir;
    if (dir === null) return null;
    const until = Date.now() + (this.deps.waitMs ?? 20_000);
    for (;;) {
      const holder = this.peek();
      if (holder?.mode === "standalone" && holder.port !== null) {
        const remote = await (this.deps.connect ?? RemoteSentinel.connect)({ dir, holder, emit: this.deps.emit, log: this.deps.log });
        if (remote) return remote;
      }
      if (Date.now() >= until) return null;
      await new Promise((resolve) => setTimeout(resolve, this.deps.pollMs ?? 500));
    }
  }

  /** Registers the start at sign-in (the person clicked the switch), hands the Sentinel over to the standalone process and attaches to it. */
  private async enable(): Promise<StandaloneView> {
    const can = this.available();
    if (typeof can === "string") throw new ConflictError(can);
    const installed = await can.registrar.install();
    this.note = installed.note;
    if (this.remote) return this.view();
    // This app lets go of the Sentinel so that the standalone one can take it.
    this.releaseLocal();
    try {
      await can.registrar.start();
    } catch (error) {
      await this.reclaim();
      throw error;
    }
    const remote = await this.attachWhenReady();
    if (!remote) {
      await this.reclaim();
      throw new ConflictError("The start at sign-in is registered, but the background Sentinel did not start in time. The app keeps running the Sentinel itself until it does.");
    }
    this.remote = remote;
    return this.view();
  }

  /** Turns it off: the standalone Sentinel stops, the registration goes, and the app runs the Sentinel itself again. */
  private async disable(): Promise<StandaloneView> {
    const can = this.available();
    if (typeof can === "string") throw new ConflictError(can);
    let remote = this.remote;
    const dir = this.deps.dir;
    if (!remote && dir !== null) {
      const holder = this.peek();
      if (holder?.mode === "standalone") remote = await (this.deps.connect ?? RemoteSentinel.connect)({ dir, holder, emit: this.deps.emit, log: this.deps.log });
    }
    if (remote) {
      await remote.stop();
      remote.close();
      this.remote = null;
      const until = Date.now() + 10_000;
      while (this.peek() !== null && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, this.deps.pollMs ?? 200));
    }
    await can.registrar.remove();
    this.note = null;
    await this.reclaim();
    return this.view();
  }

  /** Takes the Sentinel back into this process, if nobody else runs it. */
  private async reclaim(): Promise<void> {
    try {
      await this.owner();
    } catch (error) {
      this.deps.log(`sentinel: this app could not take the Sentinel back: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
