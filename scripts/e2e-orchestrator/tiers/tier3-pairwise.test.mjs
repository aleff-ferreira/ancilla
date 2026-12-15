import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assertDispatchDtoShape,
  assertHardwareDtoShape,
  assertNegligiblePlacementOverhead,
  assertPaidLeadInvariance,
  assertValidRunView,
} from "../lib/contracts.mjs";
import {
  DEFAULT_CALDERON_GPUS,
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

function makePlanWave(dispatches, waveGoal = "Execute wave") {
  return {
    action: "dispatch",
    waveGoal,
    thought: "Dispatch tasks.",
    dispatches: dispatches.map((d) => ({
      agentKey: d.agentKey,
      taskTitle: d.taskTitle || `Task for ${d.agentKey}`,
      instructions: d.instructions || `Complete text analysis for ${d.agentKey}`,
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
  thought: "All dispatches finished.",
  dispatches: [],
  synthesisGuidance: "Synthesize results.",
  convergenceAssessment: "converged",
  missionChecklist: [],
  hypotheses: [],
};

function allDispatchesOf(run) {
  return (run.waves || []).flatMap((w) => w.dispatches || []);
}

export const TIER3_TESTS = [
  {
    id: "T3-PW-01",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // F5 + F8: Thermal spike on Calderon (86C/87C) triggers cross-host overflow to cool R15A22E08 (48C).
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 18000, memoryTotalMiB: 24564, utilizationPct: 97, temperatureC: 86, powerDrawW: 410 },
          { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 18000, memoryTotalMiB: 24564, utilizationPct: 96, temperatureC: 87, powerDrawW: 415 },
        ]);
        await client.getOrchestratorModels({ refresh: true });
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Task 1 under Calderon thermal spike" },
            { agentKey: "exec_2", instructions: "Task 2 under Calderon thermal spike" },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t3-pw-01",
          sessionId,
          prompt: "Thermal spike on Calderon overflows to cool R15A22E08.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxParallel: 4,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        for (const d of allDispatchesOf(run)) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
        }
        assert.equal(
          fleet.calderonMock.requests.length,
          0,
          `Hot Calderon (86C+) must receive 0 dispatches, got ${fleet.calderonMock.requests.length}`,
        );
        assert.ok(fleet.laptopMock.requests.length >= 2, "Cool R15A22E08 must absorb overflow during Calderon thermal spike");
        return { laptopCalls: fleet.laptopMock.requests.length, calderonCalls: fleet.calderonMock.requests.length };
      }),
  },
  {
    id: "T3-PW-02",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // F5 + F7: 2x 409 contention on Calderon (requiring F5 directChatCompletion retry) + 120s stale telemetry on R15A22E08.
        fleet.laptopMock.setStale(120_000);
        await client.getOrchestratorModels({ refresh: true });
        fleet.calderonMock.enqueueStatus(409, "slot busy 1");
        fleet.calderonMock.enqueueStatus(409, "slot busy 2");
        fleet.calderonMock.enqueueSpec({ content: "Calderon recovered after 409s.", promptTokens: 70, completionTokens: 25 });
        fleet.leadMock.enqueuePlan(makePlanWave([{ agentKey: "exec_1", instructions: "Prefer fresh host despite 409" }]), SYNTH_WAVE);

        const started = await client.startRun({
          commandId: "t3-pw-02",
          sessionId,
          prompt: "Reject stale R15A22E08 telemetry and recover from Calderon 409 contention.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        for (const d of allDispatchesOf(run)) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
        }
        assert.equal(
          fleet.laptopMock.requests.length,
          0,
          `120s stale R15A22E08 must receive 0 dispatches, got ${fleet.laptopMock.requests.length}`,
        );
        assert.ok(fleet.calderonMock.requests.length >= 3, `Fresh Calderon should serve and retry 2x 409, got ${fleet.calderonMock.requests.length}`);
        return { calderonAttempts: fleet.calderonMock.requests.length, laptopCalls: fleet.laptopMock.requests.length };
      }),
  },
  {
    id: "T3-PW-03",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // F8 + F9: Mid-run R15A22E08 host drop + non-blocking intra-wave & Wave 2 DAG progression.
        const fastFinish = [];
        fleet.calderonMock.setHandler(async (rec) => {
          await new Promise((r) => setTimeout(r, 40));
          fastFinish.push({ model: rec.model, startedAt: rec.startedAt, finishedAt: Date.now() });
          return { content: `### Key Findings\n- Calderon ${rec.model} ok\n### Confidence\nhigh` };
        });
        fleet.laptopMock.setDelayMs(500);

        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Peer task on R15A22E08" },
            { agentKey: "exec_2", instructions: "Fast Calderon qwen4 task" },
          ]),
          makePlanWave([{ agentKey: "exec_3", instructions: "Wave 2 downstream DAG consumer", dependsOnArtifacts: ["A1"] }]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t3-pw-03",
          sessionId,
          prompt: "Drop R15A22E08 mid-run while non-blocking intra-wave and Wave 2 DAG progress.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxWaves: 4,
            maxParallel: 4,
          },
        });
        await waitUntil(() => fleet.laptopMock.inFlight >= 1, 10_000, "laptopMock in-flight before disconnect");
        const disconnectAt = Date.now();
        fleet.laptopMock.goOffline();
        const { run } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 25_000 });
        assert.equal(run.status, "completed");
        const qwen4Requests = fleet.calderonMock.requests.filter((r) => r.model === "qwen4");
        assert.ok(
          qwen4Requests.length >= 2,
          `Expected >= 2 Calderon qwen4 requests (fast exec_2 + failed-over exec_1), got ${qwen4Requests.length}`,
        );
        const qwen4Finishes = fastFinish.filter((f) => f.model === "qwen4");
        assert.ok(qwen4Finishes.length >= 2, `Expected >= 2 Calderon qwen4 completions, got ${qwen4Finishes.length}`);
        assert.ok(
          qwen4Finishes[0].startedAt <= qwen4Finishes[1].startedAt &&
            qwen4Finishes[0].finishedAt < qwen4Finishes[1].finishedAt,
          "Fast Calderon exec_2 must start and finish before failed-over exec_1",
        );
        assert.ok(
          qwen4Finishes[1].startedAt >= disconnectAt - 5,
          "Failed-over exec_1 must reach Calderon only after R15A22E08 disconnect",
        );
        assert.ok(run.waves.length >= 2, "Downstream Wave 2 DAG should execute after Wave 1 completion/failover");
        const wave2Dispatches = run.waves[1]?.dispatches || [];
        assert.ok(
          wave2Dispatches.some((d) => d.modelId === "cellgemma" && d.status === "completed"),
          "Wave 2 cellgemma dispatch must complete",
        );
        for (const d of allDispatchesOf(run)) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
        }
        return { status: run.status, waves: run.waves.length, fastFinish };
      }),
  },
  {
    id: "T3-PW-04",
    run: async () =>
      withCluster({ registerOptions: { includeLaptop: false } }, async ({ fleet, client, cluster, sessionId }) => {
        // F4 + F9: Co-host subset packing blueprint + concurrent subset execution + peer-handoff Lead-bypass regime.
        const bp = await client.compileBlueprint({
          orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
          executors: [
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4-long", executionMode: "pure-inference" },
          ],
        });
        assert.equal(bp.blueprint.gpuSchedule.localBatchingActive, true);
        assert.equal(bp.blueprint.gpuSchedule.cohostGroups.length, 3);
        assert.ok(
          Array.isArray(bp.blueprint.gpuSchedule.cohostPacks) && bp.blueprint.gpuSchedule.cohostPacks.length >= 2,
          `Expected >= 2 cohostPacks for subset packing, got ${bp.blueprint.gpuSchedule.cohostPacks?.length}`,
        );

        fleet.calderonMock.setModelDelayMs("qwen4", 180);
        fleet.calderonMock.setModelDelayMs("cellgemma", 180);
        fleet.calderonMock.setModelDelayMs("qwen4-long", 180);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "qwen4 subset task" },
            { agentKey: "exec_2", instructions: "cellgemma subset task" },
            { agentKey: "exec_3", instructions: "qwen4-long oversized task" },
          ]),
          SYNTH_WAVE,
        );
        const subsetStarted = await client.startRun({
          commandId: "t3-pw-04-subset",
          sessionId,
          prompt: "Execute compatible co-host subset concurrently alongside oversized model.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4-long", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxParallel: 4,
          },
        });
        const { run: subsetRun } = await client.waitForRunTerminal(subsetStarted.run.runId);
        assert.equal(subsetRun.status, "completed");
        const subsetPeak = fleet.calderonMock.peakConcurrency;
        assert.equal(
          subsetPeak,
          2,
          `Compatible subset [qwen4, cellgemma] must execute concurrently (peak=2) while qwen4-long serializes, got ${subsetPeak}`,
        );

        fleet.leadMock.resetMetrics();
        const handoffStarted = await client.startRun({
          commandId: "t3-pw-04-handoff",
          sessionId,
          prompt: "Run peer-handoff across F4 subset-packed [qwen4, cellgemma, qwen4-long] with 0 Lead calls.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4-long", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            executionRegime: "peer-handoff",
            maxWaves: 6,
            maxParallel: 4,
          },
        });
        const { run: handoffRun } = await client.waitForRunTerminal(handoffStarted.run.runId);
        assert.equal(handoffRun.status, "completed");
        assert.equal(handoffRun.resilience?.activeRegime, "peer-handoff");
        assert.equal(handoffRun.blueprint.gpuSchedule.localBatchingActive, true);
        assert.ok(
          Array.isArray(handoffRun.blueprint.gpuSchedule.cohostPacks) &&
            handoffRun.blueprint.gpuSchedule.cohostPacks.length >= 2,
          `Expected >= 2 cohostPacks in peer-handoff blueprint, got ${handoffRun.blueprint.gpuSchedule.cohostPacks?.length}`,
        );
        assert.ok(handoffRun.waves.length >= 2, `Expected >= 2 waves in peer-handoff, got ${handoffRun.waves.length}`);
        assert.equal(fleet.leadMock.totalLeadCalls, 0, "peer-handoff must preserve 0 paid Lead calls");
        return { leadCalls: fleet.leadMock.totalLeadCalls, peak: subsetPeak, handoffWaves: handoffRun.waves.length };
      }),
  },
  {
    id: "T3-PW-05",
    run: async () =>
      withCluster({ registerOptions: { includeLaptop: false } }, async ({ fleet, srv, client, cluster, sessionId }) => {
        // F3 + F5: Text-only vs vision mixed wave + GPU headroom placement onto GPU 1.
        await writeFile(join(srv.workspaceDir, "panel.png"), PNG_1X1_STUB);
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 22800, memoryTotalMiB: 24564, utilizationPct: 75, temperatureC: 71, powerDrawW: 280 },
          { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24564, utilizationPct: 5, temperatureC: 42, powerDrawW: 35 },
        ]);
        await client.getOrchestratorModels({ refresh: true });
        fleet.calderonMock.setDelayMs(190);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", mode: "pure-inference", instructions: "Text summary 1" },
            { agentKey: "exec_2", mode: "pure-inference", instructions: "Text summary 2" },
            { agentKey: "exec_3", mode: "read-only", instructions: "Inspect panel.png visually." },
            { agentKey: "exec_4", mode: "read-only", instructions: "Inspect panel.png scale bar visually." },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t3-pw-05",
          sessionId,
          prompt: "Mixed text+vision wave placed onto GPU with free VRAM headroom.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "read-only" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "read-only" },
            ],
            verificationPolicy: "off",
            workspaceAccess: "read-only",
            maxParallel: 4,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.ok((fleet.calderonMock.perModelPeakConcurrency.qwen4 || 0) >= 2);
        assert.equal(fleet.calderonMock.perModelPeakConcurrency.medgemma || 0, 1);
        const medDispatches = allDispatchesOf(run).filter((d) => d.modelId === "medgemma");
        assert.ok(medDispatches.every((d) => d.gpuIds?.includes(1)), "medgemma must avoid constrained GPU 0");
        return { qwenPeak: fleet.calderonMock.perModelPeakConcurrency.qwen4, medPeak: fleet.calderonMock.perModelPeakConcurrency.medgemma };
      }),
  },
  {
    id: "T3-PW-06",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // F7 + F9: Circuit breaker trip/recover + Harbor verification + ATMS epoch fencing.
        for (let i = 0; i < 5; i += 1) fleet.laptopMock.enqueueStatus(503, "peer trip");
        fleet.leadMock.enqueuePlan(makePlanWave([{ agentKey: "exec_1", instructions: "Trip peer and fallback" }]), SYNTH_WAVE);
        const r1 = await client.startRun({
          commandId: "t3-pw-06-trip",
          sessionId,
          prompt: "Trip R15A22E08 circuit breaker.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        await client.waitForRunTerminal(r1.run.runId);

        // Recover peer and run workspace-write + Harbor + ATMS epoch fencing.
        fleet.laptopMock.resetMetrics();
        await client.getOrchestratorModels({ refresh: true });
        fleet.calderonMock.setDelayMs(200);
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", mode: "workspace-write", instructions: "Patch verification note under P1", premiseIds: ["P1"] }]),
          SYNTH_WAVE,
        );
        const r2 = await client.startRun({
          commandId: "t3-pw-06-harbor",
          sessionId,
          prompt: "Verify Harbor + ATMS epoch fencing after peer breaker recovery.",
          initialPremises: [{ id: "P1", kind: "evidence", label: "Repo clean", status: "valid" }],
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "workspace-write" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            workspaceAccess: "workspace-write",
            harborPolicy: "strict",
            harborTestCommand: ["node", "--test", "test/math.test.mjs"],
            epochFencing: true,
          },
        });
        const res2 = await client.waitForRunTerminal(r2.run.runId);
        assert.equal(res2.run.status, "completed");
        assert.ok(
          fleet.laptopMock.requests.length >= 1,
          `Recovered R15A22E08 must receive dispatch in r2, got ${fleet.laptopMock.requests.length}`,
        );
        const ev = await client.getRunEvents(r2.run.runId);
        assert.ok(ev.harborRuns.length >= 1 && ev.harborRuns[0].status === "passed", `Expected Harbor status "passed", got ${ev.harborRuns[0]?.status}`);
        assert.ok((res2.run.resilience?.stateEpoch ?? 0) >= 1);
        return { harborStatus: ev.harborRuns[0].status, epoch: res2.run.resilience?.stateEpoch };
      }),
  },
  {
    id: "T3-PW-07",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // F6 + F10 + F11: Additive telemetry + SSE UI stream + paid-Lead invariance under concurrent faults.
        fleet.leadMock.resetMetrics();
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Clean baseline primary" },
            { agentKey: "exec_2", instructions: "Clean baseline peer" },
          ]),
          SYNTH_WAVE,
        );
        const rBase = await client.startRun({
          commandId: "t3-pw-07-base",
          sessionId,
          prompt: "Clean baseline for Lead usage.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        await client.waitForRunTerminal(rBase.run.runId);
        const baselineLeadCalls = fleet.leadMock.totalLeadCalls;
        const baselineLeadTokens = fleet.leadMock.totalTokens;

        // Now inject concurrent 409 on Calderon + stale telemetry on R15A22E08, and observe SSE + F6/F10 + Lead invariance.
        fleet.leadMock.resetMetrics();
        fleet.laptopMock.resetMetrics();
        fleet.laptopMock.setStale(120_000);
        await client.getOrchestratorModels({ refresh: true });
        fleet.calderonMock.enqueueStatus(409, "busy slot");
        fleet.calderonMock.enqueueSpec({ content: "Recovered cleanly.", promptTokens: 70, completionTokens: 20 });

        const sse = await client.openEventsSse();
        try {
          fleet.leadMock.enqueuePlan(
            makePlanWave([
              { agentKey: "exec_1", instructions: "Fault-injected run primary" },
              { agentKey: "exec_2", instructions: "Fault-injected run peer" },
            ]),
            SYNTH_WAVE,
          );
          const rFault = await client.startRun({
            commandId: "t3-pw-07-fault",
            sessionId,
            prompt: "Run under concurrent 409 + stale fault.",
            config: {
              orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
              executors: [
                { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
                { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
              ],
              verificationPolicy: "off",
            },
          });
          const { run } = await client.waitForRunTerminal(rFault.run.runId);
          assert.equal(run.status, "completed");
          assert.equal(
            fleet.laptopMock.requests.length,
            0,
            `120s stale R15A22E08 must receive 0 dispatches, got ${fleet.laptopMock.requests.length}`,
          );
          assert.ok(
            fleet.calderonMock.requests.some((r) => r.status === 409),
            "Expected Calderon HTTP 409 contention to be exercised",
          );
          await sse.waitUntil(
            () => sse.orchestratorRunEvents.some((e) => e.run?.runId === rFault.run.runId && e.run?.status === "completed"),
            10_000,
            "SSE completion frame",
          );
          const sseCompleted = sse.orchestratorRunEvents.findLast(
            (e) => e.run?.runId === rFault.run.runId && e.run?.status === "completed",
          );
          assert.ok(sseCompleted?.run, "Expected SSE completed frame with run payload");
          const sseDispatches = allDispatchesOf(sseCompleted.run);
          assert.equal(sseDispatches.length, 2);
          for (const d of sseDispatches) {
            assertDispatchDtoShape(d, { requireF6Fields: true });
          }
          for (const d of allDispatchesOf(run)) {
            assertDispatchDtoShape(d, { requireF6Fields: true });
          }
          assertPaidLeadInvariance({
            baselineLeadCalls,
            upgradedLeadCalls: fleet.leadMock.totalLeadCalls,
            baselineLeadTokens,
            upgradedLeadTokens: fleet.leadMock.totalTokens,
            label: "T3-PW-07",
          });
          return { baselineLeadCalls, upgradedLeadCalls: fleet.leadMock.totalLeadCalls };
        } finally {
          await sse.close();
        }
      }),
  },
  {
    id: "T3-PW-08",
    run: async () =>
      withCluster({ registerOptions: { includeLaptop: false } }, async ({ fleet, srv, client, cluster, sessionId }) => {
        // F3 + F4: Vision slot=1 serialization on qwen4 + co-hosted cellgemma concurrency across 2x4090.
        await writeFile(join(srv.workspaceDir, "gel.png"), PNG_1X1_STUB);
        fleet.calderonMock.setModelDelayMs("qwen4", 240);
        fleet.calderonMock.setModelDelayMs("cellgemma", 240);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", mode: "read-only", instructions: "Inspect gel.png bands (lanes 1-4)." },
            { agentKey: "exec_2", mode: "read-only", instructions: "Inspect gel.png bands (lanes 5-8)." },
            { agentKey: "exec_3", mode: "pure-inference", instructions: "Annotate gene marker panel." },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t3-pw-08",
          sessionId,
          prompt: "Serialize vision qwen4 at slot=1 while co-hosting text cellgemma across 2x4090.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "read-only" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "read-only" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            workspaceAccess: "read-only",
            maxParallel: 4,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.equal(run.blueprint.gpuSchedule.localBatchingActive, false);
        assert.equal(allDispatchesOf(run).length, 3);
        assert.equal(
          fleet.calderonMock.perModelPeakConcurrency.qwen4,
          1,
          `Vision qwen4 dispatches must serialize at slot=1, got ${fleet.calderonMock.perModelPeakConcurrency.qwen4}`,
        );
        assert.ok(fleet.calderonMock.peakConcurrency >= 2, "qwen4 vision + cellgemma must co-host concurrently");
        return {
          peakConcurrency: fleet.calderonMock.peakConcurrency,
          qwen4Peak: fleet.calderonMock.perModelPeakConcurrency.qwen4,
        };
      }),
  },
  {
    id: "T3-PW-09",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // F4 + F8: Calderon VRAM saturation (23800 MiB used) forces cross-host PlacementLease overflow to R15A22E08.
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 23800, memoryTotalMiB: 24564, utilizationPct: 95, temperatureC: 72, powerDrawW: 360 },
          { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 23800, memoryTotalMiB: 24564, utilizationPct: 95, temperatureC: 72, powerDrawW: 360 },
        ]);
        await client.getOrchestratorModels({ refresh: true });
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Task 1 overflow" },
            { agentKey: "exec_2", instructions: "Task 2 overflow" },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t3-pw-09",
          sessionId,
          prompt: "Saturated Calderon VRAM overflows compatible tasks to R15A22E08.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        for (const d of allDispatchesOf(run)) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
        }
        assert.equal(
          fleet.calderonMock.requests.length,
          0,
          `VRAM-saturated Calderon must receive 0 dispatches, got ${fleet.calderonMock.requests.length}`,
        );
        assert.ok(fleet.laptopMock.requests.length >= 2, "Saturated Calderon must overflow to R15A22E08");
        return { laptopCalls: fleet.laptopMock.requests.length, calderonCalls: fleet.calderonMock.requests.length };
      }),
  },
  {
    id: "T3-PW-10",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // F6 + F8: Multi-host PlacementCoordinator records distinct hostId, gpuIds, placementReason & negligible overhead.
        fleet.calderonMock.setDelayMs(150);
        fleet.laptopMock.setDelayMs(150);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Local Calderon task" },
            { agentKey: "exec_2", instructions: "Peer R15A22E08 task" },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t3-pw-10",
          sessionId,
          prompt: "Verify multi-host placement telemetry and negligible overhead.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        const dispatches = allDispatchesOf(run);
        assert.equal(dispatches.length, 2);
        const hostIds = new Set();
        for (const d of dispatches) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
          hostIds.add(d.hostId);
          assert.equal(
            typeof d.decisionOverheadMs,
            "number",
            `F8 dispatch ${d.dispatchId} missing numeric decisionOverheadMs`,
          );
          assertNegligiblePlacementOverhead({
            placementOverheadMs: d.decisionOverheadMs,
            modelLatencyMs: d.durationMs || 150,
            label: d.dispatchId,
          });
        }
        assert.ok(hostIds.size >= 2, `Expected 2 distinct hostIds across Calderon + R15A22E08, got ${[...hostIds].join(",")}`);
        return { hostIds: [...hostIds] };
      }),
  },
  {
    id: "T3-PW-11",
    run: async () =>
      withCluster({ registerOptions: { includeLaptop: false } }, async ({ fleet, client, cluster, sessionId }) => {
        // F9 + F11: Non-blocking intra-wave streaming + budgetLedger + /api/usage + Lead invariance.
        const order = [];
        fleet.calderonMock.setHandler(async (rec) => {
          const delay = rec.model === "medgemma" ? 420 : 40;
          await new Promise((r) => setTimeout(r, delay));
          order.push(rec.model);
          return { content: `Completed ${rec.model}`, promptTokens: 90, completionTokens: 30 };
        });
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Slow medgemma" },
            { agentKey: "exec_2", instructions: "Fast cellgemma" },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t3-pw-11",
          sessionId,
          prompt: "Non-blocking intra-wave streaming with budgetLedger and usage tracking.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxTotalTokens: 100000,
            maxParallel: 4,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.equal(order[0], "cellgemma");
        assert.equal(run.budgetLedger?.exceeded, false);
        assert.ok(run.budgetLedger?.totalTokens > 0);
        const usage = await client.getUsage({ days: 1 });
        assert.ok(usage.buckets.length >= 1);
        return { order, totalTokens: run.budgetLedger?.totalTokens };
      }),
  },
  {
    id: "T3-PW-12",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // F5 + F10: Dynamic GPU state mutation -> refresh catalog -> blueprint + run DTO placement consistency.
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 23800, memoryTotalMiB: 24564, utilizationPct: 98, temperatureC: 86, powerDrawW: 410 },
          DEFAULT_CALDERON_GPUS[1],
        ]);
        const catalog = await client.getOrchestratorModels({ refresh: true });
        assertHardwareDtoShape(catalog.hardware, { requireF6Fields: true, minGpus: 2 });
        assert.equal(catalog.hardware.gpus[0].temperatureC, 86);

        const bp = await client.compileBlueprint({
          orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
          executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
        });
        assert.ok(bp.blueprint.gpuSchedule.gpuCount === 2);

        const started = await client.startRun({
          commandId: "t3-pw-12",
          sessionId,
          prompt: "Verify run DTO places on healthy GPU 1 consistent with refreshed catalog.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        const d = allDispatchesOf(run)[0];
        assertDispatchDtoShape(d, { requireF6Fields: true });
        assert.ok(d.gpuIds.includes(1) && !d.gpuIds.includes(0));
        return { gpuIds: d.gpuIds, placementReason: d.placementReason };
      }),
  },
];
