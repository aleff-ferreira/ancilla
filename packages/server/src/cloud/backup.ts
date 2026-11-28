import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { normalizeMasterKey } from "../connectors/secrets.js";

/**
 * Atomic, encrypted, integrity-verified backup and disaster recovery engine for Ancilla Cloud.
 *
 * Architectural invariants:
 * - Zero native `.node` addons: uses Node's built-in `node:sqlite` (`VACUUM INTO`) and `node:crypto`.
 * - Preserves strict database isolation between `assistant.db` and `ancilla.db` — each database is
 *   snapshotted independently via SQLite `VACUUM INTO` (safe while live under WAL mode) and verified
 *   with `PRAGMA integrity_check` before sealing AND again during restore drills.
 * - Refuses to bundle plaintext secret stores (`connectors/secrets.json`, `provider-secrets.json`,
 *   `voice-secrets.json`, `embedding-secrets.json`); only AES-256-GCM v2 secret envelopes may be
 *   included when `includeEncryptedSecrets` is true.
 * - Encrypts the entire backup payload with AES-256-GCM using a dedicated backup key (separate from
 *   the runtime master key) and binds every entry to its SHA-256 checksum inside the authenticated
 *   ciphertext envelope.
 */

export const BACKUP_FORMAT = "ancilla.cloud.backup.v1";

const SQLITE_DBS = ["assistant.db", "ancilla.db"] as const;
const CONFIG_FILES = [
  "runtime.json",
  "voice.json",
  "embeddings.json",
  "cloud-sync.json",
  "connectors/connectors.json",
  "connectors/gce-policy.json",
  "connectors/gce-leases.json",
  "connectors/ssh-hosts.json",
] as const;
const SECRET_FILES = [
  "connectors/secrets.json",
  "provider-secrets.json",
  "voice-secrets.json",
  "embedding-secrets.json",
  "cloud-sync-secrets.json",
] as const;

export interface BackupFileEntry {
  name: string;
  kind: "sqlite" | "config" | "encrypted_secret";
  bytes: number;
  sha256: string;
  schemaVersion?: number;
}

export interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  backupId: string;
  createdAt: number;
  createdAtIso: string;
  files: BackupFileEntry[];
  excludedPlaintextSecrets: string[];
}

interface EncryptedBackupEnvelope {
  format: typeof BACKUP_FORMAT;
  backupId: string;
  createdAt: number;
  alg: "aes-256-gcm";
  iv: string;
  tag: string;
  ciphertext: string;
  archiveSha256: string;
}

interface BackupPayload {
  manifest: BackupManifest;
  blobs: Record<string, string>; // filename -> base64 bytes
}

export interface BackupOptions {
  dataDir: string;
  outputDir: string;
  backupKey: Buffer | Uint8Array | string;
  includeEncryptedSecrets?: boolean;
  now?: () => number;
}

export interface BackupResult {
  backupId: string;
  archivePath: string;
  manifestPath: string;
  manifest: BackupManifest;
  archiveBytes: number;
  archiveSha256: string;
}

export interface VerifyResult {
  ok: boolean;
  backupId: string;
  manifest: BackupManifest;
  checkedDatabases: Array<{ name: string; integrity: string; schemaVersion: number; bytes: number }>;
}

export interface RestoreOptions {
  archivePath: string;
  targetDir: string;
  backupKey: Buffer | Uint8Array | string;
  createRollbackCopy?: boolean;
}

