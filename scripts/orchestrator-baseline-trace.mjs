#!/usr/bin/env node
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  buildBlackboardArtifact,
  buildExecutorTaskPrompt,
  buildSynthesisPrompt,
  compileTeamBlueprint,
  inferAgentCapabilityProfile,
  makeModelRefKey,
  normalizeOrchestratorConfig,
  runOrchestratorEngine,
} from "../packages/daemon/dist/src/index.js";

const DEFAULT_DB_PATH = join(homedir(), ".local", "share", "ancilla-server", "ancilla.db");
const DEFAULT_TOKEN_FILE = join(homedir(), ".local", "share", "ancilla-server", "auth.token");
const DEFAULT_LIVE_URL = "http://127.0.0.1:8787";

function printHelp() {
  console.log(`Usage: node scripts/orchestrator-baseline-trace.mjs [options]

Modes:
  (default)             Run deterministic offline pre-fix probes (H1-H5) against @ancilla/daemon dist
  --db [path]           Run read-only SQLite forensic audit (default: ~/.local/share/ancilla-server/ancilla.db)
  --live [baseUrl]      Check live server /api/health and /api/orchestrator/models (default: http://127.0.0.1:8787)
  --live-run            With --live, execute one bounded 2-executor read-only run and trace its artifacts

Options:
  --json                Emit machine-readable JSON output
  --assert-pre-fix      Assert that pre-fix fragmentation defects H1-H5 reproduce (non-zero exit if unmet)
  --out <path>          Write report output to <path> in addition to stdout
  --token-file <path>   Bearer token file for --live (default: ~/.local/share/ancilla-server/auth.token)
  --help                Show this help message`);
}

function normalizeArgv(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--db") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        out.push("--db", DEFAULT_DB_PATH);
      } else {
        out.push("--db", next);
        i += 1;
      }
      continue;
    }
    if (arg === "--live") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        out.push("--live", DEFAULT_LIVE_URL);
      } else {
        out.push("--live", next);
        i += 1;
      }
      continue;
    }
    out.push(arg);
  }
  return out;
}

function makeCatalogEntry(params) {
  const {
    providerId,
    providerDisplayName,
    modelId,
    displayLabel,
    locality,
    contextLimit,
    supportsTools,
    supportsReasoning = false,
    hasVision = false,
    description = null,
    estimatedVramMiB = null,
  } = params;
  const profile = inferAgentCapabilityProfile({
    providerId,
    modelId,
    displayLabel,
    description,
    contextLimit,
    supportsTools,
    isConversational: true,
    supportedReasoningEfforts: supportsReasoning ? ["low", "medium", "high"] : [],
    defaultReasoningEffort: supportsReasoning ? "medium" : null,
    hasVision,
    locality,
    estimatedVramMiB,
  });
  return {
    refKey: makeModelRefKey(providerId, null, modelId),
    providerId,
    providerDisplayName,
    accountId: null,
    accountLabel: providerDisplayName,
    modelId,
    canonicalId: modelId,
    displayLabel,
    description,
    locality,
    available: true,
    unavailableReason: null,
    isCanonicalDuplicate: false,
    aliasFor: null,
    profile,
  };
}

function buildTestCatalog() {
  return [
    makeCatalogEntry({
      providerId: "muse",
      providerDisplayName: "Muse",
      modelId: "muse-wonder-full-1.0",
      displayLabel: "Wonder Full",
      locality: "cloud",
      contextLimit: 200_000,
      supportsTools: true,
      supportsReasoning: true,
    }),
    makeCatalogEntry({
      providerId: "codex",
      providerDisplayName: "Codex",
      modelId: "gpt-5.4",
      displayLabel: "GPT-5.4",
      locality: "cloud",
      contextLimit: 200_000,
      supportsTools: true,
      supportsReasoning: true,
    }),
    makeCatalogEntry({
      providerId: "local",
      providerDisplayName: "Local Runtime",
      modelId: "qwen4",
      displayLabel: "Qwen4",
      locality: "local",
      contextLimit: 65_536,
      supportsTools: true,
      supportsReasoning: true,
      hasVision: true,
      estimatedVramMiB: 18_500,
    }),
    makeCatalogEntry({
      providerId: "local",
      providerDisplayName: "Local Runtime",
      modelId: "medgemma",
      displayLabel: "MedGemma",
      locality: "local",
      contextLimit: 131_072,
      supportsTools: false,
      hasVision: true,
      estimatedVramMiB: 16_000,
    }),
    makeCatalogEntry({
      providerId: "local",
      providerDisplayName: "Local Runtime",
      modelId: "cellgemma",
      displayLabel: "CellGemma",
      locality: "local",
      contextLimit: 16_384,
      supportsTools: false,
      estimatedVramMiB: 18_000,
    }),
  ];
}

function makeMiddlePlantedText(factToken, targetLen = 10_500) {
  const head = [
    "## Executive Overview",
    "Initial subsystem scan shows nominal baseline throughput across primary queues.",
    "Routine telemetry markers fall within normal operating bounds for standard batches.",
    "",
  ].join("\n");
  const tail = [
    "",
    "## Key Findings",
    "- Baseline throughput and queue depth remain stable under normal load.",
    "- Standard retry counters stayed below alert thresholds.",
    "",
    "## Uncertainties",
    "- Long-tail thermal behavior under sustained burst load needs empirical verification.",
    "",
    "**Confidence**: medium",
  ].join("\n");
  const fillerLine = "Filler context paragraph repeating baseline calibration notes without the private middle finding. ";
  const halfNeed = Math.max(200, Math.floor((targetLen - head.length - tail.length - factToken.length - 80) / 2));
  const halfBlock = fillerLine.repeat(Math.ceil(halfNeed / fillerLine.length)).slice(0, halfNeed);
  const middle = `\n[PRIVATELY_OBSERVED_EVIDENCE] ${factToken}: critical threshold mismatch at line 418 triggers silent state drop.\n`;
  return `${head}${halfBlock}${middle}${halfBlock}${tail}`;
}

