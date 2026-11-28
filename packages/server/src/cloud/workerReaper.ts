import { maskArgs, type AuditLog } from "../connectors/audit.js";
import {
  isProtectedInstanceName,
  type GcePolicyStore,
  type GceWorkerLease,
  type GceWorkerLeaseStore,
} from "../connectors/gcePolicy.js";

/**
 * Independent expiration reaper for managed Google Compute Engine worker VMs.
 *
 * Runs completely independently of LLM sessions (both on an in-process timer and via
 * standalone OS timer `scripts/cloud/reap-expired-workers.mjs`), re-verifying protected-host
 * and worker-prefix invariants before invoking deletion so an expired ephemeral worker is
 * always cleaned up without ever endangering Ancilla Cloud's primary VM.
 */

export interface GceInstanceDeleter {
  (target: { project: string; zone: string; name: string }, signal: AbortSignal): Promise<{ ok: boolean; detail: string }>;
}

export interface ReapEntry {
  leaseId: string;
  project: string;
  zone: string;
  name: string;
  action: "reaped" | "dry_run" | "skipped_protected" | "skipped_prefix" | "failed";
  detail: string;
}

export interface ReapReport {
  at: number;
  dryRun: boolean;
  checked: number;
  reaped: number;
  failed: number;
  skipped: number;
  entries: ReapEntry[];
}

export interface WorkerReaperDeps {
  policyStore: GcePolicyStore;
  leaseStore: GceWorkerLeaseStore;
  deleter: GceInstanceDeleter;
  audit?: AuditLog;
  now?: () => number;
  log?: (line: string) => void;
}

export class GceWorkerReaper {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(private readonly deps: WorkerReaperDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  async sweep(opts: { dryRun?: boolean; signal?: AbortSignal } = {}): Promise<ReapReport> {
    const dryRun = opts.dryRun === true;
    const at = this.now();
    this.deps.leaseStore.reload();
    const policy = this.deps.policyStore.get();
    const expired = this.deps.leaseStore.expired(at);
    const entries: ReapEntry[] = [];
    let reaped = 0;
    let failed = 0;
    let skipped = 0;

    for (const lease of expired) {
      const entry = await this.reapOne(lease, policy, dryRun, opts.signal ?? AbortSignal.timeout(30_000));
      entries.push(entry);
      if (entry.action === "reaped") reaped += 1;
      else if (entry.action === "failed") failed += 1;
      else if (entry.action === "skipped_protected" || entry.action === "skipped_prefix") skipped += 1;
    }

    return { at, dryRun, checked: expired.length, reaped, failed, skipped, entries };
  }

  private async reapOne(
    lease: GceWorkerLease,
    policy: ReturnType<GcePolicyStore["get"]>,
    dryRun: boolean,
    signal: AbortSignal,
  ): Promise<ReapEntry> {
    const base = { leaseId: lease.id, project: lease.project, zone: lease.zone, name: lease.name };
    if (isProtectedInstanceName(lease.name, policy)) {
      const detail = `Refused to reap protected instance "${lease.name}".`;
      this.deps.log?.(`gce-reaper: ${detail}`);
      return { ...base, action: "skipped_protected", detail };
    }
    if (!lease.name.startsWith(policy.workerNamePrefix)) {
      const detail = `Refused to reap "${lease.name}": does not match worker prefix "${policy.workerNamePrefix}".`;
      this.deps.log?.(`gce-reaper: ${detail}`);
      return { ...base, action: "skipped_prefix", detail };
    }
    if (dryRun) {
      return {
        ...base,
        action: "dry_run",
        detail: `Would delete expired worker ${lease.project}/${lease.zone}/${lease.name} (expired ${new Date(lease.expiresAt).toISOString()}).`,
      };
    }

    try {
      const res = await this.deps.deleter({ project: lease.project, zone: lease.zone, name: lease.name }, signal);
      if (res.ok) {
        this.deps.leaseStore.markDeleted(lease.project, lease.zone, lease.name, "reaped");
        this.deps.audit?.add({
          at: this.now(),
          kind: "write",
          connector: "google_compute",
          task: null,
          tool: "delete_instance",
          args: maskArgs({ project: lease.project, zone: lease.zone, name: lease.name }),
          phase: "executed",
          ok: true,
          note: `independent worker reaper: TTL expired (${lease.id})`,
        });
        this.deps.log?.(`gce-reaper: deleted expired worker ${lease.project}/${lease.zone}/${lease.name}`);
        return { ...base, action: "reaped", detail: res.detail || "Deleted." };
      }
      this.deps.leaseStore.markReapFailed(lease.id, res.detail);
      this.deps.audit?.add({
        at: this.now(),
        kind: "write",
        connector: "google_compute",
        task: null,
        tool: "delete_instance",
        args: maskArgs({ project: lease.project, zone: lease.zone, name: lease.name }),
        phase: "executed",
        ok: false,
        note: `independent worker reaper failed: ${res.detail.slice(0, 180)}`,
      });
      return { ...base, action: "failed", detail: res.detail };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.deps.leaseStore.markReapFailed(lease.id, detail);
      return { ...base, action: "failed", detail };
    }
  }

  start(intervalMs = 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      void this.sweep()
        .catch((err) => this.deps.log?.(`gce-reaper: sweep error: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => {
          this.running = false;
        });
    }, Math.max(5_000, intervalMs));
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

/**
 * Creates a deleter that calls Google Compute Engine's official REST DELETE endpoint directly
 * (works identically from both Ancilla Server and standalone systemd reaper timer, with zero LLM involvement).
 */
export function makeGceRestDeleter(
  getAccessToken: () => Promise<string | null>,
  options: { quotaProject?: () => string | null; fetchImpl?: typeof fetch } = {},
): GceInstanceDeleter {
  const fetchImpl = options.fetchImpl ?? fetch;
  return async ({ project, zone, name }, signal) => {
    const token = await getAccessToken();
    if (!token) {
      return { ok: false, detail: "No Google Cloud access token available to reap expired worker." };
    }
    const url = `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(project)}/zones/${encodeURIComponent(zone)}/instances/${encodeURIComponent(name)}`;
    const quotaProject = options.quotaProject?.() || project;
    const res = await fetchImpl(url, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Goog-User-Project": quotaProject,
        Accept: "application/json",
      },
      signal,
    });
    if (res.status === 404) {
      // Already deleted out-of-band: safe to mark reaped.
      return { ok: true, detail: "Instance already absent (404)." };
    }
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, detail: `HTTP ${res.status}: ${text.slice(0, 240)}` };
    }
    return { ok: true, detail: `Delete operation accepted (HTTP ${res.status}).` };
  };
}
