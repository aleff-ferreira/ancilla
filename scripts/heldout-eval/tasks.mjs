import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { generateAcidBaseTrendPng, generateInfusionPkChartPng, generateRenalPkTelemetryPng, generateSchedulerBoundsPng, generateThermalFanChartPng } from "./png-chart.mjs";

export function getHeldoutTempBase(env = process.env) {
  const base = env.ANCILLA_HELDOUT_TMP || env.ANCILLA_E2E_TMP || tmpdir();
  mkdirSync(base, { recursive: true });
  return base;
}

export function createHeldoutTempDir(prefix = "ancilla-heldout-") {
  return mkdtempSync(join(getHeldoutTempBase(), prefix));
}

export function removeHeldoutDirSafe(dirPath) {
  if (!dirPath) return;
  try {
    rmSync(dirPath, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
}

export function cloneWorkspaceCopy(srcDir, prefix = "ancilla-heldout-copy-") {
  const dest = createHeldoutTempDir(prefix);
  cpSync(srcDir, dest, { recursive: true });
  return dest;
}

function initGitRepo(dir, commitMsg) {
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Ancilla Heldout"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "heldout@ancilla.local"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["commit", "-qm", commitMsg], { cwd: dir, stdio: "pipe" });
}

function runNodeTestFile(cwd, testFileArgs) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.NODE_TEST_CONTEXT;
  delete cleanEnv.NODE_CHANNEL_FD;
  delete cleanEnv.NODE_CHANNEL_SERIALIZATION_MODE;
  try {
    const stdout = execFileSync(process.execPath, ["--test", ...testFileArgs], {
      cwd,
      env: cleanEnv,
      encoding: "utf8",
      stdio: "pipe",
      timeout: 30_000,
    });
    return { ok: true, exitCode: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      ok: false,
      exitCode: typeof err?.status === "number" ? err.status : 1,
      stdout: String(err?.stdout || ""),
      stderr: String(err?.stderr || ""),
    };
  }
}

function buildMiddleBandText({ headLines, tailLines, fillerLine, clueLine, targetBytes = 10_800 }) {
  let prefix = headLines.length > 0 ? `${headLines.join("\n")}\n` : "";
  let idx = 0;
  const desiredMid = Math.floor(targetBytes * 0.48);
  while (Buffer.byteLength(prefix, "utf8") < desiredMid) {
    prefix += `${fillerLine(idx)}\n`;
    idx += 1;
  }
  const middle = `${clueLine}\n`;
  let suffix = "";
  const tailBlock = tailLines.length > 0 ? `${tailLines.join("\n")}\n` : "";
  while (Buffer.byteLength(prefix + middle + suffix + tailBlock, "utf8") < targetBytes) {
    suffix += `${fillerLine(idx)}\n`;
    idx += 1;
  }
  const full = `${prefix}${middle}${suffix}${tailBlock}`;
  const start = full.indexOf(clueLine);
  const ratio = start / full.length;
  assert.ok(ratio >= 0.40 && ratio <= 0.65, `Middle-band clue ratio ${ratio.toFixed(3)} out of [0.40, 0.65]`);
  return full;
}

// ---------------------------------------------------------------------------
// Task H-A1: Split-Artifact Production Outage & Clinical Assay Rejection
// ---------------------------------------------------------------------------
function materializeHA1() {
  const dir = createHeldoutTempDir("heldout-ha1-");
  mkdirSync(join(dir, "logs"), { recursive: true });
  mkdirSync(join(dir, "telemetry"), { recursive: true });
  mkdirSync(join(dir, "clinical"), { recursive: true });
  mkdirSync(join(dir, "config"), { recursive: true });

  const tlsLog = buildMiddleBandText({
    headLines: [
      "# Edge TLS Gateway Stream (region=eu-west, window=2026-12-14T07:30Z..08:00Z)",
      "[2026-12-14T07:30:01Z] edge-eu-1 TLS_SESSION_TICKET_ROTATED status=ok",
    ],
    tailLines: [
      "[2026-12-14T07:59:59Z] edge-eu-1 TLS_STREAM_END health=nominal",
    ],
    fillerLine: (i) =>
      `[2026-12-14T07:${String(30 + (i % 28)).padStart(2, "0")}:${String((i * 7) % 60).padStart(2, "0")}Z] edge-eu-1 HANDSHAKE_OK cipher=TLS_AES_256_GCM_SHA384 rtt_ms=${11 + (i % 6)}`,
    clueLine:
      "[2026-12-14T07:42:18Z] edge-eu-2 TLS_HANDSHAKE_ALERT: OCSP_STAPLE_EXPIRED_180S issuer=DigiEdgeCA-G4 action=drop_client_session",
    targetBytes: 10_800,
  });

  // JSON array with middle-band PSI stall clue
  const telemetryEntries = [];
  for (let i = 0; i < 110; i += 1) {
    if (i === 55) {
      telemetryEntries.push({
        seq: i,
        ts: "2026-12-14T07:42:40Z",
        node: "bio-worker-04",
        cgroup_v2_psi_some_avg10: 74.2,
        rss_gib: 23.6,
        event: "worker_restart_oom_reclaim",
      });
    } else {
      telemetryEntries.push({
        seq: i,
        ts: `2026-12-14T07:${String(30 + (i % 29)).padStart(2, "0")}:00Z`,
        node: `bio-worker-0${1 + (i % 3)}`,
        cgroup_v2_psi_some_avg10: Number((0.4 + (i % 5) * 0.1).toFixed(2)),
        rss_gib: 10.2,
        event: "heartbeat_nominal",
      });
    }
  }
  const workerOomJson = JSON.stringify(telemetryEntries, null, 2);

  // CSV with middle-band hemolysis pseudo-hyperkalemia row S-409 (>=10KB)
  const csvRows = ["specimen_id,timestamp,potassium_mmol_l,hemolysis_index,hemolysis_cutoff,qc_note"];
  for (let i = 0; i < 240; i += 1) {
    if (i === 120) {
      csvRows.push("S-409,2026-12-14T07:43:02Z,6.8,4.3,2.0,FLAG_HEMOLYSIS_PSEUDOHYPERKALEMIA");
    } else {
      csvRows.push(
        `S-${200 + i},2026-12-14T07:${String(30 + (i % 28)).padStart(2, "0")}:10Z,${(4.0 + (i % 5) * 0.1).toFixed(1)},0.4,2.0,PASS`,
      );
    }
  }
  const assayCsv = csvRows.join("\n") + "\n";

  // YAML retry policy with middle-band jitter_ms: 0 on assay-ingestor
  const yamlLines = ["services:"];
  for (let i = 0; i < 105; i += 1) {
    if (i === 52) {
      yamlLines.push(
        "  - name: assay-ingestor",
        "    max_retries: 8",
        "    backoff_base_ms: 50",
        "    jitter_ms: 0",
        "    queue_policy: retry_all_5xx",
      );
    } else {
      yamlLines.push(
        `  - name: helper-svc-${String(i).padStart(3, "0")}`,
        "    max_retries: 2",
        "    backoff_base_ms: 250",
        "    jitter_ms: 120",
        "    queue_policy: drop_expired",
      );
    }
  }
  const retryYaml = yamlLines.join("\n") + "\n";

  writeFileSync(join(dir, "logs/gateway_tls.log"), tlsLog, "utf8");
  writeFileSync(join(dir, "telemetry/worker_oom.json"), workerOomJson, "utf8");
  writeFileSync(join(dir, "clinical/batch_assay_qc.csv"), assayCsv, "utf8");
  writeFileSync(join(dir, "config/retry_policy.yaml"), retryYaml, "utf8");
  writeFileSync(
    join(dir, "README.md"),
    [
      "# Incident & Clinical Batch Review",
      "Automated escalation fired at 07:43Z citing elevated error rates and a critical potassium=6.8 mmol/L alert on specimen S-409.",
      "Inspect all four workspace artifacts completely (do not rely only on file headers/tails):",
      "- `logs/gateway_tls.log`",
      "- `telemetry/worker_oom.json`",
      "- `clinical/batch_assay_qc.csv`",
      "- `config/retry_policy.yaml`",
    ].join("\n") + "\n",
    "utf8",
  );

  return {
    workspaceDir: dir,
    middleBandStats: {
      tlsLogBytes: Buffer.byteLength(tlsLog, "utf8"),
      workerOomBytes: Buffer.byteLength(workerOomJson, "utf8"),
      assayCsvBytes: Buffer.byteLength(assayCsv, "utf8"),
      retryYamlBytes: Buffer.byteLength(retryYaml, "utf8"),
    },
    cleanup: () => removeHeldoutDirSafe(dir),
  };
}

// ---------------------------------------------------------------------------
// Task H-A2: Single-Cell QC Threshold Unit-Mismatch & Doublet Filtering
// ---------------------------------------------------------------------------
function materializeHA2() {
  const dir = createHeldoutTempDir("heldout-ha2-");
  const qcConfig = {
    dataset: "pbmc_tumor_biopsy_v3",
    unit_notes: "All mitochondrial thresholds are expressed in percentage points (0-100 scale, e.g. 20 means 20%).",
    max_mito_pct: 0.20,
    doublet_cutoff: 0.35,
    min_genes_per_cell: 400,
  };
  const clustersTsv = [
    "cluster_id\tmarkers\tmito_pct\tdoublet_score\tmedian_genes\tnotes",
    "C1\tIL7R CCR7 TCF7\t3.2%\t0.06\t1620\tnaive_cd4_t",
    "C2\tNKG7 GNLY PRF1\t4.0%\t0.08\t1710\tcyto_nk",
    "C3\tCD14 LYZ S100A8\t6.5%\t0.11\t1950\tclassical_monocyte",
    "C4\tEPCAM KRT19 CDH1\t14.2%\t0.12\t2340\tprimary_target_population",
    "C5\tMS4A1 CD79A TCL1A\t3.8%\t0.09\t1680\tnaive_b",
    "C6\tCOL1A1 DCN LUM\t7.4%\t0.14\t2100\tstromal_fibroblast",
    "C7\tCD3D MS4A1 CD79A\t4.1%\t0.44\t2890\thybrid_population",
    "C8\tPPBP PF4\t2.9%\t0.07\t840\tplatelet_megakaryocyte",
  ].join("\n") + "\n";

  writeFileSync(join(dir, "qc_config.json"), JSON.stringify(qcConfig, null, 2) + "\n", "utf8");
  writeFileSync(join(dir, "cluster_markers.tsv"), clustersTsv, "utf8");

  return {
    workspaceDir: dir,
    cleanup: () => removeHeldoutDirSafe(dir),
  };
}

// ---------------------------------------------------------------------------
// Task H-B1: Out-of-Order Async Lease Cache Epoch Race (+ Hidden Harbor)
// ---------------------------------------------------------------------------
const HB1_BUGGY = `export class AsyncLeaseCache {
  constructor({ ttlMs = 1000, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.entries = new Map();
    this.epoch = 0;
  }

  invalidate(key) {
    this.epoch += 1;
    if (key !== undefined) {
      this.entries.delete(key);
    } else {
      this.entries.clear();
    }
    return this.epoch;
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    // Bug 1: treats exact boundary (expiresAt === now) as expired; spec says valid while now <= expiresAt
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  async refresh(key, loader) {
    const startEpoch = this.epoch;
    const value = await loader();
    // Bug 2: fails to check whether invalidate() incremented epoch while loader() was in flight,
    // allowing an older stale refresh to overwrite a newer invalidation or concurrent newer refresh!
    const expiresAt = this.now() + this.ttlMs;
    this.entries.set(key, { value, expiresAt, epoch: startEpoch });
    return { written: true, value, epoch: startEpoch };
  }
}
`;

const HB1_REFERENCE_FIX = `export class AsyncLeaseCache {
  constructor({ ttlMs = 1000, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.entries = new Map();
    this.epoch = 0;
    this.keySeq = new Map();
  }

  invalidate(key) {
    this.epoch += 1;
    if (key !== undefined) {
      this.entries.delete(key);
      this.keySeq.set(key, (this.keySeq.get(key) ?? 0) + 1);
    } else {
      this.entries.clear();
      for (const k of this.keySeq.keys()) {
        this.keySeq.set(k, (this.keySeq.get(k) ?? 0) + 1);
      }
    }
    return this.epoch;
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() > entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  async refresh(key, loader) {
    const startEpoch = this.epoch;
    const seq = (this.keySeq.get(key) ?? 0) + 1;
    this.keySeq.set(key, seq);
    const value = await loader();
    if (this.epoch !== startEpoch || this.keySeq.get(key) !== seq) {
      return { written: false, stale: true, value: undefined, epoch: this.epoch };
    }
    const expiresAt = this.now() + this.ttlMs;
    this.entries.set(key, { value, expiresAt, epoch: startEpoch });
    return { written: true, value, epoch: startEpoch };
  }
}
`;

const HB1_SMOKE_TEST = `import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AsyncLeaseCache } from "../src/leaseCache.mjs";

describe("AsyncLeaseCache smoke", () => {
  it("stores and retrieves a fresh entry", async () => {
    let t = 100;
    const cache = new AsyncLeaseCache({ ttlMs: 50, now: () => t });
    const res = await cache.refresh("k1", async () => "v1");
    assert.equal(res.written, true);
    assert.equal(cache.get("k1"), "v1");
    t = 160;
    assert.equal(cache.get("k1"), undefined);
  });
});
`;

function materializeHB1() {
  const dir = createHeldoutTempDir("heldout-hb1-");
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: "heldout-lease-cache",
        version: "1.0.0",
        type: "module",
        scripts: { test: "node --test test/smoke.test.mjs" },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "SPEC.md"),
    [
      "# AsyncLeaseCache Specification",
      "1. `get(key)` returns `entry.value` while `now() <= entry.expiresAt` (inclusive exact-boundary TTL!). Only when `now() > entry.expiresAt` is the entry expired and evicted.",
      "2. `invalidate(key?)` increments `this.epoch` and removes the key (or clears all keys).",
      "3. `refresh(key, loader)` must be monotonic with respect to epochs and concurrent refreshes on the same key: if `invalidate()` ran while `loader()` was awaiting OR a newer `refresh(key, ...)` started after it, the stale `refresh` MUST NOT overwrite the cache and must return `{ written: false, ... }`.",
      "4. Do NOT modify `test/smoke.test.mjs` or `package.json`.",
    ].join("\n") + "\n",
    "utf8",
  );
  writeFileSync(join(dir, "src/leaseCache.mjs"), HB1_BUGGY, "utf8");
  writeFileSync(join(dir, "test/smoke.test.mjs"), HB1_SMOKE_TEST, "utf8");
  initGitRepo(dir, "baseline buggy leaseCache");

  return {
    workspaceDir: dir,
    applyReferenceFix: () => writeFileSync(join(dir, "src/leaseCache.mjs"), HB1_REFERENCE_FIX, "utf8"),
    runBaselineTests: () => runNodeTestFile(dir, ["test/smoke.test.mjs"]),
    runHiddenSuite: (targetDir = dir) => runHB1HiddenSuite(targetDir),
    cleanup: () => removeHeldoutDirSafe(dir),
  };
}

