import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assertDispatchDtoShape,
  assertHardwareDtoShape,
  assertPaidLeadInvariance,
  assertValidRunView,
} from "../lib/contracts.mjs";
import {
  DEFAULT_CALDERON_GPUS,
  DEFAULT_CALDERON_MODELS,
  DEFAULT_LAPTOP_MODELS,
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

export const TIER2_TESTS = [
  // ================= F3: Vision vs Text-Only Slot Concurrency Boundaries =================
  {
    id: "T2-F3-01",
    run: async () =>
      withCluster(async ({ fleet, srv, client, cluster, sessionId }) => {
        fleet.calderonMock.setModelDelayMs("qwen4", 200);

        // Boundary 0 images: text-only qwen4 dispatches unlock parallel slots (>= 2).
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", mode: "read-only", instructions: "Inspect src/math.mjs (0 images)." },
            { agentKey: "exec_2", mode: "read-only", instructions: "Inspect test/math.test.mjs (0 images)." },
          ]),
          SYNTH_WAVE,
        );
        const rZero = await client.startRun({
          commandId: "t2-f3-01-zero-img",
          sessionId,
          prompt: "Inspect code with zero images in workspace.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "read-only" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "read-only" },
            ],
            verificationPolicy: "off",
            workspaceAccess: "read-only",
            maxParallel: 4,
          },
        });
        const resZero = await client.waitForRunTerminal(rZero.run.runId);
        assert.equal(resZero.run.status, "completed");
        const peakZero = fleet.calderonMock.perModelPeakConcurrency.qwen4 || 0;
        assert.ok(peakZero >= 2, `Expected 0-image qwen4 peakConcurrency >= 2, got ${peakZero}`);

        // Boundary 1 image: introducing 1 image triggers slot=1 serialization for vision dispatches.
        fleet.calderonMock.resetMetrics();
        await writeFile(join(srv.workspaceDir, "diagram.png"), PNG_1X1_STUB);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", mode: "read-only", instructions: "Examine diagram.png axes." },
            { agentKey: "exec_2", mode: "read-only", instructions: "Examine diagram.png labels." },
          ]),
          SYNTH_WAVE,
        );
        const rOne = await client.startRun({
          commandId: "t2-f3-01-one-img",
          sessionId,
          prompt: "Inspect diagram.png across two qwen4 vision dispatches.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "read-only" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "read-only" },
            ],
            verificationPolicy: "off",
            workspaceAccess: "read-only",
            maxParallel: 4,
          },
        });
        const resOne = await client.waitForRunTerminal(rOne.run.runId);
        assert.equal(resOne.run.status, "completed");
        const peakOne = fleet.calderonMock.perModelPeakConcurrency.qwen4 || 0;
        assert.equal(peakOne, 1, `Expected 1-image qwen4 peakConcurrency === 1, got ${peakOne}`);
        return { peakZero, peakOne };
      }),
  },
  {
    id: "T2-F3-02",
    run: async () =>
      withCluster(async ({ fleet, srv, client, cluster, sessionId }) => {
        fleet.calderonMock.setModelDelayMs("medgemma", 200);

        // 0-image text-only boundary on medgemma.
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Review protocol text section A." },
            { agentKey: "exec_2", instructions: "Review protocol text section B." },
          ]),
          SYNTH_WAVE,
        );
        const rZero = await client.startRun({
          commandId: "t2-f3-02-zero",
          sessionId,
          prompt: "Compare two biomedical text sections with medgemma.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxParallel: 4,
          },
        });
        const resZero = await client.waitForRunTerminal(rZero.run.runId);
        assert.equal(resZero.run.status, "completed");
        const peakZero = fleet.calderonMock.perModelPeakConcurrency.medgemma || 0;
        assert.ok(peakZero >= 2, `Expected 0-image medgemma peak >= 2, got ${peakZero}`);

        // 1-image boundary on medgemma.
        fleet.calderonMock.resetMetrics();
        await writeFile(join(srv.workspaceDir, "xray.png"), PNG_1X1_STUB);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", mode: "read-only", instructions: "Inspect xray.png opacity." },
            { agentKey: "exec_2", mode: "read-only", instructions: "Inspect xray.png margins." },
          ]),
          SYNTH_WAVE,
        );
        const rOne = await client.startRun({
          commandId: "t2-f3-02-one",
          sessionId,
          prompt: "Inspect xray.png across two medgemma vision dispatches.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "read-only" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "read-only" },
            ],
            verificationPolicy: "off",
            workspaceAccess: "read-only",
            maxParallel: 4,
          },
        });
        const resOne = await client.waitForRunTerminal(rOne.run.runId);
        assert.equal(resOne.run.status, "completed");
        const peakOne = fleet.calderonMock.perModelPeakConcurrency.medgemma || 0;
        assert.equal(peakOne, 1, `Expected 1-image medgemma peak === 1, got ${peakOne}`);
        return { peakZero, peakOne };
      }),
  },
  {
    id: "T2-F3-03",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        const updateSlots = async (slots) => {
          fleet.calderonMock.setModels(
            DEFAULT_CALDERON_MODELS.map((m) =>
              m.id === "qwen4-uncensored" ? { ...m, parallelSlots: slots } : m,
            ),
          );
          await client.getOrchestratorModels({ refresh: true });
        };

        fleet.calderonMock.setModelDelayMs("qwen4-uncensored", 200);

        // parallelSlots = 1 boundary: must serialize.
        await updateSlots(1);
        const bp1 = await client.compileBlueprint({
          orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
          executors: [
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4-uncensored", executionMode: "pure-inference" },
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4-uncensored", executionMode: "pure-inference" },
          ],
        });
        const g1 = bp1.blueprint.gpuSchedule.cohostGroups.find((g) => /qwen4.*uncensored/i.test(g.canonicalModelId));
        assert.equal(g1?.maxGroupParallel, 1, "parallelSlots=1 must cap maxGroupParallel at 1");

        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Slot 1 test A" },
            { agentKey: "exec_2", instructions: "Slot 1 test B" },
          ]),
          SYNTH_WAVE,
        );
        const r1 = await client.startRun({
          commandId: "t2-f3-03-slot1",
          sessionId,
          prompt: "Verify parallelSlots=1 serializes qwen4-uncensored.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4-uncensored", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4-uncensored", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxParallel: 4,
          },
        });
        const res1 = await client.waitForRunTerminal(r1.run.runId);
        assert.equal(res1.run.status, "completed");
        const peak1 = fleet.calderonMock.perModelPeakConcurrency["qwen4-uncensored"] || 0;
        assert.equal(peak1, 1, `Expected peak=1 when parallelSlots=1, got ${peak1}`);

        // parallelSlots = 2 boundary: must run concurrently.
        fleet.calderonMock.resetMetrics();
        await updateSlots(2);
        const bp2 = await client.compileBlueprint({
          orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
          executors: [
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4-uncensored", executionMode: "pure-inference" },
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4-uncensored", executionMode: "pure-inference" },
          ],
        });
        const g2 = bp2.blueprint.gpuSchedule.cohostGroups.find((g) => /qwen4.*uncensored/i.test(g.canonicalModelId));
        assert.ok((g2?.maxGroupParallel ?? 0) >= 2, `parallelSlots=2 must yield maxGroupParallel >= 2, got ${g2?.maxGroupParallel}`);

        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Slot 2 test A" },
            { agentKey: "exec_2", instructions: "Slot 2 test B" },
          ]),
          SYNTH_WAVE,
        );
        const r2 = await client.startRun({
          commandId: "t2-f3-03-slot2",
          sessionId,
          prompt: "Verify parallelSlots=2 runs qwen4-uncensored concurrently.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4-uncensored", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4-uncensored", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxParallel: 4,
          },
        });
        const res2 = await client.waitForRunTerminal(r2.run.runId);
        assert.equal(res2.run.status, "completed");
        const peak2 = fleet.calderonMock.perModelPeakConcurrency["qwen4-uncensored"] || 0;
        assert.ok(peak2 >= 2, `Expected peak>=2 when parallelSlots=2, got ${peak2}`);
        return { peak1, peak2 };
      }),
  },
  {
    id: "T2-F3-04",
    run: async () =>
      withCluster(async ({ fleet, srv, client, cluster, sessionId }) => {
        await writeFile(join(srv.workspaceDir, "scan.png"), PNG_1X1_STUB);
        fleet.calderonMock.setDelayMs(190);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", mode: "pure-inference", instructions: "Summarize math.mjs text A." },
            { agentKey: "exec_2", mode: "pure-inference", instructions: "Summarize math.mjs text B." },
            { agentKey: "exec_3", mode: "read-only", instructions: "Inspect scan.png visually." },
            { agentKey: "exec_4", mode: "read-only", instructions: "Inspect scan.png contrast visually." },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t2-f3-04",
          sessionId,
          prompt: "Mixed wave: 2 text-only qwen4 + 2 vision medgemma dispatches.",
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
        const qwenPeak = fleet.calderonMock.perModelPeakConcurrency.qwen4 || 0;
        const medPeak = fleet.calderonMock.perModelPeakConcurrency.medgemma || 0;
        assert.ok(qwenPeak >= 2, `Text-only qwen4 must run concurrently (>=2), got ${qwenPeak}`);
        assert.equal(medPeak, 1, `Vision-input medgemma must stay capped at 1, got ${medPeak}`);
        return { qwenPeak, medPeak };
      }),
  },
  {
    id: "T2-F3-05",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.setModelDelayMs("qwen4", 180);

        // maxParallel=1 clamp overrides parallelSlots=4.
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Text A" },
            { agentKey: "exec_2", instructions: "Text B" },
          ]),
          SYNTH_WAVE,
        );
        const rClamp = await client.startRun({
          commandId: "t2-f3-05-clamp1",
          sessionId,
          prompt: "Verify maxParallel=1 clamps multi-slot qwen4.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxParallel: 1,
          },
        });
        await client.waitForRunTerminal(rClamp.run.runId);
        const peakClamped = fleet.calderonMock.perModelPeakConcurrency.qwen4 || 0;
        assert.equal(peakClamped, 1, `maxParallel=1 must clamp peakConcurrency to 1, got ${peakClamped}`);

        // maxParallel=4 unlocks full slot concurrency.
        fleet.calderonMock.resetMetrics();
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Text A" },
            { agentKey: "exec_2", instructions: "Text B" },
          ]),
          SYNTH_WAVE,
        );
        const rOpen = await client.startRun({
          commandId: "t2-f3-05-open4",
          sessionId,
          prompt: "Verify maxParallel=4 unlocks multi-slot qwen4.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxParallel: 4,
          },
        });
        await client.waitForRunTerminal(rOpen.run.runId);
        const peakOpen = fleet.calderonMock.perModelPeakConcurrency.qwen4 || 0;
        assert.ok(peakOpen >= 2, `maxParallel=4 must unlock peakConcurrency >= 2, got ${peakOpen}`);
        return { peakClamped, peakOpen };
      }),
  },

  // ================= F4: Subset Co-Hosting Pack Planner Boundaries =================
  {
    id: "T2-F4-01",
    run: async () =>
      withCluster(async ({ fleet, client, cluster }) => {
        // Total Calderon VRAM = 49128 MiB; VRAM_COHOST_HEADROOM_MIB = 2048 -> effectiveCapacity = 47080 MiB.
        // profile.ts inferEstimatedVram computes Math.ceil(GiB * 1024) + 2400 from description when local:
        // qwen4 ("20 GiB weights") = 22880 MiB;
        // cellgemma ("21.289 GiB weights") = 24200 MiB -> sum = 47080 (exact fit);
        // cellgemma ("21.290 GiB weights") = 24201 MiB -> sum = 47081 (1 MiB over).
        const setVramPair = async (gib1, v1, gib2, v2) => {
          fleet.calderonMock.setModels(
            DEFAULT_CALDERON_MODELS.map((m) => {
              if (m.id === "qwen4") return { ...m, description: `${gib1} GiB weights`, estimatedVramMiB: v1 };
              if (m.id === "cellgemma") return { ...m, description: `${gib2} GiB weights`, estimatedVramMiB: v2 };
              return m;
            }),
          );
          await client.getOrchestratorModels({ refresh: true });
        };

        // Just inside: 22880 + 24200 = 47080 === effectiveCapacity.
        await setVramPair("20", 22880, "21.289", 24200);
        const bpInside = await client.compileBlueprint({
          orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
          executors: [
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
          ],
        });
        assert.equal(
          bpInside.blueprint.gpuSchedule.localBatchingActive,
          false,
          "Exact effectiveCapacity (47080 MiB) must co-host without batching",
        );

        // 1 MiB over threshold: 22880 + 24201 = 47081 > 47080.
        await setVramPair("20", 22880, "21.290", 24201);
        const bpOver = await client.compileBlueprint({
          orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
          executors: [
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
          ],
        });
        assert.equal(
          bpOver.blueprint.gpuSchedule.localBatchingActive,
          true,
          "1 MiB over effectiveCapacity (47081 MiB) must activate co-host batching",
        );
        return {
          insidePeak: bpInside.blueprint.gpuSchedule.estimatedPeakLocalVramMiB,
          overPeak: bpOver.blueprint.gpuSchedule.estimatedPeakLocalVramMiB,
        };
      }),
  },
  {
    id: "T2-F4-02",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        const makeBp = (execModels) =>
          client.compileBlueprint({
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: execModels.map((modelId) => ({
              providerId: "api",
              accountId: cluster.accounts.calderon.id,
              modelId,
              executionMode: "pure-inference",
            })),
          });

        // 1 local model group.
        const bp1 = await makeBp(["qwen4"]);
        assert.equal(bp1.blueprint.gpuSchedule.cohostGroups.length, 1);
        assert.equal(bp1.blueprint.gpuSchedule.localBatchingActive, false);

        // 2 compatible local model groups (20480 + 14746 = 35226 <= 47080).
        const bp2 = await makeBp(["qwen4", "cellgemma"]);
        assert.equal(bp2.blueprint.gpuSchedule.cohostGroups.length, 2);
        assert.equal(bp2.blueprint.gpuSchedule.localBatchingActive, false);

        // 3 local model groups (20480 + 14746 + 28672 = 63898 > 47080).
        const bp3 = await makeBp(["qwen4", "cellgemma", "qwen4-long"]);
        assert.equal(bp3.blueprint.gpuSchedule.cohostGroups.length, 3);
        assert.equal(bp3.blueprint.gpuSchedule.localBatchingActive, true);

        // Yet subset co-hosting still runs compatible subset concurrently.
        fleet.calderonMock.setDelayMs(190);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "qwen4 task" },
            { agentKey: "exec_2", instructions: "cellgemma task" },
            { agentKey: "exec_3", instructions: "qwen4-long task" },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t2-f4-02",
          sessionId,
          prompt: "Verify 3-group subset co-host run executes compatible subset concurrently.",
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
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.ok(fleet.calderonMock.peakConcurrency >= 2, "3-group subset must keep compatible subset parallel");
        return { g1: 1, g2: 2, g3: 3, peak: fleet.calderonMock.peakConcurrency };
      }),
  },
  {
    id: "T2-F4-03",
    run: async () =>
      withCluster(async ({ fleet, client, cluster }) => {
        // 1 GPU boundary: even if sum fits large VRAM, 1 GPU enforces serialization across distinct weights.
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 49128, utilizationPct: 5, temperatureC: 42, powerDrawW: 35 },
        ]);
        await client.getOrchestratorModels({ refresh: true });
        const bpSingle = await client.compileBlueprint({
          orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
          executors: [
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
          ],
        });
        assert.equal(bpSingle.blueprint.gpuSchedule.gpuCount, 1);
        assert.equal(bpSingle.blueprint.gpuSchedule.localBatchingActive, true, "1 GPU must require batching for 2 distinct local models");

        // 2 GPUs boundary: unlocks co-hosting.
        fleet.setGpuState(DEFAULT_CALDERON_GPUS);
        await client.getOrchestratorModels({ refresh: true });
        const bpDual = await client.compileBlueprint({
          orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
          executors: [
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
          ],
        });
        assert.equal(bpDual.blueprint.gpuSchedule.gpuCount, 2);
        assert.equal(bpDual.blueprint.gpuSchedule.localBatchingActive, false, "2 GPUs with headroom must co-host cleanly");
        return { singleBatching: bpSingle.blueprint.gpuSchedule.localBatchingActive, dualBatching: bpDual.blueprint.gpuSchedule.localBatchingActive };
      }),
  },
  {
    id: "T2-F4-04",
    run: async () =>
      withCluster(async ({ fleet, client, cluster }) => {
        fleet.setGpuState([]);
        const cat = await client.getOrchestratorModels({ refresh: true });
        assert.equal(cat.hardware.gpuCount, 0);
        assert.equal(cat.hardware.totalGpuVramMiB, 0);
        const bp = await client.compileBlueprint({
          orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
          executors: [
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
          ],
        });
        assert.equal(bp.blueprint.gpuSchedule.gpuCount, 0);
        assert.ok(Array.isArray(bp.blueprint.gpuSchedule.cohostGroups));
        assert.ok(Number.isFinite(bp.blueprint.gpuSchedule.estimatedPeakLocalVramMiB));
        return { gpuCount: bp.blueprint.gpuSchedule.gpuCount };
      }),
  },
  {
    id: "T2-F4-05",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        const bp = await client.compileBlueprint({
          orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
          executors: [
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4-long", executionMode: "pure-inference" },
          ],
        });
        for (const ex of bp.blueprint.executors) {
          assert.equal(ex.canRunInParallelWithLead, true, `Executor ${ex.agentKey} should run in parallel with cloud Lead`);
        }

        fleet.calderonMock.setDelayMs(160);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Task 1" },
            { agentKey: "exec_2", instructions: "Task 2" },
            { agentKey: "exec_3", instructions: "Task 3" },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t2-f4-05",
          sessionId,
          prompt: "Cloud Lead + 3 local model groups co-host pack boundary.",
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
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.ok(fleet.calderonMock.peakConcurrency >= 2);
        return { executors: bp.blueprint.executors.length, peak: fleet.calderonMock.peakConcurrency };
      }),
  },

  // ================= F5: Multi-GPU Placement, Cache & 409/503 Retry Boundaries =================
  {
    id: "T2-F5-01",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Boundary A: GPU 0 at 81C (below thermal ceiling), GPU 1 at 42C -> Calderon healthy.
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24564, utilizationPct: 30, temperatureC: 81, powerDrawW: 260 },
          { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24564, utilizationPct: 5, temperatureC: 42, powerDrawW: 35 },
        ]);
        await client.getOrchestratorModels({ refresh: true });
        const rCool = await client.startRun({
          commandId: "t2-f5-01-cool",
          sessionId,
          prompt: "Run while GPU 0 is below thermal limit (81C).",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const resCool = await client.waitForRunTerminal(rCool.run.runId);
        assert.equal(resCool.run.status, "completed");
        assert.ok(fleet.calderonMock.requests.length >= 1);

        // Boundary B: GPU 0 spikes to 86C (at/above thermal threshold), GPU 1 stays 42C -> avoid hot GPU 0.
        fleet.calderonMock.resetMetrics();
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24564, utilizationPct: 95, temperatureC: 86, powerDrawW: 420 },
          { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24564, utilizationPct: 5, temperatureC: 42, powerDrawW: 35 },
        ]);
        await client.getOrchestratorModels({ refresh: true });
        const rHot = await client.startRun({
          commandId: "t2-f5-01-hot",
          sessionId,
          prompt: "Place cellgemma on cool GPU 1 when GPU 0 hits 86C.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const resHot = await client.waitForRunTerminal(rHot.run.runId);
        assert.equal(resHot.run.status, "completed");
        const dispatches = allDispatchesOf(resHot.run);
        assert.ok(dispatches[0].gpuIds?.includes(1), `Expected placement on cool GPU 1, got ${JSON.stringify(dispatches[0].gpuIds)}`);
        assert.ok(!dispatches[0].gpuIds?.includes(0), "Must avoid over-threshold 86C GPU 0");
        return { hotRunGpuIds: dispatches[0].gpuIds };
      }),
  },
  {
    id: "T2-F5-02",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // VRAM_SAFETY_MARGIN_MIB = 1536. GPU 0 has only 1064 MiB free (< 1536 margin); GPU 1 has 24052 MiB free.
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 23500, memoryTotalMiB: 24564, utilizationPct: 85, temperatureC: 65, powerDrawW: 310 },
          { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24564, utilizationPct: 4, temperatureC: 41, powerDrawW: 32 },
        ]);
        await client.getOrchestratorModels({ refresh: true });
        const r1 = await client.startRun({
          commandId: "t2-f5-02-gpu1",
          sessionId,
          prompt: "Avoid GPU 0 below 1536 MiB VRAM safety margin and place on GPU 1.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const res1 = await client.waitForRunTerminal(r1.run.runId);
        assert.equal(res1.run.status, "completed");
        const d1 = allDispatchesOf(res1.run)[0];
        assert.ok(d1.gpuIds?.includes(1) && !d1.gpuIds?.includes(0), `Expected [1], got ${JSON.stringify(d1.gpuIds)}`);

        // When BOTH Calderon GPUs breach safety margin (1064 MiB free each), cross-host pool overflows to R15A22E08.
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 23500, memoryTotalMiB: 24564, utilizationPct: 92, temperatureC: 72, powerDrawW: 350 },
          { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 23500, memoryTotalMiB: 24564, utilizationPct: 92, temperatureC: 72, powerDrawW: 350 },
        ]);
        await client.getOrchestratorModels({ refresh: true });
        fleet.calderonMock.resetMetrics();
        fleet.laptopMock.resetMetrics();
        fleet.leadMock.enqueuePlan(makePlanWave([{ agentKey: "exec_1", instructions: "Overflow due to VRAM safety margin" }]), SYNTH_WAVE);
        const r2 = await client.startRun({
          commandId: "t2-f5-02-overflow",
          sessionId,
          prompt: "Overflow to R15A22E08 when both Calderon GPUs are inside 1536 MiB safety margin.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const res2 = await client.waitForRunTerminal(r2.run.runId);
        assert.equal(res2.run.status, "completed");
        for (const d of allDispatchesOf(res2.run)) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
        }
        assert.equal(
          fleet.calderonMock.requests.length,
          0,
          `Calderon breaching 1536 MiB safety margin must receive 0 dispatches, got ${fleet.calderonMock.requests.length}`,
        );
        assert.ok(fleet.laptopMock.requests.length >= 1, "Expected overflow to R15A22E08 when Calderon lacks VRAM margin");
        return { d1Gpus: d1.gpuIds, calderonCalls: fleet.calderonMock.requests.length, laptopCalls: fleet.laptopMock.requests.length };
      }),
  },
  {
    id: "T2-F5-03",
    run: async () =>
      withCluster(async ({ fleet, client }) => {
        // Warm cache, reset counter, verify cache hits avoid redundant nvidia-smi spawns.
        await client.getLocalRuntime({ refresh: true });
        fleet.nvidiaSmi.resetInvocationCount();
        await client.getLocalRuntime({ refresh: false });
        await client.getLocalRuntime({ refresh: false });
        await client.getLocalRuntime({ refresh: false });
        const cachedCalls = fleet.nvidiaSmi.getInvocationCount();
        assert.ok(cachedCalls <= 1, `Expected cache hits on refresh=false (<=1 call), got ${cachedCalls}`);

        // Update GPU state and force refresh=true to bust TTL cache immediately.
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 9999, memoryTotalMiB: 24564, utilizationPct: 50, temperatureC: 58, powerDrawW: 210 },
          DEFAULT_CALDERON_GPUS[1],
        ]);
        const fresh = await client.getLocalRuntime({ refresh: true });
        const afterBustCalls = fleet.nvidiaSmi.getInvocationCount();
        assert.ok(afterBustCalls > cachedCalls, "refresh=true must trigger a fresh nvidia-smi probe");
        assert.equal(fresh.hardware.gpus[0].memoryUsedMiB, 9999);
        return { cachedCalls, afterBustCalls };
      }),
  },
  {
    id: "T2-F5-04",
    run: async () =>
      withCluster({ registerOptions: { includeLaptop: false } }, async ({ fleet, client, cluster, sessionId }) => {
        // Part A: recover on final retry after two consecutive 503s.
        fleet.calderonMock.enqueueStatus(503, "warming 1");
        fleet.calderonMock.enqueueStatus(503, "warming 2");
        fleet.calderonMock.enqueueSpec({ content: "Recovered on 3rd attempt.", promptTokens: 50, completionTokens: 20 });
        const rRecover = await client.startRun({
          commandId: "t2-f5-04-recover",
          sessionId,
          prompt: "Recover after 2 consecutive 503s.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const resRecover = await client.waitForRunTerminal(rRecover.run.runId);
        assert.equal(resRecover.run.status, "completed");
        assert.ok(fleet.calderonMock.requests.length >= 3, "Expected >= 3 attempts for 2-retry recovery");

        // Part B: retry exhaustion (all attempts return 503) terminates cleanly without hanging.
        fleet.calderonMock.resetMetrics();
        for (let i = 0; i < 12; i += 1) fleet.calderonMock.enqueueStatus(503, "persistent failure");
        const rExhaust = await client.startRun({
          commandId: "t2-f5-04-exhaust",
          sessionId,
          prompt: "Exhaust retries cleanly on persistent 503.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const resExhaust = await client.waitForRunTerminal(rExhaust.run.runId, { timeoutMs: 20_000 });
        assert.ok(["failed", "partial"].includes(resExhaust.run.status), `Expected clean failure on exhausted 503, got ${resExhaust.run.status}`);
        assert.ok(resExhaust.run.failure || allDispatchesOf(resExhaust.run).some((d) => d.error), "Exhausted run must expose clear error");
        return { recoverAttempts: 3, exhaustStatus: resExhaust.run.status };
      }),
  },
  {
    id: "T2-F5-05",
    run: async () =>
      withCluster({ registerOptions: { includeLaptop: false } }, async ({ fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.enqueueStatus(409, "slot busy");
        fleet.calderonMock.enqueueStatus(503, "reloading weights");
        fleet.calderonMock.enqueueSpec({ content: "Recovered across 409+503 sequence.", promptTokens: 60, completionTokens: 25 });
        const started = await client.startRun({
          commandId: "t2-f5-05",
          sessionId,
          prompt: "Recover across mixed 409 then 503 sequence.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.ok(fleet.calderonMock.requests.length >= 3);
        return { attempts: fleet.calderonMock.requests.length };
      }),
  },

  // ================= F6: Additive Telemetry & Backward Compatibility Boundaries =================
  {
    id: "T2-F6-01",
    run: async () =>
      withCluster(async ({ fleet, client }) => {
        // Absent optional powerDrawW -> fake nvidia-smi emits [N/A].
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 1024, memoryTotalMiB: 24564, utilizationPct: 10, temperatureC: 45, powerDrawW: null },
          { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24564, utilizationPct: 5, temperatureC: 40, powerDrawW: null },
        ]);
        const catNoPower = await client.getOrchestratorModels({ refresh: true });
        assertHardwareDtoShape(catNoPower.hardware, { requireF6Fields: true, minGpus: 2 });
        assert.equal(catNoPower.hardware.gpus[0].powerDrawW, undefined);

        // Present numeric powerDrawW.
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 1024, memoryTotalMiB: 24564, utilizationPct: 10, temperatureC: 45, powerDrawW: 299.5 },
          { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24564, utilizationPct: 5, temperatureC: 40, powerDrawW: 44.2 },
        ]);
        const catWithPower = await client.getOrchestratorModels({ refresh: true });
        assertHardwareDtoShape(catWithPower.hardware, { requireF6Fields: true, minGpus: 2 });
        assert.equal(catWithPower.hardware.gpus[0].powerDrawW, 299.5);
        return { powerWithout: catNoPower.hardware.gpus[0].powerDrawW ?? null, powerWith: catWithPower.hardware.gpus[0].powerDrawW };
      }),
  },
  {
    id: "T2-F6-02",
    run: async () =>
      withCluster(async ({ fleet, client }) => {
        fleet.setGpuState([]);
        const catZero = await client.getOrchestratorModels({ refresh: true });
        assertHardwareDtoShape(catZero.hardware, { requireF6Fields: false, minGpus: 0 });
        assert.equal(catZero.hardware.gpuCount, 0);
        assert.deepEqual(catZero.hardware.gpus, []);
        if (catZero.hardware.hosts !== undefined) {
          assert.ok(Array.isArray(catZero.hardware.hosts));
        }
        if (catZero.hardware.telemetryAgeMs !== undefined) {
          assert.ok(catZero.hardware.telemetryAgeMs >= 0);
        }

        fleet.setGpuState(DEFAULT_CALDERON_GPUS);
        const catTwo = await client.getOrchestratorModels({ refresh: true });
        assertHardwareDtoShape(catTwo.hardware, { requireF6Fields: true, minGpus: 2 });
        return { zeroGpus: catZero.hardware.gpuCount, twoGpus: catTwo.hardware.gpuCount };
      }),
  },
  {
    id: "T2-F6-03",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Local Calderon dispatch" },
            { agentKey: "exec_2", instructions: "Peer R15A22E08 dispatch" },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t2-f6-03",
          sessionId,
          prompt: "Verify additive dispatch placement metadata across local and peer hosts.",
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
        for (const d of dispatches) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
          assert.ok(d.placementReason.length <= 512, "placementReason should remain concise");
        }
        return { hosts: dispatches.map((d) => d.hostId) };
      }),
  },
  {
    id: "T2-F6-04",
    run: async () =>
      withCluster(async ({ fleet, client }) => {
        // Boundary zero values (0% util, 0C temp) vs saturated values (100% util, 95C temp).
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 0, memoryTotalMiB: 24564, utilizationPct: 0, temperatureC: 0, powerDrawW: 0.0 },
          { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 24564, memoryTotalMiB: 24564, utilizationPct: 100, temperatureC: 95, powerDrawW: 450.0 },
        ]);
        const cat = await client.getOrchestratorModels({ refresh: true });
        assertHardwareDtoShape(cat.hardware, { requireF6Fields: true, minGpus: 2 });
        assert.strictEqual(cat.hardware.gpus[0].utilizationPct, 0);
        assert.strictEqual(cat.hardware.gpus[0].temperatureC, 0);
        assert.strictEqual(cat.hardware.gpus[0].memoryUsedMiB, 0);
        assert.strictEqual(cat.hardware.gpus[1].utilizationPct, 100);
        assert.strictEqual(cat.hardware.gpus[1].temperatureC, 95);
        return { gpu0: cat.hardware.gpus[0], gpu1: cat.hardware.gpus[1] };
      }),
  },
  {
    id: "T2-F6-05",
    run: async () =>
      withCluster(async ({ client, cluster, sessionId }) => {
        const started = await client.startRun({
          commandId: "t2-f6-05",
          sessionId,
          prompt: "Verify baseline run DTO and events compatibility with F6 extensions.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" }],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assertValidRunView(run, { expectTerminal: true });
        assert.equal(run.status, "completed");
        assert.ok(typeof run.synthesis === "string" && run.synthesis.length > 0);
        const ev = await client.getRunEvents(started.run.runId);
        assert.ok(Array.isArray(ev.events));
        assert.ok(Array.isArray(ev.harborRuns));
        return { runId: run.runId, events: ev.events.length };
      }),
  },

  // ================= F7: Bounded Poller, Freshness & Circuit Breaker Boundaries =================
  {
    id: "T2-F7-01",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Freshness boundary: 5s age is healthy, 120s age is stale.
        fleet.laptopMock.setStale(5_000);
        await client.getOrchestratorModels({ refresh: true });
        const rFresh = await client.startRun({
          commandId: "t2-f7-01-fresh",
          sessionId,
          prompt: "Use R15A22E08 while telemetry age is 5s.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const resFresh = await client.waitForRunTerminal(rFresh.run.runId);
        assert.equal(resFresh.run.status, "completed");
        assert.ok(fleet.laptopMock.requests.length >= 1);

        // Stale boundary: 120s age -> orchestrator prefers fresh Calderon in multi-host pool.
        fleet.laptopMock.resetMetrics();
        fleet.calderonMock.resetMetrics();
        fleet.laptopMock.setStale(120_000);
        await client.getOrchestratorModels({ refresh: true });
        fleet.leadMock.enqueuePlan(makePlanWave([{ agentKey: "exec_1", instructions: "Route to fresh host" }]), SYNTH_WAVE);
        const rStale = await client.startRun({
          commandId: "t2-f7-01-stale",
          sessionId,
          prompt: "Prefer fresh Calderon over 120s stale R15A22E08 telemetry.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const resStale = await client.waitForRunTerminal(rStale.run.runId);
        assert.equal(resStale.run.status, "completed");
        for (const d of allDispatchesOf(resStale.run)) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
        }
        assert.equal(
          fleet.laptopMock.requests.length,
          0,
          `120s stale R15A22E08 must receive 0 dispatches, got ${fleet.laptopMock.requests.length}`,
        );
        assert.ok(fleet.calderonMock.requests.length >= 1, "Fresh Calderon should be preferred over stale peer");
        return { calderonCalls: fleet.calderonMock.requests.length, laptopCallsDuringStale: fleet.laptopMock.requests.length };
      }),
  },
  {
    id: "T2-F7-02",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Single transient 503 does NOT keep breaker open.
        fleet.laptopMock.enqueueStatus(503, "single hiccup");
        fleet.laptopMock.enqueueSpec({ content: "Recovered cleanly.", promptTokens: 40, completionTokens: 15 });
        const rSingle = await client.startRun({
          commandId: "t2-f7-02-single",
          sessionId,
          prompt: "Recover from single 503 without tripping breaker.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const resSingle = await client.waitForRunTerminal(rSingle.run.runId);
        assert.equal(resSingle.run.status, "completed");

        // Burst of 503s trips breaker and routes to healthy Calderon; subsequent run while open skips laptopMock.
        fleet.calderonMock.resetMetrics();
        for (let i = 0; i < 8; i += 1) fleet.laptopMock.enqueueStatus(503, "sustained outage");
        fleet.leadMock.enqueuePlan(makePlanWave([{ agentKey: "exec_1", instructions: "Route after breaker trip" }]), SYNTH_WAVE);
        const rTrip = await client.startRun({
          commandId: "t2-f7-02-trip",
          sessionId,
          prompt: "Trip peer circuit breaker on burst 503s and route to Calderon.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const resTrip = await client.waitForRunTerminal(rTrip.run.runId);
        assert.equal(resTrip.run.status, "completed");
        for (const d of allDispatchesOf(resTrip.run)) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
        }
        assert.ok(fleet.calderonMock.requests.length >= 1);

        fleet.laptopMock.resetMetrics();
        fleet.calderonMock.resetMetrics();
        fleet.leadMock.enqueuePlan(makePlanWave([{ agentKey: "exec_1", instructions: "Breaker open skips peer" }]), SYNTH_WAVE);
        const rOpen = await client.startRun({
          commandId: "t2-f7-02-open",
          sessionId,
          prompt: "Verify open circuit breaker routes directly to Calderon with 0 peer calls.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const resOpen = await client.waitForRunTerminal(rOpen.run.runId);
        assert.equal(resOpen.run.status, "completed");
        assert.equal(fleet.laptopMock.requests.length, 0, "Open circuit breaker must send 0 requests to tripped peer");
        assert.ok(fleet.calderonMock.requests.length >= 1);
        return { singleStatus: resSingle.run.status, tripCalderonCalls: fleet.calderonMock.requests.length };
      }),
  },
  {
    id: "T2-F7-03",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Trip breaker via offline host, verify open breaker skips tripped host, then bring online and verify half-open recovery.
        fleet.laptopMock.goOffline();
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Route around offline R15A22E08" }]),
          SYNTH_WAVE,
        );
        const rDown = await client.startRun({
          commandId: "t2-f7-03-down",
          sessionId,
          prompt: "Run while R15A22E08 is offline.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const resDown = await client.waitForRunTerminal(rDown.run.runId);
        assert.equal(resDown.run.status, "completed");
        for (const d of allDispatchesOf(resDown.run)) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
        }
        assert.ok(fleet.calderonMock.requests.length >= 1, "Offline peer run must fall back to Calderon");

        fleet.laptopMock.resetMetrics();
        fleet.calderonMock.resetMetrics();
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Open breaker skips offline R15A22E08" }]),
          SYNTH_WAVE,
        );
        const rOpenBreaker = await client.startRun({
          commandId: "t2-f7-03-open",
          sessionId,
          prompt: "Verify open circuit breaker skips tripped R15A22E08 cleanly.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const resOpen = await client.waitForRunTerminal(rOpenBreaker.run.runId);
        assert.equal(resOpen.run.status, "completed");
        for (const d of allDispatchesOf(resOpen.run)) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
        }
        assert.equal(fleet.laptopMock.requests.length, 0, "Open circuit breaker must send 0 requests to tripped peer");
        assert.ok(fleet.calderonMock.requests.length >= 1, "Open circuit breaker run must execute on Calderon");

        fleet.laptopMock.goOnline();
        await client.getOrchestratorModels({ refresh: true });
        fleet.laptopMock.resetMetrics();

        const rUp = await client.startRun({
          commandId: "t2-f7-03-up",
          sessionId,
          prompt: "Probe half-open recovery on R15A22E08.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const resUp = await client.waitForRunTerminal(rUp.run.runId);
        assert.equal(resUp.run.status, "completed");
        for (const d of allDispatchesOf(resUp.run)) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
        }
        assert.ok(fleet.laptopMock.requests.length >= 1, "Half-open recovery must restore R15A22E08");
        return { recoveredCalls: fleet.laptopMock.requests.length };
      }),
  },
  {
    id: "T2-F7-04",
    run: async () =>
      withCluster(async ({ fleet, client }) => {
        fleet.laptopMock.setDelayMs(15_000);
        const t0 = Date.now();
        const [fleetSnap, catSnap] = await Promise.all([
          client.getFleet({ refresh: true }),
          client.getOrchestratorModels({ refresh: true }),
        ]);
        const elapsedMs = Date.now() - t0;
        assert.equal(fleetSnap.ok, true);
        assert.ok(Array.isArray(catSnap.models));
        assertHardwareDtoShape(catSnap.hardware, { requireF6Fields: true, minGpus: 2 });
        assert.ok(elapsedMs < 8_000, `Bounded poller must not block 15s on hung peer (took ${elapsedMs}ms)`);
        return { elapsedMs };
      }),
  },
  {
    id: "T2-F7-05",
    run: async () =>
      withCluster(async ({ fleet, client }) => {
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 4096, memoryTotalMiB: 24564, utilizationPct: 20, temperatureC: 50, powerDrawW: 110 },
          DEFAULT_CALDERON_GPUS[1],
        ]);
        const snap1 = await client.getOrchestratorModels({ refresh: true });
        assert.equal(snap1.hardware.gpus[0].memoryUsedMiB, 4096);

        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 18432, memoryTotalMiB: 24564, utilizationPct: 88, temperatureC: 76, powerDrawW: 340 },
          DEFAULT_CALDERON_GPUS[1],
        ]);
        const snap2 = await client.getOrchestratorModels({ refresh: true });
        assert.equal(snap2.hardware.gpus[0].memoryUsedMiB, 18432);
        assert.equal(snap2.hardware.gpus[0].temperatureC, 76);
        assert.ok(snap2.hardware.telemetryAgeMs <= 5_000);
        return { mem1: snap1.hardware.gpus[0].memoryUsedMiB, mem2: snap2.hardware.gpus[0].memoryUsedMiB };
      }),
  },

  // ================= F8: PlacementCoordinator, Pool & Fault Resilience Boundaries =================
  {
    id: "T2-F8-01",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Offline at start.
        fleet.laptopMock.goOffline();
        fleet.leadMock.enqueuePlan(makePlanWave([{ agentKey: "exec_1", instructions: "Start with peer offline" }]), SYNTH_WAVE);
        const rStartOff = await client.startRun({
          commandId: "t2-f8-01-start-off",
          sessionId,
          prompt: "Start run with R15A22E08 offline.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const resA = await client.waitForRunTerminal(rStartOff.run.runId, { timeoutMs: 20_000 });
        assert.equal(resA.run.status, "completed");

        // Mid-run abrupt disconnect.
        fleet.laptopMock.goOnline();
        await client.getOrchestratorModels({ refresh: true });
        fleet.laptopMock.setDelayMs(500);
        fleet.calderonMock.setDelayMs(150);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Peer task interrupted mid-run" },
            { agentKey: "exec_2", instructions: "Calderon task survives disconnect" },
          ]),
          SYNTH_WAVE,
        );
        const rMidDrop = await client.startRun({
          commandId: "t2-f8-01-mid-drop",
          sessionId,
          prompt: "Survive abrupt R15A22E08 disconnect mid-run.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        await waitUntil(() => fleet.laptopMock.inFlight >= 1, 10_000, "laptopMock in-flight before disconnect");
        fleet.laptopMock.goOffline();
        const resB = await client.waitForRunTerminal(rMidDrop.run.runId, { timeoutMs: 20_000 });
        assert.ok(["completed", "partial"].includes(resB.run.status), `Expected clean completion/partial after mid-run drop, got ${resB.run.status}`);
        return { startOff: resA.run.status, midDrop: resB.run.status };
      }),
  },
  {
    id: "T2-F8-02",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        for (let i = 0; i < 3; i += 1) fleet.calderonMock.enqueueStatus(409, "slot contention burst");
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Burst task 1" },
            { agentKey: "exec_2", instructions: "Burst task 2" },
            { agentKey: "exec_3", instructions: "Burst task 3" },
            { agentKey: "exec_4", instructions: "Burst task 4" },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t2-f8-02",
          sessionId,
          prompt: "Survive concurrent 409 burst across Calderon and R15A22E08.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxParallel: 4,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.equal(allDispatchesOf(run).filter((d) => d.status === "completed").length, 4);
        return { calderonCalls: fleet.calderonMock.requests.length, laptopCalls: fleet.laptopMock.requests.length };
      }),
  },
  {
    id: "T2-F8-03",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // 1-GPU fit (cellgemma).
        const rSingle = await client.startRun({
          commandId: "t2-f8-03-single",
          sessionId,
          prompt: "Single-GPU compact placement.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const resSingle = await client.waitForRunTerminal(rSingle.run.runId);
        assert.equal(resSingle.run.status, "completed");
        const singleGpus = allDispatchesOf(resSingle.run)[0].gpuIds || [];
        assert.equal(singleGpus.length, 1);

        // Dual-GPU fit (qwen4-long > 24564 MiB single GPU).
        const rDual = await client.startRun({
          commandId: "t2-f8-03-dual",
          sessionId,
          prompt: "Dual-GPU oversized model placement.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4-long", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const resDual = await client.waitForRunTerminal(rDual.run.runId);
        assert.equal(resDual.run.status, "completed");
        const dualGpus = allDispatchesOf(resDual.run)[0].gpuIds || [];
        assert.ok(dualGpus.length >= 1);

        // 0-eligible-host boundary: all local/peer endpoints offline -> clean failure without hanging/crashing.
        fleet.calderonMock.goOffline();
        fleet.laptopMock.goOffline();
        const rZeroHost = await client.startRun({
          commandId: "t2-f8-03-zero-host",
          sessionId,
          prompt: "Fail gracefully with 0 eligible hosts online.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const resZeroHost = await client.waitForRunTerminal(rZeroHost.run.runId, { timeoutMs: 20_000 });
        assert.ok(["failed", "partial"].includes(resZeroHost.run.status), `Expected clean failed/partial with 0 hosts, got ${resZeroHost.run.status}`);
        const health = await client.getHealth();
        assert.equal(health.ok, true, "Server must remain healthy after 0-eligible-host run");
        return { singleLen: singleGpus.length, dualLen: dualGpus.length, zeroHostStatus: resZeroHost.run.status };
      }),
  },
  {
    id: "T2-F8-04",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Cap Calderon qwen4 to parallelSlots=1 with 250ms latency so excess dispatches overflow via PlacementLease to R15A22E08.
        fleet.calderonMock.setModels(
          DEFAULT_CALDERON_MODELS.map((m) => (m.id === "qwen4" ? { ...m, parallelSlots: 1 } : m)),
        );
        await client.getOrchestratorModels({ refresh: true });
        fleet.calderonMock.setDelayMs(250);
        fleet.laptopMock.setDelayMs(60);

        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Queue item 1" },
            { agentKey: "exec_2", instructions: "Queue item 2" },
            { agentKey: "exec_3", instructions: "Queue item 3" },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t2-f8-04",
          sessionId,
          prompt: "Overflow excess saturated Calderon dispatches to R15A22E08.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxParallel: 4,
          },
        });
        const res = await client.waitForRunTerminal(started.run.runId);
        assert.equal(res.run.status, "completed");
        for (const d of allDispatchesOf(res.run)) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
        }
        assert.ok(fleet.laptopMock.requests.length >= 1, "Saturated Calderon must overflow to R15A22E08");
        return { calderon: fleet.calderonMock.requests.length, laptop: fleet.laptopMock.requests.length };
      }),
  },
  {
    id: "T2-F8-05",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // qwen4-uncensored exists ONLY on Calderon, not on R15A22E08 (laptopMock serves qwen4 only).
        fleet.calderonMock.setModels(
          DEFAULT_CALDERON_MODELS.map((m) => (m.id === "qwen4" ? { ...m, parallelSlots: 1 } : m)),
        );
        fleet.laptopMock.setModels(DEFAULT_LAPTOP_MODELS.filter((m) => m.id === "qwen4"));
        await client.getOrchestratorModels({ refresh: true });
        fleet.calderonMock.setDelayMs(250);
        fleet.laptopMock.setDelayMs(60);

        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Run qwen4-uncensored strictly on capable host" },
            { agentKey: "exec_2", instructions: "Run shared qwen4 task 1 under saturation" },
            { agentKey: "exec_3", instructions: "Run shared qwen4 task 2 under saturation" },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t2-f8-05",
          sessionId,
          prompt: "Verify capability isolation prevents misrouting qwen4-uncensored to R15A22E08 under Calderon qwen4 saturation.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4-uncensored", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxParallel: 4,
          },
        });
        const res = await client.waitForRunTerminal(started.run.runId);
        assert.equal(res.run.status, "completed");
        for (const d of allDispatchesOf(res.run)) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
        }
        assert.ok(fleet.laptopMock.requests.length >= 1, "Saturated Calderon qwen4 must overflow to R15A22E08");
        assert.ok(
          fleet.calderonMock.requests.some((r) => r.model === "qwen4-uncensored"),
          "qwen4-uncensored must execute on Calderon",
        );
        assert.equal(
          fleet.laptopMock.requests.some((r) => r.model === "qwen4-uncensored"),
          false,
          "qwen4-uncensored must never misroute to R15A22E08",
        );
        return { calderonModels: fleet.calderonMock.requests.map((r) => r.model), laptopModels: fleet.laptopMock.requests.map((r) => r.model) };
      }),
  },

  // ================= F9: Intra-Wave DAG, ATMS, Epoch, Harbor & Bypass Boundaries =================
  {
    id: "T2-F9-01",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Test empty-dispatch synthesize-after-1-dispatch boundary vs diamond multi-branch DAG.
        // Note: empty Blackboard cannot synthesize (parse.ts rule), so Wave 1 has 1 minimal dispatch then Wave 2 synthesizes.
        fleet.leadMock.enqueuePlan(makePlanWave([{ agentKey: "exec_1", instructions: "Minimal 1-dispatch wave" }]), SYNTH_WAVE);
        const rMin = await client.startRun({
          commandId: "t2-f9-01-min",
          sessionId,
          prompt: "Minimal 1-dispatch wave boundary.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
          },
        });
        const resMin = await client.waitForRunTerminal(rMin.run.runId);
        assert.equal(resMin.run.status, "completed");
        assert.equal(allDispatchesOf(resMin.run).length, 1);

        // Diamond DAG: 2 parallel Wave 1 branches -> Wave 2 join node depending on both ["A1", "A2"].
        const order = [];
        fleet.calderonMock.setHandler(async (rec) => {
          order.push(rec.model);
          return { content: `### Key Findings\n- Branch ${rec.model} ok\n### Confidence\nhigh` };
        });
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Branch A1" },
            { agentKey: "exec_2", instructions: "Branch A2" },
          ]),
          makePlanWave([{ agentKey: "exec_3", instructions: "Join A1 and A2", dependsOnArtifacts: ["A1", "A2"] }]),
          SYNTH_WAVE,
        );
        const rDag = await client.startRun({
          commandId: "t2-f9-01-dag",
          sessionId,
          prompt: "Multi-branch diamond DAG dependency boundary.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxWaves: 4,
          },
        });
        const resDag = await client.waitForRunTerminal(rDag.run.runId);
        assert.equal(resDag.run.status, "completed");
        assert.equal(resDag.run.waves.length, 2);
        assert.equal(order[order.length - 1], "cellgemma", "Join node cellgemma must run after both Wave 1 branches");
        return { minDispatches: 1, dagOrder: order };
      }),
  },
  {
    id: "T2-F9-02",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.setDelayMs(600);
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Work on volatile premise P1", premiseIds: ["P1"] }]),
          makePlanWave([{ agentKey: "exec_1", instructions: "Recompute under updated epoch", premiseIds: ["P1"] }]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t2-f9-02",
          sessionId,
          prompt: "Enforce stale epoch rejection when P1 invalidates mid-flight.",
          initialPremises: [{ id: "P1", kind: "assumption", label: "Baseline premise", status: "valid" }],
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            epochFencing: true,
            recoveryPolicy: "local-repair",
          },
        });
        await waitUntil(() => fleet.calderonMock.inFlight >= 1, 10_000, "calderonMock in-flight before premise invalidation");
        const injRes = await client.injectRunEvent(started.run.runId, {
          kind: "assumption",
          action: "invalidate",
          premiseId: "P1",
          summary: "P1 invalidated while dispatch in flight",
        });
        assert.equal(injRes.accepted, true, "injectRunEvent must be accepted while run is active");
        const { run } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 25_000 });
        assertValidRunView(run, { expectTerminal: true });
        assert.ok((run.resilience?.stateEpoch ?? 1) >= 2, `Expected stateEpoch >= 2, got ${run.resilience?.stateEpoch}`);
        assert.ok(
          Array.isArray(run.resilience?.changeEvents) && run.resilience.changeEvents.length >= 1,
          "Expected >= 1 changeEvent after P1 invalidation",
        );
        return { stateEpoch: run.resilience?.stateEpoch, status: run.status };
      }),
  },
  {
    id: "T2-F9-03",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.setDelayMs(500);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Task on P1", premiseIds: ["P1"], correlationGroup: "source:api-a" },
            { agentKey: "exec_2", instructions: "Task on P2", premiseIds: ["P2"], correlationGroup: "source:api-a" },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t2-f9-03",
          sessionId,
          prompt: "Correlated group premise invalidation mid-wave.",
          initialPremises: [
            { id: "P1", kind: "evidence", label: "Source A1", status: "valid", correlationGroup: "source:api-a" },
            { id: "P2", kind: "evidence", label: "Source A2", status: "valid", correlationGroup: "source:api-a" },
          ],
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            correlationAware: true,
            epochFencing: true,
          },
        });
        await waitUntil(() => fleet.calderonMock.inFlight >= 1, 10_000, "calderonMock in-flight before correlated invalidation");
        const injRes = await client.injectRunEvent(started.run.runId, {
          kind: "evidence",
          action: "invalidate",
          premiseId: "P1",
          correlationGroup: "source:api-a",
          correlationScope: "group",
          summary: "Correlated source:api-a failure",
        });
        assert.equal(injRes.accepted, true, "injectRunEvent must be accepted while run is active");
        const { run } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 25_000 });
        assertValidRunView(run, { expectTerminal: true });
        assert.ok(Array.isArray(run.resilience?.changeEvents) && run.resilience.changeEvents.length >= 1);
        assert.ok((run.resilience?.stateEpoch ?? 1) >= 2, `Expected stateEpoch >= 2, got ${run.resilience?.stateEpoch}`);
        return { changeEvents: run.resilience.changeEvents.length, epoch: run.resilience.stateEpoch };
      }),
  },
  {
    id: "T2-F9-04",
    run: async () =>
      withCluster(async ({ client, cluster, sessionId }) => {
        // Part A: Harbor pass boundary.
        const rPass = await client.startRun({
          commandId: "t2-f9-04-pass",
          sessionId,
          prompt: "Harbor strict pass boundary.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "workspace-write" }],
            verificationPolicy: "off",
            workspaceAccess: "workspace-write",
            harborPolicy: "strict",
            harborTestCommand: ["node", "--test", "test/math.test.mjs"],
          },
        });
        const resPass = await client.waitForRunTerminal(rPass.run.runId);
        assert.equal(resPass.run.status, "completed");
        const evPass = await client.getRunEvents(rPass.run.runId);
        assert.ok(evPass.harborRuns.length >= 1 && evPass.harborRuns[0].status === "passed", `Expected Harbor status "passed", got ${evPass.harborRuns[0]?.status}`);

        // Part B: Harbor failing command boundary records status="failed" cleanly without hanging.
        const rFail = await client.startRun({
          commandId: "t2-f9-04-fail",
          sessionId,
          prompt: "Harbor strict fail command boundary.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "workspace-write" }],
            verificationPolicy: "off",
            workspaceAccess: "workspace-write",
            harborPolicy: "strict",
            harborTestCommand: ["node", "-e", "process.exit(1)"],
          },
        });
        const resFail = await client.waitForRunTerminal(rFail.run.runId);
        assertValidRunView(resFail.run, { expectTerminal: true });
        const evFail = await client.getRunEvents(rFail.run.runId);
        assert.ok(evFail.harborRuns.length >= 1, "Failing Harbor command must still record harborRuns telemetry");
        assert.equal(evFail.harborRuns[0].status, "failed", `Expected Harbor status "failed", got ${evFail.harborRuns[0]?.status}`);
        return { passHarbor: evPass.harborRuns[0].status, failHarbor: evFail.harborRuns[0].status };
      }),
  },
  {
    id: "T2-F9-05",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // maxWaves = 1 boundary forces synthesis even if Lead wants extra waves.
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Wave 1" }]),
          makePlanWave([{ agentKey: "exec_1", instructions: "Wave 2 should be capped" }]),
          SYNTH_WAVE,
        );
        const rCap1 = await client.startRun({
          commandId: "t2-f9-05-cap1",
          sessionId,
          prompt: "Enforce maxWaves=1 boundary.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            maxWaves: 1,
          },
        });
        const resCap1 = await client.waitForRunTerminal(rCap1.run.runId);
        assert.equal(resCap1.run.status, "completed");
        assert.equal(resCap1.run.waves.length, 1, "maxWaves=1 must stop after Wave 1");

        // maxWaves = 3 allows multi-wave execution.
        fleet.leadMock.resetMetrics();
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Wave 1" }]),
          makePlanWave([{ agentKey: "exec_1", instructions: "Wave 2", dependsOnArtifacts: ["A1"] }]),
          SYNTH_WAVE,
        );
        const rCap3 = await client.startRun({
          commandId: "t2-f9-05-cap3",
          sessionId,
          prompt: "Allow 2 waves under maxWaves=3.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            maxWaves: 3,
          },
        });
        const resCap3 = await client.waitForRunTerminal(rCap3.run.runId);
        assert.equal(resCap3.run.status, "completed");
        assert.equal(resCap3.run.waves.length, 2);
        return { cap1Waves: resCap1.run.waves.length, cap3Waves: resCap3.run.waves.length };
      }),
  },

  // ================= F10: Additive UI Placement DTO Compatibility Boundaries =================
  {
    id: "T2-F10-01",
    run: async () =>
      withCluster(async ({ fleet, client, cluster }) => {
        fleet.setGpuState([]);
        await client.getOrchestratorModels({ refresh: true });
        const bpZero = await client.compileBlueprint({
          orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
          executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" }],
        });
        assert.ok(bpZero.blueprint.topologyId);
        assert.equal(bpZero.blueprint.gpuSchedule.gpuCount, 0);

        fleet.setGpuState(DEFAULT_CALDERON_GPUS);
        await client.getOrchestratorModels({ refresh: true });
        const bpTwo = await client.compileBlueprint({
          orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
          executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" }],
        });
        assert.equal(bpTwo.blueprint.gpuSchedule.gpuCount, 2);
        assert.ok(typeof bpTwo.blueprint.compiledSystemBriefing === "string" && bpTwo.blueprint.compiledSystemBriefing.length > 0);
        return { zeroGpus: bpZero.blueprint.gpuSchedule.gpuCount, twoGpus: bpTwo.blueprint.gpuSchedule.gpuCount };
      }),
  },
  {
    id: "T2-F10-02",
    run: async () =>
      withCluster(async ({ fleet, client }) => {
        fleet.laptopMock.goOffline();
        const cat = await client.getOrchestratorModels({ refresh: true });
        assertHardwareDtoShape(cat.hardware, { requireF6Fields: false, minGpus: 2 });
        assert.ok(Array.isArray(cat.models) && cat.models.length >= 1);
        assert.ok(Array.isArray(cat.presets));
        return { models: cat.models.length, presets: cat.presets.length };
      }),
  },
  {
    id: "T2-F10-03",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.setDelayMs(600);
        fleet.leadMock.enqueuePlan(makePlanWave([{ agentKey: "exec_1", instructions: "Long task to cancel" }]), SYNTH_WAVE);
        const started = await client.startRun({
          commandId: "t2-f10-03-stop",
          sessionId,
          prompt: "Stop run mid-dispatch and inspect UI DTO compatibility.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" }],
            verificationPolicy: "off",
          },
        });
        await waitUntil(() => fleet.calderonMock.inFlight >= 1, 10_000, "calderonMock in-flight before stopRun");
        await client.stopRun(started.run.runId, { writeSynthesis: false });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assertValidRunView(run, { expectTerminal: true });
        for (const d of allDispatchesOf(run)) {
          assertDispatchDtoShape(d, { requireF6Fields: false });
        }
        return { stoppedStatus: run.status, dispatches: allDispatchesOf(run).length };
      }),
  },
  {
    id: "T2-F10-04",
    run: async () =>
      withCluster(async ({ client, cluster, sessionId }) => {
        const started = await client.startRun({
          commandId: "t2-f10-04",
          sessionId,
          prompt: "Companion run monitor limit boundary check.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        await client.waitForRunTerminal(started.run.runId);

        const r1 = await client.request("/api/companion/orchestrator/runs?limit=1");
        assert.equal(r1.status, 200);
        assert.ok(Array.isArray(r1.json?.runs) && r1.json.runs.length <= 1);

        const r50 = await client.request("/api/companion/orchestrator/runs?limit=50");
        assert.equal(r50.status, 200);
        assert.ok(Array.isArray(r50.json?.runs));

        const r0 = await client.request("/api/companion/orchestrator/runs?limit=0");
        assert.equal(r0.status, 400);

        const r51 = await client.request("/api/companion/orchestrator/runs?limit=51");
        assert.equal(r51.status, 400);
        return { minOk: r1.status, maxOk: r50.status, underErr: r0.status, overErr: r51.status };
      }),
  },
  {
    id: "T2-F10-05",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.setDelayMs(150);
        const sse = await client.openEventsSse();
        try {
          const started = await client.startRun({
            commandId: "t2-f10-05",
            sessionId,
            prompt: "Verify all SSE orchestrator-run frames stay valid across lifecycle.",
            config: {
              orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
              executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" }],
              verificationPolicy: "off",
            },
          });
          const runId = started.run.runId;
          await sse.waitUntil(
            () => sse.orchestratorRunEvents.some((e) => e.run?.runId === runId && e.run?.status === "completed"),
            15_000,
            "SSE terminal frame",
          );
          const frames = sse.orchestratorRunEvents.filter((e) => e.run?.runId === runId);
          assert.ok(frames.length >= 2, `Expected multiple lifecycle SSE frames, got ${frames.length}`);
          for (const frame of frames) {
            assertValidRunView(frame.run, { expectTerminal: false });
          }
          const finalRun = (await client.getRun(runId)).run;
          assert.equal(frames[frames.length - 1].run.status, finalRun.status);
          return { frameCount: frames.length };
        } finally {
          await sse.close();
        }
      }),
  },

  // ================= F11: Budget Ceiling, Usage Clamping & Zero-Lead Boundaries =================
  {
    id: "T2-F11-01",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Tight token ceiling: 150 tokens exceeded in Wave 1 -> halts before Wave 2.
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Wave 1 exceeds 150 token cap" }]),
          makePlanWave([{ agentKey: "exec_1", instructions: "Wave 2 must not execute", dependsOnArtifacts: ["A1"] }]),
          SYNTH_WAVE,
        );
        const rTight = await client.startRun({
          commandId: "t2-f11-01-tight",
          sessionId,
          prompt: "Enforce tight maxTotalTokens=150 ceiling.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            maxTotalTokens: 150,
            maxWaves: 4,
          },
        });
        const resTight = await client.waitForRunTerminal(rTight.run.runId);
        assertValidRunView(resTight.run, { expectTerminal: true });
        assert.equal(resTight.run.budgetLedger?.exceeded, true, "Tight maxTotalTokens=150 must trip budgetLedger.exceeded");
        assert.equal(resTight.run.waves.length, 1, "Budget breach must halt before Wave 2");

        // Generous ceiling: 100000 tokens -> completes all waves without exceeding.
        fleet.leadMock.resetMetrics();
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Wave 1" }]),
          makePlanWave([{ agentKey: "exec_1", instructions: "Wave 2", dependsOnArtifacts: ["A1"] }]),
          SYNTH_WAVE,
        );
        const rWide = await client.startRun({
          commandId: "t2-f11-01-wide",
          sessionId,
          prompt: "Allow 2 waves under generous maxTotalTokens=100000.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            maxTotalTokens: 100000,
            maxWaves: 4,
          },
        });
        const resWide = await client.waitForRunTerminal(rWide.run.runId);
        assert.equal(resWide.run.status, "completed");
        assert.equal(resWide.run.budgetLedger?.exceeded, false);
        assert.equal(resWide.run.waves.length, 2);
        return { tightExceeded: resTight.run.budgetLedger?.exceeded, wideExceeded: resWide.run.budgetLedger?.exceeded };
      }),
  },
  {
    id: "T2-F11-02",
    run: async () =>
      withCluster(async ({ client }) => {
        const u0 = await client.getUsage({ days: 0 });
        assert.equal(u0.days, 1, "days=0 must clamp to 1");
        const u1 = await client.getUsage({ days: 1 });
        assert.equal(u1.days, 1);
        const u365 = await client.getUsage({ days: 365 });
        assert.equal(u365.days, 365);
        const u999 = await client.getUsage({ days: 999 });
        assert.equal(u999.days, 365, "days=999 must clamp to 365");
        const uNan = await client.getUsage({ days: "abc" });
        assert.equal(uNan.days, 30, "non-numeric days must default to 30");
        return { clamped: [u0.days, u1.days, u365.days, u999.days, uNan.days] };
      }),
  },
  {
    id: "T2-F11-03",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.leadMock.resetMetrics();
        const rDirect = await client.startRun({
          commandId: "t2-f11-03-direct",
          sessionId,
          prompt: "Direct single zero paid Lead calls.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const resDirect = await client.waitForRunTerminal(rDirect.run.runId);
        assert.equal(resDirect.run.status, "completed");
        assertPaidLeadInvariance({
          baselineLeadCalls: 0,
          upgradedLeadCalls: fleet.leadMock.totalLeadCalls,
          baselineLeadTokens: 0,
          upgradedLeadTokens: fleet.leadMock.totalTokens,
          label: "T2-F11-03-direct",
        });

        const rPeer = await client.startRun({
          commandId: "t2-f11-03-peer",
          sessionId,
          prompt: "Peer handoff zero paid Lead calls across Calderon and R15A22E08.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            executionRegime: "peer-handoff",
          },
        });
        const resPeer = await client.waitForRunTerminal(rPeer.run.runId);
        assert.equal(resPeer.run.status, "completed");
        assertPaidLeadInvariance({
          baselineLeadCalls: 0,
          upgradedLeadCalls: fleet.leadMock.totalLeadCalls,
          baselineLeadTokens: 0,
          upgradedLeadTokens: fleet.leadMock.totalTokens,
          label: "T2-F11-03-peer",
        });
        return { leadCalls: fleet.leadMock.totalLeadCalls, leadTokens: fleet.leadMock.totalTokens };
      }),
  },
  {
    id: "T2-F11-04",
    run: async () =>
      withCluster(async ({ client, cluster, sessionId }) => {
        const started = await client.startRun({
          commandId: "t2-f11-04-cost",
          sessionId,
          prompt: "Verify maxCostUsd ceiling preservation in budgetLedger.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            maxCostUsd: 0.000001,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assertValidRunView(run, { expectTerminal: true });
        assert.equal(run.budgetLedger?.maxCostUsd, 0.000001);

        const startedUnset = await client.startRun({
          commandId: "t2-f11-04-unset",
          sessionId,
          prompt: "Verify unset maxCostUsd stays null.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
          },
        });
        const resUnset = await client.waitForRunTerminal(startedUnset.run.runId);
        assert.equal(resUnset.run.budgetLedger?.maxCostUsd, null);
        return { setCap: run.budgetLedger?.maxCostUsd, unsetCap: resUnset.run.budgetLedger?.maxCostUsd };
      }),
  },
  {
    id: "T2-F11-05",
    run: async () =>
      withCluster(async ({ fleet, srv, client, cluster, sessionId }) => {
        fleet.leadMock.resetMetrics();
        const payload = {
          commandId: "t2-f11-05-idem",
          sessionId,
          prompt: "Idempotent commandId must not double-charge Lead calls.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
          },
        };
        const first = await client.startRun(payload);
        const dup = await client.startRun(payload);
        assert.equal(dup.run.runId, first.run.runId, "Duplicate commandId in same session must return existing run");

        const { run } = await client.waitForRunTerminal(first.run.runId);
        assert.equal(run.status, "completed");
        const callsAfterFirst = fleet.leadMock.totalLeadCalls;

        // Replay after terminal completion must still return the existing run without extra Lead calls.
        const postDup = await client.startRun(payload);
        assert.equal(postDup.run.runId, first.run.runId);
        assert.equal(fleet.leadMock.totalLeadCalls, callsAfterFirst, "Idempotent replay must incur 0 additional Lead calls");

        // Different session reusing same commandId must return HTTP 409.
        const otherSession = await srv.client.createSession({
          cwd: srv.workspaceDir,
          providerId: "api",
          accountId: cluster.accounts.lead.id,
          modelId: "muse-wonder-full-1.0",
        });
        const conflict = await client.request("/api/orchestrator/runs", {
          method: "POST",
          body: { ...payload, sessionId: otherSession.sessionId || otherSession.id },
        });
        assert.equal(conflict.status, 409);
        return { leadCalls: fleet.leadMock.totalLeadCalls, conflictStatus: conflict.status };
      }),
  },
];
