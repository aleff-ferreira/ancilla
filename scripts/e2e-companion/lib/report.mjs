import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { validateLatencyTelemetry } from "./contracts.mjs";

export function createReportCollector(meta = {}) {
  const results = [];
  const latencies = [];
  const startedAt = Date.now();

  return {
    record(entry) {
      results.push({
        id: entry.id,
        feature: entry.feature,
        tier: entry.tier,
        mode: entry.mode,
        status: entry.status,
        targetDevice: entry.targetDevice || "server/contract",
        reason: entry.reason || null,
        durationMs: entry.durationMs ?? 0,
        details: entry.details || null,
      });
    },
    recordLatency(sample) {
      const check = validateLatencyTelemetry(sample);
      if (!check.ok) {
        throw new Error(`Invalid latency telemetry sample: ${check.errors.join("; ")}`);
      }
      latencies.push({
        mode: sample.mode,
        target: sample.target,
        endOfSpeechMs: sample.endOfSpeechMs,
        firstAudioMs: sample.firstAudioMs,
        endOfSpeechToFirstAudioMs: sample.endOfSpeechToFirstAudioMs,
      });
    },
    summarize(opts = {}) {
      const counts = { PASS: 0, FAIL: 0, GATED_UNVERIFIED: 0 };
      const byTier = { 1: { PASS: 0, FAIL: 0, GATED_UNVERIFIED: 0 }, 2: { PASS: 0, FAIL: 0, GATED_UNVERIFIED: 0 }, 3: { PASS: 0, FAIL: 0, GATED_UNVERIFIED: 0 }, 4: { PASS: 0, FAIL: 0, GATED_UNVERIFIED: 0 } };
      const byDevice = {};
      const gatedItems = [];
      const failedItems = [];
      const caveatItems = [];

      for (const r of results) {
        counts[r.status] = (counts[r.status] || 0) + 1;
        if (byTier[r.tier]) byTier[r.tier][r.status]++;
        const devKey = r.targetDevice || "server/contract";
        if (!byDevice[devKey]) byDevice[devKey] = { PASS: 0, FAIL: 0, GATED_UNVERIFIED: 0 };
        byDevice[devKey][r.status]++;
        if (r.status === "GATED_UNVERIFIED") gatedItems.push(r);
        if (r.status === "FAIL") failedItems.push(r);
        if (r.details && typeof r.details.caveat === "string" && r.details.caveat.trim().length > 0) {
          caveatItems.push({
            id: r.id,
            feature: r.feature,
            tier: r.tier,
            targetDevice: devKey,
            caveat: r.details.caveat,
          });
        }
      }

      const latencySummary = {};
      for (const mode of ["offline", "connected"]) {
        const subset = latencies.filter((l) => l.mode === mode);
        latencySummary[mode] = subset.length === 0
          ? { count: 0, avgMs: null, minMs: null, maxMs: null, byTarget: {} }
          : {
              count: subset.length,
              avgMs: Math.round(subset.reduce((a, b) => a + b.endOfSpeechToFirstAudioMs, 0) / subset.length),
              minMs: Math.min(...subset.map((s) => s.endOfSpeechToFirstAudioMs)),
              maxMs: Math.max(...subset.map((s) => s.endOfSpeechToFirstAudioMs)),
              byTarget: groupLatencyByTarget(subset),
            };
      }

      const strictFailure = opts.strictM5 && counts.GATED_UNVERIFIED > 0;
      const requiredDeviceFailure = opts.requireDevice && gatedItems.some((g) => g.mode === "device" || /device|apk|emulator|SM-A556E|sentinel_check/i.test(g.reason || ""));
      const requiredTunnelFailure = opts.requireTunnel && gatedItems.some((g) => g.mode === "tunnel" || /tunnel|cloudflared/i.test(g.reason || ""));

      const ok = counts.FAIL === 0 && !strictFailure && !requiredDeviceFailure && !requiredTunnelFailure;

      return {
        ok,
        generatedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAt,
        meta,
        counts,
        total: results.length,
        byTier,
        byDevice,
        latencies,
        latencySummary,
        failedItems,
        gatedItems,
        caveatItems,
        results,
      };
    },
  };
}

function groupLatencyByTarget(samples) {
  const grouped = {};
  for (const s of samples) {
    if (!grouped[s.target]) grouped[s.target] = [];
    grouped[s.target].push(s.endOfSpeechToFirstAudioMs);
  }
  const out = {};
  for (const [target, vals] of Object.entries(grouped)) {
    out[target] = {
      count: vals.length,
      avgMs: Math.round(vals.reduce((a, b) => a + b, 0) / vals.length),
      minMs: Math.min(...vals),
      maxMs: Math.max(...vals),
    };
  }
  return out;
}