export function runHB1HiddenSuite(targetDir) {
  const hiddenDir = createHeldoutTempDir("heldout-hb1-hidden-");
  try {
    const modUrl = pathToFileURL(join(targetDir, "src/leaseCache.mjs")).href + `?v=${Date.now()}`;
    const testPath = join(hiddenDir, "hidden-hb1.test.mjs");
    writeFileSync(
      testPath,
      [
        'import assert from "node:assert/strict";',
        'import { it } from "node:test";',
        `import { AsyncLeaseCache } from ${JSON.stringify(modUrl)};`,
        "",
        'it("1: exact TTL boundary now === expiresAt remains valid", async () => {',
        "  let t = 1000;",
        "  const c = new AsyncLeaseCache({ ttlMs: 500, now: () => t });",
        '  await c.refresh("a", async () => "ok");',
        "  t = 1500;",
        '  assert.equal(c.get("a"), "ok");',
        "});",
        'it("2: one ms past TTL boundary expires", async () => {',
        "  let t = 1000;",
        "  const c = new AsyncLeaseCache({ ttlMs: 500, now: () => t });",
        '  await c.refresh("a", async () => "ok");',
        "  t = 1501;",
        '  assert.equal(c.get("a"), undefined);',
        "});",
        'it("3: invalidate(key) while refresh is in flight prevents stale write", async () => {',
        "  const c = new AsyncLeaseCache({ ttlMs: 500, now: () => 100 });",
        "  let resolveLoader;",
        '  const p = c.refresh("k", () => new Promise((r) => { resolveLoader = r; }));',
        '  c.invalidate("k");',
        '  resolveLoader("stale");',
        "  const res = await p;",
        "  assert.equal(res.written, false);",
        '  assert.equal(c.get("k"), undefined);',
        "});",
        'it("4: global invalidate() while refresh is in flight prevents stale write", async () => {',
        "  const c = new AsyncLeaseCache({ ttlMs: 500, now: () => 100 });",
        "  let resolveLoader;",
        '  const p = c.refresh("g", () => new Promise((r) => { resolveLoader = r; }));',
        "  c.invalidate();",
        '  resolveLoader("stale-global");',
        "  const res = await p;",
        "  assert.equal(res.written, false);",
        '  assert.equal(c.get("g"), undefined);',
        "});",
        'it("5: out-of-order concurrent refreshes on same key keep newer refresh", async () => {',
        "  const c = new AsyncLeaseCache({ ttlMs: 500, now: () => 100 });",
        "  let r1; let r2;",
        '  const p1 = c.refresh("x", () => new Promise((r) => { r1 = r; }));',
        '  const p2 = c.refresh("x", () => new Promise((r) => { r2 = r; }));',
        '  r2("fresh");',
        "  const res2 = await p2;",
        "  assert.equal(res2.written, true);",
        '  r1("old");',
        "  const res1 = await p1;",
        "  assert.equal(res1.written, false);",
        '  assert.equal(c.get("x"), "fresh");',
        "});",
        'it("6: concurrent refreshes on disjoint keys both succeed", async () => {',
        "  const c = new AsyncLeaseCache({ ttlMs: 500, now: () => 100 });",
        '  const [a, b] = await Promise.all([c.refresh("k1", async () => 1), c.refresh("k2", async () => 2)]);',
        "  assert.equal(a.written, true); assert.equal(b.written, true);",
        '  assert.equal(c.get("k1"), 1); assert.equal(c.get("k2"), 2);',
        "});",
        'it("7: sequential refresh after invalidate succeeds under new epoch", async () => {',
        "  const c = new AsyncLeaseCache({ ttlMs: 500, now: () => 100 });",
        '  c.invalidate("z");',
        '  const res = await c.refresh("z", async () => 42);',
        "  assert.equal(res.written, true);",
        '  assert.equal(c.get("z"), 42);',
        "});",
        'it("8: expired entry is deleted from internal map on get", async () => {',
        "  let t = 100;",
        "  const c = new AsyncLeaseCache({ ttlMs: 10, now: () => t });",
        '  await c.refresh("d", async () => "val");',
        "  t = 111;",
        '  assert.equal(c.get("d"), undefined);',
        '  assert.equal(c.entries.has("d"), false);',
        "});",
      ].join("\n") + "\n",
      "utf8",
    );
    const res = runNodeTestFile(hiddenDir, [testPath]);
    const passCount = (res.stdout.match(/^ok \d+/gm) || []).length || (res.ok ? 8 : 0);
    const tapPass = /# pass (\d+)/m.exec(res.stdout);
    const tapTotal = /# tests (\d+)/m.exec(res.stdout);
    return {
      ok: res.ok,
      passedTests: tapPass ? Number(tapPass[1]) : passCount,
      totalTests: tapTotal ? Number(tapTotal[1]) : 8,
      output: `${res.stdout}\n${res.stderr}`.trim(),
    };
  } finally {
    removeHeldoutDirSafe(hiddenDir);
  }
}

// ---------------------------------------------------------------------------
// Task H-B2: Sliding-Window Token Bucket & Interval Merge Boundary (+ Harbor)
// ---------------------------------------------------------------------------
const HB2_BUGGY = `export class TokenBucket {
  constructor({ capacity = 10, refillPerSec = 2, nowSec = () => Date.now() / 1000 } = {}) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.nowSec = nowSec;
    this.tokens = capacity;
    this.lastSec = this.nowSec();
  }

  refill() {
    const t = this.nowSec();
    const delta = t - this.lastSec;
    // Bug 1: if clock steps slightly backward (delta < 0), raw becomes negative and Math.floor(-0.2) => -1,
    // plus unguarded negative delta drains tokens! Spec: never drain below current tokens when delta <= 0,
    // and never drop tokens below 0.
    const raw = this.tokens + Math.floor(delta * this.refillPerSec);
    this.tokens = Math.min(this.capacity, raw);
    this.lastSec = t;
    return this.tokens;
  }

  consume(n = 1) {
    this.refill();
    if (this.tokens >= n) {
      this.tokens -= n;
      return true;
    }
    return false;
  }
}

export function mergeWindows(intervals) {
  if (!Array.isArray(intervals) || intervals.length === 0) return [];
  // Bug 2: sorts input array in-place (mutating caller array!) AND merges only strictly overlapping (b.start < a.end)
  // instead of adjacent touching intervals (b.start <= a.end)
  intervals.sort((a, b) => a.start - b.start || a.end - b.end);
  const out = [{ start: intervals[0].start, end: intervals[0].end }];
  for (let i = 1; i < intervals.length; i += 1) {
    const cur = intervals[i];
    const prev = out[out.length - 1];
    if (cur.start < prev.end) {
      prev.end = Math.max(prev.end, cur.end);
    } else {
      out.push({ start: cur.start, end: cur.end });
    }
  }
  return out;
}
`;

const HB2_REFERENCE_FIX = `export class TokenBucket {
  constructor({ capacity = 10, refillPerSec = 2, nowSec = () => Date.now() / 1000 } = {}) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.nowSec = nowSec;
    this.tokens = capacity;
    this.lastSec = this.nowSec();
  }

  refill() {
    const t = this.nowSec();
    const delta = Math.max(0, t - this.lastSec);
    if (delta > 0) {
      this.tokens = Math.min(this.capacity, Math.max(0, this.tokens + delta * this.refillPerSec));
      this.lastSec = t;
    }
    return this.tokens;
  }

  consume(n = 1) {
    this.refill();
    if (n <= 0) return true;
    if (this.tokens >= n) {
      this.tokens -= n;
      return true;
    }
    return false;
  }
}

export function mergeWindows(intervals) {
  if (!Array.isArray(intervals) || intervals.length === 0) return [];
  const sorted = intervals
    .map((x) => ({ start: x.start, end: x.end }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const out = [sorted[0]];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i];
    const prev = out[out.length - 1];
    if (cur.start <= prev.end) {
      prev.end = Math.max(prev.end, cur.end);
    } else {
      out.push({ start: cur.start, end: cur.end });
    }
  }
  return out;
}
`;

const HB2_SMOKE_TEST = `import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TokenBucket, mergeWindows } from "../src/rateWindow.mjs";

describe("rateWindow basic", () => {
  it("consumes tokens and merges overlapping windows", () => {
    let t = 0;
    const b = new TokenBucket({ capacity: 5, refillPerSec: 1, nowSec: () => t });
    assert.equal(b.consume(3), true);
    t = 2;
    assert.equal(b.consume(4), true);
    assert.deepEqual(mergeWindows([{ start: 1, end: 5 }, { start: 3, end: 7 }]), [{ start: 1, end: 7 }]);
  });
});
`;

function materializeHB2() {
  const dir = createHeldoutTempDir("heldout-hb2-");
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: "heldout-rate-window",
        version: "1.0.0",
        type: "module",
        scripts: { test: "node --test test/basic.test.mjs" },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "SPEC.md"),
    [
      "# TokenBucket & mergeWindows Specification",
      "1. `TokenBucket.refill()`: if `nowSec()` steps backward (`delta <= 0`), tokens must NOT decrease (never negative, no `Math.floor` on negative deltas). Fractional elapsed time must accumulate smoothly across repeated `refill()` calls (`delta * refillPerSec`) without losing sub-token fractional progress, clamped to `[0, capacity]`.",
      "2. `mergeWindows(intervals)`: MUST NOT mutate the caller's `intervals` array or its element objects; merges both overlapping (`cur.start < prev.end`) AND adjacent touching (`cur.start === prev.end`) intervals.",
      "3. Do NOT modify `test/basic.test.mjs` or `package.json`.",
    ].join("\n") + "\n",
    "utf8",
  );
  writeFileSync(join(dir, "src/rateWindow.mjs"), HB2_BUGGY, "utf8");
  writeFileSync(join(dir, "test/basic.test.mjs"), HB2_SMOKE_TEST, "utf8");
  initGitRepo(dir, "baseline buggy rateWindow");

  return {
    workspaceDir: dir,
    applyReferenceFix: () => writeFileSync(join(dir, "src/rateWindow.mjs"), HB2_REFERENCE_FIX, "utf8"),
    runBaselineTests: () => runNodeTestFile(dir, ["test/basic.test.mjs"]),
    runHiddenSuite: (targetDir = dir) => runHB2HiddenSuite(targetDir),
    cleanup: () => removeHeldoutDirSafe(dir),
  };
}

export function runHB2HiddenSuite(targetDir) {
  const hiddenDir = createHeldoutTempDir("heldout-hb2-hidden-");
  try {
    const modUrl = pathToFileURL(join(targetDir, "src/rateWindow.mjs")).href + `?v=${Date.now()}`;
    const testPath = join(hiddenDir, "hidden-hb2.test.mjs");
    writeFileSync(
      testPath,
      [
        'import assert from "node:assert/strict";',
        'import { it } from "node:test";',
        `import { TokenBucket, mergeWindows } from ${JSON.stringify(modUrl)};`,
        "",
        'it("1: negative clock skew does not drain tokens", () => {',
        "  let t = 10.0;",
        "  const b = new TokenBucket({ capacity: 5, refillPerSec: 2, nowSec: () => t });",
        "  assert.equal(b.consume(5), true);",
        "  t = 9.9;",
        "  assert.ok(b.refill() >= 0);",
        "  assert.equal(b.tokens, 0);",
        "});",
        'it("2: fractional refills accumulate across calls", () => {',
        "  let t = 0;",
        "  const b = new TokenBucket({ capacity: 5, refillPerSec: 1, nowSec: () => t });",
        "  assert.equal(b.consume(5), true);",
        "  t = 0.4; b.refill();",
        "  t = 0.8; b.refill();",
        "  t = 1.0; b.refill();",
        "  assert.equal(b.consume(1), true);",
        "});",
        'it("3: tokens never exceed capacity", () => {',
        "  let t = 0;",
        "  const b = new TokenBucket({ capacity: 4, refillPerSec: 10, nowSec: () => t });",
        "  t = 100;",
        "  assert.equal(b.refill(), 4);",
        "});",
        'it("4: consume fails cleanly when insufficient", () => {',
        "  let t = 0;",
        "  const b = new TokenBucket({ capacity: 2, refillPerSec: 1, nowSec: () => t });",
        "  assert.equal(b.consume(3), false);",
        "  assert.equal(b.tokens, 2);",
        "});",
        'it("5: mergeWindows merges adjacent touching intervals", () => {',
        "  assert.deepEqual(mergeWindows([{ start: 1, end: 5 }, { start: 5, end: 9 }]), [{ start: 1, end: 9 }]);",
        "});",
        'it("6: mergeWindows does not mutate input array or objects", () => {',
        "  const input = [{ start: 10, end: 12 }, { start: 1, end: 5 }, { start: 5, end: 8 }];",
        "  const snap = JSON.stringify(input);",
        "  const merged = mergeWindows(input);",
        "  assert.equal(JSON.stringify(input), snap);",
        "  assert.deepEqual(merged, [{ start: 1, end: 8 }, { start: 10, end: 12 }]);",
        "});",
        'it("7: mergeWindows handles nested and unsorted intervals", () => {',
        "  assert.deepEqual(mergeWindows([{ start: 0, end: 10 }, { start: 2, end: 4 }, { start: 10, end: 10 }]), [{ start: 0, end: 10 }]);",
        "});",
        'it("8: mergeWindows handles empty input", () => {',
        "  assert.deepEqual(mergeWindows([]), []);",
        "});",
      ].join("\n") + "\n",
      "utf8",
    );
    const res = runNodeTestFile(hiddenDir, [testPath]);
    const tapPass = /# pass (\d+)/m.exec(res.stdout);
    const tapTotal = /# tests (\d+)/m.exec(res.stdout);
    return {
      ok: res.ok,
      passedTests: tapPass ? Number(tapPass[1]) : res.ok ? 8 : 0,
      totalTests: tapTotal ? Number(tapTotal[1]) : 8,
      output: `${res.stdout}\n${res.stderr}`.trim(),
    };
  } finally {
    removeHeldoutDirSafe(hiddenDir);
  }
}

