import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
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
 * - Encrypts the entire backup with AES-256-GCM using a dedicated backup key (separate from the
 *   runtime master key) and binds every entry to its SHA-256 checksum inside the authenticated
 *   manifest.
 * - Never holds a database in memory or in one string: files are sealed and opened `RECORD_BYTES`
 *   at a time, so the size of a backup is not limited by V8's maximum string length.
 *
 * Archive layout (`ancilla.cloud.backup.v2`):
 *
 *     ancilla.cloud.backup.v2\n
 *     {"backupId":…,"createdAt":…,"alg":"aes-256-gcm","noncePrefix":…}\n
 *     4-byte length of the manifest, then the sealed manifest
 *     each file of the manifest in order, as sealed records of `RECORD_BYTES` (the last one shorter)
 *
 * A sealed record is AES-256-GCM ciphertext followed by its 16-byte tag. Its nonce is the archive's
 * random prefix plus the record's position, and its AAD is the two header lines, so a record cannot
 * be changed, moved or taken from another archive without failing authentication. The sealed
 * manifest fixes how many records follow, so a shortened or lengthened archive is refused. No byte
 * is used before its record has authenticated.
 *
 * `ancilla.cloud.backup.v1` (one JSON envelope around one base64 ciphertext) is still read, and no
 * longer written.
 */

export const BACKUP_FORMAT = "ancilla.cloud.backup.v2";
export const BACKUP_FORMAT_V1 = "ancilla.cloud.backup.v1";

const V2_MAGIC = Buffer.from(`${BACKUP_FORMAT}\n`);
const RECORD_BYTES = 1024 * 1024;
const TAG_BYTES = 16;
const NONCE_PREFIX_BYTES = 8;
const MAX_HEADER_BYTES = 4096;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MALFORMED = "Backup archive envelope is malformed.";
const UNRECOGNIZED = "Unrecognized backup archive format.";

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
  format: typeof BACKUP_FORMAT | typeof BACKUP_FORMAT_V1;
  backupId: string;
  createdAt: number;
  createdAtIso: string;
  files: BackupFileEntry[];
  excludedPlaintextSecrets: string[];
}

interface EnvelopeV1 {
  format: typeof BACKUP_FORMAT_V1;
  backupId: string;
  createdAt: number;
  alg: "aes-256-gcm";
  iv: string;
  tag: string;
  ciphertext: string;
  archiveSha256: string;
}

