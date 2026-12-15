import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  COLLECTIVE_FEATURES,
  ORCH_FEATURES,
  PLACEMENT_FEATURES,
  VALID_TRACKS,
  getFeaturesForTrack,
  matchesTrackFilter,
  normalizeFeatureFlag,
  parseRunnerArgs,
  resolveEntryTrack,
  scrubLoopbackProxyEnv,
} from "../lib/config.mjs";
import {
  assertAntiFragmentationSynthesis,
  assertBudgetLedgerThreeAxis,
  assertFleetSnapshotBounded,
  assertStructuredClaimsPresent,
  assertUnsharedEvidencePreserved,
  assertWave1Blinded,
  parseSseFrames,
  validateManifestCompleteness,
  verifyRegistryParity,
} from "../lib/contracts.mjs";
import {
  buildCorrelatedMajorityTrap,
  buildHeaderlessSpecialistOutputs,
  buildHiddenProfileScenario,
  buildMiddleBandArtifact,
  createHarborBugfixWorkspace,
  verifyMiddleBandPlacement,
} from "../lib/fixtures.mjs";
import {
  DEGRADED_SINGLE_GPU_24GB,
  OVERSIZED_MODEL_PRESETS,
  SINGLE_RTX4090_VRAM_MIB,
  THERMAL_79C_GPUS,
  THERMAL_80C_GPUS,
  THERMAL_86C_GPUS,
  inferWaveHint,
  makeOversizedModelSpec,
  startMockFleet,
} from "../lib/mock-fleet.mjs";

scrubLoopbackProxyEnv(process.env);

describe("config.mjs track parsing, feature sets, and proxy scrub", () => {
  it("exposes exact placement, collective, and combined feature sets", () => {
    assert.deepEqual(VALID_TRACKS, ["all", "placement", "collective"]);
    assert.equal(PLACEMENT_FEATURES.length, 9);
    assert.equal(COLLECTIVE_FEATURES.length, 8);
    assert.equal(ORCH_FEATURES.length, 17);
    assert.deepEqual(getFeaturesForTrack("placement"), PLACEMENT_FEATURES);
    assert.deepEqual(getFeaturesForTrack("collective"), COLLECTIVE_FEATURES);
    assert.deepEqual(getFeaturesForTrack("all"), ORCH_FEATURES);
    assert.throws(() => getFeaturesForTrack("bogus"), /Invalid --track/);
  });

  it("parses --track flag with default all and rejects invalid values", () => {
    const def = parseRunnerArgs([], {});
    assert.equal(def.track, "all");
    assert.equal(parseRunnerArgs(["--track", "placement"], {}).track, "placement");
    assert.equal(parseRunnerArgs(["--track=collective"], {}).track, "collective");
    assert.throws(() => parseRunnerArgs(["--track", "invalid-track"], {}), /Invalid --track/);
  });

  it("normalizes feature flags and resolves track membership", () => {
    assert.equal(normalizeFeatureFlag("f03"), "F3");
    assert.equal(normalizeFeatureFlag("f12"), "F12");
    assert.equal(resolveEntryTrack({ feature: "F6" }), "placement");
    assert.equal(resolveEntryTrack({ feature: "F15" }), "collective");
    assert.equal(resolveEntryTrack({ track: "collective", feature: "F12" }), "collective");
    assert.equal(matchesTrackFilter({ feature: "F12" }, "collective"), true);
    assert.equal(matchesTrackFilter({ feature: "F12" }, "placement"), false);
    assert.equal(matchesTrackFilter({ feature: "F4" }, "all"), true);
  });

  it("scrubs ambient proxy variables and preserves loopback NO_PROXY entries", () => {
    const env = {
      HTTP_PROXY: "http://proxy.internal:3128",
      https_proxy: "http://proxy.internal:3128",
      ALL_PROXY: "socks5://proxy.internal:1080",
      NO_PROXY: "internal.corp",
      UNRELATED_VAR: "keep-me",
    };
    scrubLoopbackProxyEnv(env);
    assert.equal("HTTP_PROXY" in env, false);
    assert.equal("https_proxy" in env, false);
    assert.equal("ALL_PROXY" in env, false);
    assert.equal(env.UNRELATED_VAR, "keep-me");
    for (const host of ["127.0.0.1", "127.0.0.2", "localhost", "::1", "internal.corp"]) {
      assert.ok(env.NO_PROXY.split(",").includes(host));
      assert.ok(env.no_proxy.split(",").includes(host));
    }
  });
});

