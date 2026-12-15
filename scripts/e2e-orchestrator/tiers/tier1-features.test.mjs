import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assertDispatchDtoShape,
  assertHardwareDtoShape,
  assertNegligiblePlacementOverhead,
  assertPaidLeadInvariance,
  assertValidRunView,
} from "../lib/contracts.mjs";
import { DEFAULT_CALDERON_MODELS, registerMockCluster, startMockFleet, waitUntil } from "../lib/mock-fleet.mjs";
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

export const TIER1_TESTS = [
  // ================= F3: Accurate Vision vs Text-Only Slot Concurrency =================
  {
    id: "T1-F3-01",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.setModelDelayMs("qwen4", 220);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Summarize src/math.mjs add function (text-only)." },
            { agentKey: "exec_2", instructions: "Summarize src/math.mjs clamp function (text-only)." },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t1-f3-01",
          sessionId,
          prompt: "Inspect two math functions in parallel without images.",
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
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.ok(
          (fleet.calderonMock.perModelPeakConcurrency.qwen4 || 0) >= 2,
          `Expected text-only qwen4 peakConcurrency >= 2, got ${fleet.calderonMock.perModelPeakConcurrency.qwen4}`,
        );
        return { qwen4Peak: fleet.calderonMock.perModelPeakConcurrency.qwen4 };
      }),
  },
  {
    id: "T1-F3-02",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.setModelDelayMs("medgemma", 220);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Analyze clinical biomarker panel A (text-only)." },
            { agentKey: "exec_2", instructions: "Analyze clinical biomarker panel B (text-only)." },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t1-f3-02",
          sessionId,
          prompt: "Compare two text-only clinical panels concurrently using medgemma.",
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
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.ok(
          (fleet.calderonMock.perModelPeakConcurrency.medgemma || 0) >= 2,
          `Expected text-only medgemma peakConcurrency >= 2, got ${fleet.calderonMock.perModelPeakConcurrency.medgemma}`,
        );
        return { medgemmaPeak: fleet.calderonMock.perModelPeakConcurrency.medgemma };
      }),
  },
  {
    id: "T1-F3-03",
    run: async () =>
      withCluster({ registerOptions: { includeLaptop: false } }, async ({ fleet, srv, client, cluster, sessionId }) => {
        // First verify F3 decouples text-only qwen4 from vision slot=1 serialization.
        const textBp = await client.compileBlueprint({
          orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
          executors: [
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
          ],
          hasWorkspace: true,
        });
        const qwenGroup = textBp.blueprint.gpuSchedule.cohostGroups.find((g) => /qwen4/i.test(g.canonicalModelId));
        assert.ok(
          (qwenGroup?.maxGroupParallel ?? 0) >= 2,
          `Expected text-only qwen4 maxGroupParallel >= 2 before vision check, got ${qwenGroup?.maxGroupParallel}`,
        );

        const pngStub = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          "base64",
        );
        await writeFile(join(srv.workspaceDir, "chart.png"), pngStub);
        fleet.calderonMock.setHandler(async (rec, idx) => {
          const hasReadImage =
            Array.isArray(rec.body?.tools) &&
            rec.body.tools.some((t) => t?.function?.name === "read_image" || t?.name === "read_image");
          const hasToolResult = Array.isArray(rec.body?.messages) && rec.body.messages.some((m) => m?.role === "tool");
          if (hasReadImage && !hasToolResult) {
            return {
              content: null,
              toolCalls: [{ id: `call_img_${idx}`, name: "read_image", arguments: JSON.stringify({ path: "chart.png" }) }],
              delayMs: 20,
              promptTokens: 80,
              completionTokens: 20,
            };
          }
          return {
            content: "### Key Findings\n- Visually inspected chart.png.\n### Confidence\nhigh",
            delayMs: 180,
            promptTokens: 120,
            completionTokens: 35,
          };
        });
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", mode: "read-only", instructions: "Inspect chart.png visually." },
            { agentKey: "exec_2", mode: "read-only", instructions: "Inspect chart.png legend visually." },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t1-f3-03",
          sessionId,
          prompt: "Inspect chart.png across two vision executors.",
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
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.ok(
          fleet.calderonMock.visionRequests.length >= 2,
          `Expected >= 2 real multimodal image_url requests, got ${fleet.calderonMock.visionRequests.length}`,
        );
        assert.equal(
          fleet.calderonMock.perModelPeakConcurrency.qwen4 || 0,
          1,
          "Vision-input dispatches must serialize at slot=1 to prevent multimodal KV stall",
        );
        return {
          visionSlotPeak: fleet.calderonMock.perModelPeakConcurrency.qwen4,
          visionRequests: fleet.calderonMock.visionRequests.length,
        };
      }),
  },
  {
    id: "T1-F3-04",
    run: async () =>
      withCluster(async ({ client, cluster }) => {
        const bpRes = await client.compileBlueprint({
          orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
          executors: [
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
          ],
          hasWorkspace: true,
          workspaceAccess: "read-only",
        });
        const qwenGroup = bpRes.blueprint.gpuSchedule.cohostGroups.find((g) => /qwen4/i.test(g.canonicalModelId));
        assert.ok(qwenGroup, "Expected cohostGroup for qwen4");
        assert.ok(
          (qwenGroup.maxGroupParallel ?? 0) >= 2,
          `Expected text-only qwen4 maxGroupParallel >= 2, got ${qwenGroup.maxGroupParallel}`,
        );
        return { maxGroupParallel: qwenGroup.maxGroupParallel };
      }),
  },
  {
    id: "T1-F3-05",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.setDelayMs(180);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Text task 1" },
            { agentKey: "exec_2", instructions: "Text task 2" },
            { agentKey: "exec_3", instructions: "Text task 3" },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t1-f3-05",
          sessionId,
          prompt: "Run text-only wave across qwen4, medgemma, and cellgemma.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxParallel: 4,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.ok(fleet.calderonMock.peakConcurrency >= 2, `Expected peakConcurrency >= 2, got ${fleet.calderonMock.peakConcurrency}`);
        return { peakConcurrency: fleet.calderonMock.peakConcurrency };
      }),
  },

  // ================= F4: Subset Co-Hosting Pack Planner =================
  {
    id: "T1-F4-01",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.setDelayMs(200);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Code analysis on Calderon" },
            { agentKey: "exec_2", instructions: "Biology annotation on Calderon" },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t1-f4-01",
          sessionId,
          prompt: "Co-host qwen4 and cellgemma on 2x RTX 4090.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxParallel: 4,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.equal(run.blueprint.gpuSchedule.localBatchingActive, false, "qwen4 + cellgemma fit 48GB without coarse serialization");
        assert.ok(fleet.calderonMock.peakConcurrency >= 2, "Compatible subset must run concurrently");
        return { peakConcurrency: fleet.calderonMock.peakConcurrency };
      }),
  },
  {
    id: "T1-F4-02",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.setDelayMs(200);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "qwen4 task" },
            { agentKey: "exec_2", instructions: "cellgemma task" },
            { agentKey: "exec_3", instructions: "qwen4-long heavy task" },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t1-f4-02",
          sessionId,
          prompt: "Pack compatible subset qwen4+cellgemma alongside oversized qwen4-long.",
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
        assert.ok(
          fleet.calderonMock.peakConcurrency >= 2,
          `Subset packing must run compatible pair concurrently (peak=${fleet.calderonMock.peakConcurrency})`,
        );
        return { peakConcurrency: fleet.calderonMock.peakConcurrency };
      }),
  },
  {
    id: "T1-F4-03",
    run: async () =>
      withCluster(async ({ client, cluster }) => {
        const bpRes = await client.compileBlueprint({
          orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
          executors: [
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4-long", executionMode: "pure-inference" },
          ],
          hasWorkspace: true,
        });
        const sched = bpRes.blueprint.gpuSchedule;
        assert.ok(Array.isArray(sched.cohostGroups) && sched.cohostGroups.length >= 2);
        const hasPackInfo =
          Array.isArray(sched.cohostPacks) ||
          sched.cohostGroups.some((g) => Boolean(g.cohostGroupId));
        assert.ok(hasPackInfo, "Blueprint gpuSchedule must expose F4 cohostPacks / cohostGroupId metadata");
        return { groupCount: sched.cohostGroups.length };
      }),
  },
  {
    id: "T1-F4-04",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 1024, memoryTotalMiB: 24564, utilizationPct: 5, temperatureC: 42, powerDrawW: 35 },
          { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 1024, memoryTotalMiB: 24564, utilizationPct: 5, temperatureC: 41, powerDrawW: 32 },
        ]);
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Compact single-GPU cellgemma task" }]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t1-f4-04",
          sessionId,
          prompt: "Run compact specialist without unnecessary dual-GPU spanning.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        const dispatches = allDispatchesOf(run);
        assert.ok(dispatches.length >= 1);
        assert.equal(dispatches[0].gpuIds?.length, 1, `Expected 1 GPU for compact cellgemma, got ${JSON.stringify(dispatches[0].gpuIds)}`);
        return { gpuIds: dispatches[0].gpuIds };
      }),
  },
  {
    id: "T1-F4-05",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.setDelayMs(180);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Wave 1 qwen4" },
            { agentKey: "exec_2", instructions: "Wave 1 cellgemma" },
          ]),
          makePlanWave([{ agentKey: "exec_2", instructions: "Wave 2 cellgemma follow-up", dependsOnArtifacts: ["A1"] }]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t1-f4-05",
          sessionId,
          prompt: "Two-wave co-hosted subset pipeline.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxWaves: 4,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.equal(run.waves.length, 2);
        assert.ok(fleet.calderonMock.peakConcurrency >= 2);
        return { waves: run.waves.length, peak: fleet.calderonMock.peakConcurrency };
      }),
  },

  // ================= F5: Multi-GPU planGpuPlacement, Telemetry Cache & 409/503 Retry =================
  {
    id: "T1-F5-01",
    run: async () =>
      withCluster(async ({ client, cluster, sessionId }) => {
        const started = await client.startRun({
          commandId: "t1-f5-01",
          sessionId,
          prompt: "Place single-GPU cellgemma model cleanly.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        const dispatches = allDispatchesOf(run);
        assert.equal(dispatches.length, 1);
        assert.equal(dispatches[0].gpuIds?.length, 1, `Expected single GPU placement, got ${JSON.stringify(dispatches[0].gpuIds)}`);
        return { gpuIds: dispatches[0].gpuIds };
      }),
  },
  {
    id: "T1-F5-02",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 16000, memoryTotalMiB: 24564, utilizationPct: 60, temperatureC: 68, powerDrawW: 210 },
          { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24564, utilizationPct: 4, temperatureC: 41, powerDrawW: 32 },
        ]);
        await client.getOrchestratorModels({ refresh: true });
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Place medgemma on GPU with free headroom" }]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t1-f5-02",
          sessionId,
          prompt: "Avoid constrained GPU 0 and place on GPU 1.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        const dispatches = allDispatchesOf(run);
        assert.ok(dispatches[0].gpuIds?.includes(1), `Expected placement on GPU 1, got ${JSON.stringify(dispatches[0].gpuIds)}`);
        return { gpuIds: dispatches[0].gpuIds };
      }),
  },
  {
    id: "T1-F5-03",
    run: async () =>
      withCluster(async ({ fleet, client }) => {
        fleet.nvidiaSmi.resetInvocationCount();
        await client.getLocalRuntime({ refresh: false });
        await client.getLocalRuntime({ refresh: false });
        await client.getLocalRuntime({ refresh: false });
        await client.getLocalRuntime({ refresh: false });
        const calls = fleet.nvidiaSmi.getInvocationCount();
        assert.ok(calls <= 2, `Expected hardware telemetry cache to limit nvidia-smi calls <= 2, got ${calls}`);
        return { nvidiaSmiCalls: calls };
      }),
  },
  {
    id: "T1-F5-04",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Enqueue 2 consecutive 409s so engine.ts single wave-end retry alone is insufficient;
        // directChatCompletion retry (F5) is required to recover.
        fleet.calderonMock.enqueueStatus(409, "slot busy 1");
        fleet.calderonMock.enqueueStatus(409, "slot busy 2");
        fleet.calderonMock.enqueueSpec({ content: "Recovered after 409 slot retries.", promptTokens: 80, completionTokens: 20 });
        const started = await client.startRun({
          commandId: "t1-f5-04",
          sessionId,
          prompt: "Verify 409 retry in directChatCompletion.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed", `Expected recovery after transient 409s, failure=${run.failure}`);
        assert.ok(fleet.calderonMock.requests.length >= 3, `Expected >= 3 attempts after 2x 409, got ${fleet.calderonMock.requests.length}`);
        return { attempts: fleet.calderonMock.requests.length };
      }),
  },
  {
    id: "T1-F5-05",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Enqueue 2 consecutive 503s so directChatCompletion retry (F5) is required to recover.
        fleet.calderonMock.enqueueStatus(503, "loading model 1");
        fleet.calderonMock.enqueueStatus(503, "loading model 2");
        fleet.calderonMock.enqueueSpec({ content: "Recovered after 503 retries.", promptTokens: 80, completionTokens: 20 });
        const started = await client.startRun({
          commandId: "t1-f5-05",
          sessionId,
          prompt: "Verify 503 retry in directChatCompletion.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed", `Expected recovery after transient 503s, failure=${run.failure}`);
        assert.ok(fleet.calderonMock.requests.length >= 3, `Expected >= 3 attempts after 2x 503, got ${fleet.calderonMock.requests.length}`);
        return { attempts: fleet.calderonMock.requests.length };
      }),
  },

  // ================= F6: Additive Hardware & Dispatch Placement Telemetry =================
  {
    id: "T1-F6-01",
    run: async () =>
      withCluster(async ({ fleet, client }) => {
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 2048, memoryTotalMiB: 24564, utilizationPct: 37, temperatureC: 61, powerDrawW: 185.5 },
          { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 1024, memoryTotalMiB: 24564, utilizationPct: 12, temperatureC: 49, powerDrawW: 72.0 },
        ]);
        const catalog = await client.getOrchestratorModels({ refresh: true });
        assertHardwareDtoShape(catalog.hardware, { requireF6Fields: true, minGpus: 2 });
        assert.equal(catalog.hardware.gpus[0].temperatureC, 61);
        assert.equal(catalog.hardware.gpus[0].utilizationPct, 37);
        return { gpus: catalog.hardware.gpus };
      }),
  },
  {
    id: "T1-F6-02",
    run: async () =>
      withCluster(async ({ client }) => {
        const catalog = await client.getOrchestratorModels({ refresh: true });
        assertHardwareDtoShape(catalog.hardware, { requireF6Fields: true, minGpus: 2 });
        assert.equal(catalog.hardware.gpuCount, 2);
        assert.equal(catalog.hardware.totalGpuVramMiB, 49128);
        return { hostsCount: catalog.hardware.hosts.length, telemetryAgeMs: catalog.hardware.telemetryAgeMs };
      }),
  },
  {
    id: "T1-F6-03",
    run: async () =>
      withCluster(async ({ client, cluster, sessionId }) => {
        const started = await client.startRun({
          commandId: "t1-f6-03",
          sessionId,
          prompt: "Inspect additive dispatch placement fields.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" }],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assertValidRunView(run, { expectTerminal: true });
        assert.equal(run.status, "completed");
        for (const d of allDispatchesOf(run)) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
        }
        return { dispatchCount: allDispatchesOf(run).length };
      }),
  },
  {
    id: "T1-F6-04",
    run: async () =>
      withCluster(async ({ client, cluster, sessionId }) => {
        const sse = await client.openEventsSse();
        try {
          const started = await client.startRun({
            commandId: "t1-f6-04",
            sessionId,
            prompt: "Verify SSE orchestrator-run payload contains additive placement fields.",
            config: {
              orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
              executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
              verificationPolicy: "off",
            },
          });
          const runId = started.run.runId;
          await sse.waitUntil(
            () => sse.orchestratorRunEvents.some((e) => e.run?.runId === runId && e.run?.status === "completed"),
            15_000,
            "SSE terminal orchestrator-run event",
          );
          const terminalEvt = sse.orchestratorRunEvents.findLast((e) => e.run?.runId === runId && e.run?.status === "completed");
          for (const d of allDispatchesOf(terminalEvt.run)) {
            assertDispatchDtoShape(d, { requireF6Fields: true });
          }
          return { sseEventsCount: sse.orchestratorRunEvents.length };
        } finally {
          await sse.close();
        }
      }),
  },
  {
    id: "T1-F6-05",
    run: async () =>
      withCluster(async ({ client, cluster, sessionId }) => {
        const started = await client.startRun({
          commandId: "t1-f6-05",
          sessionId,
          prompt: "Verify baseline DTO compatibility alongside additive F6 telemetry.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" }],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assertValidRunView(run, { expectTerminal: true });
        assert.ok(run.budgetLedger && typeof run.budgetLedger.totalTokens === "number");
        assert.ok(run.usage && typeof run.usage.totalTokens === "number");
        assert.ok(Array.isArray(run.blackboard) && run.blackboard.length >= 1);
        return { totalTokens: run.budgetLedger.totalTokens };
      }),
  },

  // ================= F7: Bounded Fleet Poller, Freshness & Circuit Breaker =================
  {
    id: "T1-F7-01",
    run: async () =>
      withCluster(async ({ client }) => {
        const t0 = Date.now();
        const fleetSnap = await client.getFleet({ refresh: true });
        const elapsedMs = Date.now() - t0;
        assert.equal(fleetSnap.ok, true);
        assert.equal(typeof fleetSnap.updatedAt, "number");
        assert.ok(Array.isArray(fleetSnap.localHardware?.gpus) && fleetSnap.localHardware.gpus.length === 2);
        assert.equal(fleetSnap.localHardware.gpus[0].temperatureC, 42);
        assert.ok(elapsedMs < 5_000, `Fleet poll exceeded bound: ${elapsedMs}ms`);
        const catalog = await client.getOrchestratorModels({ refresh: true });
        assertHardwareDtoShape(catalog.hardware, { requireF6Fields: true, minGpus: 2 });
        return { elapsedMs, gpus: fleetSnap.localHardware.gpus.length, telemetryAgeMs: catalog.hardware.telemetryAgeMs };
      }),
  },
  {
    id: "T1-F7-02",
    run: async () =>
      withCluster(async ({ fleet, client }) => {
        const first = await client.getOrchestratorModels({ refresh: true });
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 12000, memoryTotalMiB: 24564, utilizationPct: 80, temperatureC: 73, powerDrawW: 290 },
          { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24564, utilizationPct: 4, temperatureC: 41, powerDrawW: 32 },
        ]);
        const second = await client.getOrchestratorModels({ refresh: true });
        assertHardwareDtoShape(second.hardware, { requireF6Fields: true, minGpus: 2 });
        assert.equal(second.hardware.gpus[0].memoryUsedMiB, 12000);
        assert.equal(second.hardware.gpus[0].temperatureC, 73);
        assert.ok(second.hardware.telemetryAgeMs <= 5_000, `Expected fresh telemetryAgeMs, got ${second.hardware.telemetryAgeMs}`);
        return { prevMem: first.hardware.gpus[0].memoryUsedMiB, nextMem: second.hardware.gpus[0].memoryUsedMiB };
      }),
  },
  {
    id: "T1-F7-03",
    run: async () =>
      withCluster(async ({ fleet, client }) => {
        fleet.laptopMock.setDelayMs(10_000);
        const t0 = Date.now();
        const catalog = await client.getOrchestratorModels({ refresh: true });
        const elapsedMs = Date.now() - t0;
        assert.ok(Array.isArray(catalog.models));
        assertHardwareDtoShape(catalog.hardware, { requireF6Fields: true, minGpus: 2 });
        assert.ok(elapsedMs < 7_500, `Slow peer caused catalog refresh stall: ${elapsedMs}ms`);
        return { elapsedMs };
      }),
  },
  {
    id: "T1-F7-04",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        for (let i = 0; i < 6; i += 1) fleet.laptopMock.enqueueStatus(503, "R15A22E08 unhealthy");
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Route cleanly despite failing peer" }]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t1-f7-04",
          sessionId,
          prompt: "Trip peer circuit breaker on repeated 503 and route to Calderon.",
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
        assert.ok(fleet.calderonMock.requests.length >= 1, "Healthy Calderon must serve dispatches when R15A22E08 trips");
        return { calderonCalls: fleet.calderonMock.requests.length };
      }),
  },
  {
    id: "T1-F7-05",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.laptopMock.goOffline();
        const firstRun = await client.startRun({
          commandId: "t1-f7-05-a",
          sessionId,
          prompt: "First run while R15A22E08 is offline.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const resA = await client.waitForRunTerminal(firstRun.run.runId);
        assert.equal(resA.run.status, "completed");

        fleet.laptopMock.goOnline();
        await client.getOrchestratorModels({ refresh: true });
        fleet.laptopMock.resetMetrics();

        const secondRun = await client.startRun({
          commandId: "t1-f7-05-b",
          sessionId,
          prompt: "Second run after R15A22E08 recovers.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const resB = await client.waitForRunTerminal(secondRun.run.runId);
        assert.equal(resB.run.status, "completed");
        assert.ok(fleet.laptopMock.requests.length >= 1, "Recovered R15A22E08 must serve requests once back online");
        return { recoveredCalls: fleet.laptopMock.requests.length };
      }),
  },

  // ================= F8: PlacementCoordinator, PlacementLease & Cross-Host Pool =================
  {
    id: "T1-F8-01",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.setDelayMs(200);
        fleet.laptopMock.setDelayMs(200);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Parallel peer task 1" },
            { agentKey: "exec_2", instructions: "Parallel peer task 2" },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t1-f8-01",
          sessionId,
          prompt: "Distribute equivalent qwen4 dispatches across Calderon and R15A22E08.",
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
        const dispatches = allDispatchesOf(run);
        for (const d of dispatches) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
        }
        const hostIds = new Set(dispatches.map((d) => d.hostId));
        assert.ok(hostIds.size >= 2, `Expected >= 2 distinct hostIds across Calderon and R15A22E08, got ${[...hostIds].join(",")}`);
        assert.ok(fleet.calderonMock.requests.length >= 1, "Calderon should serve at least 1 dispatch");
        assert.ok(fleet.laptopMock.requests.length >= 1, "R15A22E08 should serve at least 1 dispatch");
        return { calderon: fleet.calderonMock.requests.length, laptop: fleet.laptopMock.requests.length, hostIds: [...hostIds] };
      }),
  },
  {
    id: "T1-F8-02",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.setModels(
          DEFAULT_CALDERON_MODELS.map((m) => (m.id === "qwen4" ? { ...m, parallelSlots: 1 } : m)),
        );
        await client.getOrchestratorModels({ refresh: true });
        fleet.calderonMock.setDelayMs(250);
        fleet.laptopMock.setDelayMs(100);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Task 1" },
            { agentKey: "exec_2", instructions: "Task 2" },
            { agentKey: "exec_3", instructions: "Task 3" },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t1-f8-02",
          sessionId,
          prompt: "Overflow excess concurrent qwen4 dispatches to healthy R15A22E08 via PlacementLease.",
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
        const dispatches = allDispatchesOf(res.run);
        for (const d of dispatches) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
        }
        const hostIds = new Set(dispatches.map((d) => d.hostId));
        assert.ok(hostIds.size >= 2, `Expected >= 2 hostIds with overflow lease, got ${[...hostIds].join(",")}`);
        assert.ok(fleet.laptopMock.requests.length >= 1, "Overflow lease should route work to R15A22E08");
        return { calderon: fleet.calderonMock.requests.length, laptop: fleet.laptopMock.requests.length, hostIds: [...hostIds] };
      }),
  },
  {
    id: "T1-F8-03",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 23800, memoryTotalMiB: 24564, utilizationPct: 98, temperatureC: 86, powerDrawW: 415 },
          { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 23800, memoryTotalMiB: 24564, utilizationPct: 97, temperatureC: 87, powerDrawW: 420 },
        ]);
        await client.getOrchestratorModels({ refresh: true });
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Run under Calderon thermal spike" }]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t1-f8-03",
          sessionId,
          prompt: "Avoid hot/saturated Calderon GPUs and prefer cool R15A22E08 peer.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        const dispatches = allDispatchesOf(run);
        for (const d of dispatches) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
        }
        assert.equal(
          fleet.calderonMock.requests.length,
          0,
          `Hot/saturated Calderon (86C+) must receive 0 dispatches, got ${fleet.calderonMock.requests.length}`,
        );
        assert.ok(fleet.laptopMock.requests.length >= 1, "Cool R15A22E08 should receive dispatch when Calderon is 86C+/saturated");
        return { calderonCalls: fleet.calderonMock.requests.length, laptopCalls: fleet.laptopMock.requests.length };
      }),
  },
  {
    id: "T1-F8-04",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Peer task on R15A22E08" },
            { agentKey: "exec_2", instructions: "Local task on Calderon" },
          ]),
          SYNTH_WAVE,
        );
        fleet.laptopMock.goOffline();
        const started = await client.startRun({
          commandId: "t1-f8-04",
          sessionId,
          prompt: "Handle R15A22E08 host loss mid-run without stalling.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run, elapsedMs } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 20_000 });
        assert.ok(["completed", "partial"].includes(run.status), `Expected non-stalled completion/failover, got ${run.status}`);
        const completedDispatches = allDispatchesOf(run).filter((d) => d.status === "completed");
        assert.ok(completedDispatches.length >= 1, "Expected at least 1 completed dispatch after failover");
        for (const d of completedDispatches) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
        }
        assert.ok(fleet.calderonMock.requests.length >= 1);
        return { status: run.status, elapsedMs };
      }),
  },
  {
    id: "T1-F8-05",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.setDelayMs(150);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Timed task 1" },
            { agentKey: "exec_2", instructions: "Timed task 2" },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t1-f8-05",
          sessionId,
          prompt: "Measure placement decision overhead vs model latency.",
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
        for (const d of dispatches) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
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
        return { dispatches: dispatches.length };
      }),
  },

  // ================= F9: Non-Blocking Intra-Wave Dependency & Lease Queueing =================
  {
    id: "T1-F9-01",
    run: async () =>
      withCluster({ registerOptions: { includeLaptop: false } }, async ({ fleet, client, cluster, sessionId }) => {
        // 3 distinct local model groups (> 47080 MiB total -> localBatchingActive=true on baseline).
        // Baseline Wave 1 serializes hostLocalGroups in order so slow medgemma blocks cellgemma;
        // F4+F9 co-hosts/queues compatible fast tasks without blocking behind slow medgemma.
        const completionOrder = [];
        fleet.calderonMock.setHandler(async (rec) => {
          const delay = rec.model === "medgemma" ? 600 : 40;
          await new Promise((r) => setTimeout(r, delay));
          completionOrder.push(rec.model);
          return { content: `Done ${rec.model}`, promptTokens: 50, completionTokens: 20 };
        });
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Slow task on medgemma" },
            { agentKey: "exec_2", instructions: "Fast independent task on qwen4" },
            { agentKey: "exec_3", instructions: "Fast independent task on cellgemma" },
          ]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t1-f9-01",
          sessionId,
          prompt: "Fast independent dispatches must finish without waiting behind slow peer.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxParallel: 4,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.notEqual(
          completionOrder[0],
          "medgemma",
          `Slow medgemma blocked fast tasks (order=${completionOrder.join(",")})`,
        );
        assert.ok(
          completionOrder.includes("cellgemma") &&
            completionOrder.indexOf("cellgemma") < completionOrder.indexOf("medgemma"),
          `Fast cellgemma should complete before slow medgemma (order=${completionOrder.join(",")})`,
        );
        return { completionOrder };
      }),
  },
  {
    id: "T1-F9-02",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        const execOrder = [];
        fleet.calderonMock.setHandler(async (rec) => {
          execOrder.push(rec.model);
          return { content: `### Key Findings\n- Marker ${rec.model}: CD8A_TOKEN\n### Confidence\nhigh` };
        });
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Produce A1 marker" }]),
          makePlanWave([{ agentKey: "exec_2", instructions: "Consume A1 marker", dependsOnArtifacts: ["A1"] }]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t1-f9-02",
          sessionId,
          prompt: "Enforce dependsOnArtifacts ordering A1 -> A2.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxWaves: 4,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.deepEqual(execOrder, ["qwen4", "cellgemma"]);
        return { execOrder };
      }),
  },
  {
    id: "T1-F9-03",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.setDelayMs(500);
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Inspect P1", premiseIds: ["P1"] }]),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t1-f9-03",
          sessionId,
          prompt: "Verify ATMS premise invalidation + epoch fencing under non-blocking queue.",
          initialPremises: [{ id: "P1", kind: "assumption", label: "Initial assumption", status: "valid" }],
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            epochFencing: true,
          },
        });
        const runId = started.run.runId;
        await waitUntil(() => fleet.calderonMock.inFlight >= 1, 10_000, "calderonMock active dispatch");
        const injRes = await client.injectRunEvent(runId, {
          kind: "assumption",
          action: "invalidate",
          premiseId: "P1",
          summary: "P1 invalidated mid-run",
        });
        assert.equal(injRes.accepted, true, "injectRunEvent must be accepted while run is active");
        const { run } = await client.waitForRunTerminal(runId);
        assertValidRunView(run, { expectTerminal: true });
        assert.ok((run.resilience?.stateEpoch ?? 1) >= 2, `Expected stateEpoch >= 2, got ${run.resilience?.stateEpoch}`);
        assert.ok(
          Array.isArray(run.resilience?.changeEvents) && run.resilience.changeEvents.length >= 1,
          "Expected >= 1 resilience changeEvent after premise invalidation",
        );
        const evData = await client.getRunEvents(runId);
        assert.ok(Array.isArray(evData.events) && evData.events.length >= 1, "Expected durable events in JSON log");
        return {
          status: run.status,
          stateEpoch: run.resilience.stateEpoch,
          changeEvents: run.resilience.changeEvents.length,
          eventCount: evData.events.length,
        };
      }),
  },
  {
    id: "T1-F9-04",
    run: async () =>
      withCluster(async ({ client, cluster, sessionId }) => {
        const started = await client.startRun({
          commandId: "t1-f9-04",
          sessionId,
          prompt: "Run Harbor verification on workspace-sample test suite.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "workspace-write" }],
            verificationPolicy: "off",
            workspaceAccess: "workspace-write",
            harborPolicy: "strict",
            harborTestCommand: ["node", "--test", "test/math.test.mjs"],
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        const evData = await client.getRunEvents(started.run.runId);
        assert.ok(Array.isArray(evData.harborRuns) && evData.harborRuns.length >= 1, "Expected Harbor run record");
        assert.equal(
          evData.harborRuns[0].status,
          "passed",
          `Harbor math.test.mjs verification must pass, got ${evData.harborRuns[0].status}`,
        );
        return { harborRuns: evData.harborRuns.length, harborStatus: evData.harborRuns[0].status };
      }),
  },
  {
    id: "T1-F9-05",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        const r1 = await client.startRun({
          commandId: "t1-f9-05-direct",
          sessionId,
          prompt: "Direct single bypass test.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const res1 = await client.waitForRunTerminal(r1.run.runId);
        assert.equal(res1.run.status, "completed");
        assert.equal(fleet.leadMock.planCalls, 0, "direct-single must make 0 Lead plan calls");
        assert.equal(fleet.leadMock.synthesizeCalls, 0, "direct-single must make 0 Lead synthesize calls");

        const r2 = await client.startRun({
          commandId: "t1-f9-05-handoff",
          sessionId,
          prompt: "Peer handoff bypass test.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "read-only" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            executionRegime: "peer-handoff",
          },
        });
        const res2 = await client.waitForRunTerminal(r2.run.runId);
        assert.equal(res2.run.status, "completed");
        assert.equal(fleet.leadMock.planCalls, 0, "peer-handoff must make 0 Lead plan calls");
        assert.equal(fleet.leadMock.synthesizeCalls, 0, "peer-handoff must make 0 Lead synthesize calls");
        return { leadPlanCalls: fleet.leadMock.planCalls, leadSynthCalls: fleet.leadMock.synthesizeCalls };
      }),
  },

  // ================= F10: Additive Placement Visibility in DTOs =================
  {
    id: "T1-F10-01",
    run: async () =>
      withCluster(async ({ client }) => {
        const catalog = await client.getOrchestratorModels({ refresh: true });
        assertHardwareDtoShape(catalog.hardware, { requireF6Fields: true, minGpus: 2 });
        assert.ok(Array.isArray(catalog.models) && catalog.models.length >= 4);
        assert.ok(Array.isArray(catalog.presets));
        return { modelCount: catalog.models.length, hostCount: catalog.hardware.hosts.length };
      }),
  },
  {
    id: "T1-F10-02",
    run: async () =>
      withCluster(async ({ client, cluster }) => {
        const bpRes = await client.compileBlueprint({
          orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
          executors: [
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "cellgemma", executionMode: "pure-inference" },
          ],
        });
        assert.ok(bpRes.blueprint && bpRes.blueprint.gpuSchedule);
        const sched = bpRes.blueprint.gpuSchedule;
        assert.ok(Array.isArray(sched.cohostGroups));
        assert.ok(
          Array.isArray(sched.cohostPacks) || sched.cohostGroups.some((g) => Boolean(g.cohostGroupId)),
          "F10/F4 blueprint gpuSchedule must expose additive cohostPacks / cohostGroupId visibility fields",
        );
        for (const ex of bpRes.blueprint.executors) {
          assert.equal(typeof ex.locality, "string");
          assert.equal(typeof ex.canRunInParallelWithLead, "boolean");
        }
        return { topologyId: bpRes.blueprint.topologyId };
      }),
  },
  {
    id: "T1-F10-03",
    run: async () =>
      withCluster(async ({ client, cluster, sessionId }) => {
        const started = await client.startRun({
          commandId: "t1-f10-03",
          sessionId,
          prompt: "Inspect run dispatch visibility fields for UI badges.",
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
        return { dispatches: allDispatchesOf(run).map((d) => ({ id: d.dispatchId, hostId: d.hostId, gpuIds: d.gpuIds })) };
      }),
  },
  {
    id: "T1-F10-04",
    run: async () =>
      withCluster(async ({ client, cluster, sessionId }) => {
        const sse = await client.openEventsSse();
        try {
          const started = await client.startRun({
            commandId: "t1-f10-04",
            sessionId,
            prompt: "Verify SSE stream surfaces placement metadata live.",
            config: {
              orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
              executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" }],
              verificationPolicy: "off",
            },
          });
          await sse.waitUntil(
            () => sse.orchestratorRunEvents.some((e) => e.run?.runId === started.run.runId && e.run?.status === "completed"),
            15_000,
            "SSE orchestrator-run completed",
          );
          const ev = sse.orchestratorRunEvents.findLast((e) => e.run?.runId === started.run.runId && e.run?.status === "completed");
          assert.ok(ev.run.waves.length >= 1);
          assertDispatchDtoShape(ev.run.waves[0].dispatches[0], { requireF6Fields: true });
          return { sseCount: sse.orchestratorRunEvents.length };
        } finally {
          await sse.close();
        }
      }),
  },
  {
    id: "T1-F10-05",
    run: async () =>
      withCluster(async ({ client, cluster, sessionId }) => {
        const started = await client.startRun({
          commandId: "t1-f10-05",
          sessionId,
          prompt: "List runs for session and verify additive placement compatibility.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" }],
            verificationPolicy: "off",
          },
        });
        await client.waitForRunTerminal(started.run.runId);
        const listRes = await client.listRuns(sessionId);
        assert.ok(Array.isArray(listRes.runs) && listRes.runs.length === 1);
        assertValidRunView(listRes.runs[0], { expectTerminal: true });
        for (const d of allDispatchesOf(listRes.runs[0])) {
          assertDispatchDtoShape(d, { requireF6Fields: true });
        }
        return { runsListed: listRes.runs.length };
      }),
  },

  // ================= F11: Mixed-Workload Throughput, Quality & Paid-Lead Invariance =================
  {
    id: "T1-F11-01",
    run: async () =>
      withCluster(async ({ srv, client, cluster, sessionId }) => {
        const started = await client.startRun({
          commandId: "t1-f11-01",
          sessionId,
          prompt: "Run mixed-mode read-only + pure-inference workload and persist synthesis.md.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "read-only" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            workspaceAccess: "workspace-write",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.ok(run.synthesisPath, "synthesisPath must be populated");
        const absSynth = join(srv.workspaceDir, run.synthesisPath);
        assert.ok(existsSync(absSynth), `synthesis.md missing at ${absSynth}`);
        const md = readFileSync(absSynth, "utf8");
        assert.ok(md.trim().length > 0);
        return { synthesisPath: run.synthesisPath };
      }),
  },
  {
    id: "T1-F11-02",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.setDelayMs(240);
        fleet.laptopMock.setDelayMs(240);

        fleet.leadMock.resetMetrics();
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Task 1" },
            { agentKey: "exec_2", instructions: "Task 2" },
          ]),
          SYNTH_WAVE,
        );
        const rBase = await client.startRun({
          commandId: "t1-f11-02-seq",
          sessionId,
          prompt: "Serialized baseline run.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxParallel: 1,
          },
        });
        const baseRes = await client.waitForRunTerminal(rBase.run.runId);
        assert.equal(baseRes.run.status, "completed");
        const baselineLeadCalls = fleet.leadMock.totalLeadCalls;

        fleet.leadMock.resetMetrics();
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Task 1" },
            { agentKey: "exec_2", instructions: "Task 2" },
          ]),
          SYNTH_WAVE,
        );
        const rUpgr = await client.startRun({
          commandId: "t1-f11-02-par",
          sessionId,
          prompt: "Multi-host parallel run.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxParallel: 4,
          },
        });
        const upgrRes = await client.waitForRunTerminal(rUpgr.run.runId);
        assert.equal(upgrRes.run.status, "completed");
        const upgradedLeadCalls = fleet.leadMock.totalLeadCalls;
        let maxOverheadMs = 0;
        for (const d of allDispatchesOf(upgrRes.run)) {
          assert.equal(typeof d.decisionOverheadMs, "number", `F11 dispatch ${d.dispatchId} missing decisionOverheadMs`);
          if (d.decisionOverheadMs > maxOverheadMs) maxOverheadMs = d.decisionOverheadMs;
        }
        assert.ok(
          upgrRes.elapsedMs < baseRes.elapsedMs,
          `Expected multi-host parallel (${upgrRes.elapsedMs}ms) < serialized (${baseRes.elapsedMs}ms)`,
        );
        return {
          benchmark: {
            baselineMs: baseRes.elapsedMs,
            upgradedMs: upgrRes.elapsedMs,
            speedupRatio: baseRes.elapsedMs / Math.max(1, upgrRes.elapsedMs),
            placementOverheadMs: maxOverheadMs,
            baselineLeadCalls,
            upgradedLeadCalls,
          },
        };
      }),
  },
  {
    id: "T1-F11-03",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.leadMock.resetMetrics();
        const r1 = await client.startRun({
          commandId: "t1-f11-03-a",
          sessionId,
          prompt: "Single-host baseline lead call count.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" }],
            verificationPolicy: "off",
          },
        });
        await client.waitForRunTerminal(r1.run.runId);
        const baselineLeadCalls = fleet.leadMock.totalLeadCalls;

        fleet.leadMock.resetMetrics();
        const r2 = await client.startRun({
          commandId: "t1-f11-03-b",
          sessionId,
          prompt: "Multi-host scaled local pool lead call count.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        await client.waitForRunTerminal(r2.run.runId);
        const upgradedLeadCalls = fleet.leadMock.totalLeadCalls;
        assertPaidLeadInvariance({ baselineLeadCalls, upgradedLeadCalls, label: "T1-F11-03" });
        return { baselineLeadCalls, upgradedLeadCalls };
      }),
  },
  {
    id: "T1-F11-04",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.leadMock.resetMetrics();
        const r1 = await client.startRun({
          commandId: "t1-f11-04-a",
          sessionId,
          prompt: "Measure baseline lead tokens.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        await client.waitForRunTerminal(r1.run.runId);
        const baselineLeadCalls = fleet.leadMock.totalLeadCalls;
        const baselineLeadTokens = fleet.leadMock.totalTokens;

        fleet.leadMock.resetMetrics();
        const r2 = await client.startRun({
          commandId: "t1-f11-04-b",
          sessionId,
          prompt: "Measure upgraded multi-host lead tokens.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        await client.waitForRunTerminal(r2.run.runId);
        const upgradedLeadCalls = fleet.leadMock.totalLeadCalls;
        const upgradedLeadTokens = fleet.leadMock.totalTokens;
        assertPaidLeadInvariance({
          baselineLeadCalls,
          upgradedLeadCalls,
          baselineLeadTokens,
          upgradedLeadTokens,
          label: "T1-F11-04",
        });
        return { baselineLeadTokens, upgradedLeadTokens };
      }),
  },
  {
    id: "T1-F11-05",
    run: async () =>
      withCluster(async ({ client, cluster, sessionId }) => {
        const started = await client.startRun({
          commandId: "t1-f11-05",
          sessionId,
          prompt: "Verify GET /api/usage and budgetLedger accounting across Lead + Calderon + R15A22E08.",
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
        assert.ok(run.budgetLedger && run.budgetLedger.totalTokens > 0, "budgetLedger must record tokens");
        const usage = await client.getUsage({ days: 1 });
        assert.ok(Array.isArray(usage.buckets) && usage.buckets.length >= 1, "GET /api/usage must record buckets");
        const totalCalls = usage.buckets.reduce((acc, b) => acc + (b.calls || 0), 0);
        assert.ok(totalCalls >= 3, `Expected >= 3 total recorded calls across Lead+executors, got ${totalCalls}`);
        return { totalCalls, ledgerTokens: run.budgetLedger.totalTokens };
      }),
  },
];