interface PayloadV1 {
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
  /** SHA-256 of the archive file. */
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

/** Fills `buf` from the file's current position. Returns less than its length only at the end of the file. */
function readFully(fd: number, buf: Buffer): number {
  let filled = 0;
  while (filled < buf.length) {
    const n = readSync(fd, buf, filled, buf.length - filled, null);
    if (n === 0) break;
    filled += n;
  }
  return filled;
}

/** Calls `onPiece` with the file's bytes, `RECORD_BYTES` at a time. A piece is valid until the call returns. */
function forEachPiece(path: string, onPiece: (piece: Buffer) => void): void {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(RECORD_BYTES);
    for (let n = readFully(fd, buf); n > 0; n = readFully(fd, buf)) onPiece(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
}

function measureFile(path: string): { bytes: number; sha256: string } {
  const hash = createHash("sha256");
  let bytes = 0;
  forEachPiece(path, (piece) => {
    hash.update(piece);
    bytes += piece.length;
  });
  return { bytes, sha256: hash.digest("hex") };
}

/** The archive's random prefix followed by the record's position, so no nonce repeats within an archive. */
function recordNonce(prefix: Buffer, position: number): Buffer {
  const nonce = Buffer.alloc(NONCE_PREFIX_BYTES + 4);
  prefix.copy(nonce);
  nonce.writeUInt32BE(position, NONCE_PREFIX_BYTES);
  return nonce;
}

/** Seals the staged files into a v2 archive at `path`. Returns the SHA-256 of the finished file. */
function writeArchive(path: string, key: Buffer, manifest: BackupManifest, stageDir: string): string {
  const noncePrefix = randomBytes(NONCE_PREFIX_BYTES);
  const header = JSON.stringify({
    backupId: manifest.backupId,
    createdAt: manifest.createdAt,
    alg: "aes-256-gcm",
    noncePrefix: noncePrefix.toString("base64"),
  });
  const head = Buffer.concat([V2_MAGIC, Buffer.from(`${header}\n`)]);
  const digest = createHash("sha256");
  const fd = openSync(path, "wx", 0o600);
  try {
    const put = (bytes: Buffer): void => {
      writeFileSync(fd, bytes);
      digest.update(bytes);
    };
    let position = 0;
    const seal = (piece: Buffer): void => {
      const nonce = recordNonce(noncePrefix, position++);
      const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
      cipher.setAAD(head);
      put(cipher.update(piece));
      cipher.final();
      put(cipher.getAuthTag());
    };

    put(head);
    const manifestBytes = Buffer.from(JSON.stringify(manifest), "utf8");
    const length = Buffer.alloc(4);
    length.writeUInt32BE(manifestBytes.length);
    put(length);
    seal(manifestBytes);
    for (const entry of manifest.files) forEachPiece(join(stageDir, entry.name), seal);
  } finally {
    closeSync(fd);
  }
  return digest.digest("hex");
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

  const archivePath = join(outputDir, `${backupId}.ancilla-backup.enc`);
  const manifestPath = join(outputDir, `${backupId}.manifest.json`);
  const archiveTmp = `${archivePath}.tmp`;

  // Every file is staged first, so the size and checksum in the manifest are those of the bytes sealed.
  const files: BackupFileEntry[] = [];
  const excludedPlaintextSecrets: string[] = [];
  const stagePath = (name: string): string => {
    const path = join(stageDir, name);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    return path;
  };

  try {
    for (const dbName of SQLITE_DBS) {
      const src = join(dataDir, dbName);
      if (!existsSync(src)) continue;
      const snapPath = stagePath(dbName);
      const { schemaVersion } = snapshotSqlite(src, snapPath);
      files.push({ name: dbName, kind: "sqlite", ...measureFile(snapPath), schemaVersion });
    }

    for (const cfgName of CONFIG_FILES) {
      const src = join(dataDir, cfgName);
      if (!existsSync(src)) continue;
      const staged = stagePath(cfgName);
      copyFileSync(src, staged);
      files.push({ name: cfgName, kind: "config", ...measureFile(staged) });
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
        // Staged from the bytes just checked, not copied from the source again: it may have changed since.
        writeFileSync(stagePath(secretName), bytes, { mode: 0o600 });
        files.push({ name: secretName, kind: "encrypted_secret", bytes: bytes.length, sha256: sha256Hex(bytes) });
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

    const archiveSha256 = writeArchive(archiveTmp, key, manifest, stageDir);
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
      archiveBytes: statSync(archivePath).size,
      archiveSha256,
    };
  } finally {
    rmSync(archiveTmp, { force: true });
    rmSync(stageDir, { recursive: true, force: true });
  }
}

/** An opened archive of either format. */
interface OpenArchive {
  manifest: BackupManifest;
  /** Hands `onPiece` one entry's bytes. A v2 archive gives its entries once each, in manifest order. */
  read(entry: BackupFileEntry, onPiece: (piece: Buffer) => void): void;
  /** Throws if anything follows the last entry. */
  finish(): void;
}

const DECRYPTION_FAILED = "Backup decryption failed: wrong backup key or corrupted/tampered archive.";

function checkManifest(manifest: BackupManifest, backupId: string): BackupManifest {
  if (!manifest || manifest.backupId !== backupId || !Array.isArray(manifest.files)) {
    throw new Error("Decrypted backup payload manifest is invalid.");
  }
  return manifest;
}

/** Opens a v2 archive whose magic line has already been read from `fd`. */
function openV2(fd: number, key: Buffer): OpenArchive {
  const take = (length: number): Buffer => {
    const buf = Buffer.allocUnsafe(length);
    if (readFully(fd, buf) !== length) throw new Error("Backup archive is truncated.");
    return buf;
  };

  const headerBytes: number[] = [];
  for (let byte = take(1)[0]!; byte !== 0x0a; byte = take(1)[0]!) {
    if (headerBytes.push(byte) > MAX_HEADER_BYTES) throw new Error(MALFORMED);
  }
  const headerLine = Buffer.from(headerBytes);
  const head = Buffer.concat([V2_MAGIC, headerLine, Buffer.from("\n")]);
  let header: Record<string, unknown> | null = null;
  try {
    header = JSON.parse(headerLine.toString("utf8")) as Record<string, unknown> | null;
  } catch {
    // Refused below.
  }
  const backupId = header?.["backupId"];
  const noncePrefix = Buffer.from(String(header?.["noncePrefix"]), "base64");
  if (header?.["alg"] !== "aes-256-gcm" || typeof backupId !== "string" || noncePrefix.length !== NONCE_PREFIX_BYTES) {
    throw new Error(MALFORMED);
  }

  let position = 0;
  const open = (length: number): Buffer => {
    const ciphertext = take(length);
    const nonce = recordNonce(noncePrefix, position++);
    const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(head);
    decipher.setAuthTag(take(TAG_BYTES));
    const plain = decipher.update(ciphertext);
    try {
      decipher.final();
    } catch {
      throw new Error(DECRYPTION_FAILED);
    }
    return plain;
  };

  const manifestBytes = take(4).readUInt32BE();
  if (manifestBytes > MAX_MANIFEST_BYTES) throw new Error(MALFORMED);
  const manifest = checkManifest(JSON.parse(open(manifestBytes).toString("utf8")) as BackupManifest, backupId);
  return {
    manifest,
    read(entry, onPiece) {
      for (let left = entry.bytes; left > 0; left -= RECORD_BYTES) onPiece(open(Math.min(left, RECORD_BYTES)));
    },
    finish() {
      if (readFully(fd, Buffer.alloc(1)) !== 0) throw new Error("Backup archive has data after its last file.");
    },
  };
}

/** A v1 archive is one JSON document, read whole. Its writer could not make one too long to read back. */
function openV1(archivePath: string, key: Buffer): OpenArchive {
  const env = JSON.parse(readFileSync(archivePath, "utf8")) as Partial<EnvelopeV1>;
  if (env.format !== BACKUP_FORMAT_V1 || env.alg !== "aes-256-gcm" || typeof env.backupId !== "string") {
    throw new Error(UNRECOGNIZED);
  }
  if (typeof env.iv !== "string" || typeof env.tag !== "string" || typeof env.ciphertext !== "string") {
    throw new Error(MALFORMED);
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
  decipher.setAAD(Buffer.from(`${BACKUP_FORMAT_V1}:${env.backupId}`, "utf8"));
  decipher.setAuthTag(tag);
  let plaintext: string;
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new Error(DECRYPTION_FAILED);
  }
  const payload = JSON.parse(plaintext) as PayloadV1;
  return {
    manifest: checkManifest(payload?.manifest, env.backupId),
    read(entry, onPiece) {
      const b64 = payload.blobs[entry.name];
      if (typeof b64 !== "string") throw new Error(`Missing blob data for "${entry.name}".`);
      onPiece(Buffer.from(b64, "base64"));
    },
    finish() {},
  };
}

function isSafeArchiveFilename(name: string): boolean {
  return /^(?:[A-Za-z0-9_-]{1,32}\/)?[A-Za-z0-9._-]{1,80}$/.test(name) && !name.includes("..");
}

/** Writes one entry to `destPath`, or nowhere when null, and throws unless it matches the manifest. */
function extractEntry(archive: OpenArchive, entry: BackupFileEntry, destPath: string | null): void {
  const hash = createHash("sha256");
  let bytes = 0;
  const out = destPath === null ? null : openSync(destPath, "w", 0o600);
  try {
    archive.read(entry, (piece) => {
      hash.update(piece);
      bytes += piece.length;
      if (out !== null) writeFileSync(out, piece);
    });
  } finally {
    if (out !== null) closeSync(out);
  }
  if (bytes !== entry.bytes || hash.digest("hex") !== entry.sha256) {
    throw new Error(`Checksum mismatch for "${entry.name}".`);
  }
}

/** Goes through an archive of either format entry by entry; `onEntry` calls `extract` once for each. */
function unpackBackup(
  archivePath: string,
  backupKey: Buffer | Uint8Array | string,
  onEntry: (entry: BackupFileEntry, extract: (destPath: string | null) => void) => void,
): BackupManifest {
  const key = requireKey(backupKey);
  const fd = openSync(archivePath, "r");
  try {
    const magic = Buffer.alloc(V2_MAGIC.length);
    readFully(fd, magic);
    // Only a file that opens a JSON object goes to the v1 reader, which reads it whole.
    const isV2 = magic.equals(V2_MAGIC);
    if (!isV2 && magic[0] !== "{".charCodeAt(0)) throw new Error(UNRECOGNIZED);
    const archive = isV2 ? openV2(fd, key) : openV1(archivePath, key);
    for (const entry of archive.manifest.files) {
      if (!isSafeArchiveFilename(entry.name)) {
        throw new Error(`Unsafe filename inside backup manifest: ${entry.name}`);
      }
      onEntry(entry, (destPath) => extractEntry(archive, entry, destPath));
    }
    archive.finish();
    return archive.manifest;
  } finally {
    closeSync(fd);
  }
}

/**
 * Non-destructively decrypts and verifies every file checksum and SQLite `PRAGMA integrity_check`
 * inside a backup archive (for automated DR drills and pre-restore validation).
 */
export function verifyEncryptedBackup(archivePath: string, backupKey: Buffer | Uint8Array | string): VerifyResult {
  const stageDir = join(tmpdir(), `ancilla-verify-${randomBytes(6).toString("hex")}`);
  mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  const checkedDatabases: VerifyResult["checkedDatabases"] = [];
  try {
    const manifest = unpackBackup(archivePath, backupKey, (entry, extract) => {
      if (entry.kind !== "sqlite") {
        extract(null);
        return;
      }
      const tmpDb = join(stageDir, entry.name);
      mkdirSync(dirname(tmpDb), { recursive: true, mode: 0o700 });
      extract(tmpDb);
      const check = verifySqliteFile(tmpDb);
      checkedDatabases.push({
        name: entry.name,
        integrity: check.integrity,
        schemaVersion: check.schemaVersion,
        bytes: entry.bytes,
      });
    });
    return { ok: true, backupId: manifest.backupId, manifest, checkedDatabases };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

/**
 * Verifies an encrypted backup completely in a staging folder, saves a pre-restore rollback copy
 * of any existing files, clears stale SQLite WAL/SHM sidecars, and atomically restores every file.
 */
export function restoreEncryptedBackup(opts: RestoreOptions): RestoreResult {
  const targetDir = resolve(opts.targetDir);
  const stageDir = join(targetDir, `.restore-stage-${randomBytes(4).toString("hex")}`);

  const verifiedDatabases: RestoreResult["verifiedDatabases"] = [];
  const stagedFiles: string[] = [];

  try {
    // 1. Decrypt and validate every file in staging before touching anything else in targetDir.
    const manifest = unpackBackup(opts.archivePath, opts.backupKey, (entry, extract) => {
      const stagedPath = join(stageDir, entry.name);
      mkdirSync(dirname(stagedPath), { recursive: true, mode: 0o700 });
      extract(stagedPath);
      if (entry.kind === "sqlite") {
        const check = verifySqliteFile(stagedPath);
        verifiedDatabases.push({ name: entry.name, integrity: check.integrity, schemaVersion: check.schemaVersion });
      }
      stagedFiles.push(entry.name);
    });
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });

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
      backupId: manifest.backupId,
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
  const size = statSync(opts.archivePath).size;
  const url = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(opts.bucket)}/o?uploadType=media&name=${encodeURIComponent(objectName)}`;
  // Read as it is sent, so the archive is never in memory whole. Not `openAsBlob`: on Node 22 its
  // size wraps at 4 GiB.
  const body = createReadStream(opts.archivePath);
  let res: Response;
  let text: string;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opts.accessToken}`,
        "Content-Type": "application/octet-stream",
        "Content-Length": String(size),
      },
      body,
      duplex: "half",
      // Otherwise fetch keeps a second copy of the whole stream to replay after a redirect.
      redirect: "error",
      // Two minutes, plus a second for each MiB to send.
      signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000 + Math.ceil(size / (1024 * 1024)) * 1_000),
    });
    text = await res.text();
  } finally {
    body.destroy();
  }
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
    // No overall deadline unless the caller sets one: a large archive takes as long as it takes, and
    // fetch itself gives up on a connection that stays silent for five minutes.
    signal: opts.timeoutMs === undefined ? null : AbortSignal.timeout(opts.timeoutMs),
  });
  if (!res.ok || !res.body) {
    const errText = await res.text();
    throw new Error(`GCS download failed (HTTP ${res.status}): ${errText.slice(0, 240)}`);
  }
  const tmp = `${opts.destinationPath}.tmp`;
  try {
    await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp, { mode: 0o600 }));
    renameSync(tmp, opts.destinationPath);
  } finally {
    rmSync(tmp, { force: true });
  }
  return { destinationPath: opts.destinationPath, bytes: statSync(opts.destinationPath).size };
}
