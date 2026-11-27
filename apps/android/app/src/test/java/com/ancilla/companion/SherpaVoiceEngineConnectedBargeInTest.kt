package com.ancilla.companion

import android.content.ContextWrapper
import android.media.AudioTrack
import com.ancilla.companion.core.models.ModelStorage
import com.ancilla.companion.core.voice.AgentActivity
import com.ancilla.companion.core.voice.AncillaVoiceMetrics
import com.ancilla.companion.core.voice.FallbackTtsBackend
import com.ancilla.companion.core.voice.FallbackTtsListener
import com.ancilla.companion.core.voice.PcmAudioPlayer
import com.ancilla.companion.core.voice.SherpaVoiceEngine
import com.ancilla.companion.core.voice.TrackSink
import com.ancilla.companion.core.voice.TurnTaker
import com.ancilla.companion.core.voice.VoiceEngineEvent
import com.ancilla.companion.core.voice.VoiceEngineState
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.Locale

class SherpaVoiceEngineConnectedBargeInTest {

    private class TestContext(private val root: File) : ContextWrapper(null) {
        override fun getApplicationContext() = this
        override fun getFilesDir(): File = File(root, "files").apply { mkdirs() }
        override fun getExternalFilesDir(type: String?): File? = File(root, "ext").apply { mkdirs() }
    }

    private class RecordingTrackSink : TrackSink {
        override var playState: Int = AudioTrack.PLAYSTATE_STOPPED
        override val state: Int = AudioTrack.STATE_INITIALIZED
        var playCalls = 0
        var paused = false
        var flushed = false
        var totalSamplesWritten = 0L

        override fun play() {
            playCalls += 1
            playState = AudioTrack.PLAYSTATE_PLAYING
        }

        override fun pause() {
            paused = true
            playState = AudioTrack.PLAYSTATE_PAUSED
        }

        override fun flush() {
            flushed = true
        }

        override fun release() = Unit

        override fun setVolume(volume: Float) = Unit

        override fun write(pcm: ShortArray, offset: Int, len: Int, writeMode: Int): Int {
            totalSamplesWritten += len.toLong()
            return len
        }

        override fun playbackHeadPosition(): Long = totalSamplesWritten
    }

    @Test
    fun playConnectedAudioFrameIgnoresLateFramesAfterInterruptUntilNextUtterance() {
        val tmpRoot = Files.createTempDirectory("ancilla-sherpa-bargein").toFile()
        try {
            val ctx = TestContext(tmpRoot)
            val storage = ModelStorage.forTesting(File(tmpRoot, "int"), File(tmpRoot, "ext"))
            val engine = SherpaVoiceEngine(ctx, storage, AncillaVoiceMetrics())
            val sink = RecordingTrackSink()
            engine.player = PcmAudioPlayer { sink }

            val frame = ShortArray(512) { 1000 }
            engine.setConnectedSpeaking(true)
            engine.playConnectedAudioFrame(frame) {}

            assertEquals(AudioTrack.PLAYSTATE_PLAYING, sink.playState)
            assertEquals(1, sink.playCalls)
            assertEquals(512L, sink.totalSamplesWritten)

            engine.interruptConnectedPlayback()
            assertTrue(sink.paused)
            assertTrue(sink.flushed)
            assertEquals(AudioTrack.PLAYSTATE_PAUSED, sink.playState)

            // Late/in-flight WS binary audio frames must NOT restart AudioTrack.play()
            engine.playConnectedAudioFrame(frame) {}
            assertEquals(AudioTrack.PLAYSTATE_PAUSED, sink.playState)
            assertEquals(1, sink.playCalls)
            assertEquals(512L, sink.totalSamplesWritten)

            // A subsequent utterance transitions connectedSpeaking false -> true and plays cleanly
            engine.setConnectedSpeaking(true)
            engine.playConnectedAudioFrame(frame) {}
            assertEquals(AudioTrack.PLAYSTATE_PLAYING, sink.playState)
            assertEquals(2, sink.playCalls)
            assertEquals(1024L, sink.totalSamplesWritten)

            engine.release()
        } finally {
            tmpRoot.deleteRecursively()
        }
    }

