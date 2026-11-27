import { createHash, randomBytes } from "node:crypto";
import { safeEqual } from "../admission.js";
import type { MemoryStore } from "../assistant/store.js";

/**
 * Persistent paired device store and ephemeral single-use pairing code manager.
 *
 * Security invariants:
 * - Only SHA-256 hashes of device bearer tokens and pairing codes are retained.
 * - Pairing codes are single-use, expire in 5 minutes, and purge after 5 failed attempts.
 * - `paired_devices` stays outside `MemoryStore.WIPE_TABLES` so paired devices remain
 *   authenticated after a memory wipe and receive the updated `wipeBefore` epoch.
 */

export interface PairedDeviceRecord {
  deviceId: string;
  name: string;
  platform: string;
  publicKey: string | null;
  createdAt: number;
  lastSeenAt: number;
  revokedAt: number | null;
  syncCursor: number;
}

export interface PairedDeviceView {
  deviceId: string;
  name: string;
  platform: string;
  createdAt: number;
  lastSeenAt: number;
  revokedAt?: number;
}

interface PairingChallenge {
  id: string;
  codeHash: string;
  expiresAt: number;
  attempts: number;
}

const PAIR_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const PAIR_CODE_TTL_MS = 5 * 60_000;
const MAX_ACTIVE_CHALLENGES = 8;
const MAX_PAIR_ATTEMPTS = 5;
const LAST_SEEN_THROTTLE_MS = 60_000;

export function hashCompanionSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

export function normalizePairCode(raw: string): string {
  return raw.replace(/[\s-]+/g, "").toUpperCase();
}

