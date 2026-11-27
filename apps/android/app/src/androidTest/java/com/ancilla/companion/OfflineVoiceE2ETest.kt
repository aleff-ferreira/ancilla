package com.ancilla.companion

import android.Manifest
import android.content.Context
import android.content.ContextWrapper
import android.content.pm.PackageManager
import android.os.Build
import com.ancilla.companion.core.voice.isPhysicalSmA556e
import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.rule.GrantPermissionRule
import com.ancilla.companion.core.model.MemoryItem
import com.ancilla.companion.core.models.ModelStorage
import com.ancilla.companion.core.models.ModelStorageSummary
import com.ancilla.companion.core.security.PairedCredentials
import com.ancilla.companion.core.voice.AncillaVoiceMetrics
import com.ancilla.companion.core.voice.AndroidMicAudioSource
import com.ancilla.companion.core.voice.SherpaVoiceEngine
import com.ancilla.companion.core.voice.VoiceEngineEvent
import com.ancilla.companion.core.voice.VoiceEngineState
import com.ancilla.companion.ui.CompanionContainer
import com.ancilla.companion.ui.CompanionUiState
import com.ancilla.companion.ui.call.VoiceCallScreen
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import org.junit.After
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.UUID
import java.util.concurrent.atomic.AtomicInteger

@RunWith(AndroidJUnit4::class)
class OfflineVoiceE2ETest {

    @get:Rule
    val micPermissionRule: GrantPermissionRule = GrantPermissionRule.grant(Manifest.permission.RECORD_AUDIO)

    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var app: AncillaApp
    private lateinit var container: CompanionContainer

    @Before
    fun setUp() {
        app = ApplicationProvider.getApplicationContext()
        container = app.container
        container.credentialStore.save(
            PairedCredentials(
                deviceId = "e2e-voice-device",
                deviceToken = "e2e-voice-token",
                serverId = "e2e-server",
            ),
        )
        container.connectionManager.markOffline("Offline E2E")
        container.refreshModels()
    }

    @After
    fun tearDown() {
        container.voiceEngine.audioSource.setTestOverrideMode(false)
        if (container.uiState.value.offlineCallActive) {
            container.toggleVoiceCall()
        } else {
            container.voiceEngine.stopListening()
        }
    }

    private data class SpokenTurnResult(
        val asr: String,
        val reply: String,
        val latencyMs: Long,
        val ttsChunks: Int,
    )

    private fun runSpokenOfflineTurn(spokenQuestion: String, memoryText: String? = null): SpokenTurnResult {
        val convId = "e2e-v-${UUID.randomUUID().toString().take(8)}"
        if (memoryText != null) {
            container.store.upsertMemoryItem(
                MemoryItem(
                    id = "mem-${UUID.randomUUID().toString().take(8)}",
                    kind = com.ancilla.companion.core.model.MemoryKind.fact,
                    text = memoryText,
                    observedAt = System.currentTimeMillis(),
                ),
            )
        }
        container.selectConversation(convId)
        Thread.sleep(250L)

        val pcm = E2ESpeechFixture.synthesize16kPcm(container.modelStorage, spokenQuestion)
        val audioSource = container.voiceEngine.audioSource
        audioSource.setTestOverrideMode(true)
        if (!container.uiState.value.offlineCallActive) {
            container.toggleVoiceCall()
        }
        val beforeTurns = container.voiceMetrics.snapshot.value.offlineTurnCount
        audioSource.injectSilenceMs(350, realtimePace = true)
        audioSource.injectPcm16(pcm, realtimePace = true, frameDelayMs = 24L)
        audioSource.injectSilenceMs(1_200, realtimePace = true)

        val deadline = System.currentTimeMillis() + 60_000L
        var utterances = container.store.listUtterances(convId)
        while (System.currentTimeMillis() < deadline) {
            utterances = container.store.listUtterances(convId)
            val diag = container.voiceMetrics.snapshot.value
            if (utterances.size >= 2 && diag.offlineTurnCount > beforeTurns) break
            Thread.sleep(250L)
        }
        assertTrue("Expected completed turn in $convId, got ${utterances.size}", utterances.size >= 2)
        val speakDeadline = System.currentTimeMillis() + 15_000L
        while (System.currentTimeMillis() < speakDeadline &&
            container.voiceEngine.state.value == VoiceEngineState.SPEAKING
        ) {
            Thread.sleep(100L)
        }
        assertTrue("Expected offline Supertonic TTS ready", container.voiceEngine.isOfflineTtsReady)
        val ttsChunks = container.voiceEngine.player.chunksWritten().toInt()
        val playedSamples = container.voiceEngine.player.playedSamples()
        assertTrue("Expected real TTS audio chunks written > 0, got $ttsChunks", ttsChunks > 0)
        assertTrue("Expected real AudioTrack played samples > 0, got $playedSamples", playedSamples > 0L)

        val asr = utterances.first { it.role == "user" }.text
        val reply = utterances.last { it.role == "assistant" }.text
        val lat = container.voiceMetrics.snapshot.value.offlineLastMs ?: -1L
        return SpokenTurnResult(asr, reply, lat, ttsChunks)
    }

