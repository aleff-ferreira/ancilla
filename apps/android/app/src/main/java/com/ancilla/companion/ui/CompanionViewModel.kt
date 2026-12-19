package com.ancilla.companion.ui

import android.app.Application
import android.os.Build
import com.ancilla.companion.core.assistant.ProfileDefaults
import com.ancilla.companion.core.assistant.VoicePromptBuilder
import com.ancilla.companion.core.data.ContinuityDatabase
import com.ancilla.companion.core.data.ContinuityStore
import com.ancilla.companion.core.data.SyncManager
import com.ancilla.companion.core.model.ApprovalsDecideRequest
import com.ancilla.companion.core.model.AssistantProfile
import com.ancilla.companion.core.model.CompanionFleetSnapshot
import com.ancilla.companion.core.model.CompanionJson
import com.ancilla.companion.core.model.CompanionProvidersResponse
import com.ancilla.companion.core.model.CompanionSseReducer
import com.ancilla.companion.core.model.ConversationMeta
import com.ancilla.companion.core.model.ConversationTurnRequest
import com.ancilla.companion.core.model.Goal
import com.ancilla.companion.core.model.LocalRuntimeStatusView
import com.ancilla.companion.core.model.OrchestratorRunSummary
import com.ancilla.companion.core.model.PairCompleteRequest
import com.ancilla.companion.core.model.PendingApprovalItem
import com.ancilla.companion.core.model.QrPairingPayload
import com.ancilla.companion.core.model.SessionEventDelta
import com.ancilla.companion.core.model.SessionSummary
import com.ancilla.companion.core.model.UtteranceRecord
import com.ancilla.companion.core.model.VoiceProtocol
import com.ancilla.companion.core.models.ModelArtifactSpec
import com.ancilla.companion.core.models.ModelDownloadState
import com.ancilla.companion.core.models.ModelDownloader
import com.ancilla.companion.core.models.ModelManifest
import com.ancilla.companion.core.models.ModelStorage
import com.ancilla.companion.core.models.ModelStorageSummary
import com.ancilla.companion.core.network.CompanionApiClient
import com.ancilla.companion.core.network.CompanionApiException
import com.ancilla.companion.core.network.ConnectionManager
import com.ancilla.companion.core.network.ConnectionMode
import com.ancilla.companion.core.network.ConnectionSnapshot
import com.ancilla.companion.core.network.EventStreamClient
import com.ancilla.companion.core.network.NetworkConnectivityObserver
import com.ancilla.companion.core.network.NsdDiscovery
import com.ancilla.companion.core.network.VoiceWebSocketClient
import com.ancilla.companion.core.network.VoiceWsEvent
import com.ancilla.companion.core.security.AndroidKeyStoreSecretStorage
import com.ancilla.companion.core.security.CredentialStore
import com.ancilla.companion.core.security.PairedCredentials
import com.ancilla.companion.core.voice.AncillaVoiceMetrics
import com.ancilla.companion.core.voice.AudioSpectrumAnalyzer
import com.ancilla.companion.core.voice.ContinuityLocalInferenceEngine
import com.ancilla.companion.core.voice.InferenceMessage
import com.ancilla.companion.core.voice.LiteRtLocalInferenceEngine
import com.ancilla.companion.core.voice.SherpaVoiceEngine
import com.ancilla.companion.core.voice.SpeechChunker
import com.ancilla.companion.core.voice.VoiceDiagnosticsSnapshot
import com.ancilla.companion.core.voice.VoiceEngineEvent
import com.ancilla.companion.core.voice.VoiceEngineState
import com.ancilla.companion.core.voice.VoiceLatencyMode
import com.ancilla.companion.core.voice.VoiceText
import com.ancilla.companion.ui.call.clampOutgoingTurnText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonPrimitive
import java.io.File
import java.io.IOException
import java.util.UUID

enum class CompanionTab {
    CALL,
    THREADS,
    RUNS,
    SETTINGS,
}

data class CompanionUiState(
    val isHydrated: Boolean = false,
    val isPaired: Boolean = false,
    val credentials: PairedCredentials? = null,
    val activeTab: CompanionTab = CompanionTab.CALL,
    val connection: ConnectionSnapshot = ConnectionSnapshot(),
    val discoveredLanUrls: List<String> = emptyList(),
    val profile: AssistantProfile = com.ancilla.companion.core.assistant.ProfileDefaults.DEFAULT_PROFILE,
    val goals: List<Goal> = emptyList(),
    val memoryCount: Int = 0,
    val conversations: List<ConversationMeta> = emptyList(),
    val activeConversationId: String = "default",
    val utterances: List<UtteranceRecord> = emptyList(),
    val sessions: List<SessionSummary> = emptyList(),
    val selectedSessionId: String? = null,
    val selectedSessionEvents: List<SessionEventDelta> = emptyList(),
    val pendingApprovals: List<PendingApprovalItem> = emptyList(),
    val orchestratorRuns: List<OrchestratorRunSummary> = emptyList(),
    val runsBusy: Boolean = false,
    val providers: CompanionProvidersResponse? = null,
    val providersBusy: Boolean = false,
    val fleet: CompanionFleetSnapshot? = null,
    val fleetBusy: Boolean = false,
    val localRuntime: LocalRuntimeStatusView? = null,
    val localRuntimeBusy: Boolean = false,
    val activeDesktopModel: String? = null,
    val autoReconnectEnabled: Boolean = true,
    val wsCallActive: Boolean = false,
    val offlineCallActive: Boolean = false,
    val callState: VoiceProtocol.CallState = VoiceProtocol.CallState.IDLE,
    val partialTranscript: String = "",
    val streamingAssistantText: String = "",
    val handoffMode: VoiceProtocol.HandoffMode = VoiceProtocol.HandoffMode.COEXIST,
    val pttDown: Boolean = false,
    val muted: Boolean = false,
    val voiceEngineState: VoiceEngineState = VoiceEngineState.IDLE,
    val endOfSpeechToFirstAudioMs: Long? = null,
    val voiceDiagnostics: VoiceDiagnosticsSnapshot = VoiceDiagnosticsSnapshot(),
    val modelStates: Map<String, ModelDownloadState> = emptyMap(),
    val modelSummary: ModelStorageSummary = ModelStorageSummary(
        installedIds = emptySet(),
        activeAsrId = ModelManifest.ID_ZIPFORMER_EN_2023_06,
        activeLlmId = ModelManifest.ID_QWEN3_0_6B,
        usedBytes = 0L,
        freeBytes = 0L,
    ),
    val pairingBusy: Boolean = false,
    val syncBusy: Boolean = false,
    val statusMessage: String? = null,
    val errorMessage: String? = null,
    val contextPreview: String? = null,
    val bargeInTick: Long = 0L,
)

object VoiceLevelSmoother {
    fun normalizeRms(rms: Float, speaking: Boolean): Float {
        if (!rms.isFinite()) return 0f
        val scaled = (rms * 6.5f).coerceIn(0f, 1f)
        return if (speaking) scaled.coerceAtLeast(0.18f) else scaled
    }

    fun smoothStep(previous: Float, target: Float): Float {
        val clampedTarget = if (target.isFinite()) target.coerceIn(0f, 1f) else 0f
        val clampedPrev = if (previous.isFinite()) previous.coerceIn(0f, 1f) else 0f
        return if (clampedTarget >= clampedPrev) {
            (clampedPrev * 0.42f + clampedTarget * 0.58f).coerceIn(0f, 1f)
        } else {
            (clampedPrev * 0.80f + clampedTarget * 0.20f).coerceIn(0f, 1f)
        }
    }

    fun pcm16LeRms(pcm: ByteArray): Float {
        if (pcm.size < 2) return 0f
        var sumSq = 0.0
        var count = 0
        var i = 0
        while (i + 1 < pcm.size) {
            val lo = pcm[i].toInt() and 0xFF
            val hi = pcm[i + 1].toInt()
            val sample = ((hi shl 8) or lo).toShort().toFloat() / 32768f
            sumSq += sample * sample
            count += 1
            i += 2
        }
        if (count == 0) return 0f
        return kotlin.math.sqrt(sumSq / count).toFloat().coerceIn(0f, 1f)
    }

    fun shortArrayRms(pcm: ShortArray): Float {
        if (pcm.isEmpty()) return 0f
        var sumSq = 0.0
        for (sample in pcm) {
            val f = sample.toFloat() / 32768f
            sumSq += f * f
        }
        return kotlin.math.sqrt(sumSq / pcm.size).toFloat().coerceIn(0f, 1f)
    }

    fun compute8BandSpectrum(pcm: ShortArray, sampleRate: Int = 16_000): FloatArray =
        AudioSpectrumAnalyzer.compute8BandFromPcm16(pcm, sampleRate)

