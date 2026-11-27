#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SUITE_ROOT, localPathToWsl, parseCliArgs } from "./lib/config.mjs";
import { validateManifestCompleteness } from "./lib/contracts.mjs";
import { createReportCollector, printConsoleSummary, writeReportFiles } from "./lib/report.mjs";
import { GateError, createRunnerContext } from "./lib/test-kit.mjs";
import { TIER1_TESTS } from "./tiers/tier1-isolated.test.mjs";
import { TIER2_TESTS } from "./tiers/tier2-boundary.test.mjs";
import { TIER3_TESTS } from "./tiers/tier3-pairwise.test.mjs";
import { TIER4_TESTS } from "./tiers/tier4-scenarios.test.mjs";

const majorNode = Number(process.versions.node.split(".")[0]);
if (!Number.isFinite(majorNode) || majorNode < 22) {
  console.error(`ancilla e2e-companion requires Node.js >= 22 (current: ${process.versions.node}). In WSL run via: bash -lc "node scripts/e2e-companion/run.mjs ..."`);
  process.exit(1);
}

const HELP_TEXT = `Usage: node scripts/e2e-companion/run.mjs [options]

Options:
  --mode <contract|live-server|device|tunnel|all>  Execution mode (default: contract)
  --tier <1|2|3|4|all>                              Tier filter (default: all)
  --target <url>                                    Existing server URL (else spawns isolated cli.js)
  --admin-token <token>                             Admin bearer token for --target
  --device-token <token>                            Pre-paired device token
  --pin <sha256>                                    Expected LAN TLS SPKI SHA-256 pin
  --apk <path>                                      Path to sideloadable Android APK
  --serial <id>                                     Target ADB serial (e.g. emulator-5554 or SM-A556E serial)
  --require-device                                  Fail if any device test is GATED_UNVERIFIED
  --require-tunnel                                  Fail if any tunnel test is GATED_UNVERIFIED
  --strict-m5                                       Fail if any test across all tiers is GATED_UNVERIFIED
  --json <path>                                     Write JSON report file
  --md <path>                                       Write Markdown report file
  --help                                            Show help
`;

let opts;
try {
  opts = parseCliArgs(process.argv.slice(2));
} catch (err) {
  console.error(err.message);
  console.error(HELP_TEXT);
  process.exit(1);
}

if (opts.help) {
  console.log(HELP_TEXT);
  process.exit(0);
}

if (
  process.platform === "win32" &&
  SUITE_ROOT.startsWith("\\\\wsl") &&
  !opts.target &&
  process.env.ANCILLA_E2E_NO_WSL_BRIDGE !== "1"
) {
  const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  const wslRepo = localPathToWsl(join(SUITE_ROOT, "../.."));
  const wslArgs = process.argv.slice(2).map((a) => {
    if (a.startsWith("\\\\wsl") || /^[A-Za-z]:\\/.test(a)) return q(localPathToWsl(a));
    return q(a);
  });
  const cmd = `cd ${q(wslRepo)} && node scripts/e2e-companion/run.mjs ${wslArgs.join(" ")}`;
  const res = spawnSync("wsl", ["-e", "bash", "-lc", cmd], { stdio: "inherit" });
  if (res.error) {
    console.error(`WSL bridge failed: ${res.error.message}`);
  } else if (res.status === null) {
    console.error(`WSL bridge terminated abnormally (signal: ${res.signal ?? "unknown"})`);
  }
  process.exit(res.status ?? 1);
}

const manifest = JSON.parse(readFileSync(join(SUITE_ROOT, "matrix.manifest.json"), "utf8"));
const manifestCheck = validateManifestCompleteness(manifest);
if (!manifestCheck.ok) {
  console.error(`Manifest validation failed:\n  - ${manifestCheck.errors.join("\n  - ")}`);
  process.exit(1);
}

const registry = new Map();
for (const entry of [...TIER1_TESTS, ...TIER2_TESTS, ...TIER3_TESTS, ...TIER4_TESTS]) {
  if (registry.has(entry.id)) {
    console.error(`Duplicate test implementation id: ${entry.id}`);
    process.exit(1);
  }
  registry.set(entry.id, entry);
}

for (const m of manifest.tests) {
  if (!registry.has(m.id)) {
    console.error(`Manifest test ${m.id} has no implementation in tiers/*.test.mjs`);
    process.exit(1);
  }
}
for (const id of registry.keys()) {
  if (!manifest.tests.some((m) => m.id === id)) {
    console.error(`Registered test ${id} is missing from matrix.manifest.json`);
    process.exit(1);
  }
}

const selectedTests = manifest.tests.filter((t) => opts.tier === "all" || String(t.tier) === opts.tier);
const report = createReportCollector({
  mode: opts.mode,
  tier: opts.tier,
  nodeVersion: process.versions.node,
  platform: process.platform,
});
const ctx = await createRunnerContext(opts, report);

try {
  for (const meta of selectedTests) {
    const impl = registry.get(meta.id);
    const t0 = Date.now();
    ctx.resetLastDeviceTarget?.();
    try {
      const res = await impl.run(ctx);
      const targetDevice = res?.targetDevice || ctx.consumeLastDeviceTarget?.() || "server/contract";
      report.record({
        id: meta.id,
        feature: meta.feature,
        tier: meta.tier,
        mode: meta.mode,
        status: "PASS",
        targetDevice,
        durationMs: Date.now() - t0,
        details: res && typeof res === "object" ? res : null,
      });
    } catch (err) {
      const consumedTarget = ctx.consumeLastDeviceTarget?.();
      if (err instanceof GateError) {
        report.record({
          id: meta.id,
          feature: meta.feature,
          tier: meta.tier,
          mode: meta.mode,
          status: "GATED_UNVERIFIED",
          targetDevice: err.targetDevice || consumedTarget || "server/contract",
          reason: err.reason,
          durationMs: Date.now() - t0,
        });
      } else {
        report.record({
          id: meta.id,
          feature: meta.feature,
          tier: meta.tier,
          mode: meta.mode,
          status: "FAIL",
          targetDevice: consumedTarget || "server/contract",
          reason: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - t0,
        });
      }
    }
  }
} finally {
  await ctx.dispose();
}

const summary = report.summarize({
  strictM5: opts.strictM5,
  requireDevice: opts.requireDevice,
  requireTunnel: opts.requireTunnel,
});

await writeReportFiles(summary, { jsonPath: opts.jsonPath, mdPath: opts.mdPath });
printConsoleSummary(summary);
process.exit(summary.ok ? 0 : 1);
