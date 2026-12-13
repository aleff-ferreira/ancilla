package com.ancilla.companion.ui.preview

import com.ancilla.companion.core.assistant.ProfileDefaults
import com.ancilla.companion.core.model.CompanionActiveDefaultProvider
import com.ancilla.companion.core.model.CompanionFleetSnapshot
import com.ancilla.companion.core.model.CompanionProviderSummary
import com.ancilla.companion.core.model.CompanionProvidersResponse
import com.ancilla.companion.core.model.ConversationMeta
import com.ancilla.companion.core.model.FleetGpuInfoView
import com.ancilla.companion.core.model.FleetHardwareSummaryView
import com.ancilla.companion.core.model.FleetMachineView
import com.ancilla.companion.core.model.FleetModelDetailsView
import com.ancilla.companion.core.model.FleetModelServerView
import com.ancilla.companion.core.model.Goal
import com.ancilla.companion.core.model.OrchestratorBudgetSummary
import com.ancilla.companion.core.model.OrchestratorConvergenceSummary
import com.ancilla.companion.core.model.OrchestratorDispatchSummary
import com.ancilla.companion.core.model.OrchestratorExecutorSummary
import com.ancilla.companion.core.model.OrchestratorHarborSummary
import com.ancilla.companion.core.model.OrchestratorLeadSummary
import com.ancilla.companion.core.model.OrchestratorResilienceSummary
import com.ancilla.companion.core.model.OrchestratorRunSummary
import com.ancilla.companion.core.model.OrchestratorWaveSummary
import com.ancilla.companion.core.model.PendingApprovalItem
import com.ancilla.companion.core.model.SessionEventDelta
import com.ancilla.companion.core.model.SessionSummary
import com.ancilla.companion.core.model.UtteranceRecord
import com.ancilla.companion.core.model.VoiceProtocol
import com.ancilla.companion.core.models.ModelDownloadState
import com.ancilla.companion.core.models.ModelManifest
import com.ancilla.companion.core.models.ModelStorageSummary
import com.ancilla.companion.core.network.ConnectionMode
import com.ancilla.companion.core.network.ConnectionSnapshot
import com.ancilla.companion.core.security.PairedCredentials
import com.ancilla.companion.core.voice.VoiceDiagnosticsSnapshot
import com.ancilla.companion.core.voice.VoiceEngineState
import com.ancilla.companion.ui.CompanionTab
import com.ancilla.companion.ui.CompanionUiState

object PreviewFixtures {
    private val readySummary = ModelStorageSummary(
        installedIds = setOf(
            ModelManifest.ID_SILERO_VAD,
            ModelManifest.ID_ZIPFORMER_EN_2023_06,
            ModelManifest.ID_SUPERTONIC_TTS,
            ModelManifest.ID_QWEN3_0_6B,
        ),
        activeAsrId = ModelManifest.ID_ZIPFORMER_EN_2023_06,
        activeLlmId = ModelManifest.ID_QWEN3_0_6B,
        usedBytes = 832_000_000L,
        freeBytes = 17_280_000_000L,
    )

    private val sampleCreds = PairedCredentials(
        deviceId = "dev_a55_preview",
        deviceToken = "tok_preview",
        serverId = "srv_desktop_home",
        lanUrls = listOf("https://192.168.1.42:37701"),
        remoteUrl = "https://ancilla-demo.trycloudflare.com",
        certPinSha256 = "sha256/RJO2zKImTKCRaExamplePinValue",
        pairedAt = 1_764_200_000_000L,
    )

    val pairedVoiceEmptyState = CompanionUiState(
        isHydrated = true,
        isPaired = true,
        credentials = sampleCreds,
        connection = ConnectionSnapshot(
            mode = ConnectionMode.LAN,
            activeUrl = "https://192.168.1.42:37701",
        ),
        profile = ProfileDefaults.DEFAULT_PROFILE,
        modelSummary = readySummary,
        voiceDiagnostics = VoiceDiagnosticsSnapshot(
            offlineMedianMs = 1850L,
            connectedMedianMs = 84L,
            aecEnabled = true,
            activeAsrLabel = ModelManifest.ZIPFORMER_EN_2023_06.label,
            activeTtsLabel = ModelManifest.SUPERTONIC_TTS.label,
            activeLlmLabel = ModelManifest.QWEN3_0_6B.label,
            activeBackendLabel = "CPU",
        ),
    )

