import { AttachServer, ensureToken, EventHub, type DesktopEvent } from "./attach.js";
import { PowerShellCollector } from "./collector.js";
import { BEAT_MS, InstanceLock } from "./lock.js";
import { SentinelService } from "./service.js";

/**
 * The Sentinel as a process of its own, started at sign-in by the scheduled task the person switched on in Settings. It is the
 * same service the app runs inside its window, so that the Wi-Fi order goes on while the window is closed. Only one Sentinel may
 * run at a time (the lock): a standalone process that finds the app's Sentinel running waits, and takes over the moment the app
 * lets go, which is how the order carries on after the window closes. While it runs it answers the app on the loopback address.
 *
 * This file and what it imports run on node's built-in modules only (the test `sentinel-standalone-imports` keeps it so): the
 * process is started with the node that ships with Ancilla, from one bundled file, with no node_modules beside it.
 */

export interface StandaloneOptions {
  dir: string;
  log?: (line: string) => void;
  /** How often a waiting process looks at the lock. */
  standbyMs?: number;
  beatMs?: number;
  /** The lock, the service and the clock can be replaced by a test. */
  lock?: InstanceLock;
  makeService?: (emit: (event: DesktopEvent) => void) => SentinelService;
}

export type StandaloneState = "stopped" | "standby" | "running";

export class StandaloneSentinel {
  private readonly lock: InstanceLock;
  private readonly hub = new EventHub();
  private readonly log: (line: string) => void;
  private service: SentinelService | null = null;
  private server: AttachServer | null = null;
  private stopKeeping: (() => void) | null = null;
  private timer: NodeJS.Timeout | null = null;
  private wanted = false;
  /** Called when the app asks this process to stop. */
  onStopRequested: (() => void) | null = null;

  constructor(private readonly options: StandaloneOptions) {
    this.log = options.log ?? (() => undefined);
    this.lock = options.lock ?? new InstanceLock({ dir: options.dir, mode: "standalone" });
  }

  state(): StandaloneState {
    return !this.wanted ? "stopped" : this.service ? "running" : "standby";
  }

  async start(): Promise<void> {
    this.wanted = true;
    await this.attempt();
  }

  async stop(): Promise<void> {
    this.wanted = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.teardown();
  }

  private makeService(): SentinelService {
    if (this.options.makeService) return this.options.makeService((event) => this.hub.emit(event));
    const dir = this.options.dir;
    return new SentinelService({
      dir,
      collector: new PowerShellCollector({ dir, log: this.log }),
      emit: (event) => this.hub.emit(event),
      log: this.log,
    });
  }

  /** Takes the lock and starts the Sentinel, or waits and tries again. */
  private async attempt(): Promise<void> {
    if (!this.wanted || this.service) return;
    try {
      const got = this.lock.tryAcquire();
      if (!got.ok) {
        this.again();
        return;
      }
      const service = this.makeService();
      this.service = service;
      service.start();
      const server = new AttachServer({ service, token: ensureToken(this.options.dir), hub: this.hub, onStop: () => this.onStopRequested?.() });
      this.server = server;
      this.lock.setPort(await server.listen());
      this.stopKeeping = this.lock.keep(() => void this.lost(), this.options.beatMs ?? BEAT_MS);
      this.log("sentinel: the standalone Sentinel is running");
    } catch (error) {
      this.log(`sentinel: the standalone Sentinel could not start: ${error instanceof Error ? error.message : String(error)}`);
      await this.teardown();
      this.again();
    }
  }

  private again(): void {
    if (!this.wanted) return;
    this.timer = setTimeout(() => void this.attempt(), this.options.standbyMs ?? 3_000);
  }

  /** Another process took the lock over (this one was suspended for long): stop acting at once and wait. */
  private async lost(): Promise<void> {
    this.log("sentinel: the lock was taken over, so this process stops watching and waits");
    await this.teardown();
    this.again();
  }

  private async teardown(): Promise<void> {
    this.stopKeeping?.();
    this.stopKeeping = null;
    const server = this.server;
    this.server = null;
    const service = this.service;
    this.service = null;
    try {
      service?.close();
    } catch (error) {
      this.log(`sentinel: closing the Sentinel failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    await server?.close();
    this.lock.release();
  }
}
