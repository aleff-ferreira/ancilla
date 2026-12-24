import assert from "node:assert/strict";
import { constants } from "node:buffer";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import {
  BACKUP_FORMAT,
  BACKUP_FORMAT_V1,
  createEncryptedBackup,
  downloadBackupFromGcs,
  listLocalBackups,
  pruneLocalBackups,
  restoreEncryptedBackup,
  uploadBackupToGcs,
  verifyEncryptedBackup,
} from "../src/cloud/backup.js";
import { FakeConnection, rawRequest, send, start } from "./harness.js";

const dirs: string[] = [];
after(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true }).catch(() => undefined);
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeDatabase(path: string, note: string, extraBytes = 1): void {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA user_version = 7; CREATE TABLE note(body TEXT, extra BLOB)");
  db.prepare("INSERT INTO note VALUES (?, randomblob(?))").run(note, extraBytes);
  db.close();
}

function readNote(path: string): string {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare("SELECT body FROM note").get() as { body: string }).body;
  } finally {
    db.close();
  }
}

async function fileSha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

const repoRoot = resolve(__dirname, "../../../..");

describe("Ancilla Cloud hot encrypted backups, corruption recovery, retention, and GCS round-trip", () => {
  it("takes live VACUUM INTO encrypted backups, refuses plaintext secrets, detects tampering, and recovers after catastrophic DB corruption", async () => {
    const root = await tempDir("ancilla-cloud-dr-");
    const dataDir = join(root, "data");
    const backupDir = join(root, "backups");
    mkdirSync(dataDir, { recursive: true });
    const token = `anc_cloud_${randomBytes(20).toString("hex")}`;
    const masterKey = randomBytes(32);
    const backupKey = randomBytes(32).toString("hex");

    const conn = new FakeConnection();
    const { server, base } = await start(conn, {
      dataDir,
      backupDir,
      token,
      masterKey,
      cloudMode: true,
      requireMasterKey: true,
    });
    const adminHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };

    // Populate authoritative state: profile, memory, paired device, and offline synced turn
    assert.equal((await rawRequest(base, "/api/assistant/profile", { method: "PATCH", headers: adminHeaders, body: JSON.stringify({ enabled: true, name: "Ancilla DR" }) })).status, 200);
    const pairStart = (await rawRequest(base, "/api/companion/pair/start", { method: "POST", headers: adminHeaders, body: "{}" })).json;
    const paired = (await send(base, "/api/companion/pair/complete", { pairCode: pairStart.pairCode, name: "Galaxy A55", platform: "android" })).json;
    const devHeaders = { authorization: `Bearer ${paired.deviceToken}`, "content-type": "application/json" };

    assert.equal(
      (
        await rawRequest(base, "/api/companion/sync/turns", {
          method: "POST",
          headers: devHeaders,
          body: JSON.stringify({
            deviceId: paired.deviceId,
            turns: [
              {
                clientTurnId: "dr_turn_1",
                conversationId: "cv_dr_1",
                parentServerSeq: 0,
                originAt: Date.now() + 50,
                userText: "Remember that the staging database runs on port 7741",
                assistantText: "Noted: staging database runs on port 7741.",
                interrupted: false,
              },
            ],
          }),
        })
      ).status,
      200,
    );

    // Configure GCE policy (persisted under dataDir/connectors/gce-policy.json) and encrypted connector secret
    assert.equal(
      (
        await rawRequest(base, "/api/assistant/connectors/google_compute/policy", {
          method: "PATCH",
          headers: adminHeaders,
          body: JSON.stringify({ allowedProjects: ["ancilla-dr-proj"] }),
        })
      ).status,
      200,
    );

    // Drop plaintext secret files into dataDir to verify plaintext secrets (including cloud-sync-secrets.json) are NEVER bundled
    writeFileSync(join(dataDir, "voice-secrets.json"), JSON.stringify({ version: 1, secrets: { openai: { value: "sk-plaintext-must-not-backup" } } }));
    writeFileSync(join(dataDir, "cloud-sync-secrets.json"), JSON.stringify({ version: 1, secrets: { cloud_device_token: { value: "anc_dev_plaintext_nope" } } }));
    // Drop a v2 encrypted secret envelope under connectors/secrets.json to verify nested encrypted secrets ARE bundled and restored
    mkdirSync(join(dataDir, "connectors"), { recursive: true });
    writeFileSync(
      join(dataDir, "connectors", "secrets.json"),
      JSON.stringify({ version: 2, alg: "aes-256-gcm", iv: "AAAAAAAAAAAAAAAA", tag: "AAAAAAAAAAAAAAAAAAAAAA==", ciphertext: "dGVzdA==" }),
    );

    // Trigger live hot backup through admin API while server is actively running!
    const apiBak = await rawRequest(base, "/api/cloud/backup", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ backupKey, includeEncryptedSecrets: true }),
    });
    assert.equal(apiBak.status, 200);
    assert.equal(apiBak.json.ok, true);
    assert.ok(apiBak.json.manifest.excludedPlaintextSecrets.includes("voice-secrets.json"), "plaintext secret files must be excluded");
    assert.ok(apiBak.json.manifest.excludedPlaintextSecrets.includes("cloud-sync-secrets.json"), "plaintext cloud-sync-secrets.json must be excluded");
    assert.ok(apiBak.json.manifest.files.some((f: { name: string }) => f.name === "assistant.db"));
    assert.ok(apiBak.json.manifest.files.some((f: { name: string }) => f.name === "ancilla.db"));
    assert.ok(apiBak.json.manifest.files.some((f: { name: string }) => f.name === "connectors/gce-policy.json"));
    assert.ok(apiBak.json.manifest.files.some((f: { name: string }) => f.name === "connectors/secrets.json"));
    assert.equal(apiBak.json.manifest.files.some((f: { name: string }) => f.name === "cloud-sync-secrets.json"), false);

    // Replace cloud-sync-secrets.json with a v2 AES-256-GCM envelope and confirm it IS included & restored
    writeFileSync(
      join(dataDir, "cloud-sync-secrets.json"),
      JSON.stringify({ version: 2, alg: "aes-256-gcm", iv: "AAAAAAAAAAAAAAAA", tag: "AAAAAAAAAAAAAAAAAAAAAA==", ciphertext: "c3luYy10b2s=" }),
    );
    const encSyncBak = createEncryptedBackup({
      dataDir,
      outputDir: join(root, "enc-sync-backups"),
      backupKey,
      includeEncryptedSecrets: true,
    });
    assert.ok(encSyncBak.manifest.files.some((f) => f.name === "cloud-sync-secrets.json" && f.kind === "encrypted_secret"));
    const encSyncRestoreDir = join(root, "enc-sync-restored");
    const encSyncRestored = restoreEncryptedBackup({ archivePath: encSyncBak.archivePath, targetDir: encSyncRestoreDir, backupKey });
    assert.ok(encSyncRestored.restoredFiles.includes("cloud-sync-secrets.json"));
    assert.ok(existsSync(join(encSyncRestoreDir, "cloud-sync-secrets.json")));

    const listed = listLocalBackups(backupDir);
    assert.equal(listed.length, 1);
    const archivePath = listed[0]!.archivePath;

    // Non-destructive verification passes with correct key
    const verified = verifyEncryptedBackup(archivePath, backupKey);
    assert.equal(verified.ok, true);
    assert.equal(verified.checkedDatabases.length, 2);
    assert.ok(verified.checkedDatabases.every((d) => d.integrity === "ok"));

    // Wrong key MUST fail decryption
    assert.throws(() => verifyEncryptedBackup(archivePath, randomBytes(32).toString("hex")), /decryption failed/i);

    // Tampered ciphertext MUST fail GCM authentication
    const tamperedPath = join(root, "tampered.enc");
    const flipped = readFileSync(archivePath);
    flipped[flipped.length - 100]! ^= 0xff;
    writeFileSync(tamperedPath, flipped);
    assert.throws(() => verifyEncryptedBackup(tamperedPath, backupKey), /decryption failed/i);

    // Stop server and simulate catastrophic disk corruption (corrupt assistant.db, drop a -wal sidecar to verify rollback preserves WAL, delete ancilla.db and connectors/)
    await server.close();
    writeFileSync(join(dataDir, "assistant.db"), "CORRUPTED-DISK-GARBAGE-BYTES-000000");
    writeFileSync(join(dataDir, "assistant.db-wal"), "SIMULATED-PRE-RESTORE-WAL-BYTES");
    rmSync(join(dataDir, "ancilla.db"), { force: true });
    rmSync(join(dataDir, "connectors"), { recursive: true, force: true });

    // Restore from encrypted backup
    const restored = restoreEncryptedBackup({ archivePath, targetDir: dataDir, backupKey });
    assert.equal(restored.ok, true);
    assert.ok(restored.rollbackDir && existsSync(restored.rollbackDir), "pre-restore rollback copy must be created");
    assert.ok(
      existsSync(join(restored.rollbackDir, "assistant.db-wal")),
      "pre-restore rollback copy must preserve SQLite WAL sidecar before removing it from targetDir",
    );
    assert.equal(existsSync(join(dataDir, "assistant.db-wal")), false, "stale WAL sidecar must be removed from targetDir");
    assert.equal(restored.verifiedDatabases.length, 2);
    assert.ok(existsSync(join(dataDir, "connectors", "gce-policy.json")), "nested connectors/gce-policy.json must be restored");
    assert.ok(existsSync(join(dataDir, "connectors", "secrets.json")), "nested connectors/secrets.json must be restored");

    // Restart Ancilla Cloud on restored dataDir and prove FULL identity + memory + paired device continuity!
    const { base: recoveredBase } = await start(new FakeConnection(), {
      dataDir,
      backupDir,
      token,
      masterKey,
      cloudMode: true,
      requireMasterKey: true,
    });

    // Previously paired Galaxy A55 device token STILL authenticates without re-pairing!
    const afterRecoverySync = await rawRequest(recoveredBase, "/api/companion/sync?sinceSeq=0&sessionCursor=0", {
      headers: devHeaders,
    });
    assert.equal(afterRecoverySync.status, 200);
    assert.equal(afterRecoverySync.json.profile.name, "Ancilla DR");
    assert.ok(
      afterRecoverySync.json.memoryItems.some((m: { text: string }) => m.text.includes("7741")),
      "recovered database must retain remembered facts",
    );
    assert.ok(
      afterRecoverySync.json.utterances.some((u: { text: string }) => u.text.includes("7741")),
      "recovered database must retain synced conversation utterances",
    );

    // Retention pruning refuses NaN / <=0 without wiping backups, and keeps exact count when valid
    const bak2 = createEncryptedBackup({ dataDir, outputDir: backupDir, backupKey, now: () => Date.now() + 1000 });
    const bak3 = createEncryptedBackup({ dataDir, outputDir: backupDir, backupKey, now: () => Date.now() + 2000 });
    assert.equal(listLocalBackups(backupDir).length, 3);
    assert.throws(() => pruneLocalBackups(backupDir, Number.NaN), /Invalid keepCount/i);
    assert.throws(() => pruneLocalBackups(backupDir, 0), /Invalid keepCount/i);
    assert.equal(listLocalBackups(backupDir).length, 3, "invalid keepCount must NOT delete any backups");
    const removed = pruneLocalBackups(backupDir, 1);
    assert.equal(removed.length, 2);
    assert.equal(listLocalBackups(backupDir).length, 1);
    assert.ok(bak2.backupId && bak3.backupId);

    // Mocked GCS JSON API upload + download round-trip
    const gcsObjects = new Map<string, Buffer>();
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      assert.equal((init?.headers as Record<string, string>)?.["Authorization"], "Bearer gcs-test-token");
      if (init?.method === "POST") {
        // Without this, fetch holds the whole archive in memory in case it has to send it again.
        assert.equal(init.redirect, "error");
        const name = url.searchParams.get("name")!;
        gcsObjects.set(name, Buffer.from(await new Response(init.body).arrayBuffer()));
        return new Response(JSON.stringify({ generation: "1001" }), { status: 200 });
      }
      const match = url.pathname.match(/\/o\/(.+)$/);
      const objName = decodeURIComponent(match![1]!);
      const data = gcsObjects.get(objName);
      return data ? new Response(new Uint8Array(data), { status: 200 }) : new Response("not found", { status: 404 });
    };

    const latestArchive = listLocalBackups(backupDir)[0]!.archivePath;
    const uploaded = await uploadBackupToGcs({
      bucket: "ancilla-test-bucket",
      archivePath: latestArchive,
      accessToken: "gcs-test-token",
      fetchImpl: fakeFetch,
    });
    assert.equal(uploaded.generation, "1001");
    assert.deepEqual(gcsObjects.get(uploaded.objectName), readFileSync(latestArchive), "the whole archive is uploaded");

    const downloadedPath = join(root, "downloaded-from-gcs.enc");
    const dl = await downloadBackupFromGcs({
      bucket: "ancilla-test-bucket",
      objectName: uploaded.objectName,
      destinationPath: downloadedPath,
      accessToken: "gcs-test-token",
      fetchImpl: fakeFetch,
    });
    assert.equal(dl.bytes, readFileSync(latestArchive).length);
    assert.equal(verifyEncryptedBackup(downloadedPath, backupKey).ok, true);

    // Standalone CLI smoke test (backup-restore.mjs + reap-expired-workers.mjs)
    const cliDir = join(root, "cli-backups");
    const keyFile = join(root, "backup.key");
    writeFileSync(keyFile, backupKey, { mode: 0o600 });
    const cliBak = spawnSync(
      process.execPath,
      [join(repoRoot, "scripts/cloud/backup-restore.mjs"), "backup", "--data-dir", dataDir, "--out-dir", cliDir, "--key-file", keyFile],
      { encoding: "utf8" },
    );
    assert.equal(cliBak.status, 0, cliBak.stderr);
    const cliParsed = JSON.parse(cliBak.stdout);
    assert.equal(cliParsed.ok, true);
    assert.equal(cliParsed.verified.ok, true);

    const cliBadPrune = spawnSync(
      process.execPath,
      [join(repoRoot, "scripts/cloud/backup-restore.mjs"), "prune", "--out-dir", cliDir, "--keep", "notanumber"],
      { encoding: "utf8" },
    );
    assert.notEqual(cliBadPrune.status, 0, "CLI prune with invalid --keep must fail");
    assert.equal(listLocalBackups(cliDir).length, 1, "failed CLI prune must preserve existing backups");

    mkdirSync(join(dataDir, "connectors"), { recursive: true });
    const cliReap = spawnSync(
      process.execPath,
      [join(repoRoot, "scripts/cloud/reap-expired-workers.mjs"), "--data-dir", dataDir, "--dry-run"],
      { encoding: "utf8" },
    );
    assert.equal(cliReap.status, 0, cliReap.stderr);
    assert.equal(JSON.parse(cliReap.stdout).dryRun, true);
  });

  it("still verifies and restores an archive written in the v1 format", async () => {
    // Written by the v1 writer as released in 1.1.0, from a synthetic data folder.
    const archivePath = join(repoRoot, "packages/server/test/fixtures/cloud-backup-v1.json");
    const backupKey = "5a".repeat(32);
    const root = await tempDir("ancilla-backup-v1-");

    const verified = verifyEncryptedBackup(archivePath, backupKey);
    assert.equal(verified.manifest.format, BACKUP_FORMAT_V1);
    assert.deepEqual(
      verified.checkedDatabases.map((d) => [d.name, d.integrity, d.schemaVersion]),
      [["assistant.db", "ok", 7], ["ancilla.db", "ok", 7]],
    );

    const targetDir = join(root, "restored");
    const restored = restoreEncryptedBackup({ archivePath, targetDir, backupKey });
    assert.deepEqual(restored.restoredFiles, ["assistant.db", "ancilla.db", "runtime.json", "connectors/secrets.json"]);
    for (const name of ["assistant.db", "ancilla.db"]) {
      assert.equal(readNote(join(targetDir, name)), `written to ${name} by the v1 format`);
    }
    assert.equal(readFileSync(join(targetDir, "runtime.json"), "utf8"), JSON.stringify({ fixture: "v1" }));

    assert.throws(() => verifyEncryptedBackup(archivePath, "a5".repeat(32)), /decryption failed/i);
    const envelope = JSON.parse(readFileSync(archivePath, "utf8")) as { ciphertext: string };
    const flipped = Buffer.from(envelope.ciphertext, "base64");
    flipped[0]! ^= 0xff;
    const tamperedPath = join(root, "tampered.json");
    writeFileSync(tamperedPath, JSON.stringify({ ...envelope, ciphertext: flipped.toString("base64") }));
    assert.throws(() => verifyEncryptedBackup(tamperedPath, backupKey), /checksum mismatch|decryption failed/i);
  });

  it("backs up, verifies and restores a payload past the old string limit", async () => {
    // v1 put everything, base64 encoded twice, into one string. A sparse file costs nothing to make.
    const payloadBytes = 320 * 1024 * 1024;
    assert.ok((payloadBytes * 16) / 9 > constants.MAX_STRING_LENGTH, "the payload must not fit the old format");
    const root = await tempDir("ancilla-backup-large-");
    const dataDir = join(root, "data");
    mkdirSync(dataDir);
    makeDatabase(join(dataDir, "ancilla.db"), "beside the large file");
    // A config file is sealed byte for byte, whatever it holds. Marks near the start, middle and end.
    const largePath = join(dataDir, "runtime.json");
    writeFileSync(largePath, "");
    truncateSync(largePath, payloadBytes);
    const fd = openSync(largePath, "r+");
    for (const at of [0, payloadBytes / 2 + 12_345, payloadBytes - 16]) writeSync(fd, `mark at ${at}`.slice(0, 16), at);
    closeSync(fd);

    const backupKey = randomBytes(32);
    const backup = createEncryptedBackup({ dataDir, outputDir: join(root, "out"), backupKey });
    assert.equal(backup.manifest.format, BACKUP_FORMAT);
    assert.ok(backup.archiveBytes > payloadBytes);
    assert.equal(backup.archiveSha256, await fileSha256(backup.archivePath));
    assert.equal(verifyEncryptedBackup(backup.archivePath, backupKey).ok, true);

    const targetDir = join(root, "restored");
    restoreEncryptedBackup({ archivePath: backup.archivePath, targetDir, backupKey });
    assert.equal(await fileSha256(join(targetDir, "runtime.json")), await fileSha256(largePath));
    assert.equal(readNote(join(targetDir, "ancilla.db")), "beside the large file");
  });

  it("refuses an altered, shortened, extended or reordered archive and leaves the target alone", async () => {
    const root = await tempDir("ancilla-backup-tamper-");
    const dataDir = join(root, "data");
    mkdirSync(dataDir);
    makeDatabase(join(dataDir, "ancilla.db"), "several records long", 3 * 1024 * 1024);
    const backupKey = randomBytes(32);
    const backup = (now: number) =>
      readFileSync(createEncryptedBackup({ dataDir, outputDir: join(root, "out"), backupKey, now: () => now }).archivePath);
    const archive = backup(1_000);
    const other = backup(2_000);

    // Two header lines, the manifest's length and record, then 1 MiB records with their 16-byte tags.
    const headerEnd = archive.indexOf("\n", archive.indexOf("\n") + 1) + 1;
    const first = headerEnd + 4 + archive.readUInt32BE(headerEnd) + 16;
    const record = 1024 * 1024 + 16;
    const part = (from: number, to?: number) => archive.subarray(from, to);
    const flippedAt = (at: number) => {
      const copy = Buffer.from(archive);
      copy[at]! ^= 1;
      return copy;
    };
    const lastRecord = first + Math.floor((archive.length - first) / record) * record;

    const cases: Array<[string, Buffer, RegExp]> = [
      ["altered-record", flippedAt(first + record + 100), /decryption failed/i],
      // createdAt 1000 becomes 1100: a header that still parses, but is not the one the records were sealed to.
      ["altered-header", flippedAt(archive.indexOf('"createdAt":') + 13), /decryption failed/i],
      // createdAt 1000 becomes 0000, which is not JSON.
      ["unreadable-header", flippedAt(archive.indexOf('"createdAt":') + 12), /malformed/i],
      ["altered-first-line", flippedAt(0), /unrecognized backup archive format/i],
      ["cut-by-one-byte", part(0, -1), /truncated/i],
      ["last-record-removed", part(0, lastRecord), /truncated/i],
      ["byte-appended", Buffer.concat([archive, Buffer.alloc(1)]), /data after its last file/i],
      [
        "records-swapped",
        Buffer.concat([part(0, first), part(first + record, first + 2 * record), part(first, first + record), part(first + 2 * record)]),
        /decryption failed/i,
      ],
      [
        "record-from-another-archive",
        Buffer.concat([part(0, first), other.subarray(first, first + record), part(first + record)]),
        /decryption failed/i,
      ],
    ];

    const targetDir = join(root, "target");
    mkdirSync(targetDir);
    writeFileSync(join(targetDir, "ancilla.db"), "live data");
    for (const [name, bytes, expected] of cases) {
      const archivePath = join(root, `${name}.enc`);
      writeFileSync(archivePath, bytes);
      assert.throws(() => verifyEncryptedBackup(archivePath, backupKey), expected, name);
      assert.throws(() => restoreEncryptedBackup({ archivePath, targetDir, backupKey }), expected, name);
      assert.deepEqual(readdirSync(targetDir), ["ancilla.db"], name);
      assert.equal(readFileSync(join(targetDir, "ancilla.db"), "utf8"), "live data", name);
    }
  });
});
