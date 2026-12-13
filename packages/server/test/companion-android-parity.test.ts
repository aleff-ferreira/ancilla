import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { OrchestratorRunView } from "@ancilla/daemon";
import { ANCILLA_VERSION } from "../src/server.js";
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

async function pairDevice(base: string, name = "Galaxy A55"): Promise<{ deviceId: string; deviceToken: string }> {
  const startRes = await send(base, "/api/companion/pair/start", {});
  assert.equal(startRes.status, 200);
  const completeRes = await send(base, "/api/companion/pair/complete", {
    pairCode: startRes.json.pairCode,
    name,
    platform: "android",
  });
  assert.equal(completeRes.status, 200);
  return {
    deviceId: String(completeRes.json.deviceId),
    deviceToken: String(completeRes.json.deviceToken),
  };
}

function makeSampleRunView(sessionId: string): OrchestratorRunView {
  const now = new Date().toISOString();
  return {
    runId: "run_android_parity_1",
    sessionId,
    status: "running",
    phase: "verifying",
    prompt: "Audit the API handler and verify edge cases",
    wave: 2,
    maxWaves: 4,
    blueprint: {
      version: 1,
      topologyId: "topo_bilateral",
      topologyName: "Bilateral Cross-Family Team",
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
          domains: ["general", "code"],
          contextWindowTokens: 1_000_000,
          supportsTools: true,
          isConversational: true,
          supportsReasoning: true,
          supportedReasoningEfforts: ["low", "medium", "high"],
          defaultReasoningEffort: "medium",
          hasVision: true,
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
          callsign: "MEDGEMMA",
          refKey: "api::medgemma-26b",
          providerId: "api",
          providerDisplayName: "Local Runtime",
          accountId: "api-mesh-local",
          accountLabel: "Local GPU",
          modelId: "medgemma-26b",
          canonicalId: "medgemma-26b",
          displayLabel: "MedGemma 26B",
          locality: "local",
          role: "vision-auditor",
          executionMode: "read-only",
          reasoningEffort: null,
          profile: {
            family: "medgemma",
            tier: "specialist",
            domains: ["medical", "vision"],
            contextWindowTokens: 128_000,
            supportsTools: true,
            isConversational: true,
            supportsReasoning: true,
            supportedReasoningEfforts: [],
            defaultReasoningEffort: null,
            hasVision: true,
            visualCapabilities: [],
            canOrchestrate: false,
            orchestratorWarning: null,
            estimatedVramMiB: 16_000,
            residentGpus: [0],
            isLocalWeight: true,
            isMoe: false,
            parallelSlots: 2,
            strengths: [],
            constraints: [],
            optimalPromptingStyle: "direct",
            defaultRole: "specialist",
            defaultExecutionMode: "read-only",
          },
          gpuGroupKey: "gpu0",
          canRunInParallelWithLead: true,
          verifierCandidates: ["exec_2"],
        },
      ],
      families: ["gemini", "medgemma"],
      distinctFamilyCount: 2,
      synergies: [],
      warnings: [],
      gpuSchedule: {
        totalGpuVramMiB: 24_576,
        gpuCount: 1,
        cohostGroups: [],
        localBatchingActive: false,
        estimatedPeakLocalVramMiB: 16_000,
      },
      capabilities: {
        hasTools: true,
        hasVision: true,
        hasVisualGen: false,
        hasDomainSpecialists: true,
        hasCrossFamilyVerification: true,
        maxContextTokens: 1_000_000,
      },
      compiledSystemBriefing: "SECRET_INTERNAL_BRIEFING_DO_NOT_EXPOSE",
    },
    config: {
      orchestrator: { providerId: "gemini", accountId: null, modelId: "gemini-2.5-pro" },
      executors: [{ agentKey: "exec_1", providerId: "api", accountId: "api-mesh-local", modelId: "medgemma-26b" }],
      strategy: "repair-aware",
      verificationPolicy: "strict",
      workspaceAccess: "workspace-write",
      maxWaves: 4,
      maxParallel: 2,
      executorTimeoutMs: 120_000,
      orchestratorTimeoutMs: 60_000,
    },
    waves: [
      {
        wave: 1,
        kind: "dispatch",
        goal: "Inspect image and code paths",
        orchestratorThought: "Dispatching specialist",
        startedAt: now,
        endedAt: now,
        dispatches: [
          {
            dispatchId: "disp_1",
            wave: 1,
            agentKey: "exec_1",
            callsign: "MEDGEMMA",
            modelId: "medgemma-26b",
            displayLabel: "MedGemma 26B",
            providerId: "api",
            accountId: "api-mesh-local",
            role: "vision-auditor",
            mode: "read-only",
            taskTitle: "Inspect",
            instructions: "Inspect",
            dependsOnArtifacts: [],
            verifyArtifactId: null,
            expectedOutput: null,
            status: "completed",
            activity: "Verified read_image findings",
            preview: "All checks clear",
            toolCalls: 3,
            startedAt: now,
            endedAt: now,
            durationMs: 2400,
            usage: null,
            artifactId: "art_1",
            error: null,
          },
        ],
      },
    ],
    blackboard: [
      {
        artifactId: "art_1",
        wave: 1,
        dispatchId: "disp_1",
        agentKey: "exec_1",
        callsign: "MEDGEMMA",
        modelId: "medgemma-26b",
        displayLabel: "MedGemma 26B",
        providerId: "api",
        role: "vision-auditor",
        mode: "read-only",
        taskTitle: "Inspect",
        summary: "Verified",
        content: "Detailed verification",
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
    synergiesTriggered: ["Adversarial Cross-Verification", "Hybrid Cloud-Local"],
    convergence: {
      score: 86,
      verificationCoverage: 1.0,
      agreementScore: 1.0,
      diversityScore: 0.78,
      certaintyScore: 0.91,
      marginalGain: 0.14,
      missionCoverage: 0.9,
      unresolvedContradictions: 0,
      openUncertainties: 0,
      status: "converging",
      recommendation: "ready-to-synthesize",
      rationale: "Independent verification passed",
    },
    resilience: {
      stateEpoch: 2,
      activeRegime: "coordinated-team",
      regimeRationale: "Multi-family team",
      effectiveWorkspaceAccess: "workspace-write",
      premises: [],
      changeEvents: [],
      recoveryDecisions: [],
      costBreakdown: {
        primaryTokens: 1200,
        preparationTokens: 0,
        canaryTokens: 0,
        repairTokens: 0,
        verificationTokens: 400,
        coordinationTokens: 300,
        restartTokens: 0,
        wastedStaleTokens: 0,
        totalTokens: 1900,
        primaryCalls: 1,
        preparationCalls: 0,
        canaryCalls: 0,
        repairCalls: 0,
        verificationCalls: 1,
        coordinationCalls: 1,
        restartCalls: 0,
        wastedStaleCalls: 0,
        abortedStaleCalls: 0,
        duplicateCallsBlocked: 0,
        staleCommitsBlocked: 0,
        lateCommitsAdmitted: 0,
        survivedViaAltCount: 0,
        earlyCutoffCount: 0,
        implicitDepsCaught: 0,
      },
      validUnderLatestState: true,
      staleIssues: [],
      hedgeDriftSuspended: false,
    },
    txnMode: "git-worktree",
    harborSummary: {
      id: "harbor_1",
      stage: "E_strict",
      status: "passed",
      isolationTier: "tier-a",
      exitCode: 0,
      executedTests: 42,
      passedTests: 42,
      baselineTests: 42,
      tamperedPaths: [],
      hostEscapeDetected: false,
      durationMs: 1850,
      command: ["npm", "test"],
      digest: "abc123",
    },
    budgetLedger: {
      maxTotalTokens: 100_000,
      maxCostUsd: 2.0,
      totalTokens: 1900,
      inputTokens: 1200,
      outputTokens: 700,
      cachedInputTokens: 200,
      estimatedCostUsd: 0.012,
      exceeded: false,
      exceededReason: null,
    },
    synthesis: "All checks passed cleanly under E_strict Harbor.",
    synthesisPath: null,
    failure: null,
    usage: { inputTokens: 1200, outputTokens: 700, cachedInputTokens: 200, totalTokens: 1900 },
    createdAt: now,
    startedAt: now,
    endedAt: null,
  };
}

