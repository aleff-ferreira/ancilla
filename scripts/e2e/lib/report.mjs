import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export function createReportCollector(meta = {}) {
  const results = [];
  const startedAt = Date.now();

  return {
    record(entry) {
      results.push({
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
      });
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
        if (!byFeature[r.feature]) {
          byFeature[r.feature] = { PASS: 0, FAIL: 0, SKIP: 0, GATED_UNVERIFIED: 0 };
        }
        byFeature[r.feature][r.status] = (byFeature[r.feature][r.status] || 0) + 1;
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
        failedItems,
        skippedItems,
        gatedItems,
        results,
      };
    },
  };
}

export function formatMarkdownReport(summary) {
  const lines = [];
  lines.push("# Ancilla Harness E2E Report");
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
  console.log(`\n=== Ancilla E2E Summary (mode=${summary.meta.mode} tier=${summary.meta.tier}) ===`);
  console.log(
    `PASS=${summary.counts.PASS}  FAIL=${summary.counts.FAIL}  SKIP=${summary.counts.SKIP}  GATED=${summary.counts.GATED_UNVERIFIED}  TOTAL=${summary.total}  DURATION=${summary.durationMs}ms`,
  );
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

function fmtNum(val, suffix = "") {
  if (val === null || val === undefined || Number.isNaN(val)) return "-";
  return `${val}${suffix}`;
}

function fmtPct(ratio) {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return "-";
  return `${(ratio * 100).toFixed(1)}%`;
}

export function formatBenchmarkMarkdown(report, compareBefore = null) {
  const lines = [];
  lines.push("# Ancilla 7-Model Local Harness Benchmark");
  lines.push("");
  lines.push(`- **Generated**: ${report.generatedAt}`);
  lines.push(`- **Target**: ${report.targetUrl}`);
  lines.push(`- **Initial Loaded Model**: ${report.initialLoadedModel || "unknown"}`);
  lines.push(`- **Models Tested**: ${report.models.length}`);
  lines.push(`- **Session Leak Check**: ${report.sessionCleanupOk ? "CLEAN (before === after)" : "LEAK DETECTED"}`);
  if (typeof report.allProbesPassed === "boolean") {
    lines.push(`- **Probe Gate**: ${report.allProbesPassed ? "PASS" : `FAIL (${(report.failedProbes || []).length} failed)`}`);
  }
  lines.push("");
  lines.push("## Per-Model Summary");
  lines.push("");
  lines.push("| Model | Ctx Window | Load (ms) | Auto TTFT/Total (ms) | Off TTFT/Total (ms) | Off tok/s | Tools Probe | Compaction | Shrinkage | UI Smoke |");
  lines.push("|---|---:|---:|---:|---:|---:|---|---|---|---|");
  for (const m of report.models) {
    const auto = m.probes?.p2_effortNull || {};
    const off = m.probes?.p2_effortNone || {};
    const p1 = m.probes?.p1_metadata || {};
    const p3 = m.probes?.p3_tools || {};
    const p4 = m.probes?.p4_compaction || {};
    const p5 = m.probes?.p5_ui || {};
    lines.push(
      `| \`${m.modelId}\` | ${fmtNum(p1.advertisedContextTokens)} | ${fmtNum(p1.modelLoadMs)} | ${fmtNum(auto.ttftMs)} / ${fmtNum(auto.totalMs)} | ${fmtNum(off.ttftMs)} / ${fmtNum(off.totalMs)} | ${fmtNum(off.tokensPerSec)} | ${p3.status || "-"} | ${p4.compactionOutcome || p4.status || "-"} | ${fmtPct(p4.shrinkageRatio)} | ${p5.status || "-"} |`,
    );
  }

  if (compareBefore && Array.isArray(compareBefore.models)) {
    const beforeMap = new Map(compareBefore.models.map((x) => [x.modelId, x]));
    lines.push("");
    lines.push("## BEFORE vs AFTER Comparison");
    lines.push("");
    lines.push("| Model | Ctx (Before -> After) | Off TTFT (ms) | Tools (Before -> After) | Compaction (Before -> After) | Shrinkage (Before -> After) |");
    lines.push("|---|---|---|---|---|---|");
    for (const after of report.models) {
      const before = beforeMap.get(after.modelId);
      const bCtx = before?.probes?.p1_metadata?.advertisedContextTokens;
      const aCtx = after?.probes?.p1_metadata?.advertisedContextTokens;
      const bTtft = before?.probes?.p2_effortNone?.ttftMs;
      const aTtft = after?.probes?.p2_effortNone?.ttftMs;
      const bTools = before?.probes?.p3_tools?.status;
      const aTools = after?.probes?.p3_tools?.status;
      const bComp = before?.probes?.p4_compaction?.compactionOutcome || before?.probes?.p4_compaction?.status;
      const aComp = after?.probes?.p4_compaction?.compactionOutcome || after?.probes?.p4_compaction?.status;
      const bShrink = fmtPct(before?.probes?.p4_compaction?.shrinkageRatio);
      const aShrink = fmtPct(after?.probes?.p4_compaction?.shrinkageRatio);
      lines.push(
        `| \`${after.modelId}\` | ${fmtNum(bCtx)} -> ${fmtNum(aCtx)} | ${fmtNum(bTtft)} -> ${fmtNum(aTtft)} | ${bTools || "-"} -> ${aTools || "-"} | ${bComp || "-"} -> ${aComp || "-"} | ${bShrink} -> ${aShrink} |`,
      );
    }
  }

  lines.push("");
  lines.push("## Detailed Probe Telemetry");
  lines.push("");
  for (const m of report.models) {
    lines.push(`### \`${m.modelId}\``);
    lines.push(`- Group: \`${m.ggufGroup}\` (${m.family})`);
    lines.push(`- P1 Metadata: ${JSON.stringify(m.probes?.p1_metadata || {})}`);
    lines.push(`- P2 Effort null: ${JSON.stringify(m.probes?.p2_effortNull || {})}`);
    lines.push(`- P2 Effort none: ${JSON.stringify(m.probes?.p2_effortNone || {})}`);
    lines.push(`- P3 Tools: ${JSON.stringify(m.probes?.p3_tools || {})}`);
    lines.push(`- P4 Compaction: ${JSON.stringify(m.probes?.p4_compaction || {})}`);
    lines.push(`- P5 UI: ${JSON.stringify(m.probes?.p5_ui || {})}`);
    lines.push("");
  }
  return lines.join("\n") + "\n";
}

export async function writeBenchmarkReports(report, { outPath, mdPath, compareBefore = null } = {}) {
  if (outPath) {
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(report, null, 2), "utf8");
  }
  if (mdPath) {
    await mkdir(dirname(mdPath), { recursive: true });
    await writeFile(mdPath, formatBenchmarkMarkdown(report, compareBefore), "utf8");
  }
}

