import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { LocalModelBackend } from "./catalog.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_MAX_LEASE_AGE_MS = 15 * 60_000;
export const DEFAULT_STALE_LOCK_AGE_MS = 10_000;
export const DEFAULT_LOCK_TIMEOUT_MS = 5_000;

export interface HostRegistryBorrowerLease {
  borrowerPid: number;
  leaseId: string;
  acquiredAt: number;
}

export interface HostRegistryInstanceEntry {
  instanceKey: string;
  pid: number;
  ownerPid: number;
  ownerPort: number | null;
  ownerDataDir: string;
  port: number;
  backend: LocalModelBackend;
  apiKey: string;
  modelId: string;
  canonicalId: string;
  aliases: string[];
  modelPath: string;
  gpuIds: number[];
  requestedContextLength: number;
  effectiveContextLength: number;
  fitAdjusted?: boolean;
  usedKvUnified?: boolean;
  usedKvUnifiedPerSlot?: boolean;
  parallelSlots: number;
  kvCacheType: "f16" | "q8_0" | "q4_0";
  estimatedVramMiB: number;
  borrowers: HostRegistryBorrowerLease[];
  status: "starting" | "ready" | "unloading";
  startedAt: number;
  lastUsedAt: number;
  lastHeartbeatAt: number;
  controlToken: string;
}

export interface HostRuntimeRegistryFile {
  version: 1;
  updatedAt: number;
  instances: HostRegistryInstanceEntry[];
}

export interface HostRuntimeRegistryOptions {
  registryPath?: string;
  maxLeaseAgeMs?: number;
  staleLockAgeMs?: number;
  lockTimeoutMs?: number;
  now?: () => number;
  isPidAlive?: (pid: number) => boolean;
  readCmdline?: (pid: number) => Promise<string | null>;
  probeLoopback?: (port: number, path: string, apiKey?: string) => Promise<{ status: number; body: string } | null>;
  verifyProcessIdentity?: (entry: HostRegistryInstanceEntry) => Promise<boolean>;
}

export function resolveDefaultHostRegistryPath(): string {
  const envOverride = process.env["ANCILLA_RUNTIME_REGISTRY_PATH"]?.trim();
  if (envOverride) return resolve(envOverride);
  if (process.platform === "win32") {
    const localAppData = process.env["LOCALAPPDATA"]?.trim() || join(os.homedir(), "AppData", "Local");
    return join(localAppData, "ancilla", "runtime-registry.json");
  }
  const stateHome = process.env["XDG_STATE_HOME"]?.trim() || join(os.homedir(), ".local", "state");
  return join(stateHome, "ancilla", "runtime-registry.json");
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

export async function readProcessCmdline(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    try {
      const raw = readFileSync(`/proc/${pid}/cmdline`);
      if (raw.length === 0) return null;
      return raw.toString("utf8").replace(/\0+/g, " ").trim() || null;
    } catch {
      return null;
    }
  }
  if (process.platform === "win32") {
    try {
      const { stdout } = await execFileAsync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
        ],
        { timeout: 2500, windowsHide: true },
      );
      const trimmed = stdout.trim();
      return trimmed || null;
    } catch {
      return null;
    }
  }
  try {
    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "command="], {
      timeout: 1500,
      windowsHide: true,
    });
    const trimmed = stdout.trim();
    return trimmed || null;
  } catch {
    return null;
  }
}

