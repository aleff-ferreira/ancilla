import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  MACHINE_FEATURES,
  SUITE_ROOT,
  createCleanLoopbackEnv,
  parseRunnerArgs,
  scrubLoopbackProxyEnv,
} from "../e2e/machine-control/lib/config.mjs";
import {
  EXPECTED_FEATURES,
  VALID_ENTRY_MODES,
  validateManifestCompleteness,
  verifyRegistryParity,
} from "../e2e/machine-control/lib/contracts.mjs";
import { createReportCollector } from "../e2e/machine-control/lib/report.mjs";

const TIER_MODULES = [
  { tier: 1, file: "tiers/tier1-features.test.mjs", exportName: "TIER1_TESTS", expectedCount: 54 },
  { tier: 2, file: "tiers/tier2-boundaries.test.mjs", exportName: "TIER2_TESTS", expectedCount: 54 },
  { tier: 3, file: "tiers/tier3-pairwise.test.mjs", exportName: "TIER3_TESTS", expectedCount: 16 },
  { tier: 4, file: "tiers/tier4-scenarios.test.mjs", exportName: "TIER4_TESTS", expectedCount: 10 },
];

function loadManifest() {
  return JSON.parse(readFileSync(join(SUITE_ROOT, "matrix.manifest.json"), "utf8"));
}

async function loadAllTierModules() {
  const loaded = [];
  for (const spec of TIER_MODULES) {
    const fullPath = join(SUITE_ROOT, spec.file);
    assert.equal(existsSync(fullPath), true, `Missing tier module ${spec.file}`);
    const mod = await import(pathToFileURL(fullPath).href);
    const list = mod[spec.exportName];
    assert.ok(Array.isArray(list), `${spec.file} must export ${spec.exportName}`);
    loaded.push({ spec, list });
  }
  return loaded;
}

