#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  LIVE_SERVER_URL,
  REPO_ROOT,
  SUITE_ROOT,
  loadLiveAuthToken,
  parseRunnerArgs,
  scrubLoopbackProxyEnv,
} from "./lib/config.mjs";
import { validateManifestCompleteness, verifyRegistryParity } from "./lib/contracts.mjs";
import { startMockUpstream } from "./lib/mock-upstream.mjs";
import { createReportCollector, printConsoleSummary, writeReportFiles } from "./lib/report.mjs";
import { createLiveClient, startIsolatedServer } from "./lib/server-harness.mjs";
import { launchCdp } from "./lib/ui-cdp.mjs";

scrubLoopbackProxyEnv(process.env);

const majorNode = Number(process.versions.node.split(".")[0]);
if (!Number.isFinite(majorNode) || majorNode < 22) {
  console.error(`ancilla scripts/e2e requires Node.js >= 22 (current: ${process.versions.node})`);
  process.exit(1);
}

const HELP_TEXT = `Usage: node scripts/e2e/run.mjs [options]

Options:
  --mode <mock|live|ui|all>   Execution mode (default: mock)
  --tier <1|2|3|4|all>        Tier filter (default: all)
  --feature <F01..F20>        Run tests for one feature ID
  --id <test-id>              Run a single test ID (e.g. T1-F01-01)
  --target <url>              Live Ancilla server URL (default: ${LIVE_SERVER_URL})
  --token <token>             Bearer token override for live mode
  --require-live              Fail if any selected test skips or gates on live prerequisites
  --list                      List matching manifest tests and exit
  --json <path>               Write JSON report file
  --md <path>                 Write Markdown report file
  --help                      Show help
`;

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

function matchesMode(meta, mode) {
  if (mode === "all") return true;
  if (mode === "mock") {
    return meta.mode === "mock" || meta.mode === "hybrid" || (meta.mode === "ui" && !meta.requiresLiveModel);
  }
  if (mode === "live") {
    return meta.mode === "live" || meta.mode === "hybrid" || meta.mode === "ui";
  }
  if (mode === "ui") {
    return meta.mode === "ui";
  }
  return false;
}

const TIER_FILES = [
  { file: "tiers/tier1-features.test.mjs", exportName: "TIER1_TESTS" },
  { file: "tiers/tier2-boundaries.test.mjs", exportName: "TIER2_TESTS" },
  { file: "tiers/tier3-pairwise.test.mjs", exportName: "TIER3_TESTS" },
  { file: "tiers/tier4-scenarios.test.mjs", exportName: "TIER4_TESTS" },
];

async function loadTierRegistries() {
  const missing = [];
  const registries = [];
  for (const spec of TIER_FILES) {
    const absPath = join(SUITE_ROOT, spec.file);
    if (!existsSync(absPath)) {
      missing.push(spec.file);
      continue;
    }
    const mod = await import(new URL(spec.file, `file://${SUITE_ROOT}/`).href);
    const list = mod[spec.exportName] ?? mod.TESTS ?? mod.default;
    if (!Array.isArray(list)) {
      throw new Error(`Tier module ${spec.file} must export ${spec.exportName} (array of { id, run })`);
    }
    registries.push(list);
  }
  return { missing, registries };
}