export function matchesBackendCmdline(
  cmdline: string,
  entry: Pick<HostRegistryInstanceEntry, "port" | "modelPath" | "backend">,
): boolean {
  const norm = cmdline.replace(/\0+/g, " ").trim();
  if (!norm) return false;
  const lower = norm.toLowerCase();

  // If --port is present in cmdline, every specified --port value must match entry.port
  // so an external server on another port (e.g. unsloth:8888) on a recycled PID never matches.
  const portMatches = [...norm.matchAll(/(?:^|\s)--port(?:=|\s+)(\d+)(?=\s|$)/gi)].map((m) => Number(m[1]));
  if (portMatches.length > 0 && !portMatches.includes(entry.port)) {
    return false;
  }

  const modelPath = entry.modelPath?.trim();
  const normalizedPath = modelPath ? modelPath.replace(/\\/g, "/").toLowerCase() : "";
  const modelBase = modelPath ? basename(modelPath).toLowerCase() : "";
  const normalizedCmd = norm.replace(/\\/g, "/").toLowerCase();
  const matchesEntryModel =
    Boolean(modelPath) &&
    ((normalizedPath.length >= 6 && normalizedCmd.includes(normalizedPath)) ||
      (modelBase.length >= 4 && normalizedCmd.includes(modelBase)));

  const hasModelFlag = /(?:^|\s)(?:-m|--model|--model-dir)(?:\s|=)/i.test(norm);
  if (modelPath && hasModelFlag && !matchesEntryModel) {
    return false;
  }

  if (/\bllama-server(?:\.exe)?\b/i.test(lower) || /\bhf[_-]?worker(?:\.py)?\b/i.test(lower)) {
    if (portMatches.length > 0) {
      return true;
    }
    if (modelPath) {
      return matchesEntryModel;
    }
    return true;
  }

  const portStr = String(entry.port);
  const hasPortFlag =
    new RegExp(`(?:^|\\s)--port(?:=|\\s+)${portStr}(?:\\s|$)`).test(norm) &&
    (/(?:^|\s)(?:-m|--model|--model-dir|--alias|--ctx-size|--api-key-file|--api-key)(?:\s|=|$)/i.test(norm) ||
      lower.includes("llama") ||
      lower.includes("ancilla"));
  if (hasPortFlag) {
    return true;
  }

  if (matchesEntryModel && (portMatches.length > 0 || norm.includes(portStr))) {
    return true;
  }

  return false;
}

export function defaultLoopbackProbe(
  port: number,
  path: string,
  apiKey?: string,
  timeoutMs = 1500,
): Promise<{ status: number; body: string } | null> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (res: { status: number; body: string } | null) => {
      if (settled) return;
      settled = true;
      resolvePromise(res);
    };
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path,
        timeout: timeoutMs,
        headers: {
          accept: "application/json",
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (c: Buffer) => {
          if (total < 65_536) {
            chunks.push(c);
            total += c.length;
          }
        });
        res.on("end", () => {
          finish({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", () => finish(null));
      },
    );
    req.on("timeout", () => {
      req.destroy();
      finish(null);
    });
    req.on("error", () => finish(null));
    req.end();
  });
}

export async function verifyBackendProcessIdentity(
  entry: HostRegistryInstanceEntry,
  opts?: {
    isPidAlive?: (pid: number) => boolean;
    readCmdline?: (pid: number) => Promise<string | null>;
    probeLoopback?: (port: number, path: string, apiKey?: string) => Promise<{ status: number; body: string } | null>;
    customVerifier?: (entry: HostRegistryInstanceEntry) => Promise<boolean>;
  },
): Promise<boolean> {
  const alive = (opts?.isPidAlive ?? isProcessAlive)(entry.pid);
  if (!alive) return false;
  if (opts?.customVerifier) {
    return opts.customVerifier(entry);
  }

  const readCmdline = opts?.readCmdline ?? readProcessCmdline;
  const cmdline = await readCmdline(entry.pid);
  if (cmdline !== null && cmdline.trim().length > 0) {
    return matchesBackendCmdline(cmdline, entry);
  }

  // Fallback only when OS cmdline cannot be inspected: require non-empty API key,
  // unauthenticated rejection (401/403), AND authenticated /props 200 with worker JSON
  // so an unauthenticated external service on loopback can never pass identity verification.
  if (!entry.apiKey || entry.apiKey.trim().length === 0) {
    return false;
  }
  const probe = opts?.probeLoopback ?? defaultLoopbackProbe;
  const unauthProps = await probe(entry.port, "/props", undefined);
  if (!unauthProps || (unauthProps.status !== 401 && unauthProps.status !== 403)) {
    return false;
  }
  const authProps = await probe(entry.port, "/props", entry.apiKey);
  if (!authProps || authProps.status !== 200) {
    return false;
  }
  try {
    const parsed = JSON.parse(authProps.body) as Record<string, unknown>;
    return Boolean(
      parsed &&
        ("default_generation_settings" in parsed || "total_slots" in parsed || "model_alias" in parsed),
    );
  } catch {
    return false;
  }
}