    fun compute8BandSpectrum(samples: FloatArray, sampleRate: Int = 16_000): FloatArray =
        AudioSpectrumAnalyzer.compute8BandFromFloat(samples, sampleRate)

    fun smoothBandsStep(previous: FloatArray, target: FloatArray): FloatArray =
        AudioSpectrumAnalyzer.smoothBands(previous, target)
}

private data class ActiveOfflineTurn(
    val deviceId: String,
    val conversationId: String,
    val clientTurnId: String,
    val userText: String,
    val source: String,
    val originAt: Long,
    val partialReply: StringBuilder = StringBuilder(),
    @Volatile var persisted: Boolean = false,
)

class CompanionContainer(application: Application) {
    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    val secretStorage = AndroidKeyStoreSecretStorage(application)
    val credentialStore = CredentialStore(secretStorage)

    private val dbFile = File(application.noBackupFilesDir, "ancilla_continuity.db")
    val database = ContinuityDatabase(dbFile.absolutePath)
    val store = ContinuityStore(database)

    val apiClient = CompanionApiClient()
    val connectionManager = ConnectionManager(credentialStore, apiClient)
    val syncManager = SyncManager(store, connectionManager)
    val nsdDiscovery = NsdDiscovery(application)
    val networkObserver = NetworkConnectivityObserver(application)
    val voiceWsClient = VoiceWebSocketClient()
    val eventStreamClient = EventStreamClient()

    val modelStorage = ModelStorage(application)
    val voiceMetrics = AncillaVoiceMetrics()
    private val fallbackInference = ContinuityLocalInferenceEngine(store)
    val inferenceEngine = LiteRtLocalInferenceEngine(application, modelStorage, fallbackInference)
    val voiceEngine = SherpaVoiceEngine(application, modelStorage, voiceMetrics) {
        val wasGenerating = inferenceEngine.isGenerating
        inferenceEngine.cancel()
        wasGenerating || inferenceEngine.lastGenerationCancelled
    }
    val modelDownloader = ModelDownloader(modelStorage, appScope) {
        refreshModels()
    }

    private val _uiState = MutableStateFlow(CompanionUiState())
    val uiState: StateFlow<CompanionUiState> = _uiState.asStateFlow()

    private val _speechLevel = MutableStateFlow(0f)
    val speechLevel: StateFlow<Float> = _speechLevel.asStateFlow()

    private val _speechBands = MutableStateFlow(FloatArray(AudioSpectrumAnalyzer.BAND_COUNT))
    val speechBands: StateFlow<FloatArray> = _speechBands.asStateFlow()

    @Volatile
    private var wsAudioSampleRate: Int = 24_000

    @Volatile
    private var activeSpeakingUtteranceId: Long = 0L

    @Volatile
    private var activeOfflineTurnJob: Job? = null

    @Volatile
    private var pendingInterruptPersistJob: Job? = null

    @Volatile
    private var activeOfflineTurn: ActiveOfflineTurn? = null

    private val offlineTurnLock = Any()

    @Volatile
    private var lastTextTurnSubmitted: String = ""

    @Volatile
    private var lastTextTurnAtMs: Long = 0L

    @Volatile
    private var initialSyncJob: Job? = null

    @Volatile
    private var reconnectSyncJob: Job? = null

    @Volatile
    private var quietSyncJob: Job? = null

    @Volatile
    private var extrasSyncJob: Job? = null

    @Volatile
    private var unpairJob: Job? = null

    @Volatile
    private var pairingJob: Job? = null

    private val coordinator = ConversationSelectionCoordinator(
        scope = appScope,
        store = store,
        credentialStore = credentialStore,
        uiState = _uiState,
    )

    init {
        observeFlows()
        initialSyncJob = appScope.launch(Dispatchers.IO) {
            val autoReconnect = store.isAutoReconnectEnabled()
            _uiState.update { it.copy(autoReconnectEnabled = autoReconnect) }
            refreshFromStore()
            refreshModels()
            if (credentialStore.isPaired()) {
                nsdDiscovery.start()
                if (autoReconnect) {
                    networkObserver.start()
                }
                runReconnectAndSync()
            }
        }
    }

    suspend fun awaitInitialSync() {
        initialSyncJob?.join()
    }

    private fun observeFlows() {
        appScope.launch {
            connectionManager.snapshot.collect { snap ->
                _uiState.update { it.copy(connection = snap) }
            }
        }
        appScope.launch {
            nsdDiscovery.discoveredUrls.collect { urls ->
                _uiState.update { it.copy(discoveredLanUrls = urls) }
            }
        }
        appScope.launch {
            networkObserver.networkChanged.collect {
                val state = _uiState.value
                if (state.isPaired && state.autoReconnectEnabled && !state.syncBusy && !state.wsCallActive) {
                    if (state.connection.mode == ConnectionMode.OFFLINE || state.connection.mode == ConnectionMode.REMOTE) {
                        reconnectAndSync()
                    }
                }
            }
        }
        appScope.launch {
            voiceEngine.state.collect { st ->
                _uiState.update { it.copy(voiceEngineState = st) }
            }
        }
        appScope.launch {
            voiceEngine.metrics.collect { m ->
                _uiState.update { it.copy(endOfSpeechToFirstAudioMs = m.endOfSpeechToFirstAudioMs) }
            }
        }
        appScope.launch {
            voiceMetrics.snapshot.collect { diag ->
                _uiState.update { it.copy(voiceDiagnostics = diag) }
            }
        }
        appScope.launch(Dispatchers.IO) {
            modelDownloader.states.collect { mStates ->
                val summary = modelStorage.summary()
                _uiState.update {
                    it.copy(
                        modelStates = mStates,
                        modelSummary = summary,
                    )
                }
            }
        }
        appScope.launch {
            voiceEngine.events.collect { ev ->
                handleVoiceEngineEvent(ev)
            }
        }
        appScope.launch {
            voiceWsClient.connected.collect { connected ->
                _uiState.update { it.copy(wsCallActive = connected) }
            }
        }
        appScope.launch {
            voiceWsClient.events.collect { ev ->
                handleVoiceWsEvent(ev)
            }
        }
        appScope.launch {
            eventStreamClient.authRejected.collect { statusCode ->
                if (statusCode == 401 && _uiState.value.isPaired) {
                    eventStreamClient.stop()
                    connectionManager.markOffline("Device revoked on desktop")
                    _uiState.update {
                        it.copy(
                            errorMessage = "This device was revoked on Ancilla Desktop. Unpair and scan a new QR code to reconnect.",
                        )
                    }
                }
            }
        }
        appScope.launch {
            eventStreamClient.events.collect { frame ->
                val env = frame.envelope ?: return@collect
                var shouldSync = false
                var shouldRefreshProviders = false
                var shouldRefreshLocalRuntime = false
                var shouldRefreshFleet = false
                var runUpdate: OrchestratorRunSummary? = null
                var persistedRun: OrchestratorRunSummary? = null
                var hotspotReady = false
                var revokedId: String? = null
                _uiState.update { state ->
                    val reduced = CompanionSseReducer.reduce(state.pendingApprovals, env)
                    shouldSync = reduced.shouldSync
                    shouldRefreshProviders = reduced.shouldRefreshProviders
                    shouldRefreshLocalRuntime = reduced.shouldRefreshLocalRuntime
                    shouldRefreshFleet = reduced.shouldRefreshFleet
                    runUpdate = reduced.orchestratorRunUpdate
                    hotspotReady = reduced.hotspotReady
                    revokedId = reduced.revokedDeviceId
                    val enrichedRun = runUpdate?.let { incoming ->
                        if (incoming.sessionTitle.isNullOrBlank()) {
                            val existingTitle = state.orchestratorRuns
                                .firstOrNull { it.runId == incoming.runId }
                                ?.sessionTitle
                                ?: state.sessions.firstOrNull { it.id == incoming.sessionId }?.title?.takeIf { it.isNotBlank() }
                            if (existingTitle != null) incoming.copy(sessionTitle = existingTitle) else incoming
                        } else {
                            incoming
                        }
                    }
                    persistedRun = enrichedRun
                    val nextRuns = if (enrichedRun != null) {
                        mergeOrchestratorRuns(state.orchestratorRuns, enrichedRun)
                    } else {
                        state.orchestratorRuns
                    }
                    val nextRuntime = reduced.localRuntimeStatusUpdate ?: state.localRuntime
                    if (
                        reduced.pendingApprovals != state.pendingApprovals ||
                        nextRuns != state.orchestratorRuns ||
                        nextRuntime != state.localRuntime
                    ) {
                        state.copy(
                            pendingApprovals = reduced.pendingApprovals,
                            orchestratorRuns = nextRuns,
                            localRuntime = nextRuntime,
                        )
                    } else {
                        state
                    }
                }
                persistedRun?.let { run ->
                    appScope.launch(Dispatchers.IO) {
                        runCatching { store.upsertOrchestratorRun(run) }
                    }
                }
                if (revokedId != null && revokedId == _uiState.value.credentials?.deviceId) {
                    eventStreamClient.stop()
                    connectionManager.markOffline("Device revoked on desktop")
                    _uiState.update {
                        it.copy(
                            errorMessage = "This device was revoked on Ancilla Desktop. Unpair and scan a new QR code to reconnect.",
                        )
                    }
                    return@collect
                }
                if (hotspotReady) {
                    reconnectAndSync()
                } else {
                    if (shouldRefreshProviders) {
                        refreshProviders()
                    }
                    if (shouldRefreshLocalRuntime) {
                        refreshLocalRuntime(force = false)
                    }
                    if (shouldRefreshFleet) {
                        refreshFleet(force = true)
                    }
                    if (shouldSync) {
                        reconnectOrSyncQuietly()
                    }
                }
            }
        }
    }