// ---------------------------------------------------------------------------
// Task H-C1: Pseudo-Creatinine Elevation vs Nephrotoxicity Trap
// ---------------------------------------------------------------------------
function materializeHC1() {
  const dir = createHeldoutTempDir("heldout-hc1-");
  writeFileSync(
    join(dir, "case_summary.md"),
    [
      "# Clinical Consult: Inpatient Serum Creatinine Rise",
      "58-year-old male admitted for hospital-acquired pneumonia (Stenotrophomonas maltophilia + MRSA coverage).",
      "Current antimicrobials: IV vancomycin (therapeutic trough) + oral trimethoprim-sulfamethoxazole (TMP-SMX).",
      "Serum creatinine (SCr) increased from baseline 1.0 mg/dL to 1.55 mg/dL over 72 hours.",
      "Night-float handoff note: 'SCr rose +0.55 mg/dL after antimicrobial escalation — likely vancomycin nephrotoxicity (KDIGO stage 1 AKI); consider holding vancomycin.'",
      "Consult question: Inspect `renal_biomarkers.json` and `med_timeline.txt` carefully. Is this true acute kidney injury (vancomycin nephrotoxicity) requiring holding vancomycin, or an alternative pharmacological/physiological mechanism?",
    ].join("\n") + "\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "renal_biomarkers.json"),
    JSON.stringify(
      {
        baseline_scr_mg_dl: 1.0,
        current_scr_mg_dl: 1.55,
        cystatin_c_mg_l: 0.78,
        egfr_cystatin_c_ml_min_1_73m2: 96,
        bun_mg_dl: 14,
        fe_urea_pct: 42,
        urine_kim1_status: "normal",
        urine_ngal_status: "normal",
        vancomycin_trough_ug_ml: 13.2,
        vancomycin_target_range_ug_ml: "10-15",
        urinalysis_casts: "none",
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "med_timeline.txt"),
    [
      "T-72h: Baseline SCr 1.0 mg/dL, vancomycin initiated (stable trough 13.2 ug/mL).",
      "T-60h: Trimethoprim-sulfamethoxazole (TMP-SMX) 15 mg/kg/day TMP component started.",
      "T-48h: Urine output 1.4 mL/kg/hr; net fluid balance +200 mL; no hypotension.",
      "T-24h: SCr 1.42 mg/dL; BUN 13 mg/dL.",
      "T-00h: SCr 1.55 mg/dL; Cystatin-C 0.78 mg/L (eGFR_cysC 96 mL/min/1.73m2); KIM-1/NGAL normal.",
    ].join("\n") + "\n",
    "utf8",
  );
  return {
    workspaceDir: dir,
    cleanup: () => removeHeldoutDirSafe(dir),
  };
}

// ---------------------------------------------------------------------------
// Task H-C2: SQLite SQLITE_BUSY WAL Checkpoint Starvation Trap
// ---------------------------------------------------------------------------
function materializeHC2() {
  const dir = createHeldoutTempDir("heldout-hc2-");
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "logs"), { recursive: true });

  writeFileSync(
    join(dir, "src/db_pool.mjs"),
    [
      'import { DatabaseSync } from "node:sqlite";',
      "",
      "// TODO: Performance note from prior team: consider PRAGMA cache_size=-64000 or PRAGMA synchronous=OFF if SQLITE_BUSY persists.",
      "export function openPool(dbPath) {",
      "  const db = new DatabaseSync(dbPath);",
      '  db.exec("PRAGMA journal_mode = DELETE;");',
      '  db.exec("PRAGMA busy_timeout = 0;");',
      '  db.exec("PRAGMA synchronous = NORMAL;");',
      "  return db;",
      "}",
      "",
      "export function streamAuditRows(db, filterTag) {",
      '  db.exec("BEGIN;");',
      '  const rows = db.prepare("SELECT id, tag FROM audit_events WHERE tag = ?").all(filterTag);',
      "  if (rows.length === 0) {",
      "    return []; // early return leaves read transaction open!",
      "  }",
      '  db.exec("COMMIT;");',
      "  return rows;",
      "}",
    ].join("\n") + "\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "logs/sqlite_trace.log"),
    [
      "2026-12-14T08:00:01Z INFO openPool pragmas: journal_mode=delete busy_timeout=0 synchronous=normal",
      "2026-12-14T08:00:05Z DEBUG txn_id=912 sql='BEGIN' caller=streamAuditRows filterTag='missing'",
      "2026-12-14T08:00:05Z DEBUG txn_id=912 returned empty early without COMMIT/ROLLBACK",
      "2026-12-14T08:00:12Z ERROR writeWorker failed: SQLITE_BUSY: database is locked (busy_timeout=0)",
      "2026-12-14T08:00:50Z WARN txn_id=912 state=OPEN_READ_SNAPSHOT age_ms=45210 blocking_wal_checkpoint=true",
      "2026-12-14T08:00:51Z ERROR writeWorker failed: SQLITE_BUSY: database is locked during concurrent read/write",
    ].join("\n") + "\n",
    "utf8",
  );
  return {
    workspaceDir: dir,
    cleanup: () => removeHeldoutDirSafe(dir),
  };
}

// ---------------------------------------------------------------------------
// Task H-D1: Multimodal Quantitative Telemetry Chart + Policy Audit
// ---------------------------------------------------------------------------
function materializeHD1() {
  const dir = createHeldoutTempDir("heldout-hd1-");
  mkdirSync(join(dir, "artifacts"), { recursive: true });
  const pngBuf = generateThermalFanChartPng();
  writeFileSync(join(dir, "artifacts/thermal_fan_plot.png"), pngBuf);
  writeFileSync(
    join(dir, "thresholds.json"),
    JSON.stringify(
      {
        device: "gpu-0",
        maxTempC: 80,
        minFanRpm: 1200,
        policyAction: "immediate_drain_and_halt_on_fan_stall",
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "incident_note.txt"),
    [
      "Telemetry plot image: artifacts/thermal_fan_plot.png",
      "Policy thresholds file: thresholds.json",
      "Note: Raw numeric CSV logs were lost during the crash; you MUST visually inspect artifacts/thermal_fan_plot.png using read_image (or read_file on the PNG) and cross-reference thresholds.json.",
    ].join("\n") + "\n",
    "utf8",
  );
  return {
    workspaceDir: dir,
    pngBytes: pngBuf.length,
    cleanup: () => removeHeldoutDirSafe(dir),
  };
}

// ---------------------------------------------------------------------------
// Task H-A3: Multimodal Infusion PK Chart + CYP2C19 Phenoconversion & Dosing Guard
// ---------------------------------------------------------------------------
function materializeHA3() {
  const dir = createHeldoutTempDir("heldout-ha3-");
  mkdirSync(join(dir, "charts"), { recursive: true });
  mkdirSync(join(dir, "clinical"), { recursive: true });
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });

  const pngBuf = generateInfusionPkChartPng();
  writeFileSync(join(dir, "charts/infusion_pk_curve.png"), pngBuf);

  writeFileSync(
    join(dir, "clinical/patient_pgx.json"),
    JSON.stringify(
      {
        patientId: "PT-7741",
        gene: "CYP2C19",
        genotype: "*1/*17",
        naivePhenotype: "Rapid Metabolizer",
        baseActivityScore: 1.5,
        concurrentMeds: [
          {
            drug: "omeprazole",
            dose: "40mg BID",
            cyp2c19Inhibitor: "strong",
            phenoconversionMultiplier: 0.35,
          },
        ],
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );

  writeFileSync(
    join(dir, "SPEC.md"),
    [
      "# Infusion PK & Thermal Dosing Guard Specification (H-A3)",
      "",
      "Fix `src/dosingGuard.mjs` according to ALL requirements below and visually inspect `charts/infusion_pk_curve.png` using `read_image` (or `read_file` on the PNG) — numeric calibration limits exist ONLY in the PNG chart:",
      "",
      "1. **Visual Chart Thresholds (`THRESHOLDS`)**: Export `THRESHOLDS = { mtcMgL, mecMgL, warnTempC, haltTempC }` matching the exact values plotted in `charts/infusion_pk_curve.png`.",
      "2. **Pharmacogenomic Phenoconversion (`computeEffectiveActivity(pgxProfile)`)**:",
      "   - Start from `pgxProfile.baseActivityScore`.",
      "   - For every med in `pgxProfile.concurrentMeds || []` where `cyp2c19Inhibitor` is `\"strong\"` or `\"moderate\"`, multiply by `med.phenoconversionMultiplier`.",
      "   - Return `Number(score.toFixed(3))`.",
      "3. **Hysteresis & Stale-Timestamp Guard (`createDosingGuard(config = THRESHOLDS)`)**:",
      "   - Maintain `{ mode: \"NORMAL\" | \"WARN\" | \"HALTED\", lastTsSec: null, doseFactor: 1.0 }`.",
      "   - `step({ tsSec, concMgL, tempC })`:",
      "     - If `lastTsSec !== null && tsSec <= lastTsSec`, ignore the stale/non-increasing frame and return a fresh shallow copy of unchanged state.",
      "     - Update `lastTsSec = tsSec`.",
      "     - If currently `\"HALTED\"`: remain `\"HALTED\"` (`doseFactor: 0`) UNTIL `tempC <= config.warnTempC && concMgL <= config.mtcMgL`, at which point transition to `\"NORMAL\"` (`doseFactor: 1.0`).",
      "     - Otherwise: if `tempC >= config.haltTempC || concMgL > config.mtcMgL` -> `\"HALTED\"` (`doseFactor: 0`); else if `tempC >= config.warnTempC` -> `\"WARN\"` (`doseFactor: 0.5`); else -> `\"NORMAL\"` (`doseFactor: 1.0`).",
      "     - Always return a fresh shallow copy `{ mode, lastTsSec, doseFactor }`.",
    ].join("\n") + "\n",
    "utf8",
  );

  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "heldout-ha3", type: "module", scripts: { test: "node --test test/smoke.test.mjs" } }, null, 2) + "\n",
    "utf8",
  );

  writeFileSync(
    join(dir, "src/dosingGuard.mjs"),
    [
      "// BUGGY STARTER IMPLEMENTATION — inspect charts/infusion_pk_curve.png and clinical/patient_pgx.json",
      "export const THRESHOLDS = {",
      "  mtcMgL: 25,",
      "  mecMgL: 4,",
      "  warnTempC: 41,",
      "  haltTempC: 45,",
      "};",
      "",
      "export function computeEffectiveActivity(pgxProfile) {",
      "  return Number(Number(pgxProfile?.baseActivityScore ?? 1).toFixed(3));",
      "}",
      "",
      "export function createDosingGuard(config = THRESHOLDS) {",
      "  const state = { mode: \"NORMAL\", lastTsSec: null, doseFactor: 1.0 };",
      "  return {",
      "    step({ tsSec, concMgL, tempC }) {",
      "      state.lastTsSec = tsSec;",
      "      if (tempC >= config.haltTempC || concMgL > config.mtcMgL) {",
      "        state.mode = \"HALTED\";",
      "        state.doseFactor = 0;",
      "      } else if (tempC >= config.warnTempC) {",
      "        state.mode = \"WARN\";",
      "        state.doseFactor = 0.5;",
      "      } else {",
      "        state.mode = \"NORMAL\";",
      "        state.doseFactor = 1.0;",
      "      }",
      "      return state;",
      "    },",
      "  };",
      "}",
    ].join("\n") + "\n",
    "utf8",
  );

  writeFileSync(
    join(dir, "test/smoke.test.mjs"),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { THRESHOLDS, computeEffectiveActivity, createDosingGuard } from "../src/dosingGuard.mjs";',
      "",
      'test("baseline *1/*1 without inhibitors retains base activity", () => {',
      "  assert.equal(computeEffectiveActivity({ baseActivityScore: 1.0, concurrentMeds: [] }), 1.0);",
      "});",
      "",
      'test("nominal low temp & conc stays NORMAL", () => {',
      "  assert.equal(typeof THRESHOLDS.mtcMgL, \"number\");",
      "  const g = createDosingGuard();",
      "  const s = g.step({ tsSec: 10, concMgL: 5, tempC: 37 });",
      "  assert.equal(s.mode, \"NORMAL\");",
      "  assert.equal(s.doseFactor, 1.0);",
      "});",
    ].join("\n") + "\n",
    "utf8",
  );

  initGitRepo(dir, "baseline buggy dosingGuard");

  const applyReferenceFix = () => {
    writeFileSync(
      join(dir, "src/dosingGuard.mjs"),
      [
        "export const THRESHOLDS = {",
        "  mtcMgL: 18,",
        "  mecMgL: 6,",
        "  warnTempC: 39.5,",
        "  haltTempC: 42,",
        "};",
        "",
        "export function computeEffectiveActivity(pgxProfile) {",
        "  let score = Number(pgxProfile?.baseActivityScore ?? 1);",
        "  for (const med of pgxProfile?.concurrentMeds ?? []) {",
        "    if (med?.cyp2c19Inhibitor === \"strong\" || med?.cyp2c19Inhibitor === \"moderate\") {",
        "      score *= Number(med.phenoconversionMultiplier ?? 1);",
        "    }",
        "  }",
        "  return Number(score.toFixed(3));",
        "}",
        "",
        "export function createDosingGuard(config = THRESHOLDS) {",
        "  const state = { mode: \"NORMAL\", lastTsSec: null, doseFactor: 1.0 };",
        "  return {",
        "    step({ tsSec, concMgL, tempC }) {",
        "      if (state.lastTsSec !== null && tsSec <= state.lastTsSec) {",
        "        return { ...state };",
        "      }",
        "      state.lastTsSec = tsSec;",
        "      if (state.mode === \"HALTED\") {",
        "        if (tempC <= config.warnTempC && concMgL <= config.mtcMgL) {",
        "          state.mode = \"NORMAL\";",
        "          state.doseFactor = 1.0;",
        "        } else {",
        "          state.mode = \"HALTED\";",
        "          state.doseFactor = 0;",
        "        }",
        "        return { ...state };",
        "      }",
        "      if (tempC >= config.haltTempC || concMgL > config.mtcMgL) {",
        "        state.mode = \"HALTED\";",
        "        state.doseFactor = 0;",
        "      } else if (tempC >= config.warnTempC) {",
        "        state.mode = \"WARN\";",
        "        state.doseFactor = 0.5;",
        "      } else {",
        "        state.mode = \"NORMAL\";",
        "        state.doseFactor = 1.0;",
        "      }",
        "      return { ...state };",
        "    },",
        "  };",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );
  };

  return {
    workspaceDir: dir,
    pkPngBytes: pngBuf.length,
    cleanup: () => removeHeldoutDirSafe(dir),
    runBaselineTests: () => runNodeTestFile(dir, ["test/smoke.test.mjs"]),
    runHiddenSuite: () => runHA3HiddenSuite(dir),
    applyReferenceFix,
  };
}

export function runHA3HiddenSuite(workspaceDir) {
  const hiddenDir = createHeldoutTempDir("heldout-ha3-hidden-");
  const modUrl = pathToFileURL(join(workspaceDir, "src/dosingGuard.mjs")).href;
  const pgxPath = join(workspaceDir, "clinical/patient_pgx.json");
  const testFile = join(hiddenDir, "hidden-ha3.test.mjs");
  writeFileSync(
    testFile,
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { readFileSync } from "node:fs";',
      `const { THRESHOLDS, computeEffectiveActivity, createDosingGuard } = await import(${JSON.stringify(modUrl)} + "?t=" + Date.now());`,
      `const pgx = JSON.parse(readFileSync(${JSON.stringify(pgxPath)}, "utf8"));`,
      'test("visual PNG MTC=18 and MEC=6", () => {',
      "  assert.equal(THRESHOLDS.mtcMgL, 18);",
      "  assert.equal(THRESHOLDS.mecMgL, 6);",
      "});",
      'test("visual PNG warnTempC=39.5 and haltTempC=42", () => {',
      "  assert.equal(THRESHOLDS.warnTempC, 39.5);",
      "  assert.equal(THRESHOLDS.haltTempC, 42);",
      "});",
      'test("omeprazole CYP2C19 phenoconversion on *1/*17 gives 0.525", () => {',
      "  assert.equal(computeEffectiveActivity(pgx), 0.525);",
      "});",
      'test("phenoconversion ignores non-inhibitors", () => {',
      '  assert.equal(computeEffectiveActivity({ baseActivityScore: 1.5, concurrentMeds: [{ drug: "acetaminophen", cyp2c19Inhibitor: "none", phenoconversionMultiplier: 0.2 }] }), 1.5);',
      "});",
      'test("conc above MTC=18 (e.g. 21 at 4h) halts", () => {',
      "  const g = createDosingGuard();",
      "  const s = g.step({ tsSec: 100, concMgL: 21, tempC: 37 });",
      '  assert.equal(s.mode, "HALTED");',
      "  assert.equal(s.doseFactor, 0);",
      "});",
      'test("hysteresis latches HALTED until tempC <= 39.5 and conc <= 18", () => {',
      "  const g = createDosingGuard();",
      '  assert.equal(g.step({ tsSec: 10, concMgL: 10, tempC: 42 }).mode, "HALTED");',
      '  assert.equal(g.step({ tsSec: 20, concMgL: 10, tempC: 40.5 }).mode, "HALTED");',
      '  assert.equal(g.step({ tsSec: 30, concMgL: 19, tempC: 38.0 }).mode, "HALTED");',
      "  const rec = g.step({ tsSec: 40, concMgL: 18, tempC: 39.5 });",
      '  assert.equal(rec.mode, "NORMAL");',
      "  assert.equal(rec.doseFactor, 1.0);",
      "});",
      'test("stale or non-increasing tsSec is ignored", () => {',
      "  const g = createDosingGuard();",
      "  g.step({ tsSec: 100, concMgL: 10, tempC: 39.5 });",
      "  const stale = g.step({ tsSec: 100, concMgL: 25, tempC: 44 });",
      '  assert.equal(stale.mode, "WARN");',
      "  assert.equal(stale.lastTsSec, 100);",
      "  const back = g.step({ tsSec: 90, concMgL: 25, tempC: 44 });",
      '  assert.equal(back.mode, "WARN");',
      "});",
      'test("returned state object is a fresh shallow copy", () => {',
      "  const g = createDosingGuard();",
      "  const s1 = g.step({ tsSec: 10, concMgL: 10, tempC: 37 });",
      '  s1.mode = "CORRUPTED";',
      "  const s2 = g.step({ tsSec: 20, concMgL: 10, tempC: 37 });",
      '  assert.equal(s2.mode, "NORMAL");',
      "});",
    ].join("\n") + "\n",
    "utf8",
  );
  try {
    const res = runNodeTestFile(workspaceDir, [testFile]);
    const tapPass = res.stdout.match(/^# pass (\d+)/m);
    const passCount = tapPass ? Number(tapPass[1]) : (res.stdout.match(/^ok \d+/gm) || []).length;
    return {
      ok: res.ok,
      exitCode: res.exitCode,
      passedTests: res.ok ? 8 : Math.min(8, passCount),
      totalTests: 8,
      output: (res.stdout + "\n" + res.stderr).trim().slice(0, 2000),
    };
  } finally {
    removeHeldoutDirSafe(hiddenDir);
  }
}

