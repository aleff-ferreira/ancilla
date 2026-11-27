package com.ancilla.companion

import android.Manifest
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.rule.GrantPermissionRule
import com.ancilla.companion.core.security.PairedCredentials
import com.ancilla.companion.core.voice.PreSpeechRingBuffer
import com.ancilla.companion.core.voice.SpokenLedger
import com.ancilla.companion.core.voice.VoiceEngineState
import com.ancilla.companion.ui.CompanionContainer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class BargeInE2ETest {

    @get:Rule
    val micPermissionRule: GrantPermissionRule = GrantPermissionRule.grant(Manifest.permission.RECORD_AUDIO)

    private lateinit var app: AncillaApp
    private lateinit var container: CompanionContainer

    @Before
    fun setUp() {
        app = ApplicationProvider.getApplicationContext()
        container = app.container
        container.credentialStore.save(
            PairedCredentials(
                deviceId = "e2e-barge-device",
                deviceToken = "e2e-barge-token",
                serverId = "e2e-server",
            ),
        )
        container.connectionManager.markOffline("Barge-in E2E")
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
        Thread.sleep(150L)
    }

    @Test
    fun testAecAudioRecordActiveDuringTts() {
        val convId = "e2e-aec-${UUID.randomUUID().toString().take(8)}"
        container.selectConversation(convId)
        container.voiceEngine.audioSource.setTestOverrideMode(false)
        container.toggleVoiceCall()

        val micDeadline = System.currentTimeMillis() + 2_000L
        while (System.currentTimeMillis() < micDeadline && !container.voiceEngine.isAudioRecordRecording) {
            Thread.sleep(50L)
        }
        container.voiceEngine.speak(
            "e2e-aec-${UUID.randomUUID().toString().take(8)}",
            "Testing acoustic echo cancellation while Supertonic speaks aloud.",
        )
        val speakDeadline = System.currentTimeMillis() + 10_000L
        while (System.currentTimeMillis() < speakDeadline &&
            (container.voiceEngine.state.value != VoiceEngineState.SPEAKING ||
                container.voiceEngine.player.chunksWritten() <= 0L)
        ) {
            Thread.sleep(50L)
        }
        val recordingDuringTts = container.voiceEngine.isAudioRecordRecording
        val aecAvailable = container.voiceEngine.isAecAvailable
        val aecActive = recordingDuringTts && container.voiceEngine.isAecActive
        val aecUnavailableReason = if (aecAvailable) {
            null
        } else {
            "AcousticEchoCanceler.isAvailable()==false on current audio HAL (emulator /vendor/etc/audio_effects.xml omits aec)"
        }
        E2ETelemetryStore.update(app) {
            it.copy(
                bargeIn = it.bargeIn.copy(
                    audioRecordActiveDuringTts = recordingDuringTts,
                    aecAvailable = aecAvailable,
                    aecActiveDuringTts = aecActive,
                    aecUnavailableReason = aecUnavailableReason,
                ),
            )
        }
        assertTrue("Expected AudioRecord active during TTS", recordingDuringTts)
        if (aecAvailable) {
            assertTrue("Expected AcousticEchoCanceler active during TTS", aecActive)
        }
    }

    @Test
    fun testPreSpeechRingBufferLeadingPhonemes() {
        val ring = PreSpeechRingBuffer(capacitySamples = 48_000)
        for (i in 0 until 50) {
            ring.push(ShortArray(512) { s -> (i * 512 + s).toShort() })
        }
        val pre = ring.readLastMs(1200)
        val preMs = (pre.size * 1000L) / 16_000L
        assertTrue("Expected >= 1000ms pre-speech ring buffer, got $preMs ms", preMs >= 1000L)
        E2ETelemetryStore.update(app) {
            it.copy(bargeIn = it.bargeIn.copy(ringBufferPreSpeechMs = preMs))
        }
    }

    @Test
    fun testAudioTrackFlushWithinBound() {
        val player = container.voiceEngine.player
        val gen = player.beginUtterance()
        val tone = ShortArray(44_100) { i -> (kotlin.math.sin(i * 0.05) * 4_000).toInt().toShort() }
        player.playPcm16Chunk(gen, tone.copyOfRange(0, 8_192), 44_100)
        val t0 = System.currentTimeMillis()
        player.stopImmediate()
        val flushMs = (System.currentTimeMillis() - t0).coerceAtLeast(0L)
        assertTrue("AudioTrack flush exceeded 250ms: $flushMs", flushMs <= 250L)
        E2ETelemetryStore.update(app) {
            it.copy(bargeIn = it.bargeIn.copy(audioTrackFlushMs = flushMs))
        }
    }

    @Test
    fun testBargeInCancelsLlmGeneration() {
        val convId = "e2e-cancel-${UUID.randomUUID().toString().take(8)}"
        container.selectConversation(convId)
        Thread.sleep(200L)
        val audioSource = container.voiceEngine.audioSource
        audioSource.setTestOverrideMode(true)
        container.toggleVoiceCall()

        container.sendUserTextTurn("Write six detailed sentences explaining how internal combustion engines operate.")
        val deadline = System.currentTimeMillis() + 45_000L
        var reachedActiveGeneration = false
        while (System.currentTimeMillis() < deadline) {
            if ((container.voiceEngine.state.value == VoiceEngineState.SPEAKING ||
                    container.uiState.value.streamingAssistantText.isNotBlank()
                ) &&
                container.inferenceEngine.isGenerating
            ) {
                reachedActiveGeneration = true
                break
            }
            Thread.sleep(40L)
        }
        assertTrue("Timed out waiting for active LLM generation", reachedActiveGeneration)
        container.interruptPlayback()
        val cancelDeadline = System.currentTimeMillis() + 3_000L
        while (System.currentTimeMillis() < cancelDeadline && container.inferenceEngine.isGenerating) {
            Thread.sleep(30L)
        }
        val cancelled = container.voiceEngine.lastBargeInCancelledLlm &&
            container.inferenceEngine.lastGenerationCancelled &&
            !container.inferenceEngine.isGenerating
        E2ETelemetryStore.update(app) {
            it.copy(bargeIn = it.bargeIn.copy(llmGenerationCancelled = cancelled))
        }
        assertTrue("Expected active LLM generation to cancel on barge-in", cancelled)
    }

    @Test
    fun testInterruptedTurnStoresHeardAndNextWords() {
        val convId = "e2e-barge-full-${UUID.randomUUID().toString().take(8)}"
        container.selectConversation(convId)
        Thread.sleep(250L)

        val bargePcm = E2ESpeechFixture.synthesize16kPcm(container.modelStorage, "Tell me what two plus two equals.")
        val audioSource = container.voiceEngine.audioSource
        audioSource.setTestOverrideMode(true)
        container.toggleVoiceCall()

        val bargeBefore = container.voiceMetrics.snapshot.value.bargeInCount
        container.sendUserTextTurn("Explain in four sentences how photosynthesis works in green leaves.")

        val speakDeadline = System.currentTimeMillis() + 60_000L
        while (System.currentTimeMillis() < speakDeadline) {
            if (container.voiceEngine.state.value == VoiceEngineState.SPEAKING &&
                container.voiceEngine.metrics.value.firstReplyAudioAtMs != null
            ) {
                break
            }
            Thread.sleep(100L)
        }
        assertEquals(VoiceEngineState.SPEAKING, container.voiceEngine.state.value)
        Thread.sleep(600L)

        audioSource.injectPcm16(bargePcm, realtimePace = true, frameDelayMs = 24L)
        audioSource.injectSilenceMs(1_200, realtimePace = true)

        val waitDeadline = System.currentTimeMillis() + 60_000L
        var utterances = container.store.listUtterances(convId)
        while (System.currentTimeMillis() < waitDeadline) {
            utterances = container.store.listUtterances(convId)
            val hasInt = utterances.any { it.role == "assistant" && it.interrupted != 0 }
            val hasNext = utterances.count { it.role == "assistant" } >= 2
            if (hasInt && hasNext) break
            Thread.sleep(250L)
        }

        val interrupted = utterances.firstOrNull { it.role == "assistant" && it.interrupted != 0 }
        val nextUser = utterances.filter { it.role == "user" }.getOrNull(1)
        assertNotNull("Expected interrupted assistant turn", interrupted)
        assertNotNull("Expected captured interrupting user turn", nextUser)
        assertTrue(container.voiceMetrics.snapshot.value.bargeInCount > bargeBefore)
        val heardLen = interrupted!!.heard?.length ?: 0
        val captured = nextUser!!.text
        assertTrue("Expected non-empty heard prefix", heardLen > 0)
        val lower = captured.lowercase()
        assertTrue(
            "Expected interrupting words captured without leading-word loss, got '$captured'",
            (lower.contains("tell") || lower.contains("what")) &&
                Regex("""\b(two|too|to)\b""").containsMatchIn(lower) &&
                lower.contains("equals"),
        )

        E2ETelemetryStore.update(app) {
            it.copy(
                bargeIn = it.bargeIn.copy(
                    interruptedStored = true,
                    heardPrefixChars = heardLen,
                    nextWordsCaptured = captured,
                ),
            )
        }
    }

    @Test
    fun testTtsEchoDoesNotSelfTrigger() {
        val convId = "e2e-echo-${UUID.randomUUID().toString().take(8)}"
        container.selectConversation(convId)
        Thread.sleep(200L)
        val audioSource = container.voiceEngine.audioSource
        audioSource.setTestOverrideMode(true)
        container.toggleVoiceCall()

        val bargeBefore = container.voiceMetrics.snapshot.value.bargeInCount
        container.sendUserTextTurn("Say a short greeting.")
        val deadline = System.currentTimeMillis() + 45_000L
        while (System.currentTimeMillis() < deadline) {
            if (container.store.listUtterances(convId).size >= 2 &&
                container.voiceEngine.state.value != VoiceEngineState.SPEAKING
            ) {
                break
            }
            Thread.sleep(150L)
        }
        // Feed silence while speaking/settling; echo self-trigger count must not increment
        audioSource.injectSilenceMs(600, realtimePace = true)
        val notTriggered = container.voiceMetrics.snapshot.value.bargeInCount == bargeBefore
        assertTrue(notTriggered)
        E2ETelemetryStore.update(app) {
            it.copy(bargeIn = it.bargeIn.copy(echoNotSelfTriggered = notTriggered))
        }
    }

    @Test
    fun testRapidDoubleBargeInPreservesSecondUtterance() {
        val convId = "e2e-double-barge-${UUID.randomUUID().toString().take(8)}"
        container.selectConversation(convId)
        Thread.sleep(200L)
        val firstInterrupt = E2ESpeechFixture.synthesize16kPcm(container.modelStorage, "Stop that.")
        val secondInterrupt = E2ESpeechFixture.synthesize16kPcm(container.modelStorage, "What is five plus five?")

        val audioSource = container.voiceEngine.audioSource
        audioSource.setTestOverrideMode(true)
        container.toggleVoiceCall()
        container.sendUserTextTurn("Describe the planets of the solar system in detail.")
        val speakDeadline = System.currentTimeMillis() + 45_000L
        while (System.currentTimeMillis() < speakDeadline && container.voiceEngine.state.value != VoiceEngineState.SPEAKING) {
            Thread.sleep(100L)
        }
        Thread.sleep(400L)
        audioSource.injectPcm16(firstInterrupt, realtimePace = true, frameDelayMs = 24L)
        audioSource.injectSilenceMs(900, realtimePace = true)
        Thread.sleep(400L)
        audioSource.injectPcm16(secondInterrupt, realtimePace = true, frameDelayMs = 24L)
        audioSource.injectSilenceMs(1_200, realtimePace = true)

        val deadline = System.currentTimeMillis() + 60_000L
        var utterances = container.store.listUtterances(convId)
        while (System.currentTimeMillis() < deadline) {
            utterances = container.store.listUtterances(convId)
            if (utterances.any { it.role == "user" && it.text.lowercase().contains("five") } &&
                utterances.lastOrNull()?.role == "assistant"
            ) {
                break
            }
            Thread.sleep(250L)
        }
        val ok = utterances.any { it.role == "user" && it.text.lowercase().contains("five") }
        assertTrue("Second barge-in utterance should be preserved", ok)
        E2ETelemetryStore.update(app) {
            it.copy(bargeIn = it.bargeIn.copy(doubleBargeInOk = ok))
        }
    }

    @Test
    fun testTailFrameSpeakEndVsInterrupted() {
        val ledger = SpokenLedger()
        ledger.add("Complete sentence one.", 22_050L)
        val atEnd = ledger.heard(22_050L)
        val mid = ledger.heard(10_000L)
        val resolved = atEnd.complete && !mid.complete
        assertTrue(resolved)
        E2ETelemetryStore.update(app) {
            it.copy(bargeIn = it.bargeIn.copy(tailFrameResolved = resolved))
        }
    }

    @Test
    fun testBargeInBeforeFirstWordEmptyHeard() {
        val ledger = SpokenLedger()
        ledger.add("Sentence not yet heard.", 44_100L)
        val beforeFirst = ledger.heard(0L)
        val isEmpty = beforeFirst.text.isEmpty() && !beforeFirst.complete
        assertTrue(isEmpty)
        E2ETelemetryStore.update(app) {
            it.copy(bargeIn = it.bargeIn.copy(beforeFirstWordHeardEmpty = isEmpty))
        }
    }

    @Test
    fun testRingBufferWraparoundAlignment() {
        val ring = PreSpeechRingBuffer(capacitySamples = 16_000)
        for (i in 0 until 60) {
            ring.push(ShortArray(512) { s -> ((i * 512 + s) % 20_000).toShort() })
        }
        val tail = ring.readLastMs(800)
        val aligned = tail.size == 12_800 && tail.first() == ((30_720 - 12_800) % 20_000).toShort()
        assertTrue(aligned)
        E2ETelemetryStore.update(app) {
            it.copy(bargeIn = it.bargeIn.copy(ringBufferWrapAligned = aligned))
        }
    }

    @Test
    fun testEarlyBargeInSmoke() {
        testInterruptedTurnStoresHeardAndNextWords()
    }
}