    val listeningWithTranscriptState = pairedVoiceEmptyState.copy(
        offlineCallActive = true,
        callState = VoiceProtocol.CallState.LISTENING,
        voiceEngineState = VoiceEngineState.LISTENING,
        partialTranscript = "Check if my morning notes synced",
        activeConversationId = "cv_135f8c51",
        conversations = listOf(
            ConversationMeta(
                id = "cv_135f8c51",
                title = "Morning Roast & Tasks",
                project = "ancilla",
                museSession = "sess_1",
                updatedAt = System.currentTimeMillis() - 180_000L,
                turns = 4,
            ),
        ),
        utterances = listOf(
            UtteranceRecord(
                id = 1L,
                conversationId = "cv_135f8c51",
                turn = 1,
                role = "user",
                source = "voice",
                text = "Remember I prefer dark roast coffee.",
                at = System.currentTimeMillis() - 120_000L,
                serverSeq = 14L,
            ),
            UtteranceRecord(
                id = 2L,
                conversationId = "cv_135f8c51",
                turn = 2,
                role = "assistant",
                source = "voice",
                text = "Noted — I saved your preference for dark roast coffee.",
                heard = "Noted — I saved",
                interrupted = 1,
                at = System.currentTimeMillis() - 90_000L,
                pendingSync = true,
            ),
        ),
    )

    val approvalAndUnprovisionedState = CompanionUiState(
        isHydrated = true,
        isPaired = true,
        connection = ConnectionSnapshot(mode = ConnectionMode.OFFLINE),
        modelSummary = ModelStorageSummary(
            installedIds = emptySet(),
            activeAsrId = ModelManifest.ID_ZIPFORMER_EN_2023_06,
            activeLlmId = ModelManifest.ID_QWEN3_0_6B,
            usedBytes = 0L,
            freeBytes = 12_000_000_000L,
        ),
        pendingApprovals = listOf(
            PendingApprovalItem(
                id = "appr-1",
                source = "authorization_hub",
                kind = "launch",
                title = "Open https://example.com",
                detail = "curl -I https://example.com --max-time 10",
                allowLabel = "Allow Once",
                denyLabel = "Deny Tool",
                createdAt = 1_000L,
            ),
        ),
    )

    val threadsPopulatedState = pairedVoiceEmptyState.copy(
        activeTab = CompanionTab.THREADS,
        activeConversationId = "cv_1",
        conversations = listOf(
            ConversationMeta(
                id = "cv_1",
                title = "Morning Roast & Tasks",
                project = "ancilla",
                museSession = "sess_1",
                updatedAt = System.currentTimeMillis() - 120_000L,
                turns = 6,
            ),
            ConversationMeta(
                id = "cv_2",
                title = "Weekend Travel Ideas",
                updatedAt = System.currentTimeMillis() - 7_200_000L,
                turns = 2,
            ),
        ),
        sessions = listOf(
            SessionSummary(
                id = "sess_1",
                title = "Ancilla Desktop Workspace",
                providerId = "gemini",
                status = "running",
                lastSeq = 42L,
            ),
            SessionSummary(
                id = "sess_2",
                title = "Notes Vault Sync",
                providerId = "local",
                status = "idle",
                lastSeq = 18L,
            ),
        ),
        selectedSessionId = "sess_1",
        selectedSessionEvents = listOf(
            SessionEventDelta(sessionId = "sess_1", seq = 41L, method = "tool.result"),
            SessionEventDelta(sessionId = "sess_1", seq = 42L, method = "assistant.delta"),
        ),
        orchestratorRuns = listOf(
            OrchestratorRunSummary(
                runId = "orch_thread_preview",
                sessionId = "sess_1",
                sessionTitle = "Ancilla Desktop Workspace",
                status = "running",
                phase = "verifying",
                wave = 2,
                maxWaves = 4,
                convergence = OrchestratorConvergenceSummary(score = 86.0, status = "converging"),
            ),
        ),
    )

