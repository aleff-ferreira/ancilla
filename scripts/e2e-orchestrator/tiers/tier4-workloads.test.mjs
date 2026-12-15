import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertDispatchDtoShape,
  assertHardwareDtoShape,
  assertNegligiblePlacementOverhead,
  assertPaidLeadInvariance,
  assertValidRunView,
} from "../lib/contracts.mjs";
import { registerMockCluster, startMockFleet, waitUntil } from "../lib/mock-fleet.mjs";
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

function makePlanWave(dispatches, waveGoal = "Execute wave") {
  return {
    action: "dispatch",
    waveGoal,
    thought: "Dispatch workload wave.",
    dispatches: dispatches.map((d) => ({
      agentKey: d.agentKey,
      taskTitle: d.taskTitle || `Task for ${d.agentKey}`,
      instructions: d.instructions || `Analyze workload item for ${d.agentKey}`,
      mode: d.mode || "pure-inference",
      dependsOnArtifacts: d.dependsOnArtifacts || [],
      verifyArtifactId: d.verifyArtifactId ?? null,
      expectedOutput: d.expectedOutput ?? "Findings",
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
  thought: "All workload waves completed cleanly.",
  dispatches: [],
  synthesisGuidance: "Produce final structured engineering synthesis.",
  convergenceAssessment: "converged",
  missionChecklist: [],
  hypotheses: [],
};

function allDispatchesOf(run) {
  return (run.waves || []).flatMap((w) => w.dispatches || []);
}

export const TIER4_TESTS = [
  {
    id: "T4-WL-01",
    run: async () =>
      withCluster(async ({ fleet, srv, client, cluster, sessionId }) => {
        // Multi-Wave Code Audit & Patch (muse Lead + dual qwen4 text-only + cellgemma read-only + workspace-write + Harbor)
        fleet.calderonMock.setModelDelayMs("qwen4", 180);
        fleet.leadMock.enqueuePlan(
          makePlanWave(
            [
              { agentKey: "exec_1", mode: "read-only", instructions: "Audit src/math.mjs add/clamp invariants." },
              { agentKey: "exec_2", mode: "read-only", instructions: "Audit test/math.test.mjs edge cases." },
              { agentKey: "exec_3", mode: "pure-inference", instructions: "Assess numeric boundary specification." },
            ],
            "Wave 1: Parallel Code & Boundary Audit",
          ),
          makePlanWave(
            [
              {
                agentKey: "exec_1",
                mode: "workspace-write",
                instructions: "Verify workspace math suite cleanly with no regressions.",
                dependsOnArtifacts: ["A1", "A2", "A3"],
              },
            ],
            "Wave 2: Verified Patch & Harbor Check",
          ),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t4-wl-01",
          sessionId,
          prompt: "Multi-wave code audit and verified patch check on workspace-sample.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "workspace-write" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "read-only" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            workspaceAccess: "workspace-write",
            harborPolicy: "strict",
            harborTestCommand: ["node", "--test", "test/math.test.mjs"],
            maxWaves: 4,
            maxParallel: 4,
          },
        });
        const { run, elapsedMs } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 45_000 });
        assertValidRunView(run, { expectTerminal: true });
        assert.equal(run.status, "completed");
        assert.equal(run.waves.length, 2);
        assert.ok((fleet.calderonMock.perModelPeakConcurrency.qwen4 || 0) >= 2, "Dual text-only qwen4 must run concurrently");
        for (const d of allDispatchesOf(run)) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
        }
        assert.ok(run.synthesisPath && existsSync(join(srv.workspaceDir, run.synthesisPath)));
        const ev = await client.getRunEvents(started.run.runId);
        assert.ok(ev.harborRuns.length >= 1 && ev.harborRuns[0].status === "passed", `Expected Harbor status "passed", got ${ev.harborRuns[0]?.status}`);
        return { elapsedMs, waves: run.waves.length, qwenPeak: fleet.calderonMock.perModelPeakConcurrency.qwen4 };
      }),
  },
  {
    id: "T4-WL-02",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Biomedical + General Mixed Inference Burst (medgemma + qwen4 + cellgemma across Calderon 2x4090 + R15A22E08 overflow)
        fleet.calderonMock.setDelayMs(200);
        fleet.laptopMock.setDelayMs(150);
        fleet.leadMock.enqueuePlan(
          makePlanWave(
            [
              { agentKey: "exec_1", instructions: "Analyze transcriptomics markers A." },
              { agentKey: "exec_2", instructions: "Analyze clinical cohort summary B." },
              { agentKey: "exec_3", instructions: "Synthesize code pipeline C." },
              { agentKey: "exec_4", instructions: "Cross-check biomarker ontology D." },
              { agentKey: "exec_5", instructions: "Evaluate differential expression E." },
            ],
            "Wave 1: Mixed Biomedical & General Burst",
          ),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t4-wl-02",
          sessionId,
          prompt: "Execute 5-way biomedical + general inference burst across Calderon 2x4090 and R15A22E08.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxParallel: 6,
          },
        });
        const { run, elapsedMs } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 45_000 });
        assertValidRunView(run, { expectTerminal: true });
        assert.equal(run.status, "completed");
        assert.ok(fleet.calderonMock.requests.length >= 2, "Calderon must serve multiple burst tasks");
        assert.ok(fleet.laptopMock.requests.length >= 1, "R15A22E08 must handle burst overflow");
        assert.ok(
          fleet.calderonMock.peakConcurrency >= 2,
          `Calderon must run burst tasks concurrently, got peak=${fleet.calderonMock.peakConcurrency}`,
        );
        const events = [];
        for (const r of [...fleet.calderonMock.requests, ...fleet.laptopMock.requests]) {
          if (typeof r.startedAt === "number") {
            events.push({ t: r.startedAt, delta: 1 });
            events.push({ t: typeof r.endedAt === "number" ? r.endedAt : Date.now(), delta: -1 });
          }
        }
        events.sort((a, b) => (a.t !== b.t ? a.t - b.t : a.delta - b.delta));
        let curConcurrency = 0;
        let combinedPeak = 0;
        for (const ev of events) {
          curConcurrency += ev.delta;
          if (curConcurrency > combinedPeak) combinedPeak = curConcurrency;
        }
        assert.ok(combinedPeak >= 3, `Expected combined multi-host concurrency >= 3, got ${combinedPeak}`);
        assert.ok(elapsedMs < 900, `Expected parallel wall-clock elapsedMs < 900 (serial floor 900ms), got ${elapsedMs}ms`);
        for (const d of allDispatchesOf(run)) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
        }
        return {
          elapsedMs,
          calderonCalls: fleet.calderonMock.requests.length,
          laptopCalls: fleet.laptopMock.requests.length,
          calderonPeak: fleet.calderonMock.peakConcurrency,
          combinedPeak,
        };
      }),
  },
  {
    id: "T4-WL-03",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Thermal Spike + Mid-Run R15A22E08 Disconnect Recovery (mixed pure-inference + workspace-write + Harbor check)
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 20000, memoryTotalMiB: 24564, utilizationPct: 96, temperatureC: 86, powerDrawW: 410 },
          { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 1024, memoryTotalMiB: 24564, utilizationPct: 12, temperatureC: 46, powerDrawW: 60 },
        ]);
        await client.getOrchestratorModels({ refresh: true });
        fleet.calderonMock.enqueueStatus(409, "transient thermal contention");
        fleet.calderonMock.setDelayMs(120);
        fleet.laptopMock.setDelayMs(500);

        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", mode: "pure-inference", instructions: "Peer task on R15A22E08 before drop" },
            { agentKey: "exec_2", mode: "workspace-write", instructions: "Verify math.mjs workspace cleanly" },
            { agentKey: "exec_3", mode: "pure-inference", instructions: "Compact cellgemma analysis on cool GPU 1" },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t4-wl-03",
          sessionId,
          prompt: "Recover cleanly from Calderon thermal spike, 409 contention, and mid-run R15A22E08 disconnect.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "workspace-write" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            workspaceAccess: "workspace-write",
            harborPolicy: "strict",
            harborTestCommand: ["node", "--test", "test/math.test.mjs"],
            maxParallel: 4,
          },
        });
        await waitUntil(() => fleet.laptopMock.inFlight >= 1, 10_000, "laptopMock in-flight before disconnect");
        fleet.laptopMock.goOffline();

        const { run, elapsedMs } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 45_000 });
        assertValidRunView(run, { expectTerminal: true });
        assert.ok(["completed", "partial"].includes(run.status), `Expected non-stalled completion/partial, got ${run.status}`);
        const completedDispatches = allDispatchesOf(run).filter((d) => d.status === "completed");
        assert.ok(completedDispatches.length >= 2, `Expected >= 2 completed dispatches, got ${completedDispatches.length}`);
        for (const d of completedDispatches) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
        }
        const cellgemmaDispatch = completedDispatches.find((d) => d.modelId === "cellgemma");
        assert.ok(cellgemmaDispatch, "Expected completed cellgemma dispatch");
        assert.ok(
          cellgemmaDispatch.gpuIds.includes(1) && !cellgemmaDispatch.gpuIds.includes(0),
          `cellgemma must avoid hot 86C GPU 0 and land on cool GPU 1, got ${JSON.stringify(cellgemmaDispatch.gpuIds)}`,
        );
        assert.ok(fleet.calderonMock.requests.length >= 2);
        const ev = await client.getRunEvents(started.run.runId);
        assert.ok(ev.harborRuns.length >= 1 && ev.harborRuns[0].status === "passed", `Expected Harbor status "passed", got ${ev.harborRuns[0]?.status}`);
        return { status: run.status, elapsedMs, harborStatus: ev.harborRuns[0].status, cellgemmaGpus: cellgemmaDispatch.gpuIds };
      }),
  },
  {
    id: "T4-WL-04",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Head-of-Line Barrier Elimination (1 slow local GPU task + 3 fast peer/local tasks with downstream DAG dependency)
        const completionOrder = [];
        fleet.calderonMock.setHandler(async (rec) => {
          const delay = rec.model === "medgemma" ? 650 : 40;
          await new Promise((r) => setTimeout(r, delay));
          completionOrder.push(`${rec.model}@calderon`);
          return { content: `### Key Findings\n- ${rec.model} done\n### Confidence\nhigh` };
        });
        fleet.laptopMock.setHandler(async (rec) => {
          await new Promise((r) => setTimeout(r, 40));
          completionOrder.push(`${rec.model}@R15A22E08`);
          return { content: `### Key Findings\n- ${rec.model} peer done\n### Confidence\nhigh` };
        });

        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Slow local medgemma task" },
            { agentKey: "exec_2", instructions: "Fast peer qwen4 task 1" },
            { agentKey: "exec_3", instructions: "Fast peer cellgemma task 2" },
            { agentKey: "exec_4", instructions: "Fast local cellgemma task 3" },
            { agentKey: "exec_5", instructions: "Fast local qwen4 task 4" },
          ]),
          makePlanWave([
            { agentKey: "exec_4", instructions: "Downstream DAG join task", dependsOnArtifacts: ["A1", "A2", "A3", "A4", "A5"] },
          ]),
          SYNTH_WAVE,
        );

        const sse = await client.openEventsSse();
        try {
          const started = await client.startRun({
            commandId: "t4-wl-04",
            sessionId,
            prompt: "Eliminate head-of-line barrier across 1 slow GPU task and fast tasks with downstream DAG.",
            config: {
              orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
              executors: [
                { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
                { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
                { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "cellgemma", executionMode: "pure-inference" },
                { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
                { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              ],
              verificationPolicy: "off",
              maxWaves: 4,
              maxParallel: 5,
            },
          });
          const { run, elapsedMs } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 45_000 });
          assertValidRunView(run, { expectTerminal: true });
          assert.equal(run.status, "completed");
          assert.equal(run.waves.length, 2);
          const medIdx = completionOrder.indexOf("medgemma@calderon");
          const cellCalIdx = completionOrder.indexOf("cellgemma@calderon");
          assert.ok(medIdx >= 2, `Fast tasks must finish before slow medgemma@calderon (order=${completionOrder.join(",")})`);
          assert.ok(
            cellCalIdx >= 0 && cellCalIdx < medIdx,
            `Fast local cellgemma@calderon must not block behind slow medgemma@calderon (order=${completionOrder.join(",")})`,
          );
          await sse.waitUntil(
            () => sse.orchestratorRunEvents.some((e) => e.run?.runId === started.run.runId && e.run?.status === "completed"),
            5_000,
            "SSE terminal event",
          );
          return { elapsedMs, completionOrder };
        } finally {
          await sse.close();
        }
      }),
  },
  {
    id: "T4-WL-05",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // direct-single & peer-handoff Lead-Bypass Mixed Pipeline (zero paid Lead plan/synth calls across multi-host pool)
        fleet.leadMock.resetMetrics();
        fleet.calderonMock.setDelayMs(120);
        fleet.laptopMock.setDelayMs(120);

        const rDirect = await client.startRun({
          commandId: "t4-wl-05-direct",
          sessionId,
          prompt: "Stage 1 direct-single local inspection.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "read-only" }],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const resDirect = await client.waitForRunTerminal(rDirect.run.runId);
        assert.equal(resDirect.run.status, "completed");

        const rPeer = await client.startRun({
          commandId: "t4-wl-05-peer",
          sessionId,
          prompt: "Stage 2 peer-handoff cross-host inference pipeline.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            executionRegime: "peer-handoff",
            maxParallel: 4,
          },
        });
        const resPeer = await client.waitForRunTerminal(rPeer.run.runId);
        assert.equal(resPeer.run.status, "completed");
        assertPaidLeadInvariance({
          baselineLeadCalls: 0,
          upgradedLeadCalls: fleet.leadMock.totalLeadCalls,
          baselineLeadTokens: 0,
          upgradedLeadTokens: fleet.leadMock.totalTokens,
          label: "T4-WL-05",
        });
        const usage = await client.getUsage({ days: 1 });
        const totalRecorded = usage.buckets.reduce((acc, b) => acc + (b.calls || 0), 0);
        assert.ok(totalRecorded >= 3);
        return { leadCalls: fleet.leadMock.totalLeadCalls, recordedCalls: totalRecorded };
      }),
  },
  {
    id: "T4-WL-06",
    run: async (ctx) =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Baseline-vs-Upgraded Throughput/Latency, Placement Overhead, Quality & Paid-Lead Token/Call Invariance Suite
        fleet.calderonMock.setDelayMs(180);
        fleet.laptopMock.setDelayMs(180);

        // 1. Serialized single-host baseline (maxParallel=1, Calderon only).
        fleet.leadMock.resetMetrics();
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", mode: "workspace-write", instructions: "Audit and annotate src/math.mjs" },
            { agentKey: "exec_2", mode: "pure-inference", instructions: "Analyze numeric bounds" },
            { agentKey: "exec_3", mode: "pure-inference", instructions: "Biomedical unit check" },
            { agentKey: "exec_4", mode: "pure-inference", instructions: "Cross-check test invariants" },
          ]),
          SYNTH_WAVE,
        );
        const rBase = await client.startRun({
          commandId: "t4-wl-06-baseline",
          sessionId,
          prompt: "Serialized single-host baseline benchmark.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "workspace-write" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            workspaceAccess: "workspace-write",
            harborPolicy: "strict",
            harborTestCommand: ["node", "--test", "test/math.test.mjs"],
            maxParallel: 1,
          },
        });
        const baseRes = await client.waitForRunTerminal(rBase.run.runId, { timeoutMs: 45_000 });
        assert.equal(baseRes.run.status, "completed");
        const baselineLeadCalls = fleet.leadMock.totalLeadCalls;
        const baselineLeadTokens = fleet.leadMock.totalTokens;
        const baselineArtifacts = baseRes.run.blackboard.length;

        // 2. Upgraded Multi-GPU + Multi-Host Pool (Calderon 2x4090 + R15A22E08, maxParallel=6).
        fleet.leadMock.resetMetrics();
        fleet.calderonMock.resetMetrics();
        fleet.laptopMock.resetMetrics();
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", mode: "workspace-write", instructions: "Audit and annotate src/math.mjs" },
            { agentKey: "exec_2", mode: "pure-inference", instructions: "Analyze numeric bounds" },
            { agentKey: "exec_3", mode: "pure-inference", instructions: "Biomedical unit check" },
            { agentKey: "exec_4", mode: "pure-inference", instructions: "Cross-check test invariants" },
          ]),
          SYNTH_WAVE,
        );
        const rUpgr = await client.startRun({
          commandId: "t4-wl-06-upgraded",
          sessionId,
          prompt: "Upgraded multi-GPU and multi-host benchmark.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "workspace-write" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            workspaceAccess: "workspace-write",
            harborPolicy: "strict",
            harborTestCommand: ["node", "--test", "test/math.test.mjs"],
            maxParallel: 6,
          },
        });
        const upgrRes = await client.waitForRunTerminal(rUpgr.run.runId, { timeoutMs: 45_000 });
        assert.equal(upgrRes.run.status, "completed");

        const upgradedLeadCalls = fleet.leadMock.totalLeadCalls;
        const upgradedLeadTokens = fleet.leadMock.totalTokens;
        const upgradedArtifacts = upgrRes.run.blackboard.length;
        const speedupRatio = baseRes.elapsedMs / Math.max(1, upgrRes.elapsedMs);

        // Verify placement overhead, quality, throughput speedup, and paid-Lead invariance.
        const dispatches = allDispatchesOf(upgrRes.run);
        assert.equal(dispatches.length, 4);
        let maxOverheadMs = 0;
        for (const d of dispatches) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
          assert.equal(
            typeof d.decisionOverheadMs,
            "number",
            `F8/F11 dispatch ${d.dispatchId} missing numeric decisionOverheadMs`,
          );
          if (d.decisionOverheadMs > maxOverheadMs) maxOverheadMs = d.decisionOverheadMs;
          assertNegligiblePlacementOverhead({
            placementOverheadMs: d.decisionOverheadMs,
            modelLatencyMs: d.durationMs || 180,
            label: d.dispatchId,
          });
        }

        assert.ok(
          upgrRes.elapsedMs < baseRes.elapsedMs,
          `Expected upgraded latency (${upgrRes.elapsedMs}ms) < baseline (${baseRes.elapsedMs}ms)`,
        );
        assert.ok(upgradedArtifacts >= baselineArtifacts, "Task quality/artifact coverage must match or exceed baseline");
        assert.ok(typeof upgrRes.run.synthesis === "string" && upgrRes.run.synthesis.trim().length > 0);
        const evUpgr = await client.getRunEvents(rUpgr.run.runId);
        assert.ok(evUpgr.harborRuns.length >= 1 && evUpgr.harborRuns[0].status === "passed", `Expected Harbor status "passed", got ${evUpgr.harborRuns[0]?.status}`);

        assertPaidLeadInvariance({
          baselineLeadCalls,
          upgradedLeadCalls,
          baselineLeadTokens,
          upgradedLeadTokens,
          label: "T4-WL-06",
        });

        const catalog = await client.getOrchestratorModels({ refresh: false });
        assertHardwareDtoShape(catalog.hardware, { requireF6Fields: true, minGpus: 2 });

        const metrics = {
          scenario: "T4-WL-06-mixed-cluster",
          baselineMs: baseRes.elapsedMs,
          upgradedMs: upgrRes.elapsedMs,
          speedupRatio,
          placementOverheadMs: maxOverheadMs,
          baselineLeadCalls,
          upgradedLeadCalls,
          baselineLeadTokens,
          upgradedLeadTokens,
        };
        if (typeof ctx?.recordMetric === "function") {
          ctx.recordMetric(metrics);
        }
        return metrics;
      }),
  },
];
