import {
  MIXED_WORKLOAD_SPECS,
  OrchestratorChangeChannel,
  VirtualBenchClock,
  aggregateMixedWorkloadRuns,
  compileTeamBlueprint,
  createSimulatedHarborTxnManager,
  deterministicSeedJitter,
  inferAgentCapabilityProfile,
  makeModelRefKey,
  normalizeOrchestratorConfig,
  runOrchestratorEngine,
  type ExecutorRunRequest,
  type ExecutorRunResult,
  type MixedWorkloadBenchmarkReport,
  type MixedWorkloadId,
  type MixedWorkloadMode,
  type MixedWorkloadRunMetrics,
  type OrchestratorAgentSelection,
  type OrchestratorCatalogEntry,
  type OrchestratorCatalogSnapshot,
  type OrchestratorConfig,
  type OrchestratorControlRequest,
  type OrchestratorControlResponse,
  type OrchestratorHardwareInfo,
  type OrchestratorPremise,
  type OrchestratorRunView,
  type OrchestratorTaskProfile,
  type OrchestratorTeamBlueprint,
  type PlacementLeaseGrant,
} from "@ancilla/daemon";
import type { FleetHardwareSummary, FleetHttpProbeResponse } from "../companion/fleet.js";
import {
  BoundedFleetPoller,
  HostCircuitBreakerRegistry,
  type RegisteredMeshPeerTarget,
} from "../companion/fleetPoller.js";
import { ServerPlacementCoordinator } from "./placement.js";

function buildClusterBenchmarkCatalog(): {
  catalog: OrchestratorCatalogEntry[];
  calderonHardware: OrchestratorHardwareInfo;
  orchestrator: OrchestratorAgentSelection;
} {
  const mk = (params: {
    providerId: OrchestratorCatalogEntry["providerId"];
    accountId: string | null;
    accountLabel: string;
    modelId: string;
    canonicalId: string;
    locality: "local" | "tailnet" | "cloud";
    estimatedVramMiB?: number;
    parallelSlots?: number;
    hasVision?: boolean;
    supportsTools?: boolean;
    contextLimit?: number;
    isMoe?: boolean;
  }): OrchestratorCatalogEntry => ({
    refKey: makeModelRefKey(params.providerId, params.accountId, params.modelId),
    providerId: params.providerId,
    providerDisplayName: params.providerId === "api" ? "Ancilla Mesh" : params.providerId.toUpperCase(),
    accountId: params.accountId,
    accountLabel: params.accountLabel,
    modelId: params.modelId,
    canonicalId: params.canonicalId,
    displayLabel: params.modelId,
    description: null,
    locality: params.locality,
    available: true,
    unavailableReason: null,
    isCanonicalDuplicate: false,
    aliasFor: null,
    profile: inferAgentCapabilityProfile({
      providerId: params.providerId,
      modelId: params.modelId,
      displayLabel: params.modelId,
      contextLimit: params.contextLimit ?? 131_072,
      supportsTools: params.supportsTools ?? true,
      hasVision: params.hasVision,
      estimatedVramMiB: params.estimatedVramMiB ?? null,
      parallelSlots: params.parallelSlots ?? null,
      isMoe: params.isMoe,
      locality: params.locality,
    }),
  });

  const catalog: OrchestratorCatalogEntry[] = [
    mk({
      providerId: "muse",
      accountId: null,
      accountLabel: "Muse Cloud",
      modelId: "muse-wonder-full-1.0",
      canonicalId: "muse-wonder-full-1.0",
      locality: "cloud",
      contextLimit: 1_000_000,
    }),
    mk({
      providerId: "codex",
      accountId: null,
      accountLabel: "Codex Cloud",
      modelId: "gpt-6.2-astra",
      canonicalId: "gpt-6.2-astra",
      locality: "cloud",
      contextLimit: 400_000,
    }),
    mk({
      providerId: "api",
      accountId: "api-mesh-local",
      accountLabel: "Calderon (2x RTX 4090)",
      modelId: "qwen4-uncensored",
      canonicalId: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF",
      locality: "local",
      estimatedVramMiB: 20_832,
      parallelSlots: 2,
      hasVision: true,
      isMoe: true,
    }),
    mk({
      providerId: "api",
      accountId: "api-mesh-local",
      accountLabel: "Calderon (2x RTX 4090)",
      modelId: "medgemma",
      canonicalId: "unsloth/medgemma-26b-gguf",
      locality: "local",
      estimatedVramMiB: 26_358,
      parallelSlots: 2,
      hasVision: true,
      isMoe: true,
    }),
    mk({
      providerId: "api",
      accountId: "api-mesh-local",
      accountLabel: "Calderon (2x RTX 4090)",
      modelId: "cellgemma",
      canonicalId: "google/cellgemma-7b",
      locality: "local",
      estimatedVramMiB: 14_746,
      parallelSlots: 1,
      hasVision: false,
      supportsTools: false,
    }),
    mk({
      providerId: "api",
      accountId: "api-mesh-local",
      accountLabel: "Calderon (2x RTX 4090)",
      modelId: "qwen4-9b",
      canonicalId: "unsloth/qwen4-9b-gguf",
      locality: "local",
      estimatedVramMiB: 8_284,
      parallelSlots: 2,
      hasVision: false,
    }),
    mk({
      providerId: "api",
      accountId: "api-mesh-r15a22e08",
      accountLabel: "R15A22E08 (RTX 5070)",
      modelId: "qwen4-9b",
      canonicalId: "unsloth/qwen4-9b-gguf",
      locality: "tailnet",
      estimatedVramMiB: 8_284,
      parallelSlots: 2,
      hasVision: false,
    }),
  ];

  const calderonHardware: OrchestratorHardwareInfo = {
    gpuCount: 2,
    totalGpuVramMiB: 49_128,
    gpus: [
      { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 18, memoryTotalMiB: 24_564, temperatureC: 54, utilizationPct: 4 },
      { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 44, memoryTotalMiB: 24_564, temperatureC: 56, utilizationPct: 5 },
    ],
  };

  return {
    catalog,
    calderonHardware,
    orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" },
  };
}