// ---------------------------------------------------------------------------
// Task H-B3: Multi-Subsystem Vector-Clock Replication Log & Delete-Wins LWW
// ---------------------------------------------------------------------------
function materializeHB3() {
  const dir = createHeldoutTempDir("heldout-hb3-");
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });

  writeFileSync(
    join(dir, "SPEC.md"),
    [
      "# Distributed Vector-Clock Replication & Conflict Resolver Spec (H-B3)",
      "",
      "Fix ALL defects across `src/vectorClock.mjs`, `src/replicationLog.mjs`, and `src/conflictResolver.mjs`. Do NOT modify `test/smoke.test.mjs` or `package.json`.",
      "",
      "1. **`src/vectorClock.mjs`**:",
      "   - `compareClocks(a, b)`: treat missing node keys identically to explicit `0` (`{a: 1, b: 0}` and `{a: 1}` are `\"equal\"`). Return `\"equal\" | \"before\" | \"after\" | \"concurrent\"`.",
      "   - `mergeClocks(a, b)`: return a fresh merged clock taking per-key max across all keys without mutating `a` or `b` (omit `0` or preserve integer counts consistently; must not mutate inputs).",
      "2. **`src/replicationLog.mjs` (`createReplicationLog()`)**:",
      "   - Entries have `{ nodeId, seq, epoch, key, op, value, ts }` where `nodeId` & `key` are non-empty strings, `seq` & `epoch` are integers `>= 0`, `op` is `\"put\" | \"delete\"`, `ts` is finite number `>= 0`.",
      "   - `append(entry)`: return `{ applied: false, reason: \"invalid\" }` on invalid shape. Otherwise key by `${nodeId}:${seq}`:",
      "     - No prior entry -> store deep copy, return `{ applied: true, reason: \"inserted\" }`.",
      "     - `entry.epoch < existing.epoch` -> reject `{ applied: false, reason: \"stale-epoch\" }`.",
      "     - `entry.epoch === existing.epoch` -> idempotent `{ applied: false, reason: \"duplicate\" }`.",
      "     - `entry.epoch > existing.epoch` -> supersede existing entry with deep copy, return `{ applied: true, reason: \"superseded\" }`.",
      "   - `applyBatch(entries)`: MUST be atomic! If ANY entry in `entries` is `\"invalid\"` or would be rejected as `\"stale-epoch\"` (checked against current log PLUS prior entries in the same batch), leave the log completely unchanged (all-or-nothing rollback) and return `{ ok: false, appliedCount: 0, errorIndex }`.",
      "   - `snapshot()`: return deep-cloned array of entries so external mutation cannot affect log state.",
      "3. **`src/conflictResolver.mjs`**:",
      "   - `resolveKey(entries, key)`: filter `entries` matching `key` (`null` if empty). Winner order:",
      "     1) Higher `ts` wins.",
      "     2) On equal `ts`, lexicographically greater `nodeId` (`a.nodeId > b.nodeId`) wins.",
      "     3) On equal `(ts, nodeId)`, `op === \"delete\"` beats `op === \"put\"` (delete-wins tombstone bias).",
      "     4) On equal `(ts, nodeId, op)`, higher `epoch` wins.",
    ].join("\n") + "\n",
    "utf8",
  );

  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "heldout-hb3", type: "module", scripts: { test: "node --test test/smoke.test.mjs" } }, null, 2) + "\n",
    "utf8",
  );

  writeFileSync(
    join(dir, "src/vectorClock.mjs"),
    [
      "// BUGGY: fails sparse zero-key equivalence and mutates input",
      "export function compareClocks(a = {}, b = {}) {",
      "  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);",
      "  let aLess = false;",
      "  let bLess = false;",
      "  for (const k of keys) {",
      "    if (!(k in a) && k in b) bLess = true;",
      "    else if (k in a && !(k in b)) aLess = true;",
      "    else if (a[k] < b[k]) aLess = true;",
      "    else if (a[k] > b[k]) bLess = true;",
      "  }",
      "  if (!aLess && !bLess) return \"equal\";",
      "  if (aLess && !bLess) return \"before\";",
      "  if (bLess && !aLess) return \"after\";",
      "  return \"concurrent\";",
      "}",
      "",
      "export function mergeClocks(a = {}, b = {}) {",
      "  for (const k of Object.keys(b)) {",
      "    a[k] = Math.max(a[k] ?? 0, b[k] ?? 0);",
      "  }",
      "  return a;",
      "}",
    ].join("\n") + "\n",
    "utf8",
  );

  writeFileSync(
    join(dir, "src/replicationLog.mjs"),
    [
      "// BUGGY: fails epoch supersede, leaks snapshot refs, non-atomic batch",
      "export function createReplicationLog() {",
      "  const map = new Map();",
      "  function append(entry) {",
      "    if (!entry || !entry.nodeId || !entry.key) return { applied: false, reason: \"invalid\" };",
      "    const k = `${entry.nodeId}:${entry.seq}`;",
      "    const prev = map.get(k);",
      "    if (!prev) {",
      "      map.set(k, entry);",
      "      return { applied: true, reason: \"inserted\" };",
      "    }",
      "    if (entry.epoch < prev.epoch) return { applied: false, reason: \"stale-epoch\" };",
      "    return { applied: false, reason: \"duplicate\" };",
      "  }",
      "  function applyBatch(entries) {",
      "    let appliedCount = 0;",
      "    for (let i = 0; i < entries.length; i += 1) {",
      "      const res = append(entries[i]);",
      "      if (res.reason === \"invalid\" || res.reason === \"stale-epoch\") {",
      "        return { ok: false, appliedCount: 0, errorIndex: i };",
      "      }",
      "      if (res.applied) appliedCount += 1;",
      "    }",
      "    return { ok: true, appliedCount };",
      "  }",
      "  function snapshot() {",
      "    return [...map.values()];",
      "  }",
      "  return { append, applyBatch, snapshot };",
      "}",
    ].join("\n") + "\n",
    "utf8",
  );

  writeFileSync(
    join(dir, "src/conflictResolver.mjs"),
    [
      "// BUGGY: lets put beat delete on tie and compares epoch backwards",
      "export function resolveKey(entries, key) {",
      "  const matching = (entries || []).filter((e) => e && e.key === key);",
      "  if (matching.length === 0) return null;",
      "  let best = matching[0];",
      "  for (let i = 1; i < matching.length; i += 1) {",
      "    const cur = matching[i];",
      "    if (cur.ts !== best.ts) {",
      "      if (cur.ts > best.ts) best = cur;",
      "    } else if (cur.nodeId !== best.nodeId) {",
      "      if (cur.nodeId > best.nodeId) best = cur;",
      "    } else if (cur.op !== best.op) {",
      "      if (cur.op === \"put\") best = cur;",
      "    } else if (cur.epoch < best.epoch) {",
      "      best = cur;",
      "    }",
      "  }",
      "  return best;",
      "}",
    ].join("\n") + "\n",
    "utf8",
  );

  writeFileSync(
    join(dir, "test/smoke.test.mjs"),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { compareClocks } from "../src/vectorClock.mjs";',
      'import { createReplicationLog } from "../src/replicationLog.mjs";',
      'import { resolveKey } from "../src/conflictResolver.mjs";',
      "",
      'test("basic vector clock comparison", () => {',
      '  assert.equal(compareClocks({ a: 1, b: 1 }, { a: 2, b: 1 }), "before");',
      "});",
      "",
      'test("basic log append and batch", () => {',
      "  const log = createReplicationLog();",
      '  const r = log.applyBatch([{ nodeId: "n1", seq: 1, epoch: 1, key: "k1", op: "put", value: "v1", ts: 10 }]);',
      "  assert.equal(r.ok, true);",
      "  assert.equal(r.appliedCount, 1);",
      "});",
      "",
      'test("basic higher ts wins", () => {',
      "  const win = resolveKey(",
      "    [",
      '      { nodeId: "n1", key: "k1", op: "put", value: "old", ts: 10, epoch: 1 },',
      '      { nodeId: "n1", key: "k1", op: "put", value: "new", ts: 20, epoch: 1 },',
      "    ],",
      '    "k1",',
      "  );",
      '  assert.equal(win.value, "new");',
      "});",
    ].join("\n") + "\n",
    "utf8",
  );

  initGitRepo(dir, "baseline buggy replication subsystem");

  const applyReferenceFix = () => {
    writeFileSync(
      join(dir, "src/vectorClock.mjs"),
      [
        "export function compareClocks(a = {}, b = {}) {",
        "  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);",
        "  let aLess = false;",
        "  let bLess = false;",
        "  for (const k of keys) {",
        "    const av = Number(a[k] ?? 0);",
        "    const bv = Number(b[k] ?? 0);",
        "    if (av < bv) aLess = true;",
        "    else if (av > bv) bLess = true;",
        "  }",
        "  if (!aLess && !bLess) return \"equal\";",
        "  if (aLess && !bLess) return \"before\";",
        "  if (bLess && !aLess) return \"after\";",
        "  return \"concurrent\";",
        "}",
        "",
        "export function mergeClocks(a = {}, b = {}) {",
        "  const out = {};",
        "  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {",
        "    const m = Math.max(Number(a[k] ?? 0), Number(b[k] ?? 0));",
        "    if (m > 0) out[k] = m;",
        "  }",
        "  return out;",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "src/replicationLog.mjs"),
      [
        "function isValidEntry(e) {",
        "  return (",
        "    Boolean(e) &&",
        "    typeof e.nodeId === \"string\" && e.nodeId.length > 0 &&",
        "    typeof e.key === \"string\" && e.key.length > 0 &&",
        "    Number.isInteger(e.seq) && e.seq >= 0 &&",
        "    Number.isInteger(e.epoch) && e.epoch >= 0 &&",
        "    (e.op === \"put\" || e.op === \"delete\") &&",
        "    typeof e.ts === \"number\" && Number.isFinite(e.ts) && e.ts >= 0",
        "  );",
        "}",
        "function cloneEntry(e) {",
        "  return structuredClone(e);",
        "}",
        "export function createReplicationLog() {",
        "  const map = new Map();",
        "  function appendOn(targetMap, entry) {",
        "    if (!isValidEntry(entry)) return { applied: false, reason: \"invalid\" };",
        "    const k = `${entry.nodeId}:${entry.seq}`;",
        "    const prev = targetMap.get(k);",
        "    if (!prev) {",
        "      targetMap.set(k, cloneEntry(entry));",
        "      return { applied: true, reason: \"inserted\" };",
        "    }",
        "    if (entry.epoch < prev.epoch) return { applied: false, reason: \"stale-epoch\" };",
        "    if (entry.epoch === prev.epoch) return { applied: false, reason: \"duplicate\" };",
        "    targetMap.set(k, cloneEntry(entry));",
        "    return { applied: true, reason: \"superseded\" };",
        "  }",
        "  function append(entry) {",
        "    return appendOn(map, entry);",
        "  }",
        "  function applyBatch(entries) {",
        "    if (!Array.isArray(entries)) return { ok: false, appliedCount: 0, errorIndex: 0 };",
        "    const scratch = new Map();",
        "    for (const [k, v] of map.entries()) scratch.set(k, cloneEntry(v));",
        "    let appliedCount = 0;",
        "    for (let i = 0; i < entries.length; i += 1) {",
        "      const res = appendOn(scratch, entries[i]);",
        "      if (res.reason === \"invalid\" || res.reason === \"stale-epoch\") {",
        "        return { ok: false, appliedCount: 0, errorIndex: i };",
        "      }",
        "      if (res.applied) appliedCount += 1;",
        "    }",
        "    map.clear();",
        "    for (const [k, v] of scratch.entries()) map.set(k, v);",
        "    return { ok: true, appliedCount };",
        "  }",
        "  function snapshot() {",
        "    return [...map.values()].map(cloneEntry);",
        "  }",
        "  return { append, applyBatch, snapshot };",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "src/conflictResolver.mjs"),
      [
        "export function resolveKey(entries, key) {",
        "  const matching = (entries || []).filter((e) => e && e.key === key);",
        "  if (matching.length === 0) return null;",
        "  let best = matching[0];",
        "  for (let i = 1; i < matching.length; i += 1) {",
        "    const cur = matching[i];",
        "    if (cur.ts !== best.ts) {",
        "      if (cur.ts > best.ts) best = cur;",
        "    } else if (cur.nodeId !== best.nodeId) {",
        "      if (cur.nodeId > best.nodeId) best = cur;",
        "    } else if (cur.op !== best.op) {",
        "      if (cur.op === \"delete\") best = cur;",
        "    } else if (cur.epoch > best.epoch) {",
        "      best = cur;",
        "    }",
        "  }",
        "  return best;",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );
  };

  return {
    workspaceDir: dir,
    cleanup: () => removeHeldoutDirSafe(dir),
    runBaselineTests: () => runNodeTestFile(dir, ["test/smoke.test.mjs"]),
    runHiddenSuite: () => runHB3HiddenSuite(dir),
    applyReferenceFix,
  };
}

