import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isLoopbackBind } from "../admission.js";
import type { CompanionSyncTurnInput } from "../assistant/companionSync.js";
import type { MemoryStore } from "../assistant/store.js";
import { FileSecretStore, normalizeMasterKey } from "../connectors/secrets.js";
import {
  CloudSyncClient,
  createHttpCloudSyncTransport,
  type CloudSyncResult,
  type CloudSyncTransport,
  type OutboundTurnRecord,
} from "./syncClient.js";

/**
 * Operational coordinator for hybrid offline Desktop <-> Ancilla Cloud synchronization.
 *
 * Security & operational invariants:
 * - Stores paired `deviceToken` (`anc_dev_...`) in `cloud-sync-secrets.json` encrypted with
 *   AES-256-GCM via `FileSecretStore` whenever a master key is active — never in plaintext
 *   `cloud-sync.json`, never in HTTP responses, and redacted from all error logs.
 * - Requires HTTPS for remote Ancilla Cloud URLs (plain HTTP permitted only for loopback hosts
 *   such as `http://127.0.0.1:<port>` during local testing).
 * - Runs application-level delta synchronization (`CloudSyncClient`) on demand and on an optional
 *   background timer; never copies raw SQLite database files across machines.
 */

const SECRET_KEY_DEVICE_TOKEN = "cloud_device_token";
const DEFAULT_SYNC_INTERVAL_MS = 30_000;
const MIN_SYNC_INTERVAL_MS = 5_000;
const MAX_SYNC_INTERVAL_MS = 3_600_000;

export interface PersistedCloudSyncConfig {
  version: 1;
  serverUrl: string;
  serverId: string | null;
  deviceId: string;
  deviceName: string;
  autoSync: boolean;
  intervalMs: number;
  pairedAt: number;
  lastSyncedAt: number | null;
  lastError: string | null;
}

export interface CloudSyncStatusView {
  paired: boolean;
  serverUrl: string | null;
  serverId: string | null;
  deviceId: string | null;
  deviceName: string | null;
  autoSync: boolean;
  intervalMs: number;
  encryptedToken: boolean;
  cursor: { serverSeq: number; sessionCursor: number };
  outboxCount: number;
  syncing: boolean;
  lastSyncedAt: number | null;
  lastError: string | null;
  lastResult: Omit<CloudSyncResult, "committed"> | null;
}

export interface CloudSyncManagerDeps {
  dataDir: string | null;
  store: () => MemoryStore;
  masterKey?: Buffer | Uint8Array | null;
  fetchImpl?: typeof fetch;
  transport?: CloudSyncTransport;
  now?: () => number;
  log?: (line: string) => void;
}

export function validateCloudSyncServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("serverUrl is required.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("serverUrl must be a valid URL (e.g. https://ancilla-cloud.tailnet.ts.net).");
  }
  if (parsed.username || parsed.password) {
    throw new Error("serverUrl must not contain embedded username or password credentials.");
  }
  if (parsed.protocol === "https:") {
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  }
  if (parsed.protocol === "http:" && isLoopbackBind(parsed.hostname)) {
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  }
  throw new Error("serverUrl must use https:// (http:// is allowed only for loopback addresses).");
}

function clampIntervalMs(raw: unknown, fallback = DEFAULT_SYNC_INTERVAL_MS): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(MIN_SYNC_INTERVAL_MS, Math.min(MAX_SYNC_INTERVAL_MS, Math.floor(raw)));
}

