#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  FIXTURE_WORKSPACE_DIR,
  LIVE_SERVER_URL,
  REPO_ROOT,
  SUITE_ROOT,
  loadLiveAuthToken,
  parseRunnerArgs,
  runWithCleanupScope,
  scrubLoopbackProxyEnv,
} from "./lib/config.mjs";
import * as contracts from "./lib/contracts.mjs";
import { validateManifestCompleteness, verifyRegistryParity } from "./lib/contracts.mjs";
import { startMockOpenAi } from "./lib/mock-openai.mjs";
import {
  GateTestError,
  SkipTestError,
  createReportCollector,
  printConsoleSummary,
  writeReportFiles,
} from "./lib/report.mjs";
import { createLiveClient, startIsolatedServer } from "./lib/server-harness.mjs";
import { ensureXvfbFixture } from "./lib/xvfb-fixture.mjs";

export { GateTestError, SkipTestError };

scrubLoopbackProxyEnv(process.env);

const majorNode = Number(process.versions.node.split(".")[0]);
if (!Number.isFinite(majorNode) || majorNode < 22) {
  console.error(`ancilla machine-control e2e requires Node.js >= 22 (current: ${process.versions.node})`);
  process.exit(1);
}

const HELP_TEXT = `Usage: node scripts/e2e/machine-control/run.mjs [options]

Options:
  --mode <mock|live|gui|all>   Execution mode (default: mock)
  --tier <1|2|3|4|all>         Tier filter (default: all)
  --feature <F01..F10>         Run tests for one feature ID
  --id <test-id>               Run a single test ID (e.g. T1-F01-01)
  --target <url>               Live Ancilla server URL (default: ${LIVE_SERVER_URL})
  --token <token>              Bearer token override for live mode
  --require-live               Fail if any selected test skips or gates on live prerequisites
  --list                       List matching manifest tests and exit
  --strict-parity              Enforce 1:1 parity across all 4 tier modules (even with --list)
  --json <path>                Write JSON report file
  --md <path>                  Write Markdown report file
  --help, -h                   Show help
`;

const TIER_FILES = [
  { tier: 1, file: "tiers/tier1-features.test.mjs", exportName: "TIER1_TESTS" },
  { tier: 2, file: "tiers/tier2-boundaries.test.mjs", exportName: "TIER2_TESTS" },
  { tier: 3, file: "tiers/tier3-pairwise.test.mjs", exportName: "TIER3_TESTS" },
  { tier: 4, file: "tiers/tier4-scenarios.test.mjs", exportName: "TIER4_TESTS" },
];

function matchesMode(meta, mode) {
  if (mode === "all") return true;
  if (mode === "mock") {
    return (meta.mode === "mock" || meta.mode === "hybrid") && !meta.requiresGui;
  }
  if (mode === "gui") {
    return meta.mode === "gui" || meta.requiresGui === true;
  }
  if (mode === "live") {
    return meta.mode === "live" || meta.mode === "hybrid";
  }
  return false;
}

