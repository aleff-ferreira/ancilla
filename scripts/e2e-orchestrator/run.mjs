#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  FIXTURE_WORKSPACE_DIR,
  LIVE_SERVER_URL,
  REPO_ROOT,
  SUITE_ROOT,
  createCleanLoopbackEnv,
  loadLiveAuthToken,
  matchesTrackFilter,
  parseRunnerArgs,
  resolveEntryTrack,
  runWithCleanupScope,
  scrubLoopbackProxyEnv,
} from "./lib/config.mjs";
import {
  assertHardwareDtoShape,
  assertValidRunView,
  validateManifestCompleteness,
  verifyRegistryParity,
} from "./lib/contracts.mjs";
import { registerMockCluster, startMockFleet } from "./lib/mock-fleet.mjs";
import {
  GateTestError,
  SkipTestError,
  createReportCollector,
  printConsoleSummary,
  writeReportFiles,
} from "./lib/report.mjs";
import { probeLiveReadOnly, spawnIsolatedServer } from "./lib/server-harness.mjs";

export { GateTestError, SkipTestError };

scrubLoopbackProxyEnv(process.env);

const SMOKE_TIMEOUT_MS = 35_000;

const majorNode = Number(process.versions.node.split(".")[0]);
if (!Number.isFinite(majorNode) || majorNode < 22) {
  console.error(`ancilla scripts/e2e-orchestrator requires Node.js >= 22 (current: ${process.versions.node})`);
  process.exit(1);
}

const HELP_TEXT = `Usage: node scripts/e2e-orchestrator/run.mjs [options]

Options:
  --mode <smoke|mock|live|all>        Execution mode (default: mock)
  --track <all|placement|collective>  Track filter (default: all)
  --tier <1|2|3|4|all>                Tier filter (default: all)
  --feature <F3..F19>                 Filter tests by feature ID
  --id <test-id>                      Filter to a single test ID (e.g. T1-F3-01)
  --target <url>                      Live server URL for --mode live (default: ${LIVE_SERVER_URL})
  --token <token>                     Bearer token override for --mode live
  --require-live                      Fail if live probes skip or gate
  --list                              Validate manifest/registry parity and list matching tests
  --json <path>                       Write JSON report file
  --md <path>                         Write Markdown report file
  --help                              Show help
`;

const TIER_FILES = [
  { tier: 1, track: "placement", file: "tiers/tier1-features.test.mjs", exportNames: ["TIER1_TESTS"], optional: false },
  { tier: 2, track: "placement", file: "tiers/tier2-boundaries.test.mjs", exportNames: ["TIER2_TESTS"], optional: false },
  { tier: 3, track: "placement", file: "tiers/tier3-pairwise.test.mjs", exportNames: ["TIER3_TESTS"], optional: false },
  { tier: 4, track: "placement", file: "tiers/tier4-workloads.test.mjs", exportNames: ["TIER4_TESTS"], optional: false },
  { tier: 1, track: "collective", file: "tiers/tier1-collective.test.mjs", exportNames: ["TIER1_COLLECTIVE_TESTS", "TIER1_TESTS"], optional: true },
  { tier: 2, track: "collective", file: "tiers/tier2-collective.test.mjs", exportNames: ["TIER2_COLLECTIVE_TESTS", "TIER2_TESTS"], optional: true },
  { tier: 3, track: "collective", file: "tiers/tier3-collective.test.mjs", exportNames: ["TIER3_COLLECTIVE_TESTS", "TIER3_TESTS"], optional: true },
  { tier: 4, track: "collective", file: "tiers/tier4-collective.test.mjs", exportNames: ["TIER4_COLLECTIVE_TESTS", "TIER4_TESTS"], optional: true },
];

function collectMjsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectMjsFiles(abs));
    else if (entry.name.endsWith(".mjs")) out.push(abs);
  }
  return out;
}