function withTimeout(promise, ms, label) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Test timed out after ${ms}ms (${label})`)), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function createContext(opts) {
  let liveClient = null;
  let beforeLiveSessions = null;

  const getLiveClient = async () => {
    if (liveClient) return liveClient;
    const token = opts.token ?? loadLiveAuthToken();
    if (!token) {
      throw new GateTestError("Live auth token not available at /home/calderon/.local/share/ancilla-server/auth.token");
    }
    const client = createLiveClient({ baseUrl: opts.target, token });
    const health = await client.request("/api/health", { timeoutMs: 5_000 }).catch(() => null);
    if (!health?.ok) {
      throw new GateTestError(`Live Ancilla server unreachable at ${opts.target}`);
    }
    beforeLiveSessions = await client.getSessions();
    liveClient = client;
    return liveClient;
  };

  const primaryProposalPath =
    "/home/calderon/.gemini/antigravity/brain/05352d7d-1bca-42b0-8114-0bb204550649/scratch/.agents/teamwork/ENGINEERING_PROPOSAL.md";
  const fallbackProposalPath =
    "/home/calderon/.gemini/antigravity/brain/cd20f74e-e5eb-466f-a5dc-7ba4fb6cf3b8/scratch/.agents/teamwork/sub_orch_m5/ENGINEERING_PROPOSAL.md";
  const proposalPath =
    process.env.ANCILLA_PROPOSAL_PATH ||
    (existsSync(primaryProposalPath) ? primaryProposalPath : fallbackProposalPath);

  return {
    mode: opts.mode,
    targetUrl: opts.target,
    requireLive: opts.requireLive,
    repoRoot: REPO_ROOT,
    suiteRoot: SUITE_ROOT,
    fixturesDir: join(SUITE_ROOT, "fixtures"),
    proposalPath,
    skip(reason) {
      throw new SkipTestError(reason);
    },
    gate(reason) {
      throw new GateTestError(reason);
    },
    getLiveClient,
    async withMockUpstream(upstreamOpts, fn) {
      const handler = typeof upstreamOpts === "function" ? upstreamOpts : fn;
      const cfg = typeof upstreamOpts === "function" ? {} : (upstreamOpts || {});
      const mock = await startMockUpstream(cfg);
      try {
        return await handler(mock);
      } finally {
        await mock.close();
      }
    },
    async withIsolatedServer(serverOpts, fn) {
      const handler = typeof serverOpts === "function" ? serverOpts : fn;
      const cfg = typeof serverOpts === "function" ? {} : (serverOpts || {});
      const srv = await startIsolatedServer(cfg);
      try {
        return await handler(srv);
      } finally {
        await srv.close();
      }
    },
    async withCdp(cdpOpts, fn) {
      const handler = typeof cdpOpts === "function" ? cdpOpts : fn;
      const cfg = typeof cdpOpts === "function" ? {} : (cdpOpts || {});
      const cdp = await launchCdp(cfg);
      try {
        return await handler(cdp);
      } finally {
        await cdp.close();
      }
    },
    async withLiveSession(sessionOpts, fn) {
      const handler = typeof sessionOpts === "function" ? sessionOpts : fn;
      const cfg = typeof sessionOpts === "function" ? {} : (sessionOpts || {});
      const client = await getLiveClient();
      const created = await client.createTempSession(cfg);
      try {
        return await handler({ client, ...created });
      } finally {
        if (created.sessionId) {
          await client.deleteSession(created.sessionId).catch(() => undefined);
        }
        if (created.cwd && cfg.createWorkspace !== false) {
          await client.deleteProject(created.cwd).catch(() => undefined);
        }
      }
    },
    async dispose() {
      if (liveClient) {
        await liveClient.cleanupAll({ beforeSessions: beforeLiveSessions });
      }
    },
  };
}

async function main() {
  let opts;
  try {
    opts = parseRunnerArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    console.error(HELP_TEXT);
    process.exit(1);
  }

  if (opts.help) {
    console.log(HELP_TEXT);
    process.exit(0);
  }

  const manifestPath = join(SUITE_ROOT, "matrix.manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const manifestCheck = validateManifestCompleteness(manifest);
  if (!manifestCheck.ok) {
    console.error(`Manifest validation failed:\n  - ${manifestCheck.errors.join("\n  - ")}`);
    process.exit(1);
  }

  const selected = manifest.tests.filter((t) => {
    if (opts.tier !== "all" && String(t.tier) !== opts.tier) return false;
    if (opts.feature && t.feature !== opts.feature && !(t.features || []).includes(opts.feature)) return false;
    if (opts.id && t.id !== opts.id) return false;
    if (!matchesMode(t, opts.mode)) return false;
    return true;
  });

  if (opts.list) {
    console.log(
      `Manifest valid: ${manifestCheck.counts.total} total tests (T1=${manifestCheck.counts.tier1}, T2=${manifestCheck.counts.tier2}, T3=${manifestCheck.counts.tier3}, T4=${manifestCheck.counts.tier4})`,
    );
    console.log(`Matching filter (mode=${opts.mode}, tier=${opts.tier}${opts.feature ? `, feature=${opts.feature}` : ""}): ${selected.length} tests`);
    for (const t of selected) {
      console.log(`  ${t.id} [T${t.tier} ${t.feature} ${t.mode}${t.requiresLiveModel ? "+liveModel" : ""}] ${t.title}`);
    }
    const missingFiles = TIER_FILES.filter((s) => !existsSync(join(SUITE_ROOT, s.file))).map((s) => s.file);
    if (missingFiles.length > 0) {
      console.log(`Note: tier test files not yet on disk: ${missingFiles.join(", ")}`);
    }
    process.exit(0);
  }

  const { missing, registries } = await loadTierRegistries();
  if (missing.length > 0) {
    console.error(`Missing tier implementation file(s): ${missing.join(", ")}`);
    process.exit(1);
  }

  const parity = verifyRegistryParity(manifest, registries);
  if (!parity.ok) {
    console.error(`Registry parity check failed:\n  - ${parity.errors.join("\n  - ")}`);
    process.exit(1);
  }

  const report = createReportCollector({
    mode: opts.mode,
    tier: opts.tier,
    feature: opts.feature,
    id: opts.id,
    target: opts.target,
    nodeVersion: process.versions.node,
  });

  const ctx = await createContext(opts);
  try {
    for (const meta of selected) {
      const impl = parity.registry.get(meta.id);
      const t0 = Date.now();
      try {
        const res = await withTimeout(Promise.resolve(impl.run(ctx)), meta.timeoutMs, meta.id);
        report.record({
          id: meta.id,
          tier: meta.tier,
          feature: meta.feature,
          features: meta.features,
          title: meta.title,
          mode: meta.mode,
          status: "PASS",
          durationMs: Date.now() - t0,
          details: res && typeof res === "object" ? res : null,
        });
      } catch (err) {
        if (err instanceof SkipTestError) {
          report.record({
            id: meta.id,
            tier: meta.tier,
            feature: meta.feature,
            features: meta.features,
            title: meta.title,
            mode: meta.mode,
            status: "SKIP",
            reason: err.reason,
            durationMs: Date.now() - t0,
          });
        } else if (err instanceof GateTestError) {
          report.record({
            id: meta.id,
            tier: meta.tier,
            feature: meta.feature,
            features: meta.features,
            title: meta.title,
            mode: meta.mode,
            status: "GATED_UNVERIFIED",
            reason: err.reason,
            durationMs: Date.now() - t0,
          });
        } else {
          report.record({
            id: meta.id,
            tier: meta.tier,
            feature: meta.feature,
            features: meta.features,
            title: meta.title,
            mode: meta.mode,
            status: "FAIL",
            reason: err instanceof Error ? err.stack || err.message : String(err),
            durationMs: Date.now() - t0,
          });
        }
      }
    }
  } finally {
    await ctx.dispose();
  }

  const summary = report.summarize({ requireLive: opts.requireLive });
  await writeReportFiles(summary, { jsonPath: opts.jsonPath, mdPath: opts.mdPath });
  printConsoleSummary(summary);
  process.exit(summary.ok ? 0 : 1);
}

await main();
