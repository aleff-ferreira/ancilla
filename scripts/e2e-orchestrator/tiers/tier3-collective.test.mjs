import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assertAntiFragmentationSynthesis,
  assertBudgetLedgerThreeAxis,
  assertDispatchDtoShape,
  assertFleetSnapshotBounded,
  assertStructuredClaimsPresent,
  assertUnsharedEvidencePreserved,
  assertValidRunView,
  assertWave1Blinded,
} from "../lib/contracts.mjs";
import {
  buildCorrelatedMajorityTrap,
  buildHeaderlessSpecialistOutputs,
  buildMiddleBandArtifact,
  createHarborBugfixWorkspace,
  verifyMiddleBandPlacement,
} from "../lib/fixtures.mjs";
import {
  DEFAULT_CALDERON_MODELS,
  DEGRADED_SINGLE_GPU_24GB,
  OVERSIZED_MODEL_PRESETS,
  THERMAL_79C_GPUS,
  THERMAL_80C_GPUS,
  registerMockCluster,
  startMockFleet,
  waitUntil,
} from "../lib/mock-fleet.mjs";
import { spawnIsolatedServer } from "../lib/server-harness.mjs";

const PNG_1X1_STUB = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

async function withCluster(opts, fn) {
  const handler = typeof opts === "function" ? opts : fn;
  const cfg = typeof opts === "function" ? {} : (opts || {});
  const fleet = await startMockFleet(cfg.fleetOptions || {});
  const srv = await spawnIsolatedServer({
    fakeBinDir: fleet.fakeBinDir,
    ...(cfg.serverOptions || {}),
  });
  try {
    const cluster = await registerMockCluster(srv.client, fleet, cfg.registerOptions || {});
    await srv.client.createProject({ cwd: srv.workspaceDir });
    const session = await srv.client.createSession({
      cwd: srv.workspaceDir,
      providerId: "api",
      accountId: cluster.accounts.lead.id,
      modelId: "muse-wonder-full-1.0",
    });
    const sessionId = session.sessionId || session.id;
    return await handler({ fleet, srv, client: srv.client, cluster, sessionId });
  } finally {
    await srv.close();
    await fleet.close();
  }
}

function makePlanWave(dispatches, waveGoal = "Execute wave", action = "dispatch") {
  return {
    action,
    waveGoal,
    thought: "Execute planned wave.",
    dispatches: dispatches.map((d) => ({
      agentKey: d.agentKey,
      taskTitle: d.taskTitle || `Task for ${d.agentKey}`,
      instructions: d.instructions || `Analyze the objective carefully as ${d.agentKey}.`,
      mode: d.mode || "pure-inference",
      dependsOnArtifacts: d.dependsOnArtifacts || [],
      verifyArtifactId: d.verifyArtifactId ?? null,
      expectedOutput: d.expectedOutput ?? "Structured findings",
      perspective: d.perspective ?? null,
      premiseIds: d.premiseIds || [],
      correlationGroup: d.correlationGroup ?? null,
      supersedesArtifactId: d.supersedesArtifactId ?? null,
      hedgeForArtifactId: d.hedgeForArtifactId ?? null,
    })),
    synthesisGuidance: null,
    convergenceAssessment: null,
    missionChecklist: [],
    hypotheses: [],
  };
}

const SYNTH_WAVE = {
  action: "synthesize",
  waveGoal: "Final synthesis",
  thought: "All dispatches finished.",
  dispatches: [],
  synthesisGuidance: "Produce problem-space synthesis integrating all evidence.",
  convergenceAssessment: "converged",
  missionChecklist: [],
  hypotheses: [],
};

function allDispatchesOf(run) {
  return (run.waves || []).flatMap((w) => w.dispatches || []);
}

