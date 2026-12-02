import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Collector, CollectorHooks } from "../src/sentinel/collector.js";
import { SentinelService } from "../src/sentinel/service.js";
import type { CollectorStatus } from "../src/sentinel/types.js";
import { HEALTHY } from "./sentinel-order-fixtures.js";


export const PATH = "/api/assistant/desktop";

export class Quiet implements Collector {
  hooks: CollectorHooks | null = null;
  start(hooks: CollectorHooks): void {
    this.hooks = hooks;
  }
  stop(): void {
    this.hooks = null;
  }
  status(): CollectorStatus {
    return { state: this.hooks ? "running" : "off", since: null, restarts: 0, lastError: null, sources: {} };
  }
}

/** A Sentinel on a fake Windows whose collector reports nothing and whose order has no network to touch. */
export function quietService(dir: string | null, collector: Quiet = new Quiet()): SentinelService {
  return new SentinelService({
    dir,
    collector,
    platform: "win32",
    runner: { run: () => Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false, ms: 0 }) },
    probe: { check: () => Promise.resolve(HEALTHY) },
    reach: { check: () => Promise.resolve("connected") },
  });
}

export const get = (path = PATH) => ({ method: "GET", path, query: new URLSearchParams(), body: async () => ({}) });
export const send = (method: string, path: string, body: Record<string, unknown>) => ({ method, path, query: new URLSearchParams(), body: async () => body });

/** Makes folders under the system's temp folder and returns them with the function that removes them all. */
export function folders(prefix: string): { temp: () => string; clean: () => void } {
  const made: string[] = [];
  return {
    temp: () => {
      const folder = mkdtempSync(join(tmpdir(), prefix));
      made.push(folder);
      return folder;
    },
    clean: () => {
      for (const folder of made) rmSync(folder, { recursive: true, force: true });
    },
  };
}