    @Test
    fun testAirplaneModeAsrTranscript() {
        val turn = runSpokenOfflineTurn("What is the capital of France?")
        assertTrue(
            "Unexpected ASR transcript: ${turn.asr}",
            turn.asr.lowercase().let { it.contains("capital") || it.contains("france") },
        )
        E2ETelemetryStore.update(app) {
            it.copy(voice = it.voice.copy(airplaneModeAsrText = turn.asr))
        }
    }

    @Test
    fun testContextAwareLlmReply() {
        val turn = runSpokenOfflineTurn(
            "Tell me which city our backup studio is located in?",
            memoryText = "Our backup studio is located in Curitiba.",
        )
        assertTrue("Expected Curitiba in reply: ${turn.reply}", turn.reply.lowercase().contains("curitiba"))
        E2ETelemetryStore.update(app) {
            it.copy(voice = it.voice.copy(contextAwareReplyText = turn.reply))
        }
    }

    @Test
    fun testOfflineTtsPlayback() {
        val turn = runSpokenOfflineTurn("Say hello in one short sentence.")
        val eos = container.voiceEngine.metrics.value.endOfSpeechAtMs ?: System.currentTimeMillis()
        assertTrue(turn.asr.isNotBlank() && turn.reply.isNotBlank() && turn.latencyMs >= 0L && turn.ttsChunks > 0)
        E2ETelemetryStore.update(app) {
            it.copy(
                voice = it.voice.copy(
                    airplaneModeAsrText = turn.asr,
                    contextAwareReplyText = turn.reply,
                    ttsAudioFramesPlayed = turn.ttsChunks,
                    offlineEndOfSpeechMs = eos,
                    offlineLatencyMs = turn.latencyMs,
                ),
            )
        }
    }

    @Test
    fun testTextFallbackOfflineReply() {
        val convId = "e2e-txt-${UUID.randomUUID().toString().take(8)}"
        container.store.upsertMemoryItem(
            MemoryItem(
                id = "mem-color-${UUID.randomUUID().toString().take(8)}",
                kind = com.ancilla.companion.core.model.MemoryKind.fact,
                text = "The conference room whiteboard marker set is amber.",
                observedAt = System.currentTimeMillis(),
            ),
        )
        container.selectConversation(convId)
        Thread.sleep(250L)

        val beforeTurns = container.voiceMetrics.snapshot.value.offlineTurnCount
        container.sendUserTextTurn("What color is the conference room whiteboard marker set?")
        val deadline = System.currentTimeMillis() + 60_000L
        var utterances = container.store.listUtterances(convId)
        while (System.currentTimeMillis() < deadline) {
            utterances = container.store.listUtterances(convId)
            if (utterances.size >= 2 && container.voiceMetrics.snapshot.value.offlineTurnCount > beforeTurns) break
            Thread.sleep(250L)
        }
        assertTrue(utterances.size >= 2)
        val reply = utterances.last { it.role == "assistant" }.text
        assertTrue("Expected amber in reply: $reply", reply.lowercase().contains("amber"))
        E2ETelemetryStore.update(app) {
            it.copy(voice = it.voice.copy(textFallbackReplyText = reply))
        }
    }

    @Test
    fun testSilenceDoesNotTriggerLlmTurn() {
        val convId = "e2e-sil-${UUID.randomUUID().toString().take(8)}"
        container.selectConversation(convId)
        Thread.sleep(200L)

        val audioSource = container.voiceEngine.audioSource
        audioSource.setTestOverrideMode(true)
        container.toggleVoiceCall()
        audioSource.injectSilenceMs(1_500, realtimePace = true)
        Thread.sleep(400L)

        val ignored = container.store.listUtterances(convId).isEmpty()
        assertTrue("Silence must not trigger an LLM turn", ignored)
        E2ETelemetryStore.update(app) {
            it.copy(voice = it.voice.copy(silenceIgnored = ignored))
        }
    }