function normalizeEntry(raw: unknown): HostRegistryInstanceEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const instanceKey = typeof rec["instanceKey"] === "string" ? rec["instanceKey"].trim() : "";
  const pid = typeof rec["pid"] === "number" && Number.isInteger(rec["pid"]) ? rec["pid"] : 0;
  const ownerPid = typeof rec["ownerPid"] === "number" && Number.isInteger(rec["ownerPid"]) ? rec["ownerPid"] : 0;
  const ownerPort =
    typeof rec["ownerPort"] === "number" && Number.isInteger(rec["ownerPort"]) && rec["ownerPort"] > 0
      ? rec["ownerPort"]
      : null;
  const ownerDataDir = typeof rec["ownerDataDir"] === "string" ? rec["ownerDataDir"] : "";
  const port = typeof rec["port"] === "number" && Number.isInteger(rec["port"]) && rec["port"] > 0 ? rec["port"] : 0;
  const backend = rec["backend"] === "transformers" ? "transformers" : rec["backend"] === "llama.cpp" ? "llama.cpp" : null;
  const apiKey = typeof rec["apiKey"] === "string" ? rec["apiKey"] : "";
  const modelId = typeof rec["modelId"] === "string" ? rec["modelId"] : "";
  const canonicalId = typeof rec["canonicalId"] === "string" ? rec["canonicalId"] : modelId;
  const aliases = Array.isArray(rec["aliases"])
    ? rec["aliases"].filter((a): a is string => typeof a === "string" && a.trim().length > 0)
    : [];
  const modelPath = typeof rec["modelPath"] === "string" ? rec["modelPath"] : "";
  const gpuIds = Array.isArray(rec["gpuIds"])
    ? rec["gpuIds"].filter((g): g is number => typeof g === "number" && Number.isInteger(g) && g >= 0)
    : [];
  const requestedContextLength =
    typeof rec["requestedContextLength"] === "number" && Number.isFinite(rec["requestedContextLength"])
      ? Math.trunc(rec["requestedContextLength"])
      : 0;
  const effectiveContextLength =
    typeof rec["effectiveContextLength"] === "number" && Number.isFinite(rec["effectiveContextLength"])
      ? Math.trunc(rec["effectiveContextLength"])
      : requestedContextLength;
  const fitAdjusted = rec["fitAdjusted"] === true;
  const usedKvUnified = typeof rec["usedKvUnified"] === "boolean" ? rec["usedKvUnified"] : undefined;
  const usedKvUnifiedPerSlot =
    typeof rec["usedKvUnifiedPerSlot"] === "boolean" ? rec["usedKvUnifiedPerSlot"] : undefined;
  const parallelSlots =
    typeof rec["parallelSlots"] === "number" && Number.isFinite(rec["parallelSlots"]) && rec["parallelSlots"] >= 1
      ? Math.trunc(rec["parallelSlots"])
      : 1;
  const kvCacheType =
    rec["kvCacheType"] === "f16" || rec["kvCacheType"] === "q4_0" || rec["kvCacheType"] === "q8_0"
      ? rec["kvCacheType"]
      : "q8_0";
  const estimatedVramMiB =
    typeof rec["estimatedVramMiB"] === "number" && Number.isFinite(rec["estimatedVramMiB"])
      ? Math.max(0, Math.round(rec["estimatedVramMiB"]))
      : 0;
  const status =
    rec["status"] === "ready" || rec["status"] === "unloading" || rec["status"] === "starting"
      ? rec["status"]
      : "starting";
  const startedAt = typeof rec["startedAt"] === "number" && Number.isFinite(rec["startedAt"]) ? rec["startedAt"] : 0;
  const lastUsedAt =
    typeof rec["lastUsedAt"] === "number" && Number.isFinite(rec["lastUsedAt"]) ? rec["lastUsedAt"] : startedAt;
  const lastHeartbeatAt =
    typeof rec["lastHeartbeatAt"] === "number" && Number.isFinite(rec["lastHeartbeatAt"])
      ? rec["lastHeartbeatAt"]
      : lastUsedAt;
  const controlToken = typeof rec["controlToken"] === "string" ? rec["controlToken"] : "";
  const borrowers: HostRegistryBorrowerLease[] = Array.isArray(rec["borrowers"])
    ? rec["borrowers"]
        .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object" && !Array.isArray(b)))
        .map((b) => ({
          borrowerPid:
            typeof b["borrowerPid"] === "number" && Number.isInteger(b["borrowerPid"]) ? b["borrowerPid"] : 0,
          leaseId: typeof b["leaseId"] === "string" ? b["leaseId"] : "",
          acquiredAt: typeof b["acquiredAt"] === "number" && Number.isFinite(b["acquiredAt"]) ? b["acquiredAt"] : 0,
        }))
        .filter((b) => b.borrowerPid > 0 && b.leaseId.length > 0 && b.acquiredAt > 0)
    : [];

  if (!instanceKey || pid <= 0 || ownerPid <= 0 || port <= 0 || !backend || !modelId || !controlToken) {
    return null;
  }

  return {
    instanceKey,
    pid,
    ownerPid,
    ownerPort,
    ownerDataDir,
    port,
    backend,
    apiKey,
    modelId,
    canonicalId,
    aliases,
    modelPath,
    gpuIds,
    requestedContextLength,
    effectiveContextLength,
    ...(fitAdjusted ? { fitAdjusted: true } : {}),
    ...(usedKvUnified !== undefined ? { usedKvUnified } : {}),
    ...(usedKvUnifiedPerSlot !== undefined ? { usedKvUnifiedPerSlot } : {}),
    parallelSlots,
    kvCacheType,
    estimatedVramMiB,
    borrowers,
    status,
    startedAt,
    lastUsedAt,
    lastHeartbeatAt,
    controlToken,
  };
}

