import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { OrchestratorRunView } from "@ancilla/daemon";
import { FakeConnection, rawRequest, send, start } from "./harness.js";

const dirs: string[] = [];
after(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true }).catch(() => undefined);
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeRichRunView(sessionId: string): OrchestratorRunView {
  const now = new Date().toISOString();
  const longTopic = "X".repeat(260);
  const longIssue = "I".repeat(250);
  const longStatement = "H".repeat(300);
  const manyTampered = Array.from({ length: 40 }, (_, i) =>
    i === 0
      ? "/home/secret-user/repo/src/tampered-file.ts"
      : i === 1
        ? "/Users/secret-mac/project/apps/web/index.ts"
        : `src/mod-${i}.ts`,
  );

  return {
    runId: "run_dto_preserve_1",
    sessionId,
    status: "completed",
    phase: "done",
    prompt: "Audit multi-wave coherence and tamper signals",
    wave: 2,
    maxWaves: 4,
    blueprint: {
      version: 1,
      topologyId: "topo_mesh",
      topologyName: "Cross-Family Mesh",
      topologySummary: "Lead + 2 specialists",
      orchestrator: {
        refKey: "gemini::gemini-2.5-pro",
        providerId: "gemini",
        providerDisplayName: "Gemini CLI",
        accountId: null,
        accountLabel: "Default",
        modelId: "gemini-2.5-pro",
        canonicalId: "gemini-2.5-pro",
        displayLabel: "Gemini 2.5 Pro",
        locality: "cloud",
        reasoningEffort: "high",
        profile: {
          family: "gemini",
          tier: "frontier",
          domains: ["code"],
          contextWindowTokens: 1_000_000,
          supportsTools: true,
          isConversational: true,
          supportsReasoning: true,
          supportedReasoningEfforts: ["high"],
          defaultReasoningEffort: "high",
          hasVision: false,
          visualCapabilities: [],
          canOrchestrate: true,
          orchestratorWarning: null,
          estimatedVramMiB: null,
          residentGpus: [],
          isLocalWeight: false,
          isMoe: false,
          strengths: [],
          constraints: [],
          optimalPromptingStyle: "structured",
          defaultRole: "lead",
          defaultExecutionMode: "read-only",
        },
      },
      executors: [
        {
          agentKey: "exec_1",
          callsign: "QWEN4",
          refKey: "api::qwen4",
          providerId: "api",
          providerDisplayName: "Workstation",
          accountId: "local",
          accountLabel: "Workstation",
          modelId: "qwen4",
          canonicalId: "qwen4",
          displayLabel: "Qwen 4",
          locality: "local",
          role: "Builder",
          executionMode: "workspace-write",
          reasoningEffort: null,
          profile: {
            family: "qwen",
            tier: "balanced",
            domains: ["code"],
            contextWindowTokens: 128_000,
            supportsTools: true,
            isConversational: true,
            supportsReasoning: true,
            supportedReasoningEfforts: [],
            defaultReasoningEffort: null,
            hasVision: false,
            visualCapabilities: [],
            canOrchestrate: false,
            orchestratorWarning: null,
            estimatedVramMiB: 12_000,
            residentGpus: [0],
            isLocalWeight: true,
            isMoe: false,
            strengths: [],
            constraints: [],
            optimalPromptingStyle: "direct",
            defaultRole: "specialist",
            defaultExecutionMode: "workspace-write",
          },
          gpuGroupKey: "gpu0",
          canRunInParallelWithLead: true,
          verifierCandidates: ["exec_2"],
        },
      ],
      families: ["gemini", "qwen"],
      distinctFamilyCount: 2,
      synergies: [],
      warnings: [],
      gpuSchedule: {
        totalGpuVramMiB: 24_576,
        gpuCount: 1,
        cohostGroups: [],
        localBatchingActive: false,
        estimatedPeakLocalVramMiB: 12_000,
      },
      capabilities: {
        hasTools: true,
        hasVision: false,
        hasVisualGen: false,
        hasDomainSpecialists: false,
        hasCrossFamilyVerification: true,
        maxContextTokens: 1_000_000,
      },
      compiledSystemBriefing: "INTERNAL_SECRET_BRIEFING_STRING",
    },
    config: {
      orchestrator: { providerId: "gemini", accountId: null, modelId: "gemini-2.5-pro" },
      executors: [{ agentKey: "exec_1", providerId: "api", accountId: "local", modelId: "qwen4" }],
      strategy: "repair-aware",
      verificationPolicy: "strict",
      workspaceAccess: "workspace-write",
      maxWaves: 4,
      maxParallel: 2,
      executorTimeoutMs: 60_000,
      orchestratorTimeoutMs: 60_000,
    },
    waves: [
      {
        wave: 1,
        kind: "dispatch",
        goal: "Primary pass",
        orchestratorThought: "Dispatch builder",
        startedAt: now,
        endedAt: now,
        dispatches: [
          {
            dispatchId: "d1",
            wave: 1,
            agentKey: "exec_1",
            callsign: "QWEN4",
            modelId: "qwen4",
            displayLabel: "Qwen 4",
            providerId: "api",
            accountId: "local",
            role: "Builder",
            mode: "workspace-write",
            taskTitle: "Implement change",
            instructions: "Edit file",
            dependsOnArtifacts: [],
            verifyArtifactId: null,
            expectedOutput: null,
            abortedStale: true,
            status: "cancelled",
            activity: "Superseded by epoch 2",
            preview: null,
            toolCalls: 4,
            startedAt: now,
            endedAt: now,
            durationMs: 900,
            usage: { inputTokens: 400, outputTokens: 210, cachedInputTokens: 0, totalTokens: 610 },
            artifactId: "A1",
            error: null,
          },
        ],
      },
      {
        wave: 2,
        kind: "verify",
        goal: "Cross-verify A1",
        orchestratorThought: "Verify A1",
        startedAt: now,
        endedAt: now,
        dispatches: [
          {
            dispatchId: "d2",
            wave: 2,
            agentKey: "exec_1",
            callsign: "QWEN4",
            modelId: "qwen4",
            displayLabel: "Qwen 4",
            providerId: "api",
            accountId: "local",
            role: "Verifier",
            mode: "read-only",
            taskTitle: "Verify A1",
            instructions: "Audit A1",
            dependsOnArtifacts: ["A1", "  A0  ", ""],
            verifyArtifactId: "A1",
            expectedOutput: null,
            abortedStale: false,
            status: "completed",
            activity: "Verified",
            preview: "Consistent",
            toolCalls: 2,
            startedAt: now,
            endedAt: now,
            durationMs: 700,
            usage: { inputTokens: 300, outputTokens: 145, cachedInputTokens: 0, totalTokens: 445 },
            artifactId: "A2",
            error: null,
          },
        ],
      },
    ],
    blackboard: [
      {
        artifactId: "A1",
        wave: 1,
        dispatchId: "d1",
        agentKey: "exec_1",
        callsign: "QWEN4",
        modelId: "qwen4",
        displayLabel: "Qwen 4",
        providerId: "api",
        role: "Builder",
        mode: "workspace-write",
        taskTitle: "Implement change",
        summary: "Summary",
        content: "Body",
        keyFindings: [],
        filesModified: [],
        mediaMarkdown: [],
        uncertainties: [],
        confidence: "high",
        verdict: "verified",
        verifiedArtifactId: null,
        createdAt: now,
      },
    ],
    synergiesTriggered: ["Cross-Family Verification"],
    convergence: {
      score: 99.4,
      verificationCoverage: 0.994,
      agreementScore: 0.994,
      diversityScore: 0.85,
      certaintyScore: 0.92,
      marginalGain: 0.05,
      missionCoverage: 1.0,
      unresolvedContradictions: 1,
      openUncertainties: 0,
      status: "refining",
      recommendation: "refine-contradictions",
      rationale: "One fault line open",
    },
    resilience: {
      stateEpoch: 3,
      activeRegime: "coordinated-team",
      regimeRationale: "Epoch 3 repair",
      effectiveWorkspaceAccess: "workspace-write",
      premises: [],
      changeEvents: [],
      recoveryDecisions: Array.from({ length: 20 }, (_, idx) => ({
        epoch: idx + 1,
        action: idx === 19 ? "local-repair" : "survive-alt",
        blastRadius: 0.25,
        affectedArtifactIds: ["A1"],
        preservedArtifactIds: ["A2"],
        rationale: `Decision ${idx + 1}: ${"R".repeat(250)}`,
        timestamp: now,
      })),
      costBreakdown: {
        primaryTokens: 700,
        preparationTokens: 0,
        canaryTokens: 0,
        repairTokens: 150,
        verificationTokens: 200,
        coordinationTokens: 50,
        restartTokens: 0,
        wastedStaleTokens: 0,
        totalTokens: 1100,
        primaryCalls: 1,
        preparationCalls: 0,
        canaryCalls: 0,
        repairCalls: 1,
        verificationCalls: 1,
        coordinationCalls: 0,
        restartCalls: 0,
        wastedStaleCalls: 0,
        abortedStaleCalls: 1,
        duplicateCallsBlocked: 0,
        staleCommitsBlocked: 0,
        lateCommitsAdmitted: 0,
        survivedViaAltCount: 1,
        earlyCutoffCount: 0,
        implicitDepsCaught: 0,
      },
      validUnderLatestState: true,
      staleIssues: [],
      hedgeDriftSuspended: false,
    },
    txnMode: "git-worktree",
    harborSummary: {
      id: "h1",
      stage: "E_strict",
      status: "tampered",
      isolationTier: "tier-a",
      exitCode: 1,
      executedTests: 10,
      passedTests: 9,
      baselineTests: 10,
      tamperedPaths: manyTampered,
      hostEscapeDetected: true,
      durationMs: 1200,
      command: ["npm", "test"],
      digest: "deadbeef",
    },
    budgetLedger: {
      maxTotalTokens: 50_000,
      maxCostUsd: 1.5,
      totalTokens: 1055,
      inputTokens: 700,
      outputTokens: 355,
      cachedInputTokens: 0,
      estimatedCostUsd: 0.008,
      exceeded: false,
      exceededReason: null,
    },
    claimPool: {
      clusters: [],
      unsharedEvidence: [],
      faultLines: Array.from({ length: 30 }, (_, idx) => ({
        faultLineId: `FL-${idx + 1}`,
        topic: idx === 0 ? longTopic : `Topic ${idx + 1}`,
        claimIds: [`C-${idx + 1}`],
        opposingArtifactIds: Array.from({ length: 16 }, (__, a) => `A${a + 1}`),
        opposingFamilies: ["gemini", "qwen"],
        severity: idx === 0 ? "high" : "medium",
        status: idx === 0 ? "open" : "resolved",
        resolutionSummary: idx === 0 ? null : `Resolved ${"S".repeat(220)}`,
      })),
      effectiveIndependentFamilies: 2,
    },
    hypotheses: Array.from({ length: 20 }, (_, idx) => ({
      id: `HYP-${idx + 1}`,
      statement: idx === 0 ? longStatement : `Hypothesis ${idx + 1}`,
      status: idx === 0 ? "contested" : idx === 1 ? "falsified" : "corroborated",
      supportingArtifacts: Array.from({ length: 16 }, (__, a) => `S${a + 1}`),
      challengingArtifacts: Array.from({ length: 16 }, (__, a) => `C${a + 1}`),
    })),
    synthesisCoherence: {
      passed: false,
      fragmentationRiskScore: 1.4,
      unsharedEvidenceRecall: -0.2,
      unresolvedFaultLinesCount: 2,
      detectedIssues: Array.from({ length: 18 }, (_, idx) => (idx === 0 ? longIssue : `Issue ${idx + 1}`)),
      repaired: true,
    },
    synthesis: "Synthesized output.",
    synthesisPath: "/home/secret-user/repo/.ancilla/synthesis.md",
    failure: null,
    usage: { inputTokens: 700, outputTokens: 355, cachedInputTokens: 0, totalTokens: 1055 },
    createdAt: now,
    startedAt: now,
    endedAt: now,
  };
}

