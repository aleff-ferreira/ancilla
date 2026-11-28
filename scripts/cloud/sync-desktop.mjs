// Operational Desktop <-> Ancilla Cloud application-level synchronization CLI.
// Uses the v10 /api/companion/sync protocol and AES-256-GCM encrypted token storage (when master key is provided);
// never copies live SQLite database files across machines and never prints device tokens.
//
// Usage:
//   node scripts/cloud/sync-desktop.mjs pair   --data-dir <dir> --server-url <url> --pair-code <code> [--name <name>] [--master-key-file <file>] [--no-sync]
//   node scripts/cloud/sync-desktop.mjs sync   --data-dir <dir> [--master-key-file <file>] [--no-capture-local]
//   node scripts/cloud/sync-desktop.mjs status --data-dir <dir> [--master-key-file <file>]
//   node scripts/cloud/sync-desktop.mjs queue  --data-dir <dir> --conversation <id> --user <text> [--assistant <text>] [--client-turn-id <id>]
//   node scripts/cloud/sync-desktop.mjs unpair --data-dir <dir> [--master-key-file <file>] [--no-revoke]
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const storeUrl = new URL("../../packages/server/dist/src/assistant/store.js", import.meta.url);
const syncMgrUrl = new URL("../../packages/server/dist/src/cloud/syncManager.js", import.meta.url);
const secretsUrl = new URL("../../packages/server/dist/src/connectors/secrets.js", import.meta.url);

let storeMod;
let syncMgrMod;
let secretsMod;
try {
  storeMod = await import(storeUrl.href);
  syncMgrMod = await import(syncMgrUrl.href);
  secretsMod = await import(secretsUrl.href);
} catch (error) {
  console.error(`sync-desktop: @ancilla/server is not built (${error.code ?? error.message}). Run: npm run build --workspace @ancilla/server`);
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

function rawFlag(name) {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return null;
  const val = args[idx + 1];
  return typeof val === "string" && val.length > 0 ? val : null;
}

function hasFlag(name) {
  return args.includes(name);
}

function loadOptionalMasterKey() {
  const keyFile = flag("--master-key-file");
  if (keyFile) {
    if (!existsSync(keyFile)) {
      throw new Error(`Master key file not found: ${resolve(keyFile)}`);
    }
    const rawBytes = readFileSync(keyFile);
    const key = rawBytes.length === 32 ? rawBytes : secretsMod.normalizeMasterKey(rawBytes.toString("utf8").trim());
    if (!key) {
      throw new Error("Master key file must contain at least 16 bytes (64 hex chars or 32 raw bytes).");
    }
    return key;
  }
  const envKey = process.env["ANCILLA_MASTER_KEY"]?.trim();
  if (envKey) {
    const key = secretsMod.normalizeMasterKey(envKey);
    if (!key) throw new Error("ANCILLA_MASTER_KEY must be at least 16 bytes.");
    return key;
  }
  return null;
}

function usage() {
  console.error("usage: node scripts/cloud/sync-desktop.mjs <pair|sync|status|queue|unpair> --data-dir <dir> [options]");
  process.exit(2);
}

if (!command || command === "--help" || command === "-h") {
  usage();
}

const rawDataDir = flag("--data-dir");
if (!rawDataDir) {
  usage();
}

const dataDir = resolve(rawDataDir);
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const masterKey = loadOptionalMasterKey();
const store = storeMod.MemoryStore.open(join(dataDir, "assistant.db"));
const manager = new syncMgrMod.CloudSyncManager({
  dataDir,
  store: () => store,
  masterKey,
  log: (line) => console.error(line),
});

try {
  if (command === "pair") {
    const serverUrl = flag("--server-url");
    const pairCode = flag("--pair-code");
    if (!serverUrl || !pairCode) {
      console.error("usage: sync-desktop.mjs pair --data-dir <dir> --server-url <url> --pair-code <code> [--name <name>] [--master-key-file <file>] [--no-sync]");
      process.exit(2);
    }
    const res = await manager.pair({
      serverUrl,
      pairCode,
      name: flag("--name") ?? undefined,
      syncNow: !hasFlag("--no-sync"),
    });
    console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    process.exit(0);
  }

  if (command === "sync") {
    const res = await manager.syncNow({ captureLocalTurns: !hasFlag("--no-capture-local") });
    console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    process.exit(0);
  }

  if (command === "status") {
    console.log(JSON.stringify({ ok: true, status: manager.status() }, null, 2));
    process.exit(0);
  }

  if (command === "queue") {
    const conversationId = flag("--conversation");
    const userText = rawFlag("--user");
    const assistantText = rawFlag("--assistant") ?? "";
    if (!conversationId || !userText) {
      console.error("usage: sync-desktop.mjs queue --data-dir <dir> --conversation <id> --user <text> [--assistant <text>] [--client-turn-id <id>]");
      process.exit(2);
    }
    const queued = manager.queueOfflineTurn({
      conversationId,
      userText,
      assistantText,
      originAt: Date.now(),
      interrupted: false,
      ...(flag("--client-turn-id") ? { clientTurnId: flag("--client-turn-id") } : {}),
    });
    console.log(JSON.stringify({ ok: true, ...queued }, null, 2));
    process.exit(0);
  }

  if (command === "unpair") {
    const res = await manager.unpair({ revokeRemote: !hasFlag("--no-revoke") });
    console.log(JSON.stringify(res, null, 2));
    process.exit(0);
  }

  usage();
} catch (error) {
  console.error(`sync-desktop failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
} finally {
  manager.close();
  store.close();
}