function pinBlueprintTo3e02b96Baseline(bp: OrchestratorTeamBlueprint): OrchestratorTeamBlueprint {
  const pinned = structuredClone(bp);
  const localAgentKeys = new Set(
    pinned.executors.filter((e) => e.profile.isLocalWeight).map((e) => e.agentKey),
  );
  const localHostGroups = pinned.gpuSchedule.cohostGroups.filter((grp) =>
    grp.agentKeys.some((k) => localAgentKeys.has(k)),
  );
  for (const grp of pinned.gpuSchedule.cohostGroups) {
    if (
      grp.canonicalModelId.toLowerCase().includes("qwen4-35b") ||
      grp.canonicalModelId.toLowerCase().includes("medgemma")
    ) {
      grp.maxGroupParallel = 1;
      grp.serializationReason = "multimodal vision encoder & KV prefill contention on shared local model";
    }
    grp.cohostGroupId = null;
  }
  const gpuCount = pinned.gpuSchedule.gpuCount;
  const totalGpuVramMiB = pinned.gpuSchedule.totalGpuVramMiB;
  const effectiveCapacity = totalGpuVramMiB > 0 ? Math.max(0, totalGpuVramMiB - 2_048) : 0;
  const sumLocalVram = localHostGroups.reduce((acc, g) => acc + g.estimatedVramMiB, 0);
  const canAllCohost =
    localHostGroups.length <= 1 || (effectiveCapacity > 0 && sumLocalVram <= effectiveCapacity && gpuCount >= 2);
  for (const grp of localHostGroups) {
    grp.canCohostWithAll = canAllCohost;
  }
  pinned.gpuSchedule.localBatchingActive = localHostGroups.length > 1 && !canAllCohost;
  pinned.gpuSchedule.estimatedPeakLocalVramMiB = canAllCohost
    ? sumLocalVram
    : localHostGroups.reduce((max, g) => Math.max(max, g.estimatedVramMiB), 0);
  delete pinned.gpuSchedule.cohostPacks;
  return pinned;
}