    private fun mergeOrchestratorRuns(
        existing: List<OrchestratorRunSummary>,
        incoming: OrchestratorRunSummary,
    ): List<OrchestratorRunSummary> {
        val merged = existing.filterNot { it.runId == incoming.runId } + incoming
        return merged.sortedWith(
            compareByDescending<OrchestratorRunSummary> { it.isLive }
                .thenByDescending { it.createdAt }
                .thenByDescending { it.runId },
        ).take(30)
    }

    private fun handleVoiceEngineEvent(ev: VoiceEngineEvent) {
        when (ev) {
            is VoiceEngineEvent.PartialTranscript -> {
                _uiState.update { it.copy(partialTranscript = ev.text) }
            }

            is VoiceEngineEvent.FinalTranscript -> {
                _uiState.update {
                    it.copy(
                        partialTranscript = "",
                        callState = VoiceProtocol.CallState.THINKING,
                        errorMessage = null,
                    )
                }
                val convId = _uiState.value.activeConversationId
                launchOfflineContinuityTurn(
                    deviceId = null,
                    conversationId = convId,
                    userText = ev.text,
                    source = "voice",
                    originAt = ev.endOfSpeechAtMs,
                )
            }

            is VoiceEngineEvent.BargeInDetected -> {
                handleOfflineBargeIn(ev.heardPrefix)
            }

            is VoiceEngineEvent.SpeakStarted -> {
                _uiState.update {
                    it.copy(
                        callState = VoiceProtocol.CallState.SPEAKING,
                        endOfSpeechToFirstAudioMs = voiceEngine.metrics.value.endOfSpeechToFirstAudioMs,
                    )
                }
            }

            is VoiceEngineEvent.SpeakFinished -> {
                _speechLevel.value = 0f
                _speechBands.value = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)
                synchronized(offlineTurnLock) {
                    if (activeOfflineTurn?.clientTurnId == ev.utteranceId) {
                        activeOfflineTurn = null
                    }
                }
                _uiState.update { state ->
                    state.copy(
                        streamingAssistantText = "",
                        callState = if (state.offlineCallActive) {
                            VoiceProtocol.CallState.LISTENING
                        } else {
                            VoiceProtocol.CallState.IDLE
                        },
                    )
                }
            }

            is VoiceEngineEvent.Error -> {
                _speechLevel.value = 0f
                _speechBands.value = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)
                _uiState.update {
                    it.copy(
                        errorMessage = ev.message,
                        offlineCallActive = false,
                        callState = VoiceProtocol.CallState.IDLE,
                    )
                }
            }