export class HostRuntimeRegistry {
  readonly path: string;
  readonly lockPath: string;
  private readonly maxLeaseAgeMs: number;
  private readonly staleLockAgeMs: number;
  private readonly lockTimeoutMs: number;
  private readonly now: () => number;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly readCmdline?: (pid: number) => Promise<string | null>;
  private readonly probeLoopback?: (port: number, path: string, apiKey?: string) => Promise<{ status: number; body: string } | null>;
  private readonly customVerifyIdentity?: (entry: HostRegistryInstanceEntry) => Promise<boolean>;

  constructor(opts: HostRuntimeRegistryOptions = {}) {
    this.path = opts.registryPath ? resolve(opts.registryPath) : resolveDefaultHostRegistryPath();
    this.lockPath = `${this.path}.lock`;
    this.maxLeaseAgeMs = opts.maxLeaseAgeMs ?? DEFAULT_MAX_LEASE_AGE_MS;
    this.staleLockAgeMs = opts.staleLockAgeMs ?? DEFAULT_STALE_LOCK_AGE_MS;
    this.lockTimeoutMs = opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.now = opts.now ?? (() => Date.now());
    this.isPidAlive = opts.isPidAlive ?? isProcessAlive;
    this.readCmdline = opts.readCmdline;
    this.probeLoopback = opts.probeLoopback;
    this.customVerifyIdentity = opts.verifyProcessIdentity;
  }

  private ensureParentDir(): void {
    const dir = dirname(this.path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      try {
        chmodSync(dir, 0o700);
      } catch {
        /* best effort on existing/shared dirs */
      }
    }
  }

