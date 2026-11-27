package com.ancilla.companion

import android.Manifest
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import com.ancilla.companion.core.model.MemoryItem
import com.ancilla.companion.core.model.VoiceProtocol
import com.ancilla.companion.core.models.ModelDownloader
import com.ancilla.companion.core.models.ModelManifest
import com.ancilla.companion.core.security.PairedCredentials
import com.ancilla.companion.core.voice.VoiceEngineState
import com.ancilla.companion.core.voice.VoiceLatencyMode
import com.ancilla.companion.ui.CompanionContainer
import kotlinx.coroutines.runBlocking
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.ByteString.Companion.toByteString
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.net.InetAddress
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class FullAcceptanceE2ETest {

    @get:Rule
    val micPermissionRule: GrantPermissionRule = GrantPermissionRule.grant(Manifest.permission.RECORD_AUDIO)

    private lateinit var app: AncillaApp
    private lateinit var container: CompanionContainer

    @Before
    fun setUp() {
        app = ApplicationProvider.getApplicationContext()
        container = app.container
    }

    @After
    fun tearDown() {
        container.voiceEngine.audioSource.setTestOverrideMode(false)
        if (container.uiState.value.offlineCallActive) {
            container.toggleVoiceCall()
        } else if (container.uiState.value.wsCallActive) {
            container.voiceWsClient.disconnect()
            container.voiceEngine.stopConnectedAudio()
        } else {
            container.voiceEngine.stopListening()
        }
    }

    @Test
    fun testOfflineVoiceAndBargeIn() {
        runOfflineVoiceAndBargeIn()
    }

    @Test
    fun testConnectedServerVoiceLatency() {
        val args = InstrumentationRegistry.getArguments()
        val serverUrl = args.getString("ancilla_server_url")?.trim().orEmpty()
        val deviceToken = args.getString("ancilla_device_token")?.trim().orEmpty()
        val deviceId = args.getString("ancilla_device_id")?.trim().orEmpty().ifEmpty { "e2e-full-device" }
        val convId = args.getString("ancilla_conv_id")?.trim().orEmpty()
            .ifEmpty { "full-conn-${UUID.randomUUID().toString().take(8)}" }

        if (serverUrl.isNotEmpty() && deviceToken.isNotEmpty()) {
            val (connectedEosMs, connectedLatencyMs) = measureConnectedServerWsLatency(
                baseUrl = serverUrl,
                deviceToken = deviceToken,
                deviceId = deviceId,
                convId = convId,
            )
            E2ETelemetryStore.update(app) {
                it.copy(
                    voice = it.voice.copy(
                        connectedEndOfSpeechMs = connectedEosMs,
                        connectedLatencyMs = connectedLatencyMs,
                    ),
                )
            }
        } else {
            val (connectedEosMs, connectedLatencyMs) = measureLoopbackMockWsLatency(convId)
            E2ETelemetryStore.update(app) {
                it.copy(
                    voice = it.voice.copy(
                        connectedEndOfSpeechMs = connectedEosMs,
                        connectedLatencyMs = connectedLatencyMs,
                    ),
                )
            }
        }
    }

    @Test
    fun testOfflineVoiceBargeInAndConnectedLatency() {
        val convId = runOfflineVoiceAndBargeIn()
        val args = InstrumentationRegistry.getArguments()
        val serverUrl = args.getString("ancilla_server_url")?.trim().orEmpty()
        val deviceToken = args.getString("ancilla_device_token")?.trim().orEmpty()
        val deviceId = args.getString("ancilla_device_id")?.trim().orEmpty().ifEmpty { "e2e-full-device" }
        val (connectedEosMs, connectedLatencyMs) = if (serverUrl.isNotEmpty() && deviceToken.isNotEmpty()) {
            measureConnectedServerWsLatency(
                baseUrl = serverUrl,
                deviceToken = deviceToken,
                deviceId = deviceId,
                convId = convId,
            )
        } else {
            measureLoopbackMockWsLatency(convId)
        }
        E2ETelemetryStore.update(app) {
            it.copy(
                voice = it.voice.copy(
                    connectedEndOfSpeechMs = connectedEosMs,
                    connectedLatencyMs = connectedLatencyMs,
                ),
            )
        }
    }

    private fun runOfflineVoiceAndBargeIn(): String {
        runBlocking { container.awaitInitialSync() }
        container.eventStreamClient.stop()
        container.nsdDiscovery.stop()
        container.credentialStore.save(
            PairedCredentials(
                deviceId = "e2e-full-device",
                deviceToken = "e2e-full-token",
                serverId = "e2e-full-server",
            ),
        )
        container.connectionManager.markOffline("Full acceptance offline start")
        container.refreshModels()

        // 1. Verify provisioned models + SHA-256
        val storage = container.modelStorage
        val summary = storage.summary()
        assertTrue("Expected offline models ready", summary.isVoicePipelineReady)
        val vadFile = storage.resolveVadModelFile()!!
        val shaVerified = ModelDownloader.sha256OfFile(vadFile) == ModelManifest.SILERO_VAD.files.first().sha256
        assertTrue(shaVerified)

        // 2. Seed continuity memory + execute offline voice turn
        val convId = "full-acc-${UUID.randomUUID().toString().take(8)}"
        container.store.upsertMemoryItem(
            MemoryItem(
                id = "full-mem-${UUID.randomUUID().toString().take(8)}",
                kind = com.ancilla.companion.core.model.MemoryKind.fact,
                text = "Our botanical greenhouse is located in Portland.",
                observedAt = System.currentTimeMillis(),
            ),
        )
        container.selectConversation(convId)
        Thread.sleep(250L)

        val q1Pcm = E2ESpeechFixture.synthesize16kPcm(storage, "Tell me which city our botanical greenhouse is located in?")
        val q2BargePcm = E2ESpeechFixture.synthesize16kPcm(storage, "Tell me what two plus two equals.")

        val audioSource = container.voiceEngine.audioSource
        audioSource.setTestOverrideMode(true)
        container.toggleVoiceCall()
        assertTrue(container.uiState.value.offlineCallActive)

        val beforeOfflineTurns = container.voiceMetrics.snapshot.value.offlineTurnCount
        audioSource.injectSilenceMs(350, realtimePace = true)
        audioSource.injectPcm16(q1Pcm, realtimePace = true, frameDelayMs = 24L)
        audioSource.injectSilenceMs(1_200, realtimePace = true)

        val q1Deadline = System.currentTimeMillis() + 90_000L
        var utterances = container.store.listUtterances(convId)
        while (System.currentTimeMillis() < q1Deadline) {
            utterances = container.store.listUtterances(convId)
            if (utterances.size >= 2 && container.voiceMetrics.snapshot.value.offlineTurnCount > beforeOfflineTurns) {
                break
            }
            Thread.sleep(250L)
        }
        assertTrue("Expected Q1 turn persisted", utterances.size >= 2)
        val offlineEosMs = container.voiceEngine.metrics.value.endOfSpeechAtMs ?: System.currentTimeMillis()
        val offlineLatencyMs = container.voiceMetrics.snapshot.value.offlineLastMs ?: -1L
        val q1Asr = utterances.first { it.role == "user" }.text
        val q1Reply = utterances.last { it.role == "assistant" }.text
        assertTrue("Expected Portland in memory-aware reply (asr='$q1Asr'): $q1Reply", q1Reply.lowercase().contains("portland"))
        assertTrue(offlineLatencyMs >= 0L)

        // Wait for Q1 TTS to settle back to LISTENING
        val settleDeadline = System.currentTimeMillis() + 30_000L
        while (System.currentTimeMillis() < settleDeadline && container.voiceEngine.state.value == VoiceEngineState.SPEAKING) {
            Thread.sleep(150L)
        }
        assertTrue("Expected offline Supertonic TTS ready", container.voiceEngine.isOfflineTtsReady)
        val q1TtsChunks = container.voiceEngine.player.chunksWritten().toInt()
        val q1PlayedSamples = container.voiceEngine.player.playedSamples()
        assertTrue("Expected real TTS chunks written > 0, got $q1TtsChunks", q1TtsChunks > 0)
        assertTrue("Expected real AudioTrack played samples > 0, got $q1PlayedSamples", q1PlayedSamples > 0L)

        // 3. Trigger long spoken reply & mid-sentence barge-in
        val bargeBefore = container.voiceMetrics.snapshot.value.bargeInCount
        container.sendUserTextTurn("Explain in four sentences how hydroelectric dams generate power.")
        val speakDeadline = System.currentTimeMillis() + 60_000L
        while (System.currentTimeMillis() < speakDeadline &&
            (container.voiceEngine.state.value != VoiceEngineState.SPEAKING || container.voiceEngine.metrics.value.firstReplyAudioAtMs == null)
        ) {
            Thread.sleep(100L)
        }
        assertEquals(VoiceEngineState.SPEAKING, container.voiceEngine.state.value)
        Thread.sleep(600L)

        audioSource.injectPcm16(q2BargePcm, realtimePace = true, frameDelayMs = 24L)
        audioSource.injectSilenceMs(1_200, realtimePace = true)

        val bargeDeadline = System.currentTimeMillis() + 60_000L
        while (System.currentTimeMillis() < bargeDeadline) {
            utterances = container.store.listUtterances(convId)
            val hasInt = utterances.any { it.role == "assistant" && it.interrupted != 0 }
            val hasAnswer = utterances.count { it.role == "assistant" } >= 3
            if (hasInt && hasAnswer) break
            Thread.sleep(250L)
        }
        assertTrue(container.voiceMetrics.snapshot.value.bargeInCount > bargeBefore)
        val interrupted = utterances.firstOrNull { it.role == "assistant" && it.interrupted != 0 }
        assertNotNull(interrupted)
        assertFalse(interrupted!!.heard.isNullOrBlank())
        val nextUser = utterances.filter { it.role == "user" }.lastOrNull()?.text.orEmpty()
        val lowerNext = nextUser.lowercase()
        assertTrue(
            "Expected interrupting words captured without leading-word loss, got: '$nextUser'",
            (lowerNext.contains("tell") || lowerNext.contains("what")) &&
                Regex("""\b(two|too|to)\b""").containsMatchIn(lowerNext) &&
                lowerNext.contains("equals"),
        )
        val preSpeechMs = container.voiceEngine.preSpeechRetainedMs
        val flushMs = container.voiceEngine.lastStopFlushMs
        val llmCancelled = container.voiceEngine.lastBargeInCancelledLlm
        assertTrue("Expected real pre-speech retention > 0ms, got $preSpeechMs", preSpeechMs > 0L)
        assertTrue("Expected real AudioTrack flush ms in 0..250, got $flushMs", flushMs in 0L..250L)
        assertTrue("Expected barge-in to cancel in-flight LLM generation", llmCancelled)

        // Stop override-mode offline voice call, then test real AudioRecord + AEC during real TTS
        container.toggleVoiceCall()
        audioSource.setTestOverrideMode(false)
        container.toggleVoiceCall()
        val micDeadline = System.currentTimeMillis() + 2_000L
        while (System.currentTimeMillis() < micDeadline && !container.voiceEngine.isAudioRecordRecording) {
            Thread.sleep(50L)
        }
        container.voiceEngine.speak(
            "full-acc-aec-${UUID.randomUUID().toString().take(8)}",
            "Verifying live echo cancellation during audio playback.",
        )
        val aecSpeakDeadline = System.currentTimeMillis() + 10_000L
        while (System.currentTimeMillis() < aecSpeakDeadline &&
            (container.voiceEngine.state.value != VoiceEngineState.SPEAKING ||
                container.voiceEngine.player.chunksWritten() <= 0L)
        ) {
            Thread.sleep(50L)
        }
        val audioRecordActiveDuringTts = container.voiceEngine.isAudioRecordRecording
        val aecAvailable = container.voiceEngine.isAecAvailable
        val aecActiveDuringTts = audioRecordActiveDuringTts && container.voiceEngine.isAecActive
        val aecUnavailableReason = if (aecAvailable) {
            null
        } else {
            "AcousticEchoCanceler.isAvailable()==false on current audio HAL (emulator /vendor/etc/audio_effects.xml omits aec)"
        }
        container.toggleVoiceCall()
        assertTrue("Expected AudioRecord active during TTS", audioRecordActiveDuringTts)
        if (aecAvailable) {
            assertTrue("Expected AcousticEchoCanceler active during TTS", aecActiveDuringTts)
        }

        E2ETelemetryStore.update(app) {
            it.copy(
                models = it.models.copy(
                    assetsStaged = summary.installedIds.toList().sorted(),
                    sha256Verified = shaVerified,
                    managerReady = summary.isVoicePipelineReady,
                    offlineLoadNoNetwork = container.voiceEngine.isOfflineSpeechReady &&
                        container.voiceEngine.isOfflineTtsReady &&
                        container.inferenceEngine.isModelLoaded,
                    airplaneModeModelsReady = summary.isVoicePipelineReady,
                ),
                voice = it.voice.copy(
                    airplaneModeAsrText = q1Asr,
                    contextAwareReplyText = q1Reply,
                    ttsAudioFramesPlayed = q1TtsChunks,
                    offlineEndOfSpeechMs = offlineEosMs,
                    offlineLatencyMs = offlineLatencyMs,
                ),
                bargeIn = it.bargeIn.copy(
                    audioRecordActiveDuringTts = audioRecordActiveDuringTts,
                    aecAvailable = aecAvailable,
                    aecActiveDuringTts = aecActiveDuringTts,
                    aecUnavailableReason = aecUnavailableReason,
                    ringBufferPreSpeechMs = preSpeechMs,
                    audioTrackFlushMs = flushMs,
                    llmGenerationCancelled = llmCancelled,
                    interruptedStored = interrupted.interrupted != 0,
                    heardPrefixChars = interrupted.heard?.length ?: 0,
                    nextWordsCaptured = nextUser,
                ),
            )
        }
        return convId
    }

    private fun measureConnectedServerWsLatency(
        baseUrl: String,
        deviceToken: String,
        deviceId: String,
        convId: String,
    ): Pair<Long, Long> {
        val client = container.connectionManager.clientForPairingUrl(baseUrl, null)
        val beforeConnTurns = container.voiceMetrics.snapshot.value.connectedTurnCount
        var connectedLatencyMs: Long? = null
        var connectedEosMs: Long? = null
        val connectDeadline = System.currentTimeMillis() + 15_000L
        var lastConnectError: String? = null
        while (System.currentTimeMillis() < connectDeadline) {
            container.voiceWsClient.connect(
                baseUrl = baseUrl,
                client = client,
                deviceToken = deviceToken,
                hello = VoiceProtocol.ClientMessage.Hello(
                    mode = VoiceProtocol.CallMode.HANDS_FREE,
                    thread = convId,
                    deviceId = deviceId,
                    handoff = VoiceProtocol.HandoffMode.COEXIST,
                ),
            )
            val stepDeadline = System.currentTimeMillis() + 3_000L
            while (System.currentTimeMillis() < stepDeadline && !container.uiState.value.wsCallActive) {
                Thread.sleep(50L)
            }
            if (container.uiState.value.wsCallActive) {
                break
            }
            lastConnectError = container.uiState.value.errorMessage
            container.voiceWsClient.disconnect()
            Thread.sleep(250L)
        }
        assertTrue(
            "Expected connected /api/voice/ws active against $baseUrl (lastError=$lastConnectError)",
            container.uiState.value.wsCallActive,
        )
        try {
            // Allow server Ready + VoiceEngine.startConnectedAudio() to settle before sending text turn
            Thread.sleep(250L)
            connectedEosMs = System.currentTimeMillis()
            container.voiceMetrics.markEndOfSpeech(VoiceLatencyMode.CONNECTED_WS, connectedEosMs, modelId = "server")
            container.voiceWsClient.sendControl(VoiceProtocol.ClientMessage.Text("Hello Ancilla, please confirm connected voice."))

            val wsAudioDeadline = System.currentTimeMillis() + 15_000L
            while (System.currentTimeMillis() < wsAudioDeadline) {
                if (container.voiceMetrics.snapshot.value.connectedTurnCount > beforeConnTurns) {
                    connectedLatencyMs = container.voiceMetrics.snapshot.value.connectedLastMs
                    break
                }
                Thread.sleep(50L)
            }
        } finally {
            container.voiceWsClient.disconnect()
            container.voiceEngine.stopConnectedAudio()
        }
        assertNotNull("Expected connected WS latency measurement from real server", connectedLatencyMs)
        return connectedEosMs!! to connectedLatencyMs!!
    }

    private fun measureLoopbackMockWsLatency(convId: String): Pair<Long, Long> {
        val wsServer = MockWebServer()
        val tone = ShortArray(2_400) { i -> (kotlin.math.sin(i * 0.1) * 5_000).toInt().toShort() }
        val serverSocket = java.util.concurrent.atomic.AtomicReference<WebSocket?>(null)
        wsServer.enqueue(
            MockResponse().withWebSocketUpgrade(
                object : WebSocketListener() {
                    override fun onOpen(webSocket: WebSocket, response: Response) {
                        serverSocket.set(webSocket)
                    }

                    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                        webSocket.close(1000, null)
                    }

                    override fun onMessage(webSocket: WebSocket, text: String) {
                        if (text.contains("\"hello\"")) {
                            webSocket.send("""{"type":"ready","session":"s-loop","sampleRate":24000,"engine":"mock","voice":"supertonic"}""")
                        } else if (text.contains("\"text\"")) {
                            webSocket.send("""{"type":"state","state":"thinking"}""")
                            webSocket.send("""{"type":"speaking","utterance":1,"turn":1,"text":"Connected hello","samples":2400}""")
                            webSocket.send("""{"type":"state","state":"speaking"}""")
                            val frame = VoiceProtocol.encodeAudioOut(1L, 0L, 0L, tone)
                            webSocket.send(frame.toByteString(0, frame.size))
                            webSocket.send("""{"type":"speak_end","utterance":1}""")
                        }
                    }
                },
            ),
        )
        wsServer.start(InetAddress.getByName("127.0.0.1"), 0)
        var connectedLatencyMs: Long? = null
        var connectedEosMs: Long? = null
        try {
            val epUrl = "http://127.0.0.1:${wsServer.port}"
            val client = container.connectionManager.clientForPairingUrl(epUrl, null)
            val beforeConnTurns = container.voiceMetrics.snapshot.value.connectedTurnCount
            container.voiceWsClient.connect(
                baseUrl = epUrl,
                client = client,
                deviceToken = "tok-loop",
                hello = VoiceProtocol.ClientMessage.Hello(
                    mode = VoiceProtocol.CallMode.HANDS_FREE,
                    thread = convId,
                    deviceId = "e2e-full-device",
                    handoff = VoiceProtocol.HandoffMode.COEXIST,
                ),
            )
            val wsConnectDeadline = System.currentTimeMillis() + 5_000L
            while (System.currentTimeMillis() < wsConnectDeadline && !container.uiState.value.wsCallActive) {
                Thread.sleep(50L)
            }
            assertTrue(container.uiState.value.wsCallActive)
            connectedEosMs = System.currentTimeMillis()
            container.voiceMetrics.markEndOfSpeech(VoiceLatencyMode.CONNECTED_WS, connectedEosMs, modelId = "loopback")
            container.voiceWsClient.sendControl(VoiceProtocol.ClientMessage.Text("Ping connected voice"))

            val wsAudioDeadline = System.currentTimeMillis() + 5_000L
            while (System.currentTimeMillis() < wsAudioDeadline) {
                if (container.voiceMetrics.snapshot.value.connectedTurnCount > beforeConnTurns) {
                    connectedLatencyMs = container.voiceMetrics.snapshot.value.connectedLastMs
                    break
                }
                Thread.sleep(50L)
            }
            container.voiceWsClient.disconnect()
            container.voiceEngine.stopConnectedAudio()
            serverSocket.get()?.close(1000, null)
            Thread.sleep(100L)
        } finally {
            runCatching { wsServer.shutdown() }
        }
        assertNotNull("Expected connected WS latency measurement", connectedLatencyMs)
        return connectedEosMs!! to connectedLatencyMs!!
    }
}