    @Test
    fun testUnprovisionedModelsShowSetupPrompt() {
        composeRule.setContent {
            MaterialTheme {
                VoiceCallScreen(
                    state = CompanionUiState(
                        isPaired = true,
                        modelSummary = ModelStorageSummary(emptySet(), "zipformer-en-2023-06-26", "qwen3-0.6b-litertlm", 0L, 0L),
                    ),
                    onToggleCall = {},
                    onPttChange = {},
                    onToggleMute = {},
                    onInterrupt = {},
                    onHandoffMode = {},
                    onSendText = {},
                    onDecideApproval = { _, _ -> },
                    onOpenModelManager = {},
                )
            }
        }
        composeRule.onNodeWithText("Offline voice models not fully provisioned.").assertIsDisplayed()
        composeRule.onNodeWithText("Model Manager").assertIsDisplayed()
        E2ETelemetryStore.update(app) {
            it.copy(voice = it.voice.copy(unprovisionedPromptShown = true))
        }
    }

    @Test
    fun testSub150msNoiseBlipFiltered() {
        val convId = "e2e-blip-${UUID.randomUUID().toString().take(8)}"
        container.selectConversation(convId)
        Thread.sleep(200L)

        val audioSource = container.voiceEngine.audioSource
        audioSource.setTestOverrideMode(true)
        container.toggleVoiceCall()

        // 96 ms click/tone (< 160 ms minSpeechMs) followed by silence
        val blip = ShortArray(16 * 96) { i -> (kotlin.math.sin(i * 0.25) * 14_000).toInt().toShort() }
        audioSource.injectPcm16(blip, realtimePace = true, frameDelayMs = 24L)
        audioSource.injectSilenceMs(1_000, realtimePace = true)
        Thread.sleep(300L)

        val filtered = container.store.listUtterances(convId).isEmpty()
        assertTrue("Short <150ms blip must be filtered as noise", filtered)
        E2ETelemetryStore.update(app) {
            it.copy(voice = it.voice.copy(shortBlipFiltered = filtered))
        }
    }

    @Test
    fun testBlankAsrDecodeNotPersisted() {
        val convId = "e2e-blank-${UUID.randomUUID().toString().take(8)}"
        container.selectConversation(convId)
        Thread.sleep(200L)

        val audioSource = container.voiceEngine.audioSource
        audioSource.setTestOverrideMode(true)
        container.toggleVoiceCall()

        // Non-speech 300ms hum that produces blank ASR decode
        val hum = ShortArray(16 * 300) { i -> (kotlin.math.sin(i * 0.05) * 400).toInt().toShort() }
        audioSource.injectPcm16(hum, realtimePace = true, frameDelayMs = 24L)
        audioSource.injectSilenceMs(1_000, realtimePace = true)
        Thread.sleep(300L)

        val notPersisted = container.store.listUtterances(convId).isEmpty()
        assertTrue("Blank ASR decode must not persist empty turn", notPersisted)
        E2ETelemetryStore.update(app) {
            it.copy(voice = it.voice.copy(blankAsrNotPersisted = notPersisted))
        }
    }

    @Test
    fun testDeniedRecordAudioTextFallback() {
        // Exercise AndroidMicAudioSource & SherpaVoiceEngine under an ungranted RECORD_AUDIO ContextWrapper.
        val deniedContext = object : ContextWrapper(app) {
            override fun getApplicationContext(): Context = this

            override fun checkPermission(permission: String, pid: Int, uid: Int): Int =
                if (permission == Manifest.permission.RECORD_AUDIO) {
                    PackageManager.PERMISSION_DENIED
                } else {
                    super.checkPermission(permission, pid, uid)
                }

            override fun checkSelfPermission(permission: String): Int =
                if (permission == Manifest.permission.RECORD_AUDIO) {
                    PackageManager.PERMISSION_DENIED
                } else {
                    super.checkSelfPermission(permission)
                }
        }

        var micError: String? = null
        val deniedMic = AndroidMicAudioSource(deniedContext)
        deniedMic.start(onFrame = {}, onError = { micError = it })
        val micDeniedOk = micError?.contains("RECORD_AUDIO") == true &&
            !deniedMic.isRecording &&
            !deniedMic.echoCancelled
        deniedMic.release()

        val deniedEngine = SherpaVoiceEngine(deniedContext, container.modelStorage, AncillaVoiceMetrics())
        val engineError = runBlocking {
            deniedEngine.startHandsFree()
            withTimeoutOrNull(1_500L) {
                while (true) {
                    val ev = deniedEngine.events.first()
                    if (ev is VoiceEngineEvent.Error) return@withTimeoutOrNull ev
                }
                @Suppress("UNREACHABLE_CODE")
                null
            }
        }
        val engineDeniedOk = engineError?.message?.contains("RECORD_AUDIO") == true &&
            !deniedEngine.isAudioRecordRecording &&
            deniedEngine.state.value == VoiceEngineState.IDLE
        deniedEngine.release()

        val convId = "e2e-denied-${UUID.randomUUID().toString().take(8)}"
        container.selectConversation(convId)
        Thread.sleep(200L)
        val beforeTurns = container.voiceMetrics.snapshot.value.offlineTurnCount
        container.sendUserTextTurn("Reply with one word: ready.")
        val deadline = System.currentTimeMillis() + 45_000L
        while (System.currentTimeMillis() < deadline) {
            if (container.store.listUtterances(convId).size >= 2 &&
                container.voiceMetrics.snapshot.value.offlineTurnCount > beforeTurns
            ) {
                break
            }
            Thread.sleep(200L)
        }
        val textFallbackOk = container.store.listUtterances(convId).size >= 2
        val ok = micDeniedOk && engineDeniedOk && textFallbackOk
        E2ETelemetryStore.update(app) {
            it.copy(voice = it.voice.copy(deniedMicTextFallbackOk = ok))
        }
        assertTrue(
            "Expected denied RECORD_AUDIO guard (mic=$micDeniedOk, engine=$engineDeniedOk) and text fallback ($textFallbackOk)",
            ok,
        )
    }

