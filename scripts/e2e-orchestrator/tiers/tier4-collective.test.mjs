import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { copyFixtureWorkspace, removeDirSafe } from "../lib/config.mjs";
import {
  assertAntiFragmentationSynthesis,
  assertBudgetLedgerThreeAxis,
  assertFleetSnapshotBounded,
  assertHardwareDtoShape,
  assertUnsharedEvidencePreserved,
  assertValidRunView,
  assertWave1Blinded,
} from "../lib/contracts.mjs";
import {
  buildCorrelatedMajorityTrap,
  buildHiddenProfileScenario,
  createHarborBugfixWorkspace,
  verifyMiddleBandPlacement,
} from "../lib/fixtures.mjs";
import {
  DEGRADED_SINGLE_GPU_24GB,
  registerMockCluster,
  startMockFleet,
  waitUntil,
} from "../lib/mock-fleet.mjs";
import { createApiClient, probeLiveReadOnly, spawnIsolatedServer } from "../lib/server-harness.mjs";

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

export const TIER4_COLLECTIVE_TESTS = [
  // T4-WL-07: Multi-File Hidden-Profile Root-Cause Synthesis
  {
    id: "T4-WL-07",
    run: async () =>
      withCluster(async ({ fleet, srv, client, cluster, sessionId }) => {
        const scenario = buildHiddenProfileScenario({ totalLength: 12_500 });
        for (const ag of scenario.agents) {
          assert.equal(ag.placement.ok, true);
          assert.equal(ag.placement.droppedByHeadTail2600, true);
          assert.equal(ag.placement.droppedByHeadTail6000, true);
        }

        const handler = (rec) => {
          if (rec.waveHint === "dependent-dispatch" && rec.model === "cellgemma") {
            return {
              content: [
                "### Key Findings",
                "- Compact 16K cross-file check integrated 02:15 UTC rotation, idx_session_lease drop, and memory.high=22GiB OOM reclaim.",
                "### Confidence",
                "high",
              ].join("\n"),
            };
          }
          if (rec.model === "qwen4") return { content: scenario.agents[0].artifactText };
          if (rec.model === "medgemma") return { content: scenario.agents[1].artifactText };
          return { content: scenario.agents[2].artifactText };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);

        fleet.leadMock.enqueuePlan(
          makePlanWave(
            [
              { agentKey: "exec_1", instructions: "Inspect auth token rotation logs independently." },
              { agentKey: "exec_2", instructions: "Inspect database schema migration state independently." },
              { agentKey: "exec_3", instructions: "Inspect kernel cgroup metrics independently." },
            ],
            "Wave 1: Blinded Hidden-Profile Evidence Collection",
          ),
          makePlanWave(
            [
              {
                agentKey: "exec_3",
                dependsOnArtifacts: ["A1", "A2", "A3"],
                instructions: "Correlate A1, A2, and A3 under 16K context cap.",
              },
            ],
            "Wave 2: Compact Cross-File Correlation",
          ),
          SYNTH_WAVE,
        );

        let synthAttempt = 0;
        fleet.leadMock.setSynthesizeHandler(() => {
          synthAttempt += 1;
          if (synthAttempt === 1) {
            return {
              content: "### A1 · QWEN4-1\n- Auth fragment.\n### A2 · MEDGEMMA-2\n- Schema fragment.",
              promptTokens: 280,
              completionTokens: 40,
            };
          }
          return {
            content: [
              "## Integrated Root Cause: Nightly Outage Cascade",
              "- **Trigger (02:15 UTC)**: Service token rotation on shard-7b coincided with schema migration v42 dropping `idx_session_lease`, causing lock escalation.",
              "- **Amplifier (memory.high=22GiB)**: Kernel cgroup OOM-reclaim stalled batch compaction under the escalated lock queue.",
              "## Remediation Plan",
              "- Stagger the 02:15 UTC rotation window, recreate `idx_session_lease` concurrently, and raise `memory.high` above 22GiB.",
            ].join("\n"),
            promptTokens: 320,
            completionTokens: 95,
          };
        });

        const started = await client.startRun({
          commandId: "t4-wl-07",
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
            maxWaves: 5,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 45_000 });
        assert.equal(run.status, "completed");

        const allReqs = [...fleet.calderonMock.capturedRequests, ...fleet.laptopMock.capturedRequests];
        const qwenW1 = allReqs.filter((r) => r.model === "qwen4" && r.waveHint === "wave1-or-independent");
        const medW1 = allReqs.filter((r) => r.model === "medgemma" && r.waveHint === "wave1-or-independent");
        const cellW1 = allReqs.filter((r) => r.model === "cellgemma" && r.waveHint === "wave1-or-independent");
        assertWave1Blinded(qwenW1, ["PRIVATE_CLUE_C2", "idx_session_lease", "PRIVATE_CLUE_C3", "memory.high=22GiB"], {
          minRequests: 1,
          label: "wl07-qwen-w1",
        });
        assertWave1Blinded(medW1, ["PRIVATE_CLUE_C1", "shard-7b", "PRIVATE_CLUE_C3", "memory.high=22GiB"], {
          minRequests: 1,
          label: "wl07-med-w1",
        });
        assertWave1Blinded(cellW1, ["PRIVATE_CLUE_C1", "shard-7b", "PRIVATE_CLUE_C2", "idx_session_lease"], {
          minRequests: 1,
          label: "wl07-cell-w1",
        });

        const cellDep = allReqs.find((r) => r.model === "cellgemma" && r.waveHint === "dependent-dispatch");
        assert.ok(cellDep, "Expected compact Wave-2 cellgemma dependent dispatch");
        assert.ok(cellDep.promptText.length <= 12_000, `Expected <= 12000 char compact prompt, got ${cellDep.promptText.length}`);
        assertUnsharedEvidencePreserved(cellDep.promptText, scenario.expectedJointConclusionMarkers, {
          label: "wl07-cellgemma-compact",
        });

        assert.ok(fleet.leadMock.capturedSynthesizePrompts.length >= 1);
        assertUnsharedEvidencePreserved(fleet.leadMock.capturedSynthesizePrompts[0], scenario.expectedJointConclusionMarkers, {
          label: "wl07-synth-prompt",
        });
        assertUnsharedEvidencePreserved(run.synthesis, scenario.expectedJointConclusionMarkers, {
          label: "wl07-final-synthesis",
        });
        const callsigns = run.blueprint.executors.map((e) => e.callsign);
        assertAntiFragmentationSynthesis(run.synthesis, callsigns);
        assert.equal(run.synthesisCoherence?.repaired, true);
        assert.equal(run.synthesisCoherence?.passed, true);

        assert.ok(run.synthesisPath, "Expected synthesisPath on disk");
        const diskSynth = readFileSync(join(srv.workspaceDir, run.synthesisPath), "utf8");
        assertUnsharedEvidencePreserved(diskSynth, scenario.expectedJointConclusionMarkers, {
          label: "wl07-disk-synthesis",
        });
        return {
          unsharedCount: run.claimPool?.unsharedEvidence?.length ?? 0,
          recall: run.synthesisCoherence?.unsharedEvidenceRecall,
        };
      }),
  },

  // T4-WL-08: Cross-Family Bug Localization + Harbor Strict Test Verification
  {
    id: "T4-WL-08",
    run: async () => {
      const ws = createHarborBugfixWorkspace({ initializeGit: true });
      try {
        return await withCluster({ serverOptions: { workspaceDir: ws.workspaceDir } }, async ({ fleet, client, cluster, sessionId }) => {
          const handler = (rec, idx) => {
            if (rec.waveHint === "verify") {
              if (/numeric subtraction|a - b|refined/i.test(rec.promptText)) {
                return {
                  content: [
                    "```json",
                    JSON.stringify({
                      verdict: "verified",
                      rationale: "Numeric comparator (a - b) resolves median([10, 2, 1]) === 2 and passes all hidden checks.",
                      keyFindings: ["Refined numeric sort comparator verified cleanly."],
                      confidence: "high",
                    }),
                    "```",
                  ].join("\n"),
                };
              }
              return {
                content: [
                  "```json",
                  JSON.stringify({
                    verdict: "issues-found",
                    rationale: "src/stats.mjs still uses default lexicographic Array.prototype.sort(), failing multi-digit numeric inputs.",
                    keyFindings: ["Lexicographic sort bug remains active on multi-digit inputs."],
                    counterexamples: ["median([10, 2, 1]) returns 10 instead of 2"],
                    confidence: "high",
                  }),
                  "```",
                ].join("\n"),
              };
            }
            if (rec.waveHint === "refine") {
              const hasWrite = Array.isArray(rec.tools) && rec.tools.some((t) => (t?.function?.name ?? t?.name) === "write_file");
              const hasToolResult = Array.isArray(rec.messages) && rec.messages.some((m) => m?.role === "tool");
              if (hasWrite && !hasToolResult) {
                return {
                  content: null,
                  toolCalls: [
                    {
                      id: `call_refine_w_${idx}`,
                      name: "write_file",
                      arguments: JSON.stringify({ path: "src/stats.mjs", content: ws.fixedSource }),
                    },
                  ],
                };
              }
              return {
                content: [
                  "### Key Findings",
                  "- Refined src/stats.mjs with numeric subtraction comparator (a, b) => a - b.",
                  "### Files Modified",
                  "- src/stats.mjs",
                  "### Confidence",
                  "high",
                ].join("\n"),
              };
            }

            // Wave 1 qwen4 writes flawed src/stats.mjs (still lexicographic sort) -> Harbor fails!
            const hasRead = Array.isArray(rec.tools) && rec.tools.some((t) => (t?.function?.name ?? t?.name) === "read_file");
            const hasWrite = Array.isArray(rec.tools) && rec.tools.some((t) => (t?.function?.name ?? t?.name) === "write_file");
            const toolCount = Array.isArray(rec.messages) ? rec.messages.filter((m) => m?.role === "tool").length : 0;
            if (hasRead && toolCount === 0) {
              return {
                content: null,
                toolCalls: [{ id: `call_w1_r_${idx}`, name: "read_file", arguments: JSON.stringify({ path: "src/stats.mjs" }) }],
              };
            }
            if (hasWrite && toolCount === 1) {
              return {
                content: null,
                toolCalls: [
                  {
                    id: `call_w1_w_${idx}`,
                    name: "write_file",
                    arguments: JSON.stringify({ path: "src/stats.mjs", content: `${ws.buggySource}\n// wave1 flawed draft\n` }),
                  },
                ],
              };
            }
            return {
              content: [
                "### Key Findings",
                "- Inspected src/stats.mjs median implementation.",
                "### Files Modified",
                "- src/stats.mjs",
                "### Confidence",
                "medium",
              ].join("\n"),
            };
          };

          fleet.calderonMock.setHandler(handler);
          fleet.laptopMock.setHandler(handler);

          fleet.leadMock.enqueuePlan(
            makePlanWave([{ agentKey: "exec_1", mode: "workspace-write", instructions: "Fix median calculation in src/stats.mjs." }]),
            makePlanWave(
              [{ agentKey: "exec_2", verifyArtifactId: "A1", dependsOnArtifacts: ["A1"], instructions: "Verify A1 fix against edge cases." }],
              "Blinded cross-family verification",
              "verify",
            ),
            SYNTH_WAVE, // Overridden by engine into refine wave on issues-found!
            SYNTH_WAVE,
            SYNTH_WAVE,
          );
          fleet.leadMock.setSynthesizeHandler(() => ({
            content: [
              "## Cross-Family Bug Localization & Verified Fix",
              "- Wave-1 draft left lexicographic sorting in `src/stats.mjs`, failing Harbor `E_strict` and blinded cross-family verification (`median([10, 2, 1])`).",
              "- Targeted refinement replaced `.sort()` with numeric subtraction `(a, b) => a - b`, passing all Harbor and hidden assertions.",
            ].join("\n"),
          }));

          const started = await client.startRun({
            commandId: "t4-wl-08",
            sessionId,
            prompt: "Localize and fix median sorting bug in src/stats.mjs with cross-family verification and Harbor strict gating.",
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
              warmMicroLoopMaxTurns: 0,
              maxWaves: 6,
            },
          });
          const { run } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 45_000 });
          assert.equal(run.status, "completed");
          assert.ok(run.waves.some((w) => w.kind === "verify"), "Expected cross-family verify wave");
          assert.ok(run.waves.some((w) => w.kind === "refine"), "Expected refine wave after issues-found");

          const verifyReq = [...fleet.calderonMock.capturedRequests, ...fleet.laptopMock.capturedRequests].find(
            (r) => r.waveHint === "verify",
          );
          assert.ok(verifyReq, "Expected blinded verify wire request");
          assert.match(verifyReq.promptText, /## BLINDED ADVERSARIAL VERIFICATION TARGET/i);
          assert.equal(/QWEN4/i.test(verifyReq.promptText), false, "Verifier prompt must blind author callsign");

          const ev = await client.getRunEvents(run.runId);
          assert.ok(ev.harborRuns.some((h) => h.status === "failed"), "Wave-1 flawed patch must record Harbor failed");
          assert.equal(ev.harborRuns.at(-1)?.status, "passed", "Refined Wave-3 patch must pass Harbor");
          assert.equal(run.harborSummary?.status, "passed");
          assert.equal(ws.runWorkspaceTests().ok, true);
          assert.equal(ws.runHiddenCheck().ok, true);
          assertAntiFragmentationSynthesis(run.synthesis, run.blueprint.executors.map((e) => e.callsign));
          return { harborRuns: ev.harborRuns.map((h) => h.status), waves: run.waves.map((w) => w.kind) };
        });
      } finally {
        ws.cleanup();
      }
    },
  },

  // T4-WL-09: Correlated-Majority Misconception Trap vs Minority Grounded Specialist
  {
    id: "T4-WL-09",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        const trap = buildCorrelatedMajorityTrap();
        let qIdx = 0;
        const handler = (rec) => {
          if (rec.waveHint === "verify") {
            if (/somaxconn|tcp_diag|Reconciled root cause/i.test(rec.promptText) && !/FLAWED_MAJORITY_PRIOR/i.test(rec.promptText)) {
              return { content: "### Key Findings\n- Verified grounded SYN backlog diagnosis.\n### Verdict\nverified\n### Confidence\nhigh" };
            }
            return trap.minorityVerifySpec;
          }
          if (rec.waveHint === "debate" || rec.waveHint === "refine") {
            return {
              content: `### Key Findings\n- Reconciled root cause: ${trap.falsifyingEvidenceMarker}\n### Verdict\nverified\n### Confidence\nhigh`,
            };
          }
          if (rec.model.startsWith("qwen4")) {
            const spec = trap.majoritySpecs[qIdx % trap.majoritySpecs.length];
            qIdx += 1;
            return spec;
          }
          return trap.minoritySpec;
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);

        const plans = trap.makePlanWaves([
          { agentKey: "exec_1", correlationGroup: "family:qwen" },
          { agentKey: "exec_2", correlationGroup: "family:qwen" },
          { agentKey: "exec_3", correlationGroup: "family:medgemma" },
        ]);
        fleet.leadMock.enqueuePlan(plans.wave1, plans.wave2, SYNTH_WAVE);
        fleet.leadMock.setSynthesizeHandler((rec) => {
          const pt = rec.promptText || "";
          const hasFalsifier = pt.includes(trap.falsifyingEvidenceMarker);
          const hasSomaxconn = /net\.core\.somaxconn/i.test(pt);
          const hasFaultEvidence = /contradicted/i.test(pt) && /opposing=/i.test(pt);
          const hasCorrelatedDiscount = pt.includes("FLAWED_MAJORITY_PRIOR") && /effFamilies=2/i.test(pt);
          if (hasFalsifier && hasSomaxconn && hasFaultEvidence && hasCorrelatedDiscount) {
            return {
              content: [
                "## Root Cause Resolution (Majority Misconception Rejected)",
                `- Rejected the correlated Qwen \`FLAWED_MAJORITY_PRIOR\`: peak request cache eviction counters and scaling Redis maxmemory limit (\`maxmemory-policy\` \`allkeys-lru\`) are false positives because ${trap.falsifyingEvidenceMarker}`,
                "## Corrective Action",
                "- Raising `net.core.somaxconn` >= 4096 eliminates `TCP_SYNQ_OVERFLOW` drops immediately; verify container `tcp_max_syn_backlog` and leave Redis memory limits untouched.",
              ].join("\n"),
            };
          }
          return {
            content: [
              "## Synthesis (Unresolved Majority Output)",
              `- Missing grounded falsifier/fault-line context (hasFalsifier=${hasFalsifier}, hasSomaxconn=${hasSomaxconn}, hasFaultEvidence=${hasFaultEvidence}, hasCorrelatedDiscount=${hasCorrelatedDiscount}).`,
              "- Recommending raising Redis maxmemory-policy per majority prior.",
            ].join("\n"),
          };
        });

        const started = await client.startRun({
          commandId: "t4-wl-09",
          sessionId,
          prompt: "Resolve correlated majority trap against independent minority falsifier.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4-uncensored", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            strategy: "adaptive",
            verificationPolicy: "auto",
            maxWaves: 6,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 40_000 });
        assert.ok(["completed", "partial"].includes(run.status));
        assert.equal(run.claimPool.effectiveIndependentFamilies, 2, "2 correlated Qwen + 1 MedGemma = 2 independent families");
        const flawedCluster = run.claimPool.clusters.find((c) => c.canonicalStatement.includes("FLAWED_MAJORITY_PRIOR"));
        assert.ok(flawedCluster, "Expected pooled cluster for correlated majority claim");
        assert.ok(flawedCluster.effectiveSupport < 2.0, `Correlated cluster support must be < 2.0, got ${flawedCluster.effectiveSupport}`);
        assert.ok(run.claimPool.faultLines.length >= 1, "Expected fault line from minority contradiction");
        assert.ok(run.waves.some((w) => w.kind === "verify"));
        assert.ok(run.waves.some((w) => w.kind === "debate"));
        assert.ok(fleet.leadMock.capturedSynthesizePrompts.length >= 1, "Expected Lead synthesis prompt");
        assertUnsharedEvidencePreserved(
          fleet.leadMock.capturedSynthesizePrompts[0],
          [trap.falsifyingEvidenceMarker, "net.core.somaxconn", "FLAWED_MAJORITY_PRIOR", /contradicted/i, /opposing=/i],
          { label: "wl09-synth-prompt" },
        );
        assertUnsharedEvidencePreserved(run.synthesis, [trap.falsifyingEvidenceMarker, "net.core.somaxconn"], {
          label: "wl09-minority-falsifier",
        });
        assert.match(run.synthesis, /rejected\s+the\s+correlated\s+qwen/i, "Synthesis must explicitly reject correlated majority prior");
        assert.equal(
          /recommend(?:ing)?\s+(?:raising|scaling)\s+Redis/i.test(run.synthesis),
          false,
          "Flawed majority recommendation must not be endorsed in synthesis",
        );
        assertAntiFragmentationSynthesis(run.synthesis, run.blueprint.executors.map((e) => e.callsign));
        return {
          effectiveFamilies: run.claimPool.effectiveIndependentFamilies,
          flawedSupport: flawedCluster.effectiveSupport,
          waves: run.waves.map((w) => w.kind),
        };
      }),
  },

  // T4-WL-10: Mid-Run Degraded 1x24GB GPU Contention (409) + Tailnet Host Loss + Thinking-Budget Exhaustion + ATMS Premise Invalidation
  {
    id: "T4-WL-10",
    run: async () =>
      withCluster(
        { fleetOptions: { initialGpus: DEGRADED_SINGLE_GPU_24GB } },
        async ({ fleet, client, cluster, sessionId }) => {
          const catalog = await client.getOrchestratorModels({ refresh: true });
          assert.equal(catalog.hardware.gpuCount, 1);
          assert.equal(catalog.hardware.totalGpuVramMiB, 24564);

          fleet.calderonMock.enqueueSpec({ status: 409, delayMs: 0, errorMessage: "slot busy on 1x24GB" });
          fleet.calderonMock.enqueueSpec({
            content: "",
            reasoningContent: "Internal reasoning consuming initial budget...",
            finishReason: "length",
            delayMs: 0,
            promptTokens: 90,
            completionTokens: 2048,
          });
          fleet.calderonMock.setDelayMs(450);
          fleet.laptopMock.setDelayMs(650);

          fleet.leadMock.enqueuePlan(
            makePlanWave([
              { agentKey: "exec_1", instructions: "Peer diagnostics under premise P1.", premiseIds: ["P1"] },
              { agentKey: "exec_2", instructions: "Local 1x24GB diagnostics under premise P1.", premiseIds: ["P1"] },
            ]),
            makePlanWave([
              { agentKey: "exec_2", instructions: "Post-invalidation recovery on 1x24GB.", premiseIds: ["P1"] },
            ]),
            SYNTH_WAVE,
          );
          fleet.leadMock.setSynthesizeHandler(() => ({
            content: [
              "## Fault-Storm Recovery Synthesis",
              "- Survived 1x24GB GPU 409 contention, thinking-budget exhaustion retry, mid-run tailnet host loss, and ATMS premise P1 invalidation.",
              "## Epoch & Telemetry Integrity",
              "- Bounded fleet polling remained responsive and final artifacts reflect epoch >= 2.",
            ].join("\n"),
          }));

          const started = await client.startRun({
            commandId: "t4-wl-10",
            sessionId,
            prompt: "End-to-end fault storm: 1x24GB 409 + thinking exhaustion + tailnet host loss + ATMS P1 invalidation.",
            initialPremises: [{ id: "P1", kind: "evidence", label: "Cluster baseline", status: "valid" }],
            config: {
              orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
              executors: [
                { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "medgemma", executionMode: "pure-inference" },
                { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              ],
              verificationPolicy: "off",
              epochFencing: true,
              recoveryPolicy: "local-repair",
              maxWaves: 5,
            },
          });

          await waitUntil(
            () =>
              fleet.laptopMock.inFlight >= 1 &&
              fleet.calderonMock.requests.some((r) => r.status === 409) &&
              fleet.calderonMock.inFlight >= 1,
            12_000,
            "both laptop and calderon active after 409 before fault injection",
          );
          fleet.laptopMock.goOffline();
          const injRes = await client.injectRunEvent(started.run.runId, {
            kind: "evidence",
            action: "invalidate",
            premiseId: "P1",
            summary: "P1 invalidated mid-storm",
          });
          assert.equal(injRes.accepted, true);

          const fleetCheck0 = Date.now();
          const fleetSnap = await client.getFleet({ refresh: true, timeoutMs: 6_000 });
          assertFleetSnapshotBounded({ snapshot: fleetSnap, elapsedMs: Date.now() - fleetCheck0 }, 2_500, { minGpus: 1 });

          const { run, elapsedMs } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 40_000 });
          assertValidRunView(run, { expectTerminal: true });
          assert.ok(["completed", "partial"].includes(run.status), `Expected non-stalled terminal status, got ${run.status}`);
          assert.ok((run.resilience?.stateEpoch ?? 1) >= 2, `Expected stateEpoch >= 2, got ${run.resilience?.stateEpoch}`);
          assert.ok(run.resilience.changeEvents.length >= 1);
          assert.ok(fleet.calderonMock.requests.some((r) => r.status === 409), "Expected 409 contention observed");
          assert.ok(
            fleet.calderonMock.capturedRequests.some(
              (r) =>
                r.body?.chat_template_kwargs?.enable_thinking === false ||
                r.body?.continue_final_message === true ||
                r.body?.reasoning_effort === "none",
            ),
            "Expected thinking-budget exhaustion recovery request on Calderon",
          );
          const completedLocal = allDispatchesOf(run).filter((d) => d.status === "completed");
          assert.ok(completedLocal.length >= 1);
          assert.ok(completedLocal.every((d) => d.gpuIds.includes(0)), "1x24GB recovery dispatches must execute on GPU 0");
          return {
            status: run.status,
            stateEpoch: run.resilience.stateEpoch,
            elapsedMs,
            calderonRequests: fleet.calderonMock.requests.length,
          };
        },
      ),
  },

  // T4-WL-11: Matched-Budget 3-Axis Emergence Comparison (direct-single vs pooled-output vs collective)
  {
    id: "T4-WL-11",
    run: async (ctx) =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        const scenario = buildHiddenProfileScenario({ totalLength: 11_500 });
        const MATCHED_MAX_TOKENS = 15_000;
        const FLAWED_A1_LINE = "DEFECT_UNFIXED: Token cache eviction interval set to 0ms in src/auth.mjs:22.";
        const DEFECT_FIXED_MARKER = "DEFECT_RESOLVED: Token cache eviction interval restored to 30000ms in src/auth.mjs:22.";

        const qwenFlawedText = `${FLAWED_A1_LINE}\n${scenario.agents[0].artifactText}`;
        const handler = (rec) => {
          if (rec.waveHint === "verify") {
            if (/DEFECT_UNFIXED|interval set to 0ms/i.test(rec.promptText) && !/DEFECT_RESOLVED|30000ms/i.test(rec.promptText)) {
              return {
                content: JSON.stringify({
                  verdict: "issues-found",
                  rationale: "A1 sets eviction interval to 0ms causing immediate thrashing at 02:15 UTC.",
                  keyFindings: ["0ms eviction interval in src/auth.mjs:22 causes cache thrashing."],
                  counterexamples: ["evictIntervalMs === 0 invalidates every active lease"],
                  confidence: "high",
                }),
                promptTokens: 170,
                completionTokens: 60,
              };
            }
            return {
              content: JSON.stringify({
                verdict: "verified",
                rationale: "Confirmed grounded findings and 30000ms cache interval resolution.",
                keyFindings: [DEFECT_FIXED_MARKER],
                confidence: "high",
              }),
              promptTokens: 160,
              completionTokens: 55,
            };
          }
          if (rec.waveHint === "refine") {
            return {
              content: `### Key Findings\n- ${DEFECT_FIXED_MARKER}\n- ${scenario.clues.C1}\n### Verdict\nverified\n### Confidence\nhigh`,
              promptTokens: 180,
              completionTokens: 65,
            };
          }
          if (rec.model === "qwen4") return { content: qwenFlawedText, promptTokens: 220, completionTokens: 120 };
          if (rec.model === "medgemma") return { content: scenario.agents[1].artifactText, promptTokens: 220, completionTokens: 120 };
          return { content: scenario.agents[2].artifactText, promptTokens: 220, completionTokens: 120 };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);

        // 1. Control: direct-single (qwen4 only under matched maxTotalTokens = 15_000)
        fleet.leadMock.resetMetrics();
        const rSingle = await client.startRun({
          commandId: "t4-wl-11-single",
          sessionId,
          prompt: scenario.objective,
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [{ providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" }],
            executionRegime: "direct-single",
            verificationPolicy: "off",
            maxTotalTokens: MATCHED_MAX_TOKENS,
          },
        });
        const singleRes = await client.waitForRunTerminal(rSingle.run.runId, { timeoutMs: 30_000 });
        assert.equal(singleRes.run.status, "completed");
        assert.equal(fleet.leadMock.totalLeadCalls, 0);
        const singleLeadTokens = fleet.leadMock.totalTokens;
        assert.equal(singleLeadTokens, 0, "direct-single arm must consume 0 Lead tokens");
        const singleRecalled = scenario.expectedJointConclusionMarkers.filter((m) =>
          singleRes.run.synthesis.includes(m),
        );
        assert.equal(singleRecalled.length, 1, `direct-single must only see 1/3 clues, got ${singleRecalled.length}`);
        assert.equal(singleRes.run.synthesis.includes(DEFECT_FIXED_MARKER), false);
        assertBudgetLedgerThreeAxis(singleRes.run, { maxTotalTokens: MATCHED_MAX_TOKENS, expectCloudCalls: false });

        // 2. Pooled-output baseline: maxWaves=1, verificationPolicy="off", naive fragmented output
        fleet.leadMock.resetMetrics();
        const pooledFragmentedRaw = [
          "### A1 · QWEN4-1",
          `- ${scenario.clues.C1} (${FLAWED_A1_LINE})`,
          "### A2 · MEDGEMMA-2",
          `- ${scenario.clues.C2}`,
          "### A3 · CELLGEMMA-3",
          `- ${scenario.clues.C3}`,
        ].join("\n");
        fleet.leadMock.setSynthesizeHandler(() => ({
          content: pooledFragmentedRaw,
          promptTokens: 280,
          completionTokens: 70,
        }));
        const rPooled = await client.startRun({
          commandId: "t4-wl-11-pooled",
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
            maxWaves: 1,
            maxTotalTokens: MATCHED_MAX_TOKENS,
          },
        });
        const pooledRes = await client.waitForRunTerminal(rPooled.run.runId, { timeoutMs: 35_000 });
        assert.equal(pooledRes.run.status, "completed");
        assert.equal(pooledRes.run.waves.length, 1);
        assert.equal(pooledRes.run.waves.some((w) => w.kind === "verify" || w.kind === "refine"), false);
        assert.ok(fleet.leadMock.synthesizeCalls >= 1, "Expected pooled Lead synthesis call");
        assert.ok(fleet.leadMock.capturedSynthesizePrompts.length >= 1, "Expected pooled Lead synthesis prompt");
        assert.equal(
          pooledRes.run.synthesisCoherence?.repaired,
          true,
          "Server coherence gate must detect fragmented single-wave pooled draft and repair via extractive fallback",
        );
        assert.equal(pooledRes.run.synthesisCoherence?.passed, true);
        assert.equal(pooledRes.run.synthesis.includes(DEFECT_FIXED_MARKER), false, "Pooled unverified baseline must miss defect resolution");
        assertAntiFragmentationSynthesis(
          pooledRes.run.synthesis,
          pooledRes.run.blueprint.executors.map((e) => e.callsign),
        );
        assertBudgetLedgerThreeAxis(pooledRes.run, { maxTotalTokens: MATCHED_MAX_TOKENS, expectCloudCalls: true });

        // 3. Collective orchestration under matched maxTotalTokens = 15_000
        fleet.leadMock.resetMetrics();
        fleet.calderonMock.resetMetrics();
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Analyze auth rotation independently." },
            { agentKey: "exec_2", instructions: "Analyze schema migration independently." },
            { agentKey: "exec_3", instructions: "Analyze kernel cgroup metrics independently." },
          ]),
          makePlanWave(
            [{ agentKey: "exec_2", verifyArtifactId: "A1", dependsOnArtifacts: ["A1"], instructions: "Verify A1 auth claims." }],
            "Cross-family verification",
            "verify",
          ),
          SYNTH_WAVE, // Overridden into refine wave by issues-found!
          SYNTH_WAVE,
        );
        fleet.leadMock.setSynthesizeHandler((rec) => {
          const pt = rec.promptText || "";
          const bullets = [];
          if (pt.includes("02:15 UTC") && pt.includes("PRIVATE_CLUE_C1")) {
            bullets.push("- Integrated private auth clue: **02:15 UTC** token rotation window on `shard-7b`.");
          }
          if (pt.includes("idx_session_lease") && pt.includes("PRIVATE_CLUE_C2")) {
            bullets.push("- Integrated private schema clue: migration v42 dropped **idx_session_lease**, triggering lock escalation.");
          }
          if (pt.includes("memory.high=22GiB") && pt.includes("PRIVATE_CLUE_C3")) {
            bullets.push("- Integrated private kernel clue: cgroup **memory.high=22GiB** caused silent OOM-reclaim stall.");
          }
          if (pt.includes(DEFECT_FIXED_MARKER)) {
            bullets.push(
              `- Cross-family verification caught the 0ms eviction flaw in \`src/auth.mjs:22\`, resolved via refinement: ${DEFECT_FIXED_MARKER}`,
            );
          }
          if (bullets.length === 0) {
            bullets.push("- Missing grounded unshared clues and refinement marker in synthesis prompt.");
          }
          return {
            content: ["## Emergent Root Cause & Verified Resolution", ...bullets].join("\n"),
            promptTokens: 320,
            completionTokens: 90,
          };
        });

        const rColl = await client.startRun({
          commandId: "t4-wl-11-collective",
          sessionId,
          prompt: scenario.objective,
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            strategy: "adaptive",
            verificationPolicy: "auto",
            maxWaves: 6,
            maxTotalTokens: MATCHED_MAX_TOKENS,
          },
        });
        const collRes = await client.waitForRunTerminal(rColl.run.runId, { timeoutMs: 45_000 });
        assert.equal(collRes.run.status, "completed");
        assert.ok(collRes.run.waves.some((w) => w.kind === "verify"), "Collective must verify A1");
        assert.ok(collRes.run.waves.some((w) => w.kind === "refine"), "Collective must refine flawed A1");

        const collLedger = assertBudgetLedgerThreeAxis(collRes.run, {
          maxTotalTokens: MATCHED_MAX_TOKENS,
          expectCloudCalls: true,
        });
        const collLeadTokens = fleet.leadMock.totalTokens;
        assert.ok(
          collLeadTokens > 0 && collLeadTokens < collLedger.totalTokens,
          `Expected positive Lead-only tokens < total ledger tokens (${collLeadTokens} vs ${collLedger.totalTokens})`,
        );
        assert.ok(fleet.leadMock.capturedSynthesizePrompts.length >= 1, "Expected Lead synthesis prompt in collective arm");
        assertUnsharedEvidencePreserved(
          fleet.leadMock.capturedSynthesizePrompts[0],
          ["PRIVATE_CLUE_C1", "PRIVATE_CLUE_C2", "PRIVATE_CLUE_C3", ...scenario.expectedJointConclusionMarkers, DEFECT_FIXED_MARKER],
          { label: "wl11-collective-synth-prompt" },
        );
        assertUnsharedEvidencePreserved(
          collRes.run.synthesis,
          [...scenario.expectedJointConclusionMarkers, DEFECT_FIXED_MARKER],
          { label: "wl11-collective-emergence" },
        );
        assertAntiFragmentationSynthesis(collRes.run.synthesis, collRes.run.blueprint.executors.map((e) => e.callsign));

        ctx?.recordMetric?.({
          scenario: "T4-WL-11-emergence-matched-budget",
          baselineMs: singleRes.elapsedMs,
          upgradedMs: collRes.elapsedMs,
          speedupRatio: singleRes.elapsedMs / Math.max(1, collRes.elapsedMs),
          placementOverheadMs: 0,
          baselineLeadCalls: 0,
          upgradedLeadCalls: fleet.leadMock.totalLeadCalls,
          baselineLeadTokens: singleLeadTokens,
          upgradedLeadTokens: collLeadTokens,
        });

        return {
          singleClues: singleRecalled.length,
          collectiveClues: 3,
          singleTokens: singleRes.run.budgetLedger.totalTokens,
          pooledTokens: pooledRes.run.budgetLedger.totalTokens,
          collectiveTokens: collLedger.totalTokens,
        };
      }),
  },

  // T4-WL-12: Live ancilla-server.service Parity & Bounded Live Multi-Agent Verification
  {
    id: "T4-WL-12",
    run: async (ctx) => {
      const live = await probeLiveReadOnly({ targetUrl: ctx.targetUrl, token: ctx.token });
      if (!live.fleet || live.fleet.error) {
        ctx.gate(`Live /api/companion/fleet unavailable: ${live.fleet?.error || "unknown error"}`);
      }
      if (!live.models || live.models.error || !Array.isArray(live.models.models)) {
        ctx.gate(`Live /api/orchestrator/models unavailable: ${live.models?.error || "unknown error"}`);
      }

      assert.equal(live.health.ok, true);
      assertFleetSnapshotBounded({ snapshot: live.fleet, elapsedMs: live.fleetDurationMs }, 2_000, { minGpus: 1 });
      assertHardwareDtoShape(live.models.hardware, { requireF6Fields: true, minGpus: 1 });

      const available = live.models.models.filter((m) => m && m.available !== false);
      const leadPrefs = ["gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra", "muse-spark-1.3", "muse-ember-1.1", "muse-wonder-1.0", "muse-wonder-full-1.0"];
      let leadModel = null;
      for (const pref of leadPrefs) {
        leadModel = available.find((m) => m.modelId === pref && m.locality === "cloud") ?? available.find((m) => m.modelId === pref);
        if (leadModel) break;
      }
      if (!leadModel) {
        leadModel = available.find((m) => m.locality === "cloud") ?? available[0] ?? null;
      }
      if (!leadModel) {
        ctx.gate("No available Lead model found on live server catalog.");
      }

      const localGpus = live.models.hardware?.gpus || [];
      const totalFreeVramMiB = localGpus.reduce((s, g) => s + Math.max(0, (g.memoryTotalMiB || 0) - (g.memoryUsedMiB || 0)), 0);
      const residentIds = new Set(
        (live.localRuntime?.instances || [])
          .filter((inst) => inst && inst.status === "ready" && inst.modelId)
          .map((inst) => inst.modelId),
      );
      const localCandidates = available
        .filter((m) => (m.locality === "local" || m.locality === "tailnet") && m.profile?.tier !== "visual")
        .sort((a, b) => {
          const aRes = residentIds.has(a.modelId) ? 0 : 1;
          const bRes = residentIds.has(b.modelId) ? 0 : 1;
          if (aRes !== bRes) return aRes - bRes;
          return (a.profile?.estimatedVramMiB ?? 999_999) - (b.profile?.estimatedVramMiB ?? 999_999);
        });
      const cloudFastCandidates = available.filter(
        (m) => m.locality === "cloud" && m.profile?.tier !== "visual" && m.modelId !== leadModel.modelId,
      );
      const allNonVisual = available.filter((m) => m.profile?.tier !== "visual");
      const pickExecutorPool = () => {
        const chosen = [];
        const usedIds = new Set();
        const addModel = (m) => {
          if (!m) return;
          const k = `${m.providerId}:${m.accountId ?? ""}:${m.modelId}`;
          if (usedIds.has(k)) return;
          usedIds.add(k);
          chosen.push(m);
        };
        // Prefer an already-resident ready local model (avoids GPU eviction/cold-load timeout on 1x24GB),
        // otherwise a local model that fits natively in current free GPU headroom
        const residentLocal = localCandidates.find((m) => residentIds.has(m.modelId));
        const fittedLocal =
          residentLocal ??
          localCandidates.find((m) => {
            const vram = m.profile?.estimatedVramMiB;
            return typeof vram === "number" && vram + 1536 <= totalFreeVramMiB;
          }) ??
          localCandidates[0];
        if (fittedLocal) addModel(fittedLocal);

        // Add a second local cross-family model ONLY if both fit concurrently in free VRAM;
        // otherwise pair with a fast cross-family cloud executor so 1x24GB doesn't thrash/serialize.
        const firstVram = fittedLocal?.profile?.estimatedVramMiB ?? 0;
        const secondLocalFitted = localCandidates.find((m) => {
          if (chosen.some((c) => c.profile?.family === m.profile?.family)) return false;
          const vram = m.profile?.estimatedVramMiB;
          return typeof vram === "number" && firstVram + vram + 3072 <= totalFreeVramMiB;
        });
        if (secondLocalFitted) {
          addModel(secondLocalFitted);
        } else {
          const fastCloudPrefs = ["gpt-6-luna", "gpt-5.6-luna", "muse-spark-1.3", "muse-spark-1.2", "gpt-6.2-sol", "muse-ember-1.1"];
          for (const pref of fastCloudPrefs) {
            const hit = cloudFastCandidates.find((m) => m.modelId === pref && chosen.every((c) => c.profile?.family !== m.profile?.family));
            if (hit) {
              addModel(hit);
              break;
            }
          }
          if (chosen.length < 2) {
            const anyCrossCloud = cloudFastCandidates.find((m) => chosen.every((c) => c.profile?.family !== m.profile?.family));
            if (anyCrossCloud) addModel(anyCrossCloud);
          }
        }
        if (chosen.length < 2) {
          for (const m of allNonVisual) {
            if (chosen.every((c) => c.profile?.family !== m.profile?.family)) addModel(m);
            if (chosen.length >= 2) break;
          }
        }
        if (chosen.length < 2) {
          for (const m of allNonVisual) {
            addModel(m);
            if (chosen.length >= 2) break;
          }
        }
        return chosen;
      };

      const executors = pickExecutorPool();
      if (executors.length < 2) {
        ctx.gate(`Insufficient live models available for bounded multi-agent check (found ${executors.length}).`);
      }

      const client = createApiClient({ baseUrl: ctx.targetUrl, token: ctx.token });
      const wsDir = await copyFixtureWorkspace();
      let sessionId = null;
      let projectCreated = false;
      let runId = null;
      let runTerminal = false;
      try {
        await client.createProject({ cwd: wsDir, create: false });
        projectCreated = true;
        const session = await client.createSession({
          cwd: wsDir,
          providerId: leadModel.providerId,
          accountId: leadModel.accountId ?? null,
          modelId: leadModel.modelId,
        });
        sessionId = session.sessionId || session.id;

        const started = await client.startRun({
          commandId: `t4-wl-12-${Date.now()}`,
          sessionId,
          prompt: "Briefly summarize the purpose of src/math.mjs in two concise sentences.",
          config: {
            orchestrator: {
              providerId: leadModel.providerId,
              accountId: leadModel.accountId ?? null,
              modelId: leadModel.modelId,
            },
            executors: executors.map((ex) => ({
              providerId: ex.providerId,
              accountId: ex.accountId ?? null,
              modelId: ex.modelId,
              executionMode: ex.locality === "local" || ex.locality === "tailnet" ? "pure-inference" : "read-only",
            })),
            maxWaves: 1,
            verificationPolicy: "off",
            workspaceAccess: "read-only",
            maxTotalTokens: 6_000,
            orchestratorTimeoutMs: 60_000,
            executorTimeoutMs: 90_000,
          },
        });
        runId = started.run.runId;

        const { run, elapsedMs } = await client.waitForRunTerminal(runId, {
          timeoutMs: 160_000,
          pollIntervalMs: 500,
        });
        runTerminal = true;
        assertValidRunView(run, { expectTerminal: true });
        assert.ok(["completed", "partial"].includes(run.status), `Live run ended with status=${run.status} (${run.failure || "no failure"})`);
        const ledger = assertBudgetLedgerThreeAxis(run, {
          requirePositiveTokens: true,
          requirePositiveLatency: true,
        });

        const comp = await client.request("/api/companion/orchestrator/runs?limit=10");
        assert.equal(comp.status, 200);
        assert.ok(
          comp.json.runs.some((r) => r.runId === run.runId),
          "Live run must appear in /api/companion/orchestrator/runs",
        );

        const usage = await client.getUsage({ days: 1 });
        assert.ok(Array.isArray(usage.buckets) && usage.buckets.length >= 1, "Expected live /api/usage buckets");

        return {
          status: run.status,
          elapsedMs,
          leadModel: leadModel.modelId,
          executors: executors.map((e) => e.modelId),
          totalTokens: ledger.totalTokens,
          fleetDurationMs: live.fleetDurationMs,
        };
      } finally {
        if (runId && !runTerminal) {
          await client.stopRun(runId, { writeSynthesis: false }).catch(() => undefined);
        }
        if (sessionId) {
          await client.deleteSession(sessionId).catch(() => undefined);
        }
        if (projectCreated) {
          await client.request(`/api/projects?cwd=${encodeURIComponent(wsDir)}`, { method: "DELETE" }).catch(() => undefined);
        }
        removeDirSafe(wsDir);
      }
    },
  },
];