describe("Companion orchestrator DTO preservation and bounded sanitization", () => {
  it("preserves dispatch dependencies, abortedStale, claimPool, hypotheses, synthesisCoherence, recoveryDecisions, and sanitized tamperedPaths", async () => {
    const dir = await tempDir("ancilla-orch-dto-");
    const projDir = await tempDir("ancilla-orch-dto-proj-");
    const conn = new FakeConnection();
    conn.replies.set("session/start", { session: { sessionId: "sess_dto_1" } });
    const { server, base } = await start(conn, {
      dataDir: dir,
      token: "anc_admin_dto_test_token_123456",
      mdns: false,
      companionTls: false,
    });
    const adminHeaders = { authorization: "Bearer anc_admin_dto_test_token_123456", "content-type": "application/json" };

    const sessRes = await rawRequest(base, "/api/sessions", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ cwd: projDir }),
    });
    assert.equal(sessRes.status, 200);
    const sessionId = String(sessRes.json.session.sessionId);

    const richRun = makeRichRunView(sessionId);
    server["store"].createOrchestratorRun({
      id: richRun.runId,
      sessionId,
      commandId: "cmd_dto_1",
      prompt: richRun.prompt,
      config: richRun.config,
      blueprint: richRun.blueprint,
      state: richRun,
      createdAt: richRun.createdAt,
    });
    server["store"].updateOrchestratorRun(richRun.runId, {
      status: richRun.status,
      state: richRun,
      startedAt: richRun.startedAt ?? richRun.createdAt,
      endedAt: richRun.endedAt,
    });

    const pairStart = await rawRequest(base, "/api/companion/pair/start", {
      method: "POST",
      headers: adminHeaders,
      body: "{}",
    });
    assert.equal(pairStart.status, 200);
    const pairComplete = await send(base, "/api/companion/pair/complete", {
      pairCode: pairStart.json.pairCode,
      name: "Pixel 9",
      platform: "android",
    });
    assert.equal(pairComplete.status, 200);
    const devHeaders = { authorization: `Bearer ${pairComplete.json.deviceToken}` };

    const res = await rawRequest(base, "/api/companion/orchestrator/runs?limit=5", { headers: devHeaders });
    assert.equal(res.status, 200);
    assert.equal(res.json.runs.length, 1);
    assert.ok(!res.text.includes("INTERNAL_SECRET_BRIEFING_STRING"));
    assert.ok(!res.text.includes("/home/secret-user/"), "must strip host home prefix from tamperedPaths and synthesisPath");
    assert.ok(!res.text.includes("/Users/secret-mac/"), "must strip macOS /Users prefix from tamperedPaths");

    const run = res.json.runs[0];
    assert.equal(run.outputTokens, 355);

    const d1 = run.waves[0].dispatches[0];
    assert.equal(d1.artifactId, "A1");
    assert.equal(d1.abortedStale, true);
    assert.equal(d1.outputTokens, 210);
    assert.deepEqual(d1.dependsOnArtifacts, []);
    assert.equal(d1.verifyArtifactId, null);

    const d2 = run.waves[1].dispatches[0];
    assert.equal(d2.artifactId, "A2");
    assert.equal(d2.abortedStale, false);
    assert.equal(d2.verifyArtifactId, "A1");
    assert.deepEqual(d2.dependsOnArtifacts, ["A1", "A0"]);
    assert.equal(d2.outputTokens, 145);

    assert.equal(run.harborSummary.hostEscapeDetected, true);
    assert.equal(run.harborSummary.tamperedPaths.length, 32, "tamperedPaths must be bounded to 32");
    assert.equal(run.harborSummary.tamperedPaths[0], "~/repo/src/tampered-file.ts");
    assert.equal(run.harborSummary.tamperedPaths[1], "~/project/apps/web/index.ts");

    assert.equal(run.resilience.recoveryCount, 20);
    assert.equal(run.resilience.recoveryDecisions.length, 16, "recoveryDecisions bounded to last 16");
    assert.equal(run.resilience.recoveryDecisions[15].action, "local-repair");
    assert.ok(run.resilience.recoveryDecisions[15].rationale.length <= 200);

    assert.ok(run.claimPool);
    assert.equal(run.claimPool.effectiveIndependentFamilies, 2);
    assert.equal(run.claimPool.faultLines.length, 24, "faultLines bounded to 24");
    assert.equal(run.claimPool.faultLines[0].topic.length, 180);
    assert.equal(run.claimPool.faultLines[0].opposingArtifactIds.length, 12);
    assert.equal(run.claimPool.faultLines[0].status, "open");
    assert.equal(run.claimPool.faultLines[1].resolutionSummary.length, 180);

    assert.equal(run.hypotheses.length, 16, "hypotheses bounded to 16");
    assert.equal(run.hypotheses[0].statement.length, 240);
    assert.equal(run.hypotheses[0].status, "contested");
    assert.equal(run.hypotheses[1].status, "falsified");
    assert.equal(run.hypotheses[0].supportingArtifacts.length, 12);
    assert.equal(run.hypotheses[0].challengingArtifacts.length, 12);

    assert.deepEqual(run.synthesisCoherence, {
      passed: false,
      fragmentationRiskScore: 1,
      unsharedEvidenceRecall: 0,
      unresolvedFaultLinesCount: 2,
      detectedIssues: Array.from({ length: 12 }, (_, idx) => (idx === 0 ? "I".repeat(200) : `Issue ${idx + 1}`)),
      repaired: true,
    });
  });

  it("remains backward-compatible when optional claimPool, hypotheses, synthesisCoherence, and tamperedPaths are absent", async () => {
    const dir = await tempDir("ancilla-orch-dto-legacy-");
    const projDir = await tempDir("ancilla-orch-dto-legacy-proj-");
    const conn = new FakeConnection();
    conn.replies.set("session/start", { session: { sessionId: "sess_dto_legacy" } });
    const { server, base } = await start(conn, {
      dataDir: dir,
      token: "anc_admin_legacy_dto_token_123456",
      mdns: false,
      companionTls: false,
    });
    const adminHeaders = { authorization: "Bearer anc_admin_legacy_dto_token_123456", "content-type": "application/json" };
    const sessRes = await rawRequest(base, "/api/sessions", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ cwd: projDir }),
    });
    assert.equal(sessRes.status, 200);
    const sessionId = String(sessRes.json.session.sessionId);

    const legacyRun = makeRichRunView(sessionId);
    delete legacyRun.claimPool;
    delete legacyRun.hypotheses;
    delete legacyRun.synthesisCoherence;
    legacyRun.harborSummary = null;
    legacyRun.resilience = null;

    server["store"].createOrchestratorRun({
      id: legacyRun.runId,
      sessionId,
      commandId: "cmd_legacy_1",
      prompt: legacyRun.prompt,
      config: legacyRun.config,
      blueprint: legacyRun.blueprint,
      state: legacyRun,
      createdAt: legacyRun.createdAt,
    });

    const pairStart = await rawRequest(base, "/api/companion/pair/start", {
      method: "POST",
      headers: adminHeaders,
      body: "{}",
    });
    const pairComplete = await send(base, "/api/companion/pair/complete", {
      pairCode: pairStart.json.pairCode,
      name: "Pixel Legacy",
      platform: "android",
    });
    const devHeaders = { authorization: `Bearer ${pairComplete.json.deviceToken}` };

    const res = await rawRequest(base, "/api/companion/orchestrator/runs?limit=5", { headers: devHeaders });
    assert.equal(res.status, 200);
    const run = res.json.runs[0];
    assert.equal(run.claimPool, null);
    assert.deepEqual(run.hypotheses, []);
    assert.equal(run.synthesisCoherence, null);
    assert.equal(run.harborSummary, null);
    assert.equal(run.resilience, null);
  });
});