    @Test
    fun testAirplaneModeVoiceSmoke() {
        val turn = runSpokenOfflineTurn("What is two plus three?")
        assertTrue(turn.asr.isNotBlank() && turn.reply.isNotBlank() && turn.latencyMs >= 0L && turn.ttsChunks > 0)
        val eos = container.voiceEngine.metrics.value.endOfSpeechAtMs ?: System.currentTimeMillis()
        E2ETelemetryStore.update(app) {
            it.copy(
                voice = it.voice.copy(
                    airplaneModeAsrText = turn.asr,
                    contextAwareReplyText = turn.reply,
                    ttsAudioFramesPlayed = turn.ttsChunks,
                    offlineEndOfSpeechMs = eos,
                    offlineLatencyMs = turn.latencyMs,
                ),
            )
        }
    }

    @Test
    fun testPhysicalDeviceVoiceLoop() {
        assertTrue(
            "testPhysicalDeviceVoiceLoop requires physical SM-A556E (got model=${Build.MODEL}, device=${Build.DEVICE}, product=${Build.PRODUCT}, hw=${Build.HARDWARE}, fp=${Build.FINGERPRINT})",
            isPhysicalSmA556e(
                model = Build.MODEL,
                device = Build.DEVICE,
                product = Build.PRODUCT,
                fingerprint = Build.FINGERPRINT,
                hardware = Build.HARDWARE,
                supportedAbis = Build.SUPPORTED_ABIS ?: emptyArray(),
            ),
        )
        // Verifies live hardware AudioRecord capture alongside the offline loop.
        assertFalse(ModelStorage(app).summary().installedIds.isEmpty())
        val hardwareMic = AndroidMicAudioSource(app)
        val capturedFrames = AtomicInteger(0)
        var micError: String? = null
        hardwareMic.start(
            onFrame = { capturedFrames.incrementAndGet() },
            onError = { micError = it },
        )
        val micDeadline = System.currentTimeMillis() + 2_000L
        while (System.currentTimeMillis() < micDeadline &&
            (!hardwareMic.isRecording || capturedFrames.get() <= 0)
        ) {
            Thread.sleep(50L)
        }
        val micStarted = micError == null && hardwareMic.isRecording && capturedFrames.get() > 0
        hardwareMic.stop()
        hardwareMic.release()
        assertTrue("Expected live AudioRecord to start and capture frames (err=$micError, frames=${capturedFrames.get()})", micStarted)

        val turn = runSpokenOfflineTurn("Confirm offline voice loop is working.")
        assertNotNull(turn.asr)
        assertTrue(turn.reply.isNotBlank() && turn.latencyMs >= 0L && turn.ttsChunks > 0)
        val eos = container.voiceEngine.metrics.value.endOfSpeechAtMs ?: System.currentTimeMillis()
        E2ETelemetryStore.update(app) {
            it.copy(
                voice = it.voice.copy(
                    airplaneModeAsrText = turn.asr,
                    contextAwareReplyText = turn.reply,
                    ttsAudioFramesPlayed = turn.ttsChunks,
                    offlineEndOfSpeechMs = eos,
                    offlineLatencyMs = turn.latencyMs,
                ),
            )
        }
    }
}