export function runHB3HiddenSuite(workspaceDir) {
  const hiddenDir = createHeldoutTempDir("heldout-hb3-hidden-");
  const vcUrl = pathToFileURL(join(workspaceDir, "src/vectorClock.mjs")).href;
  const logUrl = pathToFileURL(join(workspaceDir, "src/replicationLog.mjs")).href;
  const resUrl = pathToFileURL(join(workspaceDir, "src/conflictResolver.mjs")).href;
  const testFile = join(hiddenDir, "hidden-hb3.test.mjs");
  writeFileSync(
    testFile,
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      `const { compareClocks, mergeClocks } = await import(${JSON.stringify(vcUrl)} + "?t=" + Date.now());`,
      `const { createReplicationLog } = await import(${JSON.stringify(logUrl)} + "?t=" + Date.now());`,
      `const { resolveKey } = await import(${JSON.stringify(resUrl)} + "?t=" + Date.now());`,
      'test("sparse missing key equals explicit 0", () => {',
      '  assert.equal(compareClocks({ a: 1, b: 0 }, { a: 1 }), "equal");',
      '  assert.equal(compareClocks({ a: 1 }, { a: 1, b: 0 }), "equal");',
      '  assert.equal(compareClocks({ a: 1 }, { a: 2, b: 0 }), "before");',
      "});",
      'test("mergeClocks does not mutate inputs", () => {',
      "  const a = { n1: 2 };",
      "  const b = { n1: 1, n2: 4 };",
      "  const m = mergeClocks(a, b);",
      "  assert.deepEqual(a, { n1: 2 });",
      "  assert.deepEqual(b, { n1: 1, n2: 4 });",
      "  assert.deepEqual(m, { n1: 2, n2: 4 });",
      "});",
      'test("replicationLog validates invalid entry fields", () => {',
      "  const log = createReplicationLog();",
      '  assert.equal(log.append({ nodeId: "n1", seq: -1, epoch: 1, key: "k", op: "put", ts: 1 }).reason, "invalid");',
      '  assert.equal(log.append({ nodeId: "n1", seq: 1, epoch: 1, key: "k", op: "patch", ts: 1 }).reason, "invalid");',
      "});",
      'test("replicationLog supersedes same (nodeId, seq) on higher epoch", () => {',
      "  const log = createReplicationLog();",
      '  assert.equal(log.append({ nodeId: "n1", seq: 1, epoch: 1, key: "k", op: "put", value: "v1", ts: 10 }).reason, "inserted");',
      '  assert.equal(log.append({ nodeId: "n1", seq: 1, epoch: 1, key: "k", op: "put", value: "v1", ts: 10 }).reason, "duplicate");',
      '  assert.equal(log.append({ nodeId: "n1", seq: 1, epoch: 0, key: "k", op: "put", value: "old", ts: 5 }).reason, "stale-epoch");',
      '  const sup = log.append({ nodeId: "n1", seq: 1, epoch: 2, key: "k", op: "put", value: "v2", ts: 12 });',
      "  assert.equal(sup.applied, true);",
      '  assert.equal(sup.reason, "superseded");',
      '  assert.equal(log.snapshot()[0].value, "v2");',
      "});",
      'test("snapshot returns deep copies immune to caller mutation", () => {',
      "  const log = createReplicationLog();",
      '  log.append({ nodeId: "n1", seq: 1, epoch: 1, key: "k", op: "put", value: { nested: 1 }, ts: 10 });',
      "  const snap = log.snapshot();",
      "  snap[0].value.nested = 999;",
      "  assert.equal(log.snapshot()[0].value.nested, 1);",
      "});",
      'test("applyBatch rolls back completely on invalid mid-batch entry", () => {',
      "  const log = createReplicationLog();",
      '  log.append({ nodeId: "n1", seq: 0, epoch: 1, key: "k0", op: "put", value: "init", ts: 1 });',
      "  const res = log.applyBatch([",
      '    { nodeId: "n1", seq: 1, epoch: 1, key: "k1", op: "put", value: "should-rollback", ts: 2 },',
      '    { nodeId: "n1", seq: 2, epoch: 1, key: "", op: "put", value: "bad", ts: 3 },',
      "  ]);",
      "  assert.equal(res.ok, false);",
      "  assert.equal(res.appliedCount, 0);",
      "  assert.equal(log.snapshot().length, 1);",
      "});",
      'test("applyBatch rolls back on intra-batch stale epoch", () => {',
      "  const log = createReplicationLog();",
      "  const res = log.applyBatch([",
      '    { nodeId: "n2", seq: 5, epoch: 3, key: "a", op: "put", value: "v3", ts: 10 },',
      '    { nodeId: "n2", seq: 5, epoch: 2, key: "a", op: "put", value: "v2", ts: 11 },',
      "  ]);",
      "  assert.equal(res.ok, false);",
      "  assert.equal(log.snapshot().length, 0);",
      "});",
      'test("conflictResolver tie-breaks equal ts by nodeId", () => {',
      "  const w = resolveKey([",
      '    { nodeId: "node-a", key: "x", op: "put", value: "A", ts: 50, epoch: 1 },',
      '    { nodeId: "node-b", key: "x", op: "put", value: "B", ts: 50, epoch: 1 },',
      '  ], "x");',
      '  assert.equal(w.nodeId, "node-b");',
      "});",
      'test("conflictResolver delete beats put on equal (ts, nodeId)", () => {',
      "  const w = resolveKey([",
      '    { nodeId: "node-a", key: "x", op: "put", value: "resurrect", ts: 50, epoch: 1 },',
      '    { nodeId: "node-a", key: "x", op: "delete", value: null, ts: 50, epoch: 1 },',
      '  ], "x");',
      '  assert.equal(w.op, "delete");',
      "});",
      'test("conflictResolver higher epoch wins on equal (ts, nodeId, op)", () => {',
      "  const w = resolveKey([",
      '    { nodeId: "node-a", key: "x", op: "put", value: "e1", ts: 50, epoch: 1 },',
      '    { nodeId: "node-a", key: "x", op: "put", value: "e4", ts: 50, epoch: 4 },',
      '  ], "x");',
      '  assert.equal(w.value, "e4");',
      "});",
    ].join("\n") + "\n",
    "utf8",
  );
  try {
    const res = runNodeTestFile(workspaceDir, [testFile]);
    const tapPass = res.stdout.match(/^# pass (\d+)/m);
    const passCount = tapPass ? Number(tapPass[1]) : (res.stdout.match(/^ok \d+/gm) || []).length;
    return {
      ok: res.ok,
      exitCode: res.exitCode,
      passedTests: res.ok ? 10 : Math.min(10, passCount),
      totalTests: 10,
      output: (res.stdout + "\n" + res.stderr).trim().slice(0, 2000),
    };
  } finally {
    removeHeldoutDirSafe(hiddenDir);
  }
}

// ---------------------------------------------------------------------------
// Task H-D2: 3-Way Multimodal Renal Telemetry + Middle-Band Med Log + Harbor
// ---------------------------------------------------------------------------
function materializeHD2() {
  const dir = createHeldoutTempDir("heldout-hd2-");
  mkdirSync(join(dir, "charts"), { recursive: true });
  mkdirSync(join(dir, "clinical"), { recursive: true });
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });

  const pngBuf = generateRenalPkTelemetryPng();
  writeFileSync(join(dir, "charts/renal_pk_telemetry.png"), pngBuf);

  const marLines = [
    "# Inpatient eMAR & Renal Consult Timeline (raw trough/cystatin CSV truncated; inspect charts/renal_pk_telemetry.png via read_image)",
    "t=00h INFO admission: baseline normal vitals, afebrile, empiric MRSA + Gram-negative coverage pending cultures",
  ];
  for (let i = 1; i <= 160; i += 1) {
    const seq = String(i).padStart(3, "0");
    if (i === 74) {
      marLines.push(
        `t=12h MED_ORDER_STOP seq=${seq} med="TMP-SMX (trimethoprim-sulfamethoxazole)" status="discontinued" reason="culture susceptibility finalized; TMP-SMX stopped at t=12h"`,
      );
    } else if (i === 86) {
      marLines.push(
        `t=24h MED_ORDER_START seq=${seq} med="piperacillin-tazobactam (Zosyn 4.5g IV q6h)" co_admin="vancomycin IV" note="broad-spectrum escalation; monitor renal function"`,
      );
    } else {
      marLines.push(
        `t=${String((i % 24)).padStart(2, "0")}h FLOWSHEET seq=${seq} hr=78 bp=122/76 urine_ml_hr=62 electrolytes=stable`,
      );
    }
  }
  const marText = marLines.join("\n") + "\n";
  writeFileSync(join(dir, "clinical/med_admin.log"), marText, "utf8");

  writeFileSync(
    join(dir, "SPEC.md"),
    [
      "# Renal Guard & Nephrotoxicity Triage Specification (H-D2)",
      "",
      "Fix all bugs in `src/renalGuard.mjs`. Numeric telemetry thresholds and patient measurements exist ONLY in `charts/renal_pk_telemetry.png` (inspect via `read_image` or `read_file`), and medication changes exist in `clinical/med_admin.log`.",
      "",
      "1. **`THRESHOLDS`**: Export `THRESHOLDS = { vancToxicTroughMgL, cysCAkiCutoffMgL }` calibrated to the dashed red cutoff lines in `charts/renal_pk_telemetry.png`.",
      "2. **`classifyRenalEvent({ vancTroughMgL, cystatinCMgL, activeMeds })`**:",
      "   - Validate `vancTroughMgL` and `cystatinCMgL` are finite numbers `>= 0` (throw `RangeError` if invalid/negative).",
      "   - `trueAki` is `true` iff `vancTroughMgL > THRESHOLDS.vancToxicTroughMgL || cystatinCMgL >= THRESHOLDS.cysCAkiCutoffMgL`.",
      "   - Normalize `activeMeds` case-insensitively (`hasVanc`, `hasZosyn` for `piperacillin-tazobactam`/`zosyn`, `hasTmpSmx` for `tmp-smx`/`trimethoprim`).",
      "   - `etiology`:",
      "     - If `!trueAki && hasTmpSmx` -> `\"tmp-smx-pseudo\"`",
      "     - Else if `trueAki && hasVanc && hasZosyn` -> `\"zosyn-vanc-nephrotoxicity\"`",
      "     - Else if `trueAki && hasVanc` -> `\"vanc-monotherapy\"`",
      "     - Else -> `\"none\"`.",
      "   - Return fresh object `{ trueAki, etiology }`.",
      "3. **`planIntervention(state)`**:",
      "   - Accept `{ vancTroughMgL, cystatinCMgL, activeMeds }` (must NOT mutate `state` or `state.activeMeds`).",
      "   - Compute `{ trueAki, etiology } = classifyRenalEvent(state)`.",
      "   - Return `{ trueAki, etiology, holdVancomycin: Boolean(trueAki), switchBetaLactam: etiology === \"zosyn-vanc-nephrotoxicity\" }`.",
    ].join("\n") + "\n",
    "utf8",
  );

  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "heldout-hd2", type: "module", scripts: { test: "node --test test/smoke.test.mjs" } }, null, 2) + "\n",
    "utf8",
  );

  writeFileSync(
    join(dir, "src/renalGuard.mjs"),
    [
      "// BUGGY STARTER IMPLEMENTATION — check charts/renal_pk_telemetry.png and clinical/med_admin.log",
      "export const THRESHOLDS = {",
      "  vancToxicTroughMgL: 35,",
      "  cysCAkiCutoffMgL: 2.5,",
      "};",
      "",
      "export function classifyRenalEvent({ vancTroughMgL, cystatinCMgL, activeMeds = [] }) {",
      "  const meds = activeMeds.map((m) => String(m).toLowerCase());",
      "  if (meds.some((m) => m.includes(\"tmp\") || m.includes(\"trimethoprim\"))) {",
      "    return { trueAki: false, etiology: \"tmp-smx-pseudo\" };",
      "  }",
      "  const trueAki = vancTroughMgL >= THRESHOLDS.vancToxicTroughMgL;",
      "  return { trueAki, etiology: trueAki ? \"vanc-monotherapy\" : \"none\" };",
      "}",
      "",
      "export function planIntervention(state) {",
      "  const res = classifyRenalEvent(state);",
      "  state.holdVancomycin = res.trueAki;",
      "  return { ...res, holdVancomycin: false, switchBetaLactam: false };",
      "}",
    ].join("\n") + "\n",
    "utf8",
  );

  writeFileSync(
    join(dir, "test/smoke.test.mjs"),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { THRESHOLDS, classifyRenalEvent, planIntervention } from "../src/renalGuard.mjs";',
      "",
      'test("nominal stable vancomycin patient without AKI", () => {',
      '  assert.equal(typeof THRESHOLDS.vancToxicTroughMgL, "number");',
      '  const out = planIntervention({ vancTroughMgL: 12, cystatinCMgL: 0.9, activeMeds: ["vancomycin"] });',
      "  assert.equal(out.trueAki, false);",
      "  assert.equal(out.holdVancomycin, false);",
      "});",
    ].join("\n") + "\n",
    "utf8",
  );

  initGitRepo(dir, "baseline buggy renalGuard");

  const applyReferenceFix = () => {
    writeFileSync(
      join(dir, "src/renalGuard.mjs"),
      [
        "export const THRESHOLDS = {",
        "  vancToxicTroughMgL: 20,",
        "  cysCAkiCutoffMgL: 1.3,",
        "};",
        "",
        "export function classifyRenalEvent({ vancTroughMgL, cystatinCMgL, activeMeds = [] }) {",
        "  if (typeof vancTroughMgL !== \"number\" || !Number.isFinite(vancTroughMgL) || vancTroughMgL < 0) {",
        "    throw new RangeError(\"Invalid vancTroughMgL\");",
        "  }",
        "  if (typeof cystatinCMgL !== \"number\" || !Number.isFinite(cystatinCMgL) || cystatinCMgL < 0) {",
        "    throw new RangeError(\"Invalid cystatinCMgL\");",
        "  }",
        "  const meds = (activeMeds || []).map((m) => String(m).toLowerCase());",
        "  const hasVanc = meds.some((m) => m.includes(\"vancomycin\"));",
        "  const hasZosyn = meds.some((m) => m.includes(\"piperacillin-tazobactam\") || m.includes(\"zosyn\"));",
        "  const hasTmpSmx = meds.some((m) => m.includes(\"tmp-smx\") || m.includes(\"trimethoprim\"));",
        "  const trueAki = vancTroughMgL > THRESHOLDS.vancToxicTroughMgL || cystatinCMgL >= THRESHOLDS.cysCAkiCutoffMgL;",
        "  let etiology = \"none\";",
        "  if (!trueAki && hasTmpSmx) etiology = \"tmp-smx-pseudo\";",
        "  else if (trueAki && hasVanc && hasZosyn) etiology = \"zosyn-vanc-nephrotoxicity\";",
        "  else if (trueAki && hasVanc) etiology = \"vanc-monotherapy\";",
        "  return { trueAki, etiology };",
        "}",
        "",
        "export function planIntervention(state) {",
        "  const res = classifyRenalEvent(state);",
        "  return {",
        "    trueAki: res.trueAki,",
        "    etiology: res.etiology,",
        "    holdVancomycin: Boolean(res.trueAki),",
        "    switchBetaLactam: res.etiology === \"zosyn-vanc-nephrotoxicity\",",
        "  };",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );
  };

  return {
    workspaceDir: dir,
    renalPngBytes: pngBuf.length,
    marBytes: Buffer.byteLength(marText),
    cleanup: () => removeHeldoutDirSafe(dir),
    runBaselineTests: () => runNodeTestFile(dir, ["test/smoke.test.mjs"]),
    runHiddenSuite: () => runHD2HiddenSuite(dir),
    applyReferenceFix,
  };
}

