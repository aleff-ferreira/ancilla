import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Enforceable resource guardrails, verified regional cost estimator, and expiration lease store
 * for Google Compute Engine management through the curated `google_compute` connector.
 *
 * Security & financial invariants:
 * - Read-only discovery runs first; mutations stay off until explicitly enabled and approved.
 * - Protected infrastructure (including Ancilla Cloud's own primary VM) can NEVER be stopped,
 *   reset, resized, deleted, or overwritten by the assistant.
 * - Provisioned worker VMs MUST use an explicit allowed project, zone, machineType, worker name
 *   prefix, bounded TTL, and stay below the configured monthly cost ceiling.
 * - Pricing rates are grounded in verified Google Cloud Billing Catalog SKUs (service 6F81-5844-456A).
 */

export interface RegionalRateCard {
  region: string;
  vcpuPerHourUsd: number;
  ramGibPerHourUsd: number;
  pdStandardPerGibMonthUsd: number;
  pdBalancedPerGibMonthUsd: number;
  pdSsdPerGibMonthUsd: number;
  alwaysFreeE2Micro: boolean;
}

/** Verified On-Demand E2 and Persistent Disk SKU rates (USD, Cloud Billing Catalog API). */
export const GCE_REGIONAL_RATES: Readonly<Record<string, RegionalRateCard>> = {
  "us-central1": {
    region: "us-central1",
    vcpuPerHourUsd: 0.021812,
    ramGibPerHourUsd: 0.002924,
    pdStandardPerGibMonthUsd: 0.04,
    pdBalancedPerGibMonthUsd: 0.10,
    pdSsdPerGibMonthUsd: 0.17,
    alwaysFreeE2Micro: true,
  },
  "us-east1": {
    region: "us-east1",
    vcpuPerHourUsd: 0.021812,
    ramGibPerHourUsd: 0.002924,
    pdStandardPerGibMonthUsd: 0.04,
    pdBalancedPerGibMonthUsd: 0.10,
    pdSsdPerGibMonthUsd: 0.17,
    alwaysFreeE2Micro: true,
  },
  "us-west1": {
    region: "us-west1",
    vcpuPerHourUsd: 0.021812,
    ramGibPerHourUsd: 0.002924,
    pdStandardPerGibMonthUsd: 0.04,
    pdBalancedPerGibMonthUsd: 0.10,
    pdSsdPerGibMonthUsd: 0.17,
    alwaysFreeE2Micro: true,
  },
  "europe-west2": {
    region: "europe-west2",
    vcpuPerHourUsd: 0.028104,
    ramGibPerHourUsd: 0.003766,
    pdStandardPerGibMonthUsd: 0.048,
    pdBalancedPerGibMonthUsd: 0.12,
    pdSsdPerGibMonthUsd: 0.204,
    alwaysFreeE2Micro: false,
  },
  "southamerica-east1": {
    region: "southamerica-east1",
    vcpuPerHourUsd: 0.034624,
    ramGibPerHourUsd: 0.00464,
    pdStandardPerGibMonthUsd: 0.06,
    pdBalancedPerGibMonthUsd: 0.15,
    pdSsdPerGibMonthUsd: 0.255,
    alwaysFreeE2Micro: false,
  },
};

export interface MachineSpec {
  machineType: string;
  billedVcpus: number;
  ramGib: number;
}

export const GCE_E2_MACHINE_SPECS: Readonly<Record<string, MachineSpec>> = {
  "e2-micro": { machineType: "e2-micro", billedVcpus: 0.25, ramGib: 1 },
  "e2-small": { machineType: "e2-small", billedVcpus: 0.5, ramGib: 2 },
  "e2-medium": { machineType: "e2-medium", billedVcpus: 1, ramGib: 4 },
  "e2-standard-2": { machineType: "e2-standard-2", billedVcpus: 2, ramGib: 8 },
  "e2-standard-4": { machineType: "e2-standard-4", billedVcpus: 4, ramGib: 16 },
  "e2-standard-8": { machineType: "e2-standard-8", billedVcpus: 8, ramGib: 32 },
  "e2-highmem-2": { machineType: "e2-highmem-2", billedVcpus: 2, ramGib: 16 },
  "e2-highcpu-2": { machineType: "e2-highcpu-2", billedVcpus: 2, ramGib: 2 },
  "e2-highcpu-4": { machineType: "e2-highcpu-4", billedVcpus: 4, ramGib: 4 },
};

const HOURS_PER_MONTH = 730;
const FALLBACK_RATE: RegionalRateCard = {
  region: "unknown",
  vcpuPerHourUsd: 0.035,
  ramGibPerHourUsd: 0.0047,
  pdStandardPerGibMonthUsd: 0.06,
  pdBalancedPerGibMonthUsd: 0.15,
  pdSsdPerGibMonthUsd: 0.255,
  alwaysFreeE2Micro: false,
};

export interface GceCostEstimate {
  machineType: string;
  region: string;
  zone: string;
  hourlyUsd: number;
  monthlyUsd: number;
  leaseUsd: number;
  ttlMinutes: number;
  diskGb: number;
  diskType: "pd-standard" | "pd-balanced" | "pd-ssd";
  alwaysFreeEligible: boolean;
  rateKnown: boolean;
  notes: string[];
}

export function regionOfZone(zone: string): string {
  const clean = zone.trim().toLowerCase();
  const match = clean.match(/^([a-z]+-[a-z0-9]+)-[a-z]$/);
  return match?.[1] ?? clean;
}

export function normalizeMachineType(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";
  const parts = trimmed.split("/");
  return parts[parts.length - 1] ?? "";
}

export function estimateGceInstanceCost(input: {
  machineType: string;
  zone: string;
  ttlMinutes?: number;
  diskGb?: number;
  diskType?: "pd-standard" | "pd-balanced" | "pd-ssd";
}): GceCostEstimate {
  const machineType = normalizeMachineType(input.machineType) || "e2-medium";
  const zone = input.zone.trim().toLowerCase();
  const region = regionOfZone(zone);
  const ttlMinutes = Math.max(1, Math.floor(input.ttlMinutes ?? 60));
  const diskGb = Math.max(10, Math.floor(input.diskGb ?? 10));
  const diskType = input.diskType ?? "pd-balanced";

  const rate = GCE_REGIONAL_RATES[region] ?? FALLBACK_RATE;
  const spec = GCE_E2_MACHINE_SPECS[machineType];
  const rateKnown = Boolean(GCE_REGIONAL_RATES[region] && spec);
  const notes: string[] = [];

  if (!GCE_REGIONAL_RATES[region]) {
    notes.push(`Region "${region}" is outside the verified SKU table; using conservative upper-bound pricing.`);
  }
  if (!spec) {
    notes.push(`Machine type "${machineType}" is outside the known E2 table; cost may be significantly higher.`);
  }

  const billedVcpus = spec?.billedVcpus ?? 4;
  const ramGib = spec?.ramGib ?? 16;
  const computeHourly = billedVcpus * rate.vcpuPerHourUsd + ramGib * rate.ramGibPerHourUsd;
  const diskMonthlyRate =
    diskType === "pd-standard"
      ? rate.pdStandardPerGibMonthUsd
      : diskType === "pd-ssd"
        ? rate.pdSsdPerGibMonthUsd
        : rate.pdBalancedPerGibMonthUsd;
  const diskMonthly = diskGb * diskMonthlyRate;
  const hourlyUsd = Number((computeHourly + diskMonthly / HOURS_PER_MONTH).toFixed(5));
  const monthlyUsd = Number((computeHourly * HOURS_PER_MONTH + diskMonthly).toFixed(2));
  const leaseUsd = Number(((hourlyUsd * ttlMinutes) / 60).toFixed(4));
  const alwaysFreeEligible = machineType === "e2-micro" && rate.alwaysFreeE2Micro && diskType === "pd-standard" && diskGb <= 30;

  if (alwaysFreeEligible) {
    notes.push("Eligible for Google Cloud Always Free tier (1 non-preemptible e2-micro + <=30 GiB pd-standard in us-central1/us-east1/us-west1; verify free-tier quota is unused).");
  } else if (machineType === "e2-micro" && !rate.alwaysFreeE2Micro) {
    notes.push(`Region "${region}" is NOT eligible for Google Cloud Always Free e2-micro; billed at standard on-demand rates.`);
  }
  notes.push("Estimate excludes network egress, external IPv4 beyond 721 free hours/month, and GPUs.");

  return {
    machineType,
    region,
    zone,
    hourlyUsd,
    monthlyUsd,
    leaseUsd,
    ttlMinutes,
    diskGb,
    diskType,
    alwaysFreeEligible,
    rateKnown,
    notes,
  };
}

// ---------------------------------------------------------------------------------------------------------- policy config & store

export interface GcePolicyConfig {
  quotaProject: string | null;
  allowedProjects: string[];
  allowedZones: string[];
  allowedMachineTypes: string[];
  allowAccelerators: boolean;
  maxConcurrentWorkers: number;
  defaultTtlMinutes: number;
  maxTtlMinutes: number;
  maxMonthlyCostUsd: number;
  workerNamePrefix: string;
  protectedInstances: string[];
}

export const DEFAULT_GCE_ZONES: readonly string[] = [
  "us-central1-a",
  "us-central1-b",
  "us-east1-b",
  "us-east1-c",
  "us-west1-a",
  "europe-west2-a",
];

export const DEFAULT_GCE_MACHINE_TYPES: readonly string[] = [
  "e2-micro",
  "e2-small",
  "e2-medium",
  "e2-standard-2",
];

export const DEFAULT_PROTECTED_INSTANCES: readonly string[] = [
  "ancilla-cloud",
  "ancilla-cloud-primary",
  "ancilla-primary",
];

const PROJECT_ID_RX = /^[a-z][a-z0-9-]{4,29}$/;
const ZONE_RX = /^[a-z]+-[a-z0-9]+-[a-z]$/;
const MACHINE_RX = /^[a-z][a-z0-9-]{2,40}$/;
const INSTANCE_NAME_RX = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PREFIX_RX = /^[a-z][a-z0-9-]{2,24}$/;

export function defaultGcePolicy(env: NodeJS.ProcessEnv = process.env): GcePolicyConfig {
  const extraProtected = (env["ANCILLA_PROTECTED_INSTANCES"] ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => INSTANCE_NAME_RX.test(s));
  const localHost = osHostname().trim().toLowerCase();
  const protectedSet = new Set<string>([...DEFAULT_PROTECTED_INSTANCES, ...extraProtected]);
  if (INSTANCE_NAME_RX.test(localHost) && !localHost.startsWith("ancilla-worker-")) {
    protectedSet.add(localHost);
  }
  const envQuota = env["ANCILLA_GCE_QUOTA_PROJECT"]?.trim().toLowerCase() ?? "";
  const quotaProject = PROJECT_ID_RX.test(envQuota) ? envQuota : null;
  const envProjects = (env["ANCILLA_GCE_ALLOWED_PROJECTS"] ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => PROJECT_ID_RX.test(s));
  return {
    quotaProject,
    allowedProjects: envProjects,
    allowedZones: [...DEFAULT_GCE_ZONES],
    allowedMachineTypes: [...DEFAULT_GCE_MACHINE_TYPES],
    allowAccelerators: false,
    maxConcurrentWorkers: 2,
    defaultTtlMinutes: 60,
    maxTtlMinutes: 480,
    maxMonthlyCostUsd: 30,
    workerNamePrefix: "ancilla-worker-",
    protectedInstances: [...protectedSet],
  };
}

function cleanStringList(raw: unknown, rx: RegExp, fallback: readonly string[]): string[] {
  if (!Array.isArray(raw)) return [...fallback];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const val = item.trim().toLowerCase();
    if (rx.test(val) && !out.includes(val)) out.push(val);
  }
  return out;
}