function runProbeH1(catalog) {
  const leadSel = { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" };
  const execSels = [
    { agentKey: "exec_1", providerId: "codex", accountId: null, modelId: "gpt-5.4", executionMode: "read-only" },
    { agentKey: "exec_2", providerId: "local", accountId: null, modelId: "qwen4", executionMode: "read-only" },
    { agentKey: "exec_3", providerId: "local", accountId: null, modelId: "medgemma", executionMode: "pure-inference" },
    { agentKey: "exec_4", providerId: "local", accountId: null, modelId: "cellgemma", executionMode: "pure-inference" },
  ];
  const blueprint = compileTeamBlueprint({
    orchestrator: leadSel,
    executors: execSels,
    catalog,
    strategy: "adaptive",
    workspaceAccess: "read-only",
  });

  const factTokens = ["UNSHARED_FACT_A1", "UNSHARED_FACT_A2", "UNSHARED_FACT_A3", "UNSHARED_FACT_A4"];
  const artifacts = blueprint.executors.map((ex, idx) =>
    buildBlackboardArtifact({
      artifactId: `A${idx + 1}`,
      wave: 1,
      dispatchId: `d_${idx + 1}`,
      executor: ex,
      mode: ex.executionMode,
      taskTitle: `Independent analysis ${idx + 1}`,
      rawText: makeMiddlePlantedText(factTokens[idx], 10_500),
      verifyArtifactId: null,
      createdAt: "2026-12-14T00:00:00.000Z",
    }),
  );

  const synthPrompt = buildSynthesisPrompt({
    blueprint,
    objective: "Diagnose root cause of state drop across all subsystems.",
    waves: [
      {
        wave: 1,
        kind: "dispatch",
        goal: "Independent Wave 1 analysis",
        orchestratorThought: "Parallel blinded wave",
        startedAt: "2026-12-14T00:00:00.000Z",
        endedAt: "2026-12-14T00:00:10.000Z",
        dispatches: [],
      },
    ],
    blackboard: artifacts,
    synthesisGuidance: null,
    partialReason: null,
  });

  const bbStart = synthPrompt.indexOf("## COMPLETE TEAM BLACKBOARD");
  const bbEnd = synthPrompt.indexOf("## MIXTURE-OF-AGENTS EMERGENT SYNTHESIS DIRECTIVE");
  const blackboardSection = bbStart >= 0 && bbEnd > bbStart ? synthPrompt.slice(bbStart, bbEnd) : synthPrompt;

  const totalContentChars = artifacts.reduce((sum, a) => sum + a.content.length, 0);
  const retainedFactsInSynth = factTokens.filter((tok) => synthPrompt.includes(tok));

  const cellExec = blueprint.executors.find((e) => e.modelId === "cellgemma");
  const qwenExec = blueprint.executors.find((e) => e.modelId === "qwen4");
  const cellPeerPrompt = buildExecutorTaskPrompt({
    executor: cellExec,
    orchestratorLabel: blueprint.orchestrator.displayLabel,
    topologyName: blueprint.topologyName,
    mode: "pure-inference",
    objective: "Cross-check artifacts",
    taskTitle: "Peer synthesis check",
    instructions: "Integrate peer findings.",
    expectedOutput: "Summary",
    referencedArtifacts: artifacts,
    verifyArtifact: null,
    isVisual: false,
  });
  const qwenPeerPrompt = buildExecutorTaskPrompt({
    executor: qwenExec,
    orchestratorLabel: blueprint.orchestrator.displayLabel,
    topologyName: blueprint.topologyName,
    mode: "read-only",
    objective: "Cross-check artifacts",
    taskTitle: "Peer synthesis check",
    instructions: "Integrate peer findings.",
    expectedOutput: "Summary",
    referencedArtifacts: artifacts,
    verifyArtifact: null,
    isVisual: false,
  });

  const retainedFactsInCellPeer = factTokens.filter((tok) => cellPeerPrompt.includes(tok));
  const retainedFactsInQwenPeer = factTokens.filter((tok) => qwenPeerPrompt.includes(tok));

  // Pre-fix cap for <= 4 artifacts is 2600 chars each (10,400 chars of raw content kept).
  const expectedCapKeptChars = artifacts.reduce((sum, a) => sum + Math.min(a.content.length, 2600), 0);
  const droppedChars = totalContentChars - expectedCapKeptChars;
  const dropPct = Number(((droppedChars / totalContentChars) * 100).toFixed(1));
  const middleEvidenceRecallPct = Number(((retainedFactsInSynth.length / factTokens.length) * 100).toFixed(1));

  return {
    id: "probe_h1_blackboard_truncation",
    artifactCount: artifacts.length,
    totalContentChars,
    expectedCapKeptChars,
    droppedChars,
    dropPct,
    promptBlackboardChars: blackboardSection.length,
    synthPromptChars: synthPrompt.length,
    middleFactsPlanted: factTokens.length,
    middleFactsRetainedInSynth: retainedFactsInSynth.length,
    middleEvidenceRecallPct,
    cellPeerPromptChars: cellPeerPrompt.length,
    cellPeerMiddleRecallCount: retainedFactsInCellPeer.length,
    qwenPeerPromptChars: qwenPeerPrompt.length,
    qwenPeerMiddleRecallCount: retainedFactsInQwenPeer.length,
  };
}

function runProbeH2(catalog) {
  const blueprint = compileTeamBlueprint({
    orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" },
    executors: [
      { agentKey: "exec_1", providerId: "local", accountId: null, modelId: "cellgemma", executionMode: "pure-inference" },
      { agentKey: "exec_2", providerId: "local", accountId: null, modelId: "medgemma", executionMode: "pure-inference" },
    ],
    catalog,
    strategy: "adaptive",
    workspaceAccess: "read-only",
  });

  const cellExec = blueprint.executors[0];
  const medExec = blueprint.executors[1];

  const cellArtifact = buildBlackboardArtifact({
    artifactId: "A1",
    wave: 1,
    dispatchId: "d_1",
    executor: cellExec,
    mode: "pure-inference",
    taskTitle: "Cell signature prediction",
    rawText: "+CD27 -MT1E +HSPA1B -ATF3 +CXCL10 -SOCS3 +IL6 -TNF +CCL2 -NFKBIA\n\n### Confidence: `low`\n",
    verifyArtifactId: null,
    createdAt: "2026-12-14T00:00:00.000Z",
  });

  const medArtifact = buildBlackboardArtifact({
    artifactId: "A2",
    wave: 1,
    dispatchId: "d_2",
    executor: medExec,
    mode: "pure-inference",
    taskTitle: "Clinical pathway critique",
    rawText: [
      "ATF3 repression relieves HSPA1B suppression in stressed epithelial cells.",
      "No independent cohort validation was performed.",
      "",
      "### Uncertainties",
      "- Sample size is limited to n=12.",
      "**Confidence:** high",
      "",
      "**Confidence**: high",
    ].join("\n"),
    verifyArtifactId: null,
    createdAt: "2026-12-14T00:00:00.000Z",
  });

  const colonBoldArtifact = buildBlackboardArtifact({
    artifactId: "A3",
    wave: 1,
    dispatchId: "d_3",
    executor: medExec,
    mode: "pure-inference",
    taskTitle: "Bold colon confidence test",
    rawText: [
      "Primary differential diagnosis points to acute inflammatory stress.",
      "",
      "### Uncertainties",
      "- Missing longitudinal follow-up.",
      "**Confidence**: high",
    ].join("\n"),
    verifyArtifactId: null,
    createdAt: "2026-12-14T00:00:00.000Z",
  });

  const leakMatches = [
    ...medArtifact.uncertainties.filter((u) => /confidence/i.test(u)),
    ...colonBoldArtifact.uncertainties.filter((u) => /confidence/i.test(u)),
  ];

  return {
    id: "probe_h2_regex_extraction",
    cellgemmaCase: {
      keyFindingsCount: cellArtifact.keyFindings.length,
      claimsCount: cellArtifact.claims?.length ?? 0,
      uncertaintiesCount: cellArtifact.uncertainties.length,
      confidence: cellArtifact.confidence,
    },
    medgemmaCase: {
      keyFindingsCount: medArtifact.keyFindings.length,
      claimsCount: medArtifact.claims?.length ?? 0,
      uncertainties: medArtifact.uncertainties,
      confidence: medArtifact.confidence,
    },
    colonBoldOutsideBackticks: {
      uncertainties: colonBoldArtifact.uncertainties,
      confidence: colonBoldArtifact.confidence,
    },
    uncertaintyLeakCount: leakMatches.length,
  };
}

async function runProbeH3(catalog) {
  const rawConfig = normalizeOrchestratorConfig(
    {
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" },
      executors: [
        { agentKey: "exec_1", providerId: "codex", accountId: null, modelId: "gpt-5.4", executionMode: "read-only" },
        { agentKey: "exec_2", providerId: "local", accountId: null, modelId: "qwen4", executionMode: "read-only" },
      ],
      strategy: "adaptive",
      verificationPolicy: "auto",
      workspaceAccess: "read-only",
      maxWaves: 4,
    },
    true,
  );
  const blueprint = compileTeamBlueprint({
    orchestrator: rawConfig.orchestrator,
    executors: rawConfig.executors,
    catalog,
    strategy: rawConfig.strategy,
    workspaceAccess: rawConfig.workspaceAccess,
  });

  // 3a: Cold start (0 calibration rows) + non-logprob outputs => skips verification completely.
  let planCallA = 0;
  const outcomeA = await runOrchestratorEngine(
    {
      runId: "probe-h3a",
      sessionId: "probe-sess-h3a",
      prompt: "Analyze memory leak in job scheduler and propose safe fix.",
      config: rawConfig,
      blueprint,
      workspaceSnapshot: "packages/server/src/scheduler.ts",
      threadContext: null,
      hasWorkspace: true,
      createdAt: "2026-12-14T00:00:00.000Z",
      stopWritesSynthesis: false,
    },
    {
      now: () => 1_765_670_400_000,
      onUpdate: () => {},
      onCheckpoint: async () => {},
      getCalibration: () => null,
      callOrchestrator: async (req) => {
        if (req.kind === "plan") {
          planCallA += 1;
          if (planCallA === 1) {
            return {
              text: JSON.stringify({
                thought: "Fan out independent Wave 1 dispatches.",
                action: "dispatch",
                waveGoal: "Independent Wave 1 analysis",
                dispatches: [
                  {
                    agentKey: "exec_1",
                    taskTitle: "Inspect queue retention",
                    instructions: "Check queue references.",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "Findings",
                  },
                  {
                    agentKey: "exec_2",
                    taskTitle: "Inspect timer cleanup",
                    instructions: "Check timer handles.",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "Findings",
                  },
                ],
                synthesisGuidance: null,
              }),
              usage: { inputTokens: 100, outputTokens: 80, cachedInputTokens: 0, totalTokens: 180 },
            };
          }
          return {
            text: JSON.stringify({
              thought: "Proceed directly to synthesis.",
              action: "synthesize",
              waveGoal: "Final Synthesis",
              dispatches: [],
              synthesisGuidance: "Combine Wave 1 findings.",
            }),
            usage: { inputTokens: 120, outputTokens: 40, cachedInputTokens: 0, totalTokens: 160 },
          };
        }
        return {
          text: "## Final Synthesis\nCombined summary of Wave 1.",
          usage: { inputTokens: 150, outputTokens: 100, cachedInputTokens: 0, totalTokens: 250 },
        };
      },
      runExecutor: async (req) => ({
        status: "completed",
        text: `## Key Findings\n- ${req.executor.callsign} observed candidate issue.\n\n**Confidence**: high\n`,
        usage: { inputTokens: 80, outputTokens: 60, cachedInputTokens: 0, totalTokens: 140 },
        toolCalls: 1,
        error: null,
        certainty: null,
      }),
    },
    new AbortController().signal,
  );

  // 3b: Forced Wave 2 verify returning issues-found under adaptive + auto => 0 refine waves fired.
  let planCallB = 0;
  const outcomeB = await runOrchestratorEngine(
    {
      runId: "probe-h3b",
      sessionId: "probe-sess-h3b",
      prompt: "Audit concurrency boundary and resolve any bugs.",
      config: rawConfig,
      blueprint,
      workspaceSnapshot: "packages/server/src/scheduler.ts",
      threadContext: null,
      hasWorkspace: true,
      createdAt: "2026-12-14T00:00:00.000Z",
      stopWritesSynthesis: false,
    },
    {
      now: () => 1_765_670_400_000,
      onUpdate: () => {},
      onCheckpoint: async () => {},
      getCalibration: () => null,
      callOrchestrator: async (req) => {
        if (req.kind === "plan") {
          planCallB += 1;
          if (planCallB === 1) {
            return {
              text: JSON.stringify({
                thought: "Wave 1 parallel dispatches.",
                action: "dispatch",
                waveGoal: "Wave 1",
                dispatches: [
                  {
                    agentKey: "exec_1",
                    taskTitle: "Propose patch",
                    instructions: "Identify concurrency bug.",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "Findings",
                  },
                  {
                    agentKey: "exec_2",
                    taskTitle: "Secondary trace",
                    instructions: "Inspect lock order.",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "Findings",
                  },
                ],
                synthesisGuidance: null,
              }),
              usage: { inputTokens: 100, outputTokens: 80, cachedInputTokens: 0, totalTokens: 180 },
            };
          }
          if (planCallB === 2) {
            return {
              text: JSON.stringify({
                thought: "Verify A1 cross-family.",
                action: "verify",
                waveGoal: "Cross-family audit",
                dispatches: [
                  {
                    agentKey: "exec_2",
                    taskTitle: "Verify A1",
                    instructions: "Audit A1 thoroughly.",
                    mode: "read-only",
                    dependsOnArtifacts: ["A1"],
                    verifyArtifactId: "A1",
                    expectedOutput: "Verdict",
                  },
                ],
                synthesisGuidance: null,
              }),
              usage: { inputTokens: 100, outputTokens: 60, cachedInputTokens: 0, totalTokens: 160 },
            };
          }
          return {
            text: JSON.stringify({
              thought: "Synthesize now.",
              action: "synthesize",
              waveGoal: "Final Synthesis",
              dispatches: [],
              synthesisGuidance: "Summarize findings.",
            }),
            usage: { inputTokens: 100, outputTokens: 40, cachedInputTokens: 0, totalTokens: 140 },
          };
        }
        return {
          text: "## Final Synthesis\nCompleted without refining issues-found.",
          usage: { inputTokens: 140, outputTokens: 80, cachedInputTokens: 0, totalTokens: 220 },
        };
      },
      runExecutor: async (req) => {
        if (req.prompt.includes("BLINDED ADVERSARIAL VERIFICATION TARGET")) {
          return {
            status: "completed",
            text: [
              "## Key Findings",
              "- Counterexample: lock ordering inversion when queue length hits 0.",
              "- Missing boundary check on retry backoff.",
              "",
              "Verdict: issues-found",
              "Confidence: high",
            ].join("\n"),
            usage: { inputTokens: 90, outputTokens: 70, cachedInputTokens: 0, totalTokens: 160 },
            toolCalls: 1,
            error: null,
            certainty: null,
          };
        }
        return {
          status: "completed",
          text: "## Key Findings\n- Proposed fix without lock guard.\n\n**Confidence**: high\n",
          usage: { inputTokens: 80, outputTokens: 50, cachedInputTokens: 0, totalTokens: 130 },
          toolCalls: 1,
          error: null,
          certainty: null,
        };
      },
    },
    new AbortController().signal,
  );

  const verifyWavesA = outcomeA.view.waves.filter((w) => w.kind === "verify").length;
  const refineWavesB = outcomeB.view.waves.filter((w) => w.kind === "refine" || w.kind === "debate").length;

  return {
    id: "probe_h3_auto_verify_bypass",
    coldStartBypass: {
      strategy: rawConfig.strategy,
      verificationPolicy: rawConfig.verificationPolicy,
      status: outcomeA.status,
      waveKinds: outcomeA.view.waves.map((w) => w.kind),
      verificationWavesFired: verifyWavesA,
    },
    issuesFoundIgnored: {
      status: outcomeB.status,
      waveKinds: outcomeB.view.waves.map((w) => w.kind),
      verifyVerdicts: outcomeB.view.blackboard.filter((a) => a.verdict !== null).map((a) => a.verdict),
      refinementWavesFired: refineWavesB,
    },
  };
}

async function runProbeH4(catalog) {
  const rawConfig = normalizeOrchestratorConfig(
    {
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" },
      executors: [
        { agentKey: "exec_1", providerId: "codex", accountId: null, modelId: "gpt-5.4", executionMode: "read-only" },
        { agentKey: "exec_2", providerId: "local", accountId: null, modelId: "qwen4", executionMode: "read-only" },
      ],
      strategy: "adaptive",
      verificationPolicy: "auto",
      workspaceAccess: "read-only",
      maxWaves: 4,
    },
    true,
  );
  const blueprint = compileTeamBlueprint({
    orchestrator: rawConfig.orchestrator,
    executors: rawConfig.executors,
    catalog,
    strategy: rawConfig.strategy,
    workspaceAccess: rawConfig.workspaceAccess,
  });

  let planCall = 0;
  const outcome = await runOrchestratorEngine(
    {
      runId: "probe-h4",
      sessionId: "probe-sess-h4",
      prompt: "Compare two conflicting root-cause hypotheses.",
      config: rawConfig,
      blueprint,
      workspaceSnapshot: "packages/daemon/src/orchestrator/engine.ts",
      threadContext: null,
      hasWorkspace: true,
      createdAt: "2026-12-14T00:00:00.000Z",
      stopWritesSynthesis: false,
    },
    {
      now: () => 1_765_670_400_000,
      onUpdate: () => {},
      onCheckpoint: async () => {},
      getCalibration: () => null,
      callOrchestrator: async (req) => {
        if (req.kind === "plan") {
          planCall += 1;
          if (planCall === 1) {
            return {
              text: JSON.stringify({
                thought: "Wave 1 parallel dispatches.",
                action: "dispatch",
                waveGoal: "Wave 1",
                dispatches: [
                  {
                    agentKey: "exec_1",
                    taskTitle: "Hypothesis 1",
                    instructions: "Analyze part 1.",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "Report 1",
                  },
                  {
                    agentKey: "exec_2",
                    taskTitle: "Hypothesis 2",
                    instructions: "Analyze part 2.",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "Report 2",
                  },
                ],
                synthesisGuidance: null,
              }),
              usage: { inputTokens: 100, outputTokens: 80, cachedInputTokens: 0, totalTokens: 180 },
            };
          }
          return {
            text: JSON.stringify({
              thought: "Synthesize.",
              action: "synthesize",
              waveGoal: "Synthesize",
              dispatches: [],
              synthesisGuidance: null,
            }),
            usage: { inputTokens: 100, outputTokens: 40, cachedInputTokens: 0, totalTokens: 140 },
          };
        }
        throw new Error("Simulated synth timeout after 180000ms");
      },
      runExecutor: async (req) => ({
        status: "completed",
        text: `## Key Findings\n- ${req.executor.callsign} standalone report content.`,
        usage: { inputTokens: 60, outputTokens: 40, cachedInputTokens: 0, totalTokens: 100 },
        toolCalls: 1,
        error: null,
        certainty: null,
      }),
    },
    new AbortController().signal,
  );

  const synth = outcome.synthesis ?? "";
  const fallbackUsesRawConcat = synth.includes("### A1 ·") && synth.includes("### A2 ·");
  return {
    id: "probe_h4_concat_fallback",
    status: outcome.status,
    fallbackUsesRawConcat,
    synthesisLength: synth.length,
    synthesisFirstLines: synth.split("\n").slice(0, 8),
  };
}

async function runProbeH5(catalog) {
  const rawConfig = normalizeOrchestratorConfig(
    {
      orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" },
      executors: [
        { agentKey: "exec_1", providerId: "codex", accountId: null, modelId: "gpt-5.4", executionMode: "read-only" },
        { agentKey: "exec_2", providerId: "local", accountId: null, modelId: "qwen4", executionMode: "read-only" },
      ],
      strategy: "adaptive",
      verificationPolicy: "auto",
      workspaceAccess: "read-only",
      maxWaves: 4,
    },
    true,
  );
  const blueprint = compileTeamBlueprint({
    orchestrator: rawConfig.orchestrator,
    executors: rawConfig.executors,
    catalog,
    strategy: rawConfig.strategy,
    workspaceAccess: rawConfig.workspaceAccess,
  });

  let planCall = 0;
  const outcome = await runOrchestratorEngine(
    {
      runId: "probe-h5",
      sessionId: "probe-sess-h5",
      prompt: "Diagnose race condition and verify fix safety.",
      config: rawConfig,
      blueprint,
      workspaceSnapshot: "packages/server/src/orchestrator/runner.ts",
      threadContext: null,
      hasWorkspace: true,
      createdAt: "2026-12-14T00:00:00.000Z",
      stopWritesSynthesis: false,
    },
    {
      now: () => 1_765_670_400_000,
      onUpdate: () => {},
      onCheckpoint: async () => {},
      getCalibration: () => null,
      callOrchestrator: async (req) => {
        if (req.kind === "plan") {
          planCall += 1;
          if (planCall === 1) {
            return {
              text: JSON.stringify({
                thought: "Wave 1 parallel dispatches.",
                action: "dispatch",
                waveGoal: "Wave 1",
                dispatches: [
                  {
                    agentKey: "exec_1",
                    taskTitle: "Inspect runner",
                    instructions: "Check timeouts.",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "Report",
                  },
                  {
                    agentKey: "exec_2",
                    taskTitle: "Inspect queue",
                    instructions: "Check queue.",
                    mode: "read-only",
                    dependsOnArtifacts: [],
                    verifyArtifactId: null,
                    expectedOutput: "Report",
                  },
                ],
                synthesisGuidance: null,
              }),
              usage: { inputTokens: 100, outputTokens: 80, cachedInputTokens: 0, totalTokens: 180 },
            };
          }
          throw new Error("Orchestrator planning timed out after 180000ms");
        }
        return {
          text: "## Partial Synthesis\nProceeded after Wave 2 planning failure without verification.",
          usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, totalTokens: 150 },
        };
      },
      runExecutor: async (req) => ({
        status: "completed",
        text: `## Key Findings\n- ${req.executor.callsign} initial report.`,
        usage: { inputTokens: 60, outputTokens: 40, cachedInputTokens: 0, totalTokens: 100 },
        toolCalls: 1,
        error: null,
        certainty: null,
      }),
    },
    new AbortController().signal,
  );

  const verificationWavesFired = outcome.view.waves.filter((w) => w.kind === "verify").length;
  const synthesisText = outcome.synthesis ?? "";
  return {
    id: "probe_h5_wave2_plan_timeout",
    status: outcome.status,
    waveKinds: outcome.view.waves.map((w) => w.kind),
    verificationWavesFired,
    proceededUnverifiedToSynthesis:
      outcome.status === "partial" &&
      verificationWavesFired === 0 &&
      synthesisText.length > 0,
  };
}

