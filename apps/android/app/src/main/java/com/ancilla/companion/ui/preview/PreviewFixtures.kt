package com.ancilla.companion.ui.preview

import com.ancilla.companion.core.assistant.ProfileDefaults
import com.ancilla.companion.core.model.ConversationMeta
import com.ancilla.companion.core.model.Goal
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
    )

    val settingsReadyState = pairedVoiceEmptyState.copy(
        activeTab = CompanionTab.SETTINGS,
        memoryCount = 28,
        goals = listOf(
            Goal(id = "g1", text = "Ship M6 Android UI polish", status = "active"),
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