async function runClusterSingleWorkload(
  workloadId: MixedWorkloadId,
  mode: MixedWorkloadMode,
  seed: number,
): Promise<MixedWorkloadRunMetrics> {
  const benchStartMs = Date.now();
  const clock = new VirtualBenchClock(benchStartMs);
  const { catalog, calderonHardware, orchestrator } = buildClusterBenchmarkCatalog();
  const isBaseline = mode === "baseline-3e02b96";
  const channel = new OrchestratorChangeChannel();
  const txnManager =
    workloadId === "WL1_mixed_modes_and_harbor" || workloadId === "WL6_lead_bypass_peer_handoff"
      ? createSimulatedHarborTxnManager(clock, { harborLatencyMs: 18 })
      : undefined;

  let executors: OrchestratorAgentSelection[];
  // The workloads compare placement of Lead-planned waves, so the Lead plans them.
  let executionRegime: OrchestratorConfig["executionRegime"] = "coordinated-team";
  let taskProfile: OrchestratorTaskProfile | undefined;
  let initialPremises: OrchestratorPremise[] | undefined;

  if (workloadId === "WL1_mixed_modes_and_harbor") {
    executors = [
      { agentKey: "exec_qwen35", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-uncensored", executionMode: "workspace-write" },
      { agentKey: "exec_qwen35_b", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-uncensored", executionMode: "read-only" },
      { agentKey: "exec_cell", providerId: "api", accountId: "api-mesh-local", modelId: "cellgemma", executionMode: "pure-inference" },
      { agentKey: "exec_astra", providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
    ];
  } else if (workloadId === "WL2_biomed_burst_and_contention") {
    executors = [
      { agentKey: "exec_med_a", providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "pure-inference" },
      { agentKey: "exec_med_b", providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "pure-inference" },
      { agentKey: "exec_cell", providerId: "api", accountId: "api-mesh-local", modelId: "cellgemma", executionMode: "pure-inference" },
      { agentKey: "exec_q9b", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-9b", executionMode: "pure-inference" },
    ];
  } else if (workloadId === "WL3_thermal_stale_host_loss") {
    executors = [
      { agentKey: "exec_q9b_local", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-9b", executionMode: "pure-inference" },
      { agentKey: "exec_q9b_peer", providerId: "api", accountId: "api-mesh-r15a22e08", modelId: "qwen4-9b", executionMode: "pure-inference" },
      { agentKey: "exec_qwen35", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-uncensored", executionMode: "pure-inference" },
    ];
  } else if (workloadId === "WL4_intra_wave_dag_and_atms") {
    executors = [
      { agentKey: "exec_med", providerId: "api", accountId: "api-mesh-local", modelId: "medgemma", executionMode: "pure-inference" },
      { agentKey: "exec_astra", providerId: "codex", accountId: null, modelId: "gpt-6.2-astra", executionMode: "read-only" },
      { agentKey: "exec_q9b", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-9b", executionMode: "pure-inference" },
    ];
    initialPremises = [
      {
        id: "ev:clinical-guideline",
        kind: "evidence",
        label: "Clinical Guideline v1",
        status: "valid",
        version: 1,
        epoch: 1,
        digest: "guideline-v1",
        correlationGroup: "source:guideline",
        volatile: true,
        failurePrior: 0.7,
        estimatedBlastCostTokens: 1200,
        updatedAt: "2026-12-13T00:00:00.000Z",
      },
    ];
  } else if (workloadId === "WL5_lead_bypass_direct_single") {
    executors = [
      { agentKey: "exec_q9b", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-9b", executionMode: "read-only" },
    ];
    executionRegime = "direct-single";
    taskProfile = {
      coupling: "sequential",
      expectedSteps: 1,
      requiresTools: true,
      requiresSpecialist: false,
    };
  } else {
    executors = [
      { agentKey: "exec_qwen35", providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-uncensored", executionMode: "workspace-write" },
      { agentKey: "exec_cell", providerId: "api", accountId: "api-mesh-local", modelId: "cellgemma", executionMode: "pure-inference" },
    ];
    executionRegime = "peer-handoff";
    taskProfile = {
      coupling: "sequential",
      expectedSteps: 2,
      requiresTools: true,
      requiresSpecialist: true,
    };
  }

  const rawBlueprint = compileTeamBlueprint({
    orchestrator,
    executors,
    catalog,
    hardware: calderonHardware,
    strategy: "adaptive",
    workspaceAccess: txnManager ? "workspace-write" : "read-only",
  });
  const blueprint = isBaseline ? pinBlueprintTo3e02b96Baseline(rawBlueprint) : rawBlueprint;

  const config = normalizeOrchestratorConfig(
    {
      orchestrator,
      executors,
      strategy: "adaptive",
      executionRegime,
      verificationPolicy: "off",
      workspaceAccess: txnManager ? "workspace-write" : "read-only",
      harborPolicy: txnManager ? "strict" : "off",
      txnIsolation: txnManager ? "auto" : "off",
      maxWaves: 4,
      maxParallel: 6,
      executorTimeoutMs: 30_000,
      orchestratorTimeoutMs: 30_000,
      recoveryPolicy: "adaptive",
    },
    Boolean(txnManager),
  );

  // Cluster telemetry & fault state
  let gpu0TempC = workloadId === "WL3_thermal_stale_host_loss" ? 84 : 55;
  const gpu1TempC = 57;
  let peerOnline = true;
  let peerTelemetryStale = workloadId === "WL3_thermal_stale_host_loss";
  let externalAssistantBusyOnCalderon9b = workloadId === "WL2_biomed_burst_and_contention";

  const peerTargets: RegisteredMeshPeerTarget[] = [
    {
      accountId: "api-mesh-r15a22e08",
      hostId: "r15a22e08",
      hostname: "R15A22E08",
      origin: "http://127.0.0.1:18788",
    },
  ];

  const breakerRegistry = new HostCircuitBreakerRegistry({ now: () => clock.nowMs });
  const fleetPoller = new BoundedFleetPoller({
    now: () => clock.nowMs,
    breakerRegistry,
    listRegisteredMeshPeers: () => peerTargets,
    getLocalHardware: async (): Promise<FleetHardwareSummary> => ({
      hostname: "calderon",
      platform: "linux",
      arch: "x64",
      cpuCount: 16,
      totalMemoryMiB: 65_536,
      freeMemoryMiB: 48_000,
      sampledAt: clock.nowMs,
      telemetryAgeMs: 0,
      gpus: [
        { index: 0, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 18, memoryTotalMiB: 24_564, utilizationPct: gpu0TempC >= 80 ? 96 : 12, temperatureC: gpu0TempC },
        { index: 1, name: "NVIDIA GeForce RTX 4090", memoryUsedMiB: 44, memoryTotalMiB: 24_564, utilizationPct: 8, temperatureC: gpu1TempC },
      ],
    }),
    probe: async (url: string): Promise<FleetHttpProbeResponse | null> => {
      if (!peerOnline) return null;
      const ageMs = peerTelemetryStale ? 120_000 : 12;
      // Once explicitly probed on refresh (non-initial), peer reports fresh telemetry
      if (url.includes("/api/mesh/info")) {
        const body = JSON.stringify({
          ok: true,
          hostname: "R15A22E08",
          hardware: {
            hostname: "R15A22E08",
            platform: "win32",
            arch: "x64",
            cpuCount: 16,
            totalMemoryMiB: 32_768,
            freeMemoryMiB: 22_000,
            gpus: [
              { index: 0, name: "NVIDIA GeForce RTX 5070", memoryUsedMiB: 120, memoryTotalMiB: 12_288, utilizationPct: 10, temperatureC: 56 },
            ],
          },
          models: ["qwen4-9b"],
          modelDetails: {
            "qwen4-9b": { parallelSlots: 2, estimatedVramMiB: 8_284, hasVision: false },
          },
        });
        const resp: FleetHttpProbeResponse = {
          status: 200,
          body,
          headers: { "x-ancilla-telemetry-age-ms": String(ageMs) },
        };
        peerTelemetryStale = false;
        return resp;
      }
      return { status: 200, body: "{}", headers: {} };
    },
  });

  await fleetPoller.pollNow({ forceRefresh: true });

  const catalogSnapshot: OrchestratorCatalogSnapshot = {
    updatedAt: clock.nowMs,
    models: catalog,
    hardware: fleetPoller.getClusterHardwareInfo(),
    presets: [],
  };

  let coordinator: ServerPlacementCoordinator | undefined;
  let assistantContentionLease: PlacementLeaseGrant | null = null;

  if (!isBaseline) {
    coordinator = new ServerPlacementCoordinator({
      getCatalog: async () => catalogSnapshot,
      getCachedCatalog: () => catalogSnapshot,
      fleetPoller,
      breakerRegistry,
      listRegisteredPeers: () => peerTargets,
      now: () => clock.nowMs,
    });
  }

  // Schedule workload faults and contention deterministically on VirtualBenchClock
  if (workloadId === "WL2_biomed_burst_and_contention") {
    if (coordinator) {
      // Reserve 2 slots on Calderon qwen4-9b for an active assistant turn until t=85ms
      assistantContentionLease = await coordinator.acquireLease({
        runId: "assistant-turn",
        dispatchId: "asst-1",
        epoch: 1,
        hint: {
          canonicalModelId: "unsloth/qwen4-9b-gguf",
          requiresVisionInputs: false,
          estimatedVramMiB: 8_284,
          preferredAccountId: "api-mesh-local",
          allowCrossHostOverflow: false,
        },
        candidates: [
          { providerId: "api", accountId: "api-mesh-local", modelId: "qwen4-9b", executionMode: "pure-inference" },
        ],
        timeoutMs: 10_000,
      });
    }
    clock.scheduleAt(benchStartMs + 85, () => {
      externalAssistantBusyOnCalderon9b = false;
      if (assistantContentionLease) {
        const toRelease = assistantContentionLease;
        assistantContentionLease = null;
        void toRelease.release("ok");
      }
    });
  }

  if (workloadId === "WL3_thermal_stale_host_loss") {
    clock.scheduleAt(benchStartMs + 25, () => {
      peerOnline = false;
    });
  }

  let paidLeadCalls = 0;
  let paidLeadTokens = 0;
  let planStep = 0;
  let totalBusySlotTimeMs = 0;
  let spurious409Count = 0;
  let thermalEvents = 0;
  let thermalAvoided = 0;
  let injectedAtmsChange = false;
  const retriedOnce = new Set<string>();

  try {
    const outcome = await clock.runUntil(
      runOrchestratorEngine(
        {
          runId: `cluster-bench-${workloadId}-${mode}-${seed}`,
          sessionId: `sess-${seed}`,
          prompt: `Cluster mixed benchmark workload ${workloadId} (${mode})`,
          config,
          blueprint,
          workspaceSnapshot: null,
          threadContext: null,
          hasWorkspace: Boolean(txnManager),
          createdAt: "2026-12-13T00:00:00.000Z",
          stopWritesSynthesis: false,
          ...(taskProfile ? { taskProfile } : {}),
          ...(initialPremises ? { initialPremises } : {}),
        },
        {
          now: () => clock.nowMs,
          changeSource: channel,
          txnManager,
          placementCoordinator: coordinator,
          onUpdate: () => undefined,
          onCheckpoint: async () => undefined,
          callOrchestrator: async (req: OrchestratorControlRequest): Promise<OrchestratorControlResponse> => {
            paidLeadCalls += 1;
            await clock.sleep(15, req.signal);
            if (req.kind === "synthesize") {
              const usage = { inputTokens: 800, outputTokens: 250, cachedInputTokens: 0, totalTokens: 1050 };
              paidLeadTokens += usage.totalTokens;
              return { text: "## Synthesis\nCluster mixed workload completed.", usage };
            }
            planStep += 1;
            const usage = { inputTokens: 500, outputTokens: 160, cachedInputTokens: 0, totalTokens: 660 };
            paidLeadTokens += usage.totalTokens;

            if (workloadId === "WL1_mixed_modes_and_harbor" && planStep === 1) {
              return {
                usage,
                text: JSON.stringify({
                  thought: "Mixed workspace-write + read-only + pure-inference.",
                  action: "dispatch",
                  waveGoal: "WL1 Mixed Wave",
                  dispatches: [
                    { agentKey: "exec_qwen35", taskTitle: "Patch math module", instructions: "Write fix", mode: "workspace-write" },
                    { agentKey: "exec_qwen35_b", taskTitle: "Inspect logs", instructions: "Read-only text audit", mode: "read-only" },
                    { agentKey: "exec_cell", taskTitle: "Biomed markers", instructions: "Score markers", mode: "pure-inference" },
                    { agentKey: "exec_astra", taskTitle: "Cloud review", instructions: "Review specs", mode: "read-only" },
                  ],
                }),
              };
            }
            if (workloadId === "WL2_biomed_burst_and_contention" && planStep === 1) {
              return {
                usage,
                text: JSON.stringify({
                  thought: "Biomed burst under assistant GPU contention.",
                  action: "dispatch",
                  waveGoal: "WL2 Biomed Burst",
                  dispatches: [
                    { agentKey: "exec_q9b", taskTitle: "Fast summary", instructions: "Summarize tables", mode: "pure-inference" },
                    { agentKey: "exec_med_a", taskTitle: "Clinical text A", instructions: "Analyze cohort A (text-only)", mode: "pure-inference" },
                    { agentKey: "exec_med_b", taskTitle: "Clinical text B", instructions: "Analyze cohort B (text-only)", mode: "pure-inference" },
                    { agentKey: "exec_cell", taskTitle: "Single-cell oracle", instructions: "Annotate clusters", mode: "pure-inference" },
                  ],
                }),
              };
            }
            if (workloadId === "WL3_thermal_stale_host_loss" && planStep === 1) {
              return {
                usage,
                text: JSON.stringify({
                  thought: "Place across Calderon and R15A22E08 under thermal spike and host loss.",
                  action: "dispatch",
                  waveGoal: "WL3 Cluster Faults",
                  dispatches: [
                    { agentKey: "exec_q9b_local", taskTitle: "Local 9B A", instructions: "Task A", mode: "pure-inference" },
                    { agentKey: "exec_q9b_peer", taskTitle: "Peer 9B B", instructions: "Task B", mode: "pure-inference" },
                    { agentKey: "exec_qwen35", taskTitle: "Local 35B", instructions: "Task C", mode: "pure-inference" },
                  ],
                }),
              };
            }
            if (workloadId === "WL4_intra_wave_dag_and_atms") {
              if (isBaseline && planStep === 1) {
                return {
                  usage,
                  text: JSON.stringify({
                    thought: "Baseline Wave 1 without intra-wave DAG",
                    action: "dispatch",
                    waveGoal: "WL4 Base W1",
                    dispatches: [
                      { agentKey: "exec_med", taskTitle: "Slow local clinical", instructions: "Slow clinical pass", mode: "pure-inference" },
                      { agentKey: "exec_astra", taskTitle: "Fast cloud extract", instructions: "Extract summary", mode: "read-only" },
                    ],
                  }),
                };
              }
              if (isBaseline && planStep === 2) {
                return {
                  usage,
                  text: JSON.stringify({
                    thought: "Baseline Wave 2 dependent dispatch after Wave 1 barrier",
                    action: "dispatch",
                    waveGoal: "WL4 Base W2",
                    dispatches: [
                      { agentKey: "exec_q9b", taskTitle: "Dependent local summary", instructions: "Build on extract", mode: "pure-inference", dependsOnArtifacts: ["A1"], premiseIds: ["ev:clinical-guideline"] },
                    ],
                  }),
                };
              }
              if (!isBaseline && planStep === 1) {
                return {
                  usage,
                  text: JSON.stringify({
                    thought: "Upgraded Wave 1 with intra-wave DAG",
                    action: "dispatch",
                    waveGoal: "WL4 Upgraded W1",
                    dispatches: [
                      { agentKey: "exec_med", taskTitle: "Slow local clinical", instructions: "Slow clinical pass", mode: "pure-inference" },
                      { agentKey: "exec_astra", taskTitle: "Fast cloud extract", instructions: "Extract summary", mode: "read-only" },
                      { agentKey: "exec_q9b", taskTitle: "Dependent local summary", instructions: "Build on extract", mode: "pure-inference", dependsOnDispatchIndices: [1], premiseIds: ["ev:clinical-guideline"] },
                    ],
                  }),
                };
              }
            }
            return {
              usage,
              text: JSON.stringify({
                thought: "Complete.",
                action: "synthesize",
                waveGoal: "Synthesize",
                dispatches: [],
                synthesisGuidance: null,
              }),
            };
          },
          runExecutor: async (req: ExecutorRunRequest): Promise<ExecutorRunResult> => {
            const jitter = deterministicSeedJitter(seed, `${req.executor.agentKey}:${req.taskTitle}`);
            const hostId = req.placement?.hostId ?? (req.executor.accountId === "api-mesh-r15a22e08" ? "r15a22e08" : "calderon");
            const assignedGpus = req.placement?.gpuIds ?? (isBaseline && req.executor.modelId === "qwen4-uncensored" ? [0, 1] : [0]);

            // Thermal evaluation for Calderon GPUs when GPU 0 is at 84C
            if (workloadId === "WL3_thermal_stale_host_loss" && hostId === "calderon" && req.executor.modelId === "qwen4-9b") {
              thermalEvents += 1;
              if (!assignedGpus.includes(0) && gpu0TempC >= 80) {
                thermalAvoided += 1;
              }
            }

            // Simulate WL2 unreserved 409 contention in baseline-3e02b96
            if (
              isBaseline &&
              workloadId === "WL2_biomed_burst_and_contention" &&
              req.executor.modelId === "qwen4-9b" &&
              externalAssistantBusyOnCalderon9b
            ) {
              spurious409Count += 1;
              await clock.sleep(85, req.signal);
              return {
                status: "failed",
                text: "",
                usage: null,
                toolCalls: 0,
                error: "HTTP 409 runtime_busy: Calderon GPU slot occupied by assistant turn",
                failureKind: "busy",
              };
            }

            // Simulate WL3 peer host-down fault on R15A22E08 mid-dispatch (after t_rel=25ms host loss)
            let preElapsedMs = 0;
            if (workloadId === "WL3_thermal_stale_host_loss" && hostId === "r15a22e08") {
              if (peerOnline) {
                await clock.sleep(15, req.signal);
                preElapsedMs = 15;
              }
              if (!peerOnline) {
                await clock.sleep(isBaseline ? 140 - preElapsedMs : 8, req.signal);
                if (isBaseline) {
                  return {
                    status: "failed",
                    text: "",
                    usage: null,
                    toolCalls: 0,
                    error: "fetch failed: ECONNRESET (R15A22E08 unreachable)",
                    failureKind: "host-down",
                  };
                }
                return {
                  status: "failed",
                  text: "",
                  usage: null,
                  toolCalls: 0,
                  error: "Endpoint returned HTTP 503: R15A22E08 unreachable",
                  failureKind: "host-down",
                };
              }
            }

            // Simulate WL4 transient network reset on cloud extract
            if (workloadId === "WL4_intra_wave_dag_and_atms" && req.executor.agentKey === "exec_astra" && !retriedOnce.has(req.dispatchId)) {
              retriedOnce.add(req.dispatchId);
              await clock.sleep(15, req.signal);
              return { status: "failed", text: "", usage: null, toolCalls: 0, error: "fetch failed: ECONNRESET" };
            }

            let baseMs = 90;
            if (req.executor.modelId === "medgemma") baseMs = 240;
            else if (req.executor.modelId === "qwen4-uncensored") baseMs = 150;
            else if (req.executor.modelId === "cellgemma") baseMs = 70;
            else if (req.executor.modelId === "qwen4-9b") baseMs = hostId === "r15a22e08" ? 75 : 55;
            else if (req.executor.modelId === "gpt-6.2-astra") baseMs = 45;

            const dur = Math.max(20, baseMs + jitter);
            const remainingDur = Math.max(1, dur - preElapsedMs);
            totalBusySlotTimeMs += dur;
            await clock.sleep(remainingDur, req.signal);

            if (workloadId === "WL4_intra_wave_dag_and_atms" && req.taskTitle === "Dependent local summary" && !injectedAtmsChange) {
              injectedAtmsChange = true;
              channel.push({
                eventId: `ev-cluster-wl4-${seed}`,
                kind: "evidence",
                premiseId: "ev:clinical-guideline",
                action: "update",
                summary: "Guideline updated to v2.",
                newDigest: "guideline-v2",
                timestamp: new Date(clock.nowMs).toISOString(),
              });
            }

            return {
              status: "completed",
              text: `### Key Findings\n- ${req.taskTitle} on ${hostId} gpu[${assignedGpus.join(",")}] completed.\n### Confidence\nhigh`,
              usage: { inputTokens: 200, outputTokens: 80, cachedInputTokens: 0, totalTokens: 280 },
              toolCalls: req.mode === "pure-inference" ? 0 : 2,
              error: null,
            };
          },
        },
        new AbortController().signal,
      ),
    );

    const makespanMs = Math.max(1, clock.nowMs - benchStartMs);
    const allDispatches = outcome.view.waves.flatMap((w) => w.dispatches);
    const completedDispatches = allDispatches.filter((d) => d.status === "completed").length;
    const failedDispatches = allDispatches.filter((d) => d.status === "failed" || d.status === "timed_out").length;
    const hostFailoverCount = allDispatches.filter(
      (d) => d.retried === true && Boolean(d.placementReason?.startsWith("failover-breaker:")),
    ).length;
    const circuitOpenHosts =
      breakerRegistry.getStatus("r15a22e08").state === "open" ? ["r15a22e08"] : [];
    const throughputDispatchesPerSec = Number(((completedDispatches / makespanMs) * 1000).toFixed(3));
    const maxSlots = Math.max(1, Math.min(config.maxParallel, Math.max(2, executors.length)));
    const slotUtilization = Number(Math.min(1, totalBusySlotTimeMs / (makespanMs * maxSlots)).toFixed(4));

    const overheadValues = allDispatches
      .map((d) => d.decisionOverheadMs)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    const decisionOverheadMs =
      overheadValues.length > 0
        ? Number((overheadValues.reduce((a, b) => a + b, 0) / overheadValues.length).toFixed(3))
        : 0;
    const maxDecisionOverheadMs =
      overheadValues.length > 0 ? Number(Math.max(...overheadValues).toFixed(3)) : 0;

    const harborChecks = txnManager ? txnManager.getHarborChecks() : [];
    const harborPassRate =
      harborChecks.length > 0
        ? harborChecks.filter((h) => h.status === "passed").length / harborChecks.length
        : 1;
    const atmsEpochConsistent =
      (outcome.view.resilience?.validUnderLatestState ?? false) === true &&
      outcome.status === "completed";
    const thermalAvoidanceRate =
      thermalEvents > 0 ? Number((thermalAvoided / thermalEvents).toFixed(4)) : 1;

    return {
      workloadId,
      mode,
      seed,
      makespanMs,
      throughputDispatchesPerSec,
      slotUtilization,
      decisionOverheadMs,
      maxDecisionOverheadMs,
      validCompletion: outcome.status === "completed" && completedDispatches >= 1,
      harborPassRate,
      atmsEpochConsistent,
      spurious409Count,
      thermalAvoidanceRate,
      paidLeadCalls,
      paidLeadTokens,
      completedDispatches,
      failedDispatches,
      ...(hostFailoverCount > 0 ? { hostFailoverCount } : {}),
      ...(circuitOpenHosts.length > 0 ? { circuitOpenHosts } : {}),
    };
  } finally {
    if (assistantContentionLease) {
      await assistantContentionLease.release("cancelled").catch(() => undefined);
    }
    coordinator?.close();
    fleetPoller.stop();
  }
}

export async function runClusterMixedWorkloadBenchmark(
  options: { seeds?: number } = {},
): Promise<MixedWorkloadBenchmarkReport> {
  const seeds = Math.max(1, Math.trunc(options.seeds ?? 3));
  const runs: MixedWorkloadRunMetrics[] = [];
  for (const spec of MIXED_WORKLOAD_SPECS) {
    for (let s = 1; s <= seeds; s += 1) {
      runs.push(await runClusterSingleWorkload(spec.id, "baseline-3e02b96", s));
      runs.push(await runClusterSingleWorkload(spec.id, "upgraded", s));
    }
  }
  return aggregateMixedWorkloadRuns({
    suite: "cluster",
    seeds,
    specs: MIXED_WORKLOAD_SPECS,
    runs,
  });
}