async function runDeterministicProbes(assertPreFix) {
  const catalog = buildTestCatalog();
  const h1 = runProbeH1(catalog);
  const h2 = runProbeH2(catalog);
  const h3 = await runProbeH3(catalog);
  const h4 = await runProbeH4(catalog);
  const h5 = await runProbeH5(catalog);

  const assertions = {
    h1MiddleEvidenceDropped: h1.middleEvidenceRecallPct === 0 && h1.dropPct > 70,
    h2RegexDroppedProseAndTokens:
      h2.cellgemmaCase.keyFindingsCount === 0 &&
      h2.cellgemmaCase.confidence === null &&
      h2.medgemmaCase.keyFindingsCount === 0 &&
      h2.uncertaintyLeakCount >= 1,
    h3AutoVerifyBypassedAndIssuesFoundIgnored:
      h3.coldStartBypass.verificationWavesFired === 0 &&
      h3.issuesFoundIgnored.refinementWavesFired === 0,
    h4FallbackConcatenatesRawArtifacts: h4.fallbackUsesRawConcat === true && h4.status === "partial",
    h5Wave2PlanTimeoutProceedsUnverified: h5.proceededUnverifiedToSynthesis === true,
  };

  if (assertPreFix) {
    for (const [name, passed] of Object.entries(assertions)) {
      assert.equal(passed, true, `Pre-fix baseline assertion failed: ${name}`);
    }
  }

  return {
    mode: "deterministic-probes",
    generatedAt: new Date().toISOString(),
    probes: { h1, h2, h3, h4, h5 },
    assertions,
    allAssertionsPassed: Object.values(assertions).every(Boolean),
  };
}

