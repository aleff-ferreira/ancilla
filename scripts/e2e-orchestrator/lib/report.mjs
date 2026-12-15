import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export class SkipTestError extends Error {
  constructor(reason) {
    super(reason);
    this.name = "SkipTestError";
    this.reason = reason;
  }
}

export class GateTestError extends Error {
  constructor(reason) {
    super(reason);
    this.name = "GateTestError";
    this.reason = reason;
  }
}

export function createReportCollector(meta = {}) {
  const results = [];
  const benchmarks = [];
  const startedAt = Date.now();

  return {
    record(entry) {
      const normalized = {
        id: entry.id,
        tier: entry.tier,
        feature: entry.feature,
        features: entry.features || [entry.feature],
        title: entry.title || "",
        mode: entry.mode,
        status: entry.status,
        reason: entry.reason || null,
        durationMs: entry.durationMs ?? 0,
        details: entry.details || null,
      };
      results.push(normalized);
      if (normalized.details?.benchmark && typeof normalized.details.benchmark === "object") {
        benchmarks.push({
          id: normalized.id,
          title: normalized.title,
          ...normalized.details.benchmark,
        });
      }
    },
    recordBenchmark(benchEntry) {
      if (benchEntry && typeof benchEntry === "object") {
        benchmarks.push({ ...benchEntry });
      }
    },
    summarize(opts = {}) {
      const counts = { PASS: 0, FAIL: 0, SKIP: 0, GATED_UNVERIFIED: 0 };
      const byTier = {
        1: { PASS: 0, FAIL: 0, SKIP: 0, GATED_UNVERIFIED: 0 },
        2: { PASS: 0, FAIL: 0, SKIP: 0, GATED_UNVERIFIED: 0 },
        3: { PASS: 0, FAIL: 0, SKIP: 0, GATED_UNVERIFIED: 0 },
        4: { PASS: 0, FAIL: 0, SKIP: 0, GATED_UNVERIFIED: 0 },
      };
      const byFeature = {};
      const failedItems = [];
      const skippedItems = [];
      const gatedItems = [];

      for (const r of results) {
        counts[r.status] = (counts[r.status] || 0) + 1;
        if (byTier[r.tier]) byTier[r.tier][r.status] = (byTier[r.tier][r.status] || 0) + 1;
        const featKey = r.feature || "SMOKE";
        if (!byFeature[featKey]) {
          byFeature[featKey] = { PASS: 0, FAIL: 0, SKIP: 0, GATED_UNVERIFIED: 0 };
        }
        byFeature[featKey][r.status] = (byFeature[featKey][r.status] || 0) + 1;
        if (r.status === "FAIL") failedItems.push(r);
        else if (r.status === "SKIP") skippedItems.push(r);
        else if (r.status === "GATED_UNVERIFIED") gatedItems.push(r);
      }

      const requireLive = Boolean(opts.requireLive);
      const gatedFail = requireLive && (counts.GATED_UNVERIFIED > 0 || counts.SKIP > 0);
      const ok = counts.FAIL === 0 && !gatedFail;

      return {
        ok,
        generatedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAt,
        meta,
        counts,
        total: results.length,
        byTier,
        byFeature,
        benchmarks,
        failedItems,
        skippedItems,
        gatedItems,
        results,
      };
    },
  };
}

function fmtNum(val, suffix = "") {
  if (val === null || val === undefined || typeof val !== "number" || !Number.isFinite(val)) return "-";
  return `${Math.round(val * 100) / 100}${suffix}`;
}

