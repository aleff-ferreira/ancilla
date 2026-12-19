package com.ancilla.companion.core.voice

import android.content.Context
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import com.ancilla.companion.core.assistant.ContextAssembler
import com.ancilla.companion.core.assistant.VoicePromptBuilder
import com.ancilla.companion.core.data.ContinuityStore
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.receiveAsFlow
import java.util.Locale

internal interface FallbackTtsListener {
    fun onStart(utteranceId: String)
    fun onDone(utteranceId: String)
    fun onError(utteranceId: String)
}

internal interface FallbackTtsBackend {
    fun speak(text: String, utteranceId: String): Boolean
    fun stop()
    fun shutdown()
    fun setLanguage(locale: Locale)
}

class TextFallbackVoiceEngine(context: Context? = null) : VoiceEngine {

    private val appContext: Context? = context?.applicationContext
    private val _state = MutableStateFlow(VoiceEngineState.IDLE)
    override val state: StateFlow<VoiceEngineState> = _state.asStateFlow()

    private val _metrics = MutableStateFlow(VoiceLatencyMetrics())
    override val metrics: StateFlow<VoiceLatencyMetrics> = _metrics.asStateFlow()

    private val _events = Channel<VoiceEngineEvent>(capacity = Channel.BUFFERED)
    override val events: Flow<VoiceEngineEvent> = _events.receiveAsFlow()

    override val isOfflineSpeechReady: Boolean = false

    private val ttsLock = Any()
    private var ttsBackend: FallbackTtsBackend? = null
    @Volatile
    private var clockMs: () -> Long = { System.currentTimeMillis() }
    @Volatile
    private var ttsInitAttempted = false
    @Volatile
    private var ttsReady = false
    private var activeUtteranceId: String? = null
    private var activeText: String = ""
    private var speakStartedAtMs: Long = 0L
    private var muted = false

    private val backendListener = object : FallbackTtsListener {
        override fun onStart(utteranceId: String) = handleUtteranceStart(utteranceId)
        override fun onDone(utteranceId: String) = handleUtteranceDone(utteranceId)
        override fun onError(utteranceId: String) = handleUtteranceError(utteranceId)
    }

    internal fun setBackendForTesting(
        ready: Boolean = true,
        clock: () -> Long = { System.currentTimeMillis() },
        factory: (FallbackTtsListener) -> FallbackTtsBackend,
    ) {
        synchronized(ttsLock) {
            try {
                ttsBackend?.stop()
                ttsBackend?.shutdown()
            } catch (_: Throwable) {
            }
            clockMs = clock
            ttsInitAttempted = true
            ttsReady = ready
            ttsBackend = factory(backendListener)
            if (ready) {
                try {
                    ttsBackend?.setLanguage(Locale.US)
                } catch (_: Throwable) {
                }
            }
        }
    }

    private fun handleUtteranceStart(id: String) {
        val text = synchronized(ttsLock) {
            if (id != activeUtteranceId) return
            activeText
        }
        val now = clockMs()
        val eos = _metrics.value.endOfSpeechAtMs
        _metrics.value = _metrics.value.copy(
            firstReplyAudioAtMs = now,
            endOfSpeechToFirstAudioMs = eos?.let { now - it },
        )
        _state.value = VoiceEngineState.SPEAKING
        _events.trySend(
            VoiceEngineEvent.SpeakStarted(
                utteranceId = id,
                text = text,
                firstAudioAtMs = now,
            ),
        )
    }

