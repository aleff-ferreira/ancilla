import type { AssistantReply, AssistantRequest } from "../assistant/routes.js";
import { InstanceLock, type LockInfo } from "./lock.js";
import { failure, handleSentinel } from "./routes.js";
import { savedSettings, watchWanted, type SentinelService } from "./service.js";

const PREFIX = "/api/assistant/desktop";

interface HostDeps {
  dir: string | null;
  makeService: () => SentinelService;
  log: (line: string) => void;
}

export class SentinelHost {
  private local: SentinelService | null = null;
  private lock: InstanceLock | null = null;
  private stopKeeping: (() => void) | null = null;

  constructor(private readonly deps: HostDeps) {}

  async start(): Promise<void> {
    if (this.deps.dir !== null && watchWanted(this.deps.dir)) this.acquire();
  }

  close(): void {
    this.releaseLocal();
  }

  async handle(req: AssistantRequest): Promise<AssistantReply> {
    try {
      if (req.path === `${PREFIX}/standalone`) {
        return { status: 410, body: { error: "The Sentinel runs only while Ancilla is open.", kind: "unavailable" } };
      }
      if (req.method === "GET" && req.path === `${PREFIX}/settings` && !this.local) {
        return { status: 200, body: { settings: savedSettings(this.deps.dir), supported: process.platform === "win32" } };
      }
      const holder = this.acquire();
      if (this.local) return await handleSentinel(this.local, req);
      const who = holder ? ` (process ${holder.pid})` : "";
      return { status: 409, body: { error: `The Sentinel is running in another Ancilla process${who}. Close that one, or use Ancilla there.`, kind: "conflict" } };
    } catch (error) {
      return failure(error);
    }
  }

  private acquire(): LockInfo | null {
    if (this.local) return null;
    const dir = this.deps.dir;
    if (dir === null) {
      this.local = this.deps.makeService();
      return null;
    }
    const lock = new InstanceLock({ dir, mode: "server" });
    const result = lock.tryAcquire();
    if (!result.ok) return result.holder;
    try {
      this.local = this.deps.makeService();
      this.lock = lock;
      if (watchWanted(dir)) this.local.start();
      this.stopKeeping = lock.keep(() => this.releaseLocal());
    } catch (error) {
      this.releaseLocal();
      lock.release();
      throw error;
    }
    return null;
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
}
