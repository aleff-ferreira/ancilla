import assert from "node:assert/strict";
import {
  assertAntiFragmentationSynthesis,
  assertBudgetLedgerThreeAxis,
  assertFleetSnapshotBounded,
  assertStructuredClaimsPresent,
  assertUnsharedEvidencePreserved,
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
  DEFAULT_CALDERON_GPUS,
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

export const TIER2_COLLECTIVE_TESTS = [
  // ================= F12: Extraction & Blinding Boundaries =================
  {
    id: "T2-F12-01",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        const outputs = buildHeaderlessSpecialistOutputs();
        const handler = (rec) => {
          if (rec.model === "cellgemma") return { content: outputs.cellgemmaProse };
          return { content: outputs.medgemmaJsonHybrid };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Run headerless CellGemma transcriptomics QC." },
            { agentKey: "exec_2", instructions: "Run headerless MedGemma JSON-hybrid splice review." },
          ]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t2-f12-01",
          sessionId,
          prompt: "Extract structured claims from dual headerless specialist outputs.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        const cellArt = run.blackboard.find((a) => a.modelId === "cellgemma");
        const medArt = run.blackboard.find((a) => a.modelId === "medgemma");
        assert.ok(cellArt && medArt);
        assert.equal(cellArt.extractionMethod, "prose-fallback");
        assert.equal(medArt.extractionMethod, "json-block");
        assertStructuredClaimsPresent(cellArt, 2, { requireClaimsField: true });
        assertStructuredClaimsPresent(medArt, 2, { requireClaimsField: true });
        assert.ok(Array.isArray(cellArt.atomicClaims) && cellArt.atomicClaims.length >= 2);
        assert.ok(Array.isArray(medArt.atomicClaims) && medArt.atomicClaims.length >= 2);
        return { cellMethod: cellArt.extractionMethod, medMethod: medArt.extractionMethod };
      }),
  },
  {
    id: "T2-F12-02",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        const handler = (rec) => {
          if (/Minimal output check/i.test(rec.promptText)) return { content: "Done." };
          if (/Confidence boundary check 1/i.test(rec.promptText)) {
            return {
              content: [
                "### Key Findings",
                "- Latency spike originates in worker handshake.",
                "- Retry backoff jitter prevents thundering herd.",
                "### Uncertainties",
                "- Burst rate under TLS session resumption needs measurement.",
                "- Confidence: medium",
              ].join("\n"),
            };
          }
          if (/Confidence boundary check 2/i.test(rec.promptText)) {
            return {
              content: [
                "### Key Findings",
                "- Verified queue drain rate stabilizes under 4 workers.",
                "### Uncertainties",
                "- Cold-cache penalty unmeasured.",
                "### Confidence: `low`",
              ].join("\n"),
            };
          }
          return {
            content: [
              "### Key Findings",
              "- Thread pool sizing verified at 8 workers.",
              "- Connection reuse eliminates TLS overhead.",
              "### Uncertainties",
              "- Peak burst load unmeasured.",
              "**Confidence:** high",
            ].join("\n"),
          };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Minimal output check." },
            { agentKey: "exec_2", instructions: "Confidence boundary check 1." },
            { agentKey: "exec_3", instructions: "Confidence boundary check 2." },
            { agentKey: "exec_4", instructions: "Confidence boundary check 3." },
          ]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t2-f12-02",
          sessionId,
          prompt: "Enforce Confidence metadata boundary and minimal-output resilience.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4-uncensored", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        const cellArt = run.blackboard.find((a) => a.agentKey === "exec_1" && a.modelId === "cellgemma");
        assert.ok(cellArt, "Expected exec_1 (cellgemma) artifact on blackboard");
        assert.ok(typeof cellArt.summary === "string" && cellArt.summary.length > 0, "Minimal output must still produce non-empty summary");
        assert.ok(typeof cellArt.content === "string" && cellArt.content.includes("Done."), "Minimal output content must be preserved");
        assert.ok(Array.isArray(cellArt.keyFindings) && Array.isArray(cellArt.uncertainties));
        assert.equal(cellArt.claims === undefined || Array.isArray(cellArt.claims), true);
        const medArt = run.blackboard.find((a) => a.modelId === "medgemma");
        const qwenArt = run.blackboard.find((a) => a.modelId === "qwen4");
        const uncArt = run.blackboard.find((a) => a.modelId === "qwen4-uncensored");
        assert.equal(medArt.confidence, "medium");
        assert.equal(qwenArt.confidence, "low");
        assert.equal(uncArt.confidence, "high");
        for (const art of [medArt, qwenArt, uncArt]) {
          assert.equal(
            art.uncertainties.some((u) => /confidence/i.test(u)),
            false,
            `Confidence line leaked into uncertainties on ${art.artifactId}: ${JSON.stringify(art.uncertainties)}`,
          );
        }
        assertStructuredClaimsPresent(medArt, 2, { requireClaimsField: true });
        return { artifacts: run.blackboard.length };
      }),
  },
  {
    id: "T2-F12-03",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.setHandler(() => ({
          content: [
            "```json",
            '{"keyFindings": ["unterminated',
            "```",
            "### Key Findings",
            "- Fallback extracted real root cause: file descriptor leak in src/net.mjs:77.",
            "- Socket linger option left descriptors in TIME_WAIT.",
            "### Uncertainties",
            "- Measure ulimit under 10k connections.",
            "### Confidence",
            "high",
          ].join("\n"),
        }));
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Inspect FD leak." }]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t2-f12-03",
          sessionId,
          prompt: "Fall back cleanly when fenced JSON block is truncated/unterminated.",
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
        assert.notEqual(art.extractionMethod, "json-block");
        assertStructuredClaimsPresent(art, 2, { requireClaimsField: true });
        return { extractionMethod: art.extractionMethod };
      }),
  },
  {
    id: "T2-F12-04",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.calderonMock.setHandler(() => ({
          content: [
            "Patch review completed:",
            "```diff",
            "--- a/src/math.mjs",
            "+++ b/src/math.mjs",
            "-return oldVal;",
            "+const fixedVal = a + b;",
            "+return fixedVal;",
            "```",
            "The numeric accumulator fix in src/math.mjs prevents precision drift across batched reductions.",
            "Confidence: high",
          ].join("\n"),
        }));
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Review diff patch." }]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t2-f12-04",
          sessionId,
          prompt: "Ensure unified diff +const/-return lines are not misparsed as signed biological tokens.",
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
        const joinedFindings = [...art.keyFindings, ...(art.claims || [])].join("\n");
        assert.equal(/\+const\b|-return\b|upregulated markers:.*\+const/i.test(joinedFindings), false);
        const tokenSources = (art.evidenceSources || []).filter((s) => s.kind === "data-token");
        assert.equal(
          tokenSources.some((s) => /\+const|-return/i.test(s.locator)),
          false,
          "Unified diff tokens must be stripped before signed-token scanning",
        );
        return { extractionMethod: art.extractionMethod, findings: art.keyFindings.length };
      }),
  },
  {
    id: "T2-F12-05",
    run: async () => {
      // Part A: Multimodal array messages inspected by assertWave1Blinded
      assertWave1Blinded(
        [
          {
            model: "qwen4",
            body: {
              messages: [
                {
                  role: "user",
                  content: [
                    { type: "text", text: "Inspect chart independently." },
                    { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
                  ],
                },
              ],
            },
          },
        ],
        ["SIBLING_LEAK_TOKEN"],
        { minRequests: 1, label: "multimodal-clean" },
      );
      assert.throws(
        () =>
          assertWave1Blinded(
            [
              {
                model: "qwen4",
                body: {
                  messages: [
                    {
                      role: "user",
                      content: [{ type: "text", text: "Prior sibling found SIBLING_LEAK_TOKEN here." }],
                    },
                  ],
                },
              },
            ],
            ["SIBLING_LEAK_TOKEN"],
            { minRequests: 1, label: "multimodal-leak" },
          ),
        /leaked forbidden sibling token/i,
      );

      // Part B: Ambiguous / negated verification prose conservative fallback
      return await withCluster(async ({ fleet, client, cluster, sessionId }) => {
        const handler = (rec) => {
          if (rec.waveHint === "verify") {
            if (/Verify A1\./i.test(rec.promptText)) {
              return { content: "No contradictions or issues found; all checks passed." };
            }
            if (/Verify A2\./i.test(rec.promptText)) {
              return { content: "Review complete without verdict label." };
            }
            return { content: "This claim is NOT verified due to missing calibration data." };
          }
          return {
            content: `### Key Findings\n- Independent claim from ${rec.model}.\n### Confidence\nhigh`,
          };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Draft A1." },
            { agentKey: "exec_2", instructions: "Draft A2." },
            { agentKey: "exec_3", instructions: "Draft A3." },
          ]),
          makePlanWave(
            [
              { agentKey: "exec_2", verifyArtifactId: "A1", dependsOnArtifacts: ["A1"], instructions: "Verify A1." },
              { agentKey: "exec_1", verifyArtifactId: "A2", dependsOnArtifacts: ["A2"], instructions: "Verify A2." },
              { agentKey: "exec_4", verifyArtifactId: "A3", dependsOnArtifacts: ["A3"], instructions: "Verify A3." },
            ],
            "Verify prose boundary",
            "verify",
          ),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t2-f12-05",
          sessionId,
          prompt: "Check ambiguous & negated verification prose conservative fallback.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4-uncensored", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            strategy: "adaptive",
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        const verArts = run.blackboard.filter((a) => a.verifiedArtifactId !== null);
        assert.equal(verArts.length, 3);
        const byTarget = new Map(verArts.map((v) => [v.verifiedArtifactId, v]));
        assert.equal(byTarget.get("A1")?.verdict, "verified");
        assert.equal(byTarget.get("A2")?.verdict, "issues-found");
        assert.equal(byTarget.get("A2")?.verdictParseFallback, true);
        assert.notEqual(byTarget.get("A3")?.verdict, "verified");
        return { verdicts: verArts.map((v) => ({ target: v.verifiedArtifactId, verdict: v.verdict, fallback: v.verdictParseFallback })) };
      });
    },
  },

  // ================= F13: Lossless Blackboard & Truncation Boundaries =================
  {
    id: "T2-F13-01",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        const clues = [
          "PRIVATELY_OBSERVED_EVIDENCE: CLUE_1_MIDDLE_BAND in src/a.mjs:11",
          "PRIVATELY_OBSERVED_EVIDENCE: CLUE_2_MIDDLE_BAND in src/b.mjs:22",
          "PRIVATELY_OBSERVED_EVIDENCE: CLUE_3_MIDDLE_BAND in src/c.mjs:33",
          "PRIVATELY_OBSERVED_EVIDENCE: CLUE_4_MIDDLE_BAND in src/d.mjs:44",
          "PRIVATELY_OBSERVED_EVIDENCE: CLUE_5_MIDDLE_BAND in src/e.mjs:55",
        ];
        const artifacts = clues.map((clue, idx) => {
          const text = buildMiddleBandArtifact({
            clue,
            targetLength: 14_000,
            targetFraction: 0.50,
            header: `### Key Findings\n- Stream ${idx + 1} nominal header.`,
            footer: `### Confidence\nhigh`,
            label: `s${idx + 1}`,
          });
          const chk = verifyMiddleBandPlacement(text, clue);
          assert.equal(chk.ok, true);
          assert.equal(chk.droppedByHeadTail2600, true);
          assert.equal(chk.droppedByHeadTail6000, true);
          return text;
        });

        const handler = (rec) => {
          const m = /Analyze stream (\d+)/i.exec(rec.promptText);
          const slot = m ? Number(m[1]) - 1 : 0;
          return { content: artifacts[slot % artifacts.length] };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Analyze stream 1." },
            { agentKey: "exec_2", instructions: "Analyze stream 2." },
            { agentKey: "exec_3", instructions: "Analyze stream 3." },
            { agentKey: "exec_4", instructions: "Analyze stream 4." },
            { agentKey: "exec_5", instructions: "Analyze stream 5." },
          ]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t2-f13-01",
          sessionId,
          prompt: "Preserve 5/5 middle-band clues across five 14K-char artifacts.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4-uncensored", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxParallel: 5,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 35_000 });
        assert.equal(run.status, "completed");
        assertUnsharedEvidencePreserved(
          fleet.leadMock.capturedSynthesizePrompts[0],
          ["CLUE_1_MIDDLE_BAND", "CLUE_2_MIDDLE_BAND", "CLUE_3_MIDDLE_BAND", "CLUE_4_MIDDLE_BAND", "CLUE_5_MIDDLE_BAND"],
          { label: "5-artifact-middle-band" },
        );
        return { artifacts: run.blackboard.length };
      }),
  },
  {
    id: "T2-F13-02",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        const CLUE_A = "PRIVATELY_OBSERVED_EVIDENCE: COMPACT_BUDGET_CLUE_ALPHA in src/alpha.mjs:12";
        const CLUE_B = "PRIVATELY_OBSERVED_EVIDENCE: COMPACT_BUDGET_CLUE_BETA in src/beta.mjs:34";
        const artA = buildMiddleBandArtifact({ clue: CLUE_A, targetLength: 12_000, label: "alpha" });
        const artB = buildMiddleBandArtifact({ clue: CLUE_B, targetLength: 12_000, label: "beta" });

        const handler = (rec) => {
          if (rec.model === "qwen4") return { content: artA };
          if (rec.model === "medgemma") return { content: artB };
          return { content: "### Key Findings\n- Integrated compact clues.\n### Confidence\nhigh" };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Analyze alpha." },
            { agentKey: "exec_2", instructions: "Analyze beta." },
          ]),
          makePlanWave([
            {
              agentKey: "exec_3",
              instructions: "Synthesize A1 and A2 within 16K context.",
              dependsOnArtifacts: ["A1", "A2"],
            },
          ]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t2-f13-02",
          sessionId,
          prompt: "Enforce <=20K context cap on cellgemma while preserving middle-band unshared clues.",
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
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        const cellReq = fleet.calderonMock.capturedRequests.find(
          (r) => r.model === "cellgemma" && r.waveHint === "dependent-dispatch",
        );
        assert.ok(cellReq, "Expected dependent dispatch request to cellgemma");
        assert.ok(
          cellReq.promptText.length <= 12_000,
          `Expected cellgemma compact prompt <= 12000 chars (total raw artifacts were 24000), got ${cellReq.promptText.length}`,
        );
        assertUnsharedEvidencePreserved(
          cellReq.promptText,
          ["COMPACT_BUDGET_CLUE_ALPHA", "COMPACT_BUDGET_CLUE_BETA"],
          { label: "cellgemma-compact-preserved" },
        );
        return { cellPromptChars: cellReq.promptText.length };
      }),
  },
  {
    id: "T2-F13-03",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        const clueTokens = ["CLUE_UNION_1", "CLUE_UNION_2", "CLUE_UNION_3", "CLUE_UNION_4", "CLUE_UNION_5"];
        let i = 0;
        const handler = () => {
          const tok = clueTokens[i % clueTokens.length];
          i += 1;
          return {
            content: [
              "### Key Findings",
              `- PRIVATELY_OBSERVED_EVIDENCE: ${tok} discovered at src/mod${i}.mjs:${10 + i}.`,
              "### Confidence",
              "high",
            ].join("\n"),
          };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Inspect mod1." },
            { agentKey: "exec_2", instructions: "Inspect mod2." },
            { agentKey: "exec_3", instructions: "Inspect mod3." },
            { agentKey: "exec_4", instructions: "Inspect mod4." },
            { agentKey: "exec_5", instructions: "Inspect mod5." },
          ]),
          SYNTH_WAVE,
        );
        fleet.leadMock.setSynthesizeHandler(() => ({
          content: `## Unified Root Cause\nIntegrated all five disjoint clues: ${clueTokens.join(", ")}.\n`,
        }));

        const started = await client.startRun({
          commandId: "t2-f13-03",
          sessionId,
          prompt: "Preserve multi-clue union across 5 agents into final synthesis.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4-uncensored", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxParallel: 5,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.ok(fleet.leadMock.capturedSynthesizePrompts.length >= 1);
        assertUnsharedEvidencePreserved(fleet.leadMock.capturedSynthesizePrompts[0], clueTokens, {
          label: "union-synth-prompt",
        });
        assertUnsharedEvidencePreserved(run.synthesis, clueTokens, { label: "union-final-synthesis" });
        return { unsharedCount: run.claimPool.unsharedEvidence.length };
      }),
  },
  {
    id: "T2-F13-04",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        const shared = "SHARED_SYMPTOM_LATENCY: p99 API response time exceeded 1200ms.";
        const unique = "UNIQUE_EXON_14_SKIP_LOCATOR at src/auth.mjs:42";
        const handler = (rec) => {
          if (rec.model === "cellgemma") {
            return {
              content: [
                "```json",
                JSON.stringify({
                  keyFindings: [shared, unique],
                  claims: [shared, unique],
                  unsharedEvidence: [unique, unique],
                  confidence: "high",
                }),
                "```",
              ].join("\n"),
            };
          }
          return {
            content: `### Key Findings\n- ${shared}\n### Confidence\nhigh`,
          };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Report shared symptom." },
            { agentKey: "exec_2", instructions: "Report shared symptom." },
            { agentKey: "exec_3", instructions: "Report shared + unique duplicated clue." },
          ]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t2-f13-04",
          sessionId,
          prompt: "Deduplicate shared claims vs unique unshared evidence.",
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
        const uniqueMatches = run.claimPool.unsharedEvidence.filter((u) =>
          u.summary.includes("UNIQUE_EXON_14_SKIP_LOCATOR"),
        );
        assert.equal(uniqueMatches.length, 1, `Expected deduplicated count=1 for unique clue, got ${uniqueMatches.length}`);
        const sharedMisclassified = run.claimPool.unsharedEvidence.some((u) =>
          u.summary.includes("SHARED_SYMPTOM_LATENCY"),
        );
        assert.equal(sharedMisclassified, false, "Shared 3-agent claim must not be classified as unsharedEvidence");
        return { unsharedCount: run.claimPool.unsharedEvidence.length };
      }),
  },
  {
    id: "T2-F13-05",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        const FALSE_CLUE = "FALSE_HYPOTHESIS_Z: Redis RDB snapshot corrupted src/fake.mjs:9";
        const TRUE_CLUE = "TRUE_ROOT_CAUSE_W: Connection leak in src/pool.mjs:71";
        const handler = (rec) => {
          if (rec.waveHint === "verify") {
            if (/src\/pool\.mjs:71|TRUE_ROOT_CAUSE_W/i.test(rec.promptText)) {
              return { content: "### Key Findings\n- Confirmed TRUE_ROOT_CAUSE_W.\n### Verdict\nverified\n### Confidence\nhigh" };
            }
            return {
              content: JSON.stringify({
                verdict: "contradicted",
                rationale: "RDB snapshots are disabled; FALSE_HYPOTHESIS_Z is disproved.",
                keyFindings: ["Disproved FALSE_HYPOTHESIS_Z; confirmed TRUE_ROOT_CAUSE_W."],
                counterexamples: ["save \"\" disabled in redis.conf"],
                confidence: "high",
              }),
            };
          }
          if (rec.waveHint === "debate" || rec.waveHint === "refine") {
            return {
              content: `### Key Findings\n- Confirmed ${TRUE_CLUE}.\n### Verdict\nverified\n### Confidence\nhigh`,
            };
          }
          if (rec.model === "qwen4") {
            return { content: `### Key Findings\n- ${FALSE_CLUE}\n### Confidence\nhigh` };
          }
          return { content: `### Key Findings\n- ${TRUE_CLUE}\n### Confidence\nhigh` };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Hypothesis A." },
            { agentKey: "exec_2", instructions: "Hypothesis B." },
          ]),
          makePlanWave(
            [{ agentKey: "exec_2", verifyArtifactId: "A1", dependsOnArtifacts: ["A1"], instructions: "Verify A1." }],
            "Verify A1",
            "verify",
          ),
          SYNTH_WAVE,
        );
        fleet.leadMock.setSynthesizeHandler(() => ({
          content: [
            "## Validated Root Cause",
            `- ${TRUE_CLUE} explains the outage after disproving the Redis RDB conjecture.`,
            "## Remediation",
            "- Close leaked pooled connections in `src/pool.mjs:71`.",
          ].join("\n"),
        }));

        const started = await client.startRun({
          commandId: "t2-f13-05",
          sessionId,
          prompt: "Exclude falsified unshared evidence from required synthesis recall.",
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
        assert.equal(run.synthesisCoherence?.passed, true);
        assert.match(run.synthesis, /src\/pool\.mjs:71/);
        return { recall: run.synthesisCoherence.unsharedEvidenceRecall };
      }),
  },

  // ================= F14: Calibration, Logprobs Certainty, Same-Family & Harbor Boundaries =================
  {
    id: "T2-F14-01",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        const beforeCal = await client.request("/api/orchestrator/calibration");
        assert.equal(beforeCal.status, 200);
        assert.equal(beforeCal.json.calibrations.length, 0, "Fresh isolated server must start with 0 calibration rows");

        const handler = (rec) => {
          if (rec.waveHint === "verify") {
            return { content: "### Key Findings\n- Verified A1 cleanly.\n### Verdict\nverified\n### Confidence\nhigh" };
          }
          return {
            content: "### Key Findings\n- PRIVATELY_OBSERVED_EVIDENCE: Cold-start unverified finding in src/a.mjs:5.\n### Confidence\nmedium",
          };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Cold-start check." }]),
          SYNTH_WAVE, // Lead attempts early synthesize -> cold-start VoC triggers verify!
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t2-f14-01",
          sessionId,
          prompt: "Trigger cold-start verification at 0 calibration rows and populate calibration table.",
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
        assert.ok(run.waves.some((w) => w.kind === "verify"));

        const afterCal = await client.request("/api/orchestrator/calibration");
        assert.equal(afterCal.status, 200);
        assert.ok(afterCal.json.calibrations.length >= 1, "Verified run must persist calibration rows");
        assert.ok(afterCal.json.calibrations[0].attempts >= 1);
        assert.ok(Number.isFinite(afterCal.json.calibrations[0].brierSum));
        return { calibrationRows: afterCal.json.calibrations.length };
      }),
  },
  {
    id: "T2-F14-02",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // maxWaves=2 with Wave-2 contradicted verdict: engine allows bounded contradiction grace waves
        // and terminates cleanly without infinite loop (partial if still unresolved)
        const handler = (rec) => {
          if (rec.waveHint === "verify" || rec.waveHint === "debate" || rec.waveHint === "refine") {
            return {
              content: JSON.stringify({
                verdict: "contradicted",
                rationale: "Persistent contradiction remains unresolved.",
                keyFindings: ["Contradiction unresolved across rounds."],
                counterexamples: ["Counterexample persists"],
                confidence: "high",
              }),
            };
          }
          return { content: "### Key Findings\n- Initial unverified assertion.\n### Confidence\nhigh" };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Draft initial assertion." }]),
          makePlanWave(
            [{ agentKey: "exec_2", verifyArtifactId: "A1", dependsOnArtifacts: ["A1"], instructions: "Verify A1." }],
            "Verify A1",
            "verify",
          ),
          SYNTH_WAVE,
          SYNTH_WAVE,
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t2-f14-02",
          sessionId,
          prompt: "Enforce bounded grace repair without deadlock when contradiction persists past maxWaves=2.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            strategy: "adaptive",
            verificationPolicy: "strict",
            maxWaves: 2,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 30_000 });
        assert.ok(["partial", "completed"].includes(run.status));
        assert.ok(run.waves.length <= 4, `Waves must stay bounded (<= maxWaves + 2 grace), got ${run.waves.length}`);
        return { status: run.status, waves: run.waves.length, failure: run.failure };
      }),
  },
  {
    id: "T2-F14-03",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Part A: medgemma + cellgemma + qwen4 -> effectiveIndependentFamilies === 2
        const handler = () => ({
          content: "### Key Findings\n- Memory leak in src/cache.mjs:40.\n### Confidence\nhigh",
        });
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Inspect cache." },
            { agentKey: "exec_2", instructions: "Inspect cache." },
            { agentKey: "exec_3", instructions: "Inspect cache." },
          ]),
          SYNTH_WAVE,
        );
        const rA = await client.startRun({
          commandId: "t2-f14-03-a",
          sessionId,
          prompt: "Discount gemma lineage across medgemma + cellgemma + qwen4.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run: runA } = await client.waitForRunTerminal(rA.run.runId);
        assert.equal(runA.status, "completed");
        assert.equal(runA.claimPool.effectiveIndependentFamilies, 2);

        // Part B: Same-family local orchestrator + 2x qwen4 -> hasCrossFamilyVerification === false
        const bpRes = await client.compileBlueprint({
          orchestrator: { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4" },
          executors: [
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
          ],
        });
        assert.equal(bpRes.blueprint.capabilities.hasCrossFamilyVerification, false);
        return { effectiveIndependentFamilies: runA.claimPool.effectiveIndependentFamilies };
      }),
  },
  {
    id: "T2-F14-04",
    run: async () => {
      // Part A: Ambiguous fallback verifier prose without uncertainties must not trigger spurious refine loop.
      await withCluster(async ({ fleet, client, cluster, sessionId }) => {
        const handler = (rec) => {
          if (rec.waveHint === "verify") {
            return { content: "Done checking." };
          }
          return { content: "### Key Findings\n- Analysis complete.\n### Confidence\nhigh" };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Initial draft." }]),
          makePlanWave(
            [{ agentKey: "exec_2", verifyArtifactId: "A1", dependsOnArtifacts: ["A1"], instructions: "Verify A1." }],
            "Verify",
            "verify",
          ),
          SYNTH_WAVE,
        );
        const started = await client.startRun({
          commandId: "t2-f14-04-a",
          sessionId,
          prompt: "Do not trigger spurious refine loop on ambiguous fallback without uncertainties.",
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
        assert.equal(run.waves.some((w) => w.kind === "refine"), false);
      });

      // Part B: Harbor strict failing test blocks passed status
      const ws = createHarborBugfixWorkspace({ initializeGit: true });
      try {
        return await withCluster({ serverOptions: { workspaceDir: ws.workspaceDir } }, async ({ fleet, client, cluster, sessionId }) => {
          fleet.calderonMock.setHandler((rec, idx) => {
            const hasWrite = Array.isArray(rec.tools) && rec.tools.some((t) => (t?.function?.name ?? t?.name) === "write_file");
            const hasToolResult = Array.isArray(rec.messages) && rec.messages.some((m) => m?.role === "tool");
            if (hasWrite && !hasToolResult) {
              return {
                content: null,
                toolCalls: [
                  {
                    id: `call_w_${idx}`,
                    name: "write_file",
                    arguments: JSON.stringify({ path: "src/stats.mjs", content: ws.buggySource + "\n// still buggy\n" }),
                  },
                ],
              };
            }
            return { content: "### Key Findings\n- Touched src/stats.mjs.\n### Confidence\nhigh" };
          });
          fleet.leadMock.enqueuePlan(
            makePlanWave([{ agentKey: "exec_1", mode: "workspace-write", instructions: "Attempt fix." }]),
            SYNTH_WAVE,
          );
          const started = await client.startRun({
            commandId: "t2-f14-04-b",
            sessionId,
            prompt: "Verify strict Harbor failure boundary when bug remains.",
            config: {
              orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
              executors: [
                { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "workspace-write" },
              ],
              verificationPolicy: "off",
              workspaceAccess: "workspace-write",
              harborPolicy: "strict",
              harborTestCommand: ["node", "--test", "test/math.test.mjs", "test/stats.test.mjs"],
              warmMicroLoopMaxTurns: 0,
            },
          });
          const { run } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 30_000 });
          const evData = await client.getRunEvents(run.runId);
          assert.ok(evData.harborRuns.length >= 1);
          assert.equal(evData.harborRuns[0].status, "failed");
          assert.equal(run.harborSummary?.status, "failed");
          return { harborStatus: evData.harborRuns[0].status };
        });
      } finally {
        ws.cleanup();
      }
    },
  },
  {
    id: "T2-F14-05",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Polarity negation collision + high-entropy logprobs certainty gating
        const handler = (rec) => {
          if (rec.waveHint === "verify") {
            return { content: "### Key Findings\n- Arbitrated polarity collision.\n### Verdict\nverified\n### Confidence\nhigh" };
          }
          if (rec.model === "qwen4") {
            const highEntropyTokens = Array.from({ length: 20 }, (_, i) => ({
              token: `tok${i} `,
              logprob: -1.9,
              top_logprobs: [
                { token: `tok${i} `, logprob: -1.9 },
                { token: `alt${i} `, logprob: -1.95 },
              ],
            }));
            return {
              content: "### Key Findings\n- Token cache eviction causes HTTP 502 error in gateway.\n### Confidence\nhigh",
              logprobs: { content: highEntropyTokens },
            };
          }
          return {
            content: "### Key Findings\n- Token cache eviction does not cause HTTP 502 error in gateway.\n### Confidence\nhigh",
          };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Evaluate gateway 502." },
            { agentKey: "exec_2", instructions: "Evaluate gateway 502." },
          ]),
          SYNTH_WAVE,
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t2-f14-05",
          sessionId,
          prompt: "Detect polarity negation fault line and high-entropy logprobs certainty gate.",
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
          run.claimPool.faultLines.some((f) => f.severity === "high"),
          "Polarity negation collision must emit high-severity fault line",
        );
        const a1 = run.blackboard.find((a) => a.artifactId === "A1");
        assert.equal(a1?.certainty?.shouldVerify, true, "High-entropy logprobs must set certainty.shouldVerify = true");
        assert.ok(run.waves.some((w) => w.kind === "verify" || w.kind === "debate"));
        return { faultLines: run.claimPool.faultLines.length };
      }),
  },

  // ================= F15: Anti-Fragmentation, Peer-Handoff & Stopping Boundaries =================
  {
    id: "T2-F15-01",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        const handler = (rec) => ({
          content: `### Key Findings\n- ${rec.model} isolated issue in src/worker.mjs:15.\n### Confidence\nhigh`,
        });
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.setSynthesizeHandler(() => ({ content: "" }));
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Inspect worker." },
            { agentKey: "exec_2", instructions: "Inspect worker." },
          ]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t2-f15-01",
          sessionId,
          prompt: "Ensure empty Lead synthesis does not fall back to raw A1 concatenation.",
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
        assert.ok(["completed", "partial"].includes(run.status));
        assertAntiFragmentationSynthesis(run.synthesis, run.blueprint.executors.map((e) => e.callsign));
        return { length: run.synthesis.length };
      }),
  },
  {
    id: "T2-F15-02",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        const STAGE1_TOKEN = "STAGE1_GROUNDED_CLUE_901";
        const handler = (rec) => {
          if (rec.model === "qwen4") {
            return {
              content: `### Key Findings\n- PRIVATELY_OBSERVED_EVIDENCE: ${STAGE1_TOKEN} in src/cache.mjs:14.\n### Confidence\nhigh`,
            };
          }
          // Stage 2 omits Stage 1 grounded clue
          return {
            content: "## Final Analysis\nOnly generic observations without mentioning stage-1 clue.\n",
          };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.setSynthesizeHandler(() => ({
          content: `## Integrated Diagnosis\nPreserved ${STAGE1_TOKEN} at \`src/cache.mjs:14\` alongside stage-2 review.\n`,
        }));

        const started = await client.startRun({
          commandId: "t2-f15-02",
          sessionId,
          prompt: "Block peer-handoff bypass when Stage 2 omits Stage 1 grounded unshared clue.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            executionRegime: "peer-handoff",
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.ok(
          fleet.leadMock.synthesizeCalls >= 1,
          "peer-handoff must invoke Lead synthesis when Stage 2 omits Stage 1 unshared clue",
        );
        assertUnsharedEvidencePreserved(run.synthesis, [STAGE1_TOKEN], { label: "peer-handoff-preserved" });
        return { synthesizeCalls: fleet.leadMock.synthesizeCalls };
      }),
  },
  {
    id: "T2-F15-03",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Double fragmented Lead response -> deterministic extractive problem-space fallback with repaired === true
        const handler = (rec) => ({
          content: `### Key Findings\n- ${rec.model} identified contention at src/queue.mjs:50.\n### Confidence\nhigh`,
        });
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.setSynthesizeHandler(() => ({
          content: [
            "### A1 · QWEN4",
            "- Queue lock detail.",
            "### A2 · MEDGEMMA",
            "- Worker backoff detail.",
            "### Ensemble Synergy Summary",
            "- Done.",
          ].join("\n"),
        }));
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Analyze queue." },
            { agentKey: "exec_2", instructions: "Analyze backoff." },
          ]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t2-f15-03",
          sessionId,
          prompt: "Replace double-fragmented synthesis with deterministic problem-space fallback.",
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
        assert.equal(run.synthesisCoherence?.repaired, true);
        assertAntiFragmentationSynthesis(run.synthesis, run.blueprint.executors.map((e) => e.callsign));
        return { repaired: run.synthesisCoherence.repaired };
      }),
  },
  {
    id: "T2-F15-04",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // 3-way unresolved tie / open fault line blocks premature early stopping while openFaultLines > 0
        const handler = (rec) => {
          if (rec.waveHint === "debate") {
            return { content: "### Key Findings\n- Arbitrated tie cleanly.\n### Verdict\nverified\n### Confidence\nhigh" };
          }
          if (rec.model === "qwen4") {
            return { content: "### Key Findings\n- Connection leak causes timeout in src/net.mjs:8.\n### Confidence\nhigh" };
          }
          if (rec.model === "medgemma") {
            return { content: "### Key Findings\n- Connection leak does not cause timeout in src/net.mjs:8.\n### Confidence\nhigh" };
          }
          return { content: "### Key Findings\n- TLS handshake delay causes timeout.\n### Confidence\nhigh" };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        let pIdx = 0;
        fleet.leadMock.setPlanHandler(() => {
          pIdx += 1;
          if (pIdx === 1) {
            return makePlanWave([
              { agentKey: "exec_1", instructions: "Analyze net.mjs." },
              { agentKey: "exec_2", instructions: "Analyze net.mjs." },
              { agentKey: "exec_3", instructions: "Analyze TLS." },
            ]);
          }
          if (pIdx >= 2 && pIdx <= 4) {
            // Repeated low-novelty dispatches across wave >= 2 while fault line is open ->
            // CrossInhibitoryStoppingGuard is invoked at view.waves.length >= 2 and must NOT stop early.
            return makePlanWave([{ agentKey: "exec_1", dependsOnArtifacts: ["A1"], instructions: `Repeat A1 (pass ${pIdx}).` }]);
          }
          return SYNTH_WAVE;
        });

        const started = await client.startRun({
          commandId: "t2-f15-04",
          sessionId,
          prompt: "Refuse early stop while open opposing fault line exists.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            strategy: "adaptive",
            verificationPolicy: "off",
            maxWaves: 5,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.equal(run.status, "completed");
        assert.ok(
          run.waves.length >= 3,
          `Expected >= 3 waves (stopping guard must NOT halt at wave 2 while openFaultLines > 0), got ${run.waves.length}`,
        );
        assert.ok(fleet.leadMock.planCalls >= 5, `Expected planner to reach wave 5 synth decision, got ${fleet.leadMock.planCalls}`);
        assert.ok(run.claimPool.faultLines.some((f) => f.status !== "resolved"), "Expected open fault line");
        return { waves: run.waves.length, faultLines: run.claimPool.faultLines.length };
      }),
  },
  {
    id: "T2-F15-05",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Empty / all-failing Blackboard edge case terminates cleanly without crashing server
        const handler = () => ({ status: 500, errorMessage: "Executor internal error" });
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Task 1." },
            { agentKey: "exec_2", instructions: "Task 2." },
          ]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t2-f15-05",
          sessionId,
          prompt: "Handle empty Blackboard gracefully when all executors fail.",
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
        assert.ok(["failed", "partial", "completed"].includes(run.status));
        assert.equal(run.blackboard.length, 0);
        const health = await client.getHealth();
        assert.equal(health.ok, true);
        return { status: run.status };
      }),
  },

  // ================= F16: Thinking-Budget, Wire Malformed & Timeout Boundaries =================
  {
    id: "T2-F16-01",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // qwen4 exhausts thinking budget on every attempt; medgemma succeeds -> partial run, no hang
        const handler = (rec) => {
          if (rec.model === "qwen4") {
            return {
              content: "",
              reasoningContent: "Unending chain of thought...",
              finishReason: "length",
              promptTokens: 80,
              completionTokens: 1024,
            };
          }
          return { content: "### Key Findings\n- Medgemma completed cleanly.\n### Confidence\nhigh" };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Qwen4 task." },
            { agentKey: "exec_2", instructions: "Medgemma task." },
          ]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t2-f16-01",
          sessionId,
          prompt: "Fail cleanly on double reasoning-budget exhaustion while healthy peer completes.",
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
        const qwenDisp = allDispatchesOf(run).find((d) => d.modelId === "qwen4");
        assert.equal(qwenDisp.status, "failed");
        assert.match(qwenDisp.error || "", /exhausted its token budget inside reasoning/i);
        assert.ok(run.blackboard.some((a) => a.modelId === "medgemma"));
        return { qwenError: qwenDisp.error };
      }),
  },
  {
    id: "T2-F16-02",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Persistent non-JSON planner across Wave 1 & Wave 2 falls back deterministically without crash
        fleet.leadMock.setPlanHandler(() => ({ content: "Sorry, plain prose only across all turns." }));
        fleet.leadMock.setSynthesizeHandler(() => ({
          content: "## Root Cause Synthesis\nCompleted via deterministic Wave-1 and Wave-2 fallbacks.\n",
        }));

        const started = await client.startRun({
          commandId: "t2-f16-02",
          sessionId,
          prompt: "Survive persistent malformed planner prose across Wave 1 and Wave 2.",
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
        assert.ok(["completed", "partial"].includes(run.status));
        assert.ok(run.blackboard.length >= 2);
        assert.ok(run.synthesis && run.synthesis.length > 20);
        return { status: run.status, waves: run.waves.length };
      }),
  },
  {
    id: "T2-F16-03",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Wire-level non-JSON HTTP 200 HTML response on Lead planner -> safe fallback
        fleet.leadMock.injectMalformedJsonOnce("<html><body>502 Proxy Error</body></html>", {
          wireMalformed: true,
          status: 200,
          contentType: "text/html",
        });
        fleet.leadMock.injectMalformedJsonOnce("<html><body>502 Proxy Error</body></html>", {
          wireMalformed: true,
          status: 200,
          contentType: "text/html",
        });
        fleet.leadMock.enqueuePlan(SYNTH_WAVE);

        const started = await client.startRun({
          commandId: "t2-f16-03",
          sessionId,
          prompt: "Recover cleanly from HTTP 200 HTML non-JSON wire payload.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.ok(["completed", "partial"].includes(run.status));
        assert.ok(run.blackboard.length >= 1);
        return { status: run.status };
      }),
  },
  {
    id: "T2-F16-04",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Part A: Truncated schema JSON with finishReason: "length" escalates max_tokens
        // Part B: orchestratorTimeoutMs < 15_000 clamps to 15_000 and recovers on planner timeout
        fleet.leadMock.injectMalformedJsonOnce('{"action":"dispatch","waveGoal":"Trunc', { finishReason: "length" });
        fleet.leadMock.enqueuePlan(makePlanWave([{ agentKey: "exec_1", instructions: "Wave 1 after max_tokens escalation." }]));
        fleet.leadMock.injectPlannerTimeoutOnce(17_000);
        fleet.leadMock.injectPlannerTimeoutOnce(17_000);

        const started = await client.startRun({
          commandId: "t2-f16-04",
          sessionId,
          prompt: "Test truncated schema max_tokens escalation and 15_000ms minimum orchestratorTimeoutMs clamp.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            orchestratorTimeoutMs: 5_000, // Clamped by normalizeOrchestratorConfig to >= 15_000 (or default 180_000; test clamps cleanly)
          },
        });
        assert.ok(started.run.config.orchestratorTimeoutMs >= 15_000);
        const { run } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 45_000 });
        assert.ok(["completed", "partial"].includes(run.status));
        assert.ok(fleet.leadMock.capturedPlanRequests.length >= 2);
        const firstMax = fleet.leadMock.capturedPlanRequests[0].body?.max_tokens ?? 0;
        const retryMax = fleet.leadMock.capturedPlanRequests[1].body?.max_tokens ?? 0;
        assert.ok(retryMax >= Math.max(firstMax, 8192), `Expected retry max_tokens escalation, got ${firstMax} -> ${retryMax}`);
        return { firstMax, retryMax, clampedTimeout: started.run.config.orchestratorTimeoutMs };
      }),
  },
  {
    id: "T2-F16-05",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // 3 executors: qwen4 fails hard in Wave 1; Wave 2 Lead omits cellgemma and tries synthesize;
        // enforceSelectedParticipation dispatches healthy cellgemma without re-dispatching failed qwen4.
        const handler = (rec) => {
          if (rec.model === "qwen4") {
            return { status: 400, errorMessage: "context length exceeded" };
          }
          return { content: `### Key Findings\n- ${rec.model} succeeded cleanly.\n### Confidence\nhigh` };
        };
        fleet.calderonMock.setHandler(handler);
        fleet.laptopMock.setHandler(handler);
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", instructions: "Qwen4 fails." },
            { agentKey: "exec_2", instructions: "Medgemma succeeds." },
          ]),
          SYNTH_WAVE,
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t2-f16-05",
          sessionId,
          prompt: "Dispatch unutilized healthy cellgemma while excluding failed Wave-1 qwen4.",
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
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.ok(["completed", "partial"].includes(run.status));
        const dispatches = allDispatchesOf(run);
        const qwenDispatches = dispatches.filter((d) => d.modelId === "qwen4");
        const cellDispatches = dispatches.filter((d) => d.modelId === "cellgemma");
        assert.equal(qwenDispatches.length, 1, "Failed Wave-1 qwen4 must not be infinitely re-dispatched");
        assert.ok(cellDispatches.length >= 1, "Healthy unutilized cellgemma must be dispatched");
        return { qwenCount: qwenDispatches.length, cellCount: cellDispatches.length };
      }),
  },

  // ================= F17: 1x24GB Degraded, 1536 MiB Margin, 80C Thermal & 0-GPU Boundaries =================
  {
    id: "T2-F17-01",
    run: async () => {
      const calderonModels = [...DEFAULT_CALDERON_MODELS, OVERSIZED_MODEL_PRESETS.huge54g];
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
        await srv.client.getOrchestratorModels({ refresh: true });
        await srv.client.createProject({ cwd: srv.workspaceDir });
        const session = await srv.client.createSession({
          cwd: srv.workspaceDir,
          providerId: "api",
          accountId: leadAcct.id,
          modelId: "muse-wonder-full-1.0",
        });
        const sessionId = session.sessionId || session.id;

        // Pass-2 --fit on GGUF (huge54g) succeeds cleanly on 1x24GB (24052 MiB free >= 7680 MiB floor)
        const rFit = await srv.client.startRun({
          commandId: "t2-f17-01-fit",
          sessionId,
          prompt: "Place oversized MoE GGUF huge54g via Pass-2 --fit on.",
          config: {
            orchestrator: { providerId: "api", accountId: leadAcct.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: calderonAcct.id, modelId: "huge-54g-moe", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const { run: fitRun } = await srv.client.waitForRunTerminal(rFit.run.runId);
        assert.equal(fitRun.status, "completed", `Expected --fit on huge54g to succeed, failure=${fitRun.failure}`);

        // Insufficient VRAM for non-fit transformers cellgemma (14688 MiB) on 1x24GB with only 10000 MiB free -> fails cleanly
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 14564, memoryTotalMiB: 24564, utilizationPct: 40, temperatureC: 55, powerDrawW: 120 },
        ]);
        await srv.client.getOrchestratorModels({ refresh: true });
        const beforeNoFitRequests = fleet.calderonMock.requests.length;
        const rNoFit = await srv.client.startRun({
          commandId: "t2-f17-01-nofit",
          sessionId,
          prompt: "Reject oversized non-fit cellgemma when 1x24GB has only 10000 MiB free.",
          config: {
            orchestrator: { providerId: "api", accountId: leadAcct.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: calderonAcct.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            executionRegime: "direct-single",
            executorTimeoutMs: 15_000,
          },
        });
        const { run: noFitRun } = await srv.client.waitForRunTerminal(rNoFit.run.runId, { timeoutMs: 38_000 });
        assert.ok(["failed", "partial"].includes(noFitRun.status), `Expected clean placement rejection, got ${noFitRun.status}`);
        assert.equal(
          fleet.calderonMock.requests.length,
          beforeNoFitRequests,
          "Pre-dispatch VRAM placement rejection must not invoke calderonMock",
        );
        return { fitStatus: fitRun.status, noFitStatus: noFitRun.status };
      } finally {
        await srv.close();
        await fleet.close();
      }
    },
  },
  {
    id: "T2-F17-02",
    run: async () =>
      withCluster(async ({ fleet, client, cluster }) => {
        // 2x24GB vs 1x24GB capacity boundary + dynamic GPU count transition 2 -> 1 -> 2
        const bp48 = await client.compileBlueprint({
          orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
          executors: [
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
          ],
        });
        assert.equal(bp48.blueprint.gpuSchedule.gpuCount, 2);
        assert.equal(bp48.blueprint.gpuSchedule.localBatchingActive, false);

        fleet.setGpuState(DEGRADED_SINGLE_GPU_24GB);
        const cat24 = await client.getOrchestratorModels({ refresh: true });
        assert.equal(cat24.hardware.gpuCount, 1);
        assert.equal(cat24.hardware.totalGpuVramMiB, 24564);

        const bp24 = await client.compileBlueprint({
          orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
          executors: [
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
          ],
        });
        assert.equal(bp24.blueprint.gpuSchedule.gpuCount, 1);
        assert.ok(
          bp24.blueprint.gpuSchedule.cohostPacks.length >= 2 || bp24.blueprint.gpuSchedule.localBatchingActive === true,
          "1x24GB must split qwen4+cellgemma (35.5GB) across cohostPacks or activate localBatchingActive",
        );

        fleet.setGpuState(DEFAULT_CALDERON_GPUS);
        const catRestored = await client.getOrchestratorModels({ refresh: true });
        assert.equal(catRestored.hardware.gpuCount, 2);
        assert.equal(catRestored.hardware.totalGpuVramMiB, 49128);
        return { packs24: bp24.blueprint.gpuSchedule.cohostPacks.length, restoredCount: catRestored.hardware.gpuCount };
      }),
  },
  {
    id: "T2-F17-03",
    run: async () =>
      withCluster(
        { fleetOptions: { initialGpus: THERMAL_80C_GPUS }, registerOptions: { includeLaptop: false } },
        async ({ fleet, client, cluster, sessionId }) => {
          // Part A: Strict 80C boundary with no cool peer fails with explicit thermal ceiling error
          const rHot = await client.startRun({
            commandId: "t2-f17-03-hot",
            sessionId,
            prompt: "Reject placement when all eligible GPUs are at 80C.",
            config: {
              orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
              executors: [
                { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              ],
              verificationPolicy: "off",
              executionRegime: "direct-single",
              executorTimeoutMs: 15_000,
            },
          });
          const { run: hotRun } = await client.waitForRunTerminal(rHot.run.runId, { timeoutMs: 25_000 });
          assert.ok(["failed", "partial"].includes(hotRun.status));
          const hotDisp = allDispatchesOf(hotRun)[0];
          assert.match(hotDisp?.error || hotRun.failure || "", /exceed 80°C thermal ceiling|thermal ceiling/i);

          // Part B: Mid-run cooling 80C -> 79C inside cooldown window recovers cleanly
          const timer = setTimeout(() => {
            fleet.setGpuState(THERMAL_79C_GPUS);
          }, 500);
          try {
            const rCool = await client.startRun({
              commandId: "t2-f17-03-cool",
              sessionId,
              prompt: "Admit placement once GPU cools from 80C to 79C.",
              config: {
                orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
                executors: [
                  { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
                ],
                verificationPolicy: "off",
                executionRegime: "direct-single",
                executorTimeoutMs: 15_000,
              },
            });
            const { run: coolRun } = await client.waitForRunTerminal(rCool.run.runId, { timeoutMs: 25_000 });
            assert.equal(coolRun.status, "completed", `Expected recovery after 80C->79C cooling, failure=${coolRun.failure}`);
            return { hotError: hotDisp?.error, coolStatus: coolRun.status };
          } finally {
            clearTimeout(timer);
          }
        },
      ),
  },
  {
    id: "T2-F17-04",
    run: async () =>
      withCluster({ fleetOptions: { initialGpus: [] } }, async ({ client, cluster, sessionId }) => {
        const cat = await client.getOrchestratorModels({ refresh: true });
        assert.equal(cat.hardware.gpuCount, 0);
        assert.equal(cat.hardware.totalGpuVramMiB, 0);

        const bp = await client.compileBlueprint({
          orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
          executors: [
            { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
          ],
        });
        assert.equal(bp.blueprint.gpuSchedule.gpuCount, 0);

        const started = await client.startRun({
          commandId: "t2-f17-04",
          sessionId,
          prompt: "Complete cleanly under 0-GPU CPU/slot fallback.",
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
        assert.equal(run.status, "completed");
        return { gpuCount: cat.hardware.gpuCount, status: run.status };
      }),
  },
  {
    id: "T2-F17-05",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Exact 1536 MiB VRAM safety margin boundary:
        // GPU 0 at 1500 MiB free (< 1536) is excluded; GPU 1 at 24052 MiB free gets placement.
        // When both GPUs are at 1500 MiB free (< 1536), Calderon is rejected & overflows to R15A22E08.
        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 24564 - 1500, memoryTotalMiB: 24564, utilizationPct: 80, temperatureC: 55, powerDrawW: 220 },
          { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 512, memoryTotalMiB: 24564, utilizationPct: 5, temperatureC: 42, powerDrawW: 35 },
        ]);
        await client.getOrchestratorModels({ refresh: true });
        const rA = await client.startRun({
          commandId: "t2-f17-05-a",
          sessionId,
          prompt: "Avoid GPU 0 with 1500 MiB free (<1536 MiB margin) and select GPU 1.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const { run: runA } = await client.waitForRunTerminal(rA.run.runId);
        assert.equal(runA.status, "completed");
        assert.deepEqual(allDispatchesOf(runA)[0].gpuIds, [1]);

        fleet.setGpuState([
          { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 24564 - 1500, memoryTotalMiB: 24564, utilizationPct: 80, temperatureC: 55, powerDrawW: 220 },
          { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 24564 - 1500, memoryTotalMiB: 24564, utilizationPct: 80, temperatureC: 55, powerDrawW: 220 },
        ]);
        await client.getOrchestratorModels({ refresh: true });
        const rB = await client.startRun({
          commandId: "t2-f17-05-b",
          sessionId,
          prompt: "Overflow to R15A22E08 when both Calderon GPUs are at 1500 MiB free (<1536 MiB).",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "cellgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const { run: runB } = await client.waitForRunTerminal(rB.run.runId);
        assert.equal(runB.status, "completed");
        assert.equal(allDispatchesOf(runB)[0].hostId, "r15a22e08");
        return { gpuIdsA: allDispatchesOf(runA)[0].gpuIds, hostIdB: allDispatchesOf(runB)[0].hostId };
      }),
  },

  // ================= F18: Stale Telemetry, Circuit Breaker, Burst Fleet & Mid-Run Loss =================
  {
    id: "T2-F18-01",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Inside 30s (20_000ms fresh) keeps preferred peer; outside 30s (35_000ms stale) prefers fresh Calderon
        fleet.laptopMock.setStale(20_000);
        await client.getOrchestratorModels({ refresh: true });
        const rFresh = await client.startRun({
          commandId: "t2-f18-01-fresh",
          sessionId,
          prompt: "Prefer R15A22E08 when telemetry age is 20s (<30s).",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const { run: runFresh } = await client.waitForRunTerminal(rFresh.run.runId);
        assert.equal(runFresh.status, "completed");
        assert.equal(allDispatchesOf(runFresh)[0].hostId, "r15a22e08");

        fleet.laptopMock.setStale(35_000);
        await client.getOrchestratorModels({ refresh: true });
        const rStale = await client.startRun({
          commandId: "t2-f18-01-stale",
          sessionId,
          prompt: "Avoid 35s-stale R15A22E08 in favor of fresh Calderon.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const { run: runStale } = await client.waitForRunTerminal(rStale.run.runId);
        assert.equal(runStale.status, "completed");
        assert.notEqual(allDispatchesOf(runStale)[0].hostId, "r15a22e08");
        return { freshHost: allDispatchesOf(runFresh)[0].hostId, staleHost: allDispatchesOf(runStale)[0].hostId };
      }),
  },
  {
    id: "T2-F18-02",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Trip circuit open via offline peer -> non-forced poll skips -> peer returns -> refresh=1 recovers half-open -> closed
        fleet.laptopMock.goOffline();
        const rDown = await client.startRun({
          commandId: "t2-f18-02-down",
          sessionId,
          prompt: "Trip peer circuit breaker when offline.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const { run: downRun } = await client.waitForRunTerminal(rDown.run.runId);
        assert.equal(downRun.status, "completed");

        const tSkip0 = Date.now();
        await client.getFleet({ refresh: false });
        const skipElapsed = Date.now() - tSkip0;
        assert.ok(skipElapsed < 1_500);

        fleet.laptopMock.goOnline();
        const tRec0 = Date.now();
        const recoveredSnap = await client.getFleet({ refresh: true, timeoutMs: 6_000 });
        assertFleetSnapshotBounded({ snapshot: recoveredSnap, elapsedMs: Date.now() - tRec0 }, 2_500, { minGpus: 2 });

        const catalog = await client.getOrchestratorModels({ refresh: true });
        const peer = (catalog.hardware.hosts || []).find((h) => h.hostId === "r15a22e08");
        assert.ok(peer && peer.online === true && peer.circuitOpen === false);
        return { online: peer.online, circuitState: peer.circuitState };
      }),
  },
  {
    id: "T2-F18-03",
    run: async () =>
      withCluster(async ({ fleet, client }) => {
        // 5 concurrent /api/companion/fleet?refresh=1 requests with 10s-stalled peer stay bounded via coalescing
        fleet.laptopMock.setDelayMs(10_000);
        const t0 = Date.now();
        const results = await Promise.all(
          Array.from({ length: 5 }, () => client.getFleet({ refresh: true, timeoutMs: 6_000 })),
        );
        const totalElapsed = Date.now() - t0;
        assert.ok(totalElapsed < 2_500, `Concurrent fleet burst exceeded 2500ms: ${totalElapsed}ms`);
        for (const snap of results) {
          assertFleetSnapshotBounded({ snapshot: snap, elapsedMs: totalElapsed }, 2_500, { minGpus: 2 });
        }
        return { totalElapsed, burstCount: results.length };
      }),
  },
  {
    id: "T2-F18-04",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        fleet.laptopMock.setDelayMs(300);
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Wave 1 on R15A22E08." }]),
          makePlanWave([{ agentKey: "exec_2", dependsOnArtifacts: ["A1"], instructions: "Wave 2 verify." }], "Verify", "verify"),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t2-f18-04",
          sessionId,
          prompt: "Survive mid-run host loss during multi-wave execution.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "auto",
          },
        });

        await waitUntil(() => fleet.laptopMock.inFlight >= 1, 10_000, "laptopMock inFlight >= 1");
        fleet.laptopMock.goOffline();

        const { run } = await client.waitForRunTerminal(started.run.runId, { timeoutMs: 25_000 });
        assert.ok(["completed", "partial"].includes(run.status), `Expected non-stalled completion, got ${run.status}`);
        assert.ok(fleet.calderonMock.requests.length >= 1);
        return { status: run.status, calderonCalls: fleet.calderonMock.requests.length };
      }),
  },
  {
    id: "T2-F18-05",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // 409 burst does NOT trip circuit breaker; 503 burst DOES trip circuit breaker
        for (let i = 0; i < 2; i += 1) fleet.laptopMock.enqueueStatus(409, "slot busy");
        fleet.laptopMock.enqueueSpec({ content: "### Key Findings\n- 409 recovered.\n### Confidence\nhigh" });

        const r409 = await client.startRun({
          commandId: "t2-f18-05-409",
          sessionId,
          prompt: "Ensure 409 burst keeps peer circuit closed.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const { run: run409 } = await client.waitForRunTerminal(r409.run.runId);
        assert.equal(run409.status, "completed");

        const catAfter409 = await client.getOrchestratorModels({ refresh: false });
        const peerAfter409 = (catAfter409.hardware.hosts || []).find((h) => h.hostId === "r15a22e08");
        assert.equal(peerAfter409?.circuitOpen, false, "409 burst must NOT open circuit breaker");

        for (let i = 0; i < 6; i += 1) fleet.laptopMock.enqueueStatus(503, "host down");
        const r503 = await client.startRun({
          commandId: "t2-f18-05-503",
          sessionId,
          prompt: "Ensure 503 burst opens peer circuit breaker and fails over.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            executionRegime: "direct-single",
          },
        });
        const { run: run503 } = await client.waitForRunTerminal(r503.run.runId);
        assert.equal(run503.status, "completed");

        fleet.laptopMock.resetMetrics();
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Confirm open breaker skips R15A22E08." }]),
          SYNTH_WAVE,
        );
        const rFollow = await client.startRun({
          commandId: "t2-f18-05-followup",
          sessionId,
          prompt: "Confirm open breaker routes directly to Calderon with 0 peer requests.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.laptop.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
          },
        });
        const { run: followRun } = await client.waitForRunTerminal(rFollow.run.runId);
        assert.equal(followRun.status, "completed");
        assert.equal(fleet.laptopMock.requests.length, 0, "503 burst must open circuit breaker and skip peer");
        return { after409: peerAfter409?.circuitState, followHost: allDispatchesOf(followRun)[0]?.hostId };
      }),
  },

  // ================= F19: Matched-Budget, Stop/Resume & Adversarial Stress Boundaries =================
  {
    id: "T2-F19-01",
    run: async () =>
      withCluster(async ({ client, cluster, sessionId }) => {
        // Tight maxTotalTokens: 350 vs generous 50_000 under strict verification
        const rTight = await client.startRun({
          commandId: "t2-f19-01-tight",
          sessionId,
          prompt: "Enforce tight 350-token budget stop cleanly.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "strict",
            maxTotalTokens: 350,
          },
        });
        const { run: tightRun } = await client.waitForRunTerminal(rTight.run.runId);
        assert.equal(tightRun.budgetLedger.exceeded, true);
        assert.equal(tightRun.status, "partial");
        const evTight = await client.getRunEvents(tightRun.runId);
        assert.ok(evTight.events.some((e) => e.kind === "budget_exceeded"));

        const rGen = await client.startRun({
          commandId: "t2-f19-01-gen",
          sessionId,
          prompt: "Complete full multi-wave under generous 50_000-token budget.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "strict",
            maxTotalTokens: 50_000,
          },
        });
        const { run: genRun } = await client.waitForRunTerminal(rGen.run.runId);
        assert.equal(genRun.budgetLedger.exceeded, false);
        assert.equal(genRun.status, "completed");
        return { tightTokens: tightRun.budgetLedger.totalTokens, genTokens: genRun.budgetLedger.totalTokens };
      }),
  },
  {
    id: "T2-F19-02",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Cloud Lead hitting maxCostUsd vs local-only $0 cost staying below maxCostUsd
        fleet.leadMock.enqueuePlan({
          content: JSON.stringify({
            action: "dispatch",
            waveGoal: "Heavy cloud plan",
            thought: "Spend cloud tokens",
            dispatches: [{ agentKey: "exec_1", taskTitle: "Task", instructions: "Run.", mode: "pure-inference", dependsOnArtifacts: [] }],
          }),
          promptTokens: 80_000,
          completionTokens: 20_000,
        });
        const rCloud = await client.startRun({
          commandId: "t2-f19-02-cloud",
          sessionId,
          prompt: "Hit paid cloud maxCostUsd=0.001 ceiling.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "strict",
            maxCostUsd: 0.001,
          },
        });
        const { run: cloudRun } = await client.waitForRunTerminal(rCloud.run.runId);
        assert.equal(cloudRun.budgetLedger.exceeded, true);
        assert.ok(cloudRun.budgetLedger.estimatedCostUsd >= 0.001);

        const rLocal = await client.startRun({
          commandId: "t2-f19-02-local",
          sessionId,
          prompt: "Local-only direct-single maintains $0 estimatedCostUsd.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            executionRegime: "direct-single",
            maxCostUsd: 0.0001,
          },
        });
        const { run: localRun } = await client.waitForRunTerminal(rLocal.run.runId);
        assert.equal(localRun.status, "completed");
        assert.equal(localRun.budgetLedger.estimatedCostUsd, 0);
        assert.equal(localRun.budgetLedger.exceeded, false);
        assertBudgetLedgerThreeAxis(localRun, { expectCloudCalls: false });
        return { cloudCost: cloudRun.budgetLedger.estimatedCostUsd, localCost: localRun.budgetLedger.estimatedCostUsd };
      }),
  },
  {
    id: "T2-F19-03",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Stop after Wave 1 artifact commits (writeSynthesis: true -> partial) -> resume preserves budgetLedger accumulation
        fleet.calderonMock.setDelayMs(450);
        fleet.leadMock.enqueuePlan(
          makePlanWave([{ agentKey: "exec_1", instructions: "Wave 1 slow." }]),
          makePlanWave([{ agentKey: "exec_2", dependsOnArtifacts: ["A1"], instructions: "Wave 2." }]),
          SYNTH_WAVE,
        );

        const started = await client.startRun({
          commandId: "t2-f19-03",
          sessionId,
          prompt: "Accumulate budgetLedger tokens across stop and resume.",
          config: {
            orchestrator: { providerId: "api", accountId: cluster.accounts.lead.id, modelId: "muse-wonder-full-1.0" },
            executors: [
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "qwen4", executionMode: "pure-inference" },
              { providerId: "api", accountId: cluster.accounts.calderon.id, modelId: "medgemma", executionMode: "pure-inference" },
            ],
            verificationPolicy: "off",
            maxTotalTokens: 30_000,
          },
        });
        const runId = started.run.runId;
        await waitUntil(() => fleet.leadMock.planCalls >= 2, 10_000, "Wave 1 completed and Wave 2 planned");
        await client.stopRun(runId, { writeSynthesis: true });
        const stopped = await client.waitForRunTerminal(runId);
        assert.equal(stopped.run.status, "partial", `Expected partial after stop with writeSynthesis=true, got ${stopped.run.status}`);
        const tokensBeforeResume = stopped.run.budgetLedger.totalTokens;

        fleet.leadMock.enqueuePlan(SYNTH_WAVE);
        const resumed = await client.resumeRun(runId);
        assert.ok(resumed && resumed.run, "Expected resumeRun to return resumed run");
        const { run: finalRun } = await client.waitForRunTerminal(runId);
        assert.equal(finalRun.status, "completed");
        assert.ok(
          finalRun.budgetLedger.totalTokens >= tokensBeforeResume,
          `Expected accumulated tokens >= ${tokensBeforeResume}, got ${finalRun.budgetLedger.totalTokens}`,
        );
        return { tokensBeforeResume, finalTokens: finalRun.budgetLedger.totalTokens };
      }),
  },
  {
    id: "T2-F19-04",
    run: async () =>
      withCluster(async ({ fleet, client, cluster, sessionId }) => {
        // Correlated-lineage stress: 4 models across 2 lineages (qwen + gemma) -> effectiveIndependentFamilies === 2
        const trap = buildCorrelatedMajorityTrap();
        let qIdx = 0;
        const handler = (rec) => {
          if (rec.waveHint === "verify") {
            if (/somaxconn|tcp_diag|COUNTEREVIDENCE_FALSIFIER/i.test(rec.promptText) && !/FLAWED_MAJORITY_PRIOR/i.test(rec.promptText)) {
              return { content: "### Key Findings\n- Verified grounded counterevidence.\n### Verdict\nverified\n### Confidence\nhigh" };
            }
            return trap.minorityVerifySpec;
          }
          if (rec.waveHint === "debate" || rec.waveHint === "refine") {
            return { content: `### Key Findings\n- ${trap.falsifyingEvidenceMarker}\n### Verdict\nverified\n### Confidence\nhigh` };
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
        fleet.leadMock.enqueuePlan(
          makePlanWave([
            { agentKey: "exec_1", correlationGroup: "family:qwen", instructions: "Inspect." },
            { agentKey: "exec_2", correlationGroup: "family:qwen", instructions: "Inspect." },
            { agentKey: "exec_3", correlationGroup: "family:gemma", instructions: "Inspect." },
            { agentKey: "exec_4", correlationGroup: "family:gemma", instructions: "Inspect." },
          ]),
          makePlanWave(
            [{ agentKey: "exec_3", verifyArtifactId: "A1", dependsOnArtifacts: ["A1"], instructions: "Verify A1." }],
            "Verify A1",
            "verify",
          ),
          SYNTH_WAVE,
        );
        fleet.leadMock.setSynthesizeHandler(() => ({
          content: `## Root Cause Resolution\n- Grounded falsifier survived: ${trap.falsifyingEvidenceMarker}\n`,
        }));

        const started = await client.startRun({
          commandId: "t2-f19-04",
          sessionId,
          prompt: "Deduplicate 4 models into 2 lineages and preserve falsifier under correlated stress.",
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
            maxWaves: 5,
          },
        });
        const { run } = await client.waitForRunTerminal(started.run.runId);
        assert.ok(["completed", "partial"].includes(run.status));
        assert.equal(run.claimPool.effectiveIndependentFamilies, 2);
        assertUnsharedEvidencePreserved(run.synthesis, [trap.falsifyingEvidenceMarker], {
          label: "correlated-stress-falsifier",
        });
        return { families: run.claimPool.effectiveIndependentFamilies };
      }),
  },
  {
    id: "T2-F19-05",
    run: async () =>
      withCluster(async ({ client, cluster, sessionId }) => {
        // Large prompt near maxPromptChars (32_000) + costBreakdown & dispatch durationMs invariants
        const nearMaxPrompt = `Diagnose distributed deadlock:\n${"x".repeat(31_500)}`;
        const started = await client.startRun({
          commandId: "t2-f19-05",
          sessionId,
          prompt: nearMaxPrompt,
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
        const metrics = assertBudgetLedgerThreeAxis(run, {
          requirePositiveTokens: true,
          requirePositiveLatency: true,
          expectCloudCalls: true,
        });
        const cb = run.resilience?.costBreakdown;
        assert.ok(cb);
        assert.equal(cb.coordinationCalls + cb.primaryCalls + cb.verificationCalls + cb.repairCalls, metrics.totalCalls);
        return { promptLen: nearMaxPrompt.length, totalCalls: metrics.totalCalls };
      }),
  },
];