function runDbForensicAudit(dbPath) {
  const resolvedPath = resolve(dbPath);
  if (!existsSync(resolvedPath)) {
    throw new Error(`SQLite database not found at ${resolvedPath}`);
  }
  const db = new DatabaseSync(resolvedPath, { readOnly: true });
  try {
    const tableNames = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestrator%' ORDER BY name")
      .all()
      .map((r) => r.name);

    const tableCounts = {};
    for (const name of tableNames) {
      const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${name}`).get();
      tableCounts[name] = Number(row?.cnt ?? 0);
    }

    const rows = db
      .prepare(
        "SELECT id, status, prompt, config, blueprint, state, synthesis, failure, created_at, started_at, ended_at FROM orchestrator_runs ORDER BY created_at ASC",
      )
      .all();

    const runs = rows.map((row) => {
      const config = JSON.parse(row.config);
      const state = JSON.parse(row.state);
      const blackboard = Array.isArray(state.blackboard) ? state.blackboard : [];
      const waves = Array.isArray(state.waves) ? state.waves : [];
      const cap = blackboard.length <= 4 ? 2600 : blackboard.length <= 8 ? 1600 : 1000;
      const totalBlackboardChars = blackboard.reduce((acc, a) => acc + String(a.content ?? "").length, 0);
      const keptAtCapChars = blackboard.reduce((acc, a) => acc + Math.min(String(a.content ?? "").length, cap), 0);
      const droppedPct =
        totalBlackboardChars > 0
          ? Number((((totalBlackboardChars - keptAtCapChars) / totalBlackboardChars) * 100).toFixed(1))
          : 0;

      const artifacts = blackboard.map((a) => {
        const contentLen = String(a.content ?? "").length;
        const uncertainties = Array.isArray(a.uncertainties) ? a.uncertainties : [];
        return {
          artifactId: a.artifactId,
          wave: a.wave,
          callsign: a.callsign,
          modelId: a.modelId,
          mode: a.mode,
          contentChars: contentLen,
          keptAtCapChars: Math.min(contentLen, cap),
          keyFindingsCount: Array.isArray(a.keyFindings) ? a.keyFindings.length : 0,
          claimsCount: Array.isArray(a.claims) ? a.claims.length : 0,
          uncertaintiesCount: uncertainties.length,
          uncertaintyConfidenceLeak: uncertainties.some((u) => /\bconfidence\b/i.test(String(u))),
          confidence: a.confidence ?? null,
          verdict: a.verdict ?? null,
          verifiedArtifactId: a.verifiedArtifactId ?? null,
          certaintyLowRatio: a.certainty?.lowConfidenceRatio ?? null,
          certaintyEntropyNats: a.certainty?.meanEntropyNats ?? null,
          certaintyShouldVerify: a.certainty?.shouldVerify ?? null,
        };
      });

      const failedDispatches = waves.flatMap((w) =>
        (Array.isArray(w.dispatches) ? w.dispatches : [])
          .filter((d) => d.status !== "completed")
          .map((d) => ({
            wave: w.wave,
            callsign: d.callsign,
            modelId: d.modelId,
            status: d.status,
            durationMs: d.durationMs ?? null,
            error: d.error ?? null,
          })),
      );

      const synth = typeof row.synthesis === "string" ? row.synthesis : "";
      const synthHeadings = synth
        .split(/\r?\n/)
        .filter((line) => /^#{1,4}\s+/.test(line.trim()))
        .slice(0, 12);

      return {
        runId: row.id,
        idPrefix: String(row.id).slice(0, 8),
        status: row.status,
        createdAt: row.created_at,
        strategy: config.strategy ?? null,
        verificationPolicy: config.verificationPolicy ?? null,
        maxWaves: config.maxWaves ?? null,
        orchestratorModel: config.orchestrator?.modelId ?? null,
        executors: (Array.isArray(config.executors) ? config.executors : []).map((e) => ({
          modelId: e.modelId,
          mode: e.executionMode ?? null,
        })),
        waveSummary: waves.map((w) => ({
          wave: w.wave,
          kind: w.kind,
          dispatchCount: Array.isArray(w.dispatches) ? w.dispatches.length : 0,
        })),
        artifactCount: blackboard.length,
        perArtifactCap: cap,
        totalBlackboardChars,
        keptAtCapChars,
        droppedPct,
        artifacts,
        failedDispatches,
        failure: row.failure ?? null,
        synthesisChars: synth.length,
        synthesisHeadings: synthHeadings,
      };
    });

    return {
      mode: "db-forensic-audit",
      dbPath: resolvedPath,
      generatedAt: new Date().toISOString(),
      tableCounts,
      runCount: runs.length,
      runs,
    };
  } finally {
    db.close();
  }
}

function resolveBearerToken(tokenFilePath) {
  const envToken = process.env.ANCILLA_TOKEN;
  if (envToken && envToken.trim().length > 0) {
    return envToken.trim();
  }
  const candidate = resolve(tokenFilePath || DEFAULT_TOKEN_FILE);
  if (existsSync(candidate)) {
    const raw = readFileSync(candidate, "utf8").trim();
    if (raw.length > 0) return raw;
  }
  return null;
}

async function runLiveProbe(baseUrl, options) {
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const token = resolveBearerToken(options.tokenFile);
  const headers = token ? { Authorization: `Bearer ${token}` } : {};

  const healthRes = await fetch(`${normalizedBase}/api/health`, {
    headers,
    signal: AbortSignal.timeout(5_000),
  });
  const healthJson = await healthRes.json();

  let modelsStatus = null;
  let modelsCount = null;
  let presetsCount = null;
  let hardwareSummary = null;
  let availableModels = [];
  let calibrationStatus = null;
  let calibrationCount = null;
  if (token) {
    const modelsRes = await fetch(`${normalizedBase}/api/orchestrator/models`, {
      headers,
      signal: AbortSignal.timeout(10_000),
    });
    modelsStatus = modelsRes.status;
    if (modelsRes.ok) {
      const modelsJson = await modelsRes.json();
      availableModels = Array.isArray(modelsJson.models) ? modelsJson.models.filter((m) => m.available) : [];
      modelsCount = Array.isArray(modelsJson.models) ? modelsJson.models.length : null;
      presetsCount = Array.isArray(modelsJson.presets) ? modelsJson.presets.length : null;
      hardwareSummary = modelsJson.hardware
        ? {
            gpuCount: modelsJson.hardware.gpuCount ?? null,
            totalGpuVramMiB: modelsJson.hardware.totalGpuVramMiB ?? null,
            hostCount: Array.isArray(modelsJson.hardware.hosts) ? modelsJson.hardware.hosts.length : null,
          }
        : null;
    }
    const calRes = await fetch(`${normalizedBase}/api/orchestrator/calibration`, {
      headers,
      signal: AbortSignal.timeout(5_000),
    });
    calibrationStatus = calRes.status;
    if (calRes.ok) {
      const calJson = await calRes.json();
      calibrationCount = Array.isArray(calJson.calibrations)
        ? calJson.calibrations.length
        : Array.isArray(calJson.records)
          ? calJson.records.length
          : Array.isArray(calJson)
            ? calJson.length
            : null;
    }
  }

  let liveRunResult = null;
  if (options.liveRun) {
    if (!token) {
      throw new Error("Cannot run --live-run without a bearer token (ANCILLA_TOKEN or --token-file).");
    }
    let sessionId = options.sessionId || null;
    if (!sessionId) {
      const sessRes = await fetch(`${normalizedBase}/api/sessions`, { headers, signal: AbortSignal.timeout(5_000) });
      if (sessRes.ok) {
        const sessJson = await sessRes.json();
        const list = Array.isArray(sessJson.sessions) ? sessJson.sessions : Array.isArray(sessJson) ? sessJson : [];
        if (list.length > 0 && list[0]?.sessionId) sessionId = list[0].sessionId;
      }
    }
    const lead = availableModels.find((m) => m.profile?.canOrchestrate) ?? availableModels[0];
    const execs = availableModels.filter((m) => m.modelId !== lead?.modelId).slice(0, 2);
    if (!sessionId || !lead || execs.length === 0) {
      throw new Error("Live run requires an active session (--session-id) and >= 2 available models.");
    }
    const commandId = `baseline-trace-${Date.now()}`;
    const createRes = await fetch(`${normalizedBase}/api/orchestrator/runs`, {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        commandId,
        sessionId,
        prompt: "Read-only baseline diagnostic: summarize two key risks of naive multi-agent truncation in 4 bullets.",
        config: {
          orchestrator: { providerId: lead.providerId, accountId: lead.accountId ?? null, modelId: lead.modelId },
          executors: execs.map((e) => ({
            providerId: e.providerId,
            accountId: e.accountId ?? null,
            modelId: e.modelId,
            executionMode: "read-only",
          })),
          strategy: "adaptive",
          verificationPolicy: "auto",
          workspaceAccess: "read-only",
          maxWaves: 3,
        },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const createdJson = await createRes.json().catch(() => ({}));
    const runId = createdJson?.run?.runId ?? null;
    let finalRun = createdJson?.run ?? null;
    if (createRes.ok && runId) {
      const deadline = Date.now() + 180_000;
      while (Date.now() < deadline && (finalRun?.status === "queued" || finalRun?.status === "running")) {
        await delay(2_000);
        const pollRes = await fetch(`${normalizedBase}/api/orchestrator/runs?sessionId=${encodeURIComponent(sessionId)}`, {
          headers,
          signal: AbortSignal.timeout(10_000),
        });
        if (pollRes.ok) {
          const pollJson = await pollRes.json();
          const match = (pollJson.runs ?? []).find((r) => r.runId === runId);
          if (match) finalRun = match;
        }
      }
    }
    liveRunResult = {
      httpStatus: createRes.status,
      runId,
      status: finalRun?.status ?? null,
      waveCount: Array.isArray(finalRun?.waves) ? finalRun.waves.length : null,
      artifactCount: Array.isArray(finalRun?.blackboard) ? finalRun.blackboard.length : null,
      synthesisChars: typeof finalRun?.synthesis === "string" ? finalRun.synthesis.length : 0,
    };
  }

  return {
    mode: "live-http-diagnostic",
    baseUrl: normalizedBase,
    tokenProvided: Boolean(token),
    generatedAt: new Date().toISOString(),
    health: {
      httpStatus: healthRes.status,
      body: healthJson,
    },
    orchestratorModels: {
      httpStatus: modelsStatus,
      modelsCount,
      presetsCount,
      hardwareSummary,
    },
    calibration: {
      httpStatus: calibrationStatus,
      recordCount: calibrationCount,
    },
    liveRunResult,
  };
}

function formatHumanSummary(report) {
  const lines = [`=== Ancilla Orchestrator Baseline Trace (${report.mode}) ===`];
  if (report.mode === "deterministic-probes") {
    const { h1, h2, h3, h4, h5 } = report.probes;
    lines.push(
      `[H1] Blackboard truncation: ${h1.totalContentChars} -> ${h1.expectedCapKeptChars} chars (${h1.dropPct}% dropped), middle recall = ${h1.middleEvidenceRecallPct}% (${h1.middleFactsRetainedInSynth}/${h1.middleFactsPlanted})`,
      `[H2] Regex extraction: cellgemma(kf=${h2.cellgemmaCase.keyFindingsCount}, conf=${h2.cellgemmaCase.confidence}), medgemma(kf=${h2.medgemmaCase.keyFindingsCount}), confidence leak count = ${h2.uncertaintyLeakCount}`,
      `[H3] Verification bypass: cold-start adaptive+auto verify waves = ${h3.coldStartBypass.verificationWavesFired}; forced issues-found refine waves = ${h3.issuesFoundIgnored.refinementWavesFired}`,
      `[H4] Fallback synthesis: status=${h4.status}, raw concatenation=${h4.fallbackUsesRawConcat}`,
      `[H5] Wave-2 plan timeout: status=${h5.status}, verify waves=${h5.verificationWavesFired}, proceededUnverified=${h5.proceededUnverifiedToSynthesis}`,
      `All pre-fix baseline assertions passed: ${report.allAssertionsPassed}`,
    );
  } else if (report.mode === "db-forensic-audit") {
    lines.push(
      `DB: ${report.dbPath}`,
      `Tables: runs=${report.tableCounts.orchestrator_runs ?? 0}, calibration=${report.tableCounts.orchestrator_calibration ?? 0}, harbor=${report.tableCounts.orchestrator_harbor_runs ?? 0}`,
    );
    for (const run of report.runs) {
      lines.push(
        `- ${run.idPrefix} (${run.status}, ${run.strategy}/${run.verificationPolicy}/maxW=${run.maxWaves}): BB=${run.totalBlackboardChars} -> ${run.keptAtCapChars} chars (${run.droppedPct}% dropped), artifacts=${run.artifactCount}, synth=${run.synthesisChars} chars`,
      );
    }
  } else {
    lines.push(
      `Live baseUrl: ${report.baseUrl} | tokenProvided=${report.tokenProvided}`,
      `Health: ${report.health.httpStatus} ${JSON.stringify(report.health.body)}`,
      `Models: status=${report.orchestratorModels.httpStatus}, models=${report.orchestratorModels.modelsCount}`,
    );
  }
  return lines.join("\n");
}

async function main() {
  const { values } = parseArgs({
    args: normalizeArgv(process.argv.slice(2)),
    options: {
      json: { type: "boolean", default: false },
      "assert-pre-fix": { type: "boolean", default: false },
      out: { type: "string" },
      db: { type: "string" },
      live: { type: "string" },
      "live-run": { type: "boolean", default: false },
      "session-id": { type: "string" },
      "token-file": { type: "string" },
      help: { type: "boolean", default: false },
    },
    strict: true,
  });

  if (values.help) {
    printHelp();
    return;
  }

  let report;
  if (values.db) {
    report = runDbForensicAudit(values.db);
  } else if (values.live) {
    report = await runLiveProbe(values.live, {
      tokenFile: values["token-file"],
      liveRun: values["live-run"],
      sessionId: values["session-id"],
    });
  } else {
    report = await runDeterministicProbes(values["assert-pre-fix"]);
  }

  const output = values.json ? JSON.stringify(report, null, 2) : formatHumanSummary(report);
  if (values.out) {
    const outPath = resolve(values.out);
    writeFileSync(outPath, `${output}\n`, "utf8");
  }
  console.log(output);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
