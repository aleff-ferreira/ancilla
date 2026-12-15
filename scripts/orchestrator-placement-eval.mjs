#!/usr/bin/env node
/**
 * Reproducible discriminating placement benchmark comparing:
 *   - design-a-static-greedy
 *   - design-b-lease-scored
 *   - design-c-unreserved-pull
 * across the Calderon (2x RTX 4090) + R15A22E08 (RTX 5070) cluster fixture and 5 fault conditions.
 *
 * Usage:
 *   node scripts/orchestrator-placement-eval.mjs [--json]
 */

import {
  formatPlacementComparisonMarkdown,
  runPlacementDiscriminatingSuite,
} from "../packages/server/dist/test/placement-harness.js";

const args = process.argv.slice(2);
const wantJson = args.includes("--json");

const report = await runPlacementDiscriminatingSuite();

if (wantJson) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

console.log(formatPlacementComparisonMarkdown(report));