    val sampleOrchestratorRuns = listOf(
        OrchestratorRunSummary(
            runId = "orch_live_01",
            sessionId = "sess_1",
            sessionTitle = "Ancilla Desktop Workspace",
            status = "running",
            phase = "verifying",
            prompt = "Audit companion TLS pinning, verify Harbor E_strict tests, and refine Android Run Monitor layout.",
            wave = 2,
            maxWaves = 4,
            topologyName = "Adversarial Cross-Verification",
            strategy = "adaptive",
            lead = OrchestratorLeadSummary(
                displayLabel = "Gemini 2.5 Pro",
                providerId = "gemini",
                locality = "cloud",
            ),
            executors = listOf(
                OrchestratorExecutorSummary(
                    agentKey = "exec-1",
                    callsign = "Forge",
                    displayLabel = "Gemini 2.5 Pro",
                    providerId = "gemini",
                    locality = "cloud",
                    mode = "workspace-write",
                ),
                OrchestratorExecutorSummary(
                    agentKey = "exec-2",
                    callsign = "Sentinel",
                    displayLabel = "MedGemma 27B",
                    providerId = "api",
                    locality = "tailnet",
                    mode = "visual",
                    hasVision = true,
                ),
                OrchestratorExecutorSummary(
                    agentKey = "exec-3",
                    callsign = "Verifier",
                    displayLabel = "Local Qwen3 32B",
                    providerId = "api",
                    locality = "local",
                    mode = "read-only",
                ),
            ),
            waves = listOf(
                OrchestratorWaveSummary(
                    wave = 1,
                    kind = "dispatch",
                    goal = "Implement companion endpoints and Android Run Monitor",
                    dispatches = listOf(
                        OrchestratorDispatchSummary(
                            dispatchId = "d1",
                            callsign = "Forge",
                            displayLabel = "Gemini 2.5 Pro",
                            mode = "workspace-write",
                            status = "completed",
                            activity = "Added sanitized companion routes and Run Monitor canvas",
                            toolCalls = 6,
                        ),
                    ),
                ),
                OrchestratorWaveSummary(
                    wave = 2,
                    kind = "verify",
                    goal = "Independent cross-family verification & Harbor E_strict check",
                    dispatches = listOf(
                        OrchestratorDispatchSummary(
                            dispatchId = "d2",
                            callsign = "Verifier",
                            displayLabel = "Local Qwen3 32B",
                            mode = "read-only",
                            status = "running",
                            activity = "Inspecting least-privilege device token isolation...",
                            toolCalls = 3,
                            verdict = "verified",
                        ),
                    ),
                ),
            ),
            synergiesTriggered = listOf("Adversarial Cross-Verification", "Hybrid Cloud-Local", "Multimodal Vision"),
            convergence = OrchestratorConvergenceSummary(
                score = 86.0,
                status = "converging",
                recommendation = "ready-to-synthesize",
                verificationCoverage = 0.9,
                agreementScore = 0.88,
                diversityScore = 0.82,
            ),
            resilience = OrchestratorResilienceSummary(
                stateEpoch = 2,
                activeRegime = "coordinated-team",
                validUnderLatestState = true,
                recoveryCount = 1,
            ),
            txnMode = "git-worktree",
            harborSummary = OrchestratorHarborSummary(
                stage = "E_strict",
                status = "passed",
                passedTests = 24,
                executedTests = 24,
                baselineTests = 24,
                durationMs = 4210L,
            ),
            budgetLedger = OrchestratorBudgetSummary(
                totalTokens = 14_200L,
                estimatedCostUsd = 0.018,
            ),
            createdAt = "2026-12-12T19:45:00Z",
        ),
    )

