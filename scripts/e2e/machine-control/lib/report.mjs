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

const SECRET_KEY_RE = /token|secret|password|api_?key|authorization/i;

function sanitizeValue(value, seen = new WeakSet()) {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeValue(item, seen));
    }
    if (value instanceof Date) {
      return value.toISOString();
    }
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(key)) continue;
      out[key] = sanitizeValue(val, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function sanitizeMeta(meta = {}) {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return {};
  }
  return sanitizeValue(meta);
}

export function createReportCollector(meta = {}) {
  const safeMeta = sanitizeMeta(meta);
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
        requiresGui: Boolean(entry.requiresGui),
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
        if (byTier[r.tier]) {
          byTier[r.tier][r.status] = (byTier[r.tier][r.status] || 0) + 1;
        }
        const featKey = r.feature || "UNKNOWN";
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
        meta: safeMeta,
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
  lines.push("# Ancilla Machine-Control E2E Report");
  lines.push("");
  lines.push(`- **Generated**: ${summary.generatedAt}`);
  lines.push(`- **Mode**: ${summary.meta?.mode || "unknown"}`);
  lines.push(`- **Tier**: ${summary.meta?.tier || "all"}`);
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
  if (summary.skippedItems.length > 0) {
    lines.push("");
    lines.push("## Skipped Items");
    lines.push("");
    for (const s of summary.skippedItems) {
      lines.push(`- **${s.id}** (${s.feature}, Tier ${s.tier}): ${s.reason || "skipped"}`);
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
  console.log(
    `\n=== Ancilla Machine-Control E2E Summary (mode=${summary.meta?.mode || "unknown"} tier=${summary.meta?.tier || "all"}) ===`,
  );
  console.log(
    `PASS=${summary.counts.PASS}  FAIL=${summary.counts.FAIL}  SKIP=${summary.counts.SKIP}  GATED=${summary.counts.GATED_UNVERIFIED}  TOTAL=${summary.total}  DURATION=${summary.durationMs}ms`,
  );
  if (summary.failedItems.length > 0) {
    console.log("\nFailures:");
    for (const f of summary.failedItems.slice(0, 20)) {
      console.log(`  [FAIL] ${f.id} (${f.feature}): ${f.reason}`);
    }
  }
  if (summary.gatedItems.length > 0) {
    console.log(`\nGated (${summary.gatedItems.length}):`);
    for (const g of summary.gatedItems.slice(0, 20)) {
      console.log(`  [GATED] ${g.id} (${g.feature}): ${g.reason}`);
    }
  }
  if (summary.skippedItems.length > 0) {
    console.log(`\nSkipped (${summary.skippedItems.length}):`);
    for (const s of summary.skippedItems.slice(0, 20)) {
      console.log(`  [SKIP] ${s.id} (${s.feature}): ${s.reason}`);
    }
  }
  console.log(`Overall: ${summary.ok ? "OK" : "FAILED"}\n`);
}