export interface RestoreResult {
  ok: true;
  backupId: string;
  restoredFiles: string[];
  rollbackDir: string | null;
  verifiedDatabases: Array<{ name: string; integrity: string; schemaVersion: number }>;
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function isEncryptedSecretEnvelope(rawBytes: Buffer): boolean {
  try {
    const parsed = JSON.parse(rawBytes.toString("utf8")) as Record<string, unknown>;
    return parsed?.version === 2 && parsed?.alg === "aes-256-gcm" && typeof parsed?.ciphertext === "string";
  } catch {
    return false;
  }
}

function escapeSqlString(filePath: string): string {
  return filePath.replace(/'/g, "''");
}

function snapshotSqlite(srcPath: string, dstPath: string): { integrity: string; schemaVersion: number } {
  const db = new DatabaseSync(srcPath, { readOnly: false });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec(`VACUUM INTO '${escapeSqlString(dstPath)}'`);
  } finally {
    db.close();
  }
  return verifySqliteFile(dstPath);
}

export function verifySqliteFile(dbPath: string): { integrity: string; schemaVersion: number } {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const checkRow = db.prepare("PRAGMA integrity_check").get() as { integrity_check?: string } | undefined;
    const integrity = String(checkRow?.integrity_check ?? "unknown");
    if (integrity.toLowerCase() !== "ok") {
      throw new Error(`SQLite integrity_check failed for ${basename(dbPath)}: ${integrity}`);
    }
    const verRow = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
    return { integrity, schemaVersion: Number(verRow?.user_version ?? 0) };
  } finally {
    db.close();
  }
}

function requireKey(raw: Buffer | Uint8Array | string): Buffer {
  const key = normalizeMasterKey(raw);
  if (!key) {
    throw new Error("Backup encryption requires a >= 16 byte key (64 hex chars, 32-byte base64, or passphrase).");
  }
  return key;
}

/**
 * Captures a hot, consistent, integrity-checked, AES-256-GCM encrypted backup of an Ancilla data directory.
 */