export function formatMarkdownReport(summary) {
  const lines = [];
  lines.push("# Ancilla Companion E2E Report");
  lines.push("");
  lines.push(`- **Generated**: ${summary.generatedAt}`);
  lines.push(`- **Mode**: ${summary.meta.mode || "unknown"}`);
  lines.push(`- **Tier**: ${summary.meta.tier || "all"}`);
  lines.push(`- **Overall Result**: ${summary.ok ? "PASS" : "FAIL"}`);
  lines.push(`- **Counts**: PASS=${summary.counts.PASS}, FAIL=${summary.counts.FAIL}, GATED_UNVERIFIED=${summary.counts.GATED_UNVERIFIED}, Total=${summary.total}`);
  lines.push("");
  lines.push("## Target Breakdown (SM-A556E vs sentinel_check vs server/contract)");
  lines.push("");
  lines.push("| Target | PASS | FAIL | GATED_UNVERIFIED |");
  lines.push("|---|---:|---:|---:|");
  for (const [dev, c] of Object.entries(summary.byDevice)) {
    lines.push(`| ${dev} | ${c.PASS} | ${c.FAIL} | ${c.GATED_UNVERIFIED} |`);
  }
  lines.push("");
  lines.push("## End-of-Speech to First-Reply-Audio Latency");
  lines.push("");
  for (const mode of ["offline", "connected"]) {
    const ls = summary.latencySummary[mode];
    if (!ls || ls.count === 0) {
      lines.push(`- **${mode}**: No latency samples captured.`);
    } else {
      lines.push(`- **${mode}**: count=${ls.count}, avg=${ls.avgMs} ms, min=${ls.minMs} ms, max=${ls.maxMs} ms`);
      for (const [target, ts] of Object.entries(ls.byTarget || {})) {
        lines.push(`  - **${target}**: count=${ts.count}, avg=${ts.avgMs} ms, min=${ts.minMs} ms, max=${ts.maxMs} ms`);
      }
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
    lines.push("## Gated / Unverified Items");
    lines.push("");
    for (const g of summary.gatedItems) {
      lines.push(`- **${g.id}** (${g.feature}, Tier ${g.tier}): ${g.reason || "prerequisite missing"}`);
    }
  }
  if (summary.caveatItems && summary.caveatItems.length > 0) {
    lines.push("");
    lines.push("## Caveats");
    lines.push("");
    for (const c of summary.caveatItems) {
      lines.push(`- **${c.id}** (${c.feature}, Tier ${c.tier}): ${c.caveat}`);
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
  console.log(`\n=== Ancilla Companion E2E Summary (${summary.meta.mode} / tier=${summary.meta.tier}) ===`);
  console.log(`PASS=${summary.counts.PASS}  FAIL=${summary.counts.FAIL}  GATED_UNVERIFIED=${summary.counts.GATED_UNVERIFIED}  TOTAL=${summary.total}  DURATION=${summary.durationMs}ms`);
  console.log("Targets:", JSON.stringify(summary.byDevice));
  console.log("Latencies (endOfSpeech -> firstReplyAudioMs):", JSON.stringify(summary.latencySummary));
  if (summary.failedItems.length > 0) {
    console.log("\nFailures:");
    for (const f of summary.failedItems) {
      console.log(`  [FAIL] ${f.id} (${f.feature}): ${f.reason}`);
    }
  }
  if (summary.gatedItems.length > 0) {
    console.log(`\nGated (${summary.gatedItems.length}):`);
    for (const g of summary.gatedItems.slice(0, 20)) {
      console.log(`  [GATED_UNVERIFIED] ${g.id} (${g.feature}): ${g.reason}`);
    }
    if (summary.gatedItems.length > 20) {
      console.log(`  ... and ${summary.gatedItems.length - 20} more gated items`);
    }
  }
  if (summary.caveatItems && summary.caveatItems.length > 0) {
    console.log(`\nCaveats (${summary.caveatItems.length}):`);
    for (const c of summary.caveatItems) {
      console.log(`  [CAVEAT] ${c.id} (${c.feature}): ${c.caveat}`);
    }
  }
  console.log(`Overall: ${summary.ok ? "OK" : "FAILED"}\n`);
}
