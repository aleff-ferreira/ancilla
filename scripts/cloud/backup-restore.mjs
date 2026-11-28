// Independent encrypted backup, verification, restore, and retention CLI for Ancilla Cloud.
//
// Usage:
//   node scripts/cloud/backup-restore.mjs backup  --data-dir <dir> --out-dir <dir> [--key-file <file>] [--include-encrypted-secrets] [--keep <n>] [--gcs-bucket <bucket>] [--gcs-prefix <prefix>]
//   node scripts/cloud/backup-restore.mjs verify  --archive <file> [--key-file <file>]
//   node scripts/cloud/backup-restore.mjs restore --archive <file> --target-dir <dir> [--key-file <file>] [--no-rollback-copy]
//   node scripts/cloud/backup-restore.mjs list    --out-dir <dir>
//   node scripts/cloud/backup-restore.mjs prune   --out-dir <dir> --keep <n>
//
// Reads backup encryption key from --key-file or ANCILLA_BACKUP_KEY environment variable.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const distUrl = new URL("../../packages/server/dist/src/cloud/backup.js", import.meta.url);
let backupMod;
try {
  backupMod = await import(distUrl.href);
} catch (error) {
  console.error(`backup-restore: @ancilla/server is not built (${error.code ?? error.message}). Run: npm run build --workspace @ancilla/server`);
  process.exit(2);
}

const args = process.argv.slice(2);
const command = args[0];

function flag(name) {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return null;
  const val = args[idx + 1]?.trim();
  if (!val || val.startsWith("--")) return null;
  return val;
}

function hasFlag(name) {
  return args.includes(name);
}

function parseKeepCount(raw) {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid --keep value "${raw}": must be a positive integer.`);
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`Invalid --keep value "${raw}": must be >= 1.`);
  }
  return n;
}

function loadBackupKey() {
  const keyFile = flag("--key-file");
  if (keyFile) {
    if (!existsSync(keyFile)) {
      throw new Error(`Backup key file not found: ${resolve(keyFile)}`);
    }
    const rawBytes = readFileSync(keyFile);
    if (rawBytes.length === 32) return rawBytes;
    const raw = rawBytes.toString("utf8").trim();
    if (raw.length < 16) throw new Error("Backup key file must contain at least 16 characters (64 hex chars or 32 raw bytes recommended).");
    return raw;
  }
  const envKey = process.env["ANCILLA_BACKUP_KEY"]?.trim();
  if (envKey && envKey.length >= 16) return envKey;
  throw new Error("Backup encryption key required via --key-file <path> or ANCILLA_BACKUP_KEY.");
}

async function resolveGcsToken() {
  if (process.env["GOOGLE_OAUTH_ACCESS_TOKEN"]?.trim()) {
    return process.env["GOOGLE_OAUTH_ACCESS_TOKEN"].trim();
  }
  try {
    const res = await fetch(
      "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
      { headers: { "Metadata-Flavor": "Google" }, signal: AbortSignal.timeout(2000) },
    );
    if (res.ok) {
      const data = await res.json();
      if (typeof data.access_token === "string" && data.access_token.length >= 16) return data.access_token;
    }
  } catch {
    // Not on GCE VM; try gcloud ADC fallback.
  }
  try {
    const out = execFileSync("gcloud", ["auth", "application-default", "print-access-token"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim();
    if (out.length >= 16) return out;
  } catch {
    // Fall through.
  }
  throw new Error("Could not acquire Google Cloud access token for GCS upload (checked metadata server and gcloud ADC).");
}

try {
  if (command === "backup") {
    const dataDir = flag("--data-dir");
    const outDir = flag("--out-dir");
    if (!dataDir || !outDir) {
      console.error("usage: backup-restore.mjs backup --data-dir <dir> --out-dir <dir> [--key-file <file>] [--keep <n>] [--gcs-bucket <bucket>]");
      process.exit(2);
    }
    const keepRaw = flag("--keep");
    const keepCount = keepRaw !== null ? parseKeepCount(keepRaw) : null;
    const backupKey = loadBackupKey();
    const res = backupMod.createEncryptedBackup({
      dataDir,
      outputDir: outDir,
      backupKey,
      includeEncryptedSecrets: hasFlag("--include-encrypted-secrets"),
    });
    const verified = backupMod.verifyEncryptedBackup(res.archivePath, backupKey);
    let gcs = null;
    const gcsBucket = flag("--gcs-bucket");
    if (gcsBucket) {
      const accessToken = await resolveGcsToken();
      gcs = await backupMod.uploadBackupToGcs({
        bucket: gcsBucket,
        objectPrefix: flag("--gcs-prefix") ?? "ancilla-backups",
        archivePath: res.archivePath,
        accessToken,
      });
    }
    let pruned = [];
    if (keepCount !== null) {
      pruned = backupMod.pruneLocalBackups(outDir, keepCount);
    }
    console.log(JSON.stringify({ ok: true, backup: res, verified, gcs, pruned }, null, 2));
    process.exit(0);
  }

  if (command === "verify") {
    const archive = flag("--archive");
    if (!archive) {
      console.error("usage: backup-restore.mjs verify --archive <file> [--key-file <file>]");
      process.exit(2);
    }
    const backupKey = loadBackupKey();
    const verified = backupMod.verifyEncryptedBackup(archive, backupKey);
    console.log(JSON.stringify(verified, null, 2));
    process.exit(0);
  }

  if (command === "restore") {
    const archive = flag("--archive");
    const targetDir = flag("--target-dir");
    if (!archive || !targetDir) {
      console.error("usage: backup-restore.mjs restore --archive <file> --target-dir <dir> [--key-file <file>] [--no-rollback-copy]");
      process.exit(2);
    }
    const backupKey = loadBackupKey();
    const restored = backupMod.restoreEncryptedBackup({
      archivePath: archive,
      targetDir,
      backupKey,
      createRollbackCopy: !hasFlag("--no-rollback-copy"),
    });
    console.log(JSON.stringify(restored, null, 2));
    process.exit(0);
  }

  if (command === "list") {
    const outDir = flag("--out-dir");
    if (!outDir) {
      console.error("usage: backup-restore.mjs list --out-dir <dir>");
      process.exit(2);
    }
    console.log(JSON.stringify({ backups: backupMod.listLocalBackups(outDir) }, null, 2));
    process.exit(0);
  }

  if (command === "prune") {
    const outDir = flag("--out-dir");
    const keepRaw = flag("--keep");
    if (!outDir || !keepRaw) {
      console.error("usage: backup-restore.mjs prune --out-dir <dir> --keep <n>");
      process.exit(2);
    }
    const removed = backupMod.pruneLocalBackups(outDir, parseKeepCount(keepRaw));
    console.log(JSON.stringify({ ok: true, removed }, null, 2));
    process.exit(0);
  }

  console.error("usage: node scripts/cloud/backup-restore.mjs <backup|verify|restore|list|prune> [options]");
  process.exit(2);
} catch (error) {
  console.error(`backup-restore failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