    private fun handleUtteranceDone(id: String) {
        val text = synchronized(ttsLock) {
            if (id != activeUtteranceId) return
            val finishedText = activeText
            activeUtteranceId = null
            activeText = ""
            finishedText
        }
        _state.value = VoiceEngineState.IDLE
        _events.trySend(VoiceEngineEvent.SpeechLevel(0f, speaking = false, bands = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)))
        _events.trySend(VoiceEngineEvent.SpeakFinished(id, text))
    }

    private fun handleUtteranceError(id: String) {
        synchronized(ttsLock) {
            if (id != activeUtteranceId) return
            activeUtteranceId = null
            activeText = ""
        }
        _state.value = VoiceEngineState.IDLE
        _events.trySend(VoiceEngineEvent.SpeechLevel(0f, speaking = false, bands = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)))
    }

    private fun ensureTtsInitialized() {
        val ctx = appContext ?: return
        synchronized(ttsLock) {
            if (ttsInitAttempted) return
            ttsInitAttempted = true
            try {
                val androidTts = TextToSpeech(ctx) { status ->
                    ttsReady = (status == TextToSpeech.SUCCESS)
                    if (ttsReady) {
                        try {
                            ttsBackend?.setLanguage(Locale.US)
                        } catch (_: Throwable) {
                        }
                    }
                }.apply {
                    setOnUtteranceProgressListener(
                        object : UtteranceProgressListener() {
                            override fun onStart(utteranceId: String?) {
                                val id = utteranceId ?: return
                                handleUtteranceStart(id)
                            }

                            override fun onDone(utteranceId: String?) {
                                val id = utteranceId ?: return
                                handleUtteranceDone(id)
                            }

                            @Deprecated("Deprecated in Java")
                            override fun onError(utteranceId: String?) {
                                val id = utteranceId ?: return
                                handleUtteranceError(id)
                            }
                        },
                    )
                }
                ttsBackend = object : FallbackTtsBackend {
                    override fun speak(text: String, utteranceId: String): Boolean {
                        return androidTts.speak(text, TextToSpeech.QUEUE_FLUSH, null, utteranceId) == TextToSpeech.SUCCESS
                    }

                    override fun stop() {
                        androidTts.stop()
                    }

                    override fun shutdown() {
                        androidTts.shutdown()
                    }

                    override fun setLanguage(locale: Locale) {
                        androidTts.language = locale
                    }
                }
            } catch (_: Throwable) {
                ttsBackend = null
            }
        }
    }

    fun markUserSpeechEnd(nowMs: Long = clockMs()) {
        _metrics.value = _metrics.value.copy(endOfSpeechAtMs = nowMs)
    }

    override fun startHandsFree() {
        _state.value = VoiceEngineState.LISTENING
        _events.trySend(
            VoiceEngineEvent.Error("On-device VAD/ASR models install in M3. Use Connected Voice Call or type below."),
        )
    }

    override fun stopListening() {
        if (_state.value == VoiceEngineState.LISTENING) {
            _state.value = VoiceEngineState.IDLE
        }
    }

    override fun setPushToTalk(down: Boolean) {
        _state.value = if (down) VoiceEngineState.LISTENING else VoiceEngineState.IDLE
    }

    override fun setMuted(muted: Boolean) {
        this.muted = muted
    }

    override fun speak(utteranceId: String, text: String) {
        ensureTtsInitialized()
        val speakable = VoiceText.toSpeakable(text, VoiceText.guessLanguage(text)).text
        if (speakable.isBlank()) return
        synchronized(ttsLock) {
            activeUtteranceId = utteranceId
            activeText = speakable
            speakStartedAtMs = clockMs()
        }
        val dispatched = if (ttsReady && ttsBackend != null && !muted) {
            try {
                ttsBackend?.speak(speakable, utteranceId) == true
            } catch (_: Throwable) {
                false
            }
        } else {
            false
        }
        if (!dispatched) {
            val now = clockMs()
            val eos = _metrics.value.endOfSpeechAtMs
            _metrics.value = _metrics.value.copy(
                firstReplyAudioAtMs = now,
                endOfSpeechToFirstAudioMs = eos?.let { now - it },
            )
            _events.trySend(VoiceEngineEvent.SpeakStarted(utteranceId, speakable, now))
            _events.trySend(VoiceEngineEvent.SpeakFinished(utteranceId, speakable))
            synchronized(ttsLock) {
                if (activeUtteranceId == utteranceId) {
                    activeUtteranceId = null
                    activeText = ""
                }
            }
            _state.value = VoiceEngineState.IDLE
        }
    }

    override fun interrupt(): String {
        val (elapsedMs, total) = synchronized(ttsLock) {
            val elapsed = (clockMs() - speakStartedAtMs).coerceAtLeast(0L)
            val current = activeText
            activeUtteranceId = null
            activeText = ""
            elapsed to current
        }
        val approxWords = (elapsedMs / 320L).toInt().coerceAtLeast(0)
        val heard = if (total.isBlank() || approxWords <= 0) {
            ""
        } else {
            total.split(Regex("""\s+""")).take(approxWords).joinToString(" ")
        }
        try {
            ttsBackend?.stop()
        } catch (_: Throwable) {
        }
        _state.value = VoiceEngineState.IDLE
        _metrics.value = _metrics.value.copy(lastBargeInAtMs = clockMs())
        _events.trySend(VoiceEngineEvent.SpeechLevel(0f, speaking = false, bands = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)))
        return heard
    }

    override fun release() {
        try {
            ttsBackend?.stop()
            ttsBackend?.shutdown()
        } catch (_: Throwable) {
        }
        ttsBackend = null
    }
}

class ContinuityLocalInferenceEngine(
    private val store: ContinuityStore,
) : LocalInferenceEngine {

    override val engineLabel: String = "Continuity Recall (M2 Offline)"
    override val isModelLoaded: Boolean = false

    @Volatile
    private var cancelledFlag = false

    override suspend fun generateReply(
        systemPrompt: String,
        history: List<InferenceMessage>,
        userTurnWithContext: String,
        onToken: suspend (String) -> Unit,
    ): InferenceResult {
        cancelledFlag = false
        val startMs = System.currentTimeMillis()
        val profile = store.getProfile()
        val persona = VoicePromptBuilder.personaFromProfile(profile)
        val userText = userTurnWithContext
            .substringAfter("${ContextAssembler.CLOSE_TAG}\n\n", userTurnWithContext)
            .substringAfter("\n\n")
            .trim()
            .ifEmpty { userTurnWithContext.trim() }

        val assembled = store.buildLocalContext(
            queryText = userText,
            conversationId = null,
            project = null,
            nowMs = startMs,
        )
        if (cancelledFlag) throw CancellationException("Inference cancelled")

        val reply = buildString {
            if (assembled.memories.isNotEmpty()) {
                val top = assembled.memories.take(3).joinToString("; ") {
                    ContextAssembler.exactText(it.item)
                }
                append("From your saved notes, I recall: ")
                append(top)
                append(". ")
            } else if (assembled.noEvidence) {
                append("I do not have that saved in your offline memory notes. ")
            } else {
                append("${persona.name} is currently offline without an on-device LLM model loaded. ")
            }
            append("Reconnect to your desktop or provision the M3 on-device model to generate full offline reasoning.")
        }

        val firstTokenMs = System.currentTimeMillis() - startMs
        onToken(reply)
        val totalMs = System.currentTimeMillis() - startMs
        return InferenceResult(
            text = reply,
            firstTokenMs = firstTokenMs,
            totalMs = totalMs,
            cancelled = false,
            usedLocalModel = false,
        )
    }

    override fun cancel() {
        cancelledFlag = true
    }
}
