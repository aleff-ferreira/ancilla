import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { collectBenchmarkFailures, orderModelsByResidentGroup } from "../e2e/benchmark.mjs";
import { LOCAL_MODEL_CATALOG, SUITE_ROOT, scrubLoopbackProxyEnv } from "../e2e/lib/config.mjs";
import {
  EXPECTED_FEATURES,
  validateManifestCompleteness,
  verifyRegistryParity,
} from "../e2e/lib/contracts.mjs";

const TIER_MODULES = [
  { file: "tiers/tier1-features.test.mjs", exportName: "TIER1_TESTS" },
  { file: "tiers/tier2-boundaries.test.mjs", exportName: "TIER2_TESTS" },
  { file: "tiers/tier3-pairwise.test.mjs", exportName: "TIER3_TESTS" },
  { file: "tiers/tier4-scenarios.test.mjs", exportName: "TIER4_TESTS" },
];

describe("e2e harness manifest and contracts", () => {
  test("matrix.manifest.json defines all 20 features and exact 243-test counts", () => {
    const manifest = JSON.parse(readFileSync(join(SUITE_ROOT, "matrix.manifest.json"), "utf8"));
    const result = validateManifestCompleteness(manifest);
    assert.equal(result.ok, true, result.errors.join("; "));
    assert.equal(result.counts.features, EXPECTED_FEATURES.length);
    assert.equal(result.counts.tier1, 105);
    assert.equal(result.counts.tier2, 105);
    assert.equal(result.counts.tier3, 24);
    assert.equal(result.counts.tier4, 9);
    assert.equal(result.counts.total, 243);
    for (const f of EXPECTED_FEATURES) {
      assert.ok(result.counts.tier1ByFeature[f] >= 5, `${f} Tier 1 count < 5`);
      assert.ok(result.counts.tier2ByFeature[f] >= 5, `${f} Tier 2 count < 5`);
    }
  });

  test("validateManifestCompleteness rejects incomplete manifests", () => {
    const manifest = JSON.parse(readFileSync(join(SUITE_ROOT, "matrix.manifest.json"), "utf8"));
    const broken = {
      ...manifest,
      tests: manifest.tests.filter((t) => t.id !== "T1-F01-01"),
    };
    const res = validateManifestCompleteness(broken);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes("F01") && e.includes("Tier 1")));
  });

  test("tier test modules match matrix.manifest.json 1:1 when present on disk", async () => {
    const manifest = JSON.parse(readFileSync(join(SUITE_ROOT, "matrix.manifest.json"), "utf8"));
    const manifestIds = new Set(manifest.tests.map((t) => t.id));
    const presentModules = TIER_MODULES.filter((spec) => existsSync(join(SUITE_ROOT, spec.file)));

    const loaded = [];
    for (const spec of presentModules) {
      const mod = await import(pathToFileURL(join(SUITE_ROOT, spec.file)).href);
      const list = mod[spec.exportName] ?? mod.TESTS ?? mod.default;
      assert.ok(Array.isArray(list), `${spec.file} must export ${spec.exportName}`);
      for (const item of list) {
        assert.ok(item && typeof item.id === "string", `${spec.file} entry missing id`);
        assert.equal(typeof item.run, "function", `${item.id} missing run()`);
        assert.ok(manifestIds.has(item.id), `${item.id} in ${spec.file} missing from matrix.manifest.json`);
      }
      loaded.push(list);
    }

    if (presentModules.length === TIER_MODULES.length) {
      const parity = verifyRegistryParity(manifest, loaded);
      assert.equal(parity.ok, true, parity.errors.join("; "));
    }
  });

  test("orderModelsByResidentGroup prioritizes resident GGUF group without interleaving", () => {
    const ordered = orderModelsByResidentGroup(LOCAL_MODEL_CATALOG, ["qwen4"]);
    assert.equal(ordered[0].id, "qwen4");
    assert.equal(ordered[1].id, "unsloth/Qwen4-35B-A3B-GGUF");
    const groupsSeen = [];
    for (const m of ordered) {
      if (groupsSeen[groupsSeen.length - 1] !== m.ggufGroup) {
        assert.equal(groupsSeen.includes(m.ggufGroup), false, `GGUF group ${m.ggufGroup} interleaved`);
        groupsSeen.push(m.ggufGroup);
      }
    }
    assert.equal(ordered.length, 7);
  });

  test("scrubLoopbackProxyEnv removes proxy vars and pins loopback NO_PROXY", () => {
    const env = {
      HTTP_PROXY: "http://127.0.0.1:42865",
      HTTPS_PROXY: "http://127.0.0.1:42865",
      http_proxy: "http://127.0.0.1:42865",
      NO_PROXY: "example.internal",
    };
    scrubLoopbackProxyEnv(env);
    assert.equal(env.HTTP_PROXY, undefined);
    assert.equal(env.HTTPS_PROXY, undefined);
    assert.equal(env.http_proxy, undefined);
    assert.match(env.NO_PROXY, /127\.0\.0\.1/);
    assert.match(env.NO_PROXY, /localhost/);
    assert.match(env.NO_PROXY, /example\.internal/);
  });

  test("collectBenchmarkFailures flags failed probes, context mismatches, and postRecall failures", () => {
    assert.equal(collectBenchmarkFailures([]).length, 1);
    const passing = [
      {
        modelId: "qwen4",
        probes: {
          p1_metadata: { status: "PASS", contextMatch: true },
          p2_effortNull: { status: "PASS" },
          p2_effortNone: { status: "PASS" },
          p3_tools: { status: "PASS" },
          p4_compaction: { status: "PASS", strictContractOk: true, postRecallStatus: "PASS" },
          p5_ui: { status: "PASS" },
        },
      },
    ];
    assert.deepEqual(collectBenchmarkFailures(passing), []);

    const failing = [
      {
        modelId: "cellgemma",
        probes: {
          p1_metadata: { status: "PASS", contextMatch: false, advertisedContextTokens: 8192 },
          p4_compaction: { status: "PASS", strictContractOk: false, postRecallStatus: "FAIL", postRecallError: "Lost key" },
          p5_ui: { status: "FAIL", error: "CDP timeout" },
        },
      },
    ];
    const errs = collectBenchmarkFailures(failing);
    assert.equal(errs.length, 4);
    assert.ok(errs.some((e) => e.modelId === "cellgemma" && e.probe === "p1_metadata"));
    assert.ok(errs.some((e) => e.modelId === "cellgemma" && e.probe === "p4_compaction" && /Lost key/.test(e.reason)));
    assert.ok(errs.some((e) => e.modelId === "cellgemma" && e.probe === "p4_compaction" && /strictContractOk=false/.test(e.reason)));
    assert.ok(errs.some((e) => e.modelId === "cellgemma" && e.probe === "p5_ui"));
  });
});