  private readRawUnlocked(): HostRuntimeRegistryFile {
    if (!existsSync(this.path)) {
      return { version: 1, updatedAt: this.now(), instances: [] };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<HostRuntimeRegistryFile>;
      if (!parsed || typeof parsed !== "object" || parsed.version !== 1 || !Array.isArray(parsed.instances)) {
        return { version: 1, updatedAt: this.now(), instances: [] };
      }
      const instances = parsed.instances
        .map((item) => normalizeEntry(item))
        .filter((item): item is HostRegistryInstanceEntry => item !== null);
      return {
        version: 1,
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : this.now(),
        instances,
      };
    } catch {
      return { version: 1, updatedAt: this.now(), instances: [] };
    }
  }

  private writeAtomicUnlocked(data: HostRuntimeRegistryFile): void {
    this.ensureParentDir();
    const tmp = `${this.path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      try {
        chmodSync(tmp, 0o600);
      } catch {
        /* best effort */
      }
    }
    renameSync(tmp, this.path);
  }

  private pruneFile(file: HostRuntimeRegistryFile, nowMs: number): { file: HostRuntimeRegistryFile; changed: boolean } {
    let changed = false;
    const kept: HostRegistryInstanceEntry[] = [];
    for (const entry of file.instances) {
      if (!this.isPidAlive(entry.pid)) {
        changed = true;
        continue;
      }
      if (entry.status === "unloading" && nowMs - entry.lastHeartbeatAt > 30_000) {
        changed = true;
        continue;
      }
      const liveBorrowers = entry.borrowers.filter(
        (b) => this.isPidAlive(b.borrowerPid) && nowMs - b.acquiredAt <= this.maxLeaseAgeMs,
      );
      if (liveBorrowers.length !== entry.borrowers.length) {
        changed = true;
      }
      kept.push(
        liveBorrowers.length === entry.borrowers.length ? entry : { ...entry, borrowers: liveBorrowers },
      );
    }
    return {
      file: {
        version: 1,
        updatedAt: changed ? nowMs : file.updatedAt,
        instances: kept,
      },
      changed,
    };
  }

  private tryBreakStaleLock(): boolean {
    let raw = "";
    let mtimeMs = 0;
    let initialIno = 0;
    try {
      const st = statSync(this.lockPath);
      mtimeMs = st.mtimeMs;
      initialIno = st.ino;
      raw = readFileSync(this.lockPath, "utf8");
    } catch {
      return false;
    }

    let lockPid = 0;
    let lockCreatedAt = mtimeMs;
    let lockNonce = "";
    try {
      const parsed = JSON.parse(raw) as { pid?: unknown; createdAt?: unknown; nonce?: unknown };
      if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid)) lockPid = parsed.pid;
      if (typeof parsed.createdAt === "number" && Number.isFinite(parsed.createdAt)) lockCreatedAt = parsed.createdAt;
      if (typeof parsed.nonce === "string") lockNonce = parsed.nonce;
    } catch {
      /* corrupt or non-JSON lockfile falls back to mtime age check */
    }

    const nowMs = this.now();
    const ageMs = Math.max(0, nowMs - lockCreatedAt);
    const pidDead = lockPid > 0 && lockPid !== process.pid && !this.isPidAlive(lockPid);
    if (!pidDead && ageMs <= this.staleLockAgeMs) {
      return false;
    }

    // Serialize stale-lock breaking across sibling processes so two breakers never unlink
    // a newly acquired lock created immediately after the first breaker deletes the stale one.
    const breakLockPath = `${this.lockPath}.break`;
    let breakAcquired = false;
    try {
      const bfd = openSync(breakLockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      try {
        writeFileSync(bfd, String(process.pid), "utf8");
      } finally {
        closeSync(bfd);
      }
      breakAcquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EEXIST") {
        try {
          const bst = statSync(breakLockPath);
          if (Math.max(0, this.now() - bst.mtimeMs) > this.staleLockAgeMs) {
            unlinkSync(breakLockPath);
          }
        } catch {
          /* ignore */
        }
      }
      return false;
    }

    try {
      const currentSt = statSync(this.lockPath);
      if (initialIno > 0 && currentSt.ino !== initialIno) {
        return false;
      }
      const currentRaw = readFileSync(this.lockPath, "utf8");
      if (lockNonce ? !currentRaw.includes(lockNonce) : currentRaw !== raw) {
        return false;
      }
      unlinkSync(this.lockPath);
      return true;
    } catch {
      return false;
    } finally {
      if (breakAcquired) {
        try {
          unlinkSync(breakLockPath);
        } catch {
          /* ignore */
        }
      }
    }
  }

  private async withFileLock<T>(fn: () => Promise<T> | T): Promise<T> {
    this.ensureParentDir();
    const nonce = randomBytes(8).toString("hex");
    const deadline = Date.now() + this.lockTimeoutMs;
    let delayMs = 15;
    let acquired = false;

    while (!acquired) {
      try {
        const fd = openSync(this.lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
        try {
          writeFileSync(
            fd,
            JSON.stringify({ pid: process.pid, createdAt: this.now(), nonce }),
            "utf8",
          );
        } finally {
          closeSync(fd);
        }
        acquired = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "EEXIST") {
          throw err;
        }
        if (this.tryBreakStaleLock()) {
          continue;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`Timed out waiting for host runtime registry lock (${this.lockPath}).`);
        }
        await new Promise((r) => setTimeout(r, Math.min(delayMs, remaining)));
        delayMs = Math.min(100, Math.round(delayMs * 1.4));
      }
    }

    try {
      return await fn();
    } finally {
      try {
        const current = readFileSync(this.lockPath, "utf8");
        if (current.includes(nonce)) {
          unlinkSync(this.lockPath);
        }
      } catch {
        /* already removed */
      }
    }
  }

  readLiveEntriesSync(): HostRegistryInstanceEntry[] {
    const raw = this.readRawUnlocked();
    return this.pruneFile(raw, this.now()).file.instances;
  }

  async readLiveEntries(opts?: { persistPruned?: boolean }): Promise<HostRegistryInstanceEntry[]> {
    if (!opts?.persistPruned) {
      return this.readLiveEntriesSync();
    }
    return this.withFileLock(() => {
      const raw = this.readRawUnlocked();
      const { file, changed } = this.pruneFile(raw, this.now());
      if (changed) {
        this.writeAtomicUnlocked(file);
      }
      return file.instances;
    });
  }

  async mutate<T>(fn: (entries: HostRegistryInstanceEntry[], nowMs: number) => {
    entries: HostRegistryInstanceEntry[];
    changed?: boolean;
    result: T;
  }): Promise<T> {
    return this.withFileLock(() => {
      const nowMs = this.now();
      const pruned = this.pruneFile(this.readRawUnlocked(), nowMs);
      const outcome = fn(pruned.file.instances, nowMs);
      const shouldWrite = pruned.changed || outcome.changed !== false;
      if (shouldWrite) {
        this.writeAtomicUnlocked({
          version: 1,
          updatedAt: nowMs,
          instances: outcome.entries,
        });
      }
      return outcome.result;
    });
  }

  async upsertInstance(entry: HostRegistryInstanceEntry): Promise<void> {
    await this.mutate((entries) => {
      const filtered = entries.filter(
        (e) => !(e.instanceKey === entry.instanceKey || (e.pid === entry.pid && e.port === entry.port)),
      );
      filtered.push({
        ...entry,
        aliases: [...new Set(entry.aliases)],
        gpuIds: [...entry.gpuIds],
        borrowers: [...entry.borrowers],
      });
      return { entries: filtered, changed: true, result: undefined };
    });
  }

  async removeInstance(instanceKey: string, pid?: number | null): Promise<boolean> {
    return this.mutate((entries) => {
      const next = entries.filter((e) => {
        if (e.instanceKey !== instanceKey) return true;
        if (pid !== undefined && pid !== null && e.pid !== pid) return true;
        return false;
      });
      return {
        entries: next,
        changed: next.length !== entries.length,
        result: next.length !== entries.length,
      };
    });
  }

  async adoptInstance(
    instanceKey: string,
    expectedOldOwnerPid: number,
    newOwner: { ownerPid: number; ownerPort: number | null; ownerDataDir: string; controlToken?: string },
  ): Promise<HostRegistryInstanceEntry | null> {
    return this.mutate((entries, nowMs) => {
      let adopted: HostRegistryInstanceEntry | null = null;
      const next = entries.map((e) => {
        if (e.instanceKey !== instanceKey) return e;
        if (e.ownerPid !== expectedOldOwnerPid && this.isPidAlive(e.ownerPid)) {
          return e;
        }
        adopted = {
          ...e,
          ownerPid: newOwner.ownerPid,
          ownerPort: newOwner.ownerPort,
          ownerDataDir: newOwner.ownerDataDir,
          controlToken: newOwner.controlToken ?? e.controlToken,
          lastHeartbeatAt: nowMs,
        };
        return adopted;
      });
      return { entries: next, changed: adopted !== null, result: adopted };
    });
  }

  async acquireBorrowerLease(
    instanceKey: string,
    borrowerPid = process.pid,
  ): Promise<{ leaseId: string; entry: HostRegistryInstanceEntry } | null> {
    return this.mutate((entries, nowMs) => {
      const leaseId = randomBytes(12).toString("hex");
      let matched: HostRegistryInstanceEntry | null = null;
      const next = entries.map((e) => {
        if (e.instanceKey !== instanceKey || e.status !== "ready") return e;
        const updated: HostRegistryInstanceEntry = {
          ...e,
          lastUsedAt: nowMs,
          borrowers: [...e.borrowers, { borrowerPid, leaseId, acquiredAt: nowMs }],
        };
        matched = updated;
        return updated;
      });
      return {
        entries: next,
        changed: matched !== null,
        result: matched ? { leaseId, entry: matched } : null,
      };
    });
  }

  async releaseBorrowerLease(instanceKey: string, leaseId: string): Promise<boolean> {
    return this.mutate((entries, nowMs) => {
      let released = false;
      const next = entries.map((e) => {
        if (e.instanceKey !== instanceKey) return e;
        const filtered = e.borrowers.filter((b) => b.leaseId !== leaseId);
        if (filtered.length === e.borrowers.length) return e;
        released = true;
        return { ...e, lastUsedAt: nowMs, borrowers: filtered };
      });
      return { entries: next, changed: released, result: released };
    });
  }

  async releaseAllBorrowersForPid(borrowerPid = process.pid): Promise<number> {
    return this.mutate((entries) => {
      let count = 0;
      const next = entries.map((e) => {
        const filtered = e.borrowers.filter((b) => b.borrowerPid !== borrowerPid);
        if (filtered.length === e.borrowers.length) return e;
        count += e.borrowers.length - filtered.length;
        return { ...e, borrowers: filtered };
      });
      return { entries: next, changed: count > 0, result: count };
    });
  }

  async touchHeartbeats(ownedInstanceKeys: readonly string[], ownerPort: number | null): Promise<void> {
    if (ownedInstanceKeys.length === 0) return;
    const keySet = new Set(ownedInstanceKeys);
    await this.mutate((entries, nowMs) => {
      let changed = false;
      const next = entries.map((e) => {
        if (!keySet.has(e.instanceKey) || e.ownerPid !== process.pid) return e;
        changed = true;
        return { ...e, ownerPort, lastHeartbeatAt: nowMs };
      });
      return { entries: next, changed, result: undefined };
    });
  }

  async verifyIdentity(entry: HostRegistryInstanceEntry): Promise<boolean> {
    return verifyBackendProcessIdentity(entry, {
      isPidAlive: this.isPidAlive,
      readCmdline: this.readCmdline,
      probeLoopback: this.probeLoopback,
      customVerifier: this.customVerifyIdentity,
    });
  }
}