    @Test
    fun fallbackTtsSpeakSetsTurnTakerAgentSpeakingAndRestoresIdleOnFinish() = runBlocking {
        val tmpRoot = Files.createTempDirectory("ancilla-sherpa-fallback-tt").toFile()
        try {
            val ctx = TestContext(tmpRoot)
            val storage = ModelStorage.forTesting(File(tmpRoot, "int"), File(tmpRoot, "ext"))
            val engine = SherpaVoiceEngine(ctx, storage, AncillaVoiceMetrics())

            val ttField = SherpaVoiceEngine::class.java.getDeclaredField("turnTaker")
            ttField.isAccessible = true
            val agentField = TurnTaker::class.java.getDeclaredField("agent")
            agentField.isAccessible = true

            // Trigger fallbackTts path via speak() when Supertonic is absent
            engine.speak("utt-fallback-1", "Hello from fallback engine.")
            val started = engine.events.first { it is VoiceEngineEvent.SpeakStarted } as VoiceEngineEvent.SpeakStarted
            assertEquals("utt-fallback-1", started.utteranceId)
            val finished = engine.events.first { it is VoiceEngineEvent.SpeakFinished } as VoiceEngineEvent.SpeakFinished
            assertEquals("utt-fallback-1", finished.utteranceId)
            delay(50L)

            // After fallback completes, TurnTaker agent returns to IDLE cleanly
            val turnTaker = ttField.get(engine) as TurnTaker
            val agentVal = agentField.get(turnTaker) as AgentActivity
            assertEquals(AgentActivity.IDLE, agentVal)
            assertEquals(VoiceEngineState.IDLE, engine.state.value)

            engine.release()
        } finally {
            tmpRoot.deleteRecursively()
        }
    }

    @Test
    fun stopListeningAndInterruptStopActiveFallbackTtsWithoutDoubleClearingHeard() = runBlocking {
        val tmpRoot = Files.createTempDirectory("ancilla-sherpa-fallback-abort").toFile()
        try {
            val ctx = TestContext(tmpRoot)
            val storage = ModelStorage.forTesting(File(tmpRoot, "int"), File(tmpRoot, "ext"))
            val engine = SherpaVoiceEngine(ctx, storage, AncillaVoiceMetrics())
            var nowMs = 1_000L
            var stopCalls = 0
            val backend = object : FallbackTtsBackend {
                lateinit var listener: FallbackTtsListener
                override fun speak(text: String, utteranceId: String): Boolean {
                    stopCalls = 0
                    listener.onStart(utteranceId)
                    return true
                }

                override fun stop() {
                    stopCalls += 1
                }

                override fun shutdown() = Unit
                override fun setLanguage(locale: Locale) = Unit
            }
            engine.fallbackTts.setBackendForTesting(ready = true, clock = { nowMs }) { listener ->
                backend.listener = listener
                backend
            }

            val ttField = SherpaVoiceEngine::class.java.getDeclaredField("turnTaker")
            ttField.isAccessible = true
            val agentField = TurnTaker::class.java.getDeclaredField("agent")
            agentField.isAccessible = true

            // 1. stopListening() must stop active fallbackTts and restore IDLE
            engine.speak("utt-stop-1", "One two three four five six")
            withTimeout(2_000L) {
                engine.events.first { it is VoiceEngineEvent.SpeakStarted && it.utteranceId == "utt-stop-1" }
            }
            assertEquals(VoiceEngineState.SPEAKING, engine.state.value)
            engine.stopListening()
            assertEquals(1, stopCalls)
            assertEquals(VoiceEngineState.IDLE, engine.state.value)
            assertEquals(AgentActivity.IDLE, agentField.get(ttField.get(engine)))

            // 2. interrupt() must call fallbackTts.stop() once and preserve heard text
            stopCalls = 0
            nowMs = 5_000L
            engine.speak("utt-int-2", "Alpha beta gamma delta epsilon")
            withTimeout(2_000L) {
                engine.events.first { it is VoiceEngineEvent.SpeakStarted && it.utteranceId == "utt-int-2" }
            }
            nowMs = 5_700L // 700ms elapsed -> ~2 words ("Alpha beta")
            val heard = engine.interrupt()
            assertEquals(1, stopCalls)
            assertEquals("Alpha beta", heard)
            assertEquals(VoiceEngineState.IDLE, engine.state.value)
            assertEquals(AgentActivity.IDLE, agentField.get(ttField.get(engine)))

            // 3. Muted fallbackTts speak() must still emit SpeakFinished and restore IDLE
            engine.setMuted(true)
            engine.speak("utt-muted-3", "Muted response must complete.")
            val finished = withTimeout(2_000L) {
                engine.events.first { it is VoiceEngineEvent.SpeakFinished && it.utteranceId == "utt-muted-3" }
            } as VoiceEngineEvent.SpeakFinished
            assertEquals("Muted response must complete.", finished.heardText)
            assertEquals(VoiceEngineState.IDLE, engine.state.value)
            assertEquals(AgentActivity.IDLE, agentField.get(ttField.get(engine)))

            engine.release()
        } finally {
            tmpRoot.deleteRecursively()
        }
    }
}