            is VoiceEngineEvent.SpeechLevel -> {
                val target = VoiceLevelSmoother.normalizeRms(ev.rms, ev.speaking)
                _speechLevel.value = VoiceLevelSmoother.smoothStep(_speechLevel.value, target)
                val targetBands = if (!ev.speaking && ev.rms < 0.0005f) {
                    FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)
                } else {
                    ev.bands
                }
                _speechBands.value = VoiceLevelSmoother.smoothBandsStep(_speechBands.value, targetBands)
            }
        }
    }

    private fun handleOfflineBargeIn(heardPrefix: String) {
        _speechLevel.value = 0f
        _speechBands.value = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)
        val currentTurn = synchronized(offlineTurnLock) {
            activeOfflineTurn.also { activeOfflineTurn = null }
        }
        activeOfflineTurnJob?.cancel()
        activeOfflineTurnJob = null
        inferenceEngine.cancel()

        if (currentTurn != null) {
            pendingInterruptPersistJob = appScope.launch(Dispatchers.IO) {
                persistInterruptedTurn(currentTurn, heardPrefix)
                refreshFromStore()
            }
        }

        _uiState.update { state ->
            state.copy(
                streamingAssistantText = "",
                callState = if (state.offlineCallActive) {
                    VoiceProtocol.CallState.LISTENING
                } else {
                    VoiceProtocol.CallState.IDLE
                },
                statusMessage = if (heardPrefix.isNotBlank()) {
                    "Interrupted after: \"$heardPrefix\""
                } else {
                    "Interrupted reply"
                },
                bargeInTick = state.bargeInTick + 1L,
            )
        }
    }

    private fun persistInterruptedTurn(turn: ActiveOfflineTurn, heardPrefix: String) {
        synchronized(offlineTurnLock) {
            if (!turn.persisted) {
                val fullText = turn.partialReply.toString().trim().ifEmpty { heardPrefix.ifEmpty { "[interrupted]" } }
                store.queueOfflineTurn(
                    deviceId = turn.deviceId,
                    conversationId = turn.conversationId,
                    userText = turn.userText,
                    assistantText = fullText,
                    source = turn.source,
                    heard = heardPrefix,
                    interrupted = true,
                    originAt = turn.originAt,
                    clientTurnId = turn.clientTurnId,
                )
                turn.persisted = true
            } else {
                store.markTurnInterrupted(turn.clientTurnId, heardPrefix)
            }
        }
    }

    fun refreshModels() {
        modelDownloader.refreshStates()
        inferenceEngine.reloadIfModelChanged()
        voiceEngine.reloadModelsIfNeeded()
        voiceMetrics.updateCapabilities(
            asrLabel = modelStorage.resolveActiveAsr()?.spec?.label ?: "Not provisioned",
            ttsLabel = if (modelStorage.resolveSupertonicDir() != null) {
                ModelManifest.SUPERTONIC_TTS.label
            } else {
                "System TTS fallback"
            },
            llmLabel = modelStorage.resolveActiveLlm()?.spec?.label ?: "Continuity Recall",
            backendLabel = inferenceEngine.backendLabel,
        )
        _uiState.update {
            it.copy(
                modelStates = modelDownloader.states.value,
                modelSummary = modelStorage.summary(),
            )
        }
    }

    fun downloadRecommendedModels() {
        modelDownloader.downloadRecommendedPack()
    }

    fun downloadModel(spec: ModelArtifactSpec) {
        modelDownloader.startDownload(spec)
    }

    fun cancelModelDownload(modelId: String) {
        modelDownloader.cancelDownload(modelId)
    }

    fun deleteModel(spec: ModelArtifactSpec) {
        appScope.launch(Dispatchers.IO) {
            modelDownloader.deleteModel(spec)
            refreshModels()
        }
    }

    fun selectActiveLlm(id: String) {
        appScope.launch(Dispatchers.IO) {
            modelStorage.setActiveLlmId(id)
            refreshModels()
        }
    }

    fun selectActiveAsr(id: String) {
        appScope.launch(Dispatchers.IO) {
            modelStorage.setActiveAsrId(id)
            refreshModels()
        }
    }

    fun selectTab(tab: CompanionTab) {
        _uiState.update { it.copy(activeTab = tab, errorMessage = null) }
        if (connectionManager.currentEndpoint() != null) {
            when (tab) {
                CompanionTab.THREADS -> {
                    if (_uiState.value.localRuntime == null && !_uiState.value.localRuntimeBusy) {
                        refreshLocalRuntime(force = false)
                    }
                    if (_uiState.value.fleet == null && !_uiState.value.fleetBusy) {
                        refreshFleet(force = false)
                    }
                }
                CompanionTab.RUNS -> refreshOrchestratorRuns()
                CompanionTab.SETTINGS -> {
                    if (_uiState.value.providers == null && !_uiState.value.providersBusy) {
                        refreshProviders()
                    }
                    if (_uiState.value.fleet == null && !_uiState.value.fleetBusy) {
                        refreshFleet(force = false)
                    }
                    if (_uiState.value.localRuntime == null && !_uiState.value.localRuntimeBusy) {
                        refreshLocalRuntime(force = false)
                    }
                }
                else -> Unit
            }
        }
    }

    fun setAutoReconnectEnabled(enabled: Boolean) {
        _uiState.update { it.copy(autoReconnectEnabled = enabled) }
        appScope.launch(Dispatchers.IO) {
            runCatching { store.setAutoReconnectEnabled(enabled) }
        }
        if (enabled && _uiState.value.isPaired) {
            networkObserver.start()
        } else {
            networkObserver.stop()
        }
    }

    fun clearError() {
        _uiState.update { it.copy(errorMessage = null) }
    }

    fun clearStatus() {
        _uiState.update { it.copy(statusMessage = null) }
    }

    fun setHandoffMode(mode: VoiceProtocol.HandoffMode) {
        _uiState.update { it.copy(handoffMode = mode) }
    }

    fun selectConversation(conversationId: String) {
        coordinator.selectConversation(conversationId)
    }

    fun createNewConversation() {
        val newId = "mob-${UUID.randomUUID().toString().take(8)}"
        selectConversation(newId)
    }

    fun selectSession(sessionId: String) {
        if (_uiState.value.wsCallActive) {
            voiceWsClient.sendControl(VoiceProtocol.ClientMessage.Context(sessionId = sessionId))
        }
        appScope.launch(Dispatchers.IO) {
            val events = store.listSessionEvents(sessionId)
            _uiState.update {
                it.copy(
                    selectedSessionId = sessionId,
                    selectedSessionEvents = events,
                )
            }
        }
    }

    fun pairWithQrJson(rawJson: String, deviceName: String = defaultDeviceName()) {
        pairingJob?.cancel()
        val job = appScope.launch(Dispatchers.IO) {
            _uiState.update { it.copy(pairingBusy = true, errorMessage = null, statusMessage = null) }
            try {
                unpairJob?.join()
                currentCoroutineContext().ensureActive()
                val startEpoch = coordinator.pairEpoch.get()
                val payload = CompanionJson.decodeFromString(QrPairingPayload.serializer(), rawJson.trim())
                val candidates = (payload.lanUrls + listOfNotNull(payload.remoteUrl))
                    .map { it.trim().trimEnd('/') }
                    .filter { it.isNotEmpty() }
                    .distinct()
                require(candidates.isNotEmpty()) { "Pairing QR payload contains no server URL." }

                var lastErr: Throwable? = null
                var paired: PairedCredentials? = null
                for (url in candidates) {
                    currentCoroutineContext().ensureActive()
                    if (coordinator.pairEpoch.get() != startEpoch) return@launch
                    try {
                        val client = connectionManager.clientForPairingUrl(url, payload.certPinSha256)
                        val resp = apiClient.pairComplete(
                            baseUrl = url,
                            client = client,
                            requestBody = PairCompleteRequest(
                                pairCode = payload.pairCode,
                                name = deviceName.ifBlank { defaultDeviceName() },
                            ),
                        )
                        paired = PairedCredentials(
                            deviceId = resp.deviceId,
                            deviceToken = resp.deviceToken,
                            serverId = resp.serverId,
                            lanUrls = resp.lanUrls ?: payload.lanUrls,
                            remoteUrl = resp.remoteUrl ?: payload.remoteUrl,
                            certPinSha256 = resp.certPinSha256 ?: payload.certPinSha256,
                            pairedAt = System.currentTimeMillis(),
                        )
                        break
                    } catch (c: CancellationException) {
                        throw c
                    } catch (t: Throwable) {
                        lastErr = t
                    }
                }
                currentCoroutineContext().ensureActive()
                if (coordinator.pairEpoch.get() != startEpoch) return@launch
                val finalCreds = paired ?: throw (lastErr ?: IllegalStateException("Pairing failed"))
                coordinator.nextPairEpoch()
                credentialStore.save(finalCreds)
                nsdDiscovery.start()
                if (_uiState.value.autoReconnectEnabled) {
                    networkObserver.start()
                }
                refreshFromStore()
                _uiState.update {
                    it.copy(
                        pairingBusy = false,
                        statusMessage = "Paired with ${finalCreds.serverId}",
                    )
                }
                reconnectAndSync()
            } catch (c: CancellationException) {
                _uiState.update { it.copy(pairingBusy = false) }
                throw c
            } catch (t: Throwable) {
                _uiState.update {
                    it.copy(
                        pairingBusy = false,
                        errorMessage = t.message ?: "Invalid pairing payload",
                    )
                }
            }
        }
        pairingJob = job
    }

    fun pairManually(
        serverUrl: String,
        pairCode: String,
        certPinSha256: String?,
        deviceName: String = defaultDeviceName(),
    ) {
        val cleanUrl = serverUrl.trim().trimEnd('/')
        val cleanCode = pairCode.trim().uppercase()
        if (cleanUrl.isEmpty() || cleanCode.isEmpty()) {
            _uiState.update { it.copy(errorMessage = "Server URL and pair code are required.") }
            return
        }
        val isRemote = cleanUrl.startsWith("https://", ignoreCase = true) && certPinSha256.isNullOrBlank()
        val payload = QrPairingPayload(
            v = 1,
            serverId = "manual",
            pairCode = cleanCode,
            lanUrls = if (isRemote) emptyList() else listOf(cleanUrl),
            remoteUrl = if (isRemote) cleanUrl else null,
            certPinSha256 = certPinSha256?.trim()?.ifBlank { null },
            expiresAt = 0L,
        )
        pairWithQrJson(CompanionJson.encodeToString(QrPairingPayload.serializer(), payload), deviceName)
    }

    fun reconnectAndSync() {
        launchReconnectAndSync()
    }

    private fun launchReconnectAndSync(): Job {
        reconnectSyncJob?.cancel()
        val job = appScope.launch(Dispatchers.IO) {
            runReconnectAndSync()
        }
        reconnectSyncJob = job
        return job
    }

    private suspend fun runReconnectAndSync() {
        val epoch = coordinator.pairEpoch.get()
        _uiState.update { it.copy(syncBusy = true, errorMessage = null) }
        try {
            val ep = connectionManager.resolveAndConnect(_uiState.value.discoveredLanUrls)
            val creds = credentialStore.load()
            if (coordinator.pairEpoch.get() != epoch || creds == null) {
                if (coordinator.pairEpoch.get() == epoch) {
                    eventStreamClient.stop()
                    _uiState.update { it.copy(syncBusy = false) }
                }
                return
            }
            if (ep != null) {
                if (coordinator.pairEpoch.get() != epoch) return
                eventStreamClient.start(appScope, ep.baseUrl, ep.client, creds.deviceToken)
                val res = syncManager.sync(creds.deviceId)
                if (coordinator.pairEpoch.get() != epoch || !credentialStore.isPaired()) {
                    eventStreamClient.stop()
                    return
                }
                refreshFromStore()
                if (coordinator.pairEpoch.get() != epoch) return
                _uiState.update {
                    it.copy(
                        syncBusy = false,
                        statusMessage = "Synced (${ep.mode.name}): pushed ${res.pushedCount}, seq ${res.pulledServerSeq}",
                    )
                }
                launchCompanionExtrasRefresh(epoch)
            } else {
                eventStreamClient.stop()
                if (coordinator.pairEpoch.get() != epoch) return
                _uiState.update {
                    it.copy(
                        syncBusy = false,
                        statusMessage = "Offline mode active",
                    )
                }
            }
        } catch (c: CancellationException) {
            throw c
        } catch (apiErr: CompanionApiException) {
            if (coordinator.pairEpoch.get() == epoch) {
                if (apiErr.statusCode == 401) {
                    eventStreamClient.stop()
                    connectionManager.markOffline("Device revoked on desktop")
                    _uiState.update {
                        it.copy(
                            syncBusy = false,
                            errorMessage = "This device was revoked on Ancilla Desktop. Unpair and scan a new QR code to reconnect.",
                        )
                    }
                } else {
                    _uiState.update {
                        it.copy(
                            syncBusy = false,
                            errorMessage = apiErr.message ?: "Sync failed (${apiErr.statusCode})",
                        )
                    }
                }
            }
        } catch (t: Throwable) {
            if (coordinator.pairEpoch.get() == epoch) {
                _uiState.update {
                    it.copy(
                        syncBusy = false,
                        errorMessage = t.message ?: "Sync failed",
                    )
                }
            }
        }
    }

    private fun launchCompanionExtrasRefresh(epoch: Long) {
        extrasSyncJob?.cancel()
        extrasSyncJob = appScope.launch(Dispatchers.IO) {
            launch { fetchOrchestratorRunsInternal(epoch) }
            launch { fetchProvidersInternal(epoch) }
            launch { fetchFleetInternal(epoch, force = false) }
            launch { fetchLocalRuntimeInternal(epoch, force = false) }
        }
    }

    fun refreshOrchestratorRuns() {
        val epoch = coordinator.pairEpoch.get()
        appScope.launch(Dispatchers.IO) {
            fetchOrchestratorRunsInternal(epoch)
        }
    }

    fun refreshProviders() {
        val epoch = coordinator.pairEpoch.get()
        appScope.launch(Dispatchers.IO) {
            fetchProvidersInternal(epoch)
        }
    }

    fun refreshFleet(force: Boolean = true) {
        val epoch = coordinator.pairEpoch.get()
        appScope.launch(Dispatchers.IO) {
            fetchFleetInternal(epoch, force = force)
        }
    }

    fun refreshLocalRuntime(force: Boolean = true) {
        val epoch = coordinator.pairEpoch.get()
        appScope.launch(Dispatchers.IO) {
            fetchLocalRuntimeInternal(epoch, force = force)
        }
    }

    fun loadLocalModel(modelId: String, gpuIds: List<Int>? = null) {
        val epoch = coordinator.pairEpoch.get()
        appScope.launch(Dispatchers.IO) {
            val ep = connectionManager.currentEndpoint() ?: return@launch
            val creds = _uiState.value.credentials ?: credentialStore.load() ?: return@launch
            _uiState.update { it.copy(localRuntimeBusy = true, errorMessage = null) }
            try {
                val res = apiClient.loadLocalModel(
                    baseUrl = ep.baseUrl,
                    client = ep.client,
                    deviceToken = creds.deviceToken,
                    model = modelId,
                    gpuIds = gpuIds,
                )
                if (coordinator.pairEpoch.get() != epoch || !credentialStore.isPaired()) return@launch
                _uiState.update {
                    it.copy(
                        localRuntime = res.status ?: it.localRuntime,
                        localRuntimeBusy = false,
                        statusMessage = "Loaded $modelId",
                    )
                }
                if (res.status == null) {
                    fetchLocalRuntimeInternal(epoch, force = true)
                }
                fetchFleetInternal(epoch, force = true)
            } catch (c: CancellationException) {
                throw c
            } catch (t: Throwable) {
                if (coordinator.pairEpoch.get() == epoch) {
                    _uiState.update {
                        it.copy(
                            localRuntimeBusy = false,
                            errorMessage = t.message ?: "Failed to load $modelId",
                        )
                    }
                }
            }
        }
    }

    fun unloadLocalModel(modelId: String? = null) {
        val epoch = coordinator.pairEpoch.get()
        appScope.launch(Dispatchers.IO) {
            val ep = connectionManager.currentEndpoint() ?: return@launch
            val creds = _uiState.value.credentials ?: credentialStore.load() ?: return@launch
            _uiState.update { it.copy(localRuntimeBusy = true, errorMessage = null) }
            try {
                val res = apiClient.unloadLocalModel(
                    baseUrl = ep.baseUrl,
                    client = ep.client,
                    deviceToken = creds.deviceToken,
                    model = modelId,
                    all = if (modelId == null) true else null,
                )
                if (coordinator.pairEpoch.get() != epoch || !credentialStore.isPaired()) return@launch
                _uiState.update {
                    it.copy(
                        localRuntime = res.status ?: it.localRuntime,
                        localRuntimeBusy = false,
                        statusMessage = if (modelId != null) "Unloaded $modelId" else "Unloaded idle models",
                    )
                }
                if (res.status == null) {
                    fetchLocalRuntimeInternal(epoch, force = true)
                }
                fetchFleetInternal(epoch, force = true)
            } catch (c: CancellationException) {
                throw c
            } catch (t: Throwable) {
                if (coordinator.pairEpoch.get() == epoch) {
                    _uiState.update {
                        it.copy(
                            localRuntimeBusy = false,
                            errorMessage = t.message ?: "Failed to unload model",
                        )
                    }
                }
            }
        }
    }

    private suspend fun fetchOrchestratorRunsInternal(epoch: Long) {
        if (connectionManager.currentEndpoint() == null) return
        _uiState.update { it.copy(runsBusy = true) }
        try {
            val resp = connectionManager.fetchOrchestratorRuns(limit = 25)
            if (coordinator.pairEpoch.get() != epoch || !credentialStore.isPaired()) return
            val sorted = resp.runs.sortedWith(
                compareByDescending<OrchestratorRunSummary> { it.isLive }
                    .thenByDescending { it.createdAt }
                    .thenByDescending { it.runId },
            )
            store.replaceOrchestratorRuns(sorted)
            _uiState.update { it.copy(orchestratorRuns = sorted, runsBusy = false) }
        } catch (c: CancellationException) {
            throw c
        } catch (_: Throwable) {
            if (coordinator.pairEpoch.get() == epoch) {
                _uiState.update { it.copy(runsBusy = false) }
            }
        }
    }

    private suspend fun fetchProvidersInternal(epoch: Long) {
        if (connectionManager.currentEndpoint() == null) return
        _uiState.update { it.copy(providersBusy = true) }
        try {
            val resp = connectionManager.fetchProviders()
            if (coordinator.pairEpoch.get() != epoch || !credentialStore.isPaired()) return
            _uiState.update { it.copy(providers = resp, providersBusy = false) }
        } catch (c: CancellationException) {
            throw c
        } catch (_: Throwable) {
            if (coordinator.pairEpoch.get() == epoch) {
                _uiState.update { it.copy(providersBusy = false) }
            }
        }
    }

    private suspend fun fetchFleetInternal(epoch: Long, force: Boolean) {
        if (connectionManager.currentEndpoint() == null) return
        _uiState.update { it.copy(fleetBusy = true) }
        try {
            val resp = connectionManager.fetchFleet(refresh = force)
            if (coordinator.pairEpoch.get() != epoch || !credentialStore.isPaired()) return
            _uiState.update { it.copy(fleet = resp, fleetBusy = false) }
        } catch (c: CancellationException) {
            throw c
        } catch (_: Throwable) {
            if (coordinator.pairEpoch.get() == epoch) {
                _uiState.update { it.copy(fleetBusy = false) }
            }
        }
    }

    private suspend fun fetchLocalRuntimeInternal(epoch: Long, force: Boolean) {
        val ep = connectionManager.currentEndpoint() ?: return
        val creds = _uiState.value.credentials ?: credentialStore.load() ?: return
        _uiState.update { it.copy(localRuntimeBusy = true) }
        try {
            val resp = apiClient.getLocalRuntimeStatus(
                baseUrl = ep.baseUrl,
                client = ep.client,
                deviceToken = creds.deviceToken,
                refresh = force,
            )
            if (coordinator.pairEpoch.get() != epoch || !credentialStore.isPaired()) return
            _uiState.update { it.copy(localRuntime = resp, localRuntimeBusy = false) }
        } catch (c: CancellationException) {
            throw c
        } catch (_: Throwable) {
            if (coordinator.pairEpoch.get() == epoch) {
                _uiState.update { it.copy(localRuntimeBusy = false) }
            }
        }
    }

    private fun reconnectOrSyncQuietly() {
        val epoch = coordinator.pairEpoch.get()
        quietSyncJob?.cancel()
        quietSyncJob = appScope.launch(Dispatchers.IO) {
            try {
                val creds = credentialStore.load() ?: return@launch
                if (coordinator.pairEpoch.get() != epoch) return@launch
                syncManager.sync(creds.deviceId)
                if (coordinator.pairEpoch.get() != epoch || !credentialStore.isPaired()) return@launch
                refreshFromStore()
            } catch (c: CancellationException) {
                throw c
            } catch (_: Throwable) {
            }
        }
    }

    fun toggleVoiceCall() {
        if (_uiState.value.wsCallActive) {
            voiceWsClient.disconnect()
            voiceEngine.stopConnectedAudio()
            activeSpeakingUtteranceId = 0L
            _speechLevel.value = 0f
            _speechBands.value = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)
            _uiState.update {
                it.copy(
                    wsCallActive = false,
                    callState = VoiceProtocol.CallState.IDLE,
                    statusMessage = "Call ended",
                )
            }
            return
        }
        if (_uiState.value.offlineCallActive) {
            activeOfflineTurnJob?.cancel()
            activeOfflineTurnJob = null
            inferenceEngine.cancel()
            voiceEngine.stopListening()
            _speechLevel.value = 0f
            _speechBands.value = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)
            _uiState.update {
                it.copy(
                    offlineCallActive = false,
                    callState = VoiceProtocol.CallState.IDLE,
                    partialTranscript = "",
                    streamingAssistantText = "",
                    statusMessage = "Offline voice call ended",
                )
            }
            return
        }

        val ep = connectionManager.currentEndpoint()
        val creds = if (ep != null) _uiState.value.credentials ?: credentialStore.load() else null
        if (ep != null && creds != null) {
            val state = _uiState.value
            voiceWsClient.connect(
                baseUrl = ep.baseUrl,
                client = ep.client,
                deviceToken = creds.deviceToken,
                hello = VoiceProtocol.ClientMessage.Hello(
                    v = VoiceProtocol.PROTOCOL_VERSION,
                    mode = VoiceProtocol.CallMode.HANDS_FREE,
                    lang = null,
                    echoCancelled = true,
                    resume = null,
                    thread = state.activeConversationId,
                    project = null,
                    activeSessionId = state.selectedSessionId,
                    deviceId = creds.deviceId,
                    handoff = state.handoffMode,
                ),
            )
            _uiState.update {
                it.copy(statusMessage = "Connecting voice call (${it.handoffMode.name.lowercase()})...")
            }
        } else {
            if (!voiceEngine.isOfflineSpeechReady) {
                refreshModels()
            } else {
                appScope.launch(Dispatchers.IO) { refreshModels() }
            }
            voiceEngine.startHandsFree()
            if (voiceEngine.isOfflineSpeechReady && voiceEngine.state.value == VoiceEngineState.LISTENING) {
                _uiState.update {
                    it.copy(
                        offlineCallActive = true,
                        callState = VoiceProtocol.CallState.LISTENING,
                        errorMessage = null,
                        statusMessage = "Offline hands-free active (${voiceDiagnosticsLabel()})",
                    )
                }
            }
        }
    }

    private fun voiceDiagnosticsLabel(): String {
        val summary = _uiState.value.modelSummary
        return if (summary.activeLlmId in summary.installedIds) {
            ModelManifest.findById(summary.activeLlmId)?.label ?: "Continuity Recall"
        } else {
            "Continuity Recall"
        }
    }

    fun setPushToTalk(down: Boolean) {
        _uiState.update { it.copy(pttDown = down) }
        if (_uiState.value.wsCallActive) {
            voiceWsClient.sendControl(VoiceProtocol.ClientMessage.Ptt(down))
            if (!down) {
                voiceMetrics.markEndOfSpeech(VoiceLatencyMode.CONNECTED_WS, modelId = "desktop")
            }
        } else {
            voiceEngine.setPushToTalk(down)
        }
    }

    fun toggleMute() {
        var next = false
        _uiState.update { state ->
            next = !state.muted
            state.copy(muted = next)
        }
        voiceEngine.setMuted(next)
        if (next) {
            _speechLevel.value = 0f
            _speechBands.value = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)
        }
        if (_uiState.value.wsCallActive) {
            voiceWsClient.sendControl(VoiceProtocol.ClientMessage.Mute(next))
        }
    }

    fun interruptPlayback() {
        if (_uiState.value.wsCallActive) {
            val played = voiceEngine.interruptConnectedPlayback()
            val activeId = activeSpeakingUtteranceId
            voiceWsClient.sendControl(VoiceProtocol.ClientMessage.Interrupt(utterance = activeId, samples = played))
            activeSpeakingUtteranceId = 0L
            _speechLevel.value = 0f
            _speechBands.value = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)
            voiceMetrics.markBargeIn(VoiceLatencyMode.CONNECTED_WS, 0, modelId = "desktop")
            _uiState.update {
                it.copy(
                    statusMessage = "Interrupted desktop reply",
                    bargeInTick = it.bargeInTick + 1L,
                )
            }
            return
        }

        val heard = voiceEngine.interrupt()
        handleOfflineBargeIn(heard)
    }

    fun sendUserTextTurn(rawText: String) {
        val text = clampOutgoingTurnText(rawText) ?: return
        val eosMs = System.currentTimeMillis()
        if (text == lastTextTurnSubmitted && (eosMs - lastTextTurnAtMs) < 400L) {
            return
        }
        lastTextTurnSubmitted = text
        lastTextTurnAtMs = eosMs
        voiceEngine.markUserSpeechEnd(eosMs)

        if (_uiState.value.wsCallActive) {
            voiceMetrics.markEndOfSpeech(VoiceLatencyMode.CONNECTED_WS, eosMs, modelId = "desktop")
            voiceWsClient.sendControl(VoiceProtocol.ClientMessage.Text(text))
            return
        }

        val convId = _uiState.value.activeConversationId
        val ep = connectionManager.currentEndpoint()

        if (ep != null) {
            val epoch = coordinator.pairEpoch.get()
            voiceMetrics.markEndOfSpeech(VoiceLatencyMode.CONNECTED_HTTP, eosMs, modelId = "desktop")
            appScope.launch(Dispatchers.IO) {
                val creds = credentialStore.load()
                if (coordinator.pairEpoch.get() != epoch) return@launch
                val deviceId = creds?.deviceId ?: "local-device"
                if (creds == null) {
                    launchOfflineContinuityTurn(deviceId, convId, text, source = "text", originAt = eosMs)
                    return@launch
                }
                _uiState.update { it.copy(errorMessage = null) }
                try {
                    val ctid = UUID.randomUUID().toString()
                    val res = connectionManager.submitConversationTurn(
                        conversationId = convId,
                        request = ConversationTurnRequest(
                            text = text,
                            deviceId = creds.deviceId,
                            clientTurnId = ctid,
                            source = "text",
                            activeSessionId = _uiState.value.selectedSessionId,
                            createIfMissing = true,
                        ),
                    )
                    if (coordinator.pairEpoch.get() != epoch || !credentialStore.isPaired()) return@launch
                    val reply = res.effectiveReplyText()
                    if (reply.isNotEmpty()) {
                        voiceEngine.speak(ctid, reply)
                        voiceMetrics.markFirstAudio(VoiceLatencyMode.CONNECTED_HTTP, modelId = "desktop")
                    }
                    syncManager.sync(creds.deviceId)
                    if (coordinator.pairEpoch.get() != epoch) return@launch
                    refreshFromStore()
                } catch (apiErr: CompanionApiException) {
                    if (coordinator.pairEpoch.get() != epoch) return@launch
                    _uiState.update {
                        it.copy(errorMessage = apiErr.message ?: "Server error (${apiErr.statusCode})")
                    }
                } catch (_: IOException) {
                    if (coordinator.pairEpoch.get() != epoch || !credentialStore.isPaired()) return@launch
                    launchOfflineContinuityTurn(deviceId, convId, text, source = "text", originAt = eosMs)
                }
            }
        } else {
            launchOfflineContinuityTurn(deviceId = null, conversationId = convId, userText = text, source = "text", originAt = eosMs)
        }
    }

    private fun launchOfflineContinuityTurn(
        deviceId: String?,
        conversationId: String,
        userText: String,
        source: String,
        originAt: Long,
    ): Job {
        activeOfflineTurnJob?.cancel()
        val job = appScope.launch(Dispatchers.IO) {
            val resolvedDeviceId = deviceId ?: (credentialStore.load()?.deviceId ?: "local-device")
            runOfflineContinuityTurn(
                deviceId = resolvedDeviceId,
                conversationId = conversationId,
                userText = userText,
                source = source,
                now = originAt,
            )
        }
        activeOfflineTurnJob = job
        return job
    }

    private suspend fun runOfflineContinuityTurn(
        deviceId: String,
        conversationId: String,
        userText: String,
        source: String,
        now: Long,
    ) {
        val ctid = UUID.randomUUID().toString()
        val turnState = ActiveOfflineTurn(
            deviceId = deviceId,
            conversationId = conversationId,
            clientTurnId = ctid,
            userText = userText,
            source = source,
            originAt = now,
        )
        synchronized(offlineTurnLock) {
            activeOfflineTurn = turnState
        }

        voiceEngine.markUserSpeechEnd(now)
        voiceMetrics.markEndOfSpeech(VoiceLatencyMode.OFFLINE, now, modelId = inferenceEngine.engineLabel)
        pendingInterruptPersistJob?.join()

        val profile = store.getProfile()
        val persona = VoicePromptBuilder.personaFromProfile(profile)
        val lang = VoiceText.guessLanguage(userText).let { if (it == "unknown") "en" else it }
        val prompt = VoicePromptBuilder.buildSystemPrompt(persona = persona, nowMs = now, lang = lang)
        val assembled = store.buildLocalContext(userText, conversationId, project = null, nowMs = now)
        val history = store.listUtterances(conversationId).takeLast(20).map { u ->
            val content = if (u.role == "assistant" && u.interrupted != 0) {
                VoicePromptBuilder.interruptedAssistantText(u.heard)
            } else {
                u.text
            }
            InferenceMessage(role = u.role, content = content)
        }
        val fullSystemPrompt = buildString {
            append(prompt.system)
            if (prompt.context.isNotBlank()) {
                append("\n\n")
                append(prompt.context)
            }
            if (assembled.text.isNotEmpty()) {
                append("\n\n")
                append(assembled.text)
            }
        }

        val chunker = SpeechChunker(lang = { lang })
        val sentenceChannel = Channel<String>(capacity = Channel.UNLIMITED)
        val speechJob = voiceEngine.startStreamingSpeech(ctid, sentenceChannel)

        try {
            val result = inferenceEngine.generateReply(
                systemPrompt = fullSystemPrompt,
                history = history,
                userTurnWithContext = userText,
                onToken = { delta ->
                    turnState.partialReply.append(delta)
                    _uiState.update {
                        it.copy(streamingAssistantText = turnState.partialReply.toString())
                    }
                    for (clause in chunker.push(delta)) {
                        sentenceChannel.trySend(clause)
                    }
                },
            )
            for (tail in chunker.flush()) {
                sentenceChannel.trySend(tail)
            }
            sentenceChannel.close()

            val finalText = result.text.ifBlank { turnState.partialReply.toString().trim() }
            synchronized(offlineTurnLock) {
                if (!turnState.persisted) {
                    store.queueOfflineTurn(
                        deviceId = deviceId,
                        conversationId = conversationId,
                        userText = userText,
                        assistantText = finalText,
                        source = source,
                        originAt = now,
                        clientTurnId = ctid,
                    )
                    turnState.persisted = true
                }
            }
            val actualLabel = if (result.usedLocalModel) {
                inferenceEngine.engineLabel
            } else {
                fallbackInference.engineLabel
            }
            val actualBackend = if (result.usedLocalModel) {
                inferenceEngine.backendLabel
            } else {
                "CPU"
            }
            voiceMetrics.markTurnComplete(
                VoiceLatencyMode.OFFLINE,
                result.totalMs,
                modelId = actualLabel,
            )
            voiceMetrics.updateCapabilities(llmLabel = actualLabel, backendLabel = actualBackend)
            refreshFromStore()
            _uiState.update { state ->
                state.copy(
                    streamingAssistantText = "",
                    callState = if (finalText.isBlank() && state.callState == VoiceProtocol.CallState.THINKING) {
                        if (state.offlineCallActive) VoiceProtocol.CallState.LISTENING else VoiceProtocol.CallState.IDLE
                    } else {
                        state.callState
                    },
                )
            }
            speechJob.join()
        } catch (c: CancellationException) {
            sentenceChannel.close()
            speechJob.cancel()
            throw c
        } catch (t: Throwable) {
            sentenceChannel.close()
            speechJob.cancel()
            _uiState.update { state ->
                state.copy(
                    streamingAssistantText = "",
                    callState = if (state.offlineCallActive) {
                        VoiceProtocol.CallState.LISTENING
                    } else {
                        VoiceProtocol.CallState.IDLE
                    },
                    errorMessage = t.message ?: "Offline generation failed",
                )
            }
        } finally {
            synchronized(offlineTurnLock) {
                if (activeOfflineTurn === turnState &&
                    (voiceEngine.isOfflineTtsReady || voiceEngine.state.value != VoiceEngineState.SPEAKING)
                ) {
                    activeOfflineTurn = null
                }
            }
        }
    }

    fun decideApproval(item: PendingApprovalItem, allow: Boolean) {
        appScope.launch {
            try {
                when (item.source) {
                    "voice_ws" -> {
                        voiceWsClient.sendControl(VoiceProtocol.ClientMessage.Decide(item.id, allow))
                    }

                    "muse_session" -> {
                        val sid = item.sessionId ?: return@launch
                        val aid = item.approvalId ?: item.id
                        val reqId = item.requirementId ?: JsonPrimitive(item.id)
                        val choice = if (allow) (item.allowChoiceId ?: "once") else (item.denyChoiceId ?: "deny")
                        connectionManager.decideApproval(
                            ApprovalsDecideRequest(
                                sessionId = sid,
                                approvalId = aid,
                                requirementId = reqId,
                                choiceId = choice,
                            ),
                        )
                    }

                    "assistant_task" -> {
                        val tid = item.taskId ?: item.id
                        connectionManager.decideAssistantTask(tid, allow, approvalHash = item.approvalHash)
                    }

                    "authorization_hub" -> {
                        val aid = item.approvalId ?: item.id
                        connectionManager.decideCompanionApproval(aid, allow)
                    }

                    "connector_question" -> {
                        val cid = item.approvalId ?: item.id.removePrefix("connector_question:")
                        connectionManager.decideConnectorQuestion(cid, allow)
                    }

                    "connector_proposal" -> {
                        val cid = item.approvalId ?: item.id.removePrefix("connector_proposal:")
                        connectionManager.decideConnectorProposal(cid, allow)
                    }

                    else -> {
                        val aid = item.approvalId ?: item.id
                        connectionManager.decideCompanionApproval(aid, allow)
                    }
                }
                _uiState.update { state ->
                    state.copy(
                        pendingApprovals = state.pendingApprovals.filterNot { it.id == item.id },
                        statusMessage = "${item.title}: ${if (allow) "Approved" else "Denied"}",
                    )
                }
            } catch (t: Throwable) {
                _uiState.update { it.copy(errorMessage = t.message ?: "Approval decision failed") }
            }
        }
    }

    fun previewLocalContext(sampleQuestion: String) {
        appScope.launch(Dispatchers.IO) {
            val profile = store.getProfile()
            val persona = VoicePromptBuilder.personaFromProfile(profile)
            val callPrompt = VoicePromptBuilder.buildSystemPrompt(persona)
            val ctx = store.buildLocalContext(
                queryText = sampleQuestion.ifBlank { "What do you remember about my rules?" },
                conversationId = _uiState.value.activeConversationId,
                project = null,
            )
            _uiState.update {
                it.copy(
                    contextPreview = "SYSTEM:\n${callPrompt.system}\n\nMEMORY (${ctx.tokens} tok):\n${ctx.text}",
                )
            }
        }
    }

    fun clearContextPreview() {
        _uiState.update { it.copy(contextPreview = null) }
    }

    fun unpair() {
        val epoch = coordinator.beginUnpair()
        pairingJob?.cancel()
        pairingJob = null
        initialSyncJob?.cancel()
        initialSyncJob = null
        reconnectSyncJob?.cancel()
        reconnectSyncJob = null
        quietSyncJob?.cancel()
        quietSyncJob = null
        extrasSyncJob?.cancel()
        extrasSyncJob = null
        activeOfflineTurnJob?.cancel()
        activeOfflineTurnJob = null
        pendingInterruptPersistJob?.cancel()
        pendingInterruptPersistJob = null
        synchronized(offlineTurnLock) {
            activeOfflineTurn = null
        }

        voiceWsClient.disconnect()
        voiceEngine.stopConnectedAudio()
        voiceEngine.stopListening()
        eventStreamClient.stop()
        nsdDiscovery.stop()
        networkObserver.stop()
        activeSpeakingUtteranceId = 0L
        connectionManager.markOffline("Unpaired")
        _uiState.update {
            it.copy(
                isHydrated = true,
                isPaired = false,
                credentials = null,
                profile = ProfileDefaults.DEFAULT_PROFILE,
                goals = emptyList(),
                memoryCount = 0,
                conversations = emptyList(),
                activeConversationId = "default",
                utterances = emptyList(),
                sessions = emptyList(),
                selectedSessionId = null,
                selectedSessionEvents = emptyList(),
                pendingApprovals = emptyList(),
                orchestratorRuns = emptyList(),
                runsBusy = false,
                providers = null,
                providersBusy = false,
                fleet = null,
                fleetBusy = false,
                localRuntime = null,
                localRuntimeBusy = false,
                activeDesktopModel = null,
                contextPreview = null,
                wsCallActive = false,
                offlineCallActive = false,
                callState = VoiceProtocol.CallState.IDLE,
                partialTranscript = "",
                streamingAssistantText = "",
                syncBusy = false,
                pairingBusy = false,
                statusMessage = "Device unpaired and local continuity store cleared.",
                errorMessage = null,
            )
        }
        unpairJob = appScope.launch(Dispatchers.IO) {
            if (coordinator.pairEpoch.get() != epoch) return@launch
            credentialStore.clear()
            store.clearAll()
            if (coordinator.pairEpoch.get() == epoch) {
                refreshFromStore()
            }
        }
    }

    private suspend fun handleVoiceWsEvent(ev: VoiceWsEvent) {
        when (ev) {
            is VoiceWsEvent.Connected -> {
                activeSpeakingUtteranceId = 0L
                _uiState.update {
                    it.copy(
                        wsCallActive = true,
                        offlineCallActive = false,
                        statusMessage = "Voice call connected",
                    )
                }
            }

            is VoiceWsEvent.Control -> {
                when (val msg = ev.message) {
                    is VoiceProtocol.ServerMessage.Ready -> {
                        wsAudioSampleRate = msg.sampleRate.coerceAtLeast(8_000)
                        msg.model?.takeIf { it.isNotBlank() }?.let { modelLabel ->
                            _uiState.update { it.copy(activeDesktopModel = modelLabel) }
                        }
                        voiceEngine.startConnectedAudio(
                            sampleRate = msg.sampleRate,
                            onMicPcm16 = { pcm -> voiceWsClient.sendAudioIn(pcm) },
                            onBargeIn = { playedSamples ->
                                val aid = activeSpeakingUtteranceId
                                if (aid != 0L) {
                                    voiceWsClient.sendControl(VoiceProtocol.ClientMessage.Interrupt(aid, playedSamples))
                                    activeSpeakingUtteranceId = 0L
                                }
                                voiceMetrics.markBargeIn(VoiceLatencyMode.CONNECTED_WS, 0, modelId = "desktop")
                            },
                        )
                    }

                    is VoiceProtocol.ServerMessage.Model -> {
                        _uiState.update { it.copy(activeDesktopModel = msg.label) }
                    }

                    is VoiceProtocol.ServerMessage.MicPaused -> {
                        _uiState.update {
                            it.copy(
                                statusMessage = if (msg.paused) {
                                    msg.reason?.ifBlank { null } ?: "Mic paused by desktop"
                                } else {
                                    "Mic resumed"
                                },
                            )
                        }
                    }

                    is VoiceProtocol.ServerMessage.Notice -> {
                        _uiState.update {
                            if (msg.level.equals("error", ignoreCase = true)) {
                                it.copy(errorMessage = msg.text)
                            } else {
                                it.copy(statusMessage = msg.text)
                            }
                        }
                    }

                    is VoiceProtocol.ServerMessage.Task -> {
                        val suffix = msg.note?.takeIf { it.isNotBlank() }?.let { " — $it" }.orEmpty()
                        _uiState.update {
                            it.copy(statusMessage = "${msg.title.ifBlank { "Task" }} · ${msg.status}$suffix")
                        }
                        reconnectOrSyncQuietly()
                    }

                    is VoiceProtocol.ServerMessage.State -> {
                        if (msg.state == VoiceProtocol.CallState.THINKING) {
                            voiceMetrics.markEndOfSpeech(VoiceLatencyMode.CONNECTED_WS, modelId = "desktop")
                        }
                        voiceEngine.setConnectedSpeaking(msg.state == VoiceProtocol.CallState.SPEAKING)
                        _uiState.update { it.copy(callState = msg.state) }
                    }

                    is VoiceProtocol.ServerMessage.Partial -> {
                        _uiState.update { it.copy(partialTranscript = msg.text) }
                    }

                    is VoiceProtocol.ServerMessage.User -> {
                        voiceMetrics.markEndOfSpeech(VoiceLatencyMode.CONNECTED_WS, modelId = "desktop")
                        _uiState.update { it.copy(partialTranscript = "") }
                        reconnectOrSyncQuietly()
                    }

                    is VoiceProtocol.ServerMessage.Assistant -> {
                        if (msg.done) {
                            _uiState.update { it.copy(streamingAssistantText = "") }
                            reconnectOrSyncQuietly()
                        } else {
                            _uiState.update { it.copy(streamingAssistantText = msg.text) }
                        }
                    }

                    is VoiceProtocol.ServerMessage.Speaking -> {
                        activeSpeakingUtteranceId = msg.utterance
                        voiceEngine.setConnectedSpeaking(true)
                    }

                    is VoiceProtocol.ServerMessage.SpeakEnd -> {
                        if (activeSpeakingUtteranceId == msg.utterance) {
                            activeSpeakingUtteranceId = 0L
                        }
                        _speechLevel.value = 0f
                        _speechBands.value = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)
                        voiceEngine.setConnectedSpeaking(false)
                    }

                    is VoiceProtocol.ServerMessage.Interrupted -> {
                        if (activeSpeakingUtteranceId == msg.utterance) {
                            activeSpeakingUtteranceId = 0L
                        }
                        voiceEngine.interruptConnectedPlayback()
                        _speechLevel.value = 0f
                        _speechBands.value = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)
                        voiceMetrics.markBargeIn(
                            VoiceLatencyMode.CONNECTED_WS,
                            msg.heard.length,
                            modelId = "desktop",
                        )
                        _uiState.update {
                            it.copy(
                                statusMessage = if (msg.heard.isNotBlank()) {
                                    "Interrupted after: \"${msg.heard}\""
                                } else {
                                    "Interrupted reply"
                                },
                                bargeInTick = it.bargeInTick + 1L,
                            )
                        }
                    }

                    is VoiceProtocol.ServerMessage.Approval -> {
                        val req = msg.request
                        if (req == null) {
                            _uiState.update { state ->
                                state.copy(
                                    pendingApprovals = state.pendingApprovals.filterNot { it.source == "voice_ws" },
                                )
                            }
                        } else {
                            val item = PendingApprovalItem(
                                id = req.id,
                                source = "voice_ws",
                                kind = req.kind,
                                title = req.title,
                                detail = req.detail,
                                allowLabel = req.allowLabel,
                                denyLabel = req.denyLabel,
                                createdAt = System.currentTimeMillis(),
                            )
                            _uiState.update { state ->
                                state.copy(
                                    pendingApprovals = state.pendingApprovals.filterNot { it.id == item.id } + item,
                                )
                            }
                        }
                    }

                    is VoiceProtocol.ServerMessage.Error -> {
                        _uiState.update { it.copy(errorMessage = "${msg.code}: ${msg.message}") }
                    }

                    is VoiceProtocol.ServerMessage.Ended -> {
                        activeSpeakingUtteranceId = 0L
                        _speechLevel.value = 0f
                        _speechBands.value = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)
                        voiceEngine.stopConnectedAudio()
                        _uiState.update {
                            it.copy(
                                wsCallActive = false,
                                callState = VoiceProtocol.CallState.IDLE,
                                statusMessage = "Call ended: ${msg.reason}",
                            )
                        }
                    }

                    else -> Unit
                }
            }

            is VoiceWsEvent.Audio -> {
                if (_uiState.value.muted) {
                    _speechLevel.value = 0f
                    _speechBands.value = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)
                    return
                }
                withContext(Dispatchers.Default) {
                    val pcmRms = VoiceLevelSmoother.shortArrayRms(ev.frame.pcm)
                    val target = VoiceLevelSmoother.normalizeRms(pcmRms, speaking = true)
                    _speechLevel.value = VoiceLevelSmoother.smoothStep(_speechLevel.value, target)
                    val rawBands = VoiceLevelSmoother.compute8BandSpectrum(ev.frame.pcm, wsAudioSampleRate)
                    _speechBands.value = VoiceLevelSmoother.smoothBandsStep(_speechBands.value, rawBands)
                    voiceEngine.playConnectedAudioFrame(ev.frame.pcm) {
                        val lat = voiceMetrics.markFirstAudio(VoiceLatencyMode.CONNECTED_WS, modelId = "desktop")
                        if (lat != null) {
                            _uiState.update { it.copy(endOfSpeechToFirstAudioMs = lat) }
                        }
                    }
                }
            }

            is VoiceWsEvent.Closed -> {
                activeSpeakingUtteranceId = 0L
                _speechLevel.value = 0f
                _speechBands.value = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)
                voiceEngine.stopConnectedAudio()
                _uiState.update {
                    it.copy(
                        wsCallActive = false,
                        callState = VoiceProtocol.CallState.IDLE,
                    )
                }
            }

            is VoiceWsEvent.Failure -> {
                activeSpeakingUtteranceId = 0L
                _speechLevel.value = 0f
                _speechBands.value = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)
                voiceEngine.stopConnectedAudio()
                _uiState.update {
                    it.copy(
                        wsCallActive = false,
                        callState = VoiceProtocol.CallState.IDLE,
                        errorMessage = ev.message,
                    )
                }
            }
        }
    }

    private suspend fun refreshFromStore() {
        coordinator.refreshFromStore()
    }

    fun close() {
        pairingJob?.cancel()
        initialSyncJob?.cancel()
        reconnectSyncJob?.cancel()
        quietSyncJob?.cancel()
        extrasSyncJob?.cancel()
        activeOfflineTurnJob?.cancel()
        pendingInterruptPersistJob?.cancel()
        unpairJob?.cancel()
        appScope.cancel()
        voiceWsClient.disconnect()
        voiceEngine.stopConnectedAudio()
        eventStreamClient.stop()
        nsdDiscovery.stop()
        networkObserver.stop()
        voiceEngine.release()
        inferenceEngine.close()
        database.close()
    }

    private fun defaultDeviceName(): String {
        val model = Build.MODEL?.trim().orEmpty()
        return if (model.isNotEmpty()) model else "Android Companion"
    }
}