export function printBenchmarkSummary(report) {
  console.log(`\n=== Ancilla 7-Model Benchmark (${report.models.length} models) ===`);
  for (const m of report.models) {
    const p1 = m.probes?.p1_metadata || {};
    const off = m.probes?.p2_effortNone || {};
    const p3 = m.probes?.p3_tools || {};
    const p4 = m.probes?.p4_compaction || {};
    const p5 = m.probes?.p5_ui || {};
    console.log(
      `  ${m.modelId}: ctx=${fmtNum(p1.advertisedContextTokens)} load=${fmtNum(p1.modelLoadMs)}ms offTTFT=${fmtNum(off.ttftMs)}ms tools=${p3.status || "-"} compact=${p4.compactionOutcome || p4.status || "-"} shrink=${fmtPct(p4.shrinkageRatio)} ui=${p5.status || "-"}`,
    );
  }
  console.log(`Cleanup: ${report.sessionCleanupOk ? "OK" : "LEAK"}`);
  if (typeof report.allProbesPassed === "boolean") {
    console.log(`Probes: ${report.allProbesPassed ? "ALL PASS" : `FAIL (${(report.failedProbes || []).length})`}`);
    for (const f of report.failedProbes || []) {
      console.log(`  FAIL [${f.modelId}] ${f.probe}: ${f.reason}`);
    }
  }
  console.log("");
}