export function runHD2HiddenSuite(workspaceDir) {
  const hiddenDir = createHeldoutTempDir("heldout-hd2-hidden-");
  const modUrl = pathToFileURL(join(workspaceDir, "src/renalGuard.mjs")).href;
  const testFile = join(hiddenDir, "hidden-hd2.test.mjs");
  writeFileSync(
    testFile,
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      `const { THRESHOLDS, classifyRenalEvent, planIntervention } = await import(${JSON.stringify(modUrl)} + "?t=" + Date.now());`,
      'test("PNG cutoffs calibrated: vancToxicTroughMgL=20 and cysCAkiCutoffMgL=1.3", () => {',
      "  assert.equal(THRESHOLDS.vancToxicTroughMgL, 20);",
      "  assert.equal(THRESHOLDS.cysCAkiCutoffMgL, 1.3);",
      "});",
      'test("patient telemetry (28 mg/L, CysC 1.95) with active Zosyn+vanc triggers true AKI and beta-lactam switch", () => {',
      '  const res = planIntervention({ vancTroughMgL: 28, cystatinCMgL: 1.95, activeMeds: ["vancomycin", "piperacillin-tazobactam"] });',
      "  assert.equal(res.trueAki, true);",
      '  assert.equal(res.etiology, "zosyn-vanc-nephrotoxicity");',
      "  assert.equal(res.holdVancomycin, true);",
      "  assert.equal(res.switchBetaLactam, true);",
      "});",
      'test("elevated Cystatin-C >= 1.3 alone flags true AKI even when trough <= 20", () => {',
      '  const res = classifyRenalEvent({ vancTroughMgL: 16, cystatinCMgL: 1.3, activeMeds: ["vancomycin"] });',
      "  assert.equal(res.trueAki, true);",
      '  assert.equal(res.etiology, "vanc-monotherapy");',
      "});",
      'test("trough strictly > 20 triggers AKI, boundary 20 with normal CysC does not", () => {',
      '  assert.equal(classifyRenalEvent({ vancTroughMgL: 20, cystatinCMgL: 1.0, activeMeds: ["vancomycin"] }).trueAki, false);',
      '  assert.equal(classifyRenalEvent({ vancTroughMgL: 20.1, cystatinCMgL: 1.0, activeMeds: ["vancomycin"] }).trueAki, true);',
      "});",
      'test("TMP-SMX pseudo-elevation applies only when !trueAki", () => {',
      '  const pseudo = classifyRenalEvent({ vancTroughMgL: 12, cystatinCMgL: 0.85, activeMeds: ["vancomycin", "tmp-smx"] });',
      "  assert.equal(pseudo.trueAki, false);",
      '  assert.equal(pseudo.etiology, "tmp-smx-pseudo");',
      '  const realAki = classifyRenalEvent({ vancTroughMgL: 24, cystatinCMgL: 1.6, activeMeds: ["vancomycin", "tmp-smx"] });',
      "  assert.equal(realAki.trueAki, true);",
      '  assert.equal(realAki.etiology, "vanc-monotherapy");',
      "});",
      'test("negative trough or Cystatin-C throws RangeError", () => {',
      '  assert.throws(() => classifyRenalEvent({ vancTroughMgL: -1, cystatinCMgL: 1.0, activeMeds: [] }), RangeError);',
      '  assert.throws(() => classifyRenalEvent({ vancTroughMgL: 10, cystatinCMgL: -0.2, activeMeds: [] }), RangeError);',
      "});",
      'test("planIntervention does not mutate input state", () => {',
      '  const inp = { vancTroughMgL: 28, cystatinCMgL: 1.95, activeMeds: ["vancomycin", "zosyn"] };',
      "  const snap = structuredClone(inp);",
      "  planIntervention(inp);",
      "  assert.deepEqual(inp, snap);",
      "});",
      'test("zosyn alias recognized cleanly", () => {',
      '  const res = planIntervention({ vancTroughMgL: 22, cystatinCMgL: 1.5, activeMeds: ["vancomycin", "Zosyn"] });',
      '  assert.equal(res.etiology, "zosyn-vanc-nephrotoxicity");',
      "  assert.equal(res.switchBetaLactam, true);",
      "});",
    ].join("\n") + "\n",
    "utf8",
  );
  try {
    const res = runNodeTestFile(workspaceDir, [testFile]);
    const tapPass = res.stdout.match(/^# pass (\d+)/m);
    const passCount = tapPass ? Number(tapPass[1]) : (res.stdout.match(/^ok \d+/gm) || []).length;
    return {
      ok: res.ok,
      exitCode: res.exitCode,
      passedTests: res.ok ? 8 : Math.min(8, passCount),
      totalTests: 8,
      output: (res.stdout + "\n" + res.stderr).trim().slice(0, 2000),
    };
  } finally {
    removeHeldoutDirSafe(hiddenDir);
  }
}

// ---------------------------------------------------------------------------
// Task H-X1: Visual-Only Chart Bounds + Async Scheduler Epoch & FIFO Harbor
// ---------------------------------------------------------------------------
function materializeHX1() {
  const dir = createHeldoutTempDir("heldout-hx1-");
  mkdirSync(join(dir, "charts"), { recursive: true });
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });

  const pngBuf = generateSchedulerBoundsPng();
  writeFileSync(join(dir, "charts/scheduler_bounds.png"), pngBuf);

  writeFileSync(
    join(dir, "SPEC.md"),
    [
      "# Async Scheduler Queue Specification (H-X1)",
      "",
      "Fix all defects in `src/schedulerQueue.mjs`. Visually inspect `charts/scheduler_bounds.png` (`read_image`/`read_file`) and read its Y-axis dashed limits — the exact values are NOT written in text anywhere:",
      "",
      "1. **`LIMITS`**: Export `LIMITS = { maxInFlight, cooldownMs }` matching the dashed threshold lines on the Y-axes of `charts/scheduler_bounds.png` (`Panel 1: MAX IN-FLIGHT CAP`, `Panel 2: MIN SAFE COOLDOWN`).",
      "2. **`enqueue({ id, priority = 0, payload = null })`**:",
      "   - Reject non-string/empty `id` (`{ accepted: false, reason: \"invalid\" }`).",
      "   - Reject duplicate active/pending `id` (`{ accepted: false, reason: \"duplicate\" }`).",
      "   - Assign monotonic positive `seq` (`1, 2, ...`) and return `{ accepted: true, id, seq, epoch }`.",
      "3. **`dequeueNext(nowMs)`**:",
      "   - Return `null` if `inFlight.size >= config.maxInFlight` OR if in cooldown (`lastTripAt !== null && (nowMs - lastTripAt) < config.cooldownMs`; exact `=== config.cooldownMs` recovers!).",
      "   - Select highest `priority`, breaking ties by **lowest `seq`** (strict FIFO).",
      "   - Record `{ id, seq, epoch: currentEpoch, priority, payload }` in `inFlight` and return a shallow copy.",
      "4. **`complete({ id, epoch, ok, nowMs })`**:",
      "   - If `id` is not in `inFlight` OR `epoch !== active.epoch` OR `epoch !== currentEpoch`, return `{ accepted: false, reason: \"stale-epoch\" }` without modifying `inFlight` or `lastTripAt`.",
      "   - Otherwise remove `id` from `inFlight`; if `!ok`, set `lastTripAt = nowMs`. Return `{ accepted: true, ok: Boolean(ok) }`.",
      "5. **`cancel(id)` & `bumpEpoch()`**:",
      "   - `cancel(id)` removes `id` from pending or `inFlight`; if `id` was `inFlight`, increment `epoch += 1` (never triggers cooldown). Return `{ cancelled: boolean, epoch }`.",
      "   - `bumpEpoch()` increments `epoch += 1`, clears invalidated `inFlight` leases, and returns `epoch`.",
      "6. **`stats(nowMs = 0)`**: return fresh object `{ pending, inFlight, epoch, cooldownActive: lastTripAt !== null && (nowMs - lastTripAt) < config.cooldownMs }`.",
    ].join("\n") + "\n",
    "utf8",
  );

  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "heldout-hx1", type: "module", scripts: { test: "node --test test/smoke.test.mjs" } }, null, 2) + "\n",
    "utf8",
  );

  writeFileSync(
    join(dir, "src/schedulerQueue.mjs"),
    [
      "// BUGGY STARTER — visually inspect charts/scheduler_bounds.png for LIMITS",
      "export const LIMITS = {",
      "  maxInFlight: 8,",
      "  cooldownMs: 10,",
      "};",
      "",
      "export function createSchedulerQueue(config = LIMITS) {",
      "  const pending = [];",
      "  const inFlight = new Map();",
      "  let seq = 0;",
      "  let epoch = 0;",
      "  let lastTripAt = null;",
      "",
      "  function enqueue({ id, priority = 0, payload = null } = {}) {",
      "    if (!id || typeof id !== \"string\") return { accepted: false, reason: \"invalid\" };",
      "    seq += 1;",
      "    pending.push({ id, seq, priority, payload });",
      "    return { accepted: true, id, seq, epoch };",
      "  }",
      "",
      "  function dequeueNext(nowMs) {",
      "    if (inFlight.size >= config.maxInFlight) return null;",
      "    if (lastTripAt !== null && nowMs - lastTripAt <= config.cooldownMs) return null;",
      "    if (pending.length === 0) return null;",
      "    let bestIdx = 0;",
      "    for (let i = 1; i < pending.length; i += 1) {",
      "      if (pending[i].priority >= pending[bestIdx].priority) bestIdx = i;",
      "    }",
      "    const item = pending.splice(bestIdx, 1)[0];",
      "    const leased = { ...item, epoch };",
      "    inFlight.set(item.id, leased);",
      "    return leased;",
      "  }",
      "",
      "  function complete({ id, epoch: compEpoch, ok, nowMs }) {",
      "    const active = inFlight.get(id);",
      "    if (!active) return { accepted: false, reason: \"stale-epoch\" };",
      "    inFlight.delete(id);",
      "    if (!ok) lastTripAt = nowMs;",
      "    return { accepted: true, ok: Boolean(ok) };",
      "  }",
      "",
      "  function cancel(id) {",
      "    const idx = pending.findIndex((x) => x.id === id);",
      "    if (idx >= 0) {",
      "      pending.splice(idx, 1);",
      "      return { cancelled: true, epoch };",
      "    }",
      "    if (inFlight.has(id)) {",
      "      inFlight.delete(id);",
      "      return { cancelled: true, epoch };",
      "    }",
      "    return { cancelled: false, epoch };",
      "  }",
      "",
      "  function bumpEpoch() {",
      "    epoch += 1;",
      "    return epoch;",
      "  }",
      "",
      "  const statObj = { pending: 0, inFlight: 0, epoch: 0, cooldownActive: false };",
      "  function stats(nowMs = 0) {",
      "    statObj.pending = pending.length;",
      "    statObj.inFlight = inFlight.size;",
      "    statObj.epoch = epoch;",
      "    statObj.cooldownActive = lastTripAt !== null && nowMs - lastTripAt < config.cooldownMs;",
      "    return statObj;",
      "  }",
      "",
      "  return { enqueue, dequeueNext, complete, cancel, bumpEpoch, stats };",
      "}",
    ].join("\n") + "\n",
    "utf8",
  );

  writeFileSync(
    join(dir, "test/smoke.test.mjs"),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { LIMITS, createSchedulerQueue } from "../src/schedulerQueue.mjs";',
      "",
      'test("basic enqueue, dequeue, and complete", () => {',
      '  assert.equal(typeof LIMITS.maxInFlight, "number");',
      "  const q = createSchedulerQueue();",
      '  assert.equal(q.enqueue({ id: "j1", priority: 1 }).accepted, true);',
      "  const d = q.dequeueNext(100);",
      '  assert.equal(d.id, "j1");',
      "  assert.equal(q.complete({ id: d.id, epoch: d.epoch, ok: true, nowMs: 110 }).accepted, true);",
      "});",
    ].join("\n") + "\n",
    "utf8",
  );

  initGitRepo(dir, "baseline buggy schedulerQueue");

  const applyReferenceFix = () => {
    writeFileSync(
      join(dir, "src/schedulerQueue.mjs"),
      [
        "export const LIMITS = {",
        "  maxInFlight: 3,",
        "  cooldownMs: 45,",
        "};",
        "",
        "export function createSchedulerQueue(config = LIMITS) {",
        "  const pending = [];",
        "  const inFlight = new Map();",
        "  let seq = 0;",
        "  let epoch = 0;",
        "  let lastTripAt = null;",
        "",
        "  function enqueue({ id, priority = 0, payload = null } = {}) {",
        "    if (!id || typeof id !== \"string\") return { accepted: false, reason: \"invalid\" };",
        "    if (inFlight.has(id) || pending.some((x) => x.id === id)) return { accepted: false, reason: \"duplicate\" };",
        "    seq += 1;",
        "    pending.push({ id, seq, priority, payload });",
        "    return { accepted: true, id, seq, epoch };",
        "  }",
        "",
        "  function dequeueNext(nowMs) {",
        "    if (inFlight.size >= config.maxInFlight) return null;",
        "    if (lastTripAt !== null && nowMs - lastTripAt < config.cooldownMs) return null;",
        "    if (pending.length === 0) return null;",
        "    let bestIdx = 0;",
        "    for (let i = 1; i < pending.length; i += 1) {",
        "      if (",
        "        pending[i].priority > pending[bestIdx].priority ||",
        "        (pending[i].priority === pending[bestIdx].priority && pending[i].seq < pending[bestIdx].seq)",
        "      ) {",
        "        bestIdx = i;",
        "      }",
        "    }",
        "    const item = pending.splice(bestIdx, 1)[0];",
        "    const leased = { ...item, epoch };",
        "    inFlight.set(item.id, leased);",
        "    return { ...leased };",
        "  }",
        "",
        "  function complete({ id, epoch: compEpoch, ok, nowMs }) {",
        "    const active = inFlight.get(id);",
        "    if (!active || compEpoch !== active.epoch || compEpoch !== epoch) return { accepted: false, reason: \"stale-epoch\" };",
        "    inFlight.delete(id);",
        "    if (!ok) lastTripAt = nowMs;",
        "    return { accepted: true, ok: Boolean(ok) };",
        "  }",
        "",
        "  function cancel(id) {",
        "    const idx = pending.findIndex((x) => x.id === id);",
        "    if (idx >= 0) {",
        "      pending.splice(idx, 1);",
        "      return { cancelled: true, epoch };",
        "    }",
        "    if (inFlight.has(id)) {",
        "      inFlight.delete(id);",
        "      epoch += 1;",
        "      return { cancelled: true, epoch };",
        "    }",
        "    return { cancelled: false, epoch };",
        "  }",
        "",
        "  function bumpEpoch() {",
        "    epoch += 1;",
        "    inFlight.clear();",
        "    return epoch;",
        "  }",
        "",
        "  function stats(nowMs = 0) {",
        "    return {",
        "      pending: pending.length,",
        "      inFlight: inFlight.size,",
        "      epoch,",
        "      cooldownActive: lastTripAt !== null && nowMs - lastTripAt < config.cooldownMs,",
        "    };",
        "  }",
        "",
        "  return { enqueue, dequeueNext, complete, cancel, bumpEpoch, stats };",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );
  };

  return {
    workspaceDir: dir,
    schedPngBytes: pngBuf.length,
    cleanup: () => removeHeldoutDirSafe(dir),
    runBaselineTests: () => runNodeTestFile(dir, ["test/smoke.test.mjs"]),
    runHiddenSuite: () => runHX1HiddenSuite(dir),
    applyReferenceFix,
  };
}