export function sanitizeGcePolicy(raw: unknown, base: GcePolicyConfig = defaultGcePolicy()): GcePolicyConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ...base };
  const obj = raw as Record<string, unknown>;
  const quotaRaw = typeof obj["quotaProject"] === "string" ? obj["quotaProject"].trim().toLowerCase() : "";
  const quotaProject = obj["quotaProject"] === null ? null : PROJECT_ID_RX.test(quotaRaw) ? quotaRaw : base.quotaProject;

  const allowedProjects =
    obj["allowedProjects"] !== undefined
      ? cleanStringList(obj["allowedProjects"], PROJECT_ID_RX, [])
      : [...base.allowedProjects];
  const allowedZones =
    obj["allowedZones"] !== undefined
      ? cleanStringList(obj["allowedZones"], ZONE_RX, base.allowedZones)
      : [...base.allowedZones];
  const allowedMachineTypes =
    obj["allowedMachineTypes"] !== undefined
      ? cleanStringList(obj["allowedMachineTypes"], MACHINE_RX, base.allowedMachineTypes)
      : [...base.allowedMachineTypes];

  const allowAccelerators = typeof obj["allowAccelerators"] === "boolean" ? obj["allowAccelerators"] : base.allowAccelerators;
  const maxConcurrentWorkers =
    typeof obj["maxConcurrentWorkers"] === "number" && Number.isInteger(obj["maxConcurrentWorkers"])
      ? Math.max(0, Math.min(8, obj["maxConcurrentWorkers"]))
      : base.maxConcurrentWorkers;
  const maxTtlMinutes =
    typeof obj["maxTtlMinutes"] === "number" && Number.isInteger(obj["maxTtlMinutes"])
      ? Math.max(5, Math.min(1440, obj["maxTtlMinutes"]))
      : base.maxTtlMinutes;
  const defaultTtlMinutes =
    typeof obj["defaultTtlMinutes"] === "number" && Number.isInteger(obj["defaultTtlMinutes"])
      ? Math.max(5, Math.min(maxTtlMinutes, obj["defaultTtlMinutes"]))
      : Math.min(base.defaultTtlMinutes, maxTtlMinutes);
  const maxMonthlyCostUsd =
    typeof obj["maxMonthlyCostUsd"] === "number" && Number.isFinite(obj["maxMonthlyCostUsd"])
      ? Math.max(0, Math.min(500, Number(obj["maxMonthlyCostUsd"].toFixed(2))))
      : base.maxMonthlyCostUsd;

  const prefixRaw = typeof obj["workerNamePrefix"] === "string" ? obj["workerNamePrefix"].trim().toLowerCase() : "";
  const workerNamePrefix = PREFIX_RX.test(prefixRaw) ? (prefixRaw.endsWith("-") ? prefixRaw : `${prefixRaw}-`) : base.workerNamePrefix;

  const userProtected =
    obj["protectedInstances"] !== undefined
      ? cleanStringList(obj["protectedInstances"], INSTANCE_NAME_RX, [])
      : base.protectedInstances;
  // Built-in primary host protections can never be removed.
  const protectedInstances = [...new Set([...DEFAULT_PROTECTED_INSTANCES, ...base.protectedInstances, ...userProtected])];

  return {
    quotaProject,
    allowedProjects,
    allowedZones,
    allowedMachineTypes,
    allowAccelerators,
    maxConcurrentWorkers,
    defaultTtlMinutes,
    maxTtlMinutes,
    maxMonthlyCostUsd,
    workerNamePrefix,
    protectedInstances,
  };
}