export function createEncryptedBackup(opts: BackupOptions): BackupResult {
  const key = requireKey(opts.backupKey);
  const dataDir = resolve(opts.dataDir);
  const outputDir = resolve(opts.outputDir);
  const now = (opts.now ?? Date.now)();
  const iso = new Date(now).toISOString();
  const stamp = iso.replace(/[:.]/g, "-");
  const backupId = `ancilla-backup-${stamp}-${randomBytes(3).toString("hex")}`;

  mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  const stageDir = join(tmpdir(), `${backupId}-stage`);
  mkdirSync(stageDir, { recursive: true, mode: 0o700 });

  const files: BackupFileEntry[] = [];
  const blobs: Record<string, string> = {};
  const excludedPlaintextSecrets: string[] = [];

  try {
    for (const dbName of SQLITE_DBS) {
      const src = join(dataDir, dbName);
      if (!existsSync(src)) continue;
      const snapPath = join(stageDir, dbName);
      const { schemaVersion } = snapshotSqlite(src, snapPath);
      const bytes = readFileSync(snapPath);
      files.push({
        name: dbName,
        kind: "sqlite",
        bytes: bytes.length,
        sha256: sha256Hex(bytes),
        schemaVersion,
      });
      blobs[dbName] = bytes.toString("base64");
    }

    for (const cfgName of CONFIG_FILES) {
      const src = join(dataDir, cfgName);
      if (!existsSync(src)) continue;
      const bytes = readFileSync(src);
      files.push({
        name: cfgName,
        kind: "config",
        bytes: bytes.length,
        sha256: sha256Hex(bytes),
      });
      blobs[cfgName] = bytes.toString("base64");
    }

    if (opts.includeEncryptedSecrets === true) {
      for (const secretName of SECRET_FILES) {
        const src = join(dataDir, secretName);
        if (!existsSync(src)) continue;
        const bytes = readFileSync(src);
        if (!isEncryptedSecretEnvelope(bytes)) {
          excludedPlaintextSecrets.push(secretName);
          continue;
        }
        files.push({
          name: secretName,
          kind: "encrypted_secret",
          bytes: bytes.length,
          sha256: sha256Hex(bytes),
        });
        blobs[secretName] = bytes.toString("base64");
      }
    }

    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      backupId,
      createdAt: now,
      createdAtIso: iso,
      files,
      excludedPlaintextSecrets,
    };

    const payload: BackupPayload = { manifest, blobs };
    const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    // Bind format and backupId as AAD so envelope metadata cannot be swapped undetected.
    cipher.setAAD(Buffer.from(`${BACKUP_FORMAT}:${backupId}`, "utf8"));
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();

    const envelopeBody: Omit<EncryptedBackupEnvelope, "archiveSha256"> = {
      format: BACKUP_FORMAT,
      backupId,
      createdAt: now,
      alg: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ciphertext: encrypted.toString("base64"),
    };
    const archiveSha256 = sha256Hex(encrypted);
    const envelope: EncryptedBackupEnvelope = { ...envelopeBody, archiveSha256 };

    const archivePath = join(outputDir, `${backupId}.ancilla-backup.enc`);
    const manifestPath = join(outputDir, `${backupId}.manifest.json`);

    const archiveTmp = `${archivePath}.tmp`;
    const archiveText = JSON.stringify(envelope);
    writeFileSync(archiveTmp, archiveText, { mode: 0o600 });
    renameSync(archiveTmp, archivePath);

    const manifestTmp = `${manifestPath}.tmp`;
    writeFileSync(manifestTmp, JSON.stringify({ ...manifest, archiveSha256 }, null, 2), { mode: 0o600 });
    renameSync(manifestTmp, manifestPath);

    try {
      chmodSync(archivePath, 0o600);
      chmodSync(manifestPath, 0o600);
    } catch {
      /* Windows NTFS */
    }

    return {
      backupId,
      archivePath,
      manifestPath,
      manifest,
      archiveBytes: Buffer.byteLength(archiveText, "utf8"),
      archiveSha256,
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

function decryptBackupArchive(archivePath: string, backupKey: Buffer | Uint8Array | string): BackupPayload {
  const key = requireKey(backupKey);
  const rawText = readFileSync(archivePath, "utf8");
  const env = JSON.parse(rawText) as Partial<EncryptedBackupEnvelope>;
  if (env.format !== BACKUP_FORMAT || env.alg !== "aes-256-gcm" || typeof env.backupId !== "string") {
    throw new Error("Unrecognized backup archive format.");
  }
  if (typeof env.iv !== "string" || typeof env.tag !== "string" || typeof env.ciphertext !== "string") {
    throw new Error("Backup archive envelope is malformed.");
  }
  const iv = Buffer.from(env.iv, "base64");
  const tag = Buffer.from(env.tag, "base64");
  const ciphertext = Buffer.from(env.ciphertext, "base64");
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error("Backup archive has invalid IV or GCM tag length.");
  }
  if (typeof env.archiveSha256 === "string" && sha256Hex(ciphertext) !== env.archiveSha256) {
    throw new Error("Backup archive ciphertext checksum mismatch (archive tampered or truncated).");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(`${BACKUP_FORMAT}:${env.backupId}`, "utf8"));
  decipher.setAuthTag(tag);
  let plaintext: string;
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("Backup decryption failed: wrong backup key or corrupted/tampered archive.");
  }
  const payload = JSON.parse(plaintext) as BackupPayload;
  if (!payload?.manifest || payload.manifest.backupId !== env.backupId || !Array.isArray(payload.manifest.files)) {
    throw new Error("Decrypted backup payload manifest is invalid.");
  }
  return payload;
}

function isSafeArchiveFilename(name: string): boolean {
  return /^(?:[A-Za-z0-9_-]{1,32}\/)?[A-Za-z0-9._-]{1,80}$/.test(name) && !name.includes("..");
}

/**
 * Non-destructively decrypts and verifies every file checksum and SQLite `PRAGMA integrity_check`
 * inside a backup archive (for automated DR drills and pre-restore validation).
 */