function redactSecret(text: string, secret: string | null): string {
  if (!secret || secret.length < 8) return text;
  return text.split(secret).join("[redacted]");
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

const MAX_BACKOFF_MS = 300_000;
const BOOT_SYNC_DELAY_MS = 1_000;

export class CloudSyncManager {
  private readonly configPath: string | null;
  private readonly secretsPath: string | null;
  private readonly secrets: FileSecretStore;
  private readonly encryptedToken: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly transport: CloudSyncTransport;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  private config: PersistedCloudSyncConfig | null = null;
  private configLoaded = false;
  private configSig: string | null = null;
  private secretsSig: string | null = null;
  private pairingEpoch = 0;
  private consecutiveFailures = 0;
  private loopActive = false;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<CloudSyncResult> | null = null;
  private lastResult: Omit<CloudSyncResult, "committed"> | null = null;

  constructor(private readonly deps: CloudSyncManagerDeps) {
    const dir = deps.dataDir && deps.dataDir !== ":memory:" ? deps.dataDir : null;
    this.configPath = dir ? join(dir, "cloud-sync.json") : null;
    this.secretsPath = dir ? join(dir, "cloud-sync-secrets.json") : null;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => undefined);
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.transport = deps.transport ?? createHttpCloudSyncTransport(this.fetchImpl);
    const normalizedKey = normalizeMasterKey(deps.masterKey);
    this.encryptedToken = normalizedKey !== null;
    this.secrets = new FileSecretStore(
      this.secretsPath,
      this.now,
      this.log,
      normalizedKey,
    );
  }

  private client(): CloudSyncClient {
    return new CloudSyncClient(this.deps.store(), this.transport, this.now);
  }

  private loadConfig(): PersistedCloudSyncConfig | null {
    const currentSig = fileSignature(this.configPath);
    if (this.configLoaded && (!this.configPath || currentSig === this.configSig)) {
      return this.config;
    }
    this.configLoaded = true;
    this.configSig = currentSig;
    if (!this.configPath || !existsSync(this.configPath)) {
      this.config = null;
      return null;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.configPath, "utf8")) as Partial<PersistedCloudSyncConfig>;
      if (
        parsed &&
        parsed.version === 1 &&
        typeof parsed.serverUrl === "string" &&
        typeof parsed.deviceId === "string" &&
        parsed.serverUrl.trim().length > 0 &&
        parsed.deviceId.trim().length > 0
      ) {
        this.config = {
          version: 1,
          serverUrl: parsed.serverUrl.trim().replace(/\/+$/, ""),
          serverId: typeof parsed.serverId === "string" ? parsed.serverId : null,
          deviceId: parsed.deviceId.trim(),
          deviceName: typeof parsed.deviceName === "string" && parsed.deviceName.trim() ? parsed.deviceName.trim() : "Ancilla Desktop",
          autoSync: parsed.autoSync !== false,
          intervalMs: clampIntervalMs(parsed.intervalMs),
          pairedAt: typeof parsed.pairedAt === "number" ? parsed.pairedAt : this.now(),
          lastSyncedAt: typeof parsed.lastSyncedAt === "number" ? parsed.lastSyncedAt : null,
          lastError: typeof parsed.lastError === "string" ? parsed.lastError : null,
        };
      } else {
        this.config = null;
      }
    } catch {
      this.log("cloud-sync: could not read cloud-sync.json; treating as unpaired");
      this.config = null;
    }
    return this.config;
  }

  private saveConfig(next: PersistedCloudSyncConfig | null): void {
    this.config = next;
    this.configLoaded = true;
    if (!this.configPath) return;
    if (next === null) {
      rmSync(this.configPath, { force: true });
      this.configSig = null;
      return;
    }
    mkdirSync(dirname(this.configPath), { recursive: true, mode: 0o700 });
    const tmp = `${this.configPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    renameSync(tmp, this.configPath);
    try {
      chmodSync(this.configPath, 0o600);
    } catch {
      /* Windows NTFS */
    }
    this.configSig = fileSignature(this.configPath);
  }

  private activePairing(): { config: PersistedCloudSyncConfig; deviceToken: string } | null {
    const cfg = this.loadConfig();
    if (!cfg) return null;
    const currentSecretSig = fileSignature(this.secretsPath);
    if (this.secretsPath && currentSecretSig !== this.secretsSig) {
      this.secrets.reload();
      this.secretsSig = currentSecretSig;
    }
    const token = this.secrets.get(SECRET_KEY_DEVICE_TOKEN);
    if (!token) return null;
    return { config: cfg, deviceToken: token };
  }

  status(): CloudSyncStatusView {
    const pairing = this.activePairing();
    const client = this.client();
    const cursor = client.getCursor();
    const outboxCount = client.getOutbox().length;
    return {
      paired: pairing !== null,
      serverUrl: pairing?.config.serverUrl ?? null,
      serverId: pairing?.config.serverId ?? null,
      deviceId: pairing?.config.deviceId ?? null,
      deviceName: pairing?.config.deviceName ?? null,
      autoSync: pairing?.config.autoSync ?? false,
      intervalMs: pairing?.config.intervalMs ?? DEFAULT_SYNC_INTERVAL_MS,
      encryptedToken: this.encryptedToken,
      cursor,
      outboxCount,
      syncing: this.inFlight !== null,
      lastSyncedAt: pairing?.config.lastSyncedAt ?? null,
      lastError: pairing?.config.lastError ?? null,
      lastResult: this.lastResult,
    };
  }

  async pair(opts: {
    serverUrl: string;
    pairCode: string;
    name?: string;
    autoSync?: boolean;
    intervalMs?: number;
    syncNow?: boolean;
  }): Promise<{ status: CloudSyncStatusView; sync?: CloudSyncResult }> {
    const serverUrl = validateCloudSyncServerUrl(opts.serverUrl);
    const pairCode = opts.pairCode.trim();
    if (!pairCode) {
      throw new Error("pairCode is required.");
    }
    const deviceName = opts.name?.trim() || "Ancilla Desktop";
    const client = this.client();
    const paired = await client.pairWithCloud({
      serverUrl,
      pairCode,
      name: deviceName,
      platform: "desktop",
    });

    client.prepareForServer(paired.serverId || null);
    client.initializeLocalTurnWatermark();
    this.pairingEpoch += 1;
    this.consecutiveFailures = 0;
    this.secrets.set(SECRET_KEY_DEVICE_TOKEN, paired.deviceToken);
    this.secretsSig = fileSignature(this.secretsPath);
    const nextConfig: PersistedCloudSyncConfig = {
      version: 1,
      serverUrl,
      serverId: paired.serverId || null,
      deviceId: paired.deviceId,
      deviceName,
      autoSync: opts.autoSync !== false,
      intervalMs: clampIntervalMs(opts.intervalMs),
      pairedAt: this.now(),
      lastSyncedAt: null,
      lastError: null,
    };
    this.saveConfig(nextConfig);

    // Arm background auto-sync BEFORE awaiting the initial sync so transient network errors still retry.
    if (nextConfig.autoSync) {
      this.startLoop();
    } else {
      this.stopLoop();
    }

    let syncResult: CloudSyncResult | undefined;
    if (opts.syncNow !== false) {
      syncResult = (await this.syncNow()).result;
    }

    return {
      status: this.status(),
      ...(syncResult ? { sync: syncResult } : {}),
    };
  }

  async syncNow(opts: { captureLocalTurns?: boolean; maxPages?: number } = {}): Promise<{
    result: CloudSyncResult;
    status: CloudSyncStatusView;
  }> {
    if (this.inFlight) {
      const result = await this.inFlight;
      return { result, status: this.status() };
    }
    const pairing = this.activePairing();
    if (!pairing) {
      throw new Error("This desktop instance is not paired with an Ancilla Cloud server.");
    }
    const epoch = this.pairingEpoch;
    const deviceId = pairing.config.deviceId;

    const job = (async () => {
      try {
        const res = await this.client().syncOnce({
          serverUrl: pairing.config.serverUrl,
          deviceId,
          deviceToken: pairing.deviceToken,
          captureLocalTurns: opts.captureLocalTurns !== false,
          ...(opts.maxPages !== undefined ? { maxPages: opts.maxPages } : {}),
        });
        this.consecutiveFailures = 0;
        const { committed: _committed, ...summary } = res;
        // Guard against concurrent unpair() or updateConfig() mutating config while network I/O was in flight.
        if (epoch === this.pairingEpoch && this.config !== null && this.config.deviceId === deviceId) {
          this.lastResult = summary;
          this.saveConfig({
            ...this.config,
            lastSyncedAt: this.now(),
            lastError: null,
          });
        }
        return res;
      } catch (error) {
        this.consecutiveFailures += 1;
        const rawMsg = error instanceof Error ? error.message : String(error);
        const safeMsg = redactSecret(rawMsg, pairing.deviceToken).slice(0, 300);
        if (epoch === this.pairingEpoch && this.config !== null && this.config.deviceId === deviceId) {
          this.saveConfig({
            ...this.config,
            lastError: safeMsg,
          });
        }
        this.log(`cloud-sync: sync failed: ${safeMsg}`);
        throw new Error(safeMsg);
      } finally {
        this.inFlight = null;
      }
    })();

    this.inFlight = job;
    const result = await job;
    return { result, status: this.status() };
  }

  queueOfflineTurn(
    input: Omit<CompanionSyncTurnInput, "clientTurnId" | "parentServerSeq"> & { clientTurnId?: string },
  ): { turn: OutboundTurnRecord; outboxCount: number } {
    const client = this.client();
    const turn = client.queueOfflineTurn(input);
    return { turn, outboxCount: client.getOutbox().length };
  }

  updateConfig(patch: { autoSync?: boolean; intervalMs?: number }): CloudSyncStatusView {
    const pairing = this.activePairing();
    if (!pairing) {
      throw new Error("This desktop instance is not paired with an Ancilla Cloud server.");
    }
    const next: PersistedCloudSyncConfig = {
      ...pairing.config,
      ...(typeof patch.autoSync === "boolean" ? { autoSync: patch.autoSync } : {}),
      ...(patch.intervalMs !== undefined ? { intervalMs: clampIntervalMs(patch.intervalMs, pairing.config.intervalMs) } : {}),
    };
    this.consecutiveFailures = 0;
    this.saveConfig(next);
    if (next.autoSync) {
      this.startLoop();
    } else {
      this.stopLoop();
    }
    return this.status();
  }

  async unpair(opts: { revokeRemote?: boolean } = {}): Promise<{ ok: true; unpaired: true; remoteRevoked: boolean }> {
    this.stopLoop();
    this.pairingEpoch += 1;
    this.consecutiveFailures = 0;
    const pairing = this.activePairing();
    let remoteRevoked = false;
    if (pairing && opts.revokeRemote !== false) {
      try {
        const res = await this.fetchImpl(
          `${pairing.config.serverUrl}/api/companion/devices/${encodeURIComponent(pairing.config.deviceId)}/revoke`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${pairing.deviceToken}`,
              "Content-Type": "application/json",
            },
            body: "{}",
            signal: AbortSignal.timeout(5_000),
          },
        );
        remoteRevoked = res.ok;
      } catch {
        // Offline unpair still cleans local credentials cleanly.
      }
    }
    this.secrets.delete(SECRET_KEY_DEVICE_TOKEN);
    this.secretsSig = fileSignature(this.secretsPath);
    this.saveConfig(null);
    this.lastResult = null;
    return { ok: true, unpaired: true, remoteRevoked };
  }

  startAutoSyncIfConfigured(): void {
    const pairing = this.activePairing();
    if (pairing?.config.autoSync) {
      this.startLoop(Math.min(BOOT_SYNC_DELAY_MS, pairing.config.intervalMs));
    }
  }

  private nextBackoffDelayMs(baseIntervalMs: number): number {
    if (this.consecutiveFailures <= 0) return baseIntervalMs;
    const multiplier = 2 ** Math.min(this.consecutiveFailures, 4);
    return Math.min(Math.max(baseIntervalMs, MAX_BACKOFF_MS), baseIntervalMs * multiplier);
  }

  private scheduleNextTick(delayMs?: number): void {
    if (this.closed || !this.loopActive) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const pairing = this.activePairing();
    if (!pairing || !pairing.config.autoSync) {
      this.loopActive = false;
      return;
    }
    const waitMs = delayMs ?? this.nextBackoffDelayMs(pairing.config.intervalMs);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.closed || !this.loopActive) return;
      if (this.inFlight) {
        this.scheduleNextTick();
        return;
      }
      void this.syncNow()
        .catch(() => undefined)
        .finally(() => {
          this.scheduleNextTick();
        });
    }, Math.max(10, waitMs));
    this.timer.unref?.();
  }

  private startLoop(initialDelayMs?: number): void {
    this.stopLoop();
    if (this.closed) return;
    const pairing = this.activePairing();
    if (!pairing || !pairing.config.autoSync) return;
    this.loopActive = true;
    this.scheduleNextTick(initialDelayMs);
  }

  private stopLoop(): void {
    this.loopActive = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  close(): void {
    this.closed = true;
    this.stopLoop();
  }
}
