import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import {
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

    // Tampered ciphertext MUST fail checksum / GCM authentication
    const tamperedPath = join(root, "tampered.enc");
    const envObj = JSON.parse(readFileSync(archivePath, "utf8")) as { ciphertext: string };
    const flipped = Buffer.from(envObj.ciphertext, "base64");
    flipped[0] = (flipped[0]! ^ 0xff) & 0xff;
    writeFileSync(tamperedPath, JSON.stringify({ ...envObj, ciphertext: flipped.toString("base64") }));
    assert.throws(() => verifyEncryptedBackup(tamperedPath, backupKey), /checksum mismatch|decryption failed/i);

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
        const name = url.searchParams.get("name")!;
        gcsObjects.set(name, Buffer.from(init.body as Uint8Array));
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
    const repoRoot = resolve(__dirname, "../../../..");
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
});