    val sampleProviders = CompanionProvidersResponse(
        version = "0.48.3",
        activeDefault = CompanionActiveDefaultProvider(
            providerId = "gemini",
            accountLabel = "user@example.com",
            modelId = "gemini-2.5-pro",
        ),
        providers = listOf(
            CompanionProviderSummary(
                id = "gemini",
                displayName = "Gemini CLI",
                vendorName = "Google",
                subscriptionSummary = "Google AI Pro / Ultra",
                installed = true,
                autoProvision = true,
                supportsInAppLogin = true,
                authState = "authenticated",
                accountEmail = "user@example.com",
                planTier = "Google AI Ultra",
                accountCount = 1,
            ),
            CompanionProviderSummary(
                id = "api",
                displayName = "Direct API & Local Models",
                vendorName = "OpenAI-compatible / Local",
                installed = true,
                authState = "ready",
                authSummary = "2 local endpoints reachable",
                accountCount = 2,
            ),
        ),
    )

    val sampleFleet = CompanionFleetSnapshot(
        ok = true,
        tailscaleConnected = true,
        accountLogin = "user@example.com",
        tailnet = "user.ts.net",
        selfMachineId = "node-workstation",
        updatedAt = 1_764_200_000_000L,
        machines = listOf(
            FleetMachineView(
                id = "node-workstation",
                hostname = "workstation-rtx",
                tailscaleIp = "100.64.0.10",
                os = "linux",
                online = true,
                isSelf = true,
                hardware = FleetHardwareSummaryView(
                    hostname = "workstation-rtx",
                    platform = "linux",
                    arch = "x64",
                    cpuCount = 32,
                    totalMemoryMiB = 131_072,
                    freeMemoryMiB = 82_000,
                    gpus = listOf(
                        FleetGpuInfoView(
                            index = 0,
                            name = "NVIDIA GeForce RTX 4090",
                            memoryUsedMiB = 16_384,
                            memoryTotalMiB = 24_576,
                            utilizationPct = 42,
                            temperatureC = 58,
                        ),
                    ),
                ),
                modelServers = listOf(
                    FleetModelServerView(
                        id = "llama-8080",
                        kind = "llama-cpp",
                        label = "llama-server",
                        baseUrl = "http://100.64.0.10:8080",
                        reachable = true,
                        models = listOf("medgemma-27b-it", "qwen3-32b"),
                        activeModel = "medgemma-27b-it",
                        modelDetails = mapOf(
                            "medgemma-27b-it" to FleetModelDetailsView(
                                displayName = "MedGemma 27B",
                                hasVision = true,
                                parallelSlots = 4,
                                supportsTools = true,
                            ),
                        ),
                    ),
                ),
            ),
        ),
    )

    val runsActiveState = pairedVoiceEmptyState.copy(
        activeTab = CompanionTab.RUNS,
        orchestratorRuns = sampleOrchestratorRuns,
    )

    val settingsReadyState = pairedVoiceEmptyState.copy(
        activeTab = CompanionTab.SETTINGS,
        memoryCount = 28,
        providers = sampleProviders,
        fleet = sampleFleet,
        connection = ConnectionSnapshot(
            mode = ConnectionMode.LAN,
            activeUrl = "https://192.168.1.42:37701",
            serverVersion = "0.48.3",
            tunnelMode = "tailscale",
        ),
        goals = listOf(
            Goal(id = "g1", text = "Ship Android companion release parity", status = "active"),
        ),
        modelStates = mapOf(
            ModelManifest.ID_SILERO_VAD to ModelDownloadState.Installed,
            ModelManifest.ID_ZIPFORMER_EN_2023_06 to ModelDownloadState.Installed,
            ModelManifest.ID_SUPERTONIC_TTS to ModelDownloadState.Installed,
            ModelManifest.ID_QWEN3_0_6B to ModelDownloadState.Installed,
        ),
    )

    val settingsDownloadingState = settingsReadyState.copy(
        connection = ConnectionSnapshot(mode = ConnectionMode.OFFLINE),
        modelSummary = readySummary.copy(
            installedIds = setOf(ModelManifest.ID_SILERO_VAD),
        ),
        modelStates = mapOf(
            ModelManifest.ID_SILERO_VAD to ModelDownloadState.Installed,
            ModelManifest.ID_ZIPFORMER_EN_2023_06 to ModelDownloadState.Downloading(
                bytesDownloaded = 46_499_000L,
                totalBytes = 72_654_782L,
                fileIndex = 1,
                fileCount = 4,
            ),
            ModelManifest.ID_SUPERTONIC_TTS to ModelDownloadState.Verifying,
        ),
    )
}
