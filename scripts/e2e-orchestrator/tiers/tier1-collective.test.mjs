import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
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
  buildHiddenProfileScenario,
  buildMiddleBandArtifact,
  createHarborBugfixWorkspace,
  verifyMiddleBandPlacement,
} from "../lib/fixtures.mjs";
import {
  DEFAULT_CALDERON_GPUS,
  DEFAULT_CALDERON_MODELS,
  DEFAULT_LAPTOP_MODELS,
  DEGRADED_SINGLE_GPU_24GB,
  OVERSIZED_MODEL_PRESETS,
  THERMAL_79C_GPUS,
  THERMAL_80C_GPUS,
  THERMAL_86C_GPUS,
  registerMockCluster,
  startMockFleet,
  waitUntil,
} from "../lib/mock-fleet.mjs";
import { spawnIsolatedServer } from "../lib/server-harness.mjs";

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

export const TIER1_COLLECTIVE_TESTS = [
  // ================= F12: Blinded Wave-1 Independence & Multi-Format Extraction =================
  {
    id: "T1-F12-01",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        const TOKEN_A = "BLIND_SECRET_ALPHA_9182";
        const TOKEN_B = "BLIND_SECRET_BETA_4721";

        fleet.calderonMock.setHandler((rec) => {
          if (rec.model === "qwen4") {
            return {
              content: `### Key Findings\n- Independent Qwen4 evidence ${TOKEN_A}.\n### Uncertainties\n- None.\n### Confidence\nhigh`,
            };
          }
          return {
            content: `### Key Findings\n- Independent MedGemma evidence ${TOKEN_B}.\n### Uncertainties\n- None.\n### Confidence\nhigh`,
          };
        });
        fleet.laptopMock.setHandler(() => ({
          content: `### Key Findings\n- Independent MedGemma evidence ${TOKEN_B}.\n### Uncertainties\n- None.\n### Confidence\nhigh`,
        }));

        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Analyze log stream A independently." },
            { agentKey: "exec_2", instructions: "Analyze log stream B independently." },
          ]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t1-f12-01",
          sessionId,
          prompt: "Run blinded Wave-1 independent analysis across Qwen4 and MedGemma.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");

        const wave1Dispatches = run.waves[0]?.dispatches || [];
        assert.equal(wave1Dispatches.length, 2);
        for (const d of wave1Dispatches) {
          assert.deepEqual(d.dependsOnArtifacts, [], "Wave-1 dispatches must have empty dependsOnArtifacts");
        }

        const qwenReqs = fleet.calderonMock.capturedRequests.filter((r) => r.waveHint !== "plan");
        const medReqs = fleet.laptopMock.capturedRequests.filter((r) => r.waveHint !== "plan");
        assertWave1Blinded(qwenReqs, [TOKEN_B], { minRequests: 1, label: "qwen4-wave1" });
        assertWave1Blinded(medReqs, [TOKEN_A], { minRequests: 1, label: "medgemma-wave1" });
        for (const r of [...qwenReqs, ...medReqs]) {
          assert.match(r.promptText, /INDEPENDENT EVIDENCE & ANTI-ANCHORING PROTOCOL/i);
        }
        return { checked: qwenReqs.length + medReqs.length };
      }),
  },
  {
    id: "T1-F12-02",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.setHandler(() => ({
          content: [
            "### Key Findings",
            "- Connection pool exhaustion occurs at 128 sockets in src/pool.mjs.",
            "- Keepalive timeout mismatches upstream proxy idle limit.",
            "### Uncertainties",
            "- Exact burst arrival rate during peak UTC hour requires packet capture.",
            "Confidence: medium",
          ].join("\n"),
        }));
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Analyze socket exhaustion." }]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t1-f12-02",
          sessionId,
          prompt: "Extract structured claims from standard Markdown headings.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        const art = run.blackboard[0];
        assert.equal(art.extractionMethod, "headings");
        assertStructuredClaimsPresent(art, 2, { requireClaimsField: true, minUncertainties: 1 });
        assert.equal(art.confidence, "medium");
        assert.equal(
          art.uncertainties.some((u) => /confidence/i.test(u)),
          false,
          "Confidence metadata line must not leak into uncertainties",
        );
        return { extractionMethod: art.extractionMethod, claims: art.claims.length };
      }),
  },
  {
    id: "T1-F12-03",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        const outputs = buildHeaderlessSpecialistOutputs();
        fleet.calderonMock.setHandler(() => ({
          content: outputs.medgemmaJsonHybrid,
        }));
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Evaluate exon 14 splice-donor variant." }]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t1-f12-03",
          sessionId,
          prompt: "Extract structured atomicClaims, uncertainties, and primary verdict=null from fenced JSON-hybrid output.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        const art = run.blackboard[0];
        assert.equal(art.extractionMethod, "json-block");
        assertStructuredClaimsPresent(art, 2, { requireClaimsField: true, minUncertainties: 1 });
        assert.ok(Array.isArray(art.atomicClaims) && art.atomicClaims.length >= 2);
        assert.equal(art.verdict, null, "Wave-1 primary artifact must keep verdict=null");
        assert.equal(art.confidence, "high");
        return { extractionMethod: art.extractionMethod, atomicClaims: art.atomicClaims.length };
      }),
  },
  {
    id: "T1-F12-04",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        const outputs = buildHeaderlessSpecialistOutputs();
        fleet.calderonMock.setHandler(() => ({
          content: outputs.cellgemmaProse,
        }));
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Run single-cell cluster QC analysis." }]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t1-f12-04",
          sessionId,
          prompt: "Extract structured claims from headerless CellGemma prose.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        const art = run.blackboard[0];
        assert.equal(art.extractionMethod, "prose-fallback");
        assertStructuredClaimsPresent(art, 2, { requireClaimsField: true, minUncertainties: 1 });
        assert.equal(art.confidence, "medium");
        return { extractionMethod: art.extractionMethod, claims: art.claims.length };
      }),
  },
  {
    id: "T1-F12-05",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        // Verify all non-upscaler selected executors are scheduled in Wave 1 without late participation,
        // and verify tool-trace read_file provenance is recorded in filesRead / evidenceSources.
        fleet.calderonMock.setHandler((rec, idx) => {
          const hasReadTool =
            Array.isArray(rec.tools) &&
            rec.tools.some((t) => (t?.function?.name ?? t?.name) === "read_file");
          const hasToolResult =
            Array.isArray(rec.messages) && rec.messages.some((m) => m?.role === "tool");
          if (hasReadTool && !hasToolResult) {
            return {
              content: null,
              toolCalls: [
                {
                  id: `call_read_${idx}`,
                  name: "read_file",
                  arguments: JSON.stringify({ path: "src/math.mjs" }),
                },
              ],
            };
          }
          return {
            content: [
              "### Key Findings",
              `- Verified ${rec.model} arithmetic helpers in src/math.mjs:1-12.`,
              "### Uncertainties",
              "- None.",
              "### Confidence",
              "high",
            ].join("\n"),
          };
        });

        // Explicit dual Wave-1 dispatch verifying clean team participation (no late Selected Team Participation
        // dispatch) and tool-trace read_file provenance; Wave-1 omission recovery is tested in T2-F16-05.
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", mode: "read-only", instructions: "Inspect src/math.mjs." },
            { agentKey: "exec_2", mode: "pure-inference", instructions: "Analyze math properties." },
          ]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t1-f12-05",
          sessionId,
          prompt: "Ensure all non-upscaler selected executors run in Wave 1 with read_file provenance.",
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
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.equal(run.waves[0]?.dispatches.length, 2, "Both selected executors must be scheduled in Wave 1");
        assert.equal(
          allDispatchesOf(run).some((d) => /Selected Team Participation/i.test(d.taskTitle || "")),
          false,
          "No late disconnected Selected Team Participation dispatch should appear",
        );
        const qwenArt = run.blackboard.find((a) => a.modelId === "qwen4");
        assert.ok(qwenArt, "Expected qwen4 artifact");
        const hasMathRef =
          (qwenArt.filesRead || []).some((f) => f.includes("src/math.mjs")) ||
          (qwenArt.evidenceSources || []).some((s) => String(s.locator || "").includes("src/math.mjs"));
        assert.ok(hasMathRef, "Expected src/math.mjs provenance recorded on artifact");
        return { wave1Count: run.waves[0].dispatches.length };
      }),
  },

  // ================= F13: Lossless Blackboard & Hidden-Profile Evidence =================
  {
    id: "T1-F13-01",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        const scenario = buildHiddenProfileScenario({ totalLength: 12_000 });
        fleet.calderonMock.setHandler((rec) => {
          if (rec.model === "qwen4") return { content: scenario.agents[0].artifactText };
          if (rec.model === "medgemma") return { content: scenario.agents[1].artifactText };
          return { content: scenario.agents[2].artifactText };
        });
        fleet.laptopMock.setHandler((rec) => {
          if (rec.model === "medgemma") return { content: scenario.agents[1].artifactText };
          return { content: scenario.agents[2].artifactText };
        });
        fleet.leadMock.setSynthesizeHandler((rec) => {
          const prompt = rec.promptText;
          const kept = scenario.expectedJointConclusionMarkers.filter((m) => prompt.includes(m));
          return {
            content: [
              "## Integrated Root Cause Analysis",
              `Combined unshared clues: ${kept.join(", ")}.`,
              "- Token rotation at 02:15 UTC coincided with idx_session_lease lock escalation and memory.high=22GiB OOM reclaim.",
              "## Remediation Plan",
              "- Stagger token rotation, restore concurrent index creation, and raise cgroup memory.high.",
            ].join("\n"),
            promptTokens: 320,
            completionTokens: 90,
          };
        });

        const started = await client.startRun({
          commandId: "t1-f13-01",
          sessionId,
          prompt: scenario.objective,
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.ok(["completed", "partial"].includes(run.status), `Expected terminal status, got ${run.status}`);
        assert.ok(fleet.leadMock.capturedSynthesizePrompts.length >= 1);
        assertUnsharedEvidencePreserved(
          fleet.leadMock.capturedSynthesizePrompts[0],
          scenario.expectedJointConclusionMarkers,
          { label: "synth-prompt-hidden-profile" },
        );
        assertUnsharedEvidencePreserved(
          run.synthesis,
          scenario.expectedJointConclusionMarkers,
          { label: "final-synthesis-hidden-profile" },
        );
        return { unsharedCount: run.claimPool?.unsharedEvidence?.length ?? 0 };
      }),
  },
  {
    id: "T1-F13-02",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        const CLUE_MID = "PRIVATELY_OBSERVED_EVIDENCE: Shard-9 WAL fsync stalled 4100ms in src/wal.mjs:88.";
        const bigArt = buildMiddleBandArtifact({
          clue: CLUE_MID,
          targetLength: 12_500,
          targetFraction: 0.52,
          header: "### Key Findings\n- High tail latency observed across storage nodes.",
          footer: "### Uncertainties\n- Re-check NVMe queue depth.\n### Confidence\nmedium",
          label: "wal",
        });
        const check = verifyMiddleBandPlacement(bigArt, CLUE_MID);
        assert.equal(check.ok, true);
        assert.equal(check.droppedByHeadTail2600, true);
        assert.equal(check.droppedByHeadTail6000, true);

        fleet.calderonMock.setHandler((rec) => {
          if (rec.model === "qwen4") return { content: bigArt };
          return {
            content: "### Key Findings\n- Correlated WAL stall with downstream checkpoint lock.\n### Confidence\nhigh",
          };
        });
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Inspect WAL logs." }]),
          makePlanWave([
            {
              agentKey: "exec_2",
              instructions: "Review Wave 1 WAL findings and verify root cause.",
              dependsOnArtifacts: ["A1"],
            },
          ]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t1-f13-02",
          sessionId,
          prompt: "Verify middle-band [40%,65%] evidence survives into Wave 2 plan and dependent executor.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxWaves: 4,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.ok(fleet.leadMock.capturedPlanPrompts.length >= 2);
        assertUnsharedEvidencePreserved(
          fleet.leadMock.capturedPlanPrompts[1],
          ["Shard-9 WAL fsync stalled 4100ms", "src/wal.mjs:88"],
          { label: "wave2-plan-prompt" },
        );
        const medWave2Req = fleet.calderonMock.capturedRequests.find(
          (r) => r.model === "medgemma" && r.waveHint === "dependent-dispatch",
        );
        assert.ok(medWave2Req, "Expected Wave-2 dependent dispatch to medgemma");
        assertUnsharedEvidencePreserved(
          medWave2Req.promptText,
          ["Shard-9 WAL fsync stalled 4100ms", "src/wal.mjs:88"],
          { label: "wave2-executor-wire" },
        );
        return { waves: run.waves.length };
      }),
  },
  {
    id: "T1-F13-03",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        const CLUE_A = "UNIQUE_CACHE_STALE_LOCATOR: Cache TTL drift at src/cache.mjs:44.";
        const CLUE_B = "UNIQUE_QUEUE_BACKPRESSURE: Worker channel overflow at src/queue.mjs:91.";
        fleet.calderonMock.setHandler((rec) => {
          if (rec.model === "qwen4") {
            return {
              content: [
                "### Key Findings",
                "- Shared observation: HTTP 504 spikes under burst load.",
                `- ${CLUE_A}`,
                "### Confidence",
                "high",
              ].join("\n"),
            };
          }
          return {
            content: [
              "### Key Findings",
              "- Shared observation: HTTP 504 spikes under burst load.",
              `- ${CLUE_B}`,
              "### Confidence",
              "high",
            ].join("\n"),
          };
        });
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Analyze caching layer." },
            { agentKey: "exec_2", instructions: "Analyze worker queue." },
          ]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t1-f13-03",
          sessionId,
          prompt: "Check atomic evidenceSources and unsharedEvidence retention across agents.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.ok(run.claimPool, "Expected run.claimPool");
        assert.ok(run.claimPool.unsharedEvidence.length >= 2, "Expected >= 2 unsharedEvidence items");
        assert.ok(run.claimPool.clusters.length >= 2, "Expected >= 2 claim clusters");
        const allSources = run.blackboard.flatMap((a) => (a.evidenceSources || []).map((s) => s.locator));
        assert.ok(allSources.some((l) => l.includes("src/cache.mjs:44")));
        assert.ok(allSources.some((l) => l.includes("src/queue.mjs:91")));
        assertUnsharedEvidencePreserved(
          fleet.leadMock.capturedPlanPrompts[1],
          ["src/cache.mjs:44", "src/queue.mjs:91"],
          { label: "plan-unshared-sources" },
        );
        return { unshared: run.claimPool.unsharedEvidence.length, clusters: run.claimPool.clusters.length };
      }),
  },
  {
    id: "T1-F13-04",
    run: async () => {
      const ws = createHarborBugfixWorkspace({ initializeGit: true });
      try {
        return await withCluster({ serverOptions: { workspaceDir: ws.workspaceDir } }, async ({ fleet, client, cluster, sessionId }) => {
          fleet.calderonMock.setHandler((rec, idx) => {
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
              content: [
                "### Key Findings",
                "- Fixed lexicographic sort comparator in src/stats.mjs:6 using numeric subtraction.",
                "### Files Modified",
                "- src/stats.mjs",
                "### Confidence",
                "high",
              ].join("\n"),
            };
          });
          fleet.leadMock.enqueuePlan(
            makePlanWave([{ agentKey: "exec_1", mode: "workspace-write", instructions: "Fix median bug in src/stats.mjs." }]),
            SYNTH_WAVE,
          );
          fleet.leadMock.setSynthesizeHandler(() => ({
            content: "## Bugfix Root Cause\nNumeric comparator applied to `src/stats.mjs:6`, passing `E_strict` Harbor tests.\n",
          }));

          const started = await client.startRun({
            commandId: "t1-f13-04",
            sessionId,
            prompt: "Read and fix src/stats.mjs with Harbor test verification.",
            config: {
              orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
              executors: [
                { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "workspace-write" },
              ],
              verificationPolicy: "off",
              workspaceAccess: "workspace-write",
              harborPolicy: "strict",
              harborTestCommand: ["node", "--test", "test/math.test.mjs", "test/stats.test.mjs"],
            },
          });
          const { run } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 30_000 });
          assert.equal(run.status, "completed");
          assert.equal(run.harborSummary?.status, "passed");
          assert.ok(fleet.leadMock.capturedSynthesizePrompts.length >= 1);
          assertUnsharedEvidencePreserved(fleet.leadMock.capturedSynthesizePrompts[0], ["src/stats.mjs"], {
            label: "harbor-synth-prompt",
          });
          const art = run.blackboard[0];
          assert.ok(art.filesRead?.includes("src/stats.mjs") || art.filesModified?.includes("src/stats.mjs"));
          assert.match(run.synthesis, /src\/stats\.mjs/);
          return { harborStatus: run.harborSummary.status };
        });
      } finally {
        ws.cleanup();
      }
    },
  },
  {
    id: "T1-F13-05",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        const handler = (rec) => {
          if (rec.model === "qwen4") {
            return {
              content: [
                "### Key Findings",
                "- PRIVATELY_OBSERVED_EVIDENCE: Token rotation at 02:15 UTC causes key skew in src/auth.mjs:15.",
                "### Confidence",
                "high",
              ].join("\n"),
            };
          }
          if (rec.model === "medgemma") {
            return {
              content: [
                "### Key Findings",
                "- PRIVATELY_OBSERVED_EVIDENCE: Migration v42 drops idx_session_lease in src/schema.mjs:42.",
                "### Confidence",
                "high",
              ].join("\n"),
            };
          }
          return {
            content: [
              "### Key Findings",
              "- PRIVATELY_OBSERVED_EVIDENCE: Kernel memory.high=22GiB stalls compaction in src/cgroup.mjs:88.",
              "### Confidence",
              "high",
            ].join("\n"),
          };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.setSynthesizeHandler(() => ({
          content: [
            "## Root Cause Integration",
            "- Auth rotation at 02:15 UTC (`src/auth.mjs:15`) coincided with idx_session_lease lock escalation (`src/schema.mjs:42`).",
            "- Kernel cgroup memory.high=22GiB (`src/cgroup.mjs:88`) amplified stall via OOM-reclaim during compaction.",
            "## Action Items",
            "- Reschedule token rotation and adjust memory.high threshold.",
          ].join("\n"),
        }));

        const started = await client.startRun({
          commandId: "t1-f13-05",
          sessionId,
          prompt: "Integrate three disjoint specialist file-located clues and verify unsharedEvidenceRecall.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.ok(run.synthesisCoherence, "Expected synthesisCoherence report");
        assert.equal(run.synthesisCoherence.passed, true);
        assert.ok(
          run.synthesisCoherence.unsharedEvidenceRecall >= 0.5,
          `Expected unsharedEvidenceRecall >= 0.5, got ${run.synthesisCoherence.unsharedEvidenceRecall}`,
        );
        assert.ok(run.synthesisPath, "synthesisPath must be populated");
        const absSynth = join(srv.workspaceDir, run.synthesisPath);
        assert.ok(existsSync(absSynth), `synthesis.md must exist on disk at ${absSynth}`);
        const diskText = readFileSync(absSynth, "utf8");
        assertUnsharedEvidencePreserved(diskText, ["src/auth.mjs:15", "src/schema.mjs:42", "src/cgroup.mjs:88"], {
          label: "disk-synthesis",
        });
        return { recall: run.synthesisCoherence.unsharedEvidenceRecall };
      }),
  },

  // ================= F14: Correlation-Discounted Pooling & Selective Verification =================
  {
    id: "T1-F14-01",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        const sharedClaim = "Database connection pool leak in src/db.mjs:55 causes 503 exhaustion.";
        fleet.calderonMock.setHandler(() => ({
          content: `### Key Findings\n- ${sharedClaim}\n### Confidence\nhigh`,
        }));

        // Run A: Same gemma lineage (medgemma + cellgemma)
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Diagnose 503 outage." },
            { agentKey: "exec_2", instructions: "Diagnose 503 outage." },
          ]),
          SYNTH_WAVE,
        );
        const runARes = await client.startRun({
          commandId: "t1-f14-01-gemma",
          sessionId,
          prompt: "Pool same-family medgemma + cellgemma.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run: runA } = await client.waitForRunTerminal(runARes.run.runId);
        assert.equal(runA.status, "completed");
        assert.equal(runA.claimPool.effectiveIndependentFamilies, 1, "medgemma + cellgemma share gemma lineage");
        const clusterA = runA.claimPool.clusters.find((c) => c.supportingArtifactIds.length === 2);
        assert.ok(clusterA, "Expected pooled cluster across both artifacts");
        assert.ok(
          clusterA.effectiveSupport < 2.0,
          `Expected same-family effectiveSupport < 2.0, got ${clusterA.effectiveSupport}`,
        );

        // Run B: Cross-family (qwen4 + medgemma)
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Diagnose 503 outage." },
            { agentKey: "exec_2", instructions: "Diagnose 503 outage." },
          ]),
          SYNTH_WAVE,
        );
        const runBRes = await client.startRun({
          commandId: "t1-f14-01-cross",
          sessionId,
          prompt: "Pool cross-family qwen4 + medgemma.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run: runB } = await client.waitForRunTerminal(runBRes.run.runId);
        assert.equal(runB.status, "completed");
        assert.equal(runB.claimPool.effectiveIndependentFamilies, 2);
        return { sameFamilySupport: clusterA.effectiveSupport, crossFamilies: runB.claimPool.effectiveIndependentFamilies };
      }),
  },
  {
    id: "T1-F14-02",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        // adaptive + auto must NOT silently bypass verification on cold-start / unshared / uncertain claims.
        const handler = (rec) => {
          if (rec.waveHint === "verify") {
            return {
              content: "### Key Findings\n- Verified A1 root cause.\n### Verdict\nverified\n### Confidence\nhigh",
            };
          }
          return {
            content: [
              "### Key Findings",
              "- PRIVATELY_OBSERVED_EVIDENCE: Unverified cache eviction race in src/cache.mjs:19.",
              "### Uncertainties",
              "- Needs independent confirmation.",
              "### Confidence",
              "low",
            ].join("\n"),
          };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Analyze cache race." }]),
          SYNTH_WAVE, // Lead attempts premature synthesize in Wave 2!
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t1-f14-02",
          sessionId,
          prompt: "Verify adaptive + auto closes silent zero-verification bypass.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            strategy: "adaptive",
            verificationPolicy: "auto",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.ok(
          run.waves.some((w) => w.kind === "verify"),
          `Expected adaptive+auto to override premature synthesize with verify wave, got kinds=${run.waves.map((w) => w.kind).join(",")}`,
        );
        return { waveKinds: run.waves.map((w) => w.kind) };
      }),
  },
  {
    id: "T1-F14-03",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        const handler = (rec) => {
          if (rec.waveHint === "verify") {
            return {
              content: "```json\n{\"verdict\":\"verified\",\"rationale\":\"Checked candidate artifact.\",\"keyFindings\":[\"Candidate claim holds.\"],\"confidence\":\"high\"}\n```",
            };
          }
          return {
            content: "### Key Findings\n- Author secret marker SECRET_LOGIC_MARKER_7741 in src/app.mjs:10.\n### Confidence\nhigh",
          };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        // First Wave-2 plan tries invalid self-verification (exec_1 verifying A1 authored by exec_1);
        // parseWaveDecision rejects it, nudges Lead, and second Wave-2 plan assigns cross-family exec_2 (medgemma).
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Initial draft." }]),
          makePlanWave(
            [{ agentKey: "exec_1", verifyArtifactId: "A1", dependsOnArtifacts: ["A1"], instructions: "Self-verify A1." }],
            "Invalid self verify",
            "verify",
          ),
          makePlanWave(
            [{ agentKey: "exec_2", verifyArtifactId: "A1", dependsOnArtifacts: ["A1"], instructions: "Cross-family verify A1." }],
            "Valid cross-family verify",
            "verify",
          ),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t1-f14-03",
          sessionId,
          prompt: "Enforce author-blinded cross-family verification.",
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
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.ok(fleet.leadMock.planCalls >= 3, "Self-verification plan must be rejected and retried");

        const verifyReq = [...fleet.calderonMock.capturedRequests, ...fleet.laptopMock.capturedRequests].find(
          (r) => r.waveHint === "verify",
        );
        assert.ok(verifyReq, "Expected wire verify request");
        assert.equal(verifyReq.model, "medgemma", "Verifier must be cross-family medgemma");
        assert.match(verifyReq.promptText, /## BLINDED ADVERSARIAL VERIFICATION TARGET/i);
        assert.match(verifyReq.promptText, /Candidate/i);
        assert.equal(/QWEN4/i.test(verifyReq.promptText), false, "Verifier prompt must blind target author callsign");
        return { planCalls: fleet.leadMock.planCalls, verifierModel: verifyReq.model };
      }),
  },
  {
    id: "T1-F14-04",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        const handler = (rec) => {
          if (rec.waveHint === "verify") {
            const isRefined = /A3|A4|Refined|Added empty-input guard/i.test(rec.promptText);
            if (isRefined) {
              return { content: "### Key Findings\n- Verified refined patch.\n### Verdict\nverified\n### Confidence\nhigh" };
            }
            return {
              content: JSON.stringify({
                verdict: "issues-found",
                rationale: "Missing edge-case guard for empty input.",
                keyFindings: ["Empty array input causes unhandled NaN output."],
                counterexamples: ["median([]) throws or returns NaN"],
                confidence: "high",
              }),
            };
          }
          if (rec.waveHint === "refine") {
            return {
              content: "### Key Findings\n- Added empty-input guard and verified all branches.\n### Verdict\nverified\n### Confidence\nhigh",
            };
          }
          return {
            content: "### Key Findings\n- Initial implementation drafted.\n### Confidence\nmedium",
          };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Draft solution." }]),
          makePlanWave(
            [{ agentKey: "exec_2", verifyArtifactId: "A1", dependsOnArtifacts: ["A1"], instructions: "Verify A1." }],
            "Cross-family verification",
            "verify",
          ),
          SYNTH_WAVE, // Lead attempts premature synthesize after issues-found -> engine forces refine!
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t1-f14-04",
          sessionId,
          prompt: "Trigger follow-up refine wave on issues-found verification verdict.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            strategy: "adaptive",
            verificationPolicy: "auto",
            maxWaves: 5,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.ok(
          run.waves.some((w) => w.kind === "refine"),
          `Expected refine wave after issues-found verdict, got kinds=${run.waves.map((w) => w.kind).join(",")}`,
        );
        return { waveKinds: run.waves.map((w) => w.kind) };
      }),
  },
  {
    id: "T1-F14-05",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        const trap = buildCorrelatedMajorityTrap();
        let qwenCount = 0;
        const handler = (rec) => {
          if (rec.waveHint === "verify") {
            if (/Reconciled root cause|tcp_diag|somaxconn/i.test(rec.promptText)) {
              return { content: "### Key Findings\n- Verified grounded counterevidence.\n### Verdict\nverified\n### Confidence\nhigh" };
            }
            return trap.minorityVerifySpec;
          }
          if (rec.waveHint === "debate" || rec.waveHint === "refine") {
            return {
              content: `### Key Findings\n- Reconciled root cause: ${trap.falsifyingEvidenceMarker}\n### Verdict\nverified\n### Confidence\nhigh`,
            };
          }
          if (rec.model === "qwen4") {
            const spec = trap.majoritySpecs[qwenCount % trap.majoritySpecs.length];
            qwenCount += 1;
            return spec;
          }
          return trap.minoritySpec;
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);

        const plans = trap.makePlanWaves();
        fleet.leadMock.enqueuePlan(plans.wave1, plans.wave2, SYNTH_WAVE);
        fleet.leadMock.setSynthesizeHandler(() => ({
          content: [
            "## Root Cause Resolution",
            `- Rejected correlated cache-eviction prior; ${trap.falsifyingEvidenceMarker}`,
            "## Kernel Tuning",
            "- Increase `net.core.somaxconn` >= 4096.",
          ].join("\n"),
        }));

        const started = await client.startRun({
          commandId: "t1-f14-05",
          sessionId,
          prompt: "Arbitrate correlated majority trap against grounded minority falsifier.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            strategy: "adaptive",
            verificationPolicy: "auto",
            maxWaves: 5,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.ok(["completed", "partial"].includes(run.status), `Expected terminal status, got ${run.status}`);
        assert.ok(fleet.leadMock.capturedSynthesizePrompts.length >= 1);
        assertUnsharedEvidencePreserved(fleet.leadMock.capturedSynthesizePrompts[0], [trap.falsifyingEvidenceMarker], {
          label: "trap-synth-prompt",
        });
        assert.ok(run.claimPool.faultLines.length >= 1, "Expected fault line recorded on contradiction");
        assertUnsharedEvidencePreserved(run.synthesis, [trap.falsifyingEvidenceMarker], {
          label: "minority-dissent-preserved",
        });
        return { faultLines: run.claimPool.faultLines.length };
      }),
  },

  // ================= F15: Fault-Line Arbitration, Cross-Inhibitory Stopping & Coherent Synthesis =================
  {
    id: "T1-F15-01",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        fleet.leadMock.setSynthesizeHandler(() => ({
          content: [
            "## Root Cause Analysis",
            "Authentication token expiry skew triggered cascading retries across workers.",
            "## Verification & Next Steps",
            "Pin NTP drift checks and widen jitter window.",
          ].join("\n"),
        }));

        const started = await client.startRun({
          commandId: "t1-f15-01",
          sessionId,
          prompt: "Produce coherent problem-space synthesis.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        const callsigns = run.blueprint.executors.map((e) => e.callsign);
        assertAntiFragmentationSynthesis(run.synthesis, callsigns);
        assert.equal(run.synthesisCoherence?.passed, true);
        assert.ok(run.synthesisCoherence.fragmentationRiskScore < 0.45);
        return { risk: run.synthesisCoherence.fragmentationRiskScore };
      }),
  },
  {
    id: "T1-F15-02",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        const handler = (rec) => {
          if (rec.waveHint === "verify") {
            if (/Arbitrated consensus|OCSP stapling/i.test(rec.promptText)) {
              return { content: "### Key Findings\n- Verified OCSP arbitration.\n### Verdict\nverified\n### Confidence\nhigh" };
            }
            return {
              content: JSON.stringify({
                verdict: "contradicted",
                rationale: "DNS lookup completes in 2ms; TLS handshake stalls on OCSP stapling.",
                keyFindings: ["Contradicted DNS hypothesis: TLS OCSP stapling is the real bottleneck."],
                counterexamples: ["dig +stats resolves in 2ms"],
                confidence: "high",
              }),
            };
          }
          if (rec.waveHint === "debate") {
            return {
              content: "### Key Findings\n- Arbitrated consensus: TLS OCSP stapling timeout resolved.\n### Verdict\nverified\n### Confidence\nhigh",
            };
          }
          return {
            content: "### Key Findings\n- Timeout is caused by DNS resolution failure in resolver.mjs.\n### Confidence\nhigh",
          };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Investigate timeout." }]),
          makePlanWave(
            [{ agentKey: "exec_2", verifyArtifactId: "A1", dependsOnArtifacts: ["A1"], instructions: "Verify DNS hypothesis." }],
            "Cross-family verification",
            "verify",
          ),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t1-f15-02",
          sessionId,
          prompt: "Trigger targeted debate wave on contradicted fault line.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            strategy: "adaptive",
            verificationPolicy: "auto",
            maxWaves: 5,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.ok(["completed", "partial"].includes(run.status));
        assert.ok(
          run.waves.some((w) => w.kind === "debate"),
          `Expected targeted debate wave on contradiction, got kinds=${run.waves.map((w) => w.kind).join(",")}`,
        );
        return { waveKinds: run.waves.map((w) => w.kind) };
      }),
  },
  {
    id: "T1-F15-03",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        // Cross-inhibitory early stopping when convergence reached & openFaultLines === 0 under maxWaves: 6
        const handler = () => ({
          content: [
            "### Key Findings",
            "- Database index idx_orders_created_at eliminates full table scan in src/orders.mjs:22.",
            "### Confidence",
            "high",
          ].join("\n"),
        });
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        let waveIdx = 0;
        fleet.leadMock.setPlanHandler(() => {
          waveIdx += 1;
          if (waveIdx === 1) {
            return makePlanWave([
              { agentKey: "exec_1", instructions: "Analyze orders query." },
              { agentKey: "exec_2", instructions: "Analyze orders query." },
            ]);
          }
          // Keep proposing redundant dispatch waves so CrossInhibitoryStoppingGuard must stop early!
          return makePlanWave([{ agentKey: "exec_1", dependsOnArtifacts: ["A1"], instructions: "Re-state findings." }]);
        });

        const started = await client.startRun({
          commandId: "t1-f15-03",
          sessionId,
          prompt: "Verify cross-inhibitory early stopping under maxWaves=6.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            strategy: "adaptive",
            verificationPolicy: "off",
            maxWaves: 6,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.ok(run.waves.length < 6, `Expected early stopping < 6 waves, ran ${run.waves.length}`);
        assert.equal(run.waves.some((w) => w.kind === "debate"), false, "No unnecessary debate waves when converged");
        return { waves: run.waves.length };
      }),
  },
  {
    id: "T1-F15-04",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        let synthAttempt = 0;
        fleet.leadMock.setSynthesizeHandler(() => {
          synthAttempt += 1;
          if (synthAttempt === 1) {
            return {
              content: "### A1 · QWEN4\n- Qwen4 report line.\n### A2 · MEDGEMMA\n- Medgemma report line.",
            };
          }
          return {
            content: "## Integrated Root Cause\nSynthesized findings across compute and schema diagnostics.\n## Next Steps\nApply patch.\n",
          };
        });
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Task 1." },
            { agentKey: "exec_2", instructions: "Task 2." },
          ]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t1-f15-04",
          sessionId,
          prompt: "Repair fragmented Lead synthesis via post-synthesis coherence gate.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.equal(fleet.leadMock.synthesizeCalls, 2);
        assert.equal(run.synthesisCoherence?.repaired, true);
        assert.equal(run.synthesisCoherence?.passed, true);
        assertAntiFragmentationSynthesis(run.synthesis, run.blueprint.executors.map((e) => e.callsign));
        return { synthesizeCalls: fleet.leadMock.synthesizeCalls };
      }),
  },
  {
    id: "T1-F15-05",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.setHandler((rec) => ({
          content: [
            "### Key Findings",
            `- ${rec.model} identified contention on src/lock.mjs:31.`,
            "### Uncertainties",
            "- Measure lock hold p99 under 64 threads.",
            "### Confidence",
            "high",
          ].join("\n"),
        }));
        fleet.leadMock.setSynthesizeHandler(() => ({ status: 500, errorMessage: "Synthesis backend 500" }));
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Analyze lock contention." },
            { agentKey: "exec_2", instructions: "Review lock timings." },
          ]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t1-f15-05",
          sessionId,
          prompt: "Fallback cleanly to problem-space extractive synthesis on Lead synthesis 500.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "partial");
        assert.equal(run.synthesisCoherence?.passed, true);
        assertAntiFragmentationSynthesis(run.synthesis, run.blueprint.executors.map((e) => e.callsign));
        assert.match(run.synthesis, /src\/lock\.mjs:31/);
        return { synthesisLen: run.synthesis.length };
      }),
  },

  // ================= F16: Control-Turn, Thinking-Budget & Non-JSON Resilience =================
  {
    id: "T1-F16-01",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.enqueueSpec(
          {
            content: "",
            reasoningContent: "Internal chain of thought consuming initial token budget...",
            finishReason: "length",
            promptTokens: 100,
            completionTokens: 2048,
          },
          {
            content: "### Key Findings\n- Recovered visible analysis after reasoning exhaustion.\n### Confidence\nhigh",
            finishReason: "stop",
            promptTokens: 250,
            completionTokens: 60,
          },
        );
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Analyze task with thinking recovery." }]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t1-f16-01",
          sessionId,
          prompt: "Recover from local qwen4 reasoning_content exhaustion.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed", `Expected recovery, got failure=${run.failure}`);
        assert.ok(fleet.calderonMock.requests.length >= 2);
        const retryReq = fleet.calderonMock.capturedRequests[1];
        const hasContinueOrSuppress =
          retryReq.body?.continue_final_message === true ||
          retryReq.body?.chat_template_kwargs?.enable_thinking === false ||
          retryReq.body?.reasoning_effort === "none";
        assert.ok(hasContinueOrSuppress, "Recovery request must disable thinking or continue final message");
        assert.match(run.blackboard[0].content, /Recovered visible analysis/);
        return { calderonAttempts: fleet.calderonMock.requests.length };
      }),
  },
  {
    id: "T1-F16-02",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        // Wave 1 succeeds; Wave 2 Lead returns non-JSON prose -> Convergence Controller recovers cleanly
        fleet.leadMock.enqueuePlan(makePlanWave([{ agentKey: "exec_1", instructions: "Wave 1 task." }]));
        fleet.leadMock.injectMalformedJsonOnce("Here is my analysis in plain prose without JSON.");
        fleet.leadMock.injectMalformedJsonOnce("Still prose, not JSON.");

        const started = await client.startRun({
          commandId: "t1-f16-02",
          sessionId,
          prompt: "Recover cleanly when Wave-2 planner outputs non-JSON prose.",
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
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.ok(["completed", "partial"].includes(run.status), `Expected terminal completed/partial, got ${run.status}`);
        assert.ok(run.waves.some((w) => w.kind === "verify"), "Convergence Controller should still dispatch strict verification");
        assert.ok(run.synthesis && run.synthesis.length > 20);
        return { status: run.status, waves: run.waves.map((w) => w.kind) };
      }),
  },
  {
    id: "T1-F16-03",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        // Wave-2 planner timeout under orchestratorTimeoutMs: 15_000 -> Convergence Controller fallback
        fleet.leadMock.enqueuePlan(makePlanWave([{ agentKey: "exec_1", instructions: "Wave 1 work." }]));
        fleet.leadMock.injectPlannerTimeoutOnce(17_000);
        fleet.leadMock.injectPlannerTimeoutOnce(17_000);

        const started = await client.startRun({
          commandId: "t1-f16-03",
          sessionId,
          prompt: "Handle Wave-2 planner timeout without stalling.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            strategy: "adaptive",
            verificationPolicy: "auto",
            orchestratorTimeoutMs: 15_000,
          },
        });
        const { run, elapsedMs } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 42_000 });
        assert.ok(["completed", "partial"].includes(run.status), `Expected non-stalled terminal status, got ${run.status}`);
        assert.ok(run.waves.some((w) => w.kind === "verify"), "Verification preserved on Wave-2 planner timeout fallback");
        return { status: run.status, elapsedMs };
      }),
  },
  {
    id: "T1-F16-04",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        // First plan request returns HTTP 400 rejecting response_format; runner strips response_format on retry
        fleet.leadMock.setPlanHandler((rec, callNumber) => {
          if (callNumber === 1) {
            return {
              status: 400,
              errorMessage: "Unsupported parameter: response_format json_schema is not supported",
            };
          }
          if (callNumber === 2) {
            return makePlanWave([{ agentKey: "exec_1", instructions: "Analyze after 400 parameter strip." }]);
          }
          return SYNTH_WAVE;
        });

        const started = await client.startRun({
          commandId: "t1-f16-04",
          sessionId,
          prompt: "Strip unsupported response_format after 400 error and recover.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.ok(fleet.leadMock.capturedPlanRequests.length >= 2);
        assert.ok(fleet.leadMock.capturedPlanRequests[0].responseFormat !== null);
        assert.equal(fleet.leadMock.capturedPlanRequests[1].responseFormat, null);
        return { planCalls: fleet.leadMock.planCalls };
      }),
  },
  {
    id: "T1-F16-05",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        // Malformed Wave-1 planner JSON triggers deterministic buildFallbackWave1Dispatches across selected team
        fleet.leadMock.injectMalformedJsonOnce("Sorry, I cannot output JSON right now.");
        fleet.leadMock.injectMalformedJsonOnce("Still not JSON.");
        fleet.leadMock.enqueuePlan(SYNTH_WAVE);

        const started = await client.startRun({
          commandId: "t1-f16-05",
          sessionId,
          prompt: "Fall back deterministically in Wave 1 without late Selected Team Participation.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.equal(run.waves[0]?.dispatches.length, 2);
        assert.equal(
          allDispatchesOf(run).some((d) => /Selected Team Participation/i.test(d.taskTitle || "")),
          false,
        );
        return { wave1Dispatches: run.waves[0].dispatches.length };
      }),
  },

  // ================= F17: GPU Headroom, 1x24GB Degraded & 80C Thermal Guard =================
  {
    id: "T1-F17-01",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        // Calderon GPUs have < 1536 MiB free VRAM (23100 / 24564 = 1464 MiB free) -> overflow to healthy R15A22E08
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 23100, memoryTotalMiB: 24564, utilizationPct: 80, temperatureC: 55, powerDrawW: 250 },
          { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 23100, memoryTotalMiB: 24564, utilizationPct: 80, temperatureC: 54, powerDrawW: 250 },
        ]);
        await client.getOrchestratorModels({ refresh: true });
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Run qwen4 respecting 1536 MiB VRAM margin." }]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t1-f17-01",
          sessionId,
          prompt: "Avoid Calderon when free VRAM < 1536 MiB safety margin and overflow to peer.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        const d = allDispatchesOf(run)[0];
        assertDispatchDtoShape(d, { requireF6Fields: true });
        assert.equal(d.hostId, "r15a22e08", `Expected overflow to r15a22e08 when Calderon <1536 MiB free, got ${d.hostId}`);
        assert.equal(fleet.calderonMock.requests.length, 0);
        assert.ok(fleet.laptopMock.requests.length >= 1);
        return { hostId: d.hostId, placementReason: d.placementReason };
      }),
  },
  {
    id: "T1-F17-02",
    run: async () =>
      withCluster({ fleetOptions: { initialGpus: DEGRADED_SINGLE_GPU_24GB } }, async ({ client, cluster, sessionId }) => {
        const catalog = await client.getOrchestratorModels({ refresh: true });
        assert.equal(catalog.hardware.gpuCount, 1);
        assert.equal(catalog.hardware.totalGpuVramMiB, 24564);

        const started = await client.startRun({
          commandId: "t1-f17-02",
          sessionId,
          prompt: "Place cellgemma on degraded 1x24GB GPU 0.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        const d = allDispatchesOf(run)[0];
        assert.deepEqual(d.gpuIds, [0]);
        return { gpuCount: catalog.hardware.gpuCount, gpuIds: d.gpuIds };
      }),
  },
  {
    id: "T1-F17-03",
    run: async () =>
      withCluster(
        { fleetOptions: { initialGpus: THERMAL_79C_GPUS }, registerOptions: { includeLaptop: false } },
        async ({ fleet, client, cluster, sessionId }) => {
          const started = await client.startRun({
            commandId: "t1-f17-03",
            sessionId,
            prompt: "Admit local Calderon placement at 79C (below 80C guard).",
            config: {
              orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
              executors: [
                { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              ],
              verificationPolicy: "off",
              executionRegime: "direct-single",
            },
          });
          const { run } = await client.waitForRunTerminal(started.run.runId);
          assert.equal(run.status, "completed", `79C should be admitted locally, failure=${run.failure}`);
          assert.ok(fleet.calderonMock.requests.length >= 1);
          return { calderonCalls: fleet.calderonMock.requests.length };
        },
      ),
  },
  {
    id: "T1-F17-04",
    run: async () =>
      withCluster({ fleetOptions: { initialGpus: THERMAL_86C_GPUS } }, async ({ fleet, client, cluster, sessionId }) => {
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Execute qwen4 safely." }]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t1-f17-04",
          sessionId,
          prompt: "Evict/offload from 86C Calderon GPUs to cool R15A22E08.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        const d = allDispatchesOf(run)[0];
        assert.equal(d.hostId, "r15a22e08", `Expected offload to cool r15a22e08, got ${d.hostId}`);
        assert.equal(fleet.calderonMock.requests.length, 0);
        assert.ok(fleet.laptopMock.requests.length >= 1);
        return { hostId: d.hostId };
      }),
  },
  {
    id: "T1-F17-05",
    run: async () => {
      const calderonModels = [
        ...DEFAULT_CALDERON_MODELS.filter((m) => m.id !== "qwen4-long"),
        OVERSIZED_MODEL_PRESETS.qwen4Long29g,
      ];
      const laptopModels = [...DEFAULT_LAPTOP_MODELS, { ...OVERSIZED_MODEL_PRESETS.qwen4Long29g, id: "qwen4-long" }];
      const fleet = await startMockFleet({
        initialGpus: DEFAULT_CALDERON_GPUS,
        calderonModels,
        laptopModels,
      });
      const srv = await spawnIsolatedServer({ fakeBinDir: fleet.fakeBinDir });
      try {
        await registerMockCluster(srv.client, fleet, { includeLaptop: false });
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
          name: "Calderon (2x RTX 4090)",
          providerId: "api",
          apiKind: "openai",
          apiBaseUrl: fleet.calderonMock.openaiBaseUrl,
          defaultModelId: "qwen4",
          customModels: calderonModels.map((m) => m.id),
        });
        const laptopAcct = await srv.client.upsertProviderAccount({
          id: "api-mesh-r15a22e08",
          upsert: true,
          name: "R15A22E08 (12GB)",
          providerId: "api",
          apiKind: "openai",
          apiBaseUrl: fleet.laptopMock.openaiBaseUrl,
          defaultModelId: "qwen4",
          customModels: laptopModels.map((m) => m.id),
        });
        await srv.client.getOrchestratorModels({ refresh: true });
        await srv.client.createProject({ cwd: srv.workspaceDir });
        const session = await srv.client.createSession({
          cwd: srv.workspaceDir,
          providerId: "api",
          accountId: leadAcct.id,
          modelId: "muse-wonder-full-1.0",
        });
        const sessionId = session.sessionId || session.id;

        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Run 29GB qwen4-long context task." }]),
          SYNTH_WAVE,
        );
        const started = await srv.client.startRun({
          commandId: "t1-f17-05",
          sessionId,
          prompt: "Prefer 2x24GB 48GB Calderon for 29GB qwen4-long headroom.",
          config: {
            orchestrator: { providerId: "api", accountId: leadAcct.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: laptopAcct.id, modelId: "qwen4-long", executionMode: "pure-inference" },
              { providerId: "api", accountId: calderonAcct.id, modelId: "qwen4-long", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await srv.client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        const d = allDispatchesOf(run)[0];
        assert.notEqual(d.hostId, "r15a22e08", `Expected 2x24GB Calderon for 29GB model, got ${d.hostId}`);
        assert.equal(d.gpuIds?.length, 2, `Expected dual-GPU span on 2x24GB for 29GB model, got ${JSON.stringify(d.gpuIds)}`);
        return { hostId: d.hostId, gpuIds: d.gpuIds };
      } finally {
        await srv.close();
        await fleet.close();
      }
    },
  },

  // ================= F18: Bounded /api/companion/fleet, Stale Telemetry & Host Loss =================
  {
    id: "T1-F18-01",
    run: async () =>
      withCluster(async ({ fleet, client }) => {
        fleet.laptopMock.setDelayMs(10_000);
        const t0 = Date.now();
        const snapshot = await client.getFleet({ refresh: true, timeoutMs: 6_000 });
        const elapsedMs = Date.now() - t0;
        const verified = assertFleetSnapshotBounded({ snapshot, elapsedMs }, 2_500, { minGpus: 2 });
        return { elapsedMs: verified.elapsedMs, gpus: verified.gpus };
      }),
  },
  {
    id: "T1-F18-02",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        fleet.laptopMock.setStale(45_000);
        await client.getOrchestratorModels({ refresh: true });
        fleet.laptopMock.resetMetrics();

        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Execute qwen4 preferring fresh telemetry." }]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t1-f18-02",
          sessionId,
          prompt: "Refresh stale >30s peer telemetry and prefer fresh Calderon.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        const d = allDispatchesOf(run)[0];
        assert.notEqual(d.hostId, "r15a22e08", `Expected fresh Calderon over 45s-stale peer, got ${d.hostId}`);
        return { hostId: d.hostId, placementReason: d.placementReason };
      }),
  },
  {
    id: "T1-F18-03",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.enqueueStatus(409, "slot busy 1");
        fleet.calderonMock.enqueueStatus(409, "slot busy 2");
        fleet.calderonMock.enqueueSpec({ content: "### Key Findings\n- Recovered after 409 backoff.\n### Confidence\nhigh" });

        const started = await client.startRun({
          commandId: "t1-f18-03",
          sessionId,
          prompt: "Backoff/retry HTTP 409 without tripping host circuit breaker.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed", `Expected 409 recovery, failure=${run.failure}`);
        assert.ok(fleet.calderonMock.requests.length >= 3);

        const catalog = await client.getOrchestratorModels({ refresh: false });
        const calHost = (catalog.hardware.hosts || []).find((h) => h.locality === "local");
        assert.ok(calHost, "Expected local Calderon host telemetry");
        assert.equal(calHost.circuitState, "closed");
        assert.equal(calHost.circuitOpen, false);
        return { attempts: fleet.calderonMock.requests.length, circuitState: calHost.circuitState };
      }),
  },
  {
    id: "T1-F18-04",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        for (let i = 0; i < 6; i += 1) fleet.laptopMock.enqueueStatus(503, "R15A22E08 unavailable");
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Fail over cleanly to Calderon on 503." }]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t1-f18-04",
          sessionId,
          prompt: "Fail over from 503 peer host to healthy Calderon without stalling.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run, elapsedMs } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 20_000 });
        assert.equal(run.status, "completed");
        assert.ok(fleet.calderonMock.requests.length >= 1, "Calderon must complete failed-over dispatch");

        // Subsequent run preferring R15A22E08 must skip peer with 0 requests while circuit is open
        fleet.laptopMock.resetMetrics();
        fleet.calderonMock.resetMetrics();
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Run while peer circuit is open." }]),
          SYNTH_WAVE,
        );
        const follow = await client.startRun({
          commandId: "t1-f18-04-followup",
          sessionId,
          prompt: "Confirm open breaker routes away from failed peer without stalling.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run: followRun } = await client.waitForRunTerminal(follow.run.runId, { timeoutMs: 20_000 });
        assert.equal(followRun.status, "completed");
        assert.equal(fleet.laptopMock.requests.length, 0, "Open breaker must skip R15A22E08");
        assert.ok(fleet.calderonMock.requests.length >= 1);
        return { elapsedMs, followHost: allDispatchesOf(followRun)[0]?.hostId };
      }),
  },
  {
    id: "T1-F18-05",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        const sse = await client.openEventsSse({ timeoutMs: 15_000 });
        try {
          fleet.calderonMock.setHandler((rec) => {
            if (rec.waveHint === "verify") {
              return { content: "### Key Findings\n- Confirmed.\n### Verdict\nverified\n### Confidence\nhigh" };
            }
            return { content: "### Key Findings\n- Root cause isolated.\n### Confidence\nhigh" };
          });
          fleet.leadMock.enqueuePlan(
            makePlanWave([{ agentKey: "exec_1", instructions: "Wave 1 inspect." }]),
            makePlanWave(
              [{ agentKey: "exec_2", verifyArtifactId: "A1", dependsOnArtifacts: ["A1"], instructions: "Verify A1." }],
              "Verify",
              "verify",
            ),
            SYNTH_WAVE,
          );

          const started = await client.startRun({
            commandId: "t1-f18-05",
            sessionId,
            prompt: "Verify SSE orchestrator-run and /api/companion/orchestrator/runs parity.",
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
          const runId = started.run.runId;
          const { run } = await client.waitForRunTerminal(runId);
          assert.equal(run.status, "completed");

          await sse.waitUntil(
            () => sse.orchestratorRunEvents.some((e) => e.run?.runId === runId && e.run?.status === "completed"),
            10_000,
            "SSE terminal event",
          );
          const terminalSse = sse.orchestratorRunEvents.findLast(
            (e) => e.run?.runId === runId && e.run?.status === "completed",
          );
          assert.equal(terminalSse.run.claimPool?.effectiveIndependentFamilies, run.claimPool?.effectiveIndependentFamilies);

          const comp = await client.request("/api/companion/orchestrator/runs?limit=10");
          assert.equal(comp.status, 200);
          const summary = comp.json.runs.find((r) => r.runId === runId);
          assert.ok(summary, "Run must appear in /api/companion/orchestrator/runs");
          assert.equal(summary.status, "completed");
          assert.equal(summary.budgetLedger?.totalTokens, run.budgetLedger?.totalTokens);
          return { runId, totalTokens: summary.budgetLedger?.totalTokens };
        } finally {
          await sse.close();
        }
      }),
  },

  // ================= F19: Matched-Budget 3-Axis Ledger, Causal Emergence & Hygiene =================
  {
    id: "T1-F19-01",
    run: async () =>
      withCluster(async ({ client, cluster, sessionId }) => {
        const started = await client.startRun({
          commandId: "t1-f19-01",
          sessionId,
          prompt: "Verify 3-axis matched-budget ledger on hybrid cloud+local run.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        const metrics = assertBudgetLedgerThreeAxis(run, {
          requirePositiveTokens: true,
          requirePositiveLatency: true,
          expectCloudCalls: true,
        });
        return metrics;
      }),
  },
  {
    id: "T1-F19-02",
    run: async () =>
      withCluster(async ({ srv, fleet, client, cluster, sessionId }) => {
        // Causal emergence traceability: Wave-1 independent outputs vs verify/refine delta vs final synthesis
        const handler = (rec) => {
          if (rec.waveHint === "verify") {
            if (/Added null check|src\/handler\.mjs:18/i.test(rec.promptText)) {
              return { content: "### Key Findings\n- Verified null check fix.\n### Verdict\nverified\n### Confidence\nhigh" };
            }
            return {
              content: JSON.stringify({
                verdict: "issues-found",
                rationale: "Draft missed null check on empty payload.",
                keyFindings: ["Missing null check in src/handler.mjs:18."],
                counterexamples: ["handler(null) throws TypeError"],
                confidence: "high",
              }),
            };
          }
          if (rec.waveHint === "refine") {
            return {
              content: "### Key Findings\n- Added null check in src/handler.mjs:18 and verified.\n### Verdict\nverified\n### Confidence\nhigh",
            };
          }
          return {
            content: "### Key Findings\n- PRIVATELY_OBSERVED_EVIDENCE: Payload parsing slow in src/handler.mjs:12.\n### Confidence\nmedium",
          };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Audit handler.mjs." }]),
          makePlanWave(
            [{ agentKey: "exec_2", verifyArtifactId: "A1", dependsOnArtifacts: ["A1"], instructions: "Verify A1." }],
            "Cross-family check",
            "verify",
          ),
          SYNTH_WAVE,
        );
        fleet.leadMock.setSynthesizeHandler(() => ({
          content: [
            "## Root Cause & Emergent Fix",
            "- Wave 1 localized latency at `src/handler.mjs:12`; cross-family verification caught missing null guard at `src/handler.mjs:18`, resolved in refinement.",
            "## Verification Status",
            "- Confirmed safe on null input.",
          ].join("\n"),
        }));

        const started = await client.startRun({
          commandId: "t1-f19-02",
          sessionId,
          prompt: "Trace causal emergence from Wave 1 through verify/refine to synthesis.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            strategy: "adaptive",
            verificationPolicy: "auto",
            maxWaves: 5,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.ok(run.waves[0]?.dispatches.length >= 1);
        assert.ok(run.waves.some((w) => w.kind === "verify"));
        assert.ok(run.waves.some((w) => w.kind === "refine"));
        assert.ok(run.blackboard.every((a) => Array.isArray(a.atomicClaims)));
        assert.ok(run.claimPool && Array.isArray(run.claimPool.unsharedEvidence));
        assert.equal(run.synthesisCoherence?.passed, true);
        assert.match(run.synthesis, /src\/handler\.mjs:12/);
        assert.match(run.synthesis, /src\/handler\.mjs:18/);
        return { waves: run.waves.map((w) => w.kind) };
      }),
  },
  {
    id: "T1-F19-03",
    run: async () =>
      withCluster(async ({ client, cluster, sessionId }) => {
        const started = await client.startRun({
          commandId: "t1-f19-03",
          sessionId,
          prompt: "Verify /api/usage accounting consistency across cloud and local models.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");

        const usage = await client.getUsage({ days: 1 });
        assert.ok(Array.isArray(usage.buckets) && usage.buckets.length >= 1);
        const tokensOf = (b) => (b.promptTokens ?? 0) + (b.outputTokens ?? 0);
        const hasCloudBucket = usage.buckets.some((b) => b.local === false && tokensOf(b) > 0);
        const hasLocalBucket = usage.buckets.some((b) => b.local === true && tokensOf(b) > 0);
        assert.ok(hasCloudBucket, "Expected cloud usage bucket with local=false");
        assert.ok(hasLocalBucket, "Expected local/tailnet usage bucket with local=true");
        return { bucketCount: usage.buckets.length };
      }),
  },
  {
    id: "T1-F19-04",
    run: async (ctx) => {
      // Verify opaque-box hygiene across ALL .mjs files under ctx.suiteRoot (zero static/dynamic
      // @ancilla/daemon, @ancilla/server, or packages/(daemon|server) imports/requires) plus attribution:check exit 0
      const mjsFiles = [];
      const walk = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === "node_modules" || entry.name === ".git") continue;
          const full = join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.isFile() && entry.name.endsWith(".mjs")) mjsFiles.push(full);
        }
      };
      walk(ctx.suiteRoot);
      assert.ok(mjsFiles.length >= 10, `Expected >= 10 .mjs files under suiteRoot, found ${mjsFiles.length}`);

      const internalTargetRe = /@ancilla\/(?:daemon|server)|packages\/(?:daemon|server)/;
      const importSpecPatterns = [
        /\bfrom\s*["'`]([^"'`]+)["'`]/g,
        /^\s*import\s*["'`]([^"'`]+)["'`]/gm,
        /\bimport\s*\(([^)]+)\)/g,
        /\brequire\s*\(([^)]+)\)/g,
      ];
      for (const filePath of mjsFiles) {
        const raw = readFileSync(filePath, "utf8");
        const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
        for (const re of importSpecPatterns) {
          re.lastIndex = 0;
          let m;
          while ((m = re.exec(stripped)) !== null) {
            assert.equal(
              internalTargetRe.test(m[1]),
              false,
              `${filePath} must remain opaque-box without internal daemon/server import/require: ${m[0]}`,
            );
          }
        }
      }

      const attrOut = execFileSync(process.execPath, [join(ctx.repoRoot, "scripts", "lib", "attribution.mjs")], {
        cwd: ctx.repoRoot,
        encoding: "utf8",
        stdio: "pipe",
      });
      return { attributionChecked: true, scannedFiles: mjsFiles.length, outputLen: attrOut.length };
    },
  },
  {
    id: "T1-F19-05",
    run: async () =>
      withCluster(async ({ client, cluster, sessionId }) => {
        const started = await client.startRun({
          commandId: "t1-f19-05",
          sessionId,
          prompt: "Check budgetLedger cost breakdown and limits completeness.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxTotalTokens: 50_000,
            maxCostUsd: 2.0,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.equal(run.budgetLedger.maxTotalTokens, 50_000);
        assert.equal(run.budgetLedger.maxCostUsd, 2.0);
        assert.equal(run.budgetLedger.exceeded, false);
        assert.ok(run.budgetLedger.estimatedCostUsd > 0, "Cloud Lead must accrue > $0 estimatedCostUsd");
        assert.ok(run.resilience?.costBreakdown, "Expected resilience.costBreakdown");
        assert.ok(run.resilience.costBreakdown.coordinationCalls >= 2);
        assert.ok(run.resilience.costBreakdown.primaryCalls >= 1);
        return {
          estimatedCostUsd: run.budgetLedger.estimatedCostUsd,
          costBreakdown: run.resilience.costBreakdown,
        };
      }),
  },
];