describe("Companion Android parity read-only routes (connectivity version, orchestrator runs, providers)", () => {
  it("exposes server version, sanitized orchestrator runs, and non-secret provider summaries to paired devices while preserving /api/providers 403 isolation", async () => {
    const dir = await tempDir("ancilla-android-parity-");
    const projDir = await tempDir("ancilla-android-proj-");
    const conn = new FakeConnection();
    conn.replies.set("session/start", { session: { sessionId: "sess_orch_1" } });
    const { server, base } = await start(conn, {
      dataDir: dir,
      token: "anc_admin_parity_test_token_123456",
      mdns: false,
      companionTls: false,
    });
    const adminHeaders = { authorization: "Bearer anc_admin_parity_test_token_123456", "content-type": "application/json" };

    // Create a session & seed an orchestrator run directly in daemon store
    const sessRes = await rawRequest(base, "/api/sessions", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ cwd: projDir }),
    });
    assert.equal(sessRes.status, 200);
    const sessionId = String(sessRes.json.session.sessionId);
    const runView = makeSampleRunView(sessionId);
    server["store"].createOrchestratorRun({
      id: runView.runId,
      sessionId,
      commandId: "cmd_1",
      prompt: runView.prompt,
      config: runView.config,
      blueprint: runView.blueprint,
      state: runView,
      createdAt: runView.createdAt,
    });
    server["store"].updateOrchestratorRun(runView.runId, {
      status: runView.status,
      state: runView,
      startedAt: runView.startedAt ?? runView.createdAt,
    });

    // Pair an Android companion device
    const pairStart = await rawRequest(base, "/api/companion/pair/start", {
      method: "POST",
      headers: adminHeaders,
      body: "{}",
    });
    assert.equal(pairStart.status, 200);
    const pairComplete = await send(base, "/api/companion/pair/complete", {
      pairCode: pairStart.json.pairCode,
      name: "Galaxy A55 5G",
      platform: "android",
    });
    assert.equal(pairComplete.status, 200);
    const devHeaders = { authorization: `Bearer ${pairComplete.json.deviceToken}` };

    // 1. Connectivity includes current ANCILLA_VERSION
    const connRes = await rawRequest(base, "/api/companion/connectivity", { headers: devHeaders });
    assert.equal(connRes.status, 200);
    assert.equal(connRes.json.version, ANCILLA_VERSION);

    // 2. Sanitized orchestrator runs snapshot works for paired device and omits compiledSystemBriefing
    const runsRes = await rawRequest(base, "/api/companion/orchestrator/runs?limit=10", { headers: devHeaders });
    assert.equal(runsRes.status, 200);
    assert.equal(Array.isArray(runsRes.json.runs), true);
    assert.equal(runsRes.json.runs.length, 1);
    const run = runsRes.json.runs[0];
    assert.equal(run.runId, "run_android_parity_1");
    assert.equal(run.topologyName, "Bilateral Cross-Family Team");
    assert.equal(run.lead.displayLabel, "Gemini 2.5 Pro");
    assert.equal(run.executors[0].callsign, "MEDGEMMA");
    assert.equal(run.executors[0].hasVision, true);
    assert.equal(run.waves[0].dispatches[0].verdict, "verified");
    assert.equal(run.convergence.score, 86);
    assert.equal(run.harborSummary.status, "passed");
    assert.equal(run.txnMode, "git-worktree");
    assert.ok(!runsRes.text.includes("SECRET_INTERNAL_BRIEFING_DO_NOT_EXPOSE"));

    // Invalid limit rejected
    const badLimit = await rawRequest(base, "/api/companion/orchestrator/runs?limit=999", { headers: devHeaders });
    assert.equal(badLimit.status, 400);

    // 3. Sanitized companion providers summary succeeds for device token with no binary paths / secrets
    const provRes = await rawRequest(base, "/api/companion/providers", { headers: devHeaders });
    assert.equal(provRes.status, 200);
    assert.equal(provRes.json.version, ANCILLA_VERSION);
    assert.equal(Array.isArray(provRes.json.providers), true);
    assert.ok(provRes.json.providers.length > 0);
    for (const p of provRes.json.providers) {
      assert.equal(typeof p.id, "string");
      assert.equal(typeof p.displayName, "string");
      assert.equal(typeof p.autoProvision, "boolean");
      assert.equal(p.binaryPath, undefined, "companion providers must not expose host binary paths");
      assert.equal(p.apiKey, undefined, "companion providers must not expose secrets");
    }

    // 4. Full admin /api/providers remains strictly forbidden for device tokens
    const adminProvRes = await rawRequest(base, "/api/providers", { headers: devHeaders });
    assert.equal(adminProvRes.status, 403);
    assert.equal(adminProvRes.json.kind, "device_scope_forbidden");

    // 5. SSE /api/events delivers sanitized orchestrator-run frames to paired devices (live + replay)
    //    while preserving the full OrchestratorRunView for desktop admin clients
    const openSse = async (headers: Record<string, string>, query = "") => {
      const ac = new AbortController();
      const resp = await fetch(`${base}/api/events${query}`, { headers, signal: ac.signal });
      assert.equal(resp.status, 200);
      const reader = resp.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      const readUntil = async (needle: string): Promise<string> => {
        const deadline = Date.now() + 5_000;
        while (!buf.includes(needle) && Date.now() < deadline) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
        }
        return buf;
      };
      return {
        readUntil,
        close: () => {
          ac.abort();
          return reader.cancel().catch(() => undefined);
        },
      };
    };

    const devStream = await openSse(devHeaders);
    const adminStream = await openSse({ authorization: "Bearer anc_admin_parity_test_token_123456" });
    try {
      await devStream.readUntil('"type":"hello"');
      await adminStream.readUntil('"type":"hello"');

      // Broadcast an orchestrator-run with sensitive internal fields
      const sensitiveRun: OrchestratorRunView = {
        ...runView,
        synthesisPath: "/home/secret-host/workspace/.ancilla/synthesis.md",
      };
      server["emit"]("ancilla", { type: "orchestrator-run", sessionId, run: sensitiveRun });

      const devData = await devStream.readUntil("run_android_parity_1");
      const adminData = await adminStream.readUntil("run_android_parity_1");

      assert.ok(devData.includes("run_android_parity_1"), "paired device should receive live orchestrator-run SSE");
      assert.ok(!devData.includes("SECRET_INTERNAL_BRIEFING_DO_NOT_EXPOSE"), "device SSE must not leak compiledSystemBriefing");
      assert.ok(!devData.includes("/home/secret-host/"), "device SSE must not leak synthesisPath");
      assert.ok(!devData.includes('"command":["npm","test"]'), "device SSE must not leak harborSummary.command");
      assert.ok(adminData.includes("SECRET_INTERNAL_BRIEFING_DO_NOT_EXPOSE"), "admin SSE keeps full OrchestratorRunView");
    } finally {
      await devStream.close();
      await adminStream.close();
    }

    // Paired device Last-Event-ID replay must also stay sanitized
    const replayStream = await openSse(devHeaders, "?lastEventId=0");
    try {
      const replayData = await replayStream.readUntil("run_android_parity_1");
      assert.ok(replayData.includes("run_android_parity_1"), "paired device replay should deliver orchestrator-run");
      assert.ok(!replayData.includes("SECRET_INTERNAL_BRIEFING_DO_NOT_EXPOSE"), "device SSE replay must not leak compiledSystemBriefing");
      assert.ok(!replayData.includes("/home/secret-host/"), "device SSE replay must not leak synthesisPath");
    } finally {
      await replayStream.close();
    }
  });

  it("recognizes signed-in Muse profile accounts in /api/companion/providers", async () => {
    const dir = await tempDir("ancilla-android-muse-acct-");
    const conn = new FakeConnection();
    const { server, base } = await start(conn, {
      dataDir: dir,
      token: "anc_admin_muse_test_token_123456",
      mdns: false,
      companionTls: false,
    });
    const adminHeaders = { authorization: "Bearer anc_admin_muse_test_token_123456", "content-type": "application/json" };
    // Simulate a Muse profile account returned by accountList() ({ hasLogin: true, email }) while defaultAuth is unauthenticated
    (server as unknown as { listProvidersView: () => Promise<Record<string, unknown>> }).listProvidersView = async () => ({
      providers: [
        {
          id: "muse",
          displayName: "Muse Code",
          vendorName: "Meta",
          subscriptionSummary: "Meta Muse subscription",
          autoProvision: true,
          supportsInAppLogin: true,
          binary: { available: true, binaryPath: "/usr/local/bin/muse" },
          defaultAuth: { state: "unauthenticated", summary: null, email: null, planTier: null },
          accounts: [
            { id: "prof_work", name: "Work", hasLogin: true, email: "alice@example.com", lastUsedAt: null },
          ],
        },
      ],
    });

    const pairStart = await rawRequest(base, "/api/companion/pair/start", {
      method: "POST",
      headers: adminHeaders,
      body: "{}",
    });
    assert.equal(pairStart.status, 200);
    const pairComplete = await send(base, "/api/companion/pair/complete", {
      pairCode: pairStart.json.pairCode,
      name: "Pixel Test",
      platform: "android",
    });
    assert.equal(pairComplete.status, 200);
    const devHeaders = { authorization: `Bearer ${pairComplete.json.deviceToken}` };

    const provRes = await rawRequest(base, "/api/companion/providers", { headers: devHeaders });
    assert.equal(provRes.status, 200);
    const muse = provRes.json.providers.find((p: Record<string, unknown>) => p.id === "muse");
    assert.ok(muse, "expected muse provider in summary");
    assert.equal(muse.authState, "authenticated");
    assert.equal(muse.accountEmail, "alice@example.com");
    assert.equal(muse.accountCount, 1);
    assert.equal(muse.binaryPath, undefined);
  });
});