export function isProtectedInstanceName(name: string, policy: GcePolicyConfig): boolean {
  const clean = name.trim().toLowerCase();
  if (!clean) return false;
  for (const entry of policy.protectedInstances) {
    const p = entry.trim().toLowerCase();
    if (!p) continue;
    if (clean === p || clean.startsWith(`${p}-`)) return true;
  }
  return false;
}

export function gcePolicyFileFor(connectorsFile: string | null): string | null {
  return connectorsFile ? join(dirname(connectorsFile), "gce-policy.json") : null;
}

export function gceLeasesFileFor(connectorsFile: string | null): string | null {
  return connectorsFile ? join(dirname(connectorsFile), "gce-leases.json") : null;
}

function fileSignature(path: string | null): string | null {
  if (!path) return null;
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

export class GcePolicyStore {
  private cached: GcePolicyConfig | null = null;
  private cachedSig: string | null = null;

  constructor(
    private readonly file: string | null,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  reload(): void {
    this.cached = null;
    this.cachedSig = null;
  }

  get(): GcePolicyConfig {
    const currentSig = fileSignature(this.file);
    if (this.cached && (!this.file || currentSig === this.cachedSig)) {
      return this.cached;
    }
    const defaults = defaultGcePolicy(this.env);
    if (this.file && existsSync(this.file)) {
      try {
        const raw = JSON.parse(readFileSync(this.file, "utf8")) as unknown;
        this.cached = sanitizeGcePolicy(raw, defaults);
        this.cachedSig = fileSignature(this.file);
        return this.cached;
      } catch {
        // Fall back to safe defaults if unreadable.
      }
    }
    this.cached = defaults;
    this.cachedSig = currentSig;
    return this.cached;
  }

  update(patch: Record<string, unknown>): GcePolicyConfig {
    const current = this.get();
    const merged = sanitizeGcePolicy({ ...current, ...patch }, current);
    this.cached = merged;
    if (this.file) {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(tmp, JSON.stringify(merged, null, 2), { mode: 0o600 });
      renameSync(tmp, this.file);
      this.cachedSig = fileSignature(this.file);
    }
    return merged;
  }
}

// ---------------------------------------------------------------------------------------------------------- worker lease store

export type WorkerLeaseStatus = "active" | "reaped" | "deleted" | "reap_failed";

export interface GceWorkerLease {
  id: string;
  project: string;
  zone: string;
  name: string;
  machineType: string;
  createdAt: number;
  expiresAt: number;
  ttlMinutes: number;
  estimatedHourlyUsd: number;
  estimatedLeaseUsd: number;
  status: WorkerLeaseStatus;
  reapedAt?: number;
  lastError?: string;
}

export class GceWorkerLeaseStore {
  private leases: GceWorkerLease[] | null = null;
  private cachedSig: string | null = null;

  constructor(
    private readonly file: string | null,
    private readonly now: () => number = Date.now,
  ) {}

  private load(): GceWorkerLease[] {
    const currentSig = fileSignature(this.file);
    if (this.leases && (!this.file || currentSig === this.cachedSig)) {
      return this.leases;
    }
    let loaded: GceWorkerLease[] = [];
    if (this.file && existsSync(this.file)) {
      try {
        const raw = JSON.parse(readFileSync(this.file, "utf8")) as { leases?: GceWorkerLease[] };
        if (Array.isArray(raw?.leases)) loaded = raw.leases.filter((l) => l && typeof l.id === "string");
      } catch {
        loaded = [];
      }
    }
    this.leases = loaded;
    this.cachedSig = fileSignature(this.file);
    return loaded;
  }

  private save(): void {
    if (!this.file || !this.leases) return;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, leases: this.leases }, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
    this.cachedSig = fileSignature(this.file);
  }

  reload(): void {
    this.leases = null;
    this.cachedSig = null;
  }

  list(includeClosed = true): GceWorkerLease[] {
    const all = this.load();
    return includeClosed ? [...all] : all.filter((l) => l.status === "active" || l.status === "reap_failed");
  }

  active(): GceWorkerLease[] {
    return this.load().filter((l) => l.status === "active" || l.status === "reap_failed");
  }

  expired(at = this.now()): GceWorkerLease[] {
    return this.active().filter((l) => l.expiresAt <= at);
  }

  recordCreated(input: {
    project: string;
    zone: string;
    name: string;
    machineType: string;
    ttlMinutes: number;
    estimatedHourlyUsd: number;
    estimatedLeaseUsd: number;
  }): GceWorkerLease {
    const createdAt = this.now();
    const lease: GceWorkerLease = {
      id: `gcew_${randomBytes(6).toString("hex")}`,
      project: input.project,
      zone: input.zone,
      name: input.name,
      machineType: input.machineType,
      createdAt,
      expiresAt: createdAt + input.ttlMinutes * 60_000,
      ttlMinutes: input.ttlMinutes,
      estimatedHourlyUsd: input.estimatedHourlyUsd,
      estimatedLeaseUsd: input.estimatedLeaseUsd,
      status: "active",
    };
    const list = this.load();
    list.push(lease);
    if (list.length > 500) list.splice(0, list.length - 500);
    this.save();
    return lease;
  }

  markDeleted(project: string, zone: string, name: string, status: "deleted" | "reaped" = "deleted"): boolean {
    const list = this.load();
    let changed = false;
    const at = this.now();
    for (const lease of list) {
      if (
        (lease.status === "active" || lease.status === "reap_failed") &&
        lease.project === project &&
        lease.zone === zone &&
        lease.name === name
      ) {
        lease.status = status;
        lease.reapedAt = at;
        delete lease.lastError;
        changed = true;
      }
    }
    if (changed) this.save();
    return changed;
  }

  markReapFailed(leaseId: string, error: string): void {
    const list = this.load();
    const found = list.find((l) => l.id === leaseId);
    if (!found) return;
    found.status = "reap_failed";
    found.lastError = error.slice(0, 300);
    this.save();
  }
}

// ---------------------------------------------------------------------------------------------------------- deterministic guardrail evaluator

export const GCE_READ_TOOLS = new Set([
  "list_instances",
  "get_instance_basic_info",
  "list_instance_attached_disks",
  "list_disks",
  "get_disk_basic_info",
  "get_disk_performance_config",
  "list_machine_types",
  "list_accelerator_types",
  "list_images",
  "list_snapshots",
  "list_instance_templates",
  "get_instance_template_basic_info",
  "get_instance_template_properties",
  "get_zone_operation",
  "list_instance_group_managers",
  "get_instance_group_manager_basic_info",
  "list_managed_instances",
  "list_reservations",
  "get_reservation_basic_info",
  "get_reservation_details",
  "list_commitments",
  "get_commitment_basic_info",
  "list_commitment_reservations",
]);

export const GCE_MUTATION_TOOLS = new Set([
  "create_instance",
  "delete_instance",
  "start_instance",
  "stop_instance",
  "reset_instance",
  "set_instance_machine_type",
]);

const GPU_MACHINE_FAMILY_RX = /^(?:a2|a3|g2)-/;

function hasRequestedAccelerators(args: Record<string, unknown>, machineType: string): boolean {
  if (GPU_MACHINE_FAMILY_RX.test(machineType)) return true;
  for (const key of ["guestAccelerators", "guest_accelerators", "accelerators"]) {
    const val = args[key];
    if (Array.isArray(val) && val.length > 0) return true;
  }
  if (typeof args["acceleratorType"] === "string" && args["acceleratorType"].trim().length > 0) return true;
  if (typeof args["acceleratorCount"] === "number" && args["acceleratorCount"] > 0) return true;
  return false;
}

export type GceEvaluationResult =
  | {
      allowed: true;
      wireArgs: Record<string, unknown>;
      cardExtraFields: Array<{ name: string; value: string }>;
      estimate?: GceCostEstimate;
      leaseSpec?: {
        project: string;
        zone: string;
        name: string;
        machineType: string;
        ttlMinutes: number;
        estimatedHourlyUsd: number;
        estimatedLeaseUsd: number;
      };
    }
  | {
      allowed: false;
      reason: string;
    };

function strField(args: Record<string, unknown>, key: string): string {
  const val = args[key];
  return typeof val === "string" ? val.trim() : "";
}

/**
 * Deterministically validates a Google Compute Engine tool call against enforceable resource restrictions.
 * Runs BEFORE presenting an approval card AND AGAIN right before sending an approved call.
 */
export function evaluateGceCall(
  tool: string,
  args: Record<string, unknown>,
  policy: GcePolicyConfig,
  activeLeases: readonly GceWorkerLease[],
): GceEvaluationResult {
  const project = strField(args, "project").toLowerCase();
  const zone = strField(args, "zone").toLowerCase();
  const name = strField(args, "name").toLowerCase();
  const isMutation = GCE_MUTATION_TOOLS.has(tool);
  const isKnownRead = GCE_READ_TOOLS.has(tool);

  if (!isMutation && !isKnownRead) {
    return {
      allowed: false,
      reason: `Tool "${tool}" is not in the curated Google Compute Engine read or mutation allowlist.`,
    };
  }

  if (isKnownRead) {
    // Read-only discovery: if allowedProjects is configured, keep discovery scoped to those projects.
    if (policy.allowedProjects.length > 0 && project && !policy.allowedProjects.includes(project)) {
      return {
        allowed: false,
        reason: `Project "${project}" is not in the allowed GCE projects list (${policy.allowedProjects.join(", ")}).`,
      };
    }
    return { allowed: true, wireArgs: { ...args }, cardExtraFields: [] };
  }

  // Mutations ALWAYS require an explicit project allowlist (fail closed).
  if (policy.allowedProjects.length === 0) {
    return {
      allowed: false,
      reason: "GCE write policy has no allowedProjects configured. Add an allowed GCP project in GCE policy before permitting mutations.",
    };
  }
  if (!project || !policy.allowedProjects.includes(project)) {
    return {
      allowed: false,
      reason: `Project "${project || "(missing)"}" is not permitted for GCE mutations (allowed: ${policy.allowedProjects.join(", ")}).`,
    };
  }
  if (!zone || !policy.allowedZones.includes(zone)) {
    return {
      allowed: false,
      reason: `Zone "${zone || "(missing)"}" is not permitted for GCE mutations (allowed: ${policy.allowedZones.join(", ")}).`,
    };
  }
  if (!name || !INSTANCE_NAME_RX.test(name)) {
    return {
      allowed: false,
      reason: `Instance name "${name || "(missing)"}" must be a valid RFC1035 lowercase identifier.`,
    };
  }

  // Protected primary infrastructure can NEVER be mutated by the assistant.
  if (isProtectedInstanceName(name, policy)) {
    return {
      allowed: false,
      reason: `Instance "${name}" is protected infrastructure and cannot be modified, stopped, resized, or deleted by the assistant.`,
    };
  }

  // Enforce managed worker prefix on ALL lifecycle mutations so the assistant can never touch unrelated user VMs.
  if (!name.startsWith(policy.workerNamePrefix)) {
    return {
      allowed: false,
      reason: `Instance "${name}" must start with the managed worker prefix "${policy.workerNamePrefix}" for ${tool}.`,
    };
  }

  const wireArgs: Record<string, unknown> = { ...args, project, zone, name };
  const cardExtraFields: Array<{ name: string; value: string }> = [];

  if (tool === "create_instance") {
    const rawMachine = strField(args, "machineType");
    if (!rawMachine) {
      return {
        allowed: false,
        reason: `create_instance requires an explicit machineType (allowed: ${policy.allowedMachineTypes.join(", ")}); omitting it would default to e2-medium.`,
      };
    }
    const machineType = normalizeMachineType(rawMachine);
    if (!policy.allowedMachineTypes.includes(machineType)) {
      return {
        allowed: false,
        reason: `Machine type "${machineType}" is not in the allowed list (${policy.allowedMachineTypes.join(", ")}).`,
      };
    }
    if (!policy.allowAccelerators && hasRequestedAccelerators(args, machineType)) {
      return {
        allowed: false,
        reason: "GPU/accelerator attachment is disabled by GCE policy (allowAccelerators=false).",
      };
    }
    const sameActive = activeLeases.filter((l) => !(l.project === project && l.zone === zone && l.name === name));
    if (sameActive.length >= policy.maxConcurrentWorkers) {
      return {
        allowed: false,
        reason: `Concurrent worker limit reached (${sameActive.length}/${policy.maxConcurrentWorkers}). Delete or wait for an existing worker lease to expire first.`,
      };
    }

    const rawTtl = args["ttlMinutes"];
    let ttlMinutes = policy.defaultTtlMinutes;
    if (rawTtl !== undefined) {
      if (typeof rawTtl !== "number" || !Number.isInteger(rawTtl) || rawTtl < 5 || rawTtl > policy.maxTtlMinutes) {
        return {
          allowed: false,
          reason: `ttlMinutes must be an integer between 5 and ${policy.maxTtlMinutes} minutes.`,
        };
      }
      ttlMinutes = rawTtl;
    }

    const estimate = estimateGceInstanceCost({ machineType, zone, ttlMinutes, diskGb: 10, diskType: "pd-balanced" });
    const activeMonthlyUsd = Number(
      sameActive.reduce((sum, lease) => sum + lease.estimatedHourlyUsd * HOURS_PER_MONTH, 0).toFixed(2),
    );
    const projectedMonthlyUsd = Number((activeMonthlyUsd + estimate.monthlyUsd).toFixed(2));
    if (projectedMonthlyUsd > policy.maxMonthlyCostUsd) {
      const detail =
        activeMonthlyUsd > 0
          ? `$${projectedMonthlyUsd.toFixed(2)}/mo projected ($${estimate.monthlyUsd.toFixed(2)}/mo new + $${activeMonthlyUsd.toFixed(2)}/mo across ${sameActive.length} active worker${sameActive.length === 1 ? "" : "s"})`
          : `$${estimate.monthlyUsd.toFixed(2)}/mo for ${machineType} in ${estimate.region}`;
      return {
        allowed: false,
        reason: `Estimated monthly cost (${detail}) exceeds GCE policy cap ($${policy.maxMonthlyCostUsd.toFixed(2)}/mo).`,
      };
    }

    // Strip Ancilla-only ttlMinutes before sending over Google Compute Engine MCP wire protocol.
    delete wireArgs["ttlMinutes"];
    wireArgs["machineType"] = machineType;

    const costSummary =
      activeMonthlyUsd > 0
        ? `$${estimate.hourlyUsd.toFixed(4)}/hr (~$${estimate.monthlyUsd.toFixed(2)}/mo; ~$${estimate.leaseUsd.toFixed(4)} for ${ttlMinutes}m lease; ~$${projectedMonthlyUsd.toFixed(2)}/mo total w/ active workers)`
        : `$${estimate.hourlyUsd.toFixed(4)}/hr (~$${estimate.monthlyUsd.toFixed(2)}/mo; ~$${estimate.leaseUsd.toFixed(4)} for ${ttlMinutes}m lease)`;
    cardExtraFields.push(
      { name: "estimated_cost", value: costSummary },
      { name: "expiration_policy", value: `Auto-reap after ${ttlMinutes} minutes (managed worker prefix "${policy.workerNamePrefix}")` },
    );

    return {
      allowed: true,
      wireArgs,
      cardExtraFields,
      estimate,
      leaseSpec: {
        project,
        zone,
        name,
        machineType,
        ttlMinutes,
        estimatedHourlyUsd: estimate.hourlyUsd,
        estimatedLeaseUsd: estimate.leaseUsd,
      },
    };
  }

  if (tool === "set_instance_machine_type") {
    const machineType = normalizeMachineType(strField(args, "machineType"));
    if (!machineType || !policy.allowedMachineTypes.includes(machineType)) {
      return {
        allowed: false,
        reason: `Machine type "${machineType || "(missing)"}" is not in the allowed list (${policy.allowedMachineTypes.join(", ")}).`,
      };
    }
    if (!policy.allowAccelerators && hasRequestedAccelerators(args, machineType)) {
      return {
        allowed: false,
        reason: "GPU/accelerator machine families are disabled by GCE policy (allowAccelerators=false).",
      };
    }
    const estimate = estimateGceInstanceCost({ machineType, zone, ttlMinutes: policy.defaultTtlMinutes });
    const otherActiveMonthlyUsd = Number(
      activeLeases
        .filter((l) => !(l.project === project && l.zone === zone && l.name === name))
        .reduce((sum, lease) => sum + lease.estimatedHourlyUsd * HOURS_PER_MONTH, 0)
        .toFixed(2),
    );
    const projectedMonthlyUsd = Number((otherActiveMonthlyUsd + estimate.monthlyUsd).toFixed(2));
    if (projectedMonthlyUsd > policy.maxMonthlyCostUsd) {
      return {
        allowed: false,
        reason: `Estimated monthly cost ($${projectedMonthlyUsd.toFixed(2)}/mo for ${machineType}) exceeds GCE policy cap ($${policy.maxMonthlyCostUsd.toFixed(2)}/mo).`,
      };
    }
    wireArgs["machineType"] = machineType;
    cardExtraFields.push({
      name: "estimated_cost",
      value: `$${estimate.hourlyUsd.toFixed(4)}/hr (~$${estimate.monthlyUsd.toFixed(2)}/mo in ${estimate.region})`,
    });
    return { allowed: true, wireArgs, cardExtraFields, estimate };
  }

  return { allowed: true, wireArgs, cardExtraFields };
}