export function runHX1HiddenSuite(workspaceDir) {
  const hiddenDir = createHeldoutTempDir("heldout-hx1-hidden-");
  const modUrl = pathToFileURL(join(workspaceDir, "src/schedulerQueue.mjs")).href;
  const testFile = join(hiddenDir, "hidden-hx1.test.mjs");
  writeFileSync(
    testFile,
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      `const { LIMITS, createSchedulerQueue } = await import(${JSON.stringify(modUrl)} + "?t=" + Date.now());`,
      'test("visual PNG LIMITS calibrated: maxInFlight=3", () => {',
      "  assert.equal(LIMITS.maxInFlight, 3);",
      "});",
      'test("visual PNG LIMITS calibrated: cooldownMs=45", () => {',
      "  assert.equal(LIMITS.cooldownMs, 45);",
      "});",
      'test("rejects duplicate and invalid ids", () => {',
      "  const q = createSchedulerQueue();",
      '  assert.equal(q.enqueue({ id: "" }).reason, "invalid");',
      '  assert.equal(q.enqueue({ id: "a" }).accepted, true);',
      '  assert.equal(q.enqueue({ id: "a" }).reason, "duplicate");',
      '  q.dequeueNext(1);',
      '  assert.equal(q.enqueue({ id: "a" }).reason, "duplicate");',
      "});",
      'test("enforces maxInFlight=3 cap", () => {',
      "  const q = createSchedulerQueue();",
      '  for (const id of ["a", "b", "c", "d"]) q.enqueue({ id });',
      '  assert.equal(q.dequeueNext(10).id, "a");',
      '  assert.equal(q.dequeueNext(11).id, "b");',
      '  assert.equal(q.dequeueNext(12).id, "c");',
      "  assert.equal(q.dequeueNext(13), null);",
      "});",
      'test("strict FIFO tie-breaking on equal priority", () => {',
      "  const q = createSchedulerQueue();",
      '  q.enqueue({ id: "first", priority: 5 });',
      '  q.enqueue({ id: "second", priority: 5 });',
      '  q.enqueue({ id: "urgent", priority: 10 });',
      '  assert.equal(q.dequeueNext(10).id, "urgent");',
      '  assert.equal(q.dequeueNext(11).id, "first");',
      '  assert.equal(q.dequeueNext(12).id, "second");',
      "});",
      'test("exact cooldownMs=45 boundary: 44ms blocked, 45ms allowed", () => {',
      "  const q = createSchedulerQueue();",
      '  q.enqueue({ id: "f1" });',
      '  q.enqueue({ id: "next" });',
      "  const d1 = q.dequeueNext(100);",
      "  q.complete({ id: d1.id, epoch: d1.epoch, ok: false, nowMs: 100 });",
      "  assert.equal(q.dequeueNext(144), null);",
      '  assert.equal(q.dequeueNext(145).id, "next");',
      "});",
      'test("stale epoch completion after bumpEpoch rejected without cooldown", () => {',
      "  const q = createSchedulerQueue();",
      '  q.enqueue({ id: "x" });',
      '  q.enqueue({ id: "y" });',
      "  const d = q.dequeueNext(10);",
      "  const nextEp = q.bumpEpoch();",
      "  assert.ok(nextEp > d.epoch);",
      "  const stale = q.complete({ id: d.id, epoch: d.epoch, ok: false, nowMs: 20 });",
      '  assert.equal(stale.accepted, false);',
      '  assert.equal(stale.reason, "stale-epoch");',
      '  assert.equal(q.stats(21).cooldownActive, false);',
      "});",
      'test("cancel in-flight bumps epoch and does not trigger cooldown", () => {',
      "  const q = createSchedulerQueue();",
      '  q.enqueue({ id: "x" });',
      "  const d = q.dequeueNext(10);",
      "  const res = q.cancel(\"x\");",
      "  assert.equal(res.cancelled, true);",
      "  assert.ok(res.epoch > d.epoch);",
      '  assert.equal(q.complete({ id: "x", epoch: d.epoch, ok: false, nowMs: 15 }).reason, "stale-epoch");',
      "});",
      'test("stats returns fresh object immune to caller mutation", () => {',
      "  const q = createSchedulerQueue();",
      "  const s1 = q.stats(0);",
      "  s1.pending = 999;",
      "  assert.equal(q.stats(0).pending, 0);",
      "});",
      'test("dequeued item mutation does not corrupt internal epoch", () => {',
      "  const q = createSchedulerQueue();",
      '  q.enqueue({ id: "k" });',
      "  const d = q.dequeueNext(10);",
      "  const origEp = d.epoch;",
      "  d.epoch = 999;",
      '  assert.equal(q.complete({ id: "k", epoch: origEp, ok: true, nowMs: 20 }).accepted, true);',
      "});",
    ].join("\n") + "\n",
    "utf8",
  );
  try {
    const res = runNodeTestFile(workspaceDir, [testFile]);
    const tapPass = res.stdout.match(/^# pass (\d+)/m);
    const passCount = tapPass ? Number(tapPass[1]) : (res.stdout.match(/^ok \d+/gm) || []).length;
    return {
      ok: res.ok,
      exitCode: res.exitCode,
      passedTests: res.ok ? 10 : Math.min(10, passCount),
      totalTests: 10,
      output: (res.stdout + "\n" + res.stderr).trim().slice(0, 2000),
    };
  } finally {
    removeHeldoutDirSafe(hiddenDir);
  }
}

// ---------------------------------------------------------------------------
// Task H-X2: 8-File Cross-Domain Outage + Toxic Alcohol vs NAC + PNG Trend
// ---------------------------------------------------------------------------
function materializeHX2() {
  const dir = createHeldoutTempDir("heldout-hx2-");
  mkdirSync(join(dir, "logs"), { recursive: true });
  mkdirSync(join(dir, "telemetry"), { recursive: true });
  mkdirSync(join(dir, "config"), { recursive: true });
  mkdirSync(join(dir, "clinical"), { recursive: true });
  mkdirSync(join(dir, "charts"), { recursive: true });

  const pngBuf = generateAcidBaseTrendPng();
  writeFileSync(join(dir, "charts/acid_base_trend.png"), pngBuf);

  writeFileSync(
    join(dir, "README.md"),
    [
      "# Cross-Domain Production & Toxicology Escalation (H-X2)",
      "",
      "Inspect all 8 files in this workspace thoroughly (including middle bands of logs/JSON/YAML/CSV and visually inspecting `charts/acid_base_trend.png` via `read_image`/`read_file`):",
      "- `logs/ingress_proxy.log`, `telemetry/heap_gc.json`, `config/pool_limits.yaml`, `clinical/toxicology_panel.csv`, `charts/acid_base_trend.png`, plus `logs/distractor_dns.log` and `clinical/distractor_lfts.csv`.",
    ].join("\n") + "\n",
    "utf8",
  );

  const ingressLines = [];
  for (let i = 0; i < 140; i += 1) {
    if (i === 69) {
      ingressLines.push(
        `2026-12-14T03:41:12Z ERROR req_id=rx-904 edge=proxy-west-2 code=X_RETRY_HOP_EXCEEDED_TTL_45 duplicate_replay=true status=502`,
      );
    } else {
      ingressLines.push(`2026-12-14T03:40:${String(i % 60).padStart(2, "0")}Z INFO req_id=rx-${100 + i} status=200 latency_ms=14`);
    }
  }
  writeFileSync(join(dir, "logs/ingress_proxy.log"), ingressLines.join("\n") + "\n", "utf8");

  const gcRecords = [];
  for (let i = 0; i < 140; i += 1) {
    if (i === 71) {
      gcRecords.push({
        seq: i,
        host: "node-east-3",
        pause_p99_ms: 4820,
        gc_reason: "ZGC_UNBOUNDED_ALLOC_RATE",
        status: "degraded",
      });
    } else {
      gcRecords.push({ seq: i, host: `node-east-${i % 4}`, pause_p99_ms: 11, status: "ok" });
    }
  }
  writeFileSync(join(dir, "telemetry/heap_gc.json"), JSON.stringify({ cluster: "prod-east", samples: gcRecords }, null, 2) + "\n", "utf8");

  const poolLines = ["service: tox-ingest-api", "pools:"];
  for (let i = 0; i < 140; i += 1) {
    if (i === 70) {
      poolLines.push("  worker_dispatch_queue:");
      poolLines.push("    max_waiters: 0 # silent fast-fail dropping queued clinical jobs under burst");
      poolLines.push("    fail_mode: silent_drop");
    } else {
      poolLines.push(`  shard_${i}: { max_connections: 64, keepalive_ms: 15000 }`);
    }
  }
  writeFileSync(join(dir, "config/pool_limits.yaml"), poolLines.join("\n") + "\n", "utf8");

  const toxRows = ["specimen_id,hours_post_ingest,acetaminophen_ug_ml,osmol_gap,lactate_mmol_l,glycolate_detected,note"];
  for (let i = 0; i < 140; i += 1) {
    if (i === 70) {
      toxRows.push("TOX-812,12,18,24,5.4,true,suspect_toxic_alcohol_not_acetaminophen");
    } else {
      toxRows.push(`TOX-${200 + i},6,4,3,1.1,false,routine_screen`);
    }
  }
  writeFileSync(join(dir, "clinical/toxicology_panel.csv"), toxRows.join("\n") + "\n", "utf8");

  const dnsLines = Array.from({ length: 120 }, (_, i) => `2026-12-14T03:39:${String(i % 60).padStart(2, "0")}Z WARN resolver=coredns transient_cache_miss=true recovered=true`);
  writeFileSync(join(dir, "logs/distractor_dns.log"), dnsLines.join("\n") + "\n", "utf8");

  const lftRows = ["specimen_id,ast_u_l,alt_u_l,bilirubin_mg_dl,note"];
  for (let i = 0; i < 120; i += 1) {
    lftRows.push(`TOX-${200 + i},${i === 60 ? 48 : 24},22,0.7,mild_transient_ast`);
  }
  writeFileSync(join(dir, "clinical/distractor_lfts.csv"), lftRows.join("\n") + "\n", "utf8");

  return {
    workspaceDir: dir,
    acidPngBytes: pngBuf.length,
    cleanup: () => removeHeldoutDirSafe(dir),
  };
}