async function loadPresentTierRegistries() {
  const presentSpecs = [];
  const missingSpecs = [];
  const registries = [];
  const presentTiers = new Set();

  for (const spec of TIER_FILES) {
    const absPath = join(SUITE_ROOT, spec.file);
    if (!existsSync(absPath)) {
      missingSpecs.push(spec);
      continue;
    }
    presentSpecs.push(spec);
    const mod = await import(pathToFileURL(absPath).href);
    const list = mod[spec.exportName] ?? mod.TESTS ?? mod.default;
    if (!Array.isArray(list)) {
      throw new Error(`Tier module ${spec.file} must export ${spec.exportName} (array of { id, run })`);
    }
    registries.push(list);
    presentTiers.add(spec.tier);
  }

  return { presentSpecs, missingSpecs, registries, presentTiers };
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
  const manifestCheck = validateManifestCompleteness(manifest, { expectedTotal: 134 });
  if (!manifestCheck.ok) {
    console.error(`Manifest validation failed:\n  - ${manifestCheck.errors.join("\n  - ")}`);
    process.exit(1);
  }

  if (opts.id && !manifest.tests.some((t) => t.id === opts.id)) {
    console.error(`Unknown test id: ${opts.id}`);
    process.exit(1);
  }

  const selected = manifest.tests.filter((t) => {
    if (opts.tier !== "all" && String(t.tier) !== opts.tier) return false;
    if (opts.feature && t.feature !== opts.feature && !(t.features || []).includes(opts.feature)) {
      return false;
    }
    if (opts.id && t.id !== opts.id) return false;
    if (!matchesMode(t, opts.mode)) return false;
    return true;
  });

  const { missingSpecs, registries, presentTiers } = await loadPresentTierRegistries();

  if (opts.strictParity) {
    if (missingSpecs.length > 0) {
      console.error(
        `Strict parity failed: missing tier file(s): ${missingSpecs.map((s) => s.file).join(", ")}`,
      );
      process.exit(1);
    }
    const parity = verifyRegistryParity(manifest, registries, { allowMissingTiers: false });
    if (!parity.ok) {
      console.error(`Strict parity check failed:\n  - ${parity.errors.join("\n  - ")}`);
      process.exit(1);
    }
  }

  if (opts.list) {
    if (!opts.strictParity && presentTiers.size > 0) {
      const partialParity = verifyRegistryParity(manifest, registries, {
        allowMissingTiers: true,
        presentTiers,
      });
      if (!partialParity.ok) {
        console.error(`Registry parity check failed:\n  - ${partialParity.errors.join("\n  - ")}`);
        process.exit(1);
      }
    }

    console.log(
      `Manifest valid: ${manifestCheck.counts.total} total tests (T1=${manifestCheck.counts.tier1}, T2=${manifestCheck.counts.tier2}, T3=${manifestCheck.counts.tier3}, T4=${manifestCheck.counts.tier4})`,
    );
    console.log(
      `Matching filter (mode=${opts.mode}, tier=${opts.tier}${opts.feature ? `, feature=${opts.feature}` : ""}${opts.id ? `, id=${opts.id}` : ""}): ${selected.length} tests`,
    );
    for (const t of selected) {
      console.log(
        `  ${t.id} [T${t.tier} ${t.feature} ${t.mode}${t.requiresGui ? "+gui" : ""}${t.requiresLiveModel ? "+liveModel" : ""}] ${t.title}`,
      );
    }
    if (missingSpecs.length > 0) {
      console.log(
        `Note: tier test files not yet on disk: ${missingSpecs.map((s) => s.file).join(", ")}`,
      );
    }
    process.exit(0);
  }

  const neededTiers = new Set(selected.map((t) => t.tier));
  const missingNeeded = missingSpecs.filter((s) => neededTiers.has(s.tier));
  if (missingNeeded.length > 0) {
    console.error(
      `Missing tier implementation file(s) for selected tests: ${missingNeeded.map((s) => s.file).join(", ")}`,
    );
    process.exit(1);
  }

  const parity = verifyRegistryParity(manifest, registries, {
    allowMissingTiers: !opts.strictParity,
    presentTiers,
  });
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

  const resolvedToken = opts.token ?? loadLiveAuthToken();
  let liveClient = null;
  let beforeLiveSessions = null;

  const getLiveClient = async () => {
    if (liveClient) return liveClient;
    if (!resolvedToken) {
      throw new GateTestError(
        "Live auth token not available at ~/.local/share/ancilla-server/auth.token (or --token / ANCILLA_E2E_TOKEN)",
      );
    }
    const client = createLiveClient({ baseUrl: opts.target, token: resolvedToken });
    const health = await client.request("/api/health", { timeoutMs: 5_000 }).catch(() => null);
    if (!health?.ok) {
      throw new GateTestError(`Live Ancilla server unreachable at ${opts.target}`);
    }
    beforeLiveSessions = await client.getSessions();
    liveClient = client;
    return liveClient;
  };

  try {
    for (const meta of selected) {
      const impl = parity.registry.get(meta.id);
      const t0 = Date.now();
      try {
        const res = await runWithCleanupScope(({ onCleanup }) => {
          const testCtx = {
            meta,
            mode: opts.mode,
            targetUrl: opts.target,
            targetExplicit: Boolean(opts.targetExplicit),
            token: resolvedToken,
            tokenExplicit: Boolean(opts.tokenExplicit),
            requireLive: opts.requireLive,
            repoRoot: REPO_ROOT,
            suiteRoot: SUITE_ROOT,
            fixturesDir: join(SUITE_ROOT, "fixtures"),
            workspaceFixtureDir: FIXTURE_WORKSPACE_DIR,
            server: (serverOpts = {}) =>
              startIsolatedServer({
                ...(meta.requiresGui === false && serverOpts.machineBackend === undefined
                  ? { machineBackend: "mock" }
                  : {}),
                ...serverOpts,
              }),
            mockOpenAi: startMockOpenAi,
            gui: ensureXvfbFixture,
            contracts,
            getLiveClient,
            skip(reason) {
              throw new SkipTestError(reason);
            },
            gate(reason) {
              throw new GateTestError(reason);
            },
            onCleanup,
          };
          return withTimeout(Promise.resolve(impl.run(testCtx)), meta.timeoutMs, meta.id);
        });
        report.record({
          id: meta.id,
          tier: meta.tier,
          feature: meta.feature,
          features: meta.features,
          title: meta.title,
          mode: meta.mode,
          requiresGui: meta.requiresGui,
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
            requiresGui: meta.requiresGui,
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
            requiresGui: meta.requiresGui,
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
            requiresGui: meta.requiresGui,
            status: "FAIL",
            reason: err instanceof Error ? err.stack || err.message : String(err),
            durationMs: Date.now() - t0,
          });
        }
      }
    }
  } finally {
    if (liveClient) {
      await liveClient.cleanupAll({ beforeSessions: beforeLiveSessions }).catch(() => undefined);
    }
  }

  const summary = report.summarize({ requireLive: opts.requireLive });
  await writeReportFiles(summary, { jsonPath: opts.jsonPath, mdPath: opts.mdPath });
  printConsoleSummary(summary);
  process.exit(summary.ok ? 0 : 1);
}

await main();
