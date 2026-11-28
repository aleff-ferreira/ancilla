// Reproducible resource-consumption and performance benchmark for Ancilla Cloud sizing.
// Measures cold startup, idle and loaded RSS/VmHWM memory, companion sync latency/throughput,
// encrypted VACUUM INTO backup speed, and full disaster-recovery restore verification latency.
//
// Usage: node scripts/cloud/benchmark.mjs
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

const repoRoot = resolve(new URL("../..", import.meta.url).pathname);
const cliEntry = join(repoRoot, "packages/server/dist/src/cli.js");
const backupMod = await import(new URL("../../packages/server/dist/src/cloud/backup.js", import.meta.url).href);

function readProcMemoryMiB(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/status`, "utf8");
    const rssKb = Number((text.match(/VmRSS:\s+(\d+)\s+kB/) || [])[1] ?? 0);
    const hwmKb = Number((text.match(/VmHWM:\s+(\d+)\s+kB/) || [])[1] ?? 0);
    return {
      rssMiB: Number((rssKb / 1024).toFixed(1)),
      peakRssMiB: Number((hwmKb / 1024).toFixed(1)),
    };
  } catch {
    return { rssMiB: null, peakRssMiB: null };
  }
}

const workDir = mkdtempSync(join(tmpdir(), "ancilla-cloud-bench-"));
const dataDir = join(workDir, "data");
const backupDir = join(workDir, "backups");
const restoreDir = join(workDir, "restored");
const wsRoot = join(workDir, "workspaces");
const keyFile = join(workDir, "master.key");
const masterKeyHex = randomBytes(32).toString("hex");
const backupKeyHex = randomBytes(32).toString("hex");
const token = `anc_bench_${randomBytes(24).toString("hex")}`;
writeFileSync(keyFile, masterKeyHex, { mode: 0o600 });

const tBoot0 = performance.now();
const child = spawn(
  process.execPath,
  [
    cliEntry,
    "--port", "0",
    "--host", "127.0.0.1",
    "--data-dir", dataDir,
    "--token", token,
    "--master-key-file", keyFile,
    "--cloud-mode",
    "--require-master-key",
    "--workspace-root", wsRoot,
  ],
  { stdio: ["ignore", "pipe", "pipe"] },
);

let baseUrl = "";
let stderrBuf = "";
child.stderr.on("data", (chunk) => {
  stderrBuf += chunk.toString("utf8");
});

const ready = await new Promise((resolveReady, rejectReady) => {
  let out = "";
  const timeout = setTimeout(() => rejectReady(new Error(`Server boot timed out. stderr: ${stderrBuf}`)), 15_000);
  child.stdout.on("data", (chunk) => {
    out += chunk.toString("utf8");
    const match = out.match(/listening on (http:\/\/[^\s]+)/);
    if (match) {
      clearTimeout(timeout);
      resolveReady(match[1]);
    }
  });
  child.on("exit", (code) => {
    clearTimeout(timeout);
    rejectReady(new Error(`Server exited early with code ${code}. stderr: ${stderrBuf}`));
  });
});

baseUrl = ready;
const coldBootMs = Number((performance.now() - tBoot0).toFixed(1));
const adminHeaders = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

try {
  // 1. Measure idle memory after health + cloud status check
  const healthRes = await fetch(`${baseUrl}/api/health`, { headers: adminHeaders });
  if (!healthRes.ok) throw new Error(`health HTTP ${healthRes.status}`);
  const idleProc = readProcMemoryMiB(child.pid);

  // 2. Pair a companion device
  const tPair0 = performance.now();
  const pairStart = await (await fetch(`${baseUrl}/api/companion/pair/start`, { method: "POST", headers: adminHeaders, body: "{}" })).json();
  const pairDone = await (
    await fetch(`${baseUrl}/api/companion/pair/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pairCode: pairStart.pairCode, name: "Galaxy A55 Bench", platform: "android" }),
    })
  ).json();
  const pairMs = Number((performance.now() - tPair0).toFixed(1));
  const deviceHeaders = { Authorization: `Bearer ${pairDone.deviceToken}`, "Content-Type": "application/json" };

  // Enable assistant profile so memory extraction runs on synced turns
  await fetch(`${baseUrl}/api/assistant/profile`, {
    method: "PATCH",
    headers: adminHeaders,
    body: JSON.stringify({ enabled: true, name: "Ancilla" }),
  });

  // 3. Push 100 offline turns in one batch (max batch size) and measure commit + dedup latency
  const baseTs = Date.now() + 50;
  const turns = Array.from({ length: 100 }, (_, i) => ({
    clientTurnId: `bench_ct_${i}`,
    conversationId: `cv_bench_${i % 5}`,
    parentServerSeq: 0,
    originAt: baseTs + i * 250,
    userText: i % 10 === 0 ? `Remember that service port ${8000 + i} handles worker shard ${i}` : `Quick status check number ${i} on Ancilla Cloud.`,
    assistantText: `Acknowledged status check ${i} with full continuity.`,
    interrupted: false,
  }));

  const tPush0 = performance.now();
  const push1 = await (
    await fetch(`${baseUrl}/api/companion/sync/turns`, {
      method: "POST",
      headers: deviceHeaders,
      body: JSON.stringify({ deviceId: pairDone.deviceId, turns }),
    })
  ).json();
  const push100TurnsMs = Number((performance.now() - tPush0).toFixed(1));

  // Replay identical 100 turns to benchmark idempotent deduplication
  const tDedup0 = performance.now();
  const push2 = await (
    await fetch(`${baseUrl}/api/companion/sync/turns`, {
      method: "POST",
      headers: deviceHeaders,
      body: JSON.stringify({ deviceId: pairDone.deviceId, turns }),
    })
  ).json();
  const dedup100TurnsMs = Number((performance.now() - tDedup0).toFixed(1));

  // 4. Benchmark full delta pull across 200 utterances + memories
  const tPull0 = performance.now();
  const pullRes = await (
    await fetch(`${baseUrl}/api/companion/sync?sinceSeq=0&sessionCursor=0&limit=500`, {
      headers: deviceHeaders,
    })
  ).json();
  const fullDeltaPullMs = Number((performance.now() - tPull0).toFixed(1));

  // 5. Measure loaded memory and /api/cloud/status telemetry
  const cloudStatus = await (await fetch(`${baseUrl}/api/cloud/status`, { headers: adminHeaders })).json();
  const loadedProc = readProcMemoryMiB(child.pid);

  // 6. Benchmark hot encrypted VACUUM INTO backup + verify + full DR restore while server is LIVE
  const tBak0 = performance.now();
  const bak = backupMod.createEncryptedBackup({
    dataDir,
    outputDir: backupDir,
    backupKey: backupKeyHex,
    includeEncryptedSecrets: true,
  });
  const backupMs = Number((performance.now() - tBak0).toFixed(1));

  const tVer0 = performance.now();
  const ver = backupMod.verifyEncryptedBackup(bak.archivePath, backupKeyHex);
  const verifyMs = Number((performance.now() - tVer0).toFixed(1));

  const tRes0 = performance.now();
  const restored = backupMod.restoreEncryptedBackup({
    archivePath: bak.archivePath,
    targetDir: restoreDir,
    backupKey: backupKeyHex,
  });
  const restoreMs = Number((performance.now() - tRes0).toFixed(1));

  const assistantDbBytes = statSync(join(dataDir, "assistant.db")).size;
  const ancillaDbBytes = statSync(join(dataDir, "ancilla.db")).size;

  const report = {
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    coldBootMs,
    pairMs,
    push100TurnsMs,
    dedup100TurnsMs,
    deduplicatedCount: push2.committed.filter((c) => c.deduplicated).length,
    committedCount: push1.committed.length,
    pulledUtterances: pullRes.utterances.length,
    pulledMemories: pullRes.memoryItems.length,
    fullDeltaPullMs,
    memory: {
      idle: idleProc,
      loaded: loadedProc,
      serverReportedRssMiB: Number((cloudStatus.memory.rssBytes / (1024 * 1024)).toFixed(1)),
      serverReportedHeapMiB: Number((cloudStatus.memory.heapUsedBytes / (1024 * 1024)).toFixed(1)),
    },
    storage: {
      assistantDbKiB: Number((assistantDbBytes / 1024).toFixed(1)),
      ancillaDbKiB: Number((ancillaDbBytes / 1024).toFixed(1)),
      encryptedArchiveKiB: Number((bak.archiveBytes / 1024).toFixed(1)),
    },
    backupRecovery: {
      backupMs,
      verifyMs,
      restoreMs,
      verifiedDatabases: ver.checkedDatabases.length,
      restoredFiles: restored.restoredFiles.length,
    },
  };

  console.log(JSON.stringify(report, null, 2));
} finally {
  child.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 400));
  rmSync(workDir, { recursive: true, force: true });
}