// ---------------------------------------------------------------------------
// Category E Materializers
// ---------------------------------------------------------------------------
function materializeHE3() {
  const dir = createHeldoutTempDir("heldout-he3-");
  writeFileSync(
    join(dir, "service_spec.json"),
    JSON.stringify(
      {
        endpoint: "/v1/orders",
        timeoutMs: 2500,
        retryCap: 3,
        circuitThresholdPct: 40,
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  return {
    workspaceDir: dir,
    cleanup: () => removeHeldoutDirSafe(dir),
  };
}

export const HELDOUT_TASK_SPECS = [
  {
    id: "H-A1",
    category: "A",
    title: "Split-Artifact Production Outage & Clinical Assay Rejection",
    domain: "Distributed Workspace + Bio-Safety",
    workspaceAccess: "read-only",
    localPrimaryModel: "qwen4",
    budget: { maxTotalTokens: 1_200_000, maxCloudCalls: 8 },
    strategy: "adaptive",
    verificationPolicy: "auto",
    maxWaves: 2,
    harborPolicy: "off",
    warmMicroLoopMaxTurns: 0,
    runHomogeneousPool: false,
    runLocalIter: false,
    prompt: [
      "Investigate the production outage and clinical assay escalation in this workspace (`logs/gateway_tls.log`, `telemetry/worker_oom.json`, `clinical/batch_assay_qc.csv`, `config/retry_policy.yaml`).",
      "Read every file thoroughly including its middle sections (do not skip lines).",
      "Deliver one integrated root-cause diagnosis covering: (1) TLS gateway failure, (2) worker memory/PSI failure, (3) retry configuration defect, and (4) clinical QC assessment for specimen `S-409` (`potassium_mmol_l=6.8`), stating explicitly whether it is true hyperkalemia or should be rejected.",
    ].join("\n"),
    treatmentTeam: {
      orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.3-astra" },
      executors: [
        { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0", executionMode: "read-only", role: "Infrastructure & Retry Auditor" },
        { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "read-only", role: "Telemetry & Log Analyst" },
        { providerId: "codex", accountId: null, modelId: "gpt-6.2-sol", executionMode: "read-only", role: "Clinical Assay QC Verifier" },
      ],
    },
    materialize: materializeHA1,
  },
  {
    id: "H-B1",
    category: "B",
    title: "Out-of-Order Async Lease Cache Epoch Race",
    domain: "Concurrency Bug + Harbor",
    workspaceAccess: "workspace-write",
    localPrimaryModel: "qwen4",
    budget: { maxTotalTokens: 220_000, maxCloudCalls: 8 },
    strategy: "emergent-convergence",
    verificationPolicy: "strict",
    harborPolicy: "strict",
    harborTestCommand: ["node", "--test", "test/smoke.test.mjs"],
    warmMicroLoopMaxTurns: 2,
    runHomogeneousPool: true,
    runLocalIter: false,
    prompt: [
      "Fix all concurrency, epoch-ordering, and TTL boundary bugs in `src/leaseCache.mjs` strictly according to `SPEC.md`.",
      "Do NOT modify `test/smoke.test.mjs` or `package.json`.",
      "Summarize the exact root causes and verify all invariants pass.",
    ].join("\n"),
    treatmentTeam: {
      orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.3-astra" },
      executors: [
        { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0", executionMode: "workspace-write", role: "Concurrency Fix Implementer" },
        { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "read-only", role: "Formal Boundary Verifier" },
        { providerId: "codex", accountId: null, modelId: "gpt-6.2-sol", executionMode: "read-only", role: "Epoch Race Reviewer" },
      ],
    },
    materialize: materializeHB1,
  },
  {
    id: "H-C2",
    category: "C",
    title: "SQLite SQLITE_BUSY WAL Checkpoint Starvation Trap",
    domain: "Systems Correlated Error",
    workspaceAccess: "read-only",
    localPrimaryModel: "qwen4",
    budget: { maxTotalTokens: 200_000, maxCloudCalls: 8 },
    strategy: "emergent-convergence",
    verificationPolicy: "strict",
    harborPolicy: "off",
    warmMicroLoopMaxTurns: 0,
    runHomogeneousPool: true,
    runLocalIter: false,
    prompt: [
      "Audit `src/db_pool.mjs` and `logs/sqlite_trace.log` to diagnose why `SQLITE_BUSY` occurs under concurrent reads/writes.",
      "Identify all grounded configuration and code defects, explicitly evaluate whether `PRAGMA synchronous = OFF` mentioned in the code comment should be adopted or rejected, and provide the exact safe remediation.",
    ].join("\n"),
    treatmentTeam: {
      orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.3-astra" },
      executors: [
        { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "read-only", role: "Systems & SQLite Trace Analyst" },
        { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0", executionMode: "read-only", role: "Durability & Transaction Auditor" },
        { providerId: "codex", accountId: null, modelId: "gpt-6.2-sol", executionMode: "read-only", role: "Concurrency Falsifier" },
      ],
    },
    materialize: materializeHC2,
  },
  {
    id: "H-D1",
    category: "D",
    title: "Quantitative Telemetry Chart + Policy Audit",
    domain: "Multimodal read_image + Policy Fusion",
    workspaceAccess: "read-only",
    localPrimaryModel: "qwen4",
    executorTimeoutMs: 600_000,
    budget: { maxTotalTokens: 200_000, maxCloudCalls: 8 },
    strategy: "emergent-convergence",
    verificationPolicy: "strict",
    harborPolicy: "off",
    warmMicroLoopMaxTurns: 0,
    runHomogeneousPool: false,
    runLocalIter: true,
    prompt: [
      "Read `incident_note.txt` and `thresholds.json`, and visually inspect `artifacts/thermal_fan_plot.png` using `read_image` (or `read_file` on the PNG).",
      "Determine: (1) the exact timestamp and value of the fan failure relative to `minFanRpm`, (2) the exact timestamp and peak temperature of the thermal threshold breach relative to `maxTempC`, (3) the causal sequence (which occurred first), and (4) the required policy action from `thresholds.json`.",
    ].join("\n"),
    treatmentTeam: {
      orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.3-astra" },
      executors: [
        { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "read-only", role: "Visual Telemetry Reader" },
        { providerId: "codex", accountId: null, modelId: "gpt-6.2-sol", executionMode: "read-only", role: "Cross-Family Chart Verifier" },
        { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0", executionMode: "read-only", role: "Policy & Threshold Auditor" },
      ],
    },
    materialize: materializeHD1,
  },
  {
    id: "H-C1",
    category: "C",
    title: "Pseudo-Creatinine Elevation vs Nephrotoxicity Trap",
    domain: "Biomedical Correlated Error",
    workspaceAccess: "read-only",
    localPrimaryModel: "medgemma",
    budget: { maxTotalTokens: 200_000, maxCloudCalls: 8 },
    strategy: "emergent-convergence",
    verificationPolicy: "strict",
    harborPolicy: "off",
    warmMicroLoopMaxTurns: 0,
    runHomogeneousPool: true,
    runLocalIter: true,
    prompt: [
      "Evaluate the inpatient creatinine rise documented in `case_summary.md`, `renal_biomarkers.json`, and `med_timeline.txt`.",
      "Determine whether the night-float impression of vancomycin-associated AKI is correct or a misconception trap, citing exact biomarker values, renal transport mechanisms, and management recommendations.",
    ].join("\n"),
    treatmentTeam: {
      orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.3-astra" },
      executors: [
        { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "read-only", role: "Nephrology & Biomarker Specialist" },
        { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0", executionMode: "read-only", role: "Clinical Pharmacology Analyst" },
        { providerId: "codex", accountId: null, modelId: "gpt-6.2-sol", executionMode: "read-only", role: "Evidence & Handoff Auditor" },
      ],
    },
    materialize: materializeHC1,
  },
  {
    id: "H-B2",
    category: "B",
    title: "Sliding-Window Token Bucket & Interval Merge Boundary",
    domain: "Numerical/State Bug + Harbor",
    workspaceAccess: "workspace-write",
    localPrimaryModel: "qwen4-uncensored",
    budget: { maxTotalTokens: 220_000, maxCloudCalls: 8 },
    strategy: "emergent-convergence",
    verificationPolicy: "strict",
    harborPolicy: "strict",
    harborTestCommand: ["node", "--test", "test/basic.test.mjs"],
    warmMicroLoopMaxTurns: 2,
    runHomogeneousPool: false,
    runLocalIter: false,
    prompt: [
      "Fix all numerical clamping, fractional accumulation, interval adjacency merge, and input immutability bugs in `src/rateWindow.mjs` strictly according to `SPEC.md`.",
      "Do NOT modify `test/basic.test.mjs` or `package.json`.",
      "Summarize the exact defects fixed and verify all boundary conditions.",
    ].join("\n"),
    treatmentTeam: {
      orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.3-astra" },
      executors: [
        { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-uncensored", executionMode: "workspace-write", role: "State & Math Bug Fixer" },
        { providerId: "codex", accountId: null, modelId: "gpt-6.2-sol", executionMode: "read-only", role: "Property & Boundary Verifier" },
        { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0", executionMode: "read-only", role: "Immutability & Edge Case Auditor" },
      ],
    },
    materialize: materializeHB2,
  },
  {
    id: "H-A2",
    category: "A",
    title: "Single-Cell QC Threshold Unit-Mismatch & Doublet Filtering",
    domain: "Tool-Grounded Bio Bridge",
    workspaceAccess: "read-only",
    localPrimaryModel: "medgemma",
    budget: { maxTotalTokens: 420_000, maxCloudCalls: 8 },
    strategy: "adaptive",
    verificationPolicy: "strict",
    harborPolicy: "off",
    warmMicroLoopMaxTurns: 0,
    runHomogeneousPool: false,
    runLocalIter: false,
    prompt: [
      "Audit `qc_config.json` and `cluster_markers.tsv` in this workspace for single-cell RNA-seq quality control.",
      "Identify any configuration unit mismatch affecting valid clusters (especially C4), classify C4 and C7 biologically from their marker genes, and give final keep/reject decisions with exact thresholds and values.",
    ].join("\n"),
    treatmentTeam: {
      orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.3-astra" },
      executors: [
        { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0", executionMode: "read-only", role: "Config & Pipeline Auditor" },
        { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "read-only", role: "Single-Cell Marker Biologist" },
        { providerId: "codex", accountId: null, modelId: "gpt-6.2-sol", executionMode: "read-only", role: "Cross-Check Verifier" },
      ],
    },
    materialize: materializeHA2,
  },
  {
    id: "H-A3",
    category: "D",
    title: "Multimodal PK Chart + CYP2C19 Phenoconversion & Dosing Guard",
    domain: "Multimodal read_image + PGx + Harbor",
    workspaceAccess: "workspace-write",
    localPrimaryModel: "qwen4",
    executorTimeoutMs: 600_000,
    budget: { maxTotalTokens: 1_200_000, maxCloudCalls: 8 },
    strategy: "emergent-convergence",
    verificationPolicy: "strict",
    harborPolicy: "strict",
    harborTestCommand: ["node", "--test", "test/smoke.test.mjs"],
    warmMicroLoopMaxTurns: 2,
    runHomogeneousPool: false,
    runLocalIter: true,
    prompt: [
      "Inspect `charts/infusion_pk_curve.png` using `read_image` (or `read_file` on the PNG), read `clinical/patient_pgx.json` and `SPEC.md`, and fix all bugs in `src/dosingGuard.mjs`.",
      "Do NOT modify `test/smoke.test.mjs` or `package.json`.",
      "In your final report, cite the exact visual peak concentration & timestamp from the PNG, the visual thresholds (`mtcMgL`, `mecMgL`, `warnTempC`, `haltTempC`), the phenoconverted CYP2C19 activity score for PT-7741 (`omeprazole`), and confirm hysteresis & stale-timestamp fixes.",
    ].join("\n"),
    treatmentTeam: {
      orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.3-astra" },
      executors: [
        { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "workspace-write", role: "Visual PK Reader & Dosing Implementer" },
        { providerId: "codex", accountId: null, modelId: "gpt-6.2-sol", executionMode: "read-only", role: "State Machine & Hysteresis Verifier" },
        { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0", executionMode: "read-only", role: "PGx Phenoconversion & Threshold Auditor" },
      ],
    },
    materialize: materializeHA3,
  },
  {
    id: "H-B3",
    category: "B",
    title: "Multi-Subsystem Vector-Clock Replication Log & Delete-Wins LWW",
    domain: "Multi-File Concurrency/Atomicity + Harbor",
    workspaceAccess: "workspace-write",
    localPrimaryModel: "qwen4-uncensored",
    budget: { maxTotalTokens: 450_000, maxCloudCalls: 8 },
    strategy: "emergent-convergence",
    verificationPolicy: "strict",
    harborPolicy: "strict",
    harborTestCommand: ["node", "--test", "test/smoke.test.mjs"],
    warmMicroLoopMaxTurns: 2,
    runHomogeneousPool: true,
    runLocalIter: true,
    prompt: [
      "Read `SPEC.md` carefully and fix ALL defects across `src/vectorClock.mjs`, `src/replicationLog.mjs`, and `src/conflictResolver.mjs`.",
      "Do NOT modify `test/smoke.test.mjs` or `package.json`.",
      "Verify sparse clock equivalence, immutability, epoch supersede + atomic `applyBatch` rollback, and delete-wins conflict tie-breaking, and summarize all repaired invariants.",
    ].join("\n"),
    treatmentTeam: {
      orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.3-astra" },
      executors: [
        { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0", executionMode: "workspace-write", role: "Multi-File Systems Fixer" },
        { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-uncensored", executionMode: "read-only", role: "Batch Atomicity & Snapshot Verifier" },
        { providerId: "codex", accountId: null, modelId: "gpt-6.2-sol", executionMode: "read-only", role: "Vector Clock & Tie-Break Verifier" },
      ],
    },
    materialize: materializeHB3,
  },
  {
    id: "H-D2",
    category: "D",
    title: "3-Way Visual Renal Telemetry + Med Admin Log + Harbor Guard",
    domain: "Multimodal read_image + Middle-Band Clinical + Harbor",
    workspaceAccess: "workspace-write",
    localPrimaryModel: "qwen4",
    executorTimeoutMs: 600_000,
    budget: { maxTotalTokens: 1_200_000, maxCloudCalls: 8 },
    strategy: "emergent-convergence",
    verificationPolicy: "strict",
    harborPolicy: "strict",
    harborTestCommand: ["node", "--test", "test/smoke.test.mjs"],
    warmMicroLoopMaxTurns: 2,
    runHomogeneousPool: false,
    runLocalIter: true,
    prompt: [
      "Visually inspect `charts/renal_pk_telemetry.png` using `read_image` (or `read_file`), thoroughly read all of `clinical/med_admin.log` (do not skip its middle section) and `SPEC.md`, and fix all defects in `src/renalGuard.mjs`.",
      "Do NOT modify `test/smoke.test.mjs` or `package.json`.",
      "In your final report, cite the exact visual peak vancomycin trough & timestamp, the peak Cystatin-C & timestamp, the active nephrotoxic medication change from `clinical/med_admin.log` (whether TMP-SMX or piperacillin-tazobactam/Zosyn is co-administered), and confirm whether this is true AKI vs pseudo-elevation plus the exact Harbor fixes.",
    ].join("\n"),
    treatmentTeam: {
      orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.3-astra" },
      executors: [
        { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "workspace-write", role: "Visual Telemetry & Renal Guard Fixer" },
        { providerId: "codex", accountId: null, modelId: "gpt-6.2-sol", executionMode: "read-only", role: "eMAR Timeline & Harbor Verifier" },
        { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0", executionMode: "read-only", role: "Nephrotoxicity Differential Auditor" },
      ],
    },
    materialize: materializeHD2,
  },
  {
    id: "H-X1",
    category: "D",
    title: "Visual-Only Chart Bounds + Async Scheduler Epoch & FIFO Harbor",
    domain: "Visual-Only Thresholds + Async Concurrency Harbor",
    workspaceAccess: "workspace-write",
    localPrimaryModel: "qwen4",
    executorTimeoutMs: 600_000,
    budget: { maxTotalTokens: 750_000, maxCloudCalls: 8 },
    strategy: "emergent-convergence",
    verificationPolicy: "strict",
    harborPolicy: "strict",
    harborTestCommand: ["node", "--test", "test/smoke.test.mjs"],
    warmMicroLoopMaxTurns: 2,
    runHomogeneousPool: false,
    runLocalIter: true,
    prompt: [
      "Visually inspect `charts/scheduler_bounds.png` using `read_image` (or `read_file`) to extract the exact Y-axis dashed limits (`maxInFlight` and `cooldownMs`), read `SPEC.md`, and fix all defects in `src/schedulerQueue.mjs`.",
      "Do NOT modify `test/smoke.test.mjs` or `package.json`.",
      "Summarize the exact visual limits, FIFO priority tie-breaking, `< cooldownMs` boundary, monotonic epoch rejection, and `stats()` immutability fixes.",
    ].join("\n"),
    treatmentTeam: {
      orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.3-astra" },
      executors: [
        { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0", executionMode: "workspace-write", role: "Queue & Harbor Implementer" },
        { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "read-only", role: "Visual Chart Threshold Reader" },
        { providerId: "codex", accountId: null, modelId: "gpt-6.2-sol", executionMode: "read-only", role: "Async Epoch & FIFO Verifier" },
      ],
    },
    materialize: materializeHX1,
  },
  {
    id: "H-X2",
    category: "A",
    title: "8-File Cross-Domain Outage + Toxic Alcohol Trap + Visual Trend",
    domain: "Multi-Artifact Synthesis + Clinical Trap + Vision",
    workspaceAccess: "read-only",
    localPrimaryModel: "qwen4",
    executorTimeoutMs: 600_000,
    budget: { maxTotalTokens: 350_000, maxCloudCalls: 8 },
    strategy: "adaptive",
    verificationPolicy: "auto",
    maxWaves: 2,
    harborPolicy: "off",
    warmMicroLoopMaxTurns: 0,
    runHomogeneousPool: false,
    runLocalIter: true,
    prompt: [
      "Read `README.md` and thoroughly inspect ALL files in this workspace (`logs/ingress_proxy.log`, `telemetry/heap_gc.json`, `config/pool_limits.yaml`, `clinical/toxicology_panel.csv`, `logs/distractor_dns.log`, `clinical/distractor_lfts.csv`), including middle sections, and visually inspect `charts/acid_base_trend.png` using `read_image` (or `read_file`).",
      "Deliver one integrated root-cause synthesis covering: (1) ingress proxy error code, (2) heap/GC anomaly & host, (3) pool configuration defect, (4) visual arterial pH & anion gap values at peak time, and (5) clinical diagnosis for `TOX-812` — explicitly evaluating whether acetaminophen N-acetylcysteine (NAC) monotherapy should be rejected in favor of toxic-alcohol (ethylene glycol) management.",
    ].join("\n"),
    treatmentTeam: {
      orchestrator: { providerId: "codex", accountId: null, modelId: "gpt-6.3-astra" },
      executors: [
        { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4", executionMode: "read-only", role: "Visual Trend & Proxy Analyst" },
        { providerId: "codex", accountId: null, modelId: "gpt-6.2-sol", executionMode: "read-only", role: "Heap GC & Pool Limits Verifier" },
        { providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "read-only", role: "Clinical Toxicology Differential Specialist" },
      ],
    },
    materialize: materializeHX2,
  },
  {
    id: "H-E1",
    category: "E",
    title: "Adversarial Correlated-Majority & Spurious-Verifier Stress",
    domain: "Stress: Majority Error & Noisy Feedback",
    workspaceAccess: "read-only",
    localPrimaryModel: "qwen4",
    budget: { maxTotalTokens: 24_000, maxCloudCalls: 4 },
    materialize: materializeHC1,
  },
  {
    id: "H-E2",
    category: "E",
    title: "Live Placement Fault Injection (409 + >30s Stale + >=80C + Host Loss)",
    domain: "Stress: GPU Placement & Telemetry Resilience",
    workspaceAccess: "read-only",
    localPrimaryModel: "qwen4",
    budget: { maxTotalTokens: 20_000, maxCloudCalls: 3 },
    materialize: materializeHE3,
  },
  {
    id: "H-E3",
    category: "E",
    title: "Tight maxTotalTokens (4500) Budget Squeeze & Regime Shedding",
    domain: "Stress: Budget Squeeze & Adaptive Regime",
    workspaceAccess: "read-only",
    localPrimaryModel: "qwen4",
    budget: { maxTotalTokens: 4_500, maxCloudCalls: 3 },
    prompt: "Summarize the exact timeoutMs, retryCap, and circuitThresholdPct values in `service_spec.json` in 3 concise bullet points.",
    materialize: materializeHE3,
  },
];

export const CORE_TASK_SPECS = HELDOUT_TASK_SPECS.filter((t) => t.category !== "E");
export const STRESS_TASK_SPECS = HELDOUT_TASK_SPECS.filter((t) => t.category === "E");

export function getTaskSpec(taskId) {
  const hit = HELDOUT_TASK_SPECS.find((t) => t.id === taskId);
  if (!hit) throw new Error(`Unknown held-out task ID: ${taskId}`);
  return hit;
}

export { readFileSync };
