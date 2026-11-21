import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DesktopEvent } from "../src/sentinel/attach.js";
import type { Collector, CollectorHooks } from "../src/sentinel/collector.js";
import type { LockInfo } from "../src/sentinel/lock.js";
import { SentinelService } from "../src/sentinel/service.js";
import type { CollectorStatus } from "../src/sentinel/types.js";
import { HEALTHY } from "./sentinel-order-fixtures.js";

/** What the standalone, attach and host tests share: a Sentinel that watches nothing, request builders, a poller, folders that are removed. */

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
export function quietService(dir: string | null, emit: (event: DesktopEvent) => void = () => undefined, collector: Quiet = new Quiet()): SentinelService {
  return new SentinelService({
    dir,
    collector,
    platform: "win32",
    emit: (event) => emit(event),
    runner: { run: () => Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false, ms: 0 }) },
    probe: { check: () => Promise.resolve(HEALTHY) },
    reach: { check: () => Promise.resolve("connected") },
  });
}

export async function until(what: string, check: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 15));
  }
  assert.fail(`timed out waiting for ${what}`);
}

export const get = (path = PATH) => ({ method: "GET", path, query: new URLSearchParams(), body: async () => ({}) });
export const send = (method: string, path: string, body: Record<string, unknown>) => ({ method, path, query: new URLSearchParams(), body: async () => body });
export const holderOf = (port: number, pid = process.pid): LockInfo => ({ pid, mode: "standalone", nonce: "n", startedAt: 0, beatAt: 0, port });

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
