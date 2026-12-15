#!/usr/bin/env node
/**
 * Reproducible mixed-workload benchmark comparing Ancilla's upgraded multi-GPU & multi-host
 * orchestrator against the pinned 3e02b96 baseline across 6 representative workloads (WL1-WL6).
 *
 * Usage:
 *   node scripts/orchestrator-mixed-eval.mjs [--seeds 3] [--json]
 */

import { formatMixedBenchmarkMarkdown } from "../packages/daemon/dist/src/index.js";
import { runClusterMixedWorkloadBenchmark } from "../packages/server/dist/src/orchestrator/mixedBenchmark.js";

const args = process.argv.slice(2);
const wantJson = args.includes("--json");
const seedsIdx = args.indexOf("--seeds");
const seeds =
  seedsIdx >= 0 && args[seedsIdx + 1]
    ? Math.max(1, Number.parseInt(args[seedsIdx + 1], 10) || 3)
    : 3;

const report = await runClusterMixedWorkloadBenchmark({ seeds });

if (wantJson) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(formatMixedBenchmarkMarkdown(report));
}

if (!report.aggregate.allGatesPassed) {
  console.error(
    `\nMixed-workload gates failed: ${report.aggregate.gateFailures.join(" | ")}`,
  );
  process.exit(1);
}