async function loadTierRegistries() {
  const missing = [];
  const optionalMissing = [];
  const registries = [];
  const loadedTiers = new Set();
  const loadedCollectiveTiers = new Set();
  for (const spec of TIER_FILES) {
    const absPath = join(SUITE_ROOT, spec.file);
    if (!existsSync(absPath)) {
      if (spec.optional) optionalMissing.push(spec);
      else missing.push(spec);
      continue;
    }
    const mod = await import(new URL(spec.file, `file://${SUITE_ROOT}/`).href);
    const list = spec.exportNames.map((n) => mod[n]).find(Array.isArray) ?? mod.TESTS ?? mod.default;
    if (!Array.isArray(list)) {
      throw new Error(`Tier module ${spec.file} must export one of [${spec.exportNames.join(", ")}] (array of { id, run })`);
    }
    registries.push(list);
    loadedTiers.add(spec.tier);
    if (spec.track === "collective") {
      loadedCollectiveTiers.add(spec.tier);
    }
  }
  return { missing, optionalMissing, registries, loadedTiers, loadedCollectiveTiers };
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

function matchesMode(meta, mode) {
  if (mode === "all") return true;
  if (mode === "mock") return meta.mode === "mock" || meta.mode === "hybrid";
  if (mode === "live") return meta.mode === "live" || meta.mode === "hybrid";
  return false;
}

async function runSmokeSuite(manifest, registries, missingTiers, hasCollectiveTier34, report) {
  const smokeTests = [
    {
      id: "SMOKE-01",
      feature: "F3",
      title: "Manifest completeness, 1:1 registry parity, node --check, and fixture workspace tests",
      run: async () => {
        const mCheck = validateManifestCompleteness(manifest, {
          requireAllTiers: missingTiers.length === 0,
          requireCollectiveTiers34: hasCollectiveTier34,
        });
        assert.equal(mCheck.ok, true, `Manifest invalid: ${mCheck.errors.join("; ")}`);
        const pCheck = verifyRegistryParity(manifest, registries);
        assert.equal(pCheck.ok, true, `Parity invalid: ${pCheck.errors.join("; ")}`);

        const mjsFiles = collectMjsFiles(SUITE_ROOT);
        for (const f of mjsFiles) {
          execFileSync(process.execPath, ["--check", f], { stdio: "pipe" });
        }
        execFileSync(process.execPath, ["--test", join(FIXTURE_WORKSPACE_DIR, "test", "math.test.mjs")], {
          cwd: FIXTURE_WORKSPACE_DIR,
          stdio: "pipe",
        });
        return { mjsChecked: mjsFiles.length, manifestTests: manifest.tests.length };
      },
    },
    {
      id: "SMOKE-02",
      feature: "F5",
      title: "Mock fleet lifecycle, fake nvidia-smi state mutation, and fault-injection controls",
      run: async () => {
        const fleet = await startMockFleet();
        try {
          const baseGpus = fleet.nvidiaSmi.getGpuState();
          assert.equal(baseGpus.length, 2);
          assert.equal(baseGpus[0].memoryTotalMiB, 24564);

          fleet.setGpuState([
            { ...baseGpus[0], memoryUsedMiB: 23800, temperatureC: 86 },
            baseGpus[1],
          ]);
          const nvOut = execFileSync(join(fleet.fakeBinDir, "nvidia-smi"), [], { encoding: "utf8" });
          assert.ok(nvOut.includes("23800, 24564") && nvOut.includes("86"));

          const mResp = await fetch(`${fleet.calderonMock.openaiBaseUrl}/models`);
          assert.equal(mResp.status, 200);
          const mJson = await mResp.json();
          assert.ok(mJson.data.some((m) => m.id === "qwen4"));

          const meshResp = await fetch(fleet.laptopMock.meshInfoUrl);
          assert.equal(meshResp.status, 200);
          const meshJson = await meshResp.json();
          assert.equal(meshJson.hostname, "R15A22E08");

          fleet.laptopMock.setStale(120_000);
          const staleResp = await fetch(fleet.laptopMock.meshInfoUrl);
          const staleJson = await staleResp.json();
          assert.ok(Date.now() - staleJson.updatedAt >= 119_000);

          fleet.laptopMock.goOffline();
          await assert.rejects(() => fetch(fleet.laptopMock.meshInfoUrl));
          fleet.laptopMock.goOnline();
          const backResp = await fetch(fleet.laptopMock.meshInfoUrl);
          assert.equal(backResp.status, 200);

          fleet.calderonMock.enqueueStatus(409, "slot busy");
          const errResp = await fetch(`${fleet.calderonMock.openaiBaseUrl}/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "qwen4", messages: [{ role: "user", content: "hi" }] }),
          });
          assert.equal(errResp.status, 409);

          return { nvidiaSmiCalls: fleet.nvidiaSmi.getInvocationCount() };
        } finally {
          await fleet.close();
        }
      },
    },
    {
      id: "SMOKE-03",
      feature: "F6",
      title: "Isolated cli.js boot, fake nvidia-smi hardware detection, mock cluster registration & blueprint",
      run: async () => {
        const fleet = await startMockFleet();
        const srv = await spawnIsolatedServer({ fakeBinDir: fleet.fakeBinDir });
        try {
          const health = await srv.client.getHealth();
          assert.equal(health.ok, true);

          const rt = await srv.client.getLocalRuntime({ refresh: true });
          assert.equal(rt.hardware.gpus.length, 2);
          assert.equal(rt.hardware.gpus[0].memoryTotalMiB, 24564);

          const cluster = await registerMockCluster(srv.client, fleet);
          assertHardwareDtoShape(cluster.catalog.hardware, { requireF6Fields: false, minGpus: 2 });
          const modelIds = cluster.catalog.models.map((m) => m.modelId);
          assert.ok(modelIds.includes("muse-wonder-full-1.0"));
          assert.ok(modelIds.includes("qwen4"));
          assert.ok(modelIds.includes("cellgemma"));

          const bp = await srv.client.compileBlueprint({
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "read-only" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            hasWorkspace: true,
          });
          assert.equal(bp.blueprint.executors.length, 2);
          return { port: srv.port, modelsDiscovered: modelIds.length };
        } finally {
          await srv.close();
          await fleet.close();
        }
      },
    },
    {
      id: "SMOKE-04",
      feature: "F9",
      title: "Baseline-compatible multi-wave orchestrator run over HTTP + /api/events SSE + JSON events + usage",
      run: async () => {
        const fleet = await startMockFleet();
        const srv = await spawnIsolatedServer({ fakeBinDir: fleet.fakeBinDir });
        const sse = await srv.client.openEventsSse();
        try {
          const cluster = await registerMockCluster(srv.client, fleet);
          await srv.client.createProject({ cwd: srv.workspaceDir });
          const session = await srv.client.createSession({
            cwd: srv.workspaceDir,
            providerId: "api",
            accountId: cluster.accounts.lead.id,
            modelId: "muse-wonder-full-1.0",
          });
          const sessionId = session.sessionId || session.id;

          const started = await srv.client.startRun({
            commandId: "smoke-04-run",
            sessionId,
            prompt: "Run baseline multi-wave orchestrator check across Calderon and R15A22E08 mocks.",
            config: {
              orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
              executors: [
                { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "read-only" },
                { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "cellgemma", executionMode: "pure-inference" },
              ],
              verificationPolicy: "off",
              workspaceAccess: "read-only",
            },
          });
          const runId = started.run.runId;
          const { run, elapsedMs } = await srv.client.waitForRunTerminal(runId, { timeoutMs: 25_000 });
          assertValidRunView(run, { expectTerminal: true });
          assert.equal(run.status, "completed", `Smoke run failed: ${run.failure}`);

          await sse.waitUntil(
            () => sse.orchestratorRunEvents.some((e) => e.run?.runId === runId && e.run?.status === "completed"),
            5_000,
            "SSE terminal orchestrator-run frame",
          );

          const evData = await srv.client.getRunEvents(runId);
          assert.ok(Array.isArray(evData.events) && evData.events.length >= 2);
          const usage = await srv.client.getUsage({ days: 1 });
          assert.ok(Array.isArray(usage.buckets) && usage.buckets.length >= 1);
          assert.ok(fleet.leadMock.planCalls >= 2);
          assert.ok(fleet.leadMock.synthesizeCalls >= 1);

          return {
            elapsedMs,
            leadPlanCalls: fleet.leadMock.planCalls,
            leadSynthCalls: fleet.leadMock.synthesizeCalls,
            calderonCalls: fleet.calderonMock.requests.length,
            laptopCalls: fleet.laptopMock.requests.length,
          };
        } finally {
          await sse.close();
          await srv.close();
          await fleet.close();
        }
      },
    },
    {
      id: "SMOKE-05",
      feature: "F19",
      title: "E2E suite source hygiene (no invisible Unicode / NUL redirections) and harness self-tests",
      run: async () => {
        const invisibleRanges = [
          [0x00ad, 0x00ad],
          [0x200b, 0x200f],
          [0x202a, 0x202e],
          [0x2060, 0x2064],
          [0x2066, 0x2069],
          [0xfeff, 0xfeff],
        ];
        const hex = (code) => `\\u{${code.toString(16)}}`;
        const invisibleRe = new RegExp(
          `[${invisibleRanges.map(([from, to]) => (from === to ? hex(from) : `${hex(from)}-${hex(to)}`)).join("")}]`,
          "u",
        );
        const nulRedirRe = new RegExp("(?:^|[\\s&|;])(?:1|2|&)?>>?\\s*n" + "ul\\b", "i");
        const reservedNameRe = /^(nul|con|prn|aux|com[1-9]|lpt[1-9])(\..*)?$/i;

        const collectSuiteFiles = (dir) => {
          const out = [];
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            assert.equal(
              reservedNameRe.test(entry.name),
              false,
              `Windows-reserved filename in E2E suite: ${join(dir, entry.name)}`,
            );
            const abs = join(dir, entry.name);
            if (entry.isDirectory()) out.push(...collectSuiteFiles(abs));
            else if (/\.(mjs|js|json|sh|ps1)$/i.test(entry.name)) out.push(abs);
          }
          return out;
        };

        const checkedFiles = collectSuiteFiles(SUITE_ROOT);
        const invisibleOffenders = [];
        const nulOffenders = [];
        for (const file of checkedFiles) {
          const text = readFileSync(file, "utf8");
          if (invisibleRe.test(text)) invisibleOffenders.push(file);
          if (nulRedirRe.test(text)) nulOffenders.push(file);
        }
        assert.deepEqual(invisibleOffenders, [], `Invisible Unicode found: ${invisibleOffenders.join(", ")}`);
        assert.deepEqual(nulOffenders, [], `Windows NUL redirection found: ${nulOffenders.join(", ")}`);

        const harnessTestPath = join(SUITE_ROOT, "test", "e2e-harness.test.mjs");
        assert.ok(existsSync(harnessTestPath), `Missing harness self-test file: ${harnessTestPath}`);
        execFileSync(process.execPath, ["--test", harnessTestPath], {
          cwd: REPO_ROOT,
          env: createCleanLoopbackEnv(),
          stdio: "pipe",
        });

        return { checkedFiles: checkedFiles.length, harnessSelfTest: "passed" };
      },
    },
  ];

  for (const t of smokeTests) {
    const t0 = Date.now();
    try {
      const details = await runWithCleanupScope(({ onCleanup }) =>
        withTimeout(Promise.resolve(t.run({ onCleanup })), SMOKE_TIMEOUT_MS, t.id),
      );
      report.record({
        id: t.id,
        tier: 1,
        feature: t.feature,
        features: [t.feature],
        title: t.title,
        mode: "smoke",
        status: "PASS",
        durationMs: Date.now() - t0,
        details: details || null,
      });
    } catch (err) {
      report.record({
        id: t.id,
        tier: 1,
        feature: t.feature,
        features: [t.feature],
        title: t.title,
        mode: "smoke",
        status: "FAIL",
        reason: err instanceof Error ? err.stack || err.message : String(err),
        durationMs: Date.now() - t0,
      });
    }
  }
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
  const { missing, registries, loadedTiers, loadedCollectiveTiers } = await loadTierRegistries();
  const hasCollectiveTier34 = loadedCollectiveTiers.has(3) && loadedCollectiveTiers.has(4);

  const manifestCheck = validateManifestCompleteness(manifest, {
    requireAllTiers: missing.length === 0,
    requireCollectiveTiers34: hasCollectiveTier34,
  });
  if (!manifestCheck.ok) {
    console.error(`Manifest validation failed:\n  - ${manifestCheck.errors.join("\n  - ")}`);
    process.exit(1);
  }

  const parity = verifyRegistryParity(manifest, registries);
  if (!parity.ok) {
    console.error(`Registry parity check failed:\n  - ${parity.errors.join("\n  - ")}`);
    process.exit(1);
  }

  const selected = manifest.tests.filter((t) => {
    if (!matchesTrackFilter(t, opts.track)) return false;
    if (opts.tier !== "all" && String(t.tier) !== opts.tier) return false;
    if (opts.feature && t.feature !== opts.feature && !(t.features || []).includes(opts.feature)) return false;
    if (opts.id && t.id !== opts.id) return false;
    if (!matchesMode(t, opts.mode)) return false;
    return true;
  });

  if (opts.list) {
    const pCounts = manifestCheck.counts.byTrack?.placement;
    const cCounts = manifestCheck.counts.byTrack?.collective;
    console.log(
      `Manifest valid: ${manifestCheck.counts.total} total tests (T1=${manifestCheck.counts.tier1}, T2=${manifestCheck.counts.tier2}, T3=${manifestCheck.counts.tier3}, T4=${manifestCheck.counts.tier4}; placement=${pCounts?.total ?? manifestCheck.counts.total}, collective=${cCounts?.total ?? 0})`,
    );
    console.log(
      `Matching filter (mode=${opts.mode}, track=${opts.track}, tier=${opts.tier}${opts.feature ? `, feature=${opts.feature}` : ""}): ${selected.length} tests`,
    );
    for (const t of selected) {
      console.log(
        `  ${t.id} [T${t.tier} ${resolveEntryTrack(t)} ${t.feature} ${t.mode}${t.requiresLiveModel ? "+liveModel" : ""}] ${t.title}`,
      );
    }
    if (missing.length > 0) {
      console.log(`Note: tier file(s) pending Part 2: ${missing.map((m) => m.file).join(", ")}`);
    }
    process.exit(0);
  }

  const report = createReportCollector({
    mode: opts.mode,
    track: opts.track,
    tier: opts.tier,
    feature: opts.feature,
    id: opts.id,
    target: opts.target,
    nodeVersion: process.versions.node,
  });

  if (opts.mode === "smoke") {
    await runSmokeSuite(manifest, registries, missing, hasCollectiveTier34, report);
  } else {
    if ((opts.mode === "mock" || opts.mode === "all") && opts.tier === "all" && missing.length > 0) {
      console.error(
        `Cannot run --mode ${opts.mode} --tier all until missing tier files exist: ${missing.map((m) => m.file).join(", ")}`,
      );
      process.exit(1);
    }
    for (const meta of selected) {
      if (!loadedTiers.has(meta.tier)) {
        console.error(`Missing tier implementation file for Tier ${meta.tier} (${meta.id})`);
        process.exit(1);
      }
    }

    const ctx = {
      mode: opts.mode,
      track: opts.track,
      targetUrl: opts.target,
      token: opts.token ?? loadLiveAuthToken(),
      requireLive: opts.requireLive,
      repoRoot: REPO_ROOT,
      suiteRoot: SUITE_ROOT,
      fixturesDir: join(SUITE_ROOT, "fixtures"),
      skip(reason) {
        throw new SkipTestError(reason);
      },
      gate(reason) {
        throw new GateTestError(reason);
      },
    };

    for (const meta of selected) {
      const impl = parity.registry.get(meta.id);
      if (!impl) {
        console.error(`Missing test implementation for ${meta.id}`);
        process.exit(1);
      }
      let metricRecorded = false;
      const t0 = Date.now();
      try {
        const res = await runWithCleanupScope(({ onCleanup }) => {
          const testCtx = {
            ...ctx,
            testId: meta.id,
            onCleanup,
            recordMetric(metricEntry) {
              if (metricEntry && typeof metricEntry === "object") {
                metricRecorded = true;
                report.recordBenchmark({
                  id: meta.id,
                  title: meta.title,
                  ...metricEntry,
                });
              }
            },
          };
          return withTimeout(Promise.resolve(impl.run(testCtx)), meta.timeoutMs, meta.id);
        });
        const safeDetails =
          metricRecorded && res && typeof res === "object" && "benchmark" in res
            ? { ...res, benchmark: undefined }
            : res && typeof res === "object"
              ? res
              : null;
        report.record({
          id: meta.id,
          tier: meta.tier,
          feature: meta.feature,
          features: meta.features,
          title: meta.title,
          mode: meta.mode,
          status: "PASS",
          durationMs: Date.now() - t0,
          details: safeDetails,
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

    const runLiveReadOnly =
      (opts.mode === "live" || opts.mode === "all") &&
      !opts.id &&
      (opts.tier === "all" || opts.tier === "1") &&
      (!opts.feature || opts.feature === "F6" || opts.feature === "F7") &&
      (opts.track === "all" || opts.track === "placement");

    if (runLiveReadOnly) {
      const t0 = Date.now();
      try {
        const liveSnap = await probeLiveReadOnly({ targetUrl: opts.target, token: opts.token });
        report.record({
          id: "LIVE-READONLY-01",
          tier: 1,
          feature: "F6",
          features: ["F6", "F7"],
          title: "Read-only live server health, fleet, catalog, and local-runtime probe",
          mode: "live",
          status: "PASS",
          durationMs: Date.now() - t0,
          details: {
            targetUrl: liveSnap.targetUrl,
            gpuCount: liveSnap.models?.hardware?.gpuCount ?? null,
            fleetOk: liveSnap.fleet?.ok ?? null,
            fleetDurationMs: liveSnap.fleetDurationMs ?? null,
          },
        });
      } catch (err) {
        const isGate = err instanceof GateTestError;
        report.record({
          id: "LIVE-READONLY-01",
          tier: 1,
          feature: "F6",
          features: ["F6", "F7"],
          title: "Read-only live server health, fleet, catalog, and local-runtime probe",
          mode: "live",
          status: isGate ? "GATED_UNVERIFIED" : "FAIL",
          reason: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - t0,
        });
      }
    }
  }

  const summary = report.summarize({ requireLive: opts.requireLive });
  await writeReportFiles(summary, { jsonPath: opts.jsonPath, mdPath: opts.mdPath });
  printConsoleSummary(summary);
  process.exit(summary.ok ? 0 : 1);
}

await main();