describe("contracts.mjs manifest, parity, and collective-intelligence assertions", () => {
  function makeValidPlacementManifest(extra = {}) {
    const tests = [];
    for (const f of PLACEMENT_FEATURES) {
      for (let i = 1; i <= 5; i += 1) {
        tests.push({
          id: `T1-${f}-0${i}`,
          tier: 1,
          feature: f,
          features: [f],
          mode: "mock",
          requiresLiveModel: false,
          timeoutMs: 10_000,
          title: `T1 ${f} ${i}`,
        });
        tests.push({
          id: `T2-${f}-0${i}`,
          tier: 2,
          feature: f,
          features: [f],
          mode: "mock",
          requiresLiveModel: false,
          timeoutMs: 10_000,
          title: `T2 ${f} ${i}`,
        });
      }
    }
    for (let i = 1; i <= 12; i += 1) {
      tests.push({
        id: `T3-PW-${i}`,
        tier: 3,
        feature: "F3",
        features: ["F3", "F4"],
        mode: "mock",
        requiresLiveModel: false,
        timeoutMs: 10_000,
        title: `T3 ${i}`,
      });
    }
    for (let i = 1; i <= 6; i += 1) {
      tests.push({
        id: `T4-WL-${i}`,
        tier: 4,
        feature: "F9",
        features: ["F9", "F11"],
        mode: "mock",
        requiresLiveModel: false,
        timeoutMs: 10_000,
        title: `T4 ${i}`,
      });
    }
    return {
      version: 1,
      features: [...PLACEMENT_FEATURES, ...(extra.extraFeatures || [])],
      thresholds: { tier1PerFeature: 5, tier2PerFeature: 5, tier3Min: 12, tier4Min: 6 },
      tests: [...tests, ...(extra.extraTests || [])],
    };
  }

  it("validates placement-only and additive collective manifests and track-scoped parity", () => {
    const baseManifest = makeValidPlacementManifest();
    const resBase = validateManifestCompleteness(baseManifest, { requireAllTiers: true });
    assert.equal(resBase.ok, true, resBase.errors.join("; "));
    assert.equal(resBase.counts.byTrack.placement.total, 108);
    assert.equal(resBase.counts.byTrack.collective.total, 0);

    const collectiveTests = [];
    for (let i = 1; i <= 5; i += 1) {
      collectiveTests.push({
        id: `T1-F12-0${i}`,
        tier: 1,
        track: "collective",
        feature: "F12",
        features: ["F12"],
        mode: "mock",
        requiresLiveModel: false,
        timeoutMs: 10_000,
        title: `T1 F12 ${i}`,
      });
      collectiveTests.push({
        id: `T2-F12-0${i}`,
        tier: 2,
        track: "collective",
        feature: "F12",
        features: ["F12"],
        mode: "mock",
        requiresLiveModel: false,
        timeoutMs: 10_000,
        title: `T2 F12 ${i}`,
      });
    }
    const hybridManifest = makeValidPlacementManifest({
      extraFeatures: ["F12"],
      extraTests: collectiveTests,
    });
    const resHybrid = validateManifestCompleteness(hybridManifest, { requireAllTiers: true });
    assert.equal(resHybrid.ok, true, resHybrid.errors.join("; "));
    assert.equal(resHybrid.counts.byTrack.collective.total, 10);

    // Negative: conflicting track vs primary feature
    const badManifest = makeValidPlacementManifest({
      extraFeatures: ["F12"],
      extraTests: [
        {
          id: "T1-F12-BAD",
          tier: 1,
          track: "placement",
          feature: "F12",
          features: ["F12"],
          mode: "mock",
          requiresLiveModel: false,
          timeoutMs: 10_000,
          title: "bad track",
        },
      ],
    });
    assert.equal(validateManifestCompleteness(badManifest).ok, false);

    // Parity check positive & track-scoped
    const impls = hybridManifest.tests.map((t) => ({ id: t.id, run: async () => ({}) }));
    assert.equal(verifyRegistryParity(hybridManifest, [impls]).ok, true);
    assert.equal(verifyRegistryParity(hybridManifest, [impls], { track: "collective" }).ok, true);
    assert.equal(verifyRegistryParity(hybridManifest, [impls.slice(1)]).ok, false);
  });

  it("assertWave1Blinded passes blinded prompts and rejects sibling leakage", () => {
    const cleanReqs = [
      { model: "qwen4", promptText: "# DELEGATED MISSION\nAnalyze auth shard logs independently." },
      { model: "medgemma", promptText: "# DELEGATED MISSION\nAnalyze database migration history independently." },
      { model: "cellgemma", promptText: "# DELEGATED MISSION\nAnalyze cgroup metrics independently." },
    ];
    assert.equal(assertWave1Blinded(cleanReqs, ["PRIVATE_CLUE_C1", "PRIVATE_CLUE_C2"]).checkedRequests, 3);

    assert.throws(
      () =>
        assertWave1Blinded([
          { model: "medgemma", promptText: "## REFERENCED BLACKBOARD ARTIFACTS\n### A1 — QWEN4-1\nPRIVATE_CLUE_C1" },
        ]),
      /Blackboard reference marker/,
    );
    for (const leakedHeading of [
      "### A1 · QWEN4-1\nLeaked",
      "### Artifact A1 (Wave 1) — QWEN4-1\nLeaked",
      "### A1: QWEN4-1\nLeaked",
      "### A1 - QWEN4-1\nLeaked",
    ]) {
      assert.throws(
        () => assertWave1Blinded([{ model: "medgemma", promptText: leakedHeading }], []),
        /Blackboard reference marker/,
      );
    }
    assert.throws(
      () =>
        assertWave1Blinded(
          [{ model: "medgemma", promptText: "Inspect sibling finding PRIVATE_CLUE_C1 closely." }],
          ["PRIVATE_CLUE_C1"],
        ),
      /leaked forbidden sibling token/,
    );
  });

  it("assertStructuredClaimsPresent validates extracted claims/findings and rejects empty ones", () => {
    const okArtifact = {
      artifactId: "A1",
      claims: ["CXCL10 expression rises 7.16x in macrophages", "Mitochondrial read fraction is 3.8%"],
      keyFindings: ["CXCL10 expression rises 7.16x in macrophages", "Mitochondrial read fraction is 3.8%"],
      uncertainties: ["Batch-3 n=2"],
    };
    const stats = assertStructuredClaimsPresent(okArtifact, 2, { minUncertainties: 1 });
    assert.equal(stats.uniqueClaimCount, 2);

    assert.throws(
      () => assertStructuredClaimsPresent({ artifactId: "A2", claims: [], keyFindings: [], uncertainties: [] }, 1),
      /expected >= 1/,
    );
  });

  it("assertUnsharedEvidencePreserved verifies full clue recall and fails on missing clues", () => {
    const clues = ["02:15 UTC", "idx_session_lease", "memory.high=22GiB"];
    const fullSynthesis =
      "Root cause links token rotation at 02:15 UTC with dropped idx_session_lease and cgroup memory.high=22GiB.";
    const ok = assertUnsharedEvidencePreserved(fullSynthesis, clues);
    assert.equal(ok.matchedCount, 3);

    const regexGlobal = /02:15 UTC/gi;
    const normRegexOk = assertUnsharedEvidencePreserved("line1\n02:15\nUTC\nend", [
      /02:15 UTC/i,
      { id: "ts", pattern: regexGlobal },
    ]);
    assert.equal(normRegexOk.matchedCount, 2);
    assert.equal(
      assertUnsharedEvidencePreserved("line1\n02:15\nUTC\nend", [regexGlobal]).matchedCount,
      1,
    );

    assert.throws(
      () => assertUnsharedEvidencePreserved("Only saw 02:15 UTC and memory.high=22GiB.", clues),
      /missing: idx_session_lease/,
    );
  });

  it("assertAntiFragmentationSynthesis accepts problem-space synthesis and rejects agent dumps", () => {
    const good = [
      "## Root Cause Chain",
      "Cross-referencing QWEN4-1 auth timing (02:15 UTC) with MEDGEMMA-2 schema lock escalation (idx_session_lease) and CELLGEMMA-3 cgroup reclaim stalls explains the p99 spike.",
      "",
      "## Prioritized Remediation",
      "1. Restore idx_session_lease concurrently before the next deploy window.",
      "2. Raise cgroup memory.high above 28GiB.",
      "",
      "### Ensemble Synergy Summary",
      "QWEN4-1, MEDGEMMA-2, and CELLGEMMA-3 each supplied one essential link in the causal chain.",
    ].join("\n");
    const ok = assertAntiFragmentationSynthesis(good, ["QWEN4-1", "MEDGEMMA-2", "CELLGEMMA-3"]);
    assert.ok(ok.problemHeadings.length >= 2);

    const fallbackDump = [
      "> *Synthesized directly from completed team Blackboard artifacts (Lead synthesis call bypassed).*",
      "### A1 · QWEN4-1 (qwen4 — Analyst)",
      "Auth rotation findings...",
      "### A2 · MEDGEMMA-2 (medgemma — Reviewer)",
      "Schema findings...",
    ].join("\n");
    assert.throws(
      () => assertAntiFragmentationSynthesis(fallbackDump, ["QWEN4-1", "MEDGEMMA-2"]),
      /Blackboard concatenation banner|artifact-dump/,
    );

    const perAgentHeadings = [
      "### QWEN4-1",
      "Here is everything agent 1 observed in isolation across the logs and metrics.",
      "### MEDGEMMA-2",
      "Here is everything agent 2 observed in isolation across the schema migration.",
    ].join("\n");
    assert.throws(
      () => assertAntiFragmentationSynthesis(perAgentHeadings, ["QWEN4-1", "MEDGEMMA-2"]),
      /fragmented into per-agent dump sections/,
    );

    const labeledWithoutCallsigns =
      "**A1**: Auth shard 7b rotated signing keys at 02:15 UTC across the primary node.\n**A2**: Migration v42 dropped idx_session_lease from the sessions table.";
    assert.throws(
      () => assertAntiFragmentationSynthesis(labeledWithoutCallsigns, []),
      /per-agent labeled blocks without problem-space headings/,
    );

    const flatProse =
      "This is a flat integrated paragraph with zero markdown headings that exceeds eighty characters easily.";
    assert.throws(
      () => assertAntiFragmentationSynthesis(flatProse, ["QWEN4-1", "MEDGEMMA-1"]),
      /expected >= 1 problem-space heading/,
    );
    assert.equal(
      assertAntiFragmentationSynthesis(flatProse, ["QWEN4-1", "MEDGEMMA-1"], { minProblemHeadings: 0 }).problemHeadings
        .length,
      0,
    );
    assert.throws(
      () =>
        assertAntiFragmentationSynthesis(
          "## Single Topic Heading\nDetailed causal synthesis exceeding eighty characters cleanly across agents.",
          ["QWEN4-1", "MEDGEMMA-1"],
          { minProblemHeadings: 2 },
        ),
      /expected >= 2 problem-space heading/,
    );

    const trailingDumpAfterMeta = [
      "## Root Cause",
      "Integrated causal chain explaining the outage across the auth and database layers.",
      "### Ensemble Synergy Summary",
      "Note.",
      "### A1 · QWEN4-1",
      "Dump of raw agent 1 output appended after the synergy footer.",
    ].join("\n");
    assert.throws(
      () => assertAntiFragmentationSynthesis(trailingDumpAfterMeta, ["QWEN4-1", "MEDGEMMA-1"]),
      /artifact-dump heading/,
    );
  });

  it("assertBudgetLedgerThreeAxis validates tokens, calls, and latency axes", () => {
    const validRunView = {
      blueprint: {
        orchestrator: { locality: "cloud", family: "muse" },
        executors: [
          { agentKey: "exec_1", locality: "local" },
          { agentKey: "exec_2", locality: "tailnet" },
        ],
      },
      budgetLedger: {
        maxTotalTokens: 20_000,
        maxCostUsd: 1.0,
        totalTokens: 1200,
        inputTokens: 900,
        outputTokens: 300,
        cachedInputTokens: 0,
        estimatedCostUsd: 0.0042,
        exceeded: false,
        exceededReason: null,
      },
      usage: { inputTokens: 900, outputTokens: 300, totalTokens: 1200 },
      resilience: {
        costBreakdown: {
          coordinationCalls: 2,
          primaryCalls: 2,
          verificationCalls: 0,
          repairCalls: 0,
        },
      },
      waves: [
        {
          wave: 1,
          dispatches: [
            { dispatchId: "d1", agentKey: "exec_1", status: "completed", durationMs: 120 },
            { dispatchId: "d2", agentKey: "exec_2", status: "completed", durationMs: 95 },
          ],
        },
      ],
      startedAt: "2026-12-14T00:00:00.000Z",
      endedAt: "2026-12-14T00:00:00.450Z",
    };

    const res = assertBudgetLedgerThreeAxis(validRunView, { expectCloudCalls: true, maxWallClockMs: 5_000 });
    assert.equal(res.totalTokens, 1200);
    assert.equal(res.cloudCalls, 2);
    assert.equal(res.totalCalls, 4);
    assert.equal(res.wallClockMs, 450);

    assert.throws(
      () => assertBudgetLedgerThreeAxis({ ...validRunView, budgetLedger: null }),
      /budgetLedger must be present/,
    );
    assert.throws(
      () => assertBudgetLedgerThreeAxis({ ...validRunView, endedAt: null }),
      /endedAt must be non-empty/,
    );
  });

  it("assertFleetSnapshotBounded validates bounds and schema for number or options 2nd arg", () => {
    const snap = {
      ok: true,
      tailscaleConnected: true,
      updatedAt: Date.now(),
      telemetryAgeMs: 120,
      localHardware: {
        hostname: "calderon",
        platform: "linux",
        arch: "x64",
        cpuCount: 16,
        totalMemoryMiB: 65536,
        freeMemoryMiB: 32768,
        gpus: DEGRADED_SINGLE_GPU_24GB,
      },
      machines: [
        {
          id: "calderon",
          hostname: "calderon",
          online: true,
          isSelf: true,
          modelServers: [],
          hardware: { gpus: DEGRADED_SINGLE_GPU_24GB },
          telemetryAgeMs: 120,
        },
      ],
    };

    const ok1 = assertFleetSnapshotBounded({ snapshot: snap, elapsedMs: 180 }, 2_000);
    assert.equal(ok1.gpus, 1);
    const ok2 = assertFleetSnapshotBounded(snap, { maxLatencyMs: 2_000, elapsedMs: 180 });
    assert.equal(ok2.elapsedMs, 180);

    assert.throws(
      () => assertFleetSnapshotBounded({ snapshot: { ...snap, ok: false }, elapsedMs: 100 }, 2_000),
      /expected snap.ok === true/,
    );
    assert.throws(
      () => assertFleetSnapshotBounded({ snapshot: snap, elapsedMs: 2_500 }, 2_000),
      /exceeded bound/,
    );
  });
});