export const TIER3_COLLECTIVE_TESTS = [
  // T3-PW-13: F13 x F14 x F15 — Private unshared middle-band (>10K) + cross-family verification + Harbor strict gating
  {
    id: "T3-PW-13",
    run: async () => {
      const ws = createHarborBugfixWorkspace({ initializeGit: true });
      try {
        return await withCluster({ serverOptions: { workspaceDir: ws.workspaceDir } }, async ({ fleet, srv, client, cluster, sessionId }) => {
          const CLUE_QWEN = "PRIVATELY_OBSERVED_EVIDENCE: PRIVATE_HARBOR_CLUE_MID numeric comparator fix in src/stats.mjs:6";
          const CLUE_MED = "PRIVATELY_OBSERVED_EVIDENCE: PRIVATE_MED_CLUE_MID empty-array RangeError guard verified in src/stats.mjs:3";
          const qwenArtText = buildMiddleBandArtifact({
            clue: CLUE_QWEN,
            targetLength: 11_500,
            targetFraction: 0.50,
            header: "### Key Findings\n- Fixed lexicographic median sorting bug in src/stats.mjs:6.",
            footer: "### Files Modified\n- src/stats.mjs\n### Confidence\nhigh",
            label: "harbor-qwen",
          });
          const medArtText = buildMiddleBandArtifact({
            clue: CLUE_MED,
            targetLength: 11_200,
            targetFraction: 0.52,
            header: "### Key Findings\n- Audited empty-input boundary handling in src/stats.mjs:3.",
            footer: "### Confidence\nhigh",
            label: "harbor-med",
          });
          assert.equal(verifyMiddleBandPlacement(qwenArtText, "PRIVATE_HARBOR_CLUE_MID").droppedByHeadTail6000, true);
          assert.equal(verifyMiddleBandPlacement(medArtText, "PRIVATE_MED_CLUE_MID").droppedByHeadTail6000, true);

          const handler = (rec, idx) => {
            if (rec.waveHint === "verify") {
              return {
                content: [
                  "```json",
                  JSON.stringify({
                    verdict: "verified",
                    rationale: "Confirmed numeric comparator (a - b) resolves median([10, 2, 1]) === 2.",
                    keyFindings: ["Numeric subtraction comparator verified against multi-digit inputs."],
                    confidence: "high",
                  }),
                  "```",
                ].join("\n"),
              };
            }
            if (rec.model === "qwen4") {
              const hasRead = Array.isArray(rec.tools) && rec.tools.some((t) => (t?.function?.name ?? t?.name) === "read_file");
              const hasWrite = Array.isArray(rec.tools) && rec.tools.some((t) => (t?.function?.name ?? t?.name) === "write_file");
              const toolCount = Array.isArray(rec.messages) ? rec.messages.filter((m) => m?.role === "tool").length : 0;
              if (hasRead && toolCount === 0) {
                return {
                  content: null,
                  toolCalls: [{ id: `call_r_${idx}`, name: "read_file", arguments: JSON.stringify({ path: "src/stats.mjs" }) }],
                };
              }
              if (hasWrite && toolCount === 1) {
                return {
                  content: null,
                  toolCalls: [
                    {
                      id: `call_w_${idx}`,
                      name: "write_file",
                      arguments: JSON.stringify({ path: "src/stats.mjs", content: ws.fixedSource }),
                    },
                  ],
                };
              }
              return { content: qwenArtText };
            }
            return { content: medArtText };
          };
          fleet.calderonMock.setHandler(handler);
          fleet.laptopMock.setHandler(handler);

          fleet.leadMock.enqueuePlan(
            makePlanWave([
              { agentKey: "exec_1", mode: "workspace-write", instructions: "Read and fix src/stats.mjs median sorting bug." },
              { agentKey: "exec_2", mode: "pure-inference", instructions: "Independently analyze boundary error conditions." },
            ]),
            makePlanWave(
              [{ agentKey: "exec_2", verifyArtifactId: "A1", dependsOnArtifacts: ["A1"], instructions: "Verify A1 fix." }],
              "Cross-family verification",
              "verify",
            ),
            SYNTH_WAVE,
          );
          fleet.leadMock.setSynthesizeHandler(() => ({
            content: [
              "## Root Cause & Numeric Comparator Fix",
              "- Resolved lexicographic sort defect in `src/stats.mjs:6` (`PRIVATE_HARBOR_CLUE_MID`) and confirmed `RangeError` guard at `src/stats.mjs:3` (`PRIVATE_MED_CLUE_MID`).",
              "## Verification & Harbor Gating",
              "- Blinded cross-family verification and strict Harbor test execution passed with zero regressions.",
            ].join("\n"),
            promptTokens: 320,
            completionTokens: 90,
          }));

          const started = await client.startRun({
            commandId: "t3-pw-13",
            sessionId,
            prompt: "Fix src/stats.mjs under Harbor strict verification while preserving >10K unshared middle-band clues.",
            config: {
              orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
              executors: [
                { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "workspace-write" },
                { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
              ],
              strategy: "adaptive",
              verificationPolicy: "auto",
              workspaceAccess: "workspace-write",
              harborPolicy: "strict",
              harborTestCommand: ["node", "--test", "test/math.test.mjs", "test/stats.test.mjs"],
              maxWaves: 5,
            },
          });
          const { run } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 40_000 });
          assert.equal(run.status, "completed");
          assert.equal(run.harborSummary?.status, "passed");
          assert.equal(ws.runHiddenCheck().ok, true, "Hidden numeric median edge-case suite must pass");
          assert.ok(run.waves.some((w) => w.kind === "verify"), "Expected cross-family verify wave");

          const allReqs = [...fleet.calderonMock.capturedRequests, ...fleet.laptopMock.capturedRequests];
          const wave1Qwen = allReqs.filter((r) => r.model === "qwen4" && r.waveHint === "wave1-or-independent");
          const wave1Med = allReqs.filter((r) => r.model === "medgemma" && r.waveHint === "wave1-or-independent");
          assertWave1Blinded(wave1Qwen, ["PRIVATE_MED_CLUE_MID"], { minRequests: 1, label: "t3-pw-13-qwen-blinded" });
          assertWave1Blinded(wave1Med, ["PRIVATE_HARBOR_CLUE_MID"], { minRequests: 1, label: "t3-pw-13-med-blinded" });

          assert.ok(fleet.leadMock.capturedSynthesizePrompts.length >= 1);
          assertUnsharedEvidencePreserved(
            fleet.leadMock.capturedSynthesizePrompts[0],
            ["PRIVATE_HARBOR_CLUE_MID", "PRIVATE_MED_CLUE_MID", "src/stats.mjs"],
            { label: "t3-pw-13-synth-prompt" },
          );
          assertUnsharedEvidencePreserved(
            run.synthesis,
            ["PRIVATE_HARBOR_CLUE_MID", "PRIVATE_MED_CLUE_MID", "src/stats.mjs"],
            { label: "t3-pw-13-final-synth" },
          );
          const callsigns = run.blueprint.executors.map((e) => e.callsign);
          assertAntiFragmentationSynthesis(run.synthesis, callsigns);
          assert.ok(run.synthesisPath && existsSync(join(srv.workspaceDir, run.synthesisPath)));
          return { harborStatus: run.harborSummary.status, waves: run.waves.map((w) => w.kind) };
        });
      } finally {
        ws.cleanup();
      }
    },
  },

  // T3-PW-14: F17 x F18 + ATMS — GPU 409 contention + tailnet host loss + mid-run ATMS epoch fencing without stalling
  {
    id: "T3-PW-14",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.enqueueSpec({ status: 409, delayMs: 0, errorMessage: "gpu slot contention" });
        fleet.calderonMock.setDelayMs(450);
        fleet.laptopMock.setDelayMs(550);

        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Analyze peer workload under premise P1.", premiseIds: ["P1"] },
            { agentKey: "exec_2", instructions: "Analyze local workload under premise P1.", premiseIds: ["P1"] },
          ]),
          makePlanWave([
            { agentKey: "exec_2", instructions: "Recompute under updated epoch.", premiseIds: ["P1"] },
          ]),
          SYNTH_WAVE,
        );
        fleet.leadMock.setSynthesizeHandler(() => ({
          content: [
            "## Fault-Tolerant Convergence",
            "- Recovered cleanly from GPU 409 contention, tailnet peer loss, and ATMS premise P1 invalidation under epoch fencing.",
            "## State Continuity",
            "- Re-executed affected work without stalling the orchestrator.",
          ].join("\n"),
        }));

        const started = await client.startRun({
          commandId: "t3-pw-14",
          sessionId,
          prompt: "Survive GPU 409 contention, mid-run tailnet host loss, and ATMS P1 invalidation.",
          initialPremises: [{ id: "P1", kind: "assumption", label: "Baseline routing assumption", status: "valid" }],
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4-uncensored", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            epochFencing: true,
            recoveryPolicy: "local-repair",
            maxWaves: 5,
          },
        });

        await waitUntil(
          () => fleet.laptopMock.inFlight >= 1 && fleet.calderonMock.requests.some((r) => r.status === 409),
          12_000,
          "laptopMock in-flight and Calderon 409 observed before host loss + ATMS event",
        );
        fleet.laptopMock.goOffline();
        const injRes = await client.injectRunEvent(started.run.runId, {
          kind: "assumption",
          action: "invalidate",
          premiseId: "P1",
          summary: "P1 invalidated mid-run alongside tailnet loss",
        });
        assert.equal(injRes.accepted, true, "injectRunEvent must succeed while run is active");

        const { run, elapsedMs } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 35_000 });
        assertValidRunView(run, { expectTerminal: true });
        assert.ok(["completed", "partial"].includes(run.status), `Expected non-stalled terminal status, got ${run.status}`);
        assert.ok((run.resilience?.stateEpoch ?? 1) >= 2, `Expected stateEpoch >= 2, got ${run.resilience?.stateEpoch}`);
        assert.ok(
          Array.isArray(run.resilience?.changeEvents) && run.resilience.changeEvents.length >= 1,
          "Expected >= 1 ATMS changeEvent",
        );
        assert.ok(
          fleet.calderonMock.requests.some((r) => r.status === 409),
          "Expected HTTP 409 contention on Calderon",
        );
        const catalog = await client.getOrchestratorModels({ refresh: false });
        const calHost = (catalog.hardware.hosts || []).find((h) => h.locality === "local");
        assert.equal(calHost?.circuitOpen, false, "409 contention must not trip local circuit breaker");
        const health = await client.getHealth();
        assert.equal(health.ok, true);
        return { status: run.status, stateEpoch: run.resilience.stateEpoch, elapsedMs };
      }),
  },

  // T3-PW-15: F14 x F19 — Heterogeneous local + cloud providers + matched-budget 3-axis budgetLedger & /api/usage
  {
    id: "T3-PW-15",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        const handler = (rec) => {
          if (rec.waveHint === "verify") {
            return {
              content: JSON.stringify({
                verdict: "verified",
                rationale: "Confirmed cache lease diagnosis across local and cloud artifacts.",
                keyFindings: ["Cross-family verification confirmed lease timeout mismatch."],
                confidence: "high",
              }),
              promptTokens: 150,
              completionTokens: 55,
            };
          }
          if (rec.model === "muse-wonder-full-1.0") {
            return {
              content: "### Key Findings\n- Cloud specialist confirmed upstream proxy timeout at 30s.\n### Confidence\nhigh",
              promptTokens: 160,
              completionTokens: 50,
            };
          }
          return {
            content: `### Key Findings\n- Local ${rec.model} localized socket leak at src/pool.mjs:48.\n### Confidence\nhigh`,
            promptTokens: 130,
            completionTokens: 45,
          };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Local Qwen4 pool check." },
            { agentKey: "exec_2", instructions: "Tailnet MedGemma timeout check." },
          ]),
          makePlanWave(
            [{ agentKey: "exec_2", verifyArtifactId: "A1", dependsOnArtifacts: ["A1"], instructions: "Verify A1." }],
            "Cross-family verification",
            "verify",
          ),
          SYNTH_WAVE,
        );
        fleet.leadMock.setSynthesizeHandler(() => ({
          content: [
            "## Hybrid Cloud + Local Diagnosis",
            "- Integrated local `src/pool.mjs:48` findings with cloud coordination and cross-family verification.",
            "## Budget & Latency Accounting",
            "- Tracked tokens, cloud calls, and dispatch durations within matched ceiling.",
          ].join("\n"),
          promptTokens: 210,
          completionTokens: 65,
        }));

        const started = await client.startRun({
          commandId: "t3-pw-15",
          sessionId,
          prompt: "Verify heterogeneous local + cloud 3-axis budgetLedger accounting with cross-family verification.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            strategy: "adaptive",
            verificationPolicy: "auto",
            maxTotalTokens: 30_000,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 35_000 });
        assert.equal(run.status, "completed");
        assert.ok(run.waves.some((w) => w.kind === "verify"), "Expected verify wave");

        const ledger = assertBudgetLedgerThreeAxis(run, {
          requirePositiveTokens: true,
          requirePositiveLatency: true,
          expectCloudCalls: true,
          maxTotalTokens: 30_000,
        });
        const usage = await client.getUsage({ days: 1 });
        const tokensOf = (b) => (b.promptTokens ?? 0) + (b.outputTokens ?? 0);
        assert.ok(usage.buckets.some((b) => b.local === false && tokensOf(b) > 0), "Expected cloud usage bucket");
        assert.ok(usage.buckets.some((b) => b.local === true && tokensOf(b) > 0), "Expected local usage bucket");
        return { totalTokens: ledger.totalTokens, cloudCalls: ledger.cloudCalls, wallClockMs: ledger.wallClockMs };
      }),
  },

  // T3-PW-16: F12 x F14 x F15 — Headerless cellgemma prose + correlated-majority trap + debate arbitration + minority dissent
  {
    id: "T3-PW-16",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        const headerless = buildHeaderlessSpecialistOutputs();
        const trap = buildCorrelatedMajorityTrap();
        let qwenCount = 0;

        const handler = (rec) => {
          if (rec.waveHint === "verify") {
            if (/Reconciled root cause|somaxconn|tcp_diag/i.test(rec.promptText)) {
              return { content: "### Key Findings\n- Verified reconciled root cause.\n### Verdict\nverified\n### Confidence\nhigh" };
            }
            return trap.minorityVerifySpec;
          }
          if (rec.waveHint === "debate" || rec.waveHint === "refine") {
            return {
              content: `### Key Findings\n- Reconciled root cause: ${trap.falsifyingEvidenceMarker}\n- Preserved CXCL10 7.16x marker.\n### Verdict\nverified\n### Confidence\nhigh`,
            };
          }
          if (rec.model === "cellgemma") {
            return { content: headerless.cellgemmaProse };
          }
          if (rec.model.startsWith("qwen4")) {
            const spec = trap.majoritySpecs[qwenCount % trap.majoritySpecs.length];
            qwenCount += 1;
            return spec;
          }
          return trap.minoritySpec;
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);

        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", correlationGroup: "family:qwen", instructions: "Analyze cache/network latency." },
            { agentKey: "exec_2", correlationGroup: "family:qwen", instructions: "Analyze cache/network latency." },
            { agentKey: "exec_3", correlationGroup: "family:gemma", instructions: "Analyze kernel TCP backlog." },
            { agentKey: "exec_4", correlationGroup: "family:gemma", instructions: "Analyze headerless cellular QC stream." },
          ]),
          makePlanWave(
            [{ agentKey: "exec_3", verifyArtifactId: "A1", dependsOnArtifacts: ["A1"], instructions: "Verify A1 claim." }],
            "Blinded verification of majority A1",
            "verify",
          ),
          SYNTH_WAVE,
        );
        fleet.leadMock.setSynthesizeHandler((rec) => {
          const pt = rec.promptText || "";
          const bullets = [];
          if (pt.includes(trap.falsifyingEvidenceMarker) && /contradicted/i.test(pt) && /opposing=/i.test(pt)) {
            bullets.push(`- Rejected the correlated Qwen Redis-eviction prior; ${trap.falsifyingEvidenceMarker}`);
          }
          if (pt.includes("CXCL10") && pt.includes("7.16x")) {
            bullets.push(
              "- Preserved headerless specialist observation: CXCL10 expression rises 7.16x exclusively in interferon-primed macrophages.",
            );
          }
          if (bullets.length === 0) {
            bullets.push("- Missing falsifier and specialist evidence in synthesis prompt.");
          }
          return {
            content: [
              "## Arbitrated Root Cause",
              ...bullets,
              "## Remediation",
              /net\.core\.somaxconn/i.test(pt)
                ? "- Raise `net.core.somaxconn` >= 4096 and validate replicate cohort."
                : "- Review unresolved cache metrics.",
            ].join("\n"),
          };
        });

        const started = await client.startRun({
          commandId: "t3-pw-16",
          sessionId,
          prompt: "Extract headerless cellgemma prose and arbitrate correlated-majority trap via debate.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4-uncensored", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            strategy: "adaptive",
            verificationPolicy: "auto",
            maxWaves: 6,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 40_000 });
        assert.ok(["completed", "partial"].includes(run.status), `Expected terminal status, got ${run.status}`);

        const cellArt = run.blackboard.find((a) => a.modelId === "cellgemma");
        assert.ok(cellArt, "Expected headerless cellgemma artifact");
        assert.equal(cellArt.extractionMethod, "prose-fallback");
        assertStructuredClaimsPresent(cellArt, 2, { requireClaimsField: true });

        assert.equal(run.claimPool.effectiveIndependentFamilies, 2, "4 models across qwen+gemma must discount to 2 families");
        assert.ok(run.waves.some((w) => w.kind === "debate"), "Contradiction must trigger targeted debate wave");
        assert.ok(fleet.leadMock.capturedSynthesizePrompts.length >= 1, "Expected Lead synthesis prompt");
        assertUnsharedEvidencePreserved(
          fleet.leadMock.capturedSynthesizePrompts[0],
          [trap.falsifyingEvidenceMarker, "CXCL10", "FLAWED_MAJORITY_PRIOR", /contradicted/i, /opposing=/i],
          { label: "t3-pw-16-synth-prompt" },
        );
        assertUnsharedEvidencePreserved(run.synthesis, [trap.falsifyingEvidenceMarker, "CXCL10"], {
          label: "t3-pw-16-minority-survival",
        });
        assertAntiFragmentationSynthesis(run.synthesis, run.blueprint.executors.map((e) => e.callsign));
        return {
          effectiveFamilies: run.claimPool.effectiveIndependentFamilies,
          waves: run.waves.map((w) => w.kind),
        };
      }),
  },

  // T3-PW-17: F15 x F16 — qwen4 reasoning_content exhaustion + Wave-2 malformed JSON + extractive problem-space fallback
  {
    id: "T3-PW-17",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        let qwenCalls = 0;
        const handler = (rec) => {
          if (rec.model === "qwen4") {
            qwenCalls += 1;
            if (qwenCalls === 1) {
              return {
                content: "",
                reasoningContent: "Exhausting initial thinking budget before final token...",
                finishReason: "length",
                promptTokens: 100,
                completionTokens: 2048,
              };
            }
            return {
              content: [
                "### Key Findings",
                "- PRIVATELY_OBSERVED_EVIDENCE: Socket descriptor leak in src/socket.mjs:44 causes ECONNRESET.",
                "### Uncertainties",
                "- Check epoll fd cap under sustained burst.",
                "### Confidence",
                "high",
              ].join("\n"),
              finishReason: "stop",
              promptTokens: 220,
              completionTokens: 60,
            };
          }
          if (rec.waveHint === "verify") {
            return { content: "### Key Findings\n- Verified src/socket.mjs:44 leak.\n### Verdict\nverified\n### Confidence\nhigh" };
          }
          return {
            content: "### Key Findings\n- Confirmed fd growth correlates with keepalive pool in src/pool.mjs:19.\n### Confidence\nhigh",
          };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);

        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Diagnose socket leak." },
            { agentKey: "exec_2", instructions: "Diagnose pool keepalive." },
          ]),
        );
        fleet.leadMock.injectMalformedJsonOnce("Plain prose without JSON in Wave 2.");
        fleet.leadMock.injectMalformedJsonOnce("Still non-JSON in Wave 2.");
        fleet.leadMock.setSynthesizeHandler(() => ({ status: 500, errorMessage: "Synthesis backend 500" }));

        const started = await client.startRun({
          commandId: "t3-pw-17",
          sessionId,
          prompt: "Recover from qwen4 thinking exhaustion, Wave-2 malformed planner JSON, and Lead synthesis 500.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            strategy: "adaptive",
            verificationPolicy: "strict",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 40_000 });
        assert.ok(["completed", "partial"].includes(run.status));

        const qwenReqs = fleet.calderonMock.capturedRequests.filter((r) => r.model === "qwen4");
        assert.ok(qwenReqs.length >= 2, "Expected qwen4 retry after reasoning exhaustion");
        assert.ok(
          qwenReqs.some(
            (r) =>
              r.body?.chat_template_kwargs?.enable_thinking === false ||
              r.body?.continue_final_message === true ||
              r.body?.reasoning_effort === "none",
          ),
          "Recovery request must disable thinking or continue final message",
        );

        assert.equal(run.synthesisCoherence?.passed, true);
        assertAntiFragmentationSynthesis(run.synthesis, run.blueprint.executors.map((e) => e.callsign));
        assertUnsharedEvidencePreserved(run.synthesis, ["src/socket.mjs:44"], { label: "t3-pw-17-extractive" });
        return { status: run.status, qwenAttempts: qwenReqs.length, synthLen: run.synthesis.length };
      }),
  },

  // T3-PW-18: F16 x F17 — 1x24GB degraded NVML + oversized model guard (huge36g rejected without dispatch) + 400/422 response_format strip
  {
    id: "T3-PW-18",
    run: async () => {
      const calderonModels = [...DEFAULT_CALDERON_MODELS, OVERSIZED_MODEL_PRESETS.huge36g];
      const fleet = await startMockFleet({
        initialGpus: DEGRADED_SINGLE_GPU_24GB,
        calderonModels,
      });
      const srv = await spawnIsolatedServer({ fakeBinDir: fleet.fakeBinDir });
      try {
        const leadAcct = await srv.client.upsertProviderAccount({
          id: "api-lead-oracle",
          upsert: true,
          name: "Cloud Lead Oracle",
          providerId: "api",
          apiKind: "openai",
          apiBaseUrl: fleet.leadMock.openaiBaseUrl,
          apiKey: "mock-lead-key",
          defaultModelId: "muse-wonder-full-1.0",
          customModels: ["muse-wonder-full-1.0"],
        });
        const calderonAcct = await srv.client.upsertProviderAccount({
          id: "api-calderon-local",
          upsert: true,
          name: "Calderon (1x24GB Degraded)",
          providerId: "api",
          apiKind: "openai",
          apiBaseUrl: fleet.calderonMock.openaiBaseUrl,
          defaultModelId: "qwen4",
          customModels: calderonModels.map((m) => m.id),
        });
        const catalog = await srv.client.getOrchestratorModels({ refresh: true });
        assert.equal(catalog.hardware.gpuCount, 1);
        assert.equal(catalog.hardware.totalGpuVramMiB, 24564);

        await srv.client.createProject({ cwd: srv.workspaceDir });
        const session = await srv.client.createSession({
          cwd: srv.workspaceDir,
          providerId: "api",
          accountId: leadAcct.id,
          modelId: "muse-wonder-full-1.0",
        });
        const sessionId = session.sessionId || session.id;

        // Part A: 1x24GB + 400 unsupported response_format stripped on retry -> cellgemma succeeds on GPU 0
        fleet.leadMock.setPlanHandler((rec, callNumber) => {
          if (callNumber === 1) {
            return { status: 400, errorMessage: "Unsupported parameter: response_format json_schema" };
          }
          if (callNumber === 2) {
            return makePlanWave([{ agentKey: "exec_1", instructions: "Run cellgemma on degraded 1x24GB." }]);
          }
          return SYNTH_WAVE;
        });
        const rA = await srv.client.startRun({
          commandId: "t3-pw-18-a",
          sessionId,
          prompt: "Strip 400 response_format and run cellgemma on degraded 1x24GB.",
          config: {
            orchestrator: { providerId: "api", accountId: leadAcct.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: calderonAcct.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
          },
        });
        const { run: runA } = await srv.client.waitForRunTerminal(rA.run.runId, { timeoutMs: 25_000 });
        assert.equal(runA.status, "completed");
        assert.ok(fleet.leadMock.capturedPlanRequests.length >= 2);
        assert.ok(fleet.leadMock.capturedPlanRequests[0].responseFormat !== null);
        assert.equal(fleet.leadMock.capturedPlanRequests[1].responseFormat, null);
        assert.deepEqual(allDispatchesOf(runA)[0].gpuIds, [0]);

        // Part B: 1x24GB constrained VRAM + 422 response_format strip + OVERSIZED_MODEL_PRESETS.huge36g rejected without dispatch
        fleet.setGpuState([
          {
            index: 0,
            name: "NVIDIA GeForce RTX 4090",
            memoryUsedMiB: 18_000,
            memoryTotalMiB: 24564,
            utilizationPct: 70,
            temperatureC: 55,
            powerDrawW: 190,
          },
        ]);
        await srv.client.getOrchestratorModels({ refresh: true });
        fleet.leadMock.resetMetrics();
        fleet.leadMock.setPlanHandler((rec, callNumber) => {
          if (callNumber === 1) {
            return { status: 422, errorMessage: "Unprocessable entity: response_format not supported" };
          }
          if (callNumber === 2) {
            return makePlanWave([{ agentKey: "exec_1", instructions: "Attempt oversized huge36g." }]);
          }
          return SYNTH_WAVE;
        });
        const beforeHugeRequests = fleet.calderonMock.requests.filter((r) => r.model === OVERSIZED_MODEL_PRESETS.huge36g.id).length;
        assert.equal(beforeHugeRequests, 0);

        const rB = await srv.client.startRun({
          commandId: "t3-pw-18-b",
          sessionId,
          prompt: "Reject OVERSIZED_MODEL_PRESETS.huge36g on constrained 1x24GB without wire dispatch after 422 retry.",
          config: {
            orchestrator: { providerId: "api", accountId: leadAcct.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: calderonAcct.id, modelId: OVERSIZED_MODEL_PRESETS.huge36g.id, executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            executorTimeoutMs: 15_000,
          },
        });
        const { run: runB } = await srv.client.waitForRunTerminal(rB.run.runId, { timeoutMs: 45_000 });
        assert.ok(["failed", "partial"].includes(runB.status), `Expected clean rejection for oversized huge36g, got ${runB.status}`);
        assert.ok(fleet.leadMock.capturedPlanRequests.length >= 2);
        assert.ok(fleet.leadMock.capturedPlanRequests[0].responseFormat !== null);
        assert.equal(fleet.leadMock.capturedPlanRequests[1].responseFormat, null);
        const afterHugeRequests = fleet.calderonMock.requests.filter((r) => r.model === OVERSIZED_MODEL_PRESETS.huge36g.id).length;
        assert.equal(afterHugeRequests, 0, "Oversized huge36g must be rejected before wire dispatch");
        return { gpuCount: catalog.hardware.gpuCount, runBStatus: runB.status };
      } finally {
        await srv.close();
        await fleet.close();
      }
    },
  },

  // T3-PW-19: F17 x F18 — 80C thermal guard + >30s stale telemetry + BoundedFleetPoller circuit breaker + <2s fleet bound
  {
    id: "T3-PW-19",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // 1. Bounded /api/companion/fleet < 2s even with 10s-stalled peer
        fleet.laptopMock.setDelayMs(10_000);
        const t0 = Date.now();
        const snap = await client.getFleet({ refresh: true, timeoutMs: 6_000 });
        const fleetElapsedMs = Date.now() - t0;
        assertFleetSnapshotBounded({ snapshot: snap, elapsedMs: fleetElapsedMs }, 2_000, { minGpus: 2 });

        // 2. >30s stale peer telemetry (45_000ms) vs fresh 79C Calderon -> prefers fresh Calderon
        fleet.laptopMock.setDelayMs(0);
        fleet.laptopMock.setStale(45_000);
        fleet.setGpuState(THERMAL_79C_GPUS);
        await client.getOrchestratorModels({ refresh: true });
        fleet.laptopMock.resetMetrics();

        const rStale = await client.startRun({
          commandId: "t3-pw-19-stale",
          sessionId,
          prompt: "Prefer fresh 79C Calderon over 45s-stale peer.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const { run: staleRun } = await client.waitForRunTerminal(rStale.run.runId);
        assert.equal(staleRun.status, "completed");
        assert.notEqual(allDispatchesOf(staleRun)[0].hostId, "r15a22e08", "45s-stale peer must be skipped");

        // 3. 80C thermal guard on Calderon offloads to fresh peer
        fleet.laptopMock.setStale(0);
        fleet.setGpuState(THERMAL_80C_GPUS);
        await client.getOrchestratorModels({ refresh: true });
        fleet.calderonMock.resetMetrics();
        fleet.laptopMock.resetMetrics();

        const rThermal = await client.startRun({
          commandId: "t3-pw-19-80c",
          sessionId,
          prompt: "Offload away from 80C Calderon GPUs to fresh cool peer.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const { run: thermalRun } = await client.waitForRunTerminal(rThermal.run.runId);
        assert.equal(thermalRun.status, "completed");
        assert.equal(fleet.calderonMock.requests.length, 0, "80C Calderon must receive 0 dispatches");
        assert.equal(allDispatchesOf(thermalRun)[0].hostId, "r15a22e08");

        // 4. Calderon cools to 79C, peer suffers 503 burst -> opens breaker & fails over to Calderon
        fleet.setGpuState(THERMAL_79C_GPUS);
        await client.getOrchestratorModels({ refresh: true });
        for (let i = 0; i < 6; i += 1) fleet.laptopMock.enqueueStatus(503, "peer 503 burst");
        fleet.leadMock.enqueuePlan(makePlanWave([{ agentKey: "exec_1", instructions: "Fail over on peer 503 burst." }]), SYNTH_WAVE);

        const rBreaker = await client.startRun({
          commandId: "t3-pw-19-breaker",
          sessionId,
          prompt: "Trip peer circuit breaker on 503 burst and fail over to cool Calderon.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" }],
            verificationPolicy: "off",
          },
        });
        const { run: breakerRun } = await client.waitForRunTerminal(rBreaker.run.runId);
        assert.equal(breakerRun.status, "completed");
        assert.ok(fleet.calderonMock.requests.length >= 1, "Failover must complete on Calderon");
        const breakerDispatch = allDispatchesOf(breakerRun)[0];
        assert.match(breakerDispatch.placementReason || "", /^failover-breaker:/i, "Expected failover-breaker placement");

        // Follow-up run preferring R15A22E08 must skip peer with 0 requests while circuit is open
        fleet.laptopMock.resetMetrics();
        fleet.calderonMock.resetMetrics();
        fleet.leadMock.enqueuePlan(makePlanWave([{ agentKey: "exec_1", instructions: "Skip open-breaker peer." }]), SYNTH_WAVE);
        const rFollow = await client.startRun({
          commandId: "t3-pw-19-follow",
          sessionId,
          prompt: "Confirm open breaker skips failed peer on subsequent run.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" }],
            verificationPolicy: "off",
          },
        });
        const { run: followRun } = await client.waitForRunTerminal(rFollow.run.runId);
        assert.equal(followRun.status, "completed");
        assert.equal(fleet.laptopMock.requests.length, 0, "Open breaker must send 0 requests to tripped peer");
        assert.ok(fleet.calderonMock.requests.length >= 1);
        return { fleetElapsedMs, thermalHost: allDispatchesOf(thermalRun)[0].hostId, failoverReason: breakerDispatch.placementReason };
      }),
  },

  // T3-PW-20: F12 x F13 x F15 — <=20K cellgemma priority truncation + multimodal Wave-1 blinding + coherence gate repair pass
  {
    id: "T3-PW-20",
    run: async () =>
      withCluster(async ({ fleet, srv, client, cluster, sessionId }) => {
        await writeFile(join(srv.workspaceDir, "panel.png"), PNG_1X1_STUB);
        const CLUE_1 = "PRIVATELY_OBSERVED_EVIDENCE: CLUE_COMPACT_1_MM in src/vision.mjs:14";
        const CLUE_2 = "PRIVATELY_OBSERVED_EVIDENCE: CLUE_COMPACT_2_MED in src/parser.mjs:27";
        const art1 = buildMiddleBandArtifact({ clue: CLUE_1, targetLength: 12_200, label: "vis" });
        const art2 = buildMiddleBandArtifact({ clue: CLUE_2, targetLength: 12_200, label: "med" });

        const handler = (rec, idx) => {
          if (rec.model === "qwen4") {
            const hasReadImage =
              Array.isArray(rec.tools) &&
              rec.tools.some((t) => (t?.function?.name ?? t?.name) === "read_image");
            const hasToolResult = Array.isArray(rec.messages) && rec.messages.some((m) => m?.role === "tool");
            if (hasReadImage && !hasToolResult) {
              return {
                content: null,
                toolCalls: [{ id: `call_img_${idx}`, name: "read_image", arguments: JSON.stringify({ path: "panel.png" }) }],
              };
            }
            return { content: art1 };
          }
          if (rec.model === "medgemma") return { content: art2 };
          return { content: "### Key Findings\n- Cellgemma compact synthesis verified CLUE_COMPACT_1_MM and CLUE_COMPACT_2_MED.\n### Confidence\nhigh" };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);

        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", mode: "read-only", instructions: "Inspect panel.png visually for anomalies." },
            { agentKey: "exec_2", mode: "pure-inference", instructions: "Analyze parser trace independently." },
          ]),
          makePlanWave([
            { agentKey: "exec_3", mode: "pure-inference", dependsOnArtifacts: ["A1", "A2"], instructions: "Integrate A1 and A2 under 16K context." },
          ]),
          SYNTH_WAVE,
        );
        let synthAttempt = 0;
        fleet.leadMock.setSynthesizeHandler(() => {
          synthAttempt += 1;
          if (synthAttempt === 1) {
            return {
              content: "### A1 · QWEN4\n- Vision note.\n### A2 · MEDGEMMA\n- Parser note.",
            };
          }
          return {
            content: [
              "## Integrated Multimodal & Parser Root Cause",
              "- Integrated `CLUE_COMPACT_1_MM` (`src/vision.mjs:14`) and `CLUE_COMPACT_2_MED` (`src/parser.mjs:27`) without per-agent fragmentation.",
              "## Verification Summary",
              "- Compact 16K specialist retained both middle-band clues cleanly.",
            ].join("\n"),
          };
        });

        const started = await client.startRun({
          commandId: "t3-pw-20",
          sessionId,
          prompt: "Verify multimodal Wave-1 blinding, 16K cellgemma priority truncation, and coherence repair pass.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "read-only" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            workspaceAccess: "read-only",
            maxWaves: 5,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 40_000 });
        assert.equal(run.status, "completed");

        const allReqs = [...fleet.calderonMock.capturedRequests, ...fleet.laptopMock.capturedRequests];
        const qwenWave1 = allReqs.filter(
          (r) => r.model === "qwen4" && r.waveHint === "wave1-or-independent",
        );
        const qwenVisionWave1 = qwenWave1.filter((r) => r.hasVisionPayload);
        assert.ok(qwenVisionWave1.length >= 1, "Expected multimodal array messages on Wave-1 qwen4");
        assertWave1Blinded(qwenVisionWave1, ["CLUE_COMPACT_2_MED"], { minRequests: 1, label: "t3-pw-20-mm-blinded" });

        const medWave1 = allReqs.filter(
          (r) => r.model === "medgemma" && r.waveHint === "wave1-or-independent",
        );
        assertWave1Blinded(medWave1, ["CLUE_COMPACT_1_MM"], { minRequests: 1, label: "t3-pw-20-med-blinded" });

        const cellReq = fleet.calderonMock.capturedRequests.find(
          (r) => r.model === "cellgemma" && r.waveHint === "dependent-dispatch",
        );
        assert.ok(cellReq, "Expected Wave-2 cellgemma dependent dispatch");
        assert.ok(cellReq.promptText.length <= 12_000, `Expected <= 12000 char compact prompt, got ${cellReq.promptText.length}`);
        assertUnsharedEvidencePreserved(cellReq.promptText, ["CLUE_COMPACT_1_MM", "CLUE_COMPACT_2_MED"], {
          label: "t3-pw-20-cellgemma-compact",
        });

        assert.equal(fleet.leadMock.synthesizeCalls, 2);
        assert.equal(run.synthesisCoherence?.repaired, true);
        assert.equal(run.synthesisCoherence?.passed, true);
        assertAntiFragmentationSynthesis(run.synthesis, run.blueprint.executors.map((e) => e.callsign));
        return { cellPromptChars: cellReq.promptText.length, repaired: run.synthesisCoherence.repaired };
      }),
  },

  // T3-PW-21: F14 x F16 x F19 — Zero-row calibration cold-start + tight maxTotalTokens squeeze + issues-found refine without starving synthesis
  {
    id: "T3-PW-21",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        const beforeCal = await client.request("/api/orchestrator/calibration");
        assert.equal(beforeCal.status, 200);
        assert.equal(beforeCal.json.calibrations.length, 0, "Fresh server must start with 0 calibration rows");

        const handler = (rec) => {
          if (rec.waveHint === "verify") {
            if (/Added bounds check|src\/index\.mjs:19/i.test(rec.promptText)) {
              return {
                content: "### Key Findings\n- Verified bounds fix.\n### Verdict\nverified\n### Confidence\nhigh",
                promptTokens: 120,
                completionTokens: 40,
              };
            }
            return {
              content: JSON.stringify({
                verdict: "issues-found",
                rationale: "Draft omits empty-input bounds check at src/index.mjs:19.",
                keyFindings: ["Missing bounds check at src/index.mjs:19."],
                counterexamples: ["processBatch([]) throws TypeError"],
                confidence: "high",
              }),
              promptTokens: 140,
              completionTokens: 60,
            };
          }
          if (rec.waveHint === "refine") {
            return {
              content: "### Key Findings\n- Added bounds check at src/index.mjs:19 and verified.\n### Verdict\nverified\n### Confidence\nhigh",
              promptTokens: 140,
              completionTokens: 50,
            };
          }
          return {
            content: "### Key Findings\n- PRIVATELY_OBSERVED_EVIDENCE: Batch parser stalls at src/index.mjs:10.\n### Confidence\nmedium",
            promptTokens: 120,
            completionTokens: 45,
          };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);

        // Cold-start Wave 1 -> Lead attempts premature SYNTH_WAVE -> engine overrides with verify -> issues-found -> refine -> synth
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Audit batch parser." }]),
          SYNTH_WAVE,
          SYNTH_WAVE,
          SYNTH_WAVE,
        );
        fleet.leadMock.setSynthesizeHandler(() => ({
          content: [
            "## Refined Root Cause & Fix",
            "- Resolved batch stall at `src/index.mjs:10` and added missing empty-input bounds guard at `src/index.mjs:19` after cross-family verification.",
            "## Budget Integrity",
            "- Completed bounded refinement and synthesis within tight `maxTotalTokens: 4800` ceiling.",
          ].join("\n"),
          promptTokens: 180,
          completionTokens: 60,
        }));

        const started = await client.startRun({
          commandId: "t3-pw-21",
          sessionId,
          prompt: "Cold-start calibration verification and bounded issues-found refinement under tight 4800-token squeeze.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            strategy: "adaptive",
            verificationPolicy: "auto",
            maxWaves: 5,
            maxTotalTokens: 4_800,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 40_000 });
        assert.equal(run.status, "completed", `Expected completed without budget starvation, got ${run.status} (${run.failure})`);
        assert.ok(run.waves.some((w) => w.kind === "verify"), "Cold-start must trigger verify wave");
        assert.ok(run.waves.some((w) => w.kind === "refine"), "issues-found must trigger refine wave");
        assert.equal(run.budgetLedger.exceeded, false);
        assertBudgetLedgerThreeAxis(run, { maxTotalTokens: 4_800, expectCloudCalls: true });
        assertAntiFragmentationSynthesis(run.synthesis, run.blueprint.executors.map((e) => e.callsign));
        assertUnsharedEvidencePreserved(run.synthesis, ["src/index.mjs:10", "src/index.mjs:19"], {
          label: "t3-pw-21-synth",
        });

        const afterCal = await client.request("/api/orchestrator/calibration");
        assert.equal(afterCal.status, 200);
        assert.ok(afterCal.json.calibrations.length >= 1, "Verified run must populate calibration table");
        return { tokens: run.budgetLedger.totalTokens, calibrations: afterCal.json.calibrations.length };
      }),
  },

  // T3-PW-22: F13 x F18 x F19 — Workspace-write Harbor bugfix + SSE orchestrator-run frames + /api/companion/orchestrator/runs & synthesis.md parity
  {
    id: "T3-PW-22",
    run: async () => {
      const ws = createHarborBugfixWorkspace({ initializeGit: true });
      try {
        return await withCluster({ serverOptions: { workspaceDir: ws.workspaceDir } }, async ({ fleet, srv, client, cluster, sessionId }) => {
          const sse = await client.openEventsSse({ timeoutMs: 15_000 });
          try {
            const handler = (rec, idx) => {
              if (rec.model === "qwen4") {
                const hasRead = Array.isArray(rec.tools) && rec.tools.some((t) => (t?.function?.name ?? t?.name) === "read_file");
                const hasWrite = Array.isArray(rec.tools) && rec.tools.some((t) => (t?.function?.name ?? t?.name) === "write_file");
                const toolCount = Array.isArray(rec.messages) ? rec.messages.filter((m) => m?.role === "tool").length : 0;
                if (hasRead && toolCount === 0) {
                  return {
                    content: null,
                    toolCalls: [{ id: `call_r_${idx}`, name: "read_file", arguments: JSON.stringify({ path: "src/stats.mjs" }) }],
                  };
                }
                if (hasWrite && toolCount === 1) {
                  return {
                    content: null,
                    toolCalls: [
                      {
                        id: `call_w_${idx}`,
                        name: "write_file",
                        arguments: JSON.stringify({ path: "src/stats.mjs", content: ws.fixedSource }),
                      },
                    ],
                  };
                }
                return {
                  content: "### Key Findings\n- PRIVATELY_OBSERVED_EVIDENCE: Fixed numeric sort comparator in src/stats.mjs:6.\n### Files Modified\n- src/stats.mjs\n### Confidence\nhigh",
                };
              }
              return {
                content: "### Key Findings\n- PRIVATELY_OBSERVED_EVIDENCE: Confirmed test/stats.test.mjs numeric median assertions.\n### Confidence\nhigh",
              };
            };
            fleet.calderonMock.setHandler(handler);
            fleet.laptopMock.setHandler(handler);
            fleet.leadMock.enqueuePlan(
              makePlanWave([
                { agentKey: "exec_1", mode: "workspace-write", instructions: "Fix src/stats.mjs." },
                { agentKey: "exec_2", mode: "pure-inference", instructions: "Review numeric median invariants." },
              ]),
              SYNTH_WAVE,
            );
            fleet.leadMock.setSynthesizeHandler(() => ({
              content: [
                "## Numeric Median Patch & Harbor Verification",
                "- Fixed lexicographic sort defect in `src/stats.mjs:6` and validated `test/stats.test.mjs` under strict Harbor gating.",
                "## Stream & Disk Parity",
                "- Verified SSE frames, companion run summary, and persisted `synthesis.md`.",
              ].join("\n"),
            }));

            const started = await client.startRun({
              commandId: "t3-pw-22",
              sessionId,
              prompt: "Execute Harbor workspace-write bugfix and verify SSE, companion runs, and synthesis.md parity.",
              config: {
                orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
                executors: [
                  { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "workspace-write" },
                  { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "medgemma", executionMode: "pure-inference" },
                ],
                verificationPolicy: "off",
                workspaceAccess: "workspace-write",
                harborPolicy: "strict",
                harborTestCommand: ["node", "--test", "test/math.test.mjs", "test/stats.test.mjs"],
              },
            });
            const runId = started.run.runId;
            const { run } = await client.waitForRunTerminal(runId, { timeoutMs: 35_000 });
            assert.equal(run.status, "completed");
            assert.equal(run.harborSummary?.status, "passed");
            assert.equal(ws.runHiddenCheck().ok, true);

            await sse.waitUntil(
              () => sse.orchestratorRunEvents.some((e) => e.run?.runId === runId && e.run?.status === "completed"),
              10_000,
              "SSE completed frame",
            );
            const runEventsForId = sse.orchestratorRunEvents.filter((e) => e.run?.runId === runId);
            assert.ok(runEventsForId.length >= 2, "Expected real-time intermediate + terminal SSE frames");
            const terminalSse = runEventsForId.at(-1);
            assert.equal(terminalSse.run.synthesisPath, run.synthesisPath);
            assert.equal(terminalSse.run.budgetLedger?.totalTokens, run.budgetLedger?.totalTokens);

            const comp = await client.request("/api/companion/orchestrator/runs?limit=10");
            assert.equal(comp.status, 200);
            const summary = comp.json.runs.find((r) => r.runId === runId);
            assert.ok(summary, "Expected run in /api/companion/orchestrator/runs");
            assert.equal(summary.status, "completed");
            assert.equal(summary.harborSummary?.status, "passed");
            assert.equal(summary.budgetLedger?.totalTokens, run.budgetLedger?.totalTokens);

            assert.ok(run.synthesisPath, "Expected run.synthesisPath");
            const absSynth = join(srv.workspaceDir, run.synthesisPath);
            assert.ok(existsSync(absSynth), `Expected synthesis.md on disk at ${absSynth}`);
            const diskText = readFileSync(absSynth, "utf8");
            assert.equal(diskText.trim(), run.synthesis.trim(), "On-disk synthesis.md must match run.synthesis");
            assertBudgetLedgerThreeAxis(run, { expectCloudCalls: true });
            for (const d of allDispatchesOf(run)) {
              assertDispatchDtoShape(d, { requireF6Fields: true });
            }
            return { runId, sseFrames: runEventsForId.length, synthesisPath: run.synthesisPath };
          } finally {
            await sse.close();
          }
        });
      } finally {
        ws.cleanup();
      }
    },
  },
];