describe("e2e machine-control manifest, parity, and CLI contracts", () => {
  test("matrix.manifest.json defines all 10 features, thresholds, modes, and exact 134-test counts", () => {
    const manifest = loadManifest();
    assert.equal(manifest.version, 1);
    assert.equal(manifest.project, "ancilla-machine-control-e2e");
    assert.deepEqual(manifest.thresholds, {
      tier1PerFeature: 5,
      tier2PerFeature: 5,
      tier3Min: 16,
      tier4Min: 10,
    });
    assert.deepEqual(MACHINE_FEATURES, EXPECTED_FEATURES);

    const result = validateManifestCompleteness(manifest, { expectedTotal: 134 });
    assert.equal(result.ok, true, result.errors.join("; "));
    assert.equal(result.counts.features, EXPECTED_FEATURES.length);
    assert.equal(result.counts.tier1, 54);
    assert.equal(result.counts.tier2, 54);
    assert.equal(result.counts.tier3, 16);
    assert.equal(result.counts.tier4, 10);
    assert.equal(result.counts.total, 134);
    assert.equal(result.counts.guiCount, 79);
    assert.equal(result.counts.liveModelCount, 0);

    for (const f of EXPECTED_FEATURES) {
      assert.ok(result.counts.tier1ByFeature[f] >= 5, `${f} Tier 1 count < 5`);
      assert.ok(result.counts.tier2ByFeature[f] >= 5, `${f} Tier 2 count < 5`);
    }

    const modeCounts = { gui: 0, mock: 0, live: 0, hybrid: 0 };
    for (const entry of manifest.tests) {
      assert.equal(VALID_ENTRY_MODES.includes(entry.mode), true, `${entry.id} has invalid mode ${entry.mode}`);
      assert.equal(
        entry.requiresGui,
        entry.mode === "gui",
        `${entry.id} requiresGui (${entry.requiresGui}) must equal (mode === "gui")`,
      );
      modeCounts[entry.mode] += 1;
    }
    assert.deepEqual(modeCounts, { gui: 79, mock: 54, live: 1, hybrid: 0 });
  });

  test("validateManifestCompleteness rejects incomplete or malformed manifests", () => {
    const manifest = loadManifest();

    const missingOne = {
      ...manifest,
      tests: manifest.tests.filter((t) => t.id !== "T1-F01-01"),
    };
    const missingRes = validateManifestCompleteness(missingOne, { expectedTotal: 134 });
    assert.equal(missingRes.ok, false);
    assert.ok(missingRes.errors.some((e) => e.includes("F01") && e.includes("Tier 1")));

    const duplicateId = {
      ...manifest,
      tests: [...manifest.tests, { ...manifest.tests[0] }],
    };
    const dupRes = validateManifestCompleteness(duplicateId, { expectedTotal: null });
    assert.equal(dupRes.ok, false);
    assert.ok(dupRes.errors.some((e) => /duplicate manifest test id/i.test(e)));

    const shallowCrossFeature = {
      ...manifest,
      tests: manifest.tests.map((t) =>
        t.id === "T3-P01" || t.id === "T4-S01" ? { ...t, features: [t.feature] } : t,
      ),
    };
    const shallowRes = validateManifestCompleteness(shallowCrossFeature, { expectedTotal: 134 });
    assert.equal(shallowRes.ok, false);
    assert.ok(shallowRes.errors.some((e) => e.includes("T3-P01") && e.includes("at least 2")));
    assert.ok(shallowRes.errors.some((e) => e.includes("T4-S01") && e.includes("at least 2")));

    const missingPrimaryInList = {
      ...manifest,
      tests: manifest.tests.map((t) =>
        t.id === "T1-F01-01" ? { ...t, features: ["F02"] } : t,
      ),
    };
    const primaryRes = validateManifestCompleteness(missingPrimaryInList, { expectedTotal: 134 });
    assert.equal(primaryRes.ok, false);
    assert.ok(primaryRes.errors.some((e) => e.includes("T1-F01-01") && e.includes("primary feature")));

    const badModeAndTier = {
      ...manifest,
      tests: manifest.tests.map((t) =>
        t.id === "T1-F01-01" ? { ...t, mode: "invalid_mode", tier: 9 } : t,
      ),
    };
    const badModeTierRes = validateManifestCompleteness(badModeAndTier, { expectedTotal: 134 });
    assert.equal(badModeTierRes.ok, false);
    assert.ok(badModeTierRes.errors.some((e) => e.includes("invalid mode")));
    assert.ok(badModeTierRes.errors.some((e) => e.includes("invalid tier")));
  });

  test("tier test modules match matrix.manifest.json 1:1 per tier and globally", async () => {
    const manifest = loadManifest();
    const manifestById = new Map(manifest.tests.map((t) => [t.id, t]));
    const loadedModules = await loadAllTierModules();
    const registries = [];

    for (const { spec, list } of loadedModules) {
      assert.equal(list.length, spec.expectedCount, `${spec.file} length mismatch`);
      for (const item of list) {
        assert.ok(item && typeof item.id === "string" && item.id.trim().length > 0, `${spec.file} entry missing id`);
        assert.equal(typeof item.run, "function", `${item.id} missing run()`);
        const meta = manifestById.get(item.id);
        assert.ok(meta, `${item.id} in ${spec.file} missing from matrix.manifest.json`);
        assert.equal(meta.tier, spec.tier, `${item.id} belongs to tier ${meta.tier}, found in ${spec.file}`);
      }
      registries.push(list);
    }

    const parity = verifyRegistryParity(manifest, registries, { allowMissingTiers: false });
    assert.equal(parity.ok, true, parity.errors.join("; "));
    assert.equal(parity.registry.size, 134);
  });

  test("verifyRegistryParity rejects missing, extra, duplicate, and invalid entries", async () => {
    const manifest = loadManifest();
    const loadedModules = await loadAllTierModules();
    const baseLists = loadedModules.map(({ list }) => [...list]);

    const missingImpl = baseLists.map((list, idx) => (idx === 0 ? list.slice(1) : list));
    const missingRes = verifyRegistryParity(manifest, missingImpl, { allowMissingTiers: false });
    assert.equal(missingRes.ok, false);
    assert.ok(missingRes.errors.some((e) => e.includes("no implementation")));

    const extraImpl = [...baseLists, [{ id: "T1-EXTRA-999", run: async () => {} }]];
    const extraRes = verifyRegistryParity(manifest, extraImpl, { allowMissingTiers: false });
    assert.equal(extraRes.ok, false);
    assert.ok(extraRes.errors.some((e) => e.includes("T1-EXTRA-999") && e.includes("missing from matrix.manifest.json")));

    const dupImpl = [...baseLists, [baseLists[0][0]]];
    const dupRes = verifyRegistryParity(manifest, dupImpl, { allowMissingTiers: false });
    assert.equal(dupRes.ok, false);
    assert.ok(dupRes.errors.some((e) => /Duplicate test implementation id/i.test(e)));

    const badEntryImpl = [...baseLists, [{ id: "T1-NO-RUN" }]];
    const badEntryRes = verifyRegistryParity(manifest, badEntryImpl, { allowMissingTiers: false });
    assert.equal(badEntryRes.ok, false);
    assert.ok(badEntryRes.errors.some((e) => /Invalid test registration entry/i.test(e)));
  });

  test("scrubLoopbackProxyEnv, parseRunnerArgs, and createReportCollector enforce hygiene and gating", () => {
    const env = {
      HTTP_PROXY: "http://127.0.0.1:42865",
      HTTPS_PROXY: "http://127.0.0.1:42865",
      http_proxy: "http://127.0.0.1:42865",
      https_proxy: "http://127.0.0.1:42865",
      ALL_PROXY: "socks5://127.0.0.1:42865",
      all_proxy: "socks5://127.0.0.1:42865",
      NO_PROXY: "example.internal",
    };
    scrubLoopbackProxyEnv(env);
    assert.equal(env.HTTP_PROXY, undefined);
    assert.equal(env.HTTPS_PROXY, undefined);
    assert.equal(env.http_proxy, undefined);
    assert.equal(env.https_proxy, undefined);
    assert.equal(env.ALL_PROXY, undefined);
    assert.equal(env.all_proxy, undefined);
    for (const host of ["127.0.0.1", "127.0.0.2", "localhost", "::1", "example.internal"]) {
      assert.ok(env.NO_PROXY.includes(host), `NO_PROXY missing ${host}`);
      assert.ok(env.no_proxy.includes(host), `no_proxy missing ${host}`);
    }

    const parsed = parseRunnerArgs([
      "--mode",
      "gui",
      "--tier",
      "3",
      "--feature",
      "f1",
      "--strict-parity",
      "--require-live",
      "--list",
    ]);
    assert.equal(parsed.mode, "gui");
    assert.equal(parsed.tier, "3");
    assert.equal(parsed.feature, "F01");
    assert.equal(parsed.strictParity, true);
    assert.equal(parsed.requireLive, true);
    assert.equal(parsed.list, true);

    assert.throws(() => parseRunnerArgs(["--mode", "bad"]), /Invalid --mode/);
    assert.throws(() => parseRunnerArgs(["--tier", "9"]), /Invalid --tier/);
    assert.throws(() => parseRunnerArgs(["--feature", "F99"]), /Invalid --feature/);
    assert.throws(() => parseRunnerArgs(["--bogus-flag"]), /Unknown CLI argument/);

    const passCollector = createReportCollector({
      token: "secret-abc",
      apiKey: "secret-key",
      nested: { authorization: "Bearer secret", safeField: "kept" },
      mode: "mock",
    });
    passCollector.record({ id: "T1-F01-01", tier: 1, feature: "F01", mode: "mock", status: "PASS", durationMs: 5 });
    const passSummary = passCollector.summarize({ requireLive: true });
    assert.equal(passSummary.ok, true);
    assert.equal(passSummary.meta.token, undefined);
    assert.equal(passSummary.meta.apiKey, undefined);
    assert.equal(passSummary.meta.nested.authorization, undefined);
    assert.equal(passSummary.meta.nested.safeField, "kept");
    assert.equal(passSummary.meta.mode, "mock");

    const skipCollector = createReportCollector({ mode: "live" });
    skipCollector.record({ id: "T1-F10-06", tier: 1, feature: "F10", mode: "live", status: "SKIP", reason: "no token" });
    assert.equal(skipCollector.summarize({ requireLive: false }).ok, true);
    assert.equal(skipCollector.summarize({ requireLive: true }).ok, false);

    const gatedCollector = createReportCollector({ mode: "gui" });
    gatedCollector.record({ id: "T1-F01-01", tier: 1, feature: "F01", mode: "gui", status: "GATED_UNVERIFIED", reason: "no xvfb" });
    assert.equal(gatedCollector.summarize({ requireLive: false }).ok, true);
    assert.equal(gatedCollector.summarize({ requireLive: true }).ok, false);
  });

  test("run.mjs CLI supports --help, --list --strict-parity --mode all, and rejects unknown --id", () => {
    const runPath = join(SUITE_ROOT, "run.mjs");
    const env = createCleanLoopbackEnv();

    const helpOut = execFileSync(process.execPath, [runPath, "--help"], { encoding: "utf8", env });
    assert.match(helpOut, /--strict-parity/);
    assert.match(helpOut, /--require-live/);
    assert.match(helpOut, /--list/);

    const listOut = execFileSync(
      process.execPath,
      [runPath, "--list", "--strict-parity", "--mode", "all"],
      { encoding: "utf8", env },
    );
    assert.match(listOut, /Manifest valid: 134 total tests \(T1=54, T2=54, T3=16, T4=10\)/);
    assert.match(listOut, /Matching filter \(mode=all, tier=all\): 134 tests/);
    assert.ok(listOut.includes("T1-F01-01"));
    assert.ok(listOut.includes("T2-F10-06"));
    assert.ok(listOut.includes("T3-P16"));
    assert.ok(listOut.includes("T4-S10"));

    assert.throws(
      () => execFileSync(process.execPath, [runPath, "--id", "UNKNOWN-ID"], { encoding: "utf8", env, stdio: "pipe" }),
      (err) => typeof err?.status === "number" && err.status !== 0,
    );
  });
});