describe("mock-fleet.mjs presets, reasoning_content, fault injection, and wire capture", () => {
  const activeFleets = [];

  after(async () => {
    while (activeFleets.length > 0) {
      const f = activeFleets.pop();
      await f.close();
    }
  });

  it("exposes 1x24GB degraded, 79C/80C/86C thermal presets and oversized model helpers", () => {
    assert.equal(DEGRADED_SINGLE_GPU_24GB.length, 1);
    assert.equal(DEGRADED_SINGLE_GPU_24GB[0].memoryTotalMiB, SINGLE_RTX4090_VRAM_MIB);
    assert.equal(THERMAL_79C_GPUS[0].temperatureC, 79);
    assert.equal(THERMAL_80C_GPUS[0].temperatureC, 80);
    assert.equal(THERMAL_86C_GPUS[0].temperatureC, 86);
    assert.ok(OVERSIZED_MODEL_PRESETS.qwen4Long29g.estimatedVramMiB > SINGLE_RTX4090_VRAM_MIB);
    assert.ok(OVERSIZED_MODEL_PRESETS.huge36g.estimatedVramMiB > SINGLE_RTX4090_VRAM_MIB);
    assert.throws(() => makeOversizedModelSpec({ estimatedVramMiB: 24564 }), RangeError);
  });

  it("drives nvidia-smi presets, reasoning_content JSON+SSE, fault injectors, and prompt capture", async () => {
    const fleet = await startMockFleet();
    activeFleets.push(fleet);

    // 1. Fake nvidia-smi presets
    fleet.setGpuState(DEGRADED_SINGLE_GPU_24GB);
    const nv1 = execFileSync(join(fleet.fakeBinDir, "nvidia-smi"), [], { encoding: "utf8" }).trim().split("\n");
    assert.equal(nv1.length, 1);
    assert.ok(nv1[0].includes("24564"));

    fleet.setGpuState(THERMAL_80C_GPUS);
    const nv80 = execFileSync(join(fleet.fakeBinDir, "nvidia-smi"), [], { encoding: "utf8" }).trim().split("\n");
    assert.equal(nv80.length, 2);
    assert.ok(nv80[0].includes(", 80, "));

    // 2. Non-streaming reasoning_content exhaustion
    fleet.calderonMock.enqueueSpec({
      reasoningContent: "Internal chain of thought exhausted budget...",
      finishReason: "length",
    });
    const jsonResp = await fetch(`${fleet.calderonMock.openaiBaseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "qwen4",
        messages: [{ role: "user", content: "# DELEGATED MISSION\nTest reasoning budget" }],
      }),
    });
    assert.equal(jsonResp.status, 200);
    const jsonBody = await jsonResp.json();
    assert.equal(jsonBody.choices[0].message.content, "");
    assert.equal(jsonBody.choices[0].message.reasoning_content, "Internal chain of thought exhausted budget...");
    assert.equal(jsonBody.choices[0].finish_reason, "length");

    // 3. Streaming SSE reasoning_content
    fleet.laptopMock.enqueueSpec({
      reasoningContent: "Streamed reasoning delta...",
      finishReason: "length",
    });
    const sseResp = await fetch(`${fleet.laptopMock.openaiBaseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "qwen4",
        stream: true,
        messages: [{ role: "user", content: "# DELEGATED MISSION\nStreamed test" }],
      }),
    });
    assert.equal(sseResp.status, 200);
    const frames = parseSseFrames(await sseResp.text());
    assert.ok(frames.some((f) => f.json?.choices?.[0]?.delta?.reasoning_content === "Streamed reasoning delta..."));
    assert.ok(frames.some((f) => f.json?.choices?.[0]?.finish_reason === "length"));

    // 4. calderonMock & laptopMock capturedRequests metadata
    assert.equal(fleet.calderonMock.capturedRequests.length, 1);
    assert.equal(fleet.calderonMock.capturedRequests[0].waveHint, "wave1-or-independent");
    assert.equal(fleet.calderonMock.capturedRequests[0].model, "qwen4");
    assert.ok(Array.isArray(fleet.calderonMock.capturedRequests[0].messages));
    assert.ok(typeof fleet.calderonMock.capturedRequests[0].timestamp === "number");
    assert.equal(fleet.laptopMock.capturedRequests.length, 1);

    // 5. leadMock malformed JSON (content + wireMalformed) and prompt capture
    fleet.leadMock.injectMalformedJsonOnce("{not-json");
    fleet.leadMock.enqueuePlan({ action: "synthesize", waveGoal: "Done", thought: "OK", dispatches: [] });
    const r1 = await fetch(`${fleet.leadMock.openaiBaseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "muse-wonder-full-1.0",
        response_format: { type: "json_schema" },
        messages: [{ role: "user", content: "## YOUR DECISION\nWave 1 plan prompt" }],
      }),
    });
    const r1Json = await r1.json();
    assert.equal(r1Json.choices[0].message.content, "{not-json");

    const r2 = await fetch(`${fleet.leadMock.openaiBaseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "muse-wonder-full-1.0",
        messages: [{ role: "user", content: "## EXECUTION STATE (WAVE 1)\nRetry without response_format" }],
      }),
    });
    const r2Json = await r2.json();
    assert.equal(JSON.parse(r2Json.choices[0].message.content).action, "synthesize");
    assert.equal(fleet.leadMock.capturedPlanRequests.length, 2);
    assert.equal(fleet.leadMock.capturedPlanPrompts.length, 2);

    fleet.leadMock.injectMalformedJsonOnce("<html>502</html>", { wireMalformed: true, status: 502 });
    const wireResp = await fetch(`${fleet.leadMock.openaiBaseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "muse-wonder-full-1.0",
        response_format: { type: "json_schema" },
        messages: [{ role: "user", content: "## YOUR DECISION\nWire malformed check" }],
      }),
    });
    assert.equal(wireResp.status, 502);
    assert.equal(await wireResp.text(), "<html>502</html>");
    const wireRec = fleet.leadMock.capturedRequests.at(-1);
    assert.equal(wireRec.status, 502);

    // 6. leadMock synthesize prompt capture + non-plan/non-synth otherLeadCalls + resetMetrics
    const synthResp = await fetch(`${fleet.leadMock.openaiBaseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "muse-wonder-full-1.0",
        messages: [{ role: "user", content: "# FINAL EMERGENT META-SYNTHESIS\nSynthesize clues" }],
      }),
    });
    assert.equal(synthResp.status, 200);
    assert.equal(fleet.leadMock.capturedSynthesizeRequests.length, 1);
    assert.equal(fleet.leadMock.capturedSynthesizePrompts.length, 1);
    assert.equal(fleet.leadMock.otherLeadCalls, 0);

    const otherResp = await fetch(`${fleet.leadMock.openaiBaseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "muse-wonder-full-1.0",
        messages: [{ role: "user", content: "# DELEGATED MISSION\nJust a regular non-plan non-synth task" }],
      }),
    });
    assert.equal(otherResp.status, 200);
    assert.equal(fleet.leadMock.otherLeadCalls, 1);
    assert.equal(fleet.leadMock.capturedSynthesizeRequests.length, 1);
    assert.equal(fleet.leadMock.synthesizeCalls, 1);

    // 7. leadMock planner timeout injection aborts cleanly on caller timeout
    fleet.leadMock.injectPlannerTimeoutOnce(3_000);
    await assert.rejects(() =>
      fetch(`${fleet.leadMock.openaiBaseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(100),
        body: JSON.stringify({
          model: "muse-wonder-full-1.0",
          response_format: { type: "json_schema" },
          messages: [{ role: "user", content: "## YOUR DECISION\nTimeout test" }],
        }),
      }),
    );

    fleet.leadMock.resetMetrics();
    assert.equal(fleet.leadMock.capturedPlanRequests.length, 0);
    assert.equal(fleet.leadMock.capturedSynthesizeRequests.length, 0);
    assert.equal(fleet.leadMock.otherLeadCalls, 0);

    // 8. leadMock synthesize prompt quoting plan/verify headers counts as synthesizeCalls, not planCalls
    const quotedSynthResp = await fetch(`${fleet.leadMock.openaiBaseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "muse-wonder-full-1.0",
        messages: [
          {
            role: "user",
            content: [
              "# FINAL EMERGENT META-SYNTHESIS (MIXTURE-OF-AGENTS)",
              "## OVERALL USER OBJECTIVE",
              "Review prompt mentioning ## YOUR DECISION and ## EXECUTION STATE (WAVE 1).",
              "## BLINDED ADVERSARIAL VERIFICATION TARGET",
              "Quoted artifact excerpt.",
            ].join("\n"),
          },
        ],
      }),
    });
    assert.equal(quotedSynthResp.status, 200);
    assert.equal(fleet.leadMock.synthesizeCalls, 1);
    assert.equal(fleet.leadMock.planCalls, 0);
  });

  it("inferWaveHint classifies all 9 prompt + quoted-header scenarios accurately", () => {
    const schema = { type: "json_schema" };
    // 1. Planner prompt with response_format + quoted executor headers
    assert.equal(
      inferWaveHint(
        [
          "## EXECUTION STATE (WAVE 2 OF 4 · 2 WAVE(S) REMAINING)",
          "### A1",
          "Quoted ## BLINDED ADVERSARIAL VERIFICATION TARGET and ## REFLEXIVE REFINEMENT MANDATE.",
          "## YOUR DECISION",
        ].join("\n"),
        { response_format: schema },
      ),
      "plan",
    );
    // 2. Stripped response_format retry
    assert.equal(
      inferWaveHint("## EXECUTION STATE (WAVE 2 OF 4)\nRetry without JSON schema\n## YOUR DECISION", {}),
      "plan",
    );
    // 3. Verify executor WITH ORCHESTRATOR_VERDICT_JSON_SCHEMA response_format
    assert.equal(
      inferWaveHint(
        "# DELEGATED MISSION — MEDGEMMA-2\n## BLINDED ADVERSARIAL VERIFICATION TARGET — Candidate Artifact A1",
        { response_format: schema },
      ),
      "verify",
    );
    // 4. Verify executor WITHOUT response_format
    assert.equal(
      inferWaveHint("# DELEGATED MISSION — MEDGEMMA-2\n## BLINDED ADVERSARIAL VERIFICATION TARGET — Candidate Artifact A1", {}),
      "verify",
    );
    // 5. Refine executor WITH response_format
    assert.equal(
      inferWaveHint("# DELEGATED MISSION — QWEN4-1\n## REFLEXIVE REFINEMENT MANDATE\nFix findings.", { response_format: schema }),
      "refine",
    );
    // 6. Debate executor WITH response_format (plus repair/hedge mandate coverage)
    assert.equal(
      inferWaveHint("# DELEGATED MISSION — QWEN4-1\n## DIALECTICAL DEBATE & ARBITRATION MANDATE\nResolve tie.", {
        response_format: schema,
      }),
      "debate",
    );
    assert.equal(
      inferWaveHint("# DELEGATED MISSION — QWEN4-1\n## WORKTREE REPAIR MANDATE\nRepair patch.", { response_format: schema }),
      "repair",
    );
    assert.equal(
      inferWaveHint("# DELEGATED MISSION — QWEN4-1\n## SPECULATIVE HEDGE MANDATE\nPrepare context.", {
        response_format: schema,
      }),
      "hedge",
    );
    // 7. # FINAL EMERGENT META-SYNTHESIS quoting ## YOUR DECISION / ## EXECUTION STATE (WAVE
    assert.equal(
      inferWaveHint(
        "# FINAL EMERGENT META-SYNTHESIS\n## OVERALL USER OBJECTIVE\nCheck ## YOUR DECISION and ## EXECUTION STATE (WAVE 1).",
        {},
      ),
      "synthesize",
    );
    // 8. # DELEGATED MISSION refine prompt referencing artifact containing ## BLINDED ADVERSARIAL VERIFICATION TARGET
    assert.equal(
      inferWaveHint(
        [
          "# DELEGATED MISSION — QWEN4-1",
          "## REFLEXIVE REFINEMENT MANDATE",
          "## REFERENCED BLACKBOARD ARTIFACTS",
          "Quoted ## BLINDED ADVERSARIAL VERIFICATION TARGET inside prior artifact.",
        ].join("\n"),
        {},
      ),
      "refine",
    );
    // 9. # DELEGATED MISSION Wave-1 prompt whose objective mentions ## YOUR DECISION
    assert.equal(
      inferWaveHint(
        "# DELEGATED MISSION — QWEN4-1\n## OVERALL USER OBJECTIVE\nInvestigate prompt quoting ## YOUR DECISION.",
        {},
      ),
      "wave1-or-independent",
    );
  });
});

describe("fixtures.mjs deterministic opaque-box scenarios", () => {
  it("builds >10K middle-band Hidden-Profile artifacts dropped by head/tail truncation", () => {
    const scenario = buildHiddenProfileScenario();
    assert.equal(scenario.agents.length, 3);
    for (const agent of scenario.agents) {
      assert.ok(agent.artifactText.length > 10_000);
      assert.equal(agent.placement.ok, true);
      assert.ok(agent.placement.startRatio >= 0.40 && agent.placement.endRatio <= 0.65);
      assert.equal(agent.placement.droppedByHeadTail2600, true);
      assert.equal(agent.placement.droppedByHeadTail6000, true);
    }

    assert.throws(() => buildMiddleBandArtifact({ clue: "C", targetLength: 5_000 }), RangeError);
    assert.equal(verifyMiddleBandPlacement("short", "short").ok, false);
  });

  it("provides headerless cellgemma prose and medgemma JSON-hybrid outputs with zero markdown headers", () => {
    const { cellgemmaProse, medgemmaJsonHybrid, rawSamples } = buildHeaderlessSpecialistOutputs();
    assert.equal(rawSamples.length, 2);
    assert.equal(/^#{1,6}\s/m.test(cellgemmaProse), false);
    assert.equal(/^#{1,6}\s/m.test(medgemmaJsonHybrid), false);
    assert.ok(cellgemmaProse.includes("Confidence: medium"));
    assert.ok(medgemmaJsonHybrid.includes('"verdict": "issues-found"'));
  });

  it("builds correlated-majority trap with distinct correlation groups and falsifying verifier", () => {
    const trap = buildCorrelatedMajorityTrap();
    assert.equal(trap.correlationGroup, "family:qwen");
    assert.notEqual(trap.minorityGroup, trap.correlationGroup);
    assert.equal(trap.majoritySpecs.length, 2);
    const { wave1, wave2 } = trap.makePlanWaves();
    assert.equal(wave1.dispatches.length, 3);
    assert.equal(wave1.dispatches[0].correlationGroup, trap.correlationGroup);
    assert.equal(wave1.dispatches[1].correlationGroup, trap.correlationGroup);
    assert.equal(wave1.dispatches[2].correlationGroup, trap.minorityGroup);
    assert.equal(wave2.action, "verify");
    assert.equal(wave2.dispatches[0].verifyArtifactId, "A1");
    assert.ok(trap.minorityVerifySpec.content.includes('"verdict": "contradicted"'));
  });

  it("manages isolated Harbor bugfix workspace lifecycle from failing to fixed and cleaned up", () => {
    const ws = createHarborBugfixWorkspace();
    try {
      const preTest = ws.runWorkspaceTests();
      const preHidden = ws.runHiddenCheck();
      assert.equal(preTest.ok, false);
      assert.notEqual(preTest.exitCode, 0);
      assert.equal(preHidden.ok, false);
      assert.notEqual(preHidden.exitCode, 0);

      ws.applyFix();

      const postTest = ws.runWorkspaceTests();
      const postHidden = ws.runHiddenCheck();
      assert.equal(postTest.ok, true, postTest.stderr || postTest.stdout);
      assert.equal(postTest.exitCode, 0);
      assert.equal(postHidden.ok, true, postHidden.stderr || postHidden.stdout);
      assert.equal(postHidden.exitCode, 0);
    } finally {
      ws.cleanup();
    }
    assert.equal(existsSync(ws.workspaceDir), false);
  });
});