export function generatePairCode(): string {
  const bytes = randomBytes(8);
  let raw = "";
  for (let i = 0; i < 8; i += 1) {
    raw += PAIR_ALPHABET[(bytes[i] as number) % PAIR_ALPHABET.length];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

function toDeviceRecord(row: Record<string, unknown>): PairedDeviceRecord {
  return {
    deviceId: String(row.device_id),
    name: String(row.name),
    platform: String(row.platform),
    publicKey: row.public_key === null || row.public_key === undefined ? null : String(row.public_key),
    createdAt: Number(row.created_at),
    lastSeenAt: Number(row.last_seen_at),
    revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : Number(row.revoked_at),
    syncCursor: Number(row.sync_cursor ?? 0),
  };
}

export class CompanionDeviceStore {
  private readonly challenges = new Map<string, PairingChallenge>();
  private readonly lastSeenWrites = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  ensureServerId(store: MemoryStore): string {
    const existing = store.getMeta("companion_server_id");
    if (existing && existing.trim() !== "") return existing;
    const generated = `srv_${randomBytes(12).toString("hex")}`;
    store.write(() => {
      store.run("INSERT OR IGNORE INTO assistant_meta (key, value) VALUES ('companion_server_id', ?)", [generated]);
    });
    return store.getMeta("companion_server_id") ?? generated;
  }

  readServerId(store: MemoryStore | null): string | null {
    if (!store) return null;
    const existing = store.getMeta("companion_server_id");
    return existing && existing.trim() !== "" ? existing : null;
  }

  createPairingChallenge(): { pairCode: string; expiresAt: number } {
    const now = this.now();
    this.pruneChallenges(now);
    while (this.challenges.size >= MAX_ACTIVE_CHALLENGES) {
      const oldestKey = this.challenges.keys().next().value;
      if (!oldestKey) break;
      this.challenges.delete(oldestKey);
    }
    const pairCode = generatePairCode();
    const expiresAt = now + PAIR_CODE_TTL_MS;
    const id = randomBytes(8).toString("hex");
    this.challenges.set(id, {
      id,
      codeHash: hashCompanionSecret(normalizePairCode(pairCode)),
      expiresAt,
      attempts: 0,
    });
    return { pairCode, expiresAt };
  }

  consumePairingChallenge(rawCode: string): boolean {
    const now = this.now();
    this.pruneChallenges(now);
    const normalized = normalizePairCode(rawCode);
    if (normalized.length < 6 || normalized.length > 32) {
      this.noteFailedAttempt();
      return false;
    }
    const candidateHash = hashCompanionSecret(normalized);
    for (const [id, ch] of this.challenges) {
      if (ch.expiresAt <= now) {
        this.challenges.delete(id);
        continue;
      }
      if (safeEqual(candidateHash, ch.codeHash)) {
        this.challenges.delete(id);
        return true;
      }
    }
    this.noteFailedAttempt();
    return false;
  }

  private pruneChallenges(now: number): void {
    for (const [id, ch] of this.challenges) {
      if (ch.expiresAt <= now || ch.attempts >= MAX_PAIR_ATTEMPTS) {
        this.challenges.delete(id);
      }
    }
  }

  private noteFailedAttempt(): void {
    for (const [id, ch] of this.challenges) {
      ch.attempts += 1;
      if (ch.attempts >= MAX_PAIR_ATTEMPTS) {
        this.challenges.delete(id);
      }
    }
  }

  registerDevice(
    store: MemoryStore,
    input: { name: string; platform: string; publicKey?: string | null },
  ): { device: PairedDeviceRecord; deviceToken: string } {
    const now = this.now();
    const deviceId = `dev_${randomBytes(12).toString("hex")}`;
    const deviceToken = `anc_dev_${randomBytes(32).toString("base64url")}`;
    const tokenHash = hashCompanionSecret(deviceToken);
    const cleanName = input.name.trim().slice(0, 80) || "Android Companion";
    const cleanPlatform = input.platform.trim().slice(0, 40) || "android";
    const cleanPublicKey = input.publicKey ? input.publicKey.trim().slice(0, 1024) : null;

    store.write(() => {
      store.run(
        `INSERT INTO paired_devices (device_id, name, platform, token_hash, public_key, created_at, last_seen_at, revoked_at, sync_cursor)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0)`,
        [deviceId, cleanName, cleanPlatform, tokenHash, cleanPublicKey, now, now],
      );
    });
    this.lastSeenWrites.set(deviceId, now);
    const row = store.get("SELECT * FROM paired_devices WHERE device_id = ?", [deviceId]);
    if (!row) {
      throw new Error("Failed to persist paired device.");
    }
    return { device: toDeviceRecord(row), deviceToken };
  }

  authenticateToken(store: MemoryStore | null, bearerToken: string): PairedDeviceRecord | null {
    if (!store || store.schema().version < 10) return null;
    if (!bearerToken.startsWith("anc_dev_")) return null;
    const tokenHash = hashCompanionSecret(bearerToken);
    const row = store.get(
      "SELECT * FROM paired_devices WHERE token_hash = ? AND revoked_at IS NULL LIMIT 1",
      [tokenHash],
    );
    if (!row) return null;
    const device = toDeviceRecord(row);
    this.touchLastSeen(store, device.deviceId);
    return device;
  }

  touchLastSeen(store: MemoryStore, deviceId: string): void {
    const now = this.now();
    const prev = this.lastSeenWrites.get(deviceId) ?? 0;
    if (now - prev < LAST_SEEN_THROTTLE_MS) return;
    this.lastSeenWrites.set(deviceId, now);
    try {
      store.write(() => {
        store.run("UPDATE paired_devices SET last_seen_at = ? WHERE device_id = ? AND revoked_at IS NULL", [now, deviceId]);
      });
    } catch {
      /* best-effort presence update */
    }
  }

  updateSyncCursor(store: MemoryStore, deviceId: string, cursor: number): void {
    if (store.schema().version < 10) return;
    const now = this.now();
    this.lastSeenWrites.set(deviceId, now);
    store.write(() => {
      store.run(
        "UPDATE paired_devices SET last_seen_at = ?, sync_cursor = MAX(sync_cursor, ?) WHERE device_id = ? AND revoked_at IS NULL",
        [now, Math.max(0, Math.floor(cursor)), deviceId],
      );
    });
  }

  listDevices(store: MemoryStore | null): PairedDeviceView[] {
    if (!store || store.schema().version < 10) return [];
    const rows = store.all("SELECT * FROM paired_devices ORDER BY revoked_at IS NOT NULL ASC, last_seen_at DESC, created_at DESC");
    return rows.map((r) => {
      const rec = toDeviceRecord(r);
      return {
        deviceId: rec.deviceId,
        name: rec.name,
        platform: rec.platform,
        createdAt: rec.createdAt,
        lastSeenAt: rec.lastSeenAt,
        ...(rec.revokedAt !== null ? { revokedAt: rec.revokedAt } : {}),
      };
    });
  }

  hasDevice(store: MemoryStore | null, deviceId: string): boolean {
    if (!store || store.schema().version < 10) return false;
    return Boolean(store.get("SELECT 1 AS ok FROM paired_devices WHERE device_id = ? LIMIT 1", [deviceId]));
  }

  revokeDevice(store: MemoryStore | null, deviceId: string): boolean {
    if (!store || store.schema().version < 10) return false;
    const existing = store.get("SELECT device_id, revoked_at FROM paired_devices WHERE device_id = ?", [deviceId]);
    if (!existing) return false;
    const now = this.now();
    if (existing.revoked_at === null || existing.revoked_at === undefined) {
      store.write(() => {
        store.run("UPDATE paired_devices SET revoked_at = ? WHERE device_id = ?", [now, deviceId]);
      });
    }
    this.lastSeenWrites.delete(deviceId);
    return true;
  }

  clearEphemeral(): void {
    this.challenges.clear();
    this.lastSeenWrites.clear();
  }
}