export function formatMarkdownReport(summary) {
  const lines = [];
  lines.push("# Ancilla Multi-GPU & Multi-Host Orchestrator E2E Report");
  lines.push("");
  lines.push(`- **Generated**: ${summary.generatedAt}`);
  lines.push(`- **Mode**: ${summary.meta.mode || "unknown"}`);
  lines.push(`- **Tier**: ${summary.meta.tier || "all"}`);
  lines.push(`- **Overall**: ${summary.ok ? "PASS" : "FAIL"}`);
  lines.push(
    `- **Counts**: PASS=${summary.counts.PASS}, FAIL=${summary.counts.FAIL}, SKIP=${summary.counts.SKIP}, GATED_UNVERIFIED=${summary.counts.GATED_UNVERIFIED}, Total=${summary.total}`,
  );
  lines.push(`- **Duration**: ${summary.durationMs} ms`);
  lines.push("");
  lines.push("## Breakdown by Tier");
  lines.push("");
  lines.push("| Tier | PASS | FAIL | SKIP | GATED |");
  lines.push("|---|---:|---:|---:|---:|");
  for (const [tier, c] of Object.entries(summary.byTier)) {
    lines.push(`| Tier ${tier} | ${c.PASS} | ${c.FAIL} | ${c.SKIP} | ${c.GATED_UNVERIFIED} |`);
  }
  lines.push("");
  lines.push("## Breakdown by Feature");
  lines.push("");
  lines.push("| Feature | PASS | FAIL | SKIP | GATED |");
  lines.push("|---|---:|---:|---:|---:|");
  for (const feature of Object.keys(summary.byFeature).sort()) {
    const c = summary.byFeature[feature];
    lines.push(`| ${feature} | ${c.PASS} | ${c.FAIL} | ${c.SKIP} | ${c.GATED_UNVERIFIED} |`);
  }
  if (Array.isArray(summary.benchmarks) && summary.benchmarks.length > 0) {
    lines.push("");
    lines.push("## Benchmark, Throughput & Paid-Lead Invariance");
    lines.push("");
    lines.push("| Scenario / ID | Baseline (ms) | Upgraded (ms) | Speedup / Throughput | Placement Overhead (ms) | Lead Calls (Base -> Upgr) | Lead Tokens (Base -> Upgr) |");
    lines.push("|---|---:|---:|---:|---:|---:|---:|");
    for (const b of summary.benchmarks) {
      const speedup =
        b.speedupRatio !== undefined
          ? `${fmtNum(b.speedupRatio, "x")}`
          : b.throughputRps !== undefined
            ? `${fmtNum(b.throughputRps, " req/s")}`
            : "-";
      const leadCalls = `${fmtNum(b.baselineLeadCalls)} -> ${fmtNum(b.upgradedLeadCalls)}`;
      const leadTokens = `${fmtNum(b.baselineLeadTokens)} -> ${fmtNum(b.upgradedLeadTokens)}`;
      lines.push(
        `| ${b.id || b.scenario || "bench"} | ${fmtNum(b.baselineMs)} | ${fmtNum(b.upgradedMs)} | ${speedup} | ${fmtNum(b.placementOverheadMs)} | ${leadCalls} | ${leadTokens} |`,
      );
    }
  }
  if (summary.failedItems.length > 0) {
    lines.push("");
    lines.push("## Failures");
    lines.push("");
    for (const f of summary.failedItems) {
      lines.push(`- **${f.id}** (${f.feature}, Tier ${f.tier}): ${f.reason || "failed"}`);
    }
  }
  if (summary.gatedItems.length > 0) {
    lines.push("");
    lines.push("## Gated Items");
    lines.push("");
    for (const g of summary.gatedItems) {
      lines.push(`- **${g.id}** (${g.feature}, Tier ${g.tier}): ${g.reason || "gated"}`);
    }
  }
  return lines.join("\n") + "\n";
}

export async function writeReportFiles(summary, { jsonPath, mdPath } = {}) {
  if (jsonPath) {
    await mkdir(dirname(jsonPath), { recursive: true });
    await writeFile(jsonPath, JSON.stringify(summary, null, 2), "utf8");
  }
  if (mdPath) {
    await mkdir(dirname(mdPath), { recursive: true });
    await writeFile(mdPath, formatMarkdownReport(summary), "utf8");
  }
}

export function printConsoleSummary(summary) {
  console.log(`\n=== Ancilla Orchestrator E2E Summary (mode=${summary.meta.mode} tier=${summary.meta.tier}) ===`);
  console.log(
    `PASS=${summary.counts.PASS}  FAIL=${summary.counts.FAIL}  SKIP=${summary.counts.SKIP}  GATED=${summary.counts.GATED_UNVERIFIED}  TOTAL=${summary.total}  DURATION=${summary.durationMs}ms`,
  );
  if (Array.isArray(summary.benchmarks) && summary.benchmarks.length > 0) {
    console.log("\nBenchmarks & Lead Invariance:");
    for (const b of summary.benchmarks) {
      console.log(
        `  [${b.id || b.scenario}] base=${fmtNum(b.baselineMs, "ms")} upgr=${fmtNum(b.upgradedMs, "ms")} overhead=${fmtNum(b.placementOverheadMs, "ms")} leadCalls=${fmtNum(b.baselineLeadCalls)}->${fmtNum(b.upgradedLeadCalls)} leadTokens=${fmtNum(b.baselineLeadTokens)}->${fmtNum(b.upgradedLeadTokens)}`,
      );
    }
  }
  if (summary.failedItems.length > 0) {
    console.log("\nFailures:");
    for (const f of summary.failedItems) {
      console.log(`  [FAIL] ${f.id} (${f.feature}): ${f.reason}`);
    }
  }
  if (summary.gatedItems.length > 0) {
    console.log(`\nGated (${summary.gatedItems.length}):`);
    for (const g of summary.gatedItems.slice(0, 15)) {
      console.log(`  [GATED] ${g.id} (${g.feature}): ${g.reason}`);
    }
  }
  console.log(`Overall: ${summary.ok ? "OK" : "FAILED"}\n`);
}