export function verifyEncryptedBackup(archivePath: string, backupKey: Buffer | Uint8Array | string): VerifyResult {
  const payload = decryptBackupArchive(archivePath, backupKey);
  const stageDir = join(tmpdir(), `ancilla-verify-${randomBytes(6).toString("hex")}`);
  mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  const checkedDatabases: VerifyResult["checkedDatabases"] = [];
  try {
    for (const entry of payload.manifest.files) {
      if (!isSafeArchiveFilename(entry.name)) {
        throw new Error(`Unsafe filename inside backup manifest: ${entry.name}`);
      }
      const b64 = payload.blobs[entry.name];
      if (typeof b64 !== "string") {
        throw new Error(`Missing blob data for "${entry.name}".`);
      }
      const bytes = Buffer.from(b64, "base64");
      if (bytes.length !== entry.bytes || sha256Hex(bytes) !== entry.sha256) {
        throw new Error(`Checksum mismatch for "${entry.name}".`);
      }
      if (entry.kind === "sqlite") {
        const tmpDb = join(stageDir, entry.name);
        mkdirSync(dirname(tmpDb), { recursive: true, mode: 0o700 });
        writeFileSync(tmpDb, bytes, { mode: 0o600 });
        const check = verifySqliteFile(tmpDb);
        checkedDatabases.push({
          name: entry.name,
          integrity: check.integrity,
          schemaVersion: check.schemaVersion,
          bytes: bytes.length,
        });
      }
    }
    return {
      ok: true,
      backupId: payload.manifest.backupId,
      manifest: payload.manifest,
      checkedDatabases,
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

/**
 * Verifies an encrypted backup completely in a staging folder, saves a pre-restore rollback copy
 * of any existing files, clears stale SQLite WAL/SHM sidecars, and atomically restores every file.
 */
export function restoreEncryptedBackup(opts: RestoreOptions): RestoreResult {
  const payload = decryptBackupArchive(opts.archivePath, opts.backupKey);
  const targetDir = resolve(opts.targetDir);
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });

  const stageDir = join(targetDir, `.restore-stage-${randomBytes(4).toString("hex")}`);
  mkdirSync(stageDir, { recursive: true, mode: 0o700 });

  const verifiedDatabases: RestoreResult["verifiedDatabases"] = [];
  const stagedFiles: string[] = [];

  try {
    // 1. Validate every file in staging before touching targetDir.
    for (const entry of payload.manifest.files) {
      if (!isSafeArchiveFilename(entry.name)) {
        throw new Error(`Unsafe filename inside backup manifest: ${entry.name}`);
      }
      const b64 = payload.blobs[entry.name];
      if (typeof b64 !== "string") {
        throw new Error(`Missing blob data for "${entry.name}".`);
      }
      const bytes = Buffer.from(b64, "base64");
      if (bytes.length !== entry.bytes || sha256Hex(bytes) !== entry.sha256) {
        throw new Error(`Checksum mismatch for "${entry.name}".`);
      }
      const stagedPath = join(stageDir, entry.name);
      mkdirSync(dirname(stagedPath), { recursive: true, mode: 0o700 });
      writeFileSync(stagedPath, bytes, { mode: 0o600 });
      if (entry.kind === "sqlite") {
        const check = verifySqliteFile(stagedPath);
        verifiedDatabases.push({ name: entry.name, integrity: check.integrity, schemaVersion: check.schemaVersion });
      }
      stagedFiles.push(entry.name);
    }

    // 2. Optional pre-restore rollback snapshot of existing files (including SQLite WAL/SHM sidecars).
    let rollbackDir: string | null = null;
    if (opts.createRollbackCopy !== false) {
      const existingToSave = stagedFiles.filter((name) => existsSync(join(targetDir, name)));
      if (existingToSave.length > 0) {
        rollbackDir = join(targetDir, `.pre-restore-${Date.now()}`);
        mkdirSync(rollbackDir, { recursive: true, mode: 0o700 });
        for (const name of existingToSave) {
          const rollbackPath = join(rollbackDir, name);
          mkdirSync(dirname(rollbackPath), { recursive: true, mode: 0o700 });
          copyFileSync(join(targetDir, name), rollbackPath);
          if ((SQLITE_DBS as readonly string[]).includes(name)) {
            for (const suffix of ["-wal", "-shm"]) {
              const sidecarSrc = join(targetDir, `${name}${suffix}`);
              if (existsSync(sidecarSrc)) {
                copyFileSync(sidecarSrc, join(rollbackDir, `${name}${suffix}`));
              }
            }
          }
        }
      }
    }

    // 3. Remove stale SQLite WAL/SHM sidecars so restored DB files never replay old WAL frames.
    for (const dbName of SQLITE_DBS) {
      if (!stagedFiles.includes(dbName)) continue;
      rmSync(join(targetDir, `${dbName}-wal`), { force: true });
      rmSync(join(targetDir, `${dbName}-shm`), { force: true });
    }

    // 4. Atomically move verified staged files into place.
    for (const name of stagedFiles) {
      const destPath = join(targetDir, name);
      mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 });
      renameSync(join(stageDir, name), destPath);
      try {
        chmodSync(destPath, 0o600);
      } catch {
        /* Windows NTFS */
      }
    }

    return {
      ok: true,
      backupId: payload.manifest.backupId,
      restoredFiles: stagedFiles,
      rollbackDir,
      verifiedDatabases,
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

export interface LocalBackupEntry {
  backupId: string;
  archivePath: string;
  manifestPath: string | null;
  bytes: number;
  mtimeMs: number;
}

export function listLocalBackups(outputDir: string): LocalBackupEntry[] {
  if (!existsSync(outputDir)) return [];
  const out: LocalBackupEntry[] = [];
  for (const name of readdirSync(outputDir)) {
    if (!name.endsWith(".ancilla-backup.enc")) continue;
    const backupId = name.slice(0, -".ancilla-backup.enc".length);
    const archivePath = join(outputDir, name);
    const manifestCandidate = join(outputDir, `${backupId}.manifest.json`);
    let st;
    try {
      st = statSync(archivePath);
    } catch {
      continue;
    }
    out.push({
      backupId,
      archivePath,
      manifestPath: existsSync(manifestCandidate) ? manifestCandidate : null,
      bytes: st.size,
      mtimeMs: st.mtimeMs,
    });
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs || b.backupId.localeCompare(a.backupId));
}

export function pruneLocalBackups(outputDir: string, keepCount: number): string[] {
  if (typeof keepCount !== "number" || !Number.isFinite(keepCount) || Math.floor(keepCount) < 1) {
    throw new Error(`Invalid keepCount for backup pruning (${String(keepCount)}): must be a finite integer >= 1.`);
  }
  const keep = Math.floor(keepCount);
  const all = listLocalBackups(outputDir);
  const removed: string[] = [];
  for (const old of all.slice(keep)) {
    rmSync(old.archivePath, { force: true });
    if (old.manifestPath) rmSync(old.manifestPath, { force: true });
    removed.push(old.backupId);
  }
  return removed;
}

// ---------------------------------------------------------------------------------------------------------- GCS JSON API upload/download (pure fetch, zero native addons)

export async function uploadBackupToGcs(opts: {
  bucket: string;
  objectPrefix?: string;
  archivePath: string;
  accessToken: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ bucket: string; objectName: string; generation?: string }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const prefix = (opts.objectPrefix ?? "ancilla-backups").replace(/^\/+|\/+$/g, "");
  const objectName = prefix ? `${prefix}/${basename(opts.archivePath)}` : basename(opts.archivePath);
  const body = readFileSync(opts.archivePath);
  const url = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(opts.bucket)}/o?uploadType=media&name=${encodeURIComponent(objectName)}`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${opts.accessToken}`,
      "Content-Type": "application/json",
      "Content-Length": String(body.length),
    },
    body,
    signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`GCS upload failed (HTTP ${res.status}): ${text.slice(0, 240)}`);
  }
  let parsed: { generation?: string } = {};
  try {
    parsed = JSON.parse(text) as { generation?: string };
  } catch {
    /* ignore */
  }
  return {
    bucket: opts.bucket,
    objectName,
    ...(parsed.generation ? { generation: String(parsed.generation) } : {}),
  };
}

export async function downloadBackupFromGcs(opts: {
  bucket: string;
  objectName: string;
  destinationPath: string;
  accessToken: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ destinationPath: string; bytes: number }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(opts.bucket)}/o/${encodeURIComponent(opts.objectName)}?alt=media`;
  const res = await fetchImpl(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${opts.accessToken}` },
    signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`GCS download failed (HTTP ${res.status}): ${errText.slice(0, 240)}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const tmp = `${opts.destinationPath}.tmp`;
  writeFileSync(tmp, buf, { mode: 0o600 });
  renameSync(tmp, opts.destinationPath);
  return { destinationPath: opts.destinationPath, bytes: buf.length };
}
